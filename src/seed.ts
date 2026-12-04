import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { assertLocal } from './localOnly.ts';

const SCHEMA = new URL('../db/schema.sql', import.meta.url);

async function ensureDatabaseExists(databaseUrl: string): Promise<void> {
  const target = new URL(databaseUrl);
  const name = target.pathname.slice(1);
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`unsupported database name "${name}"`);
  target.pathname = '/postgres';

  const admin = new pg.Client({ connectionString: target.toString() });
  await admin.connect();
  try {
    const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (found.rowCount === 0) await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
}

async function withClient<T>(databaseUrl: string, fn: (client: pg.Client) => Promise<T>) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Creates the tables and one fictional event (id 1) with `seatCount` seats. */
async function createAndSeed(client: pg.Client, seatCount: number): Promise<void> {
  await client.query(await readFile(SCHEMA, 'utf8'));
  await client.query(
    `INSERT INTO events (name, base_price_cents) VALUES ('Monsoon Static', 250000)`,
  );
  // Labels A1..A20, B1..B20, ... Z20, then AA1 onwards for very large venues.
  await client.query(
    `INSERT INTO seats (event_id, label)
     SELECT 1,
            repeat(chr(65 + ((n / 20) % 26)), 1 + (n / 520)) || ((n % 20) + 1)
       FROM generate_series(0, $1::int - 1) AS n`,
    [seatCount],
  );
}

/** DESTRUCTIVE: drops everything, then starts again. For local development and tests. */
export async function resetDatabase(databaseUrl: string, seatCount = 200): Promise<void> {
  assertLocal('Resetting the database', [databaseUrl]);
  await ensureDatabaseExists(databaseUrl);
  await withClient(databaseUrl, async (client) => {
    await client.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
    await createAndSeed(client, seatCount);
  });
}

/**
 * Safe to run on every start: does nothing if the tables already exist. Returns whether
 * it created them. The advisory lock stops two servers from initialising at once.
 */
export async function initDatabase(databaseUrl: string, seatCount = 200): Promise<boolean> {
  return withClient(databaseUrl, async (client) => {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('ticket-engine:init'))`);
    const { rows } = await client.query(`SELECT to_regclass('public.events') AS found`);
    const missing = rows[0].found === null;
    if (missing) await createAndSeed(client, seatCount);
    await client.query('COMMIT');
    return missing;
  });
}
