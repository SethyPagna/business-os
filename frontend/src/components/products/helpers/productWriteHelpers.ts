import { editableMoneyValue, normalizeInternalMoney, normalizePriceValue } from '../../../utils/pricing.ts'
import { addMoney4 } from '../../../utils/moneyPrecision.ts'
import { knownCost } from '../../../utils/costDisplay.ts'
import { normalizeProductGallery } from './productGalleryHelpers.ts'
import { branchRuleErrorKey } from '../../../api/branchRuleErrors.ts'
import { stockFailureText } from '../../../utils/stockAdjustOutcome.ts'
import { runConcurrentTasks } from '../../../utils/bulkOps.ts'

type StockAdjustmentType = 'add' | 'remove'

interface UserRecord {
  id?: unknown
  name?: unknown
}

interface BranchStockRecord {
  branch_id?: unknown
  branch_name?: unknown
  quantity?: unknown
  [key: string]: unknown
}

interface ProductRecord {
  id?: unknown
  name?: unknown
  sku?: unknown
  barcode?: unknown
  category?: unknown
  brand?: unknown
  unit?: unknown
  description?: unknown
  selling_price_usd?: unknown
  selling_price_khr?: unknown
  wholesale_price_usd?: unknown
  wholesale_price_khr?: unknown
  purchase_price_usd?: unknown
  purchase_price_khr?: unknown
  cost_price_usd?: unknown
  cost_price_khr?: unknown
  low_stock_threshold?: unknown
  out_of_stock_threshold?: unknown
  supplier?: unknown
  custom_fields?: unknown
  image_gallery?: unknown
  image_path?: unknown
  is_active?: unknown
  is_group?: unknown
  parent_id?: unknown
  branch_stock?: BranchStockRecord[]
  updated_at?: unknown
  [key: string]: unknown
}

interface BranchRecord {
  id?: unknown
  is_default?: unknown
  [key: string]: unknown
}

interface BranchStockAdjustment {
  branchId: number
  type: StockAdjustmentType
  quantity: number
}

interface ProductBranchInitializePlan {
  action: 'initialize'
  branchId: number
}

interface ProductBranchTransferPlan {
  action: 'transfer'
  fromBranchId: number
  toBranchId: number
  quantity: number
}

type ProductBranchMovePlan = ProductBranchInitializePlan | ProductBranchTransferPlan

interface ProductBulkRunEntry {
  item?: unknown
  [key: string]: unknown
}

interface ProductBulkRun {
  successes?: ProductBulkRunEntry[]
  failures?: ProductBulkRunEntry[]
  [key: string]: unknown
}

type ProductUpdates = Record<string, unknown>

interface ProductBulkForm {
  category?: unknown
  unit?: unknown
  supplier?: unknown
  brand?: unknown
  low_stock_threshold?: unknown
  [key: string]: unknown
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  const parsed = Number(value ?? fallback)
  return Number.isFinite(parsed) ? parsed : fallback
}

function hasBulkFormValue(value: unknown): boolean {
  return value !== undefined && value !== ''
}

function stringOrEmpty(value: unknown): string {
  return value ? String(value) : ''
}

export function editableCostText(value: unknown): string {
  return knownCost(value) === null ? '' : editableMoneyValue(value)
}

export function costInputPreview(raw: unknown): number | null {
  return knownCost(typeof raw === 'string' ? raw.replace(/,/g, '') : raw)
}

export function isValidCostInput(raw: unknown): boolean {
  return raw == null || (typeof raw === 'string' && raw.trim() === '') || costInputPreview(raw) !== null
}

export function costInputToPayload(raw: unknown): number | null {
  if (!isValidCostInput(raw)) throw new TypeError('Invalid cost input')
  const cost = costInputPreview(raw)
  return cost === null ? null : normalizeInternalMoney(cost)
}

function snapshotCostValue(value: unknown): unknown {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return null
  return knownCost(value) ?? value
}

function snapshotCostFields(snapshot: ProductRecord): ProductUpdates {
  const result: ProductUpdates = {}
  for (const currency of ['usd', 'khr']) {
    const cost = `cost_price_${currency}`
    const purchase = `purchase_price_${currency}`
    const own = snapshot[cost]
    const mirror = snapshot[purchase]
    if (own === undefined && mirror === undefined) continue
    if (own !== undefined) result[cost] = snapshotCostValue(own)
    else {
      const fallback = knownCost(mirror)
      result[cost] = fallback !== null && fallback > 0 ? snapshotCostValue(mirror) : null
    }
    result[purchase] = mirror !== undefined && mirror !== '' ? snapshotCostValue(mirror) : result[cost] ?? 0
  }
  return result
}

