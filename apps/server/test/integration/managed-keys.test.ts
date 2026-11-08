import { randomBytes } from 'node:crypto';
import type { ApiKey, ApiKeyList, CreatedApiKey, KeyModelChoices } from '@vllm-dashboard/shared';
import type { FastifyInstance } from 'fastify';
import { sql, type Kysely } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import { buildDashboardServer } from '../../src/api/index.js';
import { hashPassword } from '../../src/api/password.js';
import type { Config } from '../../src/config.js';
import { createDb, type Database } from '../../src/db/index.js';
import { migrateToLatest } from '../../src/db/migrate.js';
import { buildProxyServer, hashKey } from '../../src/proxy/index.js';
import { KeyStore, keySourceFromDb } from '../../src/proxy/keys.js';
import { insertInto, RequestRecorder } from '../../src/proxy/recorder.js';
import { createStubVllm, type StubVllm } from '../stub-vllm.js';

const SECRET = 'i'.repeat(32);
const UPSTREAM = 'integration-upstream-key';
const LEGACY = 'legacy-shared-key-from-vllm-env';
const SEEN_ROW = {
  requested_at: new Date(),
  key_hash: 'h',
  key_id: null,
  endpoint: '/v1/chat/completions',
  backend: null,
  stream: false,
  prompt_tokens: null,
  completion_tokens: null,
  cached_tokens: null,
  ttft_ms: null,
  duration_ms: 1,
  finish_reason: null,
};

