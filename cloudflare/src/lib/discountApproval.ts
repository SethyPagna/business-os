import type { Env } from '../index'
import type { SessionUser } from './auth'
import type { getDb } from './db'
import type { ConfirmingAdmin } from './destructiveStepUp'
import type { ReviewAlertHook } from './reviewAlert'
import { canViewAcquisitionCosts } from './acquisitionCostAccess'
import { actorSnapshot } from './actorSnapshot'
import { buildAuditStatement } from './audit'
import { DISCOUNT_LIMIT_SETTING, discountAsked, discountCovered, discountForCustomer, discountLimitPercent, discountNeed, discountStillAsAsked, knownCostUsd, pricedByHand, type DiscountAsked, type DiscountedLine, type DiscountNeed } from './discountLimit'
import { divideMoney4, multiplyMoney4, sellingPriceCeilCent, subtractMoney4, sumMoney4 } from './moneyPrecision'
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

/** What a discount is about, in the words and figures people read: in the pop-up and the bell, on the Review page, in Logs and in the sale's history. One product is told by the
 * price of one piece; several, and a discount on the whole sale, by their sum. */
type DiscountFacts = {
  /** Several products come with their quantities: "Serum × 2, Soap × 1". */
  product: string
  quantity: number
  item_count: number
  whole_sale?: true
  /** Null where the shop has set no price. */
  price_before_usd: number | null
  price_after_usd: number
  percent: number | null
}

/** An answer with another price than the one asked for. `asked` is the order that may be sold with it, and no other. */
type DiscountAnswer = { price_usd: number; percent: number | null; note: string | null; asked: DiscountAsked }

