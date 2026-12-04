import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.ts';
import { withTransaction } from '../db.ts';
import { AppError } from '../errors.ts';
import { createHold, getHold, MAX_SEATS_PER_HOLD } from '../holds/holdService.ts';
import { CLAIMABLE } from '../holds/seatSql.ts';
import type { ClaimDeps } from '../holds/types.ts';
import { SIGNATURE_HEADER, signPayload } from '../payments/signature.ts';
import type { PaymentEvent, WebhookResult } from '../payments/webhook.ts';
import type { Pricing } from '../pricing/pricing.ts';
import type { Redis } from '../redis.ts';
import { resetHall } from './recycle.ts';

export type DemoDeps = ClaimDeps & { redis: Redis; pricing: Pricing };

const SCENARIOS = ['success', 'failure', 'late', 'delayed'] as const;
type Scenario = (typeof SCENARIOS)[number];

/** A provider retries; a successful charge is delivered this many times at once. */
const SUCCESS_DELIVERIES = 3;
const EVENT_ID = 1;

/** Sends a signed payment event through the real webhook route, as a provider would. */
async function deliver(
  app: FastifyInstance,
  config: Config,
  event: PaymentEvent,
  copies: number,
): Promise<WebhookResult[]> {
  const payload = JSON.stringify(event);
  return Promise.all(
    Array.from({ length: copies }, async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/webhooks/payment',
        headers: {
          'content-type': 'application/json',
          [SIGNATURE_HEADER]: signPayload(config.webhookSecret, payload),
        },
        payload,
      });
      if (response.statusCode !== 200) {
        throw new AppError(502, 'payment_failed', 'The payment notice could not be processed');
      }
      return response.json<WebhookResult>();
    }),
  );
}

/**
 * Plays the part of the payment provider, and gives a presenter the shortcuts a live
 * demo needs. No money is involved. Only registered in demo mode.
 */
export function registerDemoRoutes(app: FastifyInstance, deps: DemoDeps): void {
  const { config, db } = deps;
  const holdBody = {
    type: 'object',
    required: ['holdId', 'userId'],
    properties: {
      holdId: { type: 'string', format: 'uuid' },
      userId: { type: 'string', minLength: 1, maxLength: 100 },
    },
  } as const;

  async function ownedHold(holdId: string, userId: string) {
    const hold = await getHold(db, holdId);
    if (hold.userId !== userId) throw new AppError(404, 'unknown_hold', 'Hold not found');
    return hold;
  }

  app.post<{ Body: { holdId: string; userId: string; scenario: Scenario } }>(
    '/demo/pay',
    {
      schema: {
        body: {
          ...holdBody,
          required: ['holdId', 'userId', 'scenario'],
          properties: { ...holdBody.properties, scenario: { enum: [...SCENARIOS] } },
        },
      },
    },
    async (request) => {
      const { holdId, userId, scenario } = request.body;
      const hold = await ownedHold(holdId, userId);

      // "delayed": charged just before expiry, but the notice only arrives now.
      const chargedAt =
        scenario === 'delayed'
          ? new Date(Math.min(Date.now(), hold.expiresAt.getTime() - 1_000))
          : new Date();
      const event: PaymentEvent = {
        id: `evt_${randomUUID()}`,
        type: scenario === 'failure' ? 'payment.failed' : 'payment.succeeded',
        paymentId: `pay_${randomUUID()}`,
        holdId,
        amountCents: hold.totalCents,
        createdAt: chargedAt.toISOString(),
      };
      const copies = scenario === 'success' ? SUCCESS_DELIVERIES : 1;
      return { deliveries: await deliver(app, config, event, copies) };
    },
  );

  // Skips the wait: the hold's time is set to one second ago.
  app.post<{ Body: { holdId: string; userId: string } }>(
    '/demo/expire',
    { schema: { body: holdBody } },
    async (request) => {
      const { holdId, userId } = request.body;
      await ownedHold(holdId, userId);
      await withTransaction(db, async (tx) => {
        const { rows } = await tx.query<{ status: string }>(
          'SELECT status FROM holds WHERE id = $1 FOR UPDATE',
          [holdId],
        );
        if (rows[0]?.status !== 'active') {
          throw new AppError(409, 'not_active', 'Only a hold that is still waiting can expire');
        }
        const past = `now() - interval '1 second'`;
        await tx.query(`UPDATE holds SET expires_at = ${past} WHERE id = $1`, [holdId]);
        await tx.query(
          `SELECT id FROM seats WHERE hold_id = $1 AND status = 'held' ORDER BY id FOR UPDATE`,
          [holdId],
        );
        await tx.query(`UPDATE seats SET hold_expires_at = ${past} WHERE hold_id = $1`, [holdId]);
      });
      return { ok: true };
    },
  );

  // Fills the hall to a share of capacity with ordinary bookings, to show surge prices.
  let filling = false;
  app.post<{ Body: { percent?: number } }>(
    '/demo/fill',
    {
      schema: {
        body: {
          type: 'object',
          properties: { percent: { type: 'integer', minimum: 1, maximum: 95 } },
        },
      },
    },
    async (request) => {
      if (filling) throw new AppError(429, 'busy', 'The hall is already being filled');
      filling = true;
      try {
        const percent = request.body?.percent ?? 55;
        const { rows: counts } = await db.query<{ total: number; taken: number }>(
          `SELECT count(*)::int AS total,
                  count(*) FILTER (WHERE NOT ${CLAIMABLE})::int AS taken
             FROM seats WHERE event_id = $1`,
          [EVENT_ID],
        );
        const { total, taken } = counts[0]!;
        const needed = Math.ceil((total * percent) / 100) - taken;
        if (needed <= 0) return { total, taken, added: 0 };

        const { rows: open } = await db.query<{ id: number }>(
          `SELECT id FROM seats WHERE event_id = $1 AND ${CLAIMABLE} ORDER BY id LIMIT $2`,
          [EVENT_ID, needed],
        );
        let added = 0;
        for (let i = 0; i < open.length; i += MAX_SEATS_PER_HOLD) {
          const seatIds = open.slice(i, i + MAX_SEATS_PER_HOLD).map((seat) => seat.id);
          const buyer = `demo-fill-${randomUUID()}`;
          try {
            const hold = await createHold(deps, { eventId: EVENT_ID, userId: buyer, seatIds });
            await deliver(
              app,
              config,
              {
                id: `evt_${randomUUID()}`,
                type: 'payment.succeeded',
                paymentId: `pay_${randomUUID()}`,
                holdId: hold.id,
                amountCents: hold.totalCents,
                createdAt: new Date().toISOString(),
              },
              1,
            );
            added += seatIds.length;
          } catch (err) {
            if (!(err instanceof AppError && err.status === 409)) throw err; // someone else took them
          }
        }
        return { total, taken: taken + added, added };
      } finally {
        filling = false;
        deps.pricing.invalidate();
      }
    },
  );

  // Puts the whole hall back on sale. For use between presentations.
  app.post('/demo/reset', async () => {
    const released = await resetHall(db);
    deps.pricing.invalidate();
    return { released };
  });
}