export function buildProductWritePayload(snapshot: ProductRecord = {}, user: UserRecord = {}): ProductUpdates {
  const customFields = snapshot.custom_fields
  const serializedCustomFields = customFields !== null && typeof customFields === 'object' ? JSON.stringify(customFields) : customFields
  const gallery = normalizeProductGallery(snapshot.image_gallery, snapshot.image_path || null)
  return {
    name: stringOrEmpty(snapshot.name),
    sku: stringOrEmpty(snapshot.sku),
    barcode: stringOrEmpty(snapshot.barcode),
    category: stringOrEmpty(snapshot.category),
    brand: stringOrEmpty(snapshot.brand),
    unit: stringOrEmpty(snapshot.unit) || 'pcs',
    description: stringOrEmpty(snapshot.description),
    selling_price_usd: normalizePriceValue(snapshot.selling_price_usd || 0),
    selling_price_khr: normalizePriceValue(snapshot.selling_price_khr || 0),
    // The tier column, and NO `?? selling_price` fallback. The old VIP pair
    // that stood here defaulted to the selling price whenever a snapshot
    // omitted it, so any writer that built a payload from a partial record
    // silently stamped the selling price into the tier column -- a
    // client-composed value overwriting what the server held. That is
    // exactly the defect that would have re-polluted this column right after
    // migration 0111 moved 9,552 real prices into it. A snapshot that does
    // not carry a wholesale price writes 0, which reads as "no wholesale
    // price set" everywhere and offers no tier at the POS.
    wholesale_price_usd: normalizePriceValue(snapshot.wholesale_price_usd ?? 0),
    wholesale_price_khr: normalizePriceValue(snapshot.wholesale_price_khr ?? 0),
    ...snapshotCostFields(snapshot),
    low_stock_threshold: Number(snapshot.low_stock_threshold || 0),
    out_of_stock_threshold: Number(snapshot.out_of_stock_threshold || 0),
    supplier: stringOrEmpty(snapshot.supplier),
    ...(customFields === undefined ? {} : { custom_fields: serializedCustomFields }),
    image_gallery: gallery,
    image_path: gallery[0] || null,
    is_group: snapshot.parent_id ? 0 : (snapshot.is_group ? 1 : 0),
    parent_id: snapshot.parent_id ? Number(snapshot.parent_id) : null,
    userId: user.id,
    userName: user.name,
  }
}

// F2 / RV-1 (5 Oct 2026). An Undo or Redo on the Products page restores
// product FIELDS only -- never stock. It used to post an /adjust "correction"
// of snapshot minus current for every branch, which wrote an old figure back
// over whatever happened since: edit while 10 on hand, sell 3, Undo, and 3
// phantom units appeared on a correction lot while the sale still stood (an
// Undo after a receipt removed the received units the same way). Stock moves
// only through ledgered stock actions, each reversed from its own record.
export const PRODUCT_RESTORE_STOCK_KEYS = Object.freeze(['stock_quantity', 'branch_stock', 'branch_batch_stock', 'rfid_confirmed_qty'] as const)

export { snapshotHoldsStock } from './productSnapshotStock.ts'

export function stripProductStockFields<T extends Record<string, unknown>>(payload: T): T {
  const next = { ...payload }
  for (const key of PRODUCT_RESTORE_STOCK_KEYS) delete (next as Record<string, unknown>)[key]
  return next
}

// The values the person saw, for the fields an edit sends. The server judges those fields one by one instead of the
// row's time stamp (every sale moves it), and refuses only when one of them really changed meanwhile.
export function withSeen(payload: ProductUpdates, opened: object | null | undefined): ProductUpdates {
  if (!opened) return payload
  return { ...payload, seen: Object.fromEntries(Object.keys(payload).filter((key) => Object.prototype.hasOwnProperty.call(opened, key)).map((key) => [key, (opened as ProductUpdates)[key]])) }
}

export interface ProductClash { field: string; mine: unknown; theirs: unknown }

