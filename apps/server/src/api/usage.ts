import {
  ALL_TRAFFIC_GROUP_ID,
  type ApiKey,
  ANONYMOUS_KEY_HASH,
  ANONYMOUS_LABEL,
  BREAKDOWN_LIMIT,
  OTHER_GROUP_ID,
  REQUEST_OUTCOMES,
  TimeseriesQuery,
  UNKNOWN_MODEL_GROUP_ID,
  UsageBreakdown,
  UsageLatency,
  UsageQuery,
  UsageSummary,
  UsageTimeseries,
  type TimeseriesPoint,
  type UsageGroupBy,
} from '@vllm-dashboard/shared';
import { sql, type Expression, type Kysely, type RawBuilder, type SqlBool } from 'kysely';
import type { Database } from '../db/index.js';
import { toApiKey } from '../proxy/keys.js';
import type { ApiRoutes } from './context.js';

const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_WINDOW_MS = 400 * 24 * 60 * 60 * 1000;
const MAX_HOURLY_WINDOW_MS = 48 * 60 * 60 * 1000;
// Eight categorical colours: seven groups and Other, unless exactly eight fit.
const MAX_GROUPS = 8;
const SHORT_HASH_LENGTH = 8;

type Bucket = 'hour' | 'day';

export interface UsageWindow {
  from: Date;
  to: Date;
  tz: string;
  model: string | undefined;
  keyHash: string | undefined;
  bucket: Bucket;
}

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function parseTime(value: string | undefined, fallback: Date, name: string): Date {
  if (value === undefined) return fallback;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw badRequest(`${name} is not a valid time`);
  return parsed;
}

export function parseWindow(query: UsageQuery, now: Date = new Date()): UsageWindow {
  const to = parseTime(query.to, now, 'to');
  const from = parseTime(query.from, new Date(to.getTime() - DEFAULT_WINDOW_MS), 'from');
  const span = to.getTime() - from.getTime();
  if (span <= 0) throw badRequest('from must be before to');
  if (span > MAX_WINDOW_MS) throw badRequest('The window is limited to 400 days');
  const tz = query.tz ?? 'UTC';
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
  } catch {
    throw badRequest('tz is not a known time zone');
  }
  return {
    from,
    to,
    tz,
    model: query.model,
    keyHash: query.keyHash,
    bucket: span <= MAX_HOURLY_WINDOW_MS ? 'hour' : 'day',
  };
}

// Traffic that is not inference. It stays out of every total, and the UI shows how much there was.
const IS_MODEL_LIST = sql<SqlBool>`(endpoint = '/v1/models' OR endpoint LIKE '/v1/models/%')`;
// Coalesced because a request with no response has a null status, which NOT would turn into null.
const IS_AUTH_FAILURE = sql<SqlBool>`coalesce(status IN (401, 403) AND NOT ${IS_MODEL_LIST}, false)`;
const COUNTED = sql<SqlBool>`(NOT ${IS_MODEL_LIST} AND status IS DISTINCT FROM 401 AND status IS DISTINCT FROM 403)`;
const NO_TOKEN_COUNT = sql<SqlBool>`(prompt_tokens IS NULL OR completion_tokens IS NULL)`;
// A failed response used no tokens, so only a success or no response at all leaves usage unknown.
// getUsageByModel and getTokenGap draw the same line, so the pages agree.
const MISSING_TOKENS = sql<SqlBool>`(${NO_TOKEN_COUNT} AND (status IS NULL OR status BETWEEN 200 AND 299))`;
const FAILED_NO_TOKENS = sql<SqlBool>`(${NO_TOKEN_COUNT} AND status >= 300)`;
const IS_ABORTED = sql<SqlBool>`finish_reason = ${REQUEST_OUTCOMES.aborted}`;
const IS_ERROR = sql<SqlBool>`(status >= 400 OR finish_reason IN (${REQUEST_OUTCOMES.upstreamDisconnect}, ${REQUEST_OUTCOMES.streamError}))`;
const IS_COMPLETED = sql<SqlBool>`(status >= 200 AND status < 300 AND finish_reason IS DISTINCT FROM ${REQUEST_OUTCOMES.aborted} AND finish_reason IS DISTINCT FROM ${REQUEST_OUTCOMES.upstreamDisconnect} AND finish_reason IS DISTINCT FROM ${REQUEST_OUTCOMES.streamError})`;

