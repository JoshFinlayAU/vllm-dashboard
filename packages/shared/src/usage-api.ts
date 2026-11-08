import { Type, type Static, type TSchema } from '@sinclair/typebox';

const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const Count = Type.Integer({ minimum: 0 });

export const LoginRequest = Type.Object({
  username: Type.String({ maxLength: 256 }),
  password: Type.String({ maxLength: 1024 }),
});
export type LoginRequest = Static<typeof LoginRequest>;

export const SessionResponse = Type.Object({ username: Type.String() });
export type SessionResponse = Static<typeof SessionResponse>;

export const ApiError = Type.Object({ error: Type.String() });
export type ApiError = Static<typeof ApiError>;

// Every usage route takes the same window and filters. Defaults to the last 24 hours.
export const UsageQuery = Type.Object({
  from: Type.Optional(Type.String()),
  to: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()),
  keyHash: Type.Optional(Type.String()),
  // IANA zone that hour and day buckets follow. Defaults to UTC.
  tz: Type.Optional(Type.String()),
});
export type UsageQuery = Static<typeof UsageQuery>;

export const UsageSummary = Type.Object({
  from: Type.String(),
  to: Type.String(),
  // Inference traffic only: excludes the rows counted under `excluded`.
  requests: Count,
  errors: Count,
  aborted: Count,
  // Sums over the rows that have the count. Null when no row has it, which is not the same as zero.
  promptTokens: Nullable(Count),
  completionTokens: Nullable(Count),
  cachedTokens: Nullable(Count),
  // Requests that may have used tokens but have no count, such as aborts. Left out of the sums above,
  // so true usage is higher by these.
  requestsMissingTokens: Count,
  // Requests that failed with no count, such as a 502 while vLLM reloads. They used no tokens.
  requestsFailedNoTokens: Count,
  requestsWithCachedTokens: Count,
  excluded: Type.Object({
    // GET /v1/models, which clients poll and which generates nothing.
    modelList: Count,
    // 401 and 403 responses, where vLLM rejected the key.
    authFailures: Count,
  }),
  // Ignores the keyHash filter, because it describes all traffic in the window.
  attribution: Type.Object({
    distinctKeys: Count,
    anonymousRequests: Count,
    // Keys managed on the Keys page that are not revoked, whether used in the period or not.
    managedKeys: Count,
    // Of the distinct keys used in the period, how many are managed keys.
    managedKeysUsed: Count,
  }),
  lastRequestAt: Nullable(Type.String()),
});
export type UsageSummary = Static<typeof UsageSummary>;

export const UsageGroupBy = Type.Union([
  Type.Literal('none'),
  Type.Literal('model'),
  Type.Literal('key'),
]);
export type UsageGroupBy = Static<typeof UsageGroupBy>;

export const TimeseriesQuery = Type.Composite([
  UsageQuery,
  Type.Object({ groupBy: Type.Optional(UsageGroupBy) }),
]);
export type TimeseriesQuery = Static<typeof TimeseriesQuery>;

// Double underscores keep these apart from a real model that happens to be called other.
export const OTHER_GROUP_ID = '__other__';
export const UNKNOWN_MODEL_GROUP_ID = '__unknown__';
export const ALL_TRAFFIC_GROUP_ID = '__all__';

export const TimeseriesPoint = Type.Object({
  bucketStart: Type.String(),
  // Known token counts and request counts by group id. A group absent from a bucket has no rows.
  tokens: Type.Record(Type.String(), Count),
  // The same tokens split into prompt and completion, so the two can be charted apart.
  promptTokens: Type.Record(Type.String(), Count),
  completionTokens: Type.Record(Type.String(), Count),
  requests: Type.Record(Type.String(), Count),
  requestsMissingTokens: Count,
});
export type TimeseriesPoint = Static<typeof TimeseriesPoint>;

export const UsageTimeseries = Type.Object({
  bucket: Type.Union([Type.Literal('hour'), Type.Literal('day')]),
  // Largest first, at most eight. The tail folds into OTHER_GROUP_ID.
  groups: Type.Array(Type.Object({ id: Type.String(), label: Type.String() })),
  points: Type.Array(TimeseriesPoint),
});
export type UsageTimeseries = Static<typeof UsageTimeseries>;

