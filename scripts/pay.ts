// Usage: npm run pay -- <holdId> [--times 5] [--fail]
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.ts';
import { deliver, paymentEvent } from './paymentProvider.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    times: { type: 'string', default: '3' },
    fail: { type: 'boolean', default: false },
  },
});
const holdId = positionals[0];
if (!holdId) throw new Error('usage: npm run pay -- <holdId> [--times 5] [--fail]');

const config = loadConfig();
const baseUrl = `http://127.0.0.1:${config.port}`;

const response = await fetch(`${baseUrl}/holds/${holdId}`);
if (!response.ok) throw new Error(`hold lookup failed: ${response.status}`);
const hold = (await response.json()) as { id: string; totalCents: number };

// The SAME event delivered several times at once, as a retrying provider would.
const event = paymentEvent(hold, values.fail ? 'payment.failed' : 'payment.succeeded');
const results = await Promise.all(
  Array.from({ length: Number(values.times) }, () =>
    deliver(baseUrl, config.webhookSecret, event),
  ),
);
console.table(results.map((r) => ({ status: r.status, ...r.body })));
