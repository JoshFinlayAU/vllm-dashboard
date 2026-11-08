// Past this, an increase cannot be placed in time, so one sample would show a false rate. The tokens
// are real but their timing is not, so the span stays unknown and the page reports it as uncovered.
export const COUNTER_MAX_GAP_MS = 10 * 60 * 1000;

export interface CounterReading {
  value: number;
  atMs: number;
}

export interface CounterChange {
  increase: number;
  // The time the increase happened in, which is more than one interval after a restart.
  seconds: number;
}

// Turns cumulative counter readings into increases, across resets and across restarts of this app.
export class CounterTracker {
  private readonly last = new Map<string, CounterReading>();
  private lastScrapeMs: number | null = null;

  // Readings saved by an earlier run of this app. Each still has to be within the maximum gap.
  restore(readings: Iterable<[string, CounterReading]>): void {
    for (const [series, reading] of readings) {
      this.last.set(series, reading);
      this.lastScrapeMs = Math.max(this.lastScrapeMs ?? 0, reading.atMs);
    }
  }

  // Null when no increase can be known: the first scrape ever, or a gap over the maximum, which then
  // becomes a new baseline. A series first seen after a recent scrape started from zero since that
  // scrape, as when a restart renames a model.
  observe(series: string, value: number, at: Date): CounterChange | null {
    const atMs = at.getTime();
    const previous = this.last.get(series);
    this.last.set(series, { value, atMs });
    const sinceMs = previous?.atMs ?? this.lastScrapeMs;
    if (sinceMs === null || atMs - sinceMs > COUNTER_MAX_GAP_MS) return null;
    const seconds = Math.max(0, atMs - sinceMs) / 1000;
    // A drop means the counter restarted from zero, so all of the current value is new.
    if (!previous) return { increase: value, seconds };
    return { increase: value >= previous.value ? value - previous.value : value, seconds };
  }

  finishScrape(at: Date): void {
    this.lastScrapeMs = at.getTime();
  }
}
