/**
 * One in-memory token bucket for the whole process. The per-user limit can be dodged by
 * inventing user ids; this caps total writes, so a script cannot burn through a free
 * database or Redis quota. It costs no Redis commands. Bursts up to 3 seconds' worth.
 */
export function createWriteCap(perSecond: number): () => boolean {
  const capacity = perSecond * 3;
  let tokens = capacity;
  let last = performance.now();

  return () => {
    if (perSecond <= 0) return true;
    const now = performance.now();
    tokens = Math.min(capacity, tokens + ((now - last) / 1_000) * perSecond);
    last = now;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}
