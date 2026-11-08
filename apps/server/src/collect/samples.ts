import type {
  CounterIncrease,
  LatestMetric,
  MetricKind,
  MetricSeries,
} from '@vllm-dashboard/shared';
import { sql, type Kysely } from 'kysely';
import type { GpuPower } from '../costing/index.js';
import type { Database } from '../db/index.js';
import { POWER_METRIC } from './catalog.js';
import { COUNTER_MAX_GAP_MS } from './counters.js';

const DAY_SECONDS = 86_400;

export interface RetentionTier {
  resolutionSeconds: number;
  keepSeconds: number;
}

// Energy cost needs power history, so the coarsest tier is kept for two years.
export const RETENTION_TIERS: readonly RetentionTier[] = [
  { resolutionSeconds: 0, keepSeconds: 3 * DAY_SECONDS },
  { resolutionSeconds: 300, keepSeconds: 90 * DAY_SECONDS },
  { resolutionSeconds: 3600, keepSeconds: 730 * DAY_SECONDS },
];

// Gauges average weighted by the seconds each sample covers, so energy (value * seconds) survives
// every rollup unchanged. Counters add. Each tier moves atomically, so no sample is in two tiers.
async function rollUp(
  db: Kysely<Database>,
  from: RetentionTier,
  to: RetentionTier,
  now: Date,
): Promise<void> {
  // On a bucket boundary, so a coarse bucket only ever forms from complete data.
  const cutoffSeconds =
    Math.floor((now.getTime() / 1000 - from.keepSeconds) / to.resolutionSeconds) *
    to.resolutionSeconds;
  const cutoff = new Date(cutoffSeconds * 1000);
  await sql`
    WITH moved AS (
      DELETE FROM metric_samples
      WHERE resolution_seconds = ${from.resolutionSeconds} AND ts < ${cutoff}
      RETURNING *
    )
    INSERT INTO metric_samples
      (ts, resolution_seconds, source, target, metric, labels, kind, value, min_value, max_value, seconds)
    SELECT
      date_bin(make_interval(secs => ${to.resolutionSeconds}::double precision), ts, TIMESTAMPTZ 'epoch'),
      ${to.resolutionSeconds}::integer,
      source, target, metric, labels, kind,
      CASE WHEN kind = 'gauge' THEN sum(value * seconds) / NULLIF(sum(seconds), 0)
           ELSE sum(value) END,
      min(min_value), max(max_value), sum(seconds)
    FROM moved
    GROUP BY 1, source, target, metric, labels, kind
    ON CONFLICT (resolution_seconds, ts, source, target, metric, labels) DO UPDATE SET
      value = CASE WHEN metric_samples.kind = 'gauge'
        THEN (metric_samples.value * metric_samples.seconds + EXCLUDED.value * EXCLUDED.seconds)
             / NULLIF(metric_samples.seconds + EXCLUDED.seconds, 0)
        ELSE metric_samples.value + EXCLUDED.value END,
      min_value = LEAST(metric_samples.min_value, EXCLUDED.min_value),
      max_value = GREATEST(metric_samples.max_value, EXCLUDED.max_value),
      seconds = metric_samples.seconds + EXCLUDED.seconds
  `.execute(db);
}

export async function rollUpAndExpire(
  db: Kysely<Database>,
  now: Date,
  tiers: readonly RetentionTier[] = RETENTION_TIERS,
): Promise<void> {
  for (let index = 0; index + 1 < tiers.length; index += 1) {
    await rollUp(db, tiers[index]!, tiers[index + 1]!, now);
  }
  // Past the maximum gap a baseline can never be used, and renamed models would leave theirs forever.
  await db
    .deleteFrom('counter_baselines')
    .where('observed_at', '<', new Date(now.getTime() - COUNTER_MAX_GAP_MS))
    .execute();
  const last = tiers[tiers.length - 1]!;
  await db
    .deleteFrom('metric_samples')
    .where('resolution_seconds', '=', last.resolutionSeconds)
    .where('ts', '<', new Date(now.getTime() - last.keepSeconds * 1000))
    .execute();
}

