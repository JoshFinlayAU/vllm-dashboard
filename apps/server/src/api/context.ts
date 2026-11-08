import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { Collectors } from '../collect/index.js';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import type { KeyStore } from '../proxy/keys.js';

export interface ApiContext {
  config: Config;
  db: Kysely<Database>;
  // A getter, because collectors start after the servers are listening. Undefined until then, and
  // on a server built without them.
  collectors?: () => Collectors | undefined;
  // The proxy's key store, so that a key created or revoked here takes effect at once.
  keys?: KeyStore;
}

// One module of /api routes. Add it to API_ROUTES in routes.ts and it sits behind the session.
export type ApiRoutes = (app: FastifyInstance, context: ApiContext) => void | Promise<void>;

declare module 'fastify' {
  interface FastifyContextConfig {
    // Opens an /api route to callers without a session. Only login may set this.
    publicRoute?: boolean;
  }
}
