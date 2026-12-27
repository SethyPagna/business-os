import { roundMoney2 } from '../../utils/moneyPrecision.ts'
import { cashierChangeKhr, RIEL_STEP } from '../../utils/rielRounding.ts'
import { parsePosInternalAmount } from './posCore.ts'

/** The two "Change given" boxes of an order; changeIsActual says a box was touched since the change was last computed. */
export type ChangeBoxes = { changeIsActual?: boolean; changeGivenUsd: string; changeGivenKhr: string }
export type ChangeAmounts = { usd: number; khr: number }
export type PaidSale = { paidUsd: number; paidKhr: number; totalUsd: number; exchangeRate: number; changeExchangeRate: number }

/** Is there a change typed by hand? A box that was touched and left empty says nothing, so the computed change is saved. A typed 0 counts. */
export function changeWasTyped(boxes: ChangeBoxes): boolean {
  return boxes.changeIsActual === true && (boxes.changeGivenUsd.trim() !== '' || boxes.changeGivenKhr.trim() !== '')
}

/** The typed change as it is sent: whole cents, and riel in whole 100 riel notes. Throws on text that is not an amount (also on a tiny negative one). */
export function typedChangeAmounts(boxes: ChangeBoxes): ChangeAmounts {
  parsePosInternalAmount(boxes.changeGivenUsd)
  parsePosInternalAmount(boxes.changeGivenKhr)
  return { usd: roundMoney2(boxes.changeGivenUsd.trim() || '0'), khr: Math.max(0, cashierChangeKhr(parseFloat(boxes.changeGivenKhr) || 0)) }
}

const DECIMALS = 10
/** A non-negative amount or rate as an exact whole number of 0.0000000001. */
function units(value: number): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(value))
  if (!match) throw new RangeError('amount_unreadable')
  return BigInt(match[1] + (match[2] ?? '').slice(0, DECIMALS).padEnd(DECIMALS, '0'))
}

/**
 * Does the typed change match what is owed back? The same answer as the Worker's nativeChangeMatchesOverpay (cloudflare/src/lib/nativeSaleChange.ts), which
 * refuses the sale otherwise (invalid_actual_change_total), in whole numbers so nothing is rounded: riel (or nothing) may leave less than one 100 riel note,
 * dollars are the nearest cent, and only dollars may be half a cent over. Kept equal by tests/posActualChange.test.ts.
 */
export function changeMatchesOverpay(input: ChangeAmounts & PaidSale): boolean {
  const one = units(1), rate = units(input.exchangeRate), changeRate = units(input.changeExchangeRate)
  const over = (units(input.paidUsd) - units(input.totalUsd)) * rate + units(input.paidKhr) * one
  const returned = units(input.usd) * changeRate + units(input.khr) * one
  // Dollars still owed back = missing / whole; negative when too much was given.
  const missing = (over > 0n ? over : 0n) * changeRate - returned * rate
  const whole = one * rate * changeRate
  if (missing > 0n && (input.khr > 0 || input.usd === 0)) return missing < BigInt(RIEL_STEP) * one * one * rate
  const halfCentAtMost = 200n * (missing < 0n ? -missing : missing) <= whole
  return missing === 0n || halfCentAtMost && (missing > 0n || input.usd > 0)
}

/** What is wrong with the typed change, said with both amounts; null when it is right. */
export function typedChangeProblem(boxes: ChangeBoxes, sale: PaidSale, owed: ChangeAmounts, words: { t: (key: string) => string; fmtUSD: (value: number) => string; fmtKHR: (value: number) => string }): string | null {
  let typed: string
  try {
    const change = typedChangeAmounts(boxes)
    if (changeMatchesOverpay({ ...change, ...sale })) return null
    typed = [change.usd > 0 || change.khr === 0 ? words.fmtUSD(change.usd) : '', change.khr > 0 ? words.fmtKHR(change.khr) : ''].filter(Boolean).join(' + ')
  } catch {
    typed = [boxes.changeGivenUsd, boxes.changeGivenKhr].map((text) => text.trim()).filter(Boolean).join(' + ')
  }
  const due = `${words.fmtUSD(Math.max(0, owed.usd))}${owed.khr > 0 ? ` (${words.fmtKHR(owed.khr)})` : ''}`
  return words.t('pos_change_should_be').replace('{due}', () => due).replace('{typed}', () => typed)
}
