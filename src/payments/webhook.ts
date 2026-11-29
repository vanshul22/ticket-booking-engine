import { withTransaction, type Db, type Tx } from '../db.ts';
import { decideLatePayment } from '../domain/latePayment.ts';
import { CLAIMABLE, freeSeats, HOLD_COLUMNS, setHoldStatus } from '../holds/seatSql.ts';
import type { Hold } from '../holds/types.ts';

export interface PaymentEvent {
  /** Unique per delivery attempt series: redeliveries reuse it. */
  id: string;
  type: 'payment.succeeded' | 'payment.failed';
  /** Unique per charge. Two different events can describe the same payment. */
  paymentId: string;
  holdId: string;
  amountCents: number;
  /** When the provider processed the charge (ISO 8601). */
  createdAt: string;
}

export type Outcome = 'booked' | 'already_booked' | 'refunded' | 'payment_failed' | 'ignored';

export interface WebhookResult {
  outcome: Outcome;
  duplicate: boolean;
}

/**
 * Exactly-once effect from at-least-once delivery. The dedupe row and the booking
 * commit together: if processing fails, both roll back and the retry starts clean.
 */
export async function processPaymentEvent(db: Db, event: PaymentEvent): Promise<WebhookResult> {
  return withTransaction(db, async (tx) => {
    // A concurrent duplicate blocks here on the primary key until the first one
    // commits (then it inserts nothing) or rolls back (then it takes over).
    const inserted = await tx.query(
      `INSERT INTO payment_events (provider_event_id, payment_id, hold_id, type, amount_cents)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (provider_event_id) DO NOTHING`,
      [event.id, event.paymentId, event.holdId, event.type, event.amountCents],
    );

    if (inserted.rowCount === 0) {
      const { rows } = await tx.query<{ outcome: Outcome }>(
        'SELECT outcome FROM payment_events WHERE provider_event_id = $1',
        [event.id],
      );
      return { outcome: rows[0]!.outcome, duplicate: true };
    }

    // A failed charge changes nothing: the user may retry until the TTL runs out.
    // This also means a late "failed" can never undo an earlier "succeeded".
    const outcome =
      event.type === 'payment.succeeded' ? await settle(tx, event) : ('payment_failed' as const);

    await tx.query('UPDATE payment_events SET outcome = $2 WHERE provider_event_id = $1', [
      event.id,
      outcome,
    ]);
    return { outcome, duplicate: false };
  });
}

interface LockedHold extends Hold {
  lapsed: boolean;
  msLate: number;
  paidBeforeExpiry: boolean;
}

async function settle(tx: Tx, event: PaymentEvent): Promise<Outcome> {
  // Lock order everywhere is hold first, then seats by id.
  const { rows } = await tx.query<LockedHold>(
    `SELECT ${HOLD_COLUMNS},
            expires_at <= now() AS lapsed,
            (extract(epoch FROM now() - expires_at) * 1000)::float8 AS "msLate",
            $2::timestamptz <= expires_at AS "paidBeforeExpiry"
       FROM holds WHERE id = $1
        FOR UPDATE`,
    [event.holdId, event.createdAt],
  );
  const hold = rows[0];

  // This payment may already have been handled through a different event.
  const refunded = await tx.query('SELECT 1 FROM refunds WHERE payment_id = $1', [
    event.paymentId,
  ]);
  if (refunded.rowCount) return 'refunded';
  const used = await tx.query<{ id: string }>('SELECT id FROM holds WHERE payment_id = $1', [
    event.paymentId,
  ]);
  if (used.rows[0]) return used.rows[0].id === event.holdId ? 'already_booked' : 'ignored';

  if (!hold) return refund(tx, event, 'unknown_hold');
  if (hold.status === 'confirmed') return refund(tx, event, 'duplicate_charge');
  if (event.amountCents !== hold.totalCents) return refund(tx, event, 'amount_mismatch');

  const seats = await tx.query<{ ours: boolean; claimable: boolean }>(
    `SELECT (status = 'held' AND hold_id = $2) AS ours, ${CLAIMABLE} AS claimable
       FROM seats WHERE id = ANY($1::int[])
      ORDER BY id
        FOR UPDATE`,
    [hold.seatIds, hold.id],
  );

  // Asked after the seat locks are held: everyone who sells a seat locks it first.
  const sold = await tx.query('SELECT 1 FROM booked_seats WHERE seat_id = ANY($1::int[])', [
    hold.seatIds,
  ]);
  const unsold = sold.rowCount === 0;

  if (hold.status === 'active' && !hold.lapsed) {
    // Safe strategies never fail this check. The naive one does.
    if (unsold && seats.rows.every((s) => s.ours)) return book(tx, hold, event);
    await abandon(tx, hold, 'released');
    return refund(tx, event, 'seat_lost');
  }

  const seatsStillFree = unsold && seats.rows.every((s) => s.ours || s.claimable);
  const decision = decideLatePayment({
    holdStatus: hold.status,
    msLate: hold.msLate,
    paidBeforeExpiry: hold.paidBeforeExpiry,
    seatsStillFree,
  });
  if (decision === 'honor' && seatsStillFree) return book(tx, hold, event);

  if (hold.status === 'active') await abandon(tx, hold, 'expired');
  return refund(tx, event, 'late_payment');
}

async function abandon(tx: Tx, hold: Hold, status: 'expired' | 'released'): Promise<void> {
  await freeSeats(tx, [hold.id]);
  await setHoldStatus(tx, [hold.id], status);
}

/** The caller holds row locks on the seats. */
async function book(tx: Tx, hold: Hold, event: PaymentEvent): Promise<Outcome> {
  await tx.query(
    'INSERT INTO booked_seats (seat_id, hold_id) SELECT unnest($1::int[]), $2::uuid',
    [hold.seatIds, hold.id],
  );
  await tx.query(
    `UPDATE seats
        SET status = 'booked', hold_id = $2, hold_expires_at = NULL, version = version + 1
      WHERE id = ANY($1::int[])`,
    [hold.seatIds, hold.id],
  );
  await tx.query(`UPDATE holds SET status = 'confirmed', payment_id = $2 WHERE id = $1`, [
    hold.id,
    event.paymentId,
  ]);
  await publish(tx, { type: 'booking.confirmed', holdId: hold.id, seatIds: hold.seatIds });
  return 'booked';
}

/** Records that money must be returned. A separate worker would call the provider. */
async function refund(tx: Tx, event: PaymentEvent, reason: string): Promise<Outcome> {
  await tx.query(
    `INSERT INTO refunds (payment_id, hold_id, amount_cents, reason)
     VALUES ($1, $2, $3, $4) ON CONFLICT (payment_id) DO NOTHING`,
    [event.paymentId, event.holdId, event.amountCents, reason],
  );
  await publish(tx, { type: 'refund.requested', paymentId: event.paymentId, reason });
  return 'refunded';
}

/**
 * Writes the message straight into the WAL as part of this transaction: an outbox
 * with no outbox table. Consumers see it only if the transaction commits.
 * See `npm run wal:tail`.
 */
async function publish(tx: Tx, message: Record<string, unknown>): Promise<void> {
  await tx.query(`SELECT pg_logical_emit_message(true, 'booking', $1::text)`, [
    JSON.stringify(message),
  ]);
}
