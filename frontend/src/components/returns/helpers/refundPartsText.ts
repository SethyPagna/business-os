// The stored list of how a refund was paid back (returns.refund_payments), read and worded. Apart from refundParts.ts so the lists, the export and the
// receipt do not load the payment editor's rules.
export type RefundPart = { method: string; amount_usd: number; amount_khr: number }
/** One return the Worker asks the methods for: 409 return_refund_amount_changed. */
export type RefundAsked = { id: number; return_number: string | null; due_usd: number; was_usd: number; exchange_rate: number }
type Money = (value: number) => string

export function refundPartList(raw: unknown): RefundPart[] | null {
  let values = raw
  if (typeof raw === 'string') {
    try { values = JSON.parse(raw) } catch { return null }
  }
  if (!Array.isArray(values)) return null
  return values.filter((row) => row && typeof row === 'object').map((row) => ({
    method: String(row.method ?? '').trim(), amount_usd: Number(row.amount_usd) || 0, amount_khr: Number(row.amount_khr) || 0,
  }))
}

/** The methods stored on a return; null when it names none (recorded before they were asked). */
export const storedRefundParts = (raw: unknown): RefundPart[] | null => typeof raw === 'string' ? refundPartList(raw) : null

/** The amount of one part: "$5.00", "30,600៛" or both. */
export const refundPartAmount = (part: RefundPart, fmtUSD: Money, fmtKHR: Money): string =>
  [part.amount_usd ? fmtUSD(part.amount_usd) : '', part.amount_khr ? fmtKHR(part.amount_khr) : ''].filter(Boolean).join(' + ')

/** "$5.00 (ABA) + 30,600៛ (Cash)", as Telegram says it; '' when nothing was paid back or no method is named. */
export function refundPartsText(parts: readonly RefundPart[] | null, fmtUSD: Money, fmtKHR: Money): string {
  return (parts ?? []).filter((part) => part.amount_usd || part.amount_khr).map((part) => `${refundPartAmount(part, fmtUSD, fmtKHR)} (${part.method})`).join(' + ')
}

/** "ABA + Cash", for a list row. */
export const refundMethodNames = (parts: readonly RefundPart[] | null): string => [...new Set((parts ?? []).map((part) => part.method))].join(' + ')

/** The returns a refused save asks the methods for, or null for any other error. */
export function refundsAsked(error: unknown): RefundAsked[] | null {
  const { code, refunds } = (error && typeof error === 'object' ? error : {}) as { code?: unknown; refunds?: unknown }
  if (code !== 'return_refund_amount_changed' || !Array.isArray(refunds)) return null
  const asked = refunds.map((row) => ({ id: Number(row?.id), return_number: row?.return_number ?? null, due_usd: Number(row?.due_usd), was_usd: Number(row?.was_usd) || 0, exchange_rate: Number(row?.exchange_rate) }))
  return asked.length && asked.every((row) => row.id > 0 && row.due_usd >= 0 && row.exchange_rate > 0) ? asked : null
}
