// The discount a cashier may give alone (owner, 27 Dec 2026). The same text stands in cloudflare/src/lib and frontend/src/utils (pinned by a test), so the till asks for an
// administrator exactly when the server would refuse the sale. Counted: what was taken off by hand, on a line and on the whole sale. Not counted: promotions and points,
// which an administrator has set up.
export const DISCOUNT_LIMIT_SETTING = 'pos_discount_admin_percent'
export const DISCOUNT_LIMIT_DEFAULT = 20

/** The limit in percent. 0 is no limit; an unset or unreadable setting is the default. */
export function discountLimitPercent(setting: unknown): number {
  const text = String(setting ?? '').trim()
  const percent = text === '' ? Number.NaN : Number(text)
  return percent >= 0 && percent <= 100 ? percent : DISCOUNT_LIMIT_DEFAULT
}

export type DiscountedLine = { key: string; total_usd: number; manual_discount_usd: number }
export type DiscountOverLimit = { highest: number; sale: number | null; lines: { key: string; percent: number }[] }

/** Half a cent: money is counted in ten-thousandths, so 20% of an odd price may be a hair above 20%. */
const ROUNDING_USD = 0.005

/** The discounts above the limit, or null when there are none. The whole sale counts the line discounts too, so that two small ones do not pass as one large one. */
export function discountOverLimit(lines: readonly DiscountedLine[], saleDiscountUsd: number, limit: number): DiscountOverLimit | null {
  if (!(limit > 0)) return null
  const over = (discount: number, before: number) => discount > 0 && discount - before * limit / 100 > ROUNDING_USD
  const percent = (discount: number, before: number) => Math.min(100, Math.round(discount / before * 10000) / 100)
  const found = lines.filter((line) => over(line.manual_discount_usd, line.total_usd + line.manual_discount_usd))
    .map((line) => ({ key: line.key, percent: percent(line.manual_discount_usd, line.total_usd + line.manual_discount_usd) }))
  const lineDiscounts = lines.reduce((sum, line) => sum + line.manual_discount_usd, 0)
  const before = lines.reduce((sum, line) => sum + line.total_usd, 0) + lineDiscounts
  const all = lineDiscounts + saleDiscountUsd
  const sale = over(all, before) ? percent(all, before) : null
  if (!found.length && sale === null) return null
  return { highest: Math.max(sale ?? 0, ...found.map((line) => line.percent)), sale, lines: found }
}
