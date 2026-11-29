import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADER = 'x-payment-signature';

const hmac = (secret: string, timestamp: number, body: string) =>
  createHmac('sha256', secret).update(`${timestamp}.${body}`).digest();

/** Header format: `t=<unix seconds>,v1=<hex hmac of "t.body">`. */
export function signPayload(secret: string, body: string, timestamp = nowSeconds()): string {
  return `t=${timestamp},v1=${hmac(secret, timestamp, body).toString('hex')}`;
}

/** The timestamp is signed too, so a captured request cannot be replayed later. */
export function verifySignature(
  secret: string,
  body: string,
  header: string | undefined,
  toleranceSeconds = 300,
): boolean {
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!match) return false;
  const timestamp = Number(match[1]);
  if (Math.abs(nowSeconds() - timestamp) > toleranceSeconds) return false;
  // Constant-time comparison: response timing must not reveal how many bytes matched.
  return timingSafeEqual(Buffer.from(match[2]!, 'hex'), hmac(secret, timestamp, body));
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
