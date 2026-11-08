// Cost split by API key. Pure, like the rest of costing/.
//
// Provider cost per key is exact: each key's own tokens priced through the same mappings and rates
// as the period total, so the keys add up to it. Local cost is time-based, so its split by key is an
// allocation by token share and is labelled as one.
import type {
  KeyCost,
  KeyCostPoint,
  KeyCosts,
  KeyGroupCost,
  KeyKind,
  LocalCost,
  ModelMapping,
  ModelUsage,
} from '@vllm-dashboard/shared';
import { OTHER_GROUP_ID } from '@vllm-dashboard/shared';
import type { Decimal } from 'decimal.js';
import { D, periodOf, priceUsage, resolveRates, toText, type RateValues } from './index.js';

// Eight categorical colours: seven keys and Other, unless exactly eight fit.
const MAX_SERIES = 8;

// One key's usage of one model in one time bucket.
export interface KeyModelUsage extends ModelUsage {
  keyHash: string;
  bucketStart: string;
}

export interface KeyIdentity {
  label: string;
  kind: KeyKind;
  keyState: KeyCost['keyState'];
}

export interface KeyCostInput {
  from: Date;
  to: Date;
  bucket: 'hour' | 'day';
  // Every bucket in the period, so quiet ones still appear on the chart.
  bucketStarts: string[];
  usage: KeyModelUsage[];
  mappings: ModelMapping[];
  overrides: ReadonlyMap<string, RateValues>;
  priceList: ReadonlyMap<string, RateValues>;
  local: LocalCost;
  identities: ReadonlyMap<string, KeyIdentity>;
}

const tokensOf = (usage: ModelUsage) => usage.promptTokens + usage.completionTokens;

function addUsage(into: ModelUsage | undefined, row: ModelUsage): ModelUsage {
  if (!into) return { ...row };
  return {
    model: row.model,
    requests: into.requests + row.requests,
    requestsMissingTokens: into.requestsMissingTokens + row.requestsMissingTokens,
    requestsCachedUnknown: into.requestsCachedUnknown + row.requestsCachedUnknown,
    promptTokens: into.promptTokens + row.promptTokens,
    cachedTokens: into.cachedTokens + row.cachedTokens,
    completionTokens: into.completionTokens + row.completionTokens,
  };
}

function fallbackIdentity(keyHash: string): KeyIdentity {
  return { label: keyHash.slice(0, 8), kind: 'unmanaged', keyState: null };
}

type Pricer = (usage: ModelUsage, group: string) => Decimal | 'no_target' | 'missing_rate' | null;

// Null means the target is priced but these rows have no token counts.
function makePricer(input: KeyCostInput): Pricer {
  const targets = new Map<string, string>();
  for (const mapping of input.mappings) {
    targets.set(`${mapping.comparisonGroup}\u0000${mapping.localModel}`, mapping.providerModel);
  }
  return (usage, group) => {
    if (usage.model === null) return 'no_target';
    const providerModel = targets.get(`${group}\u0000${usage.model}`);
    if (providerModel === undefined) return 'no_target';
    const rates = resolveRates(
      input.overrides.get(providerModel),
      input.priceList.get(providerModel),
    );
    const cost = priceUsage(usage, rates);
    if (!cost) return 'missing_rate';
    if (usage.requests <= usage.requestsMissingTokens) return null;
    return new D(cost.total);
  };
}

function groupCost(models: ModelUsage[], group: string, price: Pricer): KeyGroupCost {
  let total = new D(0);
  let pricedRequests = 0;
  const excluded = { requestsWithoutTarget: 0, requestsMissingRate: 0, requestsMissingTokens: 0 };
  for (const usage of models) {
    const cost = price(usage, group);
    if (cost === 'no_target') {
      excluded.requestsWithoutTarget += usage.requests;
      continue;
    }
    if (cost === 'missing_rate') {
      excluded.requestsMissingRate += usage.requests;
      continue;
    }
    excluded.requestsMissingTokens += usage.requestsMissingTokens;
    if (cost === null) continue;
    total = total.plus(cost);
    pricedRequests += usage.requests - usage.requestsMissingTokens;
  }
  return { comparisonGroup: group, total: toText(total), pricedRequests, excluded };
}

