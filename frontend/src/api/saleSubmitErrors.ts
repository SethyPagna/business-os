// POST /api/sales refusals the till restates from the language pack by their
// stable code (cloudflare/src/routes/sales.ts), so a Khmer screen never shows
// the Worker's English. Pinned by tests/saleSubmitRefusal.test.ts.
//
// This file rides the 'app-api-methods' chunk, which every page loads (the storefront too), so it stays as small as the table allows: a
// code whose pack key IS the code is listed once, below, and not as a repeated `key: 'key'` pair.
//
// Codes restated under their own name:
//  * receipt_number_conflict - another sale minted the same receipt number at the same moment; nothing was recorded and a retry mints afresh.
//  * sale_discount_exceeds_price / sale_discount_exceeds_subtotal - a fixed discount over the item price, or a sale discount over the
//    subtotal (owner, 5 Oct 2026): refused by the Worker on sale create, add-items and amendments, and by the till's own pricing first.
//  * sale_stock_changed - stock moved (a Remove, another till's sale) between the sale's reads and its write: the Worker aborts the whole
//    write, so nothing was recorded and the same checkout can simply be sent again. Not a pricing change.
//  * riel_cash_not_hundreds - riel paid in cash is whole 100-riel notes (owner, 27 Oct 2026): a cash tender row, stated riel change, or any
//    other cash writer refused it. The till marks the field before it asks; this restates the refusal if a stale till still sent it.
//  * sale_payment_rows_mismatch - payment rows that do not add up to the paid total the request states (MONEY-1 review, 4 Nov 2026): the
//    till builds both from one set of rows, so this only answers a stale or foreign client; nothing was recorded.
//  * delivery_contact_missing - the delivery person picked for the sale was deleted before it was saved (409): nothing was recorded; pick another.
//  * shift_required_for_cash - cash needs an open shift today (owner R40, 26 + 27 Nov 2026): the sale, later payment or refund moved cash with no
//    open shift; nothing was recorded. The text names who can reopen a closed shift: its opener or an administrator.
//  * customer_state_conflict - the customer changed (deleted, or made anonymous) between the sale's read and its write (409): nothing was recorded; review the customer.
//  * insufficient_stock_for_item - an item is short of stock (409, before anything was written). The text names the product and what is left from the Worker's params, on every screen,
//    and the received date (or damaged stock) it was picked from when only that ran short. stock_conflict, the same shortage met in the write, names no item.
//  * discount_admin_required - a discount above the shop's limit without an administrator's yes (409, nothing recorded). The till asks first; this answers one whose limit was lowered meanwhile.
//  * invalid_actual_change_total - the change typed at the till is not what is owed (400, nothing recorded). The till says the amounts before it sends; this restates it for an order sent earlier.
// One code uses a different key: sale_created_at_too_old, a queued sale older than the Worker's window (B1-R) refused and kept on the device for the
// owner (server_sale_kept_on_device).
//  * insufficient_payment_for_status - a sale not fully paid for its status (Completed or Awaiting Delivery; 400, nothing recorded): take the rest, or record it as Not Paid.
//    It has its own text because the Sales page's sale_settlement_full_required says "completing".
const SALE_SUBMIT_REFUSAL_OWN_KEY: readonly string[] = [
  'receipt_number_conflict',
  'sale_discount_exceeds_price',
  'sale_discount_exceeds_subtotal',
  'sale_stock_changed',
  'riel_cash_not_hundreds',
  'sale_payment_rows_mismatch',
  'delivery_contact_missing',
  'customer_state_conflict',
  'insufficient_stock_for_item',
  'insufficient_payment_for_status',
  'membership_discount_without_points',
  'membership_points_not_whole_units',
  'membership_discount_above_points_value',
  'invalid_actual_change_total',
]

/**
 * The pack sentence for a coded sale-submit refusal (a thrown API error or a
 * result carrying `code`), or null for anything else, so each checkout path
 * keeps its own localizing for every other error.
 */
/** The shop's rate is not the one the till quoted. The till's review step reads the settings again and quotes the cart anew. */
function saleRateChanged(error: unknown): boolean {
  const refusal = error as { code?: unknown; params?: { exchange_rate?: unknown } | null } | null | undefined
  return refusal?.code === 'sale_pricing_quote_conflict' && Number(refusal.params?.exchange_rate) > 0
}

