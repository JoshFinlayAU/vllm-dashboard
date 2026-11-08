import { createServer, request as httpRequest, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { buildProxyServer } from '../src/proxy/index.js';
import type { Recorder, RequestRecord } from '../src/proxy/recorder.js';
import { createStubVllm, type StubVllm } from './stub-vllm.js';

const KEY = 'routing-test-key';
const JSON_HEADERS = { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };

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

async function startStub(model: string, aliases: string[] = []) {
  const stub = createStubVllm({
    apiKeys: [KEY],
    chunkDelayMs: 0,
    completionTokens: 3,
    model,
    aliases,
  });
  cleanups.push(() => stub.app.close());
  return { stub, url: await stub.app.listen({ host: '127.0.0.1', port: 0 }) };
}

interface Seen {
  url: string;
  authorization: string | undefined;
  body: Buffer;
}

async function startScripted(respond: (seen: Seen, res: ServerResponse) => void) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const entry = {
        url: req.url!,
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks),
      };
      seen.push(entry);
      respond(entry, res);
    });
  });
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

async function startProxy(defaultUrl: string, routes: Record<string, string>) {
  const recorder = new MemoryRecorder();
  const logs: string[] = [];
  const proxy = buildProxyServer({
    vllmBaseUrl: defaultUrl,
    modelRoutes: new Map(Object.entries(routes)),
    keyHmacSecret: 'r'.repeat(32),
    recorder,
    logger: { level: 'info', stream: { write: (line: string) => void logs.push(line) } },
  });
  cleanups.push(() => proxy.close());
  return { url: await proxy.listen({ host: '127.0.0.1', port: 0 }), recorder, logs };
}

// Default backend serving "main", second backend serving three ids.
async function twoBackends() {
  const main = await startStub('main');
  const coder = await startStub('coder-30b', ['qwen3-coder', 'nl-sql']);
  const proxy = await startProxy(main.url, {
    'coder-30b': coder.url,
    'qwen3-coder': coder.url,
    'nl-sql': coder.url,
  });
  return { main, coder, ...proxy };
}

function post(url: string, body: string | Buffer, headers: Record<string, string> = JSON_HEADERS) {
  return fetch(url, { method: 'POST', headers, body });
}

const chat = (model: unknown, extra: object = {}) =>
  JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], ...extra });

function reached(stub: StubVllm): number {
  return stub.requests.length;
}

describe('routing by model', () => {
  it.each(['coder-30b', 'qwen3-coder', 'nl-sql'])('sends %s to its backend', async (model) => {
    const { main, coder, url, recorder } = await twoBackends();
    const response = await post(`${url}/v1/chat/completions`, chat(model));
    expect(response.status).toBe(200);
    await response.text();
    expect([reached(coder.stub), reached(main.stub)]).toEqual([1, 0]);
    expect(recorder.rows[0]).toMatchObject({ model, backend: coder.url, status: 200 });
    expect(recorder.rows[0]!.completion_tokens).toBe(3);
  });

  it('sends a listed model on the default backend to the default', async () => {
    const { main, coder, url, recorder } = await twoBackends();
    await (await post(`${url}/v1/chat/completions`, chat('main'))).text();
    expect([reached(main.stub), reached(coder.stub)]).toEqual([1, 0]);
    expect(recorder.rows[0]).toMatchObject({ model: 'main', backend: main.url });
  });

  it('routes /v1/completions and other JSON endpoints too', async () => {
    const { main, coder, url } = await twoBackends();
    const body = JSON.stringify({ model: 'nl-sql', prompt: 'hi' });
    await (await post(`${url}/v1/completions`, body)).text();
    expect([reached(coder.stub), reached(main.stub)]).toEqual([1, 0]);
  });

  it('forwards Authorization to the selected backend', async () => {
    const first = await startScripted((_seen, res) => void res.end('{}'));
    const second = await startScripted((_seen, res) => void res.end('{}'));
    const { url } = await startProxy(first.url, { routed: second.url });
    await (await post(`${url}/v1/chat/completions`, chat('routed'))).text();
    expect(second.seen[0]!.authorization).toBe(`Bearer ${KEY}`);
    expect(first.seen).toEqual([]);
  });

  it('honours a path prefix on a route', async () => {
    const first = await startScripted((_seen, res) => void res.end('{}'));
    const second = await startScripted((_seen, res) => void res.end('{}'));
    const { url, recorder } = await startProxy(first.url, { routed: `${second.url}/gpu/` });
    await (await post(`${url}/v1/chat/completions?a=1`, chat('routed'))).text();
    expect(second.seen[0]!.url).toBe('/gpu/v1/chat/completions?a=1');
    expect(recorder.rows[0]!.backend).toBe(`${second.url}/gpu`);
  });
});