describe('managed keys on real Postgres', () => {
  let db: Kysely<Database>;
  let dashboard: FastifyInstance;
  let proxy: FastifyInstance;
  let stub: StubVllm;
  let keys: KeyStore;
  let recorder: RequestRecorder;
  let proxyUrl: string;
  let cookie: string;
  let databaseName: string;
  const admin = () => new pg.Client({ connectionString: inject('databaseUrl') });

  const api = async <T>(method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) => {
    const response = await dashboard.inject({
      method,
      url,
      headers: { cookie },
      ...(payload ? { payload } : {}),
    });
    return { status: response.statusCode, body: response.json<T>(), raw: response.body };
  };
  const infer = (key: string) =>
    fetch(`${proxyUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });

  beforeAll(async () => {
    databaseName = `keys_${randomBytes(6).toString('hex')}`;
    const client = admin();
    await client.connect();
    await client.query(`CREATE DATABASE ${databaseName}`);
    await client.end();
    const url = new URL(inject('databaseUrl'));
    url.pathname = `/${databaseName}`;
    db = createDb(url.href, () => {});
    await migrateToLatest(db as Kysely<unknown>);
    keys = new KeyStore(keySourceFromDb(db), SECRET, { info: () => {}, warn: () => {} });
    await keys.refresh();
    stub = createStubVllm({
      apiKeys: [UPSTREAM],
      chunkDelayMs: 0,
      completionTokens: 2,
      aliases: ['stub-alias'],
    });
    const stubUrl = await stub.app.listen({ host: '127.0.0.1', port: 0 });
    const config = {
      sessionSecret: 's'.repeat(32),
      adminUsername: 'admin',
      adminPasswordHash: await hashPassword('pw'),
      keyHmacSecret: SECRET,
      proxyAuthMode: 'managed',
      vllmBackendUrls: [stubUrl],
      vllmUpstreamApiKey: UPSTREAM,
    } as Config;
    dashboard = await buildDashboardServer({ api: { config, db, keys } });
    const login = await dashboard.inject({
      method: 'POST',
      url: '/api/login',
      payload: { username: 'admin', password: 'pw' },
    });
    const session = login.cookies.find((c) => c.name === 'vllm_dashboard_session')!;
    cookie = `${session.name}=${session.value}`;
    recorder = new RequestRecorder({
      insert: insertInto(db),
      log: { info: () => {}, warn: () => {} },
      flushIntervalMs: 10,
    });
    proxy = buildProxyServer({
      vllmBaseUrl: stubUrl,
      keyHmacSecret: SECRET,
      managedAuth: { keys, upstreamApiKey: UPSTREAM },
      recorder,
    });
    proxyUrl = await proxy.listen({ host: '127.0.0.1', port: 0 });
  });

  afterAll(async () => {
    await Promise.all([proxy.close(), dashboard.close(), stub.app.close()]);
    await recorder.stop();
    await keys.stop();
    await db.destroy();
    const client = admin();
    await client.connect();
    await client.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await client.end();
  });

  beforeEach(async () => {
    await db.deleteFrom('requests').execute();
  });

  it('creates a key, shows the secret once, and stores only its hash', async () => {
    const created = await api<CreatedApiKey>('POST', '/api/keys', { name: '  batch scorer  ' });
    expect(created.status).toBe(201);
    const { key, secret } = created.body;
    expect(secret).toMatch(/^vdk_/);
    expect(key).toMatchObject({ name: 'batch scorer', source: 'generated', state: 'active' });
    expect(key.hint).toBe(secret.slice(0, 8));
    expect(key.keyHash).toBe(hashKey(`Bearer ${secret}`, SECRET));

    const list = await api<ApiKeyList>('GET', '/api/keys');
    expect(list.body.authMode).toBe('managed');
    expect(list.raw).not.toContain(secret);
    const dump = await sql<{
      dump: string;
    }>`SELECT string_agg(k::text, ' ') AS dump FROM api_keys k`.execute(db);
    expect(dump.rows[0]!.dump).not.toContain(secret);
  });

  it('works through the proxy at once, records key_id, and stops at once when revoked', async () => {
    const { body } = await api<CreatedApiKey>('POST', '/api/keys', { name: 'immediate' });
    const ok = await infer(body.secret);
    expect(ok.status).toBe(200);
    await ok.text();

    const revoked = await api<ApiKey>('POST', `/api/keys/${body.key.id}/revoke`);
    expect(revoked.body.state).toBe('revoked');
    expect((await infer(body.secret)).status).toBe(401);
    const again = await api<ApiKey>('POST', `/api/keys/${body.key.id}/revoke`);
    expect(again.body.revokedAt).toBe(revoked.body.revokedAt);

    await expect
      .poll(async () => (await db.selectFrom('requests').selectAll().execute()).length)
      .toBe(2);
    const rows = await db.selectFrom('requests').selectAll().orderBy('id').execute();
    expect(rows.map((row) => [row.status, row.key_id])).toEqual([
      [200, body.key.id],
      [401, body.key.id],
    ]);
    expect(rows[1]!.backend).toBeNull();
  });

  it('imports the legacy shared key so that old rows keep their attribution', async () => {
    const before = hashKey(`Bearer ${LEGACY}`, SECRET);
    const imported = await api<ApiKey>('POST', '/api/keys/import', {
      name: 'Legacy shared key',
      secret: LEGACY,
    });
    expect(imported.status).toBe(201);
    expect(imported.body).toMatchObject({ keyHash: before, source: 'imported', hint: null });
    expect(imported.raw).not.toContain(LEGACY);
    const ok = await infer(LEGACY);
    expect(ok.status).toBe(200);
    await ok.text();

    const duplicate = await api<{ error: string }>('POST', '/api/keys/import', {
      name: 'again',
      secret: LEGACY,
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.raw).not.toContain(LEGACY);
  });

  it.each([
    ['a key with a space', 'has a space in it'],
    ['a key with a newline', 'abcdefgh\nX-Injected: 1'],
    ['a key that is too short', 'short'],
  ])('refuses to import %s', async (_name, secret) => {
    const response = await api<{ error: string }>('POST', '/api/keys/import', {
      name: 'bad',
      secret,
    });
    expect(response.status).toBe(400);
    expect(response.raw).not.toContain(secret);
  });

  it('renames and sets expiry, which the proxy honours', async () => {
    const { body } = await api<CreatedApiKey>('POST', '/api/keys', { name: 'to expire' });
    const renamed = await api<ApiKey>('PATCH', `/api/keys/${body.key.id}`, { name: 'renamed' });
    expect(renamed.body.name).toBe('renamed');
    const expired = await api<ApiKey>('PATCH', `/api/keys/${body.key.id}`, {
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    expect(expired.body.state).toBe('expired');
    expect((await infer(body.secret)).status).toBe(401);
    const cleared = await api<ApiKey>('PATCH', `/api/keys/${body.key.id}`, { expiresAt: null });
    expect(cleared.body.state).toBe('active');
    const ok = await infer(body.secret);
    expect(ok.status).toBe(200);
    await ok.text();
  });

  it.each([
    ['PATCH', '/api/keys/999999', { name: 'x' }, 404],
    ['POST', '/api/keys/999999/revoke', undefined, 404],
    ['PATCH', '/api/keys/1', {}, 400],
    ['POST', '/api/keys', { name: '' }, 400],
    ['POST', '/api/keys', { name: 'x', expiresAt: 'tomorrow' }, 400],
  ] as const)('%s %s answers %i', async (method, url, payload, status) => {
    expect((await api(method, url, payload)).status).toBe(status);
  });

  it('keeps a new key on all models unless a scope is chosen', async () => {
    const { body } = await api<CreatedApiKey>('POST', '/api/keys', { name: 'everything' });
    expect(body.key.models).toBeNull();
    const list = await api<ApiKeyList>('GET', '/api/keys');
    expect(list.body.keys.find((key) => key.id === body.key.id)?.models).toBeNull();
  });

  it('limits a key to its models through the proxy, and applies a scope change at once', async () => {
    const created = await api<CreatedApiKey>('POST', '/api/keys', {
      name: 'scoped',
      models: ['stub-alias'],
    });
    expect(created.status).toBe(201);
    expect(created.body.key.models).toEqual(['stub-alias']);
    const { secret } = created.body;
    const call = (model: string) =>
      fetch(`${proxyUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
      });
    const allowed = await call('stub-alias');
    expect(allowed.status).toBe(200);
    await allowed.text();
    const denied = await call('stub-model');
    expect(denied.status).toBe(403);
    await denied.text();
    const list = await fetch(`${proxyUrl}/v1/models`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(((await list.json()) as { data: { id: string }[] }).data.map((m) => m.id)).toEqual([
      'stub-alias',
    ]);

    const widened = await api<ApiKey>('PATCH', `/api/keys/${created.body.key.id}`, {
      models: null,
    });
    expect(widened.body.models).toBeNull();
    const now = await call('stub-model');
    expect(now.status).toBe(200);
    await now.text();

    const rows = await vi.waitFor(async () => {
      const found = await db
        .selectFrom('requests')
        .select(['status', 'backend', 'key_id', 'model'])
        .where('key_id', '=', created.body.key.id)
        .where('endpoint', '=', '/v1/chat/completions')
        .orderBy('id')
        .execute();
      expect(found).toHaveLength(3);
      return found;
    });
    expect(rows.map((row) => row.status)).toEqual([200, 403, 200]);
    expect(rows[1]).toMatchObject({ backend: null, model: 'stub-model' });
  });

  it('imports a key with a scope, and narrows a key by editing it', async () => {
    const imported = await api<ApiKey>('POST', '/api/keys/import', {
      name: 'imported scoped',
      secret: 'an-imported-key-123',
      models: ['stub-model'],
    });
    expect(imported.body.models).toEqual(['stub-model']);
    const { body } = await api<CreatedApiKey>('POST', '/api/keys', { name: 'to narrow' });
    const narrowed = await api<ApiKey>('PATCH', `/api/keys/${body.key.id}`, {
      models: ['stub-model', 'not-served-yet'],
    });
    expect(narrowed.body.models).toEqual(['stub-model', 'not-served-yet']);
    const renamed = await api<ApiKey>('PATCH', `/api/keys/${body.key.id}`, { name: 'kept scope' });
    expect(renamed.body.models).toEqual(['stub-model', 'not-served-yet']);
  });

  it.each([
    ['an empty scope', { name: 'x', models: [] }],
    ['a repeated model', { name: 'x', models: ['a', 'a'] }],
    ['an empty model id', { name: 'x', models: [''] }],
    ['a model that is not a string', { name: 'x', models: [1] }],
    ['a null model id', { name: 'x', models: [null] }],
    ['a bare string', { name: 'x', models: 'stub-model' }],
    ['an empty string', { name: 'x', models: '' }],
  ])('refuses %s, never widening it to every model', async (_n, payload) => {
    expect((await api('POST', '/api/keys', payload)).status).toBe(400);
    expect(
      (await api('POST', '/api/keys/import', { ...payload, secret: 'x-key-12345' })).status,
    ).toBe(400);
    expect((await api('PATCH', '/api/keys/1', { models: payload.models })).status).toBe(400);
  });

  it('offers served models and models seen in successful requests', async () => {
    const { body } = await api<CreatedApiKey>('POST', '/api/keys', { name: 'seen' });
    const ok = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${body.secret}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'stub-model', messages: [] }),
    });
    await ok.text();
    await db
      .insertInto('requests')
      .values([
        { ...SEEN_ROW, model: 'retired-model', status: 200 },
        { ...SEEN_ROW, model: 'typo-model', status: 404 },
      ])
      .execute();
    const choices = await api<KeyModelChoices>('GET', '/api/keys/model-choices');
    expect(choices.status).toBe(200);
    expect(choices.body.served).toEqual(['stub-alias', 'stub-model']);
    expect(choices.body.seen).toEqual(['retired-model']);
  });

  it('writes last-used times in the background', async () => {
    const { body } = await api<CreatedApiKey>('POST', '/api/keys', { name: 'used' });
    await (await infer(body.secret)).text();
    await keys.stop();
    const row = await db
      .selectFrom('api_keys')
      .select('last_used_at')
      .where('id', '=', body.key.id)
      .executeTakeFirstOrThrow();
    expect(row.last_used_at).toBeInstanceOf(Date);
  });

  it('needs a session for every key route', async () => {
    for (const [method, url] of [
      ['GET', '/api/keys'],
      ['POST', '/api/keys'],
      ['POST', '/api/keys/import'],
      ['PATCH', '/api/keys/1'],
      ['POST', '/api/keys/1/revoke'],
      ['GET', '/api/keys/model-choices'],
    ] as const) {
      expect((await dashboard.inject({ method, url })).statusCode).toBe(401);
    }
  });
});
