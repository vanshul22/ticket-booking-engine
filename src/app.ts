import Fastify, { type FastifyRequest } from 'fastify';
import type { Config } from './config.ts';
import { createPool } from './db.ts';
import { registerDemoRoutes } from './demo/routes.ts';
import { AppError } from './errors.ts';
import { createHold, getHold, MAX_SEATS_PER_HOLD, releaseHold } from './holds/holdService.ts';
import { CLAIMABLE } from './holds/seatSql.ts';
import type { ClaimDeps } from './holds/types.ts';
import { Redlock } from './locks/redlock.ts';
import { SIGNATURE_HEADER, verifySignature } from './payments/signature.ts';
import { processPaymentEvent, type PaymentEvent } from './payments/webhook.ts';
import { createPricing } from './pricing/pricing.ts';
import { connectRedis } from './redis.ts';
import { allowRequest } from './traffic/rateLimit.ts';
import { createWriteCap } from './traffic/writeCap.ts';
import { registerWebPage } from './web.ts';

const id = { type: 'integer', minimum: 1, maximum: 2_147_483_647 } as const;
const eventParams = { type: 'object', properties: { eventId: id } } as const;
const holdParams = {
  type: 'object',
  properties: { holdId: { type: 'string', format: 'uuid' } },
} as const;
const userId = { type: 'string', minLength: 1, maxLength: 100 } as const;

const paymentEventSchema = {
  type: 'object',
  required: ['id', 'type', 'paymentId', 'holdId', 'amountCents', 'createdAt'],
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 200 },
    type: { enum: ['payment.succeeded', 'payment.failed'] },
    paymentId: { type: 'string', minLength: 1, maxLength: 200 },
    holdId: { type: 'string', format: 'uuid' },
    amountCents: { type: 'integer', minimum: 0, maximum: 2_147_483_647 },
    createdAt: { type: 'string', format: 'date-time' },
  },
} as const;

export async function buildApp(config: Config, hooks: ClaimDeps['hooks'] = {}) {
  const db = createPool(config.databaseUrl, config.poolSize, config.dbConnectTimeoutMs);
  const redisNodes = await connectRedis(
    config.redisUrls,
    config.redisTimeoutMs,
    config.redisKeyPrefix,
  );
  // Rate limits and demand counters live on the first node.
  const redis = redisNodes[0]!;
  const deps = {
    config,
    db,
    redis,
    redlock: new Redlock(redisNodes),
    pricing: createPricing(db, redis),
    hooks,
  };

  const app = Fastify({ logger: { level: config.logLevel } });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.status).send({ error: error.code, message: error.message });
    }
    const { statusCode, message } = error as { statusCode?: number; message: string };
    if (statusCode && statusCode < 500) {
      return reply.status(statusCode).send({ error: 'bad_request', message });
    }
    if (message.includes('timeout exceeded when trying to connect')) {
      return reply.status(503).header('retry-after', '1').send({ error: 'overloaded' });
    }
    request.log.error(error);
    return reply.status(500).send({ error: 'internal_error' });
  });

  const writeCap = createWriteCap(config.maxWritesPerSecond);
  app.addHook('onRequest', async (request) => {
    // Webhooks are exempt: they are authenticated, and rejecting them loses payments.
    if (request.method === 'GET' || request.method === 'HEAD') return;
    if (request.url.startsWith('/webhooks/')) return;
    if (!writeCap()) throw new AppError(429, 'rate_limited', 'The server is busy, retry shortly');
  });

  // No database query: hosts call this constantly, which would keep a free database awake.
  app.get('/health', async () => ({ ok: true, strategy: config.strategy, pid: process.pid }));

  app.get('/api/info', async () => ({
    strategy: config.strategy,
    redisNodes: redisNodes.length,
    holdTtlMs: config.holdTtlMs,
    demoMode: config.demoMode,
    demoRecycleMs: config.demoRecycleMs,
    repoUrl: config.repoUrl,
    maxSeatsPerHold: MAX_SEATS_PER_HOLD,
  }));

  registerWebPage(app, config);
  if (config.demoMode) registerDemoRoutes(app, deps);

  app.get<{ Params: { eventId: number } }>(
    '/events/:eventId',
    { schema: { params: eventParams } },
    async (request) => {
      const { eventId } = request.params;
      const quote = await deps.pricing.quote(eventId);
      const { rows: seats } = await db.query(
        `SELECT id, label,
                CASE WHEN ${CLAIMABLE} THEN 'available' ELSE status END AS status
           FROM seats WHERE event_id = $1 ORDER BY id`,
        [eventId],
      );
      return { eventId, name: quote.eventName, quote, seats };
    },
  );

  app.post<{ Params: { eventId: number }; Body: { userId: string; seatIds: number[] } }>(
    '/events/:eventId/holds',
    {
      schema: {
        params: eventParams,
        body: {
          type: 'object',
          required: ['userId', 'seatIds'],
          properties: {
            userId,
            seatIds: { type: 'array', items: id, minItems: 1, maxItems: MAX_SEATS_PER_HOLD },
          },
        },
      },
    },
    async (request, reply) => {
      // Shed load early: a request that would only queue for a connection is
      // cheaper to reject now than to time out later.
      if (db.waitingCount >= config.maxDbQueue) {
        throw new AppError(503, 'overloaded', 'Too busy, retry shortly');
      }
      // A real system takes the user id from an auth token, not the request body.
      const allowed = await allowRequest(
        redis,
        request.body.userId,
        config.rateLimitBurst,
        config.rateLimitPerSecond,
      );
      if (!allowed) throw new AppError(429, 'rate_limited', 'Slow down');

      const hold = await createHold(deps, { eventId: request.params.eventId, ...request.body });
      return reply.status(201).send(hold);
    },
  );

  app.get<{ Params: { holdId: string } }>(
    '/holds/:holdId',
    { schema: { params: holdParams } },
    (request) => getHold(db, request.params.holdId),
  );

  app.delete<{ Params: { holdId: string }; Querystring: { userId: string } }>(
    '/holds/:holdId',
    {
      schema: {
        params: holdParams,
        querystring: { type: 'object', required: ['userId'], properties: { userId } },
      },
    },
    async (request, reply) => {
      await releaseHold(db, request.params.holdId, request.query.userId);
      return reply.status(204).send();
    },
  );

  // Encapsulated so that only this route receives the raw body, which the HMAC needs.
  app.register(async (webhooks) => {
    webhooks.addContentTypeParser(
      'application/json',
      { parseAs: 'string' },
      async (request: FastifyRequest, body: string) => {
        const header = request.headers[SIGNATURE_HEADER];
        // Verify the exact bytes received, before parsing them.
        if (!verifySignature(config.webhookSecret, body, header as string)) {
          throw new AppError(401, 'bad_signature', 'Signature check failed');
        }
        try {
          return JSON.parse(body);
        } catch {
          throw new AppError(400, 'bad_json', 'Body is not valid JSON');
        }
      },
    );

    webhooks.post<{ Body: PaymentEvent }>(
      '/webhooks/payment',
      { schema: { body: paymentEventSchema } },
      (request) => processPaymentEvent(db, request.body),
    );
  });

  app.addHook('onClose', async () => {
    await db.end();
    for (const node of redisNodes) node.disconnect();
  });

  return { app, deps };
}