describe('everything else goes to the default backend', () => {
  it.each([
    ['an unknown model', chat('not-routed')],
    ['no model', JSON.stringify({ messages: [] })],
    ['a null model', chat(null)],
    ['a number model', chat(8002)],
    ['an array model', chat(['nl-sql'])],
    ['an object model', chat({ id: 'nl-sql' })],
    ['a model only in a nested field', JSON.stringify({ extra: { model: 'nl-sql' } })],
    ['a model that differs by case', chat('NL-SQL')],
    ['an inherited property name', chat('constructor')],
    ['__proto__', chat('__proto__')],
    ['malformed JSON', '{"model":"nl-sql"'],
    ['a JSON array', '[{"model":"nl-sql"}]'],
    ['an empty body', ''],
  ])('%s', async (_name, body) => {
    const first = await startScripted((_seen, res) => void res.end('{}'));
    const second = await startScripted((_seen, res) => void res.end('{}'));
    const { url, recorder } = await startProxy(first.url, { 'nl-sql': second.url });
    const response = await post(`${url}/v1/chat/completions`, body);
    expect(response.status).toBe(200);
    await response.text();
    expect(first.seen).toHaveLength(1);
    expect(first.seen[0]!.body.toString()).toBe(body);
    expect(second.seen).toEqual([]);
    expect(recorder.rows[0]!.backend).toBe(first.url);
  });

  it('multipart, without reading it', async () => {
    const first = await startScripted((_seen, res) => void res.end('{}'));
    const second = await startScripted((_seen, res) => void res.end('{}'));
    const { url, recorder } = await startProxy(first.url, { 'nl-sql': second.url });
    const body = Buffer.from(
      '--B\r\nContent-Disposition: form-data; name="model"\r\n\r\nnl-sql\r\n--B--\r\n',
    );
    await (
      await post(`${url}/v1/audio/transcriptions`, body, {
        authorization: `Bearer ${KEY}`,
        'content-type': 'multipart/form-data; boundary=B',
      })
    ).text();
    expect(first.seen[0]!.body.equals(body)).toBe(true);
    expect(second.seen).toEqual([]);
    expect(recorder.rows[0]).toMatchObject({ model: null, backend: first.url });
  });

  it('GET /v1/models, unmerged', async () => {
    const { main, coder, url, recorder } = await twoBackends();
    const direct = await fetch(`${main.url}/v1/models`, { headers: JSON_HEADERS });
    const proxied = await fetch(`${url}/v1/models`, { headers: JSON_HEADERS });
    const ids = ((await proxied.json()) as { data: { id: string }[] }).data.map(({ id }) => id);
    expect(ids).toEqual(['main']);
    await direct.text();
    expect(recorder.rows[0]).toMatchObject({ endpoint: '/v1/models', backend: main.url });
    expect(reached(coder.stub)).toBe(0);
  });

  it('a JSON body on a single-backend install, which has no routes', async () => {
    const only = await startScripted((_seen, res) => void res.end('{}'));
    const recorder = new MemoryRecorder();
    const proxy = buildProxyServer({
      vllmBaseUrl: `${only.url}/`,
      keyHmacSecret: 'r'.repeat(32),
      recorder,
    });
    cleanups.push(() => proxy.close());
    const url = await proxy.listen({ host: '127.0.0.1', port: 0 });
    await (await post(`${url}/v1/chat/completions`, chat('anything'))).text();
    expect(only.seen).toHaveLength(1);
    expect(recorder.rows[0]!.backend).toBe(only.url);
  });
});

