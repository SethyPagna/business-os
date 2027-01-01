import { getInventoryCheckAccess } from '../lib/inventoryCheckAccess'
import type { RequestMetrics } from '../lib/requestMetrics'
import { getPlanLimits } from '../lib/planTier'
import { productStockGuardError, productHasStockSql, productStockGuardStatement, assertProductsActive } from '../lib/productStockGuard'
import { ReceivingBranchError, requireReceivingBranch, receivingBranchAssertion, isReceivingBranchError, RECEIVING_BRANCH_INACTIVE } from '../lib/receivingBranch'
import { Hono, type Context } from 'hono'
import { acquisitionCostResponses, dropUnseenBlankSupplier, hasAcquisitionCostInput } from '../lib/acquisitionCostAccess'
import { getDb, type D1Compat } from '../lib/db'
import { icTasksNamespace } from '../lib/inventoryCheckTasks'
import { ordinaryBusinessBatch, runOrdinaryBusinessWrite } from '../lib/businessMaintenanceGuard'
import { executeStockTransaction, stockTransactionRefusal, StockTransactionOutcomeUnknownError } from '../lib/stockTransaction'

// Positive answers only: a missing schema is re-probed on the next call, a
// present one stays present for the isolate (migrations only add).
const OPERATION_WRITE_SCHEMA: readonly SchemaObject[] = [
  { kind: 'table', name: 'fee_operation_receipts' },
  { kind: 'trigger', name: 'transfer_receipts_require_provenance_insert' },
]
let operationWritesAvailable = false

/** Fail closed until the complete additive release schema is available. */
async function operationWritesReady(db: ReturnType<typeof getDb>): Promise<boolean> {
  if (operationWritesAvailable) return true
  try {
    operationWritesAvailable = await schemaObjectsPresent(db, OPERATION_WRITE_SCHEMA)
    return operationWritesAvailable
  } catch {
    return false
  }
}
import { businessToday, localDateAtOrAfter, localDateAtOrBefore } from '../lib/businessDateWindow'
import { continuousReadWindowSql, parseContinuousReadWindow, walksByIdThroughTable } from '../lib/continuousReadWindow'
import { attachBatchCounts } from '../lib/productBatches'
import { INTRA_FAMILY_NAME_BARCODE_SQL, paginateProductFamilies } from '../lib/familyPagination'
import { readSwitch } from '../lib/readSwitches'
import { buildProductSalesLedgerSql } from '../lib/productSalesLedger'
import { getFamilyStockStats } from '../lib/familyStockStats'
import { loadLowStockConfig, lowStockThresholdSql, type LowStockConfig } from '../lib/lowStockSettings'
import { requireAuth, type SessionUser } from '../lib/auth'
import { audit, changedFields } from '../lib/audit'
import { getPermissionTier, getActionTier, isAdminControlUser } from '../lib/permissions'
import { REASON_ADMIN_ONLY, STOCK_REASON_MAX_LENGTH, keepsMarkedReasons, markHistory, normalizeReasons, readReasons, reasonsToSave, savedReasons, stockReasonTooLong, type InventoryReason } from '../lib/stockReason'
import { askStockCorrection } from '../lib/stockKindRule'
import type { RemovalKind } from '../lib/removalLosses'
import { stockMutationRequestIdMissing, STOCK_MUTATION_REQUEST_ID_REQUIRED, StockMutationBudgetError, withStockMutationReceipt, executeStockMutationBatch, approvalClaimOf, stockMutationWasWritten, type StockMutationAtomicMark } from '../lib/stockMutationReceipt'
import { maybeQueueForReview } from '../lib/reviewGate'
import { broadcast } from '../durable-objects/broadcastHub'
import { bumpVersion, bumpVersions } from '../lib/cache'
import { findIdentityMatch, identityBarcodeKey, type ProductIdentityRow } from '../lib/productIdentity'
import { buildIssueStateClauses, buildLikeAliasClause, foldNativeDigits, tokenizeSearchWords } from '../lib/searchMatch'
import { buildFamilyRelevanceOrderSql, buildProductSearchQuery, parseRankedIds } from '../lib/productSearchQuery'
import { fifoRemovalAllocations, isStockRemovalConflict, listBatchesForProduct, parseReceiptSellingPrice, planBranchStockRemoval, planMovementLotShares, planReceiptSellingPrice, planRemovalLotRecord, planReceiveBatchStock, planRemoveStockAcrossBatches, prepareReceiptLotTarget, receiveBatchStock, restoreBatchStockStatements, InsufficientBatchStockError, type ReceiptCostPreimage, type ReceiptSellingPriceRow, type StockWriteStatement } from '../lib/productBatches'
import { applyMovementRevert, movementReasonLocked, movementReasonLockedSql, type RevertMovementRow } from '../lib/stockRevert'
import { isStorableDate, normalizeTypedDate } from '../lib/batchCode'
import { appendReceiptNotes, FREE_GOODS_REASON_NOTE, FREE_QUANTITY_NOT_RECEIPT, parseFreeQuantity, stockReceiptGateCode, stockReceiptGateMessage } from '../lib/stockReceiptGate'
import { effectiveUnitCost } from '../lib/stockSessionMath'
import { hasColumn } from '../lib/schemaProbe'
import { parseDatedStockCountEntries, buildDatedStockCountPlan } from '../lib/datedStockCountRoute'
import { planDatedCountStock, stockToZeroRefusal } from '../lib/importStockPlan'
import { applyDatedStockCountPlan, DatedStockCountConflictError } from '../lib/datedStockCountApply'
import { parseRawDatedCountRows, resolveDatedStockCountRows } from '../lib/datedStockCountResolve'
import { applyDatedStockCountDecisions, datedCountRowsNeedingRights, PRODUCT_DISCOUNT_PRICE_REFUSAL, refusedRowNumbers, type DatedCountDecision } from '../lib/datedStockCountDecisions'
import { formatStockChangeTelegramLines, formatTransferTelegramLines, sendTelegramEvent } from '../lib/telegram'
import { TRANSFER_DIRECTION_ERROR, transferDirectionError } from '../lib/branchRoleGuards'
import { catalogCostRecomputeIfChangedStatement, mirrorCostColumns, roundStoredCost } from '../lib/catalogCostRecompute'
import {
  CANONICAL_BRANCH_CONFIGURATION_CODE,
  CANONICAL_BRANCH_CONFIGURATION_ERROR,
  CANONICAL_TRANSFER_BRANCHES_SQL,
  CanonicalBranchConfigurationError,
  isCanonicalTransferSelection,
  resolveCanonicalTransferPair,
  type CanonicalTransferBranchRow,
  type CanonicalTransferPair,
} from '../lib/canonicalBranchIdentity'
import type { Env } from '../index'
import { actorSnapshot } from '../lib/actorSnapshot'
import { planTransferOperation, transferRefusal } from '../lib/transferOperation'
import { RESOLVED_BRANCH_NAME_COLUMN, movementBranchNameSql, withResolvedBranchName } from '../lib/movementBranchName'
import { RESOLVED_ACTOR_NAME_COLUMN, movementActorNameSql, withResolvedActorName } from '../lib/movementActorName'
import { movementReferenceSelectSql } from '../lib/movementReference'
import { movementSearchHaystackSql } from '../lib/movementSearch'
import { findTransferReceipt, normalizeTransferRequestId, transferReceiptResponse, transferRequestDigest } from '../lib/transferOperationReceipt'
import { resolveMovementCostSnapshot, type MovementCostComponent } from '../lib/movementCostSnapshot'
import { parseStockConditionTag, type StockConditionTag } from '../lib/stockCondition'
import {
  allocateTaggedLots, isTaggedLotConflict, planDisposeTagged, planHoldAsTagged, planRestoreTagged,
  readOpenTaggedLots, readTaggedLotGroups, TAGGED_LOT_CONFLICT_CODE,
} from '../lib/damagedLotActions'
import { addMoney4, multiplyMoney4, roundMoney4 } from '../lib/moneyPrecision'
import { addressedStatements, directoryBranchEffect, readBranchDirectory, branchEffectRefusal, branchRedirectGuardRefusal, branchRedirectTarget, isBranchRedirectGuardError, landingLotId, requestBranchLanding } from '../lib/branchRedirectWrite'
import { schemaObjectsPresent, type SchemaObject } from '../lib/schemaObjectProbe'

// Inventory routes, ported from backend/src/routes/inventory.ts.
//
// The read side (search/bootstrap/summary/stats/movements/reasons GET) was
// already live via routes/compat.ts's generic shim and is reproduced here
// unchanged so this file is the single home for /api/inventory/*. The write
// side (adjust/transfer/move-row/reasons PUT) did not exist anywhere on
// Cloudflare -- every stock adjustment, branch transfer, and "move to
// damaged/expired" action 404ed. That's the real fix in this file.
//
// Update: the batch/lot FIFO system (product_batches, branch_batch_stock)
// this comment originally said D1 had no tables for now exists and is live
// -- see lib/productBatches.ts. /adjust below optionally takes a `batchId`
// (add: an existing batch id or the string 'new'; remove: always a real
// batch id) from Inventory's mandatory batch-selection UI, and keeps the
// batch ledger and the plain products.stock_quantity/branch_stock aggregate
// in sync atomically when it's given. `batchId` is opt-in, not required at
// the wire level, on purpose: internal/automated callers (Products.tsx's
// own undo/redo/restore-branch-stock plumbing, bulk edits) call this same
// endpoint without a human in the loop to pick a batch, and must keep
// working exactly as before. Requiring a batch is a *frontend* UI rule
// (InventoryStockModals.tsx, for a person adjusting stock by hand on an
// eligible flat product), not a backend one -- see the /adjust handler's
// own comments for the price-unlock interaction and grouped-product
// exclusion. RFID hardware endpoints are functional stubs (no reader
// hardware exists to talk to from a Worker).

const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()
app.use('*', requireAuth)
app.use('*', acquisitionCostResponses)

// Shared with lib/stockInCommit.ts (batched fast stock-in) and this file's
// own runTaggedLotAction below: one context type for every handler that was
// pulled out from behind `app.post`/`app.get` into a plain callable function.
export type InventoryContext = Context<{ Bindings: Env; Variables: { user: SessionUser } }>

function explicitReceiptMoney4(value: unknown, field: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${field} must be a non-negative finite number`)
  try { return roundMoney4(typeof value === 'string' ? value : parsed) }
  catch { throw new Error(`${field} is out of range`) }
}
// Legacy gates every single inventory endpoint (reads and writes alike)
// behind requirePermission('inventory') -- this Worker only checked
// requireAuth (any logged-in user), a real gap since inventory data/actions
// are meant to be restricted to roles with the inventory permission.
//
// Part 152 fix: this used to call the strict `hasPermission()` (=== true
// only), which 403'd a Review Required-tier user (permissions.inventory
// === 'review') out of every inventory route, including plain reads --
// contradicting the Permissions item's own spec ("the user can only view
// + submit" implies view must work). Switched to `getPermissionTier(...)
// !== 'none'` per reviewGate.ts's own doc comment, which explicitly flags
// this exact mistake as the thing every Review-Required route's top-level
// gate must avoid. Individual write handlers below are what now
// distinguish Full (apply directly) from Review Required (queue) --
// this middleware only decides "in the door or not".
app.use('*', async (c, next) => {
  const user = c.get('user')
  const productOnlySessionEntry = c.req.method === 'POST'
    && ['/sessions', '/api/inventory/sessions'].includes(c.req.path)
    && getActionTier(user, 'products', 'add') === 'full'
  if (productOnlySessionEntry) return next()
  // Whoever may lower stock has to choose a reason, so the list alone (labels, no figure) also opens without the right to view Inventory: for any Inventory writer, and for
  // a person whose merge may write stock off, or who counts stock.
  const reasonsForAWriter = c.req.method === 'GET'
    && ['/reasons', '/api/inventory/reasons'].includes(c.req.path)
    && (getPermissionTier(user, 'inventory') !== 'none' || getActionTier(user, 'products', 'merge_duplicates') === 'full' || getInventoryCheckAccess(user).canCheck)
  if (reasonsForAWriter) return next()
  // View revocation narrows reads only; writes keep their own action gates.
  const tier = c.req.method === 'GET' || c.req.method === 'HEAD'
    ? getActionTier(user, 'inventory', 'view')
    : getPermissionTier(user, 'inventory')
  if (tier === 'none') return c.json({ error: 'You do not have permission to perform this action' }, 403)
  return next()
})

// Milestone A: one immutable, bounded envelope for existing-product receipts
// and product-create-plus-opening-receipt. Every durable row is committed by
// commitStockSession's single D1 batch; cache/broadcast work is post-commit.
app.post('/sessions', async (c) => {
  const body = await c.req.json<unknown>().catch(() => null)
  const stockSession = await import('../lib/stockSession')
  try {
    const metrics = (c as unknown as { get(key: string): unknown }).get('requestMetrics') as RequestMetrics | undefined
    // Index maintenance uses one raw D1 read; cache handoff can use six attempts.
    const callCounting = (await metrics?.callCounting?.()) === true
    const queryBudget = metrics ? { statementsUsed: () => (callCounting ? metrics.invocation.attemptedCalls : metrics.attemptedStatements) + 1, reserveStatements: 6, callCounting } : undefined
    const receipt = await stockSession.commitStockSession(c.env, c.get('user'), body, () => branchRedirectTarget(c), queryBudget)
    if (!receipt.replayed) {
      await stockSession.bumpStockSession(c.env)
      c.executionCtx.waitUntil(stockSession.announceStockSession(c.env, receipt))
    }
    return c.json(receipt)
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof stockSession.StockSessionError) {
      return c.json({ error: error.message, code: error.code, ...(error.details || {}) }, error.statusCode)
    }
    throw error
  }
})

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function num(value: unknown): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

// ---- Filter/initial helpers, ported from backend/src/routes/inventory.ts
// (appendInventoryProductFilters) and backend/src/initials.ts. The Cloudflare
// version of this endpoint previously ignored every filter and never
// computed `initials` at all -- it just paginated all active products. That
// meant: (1) category/brand/branch/stock/search filters silently did
// nothing server-side, and (2) the alphabet jump bar's real options came
// from `getInitialKey` on d1.
// Was a plain `raw.split(',')` -- only ever split on a literal comma, so a
// space-separated query like "red lipstick" (no comma) was never split into
// per-word terms at all; it was matched as one literal multi-word substring,
// silently stricter than products.ts's per-word AND matching (and than this
// same page's own client-side `searchTerms` memo just above, which already
// splits on comma-or-whitespace for its no-op client fallback -- see that
// comment). Routed through tokenizeSearchWords (lib/searchMatch.ts), same as
// routes/products.ts's own splitSearchTerms, which normalizes (diacritics/
// joiners folded, comma treated as a separator same as any other non-
// alphanumeric char) before splitting on whitespace -- so both a comma-
// joined and a space-separated query now split into individual words.
function splitSearchTerms(raw: unknown): string[] {
  return tokenizeSearchWords(raw as string, 8)
}

function getInitialKey(value: unknown): string {
  const first = [...String(value || '').normalize('NFC').trim()][0] || ''
  if (!first) return '#'
  const upper = first.toLocaleUpperCase()
  if (/^[A-Z]$/.test(upper)) return upper
  if (/^[0-9]$/.test(first)) return first
  if (/[\u1780-\u17FF]/.test(first)) return first
  if (/[\p{L}\p{N}]/u.test(first)) return upper || first
  return first
}

function getInitialType(key: unknown): 'latin' | 'number' | 'khmer' | 'other' | 'symbol' {
  const value = String(key || '')
  if (/^[A-Z]$/.test(value)) return 'latin'
  if (/^[0-9]$/.test(value)) return 'number'
  if (/[\u1780-\u17FF]/.test(value)) return 'khmer'
  if (/[\p{L}\p{N}]/u.test(value)) return 'other'
  return 'symbol'
}

type InventoryFilterQuery = Record<string, string | undefined>

type InventoryProductMetricRow = {
  product_id: number
  display_quantity: number
  stock_value_usd: number | null
  stock_value_khr: number | null
  stock_value_unknown: number
  qty_sold?: number
  revenue_usd?: number
  revenue_khr?: number
  cogs_usd?: number
  cogs_khr?: number
  cogs_unknown_lines?: number
  store_discount_usd?: number
  store_discount_khr?: number
  membership_discount_usd?: number
  membership_discount_khr?: number
}

/** The one value of ?salesFigures= that asks for the sales-money columns; anything else is a default list. */
const SALES_FIGURES_ON = '1'

// One product's unit cost for valuing the stock it holds. purchase_price_* mirrors
// cost_price_* but is DEFAULT 0, so a 0 there is an unfilled mirror and the catalog
// cost decides; a recorded $0 (cost_price = 0) is a real $0 and a NULL cost stays
// NULL (unknown) -- it is never priced as 0 or borrowed from another row.
const stockUnitCostSql = (currency: 'usd' | 'khr', alias = 'p') =>
  `CASE WHEN ${alias}.purchase_price_${currency} > 0 THEN ${alias}.purchase_price_${currency} ELSE ${alias}.cost_price_${currency} END`
// Stock value of `quantity` units: NULL while the cost is unknown and units are held,
// so a total can skip it and count it instead of summing an invented $0.
const stockValueSql = (currency: 'usd' | 'khr', quantity: string, alias = 'p') =>
  `CASE WHEN ${stockUnitCostSql(currency, alias)} IS NULL AND ${quantity} <> 0 THEN NULL ELSE ${quantity} * COALESCE(${stockUnitCostSql(currency, alias)}, 0) END`
const stockValueUnknownSql = (quantity: string, alias = 'p') =>
  `CASE WHEN ${stockUnitCostSql('usd', alias)} IS NULL AND ${quantity} > 0 THEN 1 ELSE 0 END`

/**
 * Enrich only the rows already admitted by family-aware pagination. The one
 * JSON parameter avoids D1 bind-count limits even when a large product family
 * expands beyond the requested family page size.
 */
export async function attachInventoryProductMetrics(
  db: D1Compat,
  items: Array<Record<string, unknown>>,
  query: InventoryFilterQuery,
  withSalesFigures = false,
): Promise<void> {
  const continuousWindow = parseContinuousReadWindow(query)
  const productIds = [...new Set(items
    .map((item) => Number(item.id))
    .filter((id) => Number.isSafeInteger(id) && id > 0))]
  if (!productIds.length) return

  const params: Record<string, unknown> = { productIdsJson: JSON.stringify(productIds) }
  const branchId = Number.parseInt(String(query.branchId || query.branch_id || ''), 10)
  const branchScoped = Number.isFinite(branchId) && branchId > 0
  if (branchScoped) params.branchId = branchId

  const startDate = String(query.startDate || query.start_date || '').trim()
  const endDate = String(query.endDate || query.end_date || '').trim()
  const saleClauses = continuousWindow ? [continuousReadWindowSql('s.created_at')] : [
    startDate ? localDateAtOrAfter('s.created_at') : '',
    endDate ? localDateAtOrBefore('s.created_at') : '',
  ].filter(Boolean)
  if (withSalesFigures) {
    if (startDate) params.startDate = startDate
    if (endDate) params.endDate = endDate
    if (continuousWindow) Object.assign(params, continuousWindow)
  }
  const stockQuantitySql = branchScoped ? 'COALESCE(bs.quantity, 0)' : 'COALESCE(p.stock_quantity, 0)'
  const stockJoinSql = branchScoped
    ? 'LEFT JOIN branch_stock bs ON bs.product_id = ids.product_id AND bs.branch_id = @branchId'
    : ''

  // The sales-minus-returns arithmetic is lib/productSalesLedger.ts's, not this
  // file's. It used to be hand-copied here and at the three sites further down,
  // and all four had drifted off the salesAnalytics scoping rules in the same
  // four ways -- which is how this list could style a NEGATIVE profit while the
  // detail pane opened from the very same row clamped the same numbers to 0.
  // See that module's header for each defect, and for the per-(sale, product)
  // invariants that now make `revenue_usd >= 0` and `cogs_usd >= 0` true by
  // construction instead of by display floor.
  // The ledger (about 1,500 rows a page) is read only when the request asked for the sales figures.
  const ledgerCteSql = withSalesFigures
    ? `,
    ledger AS (${buildProductSalesLedgerSql({ requestedIds: true, branchScoped, saleClauses })})`
    : ''
  const ledgerSelectSql = withSalesFigures
    ? `,
           COALESCE(ledger.qty_sold, 0) AS qty_sold,
           COALESCE(ledger.revenue_usd, 0) AS revenue_usd,
           COALESCE(ledger.revenue_khr, 0) AS revenue_khr,
           COALESCE(ledger.cogs_usd, 0) AS cogs_usd,
           COALESCE(ledger.cogs_khr, 0) AS cogs_khr,
           COALESCE(ledger.cogs_unknown_lines, 0) AS cogs_unknown_lines,
           COALESCE(ledger.store_discount_usd, 0) AS store_discount_usd,
           COALESCE(ledger.store_discount_khr, 0) AS store_discount_khr,
           COALESCE(ledger.membership_discount_usd, 0) AS membership_discount_usd,
           COALESCE(ledger.membership_discount_khr, 0) AS membership_discount_khr`
    : ''
  const ledgerJoinSql = withSalesFigures ? 'LEFT JOIN ledger ON ledger.product_id = ids.product_id' : ''
  const rows = await db.prepare(`
    WITH requested_ids(product_id) AS (
      SELECT DISTINCT CAST(value AS INTEGER)
      FROM json_each(@productIdsJson)
    )${ledgerCteSql}
    SELECT ids.product_id,
           ${stockQuantitySql} AS display_quantity,
           ${stockValueSql('usd', stockQuantitySql)} AS stock_value_usd,
           ${stockValueSql('khr', stockQuantitySql)} AS stock_value_khr,
           ${stockValueUnknownSql(stockQuantitySql)} AS stock_value_unknown${ledgerSelectSql}
    FROM requested_ids ids
    JOIN products p ON p.id = ids.product_id
    ${stockJoinSql}
    ${ledgerJoinSql}
  `).all<InventoryProductMetricRow>(params)

  const metricsById = new Map((rows || []).map((row) => [Number(row.product_id), row]))
  for (const item of items) {
    const metric = metricsById.get(Number(item.id))
    if (!metric) throw new Error(`Inventory metrics missing for returned product ${String(item.id)}`)
    Object.assign(item, {
      display_quantity: num(metric.display_quantity),
      stock_value_usd: metric.stock_value_usd == null ? null : num(metric.stock_value_usd),
      stock_value_khr: metric.stock_value_khr == null ? null : num(metric.stock_value_khr),
      stock_value_unknown: Number(metric.stock_value_unknown) === 1,
    })
    if (!withSalesFigures) continue
    const revenueUsd = num(metric.revenue_usd)
    const cogsUsd = num(metric.cogs_usd)
    Object.assign(item, {
      cogs_unknown_lines: num(metric.cogs_unknown_lines),
      store_discount_usd: num(metric.store_discount_usd),
      store_discount_khr: num(metric.store_discount_khr),
      membership_discount_usd: num(metric.membership_discount_usd),
      membership_discount_khr: num(metric.membership_discount_khr),
      qty_sold: num(metric.qty_sold),
      revenue_usd: revenueUsd,
      revenue_khr: num(metric.revenue_khr),
      cogs_usd: cogsUsd,
      cogs_khr: num(metric.cogs_khr),
      // Both operands are non-negative by construction (productSalesLedger.ts),
      // so this is identical to inventory/ProductDetailModal.tsx's
      // `Math.max(0, revenue) - Math.max(0, cogs)`. The pane clamps FOUR cells
      // of this row, not one -- qty_sold, revenue_usd and cogs_usd each with
      // `Math.max(0, ...)`, and the profit built on the last two -- and the
      // list renders all four raw, so agreement needs the ledger to guarantee
      // all four. It does, and for the branch-scoped read it takes an
      // APPORTIONMENT rather than a cap to get there: a customer return names
      // no sale LINE, so subtracting it whole at every branch the sale touched
      // is what reported "Net sold -2" here beside "0" in the pane. Each
      // return group is now split across the sale's branch lines -- each column
      // against its own denominator, units by the unit share and money by the
      // share of the VALUE a branch recognised -- so the branch rows add back
      // up to the unfiltered figure instead of each reversing the whole,
      // wherever a reversal fits inside the sale it names (the ledger header
      // states the two over-refund cases where both sides clamp separately).
      // Units are allocated by largest remainder on top of that, because this
      // route's qty_sold is rendered by the list with no formatting at all.
      // The per-(sale, product) caps stay behind all of it as a residual guard
      // for what no scoping rule can fix -- a return line taking back more
      // than the sale recognised for the product at all. A negative
      // PROFIT survives only where it is true -- the product was sold below
      // cost -- and is not floored, here or in the sales kernel.
      profit_usd: revenueUsd - cogsUsd,
    })
  }
}

