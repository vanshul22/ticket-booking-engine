export const MIN_MULTIPLIER = 1;
export const MAX_MULTIPLIER = 3;

export interface SurgeSignals {
  /** Share of seats that are held or booked, from 0 (empty) to 1 (sold out). */
  occupancy: number;
  /** Hold attempts for this event in roughly the last 60 seconds, including rejected ones. */
  recentAttempts: number;
  /** Seats that can still be claimed right now. */
  availableSeats: number;
}

/** Occupancy price tiers, highest first. */
const TIERS = [
  { from: 0.9, multiplier: 2 },
  { from: 0.75, multiplier: 1.5 },
  { from: 0.5, multiplier: 1.25 },
];
/** Demand only counts once this share of the venue is taken. */
const RUSH_MIN_OCCUPANCY = 0.5;
/** Hold attempts per remaining seat, per minute, that count as a rush. */
const RUSH_ATTEMPTS_PER_SEAT = 5;
const RUSH_PREMIUM = 0.25;

/**
 * Turns live demand into a price multiplier. The base price is multiplied by the result,
 * and the price is frozen on the hold at the moment it is created.
 * The caller clamps the result to [MIN_MULTIPLIER, MAX_MULTIPLIER] and rounds to 2 places.
 *
 * Policy:
 *  - Steps set by occupancy, so a price is easy to explain to a buyer.
 *  - A small, fixed rush premium when many people chase few remaining seats.
 *  - Attempts are cheap to fake, so they never move the price of a half-empty venue
 *    and can never add more than the premium.
 *  - A fuller venue never gets cheaper. The highest possible result is 2.25.
 */
export function computeSurgeMultiplier(signals: SurgeSignals): number {
  const { occupancy, recentAttempts, availableSeats } = signals;
  const tier = TIERS.find((t) => occupancy >= t.from)?.multiplier ?? MIN_MULTIPLIER;
  const attemptsPerSeat = recentAttempts / Math.max(availableSeats, 1);
  const rushing = occupancy >= RUSH_MIN_OCCUPANCY && attemptsPerSeat >= RUSH_ATTEMPTS_PER_SEAT;
  return rushing ? tier + RUSH_PREMIUM : tier;
}
