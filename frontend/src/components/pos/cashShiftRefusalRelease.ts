export type CashShiftRefusalOutcome =
  | { kind: 'recorded'; response: unknown }
  | { kind: 'release' }
  | { kind: 'keep' }

/**
 * After the Worker refused a frozen checkout for want of an open shift, ask for the receipt of that request id before the cart is freed. An
 * earlier attempt with the same id may still be running and commit later, so only a proven absence releases; a receipt that exists is the sale
 * (show it, never sell again); anything unreadable keeps the frozen request.
 */
export async function cashShiftRefusalOutcome(recover: (requestId: string) => Promise<unknown>, requestId: string): Promise<CashShiftRefusalOutcome> {
  try {
    const proof = await recover(requestId) as { committed?: unknown; response?: unknown } | null | undefined
    if (proof?.committed === true) return { kind: 'recorded', response: proof.response }
    if (proof?.committed === false) return { kind: 'release' }
  } catch {
    return { kind: 'keep' }
  }
  return { kind: 'keep' }
}

/**
 * Refusals of POST /api/sales that the Worker answers BEFORE it writes anything and that the cashier must act on: resending the same frozen body would
 * either repeat the refusal (most codes) or save a different sale than the one meant (customer_state_conflict; a shortage may clear when stock arrives),
 * so the order is freed for a change. Each is a 4xx with its own code; the receipt check still has to prove nothing was committed.
 *  - delivery_contact_missing (409): the delivery person was deleted; pick another.
 *  - customer_state_conflict (409): a race inside the Worker's batch (the customer was deleted or became anonymous between the request's read and its write; the batch
 *    rolled back). A plain resend would re-read the customer and pass, but would save the sale without that customer, so it is released: the cashier must review the customer.
 *  - insufficient_payment_for_status (400): not fully paid for Completed; record it as Not Paid or take the rest.
 *  - sale_payment_rows_mismatch (400): the payment rows do not add up; re-enter the payment.
 *  - riel_cash_not_hundreds (400): riel cash must be whole 100-riel notes.
 *  - sale_discount_exceeds_price / sale_discount_exceeds_subtotal (400): a discount over the price or the subtotal.
 *  - insufficient_stock_for_item (409): an item is short of stock, answered before any write; the cashier must change the cart, and a new request is minted after the receipt check.
 *  - membership_discount_without_points / membership_points_not_whole_units / membership_discount_above_points_value (400): the points discount no longer fits the point settings.
 * Left frozen on purpose: sale_stock_changed, receipt_number_conflict and stock_conflict (a plain resend can succeed), sale_pricing_quote_conflict
 * (has its own price review), money_precision_review_needed, sale_created_at_too_old and idempotency_conflict (kept for the owner), shift_required_for_cash
 * (its own release below), and every 5xx, timeout (408, 429, loader_timeout) or network loss, whose outcome is unknown.
 */
export const DEFINITIVE_SALE_REFUSAL_CODES: readonly string[] = [
  'delivery_contact_missing',
  'customer_state_conflict',
  'insufficient_payment_for_status',
  'sale_payment_rows_mismatch',
  'riel_cash_not_hundreds',
  'sale_discount_exceeds_price',
  'sale_discount_exceeds_subtotal',
  'insufficient_stock_for_item',
  'membership_discount_without_points',
  'membership_points_not_whole_units',
  'membership_discount_above_points_value',
]

/** 'shift' for the R40 cash-shift refusal (the shift gate must re-read), 'definitive' for a listed refusal, 'none' for anything whose outcome is unknown. */
export function saleRefusalReleaseKind(error: unknown): 'shift' | 'definitive' | 'none' {
  if (!error || typeof error !== 'object') return 'none'
  const { code, status } = error as { code?: unknown; status?: unknown }
  if (code === 'shift_required_for_cash') return 'shift'
  if (typeof status !== 'number' || status < 400 || status >= 500 || status === 408 || status === 429) return 'none'
  return typeof code === 'string' && DEFINITIVE_SALE_REFUSAL_CODES.includes(code) ? 'definitive' : 'none'
}
