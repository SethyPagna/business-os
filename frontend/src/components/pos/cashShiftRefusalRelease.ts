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
 * The refusals of POST /api/sales that keep the order waiting, each with what ends the wait. Every other answered 4xx frees the order for a change,
 * also one with no code or a new one: a refusal repeats for the same request, so an order that stayed frozen could never be sold, changed or closed.
 * A code belongs here only when pressing Complete again is the way on, or when freeing the order could record its sale twice or lose it.
 */
export const KEPT_SALE_REFUSALS: Readonly<Record<string, 'press_again' | 'price_review' | 'original_account' | 'administrator'>> = {
  // Stock moved, or another sale took the receipt number, in the moment of saving: the same request goes through on the next press.
  sale_stock_changed: 'press_again',
  receipt_number_conflict: 'press_again',
  // A price, promotion or the exchange rate changed: the till's review step quotes the order again and frees it.
  sale_pricing_quote_conflict: 'price_review',
  // Another account is signed in. The receipt check answers for that account only, so its "not recorded" says nothing about this sale.
  offline_owner_mismatch: 'original_account',
  offline_owner_required: 'original_account',
  // The request id already belongs to a saved or half saved sale, or the order is an old one that may be the only trace of a real sale.
  sale_incomplete: 'administrator',
  idempotency_conflict: 'administrator',
  money_precision_review_needed: 'administrator',
  sale_created_at_too_old: 'administrator',
}

/**
 * What a failed POST /api/sales means for the frozen order: 'shift' for the cash-shift refusal (the shift gate must re-read), 'customer' when the chosen
 * customer was removed or changed (they must come off the order), 'definitive' for any other answered refusal, 'none' for a kept one and for everything
 * whose outcome is unknown (no answer, a timeout, 408, 429, 5xx). The receipt check still comes first.
 */
export function saleRefusalReleaseKind(error: unknown): 'shift' | 'customer' | 'definitive' | 'none' {
  if (!error || typeof error !== 'object') return 'none'
  const { code, status } = error as { code?: unknown; status?: unknown }
  if (code === 'shift_required_for_cash') return 'shift'
  if (code === 'customer_state_conflict' && status === 409) return 'customer'
  if (typeof status !== 'number' || status < 400 || status >= 500 || status === 408 || status === 429) return 'none'
  return typeof code === 'string' && Object.hasOwn(KEPT_SALE_REFUSALS, code) ? 'none' : 'definitive'
}