function scoped(db: Kysely<Database>, window: UsageWindow, withKeyFilter = true) {
  let query = db
    .selectFrom('requests')
    .where('requested_at', '>=', window.from)
    .where('requested_at', '<', window.to);
  if (window.model !== undefined) query = query.where('model', '=', window.model);
  if (withKeyFilter && window.keyHash !== undefined) {
    query = query.where('key_hash', '=', window.keyHash);
  }
  return query;
}

const count = (filter: Expression<SqlBool>): RawBuilder<string> =>
  sql<string>`count(*) FILTER (WHERE ${filter})`;
const sumOf = (column: string, filter: Expression<SqlBool>): RawBuilder<string | null> =>
  sql<string | null>`sum(${sql.ref(column)}) FILTER (WHERE ${filter})`;

// pg returns bigint as a string. Token totals stay far below 2^53.
const toNumber = (value: string | number): number => Number(value);
const toNullable = (value: string | number | null): number | null =>
  value === null ? null : Number(value);

function bucketExpression(window: UsageWindow): RawBuilder<Date> {
  return sql<Date>`date_trunc(${window.bucket}, requested_at, ${window.tz})`;
}

export async function bucketStarts(db: Kysely<Database>, window: UsageWindow): Promise<string[]> {
  const step = window.bucket === 'hour' ? '1 hour' : '1 day';
  const { rows } = await sql<{ bucket: Date }>`
    SELECT generate_series(
      date_trunc(${window.bucket}, ${window.from}::timestamptz, ${window.tz}),
      ${window.to}::timestamptz - interval '1 microsecond',
      ${step}::interval,
      ${window.tz}
    ) AS bucket
  `.execute(db);
  return rows.map((row) => row.bucket.toISOString());
}

interface GroupedRow {
  bucket: string;
  id: string;
  tokens: number;
  prompt?: number;
  completion?: number;
  requests: number;
  missing: number;
}

// Keeps the largest groups and folds the tail into Other, so a chart never needs a ninth colour.
export function foldGroups(rows: GroupedRow[], limit: number = MAX_GROUPS): Map<string, string> {
  const totals = new Map<string, { tokens: number; requests: number }>();
  for (const { id, tokens, requests } of rows) {
    const total = totals.get(id) ?? { tokens: 0, requests: 0 };
    totals.set(id, { tokens: total.tokens + tokens, requests: total.requests + requests });
  }
  const ranked = [...totals.entries()]
    .sort(
      ([idA, a], [idB, b]) =>
        b.tokens - a.tokens || b.requests - a.requests || idA.localeCompare(idB),
    )
    .map(([id]) => id);
  const kept = ranked.length <= limit ? ranked : ranked.slice(0, limit - 1);
  return new Map(ranked.map((id) => [id, kept.includes(id) ? id : OTHER_GROUP_ID]));
}

export function shortHash(keyHash: string): string {
  return keyHash === ANONYMOUS_KEY_HASH ? ANONYMOUS_LABEL : keyHash.slice(0, SHORT_HASH_LENGTH);
}

// Managed keys by hash. A request row stores the same keyed hash, so history from before a key was
// managed, such as an imported key, maps to it as well.
async function managedKeys(db: Kysely<Database>, hashes: string[]): Promise<Map<string, ApiKey>> {
  const wanted = hashes.filter((hash) => hash !== ANONYMOUS_KEY_HASH && hash !== OTHER_GROUP_ID);
  if (wanted.length === 0) return new Map();
  const rows = await db
    .selectFrom('api_keys')
    .selectAll()
    .where('key_hash', 'in', wanted)
    .execute();
  return new Map(rows.map((row) => [row.key_hash, toApiKey(row)]));
}

