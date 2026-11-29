import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import { AppError } from '../errors.ts';
import { getHold } from '../holds/holdService.ts';
import { SIGNATURE_HEADER, signPayload } from '../payments/signature.ts';
import type { PaymentEvent, WebhookResult } from '../payments/webhook.ts';

const SCENARIOS = ['success', 'failure', 'late', 'delayed'] as const;
type Scenario = (typeof SCENARIOS)[number];

/** A provider retries; a successful charge is delivered this many times at once. */
const SUCCESS_DELIVERIES = 3;

/**
 * Plays the part of the payment provider for the web page. No money is involved.
 * It goes through the real webhook route, signature check included.
 */
export function registerDemoRoutes(app: FastifyInstance, config: Config, db: Db): void {
  app.post<{ Body: { holdId: string; userId: string; scenario: Scenario } }>(
    '/demo/pay',
    {
      schema: {
        body: {
          type: 'object',
          required: ['holdId', 'userId', 'scenario'],
          properties: {
            holdId: { type: 'string', format: 'uuid' },
            userId: { type: 'string', minLength: 1, maxLength: 100 },
            scenario: { enum: [...SCENARIOS] },
          },
        },
      },
    },
    async (request) => {
      const { holdId, userId, scenario } = request.body;
      const hold = await getHold(db, holdId);
      if (hold.userId !== userId) throw new AppError(404, 'unknown_hold', 'Hold not found');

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
      const payload = JSON.stringify(event);

      const deliveries = await Promise.all(
        Array.from({ length: scenario === 'success' ? SUCCESS_DELIVERIES : 1 }, async () => {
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
      return { deliveries };
    },
  );
}
