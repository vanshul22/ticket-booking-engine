import type { Redis } from '../redis.ts';

const BUCKET_MS = 10_000;
const BUCKETS = 6;

const key = (eventId: number, bucket: number) => `demand:${eventId}:${bucket}`;
const currentBucket = () => Math.floor(Date.now() / BUCKET_MS);

/**
 * Sliding one-minute counter built from 10-second buckets. Memory stays constant no
 * matter how large the spike is. Demand is advisory, so Redis errors are ignored.
 */
export async function recordAttempt(redis: Redis, eventId: number): Promise<void> {
  const k = key(eventId, currentBucket());
  await redis
    .multi()
    .incr(k)
    .expire(k, (BUCKET_MS * (BUCKETS + 1)) / 1000)
    .exec()
    .catch(() => {});
}

export async function recentAttempts(redis: Redis, eventId: number): Promise<number> {
  const now = currentBucket();
  const keys = Array.from({ length: BUCKETS }, (_, i) => key(eventId, now - i));
  try {
    const values = await redis.mget(keys);
    return values.reduce((sum, v) => sum + Number(v ?? 0), 0);
  } catch {
    return 0;
  }
}
