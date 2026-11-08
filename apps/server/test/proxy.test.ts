import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import {
  createServer as createTcpServer,
  type AddressInfo,
  type Server as TcpServer,
  type Socket,
} from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { createDb, type Database } from '../src/db/index.js';
import { buildProxyServer } from '../src/proxy/index.js';
import {
  insertInto,
  RequestRecorder,
  type Recorder,
  type RequestRecord,
} from '../src/proxy/recorder.js';
import { createStubVllm, type StubVllm, type StubVllmOptions } from './stub-vllm.js';

const KEY = 'sk-very-secret-client-key';
const PROMPT = 'my-private-prompt-text';
const COMPLETION_WORD = 'Hello';
const SECRET = 'h'.repeat(32);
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

interface Harness {
  url: string;
  proxy: FastifyInstance;
  logs: string[];
}

async function startProxy(vllmBaseUrl: string, recorder: Recorder): Promise<Harness> {
  const logs: string[] = [];
  const proxy = buildProxyServer({
    vllmBaseUrl,
    keyHmacSecret: SECRET,
    recorder,
    logger: { level: 'trace', stream: { write: (line: string) => void logs.push(line) } },
  });
  cleanups.push(() => proxy.close());
  return { url: await proxy.listen({ host: '127.0.0.1', port: 0 }), proxy, logs };
}

async function startStub(options: StubVllmOptions = {}): Promise<{ stub: StubVllm; url: string }> {
  const stub = createStubVllm({ apiKeys: [KEY], chunkDelayMs: 0, completionTokens: 4, ...options });
  cleanups.push(() => stub.app.close());
  return { stub, url: await stub.app.listen({ host: '127.0.0.1', port: 0 }) };
}

interface Captured {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

// An upstream with exact, scripted bytes, for proving nothing changes on the way through.
async function startScripted(
  respond: (captured: Captured, res: ServerResponse) => void | Promise<void>,
): Promise<{ url: string; seen: Captured[]; server: Server }> {
  const seen: Captured[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const captured = {
        method: req.method!,
        url: req.url!,
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      seen.push(captured);
      void respond(captured, res);
    });
  });
  cleanups.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, server };
}

function chatBody(extra: object = {}): string {
  return JSON.stringify({
    model: 'stub-model',
    messages: [{ role: 'user', content: PROMPT }],
    ...extra,
  });
}

function post(url: string, body: string | Buffer, headers: Record<string, string> = JSON_HEADERS) {
  return fetch(url, { method: 'POST', headers, body });
}

// Sends the path exactly as written, because fetch would normalise it first.
function rawGet(base: string, path: string): Promise<number> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname, port, path, method: 'GET' }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on('error', reject);
    req.end();
  });
}

function normalise(text: string): string {
  return text.replace(/"id":"[^"]+"/g, '"id":"X"').replace(/"created":\d+/g, '"created":0');
}

const sseHeaders = { 'content-type': 'text/event-stream; charset=utf-8' };
const token = (text: string, finish: string | null = null) =>
  `data: {"id":"a","object":"chat.completion.chunk","model":"stub-model","choices":[{"index":0,"delta":{"content":"${text}"},"finish_reason":${JSON.stringify(finish)}}]}\n\n`;
const usageChunk =
  'data: {"id":"a","object":"chat.completion.chunk","model":"stub-model","choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}}\n\n';

