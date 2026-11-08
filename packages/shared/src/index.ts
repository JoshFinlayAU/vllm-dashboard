import { Type, type Static } from '@sinclair/typebox';

// Outside /api because everything under /api sits behind the admin session,
// and the container healthcheck has no session.
export const HEALTH_PATH = '/healthz';

export const HealthResponse = Type.Object({
  status: Type.Literal('ok'),
});
export type HealthResponse = Static<typeof HealthResponse>;

// key_hash for requests that carried no Authorization header. An HMAC is hex, so it cannot collide.
export const ANONYMOUS_KEY_HASH = 'anonymous';

// finish_reason values the proxy writes itself, alongside vLLM's own (stop, length, ...).
export const REQUEST_OUTCOMES = {
  // The client went away before the response finished. Tokens are null.
  aborted: 'aborted',
  // vLLM could not be reached, so the client got a 502.
  upstreamError: 'upstream_error',
  // vLLM broke the connection mid-response. Tokens are null.
  upstreamDisconnect: 'upstream_disconnect',
  // vLLM sent an error event inside a 200 stream.
  streamError: 'error',
} as const;

export * from './costing.js';
export * from './metrics.js';
export * from './usage-api.js';
export * from './dashboard-api.js';
export * from './keys-api.js';
