import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable('api_keys')
    .addColumn('id', 'bigserial', (col) => col.primaryKey())
    .addColumn('name', 'text', (col) => col.notNull())
    // HMAC-SHA256 of the raw key with KEY_HMAC_SECRET, the same as requests.key_hash.
    .addColumn('key_hash', 'text', (col) => col.notNull().unique())
    // The first characters of a generated key, so a person can tell keys apart. Null when imported.
    .addColumn('hint', 'text')
    .addColumn('source', 'text', (col) =>
      col.notNull().check(sql`source IN ('generated', 'imported')`),
    )
    .addColumn('created_at', 'timestamptz', (col) => col.notNull().defaultTo(sql`now()`))
    .addColumn('last_used_at', 'timestamptz')
    .addColumn('expires_at', 'timestamptz')
    .addColumn('revoked_at', 'timestamptz')
    .execute();

  // No foreign key: rows are written in batches by the recorder and must never fail on this.
  await db.schema.alterTable('requests').addColumn('key_id', 'bigint').execute();
  await db.schema
    .createIndex('requests_key_id_requested_at')
    .on('requests')
    .columns(['key_id', 'requested_at'])
    .execute();
}
