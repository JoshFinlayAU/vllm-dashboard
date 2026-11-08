import { setTimeout as delay } from 'node:timers/promises';

const RETRY_DELAY_MS = 2000;
const GIVE_UP_AFTER_MS = 5 * 60 * 1000;

export interface MigrateRetryOptions {
  migrate(): Promise<string[]>;
  log: { info(message: string): void; warn(message: string): void; error(message: string): void };
  signal?: AbortSignal;
  retryDelayMs?: number;
  giveUpAfterMs?: number;
}

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown';
}

// Runs in the background once the proxy is listening, so a database that is slow to come up never
// delays inference. Rows recorded meanwhile wait in the recorder's queue. Never throws. Returns
// whether the migrations are in place.
export async function migrateWithRetry(options: MigrateRetryOptions): Promise<boolean> {
  const { migrate, log, signal } = options;
  const retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
  const giveUpAfterMs = options.giveUpAfterMs ?? GIVE_UP_AFTER_MS;
  const started = Date.now();
  let warned = false;

  while (!signal?.aborted) {
    try {
      const applied = await migrate();
      log.info(
        applied.length > 0
          ? `database migrations applied: ${applied.join(', ')}`
          : 'database migrations already up to date',
      );
      return true;
    } catch (error) {
      if (Date.now() - started >= giveUpAfterMs) {
        log.error(
          `database migrations failed and retries have stopped (code ${codeOf(error)}), so usage may not be saved. Restart app once the database is fixed`,
        );
        return false;
      }
      if (!warned) {
        log.warn(`database migrations failed, retrying (code ${codeOf(error)})`);
        warned = true;
      }
    }
    await delay(retryDelayMs, undefined, signal ? { signal } : {}).catch(() => {});
  }
  return false;
}
