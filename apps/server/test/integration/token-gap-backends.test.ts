import { randomBytes } from 'node:crypto';
import type { SourceStatus } from '@vllm-dashboard/shared';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { VLLM_CATALOG } from '../../src/collect/catalog.js';
import { fetchText } from '../../src/collect/fetch-text.js';
import { createScraper, type Scraper } from '../../src/collect/scraper.js';
import { createDb, type Database } from '../../src/db/index.js';
import { migrateToLatest } from '../../src/db/migrate.js';
import { buildProxyServer } from '../../src/proxy/index.js';
import { insertInto, RequestRecorder } from '../../src/proxy/recorder.js';
import { listLocalModels } from '../../src/settings/store.js';
import { getTokenGap } from '../../src/settings/token-gap.js';
import { createStubVllm, type StubVllm } from '../stub-vllm.js';

const KEY = 'gap-key';
const COMPLETION_TOKENS = 3;
const quiet = { info: () => {}, warn: () => {} };

// The real proxy, recorder and scrapers, with stubs as the two backends.
describe('token gap across two backends', () => {
  let db: Kysely<Database>;
  let databaseName: string;
  let main: StubVllm;
  let coder: StubVllm;
  let mainUrl: string;
  let coderUrl: string;
  let proxy: FastifyInstance;
  let proxyUrl: string;
  let recorder: RequestRecorder;
  let scrapers: Scraper[];
  let requestsSent = 0;
  const from = new Date(Date.now() - 60_000);

  const admin = () => new pg.Client({ connectionString: inject('databaseUrl') });
  const startCoder = (port: number) => {
    coder = createStubVllm({
      apiKeys: [KEY],
      chunkDelayMs: 0,
      completionTokens: COMPLETION_TOKENS,
      model: 'coder-30b',
      aliases: ['qwen3-coder', 'nl-sql'],
    });
    return coder.app.listen({ host: '127.0.0.1', port });
  };

  async function chat(model: string, status = 200): Promise<void> {
    const response = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello there' }] }),
    });
    await response.arrayBuffer();
    expect(response.status).toBe(status);
    requestsSent += 1;
    await expect
      .poll(
        async () => {
          const { count } = await db
            .selectFrom('requests')
            .select((eb) => eb.fn.countAll<string>().as('count'))
            .executeTakeFirstOrThrow();
          return Number(count);
        },
        { timeout: 5000, interval: 20 },
      )
      .toBe(requestsSent);
  }

  const scrapeAll = () => Promise.all(scrapers.map((scraper) => scraper.scrape()));
  const sources = (): SourceStatus[] => scrapers.map((scraper) => scraper.status());
  const gap = () => getTokenGap(db, { from, to: new Date(), sources: sources(), settleSeconds: 0 });

  beforeAll(async () => {
    databaseName = `gap_${randomBytes(6).toString('hex')}`;
    const client = admin();
    await client.connect();
    await client.query(`CREATE DATABASE ${databaseName}`);
    await client.end();
    const url = new URL(inject('databaseUrl'));
    url.pathname = `/${databaseName}`;
    db = createDb(url.href, () => {});
    await migrateToLatest(db as Kysely<unknown>);

    main = createStubVllm({
      apiKeys: [KEY],
      chunkDelayMs: 0,
      completionTokens: COMPLETION_TOKENS,
      model: 'main',
    });
    mainUrl = await main.app.listen({ host: '127.0.0.1', port: 0 });
    coderUrl = await startCoder(0);
    recorder = new RequestRecorder({ insert: insertInto(db), log: quiet, flushIntervalMs: 5 });
    proxy = buildProxyServer({
      vllmBaseUrl: mainUrl,
      modelRoutes: new Map([
        ['coder-30b', coderUrl],
        ['qwen3-coder', coderUrl],
        ['nl-sql', coderUrl],
      ]),
      keyHmacSecret: 'r'.repeat(32),
      recorder,
    });
    proxyUrl = await proxy.listen({ host: '127.0.0.1', port: 0 });
    scrapers = [mainUrl, coderUrl].map((target) =>
      createScraper({
        db,
        logger: quiet,
        fetchText,
        catalog: VLLM_CATALOG,
        url: target,
        intervalMs: 15_000,
      }),
    );
  });

  afterAll(async () => {
    await Promise.allSettled([proxy.close(), main.app.close(), coder.app.close()]);
    await recorder.stop();
    await db.destroy();
    const client = admin();
    await client.connect();
    await client.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await client.end();
  });

  // These run in order, because each phase carries the counter state of the one before.
  it('is unknown before any increase, with both backends up', async () => {
    await scrapeAll();
    expect(sources().map((source) => source.state)).toEqual(['ok', 'ok']);
    expect(await gap()).toMatchObject({
      comparedFrom: null,
      prompt: { vllm: null, gap: null },
      completion: { vllm: null, gap: null },
    });
  });

  it('reconciles to zero, summing both backends and every alias', async () => {
    await chat('main');
    await chat('coder-30b');
    await chat('qwen3-coder');
    await scrapeAll();
    const result = await gap();
    expect(result.completion).toMatchObject({
      proxy: 3 * COMPLETION_TOKENS,
      vllm: 3 * COMPLETION_TOKENS,
      gap: 0,
    });
    expect(result.prompt.gap).toBe(0);
    expect(result.prompt.vllm).toBeGreaterThan(0);
  });

  it('marks only the down backend, and goes negative by what was never scraped', async () => {
    // Served and counted by the proxy, but the backend dies before the next scrape.
    await chat('nl-sql');
    const { prompt_tokens: lostPrompt } = await db
      .selectFrom('requests')
      .select('prompt_tokens')
      .where('model', '=', 'nl-sql')
      .executeTakeFirstOrThrow();
    await coder.app.close();

    // Clients of the dead backend get a 502, which used no tokens and is not "missing".
    await chat('nl-sql', 502);
    await chat('main');
    await scrapeAll();

    const [mainStatus, coderStatus] = sources();
    expect(mainStatus).toMatchObject({ state: 'ok', reason: null });
    expect(coderStatus).toMatchObject({ state: 'unavailable', reason: 'unreachable' });

    const result = await gap();
    expect(result.completion.gap).toBe(-COMPLETION_TOKENS);
    expect(result.prompt.gap).toBe(-lostPrompt!);
    expect(result.proxyRequestsMissingTokens).toBe(0);
    expect(result.sources.map((source) => source.state)).toEqual(['ok', 'unavailable']);
  });

  it('keeps counting from zero when the backend returns with reset counters', async () => {
    const lost = (await gap()).completion.gap;
    await startCoder(Number(new URL(coderUrl).port));
    await chat('coder-30b');
    await scrapeAll();
    expect(sources().map((source) => source.state)).toEqual(['ok', 'ok']);
    // The new request reconciles. Only what died with the old process stays as a gap.
    expect((await gap()).completion.gap).toBe(lost);
  });

  it('shows each alias as its own unmapped id, beside its backend', async () => {
    const coderHost = new URL(coderUrl).host;
    const mainHost = new URL(mainUrl).host;
    expect(await listLocalModels(db)).toEqual([
      { model: 'coder-30b', mapped: false, backends: [coderHost] },
      { model: 'main', mapped: false, backends: [mainHost] },
      { model: 'nl-sql', mapped: false, backends: [coderHost] },
      { model: 'qwen3-coder', mapped: false, backends: [coderHost] },
    ]);
  });
});
