// Model scopes for managed keys. A scoped key may only call a request whose top-level JSON "model"
// is one of its models, by exact match, the same rule routing uses. Anything that cannot be checked
// that strictly is refused, rather than guessed at.

const JSON_WHITESPACE = new Set([' ', '\t', '\n', '\r']);

// How many times a top-level key appears in a JSON object that has already parsed. JSON.parse keeps
// the last of duplicate keys, and so does vLLM's parser, but a scope check must not depend on two
// parsers agreeing about that, so a body naming its model twice is refused.
function topLevelKeyCount(text: string, name: string): number {
  let depth = 0;
  let count = 0;
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      if (depth === 1) {
        let next = end + 1;
        while (next < text.length && JSON_WHITESPACE.has(text[next]!)) next += 1;
        if (text[next] === ':' && JSON.parse(text.slice(index, end + 1)) === name) count += 1;
      }
      index = end + 1;
      continue;
    }
    if (char === '{' || char === '[') depth += 1;
    else if (char === '}' || char === ']') depth -= 1;
    index += 1;
  }
  return count;
}

// The model a JSON request body names, or null when it cannot be told for certain: no body, not
// JSON, not an object, no model, a model that is not a string, or a model given twice.
export function scopedModel(body: Buffer | null): string | null {
  if (body === null) return null;
  const text = body.toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const model = (parsed as { model?: unknown }).model;
  if (typeof model !== 'string') return null;
  return topLevelKeyCount(text, 'model') === 1 ? model : null;
}

// vLLM's model list with only the allowed models left in. Null if the body is not the list shape,
// so that the caller can fail rather than pass on a list it could not filter.
export function filterModelList(body: Buffer, allowed: ReadonlySet<string>): Buffer | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const data = (parsed as { data?: unknown }).data;
  if (!Array.isArray(data)) return null;
  const kept = data.filter((entry: unknown) => {
    const id = (entry as { id?: unknown } | null)?.id;
    return typeof id === 'string' && allowed.has(id);
  });
  return Buffer.from(JSON.stringify({ ...parsed, data: kept }));
}
