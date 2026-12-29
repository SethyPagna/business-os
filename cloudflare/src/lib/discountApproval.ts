import type { Env } from '../index'
import type { SessionUser } from './auth'
import type { getDb } from './db'
import type { ConfirmingAdmin } from './destructiveStepUp'
import type { ReviewAlertHook } from './reviewAlert'
import { canViewAcquisitionCosts } from './acquisitionCostAccess'
import { actorSnapshot } from './actorSnapshot'
import { DISCOUNT_LIMIT_SETTING, discountAsked, discountCovered, discountLimitPercent, discountNeed, knownCostUsd, pricedByHand, type DiscountAsked, type DiscountedLine, type DiscountNeed } from './discountLimit'
import { divideMoney4, multiplyMoney4, subtractMoney4, sumMoney4 } from './moneyPrecision'
import { DISCOUNT_REQUEST_MINUTES, discountRequestStatus, type PendingActionRow } from './pendingActions'
import { getPermissionTier, hasPermission, isAdminControlUser, type PermissionUser } from './permissions'
import { evaluateCapturedPricingPool, parseSaleItemPricing, type CapturedPricingLine, type CapturedPricingPool, type ExactLinePricing } from './saleItemPricing'

// Somebody else's yes to a discount above the limit or a price below cost (lib/discountLimit.ts). A request is one row of the review queue (pending_actions) and belongs to one
// sale number, which is what makes a yes work once: a number is sold once. The sale names the request, and the server looks up that the yes was given to this person, at this
// branch, for these lines at these prices. A till without the cost right is told that a price needs an OK, never that it is below cost.
type Db = ReturnType<typeof getDb>

export const DISCOUNT_REASON_MAX_LENGTH = 200

// `+section`: the few waiting rows are found by their status, not by reading every old request of the till.
const DISCOUNT_ROWS = "+section = 'pos' AND action_type = 'discount' AND entity_type = 'sale'"
export const isDiscountRequest = (row: Pick<PendingActionRow, 'section' | 'action_type' | 'entity_type'>): boolean =>
  row.section === 'pos' && row.action_type === 'discount' && row.entity_type === 'sale'

/** What the request says. `below_cost` is a cost key: lib/acquisitionCostAccess.ts takes it out of every answer to somebody without the cost right. */
type DiscountPayload = {
  client_request_id: string
  branch_id: number
  branch_name: string | null
  send_to: number | null
  reason: string
  percent: number | null
  limit: number
  below_cost: boolean
  /** The product when one line is asked for; null for several or for the whole sale. */
  item: { name: string; quantity: number } | null
  item_count: number
  before_usd: number
  after_usd: number
  asked: DiscountAsked
}

function payloadOf(row: PendingActionRow): DiscountPayload | null {
  try {
    const payload = JSON.parse(row.payload_json) as DiscountPayload | null
    return payload && Array.isArray(payload.asked?.lines) ? payload : null
  } catch { return null }
}

/** What was taken off each line by hand: its discount, and for a typed price what is missing to the price that line would show, which is the wholesale price on a
 * wholesale line and the promotion price while one runs. A typed price above it takes nothing off. A wholesale price of 0 is no price: such a product is sold at its selling price. */
export function takenOffByHand(pool: CapturedPricingPool, quantities: Record<string, number>, priced: ReadonlyMap<string, ExactLinePricing>): Map<string, { off_by_hand_usd: number; no_shop_price: boolean }> {
  const hasWholesalePrice = (line: CapturedPricingLine) => Number(line.product.wholesale_price_usd) > 0
  const isOwnPrice = (line: CapturedPricingLine) => line.selling_price_input_usd != null || (line.source === 'wholesale' && !hasWholesalePrice(line))
  const shown = pool.lines.some(isOwnPrice) ? evaluateCapturedPricingPool({ ...pool, lines: pool.lines.map((line) => !isOwnPrice(line) ? line : {
    ...line, selling_price_input_usd: null, manual: { type: 'none', value: 0 }, source: line.display_price_mode === 'wholesale' && hasWholesalePrice(line) ? 'wholesale' : 'promotion' }) }, quantities) : null
  return new Map(pool.lines.map((line) => {
    const amounts = priced.get(line.line_key)!, shop = isOwnPrice(line) ? shown!.get(line.line_key)! : null
    return [line.line_key, shop ? { off_by_hand_usd: Math.max(0, subtractMoney4(shop.total_usd, amounts.total_usd)), no_shop_price: !(shop.gross_usd > 0) } : { off_by_hand_usd: amounts.manual_discount_usd, no_shop_price: false }]
  }))
}

