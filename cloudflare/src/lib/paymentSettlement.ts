import {
  actualKhrValue,
  actualUsdMinorUnits,
  actualUsdValue,
  financialCalculationUnits,
  type FinancialDecimalInput,
} from './financialPrecision'
import {
  MAX_METHOD_LENGTH,
  RETIRED_PAYMENT_METHODS,
  isCashPaymentMethod,
  parseConfiguredMethodsStrict,
  parsePaymentMethodKinds,
  paymentMethodKey,
} from './paymentMethodRegistry'
import { giveBackRate } from './saleTotals'
import { nativeChangeAmounts } from './moneyPrecision'
import { paymentCoversSaleTotalUnits, RIEL_CASH_NOT_HUNDREDS, rielCashAmountValid } from './saleStatusResolution'

export const MAX_SETTLEMENT_TENDER_ROWS = 12

export type NativeTenderRow = {
  method: string
  amount_usd: number
  amount_khr: number
  /** The exchange's refund credit row (returnExchange.ts): not money the customer handed over; an exchange cancel removes it. */
  refund_credit?: true
}

/**
 * The keys of a stored tender row beyond method and amounts (refund_credit, and any marker a later writer adds).
 * A recorded row that a settlement repeats keeps them: dropping one silently turns an exchange's refund credit into
 * a cash payment that an exchange cancel can no longer find.
 */
export function tenderRowMarkers(row: Record<string, unknown>): Record<string, unknown> {
  const markers: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row)) if (key !== 'method' && key !== 'amount_usd' && key !== 'amount_khr') markers[key] = value
  return markers
}

export const REFUND_CREDIT_REPLAY_REFUSED_MESSAGE =
  'This record was saved before exchange refund credits were protected. Replaying it would drop or relabel the exchange refund credit, so nothing was changed.'

function flaggedCreditRows(raw: unknown): Array<{ method: string; usd: number; khr: number }> {
  let parsed: unknown = raw
  if (typeof raw === 'string') {
    if (!raw.trim()) return []
    try { parsed = JSON.parse(raw) } catch { return [] }
  }
  if (!Array.isArray(parsed)) return []
  return parsed
    .filter((row): row is Record<string, unknown> => !!row && typeof row === 'object' && !Array.isArray(row) && (row as Record<string, unknown>).refund_credit === true)
    .map((row) => ({ method: String(row.method ?? ''), usd: Number(row.amount_usd ?? 0) || 0, khr: Number(row.amount_khr ?? 0) || 0 }))
}

/**
 * Whether replaying a saved payment change (settle, correction, bulk relabel) would take an exchange refund credit row out of the sale or
 * give it another amount. Every source credit row must reappear in the target, flagged and with the same amounts; a changed METHOD is refused
 * too unless the caller is reversing a change (allowRelabel), because undoing a pre-fix relabel is how the damage is repaired.
 * Records saved before the credit was protected carry the damaged after-state, so their redo would re-apply it.
 */
export function refundCreditReplayRefused(sourceRaw: unknown, targetRaw: unknown, allowRelabel = false): boolean {
  const remaining = flaggedCreditRows(targetRaw)
  for (const credit of flaggedCreditRows(sourceRaw)) {
    const index = remaining.findIndex((row) => row.usd === credit.usd && row.khr === credit.khr && (allowRelabel || paymentMethodKey(row.method) === paymentMethodKey(credit.method)))
    if (index < 0) return true
    remaining.splice(index, 1)
  }
  return false
}

export type SettlementErrorCode =
  | 'invalid_payment_methods_setting'
  | 'payment_details_required'
  | 'payment_details_limit'
  | 'invalid_payment_method'
  | 'inactive_payment_method'
  | 'invalid_payment_amount'
  | 'stored_payment_invalid'
  | 'partial_payment_reduced'
  | 'insufficient_payment'
  | 'refund_credit_row_required'
  | typeof RIEL_CASH_NOT_HUNDREDS

export class SettlementValidationError extends Error {
  readonly statusCode = 400
  constructor(message: string, readonly code: SettlementErrorCode) {
    super(message)
    this.name = 'SettlementValidationError'
  }
}

function fail(message: string, code: SettlementErrorCode): never {
  throw new SettlementValidationError(message, code)
}

function calculationUnitsValue(units: bigint): number {
  return Number(units) / 10_000
}

const MAX_DECIMAL_SOURCE_LENGTH = 256
const MAX_ABS_DECIMAL_EXPONENT = 100_000
const DECIMAL_PATTERN = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/

