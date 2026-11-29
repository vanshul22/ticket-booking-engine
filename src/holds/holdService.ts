import { randomUUID } from 'node:crypto';
import type { StrategyName } from '../config.ts';
import { withTransaction, type Db } from '../db.ts';
import {
  AppError,
  PG_DEADLOCK_DETECTED,
  PG_LOCK_NOT_AVAILABLE,
  pgCode,
  seatUnavailable,
} from '../errors.ts';
import { recordAttempt } from '../pricing/demand.ts';
import type { Pricing } from '../pricing/pricing.ts';
import type { Redis } from '../redis.ts';
import { freeSeats, HOLD_COLUMNS, setHoldStatus } from './seatSql.ts';
import { claimNaive } from './strategies/naive.ts';
import { claimOptimistic } from './strategies/optimistic.ts';
import { claimPessimistic } from './strategies/pessimistic.ts';
import { claimWithRedlock } from './strategies/redlock.ts';
import type { ClaimDeps, ClaimStrategy, Hold } from './types.ts';

export const MAX_SEATS_PER_HOLD = 6;

const strategies: Record<StrategyName, ClaimStrategy> = {
  naive: claimNaive,
  pessimistic: claimPessimistic,
  optimistic: claimOptimistic,
  redlock: claimWithRedlock,
};

export interface CreateHoldInput {
  eventId: number;
  userId: string;
  seatIds: number[];
}

export async function createHold(
  deps: ClaimDeps & { redis: Redis; pricing: Pricing },
  input: CreateHoldInput,
): Promise<Hold> {
  const seatIds = [...new Set(input.seatIds)].sort((a, b) => a - b);
  if (seatIds.length === 0 || seatIds.length > MAX_SEATS_PER_HOLD) {
    throw new AppError(400, 'bad_seat_count', `Pick 1 to ${MAX_SEATS_PER_HOLD} seats`);
  }

  await recordAttempt(deps.redis, input.eventId);
  const quote = await deps.pricing.quote(input.eventId);

  try {
    return await strategies[deps.config.strategy](deps, {
      holdId: randomUUID(),
      eventId: input.eventId,
      userId: input.userId,
      seatIds,
      quote,
    });
  } catch (err) {
    const code = pgCode(err);
    if (code === PG_LOCK_NOT_AVAILABLE || code === PG_DEADLOCK_DETECTED) {
      throw seatUnavailable('Another buyer is claiming one of these seats');
    }
    throw err;
  }
}

export async function getHold(db: Db, holdId: string): Promise<Hold> {
  const { rows } = await db.query<Hold>(`SELECT ${HOLD_COLUMNS} FROM holds WHERE id = $1`, [
    holdId,
  ]);
  if (!rows[0]) throw new AppError(404, 'unknown_hold', 'Hold not found');
  return rows[0];
}

/** The user gives up their seats before the TTL runs out. Safe to repeat. */
export async function releaseHold(db: Db, holdId: string, userId: string): Promise<void> {
  await withTransaction(db, async (tx) => {
    const { rows } = await tx.query<{ status: string }>(
      'SELECT status FROM holds WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [holdId, userId],
    );
    const hold = rows[0];
    if (!hold) throw new AppError(404, 'unknown_hold', 'Hold not found');
    if (hold.status === 'confirmed') {
      throw new AppError(409, 'already_confirmed', 'A paid booking cannot be released');
    }
    if (hold.status !== 'active') return;
    await freeSeats(tx, [holdId]);
    await setHoldStatus(tx, [holdId], 'released');
  });
}
