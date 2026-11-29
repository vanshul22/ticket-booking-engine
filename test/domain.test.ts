// Business policy tests. No database needed:
//   node --import tsx --test test/domain.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decideLatePayment,
  WEBHOOK_GRACE_MS,
  type LatePaymentContext,
} from '../src/domain/latePayment.ts';
import { computeSurgeMultiplier, type SurgeSignals } from '../src/domain/surge.ts';
import { safeMultiplier } from '../src/pricing/pricing.ts';

const price = (signals: SurgeSignals) => safeMultiplier(computeSurgeMultiplier(signals));

/** Price for a 200-seat venue. */
const at = (sold: number, recentAttempts = 0) =>
  price({ occupancy: sold / 200, recentAttempts, availableSeats: 200 - sold });

test('the multiplier is always clamped to a sane range', () => {
  assert.equal(safeMultiplier(Number.NaN), 1);
  assert.equal(safeMultiplier(0.2), 1);
  assert.equal(safeMultiplier(99), 3);
  assert.equal(safeMultiplier(1.23456), 1.23);
});

test('surge: price steps up with occupancy', () => {
  assert.deepEqual(
    [0, 99, 100, 149, 150, 179, 180, 200].map((sold) => at(sold)),
    [1, 1, 1.25, 1.25, 1.5, 1.5, 2, 2],
  );
});

test('surge: a fuller venue never gets cheaper', () => {
  for (const recentAttempts of [0, 100, 10_000]) {
    let previous = 1;
    for (let sold = 0; sold <= 200; sold++) {
      const next = at(sold, recentAttempts);
      assert.ok(next >= previous, `price fell at ${sold}/200 seats (${previous} -> ${next})`);
      previous = next;
    }
  }
});

test('surge: a rush adds a premium only once the venue is half full', () => {
  assert.equal(at(10, 1_000_000), 1, 'bots must not move the price of an empty venue');
  assert.equal(at(100, 499), 1.25);
  assert.equal(at(100, 500), 1.5);
  assert.equal(at(200, 1_000_000), 2.25, 'sold out stays finite');
});

const inTime: LatePaymentContext = {
  holdStatus: 'expired',
  msLate: 5_000,
  paidBeforeExpiry: true,
  seatsStillFree: true,
};
const decide = (change: Partial<LatePaymentContext> = {}) =>
  decideLatePayment({ ...inTime, ...change });

test('late payment: paid in time with a delayed webhook is honoured', () => {
  assert.equal(decide(), 'honor');
  assert.equal(decide({ holdStatus: 'active' }), 'honor'); // sweeper has not run yet
  assert.equal(decide({ msLate: WEBHOOK_GRACE_MS }), 'honor');
});

test('late payment: everything else is refunded', () => {
  assert.equal(decide({ seatsStillFree: false }), 'refund');
  assert.equal(decide({ holdStatus: 'released' }), 'refund');
  assert.equal(decide({ paidBeforeExpiry: false }), 'refund');
  assert.equal(decide({ msLate: WEBHOOK_GRACE_MS + 1 }), 'refund');
});
