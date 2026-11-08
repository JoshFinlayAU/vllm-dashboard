// Fake vLLM for tests and local dev. Wire formats, auth and metric names follow the vLLM v0.33.0
// source (vllm/entrypoints/openai, vllm/entrypoints/serve and vllm/v1/metrics), which the live 35B
// runs. It was first written against v0.18.0, and the differences are noted where they matter. The
// /metrics text format follows prometheus_client's output.
//
// Send `x-stub-fault` on a /v1 request to inject a failure:
//   error-<status>  JSON error response with that HTTP status
//   drop            destroy the socket before responding
//   disconnect      stream: destroy the socket after two tokens. Non-stream: same as drop
//   stream-error    stream: 200, two tokens, then an error event and [DONE], as vLLM does
// Send `x-stub-chunk-delay-ms` to slow a stream down for one request.
import { randomUUID } from 'node:crypto';
import { STATUS_CODES, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fastify, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

const MAX_MODEL_LEN = 131072;
const TOKENS_BEFORE_FAULT = 2;
const REPLY_TOKENS = [
  'Hello',
  ' from',
  ' the',
  ' stub',
  ' vLLM',
  ' model',
  '.',
  ' It',
  ' works',
  '!',
];

export interface StubVllmOptions {
  // Empty disables auth, like vLLM started without --api-key.
  apiKeys?: string[];
  model?: string;
  // Further ids accepted for the model, like extra --served-model-name values. As in vLLM,
  // /v1/models lists them all and responses always carry the first name.
  aliases?: string[];
  completionTokens?: number;
  chunkDelayMs?: number;
  // Mirrors --enable-prompt-tokens-details.
  promptTokensDetails?: boolean;
  cachedTokens?: number;
  // Metric families to leave out of /metrics, to simulate another vLLM version.
  omitMetrics?: string[];
  // Chat only: thinking tokens streamed in delta.reasoning before the answer, as with
  // --reasoning-parser. They count in completion_tokens and completion_tokens_details.
  reasoningTokens?: number;
  // Writes `: keep-alive` comment events between stream chunks, as 0.33 does when a stream is idle
  // for its keep-alive interval. That interval is off by default, so real streams send none.
  keepAlive?: boolean;
  // Fills the per-request `metrics` object on the final usage chunk instead of leaving it null.
  requestMetrics?: boolean;
}

export type StubOutcome =
  'completed' | 'client_abort' | 'upstream_disconnect' | 'stream_error' | 'error';

export interface StubRequestRecord {
  endpoint: string;
  stream: boolean;
  authorization: string | undefined;
  streamOptions: unknown;
  outcome: StubOutcome;
}

export interface StubVllm {
  app: FastifyInstance;
  requests: StubRequestRecord[];
  // Simulates a vLLM restart: counters reset, and the served model ID may change.
  restart(options?: { model?: string }): void;
}

type FinishedReason = 'stop' | 'length' | 'abort' | 'error' | 'repetition';

interface CompletionBody {
  model?: string;
  messages?: unknown;
  prompt?: unknown;
  stream?: boolean;
  stream_options?: { include_usage?: boolean; continuous_usage_stats?: boolean } | null;
  max_tokens?: number;
  max_completion_tokens?: number;
}

function buildOneTwoFiveBuckets(max: number): number[] {
  const buckets: number[] = [];
  for (let scale = 1; ; scale *= 10) {
    for (const mantissa of [1, 2, 5]) {
      if (mantissa * scale > max) return buckets;
      buckets.push(mantissa * scale);
    }
  }
}

const TOKEN_BUCKETS = buildOneTwoFiveBuckets(MAX_MODEL_LEN);
const ITERATION_BUCKETS = [1, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384];
const N_BUCKETS = [1, 2, 5, 10, 20];
const TTFT_BUCKETS = [
  0.001, 0.005, 0.01, 0.02, 0.04, 0.06, 0.08, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, 20, 40, 80,
  160, 640, 2560,
];
const TOKEN_LATENCY_BUCKETS = [
  0.01, 0.025, 0.05, 0.075, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, 20, 40, 80,
];
const REQUEST_LATENCY_BUCKETS = [
  0.3, 0.5, 0.8, 1, 1.5, 2, 2.5, 5, 10, 15, 20, 30, 40, 50, 60, 120, 240, 480, 960, 1920, 7680,
];

const GAUGES = {
  'vllm:num_requests_running': 'Number of requests in model execution batches.',
  'vllm:num_requests_waiting': 'Number of requests waiting to be processed.',
  'vllm:kv_cache_usage_perc': 'KV-cache usage. 1 means 100 percent usage.',
};

const COUNTERS = {
  'vllm:prefix_cache_queries': 'Prefix cache queries, in terms of number of queried tokens.',
  'vllm:prefix_cache_hits': 'Prefix cache hits, in terms of number of cached tokens.',
  'vllm:external_prefix_cache_queries': 'External prefix cache queries from KV connector.',
  'vllm:external_prefix_cache_hits': 'External prefix cache hits from KV connector.',
  'vllm:mm_cache_queries': 'Multi-modal cache queries, in terms of number of queried items.',
  'vllm:mm_cache_hits': 'Multi-modal cache hits, in terms of number of cached items.',
  'vllm:num_preemptions': 'Cumulative number of preemption from the engine.',
  'vllm:prompt_tokens': 'Number of prefill tokens processed.',
  'vllm:prompt_tokens_cached': 'Number of cached prompt tokens (local + external).',
  'vllm:generation_tokens': 'Number of generation tokens processed.',
  'vllm:spec_decode_num_drafts': 'Number of spec decoding drafts.',
  'vllm:spec_decode_num_draft_tokens': 'Number of draft tokens.',
  'vllm:spec_decode_num_accepted_tokens': 'Number of accepted tokens.',
};
type CounterName = keyof typeof COUNTERS;

const HISTOGRAMS = {
  'vllm:request_prompt_tokens': ['Number of prefill tokens processed.', TOKEN_BUCKETS],
  'vllm:request_generation_tokens': ['Number of generation tokens processed.', TOKEN_BUCKETS],
  'vllm:iteration_tokens_total': [
    'Histogram of number of tokens per engine_step.',
    ITERATION_BUCKETS,
  ],
  'vllm:request_max_num_generation_tokens': [
    'Histogram of maximum number of requested generation tokens.',
    TOKEN_BUCKETS,
  ],
  'vllm:request_params_n': ['Histogram of the n request parameter.', N_BUCKETS],
  'vllm:request_params_max_tokens': [
    'Histogram of the max_tokens request parameter.',
    TOKEN_BUCKETS,
  ],
  'vllm:time_to_first_token_seconds': [
    'Histogram of time to first token in seconds.',
    TTFT_BUCKETS,
  ],
  'vllm:inter_token_latency_seconds': [
    'Histogram of inter-token latency in seconds.',
    TOKEN_LATENCY_BUCKETS,
  ],
  'vllm:request_time_per_output_token_seconds': [
    'Histogram of time per output token in seconds.',
    TOKEN_LATENCY_BUCKETS,
  ],
  'vllm:e2e_request_latency_seconds': [
    'Histogram of e2e request latency in seconds.',
    REQUEST_LATENCY_BUCKETS,
  ],
  'vllm:request_queue_time_seconds': [
    'Histogram of time spent in WAITING phase for request.',
    REQUEST_LATENCY_BUCKETS,
  ],
  'vllm:request_inference_time_seconds': [
    'Histogram of time spent in RUNNING phase for request.',
    REQUEST_LATENCY_BUCKETS,
  ],
  'vllm:request_prefill_time_seconds': [
    'Histogram of time spent in PREFILL phase for request.',
    REQUEST_LATENCY_BUCKETS,
  ],
  'vllm:request_decode_time_seconds': [
    'Histogram of time spent in DECODE phase for request.',
    REQUEST_LATENCY_BUCKETS,
  ],
  'vllm:request_prefill_kv_computed_tokens': [
    'Histogram of new KV tokens computed during prefill (excluding cached tokens).',
    TOKEN_BUCKETS,
  ],
  // New in 0.33. Sample output only: the collector does not store it.
  'vllm:request_num_preemptions': [
    'Histogram of the number of times a request was preempted.',
    [1, 2, 3, 4, 5, 10, 20],
  ],
} satisfies Record<string, [string, number[]]>;
type HistogramName = keyof typeof HISTOGRAMS;

const CACHE_SOURCES = ['device', 'host', 'p2p', 'disk', 'external_unspecified'] as const;
const ADMISSION_REASONS = ['max_num_queued_reqs', 'max_num_queued_tokens'] as const;
const PROMPT_SOURCES = ['local_compute', 'local_cache_hit', 'external_kv_transfer'] as const;
const FINISHED_REASONS: FinishedReason[] = ['stop', 'length', 'abort', 'error', 'repetition'];

// Python float formatting as prometheus_client writes it: 5.0, 0.25, 1.794002858612058e+09.
function formatFloat(value: number): string {
  if (Math.abs(value) >= 1e9) return value.toExponential().replace(/e\+(\d)$/, 'e+0$1');
  return Number.isInteger(value) ? `${value}.0` : String(value);
}

class HistogramState {
  readonly counts: number[];
  sum = 0;
  total = 0;

  constructor(readonly buckets: number[]) {
    this.counts = buckets.map(() => 0);
  }

  observe(value: number): void {
    this.sum += value;
    this.total += 1;
    this.buckets.forEach((bucket, index) => {
      if (value <= bucket) this.counts[index]! += 1;
    });
  }
}

class StubMetrics {
  readonly createdAt = Date.now() / 1000;
  running = 0;
  readonly counters = new Map<CounterName, number>();
  readonly promptBySource = new Map<string, number>();
  readonly success = new Map<FinishedReason, number>();
  readonly histograms = new Map(
    Object.entries(HISTOGRAMS).map(([name, [, buckets]]) => [
      name as HistogramName,
      new HistogramState(buckets),
    ]),
  );

  add(name: CounterName, value: number): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + value);
  }

  observe(name: HistogramName, value: number): void {
    this.histograms.get(name)!.observe(value);
  }

  recordFinished(finished: {
    promptTokens: number;
    cachedTokens: number;
    generationTokens: number;
    maxTokens: number | undefined;
    reason: FinishedReason;
    firstTokenSeconds: number;
    totalSeconds: number;
  }): void {
    const { promptTokens, cachedTokens, generationTokens, maxTokens, reason } = finished;
    const computed = promptTokens - cachedTokens;
    this.add('vllm:prompt_tokens', promptTokens);
    this.add('vllm:prompt_tokens_cached', cachedTokens);
    this.add('vllm:prefix_cache_queries', promptTokens);
    this.add('vllm:prefix_cache_hits', cachedTokens);
    this.add('vllm:generation_tokens', generationTokens);
    this.add('vllm:spec_decode_num_drafts', generationTokens);
    this.add('vllm:spec_decode_num_draft_tokens', generationTokens);
    this.add('vllm:spec_decode_num_accepted_tokens', Math.floor(generationTokens * 0.8));
    this.promptBySource.set(
      'local_compute',
      (this.promptBySource.get('local_compute') ?? 0) + computed,
    );
    this.promptBySource.set(
      'local_cache_hit',
      (this.promptBySource.get('local_cache_hit') ?? 0) + cachedTokens,
    );
    // A real 0.18.0 backend left this at 0 after a client disconnect, while still counting the tokens.
    if (reason !== 'abort') this.success.set(reason, (this.success.get(reason) ?? 0) + 1);

    const perToken = generationTokens > 0 ? finished.totalSeconds / generationTokens : 0;
    this.observe('vllm:request_prompt_tokens', promptTokens);
    this.observe('vllm:request_generation_tokens', generationTokens);
    this.observe('vllm:iteration_tokens_total', generationTokens);
    this.observe('vllm:request_max_num_generation_tokens', maxTokens ?? MAX_MODEL_LEN);
    this.observe('vllm:request_params_n', 1);
    if (maxTokens !== undefined) this.observe('vllm:request_params_max_tokens', maxTokens);
    this.observe('vllm:time_to_first_token_seconds', finished.firstTokenSeconds);
    this.observe('vllm:inter_token_latency_seconds', perToken);
    this.observe('vllm:request_time_per_output_token_seconds', perToken);
    this.observe('vllm:e2e_request_latency_seconds', finished.totalSeconds);
    this.observe('vllm:request_queue_time_seconds', 0);
    this.observe('vllm:request_inference_time_seconds', finished.totalSeconds);
    this.observe('vllm:request_prefill_time_seconds', finished.firstTokenSeconds);
    this.observe(
      'vllm:request_decode_time_seconds',
      finished.totalSeconds - finished.firstTokenSeconds,
    );
    this.observe('vllm:request_prefill_kv_computed_tokens', computed);
    this.observe('vllm:request_num_preemptions', 0);
  }

  render(model: string, omit: Set<string>): string {
    const base = `engine="0",model_name="${model}"`;
    const created = formatFloat(this.createdAt);
    const lines: string[] = [];

    const family = (name: string, type: string, help: string, samples: string[]): void => {
      if (omit.has(name)) return;
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...samples);
    };

    const counter = (name: string, help: string, labelled: [string, number][]): void => {
      family(
        `${name}_total`,
        'counter',
        help,
        labelled.map(([labels, value]) => `${name}_total{${labels}} ${formatFloat(value)}`),
      );
      family(
        `${name}_created`,
        'gauge',
        help,
        labelled.map(([labels]) => `${name}_created{${labels}} ${created}`),
      );
    };

    family('vllm:num_requests_running', 'gauge', GAUGES['vllm:num_requests_running'], [
      `vllm:num_requests_running{${base}} ${formatFloat(this.running)}`,
    ]);
    family('vllm:num_requests_waiting', 'gauge', GAUGES['vllm:num_requests_waiting'], [
      `vllm:num_requests_waiting{${base}} 0.0`,
    ]);
    family('vllm:engine_sleep_state', 'gauge', 'Engine sleep state.', [
      `vllm:engine_sleep_state{engine="0",model_name="${model}",sleep_state="awake"} 1.0`,
      `vllm:engine_sleep_state{engine="0",model_name="${model}",sleep_state="weights_offloaded"} 0.0`,
      `vllm:engine_sleep_state{engine="0",model_name="${model}",sleep_state="discard_all"} 0.0`,
    ]);
    family('vllm:kv_cache_usage_perc', 'gauge', GAUGES['vllm:kv_cache_usage_perc'], [
      `vllm:kv_cache_usage_perc{${base}} ${formatFloat(this.running > 0 ? 0.25 : 0)}`,
    ]);

    for (const [name, help] of Object.entries(COUNTERS)) {
      counter(name, help, [[base, this.counters.get(name as CounterName) ?? 0]]);
    }
    counter(
      'vllm:prompt_tokens_by_source',
      'Number of prompt tokens by source.',
      PROMPT_SOURCES.map((source) => [
        `${base},source="${source}"`,
        this.promptBySource.get(source) ?? 0,
      ]),
    );
    counter(
      'vllm:request_success',
      'Count of successfully processed requests.',
      FINISHED_REASONS.map((reason) => [
        `engine="0",finished_reason="${reason}",model_name="${model}"`,
        this.success.get(reason) ?? 0,
      ]),
    );
    counter('vllm:spec_decode_num_accepted_tokens_per_pos', 'Accepted tokens per draft position.', [
      [
        `engine="0",model_name="${model}",position="0"`,
        this.counters.get('vllm:spec_decode_num_accepted_tokens') ?? 0,
      ],
    ]);

    for (const [name, state] of this.histograms) {
      const samples = state.buckets.map(
        (bucket, index) =>
          `${name}_bucket{engine="0",le="${formatFloat(bucket)}",model_name="${model}"} ${formatFloat(state.counts[index]!)}`,
      );
      samples.push(
        `${name}_bucket{engine="0",le="+Inf",model_name="${model}"} ${formatFloat(state.total)}`,
        `${name}_count{${base}} ${formatFloat(state.total)}`,
        `${name}_sum{${base}} ${formatFloat(state.sum)}`,
      );
      family(name, 'histogram', HISTOGRAMS[name][0], samples);
      family(`${name}_created`, 'gauge', HISTOGRAMS[name][0], [
        `${name}_created{${base}} ${created}`,
      ]);
    }

    // Families new in 0.33, as sample output. None of them is collected.
    family(
      'vllm:num_requests_waiting_by_reason',
      'gauge',
      'Number of waiting requests by reason.',
      [`vllm:num_requests_waiting_by_reason{${base},reason="capacity"} 0.0`],
    );
    counter(
      'vllm:prompt_tokens_cached_by_source',
      'Prefix-cache hit tokens by the cache tier that supplied them.',
      CACHE_SOURCES.map((source) => [
        `${base},source="${source}"`,
        source === 'device' ? (this.counters.get('vllm:prompt_tokens_cached') ?? 0) : 0,
      ]),
    );
    counter(
      'vllm:admission_rejections',
      'Number of admission attempts rejected by a queue limit, by reason.',
      ADMISSION_REASONS.map((reason) => [`model_name="${model}",reason="${reason}"`, 0]),
    );
    counter(
      'vllm:tool_call_parser_invocations',
      'Tool call parser invocations by outcome.',
      (['streaming', 'non_streaming'] as const).map((mode) => [
        `mode="${mode}",model_name="${model}",outcome="no_tool_call",request_type="chat_completions"`,
        0,
      ]),
    );

    family('vllm:cache_config_info', 'gauge', 'Information of the LLMEngine CacheConfig', [
      `vllm:cache_config_info{block_size="None",engine="0",gpu_memory_utilization="0.9"} 1.0`,
    ]);

    // Series from the process and the FastAPI instrumentator that a scraper must tolerate.
    family('python_info', 'gauge', 'Python platform information', [
      'python_info{implementation="CPython",major="3",minor="12",patchlevel="3",version="3.12.3"} 1.0',
    ]);
    family('process_cpu_seconds_total', 'counter', 'Total user and system CPU time.', [
      'process_cpu_seconds_total 12.5',
    ]);
    family(
      'http_requests_total',
      'counter',
      'Total number of requests by method, status, handler.',
      ['http_requests_total{handler="/v1/chat/completions",method="POST",status="2xx"} 1.0'],
    );

    return `${lines.join('\n')}\n`;
  }
}

