import {
  ApiKey,
  ApiKeyList,
  ApiKeyParams,
  CreateApiKeyBody,
  CreatedApiKey,
  ImportApiKeyBody,
  KeyLabelBody,
  KeyModelChoices,
  MAX_KEY_MODELS,
  KeyLabelParams,
  KeyLabelResponse,
  UpdateApiKeyBody,
} from '@vllm-dashboard/shared';
import type { FastifyRequest } from 'fastify';
import { sql } from 'kysely';
import { request as httpRequest } from 'undici';
import { generateKey, keyHash, keyHint, toApiKey, type KeyRow } from '../proxy/keys.js';
import type { ApiRoutes } from './context.js';

function failure(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode });
}

function expiry(value: string | null | undefined): Date | null | undefined {
  return value === undefined ? undefined : value === null ? null : new Date(value);
}

// A key travels in an HTTP header, so anything that header cannot carry is refused here.
const USABLE_KEY = /^[\x21-\x7e]+$/;
const MODEL_LIST_TIMEOUT_MS = 3000;
const MAX_MODEL_ID_LENGTH = 256;

// The schema says the same, but Fastify's validator coerces types, and through the Nullable union it
// would turn [""] or [null] into null, which means every model. So the scope is checked here, on the
// body as sent, before anything can coerce it.
function isScope(value: unknown): boolean {
  if (value === null) return true;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_KEY_MODELS) return false;
  const ids = value as unknown[];
  return (
    ids.every(
      (id) => typeof id === 'string' && id.length > 0 && id.length <= MAX_MODEL_ID_LENGTH,
    ) && new Set(ids).size === ids.length
  );
}

async function checkScope(request: FastifyRequest): Promise<void> {
  const body = request.body as { models?: unknown } | null;
  if (body && typeof body === 'object' && 'models' in body && !isScope(body.models)) {
    throw failure(
      400,
      `models must be null for every model, or a list of 1 to ${MAX_KEY_MODELS} distinct model ids`,
    );
  }
}
const MAX_SEEN_MODELS = 200;

// The ids a backend serves, from its model list. Empty when it cannot be asked, such as in
// passthrough mode, where the dashboard holds no key vLLM accepts.
async function servedModels(baseUrl: string, apiKey: string | null): Promise<string[]> {
  try {
    const response = await httpRequest(`${baseUrl}/v1/models`, {
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      headersTimeout: MODEL_LIST_TIMEOUT_MS,
      bodyTimeout: MODEL_LIST_TIMEOUT_MS,
    });
    if (response.statusCode !== 200) {
      await response.body.dump();
      return [];
    }
    const data = ((await response.body.json()) as { data?: unknown } | null)?.data;
    if (!Array.isArray(data)) return [];
    return data
      .map((entry: unknown) => (entry as { id?: unknown } | null)?.id)
      .filter((id): id is string => typeof id === 'string');
  } catch {
    return [];
  }
}