const lineCost = (row: CostRow | undefined, quantity: number, exchangeRate: number): number | null => {
  const piece = knownCostUsd(row, exchangeRate)
  return piece === null ? null : multiplyMoney4(piece, quantity)
}
type CostRow = { cost_price_usd?: unknown; cost_price_khr?: unknown }

/** The lines of a sale as the limit reads them. `productOf` gives the row that says what one piece cost the shop. */
export function discountedLines(pool: CapturedPricingPool, quantities: Record<string, number>, priced: ReadonlyMap<string, ExactLinePricing>, productOf: (productId: number) => CostRow | undefined): DiscountedLine[] {
  const byHand = takenOffByHand(pool, quantities, priced)
  return pool.lines.map((line) => {
    const productId = Number(line.product.id), quantity = quantities[line.line_key]
    return { key: line.line_key, product_id: productId, quantity, total_usd: priced.get(line.line_key)!.total_usd, ...byHand.get(line.line_key)!, cost_usd: lineCost(productOf(productId), quantity, pool.exchange_rate) }
  })
}

/** The price per piece that a line of such a sale was first recorded at: the one kept with a line that was added later, what its first change says was there before, or its own. */
async function firstRecordedPrice(db: Db, saleId: number, line: Record<string, unknown>): Promise<number> {
  const [kept] = recordedDiscountLines([line])
  if (kept) return divideMoney4(sumMoney4([kept.total_usd, kept.off_by_hand_usd]), kept.quantity)
  const first = await db.prepare('SELECT before_json, amount_before_usd FROM sale_amendments WHERE sale_id = @sale AND sale_item_id = @line AND amount_before_usd IS NOT NULL ORDER BY id LIMIT 1')
    .get<{ before_json: string | null; amount_before_usd: number }>({ sale: saleId, line: Number(line.id) })
  const before: Record<string, unknown> = first ? { applied_price_usd: first.amount_before_usd, ...JSON.parse(first.before_json || '{}') } : line
  const amount = (field: string) => Number(before[field]) || 0
  return before.base_price_usd == null ? sumMoney4([amount('applied_price_usd'), amount('manual_discount_usd')]) : Math.max(0, subtractMoney4(amount('base_price_usd'), amount('product_discount_usd')))
}

/** A changed line of a sale from before prices were kept with it, compared with the price it was first recorded at: a change is never the starting point of the next one. */
export async function oldSaleDiscountLine(db: Db, saleId: number, before: Record<string, unknown>, after: Record<string, unknown>, exchangeRate: number): Promise<DiscountedLine> {
  const quantity = Number(after.quantity) || 0, total = Number(after.total_usd) || 0, recorded = await firstRecordedPrice(db, saleId, before)
  return { key: `old:${before.id}`, product_id: Number(after.product_id) || 0, quantity, total_usd: total, off_by_hand_usd: Math.max(0, subtractMoney4(multiplyMoney4(recorded, quantity), total)),
    no_shop_price: !(recorded > 0), cost_usd: lineCost(after, quantity, exchangeRate) }
}

/** The lines of a recorded sale, from the prices kept with them. A line from before prices were kept has none and is left out. */
export function recordedDiscountLines(rows: readonly (CostRow & { pricing_snapshot_json?: unknown })[]): DiscountedLine[] {
  const pools = new Map<string, Map<string, DiscountedLine>>()
  return rows.flatMap((row) => {
    const kept = parseSaleItemPricing(row.pricing_snapshot_json as string | null)
    if (!kept) return []
    const { pool, quantities } = kept
    if (!pools.has(pool.pool_key)) pools.set(pool.pool_key, new Map(discountedLines(pool, quantities, evaluateCapturedPricingPool(pool, quantities), () => undefined).map((line) => [line.key, line])))
    const line = pools.get(pool.pool_key)!.get(kept.line_key)!
    return [{ ...line, cost_usd: lineCost(row, line.quantity, pool.exchange_rate) }]
  })
}

