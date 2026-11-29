import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import type { Redlock } from '../locks/redlock.ts';
import type { Quote } from '../pricing/pricing.ts';

export type HoldStatus = 'active' | 'confirmed' | 'expired' | 'released';

export interface Hold {
  id: string;
  eventId: number;
  userId: string;
  seatIds: number[];
  status: HoldStatus;
  unitPriceCents: number;
  totalCents: number;
  surgeMultiplier: number;
  paymentId: string | null;
  expiresAt: Date;
  /** Time left by the database clock, so a browser with a wrong clock counts correctly. */
  expiresInMs: number;
}

export interface ClaimRequest {
  holdId: string;
  eventId: number;
  userId: string;
  /** Unique and sorted ascending - the global lock order that prevents deadlocks. */
  seatIds: number[];
  quote: Quote;
}

export interface ClaimDeps {
  db: Db;
  redlock: Redlock;
  config: Config;
  hooks: {
    /** Test seam: runs after availability was checked and before anything is written. */
    beforeWrite?: () => Promise<void>;
  };
}

/** Atomically turns available seats into a hold, or throws a 409. */
export type ClaimStrategy = (deps: ClaimDeps, request: ClaimRequest) => Promise<Hold>;