export function buildKeyCosts(input: KeyCostInput): KeyCosts {
  const { local } = input;
  const groups = [...new Set(input.mappings.map((mapping) => mapping.comparisonGroup))].sort();
  const mappedModels = new Set(input.mappings.map((mapping) => mapping.localModel));
  const price = makePricer(input);

  // Per key, per model, over the whole period.
  const byKey = new Map<string, Map<string | null, ModelUsage>>();
  for (const row of input.usage) {
    const models = byKey.get(row.keyHash) ?? new Map<string | null, ModelUsage>();
    models.set(row.model, addUsage(models.get(row.model), row));
    byKey.set(row.keyHash, models);
  }

  const allTokens = input.usage.reduce((sum, row) => sum + tokensOf(row), 0);
  const localTotal = local.total === null ? null : new D(local.total);
  const allocationStatus =
    localTotal === null ? 'no_local_cost' : allTokens === 0 ? 'no_token_counts' : 'available';
  const allocate = (tokens: number): Decimal | null =>
    allocationStatus === 'available' && tokens > 0
      ? localTotal!.times(tokens).dividedBy(allTokens)
      : null;

  const keys = [...byKey.entries()].map(([keyHash, models]) => {
    const usages = [...models.values()];
    const sum = usages.reduce<ModelUsage | undefined>(
      (into, row) => addUsage(into, row),
      undefined,
    )!;
    const unmapped = usages.filter(
      (usage) => usage.model === null || !mappedModels.has(usage.model),
    );
    const tokens = tokensOf(sum);
    const amount = allocate(tokens);
    const identity = input.identities.get(keyHash) ?? fallbackIdentity(keyHash);
    return {
      keyHash,
      ...identity,
      seriesId: keyHash,
      requests: sum.requests,
      requestsMissingTokens: sum.requestsMissingTokens,
      requestsCachedUnknown: sum.requestsCachedUnknown,
      promptTokens: sum.promptTokens,
      cachedTokens: sum.cachedTokens,
      completionTokens: sum.completionTokens,
      unmappedModels: unmapped.length,
      unmappedRequests: unmapped.reduce((total, usage) => total + usage.requests, 0),
      groups: groups.map((group) => groupCost(usages, group, price)),
      allocation: {
        tokens,
        share: amount === null ? null : toText(new D(tokens).dividedBy(allTokens)),
        amount: amount && toText(amount),
        amountUsd:
          amount === null || local.usdPerLocal === null
            ? null
            : toText(amount.times(local.usdPerLocal)),
      },
    } satisfies KeyCost;
  });
  keys.sort(
    (a, b) =>
      b.allocation.tokens - a.allocation.tokens ||
      b.requests - a.requests ||
      a.keyHash.localeCompare(b.keyHash),
  );

  // Same rule as the usage charts: the largest keys keep a series, the tail becomes Other.
  const folded = keys.length > MAX_SERIES;
  keys.forEach((key, index) => {
    if (folded && index >= MAX_SERIES - 1) key.seriesId = OTHER_GROUP_ID;
  });
  const seriesOf = new Map(keys.map((key) => [key.keyHash, key.seriesId]));
  const series = keys
    .filter((key) => key.seriesId === key.keyHash)
    .map((key) => ({ id: key.keyHash, label: key.label }));
  if (folded) series.push({ id: OTHER_GROUP_ID, label: 'Other' });

  const points = new Map<
    string,
    { provider: Map<string, Map<string, Decimal>>; local: Map<string, Decimal> }
  >(
    input.bucketStarts.map((bucketStart) => [
      bucketStart,
      { provider: new Map(), local: new Map() },
    ]),
  );
  const add = (into: Map<string, Decimal>, id: string, value: Decimal) =>
    into.set(id, (into.get(id) ?? new D(0)).plus(value));
  for (const row of input.usage) {
    const point = points.get(row.bucketStart);
    if (!point) continue;
    const id = seriesOf.get(row.keyHash)!;
    for (const group of groups) {
      const cost = price(row, group);
      if (typeof cost === 'string' || cost === null) continue;
      const byGroup = point.provider.get(group) ?? new Map<string, Decimal>();
      add(byGroup, id, cost);
      point.provider.set(group, byGroup);
    }
    const amount = allocate(tokensOf(row));
    if (amount) add(point.local, id, amount);
  }
  const record = (values: Map<string, Decimal>) =>
    Object.fromEntries([...values].map(([id, value]) => [id, toText(value)]));

  return {
    estimate: true,
    ratesBasis: 'current',
    period: periodOf(input.from, input.to),
    bucket: input.bucket,
    comparisonGroups: groups,
    allocation: {
      basis: 'token_share_allocation',
      estimate: true,
      status: allocationStatus,
      currency: local.currency,
      total: local.total,
      usdPerLocal: local.usdPerLocal,
    },
    keys,
    series,
    points: [...points].map(([bucketStart, point]): KeyCostPoint => ({
      bucketStart,
      provider: Object.fromEntries(
        groups.map((group) => [group, record(point.provider.get(group) ?? new Map())]),
      ),
      local: record(point.local),
    })),
  };
}
