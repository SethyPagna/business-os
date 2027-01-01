import { executeStockTransaction, PRICE_NEEDS_OK, stockTransactionStatementCount, stoppedForPrice } from '../lib/stockTransaction'
import { loyaltyAccrualSql, loyaltyPointsEnabled as isLoyaltyEnabled } from '../lib/loyaltyEligibility'
import { checkPointsDiscount } from '../lib/pointsRedemptionRule'
import { askForDiscount, checkEditedDiscount, checkSaleDiscount, discountApprovers, discountedLines, discountRequestForTill, discountUsedStatement, endDiscountRequest, oldSaleDiscountLines, oldSaleLineKey, ownDiscountRequest, readDiscountAsk, recordedDiscountLines, waitingDiscounts } from '../lib/discountApproval'
import { confirmByAdmin } from '../lib/destructiveStepUp'
import { productStockGuardAnswer, productStockGuardError } from '../lib/productStockGuard'
import { executeGoodsMove, goodsOrigins, movementsIn, productListVersions, strandedDateRefusal, type ProductNotes } from '../lib/removedProducts'
import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { acquisitionCostResponses, canViewAcquisitionCosts } from '../lib/acquisitionCostAccess'
import { broadcast } from '../durable-objects/broadcastHub'
import { getDb } from '../lib/db'
import { ordinaryBusinessMaintenanceGuard, runOrdinaryBusinessWrite } from '../lib/businessMaintenanceGuard'
import { hasColumn, tableColumnSet } from '../lib/schemaProbe'
import { capturedPricingMetadata, capturePricingProduct, capturePricingRule, evaluateCapturedPricingPool, LIVE_RULES_SQL, liveRulesSince, MAX_PRICING_RULES, materializeCapturedPricingRow, parseSaleItemPricing, pricingRowsStatements, pricingSourceGuard, classifyPricingSourceConflict, SALE_STOCK_CHANGED_CODE, SALE_STOCK_CHANGED_ERROR, serializeSaleItemPricing, validateCapturedSaleBasket, SaleDiscountRefusedError, SaleItemPricingError, type CapturedPricingLine, type CapturedPricingPool, type ExactLinePricing, type PricingSource } from '../lib/saleItemPricing'
import { planHistoricalSaleLine, recordedHistoricalLineTotal, HistoricalSalePricingError } from '../lib/historicalSalePricing'
import { normalizePromotionRule } from '../lib/promotionRules'
import { resolveProductMergeLineage, ProductMergeLineageError, findSaleItemsRequiringIdentityReview } from '../lib/productMergeLineage'
import { chunkForBinding, selectInChunks } from '../lib/sqlBinding'
import { chunkRowsByJsonBytes, expandStoredSaleResponse, newPackTable, PACK_ABOVE_BYTES, PACK_IMAGES_ABOVE_BYTES, PACK_RESPONSE_ABOVE_BYTES, packedItemsCondition, packSnapshotField, packsOf, utf8Bytes } from '../lib/saleItemPricing'
import { requireAuth, type SessionUser } from '../lib/auth'
import { canonicalOfflineSaleOwner, offlineSaleOwnerError, offlineSaleOwnerMismatch } from '../lib/offlineSaleOwnership'
import { audit, buildAuditStatement } from '../lib/audit'
import { hasAnyPermission, getActionTier, isAdminControlUser } from '../lib/permissions'

// Sales is a VIEW_TIER section (Part 557 slice 2): a 'view' grant can READ
// every sales list/stat/report but perform no writes. Reads use this
// (effective view != none = view OR full); writes use action-specific Full
// gates. The action form honours an explicit 'sales:view': false the same way
// routes/reports.ts, batches.ts and products.ts already do (ff4bee06e), so
// hiding Sales hides it on every read surface, not only on Reports.
function canReadSales(user: SessionUser): boolean {
  return getActionTier(user, 'sales', 'view') !== 'none'
}
import { assertUpdatedAtMatch, getExpectedUpdatedAt, writeConflictResponse, WriteConflictError } from '../lib/conflictControl'
import { bumpVersion, bumpVersions, cachedJsonResponse, getVersionsWithFallback } from '../lib/cache'
import { cacheIdentity } from '../lib/cache'
import { cachedPhoneJson, phoneCacheVariant } from '../lib/phoneCache'
import { phoneSearchAccessOf } from '../lib/phoneAccess'
import { customerNameLookupSql, customerPhoneLookupSql, fullPhoneColumnClause, hasDigit, phoneProbeOf, RESTRICTED_HAYSTACK, restrictedColumnSql, restrictedHaystackParts, restrictedSearchScope, restrictedWordHaystacks, type PhoneSearchAccess } from '../lib/phoneSearchGuard'
import { isMaskedPhoneInputError, resolvePhoneInput, storedPhonesOf } from '../lib/phoneWriteGuard'
// The POS payment-method field is free text (a datalist, not a select), so a
// sale can introduce a method Settings has never heard of. See
// lib/paymentMethodRegistry.ts for why the merge is server-side and shared by
// every sale writer rather than done in the POS component.
import { isCashPaymentMethod, mergePaymentMethods, parseConfiguredMethods, parsePaymentMethodKinds, PAYMENT_METHOD_KINDS_SETTING, saleMethodsUsed } from '../lib/paymentMethodRegistry'
import { planSaleSettlement, SettlementValidationError } from '../lib/paymentSettlement'
import { cashTakenNow } from '../lib/cashShiftRule'
import { cashShiftRefusal, currentShiftProbeSql, noShiftOpen, parseShiftProbe, recordedTenderRows, settlementCashTaken, SHIFT_PROBE_KEY } from '../lib/shiftCurrentProbe'
// Sales are Shop-only. The same predicate runs in the UI and here where an
// offline replay, direct API caller, or stale client cannot bypass it.
import {
  BRANCH_NOT_SELLABLE_CODE, BRANCH_NOT_SELLABLE_ERROR, SALE_BRANCH_MISMATCH_CODE, SALE_BRANCH_MISMATCH_ERROR,
  SALE_IDENTITY_CONFLICT_CODE, SALE_IDENTITY_CONFLICT_ERROR, UNRECORDED_STOCK_LINE_CODE, UNRECORDED_STOCK_LINE_ERROR,
  firstUnsellableBranch, sellingBranchConditionSql, sellingBranchGuardStatement,
} from '../lib/branchRoleGuards'
import { branchCanSell } from '../lib/branchRoles'
import {
  BranchEffectResolver, branchEffectRefusal, branchRedirectTarget, effectGuardStatement, foldedLotSurvivors, readBranchDirectory, redirectSaleLine, redirectStockItems,
} from '../lib/branchEffect'
import {
  SALE_SETTLEMENT_ACTION_KIND,
  buildSaleSettlementAfterState,
  readSaleSettlementState,
  saleSettlementRecordEvent,
  saleMutationGuard,
  saleSettlementStateStatements,
  type SaleSettlementSnapshot,
} from '../lib/saleSettlementAction'
import { assertSaleRecordBatchBounds, buildSaleRecordEventsInsert, SALE_STATUS_BATCH_MAX_STATEMENTS } from '../lib/saleRecordEvents'
import { getCustomerSalesTotals, getDeliveryContactTotals, getSalesDayReport, getSalesPeriodSeries, returnSaleCancelledSql, saleStatusExpr, whereActiveSales } from '../lib/salesAnalytics'
import { exportProductSplitFromSnapshot, exportStatusSplitFromSnapshot, readSalesReportSnapshot, readSalesHeaderTotals, salesListFilterReportScope, salesTotalsFromSnapshot, paymentMethodBreakdownFromSnapshot, removalLossesFor, withRemovalLosses, type SalesHeaderTotals } from '../lib/salesAnalytics'
import { readStoredSalesHeaderTotals } from '../lib/salesDailyHeaderReader'
import { ReportExactDecimal, ReportMoneyPrecisionError, REPORT_MONEY_MAX_ROWS, REPORT_MONEY_PAGE_SIZE } from '../lib/reportMoneyPrecision'
import { allocateAcrossLots, decrementBatchStockStrictStatement, readFifoLotAvailabilityForCart, type FifoLotTake } from '../lib/productBatches'
// S4-24b: adding lines to an EXISTING sale. The rules (which statuses accept
// a line, how much stock moves, which lots, what happens to the totals) are
// all in this one pure module so a test can drive them directly -- see
// POST /:id/items below and scripts/test-sale-add-items-pure.cjs.
import {
  allocateNewSaleLines,
  planUnlottedSaleLineGuards,
  buildOperationAllocationStatements,
  guardSaleLineAddition,
  planSaleLineAddition,
  captureSaleLineKhrSnapshot,
  saleLineKhrSnapshotStatements,
  resolveExplicitSaleLineBatches,
  saleMoneyUpdateStatement,
  saleStatusDeductsStock,
} from '../lib/saleLineAddition'
import { moveStatusWithTotal } from '../lib/saleStatusAfterEdit'
// S4-30: amending a recorded sale, as an append-only ledger. Same discipline
// as S4-24b above -- every rule about who may amend, for how long, what moves
// stock, and what happens to the money lives in the pure module, and this file
// is the I/O around it. See scripts/test-sale-amendments-pure.cjs.
import {
  AMENDMENT_WINDOW_SETTING_KEY,
  AllocationShortfallError,
  amendmentEntryStatement,
  guardDeliveryAddition,
  guardDeliveryActualCostAmendment,
  guardDeliveryFeeAmendment,
  guardSaleAmendment,
  planDeliveryFeeChange,
  planDeliveryAddition,
  planDeliveryActualCostChange,
  planLineQuantityDecrease,
  planLineQuantityIncrease,
  recomputeSaleMoneyAfterAmendment,
  resolveAmendedTaxUsd,
  resolveAmendmentWindowMinutes,
  resolveTaxSettings,
  saleAmendmentMovesStock,
  saleSkipsStock,
  saleTaxUpdateStatement,
  summarizeAmendments,
  taxableBaseUsd,
  TAX_ENABLED_SETTING_KEY,
  TAX_RATE_SETTING_KEY,
  type AmendableSaleRow,
  type AmendmentPlan,
  type AmendedTaxResult,
  type LedgerRow,
  type LineAllocation,
  type TaxSettings,
} from '../lib/saleAmendments'
import { DELIVERY_AMOUNT_ERROR_MESSAGES, deliveryAmountChanged, parseDeliveryAmountUsd } from '../lib/deliveryAmounts'
import { buildDeliveryContactExistsGuard, DELIVERY_CONTACT_MISSING_CODE, isDeliveryContactMissingError } from '../lib/contactDeleteGuard'
import { applySaleBulkStatus, bulkAssertion, announceBulkStatus, bumpBulkStatus, SaleBulkError, saleRevisionGuard } from '../lib/saleBulkStatus'
import { announceSaleBulkUpdate, applySaleBulkUpdate, bumpSaleBulkUpdate } from '../lib/saleBulkUpdate'
import { prepareCustomerAssignments, preparePointsRedemption, isLoyaltyAssignmentError, LOYALTY_REASSIGNMENT_CODE, LOYALTY_REASSIGNMENT_MESSAGE } from '../lib/saleCustomerAssignmentGuard'
import {
  buildSaleRecords,
  buildSaleRecordsCountSql,
  saleRecordsCountBinds,
  type SaleRecordReturnAuditRow,
  type SaleRecordReturnBulkEventRow,
  type SaleRecordReturnRow,
  SALE_RECORDS_COUNT_BINDS_PER_ID,
  SALE_RECORDS_SELF_COUNT,
  type SaleRecordAuditRow,
  type SaleRecordBulkRow,
  type SaleRecordBulkReplayRow,
  type SaleRecordLedgerRow,
  type SaleRecordMutationRow,
  type SaleRecordMutationReplayRow,
  type SaleRecordSaleRow,
  type SaleRecordEventRow,
  type SaleRecordChange,
} from '../lib/saleRecords'
import { CREATABLE_SALE_STATUSES, VALID_SALE_STATUSES, STOCK_DEDUCTED_STATUSES, RETURN_STATUSES, SALE_RETURN_EVIDENCE_SQL, SALE_STATE_SET_SQL, requestedSaleState, sameSaleState, saleStateParams, saleStatusFilterSql, saleStatusWord } from '../lib/salesStatus'
import { returnDebtLoweredSql } from '../lib/returnRefundSplit'
import { paymentCoversSaleTotal, recordedSaleOutstandingUsd, resolvePaidSaleStatus, RIEL_CASH_NOT_HUNDREDS, rielCashAmountValid, rielCashRowRefused, saleReadsNotPaid, saleStoredState, statusChangeNeedsPayment, sumRefundsUsd, type RecordedSaleMoney } from '../lib/saleStatusResolution'
import { DAMAGE_OUT_MOVEMENT } from '../lib/returnsStock'
import {
  CANCEL_REASONS,
  allocateReturnedQuantities,
  cancelReasonLabel,
  heldQuantity,
  guardSaleStatusTransition,
  normalizeCancelReason,
  planSaleStockTransition,
  DAMAGED_STOCK_NO_ROOM,
  SKIP_STOCK_RETIRED,
  skipStockRefused,
  soldDamagedLotRefusal,
  soldDamagedLotStatements,
  isStatusUndo,
  returnedToDateSql,
  noteReplacedByLastStatusChange,
  statusNoteState,
  typedStatusNote,
  type CancelReason,
  type SaleItemAllocation,
  type SoldDamagedLotMove,
  addImportedReturnedQuantities,
  importedReturnedQuantitySql,
} from '../lib/saleTransitions'
import { buildLikeAliasClause, tokenizeSearchTermGroups, normalizeSearchText } from '../lib/searchMatch'
import { computeSaleTotals, round2, newSaleMoney4, assertCanonicalSaleChildren } from '../lib/saleTotals'
import { multiplyMoney4, divideMoney4, sumMoney4, subtractMoney4, subtractDecimalSum, sellingPriceCeilCent, MoneyPrecisionError } from '../lib/moneyPrecision'
import { canonicalMoney4, SaleMoneyContractError, hasRecordedSaleMoneyPrecision } from '../lib/saleMoneyPrecision'
import { quoteSaleMutationHeader, compareSaleHeaderQuote, SaleHeaderQuoteError } from '../lib/saleMutationHeaderQuote'
import { planNativeSaleChange, NativeSaleChangeValidationError } from '../lib/nativeSaleChange'
import { normalizeClientReceiptNumber, uniqueBusinessDateTimeNumber } from '../lib/receiptNumber'
import { resolveClientCreatedAt } from '../lib/clientTimestamp'
import { localRangeClockError, isLocalRangeClock, businessToday, localDateAtOrAfter, localDateAtOrBefore, localDateRangeClause, localTimeRangeClause } from '../lib/businessDateWindow'
import { getPlanLimits } from '../lib/planTier'
import { resolveDailyReportRange } from '../lib/dailyReportRange'
import { continuousReadWindowSql, parseContinuousReadWindow, walksByIdThroughTable } from '../lib/continuousReadWindow'
import { formatSaleStatusTelegramLines, formatSaleTelegramLines, sendTelegramEvent } from '../lib/telegram'
import { recordStockCrossings, type StockSaleLine } from '../lib/stockCrossingAlert'
import { contactDisplayAddress, deliveryDisplayAddress } from '../lib/contactOptions'
import { buildSaleCreationSnapshot, SaleCreationSnapshotError, savedWithoutOpenShift } from '../lib/saleCreationSnapshot'
import type { Env } from '../index'
import { COURIER_COST_KEYS, costViewProfit } from '../lib/reportProfitView'
import { canViewCourierCost, courierCostResponses, redactAmendmentEntries, redactSaleRecords } from '../lib/courierCostAccess'
import { actorId, actorSnapshot } from '../lib/actorSnapshot'
import { ANONYMOUS_CUSTOMER_ERROR_CODE, ANONYMOUS_CUSTOMER_MUTATION_ERROR, isAnonymousCustomer } from '../lib/anonymousCustomer'
import { authoredFailureMessage, unexpectedFailureBody } from '../lib/failureText'
import { schemaObjectPresent, type SchemaObject } from '../lib/schemaObjectProbe'

// Historical label (owner rule: old records are never relabelled): the row's own branch-name snapshot
// when it has a non-blank one, else the live directory name. The SAME expression as
// branchHistoryNameSql in lib/stockInSessionsQuery.ts; test-cutover-ld-historical-readers-native.cjs pins every copy.
const branchHistoryNameSql = (snapshot: string, fallback: string): string =>
  `CASE WHEN trim(COALESCE(${snapshot},''),char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))<>'' THEN ${snapshot} ELSE ${fallback} END`

const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()
// Every sale writer's refusal of a branch that is not an active selling branch. Role-neutral (no Shop/Warehouse: the
// branches are Old Shop and LC Store after the cutover) and coded, so the client restates it from the pack key
// branch_not_sellable. The English is that key's, word for word.
const NOT_SELLING_BRANCH_BODY = { error: BRANCH_NOT_SELLABLE_ERROR, code: BRANCH_NOT_SELLABLE_CODE } as const
const SALE_BRANCH_MISMATCH_BODY = { error: SALE_BRANCH_MISMATCH_ERROR, code: SALE_BRANCH_MISMATCH_CODE } as const
// POST / re-mints a receipt number this many times after losing an in-batch
// receipt race before answering receipt_number_conflict. Each retry re-runs
// the whole atomic batch, so the bound caps the write cost of a burst.
const RECEIPT_NUMBER_RETRY_LIMIT = 3

async function saleAllowsPaymentCorrection(db: ReturnType<typeof getDb>, saleId: number): Promise<boolean> {
  const latest = await db.prepare(`
    SELECT action, details FROM audit_logs
    WHERE (entity='sale' OR table_name='sale')
      AND CAST(COALESCE(entity_id,record_id) AS TEXT)=CAST(@saleId AS TEXT)
      AND (
        action='sale_settlement'
        OR action='sale_payment_correction_opened'
        OR (
          action='update'
          AND json_valid(details)=1
          AND json_extract(details,'$.newStatus')='awaiting_payment'
          AND json_extract(details,'$.oldStatus') IN ('completed','awaiting_delivery')
        )
      )
    ORDER BY id DESC LIMIT 1
  `).get<{ action: string; details: string | null }>({ saleId: String(saleId) })
  return latest?.action === 'update' || latest?.action === 'sale_payment_correction_opened'
}
app.use('*', requireAuth)
app.use('*', acquisitionCostResponses)
app.use('*', courierCostResponses)

const SALES_READ_CACHE_TTL_SECONDS = 20

/**
 * Fold the methods a sale actually used back into `pos_payment_methods`.
 *
 * The ONE I/O wrapper around lib/paymentMethodRegistry -- every sale writer in
 * this file calls this, so a method typed at the till, a method chosen when a
 * credit sale is finally settled, and a method that arrives on an imported row
 * all reach the configured list by the same route.
 *
 * Three properties this deliberately has:
 *
 * - It NEVER fails the caller. A sale that is already committed must not be
 *   reported as failed because a settings row would not write, so every error
 *   is swallowed and logged. Callers await it before responding, so the
 *   version bump that follows a real addition lands before the response.
 * - It reads and re-writes the whole array rather than appending, because the
 *   setting IS a JSON array; `mergePaymentMethods` keeps the existing order
 *   and the operator's own capitalisation, so a concurrent Settings edit can
 *   only ever lose the append, never reorder or rename what the operator set.
 * - It writes NOTHING when nothing is new. This runs on every checkout; the
 *   common case (a known method) must not produce a settings write, or
 *   `settings.updated_at` would change on every sale and defeat the
 *   /settings/meta polling that the whole app's refresh cadence is built on.
 */
async function registerUsedPaymentMethods(env: Env, sale: { payment_method?: unknown; payment_details?: unknown }): Promise<string[]> {
  const used = saleMethodsUsed(sale)
  if (!used.length) return []
  try {
    const db = getDb(env)
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'pos_payment_methods'").get<{ value: string }>()
    const configured = parseConfiguredMethods(row?.value)
    const merged = mergePaymentMethods(configured, used)
    if (!merged.changed) return []
    await runOrdinaryBusinessWrite(db,
      `INSERT INTO settings (key, value, updated_at) VALUES ('pos_payment_methods', @value, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`,
      { value: JSON.stringify(merged.methods) })
    return merged.added
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) throw stockGuard
    console.error('[payment-methods] could not register methods used on a sale', error)
    return []
  }
}

async function getSalesReadCacheVersion(env: Env): Promise<string> {
  // The list/search payload also exposes current customer membership data and
  // current product barcode/category data, while refund totals come from
  // returns. Fold each low-cardinality KV version into one Cache API key so a
  // write to any dependency makes the old response unreachable immediately.
  // 'stock': the stats strip's removal loss and profit after losses read the stock movements a Set writes; a narrow Set (stock_bump_narrow) bumps 'stock', not 'products'.
  const namespaces = ['sales', 'returns', 'customers', 'products', 'stock'] as const
  // One KV read per namespace and, for the namespaces KV does not hold, ONE D1 statement for all of them (the same tokens as five single reads, which cost up to five calls).
  const versions = await getVersionsWithFallback(env, namespaces)
  return versions.map((version, index) => `${namespaces[index]}:${version}`).join('|')
}


function appendLocalTimeRange(
  query: Record<string, string>,
  clauses: string[],
  params: Record<string, unknown>,
  timestampColumn: string,
): { startTime: string; endTime: string } | null {
  const startTime = String(query.startTime || '').trim()
  const endTime = String(query.endTime || '').trim()
  if (!isLocalRangeClock(startTime) || !isLocalRangeClock(endTime, true)) return null
  clauses.push(localTimeRangeClause(timestampColumn))
  params.startTime = startTime
  params.endTime = endTime
  return { startTime, endTime }
}

// Valid lifecycle values for sales.sale_status, and which of them hold stock
// deducted, now live in lib/salesStatus.ts -- used by both POST / (initial
// creation) and PATCH /:id/status (later transitions) so the two paths
// can't disagree about what "deducted" means for a given status, and by
// lib/importEngine.ts's sales import so a third copy doesn't drift too.

type SaleItemInput = {
  client_line_key?: string
  pricing_source?: PricingSource
  display_price_mode?: 'selling'|'wholesale'
  pricing_quote?: { gross_usd:number; product_discount_usd:number; manual_discount_usd:number; total_usd:number; total_khr:number }
  selling_price_input_usd?: number
  product_id?: number
  id?: number
  product_name?: string
  name?: string
  quantity: number
  applied_price_usd?: number
  applied_price_khr?: number
  branch_id?: number
  price_mode?: string
  product_discount_type?: string | null
  product_discount_label?: string | null
  product_discount_usd?: number
  product_discount_khr?: number
  // Manual, cashier-entered per-item discount (Tier 2 #1) -- see
  // migration 0007_sale_item_manual_discount.sql for column notes.
  // Reporting-only: applied_price_usd/khr (above) remain the authoritative
  // charged price used in all total calculations, so a client that omits
  // these fields (or sends inconsistent ones) can't corrupt sale totals.
  base_price_usd?: number
  base_price_khr?: number
  manual_discount_type?: string | null
  manual_discount_value?: number
  manual_discount_usd?: number
  manual_discount_khr?: number
  // Set only for products with active batch/expiry tracking (see
  // lib/productBatches.ts) -- the specific lot the cashier picked at
  // checkout. Absent/null for every other product, same as today.
  batch_id?: number | null
  batch_label?: string | null
  batch_expiry_date?: string | null
  // Explicit cashier choice for the branch_stock remainder that has no
  // received-date identity. It is validated below; false/absent keeps FIFO.
  unlotted_stock?: boolean
  // 11.9 (Part 416): set when the cashier picked the DAMAGE source for
  // this line -- the units come out of this damaged_stock_lots row
  // (quantity_remaining), not out of branch/batch stock.
  damaged_lot_id?: number | null
}

/** Do the amounts a page showed for a new line still stand? A wholesale price of 0 is no price, so nothing is sold at it: the prices are reviewed first. */
function quoteStands(line: CapturedPricingLine, quote: SaleItemInput['pricing_quote'], exact: ExactLinePricing): boolean {
  if (line.source === 'wholesale' && !(Number(line.product.wholesale_price_usd) > 0)) return false
  return !!quote && (['gross_usd', 'product_discount_usd', 'manual_discount_usd', 'total_usd', 'total_khr'] as const).every((key) => quote[key] === exact[key])
}

type NormalizedItem = Omit<SaleItemInput, 'branch_id'> & { product_id: number; quantity: number; branch_id: number | null }

// round2 now lives in lib/saleTotals.ts alongside the sale money math that
// depends on it, and is imported above -- one definition, so the route and
// the extracted totals can never round differently. Convention is unchanged:
// currency math stays in plain floats (this schema stores REAL, not
// fixed-point) and is rounded to cents/riel only at display time.

// Idempotency (client_request_id dedupe), same pattern as returns.ts: the
// sales table already has the column + a unique index
// (idx_sales_client_request_unique_pg), and the frontend already sends
// client_request_id on every POS checkout (see saleWriteTransport.ts) to
// guard against a retried submission after a timeout creating a second,
// duplicate sale. Reproduced inline rather than shared, matching returns.ts's
// own reasoning for keeping this as a two-line normalizer per file.
function normalizeClientRequestId(value: unknown): string | null {
  const normalized = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
  if (!normalized) return null
  return normalized.length > 120 ? normalized.slice(0, 120) : normalized
}

const SALE_REFUSAL_COLLAPSE_WINDOW = '-1 day'

// A refused sale (stale client claim) is audited once per account and request
// id: a repeat bumps the count and last-seen time on that row instead of
// writing another, so a looping client cannot grow audit_logs.
async function auditSaleRefusal(
  env: Env, db: ReturnType<typeof getDb>, user: SessionUser | undefined,
  reason: string, clientRequestId: string | null, claimedCreatedAt: string | null,
): Promise<void> {
  const receivedAt = new Date().toISOString()
  try {
    const prior = await db.prepare(`SELECT id FROM audit_logs
      WHERE action = 'sale_refused' AND entity = 'sale_creation' AND user_id IS @user_id
        AND json_extract(details, '$.reason') = @reason AND json_extract(details, '$.client_request_id') IS @client_request_id
        AND created_at >= datetime('now', @window)
      ORDER BY id DESC LIMIT 1`).get<{ id: number }>({
      user_id: user?.id ?? null, reason, client_request_id: clientRequestId, window: SALE_REFUSAL_COLLAPSE_WINDOW,
    })
    if (prior) {
      await db.prepare(`UPDATE audit_logs SET
        details = json_set(details, '$.count', COALESCE(json_extract(details, '$.count'), 1) + 1, '$.last_received_at', @received_at),
        new_value = json_set(details, '$.count', COALESCE(json_extract(details, '$.count'), 1) + 1, '$.last_received_at', @received_at)
        WHERE id = @id`).run({ id: prior.id, received_at: receivedAt })
      return
    }
  } catch (_) {
    // A failed lookup falls through to a plain audit row, as audit() itself never throws.
  }
  await audit(env, user?.id ?? null, actorSnapshot(user), 'sale_refused', 'sale_creation', null, {
    kind: 'sale.creation_refused', reason, client_request_id: clientRequestId,
    claimed_created_at: claimedCreatedAt, received_at: receivedAt, count: 1, last_received_at: receivedAt,
  })
}

async function saleMutationDigest(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function saleMoneySchemaReady(db: ReturnType<typeof getDb>): Promise<boolean> {
  const required = ['money_precision_version','calculated_total_usd','rounding_adjustment_usd']
  // Was three fresh PRAGMA table_info() round trips on every call (and this
  // gates several hot POST/GET routes -- see call sites below); each column
  // set is now memoized per isolate by schemaProbe.ts and the three
  // independent probes are fetched concurrently rather than one after
  // another.
  const [columns, returns, items] = await Promise.all([
    tableColumnSet(db, 'sales'),
    tableColumnSet(db, 'returns'),
    tableColumnSet(db, 'sale_items'),
  ])
  return required.every(name => columns.has(name))
    && ['money_precision_version','calculated_refund_usd','rounding_adjustment_usd'].every(name => returns.has(name))
    && items.has('pricing_snapshot_json')
}

const CANONICAL_SALE_ITEM_KEYS = ['id','sale_id','product_id','product_name','sku','quantity','unit','applied_price_usd','applied_price_khr',
  'cost_price_usd','cost_price_khr','total_usd','total_khr','branch_id','price_mode','product_discount_type',
  'product_discount_label','product_discount_usd','product_discount_khr','base_price_usd','base_price_khr',
  'manual_discount_type','manual_discount_value','manual_discount_usd','manual_discount_khr','batch_id','batch_label','batch_expiry_date','damaged_lot_id','returned_quantity','pricing_snapshot_json'] as const

/** Every line, snapshot included, as ONE SQL value. Only a small basket fits D1's 2,000,000-byte cap (62 lines of a real sale do not);
 * canonicalMutationResponseSql uses it only when the packed form below cannot be proven lossless. */
function canonicalSaleItemsSql() {
  return `(SELECT json_group_array(json_object(${CANONICAL_SALE_ITEM_KEYS.map(key => `'${key}',i.${key}`).join(',')}))
    FROM (SELECT * FROM sale_items WHERE sale_id=s.id ORDER BY id) i)`
}

/** The stored form of a basket's lines. A snapshot embeds the whole pool, so the aggregate of all of them is O(n^2); here each line keeps
 * its own part (line_key, amounts, receipt_allocation) and each pool and the allocation context are written ONCE (saleItemPricing.ts
 * expandStoredSaleResponse rebuilds the wire form byte for byte). Only used when packedItemsCondition proves that is lossless. */
function packedSaleItemsSql() {
  const keys = CANONICAL_SALE_ITEM_KEYS.filter(key => key !== 'pricing_snapshot_json')
  return `(SELECT json_group_array(json_object(${keys.map(key => `'${key}',i.${key}`).join(',')},
      'pricing_snapshot_packed',json_object('line_key',json_extract(i.pricing_snapshot_json,'$.line_key'),'pool_key',json_extract(i.pricing_snapshot_json,'$.pool.pool_key'),
        'amounts',json_extract(i.pricing_snapshot_json,'$.amounts'),'receipt_allocation',json_extract(i.pricing_snapshot_json,'$.receipt_allocation'))))
    FROM (SELECT * FROM sale_items WHERE sale_id=s.id ORDER BY id) i)`
}

function pricingPacksSql() {
  return `json_object('allocation_context',json((SELECT json_extract(pricing_snapshot_json,'$.allocation_context') FROM sale_items WHERE sale_id=s.id ORDER BY id LIMIT 1)),
    'pools',json((SELECT json_group_object(pool_key,json_object('pool',json(pool),'quantities',json(quantities)))
      FROM (SELECT json_extract(pricing_snapshot_json,'$.pool.pool_key') AS pool_key,json_extract(pricing_snapshot_json,'$.pool') AS pool,
        json_extract(pricing_snapshot_json,'$.quantities') AS quantities FROM sale_items WHERE sale_id=s.id GROUP BY 1))))`
}

function canonicalSaleIdentityBindingsSql(){
  return `(SELECT json_group_array(json_object('sale_id',i.sale_id,'sale_item_id',i.id,
    'captured_product_id',json_extract(proof.value,'$.captured_product_id'),'current_product_id',i.product_id))
    FROM sale_items i,json_each(@validatedIdentityBindings) proof
    WHERE i.sale_id=s.id AND i.id=json_extract(proof.value,'$.sale_item_id')
      AND i.sale_id=json_extract(proof.value,'$.sale_id') AND i.product_id=json_extract(proof.value,'$.current_product_id'))`
}

/** Financial snapshot stored inside the mutation transaction, never reconstructed on retry. */
function canonicalMutationResponseSql(responseSql: string): string {
  const fields = ['id','receipt_number','sale_status','updated_at','exchange_rate','subtotal_usd','subtotal_khr',
    'discount_usd','discount_khr','membership_discount_usd','membership_discount_khr','tax_usd','tax_khr',
    'delivery_fee_usd','delivery_fee_khr','delivery_actual_cost_usd','delivery_actual_cost_khr','is_delivery',
    'total_usd','total_khr','amount_paid_usd','amount_paid_khr','change_usd','change_khr','change_is_actual',
    'change_exchange_rate','payment_method','payment_details','payment_currency','money_precision_version',
    'calculated_total_usd','rounding_adjustment_usd']
  const header = fields.map(key => `'${key}',s.${key}`).join(',')
  const bindings = `'pricing_identity_bindings',json(${canonicalSaleIdentityBindingsSql()})`
  return `(SELECT json_set(${responseSql},'$.sale',json(CASE WHEN ${packedItemsCondition()}
      THEN json_object(${header},'items',json(${packedSaleItemsSql()}),'pricing_packs',${pricingPacksSql()},${bindings})
      ELSE json_object(${header},'items',json(${canonicalSaleItemsSql()}),${bindings}) END), '$.moneyPrecisionVersion',s.money_precision_version,
    '$.calculatedTotalUsd',s.calculated_total_usd,'$.roundingAdjustmentUsd',s.rounding_adjustment_usd)
    FROM sales s WHERE s.id=@saleId)`
}

/** A stored mutation response read back for a replay: the packed items are expanded to the wire form the client always received. */
function storedMutationResponse(json: string): Record<string,unknown> {
  return expandStoredSaleResponse(JSON.parse(json) as Record<string,unknown>)
}

async function committedMutationResponse(db: ReturnType<typeof getDb>, operationId: string) {
  const receipt = await db.prepare('SELECT response_json FROM sale_mutation_receipts WHERE id=?').get<{response_json:string}>([operationId])
  if (!receipt) throw new Error('Committed mutation receipt is unavailable; recover using the same request identity.')
  return storedMutationResponse(receipt.response_json)
}

/** The header and every line from one point in time. An ordinary basket is read in the one statement it always was (the lines aggregated by
 * SQL beside the header). A large one (its snapshots total more than PACK_RESPONSE_ABOVE_BYTES) answers canonical_items NULL and is read as
 * rows instead: ONE batch is one transaction, so a later edit cannot mix a header with older lines. Never one aggregated SQL value for a
 * large basket: a 62-line sale's snapshots total 2.6 MB and an aggregate of them answered SQLITE_TOOBIG after the sale had already committed. */
async function authoritativeSaleSnapshot(db: ReturnType<typeof getDb>, saleId: number): Promise<(Record<string,unknown> & { items: Record<string,unknown>[] }) | null> {
  const row = await db.prepare(`SELECT s.*,CASE WHEN COALESCE((SELECT SUM(length(CAST(pricing_snapshot_json AS BLOB))) FROM sale_items WHERE sale_id=s.id),0)<=${PACK_RESPONSE_ABOVE_BYTES}
    THEN ${canonicalSaleItemsSql()} END AS canonical_items
    FROM sales s WHERE s.id=?`).get<Record<string,unknown>>([saleId])
  if (!row) return null
  const { canonical_items, ...head } = row
  let sale: Record<string,unknown> = head
  let items: Record<string,unknown>[]
  if (canonical_items != null) items = JSON.parse(String(canonical_items))
  else {
    const [saleResult, lineResult] = await db.batch([
      { sql: 'SELECT s.* FROM sales s WHERE s.id=?', params: [saleId] },
      { sql: `SELECT ${CANONICAL_SALE_ITEM_KEYS.map(key => `i.${key}`).join(',')} FROM sale_items i WHERE i.sale_id=? ORDER BY i.id`, params: [saleId] },
    ])
    const fresh = (saleResult.results as Record<string,unknown>[] | undefined)?.[0]
    if (!fresh) return null
    sale = fresh
    items = (lineResult.results ?? []) as Record<string,unknown>[]
  }
  const snapshot={ ...sale, items }
  if(Number(sale.money_precision_version)===1){
    const lineage=await resolveProductMergeLineage(db,saleId,snapshot.items)
    validateCapturedSaleBasket(snapshot.items,sale,lineage.bindings)
    if(lineage.bindings.length)await db.prepare(`SELECT CASE WHEN ${lineage.condition} THEN 1 ELSE json_extract('', '$') END`).get(lineage.params)
    return {...snapshot,pricing_identity_bindings:lineage.bindings}
  }
  return snapshot
}

app.get('/money-precision-capability', async (c) => {
  if (!hasAnyPermission(c.get('user'), ['pos','sales'])) return c.json({ error: 'Permission denied' }, 403)
  c.header('Cache-Control','private, no-store')
  const db=getDb(c.env)
  return c.json({ money_precision_version: 1, schema_ready: await saleMoneySchemaReady(db), historical_edit_ready:await historicalEditSchemaReady(db) })
})

// Positive answer only (see operationWritesReady in routes/fees.ts).
const HISTORICAL_EDIT_TRIGGER: SchemaObject = { kind: 'trigger', name: 'sales_money_precision_update_0161' }
let historicalEditSchemaAvailable = false
async function historicalEditSchemaReady(db:ReturnType<typeof getDb>):Promise<boolean>{
  if (historicalEditSchemaAvailable) return true
  historicalEditSchemaAvailable = await schemaObjectPresent(db, HISTORICAL_EDIT_TRIGGER)
  return historicalEditSchemaAvailable
}

const DELIVERY_FEE_PAYER_ERROR = 'Delivery fee must be paid by the customer or by the store.'

/** The two real payers, trimmed and lower-cased; null for anything else. */
function parseDeliveryFeePayer(raw: unknown): 'customer' | 'store' | null {
  const payer = String(raw).trim().toLowerCase()
  return payer === 'customer' || payer === 'store' ? payer : null
}

app.get('/create-receipt', async (c) => {
  c.header('Cache-Control','private, no-store')
  const user = c.get('user')
  if (!hasAnyPermission(user,['pos','sales'])) return c.json({ error: 'Permission denied' },403)
  const requestId = c.req.query('client_request_id') || ''
  if (!requestId || requestId !== normalizeClientRequestId(requestId)) return c.json({ error: 'A valid request identity is required.' },400)
  const db = getDb(c.env)
  const receipt = await db.prepare(`SELECT id FROM sales WHERE client_request_id=? AND client_request_id<>''
    AND (cashier_id=? OR ?=1) LIMIT 1`).get<{ id:number }>([requestId,Number(user.id),isAdminControlUser(user)?1:0])
  if (!receipt) return c.json({ committed: false })
  const sale = await authoritativeSaleSnapshot(db,receipt.id)
  if (!sale || !sale.items.length) return c.json({ committed: false, code: 'sale_incomplete' })
  return c.json({ committed: true, response: { id:receipt.id, receiptNumber:sale.receipt_number, duplicate:true, sale } })
})

/** How the history names a discount given on a recorded sale (lib/discountApproval.ts). */
const discountedSaleWords = (sale: object, lines: readonly object[]) => {
  const { customer_name: customer, branch_name: branch } = sale as { customer_name?: unknown; branch_name?: unknown }
  const names = new Map((lines as readonly { product_id?: unknown; product_name?: unknown }[]).map((line) => [Number(line.product_id), String(line.product_name || '')]))
  return { nameOf: (productId: number) => names.get(productId) || '', customerName: String(customer || '') || null, branchName: String(branch || '') || null }
}

/** The one sentence of the riel cash rule (owner, 27 Oct 2026); the till restates it from the language pack by its code. */
const RIEL_CASH_REFUSAL = 'Riel paid in cash must be whole 100 riel notes.'

// Records a sale. POST /discount-requests runs the same reading of the same order up to its prices and then stores a request for an OK, never a sale: a page cannot ask about
// other figures than the ones the sale will be held to.
const recordSale = async (c: AmendmentContext): Promise<Response> => {
  const asking = c.req.path.endsWith('/discount-requests')
  const db = getDb(c.env)
  // Real gap: this endpoint only checked requireAuth (any logged-in user).
  // Sale creation happens from two places -- POS checkout (frontend gates
  // page access on the 'pos' permission, see AppContext.tsx's
  // PAGE_PERMISSIONS) and, potentially, a manual entry from the Sales page
  // itself ('sales' permission) -- so either grant is accepted here rather
  // than requiring both.
  // N13: one binding for the actor snapshot below -- the sale header, its
  // movement rows, the search blob and the Telegram line all name the SAME
  // authenticated account, resolved here and never read out of the body.
  const user = c.get('user')
  if (!hasAnyPermission(user, ['pos', 'sales'])) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const body = await c.req.json<{
    offline_owner?: unknown
    money_precision_version?: unknown
    items: SaleItemInput[]
    // A client sale time: never stored, audited, and refused (409) when older
    // than the window of lib/clientTimestamp.ts. Live checkouts omit it.
    created_at?: unknown
    branch_id?: number
    cashier_id?: number
    cashier_name?: string
    customer_id?: number
    customer_membership_number?: string
    customer_name?: string
    customer_phone?: string
    customer_address?: string
    payment_method?: string
    payment_details?: Array<{
      method?: string
      amount_usd?: number | string
      amount_khr?: number | string
    }>
    payment_currency?: string
    exchange_rate?: number
    discount_usd?: number
    discount_khr?: number
    tax_usd?: number
    amount_paid_usd?: number
    amount_paid_khr?: number
    change_usd?: number | string
    change_khr?: number | string
    change_is_actual?: boolean
    receipt_number?: string
    client_request_id?: unknown
    sale_status?: string
    // Membership/loyalty -- see MIGRATION.md POS section: these were being
    // computed and shown to the cashier by POS.tsx (checked out against the
    // customer's real balance) but never reached the database, so the
    // discount silently vanished from the recorded total and the points
    // "balance" (computed fresh from sales.membership_points_redeemed on
    // every lookup -- see portal.ts's summarizePoints) never saw the
    // redemption, letting the same points be redeemed again indefinitely.
    membership_discount_usd?: number
    membership_discount_khr?: number
    membership_points_redeemed?: number
    // false = this sale does not earn loyalty points (POS toggle); anything
    // else keeps the default auto-accrual. See migration 0061.
    loyalty_accrual?: boolean
    // The answered request for a discount above the limit (POST /discount-requests, lib/discountApproval.ts); the fields after it are only read when asking.
    discount_request_id?: unknown
    discount_reason?: unknown
    send_to?: unknown
    admin_username?: unknown
    currentPassword?: unknown
    // Delivery -- same gap: is_delivery/delivery_contact_id/delivery_fee_*
    // are real columns on `sales` (0001_init.sql) and real POS UI state,
    // just never wired into this insert.
    is_delivery?: boolean | number
    delivery_contact_id?: number
    delivery_fee_usd?: number
    delivery_fee_khr?: number
    delivery_fee_paid_by?: string
    // P6: staff-entered actual courier cost -- never printed on receipts.
    delivery_actual_cost_usd?: number | string | null
    delivery_actual_cost_khr?: number | string | null
  }>()

  if (body.client_request_id != null && typeof body.client_request_id !== 'string') {
    return c.json({ error: 'client_request_id must be text.', code: 'invalid_client_request_id' }, 400)
  }

  // Every create requires the captured owner, including online requests and
  // legacy retries without created_at. A fresh preflight cannot close a cookie
  // switch between requests, and a duplicate must not disclose another actor's
  // receipt before this boundary is checked.
  const offlineOwner = canonicalOfflineSaleOwner(user, c.req.url)
  const ownerError = offlineSaleOwnerError(body.offline_owner, offlineOwner)
  if (ownerError) return c.json(ownerError, 409)

  try {
  const clientRequestId = normalizeClientRequestId(body.client_request_id)
  const ask = asking ? await readDiscountAsk(db, Number(user.id), body) : null
  if (ask && 'refusal' in ask) return c.json(ask.refusal, 400)
  if (ask && !clientRequestId) return c.json({ error: 'A valid request identity is required.', code: 'invalid_client_request_id' }, 400)
  if (clientRequestId) {
    const existingSale = await db
      // Repeat the partial-index predicate explicitly. SQLite does not infer
      // `client_request_id <> ''` from the equality binding, so omitting it
      // turns this idempotency lookup into a full sales-table scan even though
      // idx_sales_client_request_unique_pg already exists.
      .prepare(`SELECT id, receipt_number, cashier_id,
        (SELECT COUNT(*) FROM sale_items WHERE sale_id = sales.id) AS item_count
        FROM sales WHERE client_request_id = ? AND client_request_id <> '' LIMIT 1`)
      .get<{ id: number; receipt_number: string; cashier_id: number | null; item_count: number }>([clientRequestId])
    if (existingSale) {
      if (existingSale.cashier_id !== offlineOwner.actor_id) return c.json(offlineSaleOwnerMismatch(), 409)
      // A prior interrupted checkout can have a durable header but no lines.
      // Treating that row as a completed idempotent replay clears the client's
      // offline payload and makes the incomplete sale impossible to retry.
      if (Number(existingSale.item_count) < 1) {
        return c.json({
          error: 'This sale was not completely recorded. Keep the original sale details and ask an administrator to recover it.',
          code: 'sale_incomplete',
        }, 409)
      }
      return c.json({ id: existingSale.id, receiptNumber: existingSale.receipt_number, duplicate: true, offline_owner: offlineOwner, client_request_id: clientRequestId, sale: await authoritativeSaleSnapshot(db, existingSale.id) })
    }
  }
  if (body.money_precision_version !== 1) return c.json({ error: 'Keep the original pending sale and review it with the current app before recording it.', code: 'money_precision_review_needed' }, 409)
  const clientTime = resolveClientCreatedAt(body.created_at)
  if (clientTime.tooOld) {
    await auditSaleRefusal(c.env, db, user, 'sale_created_at_too_old', clientRequestId || null, clientTime.claimed)
    return c.json({ error: 'This sale was saved on this device at an earlier time and is kept there. Nothing was recorded.', code: 'sale_created_at_too_old', claimed_created_at: clientTime.claimed }, 409)
  }
  if (!await saleMoneySchemaReady(db)) return c.json({ error: 'Sale precision schema is not ready.', code: 'money_precision_schema_not_ready' }, 503)
  // Every atomic create needs a stable identity that later statements in the
  // D1 batch can resolve before the auto-generated sale id is available to JS.
  // Current POS/offline clients provide client_request_id; the internal key
  // keeps the legacy direct-API path atomic without making that field required.
  const saleWriteKey = clientRequestId || `server:${crypto.randomUUID()}`

  if (!Array.isArray(body.items) || body.items.length === 0) {
    return c.json({ error: 'Add items to the sale first.', code: 'sale_items_required' }, 400)
  }

  // Cashier-selectable at checkout (POS.tsx's "Awaiting Payment" / "Awaiting
  // Delivery" flows) -- previously ignored, so the sale was always recorded
  // (and stock always deducted) as 'completed' regardless of what the
  // cashier actually picked.
  // S4-41: `let`, because a fully-paid sale may not be recorded as
  // `awaiting_payment` ("Not Paid"). The rewrite happens once the money is
  // known, below computeSaleTotals -- see resolvePaidSaleStatus there.
  let saleStatus = body.sale_status ? String(body.sale_status) : 'completed'
  if (!CREATABLE_SALE_STATUSES.includes(saleStatus)) {
    return c.json({ error: `Invalid sale_status. Must be one of: ${CREATABLE_SALE_STATUSES.join(', ')}` }, 400)
  }
  // Computed from the REQUESTED status, deliberately, and it is the same
  // value either way: the resolver only ever maps `awaiting_payment` to
  // `completed`/`awaiting_delivery`, and all three are in
  // STOCK_DEDUCTED_STATUSES, so the stock plan cannot change underneath it.
  // test-sale-paid-status-resolution-pure.cjs pins that equality directly so
  // a future status that does NOT deduct cannot join the resolver silently.
  const shouldDeductStock = STOCK_DEDUCTED_STATUSES.has(saleStatus)

  // ---- 1. Normalize + validate input shape (no DB access yet) ----
  const saleHeaderBranchId = Number(body.branch_id)
  if (!Number.isSafeInteger(saleHeaderBranchId) || saleHeaderBranchId <= 0) {
    return c.json(NOT_SELLING_BRANCH_BODY, 400)
  }
  const normalized: NormalizedItem[] = []
  for (let index = 0; index < body.items.length; index += 1) {
    const item = body.items[index]
    const productId = Number(item.product_id || item.id)
    if (!Number.isFinite(productId) || productId <= 0) {
      return c.json({ error: `Sale item #${index + 1} is missing a product` }, 400)
    }
    const quantity = Number(item.quantity)
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return c.json({ error: `Sale item #${index + 1} has an invalid quantity` }, 400)
    }
    if (item.unlotted_stock !== undefined && typeof item.unlotted_stock !== 'boolean') {
      return c.json({ error: `Sale item #${index + 1} has an invalid unlotted_stock flag` }, 400)
    }
    const lineBranchId = Number(item.branch_id ?? saleHeaderBranchId)
    if (!Number.isSafeInteger(lineBranchId) || lineBranchId <= 0 || lineBranchId !== saleHeaderBranchId) {
      return c.json(SALE_BRANCH_MISMATCH_BODY, 400)
    }
    normalized.push({
      ...item,
      product_id: productId,
      quantity,
      branch_id: lineBranchId,
    })
  }

  // ---- 1a. Start every read that depends only on the request ----
  // They run in one round trip instead of a chain of them. Each is awaited
  // where its answer is first used below, in the original order, so the
  // validation order and the error a caller sees are unchanged; only a request
  // that is refused early has issued reads it did not need.
  const readStarted = <T>(read: Promise<T>): Promise<T> => { const settled = Promise.resolve(read); settled.catch(() => undefined); return settled }
  const saleBranchIds = [saleHeaderBranchId]
  const productIds = [...new Set(normalized.map((i) => i.product_id))]
  // Damaged-source lines check against their LOT below, not branch_stock --
  // their units were never in sellable stock to begin with.
  const stockCheckItems = normalized.filter((item) => item.branch_id && shouldDeductStock && !item.damaged_lot_id)
  const branchIdsNeedingStock = [...new Set(stockCheckItems.map((item) => item.branch_id as number))]
  const damagedItems = normalized.filter((item) => item.damaged_lot_id && shouldDeductStock)
  const damagedLotIds = [...new Set(damagedItems.map((item) => item.damaged_lot_id as number))]
  const saleBranchRowsRead = readStarted(selectInChunks(saleBranchIds, 0, (chunk) => db
    .prepare(`SELECT id, name, role, is_active FROM branches WHERE id IN (${chunk.map(() => '?').join(',')})`)
    .all<{ id: number; name: string | null; role: unknown; is_active: number | null }>(chunk)))
  // Chunked for D1's 100-bound-parameter ceiling. A POS cart rarely has
  // 100 distinct products, but a wholesale/imported sale does, and the
  // failure mode is a rejected checkout, not a degraded one.
  const productsRead = readStarted(selectInChunks(productIds, 0, (chunk) => db
    .prepare(`SELECT * FROM products WHERE id IN (${chunk.map(() => '?').join(',')})`)
    .all<Record<string,unknown> & { id: number; name: string; selling_price_usd: number; selling_price_khr: number; cost_price_usd: number; cost_price_khr: number }>(chunk)))
  // Batched by branch (one query per distinct branch_id in this sale, not
  // one query per line item): the common case is one branch, one query.
  const stockByBranchRead = readStarted(Promise.all(branchIdsNeedingStock.map(async (branchId) => {
    const productIdsForBranch = [...new Set(
      stockCheckItems.filter((item) => item.branch_id === branchId).map((item) => item.product_id),
    )]
    // reservedParams = 1 for the `branch_id = ?` bound alongside the list.
    const stockRows = await selectInChunks(productIdsForBranch, 1, (chunk) => db
      .prepare(`SELECT product_id, quantity FROM branch_stock WHERE +branch_id = CAST(? AS INTEGER) AND product_id IN (${chunk.map(() => '?').join(',')})`)
      .all<{ product_id: number; quantity: number }>([branchId, ...chunk]))
    return [branchId, new Map(stockRows.map((row) => [row.product_id, row.quantity]))] as const
  })))
  const lotsByProductBranchRead = readStarted(readFifoLotAvailabilityForCart(
    db,
    normalized
      .filter((item) => !item.damaged_lot_id && item.branch_id)
      .map((item) => ({ productId: item.product_id, branchId: item.branch_id as number })),
  ))
  const damagedLotRowsRead = damagedItems.length
    ? readStarted(selectInChunks(damagedLotIds, 0, (chunk) => db
      .prepare(`SELECT id, product_id, quantity_remaining FROM damaged_stock_lots WHERE id IN (${chunk.map(() => '?').join(',')})`)
      .all<{ id: number; product_id: number; quantity_remaining: number }>(chunk)))
    : null
  const redeemSettingsNeeded = ([body.membership_points_redeemed, body.membership_discount_usd, body.membership_discount_khr] as unknown[])
    .some(value => value != null && value !== '' && Number(value) !== 0)
  const redeemSettingKeysSql = redeemSettingsNeeded
    ? ",'customer_portal_redeem_points','customer_portal_redeem_value_usd','customer_portal_redeem_value_khr'"
    : ''
  const rateSettingRowsRead = readStarted(db.prepare(
    `SELECT key,value FROM settings WHERE key IN ('exchange_rate','change_exchange_rate','${PAYMENT_METHOD_KINDS_SETTING}'${redeemSettingKeysSql}) UNION ALL ${currentShiftProbeSql()}`,
  ).all<{ key: string; value: string }>({ shiftBranchId: saleHeaderBranchId, shiftUserId: user.id }))
  const customerRead = body.customer_id
    ? readStarted(db.prepare('SELECT id, name, membership_number, is_anonymous, phone, address FROM customers WHERE id = ?').get<{ id: number; name: string | null; membership_number: string | null; is_anonymous: number; phone: string | null; address: string | null }>([body.customer_id]))
    : body.customer_membership_number
      ? readStarted(db.prepare('SELECT id, name, membership_number, is_anonymous, phone, address FROM customers WHERE lower(trim(membership_number)) = lower(trim(?)) AND COALESCE(is_anonymous,0)=0').get<{ id: number; name: string | null; membership_number: string | null; phone: string | null; address: string | null; is_anonymous: number }>([body.customer_membership_number]))
      : null
  const loyaltyEnabledRowRead = readStarted(db.prepare(
    `SELECT value FROM settings WHERE key = 'loyalty_points_enabled'`,
  ).get<{ value: string }>())
  const pricingRulesSince = liveRulesSince()
  const pricingRuleRowsRead = readStarted(db.prepare(LIVE_RULES_SQL).all<Record<string,unknown>>({rules_since:pricingRulesSince}))
  const deliveryContactRead = Boolean(body.is_delivery) && body.delivery_contact_id
    ? readStarted(db.prepare('SELECT id, name, phone, area, address FROM delivery_contacts WHERE id = ?').get<{ id: number; name: string | null; phone: string | null; area: string | null; address: string | null }>([body.delivery_contact_id]))
    : null
  const receiptNumberTaken = async (candidate: string) =>
    !!(await db.prepare('SELECT 1 AS hit FROM sales WHERE receipt_number = ? LIMIT 1').get([candidate]))
  // J7: the ten candidates a mint considers are read in ONE statement (one bound JSON param), not one probe per candidate.
  const receiptNumbersTaken = async (candidates: string[]) =>
    (await db.prepare('SELECT receipt_number AS hit FROM sales WHERE receipt_number IN (SELECT value FROM json_each(?))').all<{ hit: string }>([JSON.stringify(candidates)])).map((row) => row.hit)
  const clientReceiptNumber = normalizeClientReceiptNumber(body.receipt_number)
  const mintedReceiptNumberRead = clientReceiptNumber ? null : readStarted(uniqueBusinessDateTimeNumber('', receiptNumbersTaken))
  const branchRowRead = body.branch_id ? readStarted(db.prepare('SELECT name FROM branches WHERE id = ?').get<{ name: string }>([body.branch_id])) : null

  // ---- 1b. The selling branch ----
  // A line may name its own branch, so this checks the DISTINCT set the cart
  // actually resolved to rather than trusting body.branch_id alone.
  const saleBranchRows = await saleBranchRowsRead
  if (saleBranchRows.length !== saleBranchIds.length
    || saleBranchRows.some((branch) => Number(branch.is_active ?? 1) !== 1)
    || firstUnsellableBranch(saleBranchRows)) {
    return c.json(NOT_SELLING_BRANCH_BODY, 400)
  }

  // ---- 2. Read current prices + stock (plain reads, before any writes) ----
  const products = await productsRead
  const productMap = new Map(products.map((p) => [p.id, p]))

  // D1's batch() is atomic but cannot branch mid-batch (see lib/db.ts) --
  // validate stock as a plain read first, exactly like the original
  // backend/src/routes/sales.ts's assertSaleStockAvailable does, *before*
  // building the atomic write batch below. Skipped entirely when this sale's
  // status does not deduct stock -- matches
  // PATCH /:id/status's own wasStockDeducted/willStockBeDeducted gate below.
  const stockByBranch = new Map<number, Map<number, number>>(await stockByBranchRead)
  for (const item of stockCheckItems) {
    const available = stockByBranch.get(item.branch_id as number)?.get(item.product_id) || 0
    if (item.quantity > available) {
      const name = productMap.get(item.product_id)?.name || `product #${item.product_id}`
      return c.json({ error: `Insufficient stock for ${name}: requested ${item.quantity}, available ${available}`, code: 'insufficient_stock_for_item', params: { product: name, requested: item.quantity, available } }, 409)
    }
  }

  // Resolve every explicit batch against the authoritative PRODUCT + Shop
  // BRANCH + active-lot identity before retaining any caller-supplied batch
  // metadata. The previous check only keyed branch_batch_stock by
  // batch_id+branch_id, so a caller could attach another product's lot to a
  // line and persist a plausible-looking label/expiry snapshot. This is the
  // same resolver used by POST /:id/items, including cumulative availability
  // across repeated lines that name the same lot.
  //
  // Read all ordinary lines once. The same mutable map is reserved by
  // explicit picks below, then consumed by FIFO for unpicked lines, so an
  // explicit and automatic line cannot both plan the same units.
  const lotsByProductBranch = await lotsByProductBranchRead
  // A selected unlotted remainder is a factual claim, not an escape hatch:
  // the branch must hold more aggregate stock than EVERY positive recorded
  // lot, including inactive lots that remain attributable in the ledger.
  // Reserve the remainder across repeated lines before checkout writes.
  const requestedUnlottedByKey = new Map<string, { productId: number; branchId: number; quantity: number }>()
  for (const item of normalized) {
    if (!item.unlotted_stock) continue
    if (item.batch_id || item.damaged_lot_id || !item.branch_id) return c.json({ error: UNRECORDED_STOCK_LINE_ERROR, code: UNRECORDED_STOCK_LINE_CODE }, 400)
    const key = `${item.product_id}:${item.branch_id}`
    const requested = requestedUnlottedByKey.get(key)
    requestedUnlottedByKey.set(key, requested
      ? { ...requested, quantity: requested.quantity + item.quantity }
      : { productId: item.product_id, branchId: item.branch_id, quantity: item.quantity })
  }
  const knownLotQuantityByKey = new Map<string, number>()
  const unlottedRequestsByBranch = new Map<number, number[]>()
  for (const request of requestedUnlottedByKey.values()) {
    const productIds = unlottedRequestsByBranch.get(request.branchId) || []
    if (!productIds.includes(request.productId)) productIds.push(request.productId)
    unlottedRequestsByBranch.set(request.branchId, productIds)
  }
  for (const [branchId, productIds] of unlottedRequestsByBranch.entries()) {
    const rows = await selectInChunks(productIds, 1, (chunk) => db.prepare(`
      SELECT pb.variant_product_id AS product_id, bbs.branch_id, SUM(bbs.quantity) AS quantity
      FROM product_batches pb
      CROSS JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id
      WHERE bbs.branch_id = ?
        AND pb.variant_product_id IN (${chunk.map(() => '?').join(',')})
        AND bbs.quantity > 0
      GROUP BY pb.variant_product_id, bbs.branch_id
    `).all<{ product_id: number; branch_id: number; quantity: number }>([branchId, ...chunk]))
    for (const row of rows) knownLotQuantityByKey.set(`${row.product_id}:${row.branch_id}`, Number(row.quantity) || 0)
  }
  // The stock a line was picked from (a received date, pieces without one, a damaged lot) is short although the branch total is not. Same code as the
  // branch shortage above, so every till frees the order; the source says which pieces. The label is the till's own words for the date, only sent back.
  const pickedStockShort = (error: string, productId: number, requested: number, available: number, source: { received_date: string | null } | { stock: 'no_received_date' | 'damaged' }) => {
    const product = productMap.get(productId)?.name || `product #${productId}`
    return c.json({ error, code: 'insufficient_stock_for_item', params: { product, requested, available, ...source } }, 409)
  }
  for (const [key, request] of requestedUnlottedByKey.entries()) {
    const aggregate = stockByBranch.get(request.branchId)?.get(request.productId) || 0
    const knownLots = knownLotQuantityByKey.get(key) || 0
    const available = Math.max(0, aggregate - knownLots)
    if (request.quantity > available) return pickedStockShort(`Insufficient unrecorded stock: requested ${request.quantity}, available ${available}`, request.productId, request.quantity, available, { stock: 'no_received_date' })
  }

  const explicitBatchResolution = resolveExplicitSaleLineBatches(
    normalized.map((item) => {
      const product = productMap.get(item.product_id)
      return {
        productId: item.product_id,
        productName: product?.name || `product #${item.product_id}`,
        quantity: item.quantity,
        branchId: item.branch_id,
        unitPriceUsd: Number(item.applied_price_usd ?? product?.selling_price_usd ?? 0),
        costPriceUsd: product?.cost_price_usd == null ? null : Number(product.cost_price_usd),
        costPriceKhr: product?.cost_price_khr == null ? null : Number(product.cost_price_khr),
        batchId: item.damaged_lot_id ? null : item.batch_id,
        batchLabel: item.damaged_lot_id ? null : item.batch_label,
        batchExpiryDate: item.damaged_lot_id ? null : item.batch_expiry_date,
      }
    }),
    lotsByProductBranch,
  )
  if (!explicitBatchResolution.ok) {
    const { error, short } = explicitBatchResolution
    if (!short) return c.json({ error }, 409)
    const item = normalized[short.lineIndex]
    return pickedStockShort(error, item.product_id, short.requested, short.available, { received_date: String(item.batch_label ?? '').trim().slice(0, 120) || null })
  }
  for (const [itemIndex, resolved] of explicitBatchResolution.lines.entries()) {
    const item = normalized[itemIndex]
    if (item.damaged_lot_id || !item.branch_id) continue
    if (!resolved.batchId) {
      // A label/expiry without a real picked id is not lot identity. FIFO
      // below may replace these with a server-owned single-lot snapshot;
      // a multi/untracked line must stay blank rather than persisting client
      // text that looks attributable when it is not.
      item.batch_id = undefined
      item.batch_label = undefined
      item.batch_expiry_date = undefined
      continue
    }
    item.batch_id = resolved.batchId || undefined
    item.batch_label = resolved.batchLabel || undefined
    item.batch_expiry_date = resolved.batchExpiryDate || undefined
    const lot = (lotsByProductBranch.get(`${item.product_id}:${item.branch_id}`) || [])
      .find((entry) => entry.batchId === Number(resolved.batchId))
    if (lot) lot.available -= item.quantity
  }

  // 11.9: damaged-source availability (plain read, same validate-then-write
  // shape as above; consumeDamagedLot's own WHERE clause below remains the
  // real race guard).
  if (damagedLotRowsRead) {
    // One chunked read instead of a SELECT per damaged line -- same batched
    // shape as the branch_stock and branch_batch_stock checks above.
    const damagedLotRows = await damagedLotRowsRead
    const damagedLotMap = new Map(damagedLotRows.map((row) => [Number(row.id), row]))
    for (const item of damagedItems) {
      const lot = damagedLotMap.get(Number(item.damaged_lot_id))
      const name = productMap.get(item.product_id)?.name || `product #${item.product_id}`
      if (!lot || Number(lot.product_id) !== Number(item.product_id)) {
        return pickedStockShort(`The damaged lot picked for ${name} no longer exists for that product. Refresh and pick again.`, item.product_id, item.quantity, 0, { stock: 'damaged' })
      }
      const available = Number(lot.quantity_remaining) || 0
      if (item.quantity > available) {
        return pickedStockShort(`Insufficient damaged stock for ${name}: requested ${item.quantity}, available ${available}`, item.product_id, item.quantity, available, { stock: 'damaged' })
      }
      // The next line of the same damaged lot has what this one leaves.
      lot.quantity_remaining = available - item.quantity
    }
  }

  // ---- 2c. Z0: FIFO auto-allocation for lines with NO picked batch ----
  // The standing rule (user, Aug 28): a return/cancel must put stock back
  // into the SAME batch the sale took it from -- which requires the SALE to
  // know its lot(s). A line whose cashier picked no lot is allocated across
  // the product's active lots at that branch, oldest received first. One
  // lot covering the whole line becomes the line's batch_id (identical to
  // an explicit pick everywhere downstream); a multi-lot split keeps
  // batch_id NULL and records per-lot allocation rows instead. Units beyond
  // what the lot ledger tracks (legacy stock) stay unlotted -- the sale
  // still proceeds on branch_stock, exactly as before this pass existed.
  // Runs for non-deducting statuses too: the attribution is recorded now
  // (released_quantity = quantity, nothing physically out), so a later
  // deducting transition draws the same lots.
  const autoAllocationsByItemIndex = new Map<number, FifoLotTake[]>()
  {
    // One batched read of every unlotted line's FIFO availability instead of
    // a round-trip per line -- the grouped Map is still mutated in place
    // below so a second line of the same product can't double-take a lot.
    for (const [itemIndex, item] of normalized.entries()) {
      if (item.batch_id || item.unlotted_stock || item.damaged_lot_id || !item.branch_id) continue
      const key = `${item.product_id}:${item.branch_id}`
      const lots = lotsByProductBranch.get(key) || []
      const { takes } = allocateAcrossLots(lots, item.quantity)
      if (!takes.length) continue
      // Consume the shared availability so a second line of the same
      // product in this sale cannot double-take the same units.
      for (const take of takes) {
        const lot = lots.find((entry) => entry.batchId === take.batchId)
        if (lot) lot.available -= take.quantity
      }
      if (takes.length === 1 && takes[0].quantity >= item.quantity) {
        item.batch_id = takes[0].batchId
        item.batch_label = takes[0].lotCode || undefined
        item.batch_expiry_date = takes[0].expiryDate || undefined
      } else {
        autoAllocationsByItemIndex.set(itemIndex, takes)
      }
    }
  }

  // ---- 2b. Resolve the customer (if any) and re-validate any points
  // redemption server-side. POS.tsx computes membershipInfo.points.balance
  // client-side from a portal lookup and clamps the redeem UI to it, but a
  // stale/replayed request must not be trusted -- recompute the same
  // earned/deducted/redeemed/rewarded balance portal.ts's summarizePoints
  // uses, scoped to this customer, right before spending it.
  // A new sale books the shop's own rate. A till that quoted another one (the rate
  // was changed while it was open, or the request was altered) is refused before
  // anything is written: a wrong rate would let an underpaid riel sale count as paid.
  // The refusal is the quote conflict every till already answers with its review step.
  // Only an unset setting takes the caller's rate, then the 4100 schema default.
  // Part 534: KHR change converts at its own configured rate. Read the
  // SETTING (not a client field) so the stored change_khr matches what the
  // POS displayed from the same setting.
  const rateSettingRows = await rateSettingRowsRead
  const rateSettings = Object.fromEntries(rateSettingRows.map((row) => [row.key, row.value]))
  const shopRate = Number(rateSettings.exchange_rate), quotedRate = Number(body.exchange_rate)
  if (shopRate > 0 && quotedRate > 0 && quotedRate !== shopRate) {
    return c.json({ error: 'The exchange rate changed. Review the sale before saving.', code: 'sale_pricing_quote_conflict', params: { exchange_rate: shopRate } }, 409)
  }
  const exchangeRate = shopRate > 0 ? shopRate : quotedRate > 0 ? quotedRate : 4100
  const changeExchangeRateSetting = rateSettings.change_exchange_rate
  let customer: { id: number; name: string | null; membership_number: string | null; is_anonymous: number; phone?: string | null; address?: string | null } | null = null
  if (customerRead) customer = await customerRead || null
  // A picked customer who was deleted or merged away is told, as when it happens during the save; never saved without them.
  if (customerRead && !customer) return c.json({ error: 'The selected customer changed before the sale was saved. Review the customer and try again.', code: 'customer_state_conflict' }, 409)
  const customerStateGuard = customer ? {
    id: customer.id,
    isAnonymous: isAnonymousCustomer(customer) ? 1 : 0,
  } : null
  // New sales store General as the canonical null assignment. A persisted
  // legacy anonymous identity remains readable on old rows, but it is never
  // copied forward as if it were a customer profile.
  const anonymousCustomerSelected = isAnonymousCustomer(customer)
  if (anonymousCustomerSelected) customer = null
  const saleCustomerName = anonymousCustomerSelected ? null : body.customer_name || customer?.name || null
  // The till filled this from a customer picked with the number hidden (012 *** 678) when the cashier lacks the full-phone
  // grant: the sale keeps the number that customer holds, never the mask. A number typed at the till passes as typed.
  let saleCustomerPhone: string | null = null
  if (!anonymousCustomerSelected) {
    try {
      saleCustomerPhone = resolvePhoneInput(body.customer_phone || null, storedPhonesOf(customer), customer?.phone)
    } catch (error) {
      if (isMaskedPhoneInputError(error)) return c.json({ error: error.message, code: error.code }, 400)
      throw error
    }
  }
  const saleCustomerAddress = anonymousCustomerSelected ? null : contactDisplayAddress(body.customer_address) || null

  const membershipPointsRedeemed = Math.max(0, Number(body.membership_points_redeemed) || 0)
  let membershipDiscountUsd = newSaleMoney4(body.membership_discount_usd)
  let membershipDiscountKhr = newSaleMoney4(body.membership_discount_khr)

  // The owner's membership-points master switch (user, Sep 4 2026), read as a
  // SETTING and never from the request -- a stale till that still shows the
  // points panel must not be able to accrue or spend against a programme the
  // shop has switched off. Absent = off, as loyaltyPointsEnabled reads it.
  const loyaltyEnabledRow = await loyaltyEnabledRowRead
  const loyaltyPointsEnabled = isLoyaltyEnabled(loyaltyEnabledRow?.value)
  let redemptionGuard: Awaited<ReturnType<typeof preparePointsRedemption>> | null = null
  const pointsDiscountRefusalOf = (pointsRedeemed: number) => {
    const refusal = checkPointsDiscount({
      pointsRedeemed, discountUsd: membershipDiscountUsd, discountKhr: membershipDiscountKhr, exchangeRate,
      unitPointsSetting: rateSettings.customer_portal_redeem_points,
      unitValueUsdSetting: rateSettings.customer_portal_redeem_value_usd,
      unitValueKhrSetting: rateSettings.customer_portal_redeem_value_khr,
    })
    return refusal ? { error: refusal.message, code: refusal.code } : null
  }

  if (membershipPointsRedeemed > 0) {
    if (!customer) {
      return c.json({ error: 'Choose a customer to use points.', code: 'sale_points_customer_required' }, 400)
    }
    // Refused, not silently ignored. Dropping the redemption would charge the
    // customer the FULL total while the cashier's screen still showed the
    // discount -- a money difference at the counter is worse than an error.
    if (!loyaltyPointsEnabled) {
      return c.json({ error: 'Points are off in Settings. Not saved.', code: 'sale_points_off' }, 400)
    }
    const pointsDiscountRefusal = pointsDiscountRefusalOf(membershipPointsRedeemed)
    if (pointsDiscountRefusal) return c.json(pointsDiscountRefusal, 400)
    try {
      redemptionGuard = await preparePointsRedemption(db, customer.id, membershipPointsRedeemed)
    } catch (error) {
      const stockGuard = productStockGuardError(error)
      if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
      if (error instanceof SaleBulkError) return c.json({ error: error.message, code: 'loyalty_redemption_conflict' }, error.statusCode)
      throw error
    }
  } else {
    const pointsDiscountRefusal = pointsDiscountRefusalOf(0)
    if (pointsDiscountRefusal) return c.json(pointsDiscountRefusal, 400)
    membershipDiscountUsd = 0
    membershipDiscountKhr = 0
  }

  // ---- 3. Calculate totals (pure computation, no I/O) ----
  // Capture complete active-rule membership, not only the displayed winner.
  // Source CAS below rejects concurrent product/rule changes before any write.
  const pricingRuleRows = await pricingRuleRowsRead
  if (pricingRuleRows.length > MAX_PRICING_RULES) return c.json({error:'Too many active promotion rules to capture safely.',code:'sale_item_pricing_limit'},409)
  const capturedRules = pricingRuleRows.map(row => normalizePromotionRule(row,1))
  if (capturedRules.some(rule => !rule)) return c.json({error:'Promotion configuration needs review.',code:'sale_item_pricing_invalid'},409)
  const pricingPool: CapturedPricingPool = {
    version:1,pool_key:crypto.randomUUID(),evaluation_time:new Date().toISOString(),exchange_rate:exchangeRate,
    rules:(capturedRules as CapturedPricingPool['rules']).map(capturePricingRule),
    lines:normalized.map(item => {
      const product=productMap.get(item.product_id)
      if (!product || typeof item.client_line_key !== 'string' || !item.pricing_source)
        throw new SaleMoneyContractError('money_precision_pricing_intent_required')
      // Original raw catalogue fields remain in the source CAS. The snapshot
      // explicitly captures the fresh selling-cent policy at its input boundary.
      // A NULL catalogue price (the column is nullable) is 0, exactly as the POS
      // quotes it (posCore.ts), so a manual-priced line is not refused as
      // invalid_decimal before the evaluator applies selling_price_input_usd.
      const capturedProduct={...capturePricingProduct(product),
        selling_price_usd:sellingPriceCeilCent(Number(product.selling_price_usd ?? 0)),
        wholesale_price_usd:product.wholesale_price_usd == null ? null : sellingPriceCeilCent(Number(product.wholesale_price_usd))}
      return {line_key:item.client_line_key,source:item.pricing_source,product:capturedProduct,
        ...(item.display_price_mode===undefined?{}:{display_price_mode:item.display_price_mode}),
        selling_price_input_usd:item.selling_price_input_usd ?? null,
        manual:{type:item.manual_discount_type == null ? 'none' : item.manual_discount_type as 'fixed'|'percent',
          value:item.manual_discount_type === 'percent' ? item.manual_discount_value ?? 0 : newSaleMoney4(item.manual_discount_value)}}
    }),
  }
  const pricingQuantities=Object.fromEntries(normalized.map(item=>[item.client_line_key!,item.quantity]))
  // Every line of a new sale is new: a fixed discount over the price is refused (sale_discount_exceeds_price).
  const exactPricing=evaluateCapturedPricingPool(pricingPool,pricingQuantities,{refuseOversizedFixed:true})
  const capturedSourceGuard=pricingSourceGuard(products,pricingRuleRows,pricingRulesSince)
  for (const [index,line] of pricingPool.lines.entries()) {
    if (!quoteStands(line,normalized[index].pricing_quote,exactPricing.get(line.line_key)!)) {
      return c.json({error:'Pricing changed. Review the current quote before saving.',code:'sale_pricing_quote_conflict',
        pricing_quotes:normalized.map(line=>({client_line_key:line.client_line_key,...exactPricing.get(line.client_line_key!)}))},409)
    }
  }
  let subtotalUsd = 0
  const priced = normalized.map((item) => {
    const product = productMap.get(item.product_id)
    const exact=exactPricing.get(item.client_line_key!)!
    const manualUnit=divideMoney4(exact.manual_discount_usd,item.quantity)
    const money={basePriceUsd:exact.base_price_usd,basePriceKhr:exact.base_price_khr,
      appliedPriceUsd:exact.applied_price_usd,appliedPriceKhr:exact.applied_price_khr,
      manualDiscountUsd:manualUnit,manualDiscountKhr:multiplyMoney4(manualUnit,exchangeRate)}
    const unitPriceUsd = money.appliedPriceUsd
    const lineTotalUsd = exact.total_usd
    subtotalUsd += lineTotalUsd
    return {
      ...item,
      ...capturedPricingMetadata(pricingPool,item.client_line_key!,exact),
      product_name: item.product_name || item.name || product?.name || `product #${item.product_id}`,
      unitPriceUsd,
      lineTotalUsd,
      canonicalMoney: money,
      canonicalDiscountValue: item.manual_discount_type === 'percent' ? item.manual_discount_value ?? 0 : newSaleMoney4(item.manual_discount_value),
      pricing_snapshot_json:'',
      product_discount_usd: divideMoney4(exact.product_discount_usd,item.quantity),
      product_discount_khr: multiplyMoney4(divideMoney4(exact.product_discount_usd,item.quantity),exchangeRate),
      costPriceUsd: product?.cost_price_usd == null ? null : newSaleMoney4(product.cost_price_usd),
      costPriceKhr: product?.cost_price_khr == null ? null : newSaleMoney4(product.cost_price_khr),
    }
  })
  subtotalUsd = sumMoney4(priced.map(line => line.lineTotalUsd))
  const discountUsd = newSaleMoney4(body.discount_usd)
  const discountLines = discountedLines(pricingPool, pricingQuantities, exactPricing, (productId) => productMap.get(productId))
  const discountedName = (productId: number) => productMap.get(productId)?.name || ''
  if (ask) {
    const answer = await askForDiscount(c.env, db, { user, requestId: clientRequestId!, branch: { id: saleHeaderBranchId, name: saleBranchRows[0].name }, customer: customer ? { id: customer.id, name: customer.name } : null,
      lines: discountLines, nameOf: discountedName, saleDiscountUsd: discountUsd, ...ask,
      // An administrator who stands at this till confirms with a user name and password instead of being asked elsewhere.
      confirm: async () => {
        if (body.admin_username == null) return null
        const confirmed = await confirmByAdmin(c, body)
        return 'refusal' in confirmed ? confirmed.refusal : confirmed.admin
      } })
    if (answer instanceof Response) return answer
    if (!answer) return c.json({ request: null })
    c.executionCtx.waitUntil(broadcast(c.env, 'pendingActions', { id: answer.id, status: answer.status, action: 'discount' }))
    return c.json({ request: discountRequestForTill(answer) })
  }
  const discountKhr = body.discount_khr === undefined ? multiplyMoney4(discountUsd,exchangeRate) : newSaleMoney4(body.discount_khr)
  const taxUsd = newSaleMoney4(body.tax_usd)
  const allocationContext={version:1 as const,lines:priced.map(line=>({line_key:line.client_line_key!,amount:line.lineTotalUsd})),
    discount_usd:discountUsd,membership_discount_usd:membershipDiscountUsd,tax_usd:taxUsd}
  for (const line of priced) line.pricing_snapshot_json=serializeSaleItemPricing(pricingPool,pricingQuantities,line.client_line_key!,allocationContext)

  // Delivery scalars are resolved here, above the totals, because the
  // customer-paid portion of the fee is PART of the total. They used to be
  // computed further down next to the delivery_contacts lookup and so were
  // simply unavailable at total time -- see lib/saleTotals.ts for the two
  // bugs that caused and why this arithmetic now lives in one pure,
  // directly-tested function instead of inline here.
  const isDelivery = Boolean(body.is_delivery)
  const deliveryFeeUsd = newSaleMoney4(body.delivery_fee_usd)
  const deliveryFeeKhr = multiplyMoney4(deliveryFeeUsd,exchangeRate)
  const deliveryFeePaidBy = parseDeliveryFeePayer(body.delivery_fee_paid_by || 'customer')
  if (!deliveryFeePaidBy) return c.json({ error: DELIVERY_FEE_PAYER_ERROR }, 400)
  // P6: what the delivery ACTUALLY cost the shop (courier money out) --
  // staff-only, never on receipts. NULL when not entered, so stats can
  // tell "recorded as zero" apart from "never recorded".
  const rawActualCost = Number(body.delivery_actual_cost_usd)
  const deliveryActualCostUsd = isDelivery && Number.isFinite(rawActualCost) && rawActualCost >= 0 && body.delivery_actual_cost_usd !== undefined && body.delivery_actual_cost_usd !== null && String(body.delivery_actual_cost_usd) !== ''
    ? newSaleMoney4(rawActualCost)
    : null
  const deliveryActualCostKhr = deliveryActualCostUsd != null ? multiplyMoney4(deliveryActualCostUsd,exchangeRate) : null

  // Membership discount reduces the recorded total (previously dropped, so a
  // points-redeemed sale recorded more than the customer actually paid).
  const {
    totalUsd, totalKhr, amountPaidUsd, amountPaidKhr,
    calculatedTotalUsd, roundingAdjustmentUsd,
    changeUsd: fallbackChangeUsd, changeKhr: fallbackChangeKhr,
  } = computeSaleTotals({
    moneyPrecisionVersion: 1,
    subtotalUsd,
    discountUsd,
    membershipDiscountUsd,
    taxUsd,
    isDelivery,
    deliveryFeeUsd,
    deliveryFeePaidBy,
    exchangeRate,
    changeExchangeRate: changeExchangeRateSetting,
    rawAmountPaidUsd: body.amount_paid_usd,
    rawAmountPaidKhr: body.amount_paid_khr,
  })

  // S4-41, the two halves of "paid means it is not Not-Paid", server side.
  //
  // NORMALISE, never reject. A sale whose tender covers the total must not be
  // recorded as `awaiting_payment`; it becomes `awaiting_delivery` when it is
  // a delivery and `completed` otherwise. This is silent on purpose: the sale
  // has already been rung up and the customer has already paid, so refusing
  // it would strand a real transaction behind a 4xx -- and an offline replay
  // posting a body built by an older client must still land. The cashier sees
  // the resolved status in the POS picker before submitting (POS.tsx runs the
  // same resolver), so this is a backstop for stale clients, not the UI.
  const requestedSaleStatus = saleStatus
  saleStatus = resolvePaidSaleStatus({
    requestedStatus: saleStatus,
    paidUsd: amountPaidUsd,
    paidKhr: amountPaidKhr,
    totalUsd,
    exchangeRate,
    moneyPrecisionVersion: 1,
    isDelivery,
  })

  // REJECT the mirror-image hole. The POS has always refused to record
  // `completed` or `awaiting_delivery` on a tender short by more than half a
  // cent, but that lived only in the client: the Worker accepted any
  // combination, so a stale or scripted client could record an unpaid sale as
  // Completed and the debt would vanish from the Not-Paid list. Frontend
  // validation needs backend enforcement; this is that enforcement.
  //
  // The boundary is paymentCoversSaleTotal, the SAME function the POS gate,
  // the resolver above and every balance-due figure call: covered within half
  // a cent, exact integer units. A shortfall under half a cent shows as $0.00
  // and riel has no coin to close it (39,400 riel for $9.61 at 4,100 is a full
  // payment), the deployed POS accepts it, and an offline sale queued on that
  // boundary must land here rather than replay into a non-retryable 400.
  //
  // Only these two statuses are gated. `awaiting_payment` is the credit sale
  // and is meant to be short; return statuses are set by the Returns flow;
  // `cancelled` is not a POS checkout. A $0 total is covered trivially.
  if (saleStatus === 'completed' || saleStatus === 'awaiting_delivery') {
    let coveredForStatus = false
    try {
      coveredForStatus = paymentCoversSaleTotal({
        paidUsd: amountPaidUsd,
        paidKhr: amountPaidKhr,
        totalUsd,
        exchangeRate,
        moneyPrecisionVersion: 1,
      })
    } catch {
      coveredForStatus = false
    }
    if (!coveredForStatus) {
      return c.json({
        error: 'This sale is not fully paid, so it cannot be recorded as Completed or Awaiting Delivery. Record it as Not Paid instead.',
        code: 'insufficient_payment_for_status',
        sale_status: requestedSaleStatus,
      }, 400)
    }
  }
  // Owner, 20 Oct 2026: a paid order still to be delivered is Completed with
  // the delivery-pending tag; awaiting_delivery is request vocabulary only.
  const deliveryPending = saleStatus === 'awaiting_delivery' ? 1 : 0
  if (deliveryPending) saleStatus = 'completed'

  let nativeChange
  try {
    nativeChange = planNativeSaleChange({
      actualIntent: body.change_is_actual,
      rawChangeUsd: body.change_usd,
      rawChangeKhr: body.change_khr,
      amountPaidUsd,
      amountPaidKhr,
      totalUsd,
      exchangeRate,
      changeExchangeRate: changeExchangeRateSetting,
      fallbackChangeUsd,
      fallbackChangeKhr,
    })
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof NativeSaleChangeValidationError) {
      return c.json({ error: error.message, code: error.code }, error.statusCode)
    }
    throw error
  }
  // Riel change is handed back in notes: whole hundreds. Only a stated (actual) change is asked.
  if (nativeChange.changeIsActual === 1 && !rielCashAmountValid(nativeChange.changeKhr)) {
    return c.json({ error: RIEL_CASH_REFUSAL, code: RIEL_CASH_NOT_HUNDREDS }, 400)
  }
  const paymentDetails = Array.isArray(body.payment_details)
    ? body.payment_details
      .slice(0, 12)
      .map((detail) => ({
        method: String(detail?.method || '').trim().slice(0, 80),
        amount_usd: round2(Math.max(0, Number(detail?.amount_usd) || 0)),
        amount_khr: Math.round(Math.max(0, Number(detail?.amount_khr) || 0)),
      }))
      .filter((detail) => detail.method && (detail.amount_usd > 0 || detail.amount_khr > 0))
    : []
  // A tender that names its rows must add up to the paid totals it states: the rows are what the shift drawer, the receipt and every payment
  // reader see, and the aggregate columns are what the sale's status and balance were decided on, so a sale whose rows hold 1,000 riel beside
  // an aggregate of 150 would be two different sales. USD rows are cents (each row rounded above), so the sum may differ from a four-decimal
  // aggregate by half a cent per row; riel is whole. A single-row form (no payment_details) is built from the aggregate, so it cannot differ.
  // An odd riel total is NOT refused here: a bank row may hold any riel (the cash rule above judges cash rows only).
  if (paymentDetails.length) {
    const rowsUsd = paymentDetails.reduce((sum, detail) => sum + detail.amount_usd, 0)
    const rowsKhr = paymentDetails.reduce((sum, detail) => sum + detail.amount_khr, 0)
    if (Math.abs(rowsUsd - amountPaidUsd) > 0.005 * paymentDetails.length + 1e-6 || Math.abs(rowsKhr - amountPaidKhr) >= 1) {
      return c.json({ error: 'The payment rows do not add up to the paid total. Review the payment and try again.', code: 'sale_payment_rows_mismatch' }, 400)
    }
  }
  // Y10: an awaiting-payment sale with nothing paid records NO payment
  // method -- the old 'Cash' fallback fabricated a method for a sale whose
  // whole point is deciding the payment later (it is entered when the sale
  // is completed on the Sales page, PATCH /:id/status below).
  const effectivePaymentDetails = paymentDetails.length
    ? paymentDetails
    : saleStatus === 'awaiting_payment' && amountPaidUsd <= 0 && amountPaidKhr <= 0
      ? []
      : [{ method: String(body.payment_method || 'Cash').trim().slice(0, 80) || 'Cash', amount_usd: amountPaidUsd, amount_khr: amountPaidKhr }]
  // Riel paid by a cash method is whole 100-riel notes (owner, 27 Oct 2026; lib/saleStatusResolution.ts). Non-cash riel is any amount.
  const methodKinds = parsePaymentMethodKinds(rateSettings[PAYMENT_METHOD_KINDS_SETTING])
  const rielCashRow = rielCashRowRefused(effectivePaymentDetails, (method) => isCashPaymentMethod(method, methodKinds))
  if (rielCashRow >= 0) return c.json({ error: RIEL_CASH_REFUSAL, code: RIEL_CASH_NOT_HUNDREDS, row: rielCashRow }, 400)
  // R40 (owner, 26 Nov 2026): cash needs an open shift today. After the duplicate-request lookup, before any write.
  const shiftProbe = parseShiftProbe(rateSettings[SHIFT_PROBE_KEY])
  const cashShiftRefused = cashShiftRefusal({ probe: shiftProbe, user, cash: cashTakenNow([], effectivePaymentDetails, methodKinds), branchId: saleHeaderBranchId })
  if (cashShiftRefused) return c.json(cashShiftRefused, 409)
  const paymentMethod = Array.from(new Set(effectivePaymentDetails.map((detail) => detail.method))).join(' + ')
  // YYYYMMDD-HHMMSS in Phnom Penh wall-clock time -- the receipt id encodes
  // the sale's own date+time (user, Aug 30 2026), with NO prefix (user,
  // Aug 31 2026: "Receipt no need RCP"; returns keep RET-/SRET-).
  // A client-provided number (an offline replay whose id was already printed
  // for the customer at queue time) is honored ONLY when it is a real
  // business receipt id -- historical RCP- ids still pass. Anything else,
  // including the old system's `NNNNNN@YYYY-MM-DD` form that the 2026-09-02
  // reconciliation pack wrote onto 15,004 rows (repaired by migration 0107),
  // is dropped and replaced by the server-minted id. Normalise rather than
  // 400: see normalizeClientReceiptNumber for why rejecting an offline
  // replay would strand a sale that really happened in the outbox forever.
  //
  // The probe below only picks a CANDIDATE. receipt_number has no UNIQUE
  // index (migration 0107 / lib/receiptNumber.ts), so a second till can
  // commit the same number between this probe and the write batch. The batch
  // therefore re-asserts uniqueness in-transaction (receiptNumberGuard in
  // step 5) and a lost race re-mints and retries, bounded -- see
  // RECEIPT_NUMBER_RETRY_LIMIT. `let` because a retry replaces it.
  let receiptNumber = clientReceiptNumber || await mintedReceiptNumberRead!
  // The sale is always stamped with the server clock; a client created_at is
  // only audited (lib/clientTimestamp.ts). An older claim was refused above.

  // isDelivery / deliveryFeeUsd / deliveryFeeKhr / deliveryFeePaidBy are
  // computed with the totals above, since the customer-paid portion is part
  // of the sale total. Only the contact lookup (real I/O) stays here.
  let deliveryContact: { id: number; name: string | null; phone: string | null; area: string | null; address: string | null } | null = null
  if (deliveryContactRead) deliveryContact = await deliveryContactRead || null
  // A driver deleted before this request is refused like one deleted during it (409), never saved as a sale with no driver.
  if (deliveryContactRead && !deliveryContact) {
    return c.json({ error: 'That delivery driver no longer exists. Choose another driver.', code: DELIVERY_CONTACT_MISSING_CODE }, 409)
  }

  // ---- 4. Insert the sale header (single statement -- see lib/db.ts's
  // batch() docs for why this can't be the same atomic unit as step 5) ----
  const branchRow = branchRowRead ? await branchRowRead : null
  // The snapshot embeds the receipt number, so a receipt-race retry rebuilds
  // it from the same inputs (and the same recordedAt) with the new number.
  const snapshotRecordedAt = new Date().toISOString()
  const buildCreationSnapshotFor = (snapshotReceiptNumber: string) => buildSaleCreationSnapshot({
      moneyPrecisionVersion: 1, calculatedTotalUsd, roundingAdjustmentUsd,
      origin: 'pos',
      noOpenShift: noShiftOpen(shiftProbe),
      recordedAt: snapshotRecordedAt,
      receiptNumber: snapshotReceiptNumber,
      actor: user,
      cashierId: actorId(user) ?? (body.cashier_id || null),
      cashierName: actorSnapshot(user),
      saleStatus,
      items: priced.map((item) => ({
        product_id: item.product_id,
        product_name: item.product_name,
        quantity: item.quantity,
        unitPriceUsd: item.unitPriceUsd,
        lineTotalUsd: item.lineTotalUsd,
      })),
      totalUsd,
      paymentMethod,
      paymentDetails: effectivePaymentDetails,
      amountPaidUsd,
      amountPaidKhr,
      changeUsd: nativeChange.changeUsd,
      changeKhr: nativeChange.changeKhr,
      isDelivery,
      deliveryContactName: deliveryContact?.name,
      deliveryContactPhone: deliveryContact?.phone,
      deliveryFeeUsd,
      deliveryActualCostUsd,
      customerSnapshot: customer || String(saleCustomerName ?? '').trim() ? {
        id: customer?.id ?? null,
        name: saleCustomerName,
      } : null,
      membershipSnapshot: customer?.membership_number ? {
        number: customer.membership_number,
        discountUsd: membershipDiscountUsd,
        discountKhr: membershipDiscountKhr,
        pointsRedeemed: membershipPointsRedeemed,
      } : null,
    })
  let creationSnapshotJson: string
  try {
    creationSnapshotJson = buildCreationSnapshotFor(receiptNumber)
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof SaleCreationSnapshotError) return c.json({ error: error.message }, 400)
    throw error
  }
  // A refusal is not answered here: it is the last statement of the write (PRICE_NEEDS_OK).
  const discountCheck = await checkSaleDiscount(db, { user, lines: discountLines, saleDiscountUsd: discountUsd, branchId: saleHeaderBranchId, customerId: customer?.id ?? null, requestId: clientRequestId, approval: body.discount_request_id,
    nameOf: discountedName, customerName: saleCustomerName, branchName: branchRow?.name || null })
  // Same fold as the search_normalized param below; a function so a
  // receipt-race retry can refold it around the new number.
  const saleSearchNormalizedFor = (searchReceiptNumber: string) => normalizeSearchText(
    [searchReceiptNumber, actorSnapshot(user), saleCustomerName, saleCustomerPhone, branchRow?.name, paymentMethod]
      .filter(Boolean)
      .join(' '),
  )
  const saleInsertStatement = {
    sql: `
      INSERT INTO sales (
        receipt_number, client_request_id, cashier_id, cashier_name, branch_id, branch_name,
        customer_id, customer_name, customer_phone, customer_address,
        payment_method, payment_details, payment_currency, exchange_rate,
        subtotal_usd, subtotal_khr, discount_usd, discount_khr, tax_usd, tax_khr, total_usd, total_khr,
        money_precision_version, calculated_total_usd, rounding_adjustment_usd,
        amount_paid_usd, amount_paid_khr, change_usd, change_khr, change_is_actual, change_exchange_rate,
        membership_discount_usd, membership_discount_khr, membership_points_redeemed,
        is_delivery, delivery_contact_id, delivery_contact_name, delivery_contact_phone, delivery_contact_address,
        delivery_fee_usd, delivery_fee_khr, delivery_fee_paid_by,
        delivery_actual_cost_usd, delivery_actual_cost_khr,
        loyalty_accrual, sale_status, delivery_pending, search_normalized, items, creation_snapshot_json, created_at, updated_at
      ) SELECT @receipt_number, @client_request_id, @cashier_id, @cashier_name, @branch_id, @branch_name,
        @customer_id, @customer_name, @customer_phone, @customer_address,
        @payment_method, @payment_details, @payment_currency, @exchange_rate,
        @subtotal_usd, @subtotal_khr, @discount_usd, @discount_khr, @tax_usd, @tax_khr, @total_usd, @total_khr,
        1, @calculated_total_usd, @rounding_adjustment_usd,
        @amount_paid_usd, @amount_paid_khr, @change_usd, @change_khr, @change_is_actual, @change_exchange_rate,
        @membership_discount_usd, @membership_discount_khr, @membership_points_redeemed,
        @is_delivery, @delivery_contact_id, @delivery_contact_name, @delivery_contact_phone, @delivery_contact_address,
        @delivery_fee_usd, @delivery_fee_khr, @delivery_fee_paid_by,
        @delivery_actual_cost_usd, @delivery_actual_cost_khr,
        ${loyaltyAccrualSql('@loyalty_accrual')}, @sale_status, @delivery_pending, @search_normalized, @items, @creation_snapshot_json, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      WHERE @customer_guard_id IS NULL OR EXISTS (
        SELECT 1 FROM customers
        WHERE id = @customer_guard_id
          AND COALESCE(is_anonymous, 0) = @customer_guard_is_anonymous
      )
    `,
    params: {
      receipt_number: receiptNumber,
      calculated_total_usd: calculatedTotalUsd,
      rounding_adjustment_usd: roundingAdjustmentUsd,
      client_request_id: saleWriteKey,
      // N13: the cashier snapshot is the AUTHENTICATED session's account, not
      // whatever the client put in the body. Before this, POST /api/sales was
      // the one history writer that trusted a client string outright
      // (`cashier_name: body.cashier_name`), so the actor stored on a sale was
      // whatever the caller sent -- and the frontend call sites disagreed about
      // whether to send the username or the full name. Both halves of the pair
      // come from the session so the id and the name can never describe two
      // different people (the rename cascade in lib/userIdentity.ts joins them
      // on cashier_id). body.cashier_id survives only as the fallback for a
      // request that somehow arrives without a session user.
      cashier_id: actorId(user) ?? (body.cashier_id || null),
      cashier_name: actorSnapshot(user),
      branch_id: body.branch_id || null,
      branch_name: branchRow?.name || null,
      customer_id: customer?.id || null,
      customer_guard_id: customerStateGuard?.id ?? null,
      customer_guard_is_anonymous: customerStateGuard?.isAnonymous ?? null,
      customer_name: saleCustomerName,
      customer_phone: saleCustomerPhone,
      // N21: normalized, not trusted. The POS sends the display address now,
      // but an out-of-date shell -- or a sale it queued offline and replayed
      // after the update -- still sends the raw Contact Options JSON out of
      // customers.address, and the server is the only place that catches that.
      // A plainly typed address passes through untouched.
      customer_address: saleCustomerAddress,
      // Write-time diacritic fold of this sale's own searchable text fields
      // (migration 0082) -- the same normalizeSearchText the typed query is
      // run through, so folded queries match folded storage. Read additively
      // by buildSalesSearchWhere; membership_number is joined from customers
      // at read time, so it stays out of this per-row blob.
      search_normalized: saleSearchNormalizedFor(receiptNumber),
      creation_snapshot_json: creationSnapshotJson,
      // Keep the legacy compatibility projection in sync with the canonical
      // sale_items rows.  The Sales list joins sale_items directly, but the
      // dashboard/export compatibility endpoint still reads this column for
      // older clients.  Build it from server-priced values so stale or
      // client-supplied totals can never leak into the compatibility view.
      items: JSON.stringify(priced.map((item) => ({
        product_id: item.product_id,
        product_name: item.product_name,
        quantity: item.quantity,
        applied_price_usd: item.canonicalMoney.appliedPriceUsd,
        applied_price_khr: item.canonicalMoney.appliedPriceKhr,
        base_price_usd: item.canonicalMoney.basePriceUsd,
        base_price_khr: item.canonicalMoney.basePriceKhr,
        product_discount_usd: Number(item.product_discount_usd) || 0,
        product_discount_khr: Number(item.product_discount_khr) || 0,
        manual_discount_usd: item.canonicalMoney.manualDiscountUsd,
        manual_discount_khr: item.canonicalMoney.manualDiscountKhr,
        total_usd: item.lineTotalUsd,
        total_khr: multiplyMoney4(item.lineTotalUsd,exchangeRate),
        cost_price_usd: item.costPriceUsd,
        cost_price_khr: item.costPriceKhr,
        branch_id: item.branch_id,
        batch_id: item.batch_id || null,
        batch_label: item.batch_label || null,
        batch_expiry_date: item.batch_expiry_date || null,
      }))),
      payment_method: paymentMethod,
      payment_details: JSON.stringify(effectivePaymentDetails),
      payment_currency: body.payment_currency || 'USD',
      exchange_rate: exchangeRate,
      loyalty_accrual: body.loyalty_accrual === false ? 0 : 1,
      subtotal_usd: subtotalUsd,
      subtotal_khr: multiplyMoney4(subtotalUsd,exchangeRate),
      discount_usd: discountUsd,
      discount_khr: discountKhr,
      tax_usd: taxUsd,
      tax_khr: multiplyMoney4(taxUsd,exchangeRate),
      total_usd: totalUsd,
      total_khr: totalKhr,
      amount_paid_usd: amountPaidUsd,
      amount_paid_khr: amountPaidKhr,
      change_usd: nativeChange.changeUsd,
      change_khr: nativeChange.changeKhr,
      change_is_actual: nativeChange.changeIsActual,
      change_exchange_rate: nativeChange.changeExchangeRate,
      membership_discount_usd: membershipDiscountUsd,
      membership_discount_khr: membershipDiscountKhr,
      membership_points_redeemed: membershipPointsRedeemed,
      is_delivery: isDelivery ? 1 : 0,
      delivery_contact_id: deliveryContact?.id || null,
      delivery_contact_name: deliveryContact?.name || null,
      delivery_contact_phone: deliveryContact?.phone || null,
      delivery_contact_address: deliveryDisplayAddress(deliveryContact?.address) || deliveryDisplayAddress(deliveryContact?.area) || null,
      delivery_fee_usd: isDelivery ? deliveryFeeUsd : 0,
      delivery_fee_khr: isDelivery ? deliveryFeeKhr : 0,
      // Same resolved value the total was computed from -- re-deriving it
      // here would let the stored payer disagree with the charged total.
      delivery_fee_paid_by: deliveryFeePaidBy,
      delivery_actual_cost_usd: deliveryActualCostUsd,
      delivery_actual_cost_khr: deliveryActualCostKhr,
      sale_status: saleStatus,
      delivery_pending: deliveryPending,
    },
  }

  // ---- 5. Atomically write the sale header, items, allocations, stock,
  // movement log, and creation audit. A stable write key lets every statement
  // resolve the new auto-generated sale id inside the same D1 transaction. ----
  let saleId = 0
  let recoveredCommittedCreate = false
  // The branch quantity each deduction left, straight out of the atomic batch (RETURNING on the stock update): exact for THIS
  // write, no extra statement, and immune to a second till selling a moment later. Empty on a recovered create (no results).
  const deductionReturns: Array<{ stmt: object; productId: number; branchId: number }> = []
  let createResults: Array<{ results?: Array<Record<string, unknown>> }> = []
  let createStatements: object[] = []
  let resolvedReceiptNumber = receiptNumber
  // Set only when every bounded retry lost the receipt race; the catch below
  // then answers receipt_number_conflict instead of guessing from the message.
  let receiptNumberRaceLost = false
  // In-batch uniqueness: the probe that minted receiptNumber ran outside this
  // transaction, so re-assert it here, in the same transaction ahead of the
  // header INSERT (before the loyalty redemptionGuard, which keeps its slot
  // directly above the INSERT).
  // Aborts via the same json_extract idiom as the other guards; because that
  // error text ("malformed JSON") is shared, the route attributes the failure
  // afterwards by re-probing the number (see the retry loop), never by message.
  const receiptNumberGuard = {
    sql: `SELECT CASE WHEN NOT EXISTS (
            SELECT 1 FROM sales WHERE receipt_number = @receipt_number
          ) THEN 1 ELSE json_extract('receipt_number_conflict', '$') END`,
    params: { receipt_number: receiptNumber } as Record<string, unknown>,
  }
  const saleCreationAuditDetails = (auditReceiptNumber: string) => JSON.stringify({
    kind: 'sale.creation',
    receiptNumber: auditReceiptNumber,
    itemCount: priced.length,
    totalUsd,
    saleStatus,
    origin: 'pos',
    ...(clientTime.adjusted ? { claimed_created_at: clientTime.claimed, received_at: snapshotRecordedAt, created_at_adjusted: true } : {}),
  })
  const saleCreationAuditStatement = {
    sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,details,table_name,record_id,new_value)
          SELECT @user_id,@user_name,'create','sale_creation',CAST(id AS TEXT),@details,'sales',CAST(id AS TEXT),@details
          FROM sales WHERE client_request_id = @sale_write_key AND client_request_id <> ''`,
    params: {
      user_id: actorId(user),
      user_name: actorSnapshot(user),
      details: saleCreationAuditDetails(receiptNumber),
      sale_write_key: saleWriteKey,
    } as Record<string, unknown>,
  }
  const saleDiscount = 'confirmed' in discountCheck ? discountCheck.confirmed : null
  const saleDiscountAudit = (discountReceiptNumber: string) => saleDiscount
    ? buildAuditStatement(offlineOwner.actor_id, actorSnapshot(user), 'discount_confirmed', 'sale', null, { receipt_number: discountReceiptNumber, ...saleDiscount }, undefined, { entityIdSubquery: {
      sql: "(SELECT CAST(id AS TEXT) FROM sales WHERE client_request_id = @sale_write_key AND client_request_id <> '')", params: { sale_write_key: saleWriteKey } } })
    : null
  const saleDiscountAuditStatement = saleDiscountAudit(receiptNumber)
  // Every statement that carries the receipt number, moved together.
  const adoptReceiptNumber = (next: string) => {
    Object.assign(saleDiscountAuditStatement ?? {}, saleDiscountAudit(next))
    receiptNumber = next
    resolvedReceiptNumber = next
    receiptNumberGuard.params.receipt_number = next
    saleInsertStatement.params.receipt_number = next
    saleInsertStatement.params.search_normalized = saleSearchNormalizedFor(next)
    saleInsertStatement.params.creation_snapshot_json = buildCreationSnapshotFor(next)
    saleCreationAuditStatement.params.details = saleCreationAuditDetails(next)
  }
  try {
    const statements: Array<{ sql: string; params: Record<string, unknown> }> = [
      capturedSourceGuard,
      receiptNumberGuard,
      ...(deliveryContact ? [buildDeliveryContactExistsGuard(deliveryContact.id)] : []),
      ...(redemptionGuard ? [redemptionGuard] : []),
      saleInsertStatement,
      {
        // D1 batch rolls back only on an exception, not a zero-row INSERT.
        // Fail the transaction if the guarded header SELECT saw a customer
        // state change and therefore did not create the target sale.
        sql: `SELECT CASE WHEN EXISTS (
                SELECT 1 FROM sales
                WHERE client_request_id = @sale_write_key AND client_request_id <> ''
              ) THEN 1 ELSE json_extract('customer_state_conflict', '$') END`,
        params: { sale_write_key: saleWriteKey },
      },
    ]
    // Damaged stock is stock too: guard and consume each lot inside the same
    // batch instead of relying on a best-effort compensation write.
    if (shouldDeductStock) {
      for (const item of damagedItems) {
        statements.push({
          sql: `SELECT CASE WHEN EXISTS (
                  SELECT 1 FROM damaged_stock_lots
                  WHERE id = @lot_id AND product_id = @product_id
                    AND quantity_remaining >= @quantity
                ) THEN 1 ELSE json_extract('damaged_stock_conflict', '$') END`,
          params: {
            lot_id: Number(item.damaged_lot_id),
            product_id: item.product_id,
            quantity: item.quantity,
          },
        }, {
          sql: `UPDATE damaged_stock_lots
                SET quantity_remaining = quantity_remaining - @quantity, updated_at = datetime('now')
                WHERE id = @lot_id AND product_id = @product_id AND quantity_remaining >= @quantity`,
          params: {
            lot_id: Number(item.damaged_lot_id),
            product_id: item.product_id,
            quantity: item.quantity,
          },
        })
      }
    }
    // The preflight above improves the cashier response, but it cannot guard
    // a concurrent lot attribution/update. Re-evaluate the exact same
    // aggregate-minus-all-positive-known-lots predicate in this D1 batch
    // before any sale/item/stock write. Inactive lots intentionally count:
    // their stock is still known provenance and cannot be sold as unrecorded.
    if (shouldDeductStock) {
      for (const request of requestedUnlottedByKey.values()) {
        statements.push({
          sql: `SELECT CASE WHEN
                  COALESCE((SELECT quantity FROM branch_stock
                            WHERE product_id = @product_id AND branch_id = @branch_id), 0)
                  - COALESCE((SELECT SUM(bbs.quantity)
                              FROM branch_batch_stock bbs
                              JOIN product_batches pb ON pb.id = bbs.batch_id
                              WHERE pb.variant_product_id = @product_id
                                AND bbs.branch_id = @branch_id
                                AND bbs.quantity > 0), 0)
                  >= @quantity
                THEN 1 ELSE json_extract('unlotted_stock_conflict', '$') END`,
          params: { product_id: request.productId, branch_id: request.branchId, quantity: request.quantity },
        })
      }
    }
    const allocationReleasedAt = shouldDeductStock ? null : new Date().toISOString()
    for (const [itemIndex, item] of priced.entries()) {
      statements.push({
        sql: `WITH current_batch AS (
                SELECT pb.id AS batch_id, pb.lot_code, pb.expiry_date
                FROM product_batches pb
                JOIN branch_batch_stock bbs
                  ON bbs.batch_id = pb.id
                 AND bbs.branch_id = @branch_id
                 AND bbs.quantity >= @quantity
                WHERE pb.id = @batch_id
                  AND pb.variant_product_id = @product_id
                  AND pb.is_active = 1
                LIMIT 1
              ), current_line AS (
                SELECT b.id AS branch_id,
                       cb.batch_id, cb.lot_code, cb.expiry_date
                FROM branches b
                JOIN products p ON p.id = @product_id
                LEFT JOIN current_batch cb ON 1 = 1
                WHERE b.id = @branch_id
                  AND ${sellingBranchConditionSql('b')}
                  AND (@batch_id IS NULL OR cb.batch_id IS NOT NULL)
                LIMIT 1
              )
              INSERT INTO sale_items (
                sale_id, product_id, product_name, quantity, applied_price_usd, applied_price_khr,
                cost_price_usd, cost_price_khr, total_usd, total_khr, branch_id,
                price_mode, product_discount_type, product_discount_label, product_discount_usd, product_discount_khr,
                base_price_usd, base_price_khr, manual_discount_type, manual_discount_value, manual_discount_usd, manual_discount_khr,
                batch_id, batch_label, batch_expiry_date, damaged_lot_id, pricing_snapshot_json
              )
              VALUES (
                CASE WHEN EXISTS (SELECT 1 FROM current_line) THEN (
                  SELECT id FROM sales
                  WHERE client_request_id = @sale_write_key AND client_request_id <> ''
                ) ELSE NULL END,
                @product_id, @product_name, @quantity, @applied_price_usd, @applied_price_khr,
                @cost_price_usd, @cost_price_khr, @total_usd, @total_khr, @branch_id,
                @price_mode, @product_discount_type, @product_discount_label, @product_discount_usd, @product_discount_khr,
                @base_price_usd, @base_price_khr, @manual_discount_type, @manual_discount_value, @manual_discount_usd, @manual_discount_khr,
                (SELECT batch_id FROM current_line),
                (SELECT lot_code FROM current_line),
                (SELECT expiry_date FROM current_line),
                @damaged_lot_id, @pricing_snapshot_json
              )`,
        params: {
          sale_write_key: saleWriteKey,
          product_id: item.product_id,
          product_name: item.product_name,
          quantity: item.quantity,
          applied_price_usd: item.canonicalMoney.appliedPriceUsd,
          applied_price_khr: item.canonicalMoney.appliedPriceKhr,
          cost_price_usd: item.costPriceUsd,
          cost_price_khr: item.costPriceKhr,
          total_usd: item.lineTotalUsd,
          total_khr: multiplyMoney4(item.lineTotalUsd,exchangeRate),
          branch_id: item.branch_id,
          price_mode: item.price_mode || 'selling',
          product_discount_type: item.product_discount_type || null,
          product_discount_label: item.product_discount_label || null,
          product_discount_usd: newSaleMoney4(item.product_discount_usd),
          product_discount_khr: newSaleMoney4(item.product_discount_khr),
          // The canonical helper has already resolved missing/legacy paired
          // prices and derived both manual discount currencies from USD. Do
          // not trust client KHR snapshots here: stale cached carts are one
          // of the inputs this boundary must repair before persistence.
          base_price_usd: item.canonicalMoney.basePriceUsd,
          base_price_khr: item.canonicalMoney.basePriceKhr,
          manual_discount_type: item.manual_discount_type || null,
          manual_discount_value: item.canonicalDiscountValue,
          manual_discount_usd: item.canonicalMoney.manualDiscountUsd,
          manual_discount_khr: item.canonicalMoney.manualDiscountKhr,
          batch_id: item.batch_id || null,
          damaged_lot_id: item.damaged_lot_id || null,
          pricing_snapshot_json:item.pricing_snapshot_json,
        },
      })
      // Persist exact lot lineage immediately after this line and before the
      // next sale_item INSERT. D1 executes this statement list sequentially
      // in one transaction, so the latest item for this new sale is the row
      // directly above. A NOT NULL/constraint failure here now aborts the
      // same batch as item, stock, and movement writes; returns/cancels can
      // never lose their lot source while checkout still succeeds.
      const allocationTakes = item.batch_id && item.branch_id
        ? [{
            batchId: item.batch_id,
            lotCode: item.batch_label || null,
            expiryDate: item.batch_expiry_date || null,
            quantity: item.quantity,
          } as FifoLotTake]
        : autoAllocationsByItemIndex.get(itemIndex) || []
      if (item.branch_id && !item.damaged_lot_id) {
        for (const take of allocationTakes) {
          statements.push({
            sql: `WITH current_batch AS (
                    SELECT pb.id AS batch_id, pb.lot_code, pb.expiry_date
                    FROM product_batches pb
                    JOIN branch_batch_stock bbs
                      ON bbs.batch_id = pb.id
                     AND bbs.branch_id = @branch_id
                     AND bbs.quantity >= @quantity
                    JOIN branches b
                      ON b.id = bbs.branch_id
                     AND ${sellingBranchConditionSql('b')}
                    WHERE pb.id = @batch_id
                      AND pb.variant_product_id = @product_id
                      AND pb.is_active = 1
                    LIMIT 1
                  )
                  INSERT INTO sale_item_batch_allocations (sale_item_id, batch_id, branch_id, quantity, lot_code, expiry_date, released_quantity, released_at)
                  VALUES (
                    CASE WHEN EXISTS (SELECT 1 FROM current_batch)
                      THEN (SELECT id FROM sale_items WHERE sale_id = (
                        SELECT id FROM sales
                        WHERE client_request_id = @sale_write_key AND client_request_id <> ''
                      ) ORDER BY id DESC LIMIT 1)
                      ELSE NULL END,
                    (SELECT batch_id FROM current_batch),
                    @branch_id, @quantity,
                    (SELECT lot_code FROM current_batch),
                    (SELECT expiry_date FROM current_batch),
                    @released_quantity, @released_at
                  )`,
            params: {
              sale_write_key: saleWriteKey,
              product_id: item.product_id,
              batch_id: take.batchId,
              branch_id: item.branch_id,
              quantity: take.quantity,
              released_quantity: shouldDeductStock ? 0 : take.quantity,
              released_at: allocationReleasedAt,
            },
          })
        }
      }
      // A damaged-source line's stock ALREADY moved (the lot draw above);
      // only its ledger entry rides this batch. Regular branch/batch
      // deductions never apply to it.
      if (item.damaged_lot_id && item.branch_id && shouldDeductStock) {
        statements.push({
          // The units leave the HELD lot, so the movement carries that lot's own
          // cost (NULL = unknown), never today's catalog cost for the product.
          sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id, movement_type, quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reference_id, user_id, user_name)
                VALUES (@product_id, @product_name, @branch_id, '${DAMAGE_OUT_MOVEMENT}', @quantity,
                  (SELECT unit_cost_usd FROM damaged_stock_lots WHERE id = @damaged_lot_id), NULL,
                  (SELECT unit_cost_usd * @cost_quantity FROM damaged_stock_lots WHERE id = @damaged_lot_id), NULL,
                  (SELECT id FROM sales WHERE client_request_id = @sale_write_key AND client_request_id <> ''), @user_id, @user_name)`,
          params: {
            product_id: item.product_id,
            product_name: item.product_name,
            branch_id: item.branch_id,
            quantity: -item.quantity,
            cost_quantity: item.quantity,
            damaged_lot_id: Number(item.damaged_lot_id),
            sale_write_key: saleWriteKey,
            user_id: actorId(user),
            user_name: actorSnapshot(user),
          },
        })
      }
      if (item.batch_id && item.branch_id && shouldDeductStock && !item.damaged_lot_id) {
        // Strict (no MAX(0) clamp): under a race two sales can both pass the
        // plain-read availability check above, so the deduction itself is the
        // real guard -- an oversell of this lot violates branch_batch_stock's
        // CHECK(quantity >= 0) (migration 0058) and rolls the whole sale back.
        statements.push(decrementBatchStockStrictStatement(item.batch_id, item.branch_id, item.quantity))
      }
      // Z0: a multi-lot auto-allocated line (batch_id stays NULL) deducts
      // each allocated lot, same strictness as the explicit pick above.
      // Allocation is clamped to availability read moments ago, so an abort
      // here means a genuine concurrent draw on the same lot.
      if (!item.batch_id && item.branch_id && shouldDeductStock && !item.damaged_lot_id) {
        for (const take of autoAllocationsByItemIndex.get(itemIndex) || []) {
          statements.push(decrementBatchStockStrictStatement(take.batchId, item.branch_id, take.quantity))
        }
      }
      if (item.branch_id && shouldDeductStock && !item.damaged_lot_id) {
        // Plain subtraction, NOT MAX(0, ...): the availability check at step 2
        // is a non-atomic read, so a concurrent sale of the last unit could
        // slip past it. branch_stock's CHECK(quantity >= 0) (migration 0058)
        // turns that race into a real constraint failure that aborts this
        // atomic batch -- the sale is rejected (see the catch below), never
        // silently clamped to 0 with stock quietly lost.
        // (The INSERT ... VALUES (..., 0) branch only fires when no row exists,
        // which the availability check already rejects for any positive qty.)
        const deduction = {
          sql: `INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (@product_id, @branch_id, 0)
                ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = branch_stock.quantity - @quantity RETURNING quantity`,
          params: { product_id: item.product_id, branch_id: item.branch_id, quantity: item.quantity },
        }
        statements.push(deduction)
        deductionReturns.push({ stmt: deduction, productId: item.product_id, branchId: item.branch_id as number })
        // 0084: an explicit lot pick stamps the movement; a no-pick line
        // stamps its single auto-allocated lot only when that lot covered
        // the WHOLE quantity (a partial draw with a legacy-aggregate
        // remainder, or a multi-lot spread, stays NULL -- the per-lot
        // detail lives in sale_item_batch_allocations).
        const autoTakes = autoAllocationsByItemIndex.get(itemIndex) || []
        const movementBatchId = item.batch_id
          || (autoTakes.length === 1 && autoTakes[0].quantity === item.quantity ? autoTakes[0].batchId : null)
        statements.push({
          sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id, movement_type, quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reference_id, user_id, user_name, batch_id)
                VALUES (@product_id, @product_name, @branch_id, 'sale', @quantity, @unit_cost_usd, @unit_cost_khr, @total_cost_usd, @total_cost_khr,
                  (SELECT id FROM sales WHERE client_request_id = @sale_write_key AND client_request_id <> ''), @user_id, @user_name, @batch_id)`,
          params: {
            product_id: item.product_id,
            product_name: item.product_name,
            branch_id: item.branch_id,
            quantity: -item.quantity,
            unit_cost_usd: item.costPriceUsd,
            unit_cost_khr: item.costPriceKhr,
            total_cost_usd: item.costPriceUsd == null ? null : multiplyMoney4(item.costPriceUsd, item.quantity),
            total_cost_khr: item.costPriceKhr == null ? null : multiplyMoney4(item.costPriceKhr, item.quantity),
            sale_write_key: saleWriteKey,
            user_id: actorId(user),
            user_name: actorSnapshot(user),
            batch_id: movementBatchId,
          },
        })
        // Keep products.stock_quantity (the all-branches rollup shown on the
        // Products page and used for low-stock checks) in lockstep with the
        // branch_stock deduction above. Previously only branch_stock moved on
        // a sale, so Products/Inventory pages kept showing pre-sale numbers
        // until something else happened to touch that product's row.
        statements.push({
          sql: `UPDATE products SET stock_quantity = MAX(0, stock_quantity - @quantity), updated_at = CURRENT_TIMESTAMP WHERE id = @product_id`,
          params: { product_id: item.product_id, quantity: item.quantity },
        })
      }
    }
    statements.push(
      {sql:'DELETE FROM sale_mutation_guards',params:{}},
      canonicalSaleChildrenGuard(saleWriteKey),
      {sql:'DELETE FROM sale_mutation_guards',params:{}},
      {
      sql: `SELECT CASE WHEN COALESCE((
              SELECT COUNT(*) FROM sale_items WHERE sale_id = (
                SELECT id FROM sales
                WHERE client_request_id = @sale_write_key AND client_request_id <> ''
              )
            ), 0) = @item_count
            THEN 1 ELSE json_extract('sale_create_incomplete', '$') END`,
      params: { sale_write_key: saleWriteKey, item_count: priced.length },
    }, saleCreationAuditStatement, ...(saleDiscountAuditStatement ? [saleDiscountAuditStatement] : []), ...(saleDiscount?.request_id ? [discountUsedStatement(saleDiscount.request_id, saleWriteKey)] : []),
    ...('refusal' in discountCheck ? [PRICE_NEEDS_OK] : []))
    // Receipt-race retry. A failed batch rolled back completely, so re-running
    // it with a fresh number re-evaluates every guard (stock, pricing,
    // customer) from scratch. Retry ONLY when the failure is attributable to
    // the receipt number: this request's own sale is absent (a committed own
    // sale is a lost response, reconciled below as a replay) and another sale
    // now holds the number. Anything else falls through unchanged.
    for (let attempt = 0; ; attempt++) {
      try {
        createResults = await executeStockTransaction(db, statements, 'retry') as typeof createResults
        createStatements = statements
        break
      } catch (batchError) {
        if (productStockGuardError(batchError) || stoppedForPrice(batchError)) throw batchError
        const ownSale = await db.prepare(`SELECT 1 AS hit FROM sales
          WHERE client_request_id=@sale_write_key AND client_request_id<>'' LIMIT 1`)
          .get({ sale_write_key: saleWriteKey })
        if (ownSale || !(await receiptNumberTaken(receiptNumber))) throw batchError
        if (attempt >= RECEIPT_NUMBER_RETRY_LIMIT) {
          receiptNumberRaceLost = true
          throw batchError
        }
        adoptReceiptNumber(await uniqueBusinessDateTimeNumber('', receiptNumbersTaken))
      }
    }
    const createdSale = await db.prepare(`SELECT id,receipt_number FROM sales
      WHERE client_request_id=@sale_write_key AND client_request_id<>'' LIMIT 1`)
      .get<{ id: number; receipt_number: string }>({ sale_write_key: saleWriteKey })
    if (!createdSale?.id) throw new Error('sale_create_identity_missing')
    saleId = Number(createdSale.id)
  } catch (error) {
    const message = (error as Error).message || ''
    // If D1 committed the batch but its response was lost, its retry can hit
    // the unique write key. Reconcile only a sale with durable lines; an old
    // header-only row is never promoted to a successful replay. Every refusal
    // below comes after this look: a sale that is saved is never refused.
    const committedSale = await db.prepare(`SELECT id,receipt_number,cashier_id,
      (SELECT COUNT(*) FROM sale_items WHERE sale_id=sales.id) AS item_count
      FROM sales WHERE client_request_id=@sale_write_key AND client_request_id<>'' LIMIT 1`)
      .get<{ id: number; receipt_number: string; cashier_id: number | null; item_count: number }>({ sale_write_key: saleWriteKey })
    if (committedSale && committedSale.cashier_id !== offlineOwner.actor_id) return c.json(offlineSaleOwnerMismatch(), 409)
    if (committedSale && Number(committedSale.item_count) > 0) {
      saleId = Number(committedSale.id)
      resolvedReceiptNumber = committedSale.receipt_number
      recoveredCommittedCreate = true
    } else {
      if (committedSale) {
        return c.json({
          error: 'This sale was not completely recorded. Keep the original sale details and ask an administrator to recover it.',
          code: 'sale_incomplete',
        }, 409)
      }
      if ('refusal' in discountCheck && stoppedForPrice(error)) return c.json(discountCheck.refusal, 409)
      const stockGuard = productStockGuardError(error)
      if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
      // Checked BEFORE the generic guesses below: the receipt guard fails
      // with the same "malformed JSON" text as the pricing/loyalty guards, and
      // a UNIQUE failure on the column (should an index ever exist) matches
      // the catch-all /constraint failed/ that answers stock_conflict. Neither
      // is a stock shortage, and a retry with the same body mints afresh.
      if (receiptNumberRaceLost || /UNIQUE constraint failed:\s*sales\.receipt_number/i.test(message)) {
        return c.json({
          error: 'Another sale took this receipt number at the same moment. Nothing was recorded. Try the sale again.',
          code: 'receipt_number_conflict',
        }, 409)
      }
      if (/malformed JSON/i.test(message)) {
        // The guard compares every column of the product rows, so stock that moved in the window trips it too: say which.
        const sourceConflict = await classifyPricingSourceConflict(db, products, pricingRuleRows, pricingRulesSince)
        if (sourceConflict === 'pricing') return c.json({error:'Pricing changed before the sale was saved. Review the current quote.',code:'sale_pricing_quote_conflict'},409)
        if (sourceConflict === 'stock') return c.json({error:SALE_STOCK_CHANGED_ERROR,code:SALE_STOCK_CHANGED_CODE},409)
      }
      if (deliveryContact && isDeliveryContactMissingError(error)) {
        return c.json({ error: 'That delivery driver no longer exists. Choose another driver.', code: DELIVERY_CONTACT_MISSING_CODE }, 409)
      }
      if (redemptionGuard && /malformed JSON/i.test(message)) {
        return c.json({ error: 'Membership points or checkout state changed before the sale was recorded. Refresh and try again.', code: 'loyalty_redemption_conflict' }, 409)
      }
      if (customerStateGuard) {
        const currentCustomer = await db.prepare('SELECT is_anonymous FROM customers WHERE id=?')
          .get<{ is_anonymous: number | null }>([customerStateGuard.id])
        if (!currentCustomer || Number(currentCustomer.is_anonymous || 0) !== customerStateGuard.isAnonymous) {
          return c.json({ error: 'The selected customer changed before the sale was saved. Review the customer and try again.', code: 'customer_state_conflict' }, 409)
        }
      }
      if (/NOT NULL constraint failed:\s*(?:sale_items\.sale_id|sale_item_batch_allocations\.sale_item_id)/i.test(message)) {
        return c.json({
          error: SALE_IDENTITY_CONFLICT_ERROR,
          code: SALE_IDENTITY_CONFLICT_CODE,
        }, 409)
      }
      // A CHECK(quantity >= 0) failure means a concurrent sale consumed the
      // stock between this request's availability read and its write -- report
      // it as the same 409 an up-front shortage gets, not an opaque 500, so the
      // client retries/refreshes rather than treating it as a server fault.
      if (/CHECK constraint|constraint failed|malformed JSON/i.test(message)) {
        return c.json({ error: 'Insufficient stock: another sale took the last units while this one was being recorded. Refresh and try again.', code: 'stock_conflict' }, 409)
      }
      return c.json(unexpectedFailureBody('sales', error, 'Failed to record sale items.', 'sale_items_write_failed'), 500)
    }
  }

  // Stock visibility: /api/products/search refreshes every cached page's
  // rows and stock live on each read (routes/products.ts
  // refreshCachedProductRows), so this deduction shows on every till at once.
  // 'stock' still turns over the pages whose MEMBERSHIP depends on stock
  // (stockState/issueState filters) and the portal. Bumping 'products' here
  // used to discard every cached catalog page on every sale (I2-1).
  // W3 Slice A: the bump is awaited here, after the commit and before the response, so the next read by this till (and the bell's
  // fresh read) already keys on the new version; the broadcast follows it and stays off the response path.
  await bumpVersions(c.env, ['stock', 'sales'])
  // A sale that carries a courier cost adds a row to the Expenses list, which no longer reloads on a sales push.
  if (deliveryActualCostUsd != null) c.executionCtx.waitUntil(broadcast(c.env, 'fees', { action: 'update' }))
  // Owner, 6 Oct 2026: a low or out-of-stock alert fires when THIS sale crosses the threshold, once per crossing.
  // recordStockCrossings reads the branch quantity AFTER the commit, inside this waitUntil (never before the
  // response), so two tills selling at the same moment cannot hide a crossing from each other. It also runs for a
  // replayed create (a lost response): the claim keys make that safe, and the first attempt's hook may never have run.
  c.executionCtx.waitUntil(recordStockCrossings(c.env, {
    saleId,
    lines: stockCheckItems.map((item) => {
      // The quantity this very deduction left (the LAST one for a product on several lines); absent when the create was recovered.
      const returned = deductionReturns.filter((entry) => entry.productId === item.product_id && entry.branchId === item.branch_id).pop()
      const row = returned ? createResults[createStatements.indexOf(returned.stmt)]?.results?.[0] : undefined
      const after = row ? Number(row.quantity) : NaN
      return { productId: item.product_id, branchId: item.branch_id as number, quantity: item.quantity, ...(Number.isFinite(after) ? { after } : {}) }
    }),
  }))
  if (recoveredCommittedCreate) {
    return c.json({ id: saleId, receiptNumber: resolvedReceiptNumber, duplicate: true, offline_owner: offlineOwner, client_request_id: clientRequestId, sale: await authoritativeSaleSnapshot(db,saleId) })
  }
  // A method typed at the till joins the configured list (user, Sep 4 2026).
  // `settings` is bumped only when the merge actually added something, so a normal
  // checkout costs no invalidation. The settings bump is awaited like the sale's own (lib/cache.ts: bump before responding): a peer that refetches Settings on the push must not re-cache the
  // old payment-method list under the old version. Neither step can fail the sale: registerUsedPaymentMethods swallows its own errors and the bump is guarded here.
  const addedPaymentMethods = await registerUsedPaymentMethods(c.env, { payment_method: paymentMethod, payment_details: effectivePaymentDetails })
  if (addedPaymentMethods.length) {
    try { await bumpVersion(c.env, 'settings') } catch (error) { console.error('[sales] settings cache version bump failed after a new payment method was registered', error) }
  }
  c.executionCtx.waitUntil(sendTelegramEvent(c.env, {
    type: 'sales',
    // Receipt-summary shape (lib/telegram.ts formatSaleTelegramLines): status,
    // date, INV, cashier, customer + tel, item lines with per-line discount,
    // delivery service, total / discount / net / paid, driver.
    lines: formatSaleTelegramLines({
      status: saleStatus,
      receiptNumber,
      cashier: actorSnapshot(user),
      customer: saleCustomerName,
      phone: saleCustomerPhone,
      branch: branchRow?.name || null,
      items: priced.map((item) => ({ name: item.product_name, quantity: item.quantity, unitPriceUsd: item.unitPriceUsd, basePriceUsd: Number(item.base_price_usd) || null, lineTotalUsd: item.lineTotalUsd, promotionLabel: item.product_discount_label || null })),
      exchangeRate,
      isDelivery,
      deliveryFeeUsd,
      deliveryPaidBy: deliveryFeePaidBy,
      driver: deliveryContact,
      subtotalUsd: round2(subtotalUsd),
      discountUsd: round2(discountUsd + membershipDiscountUsd),
      taxUsd,
      totalUsd,
      totalKhr,
      paidUsd: amountPaidUsd,
      paidKhr: amountPaidKhr,
      changeUsd: nativeChange.changeUsd,
      changeKhr: nativeChange.changeKhr,
      paymentMethod,
    }),
  }).catch((error) => console.error('[telegram] sale notification failed', error)))

  return c.json({
    id: saleId,
    receiptNumber,
    offline_owner: offlineOwner,
    client_request_id: clientRequestId,
    sale: await authoritativeSaleSnapshot(db, saleId),
    moneyPrecisionVersion: 1,
    calculatedTotalUsd,
    roundingAdjustmentUsd,
    subtotalUsd,
    discountUsd,
    membershipDiscountUsd,
    membershipDiscountKhr,
    membershipPointsRedeemed,
    taxUsd,
    totalUsd,
    totalKhr,
    changeUsd: nativeChange.changeUsd,
    changeKhr: nativeChange.changeKhr,
    changeIsActual: nativeChange.changeIsActual,
    changeExchangeRate: nativeChange.changeExchangeRate,
    saleStatus,
    itemCount: priced.length,
  })
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof SaleMoneyContractError || error instanceof MoneyPrecisionError || error instanceof SaleItemPricingError) return c.json({ error: error.message, code: error.code }, 400)
    throw error
  }
}
app.post('/', recordSale)
app.post('/discount-requests', recordSale)

app.get('/discount-approvers', async (c) => {
  c.header('Cache-Control','private, no-store')
  if (!hasAnyPermission(c.get('user'), ['pos', 'sales'])) return c.json({ error: 'You do not have permission to perform this action' }, 403)
  return c.json({ approvers: await discountApprovers(getDb(c.env), Number(c.get('user').id)) })
})

// What waits for the person who asks: the bell and its pop-up read this when a request is announced, not on a clock of their own.
app.get('/discount-requests', async (c) => {
  c.header('Cache-Control','private, no-store')
  return c.json({ requests: await waitingDiscounts(getDb(c.env), c.get('user')) })
})

app.get('/discount-requests/:id', async (c) => {
  c.header('Cache-Control','private, no-store')
  const row = await ownDiscountRequest(getDb(c.env), c.req.param('id'), Number(c.get('user').id))
  return row ? c.json({ request: discountRequestForTill(row) }) : c.json({ error: 'Not found' }, 404)
})

app.post('/discount-requests/:id/end', async (c) => {
  const ended = await endDiscountRequest(getDb(c.env), c.req.param('id'), c.get('user'))
  if (ended) c.executionCtx.waitUntil(broadcast(c.env, 'pendingActions', { id: Number(c.req.param('id')), status: 'ended', action: 'discount' }))
  return c.json({ ended })
})

// PATCH /api/sales/:id/status -- change a sale's lifecycle status
// (completed / awaiting_payment / awaiting_delivery / cancelled; the two
// return statuses are set by the returns flow only).
//
// Rebuilt in Part 383 on lib/saleTransitions.ts's held() invariant: per
// line, held(status) = quantity - alreadyReturned for statuses where the
// goods are out or reserved (completed/awaiting_payment/awaiting_delivery/
// partial_return/returned) and 0 only for cancelled; every transition moves exactly
// held(new) - held(old) on branch stock, the product total, AND the
// line's batch, as new movements (never by editing old ones). That closed
// the old boolean was/willBeDeducted logic's holes: partial_return ->
// cancelled restored nothing (un-returned units vanished), completed ->
// awaiting_payment restored the FULL quantity even when part had already
// come back through a return, and re-deducting transitions skipped batch
// stock. Cancelling requires a reason (+ note for 'other') and can record
// a lost fee into the fees ledger; un-cancelling goes back only to
// status_before_cancel and removes that fee row.

type SaleItemRow = {
  id: number
  product_id: number | null
  product_name: string | null
  quantity: number
  cost_price_usd: number | null
  cost_price_khr: number | null
  branch_id: number | null
  batch_id: number | null
}

// A refusal the bulk library worded for the operator travels as is; a malformed body is a 400; anything else keeps
// its detail in the log and answers with fixed text.
function saleBulkFailure(c: Context, error: unknown, fallback: string, code: string): Response {
  if (error instanceof SaleBulkError) return c.json({ error: error.message, ...error.details }, error.statusCode)
  if (error instanceof SyntaxError) return c.json({ error: 'The request body must be valid JSON.', code: 'invalid_json_body' }, 400)
  const authored = authoredFailureMessage(error)
  return authored === null ? c.json(unexpectedFailureBody('sales', error, fallback, code), 500) : c.json({ error: authored }, 500)
}

app.post('/bulk-status', async (c) => {
  try {
    const result = await applySaleBulkStatus(c.env, c.get('user'), await c.req.json(), branchRedirectTarget(c),
      // Restoring sales in bulk takes their stock back out: one alert message per branch and tier for the whole batch.
      (lines) => c.executionCtx.waitUntil(recordStockCrossings(c.env, { saleId: null, lines })))
    await bumpBulkStatus(c.env, result)
    c.executionCtx.waitUntil(announceBulkStatus(c.env))
    return c.json(result)
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json(productStockGuardAnswer(stockGuard), 409)
    return saleBulkFailure(c, error, 'Failed to change the sale status.', 'sale_bulk_status_failed')
  }
})

app.post('/bulk-update', async (c) => {
  try {
    const result = await applySaleBulkUpdate(c.env, c.get('user'), await c.req.json())
    // A preview wrote nothing: no cache bump, no broadcast.
    if (!('preview' in result)) {
      await bumpSaleBulkUpdate(c.env, result.action?.kind)
      c.executionCtx.waitUntil(announceSaleBulkUpdate(c.env, result.action?.kind))
    }
    return c.json(result)
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (isLoyaltyAssignmentError(error)) return c.json({ error: LOYALTY_REASSIGNMENT_MESSAGE, code: LOYALTY_REASSIGNMENT_CODE }, 409)
    return saleBulkFailure(c, error, 'Failed to update the sales.', 'sale_bulk_update_failed')
  }
})

// The receipt lookup and mutation must hash precisely the same request.
export function saleStatusReceiptCanonical(id: number, body: Record<string, unknown>): Record<string, unknown> {
  const saleStatus = String(body.sale_status || '')
  if (body.payment_details !== undefined) return {
    sale_id: id, sale_status: saleStatus, payment_details: body.payment_details,
    expected_exchange_rate: body.expected_exchange_rate,
    replace_existing_payment: body.replace_existing_payment === true,
  }
  return {
    sale_id: id, sale_status: saleStatus,
    expected_updated_at: getExpectedUpdatedAt(body) ?? null,
    notes_present: body.notes !== undefined,
    notes: body.notes === undefined ? null : body.notes == null ? null : String(body.notes),
    cancel_reason: saleStatus === 'cancelled' ? normalizeCancelReason(body.cancel_reason) : null,
    cancel_note: saleStatus === 'cancelled' ? String(body.cancel_note || '').trim() || null : null,
    cancel_fee_usd: saleStatus === 'cancelled' ? round2(Math.max(0, Number(body.cancel_fee_usd) || 0)) : 0,
    cancel_fee_khr: saleStatus === 'cancelled' ? Math.max(0, Math.round(Number(body.cancel_fee_khr) || 0)) : 0,
    cancel_fee_note: saleStatus === 'cancelled' ? String(body.cancel_fee_note || '').trim() || null : null,
    skip_stock: body.skip_stock === true || String(body.skip_stock ?? '') === 'true',
  }
}

// POST carries the frozen body privately, but this endpoint only reads receipts.
// A missing receipt is unresolved: the original request may still be running.
app.post('/:id/status-receipt', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'sales', 'status') !== 'full') return c.json({ error: 'You do not have permission to perform this action' }, 403)
  const body = await c.req.json<Record<string, unknown>>()
  const requestId = normalizeClientRequestId(body.client_request_id)
  const id = Number(c.req.param('id'))
  if (!requestId || !Number.isSafeInteger(id) || id <= 0) return c.json({ error: 'A sale and request identity are required.' }, 400)
  const db = getDb(c.env)
  const settlement = body.payment_details !== undefined
  const digest = await saleMutationDigest(saleStatusReceiptCanonical(id, body))
  const receipt = settlement
    ? await db.prepare(`SELECT request_digest,response_json FROM sale_mutation_receipts WHERE actor_id=@actor AND mutation_kind='settlement' AND request_id=@request`)
      .get<{ request_digest: string; response_json: string }>({ actor: user.id, request: requestId })
    : await db.prepare(`SELECT request_digest,response_json FROM sale_record_events WHERE source_kind='sale_status' AND source_id=@source AND generation=0`)
      .get<{ request_digest: string; response_json: string }>({ source: `actor:${Number(user.id)}:request:${requestId}` })
  c.header('Cache-Control', 'no-store')
  if (!receipt) return c.json({ committed: false })
  if (receipt.request_digest !== digest) return c.json({ error: 'Request identity was used for different sale data.', code: 'idempotency_conflict' }, 409)
  return c.json({ committed: true, response: JSON.parse(receipt.response_json || '{}') })
})

export function saleLineReceiptCanonical(id: number, kind: 'add_items' | 'amendment', body: Record<string, unknown>): Record<string, unknown> {
  const shared = { notes: String(body.notes || '').trim().slice(0, 500) || null, expected_exchange_rate: body.expected_exchange_rate,
    ...(Object.prototype.hasOwnProperty.call(body,'expected_header_quote') ? {expected_header_quote:body.expected_header_quote}:{}),
    ...(Object.prototype.hasOwnProperty.call(body,'pricing_quote') ? {pricing_quote:body.pricing_quote}:{}),
    ...(Object.prototype.hasOwnProperty.call(body,'money_precision_version') ? { money_precision_version: body.money_precision_version } : {}),
    ...(Object.prototype.hasOwnProperty.call(body,'selling_price_input_usd') ? { selling_price_input_usd: body.selling_price_input_usd } : {}),
  }
  const optional = (key: string): { present: boolean; value: unknown } => ({
    present: Object.prototype.hasOwnProperty.call(body, key),
    value: Object.prototype.hasOwnProperty.call(body, key) ? body[key] : null,
  })
  if (kind === 'add_items') return { sale_id: id, items: body.items ?? null, ...shared }
  return {
    sale_id: id, kind: String(body.kind || ''), sale_item_id: body.sale_item_id ?? null,
    quantity: body.quantity ?? null, applied_price_usd: body.applied_price_usd ?? null,
    base_price_usd: optional('base_price_usd'),
    manual_discount_type: optional('manual_discount_type'),
    manual_discount_value: optional('manual_discount_value'),
    manual_discount_usd: optional('manual_discount_usd'),
    delivery_fee_usd: body.delivery_fee_usd ?? null, delivery_actual_cost_usd: body.delivery_actual_cost_usd ?? null,
    delivery_contact_id: body.delivery_contact_id ?? null, replacement: body.replacement ?? null, ...shared,
  }
}

app.post('/:id/line-receipt/:kind', async (c) => {
  const kind = c.req.param('kind')
  if (kind !== 'add_items' && kind !== 'amendment') return c.json({ error: 'Invalid receipt kind.' }, 400)
  const user = c.get('user')
  // Whether the caller's OWN earlier change was saved, for whoever may still see sales: one who lost the right to change them, or whose edit window
  // closed, cannot send it again, and only this answer ends the wait on his screen. The row is looked up by his id, so nobody else's is ever told.
  if (getActionTier(user, 'sales', 'view') === 'none') return c.json({ error: 'You do not have permission to perform this action' }, 403)
  const body = await c.req.json<Record<string, unknown>>()
  const id = Number(c.req.param('id'))
  const requestId = normalizeClientRequestId(body.client_request_id)
  if (!requestId || !Number.isSafeInteger(id) || id <= 0) return c.json({ error: 'A sale and request identity are required.' }, 400)
  const digest = await saleMutationDigest(saleLineReceiptCanonical(id, kind, body))
  const receipt = await getDb(c.env).prepare(`SELECT request_digest,response_json FROM sale_mutation_receipts WHERE actor_id=@actor AND mutation_kind=@kind AND request_id=@request`)
    .get<{ request_digest: string; response_json: string }>({ actor: user.id, kind, request: requestId })
  c.header('Cache-Control', 'no-store')
  if (!receipt) return c.json({ committed: false })
  if (receipt.request_digest !== digest) return c.json({ error: 'Request identity was used for different sale data.', code: 'idempotency_conflict' }, 409)
  return c.json({ committed: true, response: storedMutationResponse(receipt.response_json || '{}') })
})

// The same change, sent twice at once (a Retry while the first is still being saved). Once the first is saved the second looks refused: the sale is newer, the
// line is gone, the stock it took itself is missing. So the receipt is read once more before a refusal leaves. One indexed row, on refusals only.
const savedMeanwhile = (kind: 'add_items' | 'amendment'): MiddlewareHandler<{ Bindings: Env; Variables: { user: SessionUser } }> => async (c, next) => {
  await next()
  if (c.req.method !== 'POST' || ![400, 404, 409].includes(c.res.status)) return
  try {
    const body = await c.req.json<Record<string, unknown>>()
    const requestId = normalizeClientRequestId(body?.client_request_id)
    if (!requestId) return
    const saved = await getDb(c.env).prepare('SELECT request_digest,response_json FROM sale_mutation_receipts WHERE actor_id=@actor AND mutation_kind=@kind AND request_id=@request')
      .get<{ request_digest: string; response_json: string }>({ actor: c.get('user').id, kind, request: requestId })
    if (!saved || saved.request_digest !== await saleMutationDigest(saleLineReceiptCanonical(Number(c.req.param('id')), kind, body))) return
    const answer = c.json(storedMutationResponse(saved.response_json))
    c.res = undefined // or the refusal's headers would be merged in
    c.res = answer
  } catch { /* the refusal stands: a failed look never turns it into another error */ }
}
app.use('/:id/items', savedMeanwhile('add_items'))
app.use('/:id/amendments', savedMeanwhile('amendment'))

// The list's status filter, on the two-status model: Not Paid and Completed
// read the payment state, and the retired values select their tag, so a
// returned or delivery-pending sale is listed under its payment state too.
function saleStatusFilterClause(raw: string, params: Record<string, unknown>): string | null {
  const statuses = raw.split(',').map((v) => v.trim()).filter(Boolean)
  const terms = statuses.map((status, index) => {
    params[`status${index}`] = status
    return saleStatusFilterSql('s', status, `status${index}`)
  })
  return terms.length ? `(${terms.join(' OR ')})` : null
}

app.patch('/:id/status', async (c) => {
  const db = getDb(c.env)
  const user = c.get('user')
  // Status transitions (void/refund/complete/etc.) are only reachable from
  // the Sales page (see Sales.tsx's updateSaleStatus caller), which is
  // itself gated on the 'sales' permission -- the API endpoint needs the
  // same gate, since a plain POS-only cashier should not be able to void or
  // refund a sale via direct API calls.
  if (getActionTier(user, 'sales', 'status') !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const id = c.req.param('id')
  const body = await c.req.json<{
    sale_status?: string
    notes?: string
    cancel_reason?: string
    cancel_note?: string
    cancel_fee_usd?: number
    cancel_fee_khr?: number
    cancel_fee_note?: string
    // Y10: payment recorded at completion time for a sale that was created
    // as awaiting_payment with no method (see POST / above).
    payment_method?: string
    payment_details?: Array<{ method?: string; amount_usd?: number | string; amount_khr?: number | string }>
    amount_paid_usd?: number | string
    amount_paid_khr?: number | string
    client_request_id?: string
    expected_exchange_rate?: number | string
    replace_existing_payment?: boolean
    // Retired "Don't touch stock" tick (lib/saleTransitions.ts, skipStockRefused).
    skip_stock?: boolean
    [key: string]: unknown
  }>().catch(() => ({} as Record<string, unknown>))
  const saleStatus = String(body.sale_status || '')

  // skip_stock is still read: old open pages and saved requests send it. A non-admin is refused; see skipStockRefused.
  const skipStockRequested = body.skip_stock === true || String(body.skip_stock ?? '') === 'true'
  if (skipStockRequested && !isAdminControlUser(user)) {
    return c.json({ error: 'Only an admin can change status without moving stock.', code: 'sale_status_no_stock_admin_only' }, 403)
  }

  if (!saleStatus || !VALID_SALE_STATUSES.includes(saleStatus)) {
    return c.json({ error: `Invalid status. Must be one of: ${VALID_SALE_STATUSES.join(', ')}` }, 400)
  }

  const paymentFieldsSent = body.payment_method !== undefined
    || body.payment_details !== undefined
    || body.amount_paid_usd !== undefined
    || body.amount_paid_khr !== undefined
  if (body.payment_method !== undefined || body.amount_paid_usd !== undefined || body.amount_paid_khr !== undefined) {
    return c.json({ error: 'Send the full payment_details snapshot; payment totals and summary are derived by the server.', code: 'unsupported_payment_aggregate' }, 400)
  }
  const settlementRequestId = paymentFieldsSent ? normalizeClientRequestId(body.client_request_id) : null
  if (paymentFieldsSent && !settlementRequestId) {
    return c.json({ error: 'client_request_id is required when settling a sale.', code: 'client_request_id_required' }, 400)
  }
  const statusRequestId = paymentFieldsSent ? null : normalizeClientRequestId(body.client_request_id)
  const statusSourceId = statusRequestId ? `actor:${Number(user.id)}:request:${statusRequestId}` : null
  const statusCanonical = statusRequestId ? JSON.stringify(saleStatusReceiptCanonical(Number(id), body)) : null
  const statusDigest = statusCanonical ? await saleMutationDigest(JSON.parse(statusCanonical)) : null
  if (statusSourceId && statusDigest) {
    const previous = await db.prepare(`
      SELECT request_digest,response_json FROM sale_record_events
      WHERE source_kind='sale_status' AND source_id=@source AND generation=0
    `).get<{ request_digest: string | null; response_json: string | null }>({ source: statusSourceId })
    if (previous) {
      if (previous.request_digest !== statusDigest) {
        return c.json({ error: 'client_request_id was already used with different sale status data.', code: 'idempotency_conflict' }, 409)
      }
      return c.json(JSON.parse(previous.response_json || '{}') as Record<string, unknown>)
    }
  }
  const settlementCanonical = paymentFieldsSent ? JSON.stringify(saleStatusReceiptCanonical(Number(id), body)) : null
  const settlementDigest = settlementCanonical ? await saleMutationDigest(JSON.parse(settlementCanonical)) : null
  if (settlementRequestId && settlementDigest) {
    const previous = await db.prepare(`
      SELECT request_digest,response_json FROM sale_mutation_receipts
      WHERE actor_id=@actor AND mutation_kind='settlement' AND request_id=@request
    `).get<{ request_digest: string; response_json: string }>({ actor: user.id, request: settlementRequestId })
    if (previous) {
      if (previous.request_digest !== settlementDigest) {
        return c.json({ error: 'client_request_id was already used with different settlement data.', code: 'idempotency_conflict' }, 409)
      }
      return c.json(JSON.parse(previous.response_json) as Record<string, unknown>)
    }
  }

  const sale = await db.prepare('SELECT s.*, COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=s.id),0) AS write_revision FROM sales s WHERE id = ?').get<Record<string, unknown> & {
    id: number
    sale_status: string | null
    updated_at: string | null
    branch_id: number | null
    receipt_number: string | null
    status_before_cancel: string | null
    cancel_fee_id: number | null
    // migration 0114; absent (undefined) on a database that has not run it.
    stock_skipped: number | null
  }>([id])
  if (!sale) return c.json({ error: 'Sale not found' }, 404)

  try {
    assertUpdatedAtMatch('sale', sale, getExpectedUpdatedAt(body))
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof WriteConflictError) {
      const { body: conflictBody, status } = writeConflictResponse(error)
      return c.json(conflictBody, status)
    }
    throw error
  }

  // oldStatus is the stored word (stock math: every status but cancelled
  // holds the same units). The write is the two-status model (owner, 20 Oct
  // 2026): the payment state in sale_status and the return and delivery tags
  // beside it; a retired status on the row is translated, never written back.
  const oldStatus = sale.sale_status || 'completed'
  const current = saleStoredState(sale)
  const paymentFromStatus = current.saleStatus
  // Un-cancel goes back to where the sale was, tags included.
  const beforeCancel = current.saleStatus === 'cancelled' ? saleStoredState({ ...sale, sale_status: sale.status_before_cancel || 'completed' }) : null
  const target = beforeCancel && saleStatus !== 'cancelled' ? beforeCancel : requestedSaleState(current, saleStatus)
  const requestedPayment = beforeCancel && saleStatus === (sale.status_before_cancel || 'completed') ? beforeCancel.saleStatus : requestedSaleState(beforeCancel ?? current, saleStatus).saleStatus
  const writtenStatus = target.saleStatus
  // A request for the retired return word the row already carries is a no-op too.
  if ((sameSaleState(current, target) || (RETURN_STATUSES.has(saleStatus) && oldStatus === saleStatus)) && !paymentFieldsSent) {
    return c.json({ id: Number(id), sale_status: sale.sale_status, updated_at: sale.updated_at || null })
  }
  if (!paymentFieldsSent && !statusRequestId) {
    return c.json({
      error: 'Refresh this app before changing a sale status, then try again.',
      code: 'client_request_id_required',
      action: 'refresh_required',
    }, 400)
  }

  // Which transitions are legal at all (returns-flow ownership of
  // partial_return/returned; un-cancel only back to where the sale was) --
  // see lib/saleTransitions.ts.
  const guard = guardSaleStatusTransition(current.saleStatus, RETURN_STATUSES.has(saleStatus) && !beforeCancel ? saleStatus : requestedPayment, beforeCancel?.saleStatus ?? null, current.returnState !== null)
  if (!guard.ok) return c.json({ error: guard.error }, 400)

  // What a Not Paid sale owes is its total less the debt its active customer
  // returns lowered less what was paid (owner, 29 Sep 2026).
  const saleMoney: RecordedSaleMoney = saleReadsNotPaid(sale)
    ? { ...sale, refund_usd: sumRefundsUsd((await db.prepare(`SELECT ${returnDebtLoweredSql('returns')} AS debt_lowered_usd FROM returns WHERE sale_id = ?
        AND COALESCE(status, 'completed') <> 'cancelled' AND COALESCE(return_scope, 'customer') = 'customer'`)
        .all<{ debt_lowered_usd: number | string | null }>([id])).map((row) => row.debt_lowered_usd ?? 0)) }
    : sale

  // S4-41, the forward half. A Not Paid sale may take a paid status
  // (completed / awaiting_delivery) only when the payment already recorded on
  // it covers its total; otherwise the paid status asserts money nobody paid
  // and the debt drops out of every Not Paid list. A request that settles the
  // payment itself takes the settlement branch below instead, which refuses a
  // short tender with `insufficient_payment` -- so this check is for the
  // direct path only. The money was read with the sale above, and the
  // saleRevisionGuard below refuses the write if the sale changed since.
  //
  // The REVERSE move stays open on purpose: completed/awaiting_delivery ->
  // awaiting_payment IS the shop's payment-correction reopen. It is the only
  // thing that turns on `payment_correction_allowed` (saleAllowsPaymentCorrection
  // above, and the same CASE in the list query), it writes its own audit
  // action `sale_payment_correction_opened`, and SaleSettlementEditor's
  // correction mode is reachable ONLY through it. Refusing it would leave a
  // mis-keyed tender uncorrectable forever. A reopened sale keeps its tender,
  // so putting a fully paid one back (the reopen's Undo) passes the check below.
  if (!paymentFieldsSent && statusChangeNeedsPayment(paymentFromStatus, saleStatus, saleMoney)) {
    return c.json({
      error: 'This sale is not fully paid, so it cannot be marked Completed or Awaiting Delivery. Record the payment first.',
      code: 'insufficient_payment_for_status',
      sale_status: saleStatus,
    }, 400)
  }

  // The mark is set only by the sales import and by migrations. A marked sale never took units, so it never gives any back.
  if (skipStockRefused(skipStockRequested, sale.stock_skipped)) return c.json(SKIP_STOCK_RETIRED, 400)
  const skipStock = Number(sale.stock_skipped || 0) === 1

  // Cancelling requires its reason (Mistake / Buyer didn't buy / Other +
  // note), and may carry the lost fee -- e.g. a delivery fee the shop
  // already paid out that the buyer refused to cover.
  let cancelReason: CancelReason | null = null
  let cancelNote: string | null = null
  let cancelFeeUsd = 0
  let cancelFeeKhr = 0
  let cancelFeeNote: string | null = null
  if (saleStatus === 'cancelled') {
    cancelReason = normalizeCancelReason(body.cancel_reason)
    if (!cancelReason) {
      return c.json({ error: `Choose a cancellation reason: ${CANCEL_REASONS.join(', ')}.` }, 400)
    }
    cancelNote = String(body.cancel_note || '').trim() || null
    if (cancelReason === 'other' && !cancelNote) {
      return c.json({ error: 'Add a note for "Other".', code: 'sale_reason_note_required' }, 400)
    }
    cancelFeeUsd = round2(Math.max(0, Number(body.cancel_fee_usd) || 0))
    cancelFeeKhr = Math.max(0, Math.round(Number(body.cancel_fee_khr) || 0))
    cancelFeeNote = String(body.cancel_fee_note || '').trim() || null
    // The lost fee is paid out of the drawer: its riel is whole 100-riel notes (owner, 27 Oct 2026).
    if (!rielCashAmountValid(cancelFeeKhr)) return c.json({ error: RIEL_CASH_REFUSAL, code: RIEL_CASH_NOT_HUNDREDS }, 400)
  }

  const items = await db.prepare('SELECT id, product_id, product_name, quantity, cost_price_usd, cost_price_khr, branch_id, batch_id, damaged_lot_id, returned_quantity FROM sale_items WHERE sale_id = ?').all<SaleItemRow & { damaged_lot_id: number | null; returned_quantity: number | null }>([id])

  // How much of each line already came back through real returns
  // (non-cancelled, customer scope; return_to_stock does NOT matter here:
  // a restocked unit is on the shelf and a damaged one is written off by
  // its return record -- either way it is no longer "out with this sale",
  // so a cancel must not re-add it and an un-cancel must not re-take it).
  const returnedRows = await db.prepare(`
    SELECT ri.sale_item_id AS sale_item_id, ri.product_id AS product_id, SUM(ri.quantity) AS quantity
    FROM return_items ri
    JOIN returns r ON r.id = ri.return_id
    WHERE r.sale_id = @saleId
      AND COALESCE(r.status, 'completed') != 'cancelled'
      AND COALESCE(r.return_scope, 'customer') = 'customer'
    GROUP BY ri.sale_item_id, ri.product_id
  `).all<{ sale_item_id: number | null; product_id: number | null; quantity: number }>({ saleId: id })
  const itemLevelReturned = new Map<number, number>()
  const productLevelReturned = new Map<number, number>()
  for (const row of returnedRows) {
    const qty = Math.max(0, Number(row.quantity) || 0)
    if (!qty) continue
    if (row.sale_item_id) itemLevelReturned.set(Number(row.sale_item_id), (itemLevelReturned.get(Number(row.sale_item_id)) || 0) + qty)
    else if (row.product_id) productLevelReturned.set(Number(row.product_id), (productLevelReturned.get(Number(row.product_id)) || 0) + qty)
  }
  // RET-B F4: units an imported return-status row brought back (restocked at
  // import, no return_items row) are no longer out with the sale either.
  addImportedReturnedQuantities(itemLevelReturned, items)
  const returnedByItem = allocateReturnedQuantities(items, itemLevelReturned, productLevelReturned)

  const movementReason = saleStatus === 'cancelled'
    ? `Sale cancelled (${cancelReasonLabel(cancelReason!)})${cancelNote ? ` -- ${cancelNote}` : ''}`
    : oldStatus === 'cancelled'
      ? `Sale cancellation reverted (back to ${saleStatus})`
      : `Sale status changed from ${oldStatus} to ${saleStatus}`
  // 11.9: damaged-source lines never touch branch/batch stock -- their
  // units live in damaged_stock_lots.quantity_remaining, so the branch
  // plan below runs on the regular lines only and the damaged lines get
  // their own ops on the SAME heldQuantity state machine.
  const regularItems = items.filter((item) => !item.damaged_lot_id)
  // Z0: attach each line's recorded lot allocations (migration 0078) so the
  // transition kernel restores/re-deducts to the SAME batches the sale drew
  // from -- draw order (id ASC), which the kernel walks in reverse to give
  // last-drawn units back first. A line with no allocation rows (old sales,
  // or a line the lot ledger never tracked) falls back to its single
  // batch_id, unchanged.
  const regularItemIds = regularItems.map((item) => Number(item.id)).filter((value) => value > 0)
  if (regularItemIds.length) {
    const allocRows = await selectInChunks(regularItemIds, 0, (chunk) => db
      .prepare(`SELECT a.id, a.sale_item_id, a.batch_id, a.quantity, a.released_quantity, ${returnedToDateSql('a')} AS returned_quantity
        FROM sale_item_batch_allocations a WHERE a.sale_item_id IN (${chunk.map(() => '?').join(',')}) ORDER BY a.id ASC`)
      .all<{ id: number; sale_item_id: number; batch_id: number; quantity: number; released_quantity: number; returned_quantity: number }>(chunk))
    const allocByItem = new Map<number, SaleItemAllocation[]>()
    for (const row of allocRows) {
      const list = allocByItem.get(Number(row.sale_item_id)) || []
      list.push({ id: Number(row.id), batch_id: Number(row.batch_id), quantity: Number(row.quantity) || 0, released_quantity: Number(row.released_quantity) || 0, returned_quantity: Number(row.returned_quantity) || 0 })
      allocByItem.set(Number(row.sale_item_id), list)
    }
    for (const item of regularItems) {
      const list = allocByItem.get(Number(item.id))
      if (list && list.length) (item as SaleItemRow & { allocations?: SaleItemAllocation[] }).allocations = list
    }
  }
  // A line recorded at a branch that has since been retired (Old Shop -> LC Store) moves its stock at the
  // ACTIVE successor, in the lot that exists there now; the sale and its lines keep their own branch. While
  // every branch is active nothing is redirected and nothing below changes.
  const branchResolver = new BranchEffectResolver(await readBranchDirectory(db), branchRedirectTarget(c))
  try {
    await redirectStockItems(db, branchResolver, items as Array<SaleItemRow & { allocations?: SaleItemAllocation[]; effect?: { branchName: string | null; addressedName: string | null } }>, {
      moves: (item) => {
        if (skipStock || !item.product_id || !item.branch_id) return false
        const returned = Math.max(0, Number(returnedByItem.get(item.id)) || 0)
        return heldQuantity(saleStatus, item.quantity, returned) !== heldQuantity(oldStatus, item.quantity, returned)
      },
      saleBranchId: Number(sale.branch_id) || null,
      saleLabel: typeof sale.branch_name === 'string' ? sale.branch_name : null,
    })
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    const refusal = branchEffectRefusal(error)
    if (refusal) return c.json(refusal, 409)
    throw error
  }
  const damagedTransitionOps: Array<Pick<SoldDamagedLotMove, 'lotId' | 'productId' | 'productName' | 'branchId' | 'effect'> & { delta: number }> = []
  let skippedDamagedUnits = 0
  for (const item of items) {
    if (!item.damaged_lot_id || !item.product_id) continue
    const returned = Math.max(0, Number(returnedByItem.get(item.id)) || 0)
    const delta = heldQuantity(saleStatus, item.quantity, returned) - heldQuantity(oldStatus, item.quantity, returned)
    if (delta === 0) continue
    // S4-2: a damaged lot is stock too -- "don't touch stock" means all of
    // it, so these ops (and their damage movements) are counted and then
    // NOT queued, rather than half-applying the transition.
    if (skipStock) {
      skippedDamagedUnits += Math.abs(delta)
      continue
    }
    damagedTransitionOps.push({ lotId: Number(item.damaged_lot_id), productId: item.product_id, productName: item.product_name, branchId: item.branch_id, delta, effect: (item as SaleItemRow & Pick<SoldDamagedLotMove, 'effect'>).effect })
  }

  const plan = planSaleStockTransition({
    saleId: id,
    oldStatus,
    newStatus: saleStatus,
    items: regularItems,
    returnedByItem,
    reason: movementReason,
    userId: user?.id ?? null,
    userName: actorSnapshot(user),
    skipStock,
  })
  const totalSkippedUnits = plan.skippedUnits + skippedDamagedUnits

  // Pre-flight availability for anything the plan TAKES (plain read; the
  // CHECK(quantity >= 0) constraints below remain the real race guard,
  // same validate-then-batch shape as POST / -- see lib/db.ts's batch()).
  //
  // ONE read covers every (product, branch) pair the plan takes, not one per
  // line: un-cancelling a 36+ line sale used to pass the Free plan's 50 D1
  // calls. The loop below is unchanged: plan order, per-deduction comparison
  // against the same current quantity, first short line named, same text.
  const deductionPairs = new Map(plan.deductions.map((entry) => [`${entry.product_id}:${entry.branch_id}`, [entry.product_id, entry.branch_id]]))
  const deductionStock = deductionPairs.size
    ? await db.prepare(`SELECT bs.product_id AS product_id, bs.branch_id AS branch_id, bs.quantity AS quantity
        FROM json_each(@pairs) j
        JOIN branch_stock bs ON bs.product_id = json_extract(j.value, '$[0]') AND bs.branch_id = json_extract(j.value, '$[1]')`)
      .all<{ product_id: number; branch_id: number; quantity: number }>({ pairs: JSON.stringify([...deductionPairs.values()]) })
    : []
  const stockByPair = new Map(deductionStock.map((row) => [`${row.product_id}:${row.branch_id}`, row.quantity]))
  for (const deduction of plan.deductions) {
    const available = stockByPair.get(`${deduction.product_id}:${deduction.branch_id}`) || 0
    if (deduction.quantity > available) {
      const name = items.find((item) => item.product_id === deduction.product_id)?.product_name || `product #${deduction.product_id}`
      return c.json({ error: `Insufficient stock for ${name}: requested ${deduction.quantity}, available ${available}`, code: 'insufficient_stock_for_item', params: { product: name, requested: deduction.quantity, available } }, 409)
    }
  }

  const mutationStamp = new Date().toISOString()
  // Stable identity shared by the generic status audit and any richer audit
  // emitted for this same request. Records suppresses a twin only by this
  // identity; actor/status/timestamp proximity is not proof of one act.
  const statusOperationId = statusSourceId || crypto.randomUUID()
  const statements: Array<{ sql: string; params: Record<string, unknown> }> = [saleRevisionGuard(Number(id), Number(sale.write_revision))]
  const updates = [SALE_STATE_SET_SQL, 'updated_at = @updated_at']
  const updateParams: Record<string, unknown> = { ...saleStateParams(target), id, updated_at: mutationStamp }
  // The sale's note changes only when a person typed one; the page's Undo puts back the note this change replaced.
  const typedNote = typedStatusNote(body.notes)
  const nextNote = !paymentFieldsSent && isStatusUndo(body.notes)
    ? noteReplacedByLastStatusChange((await db.prepare(`SELECT changes_json FROM sale_record_events WHERE sale_id=@sale AND source_kind='sale_status' ORDER BY occurred_at DESC,id DESC LIMIT 1`)
      .get<{ changes_json: string }>({ sale: Number(id) }))?.changes_json, sale.notes)
    : typedNote
  if (nextNote !== undefined) {
    updates.push('notes = @notes')
    updateParams.notes = nextNote
  }

  // Y10: the payment for an awaiting-payment sale is decided when it is
  // completed -- accept it here, on exactly that transition. Same
  // normalization rules as POST /. Payment fields on any other transition
  // are refused rather than silently dropped.
  let settlementSnapshot: SaleSettlementSnapshot | null = null
  let settlementResponse: Record<string, unknown> | null = null
  let settlementOperationId: string | null = null
  let settlementHistoryIndex = -1
  let settlementEventBytes = 0
  let statusEventBytes = 0
  let directStatusResponse: Record<string, unknown> | null = null
  let settlementLineStatements: Array<{ sql: string; params: Record<string, unknown> }> = []
  let paymentCorrection = false
  if (paymentFieldsSent) {
    const isDeferredPaymentSettle = paymentFromStatus === 'awaiting_payment'
      && (saleStatus === 'completed' || saleStatus === 'awaiting_delivery')
    if (!isDeferredPaymentSettle) {
      return c.json({ error: 'Payment is only for completing a Not Paid sale.', code: 'sale_payment_only_not_paid' }, 400)
    }
    const paymentCorrectionRequested = body.replace_existing_payment === true
    if (paymentCorrectionRequested) {
      paymentCorrection = await saleAllowsPaymentCorrection(db, Number(id))
      if (!paymentCorrection) {
        return c.json({ error: 'Recorded payment can only be replaced after a completed sale is moved back to Not Paid.', code: 'payment_correction_not_allowed' }, 409)
      }
    }
    if (typedNote !== undefined || skipStockRequested) {
      return c.json({ error: 'Save the payment on its own.', code: 'sale_payment_separately' }, 400)
    }
    const settingRows = await db.prepare(`
      SELECT key,value FROM settings WHERE key IN ('change_exchange_rate','pos_payment_methods','${PAYMENT_METHOD_KINDS_SETTING}') UNION ALL ${currentShiftProbeSql()}
    `).all<{ key: string; value: string }>({ shiftBranchId: sale.branch_id ?? null, shiftUserId: user.id })
    const settingMap = Object.fromEntries(settingRows.map((row) => [row.key, row.value]))
    const recordedMoney=hasRecordedSaleMoneyPrecision(sale as Parameters<typeof hasRecordedSaleMoneyPrecision>[0])
    // Owner rule (24 Sep 2026): a sale keeps the exchange rate it was booked
    // with, legacy (precision v0) or not. Settling records a payment against
    // that rate and never re-rates the sale; the live Settings rate is for new
    // records only. A sale with no usable rate of its own is refused rather
    // than handed one.
    const latestRate = sale.exchange_rate == null ? NaN : Number(sale.exchange_rate)
    if (!Number.isFinite(latestRate) || latestRate <= 0) {
      return c.json({ error: 'money_precision_invalid_rate', code: 'money_precision_invalid_rate' }, 409)
    }
    const reviewedRate = Number(body.expected_exchange_rate)
    if (!Number.isFinite(reviewedRate) || reviewedRate <= 0) {
      return c.json({ error: 'expected_exchange_rate is required to confirm the reviewed settlement.', code: 'expected_exchange_rate_required', current_exchange_rate: latestRate }, 400)
    }
    if (reviewedRate !== latestRate) {
      return c.json({ error: 'The exchange rate changed. Review the payment again.', code: 'exchange_rate_changed', current_exchange_rate: latestRate, current: { exchange_rate: latestRate } }, 409)
    }
    const payableUsd = Number(saleMoney.refund_usd) > 0 ? subtractMoney4(sale.total_usd as number | string, saleMoney.refund_usd as string) : sale.total_usd
    let settlementPlan
    try {
      settlementPlan = planSaleSettlement({
        moneyPrecisionVersion: recordedMoney ? 1 : 0,
        configuredMethodsRaw: settingMap.pos_payment_methods,
        methodKindsRaw: settingMap[PAYMENT_METHOD_KINDS_SETTING],
        paymentDetailsRaw: body.payment_details,
        existingPaidUsd: paymentCorrection ? 0 : sale.amount_paid_usd,
        existingPaidKhr: paymentCorrection ? 0 : sale.amount_paid_khr,
        existingPaymentDetailsRaw: paymentCorrection ? null : sale.payment_details,
        existingPaymentMethodRaw: paymentCorrection ? null : sale.payment_method,
        recordedRefundCreditRaw: paymentCorrection ? sale.payment_details : undefined,
        totalUsd: payableUsd,
        exchangeRate: latestRate,
        changeExchangeRateRaw: settingMap.change_exchange_rate,
      })
    } catch (error) {
      const stockGuard = productStockGuardError(error)
      if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
      if (error instanceof SettlementValidationError) return c.json({ error: error.message, code: error.code }, error.statusCode)
      throw error
    }
    {
      const settlementCash = settlementCashTaken({
        before: recordedTenderRows({ paymentDetailsRaw: sale.payment_details, paidUsd: sale.amount_paid_usd, paidKhr: sale.amount_paid_khr, paymentMethodRaw: sale.payment_method }),
        after: settlementPlan.paymentDetails,
        kinds: parsePaymentMethodKinds(settingMap[PAYMENT_METHOD_KINDS_SETTING]),
        correction: paymentCorrection,
        paidBeforeUsd: sale.amount_paid_usd, paidBeforeKhr: sale.amount_paid_khr,
        paidAfterUsd: settlementPlan.amountPaidUsd, paidAfterKhr: settlementPlan.amountPaidKhr,
        exchangeRate: latestRate,
      })
      const settlementRefused = cashShiftRefusal({ probe: parseShiftProbe(settingMap[SHIFT_PROBE_KEY]), user, cash: settlementCash, branchId: sale.branch_id == null ? null : Number(sale.branch_id) })
      if (settlementRefused) return c.json(settlementRefused, 409)
    }
    const before = await readSaleSettlementState(db, Number(id))
    if (!before) return c.json({ error: 'Sale not found' }, 404)
    const after = buildSaleSettlementAfterState(before, sale, target, settlementPlan, { payableUsd: Number(payableUsd), correction: paymentCorrection })
    updates.push(
      'exchange_rate = @exchange_rate',
      'subtotal_khr = @subtotal_khr',
      'discount_khr = @discount_khr',
      'tax_khr = @tax_khr',
      'total_khr = @total_khr',
      'delivery_fee_khr = @delivery_fee_khr',
      'membership_discount_khr = @membership_discount_khr',
      'payment_method = @payment_method',
      'payment_details = @payment_details',
      'payment_currency = @payment_currency',
      'amount_paid_usd = @amount_paid_usd',
      'amount_paid_khr = @amount_paid_khr',
      'change_usd = @change_usd',
      'change_khr = @change_khr',
      'change_is_actual = @change_is_actual',
      'change_exchange_rate = @change_exchange_rate',
      'search_normalized = @search_normalized',
    )
    Object.assign(updateParams, { ...after, lines: undefined, status_before_return: undefined, ...saleStateParams(target) })
    settlementLineStatements = saleSettlementStateStatements(Number(id), after, mutationStamp).slice(1)
    settlementOperationId = crypto.randomUUID()
    settlementSnapshot = { version: 1, operationId: settlementOperationId, saleId: Number(id), receiptNumber: sale.receipt_number == null ? null : String(sale.receipt_number), before, after }
    settlementResponse = {
      id: Number(id),
      sale_status: writtenStatus,
      return_state: target.returnState,
      delivery_pending: target.deliveryPending ? 1 : 0,
      updated_at: mutationStamp,
      exchange_rate: after.exchange_rate,
      payment_method: after.payment_method,
      payment_details: after.payment_details,
      payment_currency: after.payment_currency,
      amount_paid_usd: after.amount_paid_usd,
      amount_paid_khr: after.amount_paid_khr,
      change_usd: after.change_usd,
      change_khr: after.change_khr,
      change_is_actual: after.change_is_actual,
      change_exchange_rate: after.change_exchange_rate,
      actionKind: SALE_SETTLEMENT_ACTION_KIND,
      paymentCorrection,
      operationId: settlementOperationId,
      currentReplayGeneration: 0,
    }
    statements.unshift(
      { sql: 'DELETE FROM sale_mutation_guards', params: {} },
      saleMutationGuard(`
        COALESCE((SELECT value FROM settings WHERE key='change_exchange_rate'),'')=@changeRate
        AND COALESCE((SELECT value FROM settings WHERE key='pos_payment_methods'),'')=@paymentMethods
      `, {
        changeRate: settingMap.change_exchange_rate ?? '',
        paymentMethods: settingMap.pos_payment_methods ?? '',
      }),
    )
  }
  if (saleStatus === 'cancelled') {
    updates.push(
      'cancel_reason = @cancel_reason',
      'cancel_note = @cancel_note',
      "cancelled_at = datetime('now')",
      'cancelled_by_name = @cancelled_by_name',
      'status_before_cancel = @status_before_cancel',
    )
    updateParams.cancel_reason = cancelReason
    updateParams.cancel_note = cancelNote
    updateParams.cancelled_by_name = actorSnapshot(user)
    updateParams.status_before_cancel = current.saleStatus
  } else if (oldStatus === 'cancelled') {
    // Un-cancel: the cancellation record clears, and its linked lost-fee
    // expense row (if any) is removed WITH it, atomically -- money
    // reporting must not keep a loss for a sale that is live again. The
    // deletion is auditable below.
    updates.push(
      'cancel_reason = NULL',
      'cancel_note = NULL',
      'cancelled_at = NULL',
      'cancelled_by_name = NULL',
      'status_before_cancel = NULL',
      'cancel_fee_id = NULL',
    )
    if (sale.cancel_fee_id) {
      statements.push({ sql: 'DELETE FROM fees WHERE id = @feeId', params: { feeId: sale.cancel_fee_id } })
    }
  }
  // Keep cancellation money and lifecycle state in the same transaction.
  // The former post-commit insert could leave a cancelled/restocked sale with
  // no linked fee, which also made a later un-cancel impossible to reverse
  // exactly. last_insert_rowid() is consumed by the immediately following
  // sale UPDATE in this one D1 batch.
  if (saleStatus === 'cancelled' && (cancelFeeUsd > 0 || cancelFeeKhr > 0)) {
    const cancellationBranchId = Number(sale.branch_id)
    if (!Number.isSafeInteger(cancellationBranchId) || cancellationBranchId <= 0) {
      return c.json(NOT_SELLING_BRANCH_BODY, 400)
    }
    // The expense is cash that leaves a drawer, and Old Shop has no drawer: it is booked to the branch the sale
    // was recorded at while that branch is active, and to the ACTIVE selling branch the operator confirmed
    // (X-Branch-Redirect) once it is retired (the sale itself, linked by sale_id, keeps its own branch and label).
    const cancellationBranch = branchResolver.directory.find((row) => Number(row.id) === cancellationBranchId)
    const cancellationBranchActive = !!cancellationBranch && Number(cancellationBranch.is_active ?? 1) === 1
    if (!cancellationBranch || !branchCanSell(cancellationBranch)) {
      return c.json(NOT_SELLING_BRANCH_BODY, 400)
    }
    let cancellationFeeBranchId = cancellationBranchId
    if (!cancellationBranchActive) {
      try {
        cancellationFeeBranchId = branchResolver.effect(cancellationBranchId, { sells: true })!.effectBranchId
      } catch (error) {
        const stockGuard = productStockGuardError(error)
        if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
        const refusal = branchEffectRefusal(error)
        if (refusal) return c.json(refusal, 409)
        throw error
      }
    }
    if (cancellationBranchActive) statements.push(sellingBranchGuardStatement(cancellationBranchId))
    else {
      const retiredFeeGuard = effectGuardStatement([{ addressed: cancellationBranchId, effect: cancellationFeeBranchId, sells: 1 }])
      if (retiredFeeGuard) statements.push(retiredFeeGuard)
    }
    statements.push({
      sql: `INSERT INTO fees (fee_type, label, amount_usd, amount_khr, fee_date, sale_id, branch_id, branch_name, notes, created_by, created_by_name)
            VALUES ('expense', @label, @amount_usd, @amount_khr, @fee_date, @sale_id, @branch_id, (SELECT name FROM branches WHERE id = @branch_id), @notes, @created_by, @created_by_name)`,
      params: {
        label: `Cancelled sale ${sale.receipt_number || id} -- lost fee`,
        fee_date: businessToday(Date.parse(mutationStamp)),
        amount_usd: cancelFeeUsd,
        amount_khr: cancelFeeKhr,
        sale_id: Number(id),
        branch_id: cancellationFeeBranchId,
        notes: cancelFeeNote || `Fee lost to cancellation (${cancelReasonLabel(cancelReason!)})`,
        created_by: user?.id ?? null,
        created_by_name: actorSnapshot(user),
      },
    })
    updates.push('cancel_fee_id = last_insert_rowid()')
  }
  statements.push({ sql: `UPDATE sales SET ${updates.join(', ')} WHERE id = @id`, params: updateParams })
  if (!paymentFieldsSent && statusSourceId && statusDigest) {
    directStatusResponse = {
      // Replay responses are whitelisted (saleRecordEvents.ts RESPONSE_KEYS); tags are read from the sale.
      id: Number(id), sale_status: writtenStatus, updated_at: mutationStamp,
      ...(skipStock ? { stock_skipped: 1 } : {}),
    }
    const statusChanges: Array<{
      field: 'sale_status' | 'cancel_reason' | 'cancel_note' | 'notes'
      before: ReturnType<typeof statusNoteState>
      after: ReturnType<typeof statusNoteState>
    }> = [{
      field: 'sale_status',
      before: { state: 'known_value', value: saleStatusWord(current) },
      after: { state: 'known_value', value: saleStatusWord(target) },
    }]
    const cancellationTransition = oldStatus === 'cancelled' || saleStatus === 'cancelled'
    if (cancellationTransition) {
      const cancellationState = (value: unknown): { state: 'known_none' } | { state: 'known_value'; value: string } => {
        const normalized = value == null ? '' : String(value).trim()
        return normalized ? { state: 'known_value', value: normalized } : { state: 'known_none' }
      }
      const reasonBefore = cancellationState(sale.cancel_reason)
      const reasonAfter = cancellationState(saleStatus === 'cancelled' ? cancelReason : null)
      if (JSON.stringify(reasonBefore) !== JSON.stringify(reasonAfter)) {
        statusChanges.push({ field: 'cancel_reason', before: reasonBefore, after: reasonAfter })
      }
      const noteBefore = cancellationState(sale.cancel_note)
      const noteAfter = cancellationState(saleStatus === 'cancelled' ? cancelNote : null)
      if (JSON.stringify(noteBefore) !== JSON.stringify(noteAfter)) {
        statusChanges.push({ field: 'cancel_note', before: noteBefore, after: noteAfter })
      }
    }
    if (nextNote !== undefined) {
      const noteBefore = statusNoteState(sale.notes)
      const noteAfter = statusNoteState(nextNote)
      if (JSON.stringify(noteBefore) !== JSON.stringify(noteAfter)) statusChanges.push({ field: 'notes', before: noteBefore, after: noteAfter })
    }
    const statusEvent = buildSaleRecordEventsInsert([{
      saleId: Number(id), sourceKind: 'sale_status', sourceId: statusSourceId,
      generation: 0, kind: oldStatus === 'cancelled' || saleStatus === 'cancelled' ? 'cancelled' : 'status_changed', via: 'apply',
      subject: sale.receipt_number == null ? null : String(sale.receipt_number),
      actorId: user.id, actorUsername: actorSnapshot(user), occurredAt: mutationStamp,
      changes: statusChanges, requestDigest: statusDigest, response: directStatusResponse,
    }])!
    statusEventBytes = statusEvent.eventsBytes
    statements.push(statusEvent.statement)
  }
  if (target.saleStatus === 'awaiting_payment' && current.saleStatus === 'completed') {
    statements.push({
      sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,details,table_name,record_id,new_value)
            VALUES(@actor,@actorName,'sale_payment_correction_opened','sale',@saleId,@details,'sale',@saleId,@details)`,
      params: {
        actor: user.id,
        actorName: actorSnapshot(user),
        saleId: String(id),
        details: JSON.stringify({
          operationId: statusOperationId,
          oldStatus: saleStatusWord(current),
          newStatus: saleStatus,
          reason: 'completed_sale_reopened_for_payment_correction',
        }),
      },
    })
  }
  statements.push(...settlementLineStatements)
  const effectGuard = effectGuardStatement(branchResolver.guards())
  if (effectGuard) statements.push(effectGuard)
  statements.push(...plan.statements)

  // A provisional restore can be spent by another request before a status
  // conflict is discovered. Keep damaged stock and its ledger in the SAME
  // revision-guarded batch as regular stock. Any failure rolls back the entire transition.
  for (const op of damagedTransitionOps) statements.push(...soldDamagedLotStatements({
    lotId: op.lotId, productId: op.productId, productName: op.productName, branchId: op.branchId, quantity: -op.delta,
    reason: movementReason, reference: id, userId: user?.id ?? null, userName: actorSnapshot(user), effect: op.effect,
  }))

  if (settlementSnapshot && settlementResponse && settlementOperationId && settlementRequestId && settlementDigest && settlementCanonical) {
    const historyPayload = JSON.stringify({
      applier: SALE_SETTLEMENT_ACTION_KIND,
      operation_id: settlementOperationId,
      generation: 0,
    })
    settlementHistoryIndex = statements.length
    statements.push({
      sql: `INSERT INTO action_history(
              scope,entity,entity_id,label,undo_label,redo_label,reversible,status,
              undo_payload,redo_payload,created_by_id,created_by_name
            ) VALUES(
              'sales','sale',@saleId,@label,@undoLabel,@redoLabel,1,'undoable',
              @payload,@payload,@actor,@actorName
            )`,
      params: {
        saleId: String(id),
        label: `${paymentCorrection ? 'Corrected payment for' : 'Settled'} sale ${sale.receipt_number || `#${id}`}`,
        undoLabel: `Undo ${paymentCorrection ? 'payment correction for' : 'settlement of'} sale ${sale.receipt_number || `#${id}`}`,
        redoLabel: `Redo ${paymentCorrection ? 'payment correction for' : 'settlement of'} sale ${sale.receipt_number || `#${id}`}`,
        payload: historyPayload,
        actor: user.id,
        actorName: actorSnapshot(user),
      },
    })
    statements.push({
      sql: `INSERT INTO sale_mutation_receipts(
              id,actor_id,sale_id,mutation_kind,request_id,request_digest,request_json,
              before_json,after_json,response_json,history_id,generation,sale_revision,updated_at
            ) VALUES(
              @operation,@actor,@saleId,'settlement',@request,@digest,@requestJson,
              @beforeJson,@afterJson,json_set(@responseJson,'$.actionHistoryId',last_insert_rowid()),
              last_insert_rowid(),0,
              COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=@saleId),0),@stamp
            )`,
      params: {
        operation: settlementOperationId,
        actor: user.id,
        saleId: Number(id),
        request: settlementRequestId,
        digest: settlementDigest,
        requestJson: settlementCanonical,
        beforeJson: JSON.stringify(settlementSnapshot.before),
        afterJson: JSON.stringify(settlementSnapshot.after),
        responseJson: JSON.stringify(settlementResponse),
        stamp: mutationStamp,
      },
    })
    const recordEvent = saleSettlementRecordEvent({
      snapshot: settlementSnapshot,
      kind: paymentCorrection ? 'payment_changed' : 'payment_settled',
      generation: 0,
      via: 'apply',
      before: settlementSnapshot.before,
      after: settlementSnapshot.after,
      actorId: user.id,
      actorUsername: actorSnapshot(user),
      occurredAt: mutationStamp,
      requestDigest: settlementDigest,
    })
    settlementEventBytes = recordEvent.eventsBytes
    statements.push(recordEvent.statement)
    statements.push({
      sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,details,table_name,record_id,new_value)
            VALUES(@actor,@actorName,'sale_settlement','sale',@saleId,@details,'sale',@saleId,@details)`,
      params: {
        actor: user.id,
        actorName: actorSnapshot(user),
        saleId: String(id),
        details: JSON.stringify({
          operationId: settlementOperationId,
          paymentCorrection,
          before: settlementSnapshot.before,
          after: settlementSnapshot.after,
          record_event: {
            source_kind: 'sale_settlement', source_id: settlementOperationId,
            generation: 0, sale_id: Number(id),
          },
        }),
      },
    })
  }

  statements.push({ sql: 'DELETE FROM sale_bulk_guards', params: {} })
  if (settlementSnapshot) statements.push({ sql: 'DELETE FROM sale_mutation_guards', params: {} })
  const writesStock = plan.statements.length > 0 || damagedTransitionOps.length > 0
  if (!writesStock) statements.push(ordinaryBusinessMaintenanceGuard)
  if (settlementSnapshot || directStatusResponse) {
    assertSaleRecordBatchBounds(writesStock ? stockTransactionStatementCount(statements.length) : statements.length, settlementSnapshot || {
      saleId: Number(id), before: oldStatus, after: writtenStatus, response: directStatusResponse,
    }, settlementEventBytes + statusEventBytes, SALE_STATUS_BATCH_MAX_STATEMENTS)
  }
  const goods = goodsOrigins(`sale:${Number(id)}`, sale.receipt_number || null, movementsIn(statements))
  let productNotes: ProductNotes = {}
  try {
    const { results, notes } = writesStock ? await executeGoodsMove(db, statements, { user, policy: 'retry', ...goods }) : { results: await db.batch(statements), notes: {} }
    productNotes = notes
    if (settlementResponse && settlementHistoryIndex >= 0) {
      settlementResponse.actionHistoryId = Number(results[settlementHistoryIndex]?.meta?.last_row_id || 0)
    }
  } catch (error) {
    const message = (error as Error).message || ''
    // Saved, and only the database's answer was lost: the kept lists move all the same, the product lists too, because what came back is not known here.
    const savedAnswer = async (json: string) => {
      await bumpVersions(c.env, ['stock', 'sales', 'products'])
      return c.json(JSON.parse(json) as Record<string, unknown>)
    }
    if (settlementRequestId && settlementDigest) {
      const retry = await db.prepare(`
        SELECT request_digest,response_json FROM sale_mutation_receipts
        WHERE actor_id=@actor AND mutation_kind='settlement' AND request_id=@request
      `).get<{ request_digest: string; response_json: string }>({ actor: user.id, request: settlementRequestId })
      if (retry) {
        if (retry.request_digest === settlementDigest) return savedAnswer(retry.response_json)
        return c.json({ error: 'client_request_id was already used with different settlement data.', code: 'idempotency_conflict' }, 409)
      }
    }
    if (statusSourceId && statusDigest) {
      const retry = await db.prepare(`
        SELECT request_digest,response_json FROM sale_record_events
        WHERE source_kind='sale_status' AND source_id=@source AND generation=0
      `).get<{ request_digest: string | null; response_json: string | null }>({ source: statusSourceId })
      if (retry) {
        if (retry.request_digest === statusDigest) return savedAnswer(retry.response_json || '{}')
        return c.json({ error: 'client_request_id was already used with different sale status data.', code: 'idempotency_conflict' }, 409)
      }
    }
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json(productStockGuardAnswer(stockGuard), 409)
    const damagedRefusal = soldDamagedLotRefusal(error)
    if (damagedRefusal) return c.json(damagedRefusal, 409)
    const soldDates = (regularItems as Array<SaleItemRow & { allocations?: SaleItemAllocation[] }>).flatMap((item) => [Number(item.batch_id), ...(item.allocations ?? []).map((row) => row.batch_id)])
    const stranded = /constraint/i.test(message) ? await strandedDateRefusal(db, goods.back.map((origin) => ({ ...origin, dates: soldDates }))) : null
    if (stranded) return c.json(productStockGuardAnswer(stranded), 409)
    if (/guard_value/i.test(message)) {
      return c.json({ error: 'This sale changed while the status update was being prepared. Refresh and try again.', code: 'write_conflict' }, 409)
    }
    // Same race guard as POST /: a CHECK(quantity >= 0) failure means a
    // concurrent sale consumed the stock (or the line's specific lot)
    // between the availability read above and this write. The batch rolled
    // back atomically (status unchanged, nothing moved), so just report
    // the shortage as a 409 rather than a 500.
    if (/CHECK constraint|constraint failed/i.test(message)) {
      return c.json({ error: 'Insufficient stock to complete this sale: another sale took the last units first. Refresh and try again.', code: 'stock_conflict' }, 409)
    }
    throw error
  }

  // P4-4a: the response below (built from settlementResponse/directStatusResponse/
  // the re-read `updated` row) does not read anything audit() writes, so the
  // audit insert can run after the response is sent. The cache bump does not: it is awaited first (W3 Slice A).
  // I2-1: a sale moves stock only -- 'stock', not the catalog version, unless a removed product came back with it or went again.
  await bumpVersions(c.env, ['stock', 'sales', ...productListVersions(productNotes)])
  c.executionCtx.waitUntil(Promise.all([
    audit(c.env, user?.id ?? null, actorSnapshot(user), 'update', 'sale', id, {
      operationId: settlementOperationId || statusOperationId,
      ...(!paymentFieldsSent && statusSourceId ? { record_event: {
        source_kind: 'sale_status', source_id: statusSourceId, generation: 0, sale_id: Number(id),
      } } : {}),
      oldStatus: saleStatusWord(current),
      newStatus: saleStatusWord(target),
      ...(current.returnState ? { returnState: current.returnState } : {}),
      ...(cancelReason ? { cancelReason, cancelNote, cancelFeeUsd, cancelFeeKhr } : {}),
      ...(oldStatus === 'cancelled' && sale.cancel_fee_id ? { removedCancelFeeId: sale.cancel_fee_id } : {}),
      restoredUnits: plan.restoredUnits,
      deductedUnits: plan.deductedUnits,
      // A marked sale: the audit trail says how many units were not moved.
      ...(skipStock ? {
        stockSkipped: true,
        stockSkippedUnits: totalSkippedUnits,
        stockSkipSource: 'sale_already_stock_skipped',
      } : {}),
    }),
    // The cancel fee is an expense row; a sale entering or leaving 'cancelled' also adds or drops its courier row on
    // the Expenses list (cancelled sales are not listed). That page no longer reloads on a sales push, so say so here.
    ...((sale.cancel_fee_id || (saleStatus === 'cancelled' && (cancelFeeUsd > 0 || cancelFeeKhr > 0)) || (oldStatus === 'cancelled') !== (saleStatus === 'cancelled'))
      ? [broadcast(c.env, 'fees', { action: 'update' })]
      : []),
  ]))
  // Restoring a cancelled sale (or any transition that takes stock back out) deducts like the sale did: same alert rule.
  c.executionCtx.waitUntil(recordStockCrossings(c.env, {
    saleId: null,
    lines: plan.deductions.map((entry) => ({ productId: entry.product_id, branchId: entry.branch_id, quantity: entry.quantity })),
  }))
  const updated = await db.prepare('SELECT id, sale_status, updated_at FROM sales WHERE id = ?').get<{ id: number; sale_status: string; updated_at: string }>([id])
  const payload = settlementResponse || directStatusResponse || updated || { id: Number(id), sale_status: saleStatus }
  // S4-6: name who made the change. The actor is the request's authenticated
  // user (requireAuth, above) -- known synchronously here regardless of
  // whether it is ALSO persisted for later in-app display (that is S4-11b's
  // job, a separate action_history column). Same name/username fallback as
  // the sale-recorded message's Cashier line (line ~954) and the same
  // omit-the-line-if-unknown idiom `by` already uses in
  // formatStockChangeTelegramLines/formatTransferTelegramLines/
  // formatReturnTelegramLines, rather than printing "By: undefined".
  const actorName = actorSnapshot(user)
  // The LINES are composed by lib/telegram.ts (formatSaleStatusTelegramLines),
  // like every other event message. This handler used to build them here, and
  // that is how it kept sending the retired words "awaiting payment" long
  // after the app had renamed the status to "Not Paid": message wording is not
  // a route's job. This route's job is the facts.
  c.executionCtx.waitUntil(sendTelegramEvent(c.env, {
    type: 'status',
    lines: formatSaleStatusTelegramLines({
      receipt: sale.receipt_number || id,
      fromStatus: saleStatusWord(current),
      toStatus: saleStatusWord(target),
      customer: sale.customer_name,
      reason: cancelReason ? cancelReasonLabel(cancelReason) : null,
      skippedUnits: skipStock ? totalSkippedUnits : 0,
      lostFeeUsd: cancelFeeUsd,
      lostFeeKhr: cancelFeeKhr,
      by: actorName,
    }),
  }).catch((error) => console.error('[telegram] sale status notification failed', error)))
  // S4-2: echo the skip back so the client can badge the sale immediately
  // (and so a scripted caller can assert the flag actually took effect).
  const statusPayload = skipStock ? { ...payload, stock_skipped: 1 } : payload
  return c.json({ ...statusPayload, ...productNotes })
})

// PATCH /api/sales/:id/customer -- attach/detach a customer or membership on
// an already-recorded sale (and mirror it onto any returns already linked
// to that sale, matching the original's dual-table update). Ported from
// backend/src/routes/sales.ts -- did not exist yet in this Worker.
app.patch('/:id/customer', async (c) => {
  const db = getDb(c.env)
  const user = c.get('user')
  // Same reasoning as PATCH /:id/status above. No screen calls this route
  // any more: its one caller, Sales.tsx's attachSaleCustomer, was removed in
  // 02a017d8, and the Sales page now changes a sale's customer through
  // POST /bulk-update (lib/saleBulkUpdate.ts), which carries the cancelled-
  // sale refusal. It stays for clients still running an older build; remove
  // it once no deployed build can call it.
  if (getActionTier(user, 'sales', 'customer') !== 'full' || getActionTier(user, 'sales', 'customer_reassign') !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const saleId = Number(c.req.param('id'))
  if (!Number.isSafeInteger(saleId) || saleId <= 0) return c.json({ error: 'Sale not found' }, 404)
  const body = await c.req.json<{
    customerId?: number
    membershipNumber?: string
    clearAssignment?: boolean
    client_request_id?: string
    expected_updated_at?: string | null
    expectedUpdatedAt?: string | null
    [key: string]: unknown
  }>().catch(() => ({} as Record<string, unknown>))
  const requestId = normalizeClientRequestId(body.client_request_id)
  const expectedUpdatedAt = getExpectedUpdatedAt(body)
  if (!requestId || expectedUpdatedAt == null) {
    return c.json({
      error: 'Refresh this app before changing a sale customer, then try again.',
      code: !requestId ? 'client_request_id_required' : 'expected_updated_at_required',
      action: 'refresh_required',
    }, 400)
  }
  const currentActorId = actorId(user)
  if (!currentActorId) return c.json({ error: 'Authenticated user id is required.', code: 'actor_required' }, 400)
  const shouldClear = Boolean(body.clearAssignment)
  const requestedCustomerId = Number(body.customerId)
  const requestedMembership = String(body.membershipNumber || '').trim()
  const canonicalRequest = {
    sale_id: saleId,
    expected_updated_at: expectedUpdatedAt,
    target: shouldClear
      ? { kind: 'clear' }
      : Number.isSafeInteger(requestedCustomerId) && requestedCustomerId > 0
        ? { kind: 'customer_id', id: requestedCustomerId }
        : { kind: 'membership_number', number: requestedMembership.toLowerCase() },
  }
  const requestDigest = await saleMutationDigest(canonicalRequest)
  const sourceId = `actor:${currentActorId}:request:${requestId}`
  const prior = await db.prepare(`
    SELECT request_digest,response_json FROM sale_record_events
    WHERE source_kind='sale_customer' AND source_id=@source_id AND generation=0
  `).get<{ request_digest: string | null; response_json: string | null }>({ source_id: sourceId })
  if (prior) {
    if (prior.request_digest !== requestDigest) {
      return c.json({ error: 'client_request_id was already used with different sale customer data.', code: 'idempotency_conflict' }, 409)
    }
    return c.json(JSON.parse(prior.response_json || '{}') as Record<string, unknown>)
  }

  const sale = await db.prepare(`
    SELECT s.*,COALESCE(v.revision,0) AS write_revision,
      source_customer.id AS source_customer_exists,
      source_customer.membership_number AS source_membership_number,
      source_customer.is_anonymous AS source_customer_is_anonymous
    FROM sales s
    LEFT JOIN sale_write_revisions v ON v.sale_id=s.id
    LEFT JOIN customers source_customer ON source_customer.id=s.customer_id
    WHERE s.id=?
  `).get<Record<string, unknown> & {
    id: number
    customer_id: number | null
    customer_name: string | null
    updated_at: string | null
    write_revision: number
    source_customer_exists: number | null
    source_membership_number: string | null
    source_customer_is_anonymous: number | null
  }>([saleId])
  if (!sale) return c.json({ error: 'Sale not found' }, 404)

  // S4-41: a cancelled sale is read-only. The owner's rule for every sale
  // edit is "all status except cancelled", and this route was the one edit
  // surface with NO status check at all -- every other one (amendments,
  // added lines, status changes) already refuses a cancelled sale, so a
  // cancelled sale's customer could still be reassigned from the detail
  // modal while its items, money and delivery were all frozen. Reassigning
  // the buyer on a cancelled sale also rewrites that customer's purchase
  // history to include a sale that never happened.
  if (String(sale.sale_status || 'completed') === 'cancelled') {
    return c.json({
      error: 'This sale was cancelled, so its customer cannot be changed. Un-cancel it first.',
      code: 'cancelled_sale_read_only',
    }, 400)
  }

  try {
    assertUpdatedAtMatch('sale', sale, getExpectedUpdatedAt(body))
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof WriteConflictError) {
      const { body: conflictBody, status } = writeConflictResponse(error)
      return c.json(conflictBody, status)
    }
    throw error
  }

  let customer: { id: number; name: string | null; membership_number: string | null; phone: string | null; address: string | null; is_anonymous: number } | undefined
  if (!shouldClear) {
    if (Number.isSafeInteger(requestedCustomerId) && requestedCustomerId > 0) {
      customer = await db.prepare('SELECT id, name, membership_number, phone, address, is_anonymous FROM customers WHERE id = ?').get([requestedCustomerId])
    } else {
      if (requestedMembership) {
        customer = await db.prepare('SELECT id, name, membership_number, phone, address, is_anonymous FROM customers WHERE lower(trim(membership_number)) = lower(trim(?))').get([requestedMembership])
      }
    }
    if (!customer) return c.json({ error: 'Customer or membership number not found' }, 404)
    if (isAnonymousCustomer(customer)) return c.json({ error: ANONYMOUS_CUSTOMER_MUTATION_ERROR, code: ANONYMOUS_CUSTOMER_ERROR_CODE }, 400)
  }

  const currentName = String(sale.customer_name || '').trim()
  const sourceIsAnonymous = isAnonymousCustomer({ is_anonymous: sale.source_customer_is_anonymous })
  const assignmentUnchanged = customer
    ? Number(sale.customer_id) === customer.id
    : (sale.customer_id == null && !currentName) || sourceIsAnonymous
  if (assignmentUnchanged) {
    return c.json({ id: saleId, updated_at: sale.updated_at || expectedUpdatedAt })
  }
  let assignmentPlan: Awaited<ReturnType<typeof prepareCustomerAssignments>>
  try {
    assignmentPlan = await prepareCustomerAssignments(db, [{ id: saleId, sourceId: sale.customer_id, targetId: customer?.id ?? null }])
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (isLoyaltyAssignmentError(error)) return c.json({ error: LOYALTY_REASSIGNMENT_MESSAGE, code: LOYALTY_REASSIGNMENT_CODE }, 409)
    throw error
  }

  const identityState = (id: number | null, name: string | null): SaleRecordChange['before'] => {
    const normalizedName = String(name || '').trim() || null
    return id == null && normalizedName == null
      ? { state: 'known_none' }
      : { state: 'known_value', value: { id, name: normalizedName } }
  }
  const membershipState = (number: string | null): SaleRecordChange['before'] => {
    const normalized = String(number || '').trim() || null
    return normalized
      ? { state: 'known_value', value: { number: normalized, discount_usd: null, discount_khr: null, points_redeemed: null } }
      : { state: 'known_none' }
  }
  const beforeCustomer = sourceIsAnonymous ? { state: 'known_none' } as const : identityState(sale.customer_id, sale.customer_name)
  const afterCustomer = identityState(customer?.id ?? null, customer?.name ?? null)
  const beforeMembership: SaleRecordChange['before'] = sale.customer_id == null || sourceIsAnonymous
    ? { state: 'known_none' }
    : sale.source_customer_exists == null
      ? { state: 'unknown' }
      : membershipState(sale.source_membership_number)
  const afterMembership = membershipState(customer?.membership_number ?? null)
  const changes: SaleRecordChange[] = []
  if (JSON.stringify(beforeCustomer) !== JSON.stringify(afterCustomer)) {
    changes.push({ field: 'customer', before: beforeCustomer, after: afterCustomer })
  }
  if (JSON.stringify(beforeMembership) !== JSON.stringify(afterMembership)) {
    changes.push({ field: 'membership', before: beforeMembership, after: afterMembership })
  }
  const mutationStamp = new Date().toISOString()
  const response = { id: saleId, updated_at: mutationStamp }
  const eventInsert = buildSaleRecordEventsInsert([{
    saleId,
    sourceKind: 'sale_customer',
    sourceId,
    generation: 0,
    kind: 'customer_changed',
    via: 'apply',
    subject: sale.receipt_number == null ? null : String(sale.receipt_number),
    actorId: currentActorId,
    actorUsername: actorSnapshot(user),
    occurredAt: mutationStamp,
    changes,
    requestDigest,
    response,
  }])!
  assertSaleRecordBatchBounds(7, { beforeCustomer, afterCustomer, beforeMembership, afterMembership }, eventInsert.eventsBytes)

  const customerSearchNormalized = normalizeSearchText([
    sale.receipt_number,
    sale.cashier_name,
    customer?.name,
    customer?.phone,
    sale.branch_name,
    sale.payment_method,
  ].filter(Boolean).join(' '))
  const customerReferenceGuard = customer
    ? bulkAssertion("EXISTS(SELECT 1 FROM customers WHERE id=@id AND COALESCE(name,'')=COALESCE(@name,'') AND COALESCE(phone,'')=COALESCE(@phone,'') AND COALESCE(address,'')=COALESCE(@address,'') AND COALESCE(membership_number,'')=COALESCE(@membership_number,'') AND COALESCE(is_anonymous,0)=0)", {
      id: customer.id,
      name: customer.name,
      phone: customer.phone,
      address: customer.address,
      membership_number: customer.membership_number,
    })
    : null
  const sourceReferenceGuard = sale.customer_id == null
    ? null
    : sale.source_customer_exists == null
      ? bulkAssertion('NOT EXISTS(SELECT 1 FROM customers WHERE id=@id)', { id: sale.customer_id })
      : bulkAssertion("EXISTS(SELECT 1 FROM customers WHERE id=@id AND COALESCE(membership_number,'')=COALESCE(@membership_number,'') AND COALESCE(is_anonymous,0)=@is_anonymous)", {
        id: sale.customer_id,
        membership_number: sale.source_membership_number,
        is_anonymous: sourceIsAnonymous ? 1 : 0,
      })

  try {
    await db.batch([
      ...(assignmentPlan ? [assignmentPlan.pre] : []),
      saleRevisionGuard(Number(saleId), Number(sale.write_revision)),
      ...(sourceReferenceGuard ? [sourceReferenceGuard] : []),
      ...(customerReferenceGuard ? [customerReferenceGuard] : []),
      {
      sql: `UPDATE sales SET customer_id = @customer_id, customer_name = @customer_name, customer_phone = @customer_phone, customer_address = @customer_address, search_normalized = @search_normalized, updated_at = @updated_at WHERE id = @id`,
      params: {
        customer_id: customer?.id ?? null,
        customer_name: customer?.name ?? null,
        customer_phone: customer?.phone ?? null,
        // N21: the sale snapshots the DISPLAY address, never the Contact
        // Options JSON customers.address actually holds -- that JSON was what
        // the receipt and the sale detail were printing. The reference guard
        // above still compares the RAW column, because that is what it is
        // asserting has not changed underneath us.
        customer_address: contactDisplayAddress(customer?.address) || null,
        search_normalized: customerSearchNormalized,
        updated_at: mutationStamp,
        id: saleId,
      },
      },
      {
      sql: `UPDATE returns SET customer_id = @customer_id, customer_name = @customer_name, updated_at = @updated_at WHERE sale_id = @sale_id`,
      params: { customer_id: customer?.id ?? null, customer_name: customer?.name ?? null, updated_at: mutationStamp, sale_id: saleId },
      },
      ...(assignmentPlan ? [assignmentPlan.post] : []),
      eventInsert.statement,
      { sql: 'DELETE FROM sale_bulk_guards', params: {} },
      ordinaryBusinessMaintenanceGuard,
    ])
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (assignmentPlan && /malformed JSON/i.test(String(error))) return c.json({ error: LOYALTY_REASSIGNMENT_MESSAGE, code: LOYALTY_REASSIGNMENT_CODE }, 409)
    if (/constraint/i.test(String(error))) {
      const replay = await db.prepare(`
        SELECT request_digest,response_json FROM sale_record_events
        WHERE source_kind='sale_customer' AND source_id=@source_id AND generation=0
      `).get<{ request_digest: string | null; response_json: string | null }>({ source_id: sourceId })
      if (replay) {
        if (replay.request_digest === requestDigest) return c.json(JSON.parse(replay.response_json || '{}') as Record<string, unknown>)
        return c.json({ error: 'client_request_id was already used with different sale customer data.', code: 'idempotency_conflict' }, 409)
      }
      return c.json({ error: 'This sale or one of its linked returns changed. Refresh and try again.', code: 'write_conflict' }, 409)
    }
    throw error
  }

  // P4-4a: `response` is already fully built above and does not read the
  // audit row, so defer it. The cache bump is awaited first (W3 Slice A).
  await bumpVersions(c.env, ['sales', 'returns'])
  c.executionCtx.waitUntil(Promise.all([
    audit(c.env, user?.id ?? null, actorSnapshot(user), 'update', 'sale', saleId, {
      record_event: { source_kind: 'sale_customer', source_id: sourceId, generation: 0, sale_id: saleId },
      previous_customer_id: sale.customer_id ?? null,
      next_customer_id: customer?.id ?? null,
      membership_number: customer?.membership_number ?? null,
      cleared: shouldClear,
    }),
  ]))

  return c.json(response)
})

/**
 * A new full return marks its sale (return_review_state 'pending', lib/returnRefundSplit.ts). A person looks at the goods and the money and
 * confirms it here (owner, 20 Oct 2026). Nothing else of the sale changes: no amount, no status, no stock. Pressed twice, or by two people,
 * the first one stands and both get its answer.
 */
app.post('/:id/confirm-return', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'sales', 'status') !== 'full' && getActionTier(user, 'returns', 'add') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const saleId = Number(c.req.param('id'))
  if (!Number.isSafeInteger(saleId) || saleId <= 0) return c.json({ error: 'Sale not found' }, 404)
  const db = getDb(c.env)
  const now = new Date().toISOString()
  const [written] = await db.batch([
    {
      sql: `UPDATE sales SET return_review_state='confirmed',return_reviewed_at=@now,return_reviewed_by_id=@user_id,return_reviewed_by_name=@user_name,updated_at=@now
        WHERE id=@id AND return_review_state='pending' AND COALESCE(sale_status,'')<>'cancelled'`,
      params: { id: saleId, now, user_id: actorId(user), user_name: actorSnapshot(user) },
    },
    buildAuditStatement(actorId(user), actorSnapshot(user), 'return_confirmed', 'sale', saleId, null, undefined, { onlyAfterChange: true }),
    ordinaryBusinessMaintenanceGuard,
  ])
  const sale = await db.prepare('SELECT id,updated_at,return_review_state,return_reviewed_at,return_reviewed_by_name FROM sales WHERE id=?')
    .get<{ id: number; updated_at: string | null; return_review_state: string | null; return_reviewed_at: string | null; return_reviewed_by_name: string | null }>([saleId])
  if (!sale) return c.json({ error: 'Sale not found' }, 404)
  if (sale.return_review_state !== 'confirmed') return c.json({ error: 'This sale has no full return to confirm.', code: 'no_return_to_confirm' }, 409)
  if (Number(written?.meta?.changes ?? 0) > 0) await bumpVersions(c.env, ['sales'])
  return c.json(sale)
})

// ---------------------------------------------------------------------------
// POST /api/sales/:id/items -- add product lines to a sale that already
// exists (S4-24b).
//
// Until now the Sales page could change a sale's status, its customer and
// its membership, but never its CONTENTS: a customer who asked for one more
// item right after paying had to be rung up as a second, unrelated sale.
//
// Every rule this endpoint applies -- which statuses accept a line, how many
// units leave the shelf, which lots they come from, and what happens to the
// totals -- lives in lib/saleLineAddition.ts, which a pure test drives
// against a real in-memory schema (scripts/test-sale-add-items-pure.cjs).
// This handler is the I/O around it: gate, read, plan, one atomic batch,
// bookkeeping, undo record.
//
// It deliberately does NOT touch the PATCH /:id/status handler above or its
// transition planner -- a line added here is a NEW held quantity, computed
// by the same heldQuantity() invariant that route moves stock by, not a
// status change.
//
// PERMISSION (decision 5): the granular `sales -> add_items` action at FULL
// tier, server-side. Adding goods to a recorded sale moves stock and raises
// what the customer owes, so it is not covered by the coarse 'sales' grant
// (a view-tier bookkeeper must not reach it) and it is not the same act as
// changing a status, so it is not folded into `sales.status` either. The
// undo applier declares the identical permission+action, so a replay cannot
// be the one path that writes this section more loosely than the route.
//
// NOT BUILT here, on purpose: damaged-lot sourcing (POST /'s damaged_lot_id
// path), per-line manual/product discounts, and membership point redemption
// against the added line. Each is its own money rule and none of them has a
// place to be entered on this surface yet.
app.post('/:id/items', async (c) => {
  const db = getDb(c.env)
  const user = c.get('user')
  if (getActionTier(user, 'sales', 'add_items') !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }

  const id = c.req.param('id')
  const body = await c.req.json<{
    items?: Array<{
      product_id?: number
      id?: number
      quantity?: number
      applied_price_usd?: number
      branch_id?: number
      batch_id?: number | null
      batch_label?: string | null
      batch_expiry_date?: string | null
      unlotted_stock?: boolean
    }>
    notes?: string
    client_request_id?: string
    expected_exchange_rate?: number | string
    [key: string]: unknown
  }>().catch(() => ({} as Record<string, unknown>))

  try {
  const addItemsRequestId = normalizeClientRequestId(body.client_request_id)
  if (!addItemsRequestId) return c.json({ error: 'client_request_id is required when adding sale items.', code: 'client_request_id_required' }, 400)
  const addItemsCanonical = JSON.stringify(saleLineReceiptCanonical(Number(id), 'add_items', body))
  const addItemsDigest = await saleMutationDigest(JSON.parse(addItemsCanonical))
  const priorAddition = await db.prepare(`SELECT request_digest,response_json FROM sale_mutation_receipts
    WHERE actor_id=@actor AND mutation_kind='add_items' AND request_id=@request`)
    .get<{ request_digest: string; response_json: string }>({ actor: user.id, request: addItemsRequestId })
  if (priorAddition) {
    if (priorAddition.request_digest !== addItemsDigest) return c.json({ error: 'client_request_id was already used with different added items.', code: 'idempotency_conflict' }, 409)
    return c.json(storedMutationResponse(priorAddition.response_json))
  }
  if (body.money_precision_version !== 1) return c.json({ error: 'Preserve the pending request and review this basket with the current app.', code: 'money_precision_review_needed' },409)
  if (!await saleMoneySchemaReady(db)) return c.json({ error: 'Sale precision schema is not ready.', code: 'money_precision_schema_not_ready' },503)

  const rawItems = Array.isArray(body.items) ? body.items : []
  if (!rawItems.length) return c.json({ error: 'Add items to the sale first.', code: 'sale_items_required' }, 400)
  // Bounded so one request cannot build a D1 batch of unbounded size; the
  // POS cart itself is the place for a large order.
  if (rawItems.length > 50) return c.json({ error: 'Add up to 50 lines at a time.', code: 'sale_lines_limit' }, 400)

  const sale = await db.prepare('SELECT s.*,COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=s.id),0) AS write_revision FROM sales s WHERE s.id = ?').get<Record<string, unknown> & {
    id: number
    sale_status: string | null
    updated_at: string | null
    branch_id: number | null
    receipt_number: string | null
    write_revision: number
  }>([id])
  if (!sale) return c.json({ error: 'Sale not found' }, 404)

  try {
    assertUpdatedAtMatch('sale', sale, getExpectedUpdatedAt(body))
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof WriteConflictError) {
      const { body: conflictBody, status } = writeConflictResponse(error)
      return c.json(conflictBody, status)
    }
    throw error
  }

  const saleId = Number(sale.id)
  const saleStatus = String(sale.sale_status || 'completed')
  const precisionBasket = await capturePrecisionBasket(db,sale)
  const moneySettings = await readAmendmentMoneySettings(db)
  const exchangeRate = Number(sale.exchange_rate)
  if (!Number.isFinite(exchangeRate) || exchangeRate <= 0) throw new SaleMoneyContractError('money_precision_invalid_rate')
  const reviewedRate = Number(body.expected_exchange_rate)
  if (!Number.isFinite(reviewedRate) || reviewedRate <= 0) {
    return c.json({ error: 'expected_exchange_rate is required to confirm the reviewed item addition.', code: 'expected_exchange_rate_required', current: { exchange_rate: exchangeRate } }, 400)
  }
  if (reviewedRate !== exchangeRate) {
    return c.json({ error: 'The exchange rate changed. Review the added items again.', code: 'exchange_rate_changed', current_exchange_rate: exchangeRate, current: { exchange_rate: exchangeRate } }, 409)
  }

  // A sale can carry real return records while its status row says something
  // else (imported/legacy rows), so the guard is given the evidence, not
  // just the label -- see guardSaleLineAddition's own comment.
  const returnedRow = await db.prepare(SALE_RETURN_EVIDENCE_SQL).get<{ found: number }>({ saleId })
  const guard = guardSaleLineAddition(saleStatus, !!returnedRow)
  if (!guard.ok) return c.json({ error: guard.error }, 400)

  // ---- Normalize (no DB access yet), same shape as POST /'s step 1 ----
  const requested: Array<{
    productId: number
    quantity: number
    branchId: number | null
    appliedPriceUsd: number | null
    batchId: number | null
    batchLabel: string | null
    batchExpiryDate: string | null
    unlottedStock: boolean
  }> = []
  const saleHeaderBranchId = Number(sale.branch_id)
  if (!Number.isSafeInteger(saleHeaderBranchId) || saleHeaderBranchId <= 0) {
    return c.json(NOT_SELLING_BRANCH_BODY, 400)
  }
  for (let index = 0; index < rawItems.length; index += 1) {
    const item = rawItems[index] || {}
    if (item.unlotted_stock !== undefined && typeof item.unlotted_stock !== 'boolean') {
      return c.json({ error: `Added item #${index + 1} has an invalid unlotted_stock flag` }, 400)
    }
    if (item.unlotted_stock === true && item.batch_id != null) {
      return c.json({ error: `Added item #${index + 1} cannot select both a received date and stock without a received date` }, 400)
    }
    const productId = Number(item.product_id || item.id)
    if (!Number.isFinite(productId) || productId <= 0) {
      return c.json({ error: `Added item #${index + 1} is missing a product` }, 400)
    }
    const quantity = Number(item.quantity)
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return c.json({ error: `Added item #${index + 1} has an invalid quantity` }, 400)
    }
    const rawPrice = Number(item.applied_price_usd)
    const lineBranchId = Number(item.branch_id ?? saleHeaderBranchId)
    if (!Number.isSafeInteger(lineBranchId) || lineBranchId <= 0 || lineBranchId !== saleHeaderBranchId) {
      return c.json(SALE_BRANCH_MISMATCH_BODY, 400)
    }
    requested.push({
      productId,
      quantity,
      // A line inherits the sale's branch unless it names its own, exactly
      // as a checkout line does -- the stock has to come off the shelf the
      // sale was rung up at.
      branchId: lineBranchId,
      appliedPriceUsd: Number.isFinite(rawPrice) && rawPrice >= 0 && item.applied_price_usd !== undefined && item.applied_price_usd !== null
        ? rawPrice
        : null,
      batchId: Number(item.batch_id) || null,
      batchLabel: item.batch_label ? String(item.batch_label) : null,
      batchExpiryDate: item.batch_expiry_date ? String(item.batch_expiry_date) : null,
      unlottedStock: item.unlotted_stock === true,
    })
  }

  // Added lines are sold exactly like checkout lines, so they answer to the
  // same selling-branch rule.
  const addedBranchIds = [saleHeaderBranchId]
  const addedBranchRows = await selectInChunks(addedBranchIds, 0, (chunk) => db
    .prepare(`SELECT id, name, role, is_active FROM branches WHERE id IN (${chunk.map(() => '?').join(',')})`)
    .all<{ id: number; name: string | null; role: unknown; is_active: number | null }>(chunk))
  // A sale made at a branch that has since been retired (Old Shop -> LC Store) takes new goods only at the active
  // selling branch the operator confirmed (X-Branch-Redirect): the sale and its new lines keep the sale's branch,
  // the units come off the confirmed branch, and the movement names both. Without a confirmed branch the request
  // is refused with branch_redirect_required, carrying the successor. Nothing is written before that.
  let additionEffect: { effectBranchId: number; branchName: string | null; addressedName: string | null } | null = null
  let additionResolver: BranchEffectResolver | null = null
  if (addedBranchRows.length === addedBranchIds.length && !firstUnsellableBranch(addedBranchRows)
    && addedBranchRows.some((branch) => Number(branch.is_active ?? 1) !== 1)) {
    additionResolver = new BranchEffectResolver(await readBranchDirectory(db), branchRedirectTarget(c))
    try {
      const effect = additionResolver.effect(saleHeaderBranchId, { sells: true })
      if (effect?.redirected) {
        const saleLabel = (sale as Record<string, unknown>).branch_name
        additionEffect = { effectBranchId: effect.effectBranchId, branchName: effect.effectName, addressedName: typeof saleLabel === 'string' && saleLabel ? saleLabel : effect.addressedName }
      }
    } catch (error) {
      const stockGuard = productStockGuardError(error)
      if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
      const refusal = branchEffectRefusal(error)
      if (refusal) return c.json(refusal, 409)
      throw error
    }
  }
  if (!additionEffect && (addedBranchRows.length !== addedBranchIds.length
    || addedBranchRows.some((branch) => Number(branch.is_active ?? 1) !== 1)
    || firstUnsellableBranch(addedBranchRows))) {
    return c.json(NOT_SELLING_BRANCH_BODY, 400)
  }
  if (additionEffect) {
    // A lot picked from the sale's branch is the lot that holds it at the confirmed branch now (a lot the
    // consolidation folded is its survivor).
    const survivors = await foldedLotSurvivors(db, additionEffect.effectBranchId, requested.map((item) => Number(item.batchId)).filter((id) => id > 0))
    for (const item of requested) {
      item.branchId = additionEffect.effectBranchId
      if (item.batchId) item.batchId = survivors.get(Number(item.batchId)) ?? item.batchId
    }
  }

  // ---- Current prices/costs, chunked for D1's parameter ceiling ----
  const productIds = [...new Set(requested.map((item) => item.productId))]
  const products = await selectInChunks(productIds, 0, (chunk) => db
    .prepare(`SELECT * FROM products WHERE id IN (${chunk.map(() => '?').join(',')})`)
    .all<Record<string,unknown> & { id: number; name: string; selling_price_usd: number; cost_price_usd: number; cost_price_khr: number }>(chunk))
  const productMap = new Map(products.map((product) => [product.id, product]))
  for (const item of requested) {
    if (!productMap.has(item.productId)) {
      return c.json({ error: `Product #${item.productId} no longer exists.` }, 400)
    }
  }

  // S4-2 + S4-3: the status is only half the question. A sale carrying the
  // sticky `stock_skipped` flag is permanently outside the stock ledger, and
  // adding a line to it must not take units the system never took. Before
  // S4-3 this hole was invisible -- the only stock_skipped sales were
  // migrated ones sitting in awaiting_payment, which held nothing anyway --
  // but now that awaiting_payment holds, the flag is the ONLY thing standing
  // between a migrated sale and a deduction it must never make.
  const skipStock = saleSkipsStock(sale as AmendableSaleRow)
  const deductsStock = saleStatusDeductsStock(saleStatus) && !skipStock

  // ---- Plan the lines: FIFO lots first (the checkout's own rule, called) --
  const lotsByKey = await readFifoLotAvailabilityForCart(
    db,
    requested
      .filter((item) => item.branchId)
      .map((item) => ({ productId: item.productId, branchId: item.branchId as number })),
  )
  const pricingRulesSince=liveRulesSince()
  const addRuleRows=await db.prepare(LIVE_RULES_SQL).all<Record<string,unknown>>({rules_since:pricingRulesSince})
  const addSourceGuard=pricingSourceGuard(products,addRuleRows,pricingRulesSince)
  const addedPool:CapturedPricingPool={version:1,pool_key:crypto.randomUUID(),evaluation_time:new Date().toISOString(),exchange_rate:exchangeRate,rules:[],
    lines:requested.map((item,index)=>{
      const raw=rawItems[index] as SaleItemInput, product=productMap.get(item.productId)!
      if (!raw.client_line_key || !['selling','wholesale','manual'].includes(raw.pricing_source || ''))
        throw new SaleMoneyContractError('money_precision_pricing_intent_required')
      return {line_key:raw.client_line_key,source:raw.pricing_source!,product:{...capturePricingProduct(product),
        selling_price_usd:sellingPriceCeilCent(Number(product.selling_price_usd ?? 0)),wholesale_price_usd:product.wholesale_price_usd==null?null:sellingPriceCeilCent(Number(product.wholesale_price_usd))},
        selling_price_input_usd:raw.selling_price_input_usd??null,
        ...(raw.display_price_mode===undefined?{}:{display_price_mode:raw.display_price_mode}),
        manual:{type:raw.manual_discount_type==null?'none':raw.manual_discount_type as 'fixed'|'percent',
          value:raw.manual_discount_type==='percent'?raw.manual_discount_value??0:newSaleMoney4(raw.manual_discount_value)}}
    })}
  const addedQuantities=Object.fromEntries(requested.map((line,index)=>[addedPool.lines[index].line_key,line.quantity]))
  const addedPricing=evaluateCapturedPricingPool(addedPool,addedQuantities,{refuseOversizedFixed:true})
  const provisionalAllocation={version:1 as const,lines:addedPool.lines.map(line=>({line_key:line.line_key,amount:addedPricing.get(line.line_key)!.total_usd})),discount_usd:0,membership_discount_usd:0,tax_usd:0}
  const existingPricing=Number(sale.money_precision_version)===1?validateCapturedSaleBasket(precisionBasket.lines,sale,precisionBasket.identityBindings):[]
  if (addedPool.lines.some(line=>existingPricing.some(old=>old.line_key===line.line_key))) throw new SaleMoneyContractError('money_precision_invalid_snapshot')
  for (const [index,line] of addedPool.lines.entries()) {
    if (!quoteStands(line,(rawItems[index] as SaleItemInput).pricing_quote,addedPricing.get(line.line_key)!))
      return c.json({error:'Review the current added-item quote.',code:'sale_pricing_quote_conflict',pricing_quotes:[...addedPricing].map(([client_line_key,amounts])=>({client_line_key,...amounts}))},409)
  }
  const candidateLines = requested.map((item,index) => {
    const product = productMap.get(item.productId)
    const lineKey=addedPool.lines[index].line_key
    const unitPriceUsd=addedPricing.get(lineKey)!.applied_price_usd
    return {
      pricingSnapshotJson:serializeSaleItemPricing(addedPool,addedQuantities,lineKey,provisionalAllocation),
      moneyPrecisionVersion: 1 as const,
      productId: item.productId,
      productName: product?.name || `product #${item.productId}`,
      quantity: item.quantity,
      branchId: item.branchId,
      unitPriceUsd,
      costPriceUsd: product?.cost_price_usd == null ? null : newSaleMoney4(product.cost_price_usd),
      costPriceKhr: product?.cost_price_khr == null ? null : newSaleMoney4(product.cost_price_khr),
      batchId: item.batchId,
      batchLabel: item.batchLabel,
      batchExpiryDate: item.batchExpiryDate,
      unlottedStock: item.unlottedStock,
      ...(additionEffect ? { recordedBranchId: saleHeaderBranchId, effect: { branchName: additionEffect.branchName, addressedName: additionEffect.addressedName } } : {}),
    }
  })
  const explicitBatchResolution = resolveExplicitSaleLineBatches(candidateLines, lotsByKey)
  if (!explicitBatchResolution.ok) {
    return c.json({ error: explicitBatchResolution.error }, 409)
  }
  const planned = allocateNewSaleLines(
    explicitBatchResolution.lines,
    lotsByKey,
    saleStatus,
    skipStock,
  )

  let plan = planSaleLineAddition({
    saleId,
    saleStatus,
    lines: planned,
    exchangeRate,
    userId: user?.id ?? null,
    userName: actorSnapshot(user),
  })

  // ---- Pre-flight availability, plain reads, exactly like POST /'s step 2:
  // D1's batch() is atomic but cannot branch mid-batch, so a shortage has to
  // be reported before the write is built. The CHECK(quantity >= 0)
  // constraints below remain the real race guard. ----
  if (plan.deductions.length) {
    const branchIds = [...new Set(plan.deductions.map((entry) => entry.branch_id))]
    for (const branchId of branchIds) {
      const idsForBranch = [...new Set(plan.deductions.filter((entry) => entry.branch_id === branchId).map((entry) => entry.product_id))]
      const rows = await selectInChunks(idsForBranch, 1, (chunk) => db
        .prepare(`SELECT product_id, quantity FROM branch_stock WHERE +branch_id = CAST(? AS INTEGER) AND product_id IN (${chunk.map(() => '?').join(',')})`)
        .all<{ product_id: number; quantity: number }>([branchId, ...chunk]))
      const available = new Map(rows.map((row) => [row.product_id, row.quantity]))
      for (const entry of plan.deductions.filter((item) => item.branch_id === branchId)) {
        const have = available.get(entry.product_id) || 0
        if (entry.quantity > have) {
          const name = productMap.get(entry.product_id)?.name || `product #${entry.product_id}`
          return c.json({ error: `Insufficient stock for ${name}: requested ${entry.quantity}, available ${have}`, code: 'insufficient_stock_for_item', params: { product: name, requested: entry.quantity, available: have } }, 409)
        }
      }
    }
  }

  // ---- Totals (decision 3). Subtotal is re-summed from the sale's OWN
  // lines rather than added onto the stored column, so a row whose stored
  // subtotal had drifted is corrected instead of carrying the drift. Both
  // discounts and the tender stay frozen; TAX follows the lines when the sale
  // was taxed at the rate `settings.tax_rate` holds today (S4-30 DECISION 4a).
  // See lib/saleLineAddition.ts and lib/saleAmendments.ts. ----
  const subtotalBeforeUsd = Number(sale.money_precision_version)===0?Number(sale.subtotal_usd):sumMoney4(precisionBasket.lines.map(line => Number(line.total_usd)))
  const subtotalAfterUsd = sumMoney4([subtotalBeforeUsd,plan.addedSubtotalUsd])
  const taxPlan = planAmendedTax({
    saleId,
    sale: sale as AmendableSaleRow,
    settings: moneySettings.tax,
    subtotalBeforeUsd,
    subtotalAfterUsd,
    exchangeRate,
  })
  const money = recomputeSaleMoneyAfterAmendment({
    moneyPrecisionVersion: 1,
    sale: sale as AmendableSaleRow,
    subtotalUsd: subtotalAfterUsd,
    taxUsdOverride: taxPlan.taxUsdOverride,
    changeExchangeRate: moneySettings.changeExchangeRate,
    exchangeRateOverride: exchangeRate,
  })
  const addItemsStamp = new Date().toISOString()
  const addItemsOperationId = crypto.randomUUID()
  const lineMoneyRowsBefore = await db.prepare(`
    SELECT id,applied_price_usd,applied_price_khr,total_usd,total_khr,
           product_discount_usd,product_discount_khr,base_price_usd,base_price_khr,
           manual_discount_usd,manual_discount_khr,pricing_snapshot_json
    FROM sale_items WHERE sale_id=? ORDER BY id
  `).all<Record<string, unknown>>([saleId])
  const lineMoneyBefore = captureSaleLineKhrSnapshot(lineMoneyRowsBefore)
  const lineMoneyAfter = captureSaleLineKhrSnapshot(lineMoneyRowsBefore)
  const moneyBefore = amendmentMoneyBefore(sale)
  const moneyAfter = amendmentMoneyAfter(
    sale,
    money,
    exchangeRate,
    addItemsStamp,
    taxPlan.outcome.taxUsd,
    Number(sale.delivery_fee_usd) || 0,
  )
  const statusAfter = moveStatusWithTotal(sale, moneyBefore, moneyAfter)
  const addHeaderConflict=reviewSaleHeaderQuote(body,sale,moneyAfter,moneySettings,taxPlan.outcome.taxUsd)
  if(addHeaderConflict)return c.json(addHeaderConflict,409)
  const finalAllocation={version:1 as const,lines:[...existingPricing.map(line=>({line_key:line.line_key,amount:line.amounts.total_usd})),...provisionalAllocation.lines],
    discount_usd:Number(sale.discount_usd),membership_discount_usd:Number(sale.membership_discount_usd),tax_usd:taxPlan.outcome.taxUsd}
  for (const [index,line] of planned.entries()) line.pricingSnapshotJson=serializeSaleItemPricing(addedPool,addedQuantities,addedPool.lines[index].line_key,Number(sale.money_precision_version)===1?finalAllocation:provisionalAllocation)
  plan=planSaleLineAddition({saleId,saleStatus,lines:planned,exchangeRate,userId:user?.id??null,userName:actorSnapshot(user)})
  for (const row of lineMoneyAfter) {
    if(Number(sale.money_precision_version)!==1)continue
    const old=parseSaleItemPricing(row.pricing_snapshot_json)!
    row.pricing_snapshot_json=serializeSaleItemPricing(old.pool,old.quantities,old.line_key,finalAllocation)
  }
  const isOldSale = Number(sale.money_precision_version) === 0, saleDiscountUsd = Number(sale.discount_usd) || 0
  const linesBefore = !isOldSale ? recordedDiscountLines(precisionBasket.lines) : saleDiscountUsd > 0 ? await oldSaleDiscountLines(db, saleId, precisionBasket.lines, precisionBasket.lines, exchangeRate) : []
  const { refusal: discountRefusal, confirmed: discountGiven } = await checkEditedDiscount(db, user, {
    lines: [...linesBefore, ...recordedDiscountLines([...planned.map((line) => ({ pricing_snapshot_json: line.pricingSnapshotJson, cost_price_usd: line.costPriceUsd, cost_price_khr: line.costPriceKhr }))])],
    changed: new Set(addedPool.lines.map((line) => line.line_key)), saleDiscountUsd, lessIsLeft: false, before: () => linesBefore,
    ...discountedSaleWords(sale, [...precisionBasket.lines, ...planned.map((line) => ({ product_id: line.productId, product_name: line.productName }))]) })

  // ---- The amendment ledger entries for this addition (S4-30).
  //
  // S4-24b's endpoint is SUBSUMED by the ledger rather than sitting beside it:
  // there is ONE way to add a line to a recorded sale, and it leaves ONE audit
  // trail. A second addition path with its own trail would make the feature
  // worse than not having it.
  //
  // The entries go in the SAME atomic batch as the lines they describe. That
  // costs one thing -- sale_item_id is not knowable until the batch returns
  // its last_row_ids, so these entries carry NULL there and identify the line
  // by product instead. That is the right trade: an added line whose audit
  // entry silently failed afterwards is a worse outcome than an entry without
  // a foreign key, and the line id is secondary anyway (a removed line's id
  // dangles by design -- the ledger snapshots the product name for exactly
  // this reason).
  //
  // One request is one act, so every line shares a group_id.
  const additionGroupId = crypto.randomUUID()
  const ledgerStatements = plan.lines.map((line) => {
    const totalBeforeUsd = moneyBefore.total_usd
    const totalAfterUsd = moneyAfter.total_usd
    return amendmentEntryStatement({
      moneyPrecisionVersion: 1,
      saleId,
      kind: 'line_added',
      groupId: additionGroupId,
      productId: line.productId,
      productName: line.productName,
      quantityBefore: 0,
      quantityAfter: line.quantity,
      before: precisionRecordMoney(moneyBefore),
      after: precisionRecordMoney(moneyAfter),
      totalBeforeUsd,
      totalAfterUsd,
      unitsMoved: -line.heldUnits || 0,
      stockSkipped: skipStock,
      note: String(body.notes || '').trim().slice(0, 500) || null,
      userId: user?.id ?? null,
      userName: actorSnapshot(user),
    })
  })

  const baseResponse: Record<string, unknown> = {
    id: saleId,
    receiptNumber: sale.receipt_number || null,
    saleStatus: statusAfter ?? saleStatus,
    addedLines: plan.lines.length,
    unitsDeducted: plan.deductedUnits,
    stockMoved: deductsStock,
    subtotalUsd: moneyAfter.subtotal_usd,
    totalUsd: moneyAfter.total_usd,
    totalKhr: moneyAfter.total_khr,
    outstandingUsd: outstandingAfterLineChangeUsd(sale, moneyAfter.total_usd, exchangeRate),
    exchangeRate,
    undoActionId: null,
    actionHistoryId: null,
    operationId: addItemsOperationId,
    currentReplayGeneration: 0,
    updated_at: addItemsStamp,
  }
  const reversal = {
    saleId,
    receiptNumber: sale.receipt_number || null,
    saleStatus,
    exchangeRate,
    moneyBefore: { ...moneyBefore, tax_usd: nullableNumber((sale as Record<string, unknown>).tax_usd) },
    moneyAfter: { ...moneyAfter, tax_usd: taxPlan.outcome.taxUsd },
    lineMoneyBefore,
    lineMoneyAfter,
    operationId: addItemsOperationId,
    lines: plan.lines.map((line) => ({
      pricingSnapshotJson:line.pricingSnapshotJson,
      saleItemId: 0,
      productId: line.productId,
      productName: line.productName,
      quantity: line.quantity,
      branchId: line.branchId,
      heldUnits: line.heldUnits,
      unitPriceUsd: line.unitPriceUsd,
      lineTotalUsd: line.lineTotalUsd,
      moneyPrecisionVersion: 1 as const,
      costPriceUsd: line.costPriceUsd,
      costPriceKhr: line.costPriceKhr,
      takes: line.takes,
    })),
  }

  const statementsForPlan: StatementList = []
  const lineOrdinalByStatement = new Map(plan.saleItemStatementIndexByLine.map((statementIndex, ordinal) => [statementIndex, ordinal]))
  for (const [statementIndex, statement] of plan.statements.entries()) {
    statementsForPlan.push(statement)
    const ordinal = lineOrdinalByStatement.get(statementIndex)
    if (ordinal !== undefined) {
      statementsForPlan.push({
        sql: `INSERT INTO sale_mutation_members(operation_id,entity_kind,entity_id,ordinal)
              VALUES(@operation,'sale_item',last_insert_rowid(),@ordinal)`,
        params: { operation: addItemsOperationId, ordinal },
      })
    }
  }
  let snapshotExpression = '@payload'
  for (let ordinal = 0; ordinal < plan.lines.length; ordinal += 1) {
    snapshotExpression = `json_set(${snapshotExpression},'$.lines[${ordinal}].saleItemId',COALESCE((SELECT entity_id FROM sale_mutation_members WHERE operation_id=@operation AND entity_kind='sale_item' AND ordinal=${ordinal}),0))`
  }
  snapshotExpression = `json_set(${snapshotExpression},'$.saleStateRevision',COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=@saleId),0))`
  const saleLabel = sale.receipt_number || `#${saleId}`
  const lineCount = plan.lines.length
  const auditDetails = JSON.stringify({
    action: 'add_items', operation_id: addItemsOperationId,
    receipt_number: sale.receipt_number || null, sale_status: saleStatus, ...(statusAfter ? { sale_status_after: statusAfter } : {}),
    lines: lineCount, units_deducted: plan.deductedUnits,
    subtotal_before: moneyBefore.subtotal_usd, subtotal_after: moneyAfter.subtotal_usd,
    total_before: moneyBefore.total_usd, total_after: moneyAfter.total_usd,
    exchange_rate_before: sale.exchange_rate ?? null, exchange_rate_after: exchangeRate,
    notes: String(body.notes || '').trim().slice(0, 500) || null,
  })

  // Receipt, core rows, lot allocations, ledger, snapshot and action history
  // commit as one D1 transaction. Every dynamic row id is captured through
  // last_insert_rowid() into the operation member table before it is needed.
  let batchResults: Array<{ meta?: { last_row_id?: number } }> = []
  let historyStatementIndex = -1
  try {
    const atomicStatements: StatementList = [
      { sql: 'DELETE FROM sale_mutation_guards', params: {} },
      { sql: 'DELETE FROM sale_bulk_guards', params: {} },
      // A redirected addition re-proves inside the commit that the confirmed branch still sells and the sale's
      // branch is still retired; otherwise the sale's own branch must still be an active selling branch.
      ...(additionEffect ? [sellingBranchGuardStatement(additionEffect.effectBranchId), effectGuardStatement(additionResolver!.guards())!] : [sellingBranchGuardStatement(saleHeaderBranchId)]),
      amendmentSettingsGuard(moneySettings),
      saleRevisionGuard(saleId, Number(sale.write_revision)),
      ...precisionBasket.guards,
      addSourceGuard,
      saleMutationReceiptStatement({
        operationId: addItemsOperationId, actorId: Number(user.id), saleId, kind: 'add_items',
        requestId: addItemsRequestId, requestDigest: addItemsDigest, requestJson: addItemsCanonical,
        before: { money: moneyBefore, lines: lineMoneyBefore },
        after: { money: moneyAfter, lines: lineMoneyAfter },
        response: baseResponse, stamp: addItemsStamp,
        identityBindings:precisionBasket.identityBindings,
      }),
      ...planUnlottedSaleLineGuards(plan.lines),
      ...statementsForPlan,
      ...buildOperationAllocationStatements(plan.lines, addItemsOperationId, addItemsStamp),
      ...taxPlan.statements,
      ...saleLineKhrSnapshotStatements(saleId,lineMoneyAfter),
      canonicalSaleChildrenGuard(saleId,Number((sale as Record<string,unknown>).money_precision_version)),
      saleMoneyUpdateStatement(saleId, moneyAfter),
      ...ledgerStatements,
      {
        sql: `INSERT INTO undo_snapshots(kind,status,payload_json,created_by_id,created_by_name)
              VALUES('sale.add_items','applied',${snapshotExpression},@byId,@byName)`,
        params: { payload: packedAddItemsReversalJson(reversal), operation: addItemsOperationId, saleId, byId: user.id, byName: actorSnapshot(user) },
      },
      {
        sql: `INSERT INTO sale_mutation_members(operation_id,entity_kind,entity_id,ordinal)
              VALUES(@operation,'undo_snapshot',last_insert_rowid(),0)`,
        params: { operation: addItemsOperationId },
      },
    ]
    historyStatementIndex = atomicStatements.length
    atomicStatements.push({
      sql: `INSERT INTO action_history(scope,entity,entity_id,label,undo_label,redo_label,reversible,status,undo_payload,redo_payload,created_by_id,created_by_name)
            SELECT 'sales','sale',@entityId,@label,@undoLabel,@redoLabel,1,'undoable',
                   json_object('applier','sale.add_items','snapshot_id',entity_id,'operation_id',@operation,'generation',0),
                   json_object('applier','sale.add_items','snapshot_id',entity_id,'operation_id',@operation,'generation',0),@byId,@byName
            FROM sale_mutation_members WHERE operation_id=@operation AND entity_kind='undo_snapshot' AND ordinal=0`,
      params: {
        operation: addItemsOperationId, entityId: String(saleId),
        label: `Added ${lineCount} item${lineCount === 1 ? '' : 's'} to sale ${saleLabel}`,
        undoLabel: `Undo items added to sale ${saleLabel}`,
        redoLabel: `Redo items added to sale ${saleLabel}`,
        byId: user.id, byName: actorSnapshot(user),
      },
    })
    atomicStatements.push(
      {
        sql: `UPDATE sale_mutation_receipts SET history_id=last_insert_rowid(),generation=0,
              sale_revision=COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=@saleId),0),
              response_json=${canonicalMutationResponseSql("json_set(response_json,'$.undoActionId',last_insert_rowid(),'$.actionHistoryId',last_insert_rowid())")},updated_at=@stamp
              WHERE id=@operation`,
        params: { operation: addItemsOperationId, saleId, stamp: addItemsStamp,validatedIdentityBindings:JSON.stringify(precisionBasket.identityBindings) },
      },
      {
        sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,details,table_name,record_id,new_value)
              VALUES(@userId,@userName,'update','sale',@saleId,@details,'sale',@saleId,@details)`,
        params: { userId: user.id, userName: actorSnapshot(user), saleId: String(saleId), details: auditDetails },
      },
      { sql: 'DELETE FROM sale_mutation_guards', params: {} },
      { sql: 'DELETE FROM sale_bulk_guards', params: {} },
    )
    if (discountGiven) atomicStatements.push(buildAuditStatement(Number(user.id), actorSnapshot(user), 'discount_confirmed', 'sale', saleId, discountGiven))
    if (discountRefusal) atomicStatements.push(PRICE_NEEDS_OK)
    batchResults = await executeStockTransaction(db, atomicStatements, 'retry') as typeof batchResults
  } catch (error) {
    const retry = await db.prepare(`SELECT request_digest,response_json FROM sale_mutation_receipts
      WHERE actor_id=@actor AND mutation_kind='add_items' AND request_id=@request`)
      .get<{ request_digest: string; response_json: string }>({ actor: user.id, request: addItemsRequestId })
    if (retry?.request_digest === addItemsDigest) {
      // The additions committed and only the answer was lost: the hook may never have run, and its claim keys make a second run safe.
      c.executionCtx.waitUntil(recordStockCrossings(c.env, { saleId: null, lines: plan.deductions.map((entry) => ({ productId: entry.product_id, branchId: entry.branch_id, quantity: entry.quantity })) }))
      return c.json(storedMutationResponse(retry.response_json))
    }
    if (retry) return c.json({ error: 'client_request_id was already used with different added items.', code: 'idempotency_conflict' }, 409)
    if (discountRefusal && stoppedForPrice(error)) return c.json(discountRefusal, 409)
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    const message = (error as Error).message || ''
    if (/malformed JSON/i.test(message)) {
      const sourceConflict = await classifyPricingSourceConflict(db, products, addRuleRows, pricingRulesSince)
      if (sourceConflict === 'pricing') return c.json({error:'Pricing changed before the added items were saved.',code:'sale_pricing_quote_conflict'},409)
      if (sourceConflict === 'stock') return c.json({error:SALE_STOCK_CHANGED_ERROR,code:SALE_STOCK_CHANGED_CODE},409)
    }
    if (/CHECK constraint|constraint failed/i.test(message)) {
      return c.json({ error: 'The sale, stock, or monetary settings changed. Refresh and review the added items again.', code: 'write_conflict' }, 409)
    }
    return c.json(unexpectedFailureBody('sales', error, 'Failed to add sale items.', 'sale_add_items_failed'), 500)
  }

  // I2-1: a sale moves stock only -- 'stock', not the catalog version. Awaited before the response (W3 Slice A).
  await bumpVersions(c.env, ['stock', 'sales'])
  // Lines added to a sale take stock like the sale did (owner ruling 6 Oct 2026: alert when a deduction crosses the threshold).
  // sale_id stays null: the sale's own create already holds the sale key for these products.
  c.executionCtx.waitUntil(recordStockCrossings(c.env, {
    saleId: null,
    lines: plan.deductions.map((entry) => ({ productId: entry.product_id, branchId: entry.branch_id, quantity: entry.quantity })),
  }))

  const committed = await db.prepare('SELECT response_json FROM sale_mutation_receipts WHERE id=?')
    .get<{ response_json: string }>([addItemsOperationId])
  if (!committed) return c.json({ error: 'The added items committed without a durable receipt.', code: 'receipt_missing' }, 500)
  const response = storedMutationResponse(committed.response_json)
  const historyId = Number(batchResults[historyStatementIndex]?.meta?.last_row_id || 0)
  if (historyId > 0) response.actionHistoryId = response.undoActionId = historyId
  return c.json(response)
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof SaleHeaderQuoteError || error instanceof SaleDiscountRefusedError) return c.json({error:error.message,code:error.code},400)
    if (error instanceof SaleMoneyContractError || error instanceof MoneyPrecisionError || error instanceof SaleItemPricingError || error instanceof ProductMergeLineageError) return c.json({ error: error.message, code: error.code },409)
    throw error
  }
})

// ---------------------------------------------------------------------------
// GET /api/sales/:id/amendments -- the sale's audit trail (S4-30).
//
// This is the STAFF-facing read, and it is the whole point of the feature: the
// original value plus every amendment on top of it, each with what changed, by
// how much, who did it and when. The customer-facing receipt reads none of
// this -- it renders the net state off `sale_items` + the `sales` row, exactly
// as it always did.
//
// Read-gated, not write-gated: a view-tier bookkeeper who can see the sale can
// see how it got that way. Hiding the trail from the people who reconcile the
// books would defeat it.
// ---------------------------------------------------------------------------
app.get('/delivery-options', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'sales', 'amend') !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const search = String(c.req.query('search') || '').trim().toLowerCase()
  const pattern = `%${search.replace(/[%_]/g, '\\$&')}%`
  const rows = await getDb(c.env).prepare(`
    SELECT id,name,phone,area,address
    FROM delivery_contacts
    WHERE @search=''
      OR lower(COALESCE(name,'')) LIKE @pattern ESCAPE '\\'
      OR lower(COALESCE(area,'')) LIKE @pattern ESCAPE '\\'
      OR lower(COALESCE(phone,'')) LIKE @pattern ESCAPE '\\'
      OR lower(COALESCE(address,'')) LIKE @pattern ESCAPE '\\'
    ORDER BY lower(COALESCE(name,'')) ASC, id ASC
    LIMIT 25
  `).all<Record<string, unknown>>({ search, pattern })
  return c.json({ items: rows })
})

// ---------------------------------------------------------------------------
app.get('/:id/amendments', async (c) => {
  if (!canReadSales(c.get('user'))) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const db = getDb(c.env)
  const saleId = Number(c.req.param('id'))
  if (!Number.isFinite(saleId) || saleId <= 0) return c.json({ error: 'Sale not found' }, 404)

  // Oldest first -- the detail view reads top-to-bottom as a story, and this
  // is the (sale_id, id) index migration 0115 creates.
  const entries = await db.prepare(`
    SELECT id, kind, group_id, sale_item_id, product_id, product_name,
      quantity_before, quantity_after, quantity_delta,
      amount_before_usd, amount_after_usd, amount_delta_usd,
      total_before_usd, total_after_usd,
      units_moved, stock_skipped, via, reverses_amendment_id, undo_action_id,
      note, before_json, after_json, user_id, user_name, created_at
    FROM sale_amendments WHERE sale_id = ? ORDER BY id ASC
  `).all<LedgerRow>([saleId])

  const visible = redactAmendmentEntries(entries, c.get('user'))
  return c.json({ saleId, entries: visible, summary: summarizeAmendments(visible) })
})

// ---------------------------------------------------------------------------
// GET /api/sales/:id/records -- every change anybody ever made to this sale, as
// ONE list (N41).
//
// The owner, Sep 6 2026: "one line called Records with total records when press
// it pops up a float with who made changes in this sales record".
//
// This is NOT GET /:id/amendments with a different name. That endpoint reads
// one table and answers "how was this sale corrected". A sale is changed by
// five writers that each record themselves somewhere else -- the amendment
// ledger, audit_logs, the bulk-operation receipt, the returns that rewrite
// sales.sale_status, and the act of ringing the sale up at all -- and a reader
// who only sees the ledger is told nothing about the sale that was cancelled in
// a bulk action or refunded this morning, which is precisely the change they
// came to ask about. lib/saleRecords.ts holds the meaning and every
// classification rule; this route holds only the five reads.
//
// Read-gated exactly like /:id/amendments: whoever may view the sale may see
// how it got that way. Hiding the trail from the people who reconcile the books
// would defeat the feature.
// ---------------------------------------------------------------------------
app.get('/:id/records', async (c) => {
  if (!canReadSales(c.get('user'))) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const db = getDb(c.env)
  const saleId = Number(c.req.param('id'))
  if (!Number.isFinite(saleId) || saleId <= 0) return c.json({ error: 'Sale not found' }, 404)

  // status_before_return is what the sale was BEFORE a return moved it, and it
  // is the only "before" the returns source can honestly report.
  const sale = await db.prepare(`
    SELECT id, receipt_number, sale_status, status_before_return, status_before_cancel,
      cashier_name, total_usd,
      payment_method, payment_details, amount_paid_usd, amount_paid_khr,
      change_usd, change_khr, creation_snapshot_json, created_at, updated_at
    FROM sales WHERE id = ?
  `).get<SaleRecordSaleRow>([saleId])
  if (!sale) return c.json({ error: 'Sale not found' }, 404)

  const eventRows = await db.prepare(`
    SELECT id,sale_id,source_kind,source_id,generation,kind,via,subject,
      actor_username,occurred_at,changes_json
    FROM sale_record_events
    WHERE sale_id = ?
    ORDER BY occurred_at ASC,id ASC
  `).all<SaleRecordEventRow>([saleId])

  const ledger = await db.prepare(`
    SELECT id, kind, group_id, product_name,
      quantity_before, quantity_after, amount_before_usd, amount_after_usd,
      total_before_usd, total_after_usd, units_moved, stock_skipped, via,
      note, before_json, after_json, user_name, created_at
    FROM sale_amendments WHERE sale_id = ? ORDER BY id ASC
  `).all<SaleRecordLedgerRow>([saleId])

  // entity_id is a TEXT column; binding the integer id matches nothing. Same
  // trap the count query documents, and the reason both sides go through
  // saleRecordsCountBinds / this explicit String().
  const auditRows = await db.prepare(`
    SELECT id, action, details, old_value, new_value, user_name, created_at
    FROM audit_logs WHERE entity = 'sale' AND entity_id = ? ORDER BY id ASC
  `).all<SaleRecordAuditRow>([String(saleId)])

  // The bulk gap: a bulk status change or field update writes ONE audit row
  // keyed by the OPERATION id, so the query above cannot see it. Membership in
  // sale_bulk_members is what says this sale actually moved (both bulk writers
  // insert a member only when `changed`), and the operation's action_history
  // row is the only place its timestamp and actor live -- sale_bulk_members has
  // neither column.
  const bulk = await db.prepare(`
    SELECT o.id AS operation_id, o.request_json, o.receipt_json, o.history_id, o.generation,
      h.created_at AS created_at, h.created_by_name AS created_by_name, h.label AS label
    FROM sale_bulk_members m
    JOIN sale_bulk_operations o ON o.id = m.operation_id
    LEFT JOIN action_history h ON h.id = o.history_id
    WHERE m.sale_id = ?
  `).all<SaleRecordBulkRow>([saleId])

  const bulkReplays = await db.prepare(`
    SELECT o.id AS operation_id, a.id AS audit_id, a.action, a.user_name, a.created_at
    FROM sale_bulk_members m
    JOIN sale_bulk_operations o ON o.id=m.operation_id
    JOIN audit_logs a ON a.entity='sale' AND a.entity_id=o.id
      AND a.action IN ('action_undo','action_redo')
    WHERE m.sale_id=?
    ORDER BY a.created_at ASC, a.id ASC
  `).all<SaleRecordBulkReplayRow>([saleId])

  // Monetary mutation receipts are permanent and carry the exact pre-write
  // snapshot. Audit retention must not make a settled sale's current tender
  // masquerade as its creation tender.
  const mutations = await db.prepare(`
    SELECT r.id, r.mutation_kind, r.request_json, r.before_json, r.after_json,
      r.generation, r.created_at, h.created_at AS history_created_at,
      h.created_by_name AS history_created_by_name
    FROM sale_mutation_receipts r
    LEFT JOIN action_history h ON h.id = r.history_id
    WHERE r.sale_id = ?
    ORDER BY r.created_at ASC, r.id ASC
  `).all<SaleRecordMutationRow>([saleId])

  const mutationReplays = await db.prepare(`
    SELECT r.id AS operation_id, a.id AS audit_id, a.action, a.user_name, a.created_at
    FROM sale_mutation_receipts r
    JOIN audit_logs a ON a.entity='sale' AND a.entity_id=r.id
      AND a.action IN ('action_undo','action_redo')
    WHERE r.sale_id = ?
    ORDER BY a.created_at ASC, a.id ASC
  `).all<SaleRecordMutationReplayRow>([saleId])

  // The return row supplies immutable creation fallback data when its older
  // audit event has aged out. Current mutable status/refund values are never
  // presented as that original event's before/after snapshot.
  const returnRows = await db.prepare(`
    SELECT r.id, r.return_number, r.return_scope, r.cashier_name, r.created_at
    FROM returns r
    WHERE r.sale_id = ? AND COALESCE(r.return_scope,'customer') = 'customer'
    ORDER BY r.id ASC
  `).all<SaleRecordReturnRow>([saleId])

  // Individual return writes preserve the acting account and event time in
  // audit_logs. The returns row itself carries only the creator, so using it
  // for a later edit would attribute that edit to the wrong person.
  const returnAuditRows = await db.prepare(`
    SELECT a.id AS audit_id, r.id AS return_id, a.action, a.details,
      a.user_name, a.created_at, r.return_number
    FROM audit_logs a
    JOIN returns r ON a.entity = 'return' AND a.entity_id = CAST(r.id AS TEXT)
    WHERE r.sale_id = ?
      AND COALESCE(r.return_scope,'customer') = 'customer'
      AND a.action IN ('create','update')
    ORDER BY a.id ASC
  `).all<SaleRecordReturnAuditRow>([saleId])

  // Grouped cancel/restore and its undo/redo keep one immutable receipt plus
  // one audit row per act. Joining both is what gives this sale's return the
  // exact before/after pair and the actor of this particular replay.
  const returnBulkRows = await db.prepare(`
    SELECT * FROM (
      SELECT 'history:' || h.id AS audit_id, o.id AS operation_id, m.return_id,
        'return_fields_bulk' AS action, o.request_json, o.receipt_json, NULL AS details,
        h.created_by_name AS user_name, h.created_at, r.return_number, o.generation
      FROM return_bulk_members m
      JOIN return_bulk_operations o ON o.id = m.operation_id
      JOIN returns r ON r.id = m.return_id
      JOIN action_history h ON h.id = o.history_id
      WHERE m.sale_id = ?
        AND COALESCE(r.return_scope,'customer') = 'customer'
      UNION ALL
      SELECT 'audit:' || a.id AS audit_id, o.id AS operation_id, m.return_id,
        a.action, o.request_json, o.receipt_json, a.details, a.user_name, a.created_at,
        r.return_number, o.generation
      FROM return_bulk_members m
      JOIN return_bulk_operations o ON o.id = m.operation_id
      JOIN returns r ON r.id = m.return_id
      JOIN audit_logs a ON a.entity = 'return' AND a.entity_id = o.id
      WHERE m.sale_id = ?
        AND COALESCE(r.return_scope,'customer') = 'customer'
        AND a.action IN ('action_undo','action_redo')
        AND json_valid(a.details)
        AND json_extract(a.details, '$.kind') = 'return.fields.bulk'
    ) ordered_return_bulk
    ORDER BY created_at ASC, audit_id ASC
  `).all<SaleRecordReturnBulkEventRow>([saleId, saleId])

  const records = buildSaleRecords({
    sale,
    events: eventRows,
    ledger,
    audit: auditRows,
    bulk,
    bulkReplays,
    returns: returnRows,
    returnAudit: returnAuditRows,
    returnBulk: returnBulkRows,
    mutations,
    mutationReplays,
  })
  return c.json({ saleId, records: redactSaleRecords(records, c.get('user')), count: records.length })
})

// ---------------------------------------------------------------------------
// POST /api/sales/:id/amendments -- change a recorded sale (S4-30).
//
// The shop owner's ask: "sometimes we input wrong delivery cost, or customers
// change their mind and want to add or replace products... we do an add on
// top, so we know we added."
//
// Kinds handled here: increase a line, decrease a line, remove a line, replace
// one product with another, and correct the delivery fee. ADDING a brand-new
// line is POST /:id/items above -- that endpoint already exists, already has
// its own tested stock kernel and its own undo applier, and it now writes a
// `line_added` entry into this same ledger. Reimplementing it here would be
// the second path this feature must not have.
//
// PERMISSION: the granular `sales -> amend` action at FULL tier. Amending a
// recorded sale moves stock and changes what the customer owes, so it is not
// covered by the coarse 'sales' grant, and it is a different act from adding
// goods (`add_items`) or changing a status (`status`) -- a shop may well want
// a senior cashier who can add a forgotten item but cannot take one off.
//
// Manual and membership discounts, tax, and the tender remain separate
// concerns. A line's final selling price and quantity are corrected together
// through `line_updated`, so the resulting sale total is recomputed once.
// ---------------------------------------------------------------------------
const AMENDMENT_REQUEST_KINDS = new Set(['line_quantity_increased', 'line_quantity_decreased', 'line_removed', 'line_updated', 'line_replaced', 'delivery_fee_changed', 'delivery_actual_cost_changed', 'delivery_added'])

app.post('/:id/amendments', async (c) => {
  const db = getDb(c.env)
  const user = c.get('user')
  if (getActionTier(user, 'sales', 'amend') !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }

  const body = await c.req.json<{
    kind?: string
    sale_item_id?: number
    quantity?: number
    applied_price_usd?: number | string
    base_price_usd?: number | string
    manual_discount_type?: string | null
    manual_discount_value?: number | string
    manual_discount_usd?: number | string
    delivery_fee_usd?: number
    delivery_actual_cost_usd?: number | string | null
    delivery_contact_id?: number
    replacement?: SaleItemInput
    notes?: string
    client_request_id?: string
    expected_exchange_rate?: number | string
    [key: string]: unknown
  }>().catch(() => ({} as Record<string, unknown>))

  try {
  const kind = String(body.kind || '')
  if (!AMENDMENT_REQUEST_KINDS.has(kind)) {
    return c.json({ error: `Unknown amendment "${kind}".` }, 400)
  }
  if (kind === 'delivery_added') {
    const allowed = new Set([
      'kind', 'delivery_contact_id', 'delivery_fee_usd', 'delivery_actual_cost_usd',
      'notes', 'client_request_id', 'expected_exchange_rate', 'expected_updated_at', 'expectedUpdatedAt',
      'clientTime', 'deviceTz', 'deviceName',
      'money_precision_version', 'expected_header_quote',
    ])
    const unexpected = Object.keys(body).filter((key) => !allowed.has(key))
    if (unexpected.length) {
      return c.json({ error: `Unexpected delivery amendment field: ${unexpected[0]}.` }, 400)
    }
  }

  // Setting or clearing what the shop paid the driver after the sale needs the courier cost permission (owner, 16 Nov 2026: an administrator, or a
  // role holding sales:view_courier_cost, which the Manager and Employee defaults do). Whoever may not read the cost may not change it blind. The
  // refusal comes before anything is read or written and is the same body whatever the stored value is, so it can never confirm a guess. Adding a
  // delivery with its cost (delivery_added) and the checkout box are the entry paths and are not part of this rule.
  if (kind === 'delivery_actual_cost_changed' && !canViewCourierCost(user)) {
    return c.json({ error: 'You need the courier cost permission to change the actual delivery cost of a sale.', code: 'courier_cost_permission_required' }, 403)
  }

  const amendmentRequestId = normalizeClientRequestId(body.client_request_id)
  if (!amendmentRequestId) return c.json({ error: 'client_request_id is required for a sale amendment.', code: 'client_request_id_required' }, 400)
  const amendmentCanonical = JSON.stringify(saleLineReceiptCanonical(Number(c.req.param('id')), 'amendment', body))
  const amendmentDigest = await saleMutationDigest(JSON.parse(amendmentCanonical))
  const priorAmendment = await db.prepare(`
    SELECT request_digest,response_json FROM sale_mutation_receipts
    WHERE actor_id=@actor AND mutation_kind='amendment' AND request_id=@request
  `).get<{ request_digest: string; response_json: string }>({ actor: user.id, request: amendmentRequestId })
  if (priorAmendment) {
    if (priorAmendment.request_digest !== amendmentDigest) return c.json({ error: 'client_request_id was already used with different amendment data.', code: 'idempotency_conflict' }, 409)
    return c.json(storedMutationResponse(priorAmendment.response_json))
  }
  if (body.money_precision_version !== 1) return c.json({ error: 'Preserve the pending request and review this amendment with the current app.', code: 'money_precision_review_needed' },409)
  if (!await saleMoneySchemaReady(db)) return c.json({ error: 'Sale precision schema is not ready.', code: 'money_precision_schema_not_ready' },503)

  const sale = await db.prepare('SELECT s.*,COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=s.id),0) AS write_revision FROM sales s WHERE s.id = ?').get<AmendableSaleRow & {
    id: number
    sale_status: string | null
    updated_at: string | null
    branch_id: number | null
    receipt_number: string | null
    created_at: string | null
    total_usd: number | null
    amount_paid_usd: number | null
    amount_paid_khr: number | null
    write_revision: number
  }>([c.req.param('id')])
  if (!sale) return c.json({ error: 'Sale not found' }, 404)

  const saleHeaderBranchId = Number(sale.branch_id)
  if (!Number.isSafeInteger(saleHeaderBranchId) || saleHeaderBranchId <= 0) {
    return c.json(NOT_SELLING_BRANCH_BODY, 400)
  }
  // A sale made at a branch that has since been retired (Old Shop -> LC Store) can still be corrected. Its money
  // amendments (delivery) move no stock and are unchanged; a line change moves its units at the ACTIVE selling
  // branch the operator confirmed (X-Branch-Redirect), resolved where the line is read below. A branch that is
  // active behaves exactly as before.
  const branchResolver = new BranchEffectResolver(await readBranchDirectory(db), branchRedirectTarget(c))
  const amendmentBranch = branchResolver.directory.find((row) => Number(row.id) === saleHeaderBranchId)
  if (!amendmentBranch || firstUnsellableBranch([amendmentBranch])) {
    return c.json(NOT_SELLING_BRANCH_BODY, 400)
  }
  const headerRetired = Number(amendmentBranch.is_active ?? 1) !== 1
  // The header's in-batch guard: the selling branch is still active, or the retired one is still retired (a line
  // change that was redirected adds the redirect's own guard to its batch).
  const headerBranchGuard = headerRetired
    ? { sql: 'INSERT INTO sale_bulk_guards(guard_value) SELECT CASE WHEN EXISTS(SELECT 1 FROM branches WHERE id=@retiredSaleBranchId AND is_active=0) THEN 1 ELSE 0 END', params: { retiredSaleBranchId: saleHeaderBranchId } }
    : sellingBranchGuardStatement(saleHeaderBranchId)

  try {
    assertUpdatedAtMatch('sale', sale, getExpectedUpdatedAt(body))
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof WriteConflictError) {
      const { body: conflictBody, status } = writeConflictResponse(error)
      return c.json(conflictBody, status)
    }
    throw error
  }

  const saleId = Number(sale.id)
  const saleStatus = String(sale.sale_status || 'completed')
  const moneySettings = await readAmendmentMoneySettings(db)
  const exchangeRate = Number(sale.exchange_rate)
  if (!Number.isFinite(exchangeRate) || exchangeRate <= 0) throw new SaleMoneyContractError('money_precision_invalid_rate')
  const reviewedRate = Number(body.expected_exchange_rate)
  if (!Number.isFinite(reviewedRate) || reviewedRate <= 0) {
    return c.json({ error: 'expected_exchange_rate is required to confirm the reviewed amendment.', code: 'expected_exchange_rate_required', current: { exchange_rate: exchangeRate } }, 400)
  }
  if (reviewedRate !== exchangeRate) {
    return c.json({ error: 'The exchange rate changed. Review the amendment again.', code: 'exchange_rate_changed', current_exchange_rate: exchangeRate, current: { exchange_rate: exchangeRate } }, 409)
  }

  // A sale can carry real return records while its status row says something
  // else (imported/legacy rows), so the guard is given the EVIDENCE, not the
  // label -- the identical read S4-24b's addition guard uses, applied to every
  // amendment kind rather than only to additions.
  const returnedRow = await db.prepare(SALE_RETURN_EVIDENCE_SQL).get<{ found: number }>({ saleId })

  const windowRow = await db.prepare('SELECT value FROM settings WHERE key = ?').get<{ value: string }>([AMENDMENT_WINDOW_SETTING_KEY])
  const guard = guardSaleAmendment({
    saleStatus,
    hasRecordedReturns: !!returnedRow,
    saleCreatedAt: sale.created_at,
    windowMinutes: resolveAmendmentWindowMinutes(windowRow?.value),
    isAdmin: isAdminControlUser(user),
  })
  if (!guard.ok) return c.json({ error: guard.error, code: guard.code }, 400)

  const movesStock = saleAmendmentMovesStock(sale)
  let precisionBasket:Awaited<ReturnType<typeof capturePrecisionBasket>>|null=null
  if(kind==='delivery_actual_cost_changed'){
    try{precisionBasket=await capturePrecisionBasket(db,sale as Record<string,unknown>)}
    catch(error){if(!(error instanceof SaleMoneyContractError||error instanceof SaleItemPricingError||error instanceof ProductMergeLineageError||error instanceof MoneyPrecisionError))throw error}
  }else precisionBasket=await capturePrecisionBasket(db,sale as Record<string,unknown>)
  const stockSkipped = saleSkipsStock(sale)
  const note = String(body.notes || '').trim().slice(0, 500) || null
  const subtotalBeforeUsd = Number((sale as Record<string,unknown>).money_precision_version)===0?Number((sale as Record<string,unknown>).subtotal_usd):precisionBasket ? sumMoney4(precisionBasket.lines.map(line => Number(line.total_usd))) : Number((sale as unknown as Record<string, unknown>).subtotal_usd)
  const totalBeforeUsd = Number(sale.total_usd) || 0
  const lineMoneyRowsBefore = await db.prepare(`
    SELECT id,applied_price_usd,applied_price_khr,total_usd,total_khr,
           product_discount_usd,product_discount_khr,base_price_usd,base_price_khr,
           manual_discount_usd,manual_discount_khr,pricing_snapshot_json
    FROM sale_items WHERE sale_id=? ORDER BY id
  `).all<Record<string, unknown>>([saleId])
  const lineMoneyBefore = captureSaleLineKhrSnapshot(lineMoneyRowsBefore)
  let lineMoneyAfterAtLatestRate = captureSaleLineKhrSnapshot(lineMoneyRowsBefore)
  const mutationStamp = new Date().toISOString()
  const mutationOperationId = crypto.randomUUID()
  const moneyBeforeSnapshot = amendmentMoneyBefore(sale)

  // ---- Add delivery to a sale that was recorded as a counter sale. Driver,
  // customer fee and optional courier cost are one reviewed act and therefore
  // one atomic write, one immutable ledger row and one idempotency receipt.
  if (kind === 'delivery_added') {
    const deliveryGuard = guardDeliveryAddition(sale)
    if (!deliveryGuard.ok) return c.json({ error: deliveryGuard.error }, 400)
    const contactId = body.delivery_contact_id
    if (typeof contactId !== 'number' || !Number.isSafeInteger(contactId) || contactId <= 0) {
      return c.json({ error: 'Choose a delivery driver for this sale.', code: 'delivery_driver_required' }, 400)
    }
    const contactRow = await db.prepare(`
      SELECT id,name,phone,address,area,COALESCE(NULLIF(TRIM(address),''),area) AS delivery_address
      FROM delivery_contacts WHERE id=?
    `).get<{ id: number; name: string | null; phone: string | null; address: string | null; area: string | null; delivery_address: string | null }>([contactId])
    if (!contactRow) return c.json({ error: 'That delivery driver no longer exists. Choose another driver.', code: DELIVERY_CONTACT_MISSING_CODE }, 409)
    const snapshotAddress = deliveryDisplayAddress(contactRow.address) || deliveryDisplayAddress(contactRow.area) || null

    const feeRaw = body.delivery_fee_usd
    if (typeof feeRaw !== 'number' && typeof feeRaw !== 'string') {
      return c.json({ error: 'Delivery amount must be a number.', code: 'delivery_amount_invalid' }, 400)
    }
    const costRaw = body.delivery_actual_cost_usd
    if (costRaw !== null && costRaw !== undefined && typeof costRaw !== 'number' && typeof costRaw !== 'string') {
      return c.json({ error: 'Delivery amount must be a number.', code: 'delivery_amount_invalid' }, 400)
    }
    const feeParsed = parseDeliveryAmountUsd(feeRaw,1)
    if (!feeParsed.ok) return c.json({ error: DELIVERY_AMOUNT_ERROR_MESSAGES[feeParsed.code] }, 400)
    const costParsed = parseDeliveryAmountUsd(costRaw,1)
    if (!costParsed.ok && costParsed.code !== 'blank') {
      return c.json({ error: DELIVERY_AMOUNT_ERROR_MESSAGES[costParsed.code] }, 400)
    }
    const actualCostUsd = costParsed.ok ? costParsed.usd : null
    const deliveryPlan = planDeliveryAddition({
      moneyPrecisionVersion: 1,
      saleId,
      sale,
      contact: {
        id: Number(contactRow.id),
        name: contactRow.name ?? null,
        phone: contactRow.phone ?? null,
        address: snapshotAddress,
      },
      feeUsd: feeParsed.usd,
      actualCostUsd,
      exchangeRate,
      stamp: mutationStamp,
    })
    const taxPlan = planAmendedTax({
      saleId, sale, settings: moneySettings.tax,
      subtotalBeforeUsd, subtotalAfterUsd: subtotalBeforeUsd, exchangeRate,
    })
    const money = recomputeSaleMoneyAfterAmendment({
      moneyPrecisionVersion: 1,
      sale,
      subtotalUsd: subtotalBeforeUsd,
      deliveryFeeUsdOverride: feeParsed.usd,
      isDeliveryOverride: true,
      deliveryFeePaidByOverride: 'customer',
      taxUsdOverride: taxPlan.taxUsdOverride,
      changeExchangeRate: moneySettings.changeExchangeRate,
      exchangeRateOverride: exchangeRate,
    })
    const moneyAfterSnapshot = amendmentMoneyAfter(
      sale, money, exchangeRate, mutationStamp, taxPlan.outcome.taxUsd, feeParsed.usd,
    )
    const statusAfter = moveStatusWithTotal(sale, moneyBeforeSnapshot, moneyAfterSnapshot)
    const headerConflict=reviewSaleHeaderQuote(body,sale,moneyAfterSnapshot,moneySettings,taxPlan.outcome.taxUsd,{is_delivery:true,delivery_fee_usd:feeParsed.usd,delivery_fee_paid_by:'customer'})
    if(headerConflict)return c.json(headerConflict,409)
    const recordBefore = {
      ...deliveryPlan.before,
      total_usd: totalBeforeUsd,
      total_khr: nullableNumber(sale.total_khr),
    }
    const recordAfter = {
      ...deliveryPlan.after,
      total_usd: money.totalUsd,
      total_khr: money.totalKhr,
    }
    const response = {
      ...buildAmendmentResponsePayload({
        saleId, sale, money, exchangeRate, stockMoved: false, unitsMoved: 0,
        stockSkipped, tax: taxPlan.outcome, statusAfter,
      }, mutationStamp),
      isDelivery: 1,
      deliveryContactId: contactRow.id,
      deliveryContactName: contactRow.name ?? null,
      deliveryContactPhone: contactRow.phone ?? null,
      deliveryContactAddress: snapshotAddress,
      deliveryFeeUsd: feeParsed.usd,
      deliveryFeeKhr: receiptKhrFromUsd(feeParsed.usd, exchangeRate),
      deliveryFeePaidBy: 'customer',
      deliveryActualCostUsd: actualCostUsd,
      deliveryActualCostKhr: actualCostUsd === null ? null : receiptKhrFromUsd(actualCostUsd, exchangeRate),
    }
    const contactReferenceGuard = bulkAssertion(`EXISTS(
      SELECT 1 FROM delivery_contacts
      WHERE id=@id
        AND COALESCE(name,'')=COALESCE(@name,'')
        AND COALESCE(phone,'')=COALESCE(@phone,'')
        AND COALESCE(NULLIF(TRIM(address),''),area,'')=COALESCE(@address,'')
    )`, {
      id: contactRow.id,
      name: contactRow.name,
      phone: contactRow.phone,
      address: contactRow.delivery_address,
    })
    try {
      await db.batch([
        { sql: 'DELETE FROM sale_mutation_guards', params: {} },
        { sql: 'DELETE FROM sale_bulk_guards', params: {} },
        headerBranchGuard,
        amendmentSettingsGuard(moneySettings),
        contactReferenceGuard,
        saleRevisionGuard(saleId, Number(sale.write_revision)),
        ...precisionBasket!.guards,
        ...deliveryPlan.statements,
        ...taxPlan.statements,
        canonicalSaleChildrenGuard(saleId,Number((sale as Record<string,unknown>).money_precision_version)),
        saleMoneyUpdateStatement(saleId, moneyAfterSnapshot),
        amendmentEntryStatement({
          moneyPrecisionVersion: 1,
          saleId,
          kind: 'delivery_added',
          totalBeforeUsd,
          totalAfterUsd: money.totalUsd,
          stockSkipped,
          note,
          before: {...recordBefore,...precisionRecordMoney(moneyBeforeSnapshot)},
          after: {...recordAfter,...precisionRecordMoney(moneyAfterSnapshot)},
          userId: user?.id ?? null,
          userName: actorSnapshot(user),
        }),
        saleMutationReceiptStatement({
          operationId: mutationOperationId,
          actorId: Number(user.id),
          saleId,
          kind: 'amendment',
          requestId: amendmentRequestId,
          requestDigest: amendmentDigest,
          requestJson: amendmentCanonical,
          before: { money: moneyBeforeSnapshot, lines: lineMoneyBefore, delivery: recordBefore },
          after: { money: moneyAfterSnapshot, lines: lineMoneyAfterAtLatestRate, delivery: recordAfter },
          identityBindings:precisionBasket!.identityBindings,
          response,
          stamp: mutationStamp,
        }),
        { sql: 'DELETE FROM sale_mutation_guards', params: {} },
        { sql: 'DELETE FROM sale_bulk_guards', params: {} },
        ordinaryBusinessMaintenanceGuard,
      ])
    } catch (error) {
      const retry = await db.prepare(`SELECT request_digest,response_json FROM sale_mutation_receipts
        WHERE actor_id=@actor AND mutation_kind='amendment' AND request_id=@request`)
        .get<{ request_digest: string; response_json: string }>({ actor: user.id, request: amendmentRequestId })
      if (retry?.request_digest === amendmentDigest) return c.json(storedMutationResponse(retry.response_json))
      if (retry) return c.json({ error: 'client_request_id was already used with different amendment data.', code: 'idempotency_conflict' }, 409)
      const stockGuard = productStockGuardError(error)
      if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
      if (/constraint/i.test(String(error))) {
        return c.json({ error: 'The sale, driver, or monetary settings changed. Refresh and review this amendment again.', code: 'write_conflict' }, 409)
      }
      return c.json(unexpectedFailureBody('sales', error, 'Failed to add delivery.', 'sale_delivery_failed'), 500)
    }
    await auditAmendment(c, user, saleId, sale, {
      kind,
      before: recordBefore,
      after: recordAfter,
      outside_window: guard.outsideWindow,
      notes: note,
    })
    return c.json(await committedMutationResponse(db,mutationOperationId))
  }

  // ---- The actual courier cost: a reporting-only amendment. It deliberately
  // does NOT recompute the sale total: this is what the shop paid the driver,
  // not what the customer was charged. The same immutable ledger records the
  // before/after amount so reports and staff can explain a corrected margin.
  if (kind === 'delivery_actual_cost_changed') {
    const costGuard = guardDeliveryActualCostAmendment(sale)
    if (!costGuard.ok) return c.json({ error: costGuard.error }, 400)
    // One rule, one implementation: lib/deliveryAmounts.ts is the acceptance
    // test for BOTH delivery money fields and is mirrored in the browser
    // (utils/deliveryAmounts.ts, pinned by tests/deliveryAmountParity.test.ts),
    // so a form that accepts a number this route refuses cannot exist. Blank
    // is the one refusal this field forgives: clearing the box is how a cost
    // recorded by mistake goes back to "not recorded", which is a different
    // fact from "the courier was free".
    const costParsed = parseDeliveryAmountUsd(body.delivery_actual_cost_usd,1)
    if (!costParsed.ok && costParsed.code !== 'blank') {
      return c.json({ error: DELIVERY_AMOUNT_ERROR_MESSAGES[costParsed.code] }, 400)
    }
    const costUsd = costParsed.ok ? costParsed.usd : null
    const costPlan = planDeliveryActualCostChange({
      moneyPrecisionVersion: 1,
      saleId,
      sale,
      newCostUsd: costUsd,
      exchangeRate,
      stamp: mutationStamp,
    })
    if (!deliveryAmountChanged(costPlan.costBeforeUsd, costPlan.costAfterUsd,1)) {
      return c.json({ error: 'That is already the actual delivery cost.', code: 'delivery_cost_unchanged' }, 400)
    }
    const money = {
      subtotalUsd: moneyBeforeSnapshot.subtotal_usd,
      totalUsd: moneyBeforeSnapshot.total_usd,
      totalKhr: moneyBeforeSnapshot.total_khr || 0,
      subtotalKhr: moneyBeforeSnapshot.subtotal_khr || 0,
    }
    const response = {
      ...buildAmendmentResponsePayload({
        saleId, sale, money, exchangeRate, stockMoved: false, unitsMoved: 0,
        stockSkipped, tax: { taxUsd: Number(sale.tax_usd) || 0, recomputed: false, reason: 'not_applicable' },
      }, mutationStamp),
      deliveryActualCostUsd: costPlan.costAfterUsd,
      deliveryActualCostKhr: costPlan.costAfterUsd === null ? null : receiptKhrFromUsd(costPlan.costAfterUsd, exchangeRate),
    }
    const moneyBeforeWithCost = { ...moneyBeforeSnapshot, delivery_actual_cost_usd: costPlan.costBeforeUsd, delivery_actual_cost_khr: sale.delivery_actual_cost_khr ?? null }
    const moneyAfterWithCost = { ...moneyBeforeWithCost, delivery_actual_cost_usd: costPlan.costAfterUsd, delivery_actual_cost_khr: response.deliveryActualCostKhr, updated_at: mutationStamp }
    try {
      await db.batch([
        { sql: 'DELETE FROM sale_mutation_guards', params: {} },
        { sql: 'DELETE FROM sale_bulk_guards', params: {} },
        headerBranchGuard,
        amendmentSettingsGuard(moneySettings),
        saleRevisionGuard(saleId, Number(sale.write_revision)),
        ...(precisionBasket?precisionBasket.guards:[]),
        ...costPlan.statements,
        amendmentEntryStatement({
          moneyPrecisionVersion: 1,
          saleId,
          kind: 'delivery_actual_cost_changed',
          amountBeforeUsd: costPlan.costBeforeUsd,
          amountAfterUsd: costPlan.costAfterUsd,
          totalBeforeUsd,
          totalAfterUsd: totalBeforeUsd,
          note,
          userId: user?.id ?? null,
          userName: actorSnapshot(user),
        }),
        saleMutationReceiptStatement({
          operationId: mutationOperationId,
          actorId: Number(user.id),
          saleId,
          kind: 'amendment',
          requestId: amendmentRequestId,
          requestDigest: amendmentDigest,
          requestJson: amendmentCanonical,
          before: { money: moneyBeforeWithCost, lines: lineMoneyBefore },
          after: { money: moneyAfterWithCost, lines: lineMoneyAfterAtLatestRate },
          response,
          stamp: mutationStamp,
          identityBindings:precisionBasket?.identityBindings??[],
          canonicalAvailable:precisionBasket!==null,
        }),
        { sql: 'DELETE FROM sale_mutation_guards', params: {} },
        { sql: 'DELETE FROM sale_bulk_guards', params: {} },
        ordinaryBusinessMaintenanceGuard,
      ])
    } catch (error) {
      const retry = await db.prepare(`SELECT request_digest,response_json FROM sale_mutation_receipts
        WHERE actor_id=@actor AND mutation_kind='amendment' AND request_id=@request`)
        .get<{ request_digest: string; response_json: string }>({ actor: user.id, request: amendmentRequestId })
      if (retry?.request_digest === amendmentDigest) return c.json(storedMutationResponse(retry.response_json))
      if (retry) return c.json({ error: 'client_request_id was already used with different amendment data.', code: 'idempotency_conflict' }, 409)
      const stockGuard = productStockGuardError(error)
      if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
      if (/constraint/i.test(String(error))) return c.json({ error: 'The sale or monetary settings changed. Refresh and review this amendment again.', code: 'write_conflict' }, 409)
      return c.json(unexpectedFailureBody('sales', error, 'Failed to amend the actual delivery cost.', 'sale_delivery_cost_failed'), 500)
    }
    await auditAmendment(c, user, saleId, sale, {
      kind, actual_cost_before: costPlan.costBeforeUsd, actual_cost_after: costPlan.costAfterUsd,
      total_before: totalBeforeUsd, total_after: totalBeforeUsd,
      exchange_rate_before: sale.exchange_rate ?? null, exchange_rate_after: exchangeRate,
      outside_window: guard.outsideWindow, notes: note,
    })
    return c.json(await committedMutationResponse(db,mutationOperationId))
  }

  // ---- The delivery fee: its own short path, because it touches no line and
  // moves no stock. "$1.50, then we add another $0.50" -> the sale row holds
  // $2.00 (what the receipt prints) and the ledger holds both. ----
  if (kind === 'delivery_fee_changed') {
    const feeGuard = guardDeliveryFeeAmendment(sale)
    if (!feeGuard.ok) return c.json({ error: feeGuard.error }, 400)
    // Same one rule as the courier cost above -- lib/deliveryAmounts.ts -- but
    // blank is NOT forgiven here: the fee is part of what the customer owes,
    // so "no value" would have to mean zero, and silently charging zero
    // because a box was empty is not a decision this route may make for
    // somebody.
    const feeParsed = parseDeliveryAmountUsd(body.delivery_fee_usd,1)
    if (!feeParsed.ok) {
      return c.json({ error: DELIVERY_AMOUNT_ERROR_MESSAGES[feeParsed.code] }, 400)
    }
    // P10-23: who pays is part of the same fee terms, so it is corrected
    // here rather than through a second amendment kind. Absent means "leave
    // it as recorded"; anything other than the two real values is a typo in
    // a caller, not a third policy to invent.
    const payerRaw = body.delivery_fee_paid_by
    let newPaidBy: 'customer' | 'store' | null = null
    if (payerRaw !== null && payerRaw !== undefined) {
      const payer = String(payerRaw).trim().toLowerCase()
      if (payer !== 'customer' && payer !== 'store') {
        return c.json({ error: DELIVERY_FEE_PAYER_ERROR }, 400)
      }
      newPaidBy = payer
    }
    const feePlan = planDeliveryFeeChange({ moneyPrecisionVersion:1, saleId, sale, newFeeUsd: feeParsed.usd, exchangeRate, newPaidBy })
    if (feePlan.feeDeltaUsd === 0 && !feePlan.payerChanged) {
      return c.json({ error: 'That is already the delivery fee.', code: 'delivery_fee_unchanged' }, 400)
    }
    // A fee correction changes no line, so the taxable base is unchanged and
    // planAmendedTax emits no write -- but it is still asked, so the response
    // can say whether tax followed or was kept, in the same words every other
    // amendment kind uses.
    const feeTaxPlan = planAmendedTax({
      saleId, sale, settings: moneySettings.tax,
      subtotalBeforeUsd, subtotalAfterUsd: subtotalBeforeUsd, exchangeRate,
    })
    const money = recomputeSaleMoneyAfterAmendment({
      moneyPrecisionVersion: 1,
      sale,
      subtotalUsd: subtotalBeforeUsd,
      deliveryFeeUsdOverride: feePlan.feeAfterUsd,
      deliveryFeePaidByOverride: feePlan.payerAfter,
      taxUsdOverride: feeTaxPlan.taxUsdOverride,
      changeExchangeRate: moneySettings.changeExchangeRate,
      exchangeRateOverride: exchangeRate,
    })
    const moneyAfterSnapshot = amendmentMoneyAfter(
      sale,
      money,
      exchangeRate,
      mutationStamp,
      feeTaxPlan.outcome.taxUsd,
      feePlan.feeAfterUsd,
    )
    const statusAfter = moveStatusWithTotal(sale, moneyBeforeSnapshot, moneyAfterSnapshot)
    const headerConflict=reviewSaleHeaderQuote(body,sale,moneyAfterSnapshot,moneySettings,feeTaxPlan.outcome.taxUsd,{delivery_fee_usd:feePlan.feeAfterUsd,delivery_fee_paid_by:feePlan.payerAfter as 'customer'|'store'})
    if(headerConflict)return c.json(headerConflict,409)
    // The delivery header travels back with the money, exactly as the
    // delivery_added branch already does it. Without this the browser keeps
    // the row's old payer in its local copy, so a delivery just switched to
    // customer-paid would still read as free -- struck-through driver and all
    // -- until something else forced a refetch.
    const response = {
      ...buildAmendmentResponsePayload({
        saleId, sale, money, exchangeRate, stockMoved: false, unitsMoved: 0, stockSkipped, tax: feeTaxPlan.outcome, statusAfter,
      }, mutationStamp),
      deliveryFeeUsd: feePlan.feeAfterUsd,
      deliveryFeeKhr: receiptKhrFromUsd(feePlan.feeAfterUsd, exchangeRate),
      deliveryFeePaidBy: feePlan.payerAfter,
    }
    try {
      await db.batch([
        { sql: 'DELETE FROM sale_mutation_guards', params: {} },
        { sql: 'DELETE FROM sale_bulk_guards', params: {} },
        headerBranchGuard,
        amendmentSettingsGuard(moneySettings),
        saleRevisionGuard(saleId, Number(sale.write_revision)),
        ...precisionBasket!.guards,
        ...feePlan.statements,
        ...feeTaxPlan.statements,
        canonicalSaleChildrenGuard(saleId,Number((sale as Record<string,unknown>).money_precision_version)),
        saleMoneyUpdateStatement(saleId, moneyAfterSnapshot),
        amendmentEntryStatement({
          moneyPrecisionVersion: 1,
          saleId,
          kind: 'delivery_fee_changed',
          before: precisionRecordMoney(moneyBeforeSnapshot),
          after: precisionRecordMoney(moneyAfterSnapshot),
          amountBeforeUsd: feePlan.feeBeforeUsd,
          amountAfterUsd: feePlan.feeAfterUsd,
          totalBeforeUsd,
          totalAfterUsd: money.totalUsd,
          note,
          userId: user?.id ?? null,
          userName: actorSnapshot(user),
        }),
        saleMutationReceiptStatement({
          operationId: mutationOperationId,
          actorId: Number(user.id),
          saleId,
          kind: 'amendment',
          requestId: amendmentRequestId,
          requestDigest: amendmentDigest,
          requestJson: amendmentCanonical,
          before: { money: moneyBeforeSnapshot, lines: lineMoneyBefore },
          after: { money: moneyAfterSnapshot, lines: lineMoneyAfterAtLatestRate },
          identityBindings:precisionBasket!.identityBindings,
          response,
          stamp: mutationStamp,
        }),
        { sql: 'DELETE FROM sale_mutation_guards', params: {} },
        { sql: 'DELETE FROM sale_bulk_guards', params: {} },
        ordinaryBusinessMaintenanceGuard,
      ])
    } catch (error) {
      const retry = await db.prepare(`SELECT request_digest,response_json FROM sale_mutation_receipts
        WHERE actor_id=@actor AND mutation_kind='amendment' AND request_id=@request`)
        .get<{ request_digest: string; response_json: string }>({ actor: user.id, request: amendmentRequestId })
      if (retry?.request_digest === amendmentDigest) return c.json(storedMutationResponse(retry.response_json))
      if (retry) return c.json({ error: 'client_request_id was already used with different amendment data.', code: 'idempotency_conflict' }, 409)
      const stockGuard = productStockGuardError(error)
      if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
      if (/constraint/i.test(String(error))) return c.json({ error: 'The sale or monetary settings changed. Refresh and review this amendment again.', code: 'write_conflict' }, 409)
      return c.json(unexpectedFailureBody('sales', error, 'Failed to amend the delivery fee.', 'sale_delivery_fee_failed'), 500)
    }
    await auditAmendment(c, user, saleId, sale, {
      kind, fee_before: feePlan.feeBeforeUsd, fee_after: feePlan.feeAfterUsd,
      fee_paid_by_before: feePlan.payerBefore, fee_paid_by_after: feePlan.payerAfter,
      total_before: totalBeforeUsd, total_after: money.totalUsd,
      exchange_rate_before: sale.exchange_rate ?? null, exchange_rate_after: exchangeRate,
      outside_window: guard.outsideWindow, notes: note,
    })
    return c.json(await committedMutationResponse(db,mutationOperationId))
  }

  // ---- Every other kind acts on ONE existing line. ----
  const lineId = Number(body.sale_item_id)
  if (!Number.isFinite(lineId) || lineId <= 0) return c.json({ error: 'Choose a line first.', code: 'sale_line_required' }, 400)
  const line = await db.prepare(`
    SELECT id, product_id, product_name, quantity, applied_price_usd, applied_price_khr,
      cost_price_usd, cost_price_khr, branch_id, base_price_usd, base_price_khr,
      product_discount_usd, product_discount_khr, manual_discount_type,
      manual_discount_value, manual_discount_usd, manual_discount_khr, price_mode,
      total_usd, total_khr, damaged_lot_id
    FROM sale_items WHERE id = ? AND sale_id = ?
  `).get<{ id: number; product_id: number | null; product_name: string | null; quantity: number; applied_price_usd: number; applied_price_khr: number; cost_price_usd: number; cost_price_khr: number; branch_id: number | null; damaged_lot_id: number | null; base_price_usd?: number; base_price_khr?: number; product_discount_usd?: number; product_discount_khr?: number; manual_discount_type?: string | null; manual_discount_value?: number; manual_discount_usd?: number; manual_discount_khr?: number; price_mode?: string | null; total_usd?: number; total_khr?: number }>([lineId, saleId])
  if (!line) return c.json({ error: 'That line is not on this sale.', code: 'sale_line_not_found' }, 404)
  if (Number(line.branch_id) !== saleHeaderBranchId) {
    return c.json(SALE_BRANCH_MISMATCH_BODY, 400)
  }

  // Draw order (id ASC) -- the decrease walk relies on it to hand units back
  // to the lots they came from, last-drawn first.
  const allocations = await db.prepare(`
    SELECT id, batch_id, branch_id, quantity, released_quantity
    FROM sale_item_batch_allocations WHERE sale_item_id = ? ORDER BY id ASC
  `).all<LineAllocation>([lineId])
  // A sale at a retired branch: units that come back, and units newly taken (an increase or a replacement), move
  // at the active selling branch the operator confirmed, in the lots that exist there now; the stored line keeps the
  // sale's branch. A change that moves no units (a price-only edit) needs no redirect.
  const storedAllocationBranches = allocations.map((allocation) => allocation.branch_id)
  const changesUnits = kind !== 'line_updated' || (body.quantity !== undefined && Number(body.quantity) !== Number(line.quantity))
  // A line sold from damaged stock has no received dates. One that does was raised from the shelf by an older version:
  // its units came from two places and cannot be told apart here.
  if (changesUnits && line.damaged_lot_id && allocations.length) return c.json(DAMAGED_STOCK_NO_ROOM, 409)
  if (headerRetired) {
    if (changesUnits) {
      const saleBranchLabel = (sale as Record<string, unknown>).branch_name
      const saleBranch = { saleBranchId: saleHeaderBranchId, saleLabel: typeof saleBranchLabel === 'string' ? saleBranchLabel : null }
      try {
        // Held units follow their lot to the successor branch, or refuse when the lot is still at the retired one.
        if (line.damaged_lot_id) await redirectStockItems(db, branchResolver, [line], { moves: () => true, ...saleBranch })
        else await redirectSaleLine(db, branchResolver, line as Parameters<typeof redirectSaleLine>[2], allocations, saleBranch)
      } catch (error) {
        const stockGuard = productStockGuardError(error)
        if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
        const refusal = branchEffectRefusal(error)
        if (refusal) return c.json(refusal, 409)
        throw error
      }
    }
  }
  const lineEffect = (line as { effect?: { branchName: string | null; addressedName: string | null } }).effect ?? null
  // Units newly taken at the confirmed branch extend only allocation rows recorded there; a row taken at the retired
  // branch keeps its own provenance and the new take gets its own row at the confirmed branch.
  const increaseAllocations = lineEffect
    ? allocations.filter((_, index) => Number(storedAllocationBranches[index]) === Number(line.branch_id))
    : allocations

  const statements: StatementList = []
  const ledgerEntries: Array<Parameters<typeof amendmentEntryStatement>[0]> = []
  const groupId = crypto.randomUUID()
  let subtotalDeltaUsd = 0
  let historicalSubtotalTerms: number[] | null = null
  let unitsMoved = 0
  let writesStock = false
  // Units this amendment TAKES from the shelf, per product and branch, for the low / out-of-stock alert after the commit.
  const amendCrossingLines: StockSaleLine[] = []
  const noteLineTaken = (moved: number) => {
    if (moved < 0 && line.branch_id && !line.damaged_lot_id) amendCrossingLines.push({ productId: Number(line.product_id), branchId: Number(line.branch_id), quantity: -moved })
  }
  let pricingRowsAfter=precisionBasket!.lines.map(row=>({...row}))
  const discountToCheck=new Set<string>() // lines that are new, cheaper or more than before, or got a price of their own where the shop has none
  let discountCheck:Awaited<ReturnType<typeof checkEditedDiscount>>|null=null
  const repricedPools=new Map<string,{pool:CapturedPricingPool;quantities:Record<string,number>}>()
  const historicalBasket=Number((sale as Record<string,unknown>).money_precision_version)===0
  const historicalBaseline=historicalBasket?recordedHistoricalLineTotal(line as Record<string,unknown>):null
  if(historicalBaseline?.derived&&body.expected_recorded_line_total_usd!==historicalBaseline.amount)
    return c.json({error:'Review the charge derived from this historical line’s recorded unit price.',code:'historical_line_total_review_needed',expected_recorded_line_total_usd:historicalBaseline.amount,proven_uncommitted:true},409)
  const isLineUpdate=kind==='line_updated'||kind==='line_quantity_increased'||kind==='line_quantity_decreased'
  const capturedLineUpdate=!historicalBasket&&isLineUpdate
  if(historicalBasket&&isLineUpdate){
    const original=precisionBasket!.lines.find(row=>Number(row.id)===Number(line.id))!
    const currentQuantity=Number(line.quantity),entered=body.quantity===undefined?currentQuantity:Number(body.quantity)
    if(!Number.isFinite(entered)||entered<=0)return c.json({error:'Enter a positive quantity.'},400)
    const exactNext=kind==='line_quantity_increased'?subtractDecimalSum(currentQuantity,[-entered])
      :kind==='line_quantity_decreased'?subtractDecimalSum(currentQuantity,[entered]):String(entered)
    const nextQuantity=Number(exactNext)
    if(subtractDecimalSum(nextQuantity,[exactNext])!=='0')throw new HistoricalSalePricingError()
    const historical=planHistoricalSaleLine(original,body,nextQuantity,exchangeRate)
    if(!historical.changed)return c.json({error:'Enter a new quantity, selling price, or discount.'},400)
    const expected=body.pricing_quote as Record<string,unknown>|undefined
    if(!expected||Object.entries(historical.quote!).some(([key,value])=>expected[key]!==value))
      return c.json({error:'Review the recorded sale price.',code:'sale_pricing_quote_conflict',pricing_quote:historical.quote,proven_uncommitted:true},409)
    const delta=Number(subtractDecimalSum(nextQuantity,[currentQuantity]))
    if(delta!==0){
      const workingLine={...line,applied_price_usd:Number(historical.row.applied_price_usd)}
      const quantityPlan=delta>0?planLineQuantityIncrease({moneyPrecisionVersion:1,saleId,sale,line:workingLine,addedQuantity:delta,
        lots:line.branch_id&&!line.damaged_lot_id?(await readFifoLotAvailabilityForCart(db,[{productId:Number(line.product_id),branchId:line.branch_id}])).get(`${line.product_id}:${line.branch_id}`)||[]:[],
        exchangeRate,userId:user?.id??null,userName:actorSnapshot(user),existingAllocations:increaseAllocations})
        :planLineQuantityDecrease({moneyPrecisionVersion:1,saleId,sale,line:workingLine,removedQuantity:-delta,allocations,exchangeRate,
          reason:`Quantity changed on sale #${saleId}`,userId:user?.id??null,userName:actorSnapshot(user)})
      statements.push(...quantityPlan.statements);unitsMoved+=quantityPlan.unitsMoved;noteLineTaken(quantityPlan.unitsMoved)
      writesStock ||= quantityPlan.unitsMoved !== 0
    }
    const changedFields=Object.keys(historical.row).filter(key=>historical.row[key]!==original[key])
    if(changedFields.some(key=>!['quantity','total_usd','total_khr','base_price_usd','base_price_khr','manual_discount_type','manual_discount_value','manual_discount_usd','manual_discount_khr','applied_price_usd','applied_price_khr'].includes(key)))throw new Error('Unexpected historical price column')
    statements.push({sql:`UPDATE sale_items SET ${changedFields.map(key=>`${key}=@${key}`).join(',')} WHERE id=@itemId AND sale_id=@saleId`,
      params:{...Object.fromEntries(changedFields.map(key=>[key,historical.row[key]])),itemId:line.id,saleId}})
    pricingRowsAfter=pricingRowsAfter.map(row=>row.id===line.id?historical.row:row)
    if(Number(historical.row.applied_price_usd)<Number(line.applied_price_usd)||nextQuantity>currentQuantity)discountToCheck.add(oldSaleLineKey(line.id))
    historicalSubtotalTerms=[subtotalBeforeUsd,-historicalBaseline!.amount,Number(historical.row.total_usd)]
    ledgerEntries.push({saleId,kind:kind as 'line_updated',groupId,saleItemId:line.id,productId:line.product_id,productName:line.product_name,
      quantityBefore:currentQuantity,quantityAfter:nextQuantity,amountBeforeUsd:Number(line.applied_price_usd),amountAfterUsd:Number(historical.row.applied_price_usd),
      totalBeforeUsd,totalAfterUsd:0,unitsMoved,stockSkipped,note,before:original,after:historical.row,userId:user?.id??null,userName:actorSnapshot(user)})
  }
  let replacementLines: ReturnType<typeof allocateNewSaleLines> | null = null
  if (kind==='line_removed' && pricingRowsAfter.length<=1) return c.json({error:'Cancel the sale instead of removing its last priced line.',code:'sale_last_line_remove_refused'},409)

  // A single reviewed edit can change the line's quantity and its final
  // selling price. Quantity movement still uses the exact FIFO/stock plans
  // below; the price statement then rewrites the line's canonical charge and
  // clears stale discount metadata so totals and discount reporting cannot
  // disagree with the price the cashier explicitly entered.
  if (capturedLineUpdate) {
    const originalSnapshot=parseSaleItemPricing(precisionBasket!.lines.find(row=>row.id===line.id)!.pricing_snapshot_json as string)!
    const pool=structuredClone(originalSnapshot.pool), quantities={...originalSnapshot.quantities}
    const target=pool.lines.find(row=>row.line_key===originalSnapshot.line_key)!
    const currentQuantity=Number(line.quantity)
    const enteredQuantity=body.quantity===undefined?currentQuantity:Number(body.quantity)
    if (kind!=='line_updated' && (!Number.isFinite(enteredQuantity)||enteredQuantity<=0)) return c.json({error:'Enter a positive quantity change.'},400)
    const exactNextQuantity=kind==='line_quantity_increased'?subtractDecimalSum(currentQuantity,[-enteredQuantity]):kind==='line_quantity_decreased'?subtractDecimalSum(currentQuantity,[enteredQuantity]):String(enteredQuantity)
    const nextQty=Number(exactNextQuantity)
    if (subtractDecimalSum(nextQty,[exactNextQuantity])!=='0') throw new SaleItemPricingError()
    if (!Number.isFinite(nextQty) || nextQty<=0) return c.json({error:'Use Remove to take a line off.',code:'sale_use_remove'},400)
    const quantityChanged=nextQty!==currentQuantity
    quantities[target.line_key]=nextQty
    if (body.selling_price_input_usd!==undefined) {
      sellingPriceCeilCent(body.selling_price_input_usd as number)
      target.source='manual'; target.selling_price_input_usd=body.selling_price_input_usd as number
    }
    if (body.manual_discount_type!==undefined) {
      if (body.manual_discount_type!==null && body.manual_discount_type!=='fixed' && body.manual_discount_type!=='percent')
        return c.json({error:'Invalid manual discount mode.'},400)
      target.manual.type=body.manual_discount_type===null?'none':body.manual_discount_type
    }
    if (target.manual.type==='none') target.manual.value=0
    else if (body.manual_discount_value!==undefined) target.manual.value=target.manual.type==='percent'?Number(body.manual_discount_value):newSaleMoney4(body.manual_discount_value)
    // Only a changed price or discount is held to the rule; a quantity-only edit of a line recorded
    // before it existed must still go through (the replay clamps, see evaluateCapturedPricingPool).
    const discountOrPriceChanged=body.manual_discount_type!==undefined||body.manual_discount_value!==undefined||body.selling_price_input_usd!==undefined
    const evaluated=evaluateCapturedPricingPool(pool,quantities,{refuseOversizedFixed:discountOrPriceChanged?new Set([target.line_key]):false}), targetMoney=evaluated.get(target.line_key)!
    const quote=body.pricing_quote as SaleItemInput['pricing_quote']
    if (!quote || ['gross_usd','product_discount_usd','manual_discount_usd','total_usd','total_khr'].some(k=>quote[k as keyof typeof quote]!==targetMoney[k as keyof typeof quote]))
      return c.json({error:'Review the recalculated captured-pricing pool.',code:'sale_pricing_quote_conflict',pricing_quotes:[...evaluated].map(([client_line_key,amounts])=>({client_line_key,...amounts}))},409)
    if (!quantityChanged && JSON.stringify(target)===JSON.stringify(originalSnapshot.pool.lines.find(row=>row.line_key===target.line_key)))
      return c.json({error:'Enter a new quantity, selling price, or discount.'},400)
    const nextPrice=targetMoney.applied_price_usd
    if (nextPrice < Number(line.applied_price_usd) || nextQty > currentQuantity || (body.selling_price_input_usd!==undefined && !(Number(target.product.selling_price_usd) > 0))) discountToCheck.add(target.line_key)
    const workingLine = { ...line, applied_price_usd: nextPrice }
    let quantityPlan: AmendmentPlan | null = null
    if (quantityChanged) {
      const exactDelta=subtractDecimalSum(nextQty,[currentQuantity])
      const quantityDelta = Number(exactDelta)
      if (subtractDecimalSum(quantityDelta,[exactDelta])!=='0') throw new SaleItemPricingError()
      if (quantityDelta > 0) {
        const fromShelf = line.branch_id && !line.damaged_lot_id
        const lots = fromShelf
          ? (await readFifoLotAvailabilityForCart(db, [{ productId: Number(line.product_id), branchId: Number(line.branch_id) }])).get(`${line.product_id}:${line.branch_id}`) || []
          : []
        if (movesStock && fromShelf) {
          const have = await db.prepare('SELECT quantity FROM branch_stock WHERE branch_id = ? AND product_id = ?')
            .get<{ quantity: number }>([line.branch_id, line.product_id])
          if (quantityDelta > (Number(have?.quantity) || 0)) {
            return c.json({ error: `Insufficient stock for ${line.product_name || 'this product'}: requested ${quantityDelta}, available ${Number(have?.quantity) || 0}`, code: 'insufficient_stock_for_item', params: { product: line.product_name || 'this product', requested: quantityDelta, available: Number(have?.quantity) || 0 } }, 409)
          }
        }
        quantityPlan = planLineQuantityIncrease({
          moneyPrecisionVersion: 1,
          saleId, sale, line: workingLine, addedQuantity: quantityDelta, lots, exchangeRate,
          userId: user?.id ?? null, userName: actorSnapshot(user), existingAllocations: increaseAllocations,
        })
      } else {
        const removed = Math.abs(quantityDelta)
        if (removed >= currentQuantity) return c.json({ error: 'Use Remove to take a line off.', code: 'sale_use_remove' }, 400)
        quantityPlan = planLineQuantityDecrease({
          moneyPrecisionVersion: 1,
          saleId, sale, line: workingLine, removedQuantity: removed, allocations, exchangeRate,
          reason: `Quantity changed on sale #${saleId}`,
          userId: user?.id ?? null, userName: actorSnapshot(user),
        })
      }
      statements.push(...quantityPlan.statements)
      unitsMoved += quantityPlan.unitsMoved
      noteLineTaken(quantityPlan.unitsMoved)
      writesStock ||= quantityPlan.unitsMoved !== 0
    }


    repricedPools.set(pool.pool_key,{pool,quantities})
    for (const row of pricingRowsAfter) {
      const prior=parseSaleItemPricing(row.pricing_snapshot_json as string)!
      if (prior.pool.pool_key!==pool.pool_key) continue
      const amounts=evaluated.get(prior.line_key)!
      subtotalDeltaUsd=sumMoney4([subtotalDeltaUsd,subtractMoney4(amounts.total_usd,Number(row.total_usd))])
      ledgerEntries.push({
        saleId,kind:row.id===line.id&&kind==='line_quantity_increased'?'line_quantity_increased':row.id===line.id&&kind==='line_quantity_decreased'?'line_quantity_decreased':'line_updated',groupId,saleItemId:Number(row.id),productId:Number(row.product_id),productName:String(row.product_name||''),
        quantityBefore:Number(row.quantity),quantityAfter:quantities[prior.line_key],
        amountBeforeUsd:Number(row.applied_price_usd),amountAfterUsd:amounts.applied_price_usd,totalBeforeUsd,totalAfterUsd:0,
        unitsMoved:row.id===line.id?unitsMoved:0,stockSkipped,note,
        before:{quantity:row.quantity,total_usd:row.total_usd,unit_price_usd:row.applied_price_usd,pool_key:pool.pool_key},
        after:{quantity:quantities[prior.line_key],total_usd:amounts.total_usd,unit_price_usd:amounts.applied_price_usd,pool_key:pool.pool_key},
        userId:user?.id??null,userName:actorSnapshot(user),
      })
      row.quantity=quantities[prior.line_key]; row.total_usd=amounts.total_usd; row.total_khr=amounts.total_khr
    }
  }

  // --- increase / the "add to existing" case, and the add half of a replace ---
  const needsLots = kind === 'line_quantity_increased' && !isLineUpdate
  if (needsLots) {
    const requested = Math.max(0, Number(body.quantity) || 0)
    if (!(requested > 0)) return c.json({ error: 'Enter how many to add.', code: 'sale_units_add_required' }, 400)
    const lots = line.branch_id
      ? (await readFifoLotAvailabilityForCart(db, [{ productId: Number(line.product_id), branchId: line.branch_id }])).get(`${line.product_id}:${line.branch_id}`) || []
      : []
    // Pre-flight, plain reads, exactly like POST /'s and POST /:id/items's:
    // D1's batch() is atomic but cannot branch mid-batch, so a shortage is
    // reported before the write is built. The CHECK(quantity >= 0) constraints
    // remain the real race guard.
    if (movesStock && line.branch_id) {
      const have = await db.prepare('SELECT quantity FROM branch_stock WHERE branch_id = ? AND product_id = ?')
        .get<{ quantity: number }>([line.branch_id, line.product_id])
      if (requested > (Number(have?.quantity) || 0)) {
        return c.json({ error: `Insufficient stock for ${line.product_name || 'this product'}: requested ${requested}, available ${Number(have?.quantity) || 0}`, code: 'insufficient_stock_for_item', params: { product: line.product_name || 'this product', requested, available: Number(have?.quantity) || 0 } }, 409)
      }
    }
    const plan = planLineQuantityIncrease({
      moneyPrecisionVersion: 1,
      saleId, sale, line, addedQuantity: requested, lots, exchangeRate,
      userId: user?.id ?? null, userName: actorSnapshot(user), existingAllocations: increaseAllocations,
    })
    statements.push(...plan.statements)
    subtotalDeltaUsd = sumMoney4([subtotalDeltaUsd,plan.subtotalDeltaUsd])
    unitsMoved += plan.unitsMoved
    noteLineTaken(plan.unitsMoved)
    writesStock ||= plan.unitsMoved !== 0
    ledgerEntries.push({
      saleId, kind: 'line_quantity_increased', groupId,
      saleItemId: line.id, productId: line.product_id, productName: line.product_name,
      quantityBefore: plan.quantityBefore, quantityAfter: plan.quantityAfter,
      totalBeforeUsd, totalAfterUsd: 0, unitsMoved: plan.unitsMoved, stockSkipped,
      note, userId: user?.id ?? null, userName: actorSnapshot(user),
    })
  }

  // --- decrease / remove, and the remove half of a replace ---
  if (kind === 'line_removed' || kind === 'line_replaced') {
    const requested = Number(line.quantity) || 0
    if (!(requested > 0)) return c.json({ error: 'Enter how many to remove.', code: 'sale_units_remove_required' }, 400)
    if (requested > (Number(line.quantity) || 0)) {
      return c.json({ error: `This line only has ${line.quantity}.` }, 400)
    }
    const plan = planLineQuantityDecrease({
      moneyPrecisionVersion: 1,
      saleId, sale, line, removedQuantity: requested, allocations, exchangeRate,
      reason: kind === 'line_replaced'
        ? `Line replaced on sale #${saleId}`
        : `Line ${kind === 'line_removed' ? 'removed from' : 'reduced on'} sale #${saleId}`,
      userId: user?.id ?? null, userName: actorSnapshot(user),
    })
    statements.push(...plan.statements)
    subtotalDeltaUsd = sumMoney4([subtotalDeltaUsd,plan.subtotalDeltaUsd])
    unitsMoved += plan.unitsMoved
    writesStock ||= plan.unitsMoved !== 0
    ledgerEntries.push({
      saleId,
      kind: plan.quantityAfter <= 0 ? 'line_removed' : 'line_quantity_decreased',
      groupId,
      saleItemId: line.id, productId: line.product_id, productName: line.product_name,
      quantityBefore: plan.quantityBefore, quantityAfter: plan.quantityAfter,
      totalBeforeUsd, totalAfterUsd: 0, unitsMoved: plan.unitsMoved, stockSkipped,
      note, userId: user?.id ?? null, userName: actorSnapshot(user),
    })
  }

  // --- the add half of a replace: the removed line's product swapped for
  // another. Deliberately NOT a sixth amendment kind: a replace is a removal
  // plus an addition, which is exactly what it does to stock, and both halves
  // share one group_id so the detail view can render them as the single act
  // the cashier performed. ---
  if (kind === 'line_replaced') {
    const replacement: Partial<SaleItemInput> =
      (body.replacement && typeof body.replacement === 'object') ? body.replacement : {quantity:0}
    const productId = Number(replacement.product_id)
    const quantity = Math.max(0, Number(replacement.quantity) || 0)
    if (!Number.isFinite(productId) || productId <= 0) return c.json({ error: 'Choose the replacement product.', code: 'sale_replacement_required' }, 400)
    if (!(quantity > 0)) return c.json({ error: 'Enter the replacement quantity.', code: 'sale_replacement_qty_required' }, 400)

    const product = await db.prepare('SELECT * FROM products WHERE id = ?')
      .get<Record<string,unknown> & { id: number; name: string; selling_price_usd: number; cost_price_usd: number; cost_price_khr: number }>([productId])
    if (!product) return c.json({ error: `Product #${productId} no longer exists.` }, 400)

    const branchId = Number(replacement.branch_id ?? saleHeaderBranchId)
    if (!Number.isSafeInteger(branchId) || branchId <= 0 || branchId !== saleHeaderBranchId) {
      return c.json(SALE_BRANCH_MISMATCH_BODY, 400)
    }
    if (!replacement.client_line_key || !['selling','wholesale','manual'].includes(replacement.pricing_source || ''))
      throw new SaleMoneyContractError('money_precision_pricing_intent_required')
    if (precisionBasket!.lines.some(row=>parseSaleItemPricing(row.pricing_snapshot_json as string)?.line_key===replacement.client_line_key))
      throw new SaleItemPricingError()
    const pricingRulesSince=liveRulesSince()
    const replacementRules=await db.prepare(LIVE_RULES_SQL).all<Record<string,unknown>>({rules_since:pricingRulesSince})
    statements.unshift(pricingSourceGuard([product],replacementRules,pricingRulesSince))
    const replacementPool:CapturedPricingPool={version:1,pool_key:crypto.randomUUID(),evaluation_time:new Date().toISOString(),exchange_rate:exchangeRate,rules:[],lines:[{
      line_key:replacement.client_line_key,source:replacement.pricing_source!,product:{...capturePricingProduct(product),selling_price_usd:sellingPriceCeilCent(product.selling_price_usd),
        wholesale_price_usd:product.wholesale_price_usd==null?null:sellingPriceCeilCent(Number(product.wholesale_price_usd))},
      selling_price_input_usd:replacement.selling_price_input_usd??null,
      ...(replacement.display_price_mode===undefined?{}:{display_price_mode:replacement.display_price_mode}),
      manual:{type:replacement.manual_discount_type==null?'none':replacement.manual_discount_type as 'fixed'|'percent',value:replacement.manual_discount_type==='percent'?replacement.manual_discount_value??0:newSaleMoney4(replacement.manual_discount_value)}
    }]}
    const replacementQuantities={[replacement.client_line_key]:quantity}
    const replacementAmounts=evaluateCapturedPricingPool(replacementPool,replacementQuantities,{refuseOversizedFixed:true})
    const replacementPricing=replacementAmounts.get(replacement.client_line_key)!
    discountToCheck.add(replacement.client_line_key)
    if (!quoteStands(replacementPool.lines[0],replacement.pricing_quote,replacementPricing))
      return c.json({error:'Replacement pricing changed. Review the authoritative quote.',code:'sale_pricing_quote_conflict',quotes:{[replacement.client_line_key]:replacementPricing}},409)
    const replacementJson=serializeSaleItemPricing(replacementPool,replacementQuantities,replacement.client_line_key,{version:1,lines:[{line_key:replacement.client_line_key,amount:replacementPricing.total_usd}],discount_usd:0,membership_discount_usd:0,tax_usd:0})
    const unitPriceUsd = replacementPricing.applied_price_usd

    // A replacement on a sale at a retired branch draws its units at the confirmed branch the replaced line was
    // redirected to; the new line is stored under the sale's branch.
    const stockBranchId = lineEffect ? Number(line.branch_id) : branchId
    const lotsByKey = stockBranchId
      ? await readFifoLotAvailabilityForCart(db, [{ productId, branchId: stockBranchId }])
      : new Map()
    // The replacement line is planned by S4-24b's own addition kernel --
    // called, not re-implemented -- so a replaced-in product draws its lots by
    // the same FIFO rule and emits the same unclamped statements a checkout
    // would. `movesStock` (status AND the sticky stock_skipped flag) is passed
    // as the kernel's explicit skipStock argument.
    //
    // S4-3: this used to pass a literal 'awaiting_payment' as a stand-in for
    // "hold nothing". That was only ever true by coincidence, and the moment
    // awaiting_payment started holding stock the stand-in would have inverted
    // -- planning a FULL deduction for precisely the stock_skipped sales that
    // must never move a unit. The kernel now takes the fact, not a status
    // that happens to imply it.
    const plannedLines = allocateNewSaleLines([{
      moneyPrecisionVersion: 1,
      pricingSnapshotJson:replacementJson,
      productId, productName: product.name || `product #${productId}`, quantity, branchId: stockBranchId,
      unitPriceUsd, costPriceUsd: product.cost_price_usd == null ? null : newSaleMoney4(product.cost_price_usd), costPriceKhr: product.cost_price_khr == null ? null : newSaleMoney4(product.cost_price_khr),
      batchId: null, batchLabel: null, batchExpiryDate: null,
      ...(lineEffect ? { recordedBranchId: branchId, effect: lineEffect } : {}),
    }], lotsByKey, saleStatus, !movesStock)

    if (movesStock && stockBranchId) {
      const have = await db.prepare('SELECT quantity FROM branch_stock WHERE branch_id = ? AND product_id = ?')
        .get<{ quantity: number }>([stockBranchId, productId])
      if (quantity > (Number(have?.quantity) || 0)) {
        return c.json({ error: `Insufficient stock for ${product.name}: requested ${quantity}, available ${Number(have?.quantity) || 0}`, code: 'insufficient_stock_for_item', params: { product: product.name, requested: quantity, available: Number(have?.quantity) || 0 } }, 409)
      }
    }

    // The plan works purely off each line's heldUnits (already 0 when this
    // sale moves no stock), so the status is carried for the record only --
    // no second sentinel.
    const additionPlan = planSaleLineAddition({
      saleId, saleStatus, lines: plannedLines,
      exchangeRate, userId: user?.id ?? null, userName: actorSnapshot(user),
    })
    replacementLines=plannedLines
    pricingRowsAfter.push(materializeCapturedPricingRow({id:0,product_id:productId,product_name:product.name,quantity,branch_id:branchId,cost_price_usd:plannedLines[0].costPriceUsd,cost_price_khr:plannedLines[0].costPriceKhr},
      replacementPool,replacementQuantities,replacement.client_line_key,parseSaleItemPricing(replacementJson)!.allocation_context))
    subtotalDeltaUsd = sumMoney4([subtotalDeltaUsd,additionPlan.addedSubtotalUsd])
    unitsMoved += -additionPlan.deductedUnits || 0
    for (const entry of additionPlan.deductions) amendCrossingLines.push({ productId: entry.product_id, branchId: entry.branch_id, quantity: entry.quantity })
    writesStock ||= additionPlan.deductedUnits !== 0
    ledgerEntries.push({
      saleId, kind: 'line_added', groupId,
      productId, productName: product.name,
      quantityBefore: 0, quantityAfter: quantity,
      totalBeforeUsd, totalAfterUsd: 0, unitsMoved: -additionPlan.deductedUnits || 0, stockSkipped,
      note, userId: user?.id ?? null, userName: actorSnapshot(user),
    })
  }

  if (kind==='line_removed' || kind==='line_replaced') {
    pricingRowsAfter=pricingRowsAfter.filter(row=>row.id!==line.id)
    if(!historicalBasket){
    const removed=parseSaleItemPricing(precisionBasket!.lines.find(row=>row.id===line.id)!.pricing_snapshot_json as string)!
    const pool=structuredClone(removed.pool), quantities={...removed.quantities}
    pool.lines=pool.lines.filter(member=>member.line_key!==removed.line_key); delete quantities[removed.line_key]
    if (pool.lines.length) {
      repricedPools.set(pool.pool_key,{pool,quantities})
      const evaluated=evaluateCapturedPricingPool(pool,quantities)
      for (const row of pricingRowsAfter) {
        const prior=parseSaleItemPricing(row.pricing_snapshot_json as string)!
        if (prior.pool.pool_key!==pool.pool_key) continue
        const amounts=evaluated.get(prior.line_key)!
        ledgerEntries.push({saleId,kind:'line_updated',groupId,saleItemId:Number(row.id),productId:Number(row.product_id),productName:String(row.product_name||''),
          quantityBefore:Number(row.quantity),quantityAfter:Number(row.quantity),amountBeforeUsd:Number(row.applied_price_usd),amountAfterUsd:amounts.applied_price_usd,
          totalBeforeUsd,totalAfterUsd:0,unitsMoved:0,stockSkipped,note,userId:user?.id??null,userName:actorSnapshot(user),
          before:{total_usd:row.total_usd,pool_key:pool.pool_key},after:{total_usd:amounts.total_usd,pool_key:pool.pool_key}})
        row.total_usd=amounts.total_usd; row.total_khr=amounts.total_khr
      }
    }
    }
    if(historicalBasket)historicalSubtotalTerms=[subtotalBeforeUsd,-historicalBaseline!.amount,...pricingRowsAfter.filter(row=>Number(row.id)===0).map(row=>Number(row.total_usd))]
    else subtotalDeltaUsd=subtractMoney4(sumMoney4(pricingRowsAfter.map(row=>Number(row.total_usd))),subtotalBeforeUsd)
  }

  // ---- Money. Captured baskets use their authoritative line totals. Recorded
  // historical baskets retain the saved header residual: sum the original
  // header, removed charge, and replacement charge before rounding once.
  // Both discounts and the tender stay
  // FROZEN by S4-24b's recompute, which is CALLED here rather than
  // re-implemented, so an amendment cannot round differently from a checkout.
  // TAX follows the new base when this sale was taxed at today's configured
  // rate, and is kept verbatim with a stated reason when it was not
  // (DECISION 4a in lib/saleAmendments.ts). ----
  const subtotalAfterUsd = sumMoney4(historicalSubtotalTerms??[subtotalBeforeUsd,subtotalDeltaUsd])
  const taxPlan = planAmendedTax({
    saleId, sale, settings: moneySettings.tax,
    subtotalBeforeUsd, subtotalAfterUsd, exchangeRate,
  })
  const money = recomputeSaleMoneyAfterAmendment({
    moneyPrecisionVersion: 1,
    sale,
    subtotalUsd: subtotalAfterUsd,
    taxUsdOverride: taxPlan.taxUsdOverride,
    changeExchangeRate: moneySettings.changeExchangeRate,
    exchangeRateOverride: exchangeRate,
  })
  const moneyAfterSnapshot = amendmentMoneyAfter(
    sale,
    money,
    exchangeRate,
    mutationStamp,
    taxPlan.outcome.taxUsd,
    Number(sale.delivery_fee_usd) || 0,
  )
  const statusAfter = moveStatusWithTotal(sale, moneyBeforeSnapshot, moneyAfterSnapshot)
  const headerConflict=reviewSaleHeaderQuote(body,sale,moneyAfterSnapshot,moneySettings,taxPlan.outcome.taxUsd)
  if(headerConflict)return c.json(headerConflict,409)
  if (isLineUpdate || kind==='line_removed' || kind==='line_replaced') {
    if(!historicalBasket){
    const allocation={version:1 as const,lines:pricingRowsAfter.map(row=>({line_key:parseSaleItemPricing(row.pricing_snapshot_json as string)!.line_key,amount:Number(row.total_usd)})),
      discount_usd:Number(sale.discount_usd),membership_discount_usd:Number(sale.membership_discount_usd),tax_usd:taxPlan.outcome.taxUsd}
    pricingRowsAfter=pricingRowsAfter.map(row=>{
      const original=parseSaleItemPricing(row.pricing_snapshot_json as string)!, changed=repricedPools.get(original.pool.pool_key)
      return materializeCapturedPricingRow(row,changed?.pool??original.pool,changed?.quantities??original.quantities,original.line_key,allocation)
    })
    validateCapturedSaleBasket(pricingRowsAfter,{...sale,...moneyAfterSnapshot,tax_usd:taxPlan.outcome.taxUsd},precisionBasket!.identityBindings)
    const existingPricingRows=pricingRowsAfter.filter(row=>Number(row.id)>0)
    if (existingPricingRows.length) statements.push(...pricingRowsStatements(saleId,existingPricingRows))
    }
    const saleDiscountUsd=Number(sale.discount_usd)||0
    // The rows of an old sale keep no price of the shop, or an outdated one: only a line that this change adds has it. The others matter with a discount on the whole sale.
    const oldSaleLines=historicalBasket?await oldSaleDiscountLines(db,saleId,precisionBasket!.lines,pricingRowsAfter.filter(row=>Number(row.id)>0&&(saleDiscountUsd>0||row.id===line.id)),exchangeRate):[]
    if(body.selling_price_input_usd!==undefined&&oldSaleLines.some(row=>row.no_shop_price&&row.key===oldSaleLineKey(line.id)))discountToCheck.add(oldSaleLineKey(line.id))
    discountCheck=await checkEditedDiscount(db,user,{lines:[...recordedDiscountLines(historicalBasket?pricingRowsAfter.filter(row=>Number(row.id)===0):pricingRowsAfter),...oldSaleLines],changed:discountToCheck,
      saleDiscountUsd,lessIsLeft:subtotalAfterUsd<subtotalBeforeUsd,
      before:()=>historicalBasket?oldSaleDiscountLines(db,saleId,precisionBasket!.lines,precisionBasket!.lines,exchangeRate):recordedDiscountLines(precisionBasket!.lines),...discountedSaleWords(sale,pricingRowsAfter)})
    if (replacementLines) {
      replacementLines[0].pricingSnapshotJson=String(pricingRowsAfter.find(row=>Number(row.id)===0)!.pricing_snapshot_json)
      const finalPlan=planSaleLineAddition({saleId,saleStatus,lines:replacementLines,exchangeRate,userId:user?.id??null,userName:actorSnapshot(user)})
      statements.push(...planUnlottedSaleLineGuards(finalPlan.lines))
      for (const [index,statement] of finalPlan.statements.entries()) {
        statements.push(statement)
        const ordinal=finalPlan.saleItemStatementIndexByLine.indexOf(index)
        if (ordinal>=0) statements.push({sql:`INSERT INTO sale_mutation_members(operation_id,entity_kind,entity_id,ordinal) VALUES(@operation,'sale_item',last_insert_rowid(),@ordinal)`,params:{operation:mutationOperationId,ordinal}})
      }
      statements.push(...buildOperationAllocationStatements(finalPlan.lines,mutationOperationId,mutationStamp))
    }
    lineMoneyAfterAtLatestRate=captureSaleLineKhrSnapshot(pricingRowsAfter)
  }

  // Every ledger entry in this act ends at the sale's real new total; the
  // intermediate ones would be arithmetic nobody performed.
  for (const entry of ledgerEntries) {
    entry.totalAfterUsd = money.totalUsd; entry.moneyPrecisionVersion = 1
    entry.before = {...entry.before,...precisionRecordMoney(moneyBeforeSnapshot)}
    entry.after = {...entry.after,...precisionRecordMoney(moneyAfterSnapshot)}
  }

  const response = buildAmendmentResponsePayload({
    saleId, sale, money, exchangeRate, stockMoved: movesStock, unitsMoved, stockSkipped, tax: taxPlan.outcome, statusAfter,
  }, mutationStamp)

  // ---- One atomic batch: the line change, its stock, the sale's money, and
  // the ledger entries recording all three. A committed line change whose
  // audit entry failed separately would be exactly the silent gap this feature
  // exists to close. ----
  try {
    const amendmentStatements = [
      { sql: 'DELETE FROM sale_mutation_guards', params: {} },
      { sql: 'DELETE FROM sale_bulk_guards', params: {} },
      headerBranchGuard,
      ...(lineEffect ? [effectGuardStatement(branchResolver.guards())!] : []),
      amendmentSettingsGuard(moneySettings),
      saleRevisionGuard(saleId, Number(sale.write_revision)),
      ...precisionBasket!.guards,
      // Replacement members reference this receipt through an immediate foreign key.
      saleMutationReceiptStatement({
        operationId: mutationOperationId,
        actorId: Number(user.id),
        saleId,
        kind: 'amendment',
        requestId: amendmentRequestId,
        requestDigest: amendmentDigest,
        requestJson: amendmentCanonical,
        before: { money: moneyBeforeSnapshot, lines: lineMoneyBefore },
        after: { money: moneyAfterSnapshot, lines: lineMoneyAfterAtLatestRate },
        identityBindings:precisionBasket!.identityBindings,
        response,
        stamp: mutationStamp,
      }),
      ...statements,
      ...taxPlan.statements,
      canonicalSaleChildrenGuard(saleId,Number((sale as Record<string,unknown>).money_precision_version)),
      saleMoneyUpdateStatement(saleId, moneyAfterSnapshot),
      ...ledgerEntries.map(amendmentEntryStatement),
      {
        sql: `UPDATE sale_mutation_receipts SET
          sale_revision=COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=@saleId),0),
          response_json=${canonicalMutationResponseSql('@responseJson')} WHERE id=@operation`,
        params: { operation: mutationOperationId, saleId, responseJson: JSON.stringify(response), validatedIdentityBindings: JSON.stringify(precisionBasket!.identityBindings) },
      },
      ...(replacementLines ? [{sql:`UPDATE sale_mutation_receipts SET after_json=json_set(after_json,@path,
        (SELECT entity_id FROM sale_mutation_members WHERE operation_id=@operation AND entity_kind='sale_item' AND ordinal=0)) WHERE id=@operation`,
        params:{operation:mutationOperationId,path:`$.lines[${lineMoneyAfterAtLatestRate.findIndex(row=>row.id===0)}].id`}}] : []),
      { sql: 'DELETE FROM sale_mutation_guards', params: {} },
      { sql: 'DELETE FROM sale_bulk_guards', params: {} },
    ]
    if (!writesStock) amendmentStatements.push(ordinaryBusinessMaintenanceGuard)
    if (discountCheck?.confirmed) amendmentStatements.push(buildAuditStatement(Number(user.id), actorSnapshot(user), 'discount_confirmed', 'sale', saleId, discountCheck.confirmed))
    if (discountCheck?.refusal) amendmentStatements.push(PRICE_NEEDS_OK)
    await (writesStock ? executeStockTransaction(db, amendmentStatements, 'retry') : db.batch(amendmentStatements))
  } catch (error) {
    const retry = await db.prepare(`SELECT request_digest,response_json FROM sale_mutation_receipts
      WHERE actor_id=@actor AND mutation_kind='amendment' AND request_id=@request`)
      .get<{ request_digest: string; response_json: string }>({ actor: user.id, request: amendmentRequestId })
    if (retry?.request_digest === amendmentDigest) {
      c.executionCtx.waitUntil(recordStockCrossings(c.env, { saleId: null, lines: amendCrossingLines }))
      return c.json(storedMutationResponse(retry.response_json))
    }
    if (retry) return c.json({ error: 'client_request_id was already used with different amendment data.', code: 'idempotency_conflict' }, 409)
    if (discountCheck?.refusal && stoppedForPrice(error)) return c.json(discountCheck.refusal, 409)
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    const damagedRefusal = soldDamagedLotRefusal(error)
    if (damagedRefusal) return c.json(damagedRefusal, 409)
    const message = (error as Error).message || ''
    if (/CHECK constraint|constraint failed|malformed JSON/i.test(message)) {
      return c.json({ error: 'The sale, stock, or monetary settings changed. Refresh and review this amendment again.', code: 'write_conflict' }, 409)
    }
    return c.json(unexpectedFailureBody('sales', error, 'Failed to amend this sale.', 'sale_amend_failed'), 500)
  }

  // A raised quantity or a replacement line takes stock like a sale: same low / out-of-stock alert (owner ruling 6 Oct 2026).
  c.executionCtx.waitUntil(recordStockCrossings(c.env, { saleId: null, lines: amendCrossingLines }))
  await auditAmendment(c, user, saleId, sale, {
    kind,
    sale_item_id: lineId,
    product_id: line.product_id,
    entries: ledgerEntries.map((entry) => entry.kind),
    units_moved: unitsMoved,
    stock_skipped: stockSkipped,
    subtotal_before: subtotalBeforeUsd,
    subtotal_after: money.subtotalUsd,
    total_before: totalBeforeUsd,
    total_after: money.totalUsd,
    tax_after: taxPlan.outcome.taxUsd,
    tax_recomputed: taxPlan.outcome.recomputed,
    tax_reason: taxPlan.outcome.reason,
    exchange_rate_before: sale.exchange_rate ?? null,
    exchange_rate_after: exchangeRate,
    outside_window: guard.outsideWindow,
    notes: note,
  })

  return c.json(await committedMutationResponse(db,mutationOperationId))
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof SaleHeaderQuoteError || error instanceof HistoricalSalePricingError || error instanceof SaleDiscountRefusedError) return c.json({error:error.message,code:error.code},400)
    if (error instanceof SaleMoneyContractError || error instanceof MoneyPrecisionError || error instanceof SaleItemPricingError || error instanceof ProductMergeLineageError || error instanceof AllocationShortfallError) return c.json({ error: error.message, code: error.code },409)
    throw error
  }
})

type StatementList = Array<{ sql: string; params: Record<string, unknown> }>

function canonicalSaleChildrenGuard(saleId: number | string, version=1): StatementList[number] {
  if(version===0)return saleMutationGuard(`(SELECT COUNT(*) FROM sale_items WHERE sale_id=@canonicalSale) BETWEEN 1 AND 200
    AND NOT EXISTS(SELECT 1 FROM sale_items WHERE sale_id=@canonicalSale AND (quantity<=0 OR quantity IS NULL))`,{canonicalSale:saleId},3)
  // The only client_request_id index is partial (<> ''); without that predicate every checkout scans sales twice.
  const identity = typeof saleId === 'string' ? "(SELECT id FROM sales WHERE client_request_id=@canonicalSale AND client_request_id<>'')" : '@canonicalSale'
  const amount = (key: string) => `(typeof(i.${key}) IN ('real','integer') AND i.${key} BETWEEN 0 AND 100000000000
    AND i.${key}=CAST(ROUND(i.${key}*10000) AS INTEGER)/10000.0)`
  const keys = ['applied_price_usd','applied_price_khr','total_usd','total_khr','product_discount_usd','product_discount_khr',
    'base_price_usd','base_price_khr','manual_discount_usd','manual_discount_khr']
  return saleMutationGuard(`(SELECT COUNT(*) FROM sale_items WHERE sale_id=${identity}) BETWEEN 1 AND 200
    AND NOT EXISTS(SELECT 1 FROM sale_items i WHERE i.sale_id=${identity} AND NOT COALESCE((
      ${keys.map(amount).join(' AND ')}
      AND (i.cost_price_usd IS NULL OR ${amount('cost_price_usd')}) AND (i.cost_price_khr IS NULL OR ${amount('cost_price_khr')})
      AND typeof(i.quantity) IN ('real','integer') AND i.quantity>0 AND i.quantity<=1.7976931348623157e308
      AND i.pricing_snapshot_json IS NOT NULL AND json_valid(i.pricing_snapshot_json)=1
      AND json_extract(i.pricing_snapshot_json,'$.version')=1
      AND (i.manual_discount_type IS NOT 'fixed' OR ${amount('manual_discount_value')})
    ),0))`,{ canonicalSale:saleId }, 3)
}

async function capturePrecisionBasket(db: ReturnType<typeof getDb>, sale: Record<string,unknown>) {
  const lines = await db.prepare('SELECT * FROM sale_items WHERE sale_id=? ORDER BY id').all<Record<string,unknown>>([Number(sale.id)])
  const captured=Number(sale.money_precision_version)===1
  if (!lines.length || lines.length>200) throw new SaleMoneyContractError('money_precision_basket_review_needed')
  let lineage:Awaited<ReturnType<typeof resolveProductMergeLineage>>={bindings:[],condition:'1=1',params:{}}
  if(captured){
    assertCanonicalSaleChildren(lines)
    lineage=await resolveProductMergeLineage(db,Number(sale.id),lines)
    validateCapturedSaleBasket(lines,sale,lineage.bindings)
    for (const key of ['subtotal_usd','discount_usd','membership_discount_usd','tax_usd','delivery_fee_usd']) canonicalMoney4(sale[key],true)
  }else if(Number(sale.money_precision_version)!==0){
    throw new SaleMoneyContractError('money_precision_invalid_snapshot')
  }else if(!await historicalEditSchemaReady(db)){
    throw new SaleMoneyContractError('historical_sale_schema_not_ready')
  }
  const header = { ...sale }; delete header.write_revision
  const headerJson = JSON.stringify(header)
  const keys = (row: Record<string,unknown>) => Object.keys(row).map(key => {
    if (!/^[a-z][a-z0-9_]*$/.test(key)) throw new SaleMoneyContractError('money_precision_invalid_snapshot')
    return key
  })
  const all=(terms:readonly string[]):string=>{
    if(!terms.length)return '1=1'
    if(terms.length===1)return terms[0]
    const middle=Math.floor(terms.length/2)
    return `(${all(terms.slice(0,middle))} AND ${all(terms.slice(middle))})`
  }
  const lineMatch = all(keys(lines[0]).map(key => `i.${key} IS json_extract(j.value,'$.${key}')`))
  // An ordinary basket (header + lines up to 500,000 bytes, the size the old code accepted) keeps the single guard it always had.
  const lineJson = JSON.stringify(lines)
  if (new TextEncoder().encode(headerJson + lineJson).byteLength <= 500_000) {
    const single = saleMutationGuard(`EXISTS(SELECT 1 FROM sales s WHERE s.id=@precisionSale AND ${all(keys(header).map(key => `s.${key} IS json_extract(@precisionHeader,'$.${key}')`))})
    AND (SELECT COUNT(*) FROM sale_items WHERE sale_id=@precisionSale)=json_array_length(@precisionLines)
    AND NOT EXISTS(SELECT 1 FROM json_each(@precisionLines) j WHERE NOT EXISTS(
      SELECT 1 FROM sale_items i WHERE i.sale_id=@precisionSale AND ${lineMatch})) AND (${lineage.condition})`,
      { precisionSale: Number(sale.id), precisionHeader: headerJson, precisionLines: lineJson,...lineage.params }, 2)
    return { lines, guard: single, guards: [single], identityBindings:lineage.bindings }
  }
  // A larger basket: the header, the line COUNT and the lineage in one statement; the lines themselves in groups. Every group's lines must
  // each equal a current row of the sale (all columns), and the count must equal the number read, so together they prove the same set as the
  // single all-lines parameter did. Each group's JSON stays under STORED_COPY_CHUNK_BYTES: a 62-line sale carries 2.6 MB of snapshots, and
  // one parameter above D1's 2,000,000-byte cap fails the whole mutation.
  const guard = saleMutationGuard(`EXISTS(SELECT 1 FROM sales s WHERE s.id=@precisionSale AND ${all(keys(header).map(key => `s.${key} IS json_extract(@precisionHeader,'$.${key}')`))})
    AND (SELECT COUNT(*) FROM sale_items WHERE sale_id=@precisionSale)=@precisionLineCount AND (${lineage.condition})`,
    { precisionSale: Number(sale.id), precisionHeader: headerJson, precisionLineCount: lines.length,...lineage.params }, 2)
  const groupGuards = chunkRowsByJsonBytes(lines).flatMap(group => [
    { sql: 'DELETE FROM sale_mutation_guards WHERE id=2', params: {} },
    saleMutationGuard(`NOT EXISTS(SELECT 1 FROM json_each(@precisionLines) j WHERE NOT EXISTS(
      SELECT 1 FROM sale_items i WHERE i.sale_id=@precisionSale AND ${lineMatch}))`, { precisionSale: Number(sale.id), precisionLines: JSON.stringify(group) }, 2),
  ])
  return { lines, guard, guards: [guard, ...groupGuards], identityBindings:lineage.bindings }
}

function precisionRecordMoney(value: Record<string,unknown>): Record<string,unknown> {
  return Object.fromEntries(['money_precision_version','calculated_total_usd','rounding_adjustment_usd','sale_status']
    .filter(key => Object.prototype.hasOwnProperty.call(value,key)).map(key => [key,value[key]]))
}

function nullableNumber(value: unknown): number | null {
  return value == null ? null : Number(value) || 0
}

function receiptKhrFromUsd(value: unknown, exchangeRate: number): number | null {
  if (value == null) return null
  return multiplyMoney4(value as number,exchangeRate)
}

function amendmentMoneyBefore(sale: Record<string, unknown>) {
  return {
    ...(sale.money_precision_version === undefined ? {} : {
      money_precision_version: Number(sale.money_precision_version) as 0 | 1,
      calculated_total_usd: sale.calculated_total_usd == null ? null : Number(sale.calculated_total_usd),
      rounding_adjustment_usd: Number(sale.rounding_adjustment_usd),
    }),
    exchange_rate: nullableNumber(sale.exchange_rate),
    updated_at: sale.updated_at == null ? null : String(sale.updated_at),
    subtotal_usd: Number(sale.subtotal_usd) || 0,
    subtotal_khr: nullableNumber(sale.subtotal_khr),
    total_usd: Number(sale.total_usd) || 0,
    total_khr: nullableNumber(sale.total_khr),
    change_usd: Number(sale.change_usd) || 0,
    change_khr: nullableNumber(sale.change_khr),
    change_is_actual: Number(sale.change_is_actual) === 1 ? 1 : 0,
    change_exchange_rate: nullableNumber(sale.change_exchange_rate),
    discount_khr: nullableNumber(sale.discount_khr),
    tax_khr: nullableNumber(sale.tax_khr),
    delivery_fee_khr: nullableNumber(sale.delivery_fee_khr),
    membership_discount_khr: nullableNumber(sale.membership_discount_khr),
  }
}

function reviewSaleHeaderQuote(body:Record<string,unknown>,sale:Record<string,unknown>,after:Record<string,unknown>,settings:Awaited<ReturnType<typeof readAmendmentMoneySettings>>,taxUsd:number,
  overrides:Parameters<typeof quoteSaleMutationHeader>[3]={}) {
  const quote=quoteSaleMutationHeader(sale,Number(after.subtotal_usd),{tax_enabled:settings.taxEnabledRaw,tax_rate:settings.taxRateRaw},overrides)
  if(quote.tax_usd!==taxUsd||(['subtotal_usd','exchange_rate','calculated_total_usd','rounding_adjustment_usd','total_usd','total_khr'] as const).some(key=>quote[key]!==after[key]))
    throw new Error('Exact header quote disagrees with the guarded mutation plan')
  return compareSaleHeaderQuote(body.expected_header_quote,quote)==='match'?null:{error:'Review the exact sale total before saving.',code:'sale_header_quote_conflict',header_quote:quote,proven_uncommitted:true}
}

function amendmentMoneyAfter(
  sale: Record<string, unknown>,
  money: { subtotalUsd: number; subtotalKhr: number; totalUsd: number; totalKhr: number; changeUsd: number; changeKhr: number; moneyPrecisionVersion?: 1; calculatedTotalUsd?: number; roundingAdjustmentUsd?: number },
  exchangeRate: number,
  stamp: string,
  taxUsd: number,
  deliveryFeeUsd: number,
) {
  return {
    ...(money.moneyPrecisionVersion === 1 ? {
      money_precision_version: Number(sale.money_precision_version)===0?0 as const:1 as const,
      calculated_total_usd: money.calculatedTotalUsd!,
      rounding_adjustment_usd: money.roundingAdjustmentUsd!,
    } : sale.money_precision_version === undefined ? {} : {
      money_precision_version: Number(sale.money_precision_version) as 0 | 1,
      calculated_total_usd: sale.calculated_total_usd == null ? null : Number(sale.calculated_total_usd),
      rounding_adjustment_usd: Number(sale.rounding_adjustment_usd),
    }),
    exchange_rate: exchangeRate,
    updated_at: stamp,
    subtotal_usd: money.subtotalUsd,
    subtotal_khr: Number(sale.money_precision_version)===0&&money.subtotalUsd===sale.subtotal_usd?sale.subtotal_khr as number:money.subtotalKhr,
    total_usd: money.totalUsd,
    total_khr: money.totalKhr,
    change_usd: Number(sale.change_is_actual) === 1 ? Number(sale.change_usd) || 0 : money.changeUsd,
    change_khr: Number(sale.change_is_actual) === 1 ? nullableNumber(sale.change_khr) : money.changeKhr,
    change_is_actual: Number(sale.change_is_actual) === 1 ? 1 : 0,
    change_exchange_rate: Number(sale.change_is_actual) === 1 ? nullableNumber(sale.change_exchange_rate) : null,
    discount_khr: Number(sale.money_precision_version)===0?nullableNumber(sale.discount_khr):receiptKhrFromUsd(sale.discount_usd, exchangeRate),
    tax_khr: Number(sale.money_precision_version)===0&&taxUsd===sale.tax_usd?nullableNumber(sale.tax_khr):receiptKhrFromUsd(taxUsd, exchangeRate),
    delivery_fee_khr: Number(sale.money_precision_version)===0&&deliveryFeeUsd===sale.delivery_fee_usd?nullableNumber(sale.delivery_fee_khr):receiptKhrFromUsd(deliveryFeeUsd, exchangeRate),
    membership_discount_khr: Number(sale.money_precision_version)===0?nullableNumber(sale.membership_discount_khr):receiptKhrFromUsd(sale.membership_discount_usd, exchangeRate),
  }
}

/** A receipt's before and after images. Their `lines` carry every line's pricing snapshot, each embedding the whole pool, and both images sit
 * in ONE row with the stored response, so they are packed TOGETHER (pools written once per image) when their combined raw size passes
 * PACK_IMAGES_ABOVE_BYTES, which keeps the whole row under 1.9 MB; below it both keep the exact text they always had. The pack is lossless and
 * nothing reads these columns back as lines. */
function packedReceiptImagesJson(before: unknown, after: unknown): { before: string; after: string } {
  const plainBefore = JSON.stringify(before), plainAfter = JSON.stringify(after)
  if (utf8Bytes(plainBefore) + utf8Bytes(plainAfter) <= PACK_IMAGES_ABOVE_BYTES) return { before: plainBefore, after: plainAfter }
  const pack = (image: unknown, plain: string): string => {
    const lines = (image as { lines?: unknown } | null)?.lines
    if (!Array.isArray(lines)) return plain
    const packed = packSnapshotField(lines as Record<string, unknown>[], 'pricing_snapshot_json', newPackTable())
    const packs = packsOf(packed.table)
    return packs ? JSON.stringify({ ...(image as object), lines: packed.rows, pricing_packs: packs }) : plain
  }
  return { before: pack(before, plainBefore), after: pack(after, plainAfter) }
}

/** The undo payload of an added-items action: the line images before and after (every snapshot of the basket) and the added lines. */
function packedAddItemsReversalJson(reversal: { lineMoneyBefore?: Record<string, unknown>[]; lineMoneyAfter?: Record<string, unknown>[]; lines: Record<string, unknown>[] } & Record<string, unknown>): string {
  const plain = JSON.stringify(reversal)
  if (utf8Bytes(plain) <= PACK_ABOVE_BYTES) return plain
  const table = newPackTable()
  const packed = {
    ...reversal,
    ...(reversal.lineMoneyBefore ? { lineMoneyBefore: packSnapshotField(reversal.lineMoneyBefore, 'pricing_snapshot_json', table).rows } : {}),
    ...(reversal.lineMoneyAfter ? { lineMoneyAfter: packSnapshotField(reversal.lineMoneyAfter, 'pricing_snapshot_json', table).rows } : {}),
    lines: packSnapshotField(reversal.lines, 'pricingSnapshotJson', table).rows,
  }
  const packs = packsOf(table)
  return packs ? JSON.stringify({ ...packed, pricing_packs: packs }) : plain
}

function saleMutationReceiptStatement(input: {
  operationId: string
  actorId: number
  saleId: number
  kind: 'add_items' | 'amendment'
  requestId: string
  requestDigest: string
  requestJson: string
  before: unknown
  after: unknown
  response: Record<string, unknown>
  stamp: string
  identityBindings: readonly import('../lib/saleItemPricing').CapturedProductIdentityBinding[]
  canonicalAvailable?:boolean
}): StatementList[number] {
  const receiptImages = packedReceiptImagesJson(input.before, input.after)
  return {
    sql: `INSERT INTO sale_mutation_receipts(
            id,actor_id,sale_id,mutation_kind,request_id,request_digest,request_json,
            before_json,after_json,response_json,generation,sale_revision,updated_at
          ) VALUES(
            @operation,@actor,@saleId,@kind,@request,@digest,@requestJson,
            @beforeJson,@afterJson,${input.canonicalAvailable===false?"json_set(@responseJson,'$.canonical_receipt_available',json('false'))":canonicalMutationResponseSql('@responseJson')},0,
            COALESCE((SELECT revision FROM sale_write_revisions WHERE sale_id=@saleId),0),@stamp
          )`,
    params: {
      operation: input.operationId,
      actor: input.actorId,
      saleId: input.saleId,
      kind: input.kind,
      request: input.requestId,
      digest: input.requestDigest,
      requestJson: input.requestJson,
      beforeJson: receiptImages.before,
      afterJson: receiptImages.after,
      responseJson: JSON.stringify(input.response),
      validatedIdentityBindings:JSON.stringify(input.identityBindings),
      stamp: input.stamp,
    },
  }
}

function amendmentSettingsGuard(settings: Awaited<ReturnType<typeof readAmendmentMoneySettings>>): StatementList[number] {
  return saleMutationGuard(`
    COALESCE((SELECT value FROM settings WHERE key='exchange_rate'),'')=@exchangeRate
    AND COALESCE((SELECT value FROM settings WHERE key='change_exchange_rate'),'')=@changeRate
    AND COALESCE((SELECT value FROM settings WHERE key=@taxEnabledKey),'')=@taxEnabled
    AND COALESCE((SELECT value FROM settings WHERE key=@taxRateKey),'')=@taxRate
  `, {
    exchangeRate: settings.exchangeRateRaw ?? '',
    changeRate: settings.changeExchangeRateRaw ?? '',
    taxEnabledKey: TAX_ENABLED_SETTING_KEY,
    taxEnabled: settings.taxEnabledRaw ?? '',
    taxRateKey: TAX_RATE_SETTING_KEY,
    taxRate: settings.taxRateRaw ?? '',
  })
}

type AmendmentContext = Context<{ Bindings: Env; Variables: { user: SessionUser } }>

/**
 * The three settings every amendment's money depends on, read in ONE query.
 *
 * `change_exchange_rate` is Part 534's; `tax_enabled` + `tax_rate` are the
 * owner's tax switch (2026-09-04). Reading them together means a single path
 * decides tax for additions, line changes and fee corrections alike -- three
 * separate reads is how the three paths later disagree about whether tax moved.
 */
async function readAmendmentMoneySettings(db: ReturnType<typeof getDb>): Promise<{
  exchangeRate: number
  exchangeRateRaw: string | undefined
  changeExchangeRate: string | undefined
  changeExchangeRateRaw: string | undefined
  taxEnabledRaw: string | undefined
  taxRateRaw: string | undefined
  tax: TaxSettings
}> {
  // Bound, not interpolated. These three are module constants today, but a key
  // name spliced into SQL is a shape that stops being safe the moment someone
  // makes one configurable, and this file should not be the place that teaches
  // that habit.
  const rows = await db.prepare(
    'SELECT key, value FROM settings WHERE key IN (?, ?, ?, ?)',
  ).all<{ key: string; value: string }>(['exchange_rate', 'change_exchange_rate', TAX_ENABLED_SETTING_KEY, TAX_RATE_SETTING_KEY])
  const map = Object.fromEntries(rows.map((row) => [row.key, row.value]))
  return {
    exchangeRate: Number(map.exchange_rate) > 0 ? Number(map.exchange_rate) : 4100,
    exchangeRateRaw: map.exchange_rate,
    changeExchangeRate: map.change_exchange_rate,
    changeExchangeRateRaw: map.change_exchange_rate,
    taxEnabledRaw: map[TAX_ENABLED_SETTING_KEY],
    taxRateRaw: map[TAX_RATE_SETTING_KEY],
    tax: resolveTaxSettings(map[TAX_ENABLED_SETTING_KEY], map[TAX_RATE_SETTING_KEY], 1),
  }
}

/**
 * Tax for one amendment: the outcome to report, the override the totals need,
 * and the statement (if any) that writes it back.
 *
 * The write is emitted ONLY when the amount actually moves, so a delivery-fee
 * correction -- which changes no line and therefore no taxable base -- does not
 * rewrite `tax_usd` with the value it already holds. Every non-recomputing case
 * still reports its reason, because "your tax line did not move, and here is
 * why" is information a shop needs at closing rather than a silence.
 */
function planAmendedTax(input: {
  saleId: number
  sale: AmendableSaleRow
  settings: TaxSettings
  subtotalBeforeUsd: number
  subtotalAfterUsd: number
  exchangeRate: number
}): { outcome: AmendedTaxResult; taxUsdOverride: number | null; statements: StatementList } {
  const outcome = resolveAmendedTaxUsd({
    moneyPrecisionVersion: 1,
    sale: input.sale,
    taxableBaseBeforeUsd: taxableBaseUsd(input.sale, input.subtotalBeforeUsd, 1),
    taxableBaseAfterUsd: taxableBaseUsd(input.sale, input.subtotalAfterUsd, 1),
    settings: input.settings,
  })
  const storedTax = Number(input.sale.tax_usd) || 0
  const moved = outcome.recomputed && outcome.taxUsd !== storedTax
  return {
    outcome,
    taxUsdOverride: outcome.recomputed ? outcome.taxUsd : null,
    statements: moved ? [saleTaxUpdateStatement(input.saleId, outcome.taxUsd, input.exchangeRate, 1)] : [],
  }
}

/**
 * One audit row per amendment, on top of the ledger entry.
 *
 * Not a duplicate of the ledger: `sale_amendments` is the SALE's history, read
 * on that sale's own screen; `audit` is the SYSTEM's history, read by whoever
 * is asking what a given user did last Tuesday. Both are wanted, and the same
 * pairing already exists for POST /:id/items.
 */
const AMENDMENT_KINDS_THAT_MOVE_COURIER_ROWS = new Set(['delivery_added', 'delivery_actual_cost_changed'])

async function auditAmendment(
  c: AmendmentContext,
  user: SessionUser | undefined,
  saleId: number,
  sale: { receipt_number?: unknown; sale_status?: unknown },
  details: Record<string, unknown>,
): Promise<void> {
  // P4-4a: every caller `await`s auditAmendment() only to build its response
  // afterward from the mutation's own committed receipt (committedMutationResponse)
  // or from the mutationStamp it already computed in JS -- neither reads this
  // audit row, so it can run alongside the cache bumps below instead of being
  // its own separate round trip on the request's critical path. The cache bump is NOT deferred: it is awaited first (W3 Slice A).
  // I2-1: a sale moves stock only -- 'stock', not the catalog version.
  await bumpVersions(c.env, ['stock', 'sales'])
  c.executionCtx.waitUntil(Promise.all([
    audit(c.env, user?.id ?? null, actorSnapshot(user), 'update', 'sale', saleId, {
      action: 'amend',
      receipt_number: sale.receipt_number ?? null,
      sale_status: sale.sale_status ?? null,
      ...details,
    }),
    // These amendments set or change the courier cost the Expenses list shows through the sale; that page no
    // longer reloads on a sales push, so it hears about them on the fees channel.
    ...(AMENDMENT_KINDS_THAT_MOVE_COURIER_ROWS.has(String(details.kind)) ? [broadcast(c.env, 'fees', { action: 'update' })] : []),
  ]))
}

/**
 * What a sale still owes once a line change moved its total: the kernel's one
 * definition of paid (zero when the recorded tender covers the new total to
 * within half a cent, otherwise the exact shortfall), on the sale's own money
 * basis, in cents. Money that cannot be read owes the whole total.
 */
function outstandingAfterLineChangeUsd(sale: RecordedSaleMoney, totalUsd: number, exchangeRate: number): number {
  try {
    return round2(recordedSaleOutstandingUsd({ ...sale, total_usd: totalUsd, exchange_rate: exchangeRate }))
  } catch {
    return round2(Math.max(0, Number(totalUsd) || 0))
  }
}

function buildAmendmentResponsePayload(
  input: {
    saleId: number
    sale: RecordedSaleMoney & { receipt_number?: unknown }
    money: { totalUsd: number; totalKhr: number; subtotalUsd: number }
    exchangeRate: number
    stockMoved: boolean
    unitsMoved: number
    stockSkipped: boolean
    tax: AmendedTaxResult
    /** Set only when the change moved the sale between Completed and Not Paid. */
    statusAfter?: string | null
  },
  updatedAt: string | null,
): Record<string, unknown> {
  return {
    id: input.saleId,
    // DECISION 6: an amended sale keeps its ORIGINAL receipt number, and a
    // reprint is a reprint -- settled by the owner on 2026-09-04. One sale,
    // one number, so no revenue report can count it twice.
    receiptNumber: input.sale.receipt_number ?? null,
    ...(input.statusAfter ? { saleStatus: input.statusAfter } : {}),
    subtotalUsd: input.money.subtotalUsd,
    totalUsd: input.money.totalUsd,
    totalKhr: input.money.totalKhr,
    outstandingUsd: outstandingAfterLineChangeUsd(input.sale, input.money.totalUsd, input.exchangeRate),
    stockMoved: input.stockMoved,
    unitsMoved: input.unitsMoved,
    stockSkipped: input.stockSkipped,
    // Tax, reported rather than left to be inferred. `taxRecomputed: false`
    // with a reason is the interesting case: a shop that sees its total move
    // while the tax line stands still deserves to be told why on the screen,
    // not to discover it at closing. Reasons are in lib/saleAmendments.ts's
    // DECISION 4a; 'no_tax_on_sale' simply means this sale never had tax, so
    // there is no tax row to show at all.
    taxUsd: input.tax.taxUsd,
    taxRecomputed: input.tax.recomputed,
    taxReason: input.tax.reason,
    // Both discounts genuinely are frozen: absolute amounts with no stored
    // rate, and changing one is a money decision rather than a correction.
    discountFrozen: true,
    exchangeRate: input.exchangeRate,
    updated_at: updatedAt,
  }
}

type SaleRow = {
  id: number
  branch_id: number | null
  customer_id: number | null
  cashier_id: number | null
  cashier_name: string | null
  customer_name: string | null
  customer_phone: string | null
  branch_name: string | null
  payment_method: string | null
  notes: string | null
  sale_status: string | null
  created_at: string
  discount_usd: number | null
  discount_khr: number | null
  membership_discount_usd: number | null
  membership_discount_khr: number | null
  total_usd: number | null
  total_khr: number | null
  [key: string]: unknown
}

// Shared search-clause builder for GET / and GET /stats below -- both
// used to build their own near-identical copy of this block by hand,
// which is exactly the kind of drift risk this file's own comments
// elsewhere warn about: GET /stats computing a *different* set of
// matching sales than GET / for the same query string would silently
// under- or over-count revenue relative to what the list view actually
// shows, with no error to signal the mismatch. One function, called by
// both routes, makes that impossible instead of relying on remembering
// to edit two places identically.
//
// Search now supports the same comma-separated OR/AND-groups syntax the
// product catalog search does (tokenizeSearchTermGroups: comma splits
// GROUPS, a space inside a group is ordinary word-spacing, not a group
// boundary) instead of the old flat "every space-split word must match,
// no grouping" version -- e.g. "RCP-1234, jane" now means "receipt
// RCP-1234 OR customer jane" rather than requiring both fragments on the
// same sale. No searchMode UI toggle exists on the Sales page yet (see
// Products.tsx's SearchModeToggle for that pattern) so this defaults to
// 'AND' -- matching Products' own default -- but still reads an optional
// searchMode query param so a future toggle can wire straight in without
// another backend change; flagged as a real, not-yet-built follow-up in
// progress.md rather than guessed at without a UI to drive it.
//
// Columns searched: every column the old flat version already covered
// (receipt_number, cashier_name, customer_name, customer_phone,
// branch_name, payment_method, notes, membership_number via the existing
// customers join, and sale_items.product_name) PLUS the real gap this
// session closes -- sale_items.sku (a real column that existed all along
// but was never actually searched) and, via a join from sale_items back
// to products on product_id, barcode and brand (neither sale_items nor
// return_items stores those directly -- they're snapshotted onto the
// products table, not copied onto the line-item row at sale time), PLUS
// s.legacy_receipt_number (migration 0107) so a sale whose old-system
// `NNNNNN@YYYY-MM-DD` label was rewritten to the business format is still
// findable by the number printed on the customer's old paper receipt.
// Deliberately still a LIKE scan, not FTS5 -- see buildLikeAliasClause's
// own comment in lib/searchMatch.ts for why that's a considered choice
// for this table, not an oversight.
// Space-joined concatenation as a balanced tree: D1 parses with expression depth 100 and
// a 21-term left chain of || under the report's nested filters used up most of it.
function concatBalanced(parts: readonly string[]): string {
  if (parts.length === 1) return parts[0]
  const middle = Math.ceil(parts.length / 2)
  return `(${concatBalanced(parts.slice(0, middle))} || ' ' || ${concatBalanced(parts.slice(middle))})`
}

/** `id=` of GET /api/sales and GET /api/sales/stats: comma-separated, each as a Number, a value that is not a finite number is skipped. */
function parseSaleIdFilter(raw: unknown): number[] {
  return String(raw ?? '').split(',').map((v) => v.trim()).filter(Boolean).map((v) => Number(v)).filter((v) => Number.isFinite(v))
}
/** The one id filter both endpoints apply (the list and its totals must describe the same sales). */
function pushSaleIdFilter(where: string[], params: Record<string, unknown>, ids: number[]): void {
  if (ids.length === 1) {
    where.push('s.id = @saleId')
    params.saleId = ids[0]
  } else if (ids.length > 1) {
    const keys = ids.map((id, index) => {
      const key = `saleId${index}`
      params[key] = id
      return `@${key}`
    })
    where.push(`s.id IN (${keys.join(', ')})`)
  }
}

/**
 * `productsOnce`: which of two forms finds the lines; both find the same sales. The plain form reads the product of each line it looks at, so it costs what the sales it meets
 * cost: right where a date, a status or a page that fills quickly bounds them. Over every sale that is one product for every line ever sold; there the other form reads the
 * products that hold a word once (a pass over the product table a word) and the lines alone. More than three words: the passes would cost more than they save.
 */
const SEARCH_PRODUCTS_ONCE_WORDS = 3
/** How far back the first try of a search over every sale looks, for each page of the list. */
const SALES_SEARCH_NEAR_DAYS = 14
/** Later pages do not try the last weeks: they would read months of sales for a page that is seldom among them. */
const SALES_SEARCH_NEAR_PAGES = 4
const searchReadsProductsOnce = (groups: readonly (readonly string[])[]): boolean => groups.reduce((sum, words) => sum + words.length, 0) <= SEARCH_PRODUCTS_ONCE_WORDS
function buildSalesSearchWhere(query: Record<string, string>, params: Record<string, unknown>, access: PhoneSearchAccess, productsOnce = false): string | undefined {
  const raw = query.search || query.q || ''
  const groups = tokenizeSearchTermGroups(raw)
  if (!groups.length) return undefined
  // A whole number, in any form, also matches the customer's phone by equality (lib/phoneSearchGuard.ts).
  const probe = phoneProbeOf(raw)
  const mode = String(query.searchMode || query.search_mode || 'AND').toUpperCase() === 'OR' ? 'OR' : 'AND'

  // Keep one shallow haystack per row context. Passing every raw column to
  // buildLikeAliasClause with its default normalization repeats the full
  // ~70-REPLACE diacritic expression for every column and every word. At
  // production history size D1 rejected even an ordinary product-name
  // search with `SQLITE_TOOBIG` before it could return a row. Query words
  // are already normalized/tokenized above; punctuation variants still
  // work because each normalized word is searched independently. Product
  // name/brand also include their write-time-normalized catalog columns.
  // s.search_normalized (migration 0082) is the write-time diacritic-folded
  // form of the sale's own text fields; it is PREPENDED to the unchanged raw
  // concatenation, not substituted for it. So a folded query ("jose") matches
  // a stored "José" via the blob, while a row without a blob yet (historical
  // import rows, which the importer does not populate) still searches exactly
  // as before through the raw columns -- additive, never a regression. See the
  // migration's own comment for why there is no data backfill.
  const flatHaystack = concatBalanced([
    "COALESCE(s.search_normalized, '')", "COALESCE(s.receipt_number, '')", "COALESCE(s.legacy_receipt_number, '')",
    "COALESCE(s.cashier_name, '')", "COALESCE(s.customer_name, '')", "COALESCE(s.customer_phone, '')",
    "COALESCE(s.branch_name, '')", "COALESCE(s.payment_method, '')", "COALESCE(s.notes, '')",
    "COALESCE(c.membership_number, '')",
    // A sale keeps the customer's name and phone it was made with; the present ones find it through the link.
    "COALESCE(c.name, '')", "COALESCE(c.phone, '')",
  ])
  // A digit word of an account without the grant reads the customer's name and phone as stored (a customer is found by part of their number)
  // and every other column through the projection's own rule (restrictedColumnSql): a note, cashier or branch that is itself a number
  // shows masked, so it reads as empty here. The haystack is computed once per row (restrictedSearchScope) and the words read it as RESTRICTED_HAYSTACK.
  const flatHaystackWithoutPhones = concatBalanced([
    ...restrictedHaystackParts(['s.receipt_number', 's.legacy_receipt_number', 's.cashier_name', 's.branch_name', 's.payment_method', 's.notes', 'c.membership_number']),
    customerNameLookupSql('s.customer_name'), customerPhoneLookupSql('s.customer_phone'),
    customerNameLookupSql('c.name'), customerPhoneLookupSql('c.phone'),
  ])
  let usesRestrictedHaystack = false
  const lineParts = ["COALESCE(sis.product_name, '')", "COALESCE(sis.sku, '')"]
  const productParts = ["COALESCE(sip.barcode, '')", "COALESCE(sip.brand, '')", "COALESCE(sip.name_normalized, '')", "COALESCE(sip.brand_compact, '')"]
  // A line is found by its own texts or by its product's. A word never holds a space, so a match never runs from one text into the next: the two halves find what the joined text finds.
  const lineText = concatBalanced(lineParts), productText = concatBalanced(productParts), joinedText = concatBalanced([...lineParts, ...productParts])
  const byProductsOnce = productsOnce && searchReadsProductsOnce(groups)
  const lineClause = (word: string, keyBase: string): string => !byProductsOnce ? boundSearchClause(word, [joinedText], keyBase) : boundSearchClause(word, ['ITEM_TEXT'], keyBase)
    .replace(/lower\(COALESCE\(ITEM_TEXT, ''\)\) LIKE @\w+|instr\(lower\(COALESCE\(ITEM_TEXT, ''\)\), @\w+\) > 0/g, (test) =>
      `(${test.replace('ITEM_TEXT', lineText)} OR sis.product_id IN (SELECT sip.id FROM products sip WHERE ${test.replace('ITEM_TEXT', productText)}))`)

  const searchBindings = new Map<string, string>()
  const boundSearchClause = (word: string, haystacks: readonly string[], keyBase: string): string => {
    const wordParams: Record<string, unknown> = {}
    const clause = buildLikeAliasClause(word, haystacks, wordParams, keyBase, true)
    return clause.replace(/@(\w+)/g, (_match, key: string) => {
      const value = wordParams[key] as string
      let sharedKey = searchBindings.get(value)
      if (sharedKey === undefined) {
        sharedKey = key
        searchBindings.set(value, sharedKey)
        params[sharedKey] = value
      }
      return `@${sharedKey}`
    })
  }

  let groupIndex = 0
  const groupClauses = groups.map((words) => {
    let wordIndex = 0
    const wordClauses = words.map((word) => {
      const keyBase = `srch${groupIndex}_${wordIndex}`
      wordIndex += 1
      const restricted = !access.fullPhone && hasDigit(word)
      if (restricted) usesRestrictedHaystack = true
      const flatClause = boundSearchClause(word, restricted ? restrictedWordHaystacks(word, RESTRICTED_HAYSTACK) : [flatHaystack], `${keyBase}_f`)
      const itemClause = lineClause(word, `${keyBase}_i`)
      return `(${flatClause} OR EXISTS (
        SELECT 1 FROM sale_items sis${byProductsOnce ? '' : '\n        LEFT JOIN products sip ON sip.id = sis.product_id'}
        WHERE sis.sale_id = s.id AND ${itemClause}
      ))`
    })
    groupIndex += 1
    return wordClauses.length > 1 ? `(${wordClauses.join(' AND ')})` : wordClauses[0]
  })
  const joiner = mode === 'OR' ? ' OR ' : ' AND '
  const joined = groupClauses.length > 1 ? groupClauses.map((c) => `(${c})`).join(joiner) : groupClauses[0]
  // The caller adds its own conditions with AND, which would hold for the last word alone.
  const combined = groupClauses.length > 1 && mode === 'OR' ? `(${joined})` : joined
  const searched = usesRestrictedHaystack ? restrictedSearchScope(combined, flatHaystackWithoutPhones) : combined
  if (probe.kind !== 'full') return searched
  const [onSale, present] = ['s.customer_phone', 'c.phone'].map((column) => fullPhoneColumnClause(`COALESCE(${column}, '')`, probe, 'salesPhoneDigits'))
  Object.assign(params, onSale.params)
  return `(${searched} OR ${onSale.sql} OR ${present.sql})`
}

// GET /api/sales -- the real list/history/receipt-lookup endpoint (there is
// no separate GET /api/sales/:id in the actual app; a receipt is one row
// out of this same list, matched by search). The original does this with a
// single Postgres query using STRING_AGG / json_agg / json_build_object /
// a ::json cast -- none of which exist in SQLite. Ported as: one filtered
// query for the matching sales, then two follow-up queries (sale_items,
// a refund rollup from returns) grouped in JS, matching the app-side-join
// style already used throughout this migration.
app.get('/', async (c) => {
  const query = c.req.query()
  const user = c.get('user')
  // Listing/browsing sale history is the Sales page's own core feature
  // (gated on 'sales' in the frontend) -- a POS-only cashier shouldn't be
  // able to pull the full transaction history via direct API access either.
  // canReadSales admits a 'view' grant (read-only); writes below stay strict.
  if (!canReadSales(user)) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const clockError = localRangeClockError(query.startTime, query.endTime)
  if (clockError) return c.json({ code: 'invalid_time_range', error: clockError }, 400)
  const db = getDb(c.env)

  const where: string[] = ['1=1']
  const params: Record<string, unknown> = {}

  if (query.startDate) { where.push(localDateAtOrAfter('s.created_at')); params.startDate = query.startDate }
  if (query.endDate) { where.push(localDateAtOrBefore('s.created_at')); params.endDate = query.endDate }
  appendLocalTimeRange(query, where, params, 's.created_at')
  // A cashier saved under a number shows masked, so an account without the grant filters on it as empty (restrictedColumnSql).
  if (query.cashier) { where.push(`${phoneSearchAccessOf(user).fullPhone ? 's.cashier_name' : restrictedColumnSql('s.cashier_name')} LIKE @cashier`); params.cashier = `%${query.cashier}%` }
  // Exact-id lookup -- there's still no separate GET /:id route (see this
  // file's own comment above), but a caller that already has a specific
  // sale id (e.g. the Fees form re-displaying an already-attached
  // sale_id on edit) needs a way to fetch that one row without it being
  // findable through the free-text `search` clause, which never matched
  // s.id at all. Comma-separated for parity with the other exact-match
  // filters below (userId, status).
  if (query.id) pushSaleIdFilter(where, params, parseSaleIdFilter(query.id))
  if (query.userId) {
    // The shared administrator rule (lib/permissions.ts): admin role code or
    // an effective all grant. This used to be an inline copy keyed on the
    // literal username 'admin' (FX-sec: a name is not a credential).
    const isAdmin = isAdminControlUser(user)
    if (!isAdmin) return c.json({ error: 'Administrator access required for cashier user filters.' }, 403)
    const userIds = String(query.userId).split(',').map((v) => v.trim()).filter(Boolean)
    if (userIds.length === 1) {
      where.push('s.cashier_id = @userId')
      params.userId = Number(userIds[0]) || userIds[0]
    } else if (userIds.length > 1) {
      const keys = userIds.map((id, index) => {
        const key = `userId${index}`
        params[key] = Number(id) || id
        return `@${key}`
      })
      where.push(`s.cashier_id IN (${keys.join(', ')})`)
    }
  }
  if (query.branchId) {
    where.push('(s.branch_id = @branchId OR EXISTS (SELECT 1 FROM sale_items sif WHERE sif.sale_id = s.id AND sif.branch_id = @branchId))')
    params.branchId = query.branchId
  }
  if (query.status) {
    const clause = saleStatusFilterClause(String(query.status), params)
    if (clause) where.push(clause)
  }

  const everySale = where.length === 1
  const baseParams = { ...params }
  const searchClause = buildSalesSearchWhere(query, params, phoneSearchAccessOf(user))
  if (searchClause) where.push(searchClause)
  // The export walks the whole filtered list by id, so a sale made or changed while it reads cannot push another between two steps.
  const byId = query.afterId !== undefined
  if (byId) { where.push('s.id > @afterId'); params.afterId = Number.parseInt(String(query.afterId), 10) || 0 }
  const walkTable = byId && walksByIdThroughTable(query.startDate, query.endDate)

  const limit = Math.max(1, Math.min(Number.parseInt(String(query.limit || '100'), 10) || 100, 200))
  const page = Math.max(1, Number.parseInt(String(query.page || '1'), 10) || 1)
  const offset = (page - 1) * limit
  params.limit = limit
  params.offset = offset

  const sortExpressions: Record<string, string> = {
    date: 's.created_at',
    total: 'COALESCE(s.total_usd, 0)',
    customer: "COALESCE(s.customer_name, '') COLLATE NOCASE",
    cashier: "COALESCE(s.cashier_name, '') COLLATE NOCASE",
    status: "COALESCE(s.sale_status, '') COLLATE NOCASE",
    receipt: "COALESCE(s.receipt_number, '') COLLATE NOCASE",
  }
  const sortExpression = sortExpressions[String(query.sortBy || 'date')] || sortExpressions.date
  const sortDirection = String(query.sortDir || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC'
  const orderSql = byId ? 's.id ASC' : `${sortExpression} ${sortDirection}, s.id ${sortDirection}`

  const cacheVersion = await getSalesReadCacheVersion(c.env)
  const payload = await cachedPhoneJson(c.req.raw, c.executionCtx, user, cacheVersion, SALES_READ_CACHE_TTL_SECONDS, async () => {

    const readPage = (conditions: readonly string[], values: Record<string, unknown>) => db.prepare(`
      SELECT s.*,
        CASE WHEN COALESCE(c.is_anonymous,0)=1 THEN NULL ELSE c.membership_number END AS customer_membership_number,
        COALESCE(c.is_anonymous,0) AS customer_is_anonymous,
        CASE WHEN c.id IS NULL OR COALESCE(c.is_anonymous,0)=1 THEN NULL ELSE COALESCE(c.phone,'') END AS customer_present_phone,
        CASE WHEN c.id IS NULL OR COALESCE(c.is_anonymous,0)=1 THEN NULL ELSE COALESCE(c.address,'') END AS customer_present_address,
        dc.name AS linked_driver_name, dc.phone AS linked_driver_phone,
        CASE WHEN COALESCE(s.sale_status,'completed')='awaiting_payment'
          AND COALESCE((
            SELECT CASE WHEN a.action IN ('update','sale_payment_correction_opened') THEN 1 ELSE 0 END
            FROM audit_logs a
            WHERE (a.entity='sale' OR a.table_name='sale')
              AND CAST(COALESCE(a.entity_id,a.record_id) AS TEXT)=CAST(s.id AS TEXT)
              AND (
                a.action='sale_settlement'
                OR a.action='sale_payment_correction_opened'
                OR (
                  a.action='update'
                  AND json_valid(a.details)=1
                  AND json_extract(a.details,'$.newStatus')='awaiting_payment'
                  AND json_extract(a.details,'$.oldStatus') IN ('completed','awaiting_delivery')
                )
              )
            ORDER BY a.id DESC LIMIT 1
          ),0)=1 THEN 1 ELSE 0 END AS payment_correction_allowed
      FROM sales s${walkTable ? ' NOT INDEXED' : ''}
      LEFT JOIN customers c ON c.id = s.customer_id
      LEFT JOIN delivery_contacts dc ON dc.id = s.delivery_contact_id AND COALESCE(s.is_delivery, 0) <> 0
      WHERE ${conditions.join(' AND ')}
      ORDER BY ${orderSql}
      LIMIT @limit OFFSET @offset
    `).all<SaleRow>(values)
    // A search over every sale, newest first: a page that the last weeks fill is the page, for nothing newer is left out of it. Any day would do as the edge; it only decides the cost.
    const readSearchOfEverySale = async (): Promise<SaleRow[]> => {
      if ((sortExpression === sortExpressions.date && sortDirection === 'ASC') || !searchReadsProductsOnce(tokenizeSearchTermGroups(query.search || query.q || ''))) return readPage(where, params)
      if (sortExpression === sortExpressions.date && page <= SALES_SEARCH_NEAR_PAGES) {
        const near = await readPage([...where, "s.created_at > datetime((SELECT MAX(created_at) FROM sales), @searchNear)"], { ...params, searchNear: `-${page * SALES_SEARCH_NEAR_DAYS} days` })
        if (near.length === limit) return near
        // Common words fill the page after a few more weeks, and the plain form stops there; a pass over every product would cost more.
        if (near.length >= (page === 1 ? limit / 4 : 1)) return readPage(where, params)
      }
      const values: Record<string, unknown> = { ...baseParams, limit, offset }
      return readPage(['1=1', String(buildSalesSearchWhere(query, values, phoneSearchAccessOf(user), true))], values)
    }
    const sales = searchClause && everySale && !byId ? await readSearchOfEverySale() : await readPage(where, params)

    if (sales.length === 0) return []

  // `limit` above allows up to 500 sales, and D1 refuses a statement with
  // more than 100 bound parameters -- the Sales page's own list read was
  // one `?limit=101` away from the same crash GET /api/products hit.
    const saleIds = sales.map((s) => s.id)

    // itemRows, refundRows and recordsBySale are three independent read
    // chains off the same saleIds -- none reads a value the others produce
    // -- so they fan out with Promise.all instead of running one after
    // another. Each keeps its own chunking (selectInChunks/chunkForBinding)
    // exactly as before; only the sequencing between the three changed.
    const [itemsBySale, refundsBySale, recordsBySale] = await Promise.all([
      (async () => {
        const itemRows = await selectInChunks(saleIds, 0, (chunk) => db.prepare(`
      SELECT si.*, ${branchHistoryNameSql('CASE WHEN si.branch_id IS ss.branch_id THEN ss.branch_name END', 'b.name')} AS branch_name, p.barcode AS barcode, p.category AS category,
        p.unit AS unit, p.supplier AS supplier,
        -- A single received date is factual only for an explicit lot or a
        -- fully allocated single-lot line. Keep multi-lot lines unsummarized;
        -- lot_allocation_count below remains their separate UI indicator.
        COALESCE(pb.received_at, (
          SELECT CASE WHEN COUNT(DISTINCT sia.batch_id) = 1 AND SUM(sia.quantity) >= si.quantity
            THEN MAX(allocated_batch.received_at) ELSE NULL END
          FROM sale_item_batch_allocations sia
          JOIN product_batches allocated_batch ON allocated_batch.id = sia.batch_id
            AND allocated_batch.variant_product_id = si.product_id
          WHERE sia.sale_item_id = si.id AND sia.quantity > 0
        )) AS batch_received_at,
        -- Recorded returns of this line plus the units the sales import says
        -- already came back (RET-B F4: sale_items.returned_quantity, restocked
        -- by the import itself). The alias shadows the raw column, so the
        -- imported part is also sent on its own for the return screen, which
        -- re-reads the recorded returns and adds only this.
        COALESCE((
          SELECT SUM(ri.quantity)
          FROM return_items ri
          JOIN returns item_return ON item_return.id = ri.return_id
          WHERE ri.sale_item_id = si.id
            AND COALESCE(item_return.status, 'completed') != 'cancelled'
            AND COALESCE(item_return.return_scope, 'customer') = 'customer'
        ), 0) + ${importedReturnedQuantitySql('si')} AS returned_quantity,
        ${importedReturnedQuantitySql('si')} AS imported_returned_quantity,
        -- Does this line still know which lot(s) it drew from? A multi-lot
        -- line carries batch_id NULL and keeps the answer here instead, so a
        -- return of it must NOT be treated as "lot unknown" and asked to pick
        -- one -- that would collapse a real split onto a single lot. Reads
        -- the (sale_item_id, released_at) index; a legacy line predating lot
        -- tracking correctly answers 0.
        (SELECT COUNT(*) FROM sale_item_batch_allocations sia
          WHERE sia.sale_item_id = si.id AND sia.quantity > COALESCE(sia.released_quantity, 0)) AS lot_allocation_count
      FROM sale_items si
      LEFT JOIN sales ss ON ss.id = si.sale_id
      LEFT JOIN branches b ON b.id = si.branch_id
      LEFT JOIN products p ON p.id = si.product_id
      LEFT JOIN product_batches pb ON pb.id = si.batch_id AND pb.variant_product_id = si.product_id
      WHERE si.sale_id IN (${chunk.map(() => '?').join(',')})
      ORDER BY si.id ASC
    `).all<{ sale_id: number; [key: string]: unknown }>(chunk))
        const map = new Map<number, unknown[]>()
        for (const row of itemRows) {
          if (!map.has(row.sale_id)) map.set(row.sale_id, [])
          map.get(row.sale_id)!.push(row)
        }
        return map
      })(),
      (async () => {
        // Was a fresh `PRAGMA table_info(returns)` every GET /api/sales
        // cache miss just to learn whether money_precision_version exists;
        // hasColumn() memoizes the column set per isolate instead.
        const returnVersion = await hasColumn(db, 'returns', 'money_precision_version')
          ? 'money_precision_version' : '0 AS money_precision_version'
        const refundParts = await hasColumn(db, 'returns', 'refund_payments') ? 'refund_payments' : 'NULL AS refund_payments'
        // Read recorded operands, never SQLite binary-money SUM. A bounded page
        // must refuse excessive linked history rather than silently omit refunds.
        // The + keeps the scope out of the index choice: its index is every customer return of the shop.
        const refundRows = await selectInChunks(saleIds, 0, (chunk) => db.prepare(`
      SELECT id,sale_id,total_refund_usd,total_refund_khr,${returnDebtLoweredSql('returns')} AS debt_lowered_usd,${refundParts},${returnVersion}
      FROM returns
      WHERE sale_id IN (${chunk.map(() => '?').join(',')}) AND COALESCE(status, 'completed') != 'cancelled' AND +COALESCE(return_scope, 'customer') = 'customer'
      ORDER BY id LIMIT ${REPORT_MONEY_MAX_ROWS+1}
    `).all<Record<string,unknown>>(chunk))
        if(refundRows.length>REPORT_MONEY_MAX_ROWS)throw new ReportMoneyPrecisionError('too_many_rows')
        const map=new Map<number,{count:number;usd:ReportExactDecimal;khr:ReportExactDecimal;debtLowered:unknown[];parts:unknown[]|null}>()
        for(const row of refundRows){
          const id=Number(row.sale_id),group=map.get(id)??{count:0,usd:ReportExactDecimal.zero(),khr:ReportExactDecimal.zero(),debtLowered:[],parts:[]}
          // One return without its methods: a list of the others would read as the whole, so the sale names none.
          group.parts=group.parts&&typeof row.refund_payments==='string'?[...group.parts,...JSON.parse(row.refund_payments) as unknown[]]:null
          group.count++;group.usd=group.usd.add(stripMoney(row,'total_refund_usd'));group.khr=group.khr.add(stripMoney(row,'total_refund_khr'))
          group.debtLowered.push(row.debt_lowered_usd??0)
          map.set(id,group)
        }
        return map
      })(),
      (async () => {
        // "Records n" on every row. ONE statement per chunk over three tables
        // rather than a query per sale -- a 500-row page would otherwise fire 500
        // reads. chunkForBinding is told the real cost (each id is bound into
        // three IN lists, not one) so a full page cannot trip D1's 100-parameter
        // ceiling the way GET /api/products once did.
        const map = new Map<number, number>()
        for (const chunk of chunkForBinding(saleIds, 0, SALE_RECORDS_COUNT_BINDS_PER_ID)) {
          const placeholders = chunk.map(() => '?').join(',')
          const countRows = await db.prepare(buildSaleRecordsCountSql(placeholders))
            .all<{ sale_id: number; n: number }>(saleRecordsCountBinds(chunk))
          for (const row of countRows) map.set(Number(row.sale_id), Number(row.n) || 0)
        }
        return map
      })(),
    ])

    return Promise.all(sales.map(async(sale) => {
      const { linked_driver_name, linked_driver_phone, customer_present_address, ...snapshot } = sale
      const state = saleStoredState(sale)
      const waits = state.saleStatus === 'awaiting_payment' || (state.deliveryPending && state.saleStatus !== 'cancelled')
      const refund = refundsBySale.get(sale.id)
      const refundUsd = refund?.usd??ReportExactDecimal.zero()
      const refundKhr = refund?.khr??ReportExactDecimal.zero()
      const items=itemsBySale.get(sale.id)||[]
      let pricingIdentity:Record<string,unknown>={}
      let itemsForResponse:unknown[]=items
      if(Number(sale.money_precision_version)===1){
        try{
          const lineage=await resolveProductMergeLineage(db,Number(sale.id),items as Record<string,unknown>[])
          validateCapturedSaleBasket(items as Record<string,unknown>[],sale,lineage.bindings)
          if(lineage.bindings.length)await db.prepare(`SELECT CASE WHEN ${lineage.condition} THEN 1 ELSE json_extract('', '$') END`).get(lineage.params)
          pricingIdentity={pricing_identity_bindings:lineage.bindings}
        }catch(error){
          // A read-only list must render the sale even when a historical
          // merge's lineage cannot be proven (Sentry BUSINESS-OS-1F:
          // migrations 0165/0168 reparented sale_items without writing
          // matching undo_snapshots evidence). Flag only the diverging
          // line(s) for review instead of failing the whole page; writes
          // (amendments, returns, undo) still go through the strict
          // resolver above/elsewhere and get a 409.
          if(!(error instanceof ProductMergeLineageError))throw error
          const flagged=findSaleItemsRequiringIdentityReview(items as Record<string,unknown>[])
          itemsForResponse=(items as Record<string,unknown>[]).map((item)=>
            flagged.has(Number((item as Record<string,unknown>).id))?{...(item as Record<string,unknown>),identity_review_required:true}:item)
          pricingIdentity={pricing_identity_bindings:[],identity_review_required:true}
        }
      }
      return {
        ...snapshot,
        ...pricingIdentity,
        delivery_contact_name: String(sale.delivery_contact_name ?? '').trim() ? sale.delivery_contact_name : linked_driver_name ?? null,
        delivery_contact_phone: String(sale.delivery_contact_phone ?? '').trim() ? sale.delivery_contact_phone : linked_driver_phone ?? null,
        // The sale keeps the address it was made with; while it still waits for payment or delivery, the page shows today's beside it.
        customer_present_address: waits && customer_present_address != null ? contactDisplayAddress(customer_present_address) || '' : null,
        items: itemsForResponse,
        refund_usd: refundUsd.toNumber(4),
        refund_khr: refundKhr.toNumber(4),
        // The debt the active returns lowered: what a Not Paid sale's balance subtracts (lib/returnRefundSplit.ts).
        return_owed_reduction_usd: Number(sumRefundsUsd((refund?.debtLowered??[]) as Array<number|string>)),
        // How its returns were paid back, for the receipt and the sale's details.
        ...(refund?.parts?.length ? { refund_payments: JSON.stringify(refund.parts) } : {}),
        return_count: refund?.count || 0,
        no_open_shift: savedWithoutOpenShift(sale.creation_snapshot_json),
        // Never 0: a sale always has at least the fact that it happened, and
        // that is the record every later one is relative to.
        records_count: (recordsBySale.get(sale.id) || 0) + SALE_RECORDS_SELF_COUNT,
        total_discount_usd: stripMoney(sale,'discount_usd').add(stripMoney(sale,'membership_discount_usd')).toNumber(4),
        total_discount_khr: stripMoney(sale,'discount_khr').add(stripMoney(sale,'membership_discount_khr')).toNumber(4),
        net_total_usd: stripMoney(sale,'total_usd').subtract(refundUsd).toNumber(4),
        net_total_khr: stripMoney(sale,'total_khr').subtract(refundKhr).toNumber(4),
      }
    }))
  }, cacheIdentity(c), isAdminControlUser(user))

  // An administrator reads every field: the stored text goes out as it is.
  return c.json(isAdminControlUser(user) ? payload : payload.map(row=>projectOperationalSaleCosts(row as Record<string,unknown>,user)))
})

/** Cache entries are actor-neutral. Apply current authority only after read. */
export function projectOperationalSaleCosts(row:Record<string,unknown>,user:SessionUser):Record<string,unknown> {
  if(isAdminControlUser(user))return row
  const {creation_snapshot_json,items,...publicRow}=row
  // The opaque historical envelope is not needed by the editor and must not
  // become an alternative disclosure path. Never mutate the shared cache row.
  if(!canViewCourierCost(user)){
    delete publicRow.delivery_actual_cost_usd
    delete publicRow.delivery_actual_cost_khr
  }
  return {...publicRow,items:Array.isArray(items)?items.map(item=>{
    if(!item||typeof item!=='object'||Array.isArray(item))return item
    if(canViewAcquisitionCosts(user))return item
    const {cost_price_usd,cost_price_khr,...publicItem}=item as Record<string,unknown>
    return publicItem
  }):items}
}

// GET /api/sales/stats -- Sales page header revenue figure. The list
// endpoint above caps results at `limit` (default 100, max 500), and
// Sales.tsx used to sum revenue over only that capped page -- correct for
// a small/default view, silently wrong (and silently *smaller* than
// reality, with no indication anything was cut off) once a filtered date
// range or search matched more rows than the cap. This computes the same
// recognized-sale revenue definition (all statuses except cancelled) that
// Sales.tsx already uses per-row, but as a single SQL
// aggregate over every matching row, not just the page that was fetched.
// Which status filters leave the report scope BROAD (plain cancelled predicate and +id paging, the saving) and which are NARROW (the old wrapped predicate: the cancelled group probes the scope).
// The shop sells Completed and Not Paid (awaiting_payment); returns are tags and the other options are rare. The two sold statuses hold most of the sales, so they stay broad (all-time rows read on the
// lab seed: completed 523,961 broad vs 577,827 narrow, awaiting_payment 15,348 vs 17,238; pre-lane 577,817 / 17,228). A rare status (returned, partial_return, awaiting_delivery, or a value
// the filter does not know) holds a few sales: 135-183 rows read narrow, 1,989-2,099 broad, so it keeps the pre-lane wrapped predicate. cancelled is narrow too but holds many sales (about 16,600 rows read all-time).
const BROAD_STATS_STATUSES: ReadonlySet<string> = new Set(['completed', 'awaiting_payment'])
function statsStatusIsBroad(raw: string): boolean {
  const statuses = raw.split(',').map((v) => v.trim()).filter(Boolean)
  return statuses.length > 0 && statuses.every((status) => BROAD_STATS_STATUSES.has(status))
}

app.get('/stats', async (c) => {
  const query = c.req.query()
  const user = c.get('user')
  // Matches GET / above -- same 'sales'-gated data, just aggregated.
  if (!canReadSales(user)) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }

  const clockError = localRangeClockError(query.startTime, query.endTime)
  if (clockError) return c.json({ code: 'invalid_time_range', error: clockError }, 400)
  const where: string[] = ['1=1']
  const params: Record<string, unknown> = {}
  if (query.startDate) { where.push(localDateAtOrAfter('s.created_at')); params.startDate = query.startDate }
  if (query.endDate) { where.push(localDateAtOrBefore('s.created_at')); params.endDate = query.endDate }
  appendLocalTimeRange(query, where, params, 's.created_at')
  // The clauses above are the report window. The reader applies the identical predicates from the same query values (windowFilter below), so
  // while they are the ONLY clauses the list scope would merely repeat them: `s.id IN (SELECT ... WHERE <same window>)` is the identity.
  // Counted from what the helpers pushed (not by matching SQL text); any other clause (cashier, user, status, branch, search) keeps the scope.
  const windowClauseCount = where.length - 1
  // Measured exception: with a start date and no end date the unscoped kernel walk reads MORE rows (64,689 vs 37,463 on the lab seed: no upper
  // bound for the date index), so that one shape keeps the scope; everything else with only the window drops it.
  const openEndedStart = Boolean(query.startDate) && !query.endDate
  // The exact-sale filter the list has: a link to one sale reads its totals by id, never as an all-time text search. The header reader resolves the list scope once.
  const saleIds = parseSaleIdFilter(query.id)
  pushSaleIdFilter(where, params, saleIds)
  // A cashier saved under a number shows masked, so an account without the grant filters on it as empty (restrictedColumnSql).
  if (query.cashier) { where.push(`${phoneSearchAccessOf(user).fullPhone ? 's.cashier_name' : restrictedColumnSql('s.cashier_name')} LIKE @cashier`); params.cashier = `%${query.cashier}%` }
  if (query.userId) {
    const isAdmin = isAdminControlUser(user)
    if (!isAdmin) return c.json({ error: 'Administrator access required for cashier user filters.' }, 403)
    const userIds = String(query.userId).split(',').map((v) => v.trim()).filter(Boolean)
    if (userIds.length === 1) {
      where.push('s.cashier_id = @userId')
      params.userId = Number(userIds[0]) || userIds[0]
    } else if (userIds.length > 1) {
      const keys = userIds.map((id, index) => {
        const key = `userId${index}`
        params[key] = Number(id) || id
        return `@${key}`
      })
      where.push(`s.cashier_id IN (${keys.join(', ')})`)
    }
  }
  let statusClausePushed = false
  if (query.status) {
    const clause = saleStatusFilterClause(String(query.status), params)
    if (clause) { where.push(clause); statusClausePushed = true }
  }
  let branchClausePushed = false
  if (query.branchId) {
    branchClausePushed = true
    where.push('(s.branch_id = @branchId OR EXISTS (SELECT 1 FROM sale_items sif WHERE sif.sale_id = s.id AND sif.branch_id = @branchId))')
    params.branchId = query.branchId
  }
  const searchClause = buildSalesSearchWhere(query, params, phoneSearchAccessOf(user), where.length === 1)
  if (searchClause) where.push(searchClause)

  // Preserve the list's complete cohort, but delegate financial policy and
  // rounding to the exact shared reducer. Its bounded coherent keyset reads
  // replace the former SQL floating-money aggregate; no third revenue or
  // refund formula is maintained in this route.
  const cacheVersion = await getSalesReadCacheVersion(c.env)
  const payload = await cachedJsonResponse(c.req.raw, c.executionCtx, cacheVersion, SALES_READ_CACHE_TTL_SECONDS, async () => {
    // The same date/time window the list scope already enforces, handed to the reader too so its keyset
    // walks and item band start inside the window instead of at row 1 (6.0.970). Pure intersection: the
    // scope still carries every list predicate, so the cohort is unchanged. Branch, cashier, status and
    // search stay scope-only (the list's branch rule also matches item branches).
    const windowFilter={startDate:query.startDate||null,endDate:query.endDate||null,startTime:query.startTime||null,endTime:query.endTime||null}
    // narrow: a clause other than the window, a broad status test and the branch test (cashier, user, search, id, a rare status) holds the scope to a few sales (the cancelled group then probes it by rowid)
    const narrowScope = where.length - 1 - windowClauseCount - (statusClausePushed && statsStatusIsBroad(String(query.status)) ? 1 : 0) - (branchClausePushed ? 1 : 0) > 0
    const scope = where.length - 1 === windowClauseCount && !openEndedStart ? undefined : salesListFilterReportScope(where, params, narrowScope)
    const headerBody = (totals: SalesHeaderTotals) => {
    const totalCount=totals.sale_count+totals.cancelled_count
    const listLimit = Math.max(1, Math.min(Number.parseInt(String(query.limit || '100'), 10) || 100, 200))
    return {
      total_count: totalCount,
      revenue_count: totals.sale_count,
      revenue_usd: totals.revenue_usd,
      pending_revenue_usd: totals.pending_revenue_usd,
      revenue_without_not_paid_usd: totals.revenue_without_not_paid_usd,
      not_paid_owed_usd: totals.not_paid_owed_usd,
      // This now means "more pages exist", not "the data was discarded".
      truncated_in_list: totalCount > listLimit,
    }
    }
    // Switch sales_daily ON and a plain dated window: the stored days (null = not certain, today's reader below answers the whole request).
    const stored = await readStoredSalesHeaderTotals(c.env, windowFilter, scope !== undefined)
    if (stored) return headerBody(stored)
    // Header-only reader: every number below is sale header + returns (no sale lines are read, and no cost or profit exists on the type).
    const totals = await readSalesHeaderTotals(c.env, windowFilter, scope)
    return headerBody(totals)
    // The totals do not carry a phone, but WHICH sales match a typed number depends on the grant (lib/phoneSearchGuard.ts): the key does too
    // (the identity's scope, lib/cacheKey.ts).
  }, cacheIdentity(c, { scope: phoneCacheVariant(user) }))
  return c.json(payload)
})

// GET /api/sales/stats-strip?startDate&endDate&branchId -- the Sales page's
// foldable stats strip (shared StatsStrip component): headline figures from
// THE salesAnalytics kernel (so they agree with the Dashboard and the daily
// report for the same range) plus the per-card fold breakdowns -- payment
// methods, status mix, and the range's customer returns. Deliberately
// range+branch scoped only, NOT list-filter scoped: the strip answers "how
// was this period", the list header keeps answering "what does this filter
// match".
// Match reports.ts' authority boundary without importing a route module. Apply
// after shared cache reads: private cost fields must never depend on cache owner.
export function gateSalesReportMoney(row:Record<string,unknown>,isAdmin:boolean,canViewCosts:boolean,canViewCourier=isAdmin):Record<string,unknown> {
  if(isAdmin||(canViewCosts&&canViewCourier))return row
  // A cost grant without the courier-cost permission: the courier-cost keys
  // leave and profit is restated on goods, so the courier cost cannot be
  // recovered by subtraction (AL finding L4, lib/reportProfitView.ts).
  if(canViewCosts)return costViewProfit(row)
  const courierMoney=canViewCourier?Object.fromEntries(COURIER_COST_KEYS.filter(key=>key in row).map(key=>[key,row[key]])):{}
  const {cost_usd,profit_usd,gross_profit_usd,pending_cost_usd,pending_profit_usd,profit_without_not_paid_usd,unvalued_cost_usd,returned_cost_usd,
    cost,gross_profit,delivery_actual_cost_usd,delivery_actual_cost_count,delivery_margin_usd,delivery_net_usd,recognized_delivery_cost_usd,pending_delivery_cost_usd,
    returned_cost_shortfall_usd,cost_missing_snapshot_lines,cost_known_lines,cost_complete,margin_pct,money_precision_mode,money_complete,money_unknown_cost_lines,money_contributing_rows,
    // Stock removed entirely, priced at COST, and the two figures derived from
    // it. They are cost money and leak the same thing profit_usd does: with
    // revenue_usd public, revenue_after_losses_usd hands a non-admin the exact
    // cost of every removal by subtraction. /day-report reaches this gate with
    // the block populated (getSalesDayReport carries it), so this is a live
    // path, not a precaution.
    removal_loss_usd,removal_loss_qty,removal_loss_unvalued_rows,revenue_after_losses_usd,profit_after_losses_usd,
    ...named}=row
  // The groups of the losses, and any figure added later, start with the same name.
  const publicRow=Object.fromEntries(Object.entries(named).filter(([key])=>!key.startsWith('removal_loss_')))
  return {...publicRow,...courierMoney}
}
/** Who may see which cost money: [administrator, product costs, the courier's actual cost]. */
const reportMoneyAccess=(user:SessionUser)=>[isAdminControlUser(user),canViewAcquisitionCosts(user),canViewCourierCost(user)] as const
export function gateSalesCourierMoney(row:Record<string,unknown>,canViewCourier:boolean):Record<string,unknown> {
  if(canViewCourier)return row
  const {actual_cost_usd,actual_cost_count,linked_expense_count,linked_expense_usd,linked_expense_khr,last_expense_at,delivery_margin_usd,...publicRow}=row
  return publicRow
}

// A dated strip window longer than this walks the rowid like the pre-lane route. `+id` re-scans and sorts the WHOLE window on every 2,000-row page (about W^2/2000
// rows for W in the window); the rowid walk is one pass over the table. On the lab seed the two cross at about 92 days (a 90-day window reads 0.97x the rowid walk, 100 days
// 1.05x, 365 days 1.43x), and production holds fewer sales per day than the seed, so its crossover sits later: at or below 90 days `+id` wins, above it the rowid walk does.
const STRIP_PLUS_ID_MAX_DAYS=90
function stripWindowDays(startDate:string,endDate:string):number {
  return (Date.parse(`${endDate}T00:00:00Z`)-Date.parse(`${startDate}T00:00:00Z`))/86400000+1
}
async function readStripMoneyRows(db:ReturnType<typeof getDb>,table:'sales'|'returns',where:string,params:Record<string,unknown>,continuous:boolean) {
  const version=await hasColumn(db,table,'money_precision_version')?'money_precision_version':'0 AS money_precision_version'
  const amount=table==='sales'?'total_usd,sale_status':'total_refund_usd'
  const rows:Record<string,unknown>[]=[]
  let after=0
  const stripId=continuous?'id':'+id'
  for(;;){
    // `+id` (a unary plus: the same value, no longer a rowid): `id>@stripAfter ORDER BY id` lets the planner walk the primary key of the whole table and test the window on every row
    // (34,745 rows for one day on the lab seed); with the plus it seeks the window on its date index and sorts the few rows it finds. The pages and their order are unchanged.
    // A continuous (hours) window tests `datetime(created_at)`, which no index serves (audit #21): there the plus makes EVERY page a full scan plus a sort, so it keeps the rowid walk (one pass over all the pages).
    const page=await db.prepare(`SELECT id,${amount},${version} FROM ${table} WHERE ${where} AND ${stripId}>@stripAfter ORDER BY ${stripId} LIMIT ${REPORT_MONEY_PAGE_SIZE}`)
      .all<Record<string,unknown>>({...params,stripAfter:after})
    for(const row of page){
      const id=Number(row.id)
      if(!Number.isSafeInteger(id)||id<=after)throw new ReportMoneyPrecisionError('duplicate_row')
      after=id;rows.push(row)
      if(rows.length>REPORT_MONEY_MAX_ROWS)throw new ReportMoneyPrecisionError('too_many_rows')
    }
    if(page.length<REPORT_MONEY_PAGE_SIZE)return rows
  }
}
function stripMoney(row:Record<string,unknown>,field:string):ReportExactDecimal {
  const version=Number(row.money_precision_version??0)
  if(version!==0&&version!==1)throw new ReportMoneyPrecisionError('unsupported_precision_version')
  return ReportExactDecimal.money((version===0?(row[field]??0):row[field]) as number,version)
}

app.get('/stats-strip', async (c) => {
  if (!canReadSales(c.get('user'))) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const query = c.req.query()
  const clockError = localRangeClockError(query.startTime, query.endTime)
  if (clockError) return c.json({ code: 'invalid_time_range', error: clockError }, 400)
  let continuousWindow
  try { continuousWindow = parseContinuousReadWindow(query) } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    return c.json({ error: (error as Error).message }, 400)
  }
  const startDate = String(query.startDate || '').slice(0, 10)
  const endDate = String(query.endDate || '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    return c.json({ error: 'startDate and endDate (YYYY-MM-DD) are required' }, 400)
  }
  const db = getDb(c.env)
  const startTime = String(query.startTime || '').trim()
  const endTime = String(query.endTime || '').trim()
  const hasTimeRange = isLocalRangeClock(startTime) && isLocalRangeClock(endTime, true)
  const filters = {
    startDate: continuousWindow ? null : startDate,
    endDate: continuousWindow ? null : endDate,
    branchId: query.branchId || null,
    startTime: hasTimeRange ? startTime : null,
    endTime: hasTimeRange ? endTime : null,
    ...(continuousWindow ?? {}),
  }
  const rangeParams: Record<string, unknown> = { startDate, endDate, ...(continuousWindow ?? {}) }
  // Status mix includes cancelled sales, unlike recognized-money cohorts.
  const activityWindow = continuousWindow ? continuousReadWindowSql('created_at') : localDateRangeClause('created_at')
  const statusClauses = [activityWindow]
  if (hasTimeRange) {
    statusClauses.push(localTimeRangeClause('created_at'))
    rangeParams.startTime = startTime
    rangeParams.endTime = endTime
  }
  if (query.branchId) { statusClauses.push('branch_id = @branchId'); rangeParams.branchId = query.branchId }
  const cacheVersion = await getSalesReadCacheVersion(c.env)
  const payload = await cachedJsonResponse(c.req.raw, c.executionCtx, cacheVersion, SALES_READ_CACHE_TTL_SECONDS, async () => {
    // RETURN-DATE ACTIVITY, not a revenue term. Every figure below is scoped
    // by the date the RETURN was created, which answers "what did the returns
    // desk do in this window". The kernel reverses a refund in the period of
    // the SALE it belongs to, so these two totals differ whenever a return
    // crosses a period boundary, and they are not interchangeable. Nothing may
    // subtract this from a revenue, profit or collected figure -- doing so
    // takes refunds off twice, on mismatched bases, and can drive a period
    // below zero. The sale-basis reversal is SalesTotals.refund_usd.
    const returnWhere=`${activityWindow}
          ${hasTimeRange ? `AND ${localTimeRangeClause('created_at')}` : ''}
          AND COALESCE(return_scope, 'customer') = 'customer'
          AND COALESCE(status, 'completed') <> 'cancelled'
          AND NOT ${returnSaleCancelledSql('returns')}
          ${query.branchId ? 'AND branch_id = @branchId' : ''}`
    // a continuous (hours) window or a long dated one pages on the rowid; a short dated one seeks its date index (STRIP_PLUS_ID_MAX_DAYS)
    const rowidWalk=Boolean(continuousWindow)||!(stripWindowDays(startDate,endDate)<=STRIP_PLUS_ID_MAX_DAYS)
    const readActivity=async()=>{
      const status=await readStripMoneyRows(db,'sales',statusClauses.join(' AND '),rangeParams,rowidWalk)
      const returns=await readStripMoneyRows(db,'returns',returnWhere,rangeParams,rowidWalk)
      if(status.length+returns.length>REPORT_MONEY_MAX_ROWS)throw new ReportMoneyPrecisionError('too_many_rows')
      return {status,returns}
    }
    // Both activity images enclose the shared reader's own coherent snapshot.
    // Refuse mixed images rather than combining money from different reads.
    const before=await readActivity()
    // Same admin-only stock-removal block getSalesTotals attaches (F2, Sep 15
    // 2026: this strip previously never queried it at all, so the Sales page
    // never showed the excluding/including pair the day-report and Dashboard
    // already carry for the identical range). `filters` here is the plain
    // date/branch/time window removalLossWindowApplies expects -- no status
    // or paymentMethod filter reaches this endpoint -- so the block is never
    // silently dropped.
    const [snapshot,loss]=await Promise.all([
      readSalesReportSnapshot(c.env,filters),
      removalLossesFor(c.env,filters),
    ])
    const after=await readActivity()
    if(JSON.stringify(before)!==JSON.stringify(after))throw new ReportMoneyPrecisionError('snapshot_changed')
    const totals=withRemovalLosses(salesTotalsFromSnapshot(snapshot),loss)
    const byPayment=paymentMethodBreakdownFromSnapshot(snapshot)
    const statuses=new Map<string,{count:number,total:ReportExactDecimal}>()
    for(const row of before.status){
      const status=String(row.sale_status??'').trim()||'completed'
      const group=statuses.get(status)??{count:0,total:ReportExactDecimal.zero()}
      group.count++;group.total=group.total.add(stripMoney(row,'total_usd'));statuses.set(status,group)
    }
    const byStatus=[...statuses].map(([sale_status,value])=>({sale_status,count:value.count,total_usd:value.total.toNumber()}))
      .sort((a,b)=>b.count-a.count||a.sale_status.localeCompare(b.sale_status))
    let refund=ReportExactDecimal.zero()
    for(const row of before.returns)refund=refund.add(stripMoney(row,'total_refund_usd'))
    return {
      startDate,
      endDate,
      startTime: hasTimeRange ? startTime : null,
      endTime: hasTimeRange ? endTime : null,
      ...(continuousWindow ?? {}),
      totals,
      by_payment: byPayment,
      by_status: byStatus || [],
      returns: { count: before.returns.length, refund_usd: refund.toNumber() },
    }
  }, cacheIdentity(c))
  return c.json({...payload,totals:gateSalesReportMoney(payload.totals as unknown as Record<string,unknown>,...reportMoneyAccess(c.get('user')))})
})

// ---- Phase X (Part 395): the daily report ---------------------------------
// GET /api/sales/daily-report?startDate&endDate&branchId -- one row per day
// in the range (the report section's list), straight from the shared
// salesAnalytics kernel so every figure agrees with the Dashboard and /stats.
app.get('/daily-report', async (c) => {
  if (!canReadSales(c.get('user'))) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const query = c.req.query()
  const clockError = localRangeClockError(query.startTime, query.endTime)
  if (clockError) return c.json({ code: 'invalid_time_range', error: clockError }, 400)
  const startDate = String(query.startDate || '').slice(0, 10)
  const endDate = String(query.endDate || '').slice(0, 10)
  const validDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value)
  if ((startDate && !validDate(startDate)) || (endDate && !validDate(endDate))) {
    return c.json({ error: 'startDate/endDate must use YYYY-MM-DD' }, 400)
  }
  const range = resolveDailyReportRange(startDate, endDate, businessToday(), getPlanLimits(c.env))
  if (!range.ok) {
    if (range.reason === 'invalid_date') return c.json({ error: 'startDate/endDate must use YYYY-MM-DD' }, 400)
    return c.json({ code: 'daily_report_range_too_long', error: 'The range is longer than this plan allows. Choose fewer days.', days: range.days, maxDays: range.maxDays }, 400)
  }
  const days = await getSalesPeriodSeries(c.env, {
    startDate: range.startDate,
    endDate: range.endDate,
    branchId: query.branchId || null,
    status: query.status || null,
    paymentMethod: query.paymentMethod || null,
    startTime: query.startTime || null,
    endTime: query.endTime || null,
    tzOffsetMinutes: Number(query.tzOffsetMinutes) || 0,
  }, 'day')
  return c.json({ startDate: range.startDate, endDate: range.endDate, days:days.map(row=>gateSalesReportMoney(row as unknown as Record<string,unknown>,...reportMoneyAccess(c.get('user')))) })
})

// GET /api/sales/day-report?date&branchId -- the click-a-day drill: the
// day's full totals plus the payment-method, delivery (incl. per-courier)
// and discount breakdowns. Actual delivery cost is a staff figure; this
// whole route sits behind the sales permission, and the portal/receipt
// surfaces never call it (C2's redaction scope).
app.get('/day-report', async (c) => {
  if (!canReadSales(c.get('user'))) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const query = c.req.query()
  const clockError = localRangeClockError(query.startTime, query.endTime)
  if (clockError) return c.json({ code: 'invalid_time_range', error: clockError }, 400)
  const date = String(query.date || '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return c.json({ error: 'date (YYYY-MM-DD) is required' }, 400)
  }
  const report = await getSalesDayReport(c.env, date, {
    branchId: query.branchId || null,
    status: query.status || null,
    paymentMethod: query.paymentMethod || null,
    startTime: query.startTime || null,
    endTime: query.endTime || null,
    tzOffsetMinutes: Number(query.tzOffsetMinutes) || 0,
  })
  const access=reportMoneyAccess(c.get('user'))
  return c.json({...report,totals:gateSalesReportMoney(report.totals as unknown as Record<string,unknown>,...access),
    sales:report.sales.map(row=>gateSalesReportMoney(row as unknown as Record<string,unknown>,...access)),
    delivery_contacts:report.delivery_contacts.map(row=>gateSalesCourierMoney(row as unknown as Record<string,unknown>,canViewCourierCost(c.get('user'))))})
})

// GET /api/sales/delivery-contact-report?startDate&endDate&branchId&contactId
// X3: per-courier delivery totals over a range -- "check expenses of
// delivery by contact". Gated on sales OR contacts: the DeliveryTab drill
// belongs to contacts-granted staff, and the figures are the same ones the
// sales surfaces already show them per sale.
app.get('/delivery-contact-report', async (c) => {
  if (getActionTier(c.get('user'), 'contacts', 'financial_history') !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const query = c.req.query()
  const clockError = localRangeClockError(query.startTime, query.endTime)
  if (clockError) return c.json({ code: 'invalid_time_range', error: clockError }, 400)
  const startDate = String(query.startDate || '').slice(0, 10)
  const endDate = String(query.endDate || '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    return c.json({ error: 'startDate and endDate (YYYY-MM-DD) are required' }, 400)
  }
  const contacts = await getDeliveryContactTotals(c.env, {
    startDate,
    endDate,
    branchId: query.branchId || null,
    contactId: query.contactId || null,
    startTime: query.startTime || null,
    endTime: query.endTime || null,
    tzOffsetMinutes: Number(query.tzOffsetMinutes) || 0,
  })
  return c.json({ startDate, endDate, contacts:contacts.map(row=>gateSalesCourierMoney(row as unknown as Record<string,unknown>,canViewCourierCost(c.get('user')))) })
})

// GET /api/sales/customer-report?customerId&startDate&endDate&page&page_size
// -- X4: the customer leg of the per-contact drills. Same sales-OR-contacts
// gate as the courier report (the Customers tab lives behind 'contacts').
//
// P10-21 (owner: "customers purchases are doing default date start and date
// end, remove that to show all"): startDate/endDate are now OPTIONAL. Absent
// bounds mean all-time, the same shape SupplierPurchasesModal's
// GET /suppliers/:id/purchases already uses (contacts.ts, read-only model,
// not edited here) -- whereActiveSales already treats missing start/end as
// "no bound" (salesAnalytics.ts), so the totals query needed no change at
// all, only this validation gate. A bound that IS supplied is still
// validated as YYYY-MM-DD, so a malformed date is still a 400.
//
// P10-22b: also returns a server-paged slice of the customer's own sale rows
// (receipt/date/branch/status/total) alongside the totals, modeled on
// /suppliers/:id/purchases -- totals stay independent of the visible page.
app.get('/customer-report', async (c) => {
  if (getActionTier(c.get('user'), 'contacts', 'financial_history') !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const query = c.req.query()
  const clockError = localRangeClockError(query.startTime, query.endTime)
  if (clockError) return c.json({ code: 'invalid_time_range', error: clockError }, 400)
  const customerId = Number(query.customerId)
  if (!Number.isInteger(customerId) || customerId <= 0) {
    return c.json({ error: 'A valid customerId is required' }, 400)
  }
  const dateFormat = /^\d{4}-\d{2}-\d{2}$/
  const rawStart = String(query.startDate || '').slice(0, 10)
  const rawEnd = String(query.endDate || '').slice(0, 10)
  if (rawStart && !dateFormat.test(rawStart)) {
    return c.json({ error: 'startDate must be YYYY-MM-DD' }, 400)
  }
  if (rawEnd && !dateFormat.test(rawEnd)) {
    return c.json({ error: 'endDate must be YYYY-MM-DD' }, 400)
  }
  const startDate = rawStart || null
  const endDate = rawEnd || null
  const filters = {
    startDate,
    endDate,
    customerId,
    branchId: query.branchId || null,
    startTime: query.startTime || null,
    endTime: query.endTime || null,
    tzOffsetMinutes: Number(query.tzOffsetMinutes) || 0,
  }
  const db = getDb(c.env)
  const page = Math.max(1, Number.parseInt(String(query.page || '1'), 10) || 1)
  const pageSize = Math.max(1, Math.min(Number.parseInt(String(query.page_size ?? query.pageSize ?? '20'), 10) || 20, 100))
  const offset = (page - 1) * pageSize
  const { sql: whereSql, params: whereParams } = whereActiveSales('s', filters)
  const rowsWhere = `${whereSql} AND s.customer_id = @customerId`
  const rowsParams = { ...whereParams, customerId }
  const [totals, countRow, saleRows] = await Promise.all([
    getCustomerSalesTotals(c.env, filters),
    db.prepare(`SELECT COUNT(*) AS total FROM sales s WHERE ${rowsWhere}`).get<{ total: number }>(rowsParams),
    db.prepare(`
      SELECT s.id, s.receipt_number, s.created_at, s.branch_name, ${saleStatusExpr('s.')} AS status,
             COALESCE(s.total_usd, 0) AS total_usd,
             s.sale_status, s.status_before_return, s.return_state, s.return_review_state, s.delivery_pending, s.amount_paid_usd, s.amount_paid_khr, s.exchange_rate, s.money_precision_version,
             s.calculated_total_usd, s.legacy_receipt_number, substr(s.client_request_id, 1, 13) AS client_request_id,
             CASE WHEN s.return_state IS NOT NULL OR s.sale_status IN ('partial_return', 'returned') THEN (SELECT COALESCE(SUM(${returnDebtLoweredSql('r')}), 0) FROM returns r
               WHERE r.sale_id = s.id AND COALESCE(r.status, 'completed') <> 'cancelled' AND COALESCE(r.return_scope, 'customer') = 'customer') ELSE 0 END AS return_owed_reduction_usd
      FROM sales s
      WHERE ${rowsWhere}
      ORDER BY s.created_at DESC, s.id DESC
      LIMIT @limit OFFSET @offset
    `).all<{ id: number; receipt_number: string | null; created_at: string; branch_name: string | null; status: string; total_usd: number }>(
      { ...rowsParams, limit: pageSize, offset },
    ),
  ])
  const totalRows = Number(countRow?.total) || 0
  return c.json({
    startDate, endDate, customerId,
    totals: gateSalesReportMoney(totals as unknown as Record<string, unknown>, ...reportMoneyAccess(c.get('user'))),
    sales: saleRows || [],
    page, page_size: pageSize, total_sales: totalRows, total_pages: Math.max(1, Math.ceil(totalRows / pageSize)),
  })
})

// GET /api/sales/export -- complete, snapshot-stable accounting export.
// Detail rows are keyset-paged so large ranges never rely on one unbounded
// Worker response. Page 1 freezes `snapshot_max_id`; later requests reuse it
// plus `next_cursor`, so newly-created/backdated sales cannot shift, duplicate,
// or disappear between pages. Summary aggregates are computed over the whole
// frozen snapshot and only need to be requested on page 1.
app.get('/export', async (c) => {
  // Exporting is reading every sale in the range, so it needs the read grant
  // as well as its own export switch: a sales:view false user is refused here
  // exactly as on GET / and on /reports/business-summary/sales.
  if (!canReadSales(c.get('user')) || getActionTier(c.get('user'), 'sales', 'export') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const db = getDb(c.env)
  const query = c.req.query()
  const clockError = localRangeClockError(query.startTime, query.endTime)
  if (clockError) return c.json({ code: 'invalid_time_range', error: clockError }, 400)
  const clamp = (raw: unknown, fallback: number, min: number, max: number): number => {
    const n = Number(raw)
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.trunc(n))) : fallback
  }
  const detailLimit = clamp(query.pageSize, 250, 1, 500)
  const detailsOnly = ['1', 'true', 'yes'].includes(String(query.detailsOnly || '').toLowerCase())

  const baseWhere: string[] = ['1=1']
  const baseParams: Record<string, unknown> = {}
  if (query.startDate) { baseWhere.push(localDateAtOrAfter('s.created_at')); baseParams.startDate = query.startDate }
  if (query.endDate) { baseWhere.push(localDateAtOrBefore('s.created_at')); baseParams.endDate = query.endDate }
  if (query.branchId) { baseWhere.push('s.branch_id = @branchId'); baseParams.branchId = query.branchId }
  const timeRange = appendLocalTimeRange(query, baseWhere, baseParams, 's.created_at')
  if ((String(query.startTime || '').trim() || String(query.endTime || '').trim()) && !timeRange) {
    return c.json({ code: 'invalid_time_range', error: 'Supply both times in 24-hour HH:MM format.' }, 400)
  }

  const requestedSnapshot = Number(query.snapshotMaxId)
  let snapshotMaxId = Number.isSafeInteger(requestedSnapshot) && requestedSnapshot > 0 ? requestedSnapshot : 0
  if (!snapshotMaxId) {
    const snapshotRow = await db.prepare(`
      SELECT MAX(s.id) AS max_id
      FROM sales s
      WHERE ${baseWhere.join(' AND ')}
    `).get<{ max_id: number | null }>(baseParams)
    snapshotMaxId = Number(snapshotRow?.max_id) || 0
  }

  const period = { start: query.startDate || null, end: query.endDate || null }
  const emptySummary = {
    total_transactions: 0, completed_transactions: 0, revenue_usd: 0,
    cogs_usd: 0, gross_profit_usd: 0, gross_margin_pct: 0,
    total_discounts_usd: 0, total_tax_usd: 0, total_delivery_usd: 0,
    total_refunds_usd: 0, net_revenue_usd: 0, net_revenue_without_not_paid_usd: 0, not_paid_owed_usd: 0, avg_order_usd: 0,
  }
  if (!snapshotMaxId) {
    return c.json({
      period, summary: detailsOnly ? undefined : emptySummary,
      by_status: detailsOnly ? undefined : [], by_product: detailsOnly ? undefined : [],
      sales: [], total_matching: 0, snapshot_max_id: null, has_more: false, next_cursor: null, truncated: false,
    })
  }

  const snapshotWhere = [...baseWhere, 's.id <= @snapshotMaxId']
  const snapshotParams: Record<string, unknown> = { ...baseParams, snapshotMaxId }
  const detailWhere = [...snapshotWhere]
  const detailParams: Record<string, unknown> = { ...snapshotParams }
  const afterCreatedAt = String(query.afterCreatedAt || '').trim()
  const afterId = Number(query.afterId)
  if (afterCreatedAt && Number.isSafeInteger(afterId) && afterId > 0) {
    // sales.created_at is NOT one consistent shape: live inserts are
    // 'YYYY-MM-DD HH:MM:SS' (the server's CURRENT_TIMESTAMP shape) but
    // legacy-import rows are ISO
    // 'YYYY-MM-DDTHH:MM:SS.sssZ' (lib/*legacy-reports.mjs's
    // bangkokToUtc/legacyToUtc write .toISOString()), and both eras coexist
    // on the same calendar days. A raw string compares 'T' (0x54) after ' '
    // (0x20) at position 10, so a same-day cross-shape raw comparison
    // misorders -- the datetime() wrap below is required for correctness,
    // not just inherited caution. What IS safe raw is the first 10 chars
    // ('YYYY-MM-DD'): identical in both shapes, so a floor on just the date
    // portion can never exclude a row the exact clause would keep, and it
    // gives the planner a sargable seek into idx_sales_created_pg instead of
    // scanning from the start of the table on every later page.
    if (afterCreatedAt.length >= 10) {
      detailWhere.push('s.created_at >= @afterCreatedAtFloor')
      detailParams.afterCreatedAtFloor = afterCreatedAt.slice(0, 10)
    }
    detailWhere.push(`(datetime(s.created_at) > datetime(@afterCreatedAt) OR (datetime(s.created_at) = datetime(@afterCreatedAt) AND s.id > @afterId))`)
    detailParams.afterCreatedAt = afterCreatedAt
    detailParams.afterId = afterId
  }

  type ExportSaleRow = {
    id: number; receipt_number: string | null; created_at: string; branch_name: string | null
    cashier_name: string | null; customer_name: string | null; customer_phone: string | null; customer_address: string | null
    payment_method: string | null; payment_currency: string | null; exchange_rate: number | null; sale_status: string | null
    subtotal_usd: number | null; subtotal_khr: number | null; discount_usd: number | null; discount_khr: number | null
    membership_discount_usd: number | null; membership_discount_khr: number | null; membership_points_redeemed: number | null
    tax_usd: number | null; amount_paid_usd: number | null; amount_paid_khr: number | null
    is_delivery: number | null; delivery_contact_name: string | null; delivery_contact_phone: string | null; delivery_contact_address: string | null
    delivery_fee_usd: number | null; delivery_fee_khr: number | null; delivery_fee_paid_by: string | null
    total_usd: number | null; total_khr: number | null; notes: string | null
  }

  // Read one extra sale so `has_more` is authoritative without an OFFSET or
  // another COUNT on every details-only page. ORDER BY keeps the datetime()
  // wrap deliberately -- see the mixed-shape note above the keyset cursor --
  // a raw ORDER BY on created_at would misorder same-day rows that mix the
  // ISO and space-separated shapes.
  const pageRows = await db.prepare(`
    SELECT s.id, s.receipt_number, s.created_at, s.branch_name, s.cashier_name,
           CASE WHEN EXISTS (SELECT 1 FROM customers ic WHERE ic.id=s.customer_id AND ic.is_anonymous=1) THEN '' ELSE s.customer_name END AS customer_name,
           CASE WHEN EXISTS (SELECT 1 FROM customers ic WHERE ic.id=s.customer_id AND ic.is_anonymous=1) THEN '' ELSE s.customer_phone END AS customer_phone, s.customer_address,
           s.payment_method, s.payment_currency, s.exchange_rate, s.sale_status,
           s.subtotal_usd, s.subtotal_khr, s.discount_usd, s.discount_khr,
           s.membership_discount_usd, s.membership_discount_khr, s.membership_points_redeemed,
           s.tax_usd, s.amount_paid_usd, s.amount_paid_khr,
           s.is_delivery, s.delivery_contact_name, s.delivery_contact_phone, s.delivery_contact_address,
           s.delivery_fee_usd, s.delivery_fee_khr, s.delivery_fee_paid_by, s.total_usd, s.total_khr, s.notes
    FROM sales s
    WHERE ${detailWhere.join(' AND ')}
    ORDER BY datetime(s.created_at) ASC, s.id ASC
    LIMIT @detailLimit
  `).all<ExportSaleRow>({ ...detailParams, detailLimit: detailLimit + 1 })
  const hasMore = pageRows.length > detailLimit
  const sales = hasMore ? pageRows.slice(0, detailLimit) : pageRows
  const lastSale = sales[sales.length - 1] || null
  const nextCursor = hasMore && lastSale ? { created_at: lastSale.created_at, id: lastSale.id } : null

  const saleIds = sales.map((sale) => sale.id)
  const exportItems = saleIds.length
    ? await selectInChunks(saleIds, 0, (chunk) => db.prepare(`
        SELECT si.*, p.barcode AS barcode
        FROM sale_items si
        LEFT JOIN products p ON p.id = si.product_id
        WHERE si.sale_id IN (${chunk.map(() => '?').join(',')})
        ORDER BY si.id ASC
      `).all<{ sale_id: number; [key: string]: unknown }>(chunk))
    : []
  const exportItemsBySale = new Map<number, Array<Record<string, unknown>>>()
  for (const item of exportItems) {
    if (!exportItemsBySale.has(item.sale_id)) exportItemsBySale.set(item.sale_id, [])
    exportItemsBySale.get(item.sale_id)!.push(item)
  }

  const detailRows = sales.flatMap((sale) => {
    const storedItems = exportItemsBySale.get(sale.id) || []
    const items = storedItems.length ? storedItems : [{}]
    return items.map((item, index) => ({
      receipt_number: index === 0 ? sale.receipt_number : '',
      sale_date: index === 0 ? sale.created_at : '',
      sale_status: index === 0 ? sale.sale_status : '',
      payment_method: index === 0 ? sale.payment_method : '',
      payment_currency: index === 0 ? sale.payment_currency : '',
      exchange_rate: index === 0 ? sale.exchange_rate : '',
      branch: index === 0 ? sale.branch_name : '',
      customer_name: index === 0 ? sale.customer_name : '',
      customer_phone: index === 0 ? sale.customer_phone : '',
      // Rows written before N21 still hold the raw options JSON, so the
      // export renders through the same kernel the screens do rather than
      // shipping a CSV cell full of machine text.
      customer_address: index === 0 ? contactDisplayAddress(sale.customer_address) : '',
      cashier_name: index === 0 ? sale.cashier_name : '',
      name: item.product_name ?? '', sku: item.sku ?? '', barcode: item.barcode ?? '', quantity: item.quantity ?? 1,
      unit_price_usd: item.applied_price_usd ?? 0, unit_price_khr: item.applied_price_khr ?? 0,
      base_price_usd: item.base_price_usd ?? item.applied_price_usd ?? 0,
      base_price_khr: item.base_price_khr ?? item.applied_price_khr ?? 0,
      product_discount_type: item.product_discount_type ?? '', product_discount_label: item.product_discount_label ?? '',
      product_discount_usd: item.product_discount_usd ?? 0, product_discount_khr: item.product_discount_khr ?? 0,
      manual_discount_type: item.manual_discount_type ?? '', manual_discount_value: item.manual_discount_value ?? 0,
      manual_discount_usd: item.manual_discount_usd ?? 0, manual_discount_khr: item.manual_discount_khr ?? 0,
      cost_price_usd: item.cost_price_usd ?? null, cost_price_khr: item.cost_price_khr ?? null,
      batch_label: item.batch_label ?? '', returned_quantity: item.returned_quantity ?? '',
      discount_usd: index === 0 ? sale.discount_usd : '', discount_khr: index === 0 ? sale.discount_khr : '',
      tax_usd: index === 0 ? sale.tax_usd : '', amount_paid_usd: index === 0 ? sale.amount_paid_usd : '', amount_paid_khr: index === 0 ? sale.amount_paid_khr : '',
      membership_discount_usd: index === 0 ? sale.membership_discount_usd : '', membership_discount_khr: index === 0 ? sale.membership_discount_khr : '',
      membership_points_redeemed: index === 0 ? sale.membership_points_redeemed : '',
      is_delivery: index === 0 ? sale.is_delivery : '', delivery_contact_name: index === 0 ? sale.delivery_contact_name : '',
      delivery_contact_phone: index === 0 ? sale.delivery_contact_phone : '', delivery_contact_address: index === 0 ? deliveryDisplayAddress(sale.delivery_contact_address) : '',
      delivery_fee_usd: index === 0 ? sale.delivery_fee_usd : '', delivery_fee_khr: index === 0 ? sale.delivery_fee_khr : '',
      delivery_fee_paid_by: index === 0 ? sale.delivery_fee_paid_by : '', notes: index === 0 ? sale.notes : '',
    }))
  })

  if (detailsOnly) {
    return c.json({
      period, sales: detailRows, snapshot_max_id: snapshotMaxId,
      has_more: hasMore, next_cursor: nextCursor, truncated: false,
    })
  }

  const totalMatchingRow = await db.prepare(`
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN ${saleStatusExpr('s.')} = 'completed' THEN 1 ELSE 0 END) AS completed
    FROM sales s
    WHERE ${snapshotWhere.join(' AND ')}
  `).get<{ total: number; completed: number }>(snapshotParams)
  const totalMatching = Number(totalMatchingRow?.total) || 0

  // ONE verified snapshot of the frozen cohort backs the headline and both splits: the headline is the kernel's
  // revenue in cents; by_status and by_product are slices of that same revenue at 4 places (salesAnalytics.ts),
  // so they add up to it exactly.
  const exportSnapshot = await readSalesReportSnapshot(c.env, {
    startDate: query.startDate || null,
    endDate: query.endDate || null,
    startTime: timeRange?.startTime || null,
    endTime: timeRange?.endTime || null,
    branchId: query.branchId || null,
    maxSaleId: snapshotMaxId,
  })
  const salesTotals = salesTotalsFromSnapshot(exportSnapshot)
  const byStatus = exportStatusSplitFromSnapshot(exportSnapshot)
  const byProduct = await exportProductSplitFromSnapshot(c.env, exportSnapshot)

  // Canonical SalesTotals.revenue_usd is already NET of customer refunds.
  // Export's accounting view displays the pre-refund net-sales line, refunds,
  // then the canonical net revenue so the visible equation is exact:
  //     Revenue - Refunds = Net Revenue
  // The old export subtracted refunds from salesTotals.revenue_usd a second
  // time, understating net revenue whenever any return existed.
  const totalRefundsUsd = salesTotals.refund_usd
  const revenueBeforeRefunds = round2(salesTotals.revenue_usd + totalRefundsUsd)
  const netRevenueUsd = salesTotals.revenue_usd
  const exportUser = c.get('user')
  const summary = {
    total_transactions: totalMatching,
    completed_transactions: Number(totalMatchingRow?.completed) || 0,
    revenue_usd: revenueBeforeRefunds,
    cogs_usd: salesTotals.cost_usd,
    gross_profit_usd: salesTotals.profit_usd,
    cost_missing_snapshot_lines: salesTotals.cost_missing_snapshot_lines,
    cost_known_lines: salesTotals.cost_known_lines,
    cost_complete: salesTotals.cost_complete,
    gross_margin_pct: netRevenueUsd > 0 ? round2((salesTotals.profit_usd / netRevenueUsd) * 100) : 0,
    total_discounts_usd: salesTotals.discount_usd,
    total_tax_usd: salesTotals.tax_usd,
    total_delivery_usd: salesTotals.delivery_usd,
    total_refunds_usd: totalRefundsUsd,
    net_revenue_usd: netRevenueUsd,
    // Owner, 20-21 Oct 2026: the same net revenue without Not Paid sales, and what those still owe.
    net_revenue_without_not_paid_usd: salesTotals.revenue_without_not_paid_usd,
    not_paid_owed_usd: salesTotals.not_paid_owed_usd,
    avg_order_usd: salesTotals.avg_order_usd,
  }
  // AL finding L4: the summary carries COGS, the delivery fee and net revenue,
  // so a profit that includes the courier cost would hand a cost viewer
  // without the courier-cost permission that cost by subtraction. Such a
  // caller gets goods profit, flagged.
  // (A caller without the cost grant loses every cost/profit key to the
  // acquisition-cost projection, as before.)
  const goodsProfitUsd = round2(netRevenueUsd - salesTotals.cost_usd)
  const summaryView = canViewCourierCost(exportUser) || !canViewAcquisitionCosts(exportUser) ? summary : { ...summary,
    gross_profit_usd: goodsProfitUsd,
    gross_margin_pct: netRevenueUsd > 0 ? round2((goodsProfitUsd / netRevenueUsd) * 100) : 0,
    profit_excludes_delivery: true }

  return c.json({
    period, summary: summaryView,
    by_status: byStatus,
    by_product: byProduct,
    sales: detailRows,
    total_matching: totalMatching,
    snapshot_max_id: snapshotMaxId,
    has_more: hasMore,
    next_cursor: nextCursor,
    truncated: false,
  })
})
export default app