describe('non-streaming', () => {
  it('forwards request and response bytes unchanged and records usage', async () => {
    const requestBytes = Buffer.from(
      `{ "model":"stub-model",  "seed": 12345678901234567890, "messages": [{"role":"user","content":"${PROMPT}"}], "temperature": 1.0 }\n`,
    );
    const responseBytes = Buffer.from(
      `{"model":"served-id",  "choices":[{"finish_reason":"length"}], "usage":{"prompt_tokens":5,"completion_tokens":6,"total_tokens":11,"prompt_tokens_details":{"cached_tokens":2}}}\n`,
    );
    const upstream = await startScripted((_seen, res) => {
      res.writeHead(201, {
        'content-type': 'application/json',
        'x-custom': 'kept',
        'content-length': responseBytes.length,
      });
      res.end(responseBytes);
    });
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(upstream.url, recorder);

    const response = await post(`${url}/v1/chat/completions?a=1&b=%20x`, requestBytes);

    expect(response.status).toBe(201);
    expect(response.headers.get('x-custom')).toBe('kept');
    expect(Buffer.from(await response.arrayBuffer()).equals(responseBytes)).toBe(true);
    const seen = upstream.seen[0]!;
    expect(seen.body.equals(requestBytes)).toBe(true);
    expect(seen.url).toBe('/v1/chat/completions?a=1&b=%20x');
    expect(seen.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(recorder.rows[0]).toMatchObject({
      endpoint: '/v1/chat/completions',
      model: 'stub-model',
      status: 201,
      stream: false,
      prompt_tokens: 5,
      completion_tokens: 6,
      cached_tokens: 2,
      ttft_ms: null,
      finish_reason: 'length',
    });
    expect(recorder.rows[0]!.requested_at).toBeInstanceOf(Date);
    expect(recorder.rows[0]!.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it.each([
    ['/v1/chat/completions', chatBody()],
    ['/v1/completions', JSON.stringify({ model: 'stub-model', prompt: PROMPT })],
  ])('matches talking to the stub directly on %s', async (path, body) => {
    const { stub, url: stubUrl } = await startStub();
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(stubUrl, recorder);
    const direct = await (await post(`${stubUrl}${path}`, body)).text();
    const proxied = await post(`${url}${path}`, body);
    expect(normalise(await proxied.text())).toBe(normalise(direct));
    expect(stub.requests).toHaveLength(2);
    expect(recorder.rows[0]).toMatchObject({ completion_tokens: 4, finish_reason: 'stop' });
  });

  it('forwards bodies above Fastify default limit', async () => {
    const { url: stubUrl } = await startStub();
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(stubUrl, recorder);
    const big = JSON.stringify({
      messages: [{ role: 'user', content: 'x'.repeat(5 * 1024 * 1024) }],
    });
    const response = await post(`${url}/v1/chat/completions`, big);
    expect(response.status).toBe(200);
    await response.text();
  });

  it('forwards an oversized response and records null tokens', async () => {
    const big = JSON.stringify({
      padding: 'x'.repeat(5 * 1024 * 1024),
      usage: { prompt_tokens: 1 },
    });
    const upstream = await startScripted((_seen, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(big);
    });
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(upstream.url, recorder);
    const response = await post(`${url}/v1/embeddings`, '{"model":"m"}');
    expect(await response.text()).toBe(big);
    expect(recorder.rows[0]).toMatchObject({ model: 'm', prompt_tokens: null });
  });

  it('forwards GET /v1/models', async () => {
    const { url: stubUrl } = await startStub();
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(stubUrl, recorder);
    const response = await fetch(`${url}/v1/models`, {
      headers: { authorization: `Bearer ${KEY}` },
    });
    expect(((await response.json()) as { data: { id: string }[] }).data[0]!.id).toBe('stub-model');
    expect(recorder.rows[0]).toMatchObject({ endpoint: '/v1/models', status: 200, stream: false });
  });
});

describe('streaming', () => {
  it('leaves request and response bytes alone when the client asked for usage', async () => {
    const requestBytes = Buffer.from(
      chatBody({ stream: true, stream_options: { include_usage: true } }),
    );
    const parts = [
      token('héllo').slice(0, 40),
      token('héllo').slice(40),
      token('!', 'stop'),
      usageChunk,
      'data: [DONE]\n\n',
    ];
    const upstream = await startScripted(async (_seen, res) => {
      res.writeHead(200, sseHeaders);
      for (const part of parts) {
        res.write(part);
        await delay(2);
      }
      res.end();
    });
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(upstream.url, recorder);

    const response = await post(`${url}/v1/chat/completions`, requestBytes);

    expect(response.headers.get('content-type')).toBe(sseHeaders['content-type']);
    expect(await response.text()).toBe(parts.join(''));
    expect(upstream.seen[0]!.body.equals(requestBytes)).toBe(true);
    expect(recorder.rows[0]).toMatchObject({
      stream: true,
      status: 200,
      prompt_tokens: 7,
      completion_tokens: 2,
      cached_tokens: null,
      finish_reason: 'stop',
    });
    expect(recorder.rows[0]!.ttft_ms).not.toBeNull();
  });

  it('injects usage and strips only its chunk when the client did not ask', async () => {
    const parts = [token('a'), token('b', 'stop'), usageChunk, 'data: [DONE]\n\n'];
    const upstream = await startScripted((_seen, res) => {
      res.writeHead(200, sseHeaders);
      res.end(parts.join(''));
    });
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(upstream.url, recorder);

    const response = await post(`${url}/v1/chat/completions`, chatBody({ stream: true }));

    expect(await response.text()).toBe([parts[0], parts[1], parts[3]].join(''));
    expect(JSON.parse(upstream.seen[0]!.body.toString()).stream_options).toEqual({
      include_usage: true,
    });
    expect(recorder.rows[0]).toMatchObject({ prompt_tokens: 7, completion_tokens: 2 });
  });

  it.each([
    ['/v1/chat/completions', chatBody({ stream: true })],
    ['/v1/chat/completions', chatBody({ stream: true, stream_options: { include_usage: true } })],
    ['/v1/completions', JSON.stringify({ model: 'stub-model', prompt: PROMPT, stream: true })],
    [
      '/v1/completions',
      JSON.stringify({
        model: 'stub-model',
        prompt: PROMPT,
        stream: true,
        stream_options: { include_usage: true },
      }),
    ],
    [
      '/v1/chat/completions',
      chatBody({ stream: true, stream_options: { continuous_usage_stats: true } }),
    ],
  ])('matches talking to the stub directly on %s with %s', async (path, body) => {
    const { url: stubUrl } = await startStub();
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(stubUrl, recorder);
    const direct = await (await post(`${stubUrl}${path}`, body)).text();
    const proxied = await (await post(`${url}${path}`, body)).text();
    expect(normalise(proxied)).toBe(normalise(direct));
    expect(recorder.rows[0]).toMatchObject({
      stream: true,
      completion_tokens: 4,
      finish_reason: 'stop',
      model: 'stub-model',
    });
    expect(recorder.rows[0]!.prompt_tokens).toBeGreaterThan(0);
  });

  it('delivers each event while the upstream is still generating', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const upstream = await startScripted(async (_seen, res) => {
      res.writeHead(200, sseHeaders);
      res.write(token('first'));
      await held;
      res.end(`${usageChunk}data: [DONE]\n\n`);
    });
    const { url } = await startProxy(upstream.url, new MemoryRecorder());
    const response = await post(`${url}/v1/chat/completions`, chatBody({ stream: true }));
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(Buffer.from(first.value!).toString()).toBe(token('first'));
    release();
    await reader.cancel();
  });

  it('records cached tokens when vLLM reports them', async () => {
    const { url: stubUrl } = await startStub({ promptTokensDetails: true, cachedTokens: 2 });
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(stubUrl, recorder);
    await (await post(`${url}/v1/chat/completions`, chatBody({ stream: true }))).text();
    expect(recorder.rows[0]!.cached_tokens).toBe(2);
  });

  describe('vLLM 0.33 wire format', () => {
    const keepAlive = ': keep-alive\n\n';
    const reasoning = (text: string) =>
      `data: {"id":"a","object":"chat.completion.chunk","model":"stub-model","choices":[{"index":0,"delta":{"reasoning":"${text}"},"finish_reason":null}]}\n\n`;
    // As 0.33 sends it: new detail fields, plus metrics and system_fingerprint on the chunk.
    const usage033 =
      'data: {"id":"a","object":"chat.completion.chunk","model":"stub-model","choices":[],"usage":{"prompt_tokens":7,"total_tokens":12,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":4,"created_cache_tokens":0,"multimodal_tokens":null},"completion_tokens_details":{"reasoning_tokens":3}},"system_fingerprint":null,"metrics":{"time_to_first_token_ms":12.5,"generation_time_ms":40.0,"queue_time_ms":0.1,"mean_itl_ms":5.0,"tokens_per_second":120.0,"speculative_decoding":null}}\n\n';

    it('passes keep-alive comments through unchanged and never counts them as a token', async () => {
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const parts = [
        keepAlive,
        token('a'),
        keepAlive,
        token('b', 'stop'),
        usageChunk,
        'data: [DONE]\n\n',
      ];
      const upstream = await startScripted(async (_seen, res) => {
        res.writeHead(200, sseHeaders);
        res.write(parts[0]);
        await held;
        res.end(parts.slice(1).join(''));
      });
      const recorder = new MemoryRecorder();
      const { url } = await startProxy(upstream.url, recorder);
      const sentAt = performance.now();
      const response = await post(`${url}/v1/chat/completions`, chatBody({ stream: true }));
      const reader = response.body!.getReader();
      // The comment arrives on its own, so it was not held back waiting for a token.
      expect(Buffer.from((await reader.read()).value!).toString()).toBe(keepAlive);
      await delay(150);
      release();
      let rest = '';
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        rest += Buffer.from(chunk.value).toString();
      }
      // Stripped of the injected usage chunk only. Both comments survive in place.
      expect(keepAlive + rest).toBe([parts[0], parts[1], parts[2], parts[3], parts[5]].join(''));
      await expect.poll(() => recorder.rows.length).toBe(1);
      expect(recorder.rows[0]).toMatchObject({ prompt_tokens: 7, completion_tokens: 2 });
      // Timed from the first real token after the hold, not from the comment.
      expect(recorder.rows[0]!.ttft_ms).toBeGreaterThanOrEqual(140);
      expect(performance.now() - sentAt).toBeGreaterThanOrEqual(140);
    });

    it('strips the injected usage chunk with its 0.33 fields, and reads cached tokens', async () => {
      const parts = [token('a', 'stop'), usage033, 'data: [DONE]\n\n'];
      const upstream = await startScripted((_seen, res) => {
        res.writeHead(200, sseHeaders);
        res.end(parts.join(''));
      });
      const recorder = new MemoryRecorder();
      const { url } = await startProxy(upstream.url, recorder);
      const response = await post(`${url}/v1/chat/completions`, chatBody({ stream: true }));
      expect(await response.text()).toBe(parts[0]! + parts[2]!);
      await expect.poll(() => recorder.rows.length).toBe(1);
      expect(recorder.rows[0]).toMatchObject({
        prompt_tokens: 7,
        completion_tokens: 5,
        cached_tokens: 4,
      });
    });

    it('keeps the 0.33 usage chunk when the client asked for usage', async () => {
      const parts = [token('a', 'stop'), usage033, 'data: [DONE]\n\n'];
      const upstream = await startScripted((_seen, res) => {
        res.writeHead(200, sseHeaders);
        res.end(parts.join(''));
      });
      const { url } = await startProxy(upstream.url, new MemoryRecorder());
      const body = chatBody({ stream: true, stream_options: { include_usage: true } });
      expect(await (await post(`${url}/v1/chat/completions`, body)).text()).toBe(parts.join(''));
    });

    it('times TTFT from the first reasoning delta, not the first answer token', async () => {
      const upstream = await startScripted(async (_seen, res) => {
        res.writeHead(200, sseHeaders);
        await delay(50);
        res.write(reasoning('hmm'));
        await delay(300);
        res.end(`${token('a', 'stop')}${usageChunk}data: [DONE]\n\n`);
      });
      const recorder = new MemoryRecorder();
      const { url } = await startProxy(upstream.url, recorder);
      await (await post(`${url}/v1/chat/completions`, chatBody({ stream: true }))).text();
      await expect.poll(() => recorder.rows.length).toBe(1);
      const { ttft_ms: ttft, duration_ms: duration } = recorder.rows[0]!;
      expect(ttft).toBeGreaterThanOrEqual(40);
      expect(ttft).toBeLessThan(250);
      expect(duration).toBeGreaterThanOrEqual(340);
    });

    it('matches talking to a 0.33 stub directly, with reasoning, keep-alives and metrics', async () => {
      const { url: stubUrl } = await startStub({
        reasoningTokens: 3,
        keepAlive: true,
        requestMetrics: true,
        promptTokensDetails: true,
        cachedTokens: 2,
      });
      const recorder = new MemoryRecorder();
      const { url } = await startProxy(stubUrl, recorder);
      const body = chatBody({ stream: true });
      const direct = await (await post(`${stubUrl}/v1/chat/completions`, body)).text();
      const proxied = await (await post(`${url}/v1/chat/completions`, body)).text();
      expect(normalise(proxied)).toBe(normalise(direct));
      expect(proxied).toContain(': keep-alive');
      expect(proxied).not.toContain('"metrics"');
      await expect.poll(() => recorder.rows.length).toBe(1);
      expect(recorder.rows[0]).toMatchObject({ completion_tokens: 7, cached_tokens: 2 });
      expect(recorder.rows[0]!.ttft_ms).not.toBeNull();
    });
  });

  it('does not touch streams on other endpoints', async () => {
    const requestBytes = Buffer.from('{"model":"m","stream":true}');
    const upstream = await startScripted((_seen, res) => {
      res.writeHead(200, sseHeaders);
      res.end('data: {"type":"x"}\n\n');
    });
    const { url } = await startProxy(upstream.url, new MemoryRecorder());
    const response = await post(`${url}/v1/responses`, requestBytes);
    expect(await response.text()).toBe('data: {"type":"x"}\n\n');
    expect(upstream.seen[0]!.body.equals(requestBytes)).toBe(true);
  });
});

describe('non-JSON bodies', () => {
  it('passes multipart audio untouched and records null tokens', async () => {
    const boundary = 'XBOUNDARYX';
    const multipart = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\n\r\n`,
      ),
      Buffer.from(Array.from({ length: 70_000 }, (_, index) => index % 256)),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const upstream = await startScripted((_seen, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"text":"transcribed","usage":{"prompt_tokens":9}}');
    });
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(upstream.url, recorder);

    const response = await post(`${url}/v1/audio/transcriptions`, multipart, {
      authorization: `Bearer ${KEY}`,
      'content-type': `multipart/form-data; boundary=${boundary}`,
    });

    expect(await response.text()).toContain('transcribed');
    const seen = upstream.seen[0]!;
    expect(seen.body.equals(multipart)).toBe(true);
    expect(seen.headers['content-type']).toBe(`multipart/form-data; boundary=${boundary}`);
    expect(recorder.rows[0]).toMatchObject({
      endpoint: '/v1/audio/transcriptions',
      model: null,
      stream: false,
      prompt_tokens: null,
      completion_tokens: null,
      cached_tokens: null,
    });
  });

  it('passes a chunked upload through', async () => {
    const upstream = await startScripted((_seen, res) => void res.end('{}'));
    const { url } = await startProxy(upstream.url, new MemoryRecorder());
    const { hostname, port } = new URL(url);
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname,
          port,
          path: '/v1/audio/translations',
          method: 'POST',
          headers: { 'content-type': 'audio/wav', 'transfer-encoding': 'chunked' },
        },
        (res) => {
          res.resume();
          res.on('end', resolve);
        },
      );
      req.on('error', reject);
      req.write('part-one-');
      req.end('part-two');
    });
    expect(upstream.seen[0]!.body.toString()).toBe('part-one-part-two');
  });

  it('forwards malformed JSON for vLLM to reject', async () => {
    const upstream = await startScripted((_seen, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end('{"error":{"code":400}}');
    });
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(upstream.url, recorder);
    const response = await post(`${url}/v1/chat/completions`, `{"prompt":"${PROMPT}`);
    expect(response.status).toBe(400);
    expect(upstream.seen[0]!.body.toString()).toBe(`{"prompt":"${PROMPT}`);
    expect(recorder.rows[0]).toMatchObject({ status: 400, model: null, prompt_tokens: null });
  });
});

describe('failures', () => {
  it('breaks the client connection when vLLM breaks mid-stream', async () => {
    const { url: stubUrl } = await startStub();
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(stubUrl, recorder);
    const response = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'x-stub-fault': 'disconnect' },
      body: chatBody({ stream: true }),
    });
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow();
    await expect.poll(() => recorder.rows.length).toBe(1);
    expect(recorder.rows[0]).toMatchObject({
      status: 200,
      stream: true,
      prompt_tokens: null,
      completion_tokens: null,
      finish_reason: 'upstream_disconnect',
    });
  });

  it('aborts upstream when the client disconnects and records null tokens', async () => {
    const { stub, url: stubUrl } = await startStub({ completionTokens: 5000 });
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(stubUrl, recorder);
    const controller = new AbortController();
    const response = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'x-stub-chunk-delay-ms': '5' },
      body: chatBody({ stream: true }),
      signal: controller.signal,
    });
    const reader = response.body!.getReader();
    await reader.read();
    await reader.read();
    controller.abort();

    await expect.poll(() => stub.requests[0]!.outcome, { timeout: 3000 }).toBe('client_abort');
    await expect.poll(() => recorder.rows.length).toBe(1);
    expect(recorder.rows[0]).toMatchObject({
      status: 200,
      prompt_tokens: null,
      completion_tokens: null,
      cached_tokens: null,
      finish_reason: 'aborted',
    });
    expect(recorder.rows[0]!.model).toBe('stub-model');
  });

  it('aborts upstream when the client leaves before vLLM has responded', async () => {
    let upstreamClosed = false;
    const upstream = await startScripted((_seen, res) => {
      res.on('close', () => {
        upstreamClosed = true;
      });
    });
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(upstream.url, recorder);
    const controller = new AbortController();
    const pending = fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: chatBody(),
      signal: controller.signal,
    });
    await expect.poll(() => upstream.seen.length).toBe(1);
    controller.abort();
    await expect(pending).rejects.toThrow();
    await expect.poll(() => upstreamClosed).toBe(true);
    await expect.poll(() => recorder.rows.length).toBe(1);
    expect(recorder.rows[0]).toMatchObject({ status: null, finish_reason: 'aborted' });
  });

  it.each([429, 500, 503])('passes an upstream %i through unchanged', async (status) => {
    const { url: stubUrl } = await startStub();
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(stubUrl, recorder);
    const headers = { ...JSON_HEADERS, 'x-stub-fault': `error-${status}` };
    const direct = await post(
      `${stubUrl}/v1/chat/completions`,
      chatBody({ stream: true }),
      headers,
    );
    const proxied = await post(`${url}/v1/chat/completions`, chatBody({ stream: true }), headers);
    expect(proxied.status).toBe(status);
    expect(await proxied.text()).toBe(await direct.text());
    expect(recorder.rows[0]).toMatchObject({ status, stream: true, prompt_tokens: null });
  });

  it('passes a 401 through without judging the key itself', async () => {
    const { url: stubUrl } = await startStub();
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(stubUrl, recorder);
    const response = await post(`${url}/v1/chat/completions`, chatBody(), {
      authorization: 'Bearer wrong',
      'content-type': 'application/json',
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(recorder.rows[0]!.key_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('records an error event inside a 200 stream', async () => {
    const { url: stubUrl } = await startStub();
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(stubUrl, recorder);
    const response = await post(`${url}/v1/chat/completions`, chatBody({ stream: true }), {
      ...JSON_HEADERS,
      'x-stub-fault': 'stream-error',
    });
    expect(await response.text()).toContain('Injected stream error');
    expect(recorder.rows[0]).toMatchObject({ status: 200, finish_reason: 'error' });
  });

  it.each([['connection refused', 'http://127.0.0.1:1']])(
    'answers 502 on %s',
    async (_name, upstreamUrl) => {
      const recorder = new MemoryRecorder();
      const { url } = await startProxy(upstreamUrl, recorder);
      const response = await post(`${url}/v1/chat/completions`, chatBody());
      expect(response.status).toBe(502);
      expect(((await response.json()) as { error: { code: number } }).error.code).toBe(502);
      expect(recorder.rows[0]).toMatchObject({ status: 502, finish_reason: 'upstream_error' });
    },
  );

  it('answers 502 when vLLM drops the connection before responding', async () => {
    const { url: stubUrl } = await startStub();
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(stubUrl, recorder);
    const response = await post(`${url}/v1/chat/completions`, chatBody(), {
      ...JSON_HEADERS,
      'x-stub-fault': 'drop',
    });
    expect(response.status).toBe(502);
    expect(recorder.rows[0]!.finish_reason).toBe('upstream_error');
  });
});

describe('inference comes first', () => {
  // Generous for a same-machine round trip, and far below the 5 second connection timeout.
  const UNDELAYED_MS = 1000;

  async function assertServes(recorder: Recorder): Promise<void> {
    const { url: stubUrl } = await startStub();
    const { url } = await startProxy(stubUrl, recorder);
    for (const stream of [false, true]) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const started = performance.now();
        const response = await post(`${url}/v1/chat/completions`, chatBody({ stream }));
        const text = await response.text();
        expect(response.status).toBe(200);
        expect(text).toContain(stream ? 'data: [DONE]' : 'chat.completion');
        expect(performance.now() - started).toBeLessThan(UNDELAYED_MS);
      }
    }
  }

  it('serves when the recorder throws', async () => {
    let calls = 0;
    await assertServes({
      record() {
        calls += 1;
        throw new Error('recorder bug');
      },
    });
    expect(calls).toBe(6);
  });

  it('serves when Postgres refuses connections', async () => {
    const db = createDb('postgres://u:p@127.0.0.1:1/none', () => {}) as Kysely<Database>;
    cleanups.push(() => db.destroy());
    const recorder = new RequestRecorder({
      insert: insertInto(db),
      log: { info: () => {}, warn: () => {} },
      flushIntervalMs: 5,
    });
    await assertServes(recorder);
    await delay(50);
    expect(recorder.queued).toBeGreaterThan(0);
  });

  it('serves when Postgres accepts connections and never answers', async () => {
    const sockets: Socket[] = [];
    const hung: TcpServer = createTcpServer((socket) => sockets.push(socket));
    await new Promise<void>((resolve) => hung.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => hung.close(resolve));
    });
    const { port } = hung.address() as AddressInfo;
    const db = createDb(`postgres://u:p@127.0.0.1:${port}/none`, () => {}) as Kysely<Database>;
    const recorder = new RequestRecorder({
      insert: insertInto(db),
      log: { info: () => {}, warn: () => {} },
      flushIntervalMs: 5,
    });
    await assertServes(recorder);
    void db.destroy();
  });

  it('serves and counts drops when the queue is full', async () => {
    const recorder = new RequestRecorder({
      insert: () => new Promise(() => {}),
      log: { info: () => {}, warn: () => {} },
      maxQueue: 1,
      batchSize: 100,
      flushIntervalMs: 60_000,
    });
    await assertServes(recorder);
    expect(recorder.dropped).toBe(5);
  });
});

