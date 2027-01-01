import { countRawRows, executeStockTransaction, executeRawStockTransaction, StockTransactionUnavailableError, StockTransactionOutcomeUnknownError } from './stockTransaction'
import { assertProductStatusInput, assertProductsActive, productStockGuardError, productStockGuardStatement } from './productStockGuard'
// Shared product row-write helpers -- extracted from routes/products.ts
// (part 152) so lib/reviewApply.ts's Products appliers can replay an
// approved create/update through the EXACT same write path the route
// uses directly, without lib/ importing from routes/ (a route file can
// pull in Hono, auth, rate-limiting, etc. that a pure lib module has no
// business depending on, and it breaks every pure-source test harness
// that loads lib/ files in isolation). routes/products.ts re-exports
// these same functions for its own use so no call site elsewhere needed
// to change its import path.

import { getDb } from './db'
import { getExpectedUpdatedAt } from './conflictControl'
import { tableColumnSet } from './schemaProbe'
import { sanitizeMediaList } from './media'
import { dateToBatchCode, typedDateForStorage } from './batchCode'
import { businessToday } from './businessDateWindow'
import { normalizeSearchText, compactSearchText, foldNativeDigits } from './searchMatch'
import { MAX_IMAGES_PER_PRODUCT } from './importImageMatch'
import type { Env } from '../index'
import { roundMoney4, sellingPriceCeilCent, subtractDecimalSum } from './moneyPrecision'
import { planManualCostChange, catalogCostRecomputeStatement, typedCostEntryAfterWriteStatement, mirrorCostColumns, isCostRoundingOnly } from './catalogCostRecompute'
import { requireReceivingBranch, receivingBranchAssertion, ReceivingBranchError, isReceivingBranchError, RECEIVING_BRANCH_INACTIVE } from './receivingBranch'
import {
  BRANCH_REDIRECT_TARGET_INVALID_CODE, BRANCH_REDIRECT_TARGET_INVALID_ERROR, addressedStatements, branchEffectRefusal, isBranchRedirectGuardError,
  requestBranchEffect, type RedirectTarget,
} from './branchRedirectWrite'
import { pendingActionApprovalStatements, type PendingActionRow, type ReviewPendingActionInput } from './pendingActions'
import { buildAuditStatement } from './audit'
import {
  completedStockMutationReceiptStatement, normalizeStockMutationRequestId, storedStockMutationAnswer, STOCK_MUTATION_INVALID_ID, STOCK_MUTATION_REQUEST_ID_REQUIRED, PRODUCT_ALREADY_SAVED, PRODUCT_SAVE_IN_FLIGHT, PRODUCT_SAVE_UNKNOWN,
} from './stockMutationReceipt'
import { canonicalProductDiscountColumns, PRODUCT_DISCOUNT_PRICE_FIELDS } from './productDiscountGate'
import { explicitCostReviewConfirmationStatements } from './productCostReview'

export const PRODUCT_MONEY_VERSION = 'product_money_policy_version'
export const PRODUCT_MONEY_PLAN = '_product_money_write_plan'
const PRODUCT_MONEY_FIELDS_V1 = ['cost_price_usd', 'cost_price_khr', 'selling_price_usd', 'selling_price_khr', 'wholesale_price_usd', 'wholesale_price_khr'] as const
const PRODUCT_MONEY_FIELDS_V2 = [...PRODUCT_MONEY_FIELDS_V1, 'purchase_price_usd', 'purchase_price_khr'] as const
const LATEST_PRODUCT_MONEY_POLICY_VERSION = 2 as const
type ProductMoneyField = typeof PRODUCT_MONEY_FIELDS_V2[number]
type MoneyBefore = Record<ProductMoneyField, number | null> & { updated_at: string | null; name: string | null }
type MoneyPlan = { version: 1 | 2; kind: 'create' | 'update'; product_id: number | null; before: Partial<MoneyBefore> | null; after: Partial<Record<ProductMoneyField, number | null>>; group_rename: { from: string; to: string; members: Record<string, unknown>[]; target_members: Record<string, unknown>[] } | null }
export class ProductMoneyWriteError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) { super(message); this.name = 'ProductMoneyWriteError' }
}
// D1 parses with expression depth 100 and a chained AND costs about three levels
// per term, so a whole product row's equality guard is joined as a balanced tree.
// Kept local: this lib is loaded on its own by pure-source tests.
async function runCounted(statement: D1PreparedStatement): Promise<D1Result> {
  const result = await statement.run()
  countRawRows(result)
  return result
}

function joinBalanced(terms: readonly string[]): string {
  if (terms.length === 1) return terms[0]
  const middle = Math.ceil(terms.length / 2)
  return `(${joinBalanced(terms.slice(0, middle))} AND ${joinBalanced(terms.slice(middle))})`
}

function invalidMoneyPlan(): never {
  throw new ProductMoneyWriteError('product_money_plan_invalid', 'The saved product price plan is invalid. Submit a new product edit.')
}
const owns = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key)
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const groupSnapshotBytes = (source: unknown[], target: unknown[]) => new TextEncoder().encode(JSON.stringify([source, target])).byteLength
function moneyInput(value: unknown): number | null {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return null
  if ((typeof value !== 'number' && typeof value !== 'string') || !Number.isFinite(Number(value)) || Number(value) < 0) {
    throw new ProductMoneyWriteError('product_money_invalid', 'Prices must be finite non-negative numbers.', 400)
  }
  return Number(value)
}
function moneyFields(version: MoneyPlan['version']): readonly ProductMoneyField[] {
  return version === 1 ? PRODUCT_MONEY_FIELDS_V1 : PRODUCT_MONEY_FIELDS_V2
}
// The four columns a cost lives in (cost and its purchase twin, USD and KHR): stored to 4 places, nearest, half away from zero (owner rule).
const ROUNDED_COST_COLUMNS = ['cost_price_usd', 'cost_price_khr', 'purchase_price_usd', 'purchase_price_khr'] as const
const isCostField = (field: string) => (ROUNDED_COST_COLUMNS as readonly string[]).includes(field)
/**
 * Rounds the cost columns of a product row payload in place. The single door for a row that reaches the database without a money plan (an
 * approved request queued before 13 Sep 2026, a stock-session or review create): a plan already rounds, and rounding a 4-place value is a
 * no-op. A null, blank or non-numeric value is left for the validators that already own it.
 */
export function roundProductCostPayload<T extends Record<string, unknown>>(payload: T): T {
  const writable: Record<string, unknown> = payload
  for (const field of ROUNDED_COST_COLUMNS) {
    const value = writable[field]
    if (value == null || (typeof value === 'string' && value.trim() === '')) continue
    if ((typeof value !== 'number' && typeof value !== 'string') || !Number.isFinite(Number(value))) continue
    writable[field] = roundMoney4(value)
  }
  return payload
}
function nextMoney(field: ProductMoneyField, value: unknown, before?: number | null): number | null {
  const parsed = moneyInput(value)
  // A no-op must not reprice an authoritative historical value, even >4dp -- except a cost: costs are stored to 4 places, so a cost that
  // still holds more is rounded when the product is saved (and that rounding is not a typed cost, see isCostRoundingOnly).
  const keepsHistorical = !isCostField(field)
  if (parsed === before && (parsed === null || (keepsHistorical && typeof value === 'number'))) return before ?? null
  if (parsed == null) return null
  try {
    if (keepsHistorical && parsed === before && before != null && subtractDecimalSum(value as string, [before]) === '0') return before
    // USD has cents. KHR catalog money is retained at nearest4, not forced
    // into USD cents or a new physical-cash denomination convention.
    return field === 'selling_price_usd' || field === 'wholesale_price_usd'
      ? sellingPriceCeilCent(value as string | number) : roundMoney4(value as string | number)
  } catch { throw new ProductMoneyWriteError('product_money_invalid', 'The price is outside the supported range.', 400) }
}
export function readProductMoneyPlan(body: Record<string, unknown>): MoneyPlan | null {
  if (!isRecord(body)) return invalidMoneyPlan()
  if (!owns(body, PRODUCT_MONEY_VERSION) && !owns(body, PRODUCT_MONEY_PLAN)) return null // historical queue/operation
  const version = body[PRODUCT_MONEY_VERSION]
  if (version !== 1 && version !== 2) return invalidMoneyPlan()
  const raw = body[PRODUCT_MONEY_PLAN]
  if (!isRecord(raw) || raw.version !== version || (raw.kind !== 'create' && raw.kind !== 'update') || !isRecord(raw.after)) return invalidMoneyPlan()
  const fields = moneyFields(version)
  // Version 1 predates purchase-price ownership. It remains readable only
  // in its exact six-field shape; purchase fields may never hitch a ride
  // outside that frozen plan and bypass its before-image guard.
  if (version === 1 && (owns(body, 'purchase_price_usd') || owns(body, 'purchase_price_khr'))) return invalidMoneyPlan()
  if (Object.keys(raw).sort().join(',') !== 'after,before,group_rename,kind,product_id,version') return invalidMoneyPlan()
  if (raw.kind === 'create' ? raw.product_id !== null || raw.before !== null : !Number.isSafeInteger(raw.product_id) || Number(raw.product_id) <= 0 || !isRecord(raw.before)) return invalidMoneyPlan()
  if (raw.kind === 'update') {
    const before = raw.before as Record<string, unknown>
    if (Object.keys(before).sort().join(',') !== [...fields, 'updated_at', 'name'].sort().join(',')) return invalidMoneyPlan()
    if (before.name !== null && typeof before.name !== 'string') return invalidMoneyPlan()
    if (!owns(before, 'updated_at') || (before.updated_at !== null && typeof before.updated_at !== 'string')) return invalidMoneyPlan()
    for (const field of fields) if (!owns(before, field) || (before[field] !== null && (typeof before[field] !== 'number' || !Number.isFinite(before[field])))) return invalidMoneyPlan()
  }
  if (Object.keys(raw.after).some(field => !fields.includes(field as ProductMoneyField))) return invalidMoneyPlan()
  if (raw.group_rename !== null) {
    const group = raw.group_rename
    if (raw.kind !== 'update' || !isRecord(group) || Object.keys(group).sort().join(',') !== 'from,members,target_members,to'
      || typeof group.from !== 'string' || !group.from || typeof group.to !== 'string' || !group.to
      || group.from !== String((raw.before as MoneyBefore).name || '').trim()
      || group.to !== String(body.name || '').trim() || asStoredKey(group.from) === asStoredKey(group.to)
      || Object.keys(raw.after).length) return invalidMoneyPlan()
    if (!Array.isArray(group.members) || !group.members.length || !Array.isArray(group.target_members)
      || group.members.length + group.target_members.length > 500 || groupSnapshotBytes(group.members, group.target_members) > 500_000) return invalidMoneyPlan()
    const ids = new Set<number>()
    for (const [members, key] of [[group.members, asStoredKey(group.from)], [group.target_members, asStoredKey(group.to)]] as const) for (const member of members) {
      if (!isRecord(member) || !Number.isSafeInteger(member.id) || Number(member.id) <= 0 || ids.has(Number(member.id))
        || member.is_active !== 1 || member.name_key !== key
        || Object.entries(member).some(([key, value]) => !/^[a-z_][a-z_0-9]*$/i.test(key)
          || (value !== null && typeof value !== 'string' && (typeof value !== 'number' || !Number.isFinite(value))))) return invalidMoneyPlan()
      ids.add(Number(member.id))
    }
    if (!group.members.some(member => isRecord(member) && member.id === raw.product_id)) return invalidMoneyPlan()
  }
  for (const field of fields) {
    if (owns(body, field) !== owns(raw.after, field)) return invalidMoneyPlan()
    if (!owns(raw.after, field)) continue
    const after = raw.after[field]
    if (after !== null && (typeof after !== 'number' || !Number.isFinite(after) || after < 0)) return invalidMoneyPlan()
    // A plan saved before cost-4dp can hold a legacy cost over 4 places (typically one left unchanged beside an edited price). Such a cost is
    // accepted and stored rounded by the writers (roundProductCostPayload); only a figure that is not a cost must already be its own canonical form.
    const canonical = nextMoney(field, after, raw.kind === 'update' ? (raw.before as MoneyBefore)[field] : undefined)
    if (body[field] !== after || (!isCostField(field) && canonical !== after)) return invalidMoneyPlan()
  }
  return raw as unknown as MoneyPlan
}
// As SQLite makes products.name_key, lower(trim(name)): only A to Z are folded, so "Ô" stays as it is.
const asStoredKey = (value: unknown) => String(value).trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase())

