// Pure cost functions. No I/O.
//
// Decisions the figures rest on:
// - Current rates: all history is priced at today's list, so a sync changes past comparisons.
// - Flat base rates: tiered, batch, priority and per-image prices are not modelled.
// - Token counts are the local tokenizer's, and will differ on the provider's model.
// - Unknown cached counts are priced as uncached and counted, since most vLLM runs never report them.
import type {
  AppliedRate,
  CostComparison,
  ElectricityCost,
  GroupTotal,
  HardwareCost,
  LocalCost,
  LocalCostInputs,
  ModelComparison,
  ModelMapping,
  ModelUsage,
  Period,
  PriceListStatus,
  ProviderCost,
  ProviderRates,
  RateSource,
  TargetComparison,
  TokenShareAllocation,
} from '@vllm-dashboard/shared';
import { Decimal } from 'decimal.js';

export const D = Decimal.clone({ precision: 50, rounding: Decimal.ROUND_HALF_EVEN });

const SECONDS_PER_DAY = 86_400;
const MS_PER_SECOND = 1000;
const JOULES_PER_KWH = 3_600_000;
const TOKENS_PER_MILLION = 1_000_000;

export interface RateValues {
  input: string | null;
  output: string | null;
  cachedInput: string | null;
}

// Power history for one GPU over a period, already integrated.
export interface GpuPower {
  gpu: string;
  wattSeconds: number;
  seconds: number;
}

export interface ComparisonInput {
  from: Date;
  to: Date;
  usage: ModelUsage[];
  mappings: ModelMapping[];
  overrides: ReadonlyMap<string, RateValues>;
  priceList: ReadonlyMap<string, RateValues>;
  priceListStatus: PriceListStatus;
  localCostInputs: LocalCostInputs;
  power: GpuPower[];
  // The earliest power sample or request row ever seen. Null when there are none.
  collectionStart: Date | null;
}

// Plain notation, because exponents do not survive every JSON consumer.
export const toText = (value: Decimal): string => value.toFixed();

export function periodOf(from: Date, to: Date): Period {
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    seconds: Math.max(0, (to.getTime() - from.getTime()) / 1000),
  };
}

// Field by field, so an override of one rate keeps the synced values for the others.
export function resolveRates(
  override: RateValues | undefined,
  listed: RateValues | undefined,
): ProviderRates {
  const pick = (field: keyof RateValues): AppliedRate | null => {
    const candidates: [string | null | undefined, RateSource][] = [
      [override?.[field], 'override'],
      [listed?.[field], 'synced'],
    ];
    for (const [perToken, source] of candidates) {
      if (perToken !== null && perToken !== undefined) return { perToken, source };
    }
    return null;
  };
  return { input: pick('input'), output: pick('output'), cachedInput: pick('cachedInput') };
}

// Null when a required rate is missing. Cached tokens are a subset of prompt tokens.
export function priceUsage(usage: ModelUsage, rates: ProviderRates): ProviderCost | null {
  if (!rates.input || !rates.output) return null;
  const prompt = new D(usage.promptTokens);
  const cached = D.min(usage.cachedTokens, prompt);
  const input = prompt.minus(cached).times(rates.input.perToken);
  const cachedInput = cached.times((rates.cachedInput ?? rates.input).perToken);
  const output = new D(usage.completionTokens).times(rates.output.perToken);
  return {
    input: toText(input),
    cachedInput: toText(cachedInput),
    output: toText(output),
    total: toText(input.plus(cachedInput).plus(output)),
  };
}

function hasTokenCounts(usage: ModelUsage): boolean {
  return usage.requests > usage.requestsMissingTokens;
}

function compareTarget(
  usage: ModelUsage,
  mapping: ModelMapping,
  input: ComparisonInput,
): TargetComparison {
  const listed = input.priceList.get(mapping.providerModel);
  const rates = resolveRates(input.overrides.get(mapping.providerModel), listed);
  const base = {
    comparisonGroup: mapping.comparisonGroup,
    providerModel: mapping.providerModel,
    listed: listed !== undefined,
    rates,
  };
  const cost = priceUsage(usage, rates);
  if (!cost) {
    return { ...base, status: 'missing_rate', cachedPricedAtInputRate: false, cost: null };
  }
  if (!hasTokenCounts(usage)) {
    return { ...base, status: 'no_token_counts', cachedPricedAtInputRate: false, cost: null };
  }
  return {
    ...base,
    status: 'priced',
    cachedPricedAtInputRate: usage.cachedTokens > 0 && !rates.cachedInput,
    cost,
  };
}

