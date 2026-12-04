import { withTransaction, type Db } from '../db.ts';
import { MARK_AVAILABLE } from '../holds/seatSql.ts';

/**
 * Puts the whole hall back on sale: every booking is removed and every active hold is
 * released. For the demo's reset button, used between presentations.
 */
export async function resetHall(db: Db): Promise<number> {
  return withTransaction(db, async (tx) => {
    // Hold rows first, then seats in id order: the lock order used everywhere else.
    await tx.query(`SELECT id FROM holds WHERE status = 'active' ORDER BY id FOR UPDATE`);
    const { rows } = await tx.query<{ id: number }>(
      `SELECT id FROM seats WHERE status <> 'available' ORDER BY id FOR UPDATE`,
    );
    const ids = rows.map((row) => row.id);
    if (ids.length > 0) {
      await tx.query('DELETE FROM booked_seats WHERE seat_id = ANY($1::int[])', [ids]);
      await tx.query(`UPDATE seats SET ${MARK_AVAILABLE} WHERE id = ANY($1::int[])`, [ids]);
    }
    await tx.query(`UPDATE holds SET status = 'released' WHERE status = 'active'`);
    return ids.length;
  });
}

/**
 * Keeps a public demo usable: old bookings go back on sale and day-old history is
 * removed so a free database does not fill up. Only runs when DEMO_RECYCLE_MS is set.
 * Returns the number of seats released.
 */
export async function recycleDemoBookings(db: Db, olderThanMs: number): Promise<number> {
  return withTransaction(db, async (tx) => {
    const old = `booked_at <= now() - $1 * interval '1 millisecond'`;
    // Same lock order as every other writer: seats in ascending id order.
    const { rows } = await tx.query<{ id: number }>(
      `SELECT id FROM seats
        WHERE id IN (SELECT seat_id FROM booked_seats WHERE ${old})
        ORDER BY id
          FOR UPDATE`,
      [olderThanMs],
    );
    const ids = rows.map((row) => row.id);
    if (ids.length > 0) {
      await tx.query('DELETE FROM booked_seats WHERE seat_id = ANY($1::int[])', [ids]);
      await tx.query(`UPDATE seats SET ${MARK_AVAILABLE} WHERE id = ANY($1::int[])`, [ids]);
    }

    const stale = `now() - interval '1 day'`;
    await tx.query(`DELETE FROM payment_events WHERE received_at < ${stale}`);
    await tx.query(`DELETE FROM refunds WHERE created_at < ${stale}`);
    await tx.query(
      `DELETE FROM holds h
        WHERE h.status <> 'active' AND h.created_at < ${stale}
          AND NOT EXISTS (SELECT 1 FROM booked_seats b WHERE b.hold_id = h.id)`,
    );
    return ids.length;
  });
}
