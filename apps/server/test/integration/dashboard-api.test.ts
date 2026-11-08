import { randomBytes } from 'node:crypto';
import type {
  CachedShare,
  CostComparison,
  KeyCosts,
  LocalCostInputs,
  MappingSettings,
  OverrideList,
  PriceListStatus,
  PriceSearchResult,
  SourceStatus,
  SpecDecodeSummary,
  SystemSeries,
  SystemStatus,
  TokenGap,
} from '@vllm-dashboard/shared';
import type { FastifyInstance } from 'fastify';
import type { Insertable, Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { buildDashboardServer } from '../../src/api/index.js';
import { hashPassword } from '../../src/api/password.js';
import { POWER_METRIC } from '../../src/collect/catalog.js';
import type { Collectors } from '../../src/collect/index.js';
import type { Config } from '../../src/config.js';
import {
  createDb,
  type Database,
  type MetricSamplesTable,
  type RequestsTable,
} from '../../src/db/index.js';
import { migrateToLatest } from '../../src/db/migrate.js';

const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000);
const WINDOW = `from=${ago(60).toISOString()}&to=${ago(0).toISOString()}`;
const DOWN: SourceStatus = {
  source: 'vllm',
  target: 'down:8000',
  state: 'unavailable',
  lastAttemptAt: null,
  lastSuccessAt: null,
  reason: 'timeout',
  missingMetrics: [],
  samplesDropped: 0,
};
const EXPORTER: SourceStatus = {
  ...DOWN,
  source: 'dcgm',
  target: 'exporter:9400',
  reason: 'unreachable',
};

function request(overrides: Partial<Insertable<RequestsTable>> = {}): Insertable<RequestsTable> {
  return {
    requested_at: ago(30),
    key_hash: 'anonymous',
    endpoint: '/v1/chat/completions',
    model: 'local-a',
    status: 200,
    stream: false,
    prompt_tokens: 100,
    completion_tokens: 50,
    cached_tokens: null,
    ttft_ms: 5,
    duration_ms: 10,
    finish_reason: 'stop',
    ...overrides,
  };
}

function sample(
  overrides: Partial<Insertable<MetricSamplesTable>>,
): Insertable<MetricSamplesTable> {
  return {
    ts: ago(30),
    resolution_seconds: 0,
    source: 'vllm',
    target: 'up:8000',
    metric: 'vllm:prompt_tokens_total',
    labels: JSON.stringify({ engine: '0', model_name: 'local-a' }),
    kind: 'counter',
    value: 0,
    seconds: 15,
    ...overrides,
  };
}

