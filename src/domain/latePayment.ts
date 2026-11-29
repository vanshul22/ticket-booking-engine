export interface LatePaymentContext {
  /** 'active' means the TTL passed but the sweeper has not run yet. */
  holdStatus: 'active' | 'expired' | 'released';
  /** Webhook arrival minus hold expiry. Negative if the user released the hold early. */
  msLate: number;
  /** True if the provider says the customer was charged before the hold expired. */
  paidBeforeExpiry: boolean;
  /** True only if nobody else holds or has bought any of these seats. */
  seatsStillFree: boolean;
}

export type LatePaymentDecision = 'honor' | 'refund';

/** How long after expiry a delayed webhook may still be honoured. */
export const WEBHOOK_GRACE_MS = 15 * 60_000;

/**
 * Money arrived for a hold that is no longer valid. Do we still give them the seats?
 *
 * Policy: honour only a customer who did everything right and was let down by delivery.
 *  - The seats must still be free. The caller enforces this too: a seat is never
 *    taken away from someone else.
 *  - A released hold is refunded, because the user said they no longer want the seats.
 *  - The charge must have happened before expiry. The TTL is the deal the buyer saw.
 *  - The webhook must arrive within the grace window. Hours later, the buyer has
 *    probably given up, and a surprise booking is worse than a refund.
 */
export function decideLatePayment(context: LatePaymentContext): LatePaymentDecision {
  const { holdStatus, msLate, paidBeforeExpiry, seatsStillFree } = context;
  if (!seatsStillFree || holdStatus === 'released') return 'refund';
  return paidBeforeExpiry && msLate <= WEBHOOK_GRACE_MS ? 'honor' : 'refund';
}
