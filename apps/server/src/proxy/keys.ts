import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { GENERATED_KEY_PREFIX, type ApiKey } from '@vllm-dashboard/shared';
import type { Kysely, Selectable } from 'kysely';
import type { ApiKeysTable, Database } from '../db/index.js';

const REFRESH_INTERVAL_MS = 5000;
const LAST_USED_FLUSH_MS = 30_000;
// How long requests may wait for the first load after the process starts.
const STARTUP_GRACE_MS = 15_000;
const GENERATED_KEY_BYTES = 32;
const HINT_LENGTH = GENERATED_KEY_PREFIX.length + 4;

export type KeyRow = Selectable<ApiKeysTable>;

export interface KeySource {
  load(): Promise<KeyRow[]>;
  touch(lastUsed: [id: string, at: Date][]): Promise<void>;
}

export function keySourceFromDb(db: Kysely<Database>): KeySource {
  return {
    load: () => db.selectFrom('api_keys').selectAll().execute(),
    touch: async (lastUsed) => {
      await Promise.all(
        lastUsed.map(([id, at]) =>
          db.updateTable('api_keys').set({ last_used_at: at }).where('id', '=', id).execute(),
        ),
      );
    },
  };
}

interface KnownKey {
  id: string;
  digest: Buffer;
  expiresAt: number | null;
  revoked: boolean;
  // Null means every model.
  models: ReadonlySet<string> | null;
}

export interface KeyLog {
  info(message: string): void;
  warn(message: string): void;
}

export function keyHash(rawKey: string, secret: string): string {
  return createHmac('sha256', secret).update(rawKey).digest('hex');
}

export function generateKey(): string {
  return `${GENERATED_KEY_PREFIX}${randomBytes(GENERATED_KEY_BYTES).toString('base64url')}`;
}

export function keyHint(rawKey: string): string {
  return rawKey.slice(0, HINT_LENGTH);
}

// vLLM's own parsing: the scheme is case-insensitive, and everything after the first space is the key.
export function bearerKey(authorization: string | undefined): string | null {
  if (!authorization) return null;
  const space = authorization.indexOf(' ');
  if (space === -1 || authorization.slice(0, space).toLowerCase() !== 'bearer') return null;
  return authorization.slice(space + 1);
}

function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown';
}

export function keyState(row: KeyRow, now = Date.now()): ApiKey['state'] {
  if (row.revoked_at) return 'revoked';
  if (row.expires_at && row.expires_at.getTime() <= now) return 'expired';
  return 'active';
}

export function toApiKey(row: KeyRow, now = Date.now()): ApiKey {
  return {
    id: String(row.id),
    name: row.name,
    keyHash: row.key_hash,
    hint: row.hint,
    source: row.source,
    createdAt: row.created_at.toISOString(),
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
    expiresAt: row.expires_at?.toISOString() ?? null,
    revokedAt: row.revoked_at?.toISOString() ?? null,
    models: row.models,
    state: keyState(row, now),
  };
}

export type KeyCheck =
  | { ok: true; keyId: string; models: ReadonlySet<string> | null }
  | { ok: false; keyId: string | null };

// The proxy's view of managed keys, held in memory so that checking one never touches Postgres.
// It reloads the whole table on a timer, keeping the last good copy while the database is down, and
// the dashboard API applies its own changes straight away. Until the first load succeeds no key is
// known, so every key is refused: that is the only time it fails closed for a key it has seen before.
export class KeyStore {
  private known = new Map<string, KnownKey>();
  // Counts apply() calls, and notes the count each applied hash was written at, so that a reload
  // whose SELECT ran before a dashboard change committed cannot undo that change.
  private applyCount = 0;
  private readonly appliedAt = new Map<string, number>();
  private loaded = false;
  private failing = false;
  private readonly lastUsed = new Map<string, Date>();
  private refreshTimer: NodeJS.Timeout | undefined;
  private flushTimer: NodeJS.Timeout | undefined;
  private readonly firstLoad: Promise<void>;
  private resolveFirstLoad: () => void = () => {};
  private readonly startedAt: number;

  constructor(
    private readonly source: KeySource,
    private readonly secret: string,
    private readonly log: KeyLog,
    private readonly now: () => number = Date.now,
    private readonly options: { refreshMs?: number; flushMs?: number; graceMs?: number } = {},
  ) {
    this.startedAt = now();
    this.firstLoad = new Promise((resolve) => {
      this.resolveFirstLoad = resolve;
    });
  }

