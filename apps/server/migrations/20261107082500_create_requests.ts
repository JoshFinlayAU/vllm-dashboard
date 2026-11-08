import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('requests')
    .addColumn('id', 'bigserial', (col) => col.primaryKey())
    .addColumn('requested_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addColumn('key_hash', 'text', (col) => col.notNull())
    .addColumn('endpoint', 'text', (col) => col.notNull())
    .addColumn('model', 'text')
    .addColumn('status', 'integer')
    .addColumn('stream', 'boolean', (col) => col.notNull())
    .addColumn('prompt_tokens', 'integer')
    .addColumn('completion_tokens', 'integer')
    .addColumn('cached_tokens', 'integer')
    .addColumn('ttft_ms', 'integer')
    .addColumn('duration_ms', 'integer', (col) => col.notNull())
    .addColumn('finish_reason', 'text')
    .execute();

  await db.schema
    .createIndex('requests_requested_at')
    .on('requests')
    .column('requested_at')
    .execute();
  await db.schema
    .createIndex('requests_key_hash_requested_at')
    .on('requests')
    .columns(['key_hash', 'requested_at'])
    .execute();
  await db.schema
    .createIndex('requests_model_requested_at')
    .on('requests')
    .columns(['model', 'requested_at'])
    .execute();

  await db.schema
    .createTable('api_key_labels')
    .addColumn('key_hash', 'text', (col) => col.primaryKey())
    .addColumn('label', 'text')
    .execute();
}
