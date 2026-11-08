import type { LocalCostInputs, ModelMapping, ModelUsage } from '@vllm-dashboard/shared';
import { describe, expect, it } from 'vitest';
import {
  allocateByTokenShare,
  buildComparison,
  electricityCost,
  hardwareCost,
  localCost,
  priceUsage,
  resolveRates,
  type ComparisonInput,
  type RateValues,
} from '../src/costing/index.js';

const FROM = new Date('2026-11-01T00:00:00Z');
const TO = new Date('2026-11-02T00:00:00Z');
const DAY_SECONDS = 86_400;

function usage(overrides: Partial<ModelUsage> = {}): ModelUsage {
  return {
    model: 'local-a',
    requests: 10,
    requestsMissingTokens: 0,
    requestsCachedUnknown: 0,
    promptTokens: 1000,
    cachedTokens: 0,
    completionTokens: 500,
    ...overrides,
  };
}

const NO_INPUTS: LocalCostInputs = {
  currency: 'USD',
  usdPerLocal: null,
  electricityPricePerKwh: null,
  overheadFactor: '1',
  hardwareCost: null,
  hardwareLifetimeDays: null,
};

const GPT: RateValues = { input: '0.0000025', output: '0.00001', cachedInput: '0.00000125' };

function comparison(overrides: Partial<ComparisonInput> = {}): ComparisonInput {
  return {
    from: FROM,
    to: TO,
    usage: [usage()],
    mappings: [{ localModel: 'local-a', comparisonGroup: 'openai', providerModel: 'gpt-4o' }],
    overrides: new Map(),
    priceList: new Map([['gpt-4o', GPT]]),
    priceListStatus: {
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastError: null,
      entryCount: 1,
      rejectedCount: 0,
    },
    localCostInputs: NO_INPUTS,
    power: [],
    collectionStart: FROM,
    ...overrides,
  };
}

describe('resolveRates', () => {
  it('prefers an override field and falls through to the list for the rest', () => {
    const rates = resolveRates({ input: '0.000001', output: null, cachedInput: null }, GPT);
    expect(rates.input).toEqual({ perToken: '0.000001', source: 'override' });
    expect(rates.output).toEqual({ perToken: '0.00001', source: 'synced' });
    expect(rates.cachedInput).toEqual({ perToken: '0.00000125', source: 'synced' });
  });

  it('keeps an override of zero rather than treating it as absent', () => {
    expect(resolveRates({ input: '0', output: null, cachedInput: null }, GPT).input).toEqual({
      perToken: '0',
      source: 'override',
    });
  });

  it('is null where neither side has a rate', () => {
    expect(resolveRates(undefined, undefined)).toEqual({
      input: null,
      output: null,
      cachedInput: null,
    });
  });
});

describe('priceUsage', () => {
  const rates = resolveRates(undefined, GPT);

  it('prices each token type without float error', () => {
    const cost = priceUsage(usage({ promptTokens: 3, completionTokens: 3 }), {
      input: { perToken: '0.1', source: 'synced' },
      output: { perToken: '0.2', source: 'synced' },
      cachedInput: null,
    });
    expect(cost).toEqual({ input: '0.3', cachedInput: '0', output: '0.6', total: '0.9' });
  });

  it('charges cached tokens at the cached rate and the rest at the input rate', () => {
    const cost = priceUsage(usage({ promptTokens: 1000, cachedTokens: 400 }), rates);
    expect(cost).toEqual({
      input: '0.0015',
      cachedInput: '0.0005',
      output: '0.005',
      total: '0.007',
    });
  });

  it('never prices a negative uncached count', () => {
    const cost = priceUsage(
      usage({ promptTokens: 10, cachedTokens: 50, completionTokens: 0 }),
      rates,
    );
    expect(cost?.input).toBe('0');
    expect(cost?.cachedInput).toBe('0.0000125');
  });

  it('is null without an input or output rate, never zero', () => {
    expect(
      priceUsage(usage(), { input: null, output: rates.output, cachedInput: null }),
    ).toBeNull();
    expect(priceUsage(usage(), { input: rates.input, output: null, cachedInput: null })).toBeNull();
  });
});

