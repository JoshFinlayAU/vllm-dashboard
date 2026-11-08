import { afterEach, describe, expect, it } from 'vitest';
import { createStubVllm, type StubVllm, type StubVllmOptions } from './stub-vllm.js';

const KEY = 'test-key';
const AUTH = { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };

interface ApiBody {
  object: string;
  model: string;
  choices: { finish_reason: string | null }[];
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details: unknown;
  };
  error: { code: number; param: string | null };
}

type ApiResponse = Omit<Response, 'json'> & { json(): Promise<ApiBody> };

let stub: StubVllm | undefined;

afterEach(async () => {
  await stub?.app.close();
  stub = undefined;
});

async function start(options: StubVllmOptions = {}): Promise<string> {
  stub = createStubVllm({ apiKeys: [KEY], chunkDelayMs: 0, ...options });
  return stub.app.listen({ host: '127.0.0.1', port: 0 });
}

function post(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<ApiResponse> {
  return fetch(url, {
    method: 'POST',
    headers: { ...AUTH, ...headers },
    body: JSON.stringify(body),
    signal: signal ?? null,
  }) as Promise<ApiResponse>;
}

function events(text: string): string[] {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map((event) => event.replace(/^data: /, ''));
}

async function metricValue(base: string, series: string): Promise<number> {
  const text = await (await fetch(`${base}/metrics`)).text();
  const line = text.split('\n').find((candidate) => candidate.startsWith(series));
  if (!line) throw new Error(`no series ${series}`);
  return Number(line.split(' ').at(-1));
}

const chat = { model: 'stub-model', messages: [{ role: 'user', content: 'hi there' }] };
const completion = { model: 'stub-model', prompt: 'hi there' };

describe('auth', () => {
  it('rejects a missing or wrong key on /v1 with the vLLM body', async () => {
    const base = await start();
    for (const headers of [
      {},
      { authorization: 'Bearer nope' },
      { authorization: `Basic ${KEY}` },
    ]) {
      const response = await fetch(`${base}/v1/models`, { headers });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'Unauthorized' });
    }
  });

  it('accepts any configured key, with a case-insensitive scheme', async () => {
    const base = await start({ apiKeys: [KEY, 'second'] });
    for (const authorization of [`bearer ${KEY}`, 'Bearer second']) {
      expect((await fetch(`${base}/v1/models`, { headers: { authorization } })).status).toBe(200);
    }
  });

  it('leaves non-/v1 paths open and auth off when no keys are set', async () => {
    const base = await start();
    expect((await fetch(`${base}/metrics`)).status).toBe(200);
    expect((await fetch(`${base}/health`)).status).toBe(200);
    await stub!.app.close();
    const open = await start({ apiKeys: [] });
    expect((await fetch(`${open}/v1/models`)).status).toBe(200);
  });
});

