import { randomUUID } from 'node:crypto';
import type { Redis } from '../redis.ts';

// All-or-nothing on one node: either every key is free and we take them all, or we take none.
const ACQUIRE = `
for _, key in ipairs(KEYS) do
  if redis.call('EXISTS', key) == 1 then return 0 end
end
for _, key in ipairs(KEYS) do
  redis.call('SET', key, ARGV[1], 'PX', ARGV[2])
end
return 1
`;

// Delete only keys that still hold OUR token, so an expired lock holder
// can never release a lock that now belongs to someone else.
const RELEASE = `
local released = 0
for _, key in ipairs(KEYS) do
  if redis.call('GET', key) == ARGV[1] then
    released = released + redis.call('DEL', key)
  end
end
return released
`;

export interface Lock {
  /** Milliseconds of guaranteed ownership left. Zero or less means: do not trust it. */
  remainingMs(): number;
  release(): Promise<void>;
}

export class Redlock {
  private readonly nodes: Redis[];
  private readonly quorum: number;

  constructor(nodes: Redis[]) {
    this.nodes = nodes;
    this.quorum = Math.floor(nodes.length / 2) + 1;
  }

  /** Returns null if a majority could not be locked in time. Never waits for a holder. */
  async acquire(keys: string[], ttlMs: number): Promise<Lock | null> {
    const token = randomUUID();
    const startedAt = performance.now();

    const replies = await Promise.allSettled(
      this.nodes.map((node) => node.eval(ACQUIRE, keys.length, ...keys, token, ttlMs)),
    );
    const granted = replies.filter((r) => r.status === 'fulfilled' && r.value === 1).length;

    // Redis clocks may run at slightly different speeds; subtract a drift allowance.
    const drift = ttlMs * 0.01 + 2;
    const validUntil = startedAt + ttlMs - drift;

    const release = async () => {
      await Promise.allSettled(
        this.nodes.map((node) => node.eval(RELEASE, keys.length, ...keys, token)),
      );
    };

    if (granted >= this.quorum && validUntil > performance.now()) {
      return { remainingMs: () => validUntil - performance.now(), release };
    }
    await release(); // give back any minority we did grab
    return null;
  }
}