// Saves an edit; when the server says somebody else changed a field it writes, the person sees both values and chooses:
// theirs stay and the rest is saved, or theirs are replaced by theirs own choice. Answers with what was finally sent.
export async function saveResolvingClashes<T, R extends object>(
  payload: ProductUpdates,
  opened: R | null,
  deps: {
    send: (body: ProductUpdates) => Promise<T>
    latest: () => Promise<ProductRecord | null | undefined>
    choose: (clashes: ProductClash[], keep: 'mine' | 'theirs') => Promise<boolean>
  },
): Promise<{ response: T; body: ProductUpdates; seen: R | null }> {
  let body = payload
  let seen = opened
  for (let round = 0; ; round++) {
    try {
      return { response: await deps.send(withSeen(body, seen)), body, seen }
    } catch (error) {
      const refusal = error as { changed?: Array<{ field: string }> | null; code?: string } | null
      if (!seen || round >= 3 || (!refusal?.changed?.length && refusal?.code !== 'write_conflict')) throw error
      const current = await deps.latest() as ProductUpdates | null | undefined
      if (!current) throw error
      // A refusal by the time stamp names no field: compare the newest row with the one the form opened with.
      const opening = seen as ProductUpdates
      const changed = refusal?.changed?.length ? refusal.changed : Object.keys(body)
        .filter((field) => !['updated_at', 'stock_quantity', 'expectedUpdatedAt'].includes(field) && Object.prototype.hasOwnProperty.call(opening, field) && Object.prototype.hasOwnProperty.call(current, field)
          && JSON.stringify(current[field] ?? '') !== JSON.stringify(opening[field] ?? ''))
        .map((field) => ({ field }))
      if ('expectedUpdatedAt' in body) body = { ...body, expectedUpdatedAt: current.updated_at }
      // Nothing the form writes differs (a sale moved the stamp): send again, asking nothing.
      if (!changed.length) continue
      const clashes = changed.map(({ field }) => ({ field, mine: body[field], theirs: current[field] }))
      const theirs = Object.fromEntries(changed.map(({ field }) => [field, current[field]]))
      if (changed.some(({ field }) => field === 'image_gallery')) theirs.image_path = current.image_path
      if (await deps.choose(clashes, 'mine')) seen = { ...seen, ...theirs }
      else if (await deps.choose(clashes, 'theirs')) {
        seen = { ...seen, ...theirs }
        body = { ...body, ...theirs }
      } else throw error
    }
  }
}

// The row as a bulk action left it: the fields it sent (the server keeps a cost and its purchase twin as one figure).
export function withUpdates<T extends object>(snapshot: T, updates: ProductUpdates): T {
  const next: ProductUpdates = { ...(snapshot as ProductUpdates), ...updates }
  for (const currency of ['usd', 'khr']) if (`cost_price_${currency}` in updates) next[`purchase_price_${currency}`] = updates[`cost_price_${currency}`]
  return next as T
}

// Restorable fields buildProductWritePayload does not carry: without them an Undo left a discount or expiry on.
const RESTORE_EXTRA_FIELDS = ['discount_enabled', 'discount_type', 'discount_percent', 'discount_amount_usd', 'discount_amount_khr', 'discount_label', 'discount_badge_color', 'discount_starts_at', 'discount_ends_at', 'expiry_date', 'expiry_alert_days']

// The other products a carried rename renamed, as the server listed them with the names they had: Undo gives each its own
// back, only while it still holds the new one. Null when the server listed none, so no Undo can put them all back.
export function carriedRenameSnapshots(rows: unknown, editedId: number, newName: unknown): { before: Array<{ id: number; name: string }>; after: Array<{ id: number; name: string }> } | null {
  if (!Array.isArray(rows)) return null
  const others = (rows as Array<{ id?: unknown; name?: unknown }>).filter((row) => Number(row?.id) > 0 && Number(row.id) !== editedId)
  return {
    before: others.map((row) => ({ id: Number(row.id), name: String(row.name ?? '') })),
    after: others.map((row) => ({ id: Number(row.id), name: String(newName ?? '') })),
  }
}

