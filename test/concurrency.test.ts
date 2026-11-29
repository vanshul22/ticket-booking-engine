import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Hold } from '../src/holds/types.ts';
import { startApp, TEST_SEATS } from './helpers.ts';

// Widens the gap between "is it free?" and "take it" so races actually happen.
const slowWrite = { beforeWrite: () => sleep(20) };

for (const strategy of ['pessimistic', 'optimistic', 'redlock'] as const) {
  test(`${strategy}: 50 buyers, one seat, exactly one winner`, async (t) => {
    const ctx = await startApp(t, { strategy }, slowWrite);

    const responses = await Promise.all(
      Array.from({ length: 50 }, (_, i) => ctx.requestHold(`user-${i}`, [1])),
    );

    const statuses = responses.map((r) => r.statusCode);
    assert.equal(statuses.filter((s) => s === 201).length, 1);
    assert.equal(statuses.filter((s) => s === 409).length, 49);
    assert.equal(await ctx.count('holds'), 1);
  });

  test(`${strategy}: overlapping multi-seat requests are all-or-nothing`, async (t) => {
    const ctx = await startApp(t, { strategy }, slowWrite);

    const responses = await Promise.all(
      Array.from({ length: 60 }, (_, i) => {
        const first = 1 + (i % (TEST_SEATS - 2));
        // Reversed order on purpose: the service must sort to avoid deadlocks.
        return ctx.requestHold(`user-${i}`, [first + 2, first + 1, first]);
      }),
    );

    assert.deepEqual(
      responses.filter((r) => ![201, 409].includes(r.statusCode)).map((r) => r.body),
      [],
    );
    const won = responses.filter((r) => r.statusCode === 201).map((r) => r.json<Hold>());
    const seats = won.flatMap((hold) => hold.seatIds);
    assert.ok(won.length > 0);
    assert.equal(new Set(seats).size, seats.length, 'a seat was promised twice');
    assert.equal(await ctx.count(`seats WHERE status = 'held'`), seats.length);
    assert.equal(await ctx.count('holds'), won.length, 'a losing request left a hold behind');
  });
}

test('naive (control): the same seat is promised to several buyers', async (t) => {
  const ctx = await startApp(t, { strategy: 'naive', naiveRaceMs: 100 });

  const responses = await Promise.all(
    Array.from({ length: 20 }, (_, i) => ctx.requestHold(`user-${i}`, [1])),
  );

  const winners = responses.filter((r) => r.statusCode === 201).length;
  assert.ok(winners > 1, `expected a double booking, got ${winners} winner(s)`);
});

test('rate limiter rejects a user who hammers the endpoint', async (t) => {
  const ctx = await startApp(t, { rateLimitBurst: 3, rateLimitPerSecond: 0.1 });

  const statuses = [];
  for (let seat = 1; seat <= 5; seat++) {
    statuses.push((await ctx.requestHold('bot', [seat])).statusCode);
  }

  assert.deepEqual(statuses, [201, 201, 201, 429, 429]);
});

test('load shedding returns 503 when the database queue limit is reached', async (t) => {
  const ctx = await startApp(t, { maxDbQueue: 0 });

  assert.equal((await ctx.requestHold('user', [1])).statusCode, 503);
});
