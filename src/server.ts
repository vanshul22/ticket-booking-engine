import cluster from 'node:cluster';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { recycleDemoBookings } from './demo/recycle.ts';
import { startSweeper } from './holds/expiry.ts';
import { initDatabase } from './seed.ts';

const config = loadConfig();

if (config.workers > 1 && cluster.isPrimary) {
  // Separate processes share nothing in memory, so only Postgres and Redis can
  // coordinate them - the same constraint as running on several machines.
  for (let i = 0; i < config.workers; i++) cluster.fork();
  cluster.on('exit', (worker, code) => console.error(`worker ${worker.id} exited (${code})`));
  console.log(`${config.workers} workers, strategy=${config.strategy}, port=${config.port}`);
} else {
  if (config.autoInitDb && (await initDatabase(config.databaseUrl))) {
    console.log('database was empty: created the tables and the demo event');
  }
  const { app, deps } = await buildApp(config);
  const stopSweeper = startSweeper(deps.db, config.sweepIntervalMs, async () => {
    if (config.demoRecycleMs > 0) await recycleDemoBookings(deps.db, config.demoRecycleMs);
  });
  await app.listen({ port: config.port, host: config.host });
  if (cluster.isPrimary) {
    console.log(`listening on ${config.host}:${config.port}, strategy=${config.strategy}`);
  }

  const shutdown = async () => {
    await stopSweeper();
    await app.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
