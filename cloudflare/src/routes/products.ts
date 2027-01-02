import { UndoConflictError, UNDO_RECORD_CHANGED_CODE, costRoundedGraphState, mergeCostContinuationGuard, mergeFingerprintDiffersOnlyByCostRounding, mergeStateFingerprintMatches, readMergeReviewGroups, mergeReviewGroupGuards } from '../lib/undoAppliers'
import { previewMergeCosts, MergeCostPreviewUnavailableError, type MergeCostStep, type MergeCostPreviewGraph, type MergeCostAuthority } from '../lib/productMergeCostPreview'
import { assertProductStatusInput, assertProductsActive, catalogProductSql, productStockGuardStatement, productHasStockSql, productStockGuardError, openSaleProductIds, PRODUCT_IN_OPEN_SALE_CODE } from '../lib/productStockGuard'
import { Hono, type Context } from 'hono'
import { executeStockTransaction, stockTransactionRefusal, stockTransactionStatementCount } from '../lib/stockTransaction'
import { acquisitionCostResponses, canEditAcquisitionCosts, canViewAcquisitionCosts, hasCatalogCostWrite, SUPPLIER_VIEW_REFUSAL, canViewSupplier, copyUnseenSupplier, dropUnseenBlankSupplier } from '../lib/acquisitionCostAccess'
import { roundMoney4 } from '../lib/moneyPrecision'
import { COUNTS_FOR_NO_OTHER_SQL, PRODUCT_SUPPLIER_REFUSAL, productSupplierChanged, SUPPLIER_DATES_REFUSALS, writeSupplierOnDates, type SupplierDate } from '../lib/productSupplierGate'
import { PRODUCT_DISCOUNT_PRICE_FIELDS, PRODUCT_DISCOUNT_PRICE_REFUSAL, PRODUCT_DISCOUNT_SELECT, keepStoredDiscountRendering, normalizeProductDiscountBody, productDiscountChanged, productDiscountWindowNeedsStored, productDiscountWindowRefusal } from '../lib/productDiscountGate'
import { enqueueImageNormalization } from '../lib/imageAudit'
import { getDb } from '../lib/db'
import { collectMergeProductIds, describeMergeFailure } from '../lib/mergeRouteLog'
import { getImportFencedDb, isImportMaintenanceFenceError } from '../lib/importMaintenanceFence'
import { INTRA_FAMILY_NAME_BARCODE_SQL, intraFamilyNameBarcodeSql,PRODUCT_LIST_MAX_PAGE_SIZE, pageFamiliesByKeys, paginateProductFamilies, paginateRankedIdFamilies, paginateTextFamilies, rankProductFamilies, typedOrderDrivenRead, typedOrderEligible, type FamilyGroupTotals, type FamilyPaginationOptions } from '../lib/familyPagination'
import { groupingPlan, type InventoryCheckGrouping } from '../lib/inventoryCheckGrouping'
import { nextPromotionEdge, readPromotionEdge, readRankedScope, type RankedScope } from '../lib/rankedScope'
import { listOrderIsStamped, listOrderRequest, readListProof, readStoredListOrder, STAMPED_ORDER, storedListOrder, type ListOrderRead } from '../lib/productListOrder'
import { loadLowStockConfig, lowStockThresholdSql, type LowStockConfig } from '../lib/lowStockSettings'
import { ImageOnlyQueryError, parseImageOnlyQuery, pushReceivedWindow, type ImageOnlyGrants, type ImageOnlyReceivedWindow } from '../lib/productImageOnlyQuery'
import { cachedJsonResponse, getVersionWithFallback, getVersionsWithFallback, bumpVersion, bumpVersions } from '../lib/cache'
import { cacheIdentity, deploymentId, isUnsafeVersion } from '../lib/cache'
import { unsafeVersionToken } from '../lib/cacheKey'
import { readDataEpoch, readSwitch } from '../lib/readSwitches'
import { matchLibraryImagesStrict } from '../lib/importImageMatch'
import { requireAuth, type SessionUser } from '../lib/auth'
import { hasPermission, getPermissionTier, getActionTier, getMergedPermissions, isAdminControlUser, type PermissionTier } from '../lib/permissions'
import { normalizeCatalogText, hasSuspiciousCatalogText } from '../lib/catalogText'
import { getMediaType, buildUniqueStoredName, sanitizeOriginalFileName } from '../lib/fileAssets'
import { persistClientImageVariants } from '../lib/imageVariantStore'
import { sanitizeMediaList } from '../lib/media'
import { buildInClause, chunkForBinding, selectInChunks } from '../lib/sqlBinding'
import { readStockLedgerKeyset } from '../lib/stockLedgerKeyset'
import { attachBeforeQty, buildStockLedgerQuery, decodeStockLedgerCursor, ledgerLeanTotals, ledgerPageFromEnd, loadMovementStockBalances, movementBalanceFields, type MovementStockBalance, type StockLedgerView } from '../lib/stockLedgerQuery'
import { laterOpenSets, type LaterOpenSet } from '../lib/stockRevertEffect'
import { buildStockInSessionListQuery, parseStockInSessionKey, readStockInSessionsPage, stockInSessionKeyCountSql, stockInSessionLineParams, stockInSessionLinesSql, STOCK_RECEIPT_TYPE_SQL } from '../lib/stockInSessionsQuery'
import { getProductSalesBreakdown, productLedgerGroups } from '../lib/productSalesLedger'
import { typedDateForStorage } from '../lib/batchCode'
import { CLEANUP_REMOVAL_APPLIER, removalHistoryStatement } from '../lib/productBulkRemoval'
import { businessToday, localRangeClockError, localDateExpr, localMonthExpr } from '../lib/businessDateWindow'
import { isPublicImageFormat, UNSUPPORTED_IMAGE_MESSAGE, validateUploadedBuffer, type DetectedUploadFormat } from '../lib/uploadSecurity'
import { checkRateLimit, getClientIp } from '../lib/rateLimit'
import { admitRequestBody } from '../lib/requestBodyGuard'
import { audit, buildAuditStatement, changedFields, isSecretShapedAuditKey } from '../lib/audit'
import { getPlanLimits } from '../lib/planTier'
import { countProductDataGaps, findOpenConflictMarkRequest, listProductDataGaps, parseProductConflictMarkInput, parseProductDataGapKind, preflightProductConflictMark, ProductConflictMarkError, readConfirmedValue, setProductConflictMark } from '../lib/productDataGaps'
import { fillProductDetails, listMissingDetails, BRAND_LIBRARY_CHANGED, dismissMissingDetails, mergeBrandSpellings, parseBrandMergeBody, parseDismissBody, parseProductFillBody, ProductFillError, replaceBrandRecorded } from '../lib/productFillDetails'
import { assertKnownProducts, parseProposalsFile, proposalsVersion, ProposalsError, PROPOSALS_MAX_BYTES, readProposals, removeProposals, saveProposals } from '../lib/productProposals'
import type { PossiblySameProductCluster, PossiblySameProductEntry } from '../lib/productIdentity'
import { absorbedBarcodes, keeperFollowsBarcode, listTwinDismissals, productIdsInOneCluster } from '../lib/productIdentity'
import { barcodeIdentityMatches, canonicalProductBarcode, findDuplicateProductGroups, findPossiblySameProductClusters, MIN_REAL_BARCODE_LENGTH, findSameIdentityProduct, identityBarcodeKey, identityBarcodeLeadingZeroFoldSql, isRealBarcode, normalizeProductClusterKey, sqliteNameKey, productsShareExactIdentity, resolveProductIdentityEdit } from '../lib/productIdentity'
import { lotRemainingSql } from '../lib/lotRemaining'
import { compareCosts, normalizeProductGroupName } from '../lib/productDetailRule'
import type { CostVerdict, MergedCostOutlier } from '../lib/productDetailRule'
import { captureProductMergeGroupGraph, productMergeGroupGraphGuard, type AtomicMergeGraphReceipt, prepareAtomicMergeGraphReceipt, buildAtomicMergeHistoryStatements, closeStockSessionsStatements, readOpenStockSessions, finalizeAtomicMergeHistory, mergeStateFingerprint, PRODUCT_MERGE_GROUP_ACTION_KIND, PRODUCT_MERGE_GROUP_CHILD_KIND, productMergeGroupPrefixFingerprint, registerMergeFold, registerProductMergeGroupRedo, MERGE_REPARENT_TABLES, TRANSFER_BATCH_IDENTITY_TRIGGER_SQL, TRANSFER_MEMBERS_IMMUTABLE_TRIGGER_SQL, type AtomicMergeKnownIds, type AtomicMergeStatement, type MergeRemoval, type MergeReversal, type MergeStockDisposition, type ProductMergeKeeperChoice } from '../lib/undoAppliers'
import { checkMergeWriteOff } from '../lib/stockKindRule'
import { INVALID_RESOLVE_CHOICES_CODE, KEEPER_CHOICE_BEFORE_SQL, MERGE_APPLIED_PROBE_SQL, ProductResolveChoiceError, RESOLVE_EDIT_PERMISSION_CODE, keeperChoiceBefore, keeperChoiceStatements, mergeFailedBody, parseProductResolveChoices, resolveChoicesTypeValues, resolveChoiceValues, type ProductResolveChoices, type ResolveChoiceValues } from '../lib/productResolveChoices'
import { createProductMergeClusterPlan, isMergePriceEditError, MERGE_COST_FIELDS, MERGE_PRICE_EDIT_CODE, MERGE_PRICE_EDIT_MESSAGE, MERGE_PRICE_FIELDS, mergePriceEditError, mergePriceOverrides, parseProductMergeClusterPlan, productMergeCaseKey, productMergeCasAssertion, productMergeNumericError, productMergeSourceUnmovedAssertion, MERGE_CONFLICT_RETRY, MERGE_REMOVE_STOCK_CODE, MERGE_REMOVE_STOCK_MESSAGE, productMergePlanKeeperMatches, productMergePlanSourceMemberMatches, resolveProductMergeClusterPlanEconomics, resolveProductMergeEconomics, type ProductMergeClusterPlan, type ProductMergeEconomics, type ProductMergeNumericIssue } from '../lib/productMerge'
import { sendTelegramEvent } from '../lib/telegram'
import { PRODUCT_EDIT_ALERT_HEADING, PRODUCT_MERGE_ALERT_HEADING, formatProductEditAlertLines, formatProductMergeAlertLines, productEditAlertFields } from '../lib/productEditAlert'
import { CATALOG_COST_DERIVE_SQL, COST_MIRROR_COLUMNS, HALF_UP_4DP, isCostRoundingOf, catalogCostRecomputeIfChangedSql, costEntryActorParams, costMirrorSql, typedCostEntriesBeforeWriteSql } from '../lib/catalogCostRecompute'
import { explicitCostReviewWritePlan, mergeCostOutcome, mergeCostReviewStatements, mergeCostAuthorityUsdSql, type MergeCostFallback, type MergeCostOutcome } from '../lib/productCostReview'
import { PRODUCT_MERGE_READ_BATCH_MAX_STATEMENTS, productMergeSourceExtent, readProductMergeCaseSnapshot, readProductMergeDependentLotSnapshots, planProductMergeCaseSnapshot, planProductMergeDependentLotSnapshots, runProductMergeReadBatch, type ProductMergeReadPlan } from '../lib/productMergeSnapshot'
import type { ProductMergeCaseSnapshot, ProductMergeLotSnapshot } from '../lib/productMergeSnapshot'
import { isMergeableLot, matchDuplicateLots,mergeLotReceivedDate, planFoldedLotMetadata, type MergeLotRow } from '../lib/productMergeLots'
import {
  PRODUCT_CONFLICT_MERGE_MANIFEST_VERSION,
  ProductConflictMergeValidationError,
  canonicalProductConflictJson,
  chooseProductConflictMergePair,
  parseProductConflictApplyRequest,
  parseProductConflictCaseKey,
  parseProductConflictPreviewRequest,
  productConflictCaseKey,
  productConflictOperationId,
  productConflictSha256,
  type ProductConflictEligibilityRow,
  type ProductConflictPreviewCase,
} from '../lib/productConflictMergeBatch'
import {
  PRODUCT_CONFLICT_ACTION_PAGE_MAX,
  PRODUCT_CONFLICT_ACTION_READ_CHUNK,
  PRODUCT_CONFLICT_ACTION_MAX_ACTIVE_DRAFTS,
  PRODUCT_CONFLICT_ACTION_MAX_GROUPS,
  PRODUCT_CONFLICT_ACTION_MAX_MEMBERS,
  PRODUCT_CONFLICT_ACTION_MAX_MEMBERS_PER_GROUP,
  PRODUCT_CONFLICT_ACTION_MAX_GROUP_DETAIL_BYTES,
  PRODUCT_CONFLICT_ACTION_MAX_GROUP_SOURCE_BYTES,
  PRODUCT_CONFLICT_ACTION_MAX_LOT_ROWS_PER_GROUP,
  PRODUCT_CONFLICT_ACTION_MAX_LOT_ROWS_PER_REVIEW,
  PRODUCT_CONFLICT_ACTION_MAX_REVIEW_DETAIL_BYTES,
  PRODUCT_CONFLICT_ACTION_PREVIEW_BODY_BYTES,
  buildProductConflictActionGroupPlans,
  canonicalizeProductConflictActionGroups,
  isProductConflictActionPreviewRequest,
  isProductConflictActionApplyRequest,
  parseProductConflictActionApplyRequest,
  parseProductConflictActionFinalizeRequest,
  parseProductConflictActionPreviewRequest,
  refuseProductConflictActionGroupDetail,
  type ProductConflictActionFinalizeResolution,
  type ProductConflictActionGroupPlan,
  type ProductConflictActionLotRow,
  type ProductConflictActionProductRow,
  type ProductConflictActionStockRow,
} from '../lib/productConflictActionGroups'
import { attachBatchCounts, BRANCH_ID_LIST_SQL, BRANCH_IDS_REFUSAL, parseBranchIds } from '../lib/productBatches'
import { readTaggedLotGroups } from '../lib/damagedLotActions'
import { maybeQueueForReview } from '../lib/reviewGate'
import { ProductRemoveError, parseProductRemovePlan, prepareProductRemovePlan, prepareProductRemoveReviewPlans,
  productRemoveApplyStatements, productRemovePlanDigest, productRemoveQueueStatements, productRemoveReviewQueueStatements,
  type ProductRemoveOperationRow } from '../lib/productDelete'
import { assertUpdatedAtMatch, getExpectedUpdatedAt, writeConflictResponse, WriteConflictError } from '../lib/conflictControl'
import { broadcast } from '../durable-objects/broadcastHub'
import { createBulkDeleteJob, getBulkDeleteJob, reapStalledBulkDeleteJobs } from '../lib/bulkDeleteEngine'
import { ADMIN_MAX_IMAGES_PER_PRODUCT, MAX_IMAGES_PER_PRODUCT } from '../lib/importImageMatch'
import { loadActivePromotionRules, productPromotedSql, productDiscountActiveSql, anyRuleAppliesSql, singleRuleAppliesSql } from '../lib/promotionRulesSql'
import { normalizePromotionRule, isRuleActive, type PromotionRule } from '../lib/promotionRules'
import {
  computeRenameImpact,
  applyRenameCarry,
  removeLiveLookupValue,
  buildLiveLookupMutationPlan,
  buildBrandLibraryMutationPlan,
  type RenameKind,
} from '../lib/renameCascade'
import {
  buildIssueStateClauses,
  compactSearchText,
  normalizeSearchText,
  normalizedBarcodeSql,
} from '../lib/searchMatch'
import { buildFamilyRelevanceOrderSql, buildProductSearchQuery, parseRankedIds, searchCandidateRead } from '../lib/productSearchQuery'
import { omitUnchangedProductImageFields, productImageFieldsChanged, productImageFieldsChangedResolved, resolveProductImageFields, ProductImageAssetError, productPicturesSinceSeen } from '../lib/productImagePermission'
import type { Env } from '../index'
import type { ReviewAlertHook } from '../lib/reviewAlert'

const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()

// Pure statement builder shared by the rename path (syncLinkedProductNameSnapshots,
// batched through db.batch below) and the merge path (foldDuplicateProductInto,
// which pushes these onto its own atomic statements array so a merge commit and
// its name-snapshot repair land in the SAME transaction -- see MERGE_REPARENT_TABLES
// in lib/undoAppliers.ts for the sibling table-list this must stay aligned with).
// sale_amendments is deliberately excluded: it is an append-only snapshot table
// (migration 0115's trigger refuses any UPDATE).
function linkedProductNameSnapshotStatements(ids: number[], productName: string | null): Array<{ sql: string; params: Record<string, unknown> }> {
  if (!ids.length || productName == null) return []
  const placeholders = ids.map((_, index) => `@id${index}`).join(',')
  const params: Record<string, unknown> = { productName }
  ids.forEach((id, index) => { params[`id${index}`] = id })
  return [
    { sql: `UPDATE sale_items SET product_name = @productName WHERE product_id IN (${placeholders})`, params },
    { sql: `UPDATE inventory_movements SET product_name = @productName WHERE product_id IN (${placeholders})`, params },
    { sql: `UPDATE return_items SET product_name = @productName WHERE product_id IN (${placeholders})`, params },
    { sql: `UPDATE stock_transfers SET product_name = @productName WHERE product_id IN (${placeholders})`, params },
    { sql: `UPDATE damaged_stock_lots SET product_name = @productName WHERE product_id IN (${placeholders})`, params },
    { sql: `UPDATE return_replacement_items SET product_name = @productName WHERE product_id IN (${placeholders})`, params },
    { sql: `UPDATE stock_row_moves SET source_product_name = @productName WHERE source_product_id IN (${placeholders})`, params },
    { sql: `UPDATE stock_row_moves SET destination_product_name = @productName WHERE destination_product_id IN (${placeholders})`, params },
  ]
}

async function syncLinkedProductNameSnapshots(env: Env, productIds: number[], productName: string): Promise<void> {
  if (!productIds.length) return
  const db = getDb(env)
  for (const ids of chunkForBinding([...new Set(productIds)], 1)) {
    // Update only rows carrying a stable product id. Name-only/null-id rows
    // remain untouched so ambiguous legacy conflicts stay visible for review.
    await db.batch(linkedProductNameSnapshotStatements(ids, productName))
  }
}
// The real backend requires auth on GET /api/products/search (this is
// internal admin/POS catalog search) -- a real, confirmed gap: an earlier
// version of this port left it fully public. GET /api/portal/catalog/
// products/search is the actually-public equivalent, in routes/portal.ts.
app.use('*', requireAuth)
app.use('*', acquisitionCostResponses)
// A 5xx on a merge / Resolve route (or an edit that folds a twin) writes one
// structured line with the route, the product ids and the error text. Inline,
// not a lib middleware: the body is read here only for the two plain-JSON merge
// POSTs. The bulk preview/finalize handlers meter the raw stream themselves
// (admitRequestBody), which a body already consumed here would break.
// Owner, 5 Oct 2026 (evening): a product edit or merge by someone who is not an administrator is announced on
// Telegram (bilingual, Alerts topic, the telegram_products_enabled switch). Never blocks or fails the request.
function announceProductAlert(c: { env: Env; executionCtx: { waitUntil(promise: Promise<unknown>): void } }, user: SessionUser | null | undefined, heading: string, lines: string[]): void {
  if (!user || isAdminControlUser(user)) return
  c.executionCtx.waitUntil(Promise.resolve(sendTelegramEvent(c.env, { type: 'products', heading, lines }))
    .catch((error) => console.error('[telegram] product alert failed', error)))
}
// A removal request is queued by its own insert, not through maybeQueueForReview, so it announces itself here, only
// after its batch committed (never for a replayed request). The hook is absent in tests that do not install it.
async function announceQueuedProductRemoval(env: Env, user: SessionUser, productId: number): Promise<void> {
  const hook = (globalThis as unknown as Record<symbol, ReviewAlertHook | undefined>)[Symbol.for('business-os.review-alert.v1')]
  try {
    await hook?.announce(env, {
      kind: 'created',
      row: { section: 'products', action_type: 'delete', entity_type: 'product', entity_id: productId, payload_json: '{}', requested_by_name: actorSnapshot(user) },
    })
  } catch { /* an alert never fails the request it announces */ }
}
const MERGE_ROUTE_PATH = /\/(?:merge-duplicates|possible-duplicates\/merge)(?:\/|$|-)/
const MERGE_JSON_BODY_PATH = /\/(?:merge-duplicates|possible-duplicates\/merge)$/
// The committing merge endpoints. Preview, review and finalize requests never reach it, a refused or replayed
// request sends nothing, and a response that made no progress sends nothing.
const MERGE_ALERT_PAIR_PATH = /\/possible-duplicates\/merge$/
const MERGE_ALERT_BULK_PATH = /\/(?:merge-duplicates|possible-duplicates\/merge-batch)$/
app.use('*', async (c, next) => {
  await next()
  const user = c.get('user')
  if (c.req.method !== 'POST' || !user || isAdminControlUser(user) || c.res.status >= 300) return
  const pair = MERGE_ALERT_PAIR_PATH.test(c.req.path)
  if (!pair && !MERGE_ALERT_BULK_PATH.test(c.req.path)) return
  try {
    const body = await c.res.clone().json().catch(() => null) as Record<string, unknown> | null
    if (!body || body.success === false || body.replayed === true || body.madeProgress === false) return
    let kept: string | null = null
    let merged: string | null = null
    if (pair && Number.isSafeInteger(Number(body.keptId)) && Number.isSafeInteger(Number(body.mergedId))) {
      const names = await getDb(c.env).prepare('SELECT id, name FROM products WHERE id IN (@a, @b)').all<{ id: number; name: string | null }>({ a: Number(body.keptId), b: Number(body.mergedId) })
      kept = names.find((row) => Number(row.id) === Number(body.keptId))?.name ?? null
      merged = names.find((row) => Number(row.id) === Number(body.mergedId))?.name ?? null
    }
    announceProductAlert(c, user, PRODUCT_MERGE_ALERT_HEADING, formatProductMergeAlertLines({ kept, merged, by: actorSnapshot(user) }))
  } catch (error) {
    console.error('[telegram] product merge alert failed', error)
  }
})
app.use('*', async (c, next) => {
  const folds = c.req.method === 'PUT' && /\/\d+$/.test(c.req.path)
  const watched = MERGE_ROUTE_PATH.test(c.req.path) || folds
  const body = watched && c.req.method === 'POST' && MERGE_JSON_BODY_PATH.test(c.req.path) ? await c.req.json().catch(() => null) : null
  await next()
  if (!watched || c.res.status < 500) return
  try {
    console.error(describeMergeFailure({
      method: c.req.method, path: c.req.path, status: c.res.status,
      productIds: collectMergeProductIds(c.req.path, c.req.query(), body), error: c.error,
    }))
  } catch {
    // Logging must never turn one failure into two.
  }
})

// Fallback for GET /zero-quantity-candidates when no
// `product_zero_qty_delete_threshold_days` setting has ever been saved
// (fresh install, or an admin who's never touched this feature's config).
// 30 days mirrors the kind of "sold out a while ago, not just today"
// window this feature's spec (progress.md part 91) had in mind -- long
// enough that a normal restock-in-progress product doesn't show up as a
// deletion candidate the day after it happens to hit 0.
const DEFAULT_ZERO_QTY_THRESHOLD_DAYS = 30

// The rest of productHasStockSql() for a list that already holds only products whose stock_quantity cache is 0, grouped over `branch_stock bs`: no non-zero
// branch row, no non-zero lot (the non-zero lot rows come from the partial index of migration 0330, so the lots are read once, not per product), no damaged lot.
const ZERO_QUANTITY_NO_STOCK_HAVING_SQL = `COUNT(CASE WHEN bs.quantity <> 0 THEN 1 END) = 0
  AND p.id NOT IN (SELECT pb.variant_product_id FROM product_batches pb WHERE pb.variant_product_id IS NOT NULL
    AND pb.id IN (SELECT bbs.batch_id FROM branch_batch_stock bbs INDEXED BY idx_branch_batch_stock_nonzero WHERE bbs.quantity <> 0))
  AND NOT EXISTS (SELECT 1 FROM damaged_stock_lots dl WHERE dl.product_id = p.id AND dl.quantity_remaining <> 0)`

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

// insertRow/updateRow/syncProductImageGallery/defaultBranchId/cleanPayload/
// clampNegativeStockQuantity/tableColumns/nowIso/PRODUCT_SKIP_KEYS moved to
// lib/productWrites.ts (part 152) so lib/reviewApply.ts's Products
// appliers can replay an approved create/update through the EXACT same
// write path this route uses directly, without lib/ importing from
// routes/ (a route file pulls in Hono/auth/rate-limiting that a pure lib
// module has no business depending on, and it broke the pure-source test
// harness that loads lib/ files in isolation). Re-exported here so no
// other call site in this file needed to change its import path -- see
// lib/productWrites.ts for the full comments this code used to carry.
import {
  PRODUCT_SKIP_KEYS, nowIso, tableColumns, clampNegativeStockQuantity,
  cleanPayload, insertRow, updateRow, syncProductImageGallery, defaultBranchId,
  seedBranchStockForNewProduct, seedInitialBatchForNewProduct, isImageOnlyWritePayload, restrictToImageOnlyFields,
  normalizeMultiValue, replaceFirstMultiValue, validateProductImageGallery, validatePreservedProductImageGallery, ProductImageLimitError, foldBarcodeInput,
} from '../lib/productWrites'
import { actorSnapshot, actorId } from '../lib/actorSnapshot'
import { branchRedirectTarget } from '../lib/branchRedirectWrite'
import { createProductWithInitialStock, productCreateDestination, productCreateErrorResponse, prepareProductMoneyWrite, readProductMoneyPlan, ProductMoneyWriteError, PRODUCT_MONEY_PLAN, PRODUCT_MONEY_VERSION, keepProductEditChanges, productFieldClashes, productClashSentence, keepRestorableProductFields, seenFromOwnLastEdit, productEditIsCovered, sameProductValue, PRODUCT_EDIT_PAIRS,type ProductFieldChange } from '../lib/productWrites'
export {
  PRODUCT_SKIP_KEYS, nowIso, tableColumns, clampNegativeStockQuantity,
  cleanPayload, insertRow, updateRow, syncProductImageGallery, defaultBranchId,
  seedBranchStockForNewProduct, seedInitialBatchForNewProduct,
}

function imageLimitForUser(user: SessionUser): number {
  return isAdminControlUser(user) ? ADMIN_MAX_IMAGES_PER_PRODUCT : MAX_IMAGES_PER_PRODUCT
}

async function validateImageGalleryPayload(
  env: Env,
  user: SessionUser,
  body: Record<string, unknown>,
  productId?: string,
): Promise<ProductImageLimitError | null> {
  if (!('image_gallery' in body)) return null
  try {
    body.image_gallery = validateProductImageGallery(body.image_gallery, imageLimitForUser(user))
    return null
  } catch (error) {
    if (error instanceof ProductImageLimitError) {
      // Existing admin galleries can be preserved/reordered/reduced by a
      // normal editor, but the editor cannot introduce a fourth/fifth path.
      if (productId && !isAdminControlUser(user)) {
        const rows = await getDb(env).prepare(`
          SELECT image_path FROM product_images
          WHERE product_id = @id
          ORDER BY sort_order ASC, id ASC
        `).all<{ image_path: string }>({ id: productId })
        const preserved = validatePreservedProductImageGallery(
          body.image_gallery,
          rows.map((row) => row.image_path),
          ADMIN_MAX_IMAGES_PER_PRODUCT,
        )
        if (preserved) {
          body.image_gallery = preserved
          return null
        }
      }
      return error
    }
    throw error
  }
}

async function loadProductImageState(env: Env, productId: string): Promise<{ image_path: string | null; image_gallery: string[] } | null> {
  const db = getDb(env)
  const product = await db.prepare('SELECT image_path FROM products WHERE id = @id')
    .get<{ image_path: string | null }>({ id: productId })
  if (!product) return null
  const gallery = await db.prepare(`
    SELECT image_path FROM product_images
    WHERE product_id = @id
    ORDER BY sort_order ASC, id ASC
  `).all<{ image_path: string }>({ id: productId })
  return { image_path: product.image_path, image_gallery: gallery.map((row) => row.image_path) }
}

function imagePermissionDenied(user: SessionUser, changed: boolean, imageOnlyEdit = false): boolean {
  return changed && !imageOnlyEdit && getActionTier(user, 'products', 'image') === 'none'
}

// ---------------------------------------------------------------------------
// Surface-scoped product reads
// ---------------------------------------------------------------------------
// /search and /bootstrap are shared endpoints: the Products page, POS and
// Inventory all read products through them. That sharing is fine -- what was
// NOT fine was applying a PRODUCTS-PAGE display restriction
// (`products_image_only`, which exists so a photo-uploader sees pictures and
// not pricing) to every caller regardless of which page was asking. A cashier
// granted {pos, sales} plus `products_image_only` had every catalog row
// stripped to five fields, and POS came back empty. Reported as "for
// employees and other roles, i enter pos, and it says No Data Found", and
// correctly pushed back on as "these are two separate pages -- why is a
// Products image-upload permission affecting POS?".
//
// So the caller now says which SURFACE it is reading for, and each surface is
// gated by its own page permission:
//
//   pos       -> requires `pos`;        never field-restricted.
//   inventory -> requires `inventory`;  never field-restricted.
//   products  -> requires `products` OR `products_image_only`; field-restricted
//                only for the image-only case.
//
// Declaring a surface can never ESCALATE: a caller claiming `surface=pos`
// without the `pos` permission is refused outright rather than quietly
// downgraded, so this is a scoping mechanism, not a trust boundary hole.
// The default stays `products`, so any caller that predates this parameter
// behaves exactly as the Products page always did.
export type ProductReadSurface = 'products' | 'pos' | 'inventory'

export function parseProductReadSurface(raw: unknown): ProductReadSurface {
  const value = String(raw ?? '').trim().toLowerCase()
  if (value === 'pos') return 'pos'
  if (value === 'inventory') return 'inventory'
  return 'products'
}

// POS deliberately asks the first catalog bootstrap for products + branches
// only, then loads the heavier faceted filter vocabulary after the route is
// interactive.  Keep the default metadata-on contract for older callers,
// while making `metadata=0` an actual server-side query gate (previously the
// parameter was sent by POS but ignored here, so the bootstrap still ran six
// facet GROUP BY queries plus a second promotion-rule read, then POS fetched
// the same facets again from /filters).
export function shouldLoadProductBootstrapMetadata(raw: unknown): boolean {
  return String(raw ?? '').trim() !== '0'
}

/** Null when allowed; an error message when this user may not read that surface. */
export function productSurfaceDenialReason(user: SessionUser, surface: ProductReadSurface): string | null {
  if (surface === 'pos') {
    return hasPermission(user, 'pos') || getActionTier(user, 'sales', 'view') === 'full'
      ? null
      : 'You do not have permission to use POS'
  }
  if (surface === 'inventory') {
    return getActionTier(user, 'inventory', 'view') !== 'none'
      ? null
      : 'You do not have permission to view Inventory'
  }
  return getActionTier(user, 'products', 'view') !== 'none' || hasPermission(user, 'products_image_only')
    ? null
    : 'You do not have permission to view Products'
}

// The image-only field restriction is a PRODUCTS-PAGE concern and applies on
// that surface only. Whether the user happens to hold `pos` or `inventory` is
// irrelevant here now -- those surfaces are simply never restricted, which is
// what makes the pages genuinely independent instead of relying on this
// predicate remembering to exclude every other page's permission.
function isImageOnlyRead(user: SessionUser, surface: ProductReadSurface): boolean {
  if (surface !== 'products') return false
  if (!hasPermission(user, 'products_image_only')) return false
  return getActionTier(user, 'products', 'view') === 'none'
}

// The ONE image-only list read, shared by /search and /bootstrap. It never goes
// through the shared response cache (that cache is keyed by URL, not by user, so
// a payload built for one grant set could be served to another), validates every
// parameter against the caller's grants (lib/productImageOnlyQuery.ts) and
// returns only what the role may see: projected rows, the page counters and the
// filter options for the fields it is granted. promotion_rules never ride along.
type ImageOnlyFacetCacheContext = {
  requestUrl: string
  waitUntil(promise: Promise<unknown>): void
}

function imageOnlyFacetCacheContext(c: Context): ImageOnlyFacetCacheContext | undefined {
  try {
    const ctx = c.executionCtx
    if (!ctx || typeof ctx.waitUntil !== 'function' || typeof c.req.url !== 'string') return undefined
    return { requestUrl: c.req.url, waitUntil: (promise) => ctx.waitUntil(promise) }
  } catch {
    return undefined
  }
}

type ImageOnlyList = {
  items: Array<Partial<Record<string, unknown>>>
  total: number
  page: number
  pageSize: number
  totalPages: number
  facets: { categories?: string[]; brands?: string[] }
  grants: ImageOnlyGrants
}

async function loadImageOnlyList(env: Env, user: SessionUser, rawQuery: Record<string, string>, extraKeys: readonly string[] = [], facetCache?: ImageOnlyFacetCacheContext, listScope?: () => Promise<RankedScope | undefined>): Promise<ImageOnlyList> {
  const mergedPermissions = getMergedPermissions(user)
  const { query, received, grants } = parseImageOnlyQuery(rawQuery, mergedPermissions, extraKeys)
  // Only a plain list (nothing typed, no filter) may take its order from the kept walk; storedListOrder refuses any other statement too.
  const plain = !query.query && !query.category && !query.brand && !query.stockState && !received.receivedFrom && !received.receivedTo
  const payload = await searchImageOnlyProductsWithIndexFallback(env, query, {
    received, facets: { brand: grants.brand, category: grants.category }, facetCache,
  }, plain ? await listScope?.() : undefined)
  return {
    items: payload.items.map((item) => restrictToImageOnlyFields(item as Record<string, unknown>, mergedPermissions)),
    total: payload.total,
    page: payload.page,
    pageSize: payload.pageSize,
    totalPages: payload.totalPages,
    facets: payload.facets ?? {},
    grants,
  }
}

function imageOnlyQueryErrorResponse(c: Context, error: unknown): Response {
  if (!(error instanceof ImageOnlyQueryError)) throw error
  return c.json({ error: error.code, code: error.code, parameter: error.parameter }, error.status)
}

// /filters has no `surface` parameter, so the vocabulary is projected only for a
// reader whose single route into the catalog is the image-only Products role.
// Anyone who can also read POS, Inventory or Promotions needs the full lists.
function isImageOnlyVocabularyUser(user: SessionUser): boolean {
  return isImageOnlyRead(user, 'products')
    && productSurfaceDenialReason(user, 'pos') !== null
    && productSurfaceDenialReason(user, 'inventory') !== null
    && getActionTier(user, 'promotions', 'view') === 'none'
}

function projectVocabularyForImageOnly(vocabulary: Awaited<ReturnType<typeof loadProductFilters>>, user: SessionUser) {
  const grants = getMergedPermissions(user)
  return {
    brands: grants.products_image_only_show_brand === true ? vocabulary.brands : [],
    categories: grants.products_image_only_show_category === true ? vocabulary.categories : [],
    units: [], suppliers: [], tags: [], promotions: [], initials: [],
  }
}

// Scoped by the SAME active filters as searchProductsPayload (branch,
// brand, category, supplier, stock state, group state, search text) --
// with `initial` itself forced to 'all' so the alphabet bar shows every
// letter that's reachable under the current filters, not just the one
// currently selected. Mirrors routes/inventory.ts's already-fixed
// getInventoryProductMetadata()/appendInventoryProductFilters() pattern.
//
// Before this fix, brand/category/unit/supplier lists and the alphabet
// bar's counts were computed globally across *every* active product,
// ignoring whatever branch/brand/stock/etc. filters the caller had
// applied. That let the alphabet bar (and brand/category dropdowns) show
// letters/values with nonzero counts that had zero actual matches once
// the real filtered query ran -- surfacing as "the letter bar shows data
// but the list below says No data found" in POS and Products.
// Real, confirmed bug (Part 90 "Brand filter option sometimes vanishes
// when picked"): this function used to build ONE filters object (`initial`
// excluded, every other active filter -- including brand/category/unit/
// supplier's OWN currently-selected value -- included) and reuse it for
// every dropdown's option query. That's correct cross-filtering for every
// OTHER facet (picking a brand should narrow which categories show up) but
// wrong for a facet's OWN option list: once "MAC" was picked as the brand
// filter, the brand-options query itself was also scoped to `brand = 'mac'`
// (buildSearchFilters has no way to know "skip this one field"), so the
// dropdown's own option list collapsed to just the one already-selected
// value -- every other brand appeared to "vanish" the moment you picked one.
// Confirmed against real SQLite in scripts/test-search-500-repro.cjs before
// this fix (3 brands seeded, `brand: 'MAC'` in the query -> dropdown query
// returned only `['MAC']`) and after (all 3 still returned).
//
// Fix: compute each facet's own WHERE/params with THAT field's own value
// excluded from the query passed to buildSearchFilters, while every other
// active filter (search term, stock state, the other three facets, branch,
// group, created-date) still narrows it -- standard faceted-search
// behavior. `initial` was already excluded this same way for every facet
// (so the A-Z bar doesn't collapse to one letter); this just extends the
// same "exclude only the field this query is FOR" rule to brand/category/
// unit/supplier instead of blanket-excluding none of them.
function buildFilterVariants(query: Record<string, string>, lowStock: LowStockConfig) {
  const base = { ...query, initial: 'all' }
  return {
    brands: buildSearchFilters({ ...base, brand: '' }, lowStock),
    categories: buildSearchFilters({ ...base, category: '' }, lowStock),
    units: buildSearchFilters({ ...base, unit: '' }, lowStock),
    suppliers: buildSearchFilters({ ...base, supplier: '' }, lowStock),
    tags: buildSearchFilters({ ...base, tag_label: '' }, lowStock),
    initials: buildSearchFilters(base, lowStock),
  }
}

// The cacheable half of the vocabulary: the five product facets and the initials. The promotion list is time-dependent (rules are active by date) and is read per request, outside the cache entry.
async function loadProductFilterFacets(env: Env, query: Record<string, string> = {}) {
  const db = getDb(env)
  // Real, confirmed bug (live user report + screenshot): after clearing
  // the search box in POS, the A-Z initial bar stayed stuck showing only
  // the one letter that matched the just-cleared search term, instead of
  // resetting to every letter in the catalog. Root cause: `query` here is
  // whatever the caller's current product-list request was (including its
  // free-text search), and this metadata call is only re-run when a
  // *structural* filter (branch/brand/category/stock/etc.) changes -- not
  // on every search keystroke -- so whatever search text happened to be
  // active the last time this ran got permanently baked into the initial/
  // brand/category option lists until the next structural-filter change,
  // long after the search itself was cleared or edited.
  // Fix: this function answers "what filter OPTIONS exist", not "what
  // matches the current free-text search" -- those are a different
  // question (the actual product list query still applies the search
  // separately). Stripping the free-text term here keeps every filter
  // facet (brand/category/unit/supplier/initial) scoped to the real
  // structural filters only, same stable behavior Products.tsx's own
  // filter-meta cache already relies on, so it can never again go stale
  // relative to a search box the caller doesn't track in its refresh key.
  // `search` is listed alongside query/q because buildSearchFilters now
  // honors it as a third alias (see its own comment there) -- if it were
  // left in, this facet-metadata call would silently start narrowing by a
  // free-text term again, the exact staleness this strip exists to prevent.
  const { query: _searchTerm, q: _searchTermAlt, search: _searchTermAlias, ...structuralQuery } = query
  const variants = buildFilterVariants(structuralQuery, await loadLowStockConfig(env))
  const sql = (f: ReturnType<typeof buildSearchFilters>) => `WHERE ${f.where.join(' AND ')}`
  const joinSql = filterJoinSql

  // GROUP BY the case/whitespace-normalized value rather than plain DISTINCT
  // -- DISTINCT on trim(p.brand) still compares byte-for-byte, so imported
  // data with inconsistent casing (e.g. "Ariana" vs "ARIANA") produced two
  // dropdown rows that render identically but are different filter values
  // (reported as duplicate/near-duplicate options in the Brand filter).
  // MIN() over each normalized group picks one deterministic casing.
  // The five dropdown lists that share one WHERE (all five, when no filter is set) are ONE scan: the distinct trimmed values of each field, folded by lower(trim) in SQL
  // exactly as the per-field GROUP BY did (MIN of each group, ordered by its lower-case). The initials join that scan when they share its WHERE, otherwise they are their own grouped read.
  // One db.batch: one D1 call.
  const facetFields = ['brand', 'category', 'unit', 'supplier', 'tag_label'] as const
  const variantOf = { brand: variants.brands, category: variants.categories, unit: variants.units, supplier: variants.suppliers, tag_label: variants.tags }
  const facetGroups = new Map<string, { variant: ReturnType<typeof buildSearchFilters>; fields: Array<typeof facetFields[number]> }>()
  for (const field of facetFields) {
    const variant = variantOf[field]
    const key = JSON.stringify([joinSql(variant), sql(variant), variant.params])
    const group = facetGroups.get(key)
    if (group) group.fields.push(field)
    else facetGroups.set(key, { variant, fields: [field] })
  }
  const groupList = [...facetGroups.values()]
  const initialsGroup = facetGroups.get(JSON.stringify([joinSql(variants.initials), sql(variants.initials), variants.initials.params]))
  const INITIAL = 'upper(substr(trim(p.name), 1, 1))'
  const PRODUCTS_BY_NAME = `COUNT(DISTINCT COALESCE(NULLIF(p.name_key, ''), CAST(p.id AS TEXT)))`
  const facetRead = (group: typeof groupList[number]) => {
    const withInitials = group === initialsGroup
    const raw = group.fields.map((field) => `json_group_array(DISTINCT trim(p.${field})) FILTER (WHERE trim(COALESCE(p.${field}, '')) <> '') AS ${field}`)
    const folded = group.fields.map((field) => `(SELECT json_group_array(value) FROM (SELECT MIN(j.value) AS value FROM raw, json_each(raw.${field}) j GROUP BY lower(j.value) ORDER BY lower(MIN(j.value)))) AS ${field}`)
    if (withInitials) {
      // A product without a name has no initial, but its brand and the other fields still count.
      raw.unshift(`${INITIAL} AS initial`, `${PRODUCTS_BY_NAME} AS count`)
      folded.unshift(`(SELECT json_group_array(json_object('initial', initial, 'count', count)) FROM (SELECT initial, count FROM raw WHERE initial <> '' ORDER BY initial)) AS initials`)
    }
    return { sql: `WITH raw AS MATERIALIZED (SELECT ${raw.join(', ')} FROM products p ${joinSql(group.variant)} ${sql(group.variant)}${withInitials ? ` GROUP BY ${INITIAL}` : ''}) SELECT ${folded.join(', ')}`, params: group.variant.params }
  }
  const reads = await db.batch([
    ...groupList.map(facetRead),
    ...(initialsGroup ? [] : [{ sql: `
      SELECT ${INITIAL} AS initial,
             ${PRODUCTS_BY_NAME} AS count
      FROM products p
      ${joinSql(variants.initials)}
      ${sql(variants.initials)}
        AND trim(COALESCE(p.name, '')) <> ''
      GROUP BY ${INITIAL}
      ORDER BY initial ASC
    `, params: variants.initials.params }]),
  ])
  const lists: Record<string, Array<{ value: string }>> = {}
  let initials = (initialsGroup ? [] : reads[groupList.length]?.results ?? []) as Array<{ initial: string; count: number }>
  groupList.forEach((group, index) => {
    const row = (reads[index]?.results?.[0] ?? {}) as Record<string, string | null>
    for (const field of group.fields) lists[field] = (JSON.parse(row[field] || '[]') as string[]).map((value) => ({ value }))
    if (group === initialsGroup) initials = JSON.parse(row.initials || '[]')
  })
  const brands = lists.brand
  const categories = lists.category
  const units = lists.unit
  const suppliers = lists.supplier
  const tags = lists.tag_label

  const values = (rows: Array<{ value: string }> = []) => rows.map((row) => row.value).filter(Boolean)
  return {
    brands: values(brands),
    categories: values(categories),
    units: values(units),
    suppliers: values(suppliers),
    tags: values(tags),
    initials: (initials || []).map((row) => ({ initial: row.initial, value: row.initial, label: row.initial, count: row.count })),
  }
}

// G1's "by promotion" filter needs the live rule list as a facet vocabulary (id + title), same role the other facet lists play.
async function loadPromotionFacet(env: Env) {
  const activeRules = await loadActivePromotionRules(getDb(env))
  return activeRules.map((rule) => ({ id: rule.id, title: rule.title || `#${rule.id}`, rule_type: rule.rule_type }))
}

// The whole vocabulary, in the key order the response has always had.
function withPromotionFacet(facets: Awaited<ReturnType<typeof loadProductFilterFacets>>, promotions: Awaited<ReturnType<typeof loadPromotionFacet>>) {
  return { brands: facets.brands, categories: facets.categories, units: facets.units, suppliers: facets.suppliers, tags: facets.tags, promotions, initials: facets.initials }
}

async function loadProductFilters(env: Env, query: Record<string, string> = {}) {
  const [facets, promotions] = await Promise.all([loadProductFilterFacets(env, query), loadPromotionFacet(env)])
  return withPromotionFacet(facets, promotions)
}

// Ported from backend/src/routes/products.ts's attachBranchStock. The
// cloudflare product list/search query never selected anything resembling
// this, so every product row was missing `branch_stock` entirely --
// Products.tsx's getProductBranchQuantity() reads `product.branch_stock`,
// found nothing, and the branch column/filter always showed empty/0
// regardless of real per-branch stock.
async function attachBranchStock(env: Env, products: Array<Record<string, unknown>>) {
  const ids = Array.from(new Set(products.map((p) => Number(p.id)).filter((id) => Number.isFinite(id) && id > 0)))
  if (!ids.length) return products
  const db = getDb(env)
  // One `IN (...)` over every product on the page is exactly what took
  // GET /api/products down in production ("too many SQL variables at
  // offset 415" -- the 101st placeholder of this very query). A page is
  // 20 FAMILIES, and a family expands to every same-name row, so the id
  // count is unbounded no matter how small pageSize is. See sqlBinding.ts.
  //
  // Branch rows are read once and joined in JS rather than re-selected per
  // chunk: `branches` is a handful of rows and repeating them per chunk
  // would multiply reads for no gain.
  const branches = await db.prepare(`
    SELECT id, name, role, is_active FROM branches WHERE is_active = 1 ORDER BY is_default DESC, id ASC
  `).all<{ id: number; name: string; role: string | null; is_active: number }>()
  const stockRows = await selectInChunks(ids, 0, (chunk) => {
    const { sql, params } = buildInClause('id', chunk)
    return db.prepare(`
      SELECT product_id, branch_id, COALESCE(quantity, 0) AS quantity
      FROM branch_stock
      WHERE product_id IN (${sql})
    `).all<{ product_id: number; branch_id: number; quantity: number }>(params)
  })

  const quantityByProductBranch = new Map<string, number>()
  const quantityByProduct = new Map<number, number>()
  for (const row of stockRows) {
    quantityByProductBranch.set(`${row.product_id}:${row.branch_id}`, row.quantity)
    quantityByProduct.set(row.product_id, (quantityByProduct.get(row.product_id) || 0) + (Number(row.quantity) || 0))
  }
  // Every active branch is listed for every product, present in
  // branch_stock or not -- that is what the previous LEFT JOIN produced,
  // and Products.tsx's branch column reads a missing branch as "no data"
  // rather than "zero".
  return products.map((product) => {
    const productId = Number(product.id)
    return {
      ...product,
      // Preserve the all-branch total contract, including inactive branches.
      // The cached product column can drift; reads already loaded this ledger.
      stock_quantity: quantityByProduct.get(productId) || 0,
      branch_stock: branches.map((branch) => ({
        branch_id: branch.id,
        branch_name: branch.name,
        // The till decides "can sell" from the role carried here, never from the
        // name (a renamed Warehouse is still the selling branch). NULL until the
        // identity backfill; consumers then fall back to the name as before.
        branch_role: branch.role ?? null,
        branch_active: branch.is_active,
        quantity: quantityByProductBranch.get(`${productId}:${branch.id}`) || 0,
      })),
    }
  })
}

// Same read-side gap as attachBranchStock originally had, but for images:
// syncProductImageGallery() (below) already writes every gallery image to
// `product_images`, and catalog.ts's public-portal route already reads
// galleries back from that same table -- but this internal search/list
// endpoint (what Products.tsx's edit form actually loads from) never did,
// so it only ever returned the single `image_path` column. Net effect:
// re-opening the edit form for a product with a saved 3-image gallery
// showed just 1 image, and saving from that state (syncProductImageGallery
// replaces the gallery wholesale) silently deleted the other 2 from the
// database -- the "gallery doesn't persist past the first image" symptom
// was actually this missing read, undoing the write-side fix on every
// re-edit. Mirrors catalog.ts's exact fallback rule (gallery from
// product_images, else the single image_path) so both read paths agree.
async function attachImageGallery(env: Env, products: Array<Record<string, unknown>>) {
  const ids = Array.from(new Set(products.map((p) => Number(p.id)).filter((id) => Number.isFinite(id) && id > 0)))
  if (!ids.length) return products
  const db = getDb(env)
  // Same unbounded-`IN` hazard as attachBranchStock above; sort order is
  // per product, so chunking cannot reorder a product's own images.
  const rows = await selectInChunks(ids, 0, (chunk) => {
    const { sql, params } = buildInClause('id', chunk)
    return db.prepare(`
      SELECT product_id, image_path
      FROM product_images
      WHERE product_id IN (${sql})
      ORDER BY sort_order ASC, id ASC
    `).all<{ product_id: number; image_path: string }>(params)
  })

  const byProduct = new Map<number, string[]>()
  for (const row of rows) {
    if (!byProduct.has(row.product_id)) byProduct.set(row.product_id, [])
    byProduct.get(row.product_id)!.push(row.image_path)
  }
  return products.map((product) => {
    // Admins may deliberately store images 4-5. Reads return the complete
    // stored gallery to every viewer; only mutation authority differs.
    const gallery = sanitizeMediaList(byProduct.get(Number(product.id)) || []).slice(0, ADMIN_MAX_IMAGES_PER_PRODUCT)
    const fallbackImage = sanitizeMediaList([product.image_path as string])[0] || null
    if (!gallery.length && fallbackImage) gallery.push(fallbackImage)
    return {
      ...product,
      image_gallery: gallery,
    }
  })
}

type ProductSearchOptions = {
  useSearchIndex?: boolean
  /** The low-stock line the caller's cache key carries; absent: read here. */
  lowStock?: LowStockConfig | null
  // SERVER-ONLY (Inventory Check, INV-A S4a): the id set a check-state filter restricts the cohort to, or the checked set it leaves out. One json_each parameter
  // each; never read from the query string, so a client cannot send either. Both are absent for every other reader, so no statement of theirs changes.
  restrictIdsJson?: string
  excludeIdsJson?: string
  // SERVER-ONLY (Inventory Check, a filter being issued as a count task): the list's own restriction, read leaf-only. Under a typed search a family qualifies exactly as the plain list decides, and also through a family
  // header that has an active child that is not a header (the plain list shows that family, so its children are the products the filter finds); only header rows are left out of the rows. Needs excludeIdsJson (the header rule).
  leafOnly?: boolean
  // catalog_ranked_scope (INV-A S7): the ranking comes from the shared ranked-scope cache (lib/rankedScope.ts) and the page's rows are read by key. Absent: the seek-page statement.
  ranked?: RankedScope
  // SERVER-ONLY (Inventory Check wired list, groupBy): rank the families by the grouping instead of the sort, and answer each page row's group_key plus the groups of the page. `checkOrg` is the
  // viewer's organization (the same one the check lookup is scoped to). Always read through the ranked scope. Never read from the query string.
  grouping?: { by: InventoryCheckGrouping; checkOrg: number | null }
  // Image-only reads only (see loadImageOnlyList). Adds the received-window
  // predicate and the brand/category option lists; absent for every other reader.
  imageOnly?: { received: ImageOnlyReceivedWindow; facets: { brand: boolean; category: boolean }; facetCache?: ImageOnlyFacetCacheContext }
  // The export's first question (GET /search?exportIds=1): which rows do all the pages of this list hold together.
  exportIds?: boolean
}

// Brand/category options over the same filtered cohort the list shows, each
// list ignoring its OWN selection (so picking a brand keeps its siblings) and
// the search text (options describe the cohort, not the typed term). Both
// lists go out as one batch.
async function loadImageOnlyFacets(
  db: ReturnType<typeof getDb>, query: Record<string, string>, lowStock: LowStockConfig,
  imageOnly: NonNullable<ProductSearchOptions['imageOnly']>, env?: Env,
): Promise<{ categories?: string[]; brands?: string[] }> {
  const fields = ([['brands', 'brand', imageOnly.facets.brand], ['categories', 'category', imageOnly.facets.category]] as const)
    .filter(([, , granted]) => granted)
  if (!fields.length) return {}
  const withoutSearch = { ...query, query: '', q: '', search: '', rankIds: '', rankTiers: '' }
  const statements = fields.map(([, field]) => {
    const filters = buildSearchFilters({ ...withoutSearch, [field]: '' }, lowStock)
    pushReceivedWindow(filters.where, filters.params, imageOnly.received)
    return {
      sql: `SELECT MIN(trim(p.${field})) AS value FROM products p ${filterJoinSql(filters)} WHERE ${filters.where.join(' AND ')}
        AND trim(COALESCE(p.${field}, '')) <> '' GROUP BY lower(trim(p.${field})) ORDER BY lower(value) ASC`,
      params: filters.params,
    }
  })
  const facetCache = imageOnly.facetCache
  let cache: Cache | undefined
  let cacheRequest: Request | undefined
  if (facetCache && env) {
    try {
      const versions = await getVersionsWithFallback(env, PRODUCT_FILTERS_VERSIONS, { requireReadableD1: true })
      // No data epoch or an unsafe version is no safe key; the surrounding catch then runs the statements uncached.
      const epoch = await readDataEpoch(env)
      if (!epoch || versions.some(isUnsafeVersion)) throw new Error('image-only facets: no safe cache key')
      const identity = JSON.stringify(['image-only-facets-v2', deploymentId(env), epoch, versions, fields.map(([key]) => key), statements])
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity))
      const key = Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('')
      const cacheUrl = new URL('/api/products/image-only-facets-cache', facetCache.requestUrl)
      cacheUrl.searchParams.set('key', key)
      cacheRequest = new Request(cacheUrl.toString(), { method: 'GET' })
      cache = caches.default
      const hit = await cache.match(cacheRequest)
      if (hit) {
        const cached = await hit.json<{ categories?: unknown; brands?: unknown }>()
        if (cached && typeof cached === 'object' && !Array.isArray(cached)
          && Object.keys(cached).length === fields.length
          && fields.every(([field]) => {
            const values = cached[field]
            return Array.isArray(values) && values.every((value) => typeof value === 'string')
          })) return cached as { categories?: string[]; brands?: string[] }
      }
    } catch {
      cache = undefined
      cacheRequest = undefined
    }
  }
  const results = await db.batch(statements)
  const facets: { categories?: string[]; brands?: string[] } = {}
  fields.forEach(([key], index) => {
    facets[key] = (results[index].results as Array<{ value: string }>).map((row) => row.value).filter(Boolean)
  })
  if (facetCache && cache && cacheRequest) {
    try {
      const response = new Response(JSON.stringify(facets), {
        headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${getPlanLimits(env!).catalogVocabularyCacheSeconds}` },
      })
      facetCache.waitUntil(cache.put(cacheRequest, response).catch(() => {}))
    } catch {
      // Cache failure must not turn successful facet SQL into a failed request.
    }
  }
  return facets
}

// The other half of the "group search hides sibling child rows" fix (see
// familyMemberBaseWhereSql in familyPagination.ts for the parent_id-linked
// half). Most groups in this catalog are NOT parent_id-linked -- they're
// plain same-name duplicate rows (same item, different branch/price/
// barcode), which the client groups by normalized name, not by any DB-side
// relationship (see productGrouping.ts's resolveGroupKey/
// normalizeProductGroupName -- trim + collapse whitespace + lowercase).
// familyMemberBaseWhereSql can't reach these at all: SQL-side "family"
// there is defined by parent_id chains only, so a plain duplicate-name row
// has no parent_id and is already its own one-row "family" as far as that
// helper is concerned -- nothing to expand.
// So: once a search has picked a page of results, look at which OTHER
// active products anywhere in the catalog share a search-result row's
// normalized name (and aren't already in the page), and pull those in too.
// One extra query uses migration 0010's indexed, trigger-maintained
// lower(trim(name)) key. The IN-list is bounded to this page's distinct
// names rather than issuing N queries.
// Inside an Inventory Check state the siblings pulled in must meet the list's own restriction (restrictIdsJson / excludeIdsJson), or a checked row shows under Not checked.
function siblingCheck(check: { restrictIdsJson?: string; excludeIdsJson?: string }): { sql: string; params: Record<string, unknown> } | undefined {
  const keep = check.restrictIdsJson, drop = check.excludeIdsJson
  if (!keep && !drop) return undefined
  return { sql: ` AND ${checkTermsOf(check).join(' AND ')}`, params: { ...(keep ? { icRestrictIds: keep } : {}), ...(drop ? { icExcludeIds: drop } : {}) } }
}

async function expandSearchResultsToNameSiblings(env: Env, items: Array<Record<string, unknown>>, check: { restrictIdsJson?: string; excludeIdsJson?: string } = {}): Promise<Array<Record<string, unknown>>> {
  if (!items.length) return items
  const seenIds = new Set(items.map((p) => Number(p.id)).filter((id) => Number.isFinite(id) && id > 0))
  // Keep the existing trim + internal-whitespace collapse + lowercase input
  // normalization. The lookup below changes only how SQLite reads the
  // persisted lower(trim(name)) values that the old predicate computed.
  const namesByKey = new Map<string, string>()
  for (const item of items) {
    const rawName = String(item.name || '').trim().replace(/\s+/g, ' ')
    if (!rawName) continue
    const key = sqliteNameKey(rawName)
    if (!namesByKey.has(key)) namesByKey.set(key, rawName)
  }
  if (!namesByKey.size) return items

  const db = getDb(env)
  // pageSize is clamped to 100, and 100 names is already D1's entire
  // bound-parameter budget -- one more and this is the same crash
  // attachBranchStock hit. Chunked rather than capped: dropping names
  // would silently hide the siblings this whole function exists to find.
  const restricted = siblingCheck(check)
  const siblingRows = await selectInChunks([...namesByKey.keys()], restricted ? Object.keys(restricted.params).length : 0, (chunk) => {
    const { sql, params } = buildInClause('name', chunk)
    return db.prepare(`
      SELECT p.id, p.name, p.sku, p.barcode, p.category, p.brand, p.unit, p.description,
             p.selling_price_usd, p.selling_price_khr,
             -- special_price_* is deliberately no longer selected: migration
             -- 0111 zeroed it and the wholesale pair below now carries those
             -- numbers. Shipping a dead all-zero column to every client just
             -- invites something to read it back as a real price.
             p.wholesale_price_usd, p.wholesale_price_khr,
             p.cost_price_usd, p.cost_price_khr, (COALESCE(p.cost_review_key,'')<>'') AS cost_needs_review, p.stock_quantity, p.low_stock_threshold,
             p.out_of_stock_threshold, p.image_path, p.is_active, p.supplier, p.parent_id,
             p.is_group, p.discount_enabled, p.discount_type, p.discount_percent,
             p.discount_amount_usd, p.discount_amount_khr, p.discount_label,
             p.discount_badge_color, p.discount_starts_at, p.discount_ends_at,
             p.expiry_date, p.expiry_alert_days, p.created_at, p.updated_at,
           COALESCE(p.auto_merged_count, 0) AS auto_merged_count
      FROM products p INDEXED BY idx_products_name_key_pg
      WHERE ${catalogProductSql()}
        AND p.name_key IN (${sql})${restricted?.sql ?? ''}
    `).all<Record<string, unknown>>({ ...params, ...(restricted?.params ?? {}) })
  })

  const extras = (Array.isArray(siblingRows) ? siblingRows : []).filter((row) => {
    const id = Number(row.id)
    if (!Number.isFinite(id) || id <= 0 || seenIds.has(id)) return false
    seenIds.add(id)
    return true
  })
  if (!extras.length) return items

  // Siblings are SPLICED IN beside the row they belong to, not appended to
  // the end of the page. Appending was the original shape and it quietly
  // undid this page's relevance ordering for every flat-list picker
  // (Stock change, Returns' replacement search, Fast stock-in, Promotions
  // all render this array in order): the top hit's own sibling variants
  // came back detached from it, at the bottom of the list, under whatever
  // lower-ranked products happened to sit between. That reads exactly like
  // "the likely result was at bottom". Grouped surfaces re-collect them by
  // name anyway, so nothing regresses there -- this only fixes the flat
  // ones, and the ranked head of the list is unchanged either way.
  const nameKeyOf = (row: Record<string, unknown>) => String(row.name || '').trim().replace(/\s+/g, ' ').toLowerCase()
  const extrasByName = new Map<string, Array<Record<string, unknown>>>()
  for (const extra of extras) {
    const key = nameKeyOf(extra)
    if (!extrasByName.has(key)) extrasByName.set(key, [])
    extrasByName.get(key)?.push(extra)
  }
  const merged: Array<Record<string, unknown>> = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    merged.push(item)
    const key = nameKeyOf(item)
    // Flush after the LAST consecutive row of this name, so a family that
    // already has several matched rows on the page stays contiguous.
    if (!key || nameKeyOf(items[index + 1] || {}) === key) continue
    const pending = extrasByName.get(key)
    if (pending) {
      merged.push(...pending)
      extrasByName.delete(key)
    }
  }
  // Any sibling whose name never matched a row on the page (can't happen
  // via the query above, but never silently drop a row this function went
  // and fetched) keeps the old append behavior.
  for (const pending of extrasByName.values()) merged.push(...pending)
  return merged
}

// A grouped page: a name sibling pulled in beside a result row (expandSearchResultsToNameSiblings) belongs to that row's family, so it carries the same group_key.
function inheritGroupKeys(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const nameKey = (row: Record<string, unknown>) => String(row.name || '').trim().replace(/\s+/g, ' ').toLowerCase()
  const byName = new Map<string, unknown>()
  for (const row of rows) if (row.group_key !== undefined && !byName.has(nameKey(row))) byName.set(nameKey(row), row.group_key)
  return rows.map((row) => row.group_key === undefined && byName.has(nameKey(row)) ? { ...row, group_key: byName.get(nameKey(row)) } : row)
}

const PRODUCT_SEARCH_ROW_COLUMNS = [
  'id', 'name', 'sku', 'barcode', 'category', 'brand', 'unit', 'description',
  'selling_price_usd', 'selling_price_khr',
  'wholesale_price_usd', 'wholesale_price_khr',
  'cost_price_usd', 'cost_price_khr', 'cost_needs_review', 'stock_quantity', 'low_stock_threshold',
  'out_of_stock_threshold', 'image_path', 'is_active', 'supplier', 'parent_id',
  'is_group', 'discount_enabled', 'discount_type', 'discount_percent',
  'discount_amount_usd', 'discount_amount_khr', 'discount_label',
  'discount_badge_color', 'discount_starts_at', 'discount_ends_at',
  'expiry_date', 'expiry_alert_days', 'created_at', 'updated_at',
] as const
const PRODUCT_SEARCH_SELECT_SQL = PRODUCT_SEARCH_ROW_COLUMNS.map((column) => column === 'cost_needs_review'
  ? `(COALESCE(p.cost_review_key,'')<>'') AS cost_needs_review` : `p.${column}`).join(', ')

function normalProductRow(row: Record<string, unknown>): Record<string, unknown> {
  const { cost_review_key, ...product } = row
  return { ...product, cost_needs_review: Object.hasOwn(row, 'cost_review_key') ? Boolean(cost_review_key) : Boolean(row.cost_needs_review) }
}

function normalProductWriteResponse(body: Record<string, unknown>): Record<string, unknown> {
  const shape = (row: unknown) => row && typeof row === 'object' && !Array.isArray(row) ? normalProductRow(row as Record<string, unknown>) : row
  const item = shape(body.item)
  return { ...body, ...(Object.hasOwn(body, 'item') ? { item } : {}),
    ...(Object.hasOwn(body, 'product') ? { product: body.product === body.item ? item : shape(body.product) } : {}) }
}

// I2-1 -- product read cache contract.
//
// BEFORE: every sale bumped the 'products' version, and /search + / cached
// whole pages (rows AND stock) under that one version. Each sale therefore
// made every cached catalog page on every till unreachable, and the reload
// every till runs on the resulting sync event re-ran the full family-
// pagination/FTS query (70-240 ms on the lab DB) instead of hitting cache.
//
// AFTER: the cached part of a page is its MEMBERSHIP and ORDER (which ids,
// in which order, the total). Stock writers that change nothing else (the
// sale paths) bump 'stock' instead of 'products'. A page served from cache
// is refreshed before it is returned: its rows' products columns are
// re-read by primary key and branch_stock / stock_quantity / batch_count
// are recomputed live (refreshCachedProductRows), so another till reads the
// new stock -- and a matching updated_at token for the edit conflict
// guard -- as soon as the sale commits, not after a TTL or a version bump.
// Membership that depends on stock (stockState / issueState filters) keys
// on BOTH versions, so a sale still turns those pages over. Any writer that
// still bumps 'products' invalidates everything, exactly as before.
function productSearchMembershipReadsStock(query: Record<string, string>): boolean {
  return Boolean(
    String(query.stockState || query.stock_state || '').trim()
    || String(query.issueState || query.issue_state || '').trim(),
  )
}

// The page cache's version token and any further namespaces the caller keys on, read together (getVersionsWithFallback: the same tokens one at a time gave, and at most one D1 read for
// the namespaces KV does not hold instead of one each). `extra` comes back in order.
async function productSearchCacheVersions(env: Env, query: Record<string, string>, extra: readonly string[] = []): Promise<{ version: string; extra: string[]; line: LowStockConfig | null }> {
  const readsStock = productSearchMembershipReadsStock(query)
  const names = ['products', ...(readsStock ? ['stock'] : []), ...extra]
  // A list filtered by stock is kept for the low-stock line it was filtered with (a setting, remembered for a few seconds per isolate): another line is another list. The caller filters with the `line` it gets here, never with a second read of it.
  const line = readsStock ? await loadLowStockConfig(env) : null
  // One namespace is the plain read (a single-row statement); several share one statement.
  const tokens = names.length === 1 ? [await getVersionWithFallback(env, 'products')] : await getVersionsWithFallback(env, names)
  return { version: line ? `${tokens[0]}:stock:${tokens[1]}:line:${line.enabled ? 1 : 0}:${line.mode}:${line.threshold}` : tokens[0], extra: tokens.slice(readsStock ? 2 : 1), line }
}

async function productSearchCacheVersion(env: Env, query: Record<string, string>): Promise<string> {
  return (await productSearchCacheVersions(env, query)).version
}

// Brings rows served from the page cache up to the database's current state
// without re-running the page query. In place, so every key keeps its
// position and a refreshed row serialises byte-for-byte like a freshly
// computed one; pagination extras are left alone.
async function refreshCachedProductRows(env: Env, items: Array<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
  const ids = Array.from(new Set(items.map((row) => Number(row.id)).filter((id) => Number.isFinite(id) && id > 0)))
  if (!ids.length) return items
  const db = getDb(env)
  const [liveRows, withBranchStock] = await Promise.all([
    selectInChunks(ids, 0, (chunk) => {
      const { sql, params } = buildInClause('id', chunk)
      // Primary-key seeks for the page's ids. The indexed `is_active = 1` made the planner walk the is_active index
      // (every active product, a table read each) and test the id list on each row: a whole-catalogue read per hit.
      return db.prepare(`SELECT ${PRODUCT_SEARCH_SELECT_SQL} FROM products p WHERE p.id IN (${sql}) AND ${catalogProductSql('p', false)}`).all<Record<string, unknown>>(params)
    }),
    attachBranchStock(env, items),
    attachBatchCounts(db, items),
  ])
  const liveById = new Map(liveRows.map((row) => [Number(row.id), row]))
  items.forEach((item, index) => {
    const live = liveById.get(Number(item.id))
    if (live) for (const column of PRODUCT_SEARCH_ROW_COLUMNS) if (column in item || column === 'cost_needs_review') item[column] = live[column]
    item.stock_quantity = withBranchStock[index].stock_quantity
    item.branch_stock = withBranchStock[index].branch_stock
  })
  return items.filter(item => liveById.has(Number(item.id))).map(normalProductRow)
}

const SEEK_PAGE_MIN_RANKED_IDS = 300

async function paginateRankedFamilies(opts: FamilyPaginationOptions, scope: RankedScope): Promise<{ items: Array<Record<string, unknown>>; total: number; totalPages: number; groups?: FamilyGroupTotals[] }> {
  const { page, pageSize } = opts
  const offset = (page - 1) * pageSize
  if (opts.familyGroupSql) {
    // A grouped order ignores promotions, so no promotion edge bounds the entry; the groups ride in the cached window.
    const produce = async () => { const ranking = await rankProductFamilies(opts); return { keys: ranking.keys, total: ranking.total, groups: ranking.groups ?? [], edgeAt: null } }
    let window = await readRankedScope(scope, produce)
    if (!window.groups) window = await produce()
    const groups = window.groups ?? []
    const pageKeys = window.keys.slice(offset, offset + pageSize)
    const rankOf = new Map(pageKeys.map((key, index) => [key, offset + index + 1]))
    const rows = await pageFamiliesByKeys<Record<string, unknown>>(opts, pageKeys, true)
    const items = rows.map((row) => {
      const { __family_root_id, ...rest } = row
      const rank = rankOf.get(String(__family_root_id)) ?? 0
      return { ...rest, group_key: groups.find((group) => rank >= group.first && rank <= group.last)?.key ?? null }
    })
    return { items, total: window.total, totalPages: Math.max(1, Math.ceil(window.total / pageSize)), groups: groups.filter((group) => group.last >= offset + 1 && group.first <= offset + pageSize) }
  }
  // list_walk: an unfiltered list is ordered by a walk of idx_products_list_order instead of sorting every product. The same families, order and total; a read the walk does not
  // answer, or a walk that fails (a database without the index), is ranked by the statement.
  const listRead: ListOrderRead = { db: opts.db, params: opts.params, whereSql: opts.whereSql, joinSql: opts.joinSql, familyOrderSql: opts.familyOrderSql, promotedRankSql: opts.promotedRankSql,
    other: Boolean(opts.candidateSql || opts.rankCteSql || opts.matchRankSql || opts.matchTierSql || opts.familySortValueSql || opts.familyNumericSortSql), plain: scope.plain }
  const listOrder = scope.listWalk ? storedListOrder(listRead) : null
  if (scope.storedOnly && !listOrder) return paginateProductFamilies<Record<string, unknown>>(opts)
  const stamped = listOrder !== null && listOrderIsStamped()
  const rank = async () => {
    const walked = listOrder ? await readStoredListOrder(listRead, stamped).catch((error: unknown) => {
      console.error('[products] list order by index failed, using the default statement', error instanceof Error ? error.message.slice(0, 200) : 'non-error throw')
      return null
    }) : null
    // The proof is read before the ranking, so a product added or moved in between is noticed, not hidden.
    return walked ?? { proof: listOrder ? await readListProof(opts.db, stamped) : undefined, ...await rankProductFamilies(opts) }
  }
  const kept = listOrder ? { ...scope, request: listOrderRequest(listOrder, listRead), ...(stamped ? STAMPED_ORDER : {}) } : scope
  let produced = false
  const produce = async () => {
    produced = true
    // A list without promotions has no promotion edge to read.
    if (scope.plain) {
      const ranking = await rank()
      return { keys: ranking.keys, total: ranking.total, edgeAt: null, ...(ranking.proof === undefined ? {} : { proof: ranking.proof }) }
    }
    // A stamped order reads its own edge, after the stamp: one kept under the products version, or read a moment earlier, may not know the discount that raised the stamp.
    // On the ranking's own clock: a discount that begins while the ranking runs is then the edge.
    const { promoNow } = opts.params
    const nextEdge = () => nextPromotionEdge(opts.db, typeof promoNow === 'string' ? new Date(`${promoNow.replace(' ', 'T')}Z`) : undefined)
    const edge = stamped ? null : readPromotionEdge(scope, nextEdge)
    const ranking = await rank(), edgeAt = await (edge ?? nextEdge())
    return { keys: ranking.keys, total: ranking.total, edgeAt, ...(ranking.proof === undefined ? {} : { proof: ranking.proof }) }
  }
  let ranked = await readRankedScope(kept, produce)
  const pageKeys = () => ranked.keys.slice(offset, offset + pageSize)
  let items: Array<Record<string, unknown>>
  if (!listOrder || produced) items = await pageFamiliesByKeys<Record<string, unknown>>(opts, pageKeys())
  else {
    // A kept order proves itself on every use: another proof than the one it was read with, or a family of this page that is no longer there, and it is read again.
    const [rows, proof] = await Promise.all([pageFamiliesByKeys<Record<string, unknown>>(opts, pageKeys(), true), readListProof(opts.db, stamped)])
    if (proof !== null && proof === ranked.proof && new Set(rows.map((row) => row.__family_root_id)).size === pageKeys().length) items = rows.map(({ __family_root_id, ...row }) => row)
    else {
      ranked = await readRankedScope({ ...kept, renew: true }, produce)
      items = await pageFamiliesByKeys<Record<string, unknown>>(opts, pageKeys())
    }
  }
  return { items, total: ranked.total, totalPages: Math.max(1, Math.ceil(ranked.total / pageSize)) }
}

async function searchProductsPayload(env: Env, query: Record<string, string>, options: ProductSearchOptions = {}) {
  const page = clampInt(query.page, 1, 1, 100000)
  const pageSize = clampInt(query.pageSize, 20, 1, PRODUCT_LIST_MAX_PAGE_SIZE)
  const sort = String(query.sort || 'name_asc').toLowerCase()
  // Family-level order (ranks grouped products as one unit -- see
  // paginateProductFamilies) mirrors the row-level order below, just
  // computed off the per-family aggregates instead of a single row's
  // columns: created_* sorts by the family's most-recently-created row,
  // name_* sorts by the family's (root product's) name.
  const familyOrderSql =
    sort === 'created_desc' ? 'latest_created_at DESC, family_name ASC'
    : sort === 'created_asc' ? 'latest_created_at ASC, family_name ASC'
    : sort === 'name_desc' ? 'family_name DESC'
    : 'family_name ASC'
  // Inside a family: name, then barcode, then the sort's own tail, then id, so unmerged duplicates sit
  // next to each other under every sort (owner, 16 Nov 2026).
  const intraFamilyOrderSql = [
    INTRA_FAMILY_NAME_BARCODE_SQL,
    sort === 'created_desc' ? 'created_at DESC, id DESC' : sort === 'created_asc' ? 'created_at ASC, id ASC' : 'id ASC',
  ].join(', ')

  const db = getDb(env)
  // loadLowStockConfig and the promotion-rules read are independent of each
  // other (neither's SQL depends on the other's result), so they go out as
  // one Promise.all instead of two sequential awaits.
  const [lowStockConfig, promotionRules] = await Promise.all([
    options.lowStock ?? loadLowStockConfig(env),
    // G1: promoted/discounted products occupy the block ABOVE the
    // alphabetical run (Products page and POS both read this endpoint, so
    // one ordering rule serves both). Which rules are live is decided by
    // the shared kernel (lib/promotionRules.ts); their scope + the
    // per-product discount condition are expressed in SQL so the ordering
    // and the promo filters hold across server-side pagination, not just
    // the loaded page.
    // Promise.resolve(...) rather than a bare .then() -- some test fixtures'
    // db stubs implement .all() synchronously (a plain array, not a real
    // Promise); Promise.resolve() normalizes either shape into a genuine
    // thenable so this arm composes safely inside Promise.all regardless.
    // Image-only reads neither show nor rank by promotions (the role may not see
    // them, and a promoted-first lead would defeat its name sort), so they skip
    // the rule read altogether.
    options.imageOnly ? Promise.resolve<PromotionRule[]>([])
    : query.money_precision_version==='1'
      ? Promise.resolve(db.prepare('SELECT * FROM promotion_rules WHERE is_active = 1 ORDER BY id ASC').all<Record<string,unknown>>())
        .then(rows => rows.map(row=>normalizePromotionRule(row,1)).filter((rule):rule is PromotionRule=>Boolean(rule && isRuleActive(rule))))
      : loadActivePromotionRules(db),
  ])
  const filters = buildSearchFilters(query, lowStockConfig, options)
  const { where, joins, params, matchRankSql, rankCteSql, matchTierSql, hasSearchTerm, familyMemberWhereSql, rankedIdDriver: searchDriver } = filters
  const checkTerms = checkTermsOf(options)
  const rankedIdDriver = searchDriver && checkTerms.length ? { ...searchDriver, csvMemberWhereSql: withCheckTerms(searchDriver.csvMemberWhereSql, checkTerms) } : searchDriver
  // A grouped read orders by the grouping alone (no promotions, no relevance), so the check lookup's organization and the grouping's SQL join the statement here.
  const grouped = options.grouping ? groupingPlan(options.grouping.by, Object.hasOwn(params, 'branchId'), 'p') : undefined
  if (options.grouping) params.checkOrg = options.grouping.checkOrg
  // The keyed page fetch pays for itself on catalogue-wide reads and on long ranked-id lists. A by-id read or a short
  // ranked-id hydration is already tiny, and the extra CTEs cost it 4-8 ms of SQL time (lab medians: 8 ids 2 -> 7 ms,
  // 60 ids 4 -> 9 ms, 300 ids 13 vs 16 ms, 1,500 ids 130 vs 120 ms), so with products_typed_order_js OFF it keeps
  // the default statements below SEEK_PAGE_MIN_RANKED_IDS. With it ON a typed list of any length takes the lean read below.
  const rankedIdCount = parseRankedIds(query.rankIds, query.rankTiers)?.ids.length ?? 0
  const seekPageRead = !Object.hasOwn(params, 'byIds') && (rankedIdCount === 0 || rankedIdCount >= SEEK_PAGE_MIN_RANKED_IDS)
  const promotedRankSql = options.imageOnly || grouped ? undefined : `CASE WHEN ${productPromotedSql(promotionRules, params)} THEN 1 ELSE 0 END`
  const promoFilter = String(query.promo || '').trim().toLowerCase()
  if (promoFilter === 'promoted') {
    where.push(productPromotedSql(promotionRules, params))
  } else if (promoFilter === 'discounted') {
    where.push(productDiscountActiveSql(params))
  } else if (promoFilter === 'rules') {
    where.push(anyRuleAppliesSql(promotionRules, params))
  } else if (/^rule:\d+$/.test(promoFilter) || /^\d+$/.test(promoFilter)) {
    where.push(singleRuleAppliesSql(promotionRules, Number(promoFilter.replace('rule:', '')), params))
  }
  // 9.2 (Part 421): the auto-merged facet -- products that absorbed
  // in-file import merges (auto_merged_count, migration 0076), so "what
  // merged automatically" is one click, not archaeology.
  const mergedFilter = String(query.merged || '').trim().toLowerCase()
  if (mergedFilter === 'auto') {
    where.push('COALESCE(p.auto_merged_count, 0) > 0')
  }
  const initial = String(query.initial || '').trim()
  const initialClause = initial && initial.toLowerCase() !== 'all'
    ? "upper(substr(trim(COALESCE(p.name, '')), 1, 1)) = @initial"
    : undefined
  if (initialClause) {
    params.initial = initial.toUpperCase()
    where.push(initialClause)
  }
  // Image-only received window. Deliberately here and not in buildSearchFilters,
  // which every other product reader shares and which must stay all-time.
  if (options.imageOnly) pushReceivedWindow(where, params, options.imageOnly.received)
  const whereSql = `WHERE ${where.join(' AND ')}`
  // Typed text or ranked ids on a read that fetches its page rows by key: the ranking starts from the ids the search matches (lib/productSearchQuery.ts ProductSearchCandidates) and
  // carries no row columns, instead of testing the search predicate on every active product and ranking wide rows. The WHERE keeps every other term; the search term is 1 = 1.
  const candidateRead = seekPageRead && hasSearchTerm ? searchCandidateRead(filters, where) : undefined

  // A search term in play takes over the primary sort order (relevance,
  // weighted across the name/sku/barcode columns actually in scope --
  // see buildSearchFilters' matchRankSql and PRODUCT_SEARCH_COLUMNS'S own
  // comment in lib/searchMatch.ts) with the caller's chosen sort demoted to
  // a tiebreaker; with no search term there's no relevance to rank by, so
  // promoted families lead (G1's ordering rule) and the plain name/
  // created-date order applies within each block. During a search,
  // relevance stays primary -- someone typing a specific product's name
  // must not find it buried under unrelated promoted items -- with
  // promoted matches TOP the result set (G1b refinement: "relevance
  // still wins but if relevance also have discounts, discounts top" --
  // relevance decides WHAT matches at all, discounted matches lead, and
  // relevance orders within each block).
  //
  // Refinement (this lane): `family_promoted DESC` used to be the FIRST
  // key, above relevance entirely. Because bm25 is continuous, that made
  // "promoted" the de-facto primary sort of every search -- a discounted
  // product that merely shared a word with the query outranked the exact
  // product the operator typed or scanned, which is the reported "it shows
  // products not really matched, top to bottom". The promoted key now sits
  // BETWEEN the relevance tier and the bm25 rank (buildFamilyRelevanceOrderSql):
  // an exact barcode/name/prefix match always leads, and G1b still holds
  // where it was actually meant to -- among equally relevant matches,
  // discounted ones top. When nothing in the result set is an exact or
  // prefix match (every family lands in the same tier 3) the order is
  // byte-identical to before.
  // An image-only list has no promoted-first lead: it is ordered by the caller's
  // name sort alone (the role cannot see promotions, and a lead would defeat name_desc).
  const familyRelevance = { hasTier: Boolean(matchTierSql), hasRank: Boolean(matchRankSql) }
  const effectiveFamilyOrderSql = grouped ? grouped.rankingOrder : options.imageOnly
    ? buildFamilyRelevanceOrderSql(familyOrderSql, familyRelevance)
    : buildFamilyRelevanceOrderSql(familyOrderSql, { ...familyRelevance, promotedFirst: true })

  const rankedWhere = candidateRead ? candidateRead.where : where
  const joinSql = joinsReadBy(joins, [PRODUCT_SEARCH_SELECT_SQL, ...rankedWhere, effectiveFamilyOrderSql, intraFamilyOrderSql, candidateRead ? candidateRead.matchRankSql : matchRankSql, candidateRead ? undefined : rankCteSql, matchTierSql, promotedRankSql, familyMemberWhereSql]).join('\n')
  const familyOptions: FamilyPaginationOptions = {
    db,
    selectColumns: PRODUCT_SEARCH_SELECT_SQL,
    joinSql,
    whereSql: candidateRead ? `WHERE ${candidateRead.where.join(' AND ')}` : whereSql,
    params,
    page,
    pageSize,
    familyOrderSql: effectiveFamilyOrderSql,
    intraFamilyOrderSql,
    matchRankSql: candidateRead ? candidateRead.matchRankSql : matchRankSql,
    rankCteSql: candidateRead ? undefined : rankCteSql,
    candidateSql: candidateRead?.idsSql,
    matchTierSql,
    promotedRankSql,
    ...(grouped ? { familyNumericSortSql: grouped.familyNumericSortSql, familySortValueSql: grouped.familySortValueSql, familyGroupSql: grouped.familyGroupSql } : {}),
    // Only opted in when a search term is actually in play (see
    // familyMemberBaseWhereSql's own comment in familyPagination.ts) --
    // this is specifically the "search matched one variant's barcode,
    // its sibling variants vanished from the response" bug. Plain
    // browsing (category/brand/branch/stock filters, no typed search)
    // keeps the prior per-row-filtered behavior; nothing reported there.
    familyMemberBaseWhereSql: hasSearchTerm ? withCheckTerms(familyMemberWhereSql || `${catalogProductSql()}`, checkTerms) : undefined,
    // One ranking pass and a keyed fetch of the page's rows (see seekPage), not three walks of the catalogue.
    seekPage: seekPageRead,
    // products_parent_seek: the seek page looks a family's child rows up by an explicit index seek (same rows; see familyPagination.pageCandidatesSql).
    parentSeek: seekPageRead && await readSwitch(env, 'products_parent_seek'),
  }
  // No page: the answer keeps the list's shape and carries the ids beside an empty page.
  if (options.exportIds) return { items: [] as Array<Record<string, unknown>>, total: 0, page, pageSize, totalPages: 1, promotion_rules: promotionRules, facets: undefined, ids: await readExportIds(familyOptions,sort, hasSearchTerm) }
  // catalog_ranked_scope: the ranking of the page's WINDOW comes from the shared cache (one ranking serves every page of the window and both pages that read this scope), and
  // only the page's rows are read, by key. The same families, order, rows and total as the seek-page statement; a read that is not a seek-page read keeps its own path.
  // products_typed_order_js: a typed ranked-id read (the till's keystroke, any length) orders its families in the Worker (paginateRankedIdFamilies); every other read, and any read whose
  // order is not the one that function proves, keeps the statement it always ran. A restricted read (Inventory Check) keeps the ranked scope.
  const typedOrderRead = rankedIdDriver && typedOrderEligible({ restricted: Boolean(options.ranked), rankedIdCount, imageOnly: Boolean(options.imageOnly), byId: Object.hasOwn(params, 'byIds'), orderSql: effectiveFamilyOrderSql })
    ? typedOrderDrivenRead(where, rankedIdDriver) : undefined
  const typedOrdered = typedOrderRead && await readSwitch(env, 'products_typed_order_js')
    ? await paginateRankedIdFamilies<Record<string, unknown>>(familyOptions, typedOrderRead).catch((error: unknown) => {
      // A failed lean read must not stop the till: null runs the statement the read always ran. Logged without ids.
      console.error('[products] typed order read failed, using the default statement', { ids: rankedIdCount, error: error instanceof Error ? `${error.name}: ${error.message.slice(0, 200)}` : 'non-error throw' })
      return null
    }) : null
  // text_order_js: text the server matches itself reads the matching rows once and orders their families in the Worker (paginateTextFamilies).
  const textOrdered = candidateRead && !rankedIdCount && !options.ranked && await readSwitch(env, 'text_order_js')
    ? await paginateTextFamilies<Record<string, unknown>>(familyOptions, getPlanLimits(env).textOrderMaxRows).catch((error: unknown) => {
      console.error('[products] text order read failed, using the default statement', { error: error instanceof Error ? `${error.name}: ${error.message.slice(0, 200)}` : 'non-error throw' })
      return null
    }) : null
  if (grouped && !(options.ranked && seekPageRead)) throw new Error('a grouped read needs the ranked scope and the keyed page read')
  const paged: { items: Array<Record<string, unknown>>; total: number; totalPages: number; groups?: FamilyGroupTotals[] } = typedOrdered ?? textOrdered ?? (options.ranked && seekPageRead
    ? await paginateRankedFamilies(familyOptions, options.ranked)
    : await paginateProductFamilies<Record<string, unknown>>(familyOptions))
  const { items, total, totalPages } = paged

  // Name-duplicate half of the same fix (see expandSearchResultsToNameSiblings's
  // own comment) -- only when a search term is active, same gating as the
  // parent_id half above. Deliberately runs BEFORE attachBranchStock/
  // attachImageGallery so the newly-pulled-in sibling rows get real
  // branch_stock/image_gallery data too, not left without it.
  const expandedItems = hasSearchTerm ? inheritGroupKeys(await expandSearchResultsToNameSiblings(env, items as Array<Record<string, unknown>>, options)) : items

  // attachBranchStock, attachImageGallery and attachBatchCounts each read
  // off the same id list independently -- none needs another's output -- so
  // they fan out with Promise.all instead of chaining. attachBranchStock and
  // attachImageGallery each return a brand-new array (a `.map()` spread of
  // `expandedItems`, never mutating it), so running them side by side
  // against the same `expandedItems` is safe. attachBatchCounts is the one
  // in-place mutator (writes only `batch_count` onto each `expandedItems`
  // element -- see lib/productBatches.ts), and it is the only writer to that
  // array, so there is no concurrent-write hazard; Promise.all only reads
  // `expandedItems[i].batch_count` back out after every promise (including
  // attachBatchCounts's) has settled, so the mutation is guaranteed visible
  // by merge time. Scalar batch count per row (same shared helper Inventory
  // uses) shows the Products page "N batches" instead of 0 without shipping
  // every product's full batch array.
  const [itemsWithBranchStock, itemsWithGallery] = await Promise.all([
    attachBranchStock(env, expandedItems as Array<Record<string, unknown>>),
    attachImageGallery(env, expandedItems as Array<Record<string, unknown>>),
    attachBatchCounts(getDb(env), expandedItems as Array<Record<string, unknown>>),
  ])
  // Pick only the specific keys each helper actually adds/overrides, rather
  // than spreading their whole returned objects -- both attachBranchStock's
  // and attachImageGallery's output objects are `{...expandedItems[i], ...}`
  // (a copy of every original field, since they read off the pre-fan-out
  // `expandedItems`, not off each other), so a full-object spread of BOTH
  // would have the second one's copy of the ORIGINAL `stock_quantity` column
  // silently overwrite the first one's live-computed value.
  const mergedItems = (expandedItems as Array<Record<string, unknown>>).map((base, index) => ({
    ...base,
    stock_quantity: itemsWithBranchStock[index].stock_quantity,
    branch_stock: itemsWithBranchStock[index].branch_stock,
    image_gallery: itemsWithGallery[index].image_gallery,
  }))

  const facets = options.imageOnly ? await loadImageOnlyFacets(db, query, lowStockConfig, options.imageOnly, env) : undefined

  return {
    items: mergedItems.map(normalProductRow),
    total,
    page,
    pageSize,
    totalPages,
    ...(paged.groups ? { groups: paged.groups } : {}),
    ...(facets ? { facets } : {}),
    // The active rule set rides every product payload so POS/Products can
    // evaluate the SAME kernel client-side (badges, cart pricing) without
    // a second fetch -- and inherit it offline with the cached response.
    promotion_rules: promotionRules,
  }
}

// The order of the pages: name then barcode, or the date a sort asks for.
function exportOrderSql(sort: string): string {
  if (sort === 'created_desc') return 'p.created_at DESC, p.id DESC'
  if (sort === 'created_asc') return 'p.created_at ASC, p.id ASC'
  const byName = `${intraFamilyNameBarcodeSql('p.name', 'p.barcode')}, p.id ASC`
  return sort === 'name_desc' ? `lower(trim(p.name)) DESC, ${byName}` : byName
}

// A list without typed text is its matching rows: one walk of them. A typed list also shows the rest of each matched family,
// so it is ranked and read as its pages are. No name sibling is looked up with a statement per page of names.
async function readExportIds(opts: FamilyPaginationOptions,sort: string, hasSearchTerm: boolean): Promise<number[]> {
  const { db, params } = opts
  if (!hasSearchTerm) {
    const rows = await db.prepare(`SELECT p.id FROM products p ${opts.joinSql} ${opts.whereSql} ORDER BY ${exportOrderSql(sort)}`)
      .all<{ id: number }>(params)
    return rows.map((row) => Number(row.id))
  }
  const listed = await pageFamiliesByKeys<{ id: number; name: unknown }>({ ...opts, selectColumns: 'p.id, p.name, p.barcode, p.created_at' }, (await rankProductFamilies(opts)).keys)
  const names = [...new Set(listed.map((row) => String(row.name || '').trim().replace(/\s+/g, ' ')).filter(Boolean).map(sqliteNameKey))]
  const siblings = await db.prepare(`SELECT p.id FROM products p INDEXED BY idx_products_name_key_pg
    WHERE ${catalogProductSql()} AND p.name_key IN (SELECT value FROM json_each(@exportNames))`).all<{ id: number }>({ exportNames: JSON.stringify(names) })
  return [...new Set([...listed, ...siblings].map((row) => Number(row.id)))]
}

// A join is kept only when some finished SQL fragment reads its alias. The selected-branch stock join is read by the stock and
// issue filters alone; every other statement selects products columns, so a plain page or facet read skips it.
export function joinsReadBy(joins: readonly string[], fragments: ReadonlyArray<string | undefined>): string[] {
  const text = fragments.filter((fragment): fragment is string => Boolean(fragment)).join('\n')
  return joins.filter((join) => {
    const alias = /^\s*LEFT JOIN\s+\w+\s+(\w+)\s+ON\b/i.exec(join)?.[1]
    return !alias || new RegExp(`\\b${alias}\\.`).test(text)
  })
}
const filterJoinSql = (f: ReturnType<typeof buildSearchFilters>) => joinsReadBy(f.joins, [...f.where, f.matchRankSql, f.rankCteSql, f.matchTierSql, f.familyMemberWhereSql]).join('\n')

// Builds the same WHERE/params shape as backend/src/routes/products.ts's
// appendProductSearchFilters -- identical SQL, just @param -> our D1 adapter
// (which itself translates @param to positional ? before binding).
//
// branchId/stockState/groupState were previously accepted from the client
// (Products.tsx sends all three: branchId when a branch is selected,
// stockState from the Low/Out/In-stock filter, and groupState from the
// Grouped/Standalone filter) but silently dropped here, so none of those
// controls did anything server-side. Mirrors inventory.ts's
// appendInventoryProductFilters, which already had this fixed for the
// Inventory page.
//
// Products.tsx used to also force stockState to 'positive' (in-stock +
// low-stock, excluding out-of-stock) the moment a branch was picked, even
// with no stock filter actively selected -- fixed client-side; an empty
// stockState here means no stock-based filtering at all, same as with no
// branch selected.

// The Inventory Check restriction of a list as SQL terms over the product alias p (restrictIdsJson / excludeIdsJson: server-only, see ProductSearchOptions). A header row (is_group) is the family's title, never
// a product to count, so every check list (Not checked, Checked OK, Issues, Pending, a day) leaves it out, as the chips do. The list's own rows and the family members and name siblings that a typed search re-adds meet the SAME terms.
// qualifying: the terms of the statement that decides which FAMILIES are listed (leafOnly under a typed search only): a header with an active child that is not a header qualifies its family, though it is never a row.
const HEADER_TERM = 'COALESCE(p.is_group, 0) = 0'
const HEADER_QUALIFIES_TERM = `(COALESCE(p.is_group, 0) = 0 OR EXISTS(SELECT 1 FROM products leaf WHERE leaf.parent_id = p.id AND ${catalogProductSql('leaf', false)} AND COALESCE(leaf.is_group, 0) = 0))`
const checkTermsOf = (options: { restrictIdsJson?: string; excludeIdsJson?: string; leafOnly?: boolean }, qualifying = false): string[] => {
  const header = qualifying && options.leafOnly ? HEADER_QUALIFIES_TERM : HEADER_TERM
  return [
    ...(options.restrictIdsJson !== undefined ? ['p.id IN (SELECT value FROM json_each(@icRestrictIds))', header] : []),
    ...(options.excludeIdsJson !== undefined ? ['p.id NOT IN (SELECT value FROM json_each(@icExcludeIds))', header] : []),
  ]
}
const withCheckTerms = (sql: string, terms: readonly string[]): string => (terms.length ? `${sql} AND ${terms.join(' AND ')}` : sql)

/** "low,out" → ['low', 'out']; '' and 'all' pick nothing. */
function pickedValues(raw: unknown): string[] {
  return [...new Set(String(raw || '').toLowerCase().split(',').map((value) => value.trim()).filter((value) => value && value !== 'all'))]
}

function buildSearchFilters(query: Record<string, string>, lowStock: LowStockConfig, options: ProductSearchOptions = {}) {
  const where: string[] = [`${catalogProductSql()}`]
  const params: Record<string, unknown> = {}
  const joins: string[] = []

  const branchId = Number.parseInt(String(query.branchId || query.branch_id || ''), 10)
  // The till can tick several branches ("1,2"): their stock is added up, as the till's own cards do.
  const branchIds = [...new Set(pickedValues(query.branchId || query.branch_id).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))]
  if (branchIds.length > 1) {
    params.branchId = JSON.stringify(branchIds)
  } else if (Number.isFinite(branchId) && branchId > 0) {
    params.branchId = branchId
    joins.push('LEFT JOIN branch_stock selected_bs ON selected_bs.product_id = p.id AND selected_bs.branch_id = @branchId')
  }
  // Match the authoritative all-branch rollup used by stock writers. Do not
  // exclude inactive branches here: only the displayed branch choices are
  // active-only. The product_id-leading unique index bounds this correlated
  // lookup without joining/fanning out the product-family pagination rows.
  const stockExpr = branchIds.length > 1 ? '(SELECT COALESCE(SUM(picked_bs.quantity), 0) FROM branch_stock picked_bs WHERE picked_bs.product_id = p.id AND picked_bs.branch_id IN (SELECT value FROM json_each(@branchId)))'
    : params.branchId ? 'COALESCE(selected_bs.quantity, 0)'
    : '(SELECT COALESCE(SUM(catalog_bs.quantity), 0) FROM branch_stock catalog_bs WHERE catalog_bs.product_id = p.id)'

  // `ids` is the by-id lookup the client transport has always sent
  // (frontend/src/api/productReadTransport.ts -> getProductsByIds, e.g.
  // `?ids=7231&pageSize=1&include=...`), and this endpoint never read it.
  // The silent-drop consequence is not "an unfiltered list" here, it is the
  // WRONG RECORD: the caller asks for one id, takes items[0], and gets the
  // catalog's first row by the default name order instead. Reported live
  // 2026-09-03 -- opening Adjust Stock on "Dior Backstage Highlighter New
  // 002" (id 7231) loaded and would have written against "Abercrombie
  // Authantic 10ml" (id 1). Verified against a production snapshot:
  // `?ids=7231&pageSize=1` answered total 10212, items[0] = id 1.
  // The same silent drop also fed Products' undo/redo snapshots and the
  // brand/category/unit lookup snapshots.
  // A present-but-unusable `ids` resolves to "no rows", never "everything":
  // returning the whole catalog to a by-id lookup is exactly the failure
  // being fixed.
  // Not every unread param is a bug: `include` is never parsed HERE (the one
  // opt-in, tagged_lots, is read by GET /search -- productSearchIncludes), and
  // that is deliberate and harmless -- attachBranchStock/attachImageGallery/
  // attachBatchCounts run unconditionally for every product read, and the
  // Products page, POS and the branch stock column all depend on that data
  // arriving whether or not they asked for it. Do NOT "tidy" `include` into a
  // gate; it would silently strip fields those surfaces render.
  const rawIdFilter = query.ids ?? query.id
  if (rawIdFilter != null && String(rawIdFilter).trim() !== '') {
    const requestedIds = [...new Set(
      String(rawIdFilter)
        .split(',')
        .map((raw) => String(raw).trim())
        // Whole-token digits only. Number.parseInt is lenient and stops at
        // the first non-digit, so a malformed '1.5.2' would parse to 1 --
        // resolving a bad id to a DIFFERENT VALID PRODUCT, which is the
        // wrong-record failure this filter exists to prevent. A token that
        // is not an id must fall through to the 1 = 0 branch below.
        .filter((raw) => /^\d+$/.test(raw))
        .map((raw) => Number.parseInt(raw, 10))
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    )].slice(0, 100)
    if (!requestedIds.length) where.push('1 = 0')
    else {
      // One bound value whatever the count: D1 takes 100 a statement, and the statement binds other values too.
      params.byIds = JSON.stringify(requestedIds)
      where.push('p.id IN (SELECT value FROM json_each(@byIds))')
    }
  }
  // A by-id read is primary-key seeks. The indexed `is_active = 1` lets the planner walk the is_active index (the
  // whole catalogue) and test the id list on every entry instead. Kept outside the `ids` block above, which
  // scripts/test-products-by-id-lookup-pure.cjs executes on its own.
  if (Object.hasOwn(params, 'byIds')) where[0] = catalogProductSql('p', false)

  // `search` accepted as a third alias alongside query/q. A caller that
  // spells the term with a synonym used to get the WHOLE unfiltered catalog
  // back with a 200 -- a silent drop, not an error -- which is precisely how
  // the Change-stock picker shipped a search box that ignored what was typed
  // or scanned into it (StockAdjustModal.tsx sent `search=`; verified live
  // against a production snapshot: `?search=3348901770569` returned total
  // 10212, `?query=3348901770569` returned total 3). The client transport
  // now canonicalizes the key (frontend/src/api/productReadTransport.ts);
  // this accepts it server-side too so the contract is forgiving on both
  // ends rather than only where this codebase happens to route through.
  // NOTE: /filters strips all three aliases -- see its own comment.
  const rawSearchText = String(query.query || query.q || query.search || '')
  // The WHOLE search tail -- FTS5 MATCH, both trigram tables, the hybrid/
  // short-word/partial-word fallbacks, the exact-barcode equality probe,
  // the bm25 relevance rank and the discrete relevance TIER -- now comes
  // from lib/productSearchQuery.ts, which is the single implementation
  // every product picker in the app shares (Products, POS, Inventory,
  // Stock change, Fast stock-in, Returns' replacement picker, Promotions,
  // and -- via routes/branches.ts -- Transfer and the per-branch search).
  // This file used to carry its own ~90-line copy, and routes/inventory.ts
  // and routes/branches.ts each carried theirs; branches.ts's copy had
  // drifted into computing no bm25 rank at all, so the Transfer picker
  // ordered every name search alphabetically. See that module's header for
  // the ordering contract and why the tier is separate from the rank.
  const searchQuery = buildProductSearchQuery(rawSearchText, params, {
    mode: query.searchMode,
    catalogOnly: true,
    titleOnly: ['name', 'title'].includes(String(query.searchFields || query.search_fields || '').toLowerCase()),
    useSearchIndex: options.useSearchIndex !== false,
    rankedIds: parseRankedIds(query.rankIds, query.rankTiers),
  })
  const { matchRankSql, rankCteSql, matchTierSql, titleOnly, hasSearchTerm, familyMemberWhereSql } = searchQuery
  const searchWhereClause = searchQuery.whereClause
  if (searchQuery.activeWhereSql) where[0] = searchQuery.activeWhereSql

  // brand/category can now carry more than one value per product (see
  // migrations/0033_product_multi_category_brand.sql) -- a filter for
  // "Skincare" must also surface a product whose PRIMARY category is
  // something else but that's also tagged Skincare as a secondary value.
  // Matches against a `||`-delimited membership check on the new
  // categories/brands column (falling back to the single-value column
  // when categories/brands hasn't been populated yet -- covers any row
  // written before the multi-value columns existed or by a path that
  // doesn't call normalizeMultiValue), in addition to the existing exact
  // match on the primary column so nothing that worked before regresses.
  // % and _ are escaped since this is now a LIKE, not a plain `=`.
  const MULTI_VALUE_COLUMNS: Record<string, string> = { brand: 'brands', category: 'categories' }
  const escapeLike = (value: string) => value.replace(/[%_]/g, (m) => `\\${m}`)
  // tag_label (P4): the operator's own per-product chip -- filterable the
  // same exact-match way as the other facets.
  for (const field of ['brand', 'category', 'unit', 'supplier', 'tag_label']) {
    const values = String(query[field] || '')
      .split(',')
      .map((v) => v.trim())
      .filter((v) => v && v.toLowerCase() !== 'all')
    const multiCol = MULTI_VALUE_COLUMNS[field]
    const matchOneSql = (key: string) => multiCol
      ? `(lower(trim(COALESCE(p.${field}, ''))) = @${key} OR ('||' || lower(COALESCE(p.${multiCol}, p.${field}, '')) || '||') LIKE '%||' || @${key}esc || '||%' ESCAPE '\\')`
      : `lower(trim(COALESCE(p.${field}, ''))) = @${key}`
    if (values.length === 1) {
      params[field] = values[0].toLowerCase()
      if (multiCol) params[`${field}esc`] = escapeLike(values[0].toLowerCase())
      where.push(matchOneSql(field))
    } else if (values.length > 1) {
      // One JSON list per field, so a long selection binds 1-2 parameters instead of 1-2 per value (D1 caps a statement at 100).
      params[`${field}List`] = JSON.stringify(values.map((value) => value.toLowerCase()))
      const exactSql = `lower(trim(COALESCE(p.${field}, ''))) IN (SELECT value FROM json_each(@${field}List))`
      if (multiCol) {
        params[`${field}EscList`] = JSON.stringify(values.map((value) => escapeLike(value.toLowerCase())))
        where.push(`(${exactSql} OR EXISTS (SELECT 1 FROM json_each(@${field}EscList) WHERE ('||' || lower(COALESCE(p.${multiCol}, p.${field}, '')) || '||') LIKE '%||' || value || '||%' ESCAPE '\\'))`)
      } else where.push(exactSql)
    }
  }

  // The till and Products send several picks as one text ("low,out"): a product matching any of them is shown.
  const stockStates = pickedValues(query.stockState || query.stock_state)
  const everyLevel = stockStates.includes('out') && (stockStates.some((state) => state === 'in_stock' || state === 'positive') || (stockStates.includes('low') && stockStates.includes('healthy')))
  const stockClauses = everyLevel ? [] : stockStates.flatMap((stockState) => {
    const where: string[] = []
    if (stockState === 'low') where.push(`${stockExpr} > COALESCE(p.out_of_stock_threshold, 0) AND ${stockExpr} <= ${lowStockThresholdSql(lowStock, 'p.low_stock_threshold')}`)
    if (stockState === 'out') where.push(`${stockExpr} <= COALESCE(p.out_of_stock_threshold, 0)`)
    if (stockState === 'in_stock' || stockState === 'positive') where.push(`${stockExpr} > COALESCE(p.out_of_stock_threshold, 0)`)
    // 'healthy' is a stricter subset of 'in_stock'/'positive' -- above the
    // low stock threshold specifically, not just above zero/out threshold.
    // Lets the stock-status filter isolate the same "healthy" bucket the
    // stats tiles already report separately from low/out.
    // The out-of-stock half of this clause is not redundant: it used to be
    // carried implicitly by the low threshold always being >= the out one, an
    // assumption the owner's switch breaks (alerts off makes the low fragment
    // -1, and every out-of-stock row is above -1). Stated, it holds either way.
    if (stockState === 'healthy') where.push(`${stockExpr} > COALESCE(p.out_of_stock_threshold, 0) AND ${stockExpr} > ${lowStockThresholdSql(lowStock, 'p.low_stock_threshold')}`)
    return where
  })
  if (stockClauses.length) where.push(stockClauses.length === 1 ? stockClauses[0] : `(${stockClauses.map((clause) => `(${clause})`).join(' OR ')})`)

  // "Issues" quick filter -- see buildIssueStateClauses' own comment in
  // lib/searchMatch.ts for the exact scoped set and why each candidate
  // that ISN'T here (duplicate SKU/barcode, batch expiry, negative stock)
  // was left out rather than guessed at. Multi-value, OR'd -- a product
  // matching ANY requested issue is surfaced.
  const issueState = String(query.issueState || query.issue_state || '')
  const issueClause = buildIssueStateClauses(issueState, stockExpr)
  if (issueClause) where.push(issueClause)

  // "Grouped" here has to match how the frontend actually decides a product
  // is part of a group (see productGrouping.ts's resolveGroupKey): an
  // explicit is_group/parent_id link, OR simply sharing its (trimmed,
  // case-insensitive) name with another active product -- most real groups
  // in this catalog are plain duplicate-name rows (same item, different
  // branch/price/barcode) with no is_group/parent_id set at all.
  //
  // The name-duplicate half of that used to be a correlated EXISTS re-scan
  // of the whole products table for every row (O(n^2) over the catalog --
  // see migration 0010_product_name_grouping.sql for the full incident).
  // Migration 0010 made that a persisted, trigger-maintained fact on the
  // row itself (products.is_grouped_cached, kept in sync on insert/rename/
  // (de)activate/delete), but this route was never updated to actually read
  // it -- it kept re-deriving the same answer with the same expensive
  // subquery on every request. is_group/parent_id are already plain indexed
  // column reads (cheap, always current, no cache needed), so only the
  // name-duplicate check is replaced here.
  const groupStates = pickedValues(query.groupState || query.group_state)
  // Grouped and standalone together are every product: no clause.
  const groupState = groupStates.length > 1 && groupStates.includes('standalone') ? '' : groupStates[0] ?? ''
  if (groupState) {
    const groupedExpr = `(
      COALESCE(p.is_group, 0) = 1
      OR COALESCE(p.parent_id, 0) > 0
      OR COALESCE(p.is_grouped_cached, 0) = 1
    )`
    if (groupState === 'variant') where.push('COALESCE(p.parent_id, 0) > 0')
    else if (groupState === 'standalone') where.push(`NOT ${groupedExpr}`)
    else where.push(groupedExpr) // group / groups / grouped / parent
  }

  if (searchWhereClause) where.push(searchWhereClause)
  if (options.restrictIdsJson !== undefined) params.icRestrictIds = options.restrictIdsJson
  if (options.excludeIdsJson !== undefined) params.icExcludeIds = options.excludeIdsJson
  where.push(...checkTermsOf(options, hasSearchTerm))

  return { where, joins, params, stockExpr, matchRankSql, rankCteSql, matchTierSql, titleOnly, hasSearchTerm, familyMemberWhereSql, rankedIdDriver: searchQuery.rankedIdDriver, candidates: searchQuery.candidates, searchWhereClause }
}

function isProductSearchIndexUnavailable(error: unknown): boolean {
  const message = String((error as Error)?.message || error || '').toLowerCase()
  return /no such table: products_fts|no such table: products_fts_code|no such table: products_fts_name_trigram|no such module: fts5|unable to use function match/.test(message)
}

async function searchProductsWithIndexFallback(env: Env, query: Record<string, string>) {
  try {
    return await searchProductsPayload(env, query)
  } catch (error) {
    if (!isProductSearchIndexUnavailable(error)) throw error
    return searchProductsPayload(env, query, { useSearchIndex: false })
  }
}

// The Inventory Check twin: the same index-unavailable fallback with the server-only id restriction. Separate so the shared reader's source (pinned by
// test-worker-perf-2-round-trips-pure.cjs) stays untouched.
async function searchRestrictedProductsWithIndexFallback(env: Env, query: Record<string, string>, restriction: Pick<ProductSearchOptions, 'restrictIdsJson' | 'excludeIdsJson' | 'leafOnly' | 'ranked' | 'grouping' | 'lowStock' | 'exportIds'>) {
  try {
    return await searchProductsPayload(env, query, restriction)
  } catch (error) {
    if (!isProductSearchIndexUnavailable(error)) throw error
    return searchProductsPayload(env, query, { ...restriction, useSearchIndex: false })
  }
}

// The image-only twin of the function above: same index-unavailable fallback,
// plus the received window and facets. Kept separate so the shared reader's
// source (pinned by test-worker-perf-2-round-trips-pure.cjs) stays untouched.
async function searchImageOnlyProductsWithIndexFallback(env: Env, query: Record<string, string>, imageOnly: NonNullable<ProductSearchOptions['imageOnly']>, ranked?: RankedScope) {
  try {
    return await searchProductsPayload(env, query, { imageOnly, ranked })
  } catch (error) {
    if (!isProductSearchIndexUnavailable(error)) throw error
    return searchProductsPayload(env, query, { imageOnly, ranked, useSearchIndex: false })
  }
}

// list_walk: the pictures-only role's plain list takes its family order from the index walk and keeps it, without a promoted lead and under a key of its own
// (lib/productListOrder.ts). Kept is only the order of product family keys: the rows are read live and projected to the role's fields as before. Every other read
// of this role (storedOnly) keeps its statement.
async function imageOnlyListScope(c: Context<{ Bindings: Env; Variables: { user: SessionUser } }>): Promise<RankedScope | undefined> {
  if (!await readSwitch(c.env, 'list_walk')) return undefined
  let versions: string
  try { versions = await catalogReadVersion(c.env, ['products']) } catch { versions = unsafeVersionToken() }
  return { ctx: c.executionCtx, request: c.req.raw, versions, edgeVersions: versions, identity: cacheIdentity(c), ttlSeconds: getPlanLimits(c.env).productListCacheSeconds,
    listWalk: true, storedOnly: true, plain: true }
}

function productSearchIncludes(query: Record<string, string>): Set<string> {
  return new Set(String(query.include || '').split(',').map((part) => part.trim()).filter(Boolean))
}

// include=tagged_lots folds the held-stock groups for exactly this page's rows
// into the answer (the Products list used to make a second request for them).
// Read live, after the page cache: held lots move without every writer bumping
// the products version. Same gate and same reader as GET
// /api/inventory/tagged-lots; they sit beside `items`, never inside a row, so
// they still cannot reach a group total or a picker. A caller without
// Inventory view gets no key and keeps the separate request's refusal.
async function attachFoldedTaggedLots<T extends { items: unknown }>(env: Env, user: SessionUser, include: ReadonlySet<string>, payload: T, admitted = false): Promise<T & { tagged_lots?: unknown[] }> {
  if (!include.has('tagged_lots') || !admitted && getActionTier(user, 'inventory', 'view') === 'none') return payload
  const pageIds = (payload.items as Array<Record<string, unknown>>).map((row) => Number(row.id))
  return { ...payload, tagged_lots: await readTaggedLotGroups(getDb(env), pageIds) }
}

// include=lots (INV-A S3) folds each row's received dates into the answer: `lots: [{id, received_at, expiry_date, lot_code, batch_number, supplier_name,
// branches: [{branch_id, quantity}]}]`, so a screen that counts or edits by received date reads them from the rows it already holds instead of one
// GET /api/batches per product. Read live after the page cache like tagged_lots, so the cache entry and its key are unchanged; without the token nothing
// is added to any shape. It lists a row's ACTIVE lots that have a branch row, in listBatchesForProduct's first-in-first-out order (soonest expiry, no
// expiry last, then received date, then id), at most productListLotsPerRow per row with `lots_more: true` on a row that has more (the rest load through
// GET /api/batches as before). Money-free by construction: the statement selects no cost, payment or credit column. ONE statement for the whole page: the
// ids are one json_each parameter and the join to the branch rows is the unique (batch_id, branch_id) index. The order and the cap are applied here, not by
// the statement: an ORDER BY (and a window rank, which the first version used) is a sort the database counts as rows read again -- 2,151 against 849 rows
// for the same 50 products on the budget seed -- and a lot of a page costs its own row plus one per branch it sits in either way. So the cap bounds the
// payload and the work per row, not the rows read; a row's lots are few (4.3 on average in production).
// Gated like the batches read it mirrors (Inventory view, POS or Sales view): a caller outside it gets rows without the key.
type PageLotRow = { product_id: number; id: number; received_at: string | null; expiry_date: string | null; lot_code: string | null; batch_number: number | null
  supplier_name: string | null; branch_id: number; quantity: number }
// The order of listBatchesForProduct: (expiry_date IS NULL), expiry_date, received_at, id -- SQLite sorts NULL below every value, text by byte.
const compareText = (a: string | null, b: string | null): number => (a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1)
function compareLotsFifo(a: { expiry_date: string | null; received_at: string | null; id: number }, b: { expiry_date: string | null; received_at: string | null; id: number }): number {
  if ((a.expiry_date === null) !== (b.expiry_date === null)) return a.expiry_date === null ? 1 : -1
  return compareText(a.expiry_date, b.expiry_date) || compareText(a.received_at, b.received_at) || a.id - b.id
}
// `admitted`: the caller has already decided this viewer may read lots (the Inventory Check routes admit by the Inventory Check received-date grant, which does not
// require the Inventory page); the quantities are then cut by that route's own projection.
export async function attachLotRows<T extends { items: unknown }>(env: Env, user: SessionUser, include: ReadonlySet<string>, payload: T, admitted = false): Promise<T> {
  if (!include.has('lots')
    || !(admitted || getActionTier(user, 'inventory', 'view') === 'full' || hasPermission(user, 'pos') || getActionTier(user, 'sales', 'view') === 'full')) return payload
  const items = payload.items as Array<Record<string, unknown>>
  const ids = [...new Set(items.map((row) => Number(row.id)).filter((id) => Number.isSafeInteger(id) && id > 0))]
  if (!ids.length) return payload
  const cap = getPlanLimits(env).productListLotsPerRow
  const rows = await getDb(env).prepare(`
    SELECT pb.variant_product_id AS product_id, pb.id AS id, pb.received_at AS received_at, pb.expiry_date AS expiry_date, pb.lot_code AS lot_code,
           pb.batch_number AS batch_number, pb.supplier_name AS supplier_name, bbs.branch_id AS branch_id, bbs.quantity AS quantity
    FROM json_each(@ids) wanted
    JOIN product_batches pb ON pb.variant_product_id = wanted.value AND pb.is_active = 1
    JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id
  `).all<PageLotRow>({ ids: JSON.stringify(ids) })
  type Lot = { id: number; received_at: string | null; expiry_date: string | null; lot_code: string | null; batch_number: number | null; supplier_name: string | null; branches: Array<{ branch_id: number; quantity: number }> }
  const lotById = new Map<number, Lot>()
  const lotsByProduct = new Map<number, Lot[]>()
  for (const row of rows) {
    let lot = lotById.get(Number(row.id))
    if (!lot) {
      lot = { id: Number(row.id), received_at: row.received_at, expiry_date: row.expiry_date, lot_code: row.lot_code, batch_number: row.batch_number, supplier_name: row.supplier_name, branches: [] }
      lotById.set(lot.id, lot)
      const productId = Number(row.product_id)
      const list = lotsByProduct.get(productId)
      if (list) list.push(lot); else lotsByProduct.set(productId, [lot])
    }
    lot.branches.push({ branch_id: Number(row.branch_id), quantity: Number(row.quantity) || 0 })
  }
  return { ...payload, items: items.map((row) => {
    const all = lotsByProduct.get(Number(row.id)) ?? []
    const kept = all.length > 1 ? [...all].sort(compareLotsFifo) : all
    for (const lot of kept) if (lot.branches.length > 1) lot.branches.sort((a, b) => a.branch_id - b.branch_id)
    return { ...row, lots: kept.slice(0, cap), ...(kept.length > cap ? { lots_more: true } : {}) }
  }) }
}

// The shared Products list reader (INV-A S4a): version -> cachedJsonResponse -> refresh on a hit -> the live attachments (tagged_lots, lots). GET /search and
// GET /api/inventory-checks/list both call it, so one cache entry serves both pages. The caller has already decided who may read (surface denial, image-only).
//   include        the live attachments to add (default: the tokens of query.include). They are read after the cache, so they are never part of the key.
//   keyRequest     the request the cache key is built from (default: the incoming one). Inventory builds the canonical Products URL here, so its key is Products'.
//   restrictIdsJson / excludeIdsJson / setKey / setVersion
//                  the server-only Inventory Check restriction: the ids (JSON array) the cohort is limited to or leaves out, a label for the key, and the
//                  inventory_checks version the id set was read at. Without them the key and the statements are exactly what they were.
// A `lots` token in the URL's include parameter is dropped from the key: it adds rows after the cache and changes nothing the entry holds.
// The page payload cache's lifetime with catalog_ranked_scope OFF: exactly what it has always been. ON, the ranked-scope entry lives productListCacheSeconds (planTier).
// (the lifetime is getPlanLimits(env).productListLegacyCacheSeconds, 20 s on both tiers)
export type ProductSearchListOptions = {
  include?: ReadonlySet<string>
  keyRequest?: Request
  restrictIdsJson?: string
  excludeIdsJson?: string
  /** Read leaf-only (see ProductSearchOptions.leafOnly): the key carries it through setKey. */
  leafOnly?: boolean
  /** The caller wants the ids of one page in no order (a filter being issued): never the shared ranking of the whole scope, whatever catalog_ranked_scope says. */
  idsOnly?: boolean
  /** See RankedScope.storedOnly. */
  storedOnly?: boolean
  setKey?: string
  setVersion?: string
  /** Inventory Check groupBy: rank by the grouping (see ProductSearchOptions.grouping). The key gains the grouping; the ranked scope is used whatever catalog_ranked_scope says. */
  grouping?: { by: InventoryCheckGrouping; checkOrg: number | null }
  /** The caller has already admitted this viewer to the lots / held-stock attachments (see attachLotRows). */
  lotsAdmitted?: boolean
  taggedLotsAdmitted?: boolean
}
// A typed search: text in a search box (a name, a word, a barcode scan) or the list of ids the till ranked itself (rankIds, any length). Its key is unique to the keystroke.
export function isTypedSearch(query: Record<string, string>): boolean {
  return String(query.rankIds ?? '').trim() !== '' || String(query.query || query.q || query.search || '').trim() !== ''
}
export async function readProductSearchList(c: Context<{ Bindings: Env; Variables: { user: SessionUser } }>, query: Record<string, string>, options: ProductSearchListOptions = {}) {
  const user = c.get('user')
  const include = options.include ?? productSearchIncludes(query)
  const restricted = options.restrictIdsJson !== undefined || options.excludeIdsJson !== undefined
  let keyRequest = options.keyRequest ?? c.req.raw
  const keyUrl = new URL(keyRequest.url)
  const tokens = (keyUrl.searchParams.get('include') ?? '').split(',').map((part) => part.trim()).filter(Boolean)
  if (tokens.includes('lots') || restricted) {
    if (tokens.includes('lots')) {
      const kept = tokens.filter((token) => token !== 'lots')
      if (kept.length) keyUrl.searchParams.set('include', kept.join(',')); else keyUrl.searchParams.delete('include')
    }
    if (restricted) keyUrl.searchParams.set('ic_set', options.setKey ?? 'set')
    keyRequest = new Request(keyUrl.toString(), { method: 'GET' })
  }
  if (options.grouping) {
    keyUrl.searchParams.set('ic_group', options.grouping.by)
    keyRequest = new Request(keyUrl.toString(), { method: 'GET' })
  }
  // catalog_ranked_scope ON: no page payload is cached. The ranking of the page's window is (lib/rankedScope.ts) and every row is read live by key, so nothing needs refreshing.
  // A version that cannot be read gives an unsafe token: no key, the ranking is computed for this request and stored nowhere (fail closed, never a stale answer).
  // A typed search keeps the page path below: a stored ranking is never read again for a key unique to the keystroke, and the ranked read costs more rows and calls than the page it replaces.
  // (The Inventory Check lists read the shared ranking and keep it.)
  // A grouped list (Inventory Check groupBy) always takes this path: its order ignores promotions, so its entry is keyed on the products (and stock) version and the inventory_checks version alone.
  if (options.grouping || (!options.idsOnly && !(!restricted && isTypedSearch(query)) && await readSwitch(c.env, 'catalog_ranked_scope'))) {
    let versions: string, edgeVersions: string, lowStock: LowStockConfig | null = null
    try {
      if (options.grouping) {
        const { version: baseVersion, line } = await productSearchCacheVersions(c.env, query)
        lowStock = line
        edgeVersions = baseVersion
        versions = `${baseVersion}:icg:${options.setVersion ?? ''}`
      } else {
        const { version: baseVersion, extra: [promotions], line } = await productSearchCacheVersions(c.env, query, ['promotions'])
        lowStock = line
        edgeVersions = `${baseVersion}:promo:${promotions}`
        versions = restricted ? `${baseVersion}:ic:${options.setVersion ?? ''}:promo:${promotions}` : edgeVersions
      }
    } catch { versions = edgeVersions = unsafeVersionToken() }
    const limits = getPlanLimits(c.env)
    // ranking_hour: the Products ranking is kept an hour instead of the plan's figure. Only the order is kept (prices and stock are read by key), and every writer of
    // what the order or a filter reads moves the products or promotions version (scripts/test-products-r1-switches-pure.cjs).
    // A stock or issue filter keeps the plan's figure (its membership moves with more writers), and a promotion boundary still ends the entry (lib/rankedScope.ts).
    const anHour = !options.grouping && !restricted && !productSearchMembershipReadsStock(query) && await readSwitch(c.env, 'ranking_hour')
    const ttlSeconds = anHour ? Math.max(3_600, limits.productListCacheSeconds) : limits.productListCacheSeconds
    const rankedPayload = await searchRestrictedProductsWithIndexFallback(c.env, query, { restrictIdsJson: options.restrictIdsJson, excludeIdsJson: options.excludeIdsJson, leafOnly: options.leafOnly, grouping: options.grouping, lowStock,
      ranked: { ctx: c.executionCtx, request: keyRequest, versions, edgeVersions, identity: cacheIdentity(c), ttlSeconds, listWalk: await readSwitch(c.env, 'list_walk'), storedOnly: options.storedOnly } })
    const [taggedRanked, lotsRanked] = await Promise.all([attachFoldedTaggedLots(c.env, user, include, rankedPayload, options.taggedLotsAdmitted === true), attachLotRows(c.env, user, include, rankedPayload, options.lotsAdmitted === true)])
    return lotsRanked === rankedPayload ? taggedRanked : { ...taggedRanked, items: lotsRanked.items }
  }
  const { version: baseVersion, line: lowStock } = await productSearchCacheVersions(c.env, query)
  const version = restricted ? `${baseVersion}:ic:${options.setVersion ?? ''}` : baseVersion
  let produced = false
  const cachedPayload = await cachedJsonResponse(keyRequest, c.executionCtx, version, getPlanLimits(c.env).productListLegacyCacheSeconds, async () => {
    produced = true
    return searchRestrictedProductsWithIndexFallback(c.env, query, { restrictIdsJson: options.restrictIdsJson, excludeIdsJson: options.excludeIdsJson, leafOnly: options.leafOnly, lowStock })
  }, cacheIdentity(c))
  // I2-1: a cache hit is refreshed to live rows + stock (see productSearchCacheVersion).
  const payload = produced ? cachedPayload
    : { ...cachedPayload, items: await refreshCachedProductRows(c.env, cachedPayload.items as Array<Record<string, unknown>>) }

  const [withTagged, withLots] = await Promise.all([attachFoldedTaggedLots(c.env, user, include, payload, options.taggedLotsAdmitted === true), attachLotRows(c.env, user, include, payload, options.lotsAdmitted === true)])
  return withLots === payload ? withTagged : { ...withTagged, items: withLots.items }
}

app.get('/search', async (c) => {
  const query = c.req.query()
  const user = c.get('user')
  const surface = parseProductReadSurface(query.surface)
  const denial = productSurfaceDenialReason(user, surface)
  if (denial) return c.json({ error: denial }, 403)
  if (isImageOnlyRead(user, surface)) {
    c.header('Cache-Control', 'private, no-store')
    try {
      const { grants: _grants, ...list } = await loadImageOnlyList(c.env, user, query, [], imageOnlyFacetCacheContext(c), () => imageOnlyListScope(c))
      return c.json(list)
    } catch (error) {
      return imageOnlyQueryErrorResponse(c, error)
    }
  }
  if (query.money_precision_version!==undefined && !['0','1'].includes(query.money_precision_version))
    return c.json({error:'Unsupported product pricing read version.',code:'money_precision_version_invalid'},400)
  // Live, never cached: the export asks again at the end to see whether the list changed meanwhile.
  if (query.exportIds === '1') return c.json(await searchRestrictedProductsWithIndexFallback(c.env, query, { exportIds: true }))

  return c.json(await readProductSearchList(c, query))
})

// ---- G37: the client search index ------------------------------------
//
// The admin pickers match on the client with the shared core
// (lib/searchCore.ts) over these pages, then hydrate the ranked ids through
// /search?rankIds=. Each page covers a FIXED id range, so an edit changes
// one page and a client that already holds the others gets a tiny
// "unchanged" answer for them (it sends the page hash it holds as ?have=).
// Every answer lists the occupied pages (`buckets`): the live catalog's ids
// run 1-12k and then 46k-47k, so walking every range would waste requests.
// Pages are built once per products cache version per colo (Cache API), so
// D1 reads each active row once per catalog change, not once per search.
// Only search fields are shipped: no cost, price or stock.
export const SEARCH_INDEX_FORMAT = 1
export const SEARCH_INDEX_PAGE_IDS = 2000

// Every surface that may run a product search may hold the index, except a
// Products-only reader restricted to image fields.
export function productSearchIndexDenialReason(user: SessionUser): string | null {
  if (productSurfaceDenialReason(user, 'pos') === null || productSurfaceDenialReason(user, 'inventory') === null) return null
  if (productSurfaceDenialReason(user, 'products') === null && !isImageOnlyRead(user, 'products')) return null
  return 'You do not have permission to view the product catalog'
}

function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

export async function buildProductSearchIndexPage(env: Env, page: number, version: string) {
  const db = getDb(env)
  const lo = page * SEARCH_INDEX_PAGE_IDS
  const hi = lo + SEARCH_INDEX_PAGE_IDS
  // Occupied ranges by a primary-key skip walk: one MIN(id) probe per
  // occupied range, never a scan.
  // The page is a PRIMARY-KEY range. `+is_active` keeps the planner on that range: with the indexed predicate it
  // walks the is_active index (every active product, plus a table read each) and discards the rows outside the id
  // window -- a whole-catalogue read for a 2,000-id page.
  const [bucketRows, rows] = await Promise.all([
    db.prepare(`WITH RECURSIVE bucket(n) AS (
        SELECT CAST((SELECT MIN(id) FROM products WHERE id >= 0) / @size AS INTEGER)
        UNION ALL
        SELECT CAST((SELECT MIN(id) FROM products WHERE id >= (n + 1) * @size) / @size AS INTEGER) FROM bucket WHERE n IS NOT NULL LIMIT 10000
      ) SELECT n FROM bucket WHERE n IS NOT NULL`).all<{ n: number }>({ size: SEARCH_INDEX_PAGE_IDS }),
    db.prepare(`SELECT id, name, brand, category, barcode, sku, COALESCE(is_group, 0) AS is_group FROM products
      WHERE id >= @lo AND id < @hi AND ${catalogProductSql('products', false)} ORDER BY id`).all<Record<string, unknown>>({ lo, hi }),
  ])
  const text = (value: unknown): string => (value == null ? '' : String(value))
  const packed = rows.map((row) => [Number(row.id), text(row.name), text(row.brand), text(row.category), text(row.barcode), text(row.sku)])
  const body = JSON.stringify(packed)
  return {
    format: SEARCH_INDEX_FORMAT,
    version,
    page,
    buckets: bucketRows.map((row) => Number(row.n)),
    pageIds: SEARCH_INDEX_PAGE_IDS,
    // "all": until 1 January 2027 an account without the cost right was sent these rows without their texts, under the hash of the full rows. A device keeps what it holds
    // while the hash is the same, so the hash had to change once.
    hash: fnv1aHex(`${SEARCH_INDEX_FORMAT}:all:${page}:${body}`),
    // Header rows are searched like any product, but are no product the Conflicts tab compares. Outside the hash, so a held page is never sent again for it.
    groupRows: rows.filter((row) => Number(row.is_group) !== 0).map((row) => Number(row.id)),
    rows: packed,
  }
}

app.get('/search-index', async (c) => {
  const denial = productSearchIndexDenialReason(c.get('user'))
  if (denial) return c.json({ error: denial }, 403)
  const page = clampInt(c.req.query('page'), 0, 0, 10000)
  const have = String(c.req.query('have') || '')
  const version = await getVersionWithFallback(c.env, 'products')
  const cacheUrl = new URL(c.req.url)
  cacheUrl.search = `?page=${page}&format=${SEARCH_INDEX_FORMAT}`
  const payload = await cachedJsonResponse(new Request(cacheUrl.toString(), { method: 'GET' }), c.executionCtx, version, getPlanLimits(c.env).productSearchIndexCacheSeconds,
    () => buildProductSearchIndexPage(c.env, page, version), cacheIdentity(c))
  c.header('Cache-Control', 'private, no-store')
  if (have && have === payload.hash) {
    return c.json({ format: payload.format, version: payload.version, page: payload.page, buckets: payload.buckets, pageIds: payload.pageIds, hash: payload.hash, groupRows: payload.groupRows, unchanged: true })
  }
  // Not c.json: the cost wall (lib/acquisitionCostAccess.ts) reads a text under `rows` as packed money data and empties it. These rows are an id, a name and search words, the same
  // for everyone who may ask (test-search-list-for-everyone-pure.cjs pins the columns).
  return c.body(JSON.stringify(payload), 200, { 'Content-Type': 'application/json' })
})

app.get('/', async (c) => {
  const user = c.get('user')
  const surface = parseProductReadSurface(c.req.query('surface'))
  const denial = productSurfaceDenialReason(user, surface)
  if (denial) return c.json({ error: denial }, 403)
  // P4-4a: this bare list used to bypass the 20s versioned cache that
  // /search (just above) already goes through, so every call re-ran the
  // full product query. Same version namespace ('products'), same TTL (productListLegacyCacheSeconds) --
  // this endpoint is just /search with a fixed page/pageSize.
  const version = await productSearchCacheVersion(c.env, {})
  let produced = false
  const cachedPayload = await cachedJsonResponse(c.req.raw, c.executionCtx, version, getPlanLimits(c.env).productListLegacyCacheSeconds, async () => {
    produced = true
    return searchProductsPayload(c.env, { page: '1', pageSize: '100' })
  }, cacheIdentity(c))
  const payload = produced ? cachedPayload
    : { ...cachedPayload, items: await refreshCachedProductRows(c.env, cachedPayload.items as Array<Record<string, unknown>>) }
  const items = isImageOnlyRead(user, surface)
    ? payload.items.map((item) => restrictToImageOnlyFields(item as Record<string, unknown>, getMergedPermissions(user)))
    : payload.items
  return c.json(items)
})

// The till's first list. With list_walk (and the ranked scope it needs) the unfiltered list uses the shared list order as GET /search does; no attachment is added, so the body is the one
// this endpoint always gave. A filtered list, a typed search, and every list with the switch off are ranked for this request alone as before.
async function readBootstrapList(c: Context<{ Bindings: Env; Variables: { user: SessionUser } }>, query: Record<string, string>) {
  const shared = !isTypedSearch(query) && await readSwitch(c.env, 'list_walk') && await readSwitch(c.env, 'catalog_ranked_scope')
  if (!shared) return searchProductsWithIndexFallback(c.env, query)
  const url = new URL(c.req.url)
  url.pathname = url.pathname.replace(/\/bootstrap\/?$/, '/search')
  url.searchParams.delete('metadata')
  return readProductSearchList(c, query, { include: new Set(), storedOnly: true, keyRequest: new Request(url.toString(), { method: 'GET' }) })
}

app.get('/bootstrap', async (c) => {
  const query = c.req.query()
  const user = c.get('user')
  const surface = parseProductReadSurface(query.surface)
  const denial = productSurfaceDenialReason(user, surface)
  if (denial) return c.json({ error: denial }, 403)
  if (isImageOnlyRead(user, surface)) {
    c.header('Cache-Control', 'private, no-store')
    try {
      const { grants, facets, ...list } = await loadImageOnlyList(c.env, user, query, ['metadata'], imageOnlyFacetCacheContext(c), () => imageOnlyListScope(c))
      const branches = grants.branchStock
        ? await getDb(c.env).prepare('SELECT id, name, is_default, is_active FROM branches WHERE is_active = 1 ORDER BY is_default DESC, id ASC').all()
        : undefined
      return c.json({
        ...list,
        facets,
        ...(shouldLoadProductBootstrapMetadata(query.metadata)
          ? { filters: { brands: facets.brands ?? [], categories: facets.categories ?? [], units: [], suppliers: [], tags: [], promotions: [], initials: [] }, initials: [] }
          : {}),
        ...(branches ? { branches } : {}),
      })
    } catch (error) {
      return imageOnlyQueryErrorResponse(c, error)
    }
  }
  if (query.money_precision_version!==undefined && !['0','1'].includes(query.money_precision_version))
    return c.json({error:'Unsupported product pricing read version.',code:'money_precision_version_invalid'},400)
  const db = getDb(c.env)
  const includeFilterMetadata = shouldLoadProductBootstrapMetadata(query.metadata)
  // POS.tsx's loadCatalogData() reads this endpoint's response as
  // { items, ..., branches, filters, initials } and only treats branch
  // metadata as loaded once `branches` comes back as a real array (see
  // applyBranchMetadata / catalogMetadataLoadedRef there). This endpoint
  // never actually queried or included branches -- it's not a case of a
  // dropped column, `branches` simply never existed in this response --
  // so that condition could never be satisfied, POS.tsx kept re-entering
  // the bootstrap branch of loadCatalogData on every load instead of ever
  // falling through to the plain /search path, and the branch selector/
  // filter had nothing to populate from. Added the same active-branches
  // query routes/branches.ts's list endpoint uses.
  const [products, filters, branchRows] = await Promise.all([
    readBootstrapList(c, query),
    includeFilterMetadata ? loadProductFilters(c.env, query) : Promise.resolve(null),
    // POS only consumes these four fields. Keeping this bootstrap projection
    // narrow avoids shipping location/phone/manager/notes/timestamps on every
    // first catalog window.
    db.prepare('SELECT id, name, is_default, is_active FROM branches WHERE is_active = 1 ORDER BY is_default DESC, id ASC').all(),
  ])
  return c.json({
    ...products,
    ...(filters ? { filters, initials: filters.initials } : {}),
    branches: branchRows,
  })
})

// GET /filters is the catalog's facet vocabulary (categories, brands, suppliers,
// units, initials). It was the one product read with no permission check at
// all, so any signed-in account -- a user with no products/pos/inventory grant
// -- could enumerate the catalog's supplier and brand lists. Callers do not all
// send `surface` (POS and the promotion rule editor omit it), so the gate is
// "may read the catalog on ANY surface", not the caller's declared one.
function catalogVocabularyDenialReason(user: SessionUser): string | null {
  const surfaces: ProductReadSurface[] = ['products', 'pos', 'inventory']
  if (surfaces.some((surface) => productSurfaceDenialReason(user, surface) === null)) return null
  if (getActionTier(user, 'promotions', 'view') !== 'none') return null
  return 'You do not have permission to view the product catalog'
}

// Read-mostly catalog metadata is cached on the versions of everything it reads (6.0.970), so a repeat costs no
// D1 rows until a product, stock, settings or promotion write moves a version. The cached body is actor-neutral;
// every permission check and per-role projection still runs on each request, after the cache.
async function catalogReadVersion(env: Env, namespaces: readonly string[]): Promise<string> {
  const versions = await getVersionsWithFallback(env, namespaces)
  return versions.map((version, index) => `${namespaces[index]}:${version}`).join('|')
}
const PRODUCT_FILTERS_VERSIONS = ['products', 'stock', 'settings', 'promotions'] as const
// The vocabulary reads stock only through the stock-state and issue filters (buildSearchFilters: stockExpr is referenced by those terms alone; the active test is is_active, never
// stock). A request without them does not depend on the 'stock' version, which every sale moves, so its entry survives sales. Same predicate the page cache uses.
// The cached body holds no promotion list (read per request, outside the entry: rules are active by date, which no write announces), so a promotion change never recomputes the
// facets and 'promotions' is no part of the vocabulary entry's key. PRODUCT_FILTERS_VERSIONS above stays what the image-only facet cache keys on.
const PRODUCT_FILTERS_BODY_VERSIONS = ['products', 'stock', 'settings'] as const
const PRODUCT_FILTERS_BODY_VERSIONS_WITHOUT_STOCK = ['products', 'settings'] as const
export function productFiltersVersions(query: Record<string, string>): readonly string[] {
  return productSearchMembershipReadsStock(query) ? PRODUCT_FILTERS_BODY_VERSIONS : PRODUCT_FILTERS_BODY_VERSIONS_WITHOUT_STOCK
}
// branchId, branch_id and surface reach the vocabulary's SQL only through the stock-state and issue terms (buildSearchFilters: stockExpr and the selected_bs join), so a request without
// one shares a single entry across every branch and surface; a request with one keeps them in its key.
export function canonicalFiltersQuery(query: Record<string, string>): Record<string, string> {
  if (productSearchMembershipReadsStock(query)) return query
  const { branchId: _branchId, branch_id: _branchIdAlt, surface: _surface, ...rest } = query
  return rest
}

app.get('/filters', async (c) => {
  const denial = catalogVocabularyDenialReason(c.get('user'))
  if (denial) return c.json({ error: denial }, 403)
  const user = c.get('user')
  const imageOnly = isImageOnlyVocabularyUser(user)
  // An image-only reader's filter query is ignored: any narrowing parameter would
  // let the option lists answer questions about fields the role cannot see.
  const filtersQuery = imageOnly ? {} : canonicalFiltersQuery(c.req.query())
  const filtersUrl = new URL(c.req.url)
  if (imageOnly) filtersUrl.search = ''
  else for (const name of ['branchId', 'branch_id', 'surface']) if (!(name in filtersQuery)) filtersUrl.searchParams.delete(name)
  const [facets, promotions] = await Promise.all([
    cachedJsonResponse(new Request(filtersUrl.toString(), { method: 'GET' }), c.executionCtx,
      await catalogReadVersion(c.env, productFiltersVersions(filtersQuery)), getPlanLimits(c.env).catalogVocabularyCacheSeconds, () => loadProductFilterFacets(c.env, filtersQuery), cacheIdentity(c)),
    loadPromotionFacet(c.env),
  ])
  const vocabulary = withPromotionFacet(facets, promotions)
  return c.json(imageOnly ? projectVocabularyForImageOnly(vocabulary, user) : vocabulary)
})

// D4 (Part 578, item 4): a lot's supplier IDENTITY, resolving a name-only lot
// (supplier_id NULL) to the suppliers row its recorded name matches -- the same
// match-only rule D5a applied at receive time, and stockLedgerQuery.ts:112 uses
// when filtering by a supplier. Without this resolution one real supplier splits
// on the detail report into an 'id:5' group (id-attributed lots) and a
// 'name:acme' group (name-only lots that never got linked), double-counting the
// supplier. Resolving name -> id at read time collapses both into one 'id:5'
// group. ORDER BY id keeps the pick deterministic if two rows ever share a name;
// a name with no supplier match falls through to the legacy 'name:' key so an
// unlinked supplier still shows as its own row (not silently merged into another).
const RESOLVED_SUPPLIER_ID_SQL =
  `COALESCE(pb.supplier_id, (SELECT s.id FROM suppliers s WHERE lower(trim(s.name)) = lower(trim(pb.supplier_name)) ORDER BY s.id LIMIT 1))`
// 'none' is a real group, not a gap: a lot nobody attributed is exactly what
// the owner asked to be able to SEE ("some items have no supplier ... make it
// 'No supplier'"). Without the final fallback the key was NULL and the group
// was filtered away below, so no frontend label could ever reach it.
const SUPPLIER_KEY_SQL =
  `COALESCE('id:' || (${RESOLVED_SUPPLIER_ID_SQL}), NULLIF('name:' || lower(trim(COALESCE(pb.supplier_name, ''))), 'name:'), 'none')`

// The details window's branch choice (branchIds) over one product's received dates: a date is at a chosen branch when it
// has a stock row there or was received there, and only the chosen branches' quantities are summed. null = all branches.
function productLotScope(productId: number, branchIds: number[] | null) {
  const chosen = (column: string) => branchIds ? ` AND +${column} IN ${BRANCH_ID_LIST_SQL}` : ''
  return {
    lotSums: `LEFT JOIN (
      SELECT batch_id, SUM(quantity) AS qty FROM branch_batch_stock WHERE batch_id IN (SELECT id FROM product_batches WHERE variant_product_id = @productId)${chosen('branch_id')} GROUP BY batch_id
    ) bbs ON bbs.batch_id = pb.id`,
    shownLots: `(pb.is_active = 1 OR EXISTS(SELECT 1 FROM branch_batch_stock held WHERE held.batch_id=pb.id AND held.quantity<>0${chosen('held.branch_id')}))
      ${branchIds ? `AND (bbs.batch_id IS NOT NULL OR pb.received_branch_id IN ${BRANCH_ID_LIST_SQL})` : ''}`,
    params: branchIds ? { productId, branchIds: JSON.stringify(branchIds) } : { productId },
  }
}

// D3 (Part 422): the product detail page's report read -- per-supplier
// totals from batch attribution plus the sales breakdown (kernel). One
// round trip for the detail modal's Suppliers and Sales sections; the
// Batches section keeps using the existing /batches read and the
// movements section the /stock-ledger read.
app.get('/:id/detail-report', async (c) => {
  const user = c.get('user')
  const allowed = canReadProductDetail(user)
  if (!allowed) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const productId = Number(c.req.param('id')) || 0
  if (!productId) return c.json({ error: 'Product not found' }, 404)
  const query = c.req.query()
  const today = businessToday()
  const startDate = /^\d{4}-\d{2}-\d{2}$/.test(String(query.startDate || '')) ? String(query.startDate) : '2000-01-01'
  const endDate = /^\d{4}-\d{2}-\d{2}$/.test(String(query.endDate || '')) ? String(query.endDate) : today
  const branchIds = parseBranchIds(query.branchIds)
  if (branchIds === false) return c.json(BRANCH_IDS_REFUSAL, 400)
  const scope = productLotScope(productId, branchIds)

  const db = getDb(c.env)
  // Distinct suppliers this product was bought from, with per-supplier lot
  // and quantity totals. Same identity rule the D1b supplier report uses:
  // id-attributed and name-only lots of one supplier merge into ONE group
  // (key = supplier_id when present, else the lowercased name). Costs sum
  // only where recorded; lots_without_cost says the rest -- never a
  // fabricated zero total presented as complete. A lot whose tracked
  // receipts were all reverted (received_quantity 0, no money;
  // lib/productBatches.ts planUnreceiveBatchStock) keeps its supplier for a
  // possible un-revert but was not bought -- the same rule Contacts'
  // purchases, the stock-in invoice report and the credit reminder apply.
  const suppliers = await db.prepare(`
    SELECT
      ${SUPPLIER_KEY_SQL} AS supplier_key,
      MAX(${RESOLVED_SUPPLIER_ID_SQL}) AS supplier_id,
      COALESCE(MAX(CASE WHEN pb.supplier_id IS NOT NULL THEN pb.supplier_name END), MAX(pb.supplier_name)) AS supplier_name,
      COUNT(*) AS lot_count,
      COALESCE(SUM(bbs.qty), 0) AS current_qty,
      SUM(CASE WHEN pb.unit_cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS lots_with_cost,
      SUM(CASE WHEN pb.unit_cost_usd IS NULL THEN 1 ELSE 0 END) AS lots_without_cost,
      MIN(pb.received_at) AS first_received_at,
      MAX(pb.received_at) AS last_received_at
    FROM product_batches pb
    ${scope.lotSums}
    WHERE pb.variant_product_id = @productId
      AND ${scope.shownLots}
      AND (pb.received_quantity IS NULL OR pb.received_quantity > 0 OR COALESCE(pb.received_cost_usd, 0) > 0)
    GROUP BY supplier_key
    ORDER BY last_received_at DESC
  `).all<Record<string, unknown>>(scope.params)

  // Per-lot summary with the quantity summed over the chosen branches (or all
  // of them; the §14 ManageBatchesModal stays the per-branch
  // editor). Synthetic day-added lots are included: they carry the
  // received date history for products that predate real lots.
  // batch_total counts them all, past the LIMIT, with or without stock.
  const batches = await db.prepare(`
    SELECT pb.id, pb.lot_code, pb.batch_number, pb.received_at, pb.expiry_date,
           pb.supplier_id, pb.supplier_name, pb.unit_cost_usd,
           ${lotRemainingSql('pb', 'bbs.qty')} AS total_qty,
           COUNT(*) OVER () AS batch_total
    FROM product_batches pb
    ${scope.lotSums}
    WHERE pb.variant_product_id = @productId AND ${scope.shownLots}
    ORDER BY pb.received_at DESC, pb.id DESC
    LIMIT 100
  `).all<Record<string, unknown>>(scope.params)

  const sales = await getProductSalesBreakdown(getDb(c.env), productId, { startDate, endDate },
    { day: localDateExpr('s.created_at'), month: localMonthExpr('s.created_at') }, branchIds)

  return c.json({
    product_id: productId,
    batches: (batches || []).map(({ batch_total: _total, ...lot }) => lot),
    batch_total: Number(batches?.[0]?.batch_total) || 0,
    suppliers: suppliers || [],
    sales,
    range: { startDate, endDate },
  })
})

// Drill-downs for the product detail report's Sales and Suppliers rows (user
// ask: each summary row opens the deeper detail in place). Same read gate as
// /detail-report above: a products OR inventory grant. Both are READ-ONLY and
// product-scoped, and their filters mirror /detail-report's own aggregates so
// the drilled numbers can never disagree with the row that opened them.
// Owner, 5 Oct 2026 (evening): an Employee sees ONLY the main Products page (information and images). Everything
// below the list is a sub-page: the Stock Changes ledger, Stock-in Sessions and a product's sales / supplier / merge
// history. The products route to read them needs the products:history action (off for the Employee default, and a
// manual override can only narrow it). A role that holds Products and has switched history off is refused even with an
// Inventory view grant; Inventory view alone is the way in for a role that holds no Products section.
function canReadProductDetail(user: SessionUser): boolean {
  if (getPermissionTier(user, 'products') !== 'none' && getActionTier(user, 'products', 'history') === 'none') return false
  return getActionTier(user, 'products', 'view') !== 'none' || getActionTier(user, 'inventory', 'view') !== 'none'
}

// Individual sales of this product within ONE day or month (the period a row on
// the sales breakdown represents). Grouped one row per sale so the sum of qty
// equals the breakdown row's qty. Non-cancelled only, matching the aggregate's
// default (whereActiveSales in getProductSalesBreakdown).
app.get('/:id/sales-detail', async (c) => {
  const user = c.get('user')
  if (!canReadProductDetail(user)) return c.json({ error: 'You do not have permission to perform this action' }, 403)
  const productId = Number(c.req.param('id')) || 0
  if (!productId) return c.json({ error: 'Product not found' }, 404)
  const mode = c.req.query('mode') === 'month' ? 'month' : 'day'
  const period = String(c.req.query('period') || '').trim()
  const periodOk = mode === 'month' ? /^\d{4}-\d{2}$/.test(period) : /^\d{4}-\d{2}-\d{2}$/.test(period)
  if (!periodOk) return c.json({ error: 'A valid period is required' }, 400)
  // Local (UTC+7) period, matching getProductSalesBreakdown's local buckets so
  // the drill-down's @period key (a breakdown row's local day/month) resolves to
  // the same rows -- a UTC period here would mismatch on the local-day edges.
  const periodExpr = mode === 'month' ? localMonthExpr('s.created_at') : localDateExpr('s.created_at')
  const branchIds = parseBranchIds(c.req.query('branchIds'))
  if (branchIds === false) return c.json(BRANCH_IDS_REFUSAL, 400)
  // The breakdown's own ledger, one group per sale, so the drilled rows add up to the row that opened them.
  const ledger = await productLedgerGroups(getDb(c.env), productId, [`${periodExpr} = @period`], { period }, 's.id', branchIds)
  const money = new Map(ledger.map((row) => [Number(row.grp), row]))
  const heads = money.size ? await getDb(c.env).prepare(`
    SELECT id, receipt_number, created_at, customer_name FROM sales
    WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(@ids))
    ORDER BY created_at DESC, id DESC LIMIT 200
  `).all<Record<string, unknown>>({ ids: JSON.stringify([...money.keys()]) }) : []
  const rows = (heads || []).map((head) => {
    const row = money.get(Number(head.id))
    return { ...head, qty: Number(row?.qty_sold) || 0, revenue_usd: Math.round((Number(row?.revenue_usd) || 0) * 10_000) / 10_000 }
  })
  return c.json({ period, mode, sales: rows })
})

// The batches/lots ONE supplier delivered for this product. supplierKey is the
// same resolved key (SUPPLIER_KEY_SQL) the /detail-report supplier rows are
// grouped by -- a name-only lot resolves to its matching supplier's id -- so this
// returns exactly that group's lots, including the name-only lots that D4 folded
// into an id-attributed supplier row.
app.get('/:id/supplier-purchases', async (c) => {
  const user = c.get('user')
  if (!canReadProductDetail(user)) return c.json({ error: 'You do not have permission to perform this action' }, 403)
  if (!canViewSupplier(user)) return c.json(SUPPLIER_VIEW_REFUSAL, 403)
  const productId = Number(c.req.param('id')) || 0
  if (!productId) return c.json({ error: 'Product not found' }, 404)
  const supplierKey = String(c.req.query('supplierKey') || '').trim()
  if (!supplierKey) return c.json({ error: 'A supplier is required' }, 400)
  const branchIds = parseBranchIds(c.req.query('branchIds'))
  if (branchIds === false) return c.json(BRANCH_IDS_REFUSAL, 400)
  const scope = productLotScope(productId, branchIds)
  const rows = await getDb(c.env).prepare(`
    SELECT pb.id, pb.lot_code, pb.batch_number, pb.received_at, pb.expiry_date,
           pb.unit_cost_usd, pb.supplier_name,
           ${lotRemainingSql('pb', 'bbs.qty')} AS total_qty
    FROM product_batches pb
    ${scope.lotSums}
    WHERE pb.variant_product_id = @productId
      AND ${scope.shownLots}
      AND ${SUPPLIER_KEY_SQL} = @supplierKey
    ORDER BY pb.received_at DESC, pb.id DESC
    LIMIT 100
  `).all<Record<string, unknown>>({ ...scope.params, supplierKey })
  return c.json({ supplierKey, purchases: rows || [] })
})

// D5 (Part 578, item 3): attribute a supplier to this product's UNATTRIBUTED
// lots after the fact. Supplier attribution lives on the lot (0062); a lot whose
// name never matched a suppliers row at receive time keeps supplier_id NULL and
// "stays linkable later" -- this is that later linking. A lot that counts for
// a supplier is never touched; when batchIds is given, all of those lots are
// written or none. The write, its Undo (supplier.backfill applier) and the audit
// row are one batch: writeSupplierOnDates in lib/productSupplierGate.ts, shared
// with POST /suppliers/attribute-lots. Gated by the products EDIT action (attributing a lot's
// supplier is a product edit), full tier -- the same tier the applier demands -- and by products:supplier.
app.post('/:id/suppliers/backfill', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'edit') !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  // Attributing lots to a supplier is a supplier change: the same switch as PUT /:id (owner, 19 Oct 2026).
  if (!canViewSupplier(user)) return c.json(SUPPLIER_VIEW_REFUSAL, 403)
  if (getActionTier(user, 'products', 'supplier') === 'none') return c.json(PRODUCT_SUPPLIER_REFUSAL, 403)
  const productId = Number(c.req.param('id')) || 0
  if (!productId) return c.json({ error: 'Product not found' }, 404)
  const body = await c.req.json().catch(() => ({})) as { supplierId?: unknown; batchIds?: unknown }
  const supplierId = Number(body.supplierId) || 0
  if (supplierId <= 0) return c.json({ error: 'A supplier is required' }, 400)
  const db = getDb(c.env)
  const supplier = await db.prepare('SELECT id, name FROM suppliers WHERE id = ?').get<{ id: number; name: string }>([supplierId])
  if (!supplier) return c.json({ error: 'Supplier not found' }, 404)

  // The ticked dates: all of them are written or none. An explicitly empty list means "nothing selected".
  // Without a list (a page opened before the last update) every date in use without a supplier is meant.
  const rawIds = Array.isArray(body.batchIds) ? body.batchIds : null
  const wantIds = rawIds == null ? null : [...new Set(rawIds.map(Number))]
  if (wantIds?.some((id) => !Number.isSafeInteger(id) || id <= 0)) return c.json({ error: 'Choose the received dates again.' }, 400)
  if (wantIds != null && wantIds.length === 0) {
    return c.json({ success: true, updated: 0, actionHistoryId: null })
  }
  const targets = await db.prepare(
    `SELECT b.id, b.variant_product_id, b.supplier_id, b.supplier_name, b.is_active, ${COUNTS_FOR_NO_OTHER_SQL} AS free FROM product_batches b
     WHERE b.variant_product_id = @productId AND ${wantIds ? 'b.id IN (SELECT value FROM json_each(@ids))' : 'b.is_active = 1 AND b.supplier_id IS NULL'}`,
  ).all<SupplierDate & { is_active: number; free: number }>({ productId, supplierId, ...(wantIds ? { ids: JSON.stringify(wantIds) } : {}) })
  if (wantIds && (targets.length !== wantIds.length || targets.some((t) => Number(t.is_active) !== 1))) {
    const [refusal, status] = SUPPLIER_DATES_REFUSALS.date_gone
    return c.json(refusal, status)
  }
  if (!targets.length) {
    return c.json({ success: true, updated: 0, actionHistoryId: null })
  }
  // The same save again after a lost answer.
  if (targets.every((t) => Number(t.supplier_id) === supplierId)) return c.json({ success: true, updated: 0, already: true, actionHistoryId: null })
  const taken = targets.filter((t) => !t.free)
  if (taken.length) {
    const others = [...new Set(taken.map((t) => String(t.supplier_name ?? '').trim()).filter(Boolean))].slice(0, 3).join(', ')
    return c.json({ error: `Some of these received dates already count for ${others || 'another supplier'}. Untick them, or choose that supplier.`, code: 'supplier_already_set' }, 409)
  }
  const written = await writeSupplierOnDates(db, {
    supplier, dates: targets, scope: 'products', by: { id: user?.id ?? null, name: actorSnapshot(user) },
    audit: buildAuditStatement(user?.id ?? null, actorSnapshot(user), 'supplier_backfill', 'product', productId, { supplierId, lots: targets.length }),
  })
  if (!written.saved) {
    const [refusal, status] = SUPPLIER_DATES_REFUSALS[written.reason]
    return c.json(refusal, status)
  }

  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update' }))
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'update' }))
  return c.json({ success: true, updated: targets.length, actionHistoryId: written.historyId })
})

// D1 (Part 415): the Products page's Stock Change ledger -- one row per
// recorded action with a derived running balance. READ-ONLY over the
// EXISTING inventory_movements history; no new write path. Lives under
// /products (the page that hosts the section) but admits an inventory
// grant too, mirroring canAccessPage's door for the same reason:
// movement data is inventory-domain, the surface is the Products page.
// Query/classification semantics live in lib/stockLedgerQuery.ts (the
// kernel the pure test drives directly).
// Stock-in Sessions is the editable view of purchasing/receiving history.
// Grouping happens in D1, not by downloading an arbitrary first 1,000 rows:
// the 21k legacy receipts remain reachable and a multi-line session can never
// be split at a movement-page boundary. Lines load only when a group opens.
app.get('/stock-in-sessions', async (c) => {
  const user = c.get('user')
  const allowed = canReadProductDetail(user)
  if (!allowed) return c.json({ error: 'You do not have permission to perform this action' }, 403)
  const page = clampInt(c.req.query('page'), 1, 1, 100000)
  const pageSize = clampInt(c.req.query('pageSize'), 30, 1, 100)
  const [{ phoneSearchAccessOf }, { searchableColumnSql }] = await Promise.all([import('../lib/phoneAccess'), import('../lib/phoneSearchGuard')])
  const seesSupplier = canViewSupplier(user)
  const { groupedSql, params } = buildStockInSessionListQuery(c.req.query('search'), (sql, key) => !seesSupplier && key === 'supplier_name' ? "''" : searchableColumnSql({ sql, key }, phoneSearchAccessOf(user)))
  const db = getDb(c.env)
  // The old page did the full legacy grouping twice at the same time: once
  // for COUNT(*) and once for the visible rows. That doubles the D1 work for
  // every normal visit and lets two expensive scans contend with unrelated
  // reads. A window count keeps the page and its total in one bounded query.
  // The rare stale/out-of-range page is the only case that needs a fallback
  // count because OFFSET can legitimately return no row from which to read it.
  const paging = { limit: pageSize, offset: (page - 1) * pageSize }
  const searching = Boolean(String(c.req.query('search') || '').trim())
  let sessions: Record<string, unknown>[] | null = null
  // No search: the page's keys and the total come from a narrow read, and only those sessions are grouped with their full lines.
  if (!searching) sessions = await readStockInSessionsPage(db, paging)
  if (!sessions) {
    sessions = await db.prepare(`
      SELECT grouped.*, COUNT(*) OVER () AS total
      FROM (${groupedSql}) grouped
      ORDER BY created_at DESC, session_key DESC
      LIMIT @limit OFFSET @offset
    `).all<Record<string, unknown>>({ ...params, ...paging })
  }
  const countRow = sessions.length || page <= 1
    ? null
    : await db.prepare(searching ? `SELECT COUNT(*) AS total FROM (${groupedSql}) grouped` : stockInSessionKeyCountSql()).get<{ total: number }>(searching ? params : {})
  const total = sessions.length ? Number(sessions[0]?.total) || 0 : Number(countRow?.total) || 0
  return c.json({ sessions, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) })
})

app.get('/stock-in-session-lines', async (c) => {
  const user = c.get('user')
  const allowed = canReadProductDetail(user)
  if (!allowed) return c.json({ error: 'You do not have permission to perform this action' }, 403)
  const sessionKey = String(c.req.query('key') || '').trim()
  if (!sessionKey || sessionKey.length > 300) return c.json({ error: 'A valid stock-in session key is required' }, 400)
  const locator = parseStockInSessionKey(sessionKey)
  if (!locator) return c.json({ error: 'This stock-in session key is not supported. Refresh the sessions list and try again.' }, 400)
  const db = getDb(c.env)
  // This deliberately does not query on STOCK_IN_SESSION_KEY_SQL. The old
  // computed predicate scanned the entire ledger and then executed a
  // correlated receipt-count query for every candidate row, which is why one
  // legacy receipt click could exceed D1's CPU limit. The parsed key maps to
  // the indexes introduced in 0104 instead.
  // A reverted receipt line stays, marked `reverted` by the query itself
  // (owner, 30 Sep 2026: the purchase stays as recorded).
  let rows = await db.prepare(stockInSessionLinesSql(locator)).all<Record<string, unknown>>(stockInSessionLineParams(locator))
  const exceededLineLimit = rows.length > 2000

  // A shared lot makes a header edit unsafe: it could rewrite another receipt.
  // Count sessions by indexed batch ids in bounded chunks, separately from the
  // line lookup so it cannot turn the normal detail read into an N+1 scan.
  const batchIds = [...new Set(rows.map((row) => Number(row.batch_id)).filter((id) => Number.isSafeInteger(id) && id > 0))]
  const receiptCounts = new Map<number, number>()
  try {
    // Independent per-chunk COUNT queries, run in parallel with Promise.all
    // instead of a sequential for-await loop. A Revert that puts stock back
    // on a lot is not a receipt, so it never makes a lot look shared.
    const chunkResults = await Promise.all(chunkForBinding(batchIds).map((chunk) => {
      const clause = buildInClause('batch', chunk)
      return db.prepare(`
        SELECT m.batch_id,
               COUNT(DISTINCT CASE
                 WHEN m.reference_id IS NOT NULL AND CAST(m.reference_id AS TEXT) NOT LIKE 'revert:%'
                   THEN 'session:' || CAST(m.reference_id AS TEXT)
                 ELSE 'legacy:' || COALESCE(m.created_at, '') || ':' || COALESCE(CAST(m.user_id AS TEXT), '') || ':' ||
                      COALESCE(CAST(m.branch_id AS TEXT), '') || ':' ||
                      COALESCE(CAST(b.supplier_id AS TEXT), lower(trim(COALESCE(b.supplier_name, ''))))
               END) AS receipt_session_count
        FROM inventory_movements m
        JOIN product_batches b ON b.id = m.batch_id
        WHERE ${STOCK_RECEIPT_TYPE_SQL} AND m.batch_id IN (${clause.sql})
          AND (m.reference_id IS NULL OR CAST(m.reference_id AS TEXT) NOT LIKE 'revert:%')
        GROUP BY m.batch_id
      `).all<{ batch_id: number; receipt_session_count: number }>({ ...clause.params })
    }))
    for (const counts of chunkResults) {
      for (const row of counts) receiptCounts.set(Number(row.batch_id), Number(row.receipt_session_count) || 0)
    }
  } catch {
    // Keep the receipt readable if a historical lot is pathological. A value
    // greater than one is intentionally conservative: it disables the header
    // edit rather than risking an edit that spills into another receipt.
    for (const batchId of batchIds) receiptCounts.set(batchId, 2)
  }
  // U-records: each received line's stock before -> after, the same balance
  // the Stock Changes ledger shows for that movement (parity pinned in
  // scripts/test-stock-in-line-balance-pure.cjs). ONE set-based statement for
  // every line still on screen -- never a query per line. A zero-quantity
  // create has no movement and gets null; so does every line if the lookup
  // fails -- the receipt stays readable and shows "—", not a guessed balance.
  // Owner, 26 Sep: both pairs -- the line's branch, then the total across
  // branches (before_qty/after_qty stay the total, for compatibility) -- and
  // the active-branch count, so the float collapses to one line once the
  // business runs a single branch.
  let balances = new Map<number, MovementStockBalance>()
  let activeBranchCount: number | null = null
  try {
    ({ balances, activeBranchCount } = await loadMovementStockBalances(db, rows.slice(0, 2000).map((row) => Number(row.id))))
  } catch {
    balances = new Map()
    activeBranchCount = null
  }
  // REVERT-SET: the Sets still applied after each line on its product and
  // branch, which that line's Revert leaves in place -- ONE statement for every
  // line. null when the lookup fails (not checked), never a guessed [].
  let laterSets: Map<number, LaterOpenSet[]> | null = null
  try {
    laterSets = await laterOpenSets(db, rows.slice(0, 2000).map((row) => Number(row.id)))
  } catch {
    laterSets = null
  }
  rows = rows.map((row) => {
    const balance = balances.get(Number(row.id))
    return {
      ...row,
      batch_receipt_session_count: receiptCounts.get(Number(row.batch_id)) ?? 0,
      ...movementBalanceFields(balance),
      later_open_sets: laterSets ? laterSets.get(Number(row.id)) ?? [] : null,
    }
  })
  const truncated = exceededLineLimit || rows.length > 2000
  return c.json({ rows: truncated ? rows.slice(0, 2000) : rows, truncated, active_branch_count: activeBranchCount })
})

app.get('/stock-ledger', async (c) => {
  const user = c.get('user')
  // Effective Products or Inventory view is required. The image-only
  // catalog grant never authorizes movement/cost history, including when
  // a user's coarse Products tier exists but its view action is revoked.
  const allowed = canReadProductDetail(user)
  if (!allowed) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const query = c.req.query()
  const clockError = localRangeClockError(query.startTime, query.endTime)
  if (clockError) return c.json({ code: 'invalid_time_range', error: clockError }, 400)
  const branchIds = parseBranchIds(query.branchIds)
  if (branchIds === false) return c.json(BRANCH_IDS_REFUSAL, 400)
  const page = Math.max(1, Number(query.page) || 1)
  // Read switch ledger_keyset: the list pages by cursor (lib/stockLedgerKeyset.ts) and its page cap is the plan's stockLedgerExportPageRows.
  const keyset = await readSwitch(c.env, 'ledger_keyset')
  // 1000-cap (was 100): the Stock Changes CSV export walks pages of this
  // endpoint for a chosen date range -- 10x fewer round trips per export,
  // still bounded. Interactive views keep asking for 25-100.
  const pageSize = Math.min(keyset ? getPlanLimits(c.env).stockLedgerExportPageRows : 1000, Math.max(1, Number(query.pageSize) || 50))
  const filterSets = await readSwitch(c.env, 'ledger_filter_sets')
  const ledger = buildStockLedgerQuery({
    view: String(query.view || 'all') as StockLedgerView,
    productId: Number(query.productId) || 0,
    branchId: Number(query.branchId) || 0,
    branchIds,
    startDate: String(query.startDate || ''),
    endDate: String(query.endDate || ''),
    startTime: String(query.startTime || ''),
    endTime: String(query.endTime || ''),
    search: String(query.search || ''),
    supplierId: Number(query.supplierId) || 0,
    movementId: Number(query.movementId) || 0,
  }, { filterSets })

  const db = getDb(c.env)
  // before_qty -> after_qty is the product's total across every branch, whatever the branch choice. For one product under
  // branchIds each row also says what happened at its OWN branch (null when that cannot be walked back).
  const withOwnBranch = async (items: Array<Record<string, unknown>>) => {
    if (!branchIds || !(Number(query.productId) > 0)) return items
    const { balances } = await loadMovementStockBalances(db, items.map((item) => Number(item.id)))
    return items.map((item) => {
      const own = balances.get(Number(item.id))
      return { ...item, branch_before_qty: own?.branch_before_qty ?? null, branch_after_qty: own?.branch_after_qty ?? null }
    })
  }
  if (keyset) {
    const cursor = query.cursor ? decodeStockLedgerCursor(query.cursor) : null
    if (query.cursor && !cursor) return c.json({ code: 'invalid_cursor', error: 'The cursor is not valid. Start again from the first page.' }, 400)
    const body = await readStockLedgerKeyset(db, ledger, { page, pageSize, cursor, totals: query.totals === '1', view:['all', 'in', 'out'].includes(String(query.view || '')) ? String(query.view) : 'all' })
    return c.json({ ...body, items: await withOwnBranch(body.items as Array<Record<string, unknown>>) })
  }
  const viewName = ['all', 'in', 'out'].includes(String(query.view || '')) ? String(query.view) : 'all'
  // Part 553: the In vs Out counts and totals come over the base filters (the view chip ignored); one scan of the movements alone answers them and the view's count.
  const readTotals = async () => ledgerLeanTotals(await db.prepare(ledger.leanSummarySql).get<Record<string, number>>(ledger.params), viewName)
  const offset = (page - 1) * pageSize
  // An In / Out page nearer the oldest end is counted from there (2 reads per entry passed), which needs the view's count first: same rows, same order.
  const early = ledger.rowsSqlFromEnd === null ? null : await readTotals()
  const fromEnd = early !== null && ledgerPageFromEnd(early.total, offset, pageSize)
  const rows = await db.prepare(fromEnd ? ledger.rowsSqlFromEnd! : ledger.rowsSql).all<Record<string, unknown>>({ ...ledger.params, limit: pageSize, offset, ...(fromEnd ? { total: early!.total } : {}) })
  const totals = early ?? await readTotals()
  return c.json({ items: await withOwnBranch(attachBeforeQty(rows || [])), total: totals.total, page, pageSize, totalPages: Math.max(1, Math.ceil(totals.total / pageSize)), view: viewName, summary: totals.summary })
})

// U-records: ONE Stock Changes row's before -> after, branch pair and total
// pair, for the row's record float. Same helper and wire shape as the
// Movements tab's GET /api/inventory/movements/:id/balance, but behind THIS
// tab's gate (products OR inventory view, canReadProductDetail -- the same
// grant /stock-ledger itself needs). The inventory route requires Inventory
// view, so a Products-only user who can read the ledger row would otherwise
// be refused its balance.
app.get('/stock-ledger/:id/balance', async (c) => {
  if (!canReadProductDetail(c.get('user'))) return c.json({ error: 'You do not have permission to perform this action' }, 403)
  const id = Number.parseInt(String(c.req.param('id') || ''), 10)
  if (!Number.isSafeInteger(id) || id <= 0) return c.json({ error: 'Invalid movement id' }, 400)
  const { balances, activeBranchCount } = await loadMovementStockBalances(getDb(c.env), [id])
  return c.json({ id, ...movementBalanceFields(balances.get(id)), active_branch_count: activeBranchCount })
})

// P3 (Part 387): whole-catalog price adjustment, run server-side as
// set-based UPDATEs -- the explicit "ALL products in the system" scope the
// bulk price modal offers next to its selection scope. Never materializes
// ids in the client; preview=true answers "how many rows would actually
// change" so the confirm can tell the truth. Full products access only
// (bulk edits are not a review-tier action), and there is deliberately NO
// undo at this scope -- the audit entry records the parameters and count,
// and the confirm says so before anything runs.
// Note the tier pair here is wholesale_*, not the old special_* (VIP): after
// the 2026-09-04 ruling and migration 0111, special_price_* is a zeroed dead
// column, so leaving it in this allow-list would have let a bulk price
// adjustment write real money into a column nothing reads -- silently doing
// nothing while reporting "changed N products".
const PRODUCT_DEFAULT_PRICE_FIELDS = ['selling_price_usd', 'selling_price_khr', 'wholesale_price_usd', 'wholesale_price_khr'] as const
function productPriceChanged(plan: { before?: Record<string, unknown> | null; after?: Record<string, unknown> } | null | undefined): boolean {
  if (!plan?.after) return false
  return PRODUCT_DEFAULT_PRICE_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(plan.after!, field)
    && roundMoney4(Number(plan.after![field]) || 0) !== roundMoney4(Number(plan.before?.[field]) || 0))
}
// PUT identity fold: the edit's remaining fields are written onto the SURVIVOR (rest -> updateRow(survivor)), but
// the PUT price gates compared them with the row being edited. True when that write would change the survivor's
// price or discount and the editor may not: a Full-tier editor without Full price. A Review-tier editor is never
// refused here -- queue-first (owner 13 Oct), the edit is held for approval and the reviewer's price grant is
// checked then (lib/reviewApprovalPermission.ts).
// REQUIRED ORDER in the fold branch: after identityFoldRefusal (finding I's refusals and review-queue decision, and the
// products:merge_duplicates refusal) and before the identity write. Read only.
async function foldSurvivorPriceChangeDenied(env: Env, user: SessionUser, survivorId: number, body: Record<string, unknown>): Promise<boolean> {
  if (getPermissionTier(user, 'products') === 'review' || getActionTier(user, 'products', 'price') === 'full') return false
  const owns = (field: string) => Object.prototype.hasOwnProperty.call(body, field)
  if (![...PRODUCT_DEFAULT_PRICE_FIELDS, ...PRODUCT_DISCOUNT_PRICE_FIELDS].some(owns)) return false
  const survivor = await getDb(env).prepare(`SELECT ${PRODUCT_DEFAULT_PRICE_FIELDS.join(', ')}, ${PRODUCT_DISCOUNT_SELECT} FROM products WHERE id = @id`)
    .get<Record<string, unknown>>({ id: survivorId })
  const after = Object.fromEntries(PRODUCT_DEFAULT_PRICE_FIELDS.filter(owns).map((field) => [field, body[field]]))
  return !survivor || productPriceChanged({ before: survivor, after }) || productDiscountChanged(survivor, body)
}
// A cost read from a row, kept as it is: unknown (NULL) is null, never the 0 a `Number(x) || 0` would print.
const costOrNull = (value: unknown): number | null => (value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value))

const BULK_PRICE_FIELDS = new Set(['selling_price_usd', 'selling_price_khr', 'wholesale_price_usd', 'wholesale_price_khr', 'cost_price_usd', 'cost_price_khr'])
const BULK_PRICE_REQUEST_ID = /^[A-Za-z0-9_-]{8,120}$/
async function findBulkPriceReceipt(db: ReturnType<typeof getDb>, actorId: number, requestId: string) {
  const row = await db.prepare(`SELECT details FROM audit_logs WHERE entity = 'product' AND entity_id = 'bulk-price-adjust' AND user_id = @actorId
    AND CASE WHEN json_valid(details) THEN json_extract(details, '$.client_request_id') END = @requestId ORDER BY id LIMIT 1`)
    .get<{ details: string | null }>({ actorId, requestId })
  if (!row) return null
  const receipt = JSON.parse(String(row.details || '{}')) as { request?: unknown; rowsTouched?: unknown; claim_nonce?: unknown; skippedNoUsd?: unknown }
  if (typeof receipt.request !== 'string' || !Number.isSafeInteger(receipt.rowsTouched) || Number(receipt.rowsTouched) < 0) {
    throw new Error('Catalog price receipt has no confirmed result')
  }
  return { request: receipt.request, changed: Number(receipt.rowsTouched), skipped: Number(receipt.skippedNoUsd) || 0, nonce: receipt.claim_nonce }
}
app.post('/bulk-price-adjust', async (c) => {
  const user = c.get('user')
  // A catalog-wide price change is a product edit (Edit product) AND a catalog-wide
  // cascade, which the sibling POST /rename-brand and /lookups/replace gate on the
  // Full manage_lookups action. Owner, 5 Oct 2026: the Employee default is product
  // information edits and images only, so it must not reach this route; before this
  // the tier alone decided it and any Full Products role could reprice everything.
  if (getPermissionTier(user, 'products') !== 'full'
    || getActionTier(user, 'products', 'edit') !== 'full'
    || getActionTier(user, 'products', 'price') === 'none'
    || getActionTier(user, 'products', 'manage_lookups') !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const body = await c.req.json<{
    direction?: string
    amount?: number
    fields?: string[]
    skip_zero?: boolean
    preview?: boolean
    client_request_id?: string
  }>().catch(() => ({} as Record<string, never>))
  const direction = body.direction === 'decrease' ? 'decrease' : 'increase'
  const amount = Number(body.amount)
  if (!Number.isFinite(amount) || amount <= 0) return c.json({ error: 'Amount must be a positive number' }, 400)
  const fields = Array.isArray(body.fields) ? [...new Set(body.fields.filter((f) => BULK_PRICE_FIELDS.has(f)))].sort() : []
  if (!canEditAcquisitionCosts(user) && fields.some(field => field.startsWith('cost_price_'))) {
    return c.json({ error: 'Changing catalog costs needs Edit product costs.', code: 'product_cost_edit_required' }, 403)
  }
  if (!fields.length) return c.json({ error: 'Pick at least one price field to adjust' }, 400)
  const skipZero = Boolean(body.skip_zero)
  const delta = direction === 'decrease' ? -amount : amount
  const db = getDb(c.env)
  const requestId = typeof body.client_request_id === 'string' ? body.client_request_id.trim() : ''
  if (!body.preview && !BULK_PRICE_REQUEST_ID.test(requestId)) {
    return c.json({ error: 'client_request_id is required to apply a catalog price adjustment.', code: 'client_request_id_required' }, 400)
  }
  const canonicalRequest = JSON.stringify({ direction, amount, fields, skip_zero: skipZero })
  const actorIdForReceipt = Number(user?.id ?? 0)
  const receiptResponse = (receipt: { request: string; changed: number; skipped: number }, replayed: boolean) => receipt.request !== canonicalRequest
    ? c.json({ error: 'client_request_id was already used with a different price adjustment.', code: 'idempotency_conflict' }, 409)
    : c.json({ success: true, replayed, changed: receipt.changed, ...(receipt.skipped ? { skipped: receipt.skipped, skipped_reason: 'no_usd_price' } : {}) })
  const outcomeUnknown = () => c.json({ error: 'The price adjustment outcome is not confirmed. Retry the original request without changing it.', code: 'bulk_price_outcome_unknown' }, 503)
  if (!body.preview) {
    try {
      const prior = await findBulkPriceReceipt(db, actorIdForReceipt, requestId)
      if (prior) {
        await bumpVersion(c.env, 'products')
        c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'bulk-price-adjust' }))
        return receiptResponse(prior, true)
      }
    } catch { return outcomeUnknown() }
  }

  // A row "changes" for a field when: decreasing -> the field is > 0 (a 0
  // price is never pushed negative, matching the selection flow's rule);
  // increasing -> always, unless skip_zero keeps 0-priced rows untouched.
  // A cost is different: an unknown (NULL) cost has nothing to adjust and stays
  // unknown, and a recorded $0 is a real cost that skip_zero (about unset
  // prices) does not hide.
  const baseCondition = (field: string) => field.startsWith('cost_price_')
    ? (direction === 'decrease' ? `${field} > 0` : `${field} IS NOT NULL`)
    : (direction === 'decrease' || skipZero) ? `COALESCE(${field}, 0) > 0` : '1=1'
  // A riel price with no dollar price would sell for $0: a riel change leaves such a product out, and says how many.
  // (An increase that gives the dollar price in the same request leaves it priced, so nothing is left out.)
  const dollarTwin = (field: string) => {
    if (field.startsWith('cost_price_') || !field.endsWith('_khr')) return ''
    const twin = field.replace('_khr', '_usd')
    return fields.includes(twin) && direction === 'increase' && !skipZero ? '' : twin
  }
  const fieldCondition = (field: string) => {
    const twin = dollarTwin(field)
    return twin ? `(${baseCondition(field)}) AND COALESCE(${twin}, 0) > 0` : baseCondition(field)
  }
  const noDollar = fields.filter((field) => dollarTwin(field)).map((field) => `((${baseCondition(field)}) AND COALESCE(${dollarTwin(field)}, 0) <= 0)`).join(' OR ')
  const skippedNoUsd = noDollar
    ? Number((await db.prepare(`SELECT COUNT(*) AS n FROM products WHERE is_active = 1 AND (${noDollar}) AND NOT (${fields.map((field) => `(${fieldCondition(field)})`).join(' OR ')})`).get<{ n: number }>())?.n || 0)
    : 0
  const skipNote = (skipped: number) => (skipped ? { skipped, skipped_reason: 'no_usd_price' } : {})

  // A cut never takes a price down to 0: the whole catalogue keeps no list of old prices and there is no Undo.
  const toZero = direction === 'decrease'
    ? fields.filter((field) => !field.startsWith('cost_price_'))
      .map((field) => `((${fieldCondition(field)}) AND COALESCE(${field}, 0) > 0 AND ROUND(${field} + @delta, ${field.endsWith('_khr') ? 0 : 2}) <= 0)`).join(' OR ')
    : ''
  if (toZero) {
    const zero = await db.prepare(`SELECT COUNT(*) AS n FROM products WHERE is_active = 1 AND (${toZero})`).get<{ n: number }>({ delta })
    if (zero?.n) return c.json({ error: `${zero.n} products would get a price of 0. Use a smaller amount. ផលិតផល ${zero.n} នឹងមានតម្លៃ 0។ សូមប្រើចំនួនតូចជាងនេះ។`, code: 'bulk_price_would_zero', count: zero.n }, 400)
  }

  if (body.preview) {
    const where = fields.map((field) => `(${fieldCondition(field)})`).join(' OR ')
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM products WHERE is_active = 1 AND (${where})`).get<{ n: number }>()
    return c.json({ count: row?.n || 0, ...skipNote(skippedNoUsd) })
  }

  // A cost is stored to 4 places, nearest, half away from zero (owner rule; the adjust cut it to 2 and a riel cost to 0): the nudge form of the
  // catalog-cost formula, because SQLite ROUND() rounds the binary double and lands about half of the decimal ties on the wrong side. A price
  // (selling, wholesale) keeps its cents / riel.
  const nextValueSql = (field: string) => field.startsWith('cost_price_')
    ? `MAX(0, ${HALF_UP_4DP(`(${field} + @delta)`)})`
    : `MAX(0, ROUND(COALESCE(${field}, 0) + @delta, ${field.endsWith('_khr') ? 0 : 2}))`
  const claimNonce = crypto.randomUUID()
  const ownClaim = `EXISTS (SELECT 1 FROM audit_logs al WHERE al.entity = 'product' AND al.entity_id = 'bulk-price-adjust'
    AND CASE WHEN json_valid(al.details) THEN json_extract(al.details, '$.claim_nonce') END = @claimNonce)`
  const costConfirmation = fields.includes('cost_price_usd') ? explicitCostReviewWritePlan({
    whereSql: `(${fieldCondition('cost_price_usd')}) AND ${ownClaim}`, nextUsdSql: nextValueSql('cost_price_usd'),
    params: { delta, claimNonce }, actor: { id: actorId(user), name: actorSnapshot(user) },
  }) : null
  // A cost field moves its purchase_price_* twin to the same figure in the same UPDATE (the new value reads the old row).
  const twinSet = (field: string) => { const twin = COST_MIRROR_COLUMNS[field as keyof typeof COST_MIRROR_COLUMNS]; return twin ? `${twin} = ${nextValueSql(field)}, ` : '' }
  const statements: Array<{ sql: string; params: Record<string, unknown> }> = fields.map((field) => ({
    sql: `UPDATE products SET ${field} = ${nextValueSql(field)}, ${twinSet(field)}updated_at = CURRENT_TIMESTAMP
          WHERE is_active = 1 AND (${fieldCondition(field)}) AND ${ownClaim}`,
    params: { delta, claimNonce },
  }))
  // U-cost: the 0195 triggers re-derive cost_price_usd at every stock
  // movement and honour only a cost with a product_cost_entries row, so a
  // bare adjust held until the next sale. Record the entry the product form
  // records, for every row whose cost moves, in the same atomic batch and
  // BEFORE the UPDATEs (it reads the preimage).
  const costNext = (field: 'cost_price_usd' | 'cost_price_khr') => fields.includes(field)
    ? `CASE WHEN ${fieldCondition(field)} THEN ${nextValueSql(field)} ELSE ${field} END` : null
  if (fields.includes('cost_price_usd') || fields.includes('cost_price_khr')) {
    statements.unshift({
      sql: typedCostEntriesBeforeWriteSql({ nextUsdSql: costNext('cost_price_usd'), nextKhrSql: costNext('cost_price_khr'), whereSql: `is_active = 1 AND ${ownClaim}` }),
      params: { delta, claimNonce, ...costEntryActorParams({ id: actorId(user), name: actorSnapshot(user) }) },
    })
  }
  // This scope deliberately never materializes ids, so there is no per-row
  // before/after to record and no undo. The honest before/after at this scope
  // is the catalog total per adjusted field: one aggregate read on each side
  // (an indexed-free scan of a single column, run once for a rare, explicitly
  // confirmed admin action) turns "changed 4,120 products" into a figure an
  // operator can actually check. rows_touched rides along as a field so it
  // renders in the same table.
  const counts = fields.map(field => `(SELECT COUNT(*) FROM products WHERE is_active = 1 AND (${fieldCondition(field)}))`)
  const touchedSql = counts.length === 1 ? counts[0] : `MAX(${counts.join(', ')})`
  const totalsSql = `(SELECT json_object(${fields.map(field => `'${field}', ROUND(COALESCE(SUM(COALESCE(${field}, 0)), 0), 2)`).join(', ')}) FROM products WHERE is_active = 1)`
  // Capture the original result and audit preimage inside the same transaction as the claim and every price/cost write.
  const claim = buildAuditStatement(user?.id ?? null, actorSnapshot(user), 'update', 'product', 'bulk-price-adjust', {
    scope: 'all', direction, amount, fields, skipZero, kind: 'product.bulk-price-adjust', version: 1,
    client_request_id: requestId, request: canonicalRequest, claim_nonce: claimNonce, skippedNoUsd,
  })
  claim.sql = claim.sql.replace('@details, @table_name', `json_set(@details, '$.rowsTouched', ${touchedSql}), @table_name`)
    .replace('@old_value, @new_value', `json_set(${totalsSql}, '$.rows_touched', 0), NULL`)
  claim.sql += ` WHERE NOT EXISTS (SELECT 1 FROM audit_logs prior WHERE prior.entity = 'product' AND prior.entity_id = 'bulk-price-adjust'
    AND prior.user_id = @user_id AND CASE WHEN json_valid(prior.details) THEN json_extract(prior.details, '$.client_request_id') END = @priorRequestId)`
  claim.params.priorRequestId = requestId
  // A price lowered between the question above and this batch would still reach 0: then nothing is claimed or written.
  if (toZero) { claim.sql += ` AND NOT EXISTS (SELECT 1 FROM products WHERE is_active = 1 AND (${toZero}))`; claim.params.delta = delta }
  statements.unshift(claim, ...(costConfirmation?.before ?? []))
  statements.push(...(costConfirmation?.after ?? []))
  statements.push({
    sql: `UPDATE audit_logs SET new_value = json_set(${totalsSql}, '$.rows_touched', json_extract(details, '$.rowsTouched'))
      WHERE entity = 'product' AND entity_id = 'bulk-price-adjust' AND CASE WHEN json_valid(details) THEN json_extract(details, '$.claim_nonce') END = @claimNonce`,
    params: { claimNonce },
  })
  let uncertain = false
  try { await executeStockTransaction(db, statements, 'once') } catch { uncertain = true }
  let receipt
  try { receipt = await findBulkPriceReceipt(db, actorIdForReceipt, requestId) } catch { return outcomeUnknown() }
  if (!receipt) return outcomeUnknown()
  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'bulk-price-adjust' }))
  return receiptResponse(receipt, uncertain || receipt.nonce !== claimNonce)
})

// The ONE product identity rule's manual-path check: an ACTIVE product with
// the same normalized name, barcode AND cost is the SAME
// product (the import merges such rows — resolveMergedPricing and friends),
// so manual create/edit must refuse to mint a twin of it. A same-name row
// with a DIFFERENT or empty barcode is a legitimate child row and is never
// returned here.
// P7-b: a barcode that reads as scientific notation ("8.85107E+12") is an
// Excel General-format export artifact, never a real code -- the import
// planner already refuses these (barcode_scientific_notation), so the
// manual create/update doors refuse them too, with the same rule.
const SCIENTIFIC_NOTATION_BARCODE = /^[+-]?\d+(?:\.\d+)?e[+-]?\d+$/i
const scientificBarcodeError = (barcode: string) => ({
  error: `Barcode "${barcode}" looks like scientific notation (an Excel export artifact). Edit it or clear it -- it cannot be saved as-is.`,
  code: 'barcode_scientific_notation',
})

async function findSameProductIdentityProduct(
  env: Env,
  name: string,
  barcode: unknown,
  excludeId: number | null,
  self: { name: string | null; barcode: string | null } | null,
): Promise<{ id: number; name: string; barcode: string; cost_price_usd: number | null; cost_price_khr: number | null } | null> {
  // The lookup itself (the name-group SQL narrow + pickSameIdentityRow) lives
  // in lib/productIdentity.ts so the review applier judges a queued create or
  // edit at approval by this very rule.
  return findSameIdentityProduct(getDb(env), name, barcode, excludeId, self)
}

// The Sep 16 2026 create-fold (a create that identifies as the SAME product as an existing active row folds into
// it) lives in lib/createFold.ts so the review applier folds a queued create the same way. Owner ruling 16 (13 Oct
// 2026): a starting quantity typed on a fold is recorded as a normal stock-in, never dropped.
import { foldCreateIntoExisting, foldCreateWithStockInResponse, foldStockInPermissionRefusal, startingStockFingerprint } from '../lib/createFold'
import { normalizeStockMutationRequestId, STOCK_MUTATION_INVALID_ID, STOCK_MUTATION_REQUEST_ID_REQUIRED } from '../lib/stockMutationReceipt'

// Opening stock on a new product is a stock-in, so it takes the inventory:adjust grant a fold's starting quantity takes.
const openingStockRefusal = (user: SessionUser, body: Record<string, unknown>) =>
  Number(body.stock_quantity) > 0 ? foldStockInPermissionRefusal(user) : null

function productStatusInputRefusal(c: any, body: Record<string, unknown>) {
  try { assertProductStatusInput(body) } catch (error) {
    const refusal = productStockGuardError(error)
    if (refusal) return c.json({ success: false, code: refusal.code, error: refusal.message }, 409)
    throw error
  }
  delete body.is_active
  return null
}

app.post('/', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'add') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const statusRefusal = productStatusInputRefusal(c, body)
  if (statusRefusal) return statusRefusal
  if (hasCatalogCostWrite(body, user)) {
    return c.json({ error: 'Setting catalog costs needs Edit product costs.', code: 'product_cost_edit_required' }, 403)
  }
  // OPUS-H-1: the discount block is stored exactly as the price gate below compares it (lib/productDiscountGate.ts).
  const invalidDiscount = normalizeProductDiscountBody(body) || productDiscountWindowRefusal(null, body)
  if (invalidDiscount) return c.json(invalidDiscount, 400)
  try { await prepareProductMoneyWrite(c.env, body, null) } catch (error) {
    if (error instanceof ProductMoneyWriteError) return c.json({ error: error.message, code: error.code }, error.status as 400 | 409)
    throw error
  }
  // Owner, 6 Oct 2026: a discount on a NEW product is a price too; a role without the price action creates it with none.
  if (getActionTier(user, 'products', 'price') === 'none' && productDiscountChanged(null, body)) return c.json(PRODUCT_DISCOUNT_PRICE_REFUSAL, 403)
  const name = String(body.name || '').trim()
  if (!name) return c.json({ error: 'Product name is required' }, 400)
  // Khmer-layout scanner digits become ASCII before the scientific-notation check, the identity lookup, the fold, the
  // review queue's payload and the insert all read the barcode.
  foldBarcodeInput(body)
  const createBarcode = String(body.barcode ?? '').trim()
  if (SCIENTIFIC_NOTATION_BARCODE.test(createBarcode)) {
    return c.json(scientificBarcodeError(createBarcode), 400)
  }

  // The ONE product identity rule, enforced on the MANUAL path too (Aug 28:
  // "identity rules applied fully across all codepaths"; Sep 16 2026 owner
  // ruling: leading-zero/broken-barcode twins FOLD, never a prompt/409):
  // same name + same identity barcode IS the same product — the import
  // merges such rows, so manual create must not mint a silent twin the
  // import path would never allow. Same name with a DIFFERENT REAL barcode
  // stays a legitimate child row and passes through untouched.
  let destination: Awaited<ReturnType<typeof productCreateDestination>>
  try { destination = await productCreateDestination(c.env, body, () => branchRedirectTarget(c)) } catch (error) {
    const response = productCreateErrorResponse(error)
    if (response) return c.json(response.body, response.status)
    throw error
  }
  // Starting stock needs the caller's request id, so that a repeat of this request cannot add it twice.
  if (destination.quantity > 0 && !normalizeStockMutationRequestId(body.client_request_id)) {
    return c.json(String(body.client_request_id ?? '').trim() ? STOCK_MUTATION_INVALID_ID : STOCK_MUTATION_REQUEST_ID_REQUIRED, 400)
  }
  // Owner, 13 Oct 2026: review is queue-first. The fold is a DIRECT write, so
  // a Review Required create that matches an existing product is queued like
  // any other create below, and the existing product is not changed until a
  // reviewer approves. The tier test is maybeQueueForReview's own.
  const duplicate = getPermissionTier(user, 'products') === 'review'
    ? null
    : await findSameProductIdentityProduct(c.env, name, body.barcode, null, null)
  if (duplicate) {
    // Owner ruling 16 (13 Oct 2026): a starting quantity typed on a fold is recorded as a normal stock-in in the
    // same D1 batch as the fold; refused, never silently dropped (lib/createFold.ts).
    if (destination.quantity > 0 && destination.branchId != null) {
      const metrics = (c as unknown as { get(key: string): unknown }).get('requestMetrics') as import('../lib/requestMetrics').RequestMetrics | undefined
      const callCounting = (await metrics?.callCounting?.()) === true
      const folded = await foldCreateWithStockInResponse(c.env, user, duplicate, name, body, { ...destination, branchId: destination.branchId }, {
        waitUntil: (promise) => c.executionCtx.waitUntil(promise),
        invocation: metrics?.invocation ? { used: () => callCounting ? metrics.invocation.attemptedCalls : metrics.invocation.attemptedStatements, limit: getPlanLimits(c.env).d1QueriesPerInvocation, callCounting } : undefined,
      })
      return c.json(normalProductWriteResponse(folded.body), folded.status as 200 | 400 | 403 | 409 | 503)
    }
    const requestId = normalizeStockMutationRequestId(body.client_request_id)
    try {
      return c.json(normalProductWriteResponse(await foldCreateIntoExisting(c.env, user, duplicate, name, body, user,
        requestId ? { actorId: user.id, requestId, fingerprint: startingStockFingerprint(body, destination) } : undefined)))
    } catch (error) {
      const response = productCreateErrorResponse(error)
      if (response) return c.json(response.body, response.status)
      throw error
    }
  }

  const imageLimitError = await validateImageGalleryPayload(c.env, user, body)
  if (imageLimitError) {
    return c.json({
      error: imageLimitError.message,
      code: imageLimitError.code,
      limit: imageLimitError.limit,
      supplied: imageLimitError.supplied,
    }, 409)
  }
  try {
    await resolveProductImageFields(getDb(c.env), body)
  } catch (error) {
    if (error instanceof ProductImageAssetError) return c.json({ error: error.message, code: error.code }, 409)
    throw error
  }

  const changesImages = productImageFieldsChanged(body)
  if (imagePermissionDenied(user, changesImages)) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  if (!changesImages) omitUnchangedProductImageFields(body)

  // Review Required tier (progress.md's "Permissions UI redesign" item):
  // unlike Fees (which only queues delete), Products queues every write --
  // add/edit/delete all go to review, nothing applies directly under this
  // tier. maybeQueueForReview() is a no-op (returns null) for a Full-tier
  // user, so the create path below still runs exactly as before for them.
  const pendingId = await maybeQueueForReview(c.env, user, 'products', {
    actionType: 'create',
    entityType: 'product',
    entityId: null,
    payload: body,
    summary: `Create product "${name}"`,
  })
  if (pendingId != null) {
    return c.json({ success: true, pending: true, pendingActionId: pendingId }, 202)
  }

  // Multi-category/multi-brand: keep the new `categories`/`brands`
  // columns in sync with whatever `category`/`brand` this request sent,
  // so a client that only ever sends the single-value fields (every
  // existing caller, until the multi-select UI ships) still populates the
  // multi-value list correctly for the filter-matching in
  // buildSearchFilters below -- see normalizeMultiValue's own comment.
  const normalizedCategories = normalizeMultiValue(body.category, body.categories)
  if (normalizedCategories !== undefined) body.categories = normalizedCategories
  const normalizedBrands = normalizeMultiValue(body.brand, body.brands)
  if (normalizedBrands !== undefined) body.brands = normalizedBrands

  const stockRefusal = openingStockRefusal(user, body)
  if (stockRefusal) return c.json(stockRefusal.body, stockRefusal.status)

  let created
  try {
    created = await createProductWithInitialStock(c.env, body, { name, is_active: 1 }, imageLimitForUser(user), undefined, () => branchRedirectTarget(c),
      { actorId: user.id, fingerprint: startingStockFingerprint(body, destination) }, { id: actorId(user), name: actorSnapshot(user) }, !canEditAcquisitionCosts(user))
  } catch (error) {
    const response = productCreateErrorResponse(error)
    if (response) return c.json(response.body, response.status)
    throw error
  }
  const { item, id, replayed } = created
  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: replayed ? 'update' : 'create', id }))
  // The first attempt of this request added its stock to an existing product: its answer, as the fold path replays it.
  if (replayed) return c.json(normalProductWriteResponse({ ...replayed, replayed: true, item, product: item }))
  return c.json(normalProductWriteResponse({ item, id, success: true }))
})

// D6: before -> after preview numbers for a rename, before anything
// writes. Same gate as the writes the preview leads to.
// 9.2 (Part 421): the auto-merge log for one product -- each row is one
// losing source row's ORIGINAL values (import_auto_merges), the evidence
// "the first row's details win" used to erase. Read-only; supplier/cost
// values may appear inside losing_json, so this stays behind the same
// products read gate as the rest of this router (never portal-exposed).
app.get('/auto-merges/:productId', async (c) => {
  // The header comment above promised this "stays behind the same products read
  // gate as the rest of this router" -- but no gate was ever applied, so every
  // authenticated account (a POS-only cashier, a products_image_only uploader)
  // could walk product ids and read supplier + cost_price out of losing_json.
  // Gate it like the sibling /detail-report: an internal products/inventory
  // reader only. The image-only alternate grant cannot expose cost/supplier
  // data after the Products view action has been revoked.
  const user = c.get('user')
  if (!canReadProductDetail(user)) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const productId = Number(c.req.param('productId'))
  if (!Number.isInteger(productId) || productId <= 0) return c.json({ error: 'Invalid product id' }, 400)
  const rows = await getDb(c.env).prepare(`
    SELECT id, import_job_id, row_number, losing_json, created_at
    FROM import_auto_merges WHERE product_id = @productId
    ORDER BY id DESC LIMIT 500
  `).all<{ id: number; import_job_id: number | null; row_number: number | null; losing_json: string | null; created_at: string | null }>({ productId })
  return c.json({
    productId,
    merges: rows.map((row) => {
      let losing: unknown = null
      try { losing = row.losing_json ? JSON.parse(row.losing_json) : null } catch { losing = row.losing_json }
      return { id: row.id, import_job_id: row.import_job_id, row_number: row.row_number, losing, created_at: row.created_at }
    }),
  })
})

// Keyed by the engine's RenameKind so tsc fails when the engine gains a kind
// this gate does not list (DC-12: 'unit' was missing, so every Manage Units
// rename failed). This gate is the only guard: computeRenameImpact answers
// any kind it has no branch for as a product-name rename.
const RENAME_IMPACT_KINDS: Record<RenameKind, true> = { category: true, brand: true, unit: true, supplier: true, product_name: true }

app.get('/rename-impact', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'edit') === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const kind = String(c.req.query('kind') || '') as RenameKind
  const from = String(c.req.query('from') || '').trim()
  const to = String(c.req.query('to') || '').trim()
  if (!Object.prototype.hasOwnProperty.call(RENAME_IMPACT_KINDS, kind)) return c.json({ error: 'Unknown rename kind' }, 400)
  if (!from || !to) return c.json({ error: 'from and to are required' }, 400)
  return c.json(await computeRenameImpact(getDb(c.env), kind, from, to))
})

// D6: brand has no lookup table -- a brand "rename" IS the cascade over
// the products that carry it (carry-only; "keep a copy" for a free-text
// value means simply typing the new brand on new products).
app.post('/rename-brand', async (c) => {
  const user = c.get('user')
  // A brand "rename" is a catalog-wide cascade over every product carrying it
  // -- that is lookup management, so it requires the same Full `manage_lookups`
  // grant as its sibling POST /lookups/replace, NOT merely `edit !== 'none'`.
  // The edit check let a Review Required products user through (edit -> 'review',
  // not 'none') and applied the rename immediately, bypassing the review queue
  // their ordinary PUT /:id edits go through. See permissionActions.ts and the
  // /lookups/replace gate below.
  if (getActionTier(user, 'products', 'manage_lookups') !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const from = String(body.from || '').trim()
  const to = String(body.to || '').trim()
  if (!from || !to) return c.json({ error: 'from and to are required' }, 400)
  if (from.toLowerCase() === to.toLowerCase()) return c.json({ error: 'New brand name is the same' }, 400)
  const db = getDb(c.env)
  const changed = await buildLiveLookupMutationPlan(db, 'brand', [from, to], to, new Date().toISOString())
  const library = await buildBrandLibraryMutationPlan(db, [from, to], to)
  await db.batch([...changed.statements, ...library.statements])
  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'rename', 'brand', null, { from, to, products: changed.products })
  await bumpVersions(c.env, ['products', 'settings'])
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'rename-brand', from, to }))
  return c.json({ renamed: true, products: changed.products, batches: 0, brands: library.brands })
})

// The plain product field diff covers whatever columns the PUT actually
// writes -- derived from cleanPayload(), the same function updateRow uses, so
// it cannot drift when a new column is added to the editor (the first version
// of this was a hand-written 16-name allowlist and the form already submitted
// ~20 more: discounts, thresholds, expiry, special prices, tag_label,
// custom_fields; changing five of them wrote no audit row at all).
//
// Only these are held back:
//   - cost_price_usd / cost_price_khr: a manual cost override already writes
//     its own 'cost_override' row with old_value/new_value inside the same
//     guarded batch (lib/productWrites.ts) -- listing them again would put one
//     change on two rows. purchase_price_* is NOT held back: nothing else
//     records it, so excluding it would leave the same gap this lane closes.
//   - derived restatements of a column already in the diff (the search/compact
//     columns, the multi-value mirrors of category/brand, the cached group
//     flag). cleanPayload already drops id/updated_at/client_request_id.
// Secret-shaped column names are dropped by changedFields itself.
const PRODUCT_AUDIT_EXCLUDED_COLUMNS = new Set([
  'cost_price_usd', 'cost_price_khr',
  'name_key', 'name_normalized', 'unit_normalized', 'brand_compact',
  'categories', 'brands', 'is_grouped_cached',
])

// The 403 body of identityFoldRefusal's merge-permission step. The English is the pack text of the same key
// (frontend/src/lang/en.json), word for word, so api/branchRefusalLanguage.ts can restate it by code in Khmer; a
// frontend test pins the pair. Names no product.
const PRODUCT_MERGE_PERMISSION_REFUSAL = {
  error: 'This edit would merge this product into an existing product. Change the name or barcode, or ask someone who can merge products.',
  code: 'product_merge_permission_required',
} as const

// Finding I (13 Oct 2026): an edit that moves this row onto another product's
// identity folds it into that product, and the fold needs the edited identity
// written onto the row first (see the PUT below). Every refusal of such an
// edit is decided HERE, before that write: a refusal after it left the new
// name, barcode, updated_at and the open stock sessions' revisions behind.
//   0. products:merge_duplicates = none (Opus finding F1, 13 Oct 2026): the
//      fold IS a merge -- it retires the edited row into the keeper, moves its
//      stock, lots and history and writes the same `product.merge` undo
//      record -- and every dedicated merge route refuses a role without the
//      grant. Refused 403, FIRST and before the queue: a switched-off action
//      is refused, never held for approval (a Review Required editor whose
//      merge switch is off would otherwise queue the very merge they may not
//      make). getActionTier is the section tier narrowed by the switch, so
//      'review' here is exactly "Review Required, switch not off": that case
//      falls through to step 2 and queues. 'full' falls through to the fold.
//   1. products:image = none: refused when the fold would change an image,
//      judged against the keeper's REAL cover -- the pair the merge routes and
//      the fold's own atomic guard judge (a null cover refused folds that move
//      no image). Before the queue, as on the plain edit path, so an
//      image-blocked request is refused rather than queued.
//   2. Review Required (owner, 13 Oct 2026: review is queue-first, and an
//      edit that would merge two products waits for approval): queued with
//      the payload the plain edit queues; nothing is applied.
// Returns the response to send, or null to go on with the fold.
async function identityFoldRefusal(
  c: any,
  user: SessionUser,
  db: ReturnType<typeof getDb>,
  duplicate: { id: number },
  dupRow: { id: number; image_path: string | null },
  body: Record<string, unknown>,
  isImageOnlyEdit: boolean,
): Promise<Response | null> {
  if (getActionTier(user, 'products', 'merge_duplicates') === 'none') {
    return c.json(PRODUCT_MERGE_PERMISSION_REFUSAL, 403)
  }
  if (getActionTier(user, 'products', 'image') === 'none') {
    const keeper = await db.prepare('SELECT id, image_path FROM products WHERE id = @id')
      .get<{ id: number; image_path: string | null }>({ id: duplicate.id })
    // A keeper that vanished meanwhile is judged coverless: the strict reading.
    if (await productMergeChangesImages(db, [{ keeper: keeper ?? { id: duplicate.id, image_path: null }, discarded: dupRow }])) {
      return c.json({ error: 'You do not have permission to perform this action' }, 403)
    }
  }
  if (!isImageOnlyEdit) {
    const payload: Record<string, unknown> = { ...body }
    delete payload.__rename_scope
    const pendingId = await maybeQueueForReview(c.env, user, 'products', {
      actionType: 'update',
      entityType: 'product',
      entityId: dupRow.id,
      payload,
      summary: `Update product #${dupRow.id}`,
    })
    if (pendingId != null) return c.json({ success: true, pending: true, pendingActionId: pendingId }, 202)
  }
  return null
}

// Everything a product edit may carry: what the editor, the bulk editor, Undo/Redo, the image-only view and Promotions
// send and edit, then the request's own control keys (never written to the row). Anything else in the body -- the rest of
// the row a form re-sends, a figure, a stamp, a search or status column -- is ignored.
const PRODUCT_EDIT_CONTROL_KEYS = new Set([
  'expectedUpdatedAt', 'expected_updated_at', 'updated_at', 'updatedAt', 'client_request_id', 'device_name', 'device_tz', 'client_time', 'userId', 'userName', '__rename_scope', '__brand_scope', '__rename_from', '__brand_from',
])
const PRODUCT_UPDATE_FIELDS = new Set([
  'name', 'sku', 'barcode', 'category', 'categories', 'brand', 'brands', 'unit', 'description', 'tag_label', 'supplier', 'custom_fields',
  'selling_price_usd', 'selling_price_khr', 'wholesale_price_usd', 'wholesale_price_khr',
  'cost_price_usd', 'cost_price_khr', 'purchase_price_usd', 'purchase_price_khr',
  'discount_enabled', 'discount_type', 'discount_percent', 'discount_amount_usd', 'discount_amount_khr', 'discount_label', 'discount_badge_color', 'discount_starts_at', 'discount_ends_at',
  'low_stock_threshold', 'out_of_stock_threshold', 'expiry_date', 'expiry_alert_days', 'image_path', 'image_gallery', 'is_group', 'parent_id',
  ...PRODUCT_EDIT_CONTROL_KEYS,
  // Server-owned: a client that sends either is refused by prepareProductMoneyWrite.
  PRODUCT_MONEY_VERSION, PRODUCT_MONEY_PLAN,
])

app.put('/:id', async (c) => {
  const user = c.get('user')
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  if (body.expiry_date !== undefined) body.expiry_date = typedDateForStorage(body.expiry_date)
  const statusRefusal = productStatusInputRefusal(c, body)
  if (statusRefusal) return statusRefusal
  if (hasCatalogCostWrite(body, user)) {
    return c.json({ error: 'Changing catalog costs needs Edit product costs. Omit cost fields when editing other product details.', code: 'product_cost_edit_required' }, 403)
  }
  const id = c.req.param('id')
  // Image-only restricted role: normally blocked by the tier==='none' check
  // below (they have no real `products` grant), but let through here ONLY
  // when every key in the body is the one field this role is allowed to
  // write (isImageOnlyWritePayload) -- e.g. a request that also tried to
  // sneak in a cost_price_usd change alongside image_path still hits the
  // tier==='none' 403 below, same as any other field this role can't touch.
  // A product WRITE always comes from the Products page, so it is judged on
  // the products surface -- no other page's permission is consulted, which is
  // the same page-independence the read path now has.
  const isImageOnlyEdit = isImageOnlyRead(user, 'products') && isImageOnlyWritePayload(body)
  if (getActionTier(user, 'products', 'edit') === 'none' && !isImageOnlyEdit) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  // The values the person saw when they opened the product (see keepProductEditChanges). Absent from an older page.
  const seen = body.seen && typeof body.seen === 'object' && !Array.isArray(body.seen) ? body.seen as Record<string, unknown> : null
  // Undo / Redo (keepRestorableProductFields). An older page's has no `seen`: it is told apart by is_group and parent_id
  // without an id (the edit form strips both; a whole stored row sent back carries its id).
  const olderRestore = !seen && 'is_group' in body && 'parent_id' in body && !('id' in body)
  const restoring = body.restore === true || olderRestore
  // Only an Undo or Redo may put back a riel price that has no dollar price. A person who may not change prices is not
  // judged by the riel rule at all: the price gate below refuses any change of theirs (403) before anything is written.
  const restorePrices = (body.restore_prices === true && restoring) || getActionTier(user, 'products', 'price') === 'none'
  // After the gates above, which judge the body as sent.
  for (const key of Object.keys(body)) if (!PRODUCT_UPDATE_FIELDS.has(key)) delete body[key]
  if (restorePrices) body.restore_prices = true
  // RET-B F2: an edit never writes stock (lib/productWrites.ts
  // omitProductUpdateStock, which updateRow also applies). Dropped here, after
  // the permission check, so neither the audit diff, the edit-fold nor the
  // review queue ever sees the form's stale figure.
  delete body.stock_quantity
  // Khmer-layout scanner digits become ASCII before the identity lookup, the edit-fold, the review queue's payload and
  // the update read the barcode.
  foldBarcodeInput(body)
  // OPUS-H-1: canonical before the money plan, the price gate, the review queue and the writer see it.
  const invalidDiscount = normalizeProductDiscountBody(body)
  if (invalidDiscount) return c.json(invalidDiscount, 400)
  if (productDiscountWindowNeedsStored(body)) {
    const storedWindow = await getDb(c.env).prepare('SELECT discount_starts_at, discount_ends_at FROM products WHERE id = @id').get<Record<string, unknown>>({ id })
    const reversed = productDiscountWindowRefusal(storedWindow, body)
    if (reversed) return c.json(reversed, 400)
  }

  // Optimistic-concurrency guard, the same one every other editable entity
  // enforces (contacts/sales/branches/notes/... via conflictControl). The
  // client (productWriteTransport.updateProduct) already sends an
  // expectedUpdatedAt on every edit; products were the sole entity whose
  // server handler discarded it (PRODUCT_SKIP_KEYS) and never checked it,
  // so two people editing the same product last-write-wins silently. Reject
  // a stale edit before the review-queue gate so it never even queues.
  // No-op when the client sends no token, so token-less/bulk writes are
  // unaffected; a missing row surfaces as a 'deleted' conflict.
  try { await assertProductsActive(getDb(c.env), [Number(id)]) } catch (error) {
    if (!productStockGuardError(error)) throw error
    return c.json({ success: false, code: 'product_removed_or_merged', error: 'This product was removed or merged into another one. Refresh the list.' }, 409)
  }
  // With `seen` the edit is judged field by field and the row's time stamp is not asked: every sale moves it.
  // Hidden figures are named, never sent back.
  const unseenValues = (changes: ProductFieldChange[]) => changes.map((change) => (
    (!canViewAcquisitionCosts(user) && /cost|purchase/.test(change.field)) || (!canViewSupplier(user) && change.field === 'supplier') ? { field: change.field } as ProductFieldChange : change))
  let kept: ProductFieldChange[] = []
  let stillHeld: Record<string, unknown> | null = null
  let picturesSeen = seen
  if (restoring) {
    const wrote = seen ?? await seenFromOwnLastEdit(c.env, Number(id), user.id, body)
    picturesSeen = wrote
    const restored = await keepRestorableProductFields(c.env, Number(id), body, wrote)
    kept = unseenValues(restored.kept)
    stillHeld = restored.stored
    body.seen = Object.fromEntries(Object.keys(restored.stored).map((field) => [field, wrote[field]]))
    // Nothing left to put back: answered here, so no right is asked and nothing is written.
    if (![...PRODUCT_UPDATE_FIELDS].some((field) => !PRODUCT_EDIT_CONTROL_KEYS.has(field) && Object.prototype.hasOwnProperty.call(body, field))) {
      const item = await getDb(c.env).prepare('SELECT * FROM products WHERE id = @id').get<Record<string, unknown>>({ id })
      if (!item) return c.json({ error: 'Product not found or unchanged' }, 404)
      // An older page takes any 200 as done.
      if (olderRestore) return c.json({ success: false, code: 'undo_nothing', error: 'Nothing was undone: the product has changed since, or this page is out of date. Reload the page.' }, 409)
      return c.json({ item: normalProductRow(item), success: true, unchanged: true, kept })
    }
  } else if (seen) {
    keepProductEditChanges(body, seen)
    const judged = await productFieldClashes(c.env, Number(id), body, body.seen as Record<string, unknown>)
    const clashes = unseenValues(judged.clashes)
    if (clashes.length) {
      const current = await getDb(c.env).prepare('SELECT id, name, barcode, updated_at FROM products WHERE id = @id').get<Record<string, unknown>>({ id })
      return c.json({ success: false, code: 'write_conflict', conflict: true, entity: 'product', error: `Somebody else changed: ${productClashSentence(clashes)}. Nothing was saved.`,
        changed: clashes, current, actualUpdatedAt: current?.updated_at ?? null }, 409)
    }
    // A field written without a before-value leaves the time stamp as the only guard.
    if (await productEditIsCovered(c.env, body, body.seen as Record<string, unknown>)) stillHeld = judged.stored
    else delete body.seen
  }
  // "Rename the whole name" the same way: a product that no longer has that name is renamed alone, and the page is told.
  const renamedAlone: Array<'name' | 'brand'> = []
  const sameWords = (a: unknown, b: unknown) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase()
  if (body.__rename_scope === 'group') {
    const asked = body.__rename_from ?? seen?.name
    if (asked !== undefined) {
      const held = await getDb(c.env).prepare('SELECT name FROM products WHERE id = @id').get<{ name: string | null }>({ id })
      // A retry finds the new name already stored: nothing was left behind, so nothing is said.
      if (!sameWords(asked, held?.name)) { delete body.__rename_scope; if (!sameWords(body.name, held?.name)) renamedAlone.push('name') }
    }
  }
  delete body.__rename_from
  const expectedProductUpdatedAt = stillHeld ? null : getExpectedUpdatedAt(body)
  if (expectedProductUpdatedAt) {
    const currentForConflict = await getDb(c.env)
      .prepare('SELECT id, name, barcode, updated_at FROM products WHERE id = @id')
      .get<{ id: number; name: string | null; barcode: string | null; updated_at: string | null }>({ id })
    try {
      assertUpdatedAtMatch('product', currentForConflict, expectedProductUpdatedAt)
    } catch (error) {
    const stockError = productStockGuardError(error)
    if (stockError) return c.json({ success: false, code: stockError.code, error: stockError.message }, 409)
      if (error instanceof WriteConflictError) {
        const { body: conflictBody, status } = writeConflictResponse(error)
        return c.json(conflictBody, status)
      }
      throw error
    }
  }

  try { await prepareProductMoneyWrite(c.env, body, Number(id), expectedProductUpdatedAt) } catch (error) {
    const stockError = productStockGuardError(error)
    if (stockError) return c.json({ success: false, code: stockError.code, error: stockError.message }, 409)
    if (error instanceof ProductMoneyWriteError) return c.json({ error: error.message, code: error.code }, error.status as 400 | 409)
    throw error
  }
  // Owner, 5 Oct 2026: the DEFAULT selling and wholesale price is its own action (products:price, off for
  // Employee, who adjust a price per sale in the POS cart). The editor posts the whole row, so only a price
  // that actually differs from the stored one counts; cost keeps its own gate above.
  if (getActionTier(user, 'products', 'price') === 'none' && productPriceChanged(readProductMoneyPlan(body))) {
    return c.json({ error: 'You do not have permission to change product prices', code: 'product_price_edit_required' }, 403)
  }
  // Owner, 6 Oct 2026: a product-level discount is a price change too (lib/productDiscountGate.ts). The editors post
  // the whole discount block back, so the stored row decides whether anything actually changed.
  if (getActionTier(user, 'products', 'price') === 'none'
    && PRODUCT_DISCOUNT_PRICE_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(body, field))) {
    const storedDiscount = await getDb(c.env).prepare(`SELECT ${PRODUCT_DISCOUNT_SELECT} FROM products WHERE id = @id`).get<Record<string, unknown>>({ id })
    // OPUS-H-2: compared exactly; only the form's own 4-decimal rendering of a stored amount is dropped (kept as stored).
    keepStoredDiscountRendering(storedDiscount, body)
    if (productDiscountChanged(storedDiscount, body)) return c.json(PRODUCT_DISCOUNT_PRICE_REFUSAL, 403)
  }
  // Owner, 19 Oct 2026: the supplier is its own action (products:supplier, off for the Employee default). Refused
  // here, before the image, identity-fold and review-queue steps, so a refusal has no side effect. The form posts
  // the stored supplier back on every save: an unchanged one (any letter case or spacing) is dropped from the body
  // so the stored spelling stays, and the rest of the edit goes through.
  dropUnseenBlankSupplier(body, user)
  if (getActionTier(user, 'products', 'supplier') === 'none' && Object.prototype.hasOwnProperty.call(body, 'supplier')) {
    const storedSupplier = await getDb(c.env).prepare('SELECT supplier FROM products WHERE id = @id').get<{ supplier: string | null }>({ id })
    if (storedSupplier) {
      if (productSupplierChanged(storedSupplier.supplier, body)) return c.json(PRODUCT_SUPPLIER_REFUSAL, 403)
      delete body.supplier
    }
  }
  const imageLimitError = await validateImageGalleryPayload(c.env, user, body, id)
  if (imageLimitError) {
    return c.json({
      error: imageLimitError.message,
      code: imageLimitError.code,
      limit: imageLimitError.limit,
      supplied: imageLimitError.supplied,
    }, 409)
  }
  const submittedImageFields = Object.prototype.hasOwnProperty.call(body, 'image_path')
    || Object.prototype.hasOwnProperty.call(body, 'image_gallery')
  let productImagesChanged = false
  if (submittedImageFields) {
    const currentImageState = await loadProductImageState(c.env, id)
    if (!currentImageState) return c.json({ error: 'Product not found' }, 404)
    let changesImages = await productImageFieldsChangedResolved(getDb(c.env), body, currentImageState)
    if (changesImages) {
      const since = await productPicturesSinceSeen(getDb(c.env), body, picturesSeen, currentImageState)
      if (since === 'clash' && !restoring) return c.json({ success: false, code: 'write_conflict', conflict: true, entity: 'product', error: 'Somebody else changed the pictures. Nothing was saved.', changed: [{ field: 'image_gallery' }] }, 409)
      if (since === 'clash') kept.push({ field: 'image_gallery' } as ProductFieldChange)
      changesImages = since === 'own'
    }
    productImagesChanged = changesImages
    if (imagePermissionDenied(user, changesImages, isImageOnlyEdit)) {
      return c.json({ error: 'You do not have permission to perform this action' }, 403)
    }
    if (!changesImages) {
      omitUnchangedProductImageFields(body)
    } else {
      try {
        await resolveProductImageFields(getDb(c.env), body)
      } catch (error) {
    const stockError = productStockGuardError(error)
    if (stockError) return c.json({ success: false, code: stockError.code, error: stockError.message }, 409)
        if (error instanceof ProductImageAssetError) return c.json({ error: error.message, code: error.code }, 409)
        throw error
      }
    }
  }

  // Same identity rule as create: an EDIT must not rename/re-barcode a row
  // into an exact name+barcode twin of another product (excluding itself).
  // Only runs when the body actually MOVES the row's identity — an image-only,
  // price-only, cost-only or stock-only edit never reaches the query, and
  // neither does a full-form save that re-sends the name and barcode the row
  // already has.
  // "Rename the brand everywhere" travels with the save: nothing is written until it is confirmed, and the right is checked first.
  let brandRename: { from: string; to: string; edited: { id: number; brand: string | null; brands: string | null; brand_compact: string | null } } | null = null
  if (body.__brand_scope === 'all' && body.brand !== undefined) {
    // The brand the person was asked about, never one read from a row somebody else may have changed since. A page that
    // names none gets the row's brand only while it is still the one the page opened with.
    const held = await getDb(c.env).prepare('SELECT brand, brands, brand_compact FROM products WHERE id = @id').get<{ brand: string | null; brands: string | null; brand_compact: string | null }>({ id })
    const current = String(held?.brand || '').trim()
    const from = String(body.__brand_from ?? '').trim() || (!seen || sameWords(seen.brand, current) ? current : '')
    const to = String(body.brand || '').trim()
    if (!from) renamedAlone.push('brand')
    else if (to && !sameWords(from, to)) {
      if (getActionTier(user, 'products', 'manage_lookups') !== 'full') return c.json({ error: 'You do not have permission to perform this action' }, 403)
      brandRename = { from, to, edited: { id: Number(id), brand: held?.brand ?? null, brands: held?.brands ?? null, brand_compact: held?.brand_compact ?? null } }
    }
  }
  delete body.__brand_scope
  delete body.__brand_from
  // A save that merges or waits for review answers early and carries no brand rename: it says so.
  const notCarried = () => {
    const names = [...new Set([...renamedAlone, ...(brandRename ? ['brand' as const] : [])])]
    return names.length ? { renamed_alone: names } : {}
  }
  if (body.barcode !== undefined) {
    const nextBarcodeText = String(body.barcode ?? '').trim()
    if (SCIENTIFIC_NOTATION_BARCODE.test(nextBarcodeText)) {
      return c.json(scientificBarcodeError(nextBarcodeText), 400)
    }
  }
  let renamedProductIds: number[] = []
  let renamedRows: Array<{ id: number; name: string }> | null = null
  let renamedProductName: string | null = null
  // Set by the two places that actually INSERT a 'rename'/'product_group' audit
  // row, so the field diff below can drop `name` exactly when it would be a
  // duplicate -- never merely because a name changed.
  let wroteProductRenameAudit = false
  if (body.name !== undefined || body.barcode !== undefined) {
    const current = await getDb(c.env).prepare('SELECT name, barcode FROM products WHERE id = @id')
      .get<{ name: string; barcode: string | null }>({ id })
    // Ask whether this edit CHANGES the row's identity, not whether the row's
    // identity is shared. The editor (ProductForm/Products) posts the WHOLE
    // form on every save, so `body.name`/`body.barcode` are present even when
    // only the selling price or the image moved -- and for a pair that already
    // shares an identity (a leading-zero twin, or two rows the Sep-4 cost
    // ruling folded together) the unconditional lookup below is a permanent
    // yes, turning every ordinary save of either row into a 409 merge offer.
    // Worse, for a cost-outlier pair the merge tool refuses too ("correct
    // whichever figure is wrong, then merge") -- so the two refusals deadlock
    // and the operator cannot correct the figure the merge is waiting for.
    // Cost is not identity (Sep 4), so a cost-only change can never move this
    // key and no longer reaches this block at all.
    const { nextName, nextBarcode, changesIdentity } = resolveProductIdentityEdit(current, body)
    if (changesIdentity) {
      const duplicate = await findSameProductIdentityProduct(c.env, nextName, nextBarcode, Number(id), current as { name: string | null; barcode: string | null })
      // An Undo / Redo never merges: another product holds the old name now, so the name and barcode stay as they are.
      if (duplicate && restoring) {
        for (const field of ['name', 'barcode'] as const) {
          if (body[field] === undefined) continue
          kept.push({ field, from: body[field], to: current?.[field] })
          delete body[field]
          if (stillHeld) delete stillHeld[field]
        }
      } else if (duplicate) {
        // Sep 16 2026 ruling: this row's edit now identifies it as the SAME
        // product as `duplicate` -- fold this row INTO it (foldDuplicateProductInto,
        // the one merge path, transfer-aware and undo-evidenced) rather than
        // refusing. Any other field this edit also carries (price/image)
        // is applied on top of the survivor afterwards, same as an ordinary edit.
        const db = getDb(c.env)
        const dupRow = await db.prepare('SELECT id, name, barcode, updated_at, image_path, COALESCE(is_group, 0) AS is_group FROM products WHERE id = @id')
          .get<{ id: number; name: string | null; barcode: string | null; updated_at: string | null; image_path: string | null; is_group: number }>({ id: Number(id) })
        if (!dupRow) return c.json({ error: 'Product not found' }, 404)
        if (dupRow.is_group) return c.json({ error: 'Group rows cannot be merged — merge the variant products instead' }, 400)
        // foldDuplicateProductInto's own guard (productsShareExactIdentity)
        // requires the two rows to ALREADY carry the same identity in the
        // DB -- true for the admin merge tools (both rows are pre-existing
        // duplicates) but NOT yet true here: this row's stored name/barcode
        // is what the operator is CHANGING, and `duplicate` is where that
        // change lands. Write the edited identity onto this row first so it
        // genuinely matches before the fold reads it back -- after every
        // refusal, never before one. REQUIRED ORDER: identityFoldRefusal
        // (merge permission, image, review queue), then the survivor-price
        // refusal (finding H), then this identity write.
        const identityRefusal = await identityFoldRefusal(c, user, db, duplicate, dupRow, body, isImageOnlyEdit)
        if (identityRefusal) return identityRefusal
        // Only what was typed in this edit goes onto the kept product: a field still holding this row's stored value is the
        // form repeating it, and written over the kept one it would undo the merge's highest price (owner, 5 Oct).
        const editedBefore = await db.prepare('SELECT * FROM products WHERE id = @id').get<Record<string, unknown>>({ id: Number(id) })
        const productColumns = await tableColumns(c.env, 'products')
        const typed: Record<string, unknown> = Object.fromEntries(Object.entries(body)
          .filter(([field, value]) => !productColumns.has(field) || !editedBefore || !sameProductValue(value, editedBefore[field], field)))
        // A price goes with its riel twin, and a discount is one thing: one field typed brings all of it.
        for (const group of PRODUCT_EDIT_PAIRS.filter(([first]) => /^(selling|wholesale|discount)_/.test(first))) {
          if (group.some((field) => field in typed)) for (const field of group) if (field in body) typed[field] = body[field]
        }
        // The right is judged on everything the request states (body, not typed): an older page sends the whole form.
        if (await foldSurvivorPriceChangeDenied(c.env, user, duplicate.id, body)) return c.json(PRODUCT_DISCOUNT_PRICE_REFUSAL, 403)
        const typedMergePrices = Object.fromEntries(PRODUCT_DEFAULT_PRICE_FIELDS.filter((field) => field in typed && Number.isFinite(Number(typed[field] ?? NaN)))
          .map((field) => [field, Number(typed[field])]))
        try { await db.batch([productStockGuardStatement([Number(id), duplicate.id], 'active'), {
          sql: 'UPDATE products SET name = @name, barcode = @barcode, updated_at = CURRENT_TIMESTAMP WHERE id = @id AND is_active=1',
          params: { name: nextName, barcode: nextBarcode, id: Number(id) },
        }]) } catch (error) {
          const refusal = productStockGuardError(error)
          if (refusal) return c.json({ error: refusal.message, code: refusal.code }, refusal.status)
          throw error
        }
        // The identity write is committed whatever the fold below does, so EVERY way out of here (a refusal, a thrown fault, the merge) advances the
        // products version ONCE before it answers (W3 Slice A round 2: one bump per request, one quota upsert on Free) and only then announces.
        let mergedAndFolded = false
        try {
          let foldResult: Awaited<ReturnType<typeof foldDuplicateProductInto>>
          try {
            const branchRows = await db.prepare('SELECT id, name FROM branches').all<{ id: number; name: string }>({})
            const branchNameById = new Map<number, string>(branchRows.map((b) => [b.id, b.name]))
            foldResult = await foldDuplicateProductInto(
              c.env, db, user,
              { id: duplicate.id, name: duplicate.name },
              { id: dupRow.id, name: dupRow.name, image_path: dupRow.image_path },
              branchNameById,
              'edit identity fold', 'merge', { merged: {}, distinctCosts: {}, issues: [], editedFrom: { name: dupRow.name, barcode: dupRow.barcode },
                ...(Object.keys(typedMergePrices).length ? { typed: typedMergePrices } : {}) },
              { operationId: crypto.randomUUID(), costAuthorityVersion: 3 },
            )
          } catch (error) {
            const stockError = productStockGuardError(error)
            const stateConflict = /merge_state_conflict|merge_identity_conflict/.test(String(error))
            const refusal = mergeFoldRefusal(error)
            if (stateConflict || refusal || stockError) {
              // The fold wrote nothing, so the identity written above must not stay:
              // the edit is refused as a whole and can simply be sent again.
              await db.prepare(`UPDATE products SET name = @name, barcode = @barcode, updated_at = @updatedAt
                WHERE id = @id AND name = @nextName AND COALESCE(barcode, '') = COALESCE(@nextBarcode, '')`)
                .run({ name: dupRow.name, barcode: dupRow.barcode, updatedAt: dupRow.updated_at, id: dupRow.id, nextName, nextBarcode })
            }
            if (stockError) return c.json({ success: false, code: stockError.code, error: stockError.message }, 409)
            if (stateConflict) {
              return c.json({ success: false, code: 'merge_state_conflict', error: 'One of these products changed while the edit was being applied. Refresh and try again.' }, 409)
            }
            if (refusal) return c.json({ success: false, ...refusal }, 409)
            throw error
          }
          const rest: Record<string, unknown> = { ...typed }
          delete rest.name
          delete rest.barcode
          delete rest.__rename_scope
          delete rest.expected_updated_at
          for (const field of ['cost_price_usd', 'cost_price_khr', 'purchase_price_usd', 'purchase_price_khr']) delete rest[field]
          // Typed prices are already part of the merge itself.
          for (const field of PRODUCT_DEFAULT_PRICE_FIELDS) delete rest[field]
          // The money-write plan (if any) was computed by prepareProductMoneyWrite
          // above against THIS row's id and its before-image -- it is invalid
          // once the write is redirected onto the survivor's row. A plain field
          // update (not a locked-price plan write) applies fine without it.
          delete rest[PRODUCT_MONEY_PLAN]
          delete rest[PRODUCT_MONEY_VERSION]
          // The merge is already written: a riel price with no dollar price is left behind, never refused from here.
          for (const kind of ['selling', 'wholesale']) {
            if (Number(rest[`${kind}_price_khr`]) > 0 && !(Number(rest[`${kind}_price_usd`]) > 0)) { delete rest[`${kind}_price_usd`]; delete rest[`${kind}_price_khr`] }
          }
          // Nothing typed: no write after the merge, so its Undo stays open.
          if (Object.keys(rest).some((field) => productColumns.has(field))) {
            // A fresh survivor preimage guards the override after the existing
            // identity fold. Entry, baseline and catalog money commit together.
            try {
              await prepareProductMoneyWrite(c.env, rest, duplicate.id)
              await updateRow(c.env, 'products', duplicate.id, rest, { id: actorId(user), name: actorSnapshot(user) })
            } catch (error) {
      const stockError = productStockGuardError(error)
      if (stockError) return c.json({ success: false, code: stockError.code, error: stockError.message }, 409)
              if (error instanceof ProductMoneyWriteError) return c.json({ error: error.message, code: error.code }, error.status as 400 | 409)
              throw error
            }
          }
          const item = await db.prepare('SELECT * FROM products WHERE id = @id').get({ id: duplicate.id })
          // The edit renamed this row onto an existing identity and folded it in: that is a merge, announced as one.
          announceProductAlert(c, user, PRODUCT_MERGE_ALERT_HEADING, formatProductMergeAlertLines({ kept: String(duplicate.name || ''), merged: String(dupRow.name || ''), by: actorSnapshot(user) }))
          mergedAndFolded = true
          return c.json(normalProductWriteResponse({ item, product: item, id: duplicate.id, merged_into: duplicate.id, success: true, foldResult: { quantityMoved: foldResult.quantityMoved, batchesMoved: foldResult.batchesMoved }, ...notCarried() }))
        } finally {
          await bumpVersion(c.env, 'products')
          if (mergedAndFolded) c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update', id: duplicate.id }))
        }
      }
    }
    // D6 / 9.1 ("rename does not regroup"): when the operator chose to
    // carry the WHOLE name group to the new name, rename the siblings
    // first -- the ordinary row update below then writes this row like
    // any other edit. Only-this-row (the old behavior, a deliberate
    // split) is the default when the flag is absent.
    const isNameChange = body.name !== undefined
      && Boolean(current?.name)
      && String(current?.name || '') !== nextName
    if (isNameChange) {
      renamedProductName = nextName
      if (body.__rename_scope === 'group') {
        const groupRows = await getDb(c.env)
          .prepare('SELECT id, name FROM products WHERE name_key = @nameKey AND is_active = 1')
          .all<{ id: number; name: string }>({ nameKey: sqliteNameKey(current?.name) })
        // The names as they were: the page's Undo gives each product its own back.
        renamedRows = groupRows.map((row) => ({ id: Number(row.id), name: row.name }))
        renamedProductIds = groupRows.map((row) => Number(row.id)).filter(Number.isFinite)
      } else {
        renamedProductIds = [Number(id)].filter(Number.isFinite)
      }
    }
    if (!readProductMoneyPlan(body) && body.__rename_scope === 'group' && body.name !== undefined && current?.name) {
      const fromName = String(current.name || '').trim()
      if (fromName && sqliteNameKey(fromName) !== sqliteNameKey(nextName)) {
        const carried = await applyRenameCarry(getDb(c.env), 'product_name', fromName, nextName, new Date().toISOString())
        await audit(c.env, user?.id ?? null, actorSnapshot(user), 'rename', 'product_group', id, { from: fromName, to: nextName, rows: carried.products })
        wroteProductRenameAudit = true
      }
    }
    delete body.__rename_scope
  }

  // Image-only edits are never queued for review -- 'review' tier and this
  // restricted role are mutually exclusive access shapes (see
  // isImageOnlyRead's comment), so maybeQueueForReview would just be a
  // guaranteed no-op for this branch; skipping it here avoids a pointless
  // call and keeps this branch's control flow easy to audit on its own.
  if (!isImageOnlyEdit) {
    const pendingId = await maybeQueueForReview(c.env, user, 'products', {
      actionType: 'update',
      entityType: 'product',
      entityId: Number(id),
      payload: body,
      summary: `Update product #${id}`,
    })
    if (pendingId != null) {
      // A group rename carried above is already written: queueing the rest of the edit must not hide it.
      if (renamedProductIds.length) await bumpVersion(c.env, 'products')
      return c.json({ success: true, pending: true, pendingActionId: pendingId, ...(restoring ? { kept } : {}), ...notCarried() }, 202)
    }
  }

  // Same multi-category/multi-brand sync as the create path above --
  // only touches these two columns when the request actually sent
  // category/brand/categories/brands, so an edit to an unrelated field
  // (e.g. just price) never rewrites a product's existing multi-value
  // list back down to a stale single value.
  const stored = ('category' in body && !('categories' in body)) || ('brand' in body && !('brands' in body))
    ? await getDb(c.env).prepare('SELECT category, categories, brand, brands FROM products WHERE id = @id')
      .get<Record<'category' | 'categories' | 'brand' | 'brands', string | null>>({ id })
    : null
  for (const [one, many] of [['category', 'categories'], ['brand', 'brands']] as const) {
    if (!(one in body) && !(many in body)) continue
    const list = many in body || !stored ? normalizeMultiValue(body[one], body[many]) : replaceFirstMultiValue(body[one], stored[one], stored[many])
    if (list !== undefined) body[many] = list
  }

  // The money plan's own `before` image (fetched by prepareProductMoneyWrite
  // above, against THIS row's id) is the pre-edit cost figure -- reading it
  // back out of the plan avoids a second SELECT for the common (non-fold)
  // case. Absent for a create/group-rename-only plan, in which case there is
  // no cost field to record anyway.
  // A plain field edit (price, barcode, category, unit, description, image,
  // active flag) wrote NOTHING to audit_logs before this -- the Audit Log had
  // no record that a selling price had ever been changed, by whom, or from
  // what. One row per edit, carrying only the columns that actually moved.
  const productAuditColumns = Object.keys(cleanPayload(body, await tableColumns(c.env, 'products')))
    .filter((column) => !PRODUCT_AUDIT_EXCLUDED_COLUMNS.has(column) && !isSecretShapedAuditKey(column))
  const productBefore = productAuditColumns.length
    ? await getDb(c.env)
      .prepare(`SELECT ${productAuditColumns.map((column) => `"${column}"`).join(', ')} FROM products WHERE id = @id`)
      .get<Record<string, unknown>>({ id })
    : null
  if (stillHeld) body.guard = stillHeld
  try { await updateRow(c.env, 'products', id, body, { id: actorId(user), name: actorSnapshot(user) }) } catch (error) {
    const stockError = productStockGuardError(error)
    if (stockError) return c.json({ success: false, code: stockError.code, error: stockError.message }, 409)
    if (error instanceof ProductMoneyWriteError) return c.json({ error: error.message, code: error.code }, error.status as 400 | 409)
    throw error
  }
  const appliedGroupRename = readProductMoneyPlan(body)?.group_rename
  if (appliedGroupRename) {
    await audit(c.env, user?.id ?? null, actorSnapshot(user), 'rename', 'product_group', id,
      { from: appliedGroupRename.from, to: appliedGroupRename.to, rows: appliedGroupRename.members.length })
    wroteProductRenameAudit = true
  }
  // Real, latent gap this session found while wiring the image-only role's
  // gallery writes through this same handler: `image_gallery` is a virtual
  // key (see syncProductImageGallery's own comment) that updateRow's
  // cleanPayload silently drops -- it's not a real `products` column, so a
  // body containing ONLY `image_gallery` (no other real column changed)
  // left `changes` at 0 and this used to 404 BEFORE ever reaching the
  // syncProductImageGallery call below, even though the write was
  // perfectly valid. Never triggered by the full editor (ProductForm.tsx
  // always sends `image_path` alongside `image_gallery`, and `image_path`
  // IS a real column), but the image-only role's new gallery editor can
  // legitimately send a gallery-only body (e.g. reordering without the
  // first image changing) -- so this can no longer assume "no real column
  // changed" means "nothing to do". Fetch the row first and use its
  // existence (not `changes`) as the real 404 condition; `changes === 0`
  // on an existing row (nothing to update, or an image_gallery-only body)
  // is not an error.
  const item = await getDb(c.env).prepare('SELECT * FROM products WHERE id = @id').get({ id })
  if (!item) return c.json({ error: 'Product not found or unchanged' }, 404)
  // `name` is held back only when a rename row was ACTUALLY written, tracked
  // with the writes themselves. The first version keyed this off
  // renamedProductName, which is set for ANY name change while the rename row
  // fires only under __rename_scope === 'group' -- so a default-scope rename
  // (the common case: rename this row only) was recorded nowhere at all.
  // An edit that changed nothing audited (an image-gallery-only reorder, a
  // resave of identical values) yields no diff and therefore no row.
  const productFieldChange = changedFields(productBefore, item as Record<string, unknown>, {
    keys: wroteProductRenameAudit
      ? productAuditColumns.filter((column) => column !== 'name')
      : productAuditColumns,
  })
  if (productFieldChange) {
    await audit(c.env, user?.id ?? null, actorSnapshot(user), 'update', 'product', id, null, productFieldChange)
  }
  // Owner, 5 Oct 2026: every product edit by someone who is not an administrator leaves the Record above AND
  // sends this alert (bilingual, Alerts topic). The alert never blocks or fails the edit.
  if (!isAdminControlUser(user) && (productFieldChange || productImagesChanged)) {
    const alertFields = productEditAlertFields(Object.keys(productFieldChange?.after || {}), productImagesChanged)
    if (alertFields.length) {
      announceProductAlert(c, user, PRODUCT_EDIT_ALERT_HEADING, formatProductEditAlertLines({ product: String((item as Record<string, unknown>).name || ''), changed: alertFields, by: actorSnapshot(user) }))
    }
  }
  if (renamedProductName && renamedProductIds.length) {
    await syncLinkedProductNameSnapshots(c.env, renamedProductIds, renamedProductName)
  }
  if ('image_gallery' in body) {
    // validateImageGalleryPayload already proved this is either inside the
    // caller's limit or a preservation-only edit of an existing admin
    // gallery, so the writer may retain all five stored positions.
    const gallery = await syncProductImageGallery(c.env, id, body.image_gallery, ADMIN_MAX_IMAGES_PER_PRODUCT)
    ;(item as Record<string, unknown>).image_gallery = gallery
  }
  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update', id }))
  // The other products of the brand last: this product is saved and recorded whatever happens here, and the page is told
  // when they kept the old brand (a fault, or more products than one change may rewrite).
  if (brandRename) {
    try {
      if (await replaceBrandRecorded(getDb(c.env), { id: actorId(user), name: actorSnapshot(user) }, [brandRename.from, brandRename.to], brandRename.to, brandRename.edited)) {
        await bumpVersions(c.env, ['products', 'settings'])
        c.executionCtx.waitUntil(broadcast(c.env, 'settings', BRAND_LIBRARY_CHANGED))
      } else renamedAlone.push('brand')
    } catch (error) {
      console.error('[products] brand rename after a saved edit failed:', error instanceof Error ? error.message : String(error))
      renamedAlone.push('brand')
    }
  }
  return c.json({ item: isImageOnlyEdit ? restrictToImageOnlyFields(item as Record<string, unknown>, getMergedPermissions(user)) : normalProductRow(item as Record<string, unknown>), success: true, ...(renamedRows ? { renamed_rows: renamedRows } : {}), ...(renamedAlone.length ? { renamed_alone: renamedAlone } : {}), ...(restoring ? { kept } : {}) })
})

app.delete('/:id', async (c) => {
  const user = c.get('user')
  const tier = getActionTier(user, 'products', 'delete')
  if (tier === 'none') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const id = Number(c.req.param('id'))
  if (!Number.isSafeInteger(id) || id <= 0) return c.json({ success: false, code: 'invalid_product_id', error: 'A valid product id is required.' }, 400)
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const allowed = new Set(['reason', 'expectedUpdatedAt', 'expected_updated_at', 'client_request_id'])
  if (Object.keys(body).some((key) => !allowed.has(key))) {
    return c.json({ success: false, code: 'invalid_remove_request', error: 'The product removal request contains unsupported fields.' }, 400)
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
  if (!reason || reason.length > 500) return c.json({ success: false, code: 'invalid_remove_reason', error: 'A reason of 1-500 characters is required.' }, 400)
  const suppliedRequestId = typeof body.client_request_id === 'string' ? body.client_request_id.trim() : ''
  if (suppliedRequestId && !/^[A-Za-z0-9_-]{8,120}$/.test(suppliedRequestId)) {
    return c.json({ success: false, code: 'invalid_client_request_id', error: 'A stable client_request_id is invalid.' }, 400)
  }
  const requestId = suppliedRequestId || `legacy-remove-${id}-${crypto.randomUUID()}`
  const db = getDb(c.env)
  const existingOperation = suppliedRequestId ? await db.prepare(`SELECT * FROM product_remove_operations
    WHERE actor_id=@actor AND source='direct' AND request_id=@request`).get<ProductRemoveOperationRow>({ actor: user.id, request: requestId }) : null
  if (existingOperation) {
    if (Number(existingOperation.product_id) !== id || existingOperation.reason !== reason) {
      return c.json({ success: false, code: 'idempotency_conflict', error: 'client_request_id was already used for a different product removal.' }, 409)
    }
    if (existingOperation.status === 'approval_pending') {
      return c.json({ success: true, pending: true, pendingActionId: existingOperation.pending_action_id,
        operation_id: existingOperation.operation_id, status: existingOperation.status, generation: Number(existingOperation.generation) }, 202)
    }
    if (existingOperation.status === 'undo_ready') {
      let response: Record<string, unknown> = {}
      try { response = existingOperation.response_json ? JSON.parse(existingOperation.response_json) : {} } catch { response = {} }
      return c.json({ success: true, ...response, replayed: true })
    }
    return c.json({ success: false, code: existingOperation.status === 'reversed' ? 'remove_reversed' : 'remove_state_conflict',
      error: 'This product removal request is not available for another forward apply.' }, 409)
  }
  let plan
  try {
    plan = await prepareProductRemovePlan(db, id, reason)
    assertUpdatedAtMatch('product', plan.product, getExpectedUpdatedAt(body))
  } catch (error) {
    const stockError = productStockGuardError(error)
    if (stockError) return c.json({ success: false, code: stockError.code, error: stockError.message }, 409)
    if (error instanceof WriteConflictError) {
      const conflict = writeConflictResponse(error); return c.json(conflict.body, conflict.status)
    }
    if (error instanceof ProductRemoveError) {
      if (!suppliedRequestId && error.code === 'product_not_removable') {
        return c.json({ success: true, changes: 0, already_removed: true })
      }
      return c.json({ success: false, code: error.code, error: error.message }, error.status)
    }
    throw error
  }
  const planDigest = await productRemovePlanDigest(plan)
  const operationId = crypto.randomUUID()
  if (tier === 'review') {
    try { await db.batch(productRemoveQueueStatements({ plan, operationId, requestId, user, planDigest })) }
    catch (error) {
    const stockError = productStockGuardError(error)
    if (stockError) return c.json({ success: false, code: stockError.code, error: stockError.message }, 409)
      const replay = suppliedRequestId ? await db.prepare(`SELECT * FROM product_remove_operations
        WHERE actor_id=@actor AND source='direct' AND request_id=@request`).get<ProductRemoveOperationRow>({ actor: user.id, request: requestId }) : null
      if (replay?.status === 'approval_pending' && replay.product_id === id && replay.reason === reason) {
        return c.json({ success: true, pending: true, pendingActionId: replay.pending_action_id,
          operation_id: replay.operation_id, status: replay.status, generation: Number(replay.generation) }, 202)
      }
      return c.json({ success: false, code: 'review_state_conflict', error: 'The product changed before the removal request was queued.' }, 409)
    }
    await announceQueuedProductRemoval(c.env, user, id)
    const queued = await db.prepare('SELECT pending_action_id FROM product_remove_operations WHERE operation_id=@operation')
      .get<{ pending_action_id: number }>({ operation: operationId })
    return c.json({ success: true, pending: true, pendingActionId: Number(queued?.pending_action_id),
      operation_id: operationId, status: 'approval_pending', generation: 0 }, 202)
  }
  const transitionStamp = new Date().toISOString()
  try {
    await executeStockTransaction(db, productRemoveApplyStatements({ plan, operationId, source: 'direct', requestId, user, transitionStamp, planDigest }), 'retry')
  } catch (error) {
    const stockError = productStockGuardError(error)
    if (stockError) return c.json({ success: false, code: stockError.code, error: stockError.message }, 409)
    const replay = await db.prepare(`SELECT * FROM product_remove_operations WHERE actor_id=@actor AND source='direct' AND request_id=@request`)
      .get<ProductRemoveOperationRow>({ actor: user.id, request: requestId })
    if (replay?.status === 'undo_ready' && replay.product_id === id && replay.reason === reason) {
      let response: Record<string, unknown> = {}
      try { response = replay.response_json ? JSON.parse(replay.response_json) : {} } catch { response = {} }
      // The removal committed and its acknowledgement was lost: nothing announced it yet.
      await bumpVersion(c.env, 'products')
      return c.json({ success: true, ...response, replayed: true })
    }
    return c.json({ success: false, code: 'review_state_conflict', error: 'The product changed before the removal committed.' }, 409)
  }
  const committed = await db.prepare(`SELECT operation_id,product_id,status,action_history_id,generation,response_json
    FROM product_remove_operations WHERE operation_id=@operation`).get<ProductRemoveOperationRow>({ operation: operationId })
  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'delete', id }))
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'update' }))
  return c.json({ success: true, changes: 1, operation_id: operationId, product_id: id, status: committed?.status || 'undo_ready',
    action_history_id: committed?.action_history_id ?? null, generation: Number(committed?.generation || 0) })
})

// A bulk-delete job removes exactly what DELETE /:id removes, so the role needs that action's grant as well as
// Bulk delete. The route used to read bulk_delete alone: a role with Delete switched off and Bulk delete left on
// (the editor offered that combination) got a 202 and the job deleted the products the single route refuses
// (PERM-UI review E1, 4 Nov 2026). The role editor's bulk_delete row `requires` products:delete, so the two agree.
// Create and cancel share this one answer; a Review caller still gets 'review' (bulk_delete is Refused, never queued).
function productBulkDeleteTier(user: SessionUser): PermissionTier {
  const tier = getActionTier(user, 'products', 'bulk_delete')
  return getActionTier(user, 'products', 'delete') === 'none' ? 'none' : tier
}

// POST /api/products/bulk-delete-jobs -- the 10k+-safe path. Products.tsx's
// bulk-delete flow (runBulkDeleteConfirmed) uses this instead of calling
// DELETE /:id once per selected row once the selection is large enough
// that doing so would mean thousands of individual round trips; see
// lib/bulkDeleteEngine.ts's header for the full reasoning. Small
// selections still go through the per-id path above, unchanged -- it
// gives per-item undo/redo, which a queued job (deliberately fire-and-poll,
// not request/response) doesn't fit as naturally.
//
// Same permission rule as single delete, checked once here instead of
// implicitly once per row: 'none' is rejected outright. 'review' tier is
// rejected too, deliberately, rather than half-supported -- queuing one
// review action per id would defeat the entire point of batching, and
// queuing a single review action for the whole batch would need
// reviewQueue.ts's approval-apply path to understand a new 'bulk_delete'
// action type, which it doesn't yet. A review-tier user gets a clear
// error telling them why, not a silently-wrong partial behavior.
app.post('/bulk-delete-jobs', async (c) => {
  const user = c.get('user')
  const tier = productBulkDeleteTier(user)
  if (tier === 'none') return c.json({ error: 'You do not have permission to perform this action' }, 403)
  if (tier === 'review') {
    return c.json({ error: 'Bulk delete requires Full access for Products. Ask an admin, or delete a smaller selection through the normal review flow.' }, 403)
  }

  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const reason = body.reason != null ? String(body.reason).trim() || null : null
  if (!reason) return c.json({ error: 'A reason is required to delete products' }, 400)

  const rawIds = Array.isArray(body.ids) ? body.ids : []
  // 50,000 is a generous ceiling, not a tuned limit -- comfortably above
  // "10k+" while still keeping ids_json (see migration 0036) at a size
  // that's obviously fine for a D1 TEXT column (a few hundred KB at most).
  // Raise it later if a real use case needs more; there's no other reason
  // this number is what it is.
  if (!rawIds.length) return c.json({ error: 'No products selected' }, 400)
  if (rawIds.length > 50000) return c.json({ error: 'Select 50,000 or fewer products per bulk delete' }, 400)

  try {
    const { jobId, totalCount } = await createBulkDeleteJob(c.env, 'products', rawIds as number[], reason, { id: user?.id ?? null, name: actorSnapshot(user) })
    return c.json({ success: true, jobId, totalCount }, 202)
  } catch (error) {
    if (isImportMaintenanceFenceError(error)) return c.json({ code: error.code, error: error.message }, 503)
    if (error instanceof Error && 'code' in error && error.code === 'bulk_delete_queue_unavailable') {
      return c.json({ code: error.code, error: error.message }, 503)
    }
    return c.json({ error: error instanceof Error ? error.message : 'Failed to start bulk delete' }, 400)
  }
})

// GET /api/products/bulk-delete-jobs/:id -- polled by the frontend while a
// job is in flight (see BulkDeleteJobProgress in Products.tsx). Cheap: one
// row read, no join, so polling every second or two is fine.
app.get('/bulk-delete-jobs/:id', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'view') === 'none') return c.json({ error: 'You do not have permission to perform this action' }, 403)
  await reapStalledBulkDeleteJobs(c.env)
  const job = await getBulkDeleteJob(c.env, c.req.param('id'))
  if (!job) return c.json({ error: 'Bulk delete job not found' }, 404)
  return c.json({
    success: true,
    job: {
      id: job.id,
      status: job.status,
      totalCount: job.total_count,
      processedCount: job.processed_count,
      failedCount: job.failed_count,
      lastError: job.last_error ?? null,
    },
  })
})

// POST /api/products/bulk-delete-jobs/:id/cancel -- sets cancel_requested;
// the queue consumer checks it once per chunk (see runBulkDeleteJob), so
// this takes effect within one chunk's worth of rows (up to
// BULK_DELETE_CHUNK_SIZE), not instantly and not only at the very end.
// Whatever's already committed at that point stays deleted -- same
// "partial progress is kept, not rolled back" behavior as import job
// cancellation.
app.post('/bulk-delete-jobs/:id/cancel', async (c) => {
  const user = c.get('user')
  if (productBulkDeleteTier(user) !== 'full') return c.json({ error: 'You do not have permission to perform this action' }, 403)
  try {
    await (await getImportFencedDb(c.env)).prepare(`UPDATE bulk_delete_jobs SET cancel_requested = 1, updated_at = CURRENT_TIMESTAMP WHERE id = @id AND status IN ('pending', 'processing')`).run({ id: c.req.param('id') })
  } catch (error) {
    if (isImportMaintenanceFenceError(error)) return c.json({ code: error.code, error: error.message }, 503)
    throw error
  }
  return c.json({ success: true })
})

app.post('/variant', async (c) => {
  const user = c.get('user')
  // Add variant creates a product row. The old check read the section grant alone, so a
  // role with Products Full and "Add variant" switched off (the Employee default, owner
  // 5 Oct 2026) could still create products here; the action tier honours the override
  // and is identical to the section grant when no override exists.
  if (getActionTier(user, 'products', 'variant') !== 'full' || getActionTier(user, 'products', 'add') !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const statusRefusal = productStatusInputRefusal(c, body)
  if (statusRefusal) return statusRefusal
  if (hasCatalogCostWrite(body, user)) {
    return c.json({ error: 'Setting catalog costs needs Edit product costs.', code: 'product_cost_edit_required' }, 403)
  }
  const invalidDiscount = normalizeProductDiscountBody(body) || productDiscountWindowRefusal(null, body)
  if (invalidDiscount) return c.json(invalidDiscount, 400)
  try { await prepareProductMoneyWrite(c.env, body, null) } catch (error) {
    if (error instanceof ProductMoneyWriteError) return c.json({ error: error.message, code: error.code }, error.status as 400 | 409)
    throw error
  }
  // Owner, 6 Oct 2026: a discount on a NEW product is a price too; a role without the price action creates it with none.
  if (getActionTier(user, 'products', 'price') === 'none' && productDiscountChanged(null, body)) return c.json(PRODUCT_DISCOUNT_PRICE_REFUSAL, 403)
  const name = String(body.name || '').trim()
  if (!name) return c.json({ error: 'Product name is required' }, 400)
  await copyUnseenSupplier(body, user, name, (id) => getDb(c.env).prepare('SELECT name, supplier FROM products WHERE id = @id').get<{ name: string; supplier: string | null }>({ id }))
  try {
    await resolveProductImageFields(getDb(c.env), body)
  } catch (error) {
    if (error instanceof ProductImageAssetError) return c.json({ error: error.message, code: error.code }, 409)
    throw error
  }
  const changesImages = productImageFieldsChanged({ image_path: body.image_path })
  if (imagePermissionDenied(user, changesImages)) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  if (!changesImages) omitUnchangedProductImageFields(body)
  const stockRefusal = openingStockRefusal(user, body)
  if (stockRefusal) return c.json(stockRefusal.body, stockRefusal.status)
  let created
  try { created = await createProductWithInitialStock(c.env, body, { name, is_active: 1 }, imageLimitForUser(user), undefined, () => branchRedirectTarget(c), undefined, { id: actorId(user), name: actorSnapshot(user) }, !canEditAcquisitionCosts(user)) } catch (error) {
    const response = productCreateErrorResponse(error)
    if (response) return c.json(response.body, response.status)
    throw error
  }
  const { item, id } = created
  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'create', id }))
  return c.json(normalProductWriteResponse({ item, id, success: true }))
})

// POST /api/products/merge-duplicates -- retroactive cleanup for products
// that were already imported as separate rows when they're really the same
// item, differing only in which branch's branch_stock they ended up with
// (see findDuplicateProductGroups' comment for the full "why this exists").
// Import-time de-duplication (classifyProducts) only ever compares an
// incoming batch against itself/the existing catalog going forward -- it
// never retroactively reconciled duplicates already sitting in the
// catalog from before that matching existed, or from two separate import
// runs (e.g. one file per branch) that never saw each other's rows. This
// walks the whole active catalog once, groups by the same identity rule
// transfers already self-heal with (findIdentityMatch/-es -- name_key +
// cost + barcode; selling price is mergeable), and for every group folds every
// duplicate's branch_stock into the lowest-id ("canonical") row, then
// deactivates the duplicate (soft delete, same as DELETE /:id, so old
// sales/movement rows that still reference its id stay valid).
//
// "Tag it": every merge writes two durable, visible records rather than
// silently disappearing a row -- an `inventory_movements` entry per
// non-zero branch actually moved (shows up in that branch's real stock
// history, reason names the absorbed product by name and id) and an
// `audit` log entry per merged product (action 'merge_duplicate'). No
// schema change needed for this.
// GET /api/products/merge-duplicates/preview -- read-only dry run for the
// endpoint below. MergeDuplicatesReviewModal.tsx used to be unable to show
// which products would actually merge (see progress.md part 91's "Merge-
// duplicates info tool" item) because findDuplicateProductGroups' result
// only ever got computed inside the same request that also acted on it.
// This route reuses that exact function -- same identity rule, same
// canonical-pick order -- but only reads (branch_stock/product_batches
// counts for context), never writes anything, so it's safe to call as
// often as the modal wants (e.g. every time it opens) with zero side
// effects. Kept as a separate route rather than a `dryRun` query param on
// POST /merge-duplicates so this can be a plain GET (cacheable by the
// browser/proxy layer, no CSRF-adjacent concerns a mutating POST has) and
// so the two handlers' very different jobs -- "tell me" vs. "do it" --
// stay easy to reason about independently.
// ---------------------------------------------------------------------------
// Wire library images to products by filename
// ---------------------------------------------------------------------------
// The import path has always been able to match uploaded photos to rows by
// filename. Nothing could do the same for images ALREADY in the Library --
// so a photo uploaded outside an import, or one whose import matched nothing
// at the time, could only be attached by opening each product and picking it
// by hand. For a catalog this size that is not a real option.
//
// Same matcher the import uses (lib/importImageMatch.ts), so "Coca Cola.jpg",
// "Coca Cola_1.jpg", "coca_cola-2.png" and "Coca Cola (3).jpg" all resolve to
// the same product here exactly as they do there. One rule, one
// implementation.
//
// Split into preview and apply on purpose. Attaching photos to thousands of
// products is not something to trigger from a menu and discover afterwards --
// the preview is what makes it reviewable, and it is the same reason import
// image wiring became an explicit action rather than an automatic one.

/** Products that could receive an image, and the library images available. */
async function loadWireImageInputs(env: Env) {
  const db = getDb(env)
  const [products, images, galleryRows] = await Promise.all([
    db.prepare(`
      SELECT id, name, image_path FROM products
      WHERE is_active = 1 AND trim(COALESCE(name, '')) <> ''
    `).all<{ id: number; name: string; image_path: string | null }>(),
    db.prepare(`
      SELECT id, original_name, public_path FROM file_assets
      WHERE COALESCE(media_type, 'image') = 'image'
      ORDER BY id ASC
    `).all<{ id: number; original_name: string; public_path: string }>(),
    // The gallery is read too, so "already wired" means the WHOLE set of
    // photos already matches, not just the cover. Without this a product
    // whose cover happened to be right would be reported as needing no
    // change while its second and third photos were still missing.
    db.prepare(`
      SELECT product_id, image_path FROM product_images
      ORDER BY product_id ASC, sort_order ASC, id ASC
    `).all<{ product_id: number; image_path: string }>(),
  ])
  const galleryByProduct = new Map<number, string[]>()
  for (const row of galleryRows) {
    const list = galleryByProduct.get(row.product_id)
    if (list) list.push(row.image_path)
    else galleryByProduct.set(row.product_id, [row.image_path])
  }
  return { db, products, images, galleryByProduct }
}

/**
 * The `_1` / `_2` / `_3` suffix decides a photo's position, so "Rose
 * Serum_2.jpg" is the second image whichever order the library happens to
 * return it in. Anything without a suffix sorts first.
 *
 * Mirrors the suffix rule matchLibraryImagesStrict uses to decide that a
 * trailing number IS an index rather than part of the name (see its
 * MAX_IMAGES_PER_PRODUCT check -- "Chanel No 5" keeps its 5).
 */
function imagePositionFromName(originalName: string): number {
  const match = String(originalName || '').replace(/\.[^.]+$/, '').match(/[_\-\s](\d+)$/)
  if (!match) return 0
  const position = Number(match[1])
  return position >= 1 && position <= MAX_IMAGES_PER_PRODUCT ? position : 0
}

/** One product's proposed photo set, in the order it would be stored. */
type WireImageChange = {
  productId: number
  productName: string
  imageIds: number[]
  imageNames: string[]
  imagePaths: string[]
  currentImagePath: string | null
  currentGallery: string[]
  replaces: boolean
}

app.post('/wire-images/preview', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'image') !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const { products, images, galleryByProduct } = await loadWireImageInputs(c.env)
  // STRICT, not the import's matcher. That one has a fuzzy fallback, which is
  // right when an operator is reviewing a few hundred rows they just uploaded
  // and a near-miss is a useful suggestion. It is wrong here: this runs
  // across the whole catalog, and a fuzzy hit at that scale silently attaches
  // the wrong photo to a real product. Exact name, or name + _1.._3, only.
  const result = matchLibraryImagesStrict(
    images.map((image) => ({ id: image.id, originalName: image.original_name, relativePath: image.original_name, publicPath: image.public_path })),
    products.map((product) => ({ id: product.id, name: product.name })),
  )

  const productById = new Map(products.map((product) => [product.id, product]))
  const imageById = new Map(images.map((image) => [image.id, image]))

  // Grouped PER PRODUCT, not per image. The matcher deliberately returns up
  // to MAX_IMAGES_PER_PRODUCT images for one product (that is what the
  // `_1`/`_2`/`_3` suffixes are for), and treating each as its own change
  // meant three UPDATEs to the same `image_path` column where the last one
  // silently won and the other two photos were dropped on the floor -- with
  // the gallery table never written at all.
  const pending = new Map<number, WireImageChange>()
  for (const entry of result.matched) {
    const image = imageById.get(Number(entry.image.id))
    const product = productById.get(Number(entry.productId))
    if (!image || !product) continue
    const change = pending.get(product.id) || {
      productId: product.id,
      productName: product.name,
      imageIds: [],
      imageNames: [],
      imagePaths: [],
      currentImagePath: product.image_path,
      currentGallery: galleryByProduct.get(product.id) || [],
      replaces: false,
    }
    change.imageIds.push(image.id)
    change.imageNames.push(image.original_name)
    change.imagePaths.push(image.public_path)
    pending.set(product.id, change)
  }

  const changes: WireImageChange[] = []
  for (const change of pending.values()) {
    // Sort by suffix so the cover is the photo actually named `_1`.
    const order = change.imageNames
      .map((name, index) => ({ index, position: imagePositionFromName(name) }))
      .sort((a, b) => a.position - b.position || a.index - b.index)
    change.imageIds = order.map((slot) => change.imageIds[slot.index])
    change.imageNames = order.map((slot) => change.imageNames[slot.index])
    change.imagePaths = order.map((slot) => change.imagePaths[slot.index])

    // Only rows that would actually CHANGE. A product already showing exactly
    // these photos, in this order, is not a pending action, and listing it
    // would bury the ones that are.
    const galleryUnchanged = change.currentGallery.length === change.imagePaths.length
      && change.currentGallery.every((path, index) => path === change.imagePaths[index])
    if (galleryUnchanged && change.currentImagePath === change.imagePaths[0]) continue

    change.replaces = !!change.currentImagePath || change.currentGallery.length > 0
    changes.push(change)
  }
  changes.sort((a, b) => a.productName.localeCompare(b.productName))

  return c.json({
    success: true,
    changes,
    counts: {
      libraryImages: images.length,
      matched: result.matched.length,
      unmatched: result.unmatched.length,
      ambiguous: result.ambiguous.length,
      wouldChange: changes.length,
      wouldReplace: changes.filter((change) => change.replaces).length,
    },
    unmatched: result.unmatched.slice(0, 50).map((image) => image.originalName),
    // Reported separately from unmatched: a filename that resolves to more
    // than one product is not a miss, it is a grouping question the operator
    // has to settle. Picking one arbitrarily would attach it to the wrong row.
    ambiguous: result.ambiguous.slice(0, 50).map((image) => image.originalName),
  })
})

// What each product showed before a bulk image write. The preview's
// currentImagePath/currentGallery live only in the client's response, so this
// read is the one server-side record of a photo the write replaces.
async function loadWireImagePreviousState(db: ReturnType<typeof getDb>, productIds: number[]) {
  const covers = new Map<number, string | null>()
  const galleries = new Map<number, string[]>()
  for (const chunk of chunkForBinding([...new Set(productIds)])) {
    const { sql, params } = buildInClause('id', chunk)
    const products = await db.prepare(`SELECT id, image_path FROM products WHERE id IN (${sql})`)
      .all<{ id: number; image_path: string | null }>(params)
    for (const row of products) covers.set(Number(row.id), row.image_path ?? null)
    const images = await db.prepare(`SELECT product_id, image_path FROM product_images WHERE product_id IN (${sql}) ORDER BY product_id ASC, sort_order ASC, id ASC`)
      .all<{ product_id: number; image_path: string }>(params)
    for (const row of images) {
      const list = galleries.get(Number(row.product_id))
      if (list) list.push(row.image_path)
      else galleries.set(Number(row.product_id), [row.image_path])
    }
  }
  return { covers, galleries }
}

/** `product:photo` for every photo these products had before a run of the last day, from the runs' own history lines. */
async function photosBeforeRecentRuns(db: ReturnType<typeof getDb>, productIds: number[]): Promise<Set<string>> {
  if (!productIds.length) return new Set()
  const rows = await db.prepare(`SELECT DISTINCT json_extract(product.value, '$.id') AS id, photo.value AS path
      FROM audit_logs line, json_each(line.details, '$.products') product, json_each(product.value, '$.previousGallery') photo
      WHERE line.action = 'wire_images' AND line.created_at >= datetime('now', '-1 day')
        AND json_extract(product.value, '$.id') IN (SELECT value FROM json_each(@ids))`)
    .all<{ id: number; path: string }>({ ids: JSON.stringify(productIds) })
  return new Set(rows.map((row) => `${row.id}:${row.path}`))
}

// One row per WIRE_IMAGES_AUDIT_CHUNK products, sharing an operation id: a
// whole-catalog wire in one row can pass D1's row-size limit, and audit()
// swallows that failure, so an unbounded row would leave no trail at all.
const WIRE_IMAGES_AUDIT_CHUNK = 100

async function auditWireImages(
  env: Env,
  user: SessionUser | null,
  applied: Array<{ productId: number; imagePaths: string[] }>,
  previous: Awaited<ReturnType<typeof loadWireImagePreviousState>>,
) {
  const operation = crypto.randomUUID()
  const parts = Math.ceil(applied.length / WIRE_IMAGES_AUDIT_CHUNK)
  for (let part = 0; part < parts; part += 1) {
    const slice = applied.slice(part * WIRE_IMAGES_AUDIT_CHUNK, (part + 1) * WIRE_IMAGES_AUDIT_CHUNK)
    await audit(env, user?.id ?? null, actorSnapshot(user), 'wire_images', 'product', null, {
      scope: 'selection',
      productCount: applied.length,
      operation,
      part: part + 1,
      parts,
      products: slice.map((entry) => ({
        id: entry.productId,
        previousImagePath: previous.covers.get(entry.productId) ?? null,
        previousGallery: previous.galleries.get(entry.productId) ?? [],
        imagePaths: entry.imagePaths,
      })),
    })
  }
}

app.post('/wire-images', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'image') !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  // The client sends back the exact pairs it showed. Re-matching here would
  // risk applying something the reviewer never saw, if the library changed
  // between preview and confirm.
  const pairs = Array.isArray(body.changes) ? body.changes : []
  if (!pairs.length) return c.json({ success: true, updated: 0 })

  const db = getDb(c.env)
  const applied = pairs
    .map((raw) => {
      const pair = raw as { productId?: unknown; imagePaths?: unknown; imagePath?: unknown }
      const productId = Number(pair?.productId)
      if (!Number.isFinite(productId) || productId <= 0) return null
      // `imagePath` (singular) is what the first version of this endpoint
      // accepted. Still honoured so an older client, or a retried request
      // built before this deploy, wires the cover rather than failing.
      const rawPaths = Array.isArray(pair?.imagePaths)
        ? pair.imagePaths
        : pair?.imagePath != null ? [pair.imagePath] : []
      const imagePaths = sanitizeMediaList(rawPaths).slice(0, ADMIN_MAX_IMAGES_PER_PRODUCT)
      if (!imagePaths.length) return null
      return { productId, imagePaths }
    })
    .filter((entry): entry is { productId: number; imagePaths: string[] } => entry !== null)

  if (!applied.length) return c.json({ success: true, updated: 0 })

  // A run gives a product at most three. Its Undo gives back what was there, and an administrator may have put five.
  const more = applied.filter((entry) => entry.imagePaths.length > MAX_IMAGES_PER_PRODUCT)
  const had = await photosBeforeRecentRuns(db, more.map((entry) => entry.productId))
  for (const entry of more) {
    if (!entry.imagePaths.slice(MAX_IMAGES_PER_PRODUCT).every((path) => had.has(`${entry.productId}:${path}`))) entry.imagePaths = entry.imagePaths.slice(0, MAX_IMAGES_PER_PRODUCT)
  }

  const previous = await loadWireImagePreviousState(db, applied.map((entry) => entry.productId))

  // Cover column and gallery table both, through the same
  // syncProductImageGallery every other product write uses -- the gallery is
  // what the Products page, the edit form and the public portal all read, so
  // writing only `image_path` here left the photos invisible everywhere but
  // the row thumbnail.
  for (const entry of applied) {
    await db.batch([{
      sql: `UPDATE products SET image_path = @imagePath, updated_at = CURRENT_TIMESTAMP WHERE id = @id AND is_active = 1`,
      params: { id: entry.productId, imagePath: entry.imagePaths[0] },
    }])
    await syncProductImageGallery(c.env, entry.productId, entry.imagePaths, ADMIN_MAX_IMAGES_PER_PRODUCT)
  }
  await auditWireImages(c.env, user, applied, previous)
  await bumpVersion(c.env, 'products')
  return c.json({ success: true, updated: applied.length, imagesAttached: applied.reduce((sum, entry) => sum + entry.imagePaths.length, 0) })
})

// ---------------------------------------------------------------------------
// Unwire: detach photos from products WITHOUT deleting the files
// ---------------------------------------------------------------------------
// The counterpart to wiring, and the reason it is needed: wiring is applied
// across the whole catalog at once, so getting it wrong has to be reversible
// in one action too. Undoing it by hand, product by product, is not a real
// option at this scale.
//
// This clears the link only. Every file stays in the Library, so re-running
// the wire preview after fixing the filenames finds them all again. Deleting
// the files is a separate, explicit action on the Library page -- keeping
// those apart is what makes this one safe to use.
app.post('/unwire-images', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'image') !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const rawIds = Array.isArray(body.productIds) ? body.productIds : []
  const productIds = [...new Set(rawIds.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0))]
  // `all` has to be asked for explicitly. An empty id list must never mean
  // "everything" -- that is one dropped array away from clearing the whole
  // catalog's photos.
  const clearAll = body.all === true
  if (!clearAll && !productIds.length) {
    return c.json({ success: false, error: 'No products selected. Pass productIds, or all: true to detach every product image.' }, 400)
  }

  const db = getDb(c.env)
  let cleared = 0
  if (clearAll) {
    const result = await db.prepare(
      `UPDATE products SET image_path = NULL, updated_at = CURRENT_TIMESTAMP WHERE is_active = 1 AND image_path IS NOT NULL`,
    ).run()
    cleared = Number(result.changes || 0)
    await db.prepare(`DELETE FROM product_images`).run()
  } else {
    for (const chunk of chunkForBinding(productIds)) {
      const { sql, params } = buildInClause('id', chunk)
      const result = await db.prepare(
        `UPDATE products SET image_path = NULL, updated_at = CURRENT_TIMESTAMP WHERE id IN (${sql}) AND is_active = 1`,
      ).run(params)
      cleared += Number(result.changes || 0)
      await db.prepare(`DELETE FROM product_images WHERE product_id IN (${sql})`).run(params)
    }
  }

  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'unwire_images', 'product', null, {
    scope: clearAll ? 'all' : 'selection',
    productCount: clearAll ? cleared : productIds.length,
  })
  await bumpVersion(c.env, 'products')
  return c.json({ success: true, cleared })
})

// What the row about to be discarded still holds, per branch and per lot.
// Read BEFORE any decision so the reviewer sees the actual numbers -- "3 pcs in
// Shop across 2 lots" -- rather than agreeing to something described in the
// abstract, and read again server-side so the guard below cannot be talked out
// of firing by a stale client.
export type MergeStockImpact = {
  productId: number
  totalQuantity: number
  lotCount: number
  branches: Array<{ branchId: number; branchName: string | null; quantity: number; lotCount: number }>
}

export async function readMergeStockImpact(
  db: ReturnType<typeof getDb>,
  productId: number,
  branchNameById: Map<number, string>,
): Promise<MergeStockImpact> {
  const [stockRows, lotRows] = await Promise.all([
    db.prepare('SELECT branch_id, quantity FROM branch_stock WHERE product_id = @id')
      .all<{ branch_id: number; quantity: number }>({ id: productId }),
    db.prepare(`SELECT bbs.branch_id AS branch_id, COUNT(*) AS lots
                FROM branch_batch_stock bbs
                JOIN product_batches pb ON pb.id = bbs.batch_id
                WHERE pb.variant_product_id = @id AND bbs.quantity != 0
                GROUP BY bbs.branch_id`)
      .all<{ branch_id: number; lots: number }>({ id: productId }),
  ])
  const lotsByBranch = new Map<number, number>(lotRows.map((r) => [Number(r.branch_id), Number(r.lots) || 0]))
  const branchIds = new Set<number>([...stockRows.map((r) => Number(r.branch_id)), ...lotsByBranch.keys()])
  const qtyByBranch = new Map<number, number>(stockRows.map((r) => [Number(r.branch_id), Number(r.quantity) || 0]))
  const branches = [...branchIds]
    .map((branchId) => ({
      branchId,
      branchName: branchNameById.get(branchId) ?? null,
      quantity: qtyByBranch.get(branchId) || 0,
      lotCount: lotsByBranch.get(branchId) || 0,
    }))
    // A branch with neither stock nor a live lot is not worth a dialog row.
    .filter((b) => b.quantity !== 0 || b.lotCount > 0)
    .sort((a, b) => a.branchId - b.branchId)
  return {
    productId,
    totalQuantity: branches.reduce((sum, b) => sum + b.quantity, 0),
    lotCount: branches.reduce((sum, b) => sum + b.lotCount, 0),
    branches,
  }
}

// The OTHER thing a merge silently changes: foldDuplicateProductInto carries
// the HIGHER of the two rows' selling and WHOLESALE prices onto the keeper
// (resolveMergedPricing), so resolving a twin pair can quietly raise the price
// the shop rings up. That is a defensible rule -- it is not a defensible
// surprise, so the reviewer is shown it before they confirm, and the audit
// entry records it after. Fields that do not move are not reported.
//
// This list named special_price_usd/khr until 2026-09-06. Migration 0111 moved
// the discounted tier to wholesale_price_* and ZEROED the old pair, so the
// preview was wrong twice over one constant: it SELECTed columns that are 0 on
// every row, and it reported over a list that could never contain a change.
// The fold had already been repointed at wholesale_* and moves it for real, so
// the one price change a merge can actually make was the one change the
// preview could never show -- and with no stock and equal selling prices, the
// client's confirm dialog was skipped entirely.
export type MergePricingChange = {
  before: Record<string, number>
  after: Record<string, number>
  changes: Array<{ field: string; from: number; to: number }>
}

export async function readMergePricingChange(
  db: ReturnType<typeof getDb>,
  keeperId: number,
  dupId: number,
): Promise<MergePricingChange> {
  const columns = MERGE_PRICE_FIELDS.join(', ')
  const [keeperRow, dupRow] = await Promise.all([
    db.prepare(`SELECT ${columns} FROM products WHERE id = @id`).get<Record<string, number | null>>({ id: keeperId }),
    db.prepare(`SELECT ${columns} FROM products WHERE id = @id`).get<Record<string, number | null>>({ id: dupId }),
  ])
  const economics = resolveProductMergeEconomics([keeperRow || {}, dupRow || {}])
  const before: Record<string, number> = {}
  const after: Record<string, number> = {}
  const changes: Array<{ field: string; from: number; to: number }> = []
  for (const field of MERGE_PRICE_FIELDS) {
    const from = Number(keeperRow?.[field]) || 0
    // Same fallback chain the fold writes, so the preview cannot promise a
    // price the fold would not actually set.
    const to = Number(economics.merged[field] ?? keeperRow?.[field] ?? 0) || 0
    before[field] = from
    after[field] = to
    if (roundMoney4(from) !== roundMoney4(to)) changes.push({ field, from, to })
  }
  return { before, after, changes }
}

// True when discarding this row would destroy or move something real, i.e. when
// the operator MUST be asked. Quantity is the deciding fact; a lot row that is
// live but empty carries nothing and is folded/deactivated either way.
export const mergeStockImpactNeedsChoice = (impact: MergeStockImpact): boolean =>
  impact.branches.some((b) => b.quantity !== 0)

// WHAT THE CLIENT ACTUALLY GATES ON, and what the server never used to send.
//
// useMergeStockChoice skips the confirm dialog entirely when there is no stock
// to move, no price to move, no identity difference and no cost to fill in.
// The last two read `preview.identity` -- a shape that existed only in the
// frontend's types. It was never returned, so both were structurally false and
// an N15 merge that rewrote the kept product's cost to a mean ran with no
// confirmation at all. Building it here is what makes that gate live.
export type MergeIdentityDiff = {
  same: boolean
  differs: Array<{ field: string; keeper: string; discarded: string }>
  costVerdict: CostVerdict
  costFill: Array<{ field: string; value: number }>
  // The cost the fold WILL write, computed with the same resolveMergedCostDetail
  // the fold calls, so a preview cannot promise a cost the fold would not set.
  // Before this the merge preview never mentioned cost at all -- neither the
  // pair preview nor the whole-catalog dry run -- and the only place the mean
  // appeared was inside the fold, i.e. after the point of no return.
  costBefore: Record<string, number | null>
  costAfter: Record<string, number | null>
  costOutliers: MergedCostOutlier[]
  numericIssues: ProductMergeNumericIssue[]
}

export async function readMergeIdentityDiff(
  db: ReturnType<typeof getDb>,
  keeperId: number,
  dupId: number,
): Promise<MergeIdentityDiff> {
  const columns = `id, name, barcode, ${[...MERGE_COST_FIELDS, ...MERGE_PRICE_FIELDS].join(', ')}`
  const [keeper, dup] = await Promise.all([
    db.prepare(`SELECT ${columns} FROM products WHERE id = @id`).get<Record<string, unknown>>({ id: keeperId }),
    db.prepare(`SELECT ${columns} FROM products WHERE id = @id`).get<Record<string, unknown>>({ id: dupId }),
  ])
  const differs: Array<{ field: string; keeper: string; discarded: string }> = []
  const nameDiffers = normalizeProductGroupName(keeper?.name) !== normalizeProductGroupName(dup?.name)
  if (nameDiffers) {
    differs.push({ field: 'name', keeper: String(keeper?.name ?? ''), discarded: String(dup?.name ?? '') })
  }
  // identityBarcodeKey, not the raw string: a leading zero is not a different
  // barcode, so it must not be reported to the reviewer as one.
  const barcodeKeysDiffer = identityBarcodeKey(keeper?.barcode) !== identityBarcodeKey(dup?.barcode)
  if (barcodeKeysDiffer) {
    differs.push({ field: 'barcode', keeper: String(keeper?.barcode ?? ''), discarded: String(dup?.barcode ?? '') })
  }
  // Sep 15 2026 wildcard ruling: an empty/word/broken barcode on either side
  // never blocks a merge on its own -- only two DIFFERENT REAL barcodes do.
  // This gate used to be the raw key comparison above (barcodeKeysDiffer),
  // which is why "Keep this" on the Products > Duplicates cluster card --
  // the actual write path behind every merge, including the ones the
  // wildcard-aware cluster sweep (productIdentity.ts) already groups
  // together -- kept refusing with "these products do not have the same
  // ... barcode" for exactly the pairs the ruling says ARE the same
  // product: the cluster list and the confirmation dialog were fixed for
  // the ruling, but the endpoint that actually performs the merge was not,
  // so the refusal the owner reported kept happening after the ruling
  // shipped. barcodeKeysDiffer above still records the raw difference for
  // the reviewer's before/after (it is informative, not a block); only a
  // genuine real-vs-real mismatch is disqualifying.
  const barcodeBlocks = barcodeKeysDiffer && !barcodeIdentityMatches(keeper?.barcode, dup?.barcode)
  const costVerdict = compareCosts(keeper || {}, dup || {})
  const costFill: Array<{ field: string; value: number }> = []
  const costBefore: Record<string, number | null> = {}
  const costAfter: Record<string, number | null> = {}
  const economics = resolveProductMergeEconomics([keeper || {}, dup || {}])
  for (const field of MERGE_COST_FIELDS) {
    const before = costOrNull(keeper?.[field])
    const after = costOrNull(economics.merged[field] ?? before)
    costBefore[field] = before
    costAfter[field] = after
    // The kept row has no cost of its own (unknown, or 0 which the mean does not weigh) and takes the discarded row's.
    // Not a difference -- but it changes what the kept product cost, so it is said out loud rather than done quietly.
    if (!before && after) costFill.push({ field, value: after })
  }
  return {
    same: !nameDiffers && !barcodeBlocks,
    differs,
    costVerdict,
    costFill,
    costBefore,
    costAfter,
    costOutliers: [],
    numericIssues: economics.issues,
  }
}

export const mergeNumericRefusal = (identity: MergeIdentityDiff): ProductMergeNumericIssue | null =>
  identity.numericIssues[0] ?? null

type ProductMergeImagePair = {
  keeper: { id: number; image_path?: string | null }
  discarded: { id: number; image_path?: string | null }
}

// The fold changes image state only when it removes gallery rows from the
// discarded product, or when an empty keeper adopts the discarded primary.
// Reading that exact plan before either merge endpoint writes lets an explicit
// products:image override govern image mutations without blocking a merge
// whose image fields remain untouched.
export async function productMergeChangesImages(
  db: ReturnType<typeof getDb>,
  pairs: ProductMergeImagePair[],
): Promise<boolean> {
  const discardedIds = [...new Set(pairs.map(({ discarded }) => discarded.id).filter((id) => Number.isFinite(id) && id > 0))]
  const galleryProductIds = new Set<number>()
  if (discardedIds.length) {
    const rows = await selectInChunks(discardedIds, 0, (chunk) => {
      const { sql, params } = buildInClause('imageProduct', chunk)
      return db.prepare(`SELECT DISTINCT product_id FROM product_images WHERE product_id IN (${sql})`)
        .all<{ product_id: number }>(params)
    })
    for (const row of rows) galleryProductIds.add(Number(row.product_id))
  }
  return pairs.some(({ keeper, discarded }) =>
    galleryProductIds.has(discarded.id)
    || (!String(keeper.image_path || '').trim() && Boolean(String(discarded.image_path || '').trim())))
}

const MERGE_LOT_REPOINT_CHUNK = 100

// The set-based fold of discarded lots into kept lots (one statement per kind, whatever the lot count). Each statement binds ONE JSON
// parameter, read with json_each, so it stays far below D1's 100 bindings and its expression depth is flat (no CASE or OR chains).
// Chunks keep each JSON parameter small (about 50 bytes per entry).
const MERGE_FOLD_CHUNK = 200
const MERGE_FOLD_STOCK_CHUNK = 400
type MergeFoldLot = { dup: number; target: number }
type MergeFoldStock = { target: number; branch: number; qty: number }
type MergeFoldLotMetadata = { id: number; cost: number | null; expiry: string | null }
/** Fixed statements per fold chunk: delete the lot stock, mark the source lots, and four re-points (sale allocations, return allocations, sale lines, return lines). */
const MERGE_FOLD_STATEMENTS_PER_CHUNK = 6

/** The exact statement count mergeFoldStatements() builds; the admission estimates call this so they cannot drift from the writer. */
export function mergeFoldStatementCount(foldedLots: number, stockEntries: number, keptLotsWritten: number): number {
  const chunks = (count: number, size: number) => Math.ceil(Math.max(0, count) / size)
  if (foldedLots <= 0) return 0
  return chunks(stockEntries, MERGE_FOLD_STOCK_CHUNK) + chunks(foldedLots, MERGE_FOLD_CHUNK) * MERGE_FOLD_STATEMENTS_PER_CHUNK + chunks(keptLotsWritten, MERGE_FOLD_CHUNK)
}

const FOLD_DUP_IDS_SQL = "SELECT CAST(json_extract(value, '$.dup') AS INTEGER) FROM json_each(@fold)"
const foldTargetOf = (column: string) => `(SELECT CAST(json_extract(f.value, '$.target') AS INTEGER) FROM json_each(@fold) f WHERE CAST(json_extract(f.value, '$.dup') AS INTEGER) = ${column})`

export function mergeFoldStatements(
  lots: readonly MergeFoldLot[],
  stock: readonly MergeFoldStock[],
  keptLots: readonly MergeFoldLotMetadata[],
): Array<{ sql: string; params: Record<string, unknown> }> {
  if (!lots.length) return []
  const statements: Array<{ sql: string; params: Record<string, unknown> }> = []
  // 1. The discarded lots' stock is added into the kept lots, in lot order (so a fractional quantity sums as the per-lot writes did).
  for (const part of chunkItems(stock, MERGE_FOLD_STOCK_CHUNK)) {
    statements.push({
      sql: `INSERT INTO branch_batch_stock (batch_id, branch_id, quantity)
            SELECT CAST(json_extract(value, '$.target') AS INTEGER), CAST(json_extract(value, '$.branch') AS INTEGER), json_extract(value, '$.qty') FROM json_each(@stock) WHERE true
            ON CONFLICT(batch_id, branch_id) DO UPDATE SET quantity = quantity + excluded.quantity, updated_at = CURRENT_TIMESTAMP`,
      params: { stock: JSON.stringify(part.map((row) => ({ target: row.target, branch: row.branch, qty: row.qty }))) },
    })
  }
  for (const part of chunkItems(lots, MERGE_FOLD_CHUNK)) {
    const params = { fold: JSON.stringify(part.map((row) => ({ dup: row.dup, target: row.target }))) }
    // 2. Their own stock is cleared, 3. they are deactivated and marked (the marker keeps their payable counted once).
    statements.push({ sql: `DELETE FROM branch_batch_stock WHERE batch_id IN (${FOLD_DUP_IDS_SQL})`, params })
    statements.push({ sql: `UPDATE product_batches SET is_active = 0, merge_deactivated_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id IN (${FOLD_DUP_IDS_SQL})`, params })
    // 4. Batch identity (in same batch, out same batch, return same batch): allocations and single-lot lines follow the stock to the kept lot.
    // Lines are selected by batch_id ALONE (exact: no assumption that a line carries its lot's product). sale_items and return_items are searched through the partial indexes of
    // migration 0315 (idx_sale_items_batch_id_partial, idx_return_items_batch_id_partial); without them each of these two statements is a full pass over its table.
    for (const table of ['sale_item_batch_allocations', 'return_item_batch_allocations', 'sale_items', 'return_items']) {
      statements.push({ sql: `UPDATE ${table} SET batch_id = ${foldTargetOf('batch_id')} WHERE batch_id IN (${FOLD_DUP_IDS_SQL})`, params })
    }
  }
  // 5. The kept lot carries the quantity-weighted cost ($0 or unknown left out, 4 places) and the earliest expiry across every lot added to it.
  for (const part of chunkItems(keptLots, MERGE_FOLD_CHUNK)) {
    const metaOf = (field: string) => `(SELECT json_extract(m.value, '$.${field}') FROM json_each(@kept) m WHERE CAST(json_extract(m.value, '$.id') AS INTEGER) = product_batches.id)`
    statements.push({
      sql: `UPDATE product_batches SET unit_cost_usd = ${metaOf('cost')}, expiry_date = ${metaOf('expiry')}, updated_at = CURRENT_TIMESTAMP
            WHERE id IN (SELECT CAST(json_extract(value, '$.id') AS INTEGER) FROM json_each(@kept))`,
      params: { kept: JSON.stringify(part.map((row) => ({ id: row.id, cost: row.cost, expiry: row.expiry }))) },
    })
  }
  return statements
}

const MERGE_BUDGET_ERROR = /merge_case_statement_budget_exceeded|merge_case_fingerprint_statement_budget_exceeded|merge_read_batch_statement_limit/
const MERGE_CONFLICT_RETRY_MESSAGE = 'Stock on one of these products changed while the merge was being saved. Nothing was saved. Try again.'
const MERGE_TOO_LARGE_MESSAGE = 'This product has too many linked stock or history rows for one safe merge and remains unchanged.'

// Definite refusals leave the fold untouched and use the existing coded 409s.
export function mergeFoldRefusal(error: unknown): { code: string; error: string; retryable?: true } | null {
  const stockError = productStockGuardError(error)
  if (stockError) return { code: stockError.code, error: stockError.message }
  const text = String(error)
  if (text.includes(MERGE_CONFLICT_RETRY)) return { code: MERGE_CONFLICT_RETRY, error: MERGE_CONFLICT_RETRY_MESSAGE, retryable: true }
  if (MERGE_BUDGET_ERROR.test(text)) return { code: 'merge_case_exceeds_safe_limit', error: MERGE_TOO_LARGE_MESSAGE }
  return null
}

function chunkItems<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size))
  return chunks
}

// Moves the listed lots onto the keeper, each with its own new batch number.
// A lot that holds stock is reactivated; an empty one keeps its state.
function repointLotsStatement(canonicalId: number, lots: ReadonlyArray<{ id: number; number: number; key?: string }>) {
  return {
    sql: `WITH moves AS (SELECT CAST(json_extract(value, '$.id') AS INTEGER) AS id, CAST(json_extract(value, '$.number') AS INTEGER) AS number, json_extract(value, '$.key') AS lot_key FROM json_each(@lots))
          UPDATE product_batches SET variant_product_id = @canonicalId,
            batch_number = (SELECT number FROM moves WHERE moves.id = product_batches.id),
            batch_key = COALESCE((SELECT lot_key FROM moves WHERE moves.id = product_batches.id), batch_key),
            is_active = CASE WHEN EXISTS (SELECT 1 FROM branch_batch_stock WHERE batch_id = product_batches.id AND quantity > 0)
                             THEN 1 ELSE is_active END,
            updated_at = CURRENT_TIMESTAMP
          WHERE id IN (SELECT id FROM moves)`,
    params: { canonicalId, lots: JSON.stringify(lots) },
  }
}

/** Atomic guard for an image-denied merge whose preflight found no image effect. */
export function productMergeNoImageEffectAssertion(keeperId: number, duplicateId: number) {
  return {
    sql: `SELECT CASE WHEN
      NOT EXISTS(SELECT 1 FROM product_images WHERE product_id = @duplicateId)
      AND NOT EXISTS(
        SELECT 1 FROM products keeper JOIN products duplicate
          ON keeper.id = @keeperId AND duplicate.id = @duplicateId
        WHERE COALESCE(keeper.image_path, '') = '' AND COALESCE(duplicate.image_path, '') != ''
      )
      THEN 1 ELSE json_extract('', '$') END AS merge_image_guard`,
    params: { keeperId, duplicateId },
  }
}

// The ledger line a WRITE-OFF leaves behind, and the fragment that finds it
// again afterwards. Both live here so the reason text and the id-capture query
// can never disagree: the "(#id) removed -- stock written off" middle is the
// stable part and everything around it is free prose.
const writeOffMarker = (dupId: number): string => `(#${dupId}) removed -- stock written off`
function writeOffReason(dup: { id: number; name: string | null }, mergeContext: string): string {
  return `Duplicate product "${dup.name}" ${writeOffMarker(dup.id)} instead of being merged -- ${mergeContext}`
}

// Same barcode by the exact text or by the leading-zero identity rule (which is
// a comparison only; spellings are never rewritten). Two empty barcodes match.
function sameBarcodeText(a: unknown, b: unknown): boolean {
  const x = String(a ?? '').trim()
  const y = String(b ?? '').trim()
  return x === y || (isRealBarcode(x) && isRealBarcode(y) && identityBarcodeKey(x) === identityBarcodeKey(y))
}

// The complete fold of ONE duplicate product into a keeper -- branch_stock
// summed per branch (with an inventory_movements record each), gallery +
// primary image carried over, product_batches re-pointed lot-by-lot (or
// folded into the keeper's same-key lot -- see the batch_key comment in the
// body), the duplicate soft-deactivated so old sales/movements referencing
// its id stay valid, and an audit entry written. Shared verbatim by the
// whole-catalog POST /merge-duplicates below and the one-pair
// POST /possible-duplicates/merge, so the two paths can never drift.
// Callers recompute the keeper's denormalized stock_quantity afterwards
// (once per group / once per pair) and bump caches.
//
// `stockDisposition` is the operator's answer to "the row you are discarding
// still holds stock -- what happens to it?", and there are exactly two answers:
//
//   'merge'     -- the default and the historical behaviour. Every lot moves
//                  onto the keeper KEEPING its lot code, batch number, branch
//                  and dates; a lot whose batch_key already exists on the
//                  keeper for the same branch has its quantities added into
//                  that one row rather than being duplicated.
//   'write_off' -- the lots are deactivated in place with their per-branch
//                  stock cleared, and the units leave the keeper's ledger as the
//                  loss the person named (`removal`: Broken or Lost, and a note),
//                  one row per received date at its own cost, so the ledger still
//                  adds up after the row is gone. Nothing lands on the keeper's shelf.
//
// There is no third, silent path: the review endpoint refuses to guess when a
// stocked row arrives without a choice (400 stock_choice_required).
export async function foldDuplicateProductInto(
  env: Env,
  db: ReturnType<typeof getDb>,
  user: SessionUser | null,
  canonical: { id: number; name: string | null },
  dup: { id: number; name: string | null; image_path?: string | null },
  branchNameById: Map<number, string>,
  mergeContext: string,
  stockDisposition: MergeStockDisposition = 'merge',
  economicsOverride?: ProductMergeEconomics,
  atomicHistory?: {
    operationId: string
    costAuthorityVersion?: 3
    costFallback?: MergeCostFallback
    costReviewRoot?: string
    costReviewGeneration?: number
    bulkClusterPlan?: ProductMergeClusterPlan
    resumedCluster?: boolean
    preStatements?: Array<{ sql: string; params?: Record<string, unknown> }>
    additionalStatements?: Array<{ sql: string; params?: Record<string, unknown> }>
    auditContext?: Record<string, unknown>
    snapshotContext?: Record<string, unknown>
    preparedSnapshot?: ProductMergeCaseSnapshot
    preparedDependentLotSnapshots?: Map<number, ProductMergeLotSnapshot>
    reviewedPlan?: ProductConflictActionFinalPlan
    reviewedRedo?: boolean
    reviewedMemberParentEffect?: { parentId: number; updatedAt: string }
    reviewedCatalogBefore?: MergeReversal['keeperCatalogBefore']
    groupGraphReversals?: MergeReversal[]
    groupCompletionStatements?: (reversal: MergeReversal, graph?: AtomicMergeGraphReceipt) => AtomicMergeStatement[]
  },
  // N1/N3 (owner, 23 Sep 2026): the Resolve grid's Keep merge. The kept
  // product's identity (name and barcode) stays, a name or barcode difference
  // is not a refusal (the route has already verified the pair is one current
  // system-detected cluster), and a permitted reviewer's chosen cost replaces
  // the averaged one. Stored in the reversal so a redo repeats it exactly.
  keeperChoice?: ProductMergeKeeperChoice,
  // What the person said about stock a 'write_off' removes. The routes ask for it; only a redo of a merge from before the choice existed comes without.
  removal?: MergeRemoval,
): Promise<{
  batchesMoved: number
  batchesFolded: number
  batchesWrittenOff: number
  imagesMoved: number
  quantityMoved: number
  quantityWrittenOff: number
  salesReparented: number
  movementsReparented: number
  // Empty on every ordinary fold. Non-empty when the two rows' costs were too
  // far apart to average and the higher was kept instead -- the one outcome of
  // a merge where the stored cost equals neither row's own previous figure, so
  // it is reported rather than applied silently.
  costOutliers: MergedCostOutlier[]
  returnsReparented: number
  reparentedSaleItemIds: number[]
  reparentedMovementIds: number[]
  operationId: string | null
  committed: boolean
  historyResolved: boolean
  actionHistoryId: number | null
  undoReady: boolean
  reversal: MergeReversal
}> {
  const writeOffStock = stockDisposition === 'write_off'
  // Transfer-aware merge (owner ruling 2026-09-15, verbatim: "transfer aware
  // merge"): a product that is one side of a committed branch transfer is no
  // longer refused outright. 0151's replay-provenance trigger family only
  // actually blocks two statements THIS fold can emit -- the duplicate's
  // is_active flip further down, and a non-colliding lot's variant_product_id
  // repoint -- and both are made to pass by rewriting the transfer's OWN
  // provenance onto the keeper first, inside this same atomic db.batch(),
  // exactly the technique migration 0168_transfer_aware_merge.sql uses for
  // the one production pair this was written for ("dior addict lip glow new
  // 075", ids 1616/7161: a transfer receipt whose destination branch had no
  // local row minted a second product identity to receive it). After the
  // rewrite, transfer_operation_members.source_product_id/destination_
  // product_id both read the keeper id -- a true statement: the merchandise,
  // now identified as the keeper, moved between those two branches.
  //
  // An undone transfer is rewritten the same way: its stock is back where it was. Only its Redo is refused while the
  // merge stands (replayTransferOperation). Any other state stays refused.
  const transferMemberRows = await db.prepare(`
    SELECT m.receipt_id, m.ordinal, m.source_product_id, m.destination_product_id, r.replay_state
    FROM transfer_operation_members m
    JOIN transfer_operation_receipts r ON r.id = m.receipt_id
    WHERE m.source_product_id IN (@keeper,@duplicate) OR m.destination_product_id IN (@keeper,@duplicate)
  `).all<{ receipt_id: number; ordinal: number; source_product_id: number; destination_product_id: number; replay_state: string }>({ keeper: canonical.id, duplicate: dup.id })
  const transferredSides = transferMemberRows.filter((row) => row.source_product_id === dup.id || row.destination_product_id === dup.id)
    .map((row) => ({ receiptId: row.receipt_id, ordinal: row.ordinal, source: row.source_product_id === dup.id, destination: row.destination_product_id === dup.id }))
  if (transferMemberRows.some((row) => !['applied', 'reversed'].includes(String(row.replay_state)))) {
    throw new Error('merge_state_conflict: Product has a transfer pending reconciliation and cannot be merged yet.')
  }
  // Every product_batches lot this transfer's allocations_json names (on
  // either side) -- only these are blocked by transfer_batch_identity_update
  // when their variant_product_id would be repointed (see the batch loop
  // below); a same-batch_key collision never touches variant_product_id at
  // all (it folds into the keeper's existing lot instead), so most evidenced
  // lots never actually need the trigger dropped.
  const transferEvidencedBatchIds = new Set<number>()
  if (transferMemberRows.length) {
    const receiptIds = [...new Set(transferMemberRows.map((row) => Number(row.receipt_id)))]
    const placeholders = receiptIds.map(() => '?').join(',')
    const allocationRows = await db.prepare(`
      SELECT json_extract(a.value, '$.source_batch_id') AS src, json_extract(a.value, '$.destination_batch_id') AS dst
      FROM transfer_operation_members m, json_each(m.allocations_json) a
      WHERE m.receipt_id IN (${placeholders})
    `).all<{ src: number | null; dst: number | null }>(receiptIds)
    for (const row of allocationRows) {
      if (row.src != null) transferEvidencedBatchIds.add(Number(row.src))
      if (row.dst != null) transferEvidencedBatchIds.add(Number(row.dst))
    }
  }
  const canonicalId = canonical.id
  const canonicalName = canonical.name
  const adjustmentMovementMarker = atomicHistory ? `[merge:${atomicHistory.operationId}]` : ''
  // Snapshot the keeper's current batch set at call time; a group caller
  // folding several duplicates commits each fold before the next call, so
  // a later duplicate sees (and folds into) batches an earlier one moved.
  const snapshot = atomicHistory?.preparedSnapshot
    ?? await readProductMergeCaseSnapshot(db, canonicalId, dup.id, MERGE_REPARENT_TABLES)
  const canonicalBatchRows = snapshot.canonicalBatchRows
  let nextCanonicalBatchNumber = canonicalBatchRows.reduce((max, b) => Math.max(max, Number(b.batch_number) || 0), 0) + 1

  const stockRows = snapshot.duplicateStockRows
  // Keeper's branch_stock BEFORE the fold, captured so undo can restore it
  // exactly. The fold adds the dup's per-branch quantity into the keeper (and
  // may create a keeper row for a branch it had none in), so subtracting on
  // undo alone could leave a phantom zero row -- restoring the captured
  // before-image instead is exact.
  const canonicalStockBefore = snapshot.canonicalStockBefore
  // Keeper's image_path BEFORE the fold: the fold adopts the dup's image only
  // when the keeper had none, so undo restores this captured value verbatim.
  type MergeProductPricingRow = { id: number; name: string | null; barcode: string | null; parent_id?: number | null; image_path?: string | null; is_active: number; updated_at: string | null; selling_price_usd: number | null; selling_price_khr: number | null; wholesale_price_usd: number | null; wholesale_price_khr: number | null; cost_price_usd: number | null; cost_price_khr: number | null; purchase_price_usd?: number | null; purchase_price_khr?: number | null; cost_review_key?: string | null }
  const canonicalBefore = snapshot.canonicalProduct as MergeProductPricingRow | undefined
  const dupPricing = snapshot.duplicateProduct as MergeProductPricingRow | undefined
  const reviewedPlan = atomicHistory?.reviewedPlan
  const reviewedAuthorityValid = reviewedPlan?.authority === 'reviewed_product_conflict_v2'
    && reviewedPlan.keeper_id === canonicalId
    && reviewedPlan.member_ids.includes(dup.id)
    && reviewedPlan.fold_members.some((member) => member.member_id === dup.id && member.operation_id === atomicHistory?.operationId)
  if (!canonicalBefore || !dupPricing || (!reviewedAuthorityValid && !keeperChoice?.follows && !economicsOverride?.redo && !productsShareExactIdentity(canonicalBefore, dupPricing))) {
    throw new Error('merge_identity_conflict')
  }
  // The grid's chosen Final values; the survivor's name and
  // catalog before-image is read here so a redo captures it again too.
  const choiceFields = keeperChoice?.fields && Object.keys(keeperChoice.fields).length ? keeperChoice.fields : undefined
  const choiceBefore = choiceFields
    ? keeperChoiceBefore(await db.prepare(KEEPER_CHOICE_BEFORE_SQL).get<Record<string, unknown>>({ id: canonicalId }), choiceFields)
    : {}
  if (atomicHistory?.bulkClusterPlan) {
    const plan = atomicHistory.bulkClusterPlan
    const reviewedRedoSourceMatches = (row: Record<string, unknown>) => reviewedRedoMoneyMatches(plan, row)
    // U-cost: a resumed cluster's earlier folds moved lots, so the 0195
    // triggers may have re-derived the keeper's USD cost from its on-hand lots.
    const keeperDerivedCost = atomicHistory.resumedCluster
      ? (await readDerivedCatalogCosts(db, [canonicalId], plan.version === 3 ? plan.keeperCost : undefined)).get(canonicalId)
      : null
    const keeperMatches = atomicHistory.reviewedRedo
      ? (atomicHistory.resumedCluster ? productMergePlanKeeperMatches(plan, keeperRowWithRoundedCostsAsPlanned(plan, canonicalBefore), keeperDerivedCost) : reviewedRedoSourceMatches(canonicalBefore))
      : atomicHistory.resumedCluster
        ? productMergePlanKeeperMatches(plan, keeperRowWithRoundedCostsAsPlanned(plan, canonicalBefore), keeperDerivedCost)
        : productMergePlanSourceMemberMatches(plan, canonicalBefore)
    const parentEffect = reviewedAuthorityValid ? atomicHistory.reviewedMemberParentEffect : undefined
    // The prepared pricing projection omits parent_id. The reviewed caller
    // validates it against the certificate and pins it in the atomic guard.
    const sourceMember = parentEffect && dupPricing.updated_at === parentEffect.updatedAt
      ? { ...dupPricing, updated_at: plan.members.find((member) => member.id === dup.id)?.updated_at }
      : dupPricing
    const duplicateMatches = atomicHistory.reviewedRedo
      ? reviewedRedoSourceMatches(dupPricing)
      : productMergePlanSourceMemberMatches(plan, memberRowWithRoundedCostsAsPlanned(plan, sourceMember))
    if (!keeperMatches || !duplicateMatches) {
      throw new Error('merge_cluster_plan_conflict')
    }
  }
  // Selling AND wholesale price: highest of the two rows wins (see
  // resolveMergedPricing). Both SELECTs above name wholesale_price_*, not the
  // retired special_price_* pair -- migration 0111 moved the discounted tier
  // across and zeroed the old columns, so while this path still read them the
  // merge resolved max(0, 0) and a folded-away duplicate's wholesale price was
  // deactivated with its row. Nothing threw; the number simply left the
  // catalogue. The dead pair is written by nothing here on purpose.
  const typedPrices = economicsOverride?.typed
  const computedEconomics = atomicHistory?.bulkClusterPlan
    ? resolveProductMergeClusterPlanEconomics(atomicHistory.bulkClusterPlan)
    : keeperChoice?.economics ?? (typedPrices || economicsOverride?.editedFrom ? undefined : economicsOverride) ?? resolveProductMergeEconomics([canonicalBefore, dupPricing])
  const foldEconomics = typedPrices ? { ...computedEconomics, merged: { ...computedEconomics.merged, ...typedPrices } } : computedEconomics
  // N4: the cost the reviewer chose in the grid (the route checked the cost
  // edit permission) replaces the averaged cost; KHR follows the chosen record,
  // else the average's own KHR.
  const chosenCost = keeperChoice?.cost
  const costPlan = atomicHistory?.bulkClusterPlan
  const newCostAuthority = !chosenCost && (costPlan?.version === 3 || atomicHistory?.costAuthorityVersion === 3)
  const costOutcome = newCostAuthority ? mergeCostOutcome(canonicalId,
    costPlan?.version === 3 ? costPlan.keeperCost! : atomicHistory?.costFallback ?? {
      usd: costOrNull(canonicalBefore.cost_price_usd), khr: costOrNull(canonicalBefore.cost_price_khr),
    }, canonicalBefore.cost_review_key ?? null, atomicHistory?.costReviewRoot) : null
  const mergedEconomics = chosenCost
    ? {
      ...foldEconomics,
      merged: {
        ...foldEconomics.merged,
        cost_price_usd: chosenCost.cost_price_usd,
        ...(chosenCost.cost_price_khr !== undefined ? { cost_price_khr: chosenCost.cost_price_khr } : {}),
      },
    }
    : foldEconomics
  if (mergedEconomics.issues.length) throw new Error(`merge_numeric_invalid:${productMergeNumericError(mergedEconomics.issues)}`)
  const mergedPricing = mergedEconomics.merged
  const mergedCost = mergedEconomics.merged
  const costOutliers: MergedCostOutlier[] = []
  const canonicalBarcode = keeperChoice?.follows
    ? keeperFollowsBarcode(canonicalBefore, dupPricing)
    : reviewedAuthorityValid ? reviewedPlan.selected.barcode.value
      // A redone edit merge: the returned row has its own barcode again, and the kept one stays as it is.
      : economicsOverride?.redo && !productsShareExactIdentity(canonicalBefore, dupPricing) ? String(canonicalBefore.barcode ?? '')
        : canonicalProductBarcode([canonicalBefore, dupPricing])
  // A barcode picked in the Resolve grid is written on the survivor at the step
  // that merges the record it came from, and the survivor's own barcode moves
  // onto that record: a barcode is one column, so that record is the only row
  // free to hold it, and N1 says a barcode that does not survive stays on a
  // record. Other steps leave the survivor's barcode alone.
  const chosenBarcode = choiceFields && Object.prototype.hasOwnProperty.call(choiceFields, 'barcode') ? (choiceFields.barcode ?? null) : undefined
  const barcodeSwap = chosenBarcode !== undefined && sameBarcodeText(dupPricing.barcode, chosenBarcode)
  const keeperBarcodeBefore = String(canonicalBefore.barcode ?? '')
  const displacedBarcode = barcodeSwap && keeperBarcodeBefore.trim() && keeperBarcodeBefore.trim() !== String(chosenBarcode ?? '').trim() ? keeperBarcodeBefore : null
  const keeperBarcodeAfter = barcodeSwap ? chosenBarcode ?? null : canonicalBarcode
  const dupBarcodeAfter = displacedBarcode ?? dupPricing.barcode ?? null
  // Which of the keeper's prices this fold actually moves. Computed from the
  // same two rows and the same fallback chain the UPDATE below writes, so the
  // audit trail cannot claim a change the fold did not make (or miss one it
  // did). Empty on the common case where the keeper already had the higher
  // price -- the audit entry then simply says nothing moved.
  const priceChangesForAudit = ([
    ['selling_price_usd', mergedPricing.selling_price_usd ?? canonicalBefore?.selling_price_usd ?? 0],
    ['selling_price_khr', mergedPricing.selling_price_khr ?? canonicalBefore?.selling_price_khr ?? 0],
    ['wholesale_price_usd', mergedPricing.wholesale_price_usd ?? canonicalBefore?.wholesale_price_usd ?? 0],
    ['wholesale_price_khr', mergedPricing.wholesale_price_khr ?? canonicalBefore?.wholesale_price_khr ?? 0],
  ] as Array<[string, number]>)
    .map(([field, to]) => ({ field, from: Number((canonicalBefore as Record<string, number | null> | null)?.[field]) || 0, to: Number(to) || 0 }))
    .filter((change) => roundMoney4(change.from) !== roundMoney4(change.to))
  // Owner, 5 Oct 2026: an automatic merge never needs a permission (the highest selling and wholesale
  // price win, see mergePriceOverrides). Only a Resolve choice that sets a USD price different from that
  // rule is a product edit. Decided BEFORE any statement is built or run, so a refusal writes nothing.
  const priceOverrides = mergePriceOverrides({
    selling_price_usd: mergedPricing.selling_price_usd ?? canonicalBefore?.selling_price_usd ?? 0,
    wholesale_price_usd: mergedPricing.wholesale_price_usd ?? canonicalBefore?.wholesale_price_usd ?? 0,
  }, choiceFields as Record<string, unknown> | undefined)
  if (priceOverrides.length && (getActionTier(user, 'products', 'edit') !== 'full' || getActionTier(user, 'products', 'price') === 'none')) {
    throw mergePriceEditError()
  }
  const dupBatchRows = snapshot.duplicateBatchRows
  // Images were the one thing this merge silently threw away: branch_stock,
  // inventory_movements and product_batches were all carried over, but the
  // duplicate's gallery (product_images) and its image_path were left
  // attached to a row that is about to be deactivated -- so a photo the
  // duplicate carried and the canonical didn't simply vanished from the
  // catalog. That breaks the standing rule that images follow a product
  // through a rename or a regroup.
  const dupImageRows = snapshot.duplicateImageRows
  const canonicalImageRows = snapshot.canonicalImageRows
  const canonicalImagePaths = new Set(canonicalImageRows.map((r) => String(r.image_path)))
  let nextCanonicalImageOrder = canonicalImageRows.length

  const canChangeProductImages = getActionTier(user, 'products', 'image') === 'full'
  // New reviewed merges prioritize their captured state; redo reports stock refusals first.
  const sourceUnmovedGuard = productMergeSourceUnmovedAssertion(dup.id, productMergeSourceExtent(snapshot))
  const reviewedGuards = atomicHistory?.preStatements || []
  // Recomputing caches or combining identities must not hide unexplained
  // holdings. Lots belong to their product's branch stock; damaged lots are
  // a separate pool whose rows move unchanged with the product history.
  const conservationGuard = {
    sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM products p WHERE p.id IN (@keeperId,@dupId) AND (
      COALESCE(p.stock_quantity,0)<0
      OR (COALESCE(p.stock_quantity,0)<>0 AND p.stock_quantity<>(SELECT COALESCE(SUM(bs.quantity),0) FROM branch_stock bs WHERE bs.product_id=p.id))
      OR EXISTS(SELECT 1 FROM branch_stock bs WHERE bs.product_id=p.id AND bs.quantity<0)
      OR EXISTS(SELECT 1 FROM product_batches pb JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id WHERE pb.variant_product_id=p.id AND bbs.quantity<0)
      OR EXISTS(SELECT 1 FROM damaged_stock_lots dl WHERE dl.product_id=p.id AND dl.quantity_remaining<0)
      OR EXISTS(SELECT 1 FROM product_batches pb JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id
        WHERE pb.variant_product_id=p.id GROUP BY bbs.branch_id
        HAVING SUM(bbs.quantity)>COALESCE((SELECT bs.quantity FROM branch_stock bs WHERE bs.product_id=p.id AND bs.branch_id=bbs.branch_id),0))
    )) THEN json_extract('[]','$[product_has_stock]') ELSE 1 END AS merge_stock_conservation_guard`,
    params: { keeperId: canonicalId, dupId: dup.id },
  }
  const identityGuard = productMergeCasAssertion([canonicalBefore, dupPricing])
  const statements: Array<{ sql: string; params?: Record<string, unknown> }> = (atomicHistory?.costReviewGeneration ?? 0) > 0
    ? [conservationGuard, sourceUnmovedGuard, identityGuard, ...reviewedGuards]
    : [...(reviewedGuards.length ? [identityGuard, ...reviewedGuards, sourceUnmovedGuard] : [sourceUnmovedGuard, identityGuard]), conservationGuard]
  if (!canChangeProductImages) {
    statements.push(productMergeNoImageEffectAssertion(canonicalId, dup.id))
  }
  let quantityMoved = 0
  let quantityWrittenOff = 0
  const writeOffText = `${removal ? `${removal.note} -- ` : ''}${writeOffReason(dup, `${mergeContext}${adjustmentMovementMarker ? ` ${adjustmentMovementMarker}` : ''}`)}`
  // The loss a person named, one row per received date at that date's own cost; units on no date have no known cost. Read from the stock itself, before it is cleared below.
  if (writeOffStock && removal) {
    statements.push({
      sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id, branch_name, movement_type, quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, user_id, user_name, created_at, batch_id, removal_kind)
            SELECT @keeperId, @productName, gone.branch_id, (SELECT name FROM branches WHERE id = gone.branch_id), 'write_off', gone.quantity, gone.cost, NULL, ROUND(gone.cost * gone.quantity, 4), NULL,
              @reason, @userId, @userName, CURRENT_TIMESTAMP, gone.batch_id, @removalKind
            FROM (
              SELECT bbs.branch_id AS branch_id, pb.id AS batch_id, bbs.quantity AS quantity, pb.unit_cost_usd AS cost
              FROM product_batches pb JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id WHERE pb.variant_product_id = @dupId
              UNION ALL
              SELECT bs.branch_id, NULL, ROUND(bs.quantity - COALESCE((SELECT SUM(dated.quantity) FROM product_batches own JOIN branch_batch_stock dated ON dated.batch_id = own.id
                WHERE own.variant_product_id = @dupId AND dated.branch_id = bs.branch_id), 0), 9), NULL
              FROM branch_stock bs WHERE bs.product_id = @dupId AND bs.quantity > 0
            ) gone WHERE gone.quantity > 0`,
      params: { keeperId: canonicalId, dupId: dup.id, productName: canonicalName, reason: writeOffText, userId: user?.id ?? null, userName: actorSnapshot(user), removalKind: removal.kind },
    })
  }
  for (const row of stockRows) {
    const qty = Number(row.quantity) || 0
    if (!qty) continue
    if (writeOffStock) {
      // REMOVE: nothing lands on the keeper. A loss the person named is written above, row by row, with its reason. Only the Redo of a merge from before the
      // reason was asked has none: it writes what that merge wrote, one negative line per branch without a cost, which is no loss, so a past figure never moves.
      // Written on the KEEPER, where the discarded row's history goes, so its ledger balances and Undo finds every line by the merge marker.
      quantityWrittenOff += qty
      if (removal && qty > 0) continue
      statements.push({
        sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id, branch_name, movement_type, quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, user_id, user_name, created_at)
              VALUES (@productId, @productName, @branchId, @branchName, 'adjustment', @quantity, NULL, NULL, NULL, NULL, @reason, @userId, @userName, CURRENT_TIMESTAMP)`,
        params: {
          productId: canonicalId,
          productName: canonicalName,
          branchId: row.branch_id,
          branchName: branchNameById.get(row.branch_id) || null,
          quantity: -qty,
          reason: writeOffText,
          userId: user?.id ?? null,
          userName: actorSnapshot(user),
        },
      })
      continue
    }
    quantityMoved += qty
    statements.push({
      sql: `INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (@canonicalId, @branchId, @qty)
            ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = quantity + excluded.quantity`,
      params: { canonicalId, branchId: row.branch_id, qty },
    })
    statements.push({
      sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id, branch_name, movement_type, quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, user_id, user_name, created_at)
            VALUES (@productId, @productName, @branchId, @branchName, 'adjustment', @quantity, NULL, NULL, NULL, NULL, @reason, @userId, @userName, CURRENT_TIMESTAMP)`,
      params: {
        productId: canonicalId,
        productName: canonicalName,
        branchId: row.branch_id,
        branchName: branchNameById.get(row.branch_id) || null,
        quantity: qty,
        reason: `Merged duplicate product "${dup.name}" (#${dup.id}) into this product -- ${mergeContext}${adjustmentMovementMarker ? ` ${adjustmentMovementMarker}` : ''}`,
        userId: user?.id ?? null,
        userName: actorSnapshot(user),
      },
    })
  }
  statements.push({ sql: 'DELETE FROM branch_stock WHERE product_id = @id', params: { id: dup.id } })

  // Move any gallery image the canonical doesn't already have, appended
  // after the canonical's own so its existing order is preserved. Deduped
  // by path, since two duplicates of one product very often reference the
  // same stored object.
  let imagesMovedThisDup = 0
  const imagesMovedPaths: string[] = []
  if (canChangeProductImages) {
    for (const image of dupImageRows) {
      const imagePath = String(image.image_path || '')
      if (!imagePath || canonicalImagePaths.has(imagePath)) continue
      canonicalImagePaths.add(imagePath)
      imagesMovedPaths.push(imagePath)
      statements.push({
        sql: 'INSERT INTO product_images (product_id, image_path, sort_order) VALUES (@canonicalId, @path, @order)',
        params: { canonicalId, path: imagePath, order: nextCanonicalImageOrder },
      })
      nextCanonicalImageOrder += 1
      imagesMovedThisDup += 1
    }
    statements.push({ sql: 'DELETE FROM product_images WHERE product_id = @id', params: { id: dup.id } })
    // A canonical with no primary image adopts the duplicate's, so a merge
    // can only ever add imagery, never remove it.
    statements.push({
      sql: `UPDATE products SET image_path = COALESCE(NULLIF(image_path, ''), @dupImagePath), updated_at = CURRENT_TIMESTAMP
            WHERE id = @canonicalId AND @dupImagePath IS NOT NULL AND @dupImagePath != ''`,
      params: { canonicalId, dupImagePath: dup.image_path ?? null },
    })
  }

  // Rewrite the duplicate's transfer provenance onto the keeper in this same batch, or its transfers would name a removed
  // product (0347 lets the flip through). transfer_members_
  // immutable_update refuses any UPDATE unconditionally, so it is dropped
  // immediately before and recreated byte-identically immediately after
  // (same construction as 0165's/0168's statement-scoped trigger drops).
  if (transferMemberRows.some((row) => row.source_product_id === dup.id || row.destination_product_id === dup.id)) {
    statements.push({ sql: 'DROP TRIGGER IF EXISTS transfer_members_immutable_update' })
    statements.push({ sql: 'UPDATE transfer_operation_members SET source_product_id = @canonicalId WHERE source_product_id = @dupId', params: { canonicalId, dupId: dup.id } })
    statements.push({ sql: 'UPDATE transfer_operation_members SET destination_product_id = @canonicalId WHERE destination_product_id = @dupId', params: { canonicalId, dupId: dup.id } })
    statements.push({ sql: TRANSFER_MEMBERS_IMMUTABLE_TRIGGER_SQL })
  }
  statements.push({
    sql: `UPDATE products
          SET selling_price_usd = @sellingUsd,
              selling_price_khr = @sellingKhr,
              wholesale_price_usd = @wholesaleUsd,
              wholesale_price_khr = @wholesaleKhr,
              cost_price_usd = @costUsd,
              cost_price_khr = @costKhr,
              purchase_price_usd = ${costMirrorSql('@costUsd')},
              purchase_price_khr = ${costMirrorSql('@costKhr')},
              barcode = @barcode,
              category = CASE WHEN @reviewed = 1 THEN @category ELSE category END,
              categories = CASE WHEN @reviewed = 1 THEN @categories ELSE categories END,
              brand = CASE WHEN @reviewed = 1 THEN @brand ELSE brand END,
              brands = CASE WHEN @reviewed = 1 THEN @brands ELSE brands END,
              brand_compact = CASE WHEN @reviewed = 1 THEN @brandCompact ELSE brand_compact END,
              unit = CASE WHEN @reviewed = 1 THEN @unit ELSE unit END,
              unit_normalized = CASE WHEN @reviewed = 1 THEN @unitNormalized ELSE unit_normalized END,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = @canonicalId`,
    params: {
      canonicalId,
      sellingUsd: mergedPricing.selling_price_usd ?? canonicalBefore?.selling_price_usd ?? 0,
      sellingKhr: mergedPricing.selling_price_khr ?? canonicalBefore?.selling_price_khr ?? 0,
      wholesaleUsd: mergedPricing.wholesale_price_usd ?? canonicalBefore?.wholesale_price_usd ?? 0,
      wholesaleKhr: mergedPricing.wholesale_price_khr ?? canonicalBefore?.wholesale_price_khr ?? 0,
      costUsd: costOutcome ? costOutcome.original.usd : chosenCost?.cost_price_usd !== undefined ? chosenCost.cost_price_usd : mergedCost.cost_price_usd ?? canonicalBefore?.cost_price_usd ?? null,
      costKhr: costOutcome ? costOutcome.original.khr : chosenCost?.cost_price_khr !== undefined ? chosenCost.cost_price_khr : mergedCost.cost_price_khr ?? canonicalBefore?.cost_price_khr ?? null,
      barcode: canonicalBarcode,
      reviewed: reviewedAuthorityValid ? 1 : 0,
      category: reviewedAuthorityValid ? reviewedPlan.selected.category.value : null,
      categories: reviewedAuthorityValid ? reviewedPlan.selected.category.categories : null,
      brand: reviewedAuthorityValid ? reviewedPlan.selected.brand.value : null,
      brands: reviewedAuthorityValid ? reviewedPlan.selected.brand.brands : null,
      brandCompact: reviewedAuthorityValid ? reviewedPlan.selected.brand.brand_compact : null,
      unit: reviewedAuthorityValid ? reviewedPlan.selected.unit.value : null,
      unitNormalized: reviewedAuthorityValid ? reviewedPlan.selected.unit.unit_normalized : null,
    },
  })

  // batch_key has a UNIQUE(variant_product_id, batch_key) index, so a
  // batch can't just be re-pointed at the canonical product if the
  // canonical already has a batch with the same key -- fold that
  // duplicate batch's branch_batch_stock into the canonical's existing
  // same-key batch instead (summed per branch, same ON CONFLICT
  // pattern as branch_stock above) and leave the now-empty duplicate
  // batch row deactivated in place rather than deleting it, since
  // sale_item_batch_allocations/return_item_batch_allocations may
  // still reference its id. No collision -> reassign the FK directly
  // and give it a fresh batch_number in the canonical's own sequence
  // (this is the batch's first-ever assignment under that product, not
  // a renumbering of an existing stable one -- see productBatches.ts's
  // "stable once assigned" comment, which is about a batch keeping its
  // number for as long as it stays on the same product).
  let batchesMovedThisDup = 0
  let batchesFoldedThisDup = 0
  // Reverse-spec captures for the batch disposition: a REPOINTED batch is
  // reversed by pointing it back at the dup with its original number; a FOLDED
  // batch is reversed by reactivating it, re-inserting its branch_batch_stock,
  // and restoring the keeper batch's branch_batch_stock to its before-image
  // (each keeper batch is folded into at most once here -- dup batch_keys are
  // unique per product -- so its before-image is captured exactly once).
  const repointedBatches: Array<{ id: number; batchNumber: number | null }> = []
  const foldedBatches: Array<{
    dupBatchId: number
    keeperBatchId: number
    dupStockBefore: Array<{ branch_id: number; quantity: number }>
    keeperStockBefore: Array<{ branch_id: number; quantity: number }>
    saleAllocationIds?: number[]
    returnAllocationIds?: number[]
    /** Single-lot sale/return lines whose own batch_id followed the lot to the kept lot; undo puts them back. */
    saleItemIds?: number[]
    returnItemIds?: number[]
    /** The kept lot's own cost, expiry and activity before this fold changed them; undo puts them back. */
    keeperLotBefore?: { unit_cost_usd: number | null; expiry_date: string | null; is_active: number | null; updated_at?: string | null }
    receivedDate?: string
  }> = []
  // 16 Nov 2026: lots match by received DATE (lib/productMergeLots.ts), not by batch_key. One shared plan: the
  // dependent-lot read plan, the cost preview and the statement estimates call the same functions.
  const lotMatchByDuplicateId = writeOffStock ? new Map<number, number>() : matchDuplicateLots(canonicalBatchRows, dupBatchRows)
  // Each lot's weight in the cost average is its stock being combined: the sum of its per-branch lot stock before this fold.
  const lotQuantityBefore = new Map<number, number>()
  for (const row of snapshot.canonicalBatchStockRows) lotQuantityBefore.set(Number(row.batch_id), (lotQuantityBefore.get(Number(row.batch_id)) || 0) + (Number(row.quantity) || 0))
  for (const row of dupBatchRows) lotQuantityBefore.set(Number(row.id), Number(row.lot_quantity) || 0)
  const foldedLotPlanByKeeperId = new Map(planFoldedLotMetadata(canonicalBatchRows, dupBatchRows, lotMatchByDuplicateId, lotQuantityBefore).map((plan) => [plan.keeperLotId, plan]))
  // A fold target is a kept lot, or a discarded lot that is created on the keeper for a date the keeper lacks (its before-image is its own row).
  const createdTargetIds = new Set([...lotMatchByDuplicateId.values()].filter((id) => dupBatchRows.some((row) => Number(row.id) === id)))
  const canonicalLotById = new Map([...canonicalBatchRows, ...dupBatchRows.filter((row) => createdTargetIds.has(Number(row.id)))].map((row) => [Number(row.id), row]))
  const canonicalBatchKeys = new Set(canonicalBatchRows.map((row) => String(row.batch_key)))
  const foldedKeeperLotsWritten = new Set<number>()
  let keeperLotMetadataWritten = false
  const lotsCreatedForAudit: Array<{ lotId: number; batchNumber: number; receivedDate: string | null }> = []
  // WRITE-OFF only: each lot deactivated in place, its per-branch stock cleared.
  const writtenOffBatches: Array<{ batchId: number; stockBefore: Array<{ branch_id: number; quantity: number }>; wasActive?: false }> = []
  // The per-lot detail behind a write-off, recorded in the audit entry so the
  // lots that were destroyed are named (code, number, branch, quantity) rather
  // than collapsing into one anonymous total.
  const writtenOffLotDetail: Array<{ batchId: number; batchNumber: number | null; branchId: number; quantity: number }> = []
  let batchesWrittenOffThisDup = 0
  const dependentLotSnapshots = atomicHistory?.preparedDependentLotSnapshots
    ?? await readProductMergeDependentLotSnapshots(db, snapshot, stockDisposition)
  const lotsToRepoint: Array<{ id: number; number: number; key?: string }> = []
  // The fold is SET-based: the loop only collects, and mergeFoldStatements() below writes one statement per kind for every folded lot
  // (it was 7 statements per lot, which refused any merge above about 10 lots).
  const foldLots: MergeFoldLot[] = []
  const foldStock: MergeFoldStock[] = []
  const foldLotMetadata: MergeFoldLotMetadata[] = []
  for (const batchRow of dupBatchRows) {
    // WRITE-OFF acts on the active lots only; an already-inactive lot stays where it is.
    if (writeOffStock && !isMergeableLot(batchRow)) continue
    if (writeOffStock) {
      // REMOVE: the lot belonged to the row being discarded, so it does not
      // travel. Its branch_batch_stock is cleared and the lot row itself is
      // deactivated in place (never deleted) because
      // sale_item_batch_allocations / return_item_batch_allocations may still
      // point at its id. batch_number is left exactly as it was -- this path
      // writes no batch_number at all, so it cannot introduce a TEXT value into
      // that INTEGER column the way the RECON import once did.
      const lotSnapshot = dependentLotSnapshots.get(Number(batchRow.id))
      if (!lotSnapshot) throw new Error('merge_snapshot_incomplete')
      const dupBatchStockRows = lotSnapshot.duplicateStockRows
      statements.push({ sql: 'DELETE FROM branch_batch_stock WHERE batch_id = @id', params: { id: batchRow.id } })
      // A lot that was already inactive (legacy stock on it) stays unmarked: the marker means "a merge deactivated this lot".
      const wasActive = Number(batchRow.is_active ?? 1) === 1
      if (wasActive) statements.push({ sql: 'UPDATE product_batches SET is_active = 0, merge_deactivated_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = @id', params: { id: batchRow.id } })
      writtenOffBatches.push({
        batchId: batchRow.id,
        stockBefore: dupBatchStockRows.map((r) => ({ branch_id: r.branch_id, quantity: Number(r.quantity) || 0 })),
        ...(wasActive ? {} : { wasActive: false }),
      })
      for (const bbs of dupBatchStockRows) {
        writtenOffLotDetail.push({
          batchId: batchRow.id,
          batchNumber: batchRow.batch_number == null ? null : Number(batchRow.batch_number),
          branchId: Number(bbs.branch_id),
          quantity: Number(bbs.quantity) || 0,
        })
      }
      batchesWrittenOffThisDup += 1
      continue
    }
    const existingCanonicalBatchId = lotMatchByDuplicateId.get(Number(batchRow.id))
    if (existingCanonicalBatchId) {
      const lotSnapshot = dependentLotSnapshots.get(Number(batchRow.id))
      if (!lotSnapshot) throw new Error('merge_snapshot_incomplete')
      const dupBatchStockRows = lotSnapshot.duplicateStockRows
      const keeperBatchStockBefore = lotSnapshot.keeperStockBefore
      // Only ACTIVE kept lots are match targets and only ACTIVE discarded lots are folded (productMergeLots.ts), so a merge never
      // reactivates an archived lot and the fold's source lot is always active before it is marked.
      for (const bbs of dupBatchStockRows) {
        const qty = Number(bbs.quantity) || 0
        if (!qty) continue
        foldStock.push({ target: existingCanonicalBatchId, branch: Number(bbs.branch_id), qty })
      }
      foldLots.push({ dup: Number(batchRow.id), target: existingCanonicalBatchId })
      foldedBatches.push({
        dupBatchId: batchRow.id,
        keeperBatchId: existingCanonicalBatchId,
        dupStockBefore: dupBatchStockRows.map((r) => ({ branch_id: r.branch_id, quantity: Number(r.quantity) || 0 })),
        keeperStockBefore: keeperBatchStockBefore.map((r) => ({ branch_id: r.branch_id, quantity: Number(r.quantity) || 0 })),
        saleAllocationIds: lotSnapshot.saleAllocationIds,
        returnAllocationIds: lotSnapshot.returnAllocationIds,
        saleItemIds: lotSnapshot.saleItemIds,
        returnItemIds: lotSnapshot.returnItemIds,
      })
      // Batch identity (in same batch, out same batch, return same batch): the allocations and the single-lot lines' own batch_id follow
      // the stock to the kept lot, re-pointed by mergeFoldStatements().
      // The kept lot carries the quantity-weighted cost ($0 or unknown left out, 4 places) and the earliest expiry across every lot added
      // into it, written once however many discarded lots land there. Supplier, lot code, payment status and due date stay its own, even when empty.
      const keeperLotPlan = foldedLotPlanByKeeperId.get(existingCanonicalBatchId)
      const keeperLotBefore = canonicalLotById.get(existingCanonicalBatchId)
      if (keeperLotPlan && !foldedKeeperLotsWritten.has(existingCanonicalBatchId)) {
        foldedKeeperLotsWritten.add(existingCanonicalBatchId)
        if (keeperLotPlan.costChanged || keeperLotPlan.expiryChanged) {
          keeperLotMetadataWritten = true
          foldLotMetadata.push({ id: existingCanonicalBatchId, cost: keeperLotPlan.unit_cost_usd, expiry: keeperLotPlan.expiry_date })
        }
      }
      const justFolded = foldedBatches[foldedBatches.length - 1]
      justFolded.receivedDate = keeperLotPlan?.receivedDate
      if (keeperLotBefore) {
        justFolded.keeperLotBefore = {
          unit_cost_usd: keeperLotBefore.unit_cost_usd == null ? null : Number(keeperLotBefore.unit_cost_usd),
          expiry_date: keeperLotBefore.expiry_date == null ? null : String(keeperLotBefore.expiry_date),
          is_active: keeperLotBefore.is_active == null ? null : Number(keeperLotBefore.is_active),
          // The row's own stamp, so undo writes it back exactly: the full-lot fingerprint of an earlier member of a group covers it. A lot read without
          // the column (a discarded lot that becomes the kept lot) carries none and undo stamps it as it always did.
          ...(Object.hasOwn(keeperLotBefore, 'updated_at') ? { updated_at: keeperLotBefore.updated_at == null ? null : String(keeperLotBefore.updated_at) } : {}),
        }
      }
      batchesFoldedThisDup += 1
    } else {
      // A transfer-evidenced lot (its id appears in some committed transfer's
      // allocations_json) has an immutable variant_product_id under 0151's
      // transfer_batch_identity_update trigger -- dropped for this one
      // statement, recreated byte-identically right after (see the header
      // comment above the transfer_operation_members rewrite for why this is
      // safe: this merge is exactly what collapses the two sides of that
      // transfer into one identity).
      const batchIsTransferEvidenced = transferEvidencedBatchIds.has(batchRow.id)
      // UNIQUE(variant_product_id, batch_key): a lot with no same-date kept lot is created, but the keeper may already
      // own that key on another date (or on no date). The created lot then takes a key of its own; its lot code stays.
      const batchKeyOnKeeper = canonicalBatchKeys.has(String(batchRow.batch_key)) ? ` merged-from-lot:${batchRow.id}` : undefined
      if (batchIsTransferEvidenced) {
        statements.push({ sql: 'DROP TRIGGER IF EXISTS transfer_batch_identity_update' })
        statements.push(repointLotsStatement(canonicalId, [{ id: batchRow.id, number: nextCanonicalBatchNumber, key: batchKeyOnKeeper }]))
        statements.push({ sql: TRANSFER_BATCH_IDENTITY_TRIGGER_SQL })
      } else {
        lotsToRepoint.push({ id: batchRow.id, number: nextCanonicalBatchNumber, key: batchKeyOnKeeper })
      }
      // An already-inactive lot is only re-pointed (no lot is created for the date); the audit names the lots the merge created.
      if (isMergeableLot(batchRow)) lotsCreatedForAudit.push({ lotId: batchRow.id, batchNumber: nextCanonicalBatchNumber, receivedDate: mergeLotReceivedDate(batchRow.received_at) })
      nextCanonicalBatchNumber += 1
      repointedBatches.push({ id: batchRow.id, batchNumber: batchRow.batch_number, ...(batchKeyOnKeeper ? { batchKeyBefore: String(batchRow.batch_key) } : {}) })
      batchesMovedThisDup += 1
    }
  }
  statements.push(...mergeFoldStatements(foldLots, foldStock, foldLotMetadata))
  // One statement per chunk, not per lot: a product with dozens of lots would
  // otherwise spend the whole 100-statement bound on the repoint alone.
  for (const lotChunk of chunkItems(lotsToRepoint, MERGE_LOT_REPOINT_CHUNK)) statements.push(repointLotsStatement(canonicalId, lotChunk))

  // Re-parent the duplicate's transactional history onto the keeper so the
  // survivor's Sales section and Stock Changes ledger show the COMPLETE
  // history. Previously these rows stayed attached to the now-deactivated
  // dup id and silently dropped out of the keeper's per-product reports --
  // the one thing this fold still left behind (sales especially: the
  // detail-report Sales query keys on sale_items.product_id, so a merged
  // duplicate's sales vanished from the keeper). The line-item product_name
  // is left exactly as-sold (historical receipt fidelity); only the
  // product_id owner moves. Captured first (the ids, not just counts) so the
  // merge is reversible: undo re-parents these exact rows back to the dup.
  //
  // The table list is MERGE_REPARENT_TABLES (lib/undoAppliers.ts) -- the ONE
  // place the forward fold and the undo applier both read, so a link added to
  // the schema is either on that list or provably not a link (see the
  // exclusions documented there). Returns in particular used to be missed:
  // return_items.product_id kept pointing at a deactivated row, so a refund of
  // a merged-away twin vanished from the survivor's history.
  const reparentedByTable = snapshot.reparentedByTable
  for (const { table, column } of reparentedByTable) {
    statements.push({
      sql: `UPDATE ${table} SET ${column} = @canonicalId WHERE ${column} = @dupId`,
      params: { canonicalId, dupId: dup.id },
    })
  }
  // Keep the denormalized product_name snapshot columns (sale_items,
  // inventory_movements, return_items, stock_transfers, damaged_stock_lots,
  // return_replacement_items, stock_row_moves source_/destination_) in sync
  // with the keeper's CURRENT name in the SAME atomic batch as the reparent
  // above -- the rename path already does this via syncLinkedProductNameSnapshots
  // (line ~98); without this, a merge silently leaves every history row still
  // reading the loser's OLD name even though product_id now points at the
  // keeper (this is exactly what migration 0169 had to backfill for 0165/0168,
  // a one-time repair this call makes unnecessary for every future merge).
  // canonicalId covers both the just-reparented dup rows AND any of the
  // keeper's own pre-existing rows -- both are safe to normalize since a
  // same-name merge only ever happens between rows sharing one product name.
  for (const { sql, params } of linkedProductNameSnapshotStatements([canonicalId], choiceFields?.name ?? canonicalName)) {
    statements.push({ sql, params })
  }
  // After the economics UPDATE on every step, so a later step's highest-price
  // rule cannot overwrite a chosen lower price (idempotent when repeated).
  if (choiceFields) {
    const { barcode: _barcode, ...stepFields } = choiceFields
    statements.push(...keeperChoiceStatements(canonicalId, barcodeSwap ? choiceFields : stepFields))
  }
  if (displacedBarcode !== null) {
    statements.push({ sql: 'UPDATE products SET barcode = @displacedBarcode, updated_at = CURRENT_TIMESTAMP WHERE id = @dupId', params: { displacedBarcode, dupId: dup.id } })
  }
  // promotion_rules.product_ids: a LIVE product link the walk above structurally
  // cannot reach -- it is a JSON array of ids inside a TEXT column, not an
  // INTEGER FK, so neither MERGE_REPARENT_TABLES nor the migration sweep that
  // keeps that list honest can see it. promotionRules.ts decides a rule by
  // `rule.product_ids.includes(product.id)`, so a rule scoped to the discarded
  // row stopped applying to anything the instant this fold deactivated that row:
  // the discount left the catalogue with no trace. Rewrite the id in place,
  // de-duplicating (a rule scoped to BOTH rows must not end up naming the keeper
  // twice) and keeping the order and any non-numeric entry untouched. The
  // previous array is captured verbatim so undo restores the exact string.
  // The table is small by design (promotionRulesSql.ts reads it whole), so this
  // is one unfiltered SELECT rather than a LIKE guess at JSON contents.
  const promotionRuleRows = snapshot.promotionRuleRows
  const promotionRulesBefore: Array<{ id: number; product_ids: string }> = []
  for (const rule of promotionRuleRows) {
    const raw = String(rule.product_ids ?? '')
    let parsed: unknown
    try { parsed = JSON.parse(raw || '[]') } catch { continue }
    if (!Array.isArray(parsed)) continue
    if (!parsed.some((entry) => Number(entry) === dup.id)) continue
    const seenIds = new Set<number>()
    const next: unknown[] = []
    for (const entry of parsed) {
      const mapped = Number(entry) === dup.id ? canonicalId : entry
      const asNumber = Number(mapped)
      if (Number.isFinite(asNumber)) {
        if (seenIds.has(asNumber)) continue
        seenIds.add(asNumber)
      }
      next.push(mapped)
    }
    promotionRulesBefore.push({ id: Number(rule.id), product_ids: raw })
    statements.push({
      sql: 'UPDATE promotion_rules SET product_ids = @ids, updated_at = CURRENT_TIMESTAMP WHERE id = @ruleId',
      params: { ids: JSON.stringify(next), ruleId: Number(rule.id) },
    })
  }

  // products.parent_id: the other live product link that is not a *product_id
  // column. A child variant still pointing at the discarded row would be left
  // rooted on a row this fold is about to deactivate (familyPagination.ts joins
  // `parent.id = p.parent_id`), so it falls out of its own family. Move the
  // children onto the keeper -- except the keeper itself, which cannot become
  // its own parent: if the keeper WAS a child of the discarded row, that link is
  // cleared instead (and captured, so undo restores it).
  const childProductRows = snapshot.childProductRows
  const reparentedChildProductIds = childProductRows
    .map((row) => Number(row.id))
    .filter((childId) => Number.isFinite(childId) && childId !== canonicalId)
  const keeperWasChildOfDup = childProductRows.some((row) => Number(row.id) === canonicalId)
  if (reparentedChildProductIds.length) {
    statements.push({
      sql: 'UPDATE products SET parent_id = @canonicalId, updated_at = CURRENT_TIMESTAMP WHERE parent_id = @dupId AND id != @canonicalId',
      params: { canonicalId, dupId: dup.id },
    })
  }
  if (keeperWasChildOfDup) {
    statements.push({
      sql: 'UPDATE products SET parent_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = @canonicalId',
      params: { canonicalId },
    })
  }

  const byTable = (table: string): number[] => reparentedByTable.find((e) => e.table === table)?.ids ?? []
  const reparentedSaleItemIds = byTable('sale_items')
  const reparentedMovementIds = byTable('inventory_movements')
  const returnsReparented = byTable('return_items').length + byTable('return_replacement_items').length
  const auditDetails = {
    productName: dup.name,
    mergedIntoProductId: canonicalId,
    mergedIntoProductName: canonicalName,
    canonicalBarcode: keeperBarcodeAfter,
    stockDisposition,
    ...(removal ? { removal_kind: removal.kind, reason: removal.note } : {}),
    priceChanges: priceChangesForAudit,
    batchesMoved: batchesMovedThisDup,
    batchesFoldedIntoExistingLot: batchesFoldedThisDup,
    // 16 Nov 2026: stock goes into the kept lot received the same day; otherwise the lot is created. Briefly, which.
    lotsAddedTo: [...foldedLotPlanByKeeperId.values()].filter((plan) => foldedKeeperLotsWritten.has(plan.keeperLotId)).map((plan) => {
      const before = canonicalLotById.get(plan.keeperLotId)
      return {
        lotId: plan.keeperLotId,
        receivedDate: plan.receivedDate,
        addedFromLotIds: plan.duplicateLotIds,
        ...(plan.costChanged ? { cost: { from: before?.unit_cost_usd ?? null, to: plan.unit_cost_usd } } : {}),
        ...(plan.expiryChanged ? { expiry: { from: before?.expiry_date ?? null, to: plan.expiry_date } } : {}),
      }
    }),
    lotsCreated: lotsCreatedForAudit,
    batchesWrittenOff: batchesWrittenOffThisDup,
    quantityMoved,
    quantityWrittenOff,
    lotsWrittenOff: writtenOffLotDetail,
    imagesMoved: imagesMovedThisDup,
    salesReparented: reparentedSaleItemIds.length,
    movementsReparented: reparentedMovementIds.length,
    returnsReparented,
    promotionRulesRescoped: promotionRulesBefore.map((rule) => rule.id),
    childrenReparented: reparentedChildProductIds.length,
    reparentedTables: reparentedByTable.map((e) => `${e.table}:${e.ids.length}`),
    // N1: the merged record's barcode the kept product does not carry stays
    // on the merged (deactivated) record and is named here.
    ...(keeperChoice?.follows ? { keeperFollows: true, absorbedBarcodes: absorbedBarcodes(keeperBarcodeAfter, { barcode: dupBarcodeAfter }) } : {}),
    // Both records' barcodes before and after, so the swap is readable and undo restores each.
    ...(barcodeSwap ? { barcodes: { keeper: { before: canonicalBefore.barcode ?? null, after: keeperBarcodeAfter }, merged: { before: dupPricing.barcode ?? null, after: dupBarcodeAfter } } } : {}),
    ...(chosenCost ? { costChosen: chosenCost } : {}),
    ...(choiceFields ? { choicesApplied: choiceFields } : {}),
    ...(atomicHistory?.auditContext || {}),
  }
  const reversal: MergeReversal & { selectedConflictContext?: Record<string, unknown>; costReviewOutcome?: MergeCostOutcome } = {
    ...(costOutcome ? { costReviewOutcome: costOutcome } : {}),
    keeperId: canonicalId,
    keeperName: canonicalName,
    dupId: dup.id,
    dupName: dup.name ?? null,
    keeperImagePathBefore: canonicalBefore?.image_path ?? null,
    dupImagePathBefore: dup.image_path ?? null,
    keeperBarcodeBefore: canonicalBefore?.barcode ?? null,
    ...(displacedBarcode !== null ? { dupBarcodeBefore: dupPricing.barcode ?? null } : {}),
    ...(keeperChoice ? { keeperChoice } : {}),
    ...choiceBefore,
    // Replay (undo or redo) of a merge whose price was chosen by hand needs the same grant.
    ...(priceOverrides.length || typedPrices ? { priceOverridden: true } : {}),
    ...(typedPrices ? { typedPrices } : {}),
    ...(economicsOverride?.editedFrom ? { editedFrom: economicsOverride.editedFrom } : {}),
    // The fold now rewrites a kept lot's cost and expiry: undo's safety fingerprint must cover them, or a later edit of
    // that lot would be silently overwritten by the before-image. (The plain fingerprint projects only lot identity.)
    ...(keeperChoice?.economics || keeperLotMetadataWritten ? { fullBatchMetadataFingerprint: true } : {}),
    ...(atomicHistory?.reviewedCatalogBefore ? { keeperCatalogBefore: atomicHistory.reviewedCatalogBefore } : {}),
    keeperPricingBefore: {
      selling_price_usd: Number(canonicalBefore?.selling_price_usd) || 0,
      selling_price_khr: Number(canonicalBefore?.selling_price_khr) || 0,
      wholesale_price_usd: Number(canonicalBefore?.wholesale_price_usd) || 0,
      wholesale_price_khr: Number(canonicalBefore?.wholesale_price_khr) || 0,
      cost_price_usd: costOrNull(canonicalBefore?.cost_price_usd),
      cost_price_khr: costOrNull(canonicalBefore?.cost_price_khr),
      // The merge writes the twin with the cost (the keeper UPDATE above), so undo puts the twin back as it was, not rebuilt from the cost.
      purchase_price_usd: costOrNull(canonicalBefore?.purchase_price_usd),
      purchase_price_khr: costOrNull(canonicalBefore?.purchase_price_khr),
    },
    keeperStockBefore: canonicalStockBefore.map((r) => ({ branch_id: r.branch_id, quantity: Number(r.quantity) || 0 })),
    dupStockBefore: stockRows.map((r) => ({ branch_id: r.branch_id, quantity: Number(r.quantity) || 0, rfid_confirmed_qty: Number(r.rfid_confirmed_qty) || 0 })),
    dupImagesBefore: dupImageRows.map((r) => ({ image_path: String(r.image_path), sort_order: r.sort_order == null ? null : Number(r.sort_order) })),
    imagesMovedToKeeper: imagesMovedPaths,
    repointedBatches,
    ...(transferredSides.length ? { transferMembers: transferredSides } : {}),
    foldedBatches,
    writtenOffBatches,
    reparentedSaleItemIds,
    reparentedMovementIds,
    reparentedByTable,
    promotionRulesBefore,
    reparentedChildProductIds,
    keeperParentIdBefore: keeperWasChildOfDup ? dup.id : null,
    adjustmentMovementIds: [],
    ...(adjustmentMovementMarker ? { adjustmentMovementMarker } : {}),
    stockDisposition,
    ...(writeOffStock && removal ? { removal } : {}),
    mergeContext,
    ...(atomicHistory?.bulkClusterPlan ? { bulkClusterPlan: atomicHistory.bulkClusterPlan } : {}),
    ...(atomicHistory ? { operationId: atomicHistory.operationId } : {}),
    ...(atomicHistory?.snapshotContext ? { selectedConflictContext: atomicHistory.snapshotContext } : {}),
  }

  const chunksOf80 = (count: number) => Math.ceil(Math.max(0, count) / 80)
  const fingerprintStatementCount = 7
    + chunksOf80(new Set([
      ...repointedBatches.map((batch) => batch.id),
      ...foldedBatches.flatMap((batch) => [batch.dupBatchId, batch.keeperBatchId]),
      ...writtenOffBatches.map((batch) => batch.batchId),
    ]).size)
    + (adjustmentMovementMarker ? 1 : chunksOf80(reversal.adjustmentMovementIds?.length || 0))
    + reparentedByTable.reduce((count, entry) => count + chunksOf80(new Set(entry.ids).size), 0)
    + chunksOf80(new Set(promotionRulesBefore.map((rule) => rule.id)).size)
    + chunksOf80(new Set(reparentedChildProductIds).size)
    + chunksOf80(new Set(foldedBatches.flatMap((batch) => batch.saleAllocationIds || [])).size)
    + chunksOf80(new Set(foldedBatches.flatMap((batch) => batch.returnAllocationIds || [])).size)
  if (fingerprintStatementCount > PRODUCT_MERGE_READ_BATCH_MAX_STATEMENTS) {
    throw new Error('merge_case_fingerprint_statement_budget_exceeded')
  }

  // Product stock caches and durable history belong to this case's transaction.
  // A failure at any later statement rolls the graph mutations back as well.
  statements.push(
    { sql: 'UPDATE products SET stock_quantity=(SELECT COALESCE(SUM(quantity),0) FROM branch_stock WHERE product_id=@id),updated_at=CURRENT_TIMESTAMP WHERE id=@id', params: { id: canonicalId } },
    { sql: 'UPDATE products SET stock_quantity=(SELECT COALESCE(SUM(quantity),0) FROM branch_stock WHERE product_id=@id),updated_at=CURRENT_TIMESTAMP WHERE id=@id', params: { id: dup.id } },
    // U-cost (owner ruling 2026-09-25, 0195): the keeper's catalog cost is the
    // quantity-weighted mean of the lots it now holds. Re-pointing a lot fires
    // no trigger, so without this the plan's merged figure would stand until
    // the next stock movement. No-op when nothing is derivable.
    { sql: catalogCostRecomputeIfChangedSql('id = @id', { stampUpdatedAt: false }), params: { id: canonicalId } },
  )
  if (costOutcome) statements.push(...mergeCostReviewStatements(costOutcome, { id: user?.id ?? null, name: actorSnapshot(user) }, atomicHistory?.operationId ?? null, atomicHistory?.costReviewGeneration ?? 0))
  // A merge makes every stock-in session that touches either product unreplayable,
  // so its Undo is closed here, in the same batch, with the reason on record.
  statements.push({ sql: 'UPDATE products SET is_active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = @id', params: { id: dup.id } })
  statements.push(...closeStockSessionsStatements([canonicalId, dup.id], user, atomicHistory?.operationId ?? null, canonicalId))
  if (atomicHistory?.additionalStatements?.length) statements.push(...atomicHistory.additionalStatements)
  // Record the exact result slots before appending the fixed snapshot/history/
  // audit trio. D1 returns one result per statement in input order.
  let graphReversals: MergeReversal | MergeReversal[] = reversal
  if (atomicHistory?.groupGraphReversals) {
    graphReversals = atomicHistory.groupGraphReversals.map(row => row.dupId === reversal.dupId ? reversal : row)
    if (!atomicHistory.groupGraphReversals.some(row => row.dupId === reversal.dupId)) graphReversals.push(reversal)
  }
  const preparedGraph = costOutcome && atomicHistory && (!atomicHistory.groupCompletionStatements || atomicHistory.groupGraphReversals)
    ? await prepareAtomicMergeGraphReceipt(db, graphReversals) : undefined
  let atomicHistoryStatementIndexes: { snapshot: number; actionHistory: number } | null = null
  if (atomicHistory?.groupCompletionStatements) statements.push(...atomicHistory.groupCompletionStatements(reversal, preparedGraph))
  else if (atomicHistory) {
    atomicHistoryStatementIndexes = { snapshot: statements.length, actionHistory: statements.length + 1 }
    statements.push(...buildAtomicMergeHistoryStatements(user, reversal, atomicHistory.operationId, auditDetails, preparedGraph))
  }

  // Keep each atomic write batch within the same conservative 100-statement
  // bound used by the catalog's D1 query chunking. Refuse before the first
  // write so an unusually linked product cannot create an ambiguous outcome.
  if (stockTransactionStatementCount(statements.length) > 100) throw new Error('merge_case_statement_budget_exceeded')

  let batchResults: Array<{ meta?: { last_row_id?: number } }> = []
  try {
    batchResults = await executeStockTransaction(db, statements, 'retry')
  } catch (error) {
    let receipt: { id: number } | null | undefined = null
    const receiptPayloadSql = "CASE WHEN json_valid(payload_json) THEN payload_json ELSE '{}' END"
    if (atomicHistory && stockTransactionRefusal(error)?.action !== 'reload_required') {
      try { receipt = await db.prepare(`SELECT id FROM undo_snapshots WHERE ((kind='product.merge' AND status='applied')
          OR (kind='product.merge.group.child' AND status IN ('recorded','applied')))
          AND json_extract(${receiptPayloadSql},'$.operationId')=@operationId
          AND json_extract(${receiptPayloadSql},'$.keeperId')=@keeper AND json_extract(${receiptPayloadSql},'$.dupId')=@discarded
          AND created_by_id IS @actor AND (@root IS NULL OR (json_extract(${receiptPayloadSql},'$.costReviewOutcome.rootKey')=@root
            AND json_extract(${receiptPayloadSql},'$.costReviewOutcome.reviewKey')=@reviewKey))
          ORDER BY id DESC LIMIT 1`)
        .get<{ id: number }>({ operationId: atomicHistory.operationId, keeper: canonicalId, discarded: dup.id,
          actor: user?.id ?? null, root: costOutcome?.rootKey ?? null, reviewKey: costOutcome?.reviewKey ?? null }) } catch {}
    }
    if (!receipt) {
      const stockError = productStockGuardError(error)
      if (stockError) throw stockError
      if (String(error).includes(MERGE_CONFLICT_RETRY)) throw new Error(MERGE_CONFLICT_RETRY)
      if (/malformed JSON|merge_guard/i.test(String(error))) throw new Error('merge_state_conflict')
      throw error
    }
  }

  // The stock-fold inserted one 'adjustment' inventory_movement per branch on
  // the keeper; capture their ids now (right after the batch, when exactly this
  // fold's rows carry the dup-specific reason fragment -- the dup is now
  // inactive and cannot be re-merged, so no other rows can match) so undo
  // deletes those exact rows by id rather than by a fragile reason match.
  // A WRITE-OFF's rows are on the keeper too. Both fragments are matched so undo
  // deletes exactly this fold's own rows whichever disposition ran.
  const adjustmentMovementIds = atomicHistory ? [] : (await db
    .prepare(`SELECT id FROM inventory_movements
              WHERE product_id = @keeperId AND movement_type IN ('adjustment', 'write_off')
                AND (reason LIKE @frag OR reason LIKE @writeOffFrag)`)
    .all<{ id: number }>({
      keeperId: canonicalId,
      frag: `%(#${dup.id}) into this product%`,
      writeOffFrag: `%${writeOffMarker(dup.id)}%`,
    })).map((r) => Number(r.id))
  reversal.adjustmentMovementIds = adjustmentMovementIds

  if (!atomicHistory) await audit(env, user?.id ?? null, actorSnapshot(user), 'merge_duplicate', 'product', dup.id, auditDetails)
  let knownAtomicHistoryIds: AtomicMergeKnownIds | undefined
  if (atomicHistoryStatementIndexes) {
    const snapshotId = Number(batchResults[atomicHistoryStatementIndexes.snapshot]?.meta?.last_row_id)
    const actionHistoryId = Number(batchResults[atomicHistoryStatementIndexes.actionHistory]?.meta?.last_row_id)
    if (Number.isSafeInteger(snapshotId) && snapshotId > 0 && Number.isSafeInteger(actionHistoryId) && actionHistoryId > 0) {
      knownAtomicHistoryIds = { snapshotId, actionHistoryId }
    }
  }
  const atomicRecord = atomicHistory && !atomicHistory.groupCompletionStatements
    ? (knownAtomicHistoryIds
      ? await finalizeAtomicMergeHistory(env, atomicHistory.operationId, reversal, db, knownAtomicHistoryIds, preparedGraph)
      : await finalizeAtomicMergeHistory(env, atomicHistory.operationId, reversal, db, undefined, preparedGraph))
    : null

  return {
    batchesMoved: batchesMovedThisDup,
    batchesFolded: batchesFoldedThisDup,
    batchesWrittenOff: batchesWrittenOffThisDup,
    imagesMoved: imagesMovedThisDup,
    quantityMoved,
    quantityWrittenOff,
    salesReparented: reparentedSaleItemIds.length,
    movementsReparented: reparentedMovementIds.length,
    costOutliers,
    returnsReparented,
    reparentedSaleItemIds,
    reparentedMovementIds,
    operationId: atomicRecord?.operationId ?? null,
    committed: atomicRecord?.committed ?? true,
    historyResolved: atomicRecord?.historyResolved ?? !atomicHistory,
    actionHistoryId: atomicRecord?.actionHistoryId ?? null,
    undoReady: atomicRecord?.fingerprintReady ?? !atomicHistory,
    reversal,
  }
}

// Hand the fold to the undo/redo registry so the 'product.merge' applier can
// re-run this exact production merge on REDO, without the lib importing this
// route module (which would be a lib->route dependency and an import cycle,
// since this file imports MergeReversal from there). See lib/undoAppliers.ts.
// Redo repeats the original decisions: stock disposition, economics and the
// Resolve grid's keeper choice (N1/N4), passed through to the fold's own slot.
registerMergeFold((env, db, user, canonical, dup, branchNameById, mergeContext, stockDisposition, economicsOverride, keeperChoice, reviewReplay, removal) => (
  foldDuplicateProductInto(env, db, user, canonical, dup, branchNameById, mergeContext, stockDisposition, economicsOverride,
    reviewReplay ? { operationId: reviewReplay.operationId, costAuthorityVersion: 3, costFallback: reviewReplay.outcome.original,
      costReviewRoot: reviewReplay.outcome.rootKey, costReviewGeneration: reviewReplay.generation,
      preStatements: reviewReplay.guards, groupCompletionStatements: reviewReplay.complete } : undefined, keeperChoice, removal)
))

type DuplicatePreviewStockRow = { branch_id: number; quantity: number }
type DuplicatePreviewCatalog = {
  moneyByProductId: Map<number, Record<string, unknown>>
  cachedStockByProductId: Map<number, number>
  stockByProductId: Map<number, DuplicatePreviewStockRow[]>
  activeBatchCountByProductId: Map<number, number>
  complexLinkedProductIds: Set<number>
  appliedPlansByKeeperId: Map<number, ProductMergeClusterPlan[]>
  planHistoryUnavailable: boolean
  /** U-cost: derived on-hand cost of each keeper with an applied plan; absent on scoped catalogs. */
  keeperDerivedCostById?: Map<number, number | null>
}

const MERGE_DUPLICATES_MULTI_PREFLIGHT_MAX_PRODUCT_IDS = 600
const MERGE_DUPLICATES_MULTI_PREFLIGHT_STATEMENTS_PER_CHUNK = 16
const MERGE_PLAN_HISTORY_MAX_ROWS_PER_KEEPER_CHUNK = 8
const MERGE_PLAN_HISTORY_MAX_ROWS_TOTAL = 64
const MERGE_PLAN_HISTORY_MAX_PLAN_BYTES = 4_096
const MERGE_PLAN_HISTORY_MAX_BYTES_TOTAL = 256 * 1_024
const MERGE_PLAN_KEEPER_INDEX_SQL = `CASE WHEN json_valid(payload_json)
  THEN CAST(json_extract(payload_json,'$.bulkClusterPlan.keeperId') AS INTEGER)
  ELSE NULL END`
const MERGE_PLAN_IDENTITY_INDEX_SQL = `CASE WHEN json_valid(payload_json)
  THEN json_extract(payload_json,'$.bulkClusterPlan.identityKey')
  ELSE NULL END`

function multiClusterComplexLinkPlan(
  groups: Awaited<ReturnType<typeof findDuplicateProductGroups>>,
): { statements: Array<{ sql: string; params: Record<string, unknown> }>; assumedComplexIds: number[] } {
  const allIds = [...new Set(groups
    .filter((group) => group.duplicates.length > 1)
    .flatMap((group) => [group.canonical.id, ...group.duplicates.map((duplicate) => duplicate.id)]))]
  const ids = allIds.slice(0, MERGE_DUPLICATES_MULTI_PREFLIGHT_MAX_PRODUCT_IDS)
  const statements = chunkForBinding(ids).map((chunk) => {
    const { sql, params } = buildInClause('complexProduct', chunk)
    return [
      { sql: `SELECT DISTINCT product_id FROM branch_stock WHERE product_id IN (${sql})`, params },
      { sql: `SELECT DISTINCT product_id FROM product_images WHERE product_id IN (${sql})`, params },
      { sql: `SELECT id AS product_id FROM products WHERE id IN (${sql}) AND NULLIF(TRIM(image_path),'') IS NOT NULL`, params },
      { sql: `SELECT DISTINCT variant_product_id AS product_id FROM product_batches WHERE variant_product_id IN (${sql})`, params },
      ...MERGE_REPARENT_TABLES.map(({ table, column }) => ({
        sql: `SELECT DISTINCT ${column} AS product_id FROM ${table} WHERE ${column} IN (${sql})`,
        params,
      })),
      { sql: `SELECT DISTINCT parent_id AS product_id FROM products WHERE parent_id IN (${sql})`, params },
      {
        sql: `SELECT DISTINCT CAST(j.value AS INTEGER) AS product_id
              FROM promotion_rules pr,
                   json_each(CASE WHEN json_valid(pr.product_ids) THEN pr.product_ids ELSE '[]' END) j
              WHERE CAST(j.value AS INTEGER) IN (${sql})`,
        params,
      },
    ]
  }).flat()
  if (statements.length > MERGE_DUPLICATES_MULTI_PREFLIGHT_STATEMENTS_PER_CHUNK * 6) {
    throw new Error('merge_complex_preflight_statement_budget_exceeded')
  }
  return {
    statements,
    // Catalogs with more than 600 members in multi-row clusters remain safe:
    // uninspected clusters are blocked whole in both preview and POST rather
    // than spending the request's mutation reserve on additional preflight.
    assumedComplexIds: allIds.slice(MERGE_DUPLICATES_MULTI_PREFLIGHT_MAX_PRODUCT_IDS),
  }
}

async function readMultiClusterComplexProductIds(
  db: ReturnType<typeof getDb>,
  groups: Awaited<ReturnType<typeof findDuplicateProductGroups>>,
): Promise<Set<number>> {
  const plan = multiClusterComplexLinkPlan(groups)
  const statements = plan.statements
  const results = statements.length ? await db.batch(statements) : []
  return new Set([...plan.assumedComplexIds, ...results.flatMap((result) => Array.isArray(result.results)
    ? result.results.map((row) => Number((row as { product_id?: unknown }).product_id))
    : []).filter((id) => Number.isSafeInteger(id) && id > 0)])
}

/**
 * Hydrate every product the preview will render in one bounded catalog pass.
 *
 * The duplicate detector already returns the complete member ids. Reading
 * stock, active-batch counts and current money again inside each group's map
 * turned a 2,000-group preview into roughly 6,000 D1 round trips. Chunking the
 * unique catalog member set keeps every statement within D1's 100-bind limit
 * and makes the read count proportional to catalog rows rather than groups.
 * The bounded statements are sent through one D1 read batch so production
 * pays one storage round trip instead of one round trip per 100 products.
 * The correlated batch count uses the existing variant-product index; joining
 * batches directly would multiply branch rows and corrupt quantities.
 */
async function readDuplicatePreviewCatalog(
  db: ReturnType<typeof getDb>,
  groups: Awaited<ReturnType<typeof findDuplicateProductGroups>>,
): Promise<DuplicatePreviewCatalog> {
  const memberIds = [...new Set(groups.flatMap((group) => [
    group.canonical.id,
    ...group.duplicates.map((duplicate) => duplicate.id),
  ]))]
  const readStatements = chunkForBinding(memberIds).map((chunk) => {
    const { sql, params } = buildInClause('id', chunk)
    return {
      sql: `
      SELECT p.id, p.updated_at, p.stock_quantity, ${[...MERGE_COST_FIELDS, ...MERGE_PRICE_FIELDS].map((field) => `p.${field}`).join(', ')},
             bs.branch_id, bs.quantity,
             (SELECT COUNT(*) FROM product_batches pb
              WHERE pb.variant_product_id=p.id AND pb.is_active=1) AS active_batch_count
      FROM products p
      LEFT JOIN branch_stock bs ON bs.product_id=p.id
      WHERE p.id IN (${sql})
      ORDER BY p.id ASC, bs.branch_id ASC
    `,
      params,
    }
  })
  const complexLinkPlan = multiClusterComplexLinkPlan(groups)
  const complexLinkStatements = complexLinkPlan.statements
  const appliedPlanStatements = chunkForBinding([...new Set(groups.map((group) => group.canonical.id))]).map((chunk) => {
    const { sql, params } = buildInClause('planKeeper', chunk)
    return {
      sql: `
        SELECT id,
          length(CAST(json_extract(payload_json,'$.bulkClusterPlan') AS BLOB)) AS plan_bytes,
          CASE WHEN length(CAST(json_extract(payload_json,'$.bulkClusterPlan') AS BLOB)) <= ${MERGE_PLAN_HISTORY_MAX_PLAN_BYTES}
            THEN json_extract(payload_json,'$.bulkClusterPlan') ELSE NULL END AS plan_json
        FROM undo_snapshots INDEXED BY idx_undo_product_merge_plan_keeper
        WHERE kind='product.merge' AND status='applied' AND json_valid(payload_json)=1
          AND ${MERGE_PLAN_KEEPER_INDEX_SQL} IN (${sql})
        ORDER BY id DESC
        LIMIT ${MERGE_PLAN_HISTORY_MAX_ROWS_PER_KEEPER_CHUNK + 1}
      `,
      params,
    }
  })
  const invalidPlanHistoryStatement = {
    sql: `SELECT 1 AS invalid_json
      FROM undo_snapshots INDEXED BY idx_undo_product_merge_invalid_json
      WHERE kind='product.merge' AND status='applied' AND json_valid(payload_json)=0
      LIMIT 1`,
    params: {},
  }
  const batchedResults = readStatements.length || complexLinkStatements.length
    ? await db.batch([...readStatements, ...complexLinkStatements, ...appliedPlanStatements, invalidPlanHistoryStatement])
    : []
  const readResults = batchedResults.slice(0, readStatements.length)
  const complexLinkResults = batchedResults.slice(readStatements.length, readStatements.length + complexLinkStatements.length)
  const planResultsStart = readStatements.length + complexLinkStatements.length
  const appliedPlanResults = batchedResults.slice(planResultsStart, planResultsStart + appliedPlanStatements.length)
  const invalidPlanHistoryRows = batchedResults[planResultsStart + appliedPlanStatements.length]?.results || []
  const rows = readResults.flatMap((result) => Array.isArray(result.results)
    ? result.results as Record<string, unknown>[]
    : [])

  const moneyByProductId = new Map<number, Record<string, unknown>>()
  const cachedStockByProductId = new Map<number, number>()
  const stockByProductId = new Map<number, DuplicatePreviewStockRow[]>()
  const activeBatchCountByProductId = new Map<number, number>()
  const appliedPlansByKeeperId = new Map<number, ProductMergeClusterPlan[]>()
  let planHistoryUnavailable = invalidPlanHistoryRows.length > 0
  let planHistoryRows = 0
  let planHistoryBytes = 0
  const complexLinkedProductIds = new Set([...complexLinkPlan.assumedComplexIds, ...complexLinkResults.flatMap((result) => Array.isArray(result.results)
    ? result.results.map((row) => Number((row as { product_id?: unknown }).product_id))
    : []).filter((id) => Number.isSafeInteger(id) && id > 0)])
  for (const row of rows) {
    const productId = Number(row.id)
    if (!Number.isSafeInteger(productId) || productId <= 0) continue
    if (!moneyByProductId.has(productId)) {
      moneyByProductId.set(productId, {
        id: productId,
        updated_at: row.updated_at,
        ...Object.fromEntries([...MERGE_COST_FIELDS, ...MERGE_PRICE_FIELDS].map((field) => [field, row[field]])),
      })
      cachedStockByProductId.set(productId, Number(row.stock_quantity) || 0)
      activeBatchCountByProductId.set(productId, Number(row.active_batch_count) || 0)
    }
    const branchId = Number(row.branch_id)
    if (!Number.isSafeInteger(branchId) || branchId <= 0) continue
    if (!stockByProductId.has(productId)) stockByProductId.set(productId, [])
    stockByProductId.get(productId)!.push({ branch_id: branchId, quantity: Number(row.quantity) || 0 })
  }
  for (const result of appliedPlanResults) {
    const planRows = (result.results || []) as Array<{ plan_bytes?: unknown; plan_json?: unknown }>
    if (planRows.length > MERGE_PLAN_HISTORY_MAX_ROWS_PER_KEEPER_CHUNK) planHistoryUnavailable = true
    for (const row of planRows.slice(0, MERGE_PLAN_HISTORY_MAX_ROWS_PER_KEEPER_CHUNK)) {
      const planBytes = Number(row.plan_bytes)
      planHistoryRows += 1
      planHistoryBytes += Number.isFinite(planBytes) && planBytes >= 0 ? planBytes : MERGE_PLAN_HISTORY_MAX_PLAN_BYTES + 1
      if (planHistoryRows > MERGE_PLAN_HISTORY_MAX_ROWS_TOTAL
        || planHistoryBytes > MERGE_PLAN_HISTORY_MAX_BYTES_TOTAL
        || !Number.isFinite(planBytes) || planBytes < 0 || planBytes > MERGE_PLAN_HISTORY_MAX_PLAN_BYTES
        || typeof row.plan_json !== 'string') {
        planHistoryUnavailable = true
        continue
      }
      try {
        const plan = parseProductMergeClusterPlan(JSON.parse(row.plan_json))
        if (!plan) {
          planHistoryUnavailable = true
          continue
        }
        const plans = appliedPlansByKeeperId.get(plan.keeperId)
        if (plans) plans.push(plan)
        else appliedPlansByKeeperId.set(plan.keeperId, [plan])
      } catch { planHistoryUnavailable = true }
    }
  }
  // U-cost: a resumed cluster's keeper holds the derived on-hand cost, not
  // necessarily its plan's merged figure (productMergePlanKeeperMatches).
  // Read only for keepers whose stored row matches none of their plans on the
  // plan figure (usually none), so the preview's read budget is unchanged.
  const keeperDerivedCostById = await readDerivedCatalogCosts(db, [...appliedPlansByKeeperId.entries()]
    .filter(([keeperId, plans]) => !plans.some((plan) => productMergePlanKeeperMatches(plan, moneyByProductId.get(keeperId) || {})))
    .map(([keeperId]) => keeperId))
  return {
    moneyByProductId, cachedStockByProductId, stockByProductId, activeBatchCountByProductId,
    complexLinkedProductIds, appliedPlansByKeeperId, planHistoryUnavailable, keeperDerivedCostById,
  }
}

/**
 * U-cost (0195): the catalog USD cost each product's lots derive right now
 * (CATALOG_COST_DERIVE_SQL; null = nothing derivable, the stored value stands).
 * A merge keeper's cost is re-derived after every fold, so plan checks accept
 * this figure as well as the plan's merged one.
 */
async function readDerivedCatalogCosts(db: ReturnType<typeof getDb>, ids: readonly number[], mergeFallback?: MergeCostFallback): Promise<Map<number, number | null>> {
  const out = new Map<number, number | null>()
  if (!ids.length) return out
  const rows = await selectInChunks([...new Set(ids)], 0, (chunk) => {
    const { sql, params } = buildInClause('id', chunk)
    return db.prepare(`SELECT id, ${mergeFallback ? mergeCostAuthorityUsdSql('@mergeFallbackUsd') : CATALOG_COST_DERIVE_SQL} AS derived FROM products WHERE id IN (${sql})`)
      .all<{ id: number; derived: number | null }>({ ...params, ...(mergeFallback ? { mergeFallbackUsd: mergeFallback.usd } : {}) })
  })
  for (const row of rows) out.set(Number(row.id), row.derived == null ? null : Number(row.derived))
  return out
}

type DuplicateProductGroup = Awaited<ReturnType<typeof findDuplicateProductGroups>>[number]
type LeadingZeroMergeManifestGroup = { keeper_id: number; member_ids: number[] }
type LeadingZeroApprovedGraph = {
  snapshot: ProductMergeCaseSnapshot
  dependentLots: Map<number, ProductMergeLotSnapshot>
  duplicateBatchRowsFull: ProductMergeCaseSnapshot['canonicalBatchRows']
  duplicateBatchStockRows: Record<string, unknown>[]
  saleAllocationRows: Array<{ id: number; batch_id: number }>
  returnAllocationRows: Array<{ id: number; batch_id: number }>
}

const LEADING_ZERO_MERGE_SCOPE = 'leading_zero'
const LEADING_ZERO_MERGE_MANIFEST_VERSION = 1
// Full preview counts remain visible. Prepare only a small executable cohort:
// 25 complete graphs consume 625 statements before the first fold, exhausting
// most of the existing request budget. Previously issued manifests up to the
// request limit remain valid; this bound only selects newly reviewed cohorts.
const LEADING_ZERO_PREVIEW_MANIFEST_MAX_PAIRS = 5

function isLeadingZeroDuplicateGroup(group: DuplicateProductGroup): boolean {
  const members = [group.canonical, ...group.duplicates]
  const rawBarcodes = new Set(members.map((row) => String(row.barcode ?? '').trim().toLowerCase()))
  return rawBarcodes.size > 1
    && new Set(members.map((row) => identityBarcodeKey(row.barcode))).size === 1
}

function duplicateGroupIdentityKey(group: DuplicateProductGroup): string {
  return JSON.stringify([
    normalizeProductGroupName(group.canonical.name),
    identityBarcodeKey(group.canonical.barcode),
  ])
}

async function readLeadingZeroCrossNameCollisionKeys(
  db: ReturnType<typeof getDb>,
  groups: readonly DuplicateProductGroup[],
): Promise<Set<string>> {
  const foldedBarcodes = [...new Set(groups.map((group) => identityBarcodeKey(group.canonical.barcode)).filter(Boolean))]
  const rows = await selectInChunks(foldedBarcodes, 0, (chunk) => {
    const { sql, params } = buildInClause('foldedBarcode', chunk)
    return db.prepare(`SELECT id, name_key, barcode FROM products p
      WHERE p.is_active=1 AND COALESCE(p.is_group,0)=0
        AND ${identityBarcodeLeadingZeroFoldSql('p.barcode')} IN (${sql})`)
      .all<{ id: number; name_key: string | null; barcode: string | null }>(params)
  })
  const namesByFoldedBarcode = new Map<string, Set<string>>()
  for (const row of rows) {
    const foldedBarcode = identityBarcodeKey(row.barcode)
    if (!foldedBarcode) continue
    const names = namesByFoldedBarcode.get(foldedBarcode) || new Set<string>()
    names.add(String(row.name_key || ''))
    namesByFoldedBarcode.set(foldedBarcode, names)
  }
  return new Set([...namesByFoldedBarcode].filter(([, names]) => names.size > 1).map(([foldedBarcode]) => foldedBarcode))
}

function hasCachedStockMismatch(group: DuplicateProductGroup, catalog: DuplicatePreviewCatalog): boolean {
  return [group.canonical, ...group.duplicates].some((member) => {
    const live = (catalog.stockByProductId.get(member.id) || []).reduce((sum, row) => sum + (Number(row.quantity) || 0), 0)
    const cached = catalog.cachedStockByProductId.get(member.id) || 0
    return Math.abs(live - cached) > 0.000001
  })
}

function leadingZeroManifestState(
  groups: readonly DuplicateProductGroup[],
  catalog: DuplicatePreviewCatalog,
  snapshots: Map<string, LeadingZeroApprovedGraph>,
): Record<string, unknown> {
  return {
    version: LEADING_ZERO_MERGE_MANIFEST_VERSION,
    scope: LEADING_ZERO_MERGE_SCOPE,
    groups: [...groups].sort((a, b) => a.canonical.id - b.canonical.id).map((group) => ({
      keeper_id: group.canonical.id,
      member_ids: [group.canonical.id, ...group.duplicates.map((member) => member.id)].sort((a, b) => a - b),
      identity_key: duplicateGroupIdentityKey(group),
      graph: canonicalLeadingZeroGraphSnapshot(snapshots.get(productMergeCaseKey(group.canonical.id, group.duplicates[0].id))),
      members: [group.canonical, ...group.duplicates]
        .map((member) => {
          const money = catalog.moneyByProductId.get(member.id) || {}
          return {
            id: member.id,
            name: member.name ?? null,
            barcode: member.barcode ?? null,
            updated_at: money.updated_at ?? null,
            cached_stock: catalog.cachedStockByProductId.get(member.id) || 0,
            branch_stock: (catalog.stockByProductId.get(member.id) || [])
              .map((row) => ({ branch_id: row.branch_id, quantity: row.quantity }))
              .sort((a, b) => a.branch_id - b.branch_id),
            ...Object.fromEntries([...MERGE_COST_FIELDS, ...MERGE_PRICE_FIELDS].map((field) => [field, money[field] ?? null])),
          }
        })
        .sort((a, b) => a.id - b.id),
    })),
  }
}

function canonicalLeadingZeroGraphSnapshot(value: LeadingZeroApprovedGraph | undefined): unknown {
  if (!value) return null
  const { snapshot, dependentLots } = value
  const byId = <T extends { id?: unknown }>(rows: readonly T[]) => [...rows].sort((a, b) => Number(a.id) - Number(b.id))
  const byBranch = <T extends { branch_id: number }>(rows: readonly T[]) => [...rows].sort((a, b) => Number(a.branch_id) - Number(b.branch_id))
  return {
    canonicalProduct: snapshot.canonicalProduct || null,
    duplicateProduct: snapshot.duplicateProduct || null,
    canonicalBatchRows: byId(snapshot.canonicalBatchRows),
    canonicalBatchStockRows: byId(snapshot.canonicalBatchStockRows),
    // Every lot of the discarded product, the same set the case read returns.
    duplicateBatchRows: byId(value.duplicateBatchRowsFull),
    duplicateBatchStockRows: byId(value.duplicateBatchStockRows),
    saleAllocationRows: byId(value.saleAllocationRows),
    returnAllocationRows: byId(value.returnAllocationRows),
    canonicalStockBefore: byBranch(snapshot.canonicalStockBefore),
    duplicateStockRows: byBranch(snapshot.duplicateStockRows),
    canonicalImageRows: [...snapshot.canonicalImageRows].sort((a, b) => String(a.image_path).localeCompare(String(b.image_path))),
    duplicateImageRows: [...snapshot.duplicateImageRows].sort((a, b) => String(a.image_path).localeCompare(String(b.image_path))),
    reparentedByTable: [...snapshot.reparentedByTable].sort((a, b) => `${a.table}.${a.column}`.localeCompare(`${b.table}.${b.column}`))
      .map((entry) => ({ ...entry, ids: [...entry.ids].sort((a, b) => a - b) })),
    promotionRuleRows: byId(snapshot.promotionRuleRows.filter((row) => {
      try {
        return JSON.parse(String(row.product_ids || '[]'))
          .some((id: unknown) => Number(id) === Number(snapshot.duplicateProduct?.id))
      } catch { return false }
    })),
    childProductRows: byId(snapshot.childProductRows),
    dependentLots: [...dependentLots].sort(([a], [b]) => a - b).map(([batchId, lot]) => ({
      batchId,
      duplicateStockRows: byBranch(lot.duplicateStockRows),
      keeperStockBefore: byBranch(lot.keeperStockBefore),
      saleAllocationIds: [...lot.saleAllocationIds].sort((a, b) => a - b),
      returnAllocationIds: [...lot.returnAllocationIds].sort((a, b) => a - b),
    })),
  }
}

// Pool independent read plans, but never split a case's original transaction.
// Prefix result keys per plan; repeated local keys/parameter names cannot alias.
// These are read-only phases, not the atomic mutation batch below.
async function runLeadingZeroReadPlans<T>(
  db: ReturnType<typeof getDb>,
  plans: readonly ProductMergeReadPlan<T>[],
): Promise<T[]> {
  const results: T[] = []
  let offset = 0
  while (offset < plans.length) {
    let end = offset
    let statementCount = 0
    while (end < plans.length) {
      const size = plans[end].reads.length
      if (size > PRODUCT_MERGE_READ_BATCH_MAX_STATEMENTS) throw new Error('leading_zero_read_plan_exceeds_limit')
      if (statementCount + size > PRODUCT_MERGE_READ_BATCH_MAX_STATEMENTS) break
      statementCount += size
      end += 1
    }
    const batchPlans = plans.slice(offset, end)
    const reads = batchPlans.flatMap((plan, index) => plan.reads.map((read) => ({ ...read, key: `${index}:${read.key}` })))
    const rows = await runProductMergeReadBatch(db, reads)
    for (const [index, plan] of batchPlans.entries()) {
      results.push(plan.decode(new Map(plan.reads.map((read) => [read.key, rows.get(`${index}:${read.key}`) || []]))))
    }
    offset = end
  }
  return results
}

async function readLeadingZeroGraphSnapshots(
  db: ReturnType<typeof getDb>,
  groups: readonly DuplicateProductGroup[],
): Promise<Map<string, LeadingZeroApprovedGraph>> {
  const result = new Map<string, LeadingZeroApprovedGraph>()
  const plans = groups.map((group): ProductMergeReadPlan<Omit<LeadingZeroApprovedGraph, 'dependentLots'>> => {
    if (group.duplicates.length !== 1) throw new Error('leading_zero_manifest_requires_pairs')
    const duplicate = group.duplicates[0]
    const plan = planProductMergeCaseSnapshot(group.canonical.id, duplicate.id, MERGE_REPARENT_TABLES)
    const params = { id: duplicate.id }
    return {
      reads: [
        ...plan.reads,
        { key: 'duplicateBatchRowsFull', sql: 'SELECT * FROM product_batches WHERE variant_product_id=@id ORDER BY id', params },
        { key: 'duplicateBatchStockRows', sql: `SELECT bbs.* FROM branch_batch_stock bbs
          JOIN product_batches pb ON pb.id=bbs.batch_id WHERE pb.variant_product_id=@id ORDER BY bbs.id`, params },
        { key: 'saleAllocationRows', sql: `SELECT a.id,a.batch_id FROM sale_item_batch_allocations a JOIN product_batches pb ON pb.id=a.batch_id
          WHERE pb.variant_product_id=@id ORDER BY a.id`, params },
        { key: 'returnAllocationRows', sql: `SELECT a.id,a.batch_id FROM return_item_batch_allocations a JOIN product_batches pb ON pb.id=a.batch_id
          WHERE pb.variant_product_id=@id ORDER BY a.id`, params },
      ],
      decode: (rows) => ({
        snapshot: plan.decode(rows),
        duplicateBatchRowsFull: (rows.get('duplicateBatchRowsFull') || []) as ProductMergeCaseSnapshot['canonicalBatchRows'],
        duplicateBatchStockRows: rows.get('duplicateBatchStockRows') || [],
        saleAllocationRows: (rows.get('saleAllocationRows') || []) as Array<{ id: number; batch_id: number }>,
        returnAllocationRows: (rows.get('returnAllocationRows') || []) as Array<{ id: number; batch_id: number }>,
      }),
    }
  })
  const graphs = await runLeadingZeroReadPlans(db, plans)
  const dependentLots = await runLeadingZeroReadPlans(db, graphs.map(({ snapshot }) => planProductMergeDependentLotSnapshots(snapshot, 'merge')))
  for (const [index, group] of groups.entries()) {
    const duplicate = group.duplicates[0]
    result.set(productMergeCaseKey(group.canonical.id, duplicate.id), {
      ...graphs[index], dependentLots: dependentLots[index],
    })
  }
  return result
}

function exactIdSetAssertion(table: string, column: string, productId: number, ids: readonly number[]): AtomicMergeStatement {
  return {
    sql: `SELECT CASE WHEN (SELECT COUNT(*) FROM ${table} WHERE ${column}=@product)=json_array_length(json(@ids))
      AND NOT EXISTS(SELECT 1 FROM json_each(json(@ids)) expected
        WHERE NOT EXISTS(SELECT 1 FROM ${table} row WHERE row.${column}=@product AND row.id=CAST(expected.value AS INTEGER)))
      THEN 1 ELSE json_extract('', '$') END AS leading_zero_link_guard`,
    params: { product: productId, ids: JSON.stringify([...ids].sort((a, b) => a - b)) },
  }
}

function batchAllocationAssertion(
  table: 'sale_item_batch_allocations' | 'return_item_batch_allocations',
  productId: number,
  rows: readonly { id: number; batch_id: number }[],
): AtomicMergeStatement {
  return {
    sql: `SELECT CASE WHEN (SELECT COUNT(*) FROM ${table} a JOIN product_batches pb ON pb.id=a.batch_id
      WHERE pb.variant_product_id=@product)=json_array_length(json(@rows))
      AND NOT EXISTS(SELECT 1 FROM json_each(json(@rows)) expected WHERE NOT EXISTS(
        SELECT 1 FROM ${table} a JOIN product_batches pb ON pb.id=a.batch_id WHERE pb.variant_product_id=@product
          AND a.id=json_extract(expected.value,'$.id') AND a.batch_id=json_extract(expected.value,'$.batch_id')))
      THEN 1 ELSE json_extract('', '$') END AS leading_zero_allocation_guard`,
    params: { product: productId, rows: JSON.stringify([...rows].sort((a, b) => a.id - b.id)) },
  }
}

function leadingZeroScopeAtomicAssertions(
  group: DuplicateProductGroup,
  approved: LeadingZeroApprovedGraph,
  cachedStockByProductId: Map<number, number>,
): AtomicMergeStatement[] {
  const duplicate = group.duplicates[0]
  const snapshot = approved.snapshot
  const productRows = [snapshot.canonicalProduct, snapshot.duplicateProduct].filter(Boolean) as ProductMergeCaseSnapshot['canonicalProduct'][]
  const productState = productRows.map((row) => ({
    id: row!.id, name: row!.name, barcode: row!.barcode, image_path: row!.image_path ?? null,
    is_active: row!.is_active, updated_at: row!.updated_at, stock_quantity: cachedStockByProductId.get(row!.id) || 0,
    ...Object.fromEntries([...MERGE_COST_FIELDS, ...MERGE_PRICE_FIELDS].map((field) => [field, row![field] ?? null])),
  }))
  const assertions: AtomicMergeStatement[] = [{
    sql: `SELECT CASE WHEN
      (SELECT COUNT(*) FROM products p WHERE p.is_active=1 AND COALESCE(p.is_group,0)=0
        AND ${identityBarcodeLeadingZeroFoldSql('p.barcode')}=@folded)=json_array_length(json(@memberIds))
      AND NOT EXISTS(SELECT 1 FROM json_each(json(@memberIds)) expected WHERE NOT EXISTS(
        SELECT 1 FROM products p WHERE p.id=CAST(expected.value AS INTEGER) AND p.is_active=1
          AND p.name_key=@nameKey AND ${identityBarcodeLeadingZeroFoldSql('p.barcode')}=@folded))
      THEN 1 ELSE json_extract('', '$') END AS leading_zero_identity_guard`,
    params: {
      folded: identityBarcodeKey(group.canonical.barcode),
      nameKey: sqliteNameKey(group.canonical.name),
      memberIds: JSON.stringify([group.canonical.id, duplicate.id].sort((a, b) => a - b)),
    },
  }, {
    sql: `SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM json_each(json(@rows)) expected WHERE NOT EXISTS(
      SELECT 1 FROM products p WHERE p.id=json_extract(expected.value,'$.id')
        AND p.name IS json_extract(expected.value,'$.name') AND p.barcode IS json_extract(expected.value,'$.barcode')
        AND p.image_path IS json_extract(expected.value,'$.image_path') AND p.is_active IS json_extract(expected.value,'$.is_active')
        AND p.updated_at IS json_extract(expected.value,'$.updated_at') AND p.stock_quantity IS json_extract(expected.value,'$.stock_quantity')
        ${[...MERGE_COST_FIELDS, ...MERGE_PRICE_FIELDS].map((field) => `AND p.${field} IS json_extract(expected.value,'$.${field}')`).join('\n        ')}
    )) THEN 1 ELSE json_extract('', '$') END AS leading_zero_product_guard`,
    params: { rows: JSON.stringify(productState) },
  }, {
    // Transfer-aware, as the direct fold: an applied or undone transfer is rewritten onto the keeper; any other state blocks.
    sql: `SELECT CASE WHEN
      NOT EXISTS(SELECT 1 FROM transfer_operation_members m JOIN transfer_operation_receipts r ON r.id=m.receipt_id
        WHERE (m.source_product_id IN (@keeper,@duplicate) OR m.destination_product_id IN (@keeper,@duplicate))
          AND r.replay_state NOT IN ('applied','reversed'))
      THEN 1 ELSE json_extract('', '$') END AS leading_zero_authority_guard`,
    params: { keeper: group.canonical.id, duplicate: duplicate.id },
  },
  productConflictActionStockStateAssertion(group.canonical.id, snapshot.canonicalStockBefore),
  productConflictActionStockStateAssertion(duplicate.id, snapshot.duplicateStockRows),
  productConflictActionKeeperLotStateAssertion(group.canonical.id, snapshot),
  productConflictActionKeeperLotStateAssertion(duplicate.id, {
    ...snapshot,
    canonicalBatchRows: approved.duplicateBatchRowsFull,
    canonicalBatchStockRows: approved.duplicateBatchStockRows as ProductMergeCaseSnapshot['canonicalBatchStockRows'],
  }),
  {
    sql: `SELECT CASE WHEN
      (SELECT COUNT(*) FROM product_images WHERE product_id=@keeper)=json_array_length(json(@keeperImages))
      AND (SELECT COUNT(*) FROM product_images WHERE product_id=@duplicate)=json_array_length(json(@duplicateImages))
      AND NOT EXISTS(SELECT 1 FROM json_each(json(@keeperImages)) expected WHERE NOT EXISTS(
        SELECT 1 FROM product_images pi WHERE pi.product_id=@keeper AND pi.image_path=json_extract(expected.value,'$.image_path')))
      AND NOT EXISTS(SELECT 1 FROM json_each(json(@duplicateImages)) expected WHERE NOT EXISTS(
        SELECT 1 FROM product_images pi WHERE pi.product_id=@duplicate AND pi.image_path=json_extract(expected.value,'$.image_path')
          AND pi.sort_order IS json_extract(expected.value,'$.sort_order')))
      THEN 1 ELSE json_extract('', '$') END AS leading_zero_image_guard`,
    params: { keeper: group.canonical.id, duplicate: duplicate.id,
      keeperImages: JSON.stringify(snapshot.canonicalImageRows), duplicateImages: JSON.stringify(snapshot.duplicateImageRows) },
  },
  exactIdSetAssertion('products', 'parent_id', duplicate.id, snapshot.childProductRows.map((row) => Number(row.id))),
  ]
  for (const { table, column } of MERGE_REPARENT_TABLES) {
    const ids = snapshot.reparentedByTable.find((entry) => entry.table === table && entry.column === column)?.ids || []
    assertions.push(exactIdSetAssertion(table, column, duplicate.id, ids))
  }
  const relevantPromotionRules = snapshot.promotionRuleRows.filter((row) => {
    try { return JSON.parse(String(row.product_ids || '[]')).some((id: unknown) => Number(id) === duplicate.id) } catch { return false }
  })
  assertions.push({
    sql: `SELECT CASE WHEN
      (SELECT COUNT(*) FROM promotion_rules pr WHERE json_valid(pr.product_ids)
        AND EXISTS(SELECT 1 FROM json_each(pr.product_ids) item WHERE CAST(item.value AS INTEGER)=@duplicate))=json_array_length(json(@rules))
      AND NOT EXISTS(SELECT 1 FROM json_each(json(@rules)) expected WHERE NOT EXISTS(
        SELECT 1 FROM promotion_rules pr WHERE pr.id=json_extract(expected.value,'$.id')
          AND pr.product_ids IS json_extract(expected.value,'$.product_ids')))
      THEN 1 ELSE json_extract('', '$') END AS leading_zero_promotion_guard`,
    params: { duplicate: duplicate.id, rules: JSON.stringify(relevantPromotionRules) },
  })
  assertions.push(batchAllocationAssertion('sale_item_batch_allocations', duplicate.id, approved.saleAllocationRows))
  assertions.push(batchAllocationAssertion('return_item_batch_allocations', duplicate.id, approved.returnAllocationRows))
  return assertions
}

function parseLeadingZeroManifestGroups(value: unknown): LeadingZeroMergeManifestGroup[] | null {
  if (!Array.isArray(value) || !value.length || value.length > MERGE_DUPLICATES_MAX_PRODUCTS_PER_REQUEST) return null
  const seen = new Set<number>()
  let duplicateCount = 0
  const groups: LeadingZeroMergeManifestGroup[] = []
  for (const candidate of value) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null
    const keys = Object.keys(candidate as Record<string, unknown>).sort()
    if (keys.join(',') !== 'keeper_id,member_ids') return null
    const keeperId = (candidate as Record<string, unknown>).keeper_id
    const memberIds = (candidate as Record<string, unknown>).member_ids
    if (!Number.isSafeInteger(keeperId) || Number(keeperId) <= 0 || !Array.isArray(memberIds)
      || memberIds.length < 2 || memberIds.length > MERGE_DUPLICATES_MAX_DUPLICATES_PER_CLUSTER + 1
      || memberIds.some((id) => !Number.isSafeInteger(id) || Number(id) <= 0)
      || !memberIds.includes(keeperId)) return null
    const normalized = memberIds.map(Number).sort((a, b) => a - b)
    if (new Set(normalized).size !== normalized.length || normalized.some((id) => seen.has(id))) return null
    normalized.forEach((id) => seen.add(id))
    duplicateCount += normalized.length - 1
    groups.push({ keeper_id: Number(keeperId), member_ids: normalized })
  }
  if (duplicateCount > MERGE_DUPLICATES_MAX_PRODUCTS_PER_REQUEST) return null
  return groups.sort((a, b) => a.keeper_id - b.keeper_id)
}

type BulkCostReviewGroup = { keeper_id: number; member_ids: number[]; reviewed_digest: string }
type BulkCostReview = { version: 1; reviewed_digest: string; groups: BulkCostReviewGroup[] }

async function bulkCostReviewDigest(groups: BulkCostReviewGroup[]): Promise<string> {
  return resolveProductDigest({ domain: 'product_merge_bulk_cost_review', version: 1, groups })
}

async function parseBulkCostReview(value: unknown): Promise<BulkCostReview | null> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const review = value as BulkCostReview
  if (Object.keys(value).some(key => !['version','reviewed_digest','groups'].includes(key)) || review.version !== 1
    || typeof review.reviewed_digest !== 'string' || !/^[a-f0-9]{64}$/.test(review.reviewed_digest)
    || !Array.isArray(review.groups) || review.groups.length > PRODUCT_CONFLICT_ACTION_MAX_GROUPS) return null
  const seen = new Set<number>()
  for (const [index, group] of review.groups.entries()) {
    if (!group || typeof group !== 'object' || Object.keys(group).some(key => !['keeper_id','member_ids','reviewed_digest'].includes(key))
      || !Number.isSafeInteger(group.keeper_id) || group.keeper_id <= 0 || (index > 0 && group.keeper_id <= review.groups[index-1].keeper_id)
      || typeof group.reviewed_digest !== 'string' || !/^[a-f0-9]{64}$/.test(group.reviewed_digest)
      || !Array.isArray(group.member_ids) || group.member_ids.length < 2 || group.member_ids.length > 12 || !group.member_ids.includes(group.keeper_id)) return null
    for (const [i,id] of group.member_ids.entries()) {
      if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id) || (i > 0 && id <= group.member_ids[i-1])) return null
      seen.add(id)
    }
  }
  if (seen.size > PRODUCT_CONFLICT_ACTION_MAX_MEMBERS || await bulkCostReviewDigest(review.groups) !== review.reviewed_digest) return null
  return review
}

async function readBulkCostReviews(db: ReturnType<typeof getDb>, groups: DuplicateProductGroup[]) {
  const ids = groups.map(group => [group.canonical.id,...group.duplicates.map(row=>row.id)].sort((a,b)=>a-b))
  if (groups.length > PRODUCT_CONFLICT_ACTION_MAX_GROUPS || new Set(ids.flat()).size > PRODUCT_CONFLICT_ACTION_MAX_MEMBERS) throw new MergeCostPreviewUnavailableError()
  const snapshots = await readMergeReviewGroups(db, ids)
  let bytes = 0, lots = 0
  for (const snapshot of snapshots) {
    const groupBytes = new TextEncoder().encode(JSON.stringify(snapshot.graph)).length
    const groupLots = (snapshot.graph.batches as unknown[]).length
    bytes += groupBytes; lots += groupLots
    if (groupBytes > PRODUCT_CONFLICT_ACTION_MAX_GROUP_SOURCE_BYTES || groupLots > PRODUCT_CONFLICT_ACTION_MAX_LOT_ROWS_PER_GROUP) throw new MergeCostPreviewUnavailableError()
  }
  if (bytes > PRODUCT_CONFLICT_ACTION_MAX_REVIEW_DETAIL_BYTES || lots > PRODUCT_CONFLICT_ACTION_MAX_LOT_ROWS_PER_REVIEW) throw new MergeCostPreviewUnavailableError()
  return Promise.all(groups.map(async (group,index) => ({ ...snapshots[index],
    approval: { keeper_id: group.canonical.id, member_ids: ids[index], reviewed_digest: (await mergeCostReviewQuote(
      await resolveProductDigest(snapshots[index].graph), group.canonical.id,
      group.duplicates.map(row=>({mergeId:row.id,stock:'merge' as const})).sort((a,b)=>a.mergeId-b.mergeId))).reviewed_digest },
  })))
}

app.get('/merge-duplicates/preview', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'merge_duplicates') !== 'full') {
    return c.json({ success: false, error: 'You do not have permission to perform this action' }, 403)
  }
  const counted = createCountedProductMergeDb(getDb(c.env)), db = counted.db
  const rawScope = c.req?.query?.('scope')
  if (rawScope !== undefined && rawScope !== LEADING_ZERO_MERGE_SCOPE) {
    return c.json({ success: false, error: 'Unsupported duplicate merge scope.' }, 400)
  }
  const scope = rawScope === LEADING_ZERO_MERGE_SCOPE ? LEADING_ZERO_MERGE_SCOPE : null
  const detectedGroups = await findDuplicateProductGroups(db)
  const groups = scope ? detectedGroups.filter(isLeadingZeroDuplicateGroup) : detectedGroups
  if (!groups.length) {
    const applyManifest = scope ? {
      scope,
      manifest_version: LEADING_ZERO_MERGE_MANIFEST_VERSION,
      manifest_digest: await productConflictSha256({ version: LEADING_ZERO_MERGE_MANIFEST_VERSION, scope, groups: [] }),
      groups: [],
    } : undefined
    return c.json({ success: true, ...(scope ? { scope, applyManifest } : {}), groupCount: 0, duplicateProductCount: 0, groups: [] })
  }

  const branchRows = await db.prepare('SELECT id, name FROM branches').all<{ id: number; name: string }>({})
  const branchNameById = new Map<number, string>(branchRows.map((b) => [b.id, b.name]))
  const previewCatalog = await readDuplicatePreviewCatalog(db, groups)
  const crossNameCollisionKeys = scope ? await readLeadingZeroCrossNameCollisionKeys(db, groups) : new Set<string>()

  const previewGroups = groups.map((group) => {
      const duplicateIds = group.duplicates.map((d) => d.id)

      const branchQtyById = new Map<number, number>()
      let totalQuantityToMove = 0
      for (const duplicateId of duplicateIds) {
        for (const row of previewCatalog.stockByProductId.get(duplicateId) || []) {
          const qty = Number(row.quantity) || 0
          if (!qty) continue
          branchQtyById.set(row.branch_id, (branchQtyById.get(row.branch_id) || 0) + qty)
          totalQuantityToMove += qty
        }
      }
      const branchBreakdown = [...branchQtyById.entries()]
        .map(([branchId, quantity]) => ({ branchId, branchName: branchNameById.get(branchId) || null, quantity }))
        .sort((a, b) => (a.branchName || '').localeCompare(b.branchName || ''))

      const duplicates = group.duplicates.map((dup) => ({
        id: dup.id,
        name: dup.name,
        barcode: dup.barcode,
        quantity: (previewCatalog.stockByProductId.get(dup.id) || []).reduce((sum, row) => sum + (Number(row.quantity) || 0), 0),
        batchCount: previewCatalog.activeBatchCountByProductId.get(dup.id) || 0,
      }))

      const costRows = [group.canonical.id, ...duplicateIds]
        .map((id) => previewCatalog.moneyByProductId.get(id))
        .filter((row): row is Record<string, unknown> => !!row)
      const costById = new Map(costRows.map((r) => [Number(r.id), r]))
      const canonicalCost = costById.get(group.canonical.id) || {}
      const costBefore = {
        cost_price_usd: costOrNull(canonicalCost.cost_price_usd),
        cost_price_khr: costOrNull(canonicalCost.cost_price_khr),
      }
      const identityKey = JSON.stringify([normalizeProductGroupName(group.canonical.name), identityBarcodeKey(group.canonical.barcode)])
      const persistedPlan = selectAppliedBulkClusterPlan(
        previewCatalog.appliedPlansByKeeperId.get(group.canonical.id) || [],
        group.canonical.id,
        identityKey,
        duplicateIds,
      )
      const hasPlanConflict = Boolean(persistedPlan) && (
        [group.canonical.id, ...duplicateIds].some((id) => !persistedPlan!.memberIds.includes(id))
        || !productMergePlanKeeperMatches(persistedPlan!, canonicalCost, previewCatalog.keeperDerivedCostById?.get(group.canonical.id))
        || duplicateIds.some((id) => !productMergePlanSourceMemberMatches(persistedPlan!, costById.get(id) || {}))
      )
      const economics = persistedPlan && !hasPlanConflict
        ? resolveProductMergeClusterPlanEconomics(persistedPlan)
        : resolveProductMergeEconomics(costRows)
      const costUnavailable = previewCatalog.planHistoryUnavailable || hasPlanConflict
      const costAfter = {
        cost_price_usd: costUnavailable ? costBefore.cost_price_usd : costOrNull(economics.merged.cost_price_usd ?? costBefore.cost_price_usd),
        cost_price_khr: costUnavailable ? costBefore.cost_price_khr : costOrNull(economics.merged.cost_price_khr ?? costBefore.cost_price_khr),
      }
      const groupMemberIds = [group.canonical.id, ...duplicateIds]
      const scopedMergeBlockers = scope && crossNameCollisionKeys.has(identityBarcodeKey(group.canonical.barcode)) ? [{
          code: 'canonical_barcode_cross_name_collision',
          error: 'This folded barcode belongs to more than one exact product name and requires manual review.',
        }] : scope && hasCachedStockMismatch(group, previewCatalog) ? [{
          code: 'cached_stock_mismatch',
          error: 'Cached product stock does not match branch stock. Reconcile stock before merging this group.',
        }] : scope && group.duplicates.length !== 1 ? [{
          code: 'leading_zero_pair_manifest_required',
          error: 'This leading-zero cluster has more than two rows and remains quarantined for a dedicated group review.',
        }] : []
      const mergeBlockers = scopedMergeBlockers.length ? scopedMergeBlockers : previewCatalog.planHistoryUnavailable ? [{
          code: 'merge_plan_history_unavailable',
          error: 'Saved merge-plan history could not be read within its safety limit. This group remains unchanged until the history is repaired or reconciled.',
        }] : hasPlanConflict ? [{
          code: 'merge_cluster_plan_conflict',
          error: 'This partially saved identity group changed after its original plan. Review it before resuming; no further member will be merged.',
        }] : group.duplicates.length > MERGE_DUPLICATES_MAX_DUPLICATES_PER_CLUSTER ? [{
          code: 'cluster_exceeds_atomic_limit',
          error: `This ${group.duplicates.length + 1}-row identity cluster exceeds the safe atomic merge limit and needs a dedicated manifest.`,
        }] : group.duplicates.length > 1 && groupMemberIds.some((id) => previewCatalog.complexLinkedProductIds.has(id)) ? [{
          code: 'cluster_requires_manifest',
          error: 'This multi-row identity cluster has linked stock or history. It remains unchanged and needs a dedicated manifest.',
        }] : []

      return {
        caseKeys: group.duplicates.map((dup) => productMergeCaseKey(group.canonical.id, dup.id)),
        canonicalId: group.canonical.id,
        canonicalName: group.canonical.name,
        canonicalBarcode: canonicalProductBarcode([group.canonical, ...group.duplicates]),
        duplicates,
        totalQuantityToMove,
        branchBreakdown,
        costBefore,
        costAfter,
        mergeable: mergeBlockers.length === 0 && economics.issues.length === 0,
        mergeBlockers,
        // Pairs this run will REFUSE, named in the dry run rather than
        // discovered afterwards in the response.
        costRefusals: economics.issues.map((issue) => ({
          mergedId: issue.rowId,
          field: issue.field,
          code: issue.code,
          error: productMergeNumericError([issue]),
        })),
      }
    })

  const manifestGroups: DuplicateProductGroup[] = []
  if (scope) {
    let duplicateCount = 0
    for (const previewGroup of previewGroups) {
      if (!previewGroup.mergeable) continue
      const group = groups.find((candidate) => candidate.canonical.id === previewGroup.canonicalId)
      if (!group || duplicateCount + group.duplicates.length > LEADING_ZERO_PREVIEW_MANIFEST_MAX_PAIRS) break
      manifestGroups.push(group)
      duplicateCount += group.duplicates.length
    }
  }
  const manifestSnapshots = scope ? await readLeadingZeroGraphSnapshots(db, manifestGroups) : new Map<string, LeadingZeroApprovedGraph>()
  const applyManifest = scope ? {
    scope,
    manifest_version: LEADING_ZERO_MERGE_MANIFEST_VERSION,
    manifest_digest: await productConflictSha256(leadingZeroManifestState(manifestGroups, previewCatalog, manifestSnapshots)),
    groups: [...manifestGroups].sort((a, b) => a.canonical.id - b.canonical.id).map((group) => ({
      keeper_id: group.canonical.id,
      member_ids: [group.canonical.id, ...group.duplicates.map((member) => member.id)].sort((a, b) => a - b),
    })),
  } : undefined

  let costReview: BulkCostReview | undefined
  let costAuthorityUnavailable: { code: string } | undefined
  if (canViewAcquisitionCosts(user)) {
    const quotedGroups = (scope ? manifestGroups : groups.filter(group => previewGroups.find(row=>row.canonicalId===group.canonical.id)?.mergeable))
      .sort((a,b)=>a.canonical.id-b.canonical.id)
    const members = new Set(quotedGroups.flatMap(group=>[group.canonical.id,...group.duplicates.map(row=>row.id)]))
    if (getPlanLimits(c.env).d1QueriesPerInvocation < 100 || counted.statementCount() + Math.ceil(members.size/80)*8 + 1 > getPlanLimits(c.env).d1QueriesPerInvocation) {
      costAuthorityUnavailable = { code: 'resolve_plan_budget' }
    } else if (quotedGroups.length) {
      try {
        const reviews = await readBulkCostReviews(db, quotedGroups)
        const graph = Object.fromEntries(['products','batches','batchStock','currentCostEntries'].map(key=>[key,reviews.flatMap(row=>row.graph[key] as Record<string,unknown>[])])) as MergeCostPreviewGraph
        const authorities = await previewMergeCosts(db, graph, quotedGroups.map(group=>({keepId:group.canonical.id,
          steps:group.duplicates.map(row=>({mergeId:row.id,stock:'merge' as const})).sort((a,b)=>a.mergeId-b.mergeId)})))
        for (const authority of authorities) {
          const row = previewGroups.find(group=>group.canonicalId===authority.keeperId)!
          Object.assign(row,{costAuthority:authority,costAfter:{cost_price_usd:authority.cost_price_usd,cost_price_khr:authority.cost_price_khr}})
        }
        const approved = reviews.map(row=>row.approval)
        costReview = { version:1,reviewed_digest:await bulkCostReviewDigest(approved),groups:approved }
      } catch (error) {
        if (!(error instanceof MergeCostPreviewUnavailableError)) throw error
        costAuthorityUnavailable = { code:error.code }
      }
    }
  }
  return c.json({
    success: true,
    ...(scope ? { scope } : {}),
    groupCount: previewGroups.length,
    duplicateProductCount: previewGroups.reduce((sum, g) => sum + g.duplicates.length, 0),
    mergeableDuplicateProductCount: previewGroups.reduce((sum, g) => sum + (g.mergeable ? g.duplicates.length : 0), 0),
    blockedGroupCount: previewGroups.filter((group) => !group.mergeable).length,
    groups: previewGroups,
    costRefusalCount: previewGroups.reduce((sum, g) => sum + g.costRefusals.length, 0),
    batchLimit: 25,
    ...(scope ? { applyManifest } : {}),
    ...(costReview ? { costReview } : {}),
    ...(costAuthorityUnavailable ? { costAuthorityUnavailable } : {}),
  })
})

async function readAppliedBulkClusterPlan(
  db: ReturnType<typeof getDb>,
  keeperId: number,
  identityKey: string,
  activeDuplicateIds: readonly number[],
): Promise<{ plan: ProductMergeClusterPlan | null; unavailable: boolean }> {
  if (!activeDuplicateIds.length) return { plan: null, unavailable: false }
  const [planResult, invalidHistoryResult] = await db.batch([
    {
      sql: `SELECT id,
          length(CAST(json_extract(payload_json,'$.bulkClusterPlan') AS BLOB)) AS plan_bytes,
          CASE WHEN length(CAST(json_extract(payload_json,'$.bulkClusterPlan') AS BLOB)) <= ${MERGE_PLAN_HISTORY_MAX_PLAN_BYTES}
            THEN json_extract(payload_json,'$.bulkClusterPlan') ELSE NULL END AS plan_json
        FROM undo_snapshots INDEXED BY idx_undo_product_merge_plan_keeper
        WHERE kind='product.merge' AND status='applied' AND json_valid(payload_json)=1
          AND ${MERGE_PLAN_KEEPER_INDEX_SQL}=@keeperId
          AND ${MERGE_PLAN_IDENTITY_INDEX_SQL}=@identityKey
        ORDER BY id DESC
        LIMIT ${MERGE_PLAN_HISTORY_MAX_ROWS_PER_KEEPER_CHUNK + 1}`,
      params: { keeperId, identityKey },
    },
    {
      sql: `SELECT 1 AS invalid_json
        FROM undo_snapshots INDEXED BY idx_undo_product_merge_invalid_json
        WHERE kind='product.merge' AND status='applied' AND json_valid(payload_json)=0
        LIMIT 1`,
      params: {},
    },
  ])
  if ((invalidHistoryResult.results || []).length) return { plan: null, unavailable: true }
  const rows = (planResult.results || []) as Array<{ plan_bytes?: unknown; plan_json?: unknown }>
  if (rows.length > MERGE_PLAN_HISTORY_MAX_ROWS_PER_KEEPER_CHUNK) return { plan: null, unavailable: true }
  const candidates: ProductMergeClusterPlan[] = []
  for (const row of rows) try {
    const planBytes = Number(row.plan_bytes)
    if (!Number.isFinite(planBytes) || planBytes < 0 || planBytes > MERGE_PLAN_HISTORY_MAX_PLAN_BYTES
      || typeof row.plan_json !== 'string') return { plan: null, unavailable: true }
    const plan = parseProductMergeClusterPlan(JSON.parse(row.plan_json))
    if (!plan) return { plan: null, unavailable: true }
    candidates.push(plan)
  } catch { return { plan: null, unavailable: true } }
  return { plan: selectAppliedBulkClusterPlan(candidates, keeperId, identityKey, activeDuplicateIds), unavailable: false }
}

function selectAppliedBulkClusterPlan(
  candidates: readonly ProductMergeClusterPlan[],
  keeperId: number,
  identityKey: string,
  activeDuplicateIds: readonly number[],
): ProductMergeClusterPlan | null {
  if (!activeDuplicateIds.length) return null
  for (const plan of candidates) {
    // A completed old plan is not reused for a newly imported member of the
    // same identity. A partial plan is applicable only while at least one of
    // its original duplicate ids is still active in this group.
    if (plan.keeperId === keeperId && plan.identityKey === identityKey
      && activeDuplicateIds.some((id) => plan.memberIds.includes(id))) return plan
  }
  return null
}

export const MERGE_DUPLICATES_MAX_PRODUCTS_PER_REQUEST = 25
// The runtime counter can stop only between complete identity clusters. A
// first cluster therefore needs its own hard ceiling: an empty fold is already
// 41 D1 statements and six adapter calls, while stock, images and lots add
// more. Two individually capped folds use at most 570 statements, leaving
// headroom under the 700-statement request budget for the catalog scan and
// group guards. Larger clusters remain visible and explicitly blocked
// for a dedicated manifest rather than being split and corrupting their one
// whole-cluster cost mean.
export const MERGE_DUPLICATES_MAX_DUPLICATES_PER_CLUSTER = 2
export const MERGE_DUPLICATES_REQUEST_BUDGET_MS = 20_000
export const MERGE_DUPLICATES_REQUEST_STATEMENT_BUDGET = 700

type MergeDuplicateInterruptionCode = 'merge_budget_reached' | 'merge_infrastructure_interrupted'

// statementCount feeds the pacing estimate (statements per product). callCount is what the per-invocation D1 limit counts:
// a db.batch() is ONE call whatever it holds (D1 limits page). The route compares callCount only when call_counting is ON.
export function createCountedProductMergeDb(db: ReturnType<typeof getDb>): {
  db: ReturnType<typeof getDb>
  statementCount: () => number
  callCount: () => number
} {
  let statements = 0
  let calls = 0
  const counted = Object.create(db) as ReturnType<typeof getDb>
  counted.prepare = ((sql: string) => {
    const prepared = db.prepare(sql)
    return {
      get: (params?: Parameters<typeof prepared.get>[0]) => { statements += 1; calls += 1; return prepared.get(params) },
      all: (params?: Parameters<typeof prepared.all>[0]) => { statements += 1; calls += 1; return prepared.all(params) },
      run: (params?: Parameters<typeof prepared.run>[0]) => { statements += 1; calls += 1; return prepared.run(params) },
    }
  }) as typeof counted.prepare
  counted.batch = (items) => {
    statements += items.length
    calls += 1
    return db.batch(items)
  }
  return { db: counted, statementCount: () => statements, callCount: () => calls }
}

export function shouldPauseProductMergeBeforeGroup(input: {
  completedGroups: number
  completedProducts: number
  elapsedMs: number
  statementCount: number
  nextDuplicateCount: number
}): boolean {
  if (input.completedGroups <= 0) return false
  const averageGroupMs = input.elapsedMs / input.completedGroups
  const predictedNextGroupMs = Math.max(1_000, averageGroupMs)
  const observedStatementsPerProduct = input.statementCount / Math.max(1, input.completedProducts)
  const predictedNextStatements = Math.ceil(Math.max(50, observedStatementsPerProduct) * Math.max(1, input.nextDuplicateCount))
  return input.elapsedMs + predictedNextGroupMs >= MERGE_DUPLICATES_REQUEST_BUDGET_MS
    || input.statementCount + predictedNextStatements > MERGE_DUPLICATES_REQUEST_STATEMENT_BUDGET
}

function isProductMergeInfrastructureError(error: unknown): boolean {
  // The other backend's lost answer or busy database says so by field; its text holds none of D1's words.
  const failure = error as { name?: unknown; code?: unknown; retryable?: unknown; lostAnswer?: unknown } | null
  if (failure?.lostAnswer === true || (failure?.name === 'SqlError' && (failure.code === 'outcome_unknown' || failure.retryable === true))) return true
  return /D1 DB is overloaded|Requests queued for too long|database is locked|network|timeout|timed out|too many requests|busy|reset|ECONNRESET|fetch failed|internal error|D1_ERROR/i
    .test(error instanceof Error ? error.message : String(error))
}

function productMergeInterruptionMessage(code: MergeDuplicateInterruptionCode): string {
  return code === 'merge_budget_reached'
    ? 'This safe chunk finished before the next duplicate group started. Processing can continue under the same confirmed run.'
    : 'The database became busy after completed groups were saved. Review the refreshed preview and choose Merge again to continue.'
}

app.post('/merge-duplicates', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'merge_duplicates') !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const countedDb = createCountedProductMergeDb(getDb(c.env))
  const db = countedDb.db
  const mergeMetrics = (c as unknown as { get(key: string): unknown }).get('requestMetrics') as import('../lib/requestMetrics').RequestMetrics | undefined
  const callCounting = (await mergeMetrics?.callCounting?.()) === true
  const requestBody: Record<string, unknown> = await c.req.json<Record<string, unknown>>().catch(() => ({}))
  const modernCostReview = Object.hasOwn(requestBody, 'cost_review')
  const approvedCostReview = modernCostReview ? await parseBulkCostReview(requestBody.cost_review) : null
  if (modernCostReview && !approvedCostReview) return c.json({ code:'invalid_resolve_plan' },400)
  if (modernCostReview && getPlanLimits(c.env).d1QueriesPerInvocation < 100) return c.json({ code:'resolve_plan_budget' },409)
  const rawScope = requestBody.scope
  if (rawScope !== undefined && rawScope !== LEADING_ZERO_MERGE_SCOPE) {
    return c.json({ success: false, error: 'Unsupported duplicate merge scope.' }, 400)
  }
  const scope = rawScope === LEADING_ZERO_MERGE_SCOPE ? LEADING_ZERO_MERGE_SCOPE : null
  let scopedManifestGroups: LeadingZeroMergeManifestGroup[] | null = null
  let scopedManifestDigest: string | null = null
  if (scope) {
    const allowedKeys = new Set(['scope', 'manifest_version', 'manifest_digest', 'groups', 'client_request_id', 'cost_review'])
    const unknownKeys = Object.keys(requestBody).filter((key) => !allowedKeys.has(key))
    scopedManifestGroups = parseLeadingZeroManifestGroups(requestBody.groups)
    scopedManifestDigest = typeof requestBody.manifest_digest === 'string' ? requestBody.manifest_digest : null
    if (unknownKeys.length || requestBody.manifest_version !== LEADING_ZERO_MERGE_MANIFEST_VERSION
      || !scopedManifestGroups || !scopedManifestDigest || !/^sha256-[a-f0-9]{64}$/.test(scopedManifestDigest)) {
      return c.json({ success: false, error: 'A valid bounded leading-zero preview manifest is required.' }, 400)
    }
  }
  const rawRequestId = String(requestBody.client_request_id || '').trim()
  const requestId = rawRequestId && rawRequestId.length <= 120 ? rawRequestId : null
  const requestStartedAt = Date.now()
  const detectedGroups = await findDuplicateProductGroups(db)
  if (approvedCostReview?.groups.length) {
    const activeRows = await db.prepare('SELECT id,is_active FROM products WHERE id IN (SELECT value FROM json_each(@ids))')
      .all<{id:number;is_active:number}>({ids:JSON.stringify(approvedCostReview.groups.flatMap(group=>group.member_ids))})
    const active = new Map(activeRows.map(row=>[row.id,Number(row.is_active)]))
    for (const approved of approvedCostReview.groups) {
      if (!detectedGroups.some(group=>group.canonical.id===approved.keeper_id)
        && (active.get(approved.keeper_id)!==1 || approved.member_ids.some(id=>id!==approved.keeper_id && active.get(id)!==0))) {
        return c.json({code:'merge_state_conflict',error:'The approved group changed. Review it before continuing.'},409)
      }
    }
  }
  let groups = approvedCostReview ? detectedGroups.filter(group=>approvedCostReview.groups.some(approved=>approved.keeper_id===group.canonical.id)) : detectedGroups
  const scopedApprovedGraphs = new Map<number, LeadingZeroApprovedGraph>()
  const scopedApprovedPlans = new Map<number, { plan: ProductMergeClusterPlan; resumed: boolean }>()
  let scopedCatalogForAtomic: DuplicatePreviewCatalog | null = null
  if (scope) {
    const leadingZeroGroups = groups.filter(isLeadingZeroDuplicateGroup)
    const byKeeperId = new Map(leadingZeroGroups.map((group) => [group.canonical.id, group]))
    const requestedGroups: DuplicateProductGroup[] = []
    for (const manifestGroup of scopedManifestGroups!) {
      const group = byKeeperId.get(manifestGroup.keeper_id)
      const currentMemberIds = group
        ? [group.canonical.id, ...group.duplicates.map((member) => member.id)].sort((a, b) => a - b)
        : []
      if (!group || currentMemberIds.length !== manifestGroup.member_ids.length
        || currentMemberIds.some((id, index) => id !== manifestGroup.member_ids[index])) {
        return c.json({ success: false, error: 'The leading-zero merge group changed. Refresh the preview; nothing was merged.' }, 409)
      }
      requestedGroups.push(group)
    }
    const scopedCatalog = await readDuplicatePreviewCatalog(db, requestedGroups)
    scopedCatalogForAtomic = scopedCatalog
    const crossNameCollisionKeys = await readLeadingZeroCrossNameCollisionKeys(db, requestedGroups)
    if (requestedGroups.some((group) => crossNameCollisionKeys.has(identityBarcodeKey(group.canonical.barcode)))) {
      return c.json({ success: false, error: 'A folded barcode now belongs to more than one exact product name. Nothing was merged.' }, 409)
    }
    if (requestedGroups.some((group) => hasCachedStockMismatch(group, scopedCatalog))) {
      return c.json({ success: false, error: 'Cached product stock no longer matches branch stock. Nothing was merged.' }, 409)
    }
    const scopedSnapshots = await readLeadingZeroGraphSnapshots(db, requestedGroups)
    const currentDigest = await productConflictSha256(leadingZeroManifestState(requestedGroups, scopedCatalog, scopedSnapshots))
    if (currentDigest !== scopedManifestDigest) {
      return c.json({ success: false, error: 'The leading-zero merge preview is stale. Refresh it; nothing was merged.' }, 409)
    }
    for (const group of requestedGroups) {
      const graph = scopedSnapshots.get(productMergeCaseKey(group.canonical.id, group.duplicates[0].id))
      if (!graph) return c.json({ success: false, error: 'The leading-zero merge graph is incomplete. Nothing was merged.' }, 409)
      scopedApprovedGraphs.set(group.canonical.id, graph)
      const ids = [group.canonical.id, ...group.duplicates.map((member) => member.id)]
      const moneyRows = ids.map((id) => scopedCatalog.moneyByProductId.get(id)).filter((row): row is Record<string, unknown> => !!row)
      if (moneyRows.length !== ids.length) return c.json({ success: false, error: 'The leading-zero merge pricing is incomplete. Nothing was merged.' }, 409)
      const identityKey = duplicateGroupIdentityKey(group)
      const persistedPlan = selectAppliedBulkClusterPlan(
        scopedCatalog.appliedPlansByKeeperId.get(group.canonical.id) || [], group.canonical.id, identityKey,
        group.duplicates.map((member) => member.id),
      )
      scopedApprovedPlans.set(group.canonical.id, {
        plan: persistedPlan || createProductMergeClusterPlan(identityKey, group.canonical.id, moneyRows),
        resumed: Boolean(persistedPlan),
      })
    }
    groups = requestedGroups
  }
  const costReviewedGroups = new Map<number, Awaited<ReturnType<typeof readBulkCostReviews>>[number]>()
  if (approvedCostReview && groups.length) {
    for (const group of groups) {
      const approved = approvedCostReview.groups.find(row=>row.keeper_id===group.canonical.id)
      const members = [group.canonical.id,...group.duplicates.map(row=>row.id)].sort((a,b)=>a-b)
      if (!approved || members.length!==approved.member_ids.length || members.some((id,index)=>id!==approved.member_ids[index])) {
        return c.json({ code:'merge_state_conflict', error:'This group changed or was partly merged. Review the remaining group before continuing.' },409)
      }
      group.duplicates.sort((a,b)=>a.id-b.id)
    }
    const members = new Set(groups.flatMap(group=>[group.canonical.id,...group.duplicates.map(row=>row.id)]))
    if ((callCounting ? countedDb.callCount() : countedDb.statementCount())+Math.ceil(members.size/80)*8 > getPlanLimits(c.env).d1QueriesPerInvocation) return c.json({ code:'resolve_plan_budget' },409)
    try {
      const reviews = await readBulkCostReviews(db,groups)
      for (const review of reviews) {
        if (review.approval.reviewed_digest!==approvedCostReview.groups.find(row=>row.keeper_id===review.approval.keeper_id)?.reviewed_digest) return c.json({ code:'merge_state_conflict' },409)
        costReviewedGroups.set(review.approval.keeper_id,review)
      }
    } catch (error) {
      if (error instanceof MergeCostPreviewUnavailableError) return c.json({ code:error.code },409)
      throw error
    }
  }
  const remainingProductsBefore = groups.reduce((sum, group) => sum + group.duplicates.length, 0)
  if (!groups.length) {
    return c.json({
      success: true, complete: true, stalled: false, madeProgress: false,
      ...(scope ? { scope } : {}), batchLimit: 25, mergedGroups: 0, mergedProducts: 0,
      remainingProductsBefore: 0, remainingProducts: 0,
      remainingGroupCount: 0, maxAdditionalRequests: 0, requestId, processedCaseKeys: [], actionHistoryIds: [], mergeOperationIds: [], undoPendingOperationIds: [], undoPendingCount: 0, groups: [], refusals: [],
    })
  }
  if (getActionTier(user, 'products', 'image') !== 'full' && await productMergeChangesImages(
    db,
    groups.flatMap((group) => group.duplicates.map((discarded) => ({ keeper: group.canonical, discarded }))),
  )) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }

  const branchRows = await db.prepare('SELECT id, name FROM branches').all<{ id: number; name: string }>({})
  const branchNameById = new Map<number, string>(branchRows.map((b) => [b.id, b.name]))
  const complexMultiClusterProductIds = await readMultiClusterComplexProductIds(db, groups)

  const groupSummaries: Array<{
    canonicalId: number
    canonicalName: string | null
    mergedIds: number[]
    mergedNames: (string | null)[]
  }> = []
  let mergedProductsCount = 0
  const actionHistoryIds: number[] = []
  const mergeOperationIds: string[] = []
  const undoPendingOperationIds: string[] = []
  const processedCaseKeys: string[] = []
  let undoPendingCount = 0
  let completedGroupsForBudget = 0
  let interruptionCode: MergeDuplicateInterruptionCode | null = null
  // Pairs this run REFUSED and left exactly as they were. Same rule as the
  // pair route's 409s, because "merge these two" cannot mean one thing in the
  // review dialog and another in the bulk run: a cost pair too far apart to
  // be one cost needs a person, and a product still inside a reversible
  // stock-in session must not have that session broken underneath it.
  const refusals: Array<{ caseKey: string; keeperId: number; mergedId: number; mergedName: string | null; code: string; error: string }> = []
  // Bounded, resumable work: each request commits at most this many products.
  mergeGroups: try {
    for (const group of groups) {
      if (mergedProductsCount > 0 && mergedProductsCount + group.duplicates.length > MERGE_DUPLICATES_MAX_PRODUCTS_PER_REQUEST) break
      const elapsedMs = Date.now() - requestStartedAt
      if (shouldPauseProductMergeBeforeGroup({
        completedGroups: completedGroupsForBudget,
        completedProducts: mergedProductsCount,
        elapsedMs,
        statementCount: countedDb.statementCount(),
        nextDuplicateCount: group.duplicates.length,
      })) {
        interruptionCode = 'merge_budget_reached'
        break
      }
      const canonicalId = group.canonical.id
      const canonicalName = group.canonical.name
      const mergedIds: number[] = []
      const mergedNames: (string | null)[] = []

    if (group.duplicates.length > MERGE_DUPLICATES_MAX_DUPLICATES_PER_CLUSTER) {
      for (const dup of group.duplicates) {
        refusals.push({
          caseKey: productMergeCaseKey(canonicalId, dup.id),
          keeperId: canonicalId,
          mergedId: dup.id,
          mergedName: dup.name,
          code: 'cluster_exceeds_atomic_limit',
          error: `This ${group.duplicates.length + 1}-row identity cluster exceeds the safe atomic merge limit and needs a dedicated manifest.`,
        })
      }
      continue
    }
    if (group.duplicates.length > 1
      && [canonicalId, ...group.duplicates.map((duplicate) => duplicate.id)]
        .some((id) => complexMultiClusterProductIds.has(id))) {
      for (const dup of group.duplicates) {
        refusals.push({
          caseKey: productMergeCaseKey(canonicalId, dup.id),
          keeperId: canonicalId,
          mergedId: dup.id,
          mergedName: dup.name,
          code: 'cluster_requires_manifest',
          error: 'This multi-row identity cluster has linked stock or history. It remains unchanged and needs a dedicated manifest.',
        })
      }
      continue
    }

    // Known blockers are checked for the complete identity cluster before the
    // first member is changed. A cluster is one economics decision; merging
    // the easy members while leaving a blocked member would create a partial
    // synthetic keeper and make a later retry financially ambiguous.
    let groupBlocker: { code: string; error: string } | null = null
    for (const dup of group.duplicates) {
      const identity = await readMergeIdentityDiff(db, canonicalId, dup.id)
      if (!identity.same) {
        groupBlocker = { code: 'incompatible_product_identity', error: 'A product identity changed; this whole group remains unchanged.' }
        break
      }
    }
    if (groupBlocker) {
      for (const dup of group.duplicates) refusals.push({ caseKey: productMergeCaseKey(canonicalId, dup.id), keeperId: canonicalId, mergedId: dup.id, mergedName: dup.name, ...groupBlocker })
      continue
    }

    const ids = [canonicalId, ...group.duplicates.map((item) => item.id)]
    const moneyRows = await selectInChunks(ids, 0, (chunk) => {
      const { sql, params } = buildInClause('id', chunk)
      return db.prepare(`SELECT id, updated_at, ${[...MERGE_COST_FIELDS, ...MERGE_PRICE_FIELDS].join(', ')} FROM products WHERE id IN (${sql})`)
        .all<Record<string, unknown>>(params)
    })
    if (moneyRows.length !== ids.length) {
      for (const dup of group.duplicates) refusals.push({ caseKey: productMergeCaseKey(canonicalId, dup.id), keeperId: canonicalId, mergedId: dup.id, mergedName: dup.name, code: 'merge_state_conflict', error: 'A product disappeared while this group was being planned; the group remains unchanged.' })
      continue
    }
    const identityKey = JSON.stringify([normalizeProductGroupName(canonicalName), identityBarcodeKey(group.canonical.barcode)])
    let clusterPlan: ProductMergeClusterPlan
    // Legacy path equivalence retained: resumedCluster: Boolean(persistedPlan).
    // Scoped manifests carry that same fact in their approved-plan record.
    let resumedCluster = false
    if (scope) {
      const approved = scopedApprovedPlans.get(canonicalId)
      if (!approved) {
        for (const dup of group.duplicates) refusals.push({ caseKey: productMergeCaseKey(canonicalId, dup.id), keeperId: canonicalId, mergedId: dup.id, mergedName: dup.name, code: 'merge_state_conflict', error: 'The approved leading-zero plan is unavailable; nothing was merged.' })
        continue
      }
      const currentById = new Map(moneyRows.map((row) => [Number(row.id), row]))
      const hasOutsider = ids.some((id) => !approved.plan.memberIds.includes(id))
      const keeperMatches = approved.resumed
        ? productMergePlanKeeperMatches(approved.plan, currentById.get(canonicalId) || {},
          (await readDerivedCatalogCosts(db, [canonicalId])).get(canonicalId))
        : productMergePlanSourceMemberMatches(approved.plan, currentById.get(canonicalId) || {})
      const sourcesMatch = group.duplicates.every((dup) => productMergePlanSourceMemberMatches(approved.plan, currentById.get(dup.id) || {}))
      if (hasOutsider || !keeperMatches || !sourcesMatch) {
        for (const dup of group.duplicates) refusals.push({ caseKey: productMergeCaseKey(canonicalId, dup.id), keeperId: canonicalId, mergedId: dup.id, mergedName: dup.name, code: 'merge_cluster_plan_conflict', error: 'This partially saved identity group changed after its original plan. Review it before resuming; no further member was merged.' })
        continue
      }
      clusterPlan = approved.plan
      resumedCluster = approved.resumed
    } else {
      const persistedPlanLookup = await readAppliedBulkClusterPlan(db, canonicalId, identityKey, group.duplicates.map((dup) => dup.id))
      if (persistedPlanLookup.unavailable) {
        for (const dup of group.duplicates) refusals.push({
          caseKey: productMergeCaseKey(canonicalId, dup.id), keeperId: canonicalId,
          mergedId: dup.id, mergedName: dup.name, code: 'merge_plan_history_unavailable',
          error: 'Saved merge-plan history could not be read within its safety limit. This whole group remains unchanged until the history is repaired or reconciled.',
        })
        continue
      }
      const persistedPlan = persistedPlanLookup.plan
      if (persistedPlan) {
        const currentById = new Map(moneyRows.map((row) => [Number(row.id), row]))
        const hasOutsider = ids.some((id) => !persistedPlan.memberIds.includes(id))
        const keeperMatches = productMergePlanKeeperMatches(persistedPlan, currentById.get(canonicalId) || {},
          (await readDerivedCatalogCosts(db, [canonicalId])).get(canonicalId))
        const sourcesMatch = group.duplicates.every((dup) => productMergePlanSourceMemberMatches(persistedPlan, currentById.get(dup.id) || {}))
        if (hasOutsider || !keeperMatches || !sourcesMatch) {
          for (const dup of group.duplicates) refusals.push({ caseKey: productMergeCaseKey(canonicalId, dup.id), keeperId: canonicalId, mergedId: dup.id, mergedName: dup.name, code: 'merge_cluster_plan_conflict', error: 'This partially saved identity group changed after its original plan. Review it before resuming; no further member was merged.' })
          continue
        }
        clusterPlan = persistedPlan
        resumedCluster = true
      } else {
        clusterPlan = createProductMergeClusterPlan(identityKey, canonicalId, moneyRows)
      }
    }
    const economics = resolveProductMergeClusterPlanEconomics(clusterPlan)
    if (economics.issues.length) {
      const message = productMergeNumericError(economics.issues)
      for (const dup of group.duplicates) refusals.push({ caseKey: productMergeCaseKey(canonicalId, dup.id), keeperId: canonicalId, mergedId: dup.id, mergedName: dup.name, code: 'invalid_merge_numeric', error: message })
      continue
    }

    // The complete immutable member/economics plan is stored in every
    // successful case's atomic snapshot. If a later case fails after an
    // earlier one committed, the next request recovers the original raw
    // DISTINCT costs instead of averaging the synthetic keeper again.
    let priorCostOperation: string | null = null
    for (const dup of group.duplicates) {
      let stopAfterCommittedCase = false
      try {
        const costGuards: AtomicMergeStatement[] = []
        const costReviewed = costReviewedGroups.get(canonicalId)
        if (costReviewed) {
          if (priorCostOperation) {
            const saved = await db.prepare(`SELECT id,status,payload_json FROM undo_snapshots WHERE kind='product.merge'
              AND json_extract(payload_json,'$.operationId')=@operationId ORDER BY id DESC LIMIT 1`)
              .get<{id:number;status:string;payload_json:string}>({operationId:priorCostOperation})
            if (!saved || saved.status!=='applied') throw new Error('merge_state_conflict')
            costGuards.push(await mergeCostContinuationGuard(db,JSON.parse(saved.payload_json) as MergeReversal,saved.id,saved.payload_json))
            costGuards.push(...mergeReviewGroupGuards(costReviewed.graph,group.duplicates.slice(mergedIds.length).map(row=>row.id)))
          } else costGuards.push(...mergeReviewGroupGuards(costReviewed.graph,ids))
        }
        const operationId = crypto.randomUUID()
        const result = await foldDuplicateProductInto(
          c.env, db, user,
          { id: canonicalId, name: canonicalName },
          dup,
          branchNameById,
          'bounded duplicate cleanup',
          'merge',
          economics,
          {
            operationId,
            bulkClusterPlan: clusterPlan,
            resumedCluster: resumedCluster || mergedIds.length > 0,
            preStatements: [...costGuards,...(scope && scopedApprovedGraphs.has(canonicalId)
              ? leadingZeroScopeAtomicAssertions(group,scopedApprovedGraphs.get(canonicalId)!,scopedCatalogForAtomic!.cachedStockByProductId) : [])],
            ...(scope ? {
              preparedSnapshot: scopedApprovedGraphs.get(canonicalId)?.snapshot,
              preparedDependentLotSnapshots: scopedApprovedGraphs.get(canonicalId)?.dependentLots,
            } : {}),
          },
        )
        if (result.actionHistoryId) actionHistoryIds.push(result.actionHistoryId)
        if (result.operationId) mergeOperationIds.push(result.operationId)
        priorCostOperation = result.operationId
        if (!result.undoReady) {
          undoPendingCount += 1
          if (result.operationId) undoPendingOperationIds.push(result.operationId)
          stopAfterCommittedCase = true
        }
      } catch (error) {
        if (isProductMergeInfrastructureError(error)) {
          if (mergedIds.length > 0) {
            groupSummaries.push({ canonicalId, canonicalName, mergedIds, mergedNames })
            completedGroupsForBudget += 1
          }
          interruptionCode = 'merge_infrastructure_interrupted'
          break mergeGroups
        }
        const conflict = /merge_state_conflict|merge_identity_conflict|merge_cluster_plan_conflict/.test(String(error))
        const stockError = productStockGuardError(error)
        const exceedsBudget = MERGE_BUDGET_ERROR.test(String(error))
        const retry = String(error).includes(MERGE_CONFLICT_RETRY)
        refusals.push({
          caseKey: productMergeCaseKey(canonicalId, dup.id),
          keeperId: canonicalId,
          mergedId: dup.id,
          mergedName: dup.name,
          code: stockError ? stockError.code : retry ? MERGE_CONFLICT_RETRY : conflict ? 'merge_state_conflict' : exceedsBudget ? 'merge_case_exceeds_safe_limit' : 'merge_failed',
          error: stockError ? stockError.message : retry
            ? MERGE_CONFLICT_RETRY_MESSAGE
            : conflict
              ? 'The product changed during this case; refresh and resume.'
              : exceedsBudget
                ? 'This product has too many linked stock or history rows for one safe merge case and remains unchanged.'
                : String(error),
        })
        break
      }
      mergedIds.push(dup.id)
      mergedNames.push(dup.name)
      processedCaseKeys.push(productMergeCaseKey(canonicalId, dup.id))
      mergedProductsCount += 1
      if (stopAfterCommittedCase) {
        groupSummaries.push({ canonicalId, canonicalName, mergedIds, mergedNames })
        completedGroupsForBudget += 1
        interruptionCode = 'merge_infrastructure_interrupted'
        break mergeGroups
      }
    }

      groupSummaries.push({ canonicalId, canonicalName, mergedIds, mergedNames })
      if (mergedIds.length > 0) completedGroupsForBudget += 1
      if (mergedProductsCount >= MERGE_DUPLICATES_MAX_PRODUCTS_PER_REQUEST) break
    }
  } catch (error) {
    if (mergedProductsCount <= 0) throw error
    interruptionCode = 'merge_infrastructure_interrupted'
  }

  if (approvedCostReview && mergedProductsCount===0 && refusals.some(row=>row.code==='merge_state_conflict')) {
    return c.json({ success:false,code:'merge_state_conflict',refusals },409)
  }
  let remainingGroups: Awaited<ReturnType<typeof findDuplicateProductGroups>> | null = null
  if (!interruptionCode) {
    try {
      const refreshedGroups = await findDuplicateProductGroups(db)
      remainingGroups = scope || approvedCostReview
        ? refreshedGroups.filter((group) => groups.some((selected) => selected.canonical.id === group.canonical.id))
        : refreshedGroups
    } catch (error) {
      if (mergedProductsCount <= 0) throw error
      interruptionCode = 'merge_infrastructure_interrupted'
    }
  }
  const remainingProducts = remainingGroups
    ? remainingGroups.reduce((sum, group) => sum + group.duplicates.length, 0)
    : null
  const madeProgress = remainingProducts == null
    ? mergedProductsCount > 0
    : remainingProducts < remainingProductsBefore
  const refusedCaseKeys = new Set(refusals.map((refusal) => refusal.caseKey))
  const onlyRefusedCasesRemain = remainingGroups != null && remainingGroups.every((group) =>
    group.duplicates.every((duplicate) => refusedCaseKeys.has(productMergeCaseKey(group.canonical.id, duplicate.id))))
  const complete = remainingProducts === 0
  const stalled = !complete && !onlyRefusedCasesRemain && remainingProducts != null && remainingProducts > 0 && !madeProgress

  await bumpVersion(c.env, 'products') // awaited: the duplicates review re-reads the cached list right after this response
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update' }))
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'update' }))
  return c.json({
    success: true,
    ...(scope ? { scope, requiresFreshPreview: true } : {}),
    complete,
    blockedOnly: onlyRefusedCasesRemain,
    interrupted: interruptionCode != null,
    interruptionCode,
    error: interruptionCode ? productMergeInterruptionMessage(interruptionCode) : undefined,
    stalled,
    madeProgress,
    batchLimit: MERGE_DUPLICATES_MAX_PRODUCTS_PER_REQUEST,
    mergedGroups: groupSummaries.filter((group) => group.mergedIds.length > 0).length,
    mergedProducts: mergedProductsCount,
    remainingProductsBefore,
    remainingProducts,
    remainingGroupCount: remainingGroups?.length ?? null,
    maxAdditionalRequests: interruptionCode === 'merge_budget_reached'
      ? groups.length
      : remainingGroups?.length ?? null,
    requestId,
    processedCaseKeys,
    groups: groupSummaries,
    // What this run deliberately did NOT do. An empty array is the normal
    // answer; a non-empty one is work left for a person, and the UI says so.
    refusals,
    actionHistoryIds,
    mergeOperationIds,
    undoPendingOperationIds,
    undoPendingCount,
  })
})

// ---------------------------------------------------------------------------
// Products → Duplicates review section ("possibly the same" residue).
// Where /merge-duplicates auto-merges rows PROVABLY identical under THE
// identity rule, these three routes back the human review of the looser
// classes the Aug 30 production audit surfaced (same real barcode with
// differing details; same display name with different barcodes): a live
// sweep to look at, a per-cluster dismissal ("reviewed, genuinely two
// items"), and a one-pair merge where the REVIEWER picks the keeper.
// Same permission as the auto-merge -- it is the same kind of action.
// ---------------------------------------------------------------------------
// The cached groups with every member's displayed values read live by primary key. Null when a member no longer is what the group was built from (renamed,
// re-barcoded, deactivated, now a group parent): the caller recomputes, so a write that never announced itself cannot keep a stale group on screen.
async function readLiveClusterMembers(env: Env, ids: readonly number[]): Promise<PossiblySameProductEntry[]> {
  // One statement whatever the number of members, seeking by primary key: the unary + keeps the planner off the is_active index (a walk of every active product).
  return getDb(env).prepare(`SELECT p.id, p.name, p.barcode, p.cost_price_usd, p.cost_price_khr, p.selling_price_usd, p.image_path,
      COALESCE((SELECT SUM(bs.quantity) FROM branch_stock bs WHERE bs.product_id = p.id), 0) AS stock_quantity
    FROM products p WHERE p.id IN (SELECT value FROM json_each(@ids)) AND ${catalogProductSql('p', false)} AND COALESCE(p.is_group, 0) = 0`).all<PossiblySameProductEntry>({ ids: JSON.stringify(ids) })
}

async function withLiveClusterMembers(env: Env, clusters: PossiblySameProductCluster[]): Promise<PossiblySameProductCluster[] | null> {
  const ids = [...new Set(clusters.flatMap((cluster) => cluster.products.map((member) => Number(member.id))))]
  if (!ids.length) return clusters
  const rows = await readLiveClusterMembers(env, ids)
  const live = new Map(rows.map((row) => [Number(row.id), row]))
  for (const cluster of clusters) {
    for (const member of cluster.products) {
      const row = live.get(Number(member.id))
      if (!row || row.name !== member.name || row.barcode !== member.barcode) return null
    }
  }
  return clusters.map((cluster) => ({
    ...cluster,
    products: cluster.products.map((member) => {
      const row = live.get(Number(member.id))!
      return { ...member, cost_price_usd: row.cost_price_usd, cost_price_khr: row.cost_price_khr, selling_price_usd: row.selling_price_usd, stock_quantity: row.stock_quantity, image_path: row.image_path }
    }),
  }))
}

// The same_barcode clusters of the sweep (findPossiblySameProductClusters) that hold one of these products, by a seek per barcode instead of a read of every product: the Products list asks for the rows it shows. The
// index holds the barcode without spaces, hyphens and leading zeros, so a seek also finds rows spelled otherwise; the grouping is the sweep's own (the trimmed barcode). Members come back
// with the sweep's identityOnly placeholders.
async function findSameBarcodeClusters(db: ReturnType<typeof getDb>, ids: readonly number[]): Promise<PossiblySameProductCluster[]> {
  const rows = await db.prepare(`
    SELECT p.id, p.name, p.barcode FROM products p
    WHERE ${normalizedBarcodeSql('p.barcode')} IN (
        SELECT ${normalizedBarcodeSql('l.barcode')} FROM json_each(@ids) j CROSS JOIN products l ON l.id = j.value WHERE length(trim(l.barcode)) >= ${MIN_REAL_BARCODE_LENGTH})
      AND +p.is_active = 1 AND COALESCE(p.is_group, 0) = 0
  `).all<{ id: number; name: string | null; barcode: string | null }>({ ids: JSON.stringify(ids) })
  const asked = new Set(ids)
  const byBarcode = new Map<string, typeof rows>()
  for (const row of rows.sort((a, b) => a.id - b.id)) {
    const barcode = String(row.barcode || '').trim()
    if (barcode.length >= MIN_REAL_BARCODE_LENGTH) byBarcode.set(barcode, [...(byBarcode.get(barcode) ?? []), row])
  }
  const shared = [...byBarcode].filter(([, group]) => group.length > 1 && group.some((row) => asked.has(row.id)))
  if (!shared.length) return []
  const kept = await db.prepare(`SELECT cluster_value FROM product_duplicate_dismissals WHERE cluster_type = 'barcode' AND cluster_value IN (SELECT value FROM json_each(@values))`)
    .all<{ cluster_value: string }>({ values: JSON.stringify(shared.map(([barcode]) => barcode)) })
  const dismissed = new Set(kept.map((row) => row.cluster_value))
  return shared.filter(([barcode]) => !dismissed.has(barcode)).map(([value, group]) => ({
    type: 'barcode', value, severity: 'same_barcode',
    products: group.map((row) => ({ ...row, cost_price_usd: null, cost_price_khr: null, selling_price_usd: null, stock_quantity: null, image_path: null })),
  }))
}

app.get('/possible-duplicates', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'merge_duplicates') !== 'full') {
    return c.json({ success: false, error: 'You do not have permission to perform this action' }, 403)
  }
  // ?rulings=1 and ?members=: for a page that groups the names and barcodes it holds itself (frontend utils/productConflictGroups.ts): every "keep separate" ruling, and what a
  // group shows of these products, read live.
  if (c.req.query('rulings') !== undefined) {
    const rulings = await getDb(c.env).prepare('SELECT cluster_type, cluster_value FROM product_duplicate_dismissals').all<{ cluster_type: string; cluster_value: string }>({})
    return c.json({ success: true, rulings: rulings.map((row) => [row.cluster_type, row.cluster_value]) })
  }
  // ?ids=: only the same-barcode groups of these products, read live. The Products list marks its rows with it.
  const members = c.req.query('members')
  const asked = members ?? c.req.query('ids')
  if (asked !== undefined) {
    const ids = [...new Set(asked.split(',').map(Number))]
    if (ids.length > 2_000 || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) return c.json({ success: false, error: 'ids must be product ids' }, 400)
    if (members !== undefined) return c.json({ success: true, members: await readLiveClusterMembers(c.env, ids) })
    return c.json({ success: true, clusters: await withLiveClusterMembers(c.env, await findSameBarcodeClusters(getDb(c.env), ids)) ?? [] })
  }
  // Which products look the same depends on products rows and the dismissals, never on stock, so the groups are keyed on the products version alone and live for
  // possibleDuplicatesCacheSeconds. A hit re-reads what a group shows (stock, cost, price, image) live, and a group whose member changed identity or left the
  // catalogue without announcing it is recomputed instead of served.
  // A miss clusters on identity columns alone (no branch_stock join over every product) and, like a hit, reads its members' stock, cost, price and image live.
  const cached = await cachedJsonResponse(new Request(c.req.url, { method: 'GET' }), c.executionCtx,
    await catalogReadVersion(c.env, ['products']), getPlanLimits(c.env).possibleDuplicatesCacheSeconds, async () => {
      return findPossiblySameProductClusters(getDb(c.env), { identityOnly: true })
    }, cacheIdentity(c))
  const clusters = (await withLiveClusterMembers(c.env, cached)) ?? await findPossiblySameProductClusters(getDb(c.env))
  return c.json({ success: true, clusters })
})

// The "Keep both" rulings the client needs to decide which unmerged twins still get the Duplicate tag: a twin cluster that every Conflicts cluster holding it has been
// dismissed from is not listed there any more, so it must not be flagged (frontend utils/productTwinDismissals.ts holds the client rule). Anyone who can run a product
// search sees the tag, so the audience is the search index's, not the Conflicts tab's. Keyed on the products version alone (create/edit/merge/delete/import/undo and every
// dismissal advance it) and read as one covering-index SELECT per miss; a hit reads nothing.
app.get('/duplicate-dismissals', async (c) => {
  const denial = productSearchIndexDenialReason(c.get('user'))
  // The code is how the client tells this role refusal from any other 403 (an edge layer's block page, a forced password change): only this one is final for the account.
  if (denial) return c.json({ success: false, error: denial, code: 'twin_dismissals_denied' }, 403)
  const dismissals = await cachedJsonResponse(new Request(c.req.url, { method: 'GET' }), c.executionCtx,
    await catalogReadVersion(c.env, ['products']), getPlanLimits(c.env).possibleDuplicatesCacheSeconds, () => listTwinDismissals(getDb(c.env)), cacheIdentity(c))
  return c.json({ success: true, dismissals })
})

// Conflicts' other sections: products with an unknown cost (catalog, received dates, held damaged lots, unproven old $0), no barcode and
// placeholder "0" barcodes (lib/productDataGaps.ts holds the rules). Same gate as the sweep above, which is what shows the tab; the
// unknown-cost list and count are cost data, so they also need product_cost_view (a role without it gets the barcode counts only).
// The counts are cached on the products+stock version; a page reads index entries after the cursor.
function denyDataGaps(c: Context<{ Bindings: Env; Variables: { user: SessionUser } }>) {
  const user = c.get('user')
  // Review tier reads the lists too: it can ask for a decision (owner, 27 Oct 2026), and the admin approves it. View tier reads and
  // gets no decision button (the write route below refuses it). Only 'none' is refused here.
  if (getActionTier(user, 'products', 'merge_duplicates') === 'none') {
    return c.json({ success: false, error: 'You do not have permission to perform this action' }, 403)
  }
  return null
}

// Conflicts: the received dates of every product that name no supplier (lib/noSupplierDates.ts). Supplier names and their
// gaps are for those who may see suppliers; giving one is POST /:id/suppliers/backfill, which asks for its own rights.
app.get('/no-supplier-dates', async (c) => {
  const denied = denyDataGaps(c)
  if (denied) return denied
  if (!canViewSupplier(c.get('user'))) return c.json(SUPPLIER_VIEW_REFUSAL, 403)
  const { listNoSupplierDates, listProductNoSupplierDates } = await import('../lib/noSupplierDates')
  const productId = Number(c.req.query('productId')) || 0
  if (productId) return c.json({ success: true, items: await listProductNoSupplierDates(getDb(c.env), productId), next: null })
  return c.json({ success: true, ...await listNoSupplierDates(getDb(c.env), { after: c.req.query('after') }) })
})

app.get('/data-gaps/counts', async (c) => {
  const denied = denyDataGaps(c)
  if (denied) return denied
  const counts = await cachedJsonResponse(new Request(c.req.url, { method: 'GET' }), c.executionCtx,
    await catalogReadVersion(c.env, ['products', 'stock']), 300, () => countProductDataGaps(getDb(c.env), true), cacheIdentity(c))
  if (canViewAcquisitionCosts(c.get('user'))) return c.json({ success: true, counts })
  const { unknown_cost: _hidden, ...visible } = counts
  return c.json({ success: true, counts: visible })
})

// Products with missing details and the category names to change (lib/productFillDetails.ts). Cached like the counts; the stored
// proposals' version is part of the key, so a load or a removal shows at once.
app.get('/data-gaps/missing', async (c) => {
  const denied = denyDataGaps(c)
  if (denied) return denied
  const key = new URL(c.req.url)
  key.searchParams.set('proposals', await proposalsVersion(c.env.ASSETS))
  const missing = await cachedJsonResponse(new Request(key, { method: 'GET' }), c.executionCtx,
    await catalogReadVersion(c.env, ['products', 'stock']), 300, async () => {
      const proposals = await readProposals(c.env.ASSETS)
      return { ...await listMissingDetails(getDb(c.env), proposals), proposals: proposals ? { fill: proposals.fill.length, names: proposals.names.length } : null }
    }, cacheIdentity(c))
  return c.json({ success: true, ...missing })
})

// Fills only a field that is still empty (or renames a category that still has its old name); a product changed meanwhile is skipped
// and named. Same right as the other lookup changes; a barcode is the product's own field, so it also needs products edit.
app.post('/data-gaps/fill', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'manage_lookups') !== 'full') {
    return c.json({ success: false, error: 'You do not have permission to perform this action' }, 403)
  }
  try {
    const { items, step_id } = parseProductFillBody(await c.req.json().catch(() => null))
    if (items.some((item) => item.values.barcode !== undefined) && getActionTier(user, 'products', 'edit') !== 'full') {
      return c.json({ success: false, error: 'You do not have permission to perform this action' }, 403)
    }
    const result = await fillProductDetails(getDb(c.env), { id: actorId(user), name: actorSnapshot(user) }, items, step_id)
    if (result.filled) {
      // The category list is cached under the products version too, so this one bump covers a moved name.
      await bumpVersion(c.env, 'products')
      c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'fill-details' }))
      if (items.some((item) => item.from !== undefined)) c.executionCtx.waitUntil(broadcast(c.env, 'categories', { action: 'update' }))
    }
    return c.json({ success: true, ...result })
  } catch (error) {
    if (error instanceof ProductFillError) return c.json({ success: false, error: error.message, code: error.code }, error.statusCode)
    throw error
  }
})

// "This is right as it is": the product stays out of the missing brand, category or unit lists. A barcode uses /data-gaps/marks.
app.post('/data-gaps/dismiss', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'manage_lookups') !== 'full') {
    return c.json({ success: false, error: 'You do not have permission to perform this action' }, 403)
  }
  try {
    const { id, fields } = parseDismissBody(await c.req.json().catch(() => null))
    const result = await dismissMissingDetails(getDb(c.env), { id: actorId(user), name: actorSnapshot(user) }, id, fields)
    await bumpVersion(c.env, 'products')
    c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update', id }))
    return c.json({ success: true, ...result })
  } catch (error) {
    if (error instanceof ProductFillError) return c.json({ success: false, error: error.message, code: error.code }, error.statusCode)
    throw error
  }
})

// Proposals an administrator loads from a file (lib/productProposals.ts): kept in the shop's own bucket, never in a public route.
app.post('/data-gaps/proposals', async (c) => {
  if (!isAdminControlUser(c.get('user'))) return c.json({ success: false, error: 'You do not have permission to perform this action' }, 403)
  try {
    const text = await c.req.text()
    if (new TextEncoder().encode(text).length > PROPOSALS_MAX_BYTES) throw new ProposalsError('proposals_too_many', 'This file is too large')
    const file = parseProposalsFile((() => { try { return JSON.parse(text) as unknown } catch { return null } })())
    await assertKnownProducts(getDb(c.env), file)
    const held = await saveProposals(c.env.ASSETS, file)
    const user = c.get('user')
    await audit(c.env, actorId(user), actorSnapshot(user), 'load_product_proposals', 'product', null, { loaded: file.lines.length, ...held })
    return c.json({ success: true, loaded: file.lines.length, ...held })
  } catch (error) {
    if (error instanceof ProposalsError) return c.json({ success: false, error: error.message, code: error.code }, error.statusCode)
    throw error
  }
})

app.delete('/data-gaps/proposals', async (c) => {
  if (!isAdminControlUser(c.get('user'))) return c.json({ success: false, error: 'You do not have permission to perform this action' }, 403)
  await removeProposals(c.env.ASSETS)
  const user = c.get('user')
  await audit(c.env, actorId(user), actorSnapshot(user), 'remove_product_proposals', 'product', null, {})
  return c.json({ success: true })
})

// One brand written in several ways, merged into one spelling: one batch with the brand library, audit row and undo record.
app.post('/data-gaps/merge-brands', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'manage_lookups') !== 'full') {
    return c.json({ success: false, error: 'You do not have permission to perform this action' }, 403)
  }
  try {
    const { from, to } = parseBrandMergeBody(await c.req.json().catch(() => null))
    const result = await mergeBrandSpellings(getDb(c.env), { id: actorId(user), name: actorSnapshot(user) }, from, to)
    if (result.products) {
      await bumpVersions(c.env, ['products', 'settings'])
      c.executionCtx.waitUntil(Promise.all([broadcast(c.env, 'products', { action: 'rename-brand' }), broadcast(c.env, 'settings', BRAND_LIBRARY_CHANGED)]))
    }
    return c.json({ success: true, ...result })
  } catch (error) {
    if (error instanceof ProductFillError) return c.json({ success: false, error: error.message, code: error.code }, error.statusCode)
    throw error
  }
})

app.get('/data-gaps', async (c) => {
  const denied = denyDataGaps(c)
  if (denied) return denied
  const kind = parseProductDataGapKind(c.req.query('kind'))
  if (!kind) return c.json({ success: false, error: 'kind (unknown_cost|empty_barcode|placeholder_barcode) is required' }, 400)
  if (kind === 'unknown_cost' && !canViewAcquisitionCosts(c.get('user'))) {
    return c.json({ success: false, error: 'You do not have permission to perform this action' }, 403)
  }
  const page = await listProductDataGaps(getDb(c.env), kind, { after: c.req.query('after'), limit: c.req.query('limit') })
  return c.json({ success: true, ...page })
})

// "Confirm $0" and "This product has no barcode" (and taking either back). A mark changes no cost, stock, lot or sale; each change is one
// batch with its audit row and its undo record. Setting a mark is a products edit (full tier, a review-tier user is refused rather than
// queued: a mark is a decision, not a field edit); a $0 confirmation also needs an administrator.
app.post('/data-gaps/marks', async (c) => {
  const user = c.get('user')
  // A decision hides a product from Conflicts for everyone, so it needs the same access the Conflicts reads need (merge_duplicates),
  // plus products edit; a $0 confirmation is cost data, so it also needs an administrator. At the Full tier it
  // applies at once; at the Review tier it goes to the review queue for an admin to approve (owner ruling, 27 Oct 2026), never applied
  // directly and never refused.
  const noConflictsAccess = denyDataGaps(c)
  if (noConflictsAccess) return noConflictsAccess
  try {
    const input = parseProductConflictMarkInput(await c.req.json().catch(() => null))
    const editTier = getActionTier(user, 'products', 'edit')
    if ((editTier !== 'full' && editTier !== 'review')
      || (input.mark === 'zero_cost_confirmed' && !(canViewAcquisitionCosts(user) && canEditAcquisitionCosts(user)))) {
      return c.json({ success: false, error: 'You do not have permission to perform this action' }, 403)
    }
    const db = getDb(c.env)
    if (editTier === 'review') {
      // Refuse what could never apply before queueing it, then queue once: a repeat of the same request returns the open one.
      if (await preflightProductConflictMark(db, input) === 'noop') return c.json({ success: true, product_id: input.product_id, mark: input.mark, set: input.set, changed: false })
      const existing = await findOpenConflictMarkRequest(db, actorId(user), input)
      if (existing != null) {
        // Asked again after it was sent back: the same request goes back to the reviewers. Loaded here only: many tests
        // load this route with hand-written require tables.
        const { getPendingAction, resubmitPendingAction } = await import('../lib/pendingActions')
        if (await resubmitPendingAction(c.env, existing, { requestedBy: Number(actorId(user)) })) {
          await audit(c.env, user.id, actorSnapshot(user), 'resubmit', 'pending_action', existing, await getPendingAction(c.env, existing))
          c.executionCtx.waitUntil(broadcast(c.env, 'pendingActions', { id: existing, status: 'open' }))
        }
        return c.json({ success: true, pending: true, pendingActionId: existing, reused: true }, 202)
      }
      const expected = input.set ? await readConfirmedValue(db, input) : null
      const pendingId = await maybeQueueForReview(c.env, user, 'products', {
        actionType: 'conflict_mark',
        entityType: 'product',
        entityId: input.product_id,
        payload: { product_id: input.product_id, mark: input.mark, set: input.set, ...(expected ? { expected } : {}) },
        // No money in the text: a summary is shown to every reader of the queue, and "$0 cost" would tell one without cost access.
        summary: `${input.set ? 'Confirm conflict' : 'Remove conflict confirmation'} for product #${input.product_id}`,
      })
      // Never fall through to a direct write for a review-tier account: a queue that did not take the request is an error, not a free pass.
      if (pendingId == null) throw new Error('A review-tier Conflicts decision was not queued.')
      return c.json({ success: true, pending: true, pendingActionId: pendingId }, 202)
    }
    const result = await setProductConflictMark(db, { id: actorId(user), name: actorSnapshot(user) }, input)
    if (result.changed) {
      await bumpVersion(c.env, 'products') // awaited: the Conflicts list re-reads right after this response
      c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update', id: input.product_id }))
    }
    return c.json({ success: true, ...result })
  } catch (error) {
    if (error instanceof ProductConflictMarkError) return c.json({ success: false, error: error.message, code: error.code }, error.statusCode)
    throw error
  }
})

app.post('/possible-duplicates/dismiss', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'merge_duplicates') !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const body = await c.req.json().catch(() => ({})) as { type?: string; value?: string }
  const type = body.type === 'leadingzero' || body.type === 'barcode' || body.type === 'name' || body.type === 'similar' ? body.type : null
  const value = type ? normalizeProductClusterKey(type, body.value) : ''
  if (!type || !value) return c.json({ error: 'type (leadingzero|barcode|name|similar) and value are required' }, 400)
  await getDb(c.env).prepare(`
    INSERT INTO product_duplicate_dismissals (cluster_type, cluster_value, dismissed_by_id, dismissed_by_name, dismissed_at)
    VALUES (@type, @value, @byId, @byName, CURRENT_TIMESTAMP)
    ON CONFLICT(cluster_type, cluster_value) DO UPDATE SET
      dismissed_by_id = @byId, dismissed_by_name = @byName, dismissed_at = CURRENT_TIMESTAMP
  `).run({ type, value, byId: user?.id ?? null, byName: actorSnapshot(user) })
  // The cached possible-duplicates list hides dismissed clusters.
  await bumpVersion(c.env, 'products') // awaited: the duplicates review re-reads the cached list right after this response
  return c.json({ success: true })
})

type SelectedConflictProductRow = ProductConflictEligibilityRow & {
  image_path: string | null
  updated_at: string | null
  cost_price_usd: number | null
  cost_price_khr: number | null
  selling_price_usd: number | null
  selling_price_khr: number | null
  wholesale_price_usd: number | null
  wholesale_price_khr: number | null
}

type SelectedConflictLotRow = {
  batch_id: number
  variant_product_id: number
  batch_key: string
  branch_id: number | null
  quantity: number | null
}

type SelectedConflictPreparedCase = {
  ordinal: number
  caseKey: string
  keeper: SelectedConflictProductRow
  discarded: SelectedConflictProductRow
  stateDigest: string
  stateFingerprint: string
  costGraph: MergeCostPreviewGraph
  stateGuards: Array<{ sql: string; params: Record<string, unknown> }>
  needsStockChoice: boolean
  stockImpact: MergeStockImpact
  snapshot: ProductMergeCaseSnapshot
  dependentLots: Map<number, ProductMergeLotSnapshot>
  imageChanges: boolean
  statementEstimate: Record<'merge' | 'write_off', number>
  before: Record<string, unknown>
  afterByStockChoice: Record<'merge' | 'write_off', Record<string, unknown>>
}

type SelectedConflictSkippedCase = {
  ordinal: number
  case_key: string
  product_ids: number[]
  code: string
  message: string
}

function selectedConflictClusterPredicateSql(clusterType: ProductConflictPreviewCase['cluster_type']): string {
  if (clusterType === 'leadingzero') {
    return `p.name_key=@clusterNameKey AND ${identityBarcodeLeadingZeroFoldSql('p.barcode')}=@clusterValue`
  }
  if (clusterType === 'barcode') return `TRIM(COALESCE(p.barcode,''))=@clusterValue`
  if (clusterType === 'name') return `p.name_key=@clusterValue`
  // Fuzzy-only groups can never pass the exact-name eligibility rule. Keep the
  // predicate closed rather than maintain a second SQL fuzzy-name algorithm.
  return '0'
}

const SELECTED_CONFLICT_COST_REVIEW_STATEMENT_COUNT = 3
const SELECTED_CONFLICT_FINGERPRINT_MAX_COMPOUND_TERMS = 5
const SELECTED_CONFLICT_FINGERPRINT_TERM_COUNT = 11 + MERGE_REPARENT_TABLES.length
const SELECTED_CONFLICT_FINGERPRINT_STATEMENT_COUNT = Math.ceil(
  SELECTED_CONFLICT_FINGERPRINT_TERM_COUNT / SELECTED_CONFLICT_FINGERPRINT_MAX_COMPOUND_TERMS,
)

function selectedConflictExactScalarSql(value: string): string {
  return `json_array(typeof(${value}),CASE WHEN typeof(${value})='real' THEN printf('%!.17g',${value}) ELSE ${value} END)`
}

function selectedConflictStateFingerprintSqlTerms(clusterType: ProductConflictPreviewCase['cluster_type']): string[] {
  const terms = [
    `SELECT 'product' AS kind, printf('%020d', id) AS row_key,
            json_object('id',id,'name',name,'barcode',barcode,'image_path',image_path,
              'is_active',is_active,'is_group',COALESCE(is_group,0),'parent_id',parent_id,
              'stock_quantity',stock_quantity,'updated_at',updated_at,
              'cost_price_usd',${selectedConflictExactScalarSql('cost_price_usd')},
              'cost_price_khr',${selectedConflictExactScalarSql('cost_price_khr')},
              'selling_price_usd',selling_price_usd,'selling_price_khr',selling_price_khr,
              'wholesale_price_usd',wholesale_price_usd,'wholesale_price_khr',wholesale_price_khr) AS value
     FROM products WHERE id IN (@keeperId, @mergedId)`,
    `SELECT 'cluster_member' AS kind, printf('%020d', p.id) AS row_key,
            json_object('id',p.id,'name',p.name,'name_key',p.name_key,'barcode',p.barcode,
              'is_active',p.is_active,'is_group',COALESCE(p.is_group,0)) AS value
     FROM products p
     WHERE p.is_active=1 AND COALESCE(p.is_group,0)=0
       AND (${selectedConflictClusterPredicateSql(clusterType)})`,
    `SELECT 'branch_stock' AS kind, printf('%020d:%020d', product_id, branch_id) AS row_key,
            json_object('product_id',product_id,'branch_id',branch_id,'quantity',quantity,
              'rfid_confirmed_qty',rfid_confirmed_qty) AS value
     FROM branch_stock WHERE product_id IN (@keeperId, @mergedId)`,
    `SELECT 'product_batch' AS kind, printf('%020d', id) AS row_key,
            json_object('id',id,'variant_product_id',variant_product_id,'batch_key',batch_key,
              'batch_number',batch_number,'is_active',is_active,'updated_at',updated_at,
              'supplier_id',supplier_id,'supplier_name',supplier_name,'payment_status',payment_status,'credit_due_date',credit_due_date,
              'unit_cost_usd',${selectedConflictExactScalarSql('unit_cost_usd')},'received_at',received_at,'created_at',created_at) AS value
     FROM product_batches WHERE variant_product_id IN (@keeperId, @mergedId)`,
    `SELECT 'branch_batch_stock' AS kind, printf('%020d:%020d', bbs.batch_id, bbs.branch_id) AS row_key,
            json_object('batch_id',bbs.batch_id,'branch_id',bbs.branch_id,'quantity',bbs.quantity,
              'quantity_exact',${selectedConflictExactScalarSql('bbs.quantity')},'updated_at',bbs.updated_at) AS value
     FROM branch_batch_stock bbs JOIN product_batches pb ON pb.id=bbs.batch_id
     WHERE pb.variant_product_id IN (@keeperId, @mergedId)`,
    `SELECT 'product_image' AS kind, printf('%020d:%020d', product_id, id) AS row_key,
            json_object('id',id,'product_id',product_id,'image_path',image_path,'sort_order',sort_order) AS value
     FROM product_images WHERE product_id IN (@keeperId, @mergedId)`,
    ...MERGE_REPARENT_TABLES.map(({ table, column }) => `SELECT 'reparent:${table}' AS kind, printf('%020d', id) AS row_key,
            json_object('id', id, 'linked_product_id', ${column}${table === 'product_cost_entries' ? `, 'cost_usd',${selectedConflictExactScalarSql('cost_usd')},'baseline_batch_id',baseline_batch_id` : ''}) AS value
     FROM ${table} WHERE ${column} IN (@keeperId, @mergedId)`),
    `SELECT 'promotion_rule' AS kind, printf('%020d', pr.id) AS row_key,
            json_object('id',pr.id,'product_ids',pr.product_ids) AS value
     FROM promotion_rules pr
     WHERE json_valid(pr.product_ids) AND EXISTS (
       SELECT 1 FROM json_each(pr.product_ids) j WHERE CAST(j.value AS INTEGER) IN (@keeperId, @mergedId)
     )`,
    `SELECT 'child_product' AS kind, printf('%020d', id) AS row_key,
            json_object('id',id,'parent_id',parent_id,'updated_at',updated_at) AS value
     FROM products WHERE parent_id IN (@keeperId, @mergedId)`,
    `SELECT 'sale_batch_allocation' AS kind, printf('%020d', a.id) AS row_key,
            json_object('id',a.id,'sale_item_id',a.sale_item_id,'batch_id',a.batch_id,'quantity',a.quantity) AS value
     FROM sale_item_batch_allocations a JOIN product_batches pb ON pb.id=a.batch_id
     WHERE pb.variant_product_id IN (@keeperId, @mergedId)`,
    `SELECT 'return_batch_allocation' AS kind, printf('%020d', a.id) AS row_key,
            json_object('id',a.id,'return_item_id',a.return_item_id,'batch_id',a.batch_id,'quantity',a.quantity) AS value
     FROM return_item_batch_allocations a JOIN product_batches pb ON pb.id=a.batch_id
     WHERE pb.variant_product_id IN (@keeperId, @mergedId)`,
    `SELECT 'branch' AS kind, printf('%020d', b.id) AS row_key,
            json_object('id',b.id,'name',b.name) AS value
     FROM branches b WHERE b.id IN (
       SELECT branch_id FROM branch_stock WHERE product_id IN (@keeperId,@mergedId)
       UNION SELECT bbs.branch_id FROM branch_batch_stock bbs JOIN product_batches pb ON pb.id=bbs.batch_id
         WHERE pb.variant_product_id IN (@keeperId,@mergedId)
     )`,
  ]
  if (terms.length !== SELECTED_CONFLICT_FINGERPRINT_TERM_COUNT) {
    throw new Error('selected_conflict_fingerprint_term_count_invalid')
  }
  return terms
}

// Read every fingerprint source in one transactional batch and carry the same
// fragments into the atomic write guard. Five compound terms per query match
// the verified local D1 ceiling while the exact-count invariant
// makes a future source addition fail closed instead of weakening the guard.
function selectedConflictStateFingerprintSqlChunks(clusterType: ProductConflictPreviewCase['cluster_type']): string[] {
  const terms = selectedConflictStateFingerprintSqlTerms(clusterType)
  const chunks: string[] = []
  for (let offset = 0; offset < terms.length; offset += SELECTED_CONFLICT_FINGERPRINT_MAX_COMPOUND_TERMS) {
    chunks.push(`
      SELECT kind,row_key,value FROM (
        ${terms.slice(offset, offset + SELECTED_CONFLICT_FINGERPRINT_MAX_COMPOUND_TERMS).join('\n        UNION ALL\n')}
        ORDER BY 1, 2
      )`)
  }
  return chunks
}

async function readSelectedConflictFingerprint(
  db: ReturnType<typeof getDb>,
  keeperId: number,
  mergedId: number,
  clusterType: ProductConflictPreviewCase['cluster_type'],
  clusterValue: string,
  clusterNameKey: string,
): Promise<{ fingerprint: string; guards: Array<{ sql: string; params: Record<string, unknown> }> }> {
  const queries = selectedConflictStateFingerprintSqlChunks(clusterType)
  const params = { keeperId, mergedId, clusterValue, clusterNameKey }
  const results = await db.batch(queries.map((sql) => ({ sql, params })))
  if (results.length !== queries.length) throw new Error('selected_conflict_fingerprint_batch_incomplete')
  const chunks = results.map((result) => {
    if (!Array.isArray(result.results)) {
      throw new Error('selected_conflict_fingerprint_batch_failed')
    }
    return result.results.map((raw) => {
      const row = raw as { kind?: unknown; row_key?: unknown; value?: unknown }
      if (typeof row.kind !== 'string' || typeof row.row_key !== 'string' || typeof row.value !== 'string') {
        throw new Error('selected_conflict_fingerprint_row_invalid')
      }
      try { JSON.parse(row.value) } catch { throw new Error('selected_conflict_fingerprint_value_invalid') }
      return { kind: row.kind, key: row.row_key, value: row.value }
    })
  })
  const encoder = new TextEncoder()
  const compareBinaryText = (left: string, right: string): number => {
    const leftBytes = encoder.encode(left)
    const rightBytes = encoder.encode(right)
    const sharedLength = Math.min(leftBytes.length, rightBytes.length)
    for (let index = 0; index < sharedLength; index += 1) {
      if (leftBytes[index] !== rightBytes[index]) return leftBytes[index] - rightBytes[index]
    }
    return leftBytes.length - rightBytes.length
  }
  const binaryOrder = (left: { kind: string; key: string }, right: { kind: string; key: string }) => (
    compareBinaryText(left.kind, right.kind) || compareBinaryText(left.key, right.key)
  )
  const serialize = (entries: Array<{ kind: string; key: string; value: string }>) => `[${entries
    .sort(binaryOrder)
    .map((entry) => `{"kind":${JSON.stringify(entry.kind)},"key":${JSON.stringify(entry.key)},"value":${entry.value}}`)
    .join(',')}]`
  const chunkFingerprints = chunks.map((entries) => serialize(entries))
  const fingerprint = serialize(chunks.flat())
  return {
    fingerprint,
    guards: queries.map((query, index) => ({
      sql: `SELECT CASE WHEN (
              SELECT COALESCE(json_group_array(json_object('kind',kind,'key',row_key,'value',json(value))), '[]')
              FROM (${query})
            )=@expectedFingerprint
            THEN 1 ELSE json_extract('', '$') END AS selected_conflict_state_guard`,
      params: { ...params, expectedFingerprint: chunkFingerprints[index] },
    })),
  }
}

function selectedConflictCostGraph(fingerprint: string): MergeCostPreviewGraph {
  const entries = JSON.parse(fingerprint) as Array<{ kind: string; value: Record<string, unknown> }>
  const exact = (value: unknown): unknown => {
    if (!Array.isArray(value) || value.length !== 2) throw new Error('selected_conflict_cost_scalar_invalid')
    if (value[0] === 'null') return null
    if (value[0] === 'real' || value[0] === 'integer') {
      const number = Number(value[1])
      if (!Number.isFinite(number)) throw new Error('selected_conflict_cost_scalar_invalid')
      return number
    }
    if (value[0] === 'text') return value[1]
    throw new Error('selected_conflict_cost_scalar_invalid')
  }
  const rows = (kind: string) => entries.filter(row => row.kind === kind).map(row => row.value)
  return {
    products: rows('product').map(row => ({ ...row, cost_price_usd: exact(row.cost_price_usd), cost_price_khr: exact(row.cost_price_khr) })),
    batches: rows('product_batch').map(row => ({ ...row, unit_cost_usd: exact(row.unit_cost_usd) })),
    batchStock: rows('branch_batch_stock').map(row => ({ ...row, quantity: exact(row.quantity_exact) })),
    currentCostEntries: rows('reparent:product_cost_entries').map(row => ({ ...row, product_id: row.linked_product_id, cost_usd: exact(row.cost_usd) })),
  }
}

async function readSelectedConflictClusterMemberIds(
  db: ReturnType<typeof getDb>,
  clusterType: ProductConflictPreviewCase['cluster_type'],
  clusterValue: string,
  clusterNameKey: string,
): Promise<number[]> {
  const rows = await db.prepare(`SELECT p.id FROM products p
    WHERE p.is_active=1 AND COALESCE(p.is_group,0)=0
      AND (${selectedConflictClusterPredicateSql(clusterType)})
    ORDER BY p.id`).all<{ id: number }>({ clusterValue, clusterNameKey })
  return rows.map((row) => Number(row.id))
}

function selectedConflictStatementEstimate(
  snapshot: ProductMergeCaseSnapshot,
  dependentLots: Map<number, ProductMergeLotSnapshot>,
  stockChoice: 'merge' | 'write_off',
  canChangeImages: boolean,
): number {
  let statements = 1 // product CAS
  statements += SELECTED_CONFLICT_FINGERPRINT_STATEMENT_COUNT // selected-conflict state fingerprint guards
  for (const row of snapshot.duplicateStockRows) {
    if (!Number(row.quantity)) continue
    statements += stockChoice === 'merge' ? 2 : 1
  }
  statements += 1 // clear discarded branch stock
  if (canChangeImages) {
    const keeperPaths = new Set(snapshot.canonicalImageRows.map((row) => String(row.image_path)))
    statements += snapshot.duplicateImageRows.filter((row) => row.image_path && !keeperPaths.has(String(row.image_path))).length
    statements += 2 // discarded gallery delete + primary adoption
  } else {
    statements += 1 // no-image-effect assertion
  }
  statements += 2 // deactivate discarded + keeper economics
  const lotMatches = matchDuplicateLots(snapshot.canonicalBatchRows, snapshot.duplicateBatchRows)
  let repointedLots = 0
  let foldedLots = 0
  let foldStockEntries = 0
  for (const batch of snapshot.duplicateBatchRows) {
    if (stockChoice === 'write_off') {
      if (isMergeableLot(batch)) statements += 2
    } else if (lotMatches.has(Number(batch.id))) {
      const lot = dependentLots.get(Number(batch.id))
      foldedLots += 1
      foldStockEntries += lot?.duplicateStockRows.filter((row) => Number(row.quantity)).length || 0
    } else {
      repointedLots += 1
    }
  }
  // The set-based fold is one statement per kind whatever the lot count (mergeFoldStatements), plus one cost and expiry write for the kept lots.
  if (stockChoice === 'merge') statements += mergeFoldStatementCount(foldedLots, foldStockEntries, new Set(lotMatches.values()).size)
  statements += Math.ceil(repointedLots / MERGE_LOT_REPOINT_CHUNK)
  statements += snapshot.reparentedByTable.length
  statements += snapshot.promotionRuleRows.filter((rule) => {
    try { return Array.isArray(JSON.parse(String(rule.product_ids || ''))) && JSON.parse(String(rule.product_ids || '')).some((id: unknown) => Number(id) === Number(snapshot.duplicateProduct?.id)) }
    catch { return false }
  }).length
  if (snapshot.childProductRows.some((row) => Number(row.id) !== Number(snapshot.canonicalProduct?.id))) statements += 1
  if (snapshot.childProductRows.some((row) => Number(row.id) === Number(snapshot.canonicalProduct?.id))) statements += 1
  statements += 1 // discarded product's shelf, lots and movements still as read
  statements += 2 // stock caches
  statements += 2 // close stock-in session Undo (audit + status)
  statements += 2 // committed receipt transition + assertion
  statements += 3 // snapshot + action history + audit
  statements += SELECTED_CONFLICT_COST_REVIEW_STATEMENT_COUNT
  return stockTransactionStatementCount(statements)
}

function selectedConflictProjection(
  rows: readonly SelectedConflictProductRow[],
  keeper: SelectedConflictProductRow,
  discarded: SelectedConflictProductRow,
  snapshot: ProductMergeCaseSnapshot,
  lotRows: readonly SelectedConflictLotRow[],
  branchNameById: Map<number, string>,
): { before: Record<string, unknown>; afterByStockChoice: Record<'merge' | 'write_off', Record<string, unknown>> } {
  const keeperQty = new Map(snapshot.canonicalStockBefore.map((row) => [Number(row.branch_id), Number(row.quantity) || 0]))
  const discardedQty = new Map(snapshot.duplicateStockRows.map((row) => [Number(row.branch_id), Number(row.quantity) || 0]))
  const lotMatches = matchDuplicateLots(snapshot.canonicalBatchRows, snapshot.duplicateBatchRows)
  const beforeLotKeys = { keeper: new Map<number, Set<number>>(), discarded: new Map<number, Set<number>>() }
  for (const row of lotRows) {
    if (row.branch_id == null || !Number(row.quantity)) continue
    const side = Number(row.variant_product_id) === keeper.id ? beforeLotKeys.keeper : beforeLotKeys.discarded
    if (!side.has(Number(row.branch_id))) side.set(Number(row.branch_id), new Set())
    side.get(Number(row.branch_id))!.add(Number(row.batch_id))
  }
  const branchIds = [...new Set([
    ...keeperQty.keys(), ...discardedQty.keys(), ...beforeLotKeys.keeper.keys(), ...beforeLotKeys.discarded.keys(),
  ])].sort((a, b) => a - b)
  const stock = branchIds.map((branchId) => ({
    branch_id: branchId,
    branch_name: branchNameById.get(branchId) ?? null,
    keeper_quantity: keeperQty.get(branchId) || 0,
    discarded_quantity: discardedQty.get(branchId) || 0,
    keeper_lot_count: beforeLotKeys.keeper.get(branchId)?.size || 0,
    discarded_lot_count: beforeLotKeys.discarded.get(branchId)?.size || 0,
  }))
  const economics = resolveProductMergeEconomics(rows)
  const costs = Object.fromEntries(MERGE_COST_FIELDS.map((field) => [field, costOrNull(economics.merged[field] ?? keeper[field])]))
  const prices = Object.fromEntries(MERGE_PRICE_FIELDS.map((field) => [field, Number(economics.merged[field] ?? keeper[field] ?? 0) || 0]))
  const imageRows = (productId: number) => (productId === keeper.id ? snapshot.canonicalImageRows : snapshot.duplicateImageRows)
    .map((row) => String(row.image_path || '')).filter(Boolean)
  const keeperGallery = imageRows(keeper.id)
  const discardedGallery = imageRows(discarded.id)
  const projectedGallery = [...new Set([...keeperGallery, ...discardedGallery])]
  const images = { primary: keeper.image_path || discarded.image_path || null, gallery: projectedGallery }
  const projectedStock = (choice: 'merge' | 'write_off') => branchIds.map((branchId) => {
    const keeperLots = new Set(beforeLotKeys.keeper.get(branchId) || [])
    if (choice === 'merge') {
      // A discarded lot with a same-date kept lot is added into it (one lot); any other becomes a lot of its own.
      for (const lotId of beforeLotKeys.discarded.get(branchId) || []) keeperLots.add(lotMatches.get(lotId) ?? lotId)
    }
    return {
      branch_id: branchId,
      branch_name: branchNameById.get(branchId) ?? null,
      quantity: (keeperQty.get(branchId) || 0) + (choice === 'merge' ? discardedQty.get(branchId) || 0 : 0),
      lot_count: keeperLots.size,
    }
  })
  const identity = (row: SelectedConflictProductRow) => ({
    id: row.id,
    name: row.name,
    barcode: row.barcode,
    is_active: Number(row.is_active),
    is_group: Number(row.is_group),
    stock_quantity: Number(row.stock_quantity) || 0,
    image_path: row.image_path,
  })
  const before = {
    keeper: identity(keeper),
    discarded: identity(discarded),
    stock,
    costs: {
      keeper: Object.fromEntries(MERGE_COST_FIELDS.map((field) => [field, costOrNull(keeper[field])])),
      discarded: Object.fromEntries(MERGE_COST_FIELDS.map((field) => [field, costOrNull(discarded[field])])),
    },
    prices: {
      keeper: Object.fromEntries(MERGE_PRICE_FIELDS.map((field) => [field, Number(keeper[field]) || 0])),
      discarded: Object.fromEntries(MERGE_PRICE_FIELDS.map((field) => [field, Number(discarded[field]) || 0])),
    },
    images: {
      keeper: { primary: keeper.image_path || null, gallery: keeperGallery },
      discarded: { primary: discarded.image_path || null, gallery: discardedGallery },
    },
  }
  const after = (choice: 'merge' | 'write_off') => {
    const projected = projectedStock(choice)
    return {
      keeper: { ...identity(keeper), is_active: 1, stock_quantity: projected.reduce((sum, row) => sum + row.quantity, 0) },
      discarded: { ...identity(discarded), is_active: 0, stock_quantity: 0 },
      stock: projected,
      costs,
      prices,
      images,
    }
  }
  return {
    before,
    afterByStockChoice: {
      merge: after('merge'),
      write_off: after('write_off'),
    },
  }
}

async function prepareSelectedConflictCase(
  db: ReturnType<typeof getDb>,
  requested: ProductConflictPreviewCase,
  ordinal: number,
  clustersByKey: Map<string, Array<Awaited<ReturnType<typeof findPossiblySameProductClusters>>[number]>>,
  branchNameById: Map<number, string>,
  canChangeImages: boolean,
  executionStockChoice?: 'merge' | 'write_off',
): Promise<SelectedConflictPreparedCase | SelectedConflictSkippedCase> {
  const requestedIds = [...requested.product_ids].sort((a, b) => a - b)
  const cluster = (clustersByKey.get(requested.case_key) || []).find((candidate) => {
    const ids = candidate.products.map((row) => Number(row.id)).sort((a, b) => a - b)
    return candidate.type === requested.cluster_type
      && productConflictCaseKey(candidate.type, candidate.value) === requested.case_key
      && ids.length === requestedIds.length
      && ids.every((id, index) => id === requestedIds[index])
  })
  const currentIds = cluster?.products.map((row) => Number(row.id)).sort((a, b) => a - b) || []
  if (!cluster || cluster.type !== requested.cluster_type
    || productConflictCaseKey(cluster.type, cluster.value) !== requested.case_key
    || currentIds.length !== 2 || currentIds.some((id, index) => id !== requestedIds[index])) {
    return { ordinal, case_key: requested.case_key, product_ids: requestedIds, code: 'not_exact_pair', message: 'This conflict no longer contains the reviewed exact two-product set.' }
  }
  const authoritativeClusterValue = normalizeProductClusterKey(requested.cluster_type, requested.cluster_value)
  const initialClusterNameKey = sqliteNameKey(cluster.products[0]?.name)
  const fingerprintBefore = await readSelectedConflictFingerprint(
    db, requestedIds[0], requestedIds[1], requested.cluster_type, authoritativeClusterValue, initialClusterNameKey,
  )
  const { sql, params } = buildInClause('selectedProduct', requestedIds)
  const rows = await db.prepare(`
    SELECT p.id,p.name,p.barcode,p.image_path,p.is_active,COALESCE(p.is_group,0) AS is_group,p.updated_at,
           p.cost_price_usd,p.cost_price_khr,p.selling_price_usd,p.selling_price_khr,
           p.wholesale_price_usd,p.wholesale_price_khr,COALESCE(SUM(bs.quantity),0) AS stock_quantity
    FROM products p LEFT JOIN branch_stock bs ON bs.product_id=p.id
    WHERE p.id IN (${sql}) GROUP BY p.id ORDER BY p.id
  `).all<SelectedConflictProductRow>(params)
  const eligibility = chooseProductConflictMergePair(rows)
  if (!eligibility.eligible) {
    return { ordinal, case_key: requested.case_key, product_ids: requestedIds, code: eligibility.code, message: eligibility.message }
  }
  const keeper = eligibility.keeper as SelectedConflictProductRow
  const discarded = eligibility.discarded as SelectedConflictProductRow
  const clusterNameKey = sqliteNameKey(keeper.name)
  const authoritativeMemberIds = await readSelectedConflictClusterMemberIds(
    db, requested.cluster_type, authoritativeClusterValue, clusterNameKey,
  )
  if (authoritativeMemberIds.length !== requestedIds.length
    || authoritativeMemberIds.some((id, index) => id !== requestedIds[index])) {
    return { ordinal, case_key: requested.case_key, product_ids: requestedIds, code: 'not_exact_pair', message: 'This conflict no longer contains exactly the reviewed two active products.' }
  }
  const snapshot = await readProductMergeCaseSnapshot(db, keeper.id, discarded.id, MERGE_REPARENT_TABLES)
  const [writeOffLots, mergeLots, imageChanges] = await Promise.all([
    executionStockChoice === 'merge' ? Promise.resolve(new Map<number, ProductMergeLotSnapshot>()) : readProductMergeDependentLotSnapshots(db, snapshot, 'write_off'),
    executionStockChoice === 'write_off' ? Promise.resolve(new Map<number, ProductMergeLotSnapshot>()) : readProductMergeDependentLotSnapshots(db, snapshot, 'merge'),
    productMergeChangesImages(db, [{ keeper, discarded }]),
  ])
  const dependentLots = new Map(writeOffLots)
  for (const [batchId, lot] of mergeLots) dependentLots.set(batchId, { ...dependentLots.get(batchId), ...lot })
  const lotRows = await db.prepare(`
    SELECT pb.id AS batch_id,pb.variant_product_id,pb.batch_key,bbs.branch_id,bbs.quantity
    FROM product_batches pb LEFT JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id
    WHERE pb.variant_product_id IN (@keeperId,@mergedId)
    ORDER BY pb.variant_product_id,pb.id,bbs.branch_id
  `).all<SelectedConflictLotRow>({ keeperId: keeper.id, mergedId: discarded.id })
  const fingerprint = await readSelectedConflictFingerprint(
    db, keeper.id, discarded.id, requested.cluster_type, authoritativeClusterValue, clusterNameKey,
  )
  if (fingerprintBefore.fingerprint !== fingerprint.fingerprint) {
    return { ordinal, case_key: requested.case_key, product_ids: requestedIds, code: 'merge_state_conflict', message: 'This conflict changed while its authoritative review was being read. Refresh and review it again.' }
  }
  const stateDigest = await productConflictSha256({
    version: PRODUCT_CONFLICT_MERGE_MANIFEST_VERSION,
    cost_dependency_version: 1,
    case_key: requested.case_key,
    keep_id: keeper.id,
    merge_id: discarded.id,
    state: fingerprint.fingerprint,
  })
  const projection = selectedConflictProjection(rows, keeper, discarded, snapshot, lotRows, branchNameById)
  const stockImpact = await readMergeStockImpact(db, discarded.id, branchNameById)
  return {
    ordinal,
    caseKey: requested.case_key,
    keeper,
    discarded,
    stateDigest,
    stateFingerprint: fingerprint.fingerprint,
    costGraph: selectedConflictCostGraph(fingerprint.fingerprint),
    stateGuards: fingerprint.guards,
    needsStockChoice: mergeStockImpactNeedsChoice(stockImpact),
    stockImpact,
    snapshot,
    dependentLots,
    imageChanges,
    statementEstimate: {
      merge: selectedConflictStatementEstimate(snapshot, dependentLots, 'merge', canChangeImages),
      write_off: selectedConflictStatementEstimate(snapshot, dependentLots, 'write_off', canChangeImages),
    },
    before: projection.before,
    afterByStockChoice: projection.afterByStockChoice,
  }
}

async function prepareSelectedConflictCases(
  db: ReturnType<typeof getDb>,
  requestedCases: readonly ProductConflictPreviewCase[],
  canChangeImages: boolean,
  executionStockChoices?: readonly ('merge' | 'write_off')[],
): Promise<{ prepared: SelectedConflictPreparedCase[]; skipped: SelectedConflictSkippedCase[] }> {
  const [clusters, branches] = await Promise.all([
    findPossiblySameProductClusters(db),
    db.prepare('SELECT id,name FROM branches').all<{ id: number; name: string }>({}),
  ])
  const clustersByKey = new Map<string, typeof clusters>()
  for (const cluster of clusters) {
    const key = productConflictCaseKey(cluster.type, cluster.value)
    const group = clustersByKey.get(key) || []
    group.push(cluster)
    clustersByKey.set(key, group)
  }
  const branchNameById = new Map(branches.map((branch) => [Number(branch.id), String(branch.name)]))
  const prepared: SelectedConflictPreparedCase[] = []
  const skipped: SelectedConflictSkippedCase[] = []
  for (const [ordinal, requested] of requestedCases.entries()) {
    const result = await prepareSelectedConflictCase(db, requested, ordinal, clustersByKey, branchNameById, canChangeImages, executionStockChoices?.[ordinal])
    if ('stateDigest' in result) prepared.push(result)
    else skipped.push(result)
  }
  if (prepared.length) {
    const graph: MergeCostPreviewGraph = { products: [], batches: [], batchStock: [], currentCostEntries: [] }
    for (const item of prepared) {
      for (const key of ['products', 'batches', 'batchStock', 'currentCostEntries'] as const) graph[key].push(...item.costGraph[key])
    }
    for (const stock of ['merge', 'write_off'] as const) {
      const outcomes = await previewMergeCosts(db, graph, prepared.map(item => ({ keepId: item.keeper.id, steps: [{ mergeId: item.discarded.id, stock }] })))
      for (const item of prepared) {
        const authority = outcomes.find(row => row.keeperId === item.keeper.id)
        if (!authority) throw new Error('selected_conflict_cost_projection_missing')
        item.afterByStockChoice[stock].costAuthority = authority
        item.afterByStockChoice[stock].costs = {
          cost_price_usd: authority.cost_price_usd, cost_price_khr: authority.cost_price_khr,
          purchase_price_usd: authority.cost_price_usd, purchase_price_khr: authority.cost_price_khr,
        }
      }
    }
  }
  return { prepared, skipped }
}

type SelectedConflictApplyPreflightCase = Pick<SelectedConflictPreparedCase,
  'ordinal' | 'caseKey' | 'keeper' | 'discarded' | 'stateDigest' | 'needsStockChoice'
  | 'stateGuards' | 'imageChanges' | 'statementEstimate'>

function selectedConflictLightStatementEstimate(
  fingerprint: string,
  keeperId: number,
  mergedId: number,
  canChangeImages: boolean,
): Record<'merge' | 'write_off', number> {
  let entries: Array<{ kind?: string; value?: Record<string, unknown> }> = []
  try { entries = JSON.parse(fingerprint) as typeof entries } catch { return { merge: 101, write_off: 101 } }
  const ofKind = (kind: string) => entries.filter((entry) => entry.kind === kind).map((entry) => entry.value || {})
  const batches = ofKind('product_batch')
  const keeperLotRows = batches.filter((row) => Number(row.variant_product_id) === keeperId)
  const mergedBatches = batches.filter((row) => Number(row.variant_product_id) === mergedId)
  const lotMatches = matchDuplicateLots(keeperLotRows as MergeLotRow[], mergedBatches as MergeLotRow[])
  const batchStock = ofKind('branch_batch_stock')
  const branchStock = ofKind('branch_stock').filter((row) => Number(row.product_id) === mergedId && Number(row.quantity))
  const keeperImagePaths = new Set(ofKind('product_image').filter((row) => Number(row.product_id) === keeperId).map((row) => String(row.image_path || '')).filter(Boolean))
  const mergedImages = ofKind('product_image').filter((row) => Number(row.product_id) === mergedId
    && Boolean(String(row.image_path || '')) && !keeperImagePaths.has(String(row.image_path || '')))
  const reparentGroups = new Map<string, number>()
  for (const entry of entries) {
    if (!entry.kind?.startsWith('reparent:') || Number(entry.value?.linked_product_id) !== mergedId) continue
    reparentGroups.set(entry.kind, (reparentGroups.get(entry.kind) || 0) + 1)
  }
  const promotionCount = ofKind('promotion_rule').filter((row) => {
    try { return (JSON.parse(String(row.product_ids || '[]')) as unknown[]).some((id) => Number(id) === mergedId) } catch { return false }
  }).length
  const childCount = ofKind('child_product').filter((row) => Number(row.parent_id) === mergedId).length
  const collisionBatchIds = new Set<number>()
  let mergeBatchStatements = 0
  let repointedLots = 0
  let foldedLots = 0
  let foldStockEntries = 0
  for (const batch of mergedBatches) {
    const keeperBatchId = lotMatches.get(Number(batch.id))
    if (keeperBatchId == null) repointedLots += 1
    else {
      collisionBatchIds.add(Number(batch.id))
      foldedLots += 1
      foldStockEntries += batchStock.filter((row) => Number(row.batch_id) === Number(batch.id) && Number(row.quantity)).length
    }
  }
  // The set-based fold: one statement per kind whatever the lot count, plus one cost/expiry write for the kept lots (mergeFoldStatements).
  mergeBatchStatements += mergeFoldStatementCount(foldedLots, foldStockEntries, new Set(lotMatches.values()).size) + Math.ceil(repointedLots / MERGE_LOT_REPOINT_CHUNK)
  const common = stockTransactionStatementCount(1) + SELECTED_CONFLICT_FINGERPRINT_STATEMENT_COUNT + 1 // product CAS, selected-state guards, discarded stock clear
    + (canChangeImages ? mergedImages.length + 2 : 1)
    + 2 // deactivate and economics
    + reparentGroups.size + promotionCount + (childCount ? 2 : 0)
    + 1 + 2 + 2 + 2 + 3 // discarded-stock guard, stock caches, stock-session Undo close, receipt transition/guard, atomic history
  const merge = common + SELECTED_CONFLICT_COST_REVIEW_STATEMENT_COUNT + branchStock.length * 2 + mergeBatchStatements
  const writeOff = common + SELECTED_CONFLICT_COST_REVIEW_STATEMENT_COUNT + branchStock.length + mergedBatches.filter((row) => isMergeableLot(row as MergeLotRow)).length * 2

  const chunksOf80 = (count: number) => Math.ceil(Math.max(0, count) / 80)
  const savedBatchIds = new Set<number>([
    ...mergedBatches.map((row) => Number(row.id)),
    ...collisionBatchIds,
    ...[...collisionBatchIds].map((id) => lotMatches.get(id) || 0),
  ].filter((id) => id > 0))
  const reparentFingerprintReads = [...reparentGroups.values()].reduce((sum, count) => sum + chunksOf80(count), 0)
  const collisionSaleIds = new Set(ofKind('sale_batch_allocation').filter((row) => collisionBatchIds.has(Number(row.batch_id))).map((row) => Number(row.id)))
  const collisionReturnIds = new Set(ofKind('return_batch_allocation').filter((row) => collisionBatchIds.has(Number(row.batch_id))).map((row) => Number(row.id)))
  const fingerprintReads = 7 + chunksOf80(savedBatchIds.size) + 1 + reparentFingerprintReads
    + chunksOf80(promotionCount) + chunksOf80(childCount)
    + chunksOf80(collisionSaleIds.size) + chunksOf80(collisionReturnIds.size)
  return fingerprintReads > PRODUCT_MERGE_READ_BATCH_MAX_STATEMENTS ? { merge: 101, write_off: 101 } : { merge, write_off: writeOff }
}

async function prepareSelectedConflictApplyPreflightCases(
  db: ReturnType<typeof getDb>,
  requestedCases: readonly ProductConflictPreviewCase[],
  canChangeImages: boolean,
): Promise<{ prepared: SelectedConflictApplyPreflightCase[]; skipped: SelectedConflictSkippedCase[] }> {
  const clusters = await findPossiblySameProductClusters(db)
  const clustersByKey = new Map<string, typeof clusters>()
  for (const cluster of clusters) {
    const key = productConflictCaseKey(cluster.type, cluster.value)
    const group = clustersByKey.get(key) || []
    group.push(cluster)
    clustersByKey.set(key, group)
  }
  const prepared: SelectedConflictApplyPreflightCase[] = []
  const skipped: SelectedConflictSkippedCase[] = []
  for (const [ordinal, requested] of requestedCases.entries()) {
    const requestedIds = [...requested.product_ids].sort((a, b) => a - b)
    const cluster = (clustersByKey.get(requested.case_key) || []).find((candidate) => {
      const ids = candidate.products.map((row) => Number(row.id)).sort((a, b) => a - b)
      return candidate.type === requested.cluster_type && ids.length === 2 && ids.every((id, index) => id === requestedIds[index])
    })
    if (!cluster) {
      skipped.push({ ordinal, case_key: requested.case_key, product_ids: requestedIds, code: 'not_exact_pair', message: 'This conflict no longer contains the reviewed exact two-product set.' })
      continue
    }
    const authoritativeClusterValue = normalizeProductClusterKey(requested.cluster_type, requested.cluster_value)
    const initialClusterNameKey = sqliteNameKey(cluster.products[0]?.name)
    const before = await readSelectedConflictFingerprint(db, requestedIds[0], requestedIds[1], requested.cluster_type, authoritativeClusterValue, initialClusterNameKey)
    const { sql, params } = buildInClause('selectedPreflightProduct', requestedIds)
    const rows = await db.prepare(`SELECT p.id,p.name,p.barcode,p.image_path,p.is_active,COALESCE(p.is_group,0) AS is_group,p.updated_at,
      p.cost_price_usd,p.cost_price_khr,p.selling_price_usd,p.selling_price_khr,p.wholesale_price_usd,p.wholesale_price_khr,
      COALESCE(SUM(bs.quantity),0) AS stock_quantity
      FROM products p LEFT JOIN branch_stock bs ON bs.product_id=p.id WHERE p.id IN (${sql}) GROUP BY p.id ORDER BY p.id`)
      .all<SelectedConflictProductRow>(params)
    const eligibility = chooseProductConflictMergePair(rows)
    if (!eligibility.eligible) {
      skipped.push({ ordinal, case_key: requested.case_key, product_ids: requestedIds, code: eligibility.code, message: eligibility.message })
      continue
    }
    const keeper = eligibility.keeper as SelectedConflictProductRow
    const discarded = eligibility.discarded as SelectedConflictProductRow
    const clusterNameKey = sqliteNameKey(keeper.name)
    const [memberIds, stockImpact, imageChanges] = await Promise.all([
      readSelectedConflictClusterMemberIds(db, requested.cluster_type, authoritativeClusterValue, clusterNameKey),
      readMergeStockImpact(db, discarded.id, new Map()),
      productMergeChangesImages(db, [{ keeper, discarded }]),
    ])
    const after = await readSelectedConflictFingerprint(db, keeper.id, discarded.id, requested.cluster_type, authoritativeClusterValue, clusterNameKey)
    if (memberIds.length !== 2 || memberIds.some((id, index) => id !== requestedIds[index]) || before.fingerprint !== after.fingerprint) {
      skipped.push({ ordinal, case_key: requested.case_key, product_ids: requestedIds, code: 'merge_state_conflict', message: 'This conflict changed during final validation. Refresh the combined review.' })
      continue
    }
    const stateDigest = await productConflictSha256({
      version: PRODUCT_CONFLICT_MERGE_MANIFEST_VERSION, cost_dependency_version: 1, case_key: requested.case_key,
      keep_id: keeper.id, merge_id: discarded.id, state: after.fingerprint,
    })
    prepared.push({
      ordinal, caseKey: requested.case_key, keeper, discarded, stateDigest, stateGuards: after.guards,
      needsStockChoice: mergeStockImpactNeedsChoice(stockImpact), imageChanges,
      statementEstimate: selectedConflictLightStatementEstimate(after.fingerprint, keeper.id, discarded.id, canChangeImages),
    })
  }
  return { prepared, skipped }
}

type SelectedConflictRunRow = {
  id: string
  actor_id: number
  request_id: string
  request_digest: string
  manifest_version: number
  manifest_digest: string
  request_json: string
  status: string
  result_json: string | null
}

type SelectedConflictRunCaseRow = {
  run_id: string
  ordinal: number
  case_key: string
  keeper_product_id: number
  merged_product_id: number
  expected_state_digest: string
  stock_choice: 'merge' | 'write_off' | null
  operation_id: string
  status: 'planned' | 'committed' | 'history_pending' | 'undo_ready' | 'refused'
  action_history_id: number | null
  refusal_code: string | null
  error: string | null
}

async function selectedConflictManifestDigest(cases: ReadonlyArray<Pick<SelectedConflictPreparedCase,
  'caseKey' | 'keeper' | 'discarded' | 'stateDigest'>>): Promise<string> {
  return productConflictSha256({
    manifest_version: PRODUCT_CONFLICT_MERGE_MANIFEST_VERSION,
    cases: cases.map((item, ordinal) => ({
      ordinal,
      case_key: item.caseKey,
      keep_id: item.keeper.id,
      merge_id: item.discarded.id,
      state_digest: item.stateDigest,
    })),
  })
}

function selectedConflictBlocked(
  item: Pick<SelectedConflictPreparedCase, 'imageChanges' | 'statementEstimate'>,
  canChangeImages: boolean,
): { code: string; message: string } | null {
  if (item.imageChanges && !canChangeImages) {
    return { code: 'image_permission_required', message: 'This merge changes product images and requires full image permission.' }
  }
  if (Math.max(item.statementEstimate.merge, item.statementEstimate.write_off) > 100) {
    return { code: 'merge_case_exceeds_safe_limit', message: 'This product has too many linked rows for one safe merge case.' }
  }
  return null
}

async function reconcileSelectedConflictHistory(
  env: Env,
  db: ReturnType<typeof getDb>,
  item: SelectedConflictRunCaseRow,
): Promise<{ undoAvailability: 'ready' | 'pending' | 'unavailable'; actionHistoryId: number | null }> {
  const record = await db.prepare(`
    SELECT h.id AS history_id,s.payload_json
    FROM action_history h
    JOIN undo_snapshots s ON s.id=CAST(json_extract(h.undo_payload,'$.snapshot_id') AS INTEGER)
    WHERE json_extract(h.undo_payload,'$.operation_id')=@operationId
      AND json_extract(h.undo_payload,'$.applier')='product.merge'
    ORDER BY h.id DESC LIMIT 1
  `).get<{ history_id: number; payload_json: string }>({ operationId: item.operation_id })
  if (!record?.payload_json) {
    await db.prepare(`UPDATE product_conflict_merge_run_cases
      SET status='history_pending',action_history_id=NULL,updated_at=CURRENT_TIMESTAMP
      WHERE run_id=@runId AND ordinal=@ordinal AND status IN ('committed','history_pending','undo_ready')`)
      .run({ runId: item.run_id, ordinal: item.ordinal })
    return { undoAvailability: 'unavailable', actionHistoryId: null }
  }
  let reversal: MergeReversal
  try { reversal = JSON.parse(record.payload_json) as MergeReversal }
  catch {
    await db.prepare(`UPDATE product_conflict_merge_run_cases
      SET status='history_pending',action_history_id=@historyId,updated_at=CURRENT_TIMESTAMP
      WHERE run_id=@runId AND ordinal=@ordinal AND status IN ('committed','history_pending','undo_ready')`)
      .run({ historyId: Number(record.history_id) || null, runId: item.run_id, ordinal: item.ordinal })
    return { undoAvailability: 'unavailable', actionHistoryId: Number(record.history_id) || null }
  }
  const finalized = await finalizeAtomicMergeHistory(env, item.operation_id, reversal, db)
  if (finalized.fingerprintReady) {
    await db.prepare(`UPDATE product_conflict_merge_run_cases
      SET status='undo_ready',action_history_id=@historyId,updated_at=CURRENT_TIMESTAMP
      WHERE run_id=@runId AND ordinal=@ordinal AND status IN ('committed','history_pending')`)
      .run({ historyId: finalized.actionHistoryId, runId: item.run_id, ordinal: item.ordinal })
  } else {
    await db.prepare(`UPDATE product_conflict_merge_run_cases
      SET status='history_pending',action_history_id=COALESCE(action_history_id,@historyId),updated_at=CURRENT_TIMESTAMP
      WHERE run_id=@runId AND ordinal=@ordinal AND status IN ('committed','history_pending')`)
      .run({ historyId: finalized.actionHistoryId, runId: item.run_id, ordinal: item.ordinal })
  }
  return {
    undoAvailability: finalized.fingerprintReady ? 'ready' : 'pending',
    actionHistoryId: finalized.actionHistoryId,
  }
}

async function readSelectedConflictUndoAvailability(
  db: ReturnType<typeof getDb>,
  item: SelectedConflictRunCaseRow,
): Promise<{ availability: 'ready' | 'pending' | 'unavailable'; actionHistoryId: number | null }> {
  const record = await db.prepare(`
    SELECT h.id AS history_id,h.reversible,h.status AS history_status,s.id AS snapshot_id,s.payload_json
    FROM action_history h
    LEFT JOIN undo_snapshots s ON s.id=CAST(json_extract(h.undo_payload,'$.snapshot_id') AS INTEGER)
    WHERE json_extract(h.undo_payload,'$.operation_id')=@operationId
      AND json_extract(h.undo_payload,'$.applier')='product.merge'
    ORDER BY h.id DESC LIMIT 1
  `).get<{ history_id: number; reversible: number; history_status: string; snapshot_id: number | null; payload_json: string | null }>({ operationId: item.operation_id })
  const historyId = Number(record?.history_id)
  if (!Number.isSafeInteger(historyId) || historyId <= 0 || !record?.snapshot_id || !record.payload_json) {
    return { availability: 'unavailable', actionHistoryId: null }
  }
  try {
    const payload = JSON.parse(record.payload_json) as { fingerprintPending?: unknown; operationId?: unknown }
    if (payload.operationId !== item.operation_id) return { availability: 'unavailable', actionHistoryId: historyId }
    if (payload.fingerprintPending === false && Number(record.reversible) === 1 && record.history_status === 'undoable') {
      return { availability: 'ready', actionHistoryId: historyId }
    }
    return { availability: 'pending', actionHistoryId: historyId }
  } catch {
    return { availability: 'unavailable', actionHistoryId: historyId }
  }
}

type ProductConflictActionReviewRow = {
  id: string; actor_id: number; request_id: string; request_digest: string; draft_digest: string; status: string
  finalize_digest: string | null; manifest_digest: string | null
  requested_action_count: number; requested_group_count: number; requested_removal_count: number
  actionable_group_count: number; blocked_group_count: number; total_member_count: number; expires_at: string
}

type ProductConflictActionStoredGroupRow = {
  ordinal: number; group_key: string; source_group_keys_json: string; member_ids_json: string; status: string
  state_digest: string; detail_json: string; resolution_json: string | null; final_plan_json: string | null; operation_id: string | null
  action_history_id?: number | null; reversal_generation?: number
}

type ProductConflictActionStoredRemovalRow = ProductRemoveOperationRow & {
  action_ordinal: number
  blocker_code: string | null
  error_message: string | null
}

function productConflictActionCursor(value: string | undefined): number | null {
  if (value == null || value === '') return 0
  if (!/^\d{1,4}$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed < 1600 ? parsed : null
}

function productConflictActionPageLimit(value: string | undefined): number | null {
  if (value == null || value === '') return 50
  if (!/^\d{1,3}$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= PRODUCT_CONFLICT_ACTION_PAGE_MAX ? parsed : null
}

async function readProductConflictActionReview(db: ReturnType<typeof getDb>, actorId: number, reviewId: string) {
  return db.prepare(`SELECT id,actor_id,request_id,request_digest,draft_digest,finalize_digest,manifest_digest,status,
    requested_action_count,requested_group_count,requested_removal_count,actionable_group_count,blocked_group_count,total_member_count,expires_at
    FROM product_conflict_action_reviews WHERE id=@reviewId AND actor_id=@actorId`)
    .get<ProductConflictActionReviewRow>({ reviewId, actorId })
}

async function productConflictActionReviewPage(db: ReturnType<typeof getDb>, reviewId: string, cursor: number, limit: number) {
  const rows = await db.prepare(`SELECT ordinal,group_key,source_group_keys_json,member_ids_json,status,state_digest,detail_json,
    resolution_json,final_plan_json,operation_id FROM product_conflict_action_groups
    WHERE review_id=@reviewId AND ordinal>=@cursor ORDER BY ordinal LIMIT @limit`)
    .all<ProductConflictActionStoredGroupRow>({ reviewId, cursor, limit: limit + 1 })
  const removalRows = await db.prepare(`SELECT operation_id,actor_id,requester_id,source,request_id,review_id,action_ordinal,
    product_id,reason,state_digest,plan_digest,plan_json,status,blocker_code,error_message,pending_action_id,undo_snapshot_id,
    action_history_id,generation,response_json FROM product_remove_operations
    WHERE review_id=@reviewId AND action_ordinal>=@cursor ORDER BY action_ordinal LIMIT @limit`)
    .all<ProductConflictActionStoredRemovalRow>({ reviewId, cursor, limit: limit + 1 })
  const actions = [
    ...rows.map((row) => ({ kind: 'group' as const, ordinal: Number(row.ordinal), row })),
    ...removalRows.map((row) => ({ kind: 'removal' as const, ordinal: Number(row.action_ordinal), row })),
  ].sort((left, right) => left.ordinal - right.ordinal).slice(0, limit + 1)
  const pageActions = actions.slice(0, limit)
  const groups = pageActions.filter((item) => item.kind === 'group').map((item) => {
    const row = item.row as ProductConflictActionStoredGroupRow
    try {
      const detail = JSON.parse(row.detail_json)
      if (!detail || typeof detail !== 'object' || Array.isArray(detail)) throw new Error('invalid detail')
      const resolution = row.resolution_json ? JSON.parse(row.resolution_json) : null
      const finalPlan = row.final_plan_json ? JSON.parse(row.final_plan_json) : null
      const { cost_dependency: _costDependency, ...publicDetail } = detail
      return { ordinal: Number(row.ordinal), ...publicDetail, status: row.status, resolution,
        projected_result: finalPlan?.projected_result ?? null }
    } catch { throw new ProductConflictMergeValidationError('The stored conflict review is unreadable.', 'review_corrupt', 409) }
  })
  const removals = pageActions.filter((item) => item.kind === 'removal').map((item) => {
    const row = item.row as ProductConflictActionStoredRemovalRow
    try {
      const detail = JSON.parse(row.plan_json)
      return { action_ordinal: Number(row.action_ordinal), product_id: Number(row.product_id), reason: row.reason,
        status: row.status, operation_id: row.operation_id, state_digest: row.state_digest, plan_digest: row.plan_digest,
        blocker: row.blocker_code ? { code: row.blocker_code, message: row.error_message } : null,
        product: detail.product ?? null, branch_stock: detail.branch_stock ?? [], batches: detail.batches ?? [],
        branch_batch_stock: detail.branch_batch_stock ?? [], source_bytes: Number(detail.source_bytes) || 0 }
    } catch { throw new ProductConflictMergeValidationError('The stored removal review is unreadable.', 'review_corrupt', 409) }
  })
  return { cursor: String(cursor), next_cursor: actions.length > limit ? String(actions[limit].ordinal) : null, limit, groups, removals }
}

async function readProductConflictActionStoredRemovals(db: ReturnType<typeof getDb>, reviewId: string) {
  return db.prepare(`SELECT operation_id,actor_id,requester_id,source,request_id,review_id,action_ordinal,product_id,reason,
    state_digest,plan_digest,plan_json,status,blocker_code,error_message,pending_action_id,undo_snapshot_id,action_history_id,generation,response_json
    FROM product_remove_operations WHERE review_id=@reviewId ORDER BY action_ordinal`)
    .all<ProductConflictActionStoredRemovalRow>({ reviewId })
}

async function productConflictActionReviewResponse(db: ReturnType<typeof getDb>, review: ProductConflictActionReviewRow, cursor = 0, limit = 50) {
  return {
    success: true, manifest_version: 1, resolution_version: 2, review_id: review.id,
    draft_digest: review.draft_digest, manifest_digest: review.manifest_digest, status: review.status, expires_at: review.expires_at,
    counts: {
      requested_actions: Number(review.requested_action_count), requested_groups: Number(review.requested_group_count),
      requested_removals: Number(review.requested_removal_count), actionable_groups: Number(review.actionable_group_count),
      blocked_groups: Number(review.blocked_group_count), total_members: Number(review.total_member_count),
    },
    page: await productConflictActionReviewPage(db, review.id, cursor, limit),
  }
}

type ProductConflictCostDependency = { version: 1; entries: Array<{ product_id: number; entry: { id: number; cost_usd: unknown; baseline_batch_id: number } | null }> }
type ProductConflictCostPlan = ProductConflictActionGroupPlan & { cost_dependency?: ProductConflictCostDependency }

function productConflictLatestCostEntrySql(product: string): string {
  return `(SELECT json_object('id',entry.id,'cost_usd',${selectedConflictExactScalarSql('entry.cost_usd')},'baseline_batch_id',entry.baseline_batch_id)
    FROM product_cost_entries entry WHERE entry.product_id=${product} ORDER BY entry.id DESC LIMIT 1)`
}

function productConflictCostPredicateSql(): string {
  return `NOT EXISTS(SELECT 1 FROM json_each(@costEntriesJson) expected
    WHERE COALESCE(${productConflictLatestCostEntrySql("CAST(json_extract(expected.value,'$.product_id') AS INTEGER)")},'null')
      IS NOT COALESCE(json_extract(expected.value,'$.entry'),'null'))`
}

function productConflictCostEntries(plan: ProductConflictCostPlan, keeperId?: number, completedIds: number[] = []): ProductConflictCostDependency['entries'] {
  const dependency = plan.cost_dependency
  if (!dependency) return []
  const ids = plan.member_ids.map(Number)
  if (dependency.version !== 1 || !Array.isArray(dependency.entries) || dependency.entries.length !== ids.length
    || dependency.entries.some((row,index) => row.product_id !== ids[index]
      || row.entry !== null && (!Number.isSafeInteger(row.entry.id) || row.entry.id <= 0
        || !Number.isSafeInteger(row.entry.baseline_batch_id) || row.entry.baseline_batch_id < 0
        || !Array.isArray(row.entry.cost_usd) || row.entry.cost_usd.length !== 2))) {
    throw new ProductConflictMergeValidationError('The stored cost dependency is unreadable.', 'review_corrupt', 409)
  }
  const completed = new Set(completedIds)
  const latest = dependency.entries.filter(row => row.product_id === keeperId || completed.has(row.product_id))
    .map(row => row.entry).filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((left,right) => right.id-left.id)[0] ?? null
  return dependency.entries.map(row => ({ product_id: row.product_id,
    entry: row.product_id === keeperId ? latest : completed.has(row.product_id) ? null : row.entry }))
}

function productConflictCostGraph(plans: ProductConflictCostPlan[]): MergeCostPreviewGraph {
  const graph: MergeCostPreviewGraph = { products: [], batches: [], batchStock: [], currentCostEntries: [] }
  for (const plan of plans) {
    graph.products.push(...plan.members)
    const batches = new Map<number, Record<string,unknown>>()
    for (const row of plan.lots.rows) {
      batches.set(row.batch_id, { ...row,id:row.batch_id,variant_product_id:row.product_id })
      if (row.branch_id !== null) graph.batchStock.push({ batch_id:row.batch_id,branch_id:row.branch_id,quantity:row.quantity })
    }
    graph.batches.push(...batches.values())
    for (const row of productConflictCostEntries(plan)) {
      if (row.entry) {
        const [type,value] = row.entry.cost_usd as [string,unknown]
        graph.currentCostEntries.push({ ...row.entry,product_id:row.product_id,
          cost_usd:type==='null'?null:type==='real'||type==='integer'?Number(value):value })
      }
    }
  }
  return graph
}

type ProductConflictActionFinalPlan = {
  version: 1
  authority: 'reviewed_product_conflict_v2'
  review_id: string
  group_key: string
  draft_digest: string
  reviewed_state_digest: string
  operation_id: string
  eligibility: { basis: 'name' | 'barcode'; value: string }
  member_ids: number[]
  keeper_id: number
  fold_members: Array<{ member_id: number; operation_id: string }>
  cluster_plan: ProductMergeClusterPlan
  cost_dependency?: ProductConflictCostDependency
  selected: {
    barcode: { mode: 'canonical' | 'member' | 'clear'; source_product_id: number | null; value: string }
    category: { source_product_id: number; value: unknown; categories: unknown }
    brand: { source_product_id: number; value: unknown; brands: unknown; brand_compact: string }
    unit: { source_product_id: number; value: unknown; unit_normalized: string }
  }
  image_effect: boolean
  reviewed_images: Array<{ product_id: number; image_path: string; sort_order: number | null }>
  projected_result: {
    costAuthority?: MergeCostAuthority
    economics: ProductMergeEconomics['merged']
    barcode: string
    category: unknown
    categories: unknown
    brand: unknown
    brands: unknown
    brand_compact: string
    unit: unknown
    unit_normalized: string
    stock_by_branch: ProductConflictActionGroupPlan['stock']['projected_by_branch']
    lot_dispositions: Array<ProductConflictActionLotRow & {
      source_batch_id: number; target_batch_id: number; collision: 'fold' | 'reparent'
    }>
  }
}

function parseProductConflictStoredArray(value: string, field: string): unknown[] {
  try {
    const parsed = JSON.parse(value)
    if (!Array.isArray(parsed)) throw new Error('not an array')
    return parsed
  } catch { throw new ProductConflictMergeValidationError(`The stored conflict review ${field} is unreadable.`, 'review_corrupt', 409) }
}

async function readProductConflictActionStoredGroups(db: ReturnType<typeof getDb>, reviewId: string) {
  const rows: ProductConflictActionStoredGroupRow[] = []
  let cursor = 0
  while (true) {
    const page = await db.prepare(`SELECT ordinal,group_key,source_group_keys_json,member_ids_json,status,state_digest,detail_json,
      resolution_json,final_plan_json,operation_id FROM product_conflict_action_groups
      WHERE review_id=@reviewId AND ordinal>=@cursor ORDER BY ordinal LIMIT 11`)
      .all<ProductConflictActionStoredGroupRow>({ reviewId, cursor })
    rows.push(...page.slice(0, 10))
    if (page.length <= 10) return rows
    cursor = Number(page[10].ordinal)
  }
}

function productConflictActionPlanMember(plan: ProductConflictActionGroupPlan, productId: number): Record<string, unknown> {
  const member = plan.members.find((candidate) => Number(candidate.id) === productId)
  if (!member) throw new ProductConflictMergeValidationError('A selected field source is not a current group member.', 'invalid_resolution')
  return member
}

async function buildProductConflictActionFinalPlan(
  review: ProductConflictActionReviewRow,
  plan: ProductConflictCostPlan & { state_digest: string },
  resolution: ProductConflictActionFinalizeResolution,
  imageEffect: boolean,
  imageRows: Array<{ product_id: number; image_path: string; sort_order: number | null }>,
): Promise<ProductConflictActionFinalPlan> {
  if (plan.blocked || plan.detail_status !== 'complete' || !plan.eligibility_basis || !plan.eligibility_value) {
    throw new ProductConflictMergeValidationError('Blocked conflict groups cannot be finalized.', 'invalid_resolution')
  }
  const memberIds = plan.member_ids.map(Number)
  const members = new Set(memberIds)
  const selectedIds = [resolution.keeper_id, resolution.category_source_id, resolution.brand_source_id, resolution.unit_source_id]
  if (resolution.barcode.mode === 'member') selectedIds.push(resolution.barcode.source_product_id)
  if (selectedIds.some((id) => !members.has(id))) {
    throw new ProductConflictMergeValidationError('Every keeper and field source must belong to its conflict group.', 'invalid_resolution')
  }
  productConflictActionPlanMember(plan, resolution.keeper_id)
  const categorySource = productConflictActionPlanMember(plan, resolution.category_source_id)
  const brandSource = productConflictActionPlanMember(plan, resolution.brand_source_id)
  const unitSource = productConflictActionPlanMember(plan, resolution.unit_source_id)
  let barcodeSourceId: number | null = null
  let barcodeValue = ''
  if (resolution.barcode.mode === 'canonical') {
    if (plan.eligibility_basis !== 'barcode') {
      throw new ProductConflictMergeValidationError('Canonical barcode is available only for a barcode-eligible group.', 'invalid_resolution')
    }
    barcodeValue = canonicalProductBarcode(plan.members.map((member) => ({ id: Number(member.id), barcode: member.barcode })))
  } else if (resolution.barcode.mode === 'member') {
    barcodeSourceId = resolution.barcode.source_product_id
    barcodeValue = identityBarcodeKey(productConflictActionPlanMember(plan, barcodeSourceId).barcode)
  }
  const groupOperationId = `product-merge-group-${(await productConflictSha256({ review_id: review.id, group_key: plan.group_key })).slice(7)}`
  const foldMembers = memberIds.filter((id) => id !== resolution.keeper_id).sort((a, b) => a - b)
  const foldOperations = []
  for (const memberId of foldMembers) foldOperations.push({
    member_id: memberId,
    operation_id: `product-merge-member-${(await productConflictSha256({ review_id: review.id, group_key: plan.group_key, member_id: memberId })).slice(7)}`,
  })
  const clusterPlan = createProductMergeClusterPlan(
    `reviewed:${plan.eligibility_basis}:${plan.eligibility_value}`,
    resolution.keeper_id,
    plan.members,
  )
  // 16 Nov 2026: a lot folds into the kept lot received the same business day, else it is created (productMergeLots.ts).
  // Each fold reads the keeper as the earlier folds left it, so a lot an earlier member created is a target for the next.
  const distinctLots = (rows: readonly ProductConflictActionLotRow[]): MergeLotRow[] => [...new Map(rows.map((row) => [Number(row.batch_id),
    { id: Number(row.batch_id), received_at: row.received_at, batch_number: row.batch_number, batch_key: row.batch_key,
      supplier_id: row.supplier_id, supplier_name: row.supplier_name, payment_status: row.payment_status, credit_due_date: row.credit_due_date, created_at: row.created_at }])).values()]
  const keeperLots = distinctLots(plan.lots.rows.filter((row) => Number(row.product_id) === resolution.keeper_id))
  const lotDispositions: ProductConflictActionFinalPlan['projected_result']['lot_dispositions'] = []
  for (const memberId of foldMembers) {
    const memberRows = plan.lots.rows.filter((candidate) => Number(candidate.product_id) === memberId)
    const memberLots = distinctLots(memberRows)
    const lotMatches = matchDuplicateLots(keeperLots, memberLots)
    for (const row of memberRows) {
      const target = lotMatches.get(Number(row.batch_id))
      lotDispositions.push({ ...row, source_batch_id: Number(row.batch_id), target_batch_id: target ?? Number(row.batch_id),
        collision: target ? 'fold' : 'reparent' })
    }
    keeperLots.push(...memberLots.filter((lot) => !lotMatches.has(Number(lot.id))))
  }
  const category = categorySource.category ?? null
  const categories = categorySource.categories ?? null
  const brand = brandSource.brand ?? null
  const brands = brandSource.brands ?? null
  const unit = unitSource.unit ?? null
  return {
    version: 1, authority: 'reviewed_product_conflict_v2', review_id: review.id, group_key: plan.group_key,
    draft_digest: review.draft_digest, reviewed_state_digest: plan.state_digest, operation_id: groupOperationId,
    eligibility: { basis: plan.eligibility_basis, value: plan.eligibility_value }, member_ids: memberIds,
    keeper_id: resolution.keeper_id, fold_members: foldOperations, cluster_plan: clusterPlan,
    ...(plan.cost_dependency ? { cost_dependency: plan.cost_dependency } : {}),
    selected: {
      barcode: { mode: resolution.barcode.mode, source_product_id: barcodeSourceId, value: barcodeValue },
      category: { source_product_id: resolution.category_source_id, value: category, categories },
      brand: { source_product_id: resolution.brand_source_id, value: brand, brands, brand_compact: compactSearchText(brand) },
      unit: { source_product_id: resolution.unit_source_id, value: unit, unit_normalized: normalizeSearchText(unit) },
    },
    image_effect: imageEffect, reviewed_images: imageRows,
    projected_result: {
      economics: plan.economics.merged, barcode: barcodeValue, category, categories, brand, brands,
      brand_compact: compactSearchText(brand), unit, unit_normalized: normalizeSearchText(unit),
      stock_by_branch: plan.stock.projected_by_branch, lot_dispositions: lotDispositions,
    },
  }
}

async function rebuildProductConflictActionStoredPlans(
  db: ReturnType<typeof getDb>, storedGroups: ProductConflictActionStoredGroupRow[],
) {
  const mergeGroups = storedGroups.map((row) => ({
    group_key: row.group_key,
    member_ids: parseProductConflictStoredArray(row.member_ids_json, 'member ids').map(Number),
  }))
  const rebuilt = await buildProductConflictActionReviewPlans(db, mergeGroups)
  const byKey = new Map(rebuilt.map((plan) => [plan.group_key, plan]))
  const plans: Array<ProductConflictActionGroupPlan & { state_digest: string }> = []
  for (const stored of storedGroups) {
    const current = byKey.get(stored.group_key)
    if (!current) throw new ProductConflictMergeValidationError('A reviewed conflict group is missing.', 'review_state_conflict', 409)
    const { state_digest: _ignored, ...currentWithoutDigest } = current
    const sourceKeys = parseProductConflictStoredArray(stored.source_group_keys_json, 'source group keys').map(String)
    const adjusted = { ...currentWithoutDigest, source_group_keys: sourceKeys }
    const stateDigest = await productConflictSha256({ version: 2, group: adjusted })
    plans.push({ ...adjusted, state_digest: stateDigest })
  }
  return plans
}

async function readProductConflictActionImageRows(db: ReturnType<typeof getDb>, productIds: number[]) {
  const rows: Array<{ product_id: number; image_path: string; sort_order: number | null }> = []
  let count = 0
  let bytes = 0
  for (let offset = 0; offset < productIds.length; offset += PRODUCT_CONFLICT_ACTION_READ_CHUNK) {
    const chunk = productIds.slice(offset, offset + PRODUCT_CONFLICT_ACTION_READ_CHUNK)
    const { sql, params } = buildInClause('reviewImageProduct', chunk)
    const stats = await db.prepare(`SELECT COUNT(*) AS count,
      COALESCE(SUM(length(CAST(COALESCE(image_path,'') AS BLOB))),0) AS bytes
      FROM product_images WHERE product_id IN (${sql})`).get<{ count: number; bytes: number }>(params)
    count += Number(stats?.count) || 0
    bytes += Number(stats?.bytes) || 0
  }
  if (count > productIds.length * ADMIN_MAX_IMAGES_PER_PRODUCT || bytes > PRODUCT_CONFLICT_ACTION_MAX_REVIEW_DETAIL_BYTES) {
    throw new ProductConflictMergeValidationError('Product images changed beyond the bounded review.', 'review_state_conflict', 409)
  }
  for (let offset = 0; offset < productIds.length; offset += PRODUCT_CONFLICT_ACTION_READ_CHUNK) {
    const chunk = productIds.slice(offset, offset + PRODUCT_CONFLICT_ACTION_READ_CHUNK)
    const { sql, params } = buildInClause('reviewImageProduct', chunk)
    rows.push(...await db.prepare(`SELECT product_id,image_path,sort_order FROM product_images
      WHERE product_id IN (${sql}) ORDER BY product_id,sort_order,id`)
      .all<{ product_id: number; image_path: string; sort_order: number | null }>(params))
  }
  return rows.map((row) => ({ product_id: Number(row.product_id), image_path: String(row.image_path),
    sort_order: row.sort_order == null ? null : Number(row.sort_order) }))
}

function productConflictActionImageEffect(
  plan: ProductConflictActionGroupPlan,
  keeperId: number,
  imageRows: Array<{ product_id: number; image_path: string; sort_order: number | null }>,
): boolean {
  const discarded = new Set(plan.member_ids.filter((id) => id !== keeperId))
  if (imageRows.some((row) => discarded.has(row.product_id))) return true
  const keeper = productConflictActionPlanMember(plan, keeperId)
  return !String(keeper.image_path ?? '').trim()
    && plan.members.some((member) => discarded.has(Number(member.id)) && Boolean(String(member.image_path ?? '').trim()))
}

function productConflictActionFinalizeStateGuard(
  plans: Array<ProductConflictCostPlan & { state_digest: string }>,
  imageRows: Array<{ product_id: number; image_path: string; sort_order: number | null }>,
) {
  const memberIds = [...new Set(plans.flatMap((plan) => plan.member_ids))].sort((a, b) => a - b)
  const products = plans.flatMap((plan) => plan.members).sort((a, b) => Number(a.id) - Number(b.id))
  const stock = plans.flatMap((plan) => plan.stock.rows)
    .sort((a, b) => Number(a.product_id) - Number(b.product_id) || Number(a.branch_id) - Number(b.branch_id))
  const lots = plans.flatMap((plan) => plan.lots.rows)
    .sort((a, b) => Number(a.product_id) - Number(b.product_id) || Number(a.batch_id) - Number(b.batch_id)
      || Number(a.branch_id ?? -1) - Number(b.branch_id ?? -1))
  const productFields = ['name', 'barcode', 'category', 'categories', 'brand', 'brands', 'brand_compact', 'unit', 'unit_normalized', 'image_path',
    'updated_at', 'cost_price_usd', 'cost_price_khr', 'selling_price_usd', 'selling_price_khr', 'wholesale_price_usd', 'wholesale_price_khr']
  const lotFields = ['batch_key', 'lot_code', 'expiry_date', 'received_at', 'is_active', 'notes', 'unit_cost_usd', 'received_quantity',
    'received_branch_id', 'received_cost_usd', 'supplier_id', 'supplier_name', 'payment_status', 'credit_due_date', 'quantity']
  const productMismatch = productFields.map((field) => `p.${field} IS NOT json_extract(expected.value,'$.${field}')`).join(' OR ')
  const lotMismatch = lotFields.map((field) => `${field === 'quantity' ? 'bbs' : 'pb'}.${field} IS NOT json_extract(expected.value,'$.${field}')`).join(' OR ')
  return {
    sql: `SELECT CASE WHEN ${productConflictCostPredicateSql()} AND
      (SELECT COUNT(*) FROM products WHERE id IN (SELECT CAST(value AS INTEGER) FROM json_each(@memberIdsJson)))=json_array_length(@productsJson)
      AND NOT EXISTS(SELECT 1 FROM json_each(@productsJson) expected LEFT JOIN products p
        ON p.id=CAST(json_extract(expected.value,'$.id') AS INTEGER)
        WHERE p.id IS NULL OR COALESCE(p.is_active,0)<>1 OR COALESCE(p.is_group,0)<>0 OR ${productMismatch})
      AND (SELECT COUNT(*) FROM branch_stock WHERE product_id IN (SELECT CAST(value AS INTEGER) FROM json_each(@memberIdsJson)))=json_array_length(@stockJson)
      AND NOT EXISTS(SELECT 1 FROM json_each(@stockJson) expected LEFT JOIN branch_stock bs
        ON bs.product_id=CAST(json_extract(expected.value,'$.product_id') AS INTEGER)
       AND bs.branch_id=CAST(json_extract(expected.value,'$.branch_id') AS INTEGER)
       LEFT JOIN branches b ON b.id=bs.branch_id
       WHERE bs.product_id IS NULL OR bs.quantity IS NOT json_extract(expected.value,'$.quantity')
          OR b.name IS NOT json_extract(expected.value,'$.branch_name'))
      AND (SELECT COUNT(*) FROM product_batches pb LEFT JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id
        WHERE pb.variant_product_id IN (SELECT CAST(value AS INTEGER) FROM json_each(@memberIdsJson)))=json_array_length(@lotsJson)
      AND NOT EXISTS(SELECT 1 FROM json_each(@lotsJson) expected LEFT JOIN product_batches pb
        ON pb.variant_product_id=CAST(json_extract(expected.value,'$.product_id') AS INTEGER)
       AND pb.id=CAST(json_extract(expected.value,'$.batch_id') AS INTEGER)
       LEFT JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id
        AND bbs.branch_id IS json_extract(expected.value,'$.branch_id')
       WHERE pb.id IS NULL
          OR (json_extract(expected.value,'$.branch_id') IS NULL AND EXISTS(SELECT 1 FROM branch_batch_stock actual_bbs WHERE actual_bbs.batch_id=pb.id))
          OR (json_extract(expected.value,'$.branch_id') IS NOT NULL AND bbs.batch_id IS NULL)
          OR ${lotMismatch})
      AND (SELECT COUNT(*) FROM product_images WHERE product_id IN (SELECT CAST(value AS INTEGER) FROM json_each(@memberIdsJson)))=json_array_length(@imagesJson)
      AND NOT EXISTS(SELECT 1 FROM json_each(@imagesJson) expected LEFT JOIN product_images pi
        ON pi.product_id=CAST(json_extract(expected.value,'$.product_id') AS INTEGER)
       AND pi.image_path=json_extract(expected.value,'$.image_path')
       AND pi.sort_order IS json_extract(expected.value,'$.sort_order')
       WHERE pi.id IS NULL)
      THEN 1 ELSE json_extract('', '$') END AS product_conflict_finalize_state_guard`,
    params: {
      memberIdsJson: JSON.stringify(memberIds), productsJson: JSON.stringify(products), stockJson: JSON.stringify(stock),
      lotsJson: JSON.stringify(lots), imagesJson: JSON.stringify(imageRows),
      costEntriesJson: JSON.stringify(plans.flatMap(plan => productConflictCostEntries(plan))),
    },
  }
}

function chunkProductConflictActionRows<T>(rows: T[], maxBytes: number): T[][] {
  const chunks: T[][] = []
  let current: T[] = []
  let currentBytes = 2
  const encoder = new TextEncoder()
  for (const row of rows) {
    const rowBytes = encoder.encode(JSON.stringify(row)).length + (current.length ? 1 : 0)
    if (current.length && currentBytes + rowBytes > maxBytes) {
      chunks.push(current)
      current = [row]
      currentBytes = 2 + rowBytes - 1
    } else {
      current.push(row)
      currentBytes += rowBytes
    }
  }
  if (current.length) chunks.push(current)
  return chunks
}

function productConflictActionFinalizeStateGuards(
  plans: Array<ProductConflictCostPlan & { state_digest: string }>,
  imageRows: Array<{ product_id: number; image_path: string; sort_order: number | null }>,
) {
  return chunkProductConflictActionRows(plans, PRODUCT_CONFLICT_ACTION_MAX_GROUP_DETAIL_BYTES).map((chunk) => {
    const memberIds = new Set(chunk.flatMap((plan) => plan.member_ids))
    return productConflictActionFinalizeStateGuard(chunk, imageRows.filter((row) => memberIds.has(row.product_id)))
  })
}

function productConflictActionFinalizeResponse(
  review: ProductConflictActionReviewRow,
  storedGroups: ProductConflictActionStoredGroupRow[],
  finalPlans: ProductConflictActionFinalPlan[],
  manifestDigest: string,
  storedRemovals: ProductConflictActionStoredRemovalRow[] = [],
) {
  const mergeFolds = finalPlans.reduce((sum, plan) => sum + plan.fold_members.length, 0)
  return {
    success: true, manifest_version: 1, resolution_version: 2, review_id: review.id,
    manifest_digest: manifestDigest, status: 'finalized',
    costAuthorities: finalPlans.filter(plan => plan.projected_result.costAuthority).map(plan => ({ group_key:plan.group_key,costAuthority:plan.projected_result.costAuthority })),
    counts: {
      requested_groups: Number(review.requested_group_count), canonical_groups: storedGroups.length,
      ready_groups: finalPlans.length, blocked_groups: storedGroups.length - finalPlans.length,
      total_members: Number(review.total_member_count), merge_folds: mergeFolds,
      ...(storedRemovals.length ? {
        requested_actions: Number(review.requested_action_count), requested_removals: Number(review.requested_removal_count),
        ready_removals: storedRemovals.filter((row) => row.status !== 'blocked').length,
        blocked_removals: storedRemovals.filter((row) => row.status === 'blocked').length,
      } : {}),
    },
    summary: {
      groups_ready: finalPlans.length, groups_blocked: storedGroups.length - finalPlans.length,
      image_effect_groups: finalPlans.filter((plan) => plan.image_effect).length,
      ...(storedRemovals.length ? { removals_ready: storedRemovals.filter((row) => row.status !== 'blocked').length,
        removals_blocked: storedRemovals.filter((row) => row.status === 'blocked').length } : {}),
    },
  }
}

type ProductConflictActionInputStats = {
  compactProducts: ProductConflictActionProductRow[]
  productBytesById: Map<number, number>
  stockRowsByProductId: Map<number, number>
  stockBytesByProductId: Map<number, number>
  lotDetailRowsByProductId: Map<number, number>
  lotBytesByProductId: Map<number, number>
}

function productConflictActionMeasuredBytes(value: unknown): number {
  const measured = Number(value)
  return Number.isSafeInteger(measured) && measured > 0 ? measured : 0
}

async function readProductConflictActionInputStats(db: ReturnType<typeof getDb>, ids: number[]): Promise<ProductConflictActionInputStats> {
  const compactProducts: ProductConflictActionProductRow[] = []
  const productBytesById = new Map<number, number>()
  const stockRowsByProductId = new Map<number, number>()
  const stockBytesByProductId = new Map<number, number>()
  const lotDetailRowsByProductId = new Map<number, number>()
  const lotBytesByProductId = new Map<number, number>()
  for (let offset = 0; offset < ids.length; offset += PRODUCT_CONFLICT_ACTION_READ_CHUNK) {
    const chunk = ids.slice(offset, offset + PRODUCT_CONFLICT_ACTION_READ_CHUNK)
    const { sql, params } = buildInClause('reviewProduct', chunk)
    const productStats = await db.prepare(`SELECT id,is_active,COALESCE(is_group,0) AS is_group,
      cost_price_usd,cost_price_khr,selling_price_usd,selling_price_khr,wholesale_price_usd,wholesale_price_khr,
      length(CAST(COALESCE(name,'') AS BLOB))+length(CAST(COALESCE(barcode,'') AS BLOB))+
      length(CAST(COALESCE(category,'') AS BLOB))+length(CAST(COALESCE(categories,'') AS BLOB))+
      length(CAST(COALESCE(brand,'') AS BLOB))+length(CAST(COALESCE(brands,'') AS BLOB))+
      length(CAST(COALESCE(brand_compact,'') AS BLOB))+length(CAST(COALESCE(unit,'') AS BLOB))+
      length(CAST(COALESCE(unit_normalized,'') AS BLOB))+length(CAST(COALESCE(image_path,'') AS BLOB))+
      length(CAST(COALESCE(updated_at,'') AS BLOB))+length(CAST(COALESCE(cost_price_usd,'') AS BLOB))+
      length(CAST(COALESCE(cost_price_khr,'') AS BLOB))+length(CAST(COALESCE(selling_price_usd,'') AS BLOB))+
      length(CAST(COALESCE(selling_price_khr,'') AS BLOB))+length(CAST(COALESCE(wholesale_price_usd,'') AS BLOB))+
      length(CAST(COALESCE(wholesale_price_khr,'') AS BLOB))+
      length(CAST(COALESCE(${productConflictLatestCostEntrySql('products.id')},'') AS BLOB)) AS detail_bytes
      FROM products WHERE id IN (${sql}) ORDER BY id`).all<ProductConflictActionProductRow & { detail_bytes: number }>(params)
    for (const row of productStats) {
      const id = Number(row.id)
      productBytesById.set(id, productConflictActionMeasuredBytes(row.detail_bytes))
      compactProducts.push({
        id, name: null, barcode: null, category: null, categories: null, brand: null, brands: null,
        brand_compact: null, unit: null, unit_normalized: null, image_path: null,
        is_active: Number(row.is_active), is_group: Number(row.is_group), updated_at: null,
        cost_price_usd: row.cost_price_usd, cost_price_khr: row.cost_price_khr,
        selling_price_usd: row.selling_price_usd, selling_price_khr: row.selling_price_khr,
        wholesale_price_usd: row.wholesale_price_usd, wholesale_price_khr: row.wholesale_price_khr,
      })
    }
    const stockStats = await db.prepare(`SELECT bs.product_id,COUNT(*) AS detail_rows,
      COALESCE(SUM(length(CAST(COALESCE(bs.branch_id,'') AS BLOB))+
        length(CAST(COALESCE(b.name,'') AS BLOB))+length(CAST(COALESCE(bs.quantity,'') AS BLOB))+
        length(CAST(COALESCE(bs.rfid_confirmed_qty,'') AS BLOB))),0) AS detail_bytes
      FROM branch_stock bs LEFT JOIN branches b ON b.id=bs.branch_id
      WHERE bs.product_id IN (${sql}) GROUP BY bs.product_id ORDER BY bs.product_id`)
      .all<{ product_id: number; detail_rows: number; detail_bytes: number }>(params)
    for (const row of stockStats) {
      const id = Number(row.product_id)
      stockRowsByProductId.set(id, productConflictActionMeasuredBytes(row.detail_rows))
      stockBytesByProductId.set(id, productConflictActionMeasuredBytes(row.detail_bytes))
    }
    const lotStats = await db.prepare(`SELECT pb.variant_product_id AS product_id,COUNT(*) AS detail_rows,
      COALESCE(SUM(length(CAST(COALESCE(pb.id,'') AS BLOB))+length(CAST(COALESCE(pb.batch_key,'') AS BLOB))+
        length(CAST(COALESCE(pb.lot_code,'') AS BLOB))+length(CAST(COALESCE(pb.expiry_date,'') AS BLOB))+
        length(CAST(COALESCE(pb.received_at,'') AS BLOB))+length(CAST(COALESCE(pb.is_active,'') AS BLOB))+
        length(CAST(COALESCE(pb.notes,'') AS BLOB))+length(CAST(COALESCE(pb.unit_cost_usd,'') AS BLOB))+
        length(CAST(COALESCE(pb.received_quantity,'') AS BLOB))+length(CAST(COALESCE(pb.received_branch_id,'') AS BLOB))+
        length(CAST(COALESCE(pb.received_cost_usd,'') AS BLOB))+length(CAST(COALESCE(pb.supplier_id,'') AS BLOB))+
        length(CAST(COALESCE(pb.supplier_name,'') AS BLOB))+length(CAST(COALESCE(pb.payment_status,'') AS BLOB))+
        length(CAST(COALESCE(pb.credit_due_date,'') AS BLOB))+length(CAST(COALESCE(bbs.branch_id,'') AS BLOB))+
        length(CAST(COALESCE(bbs.quantity,'') AS BLOB))),0) AS detail_bytes
      FROM product_batches pb LEFT JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id
      WHERE pb.variant_product_id IN (${sql}) GROUP BY pb.variant_product_id ORDER BY pb.variant_product_id`)
      .all<{ product_id: number; detail_rows: number; detail_bytes: number }>(params)
    for (const row of lotStats) {
      const id = Number(row.product_id)
      lotDetailRowsByProductId.set(id, productConflictActionMeasuredBytes(row.detail_rows))
      lotBytesByProductId.set(id, productConflictActionMeasuredBytes(row.detail_bytes))
    }
  }
  return { compactProducts, productBytesById, stockRowsByProductId, stockBytesByProductId, lotDetailRowsByProductId, lotBytesByProductId }
}

function productConflictActionReviewExpired(review: ProductConflictActionReviewRow, now = Date.now()): boolean {
  const expires = Date.parse(review.expires_at)
  return review.status === 'expired' || (review.status === 'draft' && (!Number.isFinite(expires) || expires <= now))
}

async function expireProductConflictActionReview(db: ReturnType<typeof getDb>, review: ProductConflictActionReviewRow, env: Env) {
  await db.prepare(`UPDATE product_conflict_action_reviews SET status='expired',updated_at=CURRENT_TIMESTAMP
    WHERE id=@reviewId AND actor_id=@actorId AND status='draft'${env.DATABASE_COPY_OPERATOR_TOKEN || env.DB_BACKEND ? " AND NOT EXISTS (SELECT 1 FROM system_flags WHERE key = 'maintenance' AND CASE WHEN json_valid(value) THEN json_extract(value, '$.mode') END = 'database-move')" : ''}`).run({ reviewId: review.id, actorId: review.actor_id })
}

async function readBoundedProductConflictActionDetails(db: ReturnType<typeof getDb>, ids: number[], lotIds: number[]) {
  const products: ProductConflictActionProductRow[] = []
  const stock: ProductConflictActionStockRow[] = []
  const lots: ProductConflictActionLotRow[] = []
  for (let offset = 0; offset < ids.length; offset += PRODUCT_CONFLICT_ACTION_READ_CHUNK) {
    const chunk = ids.slice(offset, offset + PRODUCT_CONFLICT_ACTION_READ_CHUNK)
    const { sql, params } = buildInClause('reviewLotProduct', chunk)
    products.push(...await db.prepare(`SELECT id,name,barcode,category,categories,brand,brands,brand_compact,unit,unit_normalized,image_path,is_active,COALESCE(is_group,0) AS is_group,updated_at,
      cost_price_usd,cost_price_khr,selling_price_usd,selling_price_khr,wholesale_price_usd,wholesale_price_khr
      , ${productConflictLatestCostEntrySql('products.id')} AS latest_cost_entry_json
      FROM products WHERE id IN (${sql}) ORDER BY id`).all<ProductConflictActionProductRow>(params))
    stock.push(...await db.prepare(`SELECT bs.product_id,bs.branch_id,b.name AS branch_name,bs.quantity,bs.rfid_confirmed_qty
      FROM branch_stock bs LEFT JOIN branches b ON b.id=bs.branch_id WHERE bs.product_id IN (${sql})
      ORDER BY bs.product_id,bs.branch_id`).all<ProductConflictActionStockRow>(params))
  }
  for (let offset = 0; offset < lotIds.length; offset += PRODUCT_CONFLICT_ACTION_READ_CHUNK) {
    const chunk = lotIds.slice(offset, offset + PRODUCT_CONFLICT_ACTION_READ_CHUNK)
    const { sql, params } = buildInClause('reviewLotProduct', chunk)
    lots.push(...await db.prepare(`SELECT pb.variant_product_id AS product_id,pb.id AS batch_id,pb.batch_key,pb.batch_number,pb.lot_code,pb.expiry_date,pb.received_at,
      pb.is_active,pb.notes,pb.unit_cost_usd,pb.received_quantity,pb.received_branch_id,pb.received_cost_usd,
      pb.supplier_id,pb.supplier_name,pb.payment_status,pb.credit_due_date,pb.created_at,bbs.branch_id,bbs.quantity
      FROM product_batches pb LEFT JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id
      WHERE pb.variant_product_id IN (${sql}) ORDER BY pb.variant_product_id,pb.id,bbs.branch_id`).all<ProductConflictActionLotRow>(params))
  }
  return { products, stock, lots }
}

async function buildProductConflictActionReviewPlans(
  db: ReturnType<typeof getDb>,
  mergeGroups: ReturnType<typeof parseProductConflictActionPreviewRequest>['merge_groups'],
) {
  const ids = [...new Set(mergeGroups.flatMap((group) => group.member_ids))].sort((a, b) => a - b)
  const inputStats = await readProductConflictActionInputStats(db, ids)
  const detailRefusals = new Map<string, { lotRows: number; message: string; compact: boolean }>()
  const detailAllowedIds = new Set<number>()
  const lotAllowedIds = new Set<number>()
  let retainedDetailRows = 0
  let retainedDetailBytes = 0
  for (const group of canonicalizeProductConflictActionGroups(mergeGroups)) {
    const detailRows = group.member_ids.reduce((sum, id) => sum + (inputStats.lotDetailRowsByProductId.get(id) || 0), 0)
    const productBytes = group.member_ids.reduce((sum, id) => sum + (inputStats.productBytesById.get(id) || 0), 0)
    const stockRows = group.member_ids.reduce((sum, id) => sum + (inputStats.stockRowsByProductId.get(id) || 0), 0)
    const stockBytes = group.member_ids.reduce((sum, id) => sum + (inputStats.stockBytesByProductId.get(id) || 0), 0)
    const lotBytes = group.member_ids.reduce((sum, id) => sum + (inputStats.lotBytesByProductId.get(id) || 0), 0)
    // JSON escaping can expand one source byte to six bytes; fixed row allowances cover field names and punctuation.
    const baseEstimatedBytes = 6 * (productBytes + stockBytes) + group.member_ids.length * 512 + stockRows * 192
    const lotEstimatedBytes = 6 * lotBytes + detailRows * 640
    const compact = baseEstimatedBytes > PRODUCT_CONFLICT_ACTION_MAX_GROUP_SOURCE_BYTES
      || retainedDetailBytes + baseEstimatedBytes > PRODUCT_CONFLICT_ACTION_MAX_REVIEW_DETAIL_BYTES
    const refuseLots = detailRows > PRODUCT_CONFLICT_ACTION_MAX_LOT_ROWS_PER_GROUP
      || retainedDetailRows + detailRows > PRODUCT_CONFLICT_ACTION_MAX_LOT_ROWS_PER_REVIEW
      || baseEstimatedBytes + lotEstimatedBytes > PRODUCT_CONFLICT_ACTION_MAX_GROUP_SOURCE_BYTES
      || retainedDetailBytes + baseEstimatedBytes + lotEstimatedBytes > PRODUCT_CONFLICT_ACTION_MAX_REVIEW_DETAIL_BYTES
    if (compact) {
      detailRefusals.set(group.group_key, { lotRows: detailRows, message: 'This group detail is too large for one bounded review. Review it separately.', compact: true })
    } else if (refuseLots) {
      retainedDetailBytes += baseEstimatedBytes
      group.member_ids.forEach((id) => detailAllowedIds.add(id))
      detailRefusals.set(group.group_key, { lotRows: detailRows, message: 'This group has too much lot history for one bounded review. Review it separately.', compact: false })
    } else {
      retainedDetailRows += detailRows
      retainedDetailBytes += baseEstimatedBytes + lotEstimatedBytes
      group.member_ids.forEach((id) => { detailAllowedIds.add(id); lotAllowedIds.add(id) })
    }
  }
  const inputs = await readBoundedProductConflictActionDetails(db,
    [...detailAllowedIds].sort((a, b) => a - b), [...lotAllowedIds].sort((a, b) => a - b))
  const productsById = new Map(inputStats.compactProducts.map((row) => [Number(row.id), row]))
  inputs.products.forEach((row) => productsById.set(Number(row.id), row))
  const builtPlans = buildProductConflictActionGroupPlans(mergeGroups, [...productsById.values()], inputs.stock, inputs.lots)
  const rawPlans: ProductConflictCostPlan[] = []
  let persistedDetailBytes = 0
  for (const sourcePlan of builtPlans) {
    const plan: ProductConflictCostPlan = { ...sourcePlan, cost_dependency: { version: 1, entries: sourcePlan.member_ids.map(productId => {
      const row = inputs.products.find(product => Number(product.id) === productId)
      return { product_id: productId, entry: row?.latest_cost_entry_json ? JSON.parse(String(row.latest_cost_entry_json)) : null }
    }) } }
    const refusal = detailRefusals.get(plan.group_key)
    let bounded = refusal ? refuseProductConflictActionGroupDetail(plan, refusal.lotRows, refusal.message, refusal.compact) : plan
    let bytes = new TextEncoder().encode(canonicalProductConflictJson(bounded)).length
    if (bytes > PRODUCT_CONFLICT_ACTION_MAX_GROUP_DETAIL_BYTES || persistedDetailBytes + bytes > PRODUCT_CONFLICT_ACTION_MAX_REVIEW_DETAIL_BYTES) {
      bounded = refuseProductConflictActionGroupDetail(plan, plan.lots.detail_row_count, 'This group detail is too large for one bounded review. Review it separately.', true)
      bytes = new TextEncoder().encode(canonicalProductConflictJson(bounded)).length
    }
    if (bytes > PRODUCT_CONFLICT_ACTION_MAX_GROUP_DETAIL_BYTES || persistedDetailBytes + bytes > PRODUCT_CONFLICT_ACTION_MAX_REVIEW_DETAIL_BYTES) {
      throw new ProductConflictMergeValidationError('The selected conflict review metadata exceeds the bounded review size.', 'review_detail_limit', 413)
    }
    persistedDetailBytes += bytes
    rawPlans.push(bounded)
  }
  const plans = []
  let storedDetailBytes = 0
  for (const plan of rawPlans) {
    let bounded = plan
    let stateDigest = await productConflictSha256({ version: 2, group: bounded })
    let stored = { ...bounded, state_digest: stateDigest }
    let bytes = new TextEncoder().encode(JSON.stringify(stored)).length
    if (bytes > PRODUCT_CONFLICT_ACTION_MAX_GROUP_DETAIL_BYTES || storedDetailBytes + bytes > PRODUCT_CONFLICT_ACTION_MAX_REVIEW_DETAIL_BYTES) {
      bounded = refuseProductConflictActionGroupDetail(plan, plan.lots.detail_row_count,
        'This group detail is too large for one bounded review. Review it separately.', true)
      stateDigest = await productConflictSha256({ version: 2, group: bounded })
      stored = { ...bounded, state_digest: stateDigest }
      bytes = new TextEncoder().encode(JSON.stringify(stored)).length
    }
    if (bytes > PRODUCT_CONFLICT_ACTION_MAX_GROUP_DETAIL_BYTES || storedDetailBytes + bytes > PRODUCT_CONFLICT_ACTION_MAX_REVIEW_DETAIL_BYTES) {
      throw new ProductConflictMergeValidationError('The selected conflict review metadata exceeds the bounded review size.', 'review_detail_limit', 413)
    }
    storedDetailBytes += bytes
    plans.push(stored)
  }
  return plans
}

async function createProductConflictActionReview(
  db: ReturnType<typeof getDb>, actorId: number,
  request: ReturnType<typeof parseProductConflictActionPreviewRequest>, requestDigest: string,
) {
  const ids = [...new Set([...request.merge_groups.flatMap((group) => group.member_ids),
    ...request.remove_rows.map((row) => row.product_id)])].sort((a, b) => a - b)
  const plans = await buildProductConflictActionReviewPlans(db, request.merge_groups)
  const removalPlans = await prepareProductRemoveReviewPlans(db, request.remove_rows)
  const combinedDetailBytes = plans.reduce((sum, plan) => sum + new TextEncoder().encode(JSON.stringify(plan)).length, 0)
    + removalPlans.reduce((sum, plan) => sum + new TextEncoder().encode(plan.detail_json).length, 0)
  if (combinedDetailBytes > PRODUCT_CONFLICT_ACTION_MAX_REVIEW_DETAIL_BYTES) {
    throw new ProductConflictMergeValidationError('The selected conflict review metadata exceeds the bounded review size.', 'review_detail_limit', 413)
  }
  const reviewId = crypto.randomUUID()
  const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
  const draftDigest = await productConflictSha256({ manifest_version: 1, resolution_version: 2,
    groups: plans.map((plan, ordinal) => ({ ordinal, group_key: plan.group_key, member_ids: plan.member_ids, state_digest: plan.state_digest })),
    removals: removalPlans.map((plan, index) => ({ action_ordinal: plans.length + index, product_id: plan.product_id,
      state_digest: plan.state_digest, plan_digest: plan.plan_digest, blocked: plan.blocked?.code ?? null })) })
  const actionable = plans.filter((plan) => !plan.blocked).length
  const statements: Array<{ sql: string; params?: Record<string, unknown> }> = [{
    sql: `SELECT CASE WHEN (SELECT COUNT(*) FROM product_conflict_action_reviews
      WHERE actor_id=@actorId AND status='draft' AND expires_at>@now) < @maxDrafts
      THEN 1 ELSE json_extract('', '$') END AS product_conflict_review_limit_guard`,
    params: { actorId, now: new Date().toISOString(), maxDrafts: PRODUCT_CONFLICT_ACTION_MAX_ACTIVE_DRAFTS },
  }, {
    sql: `INSERT INTO product_conflict_action_reviews
      (id,actor_id,request_id,request_digest,manifest_version,resolution_version,draft_digest,status,
       requested_action_count,requested_group_count,requested_removal_count,actionable_group_count,blocked_group_count,total_member_count,expires_at)
      VALUES(@id,@actorId,@requestId,@requestDigest,1,2,@draftDigest,'draft',@actions,@groups,@removals,@actionable,@blocked,@members,@expiresAt)`,
    params: { id: reviewId, actorId, requestId: request.client_request_id, requestDigest, draftDigest,
      actions: plans.length + removalPlans.length, groups: plans.length, removals: removalPlans.length,
      actionable, blocked: plans.length - actionable, members: ids.length, expiresAt },
  }]
  const groups = plans.map((plan, ordinal) => ({ ordinal, group_key: plan.group_key,
    source_group_keys_json: JSON.stringify(plan.source_group_keys), member_ids_json: JSON.stringify(plan.member_ids),
    eligibility_basis: plan.eligibility_basis, eligibility_value: plan.eligibility_value,
    status: plan.blocked ? 'blocked' : 'actionable', blocker_code: plan.blocked?.code ?? null,
    blocker_message: plan.blocked?.message ?? null, state_digest: plan.state_digest, detail_json: JSON.stringify(plan) }))
  for (let offset = 0; offset < groups.length; offset += 100) statements.push({
    sql: `INSERT INTO product_conflict_action_groups
      (review_id,ordinal,group_key,source_group_keys_json,member_ids_json,eligibility_basis,eligibility_value,status,blocker_code,blocker_message,state_digest,detail_json)
      SELECT @reviewId,CAST(json_extract(value,'$.ordinal') AS INTEGER),json_extract(value,'$.group_key'),json_extract(value,'$.source_group_keys_json'),
        json_extract(value,'$.member_ids_json'),json_extract(value,'$.eligibility_basis'),json_extract(value,'$.eligibility_value'),json_extract(value,'$.status'),
        json_extract(value,'$.blocker_code'),json_extract(value,'$.blocker_message'),json_extract(value,'$.state_digest'),json_extract(value,'$.detail_json')
      FROM json_each(@rowsJson)`,
    params: { reviewId, rowsJson: JSON.stringify(groups.slice(offset, offset + 100)) },
  })
  const members = plans.flatMap((plan, groupOrdinal) => plan.member_ids.map((id, memberOrdinal) => ({ group_ordinal: groupOrdinal,
    member_ordinal: memberOrdinal, product_id: id, state_digest: plan.state_digest,
    snapshot_json: JSON.stringify(plan.members.find((member) => Number(member.id) === id) || {}) })))
  for (let offset = 0; offset < members.length; offset += 200) statements.push({
    sql: `INSERT INTO product_conflict_action_group_members
      (review_id,group_ordinal,member_ordinal,product_id,role,status,state_digest,snapshot_json)
      SELECT @reviewId,CAST(json_extract(value,'$.group_ordinal') AS INTEGER),CAST(json_extract(value,'$.member_ordinal') AS INTEGER),
        CAST(json_extract(value,'$.product_id') AS INTEGER),'candidate','reviewed',json_extract(value,'$.state_digest'),json_extract(value,'$.snapshot_json')
      FROM json_each(@rowsJson)`,
    params: { reviewId, rowsJson: JSON.stringify(members.slice(offset, offset + 200)) },
  })
  const removals: Array<Record<string, unknown>> = []
  for (let index = 0; index < removalPlans.length; index += 1) {
    const removal = removalPlans[index]
    removals.push({
      operation_id: `product-remove-review-${(await productConflictSha256({ review_id: reviewId, product_id: removal.product_id })).slice(7)}`,
      request_id: `${request.client_request_id}:remove:${index}`, action_ordinal: plans.length + index,
      product_id: removal.product_id, reason: removal.reason, state_digest: removal.state_digest,
      plan_digest: removal.plan_digest, plan_json: removal.plan ? JSON.stringify(removal.plan) : removal.detail_json,
      status: removal.blocked ? 'blocked' : 'reviewed', blocker_code: removal.blocked?.code ?? null,
      error_message: removal.blocked?.message ?? null,
    })
  }
  for (let offset = 0; offset < removals.length; offset += 100) statements.push({
    sql: `INSERT INTO product_remove_operations(operation_id,actor_id,requester_id,source,request_id,review_id,action_ordinal,
      product_id,reason,state_digest,plan_digest,plan_json,status,blocker_code,error_message)
      SELECT json_extract(value,'$.operation_id'),@actorId,@actorId,'conflict_review',json_extract(value,'$.request_id'),@reviewId,
        CAST(json_extract(value,'$.action_ordinal') AS INTEGER),CAST(json_extract(value,'$.product_id') AS INTEGER),
        json_extract(value,'$.reason'),json_extract(value,'$.state_digest'),json_extract(value,'$.plan_digest'),
        json_extract(value,'$.plan_json'),json_extract(value,'$.status'),json_extract(value,'$.blocker_code'),json_extract(value,'$.error_message')
      FROM json_each(@rowsJson)`,
    params: { actorId, reviewId, rowsJson: JSON.stringify(removals.slice(offset, offset + 100)) },
  })
  await db.batch(statements)
  const review = await readProductConflictActionReview(db, actorId, reviewId)
  if (!review) throw new Error('The conflict action review receipt was not created.')
  return review
}

// Legacy requests remain read-only. Resolution-v2 creates only durable draft
// receipts, so 1600+ reviewed rows can be paged from one immutable snapshot.
app.post('/possible-duplicates/merge-batch/preview', async (c) => {
  const user = c.get('user')
  const bodyRejection = await admitRequestBody(c, PRODUCT_CONFLICT_ACTION_PREVIEW_BODY_BYTES)
  if (bodyRejection) return bodyRejection
  const raw = await c.req.json().catch(() => null)
  if (isProductConflictActionPreviewRequest(raw)) {
    let request
    try { request = parseProductConflictActionPreviewRequest(raw) }
    catch (error) {
      const validation = error instanceof ProductConflictMergeValidationError ? error : new ProductConflictMergeValidationError('The selected conflict review request is invalid.')
      return c.json({ success: false, code: validation.code, error: validation.message }, validation.status as 400 | 409 | 413)
    }
    if (request.merge_groups.length && getActionTier(user, 'products', 'merge_duplicates') !== 'full') {
      return c.json({ success: false, code: 'permission_denied', error: 'Full duplicate merge permission is required.' }, 403)
    }
    if (request.remove_rows.length && getActionTier(user, 'products', 'delete') === 'none') {
      return c.json({ success: false, code: 'permission_denied', error: 'Product removal permission is required.' }, 403)
    }
    const db = getDb(c.env)
    const requestDigest = await productConflictSha256(request)
    const now = new Date()
    let review = await db.prepare(`SELECT id,actor_id,request_id,request_digest,draft_digest,finalize_digest,manifest_digest,status,
      requested_action_count,requested_group_count,requested_removal_count,actionable_group_count,blocked_group_count,total_member_count,expires_at
      FROM product_conflict_action_reviews WHERE actor_id=@actorId AND request_id=@requestId`)
      .get<ProductConflictActionReviewRow>({ actorId: user.id, requestId: request.client_request_id })
    if (review && productConflictActionReviewExpired(review, now.getTime())) {
      await expireProductConflictActionReview(db, review, c.env)
      return c.json({ success: false, code: 'review_expired', error: 'This conflict review expired. Start a new review with a new request id.' }, 410)
    }
    if (review && review.request_digest !== requestDigest) {
      return c.json({ success: false, code: 'idempotency_conflict', error: 'client_request_id was already used with a different conflict review.' }, 409)
    }
    if (!review) {
      await db.prepare(`DELETE FROM product_conflict_action_reviews
        WHERE actor_id=@actorId AND status IN ('draft','expired') AND expires_at<=@now`)
        .run({ actorId: user.id, now: now.toISOString() })
      const active = await db.prepare(`SELECT COUNT(*) AS count FROM product_conflict_action_reviews
        WHERE actor_id=@actorId AND status='draft' AND expires_at>@now`)
        .get<{ count: number }>({ actorId: user.id, now: now.toISOString() })
      if (Number(active?.count) >= PRODUCT_CONFLICT_ACTION_MAX_ACTIVE_DRAFTS) {
        return c.json({ success: false, code: 'review_limit_reached', error: 'Finish or wait for an existing conflict review before starting another.' }, 409)
      }
      try { review = await createProductConflictActionReview(db, user.id, request, requestDigest) }
      catch (error) {
        review = await db.prepare(`SELECT id,actor_id,request_id,request_digest,draft_digest,finalize_digest,manifest_digest,status,
          requested_action_count,requested_group_count,requested_removal_count,actionable_group_count,blocked_group_count,total_member_count,expires_at
          FROM product_conflict_action_reviews WHERE actor_id=@actorId AND request_id=@requestId`)
          .get<ProductConflictActionReviewRow>({ actorId: user.id, requestId: request.client_request_id })
        if (!review || review.request_digest !== requestDigest) {
          if (error instanceof ProductConflictMergeValidationError) {
            return c.json({ success: false, code: error.code, error: error.message }, error.status as 400 | 409 | 413)
          }
          const concurrentActive = await db.prepare(`SELECT COUNT(*) AS count FROM product_conflict_action_reviews
            WHERE actor_id=@actorId AND status='draft' AND expires_at>@now`)
            .get<{ count: number }>({ actorId: user.id, now: now.toISOString() })
          if (Number(concurrentActive?.count) >= PRODUCT_CONFLICT_ACTION_MAX_ACTIVE_DRAFTS) {
            return c.json({ success: false, code: 'review_limit_reached', error: 'Finish or wait for an existing conflict review before starting another.' }, 409)
          }
          throw error
        }
      }
    }
    return c.json(await productConflictActionReviewResponse(db, review))
  }
  if (getActionTier(user, 'products', 'merge_duplicates') !== 'full') {
    return c.json({ success: false, code: 'permission_denied', error: 'You do not have permission to perform this action' }, 403)
  }
  let request
  try { request = parseProductConflictPreviewRequest(raw) }
  catch (error) {
    const validation = error instanceof ProductConflictMergeValidationError ? error : new ProductConflictMergeValidationError('The selected merge preview request is invalid.')
    return c.json({ success: false, code: validation.code, error: validation.message }, 400)
  }
  const canChangeImages = getActionTier(user, 'products', 'image') === 'full'
  const { prepared, skipped } = await prepareSelectedConflictCases(getDb(c.env), request.cases, canChangeImages)
  const manifestDigest = await selectedConflictManifestDigest(prepared.filter((item) => !selectedConflictBlocked(item, canChangeImages)))
  return c.json({
    success: true,
    manifest_version: PRODUCT_CONFLICT_MERGE_MANIFEST_VERSION,
    manifest_digest: manifestDigest,
    cases: prepared.map((item) => {
      const blocked = selectedConflictBlocked(item, canChangeImages)
      return {
        ordinal: item.ordinal,
        case_key: item.caseKey,
        keep_id: item.keeper.id,
        merge_id: item.discarded.id,
        needs_stock_choice: item.needsStockChoice,
        may_remove_stock: getActionTier(user, 'inventory', 'adjust') === 'full',
        before: item.before,
        after_by_stock_choice: item.afterByStockChoice,
        state_digest: item.stateDigest,
        blocked,
      }
    }),
    skipped,
  })
})

app.post('/possible-duplicates/merge-batch/reviews/:reviewId/finalize', async (c) => {
  const user = c.get('user')
  const mergeTier = getActionTier(user, 'products', 'merge_duplicates')
  const removeTier = getActionTier(user, 'products', 'delete')
  const bodyRejection = await admitRequestBody(c, PRODUCT_CONFLICT_ACTION_PREVIEW_BODY_BYTES)
  if (bodyRejection) return bodyRejection
  let request
  try { request = parseProductConflictActionFinalizeRequest(await c.req.json().catch(() => null)) }
  catch (error) {
    const validation = error instanceof ProductConflictMergeValidationError ? error : new ProductConflictMergeValidationError('The conflict finalization request is invalid.')
    return c.json({ success: false, code: validation.code, error: validation.message }, validation.status as 400 | 409 | 413)
  }
  if (c.req.param('reviewId') !== request.review_id) {
    return c.json({ success: false, code: 'review_id_mismatch', error: 'The path and request review ids must match.' }, 400)
  }
  const db = getDb(c.env)
  let review = await readProductConflictActionReview(db, user.id, request.review_id)
  if (!review) return c.json({ success: false, code: 'review_not_found', error: 'Conflict review not found.' }, 404)
  if (Number(review.requested_group_count) > 0 && mergeTier !== 'full') {
    return c.json({ success: false, code: 'permission_denied', error: 'Full duplicate merge permission is required.' }, 403)
  }
  if (Number(review.requested_removal_count) > 0 && removeTier === 'none') {
    return c.json({ success: false, code: 'permission_denied', error: 'Product removal permission is required.' }, 403)
  }
  if (productConflictActionReviewExpired(review)) {
    await expireProductConflictActionReview(db, review, c.env)
    return c.json({ success: false, code: 'review_expired', error: 'This conflict review expired. Start a new review.' }, 410)
  }
  const finalizeDigest = await productConflictSha256(request)
  let storedGroups = await readProductConflictActionStoredGroups(db, review.id)
  const storedRemovals = await readProductConflictActionStoredRemovals(db, review.id)
  const readReplayPlans = () => storedGroups.filter((row) => row.status !== 'blocked')
    .map((row) => {
      try {
        const parsed = JSON.parse(String(row.final_plan_json || 'null')) as ProductConflictActionFinalPlan
        if (!parsed || parsed.authority !== 'reviewed_product_conflict_v2' || parsed.review_id !== review?.id || parsed.group_key !== row.group_key) throw new Error('invalid plan')
        return parsed
      } catch { throw new ProductConflictMergeValidationError('The finalized conflict review is unreadable.', 'review_corrupt', 409) }
    })
  if (review.status === 'finalized' || review.status === 'running' || review.status === 'completed' || review.status === 'interrupted') {
    if (review.finalize_digest !== finalizeDigest || !review.manifest_digest) {
      return c.json({ success: false, code: 'finalized_conflict', error: 'This review was finalized with different selections.' }, 409)
    }
    const replayPlans = readReplayPlans()
    if (replayPlans.some((plan) => plan.image_effect) && getActionTier(user, 'products', 'image') !== 'full') {
      return c.json({ success: false, code: 'image_permission_required', error: 'This finalized review changes product images and requires full image permission.' }, 403)
    }
    return c.json(productConflictActionFinalizeResponse(review, storedGroups, replayPlans, review.manifest_digest, storedRemovals))
  }
  if (review.status !== 'draft' || review.draft_digest !== request.draft_digest) {
    return c.json({ success: false, code: 'review_state_conflict', error: 'The reviewed conflict draft changed. Refresh before finalizing.' }, 409)
  }
  const actionableGroups = storedGroups.filter((row) => row.status === 'actionable')
  const blockedKeys = new Set(storedGroups.filter((row) => row.status === 'blocked').map((row) => row.group_key))
  const resolutions = new Map(request.resolutions.map((resolution) => [resolution.group_key, resolution]))
  if (resolutions.size !== actionableGroups.length
    || actionableGroups.some((row) => !resolutions.has(row.group_key))
    || request.resolutions.some((resolution) => blockedKeys.has(resolution.group_key))) {
    return c.json({ success: false, code: 'invalid_resolution', error: 'Provide exactly one resolution for every actionable canonical group and omit blocked groups.' }, 400)
  }
  let currentPlans: Array<ProductConflictActionGroupPlan & { state_digest: string }>
  let actionableCurrentPlans: Array<ProductConflictActionGroupPlan & { state_digest: string }>
  let imageRows: Array<{ product_id: number; image_path: string; sort_order: number | null }>
  let finalPlans: ProductConflictActionFinalPlan[] = []
  try {
    currentPlans = await rebuildProductConflictActionStoredPlans(db, storedGroups)
    if (currentPlans.some((plan, index) => plan.state_digest !== storedGroups[index]?.state_digest)) {
      throw new ProductConflictMergeValidationError('A selected conflict group changed after review.', 'review_state_conflict', 409)
    }
    const actionableKeys = new Set(actionableGroups.map((row) => row.group_key))
    actionableCurrentPlans = currentPlans.filter((plan) => actionableKeys.has(plan.group_key))
    const productIds = [...new Set(actionableCurrentPlans.flatMap((plan) => plan.member_ids))].sort((a, b) => a - b)
    imageRows = await readProductConflictActionImageRows(db, productIds)
    for (const row of actionableGroups) {
      const plan = currentPlans.find((candidate) => candidate.group_key === row.group_key)
      const resolution = resolutions.get(row.group_key)
      if (!plan || !resolution) throw new ProductConflictMergeValidationError('A conflict resolution is missing.', 'invalid_resolution')
      const memberSet = new Set(plan.member_ids)
      const groupImages = imageRows.filter((image) => memberSet.has(image.product_id))
      finalPlans.push(await buildProductConflictActionFinalPlan(review, plan, resolution,
        productConflictActionImageEffect(plan, resolution.keeper_id, groupImages), groupImages))
    }
    if (finalPlans.length) {
      const outcomes = await previewMergeCosts(db, productConflictCostGraph(actionableCurrentPlans), finalPlans.map(plan => ({
        keepId: plan.keeper_id, steps: plan.fold_members.map(member => ({ mergeId: member.member_id, stock: 'merge' as const })),
      })), PRODUCT_CONFLICT_ACTION_MAX_MEMBERS_PER_GROUP)
      for (const plan of finalPlans) {
        const authority = outcomes.find(row => row.keeperId === plan.keeper_id)
        if (!authority) throw new Error('product_conflict_cost_projection_missing')
        plan.projected_result.costAuthority = authority
        plan.projected_result.economics = { ...plan.projected_result.economics,
          cost_price_usd: authority.cost_price_usd, cost_price_khr: authority.cost_price_khr }
      }
    }
    const currentRemovals = await prepareProductRemoveReviewPlans(db,
      storedRemovals.map((row) => ({ product_id: Number(row.product_id), reason: row.reason })))
    if (currentRemovals.length !== storedRemovals.length) throw new Error('invalid removal count')
    for (let index = 0; index < currentRemovals.length; index += 1) {
      const current = currentRemovals[index]
      const stored = storedRemovals[index]
      const expectedBlocked = stored.status === 'blocked'
      if (current.product_id !== Number(stored.product_id) || current.state_digest !== stored.state_digest
        || current.plan_digest !== stored.plan_digest || Boolean(current.blocked) !== expectedBlocked
        || (!expectedBlocked && (!current.plan || stored.status !== 'reviewed'))) {
        throw new ProductConflictMergeValidationError('A selected removal changed after review.', 'review_state_conflict', 409)
      }
    }
  } catch (error) {
    const validation = error instanceof ProductConflictMergeValidationError ? error : new ProductConflictMergeValidationError('The reviewed conflict state is invalid.', 'review_state_conflict', 409)
    return c.json({ success: false, code: validation.code, error: validation.message }, validation.status as 400 | 409 | 413)
  }
  const imageDenied = finalPlans.filter((plan) => plan.image_effect).map((plan) => plan.group_key)
  if (imageDenied.length && getActionTier(user, 'products', 'image') !== 'full') {
    return c.json({ success: false, code: 'image_permission_required', error: 'One or more selected groups change product images.', groups: imageDenied }, 403)
  }
  const manifestDigest = await productConflictSha256({
    manifest_version: 1, resolution_version: 2, review_id: review.id, draft_digest: review.draft_digest, final_plans: finalPlans,
    removals: storedRemovals.map((row) => ({ action_ordinal: Number(row.action_ordinal), operation_id: row.operation_id,
      product_id: Number(row.product_id), state_digest: row.state_digest, plan_digest: row.plan_digest, status: row.status })),
  })
  let finalBytes = 0
  for (const plan of finalPlans) {
    const bytes = new TextEncoder().encode(JSON.stringify(plan)).length
    finalBytes += bytes
    if (bytes > PRODUCT_CONFLICT_ACTION_MAX_GROUP_DETAIL_BYTES || finalBytes > PRODUCT_CONFLICT_ACTION_MAX_REVIEW_DETAIL_BYTES) {
      return c.json({ success: false, code: 'review_detail_limit', error: 'The finalized conflict plan exceeds the bounded review size.' }, 413)
    }
  }
  const groupUpdates = finalPlans.map((plan) => ({
    group_key: plan.group_key, operation_id: plan.operation_id,
    resolution: resolutions.get(plan.group_key), final_plan: plan,
  }))
  const memberUpdates = finalPlans.flatMap((plan) => plan.member_ids.map((productId) => ({
    product_id: productId, role: productId === plan.keeper_id ? 'keeper' : 'merged',
    operation_id: productId === plan.keeper_id ? null : plan.fold_members.find((member) => member.member_id === productId)?.operation_id ?? null,
  })))
  const groupGuards = storedGroups.map((row) => ({ group_key: row.group_key, status: row.status, state_digest: row.state_digest }))
  const statements: Array<{ sql: string; params?: Record<string, unknown> }> = [{
    sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM product_conflict_action_reviews
      WHERE id=@reviewId AND actor_id=@actorId AND status='draft' AND draft_digest=@draftDigest AND expires_at>@now)
      THEN 1 ELSE json_extract('', '$') END AS product_conflict_finalize_review_guard`,
    params: { reviewId: review.id, actorId: user.id, draftDigest: review.draft_digest, now: new Date().toISOString() },
  }, {
    sql: `SELECT CASE WHEN (SELECT COUNT(*) FROM product_conflict_action_groups WHERE review_id=@reviewId)=json_array_length(@groupsJson)
      AND NOT EXISTS(SELECT 1 FROM json_each(@groupsJson) expected LEFT JOIN product_conflict_action_groups g
        ON g.review_id=@reviewId AND g.group_key=json_extract(expected.value,'$.group_key')
        WHERE g.group_key IS NULL OR g.status<>json_extract(expected.value,'$.status') OR g.state_digest<>json_extract(expected.value,'$.state_digest'))
      THEN 1 ELSE json_extract('', '$') END AS product_conflict_finalize_group_guard`,
    params: { reviewId: review.id, groupsJson: JSON.stringify(groupGuards) },
  }, ...productConflictActionFinalizeStateGuards(actionableCurrentPlans, imageRows)]
  for (const chunk of chunkProductConflictActionRows(groupUpdates, 2 * 1024 * 1024)) statements.push({
    sql: `UPDATE product_conflict_action_groups SET status='ready',
      resolution_json=(SELECT json_extract(value,'$.resolution') FROM json_each(@rowsJson) WHERE json_extract(value,'$.group_key')=group_key),
      final_plan_json=(SELECT json_extract(value,'$.final_plan') FROM json_each(@rowsJson) WHERE json_extract(value,'$.group_key')=group_key),
      operation_id=(SELECT json_extract(value,'$.operation_id') FROM json_each(@rowsJson) WHERE json_extract(value,'$.group_key')=group_key),
      updated_at=CURRENT_TIMESTAMP
      WHERE review_id=@reviewId AND status='actionable'
        AND group_key IN (SELECT json_extract(value,'$.group_key') FROM json_each(@rowsJson))`,
    params: { reviewId: review.id, rowsJson: JSON.stringify(chunk) },
  })
  for (const chunk of chunkProductConflictActionRows(memberUpdates, PRODUCT_CONFLICT_ACTION_MAX_GROUP_DETAIL_BYTES)) statements.push({
    sql: `UPDATE product_conflict_action_group_members SET status='planned',
      role=(SELECT json_extract(value,'$.role') FROM json_each(@rowsJson) WHERE CAST(json_extract(value,'$.product_id') AS INTEGER)=product_id),
      operation_id=(SELECT json_extract(value,'$.operation_id') FROM json_each(@rowsJson) WHERE CAST(json_extract(value,'$.product_id') AS INTEGER)=product_id),
      updated_at=CURRENT_TIMESTAMP
      WHERE review_id=@reviewId AND product_id IN (SELECT CAST(json_extract(value,'$.product_id') AS INTEGER) FROM json_each(@rowsJson))`,
    params: { reviewId: review.id, rowsJson: JSON.stringify(chunk) },
  })
  if (storedRemovals.length) statements.push({
    sql: `SELECT CASE WHEN (SELECT COUNT(*) FROM product_remove_operations WHERE review_id=@reviewId)=json_array_length(@rowsJson)
      AND NOT EXISTS(SELECT 1 FROM json_each(@rowsJson) expected LEFT JOIN product_remove_operations removal
        ON removal.review_id=@reviewId AND removal.action_ordinal=CAST(json_extract(expected.value,'$.action_ordinal') AS INTEGER)
        WHERE removal.operation_id IS NULL OR removal.product_id<>CAST(json_extract(expected.value,'$.product_id') AS INTEGER)
          OR removal.state_digest<>json_extract(expected.value,'$.state_digest') OR removal.plan_digest<>json_extract(expected.value,'$.plan_digest')
          OR removal.status<>json_extract(expected.value,'$.status'))
      THEN 1 ELSE json_extract('', '$') END AS product_remove_finalize_guard`,
    params: { reviewId: review.id, rowsJson: JSON.stringify(storedRemovals.map((row) => ({ action_ordinal: Number(row.action_ordinal),
      product_id: Number(row.product_id), state_digest: row.state_digest, plan_digest: row.plan_digest, status: row.status }))) },
  }, {
    sql: `UPDATE product_remove_operations SET status='ready',updated_at=CURRENT_TIMESTAMP
      WHERE review_id=@reviewId AND status='reviewed'`,
    params: { reviewId: review.id },
  })
  statements.push({
    sql: `UPDATE product_conflict_action_reviews SET status='finalized',finalize_digest=@finalizeDigest,
      manifest_digest=@manifestDigest,finalized_at=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
      WHERE id=@reviewId AND actor_id=@actorId AND status='draft' AND draft_digest=@draftDigest`,
    params: { reviewId: review.id, actorId: user.id, draftDigest: review.draft_digest, finalizeDigest, manifestDigest },
  })
  try { await db.batch(statements) }
  catch {
    review = await readProductConflictActionReview(db, user.id, request.review_id)
    storedGroups = await readProductConflictActionStoredGroups(db, request.review_id)
    if (review?.finalize_digest === finalizeDigest && review.manifest_digest) {
      finalPlans = readReplayPlans()
      return c.json(productConflictActionFinalizeResponse(review, storedGroups, finalPlans, review.manifest_digest, storedRemovals))
    }
    if (review?.status === 'finalized') {
      return c.json({ success: false, code: 'finalized_conflict', error: 'This review was finalized with different selections.' }, 409)
    }
    return c.json({ success: false, code: 'review_state_conflict', error: 'The reviewed conflict state changed before finalization.' }, 409)
  }
  review = await readProductConflictActionReview(db, user.id, review.id)
  if (!review?.manifest_digest) throw new Error('The finalized conflict receipt was not stored.')
  return c.json(productConflictActionFinalizeResponse(review, storedGroups, finalPlans, review.manifest_digest, storedRemovals))
})

type ProductConflictActionMemberReceipt = {
  member_ordinal: number
  product_id: number
  role: 'keeper' | 'merged'
  status: 'planned' | 'history_pending' | 'undo_ready' | 'refused' | 'reversed'
  operation_id: string | null
  undo_snapshot_id: number | null
  payload_json?: string | null
}

function strictProductConflictActionFinalPlan(row: ProductConflictActionStoredGroupRow, expectedReviewId?: string): ProductConflictActionFinalPlan {
  let plan: ProductConflictActionFinalPlan
  try { plan = JSON.parse(String(row.final_plan_json || 'null')) as ProductConflictActionFinalPlan }
  catch { throw new ProductConflictMergeValidationError('The finalized conflict plan is unreadable.', 'review_corrupt', 409) }
  const memberIds = Array.isArray(plan?.member_ids) ? plan.member_ids.map(Number) : []
  const storedIds = parseProductConflictStoredArray(row.member_ids_json, 'member ids').map(Number)
  const clusterPlan = parseProductMergeClusterPlan(plan?.cluster_plan)
  const foldIds = Array.isArray(plan?.fold_members) ? plan.fold_members.map((member) => Number(member.member_id)) : []
  const selectedSourceIds = plan?.selected ? [plan.selected.category?.source_product_id, plan.selected.brand?.source_product_id,
    plan.selected.unit?.source_product_id, ...(plan.selected.barcode?.mode === 'member' ? [plan.selected.barcode.source_product_id] : [])].map(Number) : []
  if (!plan || plan.version !== 1 || plan.authority !== 'reviewed_product_conflict_v2'
    || plan.review_id == null || plan.review_id === '' || (expectedReviewId != null && plan.review_id !== expectedReviewId) || plan.group_key !== row.group_key
    || plan.operation_id !== row.operation_id || !clusterPlan
    || memberIds.length < 2 || memberIds.length !== storedIds.length
    || memberIds.some((id, index) => id !== storedIds[index])
    || !memberIds.includes(Number(plan.keeper_id))
    || !Array.isArray(plan.fold_members) || plan.fold_members.length !== memberIds.length - 1
    || new Set(foldIds).size !== foldIds.length
    || plan.fold_members.some((member) => !memberIds.includes(Number(member.member_id))
      || Number(member.member_id) === Number(plan.keeper_id) || !String(member.operation_id || '').trim())
    || foldIds.some((id) => !memberIds.includes(id))
    || clusterPlan.keeperId !== Number(plan.keeper_id) || clusterPlan.memberIds.length !== memberIds.length
    || clusterPlan.memberIds.some((id, index) => id !== memberIds[index])
    || !plan.selected || !plan.projected_result || !['canonical', 'member', 'clear'].includes(plan.selected.barcode?.mode)
    || typeof plan.selected.barcode?.value !== 'string' || typeof plan.selected.brand?.brand_compact !== 'string'
    || typeof plan.selected.unit?.unit_normalized !== 'string' || selectedSourceIds.some((id) => !memberIds.includes(id))) {
    throw new ProductConflictMergeValidationError('The finalized conflict plan failed its authority check.', 'review_corrupt', 409)
  }
  return { ...plan, cluster_plan: clusterPlan }
}

function reviewedKeeperCatalogBefore(
  detail: ProductConflictActionGroupPlan,
  plan: ProductConflictActionFinalPlan,
  firstFold: boolean,
): NonNullable<MergeReversal['keeperCatalogBefore']> {
  const source = firstFold
    ? productConflictActionPlanMember(detail, plan.keeper_id)
    : {
        category: plan.selected.category.value, categories: plan.selected.category.categories,
        brand: plan.selected.brand.value, brands: plan.selected.brand.brands,
        brand_compact: plan.selected.brand.brand_compact,
        unit: plan.selected.unit.value, unit_normalized: plan.selected.unit.unit_normalized,
      }
  const nullableText = (value: unknown) => value == null ? null : String(value)
  return {
    category: nullableText(source.category), categories: nullableText(source.categories),
    brand: nullableText(source.brand), brands: nullableText(source.brands),
    unit: nullableText(source.unit), unit_normalized: nullableText(source.unit_normalized),
    brand_compact: nullableText(source.brand_compact),
  }
}

/**
 * The redo-side source compare of a reviewed group fold: does the live row hold the plan member's money? Every field is exact, except that a cost
 * column (MERGE_COST_FIELDS) also accepts the saved cost stored to 4 places by either rule (isCostRoundingOf), which is all migration 0313 did to it.
 * The rounding branch needs a NUMBER on both sides: a live NULL is never the rounding of a saved cost, however small (0.00004 does not become NULL),
 * and a saved NULL never accepts a live number. Selling and wholesale prices stay exact.
 */
export function reviewedRedoMoneyMatches(plan: ProductMergeClusterPlan, row: Record<string, unknown>): boolean {
  const source = plan.members.find((candidate) => candidate.id === Number(row.id))
  return Boolean(source && Object.entries(source.money).every(([field, value]) => Number(row[field] ?? 0) === Number(value ?? 0)
    || ((MERGE_COST_FIELDS as readonly string[]).includes(field) && isCostRoundingOf(value, row[field]))))
}

export function productConflictOriginalMemberMatches(
  detail: ProductConflictActionGroupPlan,
  productId: number,
  row: Record<string, unknown> | undefined,
  parentEffect?: { parentId: number; updatedAt: string },
): boolean {
  const expected = detail.members.find((candidate) => Number(candidate.id) === Number(productId))
  if (!expected || !row) return false
  const textFields = ['name', 'barcode', 'category', 'categories', 'brand', 'brands', 'brand_compact',
    'unit', 'unit_normalized', 'image_path', 'updated_at'] as const
  const moneyFields = [...MERGE_COST_FIELDS, ...MERGE_PRICE_FIELDS]
  const textMatch = textFields.every((field) => String(row[field] ?? '') === String(
    field === 'updated_at' && parentEffect ? parentEffect.updatedAt : expected[field] ?? ''))
  // A cost that migration 0313 has since rounded to 4 places (either rule) is the reviewed cost, not a change.
  const moneyMatch = moneyFields.every((field) => Number(row[field] ?? 0) === Number(expected[field] ?? 0)
    || ((MERGE_COST_FIELDS as readonly string[]).includes(field) && isCostRoundingOf(expected[field], row[field])))
  return textMatch && moneyMatch
    && (!parentEffect || Number(row.parent_id) === parentEffect.parentId)
    && Number(row.is_active) === 1 && Number(row.is_group) === 0
}

// A preceding fold may have reparented this still-pending member. Admit only
// the exact parent/timestamp in that fold's certified after-image, attached to
// this action's currently applied prefix/generation. Never infer it from the
// current product row or drop its ordinary identity and stock assertions.
async function productConflictCommittedParentEffect(
  db: ReturnType<typeof getDb>, reviewId: string, group: ProductConflictActionStoredGroupRow,
  plan: ProductConflictActionFinalPlan, member: ProductConflictActionMemberReceipt,
  members: ProductConflictActionMemberReceipt[],
): Promise<{ parentId: number; updatedAt: string; assertion: AtomicMergeStatement } | undefined> {
  const certificate = await db.prepare(`SELECT m.member_ordinal,m.product_id,m.operation_id,m.undo_snapshot_id,s.payload_json,
    (SELECT payload_json FROM undo_snapshots WHERE id=(SELECT CAST(json_extract(undo_payload,'$.snapshot_id') AS INTEGER)
      FROM action_history WHERE id=@history) AND kind=@groupKind AND status='applied') AS group_payload
    FROM product_conflict_action_group_members m JOIN undo_snapshots s ON s.id=m.undo_snapshot_id
    WHERE m.review_id=@review AND m.group_ordinal=@ordinal AND m.role='merged' AND m.status='undo_ready'
      AND m.member_ordinal<@memberOrdinal AND s.kind=@childKind AND s.status='applied'
      AND EXISTS(SELECT 1 FROM json_each(s.payload_json,'$.reparentedChildProductIds') WHERE value=@product)
    ORDER BY m.member_ordinal DESC LIMIT 1`).get<{
      member_ordinal: number; product_id: number; operation_id: string; undo_snapshot_id: number; payload_json: string; group_payload: string
    }>({ review: reviewId, ordinal: group.ordinal, memberOrdinal: member.member_ordinal, product: member.product_id,
      history: group.action_history_id, childKind: PRODUCT_MERGE_GROUP_CHILD_KIND, groupKind: PRODUCT_MERGE_GROUP_ACTION_KIND })
  if (!certificate) return undefined
  const fail = () => new ProductConflictActionApplyStop('merge_state_conflict', 'The prior member parent change is not certified for this merge generation.', 409)
  try {
    const reversal = JSON.parse(certificate.payload_json)
    const prefix = JSON.parse(certificate.group_payload)
    const ids = members.filter((candidate) => candidate.role==='merged' && candidate.status==='undo_ready' && candidate.undo_snapshot_id)
      .map((candidate) => Number(candidate.undo_snapshot_id))
    if (reversal.operationId!==certificate.operation_id || Number(reversal.dupId)!==Number(certificate.product_id)
      || Number(reversal.keeperId)!==plan.keeper_id || reversal.fingerprintPending!==false
      || reversal.selectedConflictContext?.review_id!==reviewId || reversal.selectedConflictContext?.group_key!==group.group_key
      || prefix.review_id!==reviewId || prefix.group_key!==group.group_key || Number(prefix.generation)!==Number(group.reversal_generation||0)
      || JSON.stringify(prefix.child_snapshot_ids)!==JSON.stringify(ids)
      || prefix.prefix_fingerprint!==await productMergeGroupPrefixFingerprint(reviewId,group.group_key,ids,Number(group.reversal_generation||0))) throw fail()
    const effect = JSON.parse(reversal.mergedStateFingerprint).childProducts?.find((row: Record<string, unknown>) => Number(row.id)===member.product_id)
    if (!effect || Number(effect.parent_id)!==plan.keeper_id || typeof effect.updated_at!=='string') throw fail()
    return { parentId: plan.keeper_id, updatedAt: effect.updated_at, assertion: {
      sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM products WHERE id=@product AND parent_id=@parent AND updated_at=@stamp)
        AND EXISTS(SELECT 1 FROM product_conflict_action_group_members m JOIN undo_snapshots s ON s.id=m.undo_snapshot_id
          WHERE m.review_id=@review AND m.group_ordinal=@ordinal AND m.member_ordinal=@sourceOrdinal AND m.product_id=@sourceProduct
            AND m.operation_id=@operation AND m.status='undo_ready' AND m.undo_snapshot_id=@snapshot
            AND s.kind=@childKind AND s.status='applied' AND s.payload_json=@payload)
        AND EXISTS(SELECT 1 FROM undo_snapshots WHERE id=(SELECT CAST(json_extract(undo_payload,'$.snapshot_id') AS INTEGER)
          FROM action_history WHERE id=@history) AND kind=@groupKind AND status='applied' AND payload_json=@prefix)
        THEN 1 ELSE json_extract('', '$') END AS product_conflict_certified_parent_guard`,
      params: { product: member.product_id, parent: plan.keeper_id, stamp: effect.updated_at, review: reviewId, ordinal: group.ordinal,
        sourceOrdinal: certificate.member_ordinal, sourceProduct: certificate.product_id, operation: certificate.operation_id,
        snapshot: certificate.undo_snapshot_id, childKind: PRODUCT_MERGE_GROUP_CHILD_KIND, payload: certificate.payload_json,
        history: group.action_history_id, groupKind: PRODUCT_MERGE_GROUP_ACTION_KIND, prefix: certificate.group_payload },
    } }
  } catch { throw fail() }
}

/**
 * The keeper row with each cost column that is only the plan's expected cost stored to 4 places (either rule: roundStoredCost's or 0313's HALF_UP_4DP)
 * read as that expected cost. An earlier fold of the same group writes the keeper's own cost rounded, and migration 0313 rounds a long cost, so a
 * plan figure of 20500.123456 meets a live 20500.1235. Only a cost column moves, and only to the plan's own figure: any other difference stays.
 */
function keeperRowWithRoundedCostsAsPlanned(plan: ProductMergeClusterPlan, row: Record<string, unknown>): Record<string, unknown> {
  const economics = resolveProductMergeClusterPlanEconomics(plan)
  const source = plan.members.find((member) => member.id === plan.keeperId)
  if (!source || economics.issues.length) return row
  const out = { ...row }
  for (const field of MERGE_COST_FIELDS) {
    const expected = economics.merged[field] ?? source.money[field]
    if (isCostRoundingOf(expected, row[field])) out[field] = expected
  }
  return out
}

/** A plan member's row with each cost column that is only the member's planned cost stored to 4 places (a rounding by 0313) read as the planned cost. */
function memberRowWithRoundedCostsAsPlanned(plan: ProductMergeClusterPlan, row: Record<string, unknown>): Record<string, unknown> {
  const member = plan.members.find((candidate) => candidate.id === Number(row.id))
  if (!member) return row
  const out = { ...row }
  for (const field of MERGE_COST_FIELDS) if (isCostRoundingOf(member.money[field], row[field])) out[field] = member.money[field]
  return out
}

function productConflictKeeperPostFoldMatches(
  plan: ProductConflictActionFinalPlan,
  row: Record<string, unknown> | undefined,
  derivedCostUsd?: number | null,
): boolean {
  if (!row || Number(row.id) !== Number(plan.keeper_id) || Number(row.is_active) !== 1) return false
  return productMergePlanKeeperMatches(plan.cluster_plan, keeperRowWithRoundedCostsAsPlanned(plan.cluster_plan, row), derivedCostUsd)
    && String(row.barcode ?? '') === plan.selected.barcode.value
    && String(row.category ?? '') === String(plan.selected.category.value ?? '')
    && String(row.categories ?? '') === String(plan.selected.category.categories ?? '')
    && String(row.brand ?? '') === String(plan.selected.brand.value ?? '')
    && String(row.brands ?? '') === String(plan.selected.brand.brands ?? '')
    && String(row.brand_compact ?? '') === plan.selected.brand.brand_compact
    && String(row.unit ?? '') === String(plan.selected.unit.value ?? '')
    && String(row.unit_normalized ?? '') === plan.selected.unit.unit_normalized
}

function productConflictActionSourceStateAssertion(
  detail: ProductConflictActionGroupPlan,
  productId: number,
): AtomicMergeStatement {
  const stockRows = detail.stock.rows.filter((row) => Number(row.product_id) === productId)
    .map((row) => ({ branch_id: Number(row.branch_id), quantity: Number(row.quantity) || 0,
      rfid_confirmed_qty: Number(row.rfid_confirmed_qty) || 0 }))
    .sort((left, right) => left.branch_id - right.branch_id)
  const lotRows = detail.lots.rows.filter((row) => Number(row.product_id) === productId).map((row) => ({
    batch_id: Number(row.batch_id), batch_key: row.batch_key == null ? null : String(row.batch_key),
    lot_code: row.lot_code == null ? null : String(row.lot_code), expiry_date: row.expiry_date == null ? null : String(row.expiry_date),
    received_at: row.received_at == null ? null : String(row.received_at), is_active: Number(row.is_active),
    notes: row.notes == null ? null : String(row.notes), unit_cost_usd: row.unit_cost_usd == null ? null : Number(row.unit_cost_usd),
    received_quantity: row.received_quantity == null ? null : Number(row.received_quantity),
    received_branch_id: row.received_branch_id == null ? null : Number(row.received_branch_id),
    received_cost_usd: row.received_cost_usd == null ? null : Number(row.received_cost_usd),
    supplier_id: row.supplier_id == null ? null : Number(row.supplier_id), supplier_name: row.supplier_name == null ? null : String(row.supplier_name),
    payment_status: row.payment_status == null ? null : String(row.payment_status), credit_due_date: row.credit_due_date == null ? null : String(row.credit_due_date),
    branch_id: row.branch_id == null ? null : Number(row.branch_id), quantity: row.quantity == null ? null : Number(row.quantity),
  })).sort((left, right) => left.batch_id - right.batch_id || Number(left.branch_id ?? -1) - Number(right.branch_id ?? -1))
  return {
    sql: `SELECT CASE WHEN
      (SELECT COUNT(*) FROM branch_stock WHERE product_id=@product)=json_array_length(json(@stockJson))
      AND NOT EXISTS (
        SELECT 1 FROM json_each(json(@stockJson)) expected
        WHERE NOT EXISTS (
          SELECT 1 FROM branch_stock stock
          WHERE stock.product_id=@product
            AND stock.branch_id IS json_extract(expected.value,'$.branch_id')
            AND stock.quantity IS json_extract(expected.value,'$.quantity')
            AND stock.rfid_confirmed_qty IS json_extract(expected.value,'$.rfid_confirmed_qty')
        )
      )
      AND (SELECT COUNT(*) FROM product_batches pb LEFT JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id
        WHERE pb.variant_product_id=@product)=json_array_length(json(@lotJson))
      AND NOT EXISTS (
        SELECT 1 FROM json_each(json(@lotJson)) expected
        WHERE NOT EXISTS (
          SELECT 1 FROM product_batches pb LEFT JOIN branch_batch_stock bbs ON bbs.batch_id=pb.id
          WHERE pb.variant_product_id=@product
            AND pb.id IS json_extract(expected.value,'$.batch_id')
            AND pb.batch_key IS json_extract(expected.value,'$.batch_key')
            AND pb.lot_code IS json_extract(expected.value,'$.lot_code')
            AND pb.expiry_date IS json_extract(expected.value,'$.expiry_date')
            AND pb.received_at IS json_extract(expected.value,'$.received_at')
            AND pb.is_active IS json_extract(expected.value,'$.is_active')
            AND pb.notes IS json_extract(expected.value,'$.notes')
            AND pb.unit_cost_usd IS json_extract(expected.value,'$.unit_cost_usd')
            AND pb.received_quantity IS json_extract(expected.value,'$.received_quantity')
            AND pb.received_branch_id IS json_extract(expected.value,'$.received_branch_id')
            AND pb.received_cost_usd IS json_extract(expected.value,'$.received_cost_usd')
            AND pb.supplier_id IS json_extract(expected.value,'$.supplier_id')
            AND pb.supplier_name IS json_extract(expected.value,'$.supplier_name')
            AND pb.payment_status IS json_extract(expected.value,'$.payment_status')
            AND pb.credit_due_date IS json_extract(expected.value,'$.credit_due_date')
            AND bbs.branch_id IS json_extract(expected.value,'$.branch_id')
            AND bbs.quantity IS json_extract(expected.value,'$.quantity')
        )
      )
      THEN 1 ELSE json_extract('', '$') END AS product_conflict_source_state_guard`,
    params: { product: productId, stockJson: JSON.stringify(stockRows), lotJson: JSON.stringify(lotRows) },
  }
}

function productConflictActionStockStateAssertion(
  productId: number,
  rows: Array<{ branch_id: number; quantity: number; rfid_confirmed_qty?: number | null }>,
): AtomicMergeStatement {
  const expected = rows.map((row) => ({ branch_id: Number(row.branch_id), quantity: Number(row.quantity) || 0,
    rfid_confirmed_qty: Number(row.rfid_confirmed_qty) || 0 })).sort((left, right) => left.branch_id - right.branch_id)
  return {
    sql: `SELECT CASE WHEN (SELECT COUNT(*) FROM branch_stock WHERE product_id=@product)=json_array_length(json(@rowsJson))
      AND NOT EXISTS(SELECT 1 FROM json_each(json(@rowsJson)) expected WHERE NOT EXISTS(
        SELECT 1 FROM branch_stock stock WHERE stock.product_id=@product
          AND stock.branch_id IS json_extract(expected.value,'$.branch_id')
          AND stock.quantity IS json_extract(expected.value,'$.quantity')
          AND stock.rfid_confirmed_qty IS json_extract(expected.value,'$.rfid_confirmed_qty')
      )) THEN 1 ELSE json_extract('', '$') END AS product_conflict_stock_state_guard`,
    params: { product: productId, rowsJson: JSON.stringify(expected) },
  }
}

function productConflictActionKeeperLotStateAssertion(
  productId: number,
  snapshot: ProductMergeCaseSnapshot,
): AtomicMergeStatement {
  const batchFields = ['id', 'variant_product_id', 'batch_key', 'lot_code', 'expiry_date', 'received_at', 'is_active', 'notes',
    'synthetic', 'created_at', 'updated_at', 'batch_number', 'supplier_id', 'supplier_name', 'payment_status', 'credit_due_date',
    'unit_cost_usd', 'received_quantity', 'received_branch_id', 'received_cost_usd'] as const
  const stockFields = ['id', 'batch_id', 'branch_id', 'quantity', 'created_at', 'updated_at'] as const
  const batches = snapshot.canonicalBatchRows.map((row) => Object.fromEntries(batchFields.map((field) => [field, row[field] ?? null])))
  const stock = snapshot.canonicalBatchStockRows.map((row) => Object.fromEntries(stockFields.map((field) => [field, row[field] ?? null])))
  const batchMatch = batchFields.map((field) => `pb.${field} IS json_extract(expected.value,'$.${field}')`).join('\n            AND ')
  const stockMatch = stockFields.map((field) => `bbs.${field} IS json_extract(expected.value,'$.${field}')`).join('\n            AND ')
  return {
    sql: `SELECT CASE WHEN
      (SELECT COUNT(*) FROM product_batches WHERE variant_product_id=@product)=json_array_length(json(@batchesJson))
      AND NOT EXISTS(SELECT 1 FROM json_each(json(@batchesJson)) expected WHERE NOT EXISTS(
        SELECT 1 FROM product_batches pb WHERE pb.variant_product_id=@product AND ${batchMatch}
      ))
      AND (SELECT COUNT(*) FROM branch_batch_stock bbs JOIN product_batches pb ON pb.id=bbs.batch_id
        WHERE pb.variant_product_id=@product)=json_array_length(json(@stockJson))
      AND NOT EXISTS(SELECT 1 FROM json_each(json(@stockJson)) expected WHERE NOT EXISTS(
        SELECT 1 FROM branch_batch_stock bbs JOIN product_batches pb ON pb.id=bbs.batch_id
        WHERE pb.variant_product_id=@product AND ${stockMatch}
      )) THEN 1 ELSE json_extract('', '$') END AS product_conflict_keeper_lot_state_guard`,
    params: { product: productId, batchesJson: JSON.stringify(batches), stockJson: JSON.stringify(stock) },
  }
}

function productConflictActionExpectedKeeperStock(
  detail: ProductConflictActionGroupPlan,
  keeperId: number,
  members: ProductConflictActionMemberReceipt[],
): Array<{ branch_id: number; quantity: number; rfid_confirmed_qty: number }> {
  const byBranch = new Map<number, { branch_id: number; quantity: number; rfid_confirmed_qty: number }>()
  for (const row of detail.stock.rows.filter((candidate) => Number(candidate.product_id) === keeperId)) {
    byBranch.set(Number(row.branch_id), { branch_id: Number(row.branch_id), quantity: Number(row.quantity) || 0,
      rfid_confirmed_qty: Number(row.rfid_confirmed_qty) || 0 })
  }
  const committed = new Set(members.filter((candidate) => candidate.role === 'merged'
    && ['history_pending', 'undo_ready'].includes(candidate.status)).map((candidate) => Number(candidate.product_id)))
  for (const row of detail.stock.rows.filter((candidate) => committed.has(Number(candidate.product_id)))) {
    const quantity = Number(row.quantity) || 0
    if (!quantity) continue
    const branchId = Number(row.branch_id)
    const current = byBranch.get(branchId) || { branch_id: branchId, quantity: 0, rfid_confirmed_qty: 0 }
    current.quantity += quantity
    byBranch.set(branchId, current)
  }
  return [...byBranch.values()].sort((left, right) => left.branch_id - right.branch_id)
}

function productConflictActionStockMatches(
  actual: Array<{ branch_id: number; quantity: number; rfid_confirmed_qty?: number | null }>,
  expected: Array<{ branch_id: number; quantity: number; rfid_confirmed_qty?: number | null }>,
): boolean {
  const normalized = (rows: typeof actual) => rows.map((row) => ({ branch_id: Number(row.branch_id),
    quantity: Number(row.quantity) || 0, rfid_confirmed_qty: Number(row.rfid_confirmed_qty) || 0 }))
    .sort((left, right) => left.branch_id - right.branch_id)
  return canonicalProductConflictJson(normalized(actual)) === canonicalProductConflictJson(normalized(expected))
}

function productConflictActionForwardStatements(args: {
  user: SessionUser
  review: ProductConflictActionReviewRow
  group: ProductConflictActionStoredGroupRow
  plan: ProductConflictActionFinalPlan
  member: ProductConflictActionMemberReceipt
  firstFold: boolean
}): (reversal: MergeReversal, graph?:AtomicMergeGraphReceipt) => AtomicMergeStatement[] {
  const { user, review, group, plan, member, firstFold } = args
  const byName = actorSnapshot(user)
  const costPointer = plan.cost_dependency ? ",'merge_version',3,'operation_id',@groupOperation" : ''
  const storedReversal = (reversal: MergeReversal) => JSON.stringify({
    ...reversal, operationId: member.operation_id, fingerprintPending: true,
  })
  const groupSnapshotPlaceholder = 'sha256-' + '0'.repeat(64)
  return (reversal, graph) => {
    if(plan.cost_dependency && !graph) throw new Error('Committed group graph receipt required.')
    const statements: AtomicMergeStatement[] = [{
      sql: `INSERT INTO undo_snapshots(kind,status,payload_json,created_by_id,created_by_name)
            VALUES(@kind,'recorded',@payload,@actor,@byName)`,
      params: { kind: PRODUCT_MERGE_GROUP_CHILD_KIND, payload: storedReversal(reversal), actor: user.id, byName },
    }, {
      sql: `UPDATE product_conflict_action_group_members SET status='history_pending',undo_snapshot_id=last_insert_rowid(),updated_at=CURRENT_TIMESTAMP
            WHERE review_id=@review AND group_ordinal=@ordinal AND member_ordinal=@memberOrdinal
              AND product_id=@product AND role='merged' AND status='planned' AND operation_id=@operationId`,
      params: { review: review.id, ordinal: group.ordinal, memberOrdinal: member.member_ordinal, product: member.product_id, operationId: member.operation_id },
    }]
    if (firstFold) {
      statements.push({
        sql: `INSERT INTO undo_snapshots(kind,status,payload_json,created_by_id,created_by_name)
              VALUES(@kind,'recorded',json_object('version',1,'review_id',@review,'group_key',@groupKey,
                'child_snapshot_ids',json_array(last_insert_rowid()),'prefix_fingerprint',@prefix,'generation',0),@actor,@byName)`,
        params: { kind: PRODUCT_MERGE_GROUP_ACTION_KIND, review: review.id, groupKey: group.group_key, prefix: groupSnapshotPlaceholder, actor: user.id, byName },
      }, {
        sql: `INSERT INTO action_history(scope,entity,entity_id,label,undo_label,redo_label,reversible,status,
                undo_payload,redo_payload,created_by_id,created_by_name)
              VALUES('products','product_conflict_group',@entityId,@label,@undoLabel,@redoLabel,0,'recorded',
                json_object('applier',@applier,'snapshot_id',last_insert_rowid(),'review_id',@review,'group_key',@groupKey,'generation',0${costPointer}),
                json_object('applier',@applier,'snapshot_id',last_insert_rowid(),'review_id',@review,'group_key',@groupKey,'generation',0${costPointer}),
                @actor,@byName)`,
        params: {
          entityId: `${review.id}:${group.group_key}`, label: `Merged reviewed product group "${group.group_key}"`,
          undoLabel: `Undo reviewed product group "${group.group_key}"`, redoLabel: `Redo reviewed product group "${group.group_key}"`,
          applier: PRODUCT_MERGE_GROUP_ACTION_KIND, review: review.id, groupKey: group.group_key, actor: user.id, byName,
          ...(plan.cost_dependency ? { groupOperation: plan.operation_id } : {}),
        },
      }, {
        sql: `UPDATE product_conflict_action_groups SET action_history_id=last_insert_rowid(),status=@status,updated_at=CURRENT_TIMESTAMP
              WHERE review_id=@review AND ordinal=@ordinal AND status='ready' AND action_history_id IS NULL`,
        params: { status: plan.fold_members.length === 1 ? 'completed' : 'partial', review: review.id, ordinal: group.ordinal },
      })
    } else {
      statements.push({
        sql: `UPDATE undo_snapshots SET status='recorded',
              payload_json=json_insert(payload_json,'$.child_snapshot_ids[#]',last_insert_rowid()),updated_at=CURRENT_TIMESTAMP
              WHERE id=(SELECT CAST(json_extract(undo_payload,'$.snapshot_id') AS INTEGER) FROM action_history WHERE id=@history)
                AND kind=@kind AND status='applied'`,
        params: { history: group.action_history_id, kind: PRODUCT_MERGE_GROUP_ACTION_KIND },
      }, {
        sql: `UPDATE action_history SET reversible=0,status='recorded',updated_at=CURRENT_TIMESTAMP
              WHERE id=@history AND status='undoable' AND reversible=1`,
        params: { history: group.action_history_id },
      }, {
        sql: `UPDATE product_conflict_action_groups SET status=@status,updated_at=CURRENT_TIMESTAMP
              WHERE review_id=@review AND ordinal=@ordinal AND status='partial' AND action_history_id=@history`,
        params: {
          status: member.member_ordinal === Math.max(...plan.fold_members.map((fold) => plan.member_ids.indexOf(fold.member_id))) ? 'completed' : 'partial',
          review: review.id, ordinal: group.ordinal, history: group.action_history_id,
        },
      })
    }
    statements.push({
      sql: `UPDATE product_conflict_action_reviews SET status='running',updated_at=CURRENT_TIMESTAMP
            WHERE id=@review AND actor_id=@actor AND manifest_digest=@manifest AND status IN ('finalized','running','interrupted')`,
      params: { review: review.id, actor: user.id, manifest: review.manifest_digest },
    }, {
      sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,details,table_name,record_id,new_value)
            VALUES(@actor,@byName,'merge_duplicate','product',@product,@details,'product',@product,@details)`,
      params: {
        actor: user.id, byName, product: String(member.product_id),
        details: JSON.stringify({ review_id: review.id, group_key: group.group_key, keeper_id: plan.keeper_id,
          merged_id: member.product_id, operation_id: member.operation_id, authority: plan.authority }),
      },
    })
    if(graph) statements.push(...captureProductMergeGroupGraph(graph.graph,review.id,Number(group.ordinal),Number(group.reversal_generation||0)))
    return statements
  }
}

async function reconcileProductConflictActionChild(
  db: ReturnType<typeof getDb>, user: SessionUser, review: ProductConflictActionReviewRow,
  group: ProductConflictActionStoredGroupRow, member: ProductConflictActionMemberReceipt, reversal: MergeReversal,
): Promise<boolean> {
  if (!member.undo_snapshot_id || !group.action_history_id || !member.operation_id) return false
  const child = await db.prepare(`SELECT payload_json FROM undo_snapshots WHERE id=@id AND kind=@kind AND status='recorded' AND created_by_id=@actor`)
    .get<{ payload_json: string }>({ id: member.undo_snapshot_id, kind: PRODUCT_MERGE_GROUP_CHILD_KIND, actor: user.id })
  if (!child) return false
  const stored = JSON.parse(child.payload_json) as MergeReversal & { operationId?: unknown }
  if (stored.operationId !== member.operation_id || Number(stored.keeperId) !== Number(reversal.keeperId)
    || Number(stored.dupId) !== Number(reversal.dupId)) return false
  const fingerprintGuards:AtomicMergeStatement[]=[]
  const fingerprint = await mergeStateFingerprint(db, [reversal],fingerprintGuards)
  const memberRows = await db.prepare(`SELECT m.undo_snapshot_id,s.payload_json FROM product_conflict_action_group_members m JOIN undo_snapshots s ON s.id=m.undo_snapshot_id
    WHERE m.review_id=@review AND m.group_ordinal=@ordinal AND m.undo_snapshot_id IS NOT NULL ORDER BY m.member_ordinal`)
    .all<{ undo_snapshot_id: number; payload_json:string }>({ review: review.id, ordinal: group.ordinal })
  const childIds = memberRows.map((row) => Number(row.undo_snapshot_id))
  if (!childIds.length || childIds[childIds.length - 1] !== Number(member.undo_snapshot_id)) return false
  const prefix = await productMergeGroupPrefixFingerprint(review.id, group.group_key, childIds, Number(group.reversal_generation || 0))
  const groupSnapshot = await db.prepare(`SELECT s.id,s.payload_json FROM action_history h JOIN undo_snapshots s ON s.id=CAST(json_extract(h.undo_payload,'$.snapshot_id') AS INTEGER)
    WHERE h.id=@history AND h.created_by_id=@actor AND h.status='recorded' AND h.reversible=0`)
    .get<{ id: number;payload_json:string }>({ history: group.action_history_id, actor: user.id })
  if (!groupSnapshot?.id) return false
  const finalGroup = !await db.prepare(`SELECT 1 AS found FROM product_conflict_action_group_members
    WHERE review_id=@review AND group_ordinal=@ordinal AND role='merged' AND status='planned' LIMIT 1`)
    .get<{ found: number }>({ review: review.id, ordinal: group.ordinal })
  const readyPayload = JSON.stringify({ ...stored, fingerprintPending: false, mergedStateFingerprint: fingerprint })
  const groupPayload = JSON.stringify({ ...JSON.parse(groupSnapshot.payload_json), version: 1, review_id: review.id, group_key: group.group_key,
    child_snapshot_ids: childIds, prefix_fingerprint: prefix, generation: Number(group.reversal_generation || 0) })
  const graphGuards:AtomicMergeStatement[]=[]
  const receiptGeneration=Number(group.reversal_generation||0)
  let preparedGraph: Awaited<ReturnType<typeof prepareAtomicMergeGraphReceipt>> | undefined
  if(JSON.parse(group.final_plan_json||'{}').cost_dependency) {
    preparedGraph=await prepareAtomicMergeGraphReceipt(db,memberRows.map(row=>JSON.parse(row.payload_json) as MergeReversal))
    graphGuards.push(productMergeGroupGraphGuard(preparedGraph.graph,groupSnapshot.id,groupSnapshot.payload_json,receiptGeneration))
  }
  const reconcileBatch = async (): Promise<void> => {
    await db.batch([...graphGuards,...fingerprintGuards,{
      sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM product_conflict_action_group_members
        WHERE review_id=@review AND group_ordinal=@ordinal AND member_ordinal=@memberOrdinal
          AND status='history_pending' AND undo_snapshot_id=@child AND operation_id=@operationId)
        AND EXISTS(SELECT 1 FROM undo_snapshots WHERE id=@child AND kind=@childKind AND status='recorded' AND payload_json=@oldPayload)
        AND EXISTS(SELECT 1 FROM undo_snapshots WHERE id=@groupSnapshot AND kind=@groupKind AND status='recorded')
        AND EXISTS(SELECT 1 FROM action_history WHERE id=@history AND status='recorded' AND reversible=0)
        THEN 1 ELSE json_extract('', '$') END AS product_conflict_history_guard`,
      params: { review: review.id, ordinal: group.ordinal, memberOrdinal: member.member_ordinal, child: member.undo_snapshot_id,
        operationId: member.operation_id, childKind: PRODUCT_MERGE_GROUP_CHILD_KIND, oldPayload: child.payload_json,
        groupSnapshot: groupSnapshot.id, groupKind: PRODUCT_MERGE_GROUP_ACTION_KIND, history: group.action_history_id },
    }, {
      sql: `UPDATE undo_snapshots SET status='applied',payload_json=@payload,updated_at=CURRENT_TIMESTAMP WHERE id=@id AND status='recorded'`,
      params: { payload: readyPayload, id: member.undo_snapshot_id },
    }, {
      sql: `UPDATE product_conflict_action_group_members SET status='undo_ready',updated_at=CURRENT_TIMESTAMP
            WHERE review_id=@review AND group_ordinal=@ordinal AND member_ordinal=@memberOrdinal AND status='history_pending'`,
      params: { review: review.id, ordinal: group.ordinal, memberOrdinal: member.member_ordinal },
    }, {
      sql: `UPDATE undo_snapshots SET status='applied',payload_json=@payload,updated_at=CURRENT_TIMESTAMP
            WHERE id=@id AND kind=@kind AND status='recorded'`,
      params: { payload: groupPayload, id: groupSnapshot.id, kind: PRODUCT_MERGE_GROUP_ACTION_KIND },
    }, {
      sql: `UPDATE action_history SET reversible=1,status='undoable',updated_at=CURRENT_TIMESTAMP
            WHERE id=@history AND status='recorded' AND reversible=0`,
      params: { history: group.action_history_id },
    }, {
      sql: `UPDATE product_conflict_action_groups SET status=@status,updated_at=CURRENT_TIMESTAMP
            WHERE review_id=@review AND ordinal=@ordinal AND action_history_id=@history`,
      params: { status: finalGroup ? 'completed' : 'partial', review: review.id, ordinal: group.ordinal, history: group.action_history_id },
    }, {
      sql: `UPDATE product_conflict_action_reviews SET status=CASE WHEN NOT EXISTS(
              SELECT 1 FROM product_conflict_action_groups WHERE review_id=@review AND status IN ('ready','running','partial','actionable'))
              AND NOT EXISTS(SELECT 1 FROM product_conflict_action_group_members WHERE review_id=@review AND status='history_pending')
              THEN 'completed' ELSE 'running' END,updated_at=CURRENT_TIMESTAMP
            WHERE id=@review AND actor_id=@actor`,
      params: { review: review.id, actor: user.id },
    }])
  }
  try { await reconcileBatch(); return true } catch { /* below: a cost 0313 rounded since the receipt was saved is not a change */ }
  // The graph guard compares the saved receipt exactly. Only after the batch has refused is the live graph read.
  if (!preparedGraph) return false
  try {
    const savedState = (JSON.parse(groupSnapshot.payload_json) as { graph_receipt?: { graph_state?: unknown } }).graph_receipt?.graph_state
    if (typeof savedState !== 'string') return false
    const live = await costRoundedGraphState(db, preparedGraph.graph, savedState)
    if (live === savedState) return false
    graphGuards[0] = productMergeGroupGraphGuard(preparedGraph.graph, groupSnapshot.id, groupSnapshot.payload_json, receiptGeneration, live)
    await reconcileBatch()
    return true
  } catch { return false }
}

async function productConflictActionApplyCounts(db: ReturnType<typeof getDb>, reviewId: string) {
  const groups = await db.prepare(`SELECT COUNT(*) AS canonical_groups,
    SUM(status IN ('ready','actionable','running')) AS pending_groups,SUM(status='partial') AS partial_groups,
    SUM(status='completed') AS completed_groups,SUM(status='refused') AS refused_groups,
    SUM(status='blocked') AS blocked_groups,SUM(status='reversed') AS reversed_groups,
    SUM(EXISTS(SELECT 1 FROM product_conflict_action_group_members m WHERE m.review_id=g.review_id AND m.group_ordinal=g.ordinal AND m.status='history_pending')) AS history_pending_groups,
    SUM(EXISTS(SELECT 1 FROM product_conflict_action_group_members m WHERE m.review_id=g.review_id AND m.group_ordinal=g.ordinal AND m.status='undo_ready')) AS undo_ready_groups
    FROM product_conflict_action_groups g WHERE review_id=@review`).get<Record<string, number>>({ review: reviewId })
  const folds = await db.prepare(`SELECT COUNT(*) AS merge_folds,
    SUM(status='planned') AS pending_folds,SUM(status IN ('history_pending','undo_ready')) AS committed_folds,
    SUM(status='refused') AS refused_folds,SUM(status='reversed') AS reversed_folds
    FROM product_conflict_action_group_members WHERE review_id=@review AND role='merged'`).get<Record<string, number>>({ review: reviewId })
  const removals = await db.prepare(`SELECT COUNT(*) AS removal_actions,
    SUM(status IN ('reviewed','ready')) AS pending_removals,SUM(status='approval_pending') AS approval_pending_removals,
    SUM(status='undo_ready') AS completed_removals,SUM(status='refused') AS refused_removals,
    SUM(status='blocked') AS blocked_removals,SUM(status='reversed') AS reversed_removals
    FROM product_remove_operations WHERE review_id=@review`).get<Record<string, number>>({ review: reviewId })
  const number = (value: unknown) => Number(value) || 0
  return {
    canonical_groups: number(groups?.canonical_groups), pending_groups: number(groups?.pending_groups),
    partial_groups: number(groups?.partial_groups), completed_groups: number(groups?.completed_groups),
    refused_groups: number(groups?.refused_groups), blocked_groups: number(groups?.blocked_groups),
    reversed_groups: number(groups?.reversed_groups), history_pending_groups: number(groups?.history_pending_groups),
    undo_ready_groups: number(groups?.undo_ready_groups), merge_folds: number(folds?.merge_folds),
    pending_folds: number(folds?.pending_folds), committed_folds: number(folds?.committed_folds),
    refused_folds: number(folds?.refused_folds), reversed_folds: number(folds?.reversed_folds),
    removal_actions: number(removals?.removal_actions), pending_removals: number(removals?.pending_removals),
    approval_pending_removals: number(removals?.approval_pending_removals), completed_removals: number(removals?.completed_removals),
    refused_removals: number(removals?.refused_removals), blocked_removals: number(removals?.blocked_removals),
    reversed_removals: number(removals?.reversed_removals),
  }
}

const PRODUCT_CONFLICT_ACTION_APPLY_MAX_DELTA_GROUPS = 12
const PRODUCT_CONFLICT_ACTION_APPLY_MAX_FOLDS = 8
const PRODUCT_CONFLICT_ACTION_APPLY_NEXT_FOLD_RESERVE = 380

class ProductConflictActionApplyStop extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: 403 | 409 | 500,
  ) { super(message) }
}

type ProductConflictActionApplyDelta = {
  group_key: string
  status: string
  processed_folds: number
  keeper_id?: number
  merged_ids: number[]
  operation_ids: string[]
}

async function applyProductConflictActionReview(c: any, raw: unknown, user: SessionUser) {
  let request
  try { request = parseProductConflictActionApplyRequest(raw) }
  catch (error) {
    const validation = error instanceof ProductConflictMergeValidationError ? error : new ProductConflictMergeValidationError('The reviewed apply request is invalid.')
    return c.json({ success: false, code: validation.code, error: validation.message }, validation.status as 400 | 409)
  }
  const counted = createCountedProductMergeDb(getDb(c.env))
  const db = counted.db
  const mergeTier = getActionTier(user, 'products', 'merge_duplicates')
  const removeTier = getActionTier(user, 'products', 'delete')
  let review = await readProductConflictActionReview(db, user.id, request.review_id)
  if (!review) return c.json({ success: false, code: 'review_not_found', error: 'Conflict review not found.' }, 404)
  if (Number(review.requested_group_count) > 0 && mergeTier !== 'full') {
    return c.json({ success: false, code: 'permission_denied', error: 'Full duplicate merge permission is required.' }, 403)
  }
  if (Number(review.requested_removal_count) > 0 && removeTier === 'none') {
    return c.json({ success: false, code: 'permission_denied', error: 'Product removal permission is required.' }, 403)
  }
  if (!['finalized', 'running', 'interrupted', 'approval_pending', 'completed'].includes(review.status)
    || review.manifest_digest !== request.manifest_digest) {
    return c.json({ success: false, code: 'manifest_conflict', error: 'This reviewed manifest is stale or does not match.' }, 409)
  }
  if (review.status === 'completed') {
    const counts = await productConflictActionApplyCounts(db, review.id)
    const reversed = counts.reversed_groups > 0 || counts.reversed_folds > 0 || counts.reversed_removals > 0
    if (reversed || counts.pending_groups > 0 || counts.partial_groups > 0
      || counts.history_pending_groups > 0 || counts.pending_folds > 0 || counts.pending_removals > 0
      || counts.approval_pending_removals > 0) {
      return c.json({ success: false, code: reversed ? 'review_reversed' : 'review_state_conflict',
        error: reversed
          ? 'A reviewed group was reversed. Redo it or start a new review before continuing.'
          : 'The completed review no longer has a completed authoritative partition.' }, 409)
    }
    return c.json({ success: true, manifest_version: 1, resolution_version: 2, review_id: review.id,
      manifest_digest: review.manifest_digest, status: review.status, continuation_required: false,
      counts: { requested_actions: Number(review.requested_action_count), requested_groups: Number(review.requested_group_count),
        requested_removals: Number(review.requested_removal_count), total_members: Number(review.total_member_count), ...counts },
      groups: [], removals: [], approval_required: false })
  }
  const requestStartedAt = Date.now()
  const deltaGroups: ProductConflictActionApplyDelta[] = []
  const deltaRemovals: Array<Record<string, unknown>> = []
  let processedFolds = 0
  let interruption: ProductConflictActionApplyStop | null = null
  const branchRows = await db.prepare('SELECT id,name FROM branches').all<{ id: number; name: string }>()
  const branchNameById = new Map(branchRows.map((row) => [Number(row.id), row.name]))
  while (deltaGroups.length < PRODUCT_CONFLICT_ACTION_APPLY_MAX_DELTA_GROUPS
    && processedFolds < PRODUCT_CONFLICT_ACTION_APPLY_MAX_FOLDS) {
    if ((processedFolds > 0 && Date.now() - requestStartedAt + 1_500 >= MERGE_DUPLICATES_REQUEST_BUDGET_MS)
      || counted.statementCount() + PRODUCT_CONFLICT_ACTION_APPLY_NEXT_FOLD_RESERVE > MERGE_DUPLICATES_REQUEST_STATEMENT_BUDGET) {
      interruption = new ProductConflictActionApplyStop('merge_budget_reached',
        'Committed reviewed folds were saved. Continue the same review to process the remaining folds.', 409)
      break
    }
    try {
      let group = await db.prepare(`SELECT ordinal,group_key,source_group_keys_json,member_ids_json,status,state_digest,detail_json,
    resolution_json,final_plan_json,operation_id,action_history_id,reversal_generation
    FROM product_conflict_action_groups g WHERE review_id=@review AND (status IN ('ready','partial') OR EXISTS(
      SELECT 1 FROM product_conflict_action_group_members m WHERE m.review_id=g.review_id AND m.group_ordinal=g.ordinal AND m.status='history_pending'))
    ORDER BY ordinal LIMIT 1`)
    .get<ProductConflictActionStoredGroupRow>({ review: review.id })
      if (!group) break
  let plan: ProductConflictActionFinalPlan
  let detail: ProductConflictActionGroupPlan
  try {
    plan = strictProductConflictActionFinalPlan(group, review.id)
    detail = JSON.parse(group.detail_json) as ProductConflictActionGroupPlan
  } catch (error) {
    const validation = error instanceof ProductConflictMergeValidationError ? error : new ProductConflictMergeValidationError('The stored conflict review is unreadable.', 'review_corrupt', 409)
    throw new ProductConflictActionApplyStop(validation.code, validation.message, 409)
  }
  const members = await db.prepare(`SELECT m.member_ordinal,m.product_id,m.role,m.status,m.operation_id,m.undo_snapshot_id,s.payload_json
    FROM product_conflict_action_group_members m LEFT JOIN undo_snapshots s ON s.id=m.undo_snapshot_id WHERE m.review_id=@review AND m.group_ordinal=@ordinal ORDER BY m.member_ordinal`)
    .all<ProductConflictActionMemberReceipt>({ review: review.id, ordinal: group.ordinal })
  if (members.some((member) => member.status === 'reversed')) {
    throw new ProductConflictActionApplyStop('review_reversed',
      'This reviewed group has a reversed prefix. Redo it or start a new review before continuing.', 409)
  }
  const pendingHistory = members.find((member) => member.status === 'history_pending')
  if (pendingHistory?.undo_snapshot_id) {
    const child = await db.prepare(`SELECT payload_json FROM undo_snapshots WHERE id=@id AND kind=@kind`)
      .get<{ payload_json: string }>({ id: pendingHistory.undo_snapshot_id, kind: PRODUCT_MERGE_GROUP_CHILD_KIND })
    let stored: MergeReversal | null = null
    try { stored = child ? JSON.parse(child.payload_json) as MergeReversal : null } catch { stored = null }
    const reconciled = stored ? await reconcileProductConflictActionChild(db, user, review, group, pendingHistory, stored).catch(() => false) : false
    deltaGroups.push({ group_key: group.group_key, status: reconciled ? 'history_reconciled' : 'history_pending',
      processed_folds: 0, merged_ids: [], operation_ids: [] })
    if (!reconciled) {
      interruption = new ProductConflictActionApplyStop('merge_history_pending',
        'A committed reviewed fold still needs its history receipt finalized.', 409)
      break
    }
    continue
  }
  const member = members.find((candidate) => candidate.role === 'merged' && candidate.status === 'planned')
  if (!member?.operation_id) throw new ProductConflictActionApplyStop('review_state_conflict', 'The reviewed group member receipt is invalid.', 409)
  if (plan.image_effect && getActionTier(user, 'products', 'image') !== 'full') {
    throw new ProductConflictActionApplyStop('image_permission_required', 'This reviewed group changes product images.', 403)
  }
  const currentProducts = await db.prepare(`SELECT * FROM products WHERE id IN (@keeper,@member)`)
    .all<Record<string, unknown> & { id: number; name: string | null; image_path: string | null }>({ keeper: plan.keeper_id, member: member.product_id })
  const keeper = currentProducts.find((row) => Number(row.id) === Number(plan.keeper_id))
  const duplicate = currentProducts.find((row) => Number(row.id) === Number(member.product_id))
  if (!keeper || !duplicate) throw new ProductConflictActionApplyStop('merge_state_conflict', 'A reviewed product is unavailable.', 409)
  if (getActionTier(user, 'products', 'image') !== 'full'
    && await productMergeChangesImages(db, [{ keeper, discarded: duplicate }])) {
    throw new ProductConflictActionApplyStop('image_permission_required', 'This reviewed group now changes product images.', 403)
  }
  const firstFold = !group.action_history_id
  // U-cost: the prior fold's lot moves re-derived the keeper's USD cost.
  const keeperDerivedCost = firstFold ? null : (await readDerivedCatalogCosts(db, [plan.keeper_id], plan.cost_dependency ? plan.cluster_plan.keeperCost : undefined)).get(plan.keeper_id)
  const preparedSnapshot = await readProductMergeCaseSnapshot(db, plan.keeper_id, member.product_id, MERGE_REPARENT_TABLES)
  if (!firstFold) {
    const prior = [...members].reverse().find((candidate) => candidate.role === 'merged'
      && candidate.status === 'undo_ready' && candidate.undo_snapshot_id)
    const priorSnapshot = prior?.undo_snapshot_id
      ? await db.prepare(`SELECT payload_json FROM undo_snapshots WHERE id=@snapshot AND kind=@kind AND status='applied'`)
        .get<{ payload_json: string }>({ snapshot: prior.undo_snapshot_id, kind: PRODUCT_MERGE_GROUP_CHILD_KIND })
      : null
    let priorReversal: (MergeReversal & { fingerprintPending?: unknown; mergedStateFingerprint?: unknown }) | null = null
    try { priorReversal = priorSnapshot ? JSON.parse(priorSnapshot.payload_json) : null } catch { priorReversal = null }
    // The prior fold wrote the keeper's own costs rounded to 4 places, or 0313 did since: that cost rounding alone is not a change (the same
    // comparison undo makes), and any other difference still stops the group.
    const priorLive = priorReversal && typeof priorReversal.mergedStateFingerprint === 'string' ? await mergeStateFingerprint(db, [priorReversal]) : ''
    if (!priorReversal || priorReversal.fingerprintPending !== false || typeof priorReversal.mergedStateFingerprint !== 'string'
      || (priorLive !== priorReversal.mergedStateFingerprint && !mergeFingerprintDiffersOnlyByCostRounding(priorReversal.mergedStateFingerprint, priorLive))) {
      throw new ProductConflictActionApplyStop('merge_state_conflict',
        'The reviewed keeper graph changed after the prior committed fold.', 409)
    }
  }
  const expectedKeeperStock = productConflictActionExpectedKeeperStock(detail, plan.keeper_id, members)
  const parentEffect = firstFold ? undefined : await productConflictCommittedParentEffect(db, review.id, group, plan, member, members)
  if (!productConflictOriginalMemberMatches(detail, member.product_id, duplicate, parentEffect)
    || (firstFold
      ? !productConflictOriginalMemberMatches(detail, plan.keeper_id, keeper)
      : !productConflictKeeperPostFoldMatches(plan, keeper, keeperDerivedCost))
    || !productConflictActionStockMatches(preparedSnapshot.canonicalStockBefore, expectedKeeperStock)) {
    throw new ProductConflictActionApplyStop('merge_state_conflict', 'A reviewed product changed after finalization.', 409)
  }
  const preStatements: AtomicMergeStatement[] = [{
    sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM product_conflict_action_reviews
      WHERE id=@review AND actor_id=@actor AND manifest_digest=@manifest AND status IN ('finalized','running','interrupted'))
      AND EXISTS(SELECT 1 FROM product_conflict_action_groups
        WHERE review_id=@review AND ordinal=@ordinal AND group_key=@groupKey AND final_plan_json=@plan
          AND operation_id=@groupOperation AND status=@groupStatus AND reversal_generation=@generation
          AND ((@first=1 AND action_history_id IS NULL) OR (@first=0 AND action_history_id=@history)) )
      AND EXISTS(SELECT 1 FROM product_conflict_action_group_members
        WHERE review_id=@review AND group_ordinal=@ordinal AND member_ordinal=@memberOrdinal
          AND product_id=@member AND role='merged' AND status='planned' AND operation_id=@memberOperation)
      AND (@first=1 OR (
        EXISTS(SELECT 1 FROM action_history WHERE id=@history AND status='undoable' AND reversible=1)
        AND EXISTS(SELECT 1 FROM undo_snapshots WHERE id=(SELECT CAST(json_extract(undo_payload,'$.snapshot_id') AS INTEGER)
          FROM action_history WHERE id=@history) AND kind=@groupSnapshotKind AND status='applied')
        AND NOT EXISTS(SELECT 1 FROM product_conflict_action_group_members
          WHERE review_id=@review AND group_ordinal=@ordinal AND undo_snapshot_id IS NOT NULL AND status<>'undo_ready')
      ))
      THEN 1 ELSE json_extract('', '$') END AS product_conflict_apply_guard`,
    params: { review: review.id, actor: user.id, manifest: review.manifest_digest, ordinal: group.ordinal,
      groupKey: group.group_key, plan: group.final_plan_json, groupOperation: group.operation_id,
      groupStatus: firstFold ? 'ready' : 'partial', generation: Number(group.reversal_generation || 0),
      first: firstFold ? 1 : 0, history: group.action_history_id, groupSnapshotKind: PRODUCT_MERGE_GROUP_ACTION_KIND, memberOrdinal: member.member_ordinal,
      member: member.product_id, memberOperation: member.operation_id, keeper: plan.keeper_id },
  }, productConflictActionSourceStateAssertion(detail, member.product_id),
  productConflictActionStockStateAssertion(plan.keeper_id, preparedSnapshot.canonicalStockBefore),
  productConflictActionStockStateAssertion(member.product_id, preparedSnapshot.duplicateStockRows),
  productConflictActionKeeperLotStateAssertion(plan.keeper_id, preparedSnapshot)]
  if (plan.cost_dependency) preStatements.push({
    sql: `SELECT CASE WHEN ${productConflictCostPredicateSql()} THEN 1 ELSE json_extract('', '$') END AS product_conflict_cost_state_guard`,
    params: { costEntriesJson: JSON.stringify(productConflictCostEntries({ ...detail, cost_dependency: plan.cost_dependency }, plan.keeper_id,
      members.filter(row => row.role === 'merged' && row.status === 'undo_ready').map(row => row.product_id))) },
  })
  let acceptRoundedGraph: (() => Promise<boolean>) | undefined
  const groupGraphReversals=plan.cost_dependency ? members.filter(row=>row.payload_json).map(row=>JSON.parse(row.payload_json!) as MergeReversal) : undefined
  if(plan.cost_dependency && !firstFold) {
    const receipt=await db.prepare(`SELECT s.id,s.payload_json FROM action_history h JOIN undo_snapshots s ON s.id=CAST(json_extract(h.undo_payload,'$.snapshot_id') AS INTEGER) WHERE h.id=@history`).get<{id:number;payload_json:string}>({history:group.action_history_id})
    if(!receipt) throw new ProductConflictActionApplyStop('merge_state_conflict','The committed group graph receipt is missing.',409)
    const graph=await prepareAtomicMergeGraphReceipt(db,groupGraphReversals!)
    const graphGuardAt=preStatements.length
    const receiptGeneration=Number(group.reversal_generation||0)
    preStatements.push(productMergeGroupGraphGuard(graph.graph,receipt.id,receipt.payload_json,receiptGeneration))
    // The guard compares the saved receipt exactly. Only when the fold has refused is the live graph read: a cost 0313 rounded since the prior fold is
    // not a change, so the guard then compares the live graph with itself at commit (a real concurrent change still fails it).
    acceptRoundedGraph=async()=>{
      let savedState:unknown
      try { savedState=(JSON.parse(receipt.payload_json) as {graph_receipt?:{graph_state?:unknown}}).graph_receipt?.graph_state } catch { return false }
      if(typeof savedState!=='string') return false
      const live=await costRoundedGraphState(db,graph.graph,savedState)
      if(live===savedState) return false
      preStatements[graphGuardAt]=productMergeGroupGraphGuard(graph.graph,receipt.id,receipt.payload_json,receiptGeneration,live)
      return true
    }
  }
  if (firstFold) preStatements.push(productConflictActionSourceStateAssertion(detail, plan.keeper_id))
  if (parentEffect) preStatements.push(parentEffect.assertion)
  let foldResult: Awaited<ReturnType<typeof foldDuplicateProductInto>>
  for (;;) try {
    foldResult = await foldDuplicateProductInto(c.env, db, user, keeper, duplicate, branchNameById,
      'reviewed product conflict group', 'merge', resolveProductMergeClusterPlanEconomics(plan.cluster_plan), {
        operationId: member.operation_id, bulkClusterPlan: plan.cluster_plan, resumedCluster: !firstFold,
        reviewedPlan: plan, reviewedCatalogBefore: reviewedKeeperCatalogBefore(detail, plan, firstFold),
        reviewedMemberParentEffect: parentEffect,
        preparedSnapshot,
        preStatements, groupGraphReversals, groupCompletionStatements: productConflictActionForwardStatements({ user, review, group, plan, member, firstFold }),
        snapshotContext: { review_id: review.id, group_key: group.group_key, authority: plan.authority },
      })
    break
  } catch (error) {
    if (acceptRoundedGraph && /merge_state_conflict|malformed JSON|product_merge_group_graph_guard/.test(String(error))) {
      const retry = acceptRoundedGraph
      acceptRoundedGraph = undefined
      if (await retry().catch(() => false)) continue
    }
    const conflict = /merge_state_conflict|merge_identity_conflict|merge_cluster_plan_conflict|merge_conflict_retry/.test(String(error))
    const stockError = productStockGuardError(error)
    if (stockError) throw new ProductConflictActionApplyStop(stockError.code, stockError.message, 409)
    const infrastructure = isProductMergeInfrastructureError(error)
    throw new ProductConflictActionApplyStop(conflict ? 'merge_state_conflict' : infrastructure ? 'merge_infrastructure_interrupted' : 'merge_failed',
      conflict ? 'A reviewed product or receipt changed before this fold committed.' : 'The reviewed fold could not be completed.', conflict ? 409 : 500)
  }
  group = await db.prepare(`SELECT ordinal,group_key,source_group_keys_json,member_ids_json,status,state_digest,detail_json,
    resolution_json,final_plan_json,operation_id,action_history_id,reversal_generation
    FROM product_conflict_action_groups WHERE review_id=@review AND ordinal=@ordinal`)
    .get<ProductConflictActionStoredGroupRow>({ review: review.id, ordinal: group.ordinal }) || group
  const refreshedMember = await db.prepare(`SELECT member_ordinal,product_id,role,status,operation_id,undo_snapshot_id
    FROM product_conflict_action_group_members WHERE review_id=@review AND group_ordinal=@ordinal AND member_ordinal=@memberOrdinal`)
    .get<ProductConflictActionMemberReceipt>({ review: review.id, ordinal: group.ordinal, memberOrdinal: member.member_ordinal }) || member
  const reconciled = await reconcileProductConflictActionChild(db, user, review, group, refreshedMember, foldResult.reversal).catch(() => false)
      const existingDelta = deltaGroups.find((candidate) => candidate.group_key === group.group_key)
      if (existingDelta) {
        existingDelta.status = reconciled ? group.status : 'history_pending'
        existingDelta.processed_folds += 1
        existingDelta.keeper_id = plan.keeper_id
        existingDelta.merged_ids.push(member.product_id)
        existingDelta.operation_ids.push(member.operation_id)
      } else {
        deltaGroups.push({ group_key: group.group_key, status: reconciled ? group.status : 'history_pending',
          processed_folds: 1, keeper_id: plan.keeper_id, merged_ids: [member.product_id], operation_ids: [member.operation_id] })
      }
      processedFolds += 1
      if (!reconciled) {
        interruption = new ProductConflictActionApplyStop('merge_history_pending',
          'A committed reviewed fold still needs its history receipt finalized.', 409)
        break
      }
    } catch (error) {
      const stop = error instanceof ProductConflictActionApplyStop
        ? error
        : new ProductConflictActionApplyStop('merge_infrastructure_interrupted', 'The reviewed merge was interrupted.', 500)
      if (processedFolds === 0 && deltaGroups.length === 0) {
        return c.json({ success: false, code: stop.code, error: stop.message }, stop.status)
      }
      interruption = stop
      break
    }
  }
  while (!interruption && deltaGroups.length + deltaRemovals.length < PRODUCT_CONFLICT_ACTION_APPLY_MAX_DELTA_GROUPS) {
    if ((deltaGroups.length + deltaRemovals.length > 0
        && Date.now() - requestStartedAt + 1_000 >= MERGE_DUPLICATES_REQUEST_BUDGET_MS)
      || counted.statementCount() + 100 > MERGE_DUPLICATES_REQUEST_STATEMENT_BUDGET) {
      interruption = new ProductConflictActionApplyStop('remove_budget_reached',
        'Committed reviewed actions were saved. Continue the same review to process the remaining removals.', 409)
      break
    }
    const operation = await db.prepare(`SELECT operation_id,actor_id,requester_id,source,request_id,review_id,action_ordinal,
      product_id,reason,state_digest,plan_digest,plan_json,status,blocker_code,error_message,pending_action_id,undo_snapshot_id,
      action_history_id,generation,response_json FROM product_remove_operations
      WHERE review_id=@review AND status='ready' ORDER BY action_ordinal LIMIT 1`)
      .get<ProductConflictActionStoredRemovalRow>({ review: review.id })
    if (!operation) break
    let plan
    try {
      plan = parseProductRemovePlan(JSON.parse(operation.plan_json))
      if (plan.product_id !== Number(operation.product_id) || plan.reason !== operation.reason
        || plan.state_digest !== operation.state_digest || await productRemovePlanDigest(plan) !== operation.plan_digest) {
        throw new Error('receipt mismatch')
      }
    } catch {
      interruption = new ProductConflictActionApplyStop('review_corrupt', 'The saved product removal plan is unreadable.', 409)
      break
    }
    try {
      if (removeTier === 'review') {
        await db.batch(productRemoveReviewQueueStatements({ operation, plan, user }))
        const pending = await db.prepare('SELECT pending_action_id FROM product_remove_operations WHERE operation_id=@operation')
          .get<{ pending_action_id: number | null }>({ operation: operation.operation_id })
        await announceQueuedProductRemoval(c.env, user, Number(operation.product_id))
        deltaRemovals.push({ action_ordinal: Number(operation.action_ordinal), product_id: Number(operation.product_id),
          status: 'approval_pending', pending_action_id: pending?.pending_action_id ?? null, undo_availability: 'unavailable', generation: 0 })
      } else {
        const transitionStamp = new Date().toISOString()
        await executeStockTransaction(db, productRemoveApplyStatements({ plan, operationId: operation.operation_id, source: 'conflict_review',
          requestId: operation.request_id, reviewId: review.id, actionOrdinal: Number(operation.action_ordinal), user,
          transitionStamp, planDigest: operation.plan_digest, receiptActorId: operation.actor_id, requesterId: operation.requester_id }), 'retry')
        const applied = await db.prepare(`SELECT action_history_id,generation FROM product_remove_operations
          WHERE operation_id=@operation AND status='undo_ready'`).get<{ action_history_id: number | null; generation: number }>({ operation: operation.operation_id })
        if (!applied?.action_history_id) throw new Error('product_remove_history_missing')
        deltaRemovals.push({ action_ordinal: Number(operation.action_ordinal), product_id: Number(operation.product_id),
          status: 'undo_ready', action_history_id: applied.action_history_id, undo_availability: 'ready', generation: Number(applied.generation) })
      }
    } catch (error) {
      const stockError = productStockGuardError(error)
      if (stockError) {
        interruption = new ProductConflictActionApplyStop(stockError.code, stockError.message, 409)
        break
      }
      interruption = new ProductConflictActionApplyStop(/malformed JSON|product_remove_.*guard|constraint/i.test(String(error))
        ? 'review_state_conflict' : 'remove_failed', 'The reviewed product removal could not be applied.',
      /malformed JSON|product_remove_.*guard|constraint/i.test(String(error)) ? 409 : 500)
      break
    }
  }
  review = await readProductConflictActionReview(db, user.id, review.id) || review
  const counts = await productConflictActionApplyCounts(db, review.id)
  const reversed = counts.reversed_groups > 0 || counts.reversed_folds > 0 || counts.reversed_removals > 0
  if (deltaGroups.length === 0 && deltaRemovals.length === 0 && reversed) {
    return c.json({ success: false, code: 'review_reversed',
      error: 'A reviewed group was reversed. Redo it or start a new review before continuing.' }, 409)
  }
  const complete = !reversed && counts.pending_groups === 0 && counts.partial_groups === 0
    && counts.history_pending_groups === 0 && counts.pending_folds === 0
    && counts.pending_removals === 0 && counts.approval_pending_removals === 0
  const continuationRequired = !reversed && (counts.pending_groups > 0 || counts.partial_groups > 0
    || counts.history_pending_groups > 0 || counts.pending_folds > 0 || counts.pending_removals > 0)
  const approvalRequired = counts.approval_pending_removals > 0
  if (complete) interruption = null
  if (!complete && !interruption && (deltaGroups.length >= PRODUCT_CONFLICT_ACTION_APPLY_MAX_DELTA_GROUPS
    || processedFolds >= PRODUCT_CONFLICT_ACTION_APPLY_MAX_FOLDS)) {
    interruption = new ProductConflictActionApplyStop('merge_budget_reached',
      'Committed reviewed folds were saved. Continue the same review to process the remaining folds.', 409)
  }
  if (deltaGroups.length === 0 && deltaRemovals.length === 0 && !complete && !approvalRequired) {
    if (interruption) {
      return c.json({ success: false, code: interruption.code, error: interruption.message }, interruption.status)
    }
    return c.json({ success: false, code: 'review_state_conflict', error: 'No resumable reviewed group is available.' }, 409)
  }
  if (complete && review.status !== 'completed') {
    await db.prepare(`UPDATE product_conflict_action_reviews SET status='completed',updated_at=CURRENT_TIMESTAMP
      WHERE id=@review AND actor_id=@actor AND manifest_digest=@manifest AND status IN ('finalized','running','interrupted')`)
      .run({ review: review.id, actor: user.id, manifest: review.manifest_digest })
    review = await readProductConflictActionReview(db, user.id, review.id) || { ...review, status: 'completed' }
  }
  if (processedFolds > 0 || deltaRemovals.some((row) => row.status === 'undo_ready')) {
    await bumpVersion(c.env, 'products') // awaited: the duplicates review re-reads the cached list right after this response
    c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update' }))
    c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'update' }))
  }
  return c.json({ success: true, manifest_version: 1, resolution_version: 2, review_id: review.id,
    manifest_digest: review.manifest_digest, status: review.status, continuation_required: continuationRequired,
    approval_required: approvalRequired,
    counts: { requested_actions: Number(review.requested_action_count), requested_groups: Number(review.requested_group_count),
      requested_removals: Number(review.requested_removal_count), total_members: Number(review.total_member_count), ...counts },
    groups: deltaGroups, removals: deltaRemovals,
    ...(interruption ? { interruption_code: interruption.code, interruption_message: interruption.message } : {}) })
}

registerProductMergeGroupRedo(async (ctx) => {
  const group = await ctx.db.prepare(`SELECT ordinal,group_key,source_group_keys_json,member_ids_json,status,state_digest,detail_json,
    resolution_json,final_plan_json,operation_id,action_history_id,reversal_generation
    FROM product_conflict_action_groups WHERE review_id=@review AND ordinal=@ordinal AND group_key=@groupKey`)
    .get<ProductConflictActionStoredGroupRow>({ review: ctx.reviewId, ordinal: ctx.groupOrdinal, groupKey: ctx.groupKey })
  if (!group) throw new Error('merge_group_plan_unavailable')
  const plan = strictProductConflictActionFinalPlan(group, ctx.reviewId)
  const fold = plan.fold_members.find((candidate) => Number(candidate.member_id) === Number(ctx.reversal.dupId))
  if (!fold || fold.operation_id !== ctx.operationId || Number(ctx.reversal.keeperId) !== Number(plan.keeper_id)) {
    throw new Error('merge_group_plan_conflict')
  }
  // One read serves the fold and the preflight below: the keeper, this child's member and every later child's member (their source money too).
  const wanted = [...new Set([Number(plan.keeper_id), Number(fold.member_id), ...ctx.redoDupIds])]
  const products = await ctx.db.prepare(`SELECT id,name,image_path,cost_price_usd,cost_price_khr,selling_price_usd,selling_price_khr,wholesale_price_usd,wholesale_price_khr
    FROM products WHERE id IN (SELECT value FROM json_each(@ids))`)
    .all<{ id: number; name: string | null; image_path: string | null } & Record<string, unknown>>({ ids: JSON.stringify(wanted) })
  const keeper = products.find((row) => Number(row.id) === Number(plan.keeper_id))
  const duplicate = products.find((row) => Number(row.id) === Number(fold.member_id))
  if (!keeper || !duplicate) throw new Error('merge_group_product_unavailable')
  const changed = () => new UndoConflictError('This group merge changed after it was undone, so it can no longer be redone safely. Nothing was changed.', UNDO_RECORD_CHANGED_CODE)
  // Preflight. A group redo commits ONE child per request, so a later child whose source no longer matches (the fold refuses it) would leave the group
  // half redone, with Undo closed and Apply refused. Before the first child commits, check the keeper and every later child's member with the compare
  // the fold itself uses (reviewedRedoMoneyMatches: exact, but a cost accepts 0313's rounding) and refuse the whole redo, nothing written. Later requests
  // check what is still to fold.
  for (const id of wanted) {
    if (id === Number(plan.keeper_id) && ctx.childOrdinal > 0) continue // the resumed keeper is matched by the fold against its earlier folds
    const row = products.find((candidate) => Number(candidate.id) === id)
    if (!row || !reviewedRedoMoneyMatches(plan.cluster_plan, row)) throw changed()
  }
  const branches = await ctx.db.prepare('SELECT id,name FROM branches').all<{ id: number; name: string }>()
  try {
    await foldDuplicateProductInto(ctx.env, ctx.db, ctx.user, keeper, duplicate,
      new Map(branches.map((row) => [Number(row.id), row.name])), 'reviewed product conflict group redo',
      ctx.reversal.stockDisposition || 'merge', resolveProductMergeClusterPlanEconomics(plan.cluster_plan), {
        operationId: ctx.operationId, bulkClusterPlan: plan.cluster_plan, resumedCluster: ctx.childOrdinal > 0,
        reviewedPlan: plan, reviewedRedo: true, reviewedCatalogBefore: ctx.reversal.keeperCatalogBefore,
        preStatements:ctx.graphGuards, groupGraphReversals:ctx.graphReversals, groupCompletionStatements: ctx.completionStatements,
        snapshotContext: { review_id: ctx.reviewId, group_key: ctx.groupKey, authority: plan.authority },
      })
  } catch (error) {
    // The fold's own plain-Error refusals would reach the client as HTTP 500 with a raw code; a replay refusal is a coded 409 the client translates.
    if (/merge_cluster_plan_conflict|merge_identity_conflict/.test(String(error))) throw changed()
    throw error
  }
})

app.get('/possible-duplicates/merge-batch/reviews/:reviewId', async (c) => {
  const user = c.get('user')
  const mergeTier = getActionTier(user, 'products', 'merge_duplicates')
  const removeTier = getActionTier(user, 'products', 'delete')
  const cursor = productConflictActionCursor(c.req.query('cursor'))
  const limit = productConflictActionPageLimit(c.req.query('limit'))
  if (cursor == null || limit == null) return c.json({ success: false, code: 'invalid_page', error: 'cursor and limit are invalid.' }, 400)
  const db = getDb(c.env)
  const review = await readProductConflictActionReview(db, user.id, c.req.param('reviewId'))
  if (!review) return c.json({ success: false, code: 'review_not_found', error: 'Conflict review not found.' }, 404)
  if ((Number(review.requested_group_count) > 0 && mergeTier !== 'full')
    || (Number(review.requested_removal_count) > 0 && removeTier === 'none')) {
    return c.json({ success: false, code: 'permission_denied', error: 'You do not have permission to read this review.' }, 403)
  }
  if (productConflictActionReviewExpired(review)) {
    await expireProductConflictActionReview(db, review, c.env)
    return c.json({ success: false, code: 'review_expired', error: 'This conflict review expired. Start a new review.' }, 410)
  }
  return c.json(await productConflictActionReviewResponse(db, review, cursor, limit))
})

// Executes one reviewed manifest as independent, atomic pair transactions.
// The durable run/case rows make lost responses and manual continuation
// reconcilable without inferring success from today's product state.
app.post('/possible-duplicates/merge-batch', async (c) => {
  const startedAt = Date.now()
  const user = c.get('user')
  const raw = await c.req.json().catch(() => null)
  if (isProductConflictActionApplyRequest(raw)) {
    return applyProductConflictActionReview(c, raw, user)
  }
  if (isProductConflictActionPreviewRequest(raw)) {
    return c.json({ success: false, code: 'phase_not_available', error: 'Resolution-v2 apply is not available in this review phase.' }, 409)
  }
  if (getActionTier(user, 'products', 'merge_duplicates') !== 'full') {
    return c.json({ success: false, code: 'permission_denied', error: 'You do not have permission to perform this action' }, 403)
  }
  let request
  try { request = parseProductConflictApplyRequest(raw) }
  catch (error) {
    const validation = error instanceof ProductConflictMergeValidationError ? error : new ProductConflictMergeValidationError('The selected merge request is invalid.')
    return c.json({ success: false, code: validation.code, error: validation.message }, 400)
  }
  // One answer for every pair whose stock is written off; which of them hold stock is checked below.
  const writeOff = request.cases.some((item) => item.stock === 'write_off') ? await checkMergeWriteOff(getDb(c.env), user, 1, request) : null
  if (writeOff?.refusal) return c.json({ success: false, ...writeOff.refusal.body }, writeOff.refusal.status)

  const counted = createCountedProductMergeDb(getDb(c.env))
  const db = counted.db
  const requestJson = canonicalProductConflictJson(request)
  const requestDigest = await productConflictSha256(request)
  let run = await db.prepare(`SELECT * FROM product_conflict_merge_runs WHERE actor_id=@actorId AND request_id=@requestId`)
    .get<SelectedConflictRunRow>({ actorId: user.id, requestId: request.client_request_id })
  if (run && run.request_digest !== requestDigest) {
    return c.json({ success: false, code: 'idempotency_conflict', error: 'client_request_id was already used with a different selected merge manifest or stock choice.' }, 409)
  }

  if (request.cases.some((item) => item.stock === 'write_off') && getActionTier(user, 'inventory', 'adjust') !== 'full') {
    return c.json({ success: false, code: MERGE_REMOVE_STOCK_CODE, error: MERGE_REMOVE_STOCK_MESSAGE }, 403)
  }
  const canChangeImages = getActionTier(user, 'products', 'image') === 'full'
  if (!run) {
    const previewCases = request.cases.map((item): ProductConflictPreviewCase => {
      const parsed = parseProductConflictCaseKey(item.case_key)!
      return { case_key: item.case_key, cluster_type: parsed.cluster_type, cluster_value: parsed.cluster_value, product_ids: [item.keep_id, item.merge_id] }
    })
    const preflight = await prepareSelectedConflictApplyPreflightCases(db, previewCases, canChangeImages)
    const refusals: Array<{ caseKey: string; keeperId: number | null; mergedId: number | null; code: string; error: string }> = preflight.skipped.map((item) => ({
      caseKey: item.case_key,
      keeperId: request.cases[item.ordinal]?.keep_id ?? null,
      mergedId: request.cases[item.ordinal]?.merge_id ?? null,
      code: item.code,
      error: item.message,
    }))
    for (const prepared of preflight.prepared) {
      const supplied = request.cases[prepared.ordinal]
      let code: string | null = null
      let error = ''
      if (!supplied || supplied.keep_id !== prepared.keeper.id || supplied.merge_id !== prepared.discarded.id
        || supplied.state_digest !== prepared.stateDigest) {
        code = 'merge_state_conflict'; error = 'This selected pair changed after preview. Refresh the combined review before merging.'
      } else if (prepared.needsStockChoice && supplied.stock == null) {
        code = 'stock_choice_required'; error = 'Choose whether the discarded product stock moves or is written off.'
      } else if (!prepared.needsStockChoice && supplied.stock != null) {
        code = 'stock_choice_not_applicable'; error = 'This unstocked pair must send a null stock choice.'
      } else if (prepared.imageChanges && !canChangeImages) {
        code = 'image_permission_required'; error = 'This merge changes product images and requires full image permission.'
      } else {
        const selectedChoice = supplied.stock ?? 'merge'
        if (prepared.statementEstimate[selectedChoice] > 100) {
          code = 'merge_case_exceeds_safe_limit'; error = 'This product has too many linked rows for one safe merge case.'
        }
      }
      if (code) refusals.push({ caseKey: prepared.caseKey, keeperId: prepared.keeper.id, mergedId: prepared.discarded.id, code, error })
    }
    const authoritativeManifestDigest = await selectedConflictManifestDigest(preflight.prepared)
    if (authoritativeManifestDigest !== request.manifest_digest && !refusals.some((item) => item.code === 'merge_state_conflict')) {
      refusals.push({ caseKey: '', keeperId: null, mergedId: null, code: 'merge_state_conflict', error: 'The reviewed manifest digest is stale or reordered.' })
    }
    if (refusals.length) {
      const imageDenied = refusals.some((item) => item.code === 'image_permission_required')
      const stockMissing = refusals.some((item) => item.code === 'stock_choice_required' || item.code === 'stock_choice_not_applicable')
      return c.json({ success: false, code: imageDenied ? 'image_permission_required' : stockMissing ? 'stock_choice_required' : 'merge_state_conflict', error: refusals[0].error, refusals }, imageDenied ? 403 : stockMissing ? 400 : 409)
    }
    const runId = crypto.randomUUID()
    const insertStatements: Array<{ sql: string; params?: Record<string, unknown> }> = preflight.prepared.flatMap((item) => item.stateGuards)
    insertStatements.push({
      sql: `INSERT INTO product_conflict_merge_runs
        (id,actor_id,request_id,request_digest,manifest_version,manifest_digest,request_json,status,result_json)
        VALUES(@id,@actorId,@requestId,@requestDigest,@manifestVersion,@manifestDigest,@requestJson,'planned',NULL)`,
      params: {
        id: runId, actorId: user.id, requestId: request.client_request_id, requestDigest,
        manifestVersion: request.manifest_version, manifestDigest: request.manifest_digest, requestJson,
      },
    })
    for (const item of preflight.prepared) {
      const supplied = request.cases[item.ordinal]
      insertStatements.push({
        sql: `INSERT INTO product_conflict_merge_run_cases
          (run_id,ordinal,case_key,keeper_product_id,merged_product_id,expected_state_digest,stock_choice,operation_id,status)
          VALUES(@runId,@ordinal,@caseKey,@keeperId,@mergedId,@stateDigest,@stockChoice,@operationId,'planned')`,
        params: {
          runId, ordinal: item.ordinal, caseKey: item.caseKey, keeperId: item.keeper.id, mergedId: item.discarded.id,
          stateDigest: item.stateDigest, stockChoice: supplied.stock, operationId: productConflictOperationId(runId, item.ordinal),
        },
      })
    }
    try { await db.batch(insertStatements) }
    catch (error) {
      if (/malformed JSON|selected_conflict_state_guard/i.test(String(error))) {
        return c.json({ success: false, code: 'merge_state_conflict', error: 'A selected product changed during final confirmation. Refresh the combined review; nothing was merged and no receipt was created.' }, 409)
      }
      // A concurrent exact retry can win the unique actor/request insert.
      run = await db.prepare(`SELECT * FROM product_conflict_merge_runs WHERE actor_id=@actorId AND request_id=@requestId`)
        .get<SelectedConflictRunRow>({ actorId: user.id, requestId: request.client_request_id })
      if (!run || run.request_digest !== requestDigest) throw error
    }
    if (!run) run = await db.prepare('SELECT * FROM product_conflict_merge_runs WHERE id=@id').get<SelectedConflictRunRow>({ id: runId })
  }
  if (!run) throw new Error('The selected conflict merge receipt could not be created.')

  let madeProgress = false
  let interruptionCode: 'merge_budget_reached' | 'merge_infrastructure_interrupted' | 'merge_history_pending' | 'merge_history_unavailable' | 'merge_state_conflict' | null = null
  let rows = await db.prepare('SELECT * FROM product_conflict_merge_run_cases WHERE run_id=@runId ORDER BY ordinal')
    .all<SelectedConflictRunCaseRow>({ runId: run.id })

  // Complete a prior fold's pending fingerprint before any new pair. A retry
  // never re-enters the fold for committed/history_pending rows.
  for (const item of rows) {
    if (item.status !== 'committed' && item.status !== 'history_pending' && item.status !== 'undo_ready') continue
    const reconciled = await reconcileSelectedConflictHistory(c.env, db, item)
    if (reconciled.undoAvailability === 'unavailable') interruptionCode = 'merge_history_unavailable'
    else if (reconciled.undoAvailability === 'pending' && interruptionCode !== 'merge_history_unavailable') interruptionCode = 'merge_history_pending'
  }

  if (!interruptionCode) {
    rows = await db.prepare('SELECT * FROM product_conflict_merge_run_cases WHERE run_id=@runId ORDER BY ordinal')
      .all<SelectedConflictRunCaseRow>({ runId: run.id })
    const planned = rows.filter((item) => item.status === 'planned')
    for (const item of planned) {
      if (interruptionCode) break
      const finalizationReserve = PRODUCT_MERGE_READ_BATCH_MAX_STATEMENTS + 6
      const responseReserve = rows.length + 3
      const preparationReserve = 130
      if (Date.now() - startedAt + 1_500 >= MERGE_DUPLICATES_REQUEST_BUDGET_MS
        || counted.statementCount() + preparationReserve + 100 + finalizationReserve + responseReserve > MERGE_DUPLICATES_REQUEST_STATEMENT_BUDGET) {
        interruptionCode = 'merge_budget_reached'
        break
      }
      const parsed = parseProductConflictCaseKey(item.case_key)!
      const previewCase: ProductConflictPreviewCase = {
        case_key: item.case_key,
        cluster_type: parsed.cluster_type,
        cluster_value: parsed.cluster_value,
        product_ids: [item.keeper_product_id, item.merged_product_id],
      }
      const selectedChoice: 'merge' | 'write_off' = item.stock_choice ?? 'merge'
      let prepared: SelectedConflictPreparedCase | undefined
      try {
        const current = await prepareSelectedConflictCases(db, [previewCase], canChangeImages, [selectedChoice])
        if (current.skipped.length) {
          const skipped = current.skipped[0]
          await db.prepare(`UPDATE product_conflict_merge_run_cases SET status='refused',refusal_code=@code,error=@error,updated_at=CURRENT_TIMESTAMP
            WHERE run_id=@runId AND ordinal=@ordinal AND status='planned'`)
            .run({ code: skipped.code, error: skipped.message, runId: run.id, ordinal: item.ordinal })
          interruptionCode = 'merge_state_conflict'
          break
        }
        prepared = current.prepared[0]
      } catch (error) {
        if (isProductMergeInfrastructureError(error)) { interruptionCode = 'merge_infrastructure_interrupted'; break }
        throw error
      }
      if (!prepared || prepared.keeper.id !== item.keeper_product_id || prepared.discarded.id !== item.merged_product_id
        || prepared.stateDigest !== item.expected_state_digest) {
        await db.prepare(`UPDATE product_conflict_merge_run_cases SET status='refused',refusal_code='merge_state_conflict',
          error='This pair changed after confirmation. Refresh before resuming.',updated_at=CURRENT_TIMESTAMP
          WHERE run_id=@runId AND ordinal=@ordinal AND status='planned'`)
          .run({ runId: run.id, ordinal: item.ordinal })
        interruptionCode = 'merge_state_conflict'
        break
      }
      const estimate = prepared.statementEstimate[selectedChoice]
      // The fold's post-commit history finalizer can consume up to the shared
      // 80-statement fingerprint read ceiling plus its two lookups and three
      // finalize statements. Reserve that work, the branch lookup, receipt
      // status update, and bounded final response reconciliation before the
      // pair starts so the request cannot cross the 700-statement ceiling.
      if (Date.now() - startedAt + 1_500 >= MERGE_DUPLICATES_REQUEST_BUDGET_MS
        || counted.statementCount() + estimate + finalizationReserve + responseReserve > MERGE_DUPLICATES_REQUEST_STATEMENT_BUDGET) {
        interruptionCode = 'merge_budget_reached'
        break
      }
      const receiptStatements = [
        {
          sql: `UPDATE product_conflict_merge_run_cases SET status='committed',updated_at=CURRENT_TIMESTAMP
                WHERE run_id=@runId AND ordinal=@ordinal AND status='planned'
                  AND operation_id=@operationId AND expected_state_digest=@stateDigest`,
          params: { runId: run.id, ordinal: item.ordinal, operationId: item.operation_id, stateDigest: item.expected_state_digest },
        },
        {
          sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM product_conflict_merge_run_cases
                  WHERE run_id=@runId AND ordinal=@ordinal AND status='committed' AND operation_id=@operationId)
                AND changes()=1
                THEN 1 ELSE json_extract('', '$') END AS selected_conflict_receipt_guard`,
          params: { runId: run.id, ordinal: item.ordinal, operationId: item.operation_id },
        },
      ]
      try {
        const result = await foldDuplicateProductInto(
          c.env, db, user,
          { id: prepared.keeper.id, name: prepared.keeper.name },
          { id: prepared.discarded.id, name: prepared.discarded.name, image_path: prepared.discarded.image_path },
          new Map((await db.prepare('SELECT id,name FROM branches').all<{ id: number; name: string }>({})).map((branch) => [Number(branch.id), String(branch.name)])),
          'selected conflict review',
          selectedChoice,
          undefined,
          {
            operationId: item.operation_id,
            costAuthorityVersion: 3,
            preStatements: prepared.stateGuards,
            additionalStatements: receiptStatements,
            auditContext: {
              selectedConflictRunId: run.id,
              selectedConflictRequestId: run.request_id,
              selectedConflictManifestDigest: run.manifest_digest,
              selectedConflictCaseKey: item.case_key,
              selectedConflictOrdinal: item.ordinal,
              selectedConflictReviewedBefore: prepared.before,
              selectedConflictProjectedAfter: prepared.afterByStockChoice[selectedChoice],
            },
            snapshotContext: {
              runId: run.id, requestId: run.request_id, manifestDigest: run.manifest_digest,
              caseKey: item.case_key, ordinal: item.ordinal, stateDigest: item.expected_state_digest,
              reviewedBefore: prepared.before,
              projectedAfter: prepared.afterByStockChoice[selectedChoice],
            },
            preparedSnapshot: prepared.snapshot,
            preparedDependentLotSnapshots: prepared.dependentLots,
          },
          undefined,
          selectedChoice === 'write_off' ? writeOff?.removal : undefined,
        )
        madeProgress = true
        await db.prepare(`UPDATE product_conflict_merge_run_cases SET status=@status,action_history_id=@historyId,updated_at=CURRENT_TIMESTAMP
          WHERE run_id=@runId AND ordinal=@ordinal AND status='committed'`)
          .run({ status: result.undoReady ? 'undo_ready' : 'history_pending', historyId: result.actionHistoryId, runId: run.id, ordinal: item.ordinal })
        if (!result.undoReady) { interruptionCode = 'merge_history_pending'; break }
      } catch (error) {
        if (isProductMergeInfrastructureError(error)) {
          interruptionCode = 'merge_infrastructure_interrupted'
          break
        }
        const conflict = /merge_state_conflict|merge_identity_conflict|merge_conflict_retry|selected_conflict.*guard|malformed JSON/i.test(String(error))
        const stockError = productStockGuardError(error)
        const exceeds = MERGE_BUDGET_ERROR.test(String(error))
        await db.prepare(`UPDATE product_conflict_merge_run_cases SET status='refused',refusal_code=@code,error=@error,updated_at=CURRENT_TIMESTAMP
          WHERE run_id=@runId AND ordinal=@ordinal AND status='planned'`)
          .run({
            code: stockError ? stockError.code : conflict ? 'merge_state_conflict' : exceeds ? 'merge_case_exceeds_safe_limit' : 'merge_failed',
            error: stockError ? stockError.message : conflict ? 'This pair changed during execution and remains unchanged.' : exceeds ? 'This pair exceeds the safe atomic limit and remains unchanged.' : String(error),
            runId: run.id, ordinal: item.ordinal,
          })
        interruptionCode = conflict ? 'merge_state_conflict' : null
        break
      }
    }
  }

  rows = await db.prepare('SELECT * FROM product_conflict_merge_run_cases WHERE run_id=@runId ORDER BY ordinal')
    .all<SelectedConflictRunCaseRow>({ runId: run.id })
  const committed = rows.filter((item) => item.status === 'committed' || item.status === 'history_pending' || item.status === 'undo_ready')
  const refusals = rows.filter((item) => item.status === 'refused').map((item) => ({
    caseKey: item.case_key,
    keeperId: item.keeper_product_id,
    mergedId: item.merged_product_id,
    code: item.refusal_code || 'merge_failed',
    error: item.error || 'This selected pair was refused.',
  }))
  const pending = rows.filter((item) => item.status === 'planned')
  const undoByOperation = new Map<string, Awaited<ReturnType<typeof readSelectedConflictUndoAvailability>>>()
  for (const item of committed) undoByOperation.set(item.operation_id, await readSelectedConflictUndoAvailability(db, item))
  const undoPending = committed.filter((item) => undoByOperation.get(item.operation_id)?.availability === 'pending')
  const undoUnavailable = committed.filter((item) => undoByOperation.get(item.operation_id)?.availability === 'unavailable')
  const complete = committed.length === rows.length
  const blockedOnly = !complete && pending.length === 0 && refusals.length > 0
  const infrastructureUnknown = interruptionCode === 'merge_infrastructure_interrupted'
  const response = {
    success: true,
    complete,
    blockedOnly,
    interrupted: interruptionCode != null,
    interruptionCode,
    madeProgress,
    requestId: run.request_id,
    manifestDigest: run.manifest_digest,
    committedCases: committed.map((item) => {
      const undo = undoByOperation.get(item.operation_id) ?? { availability: 'unavailable' as const, actionHistoryId: null }
      return {
        caseKey: item.case_key,
        keptId: item.keeper_product_id,
        mergedId: item.merged_product_id,
        stockDisposition: item.stock_choice ?? 'merge',
        operationId: item.operation_id,
        actionHistoryId: undo.actionHistoryId,
        undoReady: undo.availability === 'ready',
        undoAvailability: undo.availability,
      }
    }),
    processedCaseKeys: committed.map((item) => item.case_key),
    refusals,
    pendingCaseKeys: pending.map((item) => item.case_key),
    remainingCaseCount: infrastructureUnknown ? null : rows.length - committed.length,
    maxAdditionalRequests: interruptionCode === 'merge_budget_reached' ? Math.max(1, pending.length) : infrastructureUnknown ? null : 0,
    undoPendingOperationIds: undoPending.map((item) => item.operation_id),
    undoUnavailableOperationIds: undoUnavailable.map((item) => item.operation_id),
  }
  await db.prepare(`UPDATE product_conflict_merge_runs SET status=@status,result_json=@result,updated_at=CURRENT_TIMESTAMP WHERE id=@runId`)
    .run({ status: complete && !undoPending.length ? 'completed' : interruptionCode ? 'interrupted' : 'running', result: JSON.stringify(response), runId: run.id })
  if (madeProgress) {
    await bumpVersion(c.env, 'products') // awaited: the duplicates review re-reads the cached list right after this response
    c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update' }))
    c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'update' }))
  }
  return c.json(response)
})

// GET /api/products/possible-duplicates/merge-preview?keepId=1&mergeId=2 --
// read-only: everything the operator needs to answer "keep this one" honestly.
// What the row being discarded still holds (per branch, per lot), and whether
// the merge would move the keeper's prices. Both callers -- the Conflicts review
// and the product-form collision path -- read this BEFORE opening the dialog, so
// the decision is made with the actual numbers in view rather than in the
// abstract. Writes nothing.
type ResolveProductStep = { mergeId: number; stock?: MergeStockDisposition }
type ResolveProductRequest = { requestId: string; reviewedDigest: string; steps: ResolveProductStep[] }
type ResolveProductPlan = ResolveProductRequest & {
  costDependencyVersion?: 1
  keepId: number
  cost: ProductMergeKeeperChoice['cost'] | null
  choices?: ProductResolveChoices
  rows: Record<string, unknown>[]
  fingerprints: Record<string, string>
}

async function resolveProductDigest(value: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)))
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function mergeCostReviewQuote(graphDigest: string, keeperId: number, steps: ResolveProductStep[]) {
  return { version: 1 as const, reviewed_digest: await resolveProductDigest({ domain: 'product_merge_cost_review', version: 1,
    graphDigest, keeperId, steps: steps.map(step => ({ mergeId: step.mergeId, stock: step.stock ?? 'merge' })) }) }
}

async function resolveProductFingerprint(db: ReturnType<typeof getDb>, ids: number[], guards?: AtomicMergeStatement[], currentCostEntries = false) {
  // The existing graph fingerprint also supplies transaction guards for stock,
  // lots, images and links. Never expose its unredacted JSON to the browser.
  return resolveProductDigest(await mergeStateFingerprint(db, ids.map((id) => ({ keeperId: id, dupId: id, fullBatchMetadataFingerprint: true } as MergeReversal)), guards, { currentCostEntries }))
}

async function readResolveProductGroup(db: ReturnType<typeof getDb>, ids: number[], keeperId: number) {
  const sorted = [...new Set(ids)].sort((a, b) => a - b)
  // One consistent seven-query read for the whole group. Derive every pending
  // suffix in memory rather than rereading the graph once per future fold.
  const serialized = await mergeStateFingerprint(db, sorted.map((id) => ({ keeperId: id, dupId: id, fullBatchMetadataFingerprint: true } as MergeReversal)), undefined, { currentCostEntries: true })
  const graph = JSON.parse(serialized) as Record<string, Array<Record<string, unknown>>>
  const rows = graph.products
  const subset = (ids: number[]) => {
    const members = new Set(ids)
    const batches = graph.batches.filter((row) => members.has(Number(row.variant_product_id)))
    const batchIds = new Set(batches.map((row) => Number(row.id)))
    return {
      ...graph,
      currentCostEntries: graph.currentCostEntries.filter((row) => members.has(Number(row.product_id))),
      products: graph.products.filter((row) => members.has(Number(row.id))),
      batches,
      batchStock: graph.batchStock.filter((row) => batchIds.has(Number(row.batch_id))),
      ...Object.fromEntries(['branchStock', 'movementHeads', 'productImages', 'stockSessions'].map((key) => [key, graph[key].filter((row) => members.has(Number(row.product_id)))])),
    }
  }
  const fingerprints: Record<string, string> = {}
  fingerprints[sorted.join(',')] = await resolveProductDigest(serialized)
  const merged = sorted.filter((id) => id !== keeperId)
  for (let index = 1; index < merged.length; index += 1) {
    const remaining = merged.slice(index)
    fingerprints[remaining.join(',')] = await resolveProductDigest(JSON.stringify(subset(remaining)))
  }
  // lotRule: a review read before the rule about which received dates join is not applied under the new one; it asks for a new look.
  return { rows, fingerprints, graph: graph as unknown as MergeCostPreviewGraph, reviewedDigest: await resolveProductDigest({ rows, fingerprints, lotRule: 2 }) }
}

app.post('/resolve/cost-preview', async (c) => {
  const bodyRejection = await admitRequestBody(c, PRODUCT_CONFLICT_ACTION_PREVIEW_BODY_BYTES)
  if (bodyRejection) return bodyRejection
  const user = c.get('user')
  if (getActionTier(user, 'products', 'merge_duplicates') !== 'full') return c.json({ code: 'access_denied' }, 403)
  if (!canViewAcquisitionCosts(user)) return c.json({ code: 'product_cost_view_required' }, 403)
  const body = await c.req.json().catch(() => null) as { keepId?: number; reviewedDigest?: string; steps?: MergeCostStep[] } | null
  if (!body || !Number.isSafeInteger(body.keepId) || Number(body.keepId) <= 0 || typeof body.reviewedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(body.reviewedDigest)
    || !Array.isArray(body.steps) || body.steps.length < 1 || body.steps.length > 11
    || body.steps.some((step, index) => !step || !Number.isSafeInteger(step.mergeId) || step.mergeId <= 0 || step.mergeId === body.keepId || !['merge','write_off'].includes(step.stock)
      || (index > 0 && step.mergeId <= body.steps![index - 1].mergeId))) return c.json({ code: 'invalid_resolve_plan' }, 400)
  if (getPlanLimits(c.env).d1QueriesPerInvocation < 100) return c.json({ success: true, blocked: { code: 'resolve_plan_budget' } })
  const keepId = body.keepId!, steps = body.steps, db = getDb(c.env)
  const group = await readResolveProductGroup(db, [keepId, ...steps.map(step => step.mergeId)], keepId)
  if (group.reviewedDigest !== body.reviewedDigest) return c.json({ code: 'merge_state_conflict' }, 409)
  try {
    const [costAuthority] = await previewMergeCosts(db, group.graph, [{ keepId, steps }])
    return c.json({ success: true, reviewedDigest: group.reviewedDigest, keepId, steps, costAuthority,
      costReview: await mergeCostReviewQuote(group.reviewedDigest, keepId, steps) })
  } catch (error) {
    if (error instanceof MergeCostPreviewUnavailableError) return c.json({ success: true, blocked: { code: error.code } })
    throw error
  }
})

app.get('/possible-duplicates/merge-preview', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'merge_duplicates') !== 'full') {
    return c.json({ success: false, error: 'You do not have permission to perform this action' }, 403)
  }
  const keepId = Number(c.req.query('keepId'))
  const mergeId = Number(c.req.query('mergeId'))
  if (!Number.isInteger(keepId) || keepId <= 0 || !Number.isInteger(mergeId) || mergeId <= 0 || keepId === mergeId) {
    return c.json({ success: false, error: 'keepId and mergeId (two different product ids) are required' }, 400)
  }
  const db = getDb(c.env)
  const keepMode = ['1', 'true'].includes(String(c.req.query('keep') || ''))
  if (keepMode && getPlanLimits(c.env).d1QueriesPerInvocation < 100) return c.json({ success: true, blocked: { code: 'resolve_plan_budget' } })
  const groupIds = [...new Set([keepId, mergeId, ...String(c.req.query('groupIds') || '').split(',').map(Number)])]
    .filter((id) => Number.isSafeInteger(id) && id > 0)
  if (keepMode && groupIds.length > 12) return c.json({ code: 'resolve_group_too_large', error: 'Resolve at most 12 products at a time.' }, 400)
  const beforeReview = await readResolveProductGroup(db, keepMode ? groupIds : [keepId, mergeId], keepId)
  // Only the newest merge into a product can be undone, so this one closes the Undo of earlierMerges. Read with the branches:
  // the preview's number of queries stays what it was.
  const branchRows = await db.prepare(`SELECT id, name, (SELECT COUNT(*) FROM undo_snapshots WHERE kind IN ('product.merge', @child)
    AND status = 'applied' AND json_extract(payload_json, '$.keeperId') = @keepId) AS earlierMerges FROM branches`)
    .all<{ id: number; name: string; earlierMerges: number }>({ child: PRODUCT_MERGE_GROUP_CHILD_KIND, keepId })
  const branchNameById = new Map<number, string>(branchRows.map((b) => [b.id, b.name]))
  const [stockImpact, pricing, identity, closingSessions] = await Promise.all([
    readMergeStockImpact(db, mergeId, branchNameById),
    readMergePricingChange(db, keepId, mergeId),
    readMergeIdentityDiff(db, keepId, mergeId),
    readOpenStockSessions(db, [keepId, mergeId]),
  ])
  const numericIssue = mergeNumericRefusal(identity)
  // keep=1: the Resolve grid's Keep merge (N1/N3). A name or barcode
  // difference is not a block when the pair is one current system-detected
  // cluster; a pair the system did not list together is. The grid also reads
  // the kept product's own stock per branch (its Before) and, with groupIds,
  // the cost the rule gives the whole group (its default Final cost).
  let inCluster = false
  let keeperStock: MergeStockImpact | null = null
  let groupCost: { cost_price_usd: number | null; cost_price_khr: number | null } | null = null
  let resolveGroup: Awaited<ReturnType<typeof readResolveProductGroup>> | null = null
  if (keepMode) {
    const [clusters, keeperImpact, groupRows] = await Promise.all([
      findPossiblySameProductClusters(db),
      readMergeStockImpact(db, keepId, branchNameById),
      (() => {
        const { sql, params } = buildInClause('g', groupIds)
        return db.prepare(`SELECT id, ${MERGE_COST_FIELDS.join(', ')} FROM products WHERE id IN (${sql}) AND is_active = 1`).all<Record<string, unknown>>(params)
      })(),
    ])
    inCluster = Boolean(productIdsInOneCluster(clusters, [keepId, mergeId]))
    keeperStock = keeperImpact
    const economics = resolveProductMergeEconomics(groupRows)
    groupCost = {
      cost_price_usd: costOrNull(economics.merged.cost_price_usd),
      cost_price_khr: costOrNull(economics.merged.cost_price_khr),
    }
    resolveGroup = await readResolveProductGroup(db, groupIds, keepId)
    if (resolveGroup.reviewedDigest !== beforeReview?.reviewedDigest) {
      return c.json({ code: 'merge_state_conflict', error: 'These products changed while the preview was loading. Reload and review again.' }, 409)
    }
  }
  const reviewed = resolveGroup ?? await readResolveProductGroup(db, [keepId, mergeId], keepId)
  if (reviewed.reviewedDigest !== beforeReview.reviewedDigest) return c.json({ code: 'merge_state_conflict' }, 409)
  const previewSteps: MergeCostStep[] = (keepMode ? groupIds : [keepId, mergeId]).filter(id => id !== keepId).sort((a,b) => a-b)
    .map(mergeId => ({ mergeId, stock: c.req.query('stock') === 'write_off' ? 'write_off' : 'merge' }))
  let costAuthority
  if (canViewAcquisitionCosts(user) && getPlanLimits(c.env).d1QueriesPerInvocation >= 100) {
    try { [costAuthority] = await previewMergeCosts(db, reviewed.graph, [{ keepId, steps: previewSteps }]) }
    catch (error) { if (!(error instanceof MergeCostPreviewUnavailableError)) throw error }
  }
  return c.json({
    success: true,
    ...(costAuthority ? { costAuthority } : {}),
    ...(canViewAcquisitionCosts(user) && getPlanLimits(c.env).d1QueriesPerInvocation >= 100
      ? { costReview: await mergeCostReviewQuote(reviewed.reviewedDigest, keepId, previewSteps) }
      : canViewAcquisitionCosts(user) ? { costAuthorityUnavailable: { code:'resolve_plan_budget' } } : {}),
    reviewedDigest: reviewed.reviewedDigest,
    keepId,
    mergeId,
    stockImpact,
    needsStockChoice: mergeStockImpactNeedsChoice(stockImpact),
    mayRemoveStock: getActionTier(user, 'inventory', 'adjust') === 'full',
    pricing,
    // Merging closes these stock-in sessions' Undo; said before the reviewer confirms.
    closesStockSessions: closingSessions.map((session) => session.operationId),
    closesMergeUndo: Number(branchRows[0]?.earlierMerges || 0),
    // The gate the client has always read and the server has never sent.
    identity,
    ...(keepMode ? {
      cluster: inCluster, keeperStock, groupCost, groupProducts: resolveGroup?.rows, reviewedDigest: resolveGroup?.reviewedDigest,
      choicesSupported: true,
    } : {}),
    // Read-only warnings, so the reviewer learns BEFORE choosing a keeper that
    // this pair cannot be merged yet, instead of after pressing Apply.
    blocked: keepMode && !inCluster
      ? { code: 'product_merge_not_duplicates' }
      : !identity.same && !keepMode
      ? { code: 'incompatible_product_identity' }
      : numericIssue
        ? { code: 'invalid_merge_numeric', field: numericIssue.field, rowId: numericIssue.rowId }
        : null,
  })
})

app.post('/possible-duplicates/merge', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'merge_duplicates') !== 'full') {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const body = await c.req.json().catch(() => ({})) as { keepId?: unknown; mergeId?: unknown; stock?: unknown; keep?: unknown; cost_price_usd?: unknown; cost_price_khr?: unknown; resolve?: ResolveProductRequest; choices?: unknown; cost_review?: unknown; removal_kind?: unknown; reason?: unknown }
  const keepId = Number(body.keepId)
  const mergeId = Number(body.mergeId)
  // The operator's answer for the discarded row's stock. Anything other than
  // the two words is treated as "no answer given", never as a default.
  const stockChoice: MergeStockDisposition | null =
    body.stock === 'merge' ? 'merge' : body.stock === 'write_off' ? 'write_off' : null
  const removesStock = stockChoice === 'write_off' || (Array.isArray(body.resolve?.steps) && body.resolve.steps.some((step) => step?.stock === 'write_off'))
  if (removesStock && getActionTier(user, 'inventory', 'adjust') !== 'full') {
    return c.json({ success: false, code: MERGE_REMOVE_STOCK_CODE, error: MERGE_REMOVE_STOCK_MESSAGE }, 403)
  }
  if (!Number.isSafeInteger(keepId) || keepId <= 0 || !Number.isSafeInteger(mergeId) || mergeId <= 0 || keepId === mergeId) {
    return c.json({ error: 'keepId and mergeId (two different ids) are required' }, 400)
  }
  // keep:true is the Resolve grid's Keep merge (owner N1/N3/N4, 23 Sep 2026):
  // the kept product's name and barcode stay, a name or barcode difference is
  // never a refusal, and a chosen cost replaces the averaged one. Only for a
  // pair the system itself listed together (checked below), and a chosen cost
  // needs an administrator (canEditAcquisitionCosts), the same rule the
  // product form's cost field enforces.
  const keepMode = body.keep === true
  // The existing pair kernel already exceeds Free's 50-query ceiling.
  // Refuse the new flow before writing, not after a fold has committed.
  if (keepMode && getPlanLimits(c.env).d1QueriesPerInvocation < 100) {
    return c.json({ code: 'resolve_plan_budget', error: 'Product resolving is unavailable on this deployment. No changes were saved.' }, 409)
  }
  let chosenCost: ProductMergeKeeperChoice['cost'] | undefined
  if (body.cost_price_usd !== undefined || body.cost_price_khr !== undefined) {
    if (!keepMode) return c.json({ success: false, code: 'invalid_merge_cost', error: 'A chosen cost is only accepted by the Resolve merge.' }, 400)
    if (!canEditAcquisitionCosts(user)) {
      return c.json({ success: false, code: 'cost_permission_required', error: 'Changing the cost needs Edit product costs.' }, 403)
    }
    const chosenMoney = (value: unknown): number | null => {
      if (value === null) return null
      if ((typeof value !== 'number' && typeof value !== 'string') || Number(value) < 0) throw new Error('invalid_merge_cost')
      return roundMoney4(value)
    }
    try {
      chosenCost = { cost_price_usd: chosenMoney(body.cost_price_usd),
        ...(body.cost_price_khr !== undefined ? { cost_price_khr: chosenMoney(body.cost_price_khr) } : {}) }
    } catch {
      return c.json({ success: false, code: 'invalid_merge_cost', error: 'The cost must be a number of zero or more, or unknown.' }, 400)
    }
  }
  // A typed Final value is a product edit; the Edit product switch decides it, as on PUT.
  if (resolveChoicesTypeValues(body) && getActionTier(user, 'products', 'edit') !== 'full') {
    return c.json({ success: false, code: RESOLVE_EDIT_PERMISSION_CODE, error: 'Typing a value in Resolve needs the permission to edit products. Pick a value from one of the products instead.' }, 403)
  }
  const db = getDb(c.env)
  const resolve = body.resolve
  // Choices are Final values taken from the frozen reviewed rows, so they
  // exist only with a Resolve plan.
  if (body.choices !== undefined && (!keepMode || resolve === undefined)) {
    return c.json({ success: false, code: INVALID_RESOLVE_CHOICES_CODE, error: 'Field choices need a reviewed Resolve plan.' }, 400)
  }
  let choices: ProductResolveChoices = {}
  const resolveGuards: AtomicMergeStatement[] = []
  let resolvePlan: ResolveProductPlan | undefined
  let resolveReplay = false
  if (Object.hasOwn(body, 'cost_review')) {
    const review = body.cost_review as { version?: unknown; reviewed_digest?: unknown } | null
    if (!review || typeof review !== 'object' || Array.isArray(review) || Object.keys(review).some(key => !['version','reviewed_digest'].includes(key)) || review.version !== 1 || typeof review.reviewed_digest !== 'string'
      || !/^[a-f0-9]{64}$/.test(review.reviewed_digest)) return c.json({ code: 'invalid_resolve_plan' }, 400)
    if (getPlanLimits(c.env).d1QueriesPerInvocation < 100) return c.json({code:'resolve_plan_budget'},409)
    if (resolve !== undefined) {
      if (!resolve || typeof resolve.reviewedDigest !== 'string' || !Array.isArray(resolve.steps)
        || resolve.steps.some(step => !step || !Number.isSafeInteger(step.mergeId) || (step.stock !== undefined && !['merge','write_off'].includes(step.stock)))) return c.json({ code: 'invalid_resolve_plan' }, 400)
      if ((await mergeCostReviewQuote(resolve.reviewedDigest, keepId, resolve.steps)).reviewed_digest !== review.reviewed_digest) return c.json({ code: 'merge_state_conflict' }, 409)
    } else {
      const current = await readResolveProductGroup(db, [keepId, mergeId], keepId)
      if ((await mergeCostReviewQuote(current.reviewedDigest, keepId, [{ mergeId, stock: stockChoice ?? 'merge' }])).reviewed_digest !== review.reviewed_digest) return c.json({ code: 'merge_state_conflict' }, 409)
      if (await resolveProductFingerprint(db, [keepId, mergeId], resolveGuards, true) !== current.fingerprints[[keepId, mergeId].sort((a,b)=>a-b).join(',')]) {
        return c.json({ code: 'merge_state_conflict' }, 409)
      }
    }
  }
  if (resolve !== undefined) {
    if (!keepMode || !resolve || typeof resolve.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(resolve.requestId)
      || typeof resolve.reviewedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(resolve.reviewedDigest)
      || !Array.isArray(resolve.steps) || resolve.steps.length < 1 || resolve.steps.length > 11
      || resolve.steps.some((step) => !step || !Number.isSafeInteger(step.mergeId) || step.mergeId <= 0 || step.mergeId === keepId || (step.stock !== undefined && !['merge', 'write_off'].includes(step.stock)))
      || new Set(resolve.steps.map((step) => step.mergeId)).size !== resolve.steps.length
      || resolve.steps.some((step, index) => index > 0 && step.mergeId < resolve.steps[index - 1].mergeId)
      || !resolve.steps.some((step) => step.mergeId === mergeId && (step.stock ?? null) === stockChoice)) {
      return c.json({ code: 'invalid_resolve_plan', error: 'Invalid product resolve plan.' }, 400)
    }
    if (body.choices !== undefined) {
      const parsedChoices = parseProductResolveChoices(body, [keepId, ...resolve.steps.map((step) => step.mergeId)])
      if (!parsedChoices.ok) return c.json({ success: false, code: parsedChoices.code, error: parsedChoices.error }, 400)
      choices = parsedChoices.choices
    }
    const receipts = await db.prepare(`SELECT details FROM audit_logs WHERE action='merge_duplicate' AND entity='product'
      AND user_id=@actor AND json_valid(details) AND json_extract(details,'$.resolvePlan.requestId')=@requestId ORDER BY id`)
      .all<{ details: string }>({ actor: user?.id ?? null, requestId: resolve.requestId })
    const previous = receipts.map((row) => JSON.parse(row.details) as { resolvePlan: ResolveProductPlan; operationId: string; resolvedMergeId: number })
    const semantic = (plan: Pick<ResolveProductPlan, 'keepId' | 'steps' | 'reviewedDigest' | 'cost' | 'choices'>) => JSON.stringify([plan.keepId, plan.steps, plan.reviewedDigest, plan.cost, plan.choices ?? {}])
    const requested = { keepId, steps: resolve.steps, reviewedDigest: resolve.reviewedDigest, cost: chosenCost ?? null, choices }
    if (previous.length) {
      resolvePlan = previous[0].resolvePlan
      if (semantic(resolvePlan) !== semantic(requested)) return c.json({ code: 'resolve_request_conflict', error: 'This resolve request already has different choices.' }, 409)
      resolveReplay = previous.some((receipt) => receipt.resolvedMergeId === mergeId)
      if (!resolveReplay) {
        if (resolve.steps[previous.length]?.mergeId !== mergeId) return c.json({ code: 'resolve_request_conflict', error: 'Resolve steps must be applied in order.' }, 409)
        const latest = previous[previous.length - 1]
        const saved = await db.prepare(`SELECT id,status,payload_json FROM undo_snapshots WHERE kind='product.merge' AND created_by_id=@actor
          AND json_extract(payload_json,'$.operationId')=@operationId ORDER BY id DESC LIMIT 1`)
          .get<{ id: number; status: string; payload_json: string }>({ actor: user?.id ?? null, operationId: latest.operationId })
        const reversal = saved ? JSON.parse(saved.payload_json) as MergeReversal & { fingerprintPending?: boolean } : null
        if (resolvePlan.costDependencyVersion === 1 && saved && reversal) {
          try { resolveGuards.push(await mergeCostContinuationGuard(db, reversal, saved.id, saved.payload_json)) }
          catch { return c.json({ code: 'merge_state_conflict', error: 'The previous merge changed. Refresh before continuing.' }, 409) }
        }
        if (!reversal || saved?.status !== 'applied' || reversal.fingerprintPending
          || !await mergeStateFingerprintMatches(db, [reversal], String(reversal.mergedStateFingerprint), resolveGuards)) {
          return c.json({ code: 'merge_state_conflict', error: 'The previous merge changed. Refresh before continuing.' }, 409)
        }
      }
    } else {
      if (resolve.steps[0].mergeId !== mergeId) return c.json({ code: 'resolve_request_conflict', error: 'Resolve steps must be applied in order.' }, 409)
      resolveGuards.push({
        sql: `SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM audit_logs WHERE action='merge_duplicate' AND entity='product'
          AND user_id=@actor AND json_valid(details) AND json_extract(details,'$.resolvePlan.requestId')=@requestId)
          THEN 1 ELSE json_extract('', '$') END AS resolve_request_guard`,
        params: { actor: user?.id ?? null, requestId: resolve.requestId },
      })
      const ids = [keepId, ...resolve.steps.map((step) => step.mergeId)]
      const current = await readResolveProductGroup(db, ids, keepId)
      if (current.reviewedDigest !== resolve.reviewedDigest) return c.json({ code: 'merge_state_conflict', error: 'These products changed after review.' }, 409)
      if (!productIdsInOneCluster(await findPossiblySameProductClusters(db), ids)) return c.json({ code: 'product_merge_not_duplicates', error: 'These products are not a current duplicate group.' }, 409)
      resolvePlan = { ...resolve, ...requested, costDependencyVersion: 1, rows: current.rows, fingerprints: current.fingerprints }
    }
    if (!resolveReplay) {
      const remaining = resolve.steps.slice(previous.length).map((step) => step.mergeId)
      const checked = (previous.length ? remaining : [keepId, ...remaining]).sort((a, b) => a - b)
      if (await resolveProductFingerprint(db, checked, resolveGuards, resolvePlan.costDependencyVersion === 1) !== resolvePlan.fingerprints[checked.join(',')]) {
        return c.json({ code: 'merge_state_conflict', error: 'These products changed after review.' }, 409)
      }
    }
  }
  const [keeper, dup] = await Promise.all([
    db.prepare('SELECT id, name, image_path, is_active, COALESCE(is_group, 0) AS is_group FROM products WHERE id = @id')
      .get<{ id: number; name: string | null; image_path: string | null; is_active: number; is_group: number }>({ id: keepId }),
    db.prepare('SELECT id, name, image_path, is_active, COALESCE(is_group, 0) AS is_group FROM products WHERE id = @id')
      .get<{ id: number; name: string | null; image_path: string | null; is_active: number; is_group: number }>({ id: mergeId }),
  ])
  if (!keeper || !dup) return c.json({ error: 'Both products must exist' }, 404)
  if (resolveReplay) {
    if (!keeper.is_active || dup.is_active) return c.json({ code: 'merge_state_conflict', error: 'This merge was reversed or changed. Refresh before continuing.' }, 409)
    const row = await db.prepare('SELECT id,name,barcode,selling_price_usd,cost_price_usd,cost_price_khr FROM products WHERE id=@id').get<Record<string, unknown>>({ id: keepId })
    const stock = await readMergeStockImpact(db, keepId, new Map((await db.prepare('SELECT id,name FROM branches').all<{ id: number; name: string }>()).map((branch) => [branch.id, branch.name])))
    const merged = await db.prepare('SELECT barcode FROM products WHERE id=@id').get<{ barcode: string | null }>({ id: mergeId })
    return c.json({ success: true, replayed: true, keptId: keepId, mergedId: mergeId, keeper: { ...row, stock_quantity: stock.totalQuantity, branch_stock: stock.branches, absorbed_barcodes: absorbedBarcodes(row?.barcode, merged) } })
  }
  if (chosenCost) return c.json({ success: false, code: 'invalid_merge_cost', error: 'Merge cost follows recorded stock. Keep the existing value when no recorded cost is available and review it afterward.' }, 400)
  if (!keeper.is_active || !dup.is_active) return c.json({ code: 'product_merge_inactive', error: 'Both products must be active — one of them was already merged or deleted' }, 409)
  let choiceFields: ResolveChoiceValues | undefined
  if (resolvePlan?.choices && Object.keys(resolvePlan.choices).length) {
    try {
      choiceFields = resolveChoiceValues(resolvePlan.choices, resolvePlan.rows)
    } catch (error) {
      if (error instanceof ProductResolveChoiceError) return c.json({ success: false, code: error.code, error: error.message }, 400)
      throw error
    }
  }
  if (keeper.is_group || dup.is_group) return c.json({ error: 'Group rows cannot be merged — merge the variant products instead' }, 400)

  const branchRows = await db.prepare('SELECT id, name FROM branches').all<{ id: number; name: string }>({})
  const branchNameById = new Map<number, string>(branchRows.map((b) => [b.id, b.name]))

  if (keepMode && !resolvePlan && !productIdsInOneCluster(await findPossiblySameProductClusters(db), [keeper.id, dup.id])) {
    return c.json({
      success: false,
      code: 'product_merge_not_duplicates',
      error: 'These products are not a current duplicate group. Refresh the Duplicates list and try again.',
    }, 409)
  }

  // THE GUARD. The row being discarded still holds stock and the caller did not
  // say what to do with it -> refuse, describe what is there, and write nothing.
  // Merging it onto the keeper and writing it off are both defensible and they
  // give opposite inventory answers, so the server must not pick one; an
  // unstocked row needs no answer and proceeds as before.
  const stockImpact = await readMergeStockImpact(db, dup.id, branchNameById)
  const identity = await readMergeIdentityDiff(db, keeper.id, dup.id)
  if (!identity.same && !keepMode) {
    return c.json({
      success: false,
      code: 'incompatible_product_identity',
      error: 'These products do not have the same normalized name and barcode, so they cannot be merged.',
      identity,
    }, 409)
  }
  const numericIssue = mergeNumericRefusal(identity)
  if (numericIssue) {
    return c.json({
      success: false,
      code: 'invalid_merge_numeric',
      error: productMergeNumericError(identity.numericIssues),
      identity,
      numericIssue,
    }, 409)
  }
  if (!stockChoice && mergeStockImpactNeedsChoice(stockImpact)) {
    return c.json({
      success: false,
      code: 'stock_choice_required',
      error: `"${dup.name}" still holds ${stockImpact.totalQuantity} in stock. Choose whether that stock moves onto the product you are keeping or is written off before this merge can run.`,
      stockImpact,
      // The 400 refusal carries the same identity read the preview would have,
      // so the dialog the client is about to open is not blind to it.
      identity,
    }, 400)
  }
  const writeOff = stockChoice === 'write_off' ? await checkMergeWriteOff(db, user, stockImpact.branches.reduce((sum, branch) => sum + Math.max(0, branch.quantity), 0), body) : null
  if (writeOff?.refusal) return c.json({ success: false, ...writeOff.refusal.body }, writeOff.refusal.status)
  if (getActionTier(user, 'products', 'image') !== 'full' && (await productMergeChangesImages(
    db,
    [{ keeper, discarded: dup }],
  ) || (choiceFields && 'image_path' in choiceFields && String(choiceFields.image_path || '') !== String(keeper.image_path || '')))) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }

  let stats: Awaited<ReturnType<typeof foldDuplicateProductInto>>
  const operationId = crypto.randomUUID()
  try {
    stats = await foldDuplicateProductInto(
      c.env, db, user,
      { id: keeper.id, name: keeper.name },
      { id: dup.id, name: dup.name, image_path: dup.image_path },
      branchNameById,
      keepMode ? 'resolve grid keep merge' : 'possible-duplicates review merge',
      stockChoice ?? 'merge',
      undefined,
      { operationId, costAuthorityVersion: 3, preStatements: resolveGuards,
        ...(resolvePlan ? { costFallback: {
          usd: costOrNull(resolvePlan.rows.find(row => Number(row.id) === keepId)?.cost_price_usd),
          khr: costOrNull(resolvePlan.rows.find(row => Number(row.id) === keepId)?.cost_price_khr),
        }, auditContext: { resolvePlan, operationId, resolvedMergeId: mergeId } } : {}) },
      keepMode ? { follows: true, requiresProductEdit: resolveChoicesTypeValues({ choices }), ...(chosenCost ? { cost: chosenCost } : {}), ...(resolvePlan ? { economics: resolveProductMergeEconomics(resolvePlan.rows) } : {}), ...(choiceFields ? { fields: choiceFields } : {}) } : undefined,
      writeOff?.removal,
    )
  } catch (error) {
    if (stockTransactionRefusal(error)) throw error
    if (/merge_state_conflict|merge_identity_conflict/.test(String(error))) {
      return c.json({ success: false, code: 'merge_state_conflict', error: 'One of these products changed while the merge was being prepared. Refresh and try again.' }, 409)
    }
    if (isMergePriceEditError(error)) return c.json({ success: false, code: MERGE_PRICE_EDIT_CODE, error: MERGE_PRICE_EDIT_MESSAGE }, 403)
    const refusal = mergeFoldRefusal(error)
    if (refusal) return c.json({ success: false, ...refusal }, 409)
    if (/merge_numeric_invalid:/.test(String(error))) {
      return c.json({ success: false, code: 'invalid_merge_numeric', error: String(error).replace(/^Error:\s*merge_numeric_invalid:/, '') }, 409)
    }
    // The fold's one atomic batch rolled back, so nothing was written; a
    // raw 500 would make the browser report an unknown outcome. If the history
    // row exists the batch did commit, and only then is this rethrown.
    let applied: unknown = true
    try { applied = await db.prepare(MERGE_APPLIED_PROBE_SQL).get<{ applied: number }>({ operationId }) } catch { applied = true }
    if (applied) {
      await bumpVersion(c.env, 'products')
      throw error
    }
    const errorId = crypto.randomUUID()
    console.error(describeMergeFailure({ method: c.req.method, path: c.req.path, status: 409, productIds: [keeper.id, dup.id], error, errorId }))
    return c.json(mergeFailedBody(errorId), 409)
  }

  await bumpVersion(c.env, 'products') // awaited: the duplicates review re-reads the cached list right after this response
  c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'update' }))
  c.executionCtx.waitUntil(broadcast(c.env, 'inventory', { action: 'update' }))
  const { reversal: _reversal, reparentedSaleItemIds: _si, reparentedMovementIds: _mi, ...publicStats } = stats
  // The Resolve grid shows the server's After: the kept product as stored now
  // (cost fields are projected away for a user without cost view).
  let after: Record<string, unknown> | null = null
  if (keepMode) {
    const [row, merged, stockAfter] = await Promise.all([
      db.prepare('SELECT id, name, barcode, selling_price_usd, cost_price_usd, cost_price_khr FROM products WHERE id = @id').get<Record<string, unknown>>({ id: keeper.id }),
      db.prepare('SELECT barcode FROM products WHERE id = @id').get<{ barcode: string | null }>({ id: dup.id }),
      readMergeStockImpact(db, keeper.id, branchNameById),
    ])
    after = row ? {
      ...row,
      stock_quantity: stockAfter.totalQuantity,
      branch_stock: stockAfter.branches,
      absorbed_barcodes: absorbedBarcodes(row.barcode, merged),
    } : null
  }
  return c.json({
    success: true,
    keptId: keeper.id,
    mergedId: dup.id,
    stockDisposition: stockChoice ?? 'merge',
    stockImpact,
    ...(keepMode ? { keeper: after } : {}),
    ...publicStats,
  })
})

// GET /api/products/zero-quantity-candidates -- read-only scan for the
// "delete products that have been at 0 stock for a while" cleanup feature
// (see progress.md part 91's full spec for the design constraints this
// follows). Never deletes anything by itself -- this is the "multiple
// sources agree, and it's been long enough" candidate list the review
// modal shows before any confirmation.
//
// "Multiple sources, all true": a product only qualifies if its
// denormalized `products.stock_quantity` cache AND a live
// `SUM(branch_stock.quantity)` both agree the real total is 0 -- reading
// only the cache (which could be stale if some code path forgot to
// recompute it) would trust a single, potentially-wrong source; this is
// the same "cache vs. source of truth" pair the merge endpoint's own
// post-merge recompute exists to keep in sync, checked here instead of
// blindly trusted.
//
// Age-at-zero: there's no dedicated "became 0 at this timestamp" column
// anywhere in the schema. The most recent `inventory_movements` row for a
// product (across all its branches) is the last time its stock changed at
// all -- since the live check above already confirms current stock is 0
// and no movement has happened since that row, that row's `created_at` IS
// the moment stock became (or last became) 0, without needing to store a
// resulting-quantity snapshot per movement. A product with zero movement
// history ever (imported at 0, never sold/adjusted/received) has no such
// row to check -- falls back to `products.created_at` and is flagged
// `neverStocked: true` so the review UI can show "never had stock" rather
// than implying a false "went out of stock" history.
/** Whole days since a product's stock last moved, or since it was made; null when neither stamp can be read. */
function zeroStockAgeDays(since: string | null | undefined, now: number): number | null {
  const at = since ? new Date(since).getTime() : NaN
  return Number.isFinite(at) ? Math.max(0, Math.floor((now - at) / 86400000)) : null
}

app.get('/zero-quantity-candidates', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'zero_qty_cleanup') !== 'full') {
    return c.json({ success: false, error: 'You do not have permission to perform this action' }, 403)
  }
  const db = getDb(c.env)

  const requestedThreshold = Number.parseInt(c.req.query('thresholdDays') || '', 10)
  let thresholdDays = Number.isFinite(requestedThreshold) && requestedThreshold >= 0 ? requestedThreshold : null
  if (thresholdDays === null) {
    const settingRow = await db.prepare(`SELECT value FROM settings WHERE key = 'product_zero_qty_delete_threshold_days'`).get<{ value: string }>()
    const stored = Number.parseInt(settingRow?.value || '', 10)
    thresholdDays = Number.isFinite(stored) && stored >= 0 ? stored : DEFAULT_ZERO_QTY_THRESHOLD_DAYS
  }

  // Cache vs. live-sum agreement, computed in one query rather than N --
  // LEFT JOIN so a product with zero branch_stock rows at all (never
  // stocked anywhere) still comes through with liveQuantity = 0 via
  // COALESCE, same "no rows present" case the merge endpoint's branch-
  // stock logic already has to account for.
  const rows = await db
    .prepare(`
      SELECT
        p.id, p.name, p.barcode, p.sku, p.created_at,
        p.stock_quantity AS cachedQuantity,
        COALESCE(SUM(bs.quantity), 0) AS liveQuantity,
        COUNT(bs.id) AS branchStockRowCount,
        (SELECT MAX(created_at) FROM inventory_movements im WHERE im.product_id = p.id) AS lastMovementAt
      FROM products p
      LEFT JOIN branch_stock bs ON bs.product_id = p.id
      WHERE p.is_active = 1 AND COALESCE(p.is_group, 0) = 0 AND COALESCE(p.stock_quantity, 0) = 0
      GROUP BY p.id
      HAVING ${ZERO_QUANTITY_NO_STOCK_HAVING_SQL}
    `)
    .all<{
      id: number
      name: string | null
      barcode: string | null
      sku: string | null
      created_at: string | null
      cachedQuantity: number
      liveQuantity: number
      branchStockRowCount: number
      lastMovementAt: string | null
    }>({})

  const now = Date.now()
  const candidates = rows
    .map((row) => {
      const neverStocked = Number(row.branchStockRowCount) === 0
      const zeroSince = row.lastMovementAt || row.created_at
      const ageDays = zeroStockAgeDays(zeroSince, now)
      return {
        id: row.id,
        name: row.name,
        barcode: row.barcode,
        sku: row.sku,
        neverStocked,
        zeroSince: zeroSince || null,
        ageDays,
        meetsThreshold: ageDays !== null && ageDays >= thresholdDays,
      }
    })
    // A product whose zero-since timestamp can't be determined at all
    // (shouldn't happen -- created_at is NOT NULL with a default -- but
    // defensive rather than crashing the route on a genuinely malformed
    // row) is excluded from the candidate list entirely rather than
    // silently treated as infinitely old.
    .filter((candidate) => candidate.ageDays !== null)

  const eligible = candidates.filter((candidate) => candidate.meetsThreshold)
  eligible.sort((a, b) => (b.ageDays || 0) - (a.ageDays || 0))

  return c.json({
    success: true,
    thresholdDays,
    checkedCount: rows.length,
    totalCandidates: eligible.length,
    candidates: eligible,
  })
})

// POST /api/products/zero-quantity-delete -- the confirm step for the
// candidate list above. Per explicit user instruction (part 91) this must
// ALWAYS require a person to review and confirm a specific id list first
// -- there is deliberately no "just delete everything past the threshold"
// variant of this endpoint, and no scheduled/automatic version anywhere
// in this codebase.
//
// Re-verifies every id server-side against the exact same "both sources
// agree on 0" rule the GET above uses, rather than trusting the id list
// the client sends -- the review list could be stale by the time someone
// confirms it (a sale return, a manual adjustment, another merge) the same
// class of staleness gap the merge-duplicates preview (part 96) already
// calls out as a known, accepted limitation of any read-then-confirm flow
// without a locking primitive. An id that no longer qualifies is skipped
// with a reason instead of force-deleted.
app.post('/zero-quantity-delete', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'zero_qty_cleanup') !== 'full') {
    return c.json({ success: false, error: 'You do not have permission to perform this action' }, 403)
  }
  const db = getDb(c.env)
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const rawIds = Array.isArray(body.ids) ? body.ids : []
  const ids = [...new Set(rawIds.map((id) => Number.parseInt(String(id), 10)).filter((id) => Number.isFinite(id) && id > 0))]
  if (!ids.length) {
    return c.json({ success: false, error: 'No product ids provided' }, 400)
  }

  // `ids` comes straight from the request body and is deliberately
  // unbounded (the zero-quantity sweep selects thousands at a time).
  // GROUP BY p.id keeps each row's aggregate whole within its chunk.
  const rows = await selectInChunks(ids, 0, (chunk) => {
    const { sql, params } = buildInClause('id', chunk)
    return db
      .prepare(`
        SELECT p.id, p.name, p.stock_quantity AS cachedQuantity, COALESCE(SUM(bs.quantity), 0) AS liveQuantity,
          ${productHasStockSql()} AS hasStock, p.created_at,
          (SELECT MAX(created_at) FROM inventory_movements im WHERE im.product_id = p.id) AS lastMovementAt
        FROM products p
        LEFT JOIN branch_stock bs ON bs.product_id = p.id
        WHERE p.id IN (${sql}) AND p.is_active = 1
        GROUP BY p.id
      `)
      .all<{ id: number; name: string | null; cachedQuantity: number; liveQuantity: number; hasStock: number; created_at: string | null; lastMovementAt: string | null }>(params)
  })
  const rowById = new Map(rows.map((row) => [row.id, row]))
  const onOpenSale = new Set(await openSaleProductIds(db, rows.map((row) => Number(row.id))))
  // The days the person listed with: a product that moved since is left for a new list.
  const listedDays = Number.isSafeInteger(body.thresholdDays) && Number(body.thresholdDays) >= 0 ? Number(body.thresholdDays) : null

  const deletedIds: number[] = []
  const skipped: Array<{ id: number; reason: string }> = []
  const statements: Array<{ sql: string; params?: Record<string, unknown> }> = []

  for (const id of ids) {
    const row = rowById.get(id)
    if (!row) {
      skipped.push({ id, reason: 'not_found_or_already_inactive' })
      continue
    }
    if (Number(row.hasStock) !== 0) {
      skipped.push({ id, reason: 'product_has_stock' })
      continue
    }
    if (onOpenSale.has(id)) {
      skipped.push({ id, reason: PRODUCT_IN_OPEN_SALE_CODE })
      continue
    }
    if (listedDays !== null) {
      const age = zeroStockAgeDays(row.lastMovementAt || row.created_at, Date.now())
      if (age === null || age < listedDays) {
        skipped.push({ id, reason: 'too_recent' })
        continue
      }
    }
    statements.push({
      sql: 'UPDATE products SET is_active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = @id AND is_active = 1',
      params: { id },
    }, buildAuditStatement(user?.id ?? null, actorSnapshot(user), 'zero_quantity_delete', 'product', String(id), { productName: row.name ?? null }, undefined, { onlyAfterChange: true }))
    deletedIds.push(id)
  }

  if (statements.length) {
    const record = removalHistoryStatement(CLEANUP_REMOVAL_APPLIER, 'Removed products with no stock', { sql: 'SELECT id FROM products WHERE is_active = 1 AND id IN (SELECT value FROM json_each(@removalIds))', params: { removalIds: JSON.stringify(deletedIds) } },
      { id: user?.id ?? null, name: actorSnapshot(user) })
    try { await executeStockTransaction(db, [productStockGuardStatement(deletedIds), record, ...statements], 'retry') } catch (error) {
      const stockError = productStockGuardError(error)
      if (stockError) return c.json({ success: false, code: stockError.code, error: stockError.message }, 409)
      throw error
    }
    await bumpVersion(c.env, 'products')
    c.executionCtx.waitUntil(broadcast(c.env, 'products', { action: 'delete' }))
  }

  return c.json({ success: true, deletedCount: deletedIds.length, deletedIds, skipped })
})

app.post('/bulk-import', (c) => c.json({ success: true, imported: 0, skipped: 0, message: 'Use Import Jobs for Cloudflare bulk imports.' }))

// POST /api/products/lookups/replace -- was a total no-op stub
// (`c.json({ success: true })`, no DB touched at all). This is the endpoint
// behind "Manage Brands/Categories/Units" -> rename/merge/delete: the
// frontend (ManageBrandsModal.tsx etc, via replaceProductLookupValues())
// showed a success toast and the modal would optimistically update, but no
// product row was ever actually changed, so the rename silently reverted
// the moment the list reloaded from the server. Ported from
// backend/src/routes/products.ts's handler, same SQL shape (bulk
// case-insensitive value swap on the products table), now on D1.
function normalizeLookupKey(value: unknown): string {
  return (normalizeCatalogText(value) || '').toLowerCase()
}

app.post('/lookups/replace', async (c) => {
  const user = c.get('user')
  if (getActionTier(user, 'products', 'manage_lookups') !== 'full') {
    return c.json({ success: false, error: 'No permission', code: 'forbidden', permission: 'products' }, 403)
  }
  const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>
  const type = String(body.type || '').trim().toLowerCase()
  const field = ({ brand: 'brand', category: 'category', unit: 'unit', supplier: 'supplier' } as Record<string, string>)[type]
  if (!field) return c.json({ success: false, error: 'Invalid lookup type' }, 400)
  // Renaming, merging or clearing a supplier rewrites products.supplier on every matching product: a supplier change.
  if (type === 'supplier' && (!canViewSupplier(user) || getActionTier(user, 'products', 'supplier') === 'none')) {
    return c.json({ success: false, ...PRODUCT_SUPPLIER_REFUSAL }, 403)
  }

  const rawFrom = Array.isArray(body.from) ? body.from : [body.from]
  const sourceEntries: string[] = []
  const fromLookups: string[] = []
  const seen = new Set<string>()
  for (const value of rawFrom) {
    const normalized = normalizeCatalogText(value)
    if (!normalized) continue
    sourceEntries.push(normalized)
    const lookup = normalizeLookupKey(normalized)
    if (!lookup || seen.has(lookup)) continue
    seen.add(lookup)
    fromLookups.push(lookup)
  }
  if (!fromLookups.length) return c.json({ success: false, error: 'At least one source value is required' }, 400)

  const normalizedTarget = normalizeCatalogText(body.to, { preserveNull: true })
  if (normalizedTarget && hasSuspiciousCatalogText(normalizedTarget)) {
    return c.json({ success: false, error: `Invalid ${type} replacement value` }, 400)
  }

  const db = getDb(c.env)
  let updatedCount = 0
  // Use the shared exact-value engine so category/brand secondary `||`
  // memberships move or clear together with the primary field. The old bulk
  // UPDATE touched only products.brand/category and left stale secondary
  // values behind. Values are still exact normalized equality, never LIKE.
  let actionHistoryId = 0
  const recorded = type === 'brand'
    ? await replaceBrandRecorded(db, { id: actorId(user), name: actorSnapshot(user) }, sourceEntries, normalizedTarget || null)
    : null
  if (recorded) {
    updatedCount = recorded.products
    actionHistoryId = recorded.action_history_id
  } else if (type === 'brand' || type === 'category' || type === 'unit') {
    const changed = await buildLiveLookupMutationPlan(db, type, sourceEntries, normalizedTarget || null, new Date().toISOString())
    const statements = [...changed.statements]
    if (type === 'brand') {
      const library = await buildBrandLibraryMutationPlan(db, sourceEntries, normalizedTarget || null)
      statements.push(...library.statements)
    }
    if (statements.length) await db.batch(statements)
    updatedCount = changed.products
  } else {
    // Suppliers are stable-ID contact records and can legitimately share a
    // display name, so they intentionally do not use the normalized lookup
    // constraint/library plan.
    for (const source of sourceEntries) {
      if (normalizedTarget && normalizeLookupKey(source) === normalizeLookupKey(normalizedTarget)) continue
      if (normalizedTarget) {
        const changed = await applyRenameCarry(db, 'supplier', source, normalizedTarget, new Date().toISOString())
        updatedCount += changed.products
      } else {
        const changed = await removeLiveLookupValue(db, 'supplier', source, new Date().toISOString())
        updatedCount += changed.products
      }
    }
  }

  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'lookup_replace', 'product', null, {
    type,
    from: sourceEntries,
    to: normalizedTarget || null,
    updated_count: updatedCount,
  })
  await bumpVersions(c.env, type === 'brand' ? ['products', 'settings'] : ['products'])
  return c.json({ success: true, updatedCount, ...(actionHistoryId ? { action_history_id: actionHistoryId } : {}) })
})

// GET /api/products/stats -- REMOVED (was here, confirmed dead and broken;
// see CHANGES-VERIFIED.md's 2026-08-03 entry). getStockMetrics() computed
// everything from product_batches/branch_batch_stock, tables nothing in
// this app ever writes to, so it always reported 0 stock/0 value/every
// product "out of stock" regardless of real inventory -- and zero frontend
// code called this route at all (Products.tsx has no stat-tile UI). Kept
// as broken-but-unreachable code, it was a landmine for whoever wires up a
// Products stat-tile UI later and trusts the correct-looking types. If
// that UI gets built, re-add this route pointed at `products`/
// `branch_stock` instead (the same tables inventory.ts's own, correct
// `/stats` endpoint already reads).

type LookupUsageEntry = {
  type: string
  key: string
  name: string
  color: string | null
  usage_count: number
  unresolved_count: number
  sample_products: Array<{ id: number | null; name: string | null }>
}

function buildLookupUsageEntries(
  libraryRows: Array<{ name?: string; color?: string | null } | string>,
  productRows: Array<{ id: number; product_name: string | null; value: string | null }>,
  type: string,
): LookupUsageEntry[] {
  const usageMap = new Map<string, LookupUsageEntry>()
  for (const row of libraryRows) {
    const sourceName = typeof row === 'string' ? row : row?.name
    const name = normalizeCatalogText(sourceName)
    if (!name || hasSuspiciousCatalogText(name)) continue
    const key = name.toLowerCase()
    if (!usageMap.has(key)) {
      usageMap.set(key, { type, key, name, color: (typeof row === 'object' ? row.color : null) ?? null, usage_count: 0, unresolved_count: 0, sample_products: [] })
    }
  }
  for (const row of productRows) {
    const rawValue = String(row?.value || '')
    const normalizedValue = normalizeCatalogText(rawValue)
    const isSuspicious = hasSuspiciousCatalogText(rawValue)
    const key = (normalizedValue || rawValue.trim()).toLowerCase()
    if (!key) continue
    if (!usageMap.has(key)) {
      usageMap.set(key, { type, key, name: normalizedValue || rawValue.trim(), color: null, usage_count: 0, unresolved_count: 0, sample_products: [] })
    }
    const entry = usageMap.get(key)!
    entry.usage_count += 1
    if (isSuspicious) entry.unresolved_count += 1
    if (entry.sample_products.length < 3) {
      entry.sample_products.push({ id: Number(row?.id || 0) || null, name: normalizeCatalogText(row?.product_name) })
    }
  }
  return [...usageMap.values()].sort((a, b) => a.name.localeCompare(b.name))
}

// GET /api/products/lookups/usage -- ported from routes/products.ts's
// buildLookupUsageSummary(). Powers the "merge/rename brand-category-unit"
// admin screen (shows how many products reference each value before you
// bulk-rename or delete one) -- had no Cloudflare route at all before this.
app.get('/lookups/usage', async (c) => {
  // Only the Manage brands / categories / units modals read this, so it needs the same action as changing them.
  if (getActionTier(c.get('user'), 'products', 'view') !== 'full' || getActionTier(c.get('user'), 'products', 'manage_lookups') !== 'full') {
    return c.json({ success: false, error: 'No permission', code: 'forbidden', permission: 'products' }, 403)
  }
  try {
    const db = getDb(c.env)
    const productRows = await db.prepare(`SELECT id, name AS product_name, brand, category, unit FROM products WHERE is_active = 1`).all<{ id: number; product_name: string | null; brand: string | null; category: string | null; unit: string | null }>()
    const brandRows = productRows.map((r) => ({ id: r.id, product_name: r.product_name, value: r.brand }))
    const categoryRows = productRows.map((r) => ({ id: r.id, product_name: r.product_name, value: r.category }))
    const unitRows = productRows.map((r) => ({ id: r.id, product_name: r.product_name, value: r.unit }))

    const categoryLibrary = await db.prepare(`SELECT id, name, color FROM categories ORDER BY name COLLATE NOCASE ASC`).all<{ name: string; color: string | null }>()
    const unitLibrary = await db.prepare(`SELECT id, name, color FROM units ORDER BY name COLLATE NOCASE ASC`).all<{ name: string; color: string | null }>()
    const brandSetting = await db.prepare(`SELECT value FROM settings WHERE key = 'product_brand_options'`).get<{ value: string }>()
    let brandLibrary: string[] = []
    try {
      const parsed = JSON.parse(brandSetting?.value || '[]')
      if (Array.isArray(parsed)) brandLibrary = parsed.filter((v) => !hasSuspiciousCatalogText(v))
    } catch (_) {
      brandLibrary = []
    }

    const version = await getVersionWithFallback(c.env, 'products')
    return c.json({
      success: true,
      snapshotVersion: version,
      brands: buildLookupUsageEntries(brandLibrary, brandRows, 'brand'),
      categories: buildLookupUsageEntries(categoryLibrary, categoryRows, 'category'),
      units: buildLookupUsageEntries(unitLibrary, unitRows, 'unit'),
    })
  } catch (error) {
    return c.json({ success: false, error: (error as Error).message || 'Failed to load lookup usage' }, 500)
  }
})

// The Workers runtime has no `sharp` (no native image library), so this
// route can't compress on the server the way the old Docker backend did.
// The frontend now compresses/resizes images with Canvas before they're
// ever sent here (see frontend/src/utils/imageCompression.ts), targeting
// The browser normally converts/resizes product photos below ~900KB. This
// 12MB bound is a fallback for codecs/devices where Canvas cannot decode the
// selected source (notably some HEIC paths): accept the photo, enqueue the
// existing on-upload Cloudflare image normalizer, and keep the user flow
// working instead of blaming the operator for browser compression failure.
// It remains bounded to protect Worker memory/request abuse.
const MAX_PRODUCT_IMAGE_UPLOAD_BYTES = 12 * 1024 * 1024

// POST /api/products/upload-image -- ported from routes/products.ts's
// upload-image handler. Functionally the same upload files.ts's POST
// /api/files/upload already does (store to R2, insert a file_assets row);
// this is a separate route because the frontend's product-edit screen
// calls this exact path under the 'products' permission specifically,
// not the general file-manager's permission -- and had no Cloudflare
// route at all, so every product image upload from that screen 404ed.
app.post('/upload-image', async (c) => {
  const user = c.get('user')
  // Product editors must retain Full access to the specific image action.
  // A Review Required tier cannot queue a multipart/R2 write, and applying it
  // here would bypass the product review flow before any product is updated.
  // products_image_only remains a separate, deliberately image-scoped role.
  if (getActionTier(user, 'products', 'image') !== 'full' && !hasPermission(user, 'products_image_only')) {
    return c.json({ success: false, error: 'No permission', code: 'forbidden', permission: 'products' }, 403)
  }
  const rlKey = user?.id ? `user:${user.id}` : getClientIp(c.req.raw)
  const rl = await checkRateLimit(c.env, 'products:upload_image', rlKey, 30, 5 * 60 * 1000)
  if (!rl.allowed) return c.json({ success: false, error: 'Too many product image uploads. Try again shortly.' }, 429)
  const form = await c.req.formData().catch(() => null)
  const file = form?.get('image')
  if (!(file instanceof File)) return c.json({ success: false, error: 'No image uploaded' }, 400)
  if (file.size === 0) return c.json({ success: false, error: 'Uploaded file is empty' }, 400)

  const originalName = sanitizeOriginalFileName(file.name || 'image')
  const claimedMimeType = file.type || 'application/octet-stream'
  const mediaType = getMediaType(claimedMimeType, originalName)
  if (mediaType !== 'image') return c.json({ success: false, error: 'Only image files are accepted here' }, 400)

  // S-uploads (compliance audit P1-2): stored under the public uploads/
  // prefix, so the content-type and extension come from the bytes
  // (JPEG/PNG/WebP/GIF/AVIF only), never from the client's claim.
  const buffer = new Uint8Array(await file.arrayBuffer())
  let detected: DetectedUploadFormat
  try {
    detected = validateUploadedBuffer(buffer, claimedMimeType, originalName)
  } catch (error) {
    return c.json({ success: false, error: (error as Error).message }, 400)
  }
  if (!isPublicImageFormat(detected)) return c.json({ success: false, error: UNSUPPORTED_IMAGE_MESSAGE }, 400)
  const mimeType = detected.mime
  if (buffer.byteLength > MAX_PRODUCT_IMAGE_UPLOAD_BYTES) {
    return c.json({ success: false, error: 'Image could not be normalized within the upload safety limit.' }, 400)
  }

  const storedName = buildUniqueStoredName(originalName, detected.extension)
  const objectKey = `uploads/${storedName}`
  await c.env.ASSETS.put(objectKey, buffer, { httpMetadata: { contentType: mimeType } })
  // K3: same on-upload normalization every other image entry point gets.
  await enqueueImageNormalization(c.env, objectKey)
  // The browser's 320 px and 640 px WebP thumbnails ride in the same request (lib/imageVariantStore.ts):
  // best effort, never fails the upload, and a missing one falls back to the original.
  await persistClientImageVariants(c.env, storedName, form)
  const publicPath = `/uploads/${storedName}`

  const db = getDb(c.env)
  const insert = await db.prepare(`
    INSERT INTO file_assets (original_name, stored_name, public_path, mime_type, media_type, byte_size, source, created_by_id, created_by_name, optimization_status)
    VALUES (@original_name, @stored_name, @public_path, @mime_type, 'image', @byte_size, 'upload', @created_by_id, @created_by_name, 'not_applicable_no_sharp')
  `).run({ original_name: originalName, stored_name: storedName, public_path: publicPath, mime_type: mimeType, byte_size: buffer.byteLength, created_by_id: user?.id ?? null, created_by_name: actorSnapshot(user) })
  const asset = await db.prepare(`SELECT * FROM file_assets WHERE id = @id`).get({ id: insert.lastInsertRowid })

  await audit(c.env, user?.id ?? null, actorSnapshot(user), 'upload', 'product_image', insert.lastInsertRowid, { original_name: originalName })
  // No products version bump: the upload writes R2 and file_assets only. Each route that attaches the path to a product bumps for itself.

  return c.json({
    success: true,
    path: publicPath,
    public_path: publicPath,
    asset,
    processing_status: 'ready',
    media_job_id: null,
    cache_version: String(Date.now()),
  })
})

export default app
