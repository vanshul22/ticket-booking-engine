import { loadConfig } from '../src/config.ts';
import { resetDatabase } from '../src/seed.ts';

const seats = Number(process.argv[2] ?? 200);
if (!Number.isInteger(seats) || seats < 1) throw new Error('usage: npm run db:reset -- [seats]');

await resetDatabase(loadConfig().databaseUrl, seats);
console.log(`database reset: event 1 with ${seats} seats`);