/** What was taken off by hand and which of it needs an OK. Null when nothing was, or when the shop has no limit; a sale without a discount given by hand reads nothing. */
async function readDiscountNeed(db: Db, lines: readonly DiscountedLine[], saleDiscountUsd: number): Promise<{ need: DiscountNeed | null; limit: number } | null> {
  if (!(saleDiscountUsd > 0) && !lines.some(pricedByHand)) return null
  const setting = await db.prepare('SELECT value FROM settings WHERE key = @key').get<{ value: string | null }>({ key: DISCOUNT_LIMIT_SETTING })
  const limit = discountLimitPercent(setting?.value)
  return limit > 0 ? { need: discountNeed(lines, saleDiscountUsd, limit), limit } : null
}

const readRequest = (db: Db, id: unknown): Promise<PendingActionRow | undefined> | null =>
  Number.isSafeInteger(Number(id)) && Number(id) > 0 ? db.prepare('SELECT * FROM pending_actions WHERE id = @id').get<PendingActionRow>({ id: Number(id) }) : null

export type DiscountRefusal = { error: string; code: string; params: { limit: number; percent: number | null } }
export type DiscountConfirmed = { request_id: number | null; percent: number | null; limit: number; below_cost: boolean; reason: string | null; asked_by: string | null; confirmed_by: { id: number | null; name: string | null }; confirmed_at: string | null }

// A till page from before the request existed shows this text as it is, so it says both languages and the way on: the order is kept over a reload.
const OK_REQUIRED = 'This price needs an OK: reload the page to ask for it. តម្លៃនេះត្រូវការការអនុម័ត៖ សូមផ្ទុកទំព័រឡើងវិញ ដើម្បីស្នើសុំ។'
const OK_WAITING = 'This price is still waiting for an OK.'

/** Whether a sale may be recorded with the discounts it carries. An administrator needs nobody's yes. */
export async function checkSaleDiscount(db: Db, sale: {
  user: SessionUser; lines: readonly DiscountedLine[]; saleDiscountUsd: number; branchId: number; requestId: string | null; approval: unknown
}): Promise<{ refusal: DiscountRefusal } | { confirmed: DiscountConfirmed | null }> {
  const found = await readDiscountNeed(db, sale.lines, sale.saleDiscountUsd)
  if (!found?.need) return { confirmed: null }
  const { need, limit } = found, me = actorSnapshot(sale.user)
  const given = { percent: need.percent, limit, below_cost: need.below_cost }
  if (isAdminControlUser(sale.user)) return { confirmed: { request_id: null, ...given, reason: null, asked_by: me, confirmed_by: { id: Number(sale.user.id), name: me }, confirmed_at: null } }
  const row = await readRequest(db, sale.approval)
  const payload = row && isDiscountRequest(row) && Number(row.requested_by) === Number(sale.user.id) ? payloadOf(row) : null
  const status = row && payload && payload.client_request_id === sale.requestId && payload.branch_id === sale.branchId
    && discountCovered(need, payload.asked, sale.lines, sale.saleDiscountUsd) ? discountRequestStatus(row) : null
  if (status === 'approved') {
    return { confirmed: { request_id: row!.id, ...given, reason: payload!.reason, asked_by: row!.requested_by_name, confirmed_by: { id: row!.reviewed_by, name: row!.reviewed_by_name }, confirmed_at: row!.reviewed_at } }
  }
  const params = { limit, percent: need.percent }
  return { refusal: status === 'open' ? { error: OK_WAITING, code: 'discount_ok_waiting', params } : { error: OK_REQUIRED, code: 'discount_ok_required', params } }
}

/** A recorded sale as a change would leave it. There is no order that could wait for an answer, so only an administrator goes beyond the limit here. `changed` are the lines that are
 * new, cheaper or more than before; an OK was for the pieces it was asked for. A discount on the whole sale weighs more when less is left, and a new line gets its share of it. */
