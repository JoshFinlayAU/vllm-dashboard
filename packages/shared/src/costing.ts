import { Type, type Static, type TSchema } from '@sinclair/typebox';

// Money, rates and energy cross the API as decimal strings, never floats.
const DecimalString = Type.String();
const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);

export const Period = Type.Object({
  from: Type.String({ format: 'date-time' }),
  to: Type.String({ format: 'date-time' }),
  seconds: Type.Number(),
});
export type Period = Static<typeof Period>;

// Token sums cover only requests where both prompt and completion counts are known.
export const ModelUsage = Type.Object({
  // Null when the request never named a model we could read.
  model: Nullable(Type.String()),
  requests: Type.Integer(),
  requestsMissingTokens: Type.Integer(),
  // vLLM reports cached tokens only with --enable-prompt-tokens-details.
  requestsCachedUnknown: Type.Integer(),
  promptTokens: Type.Integer(),
  cachedTokens: Type.Integer(),
  completionTokens: Type.Integer(),
});
export type ModelUsage = Static<typeof ModelUsage>;

export const RateSource = Type.Union([Type.Literal('override'), Type.Literal('synced')]);
export type RateSource = Static<typeof RateSource>;

export const AppliedRate = Type.Object({ perToken: DecimalString, source: RateSource });
export type AppliedRate = Static<typeof AppliedRate>;

export const ProviderRates = Type.Object({
  input: Nullable(AppliedRate),
  output: Nullable(AppliedRate),
  cachedInput: Nullable(AppliedRate),
});
export type ProviderRates = Static<typeof ProviderRates>;

export const ProviderCost = Type.Object({
  input: DecimalString,
  cachedInput: DecimalString,
  output: DecimalString,
  total: DecimalString,
});
export type ProviderCost = Static<typeof ProviderCost>;

export const TargetStatus = Type.Union([
  Type.Literal('priced'),
  Type.Literal('missing_rate'),
  Type.Literal('no_token_counts'),
]);
export type TargetStatus = Static<typeof TargetStatus>;

export const TargetComparison = Type.Object({
  comparisonGroup: Type.String(),
  providerModel: Type.String(),
  status: TargetStatus,
  // False when the synced list has no such key, for example after a provider rename.
  listed: Type.Boolean(),
  rates: ProviderRates,
  // The provider lists no cache discount, so cached tokens were charged at the input rate.
  cachedPricedAtInputRate: Type.Boolean(),
  cost: Nullable(ProviderCost),
});
export type TargetComparison = Static<typeof TargetComparison>;

export const ModelComparison = Type.Object({
  model: Nullable(Type.String()),
  status: Type.Union([Type.Literal('mapped'), Type.Literal('unmapped')]),
  usage: ModelUsage,
  targets: Type.Array(TargetComparison),
});
export type ModelComparison = Static<typeof ModelComparison>;

export const GroupTotal = Type.Object({
  comparisonGroup: Type.String(),
  currency: Type.Literal('USD'),
  estimate: Type.Literal(true),
  total: DecimalString,
  pricedModels: Type.Integer(),
  excluded: Type.Object({
    modelsWithoutTarget: Type.Integer(),
    requestsWithoutTarget: Type.Integer(),
    modelsMissingRate: Type.Integer(),
    requestsMissingRate: Type.Integer(),
    requestsMissingTokens: Type.Integer(),
  }),
  // Local cost allocated to the priced models only, so both sides cover the same tokens.
  // Null without a local cost in USD or without tokens to allocate over.
  localAllocatedUsd: Nullable(DecimalString),
  differenceUsd: Nullable(DecimalString),
});
export type GroupTotal = Static<typeof GroupTotal>;

export const Unavailable = <R extends TSchema>(reason: R) =>
  Type.Object({ status: Type.Literal('unavailable'), reason });

export const ElectricityCost = Type.Union([
  Type.Object({
    status: Type.Literal('available'),
    gpuKwh: DecimalString,
    overheadFactor: DecimalString,
    totalKwh: DecimalString,
    pricePerKwh: DecimalString,
    cost: DecimalString,
    gpus: Type.Integer(),
    // Seconds of power history per GPU. Time with no samples is unknown and is not costed.
    coveredSeconds: Type.Number(),
    coverageRatio: Type.Number(),
  }),
  Unavailable(Type.Union([Type.Literal('no_power_history'), Type.Literal('no_electricity_price')])),
]);
export type ElectricityCost = Static<typeof ElectricityCost>;

