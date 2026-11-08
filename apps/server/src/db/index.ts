import {
  Kysely,
  PostgresDialect,
  type ColumnType,
  type Generated,
  type JSONColumnType,
  type Selectable,
} from 'kysely';
import pg from 'pg';

// One row per proxied request. Metadata only: never prompts, completions or raw keys.
// Null tokens, ttft_ms, status or model mean unknown, never zero.
export interface RequestsTable {
  id: ColumnType<string, never, never>;
  requested_at: ColumnType<Date, Date, never>;
  // HMAC of the client key, or ANONYMOUS_KEY_HASH from the shared package.
  key_hash: string;
  // The managed key that made the request. Null in passthrough mode, for unknown keys and on old rows.
  key_id: string | null;
  endpoint: string;
  // As the client requested it, which may be an alias. Falls back to the id vLLM reported.
  model: string | null;
  // Normalised base URL the request was sent to. Null on rows from before routing.
  backend: string | null;
  status: number | null;
  stream: boolean;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cached_tokens: number | null;
  ttft_ms: number | null;
  duration_ms: number;
  // vLLM's finish_reason, or one of REQUEST_OUTCOMES from the shared package.
  finish_reason: string | null;
}
export type RequestRow = Selectable<RequestsTable>;

export interface ApiKeysTable {
  id: ColumnType<string, never, never>;
  name: string;
  key_hash: string;
  hint: string | null;
  source: 'generated' | 'imported';
  created_at: ColumnType<Date, Date | undefined, never>;
  last_used_at: ColumnType<Date | null, never, Date | null>;
  expires_at: Date | null;
  revoked_at: ColumnType<Date | null, never, Date | null>;
  // Null means every model.
  models: string[] | null;
}

export interface ApiKeyLabelsTable {
  key_hash: string;
  label: string | null;
}

// Numeric columns stay strings end to end, so money never passes through a float.
type Numeric = ColumnType<string, string, string>;
type NullableNumeric = ColumnType<string | null, string | null | undefined, string | null>;

// One row per series per scrape or rollup bucket. A gauge's value is its average over `seconds`,
// and a counter's value is the increase over them.
export interface MetricSamplesTable {
  ts: Date;
  resolution_seconds: number;
  source: string;
  target: string;
  metric: string;
  labels: JSONColumnType<Record<string, string>>;
  kind: 'gauge' | 'counter';
  value: number;
  min_value: number | null;
  max_value: number | null;
  seconds: number;
}

// The last reading of each counter. Survives an app restart, so its hole can be closed.
export interface CounterBaselinesTable {
  source: string;
  target: string;
  series: string;
  value: number;
  observed_at: Date;
}

export interface PriceListEntriesTable {
  provider_model: string;
  provider: string | null;
  mode: string | null;
  input_per_token: Numeric;
  output_per_token: Numeric;
  cached_input_per_token: NullableNumeric;
}

export interface PriceListSyncTable {
  id: Generated<boolean>;
  last_attempt_at: Date;
  last_success_at: Date | null;
  last_error: string | null;
  entry_count: Generated<number>;
  rejected_count: Generated<number>;
}

export interface ModelMappingsTable {
  local_model: string;
  comparison_group: string;
  provider_model: string;
}

export interface RateOverridesTable {
  provider_model: string;
  input_per_token: NullableNumeric;
  output_per_token: NullableNumeric;
  cached_input_per_token: NullableNumeric;
}

export interface LocalCostInputsTable {
  id: Generated<boolean>;
  currency: string;
  usd_per_local: NullableNumeric;
  electricity_price_per_kwh: NullableNumeric;
  overhead_factor: Numeric;
  hardware_cost: NullableNumeric;
  hardware_lifetime_days: NullableNumeric;
}

// Each migration that adds a table adds its row type here.
export interface Database {
  requests: RequestsTable;
  api_key_labels: ApiKeyLabelsTable;
  api_keys: ApiKeysTable;
  metric_samples: MetricSamplesTable;
  counter_baselines: CounterBaselinesTable;
  price_list_entries: PriceListEntriesTable;
  price_list_sync: PriceListSyncTable;
  model_mappings: ModelMappingsTable;
  rate_overrides: RateOverridesTable;
  local_cost_inputs: LocalCostInputsTable;
}

export function createDb(
  databaseUrl: string,
  onPoolError: (error: Error) => void,
): Kysely<Database> {
  const pool = new pg.Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
  // Without a listener an idle client error crashes the process, and a database
  // outage must not take the proxy down with it.
  pool.on('error', onPoolError);
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}