// A managed key's name first, then an admin label for an unmanaged key, then the short hash.
async function groupLabels(
  db: Kysely<Database>,
  groupBy: UsageGroupBy,
  ids: string[],
): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  for (const id of ids) {
    if (id === OTHER_GROUP_ID) labels.set(id, 'Other');
    else if (id === ALL_TRAFFIC_GROUP_ID) labels.set(id, 'All traffic');
    else if (id === UNKNOWN_MODEL_GROUP_ID) labels.set(id, 'Unknown model');
    else labels.set(id, groupBy === 'key' ? shortHash(id) : id);
  }
  const hashes = ids.filter((id) => id !== OTHER_GROUP_ID);
  if (groupBy === 'key' && hashes.length > 0) {
    const rows = await db
      .selectFrom('api_key_labels')
      .selectAll()
      .where('key_hash', 'in', hashes)
      .execute();
    for (const { key_hash: keyHash, label } of rows) {
      if (label) labels.set(keyHash, label);
    }
    for (const [keyHash, key] of await managedKeys(db, hashes)) {
      labels.set(keyHash, key.state === 'active' ? key.name : `${key.name} (${key.state})`);
    }
  }
  return labels;
}

export interface KeyDescription {
  label: string;
  kind: 'managed' | 'unmanaged' | 'anonymous';
  keyState: ApiKey['state'] | null;
}

// The same naming as the usage charts, with what kind of key each one is.
export async function describeKeys(
  db: Kysely<Database>,
  hashes: string[],
): Promise<Map<string, KeyDescription>> {
  const [labels, managed] = await Promise.all([
    groupLabels(db, 'key', hashes),
    managedKeys(db, hashes),
  ]);
  return new Map(
    hashes.map((hash) => [
      hash,
      {
        label: labels.get(hash)!,
        kind:
          hash === ANONYMOUS_KEY_HASH ? 'anonymous' : managed.has(hash) ? 'managed' : 'unmanaged',
        keyState: managed.get(hash)?.state ?? null,
      },
    ]),
  );
}

async function summary(db: Kysely<Database>, window: UsageWindow): Promise<UsageSummary> {
  const totals = await scoped(db, window)
    .select([
      count(COUNTED).as('requests'),
      count(sql<SqlBool>`${COUNTED} AND ${IS_ERROR}`).as('errors'),
      count(sql<SqlBool>`${COUNTED} AND ${IS_ABORTED}`).as('aborted'),
      sumOf('prompt_tokens', COUNTED).as('prompt_tokens'),
      sumOf('completion_tokens', COUNTED).as('completion_tokens'),
      sumOf('cached_tokens', COUNTED).as('cached_tokens'),
      count(sql<SqlBool>`${COUNTED} AND ${MISSING_TOKENS}`).as('missing'),
      count(sql<SqlBool>`${COUNTED} AND ${FAILED_NO_TOKENS}`).as('failed_no_tokens'),
      count(sql<SqlBool>`${COUNTED} AND cached_tokens IS NOT NULL`).as('with_cached'),
      count(IS_MODEL_LIST).as('model_list'),
      count(IS_AUTH_FAILURE).as('auth_failures'),
      sql<Date | null>`max(requested_at) FILTER (WHERE ${COUNTED})`.as('last_request_at'),
    ])
    .executeTakeFirstOrThrow();
  const attribution = await scoped(db, window, false)
    .select([
      sql<string>`count(DISTINCT key_hash) FILTER (WHERE ${COUNTED})`.as('distinct_keys'),
      count(sql<SqlBool>`${COUNTED} AND key_hash = ${ANONYMOUS_KEY_HASH}`).as('anonymous'),
      sql<string>`count(DISTINCT key_hash) FILTER (WHERE ${COUNTED} AND key_hash IN (SELECT key_hash FROM api_keys))`.as(
        'managed_used',
      ),
    ])
    .executeTakeFirstOrThrow();
  const managed = await db
    .selectFrom('api_keys')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('revoked_at', 'is', null)
    .executeTakeFirstOrThrow();
  return {
    from: window.from.toISOString(),
    to: window.to.toISOString(),
    requests: toNumber(totals.requests),
    errors: toNumber(totals.errors),
    aborted: toNumber(totals.aborted),
    promptTokens: toNullable(totals.prompt_tokens),
    completionTokens: toNullable(totals.completion_tokens),
    cachedTokens: toNullable(totals.cached_tokens),
    requestsMissingTokens: toNumber(totals.missing),
    requestsFailedNoTokens: toNumber(totals.failed_no_tokens),
    requestsWithCachedTokens: toNumber(totals.with_cached),
    excluded: {
      modelList: toNumber(totals.model_list),
      authFailures: toNumber(totals.auth_failures),
    },
    attribution: {
      distinctKeys: toNumber(attribution.distinct_keys),
      anonymousRequests: toNumber(attribution.anonymous),
      managedKeys: toNumber(managed.count),
      managedKeysUsed: toNumber(attribution.managed_used),
    },
    lastRequestAt: totals.last_request_at?.toISOString() ?? null,
  };
}

