import type { LocalCost, LocalCostInputs, ModelMapping } from '@vllm-dashboard/shared';
import { OTHER_GROUP_ID } from '@vllm-dashboard/shared';
import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';
import { buildKeyCosts, type KeyCostInput, type KeyModelUsage } from '../src/costing/by-key.js';
import { buildComparison, D, localCost, type RateValues } from '../src/costing/index.js';

const FROM = new Date('2026-11-01T00:00:00Z');
const TO = new Date('2026-11-01T02:00:00Z');
const H0 = '2026-11-01T00:00:00.000Z';
const H1 = '2026-11-01T01:00:00.000Z';

const GPT: RateValues = { input: '0.000002', output: '0.00001', cachedInput: '0.000001' };
const CLAUDE: RateValues = { input: '0.000003', output: '0.000015', cachedInput: null };
const MAPPINGS: ModelMapping[] = [
  { localModel: 'local-a', comparisonGroup: 'openai', providerModel: 'gpt' },
  { localModel: 'local-a', comparisonGroup: 'anthropic', providerModel: 'claude' },
  { localModel: 'local-b', comparisonGroup: 'openai', providerModel: 'gpt' },
];

const INPUTS: LocalCostInputs = {
  currency: 'AUD',
  usdPerLocal: '0.5',
  electricityPricePerKwh: null,
  overheadFactor: '1',
  hardwareCost: '7200',
  hardwareLifetimeDays: '300',
};
// 7200 over 300 days is 24 a day, so two hours cost exactly 2 AUD.
const LOCAL: LocalCost = localCost(FROM, TO, [], INPUTS, FROM);

function row(overrides: Partial<KeyModelUsage>): KeyModelUsage {
  return {
    keyHash: 'key-a',
    bucketStart: H0,
    model: 'local-a',
    requests: 1,
    requestsMissingTokens: 0,
    requestsCachedUnknown: 0,
    promptTokens: 1000,
    cachedTokens: 0,
    completionTokens: 100,
    ...overrides,
  };
}

function input(usage: KeyModelUsage[], overrides: Partial<KeyCostInput> = {}): KeyCostInput {
  return {
    from: FROM,
    to: TO,
    bucket: 'hour',
    bucketStarts: [H0, H1],
    usage,
    mappings: MAPPINGS,
    overrides: new Map(),
    priceList: new Map([
      ['gpt', GPT],
      ['claude', CLAUDE],
    ]),
    local: LOCAL,
    identities: new Map([
      ['key-a', { label: 'Open WebUI', kind: 'managed', keyState: 'active' }],
      ['anonymous', { label: 'Anonymous', kind: 'anonymous', keyState: null }],
    ]),
    ...overrides,
  };
}

const groupOf = (costs: ReturnType<typeof buildKeyCosts>, key: string, group: string) =>
  costs.keys.find((k) => k.keyHash === key)!.groups.find((g) => g.comparisonGroup === group)!;

