import { withTransaction, type Db } from '../db.ts';
import { freeSeats, setHoldStatus } from './seatSql.ts';

/**
 * Expires one batch of lapsed holds. SKIP LOCKED lets every app instance run this at
 * once: each takes different rows, and a hold being paid right now is left alone.
 */
export async function expireHolds(db: Db, batchSize = 100): Promise<number> {
  return withTransaction(db, async (tx) => {
    const { rows } = await tx.query<{ id: string }>(
      `SELECT id FROM holds
        WHERE status = 'active' AND expires_at <= now()
        ORDER BY expires_at
        LIMIT $1
        FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );
    if (rows.length === 0) return 0;
    const ids = rows.map((r) => r.id);
    await freeSeats(tx, ids);
    await setHoldStatus(tx, ids, 'expired');
    return ids.length;
  });
}

/** Polls until stopped. Waits for each run to finish, so runs never pile up. */
export function startSweeper(
  db: Db,
  intervalMs: number,
  extraTask: () => Promise<unknown> = async () => {},
): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> = Promise.resolve();

  const tick = () => {
    running = expireHolds(db)
      .then(extraTask)
      .catch((err: Error) => console.error('sweeper failed:', err.message))
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, intervalMs);
      });
  };
  timer = setTimeout(tick, intervalMs);

  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
