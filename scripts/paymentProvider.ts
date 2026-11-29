import { randomUUID } from 'node:crypto';
import { SIGNATURE_HEADER, signPayload } from '../src/payments/signature.ts';
import type { PaymentEvent, WebhookResult } from '../src/payments/webhook.ts';

/** A stand-in for Stripe/Razorpay: builds events and delivers them with a signature. */
export function paymentEvent(
  hold: { id: string; totalCents: number },
  type: PaymentEvent['type'] = 'payment.succeeded',
): PaymentEvent {
  return {
    id: `evt_${randomUUID()}`,
    type,
    paymentId: `pay_${randomUUID()}`,
    holdId: hold.id,
    amountCents: hold.totalCents,
    createdAt: new Date().toISOString(),
  };
}

export async function deliver(
  baseUrl: string,
  secret: string,
  event: PaymentEvent,
): Promise<{ status: number; body: WebhookResult }> {
  const body = JSON.stringify(event);
  const response = await fetch(`${baseUrl}/webhooks/payment`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [SIGNATURE_HEADER]: signPayload(secret, body),
    },
    body,
  });
  return { status: response.status, body: (await response.json()) as WebhookResult };
}
