import { describe, expect, it, vi } from 'vitest';
import { migrateWithRetry } from '../src/db/migrate-retry.js';

function logSpy() {
  return {
    info: vi.fn<(message: string) => void>(),
    warn: vi.fn<(message: string) => void>(),
    error: vi.fn<(message: string) => void>(),
  };
}

const down = () => Object.assign(new Error('secret-host refused'), { code: 'ECONNREFUSED' });

describe('migrateWithRetry', () => {
  it('reports what it applied, first time', async () => {
    const log = logSpy();
    const migrate = vi.fn(async () => ['a', 'b']);
    expect(await migrateWithRetry({ migrate, log })).toBe(true);
    expect(migrate).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith('database migrations applied: a, b');
  });

  it('retries until the database is ready, warning once', async () => {
    const log = logSpy();
    const migrate = vi
      .fn<() => Promise<string[]>>()
      .mockRejectedValueOnce(down())
      .mockRejectedValueOnce(down())
      .mockResolvedValue([]);
    expect(await migrateWithRetry({ migrate, log, retryDelayMs: 1 })).toBe(true);
    expect(migrate).toHaveBeenCalledTimes(3);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]![0]).toContain('ECONNREFUSED');
    expect(log.info).toHaveBeenCalledWith('database migrations already up to date');
    expect(log.error).not.toHaveBeenCalled();
  });

  it('gives up after the time limit without throwing, and says so', async () => {
    const log = logSpy();
    const migrate = vi.fn(async () => {
      throw down();
    });
    expect(await migrateWithRetry({ migrate, log, retryDelayMs: 1, giveUpAfterMs: 20 })).toBe(
      false,
    );
    expect(migrate.mock.calls.length).toBeGreaterThan(1);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0]![0]).toContain('usage may not be saved');
  });

  it('logs only the error code, because driver messages can quote details', async () => {
    const log = logSpy();
    const migrate = vi.fn(async () => {
      throw down();
    });
    await migrateWithRetry({ migrate, log, retryDelayMs: 1, giveUpAfterMs: 5 });
    const logged = JSON.stringify([log.warn.mock.calls, log.error.mock.calls]);
    expect(logged).not.toContain('secret-host');
  });

  it('stops promptly on shutdown', async () => {
    const log = logSpy();
    const controller = new AbortController();
    const migrate = vi.fn(async () => {
      throw down();
    });
    const running = migrateWithRetry({
      migrate,
      log,
      signal: controller.signal,
      retryDelayMs: 60_000,
    });
    await vi.waitFor(() => expect(migrate).toHaveBeenCalledTimes(1));
    controller.abort();
    expect(await running).toBe(false);
    expect(log.error).not.toHaveBeenCalled();
  });
});