describe('non-streaming', () => {
  it.each([
    ['/v1/chat/completions', chat, 'chat.completion'],
    ['/v1/completions', completion, 'text_completion'],
  ])('%s returns usage', async (path, body, object) => {
    const base = await start({ completionTokens: 4 });
    const json = await (await post(`${base}${path}`, body)).json();
    expect(json.object).toBe(object);
    expect(json.choices[0]!.finish_reason).toBe('stop');
    expect(json.usage.completion_tokens).toBe(4);
    expect(json.usage.total_tokens).toBe(json.usage.prompt_tokens + 4);
  });

  it('honours max_tokens with finish_reason length', async () => {
    const base = await start();
    const json = await (
      await post(`${base}/v1/chat/completions`, { ...chat, max_tokens: 2 })
    ).json();
    expect(json.choices[0]!.finish_reason).toBe('length');
    expect(json.usage.completion_tokens).toBe(2);
  });

  it('reports cached tokens only when prompt tokens details are enabled', async () => {
    const base = await start({ cachedTokens: 2 });
    const off = await (await post(`${base}/v1/chat/completions`, chat)).json();
    expect(off.usage.prompt_tokens_details).toBeNull();
    await stub!.app.close();
    const on = await start({ cachedTokens: 2, promptTokensDetails: true });
    const json = await (await post(`${on}/v1/chat/completions`, chat)).json();
    expect(json.usage.prompt_tokens_details).toEqual({
      cached_tokens: 2,
      created_cache_tokens: 0,
      multimodal_tokens: null,
    });
  });

  it('accepts aliases, lists them, and always answers with the first name', async () => {
    const base = await start({ model: 'main', aliases: ['alias-1'] });
    const json = await (
      await post(`${base}/v1/chat/completions`, { ...chat, model: 'alias-1' })
    ).json();
    expect(json.model).toBe('main');
    const models = await fetch(`${base}/v1/models`, { headers: AUTH });
    const body = (await models.json()) as { data: { id: string }[] };
    expect(body.data.map((entry) => entry.id)).toEqual(['main', 'alias-1']);
  });

  it('rejects an unknown model and bad stream_options like vLLM', async () => {
    const base = await start();
    const unknown = await post(`${base}/v1/chat/completions`, { ...chat, model: 'other' });
    expect(unknown.status).toBe(404);
    expect((await unknown.json()).error).toEqual({
      message: 'The model `other` does not exist.',
      type: 'NotFoundError',
      param: 'model',
      code: 404,
    });
    const bad = await post(`${base}/v1/chat/completions`, {
      ...chat,
      stream_options: { include_usage: true },
    });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error.param).toBe('stream_options');
  });
});

describe('streaming', () => {
  it('streams reasoning before content, counting it as completion tokens', async () => {
    const base = await start({ completionTokens: 2, reasoningTokens: 3 });
    const text = await (
      await post(`${base}/v1/chat/completions`, {
        ...chat,
        stream: true,
        stream_options: { include_usage: true },
      })
    ).text();
    const chunks = events(text)
      .filter((event) => event !== '[DONE]')
      .map((event) => JSON.parse(event) as { choices: { delta: Record<string, string> }[] });
    const deltas = chunks.flatMap((chunk) => chunk.choices.map((choice) => choice.delta));
    expect(deltas.map((delta) => Object.keys(delta).join())).toEqual([
      'role,content',
      'reasoning',
      'reasoning',
      'reasoning',
      'content',
      'content',
    ]);
    const final = chunks.at(-1) as unknown as Record<string, unknown>;
    expect(final).toMatchObject({
      choices: [],
      system_fingerprint: null,
      metrics: null,
      usage: { completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 3 } },
    });
  });

  it('fills per-request metrics on the final chunk when asked', async () => {
    const base = await start({ requestMetrics: true });
    const text = await (
      await post(`${base}/v1/chat/completions`, {
        ...chat,
        stream: true,
        stream_options: { include_usage: true },
      })
    ).text();
    const final = JSON.parse(events(text).at(-2)!) as { metrics: Record<string, unknown> };
    expect(Object.keys(final.metrics)).toContain('time_to_first_token_ms');
  });

  it('writes keep-alive comments between chunks when enabled, and none by default', async () => {
    const on = await start({ keepAlive: true, completionTokens: 2 });
    const body = { ...chat, stream: true };
    expect(await (await post(`${on}/v1/chat/completions`, body)).text()).toContain(
      ': keep-alive\n\n',
    );
    await stub!.app.close();
    const off = await start({ completionTokens: 2 });
    expect(await (await post(`${off}/v1/chat/completions`, body)).text()).not.toContain(
      'keep-alive',
    );
  });

  it('puts reasoning on the non-streaming message', async () => {
    const base = await start({ reasoningTokens: 2 });
    const json = await (await post(`${base}/v1/chat/completions`, chat)).json();
    expect((json.choices[0] as unknown as { message: unknown }).message).toMatchObject({
      reasoning: ' think think',
    });
    expect(json.usage).toMatchObject({ completion_tokens_details: { reasoning_tokens: 2 } });
  });

  it.each([
    ['/v1/chat/completions', chat],
    ['/v1/completions', completion],
  ])('%s sends no usage chunk unless asked', async (path, body) => {
    const base = await start({ completionTokens: 3 });
    const response = await post(`${base}${path}`, { ...body, stream: true });
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const parts = events(await response.text());
    expect(parts.at(-1)).toBe('[DONE]');
    const chunks = parts.slice(0, -1).map((part) => JSON.parse(part));
    expect(chunks.every((chunk) => chunk.choices.length > 0)).toBe(true);
    expect(chunks.every((chunk) => !chunk.usage)).toBe(true);
    expect(chunks.at(-1).choices[0].finish_reason).toBe('stop');
  });

  it.each([
    ['/v1/chat/completions', chat],
    ['/v1/completions', completion],
  ])('%s appends an empty-choices usage chunk with include_usage', async (path, body) => {
    const base = await start({ completionTokens: 3 });
    const response = await post(`${base}${path}`, {
      ...body,
      stream: true,
      stream_options: { include_usage: true },
    });
    const parts = events(await response.text());
    expect(parts.at(-1)).toBe('[DONE]');
    const usageChunk = JSON.parse(parts.at(-2)!);
    expect(usageChunk.choices).toEqual([]);
    expect(usageChunk.usage.completion_tokens).toBe(3);
    expect(usageChunk.usage.total_tokens).toBe(usageChunk.usage.prompt_tokens + 3);
    expect(JSON.parse(parts.at(-3)!).choices[0].finish_reason).toBe('stop');
  });

  it('adds running usage with continuous_usage_stats', async () => {
    const base = await start({ completionTokens: 2 });
    const response = await post(`${base}/v1/chat/completions`, {
      ...chat,
      stream: true,
      stream_options: { include_usage: true, continuous_usage_stats: true },
    });
    const chunks = events(await response.text())
      .slice(0, -1)
      .map((part) => JSON.parse(part));
    expect(chunks.map((chunk) => chunk.usage.completion_tokens)).toEqual([0, 1, 2, 2]);
  });

  it('ignores continuous_usage_stats without include_usage, like vLLM', async () => {
    const base = await start({ completionTokens: 2 });
    const response = await post(`${base}/v1/chat/completions`, {
      ...chat,
      stream: true,
      stream_options: { continuous_usage_stats: true },
    });
    const chunks = events(await response.text())
      .slice(0, -1)
      .map((part) => JSON.parse(part));
    expect(chunks.every((chunk) => !chunk.usage)).toBe(true);
  });
});

