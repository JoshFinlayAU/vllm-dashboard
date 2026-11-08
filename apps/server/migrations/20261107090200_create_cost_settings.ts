import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('model_mappings')
    .addColumn('local_model', 'text', (col) => col.notNull())
    .addColumn('comparison_group', 'text', (col) => col.notNull())
    // Deliberately not a foreign key: list keys get renamed, and that must flag, not cascade.
    .addColumn('provider_model', 'text', (col) => col.notNull())
    .addPrimaryKeyConstraint('model_mappings_pkey', ['local_model', 'comparison_group'])
    .execute();

  await db.schema
    .createTable('rate_overrides')
    .addColumn('provider_model', 'text', (col) => col.primaryKey())
    .addColumn('input_per_token', 'numeric', (col) => col.check(sql`input_per_token >= 0`))
    .addColumn('output_per_token', 'numeric', (col) => col.check(sql`output_per_token >= 0`))
    .addColumn('cached_input_per_token', 'numeric', (col) =>
      col.check(sql`cached_input_per_token >= 0`),
    )
    .execute();

  await db.schema
    .createTable('local_cost_inputs')
    .addColumn('id', 'boolean', (col) =>
      col
        .primaryKey()
        .defaultTo(true)
        .check(sql`id`),
    )
    .addColumn('currency', 'text', (col) => col.notNull().check(sql`currency ~ '^[A-Z]{3}$'`))
    .addColumn('usd_per_local', 'numeric', (col) => col.check(sql`usd_per_local > 0`))
    .addColumn('electricity_price_per_kwh', 'numeric', (col) =>
      col.check(sql`electricity_price_per_kwh >= 0`),
    )
    .addColumn('overhead_factor', 'numeric', (col) =>
      col.notNull().check(sql`overhead_factor >= 1`),
    )
    .addColumn('hardware_cost', 'numeric', (col) => col.check(sql`hardware_cost >= 0`))
    .addColumn('hardware_lifetime_days', 'numeric', (col) =>
      col.check(sql`hardware_lifetime_days > 0`),
    )
    .execute();
}
