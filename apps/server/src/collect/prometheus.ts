export interface ParsedSample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

const LABEL = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g;
const ESCAPE = /\\(.)/g;

function unescapeLabel(value: string): string {
  return value.replace(ESCAPE, (_match, char: string) => (char === 'n' ? '\n' : char));
}

// Text exposition format, keeping only the wanted families. NaN and infinities are dropped, because
// a value that is not a number is not a reading. Malformed lines are skipped, not fatal.
export function parseMetrics(text: string, wanted: ReadonlySet<string>): ParsedSample[] {
  const samples: ParsedSample[] = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('#')) continue;
    const brace = line.indexOf('{');
    const end = brace === -1 ? line.indexOf(' ') : brace;
    if (end <= 0) continue;
    const name = line.slice(0, end);
    if (!wanted.has(name)) continue;

    const close = brace === -1 ? end : line.lastIndexOf('}');
    if (close < end) continue;
    const labels: Record<string, string> = Object.create(null) as Record<string, string>;
    if (brace !== -1) {
      for (const match of line.slice(brace + 1, close).matchAll(LABEL)) {
        labels[match[1]!] = unescapeLabel(match[2]!);
      }
    }
    const field = line
      .slice(close + 1)
      .trim()
      .split(/\s+/)[0];
    const value = field ? Number(field) : Number.NaN;
    if (Number.isFinite(value)) samples.push({ name, labels, value });
  }
  return samples;
}