function appendInventoryProductFilters(query: InventoryFilterQuery, lowStock: LowStockConfig) {
  const where = [`(p.is_active = 1 OR ${productHasStockSql('p')})`]
  const params: Record<string, unknown> = {}
  const joins: string[] = []

  const branchId = Number.parseInt(String(query.branchId || query.branch_id || ''), 10)
  if (Number.isFinite(branchId) && branchId > 0) {
    params.branchId = branchId
    joins.push('LEFT JOIN branch_stock selected_bs ON selected_bs.product_id = p.id AND selected_bs.branch_id = @branchId')
  }

  // `search` accepted as a third alias alongside query/q -- identical
  // reasoning and identical wiring to products.ts's buildSearchFilters (a
  // term sent under an unrecognized key used to return the entire
  // unfiltered catalog with a 200 instead of erroring).
  const rawSearchText = String(query.query || query.q || query.search || '')
  // Search tail + relevance ranking come from the one shared
  // implementation (lib/productSearchQuery.ts) that every product picker
  // orders by -- this file used to carry a hand-copied duplicate of
  // products.ts's block, which is how routes/branches.ts's third copy was
  // able to drift into having no bm25 rank at all without anything
  // failing. See that module's header for the ordering contract.
  const searchQuery = buildProductSearchQuery(rawSearchText, params, {
    mode: query.searchMode || query.search_mode,
    titleOnly: ['name', 'title'].includes(String(query.searchFields || query.search_fields || '').toLowerCase()),
    rankedIds: parseRankedIds(query.rankIds, query.rankTiers),
  })
  const { matchRankSql, rankCteSql, matchTierSql, titleOnly } = searchQuery
  const searchWhereClause = searchQuery.whereClause
  if (searchQuery.activeWhereSql) where[0] = searchQuery.activeWhereSql

  // Same multi-brand membership check as products.ts's buildSearchFilters
  // (see migrations/0033_product_multi_category_brand.sql and
  // normalizeMultiValue's own comments) -- a product's PRIMARY brand can
  // differ from a secondary brand tag it also carries, and the Inventory
  // filter needs to surface it either way, same as Products does.
  const escapeLike = (value: string) => value.replace(/[%_]/g, (m) => `\\${m}`)
  const brand = String(query.brand || '').normalize('NFC').trim()
  if (brand && brand.toLowerCase() !== 'all') {
    params.brand = brand.toLowerCase()
    params.brandesc = escapeLike(brand.toLowerCase())
    where.push("(lower(trim(COALESCE(p.brand, ''))) = @brand OR ('||' || lower(COALESCE(p.brands, p.brand, '')) || '||') LIKE '%||' || @brandesc || '||%' ESCAPE '\\')")
  }

  // Category filter -- multi-value (comma-joined, "all"/empty means no
  // filter), matching products.ts's IN(...) form now that Inventory's own
  // catFilter UI state is comma-joined multi-select too (upgraded from
  // single-select to support picking several categories, or a whole
  // "Main - Sub" hierarchical group, at once -- see multiSelect.ts and
  // CategoryFilterOptions.tsx on the frontend). Each value also checks
  // multi-category membership (p.categories), same reasoning as brand
  // above.
  const categoryValues = String(query.category || '').normalize('NFC')
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v && v.toLowerCase() !== 'all')
  const categoryMatchOne = (key: string) => `(lower(trim(COALESCE(p.category, ''))) = @${key} OR ('||' || lower(COALESCE(p.categories, p.category, '')) || '||') LIKE '%||' || @${key}esc || '||%' ESCAPE '\\')`
  if (categoryValues.length === 1) {
    params.category = categoryValues[0].toLowerCase()
    params.categoryesc = escapeLike(categoryValues[0].toLowerCase())
    where.push(categoryMatchOne('category'))
  } else if (categoryValues.length > 1) {
    const clauses = categoryValues.map((value, index) => {
      const key = `category${index}`
      params[key] = value.toLowerCase()
      params[`${key}esc`] = escapeLike(value.toLowerCase())
      return categoryMatchOne(key)
    })
    where.push(`(${clauses.join(' OR ')})`)
  }

  const stockExpr = params.branchId ? 'COALESCE(selected_bs.quantity, 0)' : 'COALESCE(p.stock_quantity, 0)'
  const stockState = String(query.stockState || query.stock_state || '').toLowerCase()
  if (stockState === 'low') where.push(`${stockExpr} > COALESCE(p.out_of_stock_threshold, 0) AND ${stockExpr} <= ${lowStockThresholdSql(lowStock, 'p.low_stock_threshold')}`)
  if (stockState === 'out') where.push(`${stockExpr} <= COALESCE(p.out_of_stock_threshold, 0)`)
  if (stockState === 'in_stock' || stockState === 'positive') where.push(`${stockExpr} > COALESCE(p.out_of_stock_threshold, 0)`)

  // "Issues" quick filter -- same scoped set and reasoning as products.ts's
  // own buildSearchFilters (see buildIssueStateClauses' comment in
  // lib/searchMatch.ts). Inventory's own search bar hits this same
  // products table, so it needs the same fix.
  const issueState = String(query.issueState || query.issue_state || '')
  const issueClause = buildIssueStateClauses(issueState, stockExpr)
  if (issueClause) where.push(issueClause)

  // "Grouped" has to match how the frontend actually decides a product is
  // part of a group (see utils/productGrouping.ts's resolveGroupKey /
  // buildProductGroups): an explicit is_group/parent_id link, OR simply
  // sharing its (trimmed, case-insensitive) name with another active
  // product -- most real groups in this catalog are plain duplicate-name
  // rows (same item, different branch/price/barcode) with no is_group/
  // parent_id set at all.
  //
  // The name-duplicate half of that used to be a correlated EXISTS re-scan
  // of the whole products table for every row (O(n^2) over the catalog --
  // see migration 0010_product_name_grouping.sql for the full incident, and
  // products.ts's buildSearchFilters for the matching fix there). Migration
  // 0010 made that a persisted, trigger-maintained fact on the row itself
  // (products.is_grouped_cached, kept in sync on insert/rename/
  // (de)activate/delete), but this route was never updated to actually read
  // it -- it kept re-deriving the same answer with the same expensive
  // subquery on every request. is_group/parent_id are already plain indexed
  // column reads (cheap, always current, no cache needed), so only the
  // name-duplicate check is replaced here.
  const groupState = String(query.groupState || query.group_state || '').toLowerCase()
  if (groupState && groupState !== 'all') {
    const groupedExpr = `(
      COALESCE(p.is_group, 0) = 1
      OR COALESCE(p.parent_id, 0) > 0
      OR COALESCE(p.is_grouped_cached, 0) = 1
    )`
    if (groupState === 'parent') where.push('(COALESCE(p.is_group, 0) = 1 AND COALESCE(p.parent_id, 0) = 0)')
    else if (groupState === 'variant') where.push('COALESCE(p.parent_id, 0) > 0')
    else if (groupState === 'standalone') where.push(`NOT ${groupedExpr}`)
    else where.push(groupedExpr) // group / groups / grouped / parents_variants / parent_variant / parents-and-variants
  }

  const initial = String(query.initial || '').normalize('NFC').trim()
  if (initial && initial.toLowerCase() !== 'all') {
    const key = getInitialKey(initial)
    params.initial = key
    if (getInitialType(key) === 'latin') where.push("upper(substr(trim(COALESCE(p.name, '')), 1, 1)) = @initial")
    else where.push("substr(trim(COALESCE(p.name, '')), 1, 1) = @initial")
  }

  if (searchWhereClause) where.push(searchWhereClause)

  return { where, joins, params, stockExpr, matchRankSql, rankCteSql, matchTierSql, titleOnly }
}

type InventoryFilters = Pick<ReturnType<typeof appendInventoryProductFilters>, 'joins' | 'where' | 'params'>
interface PopulationLists { brands: string[]; categories: string[] }
interface InventoryFacets {
  brands: Array<{ value: string }>
  categories: Array<{ value: string }>
  initials: Array<{ value: string; count: number }>
  lists?: PopulationLists
}

// The brand, category and initial facets (and, when asked, the bootstrap's own distinct brand and category lists) of ONE population, from one scan of it: the distinct (brand, category, initial)
// groups are counted once and every facet is folded from those few rows, instead of each facet scanning the population again. Same values, counts and order as the separate statements:
// the grouped value keeps the first product id so the distinct lists still come out in the order the scan met their case variants.
async function readPopulationFacets(db: ReturnType<typeof getDb>, filters: InventoryFilters, withLists: boolean): Promise<InventoryFacets> {
  const lists = withLists ? `
    UNION ALL SELECT 'list_brand', b, lower(b), NULL, MIN(first_id) FROM pop WHERE COALESCE(b, '') != '' GROUP BY b
    UNION ALL SELECT 'list_category', c, lower(c), NULL, MIN(first_id) FROM pop WHERE COALESCE(c, '') != '' GROUP BY c` : ''
  const rows = await db.prepare(`
    WITH pop AS MATERIALIZED (
      SELECT trim(p.brand) AS b, trim(p.category) AS c, substr(trim(p.name), 1, 1) AS i, COUNT(*) AS n, MIN(p.id) AS first_id
      FROM products p
      ${filters.joins.join(' ')}
      WHERE ${filters.where.join(' AND ')}
      GROUP BY b, c, i
    )
    SELECT 'brand' AS kind, MIN(b) AS value, lower(b) AS sort_key, NULL AS n, NULL AS first_id FROM pop WHERE COALESCE(b, '') != '' GROUP BY lower(b)
    UNION ALL SELECT 'category', MIN(c), lower(c), NULL, NULL FROM pop WHERE COALESCE(c, '') != '' GROUP BY lower(c)
    UNION ALL SELECT 'initial', i, i, SUM(n), NULL FROM pop WHERE COALESCE(i, '') != '' GROUP BY i${lists}
    ORDER BY kind, sort_key, first_id
  `).all<{ kind: string; value: string; n: number | null }>(filters.params)
  const of = (kind: string) => rows.filter((row) => row.kind === kind)
  return {
    brands: of('brand').map((row) => ({ value: row.value })),
    categories: of('category').map((row) => ({ value: row.value })),
    initials: of('initial').map((row) => ({ value: row.value, count: Number(row.n) })),
    lists: withLists ? { brands: of('list_brand').map((row) => row.value), categories: of('list_category').map((row) => row.value) } : undefined,
  }
}

// The bootstrap's own distinct brand and category lists with the read switch OFF: two statements, each scanning the population.
async function readDistinctLists(db: ReturnType<typeof getDb>): Promise<PopulationLists> {
  const [brands, categories] = await Promise.all([
    db.prepare(`SELECT DISTINCT trim(brand) AS value FROM products p WHERE (p.is_active = 1 OR ${productHasStockSql('p')}) AND trim(COALESCE(brand, '')) <> '' ORDER BY lower(trim(brand)) ASC`).all<{ value: string }>({}),
    db.prepare(`SELECT DISTINCT trim(category) AS value FROM products p WHERE (p.is_active = 1 OR ${productHasStockSql('p')}) AND trim(COALESCE(category, '')) <> '' ORDER BY lower(trim(category)) ASC`).all<{ value: string }>({}),
  ])
  return { brands: (brands || []).map((row) => row.value), categories: (categories || []).map((row) => row.value) }
}

async function getInventoryProductMetadata(env: Env, query: InventoryFilterQuery, seek: boolean, sink?: { lists?: PopulationLists }) {
  const db = getDb(env)
  const lowStock = await loadLowStockConfig(env)
  // Metadata (brand list + initials bar) always reflects "all initials" --
  // only the initial filter itself is excluded so the bar doesn't collapse
  // to a single letter once one is selected, matching the legacy behavior.
  //
  // Real, confirmed bug (Part 90 "Brand filter option sometimes vanishes
  // when picked" -- same root cause found and fixed in products.ts's
  // loadProductFilters, see that function's own comment for the full
  // repro): a single `metaFilters` object used to be reused for BOTH the
  // brand and category option queries, still carrying brand/category's OWN
  // currently-selected value in its WHERE clause. Once "MAC" was picked as
  // the brand filter, the brand-OPTIONS query itself was also scoped to
  // `brand = 'mac'`, so every other brand vanished from the dropdown the
  // moment one was selected. Cross-filtering between DIFFERENT facets
  // (picking a brand narrowing which categories show up) is correct and
  // kept; only a facet's OWN filter is now excluded from its OWN options
  // query, same "exclude only the field this query is FOR" rule `initial`
  // already got.
  // Also strips the free-text search term (see products.ts's loadProductFilters
  // for the full incident this mirrors) -- metadata answers "what filter
  // OPTIONS exist structurally", not "what matches the currently-typed
  // search", so it must never go stale relative to a search box this
  // function doesn't itself track for re-fetch timing.
  const { query: _searchTerm, q: _searchTermAlt, ...structuralQuery } = query
  const metaBase: InventoryFilterQuery = { ...structuralQuery, initial: 'all' }
  const brandMetaFilters = appendInventoryProductFilters({ ...metaBase, brand: '' }, lowStock)
  const categoryMetaFilters = appendInventoryProductFilters({ ...metaBase, category: '' }, lowStock)
  const initialMetaFilters = appendInventoryProductFilters(metaBase, lowStock)
  const sql = (f: ReturnType<typeof appendInventoryProductFilters>) => `WHERE ${f.where.join(' AND ')}`
  const joinSql = (f: ReturnType<typeof appendInventoryProductFilters>) => f.joins.join('\n')

  const readOf = (f: InventoryFilters) => JSON.stringify([f.joins, f.where, f.params])
  const sameRead = seek && readOf(brandMetaFilters) === readOf(categoryMetaFilters) && readOf(brandMetaFilters) === readOf(initialMetaFilters)
  // The population with no filter at all is also the one the bootstrap lists: they ride the same scan.
  const barePopulation = sameRead && brandMetaFilters.joins.length === 0 && brandMetaFilters.where.length === 1 && Object.keys(brandMetaFilters.params).length === 0
  const shared = sameRead ? await readPopulationFacets(db, brandMetaFilters, Boolean(sink) && barePopulation) : undefined
  if (shared?.lists && sink) sink.lists = shared.lists
  const [brandRows, categoryRows, initialRows] = shared ? [shared.brands, shared.categories, shared.initials] : await Promise.all([
    // GROUP BY a normalized (trimmed + case-folded) key rather than plain
    // DISTINCT -- SQLite's DISTINCT compares brand/category values byte-for-
    // byte, so imported data with inconsistent casing (e.g. "Ariana" vs
    // "ARIANA") produced two dropdown rows that render identically but are
    // different filter values under the hood. MIN() over the grouped rows
    // picks one deterministic representative casing per group.
    db.prepare(`
      SELECT MIN(trim(p.brand)) AS value
      FROM products p
      ${joinSql(brandMetaFilters)}
      ${sql(brandMetaFilters)}
        AND COALESCE(trim(p.brand), '') != ''
      GROUP BY lower(trim(p.brand))
      ORDER BY value COLLATE NOCASE ASC
    `).all<{ value: string }>(brandMetaFilters.params),
    // Categories -- previously not queried at all here (see this
    // function's other new comment on the category WHERE clause above);
    // same shape as the brand query so Inventory's filter panel can build
    // a category section the same way it already builds the brand one.
    // Same normalized-grouping fix as the brand query above.
    db.prepare(`
      SELECT MIN(trim(p.category)) AS value
      FROM products p
      ${joinSql(categoryMetaFilters)}
      ${sql(categoryMetaFilters)}
        AND COALESCE(trim(p.category), '') != ''
      GROUP BY lower(trim(p.category))
      ORDER BY value COLLATE NOCASE ASC
    `).all<{ value: string }>(categoryMetaFilters.params),
    db.prepare(`
      SELECT substr(trim(p.name), 1, 1) AS value, COUNT(*) AS count
      FROM products p
      ${joinSql(initialMetaFilters)}
      ${sql(initialMetaFilters)}
        AND COALESCE(trim(p.name), '') != ''
      GROUP BY value
    `).all<{ value: string; count: number }>(initialMetaFilters.params),
  ])

  const initialMap = new Map<string, number>()
  for (const row of initialRows) {
    const key = getInitialKey(row.value)
    const count = num(row.count)
    if (!key || count <= 0) continue
    initialMap.set(key, (initialMap.get(key) || 0) + count)
  }
  const initials = [...initialMap.entries()]
    .sort(([left], [right]) => left.localeCompare(right, undefined, { sensitivity: 'base', numeric: true }))
    .map(([key, count]) => ({ key, label: key, count, type: getInitialType(key) }))

  return { filters: { brands: brandRows.map((row) => row.value), categories: categoryRows.map((row) => row.value) }, initials }
}

function inventoryProductRow(row: Record<string, unknown>): Record<string, unknown> {
  const { cost_review_key, branch_stock_json, ...product } = row
  let branchStock: unknown = []
  try {
    branchStock = JSON.parse(String(branch_stock_json || '[]'))
  } catch {}
  return {
    ...product,
    cost_needs_review: Object.hasOwn(row, 'cost_review_key') ? Boolean(cost_review_key) : Boolean(row.cost_needs_review),
    branch_stock: branchStock,
  }
}

async function searchProductsPayload(env: Env, query: Record<string, string>, seek: boolean, sink?: { lists?: PopulationLists }) {
  const page = clampInt(query.page, 1, 1, 100000)
  const pageSize = clampInt(query.pageSize, 20, 1, 100)
  const includeMetadata = String(query.metadata ?? '1') !== '0'
  const metadataOnly = ['1', 'true', 'yes'].includes(String(query.metadataOnly ?? query.metadata_only ?? '').trim().toLowerCase())
  const db = getDb(env)
  const filters = appendInventoryProductFilters(query, await loadLowStockConfig(env))
  const { where, joins, params, matchRankSql, rankCteSql, matchTierSql } = filters
  const joinSql = joins.join('\n')
  const whereSql = `WHERE ${where.join(' AND ')}`

  // A search term takes over the primary sort order (relevance -- see
  // appendInventoryProductFilters' matchRankSql) same as products.ts's
  // searchProductsPayload; no matchRankSql (no search term, or metadataOnly
  // stripped `name`/etc out of selectColumns so there's nothing to rank
  // against) falls back to the plain name order as before.
  const effectiveFamilyOrderSql = buildFamilyRelevanceOrderSql('family_name ASC', {
    hasTier: Boolean(matchTierSql) && !metadataOnly,
    hasRank: Boolean(matchRankSql) && !metadataOnly,
  })

  const selectColumns = metadataOnly ? 'p.id' : `p.id, p.name, p.sku, p.barcode, p.category, p.brand, p.unit, p.description,
           p.selling_price_usd, p.selling_price_khr, p.purchase_price_usd, p.purchase_price_khr,
           p.cost_price_usd, p.cost_price_khr, (COALESCE(p.cost_review_key, '') <> '') AS cost_needs_review,
           p.stock_quantity, p.low_stock_threshold,
           p.out_of_stock_threshold, p.image_path, p.is_active, p.supplier, p.parent_id,
           p.is_group, p.expiry_date, p.expiry_alert_days, p.created_at, p.updated_at,
           COALESCE((
             SELECT json_group_array(json_object('branch_id', bs2.branch_id, 'branch_name', b2.name, 'quantity', bs2.quantity, 'branch_role', b2.role, 'branch_active', b2.is_active))
             FROM branch_stock bs2
             JOIN branches b2 ON b2.id = bs2.branch_id
             WHERE bs2.product_id = p.id
           ), '[]') AS branch_stock_json`

  const seekRead = seek && !matchRankSql && !rankCteSql && !matchTierSql

  // Grouped products (parent_id families) are treated as a single unit for
  // paging -- see paginateProductFamilies for why plain LIMIT/OFFSET over
  // raw rows is wrong here. When metadataOnly, still select minimally so
  // `total` (family count) comes back accurately without fetching full rows.
  const [paged, metadata] = await Promise.all([
    paginateProductFamilies<Record<string, unknown>>({
      db,
      // branch_stock_json: this list backs the Inventory page's product rows,
      // and clicking a row opens ProductDetailModal directly off this same
      // object (InventoryProductsSurface's onClick={() => setDetailProduct(p)})
      // -- it never re-fetches with `include=branch_stock`. Without this
      // column the modal's Branch Stock section always showed 0 for every
      // branch, since `p.branch_stock` was simply undefined on rows from
      // this endpoint. Same correlated-subquery shape as GET /summary above.
      selectColumns,
      joinSql,
      whereSql,
      params,
      page,
      pageSize,
      familyOrderSql: effectiveFamilyOrderSql,
      // metadataOnly shrinks selectColumns down to just `p.id`, so `name`
      // isn't a column in the `matched` CTE at that point -- ordering by it
      // would 500 with "no such column: name". The row order is discarded
      // either way in that mode (see `items: metadataOnly ? [] : ...`
      // below), so fall back to the one column guaranteed to exist.
      intraFamilyOrderSql: metadataOnly ? 'id ASC' : `${INTRA_FAMILY_NAME_BARCODE_SQL}, id ASC`,
      matchRankSql: metadataOnly ? undefined : matchRankSql,
      rankCteSql: metadataOnly ? undefined : rankCteSql,
      matchTierSql: metadataOnly ? undefined : matchTierSql,
      // One ranking pass and a keyed fetch of the page's rows (familyPagination seekPage), as the Products list reads. A typed search keeps the default statements: its relevance
      // rank reads the full-text matches per candidate row, which the seek statement multiplies (4.5M rows measured).
      // parentSeek spells the same candidate sets as index seeks: same rows, and without it ANALYZE statistics make the child lookup scan the whole parent_id index.
      seekPage: seekRead,
      parentSeek: seekRead,
    }),
    includeMetadata ? getInventoryProductMetadata(env, query, seek, sink) : Promise.resolve({ filters: { brands: [], categories: [] }, initials: [] }),
  ])

  const pagedResult = paged

  const items = metadataOnly ? [] : (pagedResult.items as Array<Record<string, unknown>>).map(inventoryProductRow)

  if (items.length) {
    await Promise.all([
      attachBatchCounts(db, items),
      attachInventoryProductMetrics(db, items, query, query.salesFigures === SALES_FIGURES_ON),
    ])
  }

  return {
    items,
    total: pagedResult.total,
    page,
    pageSize,
    totalPages: pagedResult.totalPages,
    filters: metadata.filters,
    initials: metadata.initials,
  }
}

app.get('/products/search', async (c) => {
  try {
    parseContinuousReadWindow(c.req.query())
    return c.json(await searchProductsPayload(c.env, c.req.query(), await readSwitch(c.env, 'inventory_seek')))
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof RangeError) return c.json({ error: error.message }, 400)
    throw error
  }
})

const SALES_FIGURE_KEYS = ['qty_sold', 'revenue_usd', 'revenue_khr', 'cogs_usd', 'cogs_khr', 'cogs_unknown_lines', 'profit_usd',
  'store_discount_usd', 'store_discount_khr', 'membership_discount_usd', 'membership_discount_khr'] as const

// One product's sales figures, for the details window of a list that was read without them: the same ledger read as ?salesFigures=1, for this id, with the list's branch and date window.
app.get('/products/:id/sales-figures', async (c) => {
  const id = Number(c.req.param('id'))
  if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: 'Invalid product id' }, 400)
  const query = c.req.query()
  try {
    parseContinuousReadWindow(query)
    const db = getDb(c.env)
    if (!await db.prepare('SELECT id FROM products WHERE id = @id').get({ id })) return c.json({ error: 'Product not found' }, 404)
    const row: Record<string, unknown> = { id }
    await attachInventoryProductMetrics(db, [row], query, true)
    return c.json({ id, ...Object.fromEntries(SALES_FIGURE_KEYS.map((key) => [key, row[key]])) })
  } catch (error) {
    if (error instanceof RangeError) return c.json({ error: error.message }, 400)
    throw error
  }
})

app.get('/bootstrap', async (c) => {
  try { parseContinuousReadWindow(c.req.query()) } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof RangeError) return c.json({ error: error.message }, 400)
    throw error
  }
  const listSink: { lists?: PopulationLists } = {}
  const seek = await readSwitch(c.env, 'inventory_seek')
  const payload = await searchProductsPayload(c.env, c.req.query(), seek, listSink)
  const db = getDb(c.env)
  // Family-aware, same reasoning as /stats above -- this used to be a flat
  // COUNT(*)/SUM() over all active rows, which overcounted product_count
  // (and split its stock status) vs. the family-grouped `total` the
  // `payload` above already reports for the listing itself.
  const [familyStats, movements, lists, branchRows] = await Promise.all([
    getFamilyStockStats({
      db,
      lowStock: await loadLowStockConfig(c.env),
      joinSql: '',
      whereSql: `WHERE (p.is_active = 1 OR ${productHasStockSql('p')})`,
      params: {},
      qtyExpr: 'COALESCE(p.stock_quantity, 0)',
    }),
    // N13: the bootstrap's movement preview is the SAME ledger rows the
    // /movements drill serves, so it resolves branch / actor / receipt
    // through the same shared expressions instead of showing a blank branch
    // and a full name on its first 50 rows.
    db.prepare(`SELECT *, ${movementBranchNameSql('inventory_movements')} AS ${RESOLVED_BRANCH_NAME_COLUMN},
      ${movementActorNameSql('inventory_movements')} AS ${RESOLVED_ACTOR_NAME_COLUMN},
      ${movementReferenceSelectSql('inventory_movements')}
      FROM inventory_movements ORDER BY created_at DESC, id DESC LIMIT 50`).all<Record<string, unknown>>({}),
    // The distinct brand and category lists (categories were missing here once, like branches below) come from the one scan the page's facets already made, or from their own when the page read none.
    !seek ? readDistinctLists(db) : listSink.lists ? Promise.resolve(listSink.lists) : readPopulationFacets(db, { joins: [], where: [`(p.is_active = 1 OR ${productHasStockSql('p')})`], params: {} }, true).then((facets) => facets.lists as PopulationLists),
    // Previously missing -- Inventory.tsx's products-only load path reads
    // `bootstrapResult.branches` (its adjust modal's branch prefill, and
    // through that D4b's mandatory-batch section, hangs off it), but this
    // response never carried the key, so a session that stayed on the
    // products slice kept branches [] and the batch/date/supplier section
    // silently vanished from the Adjust modal. Same gap and same fix as
    // routes/products.ts's bootstrap (its own comment above branchRows):
    // the active-branches query routes/branches.ts's list endpoint uses.
    db.prepare('SELECT * FROM branches WHERE is_active = 1 ORDER BY is_default DESC, id ASC').all({}),
  ])
  return c.json({
    products: payload,
    items: payload.items || [],
    total: payload.total || 0,
    page: payload.page || 1,
    pageSize: payload.pageSize || 20,
    stats: {
      product_count: familyStats.total_products,
      stock_quantity: familyStats.stock_quantity,
      in_stock_count: familyStats.in_stock,
      healthy_count: familyStats.healthy,
      low_stock_count: familyStats.low_stock,
      out_of_stock_count: familyStats.out_of_stock,
      stock_value_usd: familyStats.stock_value_usd,
      stock_value_khr: familyStats.stock_value_khr,
      stock_value_unknown_products: familyStats.stock_value_unknown_products,
      stock_value_unknown_quantity: familyStats.stock_value_unknown_quantity,
    },
    movements: {
      items: (movements || []).map((row) => withResolvedActorName(withResolvedBranchName(row))),
      total: (movements || []).length, page: 1, pageSize: 50,
    },
    filters: { brands: lists.brands, categories: lists.categories },
    branches: branchRows || [],
  })
})