export const keyRoutes: ApiRoutes = (app, { db, config, keys }) => {
  const saved = (row: KeyRow | undefined): ApiKey => {
    if (!row) throw failure(404, 'No such key');
    keys?.apply(row);
    return toApiKey(row);
  };

  app.get<{ Reply: ApiKeyList }>(
    '/api/keys',
    { schema: { response: { 200: ApiKeyList } } },
    async () => {
      const rows = await db.selectFrom('api_keys').selectAll().orderBy('created_at').execute();
      return { authMode: config.proxyAuthMode, keys: rows.map((row) => toApiKey(row)) };
    },
  );

  app.post<{ Body: CreateApiKeyBody; Reply: CreatedApiKey }>(
    '/api/keys',
    {
      schema: { body: CreateApiKeyBody, response: { 201: CreatedApiKey } },
      preValidation: checkScope,
    },
    async (request, reply) => {
      const secret = generateKey();
      const row = await db
        .insertInto('api_keys')
        .values({
          name: request.body.name.trim(),
          key_hash: keyHash(secret, config.keyHmacSecret),
          hint: keyHint(secret),
          source: 'generated',
          expires_at: expiry(request.body.expiresAt) ?? null,
          models: request.body.models ?? null,
        })
        .returningAll()
        .executeTakeFirst();
      return reply.code(201).send({ key: saved(row), secret });
    },
  );

  app.post<{ Body: ImportApiKeyBody; Reply: ApiKey }>(
    '/api/keys/import',
    {
      schema: { body: ImportApiKeyBody, response: { 201: ApiKey } },
      preValidation: checkScope,
    },
    async (request, reply) => {
      const { secret, name, expiresAt, models } = request.body;
      if (!USABLE_KEY.test(secret)) {
        throw failure(400, 'A key must be printable characters with no spaces');
      }
      const hash = keyHash(secret, config.keyHmacSecret);
      const row = await db
        .insertInto('api_keys')
        .values({
          name: name.trim(),
          key_hash: hash,
          hint: null,
          source: 'imported',
          expires_at: expiry(expiresAt) ?? null,
          models: models ?? null,
        })
        .onConflict((conflict) => conflict.column('key_hash').doNothing())
        .returningAll()
        .executeTakeFirst();
      if (!row) throw failure(409, 'That key is already managed');
      return reply.code(201).send(saved(row));
    },
  );

  app.patch<{ Params: ApiKeyParams; Body: UpdateApiKeyBody; Reply: ApiKey }>(
    '/api/keys/:id',
    {
      schema: { params: ApiKeyParams, body: UpdateApiKeyBody, response: { 200: ApiKey } },
      preValidation: checkScope,
    },
    async (request) => {
      const { name, expiresAt, models } = request.body;
      const changes = {
        ...(name === undefined ? {} : { name: name.trim() }),
        ...(expiresAt === undefined ? {} : { expires_at: expiry(expiresAt) ?? null }),
        ...(models === undefined ? {} : { models }),
      };
      if (Object.keys(changes).length === 0) throw failure(400, 'Nothing to change');
      const row = await db
        .updateTable('api_keys')
        .set(changes)
        .where('id', '=', request.params.id)
        .returningAll()
        .executeTakeFirst();
      return saved(row);
    },
  );

  app.get<{ Reply: KeyModelChoices }>(
    '/api/keys/model-choices',
    { schema: { response: { 200: KeyModelChoices } } },
    async () => {
      const [served, seen] = await Promise.all([
        Promise.all(
          config.vllmBackendUrls.map((url) => servedModels(url, config.vllmUpstreamApiKey)),
        ),
        // Only models that were served, so a typo in a refused request is not offered.
        sql<{ model: string }>`
          SELECT model FROM requests
          WHERE model IS NOT NULL AND status BETWEEN 200 AND 299
          GROUP BY model ORDER BY max(requested_at) DESC LIMIT ${MAX_SEEN_MODELS}
        `.execute(db),
      ]);
      const servedIds = [...new Set(served.flat())].sort();
      return {
        served: servedIds,
        seen: seen.rows.map((row) => row.model).filter((model) => !servedIds.includes(model)),
      };
    },
  );

  // Revoking cannot be undone, and keys are never deleted, so that their history keeps its name.
  app.post<{ Params: ApiKeyParams; Reply: ApiKey }>(
    '/api/keys/:id/revoke',
    { schema: { params: ApiKeyParams, response: { 200: ApiKey } } },
    async (request) => {
      await db
        .updateTable('api_keys')
        .set({ revoked_at: new Date() })
        .where('id', '=', request.params.id)
        .where('revoked_at', 'is', null)
        .execute();
      const row = await db
        .selectFrom('api_keys')
        .selectAll()
        .where('id', '=', request.params.id)
        .executeTakeFirst();
      return saved(row);
    },
  );

  // Labels by hash, for keys seen in passthrough mode that are not managed.
  app.put<{ Params: KeyLabelParams; Body: KeyLabelBody; Reply: KeyLabelResponse }>(
    '/api/keys/:keyHash/label',
    {
      schema: { params: KeyLabelParams, body: KeyLabelBody, response: { 200: KeyLabelResponse } },
    },
    async (request) => {
      const { keyHash: hash } = request.params;
      const label = request.body.label?.trim() || null;
      await db
        .insertInto('api_key_labels')
        .values({ key_hash: hash, label })
        .onConflict((conflict) => conflict.column('key_hash').doUpdateSet({ label }))
        .execute();
      return { keyHash: hash, label };
    },
  );
};
