import { RIEL_STEP } from './rielRounding.ts'

const DECIMALS = 10
/** A non-negative amount or rate as an exact whole number of 0.0000000001. */
function units(value: number): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(value))
  if (!match) throw new RangeError('amount_unreadable')
  return BigInt(match[1] + (match[2] ?? '').slice(0, DECIMALS).padEnd(DECIMALS, '0'))
}

/**
 * Does the money handed back (change of a sale, or a refund) match what is owed back? The same answer as the Worker's nativeChangeMatchesOverpay
 * (cloudflare/src/lib/nativeSaleChange.ts), which refuses it otherwise (invalid_actual_change_total), in whole numbers so nothing is rounded: riel (or nothing)
 * may leave less than one 100 riel note, dollars are the nearest cent, and only dollars may be half a cent over. Kept equal by tests/posActualChange.test.ts.
 */
export function changeMatchesOverpay(input: { usd: number; khr: number; paidUsd: number; paidKhr: number; totalUsd: number; exchangeRate: number; changeExchangeRate: number }): boolean {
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
