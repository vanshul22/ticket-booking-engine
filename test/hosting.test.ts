// What changes when the app is public: safe setup, the demo payment provider,
// recycling, and traffic limits.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Redis } from 'ioredis';
import { loadConfig } from '../src/config.ts';
import { recycleDemoBookings } from '../src/demo/recycle.ts';
import type { WebhookResult } from '../src/payments/webhook.ts';
import { initDatabase, resetDatabase } from '../src/seed.ts';
import { REDIS_URLS, startApp } from './helpers.ts';

test('production refuses to start with the public default webhook secret', () => {
  assert.throws(() => loadConfig({ production: true }), /WEBHOOK_SECRET/);
  assert.throws(() => loadConfig({ production: true, webhookSecret: '' }), /WEBHOOK_SECRET/);
  assert.equal(loadConfig({ production: true, webhookSecret: 'private' }).production, true);
});

test('data-deleting commands refuse to touch a hosted database', async () => {
  await assert.rejects(
    resetDatabase('postgres://owner:secret@db.example.com/app'),
    (err: Error) => /db\.example\.com/.test(err.message) && !err.message.includes('secret'),
  );
});

test('with a key prefix, another app sharing the same Redis is left alone', async (t) => {
  const ctx = await startApp(t, { strategy: 'redlock', redisKeyPrefix: 'tickets:' });
  const neighbour = new Redis(REDIS_URLS[0]!); // no prefix: sees the raw keys
  t.after(() => neighbour.disconnect());
  await neighbour.set('rate:alice', 'belongs to another app');

  await ctx.mustHold('alice', [1]);
  await ctx.deps.redlock.acquire(['lock:seat:2'], 5_000);

  assert.equal(await neighbour.get('rate:alice'), 'belongs to another app');
  const ours = (await neighbour.keys('*')).filter((key) => key !== 'rate:alice');
  assert.deepEqual(
    ours.filter((key) => !key.startsWith('tickets:')),
    [],
  );
  for (const kind of ['tickets:rate:', 'tickets:demand:', 'tickets:lock:']) {
    assert.ok(ours.some((key) => key.startsWith(kind)), `no key starting ${kind}`);
  }
});

test('startup setup creates missing tables once and never wipes data', async (t) => {
  const ctx = await startApp(t);
  await ctx.mustHold('alice', [1]);

  assert.equal(await initDatabase(ctx.config.databaseUrl), false);
  assert.equal(await ctx.count('holds'), 1, 'existing data must survive');

  await ctx.db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  const results = await Promise.all([
    initDatabase(ctx.config.databaseUrl, 10),
    initDatabase(ctx.config.databaseUrl, 10),
  ]);
  assert.deepEqual(results.sort(), [false, true], 'two servers starting together');
  assert.equal(await ctx.count('seats'), 10);
});

test('the demo provider delivers a charge three times and books once', async (t) => {
  const ctx = await startApp(t, { demoMode: true });
  const hold = await ctx.mustHold('alice', [1, 2]);
  const pay = (userId: string, scenario: string) =>
    ctx.app.inject({
      method: 'POST',
      url: '/demo/pay',
      payload: { holdId: hold.id, userId, scenario },
    });

  assert.equal((await pay('mallory', 'success')).statusCode, 404, 'not your hold');

  const declined = await pay('alice', 'failure');
  assert.equal(declined.json().deliveries[0].outcome, 'payment_failed');

  const paid = (await pay('alice', 'success')).json<{ deliveries: WebhookResult[] }>();
  assert.equal(paid.deliveries.length, 3);
  assert.equal(paid.deliveries.filter((d) => !d.duplicate).length, 1);
  assert.ok(paid.deliveries.every((d) => d.outcome === 'booked'));
  assert.equal(await ctx.count('booked_seats'), 2);
});

test('after expiry, a delayed notice books and a late charge is refunded', async (t) => {
  const ctx = await startApp(t, { demoMode: true });
  const outcomeFor = async (seat: number, scenario: string) => {
    const hold = await ctx.mustHold(scenario, [seat]);
    await ctx.lapse(hold.id);
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/demo/pay',
      payload: { holdId: hold.id, userId: scenario, scenario },
    });
    return response.json<{ deliveries: WebhookResult[] }>().deliveries[0]!.outcome;
  };

  assert.equal(await outcomeFor(1, 'delayed'), 'booked');
  assert.equal(await outcomeFor(2, 'late'), 'refunded');
});

test('the demo payment route does not exist when demo mode is off', async (t) => {
  const ctx = await startApp(t, { demoMode: false });
  const response = await ctx.app.inject({ method: 'POST', url: '/demo/pay', payload: {} });
  assert.equal(response.statusCode, 404);
});

test('old demo bookings go back on sale, recent ones stay', async (t) => {
  const ctx = await startApp(t, { demoMode: true });
  for (const seat of [1, 2]) {
    const hold = await ctx.mustHold(`user-${seat}`, [seat]);
    await ctx.app.inject({
      method: 'POST',
      url: '/demo/pay',
      payload: { holdId: hold.id, userId: `user-${seat}`, scenario: 'success' },
    });
  }
  await ctx.db.query(
    `UPDATE booked_seats SET booked_at = now() - interval '1 hour' WHERE seat_id = 1`,
  );

  assert.equal(await recycleDemoBookings(ctx.db, 15 * 60_000), 1);

  assert.equal(await ctx.count(`seats WHERE status = 'available' AND id = 1`), 1);
  assert.equal(await ctx.count(`seats WHERE status = 'booked' AND id = 2`), 1);
  assert.equal((await ctx.requestHold('next', [1])).statusCode, 201);
});

test('the server-wide write cap rejects a flood but never a payment webhook', async (t) => {
  const ctx = await startApp(t, { maxWritesPerSecond: 1 });
  await ctx.app.ready();

  // All at once, as a flood arrives: the cap is checked before any slow work starts,
  // so the machine's speed cannot refill the bucket between requests.
  const responses = await Promise.all(
    Array.from({ length: 8 }, (_, i) => ctx.requestHold(`user-${i}`, [i + 1])),
  );
  const count = (status: number) => responses.filter((r) => r.statusCode === status).length;
  assert.deepEqual([count(201), count(429)], [3, 5]);

  const webhook = await ctx.app.inject({ method: 'POST', url: '/webhooks/payment', payload: {} });
  assert.equal(webhook.statusCode, 401, 'reaches the signature check, not the cap');
  assert.equal((await ctx.app.inject('/events/1')).statusCode, 200, 'reads are not capped');
});

test('the seat map page is served with a content security policy', async (t) => {
  const ctx = await startApp(t);
  for (const url of ['/', '/app.js', '/styles.css', '/favicon.svg']) {
    const response = await ctx.app.inject(url);
    assert.equal(response.statusCode, 200, url);
    assert.match(String(response.headers['content-security-policy']), /default-src 'self'/);
  }
  const info = (await ctx.app.inject('/api/info')).json();
  assert.equal(info.maxSeatsPerHold, 6);
  assert.equal(JSON.stringify(info).includes(ctx.config.webhookSecret), false);
});
