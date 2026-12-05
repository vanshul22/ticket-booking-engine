// What changes when the app is public: safe setup, the demo payment provider,
// recycling, and traffic limits.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { Redis } from 'ioredis';
import { loadConfig } from '../src/config.ts';
import { recycleDemoBookings } from '../src/demo/recycle.ts';
import type { WebhookResult } from '../src/payments/webhook.ts';
import { initDatabase, resetDatabase } from '../src/seed.ts';
import { contentSecurityPolicy } from '../src/web.ts';
import { REDIS_URLS, startApp } from './helpers.ts';

test('only the listed sites may show the page in a frame', async (t) => {
  assert.match(contentSecurityPolicy([]), /frame-ancestors 'none'/);
  assert.match(
    contentSecurityPolicy(['https://me.example']),
    /frame-ancestors https:\/\/me\.example(;|$)/,
  );

  const saved = process.env.EMBED_ORIGINS;
  try {
    // Paths are trimmed to origins, and anything that is not a web address is dropped.
    process.env.EMBED_ORIGINS = 'https://me.example/portfolio/, javascript:alert(1), nonsense, *';
    assert.deepEqual(loadConfig().embedOrigins, ['https://me.example']);
    delete process.env.EMBED_ORIGINS;
    assert.deepEqual(loadConfig().embedOrigins, []);
  } finally {
    if (saved === undefined) delete process.env.EMBED_ORIGINS;
    else process.env.EMBED_ORIGINS = saved;
  }

  const ctx = await startApp(t, { embedOrigins: ['https://me.example'] });
  const policy = String((await ctx.app.inject('/')).headers['content-security-policy']);
  assert.match(policy, /frame-ancestors https:\/\/me\.example/);
});

test('production refuses to start with the public default webhook secret', () => {
  assert.throws(() => loadConfig({ production: true }), /WEBHOOK_SECRET/);
  assert.throws(() => loadConfig({ production: true, webhookSecret: '' }), /WEBHOOK_SECRET/);
  assert.equal(loadConfig({ production: true, webhookSecret: 'private' }).production, true);
});

