// How a discount that needed somebody's yes is told to people: in the pop-up and the bell, on the Review page and in Logs. The figures come from
// cloudflare/src/lib/discountApproval.ts (DiscountFacts): one product by the price of one piece; several, and a discount on the whole sale, by their sum.

import { priceText } from './pricing.ts'

export type DiscountOutcome = 'open' | 'approved' | 'used' | 'not_used' | 'rejected' | 'withdrawn' | 'asked_again' | 'expired'
export type DiscountFacts = {
  /** Several products come with their quantities. */
  product: string
  quantity: number
  item_count: number
  whole_sale?: boolean
  price_before_usd: number | null
  price_after_usd: number
  percent: number | null
  /** Missing where the reader may not see it; null for a sale without a customer. */
  customer_name?: string | null
  reason?: string | null
}
export type DiscountWords = { t: (key: string) => string | undefined; fmtUSD: (amount: number) => string }

/** Values go by the name between the braces: { receipt } fills {receipt}. */
const replaceVars = (text: string | undefined, values: Record<string, string>): string => (text || '').replace(/\{(\w+)\}/g, (hole, name: string) => values[name] ?? hole)

/** "$10.00 to $5.00 each". Where the shop has no price there is only the one that was typed. */
export function discountPriceText({ price_before_usd: before, price_after_usd: after, item_count: count, quantity, whole_sale: whole }: DiscountFacts, { t, fmtUSD }: DiscountWords): string {
  const single = count === 1 && !whole, text = (amount: number) => single ? priceText(fmtUSD, amount) : fmtUSD(amount)
  const price = before === null ? text(after) : replaceVars(t('approval_price_change'), { from: text(before), to: text(after) })
  return single && quantity !== 1 ? `${price} ${t('each') || ''}` : price
}

export const discountProductText = ({ product, quantity, item_count: count }: DiscountFacts): string => count === 1 ? `${product} × ${quantity}` : product

export const discountTitleText = (facts: DiscountFacts, words: DiscountWords): string => [
  facts.percent === null ? words.t('approval_needed_price') : replaceVars(words.t(facts.whole_sale ? 'approval_discount_sale' : 'approval_discount'), { percent: String(facts.percent) }), discountPriceText(facts, words),
].join(' · ')

const named = (label: string | undefined, value: string): string => `${label || ''}: ${value}`
export const discountCustomerText = ({ customer_name: name }: DiscountFacts, { t }: DiscountWords): string => name === undefined ? '' : named(t('customer'), name || t('walk_in') || '')

/** What was asked for, for whom and why, in the order somebody needs it who has to answer. */
export const discountLines = (facts: DiscountFacts, words: DiscountWords): string[] => [
  [discountProductText(facts), discountCustomerText(facts, words)].filter(Boolean).join(' · '), ...(facts.reason ? [named(words.t('reason'), facts.reason)] : []),
]

/** The history entry of such a discount as one line; null for any other entry. */
export function discountEntryText(entry: { action?: unknown; entity?: unknown; details?: unknown }, words: DiscountWords): string | null {
  if (entry.entity !== 'discount_request' && entry.action !== 'discount_confirmed') return null
  try {
    const facts = JSON.parse(String(entry.details)) as DiscountFacts & { price_answered_usd?: number; note?: string | null; receipt_number?: string }
    if (typeof facts.product !== 'string') return null
    return [discountTitleText(facts, words), facts.price_answered_usd === undefined ? '' : replaceVars(words.t('approval_given_at'), { price: priceText(words.fmtUSD, facts.price_answered_usd) }), ...discountLines(facts, words),
      facts.note ? named(words.t('note'), facts.note) : '', facts.receipt_number ?? ''].filter(Boolean).join(' · ')
  } catch { return null }
}

/** How a request ended, and the sale it was used for. */
export const discountOutcomeText = (outcome: DiscountOutcome, receiptNumber: string | undefined, { t }: DiscountWords): string =>
  outcome === 'open' || outcome === 'rejected' ? '' : replaceVars(t(`approval_outcome_${outcome}`), { receipt: receiptNumber || '' })

const cents = (value: number): number => Math.round(value * 100) / 100
/** The price and the percentage of an answer follow each other: the one that is typed gives the other. Null while what is typed is no price. */
export function linkedAnswer(typed: { price: string } | { percent: string }, before: number | null): { price: number; percent: number | null } | null {
  const text = ('price' in typed ? typed.price : typed.percent).trim().replace(',', '.'), value = Number(text)
  if (text === '' || !(value >= 0)) return null
  if ('price' in typed) return { price: cents(value), percent: before ? cents((before - value) / before * 100) : null }
  return before && value <= 100 ? { price: cents(before * (1 - value / 100)), percent: value } : null
}