// One Undo or Redo of one product: only what the action changed (`only` narrows it to the fields the action sent), the
// values to put back, and in `seen` the values the action wrote. Null when there is nothing to put back.
export function buildProductRestorePayload(
  target: ProductRecord,
  written: ProductRecord,
  build: (snapshot: ProductRecord) => ProductUpdates,
  only?: string[],
): ProductUpdates | null {
  const read = (snapshot: ProductRecord) => stripProductStockFields({
    ...Object.fromEntries(RESTORE_EXTRA_FIELDS.map((key) => [key, (snapshot as ProductUpdates)[key]]).filter(([, value]) => value !== undefined)),
    ...build(snapshot),
  })
  const back = read(target)
  const wrote = read(written)
  const wanted = only && new Set(only.flatMap((key) => [key, key.replace(/^cost_price_/, 'purchase_price_'), key.replace(/^purchase_price_/, 'cost_price_'), key === 'image_path' ? 'image_gallery' : key]))
  const changed = Object.keys(back).filter((key) => key !== 'userId' && key !== 'userName' && (!wanted || wanted.has(key))
    && JSON.stringify(back[key] ?? null) !== JSON.stringify(wrote[key] ?? null))
  if (!changed.length) return null
  if (changed.includes('image_gallery') && !changed.includes('image_path')) changed.push('image_path')
  return {
    ...Object.fromEntries(changed.map((key) => [key, back[key]])),
    seen: Object.fromEntries(changed.map((key) => [key, wrote[key] ?? null])),
    restore: true,
    userId: back.userId,
    userName: back.userName,
  }
}

export interface ProductRestoreKept {
  id: number
  name: string
  changes: Array<{ field: string; to?: unknown }>
}

export interface ProductSnapshotFieldRestoreDeps {
  fetchProductsByIds: (ids: number[]) => Promise<ProductRecord[] | null | undefined>
  buildPayload: (snapshot: ProductRecord) => ProductUpdates
  updateProduct: (productId: number, payload: Record<string, unknown>) => Promise<unknown>
}

// Undo (targets = before, written = after) or Redo (the two the other way round). The server writes a field only where the
// product still holds what the action wrote, and answers with what it kept. Returns how many products were put back and
// what stayed; throws the first failure after every product has been tried, with `notRestored`, `restored` and `kept` on it.
export async function restoreProductSnapshotFields(
  targets: ProductRecord[],
  written: ProductRecord[],
  deps: ProductSnapshotFieldRestoreDeps,
  only?: (productId: number) => string[] | undefined,
): Promise<{ restored: number; kept: ProductRestoreKept[] }> {
  const ids = [...new Set(targets.map((snapshot) => Number(snapshot?.id || 0)).filter((id) => Number.isInteger(id) && id > 0))]
  const kept: ProductRestoreKept[] = []
  if (!ids.length) return { restored: 0, kept }
  const present = new Set((await deps.fetchProductsByIds(ids) || []).map((product) => Number(product?.id || 0)))
  const writtenById = new Map(written.map((snapshot) => [Number(snapshot?.id || 0), snapshot]))
  // A few at a time: hundreds sent together wait past their own time limit.
  const run = await runConcurrentTasks(targets, async (target: ProductRecord) => {
    const productId = Number(target?.id || 0)
    const after = writtenById.get(productId)
    if (!after) return 0
    if (!present.has(productId)) {
      kept.push({ id: productId, name: String((target as ProductUpdates).name || `#${productId}`), changes: [{ field: 'removed' }] })
      return 0
    }
    const payload = buildProductRestorePayload(target, after, deps.buildPayload, only?.(productId))
    if (!payload) return 0
    const response = await deps.updateProduct(productId, payload) as { success?: boolean; error?: string; unchanged?: boolean; kept?: ProductRestoreKept['changes'] } | undefined
    if (response?.success === false) throw new Error(response.error || 'Failed to restore product')
    if (response?.kept?.length) kept.push({ id: productId, name: String((target as ProductUpdates).name || `#${productId}`), changes: response.kept })
    return response?.unchanged ? 0 : 1
  })
  const restored = run.successes.reduce((sum, result) => sum + Number(result.value), 0)
  if (run.failures.length) throw Object.assign((run.failures[0].error || new Error('Failed to restore products')) as Error, { notRestored: run.failures.length, restored, kept })
  return { restored, kept }
}

