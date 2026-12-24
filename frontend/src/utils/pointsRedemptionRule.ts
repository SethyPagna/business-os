// Points-redemption arithmetic shared by the till and the Worker. Keep this
// file identical to its frontend twin (frontend/src/utils/pointsRedemptionRule.ts)
// apart from the moneyPrecision import suffix; test-points-redemption-rule-pure.cjs
// enforces source and execution parity. The unit values are read exactly as the
// till has always read them, NOT as the website config rounds them.
import { roundMoney4 } from './moneyPrecision.ts'

export const REDEEM_POINTS_UNIT_DEFAULT = 100
export const POINTS_DISCOUNT_USD_TOLERANCE = 0.0001
export const POINTS_DISCOUNT_KHR_TOLERANCE = 0.5

function asText(value: unknown): string {
  return String(value || '')
}

export function redeemPointsUnit(raw: unknown): number {
  return Math.max(1, parseInt(asText(raw || String(REDEEM_POINTS_UNIT_DEFAULT)), 10) || REDEEM_POINTS_UNIT_DEFAULT)
}

/** Sale carts priced with money precision 1: an empty value reads as 0, unreadable as NaN. */
export function redeemUnitValueUsdV1(raw: unknown): number {
  try {
    const text = String(raw ?? '1').trim()
    if (!text) return 0
    if (text.startsWith('-')) throw new Error('invalid_money_input')
    return roundMoney4(text)
  } catch {
    return NaN
  }
}

/** Older carts: whole cents, an empty or zero value reads as 1. */
export function redeemUnitValueUsdLegacy(raw: unknown): number {
  return Math.max(0, Math.round((parseFloat(asText(raw || '1')) || 1) * 100) / 100)
}

/** Riel per unit, rounded up to the next 1,000. */
export function redeemUnitValueKhr(raw: unknown, exchangeRate: number): number {
  const rawStep = Math.max(0, Math.round(parseFloat(asText(raw || String(exchangeRate))) || exchangeRate))
  return rawStep === 0 ? 0 : Math.max(1000, Math.ceil(rawStep / 1000) * 1000)
}

export type PointsDiscountRefusal = { code: string; message: string }

export type PointsDiscountInput = {
  pointsRedeemed: number
  discountUsd: number
  discountKhr: number
  exchangeRate: number
  unitPointsSetting: unknown
  unitValueUsdSetting: unknown
  unitValueKhrSetting: unknown
}

/** Null when the discount is within what the points are worth. A smaller discount is always fine. */
export function checkPointsDiscount(input: PointsDiscountInput): PointsDiscountRefusal | null {
  const { pointsRedeemed, discountUsd, discountKhr, exchangeRate } = input
  if (!(pointsRedeemed > 0)) {
    if (discountUsd > POINTS_DISCOUNT_USD_TOLERANCE || discountKhr > POINTS_DISCOUNT_KHR_TOLERANCE) {
      return { code: 'membership_discount_without_points', message: 'A points discount needs points to spend. Nothing was recorded.' }
    }
    return null
  }
  const unit = redeemPointsUnit(input.unitPointsSetting)
  if (!Number.isInteger(pointsRedeemed) || pointsRedeemed % unit !== 0) {
    return { code: 'membership_points_not_whole_units', message: `Points must be spent in steps of ${unit}. Nothing was recorded.` }
  }
  const units = pointsRedeemed / unit
  // A value set to zero or empty is worth nothing in either currency; the older reading would call it $1. Otherwise the larger reading is honoured.
  const current = redeemUnitValueUsdV1(input.unitValueUsdSetting)
  const worthless = current === 0
  const unitUsd = worthless ? 0 : Math.max(...[current, redeemUnitValueUsdLegacy(input.unitValueUsdSetting)].filter(Number.isFinite))
  const maxUsd = units * unitUsd
  if (discountUsd > maxUsd + POINTS_DISCOUNT_USD_TOLERANCE) {
    return { code: 'membership_discount_above_points_value', message: 'The points discount is more than these points are worth. Nothing was recorded.' }
  }
  const maxKhr = worthless ? 0 : Math.max(units * redeemUnitValueKhr(input.unitValueKhrSetting, exchangeRate), discountUsd * exchangeRate)
  if (discountKhr > maxKhr + POINTS_DISCOUNT_KHR_TOLERANCE) {
    return { code: 'membership_discount_above_points_value', message: 'The points discount is more than these points are worth. Nothing was recorded.' }
  }
  return null
}