describe('attribution', () => {
  it('forwards Authorization as received and stores only a keyed hash', async () => {
    const upstream = await startScripted((_seen, res) => void res.end('{}'));
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(upstream.url, recorder);
    await post(`${url}/v1/chat/completions`, chatBody(), {
      authorization: `bEaReR ${KEY}`,
      'content-type': 'application/json',
    });
    expect(upstream.seen[0]!.headers.authorization).toBe(`bEaReR ${KEY}`);
    expect(recorder.rows[0]!.key_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(recorder.rows[0]!.key_hash).not.toContain(KEY);
  });

  it('records requests with no key as anonymous', async () => {
    const upstream = await startScripted((_seen, res) => void res.end('{}'));
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(upstream.url, recorder);
    await post(`${url}/v1/chat/completions`, chatBody(), { 'content-type': 'application/json' });
    expect(upstream.seen[0]!.headers.authorization).toBeUndefined();
    expect(recorder.rows[0]!.key_hash).toBe('anonymous');
  });

  it('falls back to the model vLLM reports when the client named none', async () => {
    const upstream = await startScripted((_seen, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"model":"served-id","choices":[]}');
    });
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(upstream.url, recorder);
    await (await post(`${url}/v1/chat/completions`, '{"messages":[]}')).text();
    expect(recorder.rows[0]!.model).toBe('served-id');
  });

  it('cleans and caps a client-supplied model name', async () => {
    const upstream = await startScripted((_seen, res) => {
      res.writeHead(500);
      res.end();
    });
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(upstream.url, recorder);
    await post(`${url}/v1/chat/completions`, JSON.stringify({ model: `a\0b${'c'.repeat(1000)}` }));
    expect(recorder.rows[0]!.model).toBe(`ab${'c'.repeat(254)}`);
  });
});