// GET /summary -- previously returned a single aggregate totals row
// ([{ product_count, stock_quantity, stock_value_usd, stock_value_khr }]),
// which doesn't match what any real caller expects. The only two callers
// (frontend/src/api/methods.ts's getInventorySummary and
// NewSupplierReturnModal.tsx's loadSupplierReturnInventory) both treat the
// response as an array of per-product rows with a branch-scoped
// display_quantity -- that's the Supplier Return modal's entire product
// picker data source, so with the old aggregate-row shape that picker was
// silently empty/broken (`rows.filter(p => p.display_quantity > 0)` on a
// single stats object filters everything out). Ported from
// backend/src/routes/inventory.ts's GET /summary: active products with
// branch-scoped (or store-wide, when no branchId given) stock value. The sales
// figures were dropped: no reader (the picker reads stock and cost fields only). D1/SQLite equivalent
// of the Postgres original -- same join logic, json_group_array/json_object
// instead of json_agg/json_build_object for the branch_stock breakdown in
// the no-branchId case.
app.get('/summary', async (c) => {
  const db = getDb(c.env)
  const branchId = c.req.query('branchId') ? Number.parseInt(c.req.query('branchId') as string, 10) : null

  if (branchId) {
    const rows = await db.prepare(`
      SELECT p.*,
        COALESCE(bs.quantity, 0) AS display_quantity,
        ${stockValueSql('usd', 'COALESCE(bs.quantity, 0)')} AS stock_value_usd,
        ${stockValueSql('khr', 'COALESCE(bs.quantity, 0)')} AS stock_value_khr,
        ${stockValueUnknownSql('COALESCE(bs.quantity, 0)')} AS stock_value_unknown,
        COALESCE(bsj.branch_stock_json, '[]') AS branch_stock_json
      FROM products p
      LEFT JOIN branch_stock bs ON bs.product_id = p.id AND bs.branch_id = @branchId
      -- Pre-aggregated once, not a per-row correlated subquery (this used to
      -- run once per product -- 10,271 times on the unfiltered path -- to
      -- build one product's branch_stock array).
      LEFT JOIN (
        SELECT bs2.product_id,
               json_group_array(json_object('branch_id', bs2.branch_id, 'branch_name', b2.name, 'quantity', bs2.quantity, 'branch_role', b2.role, 'branch_active', b2.is_active)) AS branch_stock_json
        FROM branch_stock bs2
        JOIN branches b2 ON b2.id = bs2.branch_id
        GROUP BY bs2.product_id
      ) bsj ON bsj.product_id = p.id
      WHERE (p.is_active = 1 OR ${productHasStockSql('p')})
      ORDER BY lower(p.name) ASC
    `).all<Record<string, unknown>>({ branchId })
    // Same normalization as the no-branchId path below: this used to omit
    // branch_stock entirely, which the frontend's per-branch availability
    // checks (Inventory.tsx handleAdjust/handleTransfer -- "how much of
    // this product exists in the selected branch?") read as "0 in every
    // branch" whenever a branch filter was active, even though
    // display_quantity right above was already correct for that branch.
    // That's what produced a misleading "no stock in this branch" error on
    // a genuinely successful remove/transfer whenever the Inventory page's
    // branch filter wasn't "All branches".
    const branchScopedItems = (rows || []).map(inventoryProductRow)
    return c.json(branchScopedItems)
  }

  const rows = await db.prepare(`
    SELECT p.*,
      p.stock_quantity AS display_quantity,
      ${stockValueSql('usd', 'COALESCE(p.stock_quantity, 0)')} AS stock_value_usd,
      ${stockValueSql('khr', 'COALESCE(p.stock_quantity, 0)')} AS stock_value_khr,
      ${stockValueUnknownSql('COALESCE(p.stock_quantity, 0)')} AS stock_value_unknown,
      COALESCE(bsj.branch_stock_json, '[]') AS branch_stock_json
    FROM products p
    -- Pre-aggregated once, not a per-row correlated subquery -- see the
    -- branchId-scoped path above for why.
    LEFT JOIN (
      SELECT bs2.product_id,
             json_group_array(json_object('branch_id', bs2.branch_id, 'branch_name', b2.name, 'quantity', bs2.quantity, 'branch_role', b2.role, 'branch_active', b2.is_active)) AS branch_stock_json
      FROM branch_stock bs2
      JOIN branches b2 ON b2.id = bs2.branch_id
      GROUP BY bs2.product_id
    ) bsj ON bsj.product_id = p.id
    WHERE (p.is_active = 1 OR ${productHasStockSql('p')})
    ORDER BY lower(p.name) ASC
  `).all<Record<string, unknown>>({})

  const items = (rows || []).map(inventoryProductRow)
  return c.json(items)
})

// GET /stats -- the stock counts and stock value of the filtered product set
// (the same filters /products/search applies). It carries no sales figures:
// the stats strip's money comes from the sales kernel and the returns report.
app.get('/stats', async (c) => {
  const query = c.req.query() as InventoryFilterQuery
  const lowStock = await loadLowStockConfig(c.env)
  const { where, joins, params, stockExpr } = appendInventoryProductFilters(query, lowStock)
  const joinSql = joins.join('\n')
  const whereSql = `WHERE ${where.join(' AND ')}`
  const db = getDb(c.env)

  // Family-aware (see familyStockStats.ts) so the counts agree with the
  // family-grouped pagination total of the product list below the stat cards.
  const familyStats = await getFamilyStockStats({ db, lowStock, joinSql, whereSql, params, qtyExpr: stockExpr })

  return c.json({
    item: {
      total_products: familyStats.total_products,
      in_stock: familyStats.in_stock,
      healthy: familyStats.healthy,
      low_stock: familyStats.low_stock,
      out_of_stock: familyStats.out_of_stock,
      stock_quantity: familyStats.stock_quantity,
      stock_value_usd: familyStats.stock_value_usd,
      stock_value_khr: familyStats.stock_value_khr,
      stock_value_unknown_products: familyStats.stock_value_unknown_products,
      stock_value_unknown_quantity: familyStats.stock_value_unknown_quantity,
      // Back-compat aliases for the unfiltered shape above, so existing
      // callers reading product_count/low_stock_count/out_of_stock_count
      // keep working whether or not a filter was applied.
      product_count: familyStats.total_products,
      low_stock_count: familyStats.low_stock,
      out_of_stock_count: familyStats.out_of_stock,
    },
  })
})

app.get('/movements', async (c) => {
  const query = c.req.query()
  let continuousWindow
  try { continuousWindow = parseContinuousReadWindow(query) } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    return c.json({ error: (error as Error).message }, 400)
  }
  const page = clampInt(query.page, 1, 1, 100000)
  const pageSize = clampInt(query.pageSize, 100, 1, 50000)
  const offset = (page - 1) * pageSize
  const db = getDb(c.env)

  const where: string[] = []
  const params: Record<string, unknown> = {}

  const branchId = Number.parseInt(String(query.branchId || query.branch_id || ''), 10)
  if (Number.isFinite(branchId) && branchId > 0) {
    params.branchId = branchId
    where.push('branch_id = @branchId')
  }

  // Precise product scoping for the Inventory product-detail "view stock
  // history" preview -- previously the only way to scope movements to one
  // product was the fuzzy `search` (product_name LIKE) filter, which can
  // both under-match (a product renamed since some of its movements were
  // logged) and over-match (another product with a similar/substring name).
  const productId = Number.parseInt(String(query.productId || query.product_id || ''), 10)
  if (Number.isFinite(productId) && productId > 0) {
    params.productId = productId
    where.push('product_id = @productId')
  }

  const userId = Number.parseInt(String(query.userId || query.user_id || ''), 10)
  if (Number.isFinite(userId) && userId > 0) {
    params.userId = userId
    where.push('user_id = @userId')
  }

  const terms = splitSearchTerms(query.search || query.q || '')
  if (terms.length) {
    const mode = String(query.searchMode || query.search_mode || 'AND').toUpperCase() === 'OR' ? 'OR' : 'AND'
    // The "view stock history" movement-log search, scoped to the movement's
    // own fields (product_name/branch_name/user_name/movement_type/reason).
    //
    // This mirrors buildSalesSearchWhere (routes/sales.ts): ONE shallow
    // concatenated haystack + buildLikeAliasClause per word with
    // alreadyNormalizedCols=true. Previously each of the five columns was wrapped
    // in normalizedHaystackSql's default ~78-level diacritic REPLACE chain, then
    // ORed across the five and ANDed across up to eight words -- an expression
    // tree that measured ~90 levels deep and risked D1's hard depth-100
    // statement limit (SQLITE_TOOBIG) at production movement volume, the exact
    // class of failure migration 0037 fixed for products and 0082 for
    // sales/returns. splitSearchTerms already diacritic-folds the query words,
    // and each word matches independently, so multi-word queries still work.
    //
    // Diacritic PARITY with Sales/Returns (their write-time search_normalized
    // column, migration 0082) is a flagged follow-up: inventory_movements has 33
    // scattered INSERT sites and no shared writer, and movement text is a
    // denormalized copy of product names (measured ~0 Latin diacritics in Part
    // 484), so the practical loss is nil and the crash risk is what mattered.
    //
    // N13 (round 2): the haystack itself lives in lib/movementSearch.ts and is
    // built from the SAME branch and actor expressions the SELECT below renders
    // -- searching the raw snapshots asked about values that are nowhere on the
    // screen. Same shallow shape, same alreadyNormalizedCols=true contract.
    const [{ phoneSearchAccessOf }, { searchableColumnSql }] = await Promise.all([import('../lib/phoneAccess'), import('../lib/phoneSearchGuard')])
    const phoneAccess = phoneSearchAccessOf(c.get('user'))
    const movementHaystack = movementSearchHaystackSql('inventory_movements', (sql, key) => searchableColumnSql({ sql, key }, phoneAccess))
    const termClauses = terms.map((term, index) => buildLikeAliasClause(term, [movementHaystack], params, `search${index}`, true))
    where.push(`(${termClauses.join(` ${mode} `)})`)
  }

  const startDate = String(query.startDate || query.start_date || '').trim()
  if (continuousWindow) {
    where.push(continuousReadWindowSql('created_at'))
    Object.assign(params, continuousWindow)
  }
  if (startDate && !continuousWindow) {
    params.startDate = startDate
    // Local (UTC+7) calendar day. The date()-normalized bound is shape-agnostic
    // (inventory_movements.created_at is a MIX of ISO 'T'/'Z' and space forms) and
    // is AND-ed with a sargable date-only floor so idx_inventory_movements_created_pg
    // is still used instead of a full scan. See businessDateWindow.ts.
    where.push(localDateAtOrAfter('created_at'))
  }
  const endDate = String(query.endDate || query.end_date || '').trim()
  if (endDate && !continuousWindow) {
    params.endDate = endDate
    // Admits all of the local end day and excludes the next local day.
    where.push(localDateAtOrBefore('created_at'))
  }

  // The export walks the range by id, so a movement made while it reads cannot push another between two steps. It counts once, at the first step.
  const byId = query.afterId !== undefined
  if (byId) { params.afterId = Number.parseInt(String(query.afterId), 10) || 0; where.push('id > @afterId') }
  const walkTable = byId && walksByIdThroughTable(startDate, endDate)

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  // N13 (round 2): the COUNT and the page SELECT are independent reads over
  // the same WHERE/params -- no data dependency on each other -- so they go
  // over the wire as one db.batch() round trip instead of two sequential
  // prepare().get()/prepare().all() calls, same shape as
  // familyPagination.ts's paginateProductFamilies.
  //
  // N13: the branch a movement happened at. Sale/return-family rows carry
  // branch_id but no branch_name snapshot, so this drill showed an empty
  // Branch column for them; resolved from the id (snapshot-first) via the
  // shared expression. It is aliased rather than named branch_name because
  // `SELECT *` already emits that column, and folded back onto branch_name in
  // JS so every consumer still sees one field.
  // N13: the ACTOR is resolved the same way and for the same reason -- older
  // rows snapshot the full name, and every history surface names the account
  // username. Same aliased-then-folded shape as the branch.
  // N13: and the RECORD the row belongs to -- reference_id alone identifies
  // nothing to a person, so the receipt it names is resolved here too. These
  // two are new column names, so they need no fold.
  const pageStatement = {
    sql: `
        SELECT *, ${movementBranchNameSql('inventory_movements')} AS ${RESOLVED_BRANCH_NAME_COLUMN},
          ${movementActorNameSql('inventory_movements')} AS ${RESOLVED_ACTOR_NAME_COLUMN},
          ${movementReferenceSelectSql('inventory_movements')}
        FROM inventory_movements${walkTable ? ' NOT INDEXED' : ''}
        ${whereSql}
        ORDER BY ${byId ? 'id ASC' : 'created_at DESC, id DESC'}
        LIMIT @pageSize OFFSET @offset
      `,
    params: { ...params, pageSize, offset: byId ? 0 : offset },
  }
  const counted = !byId || params.afterId === 0
  const [totalResult, itemsResult] = await db.batch([
    { sql: counted ? `SELECT COUNT(*) AS count FROM inventory_movements ${whereSql}` : 'SELECT NULL AS count', params },
    pageStatement,
  ])
  const total = counted ? (totalResult?.results?.[0] as { count?: number } | undefined)?.count || 0 : null
  const items = (itemsResult?.results ?? []) as Record<string, unknown>[]
  return c.json({ items: (items || []).map((row) => withResolvedActorName(withResolvedBranchName(row))), total, page, pageSize, totalPages: Math.max(1, Math.ceil(Number(total) / pageSize)) })
})

// U-records: ONE movement's stock before -> after, for the Movements tab's
// record float. The same set-based helper the stock-in session lines use
// (lib/stockLedgerQuery.ts, parity with the Stock Changes ledger pinned in
// scripts/test-stock-in-line-balance-pure.cjs) -- one statement. Fetched on
// open rather than joined into every /movements page, which can be 20k rows.
// null when not derivable; the float shows "—", never a guess. Loaded on
// use, like lib/stockSession above, so this route file's import graph (which
// the route harnesses mirror) does not grow for one read.
app.get('/movements/:id/balance', async (c) => {
  const id = Number.parseInt(String(c.req.param('id') || ''), 10)
  if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: 'Invalid movement id' }, 400)
  const { loadMovementStockBalances, movementBalanceFields } = await import('../lib/stockLedgerQuery')
  // Owner, 26 Sep: the branch pair and the total pair (before_qty/after_qty
  // stay the total, for compatibility), plus the active-branch count.
  const { balances, activeBranchCount } = await loadMovementStockBalances(getDb(c.env), [id])
  return c.json({ id, ...movementBalanceFields(balances.get(id)), active_branch_count: activeBranchCount })
})

// ---- Reasons (saved as JSON in settings, matching the Docker backend) ----

// The list and what each reason counts as: lib/stockReason.ts.
app.get('/reasons', async (c) => c.json({ items: await readReasons(getDb(c.env)) }))

// The movements a rename also changes: "Old", and "Old: note", of which only the first word is the reason. Lines the app finds again by their reason keep it.
const linkedReason = () => `(lower(trim(COALESCE(reason,''))) = @from OR substr(lower(trim(COALESCE(reason,''))),1,length(@from)+1) = @from || ':') AND NOT ${movementReasonLockedSql()}`

app.get('/reasons/impact', async (c) => {
  const type = String(c.req.query('type') || 'adjust').trim().toLowerCase()
  const from = String(c.req.query('from') || '').trim()
  const to = String(c.req.query('to') || '').trim()
  if (!from || !to) return c.json({ error: 'Source and target reasons are required' }, 400)
  const db = getDb(c.env)
  // Two independent reads (the saved-reasons settings row, the linked-movement
  // count) with no data dependency on each other -- one db.batch() round trip
  // instead of two sequential get() calls.
  const [settingsResult, countResult] = await db.batch([
    { sql: "SELECT value FROM settings WHERE key = 'inventory_saved_reasons'" },
    { sql: `SELECT COUNT(*) AS n FROM inventory_movements WHERE ${linkedReason()}`, params: { from: from.toLowerCase() } },
  ])
  const saved = savedReasons((settingsResult?.results?.[0] as { value?: string } | undefined)?.value)
  const movements = Number((countResult?.results?.[0] as { n?: number } | undefined)?.n || 0)
  return c.json({
    type, from, to,
    configured: saved.some((item) => item.type === type && item.label.toLowerCase() === from.toLowerCase()),
    target_exists: saved.some((item) => item.type === type && item.label.toLowerCase() === to.toLowerCase()),
    linked_records: movements,
    live_snapshots: { inventory_movements: movements },
    historical_snapshots_preserved: ['audit_logs', 'action history payloads'],
  })
})