// For gauges. A metric with no recent raw sample is unavailable, not zero.
export async function getLatestMetrics(
  db: Kysely<Database>,
  metrics: readonly string[],
  options: { now: Date; maxAgeSeconds: number },
): Promise<Record<string, LatestMetric>> {
  const since = new Date(options.now.getTime() - options.maxAgeSeconds * 1000);
  const rows = await db
    .selectFrom('metric_samples')
    .distinctOn(['metric', 'target', 'labels'])
    .select(['metric', 'target', 'labels', 'value', 'ts'])
    .where('resolution_seconds', '=', 0)
    .where('ts', '>=', since)
    .where('metric', 'in', metrics.length > 0 ? [...metrics] : [''])
    .orderBy('metric')
    .orderBy('target')
    .orderBy('labels')
    .orderBy('ts', 'desc')
    .execute();

  const result: Record<string, LatestMetric> = Object.fromEntries(
    metrics.map((metric) => [metric, { status: 'unavailable' }]),
  );
  for (const row of rows) {
    let entry = result[row.metric];
    if (entry?.status !== 'available') {
      entry = { status: 'available', series: [] };
      result[row.metric] = entry;
    }
    entry.series.push({
      target: row.target,
      labels: row.labels,
      value: row.value,
      at: row.ts.toISOString(),
    });
  }
  return result;
}

// Spans every tier, because a sample only ever lives in one.
export async function getMetricSeries(
  db: Kysely<Database>,
  options: { metric: string; from: Date; to: Date; stepSeconds: number },
): Promise<MetricSeries> {
  const { rows } = await sql<{
    at: Date;
    target: string;
    labels: Record<string, string>;
    kind: MetricKind;
    value: number | null;
    min_value: number | null;
    max_value: number | null;
  }>`
    SELECT
      date_bin(make_interval(secs => ${options.stepSeconds}::double precision), ts, TIMESTAMPTZ 'epoch') AS at,
      target, labels, kind,
      CASE WHEN kind = 'gauge' THEN sum(value * seconds) / NULLIF(sum(seconds), 0)
           ELSE sum(value) END AS value,
      min(min_value) AS min_value, max(max_value) AS max_value
    FROM metric_samples
    WHERE metric = ${options.metric} AND ts >= ${options.from} AND ts < ${options.to}
    GROUP BY 1, target, labels, kind
    ORDER BY target, labels, 1
  `.execute(db);

  const first = rows[0];
  if (!first) return { status: 'unavailable' };
  const series = new Map<
    string,
    Extract<MetricSeries, { status: 'available' }>['series'][number]
  >();
  for (const row of rows) {
    if (row.value === null) continue;
    const key = JSON.stringify([row.target, row.labels]);
    let entry = series.get(key);
    if (!entry) {
      entry = { target: row.target, labels: row.labels, points: [] };
      series.set(key, entry);
    }
    entry.points.push({
      at: row.at.toISOString(),
      value: row.value,
      min: row.min_value,
      max: row.max_value,
    });
  }
  return { status: 'available', kind: first.kind, series: [...series.values()] };
}

// Lets the dashboard compare vLLM's own token counts with the proxy's and show the gap.
export async function getCounterIncrease(
  db: Kysely<Database>,
  options: { metric: string; from: Date; to: Date },
): Promise<CounterIncrease> {
  const { rows } = await sql<{
    target: string;
    labels: Record<string, string>;
    increase: number;
  }>`
    SELECT target, labels, sum(value) AS increase
    FROM metric_samples
    WHERE metric = ${options.metric} AND kind = 'counter'
      AND ts >= ${options.from} AND ts < ${options.to}
    GROUP BY target, labels
    ORDER BY target, labels
  `.execute(db);
  if (rows.length === 0) return { status: 'unavailable' };
  const total = rows.reduce((sum, row) => sum + row.increase, 0);
  return { status: 'available', total, series: rows };
}

export async function getPowerHistory(
  db: Kysely<Database>,
  from: Date,
  to: Date,
): Promise<GpuPower[]> {
  const { rows } = await sql<{ gpu: string; watt_seconds: number; seconds: number }>`
    SELECT coalesce(labels->>'UUID', target || '/' || (labels->>'gpu'), target) AS gpu,
           sum(value * seconds) AS watt_seconds,
           sum(seconds) AS seconds
    FROM metric_samples
    WHERE metric = ${POWER_METRIC} AND ts >= ${from} AND ts < ${to}
    GROUP BY 1
    ORDER BY 1
  `.execute(db);
  return rows.map((row) => ({
    gpu: row.gpu,
    wattSeconds: row.watt_seconds,
    seconds: row.seconds,
  }));
}
