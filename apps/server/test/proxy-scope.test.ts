import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildProxyServer } from '../src/proxy/index.js';
import { generateKey, keyHash, KeyStore, type KeyRow } from '../src/proxy/keys.js';
import type { Recorder, RequestRecord } from '../src/proxy/recorder.js';
import { filterModelList, scopedModel } from '../src/proxy/scope.js';
import { createStubVllm, type StubVllm } from './stub-vllm.js';

const SECRET = 's'.repeat(32);
const UPSTREAM = 'upstream-key-for-scope-tests';
// The stub serves one model under three names, as vLLM does with --served-model-name.
const SERVED = ['stub-model', 'stub-alias', 'other-model'];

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
function keyRow(raw: string, models: string[] | null): KeyRow {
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
    models,
  };
}

async function setup(models: string[] | null) {
  const client = generateKey();
  const row = keyRow(client, models);
  const keys = new KeyStore({ load: async () => [row], touch: async () => {} }, SECRET, {
    info: () => {},
    warn: () => {},
  });
  await keys.refresh();
  const [first, ...aliases] = SERVED;
  const stub: StubVllm = createStubVllm({
    apiKeys: [UPSTREAM],
    model: first!,
    aliases,
    chunkDelayMs: 0,
    completionTokens: 3,
  });
  cleanups.push(() => stub.app.close());
  const stubUrl = await stub.app.listen({ host: '127.0.0.1', port: 0 });
  const recorder = new MemoryRecorder();
  const proxy: FastifyInstance = buildProxyServer({
    vllmBaseUrl: stubUrl,
    keyHmacSecret: SECRET,
    managedAuth: { keys, upstreamApiKey: UPSTREAM },
    recorder,
  });
  cleanups.push(() => proxy.close());
  const url = await proxy.listen({ host: '127.0.0.1', port: 0 });
  return { client, row, stub, stubUrl, url, recorder };
}

const chat = (extra: object = {}) =>
  JSON.stringify({ model: 'stub-model', messages: [{ role: 'user', content: 'hi' }], ...extra });