/** New HTTP requests only. Never call this when replaying an old queued plan. */
export async function prepareProductMoneyWrite(env: Env, body: Record<string, unknown>, productId: number | null, expectedUpdatedAt?: string | null): Promise<void> {
  if (!isRecord(body)) throw new ProductMoneyWriteError('product_money_version_invalid', 'A product edit must be an object.', 400)
  if (owns(body, PRODUCT_MONEY_PLAN) || owns(body, PRODUCT_MONEY_VERSION)) {
    throw new ProductMoneyWriteError('product_money_version_invalid', 'Unsupported product price policy or client-supplied price plan.', 400)
  }
  const fields = PRODUCT_MONEY_FIELDS_V2.filter(field => owns(body, field))
  let before: MoneyBefore | null = null
  let groupRename = false
  if (productId != null) {
    const current = await getDb(env).prepare(`SELECT ${PRODUCT_MONEY_FIELDS_V2.join(',')}, updated_at, name FROM products WHERE id=@id`).get<MoneyBefore & { name: string | null }>({ id: productId })
    if (!current) throw new ProductMoneyWriteError('product_money_state_conflict', 'The product no longer exists.')
    const { name } = current
    before = current
    if (expectedUpdatedAt && String(current.updated_at || '').trim() !== expectedUpdatedAt) {
      throw new ProductMoneyWriteError('product_money_state_conflict', 'The product changed after the editor loaded. Refresh and submit a new edit.')
    }
    groupRename = body.__rename_scope === 'group' && body.name !== undefined && asStoredKey(name || '') !== asStoredKey(body.name)
  }
  const after: MoneyPlan['after'] = {}
  for (const field of fields) after[field] = nextMoney(field, body[field], before?.[field])
  // The till adds dollars: a riel price with no dollar price would sell for $0. A price already stored that way stays editable,
  // and Undo may put it back.
  for (const kind of body.restore_prices === true ? [] : ['selling', 'wholesale'] as const) {
    const pair = [`${kind}_price_usd`, `${kind}_price_khr`] as const
    const [usd, khr] = pair.map((field) => Number(field in after ? after[field] : before?.[field]) || 0)
    if (khr > 0 && usd <= 0 && pair.some((field) => field in after && (Number(after[field]) || 0) !== (Number(before?.[field]) || 0))) {
      throw new ProductMoneyWriteError('product_price_needs_usd', 'Enter a dollar price too. A riel price alone sells for $0. សូមបញ្ចូលតម្លៃដុល្លារផងដែរ។ បើមានតែតម្លៃរៀល នឹងលក់បាន $0។', 400)
    }
  }
  if (groupRename) {
    if (fields.some(field => after[field] !== before![field])) {
      throw new ProductMoneyWriteError('product_money_group_rename_requires_separate_save', 'Save changed prices separately from a product-group rename.', 400)
    }
    for (const field of fields) { delete body[field]; delete after[field] }
  }
  for (const field of Object.keys(after) as ProductMoneyField[]) body[field] = after[field]
  let group: MoneyPlan['group_rename'] = null
  if (groupRename) {
    const from = String(before!.name || '').trim()
    const to = String(body.name).trim()
    const members = await getDb(env).prepare('SELECT * FROM products WHERE name_key=@key AND is_active=1 ORDER BY id LIMIT 501').all<Record<string, unknown>>({ key: asStoredKey(from) })
    const target_members = await getDb(env).prepare('SELECT * FROM products WHERE name_key=@key AND is_active=1 ORDER BY id LIMIT 501').all<Record<string, unknown>>({ key: asStoredKey(to) })
    if (members.length + target_members.length > 500 || groupSnapshotBytes(members, target_members) > 500_000) throw new ProductMoneyWriteError('product_group_plan_too_large', 'The product group is too large for a guarded rename.', 400)
    group = { from, to, members, target_members }
  }
  body[PRODUCT_MONEY_VERSION] = LATEST_PRODUCT_MONEY_POLICY_VERSION
  body[PRODUCT_MONEY_PLAN] = { version: LATEST_PRODUCT_MONEY_POLICY_VERSION, kind: productId == null ? 'create' : 'update', product_id: productId, before, after,
    group_rename: group } satisfies MoneyPlan
  readProductMoneyPlan(body)
}

export function hasProductMoneyPolicy(body: unknown): boolean {
  return isRecord(body) && (owns(body, PRODUCT_MONEY_VERSION) || owns(body, PRODUCT_MONEY_PLAN))
}

// An edit is judged by the FIELDS the person saw and is changing, never by the row's time stamp: every sale moves updated_at.
// `seen` = the value each field had when the person opened the product.
export type ProductFieldChange = { field: string; from: unknown; to: unknown }
// Fields that are one thing: one of a group changed keeps all of it, and an Undo puts back all of it or none.
export const PRODUCT_EDIT_PAIRS = [['category', 'categories'], ['brand', 'brands'], ['image_path', 'image_gallery'],
  ['discount_enabled', 'discount_type', 'discount_percent', 'discount_amount_usd', 'discount_amount_khr', 'discount_starts_at', 'discount_ends_at'],
  ['selling_price_usd', 'selling_price_khr'], ['wholesale_price_usd', 'wholesale_price_khr'],
  ['cost_price_usd', 'purchase_price_usd'], ['cost_price_khr', 'purchase_price_khr']]
const blankFree = (value: unknown) => value === undefined || value === null ? '' : typeof value === 'boolean' ? Number(value) : typeof value === 'object' ? JSON.stringify(value) : value
// As the form states the figure: a sale price is whole cents (rounded up) and empty reads 0; a cost keeps four places, and
// there empty (unknown) is not 0.
function asTyped(value: unknown, field: string): unknown {
  const plain = blankFree(value)
  if (/^(selling|wholesale)_price_/.test(field)) return Math.ceil(Number(plain || 0) * 100 - 1e-7) / 100
  if (/^(cost|purchase)_price_/.test(field) && plain !== '' && Number.isFinite(Number(plain))) return Math.round(Number(plain) * 10000) / 10000
  return plain
}
export function sameProductValue(left: unknown, right: unknown, field = ''): boolean {
  const a = asTyped(left, field)
  const b = asTyped(right, field)
  if (a === b) return true
  // A number against its text; two texts (barcodes with a leading zero) stay as typed.
  return a !== '' && b !== '' && (typeof a === 'number' || typeof b === 'number') && Number(a) === Number(b)
}

/** Drops from `body` what the person did not change, and leaves in body.seen the seen values of what stays. */
export function keepProductEditChanges(body: Record<string, unknown>, seen: Record<string, unknown>): void {
  const untouched = (field: string) => !owns(body, field) || (owns(seen, field) && sameProductValue(body[field], seen[field], field))
  const paired = new Set(PRODUCT_EDIT_PAIRS.filter((pair) => !pair.every(untouched)).flat())
  const kept: Record<string, unknown> = {}
  for (const field of Object.keys(seen)) {
    if (!owns(body, field)) continue
    if (untouched(field) && !paired.has(field)) delete body[field]
    else kept[field] = seen[field]
  }
  // The row version the person SAW: a page that picked up a newer one after a refusal still shows the old values.
  if (owns(seen, 'updated_at')) kept.updated_at = seen.updated_at
  body.seen = kept
}

const isJudgedField = (field: string) => field !== 'updated_at' && field !== 'stock_quantity'

/** True when every column the edit writes has a before-value; otherwise it is judged by the row's time stamp. */
export async function productEditIsCovered(env: Env, body: Record<string, unknown>, seen: Record<string, unknown>): Promise<boolean> {
  const columns = await tableColumns(env, 'products')
  return Object.keys(body).every((field) => !columns.has(field) || !isJudgedField(field) || owns(seen, field))
}
async function storedProductValues(env: Env, id: number, fields: string[]): Promise<Record<string, unknown> | null> {
  if (!fields.length) return null
  return await getDb(env).prepare(`SELECT ${fields.map((field) => `"${field}"`).join(', ')} FROM products WHERE id = @id`).get<Record<string, unknown>>({ id }) ?? null
}

/**
 * The fields this edit writes that somebody else changed since they were seen (from = seen, to = stored now), and the stored
 * values of the rest: updateRow writes only while they still hold (body.guard).
 */