describe('bytes stay as they are on either backend', () => {
  const usageChunk =
    'data: {"id":"a","model":"coder-30b","choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}}\n\n';
  const token = (text: string, finish: string | null = null) =>
    `data: {"id":"a","model":"coder-30b","choices":[{"index":0,"delta":{"content":"${text}"},"finish_reason":${JSON.stringify(finish)}}]}\n\n`;

  describe.each([
    ['the routed backend', 'qwen3-coder'],
    ['the default backend', 'not-routed'],
  ])('%s', (_name, model) => {
    async function setup(respond: (seen: Seen, res: ServerResponse) => void) {
      const first = await startScripted(respond);
      const second = await startScripted(respond);
      const proxy = await startProxy(first.url, { 'qwen3-coder': second.url });
      return { ...proxy, target: model === 'qwen3-coder' ? second : first };
    }

    it('non-streaming', async () => {
      const requestBytes = Buffer.from(
        `{ "model":"${model}",  "seed": 12345678901234567890, "temperature": 1.0, "messages": [] }\n`,
      );
      const responseBytes = Buffer.from(
        '{"model":"coder-30b",  "choices":[{"finish_reason":"stop"}], "usage":{"prompt_tokens":5,"completion_tokens":6}}\n',
      );
      const { url, target, recorder } = await setup((_seen, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(responseBytes);
      });
      const response = await post(`${url}/v1/chat/completions`, requestBytes);
      expect(Buffer.from(await response.arrayBuffer()).equals(responseBytes)).toBe(true);
      expect(target.seen[0]!.body.equals(requestBytes)).toBe(true);
      expect(recorder.rows[0]).toMatchObject({ model, prompt_tokens: 5, completion_tokens: 6 });
    });

    it('streaming, with usage asked for', async () => {
      const requestBytes = Buffer.from(
        chat(model, { stream: true, stream_options: { include_usage: true } }),
      );
      const parts = [token('héllo'), token('!', 'stop'), usageChunk, 'data: [DONE]\n\n'];
      const { url, target, recorder } = await setup((_seen, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.end(parts.join(''));
      });
      const response = await post(`${url}/v1/chat/completions`, requestBytes);
      expect(await response.text()).toBe(parts.join(''));
      expect(target.seen[0]!.body.equals(requestBytes)).toBe(true);
      expect(recorder.rows[0]).toMatchObject({ model, stream: true, completion_tokens: 2 });
    });

    it('streaming, with usage injected and its chunk stripped', async () => {
      const raw = `{ "model":"${model}", "seed": 12345678901234567890, "stream": true }`;
      const parts = [token('a'), token('b', 'stop'), usageChunk, 'data: [DONE]\n\n'];
      const { url, target, recorder } = await setup((_seen, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.end(parts.join(''));
      });
      const response = await post(`${url}/v1/chat/completions`, raw);
      expect(await response.text()).toBe([parts[0], parts[1], parts[3]].join(''));
      expect(target.seen[0]!.body.toString()).toBe(
        `{ "model":"${model}", "seed": 12345678901234567890, "stream": true ,"stream_options":{"include_usage":true}}`,
      );
      expect(recorder.rows[0]).toMatchObject({ prompt_tokens: 7, completion_tokens: 2 });
    });
  });

  it('never rewrites the model, though vLLM answers with its first name', async () => {
    const { coder, url, recorder } = await twoBackends();
    const body = chat('nl-sql');
    const response = await post(`${url}/v1/chat/completions`, body);
    const json = (await response.json()) as { model: string };
    expect(json.model).toBe('coder-30b');
    expect(recorder.rows[0]!.model).toBe('nl-sql');
    expect(reached(coder.stub)).toBe(1);
  });
});

