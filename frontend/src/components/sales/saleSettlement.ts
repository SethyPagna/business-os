import { saleOutstandingUsd } from '../../utils/saleStatusResolution.ts'
import { rielCashFieldInvalid, type PaymentMethodKindMap } from '../../utils/paymentMethodKind.ts'

export type SettlementPaymentInput = {
  method?: string | null
  amount_usd?: number | string | null
  amount_khr?: number | string | null
  refund_credit?: unknown
}

export type SettlementRow = {
  id: string
  method: string
  usd: string
  khr: string
  /**
   * An exchange's refund credit (not money the customer handed over). It is locked in every payment form, payment
   * corrections included, and sent back exactly as stored; its method may no longer be an active payment method.
   */
  refundCredit?: true
}

export type SettlementPayload = {
  payment_details: Array<{ method: string; amount_usd: number; amount_khr: number; refund_credit?: true }>
}

export function advanceSettlementReviewVersion<T extends { expectedUpdatedAt: string }>(
  review: T,
  mutationResult: unknown,
): T {
  if (!mutationResult || typeof mutationResult !== 'object') return review
  const result = mutationResult as { statusUpdatedAt?: unknown }
  const updatedAt = typeof result.statusUpdatedAt === 'string' ? result.statusUpdatedAt.trim() : ''
  return updatedAt ? { ...review, expectedUpdatedAt: updatedAt } : review
}

const RETIRED_METHODS = new Set(['pi pay', 'transfer'])

function amount(value: unknown): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function roundUsd(value: number): number {
  return Math.round((value + Number.EPSILON) * 10000) / 10000
}

function roundLegacyKhr(value: number): number {
  return Math.round((value + Number.EPSILON) * 10000) / 10000
}

export function paymentMethodIdentity(value: unknown): string {
  return String(value ?? '').trim().toLocaleLowerCase()
}

export function configuredSettlementMethods(raw: unknown): string[] {
  let values: unknown = raw
  if (typeof raw === 'string') {
    try { values = JSON.parse(raw) } catch { return [] }
  }
  const source = Array.isArray(values) ? values : []
  const seen = new Set<string>()
  return source
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter((value) => {
      const key = paymentMethodIdentity(value)
      if (!key || RETIRED_METHODS.has(key) || seen.has(key)) return false
      seen.add(key)
      return true
    })
}

/** A row the request adds (not a recorded row it repeats) whose riel is paid in cash and is not whole 100-riel notes. */
export function settlementRowRielCashInvalid(row: SettlementRow, replaceRecorded = false, kinds: PaymentMethodKindMap = {}): boolean {
  const recorded = row.refundCredit === true || (row.id.startsWith('recorded-') && !replaceRecorded)
  return !recorded && rielCashFieldInvalid(row.method, row.khr, kinds)
}

export function settlementRowsIssue(rows: readonly SettlementRow[], configured: readonly string[], replaceRecorded = false, kinds: PaymentMethodKindMap = {}): 'method' | 'amount' | 'riel_cash' | null {
  for (const row of rows) {
    // A refund credit row is always checked as recorded: its stored method and 4-decimal amounts are kept as they are.
    const recorded = row.refundCredit === true || (row.id.startsWith('recorded-') && !replaceRecorded)
    if (!recorded && !configured.some((method) => paymentMethodIdentity(method) === paymentMethodIdentity(row.method))) return 'method'
    const usd = row.usd.trim() === '' ? 0 : Number(row.usd)
    const khr = row.khr.trim() === '' ? 0 : Number(row.khr)
    const usdUnits = Math.round(usd * 100)
    const hasCentPrecision = Math.abs(usd * 100 - usdUnits) < 0.000001
    const validKhrPrecision = recorded
      ? Math.abs(khr - roundLegacyKhr(khr)) <= 0.0000001
      : Number.isInteger(khr)
    if (!Number.isFinite(usd) || !Number.isFinite(khr) || usd < 0 || khr < 0 || !validKhrPrecision || (!recorded && !hasCentPrecision) || (usd <= 0 && khr <= 0)) return 'amount'
  }
  // Riel paid in cash is whole 100-riel notes (owner, 27 Oct 2026); the Worker asks the same rows (lib/paymentSettlement.ts).
  if (rows.some((row) => settlementRowRielCashInvalid(row, replaceRecorded, kinds))) return 'riel_cash'
  return rows.length ? null : 'amount'
}

