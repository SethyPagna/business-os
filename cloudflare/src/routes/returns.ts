import { phoneSearchAccessOf } from '../lib/phoneAccess'
import { customerNameLookupSql, hasDigit, RESTRICTED_HAYSTACK, restrictedHaystackParts, restrictedSearchScope, restrictedWordHaystacks, type PhoneSearchAccess } from '../lib/phoneSearchGuard'
import { loyaltyAccrualSql } from '../lib/loyaltyEligibility'
import { productStockGuardAnswer, productStockGuardError } from '../lib/productStockGuard'
import { executeGoodsMove, strandedDateRefusal, type ProductNotes } from '../lib/removedProducts'
import { Hono, type Context } from 'hono'
import { getPlanLimits } from '../lib/planTier'
import type { RequestMetrics } from '../lib/requestMetrics'
import { ReturnCreateBudgetError, assertReturnCreateQueryBudget } from '../lib/returnCreateAction'
import { acquisitionCostResponses, canViewAcquisitionCosts, canEditAcquisitionCosts, hasAcquisitionCostInput } from '../lib/acquisitionCostAccess'
import { fillOmittedReturnCosts } from '../lib/returnCostAccess'
import { getDb } from '../lib/db'
import { ordinaryBusinessMaintenanceGuard, runOrdinaryBusinessWrite } from '../lib/businessMaintenanceGuard'
import { executeStockTransaction, PRICE_NEEDS_OK, stockTransactionStatementCount, stockTransactionRefusal, stoppedForPrice } from '../lib/stockTransaction'
import { selectInChunks } from '../lib/sqlBinding'
import { localDateAtOrAfter, localDateAtOrBefore, localDateExpr } from '../lib/businessDateWindow'
import { requireAuth, type SessionUser } from '../lib/auth'
import { audit, changedFields } from '../lib/audit'
import { sendReturnStatusTelegramEvents, sendReturnTelegramEvent, formatSaleTelegramLines } from '../lib/telegram'
import { getPermissionTier, getActionTier, isAdminControlUser } from '../lib/permissions'
import { assertUpdatedAtMatch, getExpectedUpdatedAt, writeConflictResponse, WriteConflictError } from '../lib/conflictControl'
import { broadcast } from '../durable-objects/broadcastHub'
import { bumpVersion, bumpVersions } from '../lib/cache'
import { RETURN_WRITE_CACHE_NAMESPACES } from '../lib/returnCacheVersions'
import { buildLikeAliasClause, tokenizeSearchTermGroups, normalizeSearchText } from '../lib/searchMatch'
import { planReceiveBatchStock, planRemoveStockFromBatch, readFifoLotAvailabilityForCart, allocateAcrossLots, decrementBatchStockStrictStatement } from '../lib/productBatches'
import {
  normalizeStockAction, resolveRefundUnitPrice, matchRefundSaleLine, recordedSoldLinesForReplacement, RefundSaleLineError, type RefundSaleLine, damagedReturnParts, planReturnedDates, ReturnLotRequiredError,
  reverseDamagedLots, planReplacementStock, listOpenDamagedLots,
  ConsumedDamagedStockError, DAMAGE_IN_MOVEMENT, DAMAGE_REVERSAL_MOVEMENT,
  REPLACEMENT_OUT_MOVEMENT, backToReceivedDateStatements, productsGivenBack, resolveDamagedReturnChoice, planDamagedReturnLine, raisesReturnWithoutSale, wentBackToDamagedStock,
} from '../lib/returnsStock'
import { planSupplierReturnLines } from '../lib/supplierReturnDates'
import { uniqueBusinessDateTimeNumber } from '../lib/receiptNumber'
import { computeSaleTotals } from '../lib/saleTotals'
import { announceReturnBulkAction, applyReturnBulkActionOutcome, bumpReturnBulkAction, readReplacementOutstanding, ReturnBulkError } from '../lib/returnBulkAction'
import { announceLegacyReturnConversion, applyLegacyReturnConversion, bumpLegacyReturnConversion, canConvertLegacyReturns, planLegacyReturnConversion, ReturnLegacyConvertError } from '../lib/returnLegacyConvert'
import { bulkAssertion, saleRevisionGuard } from '../lib/saleBulkStatus'
import { assertSaleRecordBatchBounds, buildSaleRecordEventsInsert, SaleRecordEventError, sha256Hex } from '../lib/saleRecordEvents'
import { loadReturnRecords } from '../lib/returnRecords'
import { returnExportWindow } from '../lib/returnExportWindow'
import { unexpectedFailureBody } from '../lib/failureText'
import { knownCostUsd } from '../lib/discountLimit'
import { judgeReplacementPrices, RETURN_EDIT_REPLACEMENT_FLOOR_REFUSAL, RETURN_REPLACEMENT_PRICE_REFUSAL } from '../lib/returnReplacementPrice'
import {
  readSupplierReturnReceipt, supplierReturnReceiptStatement, supplierReturnRequest, SUPPLIER_RETURN_ID_MAX_BYTES, utf8ByteLength,
} from '../lib/supplierReturnReceipt'
import {
  planReturnMoney, readSalesReturnMoney, refundCashOut, refundCashUsd, RETURN_REOPENS_PAID_SALE_DEBT, RETURN_REOPENS_PAID_SALE_DEBT_ERROR,
  ReturnMoneyError, saleReturnMoney, saleReturnMoneySql, saleReturnTagWrite,
} from '../lib/returnRefundSplit'
import { type CheckedRefund, REFUND_COLUMNS, refundColumnList, refundHeldSql, RefundPartsError, refundValueList, requestedRefund, storedRefund } from '../lib/refundParts'
import type { SaleReturnState } from '../lib/saleStatusResolution'
import { refundDrawerKhrSql, refundDrawerUsdSql } from '../lib/shiftReconciliation'
import { returnSaleCancelledSql } from '../lib/salesAnalytics'
// A replacement line is an ordinary sale line, so the warehouse may not
// carry one -- the same rule, and the same message, POST /sales enforces.
import { WAREHOUSE_NOT_SELLABLE_ERROR } from '../lib/branchRoleGuards'
import { branchCanSell } from '../lib/branchRoles'
import {
  BRANCH_EFFECT_COLUMNS_SQL, BranchEffectResolver, BranchRetiredNoSuccessorError, branchEffectGuardPredicate, branchEffectGuards, branchEffectRefusal, branchHasNoActiveTarget, branchRedirectTarget,
  effectGuardStatement, foldedLotSurvivors, readBranchDirectory, resolveBranchEffect, type BranchEffect, type BranchEffectRow,
} from '../lib/branchEffect'
import type { Env } from '../index'
import { actorId, actorSnapshot } from '../lib/actorSnapshot'
import { buildSaleCreationSnapshot } from '../lib/saleCreationSnapshot'
// N21: sales.customer_address holds the DISPLAY address; the replacement sale
// below copies the SOURCE sale's snapshot, which for a row written before that
// fix is still the Contact Options JSON.
import { contactDisplayAddress } from '../lib/contactOptions'
import { isAnonymousCustomer } from '../lib/anonymousCustomer'
import {
  assertReturnCreateCapacity, assertReturnCreatePlanBounds, canonicalReturnCreateIntent,
  projectedReturnStateForReturnCreate, projectedReturnStateForReturnCreateV1, replacementSaleIdSql, returnCreateGuardStatement,
  customerReturnSnapshotGuardStatements, returnCreateIdSql, returnCreateOwnMovementCountSql, returnCreatePreconditionSql, returnQuantityExceeds, returnQuantityRemaining, RETURN_CREATE_REQUEST_BYTES, type ReturnCreateResponse,
} from '../lib/returnCreateAction'
// RET-B F4: units an imported sale's row says already came back
// (sale_items.returned_quantity) count as returned in every capacity read.
import {
  DAMAGED_STOCK_NO_ROOM, datesStillOut, importedReturnedQuantity, importedReturnedQuantitySql, importedReturnLines, soldDamagedLotRefusal,
  soldDamagedLotStatements, soldDateColumnsSql, type SoldDateRow,
} from '../lib/saleTransitions'
import type { CustomerReturnQuoteV1 } from '../lib/customerReturnEntitlement'
import { SaleMoneyContractError } from '../lib/saleMoneyPrecision'
import { createExchangeReturnV1 } from '../lib/returnExchangeCreate'
import { branchCashShiftColumnsSql, cashShiftRefusal, noShiftOpen, pickCashShiftProbe, replacementCashTaken } from '../lib/shiftCurrentProbe'
import { recordStockCrossings } from '../lib/stockCrossingAlert'
import { refundPaymentsKey, RETURN_EXCHANGE_MAX_LINES, ReturnExchangeError, type ExchangeLineIntent } from '../lib/returnExchangeIntent'
import { priceAndQuoteExchange } from '../lib/returnExchangeQuote'
import type { ExchangeCatalogProduct } from '../lib/returnExchangeContext'
import {
  customerReturnAuthorityPredicate, customerReturnQuotePlanFromDb, publicCustomerReturnQuote, type CustomerReturnRequestedLine,
} from '../lib/customerReturnQuotePlan'
import { TAGGED_DISPOSAL_MOVEMENT_TYPE } from '../lib/stockCondition'

const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()
app.use('*', requireAuth)
app.use('*', acquisitionCostResponses)
// Gates every returns endpoint (reads and writes alike) behind its own
// 'returns' permission, matching the frontend's own
// PAGE_PERMISSIONS.returns = 'returns' gate (see AppContext.tsx/
// navigationConfig.ts) and the same router-level pattern already used by
// inventory.ts/contacts.ts. This was previously shared with the 'sales'
// permission (same key gated both pages) -- split into its own key so
// Sales (Full/None only) and Returns (which will get a Review Required
// tier once that system is built) can be granted independently. Anyone
// who already had 'sales' before this split loses implicit Returns access
// and needs 'returns' granted explicitly; this is intentional now that the
// two are meant to diverge, not a regression.
//
// Part 154 fix: same class of bug found and fixed on inventory.ts in Part
// 153 -- this used the strict `hasPermission()` (=== true only), which
// 403'd a Review Required-tier user out of every returns route, including
// plain reads. Contradicts the spec's own "Review Required can add/view/
// search directly" for Returns. Switched to `getPermissionTier(...) !==
// 'none'`, same pattern as inventory.ts/products.ts.
app.use('*', async (c, next) => {
  const user = c.get('user')
  if (getPermissionTier(user, 'returns') === 'none') return c.json({ error: 'You do not have permission to perform this action' }, 403)
  // Read revocation is independent of create/edit authority. HEAD executes
  // the GET handler in Hono and must have the same read gate.
  if ((c.req.method === 'GET' || c.req.method === 'HEAD') && getActionTier(user, 'returns', 'view') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  return next()
})

// The tender a replacement sale defaults to when the client names none. A
// replacement is an ORDINARY sale -- the customer pays for it the ordinary
// way -- so its payment method is one of the shop's real methods, not a
// bespoke "Return Exchange" label standing in for money that never moved.
// (Rows written before this carry that old label and an amount_paid of only
// the price difference; lib/salesAnalytics.ts's collectedExpr keeps reading
// them correctly.)
const DEFAULT_REPLACEMENT_PAYMENT_METHOD = 'Cash'

class ReplacementCustomerStateConflictError extends Error {
  readonly code = 'customer_state_conflict'

  constructor() {
    super('The selected customer changed before the replacement sale was saved. Review the customer and try again.')
    this.name = 'ReplacementCustomerStateConflictError'
  }
}

const CUSTOMER_SCOPE = 'customer'
const SUPPLIER_SCOPE = 'supplier'
const RETURN_REASON_PRESETS_KEY = 'return_reason_presets'
// The quote plan moved to lib/customerReturnQuotePlan.ts so the one-step exchange can read it too; this module stays the public door.
export { customerReturnQuotePlanFromDb, publicCustomerReturnQuote }
export async function customerReturnQuoteFromDb(
  db: ReturnType<typeof getDb>, saleId: number, requested: CustomerReturnRequestedLine[], excludeReturnId: number | null = null,
): Promise<CustomerReturnQuoteV1> {
  return (await customerReturnQuotePlanFromDb(db, saleId, requested, excludeReturnId)).quote
}


type ReturnReasonPresets = {
  customer: string[]
  supplier: string[]
}

function normalizeReferenceName(value: unknown): string {
  return String(value ?? '').trim().toLocaleLowerCase().replace(/\s+/g, ' ')
}

function normalizeReasonList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const output: string[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    const label = String(typeof entry === 'object' && entry !== null && 'label' in entry
      ? (entry as { label?: unknown }).label
      : entry ?? '').trim().replace(/\s+/g, ' ').slice(0, 160)
    const key = normalizeReferenceName(label)
    if (!key || seen.has(key)) continue
    seen.add(key)
    output.push(label)
  }
  return output
}

function normalizeReturnReasonPresets(value: unknown): ReturnReasonPresets {
  let parsed = value
  if (typeof value === 'string') {
    try { parsed = JSON.parse(value) } catch { parsed = null }
  }
  if (Array.isArray(parsed)) {
    // Compatibility with the brief early shape where one customer list was
    // stored directly. The first explicit save rewrites it to the shared,
    // two-scope object without duplicating entries.
    return { customer: normalizeReasonList(parsed), supplier: [] }
  }
  const record = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
  return {
    customer: normalizeReasonList(record.customer),
    supplier: normalizeReasonList(record.supplier),
  }
}

async function loadReturnReasonPresets(env: Env): Promise<{ configured: boolean; presets: ReturnReasonPresets }> {
  const row = await getDb(env).prepare('SELECT value FROM settings WHERE key = @key').get<{ value: string }>({ key: RETURN_REASON_PRESETS_KEY })
  return { configured: !!row, presets: normalizeReturnReasonPresets(row?.value) }
}

// ---------------------------------------------------------------------------
// What's simplified vs. the original backend/src/routes/returns.ts (1152
// lines) -- read this before relying on edge cases:
//
// 1. Batch/lot-aware restock (closed -- was open, see history below). A
//    customer return whose item has a resolvable sale_item_id now restocks
//    into the *exact* batch that sale_item was originally sold from
//    (fetchSaleItemBatchInfo below joins sale_items.batch_id), via
//    lib/productBatches.ts's receiveBatchStock -- same helper
//    routes/inventory.ts's own /adjust uses for a manual add. The resolved
//    batch_id is stored on the return_items row itself (migration 0026) so
//    a later PATCH /:id edit can reverse the *same* batch instead of
//    guessing. Multi-lot sale allocations are restored and recorded per lot.
//    When provenance is unavailable, a distinct return-event lot records
//    the return business date. Create and edit keep all stock, allocations,
//    movements and the durable mutation receipt in one atomic batch.
// 2. No returnsListCache (the original's 5s in-memory Map cache for GET
//    /returns). A Worker isolate isn't guaranteed to live long enough for
//    that cache to pay for itself, and D1 reads are already fast; dropped
//    rather than porting a cache whose main job was easing load on a
//    long-running Node/better-sqlite3 process.
// 3. No recordActionHistory (undo/redo) calls -- that infrastructure has
//    still not been ported to any route in this Worker (grep cloudflare/src
//    confirms), so none is added here either, to avoid a route silently
//    depending on infrastructure that doesn't exist. broadcast() (WebSocket
//    push), however, *has* since been added to most other domains
//    (branches.ts, inventory.ts, products.ts, contacts.ts, promotions.ts,
//    settings.ts, users.ts, devices.ts, files.ts, importJobs.ts,
//    lookups.ts, portal.ts) -- this route was missed when that landed, so
//    a Dashboard/Products/Inventory/Sales page open on a different device
//    from the one processing a return wouldn't see it live. Added below on
//    the same channels those other domains already use for stock/product
//    changes ('inventory', 'products') plus a 'returns'/'sales' channel so
//    the Returns and Sales/Dashboard pages themselves refresh too.
// 4. Idempotency (client_request_id dedupe) is kept, since the returns
//    table already has the column and the original backend's
//    idempotency.ts is a two-line normalizer -- reproduced inline below
//    rather than pulled in as its own lib for two call sites.
// ---------------------------------------------------------------------------

function normalizeClientRequestId(value: unknown): string | null {
  const normalized = String(value ?? '').trim()
  if (!normalized) return null
  return normalized.length > 120 ? normalized.slice(0, 120) : normalized
}

type PresentIntent = { present: false } | { present: true; value: string | number | boolean | null }

function returnEditIntentField(source: Record<string, unknown>, key: string): PresentIntent {
  if (!Object.prototype.hasOwnProperty.call(source, key)) return { present: false }
  const raw = source[key]
  if (raw == null) return { present: true, value: null }
  if (typeof raw === 'string' || typeof raw === 'boolean') return { present: true, value: raw }
  const numeric = Number(raw)
  return { present: true, value: Number.isFinite(numeric) ? numeric : String(raw) }
}