describe('reachability', () => {
  it.each([
    '/metrics',
    '/health',
    '/version',
    '/',
    '/v1',
    '/v1/../metrics',
    '/v1/x/../../metrics',
    '/v1/%2e%2e/metrics',
    '/v1/%2E%2E/health',
    '/v1/..%2fmetrics',
    '/v1/..%5cmetrics',
    '/v1/%zz',
    '//127.0.0.1:1/v1/models',
    'http://127.0.0.1:1/v1/models',
  ])('never forwards %s', async (path) => {
    const upstream = await startScripted((_seen, res) => void res.end('reached'));
    const recorder = new MemoryRecorder();
    const { url } = await startProxy(upstream.url, recorder);
    const status = await rawGet(url, path);
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
    expect(upstream.seen).toEqual([]);
    expect(recorder.rows).toEqual([]);
  });

  it('does not forward hop-by-hop headers', async () => {
    const upstream = await startScripted((_seen, res) => void res.end('{}'));
    const { url } = await startProxy(upstream.url, new MemoryRecorder());
    await post(`${url}/v1/chat/completions`, chatBody(), {
      ...JSON_HEADERS,
      'proxy-authorization': 'Basic x',
      'x-keep': 'yes',
    });
    const { headers } = upstream.seen[0]!;
    expect(headers['proxy-authorization']).toBeUndefined();
    expect(headers['x-keep']).toBe('yes');
  });
});