async function timeseries(
  db: Kysely<Database>,
  window: UsageWindow,
  groupBy: UsageGroupBy,
): Promise<UsageTimeseries> {
  const groupExpression =
    groupBy === 'model'
      ? sql<string>`coalesce(model, ${UNKNOWN_MODEL_GROUP_ID})`
      : groupBy === 'key'
        ? sql<string>`key_hash`
        : sql<string>`${ALL_TRAFFIC_GROUP_ID}`;
  const rows = await scoped(db, window)
    .where(COUNTED)
    .select([
      bucketExpression(window).as('bucket'),
      groupExpression.as('id'),
      sql<string>`count(*)`.as('requests'),
      sql<string>`coalesce(sum(prompt_tokens), 0)`.as('prompt'),
      sql<string>`coalesce(sum(completion_tokens), 0)`.as('completion'),
      count(MISSING_TOKENS).as('missing'),
    ])
    .groupBy([sql`1`, sql`2`])
    .execute();

  const grouped: GroupedRow[] = rows.map((row) => ({
    bucket: row.bucket.toISOString(),
    id: row.id,
    tokens: toNumber(row.prompt) + toNumber(row.completion),
    prompt: toNumber(row.prompt),
    completion: toNumber(row.completion),
    requests: toNumber(row.requests),
    missing: toNumber(row.missing),
  }));
  const fold = foldGroups(grouped);
  const points = new Map<string, TimeseriesPoint>(
    (await bucketStarts(db, window)).map((bucketStart) => [
      bucketStart,
      {
        bucketStart,
        tokens: {},
        promptTokens: {},
        completionTokens: {},
        requests: {},
        requestsMissingTokens: 0,
      },
    ]),
  );
  const groupTotals = new Map<string, number>();
  for (const row of grouped) {
    const id = fold.get(row.id)!;
    const point = points.get(row.bucket);
    if (point) {
      point.tokens[id] = (point.tokens[id] ?? 0) + row.tokens;
      point.promptTokens[id] = (point.promptTokens[id] ?? 0) + (row.prompt ?? 0);
      point.completionTokens[id] = (point.completionTokens[id] ?? 0) + (row.completion ?? 0);
      point.requests[id] = (point.requests[id] ?? 0) + row.requests;
      point.requestsMissingTokens += row.missing;
    }
    groupTotals.set(id, (groupTotals.get(id) ?? 0) + row.tokens);
  }
  const ids = [...groupTotals.entries()]
    .sort(([idA, a], [idB, b]) => {
      if (idA === OTHER_GROUP_ID) return 1;
      if (idB === OTHER_GROUP_ID) return -1;
      return b - a || idA.localeCompare(idB);
    })
    .map(([id]) => id);
  const labels = await groupLabels(db, groupBy, ids);
  return {
    bucket: window.bucket,
    groups: ids.map((id) => ({ id, label: labels.get(id)! })),
    points: [...points.values()],
  };
}

