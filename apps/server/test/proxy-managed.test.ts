import { createServer, request as httpRequest, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildProxyServer, hashKey } from '../src/proxy/index.js';
import {
  bearerKey,
  generateKey,
  keyHash,
  KeyStore,
  type KeyRow,
  type KeySource,
} from '../src/proxy/keys.js';
import type { Recorder, RequestRecord } from '../src/proxy/recorder.js';
import { createStubVllm, type StubVllm } from './stub-vllm.js';

const SECRET = 'm'.repeat(32);
const UPSTREAM = 'upstream-only-the-proxy-knows-this-key';
const PROMPT = 'managed-mode-private-prompt';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()));
});

class MemoryRecorder implements Recorder {
  rows: RequestRecord[] = [];
  record(row: RequestRecord): void {
    this.rows.push(row);
  }
}

let nextId = 1;
function keyRow(raw: string, extra: Partial<KeyRow> = {}): KeyRow {
  return {
    id: String(nextId++),
    name: 'client',
    key_hash: keyHash(raw, SECRET),
    hint: null,
    source: 'generated',
    created_at: new Date(0),
    last_used_at: null,
    expires_at: null,
    revoked_at: null,
    models: null,
    ...extra,
  };
}

function memorySource(rows: KeyRow[]) {
  const touched: [string, Date][] = [];
  const source: KeySource & { fail: boolean; touched: typeof touched } = {
    fail: false,
    touched,
    load: async () => {
      if (source.fail) throw Object.assign(new Error('db down'), { code: 'ECONNREFUSED' });
      return rows;
    },
    touch: async (batch) => {
      if (source.fail) throw Object.assign(new Error('db down'), { code: 'ECONNREFUSED' });
      touched.push(...batch);
    },
  };
  return source;
}

const silent = { info: () => {}, warn: () => {} };

async function startStub(): Promise<{ stub: StubVllm; url: string }> {
  const stub = createStubVllm({ apiKeys: [UPSTREAM], chunkDelayMs: 0, completionTokens: 3 });
  cleanups.push(() => stub.app.close());
  return { stub, url: await stub.app.listen({ host: '127.0.0.1', port: 0 }) };
}

async function startProxy(vllmBaseUrl: string, keys: KeyStore) {
  const recorder = new MemoryRecorder();
  const logs: string[] = [];
  const proxy: FastifyInstance = buildProxyServer({
    vllmBaseUrl,
    keyHmacSecret: SECRET,
    managedAuth: { keys, upstreamApiKey: UPSTREAM },
    recorder,
    logger: { level: 'trace', stream: { write: (line: string) => void logs.push(line) } },
  });
  cleanups.push(() => proxy.close());
  return { url: await proxy.listen({ host: '127.0.0.1', port: 0 }), recorder, logs };
}

async function loadedStore(rows: KeyRow[]) {
  const source = memorySource(rows);
  const keys = new KeyStore(source, SECRET, silent);
  await keys.refresh();
  return { keys, source };
}

const chat = (extra: object = {}) =>
  JSON.stringify({ model: 'stub-model', messages: [{ role: 'user', content: PROMPT }], ...extra });

function post(url: string, key: string | null, body = chat(), extra: Record<string, string> = {}) {
  return fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(key === null ? {} : { authorization: `Bearer ${key}` }),
      ...extra,
    },
    body,
  });
}

const normalise = (text: string) =>
  text.replace(/"id":"[^"]+"/g, '"id":"X"').replace(/"created":\d+/g, '"created":0');