export function createSettlementRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  return `sale-settlement-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function canonicalSettlementMethod(method: unknown, configured: readonly string[]): string {
  const value = String(method ?? '').trim()
  const key = paymentMethodIdentity(value)
  return configured.find((candidate) => paymentMethodIdentity(candidate) === key) || value
}

export function parseSettlementDetails(raw: unknown): SettlementPaymentInput[] {
  let values: unknown = raw
  if (typeof raw === 'string' && raw.trim()) {
    try { values = JSON.parse(raw) } catch { values = [] }
  }
  if (!Array.isArray(values)) return []
  return values
    .map((entry) => entry && typeof entry === 'object' ? entry as SettlementPaymentInput : null)
    .filter((entry): entry is SettlementPaymentInput => !!entry)
    .filter((entry) => String(entry.method || '').trim() && (amount(entry.amount_usd) > 0 || amount(entry.amount_khr) > 0))
}

export function recordedSettlementIssue(input: {
  paymentDetails: unknown
  paymentMethod?: unknown
  amountPaidUsd?: unknown
  amountPaidKhr?: unknown
}): 'malformed' | 'mismatch' | 'allocation' | null {
  const raw = input.paymentDetails
  if (raw == null || raw === '') {
    const hasPaid = amount(input.amountPaidUsd) > 0 || amount(input.amountPaidKhr) > 0
    const summary = String(input.paymentMethod || '').trim()
    return hasPaid && /[+,/]/.test(summary) ? 'allocation' : null
  }
  let parsed: unknown = raw
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw) } catch { return 'malformed' }
  }
  if (!Array.isArray(parsed) || parsed.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry))) return 'malformed'
  const invalidLine = parsed.some((entry) => {
    const row = entry as SettlementPaymentInput
    const usd = row.amount_usd == null || row.amount_usd === '' ? 0 : Number(row.amount_usd)
    const khr = row.amount_khr == null || row.amount_khr === '' ? 0 : Number(row.amount_khr)
    return !String(row.method || '').trim()
      || !Number.isFinite(usd)
      || !Number.isFinite(khr)
      || usd < 0
      || khr < 0
      || Math.abs(khr - roundLegacyKhr(khr)) > 0.0000001
      || (usd <= 0 && khr <= 0)
  })
  if (invalidLine) return 'malformed'
  const details = parseSettlementDetails(parsed)
  const detailUsd = roundUsd(details.reduce((sum, row) => sum + amount(row.amount_usd), 0))
  const detailKhr = roundLegacyKhr(details.reduce((sum, row) => sum + amount(row.amount_khr), 0))
  return detailUsd !== roundUsd(amount(input.amountPaidUsd))
    || detailKhr !== roundLegacyKhr(amount(input.amountPaidKhr))
    ? 'mismatch'
    : null
}

export function settlementTotals(rows: readonly SettlementRow[], exchangeRate: number) {
  const amountPaidUsd = roundUsd(rows.reduce((sum, row) => sum + amount(row.usd), 0))
  const amountPaidKhr = roundLegacyKhr(rows.reduce((sum, row) => sum + amount(row.khr), 0))
  const rate = Number.isFinite(exchangeRate) && exchangeRate > 0 ? exchangeRate : 4100
  return {
    amountPaidUsd,
    amountPaidKhr,
    paidEquivalentUsd: amountPaidUsd + amountPaidKhr / rate,
  }
}

/**
 * What the settlement rows still leave owed on the sale: the kernel's one
 * definition of paid (covered within half a cent, exact integer units) read
 * as an amount, on the same money basis the Worker's settlement uses. The
 * completion gate, the pay-in-full prefill and the editor's Outstanding row
 * all read this, so none of them can call short a tender the Worker's
 * settlement accepts. Money that cannot be read owes the whole total.
 */
export function settlementOutstandingUsd(rows: readonly SettlementRow[], sale: {
  totalUsd: number
  exchangeRate: number
  moneyPrecisionVersion: 0 | 1
}): number {
  const totals = settlementTotals(rows, sale.exchangeRate)
  try {
    return saleOutstandingUsd({
      paidUsd: totals.amountPaidUsd,
      paidKhr: totals.amountPaidKhr,
      totalUsd: sale.totalUsd,
      exchangeRate: sale.exchangeRate,
      moneyPrecisionVersion: sale.moneyPrecisionVersion,
    })
  } catch {
    return Math.max(0, Number(sale.totalUsd) || 0)
  }
}

type SettledSale = Parameters<typeof settlementOutstandingUsd>[1]

/** The dollars the rows still leave, as a payment field shows them: rounded UP to a cent, '' when nothing is left. */
function restText(rows: readonly SettlementRow[], sale: SettledSale): string {
  const rest = Math.ceil(settlementOutstandingUsd(rows, sale) * 100 - Number.EPSILON) / 100
  return rest > 0 ? rest.toFixed(2) : ''
}

/**
 * A tap on a payment method. The rest that was filled in and not touched moves to that method, so one tap pays it by bank; otherwise a row is added
 * with what is still left. Before, the tap added an empty row beside the filled one, and the whole total was typed there on top of money already received.
 */
export function rowsWithMethod(rows: readonly SettlementRow[], method: string, sale: SettledSale, newId: string): SettlementRow[] {
  const filled = rows.find((row) => row.id === 'settlement-new')
  if (filled && filled.usd && !filled.khr && filled.usd === restText(rows.filter((row) => row !== filled), sale)) {
    return rows.map((row) => row === filled ? { ...row, method } : row)
  }
  return [...rows, { id: newId, method, usd: restText(rows, sale), khr: '' }]
}

export function initialSettlementRows(input: {
  paymentDetails: unknown
  paymentMethod?: unknown
  amountPaidUsd?: unknown
  amountPaidKhr?: unknown
  totalUsd: number
  exchangeRate: number
  moneyPrecisionVersion: 0 | 1
  configuredMethods: readonly string[]
}): SettlementRow[] {
  const details = parseSettlementDetails(input.paymentDetails)
  const existing = details.length
    ? details
    : (amount(input.amountPaidUsd) > 0 || amount(input.amountPaidKhr) > 0)
      ? [{ method: String(input.paymentMethod || input.configuredMethods[0] || 'Cash'), amount_usd: amount(input.amountPaidUsd), amount_khr: amount(input.amountPaidKhr) }]
      : []
  const rows: SettlementRow[] = existing.map((detail, index) => {
    const refundCredit = detail.refund_credit === true
    return {
      id: `recorded-${index}`,
      // A refund credit keeps its stored method even when that method is no longer configured.
      method: refundCredit ? String(detail.method).trim() : canonicalSettlementMethod(detail.method, input.configuredMethods) || input.configuredMethods[0] || '',
      usd: amount(detail.amount_usd) > 0 ? String(amount(detail.amount_usd)) : '',
      khr: amount(detail.amount_khr) > 0 ? String(roundLegacyKhr(amount(detail.amount_khr))) : '',
      ...(refundCredit ? { refundCredit: true as const } : {}),
    }
  })
  // A tender inside the half-cent band owes nothing, so it gets no "$0.01"
  // row; a real shortfall is prefilled rounded UP to a whole cent.
  const rest = restText(rows, input)
  if (rest || rows.length === 0) {
    rows.push({ id: 'settlement-new', method: input.configuredMethods[0] || '', usd: rest, khr: '' })
  }
  return rows
}

export function buildSettlementPayload(rows: readonly SettlementRow[], configured: readonly string[], replaceRecorded = false): SettlementPayload | null {
  const details = rows
    .map((row) => row.refundCredit === true
      // Sent exactly as stored (method, 4-decimal amounts, flag): the Worker matches it to the recorded credit row.
      ? { method: row.method, amount_usd: roundUsd(amount(row.usd)), amount_khr: roundLegacyKhr(amount(row.khr)), refund_credit: true as const }
      : {
        method: canonicalSettlementMethod(row.method, configured),
        amount_usd: row.id.startsWith('recorded-') && !replaceRecorded ? roundUsd(amount(row.usd)) : Math.round((amount(row.usd) + Number.EPSILON) * 100) / 100,
        amount_khr: row.id.startsWith('recorded-') && !replaceRecorded ? roundLegacyKhr(amount(row.khr)) : Math.round(amount(row.khr)),
      })
    .filter((row) => row.method && (row.amount_usd > 0 || row.amount_khr > 0))
  if (!details.length) return null
  return {
    payment_details: details,
  }
}

export function settlementRowsEqual(left: readonly SettlementRow[], right: readonly SettlementRow[]): boolean {
  const comparable = (rows: readonly SettlementRow[]) => rows.map(({ method, usd, khr, refundCredit }) => ({ method, usd, khr, refundCredit: refundCredit === true }))
  return JSON.stringify(comparable(left)) === JSON.stringify(comparable(right))
}
