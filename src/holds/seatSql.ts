import type { Db, Tx } from '../db.ts';
import { AppError, seatUnavailable } from '../errors.ts';
import type { ClaimRequest, Hold, HoldStatus } from './types.ts';

/**
 * A seat can be taken if it is free, or if its hold has lapsed and the sweeper
 * has not caught up yet. Expiry is therefore correct even with the sweeper off.
 * Time always comes from the database, so app servers with skewed clocks agree.
 */
export const CLAIMABLE = `(status = 'available' OR (status = 'held' AND hold_expires_at <= now()))`;

export interface SeatRow {
  id: number;
  version: number;
  claimable: boolean;
}

export async function readSeats(
  q: Db | Tx,
  eventId: number,
  seatIds: number[],
  lockClause: '' | 'FOR UPDATE NOWAIT' = '',
): Promise<SeatRow[]> {
  const { rows } = await q.query<SeatRow>(
    `SELECT id, version, ${CLAIMABLE} AS claimable
       FROM seats
      WHERE event_id = $1 AND id = ANY($2::int[])
      ORDER BY id
      ${lockClause}`,
    [eventId, seatIds],
  );
  return rows;
}

export function assertAllClaimable(rows: SeatRow[], request: ClaimRequest): void {
  if (rows.length !== request.seatIds.length) {
    throw new AppError(404, 'unknown_seat', 'One or more seats do not exist for this event');
  }
  if (rows.some((seat) => !seat.claimable)) throw seatUnavailable();
}

export const HOLD_COLUMNS = `
  id, event_id AS "eventId", user_id AS "userId", seat_ids AS "seatIds", status,
  unit_price_cents AS "unitPriceCents", total_cents AS "totalCents",
  surge_multiplier::float8 AS "surgeMultiplier", payment_id AS "paymentId",
  expires_at AS "expiresAt",
  (extract(epoch FROM expires_at - now()) * 1000)::float8 AS "expiresInMs"`;

export async function insertHold(tx: Tx, request: ClaimRequest, ttlMs: number): Promise<Hold> {
  const { rows } = await tx.query<Hold>(
    `INSERT INTO holds (id, event_id, user_id, seat_ids, unit_price_cents, total_cents,
                        surge_multiplier, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now() + $8 * interval '1 millisecond')
     RETURNING ${HOLD_COLUMNS}`,
    [
      request.holdId,
      request.eventId,
      request.userId,
      request.seatIds,
      request.quote.unitPriceCents,
      request.quote.unitPriceCents * request.seatIds.length,
      request.quote.multiplier,
      ttlMs,
    ],
  );
  return rows[0]!;
}

/** SET clause that points a seat at a hold. `$1` must be the hold id. */
export const MARK_HELD = `
  status = 'held', hold_id = $1,
  hold_expires_at = (SELECT expires_at FROM holds WHERE id = $1),
  version = version + 1`;

/** SET clause that returns a seat to the pool. */
export const MARK_AVAILABLE = `
  status = 'available', hold_id = NULL, hold_expires_at = NULL, version = version + 1`;

/**
 * Locks the seats still pointing at these holds (in id order) and frees the held ones.
 * The caller must already hold row locks on the holds.
 */
export async function freeSeats(tx: Tx, holdIds: string[]): Promise<void> {
  const { rows } = await tx.query<{ id: number }>(
    `SELECT id FROM seats
      WHERE hold_id = ANY($1::uuid[]) AND status = 'held'
      ORDER BY id
      FOR UPDATE`,
    [holdIds],
  );
  if (rows.length === 0) return;
  await tx.query(`UPDATE seats SET ${MARK_AVAILABLE} WHERE id = ANY($1::int[])`, [
    rows.map((r) => r.id),
  ]);
}

export async function setHoldStatus(tx: Tx, holdIds: string[], status: HoldStatus): Promise<void> {
  await tx.query('UPDATE holds SET status = $2 WHERE id = ANY($1::uuid[])', [holdIds, status]);
}
