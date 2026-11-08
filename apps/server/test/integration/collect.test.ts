import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { fastify } from 'fastify';
import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { DCGM_CATALOG, POWER_METRIC, VLLM_CATALOG } from '../../src/collect/catalog.js';
import { fetchText } from '../../src/collect/fetch-text.js';
import {
  getCounterIncrease,
  getLatestMetrics,
  getMetricSeries,
  getPowerHistory,
  getPriceListStatus,
  getVanishedTargets,
  rollUpAndExpire,
  searchPriceList,
  syncPriceList,
} from '../../src/collect/index.js';
import { createScraper } from '../../src/collect/scraper.js';
import { createDb, type Database } from '../../src/db/index.js';
import { migrateToLatest } from '../../src/db/migrate.js';
import {
  getCollectionStart,
  getCostComparison,
  getUsageByModel,
} from '../../src/settings/comparison.js';
import {
  deleteMapping,
  deleteRateOverride,
  getLocalCostInputs,
  listLocalModels,
  listMappings,
  listRateOverrides,
  saveLocalCostInputs,
  saveMapping,
  saveRateOverride,
} from '../../src/settings/store.js';
import { createStubVllm, type StubVllm } from '../stub-vllm.js';

const logger = { info: () => {}, warn: () => {} };
const KEY = 'collect-key';
const T0 = new Date('2026-06-01T00:00:00Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
const targetOf = (url: string) => new URL(url).host;

describe('collectors against real Postgres', () => {
  let db: Kysely<Database>;
  let stub: StubVllm;
  let stubUrl: string;
  let exporter: FastifyInstance;
  let exporterUrl: string;
  let exporterBody: string;

  beforeAll(async () => {
    db = createDb(inject('databaseUrl'), () => {});
    await migrateToLatest(db as Kysely<unknown>);
    stub = createStubVllm({ apiKeys: [KEY], chunkDelayMs: 0 });
    stubUrl = await stub.app.listen({ host: '127.0.0.1', port: 0 });
    exporterBody = await readFile(
      new URL('../fixtures/dcgm-exporter-4.9.0.metrics', import.meta.url),
      'utf8',
    );
    exporter = fastify();
    exporter.get('/metrics', async (_request, reply) =>
      reply.type('text/plain').send(exporterBody),
    );
    exporterUrl = await exporter.listen({ host: '127.0.0.1', port: 0 });
  });

  afterAll(async () => {
    await Promise.all([stub.app.close(), exporter.close()]);
    await db.destroy();
  });

  beforeEach(async () => {
    await sql`
      TRUNCATE metric_samples, counter_baselines, price_list_entries, price_list_sync, model_mappings,
        rate_overrides, local_cost_inputs
    `.execute(db);
  });

  function scraperFor(catalog: typeof VLLM_CATALOG, url: string, clock: { now: Date }) {
    return createScraper({
      db,
      logger,
      fetchText,
      catalog,
      url,
      intervalMs: 15_000,
      now: () => clock.now,
    });
  }

  async function chat(): Promise<void> {
    const response = await stub.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${KEY}` },
      payload: { messages: [{ role: 'user', content: 'hello there' }] },
    });
    expect(response.statusCode).toBe(200);
  }

  const generationDelta = (from: Date, to: Date) =>
    getCounterIncrease(db, { metric: 'vllm:generation_tokens_total', from, to });

  describe('scraping', () => {
    it('stores counter increases across a vLLM restart and a model rename', async () => {
      const clock = { now: at(0) };
      const scraper = scraperFor(VLLM_CATALOG, stubUrl, clock);

      await chat();
      await scraper.scrape(); // Baseline, so tokens generated so far are not an increase.
      expect(await generationDelta(at(0), at(1))).toEqual({ status: 'unavailable' });

      await chat();
      clock.now = at(15);
      await scraper.scrape();
      const first = await generationDelta(at(15), at(16));
      expect(first).toMatchObject({ status: 'available' });
      if (first.status !== 'available') throw new Error('unreachable');
      expect(first.series).toEqual([
        {
          target: targetOf(stubUrl),
          labels: { engine: '0', model_name: 'stub-model' },
          increase: 10,
        },
      ]);

      stub.restart({ model: 'renamed-model' });
      const response = await stub.app.inject({
        method: 'POST',
        url: '/v1/chat/completions',
        headers: { authorization: `Bearer ${KEY}` },
        payload: { messages: [{ role: 'user', content: 'hi' }] },
      });
      expect(response.statusCode).toBe(200);
      clock.now = at(30);
      await scraper.scrape();
      const after = await generationDelta(at(30), at(31));
      if (after.status !== 'available') throw new Error('unreachable');
      expect(after.series).toEqual([
        {
          target: targetOf(stubUrl),
          labels: { engine: '0', model_name: 'renamed-model' },
          increase: 10,
        },
      ]);
      stub.restart({ model: 'stub-model' });
    });

    it('keeps two targets serving one model apart, and sums them', async () => {
      const second = createStubVllm({ apiKeys: [KEY], chunkDelayMs: 0 });
      const secondUrl = await second.app.listen({ host: '127.0.0.1', port: 0 });
      const send = async (target: StubVllm, count: number) => {
        for (let sent = 0; sent < count; sent += 1) {
          await target.app.inject({
            method: 'POST',
            url: '/v1/chat/completions',
            headers: { authorization: `Bearer ${KEY}` },
            payload: { messages: [{ role: 'user', content: 'hi' }] },
          });
        }
      };
      const clock = { now: at(0) };
      const first = scraperFor(VLLM_CATALOG, stubUrl, clock);
      const other = scraperFor(VLLM_CATALOG, secondUrl, clock);
      await Promise.all([first.scrape(), other.scrape()]);

      await send(stub, 1);
      await send(second, 2);
      clock.now = at(15);
      await Promise.all([first.scrape(), other.scrape()]);
      const both = await generationDelta(at(15), at(16));
      if (both.status !== 'available') throw new Error('unreachable');
      expect(both.total).toBe(30);
      expect(new Map(both.series.map((row) => [row.target, row.increase]))).toEqual(
        new Map([
          [targetOf(stubUrl), 10],
          [targetOf(secondUrl), 20],
        ]),
      );

      // A restart of one backend resets only that backend's baseline.
      second.restart();
      await send(second, 1);
      await send(stub, 1);
      clock.now = at(30);
      await Promise.all([first.scrape(), other.scrape()]);
      const afterRestart = await generationDelta(at(30), at(31));
      if (afterRestart.status !== 'available') throw new Error('unreachable');
      expect(afterRestart.total).toBe(20);

      // One target going down leaves the other collecting, and only it is marked.
      await second.app.close();
      await send(stub, 1);
      clock.now = at(45);
      await Promise.all([first.scrape(), other.scrape()]);
      expect(first.status().state).toBe('ok');
      expect(other.status()).toMatchObject({ state: 'unavailable', reason: 'unreachable' });
      const partial = await generationDelta(at(45), at(46));
      if (partial.status !== 'available') throw new Error('unreachable');
      expect(partial.total).toBe(10);
    });

    describe('across an app restart', () => {
      const totalsSince = async (from: Date, to: Date) => {
        const result = await generationDelta(from, to);
        return result.status === 'available' ? result.total : null;
      };

      it('closes the hole, with the row covering the time it really took', async () => {
        const clock = { now: at(0) };
        await chat();
        await scraperFor(VLLM_CATALOG, stubUrl, clock).scrape();

        // The tokens from this request land while the app is down.
        await chat();
        clock.now = at(32);
        await scraperFor(VLLM_CATALOG, stubUrl, clock).scrape();

        expect(await totalsSince(at(32), at(33))).toBe(10);
        const row = await db
          .selectFrom('metric_samples')
          .select(['seconds', 'ts'])
          .where('metric', '=', 'vllm:generation_tokens_total')
          .executeTakeFirstOrThrow();
        expect(row.seconds).toBe(32);
      });

      it('counts only what is new when vLLM restarted during the gap too', async () => {
        const clock = { now: at(0) };
        await chat();
        await chat();
        await scraperFor(VLLM_CATALOG, stubUrl, clock).scrape();

        stub.restart();
        await chat();
        clock.now = at(32);
        await scraperFor(VLLM_CATALOG, stubUrl, clock).scrape();
        expect(await totalsSince(at(32), at(33))).toBe(10);
      });

      it('leaves a long gap unknown, with no sample and a usable new baseline', async () => {
        const clock = { now: at(0) };
        await chat();
        await scraperFor(VLLM_CATALOG, stubUrl, clock).scrape();

        await chat();
        clock.now = at(3600);
        const after = scraperFor(VLLM_CATALOG, stubUrl, clock);
        await after.scrape();
        expect(await totalsSince(at(0), at(3601))).toBeNull();

        await chat();
        clock.now = at(3615);
        await after.scrape();
        expect(await totalsSince(at(0), at(3616))).toBe(10);
      });

      it('saves baselines even when the first scrape has no increase to store', async () => {
        await scraperFor(VLLM_CATALOG, stubUrl, { now: at(0) }).scrape();
        const rows = await db.selectFrom('counter_baselines').selectAll().execute();
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((row) => row.source === 'vllm' && row.target === targetOf(stubUrl))).toBe(
          true,
        );
      });

      it('keeps each target to its own baselines', async () => {
        const other = createStubVllm({ apiKeys: [KEY], chunkDelayMs: 0 });
        const otherUrl = await other.app.listen({ host: '127.0.0.1', port: 0 });
        const clock = { now: at(0) };
        await chat();
        await scraperFor(VLLM_CATALOG, stubUrl, clock).scrape();
        // Never scraped before, so this is its own baseline whatever the other target has saved.
        clock.now = at(15);
        await scraperFor(VLLM_CATALOG, otherUrl, clock).scrape();
        expect(await totalsSince(at(15), at(16))).toBeNull();
        await other.app.close();
      });

      it('drops stale baselines in the rollup job', async () => {
        await scraperFor(VLLM_CATALOG, stubUrl, { now: at(0) }).scrape();
        await rollUpAndExpire(db, at(3600));
        expect(await db.selectFrom('counter_baselines').selectAll().execute()).toEqual([]);
      });
    });

    it('keeps only allowlisted labels on GPU series', async () => {
      const clock = { now: at(0) };
      await scraperFor(DCGM_CATALOG, exporterUrl, clock).scrape();
      const latest = await getLatestMetrics(db, [POWER_METRIC], {
        now: at(1),
        maxAgeSeconds: 60,
      });
      const power = latest[POWER_METRIC];
      if (power?.status !== 'available') throw new Error('unreachable');
      expect(power.series.map((series) => series.labels)).toEqual([
        {
          gpu: '0',
          UUID: 'GPU-00000000-0000-0000-0000-000000000000',
          modelName: 'NVIDIA RTX A6000',
        },
        {
          gpu: '1',
          UUID: 'GPU-11111111-1111-1111-1111-111111111111',
          modelName: 'NVIDIA RTX A6000',
        },
      ]);
    });

    it('integrates power by elapsed time, and does not bridge a long gap', async () => {
      const clock = { now: at(0) };
      const scraper = scraperFor(DCGM_CATALOG, exporterUrl, clock);
      await scraper.scrape();
      clock.now = at(15);
      await scraper.scrape();
      clock.now = at(45); // One missed scrape is bridged.
      await scraper.scrape();
      clock.now = at(3600); // An hour is not. This sample covers one interval, nothing more.
      await scraper.scrape();
      const power = await getPowerHistory(db, at(0), at(3601));
      expect(power).toEqual([
        {
          gpu: 'GPU-00000000-0000-0000-0000-000000000000',
          wattSeconds: 212.5 * 75,
          seconds: 75,
        },
        {
          gpu: 'GPU-11111111-1111-1111-1111-111111111111',
          wattSeconds: 87.25 * 75,
          seconds: 75,
        },
      ]);
    });

    it('marks a dead exporter unavailable and treats a stale gauge as unavailable', async () => {
      const clock = { now: at(0) };
      await scraperFor(DCGM_CATALOG, exporterUrl, clock).scrape();
      const dead = scraperFor(DCGM_CATALOG, 'http://127.0.0.1:1', clock);
      await dead.scrape();
      expect(dead.status()).toMatchObject({ state: 'unavailable', reason: 'unreachable' });

      const stale = await getLatestMetrics(db, [POWER_METRIC, 'never_seen'], {
        now: at(3600),
        maxAgeSeconds: 60,
      });
      expect(stale).toEqual({
        [POWER_METRIC]: { status: 'unavailable' },
        never_seen: { status: 'unavailable' },
      });
    });

    it('marks metrics a version does not expose as missing', async () => {
      const older = createStubVllm({ omitMetrics: ['vllm:kv_cache_usage_perc'] });
      const url = await older.app.listen({ host: '127.0.0.1', port: 0 });
      const scraper = scraperFor(VLLM_CATALOG, url, { now: at(0) });
      await scraper.scrape();
      expect(scraper.status()).toMatchObject({
        state: 'ok',
        missingMetrics: ['vllm:kv_cache_usage_perc'],
      });
      await older.app.close();
    });
  });

  describe('rollups', () => {
    const insertPower = async (ts: Date, value: number, seconds: number) =>
      db
        .insertInto('metric_samples')
        .values({
          ts,
          resolution_seconds: 0,
          source: 'dcgm',
          target: 'exporter:9400',
          metric: POWER_METRIC,
          labels: JSON.stringify({ gpu: '0', UUID: 'GPU-A' }),
          kind: 'gauge',
          value,
          min_value: value,
          max_value: value,
          seconds,
        })
        .execute();

    const insertCounter = async (ts: Date, value: number) =>
      db
        .insertInto('metric_samples')
        .values({
          ts,
          resolution_seconds: 0,
          source: 'vllm',
          target: 'vllm:8000',
          metric: 'vllm:generation_tokens_total',
          labels: JSON.stringify({ model_name: 'm' }),
          kind: 'counter',
          value,
          seconds: 15,
        })
        .execute();

    it('preserves energy and counter totals through every tier', async () => {
      await insertPower(at(0), 100, 15);
      await insertPower(at(15), 300, 45);
      await insertPower(at(300), 200, 30);
      await insertCounter(at(0), 7);
      await insertCounter(at(15), 5);
      const before = await getPowerHistory(db, at(0), at(3600));
      expect(before[0]?.wattSeconds).toBe(100 * 15 + 300 * 45 + 200 * 30);

      await rollUpAndExpire(db, new Date(T0.getTime() + 4 * 86_400_000));
      const fiveMinute = await db
        .selectFrom('metric_samples')
        .select(['resolution_seconds', 'ts', 'value', 'min_value', 'max_value', 'seconds'])
        .where('metric', '=', POWER_METRIC)
        .orderBy('ts')
        .execute();
      expect(fiveMinute).toEqual([
        {
          resolution_seconds: 300,
          ts: at(0),
          value: (100 * 15 + 300 * 45) / 60,
          min_value: 100,
          max_value: 300,
          seconds: 60,
        },
        {
          resolution_seconds: 300,
          ts: at(300),
          value: 200,
          min_value: 200,
          max_value: 200,
          seconds: 30,
        },
      ]);
      expect((await getPowerHistory(db, at(0), at(3600)))[0]?.wattSeconds).toBe(
        before[0]?.wattSeconds,
      );

      await rollUpAndExpire(db, new Date(T0.getTime() + 91 * 86_400_000));
      const hourly = await db
        .selectFrom('metric_samples')
        .select(['resolution_seconds', 'seconds'])
        .where('metric', '=', POWER_METRIC)
        .execute();
      expect(hourly).toEqual([{ resolution_seconds: 3600, seconds: 90 }]);
      expect((await getPowerHistory(db, at(0), at(3600)))[0]?.wattSeconds).toBe(
        before[0]?.wattSeconds,
      );
      const counter = await generationDelta(at(0), at(3600));
      if (counter.status !== 'available') throw new Error('unreachable');
      expect(counter.series[0]?.increase).toBe(12);
    });

    it('leaves recent samples raw and rolls only complete buckets', async () => {
      const now = new Date(T0.getTime() + 3 * 86_400_000 + 450_000);
      await insertPower(at(299), 100, 15); // Bucket complete, past retention: rolled.
      await insertPower(at(400), 100, 15); // Past retention, but its bucket is still partly raw.
      await rollUpAndExpire(db, now);
      const rows = await db
        .selectFrom('metric_samples')
        .select(['resolution_seconds', 'ts'])
        .where('metric', '=', POWER_METRIC)
        .orderBy('ts')
        .execute();
      expect(rows).toEqual([
        { resolution_seconds: 300, ts: at(0) },
        { resolution_seconds: 0, ts: at(400) },
      ]);
    });

    it('deletes past the last retention limit', async () => {
      await insertPower(at(0), 100, 15);
      await rollUpAndExpire(db, new Date(T0.getTime() + 4 * 86_400_000));
      await rollUpAndExpire(db, new Date(T0.getTime() + 91 * 86_400_000));
      await rollUpAndExpire(db, new Date(T0.getTime() + 731 * 86_400_000));
      expect(await db.selectFrom('metric_samples').selectAll().execute()).toEqual([]);
    });

    it('serves one series across tiers, as a weighted average', async () => {
      await insertPower(at(0), 100, 15);
      await insertPower(at(15), 300, 45);
      const series = await getMetricSeries(db, {
        metric: POWER_METRIC,
        from: at(0),
        to: at(60),
        stepSeconds: 60,
      });
      expect(series).toMatchObject({ status: 'available', kind: 'gauge' });
      if (series.status !== 'available') throw new Error('unreachable');
      expect(series.series[0]?.points).toEqual([
        { at: at(0).toISOString(), value: 250, min: 100, max: 300 },
      ]);
      expect(
        await getMetricSeries(db, { metric: 'nope', from: at(0), to: at(60), stepSeconds: 60 }),
      ).toEqual({ status: 'unavailable' });
    });
  });

  describe('price list sync', () => {
    const entries = (count: number, input = 1e-6): Record<string, unknown> =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `model-${index}`,
          {
            input_cost_per_token: input,
            output_cost_per_token: 2e-6,
            litellm_provider: 'acme',
            mode: 'chat',
          },
        ]),
      );
    const serving = (body: string) => async () => ({ ok: true as const, text: body });
    const sync = (fetcher: Parameters<typeof syncPriceList>[0]['fetchText'], time = at(0)) =>
      syncPriceList({ db, logger, fetchText: fetcher, now: () => time });

    it('stores a valid list and records the sync', async () => {
      const result = await sync(serving(JSON.stringify(entries(600))));
      expect(result).toMatchObject({ ok: true, entries: 600, rejected: 0 });
      expect(await getPriceListStatus(db)).toEqual({
        lastAttemptAt: at(0).toISOString(),
        lastSuccessAt: at(0).toISOString(),
        lastError: null,
        entryCount: 600,
        rejectedCount: 0,
      });
      const { entries: found } = await searchPriceList(db, 'model-59');
      expect(found.map((entry) => entry.providerModel)).toContain('model-599');
      expect(found[0]).toMatchObject({ provider: 'acme', input: '0.000001' });
    });

    it.each([
      ['a fetch failure', async () => ({ ok: false as const, reason: 'http_503' }), 'http_503'],
      ['malformed JSON', async () => ({ ok: true as const, text: '{"a":' }), 'invalid_json'],
      [
        'a list far smaller than the current one',
        async () => ({ ok: true as const, text: JSON.stringify(entries(550)) }),
        'list_shrank',
      ],
    ])('keeps the last good copy after %s', async (_name, fetcher, reason) => {
      await sync(serving(JSON.stringify(entries(1200))));
      const result = await sync(fetcher, at(100));
      expect(result).toEqual({ ok: false, reason });
      const status = await getPriceListStatus(db);
      expect(status).toMatchObject({
        lastAttemptAt: at(100).toISOString(),
        lastSuccessAt: at(0).toISOString(),
        lastError: reason,
        entryCount: 1200,
      });
      const { count } = await db
        .selectFrom('price_list_entries')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .executeTakeFirstOrThrow();
      expect(count).toBe('1200');
    });

    it('records a failure even with no good copy yet', async () => {
      await sync(async () => ({ ok: false, reason: 'timeout' }));
      expect(await getPriceListStatus(db)).toMatchObject({
        lastSuccessAt: null,
        lastError: 'timeout',
        entryCount: 0,
      });
    });

    it('flags a mapping target that vanishes, without touching the mapping', async () => {
      await saveMapping(db, {
        localModel: 'local',
        comparisonGroup: 'acme',
        providerModel: 'model-999',
      });
      await sync(serving(JSON.stringify(entries(1000))));
      expect(await getVanishedTargets(db)).toEqual([]);

      const renamed = entries(1000);
      delete renamed['model-999'];
      const result = await sync(serving(JSON.stringify(renamed)));
      expect(result).toMatchObject({ ok: true, vanishedTargets: ['model-999'] });
      expect(await listMappings(db)).toHaveLength(1);
    });

    it('hides entries that cannot price a chat request, and counts them', async () => {
      const extra = {
        'zero-chat': { input_cost_per_token: 0, output_cost_per_token: 0, mode: 'chat' },
        'zero-out': { input_cost_per_token: 1e-6, output_cost_per_token: 0, mode: 'chat' },
        'embed-x': { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6, mode: 'embedding' },
        'good-x': { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, mode: 'chat' },
        'nomode-x': { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
      };
      await sync(serving(JSON.stringify({ ...entries(600), ...extra })));
      const result = await searchPriceList(db, '-x');
      expect(result.entries.map((entry) => entry.providerModel)).toEqual(['good-x', 'nomode-x']);
      expect(result.hidden).toBe(1);
      expect((await searchPriceList(db, 'zero')).hidden).toBe(2);
    });

    it('matches every word against the key or the provider', async () => {
      await sync(serving(JSON.stringify(entries(600))));
      const { entries: found } = await searchPriceList(db, 'acme model-12');
      expect(found.map((entry) => entry.providerModel)).toContain('model-123');
      expect((await searchPriceList(db, 'nobody model-12')).entries).toEqual([]);
    });

    it('suggests a short list of known keys with no search, skipping absent ones', async () => {
      const suggested = { input_cost_per_token: 2.5e-6, output_cost_per_token: 1e-5, mode: 'chat' };
      await sync(
        serving(
          JSON.stringify({
            ...entries(600),
            'gpt-4o': { ...suggested, litellm_provider: 'openai' },
            'claude-sonnet-4-5': { ...suggested, litellm_provider: 'anthropic' },
          }),
        ),
      );
      const result = await searchPriceList(db, '  ');
      expect(result.entries.map((entry) => entry.providerModel)).toEqual([
        'claude-sonnet-4-5',
        'gpt-4o',
      ]);
    });

    it('treats search text as literal, not as a pattern', async () => {
      await sync(serving(JSON.stringify(entries(600))));
      expect(await searchPriceList(db, '%')).toEqual({ entries: [], hidden: 0 });
    });
  });

  describe('settings store', () => {
    it('upserts and deletes mappings', async () => {
      const key = { localModel: 'l', comparisonGroup: 'g' };
      await saveMapping(db, { ...key, providerModel: 'a' });
      await saveMapping(db, { ...key, providerModel: 'b' });
      expect(await listMappings(db)).toEqual([{ ...key, providerModel: 'b' }]);
      expect(await deleteMapping(db, key)).toBe(true);
      expect(await deleteMapping(db, key)).toBe(false);
    });

    it('stores overrides exactly, with null meaning fall through', async () => {
      const override = {
        providerModel: 'p',
        input: '0.000000123456789012345678',
        output: null,
        cachedInput: null,
      };
      await saveRateOverride(db, override);
      expect(await listRateOverrides(db)).toEqual([override]);
      expect(await deleteRateOverride(db, 'p')).toBe(true);
    });

    it('rejects a negative override at the database', async () => {
      await expect(
        saveRateOverride(db, { providerModel: 'p', input: '-1', output: null, cachedInput: null }),
      ).rejects.toThrow();
    });

    it('returns defaults until local cost inputs are saved', async () => {
      expect(await getLocalCostInputs(db)).toMatchObject({
        currency: 'USD',
        electricityPricePerKwh: null,
        overheadFactor: '1',
      });
      const inputs = {
        currency: 'AUD',
        usdPerLocal: '0.65',
        electricityPricePerKwh: '0.30',
        overheadFactor: '1.2',
        hardwareCost: '36500',
        hardwareLifetimeDays: '1825',
      };
      await saveLocalCostInputs(db, inputs);
      await saveLocalCostInputs(db, inputs);
      expect(await getLocalCostInputs(db)).toEqual(inputs);
    });

    it('rejects an overhead factor below one and a malformed currency', async () => {
      const inputs = await getLocalCostInputs(db);
      await expect(saveLocalCostInputs(db, { ...inputs, overheadFactor: '0.5' })).rejects.toThrow();
      await expect(saveLocalCostInputs(db, { ...inputs, currency: 'aud' })).rejects.toThrow();
    });
  });

  describe('getCostComparison', () => {
    const FROM = new Date('2026-07-01T00:00:00Z');
    const TO = new Date('2026-07-01T01:00:00Z');
    const within = new Date('2026-07-01T00:30:00Z');

    const insertRequest = (overrides: Record<string, unknown>) =>
      db
        .insertInto('requests')
        .values({
          requested_at: within,
          key_hash: 'anonymous',
          endpoint: '/v1/chat/completions',
          model: 'cost-local',
          status: 200,
          stream: false,
          prompt_tokens: 1000,
          completion_tokens: 500,
          cached_tokens: null,
          ttft_ms: 5,
          duration_ms: 10,
          finish_reason: 'stop',
          ...overrides,
        })
        .execute();

    beforeEach(async () => {
      await db
        .deleteFrom('requests')
        .where('requested_at', '>=', FROM)
        .where('requested_at', '<', TO)
        .execute();
    });

    it('sums known tokens and counts the rest, ignoring failures and /v1/models', async () => {
      await insertRequest({});
      await insertRequest({ cached_tokens: 100, prompt_tokens: 200, completion_tokens: 100 });
      await insertRequest({
        prompt_tokens: null,
        completion_tokens: null,
        finish_reason: 'aborted',
      });
      await insertRequest({ status: 401, prompt_tokens: null, completion_tokens: null });
      await insertRequest({
        endpoint: '/v1/models',
        model: null,
        prompt_tokens: null,
        completion_tokens: null,
      });
      expect(await getUsageByModel(db, FROM, TO)).toEqual([
        {
          model: 'cost-local',
          requests: 3,
          requestsMissingTokens: 1,
          requestsCachedUnknown: 1,
          promptTokens: 1200,
          cachedTokens: 100,
          completionTokens: 600,
        },
      ]);
    });

    it('prices usage end to end, with local power and hardware', async () => {
      await insertRequest({});
      await saveMapping(db, {
        localModel: 'cost-local',
        comparisonGroup: 'acme',
        providerModel: 'model-1',
      });
      await saveRateOverride(db, {
        providerModel: 'model-1',
        input: '0.000002',
        output: '0.000004',
        cachedInput: null,
      });
      await saveLocalCostInputs(db, {
        currency: 'AUD',
        usdPerLocal: '0.5',
        electricityPricePerKwh: '0.30',
        overheadFactor: '1.5',
        hardwareCost: '2400',
        hardwareLifetimeDays: '100',
      });
      await db
        .insertInto('metric_samples')
        .values({
          ts: within,
          resolution_seconds: 0,
          source: 'dcgm',
          target: 'exporter:9400',
          metric: POWER_METRIC,
          labels: JSON.stringify({ gpu: '0', UUID: 'GPU-A' }),
          kind: 'gauge',
          value: 1000,
          min_value: 1000,
          max_value: 1000,
          seconds: 3600,
        })
        .execute();

      const result = await getCostComparison(db, { from: FROM, to: TO, now: TO });
      expect(result.estimate).toBe(true);
      expect(result.ratesBasis).toBe('current');
      expect(result.groups).toMatchObject([
        { comparisonGroup: 'acme', total: '0.004', pricedModels: 1 },
      ]);
      expect(result.local).toMatchObject({
        currency: 'AUD',
        // 1 kWh of GPU energy, 1.5 kWh with overhead, at 0.30, plus half an hour of 1 per hour:
        // collection began halfway through the period, so hardware accrues from there.
        total: '0.95',
        totalUsd: '0.475',
        excludedComponents: [],
      });
      expect(result.local.electricity).toMatchObject({
        gpuKwh: '1',
        totalKwh: '1.5',
        cost: '0.45',
      });
      expect(result.local.hardware).toMatchObject({ accruedFrom: within.toISOString() });
      expect(result.groups[0]).toMatchObject({
        localAllocatedUsd: '0.475',
        differenceUsd: '-0.471',
      });
      expect(result.excluded.requestsCachedUnknown).toBe(1);
    });

    it('stops a period at now, so hardware does not accrue in the future', async () => {
      await saveLocalCostInputs(db, {
        currency: 'USD',
        usdPerLocal: null,
        electricityPricePerKwh: null,
        overheadFactor: '1',
        hardwareCost: '2400',
        hardwareLifetimeDays: '100',
      });
      await insertRequest({ requested_at: FROM });
      const halfway = new Date('2026-07-01T00:30:00Z');
      const result = await getCostComparison(db, { from: FROM, to: TO, now: halfway });
      expect(result.period.seconds).toBe(1800);
      expect(result.local.total).toBe('0.5');
    });

    it('starts collection at the earliest power sample or request, of any kind', async () => {
      const power = (ts: Date, metric = POWER_METRIC) =>
        db
          .insertInto('metric_samples')
          .values({
            ts,
            resolution_seconds: 0,
            source: 'dcgm',
            target: 'exporter:9400',
            metric,
            labels: JSON.stringify({ gpu: '0' }),
            kind: 'gauge',
            value: 1,
            seconds: 15,
          })
          .execute();
      const before = new Date('2020-01-02T00:00:00Z');
      const earlier = new Date('2020-01-01T00:00:00Z');
      await power(before);
      await power(earlier, 'DCGM_FI_DEV_GPU_TEMP_CELSIUS'); // Not power, so it does not count.
      expect(await getCollectionStart(db)).toEqual(before);
      await insertRequest({ requested_at: earlier });
      expect(await getCollectionStart(db)).toEqual(earlier);
      await db.deleteFrom('requests').where('requested_at', '=', earlier).execute();
    });

    it('lists new model IDs as unmapped alongside old ones', async () => {
      await insertRequest({ model: 'old-id' });
      await saveMapping(db, { localModel: 'old-id', comparisonGroup: 'g', providerModel: 'p' });
      await db
        .insertInto('metric_samples')
        .values({
          ts: within,
          resolution_seconds: 0,
          source: 'vllm',
          target: 'vllm:8000',
          metric: 'vllm:num_requests_running',
          labels: JSON.stringify({ model_name: 'new-id' }),
          kind: 'gauge',
          value: 0,
          seconds: 15,
        })
        .execute();
      const models = await listLocalModels(db);
      expect(models).toContainEqual({ model: 'old-id', mapped: true, backends: [] });
      expect(models).toContainEqual({ model: 'new-id', mapped: false, backends: ['vllm:8000'] });
    });
  });
});