describe('faults', () => {
  it('breaks the connection mid-stream with no usage or [DONE]', async () => {
    const base = await start();
    const response = await post(
      `${base}/v1/chat/completions`,
      { ...chat, stream: true, stream_options: { include_usage: true } },
      { 'x-stub-fault': 'disconnect' },
    );
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow();
    expect(stub!.requests[0]!.outcome).toBe('upstream_disconnect');
  });

  it('sends an error event then [DONE] on stream-error', async () => {
    const base = await start();
    const response = await post(
      `${base}/v1/chat/completions`,
      { ...chat, stream: true },
      { 'x-stub-fault': 'stream-error' },
    );
    expect(response.status).toBe(200);
    const parts = events(await response.text());
    expect(parts.at(-1)).toBe('[DONE]');
    expect(JSON.parse(parts.at(-2)!).error.code).toBe(500);
  });

  it.each([500, 503, 429])('returns an injected %i', async (status) => {
    const base = await start();
    const response = await post(`${base}/v1/chat/completions`, chat, {
      'x-stub-fault': `error-${status}`,
    });
    expect(response.status).toBe(status);
    expect((await response.json()).error.code).toBe(status);
  });

  it('drops the connection without responding', async () => {
    const base = await start();
    await expect(
      post(`${base}/v1/chat/completions`, chat, { 'x-stub-fault': 'drop' }),
    ).rejects.toThrow();
  });

  it('sees a client disconnect and stops generating', async () => {
    const base = await start({ completionTokens: 1000 });
    const controller = new AbortController();
    const response = await post(
      `${base}/v1/chat/completions`,
      { ...chat, stream: true },
      { 'x-stub-chunk-delay-ms': '5' },
      controller.signal,
    );
    await response.body!.getReader().read();
    controller.abort();
    await expect.poll(() => stub!.requests[0]!.outcome, { timeout: 2000 }).toBe('client_abort');
    const abortSeries =
      'vllm:request_success_total{engine="0",finished_reason="abort",model_name="stub-model"}';
    expect(await metricValue(base, abortSeries)).toBe(0);
    expect(await metricValue(base, 'vllm:num_requests_running')).toBe(0);
  });
});

