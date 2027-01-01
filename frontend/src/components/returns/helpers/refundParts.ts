// How a refund is paid back, on the page: the first line, the check before saving and what is sent. The Worker checks the same
// (cloudflare/src/lib/refundParts.ts); tests/refundParts.test.ts runs both over the same cases.
import { buildSettlementPayload, canonicalSettlementMethod, paymentMethodIdentity, settlementRowsIssue, settlementTotals, type SettlementRow } from '../../sales/saleSettlement.ts'
import { changeMatchesOverpay } from '../../../utils/changeMatches.ts'
import { isCashPaymentMethod, type PaymentMethodKindMap } from '../../../utils/paymentMethodKind.ts'
import { rielCashFloor } from '../../../utils/saleStatusResolution.ts'
import { refundPartList, type RefundPart } from './refundPartsText.ts'

export type RefundDue = { dueUsd: number; /** Riel per dollar of the sale. */ rate: number }
export type RefundMethods = { configured: readonly string[]; kinds: PaymentMethodKindMap }
/** The Worker takes no more (RETURN_EXCHANGE_MAX_TENDER_ROWS in lib/returnExchangeIntent.ts). */
export const MAX_REFUND_ROWS = 11

const rielFor = (usd: number, rate: number, method: string, kinds: PaymentMethodKindMap): number =>
  isCashPaymentMethod(method, kinds) ? rielCashFloor(usd * rate) : Math.max(0, Math.floor(usd * rate + 1e-6))

/** The methods a sale was paid with; what pays for an exchange (refund credit) is no method the customer used. */
export function salePaidParts(sale: { payment_details?: unknown; payment_method?: unknown }): RefundPart[] {
  let details: unknown = sale.payment_details
  if (typeof details === 'string') {
    try { details = JSON.parse(details) } catch { details = null }
  }
  const named = refundPartList(Array.isArray(details) ? details.filter((row) => row?.refund_credit !== true) : null)?.filter((part) => part.method) ?? []
  return named.length ? named : String(sale.payment_method ?? '').split('+').map((method) => ({ method: method.trim(), amount_usd: 0, amount_khr: 0 })).filter((part) => part.method)
}

/** One line with all of it, by the method most of the money came in with, in riel when that method took only riel. */
export function initialRefundRows(due: RefundDue, paid: readonly RefundPart[], { configured, kinds }: RefundMethods): SettlementRow[] {
  if (!(due.dueUsd > 0)) return []
  const worth = (part: RefundPart) => part.amount_usd + part.amount_khr / due.rate
  const usable = paid.filter((part) => configured.some((method) => paymentMethodIdentity(method) === paymentMethodIdentity(part.method)))
  const main = usable.reduce<RefundPart | null>((best, part) => best && worth(best) >= worth(part) ? best : part, null)
  const method = main ? canonicalSettlementMethod(main.method, configured) : configured[0] ?? ''
  const khr = main && main.amount_khr > 0 && !(main.amount_usd > 0) ? rielFor(due.dueUsd, due.rate, method, kinds) : 0
  return [{ id: 'settlement-new', method, usd: khr > 0 ? '' : due.dueUsd.toFixed(2), khr: khr > 0 ? String(khr) : '' }]
}

const filled = (rows: readonly SettlementRow[]) => rows.filter((row) => Number(row.usd) !== 0 || Number(row.khr) !== 0)

/** The parts as they are sent. An empty list says that nothing is paid back. */
export function refundPartsBody(rows: readonly SettlementRow[], configured: readonly string[]): RefundPart[] {
  return (buildSettlementPayload(filled(rows), configured)?.payment_details ?? []).map(({ method, amount_usd, amount_khr }) => ({ method, amount_usd, amount_khr }))
}

/** Dollars still to pay back (negative: too much), and whether the parts are accepted: with riel, less than one 100 riel note may be left. */
export function refundBalance(rows: readonly SettlementRow[], due: RefundDue): { leftUsd: number; matches: boolean } {
  const totals = settlementTotals(rows, due.rate)
  let matches = false
  try {
    matches = changeMatchesOverpay({ usd: totals.amountPaidUsd, khr: totals.amountPaidKhr, paidUsd: due.dueUsd, paidKhr: 0, totalUsd: 0, exchangeRate: due.rate, changeExchangeRate: due.rate })
  } catch { /* an amount that is no amount does not match */ }
  return { leftUsd: due.dueUsd - totals.paidEquivalentUsd, matches }
}

export type RefundIssue = 'method' | 'amount' | 'riel_cash' | 'total' | null
export function refundPartsIssue(rows: readonly SettlementRow[], due: RefundDue, { configured, kinds }: RefundMethods): RefundIssue {
  const used = filled(rows)
  if (used.length > MAX_REFUND_ROWS) return 'amount'
  return (used.length ? settlementRowsIssue(used, configured, false, kinds) : null) ?? (refundBalance(used, due).matches ? null : 'total')
}

/** The code the Worker refuses the same thing with; the texts are in the language packs under these names. */
export const refundIssueCode = (issue: Exclude<RefundIssue, null>): string => ({
  method: 'return_refund_method', amount: 'return_refund_parts_invalid', riel_cash: 'riel_cash_not_hundreds', total: 'return_refund_parts_total',
})[issue]

/** One tap into riel: what is left goes to the empty or last line; when nothing is left and one line holds it all in dollars, that line turns into riel. */
export function refundInRiel(rows: readonly SettlementRow[], due: RefundDue, kinds: PaymentMethodKindMap): { khr: number; rows: SettlementRow[] } | null {
  const { leftUsd, matches } = refundBalance(rows, due)
  const whole = matches && rows.length === 1 && Number(rows[0].usd) > 0 && !(Number(rows[0].khr) > 0)
  const row = whole ? rows[0] : rows.find((entry) => !(Number(entry.usd) > 0) && !(Number(entry.khr) > 0)) ?? rows[rows.length - 1]
  if (!row || (!whole && (matches || leftUsd <= 0))) return null
  const khr = rielFor(whole ? due.dueUsd : leftUsd, due.rate, row.method, kinds)
  return khr > 0 ? { khr, rows: rows.map((entry) => entry === row ? { ...entry, usd: whole ? '' : entry.usd, khr: String((Number(entry.khr) || 0) + khr) } : entry) } : null
}
