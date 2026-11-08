const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
const full = new Intl.NumberFormat();

export const UNKNOWN = 'Unknown';

export function formatCount(value: number): string {
  return Math.abs(value) >= 1000 ? compact.format(value) : full.format(value);
}

export function formatFull(value: number | null): string {
  return value === null ? UNKNOWN : full.format(value);
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return UNKNOWN;
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

const tickNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

// One unit for a whole duration axis, so ticks read 0 s, 5 s, 10 s rather than 0 ms, 5.00 s, 10.0 s.
export function formatDurationTick(ms: number, axisMax: number): string {
  return axisMax >= 1000 ? `${tickNumber.format(ms / 1000)} s` : `${tickNumber.format(ms)} ms`;
}

export function formatBucket(iso: string, bucket: 'hour' | 'day'): string {
  const date = new Date(iso);
  return bucket === 'hour'
    ? date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

export function formatBucketFull(iso: string, bucket: 'hour' | 'day'): string {
  const date = new Date(iso);
  return bucket === 'hour'
    ? date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : date.toLocaleDateString(undefined, { dateStyle: 'medium' });
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${full.format(count)} ${count === 1 ? one : many}`;
}

export function shortKey(keyHash: string): string {
  return keyHash.slice(0, 8);
}