// Sums watt-seconds per GPU into kWh. Coverage is reported per GPU, so one GPU that went quiet
// shows up as a lower ratio rather than as idle.
export function electricityCost(
  power: GpuPower[],
  inputs: LocalCostInputs,
  periodSeconds: number,
): ElectricityCost {
  const reported = power.filter((gpu) => gpu.seconds > 0);
  if (reported.length === 0) return { status: 'unavailable', reason: 'no_power_history' };
  if (inputs.electricityPricePerKwh === null) {
    return { status: 'unavailable', reason: 'no_electricity_price' };
  }
  const gpuKwh = reported
    .reduce((sum, gpu) => sum.plus(gpu.wattSeconds), new D(0))
    .dividedBy(JOULES_PER_KWH);
  const totalKwh = gpuKwh.times(inputs.overheadFactor);
  const coveredSeconds = reported.reduce((sum, gpu) => sum + gpu.seconds, 0) / reported.length;
  return {
    status: 'available',
    gpuKwh: toText(gpuKwh),
    overheadFactor: inputs.overheadFactor,
    totalKwh: toText(totalKwh),
    pricePerKwh: inputs.electricityPricePerKwh,
    cost: toText(totalKwh.times(inputs.electricityPricePerKwh)),
    gpus: reported.length,
    coveredSeconds,
    coverageRatio: periodSeconds > 0 ? Math.min(1, coveredSeconds / periodSeconds) : 0,
  };
}

// Straight-line, and it accrues while idle, but only from when collection began. A new install has
// no record of the hardware running before then, so charging for that time would swamp the figures.
export function hardwareCost(
  inputs: LocalCostInputs,
  from: Date,
  to: Date,
  collectionStart: Date | null,
): HardwareCost {
  if (inputs.hardwareCost === null || inputs.hardwareLifetimeDays === null) {
    return { status: 'unavailable', reason: 'no_hardware_cost' };
  }
  if (collectionStart === null || collectionStart >= to) {
    return { status: 'unavailable', reason: 'no_collection_history' };
  }
  const accruedFrom = collectionStart > from ? collectionStart : from;
  return {
    status: 'available',
    purchaseCost: inputs.hardwareCost,
    lifetimeDays: inputs.hardwareLifetimeDays,
    accruedFrom: accruedFrom.toISOString(),
    cost: toText(
      new D(inputs.hardwareCost)
        .dividedBy(inputs.hardwareLifetimeDays)
        .times(to.getTime() - accruedFrom.getTime())
        .dividedBy(SECONDS_PER_DAY * MS_PER_SECOND),
    ),
  };
}

function usdRate(inputs: LocalCostInputs): string | null {
  return inputs.currency === 'USD' ? '1' : inputs.usdPerLocal;
}

export function localCost(
  from: Date,
  to: Date,
  power: GpuPower[],
  inputs: LocalCostInputs,
  collectionStart: Date | null,
): LocalCost {
  const period = periodOf(from, to);
  const electricity = electricityCost(power, inputs, period.seconds);
  const hardware = hardwareCost(inputs, from, to, collectionStart);
  const excludedComponents: LocalCost['excludedComponents'] = [];
  let total: Decimal | null = null;
  if (electricity.status === 'available') total = new D(electricity.cost);
  else excludedComponents.push('electricity');
  if (hardware.status === 'available') total = (total ?? new D(0)).plus(hardware.cost);
  else excludedComponents.push('hardware');
  const usdPerLocal = usdRate(inputs);
  return {
    estimate: true,
    period,
    currency: inputs.currency,
    electricity,
    hardware,
    total: total && toText(total),
    excludedComponents,
    usdPerLocal,
    totalUsd: total && usdPerLocal !== null ? toText(total.times(usdPerLocal)) : null,
  };
}

