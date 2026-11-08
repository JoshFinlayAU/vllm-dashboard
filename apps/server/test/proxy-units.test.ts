import { describe, expect, it, vi } from 'vitest';
import { hashKey } from '../src/proxy/index.js';
import { RequestRecorder, type RequestRecord } from '../src/proxy/recorder.js';
import { inspectJsonBody } from '../src/proxy/request-body.js';
import { SseTee } from '../src/proxy/sse.js';

const usageEvent =
  'data: {"id":"x","model":"m","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5,"prompt_tokens_details":{"cached_tokens":1}}}\n\n';
const roleEvent = 'data: {"model":"m","choices":[{"delta":{"role":"assistant","content":""}}]}\n\n';
const tokenEvent = 'data: {"model":"m","choices":[{"delta":{"content":"héllo"}}]}\n\n';
const lastEvent =
  'data: {"model":"m","choices":[{"delta":{"content":"!"},"finish_reason":"stop"}]}\n\n';
const done = 'data: [DONE]\n\n';
const stream = [roleEvent, tokenEvent, lastEvent, usageEvent, done].join('');

function splitEvery(bytes: Buffer, size: number): Buffer[] {
  const parts: Buffer[] = [];
  for (let i = 0; i < bytes.length; i += size) parts.push(bytes.subarray(i, i + size));
  return parts;
}

function run(tee: SseTee, parts: Buffer[]): Buffer {
  const out = parts.flatMap((part) => tee.push(part));
  const tail = tee.end();
  return Buffer.concat(tail ? [...out, tail] : out);
}

describe('SseTee', () => {
  it.each([1, 2, 3, 7, 64, 100_000])('passes bytes unchanged split every %i', (size) => {
    const bytes = Buffer.from(stream);
    const tee = new SseTee(false);
    expect(run(tee, splitEvery(bytes, size)).equals(bytes)).toBe(true);
    expect(tee.usage).toEqual({ promptTokens: 3, completionTokens: 2, cachedTokens: 1 });
    expect(tee.finishReason).toBe('stop');
    expect(tee.model).toBe('m');
  });

  it.each([1, 2, 3, 7, 64, 100_000])('strips only the usage event split every %i', (size) => {
    const tee = new SseTee(true);
    const out = run(tee, splitEvery(Buffer.from(stream), size)).toString();
    expect(out).toBe([roleEvent, tokenEvent, lastEvent, done].join(''));
    expect(tee.usage?.completionTokens).toBe(2);
  });

  it('hands over each non-stripped chunk immediately, without holding it', () => {
    const tee = new SseTee(false);
    const partial = Buffer.from(tokenEvent.slice(0, 10));
    expect(tee.push(partial)).toEqual([partial]);
  });

  it('holds only the incomplete event when stripping', () => {
    const tee = new SseTee(true);
    const out = tee.push(Buffer.from(tokenEvent + usageEvent.slice(0, 5)));
    expect(Buffer.concat(out).toString()).toBe(tokenEvent);
  });

  it('frames CRLF events', () => {
    const crlf = (event: string) => event.replace('\n\n', '\r\n\r\n');
    const tee = new SseTee(true);
    const out = run(tee, [
      Buffer.from(crlf(tokenEvent) + crlf(usageEvent) + crlf(done)),
    ]).toString();
    expect(out).toBe(crlf(tokenEvent) + crlf(done));
    expect(tee.usage?.promptTokens).toBe(3);
  });

  it('times the first event with content, not the empty role delta', () => {
    let clock = 0;
    const tee = new SseTee(false, () => clock);
    clock = 10;
    tee.push(Buffer.from(roleEvent));
    expect(tee.firstTokenAt).toBeNull();
    clock = 20;
    tee.push(Buffer.from(tokenEvent));
    clock = 30;
    tee.push(Buffer.from(lastEvent));
    expect(tee.firstTokenAt).toBe(20);
  });

  it('marks an error event and does not count it as a token', () => {
    const tee = new SseTee(false);
    tee.push(Buffer.from('data: {"error":{"code":500}}\n\n'));
    expect(tee.finishReason).toBe('error');
    expect(tee.firstTokenAt).toBeNull();
  });

  it('forwards malformed events and an oversized event untouched', () => {
    const bytes = Buffer.from(
      `data: {not json\n\n: comment\n\ndata: ${'x'.repeat(1_500_000)}\n\n${done}`,
    );
    const tee = new SseTee(true);
    expect(run(tee, splitEvery(bytes, 65_536)).equals(bytes)).toBe(true);
    expect(tee.usage).toBeNull();
  });

  it('flushes an unterminated final event', () => {
    const tee = new SseTee(true);
    expect(run(tee, [Buffer.from(tokenEvent), Buffer.from('data: {"partial')]).toString()).toBe(
      `${tokenEvent}data: {"partial`,
    );
  });

  it('reads usage in the /v1/responses shape', () => {
    const tee = new SseTee(false);
    tee.push(
      Buffer.from(
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":4,"output_tokens":6,"input_tokens_details":{"cached_tokens":2}}}}\n\n',
      ),
    );
    expect(tee.usage).toEqual({ promptTokens: 4, completionTokens: 6, cachedTokens: 2 });
  });

  it('treats out of range token counts as unknown', () => {
    const tee = new SseTee(false);
    tee.push(
      Buffer.from(
        'data: {"choices":[],"usage":{"prompt_tokens":-1,"completion_tokens":99999999999,"total_tokens":1}}\n\n',
      ),
    );
    expect(tee.usage).toEqual({ promptTokens: null, completionTokens: null, cachedTokens: null });
  });
});

