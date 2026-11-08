import { HEALTH_PATH } from '@vllm-dashboard/shared';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { request } from 'undici';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { buildDashboardServer } from '../../src/api/index.js';
import { parseConfig } from '../../src/config.js';
import { createDb, type Database } from '../../src/db/index.js';
import { migrateToLatest } from '../../src/db/migrate.js';
import { buildProxyServer } from '../../src/proxy/index.js';
import { insertInto, RequestRecorder } from '../../src/proxy/recorder.js';
import { createStubVllm, type StubVllm } from '../stub-vllm.js';

const KEY = 'integration-key';

describe('stack against real Postgres and the stub', () => {
  let stub: StubVllm;
  let stubUrl: string;
  let db: Kysely<Database>;
  let recorder: RequestRecorder;
  let proxy: FastifyInstance;
  let dashboard: FastifyInstance;
  let proxyUrl: string;
  let dashboardUrl: string;

  beforeAll(async () => {
    stub = createStubVllm({ apiKeys: [KEY], chunkDelayMs: 0, completionTokens: 3 });
    stubUrl = await stub.app.listen({ host: '127.0.0.1', port: 0 });
    const config = parseConfig({
      VLLM_BASE_URL: stubUrl,
      DCGM_EXPORTER_URL: 'http://127.0.0.1:9400',
      DATABASE_URL: inject('databaseUrl'),
      PROXY_PORT: '8001',
      DASHBOARD_PORT: '8002',
      SESSION_SECRET: 'x'.repeat(32),
      ADMIN_USERNAME: 'admin',
      ADMIN_PASSWORD_HASH: '$argon2id$placeholder',
      KEY_HMAC_SECRET: 'y'.repeat(32),
    });
    db = createDb(config.databaseUrl, () => {});
    await migrateToLatest(db as Kysely<unknown>);
    recorder = new RequestRecorder({
      insert: insertInto(db),
      log: { info: () => {}, warn: () => {} },
      flushIntervalMs: 20,
    });
    proxy = buildProxyServer({
      vllmBaseUrl: config.vllmBaseUrl,
      keyHmacSecret: config.keyHmacSecret,
      recorder,
    });
    dashboard = await buildDashboardServer();
    proxyUrl = await proxy.listen({ host: '127.0.0.1', port: 0 });
    dashboardUrl = await dashboard.listen({ host: '127.0.0.1', port: 0 });
  });

  afterAll(async () => {
    await Promise.all([proxy.close(), dashboard.close(), stub.app.close()]);
    await recorder.stop();
    await db.destroy();
  });

  it('recorded the baseline migration in Postgres', async () => {
    const { rows } = await sql<{ name: string }>`
      SELECT name FROM kysely_migration
    `.execute(db);
    expect(rows.map((row) => row.name)).toContain('20261107000000_baseline');
  });

  it('serves health on the dashboard port', async () => {
    const response = await request(`${dashboardUrl}${HEALTH_PATH}`);
    expect(response.statusCode).toBe(200);
    expect(await response.body.json()).toEqual({ status: 'ok' });
  });

  it('records proxied requests in Postgres with no content or raw key', async () => {
    const prompt = 'integration-secret-prompt';
    for (const stream of [false, true]) {
      const response = await request(`${proxyUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: prompt }], stream }),
      });
      expect(response.statusCode).toBe(200);
      const text = await response.body.text();
      expect(text).toContain(stream ? 'data: [DONE]' : 'chat.completion');
      expect(text).not.toContain('"choices":[],');
    }

    await expect
      .poll(async () => {
        const rows = await db.selectFrom('requests').selectAll().execute();
        return rows.length;
      })
      .toBe(2);
    const rows = await db.selectFrom('requests').selectAll().orderBy('id').execute();
    for (const row of rows) {
      expect(row).toMatchObject({
        endpoint: '/v1/chat/completions',
        model: 'stub-model',
        backend: stubUrl,
        status: 200,
        completion_tokens: 3,
        finish_reason: 'stop',
      });
      expect(row.prompt_tokens).toBeGreaterThan(0);
      expect(row.key_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.requested_at).toBeInstanceOf(Date);
    }
    expect(rows.map((row) => row.stream)).toEqual([false, true]);
    expect(rows[0]!.ttft_ms).toBeNull();
    expect(rows[1]!.ttft_ms).not.toBeNull();

    const everything = await sql<{ dump: string }>`
      SELECT coalesce(string_agg(r::text, ' '), '') AS dump FROM requests r
    `.execute(db);
    expect(everything.rows[0]!.dump).not.toContain(prompt);
    expect(everything.rows[0]!.dump).not.toContain(KEY);
    expect(everything.rows[0]!.dump).not.toContain('Hello');
  });

  it('stores the key label table keyed by hash', async () => {
    await db.insertInto('api_key_labels').values({ key_hash: 'abc', label: null }).execute();
    const rows = await db.selectFrom('api_key_labels').selectAll().execute();
    expect(rows).toEqual([{ key_hash: 'abc', label: null }]);
  });

  it('streams usage from the stub over undici', async () => {
    const response = await request(`${stubUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hello' }],
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
    const text = await response.body.text();
    expect(text.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(text).toContain('"choices":[],"usage":{');
  });
});