describe('/metrics', () => {
  const base_ = 'engine="0",model_name="stub-model"';

  it('uses the v0.33.0 names, types and label order', async () => {
    const base = await start();
    const response = await fetch(`${base}/metrics`);
    expect(response.headers.get('content-type')).toContain('version=0.0.4');
    const text = await response.text();
    expect(text).toContain('# TYPE vllm:prompt_tokens_total counter');
    expect(text).toContain('# TYPE vllm:generation_tokens_total counter');
    expect(text).toContain('# TYPE vllm:kv_cache_usage_perc gauge');
    expect(text).toContain('# TYPE vllm:e2e_request_latency_seconds histogram');
    expect(text).toContain(`vllm:prompt_tokens_total{${base_}} 0.0`);
    expect(text).toMatch(/vllm:prompt_tokens_created\{.*\} \d\.\d+e\+09/);
    expect(text).toContain(
      'vllm:e2e_request_latency_seconds_bucket{engine="0",le="0.3",model_name="stub-model"} 0.0',
    );
    expect(text).toContain(`vllm:e2e_request_latency_seconds_count{${base_}} 0.0`);
    expect(text).not.toContain('vllm:gpu_cache_usage_perc');
    // Gone in 0.33.
    expect(text).not.toContain('vllm:prompt_tokens_recomputed');
  });

  it('includes the families new in 0.33 as sample output', async () => {
    const base = await start({ promptTokensDetails: true, cachedTokens: 2 });
    await (await post(`${base}/v1/chat/completions`, chat)).text();
    const text = await (await fetch(`${base}/metrics`)).text();
    expect(text).toContain('# TYPE vllm:num_requests_waiting_by_reason gauge');
    expect(text).toContain('# TYPE vllm:admission_rejections_total counter');
    expect(text).toContain('# TYPE vllm:tool_call_parser_invocations_total counter');
    expect(text).toContain('# TYPE vllm:request_num_preemptions histogram');
    expect(
      await metricValue(
        base,
        `vllm:prompt_tokens_cached_by_source_total{${base_},source="device"}`,
      ),
    ).toBe(2);
    expect(await (await fetch(`${base}/version`)).json()).toEqual({ version: '0.33.0' });
  });

  it('counts tokens from both modes', async () => {
    const base = await start({ completionTokens: 3 });
    const first = await (await post(`${base}/v1/chat/completions`, chat)).json();
    await (await post(`${base}/v1/chat/completions`, { ...chat, stream: true })).text();
    expect(await metricValue(base, `vllm:generation_tokens_total{${base_}}`)).toBe(6);
    expect(await metricValue(base, `vllm:prompt_tokens_total{${base_}}`)).toBe(
      first.usage.prompt_tokens * 2,
    );
    const stopSeries =
      'vllm:request_success_total{engine="0",finished_reason="stop",model_name="stub-model"}';
    expect(await metricValue(base, stopSeries)).toBe(2);
  });

  it('resets counters and can rename the model on restart', async () => {
    const base = await start({ completionTokens: 3 });
    await (await post(`${base}/v1/chat/completions`, chat)).text();
    stub!.restart({ model: 'new-model' });
    expect(
      await metricValue(base, 'vllm:generation_tokens_total{engine="0",model_name="new-model"}'),
    ).toBe(0);
    const stale = await post(`${base}/v1/chat/completions`, chat);
    expect(stale.status).toBe(404);
  });

  it('omits families to simulate a different vLLM version', async () => {
    const base = await start({ omitMetrics: ['vllm:kv_cache_usage_perc'] });
    expect(await (await fetch(`${base}/metrics`)).text()).not.toContain('vllm:kv_cache_usage_perc');
  });
});
