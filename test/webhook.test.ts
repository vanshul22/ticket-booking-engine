import assert from 'node:assert/strict';
import { test } from 'node:test';
import { paymentEvent } from '../scripts/paymentProvider.ts';
import { expireHolds } from '../src/holds/expiry.ts';
import { signPayload } from '../src/payments/signature.ts';
import { startApp } from './helpers.ts';

test('forged and replayed signatures are rejected', async (t) => {
  const ctx = await startApp(t);
  const event = paymentEvent(await ctx.mustHold('alice', [1]));
  const body = JSON.stringify(event);
  const anHourAgo = Math.floor(Date.now() / 1000) - 3600;

  assert.equal((await ctx.send(event, signPayload('wrong-secret', body))).status, 401);
  const stale = signPayload(ctx.config.webhookSecret, body, anHourAgo);
  assert.equal((await ctx.send(event, stale)).status, 401);
  assert.equal(await ctx.count('booked_seats'), 0);
});

test('ten concurrent deliveries of one event book the seats once', async (t) => {
  const ctx = await startApp(t);
  const event = paymentEvent(await ctx.mustHold('alice', [1, 2]));

  const results = await Promise.all(Array.from({ length: 10 }, () => ctx.send(event)));

  assert.ok(results.every((r) => r.status === 200 && r.outcome === 'booked'));
  assert.equal(results.filter((r) => !r.duplicate).length, 1);
  assert.equal(await ctx.count('booked_seats'), 2);
  assert.equal(await ctx.count('refunds'), 0);
});

test('a failed processing attempt leaves no trace, so the retry succeeds', async (t) => {
  const ctx = await startApp(t);
  const event = paymentEvent(await ctx.mustHold('alice', [1]));
  await ctx.db.query(`
    CREATE FUNCTION boom() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN RAISE EXCEPTION 'disk on fire'; END $$;
    CREATE TRIGGER boom BEFORE INSERT ON booked_seats FOR EACH ROW EXECUTE FUNCTION boom();`);

  assert.equal((await ctx.send(event)).status, 500);
  assert.equal(await ctx.count('payment_events'), 0, 'the dedupe row must roll back too');

  await ctx.db.query('DROP TRIGGER boom ON booked_seats');
  const retry = await ctx.send(event);
  assert.equal(retry.outcome, 'booked');
  assert.equal(retry.duplicate, false);
});

test('two events for one payment book once; a second charge is refunded', async (t) => {
  const ctx = await startApp(t);
  const event = paymentEvent(await ctx.mustHold('alice', [1]));
  await ctx.send(event);

  const samePayment = await ctx.send({ ...event, id: 'evt_other' });
  assert.equal(samePayment.outcome, 'already_booked');

  const secondCharge = await ctx.send({ ...event, id: 'evt_again', paymentId: 'pay_again' });
  assert.equal(secondCharge.outcome, 'refunded');
  assert.equal(await ctx.count(`refunds WHERE reason = 'duplicate_charge'`), 1);
});

test('a wrong amount is refunded and the hold stays payable', async (t) => {
  const ctx = await startApp(t);
  const hold = await ctx.mustHold('alice', [1]);

  const short = await ctx.send({ ...paymentEvent(hold), amountCents: hold.totalCents - 1 });
  assert.equal(short.outcome, 'refunded');
  assert.equal((await ctx.send(paymentEvent(hold))).outcome, 'booked');
});

test('failure events never undo or block a successful payment', async (t) => {
  const ctx = await startApp(t);
  const hold = await ctx.mustHold('alice', [1]);

  assert.equal((await ctx.send(paymentEvent(hold, 'payment.failed'))).outcome, 'payment_failed');
  assert.equal((await ctx.send(paymentEvent(hold))).outcome, 'booked');
  await ctx.send(paymentEvent(hold, 'payment.failed')); // arrives out of order
  assert.equal(await ctx.count('booked_seats'), 1);
});

test('naive: a sold seat that gets overwritten is still never sold twice', async (t) => {
  const stalled = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let calls = 0;
  const ctx = await startApp(
    t,
    { strategy: 'naive', naiveRaceMs: 0 },
    {
      // Only the first request pauses, after it has read the seat as free.
      beforeWrite: async () => {
        if (calls++ > 0) return;
        stalled.resolve();
        await resume.promise;
      },
    },
  );

  const slow = ctx.mustHold('slow', [1]);
  // `slow` rejects if the hold fails, which ends the test instead of hanging it.
  await Promise.race([stalled.promise, slow]);
  const fast = await ctx.mustHold('fast', [1]);
  assert.equal((await ctx.send(paymentEvent(fast))).outcome, 'booked');
  resume.resolve(); // now overwrites the booked seat

  const second = await ctx.send(paymentEvent(await slow));
  assert.equal(second.status, 200);
  assert.equal(second.outcome, 'refunded');
  assert.equal(await ctx.count('booked_seats WHERE hold_id = $1', [fast.id]), 1);
});

// A minute either side of expiry, so clock drift between host and database is harmless.
const secondsFromNow = (s: number) => new Date(Date.now() + s * 1_000).toISOString();

test('paid in time but delivered late: the seats are still booked', async (t) => {
  const ctx = await startApp(t);
  const hold = await ctx.mustHold('alice', [1, 2]);
  await ctx.lapse(hold.id);
  await expireHolds(ctx.db); // the sweeper has already freed the seats

  const result = await ctx.send({ ...paymentEvent(hold), createdAt: secondsFromNow(-60) });

  assert.equal(result.outcome, 'booked');
  assert.equal(await ctx.count(`seats WHERE status = 'booked' AND hold_id = $1`, [hold.id]), 2);
});

test('charged after expiry: refunded and the seats are freed', async (t) => {
  const ctx = await startApp(t);
  const hold = await ctx.mustHold('alice', [1]);
  await ctx.lapse(hold.id);

  const result = await ctx.send({ ...paymentEvent(hold), createdAt: secondsFromNow(60) });

  assert.equal(result.outcome, 'refunded');
  assert.equal(await ctx.count(`seats WHERE status <> 'available'`), 0);
});

test('a late payment never takes a seat from its new owner', async (t) => {
  const ctx = await startApp(t);
  const alices = await ctx.mustHold('alice', [1]);
  const late = paymentEvent(alices);
  await ctx.lapse(alices.id);
  const bobs = await ctx.mustHold('bob', [1]);

  assert.equal((await ctx.send(late)).outcome, 'refunded');
  // A redelivery under a new event id must not revisit the decision.
  assert.equal((await ctx.send({ ...late, id: 'evt_redelivery' })).outcome, 'refunded');

  assert.equal((await ctx.send(paymentEvent(bobs))).outcome, 'booked');
  assert.equal(await ctx.count('booked_seats WHERE hold_id = $1', [bobs.id]), 1);
  assert.equal(await ctx.count('refunds'), 1);
});