app.post('/reasons/replace', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'inventory', 'edit_reasons') === 'none') return c.json({ error: 'No permission' }, 403)
  if (getPermissionTier(user, 'inventory') !== 'full') {
    return c.json({ error: 'Replacing saved or linked reasons requires Full Access to Inventory.', code: 'full_access_required' }, 403)
  }
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  const type = String(body.type || 'adjust').trim().toLowerCase()
  const from = String(body.from || '').trim()
  const to = String(body.to || '').trim()
  const scope = body.scope === 'linked' ? 'linked' : 'saved_only'
  if (!from || !to) return c.json({ error: 'Source and target reasons are required' }, 400)
  const db = getDb(c.env)
  const saved = await readReasons(db)
  const isReason = (item: InventoryReason, label: string) => item.type === type && item.label.toLowerCase() === label.toLowerCase()
  // The mark goes with the name. A reason that exists under the new name stays as it is, with its own mark.
  const taken = from.toLowerCase() !== to.toLowerCase() && saved.some((item) => isReason(item, to))
  const next = normalizeReasons(saved.flatMap((item) => (!isReason(item, from) ? [item] : taken ? [] : [{ ...item, label: to }])))
  if (!isAdminControlUser(user) && !keepsMarkedReasons(saved, next)) return c.json(REASON_ADMIN_ONLY, 403)
  const statements: Array<{ sql: string; params: Record<string, unknown> }> = [{
    sql: `INSERT INTO settings (key, value, updated_at) VALUES ('inventory_saved_reasons', @value, CURRENT_TIMESTAMP)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
    params: { value: JSON.stringify(next) },
  }]
  if (scope === 'linked') statements.push({
    sql: `UPDATE inventory_movements SET reason = @to || substr(trim(reason),length(@from)+1) WHERE ${linkedReason()}`,
    params: { from: from.toLowerCase(), to },
  })
  const results = await ordinaryBusinessBatch(db, statements)
  const linkedResult = results[1] as unknown as { changes?: number; meta?: { changes?: number } } | undefined
  const changed = scope === 'linked' ? Number(linkedResult?.meta?.changes ?? linkedResult?.changes ?? 0) : 0
  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'replace', 'inventory_reason', null, { type, from, to, scope, changed, ...markHistory(saved, next) })
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'reasons_replace', type, from, to, scope }))
  return c.json({ success: true, items: next, scope, changed })
})

app.put('/reasons', async (c) => {
  const user = c.get('user')
  // Per-action override (Part 546): 'inventory:edit_reasons' switched off
  // blocks both the direct write and the review-queue path below.
  if (getActionTier(user, 'inventory', 'edit_reasons') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const asked = normalizeReasons(body.items || body.reasons || [])

  // Part 152: the first inventory write wired into the Review Required
  // queue -- picked first because, unlike adjust/transfer/move-row below,
  // it has no live-state dependency at apply time (no batch ledger, no
  // current-stock check that could go stale between queueing and
  // approval) -- replaying it later through the exact same INSERT...ON
  // CONFLICT is exactly as safe as applying it now. See reviewApply.ts's
  // matching applier and the comment on adjust/transfer/move-row below
  // for why those three are NOT wired yet.
  // A queued list carries no marks: whoever has to ask is no administrator. The approval keeps the marks in force, and only an administrator approves one without a marked reason.
  const pendingId = await maybeQueueForReview(c.env, user, 'inventory', {
    actionType: 'update',
    entityType: 'inventory_reason',
    entityId: null,
    payload: { items: asked.map(({ type, label }) => ({ type, label })) },
    summary: `Update inventory reasons list (${asked.length} item${asked.length === 1 ? '' : 's'})`,
  })
  if (pendingId != null) {
    return c.json({ success: true, pending: true, pendingActionId: pendingId }, 202)
  }

  const db = getDb(c.env)
  const saved = await readReasons(db)
  const items = reasonsToSave(asked, saved, isAdminControlUser(user))
  if (!isAdminControlUser(user) && !keepsMarkedReasons(saved, items)) return c.json(REASON_ADMIN_ONLY, 403)
  await runOrdinaryBusinessWrite(db, `
    INSERT INTO settings (key, value, updated_at) VALUES ('inventory_saved_reasons', @value, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
  `, { value: JSON.stringify(items) })
  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'update', 'inventory_reason', null, { count: items.length, ...markHistory(saved, items) })
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'reasons_update' }))
  return c.json({ items })
})

// ---- Stock writes: adjust / transfer / move-row ----
//
// Part 152 status: NOT wired into the Review Required queue, unlike
// /reasons above -- deliberately scoped out rather than rushed. All
// three read and consume LIVE state as part of applying the write itself
// (current branch_stock quantity for a remove's insufficient-stock check;
// active batch rows for the FIFO drain/receive ledger; a fresh identity-
// match lookup for unlockPricing's sibling-row resolution) -- the same
// "replay through the exact write path" pattern that's safe for fees'
// delete, products' create/update/delete, and /reasons above (all of
// which write straight from the queued payload with no dependency on
// what's changed since) would, here, either need to re-validate all of
// that live state at *approval* time (a batch a requester picked could
// be fully drained by someone else before a reviewer approves; a
// remove's "only N available" check could pass at queue time and fail --
// or silently under/over-remove -- at apply time) or accept replaying
// against state that's since moved. Needs its own design pass (does the
// approval re-check and reject on conflict, or re-resolve against
// current state and tell the reviewer what changed) before wiring, not
// just the same registerApplier pattern used elsewhere. Recorded as its
// own Open item in progress.md rather than left implicit here.

// Fields the "receive stock" grouping decision cares about -- everything
// that makes a row a genuinely different sellable item, deliberately
// excluding branch/stock_quantity (see findIdentityMatch's own comment:
// this is the exact same name_key + cost + barcode rule
// transfers, CSV import, and merge-duplicates already use, so a manual
// Add Stock with edited selling pricing resolves to a row the same way every
// other path in the app already would). `cost_price_usd/khr` and
// `purchase_price_usd/khr` are kept mirrored to the same value everywhere
// they're written (see mirrorCostFields below) -- the schema still has
// both columns (0001_init.sql), but nothing user-facing treats them as
// two different numbers any more, so only one ("cost") is ever asked for.
type StockRowFields = {
  id: number
  name: string | null
  sku: string | null
  barcode: string | null
  category: string | null
  brand: string | null
  unit: string | null
  description: string | null
  supplier: string | null
  parent_id: number | null
  selling_price_usd: number | null
  selling_price_khr: number | null
  wholesale_price_usd: number | null
  wholesale_price_khr: number | null
  discount_enabled: number | null
  discount_type: string | null
  discount_percent: number | null
  discount_amount_usd: number | null
  discount_amount_khr: number | null
  purchase_price_usd: number | null
  purchase_price_khr: number | null
  cost_price_usd: number | null
  cost_price_khr: number | null
  low_stock_threshold: number | null
  out_of_stock_threshold: number | null
}

const STOCK_ROW_COLUMNS = `id, name, sku, barcode, category, brand, unit, description, supplier, parent_id,
  selling_price_usd, selling_price_khr, wholesale_price_usd, wholesale_price_khr,
  discount_enabled, discount_type, discount_percent, discount_amount_usd, discount_amount_khr,
  purchase_price_usd, purchase_price_khr, cost_price_usd, cost_price_khr,
  low_stock_threshold, out_of_stock_threshold`

// Sets purchase_price_* and cost_price_* to the same value -- the single
// "Cost" input the frontend now sends. Kept as its own function (rather
// than inlined at each write site) so every write path that used to ask
// for "cost" and "purchase" separately stays in sync from one place.
// An unknown cost stays NULL on cost_price_*; the purchase_price_* mirror is
// DEFAULT 0 (0 there means "unfilled"), so it takes 0 rather than NULL.
// The rule itself is mirrorCostColumns (lib/catalogCostRecompute.ts), shared by every writer of a cost.
function mirrorCostFields(usd: number | null, khr: number | null) {
  return mirrorCostColumns({ purchase_price_usd: 0, purchase_price_khr: 0, cost_price_usd: usd, cost_price_khr: khr })
}

// "Add stock with pricing unlocked": the receiving-different-stock case
// that used to require the separate Move Stock modal (quick-create a
// destination row, then move quantity onto it). Applies the exact same
// identity rule findIdentityMatch already uses for transfers/import/
// merge-duplicates (lib/productDetailRule.ts): same name group + same
// DETAIL (the barcode, and nothing else) is one row; only a different
// barcode is a different row. Cost, selling and wholesale price are
// deliberately not part of that -- cost is what we paid on one receipt and
// belongs to the batch ledger, the other two are what we plan to charge.
// Returns the product id stock should actually be added to -- either the
// source row itself (the ordinary case: the barcode did not change), an
// existing sibling row that already carries the edited barcode, or a
// brand-new sibling row created to hold a barcode nothing else has.
async function resolveAddStockTarget(
  env: Env,
  source: StockRowFields,
  overrides: {
    sellingUsd: number; sellingKhr: number
    wholesaleUsd: number; wholesaleKhr: number
    discountEnabled: boolean; discountType: string; discountPercent: number; discountAmountUsd: number; discountAmountKhr: number
    costUsd: number | null; costKhr: number | null
    barcode: string | null
  },
  preflightReceiptCost: (target: Pick<ProductIdentityRow, 'id' | 'cost_price_usd' | 'cost_price_khr'>) => void | Promise<void>,
): Promise<{ product: Pick<ProductIdentityRow, 'id' | 'name' | 'cost_price_usd' | 'cost_price_khr'>; created: boolean }> {
  const db = getDb(env)
  const candidate: ProductIdentityRow = {
    id: source.id,
    name: source.name,
    barcode: overrides.barcode,
    cost_price_usd: overrides.costUsd,
    cost_price_khr: overrides.costKhr,
    selling_price_usd: overrides.sellingUsd,
    selling_price_khr: overrides.sellingKhr,
  }

  // THE identity rule (lib/productDetailRule.ts), as it has stood since
  // Sep 4 2026: the barcode is the ONLY detail. Cost is NOT identity -- two
  // receipts of the same article at different prices are ONE row, and the
  // costs merge (resolveMergedCost) rather than forking a child row.
  //
  // This function used to spell that rule out itself, and went on spelling
  // out the OLD version of it after the rule changed. It required the cost
  // to match as well, and then handed the leftover to findIdentityMatch --
  // which excludes the source row (`id != @id`). With only one row on the
  // barcode there was nothing else to find, so every Add Stock at a new
  // cost fell through and INSERTed a sibling carrying the SAME barcode.
  //
  // That is not hypothetical. Production, Sep 3 2026: "Olay Serum Body
  // Lotion 547ml" / 075609215322 received 28 units at 17.50 against a row
  // costed 17.00. The add forked row 47155; the 28 units and their lot
  // landed on it, while the POS -- which resolves the barcode to row 4758 --
  // showed Out of Stock over a lot list of 31 zeroes. Stock the person had
  // just received became unsellable. The split then survived the 0109 fold,
  // which moves branch_stock but by its own written design not batches, so
  // the units ended up stranded on a deactivated row.
  //
  // So: the same barcode means the SOURCE row. Always, with no lookup and
  // no fork. This was the one call site that re-implemented the rule rather
  // than delegating; every other one goes through productDetailSignature
  // and inherited the Sep-4 change for free (routes/branches.ts,
  // lib/importEngine.ts, lib/productIdentity.ts -- all swept, all clean).
  //
  // The receipt's own cost is NOT lost by staying on this row: it is written
  // to the batch and movement ledgers (`unit_cost_usd`, see receiveBatchStock
  // and the inventory_movements INSERT below), which is where per-receipt
  // cost belongs. `products.cost_price_*` is deliberately left untouched
  // here -- re-deriving the catalog cost from a receipt is a separate
  // decision with its own drift trap (averaging against the stored scalar
  // compounds on every repeat receipt, so it would have to be re-derived
  // from the ledger's DISTINCT costs, not folded in pairwise), and it is
  // recorded as an open ruling rather than silently taken here.
  // identityBarcodeKey, not a bare lowerTrim: a barcode retyped with a leading
  // zero is the SAME code, and forking a row on it is how the twins got into
  // the catalogue in the first place.
  if (identityBarcodeKey(overrides.barcode) === identityBarcodeKey(source.barcode)) {
    await preflightReceiptCost(source)
    return { product: source, created: false }
  }

  // A genuinely different barcode is a different article -- but another
  // child row in the same name group may already carry it, in which case
  // the stock belongs there rather than on a third row.
  const match = await findIdentityMatch(db, candidate)
  if (match) {
    await preflightReceiptCost(match)
    return { product: match, created: false }
  }

  // No existing row has this exact combination -- create a new sibling
  // row (same name, so it still groups with the source in every view
  // that groups by name -- see products.ts's own "most real groups...
  // share a name with no is_group/parent_id set at all" comment) carrying
  // the edited pricing, and mirror it into the source's parent, if any.
  const cost = mirrorCostFields(overrides.costUsd, overrides.costKhr)
  await preflightReceiptCost({ id: 0, cost_price_usd: overrides.costUsd, cost_price_khr: overrides.costKhr })
  const insertPayload = {
    name: source.name,
    sku: null,
    barcode: overrides.barcode,
    category: source.category,
    brand: source.brand,
    unit: source.unit,
    description: source.description,
    supplier: source.supplier,
    parent_id: source.parent_id ?? null,
    is_group: 0,
    is_active: 1,
    selling_price_usd: overrides.sellingUsd,
    selling_price_khr: overrides.sellingKhr,
    wholesale_price_usd: overrides.wholesaleUsd,
    wholesale_price_khr: overrides.wholesaleKhr,
    discount_enabled: overrides.discountEnabled ? 1 : 0,
    discount_type: overrides.discountType || 'percent',
    discount_percent: overrides.discountPercent,
    discount_amount_usd: overrides.discountAmountUsd,
    discount_amount_khr: overrides.discountAmountKhr,
    ...cost,
    low_stock_threshold: source.low_stock_threshold,
    out_of_stock_threshold: source.out_of_stock_threshold,
    stock_quantity: 0,
  }
  const columns = Object.keys(insertPayload)
  const [result] = await executeStockTransaction(db, [{ sql: `
    INSERT INTO products (${columns.join(', ')}, created_at, updated_at)
    VALUES (${columns.map((col) => `@${col}`).join(', ')}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
  `, params: insertPayload }], 'retry')
  return { product: { id: Number(result.meta.last_row_id), name: source.name, ...cost }, created: true }
}

async function defaultBranchId(env: Env): Promise<number | null> {
  const row = await getDb(env).prepare("SELECT id FROM branches WHERE is_active = 1 ORDER BY is_default DESC, id ASC LIMIT 1").get<{ id: number }>({})
  return row?.id ?? null
}

async function branchStockQty(env: Env, productId: number, branchId: number): Promise<number> {
  const row = await getDb(env).prepare('SELECT quantity FROM branch_stock WHERE product_id = @productId AND branch_id = @branchId').get<{ quantity: number }>({ productId, branchId })
  return row ? num(row.quantity) : 0
}

// The answer every stock removal gives when the stock it read is gone by the
// time it writes (an in-batch guard or a strict CHECK refused the batch, so
// NOTHING was written). The frontend translates the code
// (utils/stockAdjustOutcome.ts); the English is the direct-API fallback.
// A plain Set's own guard failing inside its batch: SQLite names the bad JSON path, which is this word.
const SET_STOCK_MOVED = 'stock_set_moved'
const isSetStockMoved = (error: unknown) => String(error).includes(SET_STOCK_MOVED)
const SET_STOCK_MOVED_BODY = { error: 'Stock changed while this was being saved. Nothing was changed; refresh and try again.', code: 'stock_conflict' } as const

const STOCK_REMOVAL_CONFLICT = {
  error: 'The stock changed while this was being saved. Nothing was changed; refresh and try again.',
  code: 'stock_removal_conflict',
} as const

async function applyStockDelta(env: Env, productId: number, branchId: number, delta: number, ordinaryReceiving = false) {
  const db = getDb(env)
  if (delta < 0) {
    // SCAN1 STK-C: a decrement must never go through the accumulating UPSERT
    // below. Its VALUES row carries the negative delta, SQLite checks
    // CHECK(quantity >= 0) (migration 0058) on that candidate row before ON
    // CONFLICT is considered, and so the write failed every time. The strict,
    // guarded UPDATE is the one removal idiom (planBranchStockRemoval).
    await executeStockTransaction(db, planBranchStockRemoval({ productId, branchId, quantity: -delta }), 'retry')
    return
  }
  await executeStockTransaction(db, [
    ...(delta > 0 ? [productStockGuardStatement([productId], 'active')] : []),
    ...(ordinaryReceiving ? [receivingBranchAssertion(branchId)] : []),
    {
      sql: `INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (@productId, @branchId, @delta)
            ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = quantity + excluded.quantity`,
      params: { productId, branchId, delta },
    },
    {
      sql: 'UPDATE products SET stock_quantity = COALESCE(stock_quantity, 0) + @delta, updated_at = CURRENT_TIMESTAMP WHERE id = @productId',
      params: { productId, delta },
    },
  ], 'retry')
}

// Pulled out from behind `app.post('/adjust', ...)` (P4-B, batched fast
// stock-in) so lib/stockInCommit.ts's batched-commit route can run the exact
// same validation/write kernel per line instead of re-implementing it -- the
// body only, no logic changed. The route registration right below is now a
// three-line wrapper: parse the body, call this, done. Exported for that one
// other caller; nothing else should import it (use POST /adjust).
// Required durable per-line idempotency. Replays return the original result;
// rolled-back attempts release their unwritten claim. An unavailable receipt
// store refuses before any stock write.
export async function runAdjustAction(c: InventoryContext, body: Record<string, unknown>, beforeSet = false): Promise<Response> {
  // Refusals that need no database run BEFORE the receipt claim, so a denied or
  // malformed request never opens a connection (the claim is a D1 round trip).
  // N13: the request id was optional, so a retry of a lost answer applied the
  // delta twice for any caller that sent none. Required now, after the
  // permission checks so a denied user still gets the denial.
  const denied = adjustPermissionRefusal(c, body)
  if (denied) return denied
  if (stockMutationRequestIdMissing(body)) return c.json(STOCK_MUTATION_REQUEST_ID_REQUIRED, 400)
  const metrics = (c as unknown as { get(key: string): unknown }).get('requestMetrics') as RequestMetrics | undefined
  const callCounting = (await metrics?.callCounting?.()) === true
  // A direct Set is held while any count of that product at that branch waits for approval (owner rule), whatever the request says: EVERY Set asks (scoped, or the older branch-total Set that is converted to an add or a remove: lot-less Set-session lines and fast stock-in lines arrive that way), and a request that names its
  // count (icfix_..., Fix stock) is held for that count on any /adjust. The approval's own writes carry their approvalClaim and step over that approval only. Loaded only for such a request,
  // like the lot writer below, so every other /adjust stays byte-identical. Ahead of the receipt claim: a held request opens none.
  // Units put on an existing date by count (no purchase) are held like a Set: the waiting count may already hold them.
  const sentType = String(body.type || '') // as the save reads it
  const scopedSet = sentType === 'set' || (sentType === 'add' && body.attribution === 'correction' && body.batchId != null)
  const namesCount = typeof body.client_request_id === 'string' && body.client_request_id.startsWith('icfix_')
  // An approval's own variance line (a valid claim) is not asked: queue-first supersedes every older count of the product and refuses a newer one while an approval applies, so no other count of it
  // can wait, and the claim itself is checked inside the stock batch. That is one hold query fewer for every line of every approval.
  const underClaim = body.variance !== undefined && body.approvalClaim != null
  // Units put on a date by count are a JSON whole number, 1 or more. An approval's own writes are checked by their claim.
  if (sentType === 'add' && body.attribution === 'correction' && body.approvalClaim == null
    && !(typeof body.quantity === 'number' && Number.isSafeInteger(body.quantity) && body.quantity >= 1)) {
    return c.json({ error: 'Quantity must be a whole number, 1 or more.', code: 'invalid_quantity' }, 400)
  }
  // A Set's own damaged step is held as the Set is, so nothing of the item moves while its count waits.
  const removal = beforeSet && sentType === 'remove'
  if ((scopedSet || namesCount || removal) && !underClaim) {
    const { fixStockHeldByApproval, approvalClaimSession, FIX_STOCK_COUNT_PENDING } = await import('../lib/inventoryCheckFixStock')
    const { readSwitch } = await import('../lib/readSwitches')
    // The branch is read as the save reads it.
    const productId = Number.parseInt(String(body.productId ?? ''), 10), requestedBranch = body.branchId != null ? Number(body.branchId) : null
    if (scopedSet && requestedBranch !== null && !(Number.isSafeInteger(requestedBranch) && requestedBranch > 0)) return c.json(RECEIVING_BRANCH_INACTIVE, 409)
    // A scoped Set and a removal are held product-wide while the counts queue is live (ic_fix_stock); a named count on any other /adjust keeps its ic_lot_counts widening.
    const byQueue = scopedSet || removal
    const productWide = Number.isSafeInteger(productId) && productId > 0
      && ((byQueue && await readSwitch(c.env, 'ic_fix_stock')) || (!scopedSet && namesCount && await readSwitch(c.env, 'ic_lot_counts')))
    const branchId = requestedBranch !== null && Number.isSafeInteger(requestedBranch) && requestedBranch > 0 ? requestedBranch : productWide && byQueue ? await defaultBranchId(c.env) : null
    const widened = productWide && branchId ? { productId, branchId, alsoBranchId: branchRedirectTarget(c), exceptSession: approvalClaimSession(body) } : undefined
    // A saved line gets its saved answer; nothing is written.
    if (await fixStockHeldByApproval(getDb(c.env), body.client_request_id, widened)
      && !await stockMutationWasWritten(getDb(c.env), c.get('user')?.id, body)) return c.json(FIX_STOCK_COUNT_PENDING, 409)
  }
  return withStockMutationReceipt(
    () => getDb(c.env),
    c.get('user')?.id ?? null,
    'adjust',
    body,
    (value, status) => c.json(value as never, status as never),
    async (markWritten, atomicMark) => {
      const once = () => runAdjustActionKernel(c, body, markWritten, atomicMark)
      // A plain Set whose read figure moved wrote nothing: read again and write once more, then refuse.
      // A refusal of the second try may also be a lost answer to a batch that committed: the receipt's written mark tells, and then the result is unknown.
      const setAgain = async () => {
        try {
          const response = await once()
          if (response.status !== 400 && response.status !== 409) return response
          const receipt = await getDb(c.env).prepare('SELECT written FROM stock_mutation_receipts WHERE actor_id=@actor AND request_id=@request')
            .get<{ written: number }>({ actor: c.get('user')?.id ?? null, request: String(body.client_request_id ?? body.clientRequestId ?? '').trim() })
          if (Number(receipt?.written) === 1) throw new StockTransactionOutcomeUnknownError()
          return c.json(SET_STOCK_MOVED_BODY, 409)
        } catch (error) {
          if (isSetStockMoved(error) || error instanceof StockMutationBudgetError) return c.json(SET_STOCK_MOVED_BODY, 409)
          throw error
        }
      }
      try { return await once().catch(error => { if (!isSetStockMoved(error)) throw error; return setAgain() }) }
      catch (error) {
        const transactionRefusal = stockTransactionRefusal(error)
        if (transactionRefusal) return c.json(transactionRefusal, 503)
        const stockGuard = productStockGuardError(error)
        if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
        if (isReceivingBranchError(error)) return c.json(RECEIVING_BRANCH_INACTIVE, 409)
        const refusal = branchEffectRefusal(error)
        if (refusal) return c.json(refusal, 409)
        if (isBranchRedirectGuardError(error)) return c.json(await branchRedirectGuardRefusal(getDb(c.env), Number(body.branchId), () => branchRedirectTarget(c)), 409)
        throw error
      }
    },
    { requireReceipt: true, budget: (() => {
      // One retry each: receipt2 + result2 + audit2 + cache6 + Telegram4.
      // A changed selling price can add a second audit (two attempts).
      return metrics?.invocation ? { used: () => callCounting ? metrics.invocation.attemptedCalls : metrics.invocation.attemptedStatements, limit: getPlanLimits(c.env).d1QueriesPerInvocation,
        reserve: body.sellingPriceUsd != null || body.sellingPriceKhr != null || body.wholesalePriceUsd != null ? 18 : 16, callCounting } : undefined
    })() },
  )
}

function adjustPermissionRefusal(c: InventoryContext, body: Record<string, unknown>): Response | null {
  const user = c.get('user')
  if (hasAcquisitionCostInput(body, user)) {
    return c.json({ error: 'Entering receipt costs needs Edit product costs.', code: 'product_cost_edit_required' }, 403)
  }
  // Part 152: not yet wired into the Review Required queue (see the
  // comment above /reasons for why -- live batch/stock state at apply
  // time makes "queue now, replay later" unsafe without its own design
  // pass). Explicitly blocked for a review-tier user rather than silently
  // falling through to a full-access write now that the top-level
  // middleware admits review-tier users for reads.
  if (getActionTier(user, 'inventory', 'adjust') !== 'full') {
    return c.json({ error: 'Stock adjustments require Full Access to Inventory -- Review support for this action is not built yet.' }, 403)
  }
  return null
}

// `markWritten` is the receipt guard's write barrier (lib/stockMutationReceipt.ts).
// It is called ONCE, immediately before the first statement in this kernel that
// can move stock, and it is what tells a retry apart from a re-apply: every
// refusal above that line released the claim and may be retried with the same
// id, every failure below it is reported as partially applied instead.
// `atomicMark` is the same barrier as a statement, for the one path whose whole
// stock write is a single db.batch (the auto-routed removal): the mark commits
// with the stock or not at all. Optional so a caller that stubs the wrapper
// with a one-argument run() still drives the kernel.
async function runAdjustActionKernel(c: InventoryContext, body: Record<string, unknown>, markWritten: () => Promise<void>, atomicMark?: StockMutationAtomicMark): Promise<Response> {
  const user = c.get('user')
  // The same two permission checks, kept in the kernel as defence in depth for any caller that reaches it directly.
  const denied = adjustPermissionRefusal(c, body)
  if (denied) return denied
  const productId = Number.parseInt(String(body.productId ?? ''), 10)
  let type = String(body.type || '')
  let quantity = Number(body.quantity)
  // A count variance (INV S6) is an approved count line: the lot writer computes the target (max(0, live + counted - seen)) from what it reads inside its own pinned write, so the line carries no
  // quantity of its own, no expected figure and no tag. It is accepted only as a scoped Set written under an approval claim, which the receipt wrapper checks inside the stock batch.
  let variance: { counted: number; seen: number; moved?: true } | undefined
  if (body.variance !== undefined) {
    const sent = body.variance && typeof body.variance === 'object' && !Array.isArray(body.variance) ? body.variance as Record<string, unknown> : null
    const figure = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
    if (type !== 'set' || (body.setScope !== 'lot' && body.setScope !== 'branch') || !approvalClaimOf(body) || !sent || !figure(sent.counted) || !figure(sent.seen)
      || Object.keys(sent).length !== (sent.moved === true ? 3 : 2) || body.quantity !== undefined || body.expectedLotQuantity != null || body.expectedBranchQuantity != null || (body.conditionTag ?? body.condition_tag) != null) {
      return c.json({ error: 'A count variance is a scoped Set under an approval claim, with the counted and seen figures and no quantity.', code: 'invalid_variance' }, 400)
    }
    variance = { counted: sent.counted, seen: sent.seen, ...(sent.moved === true ? { moved: true as const } : {}) }
    quantity = 0
  }
  let reason = body.reason != null ? String(body.reason).trim() || null : null
  const requestedBranchId = body.branchId != null ? Number(body.branchId) : null
  // D4 (11.28): stock recorded late may carry the REAL received date. It
  // only feeds receiveBatchStock below, whose date->code matching
  // (lib/batchCode.ts) decides create-vs-top-up exactly as the Receive
  // Batch modal's own route does -- "same date = same lot" stays one rule.
  // Absent stays null (the kernel then uses today); a supplied but
  // unreadable date is refused rather than silently becoming today's.
  const rawReceivedDate = body.receivedDate != null && String(body.receivedDate).trim() !== '' ? String(body.receivedDate).trim() : null
  const receivedDate = rawReceivedDate ? normalizeTypedDate(rawReceivedDate) : null
  if (rawReceivedDate && !receivedDate) return c.json({ error: 'Received date must be a readable date (dd/mm/yyyy)' }, 400)
  // Goods that have arrived are never dated ahead (one day for a fast clock). The new-lot and auto-routed adds below plan their own receipt.
  if (receivedDate && Date.parse(receivedDate) - Date.parse(businessToday()) > 86_400_000) return c.json({ error: 'The date cannot be after today. កាលបរិច្ឆេទមិនអាចនៅក្រោយថ្ងៃនេះទេ។', code: 'date_in_future' }, 400)
  // D5a: supplier attribution for the lot this add creates or fills.
  // camelCase keys like the rest of THIS route's body (receivedDate,
  // batchId...); coerced with the same rules as POST /api/batches so the
  // two receive wires stay one semantic. receiveBatchStock itself enforces
  // first-attribution-sticks (create sets, top-up only COALESCE-fills), so
  // nothing here can rewrite an attributed lot. Name is required alongside
  // id by the writer's own gate (it keys the fill on a non-empty name);
  // the pickers always send both. Ignored for 'remove'.
  const supplierId = Number.isSafeInteger(Number(body.supplierId)) && Number(body.supplierId) > 0 ? Number(body.supplierId) : null
  const supplierName = body.supplierName != null ? String(body.supplierName).trim() || null : null
  // Fast stock-in can use this same endpoint when a changed cost should
  // resolve to a sibling variant. Preserve all receipt/session metadata so
  // choosing a variant does not make that line disappear from its session.
  const expiryDate = body.expiryDate != null ? String(body.expiryDate).trim() || null : null
  if (expiryDate && !isStorableDate(expiryDate)) return c.json({ error: 'The expiry date cannot be read. មិនអាចអានកាលបរិច្ឆេទផុតកំណត់បានទេ។', code: 'invalid_expiry_date' }, 400)
  let unitCostUsd: number | null = null
  if (body.unitCostUsd != null) {
    try { unitCostUsd = explicitReceiptMoney4(body.unitCostUsd, 'Unit cost') }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : 'Invalid unit cost' }, 400) }
  }
  const paymentStatus = body.paymentStatus === 'paid' || body.paymentStatus === 'credit' ? body.paymentStatus : null
  const creditDueDate = body.creditDueDate != null ? String(body.creditDueDate).trim() || null : null
  const sessionId = Number.isSafeInteger(Number(body.sessionId)) && Number(body.sessionId) > 0 ? Number(body.sessionId) : null
  // N14-D. `freeGoods` is the operator's explicit declaration that a $0.00
  // receipt really was free; without it a zero cost is refused, because a
  // defaulted zero and a declared zero used to look identical in the ledger.
  // `attribution` is the ONE exemption from the receipt facts, and it is
  // explicit: undo/redo and snapshot restores put stock back to a figure the
  // ledger already held and have no supplier to name. Anything that is not the
  // literal 'correction' -- absent, misspelt, a hand-written request trying its
  // luck -- is a receipt and is gated.
  let freeGoods = body.freeGoods === true
  const attribution = body.attribution === 'correction' ? 'correction' : 'receipt'
  // UI-STOCK 5.2-5.3: a receipt may carry free units riding with the paid
  // quantity, and the selling price the operator typed for the product. A body
  // without them takes the path it always took.
  const freeQuantity = body.freeQuantity == null ? 0 : parseFreeQuantity(body.freeQuantity)
  if (freeQuantity == null) return c.json({ error: 'Free units must be a whole number from 0', code: 'invalid_free_quantity' }, 400)
  const sellingPrice = body.sellingPriceUsd == null && body.sellingPriceKhr == null && body.wholesalePriceUsd == null ? undefined
    : parseReceiptSellingPrice(body.sellingPriceUsd, body.sellingPriceKhr, body.wholesalePriceUsd)
  if (sellingPrice === null) return c.json({ error: 'The selling price is not a valid amount', code: 'invalid_selling_price' }, 400)
  // P3-L6: the condition tag chosen on the remove control ("Keep in group
  // as broken/damaged/...") or on a tagged restock. Absent means the
  // ordinary removal/receipt this route has always done. Both spellings are
  // accepted because this route's body is camelCase while the column and
  // every other surface that names the field spell it snake_case.
  const conditionTagResult = parseStockConditionTag(body.conditionTag ?? body.condition_tag)
  if (!conditionTagResult.ok) return c.json({ error: conditionTagResult.error }, 400)
  const conditionTag: StockConditionTag | null = conditionTagResult.tag
  if (paymentStatus === 'credit' && !creditDueDate) return c.json({ error: 'A Not Yet Paid purchase needs its due date' }, 400)
  // `unlockPricing` is an explicit flag from the frontend, not inferred by
  // diffing -- see InventoryStockModals.tsx's "Lock current pricing"
  // toggle. Locked (the default) skips the identity lookup below entirely
  // and behaves exactly as before: add straight to productId/branchId.
  const unlockPricing = type === 'add' && Boolean(body.unlockPricing) && body.pricing && typeof body.pricing === 'object'

  // `lots`: all the received dates of one product in ONE scoped Set (lib/stockLotAdjustment.ts applyStockLotSetDates). Each line carries its own quantity and shown quantity, so the request carries none.
  // `total` with them says the lines are the app's spread of one typed total.
  if (body.total !== undefined && body.lots === undefined) return c.json({ error: 'A total is Set together with its received dates.', code: 'invalid_stock_set' }, 400)
  if (body.lots !== undefined) {
    if (type !== 'set' || body.setScope !== 'lot' || variance || body.approvalClaim !== undefined || body.quantity !== undefined || body.batchId !== undefined
      || body.expectedLotQuantity !== undefined || conditionTag || typeof body.expectedBranchQuantity !== 'number') {
      return c.json({ error: 'A Set of several received dates names its dates, the branch quantity shown and a reason, and nothing else.', code: 'invalid_stock_set' }, 400)
    }
    quantity = 0
  }
  if (!productId || !Number.isFinite(quantity)) return c.json({ error: 'Missing required fields' }, 400)
  if (!['add', 'remove', 'set'].includes(type)) return c.json({ error: 'Invalid stock action' }, 400)
  if (freeQuantity > 0 && (type !== 'add' || attribution === 'correction')) return c.json(FREE_QUANTITY_NOT_RECEIPT, 400)
  if (sellingPrice && (type !== 'add' || attribution === 'correction')) {
    return c.json({ error: 'A selling price can only ride on a stock receipt', code: 'selling_price_not_receipt' }, 400)
  }
  if (sellingPrice && unlockPricing) {
    return c.json({ error: 'Send the selling price or the unlocked pricing block, not both', code: 'selling_price_conflict' }, 400)
  }
  // An explicit setScope opts into the ONE lot-level Set writer
  // (lib/stockLotAdjustment.ts): selected received date or branch total, with
  // exact undo/redo and the owner's loss rule. A body without setScope keeps
  // the historical branch-total conversion below for old clients.
  if (type === 'set' && body.setScope !== undefined) {
    if (unlockPricing || body.pricing != null || body.unitCostUsd != null || body.supplierId != null || body.supplierName != null) {
      return c.json({ error: 'A quantity-only correction cannot enter or change receipt prices.', code: 'correction_cost_input' }, 400)
    }
    const expected = (key: string): number | undefined | null => {
      const value = body[key]
      if (value === undefined || value === null) return undefined
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
    }
    const expectedLotQuantity = expected('expectedLotQuantity')
    const expectedBranchQuantity = expected('expectedBranchQuantity')
    if (expectedLotQuantity === null || expectedBranchQuantity === null) return c.json({ error: 'Invalid expected stock quantity.' }, 400)
    const branchId = requestedBranchId || await defaultBranchId(c.env)
    if (!branchId) return c.json({ error: 'An active branch is required before stock can be changed' }, 400)
    const requestIdText = typeof body.client_request_id === 'string' ? body.client_request_id.trim() : ''
    // Loaded on first use, like undoAppliers.ts loads it: only a scoped Set
    // needs it, and every other /adjust stays byte-identical.
    const { applyStockLotSet, applyStockLotSetDates, scopedSetBump } = await import('../lib/stockLotAdjustment')
    // ic_lot_counts: a Set that leaves every line of the product's latest Issue matching stock closes it in the same batch (answered as issue_closed).
    const closeIssue = !variance && await (await import('../lib/readSwitches')).readSwitch(c.env, 'ic_lot_counts')
    const dates = body.lots === undefined ? null : Array.isArray(body.lots) ? body.lots as Array<Record<string, unknown> | null> : []
    // The writer asks for the reason and the Note (lib/stockKindRule.ts): only it knows which way the figure goes.
    const chosenReason = body.stock_reason === undefined ? {} : { stock_reason: body.stock_reason }
    const result = dates
      // runAdjustAction is the only caller and always requires a receipt, so the request id and the atomic mark are present.
      ? await applyStockLotSetDates(getDb(c.env), user, requestIdText, {
        productId, branchId, setScope: 'lot', expectedBranchQuantity: expectedBranchQuantity as number, reason: reason || '', conditionTag: null,
        lots: dates.map(line => ({ batchId: Number(line?.batchId), quantity: line?.quantity as number, expectedLotQuantity: line?.expectedLotQuantity as number })),
        ...(body.total === undefined ? {} : { total: body.total as number }),
        ...chosenReason,
      }, getPlanLimits(c.env).stockSetDatesPerWrite, atomicMark as StockMutationAtomicMark, closeIssue)
      : await applyStockLotSet(getDb(c.env), user, /^[A-Za-z0-9_-]{8,120}$/.test(requestIdText) ? requestIdText : null, {
        productId, branchId, batchId: Number(body.batchId), quantity,
        setScope: body.setScope as 'lot' | 'branch', reason: reason || '', conditionTag,
        ...(expectedLotQuantity === undefined ? {} : { expectedLotQuantity }),
        ...(expectedBranchQuantity === undefined ? {} : { expectedBranchQuantity }),
        ...(variance ? { variance } : {}),
        ...chosenReason,
      }, markWritten, () => branchRedirectTarget(c), atomicMark, closeIssue)
    // One awaited bump call for the whole Set (W3 Slice A): one quota upsert on Free, and the next read already keys on the new versions.
    const setBumps: string[] = []
    if (result.status === 200 && result.body.issue_closed === true && !result.body.replayed) setBumps.push('inventory_checks', icTasksNamespace(Number(result.body.branchId) || branchId))
    const setMovedStock = result.status === 200 && Number(result.body.quantity) > 0 && !result.body.replayed
    // A Set that only changed quantities bumps the version a sale bumps (stock_bump_narrow); anything more, or the switch OFF, bumps 'products' as before.
    if (setMovedStock) setBumps.push(await scopedSetBump(c.env, result.body))
    if (setBumps.length) await bumpVersions(c.env, setBumps)
    if (setMovedStock) {
      c.executionCtx.waitUntil(Promise.all([
        audit(c.env, user?.id ?? null, actorSnapshot(user), 'stock_set', 'product', productId, {
          // A variance line names no figure of its own: the figure written is the writer's, from its answer.
          type: 'set', setScope: body.setScope, quantity: variance ? (body.setScope === 'lot' ? (result.body.after as { lotQuantity?: number } | undefined)?.lotQuantity : (result.body.after as { branchQuantity?: number } | undefined)?.branchQuantity) ?? null : dates ? (result.body.after as { branchQuantity?: number } | undefined)?.branchQuantity ?? null : quantity,
          reason: result.recorded?.reason ?? reason, branchId, ...(dates ? { lots: result.body.lines } : { batchId: Number(body.batchId) }), conditionTag,
          ...(result.recorded?.removal_kind ? { removal_kind: result.recorded.removal_kind } : {}), ...(result.body.variance ? { variance: result.body.variance } : {}),
          operationId: result.body.operation_id ?? null, before: result.body.before, after: result.body.after,
        }),
        broadcast(c.env, 'products', { action: 'update', id: productId }),
        broadcast(c.env, 'inventory', { action: 'adjust', id: productId }),
      ]))
    }
    return c.json(result.body as never, result.status as never)
  }
  // A tag names where UNITS went (held as broken/expired/...) or what was
  // received. A 'set' is a target figure whose direction is only decided
  // below, against live stock -- "set to 12, keep as damaged" does not say
  // how many units are damaged. Refused outright rather than guessed.
  if (conditionTag && type === 'set') {
    return c.json({ error: 'Choose Add or Remove to record a condition tag -- a Set has no quantity of its own to tag.' }, 400)
  }
  // N27: an add or a remove is a MOVEMENT, so zero is meaningless and refused.
  // A set is a TARGET -- "this branch now holds exactly N" -- and zero is a
  // number an operator counts: the last one sold, a branch being emptied, a
  // miscount corrected down to nothing. The conversion below already knows how
  // to reach zero (it posts the difference as a remove, or answers no-op when
  // the branch is already there); it was simply unreachable, because this guard
  // sits above it. Non-negative, not "any number" -- a branch cannot hold less
  // than nothing.
  // A fully free receipt pays for nothing: 0 paid units plus its free units.
  if (type === 'set' || (type === 'add' && freeQuantity > 0) ? !(quantity >= 0) : !(quantity > 0)) {
    return c.json({ error: type === 'set' ? 'Quantity cannot be negative' : 'Quantity must be a positive number' }, 400)
  }
  // Every stock change needs a documented cause, checked ahead of any write. A correction answers the one rule (lib/stockKindRule.ts): a removal has a saved reason
  // and a Note, units set aside as damaged a Note (they are lost when they are disposed of), and an Add marked as a correction names an existing received date.
  // A Set is asked below, where the figure it starts from is known. A receipt has a reason, no longer than the shared cap.
  const namesDate = Number.isSafeInteger(Number(body.batchId)) && Number(body.batchId) > 0
  let removalKind: RemovalKind | null = null
  if (type === 'remove' || (type === 'add' && attribution === 'correction')) {
    const rule = await askStockCorrection(getDb(c.env), user, type === 'remove'
      ? { before: quantity, after: 0, stock_reason: body.stock_reason, reason, ...(conditionTag ? { fixedKind: null } : {}) }
      : { before: 0, after: quantity, reason, receivedDate: namesDate ? 'existing' : null })
    if (!rule.ok) return c.json(rule.body, rule.status)
    removalKind = rule.removalKind
    reason = rule.text
  } else if (type === 'add') {
    if (!reason) return c.json({ error: 'A reason is required for stock adjustments' }, 400)
    if (stockReasonTooLong(reason)) return c.json({ error: `Reason is too long (max ${STOCK_REASON_MAX_LENGTH} characters)`, code: 'reason_too_long' }, 400)
  }

  const db = getDb(c.env)
  // Perf-2: product and the default-branch lookup read different tables and
  // neither depends on the other's result, so they go in one round trip
  // instead of two sequential ones (`branchId` only needs `defaultBranchId`
  // when the request omitted it -- an explicit requestedBranchId already
  // skips that query, unchanged from before).
  const [product, addressedBranchId] = await Promise.all([
    unlockPricing
      ? db.prepare(`SELECT ${STOCK_ROW_COLUMNS} FROM products WHERE id = @id`).get<StockRowFields>({ id: productId })
      : db.prepare('SELECT id, name, selling_price_usd, selling_price_khr, wholesale_price_usd, cost_price_usd, cost_price_khr FROM products WHERE id = @id').get<{ id: number; name: string } & ReceiptSellingPriceRow & { cost_price_usd: number | null; cost_price_khr: number | null }>({ id: productId }),
    requestedBranchId ? Promise.resolve(requestedBranchId) : defaultBranchId(c.env),
  ])
  if (!product) return c.json({ error: 'Product not found' }, 404)
  if (!addressedBranchId) return c.json({ error: 'An active branch is required before stock can be changed' }, 400)
  // One branches read gives both the landing (a disabled branch -> the confirmed active one) and its name.
  const directory = await readBranchDirectory(db)
  const landing = directoryBranchEffect(directory, addressedBranchId, () => branchRedirectTarget(c))
  const branch = directory.find(row => Number(row.id) === landing.effectBranchId) ?? null
  const branchId = landing.effectBranchId
  if (landing.redirected && body.batchId != null) body = { ...body, batchId: await landingLotId(db, landing, body.batchId) }

  // 'set' ("Set stock to X") is a UI convenience only -- it has never had
  // its own real movement semantics (no batch concept, see the old
  // comment that used to sit on `movementType = 'set'` below) and used to
  // skip the batch ledger entirely, so a set-to-X never left a batch
  // trail the way an add/remove did. Converted here, immediately, into a
  // plain add or remove of the difference so it goes through *exactly*
  // the same mandatory-reason + batch-ledger path as everything else --
  // one stock-changing code path, not two. unlockPricing is only ever
  // true for a request whose *original* type was 'add', so productId is
  // still the correct row to read current stock from at this point.
  const originalType = type
  let setToNote: string | null = null
  // F1 (lead ruling, 19 Nov): a plain Set is a final count exactly like the lot Set: with ic_lot_counts it closes the difference it fixes, and the count tasks that completes, in its own batch.
  const plainCount = type === 'set' && await (await import('../lib/readSwitches')).readSwitch(c.env, 'ic_lot_counts')
  const plainCountOf = async (moved: boolean) => (await import('../lib/stockSetClosesIssue')).plainSetCloseStatements({ productId, branchId, organization: user?.organization_id ?? null,
    actorId: Number(user?.id), actorName: actorSnapshot(user) ?? '', requestId: String(body.client_request_id ?? '').trim() }, new Date().toISOString(), crypto.randomUUID(), moved)
  let setCount: Awaited<ReturnType<typeof plainCountOf>> | null = null
  let setCountResults: unknown[] | undefined
  // A plain Set writes the DIFFERENCE from the figure read here, so every write path below guards that figure inside its own batch (setGuard): a sale in between aborts the whole batch
  // (runAdjustAction reads again once). Never "set to 30" leaving 28.
  let setFrom: number | undefined
  let setTo = 0
  const setGuard = (expected: number): StockWriteStatement => ({
    sql: `SELECT json_extract('1',CASE WHEN abs(COALESCE((SELECT quantity FROM branch_stock WHERE product_id=@setProduct AND branch_id=@setBranch),0)-@setExpected)<=0.000000001
      THEN '$' ELSE '${SET_STOCK_MOVED}' END)`,
    params: { setProduct: productId, setBranch: branchId, setExpected: expected },
  })
  if (type === 'set') {
    const current = await branchStockQty(c.env, productId, branchId)
    const diff = quantity - current
    if (diff === 0) {
      const unchanged = { success: true, branchId, movementType: 'set', quantity: 0, productId, productName: product.name, createdSibling: false, batchNumber: null, batchId: null, autoBatchDrainIds: null }
      if (!plainCount) return c.json(unchanged)
      // A Set to the figure stock already has can still be what makes the latest Differs match (as the lot Set's): its close runs in the one batch that completes this request's receipt.
      const zero = await plainCountOf(false)
      const results = await executeStockMutationBatch(db, zero.statements, atomicMark, { status: 200, body: unchanged }, zero.trailing)
      const answer = zero.answer(results as never)
      if (answer.issue_closed === true) await bumpVersions(c.env, ['inventory_checks', icTasksNamespace(branchId)])
      return c.json({ ...unchanged, ...answer })
    }
    // Raised with a new date it is a receipt (the gate below asks supplier and cost); a correction only goes to a date that exists.
    const rule = await askStockCorrection(db, user, { before: current, after: quantity, stock_reason: body.stock_reason, reason,
      receivedDate: namesDate ? 'existing' : receivedDate && attribution === 'receipt' ? 'new' : null })
    if (!rule.ok) return c.json(rule.body, rule.status)
    removalKind = rule.removalKind
    reason = rule.text
    if (plainCount) setCount = await plainCountOf(true)
    setToNote = `Set to ${quantity}`
    setFrom = current
    setTo = quantity
    type = diff > 0 ? 'add' : 'remove'
    quantity = Math.abs(diff)
  }

  // The receipt gate (lib/stockReceiptGate.ts), run on the CONVERTED type so a
  // "set to 40" that raises stock is gated exactly like the add it becomes,
  // and a "set to 2" that lowers it is not gated at all. Ahead of every write,
  // like the mandatory-reason check above, so no path can record goods with an
  // invented supplier or an invented cost.
  const isReceipt = type === 'add'
  const receivingBranchId = body.branchId != null && !landing.redirected ? Number(body.branchId) : branchId
  if (isReceipt && (!Number.isSafeInteger(receivingBranchId) || receivingBranchId <= 0
    || !branch || Number(branch.id) !== receivingBranchId || Number(branch.is_active) !== 1)) throw new ReceivingBranchError()
  // A top-up of an EXISTING lot inherits that lot's supplier -- first
  // attribution sticks server-side, so the pickers send no supplier for an
  // attributed lot and show the locked name instead. Read it rather than
  // refusing a receipt that is already attributed.
  const explicitBatchId = Number.isSafeInteger(Number(body.batchId)) && Number(body.batchId) > 0 ? Number(body.batchId) : null
  const isSelectedLotCorrection = isReceipt && attribution === 'correction' && explicitBatchId != null
  if (isSelectedLotCorrection && (unlockPricing || Object.prototype.hasOwnProperty.call(body, 'unitCostUsd') || body.pricing != null)) {
    return c.json({ error: 'A quantity-only correction cannot enter or change receipt prices.', code: 'correction_cost_input' }, 400)
  }
  const correctionLot = isSelectedLotCorrection
    ? await db.prepare('SELECT id,variant_product_id,unit_cost_usd,batch_number,lot_code,is_active FROM product_batches WHERE id=@id AND variant_product_id=@productId')
      .get<{ id: number; variant_product_id: number; unit_cost_usd: number | null; batch_number: number | null; lot_code: string | null; is_active: number | null }>({ id: explicitBatchId, productId })
    : undefined
  if (isSelectedLotCorrection && !correctionLot) return c.json({ error: 'Selected received date does not belong to this product.', code: 'batch_mismatch' }, 409)
  // An Add does not bring a removed date back; a Set (converted above) may.
  if (originalType === 'add' && correctionLot && correctionLot.is_active !== 1) return c.json({ error: 'This received date was removed. Choose the received date again. ថ្ងៃចូលនេះត្រូវបានដកចេញ។ ជ្រើសរើសថ្ងៃចូលម្ដងទៀត។', code: 'stock_date_required' }, 409)
  const lotSupplierName = isReceipt && explicitBatchId
    ? (await db.prepare('SELECT supplier_name FROM product_batches WHERE id = @id').get<{ supplier_name: string | null }>({ id: explicitBatchId }))?.supplier_name ?? null
    : null
  const gate = stockReceiptGateCode({ isStockIn: isReceipt, supplierName, lotSupplierName, unitCostUsd, freeGoods, attribution, quantity, freeQuantity })
  if (gate) return c.json({ error: stockReceiptGateMessage(gate), code: gate }, 400)
  // Stock in = paid + free units at the effective cost, so the free units
  // lower the average (owner Q2); the supplier is owed for the paid units only.
  const paidQuantity = quantity
  const paidUnitCostUsd = unitCostUsd
  const receiptTotalUsd = isReceipt && freeQuantity > 0
    ? (paidQuantity === 0 ? 0 : multiplyMoney4(paidUnitCostUsd ?? 0, paidQuantity))
    : null
  if (isReceipt && freeQuantity > 0) {
    if (paidQuantity === 0) freeGoods = true
    unitCostUsd = paidQuantity === 0 ? 0 : effectiveUnitCost(paidQuantity, freeQuantity, paidUnitCostUsd ?? 0)
    quantity = paidQuantity + freeQuantity
  }
  const reasonNotes = isReceipt && attribution === 'receipt' && freeGoods ? [FREE_GOODS_REASON_NOTE] : []
  let sellingPricePlan: ReturnType<typeof planReceiptSellingPrice> = null
  if (sellingPrice) {
    sellingPricePlan = planReceiptSellingPrice(product, sellingPrice)
    // An unchanged price writes nothing and needs no price permission.
    // Owner, 5 Oct 2026: the default selling price is also behind the products price action (off for Employee).
    if (sellingPricePlan && (getActionTier(user, 'products', 'edit') !== 'full' || getActionTier(user, 'products', 'price') === 'none')) {
      return c.json({ error: 'Price edit permission is required to change the selling price', code: 'price_edit_required' }, 403)
    }
  }
  const movementFreeColumn = freeQuantity > 0 && await hasColumn(db, 'inventory_movements', 'free_quantity')

  // Resolve which product row actually receives the quantity. Ordinary
  // adds (pricing locked, or type isn't 'add' at all) always target the
  // row the request named -- this is the fast, unchanged path. Only an
  // unlocked add runs the identity-match lookup, since that's the only
  // case where "same name, different details" can mean a different row.
  let targetProductId = productId
  let targetProductName = product.name
  let createdSibling = false
  let preflightAddMovementCost: ReturnType<typeof resolveMovementCostSnapshot> | null = null
  let unlockedReceiptCostPreimage: ReceiptCostPreimage | undefined
  let unlockedReceiptLotTarget: Awaited<ReturnType<typeof prepareReceiptLotTarget>> | undefined
  let mergedPricingStatement: { sql: string; params: Record<string, unknown> } | null = null
  if (unlockPricing) {
    const pricing = body.pricing as Record<string, unknown>
    const source = product as StockRowFields
    let explicitCostUsd: number | null = null
    let explicitCostKhr: number | null = null
    try {
      explicitCostUsd = pricing.cost_usd != null ? explicitReceiptMoney4(pricing.cost_usd, 'USD cost') : null
      explicitCostKhr = pricing.cost_khr != null ? explicitReceiptMoney4(pricing.cost_khr, 'KHR cost') : null
    } catch (error) {
      const stockGuard = productStockGuardError(error)
      if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
      return c.json({ error: error instanceof Error ? error.message : 'Invalid pricing cost' }, 400)
    }
    // The discounted tier arrives as wholesale_price_usd/khr only. The retired
    // special_price_* spelling is NOT accepted as an alias, deliberately: a
    // stale PWA till tab renders that field from its own cached product row,
    // and migration 0111 zeroed the column, so an old tab can only ever send
    // 0 there. Aliasing it would let that 0 overwrite the sibling row's
    // inherited wholesale price on an INSERT. Ignoring the dead key instead
    // makes an old tab fall through to `source.wholesale_price_*` below --
    // its edit to the tier is dropped, which is the safe half of the trade,
    // and its stock adjustment still lands. Do not "fix" this by adding the
    // alias without re-reading migration 0111's header first.
    const overrides = {
      sellingUsd: pricing.selling_price_usd != null ? Number(pricing.selling_price_usd) || 0 : Number(source.selling_price_usd) || 0,
      sellingKhr: pricing.selling_price_khr != null ? Number(pricing.selling_price_khr) || 0 : Number(source.selling_price_khr) || 0,
      wholesaleUsd: pricing.wholesale_price_usd != null ? Number(pricing.wholesale_price_usd) || 0 : Number(source.wholesale_price_usd) || 0,
      wholesaleKhr: pricing.wholesale_price_khr != null ? Number(pricing.wholesale_price_khr) || 0 : Number(source.wholesale_price_khr) || 0,
      discountEnabled: pricing.discount_enabled != null ? Boolean(pricing.discount_enabled) : Boolean(source.discount_enabled),
      discountType: pricing.discount_type != null ? String(pricing.discount_type) : String(source.discount_type || 'percent'),
      discountPercent: pricing.discount_percent != null ? Number(pricing.discount_percent) || 0 : Number(source.discount_percent) || 0,
      discountAmountUsd: pricing.discount_amount_usd != null ? Number(pricing.discount_amount_usd) || 0 : Number(source.discount_amount_usd) || 0,
      discountAmountKhr: pricing.discount_amount_khr != null ? Number(pricing.discount_amount_khr) || 0 : Number(source.discount_amount_khr) || 0,
      // The sibling row copies the source row's cost; a legacy value over 4 places is stored rounded (cost-4dp), never propagated.
      costUsd: explicitCostUsd ?? roundStoredCost(source.cost_price_usd),
      costKhr: explicitCostKhr ?? roundStoredCost(source.cost_price_khr),
      // Khmer-layout scanner digits become ASCII: this barcode is compared with the source row's and, when it is new, stored.
      barcode: pricing.barcode != null ? (foldNativeDigits(pricing.barcode).trim() || null) : source.barcode,
    }
    // The unlocked block is the same price edit as the single sellingPrice field above: a changed selling or wholesale
    // price, or a changed product discount (a price too -- lib/productDiscountGate.ts), needs Edit product and the price
    // action. The form prefills the stored values, so an unchanged block needs neither. Stock, cost and barcode edits
    // in the block are not price and keep the inventory gate alone.
    if (getActionTier(user, 'products', 'edit') !== 'full' || getActionTier(user, 'products', 'price') === 'none') {
      const moneyDiffers = (next: number, stored: number | null) => roundMoney4(next) !== roundMoney4(Number(stored) || 0)
      const priceChanged = moneyDiffers(overrides.sellingUsd, source.selling_price_usd) || moneyDiffers(overrides.sellingKhr, source.selling_price_khr)
        || moneyDiffers(overrides.wholesaleUsd, source.wholesale_price_usd) || moneyDiffers(overrides.wholesaleKhr, source.wholesale_price_khr)
        // The same comparison as lib/productDiscountGate.ts productDiscountChanged (enabled, kind, percent, USD and KHR amount),
        // inlined because this route is loaded by many harnesses that resolve only the libs they name.
        || overrides.discountEnabled !== Boolean(source.discount_enabled)
        || (String(overrides.discountType).trim().toLowerCase() === 'fixed') !== (String(source.discount_type ?? '').trim().toLowerCase() === 'fixed')
        || moneyDiffers(overrides.discountPercent, source.discount_percent)
        || moneyDiffers(overrides.discountAmountUsd, source.discount_amount_usd) || moneyDiffers(overrides.discountAmountKhr, source.discount_amount_khr)
      if (priceChanged) return c.json({ error: 'Price edit permission is required to change the selling price', code: 'price_edit_required' }, 403)
    }
    let resolved: Awaited<ReturnType<typeof resolveAddStockTarget>>
    try {
      resolved = await resolveAddStockTarget(c.env, source, overrides, async (target) => {
        // The receipt's cost is the one the operator entered for it. The row it lands on may carry a
        // different catalog cost; that is never read back as this receipt's cost.
        preflightAddMovementCost = resolveMovementCostSnapshot({
          quantity,
          components: [{
            quantity,
            unitCostUsd: unitCostUsd ?? null,
            unitCostKhr: unitCostUsd === 0 && freeGoods ? 0 : null,
          }],
        })
        if (target.id > 0) {
          unlockedReceiptLotTarget = await prepareReceiptLotTarget(db, { productId: target.id, receivedDate,
            unitCostUsd: unitCostUsd ?? null, preserveHistoricalUnitCost: unitCostUsd == null })
          const batchExists = unlockedReceiptLotTarget.existingBatchId != null
          const receivedCostUsd = unlockedReceiptLotTarget.existingReceivedCostUsd
          unlockedReceiptCostPreimage = { batchExists, receivedCostUsd }
          if (batchExists && preflightAddMovementCost.totalCostUsd != null) addMoney4(receivedCostUsd ?? 0, preflightAddMovementCost.totalCostUsd)
        }
      })
    } catch (error) {
      const stockGuard = productStockGuardError(error)
      if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
      if (error instanceof RangeError) return c.json({ error: 'Movement cost is out of range' }, 400)
      throw error
    }
    targetProductId = resolved.product.id
    targetProductName = resolved.product.name ?? source.name
    createdSibling = resolved.created
    if (!createdSibling) {
      // Selling/wholesale price is mergeable data: an explicit unlocked receipt
      // may raise it, but never lower it. Cost remains untouched here.
      mergedPricingStatement = { sql: `UPDATE products SET
          selling_price_usd = MAX(COALESCE(selling_price_usd, 0), @sellingUsd),
          selling_price_khr = MAX(COALESCE(selling_price_khr, 0), @sellingKhr),
          wholesale_price_usd = MAX(COALESCE(wholesale_price_usd, 0), @wholesaleUsd),
          wholesale_price_khr = MAX(COALESCE(wholesale_price_khr, 0), @wholesaleKhr),
          updated_at = CURRENT_TIMESTAMP
        WHERE id = @id`, params: { id: targetProductId, ...overrides } }
    }
    if (createdSibling) {
      c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'create', id: targetProductId }))
    }
  }

  // A receipt costs what the operator entered for it, or the selected lot's own cost on a correction. With
  // neither it is unknown (NULL): the product's catalog cost is a different fact and never stands in for it.
  const receiptUnitCostUsd = correctionLot ? correctionLot.unit_cost_usd : unitCostUsd ?? null

  // Mandatory batch selection (InventoryStockModals.tsx, add/remove on flat
  // rows) rides on this same endpoint rather than a separate one, so undo/
  // redo, action-history replay, and every other existing caller of POST
  // /adjust keep working unchanged. `batchId` is opt-in at the wire level:
  // absent -> the original applyStockDelta path, untouched (though see
  // below -- add/remove now auto-routes through the ledger regardless).
  // Present for 'add'/'remove' -> routed
  // through receiveBatchStock/planRemoveStockAcrossBatches instead, which already
  // do the same aggregate write (branch_stock/products.stock_quantity)
  // atomically alongside the batch ledger -- calling applyStockDelta *as
  // well* would double-count, so the two paths are mutually exclusive, not
  // layered.
  //
  // Price-unlock case: a batch belongs to one specific product row, and an
  // unlocked add can resolve to a *different* row than the one the person
  // had open when they picked a batch (resolveAddStockTarget above) -- that
  // choice would be invalid on whatever row it actually lands on. Enforced
  // here, not just by disabling the picker client-side, so it can't be
  // bypassed by calling this endpoint directly: any client-supplied
  // batchId is ignored whenever unlockPricing is true, and receiveBatchStock
  // is always called without one, which makes it create a fresh batch on
  // targetProductId every time.
  const rawBatchId = body.batchId
  const namesLot = !unlockPricing && rawBatchId != null && rawBatchId !== '' && rawBatchId !== 'new'
  // A lot id is a positive whole number. parseInt used to read "12x" as lot 12
  // and move stock on it (AL-STOCK A9).
  if (namesLot && !/^[1-9][0-9]*$/.test(String(rawBatchId).trim())) {
    return c.json({ error: 'Selected received date is not valid.', code: 'invalid_batch_id' }, 400)
  }
  const batchIdRequested = namesLot ? Number(String(rawBatchId).trim()) : null
  let useBatchLedger = (type === 'add' || type === 'remove') && (unlockPricing || rawBatchId != null && rawBatchId !== '')

  // Auto-routing for callers that omit `batchId` entirely -- undo/redo
  // replay (Products.tsx's restoreProductBranchStock), bulk add-stock
  // (addStockToProducts), and "clear stock to zero"
  // (clearProductStockByIds) have no interactive picker to source a
  // batchId from, so without this they'd silently fall through to the
  // plain applyStockDelta path below -- moving the aggregate figure while
  // every batch row (and the FIFO list the POS/ProductDetailSheet pickers
  // read) stays frozen at its old quantity.
  let autoBatchDrainIds: number[] | null = null
  // Previously gated on productHasBatchHistory: a product with no batch
  // rows yet stayed on the plain applyStockDelta path forever, so its
  // stock could move add after add, remove after remove, with no batch
  // trail ever created for it. Unconditional now -- every add/remove
  // (short of an explicit batchId, or unlockPricing which always makes
  // its own fresh batch) auto-routes through the ledger, so there's no
  // product for which "in and out" can happen without a batch record.
  if (!useBatchLedger && !unlockPricing && (type === 'add' || type === 'remove') && quantity > 0) {
    useBatchLedger = true
  }

  // type is always 'add' or 'remove' by this point -- 'set' was already
  // converted (or short-circuited as a no-op) above.
  let delta = 0
  const movementType = isSelectedLotCorrection ? 'adjustment' : type
  let batchNumber: number | null = null
  let resolvedBatchId: number | null = batchIdRequested
  let lotCode: string | null = null
  let removedBatchQuantities: Array<{ batchId: number; quantity: number }> = []
  // Units of the removal that no lot held (stock that predates lots); with removedBatchQuantities, the whole quantity.
  let removedRemainder = 0
  let removalCostByBatch = new Map<number, number | null>()
  let addMovementCost: ReturnType<typeof resolveMovementCostSnapshot> | null = preflightAddMovementCost
  let removeMovementCost: ReturnType<typeof resolveMovementCostSnapshot> | null = null
  let movementWrittenAtomically = false
  let taggedReceiptCommitted = false
  let capturedRemovalAllocations: Array<{ batchId: number; quantity: number }> | undefined
  if (type === 'add') {
    delta = quantity
  } else {
    const current = await branchStockQty(c.env, targetProductId, branchId)
    if (setFrom !== undefined && current !== setFrom) throw new Error(SET_STOCK_MOVED)
    if (quantity > current) return c.json({ error: `Cannot remove ${quantity} - only ${current} available in ${branch?.name || 'this branch'}` }, 400)
    delta = -quantity
  }

  // Capture the cost facts before any batch/aggregate mutation. Besides being
  // the correct historical boundary, this prevents a concurrent lot metadata
  // edit (or a test hook between the decrement and movement INSERT) from
  // changing the cost recorded for stock that was already removed.
  try {
  if (useBatchLedger && type === 'remove') {
    // A named lot that is no longer active holds nothing that can be removed: the removal batch's lot guard
    // (productBatches.planRemoveStockAcrossBatches) requires pb.is_active = 1, so the same fact is read here and
    // answered "only 0 available" -- never passed on to be refused in the batch as a "refresh and try again" 409
    // that a refresh cannot fix.
    const costRows = batchIdRequested != null
      ? await db.prepare(`
          SELECT pb.id, pb.unit_cost_usd, CASE WHEN pb.is_active = 1 THEN COALESCE(bbs.quantity, 0) ELSE 0 END AS available
          FROM product_batches pb
          LEFT JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id AND bbs.branch_id=@branchId
          WHERE pb.id = @batchId AND pb.variant_product_id = @productId
        `).all<{ id: number; unit_cost_usd: number | null; available: number }>({ batchId: batchIdRequested, branchId, productId: targetProductId })
      : await db.prepare(`
          SELECT pb.id, pb.unit_cost_usd, bbs.quantity AS available
          FROM product_batches pb
          JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id AND bbs.branch_id = @branchId
          WHERE pb.variant_product_id = @productId AND pb.is_active = 1 AND bbs.quantity > 0
          ORDER BY (pb.expiry_date IS NULL), pb.expiry_date ASC, pb.received_at ASC, pb.id ASC
        `).all<{ id: number; unit_cost_usd: number | null; available: number }>({ branchId, productId: targetProductId })
    // A selected lot is checked here, before anything is written: it must be
    // this product's, and hold the quantity at this branch. The removal batch
    // re-proves the same facts in its guards against a concurrent writer.
    if (batchIdRequested != null) {
      const selected = costRows[0]
      if (!selected) return c.json({ error: 'Selected received date does not belong to this product' }, 400)
      const available = Number(selected.available) || 0
      if (quantity > available) return c.json({ error: new InsufficientBatchStockError(available).message }, 400)
    }
    removalCostByBatch = new Map(costRows.map((row) => [Number(row.id), row.unit_cost_usd ?? null]))
    let unallocated = quantity
    capturedRemovalAllocations = []
    for (const row of costRows) {
      if (unallocated <= 0) break
      const take = batchIdRequested != null ? unallocated : Math.min(unallocated, Number(row.available) || 0)
      if (!(take > 0)) continue
      capturedRemovalAllocations.push({ batchId: Number(row.id), quantity: take })
      unallocated -= take
    }
    removeMovementCost = resolveMovementCostSnapshot({
      quantity,
      components: capturedRemovalAllocations.map((allocation) => ({
        quantity: allocation.quantity,
        unitCostUsd: removalCostByBatch.get(allocation.batchId) ?? null,
      })),
    })
  } else if (type === 'add' && !addMovementCost) {
    addMovementCost = resolveMovementCostSnapshot({
      quantity,
      components: [{ quantity, unitCostUsd: receiptUnitCostUsd, unitCostKhr: unitCostUsd === 0 && freeGoods ? 0 : null }],
    })
  }
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof RangeError) return c.json({ error: 'Movement cost is out of range' }, 400)
    throw error
  }
  if (receiptTotalUsd != null && addMovementCost) addMovementCost = { ...addMovementCost, totalCostUsd: receiptTotalUsd }

  // Everything above this line is reads, validation and (for an unlocked add)
  // at most a sibling product row that a retry resolves to again by identity.
  // Everything below it can move stock.
  //
  // SCAN1 STK-C / OV-6, AL-STOCK A: a removal -- the selected lot or the
  // auto-routed drain when no lot is named -- is ONE db.batch: the captured lot
  // drain, the strict aggregate decrement for the full quantity, and its
  // movement or held row. Its write mark rides INSIDE that batch (atomicMark)
  // instead of being set ahead of it. A guard that refuses the write rolls the
  // mark back with it and the claim is released.
  const atomicRemoval = !correctionLot && type === 'remove' && (Boolean(conditionTag) || useBatchLedger)
  const atomicTaggedReceipt = !correctionLot && useBatchLedger && type === 'add' && Boolean(conditionTag)
  if (conditionTag && delta !== 0 && !atomicTaggedReceipt) {
    try { await assertProductsActive(db, [targetProductId]) }
    catch (error) {
      const stockGuard = productStockGuardError(error)
      if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
      throw error
    }
  }
  const atomicIntake = type === 'add' && (Boolean(correctionLot) || useBatchLedger)
  if (!atomicRemoval && !atomicTaggedReceipt && !atomicIntake) await markWritten()

  // The two ledger records a removal can leave -- the plain movement row, or
  // the held-lot row + damage_out movement of a tagged removal -- built in one
  // place for both the atomic removal batch below and the older sequential
  // paths after it. Closures, so they read resolvedBatchId and
  // removedBatchQuantities as the write path has left them.
  const holdRemovedStatements = (tag: StockConditionTag): StockWriteStatement[] => {
    const holdCost = removeMovementCost || resolveMovementCostSnapshot({
      quantity: Math.abs(delta),
      components: removedBatchQuantities.map((entry) => ({
        quantity: entry.quantity,
        unitCostUsd: removalCostByBatch.get(entry.batchId) ?? null,
      })),
    })
    // A removal no single lot covered is held as one row per source lot (each with its own lot and cost) plus one
    // for units no lot held, so a later Restore puts every unit back where it came from. A lot with no unit cost is
    // held with none (and so are the units no lot held): Dispose then books an unknown loss, never the catalog cost
    // of that later day.
    const lotSplit = useBatchLedger && resolvedBatchId == null && removedBatchQuantities.length
      ? [
        ...removedBatchQuantities.map((entry) => ({ batchId: entry.batchId as number | null, quantity: entry.quantity, unitCostUsd: removalCostByBatch.get(entry.batchId) ?? null })),
        ...(removedRemainder > 0.000000001 ? [{ batchId: null, quantity: removedRemainder, unitCostUsd: null }] : []),
      ]
      : undefined
    return planHoldAsTagged({
      productId: targetProductId,
      productName: targetProductName,
      branchId,
      branchName: branch?.name || null,
      batchId: useBatchLedger ? resolvedBatchId : null,
      quantity: Math.abs(delta),
      lotSplit,
      tag,
      source: 'remove',
      reason,
      cost: holdCost,
      referenceId: sessionId,
      actor: { userId: user?.id ?? null, userName: actorSnapshot(user) },
    })
  }
  // The success answer, built in one place: the final return below and a
  // removal's receipt completion (written inside its stock batch, so a retry
  // after a lost acknowledgement replays exactly this) must never differ.
  // `targetProductId`/`createdSibling` only differ from the request when an
  // unlocked add resolved to a different row than the one the request named --
  // see resolveAddStockTarget above. The frontend uses these to tell the
  // person which row actually received the stock.
  const adjustResponseBody = (): Record<string, unknown> => ({
    success: true,
    branchId,
    movementType,
    quantity: Math.abs(delta),
    productId: targetProductId,
    productName: targetProductName,
    createdSibling,
    batchNumber,
    batchId: resolvedBatchId,
    lotCode,
    autoBatchDrainIds,
    freeQuantity,
    sellingPriceUsd: sellingPricePlan?.after.selling_price_usd ?? null,
    wholesalePriceUsd: sellingPricePlan?.after.wholesale_price_usd ?? null,
  })
  const movementRowStatement = (): { sql: string; params: Record<string, unknown> } => {
    let costComponents: MovementCostComponent[] = []
    if (type === 'add') {
      // An entered receipt cost, including an explicit free-goods zero, is
      // the strongest action-time fact. KHR has no request/lot field; zero
      // is defensible for explicitly free goods, otherwise it stays unknown
      // rather than borrowing the catalog KHR or inventing an exchange conversion.
      costComponents = [{
        quantity: Math.abs(delta),
        unitCostUsd: receiptUnitCostUsd,
        unitCostKhr: unitCostUsd === 0 && freeGoods ? 0 : null,
      }]
    } else if (removedBatchQuantities.length) {
      costComponents = removedBatchQuantities.map((entry) => ({
        quantity: entry.quantity,
        unitCostUsd: removalCostByBatch.get(entry.batchId) ?? null,
      }))
    }
    const movementCost = addMovementCost || removeMovementCost || resolveMovementCostSnapshot({
        quantity: Math.abs(delta),
        components: costComponents,
      })
    return {
      sql: `
      INSERT INTO inventory_movements (product_id, product_name, branch_id, branch_name, movement_type, quantity,
        unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, reference_id, user_id, user_name, created_at, batch_id${movementFreeColumn ? ', free_quantity' : ''}${removalKind ? ', removal_kind' : ''})
      VALUES (@productId, @productName, @branchId, @branchName, @movementType, @quantity,
        @unitCostUsd, @unitCostKhr, @totalCostUsd, @totalCostKhr,
        @reason, @referenceId, @userId, @userName, CURRENT_TIMESTAMP, @batchId${movementFreeColumn ? ', @freeQuantity' : ''}${removalKind ? ', @removalKind' : ''})
    `,
      params: {
        productId: targetProductId,
        productName: targetProductName,
        branchId,
        branchName: branch?.name || null,
        movementType,
        quantity: Math.abs(delta),
        ...movementCost,
        reason: appendReceiptNotes(createdSibling
          ? `${reason ? `${reason} - ` : ''}Auto-created row (barcode/cost differs from ${product.name})`
          : setToNote ? `${reason} (${setToNote})` : reason, reasonNotes),
        referenceId: sessionId,
        userId: user?.id ?? null,
        userName: actorSnapshot(user),
        // 0084: the lot this adjust touched -- the received/topped lot on
        // add, the explicit pick or fully-covering single auto-drained lot
        // on remove; NULL when no single lot owns the whole movement.
        batchId: useBatchLedger ? resolvedBatchId : null,
        ...(movementFreeColumn ? { freeQuantity } : {}),
        ...(removalKind ? { removalKind } : {}),
      },
    }
  }

  if (correctionLot && addMovementCost) {
    // A physical count correction is not a new purchase. Preserve lot price,
    // supplier/payment, cumulative received money and the catalog override.
    // Both stock ledgers and the non-purchase movement share the lot guard.
    setCountResults = await executeStockMutationBatch(db, addressedStatements(landing, [
      ...(setFrom === undefined ? [] : [setGuard(setFrom)]),
      productStockGuardStatement([targetProductId], 'active'),
      receivingBranchAssertion(branchId),
      { sql: `INSERT INTO stock_session_guards(guard_value) SELECT CASE WHEN EXISTS(
          SELECT 1 FROM product_batches WHERE id=@batchId AND variant_product_id=@productId
            AND unit_cost_usd IS @unitCostUsd${originalType === 'add' ? ' AND is_active=1' : ''}) THEN 1 ELSE 0 END`,
        params: { batchId: correctionLot.id, productId: targetProductId, unitCostUsd: correctionLot.unit_cost_usd } },
      ...restoreBatchStockStatements(correctionLot.id, branchId, quantity),
      { sql: `INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(@productId,@branchId,@quantity)
          ON CONFLICT(product_id,branch_id) DO UPDATE SET quantity=quantity+excluded.quantity`,
        params: { productId: targetProductId, branchId, quantity } },
      { sql: 'UPDATE products SET stock_quantity=COALESCE(stock_quantity,0)+@quantity,updated_at=CURRENT_TIMESTAMP WHERE id=@productId',
        params: { productId: targetProductId, quantity } },
      { sql: `INSERT INTO inventory_movements(product_id,product_name,branch_id,branch_name,movement_type,quantity,
          unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr,reason,reference_id,user_id,user_name,batch_id)
          VALUES(@productId,@productName,@branchId,@branchName,'adjustment',@quantity,
          @unitCostUsd,@unitCostKhr,@totalCostUsd,@totalCostKhr,@reason,@referenceId,@userId,@userName,@batchId)`,
        params: { productId: targetProductId, productName: targetProductName, branchId, branchName: branch?.name || null,
          quantity, ...addMovementCost, reason: setToNote ? `${reason} (${setToNote})` : reason,
          referenceId: sessionId, userId: user?.id ?? null, userName: actorSnapshot(user), batchId: correctionLot.id } },
      ...(conditionTag ? [
        ...planRemoveStockAcrossBatches({ productId: targetProductId, branchId, quantity,
          allocations: [{ batchId: correctionLot.id, quantity }] }).statements,
        ...planHoldAsTagged({ productId: targetProductId, productName: targetProductName, branchId,
          branchName: branch?.name || null, batchId: correctionLot.id, quantity, tag: conditionTag,
          source: 'restock', reason, cost: addMovementCost, referenceId: sessionId,
          actor: { userId: user?.id ?? null, userName: actorSnapshot(user) } }),
      ] : []),
      { sql: 'DELETE FROM stock_session_guards', params: {} },
      ...(setCount ? setCount.statements : []),
    ]), atomicMark)
    resolvedBatchId = correctionLot.id
    batchNumber = correctionLot.batch_number
    lotCode = correctionLot.lot_code
    movementWrittenAtomically = true
    taggedReceiptCommitted = Boolean(conditionTag)
  } else if (useBatchLedger && type === 'add') {
    try {
      if (conditionTag) {
        const target = unlockedReceiptLotTarget ?? await prepareReceiptLotTarget(db, {
          productId: targetProductId, receivedDate, unitCostUsd: receiptUnitCostUsd,
          batchId: unlockPricing ? null : batchIdRequested, preserveHistoricalUnitCost: unitCostUsd == null,
        })
        const receiptBatchId = target.existingBatchId ?? target.maximumBatchId + 1
        const plan = planReceiveBatchStock({
          productId: targetProductId, branchId, quantity, receivedDate, expiryDate,
          batchId: unlockPricing ? null : batchIdRequested,
          supplierId, supplierName, unitCostUsd: receiptUnitCostUsd, receiptTotalUsd,
          preserveHistoricalUnitCost: unitCostUsd == null, paymentStatus, creditDueDate,
          receiptLotTarget: target,
          ...(target.existingBatchId == null ? { reservedBatchId: receiptBatchId } : {}),
          receiptCostPreimage: receiptUnitCostUsd == null ? undefined : {
            batchExists: target.existingBatchId != null, receivedCostUsd: target.existingReceivedCostUsd,
          },
        })
        const receiptCost = addMovementCost || resolveMovementCostSnapshot({
          quantity, components: [{ quantity, unitCostUsd: receiptUnitCostUsd }],
        })
        const removal = planRemoveStockAcrossBatches({ productId: targetProductId, branchId, quantity,
          allocations: [{ batchId: receiptBatchId, quantity }] })
        await executeStockMutationBatch(db, addressedStatements(landing, [
          receivingBranchAssertion(branchId),
          ...plan.statements,
          ...(unlockPricing && !createdSibling && mergedPricingStatement ? [mergedPricingStatement]
            : sellingPricePlan ? [sellingPricePlan.statement] : []),
          {
            sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id, branch_name, movement_type, quantity,
              unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, reference_id, user_id, user_name, created_at, batch_id${movementFreeColumn ? ', free_quantity' : ''})
              VALUES (@productId,@productName,@branchId,@branchName,'add',@quantity,
                @unitCostUsd,@unitCostKhr,@totalCostUsd,@totalCostKhr,@reason,@referenceId,@userId,@userName,CURRENT_TIMESTAMP,@batchId${movementFreeColumn ? ', @freeQuantity' : ''})`,
            params: { productId: targetProductId, productName: targetProductName, branchId, branchName: branch?.name || null,
              quantity, ...receiptCost, reason: appendReceiptNotes(reason, reasonNotes), referenceId: sessionId,
              userId: user?.id ?? null, userName: actorSnapshot(user), batchId: receiptBatchId,
              ...(movementFreeColumn ? { freeQuantity } : {}) },
          },
          ...removal.statements,
          ...planHoldAsTagged({ productId: targetProductId, productName: targetProductName, branchId,
            branchName: branch?.name || null, batchId: receiptBatchId, quantity, tag: conditionTag, source: 'restock',
            reason, cost: receiptCost, referenceId: sessionId,
            actor: { userId: user?.id ?? null, userName: actorSnapshot(user) } }),
          { sql: 'DELETE FROM stock_session_guards', params: {} },
          ...(!createdSibling ? [catalogCostRecomputeIfChangedStatement(targetProductId)] : []),
        ]), atomicMark)
        const received = await db.prepare('SELECT id,batch_number,lot_code FROM product_batches WHERE id=@id')
          .get<{ id: number; batch_number: number | null; lot_code: string }>({ id: receiptBatchId })
        if (!received) throw new Error('Received stock batch was not found after commit')
        batchNumber = received.batch_number
        resolvedBatchId = received.id
        lotCode = received.lot_code
        movementWrittenAtomically = true
        taggedReceiptCommitted = true
      } else if (unlockPricing && !createdSibling && mergedPricingStatement && addMovementCost) {
        const plan = planReceiveBatchStock({
          productId: targetProductId,
          branchId,
          quantity,
          receivedDate,
          expiryDate,
          supplierId,
          supplierName,
          unitCostUsd: receiptUnitCostUsd,
          receiptTotalUsd,
          preserveHistoricalUnitCost: unitCostUsd == null,
          paymentStatus,
          creditDueDate,
          receiptCostPreimage: receiptUnitCostUsd == null ? undefined : unlockedReceiptCostPreimage,
          receiptLotTarget: unlockedReceiptLotTarget,
        })
        await executeStockMutationBatch(db, addressedStatements(landing, [
          receivingBranchAssertion(branchId),
          ...plan.statements,
          mergedPricingStatement,
          {
            sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id, branch_name, movement_type, quantity,
              unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, reference_id, user_id, user_name, created_at, batch_id${movementFreeColumn ? ', free_quantity' : ''})
            VALUES (@productId, @productName, @branchId, @branchName, 'add', @quantity,
              @unitCostUsd, @unitCostKhr, @totalCostUsd, @totalCostKhr,
              @reason, @referenceId, @userId, @userName, CURRENT_TIMESTAMP,
              (SELECT id FROM product_batches WHERE variant_product_id=@productId AND batch_key=@batchKey)${movementFreeColumn ? ', @freeQuantity' : ''})`,
            params: {
              productId: targetProductId,
              productName: targetProductName,
              branchId,
              branchName: branch?.name || null,
              quantity: Math.abs(delta),
              ...addMovementCost,
              reason: appendReceiptNotes(reason, reasonNotes),
              referenceId: sessionId,
              userId: user?.id ?? null,
              userName: actorSnapshot(user),
              batchKey: plan.batchKey,
              ...(movementFreeColumn ? { freeQuantity } : {}),
            },
          },
          ...(receiptUnitCostUsd == null && !unlockedReceiptLotTarget ? [] : [{ sql: 'DELETE FROM stock_session_guards', params: {} }]),
          catalogCostRecomputeIfChangedStatement(targetProductId),
        ]), atomicMark)
        const received = await db.prepare(
          'SELECT id,batch_number,lot_code FROM product_batches WHERE variant_product_id=@productId AND batch_key=@batchKey',
        ).get<{ id: number; batch_number: number | null; lot_code: string }>({ productId: targetProductId, batchKey: plan.batchKey })
        if (!received) throw new Error('Received stock batch was not found after commit')
        batchNumber = received.batch_number
        resolvedBatchId = received.id
        lotCode = received.lot_code
        movementWrittenAtomically = true
      } else {
      const received = await receiveBatchStock(db, {
        ordinaryReceiving: true,
        atomicMark,
        productId: targetProductId,
        branchId,
        quantity,
        // `unlockPricing` always creates a brand-new batch on the resolved
        // row -- see comment above -- so no batchId is passed through here.
        // Auto-routed adds (batchIdRequested still null, no explicit pick)
        // also create a fresh batch, same as picking "+ New batch" would.
        batchId: unlockPricing ? null : batchIdRequested,
        // D4: only matters when a lot is being created/matched -- an
        // explicit-batchId top-up keeps the lot's own received_at (first
        // attribution sticks, enforced inside receiveBatchStock).
        receivedDate,
        expiryDate,
        // D5a: attribution for the created lot, or a fill where the topped-
        // up lot's supplier is still NULL -- never a rewrite (COALESCE
        // inside receiveBatchStock).
        supplierId,
        supplierName,
        unitCostUsd: receiptUnitCostUsd,
        receiptTotalUsd,
        preserveHistoricalUnitCost: unitCostUsd == null,
        paymentStatus,
        creditDueDate,
        wantResults: !!setCount,
        buildBatchStatements: ({ batchKey, resolvedBatchIdSql }) => {
          const movement = movementRowStatement()
          return addressedStatements(landing, [
            ...(sellingPricePlan ? [sellingPricePlan.statement] : []),
            { sql: movement.sql.replace('@batchId', resolvedBatchIdSql),
              params: { ...movement.params, batchId: unlockPricing ? null : batchIdRequested, batchKey } },
            ...(!createdSibling ? [catalogCostRecomputeIfChangedStatement(targetProductId)] : []),
            // After the receipt's own writes: the branch must now hold the figure that was asked for.
            ...(setFrom === undefined ? [] : [setGuard(setTo)]),
            ...(setCount ? setCount.statements : []),
          ])
        },
      })
      batchNumber = received.batchNumber
      resolvedBatchId = received.batchId
      lotCode = received.lotCode
      setCountResults = (received as { results?: unknown[] }).results
      movementWrittenAtomically = true
      }
    } catch (err) {
      if (stockTransactionRefusal(err) || err instanceof StockMutationBudgetError || isSetStockMoved(err)) throw err
      const stockGuard = productStockGuardError(err)
      if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
      if (isReceivingBranchError(err)) return c.json(RECEIVING_BRANCH_INACTIVE, 409)
      if (isBranchRedirectGuardError(err)) throw err
      return c.json({ error: err instanceof Error ? err.message : 'Failed to receive stock' }, 400)
    }
    // P10-4 (owner ruling 2026-09-16): a receipt just wrote a new lot cost --
    // re-derive the catalog cost from the DISTINCT non-zero active-lot costs
    // rather than leaving products.cost_price_* pinned to whatever an earlier
    // receipt happened to write. See catalogCostRecompute.ts header.
    //
    // Skipped when this receipt just CREATED a brand-new sibling row: its
    // INSERT already set cost_price_* from the operator's explicit unlocked
    // pricing.cost_usd (mirrorCostFields above), which is the catalog-cost
    // decision for a row that has never had one before and may deliberately
    // differ from the entered receipt/lot unit cost (a landed-cost estimate
    // vs. the literal per-unit invoice price). Recomputing here would
    // silently overwrite that explicit first entry with the lot figure.
    // Every LATER receipt onto this same row still recomputes normally.
    // The receipt's cost refresh now shares its physical transaction.
  } else if (useBatchLedger && type === 'remove') {
    if (batchIdRequested == null && rawBatchId != null && rawBatchId !== '') {
      // An interactive picker explicitly requires a choice -- 'new' isn't
      // valid for remove (see BranchStockAdjuster.tsx/
      // InventoryStockModals.tsx's own client-side guard); this only
      // fires if that guard was somehow bypassed.
      return c.json({ error: 'A received date must be selected to remove stock' }, 400)
    }
    // ONE single-attempt db.batch for every removal (SCAN1 STK-C / OV-6,
    // AL-STOCK A): the lot drain (the selected lot, or the FIFO allocation
    // captured above when none is named), the strict aggregate decrement for
    // the FULL quantity, the movement row (or the held-lot row + damage_out of
    // a tagged removal) and the request receipt with this request's answer.
    // Any shortfall the lots can't cover on an auto-routed removal (units that
    // predate batch tracking and ride branch_stock alone) comes off the
    // aggregate in the same batch. Every decrement is guarded and unclamped: a
    // lot or branch that no longer holds the quantity -- a concurrent removal
    // got there first -- refuses the whole batch (409, nothing written) instead
    // of flooring at zero. The selected lot used to be drained by
    // removeStockFromBatch's own MAX(0) batch with the movement written after
    // it: two concurrent removals both answered 200 and a lost acknowledgement
    // removed twice.
    try {
      const allocations = batchIdRequested != null ? [{ batchId: batchIdRequested, quantity }] : capturedRemovalAllocations ?? []
      const plan = planRemoveStockAcrossBatches({ productId: targetProductId, branchId, quantity, allocations })
      removedBatchQuantities = plan.batchQuantities.map((entry) => ({ batchId: entry.batchId, quantity: Math.abs(entry.quantity) }))
      removedRemainder = plan.remainder
      if (batchIdRequested != null) {
        resolvedBatchId = batchIdRequested
      } else {
        autoBatchDrainIds = plan.batchIds
        // 0084: an auto-drain that ONE lot fully covered is attributable to
        // it; a multi-lot spread or a legacy-aggregate remainder is not.
        resolvedBatchId = plan.batchIds.length === 1 && plan.remainder === 0 ? plan.batchIds[0] : null
      }
      setCountResults = await executeStockMutationBatch(db, addressedStatements(landing, [
        ...(setFrom === undefined ? [] : [setGuard(setFrom)]),
        // A tagged removal of a selected lot re-proves in the batch that the
        // product is still active (held units are its stock); the auto-routed
        // one relies on assertProductsActive above, as it always has.
        ...(conditionTag && batchIdRequested != null ? [productStockGuardStatement([targetProductId], 'active')] : []),
        ...plan.statements,
        // A movement that names no single lot also records what it took from each lot (or that it took none),
        // directly after it, so a Revert can put the units back where they came from.
        ...(conditionTag ? holdRemovedStatements(conditionTag)
          : [movementRowStatement(), ...(resolvedBatchId == null ? planRemovalLotRecord(targetProductId, plan.batchQuantities.map((entry) => ({ batchId: entry.batchId, quantity: Math.abs(entry.quantity) }))) : [])]),
        ...(setCount ? setCount.statements : []),
      ]), atomicMark, { status: 200, body: adjustResponseBody() }, setCount?.trailing)
    } catch (err) {
      if (stockTransactionRefusal(err) || err instanceof StockMutationBudgetError || atomicMark?.answered?.(err) || isSetStockMoved(err)) throw err
      const stockGuard = productStockGuardError(err)
      if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
      if (err instanceof RangeError) return c.json({ error: 'Movement cost is out of range' }, 400)
      if (isBranchRedirectGuardError(err)) throw err
      if (isStockRemovalConflict(err)) return c.json(STOCK_REMOVAL_CONFLICT, 409)
      return c.json({ error: err instanceof Error ? err.message : 'Failed to remove stock' }, 400)
    }
    movementWrittenAtomically = true
  } else if (delta !== 0) {
    if (conditionTag && type === 'remove') {
      await executeStockMutationBatch(db, addressedStatements(landing, [
        productStockGuardStatement([targetProductId], 'active'),
        ...planBranchStockRemoval({ productId: targetProductId, branchId, quantity: Math.abs(delta) }),
        ...holdRemovedStatements(conditionTag),
      ]), atomicMark)
      movementWrittenAtomically = true
    } else await applyStockDelta(c.env, targetProductId, branchId, delta, type === 'add')
  }

  // P3-L6 HOLD (remove): the units have just left sellable stock above. A
  // tagged removal records them as still-owned held stock instead of a
  // destruction: one db.batch writes the damage_out movement AND the
  // damaged_stock_lots row, so there is no state where stock left sellable
  // with no held row to restore it from. The movement carries the same cost
  // snapshot the plain removal would have carried, so the units are valued
  // at what they cost -- but as damage_out, which a loss report must not
  // count; the loss is booked once, when the held row is disposed of.
  if (conditionTag && type === 'remove' && delta !== 0 && !movementWrittenAtomically) {
    await executeStockTransaction(db, addressedStatements(landing, holdRemovedStatements(conditionTag)), 'retry')
    movementWrittenAtomically = true
  }

  if (delta !== 0 && !movementWrittenAtomically) {
    const movement = movementRowStatement()
    if (landing.redirected) await db.batch(addressedStatements(landing, [movement]))
    else await db.prepare(movement.sql).run(movement.params)
  }

  // P3-L6 HOLD (restock with a tag). The receipt above ran UNCHANGED: a real
  // product_batches lot carrying supplier_id/supplier_name, received
  // quantity/cost and payment state, plus its own 'add' movement. That is
  // deliberate and is the least-bloat choice of the two on the table:
  //
  //   (a) a "non-sellable lot" flag on product_batches -- a new column, a new
  //       state every lot reader (POS FIFO, pickers, transfers, merges, the
  //       0154/0155 activation invariants) would have to learn, and a second
  //       meaning for is_active;
  //   (b) receive, then immediately hold -- zero new concepts, and every
  //       supplier-facing column is written by receiveBatchStock, the SAME
  //       writer the supplier mirror pins as W3
  //       (scripts/test-supplier-mirror-writers-pure.cjs). Contacts sees the
  //       purchase, the invoice, the cost and the "not paid" balance exactly
  //       as it does for any other stock-in.
  //
  // (b) is what runs here. The ledger tells the honest story too -- goods
  // arrived and were immediately found broken -- rather than a receipt that
  // silently never became sellable.
  if (conditionTag && type === 'add' && delta !== 0 && !taggedReceiptCommitted) {
    const heldBatchId = useBatchLedger ? resolvedBatchId : null
    const removal = heldBatchId != null
      ? planRemoveStockAcrossBatches({ productId: targetProductId, branchId, quantity: Math.abs(delta),
          allocations: [{ batchId: heldBatchId, quantity: Math.abs(delta) }] }).statements
      : planBranchStockRemoval({ productId: targetProductId, branchId, quantity: Math.abs(delta) })
    await executeStockTransaction(db, addressedStatements(landing, [
      productStockGuardStatement([targetProductId], 'active'),
      ...removal,
      ...planHoldAsTagged({
      productId: targetProductId,
      productName: targetProductName,
      branchId,
      branchName: branch?.name || null,
      batchId: heldBatchId,
      quantity: Math.abs(delta),
      tag: conditionTag,
      source: 'restock',
      reason,
      cost: addMovementCost || resolveMovementCostSnapshot({
        quantity: Math.abs(delta),
        components: [{ quantity: Math.abs(delta), unitCostUsd: receiptUnitCostUsd }],
      }),
      referenceId: sessionId,
      actor: { userId: user?.id ?? null, userName: actorSnapshot(user) },
    }),
    ]), 'retry')
  }

  // `type` is always 'add'/'remove' here (a 'set' request was converted
  // above), so the audit action must key off `originalType` -- keying off
  // `type` would make 'stock_set' unreachable and misreport every "Set
  // stock to X" as a plain add/remove in the audit log.
  // Perf-2: the response below is built entirely from values already in
  // scope (targetProductId/branchId/movementType/...) and reads nothing
  // audit() writes, so the insert can run after the response is sent --
  // same reasoning as the broadcast calls it now joins. The cache bump is awaited first (W3 Slice A).
  const setAnswer = setCount ? setCount.answer(setCountResults as never) : {}
  await (setAnswer.issue_closed === true ? bumpVersions(c.env, ['products', 'inventory_checks', icTasksNamespace(branchId)]) : bumpVersion(c.env, 'products'))
  c.executionCtx.waitUntil(Promise.all([
    audit(c.env, user?.id ?? null, actorSnapshot(user), originalType === 'set' ? 'stock_set' : type === 'remove' ? 'stock_remove' : 'stock_add', 'product', targetProductId, { type: originalType, quantity, reason, branchId, sourceProductId: productId, createdSibling, batchId: batchIdRequested, autoBatchDrainIds, unlockPricing, receivedDate, ...(freeQuantity > 0 ? { freeQuantity, paidQuantity } : {}), ...(removalKind ? { removal_kind: removalKind } : {}) }),
    ...(sellingPricePlan ? [audit(c.env, user?.id ?? null, actorSnapshot(user), 'update', 'product', targetProductId, { source: 'stock_receipt', batchId: resolvedBatchId }, changedFields(sellingPricePlan.before, sellingPricePlan.after))] : []),
    broadcast(c.env, 'products', { action: 'update', id: targetProductId }),
    broadcast(c.env, 'inventory', { action: 'adjust', id: targetProductId }),
  ]))
  if (delta !== 0) {
    // The alert carries the RESULTING on-hand figures (this branch and all
    // branches), read back after the write -- not just the delta.
    c.executionCtx.waitUntil((async () => {
      const onHand = await getDb(c.env).prepare(`SELECT stock_quantity,
        (SELECT quantity FROM branch_stock WHERE product_id=@productId AND branch_id=@branchId) AS branch_quantity
        FROM products WHERE id=@productId`).get<{ stock_quantity: number; branch_quantity: number | null }>({ productId: targetProductId, branchId })
      await sendTelegramEvent(c.env, {
        type: type === 'add' ? 'stock_in' : 'stock_out',
        lines: formatStockChangeTelegramLines({
          product: targetProductName || `#${targetProductId}`,
          type: type === 'add' ? 'add' : 'remove',
          quantity: delta,
          branch: branch?.name || null,
          reason,
          receivedDate: type === 'add' ? receivedDate : null,
          lot: type === 'add' ? lotCode : null,
          branchOnHand: onHand?.branch_quantity == null ? null : num(onHand.branch_quantity),
          totalOnHand: onHand ? num(onHand.stock_quantity) : null,
          by: actorSnapshot(user),
        }),
      })
    })().catch((error) => console.error('[telegram] stock adjustment notification failed', error)))
  }
  // NOTE: every other route file in this app replies `{ success: true, ... }`
  // on success (see products.ts, branches.ts, etc). This endpoint used to
  // reply with a bare `{}` -- the write went through and the DB was
  // correctly updated, but the frontend's `if (res?.success) {...} else

  // notify('Adjustment failed')` (Inventory.tsx) read the missing field as
  // failure and showed an error toast on every successful adjustment. Fixed
  // here by matching the app-wide response contract instead of patching
  // around it in every caller.
  return c.json({ ...adjustResponseBody(), ...setAnswer })
}

