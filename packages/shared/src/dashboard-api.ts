import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { LatestMetric, MetricSeries, SourceStatus } from './metrics.js';
import { ModelMapping, PriceListStatus, RateOverride } from './costing.js';

const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
// Plain non-negative decimals. Numeric strings keep money out of floats on the way to Postgres.
const DecimalInput = Type.String({ pattern: '^\\d{1,20}(\\.\\d{1,30})?$' });
const Name = Type.String({ minLength: 1, maxLength: 256 });

export const CostsQuery = Type.Object({
  from: Type.Optional(Type.String()),
  to: Type.Optional(Type.String()),
});
export type CostsQuery = Static<typeof CostsQuery>;

// The gauges the System page shows as current readings. Names come from collect/catalog.ts.
export const GPU_GAUGES = {
  power: 'DCGM_FI_DEV_BOARD_POWER_WATTS',
  temperature: 'DCGM_FI_DEV_GPU_TEMP_CELSIUS',
  memoryTemperature: 'DCGM_FI_DEV_MEMORY_TEMP_CELSIUS',
  utilization: 'DCGM_FI_DEV_GPU_UTIL_RATIO',
  memoryUtilization: 'DCGM_FI_DEV_MEMORY_UTIL_RATIO',
  memoryUsed: 'DCGM_FI_DEV_FB_USED_BYTES',
  memoryCapacity: 'DCGM_FI_DEV_FB_CAPACITY_BYTES',
  clock: 'DCGM_FI_DEV_SM_CLOCK_HERTZ',
} as const;

export const VLLM_GAUGES = {
  running: 'vllm:num_requests_running',
  waiting: 'vllm:num_requests_waiting',
  kvCache: 'vllm:kv_cache_usage_perc',
} as const;

export const VLLM_PROMPT_TOKENS = 'vllm:prompt_tokens_total';
export const VLLM_GENERATION_TOKENS = 'vllm:generation_tokens_total';
export const VLLM_PROMPT_CACHED_TOKENS = 'vllm:prompt_tokens_cached_total';
export const VLLM_SPEC_DRAFTS = 'vllm:spec_decode_num_drafts_total';
export const VLLM_SPEC_DRAFT_TOKENS = 'vllm:spec_decode_num_draft_tokens_total';
export const VLLM_SPEC_ACCEPTED_TOKENS = 'vllm:spec_decode_num_accepted_tokens_total';

export const SpecDecodeSummary = Type.Object({
  // Empty when no target reported these counters in the period.
  targets: Type.Array(
    Type.Object({
      target: Type.String(),
      drafts: Type.Number(),
      draftTokens: Type.Number(),
      acceptedTokens: Type.Number(),
      acceptanceRate: Nullable(Type.Number()),
    }),
  ),
});
export type SpecDecodeSummary = Static<typeof SpecDecodeSummary>;

// From vLLM's counters, per target, for context beside the cost figures. It never changes a total.
export const CachedShare = Type.Object({
  contextOnly: Type.Literal(true),
  // Empty when no counter history exists in the window.
  targets: Type.Array(
    Type.Object({
      target: Type.String(),
      cachedTokens: Nullable(Type.Number()),
      promptTokens: Nullable(Type.Number()),
      share: Nullable(Type.Number()),
    }),
  ),
});
export type CachedShare = Static<typeof CachedShare>;

export const SystemStatus = Type.Object({
  // False when the server is running without collectors, so nothing can be fresh.
  collectorsRunning: Type.Boolean(),
  sources: Type.Array(SourceStatus),
  latest: Type.Record(Type.String(), LatestMetric),
});
export type SystemStatus = Static<typeof SystemStatus>;

export const SystemSeriesQuery = Type.Object({
  metric: Name,
  from: Type.Optional(Type.String()),
  to: Type.Optional(Type.String()),
});
export type SystemSeriesQuery = Static<typeof SystemSeriesQuery>;

export const SystemSeries = Type.Object({
  metric: Type.String(),
  // Width of each point. A counter point divided by this is a rate.
  stepSeconds: Type.Integer(),
  data: MetricSeries,
});
export type SystemSeries = Static<typeof SystemSeries>;

