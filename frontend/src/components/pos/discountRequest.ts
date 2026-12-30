import type { DiscountRequest } from '../../api/discountRequestTransport.ts'
import { discountCovered, discountForCustomer, discountLimitPercent, discountNeed, discountStillAsAsked, type DiscountAsked, type DiscountedLine } from '../../utils/discountLimit.ts'
import { priceText } from '../../utils/pricing.ts'
import { getCartLineId, quoteSaleCartLines } from './posCore.ts'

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

/** What the till shows about the discount of an order. `needed`: above the limit and not asked for, `changed`: answered with another price that is not in the order yet, `stale`: what
 * was asked for is no longer in the order. */
export type DiscountState = { kind: 'none' | 'needed' | 'open' | 'approved' | 'changed' | 'rejected'; percent: number | null; stale: boolean }

export function discountState(lines: readonly DiscountedLine[] | null, saleDiscountUsd: number, setting: unknown, request: DiscountRequest | null | undefined, customerId: number | null = null): DiscountState {
  const waiting = request && request.status !== 'ended' ? { kind: request.status, percent: request.percent, stale: false } as const : null
  if (!lines) return waiting ?? { kind: 'none', percent: null, stale: false }
  const need = discountNeed(lines, saleDiscountUsd, discountLimitPercent(setting))
  // A request also stays when the till sees no need for it: the price may be below cost, which only the server knows.
  const isForThem = discountForCustomer(request?.customer_id ?? null, customerId)
  const covers = (order: DiscountAsked | null | undefined) => Boolean(order && isForThem && discountStillAsAsked(order, lines, saleDiscountUsd) && (!need || discountCovered(need, order, lines, saleDiscountUsd)))
  if (waiting && request!.answer && !covers(request!.answer.asked)) { if (covers(request!.asked)) return { ...waiting, kind: 'changed' } }
  else if (waiting && covers(request!.answer?.asked ?? request!.asked)) return waiting
  const stands = isForThem && [request?.asked, request?.answer?.asked].some((order) => order && discountStillAsAsked(order, lines, saleDiscountUsd))
  return { kind: need ? 'needed' : 'none', percent: need?.percent ?? null, stale: Boolean(request) && !stands }
}

/** The line that was asked for with its price as it was approved, or at the shop's own price again (null). The till works out the other amounts of the line from these fields. */
export function cartAtPrice<Line extends DiscountCartLine>(cart: readonly Line[], lineKey: string, usd: number | null, rules: Parameters<typeof quoteSaleCartLines>[1], exchangeRate: number): Line[] {
  const change = (fields: (line: Line) => Record<string, unknown>) => cart.map((line) => getCartLineId(line) === lineKey ? { ...line, manual_discount_type: null, manual_discount_value: 0, ...fields(line) } : line)
  const isWholesale = (line: Line) => (line.display_price_mode ?? line.price_mode) === 'wholesale'
  if (usd !== null) return change((line) => ({ selling_price_input_usd: usd, price_mode: 'selling', ...(isWholesale(line) ? { display_price_mode: 'wholesale' } : {}) }))
  const wholesalePrice = (line: Line) => Number((line.pricing_product as Record<string, unknown> | undefined ?? line).wholesale_price_usd) || 0
  const atShopPrice = (mode: 'promotion' | 'selling') => change((line) => line.selling_price_input_usd == null ? {} : { selling_price_input_usd: undefined, price_mode: isWholesale(line) && wholesalePrice(line) > 0 ? 'wholesale' : mode })
  const promoted = atShopPrice('promotion')
  return quoteSaleCartLines(promoted, rules, exchangeRate).get(lineKey)?.product_discount_usd ? promoted : atShopPrice('selling')
}

/** The order as the server reads it to answer: what a sale of it would send, without the payment. The customer goes as a number; the server reads the name. */
export function discountAskBody(order: { cart: readonly DiscountCartLine[]; branchId: number | null; customerId: number | string | null; saleDiscountUsd: number; exchangeRate: number; saleNumber: string }, quotes: ReadonlyMap<string, Quote>, keyOf: (line: DiscountCartLine) => string) {
  return {
    client_request_id: order.saleNumber, money_precision_version: 1, branch_id: order.branchId, customer_id: order.customerId || null, exchange_rate: order.exchangeRate, discount_usd: order.saleDiscountUsd,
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

/** What the till says about the request of an order, with the note of the answer under it. Nothing here tells who asked or why a price needs an OK. */
export function discountStateText({ kind, percent, stale }: DiscountState, request: DiscountRequest | null | undefined, cart: readonly DiscountCartLine[], { t, fmtUSD }: { t: Translate; fmtUSD: (amount: number) => string }): { text: string; note: string } {
  if (kind === 'none') return { text: '', note: '' }
  if (kind === 'needed') return { text: stale ? t('approval_order_changed') || '' : discountTitle(percent, t), note: '' }
  if (kind === 'open') return { text: [t('approval_waiting'), percent === null ? '' : `${percent}%`].filter(Boolean).join(' · '), note: '' }
  if (kind === 'rejected') return { text: request?.why ? (t('approval_rejected_why') || '').replace('{reason}', () => request.why || '') : t('rejected') || '', note: '' }
  const note = request?.answer?.note || ''
  if (kind === 'approved') return { text: (t('approval_given') || '').replace('{name}', () => request?.by || ''), note }
  const { price_usd: price, asked } = request!.answer!, line = asked.lines.find((entry) => entry.asked)
  const about = asked.sale ? t('pos_discount_whole_sale') : cart.length > 1 ? cart.find((entry) => getCartLineId(entry) === line?.key)?.name : ''
  return { text: [about, (t('approval_given_at') || '').replace('{price}', () => priceText(fmtUSD, price))].filter(Boolean).join(' · '), note }
}

const REFUSAL_KEYS: readonly string[] = ['admin_confirmation_required', 'admin_confirmation_refused', 'current_password_rate_limited', 'discount_reason_required', 'discount_approver_unknown', 'discount_ask_prices_updated']

/** The sentence in the window when the server did not take the request. Anything that is not a known answer means that it could not be asked. */
export function discountAskRefusalText(error: unknown, t: Translate): string {
  const code = String((error as { code?: unknown } | null)?.code ?? '')
  return t(code === 'insufficient_stock_for_item' ? 'insufficient_stock_for_item_generic' : REFUSAL_KEYS.includes(code) ? code : 'discount_ask_failed') || code
}