app.post('/adjust', async (c) => {
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  try { return await runAdjustAction(c, body) }
  catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    throw error
  }
})

// Dated stock-reconciliation import -- route wiring for
// lib/datedStockCountImport.ts's plan computation +
// lib/datedStockCountApply.ts's I/O apply layer (Part 278/279), plus
// lib/datedStockCountResolve.ts's raw-row resolution layer (Part 288).
// Scope of these three endpoints, deliberately: /resolve turns raw rows
// (a branch name string, a product identifier of some kind, a date, a
// count -- whatever a future column-mapping step produces) into
// resolved productId/branchId pairs for a review screen; /preview and
// /apply then turn an already-resolved entry list into a plan and, on
// /apply, real DB writes. Still explicitly NOT built here, same gaps
// progress.md's item 1 already lists: the actual CSV/XLSX column-mapping
// step itself (still blocked on a real file header shape from the user)
// and price-conflict resolution -- those happen upstream of /resolve
// (the frontend upload UI's job) and downstream of it (the review
// screen's job) respectively. The actual query/plan-building/resolution
// work lives in lib/datedStockCountRoute.ts and
// lib/datedStockCountResolve.ts, not here, so it can be
// regression-tested against a real DB the same way
// datedStockCountApply.ts already is, instead of only being reachable
// through a full Hono request.
app.post('/dated-stock-count/resolve', async (c) => {
  const user = c.get('user')
  // Same Full-Access gate as /preview and /apply below -- unlike
  // /preview, this one CAN write (an unrecognized branch name is
  // auto-created, see datedStockCountResolve.ts's own header comment),
  // so it's gated the same way /apply already is, not treated as
  // read-only.
  if (getActionTier(user, 'inventory', 'stock_count') !== 'full') {
    return c.json({ error: 'Dated stock-count import requires Full Access to Inventory -- Review support for this action is not built yet.' }, 403)
  }
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const parsed = parseRawDatedCountRows(body)
  if ('error' in parsed) return c.json({ success: false, error: parsed.error }, 400)

  let resolution: Awaited<ReturnType<typeof resolveDatedStockCountRows>>
  try {
    resolution = await resolveDatedStockCountRows(getDb(c.env), parsed.rows, { redirectTarget: branchRedirectTarget(c) })
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    const refusal = branchEffectRefusal(error)
    if (refusal) return c.json(refusal, 409)
    throw error
  }
  const { resolved, unresolved, branchesCreated } = resolution

  if (branchesCreated.length) {
    await audit(c.env, user?.id ?? null, actorSnapshot(user), 'dated_stock_count_resolve_branch_create', 'inventory', null, { branchesCreated })
    // A new branch adds a column to every product row's branch_stock list, so the product lists turn over (branches.ts does the same).
    await bumpVersion(c.env, 'products')
    c.executionCtx.waitUntil(broadcast(c.env, 'branches', { action: 'update' }))
  }

  return c.json({ success: true, resolved, unresolved, branchesCreated })
})

