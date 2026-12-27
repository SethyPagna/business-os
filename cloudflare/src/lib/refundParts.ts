// How a refund was paid back (owner, 27 Dec 2026; migration 0345): the methods and their amounts, checked against what is due and turned into the columns
// that are stored. Riel counts at the rate of the sale. The sum rule is the till's own for change (lib/nativeSaleChange.ts): dollars to half a cent, and less
// than one 100-riel note may be left over once riel is paid. The page applies the same rules.
import { NativeSaleChangeValidationError, planNativeSaleChange } from './nativeSaleChange'
import { isCashPaymentMethod, parseConfiguredMethods, parsePaymentMethodKinds, paymentMethodKey, type PaymentMethodKindMap } from './paymentMethodRegistry'
import type { RefundPartInput } from './returnExchangeIntent'
import { RIEL_CASH_NOT_HUNDREDS, rielCashRowRefused } from './saleStatusResolution'

export type RefundPart = RefundPartInput & {
  /** What the method was when it was written: renaming it later moves no old refund. */
  cash: 0 | 1
  /** Paid for the goods of the exchange: the new receipt has the same amount as money in, and nothing left the drawer. */
  credit?: 1
}
export type RefundColumns = { refund_payments: string; refund_rate: number; refund_cash_usd: number; refund_cash_khr: number }
export type CheckedRefund = {
  columns: RefundColumns
  /** What was handed back by all methods together, the credit of an exchange left out. */
  paid: { usd: number; khr: number }
  /** The cash of it, which needs an open shift. */
  cash: { usd: number; khr: number }
  currency: 'USD' | 'KHR'
}

export class RefundPartsError extends Error {
  constructor(readonly code: string, message: string, readonly params?: Record<string, number>) { super(message) }
}

const cents = (amounts: readonly number[]): number => amounts.reduce((sum, amount) => sum + Math.round(amount * 100), 0) / 100
const riel = (amounts: readonly number[]): number => amounts.reduce((sum, amount) => sum + amount, 0)

export function checkRefundParts(input: {
  /** What must be paid back: the value of the return, less the debt it lowers, less what pays for new goods. */
  dueUsd: number
  parts: readonly RefundPartInput[]
  /** Riel per dollar of the sale. */
  rate: number
  kinds?: PaymentMethodKindMap
  /** The shop's methods; an empty list allows any. */
  methods?: readonly string[]
  credit?: { method: string; usd: number }
}): CheckedRefund {
  const { dueUsd, parts, rate, credit } = input
  const isCash = (method: unknown) => isCashPaymentMethod(method, input.kinds ?? {})
  const known = new Set((input.methods ?? []).map(paymentMethodKey))
  if (known.size && parts.some((part) => !known.has(paymentMethodKey(part.method)))) {
    throw new RefundPartsError('return_refund_method', "Choose one of the shop's payment methods.")
  }
  if (rielCashRowRefused(parts, isCash) >= 0) throw new RefundPartsError(RIEL_CASH_NOT_HUNDREDS, 'Riel paid in cash must be whole 100 riel notes.')
  const paid = { usd: cents(parts.map((part) => part.amount_usd)), khr: riel(parts.map((part) => part.amount_khr)) }
  try {
    planNativeSaleChange({
      actualIntent: true, rawChangeUsd: paid.usd, rawChangeKhr: paid.khr, amountPaidUsd: dueUsd, amountPaidKhr: 0, totalUsd: 0,
      exchangeRate: rate, changeExchangeRate: rate, fallbackChangeUsd: 0, fallbackChangeKhr: 0,
    })
  } catch (error) {
    if (!(error instanceof NativeSaleChangeValidationError)) throw error
    throw new RefundPartsError('return_refund_parts_total', `$${dueUsd.toFixed(2)} must be paid back. The parts add up to $${(paid.usd + paid.khr / rate).toFixed(2)}.`,
      { due_usd: dueUsd, paid_usd: paid.usd, paid_khr: paid.khr, exchange_rate: rate })
  }
  const stored: RefundPart[] = [
    ...(credit && credit.usd > 0 ? [{ method: credit.method, amount_usd: credit.usd, amount_khr: 0, cash: isCash(credit.method) ? 1 as const : 0 as const, credit: 1 as const }] : []),
    ...parts.map((part) => ({ method: part.method, amount_usd: part.amount_usd, amount_khr: part.amount_khr, cash: isCash(part.method) ? 1 as const : 0 as const })),
  ]
  const cashOf = (rows: readonly RefundPart[]) => ({ usd: cents(rows.filter((row) => row.cash).map((row) => row.amount_usd)), khr: riel(rows.filter((row) => row.cash).map((row) => row.amount_khr)) })
  const drawer = cashOf(stored)
  return {
    columns: { refund_payments: JSON.stringify(stored), refund_rate: rate, refund_cash_usd: drawer.usd, refund_cash_khr: drawer.khr },
    paid, cash: cashOf(stored.filter((row) => !row.credit)),
    currency: paid.khr > 0 && paid.usd === 0 ? 'KHR' : 'USD',
  }
}

/** The parts a request names, checked with the shop's own settings (raw values of the two payment-method settings); null when it names none. */
export function requestedRefund(request: { refund_payments?: unknown }, input: { dueUsd: number; rate: number; methods?: unknown; kinds?: unknown; credit?: { method: string; usd: number } }): CheckedRefund | null {
  if (!Array.isArray(request.refund_payments)) return null
  return checkRefundParts({
    dueUsd: input.dueUsd, rate: input.rate, parts: request.refund_payments as RefundPartInput[], credit: input.credit,
    methods: parseConfiguredMethods(input.methods), kinds: parsePaymentMethodKinds(input.kinds),
  })
}

export const REFUND_COLUMNS = ['refund_payments', 'refund_rate', 'refund_cash_usd', 'refund_cash_khr'] as const
/** For an INSERT that writes the columns only when methods are named: `,a,b` and `,@a,@b`. */
export const refundColumnList = (refund: unknown): string => refund ? `,${REFUND_COLUMNS.join(',')}` : ''
export const refundValueList = (refund: unknown): string => refund ? `,${REFUND_COLUMNS.map((column) => `@${column}`).join(',')}` : ''
/** The return `alias` holds exactly the columns under `path` of a JSON parameter; `'null'` there asks nothing. */
export const refundHeldSql = (alias: string, json: string, path: string): string =>
  `(json_type(${json},'${path}')='null' OR (${REFUND_COLUMNS.map((column) => `${alias}.${column} IS json_extract(${json},'${path}.${column}')`).join(' AND ')}))`

/** The four columns as they stand on a stored return: null when it names no methods. */
export function storedRefund(row: Record<string, unknown>): RefundColumns | null {
  return typeof row.refund_payments === 'string'
    ? { refund_payments: row.refund_payments, refund_rate: Number(row.refund_rate), refund_cash_usd: Number(row.refund_cash_usd), refund_cash_khr: Number(row.refund_cash_khr) }
    : null
}