export async function productFieldClashes(env: Env, id: number, body: Record<string, unknown>, seen: Record<string, unknown>): Promise<{ clashes: ProductFieldChange[]; stored: Record<string, unknown> }> {
  const columns = await tableColumns(env, 'products')
  const fields = Object.keys(seen).filter((field) => owns(body, field) && columns.has(field) && isJudgedField(field))
  const current = await storedProductValues(env, id, fields)
  if (!current) return { clashes: [], stored: {} }
  const clashes = fields.filter((field) => field !== 'image_path' && !sameProductValue(current[field], seen[field], field) && !sameProductValue(current[field], body[field], field))
    .map((field) => ({ field, from: seen[field], to: current[field] }))
  return { clashes: await withoutCostsMovedByStock(env, id, body, clashes), stored: current }
}

// A sale moves the average cost by itself: a cost that changed is somebody's only when one was typed or received since the
// product was opened.
async function withoutCostsMovedByStock(env: Env, id: number, body: Record<string, unknown>, changes: ProductFieldChange[]): Promise<ProductFieldChange[]> {
  const known = (value: unknown) => blankFree(value) !== ''
  const moved = changes.filter((change) => /^(cost|purchase)_price_/.test(change.field) && known(change.from) && known(change.to))
  const since = (isRecord(body.seen) && String(body.seen.updated_at ?? '')) || getExpectedUpdatedAt(body)
  if (!moved.length || !since) return changes
  // Typed, received or corrected at a cost (a sale moves no received date's own stamp), or merged into.
  const typed = await getDb(env).prepare(`SELECT 1 AS found
    WHERE EXISTS (SELECT 1 FROM product_cost_entries WHERE product_id = @id AND datetime(created_at) >= datetime(@since))
       OR EXISTS (SELECT 1 FROM product_batches WHERE variant_product_id = @id AND unit_cost_usd IS NOT NULL
         AND (datetime(created_at) >= datetime(@since) OR datetime(updated_at) >= datetime(@since)))
       OR EXISTS (SELECT 1 FROM inventory_movements WHERE product_id = @id AND datetime(created_at) >= datetime(@since)
         AND movement_type = 'adjustment' AND reason LIKE '%) into this product --%')`)
    .get<{ found: number }>({ id, since })
  return typed ? changes : changes.filter((change) => !moved.includes(change))
}

/**
 * Undo / Redo. `body` holds the values to put back, `seen` the values the undone action wrote: a field is written only where the
 * product still holds what the action wrote. What changed since stays, and is returned as `kept`; a field without a `seen`
 * value is never written.
 */
export async function keepRestorableProductFields(env: Env, id: number, body: Record<string, unknown>, seen: Record<string, unknown>): Promise<{ kept: ProductFieldChange[]; stored: Record<string, unknown> }> {
  const columns = await tableColumns(env, 'products')
  const fields = Object.keys(body).filter((field) => columns.has(field) && isJudgedField(field))
  const current = await storedProductValues(env, id, fields.filter((field) => owns(seen, field)))
  const kept: ProductFieldChange[] = []
  const stored: Record<string, unknown> = {}
  for (const field of fields) {
    if (!current || !owns(seen, field)) delete body[field]
    else if (sameProductValue(current[field], body[field], field)) delete body[field]
    else if (!sameProductValue(current[field], seen[field], field)) {
      kept.push({ field, from: seen[field], to: current[field] })
      delete body[field]
    } else stored[field] = current[field]
  }
  for (const group of PRODUCT_EDIT_PAIRS) {
    if (kept.some((change) => group.includes(change.field))) for (const field of group) { delete body[field]; delete stored[field] }
  }
  if (!owns(seen, 'image_gallery')) delete body.image_gallery
  return { kept, stored }
}

/**
 * An older page's Undo / Redo sends the whole old row and no `seen`. What the action changed is taken from this person's
 * newest edit record of the product: a field goes back only if the request carries that record's old value. Costs are not in
 * the record, so such a request never writes one.
 */
export async function seenFromOwnLastEdit(env: Env, id: number, actorId: number, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const row = await getDb(env).prepare(`SELECT old_value, new_value FROM audit_logs
    WHERE entity = 'product' AND entity_id = @entityId AND action = 'update' AND user_id = @actorId ORDER BY id DESC LIMIT 1`)
    .get<{ old_value: string | null; new_value: string | null }>({ entityId: String(id), actorId })
  const read = (text: string | null | undefined): Record<string, unknown> => {
    try { const value = JSON.parse(text || '') as unknown; return isRecord(value) ? value : {} } catch { return {} }
  }
  const before = read(row?.old_value)
  const after = read(row?.new_value)
  return Object.fromEntries(Object.keys(after).filter((field) => owns(body, field) && owns(before, field) && sameProductValue(body[field], before[field])).map((field) => [field, after[field]]))
}

/** One sentence naming each clash; cost figures are named, never printed. */
export function productClashSentence(changes: ProductFieldChange[]): string {
  const shown = (value: unknown) => String(blankFree(value)) === '' ? 'empty' : `"${String(blankFree(value)).slice(0, 80)}"`
  return changes.map(({ field, from, to }) => `${field.replace(/_(usd|khr)$/, (_m, c: string) => ` (${c.toUpperCase()})`).replace(/_/g, ' ')}${/cost|purchase/.test(field) || (from === undefined && to === undefined) ? '' : ` from ${shown(from)} to ${shown(to)}`}`).join(', ')
}

/** A queued edit at approval time: the price plan's own before-image (the fields updateRow's guard compares) and the other seen fields. */
export async function queuedProductEditClashes(env: Env, id: number, body: Record<string, unknown>): Promise<{ clashes: ProductFieldChange[]; stored: Record<string, unknown> }> {
  const plan = readProductMoneyPlan(body)
  let priced: ProductFieldChange[] = []
  if (plan?.kind === 'update') {
    const fields = [...moneyFields(plan.version), 'name'] as const
    const current = await getDb(env).prepare(`SELECT ${fields.join(', ')} FROM products WHERE id = @id`).get<Record<string, unknown>>({ id })
    const before = plan.before as Record<string, unknown>
    // With before-values only what the edit writes is compared: a received date moves the cost under every waiting edit.
    if (current) for (const field of fields) if ((!isRecord(body.seen) || owns(body, field) || plan.group_rename) && current[field] !== before[field]) priced.push({ field, from: before[field], to: current[field] })
    const kept = await withoutCostsMovedByStock(env, id, body, priced)
    // The write's own guard compares the price plan's before-image: an excused cost is expected as it now stands.
    for (const change of priced) if (!kept.includes(change)) {
      before[change.field] = change.to
      // The purchase twin is written and compared with the cost, so it is expected as it now stands too.
      const twin = change.field.replace(/^cost_price_/, 'purchase_price_')
      if (current && twin !== change.field && twin in current) before[twin] = current[twin]
    }
    priced = kept
  }
  const seen = isRecord(body.seen) ? body.seen : {}
  const { clashes: others, stored } = await productFieldClashes(env, id, body, seen)
  return { clashes: [...priced, ...others.filter((change) => !priced.some((price) => price.field === change.field))], stored }
}

export const PRODUCT_SKIP_KEYS = new Set([
  'cost_review_key',
  'id', 'expectedUpdatedAt', 'expected_updated_at', 'updatedAt', 'updated_at',
  'restore_prices', 'client_request_id', 'device_name', 'device_tz', 'client_time',
  PRODUCT_MONEY_VERSION, PRODUCT_MONEY_PLAN,
])

export function nowIso() {
  return new Date().toISOString()
}

// Memoized per isolate by schemaProbe.ts -- was a fresh PRAGMA table_info()
// on every product write that needed to know which columns exist.
export async function tableColumns(env: Env, table: string): Promise<Set<string>> {
  return tableColumnSet(getDb(env), table)
}

// This app doesn't support negative stock -- see routes/products.ts's own
// longer comment (unchanged, kept there) for the full reasoning; moved
// here only because insertRow/updateRow needed it and this is now their
// home.
export function clampNegativeStockQuantity(key: string, value: unknown): unknown {
  if (key !== 'stock_quantity') return value
  const n = Number(value)
  return Number.isFinite(n) && n < 0 ? 0 : value
}

// RET-B F2 (5 Oct 2026): a product UPDATE never writes stock. ProductForm
// sends the figure it loaded (read-only in edit mode) with every Save, and the
// products.stock_quantity rollup took it verbatim: open the form at 10, sell
// 3, save a price change, and the rollup read 10 while branch_stock held 7.
// Stock moves only through ledgered stock actions; the rollup is derived from
// branch_stock. Creates are unaffected (createProductWithInitialStock).
export function omitProductUpdateStock(body: Record<string, unknown>): void {
  delete body.stock_quantity
}

// A scanner gun on the Windows Khmer keyboard layout types ០-៩ for 0-9; the shop prints and stores ASCII digits, so a
// barcode being WRITTEN folds them. Only that mapping: no trim, case, zero or separator change (the code is kept as
// typed). Entry points call it before any duplicate check so the check sees the value that will be stored.
export function foldBarcodeInput(body: Record<string, unknown>): void {
  if (typeof body.barcode === 'string') body.barcode = foldNativeDigits(body.barcode)
}

export function cleanPayload(body: Record<string, unknown>, columns: Set<string>) {
  const payload: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(body || {})) {
    if (PRODUCT_SKIP_KEYS.has(key) || !columns.has(key)) continue
    const boolNormalized = typeof value === 'boolean' ? (value ? 1 : 0) : value
    payload[key] = clampNegativeStockQuantity(key, boolNormalized)
  }
  foldBarcodeInput(payload)
  // OPUS-H-1: every product writer (create, PUT and its fold, variant, review apply, stock-session insert)
  // passes here, so the discount columns are stored exactly as the price gate compared them; a spelling with
  // no canonical form throws ProductDiscountInputError (400) instead of being stored raw.
  canonicalProductDiscountColumns(payload)
  return payload
}