describe('managed mode', () => {
  it.each([
    ['non-streaming', chat()],
    ['streaming', chat({ stream: true })],
    ['streaming with usage', chat({ stream: true, stream_options: { include_usage: true } })],
  ])('lets a managed key through with the upstream key, bytes unchanged: %s', async (_n, body) => {
    const client = generateKey();
    const { keys } = await loadedStore([keyRow(client)]);
    const { stub, url: stubUrl } = await startStub();
    const { url, recorder } = await startProxy(stubUrl, keys);

    const direct = await (await post(stubUrl, UPSTREAM, body)).text();
    const proxied = await post(url, client, body);
    expect(proxied.status).toBe(200);
    expect(normalise(await proxied.text())).toBe(normalise(direct));
    expect(stub.requests.map((r) => r.authorization)).toEqual([
      `Bearer ${UPSTREAM}`,
      `Bearer ${UPSTREAM}`,
    ]);
    expect(recorder.rows[0]).toMatchObject({
      key_hash: keyHash(client, SECRET),
      status: 200,
      completion_tokens: 3,
    });
    expect(recorder.rows[0]!.key_id).toMatch(/^\d+$/);
  });

  const cases: [string, (raw: string) => KeyRow | null, (raw: string) => string | null][] = [
    ['an unknown key', () => null, (raw) => raw],
    ['no key', () => null, () => null],
    ['a revoked key', (raw) => keyRow(raw, { revoked_at: new Date(0) }), (raw) => raw],
    [
      'an expired key',
      (raw) => keyRow(raw, { expires_at: new Date(Date.now() - 1000) }),
      (raw) => raw,
    ],
    ['the upstream key itself, unless it is managed', () => null, () => UPSTREAM],
  ];

  it.each(cases)('refuses %s exactly like vLLM, with no upstream call', async (_n, row, sent) => {
    const raw = generateKey();
    const stored = row(raw);
    const { keys } = await loadedStore(stored ? [stored] : []);
    const { stub, url: stubUrl } = await startStub();
    const { url, recorder } = await startProxy(stubUrl, keys);

    const direct = await fetch(`${stubUrl}/v1/chat/completions`, { method: 'POST', body: '{}' });
    const refused = await post(url, sent(raw));
    expect(refused.status).toBe(401);
    expect(refused.headers.get('content-type')).toBe(direct.headers.get('content-type'));
    expect(await refused.text()).toBe(await direct.text());
    // The stub refuses before recording, so this counts only what the proxy sent: nothing.
    expect(stub.requests).toEqual([]);
    expect(recorder.rows[0]).toMatchObject({
      status: 401,
      backend: null,
      model: 'stub-model',
      key_id: stored ? stored.id : null,
    });
    expect(recorder.rows[0]!.prompt_tokens ?? null).toBeNull();
  });

  it.each([
    ['Basic auth', 'Basic abc'],
    ['a bare key with no scheme', 'abc'],
    ['an empty bearer', 'Bearer '],
  ])('refuses %s', async (_n, authorization) => {
    const { keys } = await loadedStore([keyRow('abc')]);
    const { url: stubUrl } = await startStub();
    const { url } = await startProxy(stubUrl, keys);
    const response = await post(url, null, chat(), { authorization });
    expect(response.status).toBe(401);
  });

  it('accepts the scheme in any case, as vLLM does', async () => {
    const client = generateKey();
    const { keys } = await loadedStore([keyRow(client)]);
    const { url: stubUrl } = await startStub();
    const { url } = await startProxy(stubUrl, keys);
    const response = await post(url, null, chat(), { authorization: `bEaReR ${client}` });
    expect(response.status).toBe(200);
    await response.text();
  });

  it('refuses a multipart upload without reading it', async () => {
    const { keys } = await loadedStore([]);
    const { stub, url: stubUrl } = await startStub();
    const { url, recorder } = await startProxy(stubUrl, keys);
    const response = await fetch(`${url}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=B', authorization: 'Bearer nope' },
      body: Buffer.alloc(200_000, 1),
    });
    expect(response.status).toBe(401);
    expect(stub.requests).toEqual([]);
    expect(recorder.rows[0]).toMatchObject({ status: 401, model: null });
  });

  it('lets a preflight through with no key, as vLLM does', async () => {
    const seen: (string | undefined)[] = [];
    const upstream = createServer((req, res: ServerResponse) => {
      seen.push(req.headers.authorization);
      res.end();
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => upstream.close(resolve)));
    const { keys } = await loadedStore([]);
    const { url } = await startProxy(
      `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      keys,
    );
    const response = await fetch(`${url}/v1/chat/completions`, {
      method: 'OPTIONS',
      headers: { authorization: 'Bearer not-a-managed-key' },
    });
    expect(response.status).toBe(200);
    expect(seen).toEqual([undefined]);
  });

  it('keeps imported keys continuous with the hashes passthrough recorded', () => {
    const legacy = 'the-old-shared-vllm-key';
    expect(keyHash(legacy, SECRET)).toBe(hashKey(`Bearer ${legacy}`, SECRET));
  });
});

