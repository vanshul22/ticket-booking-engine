import { withTransaction } from '../../db.ts';
import { seatUnavailable } from '../../errors.ts';
import { assertAllClaimable, insertHold, MARK_HELD, readSeats } from '../seatSql.ts';
import type { ClaimStrategy } from '../types.ts';

/**
 * Version check: read without locking, then write only if nothing changed since.
 * No lock is held while we think. The UPDATE itself still takes a row lock until commit.
 */
export const claimOptimistic: ClaimStrategy = async ({ db, config, hooks }, request) => {
  const seats = await readSeats(db, request.eventId, request.seatIds);
  assertAllClaimable(seats, request);
  await hooks.beforeWrite?.();

  return withTransaction(db, async (tx) => {
    const hold = await insertHold(tx, request, config.holdTtlMs);
    // One row at a time, in id order: a single multi-row UPDATE does not promise
    // a lock order, so overlapping requests could deadlock.
    for (const seat of seats) {
      const result = await tx.query(
        `UPDATE seats SET ${MARK_HELD} WHERE id = $2 AND version = $3`,
        [hold.id, seat.id, seat.version],
      );
      if (result.rowCount !== 1) throw seatUnavailable(); // rolls back every seat
    }
    return hold;
  });
};