type DecimalShape = { negative: boolean; coefficient: string; decimalScale: number }

function decimalShape(value: unknown): DecimalShape | null {
  if (!['string', 'number', 'bigint'].includes(typeof value)) return null
  if (typeof value === 'number' && !Number.isFinite(value)) return null
  const source = String(value).trim()
  if (!source || source.length > MAX_DECIMAL_SOURCE_LENGTH) return null
  const match = DECIMAL_PATTERN.exec(source)
  if (!match) return null
  const exponent = Number(match[5] || '0')
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > MAX_ABS_DECIMAL_EXPONENT) return null
  const fraction = match[3] ?? match[4] ?? ''
  const coefficient = `${match[2] || ''}${fraction}`.replace(/^0+/, '') || '0'
  return {
    negative: match[1] === '-' && coefficient !== '0',
    coefficient,
    decimalScale: fraction.length - exponent,
  }
}

function hasExactIncrement(shape: DecimalShape, decimals: number): boolean {
  const discardedDigits = shape.decimalScale - decimals
  if (discardedDigits <= 0 || shape.coefficient === '0') return true
  if (discardedDigits > shape.coefficient.length) return false
  return !/[1-9]/.test(shape.coefficient.slice(-discardedDigits))
}

function isExactNonNegativeAmount(value: unknown, decimals: number): boolean {
  const shape = decimalShape(value)
  return Boolean(shape && !shape.negative && hasExactIncrement(shape, decimals))
}

export type SettlementPlan = {
  paymentDetails: NativeTenderRow[]
  paymentDetailsJson: string
  paymentMethod: string
  paymentCurrency: 'USD' | 'KHR' | 'MIXED'
  amountPaidUsd: number
  amountPaidKhr: number
  changeUsd: number
  changeKhr: number
  exchangeRate: number
  changeExchangeRate: number
}

