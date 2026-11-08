import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Kysely } from 'kysely';
import { buildDashboardServer } from './api/index.js';
import { startCollectors, type Collectors } from './collect/index.js';
import { ConfigError, parseConfig, type Config } from './config.js';
import { createDb } from './db/index.js';
import { migrateToLatest } from './db/migrate.js';
import { migrateWithRetry } from './db/migrate-retry.js';
import { listenOrExit } from './listen.js';
import { buildProxyServer } from './proxy/index.js';
import { KeyStore, keySourceFromDb } from './proxy/keys.js';
import { insertInto, RequestRecorder } from './proxy/recorder.js';

// From dist/src this is apps/web/dist. Under tsx it does not exist, which leaves the UI to Vite.
const WEB_DIST_DIR = fileURLToPath(new URL('../../../web/dist/', import.meta.url));
// Docker sends SIGKILL after 10 seconds. Leave time to flush rows if a long generation holds on.
const PROXY_DRAIN_TIMEOUT_MS = 7000;

function loadConfig(): Config {
  try {
    return parseConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
}

const config = loadConfig();
const logger = { level: 'info' };

let collectors: Collectors | undefined;

const db = createDb(config.databaseUrl, (error) =>
  dashboard.log.error(`database pool error (code ${(error as { code?: string }).code})`),
);
// Created in both modes, so the dashboard can manage keys before production switches to managed.
const keys = new KeyStore(keySourceFromDb(db), config.keyHmacSecret, {
  info: (message) => dashboard.log.info(message),
  warn: (message) => dashboard.log.warn(message),
});
const dashboard = await buildDashboardServer({
  logger,
  webDistDir: WEB_DIST_DIR,
  api: { config, db, collectors: () => collectors, keys },
});
const recorder = new RequestRecorder({
  insert: insertInto(db),
  log: {
    info: (message) => dashboard.log.info(message),
    warn: (message) => dashboard.log.warn(message),
  },
});
const proxy = buildProxyServer({
  vllmBaseUrl: config.vllmBaseUrl,
  modelRoutes: config.vllmModelRoutes,
  keyHmacSecret: config.keyHmacSecret,
  ...(config.proxyAuthMode === 'managed'
    ? { managedAuth: { keys, upstreamApiKey: config.vllmUpstreamApiKey! } }
    : {}),
  recorder,
  logger,
});
// Only managed mode checks keys, so only it loads them. It starts at once, before the proxy listens.
if (config.proxyAuthMode === 'managed') keys.start();

const stopMigrating = new AbortController();

async function shutdown(): Promise<void> {
  stopMigrating.abort();
  const stoppingKeys = keys.stop();
  await Promise.allSettled([
    Promise.race([proxy.close(), delay(PROXY_DRAIN_TIMEOUT_MS)]),
    dashboard.close(),
    // A price list download can run long, and it is not worth holding up the recorder's flush.
    Promise.race([collectors?.stop(), delay(PROXY_DRAIN_TIMEOUT_MS)]),
  ]);
  await stoppingKeys;
  await recorder.stop();
  await db.destroy();
  process.exit(0);
}
process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());

await listenOrExit(proxy, 'proxy', config.proxyHost, config.proxyPort);
await listenOrExit(dashboard, 'dashboard', config.dashboardHost, config.dashboardPort);

// Last, and in the background, so neither a slow database nor a collector problem can stop the proxy
// from serving. Collectors wait for the tables, or for migrating to give up.
void migrateWithRetry({
  migrate: () => migrateToLatest(db as Kysely<unknown>),
  log: dashboard.log,
  signal: stopMigrating.signal,
}).then(() => {
  if (stopMigrating.signal.aborted) return;
  try {
    collectors = startCollectors({
      db,
      logger: {
        info: (message) => dashboard.log.info(message),
        warn: (message) => dashboard.log.warn(message),
      },
      vllmTargets: config.vllmBackendUrls,
      dcgmExporterUrl: config.dcgmExporterUrl,
    });
  } catch (error) {
    dashboard.log.error(`collectors did not start: ${(error as Error).message}`);
  }
});