function canonicalReturnEditIntent(returnId: number, expectedUpdatedAt: string, body: Record<string, unknown>): Record<string, unknown> {
  const itemKeys = [
    'sale_item_id', 'product_id', 'product_name', 'quantity',
    'applied_price_usd', 'applied_price_khr', 'cost_price_usd', 'cost_price_khr',
    'unit_cost_usd', 'unit_cost_khr', 'return_to_stock', 'stock_action', 'branch_id', 'batch_id',
    // P4-3: a resubmit with the same client_request_id but a genuinely
    // different tag/disposition choice must NOT replay the earlier cached
    // response -- see resolveDamagedReturnChoice.
    'condition_tag', 'damaged_disposition',
  ] as const
  const itemsPresent = Object.prototype.hasOwnProperty.call(body, 'items')
  const rawItems = body.items
  if (itemsPresent && !Array.isArray(rawItems)) throw new Error('items must be an array')
  const items = Array.isArray(rawItems) ? rawItems.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Return item ${index + 1} must be an object`)
    const item = raw as Record<string, unknown>
    return Object.fromEntries(itemKeys.map((key) => [key, returnEditIntentField(item, key)]))
  }) : []
  return {
    return_id: returnId,
    expected_updated_at: expectedUpdatedAt,
    items: { present: itemsPresent, value: items },
    reason: returnEditIntentField(body, 'reason'),
    return_type: returnEditIntentField(body, 'return_type'),
    notes: returnEditIntentField(body, 'notes'),
    total_refund_usd: returnEditIntentField(body, 'total_refund_usd'),
    total_refund_khr: returnEditIntentField(body, 'total_refund_khr'),
    branch_id: returnEditIntentField(body, 'branch_id'),
    ...refundPaymentsKey(body),
  }
}

// The edit's projection is the create's over the whole proposed set (it was a
// line-for-line copy with the same binary-float sums); one exact rule.
function projectedReturnStateForReturnEdit(
  saleItems: Array<{ id: number; product_id: number | null; quantity: number }>,
  returnLines: Array<{ sale_item_id?: number | null; product_id?: number | null; quantity: number }>,
): SaleReturnState | null {
  return projectedReturnStateForReturnCreate(saleItems, returnLines, [])
}

function normalizeScope(value: unknown, fallback: string = CUSTOMER_SCOPE): string {
  const scope = String(value || '').trim().toLowerCase()
  if (scope === 'all') return 'all'
  if (scope === SUPPLIER_SCOPE) return SUPPLIER_SCOPE
  if (scope === CUSTOMER_SCOPE) return CUSTOMER_SCOPE
  return fallback
}

function toNumber(value: unknown, fallback = 0): number {
  const num = Number(value)
  return Number.isFinite(num) ? num : fallback
}

// A cost somebody recorded, or null when nobody did. Zero is a real cost.
function recordedCost(value: unknown): number | null {
  if (value == null || value === '') return null
  const num = Number(value)
  return Number.isFinite(num) && num >= 0 ? num : null
}

// The first of several alternative cost fields that holds a value, as a recorded cost.
function firstRecordedCost(...values: unknown[]): number | null {
  for (const value of values) if (value !== undefined) return recordedCost(value)
  return null
}

// Owner rule (24 Sep 2026): older sales keep their own exchange rate; only a
// NEW record takes today's Settings rate. 4100 is the sales/returns column
// default in migrations/0001_init.sql (`exchange_rate REAL DEFAULT 4100`) and
// the fallback every other Worker rate reader already uses.
const SCHEMA_DEFAULT_EXCHANGE_RATE = 4100

function positiveRate(value: unknown): number | null {
  if (value == null || value === '') return null
  const rate = Number(value)
  return Number.isFinite(rate) && rate > 0 ? rate : null
}

async function liveExchangeRate(db: ReturnType<typeof getDb>): Promise<number> {
  const row = await db.prepare(`SELECT value FROM settings WHERE key='exchange_rate'`).get<{ value: string }>()
  return positiveRate(row?.value) ?? SCHEMA_DEFAULT_EXCHANGE_RATE
}

type ReturnRow = Record<string, unknown> & {
  id: number
  sale_id: number | null
  return_number: string | null
  return_scope: string | null
  branch_id: number | null
  branch_name: string | null
  reason: string | null
  status?: string | null
  updated_at: string | null
  replacement_sale_id?: number | null
  replacement_receipt_number?: string | null
  replacement_total_usd?: number | null
}

type ReturnItemInput = {
  sale_item_id?: number
  product_id?: number
  product_name?: string
  quantity: number
  applied_price_usd?: number
  applied_price_khr?: number
  cost_price_usd?: number | null
  cost_price_khr?: number | null
  unit_cost_usd?: number
  unit_cost_khr?: number
  return_to_stock?: boolean
  // 11.13: 'none' | 'restock' | 'damaged'; absent falls back to the
  // return_to_stock boolean's historical meaning (see normalizeStockAction).
  stock_action?: string
  // P4-3: only meaningful when stock_action is 'damaged'. Both absent means
  // the untouched legacy behavior (tag 'damaged', kept as a held row) --
  // see resolveDamagedReturnChoice.
  condition_tag?: string
  damaged_disposition?: string
  branch_id?: number
  // The lot the operator picked for this line's restock. Only sent when the
  // original sale line cannot say which lot the units came from (see
  // planReturnLot): a lot-tracked product with no answer either way is
  // refused rather than restocked onto unspecified stock.
  batch_id?: number
}

// Looks up which batch/lot (if any) each of the given sale_item_ids was
// originally sold from -- customer returns reference a sale_item, never a
// batch directly (see the file-level note), so restoring the *specific*
// lot's quantity on a return requires this join back to sale_items every
// time, the same as a fresh create and a PATCH /:id re-apply both need it
// independently. Products import's cost_price backfill (lib/importEngine.
// ts's classifySales) uses the same "batch-fetch once, Map lookup per row"
// shape for the same reason: avoids one query per line item.
// It reads the line's PRICE in the same pass: the refund a return pays is
// whatever the original sale charged for those units, and the only place
// that number lives is this row. Reading it here (rather than trusting the
// posted applied_price_*) is what makes the refund unspoofable by a stale or
// edited client payload, and immune to the product's price having moved
// since the sale.
type SaleLineInfo = {
  batch_id: number | null
  batch_label: string | null
  batch_expiry_date: string | null
  applied_price_usd: number | null
  applied_price_khr: number | null
  /** The held lot the units were sold from, when the line was sold from damaged stock. */
  damaged_lot_id: number | null
}

async function fetchSaleItemBatchInfo(
  db: ReturnType<typeof getDb>,
  saleItemIds: number[],
): Promise<Map<number, SaleLineInfo>> {
  const map = new Map<number, SaleLineInfo>()
  const ids = [...new Set(saleItemIds)].filter((id) => Number.isFinite(id) && id > 0)
  if (!ids.length) return map
  // Chunked for D1's 100-bound-parameter ceiling (see lib/sqlBinding.ts).
  const rows = await selectInChunks(ids, 0, (chunk) => db
    .prepare(`SELECT id, batch_id, batch_label, batch_expiry_date, applied_price_usd, applied_price_khr, damaged_lot_id FROM sale_items WHERE id IN (${chunk.map(() => '?').join(',')})`)
    .all<{ id: number } & SaleLineInfo>(chunk))
  for (const row of rows) {
    map.set(row.id, {
      batch_id: row.batch_id ?? null,
      batch_label: row.batch_label ?? null,
      batch_expiry_date: row.batch_expiry_date ?? null,
      applied_price_usd: row.applied_price_usd ?? null,
      applied_price_khr: row.applied_price_khr ?? null,
      damaged_lot_id: row.damaged_lot_id ?? null,
    })
  }
  return map
}

// Z0: the lot(s) each sale line actually drew from, in draw order, with the
// units each still has OUT after every standing return. A multi-lot line's
// sale_items.batch_id is NULL (no single lot), so a return of it must split
// the restock across these -- reverse order (last-drawn first), matching the
// cancel path in saleTransitions.ts. Empty for old sales / legacy-stock lines.
// An edit leaves out its own return, whose units it takes back first.
async function fetchSaleItemAllocations(
  db: ReturnType<typeof getDb>,
  saleItemIds: number[],
  editedReturnId: number | null = null,
): Promise<Map<number, Array<{ batch_id: number; outstanding: number }>>> {
  const ids = [...new Set(saleItemIds)].filter((id) => Number.isFinite(id) && id > 0)
  if (!ids.length) return new Map()
  const except = editedReturnId == null ? '' : ' AND ri.return_id<>?'
  const edited = editedReturnId == null ? [] : [editedReturnId, editedReturnId]
  return datesStillOut(await selectInChunks(ids, edited.length, (chunk) => db
    .prepare(`SELECT ${soldDateColumnsSql('a', except)} FROM sale_item_batch_allocations a WHERE a.sale_item_id IN (${chunk.map(() => '?').join(',')}) ORDER BY a.id ASC`)
    .all<SoldDateRow>([...edited, ...chunk])))
}

function damagedLotsToRefill(items: ReadonlyArray<{ sale_item_id?: number | null; stock_action?: unknown; return_to_stock?: unknown }>, sold: ReadonlyMap<number, SaleLineInfo>): Array<number | null> {
  return items.map((item) => normalizeStockAction(item) === 'restock' ? sold.get(Number(item.sale_item_id))?.damaged_lot_id ?? null : null)
}

// A line sold from damaged stock that also names a received date was raised from the shelf by an older version: which of
// its units came back cannot be told, so Restock is refused and the person chooses Damaged.
function namesShelfStockToo(items: ReadonlyArray<{ sale_item_id?: number | null }>, damagedLots: ReadonlyArray<number | null>, allocations: ReadonlyMap<number, unknown[]>): boolean {
  return items.some((item, index) => damagedLots[index] != null && allocations.has(Number(item.sale_item_id)))
}

// The lot(s) a sellable restock actually put stock into, per return_item.
// return_items.batch_id holds only ONE lot, but a return of a multi-lot sale
// line restocks several -- recording the real split here (into the
// return_item_batch_allocations table that has existed unused since the
// original schema, mirroring sale_item_batch_allocations on the sale side) is
// what lets a later PATCH /:id reverse each EXACT lot instead of pulling the
// whole quantity out of one and drifting per-lot stock.
type ReturnBatchSplit = { batchId: number; branchId: number | null; quantity: number; saleItemId: number | null }

async function fetchReturnItemBatchAllocations(
  db: ReturnType<typeof getDb>,
  returnItemIds: number[],
): Promise<Map<number, Array<{ batch_id: number; branch_id: number | null; quantity: number }>>> {
  const map = new Map<number, Array<{ batch_id: number; branch_id: number | null; quantity: number }>>()
  const ids = [...new Set(returnItemIds)].filter((id) => Number.isFinite(id) && id > 0)
  if (!ids.length) return map
  const rows = await selectInChunks(ids, 0, (chunk) => db
    .prepare(`SELECT return_item_id, batch_id, branch_id, quantity FROM return_item_batch_allocations WHERE return_item_id IN (${chunk.map(() => '?').join(',')}) ORDER BY id ASC`)
    .all<{ return_item_id: number; batch_id: number; branch_id: number | null; quantity: number }>(chunk))
  for (const row of rows) {
    const list = map.get(Number(row.return_item_id)) || []
    list.push({ batch_id: Number(row.batch_id), branch_id: row.branch_id ?? null, quantity: Number(row.quantity) || 0 })
    map.set(Number(row.return_item_id), list)
  }
  return map
}

// The SALE decides a return's money version -- never the request body. A
// pre-v1 client (an offline queue, or a cached PWA shell that never reloaded)
// posts a legacy return body with no money_precision_version. The legacy
// branch prices such a body at gross line price x quantity: no sale-level
// discount, no cumulative payout cap. Against a v1 sale that is wrong twice
// over -- one whole-line return can be paid more than the sale's entire
// payable, and the v0 row it writes then poisons the sale, because every later
// v1 quote reads that legacy header and fails money_precision_invalid_legacy_shape
// forever. Both create and edit therefore read the SALE's recorded version and
// refuse with the same code POST /api/sales uses for a legacy body, so one
// vocabulary covers "this client is too old to price this correctly".
const MONEY_PRECISION_REVIEW_NEEDED = {
  error: 'Keep this return and review it with the current app before recording it.',
  code: 'money_precision_review_needed',
} as const

const RETURN_SALE_REQUIRED = { error: 'Choose the sale this return belongs to.', code: 'return_sale_required' } as const
const RETURN_WITHOUT_SALE_LOWER_ONLY = { error: 'This return has no sale, so it can only be lowered.', code: 'return_without_sale_lower_only' } as const

/** The sale's recorded money precision version, or null when there is no such
 * sale (a manual return with no sale_id has no version to inherit). */
/** The sale row this request already read: the status rides along on the precision read so assertReturnableItems does not read it again (one D1 statement saved on every return; the exchange return sits at the Free 50-statement budget). */
type SeenSaleStatus = { saleId: number; saleStatus: string | null }
async function saleMoneyPrecisionVersion(db: ReturnType<typeof getDb>, saleId: unknown, seen?: { sale?: SeenSaleStatus }): Promise<number | null> {
  const id = Number(saleId)
  if (!Number.isSafeInteger(id) || id <= 0) return null
  const row = await db.prepare('SELECT money_precision_version, sale_status FROM sales WHERE id=? LIMIT 1')
    .get<{ money_precision_version: number | null; sale_status: string | null }>([id])
  if (seen && row) seen.sale = { saleId: id, saleStatus: row.sale_status }
  return row ? Number(row.money_precision_version) || 0 : null
}

// Validate requested return quantities against what's actually returnable
// (sold minus already-returned), mirroring assertReturnableItems in the
// original. `excludeReturnId` lets an update re-validate without double
// counting the return being edited against itself.
async function assertReturnableItems(
  db: ReturnType<typeof getDb>,
  saleId: number | null,
  items: ReturnItemInput[],
  excludeReturnId: number | null = null,
  seenSale?: SeenSaleStatus,
): Promise<void> {
  for (const item of items) {
    const qty = Number(item.quantity)
    if (!qty || qty <= 0) throw new Error('Return quantity must be greater than zero')
  }
  if (!saleId) return

  const sale = seenSale && seenSale.saleId === Number(saleId)
    ? { id: seenSale.saleId, sale_status: seenSale.saleStatus }
    : await db.prepare('SELECT id, sale_status FROM sales WHERE id = ?').get<{ id: number; sale_status: string | null }>([saleId])
  if (!sale) throw new Error('Original sale not found')
  // A cancelled sale's stock was already ADDED BACK by the cancellation
  // itself (routes/sales.ts PATCH /:id/status) -- recording a return on
  // top would restock the same units twice. Un-cancel first if the sale
  // is live again and genuinely has a return.
  if ((sale.sale_status || 'completed') === 'cancelled') {
    throw new Error('This sale is cancelled -- its stock was already added back when it was cancelled, so a return cannot be recorded against it.')
  }

  for (const item of items) {
    const qty = Number(item.quantity) || 0

    if (item.sale_item_id) {
      const saleItem = await db.prepare('SELECT id, quantity, product_name, returned_quantity FROM sale_items WHERE id = ? AND sale_id = ?').get<{ id: number; quantity: number; product_name: string | null; returned_quantity: number | null }>([item.sale_item_id, saleId])
      if (!saleItem) throw new Error('Sale item not found for this return')

      const returnedRows = excludeReturnId
        ? await db.prepare(`
            SELECT ri.quantity AS qty
            FROM return_items ri
            JOIN returns r ON r.id = ri.return_id
            WHERE r.sale_id = ? AND ri.sale_item_id = ?
              AND COALESCE(r.status, 'completed') != 'cancelled'
              AND COALESCE(r.return_scope, 'customer') = 'customer'
              AND r.id != ?
          `).all<{ qty: number }>([saleId, item.sale_item_id, excludeReturnId])
        : await db.prepare(`
            SELECT ri.quantity AS qty
            FROM return_items ri
            JOIN returns r ON r.id = ri.return_id
            WHERE r.sale_id = ? AND ri.sale_item_id = ?
              AND COALESCE(r.status, 'completed') != 'cancelled'
              AND COALESCE(r.return_scope, 'customer') = 'customer'
          `).all<{ qty: number }>([saleId, item.sale_item_id])
      // The import already restocked the line's returned_quantity; counting it
      // here is what stops a second restock of the same units. Summed as exact
      // decimals (0.2 + 0.1 is exactly 0.3 here, not 0.30000000000000004).
      const remaining = returnQuantityRemaining(saleItem.quantity || 0,
        [...returnedRows.map((row) => Number(row.qty) || 0), importedReturnedQuantity(saleItem)])
      if (returnQuantityExceeds(qty, remaining)) throw new Error(`Cannot return ${qty} of ${saleItem.product_name || 'this item'} — only ${remaining} remaining`)
      continue
    }

    if (item.product_id) {
      const soldRows = await db.prepare(`SELECT quantity AS qty, ${importedReturnedQuantitySql('sale_items')} AS imported
        FROM sale_items WHERE sale_id = ? AND product_id = ?`).all<{ qty: number; imported: number }>([saleId, item.product_id])
      const returnedRows = excludeReturnId
        ? await db.prepare(`
            SELECT ri.quantity AS qty
            FROM return_items ri
            JOIN returns r ON r.id = ri.return_id
            WHERE r.sale_id = ? AND ri.product_id = ?
              AND COALESCE(r.status, 'completed') != 'cancelled'
              AND COALESCE(r.return_scope, 'customer') = 'customer'
              AND r.id != ?
          `).all<{ qty: number }>([saleId, item.product_id, excludeReturnId])
        : await db.prepare(`
            SELECT ri.quantity AS qty
            FROM return_items ri
            JOIN returns r ON r.id = ri.return_id
            WHERE r.sale_id = ? AND ri.product_id = ?
              AND COALESCE(r.status, 'completed') != 'cancelled'
              AND COALESCE(r.return_scope, 'customer') = 'customer'
          `).all<{ qty: number }>([saleId, item.product_id])
      const remaining = returnQuantityRemaining(soldRows.map((row) => Number(row.qty) || 0),
        [...returnedRows.map((row) => Number(row.qty) || 0), ...soldRows.map((row) => Number(row.imported) || 0)])
      if (returnQuantityExceeds(qty, remaining)) throw new Error(`Cannot return ${qty} of this product — only ${remaining} remaining`)
    }
  }
}

// The Returns list shows one row per return, never its lines, so a damaged
// item was invisible there unless someone opened the return. This counts the
// return's damaged lines in the list read itself -- the list carries a flag,
// not a second round trip and not the whole item set. It matches
// lib/returnsStock.ts's normalizeStockAction: an explicit 'damaged' only.
const DAMAGED_ITEM_COUNT_SQL = `(
      SELECT COUNT(*) FROM return_items dri
      WHERE dri.return_id = r.id AND lower(COALESCE(dri.stock_action, '')) = 'damaged'
    ) AS damaged_item_count`

// The cancel of an exchange stopped half-way: a take-back of it stands (its mark 'rtb-<exchange return id>_', see POST / below and lib/returnBulkAction.ts
// withFoundTakeBacks) and the exchange is still completed. The cancel, pressed again, finds the take-back itself. Read for exchanges alone.
const CANCEL_UNFINISHED_SQL = `(CASE WHEN r.replacement_sale_id IS NULL OR COALESCE(r.status,'completed')<>'completed' THEN 0 ELSE EXISTS (
      SELECT 1 FROM returns tb WHERE tb.sale_id = r.replacement_sale_id AND COALESCE(tb.status,'completed')='completed'
        AND substr(tb.client_request_id,1,length('rtb-'||r.id||'_')) = 'rtb-'||r.id||'_') END) AS cancel_unfinished`

/** Shared list/statistics cohort. Exact bounds are continuous entry timestamps,
 * not a recurring clock window; full days retain the business-date predicate. */
export function returnRangePredicate(query: Record<string, string>, column: 'r.created_at' | 'created_at'): { sql: string; params: Record<string, unknown> } {
  const startDate = String(query.startDate || '').trim()
  const endDate = String(query.endDate || '').trim()
  const validDate = (value: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value
  if ((startDate && !validDate(startDate)) || (endDate && !validDate(endDate))) throw new RangeError('Return dates must use valid YYYY-MM-DD dates')
  if (startDate && endDate && startDate > endDate) throw new RangeError('Return end date must not precede the start date')
  if (query.startTime || query.endTime) throw new RangeError('Use createdFrom and createdTo together for an exact return time range')
  const from = String(query.createdFrom || '').trim()
  const to = String(query.createdTo || '').trim()
  if (!!from !== !!to) throw new RangeError('createdFrom and createdTo must be provided together')
  if (from && to) {
    const bound = (value: string): string => {
      const match = /^(\d{4}-\d{2}-\d{2})[T ](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?([zZ]|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.exec(value)
      if (!match || !validDate(match[1])) throw new RangeError('createdFrom and createdTo must be valid timestamps')
      const parsed = new Date(match[2] ? value.replace(' ', 'T') : `${value.replace(' ', 'T')}Z`)
      if (!Number.isFinite(parsed.getTime())) throw new RangeError('createdFrom and createdTo must be valid timestamps')
      return parsed.toISOString().slice(0, 19).replace('T', ' ')
    }
    const createdFrom = bound(from), createdTo = bound(to)
    if (createdFrom >= createdTo) throw new RangeError('createdTo must be after createdFrom')
    return { sql: `datetime(${column}) >= @createdFrom AND datetime(${column}) < @createdTo`, params: { createdFrom, createdTo } }
  }
  const clauses: string[] = []
  const params: Record<string, unknown> = {}
  if (startDate) { clauses.push(localDateAtOrAfter(column)); params.startDate = startDate }
  if (endDate) { clauses.push(localDateAtOrBefore(column)); params.endDate = endDate }
  return { sql: clauses.length ? clauses.join(' AND ') : '1=1', params }
}

// GET /api/returns
/**
 * The filters of the Returns list, shared by GET / and the complete statement export (GET /export) so both select the same rows. The caller supplies the
 * time predicate (the list's own range, or the export's exact one-year window).
 */
type ReturnsFilter = { scope: string; where: string[]; params: Record<string, unknown> }
function returnsFilter(query: Record<string, string>, range: { sql: string; params: Record<string, unknown> }, access: PhoneSearchAccess): ReturnsFilter {
  const scope = normalizeScope(query.scope, CUSTOMER_SCOPE)
  const search = String(query.search || query.q || '').trim().toLowerCase()
  const typeValues = String(query.type || query.returnType || '')
    .split(',')
    .map((v) => v.trim().toLowerCase())
    .filter((v) => v && v !== 'all')

  const where: string[] = [range.sql]
  const params: Record<string, unknown> = { ...range.params }
  if (query.saleId) { where.push('r.sale_id = @saleId'); params.saleId = query.saleId }
  if (scope !== 'all') { where.push(`COALESCE(r.return_scope, 'customer') = @scope`); params.scope = scope }
  if (typeValues.length === 1) {
    where.push(scope === SUPPLIER_SCOPE
      ? `lower(COALESCE(r.supplier_settlement, 'refund')) = @type`
      : `lower(COALESCE(r.return_type, 'manual')) = @type`)
    params.type = typeValues[0]
  } else if (typeValues.length > 1) {
    const typeExpr = scope === SUPPLIER_SCOPE
      ? `lower(COALESCE(r.supplier_settlement, 'refund'))`
      : `lower(COALESCE(r.return_type, 'manual'))`
    const keys = typeValues.map((value, index) => {
      const key = `type${index}`
      params[key] = value
      return `@${key}`
    })
    where.push(`${typeExpr} IN (${keys.join(', ')})`)
  }
  // Same comma-groups-of-words syntax as products/sales search
  // (tokenizeSearchTermGroups: comma splits GROUPS, space is ordinary
  // word-spacing within one) instead of the old flat "every space-split
  // word must match" version, plus two real coverage gaps closed: the
  // return's own numeric id (CAST to text -- SQLite's LIKE operator does
  // not reliably coerce an INTEGER-affinity column the way `=` does, so
  // this must be explicit rather than assumed to already work), and the
  // product the return is actually for (product_name was already on
  // return_items, but sku/barcode/brand live on products and were never
  // reachable from here at all -- joined in via return_items.product_id,
  // the same shape sales.ts's buildSalesSearchWhere uses for sale_items).
  // No searchMode UI toggle exists on the Returns page (see Products.tsx's
  // SearchModeToggle) so this defaults to 'AND', matching Products' own
  // default, but still reads an optional searchMode param for the same
  // forward-compatibility reason sales.ts's builder does.
  const searchGroups = tokenizeSearchTermGroups(search)
  if (searchGroups.length) {
    const searchMode = String(query.searchMode || query.search_mode || 'AND').toUpperCase() === 'OR' ? 'OR' : 'AND'
    // Same bounded SQL shape as Sales: one shallow concatenated haystack
    // per row context avoids repeating the full diacritic REPLACE chain
    // for every column/word, which exceeds D1's statement-size limit at
    // production scale. Catalog-side normalized fields retain folded
    // product-name and compact-brand matching without the query-time tree.
    // r.search_normalized (migration 0082) is the write-time diacritic-folded
    // form of the return's own text fields, PREPENDED to the unchanged raw
    // concatenation exactly as buildSalesSearchWhere does -- additive, so a
    // folded query matches folded storage while a row without a blob still
    // searches through the raw columns as before. See the migration comment.
    // A return keeps the customer name it was made with and is found by the present one too.
    const presentCustomerName = `COALESCE((SELECT pc.name FROM customers pc WHERE pc.id = r.customer_id), '')`
    const flatHaystack = `(
      COALESCE(r.search_normalized, '') || ' ' ||
      COALESCE(r.return_number, '') || ' ' || CAST(r.id AS TEXT) || ' ' ||
      COALESCE(r.receipt_number, '') || ' ' || COALESCE(r.cashier_name, '') || ' ' ||
      COALESCE(r.customer_name, '') || ' ' || COALESCE(r.supplier_name, '') || ' ' ||
      COALESCE(r.reason, '') || ' ' || COALESCE(r.notes, '') || ' ' ||
      COALESCE(r.return_type, '') || ' ' || COALESCE(r.supplier_settlement, '') || ' ' || ${presentCustomerName}
    )`
    const itemHaystack = `(
      COALESCE(rii.product_name, '') || ' ' || COALESCE(rip.sku, '') || ' ' ||
      COALESCE(rip.barcode, '') || ' ' || COALESCE(rip.brand, '') || ' ' ||
      COALESCE(rip.name_normalized, '') || ' ' || COALESCE(rip.brand_compact, '')
    )`
    // A return carries no phone column, but a customer, a supplier, a cashier or a note can be a phone number (saved by it), and the
    // projection masks that. Without the full-phone permission a digit word reads the customer as stored (a customer is found by part of
    // their number) and the other columns through the projection's own rule (restrictedColumnSql), never the folded copy
    // (lib/phoneSearchGuard.ts); the haystack is computed once per row (restrictedSearchScope) and the words read it as RESTRICTED_HAYSTACK.
    const guardDigitWords = !access.fullPhone
    const digitWordHaystack = `(${restrictedHaystackParts([
      'r.return_number', { sql: 'CAST(r.id AS TEXT)', key: 'id' }, 'r.receipt_number', 'r.cashier_name',
      'r.supplier_name', 'r.reason', 'r.notes', 'r.return_type', 'r.supplier_settlement',
    ]).concat(customerNameLookupSql('r.customer_name'), presentCustomerName).join(" || ' ' || ")})`
    let usesRestrictedHaystack = false
    let groupIndex = 0
    const groupClauses = searchGroups.map((words) => {
      let wordIndex = 0
      const wordClauses = words.map((word) => {
        const keyBase = `rsrch${groupIndex}_${wordIndex}`
        wordIndex += 1
        const restricted = guardDigitWords && hasDigit(word)
        if (restricted) usesRestrictedHaystack = true
        const flatClause = buildLikeAliasClause(word, restricted ? restrictedWordHaystacks(word, RESTRICTED_HAYSTACK) : [flatHaystack], params, `${keyBase}_f`, true)
        const itemClause = buildLikeAliasClause(word, [itemHaystack], params, `${keyBase}_i`, true)
        return `(${flatClause} OR EXISTS (
          SELECT 1 FROM return_items rii
          LEFT JOIN products rip ON rip.id = rii.product_id
          WHERE rii.return_id = r.id AND ${itemClause}
        ))`
      })
      groupIndex += 1
      return wordClauses.length > 1 ? `(${wordClauses.join(' AND ')})` : wordClauses[0]
    })
    const joiner = searchMode === 'OR' ? ' OR ' : ' AND '
    const joined = groupClauses.length > 1 ? groupClauses.map((c) => `(${c})`).join(joiner) : groupClauses[0]
    // The other conditions are added with AND, which would hold for the last group alone.
    const combined = groupClauses.length > 1 && searchMode === 'OR' ? `(${joined})` : joined
    where.push(usesRestrictedHaystack ? restrictedSearchScope(combined, digitWordHaystack) : combined)
  }

  return { scope, where, params }
}

app.get('/', async (c) => {
  const db = getDb(c.env)
  const query = c.req.query()
  const includeItems = Boolean(query.saleId) || ['1', 'true', 'yes'].includes(String(query.includeItems || '').trim().toLowerCase())
  const limit = Math.min(1000, Math.max(1, Number.parseInt(String(query.limit || '500'), 10) || 500))

  let range: ReturnType<typeof returnRangePredicate>
  try { range = returnRangePredicate(query, 'r.created_at') } catch (error) { return c.json({ error: (error as Error).message }, 400) }
  const filter = returnsFilter(query, range, phoneSearchAccessOf(c.get('user')))
  const where = filter.where
  const params: Record<string, unknown> = { limit, ...filter.params }

  // 6.0.992: the list row shows the old-format lock (a v0 return on a v1 sale) and offers managers and admins Convert; one primary-key join.
  const returns = await db.prepare(`
    SELECT r.*, EXISTS (SELECT 1 FROM customers ic WHERE ic.id=r.customer_id AND ic.is_anonymous=1) AS customer_is_anonymous, replacement_sale.receipt_number AS replacement_receipt_number,
      replacement_sale.total_usd AS replacement_total_usd,
      list_origin_sale.money_precision_version AS sale_money_precision_version, COALESCE(list_origin_sale.sale_status = 'cancelled', 0) AS sale_cancelled,
      ${DAMAGED_ITEM_COUNT_SQL}, ${CANCEL_UNFINISHED_SQL}
    FROM returns r
    LEFT JOIN sales replacement_sale ON replacement_sale.id = r.replacement_sale_id
    LEFT JOIN sales list_origin_sale ON list_origin_sale.id = r.sale_id
    WHERE ${where.join(' AND ')}
    ORDER BY r.created_at DESC LIMIT @limit
  `).all<ReturnRow>(params)

  if (!includeItems || returns.length === 0) return c.json(returns)

  const ids = returns.map((r) => r.id)
  const itemRows = await selectInChunks(ids, 0, (chunk) => db.prepare(`SELECT * FROM return_items WHERE return_id IN (${chunk.map(() => '?').join(',')}) ORDER BY return_id ASC, id ASC`).all<{ return_id: number; [key: string]: unknown }>(chunk))
  const itemsByReturn = new Map<number, unknown[]>()
  for (const row of itemRows) {
    if (!itemsByReturn.has(row.return_id)) itemsByReturn.set(row.return_id, [])
    itemsByReturn.get(row.return_id)!.push(row)
  }
  const replacementRows = await selectInChunks(ids, 0, (chunk) => db.prepare(`SELECT * FROM return_replacement_items WHERE return_id IN (${chunk.map(() => '?').join(',')}) ORDER BY return_id ASC, id ASC`).all<{ return_id: number; [key: string]: unknown }>(chunk))
  const replacementsByReturn = new Map<number, unknown[]>()
  for (const row of replacementRows) {
    if (!replacementsByReturn.has(row.return_id)) replacementsByReturn.set(row.return_id, [])
    replacementsByReturn.get(row.return_id)!.push(row)
  }
  return c.json(returns.map((r) => ({ ...r, items: itemsByReturn.get(r.id) || [], replacement_items: replacementsByReturn.get(r.id) || [] })))
})

// GET /api/returns/export -- the COMPLETE Returns statement for a bounded period, read in cursor pages (RETURNS-ENDPOINT / STATEMENT-EXPORTS, 26 Oct 2026).
// The list above is capped by the rows it loaded (500 by default, 1000 at most), so an export built from it silently stopped at the cap. This route walks the
// same filters (returnsFilter) in a total order -- the entry time, then the id, both descending -- with an opaque keyset cursor, so no row is skipped or repeated
// across pages and the order is the same on every run.
// Cost: every page is a keyset seek on the indexed created_at column (idx_returns_created_pg, or idx_returns_scope_created_pg when a scope is named) in index order, so a page
// reads about its own size, not the whole history. A request runs at most three D1 queries (maintenance flag, the snapshot aggregate, the page); the Free plan allows 50 (planTier.ts)
// per invocation, so the bound that matters is rows: RETURN_EXPORT_PAGE_MAX_FREE per request, RETURN_EXPORT_ROWS_MAX per statement, one calendar year (returnExportWindow).
// snapshotToken is a digest of what the pages are made of: the filter, the matched returns' count, ids, write revisions (a return, its lines, its products and its
// replacement sale each bump one), update stamps, and the customer marker that has no revision of its own. It is computed from the whole matched set, which is one pass over
// the statement, so it is computed twice per export -- on the first page and on verify=1 (the final and file-click check) -- never per page. Pages after the first
// echo the token and total the client presents (shape-checked); a change anywhere in the statement while it was read makes the final verify refuse the file.
const RETURN_EXPORT_PAGE_MAX = 500
const RETURN_EXPORT_PAGE_MAX_FREE = 250
const RETURN_EXPORT_ROWS_MAX = 20000
const RETURN_EXPORT_IDS_MAX = 1000
// The RAW indexed column (idx_returns_created_pg): never wrapped in a function. Stored timestamps come in two shapes ('YYYY-MM-DD HH:MM:SS' and ISO 'YYYY-MM-DDTHH:MM:SS...Z'),
// so the window is the union of one bound range per shape (the ISO bounds are the same instants with a 'T'), and the order is the raw text order -- a total order
// with the id tiebreak that is the same on every run (within one day, ISO-shaped rows sort after space-shaped ones; ISO offsets other than Z are not windowed).
const RETURN_EXPORT_SORT_AT = 'r.created_at'
const HEX64 = /^[0-9a-f]{64}$/

// The cursor carries the RAW stored created_at (whatever shape it was written in), the id, and how many rows the statement has served so far (the statement cap holds
// on every page, whether or not the first one was seen). Nothing validates the shape of the stored value, so no stored shape can fail a download half way.
function encodeReturnExportCursor(sortAt: string, id: number, served: number): string {
  return btoa(unescape(encodeURIComponent(JSON.stringify([sortAt, id, served])))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
function decodeReturnExportCursor(value: string): { sortAt: string; id: number; served: number } | null {
  if (!/^[A-Za-z0-9_-]{1,400}$/.test(value)) return null
  try {
    const parsed = JSON.parse(decodeURIComponent(escape(atob(value.replace(/-/g, '+').replace(/_/g, '/'))))) as unknown
    if (Array.isArray(parsed) && parsed.length === 3 && typeof parsed[0] === 'string' && parsed[0].length >= 1 && parsed[0].length <= 100
      && Number.isSafeInteger(parsed[1]) && (parsed[1] as number) > 0 && Number.isSafeInteger(parsed[2]) && (parsed[2] as number) >= 0 && (parsed[2] as number) <= RETURN_EXPORT_ROWS_MAX) {
      return { sortAt: parsed[0], id: parsed[1] as number, served: parsed[2] as number }
    }
  } catch { /* falls through to null */ }
  return null
}
/** The seek bounds are plain TEXT on the raw column. A stored value is the local clock text of its instant, so it lies within +-14h of the UTC time (the widest offsets). The lower bound is written
 * with a space (the smallest separator, so an ISO-shaped row on the bound's date still passes) and the upper bound with 'T' (the largest, so a space-shaped row on its date still passes): both
 * errors only ADMIT extra rows, which the exact residual then rejects; no member is ever excluded. A value past year 9999 becomes '~', which sorts after every stored text. */
const SEEK_MARGIN_HOURS = 14
function seekBound(sqlUtc: string, hours: number, separator: ' ' | 'T'): string {
  const d = new Date(sqlUtc.replace(' ', 'T') + 'Z')
  d.setTime(d.getTime() + hours * 3600e3)
  const iso = d.toISOString()
  return iso.startsWith('+') ? '~' : iso.slice(0, 10) + separator + iso.slice(11, 19)
}

app.get('/export', async (c) => {
  const user = c.get('user')
  // The router gate admits any Returns tier to read; taking the whole statement out of the app is its own action (returns:export), and the role editor shows Review as
  // blocked for it (test-permission-catalog-parity-pure.cjs), so only Full access passes.
  if (getActionTier(user, 'returns', 'export') !== 'full') return c.json({ error: 'You do not have permission to perform this action' }, 403)
  const db = getDb(c.env)
  const query = c.req.query()
  let window: ReturnType<typeof returnExportWindow>
  try { window = returnExportWindow(query) } catch (error) { return c.json({ error: (error as Error).message, code: 'return_export_range_invalid' }, 400) }
  let ids: number[] | null = null
  if (query.ids !== undefined && query.ids !== '') {
    const parts = String(query.ids).split(',')
    ids = [...new Set(parts.map((part) => (/^\d{1,15}$/.test(part.trim()) ? Number(part) : NaN)))]
    if (!ids.length || ids.length > RETURN_EXPORT_IDS_MAX || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
      return c.json({ error: `ids must list between 1 and ${RETURN_EXPORT_IDS_MAX} return ids`, code: 'return_export_ids_invalid' }, 400)
    }
    ids.sort((a, b) => a - b)
  }
  let cursor: { sortAt: string; id: number; served: number } | null = null
  if (query.cursor) {
    cursor = decodeReturnExportCursor(String(query.cursor))
    if (!cursor) return c.json({ error: 'The export cursor is not valid. Restart the download.', code: 'return_export_cursor_invalid' }, 400)
  }
  const requestedLimit = Number.parseInt(String(query.limit || ''), 10)
  const pageMax = getPlanLimits(c.env).d1QueriesPerInvocation < 200 ? RETURN_EXPORT_PAGE_MAX_FREE : RETURN_EXPORT_PAGE_MAX
  const pageLimit = Math.min(pageMax, Math.max(1, Number.isFinite(requestedLimit) ? requestedLimit : pageMax))
  if (await db.prepare("SELECT 1 AS present FROM system_flags WHERE key='maintenance'").get<{ present: number }>()) {
    return c.json({ error: 'Returns cannot be exported while a restore is running. Try again shortly.', code: 'return_export_maintenance' }, 503)
  }

  // Exact membership = the LIST's own test: datetime(created_at) inside [createdFrom, createdTo), which reads every stored shape (space, ISO, fractions, offsets) the same way.
  // The index does the seeking, on the RAW column: a range that covers every shape of the period -- the text of an instant is at most 14h from its UTC time (offsets
  // reach +-14h), so from-14h up to to+14h as plain text (seekBound) -- and ONE upper bound (the cursor's raw value on later pages). The datetime() test is a residual over only
  // the rows that range reads (test-sargable-date-filters-pure carries the allowlist entry); it never drives a scan.
  const seekFrom = seekBound(window.createdFrom, -SEEK_MARGIN_HOURS, ' '), seekTo = seekBound(window.createdTo, SEEK_MARGIN_HOURS, 'T')
  const buildFilter = (upper: string) => {
    const built = returnsFilter(query, { sql: `r.created_at >= @seekFrom AND r.created_at ${upper} AND datetime(r.created_at) >= @createdFrom AND datetime(r.created_at) < @createdTo`, params: { createdFrom: window.createdFrom, createdTo: window.createdTo, seekFrom, seekTo } }, phoneSearchAccessOf(c.get('user')))
    if (ids) { built.where.push('r.id IN (SELECT CAST(value AS INTEGER) FROM json_each(@exportIds))'); built.params.exportIds = JSON.stringify(ids) }
    return built
  }
  const filter = buildFilter('< @seekTo')
  const whereSql = filter.where.join(' AND ')
  const verifying = ['1', 'true', 'yes'].includes(String(query.verify || '').trim().toLowerCase())
  const presented = String(query.snapshotToken || '')
  let total: number
  let snapshotToken: string
  if (cursor && !verifying) {
    // A later page: the statement-wide aggregate was taken on the first page and is re-taken by verify. Here the client's own copy is echoed so every page of one export
    // carries the same token and total.
    const echoedTotal = Number(query.total)
    if (!HEX64.test(presented) || !Number.isSafeInteger(echoedTotal) || echoedTotal < 0 || echoedTotal > RETURN_EXPORT_ROWS_MAX) {
      return c.json({ error: 'The export cursor is not valid. Restart the download.', code: 'return_export_cursor_invalid' }, 400)
    }
    total = echoedTotal; snapshotToken = presented
  } else {
    const stamp = await db.prepare(`
      SELECT COUNT(*) AS total, COALESCE(SUM(r.id), 0) AS id_sum, COALESCE(SUM(COALESCE(v.revision, 0)), 0) AS revision_sum,
        COALESCE(MAX(r.updated_at), '') AS updated_max,
        COALESCE(SUM(CASE WHEN EXISTS (SELECT 1 FROM customers ic WHERE ic.id = r.customer_id AND ic.is_anonymous = 1) THEN 1 ELSE 0 END), 0) AS anonymous_count,
        COALESCE(SUM(COALESCE(sv.revision, 0)), 0) AS replacement_revision_sum,
        COALESCE(SUM(CASE WHEN ${returnSaleCancelledSql('r')} THEN r.id ELSE 0 END), 0) AS sale_cancelled_id_sum
      FROM returns r
      LEFT JOIN return_write_revisions v ON v.return_id = r.id
      LEFT JOIN sale_write_revisions sv ON sv.sale_id = r.replacement_sale_id
      WHERE ${whereSql}
    `).get<Record<string, unknown>>(filter.params)
    total = Number(stamp?.total) || 0
    if (total > RETURN_EXPORT_ROWS_MAX) {
      return c.json({ error: 'This period has too many returns to export at once. Choose a shorter period and export again.', code: 'return_export_too_large', total }, 400)
    }
    const sortedParams = Object.keys(filter.params).sort().map((key) => [key, filter.params[key]])
    snapshotToken = await sha256Hex(JSON.stringify([whereSql, sortedParams, total, stamp?.id_sum, stamp?.revision_sum, stamp?.updated_max, stamp?.anonymous_count, stamp?.replacement_revision_sum, stamp?.sale_cancelled_id_sum]))
    if (presented && presented !== snapshotToken) {
      return c.json({ error: 'The returns changed while the statement was being read. Restart the download.', code: 'return_statement_changed' }, 409)
    }
    if (verifying) return c.json({ rows: [], total, snapshotToken, nextCursor: null })
  }

  const pageFilter = cursor ? buildFilter('<= @cursorAt') : filter
  const params: Record<string, unknown> = { ...pageFilter.params, pageLimit: pageLimit + 1 }
  let pageWhere = pageFilter.where.join(' AND ')
  if (cursor) {
    // The keyset seek: the index range already ends at the cursor's time; the row value drops the rows of that instant that were already served.
    pageWhere += ` AND (${RETURN_EXPORT_SORT_AT}, r.id) < (@cursorAt, @cursorId)`
    params.cursorAt = cursor.sortAt; params.cursorId = cursor.id
  }
  const fetched = await db.prepare(`
    SELECT r.*, r.created_at AS export_sort_at,
      EXISTS (SELECT 1 FROM customers ic WHERE ic.id=r.customer_id AND ic.is_anonymous=1) AS customer_is_anonymous, replacement_sale.receipt_number AS replacement_receipt_number,
      replacement_sale.total_usd AS replacement_total_usd, ${returnSaleCancelledSql('r')} AS sale_cancelled,
      ${DAMAGED_ITEM_COUNT_SQL}
    FROM returns r
    LEFT JOIN sales replacement_sale ON replacement_sale.id = r.replacement_sale_id
    WHERE ${pageWhere}
    ORDER BY ${RETURN_EXPORT_SORT_AT} DESC, r.id DESC LIMIT @pageLimit
  `).all<ReturnRow & { export_sort_at: string }>(params)
  const more = fetched.length > pageLimit
  const page = more ? fetched.slice(0, pageLimit) : fetched
  const last = page[page.length - 1]
  const rows = page.map(({ export_sort_at: _sortAt, ...row }) => row)
  const served = (cursor?.served ?? 0) + rows.length
  if (served > RETURN_EXPORT_ROWS_MAX) {
    return c.json({ error: 'This period has too many returns to export at once. Choose a shorter period and export again.', code: 'return_export_too_large', total: served }, 400)
  }
  return c.json({ rows, total, snapshotToken, nextCursor: more && last ? encodeReturnExportCursor(last.export_sort_at, Number(last.id), served) : null })
})

// GET /api/returns/damaged-lots?product_id=&branch_id= -- open damaged
// lots (quantity_remaining > 0) for one product. Registered before /:id
// so the param route doesn't swallow it. Carries no cost by design.
app.get('/damaged-lots', async (c) => {
  const db = getDb(c.env)
  const productId = Number(c.req.query('product_id'))
  if (!Number.isFinite(productId) || productId <= 0) return c.json({ error: 'product_id is required' }, 400)
  const branchIdRaw = Number(c.req.query('branch_id'))
  const lots = await listOpenDamagedLots(db, { productId, branchId: Number.isFinite(branchIdRaw) && branchIdRaw > 0 ? branchIdRaw : null })
  return c.json(lots)
})

// --- Receipt typeahead ------------------------------------------------------
// The new-return flow used to pull 500 sales to the browser and Array.find()
// the receipt out of them, so a receipt older than that window was simply
// "not found" and nothing ever listed the candidates. This is the server-side
// lookup behind the typeahead: matching receipts only, newest first, capped.
//
// Three number shapes have to match here:
//   - the current bare `YYYYMMDD-HHMMSS`, including a partial-digit type-ahead
//     ("2026090" or "0903-1430"),
//   - the legacy `NNNNNN@YYYY-MM-DD` numbers still in production history,
//   - and whatever the receipt lane's migration 0107 moves into
//     sales.legacy_receipt_number.
// The last of those may or may not exist when this Worker runs, so the column
// is probed once instead of being assumed: a build of this route that runs
// against a pre-0107 database must still answer, not 500 on "no such column".
const LEGACY_RECEIPT_COLUMN = 'legacy_receipt_number'
const LEGACY_COLUMN_RECHECK_MS = 60_000
let legacyReceiptColumnState: { present: boolean; checkedAt: number } | null = null

// Strip the separators the two formats use so a digits-only query
// ("202609031430") still matches "20260903-143000" and "123456@2026-09-03".
function receiptDigitsExpr(column: string): string {
  return `REPLACE(REPLACE(REPLACE(COALESCE(${column}, ''), '-', ''), '@', ''), ':', '')`
}

export async function salesHasLegacyReceiptColumn(db: ReturnType<typeof getDb>): Promise<boolean> {
  const now = Date.now()
  // A `true` never becomes false again (columns are not dropped here), so it
  // is cached for the isolate's life; a `false` is re-probed, because 0107 can
  // land while this isolate is still warm.
  if (legacyReceiptColumnState?.present) return true
  if (legacyReceiptColumnState && now - legacyReceiptColumnState.checkedAt < LEGACY_COLUMN_RECHECK_MS) return false
  try {
    const rows = await db.prepare('PRAGMA table_info("sales")').all<{ name?: string }>()
    const present = (Array.isArray(rows) ? rows : []).some((row) => String(row?.name || '') === LEGACY_RECEIPT_COLUMN)
    legacyReceiptColumnState = { present, checkedAt: now }
    return present
  } catch {
    // A probe failure must not take the lookup down with it -- answer without
    // the legacy column rather than 500.
    legacyReceiptColumnState = { present: false, checkedAt: now }
    return false
  }
}

// Exported for the pure test: builds exactly the SQL + bindings the route
// runs, so both column shapes can be exercised against a real database.
export function buildReceiptLookupQuery(input: { query: string; limit: number; hasLegacyColumn: boolean }): { sql: string; params: Record<string, unknown> } | null {
  const raw = String(input.query ?? '').trim()
  if (raw.length < 2) return null
  const digits = raw.replace(/\D+/g, '')
  const params: Record<string, unknown> = { like: `%${raw.toLowerCase()}%`, limit: input.limit }
  const clauses = [`lower(COALESCE(s.receipt_number, '')) LIKE @like`]
  if (digits.length >= 4) {
    params.digitsLike = `%${digits}%`
    clauses.push(`${receiptDigitsExpr('s.receipt_number')} LIKE @digitsLike`)
  }
  if (/^\d{1,15}$/.test(raw)) {
    params.saleId = Number(raw)
    clauses.push('s.id = @saleId')
  }
  if (input.hasLegacyColumn) {
    clauses.push(`lower(COALESCE(s.${LEGACY_RECEIPT_COLUMN}, '')) LIKE @like`)
    if (digits.length >= 4) clauses.push(`${receiptDigitsExpr(`s.${LEGACY_RECEIPT_COLUMN}`)} LIKE @digitsLike`)
  }
  const legacySelect = input.hasLegacyColumn ? `s.${LEGACY_RECEIPT_COLUMN}` : `NULL AS ${LEGACY_RECEIPT_COLUMN}`
  const sql = `
    SELECT s.id, s.receipt_number, ${legacySelect}, s.created_at, s.customer_name,
           s.branch_id, s.branch_name, s.total_usd, s.total_khr, s.sale_status
    FROM sales s
    WHERE COALESCE(s.sale_status, 'completed') <> 'cancelled'
      AND (${clauses.join(' OR ')})
    ORDER BY s.created_at DESC, s.id DESC
    LIMIT @limit
  `
  return { sql, params }
}

export const RECEIPT_LOOKUP_MAX_ROWS = 20

// GET /api/returns/receipt-lookup?query=&limit= -- registered before /:id so
// the param route does not swallow it. Gated by the returns-permission
// middleware at the top of this file like every other route here: this is a
// staff lookup, never a customer-facing one.
app.get('/receipt-lookup', async (c) => {
  const db = getDb(c.env)
  const raw = String(c.req.query('query') || c.req.query('q') || '')
  const requested = Number.parseInt(String(c.req.query('limit') || RECEIPT_LOOKUP_MAX_ROWS), 10)
  const limit = Math.min(RECEIPT_LOOKUP_MAX_ROWS, Math.max(1, Number.isFinite(requested) ? requested : RECEIPT_LOOKUP_MAX_ROWS))
  const hasLegacyColumn = await salesHasLegacyReceiptColumn(db)
  const built = buildReceiptLookupQuery({ query: raw, limit, hasLegacyColumn })
  if (!built) return c.json([])
  const rows = await db.prepare(built.sql).all<Record<string, unknown>>(built.params)
  return c.json(Array.isArray(rows) ? rows : [])
})

// GET /api/returns/report?startDate&endDate&branchId -- customer-return
// (refund) totals over a range for the Reports hub: range totals, a per-day
// series, and reason/type breakdowns. Scoped to customer returns
// (return_scope='customer'), where total_refund_usd is the money refunded to
// customers; supplier returns carry compensation/loss instead and are not
// refunds. Cancelled returns are excluded, matching the sales report's
// hide-cancelled default. Registered before /:id so 'report' is not eaten by
// the id param route. Auto-gated by the returns-permission middleware above.
app.get('/report', async (c) => {
  const db = getDb(c.env)
  const query = c.req.query()
  const startDate = String(query.startDate || '').trim()
  const endDate = String(query.endDate || '').trim()
  let range: ReturnType<typeof returnRangePredicate>
  try { range = returnRangePredicate(query, 'created_at') } catch (error) { return c.json({ error: (error as Error).message }, 400) }
  // scope=supplier reports return-to-supplier cases (compensation / business
  // loss) with the SAME response shape -- customer rows simply carry zero in
  // the supplier money columns and vice versa, so one reader serves both the
  // Reports hub (customer) and the Returns page's scope-aware stats strip.
  const scope = String(query.scope || 'customer') === 'supplier' ? 'supplier' : 'customer'
  const clauses = [
    range.sql,
    `COALESCE(return_scope, 'customer') = @scope`,
    `COALESCE(status, 'completed') <> 'cancelled'`,
    `NOT ${returnSaleCancelledSql('returns')}`,
  ]
  const params: Record<string, unknown> = { scope, ...range.params }
  if (query.branchId) { clauses.push('branch_id = @branchId'); params.branchId = query.branchId }
  const where = clauses.join(' AND ')
  // RETURN-DATE ACTIVITY, not a revenue term. Every figure below is scoped
  // by the date the RETURN was created, which answers "what did the returns
  // desk do in this window". The kernel reverses a refund in the period of
  // the SALE it belongs to, so these two totals differ whenever a return
  // crosses a period boundary, and they are not interchangeable. Nothing may
  // subtract this from a revenue, profit or collected figure -- doing so
  // takes refunds off twice, on mismatched bases, and can drive a period
  // below zero. The sale-basis reversal is SalesTotals.refund_usd.
  //
  // Sum BOTH currencies (Part 553): refunds/compensation/loss can be recorded
  // in KHR, and a USD-only sum showed "$0.00" for real KHR returns (same class
  // of bug the fees report had). No conversion -- the UI shows "$X · Y៛".
  const supplierFields = { compensation_usd: 'supplier_compensation_usd', compensation_khr: 'supplier_compensation_khr', loss_usd: 'supplier_loss_usd', loss_khr: 'supplier_loss_khr' }
  const supplierSums = Object.entries(supplierFields).map(([key, column]) =>
    `CASE WHEN COUNT(*) = 0 THEN 0 ELSE ROUND(SUM(${column}), 4) END AS ${key}, COUNT(${column}) AS ${key}_known_count, COUNT(*) - COUNT(${column}) AS ${key}_unknown_count`).join(', ')
  // refund_* is the return value (revenue); cash_refund_* what left the drawers,
  // riel as paid in riel (owner, 29 Sep 2026: reports add a riel row).
  const moneySums = `ROUND(COALESCE(SUM(total_refund_usd), 0), 2) AS refund_usd,
    ROUND(COALESCE(SUM(total_refund_khr), 0), 0) AS refund_khr,
    ROUND(COALESCE(SUM(owed_reduction_usd), 0), 2) AS owed_reduction_usd,
    ROUND(COALESCE(SUM(${refundDrawerUsdSql('returns')}), 0), 2) AS cash_refund_usd,
    ROUND(COALESCE(SUM(${refundDrawerKhrSql('returns')}), 0), 0) AS cash_refund_khr, ${supplierSums}`
  const [totals, days, byReason, byType] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS count, ${moneySums} FROM returns WHERE ${where}`).get<Record<string, number>>(params),
    db.prepare(`SELECT ${localDateExpr('created_at')} AS date, COUNT(*) AS count, ${moneySums} FROM returns WHERE ${where} GROUP BY ${localDateExpr('created_at')} ORDER BY ${localDateExpr('created_at')} DESC`).all<Record<string, unknown>>(params),
    db.prepare(`SELECT COALESCE(NULLIF(TRIM(reason), ''), '—') AS reason, COUNT(*) AS count, ${moneySums} FROM returns WHERE ${where} GROUP BY COALESCE(NULLIF(TRIM(reason), ''), '—') ORDER BY refund_usd DESC, count DESC`).all<Record<string, unknown>>(params),
    db.prepare(`SELECT COALESCE(NULLIF(TRIM(return_type), ''), 'restock') AS return_type, COUNT(*) AS count, ${moneySums} FROM returns WHERE ${where} GROUP BY COALESCE(NULLIF(TRIM(return_type), ''), 'restock') ORDER BY count DESC`).all<Record<string, unknown>>(params),
  ])
  const money = (row: Record<string, unknown> | null | undefined) => {
    const supplier: Record<string, number | null> = {}
    if (canViewAcquisitionCosts(c.get('user'))) {
      for (const key of Object.keys(supplierFields)) {
        supplier[key] = row?.[key] == null ? null : Number(row[key])
        supplier[`${key}_known_count`] = Number(row?.[`${key}_known_count`] || 0)
        supplier[`${key}_unknown_count`] = Number(row?.[`${key}_unknown_count`] || 0)
      }
    }
    return { refund_usd: Number(row?.refund_usd || 0), refund_khr: Number(row?.refund_khr || 0),
      owed_reduction_usd: Number(row?.owed_reduction_usd || 0), cash_refund_usd: Number(row?.cash_refund_usd || 0),
      cash_refund_khr: Number(row?.cash_refund_khr || 0), ...supplier }
  }
  return c.json({
    startDate,
    endDate,
    scope,
    totals: { count: Number(totals?.count || 0), ...money(totals) },
    days: (days || []).map((d) => ({ date: String(d.date || ''), count: Number(d.count || 0), ...money(d) })),
    by_reason: (byReason || []).map((r) => ({ reason: String(r.reason || ''), count: Number(r.count || 0), ...money(r) })),
    by_type: (byType || []).map((r) => ({ return_type: String(r.return_type || ''), count: Number(r.count || 0), ...money(r) })),
  })
})

