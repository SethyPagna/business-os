import type { Env } from '../index'
import type { getDb } from './db'
import { fromBase64Url, signingKey, toBase64Url } from './deviceCookie'
import { DISCOUNT_LIMIT_SETTING, discountLimitPercent, discountOverLimit, type DiscountedLine } from './discountLimit'
import { isAdminControlUser } from './permissions'

// An administrator's yes to a discount above the limit (lib/discountLimit.ts). The till gets it as a signed ticket and sends it with the sale: for this one sale number, this
// account and up to this percentage, so it says nothing about another sale or a larger discount. The password itself is never part of the sale, which the till keeps on the
// device until it is answered. The ticket has no end date: a sale that waited for its answer must still go through as it was confirmed.
const PURPOSE = 'bos-discount-confirmation-v1'
const encoder = new TextEncoder()

export type DiscountConfirmation = { adminId: number; percent: number }

const message = (adminId: number, percent: number, cashierId: number, requestId: string) => encoder.encode(JSON.stringify([adminId, percent, cashierId, requestId]))

export async function issueDiscountTicket(env: Env, given: DiscountConfirmation & { cashierId: number; requestId: string }): Promise<string | null> {
  const key = signingKey(env, PURPOSE)
  if (!key) return null
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', await key, message(given.adminId, given.percent, given.cashierId, given.requestId)))
  return `${given.adminId}.${Math.round(given.percent * 100)}.${toBase64Url(mac)}`
}

export async function readDiscountTicket(env: Env, raw: unknown, cashierId: number, requestId: string | null): Promise<DiscountConfirmation | null> {
  const key = signingKey(env, PURPOSE)
  const parts = typeof raw === 'string' && raw.length <= 200 ? /^(\d{1,15})\.(\d{1,5})\.([A-Za-z0-9_-]+)$/.exec(raw) : null
  const mac = parts && fromBase64Url(parts[3])
  if (!key || !parts || !mac || !requestId) return null
  const adminId = Number(parts[1]), percent = Number(parts[2]) / 100
  return await crypto.subtle.verify('HMAC', await key, mac, message(adminId, percent, cashierId, requestId)) ? { adminId, percent } : null
}

export type DiscountCheck =
  | { refusal: { error: string; code: string; params: { limit: number; percent: number } } }
  | { confirmed: { percent: number; limit: number; confirmed_by: { id: number; name: string | null } } | null }

/** Whether a sale may be recorded with the discounts it carries. A sale without a discount given by hand reads nothing. */
export async function checkSaleDiscount(env: Env, db: ReturnType<typeof getDb>, sale: {
  lines: readonly DiscountedLine[]; saleDiscountUsd: number; ticket: unknown; cashierId: number; requestId: string | null
}): Promise<DiscountCheck> {
  if (!(sale.saleDiscountUsd > 0) && !sale.lines.some((line) => line.manual_discount_usd > 0)) return { confirmed: null }
  const setting = await db.prepare('SELECT value FROM settings WHERE key = @key').get<{ value: string | null }>({ key: DISCOUNT_LIMIT_SETTING })
  const limit = discountLimitPercent(setting?.value)
  const over = discountOverLimit(sale.lines, sale.saleDiscountUsd, limit)
  if (!over) return { confirmed: null }
  const ticket = await readDiscountTicket(env, sale.ticket, sale.cashierId, sale.requestId)
  const admin = ticket && ticket.percent >= over.highest
    ? await db.prepare(`SELECT u.id, u.name, u.permissions, r.code AS role_code, r.permissions AS role_permissions
        FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = @id AND u.is_active = 1 AND u.deleted_at IS NULL`)
      .get<{ id: number; name: string | null; permissions: string | null; role_code: string | null; role_permissions: string | null }>({ id: ticket.adminId })
    : null
  if (admin && isAdminControlUser(admin)) return { confirmed: { percent: over.highest, limit, confirmed_by: { id: Number(admin.id), name: admin.name } } }
  return { refusal: { error: `An admin must confirm a discount above ${limit}%.`, code: 'discount_admin_required', params: { limit, percent: over.highest } } }
}
