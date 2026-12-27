import { apiFetch } from '../../api/http.ts'
import { discountLimitPercent, discountOverLimit, type DiscountOverLimit } from '../../utils/discountLimit.ts'

export type Translate = (key: string) => string | undefined
type LineQuote = { total_usd: number; manual_discount_usd: number }

/** The discounts of a cart that need an administrator, or null. The figures are the ones the sale is sent with. */
export function cartDiscountOverLimit(quotes: ReadonlyMap<string, LineQuote>, saleDiscountUsd: number, setting: unknown): (DiscountOverLimit & { limit: number }) | null {
  const limit = discountLimitPercent(setting)
  const over = discountOverLimit([...quotes].map(([key, quote]) => ({ key, total_usd: quote.total_usd, manual_discount_usd: quote.manual_discount_usd })), saleDiscountUsd, limit)
  return over && { ...over, limit }
}

/** What the window says: which products and whether the whole sale is above the limit. */
export function discountQuestion(over: DiscountOverLimit & { limit: number }, nameOf: (key: string) => string, t: Translate) {
  return {
    title: (t('pos_discount_admin_title') || '').replace('{limit}', String(over.limit)),
    items: [...over.lines.map((line) => ({ label: nameOf(line.key), value: `${line.percent}%` })), ...(over.sale === null ? [] : [{ label: t('pos_discount_whole_sale') || '', value: `${over.sale}%` }])],
    confirmLabel: t('confirm'),
  }
}

/** Asks the server for the administrator's yes to this one sale. The password goes nowhere else: the sale carries the signed answer. */
export async function requestDiscountTicket(ask: { requestId: string; percent: number; username: string; password: string }): Promise<string> {
  const answer = await apiFetch('POST', '/api/sales/discount-confirmation', { client_request_id: ask.requestId, percent: ask.percent, admin_username: ask.username, currentPassword: ask.password }) as { ticket?: unknown }
  if (typeof answer?.ticket !== 'string' || !answer.ticket) throw new Error('discount_confirmation_unavailable')
  return answer.ticket
}

const REFUSAL_KEYS: readonly string[] = ['admin_confirmation_required', 'admin_confirmation_refused', 'current_password_rate_limited', 'discount_confirmation_unavailable']

/** The sentence shown under the password. Anything that is not a known answer means that the server could not be asked. */
export function discountTicketRefusalText(error: unknown, t: Translate): string {
  const code = String((error as { code?: unknown } | null)?.code ?? '')
  return t(REFUSAL_KEYS.includes(code) ? code : 'discount_confirmation_failed') || code
}