// One persisted source for both customer- and supplier-return presets. The
// frontend supplies translated fallbacks only while this row is absent; the
// first edit writes the complete two-scope object, so legacy hard-coded lists
// migrate without creating a second store or duplicate values.
app.get('/reason-presets', async (c) => {
  return c.json(await loadReturnReasonPresets(c.env))
})

app.post('/reason-presets', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'returns', 'edit') !== 'full') {
    return c.json({ error: 'Full Access to Returns is required to edit saved reasons.' }, 403)
  }
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  const presets = normalizeReturnReasonPresets(body.presets ?? body)
  await runOrdinaryBusinessWrite(getDb(c.env), `
    INSERT INTO settings (key, value, updated_at) VALUES (@key, @value, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
  `, { key: RETURN_REASON_PRESETS_KEY, value: JSON.stringify(presets) })
  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'update', 'return_reason_presets', null, {
    customerCount: presets.customer.length,
    supplierCount: presets.supplier.length,
  })
  await bumpVersion(c.env, 'settings')
  c.executionCtx.waitUntil(broadcast(c.env, 'settings', { action: 'return_reason_presets_update' }))
  c.executionCtx.waitUntil(broadcast(c.env, 'returns', { action: 'reason_presets_update' }))
  return c.json({ success: true, configured: true, presets })
})

app.get('/reasons/impact', async (c) => {
  const returnScope: keyof ReturnReasonPresets = normalizeScope(c.req.query('return_scope')) === SUPPLIER_SCOPE ? 'supplier' : 'customer'
  const from = String(c.req.query('from') || '').trim()
  const to = String(c.req.query('to') || '').trim()
  if (!from || !to) return c.json({ error: 'Source and target reasons are required' }, 400)
  const fromKey = normalizeReferenceName(from)
  const toKey = normalizeReferenceName(to)
  const db = getDb(c.env)
  const scopeExpr = "COALESCE(NULLIF(lower(trim(return_scope)), ''), 'customer')"
  const linkedRecords = Number((await db.prepare(`
    SELECT COUNT(*) AS n FROM returns
    WHERE ${scopeExpr} = @returnScope AND lower(trim(COALESCE(reason, ''))) = @from
  `).get<{ n: number }>({ returnScope, from: fromKey }))?.n || 0)
  const targetRecords = Number((await db.prepare(`
    SELECT COUNT(*) AS n FROM returns
    WHERE ${scopeExpr} = @returnScope AND lower(trim(COALESCE(reason, ''))) = @to
  `).get<{ n: number }>({ returnScope, to: toKey }))?.n || 0)
  const { presets } = await loadReturnReasonPresets(c.env)
  return c.json({
    from,
    to,
    return_scope: returnScope,
    configured: presets[returnScope].some((reason) => normalizeReferenceName(reason) === fromKey),
    target_exists: presets[returnScope].some((reason) => normalizeReferenceName(reason) === toKey) || targetRecords > 0,
    linked_records: linkedRecords,
    live_snapshots: { returns: linkedRecords },
    historical_snapshots_preserved: ['audit_logs', 'action history payloads', 'inventory movements'],
  })
})

