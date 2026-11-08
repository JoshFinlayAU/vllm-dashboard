import { readFile } from 'node:fs/promises';
import type { Kysely } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { DCGM_CATALOG, VLLM_CATALOG } from '../src/collect/catalog.js';
import type { FetchText } from '../src/collect/fetch-text.js';
import { startCollectors } from '../src/collect/index.js';
import { createScraper } from '../src/collect/scraper.js';
import { createDb, type Database } from '../src/db/index.js';

const logs: string[] = [];
const logger = {
  info: (message: string) => void logs.push(message),
  warn: (message: string) => void logs.push(message),
};

// Nothing listens here, so every query fails the way a database outage does.
function deadDb(): Kysely<Database> {
  return createDb('postgres://user:secret@127.0.0.1:1/none', () => {});
}

const fixture = () =>
  readFile(new URL('./fixtures/dcgm-exporter-4.9.0.metrics', import.meta.url), 'utf8');

describe('createScraper', () => {
  let db: Kysely<Database>;

  afterEach(async () => {
    logs.length = 0;
    await db.destroy();
  });

  it('reports an absent exporter as unavailable, and logs it once', async () => {
    db = deadDb();
    const fetchText: FetchText = async () => ({ ok: false, reason: 'unreachable' });
    const scraper = createScraper({
      db,
      logger,
      fetchText,
      catalog: DCGM_CATALOG,
      url: 'http://exporter:9400',
      intervalMs: 15_000,
    });
    expect(scraper.status().state).toBe('pending');
    await scraper.scrape();
    await scraper.scrape();
    expect(scraper.status()).toMatchObject({ state: 'unavailable', reason: 'unreachable' });
    expect(scraper.status().lastSuccessAt).toBeNull();
    expect(logs).toEqual(['dcgm metrics from exporter:9400: unavailable (unreachable)']);
  });

  it('never puts URL credentials in the target', async () => {
    db = deadDb();
    const scraper = createScraper({
      db,
      logger,
      fetchText: async () => ({ ok: false, reason: 'timeout' }),
      catalog: VLLM_CATALOG,
      url: 'http://user:hunter2@vllm:8000',
      intervalMs: 15_000,
    });
    await scraper.scrape();
    expect(scraper.status().target).toBe('vllm:8000');
    expect(logs.join('\n')).not.toContain('hunter2');
  });

  it('scrapes /metrics at the host root, whatever path the base URL has', async () => {
    db = deadDb();
    const urls: string[] = [];
    const fetchText: FetchText = async (url) => {
      urls.push(url);
      return { ok: true, text: '' };
    };
    const scraper = createScraper({
      db,
      logger,
      fetchText,
      catalog: VLLM_CATALOG,
      url: 'http://vllm:8000/v1',
      intervalMs: 15_000,
    });
    await scraper.scrape();
    expect(urls).toEqual(['http://vllm:8000/metrics']);
  });

  it('lists metrics missing from a good scrape, as not an error', async () => {
    db = deadDb();
    const fetchText: FetchText = async () => ({ ok: true, text: 'unrelated_metric 1\n' });
    const scraper = createScraper({
      db,
      logger,
      fetchText,
      catalog: DCGM_CATALOG,
      url: 'http://exporter:9400',
      intervalMs: 15_000,
    });
    await scraper.scrape();
    const status = scraper.status();
    expect(status.state).toBe('ok');
    expect(status.missingMetrics).toContain('DCGM_FI_DEV_BOARD_POWER_WATTS');
  });

  it('drops samples with a count when the database is down, and keeps going', async () => {
    db = deadDb();
    const text = await fixture();
    const fetchText: FetchText = async () => ({ ok: true, text });
    const scraper = createScraper({
      db,
      logger,
      fetchText,
      catalog: DCGM_CATALOG,
      url: 'http://exporter:9400',
      intervalMs: 15_000,
    });
    await scraper.scrape();
    const dropped = scraper.status().samplesDropped;
    expect(dropped).toBeGreaterThan(0);
    await scraper.scrape();
    expect(scraper.status().samplesDropped).toBeGreaterThan(dropped);
    expect(scraper.status().state).toBe('ok');
    expect(logs.join('\n')).not.toContain('secret');
  });
});

describe('startCollectors', () => {
  it('reports each vLLM target on its own, and scrapes a repeated URL once', async () => {
    const db = deadDb();
    const fetchText: FetchText = async (url) =>
      url.includes('down') ? { ok: false, reason: 'timeout' } : { ok: true, text: '' };
    const collectors = startCollectors({
      db,
      logger,
      fetchText,
      vllmTargets: ['http://up:8000', 'http://down:8000', 'http://up:8000'],
      dcgmExporterUrl: 'http://exporter:9400',
      scrapeIntervalMs: 5,
    });
    const stateOf = (target: string) =>
      collectors.sources().find((source) => source.target === target)?.state;
    await expect.poll(() => stateOf('down:8000')).toBe('unavailable');
    await expect.poll(() => stateOf('up:8000')).toBe('ok');
    expect(collectors.sources().map((source) => source.target)).toEqual([
      'up:8000',
      'down:8000',
      'exporter:9400',
    ]);
    await collectors.stop();
    await db.destroy();
    logs.length = 0;
  });

  it('keeps running through a dead database and dead sources, and stops cleanly', async () => {
    const db = deadDb();
    let scrapes = 0;
    const fetchText: FetchText = async () => {
      scrapes += 1;
      return { ok: false, reason: 'unreachable' };
    };
    const collectors = startCollectors({
      db,
      logger,
      fetchText,
      vllmTargets: ['http://vllm:8000'],
      dcgmExporterUrl: 'http://exporter:9400',
      scrapeIntervalMs: 5,
    });
    await expect.poll(() => scrapes, { timeout: 10_000 }).toBeGreaterThan(4);
    expect(collectors.sources().map((source) => source.state)).toEqual([
      'unavailable',
      'unavailable',
    ]);
    await collectors.stop();
    const settled = scrapes;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(scrapes).toBe(settled);
    await db.destroy();
    logs.length = 0;
  }, 20_000);
});
