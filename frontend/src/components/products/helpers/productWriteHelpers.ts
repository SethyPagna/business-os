import { editableMoneyValue, normalizeInternalMoney, normalizePriceValue } from '../../../utils/pricing.ts'
import { addMoney4 } from '../../../utils/moneyPrecision.ts'
import { knownCost } from '../../../utils/costDisplay.ts'
import { normalizeProductGallery } from './productGalleryHelpers.ts'
import { createClientRequestId } from '../../../api/requestIds.ts'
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

interface ClearStockAdjustment {
  branchId: number
  quantity: number
  unitCostUsd: unknown
  unitCostKhr: unknown
}

interface ProductStockAdjustmentOptions {
  productId?: unknown
  productName?: unknown
  type?: StockAdjustmentType | string
  quantity?: unknown
  branchId?: unknown
  unitCostUsd?: unknown
  unitCostKhr?: unknown
  reason?: unknown
  user?: UserRecord
  /**
   * N14-D. 'correction' marks a movement that restores a figure the ledger
   * already held. Those are the only writes exempt from the supplier + cost a
   * stock-in must carry, and the exemption is stated on the wire rather than
   * inferred from a reason string, so routes/inventory.ts can record which it
   * was. Since F2 (5 Oct 2026) no Products-page Undo sends one: a snapshot
   * restore writes product fields only.
   */
  attribution?: 'receipt' | 'correction'
  supplierId?: unknown
  supplierName?: unknown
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

// A product with no stock anywhere is "moved" by adding it to the target branch at quantity 0, which is a POST /api/inventory/adjust.
// The Worker answers that 403 without Adjust / receive stock, so a role without it gets this plan instead of a call that cannot succeed.
interface ProductBranchSkipPlan {
  action: 'skip'
  reason: 'adjust_required'
  branchId: number
}

type ProductBranchMovePlan = ProductBranchInitializePlan | ProductBranchTransferPlan | ProductBranchSkipPlan

interface ProductTransferStockOptions {
  productId?: unknown
  productName?: unknown
  reason?: unknown
  user?: UserRecord
}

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

export interface ProductSnapshotFieldRestoreDeps {
  fetchProductsByIds: (ids: number[]) => Promise<ProductRecord[] | null | undefined>
  buildPayload: (snapshot: ProductRecord) => Promise<Record<string, unknown>> | Record<string, unknown>
  updateProduct: (productId: number, payload: Record<string, unknown>) => Promise<unknown>
}

// Writes each snapshot's product fields back, against the version read just
// now, and nothing else. Returns how many products were written; throws the
// first failure after every product has been tried.
export async function restoreProductSnapshotFields(snapshots: ProductRecord[] = [], deps: ProductSnapshotFieldRestoreDeps): Promise<number> {
  const ids = [...new Set(snapshots.map((snapshot) => Number(snapshot?.id || 0)).filter((id) => Number.isInteger(id) && id > 0))]
  if (!ids.length) return 0
  const latest = await deps.fetchProductsByIds(ids)
  const latestById = new Map((latest || []).map((product) => [Number(product?.id || 0), product]))
  const results = await Promise.allSettled(snapshots.map(async (snapshot) => {
    const productId = Number(snapshot?.id || 0)
    const current = latestById.get(productId)
    if (!current) return 0
    const payload = stripProductStockFields(await deps.buildPayload(snapshot))
    payload.expectedUpdatedAt = current.updated_at || undefined
    await deps.updateProduct(productId, payload)
    return 1
  }))
  const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failure) throw (failure.reason || new Error('Failed to restore products'))
  return results.reduce((sum, result) => sum + (result.status === 'fulfilled' ? result.value : 0), 0)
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

// REVERT-SET (owner, 6 Oct 2026: "Revert should fully revert, never leaves a
// stock effect behind"). A History Undo/Redo of a stock action moves exactly
// the quantities that action recorded -- never "back to the snapshot", which
// re-added every unit sold in between (snapshot - current) and zeroed every
// delivery received in between. These are the recorded effects and their
// exact inverses; the Worker refuses a removal the branch can no longer cover.
export type RecordedStockRemoval = { productId: number; branchId: number; quantity: number }
export type RecordedStockTransfer = { productId: number; fromBranchId: number; toBranchId: number; quantity: number }

/** The stock writes that undo (put back) or redo (take again) recorded removals. */
export function recordedRemovalReplay(removals: readonly RecordedStockRemoval[], direction: 'undo' | 'redo') {
  return removals
    .filter((entry) => entry.productId > 0 && entry.branchId > 0 && entry.quantity > 0)
    .map((entry) => ({ ...entry, type: direction === 'undo' ? 'add' as const : 'remove' as const }))
}

/** The transfers that undo (move back) or redo (move again) recorded transfers. */
export function recordedTransferReplay(transfers: readonly RecordedStockTransfer[], direction: 'undo' | 'redo'): RecordedStockTransfer[] {
  return transfers
    .filter((entry) => entry.productId > 0 && entry.fromBranchId > 0 && entry.toBranchId > 0 && entry.quantity > 0)
    .map((entry) => direction === 'undo'
      ? { productId: entry.productId, fromBranchId: entry.toBranchId, toBranchId: entry.fromBranchId, quantity: entry.quantity }
      : { ...entry })
}

const replayRounds = new WeakMap<object, { base: string; direction: 'undo' | 'redo'; round: number }>()

// One request id per recorded line and round. Tapping Undo (or Redo) again after a half failure resends the same ids, so
// the Worker answers the lines it already applied from its receipt instead of applying them twice. The round moves only
// when the direction changes, so Undo -> Redo -> Undo writes each time.
export async function sendRecordedReplay<TLine>(
  record: object,
  direction: 'undo' | 'redo',
  lines: TLine[],
  send: (line: TLine, clientRequestId: string) => Promise<unknown>,
): Promise<void> {
  const state = replayRounds.get(record) || { base: createClientRequestId('replay'), direction, round: 1 }
  if (state.direction !== direction) {
    state.direction = direction
    state.round += 1
  }
  replayRounds.set(record, state)
  const prefix = `${state.base}_${state.round}`
  const run = await runConcurrentTasks(lines, (line: TLine, index: number) => send(line, `${prefix}_${index}`))
  if (run.failures.length) throw (run.failures[0]?.error || new Error('Failed to replay the stock change'))
}

function clearStockUnitCost(cost: unknown, purchase: unknown): number | null {
  return knownCost(cost !== undefined ? cost : purchase)
}

export function buildProductClearStockAdjustments(product: ProductRecord = {}): ClearStockAdjustment[] {
  const unitCostUsd = clearStockUnitCost(product?.cost_price_usd, product?.purchase_price_usd)
  const unitCostKhr = clearStockUnitCost(product?.cost_price_khr, product?.purchase_price_khr)
  return (product?.branch_stock || [])
    .map((entry): ClearStockAdjustment | null => {
      const branchId = Number(entry?.branch_id || 0)
      const quantity = toFiniteNumber(entry?.quantity, 0)
      if (!Number.isFinite(branchId) || branchId <= 0 || quantity <= 0) return null
      return {
        branchId,
        quantity,
        unitCostUsd,
        unitCostKhr,
      }
    })
    .filter((entry): entry is ClearStockAdjustment => entry !== null)
}

export function buildProductStockAdjustmentPayload(product: ProductRecord = {}, options: ProductStockAdjustmentOptions = {}) {
  const productId = Number(options.productId ?? product?.id ?? 0)
  const branchId = Number(options.branchId ?? 0)
  return {
    productId,
    productName: options.productName ?? product?.name ?? '',
    type: options.type || 'add',
    quantity: toFiniteNumber(options.quantity, 0),
    branchId: Number.isFinite(branchId) && branchId > 0 ? branchId : null,
    // N14-D: NOT `?? (product.purchase_price_usd || product.cost_price_usd || 0)`.
    // That answered "what did this cost?" with the product's stored price, or
    // with zero -- a receipt cost that looks entered and is guessed, and a zero
    // that reads as "free goods" nobody declared. What the caller supplies is
    // what goes on the wire; a stock-in that supplies nothing is refused by the
    // gate, on both sides.
    unitCostUsd: options.unitCostUsd,
    unitCostKhr: options.unitCostKhr,
    reason: options.reason || '',
    userId: options.user?.id,
    userName: options.user?.name,
    supplierId: options.supplierId,
    supplierName: options.supplierName,
    attribution: options.attribution,
  }
}

/**
 * What moving one product to a branch takes. Stock somewhere: a transfer (Branches: transfer). No stock anywhere: initialise the
 * target branch with a zero-quantity add, which needs Adjust / receive stock -- pass `canInitialize: false` for a role without it and
 * the row is planned as a skip, so the caller can leave it out and say so. Omitted means true (the plan every existing caller got).
 */
export function buildProductBranchMovePlan(product: ProductRecord = {}, targetBranchId: unknown = 0, options: { canInitialize?: boolean } = {}): ProductBranchMovePlan | null {
  const toBranchId = Number(targetBranchId || 0)
  if (!Number.isFinite(toBranchId) || toBranchId <= 0) return null

  const currentBranch = (product?.branch_stock || [])
    .map((entry) => ({
      branchId: Number(entry?.branch_id || 0),
      quantity: toFiniteNumber(entry?.quantity, 0),
    }))
    .find((entry) => Number.isFinite(entry.branchId) && entry.branchId > 0 && entry.quantity > 0)

  if (!currentBranch) {
    if (options.canInitialize === false) return { action: 'skip', reason: 'adjust_required', branchId: toBranchId }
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

export function buildProductTransferStockPayload(product: ProductRecord = {}, movePlan: Partial<ProductBranchTransferPlan> = {}, options: ProductTransferStockOptions = {}) {
  return {
    fromBranchId: toFiniteNumber(movePlan?.fromBranchId, 0),
    toBranchId: toFiniteNumber(movePlan?.toBranchId, 0),
    productId: Number(options.productId ?? product?.id ?? 0),
    productName: options.productName ?? product?.name ?? '',
    quantity: toFiniteNumber(movePlan?.quantity, 0),
    note: options.reason || '',
    userId: options.user?.id,
    userName: options.user?.name,
  }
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