describe('electricityCost', () => {
  const inputs = { ...NO_INPUTS, electricityPricePerKwh: '0.30', overheadFactor: '1.25' };

  it('applies the overhead factor and shows it in the breakdown', () => {
    const cost = electricityCost(
      [{ gpu: '0', wattSeconds: 3_600_000, seconds: DAY_SECONDS }],
      inputs,
      DAY_SECONDS,
    );
    expect(cost).toMatchObject({
      status: 'available',
      gpuKwh: '1',
      overheadFactor: '1.25',
      totalKwh: '1.25',
      cost: '0.375',
      coverageRatio: 1,
    });
  });

  it('adds GPUs for energy and averages them for coverage', () => {
    const cost = electricityCost(
      [
        { gpu: '0', wattSeconds: 3_600_000, seconds: DAY_SECONDS },
        { gpu: '1', wattSeconds: 3_600_000, seconds: DAY_SECONDS / 2 },
      ],
      inputs,
      DAY_SECONDS,
    );
    expect(cost).toMatchObject({ gpuKwh: '2', gpus: 2, coverageRatio: 0.75 });
  });

  it('reports partial coverage without extrapolating', () => {
    const cost = electricityCost(
      [{ gpu: '0', wattSeconds: 3_600_000, seconds: DAY_SECONDS / 4 }],
      inputs,
      DAY_SECONDS,
    );
    expect(cost).toMatchObject({ gpuKwh: '1', coverageRatio: 0.25 });
  });

  it('is unavailable with no history or no price', () => {
    expect(electricityCost([], inputs, DAY_SECONDS)).toEqual({
      status: 'unavailable',
      reason: 'no_power_history',
    });
    expect(
      electricityCost([{ gpu: '0', wattSeconds: 1, seconds: 1 }], NO_INPUTS, DAY_SECONDS),
    ).toEqual({ status: 'unavailable', reason: 'no_electricity_price' });
  });
});

describe('hardwareCost', () => {
  const inputs = { ...NO_INPUTS, hardwareCost: '36500', hardwareLifetimeDays: '1825' };

  it('amortises straight-line by time', () => {
    expect(hardwareCost(inputs, FROM, TO, FROM)).toMatchObject({
      status: 'available',
      cost: '20',
      accruedFrom: FROM.toISOString(),
    });
  });

  it('accrues for a whole period that began after collection did', () => {
    const before = new Date(FROM.getTime() - DAY_SECONDS * 1000);
    expect(hardwareCost(inputs, FROM, TO, before)).toMatchObject({
      cost: '20',
      accruedFrom: FROM.toISOString(),
    });
  });

  it('charges nothing for time before collection began', () => {
    const halfway = new Date(FROM.getTime() + (DAY_SECONDS / 2) * 1000);
    expect(hardwareCost(inputs, FROM, TO, halfway)).toMatchObject({
      cost: '10',
      accruedFrom: halfway.toISOString(),
    });
  });

  it('is unknown, not zero, with no collection in or before the period', () => {
    const unavailable = { status: 'unavailable', reason: 'no_collection_history' };
    expect(hardwareCost(inputs, FROM, TO, null)).toEqual(unavailable);
    expect(hardwareCost(inputs, FROM, TO, TO)).toEqual(unavailable);
  });

  it('is unavailable without both inputs', () => {
    expect(hardwareCost({ ...NO_INPUTS, hardwareCost: '100' }, FROM, TO, FROM)).toEqual({
      status: 'unavailable',
      reason: 'no_hardware_cost',
    });
  });
});

