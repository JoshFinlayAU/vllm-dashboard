import { randomBytes } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { createDb } from '../../src/db/index.js';
import { migrateToLatest } from '../../src/db/migrate.js';

function createsTable(table: string): string {
  return `export async function up(db) { await db.schema.createTable('${table}').addColumn('id', 'integer').execute(); }`;
}

async function hasTable(db: Kysely<unknown>, table: string): Promise<boolean> {
  const { rows } = await sql<{ regclass: string | null }>`
    SELECT to_regclass(${table})::text AS regclass
  `.execute(db);
  return rows[0]?.regclass === table;
}

describe('migrateToLatest', () => {
  let db: Kysely<unknown>;
  let dir: string;
  let databaseName: string;
  const admin = () => new pg.Client({ connectionString: inject('databaseUrl') });

  beforeEach(async () => {
    databaseName = `test_${randomBytes(6).toString('hex')}`;
    const client = admin();
    await client.connect();
    await client.query(`CREATE DATABASE ${databaseName}`);
    await client.end();
    const url = new URL(inject('databaseUrl'));
    url.pathname = `/${databaseName}`;
    db = createDb(url.href, () => {}) as Kysely<unknown>;
    dir = await mkdtemp(join(tmpdir(), 'vllm-dashboard-migrations-'));
  });

  afterEach(async () => {
    await db.destroy();
    await rm(dir, { recursive: true });
    const client = admin();
    await client.connect();
    await client.query(`DROP DATABASE ${databaseName} WITH (FORCE)`);
    await client.end();
  });

  it('applies the real migrations directory', async () => {
    expect(await migrateToLatest(db)).toContain('20261107000000_baseline');
    expect(await migrateToLatest(db)).toEqual([]);
  });

  it('leaves every existing key on all models when model scopes arrive', async () => {
    const real = fileURLToPath(new URL('../../migrations', import.meta.url));
    const scopes = '20261109120000_add_api_key_models.ts';
    // Inside the repo, so the copied migrations can still import kysely.
    const before = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.migrations-'));
    try {
      for (const file of (await readdir(real)).filter((name) => name < scopes)) {
        await copyFile(join(real, file), join(before, file));
      }
      await migrateToLatest(db, before);
      await sql`INSERT INTO api_keys (name, key_hash, source) VALUES ('old', 'h1', 'imported')`.execute(
        db,
      );
      await copyFile(join(real, scopes), join(before, scopes));
      expect(await migrateToLatest(db, before)).toEqual(['20261109120000_add_api_key_models']);
      const { rows } = await sql<{ models: string[] | null }>`SELECT models FROM api_keys`.execute(
        db,
      );
      expect(rows).toEqual([{ models: null }]);
      await expect(sql`UPDATE api_keys SET models = '{}'`.execute(db)).rejects.toMatchObject({
        code: '23514',
      });
    } finally {
      await rm(before, { recursive: true });
    }
  });

  it('applies in timestamp order, once', async () => {
    await writeFile(join(dir, '20260102000000_second.js'), createsTable('second'));
    await writeFile(join(dir, '20260101000000_first.js'), createsTable('first'));
    expect(await migrateToLatest(db, dir)).toEqual([
      '20260101000000_first',
      '20260102000000_second',
    ]);
    expect(await hasTable(db, 'first')).toBe(true);
    expect(await hasTable(db, 'second')).toBe(true);
    expect(await migrateToLatest(db, dir)).toEqual([]);
  });

  it('applies a migration that lands with an older timestamp', async () => {
    await writeFile(join(dir, '20260105000000_later.js'), createsTable('later'));
    await migrateToLatest(db, dir);
    await writeFile(join(dir, '20260103000000_parallel.js'), createsTable('parallel'));
    expect(await migrateToLatest(db, dir)).toEqual(['20260103000000_parallel']);
    expect(await hasTable(db, 'parallel')).toBe(true);
  });

  it('rejects a numbered filename', async () => {
    await writeFile(join(dir, '001_numbered.js'), createsTable('numbered'));
    await expect(migrateToLatest(db, dir)).rejects.toThrow(/YYYYMMDDHHMMSS/);
  });

  it('rejects a migration with down()', async () => {
    await writeFile(
      join(dir, '20260101000000_reversible.js'),
      `${createsTable('reversible')}\nexport async function down() {}`,
    );
    await expect(migrateToLatest(db, dir)).rejects.toThrow(/forward-only/);
  });

  it('surfaces a failing migration', async () => {
    await writeFile(
      join(dir, '20260101000000_broken.js'),
      `export async function up() { throw new Error('boom'); }`,
    );
    await expect(migrateToLatest(db, dir)).rejects.toThrow('boom');
  });
});