describe('buildKeyCosts', () => {
  it('prices each key from its own tokens', () => {
    const costs = buildKeyCosts(
      input([
        row({ keyHash: 'key-a', promptTokens: 1000, cachedTokens: 400, completionTokens: 100 }),
        row({ keyHash: 'anonymous', promptTokens: 500, completionTokens: 50, bucketStart: H1 }),
      ]),
    );
    // 600 uncached at 2e-6, 400 cached at 1e-6, 100 out at 1e-5.
    expect(groupOf(costs, 'key-a', 'openai').total).toBe('0.0026');
    // No cache rate listed, so cached tokens are charged at the input rate.
    expect(groupOf(costs, 'key-a', 'anthropic').total).toBe('0.0045');
    expect(groupOf(costs, 'anonymous', 'openai').total).toBe('0.0015');
    expect(costs.comparisonGroups).toEqual(['anthropic', 'openai']);
    expect(costs.keys.map((k) => [k.label, k.kind])).toEqual([
      ['Open WebUI', 'managed'],
      ['Anonymous', 'anonymous'],
    ]);
  });

  it('adds up to the period comparison for every group', () => {
    const usage = [
      row({ keyHash: 'key-a', model: 'local-a', promptTokens: 1234, cachedTokens: 99 }),
      row({ keyHash: 'key-b', model: 'local-a', promptTokens: 777, completionTokens: 333 }),
      row({ keyHash: 'key-b', model: 'local-b', bucketStart: H1, completionTokens: 41 }),
      row({ keyHash: 'key-c', model: 'local-b', promptTokens: 3, completionTokens: 7 }),
    ];
    const costs = buildKeyCosts(input(usage));
    const byModel = new Map<string, KeyModelUsage>();
    for (const r of usage) {
      const into = byModel.get(r.model!);
      byModel.set(
        r.model!,
        into
          ? {
              ...into,
              requests: into.requests + r.requests,
              promptTokens: into.promptTokens + r.promptTokens,
              cachedTokens: into.cachedTokens + r.cachedTokens,
              completionTokens: into.completionTokens + r.completionTokens,
            }
          : r,
      );
    }
    const comparison = buildComparison({
      from: FROM,
      to: TO,
      usage: [...byModel.values()],
      mappings: MAPPINGS,
      overrides: new Map(),
      priceList: input([]).priceList,
      priceListStatus: {
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastError: null,
        entryCount: 2,
        rejectedCount: 0,
      },
      localCostInputs: INPUTS,
      power: [],
      collectionStart: FROM,
    });
    for (const group of comparison.groups) {
      const keySum = costs.keys.reduce(
        (sum, key) => sum.plus(groupOf(costs, key.keyHash, group.comparisonGroup).total),
        new Decimal(0),
      );
      expect(keySum.toFixed()).toBe(new Decimal(group.total).toFixed());
      const pointSum = costs.points.reduce(
        (sum, point) =>
          Object.values(point.provider[group.comparisonGroup]!).reduce(
            (inner, value) => inner.plus(value),
            sum,
          ),
        new Decimal(0),
      );
      expect(pointSum.toFixed()).toBe(new Decimal(group.total).toFixed());
    }
  });

  it('allocates local cost by token share and labels it as allocation', () => {
    const costs = buildKeyCosts(
      input([
        row({ keyHash: 'key-a', promptTokens: 300, completionTokens: 0 }),
        row({ keyHash: 'key-b', promptTokens: 100, completionTokens: 0, bucketStart: H1 }),
      ]),
    );
    expect(costs.allocation).toMatchObject({
      basis: 'token_share_allocation',
      estimate: true,
      status: 'available',
      currency: 'AUD',
      total: '2',
    });
    const a = costs.keys.find((k) => k.keyHash === 'key-a')!.allocation;
    expect(a).toEqual({ tokens: 300, share: '0.75', amount: '1.5', amountUsd: '0.75' });
    expect(costs.points[0]!.local).toEqual({ 'key-a': '1.5' });
    expect(costs.points[1]!.local).toEqual({ 'key-b': '0.5' });
  });

  it('leaves unmapped models and missing tokens out with counts, not as zero', () => {
    const costs = buildKeyCosts(
      input([
        row({ keyHash: 'key-a', model: 'mystery', requests: 4 }),
        row({ keyHash: 'key-a', model: null, requests: 2, promptTokens: 0, completionTokens: 0 }),
        row({ keyHash: 'key-a', model: 'local-b', requests: 3, requestsMissingTokens: 1 }),
      ]),
    );
    const key = costs.keys[0]!;
    expect(key.unmappedModels).toBe(2);
    expect(key.unmappedRequests).toBe(6);
    expect(groupOf(costs, 'key-a', 'openai')).toMatchObject({
      pricedRequests: 2,
      excluded: { requestsWithoutTarget: 6, requestsMissingRate: 0, requestsMissingTokens: 1 },
    });
    // local-b has no anthropic mapping, so all of its requests have no target there.
    expect(groupOf(costs, 'key-a', 'anthropic')).toMatchObject({
      total: '0',
      pricedRequests: 0,
      excluded: { requestsWithoutTarget: 9 },
    });
  });

  it('counts a target with no rate as missing, not free', () => {
    const costs = buildKeyCosts(
      input([row({ requests: 5 })], { priceList: new Map([['gpt', GPT]]) }),
    );
    expect(groupOf(costs, 'key-a', 'anthropic')).toMatchObject({
      total: '0',
      pricedRequests: 0,
      excluded: { requestsMissingRate: 5 },
    });
    expect(costs.points[0]!.provider.anthropic).toEqual({});
  });

  it('marks rows with no token counts as unpriced', () => {
    const costs = buildKeyCosts(
      input([row({ requests: 2, requestsMissingTokens: 2, promptTokens: 0, completionTokens: 0 })]),
    );
    expect(groupOf(costs, 'key-a', 'openai')).toMatchObject({
      total: '0',
      pricedRequests: 0,
      excluded: { requestsMissingTokens: 2 },
    });
    expect(costs.allocation.status).toBe('no_token_counts');
    expect(costs.keys[0]!.allocation).toEqual({
      tokens: 0,
      share: null,
      amount: null,
      amountUsd: null,
    });
  });

  it('reports no local cost without allocating anything', () => {
    const none = localCost(FROM, TO, [], { ...INPUTS, hardwareCost: null }, FROM);
    const costs = buildKeyCosts(input([row({})], { local: none }));
    expect(costs.allocation.status).toBe('no_local_cost');
    expect(costs.keys[0]!.allocation.amount).toBeNull();
    expect(costs.points[0]!.local).toEqual({});
  });

  it('leaves USD unknown without an exchange rate', () => {
    const local = localCost(FROM, TO, [], { ...INPUTS, usdPerLocal: null }, FROM);
    const costs = buildKeyCosts(input([row({})], { local }));
    expect(costs.keys[0]!.allocation).toMatchObject({ amount: '2', amountUsd: null });
  });

  it('folds keys past eight into Other, keeping the largest', () => {
    const usage = Array.from({ length: 10 }, (_, index) =>
      row({ keyHash: `key-${index}`, promptTokens: 100 * (index + 1), completionTokens: 0 }),
    );
    const costs = buildKeyCosts(input(usage));
    expect(costs.series).toHaveLength(8);
    expect(costs.series.map((s) => s.id).slice(0, 2)).toEqual(['key-9', 'key-8']);
    expect(costs.series.at(-1)).toEqual({ id: OTHER_GROUP_ID, label: 'Other' });
    // The table keeps every key, each naming the series it is drawn in.
    expect(costs.keys).toHaveLength(10);
    expect(costs.keys.filter((k) => k.seriesId === OTHER_GROUP_ID).map((k) => k.keyHash)).toEqual([
      'key-2',
      'key-1',
      'key-0',
    ]);
    // Other holds 100 + 200 + 300 tokens of the 5,500, at 2 AUD.
    expect(new Decimal(costs.points[0]!.local[OTHER_GROUP_ID]!).toDecimalPlaces(40).toFixed()).toBe(
      new D(2).times(600).div(5500).toDecimalPlaces(40).toFixed(),
    );
  });

  it('keeps eight keys without an Other series', () => {
    const usage = Array.from({ length: 8 }, (_, index) => row({ keyHash: `key-${index}` }));
    const costs = buildKeyCosts(input(usage));
    expect(costs.series).toHaveLength(8);
    expect(costs.series.some((s) => s.id === OTHER_GROUP_ID)).toBe(false);
  });

  it('returns every bucket and no keys for an empty period', () => {
    const costs = buildKeyCosts(input([]));
    expect(costs.keys).toEqual([]);
    expect(costs.series).toEqual([]);
    expect(costs.points.map((p) => p.bucketStart)).toEqual([H0, H1]);
    expect(costs.points[0]!.provider).toEqual({ anthropic: {}, openai: {} });
  });

  it('falls back to the short hash for a key it cannot name', () => {
    const costs = buildKeyCosts(input([row({ keyHash: 'abcdef0123456789' })]));
    expect(costs.keys[0]).toMatchObject({ label: 'abcdef01', kind: 'unmanaged', keyState: null });
  });
});