// Populates products.name_normalized/unit_normalized/brand_compact (see
// migrations/0037-0049_product_search_compact_columns_*.sql, split into
// small batches after a remote CPU-timeout -- see that migration's own
// comment) from whatever
// name/unit/brand value is actually being written, computed in JS via
// this file's own lib/searchMatch.ts functions (normalizeSearchText/
// compactSearchText -- the exact same normalization search already uses
// everywhere else) instead of an equivalent SQL REPLACE-chain expression.
// Deliberately NOT done as a SQL trigger/expression: hand-tracing (and
// confirming against a real SQLite build) that folding all 70
// DIACRITIC_SQL_PAIRS entries as nested REPLACE() calls in one SQL
// statement -- whether at query time (the original bug: D1_ERROR
// "Expression tree is too large (maximum depth 100)") or bundled into a
// single write-time UPDATE/trigger -- risks the exact same class of
// SQL-parser-depth failure, just moved from "every search request" to
// "every write", not actually eliminated. Computing it in JS and binding
// the result as a plain parameter value has no such limit either way.
// This is the single choke point both routes/products.ts's create/update
// handlers AND lib/reviewApply.ts's replayed Products appliers go through
// (see this file's own header comment on why insertRow/updateRow exist),
// so hooking in here covers every write path without touching each call
// site individually. `columns.has(...)` naturally no-ops this for any
// other table insertRow/updateRow is used against (those columns simply
// don't exist there), and for a partial update that never touched
// name/unit/brand at all (their derived column is left alone, matching
// cleanPayload's existing "don't touch what wasn't sent" behavior).
function applySearchNormalizedColumns(payload: Record<string, unknown>, body: Record<string, unknown>, columns: Set<string>, isInsert: boolean) {
  const shouldSet = (sourceKey: string) => isInsert || sourceKey in body
  if (columns.has('name_normalized') && shouldSet('name')) {
    payload.name_normalized = normalizeSearchText(payload.name ?? body.name)
  }
  if (columns.has('unit_normalized') && shouldSet('unit')) {
    payload.unit_normalized = normalizeSearchText(payload.unit ?? body.unit)
  }
  if (columns.has('brand_compact') && shouldSet('brand')) {
    payload.brand_compact = compactSearchText(payload.brand ?? body.brand)
  }
}

// products.cost_price_usd/khr are DEFAULT 0, so an INSERT that leaves them out records a cost nobody entered.
// A product created without a cost has an UNKNOWN cost (NULL); only a typed 0 is a recorded $0. A cost the body does
// carry is mirrored onto purchase_price_* (mirrorCostColumns) before this fills the absent ones: an absent cost leaves
// the twin at its DEFAULT 0, which is how an unknown cost mirrors.
const PRODUCT_COST_COLUMNS = ['cost_price_usd', 'cost_price_khr'] as const
function unknownCostWhenAbsent(payload: Record<string, unknown>, columns: Set<string>): Record<string, unknown> {
  for (const column of PRODUCT_COST_COLUMNS) {
    if (!columns.has(column)) continue
    const value = payload[column]
    if (value === undefined || (typeof value === 'string' && value.trim() === '')) payload[column] = null
  }
  return payload
}

export function buildInsertPayload(
  body: Record<string, unknown>,
  columns: Set<string>,
  required: Record<string, unknown> = {},
): Record<string, unknown> {
  const moneyPlan = readProductMoneyPlan(body)
  if (moneyPlan && moneyPlan.kind !== 'create') invalidMoneyPlan()
  const payload = { ...cleanPayload(body, columns), ...required }
  roundProductCostPayload(payload)
  applySearchNormalizedColumns(payload, body, columns, true)
  if (columns.has('created_at') && payload.created_at == null) payload.created_at = nowIso()
  if (columns.has('updated_at') && payload.updated_at == null) payload.updated_at = nowIso()
  return Object.fromEntries(Object.entries(payload).filter(([key]) => columns.has(key)))
}

/** The column values a planned product insert stores. */
function productInsertPayload(body: Record<string, unknown>, columns: Set<string>, required: Record<string, unknown> = {}): Record<string, unknown> {
  return unknownCostWhenAbsent(mirrorCostColumns(buildInsertPayload(body, columns, required)), columns)
}

// Side-effect-free counterpart to insertRow. Stock sessions append this
// statement to the operation's single D1 batch instead of creating a product
// before the receipt is known to be durable.
export function planInsertRow(
  table: 'products',
  body: Record<string, unknown>,
  columns: Set<string>,
  required: Record<string, unknown> = {},
): { sql: string; params: Record<string, unknown> } {
  assertProductStatusInput(body)
  const payload = productInsertPayload(body, columns, { ...required, is_active: 1 })
  const keys = Object.keys(payload)
  if (!keys.length) throw new Error(`No writable ${table} fields were supplied`)
  const params = Object.fromEntries(keys.map((key, index) => [`value${index}`, payload[key]]))
  return {
    sql: `INSERT INTO "${table}" (${keys.map((key) => `"${key}"`).join(', ')}) VALUES (${keys.map((_key, index) => `@value${index}`).join(', ')})`,
    params,
  }
}

export async function insertRow(env: Env, table: string, body: Record<string, unknown>, required: Record<string, unknown> = {}) {
  const columns = await tableColumns(env, table)
  if (table === 'products') assertProductStatusInput(body)
  const built = buildInsertPayload(body, columns, table === 'products' ? { ...required, is_active: 1 } : required)
  const payload = table === 'products' ? unknownCostWhenAbsent(mirrorCostColumns(built), columns) : built
  const keys = Object.keys(payload)
  // sql-bound-params: bounded by construction -- one parameter per COLUMN
  // of a single row, capped by the table's schema, not by any row count.
  const placeholders = keys.map(() => '?').join(', ')
  const statement = env.DB.prepare(`INSERT INTO "${table}" (${keys.map((key) => `"${key}"`).join(', ')}) VALUES (${placeholders})`)
    .bind(...keys.map((key) => payload[key]))
  const result = ['products', 'product_batches', 'branch_stock', 'branch_batch_stock', 'damaged_stock_lots'].includes(table)
    ? (await executeRawStockTransaction(env.DB, [statement]))[0]
    : await runCounted(statement)
  return result.meta?.last_row_id
}

export class ProductCreateError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 409 | 503) { super(message); this.name = 'ProductCreateError' }
}

export function productCreateErrorResponse(error: unknown) {
  const stockError = productStockGuardError(error)
  if (stockError) return { body: { error: stockError.message, code: stockError.code }, status: 409 as const }
  if (isReceivingBranchError(error)) return { body: RECEIVING_BRANCH_INACTIVE, status: 409 as const }
  const refusal = branchEffectRefusal(error)
  if (refusal) return { body: refusal, status: 409 as const }
  if (error instanceof ProductCreateError) return { body: { error: error.message, code: error.code,
    ...(error.code === 'product_create_outcome_unknown' ? { outcome: 'unknown', action: 'refresh_before_create' } : {}) }, status: error.status }
  return null
}

// `redirectTarget` (X-Branch-Redirect): opening stock addressed to a branch that has since been disabled is received
// at the active branch the operator confirmed; without it the create is refused branch_redirect_required.
export async function productCreateDestination(env: Env, body: Record<string, unknown>, redirectTarget: RedirectTarget = null) {
  const rawQuantity = body.stock_quantity ?? 0
  if ((typeof rawQuantity !== 'string' && typeof rawQuantity !== 'number') || !Number.isFinite(Number(rawQuantity))) {
    throw new ProductCreateError('product_initial_quantity_invalid', 'Initial stock must be a finite number.', 400)
  }
  const quantity = Math.max(0, Number(rawQuantity))
  assertProductStatusInput(body)
  if (body.branch_id != null && typeof body.branch_id !== 'number' && typeof body.branch_id !== 'string') throw new ReceivingBranchError()
  const explicit = body.branch_id != null && String(body.branch_id).trim() !== ''
  const addressedBranchId = explicit ? Number(body.branch_id) : await defaultBranchId(env)
  if (addressedBranchId == null) {
    if (quantity > 0) throw new ReceivingBranchError()
    return { branchId: addressedBranchId, quantity, landing: null }
  }
  const landing = await requestBranchEffect(getDb(env), addressedBranchId, redirectTarget)
  await requireReceivingBranch(getDb(env), landing.effectBranchId)
  return { branchId: landing.effectBranchId, quantity, landing }
}

// The figures and codes a user can correct between two presses of Save.
const CREATE_REPEAT_FIELDS = [...PRODUCT_MONEY_FIELDS_V1, 'barcode', 'sku'] as const
const isBlank = (value: unknown) => value == null || value === ''
const sameStored = (stored: unknown, sent: unknown) => isBlank(stored) || isBlank(sent) ? isBlank(stored) && isBlank(sent)
  : typeof stored === 'number' ? Number(sent) === stored : String(stored) === String(sent)

/**
 * The product an earlier attempt of this request created, or 409 when that attempt asked for another name, branch,
 * opening quantity, price, cost, barcode or SKU. Branch and quantity come from the create's own audit row, which later
 * stock actions do not change; the rest is compared with the product row, as the insert would have written it.
 */
async function firstCreateOfRequest(
  db: ReturnType<typeof getDb>, key: string, asked: { name: string; branchId: number | null; quantity: number; columns: Record<string, unknown> },
): Promise<Record<string, unknown> | null> {
  const row = await db.prepare(`SELECT p.*,
      (SELECT a.details FROM audit_logs a WHERE a.entity='product_batch' AND a.entity_id=(SELECT CAST(b.id AS TEXT) FROM product_batches b
          WHERE b.variant_product_id=p.id AND b.batch_key='initial:'||p.id)
        AND a.action='batch_receive' AND instr(a.details,'"product_create":true')>0 ORDER BY a.id LIMIT 1) AS first_receive,
      (SELECT s.branch_id FROM branch_batch_stock s JOIN product_batches b ON b.id=s.batch_id
        WHERE b.variant_product_id=p.id AND b.batch_key='initial:'||p.id ORDER BY s.rowid LIMIT 1) AS first_branch
    FROM products p WHERE p.client_request_id=@key AND p.client_request_id<>''`).get<Record<string, unknown>>({ key })
  if (!row) return null
  const { first_receive: receive, first_branch: firstBranch, ...product } = row
  const received = receive ? JSON.parse(String(receive)) as { branch_id: number; quantity: number } : null
  // A removed product is never answered as "created".
  if (Number(product.is_active) !== 1 || String(product.name ?? '') !== asked.name || Number(received?.quantity ?? 0) !== asked.quantity
    || Number(received?.branch_id ?? firstBranch ?? 0) !== Number(asked.branchId ?? 0)
    || Object.entries(asked.columns).some(([column, sent]) => !sameStored(product[column], sent))) {
    throw requestIdUsedDifferently()
  }
  return product
}