const usageTotals = [
  sql<string>`count(*)`.as('requests'),
  sql<string | null>`sum(prompt_tokens)`.as('prompt_tokens'),
  sql<string | null>`sum(completion_tokens)`.as('completion_tokens'),
  count(MISSING_TOKENS).as('missing'),
] as const;

function totalsOf(row: {
  requests: string;
  prompt_tokens: string | null;
  completion_tokens: string | null;
  missing: string;
}) {
  return {
    requests: toNumber(row.requests),
    promptTokens: toNullable(row.prompt_tokens),
    completionTokens: toNullable(row.completion_tokens),
    requestsMissingTokens: toNumber(row.missing),
  };
}

async function breakdown(db: Kysely<Database>, window: UsageWindow): Promise<UsageBreakdown> {
  const fetched = BREAKDOWN_LIMIT + 1;
  const [models, keys, endpoints, outcomes] = await Promise.all([
    scoped(db, window)
      .where(COUNTED)
      .select(['model', ...usageTotals])
      .groupBy('model')
      .orderBy(sql`count(*)`, 'desc')
      .orderBy('model')
      .limit(fetched)
      .execute(),
    scoped(db, window)
      .where(COUNTED)
      .leftJoin('api_key_labels', 'api_key_labels.key_hash', 'requests.key_hash')
      .select([
        'requests.key_hash',
        'api_key_labels.label',
        ...usageTotals,
        sql<string | null>`sum(cached_tokens)`.as('cached_tokens'),
        count(IS_ERROR).as('failed'),
      ])
      .groupBy(['requests.key_hash', 'api_key_labels.label'])
      .orderBy(sql`count(*)`, 'desc')
      .orderBy('requests.key_hash')
      .limit(fetched)
      .execute(),
    // The model list is shown here, flagged, so the exclusion from totals is visible.
    scoped(db, window)
      .where(sql<SqlBool>`NOT ${IS_AUTH_FAILURE}`)
      .select(['endpoint', ...usageTotals])
      .groupBy('endpoint')
      .orderBy(sql`count(*)`, 'desc')
      .orderBy('endpoint')
      .limit(fetched)
      .execute(),
    scoped(db, window)
      .where(COUNTED)
      .select(['status', 'finish_reason', sql<string>`count(*)`.as('requests')])
      .groupBy(['status', 'finish_reason'])
      .orderBy(sql`count(*)`, 'desc')
      .orderBy('status')
      .orderBy('finish_reason')
      .limit(fetched)
      .execute(),
  ]);
  const managed = await managedKeys(
    db,
    keys.map((row) => row.key_hash),
  );
  const isModelList = (endpoint: string) =>
    endpoint === '/v1/models' || endpoint.startsWith('/v1/models/');
  return {
    models: models.slice(0, BREAKDOWN_LIMIT).map((row) => ({ model: row.model, ...totalsOf(row) })),
    keys: keys.slice(0, BREAKDOWN_LIMIT).map((row) => {
      const key = managed.get(row.key_hash);
      return {
        keyHash: row.key_hash,
        name: key?.name ?? null,
        keyState: key?.state ?? null,
        label: row.label,
        ...totalsOf(row),
        cachedTokens: toNullable(row.cached_tokens),
        failedRequests: toNumber(row.failed),
      };
    }),
    endpoints: endpoints.slice(0, BREAKDOWN_LIMIT).map((row) => ({
      endpoint: row.endpoint,
      excludedFromTotals: isModelList(row.endpoint),
      ...totalsOf(row),
    })),
    outcomes: outcomes.slice(0, BREAKDOWN_LIMIT).map((row) => ({
      status: row.status,
      finishReason: row.finish_reason,
      requests: toNumber(row.requests),
    })),
    truncated: [models, keys, endpoints, outcomes].some((list) => list.length > BREAKDOWN_LIMIT),
  };
}

