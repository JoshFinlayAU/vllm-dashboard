import type { PriceListStatus } from '@vllm-dashboard/shared';
import { Decimal } from 'decimal.js';
import { sql, type Kysely, type SqlBool } from 'kysely';
import type { RateValues } from '../costing/index.js';
import type { Database } from '../db/index.js';
import type { FetchText } from './fetch-text.js';
import type { CollectLogger } from './scraper.js';

export const PRICE_LIST_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

const FETCH_TIMEOUT_MS = 60_000;
const MAX_LIST_BYTES = 32 * 1024 * 1024;
// A much smaller list is more likely truncated or tampered with than genuinely this short.
const MIN_ENTRIES = 500;
const MIN_FRACTION_OF_CURRENT = 0.5;
// The dearest real rate today is under 0.01 per token. Far above it is corrupt or hostile data.
const MAX_RATE_PER_TOKEN = 1;
const MAX_TEXT_LENGTH = 256;
const INSERT_BATCH = 500;

export interface PriceEntry {
  providerModel: string;
  provider: string | null;
  mode: string | null;
  input: string;
  output: string;
  cachedInput: string | null;
}

export type ParsedPriceList =
  { ok: true; entries: PriceEntry[]; rejected: number } | { ok: false; reason: string };

function cleanText(value: unknown): string | null {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_TEXT_LENGTH &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : null;
}

// Undefined for an absent field, null for a present field that cannot be a rate.
function rateOf(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < 0 || value > MAX_RATE_PER_TOKEN) return null;
  return new Decimal(String(value)).toFixed();
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The list is community-edited, so it is untrusted. Entries not priced per token are ignored, since
// they cannot price a chat request. Entries that claim to be and fail validation are rejected.
export function parsePriceList(text: string): ParsedPriceList {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  if (!isObject(parsed)) return { ok: false, reason: 'not_an_object' };

  const entries: PriceEntry[] = [];
  let rejected = 0;
  for (const [key, value] of Object.entries(parsed)) {
    if (key === 'sample_spec') continue;
    if (!isObject(value)) {
      rejected += 1;
      continue;
    }
    const input = rateOf(value.input_cost_per_token);
    const output = rateOf(value.output_cost_per_token);
    const cachedInput = rateOf(value.cache_read_input_token_cost);
    if (input === undefined || output === undefined) continue;
    const providerModel = cleanText(key);
    if (input === null || output === null || cachedInput === null || providerModel === null) {
      rejected += 1;
      continue;
    }
    entries.push({
      providerModel,
      provider: cleanText(value.litellm_provider),
      mode: cleanText(value.mode),
      input,
      output,
      cachedInput: cachedInput ?? null,
    });
  }
  if (entries.length < MIN_ENTRIES) return { ok: false, reason: 'too_few_entries' };
  return { ok: true, entries, rejected };
}

async function recordFailure(db: Kysely<Database>, at: Date, reason: string): Promise<void> {
  await db
    .insertInto('price_list_sync')
    .values({ last_attempt_at: at, last_error: reason })
    .onConflict((conflict) =>
      conflict.column('id').doUpdateSet({ last_attempt_at: at, last_error: reason }),
    )
    .execute();
}

export async function getPriceListStatus(db: Kysely<Database>): Promise<PriceListStatus> {
  const row = await db.selectFrom('price_list_sync').selectAll().executeTakeFirst();
  return {
    lastAttemptAt: row?.last_attempt_at.toISOString() ?? null,
    lastSuccessAt: row?.last_success_at?.toISOString() ?? null,
    lastError: row?.last_error ?? null,
    entryCount: row?.entry_count ?? 0,
    rejectedCount: row?.rejected_count ?? 0,
  };
}

// Mapping targets with no list entry. Some may still price from a complete override.
export async function getVanishedTargets(db: Kysely<Database>): Promise<string[]> {
  const rows = await db
    .selectFrom('model_mappings')
    .leftJoin(
      'price_list_entries',
      'price_list_entries.provider_model',
      'model_mappings.provider_model',
    )
    .where('price_list_entries.provider_model', 'is', null)
    .select('model_mappings.provider_model')
    .distinct()
    .orderBy('model_mappings.provider_model')
    .execute();
  return rows.map((row) => row.provider_model);
}

export type SyncResult =
  | { ok: true; entries: number; rejected: number; vanishedTargets: string[] }
  | { ok: false; reason: string };