export function planSaleSettlement(input: {
  moneyPrecisionVersion?: 0 | 1
  configuredMethodsRaw: unknown
  /** The pos_payment_method_kinds setting: which methods are drawer cash (lib/paymentMethodRegistry.ts). */
  methodKindsRaw?: unknown
  paymentDetailsRaw: unknown
  existingPaidUsd: unknown
  existingPaidKhr: unknown
  existingPaymentDetailsRaw?: unknown
  existingPaymentMethodRaw?: unknown
  /**
   * The sale's stored payment_details, read ONLY for its refund credit rows. A payment correction replaces the whole tender
   * (existing* are empty), so the credit row is carried through unchanged from here: it must be repeated exactly (same method,
   * same amounts, same flag) and is not asked for an active method or cents. Omit it and a correction behaves as it always did.
   */
  recordedRefundCreditRaw?: unknown
  totalUsd: unknown
  exchangeRate: unknown
  changeExchangeRateRaw?: unknown
}): SettlementPlan {
  const configured = parseConfiguredMethodsStrict(input.configuredMethodsRaw)
  if (!configured.ok) fail('Configured payment methods are unreadable. Repair them in Settings before settling a sale.', 'invalid_payment_methods_setting')
  if (!configured.methods.length) fail('Configure at least one active payment method before settling a sale.', 'invalid_payment_methods_setting')

  if (!Array.isArray(input.paymentDetailsRaw) || input.paymentDetailsRaw.length === 0) {
    fail('Add at least one payment row.', 'payment_details_required')
  }
  if (input.paymentDetailsRaw.length > MAX_SETTLEMENT_TENDER_ROWS) {
    fail(`A settlement can contain at most ${MAX_SETTLEMENT_TENDER_ROWS} payment rows.`, 'payment_details_limit')
  }

  const canonical = new Map(configured.methods.map((method) => [paymentMethodKey(method), method]))
  const kinds = parsePaymentMethodKinds(input.methodKindsRaw)
  let existingUsdUnits: bigint
  let existingKhrUnits: bigint
  try {
    if (!isExactNonNegativeAmount(input.existingPaidUsd ?? 0, 4)
      || !isExactNonNegativeAmount(input.existingPaidKhr ?? 0, 4)) throw new Error('invalid stored precision')
    existingUsdUnits = financialCalculationUnits((input.existingPaidUsd ?? 0) as FinancialDecimalInput)
    existingKhrUnits = financialCalculationUnits((input.existingPaidKhr ?? 0) as FinancialDecimalInput)
  } catch {
    fail('The sale has invalid stored payment totals and cannot be settled safely.', 'stored_payment_invalid')
  }
  type ExistingRow = { key: string; method: string; usdUnits: bigint; khrUnits: bigint; matched: boolean; markers: Record<string, unknown> }
  const existingRows: ExistingRow[] = []
  let storedDetails: unknown = input.existingPaymentDetailsRaw
  const storedDetailsSupplied = Array.isArray(storedDetails) || (typeof storedDetails === 'string' && Boolean(storedDetails.trim()))
  if (typeof storedDetails === 'string' && storedDetails.trim()) {
    try { storedDetails = JSON.parse(storedDetails) } catch {
      fail('The sale has unreadable stored payment details and cannot be settled safely.', 'stored_payment_invalid')
    }
  }
  if (Array.isArray(storedDetails)) {
    for (const raw of storedDetails) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        fail('The sale has invalid stored payment details and cannot be settled safely.', 'stored_payment_invalid')
      }
      const detail = raw as Record<string, unknown>
      const method = String(detail.method ?? '').trim()
      if (!method || method.length > MAX_METHOD_LENGTH) fail('The sale has invalid stored payment details and cannot be settled safely.', 'stored_payment_invalid')
      try {
        if (!isExactNonNegativeAmount(detail.amount_usd ?? 0, 4)
          || !isExactNonNegativeAmount(detail.amount_khr ?? 0, 4)) throw new Error('invalid stored precision')
        const row = {
          key: paymentMethodKey(method),
          method,
          usdUnits: financialCalculationUnits((detail.amount_usd ?? 0) as FinancialDecimalInput),
          khrUnits: financialCalculationUnits((detail.amount_khr ?? 0) as FinancialDecimalInput),
          matched: false,
          markers: tenderRowMarkers(detail),
        }
        if (row.usdUnits < 0n || row.khrUnits < 0n) throw new Error('negative')
        existingRows.push(row)
      } catch { fail('The sale has invalid stored payment details and cannot be settled safely.', 'stored_payment_invalid') }
    }
  }
  if (storedDetailsSupplied && !Array.isArray(storedDetails)) {
    fail('The sale has invalid stored payment details and cannot be settled safely.', 'stored_payment_invalid')
  }
  if (existingRows.length) {
    const detailUsd = existingRows.reduce((sum, row) => sum + row.usdUnits, 0n)
    const detailKhr = existingRows.reduce((sum, row) => sum + row.khrUnits, 0n)
    if (detailUsd !== existingUsdUnits || detailKhr !== existingKhrUnits) {
      fail('Stored payment rows do not match the sale payment totals.', 'stored_payment_invalid')
    }
  }
  if (!existingRows.length) {
    const tokens = String(input.existingPaymentMethodRaw ?? '').split('+').map((part) => part.trim()).filter(Boolean)
    if ((existingUsdUnits !== 0n || existingKhrUnits !== 0n) && tokens.length !== 1) {
      fail('This partially paid sale does not identify how its split payment was allocated.', 'stored_payment_invalid')
    }
    if (tokens.length === 1 && (existingUsdUnits !== 0n || existingKhrUnits !== 0n)) {
      try {
        existingRows.push({
          key: paymentMethodKey(tokens[0]), method: tokens[0],
          usdUnits: existingUsdUnits,
          khrUnits: existingKhrUnits, matched: false, markers: {},
        })
      } catch { fail('The sale has invalid stored payment totals and cannot be settled safely.', 'stored_payment_invalid') }
    }
  }
  // A correction's carried credit rows (recordedRefundCreditRaw): matched like recorded rows, but never part of the stored totals.
  const carriedCredit: ExistingRow[] = []
  if (input.recordedRefundCreditRaw != null) {
    let carried: unknown = input.recordedRefundCreditRaw
    // Absent or empty means no credit. Anything else that is not a readable array could hide a credit row, so it refuses like a bad stored row.
    const unreadableCredit = () => fail('The sale has unreadable stored payment details and cannot be settled safely.', 'stored_payment_invalid')
    if (typeof carried === 'string') {
      if (!carried.trim()) carried = null
      else { try { carried = JSON.parse(carried) } catch { unreadableCredit() } }
    }
    if (carried != null && !Array.isArray(carried)) unreadableCredit()
    if (Array.isArray(carried)) {
      for (const raw of carried) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (raw as Record<string, unknown>).refund_credit !== true) continue
        const detail = raw as Record<string, unknown>
        const method = String(detail.method ?? '').trim()
        try {
          carriedCredit.push({
            key: paymentMethodKey(method), method, matched: false, markers: tenderRowMarkers(detail),
            usdUnits: financialCalculationUnits((detail.amount_usd ?? 0) as FinancialDecimalInput),
            khrUnits: financialCalculationUnits((detail.amount_khr ?? 0) as FinancialDecimalInput),
          })
        } catch { fail('The sale has invalid stored payment details and cannot be settled safely.', 'stored_payment_invalid') }
      }
    }
  }
  const creditChecked = carriedCredit.length > 0 || existingRows.some((row) => row.markers.refund_credit === true)
  const paymentDetails: NativeTenderRow[] = []
  let paidUsdUnits = 0n
  let paidKhrUnits = 0n
  for (const [index, raw] of input.paymentDetailsRaw.entries()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      fail(`Payment row ${index + 1} is invalid.`, 'invalid_payment_amount')
    }
    const detail = raw as Record<string, unknown>
    const suppliedMethod = String(detail.method ?? '').trim()
    const key = paymentMethodKey(suppliedMethod)
    if (!key || suppliedMethod.length > MAX_METHOD_LENGTH) {
      fail(`Payment row ${index + 1} needs an active configured method.`, 'invalid_payment_method')
    }
    let comparisonUsd: bigint
    let khrUnits: bigint
    try {
      if (!isExactNonNegativeAmount(detail.amount_usd ?? 0, 4)
        || !isExactNonNegativeAmount(detail.amount_khr ?? 0, 4)) throw new Error('invalid submitted precision')
      comparisonUsd = financialCalculationUnits((detail.amount_usd ?? 0) as FinancialDecimalInput)
      khrUnits = financialCalculationUnits((detail.amount_khr ?? 0) as FinancialDecimalInput)
    } catch {
      fail(`Payment row ${index + 1} has an invalid amount.`, 'invalid_payment_amount')
    }
    // The credit flag is part of a row's identity: a customer's own cash row of the same size is matched first, and only a flagged
    // row takes the credit. A request that repeats the credit WITHOUT the flag (a screen opened before this rule) still lands on it,
    // after every customer row, and the stored flag is kept.
    const submittedCredit = detail.refund_credit === true
    const sameSize = [...existingRows, ...carriedCredit].filter((row) => !row.matched && row.key === key && row.usdUnits === comparisonUsd && row.khrUnits === khrUnits)
    const preserved = sameSize.find((row) => (row.markers.refund_credit === true) === submittedCredit) ?? (submittedCredit ? undefined : sameSize[0])
    if (submittedCredit && !preserved && creditChecked) fail('The exchange refund credit must stay in the payment unchanged. Change only the money the customer paid.', 'refund_credit_row_required')
    let method: string
    let usdUnits: bigint
    if (preserved) {
      preserved.matched = true
      method = canonical.get(key) || preserved.method
      usdUnits = comparisonUsd
    } else {
      const activeMethod = canonical.get(key)
      if (!activeMethod || RETIRED_PAYMENT_METHODS.has(key)) fail(`"${suppliedMethod}" is not an active configured payment method.`, 'inactive_payment_method')
      if (!isExactNonNegativeAmount(detail.amount_usd ?? 0, 2) || comparisonUsd % 100n !== 0n) {
        fail(`Payment row ${index + 1} must use whole USD cents.`, 'invalid_payment_amount')
      }
      if (!isExactNonNegativeAmount(detail.amount_khr ?? 0, 0) || khrUnits % 10_000n !== 0n) {
        fail(`Payment row ${index + 1} must use whole KHR riel.`, 'invalid_payment_amount')
      }
      // Riel paid by a cash method is whole 100-riel notes (owner, 27 Oct 2026). Only a row this request adds is
      // asked: a recorded row the request repeats (preserved above) is kept as it was stored.
      if (!rielCashAmountValid(calculationUnitsValue(khrUnits)) && isCashPaymentMethod(activeMethod, kinds)) {
        fail(`Payment row ${index + 1}: riel paid in cash must be whole 100 riel notes.`, RIEL_CASH_NOT_HUNDREDS)
      }
      method = activeMethod
      try { usdUnits = actualUsdMinorUnits((detail.amount_usd ?? 0) as FinancialDecimalInput) * 100n } catch {
        fail(`Payment row ${index + 1} has an invalid USD amount.`, 'invalid_payment_amount')
      }
    }
    if (khrUnits < 0n || usdUnits < 0n) fail(`Payment row ${index + 1} cannot contain a negative amount.`, 'invalid_payment_amount')
    if (usdUnits === 0n && khrUnits === 0n) {
      fail(`Payment row ${index + 1} must contain a positive USD or KHR amount.`, 'invalid_payment_amount')
    }
    paidUsdUnits += usdUnits
    paidKhrUnits += khrUnits
    paymentDetails.push({
      ...(preserved ? preserved.markers : {}),
      method,
      amount_usd: calculationUnitsValue(usdUnits),
      amount_khr: calculationUnitsValue(khrUnits),
    })
  }

  // The refund credit is not money the customer handed over: a settlement or a correction carries it through unchanged and replaces only the customer's rows.
  if ([...existingRows, ...carriedCredit].some((row) => !row.matched && row.markers.refund_credit === true)) {
    fail('The exchange refund credit must stay in the payment unchanged. Change only the money the customer paid.', 'refund_credit_row_required')
  }
  if (existingRows.some((row) => !row.matched && (row.usdUnits !== 0n || row.khrUnits !== 0n))) {
    fail('Every previously recorded payment row must remain in the settlement unchanged.', 'partial_payment_reduced')
  }

  if (paidUsdUnits < existingUsdUnits || paidKhrUnits < existingKhrUnits) {
    fail('The settlement cannot reduce payment already recorded on this sale.', 'partial_payment_reduced')
  }

  const rate = Number(input.exchangeRate)
  if (!Number.isFinite(rate) || rate <= 0) fail('The current exchange rate is invalid.', 'invalid_payment_amount')
  const amountPaidUsd = calculationUnitsValue(paidUsdUnits)
  const amountPaidKhr = calculationUnitsValue(paidKhrUnits)
  const totalUsd = Number(input.totalUsd)
  if (!Number.isFinite(totalUsd) || totalUsd < 0) fail('The sale total is invalid.', 'invalid_payment_amount')
  // S4-41: the coverage comparison lives in lib/saleStatusResolution.ts and is
  // CALLED here, not restated. It used to be inline, and the paid-status
  // resolver needed the identical question answered ("does this tender cover
  // the sale?") on three other surfaces; a second copy of an exact-integer
  // cross-currency comparison is exactly the kind of near-duplicate that
  // drifts by one riel and starts labelling debts as paid. Same formula, same
  // V1-rates-stay-exact rule, one definition -- including its half-cent band,
  // so a tender the POS may record as Completed also settles a Not Paid sale.
  let covered: boolean
  try {
    covered = paymentCoversSaleTotalUnits({
      paidUsdUnits,
      paidKhrUnits,
      totalUsd,
      exchangeRate: rate,
      moneyPrecisionVersion: input.moneyPrecisionVersion,
    })
  } catch {
    fail('The sale total or current exchange rate is invalid.', 'invalid_payment_amount')
  }
  const paidCombinedUsd = amountPaidUsd + amountPaidKhr / rate
  if (!covered) {
    fail('The payment does not cover the sale balance.', 'insufficient_payment')
  }
  const overpayExactUsd = Math.max(0, paidCombinedUsd - totalUsd)
  const creditUsd = paymentDetails.reduce((sum, row) => row.refund_credit === true ? sum + row.amount_usd + row.amount_khr / rate : sum, 0)
  const changeRate = giveBackRate(totalUsd, creditUsd, input.changeExchangeRateRaw, rate)
  let nativeChange: ReturnType<typeof nativeChangeAmounts> | null = null
  try {
    if (input.moneyPrecisionVersion === 1) nativeChange = nativeChangeAmounts({
      paidUsd:amountPaidUsd,paidKhr:amountPaidKhr,payableUsd:totalUsd,exchangeRate:rate,changeExchangeRate:changeRate,
    })
  } catch {
    fail('The converted payment exceeds the supported monetary range.', 'invalid_payment_amount')
  }
  const distinctMethods: string[] = []
  const seen = new Set<string>()
  for (const detail of paymentDetails) {
    const key = paymentMethodKey(detail.method)
    if (!seen.has(key)) {
      seen.add(key)
      distinctMethods.push(detail.method)
    }
  }
  return {
    paymentDetails,
    paymentDetailsJson: JSON.stringify(paymentDetails),
    paymentMethod: distinctMethods.join(' + '),
    paymentCurrency: paidUsdUnits > 0n && paidKhrUnits > 0n ? 'MIXED' : paidKhrUnits > 0n ? 'KHR' : 'USD',
    amountPaidUsd,
    amountPaidKhr,
    changeUsd: nativeChange ? nativeChange.changeUsd : actualUsdValue(overpayExactUsd),
    changeKhr: nativeChange ? nativeChange.changeKhr : actualKhrValue(overpayExactUsd * changeRate),
    exchangeRate: rate,
    changeExchangeRate: changeRate,
  }
}