export const HardwareCost = Type.Union([
  Type.Object({
    status: Type.Literal('available'),
    purchaseCost: DecimalString,
    lifetimeDays: DecimalString,
    // Later than the period's start when collection began inside the period.
    accruedFrom: Type.String({ format: 'date-time' }),
    cost: DecimalString,
  }),
  Unavailable(
    Type.Union([Type.Literal('no_hardware_cost'), Type.Literal('no_collection_history')]),
  ),
]);
export type HardwareCost = Static<typeof HardwareCost>;

export const LocalCost = Type.Object({
  estimate: Type.Literal(true),
  period: Period,
  currency: Type.String(),
  electricity: ElectricityCost,
  hardware: HardwareCost,
  // Sum of the available components. Null when neither is available.
  total: Nullable(DecimalString),
  excludedComponents: Type.Array(
    Type.Union([Type.Literal('electricity'), Type.Literal('hardware')]),
  ),
  // USD per one unit of currency. Null until configured, and totalUsd stays null with it.
  usdPerLocal: Nullable(DecimalString),
  totalUsd: Nullable(DecimalString),
});
export type LocalCost = Static<typeof LocalCost>;

// Local cost is time-based. A split across models is an allocation, not a measurement.
export const TokenShareAllocation = Type.Object({
  basis: Type.Literal('token_share_allocation'),
  estimate: Type.Literal(true),
  status: Type.Union([
    Type.Literal('available'),
    Type.Literal('no_local_cost'),
    Type.Literal('no_token_counts'),
  ]),
  costPerMillionTokens: Nullable(DecimalString),
  models: Type.Array(
    Type.Object({
      model: Nullable(Type.String()),
      tokens: Type.Integer(),
      // Null when the model has no known token counts in this period.
      share: Nullable(DecimalString),
      amount: Nullable(DecimalString),
      amountUsd: Nullable(DecimalString),
    }),
  ),
});
export type TokenShareAllocation = Static<typeof TokenShareAllocation>;

export const PriceListStatus = Type.Object({
  lastAttemptAt: Nullable(Type.String({ format: 'date-time' })),
  lastSuccessAt: Nullable(Type.String({ format: 'date-time' })),
  lastError: Nullable(Type.String()),
  entryCount: Type.Integer(),
  rejectedCount: Type.Integer(),
});
export type PriceListStatus = Static<typeof PriceListStatus>;

export const CostComparison = Type.Object({
  estimate: Type.Literal(true),
  // Comparisons price all history at today's rates, so a price list sync changes past figures.
  ratesBasis: Type.Literal('current'),
  period: Period,
  priceList: PriceListStatus,
  models: Type.Array(ModelComparison),
  groups: Type.Array(GroupTotal),
  local: LocalCost,
  allocation: TokenShareAllocation,
  excluded: Type.Object({
    unmappedModels: Type.Integer(),
    unmappedRequests: Type.Integer(),
    targetsMissingRate: Type.Integer(),
    requestsMissingTokens: Type.Integer(),
    requestsCachedUnknown: Type.Integer(),
  }),
});
export type CostComparison = Static<typeof CostComparison>;

export const ModelMapping = Type.Object({
  localModel: Type.String({ minLength: 1 }),
  // A set of targets that totals together, such as "openai". One target per local model per
  // group, so a group total never counts the same tokens twice.
  comparisonGroup: Type.String({ minLength: 1 }),
  providerModel: Type.String({ minLength: 1 }),
});
export type ModelMapping = Static<typeof ModelMapping>;

export const RateOverride = Type.Object({
  providerModel: Type.String({ minLength: 1 }),
  // A null field falls through to the synced list.
  input: Nullable(DecimalString),
  output: Nullable(DecimalString),
  cachedInput: Nullable(DecimalString),
});
export type RateOverride = Static<typeof RateOverride>;