const UsageTotals = {
  requests: Count,
  promptTokens: Nullable(Count),
  completionTokens: Nullable(Count),
  requestsMissingTokens: Count,
};

export const UsageByModel = Type.Object({ model: Nullable(Type.String()), ...UsageTotals });
export type UsageByModel = Static<typeof UsageByModel>;

export const UsageByKey = Type.Object({
  keyHash: Type.String(),
  // The managed key's name, matched by hash, so rows from before the key was added count too.
  name: Nullable(Type.String()),
  keyState: Nullable(
    Type.Union([Type.Literal('active'), Type.Literal('expired'), Type.Literal('revoked')]),
  ),
  // The admin's label for a key that is not managed.
  label: Nullable(Type.String()),
  ...UsageTotals,
  // Null when no row for the key reports cached tokens, which is not the same as zero.
  cachedTokens: Nullable(Count),
  // Error responses and broken streams, counted the same way as errors in the summary.
  failedRequests: Count,
});
export type UsageByKey = Static<typeof UsageByKey>;

export const UsageByEndpoint = Type.Object({
  endpoint: Type.String(),
  // True for the model list, which stays out of every other figure.
  excludedFromTotals: Type.Boolean(),
  ...UsageTotals,
});
export type UsageByEndpoint = Static<typeof UsageByEndpoint>;

export const UsageByOutcome = Type.Object({
  status: Nullable(Type.Integer()),
  finishReason: Nullable(Type.String()),
  requests: Count,
});
export type UsageByOutcome = Static<typeof UsageByOutcome>;

export const UsageBreakdown = Type.Object({
  models: Type.Array(UsageByModel),
  keys: Type.Array(UsageByKey),
  endpoints: Type.Array(UsageByEndpoint),
  outcomes: Type.Array(UsageByOutcome),
  // True when a list hit BREAKDOWN_LIMIT and smaller rows were left out.
  truncated: Type.Boolean(),
});
export type UsageBreakdown = Static<typeof UsageBreakdown>;

export const BREAKDOWN_LIMIT = 100;

const LatencyFigures = {
  // Milliseconds. Null when there are no samples, such as TTFT with no streaming requests.
  durationP50Ms: Nullable(Type.Number()),
  durationP95Ms: Nullable(Type.Number()),
  ttftP50Ms: Nullable(Type.Number()),
  ttftP95Ms: Nullable(Type.Number()),
  durationSamples: Count,
  ttftSamples: Count,
};

export const LatencyPoint = Type.Object({ bucketStart: Type.String(), ...LatencyFigures });
export type LatencyPoint = Static<typeof LatencyPoint>;

export const ModelLatency = Type.Object({ model: Nullable(Type.String()), ...LatencyFigures });
export type ModelLatency = Static<typeof ModelLatency>;

// Successful, completed requests only: errors and aborts would distort the percentiles.
export const UsageLatency = Type.Object({
  bucket: Type.Union([Type.Literal('hour'), Type.Literal('day')]),
  overall: Type.Object(LatencyFigures),
  models: Type.Array(ModelLatency),
  points: Type.Array(LatencyPoint),
});
export type UsageLatency = Static<typeof UsageLatency>;

export const ANONYMOUS_LABEL = 'Anonymous';

export const KeyLabelParams = Type.Object({ keyHash: Type.String({ pattern: '^[0-9a-f]{64}$' }) });
export type KeyLabelParams = Static<typeof KeyLabelParams>;

// Null or blank clears the label.
export const KeyLabelBody = Type.Object({ label: Nullable(Type.String({ maxLength: 100 })) });
export type KeyLabelBody = Static<typeof KeyLabelBody>;

export const KeyLabelResponse = Type.Object({
  keyHash: Type.String(),
  label: Nullable(Type.String()),
});
export type KeyLabelResponse = Static<typeof KeyLabelResponse>;