export function buildProductBranchStockAdjustments(snapshot: ProductRecord = {}, currentProduct: ProductRecord = {}): BranchStockAdjustment[] {
  const targetMap = new Map<number, number>()
  for (const entry of snapshot?.branch_stock || []) {
    const branchId = Number(entry?.branch_id || 0)
    if (!Number.isFinite(branchId) || branchId <= 0) continue
    targetMap.set(branchId, toFiniteNumber(entry?.quantity, 0))
  }

  const currentMap = new Map<number, number>()
  for (const entry of currentProduct?.branch_stock || []) {
    const branchId = Number(entry?.branch_id || 0)
    if (!Number.isFinite(branchId) || branchId <= 0) continue
    currentMap.set(branchId, toFiniteNumber(entry?.quantity, 0))
  }

  const branchIds = [...new Set([...targetMap.keys(), ...currentMap.keys()])]
  return branchIds
    .map((branchId): BranchStockAdjustment | null => {
      const targetQty = toFiniteNumber(targetMap.get(branchId), 0)
      const currentQty = toFiniteNumber(currentMap.get(branchId), 0)
      if (targetQty === currentQty) return null
      return {
        branchId,
        type: targetQty > currentQty ? 'add' : 'remove',
        quantity: Math.abs(targetQty - currentQty),
      }
    })
    .filter((entry): entry is BranchStockAdjustment => entry !== null)
}

/** What moving one product to a branch takes: a transfer when it has stock somewhere else, 'initialize' when it has none anywhere (nothing to move). */
export function buildProductBranchMovePlan(product: ProductRecord = {}, targetBranchId: unknown = 0): ProductBranchMovePlan | null {
  const toBranchId = Number(targetBranchId || 0)
  if (!Number.isFinite(toBranchId) || toBranchId <= 0) return null

  const currentBranch = (product?.branch_stock || [])
    .map((entry) => ({
      branchId: Number(entry?.branch_id || 0),
      quantity: toFiniteNumber(entry?.quantity, 0),
    }))
    .find((entry) => Number.isFinite(entry.branchId) && entry.branchId > 0 && entry.quantity > 0)

  if (!currentBranch) {
    return {
      action: 'initialize',
      branchId: toBranchId,
    }
  }

  if (currentBranch.branchId === toBranchId) return null

  return {
    action: 'transfer',
    fromBranchId: currentBranch.branchId,
    toBranchId,
    quantity: currentBranch.quantity,
  }
}

// A stock write's refusal in the screen's language: our own codes here, then the branch rules and the request codes.
export function stockWriteRefusalText(error: unknown, tr: (key: string, fallback: string) => string): string {
  const source = (error || {}) as { code?: string; message?: string; params?: { name?: unknown; max?: unknown; branch?: unknown } | null }
  const params = source.params
  if (source.code === 'stock_changed') return tr('product_err_stock_changed', 'The stock changed while this was being saved. Nothing was changed; check it and press again.')
  if (source.code === 'product_missing') return tr('product_err_missing', 'A selected product no longer exists. Nothing was changed. Refresh the list.')
  if (params && source.code === 'stock_conflict') return tr('product_clear_stock_went_up', 'Stock of {name} went up. Nothing was changed. Check it and press again.').replace('{name}', String(params.name))
  if (params && source.code === 'stock_ledgers_differ') return tr('product_err_stock_ledgers_differ', 'The received dates of {name} hold more than the branch. Nothing was changed. Set its stock by a count first.').replace('{name}', String(params.name))
  if (params && source.code === 'stock_clear_too_many') return tr('product_err_too_many', 'Choose at most {max} products at a time. Nothing was changed.').replace('{max}', String(params.max))
  if (params && source.code === 'stock_clear_closed_branch') return tr('product_err_closed_branch', '{name} still has units at {branch}, which is switched off. Nothing was changed.').replace('{name}', String(params.name)).replace('{branch}', String(params.branch))
  const branchKey = branchRuleErrorKey(error)
  return branchKey ? tr(branchKey, String(source.message || '')) : stockFailureText(error, tr, tr('failed', 'Failed'))
}

export function summarizeProductBulkRun(run: ProductBulkRun = {}) {
  const updatedIds = (run?.successes || [])
    .map((entry) => Number(entry?.item))
    .filter((id) => Number.isFinite(id) && id > 0)
  const failedIds = (run?.failures || [])
    .map((entry) => Number(entry?.item))
    .filter((id) => Number.isFinite(id) && id > 0)
  return {
    done: updatedIds.length,
    failed: failedIds.length,
    failedIds,
    updatedIds,
  }
}

export function buildDefinedProductUpdates(updates: ProductUpdates = {}): ProductUpdates {
  return Object.fromEntries(
    Object.entries(updates || {}).filter(([, value]) => value !== undefined),
  )
}

