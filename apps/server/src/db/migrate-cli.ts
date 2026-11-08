import type { Kysely } from 'kysely';
import { parseConfig } from '../config.js';
import { createDb } from './index.js';
import { migrateToLatest } from './migrate.js';

const config = parseConfig(process.env);
const db = createDb(config.databaseUrl, (error) => console.error('database pool error', error));

try {
  const applied = await migrateToLatest(db as Kysely<unknown>);
  console.log(applied.length > 0 ? `Applied: ${applied.join(', ')}` : 'No migrations to apply');
} finally {
  await db.destroy();
}
