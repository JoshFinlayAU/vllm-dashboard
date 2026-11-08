import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('metric_samples')
    .addColumn('ts', 'timestamptz', (col) => col.notNull())
    // 0 for raw scrapes, otherwise the rollup bucket width.
    .addColumn('resolution_seconds', 'integer', (col) => col.notNull())
    .addColumn('source', 'text', (col) => col.notNull())
    // host:port of the scraped endpoint. Two vLLM backends can serve the same model name.
    .addColumn('target', 'text', (col) => col.notNull())
    .addColumn('metric', 'text', (col) => col.notNull())
    .addColumn('labels', 'jsonb', (col) => col.notNull())
    .addColumn('kind', 'text', (col) => col.notNull().check(sql`kind IN ('gauge', 'counter')`))
    .addColumn('value', 'double precision', (col) => col.notNull())
    .addColumn('min_value', 'double precision')
    .addColumn('max_value', 'double precision')
    .addColumn('seconds', 'double precision', (col) => col.notNull())
    .addPrimaryKeyConstraint('metric_samples_pkey', [
      'resolution_seconds',
      'ts',
      'source',
      'target',
      'metric',
      'labels',
    ])
    .execute();

  await db.schema
    .createIndex('metric_samples_metric_ts')
    .on('metric_samples')
    .columns(['metric', 'ts'])
    .execute();
}
