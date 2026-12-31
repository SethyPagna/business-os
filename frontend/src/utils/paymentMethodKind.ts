// Which payment methods are drawer cash, for the frontend (owner, 27 Oct 2026: riel paid in cash is whole 100-riel
// notes, any riel by other methods). The declarations below are copied byte for byte from
// cloudflare/src/lib/paymentMethodRegistry.ts, the Worker's one definition (an explicit pos_payment_method_kinds pin
// wins, then a cash token in the name, else digital); tests/paymentMethodKindParity.test.ts enforces that they stay
// identical and drives both through the same fixtures.
import { rielCashAmountValid } from './saleStatusResolution.ts'

export function paymentMethodKey(value: unknown): string {
  return String(value ?? '').trim().toLocaleLowerCase()
}

export type PaymentMethodKind = 'cash' | 'digital'

export type PaymentMethodKindMap = Record<string, PaymentMethodKind>

export const CASH_METHOD_TOKENS = ['cash', 'សាច់ប្រាក់'] as const

export function parsePaymentMethodKinds(raw: unknown): PaymentMethodKindMap {
  let parsed: unknown = raw
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return {}
    try { parsed = JSON.parse(text) } catch { return {} }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const out: PaymentMethodKindMap = {}
  for (const [method, kind] of Object.entries(parsed as Record<string, unknown>)) {
    const key = paymentMethodKey(method)
    if (!key) continue
    const value = String(kind ?? '').trim().toLowerCase()
    if (value === 'cash' || value === 'digital') out[key] = value
  }
  return out
}

export function resolvePaymentMethodKind(method: unknown, kinds: PaymentMethodKindMap = {}): PaymentMethodKind {
  const key = paymentMethodKey(method)
  if (!key) return 'digital'
  const declared = kinds[key]
  if (declared) return declared
  return CASH_METHOD_TOKENS.some((token) => key.includes(token)) ? 'cash' : 'digital'
}

export function isCashPaymentMethod(method: unknown, kinds: PaymentMethodKindMap = {}): boolean {
  return resolvePaymentMethodKind(method, kinds) === 'cash'
}

/** Is this riel amount, paid by this method, refused as cash that is not whole 100-riel notes? */
export function rielCashFieldInvalid(method: unknown, khr: unknown, kinds: PaymentMethodKindMap = {}): boolean {
  return !rielCashAmountValid(khr) && isCashPaymentMethod(method, kinds)
}

/**
 * Asked before a payment is saved: a bank payment brings no change, so change as large as the cash part is mostly a wrong amount (the whole total typed on top of
 * cash already received, or one digit too many). Some shops do hand cash back for it, so it is a question. Null when there is nothing to ask.
 * Cash, bank and change are those of this payment: money recorded earlier only lowers what is still to pay.
 */
export function bankChangeQuestion(
  payment: { rows: readonly { method: string; usd: unknown; khr: unknown; recorded?: boolean }[]; totalUsd: number; changeGivenUsd?: number; exchangeRate: number; kinds: PaymentMethodKindMap },
  t: (key: string) => string | undefined,
  fmtUSD: (value: number) => string,
): { title: string; message: string; confirmLabel: string; cancelLabel: string; danger: true } | null {
  let cash = 0, bank = 0, due = payment.totalUsd + (payment.changeGivenUsd ?? 0)
  for (const { method, usd, khr, recorded } of payment.rows) {
    const amount = (Number(usd) || 0) + (Number(khr) || 0) / payment.exchangeRate
    if (recorded) due -= amount
    else if (isCashPaymentMethod(method, payment.kinds)) cash += amount
    else bank += amount
  }
  due = Math.max(0, due)
  const change = cash + bank - due
  // Under one 100-riel note there is nothing to hand back.
  if (!(bank > 0) || change * payment.exchangeRate < 100 || change < cash - 0.005) return null
  return {
    title: t('bank_change_title') || 'Check the payment',
    message: (t('bank_change_question') || 'Paid {paid} for {total}: was {change} given back in cash?')
      .replace('{paid}', fmtUSD(cash + bank)).replace('{total}', fmtUSD(due)).replace('{change}', fmtUSD(change)),
    confirmLabel: t('bank_change_given') || 'Yes, given back',
    cancelLabel: t('bank_change_correct') || 'Correct it',
    danger: true,
  }
}
