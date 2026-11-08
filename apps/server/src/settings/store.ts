// Data access for the settings UI: model mappings, rate overrides and local cost inputs.
import type {
  LocalCostInputs,
  LocalModelRow,
  ModelMapping,
  RateOverride,
} from '@vllm-dashboard/shared';
import { sql, type Kysely } from 'kysely';
import type { RateValues } from '../costing/index.js';
import type { Database } from '../db/index.js';

export const DEFAULT_LOCAL_COST_INPUTS: LocalCostInputs = {
  currency: 'USD',
  usdPerLocal: null,
  electricityPricePerKwh: null,
  overheadFactor: '1',
  hardwareCost: null,
  hardwareLifetimeDays: null,
};

export async function listMappings(db: Kysely<Database>): Promise<ModelMapping[]> {
  const rows = await db
    .selectFrom('model_mappings')
    .selectAll()
    .orderBy('local_model')
    .orderBy('comparison_group')
    .execute();
  return rows.map((row) => ({
    localModel: row.local_model,
    comparisonGroup: row.comparison_group,
    providerModel: row.provider_model,
  }));
}

export async function saveMapping(db: Kysely<Database>, mapping: ModelMapping): Promise<void> {
  await db
    .insertInto('model_mappings')
    .values({
      local_model: mapping.localModel,
      comparison_group: mapping.comparisonGroup,
      provider_model: mapping.providerModel,
    })
    .onConflict((conflict) =>
      conflict
        .columns(['local_model', 'comparison_group'])
        .doUpdateSet({ provider_model: mapping.providerModel }),
    )
    .execute();
}

export async function deleteMapping(
  db: Kysely<Database>,
  key: Pick<ModelMapping, 'localModel' | 'comparisonGroup'>,
): Promise<boolean> {
  const { numDeletedRows } = await db
    .deleteFrom('model_mappings')
    .where('local_model', '=', key.localModel)
    .where('comparison_group', '=', key.comparisonGroup)
    .executeTakeFirst();
  return numDeletedRows > 0n;
}

export async function listRateOverrides(db: Kysely<Database>): Promise<RateOverride[]> {
  const rows = await db
    .selectFrom('rate_overrides')
    .selectAll()
    .orderBy('provider_model')
    .execute();
  return rows.map((row) => ({
    providerModel: row.provider_model,
    input: row.input_per_token,
    output: row.output_per_token,
    cachedInput: row.cached_input_per_token,
  }));
}

export async function saveRateOverride(
  db: Kysely<Database>,
  override: RateOverride,
): Promise<void> {
  const values = {
    input_per_token: override.input,
    output_per_token: override.output,
    cached_input_per_token: override.cachedInput,
  };
  await db
    .insertInto('rate_overrides')
    .values({ provider_model: override.providerModel, ...values })
    .onConflict((conflict) => conflict.column('provider_model').doUpdateSet(values))
    .execute();
}

export async function deleteRateOverride(
  db: Kysely<Database>,
  providerModel: string,
): Promise<boolean> {
  const { numDeletedRows } = await db
    .deleteFrom('rate_overrides')
    .where('provider_model', '=', providerModel)
    .executeTakeFirst();
  return numDeletedRows > 0n;
}

export async function getRateOverrides(
  db: Kysely<Database>,
  providerModels: string[],
): Promise<Map<string, RateValues>> {
  if (providerModels.length === 0) return new Map();
  const rows = await db
    .selectFrom('rate_overrides')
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

export async function getLocalCostInputs(db: Kysely<Database>): Promise<LocalCostInputs> {
  const row = await db.selectFrom('local_cost_inputs').selectAll().executeTakeFirst();
  if (!row) return DEFAULT_LOCAL_COST_INPUTS;
  return {
    currency: row.currency,
    usdPerLocal: row.usd_per_local,
    electricityPricePerKwh: row.electricity_price_per_kwh,
    overheadFactor: row.overhead_factor,
    hardwareCost: row.hardware_cost,
    hardwareLifetimeDays: row.hardware_lifetime_days,
  };
}

export async function saveLocalCostInputs(
  db: Kysely<Database>,
  inputs: LocalCostInputs,
): Promise<void> {
  const values = {
    currency: inputs.currency,
    usd_per_local: inputs.usdPerLocal,
    electricity_price_per_kwh: inputs.electricityPricePerKwh,
    overhead_factor: inputs.overheadFactor,
    hardware_cost: inputs.hardwareCost,
    hardware_lifetime_days: inputs.hardwareLifetimeDays,
  };
  await db
    .insertInto('local_cost_inputs')
    .values(values)
    .onConflict((conflict) => conflict.column('id').doUpdateSet(values))
    .execute();
}

// requests.backend is a base URL and a scrape target is already host:port. Null on older rows.
function backendHost(backend: string | null): string | null {
  if (backend === null) return null;
  return /^https?:\/\//.test(backend) ? new URL(backend).host : backend;
}

// Every model ID seen in requests or in vLLM's metrics, so a new ID can be shown as unmapped even
// before it has traffic. Old IDs stay listed, because history stays under them. Rows hold the ID the
// client asked for, so each alias of one model is its own ID here and needs its own mapping.
export async function listLocalModels(db: Kysely<Database>): Promise<LocalModelRow[]> {
  const [{ rows }, mapped] = await Promise.all([
    sql<{ model: string; backend: string | null }>`
      SELECT model, backend FROM requests WHERE model IS NOT NULL GROUP BY model, backend
      UNION
      SELECT labels->>'model_name', target FROM metric_samples
      WHERE source = 'vllm' AND labels ? 'model_name'
      GROUP BY labels->>'model_name', target
    `.execute(db),
    db.selectFrom('model_mappings').select('local_model').distinct().execute(),
  ]);
  const mappedModels = new Set(mapped.map((row) => row.local_model));
  const backends = new Map<string, Set<string>>();
  for (const { model, backend } of rows) {
    const hosts = backends.get(model) ?? new Set<string>();
    const host = backendHost(backend);
    if (host !== null) hosts.add(host);
    backends.set(model, hosts);
  }
  return [...backends.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([model, hosts]) => ({
      model,
      mapped: mappedModels.has(model),
      backends: [...hosts].sort(),
    }));
}