export type PaymentRenameResult =
  | { ok: true; changed: boolean; paymentMethod: string | null; paymentDetails: string | null; detailMatches: number }
  | { ok: false; relevant: boolean; error: 'malformed_payment_details' }

function summaryTokens(raw: unknown): string[] {
  return String(raw ?? '').split('+').map((part) => part.trim()).filter(Boolean)
}

function renamedSummary(tokens: string[], fromKey: string, target: string): { value: string | null; changed: boolean; matches: number } {
  const next: string[] = []
  const seen = new Set<string>()
  let changed = false
  let matches = 0
  for (const token of tokens) {
    const matchesSource = paymentMethodKey(token) === fromKey
    const value = matchesSource ? target : token
    if (matchesSource) {
      changed = changed || token !== target
      matches += 1
    }
    const key = paymentMethodKey(value)
    if (!key || seen.has(key)) continue
    seen.add(key)
    next.push(value)
  }
  return { value: next.length ? next.join(' + ') : null, changed, matches }
}

/** Rename the live summary and itemized labels together, preserving tender rows and amounts. */
export function renameSalePaymentMethod(
  paymentMethodRaw: unknown,
  paymentDetailsRaw: unknown,
  from: string,
  target: string,
  renameCredits = false,
): PaymentRenameResult {
  const fromKey = paymentMethodKey(from)
  const originalDetails = paymentDetailsRaw == null ? '' : String(paymentDetailsRaw)
  const summary = summaryTokens(paymentMethodRaw)
  const summaryResult = renamedSummary(summary, fromKey, target)
  if (!originalDetails.trim()) {
    return {
      ok: true,
      changed: summaryResult.changed,
      paymentMethod: summaryResult.value,
      paymentDetails: paymentDetailsRaw == null ? null : originalDetails,
      detailMatches: 0,
    }
  }

  let parsed: unknown
  try { parsed = JSON.parse(originalDetails) } catch {
    return { ok: false, relevant: summaryResult.matches > 0 || originalDetails.toLocaleLowerCase().includes(fromKey), error: 'malformed_payment_details' }
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, relevant: summaryResult.matches > 0, error: 'malformed_payment_details' }
  }
  const structurallyValid = parsed.every((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
    const detail = entry as Record<string, unknown>
    const method = String(detail.method ?? '').trim()
    if (!method || method.length > MAX_METHOD_LENGTH) return false
    return ['amount_usd', 'amount_khr'].every((field) => {
      const raw = detail[field]
      if (raw == null || raw === '') return true
      if (!['number', 'string'].includes(typeof raw)) return false
      const value = Number(raw)
      return Number.isFinite(value) && value >= 0
    })
  })
  if (!structurallyValid) {
    return { ok: false, relevant: summaryResult.matches > 0 || originalDetails.toLocaleLowerCase().includes(fromKey), error: 'malformed_payment_details' }
  }
  let detailMatches = 0
  let detailsChanged = false
  const next = parsed.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry
    const detail = { ...(entry as Record<string, unknown>) }
    // An exchange refund credit keeps the method it was booked under unless the rename keeps the drawer kind (renameCredits); its SQL twin does the same.
    if (paymentMethodKey(detail.method) === fromKey && (renameCredits || detail.refund_credit !== true)) {
      // Counted like the SQL write and the audit row: a row already spelled as the target is not a line the rename writes.
      if (String(detail.method ?? '').trim() !== target) detailMatches += 1
      if (String(detail.method ?? '') !== target) detailsChanged = true
      detail.method = target
    }
    return detail
  })
  if (!detailsChanged && !summaryResult.changed) {
    return { ok: true, changed: false, paymentMethod: String(paymentMethodRaw ?? '') || null, paymentDetails: originalDetails, detailMatches }
  }
  const methods = next
    .map((entry) => entry && typeof entry === 'object' && !Array.isArray(entry) ? String((entry as Record<string, unknown>).method ?? '').trim() : '')
    .filter(Boolean)
  const rebuilt = renamedSummary(methods, '__never__', target).value
  return {
    ok: true,
    changed: true,
    paymentMethod: rebuilt ?? summaryResult.value,
    paymentDetails: JSON.stringify(next),
    detailMatches,
  }
}
