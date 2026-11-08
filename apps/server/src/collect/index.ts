// vLLM /metrics and dcgm-exporter scraping, rollups and the price list sync.
//
// Everything here runs on its own timers and swallows its own failures. A collector must never be
// able to fail or delay the proxy, so nothing awaits these loops and no error leaves them.
import type { PriceListStatus, SourceStatus } from '@vllm-dashboard/shared';
import type { Kysely } from 'kysely';
import type { Database } from '../db/index.js';
import { DCGM_CATALOG, VLLM_CATALOG } from './catalog.js';
import { fetchText as defaultFetchText, type FetchText } from './fetch-text.js';
import { getPriceListStatus, syncPriceList, type SyncResult } from './price-list.js';
import { rollUpAndExpire } from './samples.js';
import { createScraper, type CollectLogger } from './scraper.js';

const SCRAPE_INTERVAL_MS = 15_000;
const ROLLUP_INTERVAL_MS = 60 * 60 * 1000;
// Checked hourly against the stored last success, so a failure retries within the hour and a
// restart does not refetch.
const PRICE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const PRICE_SYNC_AGE_MS = 24 * 60 * 60 * 1000;

export interface CollectorOptions {
  db: Kysely<Database>;
  logger: CollectLogger;
  // Each is scraped on its own, so one being down marks only that one unavailable.
  vllmTargets: readonly string[];
  dcgmExporterUrl: string;
  fetchText?: FetchText;
  priceListUrl?: string;
  scrapeIntervalMs?: number;
}

export interface Collectors {
  sources(): SourceStatus[];
  // For a "sync now" button. Unlike the schedule, this runs whatever the age of the last sync.
  syncPriceListNow(): Promise<SyncResult>;
  priceListStatus(): Promise<PriceListStatus>;
  stop(): Promise<void>;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}

function repeat(
  intervalMs: number,
  task: () => Promise<void>,
  onError: (error: unknown) => void,
): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  const tick = (): void => {
    running = task()
      .catch(onError)
      .finally(() => {
        if (stopped) return;
        // Scheduled after the run ends, so a slow run can never overlap the next one.
        timer = setTimeout(tick, intervalMs);
        timer.unref();
      });
  };
  timer = setTimeout(tick, 0);
  timer.unref();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}

export function startCollectors(options: CollectorOptions): Collectors {
  const { db, logger } = options;
  const fetchText = options.fetchText ?? defaultFetchText;
  const intervalMs = options.scrapeIntervalMs ?? SCRAPE_INTERVAL_MS;
  const scrapers = [
    ...[...new Set(options.vllmTargets)].map((url) =>
      createScraper({ db, logger, fetchText, catalog: VLLM_CATALOG, url, intervalMs }),
    ),
    createScraper({
      db,
      logger,
      fetchText,
      catalog: DCGM_CATALOG,
      url: options.dcgmExporterUrl,
      intervalMs,
    }),
  ];
  const warn = (what: string) => (error: unknown) =>
    logger.warn(`${what} failed: ${messageOf(error)}`);
  const sync = () =>
    syncPriceList({
      db,
      logger,
      fetchText,
      ...(options.priceListUrl ? { url: options.priceListUrl } : {}),
    });

  const stops = [
    ...scrapers.map((scraper) =>
      repeat(
        intervalMs,
        () => scraper.scrape(),
        warn(`${scraper.status().source} scrape of ${scraper.status().target}`),
      ),
    ),
    repeat(ROLLUP_INTERVAL_MS, () => rollUpAndExpire(db, new Date()), warn('metric rollup')),
    repeat(
      PRICE_CHECK_INTERVAL_MS,
      async () => {
        const { lastSuccessAt } = await getPriceListStatus(db);
        const age = lastSuccessAt ? Date.now() - Date.parse(lastSuccessAt) : Infinity;
        if (age >= PRICE_SYNC_AGE_MS) await sync();
      },
      warn('price list sync'),
    ),
  ];

  return {
    sources: () => scrapers.map((scraper) => scraper.status()),
    syncPriceListNow: sync,
    priceListStatus: () => getPriceListStatus(db),
    stop: async () => {
      await Promise.all(stops.map((stop) => stop()));
    },
  };
}

export {
  getCounterIncrease,
  getLatestMetrics,
  getMetricSeries,
  getPowerHistory,
  rollUpAndExpire,
} from './samples.js';
export {
  getListedRates,
  getPriceListStatus,
  getVanishedTargets,
  searchPriceList,
  syncPriceList,
} from './price-list.js';
