import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import type { IncomingHttpHeaders } from 'node:http';
import { ANONYMOUS_KEY_HASH, REQUEST_OUTCOMES } from '@vllm-dashboard/shared';
import {
  fastify,
  LogController,
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import { Agent, request as upstreamRequest } from 'undici';
import { normalizeBackendUrl } from '../config.js';
import { bearerKey, type KeyStore } from './keys.js';
import type { Recorder } from './recorder.js';
import { inspectJsonBody, type InspectedBody } from './request-body.js';
import { filterModelList, scopedModel } from './scope.js';
import { SseTee } from './sse.js';
import { factsFromPayload, type ResponseFacts } from './usage.js';

// Long prompts and base64 images exceed Fastify's default 1 MiB.
const PROXY_BODY_LIMIT_BYTES = 256 * 1024 * 1024;
// Bigger non-streaming responses, such as embeddings, are forwarded but recorded with null tokens.
const MAX_CAPTURED_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_LABEL_LENGTH = 256;
// Below vLLM's 5 second keep-alive, so a pooled connection is not reused just as uvicorn closes it.
const UPSTREAM_KEEP_ALIVE_MS = 2000;
const USAGE_ENDPOINTS = new Set(['/v1/chat/completions', '/v1/completions']);
const PLACEHOLDER_ORIGIN = 'http://proxy.invalid';
const MODEL_LIST_PATH = '/v1/models';
// vLLM's adapter management. Loading an adapter adds a model, so a scoped key may never call these,
// whatever its body says. Unscoped keys reach them as before, when vLLM has them switched on.
const SCOPED_KEY_REFUSED_PATHS = new Set(['/v1/load_lora_adapter', '/v1/unload_lora_adapter']);

const HOP_BY_HOP_HEADERS = [
  'connection',
  'expect',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

export interface ProxyOptions {
  // Where anything without a route goes.
  vllmBaseUrl: string;
  // Model id to base URL. Matched exactly against the model field of a JSON request body.
  modelRoutes?: ReadonlyMap<string, string>;
  keyHmacSecret: string;
  // Absent means passthrough: the client's Authorization goes to vLLM untouched.
  managedAuth?: { keys: KeyStore; upstreamApiKey: string };
  recorder: Recorder;
  logger?: FastifyServerOptions['logger'];
}

// Stops /v1/../metrics and the like from reaching vLLM's non-/v1 endpoints once normalised.
function resolveTarget(rawUrl: string): { pathname: string; search: string } | null {
  const parsed = URL.parse(rawUrl, PLACEHOLDER_ORIGIN);
  if (parsed?.origin !== PLACEHOLDER_ORIGIN || !parsed.pathname.startsWith('/v1/')) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  return decoded.split(/[\\/]/).includes('..') ? null : parsed;
}

function withoutHopByHop(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const result = { ...headers };
  const connection = headers.connection;
  const named = typeof connection === 'string' ? connection.split(',') : [];
  for (const name of [...HOP_BY_HOP_HEADERS, ...named.map((n) => n.trim().toLowerCase())]) {
    delete result[name];
  }
  return result;
}

export function hashKey(authorization: string | undefined, secret: string): string {
  if (!authorization) return ANONYMOUS_KEY_HASH;
  const [scheme, ...rest] = authorization.split(' ');
  const key = scheme?.toLowerCase() === 'bearer' ? rest.join(' ') : authorization;
  return createHmac('sha256', secret).update(key).digest('hex');
}

function label(value: string | null, maxLength = MAX_LABEL_LENGTH): string | null {
  return value === null ? null : value.replaceAll('\0', '').slice(0, maxLength);
}

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown';
}

const NO_FACTS: ResponseFacts = { usage: null, finishReason: null, model: null };

async function forward(
  request: FastifyRequest,
  reply: FastifyReply,
  target: { pathname: string; search: string },
  options: ProxyOptions,
  dispatcher: Agent,
  backendFor: (model: string | null) => string,
  log: FastifyBaseLogger,
  keyId: string | null,
  // Replaces a successful response body whole, or returns null to fail it. Only the model list of a
  // scoped key uses it, and that list is small, so it is buffered.
  rewrite?: (body: Buffer) => Buffer | null,
): Promise<void> {
  const requestedAt = new Date();
  const started = performance.now();
  const res = reply.raw;
  const abort = new AbortController();
  // The client may have left while its body was being read, before this listener existed.
  let clientGone = request.raw.socket.destroyed;
  if (clientGone) abort.abort();
  res.once('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
      abort.abort();
    }
  });

  let backend = backendFor(null);
  let inspected: InspectedBody | null = null;
  let status: number | null = null;
  let facts = NO_FACTS;
  let tee: SseTee | null = null;
  let outcome: string | null;

  try {
    // Non-JSON bodies, such as multipart audio, are never read: their stream goes straight through.
    const buffered = Buffer.isBuffer(request.body) ? request.body : null;
    inspected = buffered
      ? inspectJsonBody(buffered, request.method === 'POST' && USAGE_ENDPOINTS.has(target.pathname))
      : null;

    backend = backendFor(inspected?.model ?? null);

    const headers = withoutHopByHop(request.raw.headers);
    delete headers.host;
    if (options.managedAuth) {
      // vLLM does not check OPTIONS, so a preflight goes through with no key at all.
      if (request.method === 'OPTIONS') delete headers.authorization;
      else headers.authorization = `Bearer ${options.managedAuth.upstreamApiKey}`;
    }
    // The tee needs plain text. Forwarding is unaffected, because vLLM does not compress anyway.
    delete headers['accept-encoding'];
    if (inspected?.injectedUsage) delete headers['content-length'];

    const hasRawBody =
      !buffered &&
      (request.raw.headers['transfer-encoding'] !== undefined ||
        Number(request.raw.headers['content-length'] ?? 0) > 0);

    const upstream = await upstreamRequest(`${backend}${target.pathname}${target.search}`, {
      method: request.method as 'POST',
      headers,
      body: inspected?.body ?? (hasRawBody ? request.raw : null),
      signal: abort.signal,
      dispatcher,
    });

    status = upstream.statusCode;
    const responseHeaders = withoutHopByHop(upstream.headers as IncomingHttpHeaders);
    const contentType = String(responseHeaders['content-type'] ?? '');
    const readable =
      inspected?.isJsonObject === true && status < 400 && !responseHeaders['content-encoding'];
    if (readable && contentType.includes('text/event-stream')) {
      tee = new SseTee(inspected?.injectedUsage === true);
      delete responseHeaders['content-length'];
    }
    const captured: Buffer[] = [];
    let capturedBytes = readable && contentType.includes('json') ? 0 : Infinity;

    if (rewrite && status === 200) {
      const parts: Buffer[] = [];
      let size = 0;
      for await (const chunk of upstream.body as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_CAPTURED_RESPONSE_BYTES)
          throw Object.assign(new Error(), { code: 'REWRITE_TOO_BIG' });
        parts.push(chunk);
      }
      const rewritten = rewrite(Buffer.concat(parts));
      if (!rewritten) throw Object.assign(new Error(), { code: 'REWRITE_UNREADABLE' });
      responseHeaders['content-length'] = String(rewritten.length);
      res.writeHead(status, responseHeaders);
      res.end(rewritten);
      outcome = null;
    } else {
      res.writeHead(status, responseHeaders);

      const write = async (chunk: Buffer): Promise<void> => {
        if (!res.write(chunk)) await once(res, 'drain', { signal: abort.signal });
      };

      for await (const chunk of upstream.body as AsyncIterable<Buffer>) {
        for (const piece of tee ? tee.push(chunk) : [chunk]) {
          await write(piece);
        }
        capturedBytes += chunk.length;
        if (capturedBytes <= MAX_CAPTURED_RESPONSE_BYTES) captured.push(chunk);
      }
      const tail = tee?.end();
      if (tail) await write(tail);
      res.end();

      if (tee) {
        facts = { usage: tee.usage, finishReason: tee.finishReason, model: tee.model };
      } else if (capturedBytes <= MAX_CAPTURED_RESPONSE_BYTES && captured.length > 0) {
        try {
          facts = factsFromPayload(JSON.parse(Buffer.concat(captured).toString('utf8')));
        } catch {
          facts = NO_FACTS;
        }
      }
      outcome = facts.finishReason;
    }
  } catch (error) {
    if (clientGone) {
      outcome = REQUEST_OUTCOMES.aborted;
    } else if (res.headersSent) {
      outcome = REQUEST_OUTCOMES.upstreamDisconnect;
      log.warn(`upstream ${backend} broke mid-response (code ${codeOf(error)})`);
      res.destroy();
    } else {
      outcome = REQUEST_OUTCOMES.upstreamError;
      status = 502;
      log.warn(`upstream ${backend} request failed (code ${codeOf(error)})`);
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'vLLM is unavailable.',
            type: 'BadGatewayError',
            param: null,
            code: 502,
          },
        }),
      );
    }
    facts = { ...NO_FACTS, model: tee?.model ?? null };
  }

  try {
    options.recorder.record({
      requested_at: requestedAt,
      key_hash: hashKey(request.headers.authorization, options.keyHmacSecret),
      key_id: keyId,
      endpoint: label(target.pathname)!,
      // vLLM answers with its first served name, so an alias only survives from the request.
      model: label(inspected?.model ?? facts.model ?? null),
      backend,
      status,
      stream: inspected?.stream ?? false,
      prompt_tokens: facts.usage?.promptTokens ?? null,
      completion_tokens: facts.usage?.completionTokens ?? null,
      cached_tokens: facts.usage?.cachedTokens ?? null,
      ttft_ms: tee?.firstTokenAt != null ? Math.round(tee.firstTokenAt - started) : null,
      duration_ms: Math.round(performance.now() - started),
      finish_reason: outcome,
    });
  } catch (error) {
    log.error(`request recorder failed (code ${codeOf(error)})`);
  }
}