export function canonicalProductBulkUpdates(updates: ProductUpdates = {}): ProductUpdates {
  const result = buildDefinedProductUpdates(updates)
  for (const currency of ['usd', 'khr']) {
    const alias = `purchase_price_${currency}`
    const cost = `cost_price_${currency}`
    if (Object.prototype.hasOwnProperty.call(result, alias)) {
      if (!Object.prototype.hasOwnProperty.call(result, cost)) result[cost] = result[alias]
      delete result[alias]
    }
  }
  return result
}

export function buildProductBulkUpdatePayload(
  updates: ProductUpdates = {},
  currentProduct: ProductRecord = {},
  user: UserRecord = {},
  fallbackUpdatedAt: unknown = undefined,
): ProductUpdates {
  const expectedUpdatedAt = currentProduct?.updated_at || fallbackUpdatedAt || undefined
  return {
    ...canonicalProductBulkUpdates(updates),
    updated_at: expectedUpdatedAt,
    expectedUpdatedAt,
    userId: user.id,
    userName: user.name,
  }
}

export function buildProductBulkInfoUpdates(form: ProductBulkForm = {}): ProductUpdates {
  const updates: ProductUpdates = {}
  if (form.category) updates.category = form.category
  if (form.unit) updates.unit = form.unit
  if (form.supplier) updates.supplier = form.supplier
  if (form.brand) updates.brand = form.brand
  if (hasBulkFormValue(form.low_stock_threshold)) {
    const threshold = Number.parseInt(String(form.low_stock_threshold), 10)
    if (Number.isFinite(threshold)) updates.low_stock_threshold = threshold
  }
  return updates
}

export function buildProductBulkPricingUpdates(form: ProductBulkForm = {}): ProductUpdates {
  const updates: ProductUpdates = {}
  for (const field of [
    'selling_price_usd',
    'selling_price_khr',
    'wholesale_price_usd',
    'wholesale_price_khr',
    'purchase_price_usd',
    'purchase_price_khr',
  ]) {
    if (!hasBulkFormValue(form[field])) continue
    updates[field] = field.startsWith('purchase_price_')
      // Preserve the editor's decimal source until the server has loaded the
      // authoritative before-image. Pre-quantizing here turns an unchanged
      // historical value such as 2.345678 into a destructive 2.3457 update,
      // and can turn a small raw negative into zero before server validation.
      // Preserve nullable input and raw decimal text for server validation.
      ? form[field]
      : normalizePriceValue(form[field])
  }
  return updates
}

// --- relative price adjustment ("raise everything by $1") -----------------
//
// buildProductBulkPricingUpdates above SETS every selected product to the
// same absolute price. That is the wrong tool for "add $1 to all of these":
// it would flatten a catalogue of differently-priced products to one value.
// This computes a PER-PRODUCT update instead, since each result depends on
// that product's own current price.
//
// Deliberate decisions, each of which is a way this can go wrong quietly:
//
//   - Only the fields named in `fields` are touched. "Selling price only"
//     has to mean only that -- a helper that also nudged cost price would
//     silently change every margin in the catalogue.
//   - `skipZeroPriced` exists because a 0 usually means "not priced yet",
//     not "free". Adding $1 to those would invent a price for products
//     nobody has priced, which is worse than skipping them.
//   - Results are clamped at 0. A decrease bigger than the current price
//     would otherwise produce a negative price, which is never a real
//     intent and would corrupt totals downstream.
//   - Selling/wholesale retains the existing catalogue display policy (USD
//     cents, whole KHR for relative changes). Purchase price is internal
//     cost, so it uses the four-decimal money kernel in both currencies.
//   - A product whose every targeted field is skipped yields NO update at
//     all, rather than an empty write. That keeps the "changed N products"
//     count honest and avoids pointless round trips.

export type BulkPriceField =
  | 'selling_price_usd'
  | 'selling_price_khr'
  | 'wholesale_price_usd'
  | 'wholesale_price_khr'
  | 'purchase_price_usd'
  | 'purchase_price_khr'

export interface BulkPriceAdjustment {
  /** 'increase' adds, 'decrease' subtracts. */
  direction: 'increase' | 'decrease'
  /** Always a positive magnitude; `direction` carries the sign. */
  amount: unknown
  /** Which price columns to move. Empty means nothing is changed. */
  fields: readonly BulkPriceField[]
  /**
   * Leave a product alone when the field being adjusted is currently 0.
   * A 0 in this catalogue means "not priced yet" far more often than it
   * means "free".
   */
  skipZeroPriced?: boolean
}