const latencyFigures = [
  sql<number | null>`percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms)`.as('duration_p50'),
  sql<number | null>`percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)`.as('duration_p95'),
  sql<number | null>`percentile_cont(0.5) WITHIN GROUP (ORDER BY ttft_ms)`.as('ttft_p50'),
  sql<number | null>`percentile_cont(0.95) WITHIN GROUP (ORDER BY ttft_ms)`.as('ttft_p95'),
  sql<string>`count(duration_ms)`.as('duration_samples'),
  sql<string>`count(ttft_ms)`.as('ttft_samples'),
] as const;

function figuresOf(row: {
  duration_p50: number | null;
  duration_p95: number | null;
  ttft_p50: number | null;
  ttft_p95: number | null;
  duration_samples: string;
  ttft_samples: string;
}) {
  return {
    durationP50Ms: row.duration_p50,
    durationP95Ms: row.duration_p95,
    ttftP50Ms: row.ttft_p50,
    ttftP95Ms: row.ttft_p95,
    durationSamples: toNumber(row.duration_samples),
    ttftSamples: toNumber(row.ttft_samples),
  };
}

async function latency(db: Kysely<Database>, window: UsageWindow): Promise<UsageLatency> {
  const completed = () => scoped(db, window).where(COUNTED).where(IS_COMPLETED);
  const [overall, models, rows, starts] = await Promise.all([
    completed()
      .select([...latencyFigures])
      .executeTakeFirstOrThrow(),
    completed()
      .select(['model', ...latencyFigures])
      .groupBy('model')
      .orderBy(sql`count(*)`, 'desc')
      .orderBy('model')
      .limit(BREAKDOWN_LIMIT)
      .execute(),
    completed()
      .select([bucketExpression(window).as('bucket'), ...latencyFigures])
      .groupBy(sql`1`)
      .execute(),
    bucketStarts(db, window),
  ]);
  const byBucket = new Map(rows.map((row) => [row.bucket.toISOString(), row]));
  const noSamples = {
    duration_p50: null,
    duration_p95: null,
    ttft_p50: null,
    ttft_p95: null,
    duration_samples: '0',
    ttft_samples: '0',
  };
  return {
    bucket: window.bucket,
    overall: figuresOf(overall),
    models: models.map((row) => ({ model: row.model, ...figuresOf(row) })),
    points: starts.map((bucketStart) => ({
      bucketStart,
      ...figuresOf(byBucket.get(bucketStart) ?? noSamples),
    })),
  };
}

export const usageRoutes: ApiRoutes = (app, { db }) => {
  app.get<{ Querystring: UsageQuery }>(
    '/api/usage/summary',
    { schema: { querystring: UsageQuery, response: { 200: UsageSummary } } },
    (request) => summary(db, parseWindow(request.query)),
  );
  app.get<{ Querystring: TimeseriesQuery }>(
    '/api/usage/timeseries',
    { schema: { querystring: TimeseriesQuery, response: { 200: UsageTimeseries } } },
    (request) => timeseries(db, parseWindow(request.query), request.query.groupBy ?? 'none'),
  );
  app.get<{ Querystring: UsageQuery }>(
    '/api/usage/breakdown',
    { schema: { querystring: UsageQuery, response: { 200: UsageBreakdown } } },
    (request) => breakdown(db, parseWindow(request.query)),
  );
  app.get<{ Querystring: UsageQuery }>(
    '/api/usage/latency',
    { schema: { querystring: UsageQuery, response: { 200: UsageLatency } } },
    (request) => latency(db, parseWindow(request.query)),
  );
};
