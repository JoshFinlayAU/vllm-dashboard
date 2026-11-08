import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import pg from 'pg';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

const run = promisify(execFile);
const READY_TIMEOUT_MS = 60_000;

async function postgresImage(): Promise<string> {
  const compose = await readFile(new URL('../../../../compose.dev.yaml', import.meta.url), 'utf8');
  const image = /image:\s*(postgres:\S+)/.exec(compose)?.[1];
  if (!image) throw new Error('No postgres image in compose.dev.yaml');
  return image;
}

async function waitForPostgres(databaseUrl: string): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    const client = new pg.Client({ connectionString: databaseUrl });
    client.on('error', () => {});
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      return;
    } catch (error) {
      await client.end().catch(() => {});
      if (Date.now() > deadline) throw error;
      await delay(250);
    }
  }
}

// Throwaway Postgres on an ephemeral localhost port, removed when the run ends.
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const name = `vllm-dashboard-it-${randomBytes(4).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  await run('docker', [
    'run',
    '--detach',
    '--rm',
    '--name',
    name,
    '--env',
    `POSTGRES_PASSWORD=${password}`,
    '--publish',
    '127.0.0.1::5432',
    await postgresImage(),
  ]);
  const teardown = async () => {
    await run('docker', ['rm', '--force', name]);
  };
  try {
    const { stdout } = await run('docker', ['port', name, '5432/tcp']);
    const address = stdout.split('\n')[0]!.trim();
    const databaseUrl = `postgres://postgres:${password}@${address}/postgres`;
    await waitForPostgres(databaseUrl);
    project.provide('databaseUrl', databaseUrl);
  } catch (error) {
    await teardown();
    throw error;
  }
  return teardown;
}
