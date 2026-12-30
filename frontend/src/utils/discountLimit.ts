// The discount a cashier may give alone (owner, 27 and 28 Dec 2026). The same text stands in cloudflare/src/lib and frontend/src/utils (pinned by a test), so the till asks for
// an OK exactly when the server would refuse the sale. Counted: what was taken off by hand, on a line (a percentage, an amount, a lower price typed) and on the whole sale. Not
// counted: promotions and points, which an administrator has set up. The server also knows what a line cost the shop; the till does not and never says so.
export const DISCOUNT_LIMIT_SETTING = 'pos_discount_admin_percent'
/** What the text in Settings calls usual, and what a value that cannot be read counts as. */
export const DISCOUNT_LIMIT_DEFAULT = 20

/** The limit in percent. 0 is no limit, and so is a box that is empty or was never filled in: a shop turns the rule on itself. */
export function discountLimitPercent(setting: unknown): number {
  const text = String(setting ?? '').trim()
  if (text === '') return 0
  const percent = Number(text)
  return percent >= 0 && percent <= 100 ? percent : DISCOUNT_LIMIT_DEFAULT
}

/** `no_shop_price`: a price was given by hand where the shop has set none, so there is nothing it could be off from. `cost_usd` is what the whole line cost the shop, and only
 * the server knows it. */
export type DiscountedLine = { key: string; product_id: number; quantity: number; total_usd: number; off_by_hand_usd: number; no_shop_price?: boolean; cost_usd?: number | null }

/** Whether the price of a line is the seller's own. Only such a price can need an OK: what the shop itself has set never does. */
export const pricedByHand = (line: DiscountedLine): boolean => line.off_by_hand_usd > 0 || line.no_shop_price === true

/** What one piece cost the shop in dollars, or null when that is not known: 0 and an empty box are no cost, and one that is kept in riel only counts at the rate of the sale. */
export function knownCostUsd(row: { cost_price_usd?: unknown; cost_price_khr?: unknown } | null | undefined, exchangeRate: number): number | null {
  const usd = Number(row?.cost_price_usd), khr = Number(row?.cost_price_khr)
  if (usd > 0) return usd
  return khr > 0 && exchangeRate > 0 ? Math.round(khr / exchangeRate * 10000) / 10000 : null
}

/** What needs an OK: lines, the discount on the whole sale, or both. `percent` is null when a price is only below cost. */
export type DiscountNeed = {
  percent: number | null
  below_cost: boolean
  sale: { percent: number | null; below_cost: boolean } | null
  lines: { key: string; percent: number | null; below_cost: boolean }[]
}

/** Half a cent: money is counted in ten-thousandths, so 20% of an odd price may be a hair above 20%. */
const ROUNDING_USD = 0.005

/** The discounts that need an OK, or null when there are none. The whole sale counts the line discounts too, so that two small ones do not pass as one large one. */
export function discountNeed(lines: readonly DiscountedLine[], saleDiscountUsd: number, limit: number): DiscountNeed | null {
  if (!(limit > 0)) return null
  const percentOver = (off: number, before: number) => off > 0 && off - before * limit / 100 > ROUNDING_USD ? Math.min(100, Math.round(off / before * 10000) / 100) : null
  const isBelowCost = (line: DiscountedLine, paid: number) => Number(line.cost_usd) > 0 && Number(line.cost_usd) - paid > ROUNDING_USD
  const found = lines.filter(pricedByHand)
    .map((line) => ({ key: line.key, percent: percentOver(line.off_by_hand_usd, line.total_usd + line.off_by_hand_usd), below_cost: isBelowCost(line, line.total_usd) }))
    .filter((line) => line.percent !== null || line.below_cost)
  const off = lines.reduce((sum, line) => sum + line.off_by_hand_usd, 0)
  const total = lines.reduce((sum, line) => sum + line.total_usd, 0)
  // Without a discount on the whole sale its percentage is an average of the lines, never above the highest of them.
  const salePercent = saleDiscountUsd > 0 ? percentOver(off + saleDiscountUsd, total + off) : null
  const saleBelowCost = saleDiscountUsd > 0 && lines.some((line) => isBelowCost(line, total > 0 ? line.total_usd * (1 - saleDiscountUsd / total) : 0))
  const sale = salePercent !== null || saleBelowCost ? { percent: salePercent, below_cost: saleBelowCost } : null
  if (!found.length && !sale) return null
  const percents = [salePercent, ...found.map((line) => line.percent)].filter((percent) => percent !== null)
  return { percent: percents.length ? Math.max(...percents) : null, below_cost: saleBelowCost || found.some((line) => line.below_cost), sale, lines: found }
}

/** The order an OK was asked for: every line as it stood, on which of them something was taken off by hand, and whether something was taken off the whole sale. The till gets
 * this back, so it never says which of them is below its cost. */
export type DiscountAsked = { lines: { key: string; product_id: number; quantity: number; total_usd: number; asked: boolean }[]; sale: boolean; discount_usd: number }

export function discountAsked(lines: readonly DiscountedLine[], saleDiscountUsd: number): DiscountAsked {
  return { lines: lines.map((line) => ({ key: line.key, product_id: line.product_id, quantity: line.quantity, total_usd: line.total_usd, asked: pricedByHand(line) })), sale: saleDiscountUsd > 0, discount_usd: saleDiscountUsd }
}

const sameLine = (asked: DiscountAsked['lines'][number], line: DiscountedLine | undefined) =>
  !!line && line.product_id === asked.product_id && line.quantity === asked.quantity && line.total_usd === asked.total_usd

/** Whether what the OK was asked for still stands in the order. An OK for the whole sale is about every line; an OK for a line is about that line alone. */
export function discountStillAsAsked(asked: DiscountAsked, lines: readonly DiscountedLine[], saleDiscountUsd: number): boolean {
  const now = new Map(lines.map((line) => [line.key, line]))
  if (asked.sale && (asked.discount_usd !== saleDiscountUsd || asked.lines.length !== lines.length)) return false
  return asked.lines.every((line) => (!asked.sale && !line.asked) || sameLine(line, now.get(line.key)))
}

/** An OK for a customer is for that customer only. One that was asked for nobody in particular still holds when a customer is added. */
export const discountForCustomer = (askedFor: number | null, customerId: number | null): boolean => askedFor === null || askedFor === customerId

/** Whether an OK covers everything in the order that needs one now. */
export function discountCovered(need: DiscountNeed, asked: DiscountAsked, lines: readonly DiscountedLine[], saleDiscountUsd: number): boolean {
  const given = new Set(asked.lines.filter((line) => line.asked).map((line) => line.key))
  return discountStillAsAsked(asked, lines, saleDiscountUsd) && (!need.sale || asked.sale) && need.lines.every((line) => given.has(line.key))
}