// vLLM's own 401, byte for byte, so a client cannot tell which of the two refused it.
const UNAUTHORIZED_BODY = '{"error":"Unauthorized"}';

// A key that is valid but limited to other models. Shaped like vLLM's other errors.
function forbiddenBody(model: string | null): string {
  const message =
    model === null
      ? 'This API key is limited to selected models, so each request must name one in the model field of a JSON body.'
      : `This API key is not allowed to use the model ${JSON.stringify(label(model))}.`;
  return JSON.stringify({
    error: { message, type: 'PermissionDeniedError', param: 'model', code: 403 },
  });
}

function refuse(
  request: FastifyRequest,
  reply: FastifyReply,
  target: { pathname: string },
  options: ProxyOptions,
  keyId: string | null,
  log: FastifyBaseLogger,
  status: 401 | 403 = 401,
  body = UNAUTHORIZED_BODY,
): FastifyReply {
  const started = performance.now();
  const buffered = Buffer.isBuffer(request.body) ? request.body : null;
  const inspected = buffered ? inspectJsonBody(buffered, false) : null;
  try {
    options.recorder.record({
      requested_at: new Date(),
      key_hash: hashKey(request.headers.authorization, options.keyHmacSecret),
      key_id: keyId,
      endpoint: label(target.pathname)!,
      model: label(inspected?.model ?? null),
      // Never sent anywhere.
      backend: null,
      status,
      stream: inspected?.stream ?? false,
      duration_ms: Math.round(performance.now() - started),
      finish_reason: null,
    });
  } catch (error) {
    log.error(`request recorder failed (code ${codeOf(error)})`);
  }
  return reply.code(status).type('application/json').send(body);
}