describe('localCost', () => {
  const power = [{ gpu: '0', wattSeconds: 3_600_000, seconds: DAY_SECONDS }];
  const inputs: LocalCostInputs = {
    currency: 'AUD',
    usdPerLocal: '0.65',
    electricityPricePerKwh: '0.30',
    overheadFactor: '1',
    hardwareCost: '36500',
    hardwareLifetimeDays: '1825',
  };

  it('totals in the local currency and converts with the configured rate', () => {
    expect(localCost(FROM, TO, power, inputs, FROM)).toMatchObject({
      currency: 'AUD',
      total: '20.3',
      totalUsd: '13.195',
      excludedComponents: [],
    });
  });

  it('leaves USD null without a rate, and never adds across currencies', () => {
    const result = localCost(FROM, TO, power, { ...inputs, usdPerLocal: null }, FROM);
    expect(result.total).toBe('20.3');
    expect(result.totalUsd).toBeNull();
  });

  it('needs no rate when the local currency is already USD', () => {
    const result = localCost(
      FROM,
      TO,
      power,
      { ...inputs, currency: 'USD', usdPerLocal: null },
      FROM,
    );
    expect(result.totalUsd).toBe('20.3');
  });

  it('excludes an unknown component and names it', () => {
    const result = localCost(FROM, TO, [], inputs, FROM);
    expect(result.total).toBe('20');
    expect(result.excludedComponents).toEqual(['electricity']);
  });

  it('has a null total when nothing is known, not zero', () => {
    const result = localCost(FROM, TO, [], NO_INPUTS, FROM);
    expect(result.total).toBeNull();
    expect(result.totalUsd).toBeNull();
    expect(result.excludedComponents).toEqual(['electricity', 'hardware']);
  });
});

describe('allocateByTokenShare', () => {
  const local = localCost(
    FROM,
    TO,
    [],
    {
      ...NO_INPUTS,
      hardwareCost: '36500',
      hardwareLifetimeDays: '1825',
    },
    FROM,
  );

  it('splits by token share and labels the result an allocation', () => {
    const result = allocateByTokenShare(local, [
      usage({ model: 'a', promptTokens: 300, completionTokens: 0 }),
      usage({ model: 'b', promptTokens: 100, completionTokens: 0 }),
    ]);
    expect(result.basis).toBe('token_share_allocation');
    expect(result.estimate).toBe(true);
    expect(result.models.map((m) => m.amount)).toEqual(['15', '5']);
    expect(result.costPerMillionTokens).toBe('50000');
  });

  it('gives a model with no known tokens a null share, not zero', () => {
    const result = allocateByTokenShare(local, [
      usage({ model: 'a' }),
      usage({ model: 'b', promptTokens: 0, completionTokens: 0, requestsMissingTokens: 10 }),
    ]);
    expect(result.models[1]).toMatchObject({ share: null, amount: null });
  });

  it('is not available in an idle period or with no local cost', () => {
    expect(
      allocateByTokenShare(local, [usage({ promptTokens: 0, completionTokens: 0 })]).status,
    ).toBe('no_token_counts');
    expect(allocateByTokenShare(localCost(FROM, TO, [], NO_INPUTS, FROM), [usage()]).status).toBe(
      'no_local_cost',
    );
  });
});