export async function editedDiscountRefusal(db: Db, user: SessionUser, after: { lines: readonly DiscountedLine[]; changed: ReadonlySet<string>; saleDiscountUsd: number; lessIsLeft: boolean }): Promise<DiscountRefusal | null> {
  if (isAdminControlUser(user) || !(after.changed.size || after.lessIsLeft)) return null
  const found = await readDiscountNeed(db, after.saleDiscountUsd > 0 ? after.lines : after.lines.filter((line) => after.changed.has(line.key)), after.saleDiscountUsd)
  if (!found?.need) return null
  const reasons = [...(found.need.sale ? [found.need.sale] : []), ...found.need.lines.filter((line) => after.changed.has(line.key))], percents = reasons.flatMap((reason) => reason.percent ?? [])
  return reasons.length ? { error: 'This price needs an admin. Ask an admin to change the sale.', code: 'discount_admin_only', params: { limit: found.limit, percent: percents.length ? Math.max(...percents) : null } } : null
}

/** Who may say yes: an administrator, or an account that may already approve such a request on the Review page. It must also see costs, because the price may be below them. */
export function canApproveDiscount(user: PermissionUser): boolean {
  return isAdminControlUser(user) || (hasPermission(user, 'review') && getPermissionTier(user, 'pos') === 'full' && canViewAcquisitionCosts(user))
}

type Account = { id: number; username: string; permissions: string | null; role_code: string | null; role_permissions: string | null }

export async function discountApprovers(db: Db, askingId: number): Promise<{ id: number; name: string }[]> {
  const accounts = await db.prepare(`SELECT u.id, u.username, u.permissions, r.code AS role_code, r.permissions AS role_permissions
    FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.is_active = 1 AND u.deleted_at IS NULL ORDER BY u.username`).all<Account>()
  return accounts.filter((account) => Number(account.id) !== askingId && canApproveDiscount(account)).map((account) => ({ id: Number(account.id), name: account.username }))
}

/** What the till is told about its request. */
export function discountRequestForTill(row: PendingActionRow) {
  const payload = payloadOf(row)
  return { id: row.id, status: discountRequestStatus(row), by: row.reviewed_by_name, why: row.reject_reason, percent: payload?.percent ?? null, asked: payload?.asked ?? null }
}

export type DiscountAskRefusal = { refusal: { error: string; code: string } }

/** The words of a request, checked before the order is read. */
export async function readDiscountAsk(db: Db, askingId: number, body: { discount_reason?: unknown; send_to?: unknown }): Promise<{ reason: string; sendTo: number | null } | DiscountAskRefusal> {
  const reason = typeof body.discount_reason === 'string' ? body.discount_reason.trim() : ''
  if (!reason || reason.length > DISCOUNT_REASON_MAX_LENGTH) return { refusal: { error: 'Enter a short reason.', code: 'discount_reason_required' } }
  if (body.send_to == null || body.send_to === '') return { reason, sendTo: null }
  const sendTo = Number(body.send_to)
  if ((await discountApprovers(db, askingId)).some((person) => person.id === sendTo)) return { reason, sendTo }
  return { refusal: { error: 'This person can no longer approve discounts. Choose another one.', code: 'discount_approver_unknown' } }
}

/** Stores the request, already answered when an administrator confirmed it at the till, and ends the older one of the same order. Null when nothing was taken off by hand or the shop
 * has no limit. A discount that needs no OK is asked for like any other: "not needed" would tell for nothing that the price is above the cost. */
