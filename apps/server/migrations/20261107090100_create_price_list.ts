import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('price_list_entries')
    .addColumn('provider_model', 'text', (col) => col.primaryKey())
    .addColumn('provider', 'text')
    .addColumn('mode', 'text')
    .addColumn('input_per_token', 'numeric', (col) => col.notNull())
    .addColumn('output_per_token', 'numeric', (col) => col.notNull())
    .addColumn('cached_input_per_token', 'numeric')
    .execute();

  // Single row, so the last good sync and the last failure can both be shown.
  await db.schema
    .createTable('price_list_sync')
    .addColumn('id', 'boolean', (col) =>
      col
        .primaryKey()
        .defaultTo(true)
        .check(sql`id`),
    )
    .addColumn('last_attempt_at', 'timestamptz', (col) => col.notNull())
    .addColumn('last_success_at', 'timestamptz')
    .addColumn('last_error', 'text')
    .addColumn('entry_count', 'integer', (col) => col.notNull().defaultTo(0))
    .addColumn('rejected_count', 'integer', (col) => col.notNull().defaultTo(0))
    .execute();
}