describe('inspectJsonBody', () => {
  it('splices usage in and keeps every other byte', () => {
    const raw =
      '{ "model":"m", "seed": 12345678901234567890, "temperature": 1.0, "stream": true }\n';
    const result = inspectJsonBody(Buffer.from(raw), true);
    expect(result.injectedUsage).toBe(true);
    expect(result.body.toString()).toBe(
      '{ "model":"m", "seed": 12345678901234567890, "temperature": 1.0, "stream": true ,"stream_options":{"include_usage":true}}\n',
    );
    expect(JSON.parse(result.body.toString()).stream_options).toEqual({ include_usage: true });
  });

  it.each([
    ['not streaming', '{"model":"m"}', true],
    ['already asked', '{"stream":true,"stream_options":{"include_usage":true}}', true],
    ['another endpoint', '{"stream":true}', false],
    ['invalid stream_options', '{"stream":true,"stream_options":"x"}', true],
  ])('leaves the same buffer when %s', (_name, raw, allow) => {
    const body = Buffer.from(raw);
    const result = inspectJsonBody(body, allow);
    expect(result.body).toBe(body);
    expect(result.injectedUsage).toBe(false);
  });

  it.each([['{broken'], ['[1,2]'], ['null'], ['"text"'], ['']])('treats %s as opaque', (raw) => {
    const body = Buffer.from(raw);
    expect(inspectJsonBody(body, true)).toEqual({
      body,
      isJsonObject: false,
      model: null,
      stream: false,
      injectedUsage: false,
    });
  });

  it('turns usage on and continuous stats off when the client set stream_options', () => {
    const result = inspectJsonBody(
      Buffer.from(
        '{"stream":true,"stream_options":{"include_usage":false,"continuous_usage_stats":true}}',
      ),
      true,
    );
    expect(result.injectedUsage).toBe(true);
    expect(JSON.parse(result.body.toString()).stream_options).toEqual({
      include_usage: true,
      continuous_usage_stats: false,
    });
  });

  it('handles stream_options null', () => {
    const result = inspectJsonBody(Buffer.from('{"stream":true,"stream_options":null}'), true);
    expect(result.injectedUsage).toBe(true);
    expect(JSON.parse(result.body.toString()).stream_options.include_usage).toBe(true);
  });
});

