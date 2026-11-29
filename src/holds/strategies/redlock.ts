import { withTransaction } from '../../db.ts';
import { seatUnavailable } from '../../errors.ts';
import { assertAllClaimable, CLAIMABLE, insertHold, MARK_HELD, readSeats } from '../seatSql.ts';
import type { ClaimStrategy } from '../types.ts';

export const seatLockKey = (seatId: number) => `lock:seat:${seatId}`;

/**
 * Distributed mutex around read-check-write. Contested requests are rejected in Redis
 * and never reach Postgres - the point of this strategy under a traffic spike.
 *
 * A lock with a TTL cannot guarantee exclusivity (a GC pause can outlive it), so by
 * default the UPDATE re-checks availability. The database acts as the fencing check.
 */
export const claimWithRedlock: ClaimStrategy = async (deps, request) => {
  const { db, redlock, config, hooks } = deps;

  const lock = await redlock.acquire(request.seatIds.map(seatLockKey), config.lockTtlMs);
  if (!lock) throw seatUnavailable('Another buyer is claiming one of these seats');

  try {
    const seats = await readSeats(db, request.eventId, request.seatIds);
    assertAllClaimable(seats, request);

    // Cheap early exit. It narrows the window but cannot close it - only the guard can.
    if (config.redlockDbGuard && lock.remainingMs() <= 0) throw seatUnavailable('Lock expired');
    await hooks.beforeWrite?.(); // a pause here is invisible to the check above

    return await withTransaction(db, async (tx) => {
      const hold = await insertHold(tx, request, config.holdTtlMs);
      const guard = config.redlockDbGuard ? `AND ${CLAIMABLE}` : '';
      for (const seatId of request.seatIds) {
        const result = await tx.query(
          `UPDATE seats SET ${MARK_HELD} WHERE id = $2 ${guard}`,
          [hold.id, seatId],
        );
        if (result.rowCount !== 1) throw seatUnavailable();
      }
      return hold;
    });
  } finally {
    await lock.release();
  }
};