const requestIdUsedDifferently = () => new ProductCreateError(PRODUCT_ALREADY_SAVED.code, PRODUCT_ALREADY_SAVED.error, 409)

/** Aborts the whole batch when this request id already has a stock receipt. */
export const requestIdUnusedStatement = (actorId: number, requestId: string) => ({
  sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM stock_mutation_receipts WHERE actor_id=@actor AND request_id=@request)
    THEN json_extract('[1]','$[product_create_request_used]') ELSE 1 END`,
  params: { actor: actorId, request: requestId },
})
export const isRequestIdUsedAbort = (error: unknown) => /bad JSON path: ['"]\$\[product_create_request_used\]['"]/i.test(error instanceof Error ? error.message : String(error))

/**
 * A batch found this id already on a stock receipt: an earlier attempt of this request wrote first. Answers that
 * attempt's stored result, or refuses.
 */
export async function joinedFirstAttempt(db: ReturnType<typeof getDb>, actorId: number, requestId: string, fingerprint: Record<string, unknown> | undefined) {
  const stored = fingerprint ? await storedStockMutationAnswer(db, actorId, requestId, fingerprint) : { state: 'conflict' as const }
  if (stored.state === 'in_flight') throw new ProductCreateError(PRODUCT_SAVE_IN_FLIGHT.code, PRODUCT_SAVE_IN_FLIGHT.error, 409)
  if (stored.state !== 'replay') throw requestIdUsedDifferently()
  const id = Number(stored.body.id)
  const item = await db.prepare('SELECT * FROM products WHERE id=@id').get<Record<string, unknown>>({ id })
  if (!item || Number(item.is_active) !== 1) throw requestIdUsedDifferently()
  return { item, id, replayed: stored.body as Record<string, unknown> | undefined }
}

export async function createProductWithInitialStock(
  env: Env, body: Record<string, unknown>, required: Record<string, unknown>, maxImages = MAX_IMAGES_PER_PRODUCT,
  approval?: { row: PendingActionRow; reviewer: ReviewPendingActionInput },
  redirectTarget: RedirectTarget = null,
  // A create with a usable client_request_id records a completed stock receipt in this same batch (lib/createFold.ts
  // startingStockFingerprint), with or without starting stock, so a resend of the SAME request replays this create
  // and one with another quantity is refused instead of folding into it.
  receipt?: { actorId: number | null; fingerprint: Record<string, unknown> },
  // Recorded on the opening-stock movement and audit row of a direct create; an approval records its reviewer.
  actor?: { id: number | null; name: string | null },
  // A creator who cannot give a cost: with no units, the product gets no received date either.
  undated = false,
): Promise<{ item: Record<string, unknown>; id: number; replayed?: Record<string, unknown> }> {
  const db = getDb(env)
  if (body.expiry_date) body = { ...body, expiry_date: typedDateForStorage(body.expiry_date) }
  const { branchId, quantity, landing } = await productCreateDestination(env, body, redirectTarget)
  const gallery = 'image_gallery' in body ? validateProductImageGallery(body.image_gallery, maxImages) : null
  // With the caller's request id the key repeats, and products.client_request_id is unique: a second attempt of the same
  // request fails as a whole batch, before it can add the stock again. An approval has its own once-only guard.
  const requestId = !approval && actor?.id != null ? normalizeStockMutationRequestId(body.client_request_id) : null
  // A route's starting stock needs the id. POST / has already refused by here; /variant is refused here, after the branch checks.
  if (!approval && actor && quantity > 0 && !requestId) {
    const refusal = String(body.client_request_id ?? '').trim() ? STOCK_MUTATION_INVALID_ID : STOCK_MUTATION_REQUEST_ID_REQUIRED
    throw new ProductCreateError(refusal.code, refusal.error, 400)
  }
  const key = `product-create:${requestId ? `${actor!.id}:${requestId}` : crypto.randomUUID()}`
  const params = { key, branchId, quantity, lotCode: dateToBatchCode(businessToday()) }
  const statements: Array<{ sql: string; params?: import('./db').BindParams }> = [
    planInsertRow('products', body, await tableColumns(env, 'products'), { ...required, is_active: 1, stock_quantity: quantity, client_request_id: key }),
    { sql: `INSERT INTO branch_stock(product_id,branch_id,quantity)
      SELECT p.id,b.id,CASE WHEN b.id=@branchId THEN @quantity ELSE 0 END
      FROM products p CROSS JOIN branches b WHERE p.client_request_id=@key AND p.client_request_id<>'' AND b.is_active=1`, params },
  ]
  const firstDate = quantity > 0 || !undated
  if (firstDate) statements.push({ sql: `INSERT INTO product_batches(variant_product_id,batch_key,lot_code,expiry_date,received_at,is_active,notes,batch_number)
      SELECT id,'initial:'||id,@lotCode,date(expiry_date),datetime('now'),1,'Default received date created with product',1
      FROM products WHERE client_request_id=@key AND client_request_id<>''`, params })
  if (firstDate && branchId != null) statements.push({ sql: `INSERT INTO branch_batch_stock(batch_id,branch_id,quantity)
    SELECT pb.id,@branchId,@quantity FROM product_batches pb JOIN products p ON p.id=pb.variant_product_id
    WHERE p.client_request_id=@key AND p.client_request_id<>'' AND pb.batch_key='initial:'||p.id AND pb.is_active=1`, params })
  if (quantity > 0 && branchId != null) {
    // Opening stock is a stock-in like any other: it leaves the movement and audit row a receipt leaves (Stock
    // received, the 'add' movement, batch_receive), in the batch that creates the stock, not after it.
    const stockActor = approval ? { id: approval.reviewer.reviewedBy ?? null, name: approval.reviewer.reviewedByName ?? null } : (actor ?? { id: null, name: null })
    const initialBatchSql = "(SELECT pb.id FROM product_batches pb JOIN products p ON p.id=pb.variant_product_id WHERE p.client_request_id=@key AND p.client_request_id<>'' AND pb.batch_key='initial:'||p.id)"
    statements.push({
      sql: `INSERT INTO inventory_movements(product_id,product_name,branch_id,branch_name,movement_type,quantity,unit_cost_usd,unit_cost_khr,
          total_cost_usd,total_cost_khr,reason,reference_id,user_id,user_name,created_at,batch_id)
        SELECT p.id,p.name,@branchId,(SELECT name FROM branches WHERE id=@branchId),'add',@quantity,p.cost_price_usd,
          CASE WHEN p.cost_price_usd=0 THEN 0 END,
          CASE WHEN p.cost_price_usd IS NULL THEN NULL ELSE ROUND(p.cost_price_usd*@quantity,4) END,
          CASE WHEN p.cost_price_usd=0 THEN 0 END,
          'Stock received ('||@lotCode||')',NULL,@userId,@userName,CURRENT_TIMESTAMP,${initialBatchSql}
        FROM products p WHERE p.client_request_id=@key AND p.client_request_id<>''`,
      params: { ...params, userId: stockActor.id, userName: stockActor.name },
    })
    const receive = buildAuditStatement(stockActor.id, stockActor.name, 'batch_receive', 'product_batch', null,
      { product_create: true, branch_id: branchId, quantity, lot_code: params.lotCode, source: 'product_create_initial_stock' })
    statements.push({ sql: receive.sql.replace(/@entity_id\b/g, initialBatchSql), params: { ...receive.params, key } })
  }
  for (const [order, path] of (gallery ?? []).entries()) statements.push({
    sql: `INSERT INTO product_images(product_id,image_path,sort_order) SELECT id,@path,@order FROM products WHERE client_request_id=@key AND client_request_id<>''`,
    params: { key, path, order },
  })
  const startingReceipt = receipt
    ? completedStockMutationReceiptStatement(receipt.actorId, receipt.fingerprint,
      "json_object('success',json('true'),'id',(SELECT id FROM products WHERE client_request_id=@key AND client_request_id<>''))", { key })
    : null
  // A receipt that already holds this id means an earlier attempt added to an existing product: abort.
  // After the product insert, so a repeat of a create still fails on its own unique key first.
  if (requestId) statements.push(requestIdUnusedStatement(actor!.id!, requestId))
  if (startingReceipt) statements.push(startingReceipt)
  if (approval) {
    statements.push(...pendingActionApprovalStatements(approval.row, approval.reviewer))
    const audit = buildAuditStatement(approval.reviewer.reviewedBy ?? null, approval.reviewer.reviewedByName ?? null, 'create', 'product', null)
    statements.push({ sql: audit.sql.replace(/@entity_id\b/g, "(SELECT id FROM products WHERE client_request_id=@createdProductKey AND client_request_id<>'')"),
      params: { ...audit.params, createdProductKey: key } })
  }
  if (branchId != null) statements.push(receivingBranchAssertion(branchId))
  statements.push({ sql: "SELECT * FROM products WHERE client_request_id=@key AND client_request_id<>''", params: { key } })
  let results
  try { results = await executeStockTransaction(db, addressedStatements(landing, statements), 'once') } catch (error) {
    if (error instanceof StockTransactionUnavailableError || error instanceof StockTransactionOutcomeUnknownError) throw error
    if (requestId && /UNIQUE constraint failed: products\.client_request_id/i.test(error instanceof Error ? error.message : String(error))) {
      const columns = await tableColumns(env, 'products')
      const planned = productInsertPayload(body, columns)
      // The discount list is read here, not at load: many tests load this module with the discount gate stubbed.
      const sent = Object.fromEntries([...CREATE_REPEAT_FIELDS, ...PRODUCT_DISCOUNT_PRICE_FIELDS].filter((field) => owns(body, field)).map((field) => [field, planned[field]]))
      const first = await firstCreateOfRequest(db, key, { name: String(required.name ?? body.name ?? '').trim(), branchId, quantity, columns: sent })
      if (first) {
        if (gallery) first.image_gallery = gallery
        return { item: first, id: Number(first.id) }
      }
    }
    if (requestId && isRequestIdUsedAbort(error)) {
      return joinedFirstAttempt(db, actor!.id!, requestId, receipt?.fingerprint)
    }
    const stockError = productStockGuardError(error)
    if (stockError) throw stockError
    if (isReceivingBranchError(error)) throw new ReceivingBranchError()
    if (isBranchRedirectGuardError(error)) throw new ProductCreateError(BRANCH_REDIRECT_TARGET_INVALID_CODE, BRANCH_REDIRECT_TARGET_INVALID_ERROR, 409)
    if (/bad JSON path: ['"]\$\[product_create_review_conflict\]['"]/i.test(error instanceof Error ? error.message : String(error))) {
      throw new ProductCreateError('product_create_review_conflict', 'This product request changed or was already reviewed. Refresh the review queue.', 409)
    }
    if (/CPU time limit|too many SQL variables|variable number must be between|no such (table|column|function)|constraint failed|syntax error|datatype mismatch|ambiguous column|incomplete input|bad JSON path|D1 DB is overloaded|Requests queued for too long|Exceeded maximum DB size/i.test(error instanceof Error ? error.message : String(error))) throw error
    throw new ProductCreateError(PRODUCT_SAVE_UNKNOWN.code, PRODUCT_SAVE_UNKNOWN.error, 503)
  }
  const item = results[results.length - 1]?.results?.[0] as Record<string, unknown> | undefined
  if (!item || !Number.isSafeInteger(item.id)) throw new ProductCreateError(PRODUCT_SAVE_UNKNOWN.code, PRODUCT_SAVE_UNKNOWN.error, 503)
  if (gallery) item.image_gallery = gallery
  return { item, id: Number(item.id) }
}

export async function updateRow(env: Env, table: string, id: string | number, body: Record<string, unknown>, costOverrideActor?: { id: number | null; name: string | null }, legacyCostWrite?: { before: { cost_price_usd: number | null; cost_price_khr: number | null; updated_at: string | null }; actor: { id: number | null; name: string | null } }) {
  if (table === 'products') {
    assertProductStatusInput(body)
    await assertProductsActive(getDb(env), [Number(id)])
  }
  const moneyPlan = readProductMoneyPlan(body)
  if (moneyPlan && (table !== 'products' || moneyPlan.kind !== 'update' || moneyPlan.product_id !== Number(id))) invalidMoneyPlan()
  const columns = await tableColumns(env, table)
  const payload = cleanPayload(body, columns)
  // Every caller (PUT, its edit-fold, the review-queue apply) is a product
  // edit; none may write the stock rollup.
  if (table === 'products') omitProductUpdateStock(payload)
  if (table === 'products') delete payload.is_active
  // Costs reach the database at 4 places whatever door they came through (a request queued before the money plans carries the raw figure).
  if (table === 'products') roundProductCostPayload(payload)
  // The cost this edit writes is the figure its twin takes: a form that re-sends the stale twin it loaded, or none, ends with
  // purchase_price_* equal to the cost (the plan's before-image still guards the twin's old value).
  if (table === 'products') mirrorCostColumns(payload)
  applySearchNormalizedColumns(payload, body, columns, false)
  if (table === 'products' && Object.keys(payload).length === 0) return 0
  if (columns.has('updated_at')) payload.updated_at = nowIso()
  const keys = Object.keys(payload).filter((key) => columns.has(key))
  if (!keys.length) return 0
  const assignments = keys.map((key) => `"${key}" = ?`).join(', ')
  // body.guard is the server's own (never a client's): every written field has a before-value, so the row's time stamp is not
  // compared (a sale moves it). Without before-values (an older page) the stamp stays the guard.
  const judged = table === 'products' && isRecord(body.guard)
  const beforeKeys = moneyPlan ? ([...moneyFields(moneyPlan.version), 'name', ...(judged ? [] : ['updated_at' as const])] as const)
    .filter((field) => !judged || moneyPlan.group_rename || keys.includes(field)) : []
  if (legacyCostWrite && (table !== 'products' || moneyPlan || costOverrideActor)) invalidMoneyPlan()
  const legacyGuardKeys = ['cost_price_usd', 'cost_price_khr', 'updated_at'] as const
  const legacyGuard = legacyCostWrite ? legacyGuardKeys.map(field => ` AND "${field}" IS ?`).join('') : ''
  const guard = moneyPlan ? beforeKeys.map(field => ` AND "${field}" IS ?`).join('') : ''
  // The stored values the edit was judged against, still required at the write.
  const held = judged ? Object.entries(body.guard as Record<string, unknown>).filter(([field]) => columns.has(field)) : []
  const heldGuard = held.map(([field]) => ` AND "${field}" IS ?`).join('')
  const updateSql = `UPDATE "${table}" SET ${assignments} WHERE id = ?${guard}${legacyGuard}${heldGuard}`
  const updateParams = [...keys.map((key) => payload[key]), id, ...(moneyPlan ? beforeKeys.map(field => moneyPlan.before![field]) : []), ...(legacyCostWrite ? legacyGuardKeys.map(field => legacyCostWrite.before[field]) : []), ...held.map(([, value]) => value)]
  const statement = env.DB.prepare(updateSql).bind(...updateParams)
  const writesAcquisitionCost = table === 'products' && keys.some(key => ['cost_price_usd', 'cost_price_khr', 'purchase_price_usd', 'purchase_price_khr'].includes(key))
  const dispatch = (statements: D1PreparedStatement[]) => writesAcquisitionCost
    ? executeRawStockTransaction(env.DB, statements) : (async () => { const batchResults = await env.DB.batch(statements); countRawRows(batchResults); return batchResults })()
  // This option is server-owned, never body metadata. Preserve the existing
  // full money preimage guard before recording an override or its baseline.
  if (costOverrideActor && (!moneyPlan || table !== 'products')) invalidMoneyPlan()
  const costBefore = moneyPlan?.before as { cost_price_usd: number | null; cost_price_khr: number | null } | null
  const costChange = costOverrideActor && costBefore ? planManualCostChange(Number(id), costBefore, roundProductCostPayload({ ...body }), costOverrideActor) : null
  const stockGuard = table === 'products' ? productStockGuardStatement([Number(id)], 'active') : null
  const nativeStockGuard = stockGuard ? env.DB.prepare(stockGuard.sql.replace(/@productIds/g, '?')).bind(stockGuard.params.productIds) : null
  let result
  if (moneyPlan?.group_rename) {
    // No rename or audit happens before target admission. A failed target CAS
    // aborts the same batch before touching any sibling, including name-only races.
    const group = moneyPlan.group_rename
    const groupColumns = Object.keys(group.members[0])
    if (groupColumns.length !== columns.size || groupColumns.some(key => !columns.has(key))
      || [...group.members, ...group.target_members].some(member => Object.keys(member).sort().join(',') !== [...groupColumns].sort().join(','))) invalidMoneyPlan()
    const guardGroup = (name: string, members: Record<string, unknown>[]) => env.DB.prepare(`SELECT CASE WHEN
      (SELECT COUNT(*) FROM products WHERE name_key=? AND is_active=1)=?
      AND NOT EXISTS (SELECT 1 FROM json_each(?) expected WHERE NOT EXISTS (
        SELECT 1 FROM products p WHERE ${joinBalanced(groupColumns.filter(key => !judged || (key !== 'updated_at' && key !== 'stock_quantity')).map(key => `p."${key}" IS json_extract(expected.value,'$.${key}')`))}
      )) THEN 1 ELSE json('product_money_state_conflict') END`)
      .bind(asStoredKey(name), members.length, JSON.stringify(members))
    try {
      const results = await dispatch([
        ...(nativeStockGuard ? [nativeStockGuard] : []),
        guardGroup(group.from, group.members),
        guardGroup(group.to, group.target_members),
        statement,
        env.DB.prepare(`SELECT CASE WHEN changes() > 0 THEN 1 ELSE json('product_money_state_conflict') END`),
        env.DB.prepare(`UPDATE products SET name = ?, updated_at = ? WHERE name_key = ? AND is_active = 1 AND id != ?`)
          .bind(group.to, payload.updated_at, asStoredKey(group.from), id),
      ])
      result = results[nativeStockGuard ? 3 : 2]
    } catch (error) {
      const stockError = productStockGuardError(error)
      if (stockError) throw stockError
      if (/malformed JSON|product_money_state_conflict/i.test(String(error))) throw new ProductMoneyWriteError('product_money_state_conflict', 'The product changed before the group rename. Submit a new edit.')
      throw error
    }
  } else if (legacyCostWrite) {
    const written = { usd: Object.hasOwn(body, 'cost_price_usd'), khr: Object.hasOwn(body, 'cost_price_khr') }
    const entry = typedCostEntryAfterWriteStatement(Number(id), legacyCostWrite.before, written, legacyCostWrite.actor)
    const confirmsKnownUsd = written.usd && typeof payload.cost_price_usd === 'number' && Number.isFinite(payload.cost_price_usd)
      && payload.cost_price_usd >= 0 && !isCostRoundingOnly(payload.cost_price_usd, legacyCostWrite.before.cost_price_usd)
    try {
      const results = await executeStockTransaction(getDb(env), [
        ...(stockGuard ? [stockGuard] : []),
        { sql: updateSql, params: updateParams },
        { sql: `SELECT CASE WHEN changes()>0 THEN 1 ELSE json('product_money_state_conflict') END` },
        ...(entry ? [entry, catalogCostRecomputeStatement(Number(id))] : []),
        ...(confirmsKnownUsd ? explicitCostReviewConfirmationStatements(Number(id), payload.cost_price_usd as number, legacyCostWrite.actor) : []),
      ], 'retry')
      result = results[stockGuard ? 1 : 0]
    } catch (error) {
      const stockError = productStockGuardError(error)
      if (stockError) throw stockError
      if (/malformed JSON|product_money_state_conflict/i.test(String(error))) throw new ProductMoneyWriteError('product_money_state_conflict', 'The product changed before the approved cost edit. Refresh and submit a new edit.')
      throw error
    }
  } else if (costChange && costOverrideActor && costBefore) {
    const confirmsKnownUsd = Object.hasOwn(body, 'cost_price_usd') && typeof body.cost_price_usd === 'number'
      && Number.isFinite(body.cost_price_usd) && body.cost_price_usd >= 0 && !isCostRoundingOnly(body.cost_price_usd, costBefore.cost_price_usd)
    const auditParams = { actorId: costOverrideActor.id, actorName: costOverrideActor.name, productId: Number(id), entityId: String(id),
      oldValue: JSON.stringify({ cost_price_usd: costBefore.cost_price_usd, cost_price_khr: costBefore.cost_price_khr }) }
    // A cleared cost has no product_cost_entries row (cost_usd is NOT NULL: the table records costs, not their absence),
    // so its audit row is written from the product itself.
    const overrideAudit = costChange.entry
      ? { sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,old_value,new_value,details)
            SELECT @actorId,@actorName,'cost_override','product',@entityId,@oldValue,
              (SELECT json_object('cost_price_usd',cost_price_usd,'cost_price_khr',cost_price_khr) FROM products WHERE id=@productId),
              json_object('cost_entry_id',id,'baseline_batch_id',baseline_batch_id,
                'cost_price_usd',cost_usd,'cost_price_khr',cost_khr)
            FROM product_cost_entries WHERE product_id=@productId ORDER BY id DESC LIMIT 1`, params: auditParams }
      : { sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,old_value,new_value,details)
            SELECT @actorId,@actorName,'cost_override','product',@entityId,@oldValue,
              json_object('cost_price_usd',cost_price_usd,'cost_price_khr',cost_price_khr),
              json_object('cost_entry_id',NULL,'baseline_batch_id',NULL,'cost_price_usd',cost_price_usd,'cost_price_khr',cost_price_khr)
            FROM products WHERE id=@productId`, params: auditParams }
    try {
      const results = await executeStockTransaction(getDb(env), [
        ...(stockGuard ? [stockGuard] : []),
        { sql: updateSql, params: updateParams },
        { sql: `SELECT CASE WHEN changes()>0 THEN 1 ELSE json('product_money_state_conflict') END` },
        ...(costChange.entry ? [costChange.entry] : []),
        overrideAudit,
        catalogCostRecomputeStatement(Number(id)),
        ...(confirmsKnownUsd ? explicitCostReviewConfirmationStatements(Number(id), body.cost_price_usd as number, costOverrideActor) : []),
      ], 'retry')
      result = results[stockGuard ? 1 : 0]
    } catch (error) {
      const stockError = productStockGuardError(error)
      if (stockError) throw stockError
      if (/malformed JSON|product_money_state_conflict/i.test(String(error))) throw new ProductMoneyWriteError('product_money_state_conflict', 'The product changed after the price plan was prepared. Submit a new edit.')
      throw error
    }
  } else result = nativeStockGuard ? (await dispatch([nativeStockGuard, statement]))[1]
    : writesAcquisitionCost ? (await dispatch([statement]))[0] : await runCounted(statement)
  if (moneyPlan && !result.meta?.changes) throw new ProductMoneyWriteError('product_money_state_conflict', 'The product changed after the price plan was prepared. Submit a new edit.')
  return result.meta?.changes || 0
}

// --- multi-category / multi-brand normalization ---------------------------
//
// A product can belong to more than one category (e.g. a set that's both
// "Gift Set" and "Skincare"), and can carry more than one brand tag (a
// collab product, or a brand plus a "Limited Edition" marker) -- see
// migrations/0033_product_multi_category_brand.sql's own comment for the
// full schema reasoning. The single-value `category`/`brand` columns stay
// the PRIMARY (first-listed) value, unchanged in shape, so every existing
// sort/filter/group-by/facet-dropdown/merge-rename call site keeps working
// exactly as before with zero changes. The new `categories`/`brands`
// columns hold the FULL `||`-joined list, primary included.
//
// Normalizes a raw multi-value input (array, or an already `||`-joined
// string -- e.g. straight from an import row) into a clean, deduped,
// trimmed `||`-joined string with the primary value guaranteed first.
// Returns undefined (meaning: leave the column alone) when there's
// nothing meaningful to write, so a caller that never touches
// categories/brands at all doesn't overwrite an existing multi-value list
// with a single-value one.
export function normalizeMultiValue(primary: unknown, rawMulti: unknown): string | undefined {
  const primaryStr = String(primary ?? '').trim()
  let parts: string[] = []
  if (Array.isArray(rawMulti)) {
    parts = rawMulti.map((v) => String(v ?? '').trim()).filter(Boolean)
  } else if (typeof rawMulti === 'string' && rawMulti.trim()) {
    parts = rawMulti.split('||').map((v) => v.trim()).filter(Boolean)
  }
  if (primaryStr) parts.unshift(primaryStr)
  if (!parts.length) return primaryStr ? primaryStr : undefined
  const seen = new Set<string>()
  const deduped: string[] = []
  for (const part of parts) {
    const key = part.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(part)
  }
  return deduped.join('||')
}


// An edit form sends the first category or brand only. Unchanged, the stored list stays; changed, that one member is
// replaced and the others stay. Undefined means: leave the list alone.
export function replaceFirstMultiValue(sent: unknown, storedFirst: unknown, storedList: unknown): string | null | undefined {
  const next = String(sent ?? '').trim(), first = String(storedFirst ?? '').trim()
  if (next === first) return undefined
  const key = first.toLowerCase()
  const members = String(storedList ?? '').split('||').map((v) => v.trim()).filter(Boolean)
  const at = members.findIndex((member) => member.toLowerCase() === key)
  if (at >= 0) members.splice(at, 1, next)
  else members.unshift(next)
  const kept = members.filter(Boolean)
  return kept.length ? normalizeMultiValue(undefined, kept) : null
}

export class ProductImageLimitError extends Error {
  readonly code = 'product_image_limit_exceeded'
  constructor(readonly limit: number, readonly supplied: number) {
    super(`A product can have at most ${limit} images; ${supplied} unique images were supplied.`)
    this.name = 'ProductImageLimitError'
  }
}

export function validateProductImageGallery(rawGallery: unknown, maxImages = MAX_IMAGES_PER_PRODUCT): string[] {
  const limit = Math.max(0, Math.floor(Number(maxImages) || 0))
  const gallery = sanitizeMediaList(rawGallery)
  if (gallery.length > limit) throw new ProductImageLimitError(limit, gallery.length)
  return gallery
}

// A non-admin editing a product that already has an admin-created 4/5-image
// gallery must not silently erase those extra images. Permit only a bounded
// reorder/removal of paths already stored; adding any new path still has to
// satisfy the normal three-image limit.
export function validatePreservedProductImageGallery(
  rawGallery: unknown,
  existingGallery: unknown,
  maxStoredImages: number,
): string[] | null {
  const gallery = sanitizeMediaList(rawGallery)
  const maxStored = Math.max(0, Math.floor(Number(maxStoredImages) || 0))
  if (gallery.length > maxStored) return null
  const existing = new Set(sanitizeMediaList(existingGallery))
  return gallery.every((path) => existing.has(path)) ? gallery : null
}

export async function syncProductImageGallery(
  env: Env,
  productId: number | string,
  rawGallery: unknown,
  maxImages = MAX_IMAGES_PER_PRODUCT,
): Promise<string[]> {
  const gallery = validateProductImageGallery(rawGallery, maxImages)
  const db = getDb(env)
  await assertProductsActive(db, [Number(productId)])
  await db.batch([
    productStockGuardStatement([Number(productId)], 'active'),
    { sql: `DELETE FROM product_images WHERE product_id = @id`, params: { id: productId } },
    ...gallery.map((imagePath, index) => ({
      sql: `INSERT INTO product_images (product_id, image_path, sort_order) VALUES (@id, @path, @order)`,
      params: { id: productId, path: imagePath, order: index },
    })),
  ])
  return gallery
}

// Same selection rule as routes/inventory.ts's own defaultBranchId().
export async function defaultBranchId(env: Env): Promise<number | null> {
  const row = await getDb(env).prepare(
    'SELECT id FROM branches WHERE is_active = 1 ORDER BY is_default DESC, id ASC LIMIT 1',
  ).get<{ id: number }>()
  return row?.id ?? null
}

// A brand-new product used to only get a `branch_stock` row for whichever
// single branch it was created against (the chosen/default branch) -- every
// other branch had no row at all, which reads very differently from "0 in
// stock at that branch": Products/Inventory's per-branch displays (e.g.
// buildProductBranchSummaryLabel) treat a missing row as "not tracked
// there", not as zero, so a newly created product looked like it didn't
// exist at any branch but its one seeded one instead of showing "0" for the
// rest like every other page already does for it once *some* movement
// eventually touches it. Called right after a product's own row is
// inserted (POST / and POST /variant in routes/products.ts) so every active
// branch gets an explicit row from the start -- 0 everywhere except the
// chosen branch, which gets the real initial quantity.
export async function seedBranchStockForNewProduct(
  env: Env,
  productId: number | string,
  chosenBranchId: number | null,
  chosenBranchQty: number,
): Promise<void> {
  const db = getDb(env)
  const branchRows = await db.prepare('SELECT id FROM branches WHERE is_active = 1').all<{ id: number }>()
  const branchIds = (branchRows || []).map((row) => row.id)
  if (chosenBranchId != null && !branchIds.includes(chosenBranchId)) branchIds.push(chosenBranchId)
  if (branchIds.length === 0) return
  await executeStockTransaction(db, branchIds.map((branchId) => ({
    sql: `INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (@id, @branchId, @qty)
      ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = excluded.quantity`,
    params: {
      id: productId,
      branchId,
      // Only the chosen branch gets the real initial quantity -- every
      // other active branch starts at 0 (tracked, not just absent).
      qty: branchId === chosenBranchId ? Math.max(0, Number(chosenBranchQty) || 0) : 0,
    },
  })), 'retry')
}

// Every product has one stable, zero-or-more-quantity "day added" batch
// from its first save. This is an identifier (not a separate receiving
// workflow): it gives the product a batch record even before stock arrives.
// `initial:<productId>` is idempotent, so callers can safely invoke it after
// any creation path without producing duplicate default batches.
export async function seedInitialBatchForNewProduct(
  env: Env,
  productId: number | string,
  chosenBranchId: number | null,
  chosenBranchQty: number,
): Promise<void> {
  const db = getDb(env)
  const id = Number(productId)
  if (!Number.isFinite(id) || id <= 0) return
  const addedOn = businessToday()
  const batchKey = `initial:${id}`
  // batch_key stays `initial:<id>` (not the date code) so this insert
  // remains idempotent regardless of what day it's retried on. A retry may
  // find this stable lot inactive (for example, after it was emptied), so
  // the conflict branch explicitly reactivates the existing parent without
  // replacing its original received date or display identity. lot_code
  // (the operator-facing display)
  // is still the same date-derived code every other batch now gets (see
  // batchCode.ts's dateToBatchCode), so this default batch reads no
  // differently from one created through Receive Stock on day one.
  const params = {
    productId: id,
    batchKey,
    lotCode: dateToBatchCode(addedOn),
    notes: 'Default received date created with product',
    branchId: chosenBranchId,
    quantity: Math.max(0, Number(chosenBranchQty) || 0),
  }
  const statements = [{
    sql: `INSERT INTO product_batches (variant_product_id, batch_key, lot_code, expiry_date, received_at, is_active, notes, batch_number)
      VALUES (@productId, @batchKey, @lotCode, (SELECT date(expiry_date) FROM products WHERE id = @productId), datetime('now'), 1, @notes, 1)
      ON CONFLICT(variant_product_id, batch_key) DO UPDATE SET is_active = 1`,
    params,
  }]
  if (chosenBranchId != null) {
    statements.push({
      // Resolve the stable id inside the same transaction that performs
      // the activation above. This closes the read/activation/write race:
      // a positive branch_batch_stock row is never written beneath an
      // inactive initial lot, while retries remain quantity-idempotent.
      sql: `INSERT INTO branch_batch_stock (batch_id, branch_id, quantity)
        SELECT id, @branchId, @quantity
        FROM product_batches
        WHERE variant_product_id = @productId AND batch_key = @batchKey AND is_active = 1
        ON CONFLICT(batch_id, branch_id) DO NOTHING`,
      params,
    })
  }
  await executeStockTransaction(db, statements, 'retry')
}

// ---------------------------------------------------------------------------
// "Image actions only" restricted role (progress.md backlog item #7, Part
// 241; expanded from upload-only to full image actions per later user
// direction): a row-level permission for Products where the granted user
// can see only a product's name and selling price, and can only ever
// view/add/remove/reorder its image(s) -- every other field (cost, margin,
// stock, branches, barcode, etc.) stays hidden and unwritable. This is a
// plain boolean permission key (`products_image_only`), not a
// REVIEW_TIER_KEYS tier -- it's a genuinely different shape of access
// (field-restricted), not a Full/Review/None gradient on the same full
// view, so it doesn't belong in that three-tier system. Anyone with real
// `products` access (tier full or review) never hits this restriction --
// it only ever applies to a user whose *only* grant into this page is
// this key.

/**
 * Product row fields this restricted role can ALWAYS see, no matter what --
 * the minimum needed to render a row and save an image against it.
 *
 * Everything else (selling price, barcode, category, brand, stock) used to
 * be a single hardcoded all-or-nothing decision here (Part 242: pricing
 * hidden entirely). Part 243 replaced that with IMAGE_ONLY_OPTIONAL_FIELDS
 * below -- each optional field now hides by default and an admin opts a
 * role INTO seeing it individually via its own permission checkbox
 * (PermissionEditor.tsx, under Products), so orgs that DO want this role to
 * see price/barcode/etc. aren't stuck with the old hardcoded "never" any
 * more than a hardcoded "always" would have suited the org that asked for
 * pricing to be hidden in the first place.
 */
export const IMAGE_ONLY_BASE_FIELDS = [
  'id', 'name', 'image_path', 'image_gallery', 'updated_at',
] as const

/**
 * Optional product row fields this restricted role can be granted
 * visibility into, one at a time -- each key here is a real, independent
 * boolean permission (see permissionDefinitions.ts's matching entries and
 * frontend/src/components/products/ProductsImageOnlyView.tsx's own use of
 * these same keys via useApp().hasPermission()). A field only ever appears
 * for a user whose merged permissions map has that exact key === true;
 * everything not explicitly granted stays hidden -- same "hidden unless
 * opted in" default the base-fields comment above describes.
 */
export const IMAGE_ONLY_OPTIONAL_FIELDS: Record<string, readonly string[]> = {
  products_image_only_show_price: ['selling_price_usd', 'selling_price_khr'],
  // products_image_only_show_vip (special_price_usd/khr) is GONE. The
  // 2026-09-04 ruling established that the "VIP" tier was the wholesale price
  // under a wrong name and deleted it; migration 0111 moved its values into
  // wholesale_price_* and zeroed special_price_*, so the grant would now only
  // expose two permanently-empty columns. Nothing is stranded by the removal:
  // 0 users and 0 roles held the permission when it was checked in production.
  // Wholesale price is its own grant, separate from selling price (Aug 28): an
  // org can expose the shelf price while keeping wholesale terms private, or
  // grant both for the "view everything, touch nothing" arrangement.
  products_image_only_show_wholesale: ['wholesale_price_usd', 'wholesale_price_khr'],
  products_image_only_show_barcode: ['barcode'],
  products_image_only_show_category: ['category'],
  products_image_only_show_brand: ['brand'],
  // low_stock_threshold rides along with stock rather than being its own
  // permission: it is not independently interesting, and without it a stock
  // figure cannot be coloured -- "12 in stock" says nothing about whether 12
  // is healthy or nearly out. Granting stock visibility without the number
  // that gives it meaning would be a distinction with no use.
  products_image_only_show_stock: ['stock_quantity', 'low_stock_threshold', 'out_of_stock_threshold'],
  // K6 (Part 387): per-branch quantities. `branch_stock` is not a table
  // column -- it is the array attachBranchStock() glues onto each row --
  // but the restriction runs AFTER attachment, so allowlisting the key is
  // the entire server change.
  products_image_only_show_branch_stock: ['branch_stock'],
}

/**
 * K6: lot/batch visibility for the image-only role. No product-row column
 * carries batches (the view fetches GET /api/batches?productId= on demand),
 * so this key lives outside IMAGE_ONLY_OPTIONAL_FIELDS -- it gates the
 * batches READ route (routes/batches.ts) and the drill button in
 * ProductsImageOnlyView.tsx. Listed here so the editor/preset/tests have
 * one authoritative set of every image-only grant.
 */
export const IMAGE_ONLY_EXTRA_GRANTS = ['products_image_only_show_batches'] as const

/**
 * Backward-compat alias for callers that only care about "the fields this
 * role sees with nothing optional granted" -- equal to IMAGE_ONLY_BASE_FIELDS.
 */
export const IMAGE_ONLY_VISIBLE_FIELDS = IMAGE_ONLY_BASE_FIELDS

/**
 * Resolves the real visible-field list for one user, given their MERGED
 * permissions map (role.permissions merged with user.permissions -- same
 * shape lib/permissions.ts's getMergedPermissions() returns; passed in
 * directly rather than re-derived here so this whole section stays
 * import-free -- see test-products-image-only-pure.cjs's comment on why it
 * transpiles this section standalone, with no module resolution available).
 */
export function computeImageOnlyVisibleFields(mergedPermissions?: Record<string, unknown> | null): string[] {
  const perms = mergedPermissions || {}
  const fields: string[] = [...IMAGE_ONLY_BASE_FIELDS]
  for (const [permKey, columns] of Object.entries(IMAGE_ONLY_OPTIONAL_FIELDS)) {
    if (perms[permKey] === true) fields.push(...columns)
  }
  return fields
}

/**
 * Product row field(s) this restricted role is allowed to WRITE.
 *
 * Originally just `image_path` (the single "row image") -- per explicit
 * user direction this role now gets full image-*actions*, not just
 * upload: view the existing gallery (up to MAX_IMAGES_PER_PRODUCT, see
 * importImageMatch.ts), add a new one, remove one, and reorder them.
 * `image_gallery` is a virtual key (see syncProductImageGallery above,
 * not a real `products` column) -- routes/products.ts's PUT handler
 * already treats it as a wholesale-replace of the gallery for the full
 * editor (add/remove/reorder are all just "send the new full list"),
 * so granting this role write access to that same virtual key is the
 * whole change; no new gallery-mutation endpoint was needed. `image_path`
 * stays writable too and is kept in sync as the gallery's first entry
 * (mirrors ProductForm.tsx's own `image_path: imageList[0] || ''`), so
 * every other read path that only ever looked at the single `image_path`
 * column (POS, receipts, etc.) keeps working unchanged.
 */
export const IMAGE_ONLY_WRITABLE_FIELDS = new Set(['image_path', 'image_gallery'])

// Request metadata every product write already carries (device info,
// optimistic-concurrency token, the offline client-request id) -- these are
// never real product data and must never trip the "tried to write a
// forbidden field" check below. Mirrors PRODUCT_SKIP_KEYS above, but named
// separately since that set is about what insertRow/updateRow persist, not
// about what this restricted role is allowed to even send.
export const IMAGE_ONLY_METADATA_KEYS = new Set([
  'id', 'expectedUpdatedAt', 'expected_updated_at', 'updatedAt', 'updated_at',
  'client_request_id', 'deviceName', 'device_name', 'deviceTz', 'device_tz',
  'clientTime', 'client_time',
])

/**
 * True only when every key in `body` is one of this role's writable fields
 * (image_path/image_gallery), or known request metadata -- i.e. this PUT is
 * asking to change the image(s) and nothing else. Used by routes/products.ts's
 * PUT /:id to let an image-only user through without falling back to the
 * full getPermissionTier(user,'products') check every other editor needs.
 */
export function isImageOnlyWritePayload(body: Record<string, unknown>): boolean {
  const keys = Object.keys(body || {})
  if (!keys.some((key) => IMAGE_ONLY_WRITABLE_FIELDS.has(key))) return false
  return keys.every((key) => IMAGE_ONLY_WRITABLE_FIELDS.has(key) || IMAGE_ONLY_METADATA_KEYS.has(key))
}

/**
 * Strips a product row (or array of rows) down to whatever this specific
 * user's merged permissions actually grant them (IMAGE_ONLY_BASE_FIELDS
 * plus any IMAGE_ONLY_OPTIONAL_FIELDS keys they hold) -- see
 * computeImageOnlyVisibleFields above. `mergedPermissions` is optional and
 * falls back to base-fields-only when omitted, so existing call sites that
 * haven't been updated to pass it degrade to the old (safer, more
 * restrictive) all-hidden behavior rather than erroring. Used by the
 * list/search/bootstrap read endpoints when the requesting user's only
 * route into Products is `products_image_only` -- never applied to a user
 * who also holds real `products`/`pos`/`inventory` access, so a cashier or
 * product editor's own view is completely unaffected.
 */
export function restrictToImageOnlyFields<T extends Record<string, unknown>>(row: T, mergedPermissions?: Record<string, unknown> | null): Partial<T> {
  const fields = computeImageOnlyVisibleFields(mergedPermissions)
  const restricted: Partial<T> = {}
  for (const field of fields) {
    if (field in row) (restricted as Record<string, unknown>)[field] = row[field]
  }
  return restricted
}