/** What the request says. `below_cost` is a cost key: lib/acquisitionCostAccess.ts takes it out of every answer to somebody without the cost right. */
type DiscountPayload = {
  client_request_id: string
  branch_id: number
  branch_name: string | null
  send_to: number | null
  reason: string
  limit: number
  below_cost: boolean
  facts: DiscountFacts
  /** The customer of the order as it was asked, null for nobody in particular. */
  customer: { id: number; name: string | null } | null
  asked: DiscountAsked
  answer?: DiscountAnswer
  /** The sale that the yes was used for; pending_actions.entity_id is its id. */
  receipt_number?: string
  ended?: 'withdrawn' | 'asked_again' | 'expired'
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

type FirstChange = { sale_item_id: number; before_json: string | null; amount_before_usd: number }

/** The price per piece that a line of a sale from before prices were kept with it was first recorded at: the one kept with a line that was added later, what its first change says was there before, or its own. */
function firstRecordedPrice(line: Record<string, unknown>, first: FirstChange | undefined): number {
  const [kept] = recordedDiscountLines([line])
  if (kept) return divideMoney4(sumMoney4([kept.total_usd, kept.off_by_hand_usd]), kept.quantity)
  const before: Record<string, unknown> = first ? { applied_price_usd: first.amount_before_usd, ...JSON.parse(first.before_json || '{}') } : line
  const amount = (field: string) => Number(before[field]) || 0
  return before.base_price_usd == null ? sumMoney4([amount('applied_price_usd'), amount('manual_discount_usd')]) : Math.max(0, subtractMoney4(amount('base_price_usd'), amount('product_discount_usd')))
}

export const oldSaleLineKey = (saleItemId: unknown): string => `old:${saleItemId}`

/** Lines of such a sale as they are after a change, each compared with the price it was first recorded at: a change is never the starting point of the next one. `recorded` are
 * its lines before the change. */
export async function oldSaleDiscountLines(db: Db, saleId: number, recorded: readonly Record<string, unknown>[], after: readonly Record<string, unknown>[], exchangeRate: number): Promise<DiscountedLine[]> {
  if (!after.length) return []
  const changes = await db.prepare('SELECT sale_item_id, before_json, amount_before_usd FROM sale_amendments WHERE sale_id = @sale AND amount_before_usd IS NOT NULL ORDER BY id DESC').all<FirstChange>({ sale: saleId })
  const firstOf = new Map(changes.map((change) => [Number(change.sale_item_id), change])), before = new Map(recorded.map((line) => [Number(line.id), line]))
  return after.map((line) => {
    const id = Number(line.id), quantity = Number(line.quantity) || 0, price = firstRecordedPrice(before.get(id) ?? line, firstOf.get(id))
    const total = line.total_usd == null ? multiplyMoney4(Number(line.applied_price_usd) || 0, quantity) : Number(line.total_usd) || 0
    return { key: oldSaleLineKey(id), product_id: Number(line.product_id) || 0, quantity, total_usd: total, off_by_hand_usd: Math.max(0, subtractMoney4(multiplyMoney4(price, quantity), total)),
      no_shop_price: !(price > 0), cost_usd: lineCost(line, quantity, exchangeRate) }
  })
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

const percentOff = (before: number | null, after: number): number | null => before !== null && before > after ? Math.round((before - after) / before * 10000) / 100 : null
const NAMES_SHOWN = 5

/** Everything that was taken off by hand, never which part of it needs an OK: that would tell which line is below its cost. */
function discountFacts(lines: readonly DiscountedLine[], saleDiscountUsd: number, nameOf: (productId: number) => string): DiscountFacts {
  const whole = saleDiscountUsd > 0, about = whole ? lines : lines.filter(pricedByHand), one = about.length === 1 ? about[0] : null
  const names = one ? [nameOf(one.product_id)] : about.slice(0, NAMES_SHOWN).map((line) => `${nameOf(line.product_id)} × ${line.quantity}`)
  if (about.length > names.length) names.push(`+${about.length - names.length}`)
  const total = sumMoney4(about.map((line) => line.total_usd)), before = sumMoney4([total, ...about.map((line) => line.off_by_hand_usd)]), after = subtractMoney4(total, saleDiscountUsd)
  const shown = (amount: number) => one && !whole ? divideMoney4(amount, one.quantity) : amount
  return { product: names.join(', '), quantity: about.reduce((sum, line) => sum + line.quantity, 0), item_count: about.length, ...(whole ? { whole_sale: true as const } : {}),
    price_before_usd: before > after ? shown(before) : null, price_after_usd: shown(after), percent: percentOff(before, after) }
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
/** The discount of a sale as its history keeps it: which request it was, what was given, for whom, and who said yes. An administrator's own discount has no request. */
export type DiscountRecord = DiscountFacts & {
  request_id: number | null; limit: number; below_cost: boolean; customer_name: string | null; branch_name: string | null; reason: string | null; note: string | null
  requested_by: string | null; reviewed_by: string | null; reviewed_at: string | null; price_asked_usd?: number
}

// A till page from before the request existed shows this text as it is, so it says both languages and the way on: the order is kept over a reload.
const OK_REQUIRED = 'This price needs an OK: reload the page to ask for it. តម្លៃនេះត្រូវការការអនុម័ត៖ សូមផ្ទុកទំព័រឡើងវិញ ដើម្បីស្នើសុំ។'
const OK_WAITING = 'This price is still waiting for an OK.'

type SaleWords = { nameOf: (productId: number) => string; customerName: string | null; branchName: string | null }

/** An administrator's own discount is recorded whenever the shop has a limit, also a small one: an entry for a small one alone would tell every reader that it is below cost. */
function ownDiscountRecord(user: SessionUser, facts: DiscountFacts, found: { need: DiscountNeed | null; limit: number }, sale: SaleWords): DiscountRecord {
  const me = actorSnapshot(user)
  return { request_id: null, ...facts, limit: found.limit, below_cost: found.need?.below_cost ?? false, customer_name: sale.customerName, branch_name: sale.branchName, reason: null, note: null,
    requested_by: me, reviewed_by: me, reviewed_at: null }
}

/** Whether a sale may be recorded with the discounts it carries. An administrator needs nobody's yes. A yes that the sale names is recorded also when none was needed, for the same
 * reason as an administrator's small discount. */
export async function checkSaleDiscount(db: Db, sale: SaleWords & {
  user: SessionUser; lines: readonly DiscountedLine[]; saleDiscountUsd: number; branchId: number; customerId: number | null; requestId: string | null; approval: unknown
}): Promise<{ refusal: DiscountRefusal } | { confirmed: DiscountRecord | null }> {
  const found = await readDiscountNeed(db, sale.lines, sale.saleDiscountUsd), need = found?.need ?? null
  const facts = () => discountFacts(sale.lines, sale.saleDiscountUsd, sale.nameOf)
  if (isAdminControlUser(sale.user)) return { confirmed: found ? ownDiscountRecord(sale.user, facts(), found, sale) : null }
  const row = await readRequest(db, sale.approval)
  const payload = row && isDiscountRequest(row) && Number(row.requested_by) === Number(sale.user.id) ? payloadOf(row) : null
  const good = payload?.answer?.asked ?? payload?.asked
  const covers = good && payload!.client_request_id === sale.requestId && payload!.branch_id === sale.branchId && discountForCustomer(payload!.customer?.id ?? null, sale.customerId)
    && (need ? discountCovered(need, good, sale.lines, sale.saleDiscountUsd) : discountStillAsAsked(good, sale.lines, sale.saleDiscountUsd))
  const status = covers ? discountRequestStatus(row!) : null
  if (status === 'approved') {
    return { confirmed: { request_id: row!.id, ...facts(), limit: found?.limit ?? payload!.limit, below_cost: need?.below_cost ?? false, customer_name: sale.customerName, branch_name: sale.branchName, reason: payload!.reason,
      note: payload!.answer?.note ?? null, requested_by: row!.requested_by_name, reviewed_by: row!.reviewed_by_name, reviewed_at: row!.reviewed_at, ...(payload!.answer ? { price_asked_usd: payload!.facts.price_after_usd } : {}) } }
  }
  if (!need) return { confirmed: null }
  const params = { limit: found!.limit, percent: need.percent }
  return { refusal: status === 'open' ? { error: OK_WAITING, code: 'discount_ok_waiting', params } : { error: OK_REQUIRED, code: 'discount_ok_required', params } }
}

/** The result of a request, written with the sale that the yes was used for. */
export const discountUsedStatement = (requestId: number, saleWriteKey: string) => ({
  sql: `UPDATE pending_actions SET entity_id = s.id, payload_json = json_set(pending_actions.payload_json, '$.receipt_number', s.receipt_number), updated_at = CURRENT_TIMESTAMP
    FROM sales s WHERE pending_actions.id = @request AND pending_actions.entity_id IS NULL AND s.client_request_id = @sale_write_key AND s.client_request_id <> ''`,
  params: { request: requestId, sale_write_key: saleWriteKey },
})

/** Whether a change has to answer for the discount on the whole sale: it leaves less to carry it, makes its percentage higher, or adds a line that falls below its cost by its share. */
async function wholeSaleCounts(after: { lines: readonly DiscountedLine[]; saleDiscountUsd: number; lessIsLeft: boolean; before: () => DiscountedLine[] | Promise<DiscountedLine[]> }, changed: readonly DiscountedLine[]): Promise<boolean> {
  if (after.lessIsLeft) return true
  const sum = (lines: readonly DiscountedLine[], of: (line: DiscountedLine) => number) => lines.reduce((total, line) => total + of(line), 0)
  const total = sum(after.lines, (line) => line.total_usd), left = total > 0 ? 1 - after.saleDiscountUsd / total : 0
  if (changed.some((line) => Number(line.cost_usd) - line.total_usd * left > 0.005)) return true
  const share = (lines: readonly DiscountedLine[]) => { const off = sum(lines, (line) => line.off_by_hand_usd), full = sum(lines, (line) => line.total_usd) + off; return full > 0 ? (off + after.saleDiscountUsd) / full : 1 }
  return share(after.lines) > share(await after.before()) + 1e-9
}

/** A recorded sale as a change would leave it. There is no order that could wait for an answer, so only an administrator goes beyond the limit here. `changed` are the lines that are
 * new, cheaper or more than before; an OK was for the pieces it was asked for. A discount on the whole sale weighs more when less is left, and a new line gets its share of it. */
export async function checkEditedDiscount(db: Db, user: SessionUser, after: SaleWords & { lines: readonly DiscountedLine[]; changed: ReadonlySet<string>; saleDiscountUsd: number; lessIsLeft: boolean; before: () => DiscountedLine[] | Promise<DiscountedLine[]> }): Promise<{ refusal: DiscountRefusal | null; confirmed: DiscountRecord | null }> {
  const fine = { refusal: null, confirmed: null }
  if (!(after.changed.size || after.lessIsLeft)) return fine
  const changed = after.lines.filter((line) => after.changed.has(line.key))
  const found = await readDiscountNeed(db, after.saleDiscountUsd > 0 ? after.lines : changed, after.saleDiscountUsd)
  if (!found) return fine
  if (isAdminControlUser(user)) {
    const facts = changed.some(pricedByHand) ? discountFacts(changed, 0, after.nameOf) : after.saleDiscountUsd > 0 ? discountFacts(after.lines, after.saleDiscountUsd, after.nameOf) : null
    return facts ? { refusal: null, confirmed: ownDiscountRecord(user, facts, found, after) } : fine
  }
  const reasons = [...(found.need?.sale && await wholeSaleCounts(after, changed) ? [found.need.sale] : []), ...(found.need?.lines ?? []).filter((line) => after.changed.has(line.key))], percents = reasons.flatMap((reason) => reason.percent ?? [])
  if (!reasons.length) return fine
  return { refusal: { error: 'This price needs an admin. Ask an admin to change the sale.', code: 'discount_admin_only', params: { limit: found.limit, percent: percents.length ? Math.max(...percents) : null } }, confirmed: null }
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
  return { id: row.id, status: discountRequestStatus(row), by: row.reviewed_by_name, why: row.reject_reason, percent: payload?.facts.percent ?? null, customer_id: payload?.customer?.id ?? null, asked: payload?.asked ?? null, answer: payload?.answer ?? null }
}

/** One entry of the history for each step of a request, written together with that step. The sale that uses the yes has an entry of its own (DiscountRecord). */
function stepEntry(step: 'asked' | 'approved' | 'changed' | 'rejected' | 'withdrawn', by: { id: number; name: string | null }, request: { id: number } | { newestOf: number }, payload: DiscountPayload, people: { requested_by: string | null; reviewed_by?: string | null; note?: string | null }) {
  const { facts, answer, limit, below_cost, customer, branch_name, reason } = payload
  const details = { ...facts, ...(answer ? { price_answered_usd: answer.price_usd, percent_answered: answer.percent } : {}), limit, below_cost, customer_name: customer?.name ?? null, branch_name, reason, ...people }
  return buildAuditStatement(by.id, by.name, `discount_${step}`, 'discount_request', 'id' in request ? request.id : null, details, undefined, 'id' in request ? { onlyAfterChange: true }
    : { entityIdSubquery: { sql: '(SELECT CAST(id AS TEXT) FROM pending_actions WHERE requested_by = @newest_of ORDER BY id DESC LIMIT 1)', params: { newest_of: request.newestOf } } })
}

/** A request that nobody waits for any more, with its entry. Nothing is written when it has been answered meanwhile. */
const endStatements = (row: PendingActionRow, payload: DiscountPayload, user: SessionUser, ended: 'withdrawn' | 'asked_again') => [
  { sql: `UPDATE pending_actions SET status = 'ended', payload_json = json_set(payload_json, '$.ended', @ended), updated_at = CURRENT_TIMESTAMP WHERE id = @id AND status = 'open'`, params: { id: row.id, ended } },
  stepEntry('withdrawn', { id: Number(user.id), name: actorSnapshot(user) }, { id: row.id }, payload, { requested_by: row.requested_by_name }),
]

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
  user: SessionUser; requestId: string; branch: { id: number; name: string | null }; customer: DiscountPayload['customer']; lines: readonly DiscountedLine[]; nameOf: (productId: number) => string; saleDiscountUsd: number
  reason: string; sendTo: number | null; confirm: () => Promise<ConfirmingAdmin | Response | null>
}): Promise<PendingActionRow | Response | null> {
  const found = isAdminControlUser(ask.user) ? null : await readDiscountNeed(db, ask.lines, ask.saleDiscountUsd)
  if (!found) return null
  const admin = await ask.confirm()
  if (admin instanceof Response) return admin
  const me = Number(ask.user.id), name = actorSnapshot(ask.user), facts = discountFacts(ask.lines, ask.saleDiscountUsd, ask.nameOf)
  const payload: DiscountPayload = {
    client_request_id: ask.requestId, branch_id: ask.branch.id, branch_name: ask.branch.name, send_to: ask.sendTo, reason: ask.reason, limit: found.limit, below_cost: found.need?.below_cost ?? false,
    facts, customer: ask.customer, asked: discountAsked(ask.lines, ask.saleDiscountUsd),
  }
  // The plus keeps the database on the few open requests; by person it read every request that person ever made.
  const earlier = await db.prepare(`SELECT * FROM pending_actions WHERE status = 'open' AND ${DISCOUNT_ROWS} AND +requested_by = @me AND json_extract(payload_json, '$.client_request_id') = @request`)
    .all<PendingActionRow>({ me, request: ask.requestId })
  const statements = [
    ...earlier.flatMap((row) => { const before = payloadOf(row); return before ? endStatements(row, before, ask.user, 'asked_again') : [] }),
    { sql: `UPDATE pending_actions SET status = 'ended', payload_json = json_set(payload_json, '$.ended', 'expired'), updated_at = CURRENT_TIMESTAMP WHERE status = 'open' AND ${DISCOUNT_ROWS} AND created_at < datetime('now', @ended)`,
      params: { ended: `-${DISCOUNT_REQUEST_MINUTES} minutes` } },
    { sql: `INSERT INTO pending_actions (section, action_type, entity_type, payload_json, summary, status, requested_by, requested_by_name, reviewed_by, reviewed_by_name, reviewed_at)
        VALUES ('pos', 'discount', 'sale', @payload, @summary, @status, @me, @name, @admin, @adminName, CASE WHEN @admin IS NOT NULL THEN CURRENT_TIMESTAMP END) RETURNING *`,
      params: { payload: JSON.stringify(payload), summary: `${facts.percent === null ? 'Lower price' : `Discount ${facts.percent}%`}: ${facts.product}`, status: admin ? 'approved' : 'open',
        me, name, admin: admin ? admin.id : null, adminName: admin ? admin.username : null } },
  ]
  const inserted = statements.length - 1
  const results = await db.batch([...statements, stepEntry('asked', { id: me, name }, { newestOf: me }, payload, { requested_by: name }),
    ...(admin ? [stepEntry('approved', { id: admin.id, name: admin.username }, { newestOf: me }, payload, { requested_by: name, reviewed_by: admin.username })] : [])])
  const row = results[inserted].results[0] as unknown as PendingActionRow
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
export async function endDiscountRequest(db: Db, id: unknown, user: SessionUser): Promise<boolean> {
  const row = await ownDiscountRequest(db, id, Number(user.id)), payload = row?.status === 'open' ? payloadOf(row) : null
  if (!payload) return false
  const [ended] = await db.batch(endStatements(row!, payload, user, 'withdrawn'))
  return ended.meta.changes > 0
}

/** The highest price that may be answered: what was asked is a discount, not a rise. For the whole sale that is the sum of its lines, whose own discounts stay. */
const highestAnswer = ({ asked, facts }: DiscountPayload): number | null => asked.sale ? sumMoney4(asked.lines.map((line) => line.total_usd)) : facts.price_before_usd
/** One number can answer the price of one product or of the whole sale, not several prices at once. */
const canChange = ({ asked, facts }: DiscountPayload): boolean => asked.sale || facts.item_count === 1

function answerAt(payload: DiscountPayload, price: unknown, note: string | null): DiscountAnswer | null {
  const { asked, facts } = payload, highest = highestAnswer(payload), most = highest ?? 1_000_000
  if (!canChange(payload) || typeof price !== 'number' || !(price >= 0 && price <= most)) return null
  // Whole cents, as the till types a price.
  const price_usd = sellingPriceCeilCent(price)
  if (price_usd > most) return null
  return { price_usd, percent: percentOff(facts.price_before_usd, price_usd), note, asked: asked.sale ? { ...asked, discount_usd: subtractMoney4(highest!, price_usd) }
    : { ...asked, lines: asked.lines.map((line) => line.asked ? { ...line, total_usd: multiplyMoney4(price_usd, line.quantity) } : line) } }
}

/** Somebody who may approve answers: no, yes as it was asked, or yes at another price, which is then the only one that may be sold. False when somebody else was first. */
export async function answerDiscountRequest(db: Db, row: PendingActionRow, user: SessionUser, answer: { rejected: string | null } | { price_usd: unknown; note: unknown }): Promise<boolean | DiscountAskRefusal> {
  const payload = payloadOf(row)
  if (!payload) return false
  const rejected = 'rejected' in answer, name = actorSnapshot(user)
  let step: 'approved' | 'changed' | 'rejected' = rejected ? 'rejected' : 'approved', note = rejected ? answer.rejected : null
  if (!rejected && answer.price_usd !== undefined) {
    note = typeof answer.note === 'string' ? answer.note.trim() || null : null
    if (note && note.length > DISCOUNT_REASON_MAX_LENGTH) return { refusal: { error: `Reason is too long (max ${DISCOUNT_REASON_MAX_LENGTH} characters)`, code: 'reason_too_long' } }
    const changed = answerAt(payload, answer.price_usd, note)
    if (!changed) return { refusal: { error: 'Enter a price between 0 and the normal price.', code: 'discount_price_invalid' } }
    payload.answer = changed
    if (changed.price_usd !== payload.facts.price_after_usd) step = 'changed'
  }
  const [updated] = await db.batch([
    { sql: `UPDATE pending_actions SET status = @status, reviewed_by = @by, reviewed_by_name = @name, reviewed_at = CURRENT_TIMESTAMP, reject_reason = @why, payload_json = @payload, updated_at = CURRENT_TIMESTAMP
        WHERE id = @id AND status = 'open'`,
      params: { id: row.id, status: rejected ? 'rejected' : 'approved', by: Number(user.id), name, why: rejected ? note : null, payload: JSON.stringify(payload) } },
    stepEntry(step, { id: Number(user.id), name }, { id: row.id }, payload, { requested_by: row.requested_by_name, reviewed_by: name, ...(note ? { note } : {}) }),
  ])
  return updated.meta.changes > 0
}

/** How a request ended. One that was never used says why. */
function discountOutcome(row: PendingActionRow, payload: DiscountPayload): 'open' | 'approved' | 'used' | 'not_used' | 'rejected' | 'withdrawn' | 'asked_again' | 'expired' {
  if (row.status === 'rejected') return 'rejected'
  if (row.status === 'approved') return row.entity_id !== null ? 'used' : discountRequestStatus(row) === 'approved' ? 'approved' : 'not_used'
  return payload.ended ?? (discountRequestStatus(row) === 'open' ? 'open' : 'expired')
}

/** What people read of a request. The customer is for those who may answer it. */
function shownDiscount(row: PendingActionRow, payload: DiscountPayload, user: SessionUser) {
  const { facts, customer, reason, branch_name, below_cost, answer, receipt_number } = payload
  return { ...facts, ...(canApproveDiscount(user) ? { customer_name: customer?.name ?? null } : {}), reason, branch_name, below_cost, can_change: canChange(payload), highest_usd: highestAnswer(payload), outcome: discountOutcome(row, payload),
    ...(answer ? { answer: { price_usd: answer.price_usd, percent: answer.percent, note: answer.note } } : {}), ...(receipt_number ? { receipt_number } : {}) }
}

/** A row of the review queue with what people read of it; the rest of a discount request only binds the yes to one order. */
export function reviewRowShown(row: PendingActionRow, user: SessionUser): PendingActionRow {
  const payload = isDiscountRequest(row) ? payloadOf(row) : null
  return payload ? { ...row, payload_json: JSON.stringify(shownDiscount(row, payload, user)) } : row
}

export type WaitingDiscount = ReturnType<typeof shownDiscount> & { id: number; requested_by: string | null; created_at: string }

/** The requests that wait for this person: sent to them or to everyone, not their own, and still in time. */
export async function waitingDiscounts(db: Db, user: SessionUser): Promise<WaitingDiscount[]> {
  if (!canApproveDiscount(user)) return []
  const rows = await db.prepare(`SELECT * FROM pending_actions WHERE status = 'open' AND ${DISCOUNT_ROWS} ORDER BY id`).all<PendingActionRow>()
  return rows.flatMap((row) => {
    const payload = Number(row.requested_by) !== Number(user.id) && discountRequestStatus(row) === 'open' ? payloadOf(row) : null
    if (!payload || (payload.send_to !== null && payload.send_to !== Number(user.id))) return []
    return [{ id: row.id, ...shownDiscount(row, payload, user), requested_by: row.requested_by_name, created_at: row.created_at }]
  })
}