// Executes a human's per-row decisions against /resolve's own output
// (lib/datedStockCountDecisions.ts) -- creates/links products, applies
// price choices, and returns a complete resolved list. Deliberately a
// separate endpoint from /resolve itself: /resolve only ANALYZES (see
// its own comment above), this one is where real product rows get
// created, so it needs the client to have already shown the human
// /resolve's `unresolved`/`priceConflict` output and collected their
// choices. Every row in the request's `unresolved` array must end up in
// the response's `resolved`, `skipped`, or `errors` -- never silently
// absent, per this session's own requirement ("no products are hidden,
// broken, failed, forgotten, loss").
app.post('/dated-stock-count/resolve/apply-decisions', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'inventory', 'stock_count') !== 'full') {
    return c.json({ error: 'Dated stock-count import requires Full Access to Inventory -- Review support for this action is not built yet.' }, 403)
  }
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const resolvedIn = Array.isArray(body.resolved) ? body.resolved : null
  const unresolvedIn = Array.isArray(body.unresolved) ? body.unresolved : null
  const decisionsIn = Array.isArray(body.decisions) ? body.decisions : []
  if (!resolvedIn || !unresolvedIn) return c.json({ success: false, error: 'resolved and unresolved (from a prior /resolve call) are both required' }, 400)

  // A price and a new product take the rights of the product window; the refusal names the rows and nothing is written.
  const needs = datedCountRowsNeedingRights(resolvedIn as any, unresolvedIn as any, decisionsIn as DatedCountDecision[])
  if (needs.price.length && (getActionTier(user, 'products', 'edit') !== 'full' || getActionTier(user, 'products', 'price') === 'none')) {
    return c.json({ success: false, ...PRODUCT_DISCOUNT_PRICE_REFUSAL, params: refusedRowNumbers(needs.price) }, 403)
  }
  const addRefused = getActionTier(user, 'products', 'add') !== 'full' ? needs.add : getActionTier(user, 'products', 'variant') !== 'full' ? needs.child : []
  if (addRefused.length) {
    return c.json({ success: false, error: 'You do not have permission to add products', code: 'import_product_add_required', params: refusedRowNumbers(addRefused) }, 403)
  }

  const db = getDb(c.env)
  const result = await applyDatedStockCountDecisions(db, resolvedIn as any, unresolvedIn as any, decisionsIn as DatedCountDecision[])

  // New products, and a price decision on an existing one, both change product rows: the product lists turn over now, not at their TTL.
  // Awaited before any announcement (W3 Slice A).
  if (result.productsCreated.length || decisionsIn.length) await bumpVersion(c.env, 'products')
  for (const { productId, before, after } of result.pricesChanged) {
    const change = changedFields({ ...before }, { ...after })
    if (change) await audit(c.env, user?.id ?? null, actorSnapshot(user), 'update', 'product', String(productId), null, change)
  }
  if (result.productsCreated.length) {
    await audit(c.env, user?.id ?? null, actorSnapshot(user), 'dated_stock_count_resolve_products_created', 'inventory', null, { productsCreated: result.productsCreated })
    c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update' }))
  }

  return c.json({ success: true, ...result })
})