describe('dashboard API on real Postgres', () => {
  let app: FastifyInstance;
  let bare: FastifyInstance;
  let db: Kysely<Database>;
  let cookie: string;
  let databaseName: string;
  let synced = 0;

  const admin = () => new pg.Client({ connectionString: inject('databaseUrl') });
  const login = async (server: FastifyInstance) => {
    const response = await server.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'admin', password: 'pw' },
    });
    return `${response.cookies[0]!.name}=${response.cookies[0]!.value}`;
  };
  async function get<T>(path: string, status = 200, server = app): Promise<T> {
    const response = await server.inject({
      method: 'GET',
      url: path,
      headers: { cookie: server === app ? cookie : await login(server) },
    });
    expect(response.statusCode, response.body).toBe(status);
    return response.json<T>();
  }
  const send = (method: 'PUT' | 'DELETE' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });

  beforeAll(async () => {
    databaseName = `dash_${randomBytes(6).toString('hex')}`;
    const client = admin();
    await client.connect();
    await client.query(`CREATE DATABASE ${databaseName}`);
    await client.end();
    const url = new URL(inject('databaseUrl'));
    url.pathname = `/${databaseName}`;
    db = createDb(url.href, () => {});
    await migrateToLatest(db as Kysely<unknown>);
    const config = {
      sessionSecret: 's'.repeat(32),
      adminUsername: 'admin',
      adminPasswordHash: await hashPassword('pw'),
    } as Config;
    const collectors: Collectors = {
      sources: () => [DOWN, EXPORTER],
      syncPriceListNow: async () => {
        synced += 1;
        return { ok: false, reason: 'http_503' };
      },
      priceListStatus: async () => ({
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastError: 'http_503',
        entryCount: 0,
        rejectedCount: 0,
      }),
      stop: async () => {},
    };
    app = await buildDashboardServer({ api: { config, db, collectors: () => collectors } });
    bare = await buildDashboardServer({ api: { config, db } });
    cookie = await login(app);
  });

  afterAll(async () => {
    await Promise.all([app.close(), bare.close()]);
    await db.destroy();
    const client = admin();
    await client.connect();
    await client.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await client.end();
  });

  beforeEach(async () => {
    for (const table of [
      'requests',
      'metric_samples',
      'model_mappings',
      'rate_overrides',
      'local_cost_inputs',
      'price_list_entries',
      'api_keys',
    ] as const) {
      await db.deleteFrom(table).execute();
    }
  });

  it.each([
    ['GET', '/api/costs'],
    ['GET', '/api/costs/keys'],
    ['GET', '/api/system/status'],
    ['GET', `/api/system/series?metric=${POWER_METRIC}`],
    ['GET', '/api/system/token-gap'],
    ['GET', '/api/system/spec-decode'],
    ['GET', '/api/settings/mappings'],
    ['PUT', '/api/settings/mappings'],
    ['DELETE', '/api/settings/overrides'],
    ['PUT', '/api/settings/local-costs'],
    ['POST', '/api/settings/price-list/sync'],
  ] as const)('requires a session for %s %s', async (method, url) => {
    expect((await app.inject({ method, url })).statusCode).toBe(401);
  });

  describe('costs', () => {
    it('answers with nothing configured and no traffic, unknown rather than zero', async () => {
      const result = await get<CostComparison>(`/api/costs?${WINDOW}`);
      expect(result).toMatchObject({
        estimate: true,
        ratesBasis: 'current',
        models: [],
        groups: [],
        local: {
          total: null,
          electricity: { status: 'unavailable', reason: 'no_power_history' },
          hardware: { status: 'unavailable', reason: 'no_hardware_cost' },
        },
        allocation: { basis: 'token_share_allocation', status: 'no_local_cost' },
      });
    });

    it('carries rates, sources, coverage and excluded counts through serialization', async () => {
      await db
        .insertInto('requests')
        .values([request(), request({ model: 'new-id' })])
        .execute();
      await send('PUT', '/api/settings/mappings', {
        localModel: 'local-a',
        comparisonGroup: 'acme',
        providerModel: 'gone-model',
      });
      await send('PUT', '/api/settings/overrides', {
        providerModel: 'gone-model',
        input: '0.000001',
        output: '0.000002',
        cachedInput: null,
      });
      await send('PUT', '/api/settings/local-costs', {
        currency: 'AUD',
        usdPerLocal: '0.5',
        electricityPricePerKwh: '0.3',
        overheadFactor: '1.2',
        hardwareCost: null,
        hardwareLifetimeDays: null,
      });
      await db
        .insertInto('metric_samples')
        .values(
          sample({
            source: 'dcgm',
            target: 'exporter:9400',
            metric: POWER_METRIC,
            labels: JSON.stringify({ gpu: '0', UUID: 'GPU-A' }),
            kind: 'gauge',
            value: 100,
            min_value: 100,
            max_value: 100,
            seconds: 1800,
          }),
        )
        .execute();

      const result = await get<CostComparison>(`/api/costs?${WINDOW}`);
      expect(result.models.find((model) => model.model === 'local-a')?.targets[0]).toMatchObject({
        status: 'priced',
        listed: false,
        rates: { input: { perToken: '0.000001', source: 'override' } },
        cost: { total: '0.0002' },
      });
      expect(result.excluded).toMatchObject({
        unmappedModels: 1,
        unmappedRequests: 1,
        requestsCachedUnknown: 2,
      });
      expect(result.local.excludedComponents).toEqual(['hardware']);
      expect(result.local.electricity).toMatchObject({
        status: 'available',
        overheadFactor: '1.2',
        coverageRatio: expect.closeTo(0.5, 2),
      });
    });

    describe('by key', () => {
      const KEY = 'e'.repeat(64);

      it('answers an empty period with every bucket and nothing to allocate', async () => {
        const result = await get<KeyCosts>(`/api/costs/keys?${WINDOW}`);
        expect(result).toMatchObject({
          estimate: true,
          ratesBasis: 'current',
          bucket: 'hour',
          comparisonGroups: [],
          keys: [],
          series: [],
          allocation: { basis: 'token_share_allocation', status: 'no_local_cost' },
        });
        expect(result.points.length).toBeGreaterThan(0);
      });

      it('prices each key, names managed keys and counts unmapped requests', async () => {
        await db
          .insertInto('requests')
          .values([
            request({ key_hash: KEY }),
            request({ key_hash: KEY, model: 'new-id' }),
            request(),
            request({ key_hash: KEY, status: 502, prompt_tokens: null, completion_tokens: null }),
          ])
          .execute();
        await db
          .insertInto('api_keys')
          .values({
            name: 'Open WebUI',
            key_hash: KEY,
            hint: null,
            source: 'imported',
            expires_at: null,
          })
          .execute();
        await send('PUT', '/api/settings/mappings', {
          localModel: 'local-a',
          comparisonGroup: 'acme',
          providerModel: 'acme-model',
        });
        await send('PUT', '/api/settings/overrides', {
          providerModel: 'acme-model',
          input: '0.000001',
          output: '0.000002',
          cachedInput: null,
        });
        await send('PUT', '/api/settings/local-costs', {
          currency: 'USD',
          usdPerLocal: null,
          electricityPricePerKwh: null,
          overheadFactor: '1',
          hardwareCost: '3650',
          hardwareLifetimeDays: '365',
        });

        const result = await get<KeyCosts>(`/api/costs/keys?${WINDOW}`);
        const total = await get<CostComparison>(`/api/costs?${WINDOW}`);
        expect(result.comparisonGroups).toEqual(['acme']);
        const managed = result.keys.find((key) => key.keyHash === KEY)!;
        expect(managed).toMatchObject({
          label: 'Open WebUI',
          kind: 'managed',
          keyState: 'active',
          // The 502 used no tokens and is not inference, as on the Costs page.
          requests: 2,
          unmappedModels: 1,
          unmappedRequests: 1,
          groups: [
            {
              comparisonGroup: 'acme',
              total: '0.0002',
              pricedRequests: 1,
              excluded: { requestsWithoutTarget: 1, requestsMissingRate: 0 },
            },
          ],
          allocation: { tokens: 300, share: expect.any(String) },
        });
        expect(result.keys.find((key) => key.kind === 'anonymous')).toMatchObject({
          label: 'Anonymous',
          groups: [{ total: '0.0002' }],
        });
        // The keys add up to the group total on the Costs page.
        expect(total.groups[0]!.total).toBe('0.0004');
        expect(result.allocation).toMatchObject({ status: 'available', currency: 'USD' });
        const shares = result.keys.reduce((sum, key) => sum + Number(key.allocation.share), 0);
        expect(shares).toBeCloseTo(1, 10);
        const point = result.points.find((p) => Object.keys(p.provider.acme!).length > 0)!;
        expect(point.provider.acme![KEY]).toBe('0.0002');
        expect(point.local[KEY]).toBeDefined();
      });

      it('rejects a bad window', async () => {
        await get(`/api/costs/keys?from=nope`, 400);
      });
    });

    describe('cached share', () => {
      const cachedShare = () => get<CachedShare>(`/api/costs/cached-share?${WINDOW}`);
      const counters = () =>
        db
          .insertInto('metric_samples')
          .values([
            sample({ target: 'one:8000', metric: 'vllm:prompt_tokens_total', value: 800 }),
            sample({ target: 'one:8000', metric: 'vllm:prompt_tokens_cached_total', value: 200 }),
            sample({ target: 'two:8000', metric: 'vllm:prompt_tokens_total', value: 100 }),
            sample({ target: 'two:8000', metric: 'vllm:prompt_tokens_cached_total', value: 0 }),
            sample({ target: 'three:8000', metric: 'vllm:prompt_tokens_cached_total', value: 5 }),
            sample({ target: 'four:8000', metric: 'vllm:prompt_tokens_total', value: 0 }),
            sample({ target: 'four:8000', metric: 'vllm:prompt_tokens_cached_total', value: 0 }),
          ])
          .execute();

      it('has no targets with no counter history', async () => {
        expect(await cachedShare()).toEqual({ contextOnly: true, targets: [] });
      });

      it('reports each target apart, and unknown rather than zero without a base', async () => {
        await counters();
        expect((await cachedShare()).targets).toEqual([
          { target: 'four:8000', cachedTokens: 0, promptTokens: 0, share: null },
          { target: 'one:8000', cachedTokens: 200, promptTokens: 800, share: 0.25 },
          { target: 'three:8000', cachedTokens: 5, promptTokens: null, share: null },
          { target: 'two:8000', cachedTokens: 0, promptTokens: 100, share: 0 },
        ]);
      });

      it('never changes a cost figure', async () => {
        await db.insertInto('requests').values(request()).execute();
        await send('PUT', '/api/settings/mappings', {
          localModel: 'local-a',
          comparisonGroup: 'acme',
          providerModel: 'p',
        });
        await send('PUT', '/api/settings/overrides', {
          providerModel: 'p',
          input: '0.000001',
          output: '0.000002',
          cachedInput: '0.0000001',
        });
        const before = await get<CostComparison>(`/api/costs?${WINDOW}`);
        await counters();
        const after = await get<CostComparison>(`/api/costs?${WINDOW}`);
        expect(after.groups).toEqual(before.groups);
        expect(after.models).toEqual(before.models);
        expect(after.excluded).toEqual(before.excluded);
      });

      it('requires a session', async () => {
        const response = await app.inject({ method: 'GET', url: '/api/costs/cached-share' });
        expect(response.statusCode).toBe(401);
      });
    });

    it('rejects a bad window', async () => {
      await get(`/api/costs?from=nope`, 400);
    });
  });

  describe('system', () => {
    it('shows gauges as unavailable with no samples and no collectors', async () => {
      const result = await get<SystemStatus>('/api/system/status', 200, bare);
      expect(result.collectorsRunning).toBe(false);
      expect(result.sources).toEqual([]);
      expect(result.latest[POWER_METRIC]).toEqual({ status: 'unavailable' });
    });

    it('serializes latest readings, with target and labels intact', async () => {
      await db
        .insertInto('metric_samples')
        .values(
          sample({
            ts: new Date(),
            metric: 'vllm:num_requests_running',
            kind: 'gauge',
            value: 3,
            min_value: 3,
            max_value: 3,
          }),
        )
        .execute();
      const result = await get<SystemStatus>('/api/system/status');
      expect(result.collectorsRunning).toBe(true);
      expect(result.sources.map((source) => source.target)).toEqual(['down:8000', 'exporter:9400']);
      expect(result.latest['vllm:num_requests_running']).toMatchObject({
        status: 'available',
        series: [{ target: 'up:8000', labels: { engine: '0', model_name: 'local-a' }, value: 3 }],
      });
    });

    it('serves series only for catalog metrics, and says when one is unavailable', async () => {
      await get(`/api/system/series?metric=process_cpu_seconds_total&${WINDOW}`, 400);
      await get(`/api/system/series?metric=constructor&${WINDOW}`, 400);
      const empty = await get<SystemSeries>(`/api/system/series?metric=${POWER_METRIC}&${WINDOW}`);
      expect(empty).toEqual({
        metric: POWER_METRIC,
        stepSeconds: 30,
        data: { status: 'unavailable' },
      });

      await db
        .insertInto('metric_samples')
        .values(sample({ value: 12 }))
        .execute();
      const series = await get<SystemSeries>(
        `/api/system/series?metric=vllm:prompt_tokens_total&${WINDOW}`,
      );
      expect(series.data).toMatchObject({
        status: 'available',
        kind: 'counter',
        series: [{ target: 'up:8000', points: [{ value: 12 }] }],
      });
    });

    describe('speculative decoding', () => {
      const summary = () => get<SpecDecodeSummary>(`/api/system/spec-decode?${WINDOW}`);

      it('has no targets when none reported it', async () => {
        await db
          .insertInto('metric_samples')
          .values(sample({ value: 12 }))
          .execute();
        expect(await summary()).toEqual({ targets: [] });
      });

      it('works out the acceptance rate per target, and unknown with nothing drafted', async () => {
        const spec = (target: string, drafts: number, drafted: number, accepted: number) => [
          sample({ target, metric: 'vllm:spec_decode_num_drafts_total', value: drafts }),
          sample({ target, metric: 'vllm:spec_decode_num_draft_tokens_total', value: drafted }),
          sample({ target, metric: 'vllm:spec_decode_num_accepted_tokens_total', value: accepted }),
        ];
        await db
          .insertInto('metric_samples')
          .values([...spec('busy:8001', 50, 200, 180), ...spec('idle:8001', 0, 0, 0)])
          .execute();
        expect((await summary()).targets).toEqual([
          {
            target: 'busy:8001',
            drafts: 50,
            draftTokens: 200,
            acceptedTokens: 180,
            acceptanceRate: 0.9,
          },
          {
            target: 'idle:8001',
            drafts: 0,
            draftTokens: 0,
            acceptedTokens: 0,
            acceptanceRate: null,
          },
        ]);
      });
    });

    describe('token gap', () => {
      const gap = () => get<TokenGap>(`/api/system/token-gap?${WINDOW}`);

      it('is unknown without counter history, not zero', async () => {
        await db.insertInto('requests').values(request()).execute();
        expect(await gap()).toMatchObject({
          comparedFrom: null,
          prompt: { proxy: 100, vllm: null, gap: null },
          completion: { proxy: 50, vllm: null, gap: null },
        });
      });

      const inFirstInterval = (ts: Date) => new Date(ts.getTime() - 5_000);

      it('compares proxy totals with the sum across targets', async () => {
        await db
          .insertInto('requests')
          .values(request({ requested_at: inFirstInterval(ago(40)) }))
          .execute();
        await db
          .insertInto('metric_samples')
          .values([
            sample({ ts: ago(40), target: 'one:8000', value: 80 }),
            sample({ ts: ago(40), target: 'two:8000', value: 70 }),
            sample({
              ts: ago(40),
              target: 'one:8000',
              metric: 'vllm:generation_tokens_total',
              value: 50,
            }),
          ])
          .execute();
        expect(await gap()).toMatchObject({
          prompt: { proxy: 100, vllm: 150, gap: 50 },
          completion: { proxy: 50, vllm: 50, gap: 0 },
        });
      });

      it('starts the proxy side where counter history starts', async () => {
        await db
          .insertInto('requests')
          .values([request({ requested_at: ago(50) }), request({ requested_at: ago(15) })])
          .execute();
        await db
          .insertInto('metric_samples')
          .values([sample({ ts: ago(20), value: 100 }), sample({ ts: ago(10), value: 0 })])
          .execute();
        const result = await gap();
        // The sample's increase covers the 15 seconds before it.
        expect(result.comparedFrom).toBe(new Date(ago(20).getTime() - 15_000).toISOString());
        expect(result.prompt).toMatchObject({ proxy: 100, vllm: 100, gap: 0 });
      });

      it('counts a request made in the interval the first increase covers', async () => {
        await db
          .insertInto('requests')
          .values(request({ requested_at: inFirstInterval(ago(20)) }))
          .execute();
        await db
          .insertInto('metric_samples')
          .values(sample({ ts: ago(20), value: 100 }))
          .execute();
        expect((await gap()).prompt).toMatchObject({ proxy: 100, vllm: 100, gap: 0 });
      });

      it('takes a rolled-up bucket from its start, and never reaches before the window', async () => {
        await db
          .insertInto('metric_samples')
          .values(sample({ ts: ago(50), resolution_seconds: 300, seconds: 300, value: 1 }))
          .execute();
        expect((await gap()).comparedFrom).toBe(ago(50).toISOString());

        await db.deleteFrom('metric_samples').execute();
        await db
          .insertInto('metric_samples')
          .values(sample({ ts: new Date(ago(60).getTime() + 5_000), value: 1 }))
          .execute();
        expect((await gap()).comparedFrom).toBe(ago(60).toISOString());
      });

      it('stays behind now, so requests still in flight do not swing it', async () => {
        await db
          .insertInto('metric_samples')
          .values([
            sample({ ts: ago(20), value: 100 }),
            // Counted as it started, with its row yet to land.
            sample({ ts: ago(1), value: 4000 }),
          ])
          .execute();
        await db
          .insertInto('requests')
          .values(request({ requested_at: inFirstInterval(ago(20)) }))
          .execute();
        const result = await gap();
        expect(result.prompt).toMatchObject({ proxy: 100, vllm: 100, gap: 0 });
        expect(result.comparedTo).toBe(ago(20).toISOString());
        expect(result.settleSeconds).toBe(300);
      });

      it('is unknown with only unsettled history, not zero', async () => {
        await db
          .insertInto('metric_samples')
          .values(sample({ ts: ago(1), value: 4000 }))
          .execute();
        expect(await gap()).toMatchObject({
          comparedFrom: null,
          comparedTo: null,
          prompt: { vllm: null, gap: null },
        });
      });

      it('calls a gap of about two requests normal, and still reports it', async () => {
        await db
          .insertInto('requests')
          .values(request({ requested_at: inFirstInterval(ago(20)) }))
          .execute();
        await db
          .insertInto('metric_samples')
          .values(sample({ ts: ago(20), value: 300 }))
          .execute();
        expect((await gap()).prompt).toMatchObject({
          gap: 200,
          normalSwing: 200,
          withinNormalSwing: true,
        });
      });

      it('does not hide a gap beyond the normal swing', async () => {
        await db
          .insertInto('requests')
          .values(request({ requested_at: inFirstInterval(ago(20)) }))
          .execute();
        await db
          .insertInto('metric_samples')
          .values(sample({ ts: ago(20), value: 5000 }))
          .execute();
        expect((await gap()).prompt).toMatchObject({
          gap: 4900,
          normalSwing: 200,
          withinNormalSwing: false,
        });
      });

      it('reports time the counters have no samples for', async () => {
        await db
          .insertInto('metric_samples')
          .values([sample({ ts: ago(40) }), sample({ ts: ago(20) })])
          .execute();
        const result = await gap();
        // 20 minutes between the samples, less the 15 seconds the later one covers.
        expect(result.uncoveredSeconds).toBe(1200 - 15);
      });

      it('reports no hole when samples are contiguous', async () => {
        await db
          .insertInto('metric_samples')
          .values([sample({ ts: new Date(ago(20).getTime() - 15_000) }), sample({ ts: ago(20) })])
          .execute();
        expect((await gap()).uncoveredSeconds).toBe(0);
      });

      it('counts requests missing tokens, ignoring failures and the model list', async () => {
        await db
          .insertInto('requests')
          .values([
            request({ prompt_tokens: null, completion_tokens: null, finish_reason: 'aborted' }),
            request({ status: 500, prompt_tokens: null, completion_tokens: null }),
            request({ endpoint: '/v1/models', prompt_tokens: null, completion_tokens: null }),
          ])
          .execute();
        expect((await gap()).proxyRequestsMissingTokens).toBe(1);
      });

      it('shows vLLM sources beside the figures, and only those', async () => {
        expect((await gap()).sources).toEqual([DOWN]);
      });
    });
  });

  describe('settings', () => {
    it('flags a vanished target and shows a new served ID as unmapped', async () => {
      await db
        .insertInto('price_list_entries')
        .values({ provider_model: 'still-here', input_per_token: '1', output_per_token: '1' })
        .execute();
      await db
        .insertInto('requests')
        .values(request({ model: 'served-new' }))
        .execute();
      const put = (localModel: string, providerModel: string) =>
        send('PUT', '/api/settings/mappings', { localModel, comparisonGroup: 'g', providerModel });
      expect((await put('old', 'still-here')).statusCode).toBe(204);
      expect((await put('other', 'renamed')).statusCode).toBe(204);

      const result = await get<MappingSettings>('/api/settings/mappings');
      expect(result.mappings).toEqual([
        {
          localModel: 'old',
          comparisonGroup: 'g',
          providerModel: 'still-here',
          listed: true,
          hasOverride: false,
        },
        {
          localModel: 'other',
          comparisonGroup: 'g',
          providerModel: 'renamed',
          listed: false,
          hasOverride: false,
        },
      ]);
      expect(result.models).toContainEqual({ model: 'served-new', mapped: false, backends: [] });
    });

    it('deletes a mapping, and answers 404 for one that is not there', async () => {
      const key = { localModel: 'l/with/slash', comparisonGroup: 'g' };
      await send('PUT', '/api/settings/mappings', { ...key, providerModel: 'p' });
      expect((await send('DELETE', '/api/settings/mappings', key)).statusCode).toBe(204);
      expect((await send('DELETE', '/api/settings/mappings', key)).statusCode).toBe(404);
    });

    it.each([
      ['a negative rate', { input: '-1', output: null, cachedInput: null }],
      ['an exponent', { input: '1e-6', output: null, cachedInput: null }],
      ['no rates at all', { input: null, output: null, cachedInput: null }],
    ])('rejects an override with %s', async (_name, rates) => {
      const response = await send('PUT', '/api/settings/overrides', {
        providerModel: 'p',
        ...rates,
      });
      expect(response.statusCode).toBe(400);
    });

    it('stores an override exactly', async () => {
      const override = {
        providerModel: 'p',
        input: '0.000000123456789012345',
        output: null,
        cachedInput: null,
      };
      expect((await send('PUT', '/api/settings/overrides', override)).statusCode).toBe(204);
      expect(await get<OverrideList>('/api/settings/overrides')).toEqual({ overrides: [override] });
      expect(
        (await send('DELETE', '/api/settings/overrides', { providerModel: 'p' })).statusCode,
      ).toBe(204);
    });

    const inputs: LocalCostInputs = {
      currency: 'AUD',
      usdPerLocal: '0.65',
      electricityPricePerKwh: '0.30',
      overheadFactor: '1.2',
      hardwareCost: '36500',
      hardwareLifetimeDays: '1825',
    };

    it('saves and returns local cost inputs', async () => {
      expect((await send('PUT', '/api/settings/local-costs', inputs)).statusCode).toBe(204);
      expect(await get<LocalCostInputs>('/api/settings/local-costs')).toEqual(inputs);
    });

    it.each([
      ['overhead below one', { overheadFactor: '0.9' }, 'overhead'],
      ['a zero exchange rate', { usdPerLocal: '0' }, 'exchange rate'],
      ['a zero lifetime', { hardwareLifetimeDays: '0' }, 'lifetime'],
    ])('rejects %s with a useful message', async (_name, change, message) => {
      const response = await send('PUT', '/api/settings/local-costs', { ...inputs, ...change });
      expect(response.statusCode).toBe(400);
      expect(response.json<{ error: string }>().error).toContain(message);
    });

    it('rejects a malformed currency', async () => {
      const response = await send('PUT', '/api/settings/local-costs', {
        ...inputs,
        currency: 'aud',
      });
      expect(response.statusCode).toBe(400);
    });

    it('searches the price list', async () => {
      await db
        .insertInto('price_list_entries')
        .values({
          provider_model: 'gpt-x',
          provider: 'openai',
          input_per_token: '0.1',
          output_per_token: '0.2',
        })
        .execute();
      const result = await get<PriceSearchResult>('/api/settings/price-list?q=gpt');
      expect(result.entries[0]).toMatchObject({ providerModel: 'gpt-x', provider: 'openai' });
      expect(result).toMatchObject({ suggested: false, hidden: 0 });
      expect(await get<PriceSearchResult>('/api/settings/price-list')).toEqual({
        entries: [],
        suggested: true,
        hidden: 0,
      });
      await get(`/api/settings/price-list?q=${'x'.repeat(300)}`, 400);
    });

    it('reports a failed manual sync in the status, not as a server error', async () => {
      const before = synced;
      const response = await send('POST', '/api/settings/price-list/sync');
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json<PriceListStatus>().lastError).toBe('http_503');
      expect(synced).toBe(before + 1);
    });

    it('answers 503 for a manual sync with no collectors', async () => {
      const response = await bare.inject({
        method: 'POST',
        url: '/api/settings/price-list/sync',
        headers: { cookie: await login(bare) },
      });
      expect(response.statusCode).toBe(503);
    });
  });
});