export interface BulkPriceAdjustmentResult {
  id: number
  updates: ProductUpdates
}

function roundCatalogPrice(value: number, field: BulkPriceField): number {
  if (field.endsWith('_khr')) return Math.round(value)
  return Math.round(value * 100) / 100
}

/** The catalog cost behind a purchase column: the cost column when the record carries it (the purchase column is a DEFAULT-0 mirror), else the purchase value itself. */
function catalogCostOf(product: ProductRecord, field: 'purchase_price_usd' | 'purchase_price_khr'): unknown {
  const own = field === 'purchase_price_usd' ? product?.cost_price_usd : product?.cost_price_khr
  return own !== undefined ? own : product?.[field]
}

function isPurchasePriceField(field: BulkPriceField): field is 'purchase_price_usd' | 'purchase_price_khr' {
  return field.startsWith('purchase_price_')
}

export function buildProductBulkPriceAdjustments(
  products: ProductRecord[] = [],
  adjustment: BulkPriceAdjustment,
): BulkPriceAdjustmentResult[] {
  const magnitude = Math.abs(toFiniteNumber(adjustment?.amount, 0))
  const fields = adjustment?.fields || []
  // A zero amount is a no-op, not a write of the same value back.
  if (!magnitude || !fields.length) return []
  const delta = adjustment.direction === 'decrease' ? -magnitude : magnitude

  const results: BulkPriceAdjustmentResult[] = []
  for (const product of products) {
    const id = Number(product?.id || 0)
    if (!Number.isFinite(id) || id <= 0) continue

    const updates: ProductUpdates = {}
    for (const field of fields) {
      if (isPurchasePriceField(field) && knownCost(catalogCostOf(product, field)) === null) continue
      const rawCurrent = toFiniteNumber(isPurchasePriceField(field) ? catalogCostOf(product, field) : product?.[field], 0)
      const current = isPurchasePriceField(field) ? normalizeInternalMoney(rawCurrent) : normalizePriceValue(rawCurrent)
      // "Unpriced" means the stored value is actually zero. A positive
      // historical value below one four-decimal tick is still priced and must
      // not disappear merely because its canonical comparison rounds to 0.
      if (adjustment.skipZeroPriced && rawCurrent === 0 && !isPurchasePriceField(field)) continue
      let next: number
      if (isPurchasePriceField(field)) {
        try {
          const moved = addMoney4(rawCurrent, delta)
          next = moved < 0 ? 0 : moved
        } catch {
          // Invalid/out-of-range input is not a usable product update. The
          // caller's existing "nothing to change" path keeps it out of the
          // network instead of emitting Infinity or a partially priced row.
          continue
        }
      } else {
        next = roundCatalogPrice(Math.max(0, current + delta), field)
      }
      // Skip a field the adjustment does not actually move -- e.g. a
      // decrease against a price already at 0.
      if (next === current
        && !(isPurchasePriceField(field) && adjustment.direction === 'decrease' && next === 0 && rawCurrent > 0)) continue
      updates[field] = next
    }
    if (Object.keys(updates).length) results.push({ id, updates })
  }
  return results
}

/** Products a cut would leave with a selling or wholesale price of 0: the cut is refused, as on the whole catalogue (routes/products.ts). */
export function countPricesCutToZero(products: ProductRecord[] = [], adjustment: BulkPriceAdjustment): number {
  if (adjustment?.direction !== 'decrease') return 0
  const magnitude = Math.abs(toFiniteNumber(adjustment.amount, 0))
  if (!magnitude) return 0
  return products.filter((product) => (adjustment.fields || []).some((field) => {
    if (isPurchasePriceField(field)) return false
    const current = toFiniteNumber(product?.[field], 0)
    return current > 0 && roundCatalogPrice(current - magnitude, field) <= 0
  })).length
}

/** How many products a given adjustment would actually change. For preview text. */
export function countProductBulkPriceAdjustments(
  products: ProductRecord[] = [],
  adjustment: BulkPriceAdjustment,
): number {
  return buildProductBulkPriceAdjustments(products, adjustment).length
}