app.post('/dated-stock-count/preview', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'inventory', 'stock_count') !== 'full') {
    return c.json({ error: 'Dated stock-count import requires Full Access to Inventory -- Review support for this action is not built yet.' }, 403)
  }
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const parsed = parseDatedStockCountEntries(body)
  if ('error' in parsed) return c.json({ success: false, error: parsed.error }, 400)

  let built: Awaited<ReturnType<typeof buildDatedStockCountPlan>>
  try {
    built = await buildDatedStockCountPlan(getDb(c.env), parsed.entries, { redirectTarget: branchRedirectTarget(c) })
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    const refusal = branchEffectRefusal(error)
    if (refusal) return c.json(refusal, 409)
    throw error
  }
  if ('error' in built) return c.json({ success: false, error: built.error }, built.status)

  return c.json({ success: true, plan: built.plan, stock: await planDatedCountStock(getDb(c.env), built.plan) })
})

app.post('/dated-stock-count/apply', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'inventory', 'stock_count') !== 'full') {
    return c.json({ error: 'Dated stock-count import requires Full Access to Inventory -- Review support for this action is not built yet.' }, 403)
  }
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const parsed = parseDatedStockCountEntries(body)
  if ('error' in parsed) return c.json({ success: false, error: parsed.error }, 400)

  const db = getDb(c.env)
  let built: Awaited<ReturnType<typeof buildDatedStockCountPlan>>
  try {
    built = await buildDatedStockCountPlan(db, parsed.entries, { redirectTarget: branchRedirectTarget(c) })
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    const refusal = branchEffectRefusal(error)
    if (refusal) return c.json(refusal, 409)
    throw error
  }
  if ('error' in built) return c.json({ success: false, error: built.error }, built.status)

  // A count that empties products needs a yes for exactly those products (lib/importStockPlan.ts, the same gate as a file import).
  const zeroRefusal = stockToZeroRefusal((await planDatedCountStock(db, built.plan)).zero, body.confirm_zero_key)
  if (zeroRefusal) return c.json({ success: false, ...zeroRefusal }, 409)

  // One atomic batch (lib/datedStockCountApply.ts): a conflict means the
  // prior-run history changed between plan and write -- e.g. a double
  // submit -- and nothing was applied.
  let result: Awaited<ReturnType<typeof applyDatedStockCountPlan>>
  try {
    result = await applyDatedStockCountPlan(db, built.plan, { userId: user?.id ?? null, userName: actorSnapshot(user) })
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof DatedStockCountConflictError) return c.json({ success: false, error: error.message, code: 'dated_stock_count_conflict' }, 409)
    throw error
  }

  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'dated_stock_count_import', 'inventory', null, {
    entryCount: parsed.entries.length,
    movementsApplied: result.movementsApplied,
    movementsDeleted: result.movementsDeleted,
    batchTrackedGroups: result.batchTrackedGroups,
    plainGroups: result.plainGroups,
  })
  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update' }))
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'dated_stock_count_import' }))

  return c.json({ success: true, ...result })
})

app.post('/transfer', async (c) => {
  const user = c.get('user')
  // Same reasoning as /adjust above -- not wired into the review queue
  // yet, explicitly blocked rather than silently allowed through.
  if (getActionTier(user, 'inventory', 'transfer') !== 'full') {
    return c.json({ error: 'Branch transfers require Full Access to Inventory -- Review support for this action is not built yet.' }, 403)
  }
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  if (body.transfer_provenance_version !== 1) return c.json({ error: 'Refresh the app before transferring stock.', code: 'client_upgrade_required' }, 409)
  const productId = Number.parseInt(String(body.productId ?? body.product_id ?? ''), 10)
  const fromBranchId = Number.parseInt(String(body.fromBranchId ?? body.from_branch_id ?? ''), 10)
  const toBranchId = Number.parseInt(String(body.toBranchId ?? body.to_branch_id ?? ''), 10)
  const quantity = Number(body.quantity)
  // The operator's own reason. `reason` is what every current client sends;
  // a non-empty legacy `note` is still accepted as the reason so a cached
  // PWA build or a queued offline replay is not 400ed mid-release.
  const reason = String(body.reason ?? '').trim() || String(body.note ?? '').trim() || null
  const clientRequestId = normalizeTransferRequestId(body.client_request_id)
  // Optional selected received date. Absent keeps FIFO across lots exactly as
  // before; present, the planner takes every unit from that one lot or refuses.
  const batchId = body.batchId == null || body.batchId === '' ? null : Number(body.batchId)
  if (batchId !== null && (!Number.isSafeInteger(batchId) || batchId <= 0)) {
    return c.json({ error: 'An existing received date must be selected.', code: 'invalid_batch_id' }, 400)
  }

  if (!productId || !fromBranchId || !toBranchId || !Number.isFinite(quantity)) return c.json({ error: 'Missing required fields' }, 400)
  if (fromBranchId === toBranchId) return c.json({ error: 'Source and destination cannot be the same' }, 400)
  if (!(quantity > 0)) return c.json({ error: 'Transfer quantity must be greater than zero' }, 400)
  if (!clientRequestId) return c.json({ error: 'client_request_id is required for a transfer.', code: 'client_request_id_required' }, 400)
  // The same mandatory-cause rule POST /adjust enforces above, now on the
  // route that MOVES stock between branches.
  // Inventory.tsx has refused a reasonless transfer in the browser since
  // Part 387; nothing behind it did, so a stale tab, a replayed offline
  // write or any direct caller could move stock with no recorded cause.
  // Checked ahead of any DB work, so no path can move stock without one.
  // The sentence is the exact English of the `transfer_reason_required`
  // pack key -- the convention branchRoleGuards' refusals already follow, and
  // exactly what a client-side mapping keys off. That mapping does not cover
  // it yet: BRANCH_RULE_MESSAGE_KEYS in frontend/src/api/branchRuleErrors.ts
  // carries only the two branch-role sentences, so a refusal that outruns the
  // UI still surfaces in English. One entry there is all Khmer needs, with no
  // Worker change -- which is the whole point of pinning the wording here.
  if (!reason) return c.json({ error: 'A transfer reason is required.' }, 400)

  const db = getDb(c.env)
  if (!await operationWritesReady(db)) return c.json({ error: 'An app upgrade is in progress. Please try again shortly.', code: 'release_upgrade_in_progress' }, 503)
  // The legacy canonical body is kept byte-for-byte when no lot was selected,
  // so a pending FIFO retry keeps its original identity.
  const requestJson = JSON.stringify({ version: 1, kind: 'inventory-transfer', productId, fromBranchId, toBranchId, quantity, reason, ...(batchId === null ? {} : { batchId }) })
  const requestDigest = await transferRequestDigest(requestJson)
  const previousReceipt = await findTransferReceipt(db, user.id, clientRequestId)
  if (previousReceipt) {
    if (previousReceipt.request_digest !== requestDigest || previousReceipt.request_json !== requestJson) {
      return c.json({ error: 'client_request_id was already used for different transfer data.', code: 'idempotency_conflict' }, 409)
    }
    return c.json({ ...(transferReceiptResponse(previousReceipt) as Record<string, unknown>), replayed: true })
  }
  const product = await db.prepare('SELECT id, name FROM products WHERE id = @id').get<{ id: number; name: string }>({ id: productId })
  if (!product) return c.json({ error: 'Product not found', code: 'transfer_product_missing' }, 404)
  const available = await branchStockQty(c.env, productId, fromBranchId)
  if (quantity > available) return c.json({ error: 'Insufficient stock in source branch', code: 'transfer_insufficient_stock' }, 400)

  const [fromBranch, toBranch, canonicalTransferRows] = await Promise.all([
    db.prepare('SELECT id, name, role FROM branches WHERE id = @id').get<{ id: number; name: string; role: string | null }>({ id: fromBranchId }),
    db.prepare('SELECT id, name, role FROM branches WHERE id = @id').get<{ id: number; name: string; role: string | null }>({ id: toBranchId }),
    db.prepare(CANONICAL_TRANSFER_BRANCHES_SQL).all<CanonicalTransferBranchRow>(),
  ])

  let canonicalTransferPair: CanonicalTransferPair
  try {
    canonicalTransferPair = resolveCanonicalTransferPair(canonicalTransferRows)
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof CanonicalBranchConfigurationError) {
      return c.json({ error: CANONICAL_BRANCH_CONFIGURATION_ERROR, code: CANONICAL_BRANCH_CONFIGURATION_CODE }, 409)
    }
    throw error
  }

  // The direction rule, on the THIRD transfer route. All three transfer
  // routes accept the two ordered Shop/Warehouse directions and refuse every
  // same-role or noncanonical pairing. Inventory undo posts the opposite
  // direction, so it depends on this exact symmetry. Refused BEFORE the
  // db.batch below, i.e. before any stock moves. The selected rows and the
  // complete canonical-role set are read separately so duplicate active
  // identities cannot be hidden by an id lookup.
  const directionError = transferDirectionError(fromBranch, toBranch)
    || (!isCanonicalTransferSelection(canonicalTransferPair, fromBranchId, toBranchId)
      ? TRANSFER_DIRECTION_ERROR
      : null)
  if (directionError) return c.json({ error: directionError, code: 'transfer_direction_invalid' }, 400)

  // The provenance planner alone allocates FIFO lots and untracked stock,
  // guards their preimages, and builds the atomic ledger/movement/undo batch.
  // Its immutable metadata also drives Telegram after commit: a second FIFO
  // read here could describe a different allocation than the committed plan.
  const responsePayload = { success: true, fromBranchId, toBranchId, quantity, replayed: false }
  let allocationSummaries: Awaited<ReturnType<typeof planTransferOperation>>['allocationSummaries']
  try {
    // Planned inside the try: a selected received date that can no longer
    // cover the quantity is a TransferConflictError (409), not a 500.
    const { statements, allocationSummaries: planned } = await planTransferOperation(db, {
      user, requestId: clientRequestId, requestJson, digest: requestDigest, scope: 'inventory',
      fromBranchId, toBranchId, reason,
      lines: [{ productId, destProductId: productId, quantity, batchId }], response: responsePayload,
    })
    allocationSummaries = planned
    await executeStockTransaction(db, statements, 'retry')
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    const retryReceipt = await findTransferReceipt(db, user.id, clientRequestId)
    if (retryReceipt) {
      if (retryReceipt.request_digest !== requestDigest || retryReceipt.request_json !== requestJson) {
        return c.json({ error: 'client_request_id was already used for different transfer data.', code: 'idempotency_conflict' }, 409)
      }
      return c.json({ ...(transferReceiptResponse(retryReceipt) as Record<string, unknown>), replayed: true })
    }
    // Planner refusals and the batch's own guards: a 4xx, never a 500.
    const refusal = transferRefusal(error)
    if (refusal) return c.json(refusal.body, refusal.status)
    throw error
  }
  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(broadcast(c.env, 'branches', { action: 'transfer' }))
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update', id: productId }))
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'transfer', id: productId }))
  // Telegram: resulting on-hand at both branches, read back after the write
  // (same alert shape as branches.ts /transfer).
  c.executionCtx.waitUntil((async () => {
    const [fromRow, toRow, totalRow] = await Promise.all([
      db.prepare('SELECT quantity FROM branch_stock WHERE product_id = @productId AND branch_id = @branchId').get<{ quantity: number }>({ productId, branchId: fromBranchId }),
      db.prepare('SELECT quantity FROM branch_stock WHERE product_id = @productId AND branch_id = @branchId').get<{ quantity: number }>({ productId, branchId: toBranchId }),
      db.prepare('SELECT stock_quantity FROM products WHERE id = @productId').get<{ stock_quantity: number }>({ productId }),
    ])
    await sendTelegramEvent(c.env, {
      type: 'stock_out', heading: '🔁 Stock transferred',
      lines: formatTransferTelegramLines({
        fromBranch: fromBranch?.name || null, toBranch: toBranch?.name || null, note: reason, by: actorSnapshot(user),
        items: [{
          product: product.name, quantity,
          receivedDate: allocationSummaries[0].takes.length === 1 ? allocationSummaries[0].takes[0].receivedAt || null : null,
          lot: allocationSummaries[0].takes.length === 1 ? allocationSummaries[0].takes[0].lotCode || null : null,
          fromOnHand: fromRow ? Number(fromRow.quantity) || 0 : null, toOnHand: toRow ? Number(toRow.quantity) || 0 : null,
          totalOnHand: totalRow ? Number(totalRow.stock_quantity) || 0 : null,
        }],
      }),
    })
  })().catch((error) => console.error('[telegram] transfer notification failed', error)))
  // See the matching note in /adjust above -- same missing-`success`-field bug.
  return c.json(transferReceiptResponse((await findTransferReceipt(db, user.id, clientRequestId))!))
})

