// Runs the same stampede against every strategy and prints one comparison table.
// Usage: npm run compare -- [--users 2000] [--seats 200] [--concurrency 100] [--workers 4]
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { loadConfig, STRATEGIES, type StrategyName } from '../src/config.ts';
import { assertLocal } from '../src/localOnly.ts';
import { connectRedis } from '../src/redis.ts';
import { resetDatabase } from '../src/seed.ts';
import { deliver, paymentEvent } from './paymentProvider.ts';

const { values } = parseArgs({
  options: {
    users: { type: 'string', default: '2000' },
    seats: { type: 'string', default: '200' },
    concurrency: { type: 'string', default: '100' },
    workers: { type: 'string', default: '4' },
  },
});
const USERS = Number(values.users);
const SEATS = Number(values.seats);
const CONCURRENCY = Number(values.concurrency);
const PORT = 4199;
const HOLD_TTL_MS = 600_000; // far longer than a normal run
const BASE_URL = `http://127.0.0.1:${PORT}`;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const config = loadConfig();
// Checked up front: this script drops tables and empties Redis between strategies.
assertLocal('npm run compare', [config.databaseUrl, ...config.redisUrls]);

async function startServer(strategy: StrategyName): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: ROOT,
    // Set COMPARE_SERVER_LOGS=1 to see why the server reported an error.
    stdio: ['ignore', process.env.COMPARE_SERVER_LOGS ? 'inherit' : 'ignore', 'inherit'],
    env: {
      ...process.env,
      STRATEGY: strategy,
      PORT: String(PORT),
      WORKERS: values.workers,
      POOL_SIZE: '15',
      HOLD_TTL_MS: String(HOLD_TTL_MS),
      RATE_LIMIT_BURST: '1000000',
      MAX_DB_QUEUE: '100000',
      LOG_LEVEL: 'error',
    },
  });
  for (let attempt = 0; attempt < 150; attempt++) {
    if (child.exitCode !== null) throw new Error('server exited during startup');
    try {
      const health = await fetch(`${BASE_URL}/health`);
      if (health.ok) {
        await sleep(1_000); // let the remaining cluster workers finish booting
        return child;
      }
    } catch {
      // not listening yet
    }
    await sleep(200);
  }
  child.kill();
  throw new Error('server did not become healthy');
}

async function stopServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
  await sleep(500); // cluster workers exit once the primary's IPC channel closes
}

/** Runs `task(0..total-1)` with at most `limit` in flight. */
async function pool(total: number, limit: number, task: (i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, total) }, async () => {
      while (next < total) await task(next++);
    }),
  );
}

/** Users crowd the front rows, so a few seats are far more contested than the rest. */
function pickSeats(): number[] {
  const first = 1 + Math.floor(Math.random() ** 2 * SEATS);
  return Math.random() < 0.5 && first < SEATS ? [first, first + 1] : [first];
}

const percentile = (sorted: number[], p: number) =>
  Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0);

