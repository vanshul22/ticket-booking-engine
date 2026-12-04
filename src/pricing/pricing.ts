import type { Db } from '../db.ts';
import { computeSurgeMultiplier, MAX_MULTIPLIER, MIN_MULTIPLIER } from '../domain/surge.ts';
import { AppError } from '../errors.ts';
import { CLAIMABLE } from '../holds/seatSql.ts';
import type { Redis } from '../redis.ts';
import { recentAttempts } from './demand.ts';

export interface Quote {
  eventName: string;
  basePriceCents: number;
  multiplier: number;
  unitPriceCents: number;
  occupancy: number;
  recentAttempts: number;
}

interface Inventory {
  eventName: string;
  basePriceCents: number;
  total: number;
  available: number;
}

const CACHE_MS = 1_000;

export function safeMultiplier(raw: number): number {
  if (!Number.isFinite(raw)) return MIN_MULTIPLIER;
  const clamped = Math.min(MAX_MULTIPLIER, Math.max(MIN_MULTIPLIER, raw));
  return Math.round(clamped * 100) / 100;
}

export function createPricing(db: Db, redis: Redis) {
  // Counting seats on every request would hammer the database during a spike.
  // A price signal that is one second stale is fine; inventory checks never use this.
  const cache = new Map<number, { at: number; value: Promise<Inventory> }>();

  async function loadInventory(eventId: number): Promise<Inventory> {
    const { rows } = await db.query<Inventory>(
      `SELECT e.name AS "eventName", e.base_price_cents AS "basePriceCents",
              count(s.id)::int AS total,
              count(s.id) FILTER (WHERE ${CLAIMABLE})::int AS available
         FROM events e LEFT JOIN seats s ON s.event_id = e.id
        WHERE e.id = $1
        GROUP BY e.id`,
      [eventId],
    );
    if (!rows[0]) throw new AppError(404, 'unknown_event', 'Event not found');
    return rows[0];
  }

  function inventory(eventId: number): Promise<Inventory> {
    const hit = cache.get(eventId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
    // Caching the promise (not the result) stops a stampede of identical queries.
    const value = loadInventory(eventId);
    cache.set(eventId, { at: Date.now(), value });
    value.catch(() => cache.delete(eventId));
    return value;
  }

  return {
    /** Forget cached seat counts, so the next quote reflects a bulk change at once. */
    invalidate(): void {
      cache.clear();
    },

    async quote(eventId: number): Promise<Quote> {
      const [stock, attempts] = await Promise.all([
        inventory(eventId),
        recentAttempts(redis, eventId),
      ]);
      const occupancy = stock.total === 0 ? 0 : 1 - stock.available / stock.total;
      const multiplier = safeMultiplier(
        computeSurgeMultiplier({
          occupancy,
          recentAttempts: attempts,
          availableSeats: stock.available,
        }),
      );
      return {
        eventName: stock.eventName,
        basePriceCents: stock.basePriceCents,
        multiplier,
        unitPriceCents: Math.round(stock.basePriceCents * multiplier),
        occupancy,
        recentAttempts: attempts,
      };
    },
  };
}

export type Pricing = ReturnType<typeof createPricing>;
