import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Kysely } from 'kysely';
import { Migrator, type Migration, type MigrationProvider } from 'kysely/migration';

// Resolves to apps/server/migrations from src/db and dist/migrations from dist/src/db.
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

// YYYYMMDDHHMMSS_snake_case, so migrations written in parallel cannot collide.
const MIGRATION_NAME = /^\d{14}_[a-z0-9_]+$/;
const MIGRATION_FILE = /^(.+)\.(ts|js)$/;

class ForwardOnlyProvider implements MigrationProvider {
  constructor(private readonly dir: string) {}

  async getMigrations(): Promise<Record<string, Migration>> {
    const migrations: Record<string, Migration> = {};
    for (const file of await readdir(this.dir)) {
      const name = MIGRATION_FILE.exec(file)?.[1];
      if (!name || file.endsWith('.d.ts')) continue;
      if (!MIGRATION_NAME.test(name)) {
        throw new Error(`Migration ${file} must be named YYYYMMDDHHMMSS_snake_case`);
      }
      const module = (await import(
        /* @vite-ignore */ pathToFileURL(join(this.dir, file)).href
      )) as Partial<Migration>;
      if (typeof module.up !== 'function') {
        throw new Error(`Migration ${file} does not export up()`);
      }
      if (module.down) {
        throw new Error(`Migration ${file} exports down(), but migrations are forward-only`);
      }
      migrations[name] = { up: module.up };
    }
    return migrations;
  }
}

// Returns the names applied by this run. Migrations from parallel work can land with an
// older timestamp than one already applied, so unordered migrations are allowed.
export async function migrateToLatest(
  db: Kysely<unknown>,
  dir: string = MIGRATIONS_DIR,
): Promise<string[]> {
  const migrator = new Migrator({
    db,
    provider: new ForwardOnlyProvider(dir),
    allowUnorderedMigrations: true,
  });
  const { error, results } = await migrator.migrateToLatest();
  if (error) {
    throw error;
  }
  return (results ?? []).map((result) => result.migrationName);
}