test('the public address falls back to the one the host provides', () => {
  const saved = { ...process.env };
  try {
    delete process.env.PUBLIC_URL;
    process.env.RENDER_EXTERNAL_URL = 'https://app.onrender.com/';
    assert.equal(loadConfig().publicUrl, 'https://app.onrender.com');
    process.env.PUBLIC_URL = 'https://mine.example/';
    assert.equal(loadConfig().publicUrl, 'https://mine.example');
  } finally {
    process.env = saved;
  }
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

test('the page carries search and sharing tags with absolute addresses', async (t) => {
  const ctx = await startApp(t, { publicUrl: 'https://tickets.example.test' });
  const html = (await ctx.app.inject('/')).body;

  assert.match(html, /<link rel="canonical" href="https:\/\/tickets\.example\.test\/"/);
  assert.match(html, /property="og:image" content="https:\/\/tickets\.example\.test\/og-image\.png"/);
  assert.match(html, /name="twitter:card" content="summary_large_image"/);
  assert.equal(html.includes('%PUBLIC_URL%'), false, 'a placeholder was left behind');

  const jsonLd = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)![1]!;
  const graph = JSON.parse(jsonLd)['@graph'];
  assert.equal(graph[0]['@type'], 'WebApplication');
  assert.equal(graph.some((item: { '@type': string }) => item['@type'] === 'Event'), false);

  const robots = (await ctx.app.inject('/robots.txt')).body;
  assert.match(robots, /Disallow: \/demo\//);
  assert.match(robots, /Sitemap: https:\/\/tickets\.example\.test\/sitemap\.xml/);
  assert.match((await ctx.app.inject('/sitemap.xml')).body, /<loc>https:\/\/tickets\.example\.test\/<\/loc>/);
  assert.equal((await ctx.app.inject('/og-image.png')).headers['content-type'], 'image/png');
});

test('pages are compressed, cached with an ETag, and API answers stay out of search', async (t) => {
  const ctx = await startApp(t);

  const page = await ctx.app.inject({ url: '/', headers: { 'accept-encoding': 'br, gzip' } });
  assert.equal(page.headers['content-encoding'], 'br');
  assert.ok(page.rawPayload.length < (await ctx.app.inject('/')).rawPayload.length / 2);

  const etag = String(page.headers.etag);
  const again = await ctx.app.inject({ url: '/', headers: { 'if-none-match': etag } });
  assert.equal(again.statusCode, 304);
  // A proxy may have made the validator weak, or the browser may list several.
  for (const header of [`W/${etag}`, `"other", W/${etag}`, '*']) {
    const revisit = await ctx.app.inject({ url: '/', headers: { 'if-none-match': header } });
    assert.equal(revisit.statusCode, 304, header);
  }
  const changed = await ctx.app.inject({ url: '/', headers: { 'if-none-match': '"stale"' } });
  assert.equal(changed.statusCode, 200);

  const events = await ctx.app.inject({ url: '/events/1', headers: { 'accept-encoding': 'gzip' } });
  assert.equal(events.headers['content-encoding'], 'gzip');
  assert.equal(events.headers['x-robots-tag'], 'noindex');
  assert.equal(JSON.parse(gunzipSync(events.rawPayload).toString()).seats.length, 20);
  assert.equal((await ctx.app.inject('/events/1')).headers['content-encoding'], undefined);
});

test('presenter shortcuts: expire a hold, fill the hall, reset it', async (t) => {
  const ctx = await startApp(t, { demoMode: true });
  const post = (url: string, payload: object) => ctx.app.inject({ method: 'POST', url, payload });

  const hold = await ctx.mustHold('alice', [1]);
  assert.equal((await post('/demo/expire', { holdId: hold.id, userId: 'mallory' })).statusCode, 404);
  assert.equal((await post('/demo/expire', { holdId: hold.id, userId: 'alice' })).statusCode, 200);
  const bobs = await ctx.requestHold('bob', [1]);
  assert.equal(bobs.statusCode, 201, 'the seat is free again at once');
  // Repeating it is harmless, and must not disturb the seat's new owner.
  assert.equal((await post('/demo/expire', { holdId: hold.id, userId: 'alice' })).statusCode, 200);
  assert.equal(await ctx.count(`seats WHERE status = 'held' AND hold_id = $1`, [bobs.json().id]), 1);
  const booked = await ctx.mustHold('dave', [2]);
  await post('/demo/pay', { holdId: booked.id, userId: 'dave', scenario: 'success' });
  assert.equal((await post('/demo/expire', { holdId: booked.id, userId: 'dave' })).statusCode, 409);

  const filled = (await post('/demo/fill', { percent: 60 })).json();
  assert.equal(filled.total, 20);
  assert.ok(filled.taken >= 12, `expected at least 12 taken, got ${filled.taken}`);
  const quote = (await ctx.app.inject('/events/1')).json().quote;
  assert.ok(quote.multiplier > 1, 'surge pricing should have started');

  const reset = (await post('/demo/reset', {})).json();
  assert.ok(reset.released >= 12);
  assert.equal(await ctx.count(`seats WHERE status <> 'available'`), 0);
  assert.equal(await ctx.count('booked_seats'), 0);
  assert.equal((await ctx.requestHold('carol', [1, 2, 3])).statusCode, 201);
});

test('the seat map page is served with a content security policy', async (t) => {
  const ctx = await startApp(t);
  for (const url of ['/', '/app.js', '/guide.js', '/styles.css', '/favicon.svg']) {
    const response = await ctx.app.inject(url);
    assert.equal(response.statusCode, 200, url);
    assert.match(String(response.headers['content-security-policy']), /default-src 'self'/);
  }
  const info = (await ctx.app.inject('/api/info')).json();
  assert.equal(info.maxSeatsPerHold, 6);
  assert.equal(JSON.stringify(info).includes(ctx.config.webhookSecret), false);
});