export function saleSubmitRefusalText(error: unknown, t: (key: string) => string | undefined, options: CashShiftRefusalOptions = {}): string | null {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : null
  if (code === 'shift_required_for_cash') return cashShiftRefusalText(error as CashShiftRefusalFields, t, options)
  // includes() is false for anything that is not one of the listed strings, so a missing or non-string code needs no separate check.
  if (code === 'insufficient_stock_for_item' || code === 'stock_conflict') return insufficientStockText(error, t)
  if (saleRateChanged(error)) return t('sale_mutation_rate_changed') || null
  if (code === 'discount_admin_required') return t(code)?.replace('{limit}', String((error as { params?: { limit?: unknown } }).params?.limit ?? '')) || null
  const key = code === 'sale_created_at_too_old' ? 'server_sale_kept_on_device' : SALE_SUBMIT_REFUSAL_OWN_KEY.includes(code as string) ? code as string : null
  const text = key ? t(key) : null
  return typeof text === 'string' && text.trim() ? text : null
}

/** Names the product and what is left when the Worker's params carry both; otherwise the sentence with no placeholders, so "{product}" is never shown. */
function insufficientStockText(error: unknown, t: (key: string) => string | undefined): string | null {
  const params = (error as { params?: unknown }).params
  const fields = params && typeof params === 'object' && !Array.isArray(params) ? params as { product?: unknown; available?: unknown; received_date?: unknown; stock?: unknown } : {}
  // Picked from one received date, from pieces without one, or from damaged stock: that is what ran short, not the product.
  const source = fields.stock === 'damaged' ? t('damaged') : fields.stock === 'no_received_date' ? t('received_date_not_recorded') : fields.received_date
  const name = typeof fields.product === 'string' ? fields.product.trim() : ''
  const product = name && typeof source === 'string' && source.trim() ? `${name} (${source.trim()})` : name
  const available = typeof fields.available === 'number' && Number.isFinite(fields.available) ? String(fields.available) : ''
  const filled = product && available ? t('insufficient_stock_for_item') : null
  const text = typeof filled === 'string' && filled.trim() ? filled.replaceAll('{product}', product).replaceAll('{available}', available) : t('insufficient_stock_for_item_generic')
  return typeof text === 'string' && text.trim() ? text : null
}

/** The pack sentence for an opener who still holds an earlier day's open shift ("Close your shift from 28/11/2026 first"), or null when the day is unknown. */
export function shiftMustCloseText(businessDate: unknown, t: (key: string) => string | undefined): string | null {
  const day = String(businessDate ?? '').match(/^(\d{4})-(\d{2})-(\d{2})/)
  const title = t('shift_must_close_title')
  if (!day || typeof title !== 'string' || !title.trim()) return null
  return title.replaceAll('{date}', `${day[3]}/${day[2]}/${day[1]}`)
}

type CashShiftRefusalFields ={ shift_state?: unknown; direction?: unknown; who?: unknown; opener_name?: unknown }

/** `canOpen` is false for an account with no shift access (a returns-only role): it is told who to ask, never to open a shift itself. */
export type CashShiftRefusalOptions = { canOpen?: boolean }

/** The pack sentence for the Worker's shift_required_for_cash refusal: what is missing, then who may reopen a closed shift. */
export function cashShiftRefusalText(refusal: CashShiftRefusalFields, t: (key: string) => string | undefined, options: CashShiftRefusalOptions = {}): string | null {
  const give = refusal.direction === 'out'
  const closed = refusal.shift_state === 'closed'
  if (!closed && options.canOpen === false) {
    const askToOpen = t('shift_open_ask_cashier')
    if (typeof askToOpen === 'string' && askToOpen.trim()) return askToOpen
  }
  const askReopen = closed && refusal.who === 'ask_reopen'
  const first = t(askReopen ? 'shift_closed_plain' : closed ? (give ? 'shift_closed_for_refund' : 'shift_closed_for_cash') : give ? 'shift_required_for_refund' : 'shift_required_for_cash')
  if (typeof first !== 'string' || !first.trim()) return null
  if (!askReopen) return first
  const name = typeof refusal.opener_name === 'string' ? refusal.opener_name.trim() : ''
  const ask = name ? t('shift_reopen_ask')?.replace('{name}', name) : t('shift_reopen_ask_admin')
  return ask ? `${first} ${ask}` : first
}
