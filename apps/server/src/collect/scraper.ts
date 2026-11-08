import type { SourceStatus } from '@vllm-dashboard/shared';
import type { Insertable, Kysely } from 'kysely';
import type { CounterBaselinesTable, Database, MetricSamplesTable } from '../db/index.js';
import type { SourceCatalog } from './catalog.js';
import { CounterTracker } from './counters.js';
import { type FetchText } from './fetch-text.js';
import { parseMetrics } from './prometheus.js';

const SCRAPE_TIMEOUT_MS = 5_000;
const MAX_METRICS_BYTES = 16 * 1024 * 1024;
// Up to this many missed scrapes are bridged. Beyond it the gap counts as unknown, not as power.
const MAX_BRIDGED_INTERVALS = 3;

export interface CollectLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface ScraperOptions {
  db: Kysely<Database>;
  logger: CollectLogger;
  fetchText: FetchText;
  catalog: SourceCatalog;
  url: string;
  intervalMs: number;
  now?: () => Date;
}

export interface Scraper {
  scrape(): Promise<void>;
  status(): SourceStatus;
}

function pickLabels(
  labels: Record<string, string>,
  allowed: readonly string[],
): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const name of allowed) {
    const value = labels[name];
    if (value !== undefined) picked[name] = value;
  }
  return picked;
}

export function createScraper(options: ScraperOptions): Scraper {
  const { db, logger, catalog, intervalMs } = options;
  // Host and port only, because a URL can carry credentials and this reaches logs and the UI.
  const target = new URL(options.url).host;
  const label = `${catalog.source} metrics from ${target}`;
  const now = options.now ?? (() => new Date());
  const wanted = new Set(Object.keys(catalog.metrics));
  const tracker = new CounterTracker();
  let lastSuccess: Date | null = null;
  let restored = false;
  const status: SourceStatus = {
    source: catalog.source,
    target,
    state: 'pending',
    lastAttemptAt: null,
    lastSuccessAt: null,
    reason: null,
    missingMetrics: [],
    samplesDropped: 0,
  };

  // Logged on change only, because an absent exporter is a normal state on a machine with no GPU.
  const setState = (state: SourceStatus['state'], reason: string | null): void => {
    if (state !== status.state || reason !== status.reason) {
      logger.info(`${label}: ${state}${reason ? ` (${reason})` : ''}`);
    }
    status.state = state;
    status.reason = reason;
  };

  const coveredSeconds = (at: Date): number => {
    const interval = intervalMs / 1000;
    if (!lastSuccess) return interval;
    const elapsed = (at.getTime() - lastSuccess.getTime()) / 1000;
    return elapsed <= interval * MAX_BRIDGED_INTERVALS ? elapsed : interval;
  };

  return {
    status: () => ({ ...status, missingMetrics: [...status.missingMetrics] }),

    async scrape() {
      const at = now();
      status.lastAttemptAt = at.toISOString();
      const result = await options.fetchText(`${new URL('/metrics', options.url)}`, {
        timeoutMs: SCRAPE_TIMEOUT_MS,
        maxBytes: MAX_METRICS_BYTES,
      });
      if (!result.ok) {
        setState('unavailable', result.reason);
        return;
      }

      if (!restored) {
        restored = true;
        try {
          const saved = await db
            .selectFrom('counter_baselines')
            .select(['series', 'value', 'observed_at'])
            .where('source', '=', catalog.source)
            .where('target', '=', target)
            .execute();
          tracker.restore(
            saved.map((row) => [row.series, { value: row.value, atMs: row.observed_at.getTime() }]),
          );
        } catch {
          // No baselines to go on, so this scrape becomes the baseline, as on a first run.
          logger.warn(`${label}: could not read saved counter baselines`);
        }
      }

      const seconds = coveredSeconds(at);
      const baselines = new Map<string, Insertable<CounterBaselinesTable>>();
      const seen = new Set<string>();
      const rows = new Map<string, Insertable<MetricSamplesTable>>();
      for (const sample of parseMetrics(result.text, wanted)) {
        const entry = catalog.metrics[sample.name]!;
        const labels = pickLabels(sample.labels, catalog.labels);
        const key = `${sample.name}${JSON.stringify(labels)}`;
        seen.add(sample.name);
        const base = {
          ts: at,
          resolution_seconds: 0,
          source: catalog.source,
          target,
          metric: sample.name,
          labels: JSON.stringify(labels),
          kind: entry.kind,
          seconds,
        };
        if (entry.kind === 'gauge') {
          rows.set(key, {
            ...base,
            value: sample.value,
            min_value: sample.value,
            max_value: sample.value,
          });
        } else {
          const change = tracker.observe(key, sample.value, at);
          baselines.set(key, {
            source: catalog.source,
            target,
            series: key,
            value: sample.value,
            observed_at: at,
          });
          if (change) {
            rows.set(key, { ...base, value: change.increase, seconds: change.seconds });
          }
        }
      }
      tracker.finishScrape(at);
      lastSuccess = at;
      status.lastSuccessAt = at.toISOString();
      status.missingMetrics = [...wanted].filter((name) => !seen.has(name));
      setState('ok', null);

      if (rows.size === 0 && baselines.size === 0) return;
      try {
        // Together, so a restart can neither count an increase twice nor lose one.
        await db.transaction().execute(async (trx) => {
          if (rows.size > 0) {
            await trx
              .insertInto('metric_samples')
              .values([...rows.values()])
              .onConflict((conflict) => conflict.doNothing())
              .execute();
          }
          if (baselines.size > 0) {
            await trx
              .insertInto('counter_baselines')
              .values([...baselines.values()])
              .onConflict((conflict) =>
                conflict.columns(['source', 'target', 'series']).doUpdateSet((eb) => ({
                  value: eb.ref('excluded.value'),
                  observed_at: eb.ref('excluded.observed_at'),
                })),
              )
              .execute();
          }
        });
      } catch {
        status.samplesDropped += rows.size;
        logger.warn(
          `${label}: dropped ${rows.size} samples, database write failed ` +
            `(${status.samplesDropped} dropped so far)`,
        );
      }
    },
  };
}