export function allocateByTokenShare(local: LocalCost, usage: ModelUsage[]): TokenShareAllocation {
  const tokensOf = (model: ModelUsage) => model.promptTokens + model.completionTokens;
  const allTokens = usage.reduce((sum, model) => sum + tokensOf(model), 0);
  const unallocated = (status: TokenShareAllocation['status']): TokenShareAllocation => ({
    basis: 'token_share_allocation',
    estimate: true,
    status,
    costPerMillionTokens: null,
    models: usage.map((model) => ({
      model: model.model,
      tokens: tokensOf(model),
      share: null,
      amount: null,
      amountUsd: null,
    })),
  });
  if (local.total === null) return unallocated('no_local_cost');
  if (allTokens === 0) return unallocated('no_token_counts');

  const total = new D(local.total);
  return {
    basis: 'token_share_allocation',
    estimate: true,
    status: 'available',
    costPerMillionTokens: toText(total.dividedBy(allTokens).times(TOKENS_PER_MILLION)),
    models: usage.map((model) => {
      const tokens = tokensOf(model);
      if (tokens === 0) {
        return { model: model.model, tokens, share: null, amount: null, amountUsd: null };
      }
      const share = new D(tokens).dividedBy(allTokens);
      const amount = total.times(share);
      return {
        model: model.model,
        tokens,
        share: toText(share),
        amount: toText(amount),
        amountUsd: local.usdPerLocal === null ? null : toText(amount.times(local.usdPerLocal)),
      };
    }),
  };
}

function groupTotal(
  comparisonGroup: string,
  models: ModelComparison[],
  allocation: TokenShareAllocation,
  localCostInUsd: boolean,
): GroupTotal {
  let total = new D(0);
  let allocated = new D(0);
  let allocationComplete = allocation.status === 'available' && localCostInUsd;
  const excluded: GroupTotal['excluded'] = {
    modelsWithoutTarget: 0,
    requestsWithoutTarget: 0,
    modelsMissingRate: 0,
    requestsMissingRate: 0,
    requestsMissingTokens: 0,
  };
  let pricedModels = 0;

  models.forEach((model, index) => {
    const target = model.targets.find((t) => t.comparisonGroup === comparisonGroup);
    if (!target) {
      excluded.modelsWithoutTarget += 1;
      excluded.requestsWithoutTarget += model.usage.requests;
      return;
    }
    if (target.status === 'missing_rate') {
      excluded.modelsMissingRate += 1;
      excluded.requestsMissingRate += model.usage.requests;
      return;
    }
    excluded.requestsMissingTokens += model.usage.requestsMissingTokens;
    if (target.status !== 'priced' || !target.cost) return;

    pricedModels += 1;
    total = total.plus(target.cost.total);
    const amountUsd = allocation.models[index]?.amountUsd;
    if (amountUsd === null || amountUsd === undefined) allocationComplete = false;
    else allocated = allocated.plus(amountUsd);
  });

  const comparable = allocationComplete && pricedModels > 0;
  return {
    comparisonGroup,
    currency: 'USD',
    estimate: true,
    total: toText(total),
    pricedModels,
    excluded,
    localAllocatedUsd: comparable ? toText(allocated) : null,
    differenceUsd: comparable ? toText(total.minus(allocated)) : null,
  };
}

export function buildComparison(input: ComparisonInput): CostComparison {
  const local = localCost(
    input.from,
    input.to,
    input.power,
    input.localCostInputs,
    input.collectionStart,
  );
  const allocation = allocateByTokenShare(local, input.usage);

  const models: ModelComparison[] = input.usage.map((usage) => {
    const targets = input.mappings
      .filter((mapping) => mapping.localModel === usage.model)
      .map((mapping) => compareTarget(usage, mapping, input));
    return {
      model: usage.model,
      status: targets.length > 0 ? 'mapped' : 'unmapped',
      usage,
      targets,
    };
  });

  const groupNames = [...new Set(input.mappings.map((mapping) => mapping.comparisonGroup))].sort();
  const unmapped = models.filter((model) => model.status === 'unmapped');
  return {
    estimate: true,
    ratesBasis: 'current',
    period: periodOf(input.from, input.to),
    priceList: input.priceListStatus,
    models,
    groups: groupNames.map((name) => groupTotal(name, models, allocation, local.totalUsd !== null)),
    local,
    allocation,
    excluded: {
      unmappedModels: unmapped.length,
      unmappedRequests: unmapped.reduce((sum, model) => sum + model.usage.requests, 0),
      targetsMissingRate: models
        .flatMap((model) => model.targets)
        .filter((target) => target.status === 'missing_rate').length,
      requestsMissingTokens: input.usage.reduce((sum, m) => sum + m.requestsMissingTokens, 0),
      requestsCachedUnknown: input.usage.reduce((sum, m) => sum + m.requestsCachedUnknown, 0),
    },
  };
}