describe('inference comes first', () => {
  it('keeps serving known keys while the database is down, and refuses only unknown ones', async () => {
    const client = generateKey();
    const { keys, source } = await loadedStore([keyRow(client)]);
    const { url: stubUrl } = await startStub();
    const { url } = await startProxy(stubUrl, keys);
    source.fail = true;
    expect(await keys.refresh()).toBe(false);

    const started = performance.now();
    const ok = await post(url, client);
    expect(ok.status).toBe(200);
    await ok.text();
    expect(performance.now() - started).toBeLessThan(1000);
    expect((await post(url, generateKey())).status).toBe(401);
  });

  it('applies a key created or revoked through the dashboard at once', async () => {
    const client = generateKey();
    const { keys } = await loadedStore([]);
    const { url: stubUrl } = await startStub();
    const { url } = await startProxy(stubUrl, keys);
    expect((await post(url, client)).status).toBe(401);
    const row = keyRow(client);
    keys.apply(row);
    const ok = await post(url, client);
    expect(ok.status).toBe(200);
    await ok.text();
    keys.apply({ ...row, revoked_at: new Date() });
    expect((await post(url, client)).status).toBe(401);
  });

  it('holds requests at startup until the keys first load', async () => {
    const client = generateKey();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rows = [keyRow(client)];
    const keys = new KeyStore(
      {
        load: async () => {
          await gate;
          return rows;
        },
        touch: async () => {},
      },
      SECRET,
      silent,
    );
    keys.start();
    cleanups.push(() => keys.stop());
    const { url: stubUrl } = await startStub();
    const { url } = await startProxy(stubUrl, keys);
    const pending = post(url, client);
    setTimeout(release, 100);
    const response = await pending;
    expect(response.status).toBe(200);
    await response.text();
  });

  it('fails closed once the startup grace is over, if the keys never loaded', async () => {
    const source = memorySource([]);
    source.fail = true;
    const keys = new KeyStore(source, SECRET, silent, Date.now, { graceMs: 50, refreshMs: 10 });
    keys.start();
    cleanups.push(() => keys.stop());
    const { stub, url: stubUrl } = await startStub();
    const { url } = await startProxy(stubUrl, keys);
    const started = performance.now();
    expect((await post(url, generateKey())).status).toBe(401);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(stub.requests).toEqual([]);
  });
});

