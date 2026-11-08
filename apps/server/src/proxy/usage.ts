export interface Usage {
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
}

// Anything that does not fit the integer columns counts as unknown.
function tokenCount(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 2 ** 31 - 1
    ? (value as number)
    : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// Chat and completions use prompt_tokens, /v1/responses uses input_tokens.
export function parseUsage(value: unknown): Usage | null {
  const usage = asRecord(value);
  if (!usage) return null;
  const details = asRecord(usage.prompt_tokens_details) ?? asRecord(usage.input_tokens_details);
  return {
    promptTokens: tokenCount(usage.prompt_tokens ?? usage.input_tokens),
    completionTokens: tokenCount(usage.completion_tokens ?? usage.output_tokens),
    cachedTokens: tokenCount(details?.cached_tokens),
  };
}

export interface ResponseFacts {
  usage: Usage | null;
  finishReason: string | null;
  model: string | null;
}

export function factsFromPayload(payload: unknown): ResponseFacts {
  const body = asRecord(payload);
  const choice = Array.isArray(body?.choices) ? asRecord(body.choices[0]) : null;
  const response = asRecord(body?.response);
  return {
    usage: parseUsage(body?.usage ?? response?.usage),
    finishReason: typeof choice?.finish_reason === 'string' ? choice.finish_reason : null,
    model: typeof body?.model === 'string' ? body.model : null,
  };
}