export const TokenGapFigures = Type.Object({
  proxy: Type.Integer(),
  // Sum across vLLM targets. Null when no counter samples exist in the window.
  vllm: Nullable(Type.Number()),
  // vLLM minus proxy. Positive means vLLM counted tokens the proxy did not.
  gap: Nullable(Type.Number()),
  // How far the gap can move from requests crossing the ends of the span, in tokens.
  normalSwing: Type.Integer(),
  // Null when the gap is unknown. The gap itself is always shown, whichever this says.
  withinNormalSwing: Nullable(Type.Boolean()),
});
export type TokenGapFigures = Static<typeof TokenGapFigures>;

export const TokenGap = Type.Object({
  from: Type.String(),
  to: Type.String(),
  // Where counter history starts inside the window. The proxy total starts here too, so both sides
  // cover the same time. Null when there is no counter history.
  comparedFrom: Nullable(Type.String()),
  // Where the comparison stops, behind now so that requests in flight have landed.
  comparedTo: Nullable(Type.String()),
  settleSeconds: Type.Integer(),
  prompt: TokenGapFigures,
  completion: TokenGapFigures,
  // Proxied requests with no token counts, such as aborts. vLLM still counted what they generated.
  proxyRequestsMissingTokens: Type.Integer(),
  // Longest time inside the span that a counter has no samples for, which leaves the vLLM side short.
  uncoveredSeconds: Type.Integer(),
  // A target that is down leaves the vLLM side partial, so the gap must be read beside these.
  sources: Type.Array(SourceStatus),
});
export type TokenGap = Static<typeof TokenGap>;

export const MappingBody = Type.Object({
  localModel: Name,
  comparisonGroup: Name,
  providerModel: Name,
});
export type MappingBody = Static<typeof MappingBody>;

export const MappingKey = Type.Object({ localModel: Name, comparisonGroup: Name });
export type MappingKey = Static<typeof MappingKey>;

export const MappingRow = Type.Composite([
  ModelMapping,
  // False when the synced list has no such key, for example after a provider rename.
  Type.Object({ listed: Type.Boolean(), hasOverride: Type.Boolean() }),
]);
export type MappingRow = Static<typeof MappingRow>;

export const LocalModelRow = Type.Object({
  model: Type.String(),
  mapped: Type.Boolean(),
  // host:port of each backend this id has been seen on, so aliases of one model are easy to spot.
  backends: Type.Array(Type.String()),
});
export type LocalModelRow = Static<typeof LocalModelRow>;

export const MappingSettings = Type.Object({
  mappings: Type.Array(MappingRow),
  models: Type.Array(LocalModelRow),
  priceList: PriceListStatus,
});
export type MappingSettings = Static<typeof MappingSettings>;

export const OverrideBody = Type.Object({
  providerModel: Name,
  input: Nullable(DecimalInput),
  output: Nullable(DecimalInput),
  cachedInput: Nullable(DecimalInput),
});
export type OverrideBody = Static<typeof OverrideBody>;

export const OverrideKey = Type.Object({ providerModel: Name });
export type OverrideKey = Static<typeof OverrideKey>;

export const OverrideList = Type.Object({ overrides: Type.Array(RateOverride) });
export type OverrideList = Static<typeof OverrideList>;

export const LocalCostBody = Type.Object({
  currency: Type.String({ pattern: '^[A-Z]{3}$' }),
  usdPerLocal: Nullable(DecimalInput),
  electricityPricePerKwh: Nullable(DecimalInput),
  overheadFactor: DecimalInput,
  hardwareCost: Nullable(DecimalInput),
  hardwareLifetimeDays: Nullable(DecimalInput),
});
export type LocalCostBody = Static<typeof LocalCostBody>;

// An empty or missing q returns a short list of common models to start from.
export const PriceSearchQuery = Type.Object({ q: Type.Optional(Type.String({ maxLength: 256 })) });
export type PriceSearchQuery = Static<typeof PriceSearchQuery>;

export const PriceListEntry = Type.Object({
  providerModel: Type.String(),
  provider: Nullable(Type.String()),
  mode: Nullable(Type.String()),
  input: Type.String(),
  output: Type.String(),
  cachedInput: Nullable(Type.String()),
});
export type PriceListEntry = Static<typeof PriceListEntry>;

export const PriceSearchResult = Type.Object({
  entries: Type.Array(PriceListEntry),
  // True when no search was given and these are the suggestions.
  suggested: Type.Boolean(),
  // Matches left out because they cannot price a chat request: a zero price or a non-chat mode.
  hidden: Type.Integer(),
});
export type PriceSearchResult = Static<typeof PriceSearchResult>;