export const LocalCostInputs = Type.Object({
  // ISO 4217. Electricity and hardware are both entered in this one currency.
  currency: Type.String({ pattern: '^[A-Z]{3}$' }),
  usdPerLocal: Nullable(DecimalString),
  electricityPricePerKwh: Nullable(DecimalString),
  // Multiplies GPU energy to cover CPU, fans, PSU losses and the rest of the host.
  overheadFactor: DecimalString,
  hardwareCost: Nullable(DecimalString),
  hardwareLifetimeDays: Nullable(DecimalString),
});
export type LocalCostInputs = Static<typeof LocalCostInputs>;

export const KeyCostsQuery = Type.Object({
  from: Type.Optional(Type.String()),
  to: Type.Optional(Type.String()),
  // IANA zone that hour and day buckets follow. Defaults to UTC.
  tz: Type.Optional(Type.String()),
});
export type KeyCostsQuery = Static<typeof KeyCostsQuery>;

export const KeyKind = Type.Union([
  Type.Literal('managed'),
  Type.Literal('unmanaged'),
  Type.Literal('anonymous'),
]);
export type KeyKind = Static<typeof KeyKind>;

// One key's provider cost in one comparison group, from its own tokens and the mappings.
export const KeyGroupCost = Type.Object({
  comparisonGroup: Type.String(),
  // Sum over the key's priced requests only. Read it beside the exclusions.
  total: DecimalString,
  pricedRequests: Type.Integer(),
  excluded: Type.Object({
    requestsWithoutTarget: Type.Integer(),
    requestsMissingRate: Type.Integer(),
    requestsMissingTokens: Type.Integer(),
  }),
});
export type KeyGroupCost = Static<typeof KeyGroupCost>;

export const KeyCost = Type.Object({
  keyHash: Type.String(),
  label: Type.String(),
  kind: KeyKind,
  keyState: Nullable(
    Type.Union([Type.Literal('active'), Type.Literal('expired'), Type.Literal('revoked')]),
  ),
  // The chart series this key is drawn in: its own hash, or the Other id once folded.
  seriesId: Type.String(),
  requests: Type.Integer(),
  requestsMissingTokens: Type.Integer(),
  requestsCachedUnknown: Type.Integer(),
  promptTokens: Type.Integer(),
  cachedTokens: Type.Integer(),
  completionTokens: Type.Integer(),
  // Requests from models with no mapping in any group, left out of every provider figure.
  unmappedModels: Type.Integer(),
  unmappedRequests: Type.Integer(),
  groups: Type.Array(KeyGroupCost),
  // The key's share of the period's local cost by tokens. An allocation, not a measurement.
  allocation: Type.Object({
    tokens: Type.Integer(),
    share: Nullable(DecimalString),
    amount: Nullable(DecimalString),
    amountUsd: Nullable(DecimalString),
  }),
});
export type KeyCost = Static<typeof KeyCost>;

export const KeyCostPoint = Type.Object({
  bucketStart: Type.String(),
  // USD by comparison group, then by series id. A series absent from a bucket had no priced tokens.
  provider: Type.Record(Type.String(), Type.Record(Type.String(), DecimalString)),
  // Allocated local cost in the local currency, by series id. Empty when nothing can be allocated.
  local: Type.Record(Type.String(), DecimalString),
});
export type KeyCostPoint = Static<typeof KeyCostPoint>;

export const KeyCosts = Type.Object({
  estimate: Type.Literal(true),
  ratesBasis: Type.Literal('current'),
  period: Period,
  bucket: Type.Union([Type.Literal('hour'), Type.Literal('day')]),
  comparisonGroups: Type.Array(Type.String()),
  allocation: Type.Object({
    basis: Type.Literal('token_share_allocation'),
    estimate: Type.Literal(true),
    status: TokenShareAllocation.properties.status,
    currency: Type.String(),
    // The period's whole local cost, which the key amounts add up to.
    total: Nullable(DecimalString),
    usdPerLocal: Nullable(DecimalString),
  }),
  // Largest by tokens first.
  keys: Type.Array(KeyCost),
  // At most eight, largest first. The tail folds into the Other id.
  series: Type.Array(Type.Object({ id: Type.String(), label: Type.String() })),
  points: Type.Array(KeyCostPoint),
});
export type KeyCosts = Static<typeof KeyCosts>;
