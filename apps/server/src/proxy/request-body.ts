const INJECTED_OPTION = Buffer.from(',"stream_options":{"include_usage":true}');
const CLOSING_BRACE = 0x7d;

export interface InspectedBody {
  // What goes upstream. The same buffer unless usage had to be requested.
  body: Buffer;
  isJsonObject: boolean;
  model: string | null;
  stream: boolean;
  // True when usage was requested on the client's behalf, so its event must be stripped.
  injectedUsage: boolean;
}

export function inspectJsonBody(body: Buffer, allowInjection: boolean): InspectedBody {
  const opaque = { body, isJsonObject: false, model: null, stream: false, injectedUsage: false };
  let parsed: Record<string, unknown> | null;
  try {
    parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown> | null;
  } catch {
    return opaque;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return opaque;

  const model = typeof parsed.model === 'string' ? parsed.model : null;
  const stream = parsed.stream === true;
  const result = { body, isJsonObject: true, model, stream, injectedUsage: false };
  if (!stream || !allowInjection) return result;

  const options = parsed.stream_options;
  if (options === undefined) {
    // Splice rather than re-serialise, so that a seed above 2^53 or a float like 1.0 survives.
    const end = body.lastIndexOf(CLOSING_BRACE);
    const spliced = Buffer.concat([body.subarray(0, end), INJECTED_OPTION, body.subarray(end)]);
    return { ...result, body: spliced, injectedUsage: true };
  }
  if (options !== null && (typeof options !== 'object' || Array.isArray(options))) return result;
  if ((options as { include_usage?: unknown } | null)?.include_usage === true) return result;

  // vLLM ignores continuous_usage_stats without include_usage, so the flag must go, or the client
  // would start seeing usage on every chunk.
  const merged = {
    ...parsed,
    stream_options: { ...(options as object), include_usage: true, continuous_usage_stats: false },
  };
  return { ...result, body: Buffer.from(JSON.stringify(merged)), injectedUsage: true };
}
