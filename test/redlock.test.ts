import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Redlock } from '../src/locks/redlock.ts';
import { connectRedis } from '../src/redis.ts';
import { REDIS_URLS, startApp } from './helpers.ts';

const UNREACHABLE = 'redis://127.0.0.1:1';

async function redlockOn(t: TestContext, urls: string[]) {
  const nodes = await connectRedis(urls);
  t.after(() => nodes.forEach((node) => node.disconnect()));
  await Promise.allSettled(nodes.map((node) => node.flushdb()));
  return new Redlock(nodes);
}

test('a lock is exclusive until released', async (t) => {
  const redlock = await redlockOn(t, REDIS_URLS);

  const first = await redlock.acquire(['a'], 5_000);
  assert.ok(first);
  assert.equal(await redlock.acquire(['a'], 5_000), null);

  await first.release();
  assert.ok(await redlock.acquire(['a'], 5_000));
});

test('multi-key acquisition is all-or-nothing', async (t) => {
  const redlock = await redlockOn(t, REDIS_URLS);
  await redlock.acquire(['b'], 5_000);

  assert.equal(await redlock.acquire(['a', 'b'], 5_000), null);
  assert.ok(await redlock.acquire(['a'], 5_000), 'key "a" must not be left locked');
});

test('one dead node out of three still leaves a quorum', async (t) => {
  const redlock = await redlockOn(t, [REDIS_URLS[0]!, REDIS_URLS[1]!, UNREACHABLE]);

  assert.ok(await redlock.acquire(['a'], 5_000));
});

test('two dead nodes out of three means no lock', async (t) => {
  const redlock = await redlockOn(t, [REDIS_URLS[0]!, UNREACHABLE, UNREACHABLE]);

  assert.equal(await redlock.acquire(['a'], 5_000), null);
});

// The classic failure: a process stalls for longer than its lock's TTL.
async function stalledHolder(t: TestContext, redlockDbGuard: boolean) {
  const lockTtlMs = 4_000; // long enough to reach the pause even on a slow machine
  const stalled = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let calls = 0;
  const ctx = await startApp(
    t,
    { strategy: 'redlock', lockTtlMs, redlockDbGuard },
    {
      // Only the first request stalls, as if hit by a long GC pause.
      beforeWrite: async () => {
        if (calls++ > 0) return;
        stalled.resolve();
        await resume.promise;
      },
    },
  );

  const slow = ctx.requestHold('slow', [1]).then((r) => r.statusCode);
  // If the request ends before reaching the pause, fail instead of hanging.
  await Promise.race([
    stalled.promise,
    slow.then((status) => assert.fail(`request ended before stalling: ${status}`)),
  ]);
  await sleep(lockTtlMs + 200); // the stalled request's lock has now expired
  const fast = (await ctx.requestHold('fast', [1])).statusCode;
  resume.resolve();
  return { slow: await slow, fast };
}

test('without a database guard, an expired lock double-books', async (t) => {
  assert.deepEqual(await stalledHolder(t, false), { slow: 201, fast: 201 });
});

test('with the database guard, the stalled request is rejected', async (t) => {
  assert.deepEqual(await stalledHolder(t, true), { slow: 409, fast: 201 });
});