describe('KeyStore', () => {
  it.each([
    ['a narrowed scope', { models: ['only-this'] }, { ok: true, models: new Set(['only-this']) }],
    ['a revocation', { revoked_at: new Date(0) }, { ok: false }],
  ])('does not let a reload that started before %s undo it', async (_n, change, after) => {
    const raw = generateKey();
    const before = keyRow(raw);
    let rows = [before];
    let release: () => void = () => {};
    let gate: Promise<void> | null = null;
    const keys = new KeyStore(
      {
        load: async () => {
          const seen = rows;
          if (gate) await gate;
          return seen;
        },
        touch: async () => {},
      },
      SECRET,
      silent,
    );
    await keys.refresh();
    gate = new Promise((resolve) => {
      release = resolve;
    });
    // This load reads the old row, then finishes after the dashboard has applied the change.
    const stale = keys.refresh();
    const changed = { ...before, ...change };
    rows = [changed];
    keys.apply(changed);
    release();
    await stale;
    expect(keys.check(raw)).toMatchObject(after);
    // A load that started after the change takes over as usual.
    gate = null;
    rows = [{ ...before, models: null }];
    await keys.refresh();
    expect(keys.check(raw)).toMatchObject({ ok: true, models: null });
  });

  it('records last use and writes it in the background, never failing a check', async () => {
    const client = generateKey();
    const row = keyRow(client);
    const { keys, source } = await loadedStore([row]);
    expect(keys.check(client)).toEqual({ ok: true, keyId: row.id, models: null });
    await keys.stop();
    expect(source.touched.map(([id]) => id)).toEqual([row.id]);

    keys.check(client);
    source.fail = true;
    await expect(keys.stop()).resolves.toBeUndefined();
  });

  it('expires a key on time without a reload', async () => {
    let clock = 1000;
    const client = generateKey();
    const source = memorySource([keyRow(client, { expires_at: new Date(2000) })]);
    const keys = new KeyStore(source, SECRET, silent, () => clock);
    await keys.refresh();
    expect(keys.check(client).ok).toBe(true);
    clock = 2000;
    expect(keys.check(client).ok).toBe(false);
  });

  it('warns once while the database is down, without the error message', async () => {
    const warn = vi.fn<(message: string) => void>();
    const source = memorySource([]);
    source.fail = true;
    const keys = new KeyStore(source, SECRET, { info: () => {}, warn });
    await keys.refresh();
    await keys.refresh();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('ECONNREFUSED');
    expect(warn.mock.calls[0]![0]).not.toContain('db down');
  });

  it('parses bearer keys as vLLM does', () => {
    expect(bearerKey('Bearer a b')).toBe('a b');
    expect(bearerKey('bearer x')).toBe('x');
    expect(bearerKey('Basic x')).toBeNull();
    expect(bearerKey('x')).toBeNull();
    expect(bearerKey(undefined)).toBeNull();
  });

  it('generates recognisable, distinct keys', () => {
    const [a, b] = [generateKey(), generateKey()];
    expect(a).toMatch(/^vdk_[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });
});

describe('no raw key in any log', () => {
  it('keeps client and upstream keys out of logs and rows on every path', async () => {
    const client = generateKey();
    const revoked = generateKey();
    const { keys } = await loadedStore([
      keyRow(client),
      keyRow(revoked, { revoked_at: new Date() }),
    ]);
    const { url: stubUrl } = await startStub();
    const live = await startProxy(stubUrl, keys);
    const down = await startProxy('http://127.0.0.1:1', keys);

    await (await post(live.url, client)).text();
    await (await post(live.url, client, chat({ stream: true }))).text();
    await (await post(live.url, revoked)).text();
    await (await post(live.url, 'unknown-key-value')).text();
    await (await post(live.url, client, chat(), { 'x-stub-fault': 'error-500' })).text();
    await (await post(down.url, client)).text();

    const everything = [live.logs, down.logs, live.recorder.rows, down.recorder.rows]
      .map((part) => JSON.stringify(part))
      .join('');
    for (const secret of [client, revoked, 'unknown-key-value', UPSTREAM, PROMPT]) {
      expect(everything).not.toContain(secret);
    }
    expect(down.logs.join('')).toContain('request failed');
  });
});

describe('rows from refused requests', () => {
  it('can be sent before the body has arrived, and the connection still works', async () => {
    const { keys } = await loadedStore([]);
    const { url: stubUrl } = await startStub();
    const { url } = await startProxy(stubUrl, keys);
    const { hostname, port } = new URL(url);
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname,
          port,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer nope' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode!);
        },
      );
      req.on('error', reject);
      req.end(chat());
    });
    expect(status).toBe(401);
  });
});
