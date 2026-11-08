import type { Insertable, Kysely } from 'kysely';
import type { Database, RequestsTable } from '../db/index.js';

export type RequestRecord = Insertable<RequestsTable>;

export interface Recorder {
  // Must return immediately. It runs on the request path.
  record(row: RequestRecord): void;
}

export interface RecorderLog {
  info(message: string): void;
  warn(message: string): void;
}

export interface RecorderOptions {
  insert(rows: RequestRecord[]): Promise<void>;
  log: RecorderLog;
  maxQueue?: number;
  batchSize?: number;
  flushIntervalMs?: number;
}

const STOP_TIMEOUT_MS = 5000;

// SQLSTATE classes 22 and 23 mean Postgres rejected the data, so retrying can never succeed.
function isPermanent(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('22') || code.startsWith('23'));
}

// Logs carry only the error code, because driver messages can quote the rows.
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown';
}

export function insertInto(db: Kysely<Database>): RecorderOptions['insert'] {
  return async (rows) => {
    await db.insertInto('requests').values(rows).execute();
  };
}

// Writes rows in batches, in the background. When the database is slow or down the queue fills,
// and new rows are dropped and counted so that clients never wait on it.
export class RequestRecorder implements Recorder {
  dropped = 0;

  private readonly insert: RecorderOptions['insert'];
  private readonly log: RecorderLog;
  private readonly maxQueue: number;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private queue: RequestRecord[] = [];
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | undefined;
  private failing = false;
  private droppedLogged = 0;
  private stopped = false;

  constructor(options: RecorderOptions) {
    this.insert = options.insert;
    this.log = options.log;
    this.maxQueue = options.maxQueue ?? 10_000;
    this.batchSize = options.batchSize ?? 500;
    this.flushIntervalMs = options.flushIntervalMs ?? 1000;
  }

  get queued(): number {
    return this.queue.length;
  }

  record(row: RequestRecord): void {
    if (this.queue.length >= this.maxQueue) {
      this.dropped += 1;
    } else {
      this.queue.push(row);
    }
    if (this.queue.length >= this.batchSize && !this.inFlight) {
      void this.flush();
    } else {
      this.schedule();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    const drain = async () => {
      while (this.queue.length > 0 || this.inFlight) {
        const before = this.queue.length;
        await (this.inFlight ?? this.flush());
        if (this.failing && this.queue.length >= before) return;
      }
    };
    let deadline: NodeJS.Timeout | undefined;
    await Promise.race([
      drain(),
      new Promise((resolve) => {
        deadline = setTimeout(resolve, STOP_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(deadline);
    this.logDropped();
  }

  private schedule(): void {
    if (this.timer || this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.logDropped();
      if (!this.inFlight) void this.flush();
      if (this.queue.length > 0) this.schedule();
    }, this.flushIntervalMs);
    this.timer.unref();
  }

  private flush(): Promise<void> {
    const batch = this.queue.splice(0, this.batchSize);
    if (batch.length === 0) return Promise.resolve();
    this.inFlight = this.write(batch).finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async write(batch: RequestRecord[]): Promise<void> {
    try {
      await this.insert(batch);
      if (this.failing) {
        this.failing = false;
        this.log.info('request recorder recovered');
      }
    } catch (error) {
      if (isPermanent(error)) {
        this.dropped += batch.length;
        this.log.warn(`request recorder discarded a rejected batch (code ${errorCode(error)})`);
        return;
      }
      if (!this.failing) {
        this.failing = true;
        this.log.warn(`request recorder cannot write, will retry (code ${errorCode(error)})`);
      }
      const room = Math.max(0, this.maxQueue - this.queue.length);
      this.dropped += Math.max(0, batch.length - room);
      this.queue.unshift(...batch.slice(0, room));
      this.schedule();
    }
  }

  private logDropped(): void {
    if (this.dropped > this.droppedLogged) {
      this.log.warn(`request recorder dropped ${this.dropped} rows in total`);
      this.droppedLogged = this.dropped;
    }
  }
}