describe('buildComparison', () => {
  it('labels the result as an estimate at current rates', () => {
    const result = buildComparison(comparison());
    expect(result.estimate).toBe(true);
    expect(result.ratesBasis).toBe('current');
    expect(result.groups[0]).toMatchObject({ estimate: true, currency: 'USD', total: '0.0075' });
  });

  it('excludes unmapped models from totals and counts them', () => {
    const result = buildComparison(
      comparison({ usage: [usage(), usage({ model: 'new-id', requests: 7 })] }),
    );
    expect(result.models[1]).toMatchObject({ model: 'new-id', status: 'unmapped', targets: [] });
    expect(result.excluded).toMatchObject({ unmappedModels: 1, unmappedRequests: 7 });
    expect(result.groups[0]).toMatchObject({ total: '0.0075', pricedModels: 1 });
    expect(result.groups[0]?.excluded).toMatchObject({
      modelsWithoutTarget: 1,
      requestsWithoutTarget: 7,
    });
  });

  it('treats a null model as unmapped', () => {
    const result = buildComparison(comparison({ usage: [usage({ model: null })] }));
    expect(result.models[0]?.status).toBe('unmapped');
    expect(result.excluded.unmappedModels).toBe(1);
  });

  it('flags a target that vanished from the list instead of pricing it at zero', () => {
    const result = buildComparison(comparison({ priceList: new Map() }));
    expect(result.models[0]?.targets[0]).toMatchObject({
      status: 'missing_rate',
      listed: false,
      cost: null,
    });
    expect(result.excluded.targetsMissingRate).toBe(1);
    expect(result.groups[0]).toMatchObject({ total: '0', pricedModels: 0 });
    expect(result.groups[0]?.excluded).toMatchObject({
      modelsMissingRate: 1,
      requestsMissingRate: 10,
    });
  });

  it('still prices a vanished target from a complete override, and shows it is unlisted', () => {
    const result = buildComparison(
      comparison({
        priceList: new Map(),
        overrides: new Map([['gpt-4o', { input: '0.001', output: '0.001', cachedInput: null }]]),
      }),
    );
    expect(result.models[0]?.targets[0]).toMatchObject({ status: 'priced', listed: false });
    expect(result.groups[0]?.total).toBe('1.5');
  });

  it('never prices a model whose requests all lack token counts', () => {
    const result = buildComparison(
      comparison({
        usage: [usage({ promptTokens: 0, completionTokens: 0, requestsMissingTokens: 10 })],
      }),
    );
    expect(result.models[0]?.targets[0]).toMatchObject({ status: 'no_token_counts', cost: null });
    expect(result.groups[0]).toMatchObject({ total: '0', pricedModels: 0 });
    expect(result.groups[0]?.excluded.requestsMissingTokens).toBe(10);
    expect(result.excluded.requestsMissingTokens).toBe(10);
  });

  it('prices known tokens and counts the requests missing them', () => {
    const result = buildComparison(comparison({ usage: [usage({ requestsMissingTokens: 3 })] }));
    expect(result.groups[0]).toMatchObject({ total: '0.0075', pricedModels: 1 });
    expect(result.groups[0]?.excluded.requestsMissingTokens).toBe(3);
  });

  it('flags cached tokens charged at the input rate when no discount is listed', () => {
    const result = buildComparison(
      comparison({
        usage: [usage({ cachedTokens: 100 })],
        priceList: new Map([['gpt-4o', { ...GPT, cachedInput: null }]]),
      }),
    );
    expect(result.models[0]?.targets[0]?.cachedPricedAtInputRate).toBe(true);
  });

  it('counts requests with unknown cached tokens', () => {
    const result = buildComparison(comparison({ usage: [usage({ requestsCachedUnknown: 10 })] }));
    expect(result.excluded.requestsCachedUnknown).toBe(10);
    expect(result.groups[0]?.total).toBe('0.0075');
  });

  it('totals each group separately, so no tokens count twice', () => {
    const mappings: ModelMapping[] = [
      { localModel: 'local-a', comparisonGroup: 'openai', providerModel: 'gpt-4o' },
      { localModel: 'local-a', comparisonGroup: 'budget', providerModel: 'cheap' },
    ];
    const result = buildComparison(
      comparison({
        mappings,
        priceList: new Map([
          ['gpt-4o', GPT],
          ['cheap', { input: '0.000001', output: '0.000001', cachedInput: null }],
        ]),
      }),
    );
    expect(result.groups.map((g) => [g.comparisonGroup, g.total])).toEqual([
      ['budget', '0.0015'],
      ['openai', '0.0075'],
    ]);
  });

  it('compares a group against the local cost allocated to its priced models only', () => {
    const result = buildComparison(
      comparison({
        usage: [
          usage({ model: 'local-a', promptTokens: 1000, completionTokens: 0 }),
          usage({ model: 'other', promptTokens: 3000, completionTokens: 0 }),
        ],
        localCostInputs: { ...NO_INPUTS, hardwareCost: '36500', hardwareLifetimeDays: '1825' },
      }),
    );
    expect(result.allocation.status).toBe('available');
    expect(result.groups[0]).toMatchObject({
      total: '0.0025',
      localAllocatedUsd: '5',
      differenceUsd: '-4.9975',
    });
  });

  it('has no difference without a USD local cost', () => {
    const result = buildComparison(
      comparison({
        localCostInputs: {
          ...NO_INPUTS,
          currency: 'AUD',
          hardwareCost: '36500',
          hardwareLifetimeDays: '1825',
        },
      }),
    );
    expect(result.local.total).toBe('20');
    expect(result.groups[0]).toMatchObject({ localAllocatedUsd: null, differenceUsd: null });
  });
});