describe('metadata only', () => {
  it('keeps prompts, completions and raw keys out of logs and rows on every path', async () => {
    const { url: stubUrl } = await startStub();
    const recorder = new MemoryRecorder();
    const { url, logs } = await startProxy(stubUrl, recorder);
    const down = await startProxy('http://127.0.0.1:1', recorder);
    const target = `${url}/v1/chat/completions`;

    await (await post(target, chatBody())).text();
    await (await post(target, chatBody({ stream: true }))).text();
    await (
      await post(`${url}/v1/completions`, JSON.stringify({ prompt: PROMPT, stream: true }))
    ).text();
    await (await post(target, `{"broken":"${PROMPT}`)).text();
    await (await post(target, chatBody(), { ...JSON_HEADERS, 'x-stub-fault': 'error-500' })).text();
    await (
      await post(target, chatBody({ stream: true }), {
        ...JSON_HEADERS,
        'x-stub-fault': 'stream-error',
      })
    ).text();
    await (await post(target, chatBody(), { ...JSON_HEADERS, 'x-stub-fault': 'drop' })).text();
    const broken = await post(target, chatBody({ stream: true }), {
      ...JSON_HEADERS,
      'x-stub-fault': 'disconnect',
    });
    await broken.text().catch(() => {});
    await (await post(`${down.url}/v1/chat/completions`, chatBody())).text();

    const controller = new AbortController();
    const aborted = await fetch(target, {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'x-stub-chunk-delay-ms': '20' },
      body: chatBody({ stream: true }),
      signal: controller.signal,
    });
    await aborted.body!.getReader().read();
    controller.abort();
    await expect.poll(() => recorder.rows.length, { timeout: 3000 }).toBe(10);

    const everything = JSON.stringify(recorder.rows) + logs.join('') + down.logs.join('');
    expect(everything).not.toContain(PROMPT);
    expect(everything).not.toContain(KEY);
    expect(everything).not.toContain(COMPLETION_WORD);
    expect(everything).not.toContain(' stub vLLM');
    // The paths above must have logged something, or the assertion proves nothing.
    expect(logs.join('')).toContain('upstream');
    expect(down.logs.join('')).toContain('request failed');
    // Passthrough never knows a managed key.
    expect(recorder.rows.every((row) => row.key_id === null)).toBe(true);
    expect(Object.keys(recorder.rows[0]!).sort()).toEqual(
      [
        'backend',
        'cached_tokens',
        'completion_tokens',
        'duration_ms',
        'endpoint',
        'finish_reason',
        'key_hash',
        'key_id',
        'model',
        'prompt_tokens',
        'requested_at',
        'status',
        'stream',
        'ttft_ms',
      ].sort(),
    );
  });
});