async function run(strategy: StrategyName, db: pg.Client) {
  await resetDatabase(config.databaseUrl, SEATS);
  const redis = await connectRedis(config.redisUrls);
  await Promise.all(redis.map((node) => node.flushdb())); // this project's own containers
  redis.forEach((node) => node.disconnect());

  const server = await startServer(strategy);
  try {
    await db.query('CHECKPOINT'); // same WAL starting conditions for every strategy
    const before = (await db.query('SELECT pg_current_wal_lsn() AS lsn')).rows[0].lsn;

    const latencies: number[] = [];
    const tally = { held: 0, conflict: 0, shed: 0, error: 0, duplicateWebhooks: 0 };
    const errorKinds = new Map<string, number>();
    // 503 is the server protecting itself under load; anything else is a real failure.
    const fail = (kind: string) => {
      if (kind.endsWith('503')) return void tally.shed++;
      tally.error++;
      errorKinds.set(kind, (errorKinds.get(kind) ?? 0) + 1);
    };
    const startedAt = performance.now();

    await pool(USERS, CONCURRENCY, async (i) => {
      const t0 = performance.now();
      try {
        const response = await fetch(`${BASE_URL}/events/1/holds`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ userId: `user-${i}`, seatIds: pickSeats() }),
        });
        const body = (await response.json()) as { id: string; totalCents: number };
        latencies.push(performance.now() - t0);
        if (response.status === 409) return void tally.conflict++;
        if (response.status !== 201) return fail(`hold ${response.status}`);

        tally.held++;

        // Winners pay immediately, and the provider delivers the event twice.
        const event = paymentEvent(body);
        const deliveries = await Promise.all([
          deliver(BASE_URL, config.webhookSecret, event),
          deliver(BASE_URL, config.webhookSecret, event),
        ]);
        for (const d of deliveries) if (d.status !== 200) fail(`webhook ${d.status}`);
        tally.duplicateWebhooks += deliveries.filter((d) => d.body.duplicate).length;
      } catch (err) {
        const { message, cause } = err as Error & { cause?: { code?: string } };
        fail(`client: ${cause?.code ?? message}`);
      }
    });
    if (errorKinds.size > 0) {
      process.stdout.write(`errors ${JSON.stringify(Object.fromEntries(errorKinds))} `);
    }

    const seconds = (performance.now() - startedAt) / 1000;
    const stats = (
      await db.query(
        `SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), $1)::float8 AS "walBytes",
                (SELECT count(*)::int FROM booked_seats) AS sold,
                (SELECT count(*)::int FROM refunds) AS refunds`,
        [before],
      )
    ).rows[0];
    // A double promise means two holds on one seat were valid at the same time.
    // Re-selling a seat after its earlier hold expired is correct behaviour.
    const doublePromised = (
      await db.query<{ n: number }>(
        `WITH h AS (SELECT id, unnest(seat_ids) AS seat, created_at, expires_at FROM holds)
         SELECT count(DISTINCT a.seat)::int AS n
           FROM h a JOIN h b ON a.seat = b.seat AND a.id < b.id
          WHERE a.created_at < b.expires_at AND b.created_at < a.expires_at`,
      )
    ).rows[0]!.n;
    if (seconds * 1000 > HOLD_TTL_MS) {
      process.stdout.write('(run outlasted the hold TTL, was the machine asleep? ignore timings) ');
    }
    latencies.sort((a, b) => a - b);

    return {
      strategy,
      'holds granted': tally.held,
      rejected: tally.conflict,
      'shed (503)': tally.shed,
      errors: tally.error,
      'DOUBLE-PROMISED seats': doublePromised,
      'seats sold': stats.sold,
      'paid then refunded': stats.refunds,
      'dup webhooks absorbed': tally.duplicateWebhooks,
      'p50 ms': percentile(latencies, 0.5),
      'p99 ms': percentile(latencies, 0.99),
      'req/s': Math.round(USERS / seconds),
      'WAL KB': Math.round(stats.walBytes / 1024),
    };
  } finally {
    await stopServer(server);
  }
}

console.log(
  `${USERS} users, ${SEATS} seats, ${CONCURRENCY} concurrent, ${values.workers} server processes\n`,
);
await resetDatabase(config.databaseUrl, SEATS);
const db = new pg.Client({ connectionString: config.databaseUrl });
await db.connect();
const results: Awaited<ReturnType<typeof run>>[] = [];
try {
  for (const strategy of STRATEGIES) {
    process.stdout.write(`running ${strategy}... `);
    results.push(await run(strategy, db));
    console.log('done');
  }
} finally {
  await db.end();
}

// Transposed so the table fits a normal terminal: one column per strategy.
const metrics = Object.keys(results[0]!).filter((k) => k !== 'strategy');
console.table(
  Object.fromEntries(
    metrics.map((metric) => [
      metric,
      Object.fromEntries(results.map((r) => [r.strategy, r[metric as keyof typeof r]])),
    ]),
  ),
);