export async function askForDiscount(env: Env, db: Db, ask: {
  user: SessionUser; requestId: string; branch: { id: number; name: string | null }; lines: readonly DiscountedLine[]; nameOf: (key: string) => string; saleDiscountUsd: number
  reason: string; sendTo: number | null; confirm: () => Promise<ConfirmingAdmin | Response | null>
}): Promise<PendingActionRow | Response | null> {
  const found = isAdminControlUser(ask.user) ? null : await readDiscountNeed(db, ask.lines, ask.saleDiscountUsd)
  if (!found) return null
  const admin = await ask.confirm()
  if (admin instanceof Response) return admin
  const { need, limit } = found, percent = need?.percent ?? null
  // Everything that was taken off by hand, so that nothing here tells the cashier which line is below its cost.
  const about = ask.saleDiscountUsd > 0 ? ask.lines : ask.lines.filter(pricedByHand), one = about.length === 1 ? about[0] : null
  const payload: DiscountPayload = {
    client_request_id: ask.requestId, branch_id: ask.branch.id, branch_name: ask.branch.name, send_to: ask.sendTo, reason: ask.reason, percent, limit, below_cost: need?.below_cost ?? false,
    item: one ? { name: ask.nameOf(one.key), quantity: one.quantity } : null, item_count: about.length,
    before_usd: sumMoney4(about.flatMap((line) => [line.total_usd, line.off_by_hand_usd])), after_usd: subtractMoney4(sumMoney4(about.map((line) => line.total_usd)), ask.saleDiscountUsd),
    asked: discountAsked(ask.lines, ask.saleDiscountUsd),
  }
  const [, inserted] = await db.batch([
    { sql: `UPDATE pending_actions SET status = 'ended', updated_at = CURRENT_TIMESTAMP WHERE status = 'open' AND ${DISCOUNT_ROWS}
        AND (created_at < datetime('now', @ended) OR (requested_by = @me AND json_extract(payload_json, '$.client_request_id') = @request))`,
      params: { ended: `-${DISCOUNT_REQUEST_MINUTES} minutes`, me: Number(ask.user.id), request: ask.requestId } },
    { sql: `INSERT INTO pending_actions (section, action_type, entity_type, payload_json, summary, status, requested_by, requested_by_name, reviewed_by, reviewed_by_name, reviewed_at)
        VALUES ('pos', 'discount', 'sale', @payload, @summary, @status, @me, @name, @admin, @adminName, CASE WHEN @admin IS NOT NULL THEN CURRENT_TIMESTAMP END) RETURNING *`,
      params: { payload: JSON.stringify(payload), summary: [percent === null ? 'Lower price' : `Discount ${percent}%`, payload.item?.name].filter(Boolean).join(': '), status: admin ? 'approved' : 'open',
        me: Number(ask.user.id), name: actorSnapshot(ask.user), admin: admin ? admin.id : null, adminName: admin ? admin.username : null } },
  ])
  const row = inserted.results[0] as unknown as PendingActionRow
  if (!admin) {
    const alerts = (globalThis as unknown as Record<symbol, ReviewAlertHook | undefined>)[Symbol.for('business-os.review-alert.v1')]
    try { await alerts?.announce(env, { kind: 'created', row }) } catch { /* an alert never fails the request it announces */ }
  }
  return row
}

/** The cashier's own request, for the till. */
export async function ownDiscountRequest(db: Db, id: unknown, userId: number): Promise<PendingActionRow | null> {
  const row = await readRequest(db, id)
  return row && isDiscountRequest(row) && Number(row.requested_by) === userId ? row : null
}

/** The cashier no longer needs an answer. True when the request was still waiting. */
export async function endDiscountRequest(db: Db, id: unknown, userId: number): Promise<boolean> {
  if (!Number.isSafeInteger(Number(id))) return false
  const result = await db.prepare(`UPDATE pending_actions SET status = 'ended', updated_at = CURRENT_TIMESTAMP WHERE id = @id AND status = 'open' AND requested_by = @me AND ${DISCOUNT_ROWS}`).run({ id: Number(id), me: userId })
  return result.changes > 0
}

export type WaitingDiscount = { id: number; percent: number | null; item: DiscountPayload['item']; item_count: number; before_usd: number; after_usd: number; reason: string; who: string | null; branch: string | null; below_cost: boolean; created_at: string }

/** The requests that wait for this person: sent to them or to everyone, not their own, and still in time. */
export async function waitingDiscounts(db: Db, user: SessionUser): Promise<WaitingDiscount[]> {
  if (!canApproveDiscount(user)) return []
  const rows = await db.prepare(`SELECT * FROM pending_actions WHERE status = 'open' AND ${DISCOUNT_ROWS} ORDER BY id`).all<PendingActionRow>()
  return rows.flatMap((row) => {
    const payload = Number(row.requested_by) !== Number(user.id) && discountRequestStatus(row) === 'open' ? payloadOf(row) : null
    if (!payload || (payload.send_to !== null && payload.send_to !== Number(user.id))) return []
    return [{ id: row.id, percent: payload.percent, item: payload.item, item_count: payload.item_count, before_usd: payload.before_usd, after_usd: payload.after_usd, reason: payload.reason,
      who: row.requested_by_name, branch: payload.branch_name, below_cost: payload.below_cost, created_at: row.created_at }]
  })
}
