import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Insertable, Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type {
  UsageBreakdown,
  UsageLatency,
  UsageSummary,
  UsageTimeseries,
} from '@vllm-dashboard/shared';
import { buildDashboardServer } from '../../src/api/index.js';
import { hashPassword } from '../../src/api/password.js';
import type { Config } from '../../src/config.js';
import { createDb, type Database, type RequestsTable } from '../../src/db/index.js';
import { migrateToLatest } from '../../src/db/migrate.js';
import { getUsageByModel } from '../../src/settings/comparison.js';

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);
const FROM = '2026-06-01T00:00:00.000Z';
const TO = '2026-06-02T00:00:00.000Z';
const WINDOW = `from=${FROM}&to=${TO}`;

function row(overrides: Partial<Insertable<RequestsTable>> = {}): Insertable<RequestsTable> {
  return {
    requested_at: new Date('2026-06-01T10:30:00Z'),
    key_hash: KEY_A,
    endpoint: '/v1/chat/completions',
    model: 'model-a',
    status: 200,
    stream: true,
    prompt_tokens: 100,
    completion_tokens: 50,
    cached_tokens: null,
    ttft_ms: 40,
    duration_ms: 1000,
    finish_reason: 'stop',
    ...overrides,
  };
}

describe('usage API on real Postgres', () => {
  let app: FastifyInstance;
  let db: Kysely<Database>;
  let cookie: string;
  let databaseName: string;

  const admin = () => new pg.Client({ connectionString: inject('databaseUrl') });

  async function get<T>(path: string, status = 200): Promise<T> {
    const response = await app.inject({ method: 'GET', url: path, headers: { cookie } });
    expect(response.statusCode, response.body).toBe(status);
    return response.json<T>();
  }
  const seed = (rows: Insertable<RequestsTable>[]) =>
    db.insertInto('requests').values(rows).execute();

  beforeAll(async () => {
    databaseName = `usage_${randomBytes(6).toString('hex')}`;
    const client = admin();
    await client.connect();
    await client.query(`CREATE DATABASE ${databaseName}`);
    await client.end();
    const url = new URL(inject('databaseUrl'));
    url.pathname = `/${databaseName}`;
    db = createDb(url.href, () => {});
    await migrateToLatest(db as Kysely<unknown>);
    const config = {
      sessionSecret: 's'.repeat(32),
      adminUsername: 'admin',
      adminPasswordHash: await hashPassword('pw'),
    } as Config;
    app = await buildDashboardServer({ api: { config, db } });
    const login = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'admin', password: 'pw' },
    });
    cookie = `${login.cookies[0]!.name}=${login.cookies[0]!.value}`;
  });

  afterAll(async () => {
    await app.close();
    await db.destroy();
    const client = admin();
    await client.connect();
    await client.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await client.end();
  });

  beforeEach(async () => {
    await db.deleteFrom('requests').execute();
    await db.deleteFrom('api_key_labels').execute();
    await db.deleteFrom('api_keys').execute();
  });

  const manage = (keyHash: string, name: string, extra: { revoked?: boolean } = {}) =>
    db
      .insertInto('api_keys')
      .values({ name, key_hash: keyHash, hint: null, source: 'imported', expires_at: null })
      .returning('id')
      .executeTakeFirstOrThrow()
      .then(async ({ id }) => {
        if (extra.revoked) {
          await db
            .updateTable('api_keys')
            .set({ revoked_at: new Date() })
            .where('id', '=', id)
            .execute();
        }
      });

  it('requires a session', async () => {
    const response = await app.inject({ method: 'GET', url: `/api/usage/summary?${WINDOW}` });
    expect(response.statusCode).toBe(401);
  });

  describe('summary', () => {
    it('reports unknown as null and nothing as zero requests on an empty window', async () => {
      const summary = await get<UsageSummary>(`/api/usage/summary?${WINDOW}`);
      expect(summary).toMatchObject({
        requests: 0,
        promptTokens: null,
        completionTokens: null,
        cachedTokens: null,
        requestsMissingTokens: 0,
        lastRequestAt: null,
        attribution: { distinctKeys: 0, anonymousRequests: 0, managedKeys: 0, managedKeysUsed: 0 },
      });
    });

    it('keeps the model list and failed auth out of totals, and counts them', async () => {
      await seed([
        row(),
        row({
          endpoint: '/v1/models',
          model: null,
          prompt_tokens: null,
          completion_tokens: null,
          stream: false,
        }),
        row({ endpoint: '/v1/models/x', prompt_tokens: 999, completion_tokens: 999 }),
        row({ status: 401, key_hash: KEY_B, prompt_tokens: 999, completion_tokens: 999 }),
        row({ status: 403, key_hash: KEY_B, prompt_tokens: null, completion_tokens: null }),
      ]);
      const summary = await get<UsageSummary>(`/api/usage/summary?${WINDOW}`);
      expect(summary).toMatchObject({
        requests: 1,
        promptTokens: 100,
        completionTokens: 50,
        requestsMissingTokens: 0,
        excluded: { modelList: 2, authFailures: 2 },
        attribution: { distinctKeys: 1 },
      });
    });

    it('never counts null tokens as zero, and counts them visibly', async () => {
      await seed([
        row(),
        row({ prompt_tokens: null, completion_tokens: null, finish_reason: 'aborted' }),
        row({ completion_tokens: null, status: 502, finish_reason: 'upstream_error' }),
        row({ prompt_tokens: null, completion_tokens: null, finish_reason: 'upstream_disconnect' }),
      ]);
      const summary = await get<UsageSummary>(`/api/usage/summary?${WINDOW}`);
      expect(summary).toMatchObject({
        requests: 4,
        promptTokens: 200,
        completionTokens: 50,
        // The 502 used no tokens, so it is a failure and not missing usage.
        requestsMissingTokens: 2,
        requestsFailedNoTokens: 1,
        aborted: 1,
        errors: 2,
      });
    });

    it('agrees with Costs on which requests have unknown tokens', async () => {
      const nulls = { prompt_tokens: null, completion_tokens: null };
      await seed([
        row(),
        row({ ...nulls, finish_reason: 'aborted' }),
        row({ ...nulls, status: null, finish_reason: 'aborted' }),
        row({ ...nulls, finish_reason: 'upstream_disconnect' }),
        row({ ...nulls, status: 502, finish_reason: 'upstream_error' }),
        row({ ...nulls, status: 500 }),
        row({ ...nulls, status: 400 }),
        row({ ...nulls, status: 401 }),
        row({ ...nulls, endpoint: '/v1/models', model: null }),
      ]);
      const summary = await get<UsageSummary>(`/api/usage/summary?${WINDOW}`);
      expect(summary.requestsMissingTokens).toBe(3);
      expect(summary.requestsFailedNoTokens).toBe(3);
      const usage = await getUsageByModel(db, new Date(FROM), new Date(TO));
      expect(usage.reduce((sum, model) => sum + model.requestsMissingTokens, 0)).toBe(3);
    });

    it('sums cached tokens only over rows that report them', async () => {
      await seed([row(), row({ cached_tokens: 7 }), row({ cached_tokens: 0 })]);
      const summary = await get<UsageSummary>(`/api/usage/summary?${WINDOW}`);
      expect(summary).toMatchObject({ cachedTokens: 7, requestsWithCachedTokens: 2 });
    });

    it('honours the window, with an exclusive end', async () => {
      await seed([
        row({ requested_at: new Date(FROM) }),
        row({ requested_at: new Date(TO) }),
        row({ requested_at: new Date('2026-05-31T23:59:59Z') }),
      ]);
      expect((await get<UsageSummary>(`/api/usage/summary?${WINDOW}`)).requests).toBe(1);
    });

    it('filters by model and key, while attribution still describes all keys', async () => {
      await seed([
        row(),
        row({ key_hash: KEY_B, model: 'model-b' }),
        row({ key_hash: 'anonymous' }),
      ]);
      const byKey = await get<UsageSummary>(`/api/usage/summary?${WINDOW}&keyHash=${KEY_B}`);
      expect(byKey.requests).toBe(1);
      expect(byKey.attribution).toEqual({
        distinctKeys: 3,
        anonymousRequests: 1,
        managedKeys: 0,
        managedKeysUsed: 0,
      });
      const byModel = await get<UsageSummary>(`/api/usage/summary?${WINDOW}&model=model-a`);
      expect(byModel.requests).toBe(2);
    });

    it.each([
      ['from=nonsense', 'from is not a valid time'],
      [`from=${TO}&to=${FROM}`, 'from must be before to'],
      ['from=2020-01-01T00:00:00Z&to=2026-01-01T00:00:00Z', 'The window is limited to 400 days'],
      [`${WINDOW}&tz=Mars/Olympus`, 'tz is not a known time zone'],
    ])('rejects %s', async (query, message) => {
      expect(await get(`/api/usage/summary?${query}`, 400)).toEqual({ error: message });
    });

    it('treats model values as data, not SQL', async () => {
      await seed([row()]);
      const summary = await get<UsageSummary>(
        `/api/usage/summary?${WINDOW}&model=${encodeURIComponent("x' OR '1'='1")}`,
      );
      expect(summary.requests).toBe(0);
    });
  });

  describe('timeseries', () => {
    it('fills every hour, counts missing tokens, and leaves out excluded traffic', async () => {
      await seed([
        row(),
        row({ requested_at: new Date('2026-06-01T10:45:00Z') }),
        row({
          requested_at: new Date('2026-06-01T12:00:00Z'),
          prompt_tokens: null,
          completion_tokens: null,
          finish_reason: 'aborted',
        }),
        row({ endpoint: '/v1/models' }),
        row({ status: 401 }),
      ]);
      const series = await get<UsageTimeseries>(`/api/usage/timeseries?${WINDOW}`);
      expect(series.bucket).toBe('hour');
      expect(series.points).toHaveLength(24);
      expect(series.groups).toEqual([{ id: '__all__', label: 'All traffic' }]);
      const at = (hour: string) =>
        series.points.find((point) => point.bucketStart === `2026-06-01T${hour}:00:00.000Z`)!;
      expect(at('10')).toMatchObject({
        tokens: { __all__: 300 },
        requests: { __all__: 2 },
        requestsMissingTokens: 0,
      });
      expect(at('11')).toMatchObject({ tokens: {}, requests: {}, requestsMissingTokens: 0 });
      expect(at('12')).toMatchObject({
        tokens: { __all__: 0 },
        requests: { __all__: 1 },
        requestsMissingTokens: 1,
      });
    });

    it('switches to days for long windows and follows the given time zone', async () => {
      await seed([row({ requested_at: new Date('2026-06-01T20:00:00Z') })]);
      const series = await get<UsageTimeseries>(
        '/api/usage/timeseries?from=2026-06-01T00:00:00Z&to=2026-06-05T00:00:00Z&tz=Australia/Darwin',
      );
      expect(series.bucket).toBe('day');
      // 20:00 UTC is already 2 June in Darwin, whose day starts at 14:30 UTC.
      const point = series.points.find((p) => p.requests.__all__ === 1)!;
      expect(point.bucketStart).toBe('2026-06-01T14:30:00.000Z');
    });

    it('groups by model, labelling a null model and folding the tail into Other', async () => {
      const rows = Array.from({ length: 10 }, (_, index) =>
        row({ model: `model-${index}`, completion_tokens: 1000 - index }),
      );
      await seed([...rows, row({ model: null, prompt_tokens: 1, completion_tokens: 1 })]);
      const series = await get<UsageTimeseries>(`/api/usage/timeseries?${WINDOW}&groupBy=model`);
      expect(series.groups).toHaveLength(8);
      expect(series.groups[0]!.id).toBe('model-0');
      expect(series.groups.at(-1)).toEqual({ id: '__other__', label: 'Other' });
      const point = series.points.find((p) => p.requests.__other__)!;
      expect(point.requests.__other__).toBe(4);
      const total = Object.values(point.requests).reduce((sum, value) => sum + value, 0);
      expect(total).toBe(11);
    });

    it('labels key groups, with the anonymous bucket named', async () => {
      await seed([row(), row({ key_hash: KEY_B }), row({ key_hash: 'anonymous' })]);
      await db.insertInto('api_key_labels').values({ key_hash: KEY_A, label: 'Team A' }).execute();
      const series = await get<UsageTimeseries>(`/api/usage/timeseries?${WINDOW}&groupBy=key`);
      expect(series.groups.map((group) => group.label).sort()).toEqual(
        ['Anonymous', 'Team A', KEY_B.slice(0, 8)].sort(),
      );
    });

    it("splits each group's tokens into prompt and completion", async () => {
      await seed([
        row({ prompt_tokens: 100, completion_tokens: 50 }),
        row({ key_hash: KEY_B, prompt_tokens: 7, completion_tokens: 3 }),
        row({
          key_hash: KEY_B,
          prompt_tokens: null,
          completion_tokens: null,
          finish_reason: 'aborted',
        }),
      ]);
      const series = await get<UsageTimeseries>(`/api/usage/timeseries?${WINDOW}&groupBy=key`);
      const point = series.points.find((p) => p.requests[KEY_A])!;
      expect(point).toMatchObject({
        tokens: { [KEY_A]: 150, [KEY_B]: 10 },
        promptTokens: { [KEY_A]: 100, [KEY_B]: 7 },
        completionTokens: { [KEY_A]: 50, [KEY_B]: 3 },
        requests: { [KEY_A]: 1, [KEY_B]: 2 },
        requestsMissingTokens: 1,
      });
    });

    it('does not fold exactly eight groups', async () => {
      await seed(Array.from({ length: 8 }, (_, index) => row({ model: `m${index}` })));
      const series = await get<UsageTimeseries>(`/api/usage/timeseries?${WINDOW}&groupBy=model`);
      expect(series.groups.map((group) => group.id)).not.toContain('__other__');
    });

    it('rejects an unknown groupBy', async () => {
      await get(`/api/usage/timeseries?${WINDOW}&groupBy=nope`, 400);
    });
  });

  describe('managed keys', () => {
    const KEY_C = 'c'.repeat(64);

    it('names keys by their managed name, so older rows under the same hash count too', async () => {
      // Rows recorded before the key was imported, under the same keyed hash.
      await seed([row(), row(), row({ key_hash: KEY_B }), row({ key_hash: 'anonymous' })]);
      await manage(KEY_A, 'Open WebUI');
      await db
        .insertInto('api_key_labels')
        .values({ key_hash: KEY_A, label: 'Old label' })
        .execute();
      await db.insertInto('api_key_labels').values({ key_hash: KEY_B, label: 'Team B' }).execute();

      const result = await get<UsageBreakdown>(`/api/usage/breakdown?${WINDOW}`);
      expect(result.keys).toEqual([
        expect.objectContaining({
          keyHash: KEY_A,
          name: 'Open WebUI',
          keyState: 'active',
          requests: 2,
        }),
        expect.objectContaining({ keyHash: 'anonymous', name: null, keyState: null }),
        expect.objectContaining({ keyHash: KEY_B, name: null, keyState: null, label: 'Team B' }),
      ]);
      const series = await get<UsageTimeseries>(`/api/usage/timeseries?${WINDOW}&groupBy=key`);
      expect(series.groups.map((group) => group.label).sort()).toEqual(
        ['Anonymous', 'Open WebUI', 'Team B'].sort(),
      );
    });

    it('keeps a revoked key named, and says it is revoked', async () => {
      await seed([row({ key_hash: KEY_C })]);
      await manage(KEY_C, 'Old laptop', { revoked: true });
      const result = await get<UsageBreakdown>(`/api/usage/breakdown?${WINDOW}`);
      expect(result.keys[0]).toMatchObject({ name: 'Old laptop', keyState: 'revoked' });
      const series = await get<UsageTimeseries>(`/api/usage/timeseries?${WINDOW}&groupBy=key`);
      expect(series.groups[0]!.label).toBe('Old laptop (revoked)');
    });

    it('counts configured and used managed keys, leaving revoked ones out of the configured count', async () => {
      await seed([row(), row({ key_hash: KEY_B }), row({ key_hash: 'anonymous' })]);
      await manage(KEY_A, 'One');
      await manage(KEY_C, 'Unused');
      await manage('d'.repeat(64), 'Gone', { revoked: true });
      const summary = await get<UsageSummary>(`/api/usage/summary?${WINDOW}`);
      expect(summary.attribution).toEqual({
        distinctKeys: 3,
        anonymousRequests: 1,
        managedKeys: 2,
        managedKeysUsed: 1,
      });
    });
  });

  describe('breakdown', () => {
    it('breaks down by model, key, endpoint and outcome', async () => {
      await seed([
        row(),
        row(),
        row({ key_hash: KEY_B, model: 'model-b', endpoint: '/v1/completions' }),
        row({
          model: null,
          endpoint: '/v1/audio/transcriptions',
          prompt_tokens: null,
          completion_tokens: null,
          finish_reason: null,
        }),
        row({
          status: null,
          prompt_tokens: null,
          completion_tokens: null,
          finish_reason: 'aborted',
        }),
        row({ endpoint: '/v1/models', prompt_tokens: null, completion_tokens: null }),
        row({ status: 401, key_hash: 'c'.repeat(64) }),
      ]);
      await db.insertInto('api_key_labels').values({ key_hash: KEY_A, label: 'Team A' }).execute();
      const result = await get<UsageBreakdown>(`/api/usage/breakdown?${WINDOW}`);

      expect(result.models[0]).toEqual({
        model: 'model-a',
        requests: 3,
        promptTokens: 200,
        completionTokens: 100,
        requestsMissingTokens: 1,
      });
      expect(result.models.find((entry) => entry.model === null)).toMatchObject({
        requests: 1,
        promptTokens: null,
        requestsMissingTokens: 1,
      });
      expect(result.keys).toHaveLength(2);
      expect(result.keys[0]).toMatchObject({ keyHash: KEY_A, label: 'Team A', requests: 4 });
      expect(result.keys[1]).toMatchObject({ keyHash: KEY_B, label: null, requests: 1 });
      expect(result.endpoints.find((entry) => entry.endpoint === '/v1/models')).toMatchObject({
        excludedFromTotals: true,
        requests: 1,
      });
      expect(
        result.endpoints.find((entry) => entry.endpoint === '/v1/chat/completions'),
      ).toMatchObject({ excludedFromTotals: false, requests: 3 });
      expect(result.outcomes).toEqual(
        expect.arrayContaining([
          { status: 200, finishReason: 'stop', requests: 3 },
          { status: 200, finishReason: null, requests: 1 },
          { status: null, finishReason: 'aborted', requests: 1 },
        ]),
      );
      expect(result.truncated).toBe(false);
    });

    it('gives each key its cached tokens and failed requests', async () => {
      await seed([
        row({ cached_tokens: 40 }),
        row({ cached_tokens: 10 }),
        row({ status: 500, prompt_tokens: null, completion_tokens: null, finish_reason: null }),
        row({ finish_reason: 'upstream_disconnect', prompt_tokens: null, completion_tokens: null }),
        row({ key_hash: KEY_B }),
      ]);
      const result = await get<UsageBreakdown>(`/api/usage/breakdown?${WINDOW}`);
      expect(result.keys[0]).toMatchObject({
        keyHash: KEY_A,
        requests: 4,
        cachedTokens: 50,
        failedRequests: 2,
      });
      expect(result.keys[1]).toMatchObject({
        keyHash: KEY_B,
        cachedTokens: null,
        failedRequests: 0,
      });
    });

    it('caps long lists and says so', async () => {
      await seed(Array.from({ length: 101 }, (_, index) => row({ model: `m${index}` })));
      const result = await get<UsageBreakdown>(`/api/usage/breakdown?${WINDOW}`);
      expect(result.models).toHaveLength(100);
      expect(result.truncated).toBe(true);
    });
  });

  describe('latency', () => {
    it('uses completed requests only, and leaves TTFT null with no samples', async () => {
      await seed([
        row({ duration_ms: 1000, stream: false, ttft_ms: null }),
        row({ duration_ms: 3000, stream: false, ttft_ms: null }),
        row({ duration_ms: 99999, ttft_ms: 99999, status: 500, finish_reason: null }),
        row({ duration_ms: 99999, ttft_ms: 99999, finish_reason: 'aborted' }),
        row({ duration_ms: 99999, ttft_ms: 99999, finish_reason: 'upstream_disconnect' }),
        row({ duration_ms: 99999, ttft_ms: 99999, finish_reason: 'error' }),
        row({ duration_ms: 99999, ttft_ms: 99999, endpoint: '/v1/models' }),
        row({ duration_ms: 99999, ttft_ms: 99999, status: 401 }),
      ]);
      const result = await get<UsageLatency>(`/api/usage/latency?${WINDOW}`);
      expect(result.overall).toEqual({
        durationP50Ms: 2000,
        durationP95Ms: 2900,
        ttftP50Ms: null,
        ttftP95Ms: null,
        durationSamples: 2,
        ttftSamples: 0,
      });
      expect(result.models).toHaveLength(1);
    });

    it('fills empty buckets with nulls, not zeros', async () => {
      await seed([row({ ttft_ms: 40 }), row({ ttft_ms: 60 })]);
      const result = await get<UsageLatency>(`/api/usage/latency?${WINDOW}`);
      expect(result.overall).toMatchObject({ ttftP50Ms: 50, ttftSamples: 2 });
      expect(result.points).toHaveLength(24);
      expect(
        result.points.find((point) => point.bucketStart === '2026-06-01T10:00:00.000Z'),
      ).toMatchObject({ ttftP50Ms: 50, durationSamples: 2 });
      expect(
        result.points.find((point) => point.bucketStart === '2026-06-01T11:00:00.000Z'),
      ).toMatchObject({ durationP50Ms: null, ttftP50Ms: null, durationSamples: 0 });
    });

    it('returns null figures on an empty window', async () => {
      const result = await get<UsageLatency>(`/api/usage/latency?${WINDOW}`);
      expect(result.overall.durationP50Ms).toBeNull();
      expect(result.models).toEqual([]);
    });
  });

  describe('key labels', () => {
    const put = (keyHash: string, payload: unknown) =>
      app.inject({
        method: 'PUT',
        url: `/api/keys/${keyHash}/label`,
        headers: { cookie },
        payload: payload as object,
      });

    it('sets, changes and clears a label', async () => {
      await seed([row()]);
      const set = await put(KEY_A, { label: '  Team A  ' });
      expect(set.statusCode).toBe(200);
      expect(set.json()).toEqual({ keyHash: KEY_A, label: 'Team A' });
      await put(KEY_A, { label: 'Renamed' });
      const named = await get<UsageBreakdown>(`/api/usage/breakdown?${WINDOW}`);
      expect(named.keys[0]!.label).toBe('Renamed');
      for (const label of ['   ', null]) {
        expect((await put(KEY_A, { label })).json()).toEqual({ keyHash: KEY_A, label: null });
      }
    });

    it.each([
      ['a short hash', 'abc', { label: 'x' }],
      ['the anonymous bucket', 'anonymous', { label: 'x' }],
      ['a label that is too long', KEY_A, { label: 'x'.repeat(101) }],
      ['a missing label', KEY_A, {}],
    ])('rejects %s', async (_name, hash, payload) => {
      expect((await put(hash, payload)).statusCode).toBe(400);
    });

    it('needs a session', async () => {
      const response = await app.inject({
        method: 'PUT',
        url: `/api/keys/${KEY_A}/label`,
        payload: { label: 'x' },
      });
      expect(response.statusCode).toBe(401);
    });
  });
});

describe('usage API with the database down', () => {
  it('answers with a plain 500 and keeps login and health working', async () => {
    const db = createDb('postgres://secret-user:secret-pass@127.0.0.1:1/none', () => {});
    const config = {
      sessionSecret: 's'.repeat(32),
      adminUsername: 'admin',
      adminPasswordHash: await hashPassword('pw'),
    } as Config;
    const logs: string[] = [];
    const app = await buildDashboardServer({
      api: { config, db },
      logger: { level: 'info', stream: { write: (line: string) => void logs.push(line) } },
    });
    expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200);
    const login = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'admin', password: 'pw' },
    });
    expect(login.statusCode).toBe(200);
    const response = await app.inject({
      method: 'GET',
      url: '/api/usage/summary',
      headers: { cookie: `${login.cookies[0]!.name}=${login.cookies[0]!.value}` },
    });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: 'The request failed' });
    expect(logs.join('')).not.toContain('secret-pass');
    expect(logs.join('')).toContain('dashboard request failed');
    await app.close();
    await db.destroy();
  });
});
