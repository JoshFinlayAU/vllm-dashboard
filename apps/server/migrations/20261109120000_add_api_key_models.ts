import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  // The models a key may call, matched exactly against the request's model field. Null means every
  // model, which is what every key that already exists keeps.
  await db.schema
    .alterTable('api_keys')
    .addColumn('models', sql`text[]`, (col) =>
      col.check(sql`models IS NULL OR cardinality(models) > 0`),
    )
    .execute();
}
