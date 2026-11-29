import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { expireHolds } from '../src/holds/expiry.ts';
import { getHold } from '../src/holds/holdService.ts';
import { startApp } from './helpers.ts';

test('a hold lapses by itself and can be claimed before the sweeper runs', async (t) => {
  // The one test that waits for a real TTL. Generous, so a slow machine cannot
  // let the hold lapse before the first check.
  const holdTtlMs = 5_000;
  const ctx = await startApp(t, { holdTtlMs });
  await ctx.mustHold('alice', [1]);
  assert.equal((await ctx.requestHold('bob', [1])).statusCode, 409);

  await sleep(holdTtlMs + 200);

  assert.equal((await ctx.requestHold('bob', [1])).statusCode, 201);
});

test('the sweeper frees seats and marks the hold expired', async (t) => {
  const ctx = await startApp(t);
  const hold = await ctx.mustHold('alice', [1, 2]);
  await ctx.lapse(hold.id);

  assert.equal(await expireHolds(ctx.db), 1);

  assert.equal((await getHold(ctx.db, hold.id)).status, 'expired');
  assert.equal(await ctx.count(`seats WHERE status <> 'available'`), 0);
});

test('sweeping a stale hold leaves the new owner of the seat alone', async (t) => {
  const ctx = await startApp(t);
  const alices = await ctx.mustHold('alice', [1]);
  await ctx.lapse(alices.id);
  const bobs = await ctx.mustHold('bob', [1]);

  await expireHolds(ctx.db);

  assert.equal(await ctx.count(`seats WHERE hold_id = $1 AND status = 'held'`, [bobs.id]), 1);
});

test('concurrent sweepers expire each hold exactly once', async (t) => {
  const ctx = await startApp(t);
  for (let seat = 1; seat <= 10; seat++) {
    await ctx.lapse((await ctx.mustHold(`user-${seat}`, [seat])).id);
  }

  const counts = await Promise.all([expireHolds(ctx.db), expireHolds(ctx.db)]);

  assert.equal(counts[0] + counts[1], 10);
});

test('only the owner can release a hold, and releasing twice is harmless', async (t) => {
  const ctx = await startApp(t);
  const hold = await ctx.mustHold('alice', [1]);
  const release = (userId: string) =>
    ctx.app.inject({ method: 'DELETE', url: `/holds/${hold.id}?userId=${userId}` });

  assert.equal((await release('mallory')).statusCode, 404);
  assert.equal((await release('alice')).statusCode, 204);
  assert.equal((await release('alice')).statusCode, 204);
  assert.equal((await ctx.requestHold('bob', [1])).statusCode, 201);
});