app.post('/reasons/replace', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'returns', 'edit') !== 'full') {
    return c.json({ error: 'Full Access to Returns is required to replace saved reasons.' }, 403)
  }
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  const returnScope: keyof ReturnReasonPresets = normalizeScope(body.return_scope) === SUPPLIER_SCOPE ? 'supplier' : 'customer'
  const from = String(body.from || '').trim().replace(/\s+/g, ' ').slice(0, 160)
  const to = String(body.to || '').trim().replace(/\s+/g, ' ').slice(0, 160)
  const replaceScope = body.scope === 'linked' ? 'linked' : 'presets_only'
  if (!from || !to) return c.json({ error: 'Source and target reasons are required' }, 400)
  const fromKey = normalizeReferenceName(from)
  const suppliedPresets = body.presets === undefined
    ? (await loadReturnReasonPresets(c.env)).presets
    : normalizeReturnReasonPresets(body.presets)
  const nextList = normalizeReasonList(suppliedPresets[returnScope].map((reason) => (
    normalizeReferenceName(reason) === fromKey ? to : reason
  )))
  if (!nextList.some((reason) => normalizeReferenceName(reason) === normalizeReferenceName(to))) nextList.push(to)
  const nextPresets: ReturnReasonPresets = { ...suppliedPresets, [returnScope]: nextList }
  const db = getDb(c.env)
  const statements: Array<{ sql: string; params: Record<string, unknown> }> = [{
    sql: `INSERT INTO settings (key, value, updated_at) VALUES (@key, @value, CURRENT_TIMESTAMP)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
    params: { key: RETURN_REASON_PRESETS_KEY, value: JSON.stringify(nextPresets) },
  }]
  if (replaceScope === 'linked') {
    statements.push({
      sql: `UPDATE returns SET reason = @to, updated_at = CURRENT_TIMESTAMP
            WHERE COALESCE(NULLIF(lower(trim(return_scope)), ''), 'customer') = @returnScope
              AND lower(trim(COALESCE(reason, ''))) = @from`,
      params: { to, returnScope, from: fromKey },
    })
  }
  const results = await db.batch([...statements, ordinaryBusinessMaintenanceGuard])
  const linkedChanged = replaceScope === 'linked' ? Number(results[1]?.meta?.changes || 0) : 0
  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'replace', 'return_reason', null, {
    from, to, returnScope, scope: replaceScope, linkedChanged,
  })
  await bumpVersions(c.env, ['settings', 'returns'])
  c.executionCtx.waitUntil(broadcast(c.env, 'settings', { action: 'return_reason_replace', returnScope, from, to }))
  c.executionCtx.waitUntil(broadcast(c.env, 'returns', { action: 'reason_replace', returnScope, from, to }))
  return c.json({ success: true, configured: true, presets: nextPresets, scope: replaceScope, linkedChanged })
})

// Conditional grouped action: every selected row is revision checked, while
// only rows whose chosen field still equals `source` move to `target`.
// applyReturnBulkActionOutcome owns the atomic stock/snapshot/idempotency contract;
// this route only translates typed business failures to HTTP responses.
app.post('/bulk', async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}))
  const user = c.get('user')
  try {
    // `wrote` is true only for the call whose OWN batch committed the change.
    // A replayed request id -- a sequential retry, a retry that overtook a
    // slow original, or that original itself -- gets the stored receipt with
    // wrote=false, so one write is announced once (R-telegram E1). A read made
    // here before the write could not tell; see applyReturnBulkActionOutcome.
    // The grouped action is one atomic batch: it is sized against what this invocation has left (Free runs 50 D1 queries) before it is sent.
    const bulkMetrics = (c as unknown as { get(key: string): unknown }).get('requestMetrics') as RequestMetrics | undefined
    const bulkCallCounting = (await bulkMetrics?.callCounting?.()) === true
    const { receipt: result, wrote } = await applyReturnBulkActionOutcome(c.env, user, body, branchRedirectTarget(c),
      bulkMetrics ? { statementsUsed: () => (bulkCallCounting ? bulkMetrics.invocation.attemptedCalls : bulkMetrics.attemptedStatements) + 1, reserveStatements: 8, callCounting: bulkCallCounting } : undefined)
    if (!result.dryRun) {
      await bumpReturnBulkAction(c.env)
      c.executionCtx.waitUntil(announceReturnBulkAction(c.env))
    }
    // Telegram: a return cancelled or restored (owner, 27 Sep 2026). Only the
    // status field, only the rows that actually moved.
    const changedIds = Array.isArray(result.changedIds) ? result.changedIds.map(Number) : []
    if (wrote && body.field === 'status' && changedIds.length) {
      c.executionCtx.waitUntil(sendReturnStatusTelegramEvents(c.env, changedIds, actorSnapshot(user))
        .catch((error) => console.error('[telegram] return status notification failed', error)))
    }
    return c.json(result)
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json(productStockGuardAnswer(stockGuard), 409)
    // A coded refusal's params (return_restore_over_capacity's product and
    // counts) go with it, so the till's restated sentence keeps them.
    if (error instanceof ReturnBulkError) return c.json({ error: error.message, code: error.code || (error.statusCode === 409 ? 'write_conflict' : 'invalid_bulk_action'), ...(error.params ? { params: error.params } : {}), ...(error.extra || {}) }, error.statusCode)
    throw error
  }
})

// 6.0.992: "Update money details" -- the way out of an old-format return locked on a current-format sale, for full Returns access
// (lib/returnLegacyConvert.ts). Preview is read-only; the apply takes the preview's digest so it writes exactly what
// the admin reviewed, and records one undoable history entry.
function legacyConvertFailure(c: Context, error: unknown) {
  if (error instanceof ReturnLegacyConvertError) {
    return c.json({ error: error.message, code: error.code, ...(error.params ? { params: error.params } : {}) }, error.statusCode)
  }
  throw error
}
app.post('/legacy-convert/preview', async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}))
  try {
    if (!canConvertLegacyReturns(c.get('user'))) {
      return c.json({ error: "Full access to Returns (with Edit) is required to update a return's money details.", code: 'return_convert_forbidden' }, 403)
    }
    const plan = await planLegacyReturnConversion(c.env, body.return_ids)
    c.header('Cache-Control', 'no-store')
    return c.json({ digest: plan.digest, rows: plan.rows, convertible: plan.members.map((member) => member.id) })
  } catch (error) { return legacyConvertFailure(c, error) }
})
app.post('/legacy-convert', async (c) => {
  const body: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}))
  try {
    const result = await applyLegacyReturnConversion(c.env, c.get('user'), body)
    if (result.converted.length && !result.replayed) {
      await bumpLegacyReturnConversion(c.env)
      c.executionCtx.waitUntil(announceLegacyReturnConversion(c.env))
    }
    return c.json(result)
  } catch (error) { return legacyConvertFailure(c, error) }
})

app.get('/capabilities', (c) => {
  if (getActionTier(c.get('user'), 'returns', 'add') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  c.header('Cache-Control', 'no-store')
  return c.json({ customer_return_create_version: 1, customer_return_edit_version: 0 })
})

// GET /api/returns/:id
app.get('/:id', async (c) => {
  const db = getDb(c.env)
  const id = c.req.param('id')
  // sale_money_precision_version is the linked sale's money version: the Edit Return form reads it to show, before any edit,
  // the refusal PUT /:id gives a v0 return on a v1 sale (MONEY_PRECISION_REVIEW_NEEDED). One primary-key join, no extra read.
  const row = await db.prepare(`
    SELECT r.*, EXISTS (SELECT 1 FROM customers ic WHERE ic.id=r.customer_id AND ic.is_anonymous=1) AS customer_is_anonymous, replacement_sale.receipt_number AS replacement_receipt_number,
      replacement_sale.total_usd AS replacement_total_usd,
      origin_sale.money_precision_version AS sale_money_precision_version,
      ${DAMAGED_ITEM_COUNT_SQL}, ${CANCEL_UNFINISHED_SQL}
    FROM returns r
    LEFT JOIN sales replacement_sale ON replacement_sale.id = r.replacement_sale_id
    LEFT JOIN sales origin_sale ON origin_sale.id = r.sale_id
    WHERE r.id = ?
  `).get<ReturnRow>([id])
  if (!row) return c.json({ error: 'Return not found' }, 404)
  const items = await db.prepare('SELECT * FROM return_items WHERE return_id = ?').all([id])
  const replacementItems = await db.prepare('SELECT * FROM return_replacement_items WHERE return_id = ?').all([id])
  // A one-step exchange's replacement units still with the customer (6.0.958): what the cancel screen asks about before a return that opened
  // a replacement sale is cancelled. Null for a return with no replacement sale, a cancelled one, or one whose replacement is all back.
  const outstanding = Number(row.replacement_sale_id) > 0 && String(row.status || 'completed') !== 'cancelled'
    ? (await readReplacementOutstanding(db, [Number(row.id)]))[0] ?? null : null
  return c.json({ ...row, items, replacement_items: replacementItems, replacement_outstanding: outstanding })
})

// ---------------------------------------------------------------------------
// GET /api/returns/:id/records -- every change anybody ever made to this
// return, as ONE list. The returns half of the owner's Sep 22 2026 ask
// ("having records in sales, returns ... like sales do before and after, by
// who etc..."), modelled on GET /api/sales/:id/records.
//
// The reads AND the meaning live in lib/returnRecords.ts: this file cannot be
// loaded into a pure test (transpiling 3,000 lines overflows the compiler's
// stack), so SQL written here would be SQL nothing can exercise.
//
// Read-gated by the router's own 'returns' view tier above (the same gate
// GET /:id passes): whoever may open the return may see how it got that way.
// ---------------------------------------------------------------------------
app.get('/:id/records', async (c) => {
  const returnId = Number(c.req.param('id'))
  if (!Number.isFinite(returnId) || returnId <= 0) return c.json({ error: 'Return not found' }, 404)
  const payload = await loadReturnRecords(getDb(c.env), returnId)
  if (!payload) return c.json({ error: 'Return not found' }, 404)
  return c.json(payload)
})

// The replacement lines of a quote request: strict keys, a product and a positive quantity each. Null when anything is off.
function parseQuoteReplacementLines(value: unknown): ExchangeLineIntent[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > RETURN_EXCHANGE_MAX_LINES) return null
  const lines: ExchangeLineIntent[] = []
  for (const raw of value) {
    const line = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null
    if (!line || Object.keys(line).some((key) => !['product_id', 'quantity', 'branch_id', 'batch_id', 'applied_price_usd'].includes(key))) return null
    const id = (field: string): number | null | undefined => {
      const v = line[field]
      return v === undefined || v === null ? null : typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined
    }
    const productId = id('product_id'); const branchId = id('branch_id'); const batchId = id('batch_id')
    const price = line.applied_price_usd === undefined || line.applied_price_usd === null ? null : line.applied_price_usd
    if (!productId || branchId === undefined || batchId === undefined || typeof line.quantity !== 'number' || !Number.isFinite(line.quantity) || line.quantity <= 0
      || (price !== null && (typeof price !== 'number' || !Number.isFinite(price) || price < 0))) return null
    lines.push({ product_id: productId, quantity: line.quantity, branch_id: branchId, batch_id: batchId, applied_price_usd: price })
  }
  return lines
}

// POST /api/returns -- create a customer return, restocking branch_stock
// for any item with return_to_stock !== false, and tagging the parent sale
// partly or fully returned (sales.return_state); its sale_status never moves.
app.post('/quote', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'returns', 'add') === 'none' || getActionTier(user, 'returns', 'view') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const rawBody = await c.req.json<unknown>().catch(() => null)
  const body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
    ? rawBody as Record<string, unknown> : null
  if (!body || Object.keys(body).some((key) => !['sale_id', 'items', 'replacement_items', 'branch_id'].includes(key))) {
    return c.json({ error: 'Choose a sale and between 1 and 50 return lines.', code: 'customer_return_quote_invalid' }, 400)
  }
  const saleId = body.sale_id
  if (typeof saleId !== 'number' || !Number.isSafeInteger(saleId) || saleId <= 0 || !Array.isArray(body.items)
    || body.items.length < 1 || body.items.length > 50) {
    return c.json({ error: 'Choose a sale and between 1 and 50 return lines.', code: 'customer_return_quote_invalid' }, 400)
  }
  const requested: CustomerReturnRequestedLine[] = []
  const seen = new Set<number>()
  for (const raw of body.items) {
    const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
    if (Object.keys(item).some((key) => !['sale_item_id', 'quantity'].includes(key))) {
      return c.json({ error: 'The return quote contains unsupported fields.', code: 'customer_return_quote_invalid' }, 400)
    }
    const saleItemId = item.sale_item_id
    const quantity = item.quantity
    if (typeof saleItemId !== 'number' || !Number.isSafeInteger(saleItemId) || saleItemId <= 0 || seen.has(saleItemId)
      || typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity <= 0) {
      return c.json({ error: 'Each return quote line needs one unique sale item and a positive quantity.', code: 'customer_return_quote_invalid' }, 400)
    }
    seen.add(saleItemId)
    requested.push({ sale_item_id: saleItemId, quantity })
  }
  let replacementLines: ExchangeLineIntent[] = []
  if (body.replacement_items !== undefined) {
    const parsed = parseQuoteReplacementLines(body.replacement_items)
    if (!parsed) return c.json({ error: 'Each replacement line needs a product and a positive quantity.', code: 'customer_return_quote_invalid' }, 400)
    replacementLines = parsed
  }
  if (body.branch_id !== undefined && (typeof body.branch_id !== 'number' || !Number.isSafeInteger(body.branch_id) || body.branch_id <= 0)) {
    return c.json({ error: 'The branch is invalid.', code: 'customer_return_quote_invalid' }, 400)
  }
  c.header('Cache-Control', 'no-store')
  try {
    const db = getDb(c.env)
    const plan = await customerReturnQuotePlanFromDb(db, saleId, requested)
    const payload: Record<string, unknown> = { ...publicCustomerReturnQuote(plan.quote), customer_return_create_version: 1, customer_return_edit_version: 0 }
    if (replacementLines.length) {
      // The replacement priced and netted against the refund, by the same function the commit recomputes it with.
      const soldById = new Map(plan.authority.sale_items.map((line) => [Number(line.id), line]))
      const productIds = [...new Set(replacementLines.map((line) => line.product_id))]
      const products = new Map<number, ExchangeCatalogProduct>()
      for (const row of await selectInChunks(productIds, 0, (chunk) => db.prepare(`SELECT id,name,cost_price_usd,cost_price_khr,
          selling_price_usd,selling_price_khr,updated_at,is_active FROM products WHERE id IN (${chunk.map(() => '?').join(',')})`).all<ExchangeCatalogProduct>(chunk))) {
        products.set(Number(row.id), row)
      }
      const quoted = await priceAndQuoteExchange({
        db, user, saleId, plan,
        returnedLines: requested.map((line) => ({ sale_item_id: line.sale_item_id, product_id: Number(soldById.get(line.sale_item_id)?.product_id) || null, quantity: line.quantity })),
        replacementIntents: replacementLines, branches: await readBranchDirectory(db), products,
        bodyBranchId: body.branch_id ?? null, redirectTarget: branchRedirectTarget(c), evaluatedAt: new Date().toISOString(),
        changeRateSetting: (await db.prepare("SELECT value FROM settings WHERE key='change_exchange_rate'").get<{ value: string | null }>())?.value ?? null,
      })
      if (!quoted.ok) return c.json(quoted.body, quoted.status)
      payload.exchange = quoted.quote
    }
    return c.json(payload)
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof SaleMoneyContractError) {
      const conflict = /legacy|cohort|sale_invalid|not_found|cap|lineage/.test(error.message)
      return c.json({ error: error.message, code: error.message, action: conflict ? 'review_required' : 'fix_request' }, conflict ? 409 : 400)
    }
    throw error
  }
})

app.post('/', async (c) => {
  try { return await createCustomerReturn(c) } catch (error) {
    if (error instanceof ReturnCreateBudgetError) return c.json({ error: error.message, code: error.code }, 400)
    throw error
  }
})

async function createCustomerReturn(c: Context<{ Bindings: Env; Variables: { user: SessionUser } }>) {
  const baseDb = getDb(c.env)
  const queryLimit = getPlanLimits(c.env).d1QueriesPerInvocation
  let routeStatements = 0
  let admissionEnabled = false
  const requestMetrics = (c as unknown as { get(key: string): unknown }).get('requestMetrics') as (RequestMetrics & { attemptedStatements?: number }) | undefined
  // call_counting ON: the unit is D1 calls (the invocation's own counter) and the atomic batch is one call.
  const callCounting = (await requestMetrics?.callCounting?.()) === true
  const initialStatements = callCounting ? requestMetrics!.invocation.attemptedCalls : requestMetrics?.attemptedStatements ?? requestMetrics?.statements ?? 0
  const statementsUsed = () => {
    if (!requestMetrics) return routeStatements + 10
    const attempted = callCounting ? requestMetrics.invocation.attemptedCalls : requestMetrics.attemptedStatements
    if (attempted == null && requestMetrics.failed) return Infinity
    return Math.max(initialStatements + routeStatements, attempted ?? requestMetrics.statements) + 3
  }
  const countRead = () => {
    if (admissionEnabled) assertReturnCreateQueryBudget(queryLimit, statementsUsed(), 1, 1)
    routeStatements += 1
  }
  const db = Object.create(baseDb) as ReturnType<typeof getDb>
  db.prepare = ((sql: string) => {
    const statement = baseDb.prepare(sql)
    return {
      get: async (params) => {
        countRead()
        if (!statement.getOnce) throw new Error('Customer returns require single-attempt database reads')
        return statement.getOnce(params)
      },
      all: async (params) => {
        countRead()
        if (!statement.allOnce) throw new Error('Customer returns require single-attempt database reads')
        return statement.allOnce(params)
      },
      run: async (params) => { countRead(); return statement.run(params) },
    }
  }) as typeof db.prepare
  const user = c.get('user')
  if (getActionTier(user, 'returns', 'add') === 'none' || getActionTier(user, 'returns', 'view') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const authenticatedActorId = actorId(user)
  if (!authenticatedActorId) return c.json({ error: 'Authenticated employee identity required' }, 403)
  const body = await c.req.json<{
    items: ReturnItemInput[]
    sale_id?: number
    receipt_number?: string
    customer_id?: number
    customer_name?: string
    branch_id?: number
    reason?: string
    return_type?: string
    notes?: string
    total_refund_usd?: number
    total_refund_khr?: number
    exchange_rate?: number
    return_number?: string
    client_request_id?: string
    replacement_items?: Array<{ product_id: number; product_name?: string; branch_id?: number; batch_id?: number; quantity: number; applied_price_usd?: number; applied_price_khr?: number }>
    replacement_payment_method?: string
    money_precision_version?: unknown
    expected_quote?: unknown
  }>()

  if (hasAcquisitionCostInput(body.items, user)) return c.json({ error: 'Submitting return cost overrides needs Edit product costs. Omit cost fields to use recorded costs.', code: 'product_cost_edit_required' }, 403)
  const rawRequestId = String(body.client_request_id ?? '').trim()
  const clientRequestId = rawRequestId || null
  if (!clientRequestId || new TextEncoder().encode(clientRequestId).byteLength > 120) {
    return c.json({
      error: 'This return was prepared by an older screen. Refresh before recording it.',
      code: 'client_request_id_required', action: 'refresh_required',
    }, 400)
  }
  // Read the idempotency receipt BEFORE the body is canonicalised so a replay
  // of an already-recorded return still answers with what was recorded: the
  // version gate below is about NEW writes, not about re-reading history.
  let occupiedRequestId: number | null = null
  // The newest stock movement before this request writes anything: the
  // postcondition counts only rows above it as this return's own (see
  // returnCreateOwnMovementCountSql). Read in the same statement as the
  // receipt, so it costs no extra D1 query; MAX(id) is one rowid seek.
  let movementIdFloor: number | null = null
  const readReceipt = async () => {
    const row = await db.prepare(`SELECT r.return_id,r.sale_id,r.request_digest,r.response_json,o.id AS occupied_id,
      (SELECT COALESCE(MAX(id),0) FROM inventory_movements) AS movement_id_floor
      FROM (SELECT 1) seed
      LEFT JOIN return_create_receipts r ON r.actor_id=? AND r.request_id=?
      LEFT JOIN returns o ON o.client_request_id=? AND o.client_request_id<>'' LIMIT 1`)
      .get<{ return_id: number | null; sale_id: number | null; request_digest: string; response_json: string; occupied_id: number | null; movement_id_floor: number }>([authenticatedActorId, clientRequestId, clientRequestId])
    occupiedRequestId = row?.occupied_id ?? null
    if (movementIdFloor == null) movementIdFloor = Number(row?.movement_id_floor ?? 0)
    return row?.return_id == null ? undefined : { ...row, return_id: row.return_id }
  }
  const priorReceipt = await readReceipt()
  const seenSaleRead: { sale?: SeenSaleStatus } = {}
  // The sale decides. A body that is not explicitly v1 (absent, or 0) may not
  // open a return against a v1 sale -- refused here, above canonicalisation, so
  // an explicit 0 gets the same reviewable code as an absent one instead of the
  // canonicaliser's generic 400.
  if (!priorReceipt && body.money_precision_version !== 1
    && (await saleMoneyPrecisionVersion(db, body.sale_id, seenSaleRead)) === 1) {
    return c.json({ ...MONEY_PRECISION_REVIEW_NEEDED }, 409)
  }
  let canonicalIntent: Record<string, unknown>
  try {
    canonicalIntent = canonicalReturnCreateIntent(body as Record<string, unknown>)
  } catch (error) {
    if (error instanceof ReturnCreateBudgetError) throw error
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof ReturnExchangeError) return c.json({ error: error.message, code: error.code }, error.statusCode)
    return c.json({ error: (error as Error).message }, 400)
  }
  const requestJson = JSON.stringify(canonicalIntent)
  const requestDigest = await sha256Hex(requestJson)
  const requestedSaleId = Number(canonicalIntent.sale_id) || null
  if (priorReceipt) {
    if (priorReceipt.request_digest !== requestDigest || (priorReceipt.sale_id ?? null) !== requestedSaleId) {
      return c.json({ error: 'client_request_id was already used for different return data.', code: 'idempotency_conflict' }, 409)
    }
    // F8: a replay means an earlier attempt committed and its acknowledgement was lost -- possibly before that attempt's own bump ran. The bump is idempotent, so the replay repeats it before answering.
    await bumpVersions(c.env, RETURN_WRITE_CACHE_NAMESPACES)
    return c.json(JSON.parse(priorReceipt.response_json) as ReturnCreateResponse)
  }
  admissionEnabled = true
  if (occupiedRequestId != null) {
    return c.json({ error: 'client_request_id is already owned by another return.', code: 'idempotency_conflict' }, 409)
  }
  // Every return belongs to a sale (owner, 5 Oct 2026): the sale alone says what was bought and paid. A return recorded without one is still read and cancelled.
  if (!requestedSaleId) return c.json(RETURN_SALE_REQUIRED, 400)
  // A request id 'rtb-<exchange return id>_...' marks a TAKE-BACK of that exchange (6.0.966): the cancel of the exchange finds its take-backs by this mark
  // (lib/returnBulkAction.ts withFoundTakeBacks). The server only sets it for what it is: a return of the replacement sale of that completed exchange, with
  // no replacement lines of its own. Anything else with the mark is refused, so an ordinary return can never be mistaken for a take-back.
  if (clientRequestId.startsWith('rtb-')) {
    const exchangeId = Number(/^rtb-(\d{1,12})_/.exec(clientRequestId)?.[1])
    const owner = Number.isSafeInteger(exchangeId) && exchangeId > 0 && !(Array.isArray(body.replacement_items) && body.replacement_items.length)
      ? await db.prepare("SELECT id FROM returns WHERE id=? AND replacement_sale_id=? AND COALESCE(status,'completed')='completed' AND COALESCE(return_scope,'customer')='customer'").get<{ id: number }>([exchangeId, requestedSaleId])
      : undefined
    if (!owner) return c.json({ error: 'This take-back does not belong to that exchange.', code: 'take_back_marker_invalid' }, 400)
    // Cancelling the exchange splits this refund again (planCreditReversals): what it pays back is not known yet.
    if (canonicalIntent.refund_payments !== undefined) return c.json({ error: 'Taking an exchange back names no refund methods.', code: 'return_refund_parts_exchange' }, 400)
  }

  // A money-v1 return with replacement lines is the one-step exchange (owner, 22 Oct 2026). It reads once and writes set-based so a Free
  // invocation can carry it; everything it needs from here on lives in lib/returnExchangeCreate.ts.
  if (canonicalIntent.money_precision_version === 1 && Array.isArray(canonicalIntent.replacement_items) && canonicalIntent.replacement_items.length) {
    return createExchangeReturnV1({
      c, db, user, actorId: authenticatedActorId, body: body as Record<string, any>, intent: canonicalIntent, requestJson, requestDigest,
      saleId: requestedSaleId!, clientRequestId, movementIdFloor: Number(movementIdFloor ?? 0), queryLimit, statementsUsed, callCounting,
      addStatements: (count) => { routeStatements += count }, readReceipt,
    })
  }
  const isMoneyV1 = canonicalIntent.money_precision_version === 1
  let customerReturnV1Plan: Awaited<ReturnType<typeof customerReturnQuotePlanFromDb>> | null = null
  if (isMoneyV1) {
    try {
      customerReturnV1Plan = await customerReturnQuotePlanFromDb(db, requestedSaleId!,
        (canonicalIntent.items as Array<{ sale_item_id: number; quantity: number }>).map(item => ({
          sale_item_id: item.sale_item_id, quantity: item.quantity,
        })))
      if (JSON.stringify(publicCustomerReturnQuote(customerReturnV1Plan.quote)) !== JSON.stringify(canonicalIntent.expected_quote)) {
        return c.json({ error: 'The refund quote changed. Review it before recording the return.',
          code: 'customer_return_quote_stale', action: 'review_required' }, 409)
      }
    } catch (error) {
      if (error instanceof ReturnCreateBudgetError) throw error
      const stockGuard = productStockGuardError(error)
      if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
      if (error instanceof SaleMoneyContractError) {
        return c.json({ error: error.message, code: error.message, action: 'review_required' }, 409)
      }
      throw error
    }
  }

  const reason = String(canonicalIntent.reason)
  let returnItems = body.items
  const replacementInputsRaw = Array.isArray(body.replacement_items) ? body.replacement_items : []
  if (!isMoneyV1) {
    try {
      await assertReturnableItems(db, requestedSaleId, body.items, null, seenSaleRead.sale)
    } catch (error) {
      if (error instanceof ReturnCreateBudgetError) throw error
      const stockGuard = productStockGuardError(error)
      if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
      return c.json({ error: (error as Error).message }, 400)
    }
  }

  // J7: the candidates are read in ONE statement (one bound JSON param), not one probe per candidate.
  const returnNumber = body.return_number?.trim() || await uniqueBusinessDateTimeNumber(
    'RET', async (candidates) => (await db.prepare('SELECT return_number AS hit FROM returns WHERE return_number IN (SELECT value FROM json_each(?))').all<{ hit: string }>([JSON.stringify(candidates)])).map((row) => row.hit),
  )
  type SaleMeta = {
    receipt_number: string | null; customer_id: number | null; customer_name: string | null
    customer_phone: string | null; customer_address: string | null; branch_id: number | null
    branch_name: string | null; exchange_rate: number | null; sale_status: string | null
    status_before_return: string | null; return_state: string | null; delivery_pending?: number | null; write_revision: number
    sale_money_precision_version: number | null
    // Read with the sale, for the debt this return lowers (saleReturnMoneySql).
    return_money_json?: string | null
  }
  let saleMeta: SaleMeta | null = null
  let soldLines: Array<{
    id: number; product_id: number | null; product_name: string | null; quantity: number
    branch_id: number | null; cost_price_usd: number | null; cost_price_khr: number | null
    applied_price_usd: number | null; applied_price_khr: number | null
    returned_quantity?: number | null
  }> = []
  let committedReturnLines: Array<{ sale_item_id: number | null; product_id: number | null; quantity: number }> = []
  if (requestedSaleId) {
    saleMeta = customerReturnV1Plan ? {
      ...customerReturnV1Plan.authority.sale,
      write_revision: Number(customerReturnV1Plan.authority.sale.sale_revision),
      sale_money_precision_version: Number(customerReturnV1Plan.authority.sale.money_precision_version),
    } as SaleMeta : await db.prepare(`SELECT s.receipt_number,s.customer_id,s.customer_name,s.customer_phone,s.customer_address,
      s.branch_id,s.branch_name,s.exchange_rate,s.sale_status,s.status_before_return,s.return_state,s.delivery_pending,
      s.money_precision_version AS sale_money_precision_version,s.money_precision_version,s.calculated_total_usd,
      s.total_usd,s.amount_paid_usd,s.amount_paid_khr,${saleReturnMoneySql('s')},
      COALESCE(v.revision,0) AS write_revision
      FROM sales s LEFT JOIN sale_write_revisions v ON v.sale_id=s.id WHERE s.id=?`)
      .get<SaleMeta>([requestedSaleId]) || null
    if (!saleMeta) return c.json({ error: 'Original sale not found' }, 400)
    if (String(saleMeta.sale_status || 'completed') === 'cancelled') {
      return c.json({ error: 'This sale is cancelled -- un-cancel it before recording a return.' }, 400)
    }
    // Second, write-adjacent lock on the same rule, read from the sale row this
    // handler already loads: no legacy-priced return row is inserted for a v1
    // sale, whatever path reached here.
    if (!isMoneyV1 && Number(saleMeta.sale_money_precision_version) === 1) {
      return c.json({ ...MONEY_PRECISION_REVIEW_NEEDED }, 409)
    }
    soldLines = customerReturnV1Plan ? customerReturnV1Plan.authority.sale_items as typeof soldLines : await db.prepare('SELECT id,product_id,product_name,quantity,branch_id,cost_price_usd,cost_price_khr,applied_price_usd,applied_price_khr,returned_quantity FROM sale_items WHERE sale_id=? ORDER BY id')
      .all<typeof soldLines[number]>([requestedSaleId])
    const soldById = new Map(soldLines.map((line) => [Number(line.id), line]))
    returnItems = body.items.map((item) => {
      const sold = item.sale_item_id ? soldById.get(Number(item.sale_item_id)) : null
      return sold ? {
        ...item,
        product_id: sold.product_id ?? item.product_id,
        product_name: sold.product_name ?? item.product_name,
        branch_id: sold.branch_id ?? item.branch_id,
        cost_price_usd: isMoneyV1 || !canEditAcquisitionCosts(user) ? sold.cost_price_usd : sold.cost_price_usd ?? item.cost_price_usd,
        cost_price_khr: isMoneyV1 || !canEditAcquisitionCosts(user) ? sold.cost_price_khr : sold.cost_price_khr ?? item.cost_price_khr,
      } : item
    })
    committedReturnLines = customerReturnV1Plan ? customerReturnV1Plan.authority.prior_items.map(line => ({
      sale_item_id: line.sale_item_id == null ? null : Number(line.sale_item_id),
      product_id: null, quantity: Number(line.quantity),
    })) : await db.prepare(`SELECT ri.sale_item_id,ri.product_id,ri.quantity
      FROM return_items ri JOIN returns r ON r.id=ri.return_id
      WHERE r.sale_id=? AND COALESCE(r.status,'completed')!='cancelled'
        AND COALESCE(r.return_scope,'customer')='customer' ORDER BY r.id,ri.id`)
      .all<{ sale_item_id: number | null; product_id: number | null; quantity: number }>([requestedSaleId])
    // Only the sales import writes sale_items.returned_quantity, and it writes
    // legacy (v0) sales only, so the v1 authority above never carries it. On
    // the v0 path the imported units are committed returns of their line, for
    // capacity and for the status projection alike.
    if (!customerReturnV1Plan) committedReturnLines = [...committedReturnLines, ...importedReturnLines(soldLines)]
    if (!isMoneyV1) {
      try {
        assertReturnCreateCapacity(soldLines, committedReturnLines, returnItems)
      } catch (error) {
        if (error instanceof ReturnCreateBudgetError) throw error
        const stockGuard = productStockGuardError(error)
        if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
        return c.json({ error: (error as Error).message }, 400)
      }
    }
  }
  // One rate for the return row and its replacement sale. A return against a
  // sale belongs to that sale and books the sale's own rate, never the body's
  // or today's setting (schema default when the old sale has none). A return
  // with no original sale is a new record: the reviewed body rate, else the
  // live setting.
  const returnExchangeRate = saleMeta
    ? positiveRate(saleMeta.exchange_rate) ?? SCHEMA_DEFAULT_EXCHANGE_RATE
    : positiveRate(body.exchange_rate) ?? await liveExchangeRate(db)
  // P4-3: validate every 'damaged' line's tag/disposition BEFORE any write
  // statement is built -- nothing below this point has executed yet, so a
  // 400 here leaves no partial state.
  for (const item of returnItems) {
    if (normalizeStockAction(item) !== 'damaged') continue
    const choice = resolveDamagedReturnChoice(item)
    if (!choice.ok) return c.json({ error: choice.error }, 400)
  }
  let projectedTag: SaleReturnState | null = null
  if (saleMeta) {
    if (isMoneyV1) {
      try {
        projectedTag = projectedReturnStateForReturnCreateV1(soldLines, committedReturnLines, returnItems)
      } catch (error) {
        if (error instanceof ReturnCreateBudgetError) throw error
        const stockGuard = productStockGuardError(error)
        if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
        return c.json({ error: (error as Error).message, code: 'customer_return_quote_stale', action: 'review_required' }, 409)
      }
    } else {
      projectedTag = projectedReturnStateForReturnCreate(soldLines, committedReturnLines, returnItems)
    }
  }
  const beforeSaleStatus = saleMeta ? String(saleMeta.sale_status || 'completed') : null

  // Where the stock (and the refund) of this return lands. A sale recorded at a
  // branch that has since been retired (Old Shop) keeps its branch id and its
  // label, but the units and the refund go to the ACTIVE branch the operator
  // confirmed (X-Branch-Redirect; refused with branch_redirect_required until
  // then) and every new row says so; while every branch is active this is the
  // identity (nothing below changes).
  const recordedBranchId = Number(body.branch_id || saleMeta?.branch_id || replacementInputsRaw[0]?.branch_id) || null
  const namesRefundMethods = canonicalIntent.refund_payments !== undefined
  const branchDirectory = await db.prepare(`SELECT ${BRANCH_EFFECT_COLUMNS_SQL}, ${branchCashShiftColumnsSql()}, (SELECT value FROM settings WHERE key = 'pos_payment_method_kinds') AS method_kinds${namesRefundMethods ? ", (SELECT value FROM settings WHERE key = 'pos_payment_methods') AS methods" : ''} FROM branches`).all<BranchEffectRow & { cash_shift?: string | null; cash_shift_all?: string | null; method_kinds?: string | null; methods?: string | null }>({ shiftUserId: user.id })
  const cashShiftOf = (branch: number | null) => pickCashShiftProbe(branchDirectory, branch)
  const redirectTarget = branchRedirectTarget(c)
  let headerEffect: BranchEffect | null = null
  const itemEffects: Array<BranchEffect | null> = []
  let replacementInputs = replacementInputsRaw
  const movesStock = replacementInputsRaw.length > 0 || returnItems.some((item) => normalizeStockAction(item) !== 'none')
  try {
    try {
      headerEffect = recordedBranchId ? resolveBranchEffect(branchDirectory, recordedBranchId, { sells: replacementInputsRaw.length > 0, target: redirectTarget }) : null
    } catch (error) {
      if (error instanceof ReturnCreateBudgetError) throw error
      const stockGuard = productStockGuardError(error)
      if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
      // A return that moves no stock has nothing to strand on a retired branch no active branch could take. One that
      // pays a refund still asks where the cash leaves (branch_redirect_required) while an active branch exists.
      if (!branchHasNoActiveTarget(error) || movesStock) throw error
    }
    for (const item of returnItems) {
      const recordedItemBranch = Number(item.branch_id || recordedBranchId) || null
      try {
        itemEffects.push(recordedItemBranch ? resolveBranchEffect(branchDirectory, recordedItemBranch, { target: redirectTarget }) : null)
      } catch (error) {
        if (error instanceof ReturnCreateBudgetError) throw error
        const stockGuard = productStockGuardError(error)
        if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
        // A line that moves no stock (stock_action none) has nothing to strand, so it never blocks.
        if (!(error instanceof BranchRetiredNoSuccessorError) || normalizeStockAction(item) !== 'none') throw error
        itemEffects.push(null)
      }
    }
    if (replacementInputsRaw.length) {
      replacementInputs = replacementInputsRaw.map((line) => {
        const effect = resolveBranchEffect(branchDirectory, line.branch_id || recordedBranchId, { sells: true, target: redirectTarget })
        return effect.redirected ? { ...line, branch_id: effect.effectBranchId } : line
      })
    }
  } catch (error) {
    if (error instanceof ReturnCreateBudgetError) throw error
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    const refusal = branchEffectRefusal(error)
    if (refusal) return c.json(refusal, 409)
    throw error
  }
  returnItems = returnItems.map((item, index) => itemEffects[index]?.redirected ? { ...item, branch_id: itemEffects[index]!.effectBranchId } : item)
  const branchId = headerEffect?.redirected ? headerEffect.effectBranchId : recordedBranchId
  const branchRow = branchId ? branchDirectory.find((row) => Number(row.id) === branchId) ?? null : null
  const branch: { id: number; name: string | null; is_active: number | null } | null = branchRow
    ? { id: Number(branchRow.id), name: branchRow.name, is_active: branchRow.is_active == null ? null : Number(branchRow.is_active) }
    : null
  // The label the sale was made under ("Shop", written when it was made), not the retired branch's name today.
  const addressedLabel = (effect: BranchEffect): string | null =>
    (saleMeta && Number(saleMeta.branch_id) === effect.addressedBranchId && saleMeta.branch_name) || effect.addressedName
  const addressedBranchName = headerEffect?.redirected ? addressedLabel(headerEffect) : null
  let branchName = branch?.name || saleMeta?.branch_name || null
  if (replacementInputs.length) {
    if (!branch || Number(branch.is_active || 0) !== 1 || !branchCanSell(branchRow)
      || replacementInputs.some((line) => Number(line.branch_id || branchId) !== branchId)) {
      return c.json({ error: WAREHOUSE_NOT_SELLABLE_ERROR }, 400)
    }
    branchName = branch.name
  }

  type ProductMeta = {
    id: number; name: string; cost_price_usd: number; cost_price_khr: number
    selling_price_usd: number; selling_price_khr: number; updated_at: string | null; is_active: number | null
  }
  const productIds = [...new Set([
    ...returnItems.map((item) => Number(item.product_id)),
    ...replacementInputs.map((item) => Number(item.product_id)),
  ].filter((id) => Number.isSafeInteger(id) && id > 0))]
  const productMap = new Map<number, ProductMeta>()
  if (productIds.length) {
    const rows = await selectInChunks(productIds, 0, (chunk) => db.prepare(`SELECT id,name,cost_price_usd,cost_price_khr,
      selling_price_usd,selling_price_khr,updated_at,is_active FROM products WHERE id IN (${chunk.map(() => '?').join(',')})`).all<ProductMeta>(chunk))
    for (const row of rows) productMap.set(Number(row.id), row)
  }
  try {
    returnItems = returnItems.map(item => ({ ...item, ...fillOmittedReturnCosts(item, requestedSaleId ? soldLines : [...productMap.values()], requestedSaleId ? 'sale' : 'catalog') }))
  } catch (error) {
    if (error instanceof ReturnCreateBudgetError) throw error
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    return c.json({ error: (error as Error).message, code: 'return_cost_source_review_required' }, 409)
  }
  if (replacementInputs.some((input) => Number(productMap.get(Number(input.product_id))?.is_active || 0) !== 1)) {
    return c.json({ error: 'Each replacement line needs an active catalog product' }, 400)
  }
  const replacementLines = replacementInputs.map((input) => {
    const productId = Number(input.product_id)
    const meta = productMap.get(productId)
    const quantity = Number(input.quantity)
    if (!meta || !(quantity > 0)) throw new Error('Each replacement line needs an active product and positive quantity')
    const lineBranchId = Number(input.branch_id || branchId)
    const priceUsd = input.applied_price_usd != null ? toNumber(input.applied_price_usd) : toNumber(meta.selling_price_usd)
    const priceKhr = input.applied_price_khr != null ? toNumber(input.applied_price_khr) : toNumber(meta.selling_price_khr)
    return {
      productId, productName: input.product_name?.trim() || meta.name, branchId: lineBranchId,
      batchId: Number(input.batch_id) > 0 ? Number(input.batch_id) : null, quantity,
      priceUsd, priceKhr, totalUsd: Number((priceUsd * quantity).toFixed(2)), totalKhr: Math.round(priceKhr * quantity),
      unitCostUsd: recordedCost(meta.cost_price_usd), unitCostKhr: recordedCost(meta.cost_price_khr),
    }
  })

  const returnSaleItemIds = returnItems.map((item) => Number(item.sale_item_id)).filter((id) => Number.isSafeInteger(id) && id > 0)
  const saleItemBatchInfo: Map<number, SaleLineInfo> = customerReturnV1Plan
    ? new Map(customerReturnV1Plan.authority.sale_items.filter(line => returnSaleItemIds.includes(Number(line.id))).map(line => [Number(line.id), {
      batch_id: line.batch_id == null ? null : Number(line.batch_id),
      batch_label: line.batch_label == null ? null : String(line.batch_label),
      batch_expiry_date: line.batch_expiry_date == null ? null : String(line.batch_expiry_date),
      applied_price_usd: line.applied_price_usd == null ? null : Number(line.applied_price_usd),
      applied_price_khr: line.applied_price_khr == null ? null : Number(line.applied_price_khr),
      damaged_lot_id: line.damaged_lot_id == null ? null : Number(line.damaged_lot_id),
    }])) : await fetchSaleItemBatchInfo(db, returnSaleItemIds)
  const saleItemAllocations = await fetchSaleItemAllocations(db, returnSaleItemIds)
  // Per returned line, the held lot its units go back into (returnsStock.ts wentBackToDamagedStock); null for every other line.
  const backToDamagedLot = damagedLotsToRefill(returnItems, saleItemBatchInfo)
  if (namesShelfStockToo(returnItems, backToDamagedLot, saleItemAllocations)) return c.json(DAMAGED_STOCK_NO_ROOM, 409)
  const v1QuoteBySaleItem = new Map(customerReturnV1Plan?.quote.items.map(item => [item.sale_item_id, item]) || [])
  // A return against a sale is priced from that sale's own lines, matched the
  // same way the quantity cap matched them: by sale_item_id, else by product_id.
  let refundPrices: Array<{ unitUsd: number; unitKhr: number; fromSaleLine: boolean }>
  try {
    refundPrices = returnItems.map((item) => {
      const exact = v1QuoteBySaleItem.get(Number(item.sale_item_id))
      if (exact) return { unitUsd: exact.applied_price_usd, unitKhr: exact.applied_price_khr, fromSaleLine: true }
      const match = matchRefundSaleLine(soldLines, item)
      return resolveRefundUnitPrice({
        saleLine: match?.line ?? null, matchedBy: match?.matchedBy,
        postedUsd: item.applied_price_usd == null ? null : toNumber(item.applied_price_usd),
        postedKhr: item.applied_price_khr == null ? null : toNumber(item.applied_price_khr),
      })
    })
  } catch (error) {
    if (error instanceof ReturnCreateBudgetError) throw error
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof RefundSaleLineError) return c.json({ error: error.message, code: error.code }, 400)
    throw error
  }
  // A replacement is an exchange plus an optional extra purchase, with no cap on its quantity. Only a caller who may set a
  // price on a sale may price it under the catalog / promotion price; the units a returned unit of the same product covers
  // may sell down to the price the original sale recorded, every other unit may not (lib/returnReplacementPrice.ts).
  // Decided in memory unless a product is posted below its catalog-based floor. The "price it was sold at" is the RECORDED
  // price of the original sale's own lines (recordedSoldLinesForReplacement: each returned unit at the line it came from), never the
  // refund figure above: a return line may post a lower price than the line charged, and a posted 0 must not become the replacement's floor.
  const replacementPrices = await judgeReplacementPrices(db, user, replacementLines.map((line) => {
    const sale = saleMeta ? soldLines : null
    const meta = productMap.get(line.productId)!
    return {
      productId: line.productId, quantity: line.quantity, priceUsd: line.priceUsd, priceKhr: line.priceKhr,
      catalogUsd: toNumber(meta.selling_price_usd), catalogKhr: toNumber(meta.selling_price_khr), costUsd: knownCostUsd(meta, returnExchangeRate),
      returned: recordedSoldLinesForReplacement(sale, returnItems, line.productId, returnExchangeRate),
    }
  }), returnExchangeRate)
  if (replacementPrices.refused) return c.json({ ...RETURN_REPLACEMENT_PRICE_REFUSAL, product_id: replacementPrices.refused.productId }, 403)
  const totalRefundUsd = customerReturnV1Plan?.quote.total_refund_usd
    ?? Number(returnItems.reduce((sum, item, index) => sum + refundPrices[index].unitUsd * Number(item.quantity), 0).toFixed(2))
  const totalRefundKhr = customerReturnV1Plan?.quote.total_refund_khr
    ?? Math.round(returnItems.reduce((sum, item, index) => sum + refundPrices[index].unitKhr * Number(item.quantity), 0))

  // The refund first lowers what the customer still owes (owner, 29 Sep 2026);
  // only the rest is cash, paid in the currency the till chose.
  let refundCurrency: 'USD' | 'KHR' = canonicalIntent.refund_currency === 'KHR' ? 'KHR' : 'USD'
  let owedReductionUsd = 0
  // Finding E (owner, 20 Oct 2026): a replacement on a sale that reads Not Paid
  // is itself Not Paid -- no tender is invented. The return lowers the debt
  // (any part above it is cash below) and the replacement owes its own value,
  // so an even exchange leaves the customer owing what they owed.
  let replacementUnpaid = false
  if (saleMeta) {
    const money = saleReturnMoney({ ...saleMeta, id: requestedSaleId })
    try {
      const plan = planReturnMoney({ sale: money.sale, recompute: [0], returns: [
        ...money.returns.map(row => ({ id: Number(row.id), active: row.status !== 'cancelled', refundUsd: row.total_refund_usd, owedReductionUsd: row.owed_reduction_usd, currency: row.refund_currency })),
        { id: 0, active: true, refundUsd: totalRefundUsd, owedReductionUsd: 0, currency: refundCurrency },
      ] })
      owedReductionUsd = plan.owedReductionUsd.get(0) ?? 0
      replacementUnpaid = plan.saleReadsNotPaid
    } catch (error) {
      if (error instanceof ReturnMoneyError) return c.json({ error: error.message, code: error.code }, 409)
      throw error
    }
  }
  const cashRefundUsd = refundCashUsd(totalRefundUsd, owedReductionUsd)
  // The methods the refund was paid back by (owner, 27 Dec 2026). A page from before names none: all cash in one currency, as it always was.
  const refundRate = customerReturnV1Plan ? Number(customerReturnV1Plan.authority.sale.exchange_rate) : returnExchangeRate
  let refund: CheckedRefund | null = null
  try {
    refund = requestedRefund(canonicalIntent, { dueUsd: cashRefundUsd, rate: refundRate, methods: branchDirectory[0]?.methods, kinds: branchDirectory[0]?.method_kinds })
  } catch (error) {
    if (error instanceof RefundPartsError) return c.json({ error: error.message, code: error.code, params: error.params }, 400)
    throw error
  }
  if (refund) refundCurrency = refund.currency
  // R40 (owner, 27 Nov 2026): cash handed back needs an open shift at the branch the refund leaves from. A return that only lowers a Not Paid debt has no cash share.
  const cashOut = refund ? refund.cash : { usd: cashRefundUsd, khr: 0 }
  const refundShiftRefused = cashOut.usd > 0 || cashOut.khr > 0
    ? cashShiftRefusal({ probe: cashShiftOf(branchId), user, cash: cashOut, branchId: branchId ?? null, direction: 'out' })
    : null
  if (refundShiftRefused) return c.json(refundShiftRefused, 409)
  if (!refund && refundCurrency === 'KHR' && cashRefundUsd > 0 && !(Number(totalRefundKhr) > 0)) {
    return c.json({ error: 'This return has no riel price to refund in riel. Refund it in dollars.', code: 'return_refund_khr_unavailable' }, 400)
  }

  const returnLotPlans: Array<{ splits: Array<{ batchId: number; quantity: number }>; plainQuantity: number }> = []
  for (const [index, item] of returnItems.entries()) {
    const quantity = Number(item.quantity)
    const productId = Number(item.product_id)
    const itemBranchId = Number(item.branch_id || branchId)
    if (backToDamagedLot[index] != null || !productId || !itemBranchId) {
      returnLotPlans.push({ splits: [], plainQuantity: 0 })
      continue
    }
    const plan = planReturnedDates({
      action: normalizeStockAction(item),
      dates: item.sale_item_id ? saleItemAllocations.get(Number(item.sale_item_id)) || [] : [],
      saleLineBatchId: item.sale_item_id ? saleItemBatchInfo.get(Number(item.sale_item_id))?.batch_id ?? null : null,
      operatorBatchId: Number(item.batch_id) > 0 ? Number(item.batch_id) : null,
      quantity,
    })
    if (plan.requiresLotPick) {
      const error = new ReturnLotRequiredError(item.product_name?.trim() || productMap.get(productId)?.name || `product #${productId}`, quantity)
      return c.json({ error: error.message, code: error.code, product_id: productId }, 400)
    }
    returnLotPlans.push({ splits: plan.splits, plainQuantity: plan.plainQuantity })
  }

  // A return redirected to the successor gives its units back to the lot that is
  // there NOW: a lot the consolidation folded into another (same product, same
  // received date) is restocked as that survivor, never as the folded id.
  const lotSurvivors = new Map<string, number>()
  const redirectedEffectIds = [...new Set(itemEffects.filter((effect) => effect?.redirected).map((effect) => effect!.effectBranchId))]
  for (const effectId of redirectedEffectIds) {
    const wanted = returnItems.flatMap((item, index) => itemEffects[index]?.effectBranchId === effectId && itemEffects[index]?.redirected
      ? [...returnLotPlans[index].splits.map((split) => split.batchId), ...(item.sale_item_id ? [saleItemBatchInfo.get(Number(item.sale_item_id))?.batch_id ?? 0] : [])]
      : [])
    for (const [folded, survivor] of await foldedLotSurvivors(db, effectId, wanted)) lotSurvivors.set(`${effectId}:${folded}`, survivor)
  }
  const effectiveBatchId = (index: number, batchId: number | null): number | null => {
    const effect = itemEffects[index]
    return batchId != null && effect?.redirected ? lotSurvivors.get(`${effect.effectBranchId}:${batchId}`) ?? batchId : batchId
  }
  if (lotSurvivors.size) {
    for (const [index, plan] of returnLotPlans.entries()) {
      const merged = new Map<number, number>()
      for (const split of plan.splits) {
        const batchId = effectiveBatchId(index, split.batchId)!
        merged.set(batchId, (merged.get(batchId) || 0) + split.quantity)
      }
      returnLotPlans[index] = { splits: [...merged].map(([batchId, quantity]) => ({ batchId, quantity })), plainQuantity: plan.plainQuantity }
    }
  }

  type LotTake = { batchId: number; lotCode: string | null; expiryDate: string | null; quantity: number }
  const replacementFifoTakes = new Map<number, LotTake[]>()
  const replacementExplicitTakes = new Map<number, LotTake[]>()
  const fifoLots = await readFifoLotAvailabilityForCart(db, replacementLines
    .filter((line) => line.batchId == null)
    .map((line) => ({ productId: line.productId, branchId: line.branchId })))
  for (const [index, line] of replacementLines.entries()) {
    if (line.batchId != null) continue
    const lots = fifoLots.get(`${line.productId}:${line.branchId}`) || []
    const { takes, uncovered } = allocateAcrossLots(lots, line.quantity)
    if (uncovered > 0 && takes.length > 0) {
      return c.json({
        error: `Not enough lot stock to hand out ${line.quantity} of "${line.productName}": tracked lots cover only ${line.quantity - uncovered}.`,
        code: 'replacement_lot_shortfall',
      }, 409)
    }
    replacementFifoTakes.set(index, takes.map((take) => {
      const lot = lots.find((candidate) => candidate.batchId === take.batchId)
      return { ...take, lotCode: lot?.lotCode ?? null, expiryDate: lot?.expiryDate ?? null }
    }))
    for (const take of takes) {
      const lot = lots.find((candidate) => candidate.batchId === take.batchId)
      if (lot) lot.available -= take.quantity
    }
  }
  // Perf-2: this used to run one product_batches SELECT per replacement
  // line with an explicit batch chosen. Read every explicit batch id once
  // (IN-chunked for D1's bound-param cap) and re-check id+variant_product_id
  // in JS -- same match, same 'does not belong to this replacement product'
  // refusal, one or a handful of round trips instead of one per line.
  const explicitBatchIds = [...new Set(replacementLines
    .filter((line) => line.batchId != null)
    .map((line) => line.batchId as number))]
  const explicitLotById = new Map<number, { lot_code: string | null; expiry_date: string | null; variant_product_id: number }>()
  if (explicitBatchIds.length) {
    const rows = await selectInChunks(explicitBatchIds, 0, (chunk) => db.prepare(
      `SELECT id,lot_code,expiry_date,variant_product_id FROM product_batches WHERE id IN (${chunk.map(() => '?').join(',')}) AND is_active=1`,
    ).all<{ id: number; lot_code: string | null; expiry_date: string | null; variant_product_id: number }>(chunk))
    for (const row of rows) explicitLotById.set(Number(row.id), row)
  }
  for (const [index, line] of replacementLines.entries()) {
    if (line.batchId == null) continue
    const lot = explicitLotById.get(line.batchId)
    if (!lot || Number(lot.variant_product_id) !== line.productId) {
      return c.json({ error: 'Selected received date does not belong to this replacement product' }, 400)
    }
    replacementExplicitTakes.set(index, [{ batchId: line.batchId, lotCode: lot.lot_code, expiryDate: lot.expiry_date, quantity: line.quantity }])
  }

  const occurredAt = new Date().toISOString()
  const receiptId = crypto.randomUUID()
  const operationId = crypto.randomUUID()
  const replacementIdentityDigest = await sha256Hex(`${authenticatedActorId}:${clientRequestId}`)
  const replacementClientRequestId = `return-replacement:${replacementIdentityDigest}`
  let replacementReceiptNumber: string | null = null
  let replacementCreationSnapshot: string | null = null
  let replacementTotals: ReturnType<typeof computeSaleTotals> | null = null
  let replacementNotice: Parameters<typeof formatSaleTelegramLines>[0] | null = null
  let replacementCustomerId: number | null = null
  let replacementCustomerName: string | null = null
  let replacementCustomerPhone: string | null = null
  let replacementCustomerAddress: string | null = null
  let replacementMembershipNumber: string | null = null
  let replacementCustomerGuard: {
    customer_id: number; exists: number; is_anonymous: number; membership_number: string
  } | null = null
  const replacementPaymentMethod = replacementUnpaid ? null : String(body.replacement_payment_method || '').trim() || DEFAULT_REPLACEMENT_PAYMENT_METHOD
  const replacementStatus = replacementUnpaid ? 'awaiting_payment' : 'completed'
  if (replacementLines.length) {
    replacementReceiptNumber = await uniqueBusinessDateTimeNumber('', async (candidates) => (await db.prepare('SELECT receipt_number AS hit FROM sales WHERE receipt_number IN (SELECT value FROM json_each(?))').all<{ hit: string }>([JSON.stringify(candidates)])).map((row) => row.hit))
    const subtotalUsd = Number(replacementLines.reduce((sum, line) => sum + line.totalUsd, 0).toFixed(2))
    const exchangeRate = returnExchangeRate
    replacementTotals = computeSaleTotals({
      subtotalUsd, discountUsd: 0, membershipDiscountUsd: 0, taxUsd: 0, deliveryFeeUsd: 0,
      deliveryFeePaidBy: 'customer', isDelivery: false, exchangeRate,
      rawAmountPaidUsd: replacementUnpaid ? 0 : subtotalUsd, rawAmountPaidKhr: 0,
    })
    const candidateCustomerId = Number(body.customer_id || saleMeta?.customer_id) || null
    const candidateCustomer = candidateCustomerId
      ? await db.prepare('SELECT id,membership_number,is_anonymous,name,phone,address FROM customers WHERE id=?')
        .get<{ id: number; membership_number: string | null; is_anonymous: number | null; name: string | null; phone: string | null; address: string | null }>([candidateCustomerId])
      : null
    if (candidateCustomerId) {
      replacementCustomerGuard = {
        customer_id: candidateCustomerId, exists: candidateCustomer ? 1 : 0,
        is_anonymous: Number(candidateCustomer?.is_anonymous || 0),
        membership_number: candidateCustomer?.membership_number || '',
      }
    }
    const candidateIsAnonymous = isAnonymousCustomer(candidateCustomer)
    replacementCustomerId = candidateCustomer && !candidateIsAnonymous ? candidateCustomerId : null
    // The replacement sale is made today: it takes the customer's present details, and the old sale's own only when that sale has no customer.
    replacementCustomerName = candidateIsAnonymous ? null : candidateCustomer?.name || body.customer_name || saleMeta?.customer_name || null
    replacementCustomerPhone = candidateIsAnonymous ? null : (candidateCustomer ? candidateCustomer.phone : saleMeta?.customer_phone) || null
    replacementCustomerAddress = candidateIsAnonymous ? null : contactDisplayAddress(candidateCustomer ? candidateCustomer.address : saleMeta?.customer_address) || null
    replacementMembershipNumber = candidateCustomer && !candidateIsAnonymous ? candidateCustomer.membership_number || null : null
    const paymentDetails = replacementPaymentMethod && subtotalUsd > 0 ? [{ method: replacementPaymentMethod, amount_usd: subtotalUsd, amount_khr: 0 }] : []
    const replacementShiftRefused = cashShiftRefusal({
      probe: cashShiftOf(branchId), user, cash: replacementCashTaken(paymentDetails, branchDirectory[0]?.method_kinds), branchId: branchId ?? null,
    })
    if (replacementShiftRefused) return c.json(replacementShiftRefused, 409)
    replacementCreationSnapshot = buildSaleCreationSnapshot({
      origin: 'return_replacement', recordedAt: occurredAt, saleAt: occurredAt,
      receiptNumber: replacementReceiptNumber, actor: user, cashierId: authenticatedActorId,
      cashierName: actorSnapshot(user), saleStatus: replacementStatus,
      items: replacementLines.map((line) => ({ product_id: line.productId, product_name: line.productName, quantity: line.quantity, applied_price_usd: line.priceUsd, total_usd: line.totalUsd })),
      totalUsd: replacementTotals.totalUsd, paymentMethod: replacementPaymentMethod, paymentDetails,
      amountPaidUsd: replacementTotals.amountPaidUsd, amountPaidKhr: replacementTotals.amountPaidKhr,
      changeUsd: 0, changeKhr: 0, isDelivery: false, deliveryFeeUsd: 0, noOpenShift: noShiftOpen(cashShiftOf(branchId)),
      customerSnapshot: replacementCustomerId || String(replacementCustomerName || '').trim() ? { id: replacementCustomerId, name: replacementCustomerName } : null,
      membershipSnapshot: replacementMembershipNumber ? { number: replacementMembershipNumber, discountUsd: 0, discountKhr: 0, pointsRedeemed: 0 } : null,
    })
    replacementNotice = {
      status: replacementStatus, createdAt: occurredAt, receiptNumber: replacementReceiptNumber,
      cashier: actorSnapshot(user), customer: replacementCustomerName, phone: replacementCustomerPhone,
      branch: branchName, items: replacementLines.map((line) => ({ name: line.productName, quantity: line.quantity, unitPriceUsd: line.priceUsd, basePriceUsd: null, lineTotalUsd: line.totalUsd })),
      exchangeRate, isDelivery: false, deliveryFeeUsd: 0, deliveryPaidBy: null, driver: null,
      subtotalUsd, discountUsd: 0, taxUsd: 0, totalUsd: replacementTotals.totalUsd,
      totalKhr: replacementTotals.totalKhr, paidUsd: replacementTotals.amountPaidUsd,
      paidKhr: replacementTotals.amountPaidKhr, changeUsd: 0, changeKhr: 0, paymentMethod: replacementPaymentMethod,
    }
  }

  const pairKey = (productId: number, branch: number) => `${productId}:${branch}`
  const branchDeltas = new Map<string, { product_id: number; branch_id: number; delta: number }>()
  const batchDeltas = new Map<string, { batch_id: number; product_id: number; branch_id: number; delta: number; requires_active: number }>()
  const addBranchDelta = (productId: number, lineBranchId: number, delta: number) => {
    const key = pairKey(productId, lineBranchId)
    const current = branchDeltas.get(key) || { product_id: productId, branch_id: lineBranchId, delta: 0 }
    current.delta += delta
    branchDeltas.set(key, current)
  }
  const addBatchDelta = (batchId: number, productId: number, lineBranchId: number, delta: number, requiresActive = false) => {
    const key = `${batchId}:${lineBranchId}`
    const current = batchDeltas.get(key) || { batch_id: batchId, product_id: productId, branch_id: lineBranchId, delta: 0, requires_active: 0 }
    current.delta += delta
    if (requiresActive) current.requires_active = 1
    batchDeltas.set(key, current)
  }
  for (const [index, item] of returnItems.entries()) {
    if (normalizeStockAction(item) !== 'restock' || backToDamagedLot[index] != null || !item.product_id || !(item.branch_id || branchId)) continue
    const productId = Number(item.product_id); const lineBranchId = Number(item.branch_id || branchId); const quantity = Number(item.quantity)
    addBranchDelta(productId, lineBranchId, quantity)
    for (const split of returnLotPlans[index].splits) addBatchDelta(split.batchId, productId, lineBranchId, split.quantity)
  }
  for (const [index, line] of replacementLines.entries()) {
    addBranchDelta(line.productId, line.branchId, -line.quantity)
    for (const take of [...(replacementFifoTakes.get(index) || []), ...(replacementExplicitTakes.get(index) || [])]) {
      addBatchDelta(take.batchId, line.productId, line.branchId, -take.quantity, true)
    }
  }
  const branchDeltaEntries = [...branchDeltas.values()]
  const batchDeltaEntries = [...batchDeltas.values()]
  const snapshotPairs = JSON.stringify({ branches: branchDeltaEntries, batches: batchDeltaEntries })
  if (new TextEncoder().encode(snapshotPairs).byteLength > RETURN_CREATE_REQUEST_BYTES) throw new ReturnCreateBudgetError()
  const snapshotRows = await db.prepare(`SELECT 'branch' AS kind,CAST(j.key AS INTEGER) AS ordinal,
      COALESCE((SELECT quantity FROM branch_stock WHERE product_id=json_extract(j.value,'$.product_id')
        AND branch_id=json_extract(j.value,'$.branch_id')),0) AS quantity,
      NULL AS product_id,NULL AS is_active,NULL AS lot_code,NULL AS expiry_date
    FROM json_each(@pairs,'$.branches') j
    UNION ALL
    SELECT 'batch',CAST(j.key AS INTEGER),COALESCE(bbs.quantity,0),pb.variant_product_id,pb.is_active,pb.lot_code,pb.expiry_date
    FROM json_each(@pairs,'$.batches') j
    LEFT JOIN product_batches pb ON pb.id=json_extract(j.value,'$.batch_id')
    LEFT JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id AND bbs.branch_id=json_extract(j.value,'$.branch_id')`)
    .all<{ kind: string; ordinal: number; quantity: number; product_id: number | null; is_active: number | null; lot_code: string | null; expiry_date: string | null }>({ pairs: snapshotPairs })
  const branchRows = new Map(snapshotRows.filter(row => row.kind === 'branch').map(row => [row.ordinal, row]))
  const batchRows = new Map(snapshotRows.filter(row => row.kind === 'batch').map(row => [row.ordinal, row]))
  const branchSnapshots = branchDeltaEntries.map((value, index) => {
    const row = branchRows.get(index)
    return { ...value, before: Number(row?.quantity) || 0, after: (Number(row?.quantity) || 0) + value.delta }
  })
  const batchSnapshots = []
  for (let index = 0; index < batchDeltaEntries.length; index += 1) {
    const value = batchDeltaEntries[index]
    const row = batchRows.get(index)
    if (!row || Number(row.product_id) !== value.product_id || (value.requires_active === 1 && Number(row.is_active) !== 1)) {
      const stranded = value.requires_active === 1 ? null : await strandedDateRefusal(db, [{ source: null, receipt: null, products: [value.product_id], dates: [value.batch_id] }])
      if (stranded) return c.json(productStockGuardAnswer(stranded), 409)
      return c.json({ error: 'A selected received date is no longer active for this product', code: 'write_conflict' }, 409)
    }
    const before = Number(row.quantity) || 0
    if (before + value.delta < 0) return c.json({ error: 'Replacement stock changed. Reload and try again.', code: 'write_conflict' }, 409)
    batchSnapshots.push({
      ...value, is_active: Number(row.is_active), lot_code: row.lot_code || '', expiry_date: row.expiry_date || '',
      before, after: before + value.delta,
    })
  }
  if (branchSnapshots.some((row) => row.after < 0)) {
    return c.json({ error: 'Replacement stock changed. Reload and try again.', code: 'write_conflict' }, 409)
  }

  const guardState = {
    sale: saleMeta ? { id: requestedSaleId, revision: saleMeta.write_revision, status: beforeSaleStatus, status_before_return: saleMeta.status_before_return || '' } : null,
    branch: branch ? { id: branch.id, name: branch.name || '', is_active: Number(branch.is_active || 0) } : null,
    products: productIds.map((id) => {
      const product = productMap.get(id)
      return {
        id, updated_at: product?.updated_at || '', name: product?.name || '', is_active: Number(product?.is_active || 0),
        requires_active: replacementLines.some((line) => line.productId === id) ? 1 : 0,
        cost_price_usd: recordedCost(product?.cost_price_usd), cost_price_khr: recordedCost(product?.cost_price_khr),
        selling_price_usd: Number(product?.selling_price_usd) || 0, selling_price_khr: Number(product?.selling_price_khr) || 0,
      }
    }),
    customer: replacementCustomerGuard,
    branch_stock: branchSnapshots,
    batch_stock: batchSnapshots,
  }
  const guardJson = JSON.stringify(guardState)
  // Every redirected pair is re-proved inside the commit: the landing branch is still active with no successor
  // of its own and the addressed branch still points at it.
  const effectGuards = branchEffectGuards([headerEffect, ...itemEffects].filter((effect): effect is BranchEffect => !!effect), replacementInputs.length > 0)
  const commonGuardParams = {
    guardJson, receiptId, actorId: authenticatedActorId, requestId: clientRequestId,
    requestDigest, returnNumber, replacementClientRequestId,
    replacementReceiptNumber,
    customerReturnAuthorityJson: customerReturnV1Plan?.authority_json ?? null,
    ...(effectGuards.length ? { effectsJson: JSON.stringify(effectGuards) } : {}),
    ...(customerReturnV1Plan?.lineage.params ?? {}),
  }
  const precondition = returnCreatePreconditionSql({
    authorityPredicate: customerReturnAuthorityPredicate(),
    lineageCondition: customerReturnV1Plan?.lineage.condition ?? '1=1',
    effectGuardPredicate: effectGuards.length ? branchEffectGuardPredicate('@effectsJson') : null,
  })
  const statements: Array<{ sql: string; params: Record<string, unknown> }> = [
    ...(customerReturnV1Plan ? customerReturnSnapshotGuardStatements(operationId, Number(customerReturnV1Plan.authority.sale.id), customerReturnV1Plan.snapshot_rows) : []),
    returnCreateGuardStatement(operationId, 'precondition', precondition, commonGuardParams),
  ]
  const returnIdExpression = returnCreateIdSql()
  const replacementSaleExpression = replacementSaleIdSql()
  statements.push({
    sql: `INSERT INTO returns(
      return_number,client_request_id,sale_id,receipt_number,cashier_id,cashier_name,
      customer_id,customer_name,branch_id,branch_name,return_scope,reason,return_type,
      notes,total_refund_usd,total_refund_khr,exchange_rate,status,search_normalized,
      money_precision_version,calculated_refund_usd,rounding_adjustment_usd,refund_currency,owed_reduction_usd${addressedBranchName ? ',addressed_branch_name' : ''}${refundColumnList(refund)}
    ) VALUES(
      @return_number,@returnClientRequestId,@sale_id,@receipt_number,@cashier_id,@cashier_name,
      @customer_id,@customer_name,@branch_id,@branch_name,'customer',@reason,@return_type,
      @notes,@total_refund_usd,@total_refund_khr,@exchange_rate,'completed',@search_normalized,
      @money_precision_version,@calculated_refund_usd,@rounding_adjustment_usd,@refund_currency,@owed_reduction_usd${addressedBranchName ? ',@addressed_branch_name' : ''}${refundValueList(refund)}
    )`,
    params: {
      return_number: returnNumber, returnClientRequestId: clientRequestId, sale_id: requestedSaleId,
      receipt_number: body.receipt_number || saleMeta?.receipt_number || null,
      cashier_id: authenticatedActorId, cashier_name: actorSnapshot(user),
      customer_id: body.customer_id || saleMeta?.customer_id || null,
      customer_name: body.customer_name || saleMeta?.customer_name || null,
      branch_id: branchId, branch_name: branchName, reason,
      // The branch the sale was made at, when the stock went to its successor: the sale keeps its own
      // branch_id and label; this return records where the units really went AND what it was addressed to.
      ...(addressedBranchName ? { addressed_branch_name: addressedBranchName } : {}),
      return_type: String(canonicalIntent.return_type), notes: canonicalIntent.notes,
      total_refund_usd: totalRefundUsd, total_refund_khr: totalRefundKhr,
      refund_currency: refundCurrency, owed_reduction_usd: owedReductionUsd, ...refund?.columns,
      exchange_rate: refundRate,
      money_precision_version: isMoneyV1 ? 1 : 0,
      calculated_refund_usd: customerReturnV1Plan?.quote.calculated_refund_usd ?? null,
      rounding_adjustment_usd: customerReturnV1Plan?.quote.rounding_adjustment_usd ?? 0,
      search_normalized: normalizeSearchText([
        returnNumber, body.receipt_number || saleMeta?.receipt_number, actorSnapshot(user),
        body.customer_name || saleMeta?.customer_name, branchName, reason, canonicalIntent.return_type, canonicalIntent.notes,
      ].filter(Boolean).join(' ')),
    },
  })

  if (replacementLines.length && replacementTotals && replacementReceiptNumber) {
    const subtotalUsd = Number(replacementLines.reduce((sum, line) => sum + line.totalUsd, 0).toFixed(2))
    const exchangeRate = returnExchangeRate
    const originalReceipt = body.receipt_number || saleMeta?.receipt_number || null
    const note = `Replacement for return ${returnNumber}${originalReceipt ? ` / receipt ${originalReceipt}` : ''}`
    const paymentDetails = replacementPaymentMethod && subtotalUsd > 0 ? [{ method: replacementPaymentMethod, amount_usd: subtotalUsd, amount_khr: 0 }] : []
    statements.push({
      sql: `INSERT INTO sales(
        receipt_number,client_request_id,cashier_id,cashier_name,branch_id,branch_name,
        customer_id,customer_name,customer_phone,customer_address,payment_method,payment_details,
        payment_currency,exchange_rate,subtotal_usd,subtotal_khr,discount_usd,discount_khr,tax_usd,tax_khr,
        total_usd,total_khr,amount_paid_usd,amount_paid_khr,change_usd,change_khr,
        membership_discount_usd,membership_discount_khr,membership_points_redeemed,is_delivery,
        loyalty_accrual,sale_status,notes,items,search_normalized,source_return_id,creation_snapshot_json,updated_at
      ) VALUES(
        @receipt_number,@replacementClientRequestId,@cashier_id,@cashier_name,@branch_id,@branch_name,
        @customer_id,@customer_name,@customer_phone,@customer_address,@payment_method,@payment_details,
        'USD',@exchange_rate,@subtotal_usd,@subtotal_khr,0,0,0,0,@total_usd,@total_khr,@amount_paid_usd,
        @amount_paid_khr,0,0,0,0,0,0,${loyaltyAccrualSql()},@sale_status,@notes,@items,@search_normalized,
        ${returnIdExpression},@creation_snapshot_json,@occurredAt
      )`,
      params: {
        receipt_number: replacementReceiptNumber, replacementClientRequestId,
        cashier_id: authenticatedActorId, cashier_name: actorSnapshot(user), branch_id: branchId, branch_name: branchName,
        customer_id: replacementCustomerId,
        customer_name: replacementCustomerName,
        customer_phone: replacementCustomerPhone,
        customer_address: replacementCustomerAddress,
        payment_method: replacementPaymentMethod, payment_details: JSON.stringify(paymentDetails), exchange_rate: exchangeRate,
        subtotal_usd: subtotalUsd, subtotal_khr: replacementTotals.totalKhr,
        total_usd: replacementTotals.totalUsd, total_khr: replacementTotals.totalKhr,
        amount_paid_usd: replacementTotals.amountPaidUsd, amount_paid_khr: replacementTotals.amountPaidKhr,
        sale_status: replacementStatus, notes: note, occurredAt, creation_snapshot_json: replacementCreationSnapshot,
        items: JSON.stringify(replacementLines.map((line) => ({
          product_id: line.productId, product_name: line.productName, quantity: line.quantity,
          applied_price_usd: line.priceUsd, applied_price_khr: line.priceKhr,
          total_usd: line.totalUsd, total_khr: line.totalKhr, branch_id: line.branchId, batch_id: line.batchId,
        }))),
        search_normalized: normalizeSearchText([
          replacementReceiptNumber, returnNumber, originalReceipt, actorSnapshot(user),
          replacementCustomerName, branchName, ...replacementLines.map((line) => line.productName),
        ].filter(Boolean).join(' ')),
        returnClientRequestId: clientRequestId,
      },
    })
    statements.push({
      sql: `UPDATE returns SET replacement_sale_id=${replacementSaleExpression},updated_at=@occurredAt
            WHERE id=${returnIdExpression}`,
      params: { replacementClientRequestId, returnClientRequestId: clientRequestId, occurredAt },
    })
  }

  const touchedProducts = new Set<number>()
  let returnAllocationCount = 0
  let movementCount = 0
  for (const [index, item] of returnItems.entries()) {
    const quantity = Number(item.quantity)
    const productId = Number(item.product_id) || null
    const itemBranchId = Number(item.branch_id || branchId) || null
    const productName = item.product_name?.trim() || (productId ? productMap.get(productId)?.name : null) || null
    const stockAction = normalizeStockAction(item)
    const unitCostUsd = item.cost_price_usd == null ? null : Number(item.cost_price_usd)
    const unitCostKhr = item.cost_price_khr == null ? null : Number(item.cost_price_khr)
    const plan = returnLotPlans[index] || { splits: [], plainQuantity: 0 }
    const returnReceivedDate = new Date(Date.parse(occurredAt) + 7 * 60 * 60 * 1000).toISOString().slice(0, 10)
    const fallbackReceive = stockAction === 'restock' && plan.plainQuantity > 0 && productId && itemBranchId ? planReceiveBatchStock({
      productId, branchId: itemBranchId, quantity: plan.plainQuantity, receivedDate: returnReceivedDate,
      provenanceKey: `return:${clientRequestId}:${index}`, notes: 'Received from customer return; original received date unavailable',
    }) : null
    const fallbackParams = fallbackReceive ? { returnBatchKey: fallbackReceive.batchKey } : {}
    const fallbackBatchSql = '(SELECT id FROM product_batches WHERE variant_product_id=@product_id AND batch_key=@returnBatchKey)'
    const recordedBatchSql = fallbackReceive && !plan.splits.length ? fallbackBatchSql : '@batch_id'
    const heldLotId = backToDamagedLot[index]
    const toShelf = stockAction === 'restock' && heldLotId == null
    const lineRedirect = itemEffects[index]?.redirected ? itemEffects[index] : null
    const backReason = `Return: ${reason}${lineRedirect ? ` (sale at ${addressedLabel(lineRedirect)})` : ''}`
    if (heldLotId != null && productId && itemBranchId) {
      statements.push(...soldDamagedLotStatements({
        lotId: heldLotId, productId, productName, branchId: itemBranchId, quantity, reason: backReason,
        reference: { sql: returnIdExpression, params: { returnClientRequestId: clientRequestId } }, userId: authenticatedActorId, userName: actorSnapshot(user),
        ...(lineRedirect ? { effect: { branchName: lineRedirect.effectName, addressedName: addressedLabel(lineRedirect) } } : {}),
      }) as Array<{ sql: string; params: Record<string, unknown> }>)
      movementCount += 1
    }
    if (toShelf && productId && itemBranchId) {
      for (const split of plan.splits) {
        statements.push(...backToReceivedDateStatements({ productId, branchId: itemBranchId, batchId: split.batchId, quantity: split.quantity }) as typeof statements)
      }
      if (fallbackReceive) statements.push(...fallbackReceive.statements.map((statement) => ({ sql: statement.sql, params: statement.params as Record<string, unknown> })))
      touchedProducts.add(productId)
    }
    const originalBatchId = effectiveBatchId(index, item.sale_item_id ? saleItemBatchInfo.get(Number(item.sale_item_id))?.batch_id ?? null : null)
    if (stockAction === 'damaged' && productId && itemBranchId) {
      // Already 400'd above (resolveDamagedReturnChoice) if this were invalid.
      const choice = resolveDamagedReturnChoice(item)
      if (choice.ok) for (const part of damagedReturnParts(plan, originalBatchId, quantity)) {
        const damagedStatements = planDamagedReturnLine({
          productId, productName, branchId: itemBranchId, batchId: part.batchId,
          returnIdSql: returnIdExpression, quantity: part.quantity, reason,
          userId: authenticatedActorId, userName: actorSnapshot(user),
          tag: choice.tag, disposition: choice.disposition,
          unitCostUsd, unitCostKhr,
        })
        statements.push(...damagedStatements.map((statement) => ({
          sql: statement.sql,
          params: { ...(statement.params as Record<string, unknown>), returnClientRequestId: clientRequestId },
        })))
        movementCount += choice.disposition === 'remove' ? 2 : 1
      }
    }
    const splits = plan.splits
    const recordedBatchId = toShelf && splits.length === 1 && splits[0].quantity === quantity ? splits[0].batchId : null
    const refund = refundPrices[index]
    const exactRefund = v1QuoteBySaleItem.get(Number(item.sale_item_id))
    statements.push({
      sql: `INSERT INTO return_items(return_id,sale_item_id,product_id,product_name,quantity,applied_price_usd,applied_price_khr,
        cost_price_usd,cost_price_khr,total_usd,total_khr,return_to_stock,stock_action,branch_id,batch_id,refund_snapshot_json)
        VALUES(${returnIdExpression},@sale_item_id,@product_id,@product_name,@quantity,@applied_price_usd,@applied_price_khr,
        @cost_price_usd,@cost_price_khr,@total_usd,@total_khr,@return_to_stock,@stock_action,@branch_id,${recordedBatchSql},@refund_snapshot_json)`,
      params: {
        returnClientRequestId: clientRequestId, sale_item_id: item.sale_item_id || null, product_id: productId,
        product_name: productName, quantity, applied_price_usd: refund.unitUsd, applied_price_khr: refund.unitKhr,
        cost_price_usd: unitCostUsd, cost_price_khr: unitCostKhr,
        total_usd: exactRefund?.total_usd ?? Number((refund.unitUsd * quantity).toFixed(2)),
        total_khr: exactRefund?.total_khr ?? Math.round(refund.unitKhr * quantity),
        refund_snapshot_json: exactRefund?.refund_snapshot_json ?? null,
        return_to_stock: toShelf ? 1 : 0, stock_action: stockAction,
        branch_id: itemBranchId, batch_id: recordedBatchId, ...fallbackParams,
      },
    })
    for (const split of splits) {
      statements.push({
        sql: `INSERT INTO return_item_batch_allocations(return_item_id,sale_item_id,batch_id,branch_id,quantity)
          VALUES((SELECT id FROM return_items WHERE return_id=${returnIdExpression} ORDER BY id DESC LIMIT 1),
            @sale_item_id,@batch_id,@branch_id,@quantity)`,
        params: { returnClientRequestId: clientRequestId, sale_item_id: item.sale_item_id || null, batch_id: split.batchId, branch_id: itemBranchId, quantity: split.quantity },
      })
      returnAllocationCount += 1
    }
    if (fallbackReceive) {
      statements.push({
        sql: `INSERT INTO return_item_batch_allocations(return_item_id,sale_item_id,batch_id,branch_id,quantity)
          VALUES((SELECT id FROM return_items WHERE return_id=${returnIdExpression} ORDER BY id DESC LIMIT 1),
            @sale_item_id,${fallbackBatchSql},@branch_id,@quantity)`,
        params: { returnClientRequestId: clientRequestId, sale_item_id: item.sale_item_id || null,
          product_id: productId, branch_id: itemBranchId, quantity: plan.plainQuantity, ...fallbackParams },
      })
      returnAllocationCount += 1
    }
    if (toShelf && productId && itemBranchId) {
      // Stock that went to the successor of the branch the sale was made at: the movement names the branch it
      // really landed on and the label it was addressed to (the sale itself is never relabelled).
      const redirect = lineRedirect
      statements.push({
        sql: `INSERT INTO inventory_movements(product_id,product_name,branch_id${redirect ? ',branch_name,addressed_branch_name' : ''},movement_type,quantity,unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr,reason,reference_id,user_id,user_name,batch_id)
          VALUES(@product_id,@product_name,@branch_id${redirect ? ',@branch_name,@addressed_branch_name' : ''},'return',@quantity,@unit_cost_usd,@unit_cost_khr,ROUND(@unit_cost_usd*ABS(@quantity),4),ROUND(@unit_cost_khr*ABS(@quantity),4),@reason,${returnIdExpression},@user_id,@user_name,${recordedBatchSql})`,
        params: {
          returnClientRequestId: clientRequestId, product_id: productId, product_name: productName, branch_id: itemBranchId,
          ...(redirect ? { branch_name: redirect.effectName, addressed_branch_name: addressedLabel(redirect) } : {}),
          quantity, unit_cost_usd: unitCostUsd, unit_cost_khr: unitCostKhr,
          reason: backReason, user_id: authenticatedActorId, user_name: actorSnapshot(user), batch_id: recordedBatchId, ...fallbackParams,
        },
      })
      movementCount += 1
    }
  }

  let saleAllocationCount = 0
  for (const [index, line] of replacementLines.entries()) {
    const replacementPlan = planReplacementStock({
      ...line, returnIdSql: returnIdExpression, returnNumber,
      userId: authenticatedActorId, userName: actorSnapshot(user),
    })
    statements.push(...replacementPlan.statements.map((statement) => ({
      sql: statement.sql,
      params: { ...(statement.params as Record<string, unknown>), returnClientRequestId: clientRequestId },
    })))
    movementCount += 1
    for (const take of replacementFifoTakes.get(index) || []) {
      const decrement = decrementBatchStockStrictStatement(take.batchId, line.branchId, take.quantity)
      statements.push({ sql: decrement.sql, params: decrement.params })
    }
    const takes = [...(replacementFifoTakes.get(index) || []), ...(replacementExplicitTakes.get(index) || [])]
    const recordedBatchId = takes.length === 1 && takes[0].quantity === line.quantity ? takes[0].batchId : null
    statements.push({
      sql: `INSERT INTO sale_items(sale_id,product_id,product_name,quantity,applied_price_usd,applied_price_khr,
        cost_price_usd,cost_price_khr,total_usd,total_khr,branch_id,price_mode,base_price_usd,base_price_khr,batch_id)
        VALUES(${replacementSaleExpression},@product_id,@product_name,@quantity,@applied_price_usd,@applied_price_khr,
        @cost_price_usd,@cost_price_khr,@total_usd,@total_khr,@branch_id,'selling',@base_price_usd,@base_price_khr,@batch_id)`,
      params: {
        replacementClientRequestId, product_id: line.productId, product_name: line.productName, quantity: line.quantity,
        applied_price_usd: line.priceUsd, applied_price_khr: line.priceKhr,
        cost_price_usd: line.unitCostUsd, cost_price_khr: line.unitCostKhr,
        total_usd: line.totalUsd, total_khr: line.totalKhr, branch_id: line.branchId,
        base_price_usd: line.priceUsd, base_price_khr: line.priceKhr, batch_id: recordedBatchId,
      },
    })
    statements.push({
      sql: `INSERT INTO return_replacement_items(return_id,sale_item_id,product_id,product_name,branch_id,batch_id,quantity,applied_price_usd,applied_price_khr,total_usd,total_khr)
        VALUES(${returnIdExpression},(SELECT id FROM sale_items WHERE sale_id=${replacementSaleExpression} ORDER BY id DESC LIMIT 1),
          @product_id,@product_name,@branch_id,@batch_id,@quantity,@applied_price_usd,@applied_price_khr,@total_usd,@total_khr)`,
      params: {
        returnClientRequestId: clientRequestId, replacementClientRequestId,
        product_id: line.productId, product_name: line.productName, branch_id: line.branchId, batch_id: line.batchId,
        quantity: line.quantity, applied_price_usd: line.priceUsd, applied_price_khr: line.priceKhr,
        total_usd: line.totalUsd, total_khr: line.totalKhr,
      },
    })
    for (const take of takes) {
      statements.push({
        sql: `INSERT INTO sale_item_batch_allocations(sale_item_id,batch_id,branch_id,quantity,lot_code,expiry_date,released_quantity,released_at)
          VALUES((SELECT id FROM sale_items WHERE sale_id=${replacementSaleExpression} ORDER BY id DESC LIMIT 1),
            @batch_id,@branch_id,@quantity,@lot_code,@expiry_date,0,NULL)`,
        params: {
          replacementClientRequestId, batch_id: take.batchId, branch_id: line.branchId,
          quantity: take.quantity, lot_code: take.lotCode, expiry_date: take.expiryDate,
        },
      })
      saleAllocationCount += 1
    }
    touchedProducts.add(line.productId)
  }
  for (const productId of touchedProducts) statements.push({
    sql: `UPDATE products SET stock_quantity=(SELECT COALESCE(SUM(quantity),0) FROM branch_stock WHERE product_id=@productId),
          updated_at=CURRENT_TIMESTAMP WHERE id=@productId`, params: { productId },
  })

  let eventBytes = 0
  // Only the return tag moves (owner, 20 Oct 2026), and the sale write and its Records line only when it does.
  // The stored sale_status is pinned in the postcondition: a retired return word is the one thing rewritten.
  const tagWrite = saleMeta ? saleReturnTagWrite(saleMeta, projectedTag, requestedSaleId!, occurredAt) : null
  const saleStatusAfter = tagWrite ? tagWrite.saleStatusAfter : beforeSaleStatus
  if (tagWrite) {
    statements.push(tagWrite.statement)
    const { before, after } = tagWrite
    const event = buildSaleRecordEventsInsert([{
      saleId: requestedSaleId!, sourceKind: 'return_create', sourceId: receiptId,
      generation: 0, kind: 'status_changed', via: 'apply', subject: returnNumber,
      actorId: authenticatedActorId, actorUsername: actorSnapshot(user), occurredAt,
      changes: [{
        field: 'sale_status', before: { state: 'known_value', value: before },
        after: { state: 'known_value', value: after },
      }],
    }])!
    statements.push(event.statement)
    eventBytes = event.eventsBytes
  }
  const auditDetails = JSON.stringify({
    source_kind: 'return_create', source_id: receiptId, generation: 0,
    sale_id: requestedSaleId, return_number: returnNumber,
    return_items: returnItems.length, replacement_items: replacementLines.length,
    event_recorded: eventBytes > 0,
    ...(addressedBranchName ? { branch_id: branchId, addressed_branch_id: headerEffect!.addressedBranchId, addressed_branch_name: addressedBranchName } : {}),
  })
  statements.push({
    sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,details,table_name,record_id,new_value)
      VALUES(@userId,@userName,'create','return_create',@receiptId,@details,'returns',${returnIdExpression},@details)`,
    params: { userId: authenticatedActorId, userName: actorSnapshot(user), receiptId, details: auditDetails, returnClientRequestId: clientRequestId },
  })
  const receiptResultIndex = statements.length
  statements.push({
    sql: `INSERT INTO return_create_receipts(
      id,actor_id,return_id,sale_id,request_id,request_digest,request_json,response_json,occurred_at
    ) VALUES(
      @receiptId,@actorId,${returnIdExpression},@saleId,@requestId,@requestDigest,@requestJson,
      json_object('id',${returnIdExpression},'returnNumber',@returnNumber,
        'replacementSaleId',${replacementLines.length ? replacementSaleExpression : 'NULL'},
        'replacementReceiptNumber',@replacementReceiptNumber),@occurredAt
    ) RETURNING return_id,sale_id,request_digest,response_json`,
    params: {
      receiptId, actorId: authenticatedActorId, returnClientRequestId: clientRequestId,
      replacementClientRequestId, saleId: requestedSaleId, requestId: clientRequestId,
      requestDigest, requestJson, returnNumber, replacementReceiptNumber, occurredAt,
    },
  })

  const expected = {
    return_items: returnItems.length, return_allocations: returnAllocationCount,
    replacement_items: replacementLines.length, sale_allocations: saleAllocationCount,
    movements: movementCount, event: eventBytes > 0 ? 1 : 0,
    sale_status: saleStatusAfter, tag: tagWrite ? { value: projectedTag } : null, branch_stock: branchSnapshots, batch_stock: batchSnapshots,
    money: { refund_currency: refundCurrency, owed_reduction_usd: owedReductionUsd },
    ...(refund ? { refund: refund.columns } : {}),
    v1_header: customerReturnV1Plan ? {
      money_precision_version: 1,
      calculated_refund_usd: customerReturnV1Plan.quote.calculated_refund_usd,
      rounding_adjustment_usd: customerReturnV1Plan.quote.rounding_adjustment_usd,
      total_refund_usd: customerReturnV1Plan.quote.total_refund_usd,
      total_refund_khr: customerReturnV1Plan.quote.total_refund_khr,
    } : null,
    v1_items: customerReturnV1Plan?.quote.items.map(item => ({ sale_item_id: item.sale_item_id,
      quantity: item.quantity, applied_price_usd: item.applied_price_usd, applied_price_khr: item.applied_price_khr,
      total_usd: item.total_usd, total_khr: item.total_khr, refund_snapshot_json: item.refund_snapshot_json })) || [],
  }
  const expectedJson = JSON.stringify(expected)
  const postcondition = `
    EXISTS(SELECT 1 FROM return_create_receipts WHERE id=@receiptId AND actor_id=@actorId
      AND request_id=@requestId AND request_digest=@requestDigest)
    AND (SELECT COUNT(*) FROM return_items WHERE return_id=${returnIdExpression})=json_extract(@expectedJson,'$.return_items')
    AND (SELECT COUNT(*) FROM return_item_batch_allocations WHERE return_item_id IN(
      SELECT id FROM return_items WHERE return_id=${returnIdExpression}))=json_extract(@expectedJson,'$.return_allocations')
    AND (SELECT COUNT(*) FROM return_replacement_items WHERE return_id=${returnIdExpression})=json_extract(@expectedJson,'$.replacement_items')
    AND (SELECT COUNT(*) FROM sale_item_batch_allocations WHERE sale_item_id IN(
      SELECT id FROM sale_items WHERE sale_id=${replacementLines.length ? replacementSaleExpression : 'NULL'}))=json_extract(@expectedJson,'$.sale_allocations')
    AND ${returnCreateOwnMovementCountSql(returnIdExpression, ['return', DAMAGE_IN_MOVEMENT, REPLACEMENT_OUT_MOVEMENT, TAGGED_DISPOSAL_MOVEMENT_TYPE])}=json_extract(@expectedJson,'$.movements')
    AND (SELECT COUNT(*) FROM sale_record_events WHERE source_kind='return_create' AND source_id=@receiptId
      AND generation=0)=json_extract(@expectedJson,'$.event')
    AND EXISTS(SELECT 1 FROM audit_logs WHERE entity='return_create' AND entity_id=@receiptId)
    AND (json_type(@expectedJson,'$.v1_header')='null' OR EXISTS(SELECT 1 FROM returns r
      WHERE r.id=${returnIdExpression}
        AND r.money_precision_version=json_extract(@expectedJson,'$.v1_header.money_precision_version')
        AND r.calculated_refund_usd=json_extract(@expectedJson,'$.v1_header.calculated_refund_usd')
        AND r.rounding_adjustment_usd=json_extract(@expectedJson,'$.v1_header.rounding_adjustment_usd')
        AND r.total_refund_usd=json_extract(@expectedJson,'$.v1_header.total_refund_usd')
        AND r.total_refund_khr=json_extract(@expectedJson,'$.v1_header.total_refund_khr')))
    AND NOT EXISTS(SELECT 1 FROM json_each(@expectedJson,'$.v1_items') j WHERE NOT EXISTS(
      SELECT 1 FROM return_items ri WHERE ri.return_id=${returnIdExpression}
        AND ri.sale_item_id=json_extract(j.value,'$.sale_item_id') AND ri.quantity=json_extract(j.value,'$.quantity')
        AND ri.applied_price_usd=json_extract(j.value,'$.applied_price_usd')
        AND ri.applied_price_khr=json_extract(j.value,'$.applied_price_khr')
        AND ri.total_usd=json_extract(j.value,'$.total_usd') AND ri.total_khr=json_extract(j.value,'$.total_khr')
        AND ri.refund_snapshot_json=json_extract(j.value,'$.refund_snapshot_json')))
    AND (json_type(@expectedJson,'$.sale_status')='null' OR COALESCE((SELECT sale_status FROM sales WHERE id=@saleId),'completed')=json_extract(@expectedJson,'$.sale_status'))
    AND (json_type(@expectedJson,'$.tag')='null' OR (SELECT return_state FROM sales WHERE id=@saleId) IS json_extract(@expectedJson,'$.tag.value'))
    AND EXISTS(SELECT 1 FROM returns r WHERE r.id=${returnIdExpression} AND r.refund_currency=json_extract(@expectedJson,'$.money.refund_currency')
      AND r.owed_reduction_usd=json_extract(@expectedJson,'$.money.owed_reduction_usd')${refund ? ` AND ${refundHeldSql('r', '@expectedJson', '$.refund')}` : ''})
    AND NOT EXISTS(SELECT 1 FROM json_each(@expectedJson,'$.branch_stock') j
      WHERE COALESCE((SELECT quantity FROM branch_stock WHERE product_id=json_extract(j.value,'$.product_id')
        AND branch_id=json_extract(j.value,'$.branch_id')),0)!=json_extract(j.value,'$.after'))
    AND NOT EXISTS(SELECT 1 FROM json_each(@expectedJson,'$.batch_stock') j
      WHERE COALESCE((SELECT quantity FROM branch_batch_stock WHERE batch_id=json_extract(j.value,'$.batch_id')
        AND branch_id=json_extract(j.value,'$.branch_id')),0)!=json_extract(j.value,'$.after'))
    AND NOT EXISTS(SELECT 1 FROM json_each(@expectedJson,'$.branch_stock') j
      WHERE COALESCE((SELECT stock_quantity FROM products WHERE id=json_extract(j.value,'$.product_id')),0)
        !=COALESCE((SELECT SUM(quantity) FROM branch_stock WHERE product_id=json_extract(j.value,'$.product_id')),0))
  `
  statements.push(returnCreateGuardStatement(operationId, 'postcondition', postcondition, {
    ...commonGuardParams, expectedJson, saleId: requestedSaleId, returnClientRequestId: clientRequestId,
    movementIdFloor: Number(movementIdFloor ?? 0),
  }))
  statements.push({ sql: 'DELETE FROM return_create_guards WHERE operation_id=@operationId', params: { operationId } })

  const hasStockWrite = touchedProducts.size > 0 || backToDamagedLot.some(lot => lot != null) || returnItems.some(item => normalizeStockAction(item) === 'damaged')
  const transactionStatementCount = callCounting ? 1 : hasStockWrite ? stockTransactionStatementCount(statements.length) : statements.length + 1
  try {
    assertReturnCreatePlanBounds(statements, canonicalIntent, eventBytes)
    // Cold cache fallback including quota and retries (six), notification reads including
    // retries (six). The successful atomic batch returns its durable receipt.
    assertReturnCreateQueryBudget(queryLimit, statementsUsed(), transactionStatementCount, 12 + (replacementNotice ? 2 : 0))
  } catch (error) {
    if (error instanceof ReturnCreateBudgetError) throw error
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    return c.json({ error: (error as Error).message, code: 'return_too_large' }, 400)
  }
  let committed: Pick<NonNullable<Awaited<ReturnType<typeof readReceipt>>>,
    'return_id' | 'sale_id' | 'request_digest' | 'response_json'> | undefined
  let productNotes: ProductNotes = {}
  if (replacementPrices.belowCost) statements.push(PRICE_NEEDS_OK)
  try {
    routeStatements += transactionStatementCount
    if (!db.batchOnce) throw new Error('Customer returns require single-attempt atomic writes')
    const moved = hasStockWrite ? await executeGoodsMove(db, statements, {
      user: { ...user, id: authenticatedActorId }, policy: 'once', away: [],
      back: [{
        source: null, receipt: [saleMeta?.receipt_number, returnNumber].filter(Boolean).join(' / '),
        products: productsGivenBack(returnItems), dates: returnLotPlans.flatMap((plan) => plan.splits.map((split) => split.batchId)),
      }],
      newReturnIdSql: { sql: returnIdExpression, params: { returnClientRequestId: clientRequestId } },
      again: (count) => {
        const more = callCounting ? 1 : stockTransactionStatementCount(count)
        assertReturnCreateQueryBudget(queryLimit, statementsUsed(), more, 12 + (replacementNotice ? 2 : 0))
        routeStatements += more
      },
    }) : null
    if (moved) productNotes = moved.notes
    const results = moved?.results ?? (await db.batchOnce([...statements, ordinaryBusinessMaintenanceGuard])).slice(0, -1)
    if (results.length === statements.length) {
      committed = results[receiptResultIndex]?.results?.[0] as typeof committed
    }
  } catch (error) {
    if (error instanceof ReturnCreateBudgetError) throw error
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json(productStockGuardAnswer(stockGuard), 409)
    try {
      const receipt = await readReceipt()
      if (receipt) {
        if (receipt.request_digest === requestDigest && (receipt.sale_id ?? null) === requestedSaleId) {
          // F8: a replay means an earlier attempt committed and its acknowledgement was lost -- possibly before that attempt's own bump ran. The bump is idempotent, so the replay repeats it before answering.
          await bumpVersions(c.env, RETURN_WRITE_CACHE_NAMESPACES)
          return c.json(JSON.parse(receipt.response_json) as ReturnCreateResponse)
        }
        return c.json({ error: 'client_request_id was already used for different return data.', code: 'idempotency_conflict' }, 409)
      }
      if (replacementPrices.belowCost && stoppedForPrice(error)) return c.json({ ...RETURN_REPLACEMENT_PRICE_REFUSAL, product_id: replacementPrices.belowCost.productId }, 403)
      const damagedRefusal = soldDamagedLotRefusal(error)
      if (damagedRefusal) return c.json(damagedRefusal, 409)
      const transactionRefusal = stockTransactionRefusal(error)
      if (transactionRefusal) return c.json(transactionRefusal, 503)
      return c.json({ error: 'The sale or stock changed while this return was being recorded. Reload and try again.', code: 'write_conflict', action: 'reload_required' }, 409)
    } catch (_) {
      return c.json({
        error: 'The result could not be confirmed. Keep this return open and retry the same request.',
        code: 'unknown_outcome', action: 'retry_same_request',
      }, 503)
    }
  }

  if (!committed || committed.request_digest !== requestDigest
    || (committed.sale_id ?? null) !== requestedSaleId
    || !Number.isSafeInteger(committed.return_id) || committed.return_id <= 0
    || typeof committed.response_json !== 'string') {
    return c.json({ error: 'The result could not be confirmed. Retry the same request.', code: 'unknown_outcome', action: 'retry_same_request' }, 503)
  }
  const response = JSON.parse(committed.response_json) as ReturnCreateResponse
  // W3 Slice A: the bump is awaited after the commit and before the response; the broadcasts follow it in waitUntil.
  await bumpVersions(c.env, RETURN_WRITE_CACHE_NAMESPACES)
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'return', id: response.id }))
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update' }))
  // A replacement the customer takes away deducts stock like a sale does (owner ruling 6 Oct 2026: alert on crossing).
  if (replacementLines.length) c.executionCtx.waitUntil(recordStockCrossings(c.env, { saleId: null, lines: replacementLines.map((line) => ({ productId: line.productId, branchId: line.branchId, quantity: line.quantity })) }))
  c.executionCtx.waitUntil(broadcast(c.env, 'returns', { action: 'create', id: response.id }))
  c.executionCtx.waitUntil(sendReturnTelegramEvent(c.env, response.id, {
    kind: 'customer', returnNumber, receiptNumber: body.receipt_number || saleMeta?.receipt_number || null,
    party: body.customer_name || saleMeta?.customer_name || null, branch: branchName, reason,
    returnType: String(canonicalIntent.return_type), by: actorSnapshot(user),
    // What left the till, in the currency it left in, beside the debt the return lowered.
    ...(refund ? { refundUsd: refund.paid.usd, refundKhr: refund.paid.khr, refundParts: JSON.parse(refund.columns.refund_payments), debtLoweredUsd: owedReductionUsd } : owedReductionUsd === 0 && refundCurrency === 'USD' ? { refundUsd: totalRefundUsd, refundKhr: totalRefundKhr } : {
      refundUsd: refundCurrency === 'USD' ? cashRefundUsd : 0,
      refundKhr: refundCurrency === 'KHR' ? refundCashOut({ total_refund_usd: totalRefundUsd, total_refund_khr: totalRefundKhr, owed_reduction_usd: owedReductionUsd, refund_currency: 'KHR' }).khr : 0,
      debtLoweredUsd: owedReductionUsd,
    }),
  }, replacementNotice ? [{ type: 'sales', lines: formatSaleTelegramLines(replacementNotice) }] : [])
    .catch((error) => console.error('[telegram] return notification failed', error)))
  c.executionCtx.waitUntil(broadcast(c.env, 'sales', { action: 'update', id: requestedSaleId }))
  return c.json({ ...response, ...productNotes })
}

// POST /api/returns/supplier -- "process" a supplier return: pull stock out
// (it's leaving via the supplier, not going back on the shelf) and record
// how the supplier is settling it (refund / credit / replacement / writeoff),
// tracking any shortfall as supplier_loss_usd/khr.
app.post('/supplier', async (c) => {
  const user = c.get('user')
  if (!canEditAcquisitionCosts(user)) return c.json({ error: 'Recording supplier return costs and settlement needs Edit product costs.', code: 'product_cost_edit_required' }, 403)
  if (!canViewAcquisitionCosts(user)) return c.json({ error: 'Reviewing supplier return compensation and settlement needs View product costs.', code: 'product_cost_view_required' }, 403)
  const db = getDb(c.env)
  // Per-action override (Part 546): supplier returns are the same 'add'
  // action as customer returns -- one switch covers both create routes.
  if (getActionTier(user, 'returns', 'add') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const body = await c.req.json<{
    items: Array<{ product_id: number; product_name?: string; quantity: number; cost_price_usd?: number; cost_price_khr?: number; unit_cost_usd?: number; unit_cost_khr?: number; branch_id?: number }>
    branch_id?: number
    reason?: string
    notes?: string
    supplier_id?: number
    supplier_name?: string
    settlement?: string
    supplier_compensation_usd?: number | null
    supplier_compensation_khr?: number | null
    exchange_rate?: number
    return_number?: string
    client_request_id?: string
  }>()

  const clientRequestId = normalizeClientRequestId(body.client_request_id)
  if (!Array.isArray(body.items) || body.items.length === 0) return c.json({ error: 'Return items required' }, 400)
  if (!body.reason) return c.json({ error: 'Reason is required' }, 400)
  if ((body as Record<string, unknown>).refund_payments !== undefined) {
    return c.json({ error: 'A return to a supplier names no refund methods.', code: 'return_refund_parts_invalid' }, 400)
  }

  // A request with an id is recorded under the actor's immutable receipt, exactly like a customer return: the same
  // request replays, a changed one or another account's id is refused (lib/supplierReturnReceipt.ts). A request
  // without an id (older callers) has nothing to replay and writes no receipt.
  let receipt: { actorId: number; requestId: string; json: string; digest: string } | null = null
  if (clientRequestId) {
    const receiptActorId = actorId(user)
    if (!receiptActorId) return c.json({ error: 'Authenticated employee identity required' }, 403)
    const returnNumberBytes = utf8ByteLength(String(body.return_number ?? '').trim())
    if (utf8ByteLength(clientRequestId) > SUPPLIER_RETURN_ID_MAX_BYTES || returnNumberBytes > SUPPLIER_RETURN_ID_MAX_BYTES) {
      return c.json({ error: 'The request id and return number must each be at most 120 bytes.', code: 'invalid_client_request_id' }, 400)
    }
    const request = await supplierReturnRequest(body as Record<string, unknown>)
    if (utf8ByteLength(request.json) > RETURN_CREATE_REQUEST_BYTES) return c.json({ error: 'This supplier return is too large. Submit fewer items.', code: 'return_too_large' }, 400)
    receipt = { actorId: receiptActorId, requestId: clientRequestId, json: request.json, digest: request.digest }
    const prior = await readSupplierReturnReceipt(db, receipt.actorId, receipt.requestId, receipt.digest)
    if (prior.kind === 'replay') return c.json({ id: prior.id, returnNumber: prior.returnNumber, duplicate: true })
    if (prior.kind === 'conflict') return c.json(prior.body, 409)
  }

  const settlement = ['refund', 'credit', 'replacement', 'writeoff'].includes(String(body.settlement || '').toLowerCase())
    ? String(body.settlement).toLowerCase()
    : 'refund'

  // A supplier return addressed to a branch that has since been retired (Old Shop -> LC Store, a till or a
  // client that still holds the old id) takes its units out of the ACTIVE branch the operator confirmed
  // (X-Branch-Redirect; branch_redirect_required until then) and records both the branch the stock really left
  // and the label it was addressed to. While every branch is active nothing is redirected and nothing changes.
  const supplierResolver = new BranchEffectResolver(await readBranchDirectory(db), branchRedirectTarget(c))
  const supplierLandingEffects = new Map<number, BranchEffect>()
  let supplierAddressedName: string | null = null
  try {
    const headerEffect = body.branch_id ? supplierResolver.effect(body.branch_id) : null
    if (headerEffect?.redirected) { supplierAddressedName = headerEffect.addressedName; body.branch_id = headerEffect.effectBranchId; supplierLandingEffects.set(headerEffect.effectBranchId, headerEffect) }
    body.items = body.items.map((item) => {
      const recorded = Number(item.branch_id || body.branch_id) || null
      const effect = recorded ? supplierResolver.effect(recorded) : null
      if (!effect?.redirected) return item
      supplierLandingEffects.set(effect.effectBranchId, effect)
      return { ...item, branch_id: effect.effectBranchId }
    })
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    const refusal = branchEffectRefusal(error)
    if (refusal) return c.json(refusal, 409)
    throw error
  }

  // Stock check first (plain read, before any writes -- same shape as
  // sales.ts's POST /).
  for (const item of body.items) {
    const qty = toNumber(item.quantity, 0)
    if (!qty || qty <= 0) return c.json({ error: 'Return quantity must be greater than zero' }, 400)
    if (!item.product_id) return c.json({ error: 'Product is required for supplier return' }, 400)
    const branchId = item.branch_id || body.branch_id || null
    if (!branchId) return c.json({ error: 'Branch is required for supplier return' }, 400)
    const stockRow = await db.prepare('SELECT quantity FROM branch_stock WHERE product_id = ? AND branch_id = ?').get<{ quantity: number }>([item.product_id, branchId])
    const available = stockRow?.quantity || 0
    if (qty > available) {
      return c.json({ error: `Insufficient stock for ${item.product_name || `product #${item.product_id}`} in selected branch: requested ${qty}, available ${available}` }, 409)
    }
  }

  // A line with no recorded cost makes the return's cost, the default compensation and the loss unknown (null),
  // never a loss of 0. A recorded cost of 0 is a real cost.
  const linePlans = await planSupplierReturnLines(db, { id: body.supplier_id, name: body.supplier_name }, body.items.map((item) => ({
    productId: Number(item.product_id), branchId: Number(item.branch_id || body.branch_id), quantity: toNumber(item.quantity, 0),
    unitCostUsd: firstRecordedCost(item.cost_price_usd, item.unit_cost_usd),
  })))
  let totalCostUsd: number | null = 0
  let totalCostKhr: number | null = 0
  let sentCostUsd: number | null = 0
  for (const [itemIndex, item] of body.items.entries()) {
    const qty = toNumber(item.quantity, 0)
    const costUsd = linePlans[itemIndex].unitCostUsd
    const costKhr = firstRecordedCost(item.cost_price_khr, item.unit_cost_khr)
    const sentUsd = firstRecordedCost(item.cost_price_usd, item.unit_cost_usd)
    sentCostUsd = sentCostUsd === null || sentUsd === null ? null : sentCostUsd + qty * sentUsd
    totalCostUsd = totalCostUsd === null || costUsd === null ? null : totalCostUsd + qty * costUsd
    totalCostKhr = totalCostKhr === null || costKhr === null ? null : totalCostKhr + qty * costKhr
  }
  const defaultCompensationUsd = ['refund', 'credit'].includes(settlement) ? totalCostUsd : 0
  const defaultCompensationKhr = ['refund', 'credit'].includes(settlement) ? totalCostKhr : 0
  const compensation = (value: unknown, fallback: number | null): number | null | 'invalid' => {
    if (value === undefined) return fallback
    if (value === null) return null
    if (typeof value !== 'number' && typeof value !== 'string') return 'invalid'
    const amount = Number(value)
    return Number.isFinite(amount) ? amount : 'invalid'
  }
  const supplierCompensationUsd = compensation(body.supplier_compensation_usd, defaultCompensationUsd)
  const supplierCompensationKhr = compensation(body.supplier_compensation_khr, defaultCompensationKhr)
  if (supplierCompensationUsd === 'invalid' || supplierCompensationKhr === 'invalid') return c.json({ error: 'Invalid supplier compensation', code: 'invalid_supplier_compensation' }, 400)
  // The refund is the supplier's money: saved as sent. The window knows the product's own cost, not what these dates cost: a loss it showed as 0.00 stays 0.00.
  const showedNoLoss = supplierCompensationUsd !== null && sentCostUsd !== null && supplierCompensationUsd > sentCostUsd - 0.005
  const supplierLossUsd = totalCostUsd === null || supplierCompensationUsd === null ? null : showedNoLoss ? 0 : Math.max(0, Number((totalCostUsd - supplierCompensationUsd).toFixed(2)))
  const supplierLossKhr = totalCostKhr === null || supplierCompensationKhr === null ? null : Math.max(0, Math.round(totalCostKhr - supplierCompensationKhr))

  // SRET-YYYYMMDD-HHMMSS, same convention as the customer-return path above.
  const returnNumber = body.return_number?.trim() || await uniqueBusinessDateTimeNumber(
    'SRET',
    async (candidates) => (await db.prepare('SELECT return_number AS hit FROM returns WHERE return_number IN (SELECT value FROM json_each(?))').all<{ hit: string }>([JSON.stringify(candidates)])).map((row) => row.hit),
  )
  const branchName = body.branch_id
    ? (await db.prepare('SELECT name FROM branches WHERE id = ?').get<{ name: string }>([body.branch_id]))?.name || null
    : null

  // A server key also covers legacy callers without an idempotency key, so
  // every child can resolve the header within one atomic D1 batch.
  const supplierWriteKey = clientRequestId || `supplier-return:${crypto.randomUUID()}`
  const returnIdExpression = "(SELECT id FROM returns WHERE client_request_id=@supplier_write_key AND client_request_id<>'')"
  const returnHeaderStatement = { sql: `
    INSERT INTO returns (
      return_number, client_request_id, cashier_id, cashier_name, branch_id, branch_name,
      return_scope, reason, return_type, notes, total_refund_usd, total_refund_khr, exchange_rate,
      supplier_id, supplier_name, supplier_settlement, supplier_compensation_usd, supplier_compensation_khr,
      supplier_loss_usd, supplier_loss_khr, status, search_normalized${supplierAddressedName ? ', addressed_branch_name' : ''}
    ) VALUES (@return_number, @client_request_id, @cashier_id, @cashier_name, @branch_id, @branch_name,
      @return_scope, @reason, 'supplier_return', @notes, 0, 0, @exchange_rate,
      @supplier_id, @supplier_name, @settlement, @supplier_compensation_usd, @supplier_compensation_khr,
      @supplier_loss_usd, @supplier_loss_khr, 'completed', @search_normalized${supplierAddressedName ? ', @addressed_branch_name' : ''})
  `, params: {
    ...(supplierAddressedName ? { addressed_branch_name: supplierAddressedName } : {}),
    return_number: returnNumber,
    client_request_id: supplierWriteKey,
    cashier_id: user?.id ?? null,
    cashier_name: actorSnapshot(user),
    branch_id: body.branch_id || null,
    branch_name: branchName,
    return_scope: SUPPLIER_SCOPE,
    reason: body.reason,
    notes: body.notes || null,
    // A supplier return is a new record: the rate it was made with, else the
    // live setting at the time of the return.
    exchange_rate: positiveRate(body.exchange_rate) ?? await liveExchangeRate(db),
    supplier_id: body.supplier_id || null,
    supplier_name: body.supplier_name || null,
    settlement,
    // Write-time diacritic fold of this supplier return's own searchable text
    // fields (migration 0082), read additively by the returns search builder.
    search_normalized: normalizeSearchText(
      [returnNumber, actorSnapshot(user), branchName, body.reason, 'supplier_return', body.notes, body.supplier_name, settlement]
        .filter(Boolean)
        .join(' '),
    ),
    supplier_compensation_usd: supplierCompensationUsd,
    supplier_compensation_khr: supplierCompensationKhr,
    supplier_loss_usd: supplierLossUsd,
    supplier_loss_khr: supplierLossKhr,
  } }

  const productIds = [...new Set(body.items.map((i) => Number(i.product_id)))]
  const productNameMap = new Map<number, string>()
  if (productIds.length) {
    const rows = await selectInChunks(productIds, 0, (chunk) => db.prepare(`SELECT id, name FROM products WHERE id IN (${chunk.map(() => '?').join(',')})`).all<{ id: number; name: string }>(chunk))
    for (const row of rows) productNameMap.set(row.id, row.name)
  }

  let returnId = 0
  try {
    const supplierEffectGuard = effectGuardStatement(supplierResolver.guards())
    const statements: Array<{ sql: string; params: Record<string, unknown> }> = [
      ...(supplierEffectGuard ? [supplierEffectGuard, { sql: 'DELETE FROM sale_bulk_guards', params: {} }] : []), returnHeaderStatement]
    const touchedProductIds = new Set<number>()
    const supplierPerItemBatchSplits: ReturnBatchSplit[][] = []
    // Part-77 (oversell-clamp audit): validate availability BEFORE composing
    // the deduction — a supplier return can never send back more units than
    // the branch holds, and the old MAX(0, ...) clamp silently floored the
    // overshoot instead of refusing it (stock loss with no error). Tracked
    // cumulatively so two lines of the same product+branch can't each pass
    // against the same units. The strict (unclamped) decrements below plus
    // 0058's CHECK(quantity >= 0) then abort the WHOLE atomic batch if a
    // concurrent sale wins the race between this read and the write.
    const supplierAvailability = new Map<string, number>()
    for (const item of body.items) {
      const qty = toNumber(item.quantity, 0)
      const itemBranchId = item.branch_id || body.branch_id || null
      if (!item.product_id || !itemBranchId || !(qty > 0)) continue
      const availabilityKey = `${item.product_id}:${itemBranchId}`
      if (!supplierAvailability.has(availabilityKey)) {
        const stockRow = await db.prepare('SELECT quantity FROM branch_stock WHERE product_id = @product_id AND branch_id = @branch_id')
          .get<{ quantity: number }>({ product_id: item.product_id, branch_id: itemBranchId })
        supplierAvailability.set(availabilityKey, Number(stockRow?.quantity) || 0)
      }
      const remaining = supplierAvailability.get(availabilityKey)!
      if (qty > remaining) {
        const shortName = item.product_name?.trim() || productNameMap.get(Number(item.product_id)) || `product #${item.product_id}`
        const insufficient = new Error(`Insufficient stock for supplier return of ${shortName}: ${remaining} available at this branch, ${qty} requested`)
        insufficient.name = 'SupplierReturnStockError'
        throw insufficient
      }
      supplierAvailability.set(availabilityKey, remaining - qty)
    }
    for (const [itemIndex, item] of body.items.entries()) {
      const qty = toNumber(item.quantity, 0)
      const unitCostUsd = linePlans[itemIndex].unitCostUsd
      const unitCostKhr = firstRecordedCost(item.cost_price_khr, item.unit_cost_khr)
      const totalUsd = unitCostUsd === null ? null : Number((qty * unitCostUsd).toFixed(2))
      const totalKhr = unitCostKhr === null ? null : Math.round(qty * unitCostKhr)
      const itemBranchId = item.branch_id || body.branch_id || null
      const safeProductName = item.product_name?.trim() || productNameMap.get(Number(item.product_id)) || `product #${item.product_id}`

      statements.push({
        sql: `INSERT INTO return_items (return_id, sale_item_id, product_id, product_name, quantity, applied_price_usd, applied_price_khr, cost_price_usd, cost_price_khr, total_usd, total_khr, return_to_stock, branch_id)
              VALUES (${returnIdExpression}, NULL, @product_id, @product_name, @quantity, @unit_cost_usd, @unit_cost_khr, @unit_cost_usd, @unit_cost_khr, @total_usd, @total_khr, 0, @branch_id)`,
        params: {
          supplier_write_key: supplierWriteKey,
          product_id: item.product_id,
          product_name: safeProductName,
          quantity: qty,
          unit_cost_usd: unitCostUsd,
          unit_cost_khr: unitCostKhr,
          total_usd: totalUsd,
          total_khr: totalKhr,
          branch_id: itemBranchId,
        },
      })
      // Supplier returns leave the branch entirely -- deduct, don't restore.
      // Strict (unclamped) subtraction: availability was validated above, so
      // the only way this goes negative is a concurrent consumer winning the
      // race -- then 0058's CHECK aborts the whole atomic batch instead of
      // the old MAX(0, ...) clamp silently flooring the overshoot away.
      statements.push({
        sql: `INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (@product_id, @branch_id, 0)
              ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = branch_stock.quantity - @quantity`,
        params: { product_id: item.product_id, branch_id: itemBranchId, quantity: qty },
      })
      // The received dates give up the same units, strictly for the same reason:
      // only a race can overdraw, and that aborts. Units under no date are
      // legacy stock that rides branch_stock alone.
      const supplierReturnTakes = linePlans[itemIndex].takes
      if (itemBranchId) for (const take of supplierReturnTakes) statements.push(decrementBatchStockStrictStatement(take.batchId, itemBranchId, take.quantity))
      supplierPerItemBatchSplits.push(supplierReturnTakes.map((take) => ({
        batchId: take.batchId,
        branchId: itemBranchId,
        quantity: take.quantity,
        saleItemId: null,
      })))
      const supplierLanding = itemBranchId ? supplierLandingEffects.get(Number(itemBranchId)) : undefined
      statements.push({
        sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id${supplierLanding ? ', branch_name, addressed_branch_name' : ''}, movement_type, quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, reference_id, user_id, user_name, batch_id)
              VALUES (@product_id, @product_name, @branch_id${supplierLanding ? ', @branch_name, @addressed_branch_name' : ''}, 'supplier_return', @quantity, @unit_cost_usd, @unit_cost_khr, ROUND(@unit_cost_usd * ABS(@quantity), 4), ROUND(@unit_cost_khr * ABS(@quantity), 4), @reason, ${returnIdExpression}, @user_id, @user_name, @batch_id)`,
        params: {
          product_id: item.product_id,
          product_name: safeProductName,
          branch_id: itemBranchId,
          ...(supplierLanding ? { branch_name: supplierLanding.effectName, addressed_branch_name: supplierLanding.addressedName } : {}),
          quantity: -qty,
          unit_cost_usd: unitCostUsd,
          unit_cost_khr: unitCostKhr,
          reason: `Supplier return (${settlement}): ${body.reason}`,
          supplier_write_key: supplierWriteKey,
          user_id: user?.id ?? null,
          user_name: actorSnapshot(user),
          // 0084: attributable only when one lot covered the whole deduction.
          batch_id: supplierReturnTakes.length === 1 && supplierReturnTakes[0].quantity === qty ? supplierReturnTakes[0].batchId : null,
        },
      })
      if (item.product_id) touchedProductIds.add(item.product_id)
    }
    for (const [itemIndex, splits] of supplierPerItemBatchSplits.entries()) {
      for (const split of splits) {
        statements.push({
          sql: `INSERT INTO return_item_batch_allocations (return_item_id, sale_item_id, batch_id, branch_id, quantity)
                SELECT id, NULL, @batch_id, @branch_id, @quantity
                FROM return_items WHERE return_id = ${returnIdExpression} ORDER BY id ASC LIMIT 1 OFFSET @item_index`,
          params: {
            supplier_write_key: supplierWriteKey,
            item_index: itemIndex,
            batch_id: split.batchId,
            branch_id: split.branchId,
            quantity: split.quantity,
          },
        })
      }
    }
    for (const productId of touchedProductIds) {
      statements.push({
        sql: `UPDATE products SET stock_quantity = (SELECT COALESCE(SUM(quantity), 0) FROM branch_stock WHERE product_id = @productId), updated_at = CURRENT_TIMESTAMP WHERE id = @productId`,
        params: { productId },
      })
    }
    if (receipt) {
      statements.push(supplierReturnReceiptStatement({
        returnId: { sql: returnIdExpression, params: { supplier_write_key: supplierWriteKey } },
        receiptId: crypto.randomUUID(), actorId: receipt.actorId, requestId: receipt.requestId,
        requestDigest: receipt.digest, requestJson: receipt.json, returnNumber, occurredAt: new Date().toISOString(),
      }))
    }
    if (touchedProductIds.size) await executeStockTransaction(db, statements, 'retry')
    else await db.batch([...statements, ordinaryBusinessMaintenanceGuard])
    const committed = await db.prepare("SELECT id FROM returns WHERE client_request_id=@supplier_write_key AND client_request_id<>''")
      .get<{ id: number }>({ supplier_write_key: supplierWriteKey })
    if (!committed?.id) throw new Error('supplier_return_identity_missing')
    returnId = Number(committed.id)
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    // A lost acknowledgement or a racing twin: the receipt is committed with the return, so it answers for both.
    if (receipt) {
      const settled = await readSupplierReturnReceipt(db, receipt.actorId, receipt.requestId, receipt.digest)
      if (settled.kind === 'replay') return c.json({ id: settled.id, returnNumber: settled.returnNumber, duplicate: true })
      if (settled.kind === 'conflict') return c.json(settled.body, 409)
    }
    const transactionRefusal = stockTransactionRefusal(error)
    if (transactionRefusal) return c.json(transactionRefusal, 503)
    // An availability refusal is the caller's input problem (400), not a
    // server failure -- everything composed after it never ran (the one
    // atomic batch at the end is all-or-nothing). Its sentence is written above from the product name and counts;
    // any other failure is logged and answered with fixed text, never the database's own message.
    if ((error as Error)?.name === 'SupplierReturnStockError') {
      return c.json({ error: (error as Error).message, code: 'supplier_return_insufficient_stock' }, 400)
    }
    return c.json(unexpectedFailureBody('returns', error, 'The supplier return could not be recorded. Nothing was saved. Try again.', 'supplier_return_failed'), 500)
  }

  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'create', 'supplier_return', returnId, { returnNumber, settlement, supplierName: body.supplier_name || null, supplierLossUsd })
  await bumpVersions(c.env, RETURN_WRITE_CACHE_NAMESPACES)
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'supplier_return', id: returnId }))
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update' }))
  // Telegram: supplier return = stock out with the settlement money.
  c.executionCtx.waitUntil(sendReturnTelegramEvent(c.env, returnId, {
    kind: 'supplier', returnNumber, party: body.supplier_name || null,
    branch: body.branch_id ? (await db.prepare('SELECT name FROM branches WHERE id = ?').get<{ name: string }>([body.branch_id]))?.name || null : null,
    reason: body.reason || null, settlement, compensationUsd: supplierCompensationUsd, compensationKhr: supplierCompensationKhr,
    lossUsd: supplierLossUsd, lossKhr: supplierLossKhr, by: actorSnapshot(user),
  }).catch((error) => console.error('[telegram] supplier return notification failed', error)))
  c.executionCtx.waitUntil(broadcast(c.env, 'returns', { action: 'create', id: returnId }))
  return c.json({ id: returnId, returnNumber })
})

type ReturnedLineRef = { sale_item_id?: number | null; product_id?: number | null; quantity?: number | string | null }

/**
 * PATCH /api/returns/:id: the product id of a recorded replacement that the edit takes under what this caller may sell it at
 * and under its cost (judgeReplacementPrices), or null. The replacement sale is its own sale and is not re-priced by an edit, so taking returned
 * units away (fewer units covered, or the covering line pointed at another product) could otherwise leave it priced for
 * units that are no longer returned. Only a replacement that PASSED with the lines as they were and FAILS with the edited
 * ones counts: one already under its floor (a grant holder recorded it, or it predates the unit count) never turns an
 * unrelated edit into a refusal. `saleLines` is the original sale's lines, null for a return with no sale.
 */
async function editBreaksReplacementFloor(db: ReturnType<typeof getDb>, input: {
  user: SessionUser
  returnId: number
  exchangeRate: number
  saleLines: readonly RefundSaleLine[] | null
  before: readonly ReturnedLineRef[]
  after: readonly ReturnedLineRef[]
}): Promise<{ refused: number | null; belowCost: number | null }> {
  const recorded = await db.prepare('SELECT product_id,quantity,applied_price_usd,applied_price_khr FROM return_replacement_items WHERE return_id=? ORDER BY id')
    .all<{ product_id: number | null; quantity: number; applied_price_usd: number | null; applied_price_khr: number | null }>([input.returnId])
  if (!recorded.length) return { refused: null, belowCost: null }
  const productIds = [...new Set(recorded.map((row) => Number(row.product_id)).filter((id) => id > 0))]
  const catalog = new Map((await selectInChunks(productIds, 0, (chunk) => db.prepare(
    `SELECT id,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr FROM products WHERE id IN (${chunk.map(() => '?').join(',')})`,
  ).all<{ id: number; selling_price_usd: number | null; selling_price_khr: number | null; cost_price_usd: number | null; cost_price_khr: number | null }>(chunk))).map((row) => [Number(row.id), row]))
  const linesFor = (items: readonly ReturnedLineRef[]) => recorded.map((row) => {
    const productId = Number(row.product_id)
    return {
      productId, quantity: Number(row.quantity), priceUsd: Number(row.applied_price_usd) || 0, priceKhr: Number(row.applied_price_khr) || 0,
      catalogUsd: Number(catalog.get(productId)?.selling_price_usd) || 0, catalogKhr: Number(catalog.get(productId)?.selling_price_khr) || 0, costUsd: knownCostUsd(catalog.get(productId), input.exchangeRate),
      returned: recordedSoldLinesForReplacement(input.saleLines, items, productId, input.exchangeRate),
    }
  })
  const judge = (items: readonly ReturnedLineRef[]) => judgeReplacementPrices(db, input.user, linesFor(items), input.exchangeRate)
  const before = await judge(input.before), after = before.refused || before.belowCost ? null : await judge(input.after)
  return { refused: after?.refused?.productId ?? null, belowCost: after?.belowCost?.productId ?? null }
}

// PATCH /api/returns/:id -- edit a customer return's items/reason/notes.
// Reverses the previous restock (deduct what it added back), re-validates
// against current sale quantities, replaces the return_items rows, and
// re-applies stock for the new item list. Supplier returns aren't editable
// from this route (matches the original).
app.patch('/:id', async (c) => {
  const db = getDb(c.env)
  const user = c.get('user')
  const id = c.req.param('id')
  // Part 154: editing a return reverses every previously-restocked item's
  // batch, then re-applies restocking with fresh batch resolution --
  // same live-state dependency (a batch's current available quantity,
  // which can move between when a Review Required user submits an edit
  // and when a reviewer approves it) that kept inventory.ts's /adjust,
  // /transfer, /move-row explicitly unwired in Part 153, and the spec's
  // own "Review Required can add/view/search directly; delete goes to
  // review" for Returns never actually lists edit as allowed. Blocked
  // outright for Review Required rather than assumed-safe or silently
  // left open now that the router-wide gate above admits review-tier
  // users at all.
  if (getPermissionTier(user, 'returns') === 'review') {
    return c.json({ error: 'Editing a return requires Full Access to Returns -- Review support for this action is not built yet.' }, 403)
  }
  // Per-action override (Part 546): 'returns:edit' switched off.
  if (getActionTier(user, 'returns', 'edit') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const body = await c.req.json<{
    items?: ReturnItemInput[]
    reason?: string
    return_type?: string
    notes?: string
    total_refund_usd?: number
    total_refund_khr?: number
    branch_id?: number
    client_request_id?: string
    [key: string]: unknown
  }>().catch(() => ({} as Record<string, unknown>))

  if (hasAcquisitionCostInput(body.items, user)) return c.json({ error: 'Submitting return cost overrides needs Edit product costs.', code: 'product_cost_edit_required' }, 403)
  const returnId = Number(id)
  if (!Number.isSafeInteger(returnId) || returnId <= 0) return c.json({ error: 'Return not found' }, 404)
  const requestId = normalizeClientRequestId(body.client_request_id)
  if (!requestId) {
    return c.json({
      error: 'This return edit was created by an older app version. Refresh and review it before submitting.',
      code: 'client_request_id_required', action: 'refresh_required',
    }, 400)
  }
  const expectedUpdatedAt = getExpectedUpdatedAt(body)
  if (!expectedUpdatedAt) {
    return c.json({
      error: 'Refresh this return before editing it.',
      code: 'expected_updated_at_required', action: 'refresh_required',
    }, 400)
  }
  const authenticatedActorId = actorId(user)
  if (!authenticatedActorId) return c.json({ error: 'Authenticated account id is required.' }, 401)
  let canonicalIntent: Record<string, unknown>
  try {
    canonicalIntent = canonicalReturnEditIntent(returnId, expectedUpdatedAt, body)
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof ReturnExchangeError) return c.json({ error: error.message, code: error.code }, error.statusCode)
    return c.json({ error: (error as Error).message }, 400)
  }
  const requestJson = JSON.stringify(canonicalIntent)
  if (new TextEncoder().encode(requestJson).byteLength > 131072) {
    return c.json({ error: 'Return edit is too large. Submit fewer items.', code: 'request_too_large' }, 400)
  }
  const requestDigest = await sha256Hex(requestJson)
  const previousReceipt = await db.prepare(`
    SELECT return_id,request_digest,response_json FROM return_mutation_receipts
    WHERE actor_id=@actor AND mutation_kind='edit' AND request_id=@request
  `).get<{ return_id: number; request_digest: string; response_json: string }>({ actor: authenticatedActorId, request: requestId })
  if (previousReceipt) {
    if (Number(previousReceipt.return_id) !== returnId || previousReceipt.request_digest !== requestDigest) {
      return c.json({ error: 'client_request_id was already used with different return edit data.', code: 'idempotency_conflict' }, 409)
    }
    // F8: a replay means an earlier attempt committed and its acknowledgement was lost -- possibly before that attempt's own bump ran. The bump is idempotent, so the replay repeats it before answering.
    await bumpVersions(c.env, RETURN_WRITE_CACHE_NAMESPACES)
    return c.json(JSON.parse(previousReceipt.response_json) as { id: number; updated_at: string })
  }
  // An edit never empties a return. Omitting `items` keeps the lines (below);
  // an explicit empty list would reverse every restocked line, delete every
  // line and rewrite the refund as 0 -- the body a client sent when it built
  // the form or an Undo from a list row whose lines were never loaded. A whole
  // return is undone by cancelling it, which keeps its lines for a restore.
  // Lines at quantity 0 are refused by assertReturnableItems below. This sits
  // after the receipt replay so a lost acknowledgement of an edit committed
  // before this rule still replays as the success it was.
  if (Array.isArray(body.items) && body.items.length === 0) {
    return c.json({
      error: 'A return must keep at least one line. To undo the whole return, cancel it instead.',
      code: 'return_edit_empty',
    }, 400)
  }

  const existing = await db.prepare(`SELECT r.*,date(r.created_at,'+7 hours') AS received_business_date,COALESCE(v.revision,0) AS write_revision
    FROM returns r LEFT JOIN return_write_revisions v ON v.return_id=r.id WHERE r.id=?`).get<ReturnRow & { write_revision: number; received_business_date: string | null }>([id])
  if (!existing) return c.json({ error: 'Return not found' }, 404)
  if (normalizeScope(existing.return_scope, CUSTOMER_SCOPE) !== CUSTOMER_SCOPE) {
    return c.json({ error: 'Supplier returns cannot be edited from this form yet.' }, 400)
  }
  if (Number(existing.money_precision_version) === 1) {
    return c.json({ error: 'Exact net-entitlement returns cannot be edited until the v1 edit flow is available.',
      code: 'customer_return_edit_v1_not_supported', action: 'review_required' }, 409)
  }
  type LinkedSaleState = {
    id: number; sale_status: string | null; status_before_return: string | null; return_state: string | null; delivery_pending: number | null
    receipt_number: string | null; write_revision: number; money_precision_version: number | null
  }
  let linkedSale: LinkedSaleState | null = null
  if (existing.sale_id) {
    linkedSale = await db.prepare(`SELECT s.id,s.sale_status,s.status_before_return,s.return_state,s.delivery_pending,s.receipt_number,s.money_precision_version,
      COALESCE(v.revision,0) AS write_revision
      FROM sales s LEFT JOIN sale_write_revisions v ON v.sale_id=s.id WHERE s.id=?`)
      .get<LinkedSaleState>([existing.sale_id]) || null
    if (!linkedSale) return c.json({ error: 'Original sale not found' }, 400)
  }
  // The sale decides here too. A v0 return row attached to a v1 sale can only
  // be a legacy-shaped row recorded before that rule was enforced; the edit
  // path below re-derives the refund on the legacy gross-price basis and writes
  // total_refund_* back, which would restate exact money as legacy money.
  if (Number(linkedSale?.money_precision_version) === 1) {
    return c.json({ ...MONEY_PRECISION_REVIEW_NEEDED }, 409)
  }
  // A cancelled return counts for nothing and its restock was already taken
  // back out by the cancel. The reversal below assumes the return's stock is
  // still IN, so editing it would pull those units out a second time and then
  // restock the new lines, and a later restore would add them again. Restore
  // first, then edit. The write-revision guard on the final batch covers a
  // cancel that lands between this read and the write.
  if (String(existing.status || 'completed') === 'cancelled') {
    return c.json({ error: 'This return is cancelled. Restore it before editing.',
      code: 'return_edit_cancelled', action: 'restore_required' }, 409)
  }

  const existingItems = await db.prepare('SELECT * FROM return_items WHERE return_id = ? ORDER BY id').all<{
    id: number; sale_item_id: number | null; product_id: number | null; product_name: string | null; quantity: number
    return_to_stock: number; stock_action: string | null; branch_id: number | null; cost_price_usd: number | null; cost_price_khr: number | null
    batch_id: number | null; applied_price_usd: number | null; applied_price_khr: number | null
  }>([id])
  let newItems: ReturnItemInput[] = Array.isArray(body.items) ? body.items : existingItems
  // Every line of the sale, read once: its costs, its prices, and how many units were sold and came back with an import.
  const editSaleLines = existing.sale_id
    ? await db.prepare('SELECT id,product_id,branch_id,quantity,returned_quantity,cost_price_usd,cost_price_khr,applied_price_usd,applied_price_khr FROM sale_items WHERE sale_id=? ORDER BY id')
      .all<{ id: number; product_id: number | null; branch_id: number | null; quantity: number; returned_quantity: number | null; cost_price_usd: number | null; cost_price_khr: number | null; applied_price_usd: number | null; applied_price_khr: number | null }>([existing.sale_id])
    : []
  if (Array.isArray(body.items)) {
    const sourceRows: Record<string, unknown>[] = existing.sale_id
      ? editSaleLines
      : await selectInChunks([...new Set(newItems.map(item => Number(item.product_id)).filter(id => id > 0))], 0, chunk => db.prepare(`SELECT id,cost_price_usd,cost_price_khr FROM products WHERE id IN (${chunk.map(() => '?').join(',')})`).all<Record<string, unknown>>(chunk))
    try {
      newItems = newItems.map(item => {
        const previous = existingItems.filter(row => Number(row.product_id) === Number(item.product_id) && (item.branch_id == null || row.branch_id === item.branch_id))
        const costs = previous.length ? fillOmittedReturnCosts(item, previous, 'return') : fillOmittedReturnCosts(item, sourceRows, existing.sale_id ? 'sale' : 'catalog')
        return { ...item, ...costs }
      })
    } catch (error) {
      const stockGuard = productStockGuardError(error)
      if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
      return c.json({ error: (error as Error).message, code: 'return_cost_source_review_required' }, 409)
    }
  }
  if (existingItems.length > 50 || newItems.length > 50) {
    return c.json({ error: 'Edit at most 50 return items at a time.', code: 'return_edit_too_large' }, 400)
  }
  // P4-3: same fail-fast validation the create path runs, before anything
  // below reverses the return's existing stock effect.
  for (const item of newItems) {
    if (normalizeStockAction(item) !== 'damaged') continue
    const choice = resolveDamagedReturnChoice(item)
    if (!choice.ok) return c.json({ error: choice.error }, 400)
  }

  try {
    assertUpdatedAtMatch('return', existing, expectedUpdatedAt)
    await assertReturnableItems(db, existing.sale_id, newItems, Number(id))
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof WriteConflictError) {
      const { body: conflictBody, status } = writeConflictResponse(error)
      return c.json(conflictBody, status)
    }
    return c.json({ error: (error as Error).message }, 400)
  }

  // A return recorded at a branch that has since been retired (Old Shop -> LC Store) is edited at the ACTIVE
  // branch the operator confirmed (X-Branch-Redirect; branch_redirect_required until then): its previous restock
  // is reversed there, in the lot that exists there now, and the edited lines are restocked there. The return
  // keeps its own branch and label; its rewritten lines and the movement rows name where the stock really moved.
  // While every branch is active nothing is redirected and nothing changes.
  const editResolver = new BranchEffectResolver(await readBranchDirectory(db), branchRedirectTarget(c))
  const existingLineEffects: Array<BranchEffect | null> = []
  const editEffectByBranch = new Map<number, BranchEffect>()
  try {
    for (const item of existingItems) {
      existingLineEffects.push((item.return_to_stock || wentBackToDamagedStock(item)) && item.product_id && item.branch_id ? editResolver.effect(item.branch_id) : null)
    }
    newItems = newItems.map((item) => {
      const recorded = Number(item.branch_id || existing.branch_id) || null
      const effect = recorded ? editResolver.effect(recorded) : null
      return effect?.redirected ? { ...item, branch_id: effect.effectBranchId } : item
    })
    for (const effect of existingLineEffects) if (effect?.redirected) editEffectByBranch.set(effect.effectBranchId, effect)
    for (const recorded of [existing.branch_id, ...existingItems.map((item) => item.branch_id)]) {
      const effect = recorded ? editResolver.effect(recorded) : null
      if (effect?.redirected) editEffectByBranch.set(effect.effectBranchId, effect)
    }
    // CUTOVER-LR: an edit may name a NEW header branch (body.branch_id). A disabled branch is never a new target: it
    // is redirected like every other write (branch_redirect_required until the operator confirms an active branch),
    // and the confirmed branch is what the header records. Keeping the return's own branch is not a new target.
    const requestedHeader = Number(body.branch_id) || null
    if (requestedHeader && requestedHeader !== Number(existing.branch_id)) {
      const headerEffect = editResolver.effect(requestedHeader)
      if (headerEffect?.redirected) body.branch_id = headerEffect.effectBranchId
    }
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    const refusal = branchEffectRefusal(error)
    if (refusal) return c.json(refusal, 409)
    throw error
  }
  const editAddressedLabel = (effect: BranchEffect): string | null =>
    (Number(existing.branch_id) === effect.addressedBranchId && existing.branch_name) || effect.addressedName
  // newItems already carry the landing branch id; the label is that of the branch the return was made under.
  const editLabelFor = (landingBranchId: number | null): { branchName: string | null; addressedName: string | null } | null => {
    const effect = landingBranchId ? editEffectByBranch.get(landingBranchId) : null
    return effect ? { branchName: effect.effectName, addressedName: editAddressedLabel(effect) } : null
  }

  const branchName = body.branch_id
    ? (await db.prepare('SELECT name FROM branches WHERE id = ?').get<{ name: string }>([body.branch_id]))?.name || null
    : existing.branch_name

  // No settlement gate any more: a return is only a return and a replacement
  // is only a sale, so editing the returned side cannot "break an exchange".
  // The linked replacement sale is untouched by this edit -- it is a separate
  // sale with its own receipt, and a sale is corrected in Sales, not here.
  // The historical settlement_mode/settlement_diff_* on rows written under
  // the old model are left exactly as they were found (the UPDATE below no
  // longer names those columns), so an old return still reads correctly.
  //
  // What DOES stand in the old gate's place is the same pre-write pass POST /
  // runs: resolve each line's refund from the original sale line, and decide
  // the lot every restocked line goes back into. Both live up here, above the
  // damaged-lot reversal and every stock statement, so a line with no lot is
  // refused having touched nothing -- the Part-77 discipline the settlement
  // gate used to hold this slot for.
  const editSaleItemIds = newItems.map((i) => i.sale_item_id).filter((sid): sid is number => Number.isFinite(sid) && Number(sid) > 0)
  // The lines being replaced are read too: one whose units went back into their held lot is taken out of it again below.
  const saleItemBatchInfoForEdit = await fetchSaleItemBatchInfo(db, [...editSaleItemIds, ...existingItems.filter(wentBackToDamagedStock).map((item) => Number(item.sale_item_id))])
  const saleItemAllocationsForEdit = await fetchSaleItemAllocations(db, editSaleItemIds, returnId)
  const editBackToDamagedLot = damagedLotsToRefill(newItems, saleItemBatchInfoForEdit)
  if (namesShelfStockToo(newItems, editBackToDamagedLot, saleItemAllocationsForEdit)) return c.json(DAMAGED_STOCK_NO_ROOM, 409)

  // The refund per line: the ORIGINAL sale line's price, always -- an edit is
  // not a chance to restate what the customer paid. A manual return (no sale
  // line) has only the posted price to go on. A return against a sale is
  // priced from that sale's lines, matched exactly as POST / matches them:
  // by sale_item_id, else by product_id (capped at the recorded price).
  const editSalePriceLines = editSaleLines
  // A return recorded without a sale has only its own lines to go by: an edit may lower it, never raise it.
  if (!existing.sale_id && raisesReturnWithoutSale(existingItems, newItems)) return c.json(RETURN_WITHOUT_SALE_LOWER_ONLY, 400)
  let editRefundPrices: Array<{ unitUsd: number; unitKhr: number; fromSaleLine: boolean }>
  try {
    editRefundPrices = newItems.map((item) => {
      if (!existing.sale_id) {
        return resolveRefundUnitPrice({ saleLine: null, postedUsd: toNumber(item.applied_price_usd, 0), postedKhr: toNumber(item.applied_price_khr, 0) })
      }
      // Same rule POST / enforces through its quantity cap: a posted line on
      // a sale must name a sale item or a product, or there is no recorded
      // price to hold it to.
      if (Array.isArray(body.items) && !(Number(item.sale_item_id) > 0) && !(Number(item.product_id) > 0)) {
        throw new RefundSaleLineError('return_refund_sale_line_required', 'Each return line needs a sale item or product')
      }
      const match = matchRefundSaleLine(editSalePriceLines, item)
      return resolveRefundUnitPrice({
        saleLine: match?.line ?? null, matchedBy: match?.matchedBy,
        postedUsd: item.applied_price_usd == null ? null : toNumber(item.applied_price_usd, 0),
        postedKhr: item.applied_price_khr == null ? null : toNumber(item.applied_price_khr, 0),
      })
    })
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof RefundSaleLineError) return c.json({ error: error.message, code: error.code }, 400)
    throw error
  }

  // The replacement sale is not re-priced by this edit, so an edit that takes returned units away could leave it under its floor
  // (the units a returned unit covers are what let it sell below the catalog price). Refused before anything is written; below cost, as its last answer (PRICE_NEEDS_OK).
  let replacementBelowCost: number | null = null
  if (Array.isArray(body.items) && !isAdminControlUser(user)) {
    const floor = await editBreaksReplacementFloor(db, {
      user, returnId, exchangeRate: positiveRate(existing.exchange_rate) ?? SCHEMA_DEFAULT_EXCHANGE_RATE,
      saleLines: existing.sale_id ? editSalePriceLines : null, before: existingItems, after: newItems,
    })
    if (floor.refused != null) return c.json({ ...RETURN_EDIT_REPLACEMENT_FLOOR_REFUSAL, product_id: floor.refused }, 403)
    replacementBelowCost = floor.belowCost
  }

  const editLotPlans: Array<{ splits: Array<{ batchId: number; quantity: number }>; plainQuantity: number }> = []
  for (const [index, item] of newItems.entries()) {
    const quantity = Number(item.quantity) || 0
    const productId = Number(item.product_id) || 0
    const itemBranchId = item.branch_id || existing.branch_id || null
    if (editBackToDamagedLot[index] != null || !productId || !itemBranchId) {
      editLotPlans.push({ splits: [], plainQuantity: 0 })
      continue
    }
    const operatorBatchId = Number.isFinite(Number(item.batch_id)) && Number(item.batch_id) > 0 ? Number(item.batch_id) : null
    const plan = planReturnedDates({
      action: normalizeStockAction(item),
      dates: item.sale_item_id ? (saleItemAllocationsForEdit.get(Number(item.sale_item_id)) || []) : [],
      saleLineBatchId: item.sale_item_id ? (saleItemBatchInfoForEdit.get(item.sale_item_id)?.batch_id ?? null) : null,
      operatorBatchId,
      quantity,
    })
    if (plan.requiresLotPick) {
      const fallbackName = (await db.prepare('SELECT name FROM products WHERE id = ?').get<{ name: string }>([productId]))?.name
      const name = (item.product_name && item.product_name.trim()) || fallbackName || `product #${productId}`
      const error = new ReturnLotRequiredError(name, quantity)
      return c.json({ error: error.message, code: error.code, product_id: productId }, 400)
    }
    editLotPlans.push({ splits: plan.splits, plainQuantity: plan.plainQuantity })
  }
  // The units go back into the lot that exists at the branch NOW: a lot the branch consolidation folded into
  // another (same product, same received date) restocks as its survivor, never as the folded id.
  const editFoldedByBranch = new Map<number, number[]>()
  newItems.forEach((item, index) => {
    const lineBranch = Number(item.branch_id || existing.branch_id) || 0
    if (lineBranch && editLotPlans[index]?.splits.length) editFoldedByBranch.set(lineBranch, [...(editFoldedByBranch.get(lineBranch) || []), ...editLotPlans[index].splits.map((split) => split.batchId)])
  })
  const editSurvivors = new Map<number, Map<number, number>>()
  for (const [lineBranch, batchIds] of editFoldedByBranch) {
    const found = await foldedLotSurvivors(db, lineBranch, batchIds)
    if (found.size) editSurvivors.set(lineBranch, found)
  }
  if (editSurvivors.size) {
    for (const [index, plan] of editLotPlans.entries()) {
      const survivors = editSurvivors.get(Number(newItems[index].branch_id || existing.branch_id) || 0)
      if (!survivors || !plan.splits.length) continue
      const merged = new Map<number, number>()
      for (const split of plan.splits) {
        const batchId = survivors.get(split.batchId) ?? split.batchId
        merged.set(batchId, (merged.get(batchId) || 0) + split.quantity)
      }
      editLotPlans[index] = { splits: [...merged].map(([batchId, quantity]) => ({ batchId, quantity })), plainQuantity: plan.plainQuantity }
    }
  }

  let projectedTag: SaleReturnState | null = null
  if (linkedSale) {
    const soldLines = editSaleLines
    // The sibling returns plus the units the import recorded as already
    // returned (RET-B F4), exactly as POST / counts them.
    const siblingLines = [...await db.prepare(`SELECT ri.sale_item_id,ri.product_id,ri.quantity
      FROM return_items ri JOIN returns r ON r.id=ri.return_id
      WHERE r.sale_id=@sale AND r.id<>@return
        AND COALESCE(r.status,'completed')!='cancelled'
        AND COALESCE(r.return_scope,'customer')='customer'
      ORDER BY r.id,ri.id`).all<{ sale_item_id: number | null; product_id: number | null; quantity: number }>({ sale: existing.sale_id, return: returnId }),
    ...importedReturnLines(soldLines)]
    const proposedLines = String(existing.status || 'completed') === 'cancelled' ? [] : newItems.map((item) => ({
      sale_item_id: item.sale_item_id ?? null,
      product_id: item.product_id ?? null,
      quantity: Number(item.quantity) || 0,
    }))
    try {
      assertReturnCreateCapacity(soldLines, siblingLines, proposedLines)
    } catch (error) {
      const stockGuard = productStockGuardError(error)
      if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
      return c.json({ error: (error as Error).message }, 400)
    }
    projectedTag = projectedReturnStateForReturnEdit(soldLines, [...siblingLines, ...proposedLines])
  }

  const statements: Array<{ sql: string; params: Record<string, unknown> }> = []
  const touchedProductIds = new Set<number>()
  let movedDamagedLot = false
  const receiptId = crypto.randomUUID()
  const mutationStamp = new Date().toISOString()
  const fixedResponse = { id: returnId, updated_at: mutationStamp }
  let saleEventProvenance: { source_kind: 'return_edit'; source_id: string; generation: 0; sale_id: number } | null = null
  // Declared out here (assigned inside the batch-building try) so the audit
  // row after the commit records the values the UPDATE actually wrote.
  let returnUpdateValues: Record<string, unknown> = {}
  let productNotes: ProductNotes = {}

  // Damaged stock reversals are planned with every sellable-stock change.
  let editReversedDamaged: Awaited<ReturnType<typeof reverseDamagedLots>> = []

  // 11.13: this return's damaged lots come back out before the re-apply.
  // A lot POS already drew from can't be un-damaged (that stock left the
  // building) -- ConsumedDamagedStockError blocks the edit outright.
  try {
    const damagedLots = await db.prepare(`SELECT product_id,product_name,branch_id,batch_id,quantity,quantity_remaining,unit_cost_usd,
      reason,created_by_user_id,created_by_user_name FROM damaged_stock_lots WHERE return_id=@returnId ORDER BY id`)
      .all<{
        product_id: number; product_name: string | null; branch_id: number | null; batch_id: number | null
        quantity: number; quantity_remaining: number; unit_cost_usd: number | null; reason: string | null
        created_by_user_id: number | string | null; created_by_user_name: string | null
      }>({ returnId: id })
    for (const lot of damagedLots) {
      if (Number(lot.quantity_remaining) < Number(lot.quantity)) {
        throw new ConsumedDamagedStockError(String(lot.product_name || `product #${lot.product_id}`), Number(lot.quantity) - Number(lot.quantity_remaining))
      }
    }
    editReversedDamaged = damagedLots.map((lot) => ({
      product_id: lot.product_id, product_name: lot.product_name, branch_id: lot.branch_id,
      batch_id: lot.batch_id ?? null, quantity: Number(lot.quantity), unit_cost_usd: lot.unit_cost_usd ?? null, reason: lot.reason ?? null,
      created_by_user_id: lot.created_by_user_id ?? null, created_by_user_name: lot.created_by_user_name ?? null,
    }))
    if (damagedLots.length) statements.push({ sql: 'DELETE FROM damaged_stock_lots WHERE return_id=@returnId', params: { returnId: id } })
    for (const lot of editReversedDamaged) {
      statements.push({
        sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id, movement_type, quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, reference_id, user_id, user_name, batch_id)
              VALUES (@product_id, @product_name, @branch_id, '${DAMAGE_REVERSAL_MOVEMENT}', @quantity, @unit_cost_usd, NULL, ROUND(@unit_cost_usd * ABS(@quantity), 4), NULL, @reason, @reference_id, @user_id, @user_name, @batch_id)`,
        params: {
          product_id: lot.product_id,
          product_name: lot.product_name,
          branch_id: lot.branch_id,
          quantity: -lot.quantity,
          unit_cost_usd: lot.unit_cost_usd ?? null,
          reason: `Return #${existing.return_number} updated - reversing damaged stock`,
          reference_id: id,
          user_id: user?.id ?? null,
          user_name: actorSnapshot(user),
          // 0084: the original sale lot the damaged units belonged to.
          batch_id: lot.batch_id,
        },
      })
    }
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof ConsumedDamagedStockError) return c.json({ error: error.message }, 400)
    throw error
  }

  // Every reversal and restock below joins the guarded atomic edit batch.
  try {

  // Reverse the stock effect of every existing item that had been restocked.
  // Per-lot aware: a return that recorded its restock split into
  // return_item_batch_allocations (POST / and this edit both write it now)
  // reverses each exact lot with strict transaction-time availability guards.
  // Old aggregate-only returns may reverse only the actual unlotted residual;
  // consumed/merged lot stock fails closed instead of taking unrelated units.
  const existingItemIds = existingItems.map((it) => Number(it.id)).filter((n) => Number.isFinite(n) && n > 0)
  const existingReturnAllocations = await fetchReturnItemBatchAllocations(db, existingItemIds)
  // Lots the consolidation folded: the reversal takes the units out of the lot that exists NOW.
  const reversalSurvivors = new Map<number, Map<number, number>>()
  for (const [index, effect] of existingLineEffects.entries()) {
    if (!effect?.redirected) continue
    const item = existingItems[index]
    const wanted = [...(existingReturnAllocations.get(Number(item.id)) || []).map((alloc) => Number(alloc.batch_id)), ...(item.batch_id != null ? [Number(item.batch_id)] : [])]
    const found = await foldedLotSurvivors(db, effect.effectBranchId, wanted)
    const merged = reversalSurvivors.get(effect.effectBranchId) || new Map<number, number>()
    for (const [folded, survivor] of found) merged.set(folded, survivor)
    reversalSurvivors.set(effect.effectBranchId, merged)
  }
  for (const [itemIndex, item] of existingItems.entries()) {
    const refilledLotId = wentBackToDamagedStock(item) ? saleItemBatchInfoForEdit.get(Number(item.sale_item_id))?.damaged_lot_id ?? null : null
    if (!(item.return_to_stock || refilledLotId != null) || !item.product_id || !item.branch_id) continue
    const productId = item.product_id
    const reversalEffect = existingLineEffects[itemIndex]?.redirected ? existingLineEffects[itemIndex] : null
    const branchIdForItem = reversalEffect ? reversalEffect.effectBranchId : item.branch_id
    if (refilledLotId != null) {
      movedDamagedLot = true
      statements.push(...soldDamagedLotStatements({
        lotId: refilledLotId, productId, productName: item.product_name, branchId: branchIdForItem, quantity: -(Number(item.quantity) || 0), reversesReturn: true,
        reason: `Return #${existing.return_number} updated - reversing previous restock`, reference: id, userId: user?.id ?? null, userName: actorSnapshot(user),
        ...(reversalEffect ? { effect: { branchName: reversalEffect.effectName, addressedName: editAddressedLabel(reversalEffect) } } : {}),
      }) as Array<{ sql: string; params: Record<string, unknown> }>)
      continue
    }
    touchedProductIds.add(productId)
    const survivorOf = (batchId: number): number => reversalEffect ? reversalSurvivors.get(reversalEffect.effectBranchId)?.get(Number(batchId)) ?? batchId : batchId
    let plainRemainder = Number(item.quantity) || 0
    // 0084: which lots this reversal actually drew from -- the movement row
    // stamps a batch_id only when ONE lot covered the whole quantity.
    const reversalLots: Array<{ batchId: number; quantity: number }> = []
    const recordedAllocs = existingReturnAllocations.get(Number(item.id)) || []
    if (recordedAllocs.length) {
      for (const alloc of recordedAllocs) {
        const give = Math.min(alloc.quantity, plainRemainder)
        if (give <= 0) continue
          const reversalBatchId = survivorOf(alloc.batch_id)
          statements.push(bulkAssertion(`EXISTS(SELECT 1 FROM product_batches pb JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id
            WHERE pb.id=@batchId AND pb.variant_product_id=@productId AND bbs.branch_id=@branchId AND bbs.quantity>=@quantity)`,
            { batchId: reversalBatchId, productId, branchId: branchIdForItem, quantity: give }))
          statements.push(...planRemoveStockFromBatch({ batchId: reversalBatchId, productId, branchId: branchIdForItem, quantity: give }).statements
            .map((statement) => ({ sql: statement.sql, params: statement.params as Record<string, unknown> })))
          reversalLots.push({ batchId: reversalBatchId, quantity: give })
          plainRemainder -= give
      }
    } else if (item.batch_id != null) {
      // Legacy return (no recorded split): reverse its single recorded lot.
        const legacyBatchId = survivorOf(item.batch_id)
        statements.push(bulkAssertion(`EXISTS(SELECT 1 FROM product_batches pb JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id
          WHERE pb.id=@batchId AND pb.variant_product_id=@productId AND bbs.branch_id=@branchId AND bbs.quantity>=@quantity)`,
          { batchId: legacyBatchId, productId, branchId: branchIdForItem, quantity: plainRemainder }))
        statements.push(...planRemoveStockFromBatch({ batchId: legacyBatchId, productId, branchId: branchIdForItem, quantity: plainRemainder }).statements
          .map((statement) => ({ sql: statement.sql, params: statement.params as Record<string, unknown> })))
        reversalLots.push({ batchId: legacyBatchId, quantity: plainRemainder })
        plainRemainder = 0
    }
    if (plainRemainder > 0) {
      statements.push(bulkAssertion(`COALESCE((SELECT quantity FROM branch_stock WHERE product_id=@productId AND branch_id=@branchId),0)
        - COALESCE((SELECT SUM(bbs.quantity) FROM branch_batch_stock bbs JOIN product_batches pb ON pb.id=bbs.batch_id
          WHERE pb.variant_product_id=@productId AND bbs.branch_id=@branchId),0) >= @quantity`,
        { productId, branchId: branchIdForItem, quantity: plainRemainder }))
      statements.push({
        sql: `UPDATE branch_stock SET quantity=quantity-@quantity WHERE product_id=@product_id AND branch_id=@branch_id`,
        params: { product_id: productId, branch_id: branchIdForItem, quantity: plainRemainder },
      })
    }
    statements.push({
      sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id${reversalEffect ? ', branch_name, addressed_branch_name' : ''}, movement_type, quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, reference_id, user_id, user_name, batch_id)
            VALUES (@product_id, @product_name, @branch_id${reversalEffect ? ', @branch_name, @addressed_branch_name' : ''}, 'return_reversal', @quantity, @unit_cost_usd, @unit_cost_khr, ROUND(@unit_cost_usd * ABS(@quantity), 4), ROUND(@unit_cost_khr * ABS(@quantity), 4), @reason, @reference_id, @user_id, @user_name, @batch_id)`,
      params: {
        product_id: productId,
        product_name: item.product_name,
        branch_id: branchIdForItem,
        ...(reversalEffect ? { branch_name: reversalEffect.effectName, addressed_branch_name: editAddressedLabel(reversalEffect) } : {}),
        quantity: -(Number(item.quantity) || 0),
        unit_cost_usd: item.cost_price_usd ?? null,
        unit_cost_khr: item.cost_price_khr ?? null,
        reason: `Return #${existing.return_number} updated - reversing previous restock`,
        reference_id: id,
        user_id: user?.id ?? null,
        user_name: actorSnapshot(user),
        // 0084: attributable only when one lot covered the whole reversal.
        batch_id: reversalLots.length === 1 && reversalLots[0].quantity === (Number(item.quantity) || 0) ? reversalLots[0].batchId : null,
      },
    })
  }

  // Old per-lot rows are reversed above; drop them before the re-apply writes
  // fresh ones for the edited item set (delete allocations first -- they
  // reference the return_items rows deleted on the next line).
  statements.push({ sql: 'DELETE FROM return_item_batch_allocations WHERE return_item_id IN (SELECT id FROM return_items WHERE return_id = @return_id)', params: { return_id: id } })
  statements.push({ sql: 'DELETE FROM return_items WHERE return_id = @return_id', params: { return_id: id } })

  let totalRefundUsd = 0
  let totalRefundKhr = 0
  for (const [itemIndex, item] of newItems.entries()) {
    const quantity = Number(item.quantity) || 0
    const refundUnitUsd = editRefundPrices[itemIndex]?.unitUsd ?? 0
    const refundUnitKhr = editRefundPrices[itemIndex]?.unitKhr ?? 0
    const totalUsd = Number((refundUnitUsd * quantity).toFixed(2))
    const totalKhr = Math.round(refundUnitKhr * quantity)
    const stockAction = normalizeStockAction(item)
    const heldLotId = editBackToDamagedLot[itemIndex]
    const returnToStock = stockAction === 'restock' && heldLotId == null
    const itemBranchId = item.branch_id || existing.branch_id || null
    totalRefundUsd += totalUsd
    totalRefundKhr += totalKhr

    const itemSplits: ReturnBatchSplit[] = []
    let resolvedBatchId: number | null = null
    const plan = editLotPlans[itemIndex] || { splits: [], plainQuantity: 0 }
    const fallbackReceive = returnToStock && item.product_id && itemBranchId && plan.plainQuantity > 0 ? planReceiveBatchStock({
      productId: item.product_id, branchId: itemBranchId, quantity: plan.plainQuantity,
      receivedDate: existing.received_business_date || new Date(Date.parse(mutationStamp) + 7 * 60 * 60 * 1000).toISOString().slice(0, 10),
      provenanceKey: `return-edit:${id}:${itemIndex}`, notes: 'Received from customer return; original received date unavailable',
    }) : null
    const fallbackParams = fallbackReceive ? { returnBatchKey: fallbackReceive.batchKey } : {}
    const fallbackBatchSql = '(SELECT id FROM product_batches WHERE variant_product_id=@product_id AND batch_key=@returnBatchKey)'
    const recordedBatchSql = fallbackReceive && !plan.splits.length ? fallbackBatchSql : '@batch_id'
    if (heldLotId != null && item.product_id && itemBranchId) {
      const label = editLabelFor(Number(itemBranchId) || null)
      movedDamagedLot = true
      statements.push(...soldDamagedLotStatements({
        lotId: heldLotId, productId: item.product_id, productName: item.product_name || null, branchId: itemBranchId, quantity,
        reason: `Return #${existing.return_number} updated: ${body.reason || existing.reason}`, reference: id, userId: user?.id ?? null, userName: actorSnapshot(user),
        ...(label ? { effect: label } : {}),
      }) as Array<{ sql: string; params: Record<string, unknown> }>)
    }
    if (returnToStock && item.product_id && itemBranchId) {
      // The lots were decided above, before any write: the sale's own lots
      // (last-drawn first), the operator's pick, or a refusal. Nothing here
      // invents a destination.
      for (const split of plan.splits) {
        statements.push(bulkAssertion('EXISTS(SELECT 1 FROM product_batches WHERE id=@batchId AND variant_product_id=@productId)',
          { batchId: split.batchId, productId: item.product_id }))
        statements.push(...backToReceivedDateStatements({ productId: item.product_id, branchId: itemBranchId, batchId: split.batchId, quantity: split.quantity }) as typeof statements)
        if (plan.splits.length === 1 && split.quantity === quantity) resolvedBatchId = split.batchId
        itemSplits.push({ batchId: split.batchId, branchId: itemBranchId, quantity: split.quantity, saleItemId: item.sale_item_id ?? null })
      }
      if (fallbackReceive) statements.push(...fallbackReceive.statements.map((statement) => ({ sql: statement.sql, params: statement.params as Record<string, unknown> })))
      touchedProductIds.add(item.product_id)
    }

    if (stockAction === 'damaged' && item.product_id && itemBranchId) {
      const originalBatchId = item.sale_item_id ? (saleItemBatchInfoForEdit.get(item.sale_item_id)?.batch_id ?? null) : null
      const choice = resolveDamagedReturnChoice(item)
      if (!choice.ok) return c.json({ error: choice.error }, 400)
      for (const part of damagedReturnParts(plan, originalBatchId, quantity)) {
        const damagedStatements = planDamagedReturnLine({
          productId: item.product_id, productName: item.product_name || null,
          branchId: itemBranchId, batchId: part.batchId,
          returnIdSql: '@return_id', quantity: part.quantity,
          reason: String(body.reason || existing.reason || '') || null,
          userId: user?.id ?? null, userName: actorSnapshot(user),
          tag: choice.tag, disposition: choice.disposition,
          unitCostUsd: item.cost_price_usd ?? null, unitCostKhr: item.cost_price_khr ?? null,
        })
        statements.push(...damagedStatements.map((statement) => ({
          sql: statement.sql,
          params: { ...(statement.params as Record<string, unknown>), return_id: id },
        })))
      }
      for (const split of plan.splits) itemSplits.push({ batchId: split.batchId, branchId: itemBranchId, quantity: split.quantity, saleItemId: item.sale_item_id ?? null })
    }

    statements.push({
      sql: `INSERT INTO return_items (return_id, sale_item_id, product_id, product_name, quantity, applied_price_usd, applied_price_khr, cost_price_usd, cost_price_khr, total_usd, total_khr, return_to_stock, stock_action, branch_id, batch_id)
            VALUES (@return_id, @sale_item_id, @product_id, @product_name, @quantity, @applied_price_usd, @applied_price_khr, @cost_price_usd, @cost_price_khr, @total_usd, @total_khr, @return_to_stock, @stock_action, @branch_id, ${recordedBatchSql})`,
      params: {
        return_id: id,
        stock_action: stockAction,
        sale_item_id: item.sale_item_id || null,
        product_id: item.product_id || null,
        product_name: item.product_name || null,
        quantity,
        applied_price_usd: refundUnitUsd,
        applied_price_khr: refundUnitKhr,
        cost_price_usd: item.cost_price_usd ?? null,
        cost_price_khr: item.cost_price_khr ?? null,
        total_usd: totalUsd,
        total_khr: totalKhr,
        return_to_stock: returnToStock ? 1 : 0,
        branch_id: itemBranchId,
        batch_id: resolvedBatchId, ...fallbackParams,
      },
    })

    // Allocation rows must follow their own return_item immediately. The
    // newest-id subquery is evaluated before any later item insert, so two
    // edited lines with multiple lots cannot bind every split to the last
    // line in the request.
    for (const split of itemSplits) {
      statements.push({
        sql: `INSERT INTO return_item_batch_allocations (return_item_id, sale_item_id, batch_id, branch_id, quantity)
              VALUES ((SELECT id FROM return_items WHERE return_id=@return_id ORDER BY id DESC LIMIT 1), @sale_item_id, @batch_id, @branch_id, @quantity)`,
        params: {
          return_id: id,
          sale_item_id: split.saleItemId ?? null,
          batch_id: split.batchId,
          branch_id: split.branchId ?? null,
          quantity: split.quantity,
        },
      })
    }

    if (fallbackReceive) statements.push({
      sql: `INSERT INTO return_item_batch_allocations(return_item_id,sale_item_id,batch_id,branch_id,quantity)
        VALUES((SELECT id FROM return_items WHERE return_id=@return_id ORDER BY id DESC LIMIT 1),@sale_item_id,${fallbackBatchSql},@branch_id,@quantity)`,
      params: { return_id: id, sale_item_id: item.sale_item_id || null, product_id: item.product_id,
        branch_id: itemBranchId, quantity: plan.plainQuantity, ...fallbackParams },
    })
    if (returnToStock && item.product_id && itemBranchId) {
      const editRestockLabel = editLabelFor(Number(itemBranchId) || null)
      statements.push({
        sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id${editRestockLabel ? ', branch_name, addressed_branch_name' : ''}, movement_type, quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, reference_id, user_id, user_name, batch_id)
              VALUES (@product_id, @product_name, @branch_id${editRestockLabel ? ', @branch_name, @addressed_branch_name' : ''}, 'return', @quantity, @unit_cost_usd, @unit_cost_khr, ROUND(@unit_cost_usd * ABS(@quantity), 4), ROUND(@unit_cost_khr * ABS(@quantity), 4), @reason, @reference_id, @user_id, @user_name, ${recordedBatchSql})`,
        params: {
          product_id: item.product_id,
          product_name: item.product_name || null,
          branch_id: itemBranchId,
          ...(editRestockLabel ? { branch_name: editRestockLabel.branchName, addressed_branch_name: editRestockLabel.addressedName } : {}),
          quantity,
          unit_cost_usd: item.cost_price_usd ?? null,
          unit_cost_khr: item.cost_price_khr ?? null,
          reason: `Return #${existing.return_number} updated: ${body.reason || existing.reason}`,
          reference_id: id,
          user_id: user?.id ?? null,
          user_name: actorSnapshot(user),
          // 0084: same single-lot-covers-all rule as the create path.
          batch_id: itemSplits.length === 1 && itemSplits[0].quantity === quantity ? itemSplits[0].batchId : null, ...fallbackParams,
        },
      })
    }
  }

  for (const productId of touchedProductIds) {
    statements.push({
      sql: `UPDATE products SET stock_quantity = (SELECT COALESCE(SUM(quantity), 0) FROM branch_stock WHERE product_id = @productId), updated_at = CURRENT_TIMESTAMP WHERE id = @productId`,
      params: { productId },
    })
  }

  // The edited refund is split again against the sale's debt (owner, 29 Sep
  // 2026): the debt it lowers first, the rest cash in its recorded currency.
  const editRefundCurrency = existing.refund_currency === 'KHR' ? 'KHR' : 'USD'
  let editOwedReductionUsd = 0
  let editRefundRate = positiveRate(existing.exchange_rate) ?? SCHEMA_DEFAULT_EXCHANGE_RATE
  if (linkedSale) {
    const money = (await readSalesReturnMoney(db, [linkedSale.id])).get(linkedSale.id)
    if (!money) return c.json({ error: 'Original sale not found' }, 400)
    editRefundRate = positiveRate(money.sale.exchange_rate) ?? editRefundRate
    try {
      const plan = planReturnMoney({ sale: money.sale, recompute: [returnId], returns: money.returns.map(row => ({
        id: Number(row.id), active: row.status !== 'cancelled', owedReductionUsd: row.owed_reduction_usd,
        ...(Number(row.id) === returnId ? { refundUsd: Number(totalRefundUsd.toFixed(2)), currency: editRefundCurrency } : { refundUsd: row.total_refund_usd, currency: row.refund_currency }),
      })) })
      editOwedReductionUsd = plan.owedReductionUsd.get(returnId) ?? 0
      if (plan.reopensPaidSaleDebt) return c.json({ error: RETURN_REOPENS_PAID_SALE_DEBT_ERROR, code: RETURN_REOPENS_PAID_SALE_DEBT }, 409)
    } catch (error) {
      if (error instanceof ReturnMoneyError) return c.json({ error: error.message, code: error.code }, 409)
      throw error
    }
  }
  // How the edited refund is paid back. A return that names its methods and would now pay back another amount names them again; one that names none stays as it was.
  const editDue = { due_usd: refundCashUsd(Number(totalRefundUsd.toFixed(2)), editOwedReductionUsd), was_usd: refundCashUsd(existing.total_refund_usd, Number(existing.owed_reduction_usd) || 0) }
  let editRefund: CheckedRefund | null = null
  if (canonicalIntent.refund_payments !== undefined) {
    const methods = await db.prepare("SELECT (SELECT value FROM settings WHERE key='pos_payment_methods') AS methods,(SELECT value FROM settings WHERE key='pos_payment_method_kinds') AS kinds").get<{ methods: string | null; kinds: string | null }>()
    try {
      editRefund = requestedRefund(canonicalIntent, { dueUsd: editDue.due_usd, rate: editRefundRate, methods: methods?.methods, kinds: methods?.kinds })
    } catch (error) {
      if (error instanceof RefundPartsError) return c.json({ error: error.message, code: error.code, params: error.params }, 400)
      throw error
    }
  } else if (storedRefund(existing) && editDue.due_usd !== editDue.was_usd) {
    const name = `${String(existing.return_number || `#${returnId}`)}: $${editDue.due_usd.toFixed(2)} (before: $${editDue.was_usd.toFixed(2)})`
    return c.json({ error: `This edit changes what is paid back. ${name}. Say how it is paid.`, code: 'return_refund_amount_changed', params: { returns: name },
      refunds: [{ id: returnId, return_number: existing.return_number ?? null, ...editDue, exchange_rate: editRefundRate }] }, 409)
  }
  if (!editRefund && editRefundCurrency === 'KHR' && editDue.due_usd > 0 && !(Math.round(totalRefundKhr) > 0)) {
    return c.json({ error: 'This return has no riel price to refund in riel. Refund it in dollars.', code: 'return_refund_khr_unavailable' }, 400)
  }

  // Named so the audit row below records the values this statement actually
  // wrote -- a recomputed copy would be a second source of truth that can
  // drift from the UPDATE it claims to describe.
  returnUpdateValues = {
    reason: body.reason || existing.reason,
    return_type: body.return_type || existing.return_type,
    notes: body.notes !== undefined ? body.notes : existing.notes,
    // The refund is derived from the sale lines, not accepted from the
    // client: a posted total is exactly the "restate what was paid" the
    // line-level resolution above exists to prevent.
    total_refund_usd: Number(totalRefundUsd.toFixed(2)),
    total_refund_khr: Math.round(totalRefundKhr),
    owed_reduction_usd: editOwedReductionUsd,
    refund_currency: editRefund?.currency ?? editRefundCurrency,
    ...editRefund?.columns,
    branch_id: body.branch_id || existing.branch_id,
    branch_name: branchName,
  }
  statements.push({
    sql: `UPDATE returns SET reason=@reason, return_type=@return_type, notes=@notes,
          total_refund_usd=@total_refund_usd, total_refund_khr=@total_refund_khr,
          owed_reduction_usd=@owed_reduction_usd, refund_currency=@refund_currency,${editRefund ? REFUND_COLUMNS.map((column) => ` ${column}=@${column},`).join('') : ''}
          branch_id=@branch_id, branch_name=@branch_name, updated_at=@updated_at WHERE id=@id`,
    params: {
      ...returnUpdateValues,
      updated_at: mutationStamp,
      id,
    },
  })

  const expectedReturnRevision = Number(existing.write_revision)
  statements.unshift(
    { sql: 'DELETE FROM return_bulk_guards', params: {} },
    { sql: 'DELETE FROM sale_bulk_guards', params: {} },
    {
      sql: `INSERT INTO return_bulk_guards(guard_value)
            SELECT CASE WHEN (
              NOT EXISTS(SELECT 1 FROM system_flags WHERE key='maintenance')
              AND EXISTS(SELECT 1 FROM returns WHERE id=@id)
              AND COALESCE((SELECT revision FROM return_write_revisions WHERE return_id=@id),0)=@revision
            ) THEN 1 ELSE 0 END`,
      params: { id: returnId, revision: expectedReturnRevision },
    },
    ...(editResolver.guards().length ? [effectGuardStatement(editResolver.guards())!] : []),
  )
  let eventBytes = 0
  if (linkedSale) {
    statements.splice(3, 0,
      saleRevisionGuard(linkedSale.id, Number(linkedSale.write_revision)),
      bulkAssertion(`
        COALESCE((SELECT sale_status FROM sales WHERE id=@sale),'completed')=@status
        AND COALESCE((SELECT status_before_return FROM sales WHERE id=@sale),'')=@beforeReturn
      `, {
        sale: linkedSale.id,
        status: String(linkedSale.sale_status || 'completed'),
        beforeReturn: String(linkedSale.status_before_return || ''),
      }),
    )
    const tagWrite = saleReturnTagWrite(linkedSale, projectedTag, linkedSale.id, mutationStamp)
    if (tagWrite) {
      statements.push(tagWrite.statement)
      const { before: statusBefore, after: statusAfter } = tagWrite
      const event = buildSaleRecordEventsInsert([{
        saleId: linkedSale.id,
        sourceKind: 'return_edit', sourceId: receiptId, generation: 0,
        kind: 'status_changed', via: 'apply',
        subject: existing.return_number == null ? null : String(existing.return_number),
        actorId: authenticatedActorId, actorUsername: actorSnapshot(user), occurredAt: mutationStamp,
        changes: [{
          field: 'sale_status',
          before: { state: 'known_value', value: statusBefore },
          after: { state: 'known_value', value: statusAfter },
        }],
      }])!
      eventBytes = event.eventsBytes
      statements.push(event.statement)
      saleEventProvenance = { source_kind: 'return_edit', source_id: receiptId, generation: 0, sale_id: linkedSale.id }
    }
  }
  statements.push(
    { sql: 'DELETE FROM return_bulk_guards', params: {} },
    { sql: 'DELETE FROM sale_bulk_guards', params: {} },
  )
  statements.push({
    sql: `INSERT INTO return_mutation_receipts(
      id,actor_id,return_id,sale_id,mutation_kind,request_id,request_digest,request_json,response_json,occurred_at
    ) VALUES(@receipt,@actor,@returnId,@saleId,'edit',@request,@digest,@requestJson,@responseJson,@occurredAt)`,
    params: {
      receipt: receiptId, actor: authenticatedActorId, returnId,
      saleId: existing.sale_id || null, request: requestId, digest: requestDigest,
      requestJson, responseJson: JSON.stringify(fixedResponse), occurredAt: mutationStamp,
    },
  })
  const hasStockWrite = touchedProductIds.size > 0 || movedDamagedLot || editReversedDamaged.length > 0 || newItems.some(item => normalizeStockAction(item) === 'damaged')
  assertSaleRecordBatchBounds(hasStockWrite ? stockTransactionStatementCount(statements.length) : statements.length, canonicalIntent, eventBytes)
  if (replacementBelowCost != null) statements.push(PRICE_NEEDS_OK)

  if (hasStockWrite) {
    const own = { source: `return:${id}`, receipt: [linkedSale?.receipt_number, existing.return_number].filter(Boolean).join(' / ') }
    const { notes } = await executeGoodsMove(db, statements, {
      user: { ...user, id: authenticatedActorId }, policy: 'retry', away: [{ ...own, products: [] }],
      back: [{ ...own, products: productsGivenBack(newItems), dates: editLotPlans.flatMap((plan) => plan.splits.map((split) => split.batchId)) }],
    })
    // An edit that leaves units standing is no news about the product.
    productNotes = { ...notes, products_kept: undefined }
  } else await db.batch(statements)

  } catch (error) {

    const stockGuard = productStockGuardError(error)

    if (stockGuard) return c.json(productStockGuardAnswer(stockGuard), 409)
    // All lot, branch, return-item and receipt writes share db.batch; a
    // conflict/storage failure rolls them all back before retry inspection.
    const retry = await db.prepare(`SELECT return_id,request_digest,response_json FROM return_mutation_receipts
      WHERE actor_id=@actor AND mutation_kind='edit' AND request_id=@request`)
      .get<{ return_id: number; request_digest: string; response_json: string }>({ actor: authenticatedActorId, request: requestId })
    if (retry) {
      if (Number(retry.return_id) === returnId && retry.request_digest === requestDigest) {
        // F8: a replay means an earlier attempt committed and its acknowledgement was lost -- possibly before that attempt's own bump ran. The bump is idempotent, so the replay repeats it before answering.
        await bumpVersions(c.env, RETURN_WRITE_CACHE_NAMESPACES)
        return c.json(JSON.parse(retry.response_json) as { id: number; updated_at: string })
      }
      return c.json({ error: 'client_request_id was already used with different return edit data.', code: 'idempotency_conflict' }, 409)
    }
    if (replacementBelowCost != null && stoppedForPrice(error)) return c.json({ ...RETURN_EDIT_REPLACEMENT_FLOOR_REFUSAL, product_id: replacementBelowCost }, 403)
    const damagedRefusal = soldDamagedLotRefusal(error)
    if (damagedRefusal) return c.json(damagedRefusal, 409)
    if (error instanceof SaleRecordEventError) {
      return c.json({ error: error.message, code: 'return_edit_too_large' }, 400)
    }
    const transactionRefusal = stockTransactionRefusal(error)
    if (transactionRefusal) return c.json(transactionRefusal, 503)
    if (/return_bulk_guards|sale_bulk_guards|CHECK constraint failed: guard_value/i.test((error as Error).message)) {
      return c.json({ error: 'Return or linked sale changed. Refresh before retrying.', code: 'write_conflict', conflict: true }, 409)
    }
    return c.json(unexpectedFailureBody('returns', error, 'The return could not be updated. Nothing was saved. Try again.', 'return_edit_failed'), 500)
  }

  // The row used to carry the submitted reason and nothing else, so the
  // Audit Log could not say what a return edit actually changed. Every field
  // this handler writes is now diffed against the pre-edit row.
  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'update', 'return', id, {
    reason: body.reason,
    ...(saleEventProvenance ? { record_event: saleEventProvenance } : {}),
  }, changedFields(existing as unknown as Record<string, unknown>, returnUpdateValues, {
    keys: Object.keys(returnUpdateValues),
  }))
  await bumpVersions(c.env, RETURN_WRITE_CACHE_NAMESPACES)
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'return_edit', id: Number(id) }))
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update' }))
  c.executionCtx.waitUntil(broadcast(c.env, 'returns', { action: 'update', id: Number(id) }))
  if (existing.sale_id) {
    c.executionCtx.waitUntil(broadcast(c.env, 'sales', { action: 'update', id: existing.sale_id }))
  }

  return c.json({ ...fixedResponse, ...productNotes })
})

export default app