// Validates fully before touching the table, then swaps in one transaction, so any failure leaves
// the last good copy in place.
export async function syncPriceList(options: {
  db: Kysely<Database>;
  logger: CollectLogger;
  fetchText: FetchText;
  url?: string;
  now?: () => Date;
}): Promise<SyncResult> {
  const { db, logger } = options;
  const at = options.now?.() ?? new Date();
  const fail = async (reason: string): Promise<SyncResult> => {
    logger.warn(`price list sync failed (${reason}), any existing copy stays in use`);
    await recordFailure(db, at, reason);
    return { ok: false, reason };
  };

  const fetched = await options.fetchText(options.url ?? PRICE_LIST_URL, {
    timeoutMs: FETCH_TIMEOUT_MS,
    maxBytes: MAX_LIST_BYTES,
  });
  if (!fetched.ok) return fail(fetched.reason);
  const parsed = parsePriceList(fetched.text);
  if (!parsed.ok) return fail(parsed.reason);
  const { entryCount } = await getPriceListStatus(db);
  if (parsed.entries.length < entryCount * MIN_FRACTION_OF_CURRENT) return fail('list_shrank');

  await db.transaction().execute(async (trx) => {
    await trx.deleteFrom('price_list_entries').execute();
    for (let index = 0; index < parsed.entries.length; index += INSERT_BATCH) {
      await trx
        .insertInto('price_list_entries')
        .values(
          parsed.entries.slice(index, index + INSERT_BATCH).map((entry) => ({
            provider_model: entry.providerModel,
            provider: entry.provider,
            mode: entry.mode,
            input_per_token: entry.input,
            output_per_token: entry.output,
            cached_input_per_token: entry.cachedInput,
          })),
        )
        .execute();
    }
    const values = {
      last_attempt_at: at,
      last_success_at: at,
      last_error: null,
      entry_count: parsed.entries.length,
      rejected_count: parsed.rejected,
    };
    await trx
      .insertInto('price_list_sync')
      .values(values)
      .onConflict((conflict) => conflict.column('id').doUpdateSet(values))
      .execute();
  });

  const vanishedTargets = await getVanishedTargets(db);
  logger.info(`price list synced: ${parsed.entries.length} entries, ${parsed.rejected} rejected`);
  if (vanishedTargets.length > 0) {
    logger.warn(`price list has no entry for mapped targets: ${vanishedTargets.join(', ')}`);
  }
  return {
    ok: true,
    entries: parsed.entries.length,
    rejected: parsed.rejected,
    vanishedTargets,
  };
}

export async function getListedRates(
  db: Kysely<Database>,
  providerModels: string[],
): Promise<Map<string, RateValues>> {
  if (providerModels.length === 0) return new Map();
  const rows = await db
    .selectFrom('price_list_entries')
    .selectAll()
    .where('provider_model', 'in', providerModels)
    .execute();
  return new Map(
    rows.map((row) => [
      row.provider_model,
      {
        input: row.input_per_token,
        output: row.output_per_token,
        cachedInput: row.cached_input_per_token,
      },
    ]),
  );
}

// Shown before anything is typed. A starting point only: keys that a sync drops or renames simply
// fall out, and typing searches the whole list.
export const SUGGESTED_PROVIDER_MODELS = [
  'gpt-5.5',
  'gpt-5.4-mini',
  'gpt-4.1',
  'gpt-4o',
  'gpt-4o-mini',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'claude-sonnet-4-5',
  'gemini/gemini-2.5-pro',
  'gemini/gemini-2.5-flash',
  'gemini/gemini-3.5-flash',
  'deepseek/deepseek-chat',
  'deepseek/deepseek-reasoner',
  'mistral/mistral-large-latest',
  'mistral/mistral-medium-latest',
  'mistral/mistral-small-latest',
  'xai/grok-4.5',
];

const CHAT_MODES = ['chat', 'completion', 'responses'];

export interface PriceSearch {
  entries: PriceEntry[];
  // Matches left out because they cannot price a chat request: a zero price or a non-chat mode.
  hidden: number;
}

// For the mapping picker in the settings UI. Every word has to match the key or the provider.
export async function searchPriceList(
  db: Kysely<Database>,
  query: string,
  limit = 50,
): Promise<PriceSearch> {
  const words = query.trim().split(/\s+/).filter(Boolean);
  let matching = db.selectFrom('price_list_entries');
  if (words.length === 0) {
    matching = matching.where('provider_model', 'in', SUGGESTED_PROVIDER_MODELS);
  }
  for (const word of words) {
    const pattern = `%${word.replace(/[\\%_]/g, '\\$&')}%`;
    matching = matching.where((eb) =>
      eb.or([eb('provider_model', 'ilike', pattern), eb('provider', 'ilike', pattern)]),
    );
  }
  const usable = sql<SqlBool>`input_per_token > 0 AND output_per_token > 0 AND (mode IS NULL OR mode IN (${sql.join(CHAT_MODES)}))`;
  const [rows, counted] = await Promise.all([
    matching
      .selectAll()
      .where(usable)
      .orderBy('provider')
      .orderBy('provider_model')
      .limit(limit)
      .execute(),
    matching
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where(sql<SqlBool>`NOT (${usable})`)
      .executeTakeFirstOrThrow(),
  ]);
  return {
    entries: rows.map((row) => ({
      providerModel: row.provider_model,
      provider: row.provider,
      mode: row.mode,
      input: row.input_per_token,
      output: row.output_per_token,
      cachedInput: row.cached_input_per_token,
    })),
    hidden: Number(counted.count),
  };
}
