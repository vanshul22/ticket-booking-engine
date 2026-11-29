// Change data capture straight from the write-ahead log.
// Usage: npm run wal:tail            booking messages only
//        npm run wal:tail -- --all   every decoded row change too
//        npm run wal:tail -- --drop  remove the replication slot and exit
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { loadConfig } from '../src/config.ts';

const SLOT = 'booking_cdc';
const { values } = parseArgs({
  options: {
    all: { type: 'boolean', default: false },
    drop: { type: 'boolean', default: false },
  },
});

const db = new pg.Client({ connectionString: loadConfig().databaseUrl });
await db.connect();

const exists =
  (await db.query('SELECT 1 FROM pg_replication_slots WHERE slot_name = $1', [SLOT])).rowCount! >
  0;

if (values.drop) {
  if (exists) await db.query('SELECT pg_drop_replication_slot($1)', [SLOT]);
  console.log(exists ? `dropped slot ${SLOT}` : `no slot named ${SLOT}`);
  await db.end();
  process.exit(0);
}

// The slot is a durable bookmark: Postgres keeps WAL until this consumer confirms it.
if (!exists) {
  await db.query(`SELECT pg_create_logical_replication_slot($1, 'test_decoding')`, [SLOT]);
  console.log(`created slot ${SLOT}; changes from this moment on are captured`);
}
console.log('tailing the WAL, Ctrl+C to stop (the slot survives; --drop removes it)\n');

let running = true;
process.once('SIGINT', () => (running = false));

while (running) {
  // Peek, handle, then advance: a crash in between replays the batch (at-least-once).
  const { rows } = await db.query<{ lsn: string; xid: string; data: string }>(
    `SELECT lsn, xid, data
       FROM pg_logical_slot_peek_changes($1, NULL, 200, 'skip-empty-xacts', '1')`,
    [SLOT],
  );
  for (const { lsn, xid, data } of rows) {
    const isBooking = data.startsWith('message:') && data.includes('prefix: booking');
    if (values.all) console.log(`${lsn}  xid=${xid}  ${data}`);
    else if (isBooking) {
      console.log(`${lsn}  xid=${xid}  ${data.slice(data.indexOf('content:') + 8)}`);
    }
  }
  const last = rows.at(-1);
  if (last) await db.query('SELECT pg_replication_slot_advance($1, $2::pg_lsn)', [SLOT, last.lsn]);
  else await sleep(500);
}

await db.end();