function errorBody(code: number, message: string, type: string, param: string | null = null) {
  return { error: { message, type, param, code } };
}

function completionId(prefix: string): string {
  return `${prefix}-${randomUUID().replaceAll('-', '')}`;
}

export function createStubVllm(options: StubVllmOptions = {}): StubVllm {
  const apiKeys = options.apiKeys ?? [];
  const completionTokens = options.completionTokens ?? REPLY_TOKENS.length;
  const defaultDelayMs = options.chunkDelayMs ?? 5;
  const omit = new Set(options.omitMetrics ?? []);
  const cachedTokensOption = options.cachedTokens ?? 0;

  let model = options.model ?? 'stub-model';
  const aliases = options.aliases ?? [];
  let metrics = new StubMetrics();
  const requests: StubRequestRecord[] = [];

  const app = fastify({ logger: false, bodyLimit: 256 * 1024 * 1024 });

  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    const status = error.statusCode ?? 500;
    const type = status >= 500 ? 'InternalServerError' : 'BadRequestError';
    return reply.code(status).send(errorBody(status, error.message, type));
  });

  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send(errorBody(404, 'Not Found', 'Not Found')),
  );

  // Same rules as AuthenticationMiddleware: only /v1 paths, never OPTIONS, Bearer scheme any case.
  app.addHook('onRequest', async (request, reply) => {
    if (apiKeys.length === 0 || request.method === 'OPTIONS' || !request.url.startsWith('/v1')) {
      return;
    }
    const [scheme, ...rest] = (request.headers.authorization ?? '').split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !apiKeys.includes(rest.join(' '))) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
  });

  app.get('/health', async (_request, reply) => reply.code(200).send());
  app.get('/version', async () => ({ version: '0.33.0' }));
  app.get('/metrics', async (_request, reply) =>
    reply.type('text/plain; version=0.0.4; charset=utf-8').send(metrics.render(model, omit)),
  );
  app.get('/v1/models', async () => ({
    object: 'list',
    data: [model, ...aliases].map((id) => ({
      id,
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: 'vllm',
      root: model,
      parent: null,
      max_model_len: MAX_MODEL_LEN,
    })),
  }));

  const handle = async (
    endpoint: 'chat' | 'completion',
    request: FastifyRequest<{ Body: CompletionBody }>,
    reply: FastifyReply,
  ): Promise<unknown> => {
    const body = request.body ?? {};
    const stream = body.stream === true;
    const fault = request.headers['x-stub-fault'] as string | undefined;
    const record: StubRequestRecord = {
      endpoint: request.url,
      stream,
      authorization: request.headers.authorization,
      streamOptions: body.stream_options,
      outcome: 'error',
    };
    requests.push(record);

    const inputField = endpoint === 'chat' ? 'messages' : 'prompt';
    const input = body[inputField];
    if (input === undefined) {
      return reply
        .code(400)
        .send(errorBody(400, `Field required: ${inputField}`, 'BadRequestError', inputField));
    }
    if (body.stream_options && !stream) {
      return reply
        .code(400)
        .send(
          errorBody(
            400,
            'Stream options can only be defined when `stream=True`.',
            'BadRequestError',
            'stream_options',
          ),
        );
    }
    if (body.model && body.model !== model && !aliases.includes(body.model)) {
      return reply
        .code(404)
        .send(
          errorBody(404, `The model \`${body.model}\` does not exist.`, 'NotFoundError', 'model'),
        );
    }

    const errorStatus = /^error-(\d{3})$/.exec(fault ?? '')?.[1];
    if (errorStatus) {
      const status = Number(errorStatus);
      return reply
        .code(status)
        .send(errorBody(status, `Injected ${status} from stub`, STATUS_CODES[status] ?? 'Error'));
    }
    if (fault === 'drop' || (fault === 'disconnect' && !stream)) {
      record.outcome = 'upstream_disconnect';
      reply.hijack();
      reply.raw.socket?.destroy();
      return reply;
    }

    const maxTokens = body.max_tokens ?? body.max_completion_tokens;
    const generated = Math.min(maxTokens ?? completionTokens, completionTokens);
    const finishReason: FinishedReason =
      maxTokens !== undefined && maxTokens < completionTokens ? 'length' : 'stop';
    const promptTokens = Math.max(1, Math.ceil(JSON.stringify(input).length / 4));
    const cachedTokens = Math.min(cachedTokensOption, promptTokens - 1);
    const reasoning = endpoint === 'chat' ? (options.reasoningTokens ?? 0) : 0;
    const usage = (completion: number) => ({
      prompt_tokens: promptTokens,
      completion_tokens: completion,
      total_tokens: promptTokens + completion,
    });
    // 0.33 adds created_cache_tokens and multimodal_tokens beside cached_tokens, and
    // completion_tokens_details.reasoning_tokens.
    const finalUsage = {
      ...usage(generated + reasoning),
      ...(options.promptTokensDetails && cachedTokens > 0
        ? {
            prompt_tokens_details: {
              cached_tokens: cachedTokens,
              created_cache_tokens: 0,
              multimodal_tokens: null,
            },
          }
        : {}),
      ...(reasoning > 0 ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
    };
    const reasoningText = Array.from({ length: reasoning }, () => ' think').join('');
    const tokenAt = (index: number) => REPLY_TOKENS[index % REPLY_TOKENS.length]!;
    const started = performance.now();
    const elapsed = () => (performance.now() - started) / 1000;

    if (!stream) {
      const text = Array.from({ length: generated }, (_, index) => tokenAt(index)).join('');
      metrics.recordFinished({
        promptTokens,
        cachedTokens,
        generationTokens: generated + reasoning,
        maxTokens,
        reason: finishReason,
        firstTokenSeconds: elapsed(),
        totalSeconds: elapsed(),
      });
      record.outcome = 'completed';
      const created = Math.floor(Date.now() / 1000);
      const responseUsage = { prompt_tokens_details: null, ...finalUsage };
      return endpoint === 'chat'
        ? {
            id: completionId('chatcmpl'),
            object: 'chat.completion',
            created,
            model,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: text,
                  ...(reasoning > 0 ? { reasoning: reasoningText } : {}),
                },
                logprobs: null,
                finish_reason: finishReason,
                stop_reason: null,
                token_ids: null,
              },
            ],
            service_tier: null,
            system_fingerprint: null,
            usage: responseUsage,
            prompt_logprobs: null,
            prompt_token_ids: null,
            kv_transfer_params: null,
          }
        : {
            id: completionId('cmpl'),
            object: 'text_completion',
            created,
            model,
            choices: [
              {
                index: 0,
                text,
                logprobs: null,
                finish_reason: finishReason,
                stop_reason: null,
                token_ids: null,
                prompt_logprobs: null,
                prompt_token_ids: null,
              },
            ],
            service_tier: null,
            system_fingerprint: null,
            usage: responseUsage,
            kv_transfer_params: null,
          };
    }

    const delayHeader = Number(request.headers['x-stub-chunk-delay-ms']);
    const delayMs = Number.isFinite(delayHeader) && delayHeader >= 0 ? delayHeader : defaultDelayMs;
    const id = completionId(endpoint === 'chat' ? 'chatcmpl' : 'cmpl');
    const created = Math.floor(Date.now() / 1000);
    const object = endpoint === 'chat' ? 'chat.completion.chunk' : 'text_completion';
    const envelope = { id, object, created, model };
    const includeUsage = body.stream_options?.include_usage === true;
    // As should_include_usage: continuous stats only apply on top of include_usage.
    const continuousUsage = includeUsage && body.stream_options?.continuous_usage_stats === true;

    reply.hijack();
    const res: ServerResponse = reply.raw;
    let clientGone = false;
    res.once('close', () => {
      if (!res.writableFinished) clientGone = true;
    });
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const send = (data: unknown): void => {
      res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
    };
    const keepAlive = (): void => {
      if (options.keepAlive) res.write(': keep-alive\n\n');
    };

    metrics.running += 1;
    let sent = 0;
    let firstTokenSeconds = 0;
    const finish = (reason: FinishedReason): void => {
      metrics.running -= 1;
      metrics.recordFinished({
        promptTokens,
        cachedTokens,
        generationTokens: sent,
        maxTokens,
        reason,
        firstTokenSeconds,
        totalSeconds: elapsed(),
      });
    };

    // Chat streams open with a role delta. Completions streams do not.
    if (endpoint === 'chat') {
      send({
        ...envelope,
        choices: [
          {
            index: 0,
            delta: { role: 'assistant', content: '' },
            logprobs: null,
            finish_reason: null,
          },
        ],
        ...(continuousUsage ? { usage: usage(0) } : {}),
      });
    }

    // Thinking streams first, in delta.reasoning, as with --reasoning-parser.
    for (let index = 0; index < reasoning; index += 1) {
      await delay(delayMs);
      if (clientGone) {
        record.outcome = 'client_abort';
        finish('abort');
        return reply;
      }
      keepAlive();
      if (sent === 0) firstTokenSeconds = elapsed();
      sent += 1;
      send({
        ...envelope,
        choices: [
          { index: 0, delta: { reasoning: ' think' }, logprobs: null, finish_reason: null },
        ],
        ...(continuousUsage ? { usage: usage(sent) } : {}),
      });
    }

    for (let index = 0; index < generated; index += 1) {
      await delay(delayMs);
      keepAlive();
      if (clientGone) {
        record.outcome = 'client_abort';
        finish('abort');
        return reply;
      }
      if (index === TOKENS_BEFORE_FAULT && fault === 'disconnect') {
        record.outcome = 'upstream_disconnect';
        finish('abort');
        res.socket?.destroy();
        return reply;
      }
      if (index === TOKENS_BEFORE_FAULT && fault === 'stream-error') {
        record.outcome = 'stream_error';
        finish('error');
        send(errorBody(500, 'Injected stream error from stub', 'InternalServerError'));
        send('[DONE]');
        res.end();
        return reply;
      }

      if (sent === 0) firstTokenSeconds = elapsed();
      sent += 1;
      const isLast = index === generated - 1;
      const reason = isLast ? finishReason : null;
      const running = continuousUsage ? usage(sent) : null;
      if (endpoint === 'chat') {
        send({
          ...envelope,
          choices: [
            {
              index: 0,
              delta: { content: tokenAt(index) },
              logprobs: null,
              finish_reason: reason,
              ...(isLast ? { stop_reason: null } : {}),
            },
          ],
          ...(running ? { usage: running } : {}),
        });
      } else {
        // vLLM dumps completions chunks with exclude_unset=False, so null fields are present.
        send({
          ...envelope,
          choices: [
            {
              index: 0,
              text: tokenAt(index),
              logprobs: null,
              finish_reason: reason,
              stop_reason: null,
              prompt_token_ids: null,
              token_ids: null,
            },
          ],
          usage: running,
        });
      }
    }

    if (includeUsage) {
      // From 0.33 the chat chunk sets system_fingerprint and metrics explicitly, so both appear.
      send({
        ...envelope,
        choices: [],
        usage: finalUsage,
        ...(endpoint === 'chat'
          ? {
              system_fingerprint: null,
              metrics: options.requestMetrics
                ? {
                    time_to_first_token_ms: firstTokenSeconds * 1000,
                    generation_time_ms: elapsed() * 1000,
                    queue_time_ms: 0,
                    mean_itl_ms: delayMs,
                    tokens_per_second: sent / Math.max(elapsed(), 0.001),
                    speculative_decoding: null,
                  }
                : null,
            }
          : {}),
      });
    }
    send('[DONE]');
    res.end();
    record.outcome = 'completed';
    finish(finishReason);
    return reply;
  };

  app.post<{ Body: CompletionBody }>('/v1/chat/completions', (request, reply) =>
    handle('chat', request, reply),
  );
  app.post<{ Body: CompletionBody }>('/v1/completions', (request, reply) =>
    handle('completion', request, reply),
  );

  return {
    app,
    requests,
    restart(restartOptions = {}) {
      model = restartOptions.model ?? model;
      metrics = new StubMetrics();
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.STUB_VLLM_PORT ?? 8000);
  const apiKeys = (process.env.STUB_VLLM_API_KEYS ?? 'stub-key').split(',');
  // For a second instance, set STUB_VLLM_PORT and STUB_VLLM_MODELS, the first id being the main one.
  const [model, ...aliases] = (process.env.STUB_VLLM_MODELS ?? 'stub-model').split(',');
  const { app } = createStubVllm({ apiKeys, model: model!, aliases });
  await app.listen({ host: '127.0.0.1', port });
  console.log(
    `stub vLLM on http://127.0.0.1:${port} serving ${[model, ...aliases].join(', ')}, accepting keys: ${apiKeys.join(', ')}`,
  );
}