// DEPRECATED as a UI entry point (no screen calls it -- api/methods.ts still
// exports moveStockRow, and it stays listed in the permission matrix as
// inventory > move_row): InventoryStockModals.tsx no longer has a
// "Move stock" action -- receiving stock at different pricing now goes
// through POST /adjust's `unlockPricing` path (resolveAddStockTarget
// above), which finds-or-creates the right row automatically instead of
// asking the person to pick "existing row" vs "quick-create" by hand. The
// route itself is left in place (not deleted) since it's a real, tested,
// independently-useful primitive -- "move N units of this specific row's
// stock to that specific other row" -- or something a future workflow
// (e.g. relabeling already-received stock as damaged) might still want
// as a direct move rather than an add-with-different-pricing.
app.post('/move-row', async (c) => {
  const user = c.get('user')
  // Same reasoning as /adjust above -- not wired into the review queue
  // yet, explicitly blocked rather than silently allowed through.
  if (getActionTier(user, 'inventory', 'move_row') !== 'full') {
    return c.json({ error: 'Moving stock between rows requires Full Access to Inventory -- Review support for this action is not built yet.' }, 403)
  }
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const sourceProductId = Number.parseInt(String(body.sourceProductId ?? body.source_product_id ?? ''), 10)
  const destinationProductId = Number.parseInt(String(body.destinationProductId ?? body.destination_product_id ?? ''), 10)
  const quantity = Number(body.quantity)
  const requestedBranchId = body.branchId ?? body.branch_id ? Number.parseInt(String(body.branchId ?? body.branch_id), 10) : null
  // The operator's own reason. `reason` is what every current client sends;
  // a non-empty legacy `note` is still accepted as the reason so a cached
  // PWA build or a queued offline replay is not 400ed mid-release.
  const reason = String(body.reason ?? '').trim() || String(body.note ?? '').trim() || null

  if (!sourceProductId) return c.json({ error: 'Source product is required' }, 400)
  if (!Number.isFinite(quantity) || quantity <= 0) return c.json({ error: 'Quantity must be a positive number' }, 400)
  // The same mandatory-cause rule POST /adjust and /transfer enforce, on
  // the route that moves stock from one product row to another.
  // Inventory.tsx has refused a reasonless transfer in the browser since
  // Part 387; nothing behind it did, so a stale tab, a replayed offline
  // write or any direct caller could move stock with no recorded cause.
  // Checked ahead of any DB work, so no path can move stock without one.
  // The sentence is the exact English of the `transfer_reason_required`
  // pack key -- the convention branchRoleGuards' refusals already follow, and
  // exactly what a client-side mapping keys off. That mapping does not cover
  // it yet: BRANCH_RULE_MESSAGE_KEYS in frontend/src/api/branchRuleErrors.ts
  // carries only the two branch-role sentences, so a refusal that outruns the
  // UI still surfaces in English. One entry there is all Khmer needs, with no
  // Worker change -- which is the whole point of pinning the wording here.
  if (!reason) return c.json({ error: 'A transfer reason is required.' }, 400)
  if (!destinationProductId) {
    // The Docker backend can create a brand-new destination product inline
    // (e.g. an auto-created "Damaged stock" line item). That path isn't
    // ported -- create the destination product first, then move stock to it.
    return c.json({ error: 'A destination product is required. Create it first, then move stock to it.' }, 400)
  }
  if (stockMutationRequestIdMissing(body)) return c.json(STOCK_MUTATION_REQUEST_ID_REQUIRED, 400)

  // stock_action keeps a move apart from an adjustment under the receipt kind both use.
  return withStockMutationReceipt(() => getDb(c.env), user?.id ?? null, 'adjust', { ...body, stock_action: 'move-row' },
    (value, status) => c.json(value as never, status as never), async (_markWritten, atomicMark) => {
  const db = getDb(c.env)
  const [source, destination] = await Promise.all([
    db.prepare('SELECT id, name FROM products WHERE id = @id').get<{ id: number; name: string }>({ id: sourceProductId }),
    db.prepare('SELECT id, name FROM products WHERE id = @id').get<{ id: number; name: string }>({ id: destinationProductId }),
  ])
  if (!source) return c.json({ error: 'Source product not found' }, 404)
  if (!destination) return c.json({ error: 'Destination product not found' }, 404)

  const addressedBranchId = requestedBranchId || (await defaultBranchId(c.env))
  if (!addressedBranchId) return c.json({ error: 'An active branch is required before stock can be moved' }, 400)
  // The moved units arrive as a fresh lot at this branch, so it must be active: a branch that has been disabled
  // asks for the confirmed active branch (and the move happens there), an unknown one is refused, and the batch
  // re-proves both.
  let landing, branch
  try {
    ;({ landing, branch } = await requestBranchLanding(db, addressedBranchId, () => branchRedirectTarget(c)))
    await requireReceivingBranch(db, landing.effectBranchId)
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (isReceivingBranchError(error)) return c.json(RECEIVING_BRANCH_INACTIVE, 409)
    const refusal = branchEffectRefusal(error)
    if (refusal) return c.json(refusal, 409)
    throw error
  }
  const branchId = landing.effectBranchId

  const available = await branchStockQty(c.env, sourceProductId, branchId)
  if (quantity > available) return c.json({ error: `Cannot move ${quantity} - only ${available} available in ${branch?.name || 'this branch'}` }, 400)

  // Lot-ledger parity on BOTH legs, in ONE db.batch (SCAN1, the /move-row
  // variant of OV-3). Source: the FIFO allocation of its active lots is read
  // here and applied guarded + strict, with the aggregate decremented for the
  // full quantity (lots plus any legacy-unlotted remainder) -- the same plan
  // POST /adjust's auto-routed removal uses. Destination: a batch can't cross
  // products, so the units arrive as a fresh lot, planned exactly as
  // receiveBatchStock plans one. Both movements ride the same batch.
  //
  // It used to be four writes: a clamped lot drain that re-read the lots
  // without guarding them, the remainder through applyStockDelta's UPSERT
  // (which the CHECK refused -- a mixed source 500'd with its lots already
  // drained), the destination receipt, then the movements. A lot sold between
  // the read and the drain was clamped at 0 while the destination was still
  // credited the full quantity: units created from nothing.
  const sourceLots = await listBatchesForProduct(db, sourceProductId, branchId, { onlyAvailable: true })
  let removal: ReturnType<typeof planRemoveStockAcrossBatches>
  let receipt: ReturnType<typeof planReceiveBatchStock>
  let moveCost: ReturnType<typeof resolveMovementCostSnapshot>
  try {
    removal = planRemoveStockAcrossBatches({
      productId: sourceProductId, branchId, quantity, allocations: fifoRemovalAllocations(sourceLots, quantity),
    })
    receipt = planReceiveBatchStock({
      productId: destinationProductId,
      branchId,
      quantity,
      receiptLotTarget: await prepareReceiptLotTarget(db, { productId: destinationProductId }),
    })
    // Both movements carry what the moved units cost: each source lot's OWN cost, unknown (NULL) when any lot
    // taken from, or any unit no lot held, has none. Never the catalog cost, and never the DEFAULT 0 the columns
    // would otherwise take, which would read as a recorded $0.
    const takenLotIds = removal.batchQuantities.map((entry) => entry.batchId)
    const takenLotCosts = takenLotIds.length
      ? await db.prepare('SELECT id, unit_cost_usd FROM product_batches WHERE id IN (SELECT value FROM json_each(@ids))')
        .all<{ id: number; unit_cost_usd: number | null }>({ ids: JSON.stringify(takenLotIds) })
      : []
    const lotCostById = new Map(takenLotCosts.map((row) => [Number(row.id), row.unit_cost_usd ?? null]))
    moveCost = resolveMovementCostSnapshot({
      quantity,
      components: removal.batchQuantities.map((entry) => ({ quantity: Math.abs(entry.quantity), unitCostUsd: lotCostById.get(entry.batchId) ?? null })),
    })
  } catch (err) {
    const stockGuard = productStockGuardError(err)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    return c.json({ error: err instanceof Error ? err.message : 'Failed to move stock' }, 400)
  }
  // The receipt completes in the batch that moves the stock: a repeat replays this answer, and an attempt whose claim
  // was taken over rolls back whole.
  const answer = { success: true, sourceProductId, destinationProductId, branchId, quantity }
  const mark = atomicMark.completedStatement!({ status: 200, body: answer })!
  try {
    atomicMark.admit?.(1)
    await executeStockTransaction(db, addressedStatements(landing, [
      receivingBranchAssertion(branchId),
      ...removal.statements,
      ...receipt.statements,
      { sql: 'DELETE FROM stock_session_guards', params: {} },
      {
        // 0084 batch attribution: out is stampable only when ONE source lot
        // covered the whole move; in always lands on exactly the lot the
        // receipt resolved.
        sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id, branch_name, movement_type, quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, user_id, user_name, created_at, batch_id)
              VALUES (@productId, @productName, @branchId, @branchName, 'move_out', @quantity, @unitCostUsd, @unitCostKhr, @totalCostUsd, @totalCostKhr, @reason, @userId, @userName, CURRENT_TIMESTAMP, @batchId)`,
        params: { productId: sourceProductId, productName: source.name, branchId, branchName: branch?.name || null, quantity, ...moveCost, reason, userId: user?.id ?? null, userName: actorSnapshot(user), batchId: removal.batchIds.length === 1 && removal.remainder === 0 ? removal.batchIds[0] : null },
      },
      // A move that names no single source lot records what it took from each, directly after its movement.
      ...(removal.batchIds.length === 1 && removal.remainder === 0 ? [] : planMovementLotShares(removal.batchQuantities.map((entry) => ({ batchId: entry.batchId, quantity: Math.abs(entry.quantity) })))),
      {
        sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id, branch_name, movement_type, quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, user_id, user_name, created_at, batch_id)
              VALUES (@productId, @productName, @branchId, @branchName, 'move_in', @quantity, @unitCostUsd, @unitCostKhr, @totalCostUsd, @totalCostKhr, @reason, @userId, @userName, CURRENT_TIMESTAMP,
                (SELECT id FROM product_batches WHERE variant_product_id=@productId AND batch_key=@batchKey))`,
        params: { productId: destinationProductId, productName: destination.name, branchId, branchName: branch?.name || null, quantity, ...moveCost, reason, userId: user?.id ?? null, userName: actorSnapshot(user), batchKey: receipt.batchKey },
      },
      mark,
    ]), 'once')
    atomicMark.committed()
  } catch (err) {
    const stockGuard = productStockGuardError(err)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (isReceivingBranchError(err)) return c.json(RECEIVING_BRANCH_INACTIVE, 409)
    if (isBranchRedirectGuardError(err)) return c.json(await branchRedirectGuardRefusal(db, addressedBranchId, () => branchRedirectTarget(c)), 409)
    if (isStockRemovalConflict(err)) {
      return c.json({ ...STOCK_REMOVAL_CONFLICT, error: 'The stock changed while it was being moved. Nothing was moved; refresh and try again.' }, 409)
    }
    const transactionRefusal = stockTransactionRefusal(err)
    if (transactionRefusal) return c.json(transactionRefusal, 503)
    return c.json({ error: err instanceof Error ? err.message : 'Failed to move stock' }, 400)
  }

  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'move', 'stock', sourceProductId, { toProductId: destinationProductId, quantity, branchId, reason })
  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update' }))
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'move_row' }))
  // See the matching note in /adjust above -- same missing-`success`-field bug.
  return c.json(answer)
  }, { requireReceipt: true })
})

// ---- RFID: functional stubs -- no reader hardware to talk to from a Worker ----

// Part 553: the Stock Change ledger's two per-row write actions (the Products
// page ledger's row context menu). Both are gated exactly like /adjust --
// Full Access to Inventory, no review-tier queue -- since they mutate stock
// or the movement record. Revert lives in lib/stockRevert.ts (pure, driven by
// test-stock-revert-pure.cjs); this handler is the thin auth + audit wrapper.
app.post('/movements/:id/revert', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'inventory', 'adjust') !== 'full') {
    return c.json({ error: 'Reverting a stock movement requires Full Access to Inventory.', code: 'revert_forbidden' }, 403)
  }
  const id = Number.parseInt(String(c.req.param('id') || ''), 10)
  if (!Number.isFinite(id) || id <= 0) return c.json({ error: 'Invalid movement id' }, 400)
  const db = getDb(c.env)
  const mv = await db.prepare(`
    SELECT id, product_id, product_name, branch_id, branch_name, movement_type, quantity,
      unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, reference_id, batch_id, user_id,
      ${(await import('../lib/stockSetClosesIssue')).plainSetCountOf('inventory_movements')} AS set_count
    FROM inventory_movements WHERE id = @id
  `).get<RevertMovementRow>({ id })
  if (!mv) return c.json({ error: 'Stock movement not found', code: 'movement_not_found' }, 404)
  let result: Awaited<ReturnType<typeof applyMovementRevert>>
  try {
    result = await applyMovementRevert(db, mv, { userId: user?.id ?? null, userName: actorSnapshot(user) }, () => branchRedirectTarget(c), true)
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    const refusal = branchEffectRefusal(error)
    if (refusal) return c.json(refusal, 409)
    if (isBranchRedirectGuardError(error)) return c.json(await branchRedirectGuardRefusal(db, Number(mv.branch_id), () => branchRedirectTarget(c)), 409)
    throw error
  }
  if (!result.ok) return c.json({ error: result.error, code: result.code, ...(result.params ? { params: result.params } : {}), ...(result.refusal ?? {}) }, result.status)
  const productId = Number(mv.product_id) || 0
  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'stock_revert', 'product', productId || null, {
    movementId: id, movementType: mv.movement_type, revertType: result.revertType, quantity: result.quantity,
    branchId: Number(mv.branch_id) || null, batchId: mv.batch_id ?? null,
  })
  // A Revert that took a plain Set's count back or restored it moves the board of the branch of THAT count (the Set's own session), as well as the Issues sets.
  const counted = result as { countChanged?: boolean; countBranch?: number | null }
  await (counted.countChanged ? bumpVersions(c.env, ['products', 'inventory_checks', icTasksNamespace(counted.countBranch ?? mv.branch_id ?? 0)]) : bumpVersion(c.env, 'products'))
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update', id: productId }))
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'adjust', id: productId }))
  return c.json({ success: true, revertType: result.revertType, quantity: result.quantity, productId, movementId: id })
})

// N6: edit a saved stock-in line (quantity, unit cost, supplier, received
// date) in one guarded, idempotent, undoable batch. The permission checks
// (Full inventory adjust; cost-entry for a cost) live in the writer so the
// history replay enforces the same ones.
app.post('/stock-in-lines/:movementId/edit', async (c) => {
  const movementId = Number.parseInt(String(c.req.param('movementId') || ''), 10)
  const body = await c.req.json<Record<string, unknown>>().catch(() => null)
  if (!body || typeof body !== 'object' || Array.isArray(body)) return c.json({ error: 'A JSON body is required.', code: 'invalid_request' }, 400)
  dropUnseenBlankSupplier(body, c.get('user'))
  const { announceStockInLineEdit, applyStockInLineEdit, bumpStockInLineEdit } = await import('../lib/stockInLineEdit')
  const result = await applyStockInLineEdit(getDb(c.env), c.get('user'), movementId, body, () => branchRedirectTarget(c))
  if (result.status === 200 && !result.body.unchanged && !result.body.replayed) {
    await bumpStockInLineEdit(c.env)
    c.executionCtx.waitUntil(announceStockInLineEdit(c.env))
  }
  return c.json(result.body, result.status as 200)
})

app.patch('/movements/:id/reason', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'inventory', 'adjust') !== 'full') {
    return c.json({ error: 'Editing a stock movement requires Full Access to Inventory.' }, 403)
  }
  const id = Number.parseInt(String(c.req.param('id') || ''), 10)
  if (!Number.isFinite(id) || id <= 0) return c.json({ error: 'Invalid movement id' }, 400)
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const reason = body.reason != null ? String(body.reason).trim() : ''
  if (!reason) return c.json({ error: 'A reason is required' }, 400)
  // Same cap, same measure and same code as the wires that WROTE the reason
  // (lib/stockReason.ts), so the editor can always save back what they stored.
  if (stockReasonTooLong(reason)) return c.json({ error: `Reason is too long (max ${STOCK_REASON_MAX_LENGTH} characters)`, code: 'reason_too_long' }, 400)
  const db = getDb(c.env)
  const mv = await db.prepare('SELECT id, product_id, movement_type, reason FROM inventory_movements WHERE id = @id')
    .get<{ id: number; product_id: number; movement_type: string; reason: string | null }>({ id })
  if (!mv) return c.json({ error: 'Stock movement not found' }, 404)
  if (movementReasonLocked(mv)) return c.json({ error: 'The app finds this change by its reason, so the reason cannot be edited. Nothing was changed.', code: 'movement_reason_locked' }, 409)
  await runOrdinaryBusinessWrite(db, 'UPDATE inventory_movements SET reason = @reason WHERE id = @id', { id, reason })
  const productId = Number(mv.product_id) || 0
  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'stock_movement_reason_edit', 'product', productId || null, {
    movementId: id, from: mv.reason ?? null, to: reason,
  })
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'adjust', id: productId }))
  return c.json({ success: true, id, reason })
})

// ---- P3-L6: tagged (held, non-sellable) stock rows --------------------
//
// The Products page shows held units as their own child row inside the
// product group -- one row per (product, tag, branch), qty =
// SUM(quantity_remaining). The row is DELIBERATELY not part of the group's
// sellable rows: it is never in branch_stock, never in the POS/product
// pickers, and never inside the group's stock total. Reading it through its
// own endpoint (rather than folding it into the products list) is what makes
// that exclusion structural instead of a filter somebody can forget.
app.get('/tagged-lots', async (c) => {
  const ids = String(c.req.query('productIds') || c.req.query('productId') || '')
    .split(',')
    .map((part) => Number.parseInt(part.trim(), 10))
    .filter((id) => Number.isSafeInteger(id) && id > 0)
  if (!ids.length) return c.json({ items: [] })
  // The 500 cap here is a sanity ceiling on the request, not what keeps D1
  // happy -- a server page (up to 100 products) plus pinned recently-edited
  // rows routinely asks for just over 100 ids, past D1's 100-bound-parameter
  // limit (lib/sqlBinding.ts). readTaggedLotGroups is the one that actually
  // stays inside that limit: it chunks the IN(...) list itself, so this
  // route never needs to.
  const items = await readTaggedLotGroups(getDb(c.env), ids.slice(0, 500))
  return c.json({ items })
})

// The two row actions. Both take the SAME (product, branch, tag, quantity)
// shape, both allocate oldest-held-first across that tag's open lots, and
// both refuse outright when the held quantity no longer covers the request
// -- a stale page must not partially apply. Gated exactly like /adjust: this
// is a stock write.
//
// SCAN1 STK-D: a client_request_id makes a Restore / Dispose whose reply was
// lost replay instead of posting twice -- the same per-line receipt guard
// POST /adjust uses (kind 'adjust'; the action is part of the fingerprint, so
// one id cannot be a Restore once and a Dispose the next). The kernel's one
// batch carries the write mark, so the in-batch held-lot guard's 409 releases
// the claim and the same id can be retried.
async function runTaggedLotAction(c: InventoryContext, action: 'dispose' | 'restore') {
  return runTaggedLotActionBody(c, action, (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>)
}

// The stock session calls this too (routes/stockInCommit.ts): a Set that changes the held figure.
export async function runTaggedLotActionBody(c: InventoryContext, action: 'dispose' | 'restore', body: Record<string, unknown>, beforeSet = false) {
  const user = c.get('user')
  if (getActionTier(user, 'inventory', 'adjust') !== 'full') {
    return c.json({ error: 'Changing tagged stock requires Full Access to Inventory.' }, 403)
  }
  // N13: same rule as POST /adjust -- the frontend always mints one (damagedLotsTransport).
  if (stockMutationRequestIdMissing(body)) return c.json(STOCK_MUTATION_REQUEST_ID_REQUIRED, 400)
  // A Set's damaged step is held as the Set is, so nothing of the item moves while its count waits. A saved step still gets its saved answer.
  if (beforeSet) {
    const { scopedSetHeld, FIX_STOCK_COUNT_PENDING } = await import('../lib/inventoryCheckFixStock')
    if (await scopedSetHeld(c.env, getDb(c.env), { productId: Number(body.productId), branchId: Number(body.branchId), alsoBranchId: branchRedirectTarget(c) })
      && !await stockMutationWasWritten(getDb(c.env), user?.id, body)) return c.json(FIX_STOCK_COUNT_PENDING, 409)
  }
  return withStockMutationReceipt(
    () => getDb(c.env),
    user?.id ?? null,
    'adjust',
    { ...body, taggedLotAction: action },
    (value, status) => c.json(value as never, status as never),
    async (_markWritten, atomicMark) => {
      try { return await runTaggedLotActionKernel(c, action, body, atomicMark) } catch (error) {
        const transactionRefusal = stockTransactionRefusal(error)
        if (transactionRefusal) return c.json(transactionRefusal, 503)
        const stockGuard = productStockGuardError(error)
        if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
        const refusal = branchEffectRefusal(error)
        if (refusal) return c.json(refusal, 409)
        throw error
      }
    },
  )
}

async function runTaggedLotActionKernel(c: InventoryContext, action: 'dispose' | 'restore', body: Record<string, unknown>, atomicMark: StockMutationAtomicMark) {
  const user = c.get('user')
  const productId = Number.parseInt(String(body.productId ?? ''), 10)
  const branchId = Number.parseInt(String(body.branchId ?? ''), 10)
  const quantity = Number(body.quantity)
  const reason = body.reason != null ? String(body.reason).trim() || null : null
  const tagResult = parseStockConditionTag(body.conditionTag ?? body.condition_tag)
  if (!tagResult.ok) return c.json({ error: tagResult.error }, 400)
  if (!tagResult.tag) return c.json({ error: 'A condition tag is required' }, 400)
  if (!Number.isSafeInteger(productId) || productId <= 0) return c.json({ error: 'Missing required fields' }, 400)
  if (!Number.isSafeInteger(branchId) || branchId <= 0) return c.json({ error: 'A branch is required' }, 400)
  if (!Number.isFinite(quantity) || quantity <= 0) return c.json({ error: 'Quantity must be a positive number' }, 400)
  // Same mandatory-cause rule POST /adjust enforces. Disposed goods are always broken, so a disposal asks only the Note; a restore puts sellable stock back.
  const rule = action === 'dispose' ? await askStockCorrection(getDb(c.env), user, { before: quantity, after: 0, reason, fixedKind: 'broken' }) : null
  if (rule && !rule.ok) return c.json(rule.body, rule.status)
  if (!reason) return c.json({ error: 'A reason is required for stock adjustments' }, 400)

  const db = getDb(c.env)
  const product = await db.prepare('SELECT id, name FROM products WHERE id = @id').get<{ id: number; name: string }>({ id: productId })
  if (!product) return c.json({ error: 'Product not found' }, 404)
  // The held lots stay the record of the branch they were held at; the units a Restore puts back on sale and the
  // movement of either action land on the active branch the operator confirmed once that branch is disabled.
  const { landing, branch } = await requestBranchLanding(db, branchId, () => branchRedirectTarget(c))

  const lots = await readOpenTaggedLots(db, { productId, branchId, tag: tagResult.tag })
  const { takes, uncovered } = allocateTaggedLots(lots, quantity)
  if (uncovered > 0) {
    const held = lots.reduce((sum, lot) => sum + (Number(lot.quantity_remaining) || 0), 0)
    return c.json({ error: `Only ${held} ${tagResult.tag} unit(s) are held at ${branch?.name || 'this branch'}, ${quantity} requested.` }, 400)
  }

  const landingTakes = landing.redirected && action === 'restore'
    ? await Promise.all(takes.map(async (take) => ({ ...take, batchId: take.batchId == null ? null : Number(await landingLotId(db, landing, take.batchId)) })))
    : takes
  const change = {
    productId,
    productName: product.name,
    branchId: landing.effectBranchId,
    branchName: branch?.name || null,
    tag: tagResult.tag,
    takes: landingTakes,
    reason,
    actor: { userId: user?.id ?? null, userName: actorSnapshot(user) },
  }
  try {
    await executeStockMutationBatch(db, addressedStatements(landing, [
      ...(action === 'dispose' ? planDisposeTagged(change) : planRestoreTagged(change)),
    ]), atomicMark)
  } catch (error) {
    if (stockTransactionRefusal(error) || error instanceof StockMutationBudgetError) throw error
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof RangeError) return c.json({ error: 'Movement cost is out of range' }, 400)
    if (isBranchRedirectGuardError(error)) return c.json(await branchRedirectGuardRefusal(db, branchId, () => branchRedirectTarget(c)), 409)
    // The in-batch held-lot guard refused: a concurrent sale or action took
    // these units after they were read. Nothing was written.
    if (isTaggedLotConflict(error)) {
      return c.json({ error: 'The held stock changed while this was being saved. Nothing was changed; refresh and try again.', code: TAGGED_LOT_CONFLICT_CODE }, 409)
    }
    return c.json({ error: error instanceof Error ? error.message : 'Failed to change tagged stock' }, 400)
  }
  await audit(c.env, user?.id ?? null, actorSnapshot(user), action === 'dispose' ? 'stock_tagged_dispose' : 'stock_tagged_restore', 'product', productId, {
    branchId: landing.effectBranchId, conditionTag: tagResult.tag, quantity, reason, lotIds: takes.map((take) => take.lotId),
    ...(landing.redirected ? { addressedBranchId: branchId } : {}),
  })
  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update', id: productId }))
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'adjust', id: productId }))
  return c.json({ success: true, productId, branchId: landing.effectBranchId, conditionTag: tagResult.tag, quantity })
}

app.post('/tagged-lots/dispose', (c) => runTaggedLotAction(c, 'dispose'))
app.post('/tagged-lots/restore', (c) => runTaggedLotAction(c, 'restore'))

app.get('/rfid/status', (c) => c.json({ connected: false, status: 'unconfigured', readers: [] }))
app.get('/rfid/tags/search', (c) => c.json({ items: [], total: 0, page: 1, pageSize: 20 }))
app.post('/rfid/tags', (c) => c.json({ error: 'No RFID reader is connected to this Cloudflare Worker.' }, 501))
app.post('/rfid/sessions', (c) => c.json({ error: 'No RFID reader is connected to this Cloudflare Worker.' }, 501))
app.post('/rfid/sessions/:id/events', (c) => c.json({ error: 'No RFID reader is connected to this Cloudflare Worker.' }, 501))
app.get('/rfid/sessions/:id/review', (c) => c.json({ sessionId: c.req.param('id'), items: [], unknown: [], duplicates: [] }))
app.post('/rfid/sessions/:id/apply', (c) => c.json({ error: 'No RFID reader is connected to this Cloudflare Worker.' }, 501))

export default app
