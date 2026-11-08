import { REQUEST_OUTCOMES } from '@vllm-dashboard/shared';
import { factsFromPayload, type Usage } from './usage.js';

// Larger than any usage or token event. An event past this is passed on without being read.
const MAX_PENDING_BYTES = 1024 * 1024;
const LF_DELIMITER = Buffer.from('\n\n');
const CRLF_DELIMITER = Buffer.from('\r\n\r\n');
const EMPTY = Buffer.alloc(0);

function nextEventEnd(buffer: Buffer): number {
  const lf = buffer.indexOf(LF_DELIMITER);
  const crlf = buffer.indexOf(CRLF_DELIMITER);
  if (lf === -1 && crlf === -1) return -1;
  if (crlf === -1 || (lf !== -1 && lf < crlf)) return lf + LF_DELIMITER.length;
  return crlf + CRLF_DELIMITER.length;
}

function eventData(event: Buffer): string | null {
  const lines = event
    .toString('utf8')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trimStart());
  return lines.length > 0 ? lines.join('\n') : null;
}

function carriesToken(payload: Record<string, unknown>): boolean {
  const { choices } = payload;
  // Streams without choices, such as /v1/responses, count from their first event.
  if (!Array.isArray(choices)) return true;
  return choices.some((choice: { text?: unknown; delta?: Record<string, unknown> }) => {
    const delta = choice?.delta;
    return Boolean(
      choice?.text ||
      delta?.content ||
      delta?.reasoning ||
      delta?.reasoning_content ||
      delta?.tool_calls,
    );
  });
}

// Reads usage from an SSE response while passing its bytes on. Without stripping, every chunk goes
// out exactly as it arrived. With stripping, whole events go out as soon as they complete, because
// the usage event can only be recognised once all of it has arrived. An internal failure stops the
// reading, never the forwarding.
export class SseTee {
  usage: Usage | null = null;
  finishReason: string | null = null;
  model: string | null = null;
  firstTokenAt: number | null = null;

  private pending: Buffer = EMPTY;
  private broken = false;

  constructor(
    private readonly strip: boolean,
    private readonly now: () => number = () => performance.now(),
  ) {}

  push(chunk: Buffer): Buffer[] {
    if (this.broken) return [chunk];
    try {
      this.pending = this.pending.length > 0 ? Buffer.concat([this.pending, chunk]) : chunk;
      const kept: Buffer[] = [];
      for (let end = nextEventEnd(this.pending); end !== -1; end = nextEventEnd(this.pending)) {
        const event = this.pending.subarray(0, end);
        this.pending = this.pending.subarray(end);
        if (!this.inspect(event)) kept.push(event);
      }
      if (this.pending.length > MAX_PENDING_BYTES) {
        kept.push(this.pending);
        this.pending = EMPTY;
      }
      return this.strip ? kept : [chunk];
    } catch {
      this.broken = true;
      const remainder = this.strip ? [this.pending, chunk] : [chunk];
      this.pending = EMPTY;
      return remainder;
    }
  }

  // Bytes held back when the stream ends, which only happens when stripping.
  end(): Buffer | null {
    const rest = this.pending;
    this.pending = EMPTY;
    if (rest.length === 0) return null;
    const stripped = !this.broken && this.inspect(rest);
    return this.strip && !stripped ? rest : null;
  }

  // Returns true for the usage event that the client did not ask for.
  private inspect(event: Buffer): boolean {
    const data = eventData(event);
    if (data === null || data === '[DONE]') return false;
    let payload: Record<string, unknown> | null;
    try {
      payload = JSON.parse(data) as Record<string, unknown> | null;
    } catch {
      return false;
    }
    if (typeof payload !== 'object' || payload === null) return false;

    const facts = factsFromPayload(payload);
    this.model ??= facts.model;
    this.usage = facts.usage ?? this.usage;
    this.finishReason = facts.finishReason ?? this.finishReason;
    if (payload.error) this.finishReason = REQUEST_OUTCOMES.streamError;
    if (this.firstTokenAt === null && !payload.error && carriesToken(payload)) {
      this.firstTokenAt = this.now();
    }
    const { choices, usage } = payload;
    return this.strip && Array.isArray(choices) && choices.length === 0 && Boolean(usage);
  }
}