function send(
  url: string,
  key: string,
  body: string | Buffer | null,
  options: { path?: string; method?: string; contentType?: string | null } = {},
) {
  const {
    path = '/v1/chat/completions',
    method = 'POST',
    contentType = 'application/json',
  } = options;
  return fetch(`${url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      ...(contentType === null ? {} : { 'content-type': contentType }),
    },
    ...(body === null ? {} : { body }),
  });
}

const normalise = (text: string) =>
  text.replace(/"id":"[^"]+"/g, '"id":"X"').replace(/"created":\d+/g, '"created":0');

describe('scopedModel', () => {
  it.each([
    ['a plain model', '{"model":"a","messages":[]}', 'a'],
    ['whitespace around the key', '{ "model" : "a" }', 'a'],
    [
      'a model key nested elsewhere as well',
      '{"model":"a","extra":{"model":"b"},"x":["model"]}',
      'a',
    ],
    ['a string value that looks like a key', '{"note":"\\"model\\":","model":"a"}', 'a'],
  ])('reads %s', (_n, body, model) => {
    expect(scopedModel(Buffer.from(body))).toBe(model);
  });

  it.each([
    ['no body', null],
    ['malformed JSON', Buffer.from('{"model":"a"')],
    ['a JSON array', Buffer.from('[{"model":"a"}]')],
    ['a JSON string', Buffer.from('"a"')],
    ['no model', Buffer.from('{"messages":[]}')],
    ['a null model', Buffer.from('{"model":null}')],
    ['a numeric model', Buffer.from('{"model":1}')],
    ['an object model', Buffer.from('{"model":{"id":"a"}}')],
    ['a model given twice', Buffer.from('{"model":"a","model":"b"}')],
    ['a model given twice, once escaped', Buffer.from('{"model":"a","mod\\u0065l":"b"}')],
    ['a byte order mark', Buffer.from('﻿{"model":"a"}')],
  ])('cannot tell from %s', (_n, body) => {
    expect(scopedModel(body)).toBeNull();
  });
});

describe('filterModelList', () => {
  it('keeps only allowed ids and the rest of the list', () => {
    const list = { object: 'list', data: [{ id: 'a', x: 1 }, { id: 'b' }, { id: 7 }, null] };
    const filtered = filterModelList(Buffer.from(JSON.stringify(list)), new Set(['a']));
    expect(JSON.parse(filtered!.toString())).toEqual({ object: 'list', data: [{ id: 'a', x: 1 }] });
  });

  it.each([
    ['not JSON', '{'],
    ['no data array', '{"data":{}}'],
    ['a bare array', '[]'],
  ])('refuses %s', (_n, body) => {
    expect(filterModelList(Buffer.from(body), new Set(['a']))).toBeNull();
  });
});

describe('a key scoped to models', () => {
  it.each([
    ['non-streaming', chat()],
    ['streaming', chat({ stream: true })],
    ['streaming with usage', chat({ stream: true, stream_options: { include_usage: true } })],
  ])('reaches an allowed model with the bytes unchanged: %s', async (_n, body) => {
    const { client, row, stubUrl, url, recorder } = await setup(['stub-model']);
    const direct = await (await send(stubUrl, UPSTREAM, body)).text();
    const proxied = await send(url, client, body);
    expect(proxied.status).toBe(200);
    expect(normalise(await proxied.text())).toBe(normalise(direct));
    expect(recorder.rows[0]).toMatchObject({ status: 200, key_id: row.id, completion_tokens: 3 });
  });

  it('is refused another model, even an alias of the same one, with no upstream call', async () => {
    const { client, row, stub, url, recorder } = await setup(['stub-model']);
    const response = await send(url, client, chat({ model: 'stub-alias' }));
    expect(response.status).toBe(403);
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await response.json()).toEqual({
      error: {
        message: 'This API key is not allowed to use the model "stub-alias".',
        type: 'PermissionDeniedError',
        param: 'model',
        code: 403,
      },
    });
    expect(stub.requests).toEqual([]);
    expect(recorder.rows).toHaveLength(1);
    expect(recorder.rows[0]).toMatchObject({
      status: 403,
      backend: null,
      key_id: row.id,
      model: 'stub-alias',
      endpoint: '/v1/chat/completions',
    });
  });

  it.each([
    ['no model', JSON.stringify({ messages: [] }), {}],
    ['a non-string model', JSON.stringify({ model: ['stub-model'] }), {}],
    ['malformed JSON', '{"model":"stub-model"', {}],
    ['a model given twice', '{"model":"stub-model","model":"stub-alias","messages":[]}', {}],
    [
      'an escaped duplicate model key',
      '{"model":"stub-model","mod\\u0065l":"stub-alias","messages":[]}',
      {},
    ],
    [
      'a JSON body sent as text/plain',
      chat({ model: 'stub-alias' }),
      { contentType: 'text/plain' },
    ],
    ['a JSON body with no content type', chat({ model: 'stub-alias' }), { contentType: null }],
    [
      'a multipart upload',
      Buffer.alloc(1000, 1),
      { contentType: 'multipart/form-data; boundary=B' },
    ],
    ['a bodyless request to another endpoint', null, { method: 'GET', path: '/v1/models/x' }],
    ['the model list under an encoded path', null, { method: 'GET', path: '/v1/%6dodels' }],
    ['the model list with a trailing slash', null, { method: 'GET', path: '/v1/models/' }],
    ['the model list with a doubled slash', null, { method: 'GET', path: '/v1//models' }],
    ['a HEAD of the model list', null, { method: 'HEAD', path: '/v1/models' }],
    ['a POST to the model list', chat(), { path: '/v1/models' }],
    [
      'loading an adapter, even naming an allowed model',
      JSON.stringify({ model: 'stub-model', lora_name: 'x', lora_path: '/x' }),
      { path: '/v1/load_lora_adapter' },
    ],
    [
      'unloading an adapter, even naming an allowed model',
      JSON.stringify({ model: 'stub-model', lora_name: 'x' }),
      { path: '/v1/unload_lora_adapter' },
    ],
    [
      'another JSON endpoint naming another model',
      chat({ model: 'other-model' }),
      { path: '/v1/completions' },
    ],
  ] as const)('is refused %s, because the scope cannot be checked', async (_n, body, options) => {
    const { client, row, stub, url, recorder } = await setup(['stub-model']);
    const response = await send(url, client, body, options);
    expect(response.status).toBe(403);
    expect(stub.requests).toEqual([]);
    expect(recorder.rows[0]).toMatchObject({ status: 403, backend: null, key_id: row.id });
  });

  it('sees only its own models in the model list, filtered from upstream', async () => {
    const { client, row, url, stubUrl, recorder } = await setup(['stub-alias', 'not-served']);
    const direct = (await (
      await send(stubUrl, UPSTREAM, null, { method: 'GET', path: '/v1/models' })
    ).json()) as {
      data: { id: string }[];
    };
    expect(direct.data.map((m) => m.id)).toEqual(SERVED);
    const response = await send(url, client, null, { method: 'GET', path: '/v1/models' });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(Number(response.headers.get('content-length'))).toBe(Buffer.byteLength(text));
    const filtered = JSON.parse(text) as { object: string; data: { id: string }[] };
    expect(filtered.object).toBe('list');
    expect(filtered.data.map((m) => m.id)).toEqual(['stub-alias']);
    expect(filtered.data[0]).toEqual(direct.data.find((m) => m.id === 'stub-alias'));
    expect(recorder.rows[0]).toMatchObject({ status: 200, key_id: row.id, endpoint: '/v1/models' });
  });

  it('keeps the query string when listing models', async () => {
    const { client, url } = await setup(['stub-model']);
    const response = await send(url, client, null, { method: 'GET', path: '/v1/models?x=1' });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { data: { id: string }[] }).data).toHaveLength(1);
  });
});

describe('a key for all models', () => {
  it('reaches every model and sees the whole list, as before', async () => {
    const { client, url, stubUrl } = await setup(null);
    for (const model of SERVED) {
      const response = await send(url, client, chat({ model }));
      expect(response.status).toBe(200);
      await response.text();
    }
    const direct = await (
      await send(stubUrl, UPSTREAM, null, { method: 'GET', path: '/v1/models' })
    ).text();
    const proxied = await send(url, client, null, { method: 'GET', path: '/v1/models' });
    expect(normalise(await proxied.text())).toBe(normalise(direct));
  });

  it('still passes a body it cannot read straight through', async () => {
    const { client, url, stub } = await setup(null);
    const response = await send(url, client, '{"model":"stub-model"', {});
    // vLLM's own 400, not the proxy's 403.
    expect(response.status).toBe(400);
    expect(stub.requests).toEqual([]);
  });
});