describe('hashKey', () => {
  const secret = 's'.repeat(32);

  it('puts a request with no key in the anonymous bucket', () => {
    expect(hashKey(undefined, secret)).toBe('anonymous');
    expect(hashKey('', secret)).toBe('anonymous');
  });

  it('is keyed, stable, and ignores the case of the scheme', () => {
    const hash = hashKey('Bearer abc', secret);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashKey('bearer abc', secret)).toBe(hash);
    expect(hashKey('Bearer abd', secret)).not.toBe(hash);
    expect(hashKey('Bearer abc', 't'.repeat(32))).not.toBe(hash);
  });

  it('separates non-bearer credentials', () => {
    expect(hashKey('Basic abc', secret)).not.toBe(hashKey('Bearer abc', secret));
  });
});

function row(id: number): RequestRecord {
  return {
    requested_at: new Date(0),
    key_hash: 'anonymous',
    endpoint: `/v1/${id}`,
    stream: false,
    duration_ms: 1,
  };
}

function logSpy() {
  return { info: vi.fn<(message: string) => void>(), warn: vi.fn<(message: string) => void>() };
}

describe('RequestRecorder', () => {
  it('writes in batches in the background', async () => {
    const insert = vi.fn<(rows: RequestRecord[]) => Promise<void>>(async () => {});
    const recorder = new RequestRecorder({
      insert,
      log: logSpy(),
      batchSize: 2,
      flushIntervalMs: 5,
    });
    recorder.record(row(1));
    expect(insert).not.toHaveBeenCalled();
    recorder.record(row(2));
    recorder.record(row(3));
    await vi.waitFor(() => expect(recorder.queued).toBe(0));
    await recorder.stop();
    expect(insert.mock.calls.map(([rows]) => rows.length)).toEqual([2, 1]);
  });

  it('never blocks the caller and drops with a logged counter when full', async () => {
    const log = logSpy();
    const recorder = new RequestRecorder({
      insert: () => new Promise(() => {}),
      log,
      maxQueue: 3,
      batchSize: 100,
      flushIntervalMs: 5,
    });
    for (let id = 0; id < 3; id += 1) recorder.record(row(id));
    await vi.waitFor(() => expect(recorder.queued).toBe(0));
    for (let id = 0; id < 8; id += 1) recorder.record(row(id));
    expect(recorder.queued).toBe(3);
    expect(recorder.dropped).toBe(5);
    await vi.waitFor(() =>
      expect(log.warn).toHaveBeenCalledWith('request recorder dropped 5 rows in total'),
    );
  });

  it('keeps rows and retries while the database is down, then recovers', async () => {
    const log = logSpy();
    let up = false;
    const written: RequestRecord[] = [];
    const recorder = new RequestRecorder({
      insert: async (rows) => {
        if (!up) throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' });
        written.push(...rows);
      },
      log,
      flushIntervalMs: 5,
    });
    recorder.record(row(1));
    recorder.record(row(2));
    await vi.waitFor(() => expect(log.warn).toHaveBeenCalledTimes(1));
    expect(log.warn.mock.calls[0]![0]).toContain('ECONNREFUSED');
    up = true;
    await vi.waitFor(() => expect(written).toHaveLength(2));
    expect(log.info).toHaveBeenCalledWith('request recorder recovered');
    await recorder.stop();
  });

  it('discards a batch Postgres rejects instead of retrying forever', async () => {
    const insert = vi.fn(async () => {
      throw Object.assign(new Error('value in row: secret-text'), { code: '22021' });
    });
    const log = logSpy();
    const recorder = new RequestRecorder({ insert, log, flushIntervalMs: 5 });
    recorder.record(row(1));
    await vi.waitFor(() => expect(recorder.dropped).toBe(1));
    await recorder.stop();
    expect(insert).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('secret-text');
  });

  it('flushes on stop', async () => {
    const insert = vi.fn<(rows: RequestRecord[]) => Promise<void>>(async () => {});
    const recorder = new RequestRecorder({ insert, log: logSpy(), flushIntervalMs: 60_000 });
    recorder.record(row(1));
    await recorder.stop();
    expect(insert).toHaveBeenCalledTimes(1);
  });
});