  get isLoaded(): boolean {
    return this.loaded;
  }

  start(): void {
    const refresh = async () => {
      await this.refresh();
      this.refreshTimer = setTimeout(
        () => void refresh(),
        this.options.refreshMs ?? REFRESH_INTERVAL_MS,
      );
      this.refreshTimer.unref();
    };
    void refresh();
    this.flushTimer = setInterval(
      () => void this.flushLastUsed(),
      this.options.flushMs ?? LAST_USED_FLUSH_MS,
    );
    this.flushTimer.unref();
  }

  async stop(): Promise<void> {
    clearTimeout(this.refreshTimer);
    clearInterval(this.flushTimer);
    await this.flushLastUsed();
  }

  async refresh(): Promise<boolean> {
    const mark = this.applyCount;
    try {
      const rows = await this.source.load();
      this.replace(rows, mark);
      if (this.failing) this.log.info('managed keys reloaded');
      this.failing = false;
      return true;
    } catch (error) {
      if (!this.failing) {
        this.log.warn(
          `managed keys could not be loaded (code ${codeOf(error)}); ${this.loaded ? 'keeping the last good copy' : 'refusing every key until they load'}`,
        );
      }
      this.failing = true;
      return false;
    }
  }

  // Applies a row the dashboard just wrote, so a new or revoked key takes effect at once.
  apply(row: KeyRow): void {
    this.applyCount += 1;
    this.appliedAt.set(row.key_hash, this.applyCount);
    this.known.set(row.key_hash, this.entry(row));
  }

  // Requests only wait at startup, for the first load or the grace period, whichever comes first.
  async whenReady(): Promise<void> {
    if (this.loaded) return;
    const remaining = this.startedAt + (this.options.graceMs ?? STARTUP_GRACE_MS) - this.now();
    if (remaining <= 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.firstLoad,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, remaining);
      }),
    ]);
    clearTimeout(timer);
  }

  check(rawKey: string | null): KeyCheck {
    if (rawKey === null) return { ok: false, keyId: null };
    const hash = keyHash(rawKey, this.secret);
    const entry = this.known.get(hash);
    // The lookup is by keyed hash, so its timing cannot reveal the key. The digests are compared
    // in constant time as well, so no string comparison ever touches key material.
    const digest = Buffer.from(hash, 'hex');
    if (!entry || !timingSafeEqual(entry.digest, digest)) return { ok: false, keyId: null };
    if (entry.revoked || (entry.expiresAt !== null && entry.expiresAt <= this.now())) {
      return { ok: false, keyId: entry.id };
    }
    this.lastUsed.set(entry.id, new Date(this.now()));
    return { ok: true, keyId: entry.id, models: entry.models };
  }

  // Which key a hash belongs to, for recording rows in passthrough mode. Null if unknown.
  idForHash(hash: string): string | null {
    return this.known.get(hash)?.id ?? null;
  }

  private entry(row: KeyRow): KnownKey {
    return {
      id: String(row.id),
      digest: Buffer.from(row.key_hash, 'hex'),
      expiresAt: row.expires_at?.getTime() ?? null,
      revoked: row.revoked_at !== null,
      models: row.models === null ? null : new Set(row.models),
    };
  }

  // mark is the apply count when the load started. A key applied since then keeps its applied
  // entry, because the load may predate it. Later loads include it, and the note is dropped.
  private replace(rows: KeyRow[], mark: number): void {
    const next = new Map(rows.map((row) => [row.key_hash, this.entry(row)]));
    for (const [hash, at] of this.appliedAt) {
      const applied = this.known.get(hash);
      if (at > mark && applied) next.set(hash, applied);
      else this.appliedAt.delete(hash);
    }
    this.known = next;
    if (!this.loaded) {
      this.loaded = true;
      this.log.info(`managed keys loaded: ${rows.length}`);
      this.resolveFirstLoad();
    }
  }

  private async flushLastUsed(): Promise<void> {
    if (this.lastUsed.size === 0) return;
    const batch = [...this.lastUsed];
    this.lastUsed.clear();
    try {
      await this.source.touch(batch);
    } catch (error) {
      // Lost on failure: last used is a convenience, and retrying would only pile up.
      this.log.warn(`managed key last-used times not saved (code ${codeOf(error)})`);
    }
  }
}