describe('failure stays with its backend', () => {
  it('aborts the selected backend when the client disconnects', async () => {
    const main = await startStub('main');
    const coder = createStubVllm({ apiKeys: [KEY], model: 'coder', completionTokens: 5000 });
    cleanups.push(() => coder.app.close());
    const coderUrl = await coder.app.listen({ host: '127.0.0.1', port: 0 });
    const { url, recorder } = await startProxy(main.url, { coder: coderUrl });

    const controller = new AbortController();
    const response = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'x-stub-chunk-delay-ms': '5' },
      body: chat('coder', { stream: true }),
      signal: controller.signal,
    });
    await response.body!.getReader().read();
    controller.abort();

    await expect.poll(() => coder.requests[0]!.outcome, { timeout: 3000 }).toBe('client_abort');
    expect(reached(main.stub)).toBe(0);
    await expect.poll(() => recorder.rows.length).toBe(1);
    expect(recorder.rows[0]).toMatchObject({
      finish_reason: 'aborted',
      backend: coderUrl,
      completion_tokens: null,
    });
  });

  it('fails only the requests for a backend that is down', async () => {
    const main = await startStub('main');
    const dead = 'http://127.0.0.1:1';
    const { url, recorder, logs } = await startProxy(main.url, { gone: dead });

    const failed = await post(`${url}/v1/chat/completions`, chat('gone'));
    expect(failed.status).toBe(502);
    expect(((await failed.json()) as { error: { code: number } }).error.code).toBe(502);

    const started = performance.now();
    const fine = await post(`${url}/v1/chat/completions`, chat('main'));
    expect(fine.status).toBe(200);
    await fine.text();
    expect(performance.now() - started).toBeLessThan(1000);

    expect(recorder.rows[0]).toMatchObject({
      backend: dead,
      status: 502,
      finish_reason: 'upstream_error',
      model: 'gone',
    });
    expect(recorder.rows[1]).toMatchObject({ backend: main.url, status: 200 });
    expect(logs.join('')).toContain(`upstream ${dead} request failed`);
  });

  it('fails only the default requests when the default is down', async () => {
    const coder = await startStub('coder');
    const { url } = await startProxy('http://127.0.0.1:1', { coder: coder.url });
    expect((await post(`${url}/v1/chat/completions`, chat('other'))).status).toBe(502);
    const fine = await post(`${url}/v1/chat/completions`, chat('coder'));
    expect(fine.status).toBe(200);
    await fine.text();
  });

  it('breaks the client connection when the routed backend breaks mid-stream', async () => {
    const { coder, url, recorder } = await twoBackends();
    const response = await post(`${url}/v1/chat/completions`, chat('nl-sql', { stream: true }), {
      ...JSON_HEADERS,
      'x-stub-fault': 'disconnect',
    });
    await expect(response.text()).rejects.toThrow();
    await expect.poll(() => recorder.rows.length).toBe(1);
    expect(recorder.rows[0]).toMatchObject({
      backend: coder.url,
      finish_reason: 'upstream_disconnect',
      completion_tokens: null,
    });
  });

  it('keeps a throwing recorder away from a routed request', async () => {
    const coder = await startStub('coder');
    const proxy = buildProxyServer({
      vllmBaseUrl: 'http://127.0.0.1:1',
      modelRoutes: new Map([['coder', coder.url]]),
      keyHmacSecret: 'r'.repeat(32),
      recorder: {
        record() {
          throw new Error('recorder bug');
        },
      },
    });
    cleanups.push(() => proxy.close());
    const url = await proxy.listen({ host: '127.0.0.1', port: 0 });
    const response = await post(`${url}/v1/chat/completions`, chat('coder'));
    expect(response.status).toBe(200);
    await response.text();
    await delay(0);
  });
});

describe('path checks', () => {
  it.each(['/metrics', '/v1/../metrics', '/v1/%2e%2e/metrics'])(
    'still refuse %s, whatever the body names',
    async (path) => {
      const { main, coder, url } = await twoBackends();
      const { hostname, port } = new URL(url);
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          { hostname, port, path, method: 'POST', headers: JSON_HEADERS },
          (res) => {
            res.resume();
            resolve(res.statusCode!);
          },
        );
        req.on('error', reject);
        req.end(chat('nl-sql'));
      });
      expect(status).toBe(404);
      expect([reached(main.stub), reached(coder.stub)]).toEqual([0, 0]);
    },
  );
});