export function buildProxyServer(options: ProxyOptions): FastifyInstance {
  const defaultBackend = normalizeBackendUrl(options.vllmBaseUrl);
  const routes = new Map(
    [...(options.modelRoutes ?? [])].map(([model, url]) => [model, normalizeBackendUrl(url)]),
  );
  const backendFor = (model: string | null) =>
    (model === null ? undefined : routes.get(model)) ?? defaultBackend;
  // Long generations can sit silent for minutes, so nothing here may time them out.
  const dispatcher = new Agent({
    headersTimeout: 0,
    bodyTimeout: 0,
    keepAliveTimeout: UPSTREAM_KEEP_ALIVE_MS,
  });

  const app = fastify({
    logger: options.logger ?? false,
    bodyLimit: PROXY_BODY_LIMIT_BYTES,
    requestTimeout: 0,
    logController: new LogController({ disableRequestLogging: true }),
  });

  app.removeAllContentTypeParsers();
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) =>
    done(null, body),
  );
  app.addContentTypeParser('*', (_request, _payload, done) => done(null));

  app.all('/v1/*', async (request, reply) => {
    const target = resolveTarget(request.url);
    if (!target) {
      return reply.code(404).send({ error: 'Not Found' });
    }
    let keyId: string | null = null;
    let rewrite: ((body: Buffer) => Buffer | null) | undefined;
    const { managedAuth } = options;
    if (managedAuth && request.method !== 'OPTIONS') {
      await managedAuth.keys.whenReady();
      const check = managedAuth.keys.check(bearerKey(request.headers.authorization));
      if (!check.ok) return refuse(request, reply, target, options, check.keyId, app.log);
      keyId = check.keyId;
      const allowed = check.models;
      if (allowed) {
        if (request.method === 'GET' && target.pathname === MODEL_LIST_PATH) {
          rewrite = (body) => filterModelList(body, allowed);
        } else {
          const body = Buffer.isBuffer(request.body) ? request.body : null;
          // Only GET of the list is filtered, so anything else sent to it is refused outright.
          const model =
            target.pathname === MODEL_LIST_PATH || SCOPED_KEY_REFUSED_PATHS.has(target.pathname)
              ? null
              : scopedModel(body);
          if (model === null || !allowed.has(model)) {
            const body403 = forbiddenBody(model);
            return refuse(request, reply, target, options, keyId, app.log, 403, body403);
          }
        }
      }
    }
    reply.hijack();
    await forward(request, reply, target, options, dispatcher, backendFor, app.log, keyId, rewrite);
    return reply;
  });

  app.addHook('onClose', () => dispatcher.destroy());

  return app;
}
