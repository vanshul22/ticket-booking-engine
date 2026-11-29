import { setTimeout as sleep } from 'node:timers/promises';
import { withTransaction } from '../../db.ts';
import { assertAllClaimable, insertHold, MARK_HELD, readSeats } from '../seatSql.ts';
import type { ClaimStrategy } from '../types.ts';

/**
 * BROKEN ON PURPOSE - the control group.
 * Read, decide, then write, with nothing stopping another request in between.
 * Wrapping the write in a transaction does not help: the decision was made outside it.
 */
export const claimNaive: ClaimStrategy = async ({ db, config, hooks }, request) => {
  const seats = await readSeats(db, request.eventId, request.seatIds);
  assertAllClaimable(seats, request);

  await sleep(config.naiveRaceMs); // stands in for real work: pricing, fraud checks...
  await hooks.beforeWrite?.();

  return withTransaction(db, async (tx) => {
    const hold = await insertHold(tx, request, config.holdTtlMs);
    await tx.query(`UPDATE seats SET ${MARK_HELD} WHERE id = ANY($2::int[])`, [
      hold.id,
      request.seatIds,
    ]);
    return hold;
  });
};
