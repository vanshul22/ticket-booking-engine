import { Redis } from 'ioredis';

export type { Redis };

function createClient(url: string, commandTimeout: number, keyPrefix: string): Redis {
  const client = new Redis(url, {
    // Added to every key, including the keys passed to Lua scripts.
    keyPrefix,
    // Fail fast: a slow or dead node must not eat into a lock's validity time.
    commandTimeout,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy: (attempt) => Math.min(attempt * 100, 2_000),
  });
  client.on('error', () => {}); // surfaced per command; avoid log spam while reconnecting
  return client;
}

/** Connects to every node, tolerating ones that are down (Redlock only needs a majority). */
export async function connectRedis(
  urls: string[],
  commandTimeout = 500,
  keyPrefix = '',
): Promise<Redis[]> {
  const clients = urls.map((url) => createClient(url, commandTimeout, keyPrefix));
  await Promise.all(clients.map((client) => waitUntilReady(client)));
  return clients;
}

/** Early errors are ignored: a slow node often fails once and connects on the retry. */
function waitUntilReady(client: Redis, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve) => {
    const onReady = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      client.off('ready', onReady);
      console.error('redis node not ready, continuing without it for now');
      resolve();
    }, timeoutMs);
    client.once('ready', onReady);
  });
}
