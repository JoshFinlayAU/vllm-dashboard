import type { Kysely } from 'kysely';

// The last reading of each counter, so an app restart can work out the increase across its own hole.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('counter_baselines')
    .addColumn('source', 'text', (col) => col.notNull())
    .addColumn('target', 'text', (col) => col.notNull())
    .addColumn('series', 'text', (col) => col.notNull())
    .addColumn('value', 'double precision', (col) => col.notNull())
    .addColumn('observed_at', 'timestamptz', (col) => col.notNull())
    .addPrimaryKeyConstraint('counter_baselines_pkey', ['source', 'target', 'series'])
    .execute();
}
