import { withTransaction } from '../../db.ts';
import { assertAllClaimable, insertHold, MARK_HELD, readSeats } from '../seatSql.ts';
import type { ClaimStrategy } from '../types.ts';

/**
 * SELECT ... FOR UPDATE: lock the rows first, then decide.
 * NOWAIT makes a contested seat fail immediately instead of queueing, so a stampede
 * on one seat cannot tie up every connection in the pool.
 */
export const claimPessimistic: ClaimStrategy = ({ db, config, hooks }, request) =>
  withTransaction(db, async (tx) => {
    const seats = await readSeats(tx, request.eventId, request.seatIds, 'FOR UPDATE NOWAIT');
    assertAllClaimable(seats, request);
    await hooks.beforeWrite?.();

    const hold = await insertHold(tx, request, config.holdTtlMs);
    await tx.query(`UPDATE seats SET ${MARK_HELD} WHERE id = ANY($2::int[])`, [
      hold.id,
      request.seatIds,
    ]);
    return hold;
  });
