// Kills Postgres in the middle of a write burst, then checks which acknowledged
// commits survived crash recovery - once per synchronous_commit setting.
// Only touches this project's own container. Usage: npm run wal:crash
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { loadConfig } from '../src/config.ts';

const run = promisify(execFile);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const compose = (...args: string[]) => run('docker', ['compose', ...args], { cwd: ROOT });
const connectionString = loadConfig().databaseUrl;
const WRITERS = 8;

async function connect(queryTimeoutMs?: number): Promise<pg.Client> {
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: 10_000,
    query_timeout: queryTimeoutMs,
  });
  client.on('error', () => {}); // the server is about to disappear; that is the point
  await client.connect();
  return client;
}

/** Recovery is usually quick, but a slow disk can take a while to accept connections. */
async function connectWhenReady(patienceMs = 180_000): Promise<pg.Client> {
  const deadline = Date.now() + patienceMs;
  while (Date.now() < deadline) {
    try {
      return await connect();
    } catch {
      await sleep(500);
    }
  }
  throw new Error('postgres did not come back');
}

async function trial(synchronousCommit: 'on' | 'off') {
  const setup = await connectWhenReady();
  await setup.query('CREATE TABLE IF NOT EXISTS wal_probe (run text, n int)');
  await setup.query('TRUNCATE wal_probe');
  await setup.query('CHECKPOINT'); // the table itself must survive the crash
  await setup.end();

  const acknowledged: number[] = [];
  let next = 0;
  let stop = false;

  // Connect everyone first, so the whole burst window is spent writing.
  // The timeout stops a writer hanging forever on a connection to a dead server.
  const clients = await Promise.all(Array.from({ length: WRITERS }, () => connect(10_000)));

  const writers = clients.map(async (client) => {
    try {
      await client.query(`SET synchronous_commit = ${synchronousCommit}`);
      while (!stop) {
        const n = next++;
        await client.query('INSERT INTO wal_probe VALUES ($1, $2)', [synchronousCommit, n]);
        acknowledged.push(n); // the application now believes this row is saved
      }
    } catch {
      // connection died with the server
    } finally {
      client.end().catch(() => {});
    }
  });

  await sleep(1_500);
  await compose('kill', 'postgres'); // SIGKILL: no shutdown checkpoint, no flushing
  stop = true;
  await Promise.all(writers);
  await compose('start', 'postgres');

  const check = await connectWhenReady();
  const { rows } = await check.query<{ n: number }>('SELECT n FROM wal_probe');
  await check.end();
  const survived = new Set(rows.map((r) => r.n));

  return {
    synchronous_commit: synchronousCommit,
    'acknowledged commits': acknowledged.length,
    'LOST after crash': acknowledged.filter((n) => !survived.has(n)).length,
  };
}

const results = [await trial('on'), await trial('off')];
console.table(results);

const { stdout, stderr } = await compose('logs', '--no-log-prefix', '--tail', '40', 'postgres');
console.log('Crash recovery, as Postgres logged it:');
console.log(
  `${stdout}\n${stderr}`
    .split('\n')
    .filter((line) => /not properly shut down|redo (starts|done)/.test(line))
    .join('\n'),
);

const cleanup = await connectWhenReady();
await cleanup.query('DROP TABLE wal_probe');
await cleanup.end();
