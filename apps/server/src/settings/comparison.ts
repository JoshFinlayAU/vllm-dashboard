// Loads what the pure cost functions need. This is the seam between Postgres and costing/.
import type { CostComparison, KeyCosts, ModelUsage } from '@vllm-dashboard/shared';
import { sql, type Kysely } from 'kysely';
import { POWER_METRIC } from '../collect/catalog.js';
import { getListedRates, getPriceListStatus } from '../collect/price-list.js';
import { getPowerHistory } from '../collect/samples.js';
import { bucketStarts, describeKeys, type UsageWindow } from '../api/usage.js';
import { buildKeyCosts, type KeyModelUsage } from '../costing/by-key.js';
import { buildComparison, localCost } from '../costing/index.js';
import type { Database } from '../db/index.js';
import { getLocalCostInputs, getRateOverrides, listMappings } from './store.js';

const KNOWN = sql`prompt_tokens IS NOT NULL AND completion_tokens IS NOT NULL`;

interface UsageRow {
  model: string | null;
  requests: string;
  missing: string;
  cached_unknown: string;
  prompt: string | null;
  cached: string | null;
  completion: string | null;
}

const toModelUsage = (row: UsageRow): ModelUsage => ({
  model: row.model,
  requests: Number(row.requests),
  requestsMissingTokens: Number(row.missing),
  requestsCachedUnknown: Number(row.cached_unknown),
  promptTokens: Number(row.prompt ?? 0),
  cachedTokens: Number(row.cached ?? 0),
  completionTokens: Number(row.completion ?? 0),
});

// Failed requests used no tokens, and /v1/models never has any, so neither counts as missing.
export async function getUsageByModel(
  db: Kysely<Database>,
  from: Date,
  to: Date,
): Promise<ModelUsage[]> {
  const known = KNOWN;
  const { rows } = await sql<UsageRow>`
    SELECT model,
      count(*) AS requests,
      count(*) FILTER (WHERE NOT (${known})) AS missing,
      count(*) FILTER (WHERE ${known} AND cached_tokens IS NULL) AS cached_unknown,
      sum(prompt_tokens) FILTER (WHERE ${known}) AS prompt,
      sum(cached_tokens) FILTER (WHERE ${known}) AS cached,
      sum(completion_tokens) FILTER (WHERE ${known}) AS completion
    FROM requests
    WHERE requested_at >= ${from} AND requested_at < ${to}
      AND endpoint NOT LIKE '/v1/models%'
      AND (status IS NULL OR status BETWEEN 200 AND 299)
    GROUP BY model
    ORDER BY model
  `.execute(db);
  return rows.map(toModelUsage);
}

// The same rows and rules as getUsageByModel, split by key and time bucket as well.
export async function getUsageByKeyModel(
  db: Kysely<Database>,
  window: Pick<UsageWindow, 'from' | 'to' | 'bucket' | 'tz'>,
): Promise<KeyModelUsage[]> {
  const known = KNOWN;
  const { rows } = await sql<UsageRow & { key_hash: string; bucket: Date }>`
    SELECT date_trunc(${window.bucket}, requested_at, ${window.tz}) AS bucket,
      key_hash,
      model,
      count(*) AS requests,
      count(*) FILTER (WHERE NOT (${known})) AS missing,
      count(*) FILTER (WHERE ${known} AND cached_tokens IS NULL) AS cached_unknown,
      sum(prompt_tokens) FILTER (WHERE ${known}) AS prompt,
      sum(cached_tokens) FILTER (WHERE ${known}) AS cached,
      sum(completion_tokens) FILTER (WHERE ${known}) AS completion
    FROM requests
    WHERE requested_at >= ${window.from} AND requested_at < ${window.to}
      AND endpoint NOT LIKE '/v1/models%'
      AND (status IS NULL OR status BETWEEN 200 AND 299)
    GROUP BY 1, 2, 3
    ORDER BY 1, 2, 3
  `.execute(db);
  return rows.map((row) => ({
    ...toModelUsage(row),
    keyHash: row.key_hash,
    bucketStart: row.bucket.toISOString(),
  }));
}

// Where local cost can start accruing. Each side is the minimum of an indexed column.
export async function getCollectionStart(db: Kysely<Database>): Promise<Date | null> {
  const [request, power] = await Promise.all([
    db
      .selectFrom('requests')
      .select((eb) => eb.fn.min('requested_at').as('at'))
      .executeTakeFirst(),
    db
      .selectFrom('metric_samples')
      .select((eb) => eb.fn.min('ts').as('at'))
      .where('metric', '=', POWER_METRIC)
      .executeTakeFirst(),
  ]);
  const times = [request?.at, power?.at].filter((at) => at != null);
  return times.length === 0 ? null : new Date(Math.min(...times.map((at) => at.getTime())));
}

export async function getCostComparison(
  db: Kysely<Database>,
  options: { from: Date; to: Date; now?: Date },
): Promise<CostComparison> {
  const now = options.now ?? new Date();
  // Hardware accrues by the clock, so a period running into the future must stop at now.
  const to = options.to > now ? now : options.to;
  const { from } = options;
  const mappings = await listMappings(db);
  const targets = [...new Set(mappings.map((mapping) => mapping.providerModel))];
  const [usage, overrides, priceList, priceListStatus, localCostInputs, power, collectionStart] =
    await Promise.all([
      getUsageByModel(db, from, to),
      getRateOverrides(db, targets),
      getListedRates(db, targets),
      getPriceListStatus(db),
      getLocalCostInputs(db),
      getPowerHistory(db, from, to),
      getCollectionStart(db),
    ]);
  return buildComparison({
    from,
    to,
    usage,
    mappings,
    overrides,
    priceList,
    priceListStatus,
    localCostInputs,
    power,
    collectionStart,
  });
}

export async function getKeyCosts(
  db: Kysely<Database>,
  window: UsageWindow,
  now: Date = new Date(),
): Promise<KeyCosts> {
  // As in getCostComparison: hardware accrues by the clock, so stop at now.
  const scoped = { ...window, to: window.to > now ? now : window.to };
  const mappings = await listMappings(db);
  const targets = [...new Set(mappings.map((mapping) => mapping.providerModel))];
  const [usage, starts, overrides, priceList, localCostInputs, power, collectionStart] =
    await Promise.all([
      getUsageByKeyModel(db, scoped),
      bucketStarts(db, scoped),
      getRateOverrides(db, targets),
      getListedRates(db, targets),
      getLocalCostInputs(db),
      getPowerHistory(db, scoped.from, scoped.to),
      getCollectionStart(db),
    ]);
  const identities = await describeKeys(db, [...new Set(usage.map((row) => row.keyHash))]);
  return buildKeyCosts({
    from: scoped.from,
    to: scoped.to,
    bucket: scoped.bucket,
    bucketStarts: starts,
    usage,
    mappings,
    overrides,
    priceList,
    local: localCost(scoped.from, scoped.to, power, localCostInputs, collectionStart),
    identities,
  });
}