export function getDefaultProductRestoreBranchId(branches: BranchRecord[] = []): number {
  const defaultBranch = branches.find((branch) => branch?.is_default) || branches[0] || {}
  const branchId = Number(defaultBranch?.id || 0)
  return Number.isFinite(branchId) && branchId > 0 ? branchId : 0
}

export function buildDeletedProductIdSet(snapshots: ProductRecord[] = []): Set<number> {
  return new Set(
    snapshots
      .map((snapshot) => Number(snapshot?.id || 0))
      .filter((id) => Number.isFinite(id) && id > 0),
  )
}

export function getPreferredProductRestoreBranchId(snapshot: ProductRecord = {}, defaultBranchId: unknown = 0): number {
  const fallbackBranchId = Number(defaultBranchId || 0)
  const preferredEntry = (snapshot?.branch_stock || []).find((entry) => toFiniteNumber(entry?.quantity, 0) > 0)
  const preferredBranchId = Number(preferredEntry?.branch_id || 0)
  if (Number.isFinite(preferredBranchId) && preferredBranchId > 0) return preferredBranchId
  return Number.isFinite(fallbackBranchId) && fallbackBranchId > 0 ? fallbackBranchId : 0
}

export function resolveRestoredProductParentId(
  snapshot: ProductRecord = {},
  deletedIdSet: Set<number> = new Set(),
  restoredIdMap: Map<number, unknown> = new Map(),
): number {
  const originalParentId = Number(snapshot?.parent_id || 0)
  if (!Number.isFinite(originalParentId) || originalParentId <= 0) return 0
  if (!deletedIdSet.has(originalParentId)) return originalParentId
  const restoredParentId = Number(restoredIdMap.get(originalParentId) || 0)
  return Number.isFinite(restoredParentId) && restoredParentId > 0 ? restoredParentId : 0
}

// What the form writes for a figure the row does not hold: not a change of the person's.
const FORM_EMPTY: Record<string, unknown> = { discount_enabled: 0, discount_type: 'percent', discount_percent: 0, discount_amount_usd: 0,
  discount_amount_khr: 0, discount_badge_color: '#e11d48', low_stock_threshold: 10, out_of_stock_threshold: 0, expiry_alert_days: 30 }
// Each is one thing: one part changed by the person keeps all of theirs, so a clash is asked and never mixed.
const ONE_THING = [['discount_enabled', 'discount_type', 'discount_percent', 'discount_amount_usd', 'discount_amount_khr', 'discount_label', 'discount_badge_color', 'discount_starts_at', 'discount_ends_at'], ['image_path', 'image_gallery'], ['selling_price_usd', 'selling_price_khr'], ['wholesale_price_usd', 'wholesale_price_khr']]
// Not the row's figures: stock has its own writers, the rest only steers the save.
const NEVER_TAKEN = new Set(['id', 'stock_quantity', 'updated_at', 'expectedUpdatedAt', 'client_request_id', 'userId', 'userName'])

function leftAsOpened(typed: unknown, was: unknown, field: string): boolean {
  // A sale price left empty reads 0. A cost does not: unknown and free differ.
  if (/^(selling|wholesale)_price_/.test(field)) return (Number(typed) || 0) === (Number(was) || 0)
  const plain = (value: unknown) => value === undefined || value === null || value === '' ? FORM_EMPTY[field] ?? '' : value
  const [a, b] = [plain(typed), plain(was)]
  if (typeof a === 'object' || typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b)
  return String(a) === String(b) || (a !== '' && b !== '' && Number(a) === Number(b))
}

/** A field the person left as the form opened it takes the row's present value, so a change somebody else saved meanwhile is not written over. */
export function keepNewerUntouched<F extends object>(form: F, opened: object | null | undefined, current: object | null | undefined): F {
  const was = opened as Record<string, unknown> | null | undefined
  const now = current as Record<string, unknown> | null | undefined
  if (!was?.id || !now || Number(was.id) !== Number(now.id)) return form
  const out = { ...form } as Record<string, unknown>
  const touched = new Set(Object.keys(out).filter((field) => !leftAsOpened(out[field], was[field], field)))
  for (const group of ONE_THING) if (group.some((field) => touched.has(field))) for (const field of group) touched.add(field)
  for (const field of Object.keys(out)) {
    if (field in now && !touched.has(field) && !NEVER_TAKEN.has(field) && !field.startsWith('__')) out[field] = now[field]
  }
  return out as F
}
