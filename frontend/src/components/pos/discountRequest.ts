import type { DiscountRequest } from '../../api/discountRequestTransport.ts'
import { discountCovered, discountLimitPercent, discountNeed, discountStillAsAsked, type DiscountedLine } from '../../utils/discountLimit.ts'

export type Translate = (key: string) => string | undefined
type Quote = { client_line_key: string; pricing_source: string; pricing_quote: unknown; total_usd: number; off_by_hand_usd: number }
export type DiscountCartLine = Record<string, unknown> & { id: string | number; quantity: number }

/** The cart as the limit reads it. A till without prices yet knows nothing: null. */
export function cartDiscountLines(cart: readonly DiscountCartLine[], quotes: ReadonlyMap<string, Quote> | null, keyOf: (line: DiscountCartLine) => string): DiscountedLine[] | null {
  if (!quotes || quotes.size !== cart.length) return null
  return cart.map((line) => {
    const quote = quotes.get(keyOf(line))!
    return { key: quote.client_line_key, product_id: Number(line.id), quantity: Number(line.quantity), total_usd: quote.total_usd, off_by_hand_usd: quote.off_by_hand_usd }
  })
}

/** What the till shows about the discount of an order. `needed`: above the limit and not asked for, `stale`: what was asked for is no longer in the order. */
export type DiscountState = { kind: 'none' | 'needed' | 'open' | 'approved' | 'rejected'; percent: number | null; stale: boolean }

export function discountState(lines: readonly DiscountedLine[] | null, saleDiscountUsd: number, setting: unknown, request: DiscountRequest | null | undefined): DiscountState {
  const waiting = request && request.status !== 'ended' ? { kind: request.status, percent: request.percent, stale: false } as const : null
  if (!lines) return waiting ?? { kind: 'none', percent: null, stale: false }
  const need = discountNeed(lines, saleDiscountUsd, discountLimitPercent(setting))
  const stands = Boolean(request?.asked && discountStillAsAsked(request.asked, lines, saleDiscountUsd))
  // A request also stays when the till sees no need for it: the price may be below cost, which only the server knows.
  if (waiting && stands && (!need || discountCovered(need, request!.asked!, lines, saleDiscountUsd))) return waiting
  return { kind: need ? 'needed' : 'none', percent: need?.percent ?? null, stale: Boolean(request) && !stands }
}

/** The order as the server reads it to answer: what a sale of it would send, without the customer and the payment. */
export function discountAskBody(order: { cart: readonly DiscountCartLine[]; branchId: number | null; saleDiscountUsd: number; exchangeRate: number; saleNumber: string }, quotes: ReadonlyMap<string, Quote>, keyOf: (line: DiscountCartLine) => string) {
  return {
    client_request_id: order.saleNumber, money_precision_version: 1, branch_id: order.branchId, exchange_rate: order.exchangeRate, discount_usd: order.saleDiscountUsd,
    items: order.cart.map((line) => {
      const quote = quotes.get(keyOf(line))!
      return {
        id: line.id, name: line.name, quantity: line.quantity, branch_id: line.branch_id || null, client_line_key: quote.client_line_key, pricing_source: quote.pricing_source, pricing_quote: quote.pricing_quote,
        manual_discount_type: line.manual_discount_type || null, manual_discount_value: line.manual_discount_value || 0, ...typedPriceFields(line),
        batch_id: line.batch_id || null, unlotted_stock: line.unlotted_stock === true, damaged_lot_id: line.damaged_lot_id || null,
      }
    }),
  }
}

/** A price typed over the shown one, and whether the line shows the wholesale price: a typed price is compared with the price the line would show. */
export function typedPriceFields(line: Record<string, unknown>): { selling_price_input_usd?: unknown; display_price_mode?: unknown } {
  if (line.selling_price_input_usd === undefined) return {}
  return { selling_price_input_usd: line.selling_price_input_usd, ...(line.display_price_mode ? { display_price_mode: line.display_price_mode } : {}) }
}

export const discountTitle = (percent: number | null, t: Translate): string =>
  percent === null ? t('approval_needed_price') || '' : (t('approval_needed_discount') || '').replace('{percent}', String(percent))

const REFUSAL_KEYS: readonly string[] = ['admin_confirmation_required', 'admin_confirmation_refused', 'current_password_rate_limited', 'discount_reason_required', 'discount_approver_unknown', 'discount_ask_prices_updated']

/** The sentence in the window when the server did not take the request. Anything that is not a known answer means that it could not be asked. */
export function discountAskRefusalText(error: unknown, t: Translate): string {
  const code = String((error as { code?: unknown } | null)?.code ?? '')
  return t(code === 'insufficient_stock_for_item' ? 'insufficient_stock_for_item_generic' : REFUSAL_KEYS.includes(code) ? code : 'discount_ask_failed') || code
}
