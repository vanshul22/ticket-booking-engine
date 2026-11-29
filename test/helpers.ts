import type { TestContext } from 'node:test';
import { buildApp } from '../src/app.ts';
import { loadConfig, type Config } from '../src/config.ts';
import type { Hold, ClaimDeps } from '../src/holds/types.ts';
import { SIGNATURE_HEADER, signPayload } from '../src/payments/signature.ts';
import type { PaymentEvent, WebhookResult } from '../src/payments/webhook.ts';
import { resetDatabase } from '../src/seed.ts';

export const TEST_SEATS = 20;

// A separate database and Redis index, so tests never wipe your demo data.
export const REDIS_URLS = [16379, 16380, 16381].map((port) => `redis://127.0.0.1:${port}/1`);

export function testConfig(overrides: Partial<Config> = {}): Config {
  return loadConfig({
    databaseUrl: 'postgres://tickets:tickets@127.0.0.1:55432/tickets_test',
    redisUrls: REDIS_URLS,
    rateLimitBurst: 100_000,
    logLevel: 'silent',
    holdTtlMs: 60_000,
    // Generous, so a slow machine cannot turn a correctness test into a timeout test.
    redisTimeoutMs: 10_000,
    dbConnectTimeoutMs: 120_000,
    ...overrides,
  });
}

/** Fresh database and app, closed automatically when the test ends. */
export async function startApp(
  t: TestContext,
  overrides: Partial<Config> = {},
  hooks: ClaimDeps['hooks'] = {},
) {
  const config = testConfig(overrides);
  await resetDatabase(config.databaseUrl, TEST_SEATS);
  const { app, deps } = await buildApp(config, hooks);
  t.after(() => app.close());
  await deps.redis.flushdb();

  const requestHold = (userId: string, seatIds: number[]) =>
    app.inject({ method: 'POST', url: '/events/1/holds', payload: { userId, seatIds } });

  return {
    app,
    deps,
    db: deps.db,
    config,
    requestHold,

    async mustHold(userId: string, seatIds: number[]): Promise<Hold> {
      const response = await requestHold(userId, seatIds);
      if (response.statusCode !== 201) throw new Error(`hold failed: ${response.body}`);
      return response.json<Hold>();
    },

    /** Ages a hold past its TTL without waiting, so tests do not depend on timing. */
    async lapse(holdId: string): Promise<void> {
      const past = `now() - interval '1 second'`;
      await deps.db.query(`UPDATE holds SET expires_at = ${past} WHERE id = $1`, [holdId]);
      await deps.db.query(`UPDATE seats SET hold_expires_at = ${past} WHERE hold_id = $1`, [
        holdId,
      ]);
    },

    async send(event: PaymentEvent, signature?: string) {
      const payload = JSON.stringify(event);
      const response = await app.inject({
        method: 'POST',
        url: '/webhooks/payment',
        headers: {
          'content-type': 'application/json',
          [SIGNATURE_HEADER]: signature ?? signPayload(config.webhookSecret, payload),
        },
        payload,
      });
      return { status: response.statusCode, ...response.json<WebhookResult>() };
    },

    async count(sql: string, params: unknown[] = []): Promise<number> {
      const { rows } = await deps.db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${sql}`,
        params,
      );
      return rows[0]!.n;
    },
  };
}
