import { executeStockTransaction, stockTransactionStatementCount, StockTransactionUnavailableError, StockTransactionOutcomeUnknownError } from './stockTransaction'
// Import job analyze/apply engine.
//
// WHAT THIS PORTS FAITHFULLY from backend/src/services/importJobs.ts:
// - CSV parsing (lib/importCsv.ts) and numeric/currency normalization
//   (lib/importNumbers.ts) -- both exact behavioral ports.
// - The overall job lifecycle: created -> analyzing -> awaiting_review ->
//   approved -> applying -> completed/failed, with cancel_requested and
//   retry support -- same phases, same columns on import_jobs.
// - Per-row error capture into import_job_errors, and the errors.csv export.
//
// WHAT THIS SIMPLIFIES (flagged in the section list, not hidden here):
// The original's per-row decision system supports barcode/SKU conflict
// resolution modes (allow_duplicate/clear_imported/fail) and name-grouped
// bulk decisions (__groups) -- roughly 700 lines of
// applyImportDecisionToRow()/getImportDecisionMap() logic. Replicating that
// exactly without misreading the original's edge cases risked silently
// wrong writes to a live products/inventory table, which is worse than a
// clearly-scoped gap. What IS implemented here: a per-row decision of
// { action: 'apply' | 'skip', field_overrides?: Record<string, unknown> }
// keyed by row number, which covers the common case (review flagged rows,
// operator decides to include/exclude/edit-then-include each one).
//
// UPDATE (this session, correcting the paragraph above -- it had gone
// stale and was actively misleading, having sent a full trace down a path
// that turned out to already be built): products import DOES have a real
import { canEditAcquisitionCosts, canViewAcquisitionCosts, isAcquisitionCostImport } from './acquisitionCostAccess'
import { COST_OUTLIER_RATIO, identityBarcodeKey, normalizeProductGroupName, productIdentitySignature, resolveMergedCostDetail, resolveMergedPricing, barcodeIdentityMatches, clusterRowsByBarcodeIdentity, rankBarcodeIdentityWinner, isRealBarcode } from './productDetailRule'
import type { MergedCostOutlier } from './productDetailRule'
import { sanitizeImportedDescription } from './productDescriptionSections'
import { planImportCountIncrease, planRemovalLotRecord, planReconcileBranchSnapshot, planReceiveBatchStock, resolveReceiptLotTarget, type ReceiptLotCandidate } from './productBatches'
import { catalogCostRecomputeStatement, COST_MIRROR_COLUMNS, costMirrorSql, typedCostEntryBeforeWriteStatement } from './catalogCostRecompute'
import { explicitCostReviewWritePlan } from './productCostReview'
import { actorId, actorSnapshot } from './actorSnapshot'
import { multiplyMoney4, roundMoney4 } from './moneyPrecision'
import { resolveMovementCostSnapshot, type MovementCostComponent, type MovementCostPair } from './movementCostSnapshot'
import { PRODUCT_HAS_STOCK_CODE, PRODUCT_HAS_STOCK_MESSAGE, productHasStockSql,
  productStockGuardStatement, productStockGuardError, assertProductStatusInput } from './productStockGuard'
import { stockReceiptGateCode, stockReceiptGateMessage, appendReceiptNotes, FREE_GOODS_REASON_NOTE } from './stockReceiptGate'
// per-row mode system now, just via a different channel than
// decisionsByRowNumber/policy_json -- BulkImportModal.tsx's review step
// bakes the reviewer's per-row choice (IMPORT_DECISION_OPTIONS) directly
// into an `_action` CSV column on the materialized re-upload
// (buildCsvForImportJob), which classifyProducts below reads straight off
// each row (see requestedRowMode) into ImportRowResult.plannedMode, and
// runImportApply branches accordingly:
//   - 'merge_stock' -- touches only quantity/batch, no field UPDATE
//   - 'override_add' -- updates fields AND adds a batch (branch_stock +=)
//   - 'override_replace' -- updates fields, no stock/batch movement
//   - 'skip_row' -- genuinely skips the row (fixed this session -- this
//     value used to fall through to the same legacy full-update path as
//     an unrecognized `_action`, silently ignoring the reviewer's Skip
//     choice; see the `requestedRowMode === 'skip_row'` check below)
//   - anything else (no `_action`, 'new', or an unrecognized value) --
//     legacy/default: full field UPDATE + branch_stock quantity REPLACE
// Still genuinely NOT implemented: 'create_variant'/'link_variant' (a row
// marked "Variant" in the review UI has no dedicated server-side branch
// and currently falls through to the same legacy default as an
// unrecognized `_action` -- a real remaining gap, distinct from the three
// modes above which are wired end to end and covered in
// scripts/test-import-engine-pure.cjs).
//
// Sales import is new best-effort design (the schema has no natural
// "one row = one order" shape without a grouping column), not a port of
// existing logic -- see buildSalesGroups() below.

import type { Env } from '../index'
import { productSupplierChanged } from './productSupplierGate'
import { productDiscountChanged } from './productDiscountGate'
import { DATE_WINDOW_REVERSED_CODE, DATE_WINDOW_REVERSED_MESSAGE, dateWindowReversed } from './productDiscountGate'
import { getDb, getImportFencedDb, isImportMaintenanceFenceError, isRetryableD1Error, type D1Compat } from './db'
import { buildAuditStatement, changedFields } from './audit'
import { REPLACE_REMOVAL_APPLIER, removalHistoryStatement } from './productBulkRemoval'
import { purgeImportIncomingFiles } from './importIncomingFiles'
import { freePlanRefusalSuffix, getPlanLimits } from './planTier'
import { chunkRowsForAttempt, dispatchImportWork } from './queueDispatch'
import { buildInClause, chunkForBinding, selectInChunks } from './sqlBinding'
import {
  parseCsvRows,
  parseDelimitedRowsWindow,
  stripBom,
  detectCsvDelimiter,
  normalizeCsvHeaders,
  hasParsedCsvRowContent,
  csvValuesToRow,
  findDuplicateHeaderKeys,
  findBlankHeaderIndexes,
  type ParsedCsvRow,
} from './importCsv'
import { exportedStockCell, isStoredAmountAsShown, parseImportCost, importCostSource, parseImportNumericValue, normalizeImportMoney, normalizeImportSellingPrice } from './importNumbers'
import { addRowDateEvidence, CONTACT_DATE_NOT_USED, dateCellAsTyped, importDateColumns, readContactDate, readImportDate, rowHasShortDate, settleDateRow, unreadableDate, type DateOrderEvidence, type DateRefusal } from './importDates'
import { addRowQuantityEvidence, importQuantityRefusal, quantityCellText, readImportQuantity, rowHasGroupedQuantity, settleQuantityRow, type QuantityEvidenceByColumn } from './importQuantities'
import { createMembershipNumberAllocator, membershipGlob } from './membershipNumber'
import {
  buildImportedContactState, CONTACT_OPTION_LIMIT, contactDisplayAddress, DELIVERY_ADDRESS_LABEL, deliveryDisplayAddress, hasContactOptionData, importedDeliveryAddress, isDeliveryAddressOption,
  normalizeContactOption, readSavedOptions, storeContactOptions, type ContactOptionMode, type ImportedContactState, type NormalizedContactOption,
} from './contactOptions'
import { collectAllContactPhones, collectContactPhones, contactDuplicateWriteGuardStatement, formatPhoneP8, normalizeContactName } from './contactDuplicates'
import { canonicalizePhone } from './phone'
import { MASKED_PHONE_MESSAGE, rowHasMaskedPhone } from './phoneWriteGuard'
import { scrubMaskedInput } from './phoneAccess'
import { bumpVersion, bumpVersions } from './cache'
import { broadcast } from '../durable-objects/broadcastHub'
import { VALID_SALE_STATUSES, RETURN_STATUSES, normalizeSaleStatus } from './salesStatus'
import { dateToBatchCode, normalizeToIsoDate, readBatchDateCell } from './batchCode'
import { normalizeSearchText, compactSearchText, foldNativeDigits } from './searchMatch'
import { getActionTier, hasPermission, isActionBlocked, type PermissionUser } from './permissions'
import type { SessionUser } from './auth'
import { sanitizeMediaPath } from './media'
import { resolveProductImagePathIdentities } from './productImagePermission'
import { classifyUnifiedStockActions, type StockActionImportResult } from './stockActionCatalog'
import { countUnifiedStockConfirmationRows, sealUnifiedStockAnalyzeConflicts } from './stockActionSeal'
import { applyUnifiedStockAdd, applyUnifiedStockSale, ensureUnifiedStockProduct, normalizedBatchLabel, readStockedLots, sheetRowAfterRefused, sheetRowDateUnknown, sheetSaleTooLong, sheetRowShort, unifiedStockReceiptRefusal, type UnifiedStockSaleLine } from './stockActionCommit'
import { parseStockAction, saleGroupKeyFor, stockActionPlanChangesStock } from './stockActionResolver'
import { findWrittenRows, leaveOutWrittenRows, leftOutSince, noteUnchangedCounts, readShownWrittenRows, withWrittenMark, writtenRowOf, type WrittenBy } from './importRowsWritten'
import { noteUnfinishedSheets, noteWrittenSheetRows, readWrittenSheetRows, sha256Hex, STOCK_SHEET_LOWER_ACTION } from './stockSheetWritten'
import { clockOfSaleDate, fromUtcClock, hasSameLines, isSameReceipt, readPresentReceipts, readSalesAtMinutes, salesLineWithOwnDate, salesLineWithoutReceipt, salesNumberOnTwoDates, salesReceiptDiffers, salesReceiptPresent, salesSalePresent } from './salesImportPresent'
import { applyHistoricalSaleImport, MAX_HISTORICAL_SALE_LINES, planHistoricalSaleReceiptNumbers } from './salesImportCommit'
import { getUnifiedStockMode, stockSheetRaisesPrice, type UnifiedStockResolvedRow } from './stockActionImport'
import { branchCanSell, branchRole } from './branchRoles'
import { businessToday, localDateOf } from './businessDateWindow'
import { WAREHOUSE_NOT_SELLABLE_ERROR } from './branchRoleGuards'
import {
  IMPORT_BRANCH_COLUMNS_SQL,
  importBranchRedirectGuards,
  importBranchRedirectRequired,
  importBranchRedirectTarget,
  indexCanonicalImportBranches,
  resolveImportBranchRequest,
  validateCanonicalImportBranchIds,
  withCanonicalImportBranchWriteGuard,
  type CanonicalImportBranchRow,
  type ImportBranchRequestOptions,
  type ImportBranchResolution,
} from './importBranchAuthority'
import {
  BranchRedirectTargetInvalidError, branchEffectRefusal, branchRedirectDetail, readBranchDirectory, resolveBranchEffect,
  type BranchEffectGuard, type BranchRedirectDetail,
} from './branchEffect'
import {
  normalizeImageMatchKey,
  matchImagesToProducts,
  buildAutoRenamePlan,
  type UploadedImageRef,
  type MatchCandidateProduct,
  type ImageMatchSummary,
} from './importImageMatch'
// NOTE: 'linked_existing' (see routes/importJobs.ts's /:id/images/assign-existing)
// marks an image the operator already attached directly to a live
// catalog product, outside this job's own CSV rows -- once that
// happens it must stop appearing as a match candidate/unmatched entry
// on every subsequent analyze, hence the status exclusion below.

export type ImportType = 'products' | 'customers' | 'suppliers' | 'delivery_contacts' | 'inventory' | 'sales' | 'stock_actions'

export type RowAction = 'create' | 'update' | 'skip' | 'error'

type ImportApplyJob = {
  id: string
  type: ImportType
  policy_json: string | null
  summary_json?: string | null
}

export class ImportApplyAuthorizationError extends Error {
  readonly code = 'import_apply_permission_revoked'
  readonly permission: string

  constructor(permission: string, message: string) {
    super(message)
    this.name = 'ImportApplyAuthorizationError'
    this.permission = permission
  }
}

export function isImportApplyAuthorizationError(error: unknown): error is ImportApplyAuthorizationError {
  return error instanceof ImportApplyAuthorizationError
    || (!!error && typeof error === 'object' && (error as { code?: unknown }).code === 'import_apply_permission_revoked')
}

/** The app's own answer about a whole file. The same file gets it again, so the queue does not try it again and the reason stays. */
const fileRefusal = (error: Error): Error => Object.assign(error, { importRefused: true })
export const isImportFileRefusal = (error: unknown): boolean => (error as { importRefused?: unknown } | null)?.importRefused === true

function parsePolicyObject(text: string | null | undefined): Record<string, any> {
  if (!text) return {}
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (_) {
    return {}
  }
}

function permissionsForImportType(type: ImportType): string[] {
  if (type === 'stock_actions') return ['products', 'inventory', 'sales']
  if (type === 'customers' || type === 'suppliers' || type === 'delivery_contacts') return ['contacts']
  if (type === 'inventory') return ['inventory']
  if (type === 'sales') return ['sales']
  return ['products']
}

function importActionSection(type: ImportType): string {
  if (type === 'customers' || type === 'suppliers' || type === 'delivery_contacts') return 'contacts'
  if (type === 'inventory' || type === 'stock_actions') return 'inventory'
  if (type === 'sales') return 'sales'
  return 'products'
}

async function loadImportApplyActor(db: D1Compat, actorId: number): Promise<SessionUser | null> {
  const actor = await db.prepare(`
    SELECT u.id, u.username, u.name, u.organization_id, u.role_id, u.permissions, u.is_active,
           r.code AS role_code, r.permissions AS role_permissions, r.name AS role_name
    FROM users u
    LEFT JOIN roles r ON r.id = u.role_id
    WHERE u.id = @id AND u.is_active = 1 AND u.deleted_at IS NULL
  `).get<SessionUser>({ id: actorId })
  return actor ?? null
}

// Stable machine-readable tag for a row warning, distinct from `message`
// (the human-readable sentence). Grouping/reporting code (see
// summarizeImportWarnings below and GET /:id/warnings-summary in
// importJobs.ts) keys off `kind`, never off parsing `message` text -- the
// message can be reworded freely without breaking the report.
// 'other' is a deliberate escape hatch for any future rowWarnings.push()
// callsite that doesn't bother threading a specific kind through; the
// report still counts and lists it, just under a generic bucket instead of
// silently dropping it from the summary.
export type ImportWarningKind = 'negative_stock' | 'unreadable_batch_date' | 'barcode_collision' | 'sku_collision' | 'name_match' | 'membership_mismatch' | 'membership_phone_conflict' | 'duplicate_row_match' | 'stock_action_conflict' | 'cost_outlier' | 'other'

// `code` + `params` are optional: a warning that carries them is restated in the UI language by the review screen
// from the packs (frontend components/imports/importRowText.ts); `message` stays the English fallback.
export type ImportRowWarning = { kind: ImportWarningKind; message: string; code?: string; params?: Record<string, string | number> }

// The sentence a REFUSED cost average shows the operator (see
// resolveMergedCostDetail's similarity guard). Written once here because two
// separate sites can fold two costs together -- a file row merging into an
// existing catalog product, and two rows of the SAME file merging into each
// other -- and the operator must not see the same event described two ways.
// Without this warning the guard would be exactly as invisible as the bug it
// exists to prevent: a stored cost quietly different from every figure in the
// file.
export function costOutlierWarning(outlier: MergedCostOutlier): ImportRowWarning {
  const currency = outlier.field === 'cost_price_khr' ? 'KHR' : 'USD'
  return {
    kind: 'cost_outlier',
    message: `Costs ${outlier.min} and ${outlier.max} (${currency}) are more than ${COST_OUTLIER_RATIO}x apart, so they were NOT averaged -- the higher one (${outlier.max}) was kept. Check whether one of them is a typo.`,
  }
}

export type ImportRowResult = {
  rowNumber: number
  action: RowAction
  identifier: string | null
  existingId: number | null
  message: string | null
  code?: string
  // The values `code`'s sentence names (a count, a branch, a row number), so the review can restate the sentence in the
  // operator's language from the pack key named after the code (frontend importRowText.ts, IMPORT_ROW_CODES). `message`
  // stays the English the errors CSV and an older client read. Absent on a row whose message is not coded.
  params?: Record<string, string | number>
  // Structured form of `message` -- same content, kept as an array so a
  // row with more than one warning (e.g. negative stock AND a barcode
  // collision) doesn't lose the boundary between them the way joining into
  // one `message` string does. Optional/omittable so existing persisted
  // rows (written before this field existed) still parse fine as
  // `undefined` -- every reader treats that the same as an empty array.
  warnings?: ImportRowWarning[]
  changes: Record<string, { from: unknown; to: unknown }>
  data: Record<string, unknown>
  // Products-only refinement of an 'update' row, read off the CSV's own
  // `_action` column (see BulkImportModal.tsx's ROW_ACTIONS -- the
  // reviewer picks one of these per matched row before submitting).
  // Undefined covers every other import type, every 'create'/'skip'/
  // 'error' row, and any legacy/pre-this-feature row whose `_action` was
  // never set or wasn't one of these three -- runImportApply's write path
  // treats undefined as the original always-on behavior (full field
  // update + branch_stock quantity REPLACE), so old imports and every
  // other row shape keep writing exactly as before.
  plannedMode?: 'merge_stock' | 'override_add' | 'override_replace'
  // Products only: values the row states for a known product that its rules do not write (lib/importStockPlan.ts shows them).
  unused?: Array<{ field: string; kept: unknown; given: unknown }>
  // Inventory "Set exact count" only: the count this row states and where (lib/importStockPlan.ts).
  stockTarget?: { branchId: number; quantity: number }
  // The import that already wrote what this row adds or takes away (importRowsWritten.ts); that part is left out.
  known?: WrittenBy
  // Contacts only: saved values that this row's empty cells would empty (contactValuesToEmpty).
  emptied?: string[]
  // Contacts-only write snapshot. Apply reclassifies each chunk immediately
  // before writing, then verifies this exact value in the same D1 batch as
  // the UPDATE so a concurrent manual edit cannot be overwritten.
  expectedUpdatedAt?: string | null
  // Contacts-only review payload for an exact-name collision that has more
  // than one current candidate. IDs are sorted and carried explicitly so a
  // reviewer chooses the intended record; classification never inherits the
  // database driver's unordered last row.
  contactMatchCandidates?: Array<{
    id: number
    name: string | null
    phone: string | null
    membership_number?: string | null
  }>
  contactMatchTargetInvalid?: boolean
}

// Shared by the synchronous approval/retry routes and every asynchronous
// apply invocation. Reading the analyzed plan plus the current catalog is
// what distinguishes an unchanged image identity from a real image write;
// merely seeing an image_path column is not enough because legacy encoded
// aliases can resolve to the same stored asset.
export async function productImportChangesImages(env: Env, job: ImportApplyJob): Promise<boolean> {
  if (job.type !== 'products') return false
  const db = getDb(env)
  const policy = parsePolicyObject(job.policy_json)
  const decisions = policy.decisionsByRowNumber && typeof policy.decisionsByRowNumber === 'object'
    ? policy.decisionsByRowNumber
    : {}
  const summary = parsePolicyObject(job.summary_json)
  const rows = await db.staging.prepare(`
    SELECT row_number, action, result_json
    FROM import_job_rows
    WHERE job_id = @id AND phase = 'analyze' AND action IN ('create', 'update')
  `).all<{ row_number: number; action: string; result_json: string }>({ id: job.id })

  const parsedRows = rows.map((row) => ({ row, result: parsePolicyObject(row.result_json) as ImportRowResult }))
  let lateImagePaths: Map<number, string> | null = null
  const imageOverridesChanged = policy.imageOverrides && typeof policy.imageOverrides === 'object' && Object.keys(policy.imageOverrides).length > 0
  const limitDecisionsChanged = policy.imageLimitDecisions && typeof policy.imageLimitDecisions === 'object' && Object.keys(policy.imageLimitDecisions).length > 0
  if (policy.wire_images === true && (!summary.imageMatch || imageOverridesChanged || limitDecisionsChanged)) {
    const sourceRows = parsedRows.flatMap(({ row, result }) => result?.data
      ? [{ ...(result.data as Record<string, unknown>), _rowNumber: row.row_number }]
      : [])
    const match = await computeImportImageMatch(db, job.id, sourceRows, job.policy_json)
    lateImagePaths = match.rowImagePaths
  }

  const effectiveResults: ImportRowResult[] = []
  for (const { row, result } of parsedRows) {
    if (decisions[String(row.row_number)]?.action === 'skip') continue
    if (!result?.data) continue
    result.action = row.action as RowAction
    const latePath = lateImagePaths?.get(row.row_number)
    if (latePath) result.data.image_path = latePath
    effectiveResults.push(result)
  }
  return productImportResultsChangeImages(db, effectiveResults, job.policy_json)
}

export async function productImportResultsChangeImages(
  db: D1Compat,
  results: ImportRowResult[],
  policyJson: string | null,
): Promise<boolean> {
  const policy = parsePolicyObject(policyJson)
  const updates: Array<{ id: number; imagePath: string }> = []
  for (const result of results) {
    if (result.action !== 'create' && result.action !== 'update') continue
    const nextImagePath = sanitizeMediaPath(result.data?.image_path, '')
    if (!nextImagePath) continue
    const existingId = Number(result.existingId)
    if (result.action === 'create' || !Number.isInteger(existingId) || existingId <= 0) return true
    if (result.plannedMode === 'merge_stock') continue
    if (policy.import_mode === 'replace_columns') {
      const replaceColumns = getProductImportReplaceColumns(policyJson)
      if (replaceColumns.length && !replaceColumns.includes('image_path')) continue
    }
    updates.push({ id: existingId, imagePath: nextImagePath })
  }
  if (!updates.length) return false

  const currentById = new Map<number, string>()
  const ids = [...new Set(updates.map((entry) => entry.id))]
  for (let offset = 0; offset < ids.length; offset += 90) {
    const chunk = ids.slice(offset, offset + 90)
    const placeholders = chunk.map(() => '?').join(',')
    const currentRows = await db.prepare(`SELECT id, image_path FROM products WHERE id IN (${placeholders})`)
      .all<{ id: number; image_path: string | null }>(chunk)
    for (const current of currentRows) currentById.set(Number(current.id), sanitizeMediaPath(current.image_path, ''))
  }
  const identities = await resolveProductImagePathIdentities(db, [
    ...updates.map((entry) => entry.imagePath),
    ...currentById.values(),
  ])
  return updates.some((entry) => {
    const currentPath = currentById.get(entry.id) || ''
    return (identities.get(currentPath) || currentPath) !== (identities.get(entry.imagePath) || entry.imagePath)
  })
}

export function stripProductImportImageFields(results: ImportRowResult[]): void {
  for (const result of results) {
    if (result.data && typeof result.data === 'object') delete result.data.image_path
  }
}

// Owner, 19 Oct 2026: the supplier and the prices of an existing product change only with products:supplier /
// products:price (narrowing switches: only an explicit false refuses). An import is a whole-file write, so a file that
// would CHANGE a guarded value is refused whole (the approval route before anything is queued, the apply again if the
// grant went away meanwhile) rather than dropping the column silently. A value equal to the stored one (supplier:
// any case or spacing; money: the 4-decimal stored precision) is not a change and is written back exactly as stored.
// Cost needs no field gate here: every products import already requires cost-entry (isAcquisitionCostImport).
const PRODUCT_IMPORT_MONEY_COLUMNS: readonly string[] = ['selling_price_usd', 'selling_price_khr', 'wholesale_price_usd', 'wholesale_price_khr']
const PRODUCT_IMPORT_PRICE_COLUMNS: readonly string[] = [
  ...PRODUCT_IMPORT_MONEY_COLUMNS,
  'discount_enabled', 'discount_type', 'discount_percent', 'discount_amount_usd', 'discount_amount_khr',
  'discount_starts_at', 'discount_ends_at',
]

/** The matched rows that WRITE any of `guarded`, with the stored values of the columns this job's mode really writes. */
async function productImportGuardedRows(
  db: D1Compat,
  results: ImportRowResult[],
  policyJson: string | null,
  guarded: readonly string[],
): Promise<{ columns: string[]; rows: Array<{ result: ImportRowResult; stored: Record<string, unknown> }> }> {
  const policy = parsePolicyObject(policyJson)
  const replaceColumns: readonly string[] = policy.import_mode === 'replace_columns' ? getProductImportReplaceColumns(policyJson) : []
  const columns = replaceColumns.length ? guarded.filter((column) => replaceColumns.includes(column)) : [...guarded]
  if (!columns.length) return { columns, rows: [] }
  const rows = results.filter((result) => result.action === 'update' && result.plannedMode !== 'merge_stock'
    && Number.isInteger(Number(result.existingId)) && Number(result.existingId) > 0)
  const stored = new Map<number, Record<string, unknown>>()
  const ids = [...new Set(rows.map((result) => Number(result.existingId)))]
  for (let offset = 0; offset < ids.length; offset += 90) {
    const chunk = ids.slice(offset, offset + 90)
    const found = await db.prepare(`SELECT id, ${columns.join(', ')} FROM products WHERE id IN (${chunk.map(() => '?').join(',')})`)
      .all<Record<string, unknown>>(chunk)
    for (const row of found) stored.set(Number(row.id), row)
  }
  return { columns, rows: rows.map((result) => ({ result, stored: stored.get(Number(result.existingId)) ?? {} })) }
}

export async function productImportSupplierRows(
  db: D1Compat,
  results: ImportRowResult[],
  policyJson: string | null,
): Promise<Array<{ result: ImportRowResult; stored: string | null }>> {
  const { rows } = await productImportGuardedRows(db, results, policyJson, ['supplier'])
  return rows.map(({ result, stored }) => ({ result, stored: (stored.supplier as string | null | undefined) ?? null }))
}

export async function productImportResultsChangeSupplier(
  db: D1Compat,
  results: ImportRowResult[],
  policyJson: string | null,
): Promise<boolean> {
  const rows = await productImportSupplierRows(db, results, policyJson)
  return rows.some(({ result, stored }) => productSupplierChanged(stored, { supplier: result.data?.supplier ?? null }))
}

/** Keeps the stored spelling of an unchanged supplier, so a role without products:supplier never rewrites it. */
export async function lockProductImportSupplier(db: D1Compat, results: ImportRowResult[], policyJson: string | null): Promise<void> {
  for (const { result, stored } of await productImportSupplierRows(db, results, policyJson)) {
    if (result.data && typeof result.data === 'object') result.data.supplier = stored
  }
}

const priceMoneyChanged = (stored: unknown, next: unknown) => roundMoney4(Number(next) || 0) !== roundMoney4(Number(stored) || 0)

function priceDiscountBody(data: Record<string, unknown>, columns: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(columns.filter((column) => !PRODUCT_IMPORT_MONEY_COLUMNS.includes(column)).map((column) => [column, data[column]]))
}

/**
 * True when the file would change a matched product's selling/wholesale price or discount, or create a product
 * with a discount (POST /api/products refuses that for a role without products:price; the initial selling price
 * of a new product follows the add action).
 */
export async function productImportResultsChangePrice(
  db: D1Compat,
  results: ImportRowResult[],
  policyJson: string | null,
): Promise<boolean> {
  const { columns, rows } = await productImportGuardedRows(db, results, policyJson, PRODUCT_IMPORT_PRICE_COLUMNS)
  const matchedChange = rows.some(({ result, stored }) => {
    const data = (result.data ?? {}) as Record<string, unknown>
    return columns.some((column) => PRODUCT_IMPORT_MONEY_COLUMNS.includes(column) && priceMoneyChanged(stored[column], data[column]))
      || productDiscountChanged(stored, priceDiscountBody(data, columns))
  })
  return matchedChange || results.some((result) => result.action === 'create'
    && productDiscountChanged(null, priceDiscountBody((result.data ?? {}) as Record<string, unknown>, PRODUCT_IMPORT_PRICE_COLUMNS)))
}

/** Writes an unchanged price back exactly as stored, so a role without products:price never moves a stored decimal. */
export async function lockProductImportPrice(db: D1Compat, results: ImportRowResult[], policyJson: string | null): Promise<void> {
  const { columns, rows } = await productImportGuardedRows(db, results, policyJson, PRODUCT_IMPORT_PRICE_COLUMNS)
  for (const { result, stored } of rows) {
    if (!result.data || typeof result.data !== 'object') continue
    for (const column of columns) if (column in stored) result.data[column] = stored[column]
  }
}

export const PRODUCT_IMPORT_STOCK_REFUSAL = {
  error: 'You do not have permission to adjust stock, so this import cannot add or change stock',
  code: 'product_import_stock_adjust_required',
} as const

/**
 * Import types whose rows can move stock: products (a starting quantity, a receipt, a snapshot), inventory
 * (Add / Remove / Set) and stock actions (Add / sale / create). A file of one of these that does move stock is an
 * inventory:adjust write whoever imports it (security audit P2-c; release review a77883c78, should-fix 6).
 */
export function isStockAdjustImportType(type: string): boolean {
  return type === 'products' || type === 'inventory' || type === 'stock_actions'
}

/**
 * True when the file would add or change stock (security audit P2-c): a new product with a starting quantity, an
 * additive receipt (merge_stock / override_add) on a matched product, or an absolute branch snapshot (no planned
 * mode) whose quantity differs from the stored branch quantity. Field-only modes (fill_blank, a column replace,
 * override_replace) and a snapshot equal to the stored quantity change none. Stock is an inventory:adjust write.
 */
export async function productImportResultsChangeStock(
  db: D1Compat,
  results: ImportRowResult[],
  policyJson: string | null,
): Promise<boolean> {
  const quantity = (result: ImportRowResult) => Number((result.data as Record<string, unknown> | undefined)?.stock_quantity) || 0
  if (results.some((result) => result.action === 'create' && quantity(result) > 0)) return true
  const mode = getProductImportMode(policyJson)
  if (mode === 'fill_blank' || (mode === 'replace_columns' && getProductImportReplaceColumns(policyJson).length)) return false
  const writers = results.filter((result) => {
    const data = (result.data ?? {}) as Record<string, unknown>
    return result.action === 'update' && result.plannedMode !== 'override_replace' && data.__stockGiven !== 0
      && Number.isInteger(Number(result.existingId)) && Number(result.existingId) > 0
      && Boolean(data.branch_id_explicit) && data.branch_id != null
  })
  const snapshots: ImportRowResult[] = []
  for (const result of writers) {
    if (result.plannedMode === 'merge_stock' || result.plannedMode === 'override_add') {
      if (quantity(result) > 0) return true
    } else snapshots.push(result)
  }
  if (!snapshots.length) return false
  const stored = new Map<string, number>()
  const ids = [...new Set(snapshots.map((result) => Number(result.existingId)))]
  for (let offset = 0; offset < ids.length; offset += 90) {
    const chunk = ids.slice(offset, offset + 90)
    const found = await db.prepare(`SELECT product_id, branch_id, quantity FROM branch_stock WHERE product_id IN (${chunk.map(() => '?').join(',')})`)
      .all<{ product_id: number; branch_id: number; quantity: number | null }>(chunk)
    for (const row of found) stored.set(`${Number(row.product_id)}:${Number(row.branch_id)}`, Number(row.quantity) || 0)
  }
  return snapshots.some((result) => Math.abs(quantity(result) - (stored.get(`${Number(result.existingId)}:${Number((result.data as Record<string, unknown>).branch_id)}`) ?? 0)) > 1e-9)
}

/** Approval-time form: the job's analyzed, non-skipped rows of one product import, as the apply would see them. */
async function analyzedProductImportRows(env: Env, job: ImportApplyJob, actions: readonly ('update' | 'create')[]): Promise<ImportRowResult[]> {
  const db = getDb(env)
  const decisions = parsePolicyObject(job.policy_json).decisionsByRowNumber
  const skipped = decisions && typeof decisions === 'object' ? decisions : {}
  const rows = await db.staging.prepare(`SELECT row_number, action, result_json FROM import_job_rows
    WHERE job_id = @id AND phase = 'analyze' AND action IN (${actions.map((action) => `'${action}'`).join(', ')})`)
    .all<{ row_number: number; action: 'update' | 'create'; result_json: string }>({ id: job.id })
  const results: ImportRowResult[] = []
  for (const row of rows) {
    if ((skipped as Record<string, { action?: string }>)[String(row.row_number)]?.action === 'skip') continue
    const result = parsePolicyObject(row.result_json) as ImportRowResult
    if (!result?.data) continue
    result.action = row.action
    results.push(result)
  }
  return results
}

/** Approval-time form: would this job's analyzed plan change any matched product's supplier? */
export async function productImportChangesSupplier(env: Env, job: ImportApplyJob): Promise<boolean> {
  if (job.type !== 'products') return false
  return productImportResultsChangeSupplier(getDb(env), await analyzedProductImportRows(env, job, ['update']), job.policy_json)
}

/**
 * True when these classified rows of a stock-moving import would add or change stock, by type: a products file by
 * productImportResultsChangeStock; an inventory file by any row left to apply (a Set to the on-hand count and a zero
 * Add / Remove are already skipped, so every create / update row is a movement); a stock-actions file by any row
 * whose plan adds or deducts at a branch.
 */
export async function importResultsChangeStock(
  db: D1Compat,
  type: string,
  results: ImportRowResult[],
  policyJson: string | null,
): Promise<boolean> {
  if (type === 'products') return productImportResultsChangeStock(db, results, policyJson)
  const applies = (result: ImportRowResult) => result.action === 'create' || result.action === 'update'
  if (type === 'inventory') return results.some((result) => applies(result) && Number((result.data as Record<string, unknown> | undefined)?.quantity) > 0)
  if (type === 'stock_actions') return results.some((result) => applies(result) && stockActionPlanChangesStock((result.data as unknown as UnifiedStockResolvedRow | undefined)?.plan))
  return false
}

/** Approval-time form: would this job's analyzed plan add or change stock (a products, inventory or stock-actions import)? */
export async function productImportChangesStock(env: Env, job: ImportApplyJob): Promise<boolean> {
  if (!isStockAdjustImportType(job.type)) return false
  return importResultsChangeStock(getDb(env), job.type, await analyzedProductImportRows(env, job, ['update', 'create']), job.policy_json)
}

/** Approval-time form: would this job's analyzed plan change a price or discount (or create a discounted product)? */
export async function productImportChangesPrice(env: Env, job: ImportApplyJob): Promise<boolean> {
  if (job.type !== 'products') return false
  return productImportResultsChangePrice(getDb(env), await analyzedProductImportRows(env, job, ['update', 'create']), job.policy_json)
}

/** Approval-time form: the lines of an analyzed stock sheet that would raise the price of a known product. */
export async function stockSheetLinesRaisingPrice(env: Env, job: ImportApplyJob): Promise<number[]> {
  const rows = await analyzedProductImportRows(env, job, ['update', 'create'])
  return rows.filter((row) => stockSheetRaisesPrice(row.data as unknown as UnifiedStockResolvedRow | undefined)).map((row) => row.rowNumber).sort((a, b) => a - b)
}

export const CONTACT_IMPORT_ADD_DENIED_CODE = 'contact_import_add_not_allowed'
export const CONTACT_IMPORT_EDIT_DENIED_CODE = 'contact_import_edit_not_allowed'

/**
 * Per-row Add/Edit enforcement for a contacts import: a row that would create needs contacts:add, a row that would update
 * needs contacts:edit. A refused row is skipped (never written) and carries a code the review restates in either language.
 */
export function applyContactImportActionGates(results: ImportRowResult[], allowCreates: boolean, allowUpdates: boolean): number {
  let refused = 0
  for (const result of results) {
    const denied = result.action === 'create' && !allowCreates ? CONTACT_IMPORT_ADD_DENIED_CODE
      : result.action === 'update' && !allowUpdates ? CONTACT_IMPORT_EDIT_DENIED_CODE
      : null
    if (!denied) continue
    result.action = 'skip'
    result.code = denied
    result.params = {}
    result.message = denied === CONTACT_IMPORT_ADD_DENIED_CODE
      ? 'Skipped: your role cannot add contacts.'
      : 'Skipped: your role cannot edit contacts.'
    refused += 1
  }
  return refused
}

export async function assertCurrentImportApplyAuthority(
  env: Env,
  job: ImportApplyJob,
  db = getDb(env),
): Promise<{ actor: SessionUser; allowProductImageWrites: boolean; allowProductSupplierWrites: boolean; allowProductPriceWrites: boolean; allowProductStockWrites: boolean; allowContactCreates: boolean; allowContactUpdates: boolean }> {
  const policy = parsePolicyObject(job.policy_json)
  const actorId = Number(policy.apply_authorized_by_id)
  if (!Number.isInteger(actorId) || actorId <= 0) {
    throw new ImportApplyAuthorizationError('import', 'The user who authorized this import is missing. Retry it with a currently authorized user.')
  }
  const actor = await loadImportApplyActor(db, actorId)
  if (!actor) {
    throw new ImportApplyAuthorizationError('import', 'The user who authorized this import is no longer active. Retry it with a currently authorized user.')
  }
  const missingPermission = permissionsForImportType(job.type).find((permission) => !hasPermission(actor, permission))
  if (isAcquisitionCostImport(job.type) && !(canEditAcquisitionCosts(actor) && canViewAcquisitionCosts(actor))) {
    throw new ImportApplyAuthorizationError('product_cost_edit', 'The user who authorized this import no longer has View and Edit product costs.')
  }
  if (missingPermission) {
    throw new ImportApplyAuthorizationError(missingPermission, `The user who authorized this import no longer has ${missingPermission} permission.`)
  }
  const section = importActionSection(job.type)
  if (section === 'contacts' && isActionBlocked(actor, 'contacts', 'bulk')) {
    throw new ImportApplyAuthorizationError('contacts:bulk', 'The user who authorized this import no longer has contacts:bulk permission.')
  }
  if (isActionBlocked(actor, section, 'import')) {
    throw new ImportApplyAuthorizationError(`${section}:import`, `The user who authorized this import no longer has ${section}:import permission.`)
  }
  const destructivePermission = missingDestructiveImportPermission(actor, job.type, job.policy_json)
  if (destructivePermission) {
    throw new ImportApplyAuthorizationError(destructivePermission, `The user who authorized this import no longer has ${destructivePermission} permission.`)
  }

  const allowProductImageWrites = job.type !== 'products' || getActionTier(actor, 'products', 'image') === 'full'
  const allowProductSupplierWrites = job.type !== 'products' || getActionTier(actor, 'products', 'supplier') !== 'none'
  const allowProductPriceWrites = (job.type !== 'products' && job.type !== 'stock_actions') || getActionTier(actor, 'products', 'price') !== 'none'
  // Stock is an inventory adjust, which only a full grant holds (like a fold's starting quantity and a stock session).
  // The same grant gates an inventory or stock-actions file: inventory:import alone never allowed it to move stock.
  const allowProductStockWrites = !isStockAdjustImportType(job.type) || getActionTier(actor, 'inventory', 'adjust') === 'full'
  // A contacts file may only create rows for a user who holds contacts:add and only update rows for one who holds
  // contacts:edit (the same per-action switches POST and PUT on the contact routes read). Judged per row at apply.
  const allowContactCreates = section !== 'contacts' || getActionTier(actor, 'contacts', 'add') !== 'none'
  const allowContactUpdates = section !== 'contacts' || getActionTier(actor, 'contacts', 'edit') !== 'none'
  if (!allowContactCreates && !allowContactUpdates) {
    throw new ImportApplyAuthorizationError('contacts:add', 'The user who authorized this import has neither contacts:add nor contacts:edit permission.')
  }
  return { actor, allowProductImageWrites, allowProductSupplierWrites, allowProductPriceWrites, allowProductStockWrites, allowContactCreates, allowContactUpdates }
}

function withProductImportCommitAuthority(db: D1Compat, job: ImportApplyJob, actor: SessionUser): D1Compat {
  if (job.type !== 'products' || !['replace_all', 'replace_columns'].includes(getProductImportMode(job.policy_json))) return db
  const authority = {
    sql: `SELECT CASE WHEN EXISTS(
      SELECT 1 FROM users u LEFT JOIN roles r ON r.id=u.role_id
      WHERE u.id=@authorityActor AND u.is_active=1 AND u.deleted_at IS NULL
        AND u.username IS @authorityUsername AND u.organization_id IS @authorityOrganization
        AND u.role_id IS @authorityRole AND u.permissions IS @authorityPermissions
        AND r.code IS @authorityRoleCode AND r.permissions IS @authorityRolePermissions
    ) AND EXISTS(
      SELECT 1 FROM import_jobs WHERE id=@authorityJob AND type='products'
        AND policy_json IS @authorityPolicy AND cancel_requested=0
    ) THEN 1 ELSE json_extract('[]','$[import_authority_changed]') END`,
    params: {
      authorityActor: actor.id, authorityUsername: actor.username,
      authorityOrganization: actor.organization_id ?? null, authorityRole: actor.role_id ?? null,
      authorityPermissions: actor.permissions ?? null, authorityRoleCode: actor.role_code ?? null,
      authorityRolePermissions: actor.role_permissions ?? null,
      authorityJob: job.id, authorityPolicy: job.policy_json,
    },
  }
  const guarded = Object.create(db) as D1Compat
  const commit = async (statements: Parameters<D1Compat['batch']>[0], once: boolean) => {
    try {
      const results = await (once ? db.batchOnce([...statements, authority]) : db.batch([...statements, authority]))
      return results.slice(0, -1)
    } catch (error) {
      if (String(error).includes('import_authority_changed')) {
        throw new ImportApplyAuthorizationError('import', 'Import permissions or the reviewed plan changed. Review and retry this import with a currently authorized user.')
      }
      throw error
    }
  }
  guarded.batch = ((statements: Parameters<D1Compat['batch']>[0]) => commit(statements, false)) as D1Compat['batch']
  guarded.batchOnce = ((statements: Parameters<D1Compat['batch']>[0]) => commit(statements, true)) as D1Compat['batchOnce']
  guarded.prepare = ((sql: string) => {
    const prepared = db.prepare(sql)
    const guardedStatement = Object.create(prepared) as typeof prepared
    guardedStatement.run = async (params) => {
      const results = await guarded.batch([{ sql, params }])
      return { changes: results[0].meta?.changes ?? 0, lastInsertRowid: Number(results[0].meta?.last_row_id ?? 0) }
    }
    return guardedStatement
  }) as D1Compat['prepare']
  return guarded
}

// Human-readable label for each warning kind, used as the group heading in
// the row-number notation report (see summarizeImportWarnings) -- e.g.
// "Same barcode, different name: rows 5, 12, 89". Kept centralized here so
// the wording only needs to change in one place.
export const IMPORT_WARNING_LABELS: Record<ImportWarningKind, string> = {
  negative_stock: 'Negative stock (clamped to 0)',
  unreadable_batch_date: 'Received date unreadable (received as today)',
  barcode_collision: 'Same barcode, different name',
  sku_collision: 'Same SKU, different name',
  name_match: 'Matched an existing contact by name',
  membership_mismatch: 'Membership number belongs to a different name on file',
  membership_phone_conflict: 'Membership number and phone number belong to different customers on file',
  duplicate_row_match: 'Two rows in this file matched the same existing contact',
  stock_action_conflict: 'Stock action needs explicit confirmation',
  cost_outlier: 'Costs too far apart to average (highest kept)',
  other: 'Other warning',
}

// Whether a warning kind represents something serious enough to call out
// specifically (as opposed to a routine "just so you know") -- used to
// decide what surfaces in the import report / dashboard / audit log
// without the caller needing its own copy of this list.
export const SERIOUS_IMPORT_WARNING_KINDS: ReadonlySet<ImportWarningKind> = new Set(['negative_stock', 'unreadable_batch_date', 'barcode_collision', 'sku_collision', 'name_match', 'membership_mismatch', 'membership_phone_conflict', 'duplicate_row_match', 'stock_action_conflict', 'cost_outlier'])

// Counts DISTINCT rows that carry at least one warning whose kind is in
// `kinds` -- NOT the sum of summarizeImportWarnings' per-kind group counts.
// A single row can carry more than one warning kind at once (e.g. a
// products row that's both a negative-stock clamp AND a barcode collision),
// so summing group.count across kinds double-counts that row once per kind
// it triggered. That double-count is exactly what produced the reported
// "705 warnings" (this function's number -- rows) vs. a much larger
// "1000+ other warnings" (the old sum-of-groups number) on the same job:
// the two headline numbers were answering different questions (rows
// affected vs. warning instances raised) while both being labeled as if
// they meant "how many warnings". Use this for any headline/total figure;
// summarizeImportWarnings' per-group counts are still correct and
// unchanged for their own purpose (how many rows fall under this specific
// kind), just not safe to sum across kinds for a combined total.
export function countRowsWithWarningKinds(
  rows: Array<{ rowNumber: number; warnings?: ImportRowWarning[]; message?: string | null }>,
  kinds: ReadonlySet<ImportWarningKind>,
): number {
  let count = 0
  for (const row of rows) {
    const warnings = row.warnings && row.warnings.length ? row.warnings : (row.message ? [{ kind: 'other' as ImportWarningKind, message: row.message }] : [])
    if (warnings.some((w) => kinds.has(w.kind))) count += 1
  }
  return count
}

// Collapses a flat per-row warning list into the "notation" form requested
// for the import report: one entry per warning KIND, each carrying every
// row number it applies to, instead of repeating the same sentence once
// per row. E.g. 1,294 individual "Barcode X is already used by..." row
// messages become a single { kind: 'barcode_collision', rows: [5, 12, 89, ...] }
// entry. Rows are sorted ascending and de-duplicated (a row that pushed the
// same kind twice, which shouldn't normally happen, only appears once).
// Groups are returned in a fixed, stable order (IMPORT_WARNING_LABELS'
// declaration order) rather than first-seen order, so the report reads the
// same way import after import.
export function summarizeImportWarnings(rows: Array<{ rowNumber: number; warnings?: ImportRowWarning[]; message?: string | null }>): Array<{ kind: ImportWarningKind; label: string; count: number; rows: number[] }> {
  const rowsByKind = new Map<ImportWarningKind, Set<number>>()
  for (const row of rows) {
    const warnings = row.warnings && row.warnings.length ? row.warnings : (row.message ? [{ kind: 'other' as ImportWarningKind, message: row.message }] : [])
    for (const warning of warnings) {
      const set = rowsByKind.get(warning.kind) || new Set<number>()
      set.add(row.rowNumber)
      rowsByKind.set(warning.kind, set)
    }
  }
  const orderedKinds = Object.keys(IMPORT_WARNING_LABELS) as ImportWarningKind[]
  const out: Array<{ kind: ImportWarningKind; label: string; count: number; rows: number[] }> = []
  for (const kind of orderedKinds) {
    const set = rowsByKind.get(kind)
    if (!set || !set.size) continue
    const rowNumbers = [...set].sort((a, b) => a - b)
    out.push({ kind, label: IMPORT_WARNING_LABELS[kind], count: rowNumbers.length, rows: rowNumbers })
  }
  return out
}

// 'force_create' (contacts only, classifyContacts): overrides a NAME-based
// fold (either against an existing DB record or against an earlier row in
// the same file) back into its own separate contact -- see classifyContacts
// for why this only applies to a name match, never a phone/membership_number
// match (those identify a specific real account; a name match is only ever
// this app's best guess, and the reviewer may know two different people
// really do share a name).
export type RowDecision = {
  action?: 'apply' | 'skip' | 'force_create'
  field_overrides?: Record<string, unknown>
  // Contacts only: the exact existing record explicitly selected for a
  // name-match merge. Revalidated against the live candidate set on every
  // analyze/apply classification, so a later rename/delete cannot redirect
  // the import to a different same-name row.
  target_existing_id?: number
}

// Keep the materialized/chunked path at least as large as the stock-action
// route's documented direct-import allowance below. The migration pack's
// stock history contains 21,286 rows; the old 20,000 ceiling silently marked
// materialization complete and dropped its final 1,286 rows even though the
// stock-action preflight explicitly accepts files up to 25,000 rows.
const MAX_SYNC_ROWS = 25_000 // hard ceiling on total rows any one job will process, chunked or not
const IMPORT_FILE_TOO_LONG = 'This file has more than 25,000 rows. Split it into files of at most 25,000 rows. Nothing was imported.'

// How many rows (or, for sales, order_reference GROUPS) runImportAnalyze /
// runImportApply classify + write per queue invocation. See migration
// 0011_import_job_chunking.sql's header for the full "why" -- short
// version: the Workers Free plan caps actual CPU compute at 10ms per
// invocation, and classifying a row (Map lookups, diffFields, image
// resolution) plus, for apply, building its INSERT/UPDATE statements is
// real synchronous JS work that adds up linearly with row count. Small
// chunks + a fresh CPU budget per invocation beats one giant pass that
// eventually exceeds it, at the cost of an import taking many queued
// invocations (seconds, not milliseconds) to finish end to end -- a
// trade worth making since nothing here is on a user-facing request path.
// A4 (session 05): raised 150 -> 600, which is exactly the raise this
// comment used to prescribe "if this account moves to Workers Paid and
// restores wrangler.toml's higher [limits] cpu_ms" -- both are true now
// (cpu_ms = 300000 since A4a). 4x the rows per invocation = 4x fewer
// queued hops per import; the per-chunk synchronous work that dictated
// 150 under the old 10ms default has a 30,000x larger budget behind it.
// Tune down again only if wrangler tail shows "Exceeded CPU Limit" on
// analyze/apply for a particular job. Exported (like backup.ts's copy
// cap) so window-crossing test fixtures seed relative to the real value
// instead of pinning a copy that silently drifts.
export const ROWS_PER_IMPORT_CHUNK = 600

// POST /:id/preflight (importJobs.ts) is a synchronous HTTP request, not a
// queue invocation -- it can't self-continue across chunks the way
// runImportAnalyze/runImportApply do (a person's browser is waiting on the
// response), so it only ever classifies a bounded sample for a quick
// sanity check. The real, authoritative, complete pass is the (chunked)
// analyze phase that runs after POST /:id/start.
//
// The sample size itself moved to lib/planTier.ts (preflightMaxRows: paid
// 500, free 125) and is read per request at that route. It is NOT kept as a
// second exported copy here: this route was its only reader, and an export
// nobody reads is a number that drifts from the one in force.

// Phase timing, stored on the job row (summary_json.timings) so a slow
// import can actually be diagnosed after the fact -- which pipeline phase
// (CSV fetch from R2, parse, per-row classify DB queries, D1 batch write,
// queue pickup latency) is where the time went -- instead of guessing.
// Deliberately just Date.now() deltas, not a tracing lib: this runs inside
// a Worker invocation with a CPU-time budget, so the goal is "cheap enough
// to always leave on", not maximum precision.
export function makeStopwatch() {
  const marks: Record<string, number> = {}
  let last = Date.now()
  return {
    lap(label: string) {
      const t = Date.now()
      marks[label] = t - last
      last = t
    },
    marks,
  }
}

function str(value: unknown): string {
  return value == null ? '' : String(value).trim()
}

function lower(value: unknown): string {
  return str(value).toLowerCase()
}

export type ImportRestockBatch = {
  id: number
  variant_product_id: number
  batch_key: string
  lot_code: string | null
  received_at: string | null
  is_active: number
}

export type ImportRestockBatchIndex = {
  byExactKey: Map<string, ImportRestockBatch>
  byNormalizedLot: Map<string, ImportRestockBatch>
}

// Additive product imports must see inactive lots as well as active ones.
// An inactive row still owns its (product,batch_key) UNIQUE identity, and a
// deliberate receipt into that identity reactivates it instead of creating a
// replacement. Exact stored batch_key is authoritative; normalized lot_code
// remains a compatibility fallback for older rows whose key/display differed.
export function indexImportRestockBatches(rows: ImportRestockBatch[]): ImportRestockBatchIndex {
  const byExactKey = new Map<string, ImportRestockBatch>()
  const byNormalizedLot = new Map<string, ImportRestockBatch>()
  for (const batch of rows) {
    byExactKey.set(`${batch.variant_product_id}\u0001${batch.batch_key}`, batch)
    if (!str(batch.lot_code)) continue
    const normalizedLotKey = `${batch.variant_product_id}\u0001${lower(batch.lot_code)}`
    const current = byNormalizedLot.get(normalizedLotKey)
    // Prefer an already-active representative when several historical rows
    // share a display-equivalent lot code. Stable id order makes the legacy
    // fallback deterministic; exact unique-key selection still wins below.
    if (!current || Number(batch.is_active) > Number(current.is_active)
      || (Number(batch.is_active) === Number(current.is_active) && batch.id < current.id)) {
      byNormalizedLot.set(normalizedLotKey, batch)
    }
  }
  return { byExactKey, byNormalizedLot }
}

export function findImportRestockBatch(
  index: ImportRestockBatchIndex,
  productId: number,
  importedLotCode: unknown,
): ImportRestockBatch | null {
  const lotCode = str(importedLotCode)
  if (!lotCode) return null
  return index.byExactKey.get(`${productId}\u0001${lotCode}`)
    || index.byNormalizedLot.get(`${productId}\u0001${lower(lotCode)}`)
    || null
}

function toBool01(value: unknown, fallback = 1): number {
  const text = lower(value)
  if (text === '') return fallback
  if (['0', 'false', 'no', 'inactive', 'n'].includes(text)) return 0
  if (['1', 'true', 'yes', 'active', 'y'].includes(text)) return 1
  return fallback
}

// Part 329: backend half of the Customer Portal description-column
// wiring request (Part 326/328 built the parser + portal UI; the
// import-side column mapping was explicitly left undone in Part 328's
// notes). An operator's spreadsheet can name these columns directly
// (`Introduction`, `Official Product Name`, `Features & Benefits`,
// `Who is it for?`, `Ingredients`) instead of hand-typing the labeled
// text into a single `description` cell -- this assembles the same
// labeled text `frontend/src/components/catalog/productDetailSections.ts`
// already knows how to parse back out, so the two sides of this feature
// (import-in, portal-display-out) agree on one label format rather than
// each inventing its own. `Product`/`Category`/`Brand` need no mapping
// here -- those are handled by the existing name/category/brand columns
// below (row.product is added as a `name` alias; category/brand already
// match a plain "Category"/"Brand" header via normalizeCsvKey).
//
// normalizeCsvKey (importCsv.ts) only lowercases + turns whitespace into
// underscores -- it does NOT strip punctuation -- so "Features & Benefits"
// becomes the row key `features_&_benefits` and "Who is it for?" becomes
// `who_is_it_for?`. A couple of punctuation-free fallbacks are also
// accepted (`features_and_benefits`, `who_is_it_for`) in case an
// operator's export tool strips punctuation from headers itself.
//
// Deliberately does NOT touch row.description: if the CSV also carries a
// plain `description` column with real content, that explicit column
// wins outright (handled by the caller, str(row.description) checked
// first) -- this function only ever supplies a description when the CSV
// has none, so an operator who already writes full descriptions by hand
// keeps doing exactly that with no behavior change.
const DESCRIPTION_COLUMN_KEYS = {
  introduction: ['introduction'],
  officialName: ['official_product_name'],
  featuresBenefits: ['features_&_benefits', 'features_and_benefits', 'features_benefits'],
  whoFor: ['who_is_it_for?', 'who_is_it_for'],
  ingredients: ['ingredients'],
} as const

function firstNonBlankColumn(row: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = str(row[key])
    if (value) return value
  }
  return ''
}

export function buildDescriptionFromColumns(row: Record<string, unknown>): string {
  const introduction = firstNonBlankColumn(row, DESCRIPTION_COLUMN_KEYS.introduction)
  const officialName = firstNonBlankColumn(row, DESCRIPTION_COLUMN_KEYS.officialName)
  const featuresBenefits = firstNonBlankColumn(row, DESCRIPTION_COLUMN_KEYS.featuresBenefits)
  const whoFor = firstNonBlankColumn(row, DESCRIPTION_COLUMN_KEYS.whoFor)
  const ingredients = firstNonBlankColumn(row, DESCRIPTION_COLUMN_KEYS.ingredients)

  // Leading, unlabeled text is read back as the intro paragraph by
  // parseProductDescription -- no "Introduction:" label needed as long
  // as it comes first, which also keeps a description built from just
  // an Introduction column (no other section columns) as plain
  // unlabeled text, identical to a hand-typed one-paragraph description.
  const parts: string[] = []
  if (introduction) parts.push(introduction)
  if (officialName) parts.push(`Official Product Name: ${officialName}`)
  if (featuresBenefits) parts.push(`Features & Benefits:\n${featuresBenefits}`)
  if (whoFor) parts.push(`Who is it for?:\n${whoFor}`)
  if (ingredients) parts.push(`Ingredients:\n${ingredients}`)
  return parts.join('\n\n')
}

// YYYY-MM-DD for today in the Cambodia business day (UTC+7, not the UTC date), matching the frontend's own
// CreatedDateFilterOptions.tsx todayIso() and the date-only shape every
// other date column here (expiry_date, discount_starts_at/ends_at) already
// stores. Used as the default for a new product's received_date when the
// CSV leaves that column blank (see normalizeProductImportRow below).
function todayIso(): string {
  return businessToday()
}

// Customer gender -- free-text CSV cell normalized to the same three
// values CustomerFormModal.tsx's dropdown writes ('male'/'female'/
// 'other'), so an imported value renders as a real selected option
// instead of an unrecognized free-text string the picker can't match.
// Blank/unrecognized -> null (unspecified), never a guess.
function normalizeContactGender(value: unknown): string | null {
  const text = lower(value)
  if (['m', 'male', 'man', 'boy'].includes(text)) return 'male'
  if (['f', 'female', 'woman', 'girl'].includes(text)) return 'female'
  if (['o', 'other', 'nonbinary', 'non-binary', 'nb'].includes(text)) return 'other'
  return null
}

// Mirrors frontend/src/utils/productGrouping.ts's normalizeProductGroupName
// exactly (trim + collapse internal whitespace + lowercase) so an import's
// "same name" decision lines up with what the Products/POS display grouping
// (buildProductGroups) will later treat as the same name.
// normalizeImageMatchKey (strip a leading path, drop the extension,
// lowercase, collapse whitespace -- so "Coca-Cola.jpg", an uploaded
// file's original name, and "coca cola", a CSV image_filename_1 value
// or a product's own name, resolve to the same key) now comes from
// importImageMatch.ts (imported above). This file used to carry its own
// second, separately-maintained copy of the exact same 4-line function
// -- imported from importImageMatch.ts under an alias specifically to
// dodge that name collision, then never actually called -- consolidated
// here so the two modules can't silently drift on what counts as "the
// same name".

const IMAGE_FILENAME_FIELDS = [
  'image_filename', 'image_filename_1', 'image_filename_2', 'image_filename_3', 'image_filename_4', 'image_filename_5',
  'image_1', 'image_2', 'image_3', 'image_4', 'image_5',
  'image_url_1', 'image_url_2', 'image_url_3', 'image_url_4', 'image_url_5',
]

// A job's uploaded images, keyed by normalized basename -> public path.
// Populated from import_job_files (kind='image'), which every image the
// operator attached to this job (via /:id/images) already has a row in --
// see routes/importJobs.ts's storeUpload. Exact-key only (fast, no
// ambiguity) -- resolveRowImagePath's first pass. matchImagesToProducts
// below covers the fuzzy/best-fit case this map alone can't.
async function loadImportJobImageMap(db: D1Compat, jobId: string): Promise<Map<string, string>> {
  const rows = await db.prepare(`
    SELECT original_name, relative_path, stored_path FROM import_job_files
    WHERE job_id = @jobId AND kind = 'image' AND status NOT IN ('rejected', 'linked_existing')
  `).all<{ original_name: string | null; relative_path: string | null; stored_path: string }>({ jobId })
  const map = new Map<string, string>()
  for (const row of rows) {
    const publicPath = `/${String(row.stored_path || '').replace(/^\/+/, '')}`
    const nameKey = normalizeImageMatchKey(row.original_name)
    const relKey = normalizeImageMatchKey(row.relative_path)
    if (nameKey && !map.has(nameKey)) map.set(nameKey, publicPath)
    if (relKey && !map.has(relKey)) map.set(relKey, publicPath)
  }
  return map
}

// Every image this job has uploaded (kind='image', not rejected), in the
// shape matchImagesToProducts needs. Reused by both the exact-key map
// above and the fuzzy/best-fit pass (computeImportImageMatch) so a single
// analyze/apply run doesn't hit import_job_files twice for the same data.
async function loadImportJobImages(db: D1Compat, jobId: string): Promise<UploadedImageRef[]> {
  const rows = await db.prepare(`
    SELECT id, original_name, relative_path, stored_path FROM import_job_files
    WHERE job_id = @jobId AND kind = 'image' AND status NOT IN ('rejected', 'linked_existing')
  `).all<{ id: number; original_name: string | null; relative_path: string | null; stored_path: string }>({ jobId })
  return rows.map((row) => ({
    id: row.id,
    originalName: row.original_name || '',
    relativePath: row.relative_path,
    publicPath: `/${String(row.stored_path || '').replace(/^\/+/, '')}`,
  }))
}

// Operator overrides recorded against a job's policy_json (see
// routes/importJobs.ts's POST /:id/images/:fileId/assign and
// POST /:id/images/resolve-limit):
//   imageOverrides: { [fileId]: rowNumber }        -- manual "this image
//     belongs to this row" assignment for an image that matched nothing
//     (or matched the wrong thing) automatically.
//   imageLimitDecisions: { [rowNumber]: fileId[] } -- which images win
//     when more than MAX_IMAGES_PER_PRODUCT matched the same row's
//     product name; overrides the engine's score-based auto-pick.
type ImagePolicyOverrides = {
  imageOverrides: Record<string, number>
  imageLimitDecisions: Record<string, Array<number | string>>
}

// A sales import earns loyalty points only when the operator explicitly
// opted in on the review screen (policy.accrue_loyalty === true). Anything
// else -- absent, false, malformed JSON -- keeps the safe historical default
// of no accrual, so a migrated ledger can never inflate point balances.
export function getSalesImportAccrueLoyalty(policyJson: string | null | undefined): boolean {
  try {
    const policy = policyJson ? JSON.parse(policyJson) : {}
    return policy?.accrue_loyalty === true
  } catch (_) {
    return false
  }
}

function getImagePolicyOverrides(policyJson: string | null | undefined): ImagePolicyOverrides {
  try {
    const policy = policyJson ? JSON.parse(policyJson) : {}
    return {
      imageOverrides: policy?.imageOverrides && typeof policy.imageOverrides === 'object' ? policy.imageOverrides : {},
      imageLimitDecisions: policy?.imageLimitDecisions && typeof policy.imageLimitDecisions === 'object' ? policy.imageLimitDecisions : {},
    }
  } catch (_) {
    return { imageOverrides: {}, imageLimitDecisions: {} }
  }
}

// Resolves the image (if any) a single CSV row should get. Two paths, in
// priority order:
// 1. An explicit image_filename_1 (etc.) column -- if it's already a
//    URL/data-URI/uploads path, use it as-is (a hosted image reference);
//    otherwise treat it as a bare filename and look it up in this job's
//    uploaded-images map.
// 2. No explicit column at all: fall back to matching the uploaded images
//    directly against the row's own product name -- this is what makes a
//    plain "drop a folder of images, no CSV image column" import work,
//    since image-only imports build their CSV rows with `name` set from
//    the image's filename (see BulkImportModal's buildImageOnlyCsv).
// Runs the full best-fit engine (exact key -> fuzzy -> per-product limit)
// against this job's uploaded images and the CSV's own rows (each row's
// `name` is the matching product, whether the row will create or update),
// then folds in any operator overrides recorded in policy_json. This is
// what powers: (a) images with no explicit image_filename_* column still
// getting attached via best-fit rather than exact-match-only, (b) the
// "Unmatched images" and "Too many images for one product" panels in the
// review UI, and (c) the auto-rename plan applied when the job commits.
export async function computeImportImageMatch(
  db: D1Compat,
  jobId: string,
  rows: ParsedCsvRow[],
  policyJson?: string | null,
): Promise<ImageMatchSummary & { rowImagePaths: Map<number, string>; rowGalleryPaths: Map<number, string[]>; renamePlan: Map<string | number, string> }> {
  const images = await loadImportJobImages(db, jobId)
  const candidates: MatchCandidateProduct[] = rows
    .map((row) => ({ id: row._rowNumber, name: str((row as Record<string, unknown>).name) }))
    .filter((c) => c.name)

  const summary = matchImagesToProducts(images, candidates)
  const overrides = getImagePolicyOverrides(policyJson)

  // Manual assignments: force-match an otherwise-unmatched (or wrongly
  // matched) image to a specific row, at score 1 (operator decision beats
  // any auto score). Pull it out of matched/unmatched first so it doesn't
  // appear twice.
  const manualIds = new Set(Object.keys(overrides.imageOverrides).map(Number))
  const filteredMatched = summary.matched.filter((m) => !manualIds.has(Number(m.image.id)))
  const filteredUnmatched = summary.unmatched.filter((img) => !manualIds.has(Number(img.id)))
  const imageById = new Map(images.map((img) => [Number(img.id), img]))
  const rowByNumber = new Map(rows.map((r) => [r._rowNumber, r]))
  for (const [fileId, rowNumber] of Object.entries(overrides.imageOverrides)) {
    const image = imageById.get(Number(fileId))
    const row = rowByNumber.get(Number(rowNumber))
    if (!image || !row) continue
    filteredMatched.push({
      image,
      productId: row._rowNumber,
      productName: str((row as Record<string, unknown>).name),
      score: 1,
      matchType: 'exact',
    })
  }

  // Limit-decision overrides: operator picked which images survive for a
  // row that had more than MAX_IMAGES_PER_PRODUCT auto-matched.
  const overLimit = summary.overLimit.map((entry) => {
    const decision = overrides.imageLimitDecisions[String(entry.productId)]
    if (!decision || !decision.length) return entry
    const keepIds = new Set(decision.map(Number))
    const winners = entry.all.filter((m) => keepIds.has(Number(m.image.id)))
    return { ...entry, winners: winners.length ? winners : entry.winners }
  })

  const overLimitProductIds = new Set(overLimit.map((e) => e.productId))
  const finalMatched = [
    ...filteredMatched.filter((m) => !overLimitProductIds.has(m.productId)),
    ...overLimit.flatMap((e) => e.winners),
  ]

  const rowImagePaths = new Map<number, string>()
  const rowGalleryPaths = new Map<number, string[]>()
  const byRow = new Map<string | number, ImageMatchSummary['matched']>()
  for (const match of finalMatched) {
    const list = byRow.get(match.productId) || []
    list.push(match)
    byRow.set(match.productId, list)
  }
  for (const [rowNumber, list] of byRow) {
    const ordered = [...list].sort((a, b) => b.score - a.score)
    if (ordered[0]) rowImagePaths.set(Number(rowNumber), ordered[0].image.publicPath)
    rowGalleryPaths.set(Number(rowNumber), ordered.map((m) => m.image.publicPath))
  }

  const renamePlan = buildAutoRenamePlan(finalMatched)

  return { matched: finalMatched, unmatched: filteredUnmatched, overLimit, rowImagePaths, rowGalleryPaths, renamePlan }
}

export function resolveRowImagePath(
  row: ParsedCsvRow,
  productName: string,
  imagesByKey: Map<string, string>,
  fuzzyFallback?: string | null,
): string | null {
  for (const field of IMAGE_FILENAME_FIELDS) {
    const raw = String((row as Record<string, unknown>)[field] ?? '').trim()
    if (!raw) continue
    if (/^data:image\//i.test(raw) || /^https?:\/\//i.test(raw) || raw.startsWith('/uploads/')) return raw
    if (raw.startsWith('uploads/')) return `/${raw}`
    const match = imagesByKey.get(normalizeImageMatchKey(raw))
    if (match) return match
  }
  const nameMatch = imagesByKey.get(normalizeImageMatchKey(productName))
  if (nameMatch) return nameMatch
  // Nothing matched exactly (no image_filename_* column resolved, and no
  // uploaded image's basename is byte-identical to the product name) --
  // fall back to the best-fit fuzzy match computeImportImageMatch already
  // worked out for this row, if any. This is the "system can automatically
  // rename/attach the images by checking what's available" path for lazy
  // CSVs and mismatched filenames.
  return fuzzyFallback || null
}

// normalizeProductGroupName now comes from lib/productDetailRule.ts (see the
// import at the top of this file) -- it is the same trim/collapse/lowercase
// rule, but owning one copy means the grouping key here can never drift from
// the one transfers, merge-duplicates and the Products page use.

async function fetchCsvText(env: Env, jobId: string): Promise<{ text: string; fileName: string } | null> {
  const db = getDb(env)
  const file = await db
    .prepare(`SELECT * FROM import_job_files WHERE job_id = @job_id AND kind = 'csv' ORDER BY id DESC LIMIT 1`)
    .get<{ stored_path: string; original_name: string }>({ job_id: jobId })
  if (!file) return null
  const object = await env.ASSETS.get(file.stored_path)
  if (!object) return null
  return { text: await object.text(), fileName: file.original_name || 'import.csv' }
}

// How many bytes one materialize window pulls from R2.
//
// Sized so a window comfortably contains far more than
// MATERIALIZE_ROWS_PER_CHUNK rows: the real file averages ~290 bytes/row, so
// 256 KB holds roughly 900 rows against a 100-row budget. Overshooting is
// nearly free (the unread remainder is simply not parsed and the next window
// re-reads from the exact byte where this one stopped), whereas undershooting
// costs an extra round trip, so the bias is deliberately generous.
const MATERIALIZE_WINDOW_BYTES = 256 * 1024

// Reads ONE byte range of the job's CSV instead of the whole object.
//
// This is the fix for the dominant CPU cost of importing a large file.
// fetchCsvText above pulls the entire object and calls `.text()` on it,
// which is a full UTF-8 decode of the whole file -- real synchronous CPU
// proportional to total size. ensureSourceRowsMaterialized called it once
// per WINDOW, so a 2.5 MB / 8,727-row file was fetched and decoded ~87
// times to parse itself once, on a Worker whose entire budget is 10ms per
// invocation.
//
// A range read decodes only the slice being parsed. A trailing partial
// multi-byte character at the end of the range decodes to U+FFFD, which is
// harmless here precisely BECAUSE of the sourceIsComplete guard: any such
// character sits inside the final, incomplete row, which the parser now
// refuses to emit and leaves to be re-read from its true byte offset.
async function fetchCsvRange(
  env: Env,
  jobId: string,
  offset: number,
  length: number,
): Promise<{ text: string; fileName: string; totalSize: number; bytesRead: number } | null> {
  const db = getDb(env)
  const file = await db
    .prepare(`SELECT * FROM import_job_files WHERE job_id = @job_id AND kind = 'csv' ORDER BY id DESC LIMIT 1`)
    .get<{ stored_path: string; original_name: string }>({ job_id: jobId })
  if (!file) return null
  const object = await env.ASSETS.get(file.stored_path, { range: { offset, length } })
  if (!object) return null
  const buffer = await object.arrayBuffer()
  // `size` on a ranged result is the FULL object size, which is what decides
  // whether this slice reaches EOF.
  const totalSize = Number((object as { size?: number }).size ?? 0)
  return {
    // ignoreBOM (confusingly named: it means "do NOT consume the BOM") keeps
    // a leading U+FEFF in the decoded string. Without it the decoder ATE the
    // BOM before ensureSourceRowsMaterialized's stripBom could measure it, so
    // bomBytes computed 0 while the raw file still carried 3 BOM bytes -- the
    // persisted byte cursor came up 3 bytes short and the SECOND window
    // re-read the last 3 bytes of the previous row, emitting them as a
    // phantom one-field row (production: the "48" product every BOM-prefixed
    // catalog upload gained at the first window boundary; total_rows 12,094
    // for a 12,093-row file, 8,728 for the 8,727-row one).
    text: new TextDecoder('utf-8', { ignoreBOM: true, fatal: false }).decode(buffer),
    fileName: file.original_name || 'import.csv',
    totalSize,
    bytesRead: buffer.byteLength,
  }
}

const CSV_BYTE_ENCODER = new TextEncoder()

/** Byte length of a decoded prefix -- converts a char offset back to bytes. */
function byteLengthOf(text: string): number {
  return CSV_BYTE_ENCODER.encode(text).length
}

// ---------------------------------------------------------------------------
// Materialization: parses the job's CSV into import_job_source_rows ONCE per
// job, in small resumable windows, so analyze/apply never need to re-fetch
// or re-parse the raw file per chunk again -- see migration
// 0012_import_job_source_rows.sql's header for the full "why". Sits between
// fetchCsvText (raw R2 read) and runImportAnalyze/runImportApply (which now
// read exclusively from the materialized table via readMaterializedWindow/
// readAllMaterializedRows below).

type MaterializeState = {
  charOffset: number
  // Byte offset of charOffset within the stored CSV.
  //
  // charOffset alone is not enough to resume from a RANGED read: for UTF-8
  // (and this catalog is full of Khmer, which is 3 bytes per character) a
  // character offset and a byte offset are different numbers, and R2 ranges
  // are expressed in bytes. Tracked alongside rather than replacing
  // charOffset so an in-flight job written by the previous build still
  // resumes correctly -- see ensureSourceRowsMaterialized's fallback.
  byteOffset?: number
  inQuotes: boolean
  headers: string[] | null
  rawRowIndex: number // total raw CSV rows consumed so far (header + every data/blank row) -- gives each persisted row its true original CSV line number, matching parseCsvRows' `index + 1`
  rowsWritten: number // count of non-blank data rows persisted so far -- this run's `sequence` cursor into import_job_source_rows
  delimiter: string
  // Real gap closed here (Part 316, following up Part 315's frontend-only
  // fix): the backend's own csvValuesToRow silently drops any column whose
  // header is blank, same bug the frontend's parseCsvRows had. Detected
  // once, at header-parse time, from state.headers -- these are the
  // 1-based column indexes with a blank header, BEFORE we know whether any
  // of them actually carry data (that's confirmed incrementally below,
  // since the backend never has the whole file in memory at once).
  blankHeaderColumns?: number[]
  // Accumulates, across however many materialize windows this job takes,
  // which of blankHeaderColumns actually had a non-blank value in at least
  // one data row seen so far. Only columns that end up in here (once
  // materialize is done) are real warnings -- a blank header with no data
  // under it is a harmless ragged-edge spare column, not a bug.
  blankHeaderColumnsWithData?: number[]
  // Computed once at header-parse time, from the normalized header row --
  // see findDuplicateHeaderKeys' own comment for the two cases this
  // catches (exact-same-key collision, and Excel's `.1`/`.2` re-export
  // suffix artifact).
  duplicateHeaderKeys?: string[]
  // Sales templates use a compact multi-line invoice contract: only the
  // first item row repeats receipt/customer/order fields and following
  // rows leave them blank. Persist the last explicit receipt across the
  // 100-row materialization windows so a continuation row on the next
  // Worker invocation is still assigned to the same order in O(n) time.
  salesLastGroupKey?: string
  // What each quantity column's cells prove about the comma, gathered over the whole file (importQuantities.ts).
  quantityEvidence?: QuantityEvidenceByColumn
  dateEvidence?: DateOrderEvidence
}

// Kept separate from ROWS_PER_IMPORT_CHUNK: a materialize window only
// parses + does one INSERT OR REPLACE per row (no classify, no image-match,
// no branch resolution, no 1-3-statements-per-row apply logic), so per-row
// it's cheaper than analyze/apply's own chunk work. This was held at 100
// for the old Workers Free 10ms CPU limit. The production account is now on
// Paid with cpu_ms=300000, so use the same measured 600-row window as the
// heavier classify/apply phase. That removes five out of every six queue
// round-trips for the 12k/21k migration files while keeping each D1 write
// split by runD1BatchInChunks. Lower it again only if production telemetry
// shows a materialization-specific CPU failure.
const MATERIALIZE_ROWS_PER_CHUNK = 600

async function getMaterializeState(db: D1Compat, jobId: string): Promise<{ state: MaterializeState; done: boolean; type: ImportType | null }> {
  const row = await db.prepare(`SELECT type, materialize_state_json, materialize_done FROM import_jobs WHERE id = @id`)
    .get<{ type: ImportType; materialize_state_json: string | null; materialize_done: number }>({ id: jobId })
  let state: MaterializeState = { charOffset: 0, byteOffset: 0, inQuotes: false, headers: null, rawRowIndex: 0, rowsWritten: 0, delimiter: ',' }
  try {
    if (row?.materialize_state_json) state = { ...state, ...JSON.parse(row.materialize_state_json) }
  } catch { /* keep default -- treat as not-yet-started */ }
  return { state, done: Boolean(row?.materialize_done), type: row?.type || null }
}

async function saveMaterializeState(db: D1Compat, jobId: string, state: MaterializeState, done: boolean): Promise<void> {
  await db.prepare(`UPDATE import_jobs SET materialize_state_json = @state, materialize_done = @done, updated_at = CURRENT_TIMESTAMP WHERE id = @id`)
    .run({ id: jobId, state: JSON.stringify(state), done: done ? 1 : 0 })
}

// Called by routes/importJobs.ts whenever a NEW CSV is uploaded to a job
// (fetchCsvText always reads the LATEST uploaded file) -- without this, a
// re-uploaded file would silently keep using the FIRST file's already-
// materialized rows. A no-op (cheap DELETE matching nothing) for a job that
// was never materialized yet, so it's safe to call unconditionally on every
// CSV upload rather than needing the caller to first check.
export async function resetMaterializeState(db: D1Compat, jobId: string): Promise<void> {
  await db.staging.prepare(`DELETE FROM import_job_source_rows WHERE job_id = @id`).run({ id: jobId })
  await db.prepare(`UPDATE import_jobs SET materialize_state_json = NULL, materialize_done = 0 WHERE id = @id`).run({ id: jobId })
}

// One bounded window of parsing per call -- see parseDelimitedRowsWindow's
// header. Returns true if THIS invocation's budget went to materializing
// and the caller must return immediately (a continuation message of the
// same `kind` has already been queued, whether or not this window happened
// to be the last one -- always handing off to a fresh invocation rather
// than falling through into classify work in the same call keeps every
// invocation's CPU cost to one bounded thing). Returns false only when
// materialize_done was ALREADY true on entry (the common-case, cheap
// no-op check) -- the caller then proceeds to read import_job_source_rows.
async function ensureSourceRowsMaterialized(env: Env, db: D1Compat, jobId: string, kind: 'analyze' | 'apply'): Promise<boolean> {
  const { state, done, type } = await getMaterializeState(db, jobId)
  if (done) return false

  // A job that began materializing under the previous build has a
  // charOffset but no byteOffset. Deriving one would need the whole file
  // decoded, which is exactly the cost being removed, so instead such a job
  // restarts materialization from the top: import_job_source_rows is
  // rewritten by sequence anyway, and re-parsing is cheap next to getting a
  // resumed offset wrong. Only affects jobs mid-materialize across a deploy.
  if (state.byteOffset == null) {
    if (state.charOffset !== 0) {
      await db.staging.prepare(`DELETE FROM import_job_source_rows WHERE job_id = @id`).run({ id: jobId })
    }
    state.byteOffset = 0
    state.charOffset = 0
    state.inQuotes = false
    state.headers = null
    state.rawRowIndex = 0
    state.rowsWritten = 0
    state.salesLastGroupKey = undefined
    state.quantityEvidence = undefined
    state.dateEvidence = undefined
  }

  // A sales job caught mid-materialization across this deployment may
  // already have persisted rows without the new inherited key. Restart it
  // once instead of mixing old and new grouping rules in one review seal.
  if (type === 'sales' && state.rowsWritten > 0 && state.salesLastGroupKey === undefined) {
    await db.staging.prepare(`DELETE FROM import_job_source_rows WHERE job_id = @id`).run({ id: jobId })
    state.byteOffset = 0
    state.charOffset = 0
    state.inQuotes = false
    state.headers = null
    state.rawRowIndex = 0
    state.rowsWritten = 0
    state.salesLastGroupKey = ''
  }
  if (type === 'sales' && state.rowsWritten === 0 && state.salesLastGroupKey === undefined) {
    state.salesLastGroupKey = ''
  }

  // Read ONE range rather than the whole object. `windowStart` is a byte
  // offset into the STORED file, which is why the BOM has to be handled by
  // byte count below rather than by stripping the decoded string on every
  // window -- stripping mid-file would shift every subsequent offset.
  let windowBytes = MATERIALIZE_WINDOW_BYTES
  let csv = await fetchCsvRange(env, jobId, state.byteOffset, windowBytes)
  if (!csv) throw new Error('No CSV file uploaded for this job')

  let source = csv.text
  let bomBytes = 0
  if (state.byteOffset === 0) {
    const stripped = stripBom(source)
    // stripBom removes the U+FEFF character; as UTF-8 that is 3 bytes, and
    // the byte cursor has to account for them or every later range is
    // misaligned by three.
    bomBytes = byteLengthOf(source) - byteLengthOf(stripped)
    source = stripped
    if (!state.headers) state.delimiter = detectCsvDelimiter(source)
  }

  // True only when this slice genuinely reaches the end of the object. When
  // false the parser must not flush a trailing partial row -- see
  // parseDelimitedRowsWindow's sourceIsComplete.
  let reachedEof = state.byteOffset + csv.bytesRead >= csv.totalSize
  let window = parseDelimitedRowsWindow(source, state.delimiter, 0, state.inQuotes, MATERIALIZE_ROWS_PER_CHUNK, reachedEof)

  // A single row longer than the whole window would parse to zero rows and
  // the job would never advance. Widen and retry rather than spin: real
  // exports do contain enormous description cells, and a silent stall is
  // far worse than one extra read.
  while (!window.rows.length && !reachedEof) {
    windowBytes *= 4
    const wider = await fetchCsvRange(env, jobId, state.byteOffset, windowBytes)
    if (!wider) break
    csv = wider
    source = state.byteOffset === 0 ? stripBom(csv.text) : csv.text
    reachedEof = state.byteOffset + csv.bytesRead >= csv.totalSize
    window = parseDelimitedRowsWindow(source, state.delimiter, 0, state.inQuotes, MATERIALIZE_ROWS_PER_CHUNK, reachedEof)
  }

  // The parser reports a CHARACTER offset into this slice; the cursor we
  // persist is a BYTE offset into the file. They differ for any non-ASCII
  // content, and this catalog is full of Khmer.
  const consumedBytes = byteLengthOf(source.slice(0, window.nextIndex))
  const nextByteOffset = state.byteOffset + bomBytes + consumedBytes

  let rawRows = window.rows
  let rawIndex = state.rawRowIndex
  if (!state.headers) {
    // First raw row of the file is the header -- consumed here exactly
    // once (never itself persisted to import_job_source_rows), same as
    // parseCsvRows treating rows[0] as headers. Guarded by rawRows.length
    // for the edge case of a window that starts (and, for a tiny/empty
    // file, ends) with zero rows -- state.headers still needs to become a
    // (possibly empty) array so this branch doesn't run again next window.
    state.headers = rawRows.length ? normalizeCsvHeaders(rawRows[0]) : []
    state.blankHeaderColumns = findBlankHeaderIndexes(state.headers)
    state.blankHeaderColumnsWithData = state.blankHeaderColumnsWithData || []
    state.duplicateHeaderKeys = findDuplicateHeaderKeys(state.headers)
    if (rawRows.length) {
      rawRows = rawRows.slice(1)
      rawIndex += 1
    }
  }

  const statements: Array<{ sql: string; params: Record<string, unknown> }> = []
  let sequence = state.rowsWritten
  // Confirm, incrementally across every window this job takes, which of
  // this file's blank-header columns actually carry data -- see
  // blankHeaderColumnsWithData's own comment on MaterializeState. Only
  // columns still unconfirmed are worth checking each row; skips the work
  // entirely on the (common) case of a file with no blank headers at all.
  const stillUncheckedBlankColumns = (state.blankHeaderColumns || []).filter(
    (col) => !(state.blankHeaderColumnsWithData || []).includes(col),
  )
  for (const values of rawRows) {
    rawIndex += 1
    if (stillUncheckedBlankColumns.length) {
      for (let i = stillUncheckedBlankColumns.length - 1; i >= 0; i -= 1) {
        const col = stillUncheckedBlankColumns[i]
        if (String(values[col - 1] ?? '').trim() !== '') {
          state.blankHeaderColumnsWithData = [...(state.blankHeaderColumnsWithData || []), col]
          stillUncheckedBlankColumns.splice(i, 1)
        }
      }
    }
    const parsedRow = csvValuesToRow(values, state.headers, rawIndex)
    if (!hasParsedCsvRowContent(parsedRow)) continue // matches parseCsvRows' blank-row skip -- sequence must stay contiguous over non-blank rows only
    if (sequence >= MAX_SYNC_ROWS) {
      // Never a part of a file as if it were the whole. The state is not saved, so another try ends here again.
      await markJobFailed(db, jobId, IMPORT_FILE_TOO_LONG)
      return true
    }
    if (type === 'sales') {
      const explicitGroupKey = str(parsedRow.receipt_number || parsedRow.order_reference)
      if (explicitGroupKey) {
        state.salesLastGroupKey = explicitGroupKey
      } else if (state.salesLastGroupKey) {
        // Internal only: never part of the user-facing template and never
        // written to sales. It seals the file-order inheritance decision
        // once, before analyze/review/apply retries can diverge.
        parsedRow._sales_group_key = state.salesLastGroupKey
      }
    }
    state.quantityEvidence = addRowQuantityEvidence(state.quantityEvidence ?? {}, parsedRow)
    state.dateEvidence = addRowDateEvidence(state.dateEvidence ?? {}, parsedRow, importDateColumns(type))
    statements.push({
      sql: `INSERT OR REPLACE INTO import_job_source_rows (job_id, sequence, row_number, data_json) VALUES (@job_id, @sequence, @row_number, @data_json)`,
      params: { job_id: jobId, sequence, row_number: rawIndex, data_json: JSON.stringify(parsedRow) },
    })
    sequence += 1
  }
  // db.staging: import_job_source_rows lives in the import-staging DB (see
  // lib/db.ts). This batch is staging-only -- nothing operational rides it.
  if (statements.length) await runD1BatchInChunks(db.staging, statements)

  // The byte cursor is what the next range read resumes from. charOffset is
  // still tracked because it is what the parser speaks, but it is now an
  // offset within a SLICE, so it is only meaningful together with byteOffset.
  state.byteOffset = nextByteOffset
  state.charOffset = window.nextIndex
  state.inQuotes = window.nextInQuotes
  state.rawRowIndex = rawIndex
  state.rowsWritten = sequence
  await saveMaterializeState(db, jobId, state, window.done)
  await dispatchImportWork(env, { jobId, kind })
  return true
}

// Cheap metadata read for a materialized job -- no row data, just counts
// and the fields analyze/apply need alongside the rows themselves. Replaces
// fetchDecidedRows for these two callers (loadAndClassify's bounded preflight
// sample still uses fetchDecidedRows directly -- see that function's own
// "NOT chunked" comment, unaffected by any of this).
async function fetchMaterializedMeta(db: D1Compat, jobId: string): Promise<{ type: ImportType; policyJson: string | null; fileName: string; totalRows: number } | null> {
  const job = await db.prepare(`SELECT type, policy_json FROM import_jobs WHERE id = @id`).get<{ type: ImportType; policy_json: string | null }>({ id: jobId })
  if (!job) return null
  const fileRow = await db.prepare(`SELECT original_name FROM import_job_files WHERE job_id = @job_id AND kind = 'csv' ORDER BY id DESC LIMIT 1`)
    .get<{ original_name: string | null }>({ job_id: jobId })
  const countRow = await db.staging.prepare(`SELECT COUNT(*) AS n FROM import_job_source_rows WHERE job_id = @id`).get<{ n: number }>({ id: jobId })
  return { type: job.type, policyJson: job.policy_json, fileName: fileRow?.original_name || 'import.csv', totalRows: countRow?.n || 0 }
}

// "1,200" becomes 1200 only when the whole file proves the comma, and "03/04/2026" a day only when it proves the order; the
// proof is read only when a row needs it.
async function settleMaterializedCells(db: D1Compat, jobId: string, rows: ParsedCsvRow[], type?: ImportType): Promise<ParsedCsvRow[]> {
  const dates = importDateColumns(type)
  if (!rows.some((row) => rowHasGroupedQuantity(row) || rowHasShortDate(row, dates))) return rows
  const { quantityEvidence, dateEvidence } = (await getMaterializeState(db, jobId)).state
  return rows.map((row) => settleDateRow(settleQuantityRow(row, quantityEvidence ?? {}), dateEvidence ?? {}, dates))
}

// Bounded window read -- what analyze/apply's per-chunk classify pass runs
// against. A plain indexed SELECT (I/O-bound) over already-normalized rows,
// replacing the old decided.rows.slice(cursor, cursor+N) over a freshly
// reparsed full file.
async function readMaterializedWindow(db: D1Compat, jobId: string, cursor: number, limit: number, decisions: Record<string, RowDecision>, type: ImportType): Promise<ParsedCsvRow[]> {
  const rows = await db.staging.prepare(`SELECT data_json FROM import_job_source_rows WHERE job_id = @id AND sequence >= @cursor AND sequence < @end ORDER BY sequence ASC`)
    .all<{ data_json: string }>({ id: jobId, cursor, end: cursor + limit })
  return settleMaterializedCells(db, jobId, rows.map((r) => {
    const row = JSON.parse(r.data_json) as ParsedCsvRow
    return applyDecision(row, decisions[String(row._rowNumber)])
  }), type)
}

/** How the matched rows of a window were judged when the file was read: row number -> plannedMode. */
async function readJudgedModes(db: D1Compat, jobId: string, rows: ParsedCsvRow[]): Promise<Map<number, string | null>> {
  if (!rows.length) return new Map()
  const judged = await db.staging.prepare(`SELECT row_number, json_extract(result_json,'$.plannedMode') AS mode FROM import_job_rows
      WHERE job_id=@id AND phase='analyze' AND action='update' AND row_number BETWEEN @first AND @last`)
    .all<{ row_number: number; mode: string | null }>({ id: jobId, first: Math.min(...rows.map((row) => row._rowNumber)), last: Math.max(...rows.map((row) => row._rowNumber)) })
  return new Map(judged.map((row) => [Number(row.row_number), row.mode]))
}

/** At most this many rows are judged again for the step before applying; beyond it the step shows them as they were read. */
const JUDGED_AGAIN_LIMIT = 600

/**
 * What a person's choices on a products file change in other words than the stored reading has: the rows with a way of their
 * own, and the other rows of a product one of whose rows is left out.
 */
export async function judgeChosenRows(db: D1Compat, jobId: string, policyJson: string | null | undefined): Promise<ImportRowResult[]> {
  const decisions = getDecisionMap(policyJson)
  const numbered = (wanted: (decision: RowDecision) => boolean) => JSON.stringify(Object.entries(decisions).filter(([, decision]) => decision && wanted(decision)).map(([row]) => Number(row)))
  const skipped = numbered((decision) => decision.action === 'skip')
  const own = numbered((decision) => decision.action !== 'skip' && Boolean(decision.field_overrides && Object.keys(decision.field_overrides).length))
  if (skipped === '[]' && own === '[]') return []
  const sources = await db.staging.prepare(`SELECT data_json FROM import_job_source_rows WHERE job_id=@id AND row_number IN (
      SELECT row_number FROM import_job_rows WHERE job_id=@id AND phase='analyze' AND action='update' AND row_number NOT IN (SELECT value FROM json_each(@skipped))
        AND (row_number IN (SELECT value FROM json_each(@own)) OR json_extract(result_json,'$.existingId') IN (
          SELECT json_extract(result_json,'$.existingId') FROM import_job_rows WHERE job_id=@id AND phase='analyze' AND row_number IN (SELECT value FROM json_each(@skipped)))))
      ORDER BY sequence LIMIT ${JUDGED_AGAIN_LIMIT}`).all<{ data_json: string }>({ id: jobId, skipped, own })
  if (!sources.length) return []
  const rows = await settleMaterializedCells(db, jobId, sources.map((source) => JSON.parse(source.data_json) as ParsedCsvRow))
  return classifyProducts(db, rows.map((row) => applyDecision(row, decisions[String(row._rowNumber)])), jobId, policyJson, new Map(), await readJudgedModes(db, jobId, rows))
}

// Full-file read -- still needed for the handful of genuinely cross-row
// computations (sales' order_reference grouping, products' image-match
// candidate list) that can't be windowed without changing their results
// (see ImportChunkState's own comments on both). Meaningfully cheaper than
// before (JSON.parse over already-normalized small per-row blobs, no CSV
// char-scan, no repeated NFC-normalize) but still O(total rows) in one
// invocation -- the one remaining place a sufficiently large + sufficiently
// wide file could still risk the CPU budget on products/sales imports
// specifically. Not chunked further in this pass; see progress.md.
async function readAllMaterializedRows(db: D1Compat, jobId: string, decisions: Record<string, RowDecision>): Promise<ParsedCsvRow[]> {
  const rows = await db.staging.prepare(`SELECT data_json FROM import_job_source_rows WHERE job_id = @id ORDER BY sequence ASC`).all<{ data_json: string }>({ id: jobId })
  return rows.map((r) => {
    const row = JSON.parse(r.data_json) as ParsedCsvRow
    return applyDecision(row, decisions[String(row._rowNumber)])
  })
}

function applyDecision(row: ParsedCsvRow, decision: RowDecision | undefined): ParsedCsvRow {
  if (!decision) return row
  const next: ParsedCsvRow = { ...row }
  if (decision.field_overrides && typeof decision.field_overrides === 'object') {
    for (const [key, value] of Object.entries(decision.field_overrides)) {
      next[key] = value
    }
  }
  return next
}

function getDecisionMap(policyJson: string | null | undefined): Record<string, RowDecision> {
  try {
    const policy = policyJson ? JSON.parse(policyJson) : {}
    const decisions = policy?.decisionsByRowNumber
    return decisions && typeof decisions === 'object' ? decisions : {}
  } catch (_) {
    return {}
  }
}

// Per-field CSV merge/conflict-decision system, ported from
// backend/src/routes/contacts.ts's resolveFieldValue/normalizeFieldRule.
// The frontend (ContactImportModal.tsx) already sends { conflictMode,
// fieldRules } as part of the job's `policy` at creation time -- this was
// previously stored in import_jobs.policy_json (alongside
// decisionsByRowNumber, which getDecisionMap above already reads) but never
// read back out, so classifyContacts always did a blind full-row overwrite
// on every matched row regardless of what the operator picked in the modal.
// This is the "per-FIELD merge/conflict-decision system isn't ported" gap
// flagged at the top of routes/contacts.ts.
type ContactFieldRule = 'keep_existing' | 'use_imported' | 'merge_blank_only' | 'clear_value'
type ContactConflictMode = 'skip' | 'merge' | 'overwrite'

function normalizeContactFieldRule(value: unknown, fallback: ContactFieldRule): ContactFieldRule {
  const rule = String(value || fallback || '').trim().toLowerCase()
  return (['keep_existing', 'use_imported', 'merge_blank_only', 'clear_value'] as string[]).includes(rule)
    ? (rule as ContactFieldRule)
    : fallback
}

// Mirrors resolveFieldValue exactly: merge_blank_only keeps the existing
// value unless it's falsy (null/''/0), in which case the imported value
// fills the gap -- it does NOT mean "never touch existing data".
function resolveContactFieldValue(key: string, existingValue: unknown, incomingValue: unknown, cell: ContactCell, rule: unknown, defaultRule: ContactFieldRule): unknown {
  const effectiveRule = normalizeContactFieldRule(rule, defaultRule)
  const existing = existingValue ?? null
  const incoming = incomingValue ?? null
  if (cell === 'missing') return existing
  if (effectiveRule === 'clear_value') return null
  // A new note replaces the old one, an empty cell is not a new note. Emptying notes on purpose is the 'clear_value' rule.
  if (key === 'notes' && !str(incoming)) return existing
  if (effectiveRule === 'use_imported') return incoming
  if (effectiveRule === 'keep_existing') return existing
  return existing || incoming
}

/**
 * What a file says about one value. 'missing': it has no such column (also: the cell was hidden, or holds something that cannot be
 * read), so the saved value stays, whatever the rule.
 */
type ContactCell = 'missing' | 'empty' | 'filled'

/**
 * A saved contact (`base`) after one row of a file, value by value. The address cell holds a whole set of options. The first one goes
 * along with a new value of the contact only where it holds the contact's own old value: another number or name in it is somebody
 * else's. An extra option of the file changes the saved one that it means, in the parts whose columns the file has.
 * `laterRow`: another row of this file was put into `base` before; an empty cell does not undo what that row said.
 * `tooMany`: the options the contact would have when it has no room for them; the row is refused, nothing is cut.
 */
function mergeContactRow(
  base: Record<string, unknown>, data: Record<string, unknown>, row: ParsedCsvRow, state: ImportedContactState, mode: ContactOptionMode,
  policy: { conflictMode: ContactConflictMode; fieldRules: Record<string, unknown> }, mayEmpty: (field: string, values?: number) => boolean, laterRow = false,
): { merged: Record<string, unknown>; tooMany: number } {
  // Emptying a saved value takes the person's word for exactly that field (contactValuesToEmpty).
  const settle = (key: string, saved: unknown, value: unknown) => (!str(value) && str(saved) && !mayEmpty(key) ? saved : value)
  const defaultRule: ContactFieldRule = policy.conflictMode === 'overwrite' ? 'use_imported' : 'merge_blank_only'
  const street = mode === 'area' ? 'area' : 'address'
  const setRule = (str(row.contact_options) && policy.fieldRules.contact_options) || policy.fieldRules[street]
  const take = (key: string, saved: unknown, value: unknown, fromSet = state.wholeSet): unknown => {
    const own = key in row
    const cell: ContactCell = value != null && value !== '' && (own || fromSet) ? 'filled' : own && !str(row[key]) && !laterRow ? 'empty' : 'missing'
    return settle(key, saved, resolveContactFieldValue(key, saved, value, cell, own ? policy.fieldRules[key] : setRule, defaultRule))
  }
  const merged: Record<string, unknown> = {}
  for (const key of Object.keys(data)) {
    if (key !== 'address') merged[key] = take(key, base[key], data[key])
  }
  const { first: saved, others: savedOthers } = readSavedOptions(base, mode)
  const same = (one: readonly NormalizedContactOption[], two: readonly NormalizedContactOption[]) => JSON.stringify(one) === JSON.stringify(two)
  if (state.wholeSet) {
    const [first, ...others] = state.options
    merged.address = saved && same([saved, ...savedOthers], state.options) ? base.address
      : resolveContactFieldValue('address', base.address, data.address, 'filled', setRule, defaultRule)
    if (merged.address !== data.address) return { merged, tooMany: 0 }
    // What the set has fewer of. Its first option and the address of a delivery contact are counted by name (emptiedContactFields), all but the label.
    const has = (options: NormalizedContactOption[], part: keyof NormalizedContactOption) => options.filter((option) => option[part] && !(mode === 'area' && isDeliveryAddressOption(option))).length
    const fewer = (['name', 'phone', 'email', 'address', 'area'] as const).reduce((sum, part) => sum + Math.max(0, has(savedOthers, part) - has(others, part)),
      Math.max(0, has([...(saved ? [saved] : []), ...savedOthers], 'label') - has(state.options, 'label')))
    if (emptiedContactFields(base, { ...base, address: storeContactOptions([first, ...others]) }, mode).some((field) => !mayEmpty(field)) || (fewer && !mayEmpty('contact_options', fewer))) {
      // The set is not taken, so neither is the number, email or area that came from it: only what the columns of the file say.
      merged.address = base.address
      for (const key of ['phone', 'email', 'area', 'contact_person']) {
        if (key in data) merged[key] = take(key, base[key], (key === 'phone' ? formatPhoneP8(str(row.phone)) : str(row[key])) || null, false)
      }
    }
    return { merged, tooMany: merged.address === data.address && state.options.length > CONTACT_OPTION_LIMIT ? state.options.length : 0 }
  }

  const sameValue = (part: string, one: unknown, two: unknown) => (part === 'phone' ? canonicalizePhone(one) === canonicalizePhone(two) : str(one) === str(two))
  const columns = [['phone', 'phone'], mode === 'area' ? ['area', 'area'] : ['email', 'email'], ...('contact_person' in data ? [['name', 'contact_person']] : [])] as Array<['phone' | 'email' | 'area' | 'name', string]>
  // A contact without a saved option gets its first one from its columns, as the contact window does.
  const first = saved ? { ...saved } : normalizeContactOption(Object.fromEntries(columns.map(([part, column]) => [part, merged[column]])), mode)
  if (saved) {
    const isOwn = (part: 'phone' | 'email' | 'area' | 'name', column: string) => sameValue(part, saved[part], base[column])
    const allOwn = columns.every(([part, column]) => !saved[part] || isOwn(part, column)) && ('contact_person' in data || !saved.name)
    for (const [part, column] of columns) {
      if (!sameValue(part, merged[column], base[column]) && (saved[part] ? isOwn(part, column) : allOwn)) first[part] = str(merged[column]) || null
    }
  }
  if (!('contact_person' in data)) first.name = str(take('contact_person', saved?.name ?? null, str(row.contact_person) || null)) || null
  if (mode === 'address') first.address = str(take('address', saved?.address ?? null, state.place)) || null

  // The address of a delivery contact is a column of its own, kept as one of the extra options.
  const placeAt = mode === 'area' ? savedOthers.findIndex(isDeliveryAddressOption) : -1
  const address = importedDeliveryAddress(row, mode)
  const place = mode === 'area' ? str(take('address', savedOthers[placeAt]?.area ?? null, placeAt < 0 && address === str(first.area) ? null : address)) : ''
  const kept = savedOthers.flatMap((option, index) => (index !== placeAt ? [option] : place ? [{ ...option, area: place }] : []))
  const taken = takeExtraOptions(kept, first, row, mode, normalizeContactFieldRule(policy.fieldRules.contact_options, defaultRule), laterRow, (value) => settle('contact_options', value, null) as string | null)
  const others = place && placeAt < 0 && !taken.some((option) => isDeliveryAddressOption(option) && option.area === place)
    ? [...taken, normalizeContactOption({ label: DELIVERY_ADDRESS_LABEL, area: place }, mode)] : taken

  const newOwn = !saved && Boolean((!('contact_person' in data) && first.name) || (mode === 'address' && first.address))
  if ((saved ? same([first], [saved]) : !newOwn) && same(others, savedOthers)) {
    merged.address = base.address ?? null
    return { merged, tooMany: 0 }
  }
  // A row that brings only extra options has its phone from the first of them: that is no option of its own.
  const [firstTaken] = taken
  const onlyExtra = !saved && !newOwn && Boolean(firstTaken) && (['name', 'phone', 'email', 'address', 'area'] as const).every((part) => !first[part] || first[part] === firstTaken[part])
  const options = [...(onlyExtra ? [] : [{ ...first, label: first.label ?? 'Default' }]), ...others]
  merged.address = storeContactOptions(options)
  // An older contact can hold more than the window has room for: it keeps them, a file only never adds to them.
  return { merged, tooMany: options.length > Math.max(CONTACT_OPTION_LIMIT, savedOthers.length + (saved ? 1 : 0)) ? options.length : 0 }
}

/**
 * The extra options after a row. An option of the file means the saved one that says the same, else the one with its number, else the
 * one with its label. The N of its columns decides only when nothing in it speaks of somebody else: the window counts otherwise, and
 * nobody sees the places while filling in a file. An option that means no saved one is added. "Merge" adds them only to a contact
 * that has none.
 */
function takeExtraOptions(
  saved: NormalizedContactOption[], own: NormalizedContactOption, row: ParsedCsvRow, mode: ContactOptionMode, rule: ContactFieldRule, laterRow: boolean, empty: (value: string | null) => string | null,
): NormalizedContactOption[] {
  const isAddress = (option: NormalizedContactOption) => mode === 'area' && isDeliveryAddressOption(option)
  if (rule === 'keep_existing' || (rule === 'merge_blank_only' && !saved.every(isAddress))) return saved
  type Part = 'label' | 'name' | 'phone' | 'email' | 'address' | 'area'
  const parts: Part[] = mode === 'area' ? ['label', 'name', 'phone', 'area'] : ['label', 'name', 'phone', 'email', 'address']
  const plain = (part: Part, text: string | null) => (part === 'phone' && canonicalizePhone(text)) || lower(str(text))
  const isSame = (part: Part, one: string | null, two: string | null) => plain(part, one) === plain(part, two)
  const said = Array.from({ length: CONTACT_OPTION_LIMIT }, (_, index) => parts.filter((part) => `contact_${part}_${index + 1}` in row)
    .map((part): [Part, string] => [part, rule === 'clear_value' ? '' : str(row[`contact_${part}_${index + 1}`])]))
  const filled = said.map((cells) => cells.filter(([, text]) => text))
  const says = (cells: Array<[Part, string]>, option: NormalizedContactOption, which: readonly Part[]) => which.every((part) => cells.some(([name, text]) => name === part && isSame(part, text, option[part])))

  const meant = new Map<number, number>()
  const free = () => saved.map((_, at) => at).filter((at) => ![...meant.values()].includes(at))
  const places = saved.map((_, at) => at).filter((at) => !isAddress(saved[at]))
  // An option that only repeats the contact's own one, or another one of the row, brings nothing.
  const isRepeat = (cells: Array<[Part, string]>, index: number) => cells.every(([part, text]) => isSame(part, text, own[part])) || filled.findIndex((other) => JSON.stringify(other) === JSON.stringify(cells)) < index
  const open = new Set(filled.flatMap((cells, index) => (cells.length && !isRepeat(cells, index) ? [index] : [])))
  const find = (isMeant: (cells: Array<[Part, string]>, option: NormalizedContactOption) => boolean, onlyOne = false) => {
    for (const index of [...open]) {
      const found = free().filter((at) => isMeant(filled[index], saved[at]))
      const at = found.includes(places[index]) ? places[index] : onlyOne && found.length > 1 ? undefined : found[0]
      if (at === undefined) continue
      meant.set(index, at)
      open.delete(index)
    }
  }
  find((cells, option) => cells.every(([part, text]) => isSame(part, text, option[part])))
  for (const which of [['phone', 'label'], ['phone', 'name'], ['phone']] as const) find((cells, option) => says(cells, option, which))
  find((cells, option) => says(cells, option, ['label']), true)
  for (const [index, cells] of filled.entries()) {
    const at = places[index]
    if (at === undefined || !free().includes(at) || (cells.length && !open.has(index))) continue
    const speaksOfAnother = cells.some(([part, text]) => (part === 'phone' || (['label', 'name'].includes(part) && cells.length > 1)) && saved[at][part] && !isSame(part, text, saved[at][part]))
    if (speaksOfAnother) continue
    meant.set(index, at)
    open.delete(index)
  }

  const options: NormalizedContactOption[] = saved.map((option) => ({ ...option }))
  for (const [index, cells] of said.entries()) {
    const at = meant.get(index)
    if (at === undefined && !open.has(index)) continue
    const option = at === undefined ? normalizeContactOption({}, mode) : options[at]
    for (const [part, text] of cells) {
      if (!text) option[part] = laterRow ? option[part] : empty(option[part])
      else if (part !== 'phone') option[part] = text
      else if (!isSame(part, text, option.phone)) option.phone = formatPhoneP8(text)
    }
    if (at === undefined) options.push(option)
  }
  return options.filter((option) => option.address || hasContactOptionData(option, mode))
}

/** The refusal of a row whose contact options do not fit; when only the address of a delivery contact is too much, it says so. */
function contactOptionsRefusal(count: number, row: ParsedCsvRow, mode: ContactOptionMode): Pick<ImportRowResult, 'action' | 'code' | 'message' | 'params'> {
  const limit = CONTACT_OPTION_LIMIT
  const bringsOptions = Object.keys(row).some((key) => /^contact_\w+_\d$/.test(key) && str(row[key]))
  return importedDeliveryAddress(row, mode) && !bringsOptions
    ? { action: 'error', code: 'contact_address_no_place', message: 'This contact already has three options. Remove one, or leave the address out.', params: {} }
    : { action: 'error', code: 'contact_options_too_many', message: `With this row the contact would have ${count} options. There is room for ${limit}. Remove some from the row.`, params: { count, limit } }
}

/** The values of a contact that are there in `before` and gone in `after`, each by the name of its field, so two numbers are 'phone' twice. (Its extra options: mergeContactRow asks for them part by part.) */
function emptiedContactFields(before: Record<string, unknown>, after: Record<string, unknown>, mode: ContactOptionMode): string[] {
  // A value can stand in the contact's own column and in its first option: gone from one of the two is gone.
  const values = (record: Record<string, unknown>): Record<string, unknown[]> => {
    const { first, others } = readSavedOptions(record, mode)
    return {
      phone: [record.phone, first?.phone], email: [record.email, first?.email], gender: [record.gender], company: [record.company], contact_person: [record.contact_person, first?.name],
      area: [record.area, first?.area], address: mode === 'area' ? others.filter(isDeliveryAddressOption).map((option) => option.area) : [first?.address], notes: [record.notes],
    }
  }
  const [was, is] = [values(before), values(after)]
  return Object.keys(was).flatMap((field) => {
    const gone = was[field].filter((value, index) => str(value) && !str(is[field][index]))
    return [...new Set(gone.map((value) => (field === 'phone' && canonicalizePhone(value)) || str(value)))].map(() => field)
  })
}

const EMPTIED_ROWS_SHOWN = 50
/**
 * The saved values that the empty cells of a contact file would empty. "Overwrite" takes the file as it stands, so an empty cell
 * empties the value (a note never); it does so only after the person read this list and said so. A row that is left out or becomes
 * a contact of its own empties nothing. `list` stands for exactly these rows and fields: the person's yes names it, and counts for
 * no other list. It is put together by fields, so that it stays below the 2 MB of one value for the longest file.
 */
export async function contactValuesToEmpty(db: D1Compat, jobId: string, decisions: unknown): Promise<{ values: number; contacts: number; list: string; rows: Array<{ row: number; name: string; fields: string[] }> } | null> {
  const rows = await db.staging.prepare(`WITH listed AS MATERIALIZED (
      SELECT row_number AS row, COALESCE(json_extract(result_json,'$.data.name'), '') AS name, json_extract(result_json,'$.existingId') AS contact, json_extract(result_json,'$.emptied') AS fields
      FROM import_job_rows WHERE ${CONTACT_ROWS_THAT_EMPTY} AND action='update' ORDER BY row_number)
    SELECT row, name, fields, COUNT(*) OVER () AS contacts, SUM(json_array_length(fields)) OVER () AS value_count,
      CASE WHEN ROW_NUMBER() OVER (ORDER BY row) = 1 THEN (SELECT group_concat(fields || who) FROM (SELECT fields, group_concat(row || ':' || contact) AS who FROM listed GROUP BY fields)) END AS list
    FROM listed ORDER BY row LIMIT ${EMPTIED_ROWS_SHOWN}`)
    .all<{ row: number; name: string; fields: string; contacts: number; value_count: number; list: string | null }>({ id: jobId, decisions: JSON.stringify(decisions ?? {}) })
  if (!rows.length) return null
  return {
    values: Number(rows[0].value_count), contacts: Number(rows[0].contacts), list: (await sha256Hex(String(rows[0].list))).slice(0, 32),
    rows: rows.map(({ row, name, fields }) => ({ row, name: String(name), fields: JSON.parse(fields) as string[] })),
  }
}
const CONTACT_ROWS_THAT_EMPTY = `job_id=@id AND phase='analyze' AND json_type(result_json,'$.emptied')='array'
      AND COALESCE(json_extract(@decisions, '$."' || row_number || '".action'), '') NOT IN ('skip','force_create')`

/** What the person let a row empty: these fields of this contact, as it was when the list was made. */
interface ConfirmedEmpty { contact: number; savedAt: string | null; fields: string[] }
/** Nothing without an answer, and never a value that was not in the list. */
async function confirmedEmptyFields(db: D1Compat, jobId: string, policy: Record<string, unknown>, rowNumbers: readonly number[]): Promise<Map<number, ConfirmedEmpty>> {
  if ((policy.empty_cells as { answer?: unknown } | undefined)?.answer !== 'empty') return new Map()
  const rows = await db.staging.prepare(`SELECT row_number, json_extract(result_json,'$.existingId') AS contact, json_extract(result_json,'$.expectedUpdatedAt') AS saved_at,
        json_extract(result_json,'$.emptied') AS fields FROM import_job_rows
      WHERE ${CONTACT_ROWS_THAT_EMPTY} AND row_number IN (SELECT value FROM json_each(@rows))`)
    .all<{ row_number: number; contact: number; saved_at: string | null; fields: string }>({ id: jobId, decisions: JSON.stringify(policy.decisionsByRowNumber ?? {}), rows: JSON.stringify(rowNumbers) })
  return new Map(rows.map((row) => [Number(row.row_number), { contact: Number(row.contact), savedAt: row.saved_at, fields: JSON.parse(row.fields) as string[] }]))
}

function getContactMergePolicy(policyJson: string | null | undefined): { conflictMode: ContactConflictMode; fieldRules: Record<string, unknown> } {
  try {
    const policy = policyJson ? JSON.parse(policyJson) : {}
    const conflictMode: ContactConflictMode = ['skip', 'merge', 'overwrite'].includes(policy?.conflictMode) ? policy.conflictMode : 'merge'
    const fieldRules = policy?.fieldRules && typeof policy.fieldRules === 'object' ? policy.fieldRules : {}
    return { conflictMode, fieldRules }
  } catch (_) {
    return { conflictMode: 'merge', fieldRules: {} }
  }
}

// 'merge' (default): add/update rows into the existing catalog, same
// create-vs-update matching classifyProducts already does (same name +
// same cost/barcode, branch excluded from the comparison -> merge (selling
// price is mergeable and the highest wins)
// into the existing row and add branch_stock; same name + a real
// cost/barcode difference -> a new row, which the frontend's
// existing name-based grouping already presents as a variant under that
// name). 'replace_all': the imported file IS the complete, current
// catalog going forward -- same create/update matching runs unchanged
// (so a row that matches an existing product still updates it in place
// rather than creating a duplicate), but at the end of the run every
// active product this import never touched gets soft-deactivated (see
// the 'replace_all' block at the end of runImportApply below). Not a
// hard DELETE -- same reasoning as products.ts's DELETE /:id and
// merge-duplicates route: sale_items/inventory_movements/audit rows can
// still reference an old product's id, and a soft is_active=0 keeps
// those valid instead of leaving dangling references.
// 'fill_blank': job-level, non-destructive mode -- for every column
// PRODUCT_REPLACE_COLUMNS covers, a matched row's imported value only
// lands when the existing product's own value is blank/0; an
// already-filled existing value is always kept, never overwritten. Stock
// (stock_quantity/branch_stock/product_batches) is never touched by this
// mode regardless of what the CSV's quantity column carries -- see
// applyFillBlankOnlyMode and the materializeImportChunk branch below.
// Meant for enriching an existing catalog's missing description/barcode/
// unit/etc. from a supplementary file without risking a stock or price
// clobber from a stale quantity column.
export type ProductImportMode = 'merge' | 'replace_all' | 'replace_columns' | 'fill_blank'

// Column-level replace's allow-list -- deliberately the exact same field
// set the exhaustive "override_replace" UPDATE below already writes
// (minus stock_quantity, which is a cross-branch aggregate handled via
// branch_stock/product_batches, not a plain column, and image_gallery,
// synced through its own side table) so a column-replace pick can never
// touch anything the existing full-replace path wouldn't also touch.
export const PRODUCT_REPLACE_COLUMNS = [
  'name', 'sku', 'barcode', 'category', 'categories', 'unit', 'description',
  'brand', 'brands', 'supplier',
  'selling_price_usd', 'selling_price_khr', 'wholesale_price_usd', 'wholesale_price_khr',
  'cost_price_usd', 'cost_price_khr',
  'low_stock_threshold', 'out_of_stock_threshold',
  'discount_enabled', 'discount_type', 'discount_percent', 'discount_amount_usd', 'discount_amount_khr',
  'discount_label', 'discount_badge_color', 'discount_starts_at', 'discount_ends_at',
  'expiry_date', 'expiry_alert_days', 'image_path',
] as const

/**
 * Whether this job may wire matched images onto products.
 *
 * Image matching used to run automatically on the first chunk of every
 * products import that had images attached. That is the wrong default for
 * the case it actually gets used in: a delete-and-reimport, where the
 * operator wants to see WHICH images matched WHICH rows -- and how many
 * matched nothing -- before any of it is attached. Once it has run
 * automatically there is no "not yet"; the only way back is another delete.
 *
 * So it is now opt-in per job. `policy.wire_images` is set by the explicit
 * "Wire images" action (POST /:id/images/wire); until then analyze and apply
 * run exactly as they would for a CSV with no images at all, which is a
 * genuinely safe state rather than a half-applied one.
 *
 * Absent policy means NOT wired. A job created before this existed therefore
 * needs the button pressed too -- deliberate, because silently wiring images
 * for an in-flight job is precisely the surprise this removes.
 */
export function shouldWireImages(policyJson: string | null | undefined): boolean {
  try {
    const policy = policyJson ? JSON.parse(policyJson) : {}
    return policy?.wire_images === true
  } catch (_) {
    return false
  }
}

/** The way the person chose for a products file, or null when the file came without one (an old page, a script, a take-over). */
function statedProductImportMode(policyJson: string | null | undefined): ProductImportMode | null {
  try {
    const mode = policyJson ? JSON.parse(policyJson)?.import_mode : null
    return ['merge', 'replace_all', 'replace_columns', 'fill_blank'].includes(mode) ? mode : null
  } catch (_) {
    return null
  }
}

export function getProductImportMode(policyJson: string | null | undefined): ProductImportMode {
  try {
    const policy = policyJson ? JSON.parse(policyJson) : {}
    if (policy?.import_mode === 'replace_all') return 'replace_all'
    if (policy?.import_mode === 'replace_columns') return 'replace_columns'
    if (policy?.import_mode === 'fill_blank') return 'fill_blank'
    return 'merge'
  } catch (_) {
    return 'merge'
  }
}

// A products import in replace_all or replace_columns mode is more destructive
// than an ordinary merge: replace_all soft-deactivates every active product the
// run does not touch, and replace_columns overwrites the picked fields on every
// matched row. The mode lives in the client-supplied policy blob, so the
// frontend's mode picker is a convenience, not a security boundary. Those modes
// therefore need the existing 'destructive_delete' permission on top of the
// import grant, and a role can still switch the per-action
// 'products:import_replace_all' off even when destructive_delete is granted
// (Part 546).
//
// This is the single definition of that rule, shared by every boundary that
// establishes or exercises authority over such a job (see its callers), so no
// boundary can drift from another. It returns the missing permission, or null
// when the job is not destructive or the user holds both permissions.
function isDestructiveProductImport(type: string, policyJson: string | null | undefined): boolean {
  const mode = getProductImportMode(policyJson)
  return type === 'products' && (mode === 'replace_all' || mode === 'replace_columns')
}

export function missingDestructiveImportPermission(user: PermissionUser, type: string, policyJson: string | null | undefined): string | null {
  if (!isDestructiveProductImport(type, policyJson)) return null
  if (!hasPermission(user, 'destructive_delete')) return 'destructive_delete'
  return isActionBlocked(user, 'products', 'import_replace_all') ? 'products:import_replace_all' : null
}

// Column-replace's own column selection, read the same way decisions/
// field_rules already are elsewhere in this file -- an unknown/invalid
// entry (typo, a column that isn't on the allow-list, a stale policy_json
// from before some column was added to/removed from the allow-list) is
// silently dropped rather than causing the whole import to error, same
// "don't let one bad value abort an otherwise-valid job" posture
// field_rules parsing already takes.
export function getProductImportReplaceColumns(policyJson: string | null | undefined): string[] {
  try {
    const policy = policyJson ? JSON.parse(policyJson) : {}
    const requested = Array.isArray(policy?.replace_columns) ? policy.replace_columns : []
    const allowed = new Set<string>(PRODUCT_REPLACE_COLUMNS)
    return Array.from(new Set(requested.filter((col: unknown) => typeof col === 'string' && allowed.has(col))))
  } catch (_) {
    return []
  }
}

// The wholesale tier used to be merged here, by a local
// resolveMergedWholesalePricing that duplicated resolveMergedPricing's
// max-wins loop over wholesale_price_usd/khr. It existed only because
// productDetailRule.ts still named the retired special_price_* pair and the
// lane that added it did not own that file. S4-32 re-pointed the shared rule
// at wholesale_price_*, so the shared helper now merges the tier itself and
// the local copy would have been a second implementation of one rule -- the
// exact drift hazard productDetailRuleParity.test.ts exists to prevent. Every
// call site below now passes through resolveMergedPricing alone.

// ---------------------------------------------------------------------------
// Per-type classification. Each function takes the already CSV-parsed rows
// and existing DB rows (loaded once, up front) and returns a classification
// per row without writing anything -- used identically by analyze (preview
// only) and apply (preview + write).

export async function classifyProducts(
  db: D1Compat,
  rows: ParsedCsvRow[],
  jobId: string,
  policyJson?: string | null,
  // Chunked callers (runImportAnalyze/runImportApply) pass this in,
  // pre-computed ONCE over the full file by computeAndCacheImageMatch --
  // NOT recomputed here from `rows`, which for a chunked caller is only a
  // small window and would give wrong (window-scoped, not file-scoped)
  // over-limit resolution for computeImportImageMatch's cross-row scoring.
  // Only loadAndClassify's own (small, bounded) synchronous callers --
  // POST /:id/preflight -- leave this undefined and let this function
  // compute it the old way, over whatever `rows` they passed in.
  precomputedRowImagePaths?: Map<number, string>,
  // The way each matched row was judged when the file was read (its plannedMode, null for "states the figure").
  judgedAtReading?: ReadonlyMap<number, string | null>,
): Promise<ImportRowResult[]> {
  const leftOut = getDecisionMap(policyJson)
  const imagesByKey = await loadImportJobImageMap(db, jobId)
  const rowImagePaths = precomputedRowImagePaths ?? (await computeImportImageMatch(db, jobId, rows, policyJson)).rowImagePaths
  const productImportMode = getProductImportMode(policyJson)
  // Columns beyond the original id/sku/barcode/name/cost/price/category/
  // brand/unit/supplier/description/low_stock_threshold set are only
  // needed for 'fill_blank' mode's field-by-field blank check
  // (applyFillBlankOnlyMode reads every PRODUCT_REPLACE_COLUMNS column off
  // `match`) -- selected unconditionally rather than gated on mode so this
  // query shape doesn't fork, and so `match`'s type stays the same
  // regardless of which mode a given import job happens to be running.
  const existing = await db
    .prepare(`SELECT id, sku, barcode, name, cost_price_usd, cost_price_khr, selling_price_usd, selling_price_khr, category, categories, brand, brands, unit, supplier, description, low_stock_threshold, wholesale_price_usd, wholesale_price_khr, out_of_stock_threshold, discount_enabled, discount_type, discount_percent, discount_amount_usd, discount_amount_khr, discount_label, discount_badge_color, discount_starts_at, discount_ends_at, expiry_date, expiry_alert_days, is_active, image_path FROM products`)
    .all<{ id: number; sku: string | null; barcode: string | null; name: string | null; cost_price_usd: number | null; cost_price_khr: number | null; selling_price_usd: number | null; selling_price_khr: number | null; category: string | null; categories: string | null; brand: string | null; brands: string | null; unit: string | null; supplier: string | null; description: string | null; low_stock_threshold: number | null; wholesale_price_usd: number | null; wholesale_price_khr: number | null; out_of_stock_threshold: number | null; discount_enabled: number | null; discount_type: string | null; discount_percent: number | null; discount_amount_usd: number | null; discount_amount_khr: number | null; discount_label: string | null; discount_badge_color: string | null; discount_starts_at: string | null; discount_ends_at: string | null; expiry_date: string | null; expiry_alert_days: number | null; is_active: number | null; image_path: string | null }>()
  const bySku = new Map<string, typeof existing[number]>()
  // One barcode can now legitimately map to SEVERAL distinct products (see
  // the barcode-collision guard below) -- keep every candidate per barcode,
  // not just the last one seen, so a later classify pass (a re-import of
  // the same file, or any later chunk) can disambiguate by name instead of
  // being stuck with whichever candidate happened to load last. A plain
  // one-per-barcode Map here would make re-importing an already-collision-
  // split file keep creating yet another duplicate for whichever candidate
  // it couldn't "see" -- confirmed by actually re-running a real 11,890-row
  // file's import twice in a row against the same database: without this,
  // ~40 rows whose barcode is shared by 2+ real products created a fresh
  // duplicate on the second run instead of matching their own
  // already-imported product back up.
  const byBarcode = new Map<string, typeof existing[number][]>()
  const byName = new Map<string, typeof existing[number][]>()
  for (const record of existing) {
    if (str(record.sku)) bySku.set(lower(record.sku), record)
    if (str(record.barcode)) {
      // Folded, not merely lowercased: re-importing the supplier file is how
      // a merged-away leading-zero twin comes back, because the raw key never
      // matched the survivor and the row was created again.
      const key = identityBarcodeKey(record.barcode)
      if (!byBarcode.has(key)) byBarcode.set(key, [])
      byBarcode.get(key)!.push(record)
    }
    const nameKey = normalizeProductGroupName(record.name)
    if (nameKey) {
      if (!byName.has(nameKey)) byName.set(nameKey, [])
      byName.get(nameKey)!.push(record)
    }
  }

  // Explicit receipt batches are the one intentional exception to a cost
  // change creating a sibling: another receipt for the SAME product,
  // barcode and batch may top that lot up while its own movement/received
  // cost remains historical. Read only lot codes named by this window.
  const requestedLotCodes = [...new Set(rows.map((row) => {
    // The column header decides day-first vs month-first -- readBatchDateCell.
    const { raw, order } = readBatchDateCell(row as Record<string, unknown>)
    const iso = normalizeToIsoDate(raw, order) || (!raw ? todayIso() : '')
    return iso ? lower(dateToBatchCode(iso)) : ''
  }).filter(Boolean))]
  const productsByActiveLot = new Map<string, Set<number>>()
  for (const slice of chunkForBinding(requestedLotCodes, 0)) {
    const { sql, params } = buildInClause('lot', slice)
    const lots = await db.prepare(`
      SELECT variant_product_id, lot_code FROM product_batches
      WHERE is_active = 1 AND LOWER(TRIM(COALESCE(lot_code, ''))) IN (${sql})
    `).all<{ variant_product_id: number; lot_code: string }>(params)
    for (const lot of lots) {
      const lotKey = lower(lot.lot_code)
      const ids = productsByActiveLot.get(lotKey) || new Set<number>()
      ids.add(Number(lot.variant_product_id))
      productsByActiveLot.set(lotKey, ids)
    }
  }

  // A product with no branch_stock row is invisible to any branch-filtered
  // POS/Inventory view -- resolve a branch for every row up front (matching
  // classifyInventory's lookup below) so runImportApply always has one to
  // write, instead of leaving new products branchless the way this used to.
  const branchRows = await db.prepare(`SELECT ${IMPORT_BRANCH_COLUMNS_SQL} FROM branches`).all<CanonicalImportBranchRow>()
  const canonicalImportBranches = indexCanonicalImportBranches(branchRows)

  const importChoice = statedProductImportMode(policyJson)
  // Only for a file without a choice, on a shop that has sold something: what each branch holds of the products it names,
  // and whether this import put it there (an `own:` mark, runImportApply).
  const heldBefore = importChoice === null && (await db.prepare('SELECT 1 AS sold FROM sales LIMIT 1').all<{ sold: number }>()).length
    ? new Map((await db.prepare(`SELECT bs.product_id, bs.branch_id, bs.quantity, EXISTS (SELECT 1 FROM import_stock_action_guards g
        WHERE g.job_id=@jobId AND g.action_key='generic_apply' AND g.guard_key='own:'||bs.product_id||':'||bs.branch_id) AS own
      FROM branch_stock bs WHERE bs.product_id IN (SELECT value FROM json_each(@ids))`)
      .all<{ product_id: number; branch_id: number; quantity: number | null; own: number }>({ jobId, ids: JSON.stringify([...new Set(rows.flatMap((row) =>
        (byName.get(normalizeProductGroupName(str(row.name || row.product_name || row.product))) ?? []).map((record) => Number(record.id))))]) }))
      .map((stock) => [`${Number(stock.product_id)}:${Number(stock.branch_id)}`, { quantity: Number(stock.quantity) || 0, own: Boolean(stock.own) }] as const))
    : null

  const results: ImportRowResult[] = []
  // New products of this window by identity: what their rows so far came to (runImportApply folds such rows into one product).
  const describedAbove = new Map<string, Record<string, unknown>>()
  for (const row of rows) {
    // `row.product` covers the Customer Portal description-wiring
    // column set's own "Product" header (Part 329) -- matches by name,
    // same as the existing name/product_name aliases, not a new match
    // strategy.
    const name = str(row.name || row.product_name || row.product)
    const firstCell = (...columns: string[]) => str(row[columns.find((column) => !isBlankCell(row[column])) ?? ''])
    const sku = firstCell('sku', 'code', 'product_code')
    // Khmer-layout scanner digits become ASCII here: matching, collision warnings and the INSERT/UPDATE all read this value.
    const barcode = foldNativeDigits(firstCell('barcode', 'upc', 'ean'))
    try {
      const status = typeof row.is_active === 'string' ? row.is_active.trim() : row.is_active
      assertProductStatusInput({ is_active: status === '' ? null : status })
    } catch (error) {
      const refusal = productStockGuardError(error)
      if (!refusal) throw error
      results.push({ rowNumber: row._rowNumber, action: 'error', code: refusal.code,
        identifier: sku || barcode || name || null, existingId: null, message: `${refusal.code}: ${refusal.message}`, changes: {}, data: row })
      continue
    }
    const costFields = ['cost_price_usd', 'purchase_price_usd', 'cost_usd', 'cost_price_khr', 'purchase_price_khr', 'cost_khr']
    const invalidCost = costFields.some(field => Object.hasOwn(row, field) && parseImportCost(row[field]) === 'invalid')
    const rawCostUsd = importCostSource(row, ['cost_price_usd', 'purchase_price_usd', 'cost_usd'])
    const rawCostKhr = importCostSource(row, ['cost_price_khr', 'purchase_price_khr', 'cost_khr'])
    const parsedCostUsd = parseImportCost(rawCostUsd)
    const parsedCostKhr = parseImportCost(rawCostKhr)
    const costUsd = parsedCostUsd === 'invalid' ? null : parsedCostUsd
    const costKhr = parsedCostKhr === 'invalid' ? null : parsedCostKhr
    const costWasBlank = costUsd === null && costKhr === null
    // An empty number cell says nothing (null); one that is not a number refuses the row instead of becoming 0.
    // `field` is the product field the column states (its first name), for the mode that writes chosen fields only.
    const unreadableCells: Array<{ field: string; column: string; value: string; flag?: true }> = []
    const unreadableDates: Array<{ column: typeof PRODUCT_DATE_COLUMNS[number]; refusal: DateRefusal }> = []
    const filledCell = (columns: readonly string[]) => columns.find((column) => !isBlankCell(row[column]))
    const refuseCell = (field: string, column: string, flag?: true): null => {
      unreadableCells.push({ field, column, value: quantityCellText(row[column]).slice(0, 40), ...(flag ? { flag } : {}) })
      return null
    }
    const priceCell = (columns: readonly string[], read: (value: unknown) => number): number | null => {
      const column = filledCell(columns)
      if (!column) return null
      const price = parseImportCost(row[column])
      return price === 'invalid' ? refuseCell(columns[0], column) : price === null ? null : read(row[column])
    }
    const numberCell = (column: string): number | null => {
      if (isBlankCell(row[column])) return null
      const cell = readImportQuantity(quantityCellText(row[column]).replace(/(\d)\s*%$/, '$1'))
      return cell.kind === 'number' ? cell.value : refuseCell(column, column)
    }
    const flagCell = (columns: readonly string[]): number | null => {
      const column = filledCell(columns)
      if (!column) return null
      const text = lower(quantityCellText(row[column]))
      return ['1', 'true', 'yes', 'y', 'on', 'active'].includes(text) ? 1 : ['0', 'false', 'no', 'n', 'off', 'inactive'].includes(text) ? 0 : refuseCell(columns[0], column, true)
    }
    const stockCell = readImportQuantity(row[filledCell(['stock_quantity', 'quantity']) ?? 'stock_quantity'])
    if (!name) {
      results.push({ rowNumber: row._rowNumber, action: 'error', code: 'import_name_missing', identifier: sku || barcode || null, existingId: null, message: 'Missing required field: name', changes: {}, data: row })
      continue
    }
    if (dateWindowReversed(str(row.discount_starts_at), str(row.discount_ends_at))) {
      results.push({ rowNumber: row._rowNumber, action: 'error', code: DATE_WINDOW_REVERSED_CODE, identifier: sku || barcode || name, existingId: null, message: `${DATE_WINDOW_REVERSED_CODE}: ${DATE_WINDOW_REVERSED_MESSAGE}`, changes: {}, data: row })
      continue
    }
    // '||' inside a category/brand CSV cell means "this product is in
    // more than one category/carries more than one brand tag" -- e.g.
    // "Skincare||Gift Set" -- same convention normalizeMultiValue uses on
    // the manual Add/Edit form path (see migrations/0033_product_multi_
    // category_brand.sql). The FIRST segment becomes the primary
    // category/brand (unchanged column, everything that already reads
    // p.category/p.brand keeps working exactly as before); the full,
    // deduped, `||`-rejoined list goes to the new categories/brands
    // columns. A cell with no '||' behaves exactly as it always has --
    // single value in, single value out, categories/brands ends up equal
    // to category/brand.
    const rawCategoryCell = str(row.category)
    const categoryParts = rawCategoryCell ? rawCategoryCell.split('||').map((v) => v.trim()).filter(Boolean) : []
    const rawBrandCell = str(row.brand)
    const brandParts = rawBrandCell ? rawBrandCell.split('||').map((v) => v.trim()).filter(Boolean) : []
    const dedupeJoin = (parts: string[]) => {
      const seen = new Set<string>()
      const out: string[] = []
      for (const part of parts) {
        const key = part.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        out.push(part)
      }
      return out.join('||')
    }
    const data: Record<string, unknown> = {
      name,
      sku: sku || null,
      barcode: barcode || null,
      category: categoryParts[0] || null,
      categories: categoryParts.length ? dedupeJoin(categoryParts) : null,
      unit: str(row.unit) || 'pcs',
      // An explicit `description` column always wins outright; only
      // when the CSV has none do we assemble one from the named
      // Introduction/Official Product Name/Features & Benefits/Who is
      // it for?/Ingredients columns (see buildDescriptionFromColumns).
      // Only the five whitelisted sections survive an import; any other
      // `"Something":` block in the cell is dropped rather than imported.
      // See lib/productDescriptionSections.ts for why (supplier boilerplate
      // no display surface knows how to render), and note that Caution /
      // Need More Details are deliberately NOT importable -- those are
      // portal-wide defaults authored in the Customer Portal editor, and a
      // supplier's wording must not silently override the shop's own.
      description: sanitizeImportedDescription(str(row.description) || buildDescriptionFromColumns(row)).text || null,
      brand: brandParts[0] || null,
      brands: brandParts.length ? dedupeJoin(brandParts) : null,
      supplier: str(row.supplier) || null,
      selling_price_usd: priceCell(['selling_price_usd', 'price_usd'], normalizeImportSellingPrice) ?? 0,
      selling_price_khr: priceCell(['selling_price_khr', 'price_khr'], normalizeImportSellingPrice) ?? 0,
      // Accepts the current cost_price_usd/khr header, plus older
      // purchase_price_usd/khr and cost_usd/khr headers from files
      // exported before the product-cost fields were consolidated (see
      // migration 0016) -- an old export must still re-import cleanly.
      // A blank cell, or a file with no cost column, is an UNKNOWN cost (null), never 0: a typed 0 is a recorded
      // free cost and stays 0.
      cost_price_usd: costUsd,
      cost_price_khr: costKhr,
      // Internal receipt-evidence flags: batch/movement history distinguishes
      // "no recorded receipt cost" from an actual zero-cost receipt.
      __costPriceUsdProvided: costUsd !== null ? 1 : 0,
      __receiptCostUsd: costUsd,
      __costPriceKhrProvided: costKhr !== null ? 1 : 0,
      stock_quantity: stockCell.kind === 'number' ? stockCell.value : 0,
      // 0 = the file states no quantity for this row: no stock statement may run for a matched product.
      __stockGiven: stockCell.kind === 'number' ? 1 : 0,
      low_stock_threshold: numberCell('low_stock_threshold') ?? 10,
      is_active: 1,
    }
    // Track F parity (special pricing, discount/promotion fields,
    // out_of_stock_threshold, expiry_date/expiry_alert_days): these columns
    // were added to materializeImportChunk's INSERT/UPDATE statements and
    // to REQUIRED_PRODUCT_WRITE_COLUMNS's source-text regression guard, but
    // this `data` object itself never actually read the values off the row
    // -- every one of the columns below was bound as undefined on every
    // real import (confirmed via a live run: a row with every field set
    // produced a `data` object missing all of them). The source-text test
    // only checks the SQL string names each column, not that a value
    // reaches it, so it passed while the bug shipped. Fixed for real here,
    // mirroring frontend/productImportPlanner.ts's normalizeProductImportRow
    // defaults so a CSV row and the manual Add/Edit form produce the same
    // stored values for the same input.
    // Wholesale price (products.wholesale_price_usd/khr -- migration 0111).
    // The tier this app used to call "VIP" and stored in special_price_*
    // was never a VIP price: the owner ruled it always held the WHOLESALE
    // number, so 0111 copied special_price_* into wholesale_price_* and
    // zeroed the old columns. special_price_* is dead here -- never read,
    // never written -- and wholesale_price_* is the only discounted tier.
    //
    // The legacy `vip_price_*` and `special_price_*` headers are still
    // ACCEPTED and land in wholesale_price_*: by that same ruling a sheet
    // headed "VIP price" is a wholesale sheet, and silently dropping the
    // column would throw away the operator's real wholesale numbers on
    // every re-import of a file exported before the rename. An explicit
    // `wholesale_price_*` header wins when a file carries both, because it
    // is the one header that unambiguously names the tier it means.
    // (Same precedence order as productImportPlanner.ts's
    // normalizeProductImportRow: wholesale, then vip, then special.)
    //
    // A BLANK wholesale price stores 0, NOT the selling price: defaulting
    // to selling silently set the tier = selling on every row without an
    // explicit value, which is exactly the "import didn't read the special
    // price" report, and the edit form then wrote that back. Every consumer
    // (POS, portal, detail) already treats 0 as "no discounted price, use
    // selling", so 0 is the correct absent value.
    data.wholesale_price_usd = priceCell(['wholesale_price_usd', 'vip_price_usd', 'special_price_usd'], normalizeImportSellingPrice) ?? 0
    data.wholesale_price_khr = priceCell(['wholesale_price_khr', 'vip_price_khr', 'special_price_khr'], normalizeImportSellingPrice) ?? 0
    data.out_of_stock_threshold = numberCell('out_of_stock_threshold') ?? 0
    data.discount_enabled = flagCell(['discount_enabled', 'promotion_enabled', 'on_promotion']) ?? 0
    const importDiscountAmountUsd = priceCell(['discount_amount_usd'], normalizeImportMoney) ?? 0
    const importDiscountAmountKhr = priceCell(['discount_amount_khr'], normalizeImportMoney) ?? 0
    data.discount_type = str(row.discount_type).toLowerCase() === 'fixed'
      ? 'fixed'
      : (str(row.discount_type).toLowerCase() === 'percent'
        ? 'percent'
        : ((importDiscountAmountUsd || importDiscountAmountKhr) ? 'fixed' : 'percent'))
    data.discount_percent = numberCell('discount_percent') ?? 0
    data.discount_amount_usd = importDiscountAmountUsd
    data.discount_amount_khr = importDiscountAmountKhr
    data.discount_label = str(row.discount_label) || null
    data.discount_badge_color = str(row.discount_badge_color) || '#e11d48'
    for (const column of PRODUCT_DATE_COLUMNS) {
      const cell = readImportDate(row[column])
      if (cell.kind === 'refused') unreadableDates.push({ column, refusal: cell })
      data[column] = cell.kind === 'date' ? `${cell.date}${column === 'expiry_date' ? '' : cell.time}` : str(row[column]) || null
      // New goods expire on the day of their own row, whatever the product holds; a text that is no date is no expiry.
      if (column === 'expiry_date') data.lot_expiry_date = cell.kind === 'date' ? cell.date : null
    }
    // The batch/"Created" date a newly-imported product's initial stock
    // arrived -- separate from expiry_date (when it goes bad). Always
    // resolves to a real date: an explicit value from the CSV, or today's
    // date when the column is left blank (see the source-lock-in test's
    // comment for why this can't just be null -- a blank column still
    // means "received now", same as a manual Receive Stock action with no
    // date typed in). Only meaningful for brand-new products -- see
    // materializeImportChunk's create-row branch below, which is the only
    // place this creates a product_batches row; an UPDATE to an existing
    // product never touches its batch history from here.
    // Column consolidation (Aug 24 2026, explicit user direction): the
    // template used to ship two separate optional columns, a `date` a
    // person filled in AND a `batch` label that was silently ignored
    // (lot_code was always derived from `date`, never from whatever text
    // was typed into `batch` -- confusing, and the ignored column implied
    // control it didn't have). Now there is exactly one column,
    // `batch(mm/dd/yyyy)` -- its value (e.g. "08/24/2026") is read
    // directly as the received date, so the batch column and the date
    // column are the same input. `batch`/`date`/`received_date` (in that
    // order) are still accepted as fallbacks so an existing hand-built or
    // previously-downloaded CSV using any of the older column names isn't
    // broken by the rename. Either way, a blank cell still means
    // "received now" -- see the comment above on why this can't just be
    // null.
    // Normalize to ISO before storing: the cell is typed in whatever order
    // its own column header names -- `batch(mm/dd/yyyy)` month-first,
    // `batch(dd/mm/yyyy)` day-first, bare `batch`/`date`/`received_date`
    // month-first because they name no format and must keep the only meaning
    // they have ever had (readBatchDateCell). received_at is a DATE column every reader
    // compares/sorts/groups with SQL date functions -- storing the raw
    // display string put "08/24/2026" verbatim into 6,031 production lots
    // (Aug-28 catalog import), where date() returns NULL and ordering is
    // lexicographic garbage. Migration 0077 repairs the stored rows; this
    // keeps new ones ISO. Only an empty cell is today: one that cannot be read
    // refuses the row (wrongDay below).
    const { raw: rawReceivedDate, order: receivedDateOrder } = readBatchDateCell(row as Record<string, unknown>)
    const parsedReceivedDate = normalizeToIsoDate(rawReceivedDate, receivedDateOrder)
    data.received_date = parsedReceivedDate || todayIso()
    data.__receivedDateGiven = parsedReceivedDate ? 1 : 0
    // The stored/displayed batch code is always derived from
    // received_date directly above, never from a separately-typed label
    // -- "lot code can be removed... batch column is just a translated
    // version of received date": 08/22/2026 or 8/22/2026 becomes
    // 08222026, 08/2/2026 becomes 08022026 (see batchCode.ts's
    // dateToBatchCode). This is the date that decides which lot a
    // restock row tops up (see materializeImportChunk's
    // batchByProductAndLot matching below, and receiveBatchStock's
    // identical rule for the manual Receive Stock path) -- a row naming
    // the same received date as an earlier import (or a manual receive)
    // naturally lands in the same batch, without a person needing to
    // retype a matching label.
    data.lot_code = dateToBatchCode(data.received_date as string)
    data.expiry_alert_days = numberCell('expiry_alert_days') ?? 30
    const rowWarnings: ImportRowWarning[] = []
    // Only set image_path when this row actually resolved one, and only
    // then if the row didn't explicitly ask to keep whatever the existing
    // product already has (image_conflict_mode='keep_existing') -- see
    // resolveRowImagePath above for the "same filename = same product"
    // matching itself. Leaving it out of `data` entirely (rather than
    // null) means runImportApply's UPDATE statement skips the column and
    // an existing product's image survives an import that carried none.
    const conflictMode = str(row.image_conflict_mode).toLowerCase()
    if (conflictMode !== 'keep_existing') {
      const resolvedImage = resolveRowImagePath(row, name, imagesByKey, rowImagePaths.get(row._rowNumber) || null)
      if (resolvedImage) data.image_path = resolvedImage
    }
    const importBranchName = str(row.branch_name || row.branch)
    const importBranchResolution = resolveImportBranchRequest(canonicalImportBranches, importBranchName, { redirectTarget: importBranchRedirectTarget(policyJson) })
    const importBranch = importBranchResolution?.branch ?? null
    if (!importBranch) {
      results.push({
        rowNumber: row._rowNumber,
        action: 'error',
        identifier: sku || barcode || name,
        existingId: null,
        message: importBranchName
          ? `Branch "${importBranchName}" must uniquely match an existing active Shop or Warehouse.`
          : 'A blank branch requires exactly one active canonical default Shop or Warehouse.',
        changes: {},
        data: row,
      })
      continue
    }
    data.branch_id = Number(importBranch.id)
    data.branch_id_explicit = importBranchName ? 1 : 0
    // A sheet addressed to a retired branch ("Shop") lands on its successor; the label it used is kept.
    if (importBranchResolution?.addressedName) data.branch_addressed_name = importBranchResolution.addressedName
    markImportBranchRedirect(data, importBranchResolution)

    const skuMatch = sku ? bySku.get(lower(sku)) || null : null
    const barcodeCandidates = !skuMatch && barcode ? byBarcode.get(identityBarcodeKey(barcode)) || null : null
    // Prefer the candidate (if any) whose name is actually compatible with
    // this row -- when a barcode has been legitimately split across
    // several distinct products (see the guard below), this is what lets a
    // re-import correctly find "this specific one" back instead of only
    // ever seeing whichever candidate happened to be last in the list.
    //
    // Wildcard-aware (Sep 15 2026 ruling): narrowed from the SAME-NAME pool
    // directly (byName), not only the raw-barcode Map above -- that Map
    // cannot surface a real-barcode candidate when this row's barcode is
    // broken/empty, or a broken-barcode candidate when this row's barcode
    // is real. barcodeIdentityMatches decides membership either way.
    const sameNameCandidates = byName.get(normalizeProductGroupName(name)) || []
    const sameNameBarcodeCandidates = !skuMatch && barcode
      ? sameNameCandidates.filter((c) => barcodeIdentityMatches(c.barcode, barcode))
      : []
    const barcodeMatch = sameNameBarcodeCandidates[0] || barcodeCandidates?.[0] || null
    const isExactIdentity = (candidate: typeof existing[number] | null | undefined) => Boolean(candidate)
      && normalizeProductGroupName(candidate?.name) === normalizeProductGroupName(name)
      && barcodeIdentityMatches(candidate?.barcode, barcode)
    const activeLotProductIds = productsByActiveLot.get(lower(data.lot_code)) || new Set<number>()
    // True only when the active lot is what picked this product out of a set
    // of same-identity candidates -- the receipt evidence the old same-batch
    // exception carried, and the reason such a row adds stock instead of
    // restating the catalog.
    let matchedByLotEvidence = false
    let match = isExactIdentity(skuMatch) ? skuMatch : null
    if (!match) {
      // Since Sep 4 2026 identity is name + barcode, so EVERY candidate here
      // has the same identity as this row and as each other: a catalog that
      // offers more than one is carrying exact duplicates, left over from
      // when a differing cost forked a child row.
      //
      // This used to be refused outright ("merge the exact duplicate batch
      // ownership before importing") on the grounds that iteration order
      // must never pick which product receives stock. The first half of that
      // still holds and is honoured below; the refusal itself no longer
      // does. Under the new rule the candidates ARE one product, awaiting a
      // merge, and the products this fires on are exactly the ones the rule
      // change exists to heal -- refusing would block restocks on precisely
      // those. So the row is received, by evidence and never by chance:
      // the active lot's owner when the batch names exactly one of them,
      // otherwise the oldest row, which is the same survivor the
      // merge-duplicates tool keeps.
      const identical = sameNameBarcodeCandidates.filter(isExactIdentity)
      const lotOwners = activeLotProductIds.size
        ? identical.filter((candidate) => activeLotProductIds.has(Number(candidate.id)))
        : []
      matchedByLotEvidence = lotOwners.length === 1 && identical.length > 1
      match = (lotOwners.length === 1 ? lotOwners[0] : null)
        || identical.slice().sort((a, b) => Number(a.id) - Number(b.id))[0]
        || null
    }

    // A blank cost is unknown, not evidence that the cost is zero. It may
    // inherit only when name+barcode identifies exactly one catalog row
    // (wildcard-aware, Sep 15 2026 ruling); multiple cost children stay
    // ambiguous and are never guessed.
    const sameNameSameBarcode = sameNameCandidates.filter((candidate) => barcodeIdentityMatches(candidate.barcode, barcode))
    if (!match && costWasBlank && sameNameSameBarcode.length === 1) {
      match = sameNameSameBarcode[0]
    }

    // (The same-batch receipt exception that used to sit here is folded into
    // the match resolution above. It could only ever fire when no candidate
    // shared this row's name and barcode -- which, now that those two fields
    // ARE the identity, is the same condition as having no candidate at all.)

    // An SKU match is no longer trusted unconditionally. Previously, a
    // matched SKU with a differing name was treated as a deliberate
    // rename-via-reimport and silently updated the existing product's
    // name/price/category. In practice an SKU can be reused/mistyped
    // across genuinely different products the same way a barcode can --
    // that's the exact same silent-data-loss shape the barcode guard
    // below exists to prevent, just via a different identifier. Flip the
    // policy to match: when the SKU matches but the existing product's
    // name is NOT compatible with the incoming row's name, don't merge --
    // flag it and import this row as its own separate product instead. A
    // genuine rename now requires the operator to confirm it manually
    // (same path as a flagged barcode collision) rather than an
    // accidental SKU collision silently overwriting the wrong product.
    if (skuMatch && normalizeProductGroupName(skuMatch.name) !== normalizeProductGroupName(name)) {
      rowWarnings.push({ kind: 'sku_collision', message: `SKU "${sku}" is already used by a different product ("${skuMatch.name || 'unnamed'}"). Imported as a separate product -- merge manually if this was meant to update it.` })
      match = null
    }

    // A barcode-only match is likewise not trusted blindly. Real-world
    // exports frequently reuse a barcode across genuinely different
    // products (a shared promotional/set barcode across several distinct
    // cosmetics items is common) -- confirmed against a real 11,890-row
    // file where 1,305 barcodes were each reused across 2+ different
    // product names. Matching on barcode alone let each later row with
    // that barcode silently overwrite the previous row's product
    // (name/price/category), with the earlier product's identity and
    // branch stock vanishing with no error or warning -- genuine silent
    // data loss, not the "update this product" behavior a barcode match
    // is meant to represent. Guard: only accept a barcode match when the
    // existing product's name is compatible (same after normalization)
    // with the incoming row's name. When it isn't, don't merge -- import
    // this row as its own separate product instead (barcode isn't unique
    // in the schema, see migrations/0001_init.sql's plain index, not a
    // UNIQUE constraint) and leave a visible message so the operator
    // notices the shared barcode and can merge it manually if that was
    // actually intended.
    if (barcodeMatch && normalizeProductGroupName(barcodeMatch.name) !== normalizeProductGroupName(name)) {
      rowWarnings.push({ kind: 'barcode_collision', message: `Barcode "${barcode}" is already used by a different product ("${barcodeMatch.name || 'unnamed'}"). Imported as a separate product -- merge manually if this was meant to update it.` })
      match = null
    }

    // Fallback when the CSV has no SKU/barcode match (often no SKU/barcode
    // at all, or a per-branch code that legitimately differs): look for an
    // existing product with the SAME NAME whose cost and barcode are ALSO
    // identical -- only then is this genuinely "the
    // same product" and safe to merge into one row. If a same-name product
    // exists but either differs (a real cost/barcode difference),
    // it's treated as a distinct row instead of silently overwriting the
    // existing one -- the existing name-based display grouping
    // (utils/productGrouping.ts on the frontend) already presents
    // same-name rows as one card with selectable options, so no extra
    // linkage is needed here, just the right create-vs-update decision.
    //
    // Branch is deliberately NOT part of this comparison. products is a
    // single global table; branch_stock (product_id, branch_id, quantity)
    // is the only per-branch thing that exists -- a product is meant to be
    // able to carry stock at several branches at once under the SAME row.
    // An earlier version of this rule required the existing product to
    // already be stocked at the incoming row's branch (or have no branch
    // stock at all) before it would merge, which inverted that: the single
    // most common real case -- an already-known product's first CSV row
    // for a branch it isn't carried at yet -- failed that check and forked
    // off a second, disconnected product row that only coincidentally
    // shared a name with the first, one per branch that ever imported it.
    // A real two-branch export (the whole catalog listed once per branch)
    // reproduced this exactly: same name and details, second branch's row
    // created a sibling product instead of adding branch_stock to the
    // first. Dropping the branch check means this fallback now only asks
    // "is this genuinely the same product" -- same name group, same DETAILS
    // (barcode + cost, see lib/productDetailRule.ts); whichever branch the
    // row named just gets its own branch_stock entry on that single product
    // via the existing update-path write below.
    if (!match) {
      for (const candidate of sameNameCandidates) {
        if (barcodeIdentityMatches(candidate.barcode, barcode)) { match = candidate; break }
      }
    }

    // Selling and wholesale price are NOT identity (see productDetailRule.ts):
    // they are what we plan to charge, not what the item is. When this row
    // merges into an existing product and the two disagree, the HIGHEST of
    // each wins -- merging must never quietly drop a product below a price
    // one of the merged rows expected to charge. Applied before the changes
    // diff and before the write, so the reviewer sees the value that will
    // actually be stored. The wholesale tier rides the SAME resolver: since
    // S4-32, resolveMergedPricing's field list is selling_price_* +
    // wholesale_price_* (migration 0111 moved the discounted tier off the dead
    // special_price_* columns), so there is one implementation of max-wins.
    if (match && Number(match.is_active) !== 1) {
      results.push({ rowNumber: row._rowNumber, action: 'error', code: PRODUCT_HAS_STOCK_CODE,
        identifier: sku || barcode || name, existingId: Number(match.id),
        message: `${PRODUCT_HAS_STOCK_CODE}: ${PRODUCT_HAS_STOCK_MESSAGE}`, changes: {}, data })
      continue
    }
    // A new product that an earlier row of this window already describes: this row is judged against that one, as it would be
    // against the stored product had the window ended between them.
    const signature = match ? '' : productImportRowSignature(data as unknown as ProductImportSignatureInput)
    const known = (match as unknown as Record<string, unknown> | null) ?? describedAbove.get(signature) ?? null
    for (const field of PRODUCT_TEXT_FIELDS) {
      if (!isBlankCell(data[field])) continue
      data[field] = null
      if (MULTI_VALUE_COMPANION[field]) data[MULTI_VALUE_COMPANION[field]] = null
    }
    // The very text the product holds, come back from an export, changes nothing and is no question.
    const repeatedDates = PRODUCT_DATE_COLUMNS.filter((column) => known && str(known[column]) && str(known[column]) === dateCellAsTyped(row, column))
    for (const column of repeatedDates) data[column] = known![column]
    if (known) keepStoredValuesTheRowRepeats(data, known, row, Boolean(match))
    const typed: Record<string, unknown> = { ...data }

    // The reviewer's chosen per-row mode, if any -- see ImportRowResult's
    // `plannedMode` comment. Only honored on a row that actually matched
    // an existing product; a row that ends up creating a new product
    // ignores whatever `_action` the CSV carried (merge/override modes
    // are inherently about reconciling with something that already
    // exists) and always takes the ordinary create path below.
    const requestedRowMode = lower(str(row._action))
    // A matched row of "Replace selected columns" writes the chosen columns only; what stands in the others is not read.
    const chosenColumns = match && productImportMode === 'replace_columns' ? getProductImportReplaceColumns(policyJson) : []
    const columnCounts = (field: string) => !chosenColumns.length || chosenColumns.includes(field as typeof chosenColumns[number])
    // A matched row that writes no stock may carry any text in its quantity cell; every other row may not.
    const rowWritesStock = !match || !(productImportMode === 'fill_blank' || requestedRowMode === 'override_replace' || chosenColumns.length > 0)
    // A row of this app's own export carries a count, never a delivery: untouched, it says nothing about stock; changed, it
    // is only clear when it replaces the one branch that held stock. Adding it takes the person's own choice on the row.
    const addChosen = requestedRowMode === 'merge_stock' || requestedRowMode === 'override_add'
    const exported = match && rowWritesStock && !addChosen && stockCell.kind === 'number' ? exportedStockCell(row, stockCell.value) : null
    if (exported?.untouched) Object.assign(data, { stock_quantity: 0, __stockGiven: 0 })
    const rowHasNoMode = !['merge_stock', 'override_add', 'override_replace', 'skip_row'].includes(requestedRowMode)
    // A file that says neither Add nor Replace, on a shop with sales, may only bring stock to a branch that holds none
    // (this import's own earlier rows aside): there setting and adding are one, and an addition is written once.
    const standing = match && heldBefore && rowHasNoMode && data.__stockGiven === 1 && data.branch_id_explicit
      ? heldBefore.get(`${Number(match.id)}:${Number(data.branch_id)}`) ?? { quantity: 0, own: false } : null
    const bringsTheFirst = standing !== null && (standing.own || standing.quantity === 0)
    // Add adds what the file says to every matched product, whatever its cost; the row's details and price are written as well.
    const fileAdds = Boolean(match) && data.__stockGiven === 1 && rowHasNoMode && (importChoice === 'merge' || bringsTheFirst)
    // A delivery is its own cost record: the product's cost is derived from what is on hand when it is written.
    const receives = Boolean(match) && (fileAdds || addChosen) && Number(data.stock_quantity) > 0 && Boolean(data.branch_id_explicit)
    // "Replace" takes the file's price and cost as they stand; every other way keeps the higher price and averages the cost.
    const fileReplaces = importChoice === 'replace_all' || importChoice === 'replace_columns'
    if (match && !fileReplaces) {
      Object.assign(data, resolveMergedPricing([
        match as unknown as Record<string, unknown>,
        data,
      ]))
    }

    // Cost stopped being identity on Sep 4 2026, so a row whose cost differs
    // from the matched product now merges into it instead of forking a child
    // row -- and the stored cost becomes the mean of the distinct costs.
    //
    // Only when the row actually states a cost of its own, though. Two older
    // rules own the other two cases and neither is being reopened here: a
    // BLANK cost cell keeps the product's existing cost (see
    // preserveExistingMoneyOnBlankCells and the 61-product cost wipe it was
    // written for), and an explicit 0 in the file still lands as 0. Averaging
    // is for costs that were recorded -- resolveMergedCost reads a 0 as "not
    // recorded", which is right when folding two catalog rows and wrong as an
    // answer to an operator who typed the zero.
    const rowStatesACost = !costWasBlank
      && ((Number(data.cost_price_usd) || 0) > 0 || (Number(data.cost_price_khr) || 0) > 0)
    if (match && receives) Object.assign(data, { cost_price_usd: match.cost_price_usd, cost_price_khr: match.cost_price_khr })
    else if (match && rowStatesACost && !fileReplaces) {
      // resolveMergedCostDetail, not resolveMergedCost: when the file's cost
      // and the product's stored cost are more than COST_OUTLIER_RATIO apart
      // the rule refuses to average them and keeps the higher one, and the
      // reviewer has to be able to SEE that on the row -- it is the one case
      // where the stored cost matches neither figure they can point at.
      const costMerge = resolveMergedCostDetail([
        match as unknown as Record<string, unknown>,
        data,
      ])
      Object.assign(data, costMerge.merged)
      for (const outlier of costMerge.outliers) rowWarnings.push(costOutlierWarning(outlier))
    }

    // Reconcile the "Details" field-rule preset (see applyProductDetailFieldRules'
    // doc comment) before `data` is used for the changes diff below or for
    // the actual write in runImportApply -- both read off this same `data`
    // object, so mutating it here is what makes the reviewer's choice
    // actually take effect end-to-end instead of only in local UI state.
    applyProductDetailFieldRules(data, known, str(row._field_rules), productImportMode)
    // 'fill_blank' is a job-level mode (see its type comment) and runs
    // after the per-row Details field-rule preset above -- it's the
    // stronger, whole-import policy, so it's authoritative for every
    // field it covers regardless of whatever the per-row preset (if any
    // was even shown for this mode) decided. In practice the frontend
    // doesn't offer the per-row Details dropdown while this job-level
    // mode is active, so there's normally nothing to override.
    if (productImportMode === 'fill_blank') applyFillBlankOnlyMode(data, known)

    if (invalidCost && (columnCounts('cost_price_usd') || columnCounts('cost_price_khr'))) {
      results.push({ rowNumber: row._rowNumber, action: 'error', code: 'invalid_cost', identifier: sku || barcode || name || null,
        existingId: match?.id ?? null, message: 'invalid_cost: Cost must be a valid non-negative number within the monetary limit.', changes: {}, data: row })
      continue
    }
    const unreadable = unreadableCells.find((cell) => columnCounts(cell.field))
    // Goods are never taken in as today because their date cannot be read. A row without goods goes on, and the date is named as not used.
    const wrongDay = rawReceivedDate && !parsedReceivedDate ? unreadableDate(rawReceivedDate) : null
    const wrongDate = unreadableDates.find(({ column }) => columnCounts(column) && !repeatedDates.includes(column))?.refusal
      ?? (rowWritesStock && (!match || Number(data.stock_quantity) > 0) ? wrongDay : null)
    const cellRefusal = stockCell.kind === 'refused' && rowWritesStock
      ? importQuantityRefusal(stockCell)
      : unreadable ? importCellRefusal(unreadable) : wrongDate ? { code: wrongDate.code, message: wrongDate.message, params: wrongDate.params } : null
    if (cellRefusal && requestedRowMode !== 'skip_row') {
      results.push({ rowNumber: row._rowNumber, action: 'error', ...cellRefusal, identifier: sku || barcode || name || null,
        existingId: match?.id ?? null, changes: {}, data: row })
      continue
    }
    if (exported && !exported.untouched && !(productImportMode === 'replace_all' && exported.single) && requestedRowMode !== 'skip_row') {
      const value = String((stockCell as { value: number }).value)
      results.push({ rowNumber: row._rowNumber, action: 'error', code: 'import_exported_stock_edited', params: { value }, identifier: sku || barcode || name || null, existingId: match?.id ?? null,
        message: `This file was exported from the app, so ${value} is a count, not a delivery. Use Inventory, Import, Set exact count, or leave this cell empty.`, changes: {}, data: row })
      continue
    }
    keepStoredFieldsOnBlankCells(data, known, row)

    // Blank money cells on a matched row keep the existing values -- see
    // preserveExistingMoneyOnBlankCells' own comment for the measured
    // 61-product cost wipe this closes. Runs after the detail-rule presets
    // (money fields aren't in their key list, so there is no overlap).
    // Every mode, a replace too: an empty cell states nothing.
    preserveExistingMoneyOnBlankCells(data, known, row as unknown as Record<string, unknown>)

    // BulkImportModal.tsx's review step lets the reviewer mark an
    // individual row 'skip_row' (IMPORT_DECISION_OPTIONS) without pulling
    // it out of the CSV -- baked into `_action` the same way merge_stock/
    // override_add/override_replace are (see buildCsvForImportJob). This
    // was never actually honored here: 'skip_row' isn't one of the three
    // modes plannedMode below recognizes, so a row marked Skip in the UI
    // fell through to an ordinary update/create and got applied anyway --
    // silently, with no error and no visible sign the reviewer's decision
    // was dropped. Checked and short-circuited before plannedMode/`data`
    // finalize below, same 'skip' RowAction runImportApply's `actionable`
    // filter already excludes writes for elsewhere in this file (e.g. the
    // inventory "already at target quantity" skip a few hundred lines up).
    if (requestedRowMode === 'skip_row') {
      results.push({
        rowNumber: row._rowNumber,
        action: 'skip',
        identifier: sku || barcode || name,
        existingId: match?.id ?? null,
        message: null,
        changes: {},
        data,
      })
      continue
    }

    // A row that states a cost of its own and disagrees with the product it
    // matched is a fresh receipt, not a restatement of the catalog: before
    // Sep 4 2026 it would not have matched at all, it would have become its
    // own child row keeping its own quantity. Now that it lands on the
    // existing row, it has to ADD -- the default path below replaces the
    // branch's quantity outright, which would throw the earlier receipt's
    // units away. A row with a BLANK cost states nothing, so it keeps the
    // long-standing replace semantics a stock-count file relies on.
    const costsDiffer = (incoming: unknown, stored: unknown): boolean => {
      if (incoming == null) return false
      if (stored == null) return true
      return Number(incoming) !== Number(stored)
    }
    const statesADifferentCost = Boolean(match) && !costWasBlank
      && (costsDiffer(data.cost_price_usd, match?.cost_price_usd) || costsDiffer(data.cost_price_khr, match?.cost_price_khr))
    const plannedMode = match && (requestedRowMode === 'merge_stock' || requestedRowMode === 'override_add' || requestedRowMode === 'override_replace')
      ? (requestedRowMode as 'merge_stock' | 'override_add' | 'override_replace')
      : fileAdds
        ? 'override_add' as const
        // A file that says neither Add nor Replace (the old-system take-over of a shop without sales): the rule above, as
        // it was when the file was read. The stored cost moves with every receipt, this file's own included.
        : judgedAtReading?.has(row._rowNumber)
          ? (judgedAtReading.get(row._rowNumber) ?? undefined) as ImportRowResult['plannedMode']
          : !importChoice && (matchedByLotEvidence || statesADifferentCost)
            ? 'merge_stock' as const
            : undefined
    // On a shop with sales such a file may neither replace nor add to the stock that is there: nobody said which.
    if (match && standing && !bringsTheFirst) {
      if (plannedMode === 'merge_stock' || standing.quantity !== Number(data.stock_quantity)) {
        const params = { stock: String(standing.quantity), value: String(data.stock_quantity) }
        results.push({ rowNumber: row._rowNumber, action: 'error', code: 'import_stock_choice_needed', params, identifier: sku || barcode || name || null, existingId: match.id,
          message: `There are ${params.stock} in stock and the file says ${params.value}. Import the file in Products, Import, and choose Add or Replace, or leave this cell empty.`, changes: {}, data: row })
        continue
      }
      // The figure that is there: nothing to write, and nothing that could undo a sale made meanwhile.
      Object.assign(data, { stock_quantity: 0, __stockGiven: 0 })
    }
    // merge_stock writes no details. A person who chose it for the row knows; otherwise the row's details are named as not used.
    const unused = match && requestedRowMode !== 'merge_stock'
      ? typedValuesNotUsed(row, typed, plannedMode === 'merge_stock' ? (match as unknown as Record<string, unknown>) : data, { columnCounts, stockHasNoBranch: rowWritesStock && data.__stockGiven === 1 && !data.branch_id_explicit }) : []
    if (match && wrongDay) unused.push({ field: 'received_date', kept: null, given: wrongDay.params.value })

    results.push({
      rowNumber: row._rowNumber,
      action: match ? 'update' : 'create',
      identifier: sku || barcode || name,
      existingId: match?.id ?? null,
      message: rowWarnings.length ? rowWarnings.map((w) => w.message).join(' ') : null,
      warnings: rowWarnings.length ? rowWarnings : undefined,
      changes: match ? diffFields(match as unknown as Record<string, unknown>, data) : {},
      data,
      plannedMode,
      ...(unused.length ? { unused } : {}),
    })
    // The next row about this product meets what this one leaves behind; a row the person leaves out leaves nothing.
    if (leftOut[String(row._rowNumber)]?.action === 'skip') continue
    if (!match) describedAbove.set(signature, onlyWhatWasTyped(data, row, describedAbove.get(signature)))
    else if (plannedMode !== 'merge_stock') {
      const stored = match as unknown as Record<string, unknown>
      for (const field of PRODUCT_REPLACE_COLUMNS) {
        if (!columnCounts(field) || !(field in stored) || !(field in data)) continue
        stored[field] = data[field]
        const companion = MULTI_VALUE_COMPANION[field]
        if (companion && companion in data) stored[companion] = data[companion]
      }
    }
  }
  return results
}

// The columns a contacts import writes, per table. Shared by classifyContacts (is this row already what the file says?) and the apply
// UPDATE/INSERT in runImportApply, so the two can never disagree about what a row writes. membership_number is written on INSERT only.
export const CONTACT_IMPORT_COLUMNS: Record<'customers' | 'suppliers' | 'delivery_contacts', readonly string[]> = {
  customers: ['name', 'phone', 'phone_normalized', 'address', 'notes', 'email', 'membership_number', 'gender'],
  suppliers: ['name', 'phone', 'address', 'notes', 'email', 'company', 'contact_person', 'gender'],
  delivery_contacts: ['name', 'phone', 'address', 'notes', 'area', 'gender'],
}
// B-C7 (products): the whole-row UPDATE of a matched product (default / override modes and fill_blank) is conditional on at least one
// written column actually differing from what is stored. A re-import of an unchanged file then writes no product row: no row rewrite,
// no updated_at move, none of the three FTS triggers and no stock-revision bump (stock_revision_products_update fires per written row).
// Decided in SQL against the CURRENT row, so a product edited between review and apply is still overwritten exactly as before, and
// nothing is read to decide it. Stock, batch and cost statements around it are separate statements and still run. `IS NOT` is
// null-safe, and COLLATE BINARY keeps a case-only change a change should a column ever gain a NOCASE collation.
const PRODUCT_IMPORT_TEXT_COLUMNS = ['name', 'name_normalized', 'sku', 'barcode', 'category', 'categories', 'unit', 'unit_normalized', 'description', 'brand', 'brands', 'brand_compact', 'supplier', 'discount_type', 'discount_label', 'discount_badge_color', 'discount_starts_at', 'discount_ends_at', 'expiry_date'] as const
const PRODUCT_IMPORT_NUMERIC_COLUMNS = ['selling_price_usd', 'selling_price_khr', 'wholesale_price_usd', 'wholesale_price_khr', 'cost_price_usd', 'cost_price_khr', 'low_stock_threshold', 'out_of_stock_threshold', 'discount_enabled', 'discount_percent', 'discount_amount_usd', 'discount_amount_khr', 'expiry_alert_days'] as const
const PRODUCT_IMPORT_HISTORY_COLUMNS: readonly string[] = [...PRODUCT_IMPORT_TEXT_COLUMNS, ...PRODUCT_IMPORT_NUMERIC_COLUMNS, 'image_path']
  .filter((column) => !['name_normalized', 'unit_normalized', 'brand_compact'].includes(column))
export function productImportChangedGuardSql(includesImage: boolean): string {
  const differs = [
    ...PRODUCT_IMPORT_TEXT_COLUMNS.map((column) => `${column} IS NOT @${column} COLLATE BINARY`),
    ...PRODUCT_IMPORT_NUMERIC_COLUMNS.map((column) => `${column} IS NOT @${column}`),
    // The cost's purchase_price twin is written as COALESCE(cost, 0): compared against that exact expression.
    `purchase_price_usd IS NOT ${costMirrorSql('@cost_price_usd')}`,
    `purchase_price_khr IS NOT ${costMirrorSql('@cost_price_khr')}`,
    ...(includesImage ? ['image_path IS NOT @image_path COLLATE BINARY'] : []),
  ]
  return ` AND (${differs.join(' OR ')})`
}

const CONTACT_IMPORT_AUDIT_ENTITY = { customers: 'customer', suppliers: 'supplier', delivery_contacts: 'delivery_contact' } as const

// What an import replaced on a contact stays in that contact's own history, in the same save as the change, like an edit by hand (routes/contacts.ts).
// `changes` was judged against the stored row in this same run, and the stale guard refuses the save if the row moved since, so it is the true old text.
export function contactImportHistoryStatement(
  table: 'customers' | 'suppliers' | 'delivery_contacts', row: ImportRowResult, actor: { id: number | null; name: string | null }, jobId: string,
): { sql: string; params: Record<string, unknown> } | null {
  const before: Record<string, unknown> = {}
  const after: Record<string, unknown> = {}
  for (const [key, change] of Object.entries((row.changes || {}) as Record<string, { from: unknown; to: unknown }>)) {
    before[key] = change.from
    after[key] = change.to
  }
  const keys = CONTACT_IMPORT_COLUMNS[table].filter((column) => column in after && column !== 'membership_number' && column !== 'phone_normalized')
  const change = keys.length ? changedFields(before, after, { keys }) : null
  if (!change) return null
  return buildAuditStatement(actor.id, actor.name, 'update', CONTACT_IMPORT_AUDIT_ENTITY[table], String(row.existingId),
    { source: 'import', importJobId: jobId, row: row.rowNumber, name: (row.data as Record<string, unknown>).name ?? null }, change)
}

export const CONTACT_IMPORT_UNCHANGED_CODE ='contact_import_unchanged'
export const CONTACT_IMPORT_UNCHANGED_MESSAGE = 'No changes: this row already matches the record on file.'

// True when an UPDATE of these merged values would leave every written column exactly as stored (null and blank count as equal, the
// same rule the review's "changes" column uses). Such an update would still rewrite every column and bump updated_at.
export function contactImportUpdateIsNoop(table: 'customers' | 'suppliers' | 'delivery_contacts', existing: Record<string, unknown>, merged: Record<string, unknown>): boolean {
  const incoming: Record<string, unknown> = {}
  for (const column of CONTACT_IMPORT_COLUMNS[table]) {
    if (column === 'membership_number') continue
    incoming[column] = merged[column]
  }
  return Object.keys(diffFields(existing, incoming)).length === 0
}

/** `confirmed`: when the rows are written, the values each may empty. Without it the rows are only looked at, and name what they would empty. */
export async function classifyContacts(
  db: D1Compat, table: 'customers' | 'suppliers' | 'delivery_contacts', rows: ParsedCsvRow[], policyJson?: string | null, confirmed?: ReadonlyMap<number, ConfirmedEmpty>,
): Promise<ImportRowResult[]> {
  const contactMode = table === 'delivery_contacts' ? 'area' : 'address'
  // A contact that was changed after the list was made keeps its values: nobody was asked about the new ones.
  const optionsAsked = new Map<number, number>()
  const mayEmpty = (rowNumber: number, record: { id: number; updated_at?: unknown }) => (field: string, values = 1) => {
    if (!confirmed) {
      if (field === 'contact_options') optionsAsked.set(rowNumber, (optionsAsked.get(rowNumber) ?? 0) + values)
      return true
    }
    const yes = confirmed.get(rowNumber)
    return yes?.contact === Number(record.id) && yes.savedAt === (str(record.updated_at) || null) && yes.fields.includes(field)
  }
  // Full rows (not just id/name/phone) so a matched row can be merged
  // field-by-field against what's actually stored, per getContactMergePolicy.
  const existing = await db.prepare(`SELECT * FROM "${table}" ORDER BY id ASC`).all<Record<string, unknown> & { id: number; name: string | null; phone: string | null }>()
  type ExistingContact = Record<string, unknown> & { id: number; name: string | null; phone: string | null }
  const byPhone = new Map<string, ExistingContact[]>()
  const byName = new Map<string, ExistingContact[]>()
  // Customers only -- membership_number is the account's real identifier
  // (see the auto-generation block below), so a re-import that supplies
  // an existing membership_number should match that specific account even
  // if the name/phone on file has since changed, same as re-importing an
  // existing product by barcode does regardless of a name edit.
  const byMembership = table === 'customers'
    ? new Map<string, ExistingContact[]>()
    : null
  for (const record of existing) {
    // Every stored option, like the write guard: a phone on a 4th option must resolve to its owner here, or the row reads as a create and the guard aborts the apply.
    for (const phoneKey of collectAllContactPhones(record, contactMode)) {
      const contacts = byPhone.get(phoneKey) || []
      contacts.push(record)
      byPhone.set(phoneKey, contacts)
    }
    if (str(record.name)) {
      const contacts = byName.get(normalizeContactName(record.name)) || []
      contacts.push(record)
      byName.set(normalizeContactName(record.name), contacts)
    }
    if (byMembership && str((record as { membership_number?: unknown }).membership_number)) {
      const membershipKey = lower(str((record as { membership_number?: unknown }).membership_number))
      const contacts = byMembership.get(membershipKey) || []
      contacts.push(record)
      byMembership.set(membershipKey, contacts)
    }
  }
  const policy = getContactMergePolicy(policyJson)
  // Reviewer overrides -- same decisionsByRowNumber policy_json blob the
  // 'skip' override already reads in runImportApply's post-classify loop,
  // consulted here instead (pre-match) so a 'force_create' override can
  // change *which* branch a row takes, not just skip it after the fact.
  const decisions = getDecisionMap(policyJson)

  // Customers only: "no such thing as no membership id" -- every customer
  // row this import creates, or merges into, ends up with a
  // membership_number, auto-generated when neither the imported row nor the
  // matched existing record has one.
  //
  // This used to be a SECOND, independent `LCMN-XXXXXXXX` random generator
  // duplicating routes/contacts.ts's. Two minters on one column is a
  // collision waiting for the day someone imports a spreadsheet while a
  // cashier registers a walk-in. Both now come from lib/membershipNumber.ts:
  // one house format (`LC-#####`), one gap-fill rule. The allocator is the
  // synchronous flavour, seeded from the full `existing` snapshot this pass
  // already loaded (no D1 round trip per row) plus all supplied IDs, and
  // remembers every number it hands out so blank rows cannot take a later
  // row's ID either. The partial UNIQUE index from migration 0015 stays the
  // final arbiter at write time.
  //
  // The seed must ALSO union portal_accounts.membership_id, same as
  // mintMembershipNumber() does for every other minting path (manual add,
  // storefront signup): a bulk import never WRITES portal_accounts, but a
  // portal signup can reserve a slot in it with no matching customer row yet
  // (e.g. a signup whose contact fold failed) -- that slot is a real
  // reservation in the ONE shared sequence, not something only the customers
  // table gets a say over, so an import that never consulted it could hand a
  // blank row the exact number a pending portal account already holds.
  const portalTaken = table === 'customers'
    ? (await db.prepare(`SELECT membership_id FROM portal_accounts WHERE ${membershipGlob('membership_id')}`).all<{ membership_id: string }>())
      .map((record) => record.membership_id)
    : []
  const nextMembershipNumber = table === 'customers'
    ? createMembershipNumberAllocator([
        ...existing.map((record) => (record as { membership_number?: unknown }).membership_number),
        ...rows.map((row) => row.membership_number),
        ...portalTaken,
      ])
    : (): string => { throw new Error('Membership numbers are customers-only') }

  // Same-name-can't-coexist rule applies within one file too, not just
  // against the existing DB: if two rows in the same import both end up
  // as "new contact" with the same name, the second one merges into the
  // first instead of both landing as two contacts sharing a name. Keyed
  // by lower(name) -> index into `results` of the first 'create' row for
  // that name (there's no DB id yet to key on -- the row hasn't been
  // written -- so later duplicates get folded into that pending row's
  // `data` directly instead of pointing at an existingId).
  const pendingCreateByName = new Map<string, number>()
  const pendingCreateByPhone = new Map<string, { index: number; rowNumber: number; name: string }>()
  const pendingCreateByMembership = new Map<string, { index: number; rowNumber: number; name: string }>()
  const rememberPendingPhones = (index: number, rowNumber: number, data: Record<string, unknown>) => {
    for (const phoneKey of collectContactPhones(data, contactMode)) {
      if (!pendingCreateByPhone.has(phoneKey)) pendingCreateByPhone.set(phoneKey, { index, rowNumber, name: str(data.name) })
    }
  }
  // The same for a number that a row brings to a saved contact. Without it both rows were judged good and the guard of the second write
  // stopped the whole file.
  const broughtPhones = new Map<string, { rowNumber: number; name: string; contact: number }>()
  const phoneOfEarlierRow = (phoneKeys: readonly string[], contact: number | null) => phoneKeys.map((key) => broughtPhones.get(key)).find((owner) => owner && owner.contact !== contact)
    ?? (contact == null ? undefined : phoneKeys.map((key) => pendingCreateByPhone.get(key)).find((owner) => owner))
  const phoneInRow = (owner: { rowNumber: number; name: string }): Pick<ImportRowResult, 'action' | 'code' | 'message' | 'params'> => ({
    action: 'error', code: 'contact_phone_in_row', params: { row: owner.rowNumber, name: owner.name },
    message: `Row ${owner.rowNumber} (${owner.name}) of this file already has this phone number. This row was not written.`,
  })

  // Same idea as pendingCreateByName, but for rows that DO match an
  // existing DB record: two rows in this file that both resolve to the
  // same existingId (e.g. one matches by membership_number, another by
  // name; or the same identifier appears twice) used to each become their
  // own separate 'update' result applied sequentially -- not
  // corrupting (last write wins per field, no duplicate contact), but
  // silently inconsistent with how the create-path collision just above
  // is handled. Keyed by existingId -> index into `results` of the first
  // 'update' row for that id, so a later row in the file folds its field
  // changes into that row instead of shipping a second, separate update.
  const pendingUpdateByExistingId = new Map<number, number>()

  const results: ImportRowResult[] = []
  for (const submitted of rows) {
    // A file exported while a name or a note was hidden (097 *** 822) carries the mask, not the value: that cell reads as empty (review B1).
    const row = scrubMaskedInput(submitted) as ParsedCsvRow
    const name = str(row.name)
    // A file exported while the number was hidden (012 *** 678) must not overwrite the real one.
    if (rowHasMaskedPhone(row)) {
      results.push({ rowNumber: row._rowNumber, action: 'error', code: 'masked_phone_input', identifier: name || null, existingId: null, message: MASKED_PHONE_MESSAGE, changes: {}, data: row })
      continue
    }
    const contactState = buildImportedContactState(row, contactMode)
    const phone = formatPhoneP8(contactState.primary.phone || str(row.phone))
    const address = storeContactOptions(contactState.options.map((option) => ({ ...option, phone: option.phone == null ? null : formatPhoneP8(option.phone) })))
    const phoneKey = canonicalizePhone(phone)
    const phoneKeys = collectContactPhones({ phone, address }, contactMode)
    if (!name) {
      results.push({ rowNumber: row._rowNumber, action: 'error', code: 'import_name_missing', identifier: phone || null, existingId: null, message: 'Missing required field: name', changes: {}, data: row })
      continue
    }
    // Membership identifies an existing customer. A phone may identify the
    // same-name contact, but a phone-only/different-name collision is never
    // auto-merged: manual add/edit hard-blocks that shape, so import refuses
    // the row and leaves it visible for review too.
    const membershipRaw = table === 'customers' ? str(row.membership_number) : ''
    const membershipMatches = table === 'customers' && byMembership && membershipRaw ? byMembership.get(lower(membershipRaw)) || [] : []
    const membershipMatch = membershipMatches.length === 1 ? membershipMatches[0] : null
    const phoneMatches = [...new Map(phoneKeys.flatMap((key) => byPhone.get(key) || []).map((candidate) => [Number(candidate.id), candidate])).values()]
    const compatiblePhoneMatches = phoneMatches.filter((candidate) => normalizeContactName(candidate.name) === normalizeContactName(name))
    const phoneMatch = compatiblePhoneMatches.length === 1 ? compatiblePhoneMatches[0] : null
    const rowDecision = decisions[String(row._rowNumber)]
    // A row the person left out is judged for itself: it adds nothing to another row of the file and takes no number from one.
    const leftOut = rowDecision?.action === 'skip'
    const selectedTargetValue = rowDecision?.target_existing_id
    const hasSelectedTarget = typeof selectedTargetValue === 'number'
      && Number.isSafeInteger(selectedTargetValue)
      && selectedTargetValue > 0
    const selectedTargetId = hasSelectedTarget ? selectedTargetValue : NaN
    const rawNameMatches = !membershipMatch && !phoneMatch
      ? [...(byName.get(normalizeContactName(name)) || [])].sort((a, b) => Number(a.id) - Number(b.id))
      : []
    // A name match is this app's best guess, not a real identifier the way
    // phone (suppliers/delivery contacts) or membership_number (customers)
    // is -- the reviewer can override it with a 'force_create' decision on
    // this row if two genuinely different people happen to share a name,
    // rather than this import silently merging them. Never overridable for
    // a membership/phone match, which identify one specific real account.
    const forceCreate = rowDecision?.action === 'force_create'
    const selectedNameMatch = hasSelectedTarget
      ? rawNameMatches.find((candidate) => Number(candidate.id) === selectedTargetId) || null
      : null
    const nameMatch = forceCreate
      ? null
      : hasSelectedTarget ? selectedNameMatch : rawNameMatches.length === 1 ? rawNameMatches[0] : null
    const match = membershipMatch || phoneMatch || nameMatch
    const phoneConflictMatch = match
      ? phoneMatches.find((candidate) => Number(candidate.id) !== Number(match.id)) || null
      : phoneMatches.find((candidate) => normalizeContactName(candidate.name) !== normalizeContactName(name)) || null
    // membership_number is the strongest identifier for a customer (see
    // the match-priority comment above), so an explicit number on the row
    // always wins the match itself -- there's no way for this row to
    // resolve to some *other* record while also carrying a number that
    // belongs to a third existing customer; whichever record that number
    // belongs to simply becomes `match`. What CAN still happen is a typo'd
    // or copy-pasted membership_number that happens to belong to a real
    // account, silently redirecting this row's data onto the wrong
    // person. Defense-in-depth for that: if the match came from
    // membership_number and the row's own imported name doesn't resemble
    // the matched record's name at all, flag it -- not blocked, since a
    // legitimate name change is common (marriage, correction), but
    // surfaced so a reviewer can catch the "this really is someone else's
    // number" case before it merges in silently.
    const membershipNameMismatch = !!(membershipMatch && name && str(membershipMatch.name) && normalizeContactName(name) !== normalizeContactName(membershipMatch.name))
    // Contact Options (up to 3 extra name/phone/email/address-or-area
    // entries per contact -- see contactOptions.ts) come from either the
    // legacy indexed contact_label_1../contact_address_1.. CSV columns or a
    // single contact_options JSON cell matching serializeContactOptions()'s
    // own output. Falls back to the plain phone/email/address(/area)
    // columns when a row has neither, so existing CSVs import unchanged.
    const data: Record<string, unknown> = {
      name,
      phone: phone || null,
      address,
      notes: str(row.notes) || null,
    }
    // The day the contact was added: an empty cell is now. Only a new contact takes it, a saved one keeps its own, so a date
    // that cannot be read refuses the first and is named as not used for the second.
    const added = readContactDate(row)
    data.created_at = added.at
    const dateNotUsed: ImportRowWarning[] = added.refused ? [{
      kind: 'other', code: CONTACT_DATE_NOT_USED, params: { value: added.refused.params.value },
      message: `The date "${added.refused.params.value}" cannot be read and is not used. A saved contact keeps the day it was added.`,
    }] : []
    if (table === 'customers') {
      data.email = contactState.primary.email || str(row.email) || null
      data.phone_normalized = phoneKey
      data.membership_number = str(row.membership_number) || null
      data.gender = normalizeContactGender(row.gender)
      // New customer, no membership_number on the row -- assign one now
      // rather than leaving it null. Matched/merged customers are handled
      // further down, once we know whether the existing record already
      // has one (that always wins over generating a new one).
      if (!match && !str(data.membership_number)) data.membership_number = nextMembershipNumber()
    } else if (table === 'suppliers') {
      data.email = contactState.primary.email || str(row.email) || null
      data.company = str(row.company) || null
      data.contact_person = contactState.primary.name || str(row.contact_person) || null
      // Gender parity with customers (migration 0022) -- same normalizer,
      // same optional/single-value shape.
      data.gender = normalizeContactGender(row.gender)
    } else {
      data.area = contactState.primary.area || contactState.place
      data.gender = normalizeContactGender(row.gender)
    }
    const reviewCandidates = rawNameMatches.length
      ? rawNameMatches
      : (membershipMatch || phoneMatch) ? [membershipMatch || phoneMatch] as ExistingContact[] : []
    const contactMatchCandidates = reviewCandidates.map((candidate) => ({
      id: Number(candidate.id),
      name: str(candidate.name) || null,
      phone: str(candidate.phone) || null,
      ...(table === 'customers' ? { membership_number: str(candidate.membership_number) || null } : {}),
    }))
    const selectedStrongMatchDrift = hasSelectedTarget
      && !forceCreate
      && !!(membershipMatch || phoneMatch)
      && Number((membershipMatch || phoneMatch)?.id) !== selectedTargetId
    const selectedNameMatchDrift = hasSelectedTarget && !forceCreate && !membershipMatch && !phoneMatch && !selectedNameMatch
    const ambiguousNameMatch = !forceCreate && !membershipMatch && !phoneMatch && rawNameMatches.length > 1 && !selectedNameMatch
    if (selectedStrongMatchDrift || selectedNameMatchDrift || ambiguousNameMatch) {
      const message = ambiguousNameMatch && !hasSelectedTarget
        ? `"${name}" matches ${rawNameMatches.length} existing ${table === 'customers' ? 'customers' : table === 'suppliers' ? 'suppliers' : 'delivery contacts'}. Choose the exact record before importing; no match was guessed.`
        : `The selected contact id ${selectedTargetId} is no longer a current match for "${name}". Review this row again; no contact was changed.`
      results.push({
        rowNumber: row._rowNumber,
        action: 'error',
        identifier: phone || name,
        existingId: null,
        message,
        warnings: [{ kind: 'name_match', message }],
        changes: {},
        data,
        contactMatchCandidates,
        contactMatchTargetInvalid: true,
      })
      continue
    }
    if (membershipMatches.length > 1) {
      const message = `Membership number "${membershipRaw}" resolves to ${membershipMatches.length} existing customers after trim/case normalization. This row was refused for review; no membership number was changed.`
      results.push({
        rowNumber: row._rowNumber,
        action: 'error',
        identifier: membershipRaw || phone || name,
        existingId: null,
        message,
        warnings: [{ kind: 'membership_mismatch', message }],
        changes: {},
        data,
      })
      continue
    }
    if (phoneConflictMatch) {
      const message = `Phone "${phone}" already belongs to a different ${table === 'customers' ? 'customer' : table === 'suppliers' ? 'supplier' : 'delivery contact'}, "${phoneConflictMatch.name}" (id ${phoneConflictMatch.id}). This row was refused instead of merging or creating a duplicate.`
      results.push({
        rowNumber: row._rowNumber,
        action: 'error',
        identifier: phone || name,
        existingId: phoneConflictMatch.id,
        message,
        warnings: [{ kind: 'membership_phone_conflict', message }],
        changes: {},
        data,
      })
      continue
    }
    if (match) {
      // A name-only match (no phone match) means this row and the
      // existing record agree on name but nothing else was used to find
      // it -- surfaced as a warning either way (skip or merge) so the
      // person reviewing knows *why* this became an update instead of a
      // new row: same name already exists, and this app never creates a
      // second contact sharing an existing one's name (merges into it
      // instead, same as a phone match always has).
      const matchWarnings: ImportRowWarning[] = nameMatch
        ? [{ kind: 'name_match', message: `"${name}" already exists (id ${match.id}) -- merging into that record instead of creating a duplicate.` }]
        : []
      if (membershipNameMismatch) {
        matchWarnings.push({ kind: 'membership_mismatch', message: `Membership number "${membershipRaw}" belongs to "${match.name}" on file, but this row's name is "${name}" -- double-check this is the same person before applying.` })
      }
      if (policy.conflictMode === 'skip') {
        results.push({
          rowNumber: row._rowNumber,
          action: 'skip',
          identifier: phone || name,
          existingId: match.id,
          message: matchWarnings[0]?.message || null,
          warnings: matchWarnings,
          changes: {},
          data,
        })
        continue
      }
      const { merged, tooMany } = mergeContactRow(match, data, row, contactState, contactMode, policy, mayEmpty(row._rowNumber, match))
      if (tooMany) {
        results.push({ rowNumber: row._rowNumber, identifier: phone || name, existingId: match.id, changes: {}, data, ...contactOptionsRefusal(tooMany, row, contactMode) })
        continue
      }
      const held = new Set(collectAllContactPhones(match, contactMode))
      const brought = collectAllContactPhones(merged, contactMode).filter((key) => !held.has(key))
      const phoneOwner = phoneOfEarlierRow(brought, match.id)
      if (phoneOwner) {
        results.push({ rowNumber: row._rowNumber, identifier: phone || name, existingId: match.id, changes: {}, data, ...phoneInRow(phoneOwner) })
        continue
      }
      if (!leftOut) for (const key of brought) if (!broughtPhones.has(key)) broughtPhones.set(key, { rowNumber: row._rowNumber, name: str(match.name) || name, contact: match.id })
      // name is required regardless of rule -- fall back to whichever side has it.
      if (!str(merged.name)) merged.name = data.name || match.name
      if (table === 'customers') {
        merged.membership_number = match.membership_number ?? null
        merged.phone_normalized = canonicalizePhone(merged.phone)
      }
      // Deliberately NOT auto-assigned on the merge path (only on true
      // creation, just above) -- a matched existing customer keeps
      // whatever membership_number it already had, blank or not; this
      // import never invents one for a record it didn't create. Backfilling
      // every legacy blank on its next unrelated import touch was the
      // original design here but is a separate decision (bulk-assign
      // numbers to existing blank customers) from "does creating a new
      // customer need one", which is the only thing this import is for.

      // A second (or third...) row in this same file that also resolves
      // to this same existingId used to become its own independent
      // 'update' result, applied sequentially against the DB -- not
      // corrupting, but inconsistent with how two brand-new rows sharing
      // a name already fold together above. Fold here too: later rows
      // merge their fields into the first pending update for this id
      // (using the same conflictMode/fieldRules resolution, treating the
      // pending row's current value as "existing") instead of shipping a
      // second update for the same record.
      const pendingUpdateIndex = leftOut ? undefined : pendingUpdateByExistingId.get(match.id)
      if (pendingUpdateIndex != null) {
        const pending = results[pendingUpdateIndex]
        const pendingData = pending.data as Record<string, unknown>
        const later = mergeContactRow(pendingData, data, row, contactState, contactMode, policy, mayEmpty(pending.rowNumber, match), true)
        if (later.tooMany) {
          results.push({ rowNumber: row._rowNumber, identifier: phone || name, existingId: match.id, changes: {}, data, ...contactOptionsRefusal(later.tooMany, row, contactMode) })
          continue
        }
        Object.assign(pendingData, later.merged)
        if (!str(pendingData.name)) pendingData.name = data.name || match.name
        if (table === 'customers') pendingData.phone_normalized = canonicalizePhone(pendingData.phone)
        pending.changes = diffFields(match as unknown as Record<string, unknown>, pendingData)
        const dupWarning: ImportRowWarning = { kind: 'duplicate_row_match', message: `Also matched "${match.name}" (id ${match.id}), already being updated earlier in this file (row ${pending.rowNumber}) -- merged into that row instead of applying separately.` }
        pending.warnings = [...(pending.warnings || []), dupWarning]
        results.push({
          rowNumber: row._rowNumber,
          action: 'skip',
          identifier: phone || name,
          existingId: match.id,
          message: dupWarning.message,
          warnings: [dupWarning, ...dateNotUsed],
          changes: {},
          data,
        })
        continue
      }
      if (!leftOut) pendingUpdateByExistingId.set(match.id, results.length)
      results.push({
        rowNumber: row._rowNumber,
        action: 'update',
        identifier: phone || name,
        existingId: match.id,
        message: matchWarnings[0]?.message || null,
        warnings: [...matchWarnings, ...dateNotUsed],
        changes: diffFields(match as unknown as Record<string, unknown>, merged),
        data: merged,
        expectedUpdatedAt: str(match.updated_at) || null,
      })
      continue
    }
    if (added.refused) {
      const { code, message, params } = added.refused
      results.push({ rowNumber: row._rowNumber, action: 'error', code, message, params, identifier: phone || name, existingId: null, changes: {}, data })
      continue
    }
    // No DB match, but does this name collide with an earlier new row
    // from this same file? Fold into that pending row rather than
    // queuing up a second contact with the same name -- unless this row's
    // own 'force_create' override says these are genuinely two different
    // people who happen to share a name (same override as the DB-match
    // case above).
    const membershipKey = table === 'customers' ? lower(str(data.membership_number)) : ''
    const pendingMembership = membershipKey ? pendingCreateByMembership.get(membershipKey) : null
    if (pendingMembership && normalizeContactName(pendingMembership.name) !== normalizeContactName(name)) {
      const message = `Membership number "${data.membership_number}" already belongs to a different customer being created earlier in this file (row ${pendingMembership.rowNumber}, "${pendingMembership.name}"). This row was refused for review.`
      results.push({
        rowNumber: row._rowNumber,
        action: 'error',
        identifier: membershipKey,
        existingId: null,
        message,
        warnings: [{ kind: 'membership_mismatch', message }],
        changes: {},
        data,
      })
      continue
    }
    const pendingPhone = phoneKeys.map((key) => pendingCreateByPhone.get(key)).find((candidate) => candidate != null) || null
    if (pendingPhone && normalizeContactName(pendingPhone.name) !== normalizeContactName(name)) {
      const message = `Phone "${phone}" already belongs to a different contact being created earlier in this file (row ${pendingPhone.rowNumber}, "${pendingPhone.name}"). This row was refused.`
      results.push({
        rowNumber: row._rowNumber,
        action: 'error',
        identifier: phone || name,
        existingId: null,
        message,
        warnings: [{ kind: 'membership_phone_conflict', message }],
        changes: {},
        data,
      })
      continue
    }
    const phoneOwner = phoneOfEarlierRow(phoneKeys, null)
    if (phoneOwner) {
      results.push({ rowNumber: row._rowNumber, identifier: phone || name, existingId: null, changes: {}, data, ...phoneInRow(phoneOwner) })
      continue
    }
    // A reviewer's force_create decision only overrides a tentative name
    // match. Phone and membership are stronger identities, so identical
    // rows sharing either one still fold into their earlier pending create
    // instead of queuing a write that manual add would refuse.
    const pendingIndex = leftOut ? null : pendingMembership?.index
      ?? pendingPhone?.index
      ?? (forceCreate ? null : pendingCreateByName.get(normalizeContactName(name)))
    if (pendingIndex != null) {
      const pending = results[pendingIndex]
      const pendingData = pending.data as Record<string, unknown>
      // merge_blank_only-style fold: only fills fields the pending row
      // doesn't already have a value for, same rule as a real DB merge --
      // the earlier row in the file wins on anything both rows set. The
      // address cell holds several values, so it is filled part by part.
      const later = mergeContactRow(pendingData, data, row, contactState, contactMode, { conflictMode: 'merge', fieldRules: {} }, () => false, true)
      if (later.tooMany) {
        results.push({ rowNumber: row._rowNumber, identifier: phone || name, existingId: null, changes: {}, data, ...contactOptionsRefusal(later.tooMany, row, contactMode) })
        continue
      }
      for (const key of Object.keys(data)) {
        if (key !== 'address' && !str(pendingData[key]) && str((data as Record<string, unknown>)[key])) pendingData[key] = (data as Record<string, unknown>)[key]
      }
      pendingData.address = later.merged.address
      if (table === 'customers') pendingData.phone_normalized = canonicalizePhone(pendingData.phone)
      rememberPendingPhones(pendingIndex, pending.rowNumber, pendingData)
      if (table === 'customers' && str(pendingData.membership_number)) {
        pendingCreateByMembership.set(lower(str(pendingData.membership_number)), { index: pendingIndex, rowNumber: pending.rowNumber, name: str(pendingData.name) })
      }
      results.push({
        rowNumber: row._rowNumber,
        action: 'skip',
        identifier: phone || name,
        existingId: null,
        message: `"${name}" is already being created earlier in this file (row ${pending.rowNumber}) -- merged into that row instead of creating a duplicate.`,
        warnings: [{ kind: 'name_match', message: `"${name}" already appears earlier in this file (row ${pending.rowNumber}) -- merging into that row instead of creating a duplicate.` }],
        changes: {},
        data,
      })
      continue
    }
    if (contactState.options.length > CONTACT_OPTION_LIMIT) {
      results.push({ rowNumber: row._rowNumber, identifier: phone || name, existingId: null, changes: {}, data, ...contactOptionsRefusal(contactState.options.length, row, contactMode) })
      continue
    }
    // Note when 'force_create' actually changed the outcome (there really
    // was a same-name match/collision this row bypassed) -- kept as a
    // (non-serious) warning purely for the applied-results audit trail, not
    // to re-prompt review of something the reviewer just explicitly decided.
    const forcedNote: ImportRowWarning[] = forceCreate && (rawNameMatches.length > 0 || pendingCreateByName.has(normalizeContactName(name)))
      ? [{ kind: 'other', message: `Created as a separate contact from "${name}" on file/record, per reviewer override.` }]
      : []
    const createWarnings = [...forcedNote]
    if (!forceCreate && !leftOut) pendingCreateByName.set(normalizeContactName(name), results.length)
    if (!leftOut) rememberPendingPhones(results.length, row._rowNumber, data)
    if (table === 'customers' && membershipKey && !leftOut) pendingCreateByMembership.set(membershipKey, { index: results.length, rowNumber: row._rowNumber, name })
    results.push({
      rowNumber: row._rowNumber,
      action: 'create',
      identifier: phone || name,
      existingId: null,
      message: createWarnings[0]?.message || null,
      warnings: createWarnings,
      changes: {},
      data,
    })
  }
  // B-C7: a matched row whose merged values equal what is stored writes nothing. Decided once, after the whole file is read, because
  // later rows of the same file fold into a pending update (so its final values are only known now). The row stays in the review as a
  // skip with a code the review restates in either language; its match warnings stay on the result, except that a membership_mismatch
  // row stays an update so its confirmation prompt is not hidden.
  const existingById = new Map<number, ExistingContact>()
  for (const record of existing) existingById.set(Number(record.id), record)
  for (const result of results) {
    if (result.action !== 'update' || result.existingId == null) continue
    const record = existingById.get(Number(result.existingId))
    if (!record) continue
    const emptied = [...emptiedContactFields(record, result.data as Record<string, unknown>, contactMode), ...Array.from({ length: optionsAsked.get(result.rowNumber) ?? 0 }, () => 'contact_options')]
    if (emptied.length) result.emptied = emptied
    if (!contactImportUpdateIsNoop(table, record, result.data as Record<string, unknown>)) continue
    // A membership number that belongs to a differently named record asks the reviewer to confirm it is the same person: that stays visible as an update.
    if (result.warnings?.some((warning) => warning.kind === 'membership_mismatch')) continue
    result.action = 'skip'
    result.code = CONTACT_IMPORT_UNCHANGED_CODE
    result.params = {}
    result.message = CONTACT_IMPORT_UNCHANGED_MESSAGE
    result.changes = {}
  }
  return results
}

// One template/job per action, instead of a single combined template with
// a free-text 'action' column mixing add/remove/set row-to-row (easy to
// mistype, easy to end up with an unintended mix). `null` is the legacy
// path: an older combined-template CSV, or a raw API call that doesn't set
// this -- classifyInventory falls back to reading row.movement_type /
// quantity sign per row exactly as it always did, so nothing already
// integrated against the old shape breaks.
export type InventoryImportAction = 'add' | 'remove' | 'set'

export function getInventoryImportAction(policyJson: string | null | undefined): InventoryImportAction | null {
  try {
    const policy = policyJson ? JSON.parse(policyJson) : {}
    return (['add', 'remove', 'set'] as string[]).includes(policy?.inventory_action) ? (policy.inventory_action as InventoryImportAction) : null
  } catch (_) {
    return null
  }
}

export interface InventoryMovementCostSnapshot {
  unitCostUsd: number | null
  unitCostKhr: number | null
  totalCostUsd: number | null
  totalCostKhr: number | null
}

// Resolve once while the import row is classified. The returned values travel
// inside the persisted/apply plan, so a product price edit between review and
// apply cannot rewrite the history that this action records. `undefined`
// means the file left the cell blank and therefore uses the then-current
// product fallback; numeric zero is an explicit, preserved value.
export function inventoryMovementCostSnapshot(input: {
  explicitUsd?: number
  explicitKhr?: number
  fallbackUsd?: number | null
  fallbackKhr?: number | null
  quantity: number
}): InventoryMovementCostSnapshot {
  const finiteOrNull = (value: unknown): number | null => {
    if (value === null || value === undefined || value === '') return null
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) {
      throw new Error('Inventory movement cost is outside the supported numeric range. Correct the cost and analyze the import again.')
    }
    return parsed
  }
  const unitCostUsd = input.explicitUsd !== undefined ? finiteOrNull(input.explicitUsd) : finiteOrNull(input.fallbackUsd)
  const unitCostKhr = input.explicitKhr !== undefined ? finiteOrNull(input.explicitKhr) : finiteOrNull(input.fallbackKhr)
  const magnitude = Math.abs(Number(input.quantity) || 0)
  const totalCostUsd = unitCostUsd === null ? null : unitCostUsd * magnitude
  const totalCostKhr = unitCostKhr === null ? null : unitCostKhr * magnitude
  if ((totalCostUsd !== null && !Number.isFinite(totalCostUsd))
    || (totalCostKhr !== null && !Number.isFinite(totalCostKhr))) {
    throw new Error('Inventory movement cost is outside the supported numeric range. Correct the cost and analyze the import again.')
  }
  return {
    unitCostUsd,
    unitCostKhr,
    totalCostUsd,
    totalCostKhr,
  }
}

const INVENTORY_MOVEMENT_COST_FIELDS = [
  'unit_cost_usd', 'unit_cost_khr', 'total_cost_usd', 'total_cost_khr',
] as const

export const INVENTORY_RECEIPT_PLAN_VERSION = 1

function inventoryReceiptCostRefusal(cost: unknown, freeGoods: boolean): string | null {
  // The legacy inventory CSV has no supplier selector. This is only the cost
  // half of the shared gate; do not invent supplier attribution for imports.
  return stockReceiptGateMessage(stockReceiptGateCode({ isStockIn: true, lotAttributionDeferred: true,
    unitCostUsd: cost as number | null, freeGoods }))
}

export function inventoryReceiptCostSnapshot(input: { explicitUsd?: number; explicitKhr?: number; quantity: number }): InventoryMovementCostSnapshot {
  const unitCostUsd = input.explicitUsd ?? null
  const unitCostKhr = input.explicitKhr ?? null
  return {
    unitCostUsd, unitCostKhr,
    totalCostUsd: unitCostUsd === null ? null : multiplyMoney4(unitCostUsd, input.quantity),
    totalCostKhr: unitCostKhr === null ? null : multiplyMoney4(unitCostKhr, input.quantity),
  }
}

export function applyAnalyzedInventoryCostSnapshots(
  results: ImportRowResult[],
  analyzedByRow: Map<number, ImportRowResult>,
): ImportRowResult[] {
  return results.map((result) => {
    if (result.action !== 'create') return result
    const analyzed = analyzedByRow.get(result.rowNumber)
    // Refused when the file was read, and shown so to the person: it stays refused.
    if (analyzed?.action === 'error') return analyzed
    // "Set exact count": the person confirmed the count. Stock that sold or came in since the reading changes the
    // difference to it, not the count, so the difference is the one of now.
    const confirmed = analyzed?.stockTarget
    if (result.stockTarget && confirmed && result.existingId === analyzed?.existingId
      && result.stockTarget.branchId === confirmed.branchId && result.stockTarget.quantity === confirmed.quantity) return result
    if (!analyzed || analyzed.action !== 'create') {
      throw new Error(`Inventory import row ${result.rowNumber} was not an approved stock action. Analyze the import again before applying.`)
    }
    const plannedData = analyzed.data as Record<string, unknown>
    const currentData = result.data as Record<string, unknown>
    const isReceipt = currentData.inventory_receipt_plan_version === INVENTORY_RECEIPT_PLAN_VERSION
    const wasReceipt = plannedData.inventory_receipt_plan_version === INVENTORY_RECEIPT_PLAN_VERSION
    if (isReceipt !== wasReceipt) {
      throw new Error(`Inventory import row ${result.rowNumber} uses an older or changed receipt plan. Analyze the import again before applying.`)
    }
    if (isReceipt) {
      // Add receipts are prospective, versioned plans. Never silently upgrade
      // a reviewed legacy scalar-cost adjustment into a receipt, or accept a
      // changed sheet cost/date after the operator reviewed it.
      const costChanged = INVENTORY_MOVEMENT_COST_FIELDS.some(field => plannedData[field] !== currentData[field])
        || plannedData.free_goods !== currentData.free_goods
      const dateChanged = plannedData.receipt_date_explicit !== currentData.receipt_date_explicit
        || (plannedData.receipt_date_explicit === true && plannedData.created_at !== currentData.created_at)
      if (costChanged || dateChanged) throw new Error(`Inventory import row ${result.rowNumber} changed receipt cost or date after review. Analyze the import again before applying.`)
    }
    const numericPlanFields = ['product_id', 'branch_id', 'quantity', 'signedQuantity'] as const
    const staleNumericField = numericPlanFields.find((field) => Number(plannedData[field]) !== Number(currentData[field]))
    const staleMovementType = String(plannedData.movement_type ?? '') !== String(currentData.movement_type ?? '')
    if (staleNumericField || staleMovementType) {
      throw new Error(`Inventory import row ${result.rowNumber} changed product, branch, direction, or quantity after review. Analyze the import again before applying.`)
    }
    const missingCostField = INVENTORY_MOVEMENT_COST_FIELDS.find((field) => !Object.prototype.hasOwnProperty.call(plannedData, field))
    if (missingCostField) {
      throw new Error(`Inventory import row ${result.rowNumber} has no reviewed cost snapshot. Analyze the import again before applying.`)
    }
    const plannedCosts = (isReceipt ? inventoryReceiptCostSnapshot : inventoryMovementCostSnapshot)({
      explicitUsd: plannedData.unit_cost_usd === null ? undefined : Number(plannedData.unit_cost_usd),
      explicitKhr: plannedData.unit_cost_khr === null ? undefined : Number(plannedData.unit_cost_khr),
      fallbackUsd: null,
      fallbackKhr: null,
      quantity: Number(plannedData.quantity),
    })
    if (plannedCosts.totalCostUsd !== plannedData.total_cost_usd || plannedCosts.totalCostKhr !== plannedData.total_cost_khr) {
      throw new Error(`Inventory import row ${result.rowNumber} has an invalid reviewed cost total. Analyze the import again before applying.`)
    }
    const nextData = { ...currentData }
    for (const field of INVENTORY_MOVEMENT_COST_FIELDS) {
      nextData[field] = plannedData[field]
    }
    if (isReceipt) nextData.created_at = plannedData.created_at
    return { ...result, data: nextData }
  })
}

async function preserveAnalyzedInventoryCostSnapshots(
  db: D1Compat,
  jobId: string,
  results: ImportRowResult[],
  appliedRowGuards: ReadonlySet<string>,
): Promise<ImportRowResult[]> {
  const rowNumbers = results.map((result) => Number(result.rowNumber)).filter((value) => Number.isSafeInteger(value))
  if (!rowNumbers.length) return results
  const analyzedByRow = new Map<number, ImportRowResult>()
  for (const slice of chunkForBinding(rowNumbers, 1)) {
    const { sql, params } = buildInClause('r', slice)
    const rows = await db.staging.prepare(`
      SELECT row_number, result_json FROM import_job_rows
      WHERE job_id = @id AND phase = 'analyze' AND row_number IN (${sql})
    `).all<{ row_number: number; result_json: string }>({ ...params, id: jobId })
    for (const row of rows) analyzedByRow.set(Number(row.row_number), parsePolicyObject(row.result_json) as ImportRowResult)
  }
  // A row an earlier attempt of this chunk already applied (its redelivery
  // guard committed with its stock) is reported as the plan it was applied
  // under. Judged again, it would meet stock that already includes it: a
  // Remove 8 of 10 would read as "only 2 on hand", a Set as "already at".
  const unapplied = results.map((result) => {
    const analyzed = analyzedByRow.get(result.rowNumber)
    return appliedRowGuards.has(`row:${result.rowNumber}`) && analyzed?.action === 'create' ? analyzed : result
  })
  return applyAnalyzedInventoryCostSnapshots(unapplied, analyzedByRow)
}

/** Plans reviewed add receipts without writes. The caller commits each entire
 * group with its import-row claim; replay, lot stock, branch stock, movement and
 * derived catalog cost can never be split across transactions. */
export async function planInventoryImportReceiptGroups(
  db: D1Compat,
  results: ImportRowResult[],
  rowGuardStatement: (rowNumber: number) => { sql: string; params: Record<string, unknown> },
  noteActor?: { id: number | null; name: string | null },
  jobId?: string,
): Promise<Array<Array<{ sql: string; params: Record<string, unknown> }>>> {
  if (!results.length) return []
  type Lot = ReceiptLotCandidate & { received_cost_usd: number | null }
  const productIds = [...new Set(results.map(row => Number((row.data as Record<string, unknown>).product_id)))]
  const lotsByProduct = new Map<number, Lot[]>()
  const baselines = new Map<number, number>()
  let nextId = Number((await db.prepare('SELECT COALESCE(MAX(id),0) AS maxId FROM product_batches').get<{ maxId: number }>())?.maxId) || 0
  for (const ids of chunkForBinding(productIds)) {
    const clause = buildInClause('receiptProduct', ids)
    const lots = await db.prepare(`SELECT id, variant_product_id, batch_key, received_at, unit_cost_usd, received_cost_usd
      FROM product_batches WHERE variant_product_id IN (${clause.sql})`).all<Lot & { variant_product_id: number }>(clause.params)
    for (const lot of lots) {
      const list = lotsByProduct.get(lot.variant_product_id) || []
      list.push(lot)
      lotsByProduct.set(lot.variant_product_id, list)
    }
    const entries = await db.prepare(`SELECT product_id, baseline_batch_id FROM product_cost_entries
      WHERE id IN (SELECT MAX(id) FROM product_cost_entries WHERE product_id IN (${clause.sql}) GROUP BY product_id)`)
      .all<{ product_id: number; baseline_batch_id: number | null }>(clause.params)
    for (const entry of entries) {
      const baseline = Number(entry.baseline_batch_id) || 0
      baselines.set(entry.product_id, baseline)
      nextId = Math.max(nextId, baseline)
    }
  }
  return results.map(row => {
    const data = row.data as Record<string, unknown>
    if (data.inventory_receipt_plan_version !== INVENTORY_RECEIPT_PLAN_VERSION) throw new Error('Analyze this inventory receipt again before applying.')
    const productId = Number(data.product_id)
    const lots = lotsByProduct.get(productId) || []
    const receivedDate = localDateOf(String(data.created_at))
    const cost = data.unit_cost_usd == null ? null : Number(data.unit_cost_usd)
    const refusal = inventoryReceiptCostRefusal(cost, data.free_goods === true)
    if (refusal) throw new Error(refusal)
    // One file is one purchase of a day: it joins no other delivery's received date (owner, 27 Dec 2026).
    const target = resolveReceiptLotTarget(lots, receivedDate, cost, baselines.get(productId) || 0, null,
      jobId ? { time: `import:${jobId}:${receivedDate}`, supplierName: String(data.supplier_name || data.supplier || '') } : null)
    const existing = lots.find(lot => lot.id === target.existingBatchId)
    const reservedBatchId = existing ? undefined : ++nextId
    const plan = planReceiveBatchStock({
      productId, branchId: Number(data.branch_id), quantity: Number(data.quantity),
      // A sheet without a reason has no words of its own: it never replaces the note of a received date that exists.
      receivedDate, notes: existing && String(data.reason || 'import') === 'import' ? null : String(data.reason || 'import'), noteActor, unitCostUsd: cost,
      receiptLotTarget: target, reservedBatchId,
      receiptCostPreimage: { batchExists: !!existing, receivedCostUsd: existing?.received_cost_usd ?? null },
    })
    const group = [rowGuardStatement(row.rowNumber), { sql: 'DELETE FROM stock_session_guards', params: {} },
      ...plan.statements.map(statement => ({ sql: statement.sql, params: (statement.params || {}) as Record<string, unknown> })),
      {
        sql: `INSERT INTO inventory_movements(product_id,product_name,branch_id,branch_name,movement_type,quantity,
          unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr,reason,created_at,batch_id)
          VALUES(@product_id,@product_name,@branch_id,@branch_name,@movement_type,@quantity,
          @unit_cost_usd,@unit_cost_khr,@total_cost_usd,@total_cost_khr,@reason,@created_at,${plan.batchIdSql})`,
        params: { ...data, ...plan.params },
      }, catalogCostRecomputeStatement(productId), { sql: 'DELETE FROM stock_session_guards', params: {} }]
    if (existing) existing.received_cost_usd = plan.params.receivedCostAfter as number | null
    else lots.push({ id: reservedBatchId!, batch_key: target.batchKey, received_at: receivedDate,
      unit_cost_usd: cost, received_cost_usd: plan.params.receivedCostAfter as number | null })
    lotsByProduct.set(productId, lots)
    return labelAddressedMovements(group, data)
  })
}

type ImportStatement = { sql: string; params: Record<string, unknown> }
type StockGroupEntry = {
  row: ImportRowResult
  productId: number
  branchId: number
  delta: number
  /** Removal only: the lots it drains, oldest first, and the units it takes from stock held under no lot. */
  takes: Array<{ batchId: number; quantity: number }>
  /** Increase only: the counted lot it lands in (planImportCountIncrease). */
  increase: ReturnType<typeof planImportCountIncrease> | null
  /** Removal only: the cost of the lots it drains (each lot's OWN recorded cost); null when any unit has none. */
  cost: MovementCostPair | null
}

// 0084: a movement names its lot only when ONE lot covers every unit it removes.
function singleLotOf(entry: StockGroupEntry): number | null {
  const takenFromLots = entry.takes.reduce((sum, take) => sum + take.quantity, 0)
  return entry.takes.length === 1 && takenFromLots === -entry.delta ? entry.takes[0].batchId : null
}

// Keep each atomic group inside one import batch (runD1BatchGroupsInChunks packs to
// D1_IMPORT_BATCH_CHUNK_SIZE statements), leaving room for the branch and fence guards it prepends.
const STOCK_GROUP_STATEMENT_CAP = 280

/**
 * Remove / Set / legacy rows of an inventory import, applied through the same four ledgers as the UI's Remove and
 * Set (AL-STOCK B): the lot ledger, branch_stock, products.stock_quantity and the movement move together, or not at
 * all. The importer used to write `products.stock_quantity` and the movement only, so branch_stock and the lots kept
 * the old count, and a Remove larger than the stock drove the product total below zero.
 *
 *   removal  -> drained from the branch's lots oldest first (expiry, then received date -- the /adjust auto-routed
 *               rule), any rest from stock the branch holds under no lot; refused (a coded row error) when the
 *               branch no longer holds it after the rows before it in this chunk
 *   increase -> (a Set above the count) the branch's counted lot for the row's date (planImportCountIncrease)
 *
 * Reads the chunk's lots and branch stock once, plans the rows in order against a running balance, and writes the
 * rows as few atomic groups: each row's redelivery guard and movement, plus one guarded, unclamped set of lot,
 * branch and product statements for the whole group. A concurrent sale between this read and the write fails the
 * group's guard (nothing written); the queue's retry re-reads and re-plans. A row that reverses the direction of an
 * earlier row of the same product and branch in this chunk is refused rather than netted.
 */
export async function planInventoryImportStockGroups(
  db: D1Compat,
  rows: ImportRowResult[],
  rowGuardStatement: (rowNumber: number) => ImportStatement,
  nowIso: string,
): Promise<{ groups: ImportStatement[][]; refused: Array<{ row: ImportRowResult; code: string; message: string; params: Record<string, string | number> }> }> {
  const refused: Array<{ row: ImportRowResult; code: string; message: string; params: Record<string, string | number> }> = []
  if (!rows.length) return { groups: [], refused }
  const pairs = uniqueStockPairs(rows.map((row) => row.data))
  const onHand = await readBranchOnHand(db, pairs)
  const lotRows = await db.prepare(`SELECT pb.variant_product_id AS product_id, bbs.branch_id, pb.id AS batch_id, bbs.quantity, pb.unit_cost_usd
    FROM json_each(@pairs) pair
    JOIN product_batches pb ON pb.variant_product_id = json_extract(pair.value, '$[0]') AND pb.is_active = 1
    JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id AND bbs.branch_id = json_extract(pair.value, '$[1]') AND bbs.quantity > 0
    ORDER BY pb.variant_product_id, bbs.branch_id, (pb.expiry_date IS NULL), pb.expiry_date, pb.received_at, pb.id`)
    .all<{ product_id: number; branch_id: number; batch_id: number; quantity: number; unit_cost_usd: number | null }>({ pairs: JSON.stringify(pairs) })
  const state = new Map<string, { onHand: number; lots: Array<{ batchId: number; quantity: number; unitCostUsd: number | null }>; direction: number }>()
  for (const [productId, branchId] of pairs) state.set(`${productId}:${branchId}`, { onHand: onHand.get(`${productId}:${branchId}`) ?? 0, lots: [], direction: 0 })
  for (const lot of lotRows) state.get(`${Number(lot.product_id)}:${Number(lot.branch_id)}`)?.lots.push({ batchId: Number(lot.batch_id), quantity: Number(lot.quantity) || 0, unitCostUsd: lot.unit_cost_usd == null ? null : Number(lot.unit_cost_usd) })

  const planned: StockGroupEntry[] = []
  for (const row of rows) {
    const data = row.data
    const productId = Number(data.product_id)
    const branchId = Number(data.branch_id)
    const delta = Number(data.signedQuantity)
    const pair = state.get(`${productId}:${branchId}`)!
    const direction = Math.sign(delta)
    if (pair.direction && direction && direction !== pair.direction) {
      refused.push({ row, code: INVENTORY_IMPORT_MIXED_DIRECTION_CODE, message: `An earlier row of this file moves ${String(data.product_name)} at ${String(data.branch_name)} the other way. Import additions and removals of one product separately.`,
        params: { product: String(data.product_name), branch: String(data.branch_name) } })
      continue
    }
    if (delta < 0) {
      const need = -delta
      if (need > pair.onHand) {
        refused.push({ row, code: INVENTORY_IMPORT_INSUFFICIENT_STOCK_CODE, message: `Only ${pair.onHand} on hand at ${String(data.branch_name)} after the rows before it -- cannot remove ${need}.`,
          params: { onHand: pair.onHand, branch: String(data.branch_name), quantity: need, afterEarlierRows: 1 } })
        continue
      }
      const takes: Array<{ batchId: number; quantity: number }> = []
      const costComponents: MovementCostComponent[] = []
      let remaining = need
      for (const lot of pair.lots) {
        if (!(remaining > 0)) break
        const take = Math.min(remaining, lot.quantity)
        if (!(take > 0)) continue
        takes.push({ batchId: lot.batchId, quantity: take })
        costComponents.push({ quantity: take, unitCostUsd: lot.unitCostUsd })
        lot.quantity -= take
        remaining -= take
      }
      pair.onHand -= need
      planned.push({ row, productId, branchId, delta, takes, increase: null, cost: resolveMovementCostSnapshot({ quantity: need, components: costComponents }) })
    } else {
      // A Set above the count. receivedDate: the row's own date, else today (the Add import's convention).
      pair.onHand += delta
      const increase = delta > 0 ? planImportCountIncrease({ productId, branchId, quantity: delta, receivedDate: localDateOf(String(data.created_at || nowIso)) }) : null
      planned.push({ row, productId, branchId, delta, takes: [], increase, cost: null })
    }
    if (direction) pair.direction = direction
  }

  const groups: ImportStatement[][] = []
  let current: StockGroupEntry[] = []
  let estimate = 0
  for (const entry of planned) {
    const cost = 2 + (entry.increase ? entry.increase.statements.length : 0) + (entry.delta < 0 && singleLotOf(entry) == null ? 1 : 0)
    if (current.length && estimate + cost > STOCK_GROUP_STATEMENT_CAP) {
      groups.push(inventoryStockGroupStatements(current, rowGuardStatement, nowIso))
      current = []
      estimate = 0
    }
    current.push(entry)
    estimate += cost
  }
  if (current.length) groups.push(inventoryStockGroupStatements(current, rowGuardStatement, nowIso))
  return { groups, refused }
}

// One atomic group: every row's redelivery guard, the guarded strict lot / branch decrements, the counted-lot
// increases, the branch increments, the product totals re-derived from branch_stock, then every row's movement.
function inventoryStockGroupStatements(entries: StockGroupEntry[], rowGuardStatement: (rowNumber: number) => ImportStatement, nowIso: string): ImportStatement[] {
  const statements: ImportStatement[] = entries.map((entry) => rowGuardStatement(entry.row.rowNumber))
  const asStatement = (statement: { sql: string; params?: unknown }): ImportStatement => ({ sql: statement.sql, params: (statement.params || {}) as Record<string, unknown> })

  const increased = entries.filter((entry) => entry.increase)
  if (increased.length) {
    statements.push(asStatement(productStockGuardStatement([...new Set(increased.map((entry) => entry.productId))], 'active')))
    for (const entry of increased) statements.push(...entry.increase!.statements.map(asStatement))
  }

  const lotTakes = new Map<string, { productId: number; batchId: number; branchId: number; quantity: number }>()
  for (const entry of entries) {
    for (const take of entry.takes) {
      const key = `${take.batchId}:${entry.branchId}`
      const sum = lotTakes.get(key) || { productId: entry.productId, batchId: take.batchId, branchId: entry.branchId, quantity: 0 }
      sum.quantity += take.quantity
      lotTakes.set(key, sum)
    }
  }
  if (lotTakes.size) {
    const takes = JSON.stringify([...lotTakes.values()])
    const matchesTake = `json_extract(t.value,'$.batchId') = branch_batch_stock.batch_id AND json_extract(t.value,'$.branchId') = branch_batch_stock.branch_id`
    statements.push({
      sql: `SELECT CASE WHEN EXISTS(
          SELECT 1 FROM json_each(@takes) t
          LEFT JOIN branch_batch_stock bbs ON bbs.batch_id = json_extract(t.value,'$.batchId') AND bbs.branch_id = json_extract(t.value,'$.branchId')
          LEFT JOIN product_batches pb ON pb.id = json_extract(t.value,'$.batchId')
          WHERE bbs.batch_id IS NULL OR pb.variant_product_id IS NOT json_extract(t.value,'$.productId') OR pb.is_active IS NOT 1
            OR bbs.quantity < json_extract(t.value,'$.quantity')
        ) THEN json_extract('captured_batch_allocation_conflict','$') ELSE 1 END AS allocation_guard`,
      params: { takes },
    }, {
      sql: `UPDATE branch_batch_stock SET quantity = quantity - (SELECT json_extract(t.value,'$.quantity') FROM json_each(@takes) t WHERE ${matchesTake}),
          updated_at = datetime('now')
        WHERE batch_id IN (SELECT json_extract(value,'$.batchId') FROM json_each(@takes))
          AND EXISTS (SELECT 1 FROM json_each(@takes) t WHERE ${matchesTake})`,
      params: { takes },
    })
  }

  const branchDeltas = new Map<string, { productId: number; branchId: number; quantity: number }>()
  for (const entry of entries) {
    const key = `${entry.productId}:${entry.branchId}`
    const sum = branchDeltas.get(key) || { productId: entry.productId, branchId: entry.branchId, quantity: 0 }
    sum.quantity += entry.delta
    branchDeltas.set(key, sum)
  }
  const decreases = [...branchDeltas.values()].filter((sum) => sum.quantity < 0).map((sum) => ({ ...sum, quantity: -sum.quantity }))
  const increases = [...branchDeltas.values()].filter((sum) => sum.quantity > 0)
  if (decreases.length) {
    const json = JSON.stringify(decreases)
    const matchesBranch = `json_extract(t.value,'$.productId') = branch_stock.product_id AND json_extract(t.value,'$.branchId') = branch_stock.branch_id`
    statements.push({
      sql: `SELECT CASE WHEN EXISTS(
          SELECT 1 FROM json_each(@decreases) t
          LEFT JOIN branch_stock bs ON bs.product_id = json_extract(t.value,'$.productId') AND bs.branch_id = json_extract(t.value,'$.branchId')
          WHERE bs.product_id IS NULL OR bs.quantity < json_extract(t.value,'$.quantity')
        ) THEN json_extract('stock_removal_conflict','$') ELSE 1 END AS branch_stock_guard`,
      params: { decreases: json },
    }, {
      sql: `UPDATE branch_stock SET quantity = quantity - (SELECT json_extract(t.value,'$.quantity') FROM json_each(@decreases) t WHERE ${matchesBranch})
        WHERE product_id IN (SELECT json_extract(value,'$.productId') FROM json_each(@decreases))
          AND EXISTS (SELECT 1 FROM json_each(@decreases) t WHERE ${matchesBranch})`,
      params: { decreases: json },
    })
  }
  if (increases.length) {
    statements.push({
      sql: `INSERT INTO branch_stock (product_id, branch_id, quantity)
        SELECT json_extract(value,'$.productId'), json_extract(value,'$.branchId'), json_extract(value,'$.quantity') FROM json_each(@increases) WHERE 1
        ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = quantity + excluded.quantity`,
      params: { increases: JSON.stringify(increases) },
    })
  }
  statements.push({
    sql: `UPDATE products SET stock_quantity = (SELECT COALESCE(SUM(quantity),0) FROM branch_stock WHERE product_id = products.id), updated_at = @updated_at
      WHERE id IN (SELECT value FROM json_each(@ids))`,
    params: { ids: JSON.stringify([...new Set(entries.map((entry) => entry.productId))]), updated_at: nowIso },
  })

  for (const entry of entries) {
    const d = entry.row.data
    const singleLot = singleLotOf(entry)
    const batchSql = entry.increase ? entry.increase.batchIdSql : '@movement_batch_id'
    statements.push(...labelAddressedMovements([{
      sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id, branch_name, movement_type, quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, created_at, batch_id) VALUES (@product_id, @product_name, @branch_id, @branch_name, @movement_type, @quantity, @unit_cost_usd, @unit_cost_khr, @total_cost_usd, @total_cost_khr, @reason, @created_at, ${batchSql})`,
      // Honor an imported date (classifyInventory's `movementDate`, spread in via `d.created_at`) when the row
      // supplied one; `nowIso` is only the fallback for a blank/unparseable cell.
      params: {
        ...d,
        // A removal is valued at the lots it drained (each lot's own recorded cost, unknown when any unit has none);
        // never at today's catalog cost.
        ...(entry.cost ? { unit_cost_usd: entry.cost.unitCostUsd, unit_cost_khr: entry.cost.unitCostKhr, total_cost_usd: entry.cost.totalCostUsd, total_cost_khr: entry.cost.totalCostKhr } : {}),
        created_at: (d.created_at as string | null | undefined) || nowIso, movement_batch_id: singleLot, ...(entry.increase ? entry.increase.batchIdParams : {}),
      },
    }], d))
    // A removal that names no single lot records what it took from each (or that it took none), directly after its
    // movement, so a Revert can put the units back where they came from (the same record /adjust writes).
    if (entry.delta < 0 && singleLot == null) statements.push(...planRemovalLotRecord(entry.productId, entry.takes).map(asStatement))
  }
  return statements
}

// Picks the ONE product a wildcard-collapsed same-name cluster (see
// clusterRowsByBarcodeIdentity) resolves an import row to. Ranking has to
// run over the REAL-barcode rows first, never the whole cluster: a cluster
// already carries its broken/empty-barcode rows folded in, and ranking the
// full mixed list by id could hand the import row to a broken row whose id
// happens to be lower than the real row's -- the opposite of the rule
// ("use the one with actual barcode"). Only when the cluster holds no real
// barcode at all (every row is broken/empty, "both is empty merge into one
// empty") does ranking fall back to the whole cluster.
function pickIdentityClusterWinner<T extends { barcode?: unknown; id?: unknown; stock_quantity?: unknown; live_stock_quantity?: unknown }>(
  cluster: readonly T[],
): T {
  const real = cluster.filter((row) => isRealBarcode(row.barcode))
  return rankBarcodeIdentityWinner(real.length ? real : cluster)
}

export async function classifyInventory(db: D1Compat, rows: ParsedCsvRow[], inventoryAction?: InventoryImportAction | null, branchOptions: ImportBranchRequestOptions | null = {}): Promise<ImportRowResult[]> {
  const products = await db
    .prepare(`SELECT id, sku, barcode, name, stock_quantity FROM products`)
    .all<{ id: number; sku: string | null; barcode: string | null; name: string | null; stock_quantity: number }>()
  const branches = await db.prepare(`SELECT ${IMPORT_BRANCH_COLUMNS_SQL} FROM branches`).all<CanonicalImportBranchRow>()
  // Identity rule (same shape as classifyProducts): an sku/barcode can be
  // legitimately reused across DIFFERENT-name products, so these maps hold
  // every candidate instead of last-write-wins, and a row that names its
  // product only ever attaches to a name-compatible candidate. The old
  // single-value maps silently put an adjustment on whichever same-barcode
  // product happened to load last -- wrong-product stock changes with no
  // error.
  const bySku = new Map<string, (typeof products)[number][]>()
  // Every product of an exact name, not a single-or-null marker: the
  // wildcard rule (Sep 15 2026 ruling) needs the WHOLE group to decide
  // whether it is one identity (at most one real barcode present) or a
  // genuine ambiguity (2+ distinct real barcodes) -- see the name-only
  // fallback below.
  const byNameAll = new Map<string, (typeof products)[number][]>()
  for (const product of products) {
    if (str(product.sku)) { const k = lower(product.sku); bySku.set(k, [...(bySku.get(k) || []), product]) }
    const nameKey = normalizeProductGroupName(product.name)
    if (nameKey) { const list = byNameAll.get(nameKey) || []; list.push(product); byNameAll.set(nameKey, list) }
  }
  const canonicalImportBranches = indexCanonicalImportBranches(branches)

  // A refusal names the sentence by `code` and the values it mentions by `params`; the caller prefixes the field it matched
  // on (sku / barcode) as the English `SKU "x": ` and as the `field` / `value` params.
  type PickRefusal = { code: string; params: Record<string, string | number> }
  const pickCompatible = (candidates: (typeof products)[number][] | undefined, rowName: string): { product: (typeof products)[number] | null; message: string | null; refusal?: PickRefusal } => {
    if (!candidates?.length) return { product: null, message: null }
    if (!rowName) {
      if (candidates.length === 1) return { product: candidates[0], message: null }
      return { product: null, message: `Matches ${candidates.length} different products -- add the product name so the right one is chosen.`,
        refusal: { code: INVENTORY_IMPORT_ROW_CODES.matchManyProducts, params: { count: candidates.length } } }
    }
    const compatible = candidates.filter((candidate) => normalizeProductGroupName(candidate.name) === normalizeProductGroupName(rowName))
    if (compatible.length === 1) return { product: compatible[0], message: null }
    if (compatible.length > 1) return { product: null, message: `Matches ${compatible.length} duplicate products with this same name -- merge them before importing.`,
      refusal: { code: INVENTORY_IMPORT_ROW_CODES.matchDuplicateProducts, params: { count: compatible.length } } }
    const found = candidates[0].name || 'unnamed'
    return { product: null, message: `Belongs to a different product ("${found}") -- not "${rowName}". Stock adjustments never attach across names.`,
      refusal: { code: INVENTORY_IMPORT_ROW_CODES.matchOtherName, params: { found, given: rowName } } }
  }

  const results: ImportRowResult[] = []
  // Set rows and every removal, finished by judgeAgainstBranchStock once each row's branch is known.
  const judged: BranchStockJudgedRow[] = []
  for (const row of rows) {
    const sku = str(row.sku || row.product_sku)
    const barcode = str(row.barcode)
    const rowName = str(row.name || row.product_name)
    let product: (typeof products)[number] | null = null
    let resolveError: string | null = null
    let resolveRefusal: PickRefusal | null = null
    if (sku) {
      const picked = pickCompatible(bySku.get(lower(sku)), rowName)
      product = picked.product
      if (picked.message) {
        resolveError = `SKU "${sku}": ${picked.message}`
        if (picked.refusal) resolveRefusal = { code: picked.refusal.code, params: { ...picked.refusal.params, field: 'sku', value: sku } }
      }
    }
    if (!product && !resolveError && barcode) {
      // Wildcard-aware (Sep 15 2026 ruling): scans by IDENTITY match, not a
      // raw-key Map, so a real incoming code also matches an existing
      // broken/empty-barcode row of a compatible name and vice versa. Same
      // fold as stockActionImport.ts's matchProduct and the create/edit
      // duplicate guard -- one comparison, never a second hand-copy of it.
      //
      // The wildcard reach is scoped to "same name" (the owner's ruling
      // opens "for same name 100% products"); with NO name on this row
      // there is no group to scope it to, so it falls back to an EXACT
      // real-barcode key match only -- never every broken-barcode product
      // in the whole catalog regardless of name (matchProduct's own guard,
      // mirrored here).
      const barcodeMatches = rowName
        ? products.filter((candidate) => barcodeIdentityMatches(candidate.barcode, barcode))
        : products.filter((candidate) => identityBarcodeKey(candidate.barcode) === identityBarcodeKey(barcode) && identityBarcodeKey(barcode))
      const picked = pickCompatible(barcodeMatches, rowName)
      product = picked.product
      if (picked.message) {
        resolveError = `Barcode "${barcode}": ${picked.message}`
        if (picked.refusal) resolveRefusal = { code: picked.refusal.code, params: { ...picked.refusal.params, field: 'barcode', value: barcode } }
      }
    }
    // Name-only fallback, unambiguous matches only -- same as classifySales.
    // Only for rows with NO sku/barcode at all: a row that carries one which
    // matched nothing (or a different-name product) is a different identity,
    // not "close enough".
    if (!product && !resolveError && !sku && !barcode && rowName) {
      const group = byNameAll.get(normalizeProductGroupName(rowName)) || []
      if (group.length === 1) {
        product = group[0]
      } else if (group.length > 1) {
        // Wildcard-aware: several same-name catalog rows still resolve to ONE
        // product when at most one of them carries a real barcode (the rest
        // are broken/empty/tagged rows the rule folds into it) -- only 2+
        // DISTINCT real barcodes stay a genuine ambiguity requiring the
        // sheet to carry a barcode.
        const clusters = clusterRowsByBarcodeIdentity(group)
        if (clusters.length === 1) {
          product = pickIdentityClusterWinner(clusters[0])
        } else {
          resolveError = `Name "${rowName}" matches several products -- add the barcode so the right one is chosen.`
          resolveRefusal = { code: INVENTORY_IMPORT_ROW_CODES.nameMatchesSeveral, params: { name: rowName } }
        }
      }
    }
    if (!product) {
      const refusal = resolveRefusal ?? (resolveError ? null : { code: INVENTORY_IMPORT_ROW_CODES.productNotFound, params: undefined })
      results.push({ rowNumber: row._rowNumber, action: 'error', identifier: sku || barcode || rowName || null, existingId: null, message: resolveError || 'Product not found for sku/barcode',
        ...(refusal ? { code: refusal.code, ...(refusal.params ? { params: refusal.params } : {}) } : {}), changes: {}, data: row })
      continue
    }
    // 'add'/'remove' templates always carry a plain positive quantity (how
    // much came in / how much to take out) -- the sign is implied by which
    // template this is, not typed into the cell, so it's parsed
    // non-negative here rather than trusting a +/- a person might type.
    // 'set' carries a target absolute count. The legacy (null-action) path
    // is unchanged: signed quantity, sign or movement_type decides
    // in/out.
    const requireNonNegative = inventoryAction === 'add' || inventoryAction === 'remove' || inventoryAction === 'set'
    const quantityCell = readImportQuantity(row.quantity, { allowNegative: !requireNonNegative })
    if (quantityCell.kind === 'refused') {
      results.push({ rowNumber: row._rowNumber, action: 'error', identifier: sku || barcode || rowName, existingId: product.id,
        ...importQuantityRefusal(quantityCell), changes: {}, data: row })
      continue
    }
    if (quantityCell.kind === 'blank') {
      // An empty cell, or a file with no quantity column, is not a count of 0.
      results.push({ rowNumber: row._rowNumber, action: 'skip', identifier: sku || barcode || rowName, existingId: product.id,
        message: 'No quantity in this row: the stock stays as it is.', code: INVENTORY_IMPORT_ROW_CODES.quantityBlank, changes: {}, data: row })
      continue
    }
    const quantity = quantityCell.value

    let movementType: string
    let signedQuantity: number
    if ((inventoryAction === 'add' || inventoryAction === 'remove') && quantity === 0) {
      results.push({ rowNumber: row._rowNumber, action: 'skip', identifier: sku || barcode, existingId: product.id, message: `Zero quantity: no ${inventoryAction === 'add' ? 'receipt' : 'removal'} needed.`,
        code: inventoryAction === 'add' ? INVENTORY_IMPORT_ROW_CODES.zeroReceipt : INVENTORY_IMPORT_ROW_CODES.zeroRemoval, changes: {}, data: row })
      continue
    }
    if (inventoryAction === 'add') {
      movementType = 'in'
      signedQuantity = quantity
    } else if (inventoryAction === 'remove') {
      movementType = 'out'
      signedQuantity = -quantity
    } else if (inventoryAction === 'set') {
      // Target absolute count, not a delta. The movement is whatever gets the
      // ROW'S BRANCH from its own on-hand to this number, which is only known
      // once the branch is resolved below: judgeAgainstBranchStock sets it.
      signedQuantity = quantity
      movementType = 'in'
    } else {
      // Legacy combined-template path, unchanged.
      if (quantity === 0) {
        results.push({ rowNumber: row._rowNumber, action: 'error', identifier: sku || barcode, existingId: product.id, message: 'Quantity must be non-zero', code: INVENTORY_IMPORT_ROW_CODES.quantityZero, changes: {}, data: row })
        continue
      }
      movementType = lower(row.movement_type) || (quantity >= 0 ? 'in' : 'out')
      signedQuantity = quantity
    }

    const branchName = str(row.branch_name || row.branch)
    const matchedBranchResolution = resolveImportBranchRequest(canonicalImportBranches, branchName, branchOptions)
    const matchedBranch = matchedBranchResolution?.branch ?? null
    if (!matchedBranch) {
      results.push({
        rowNumber: row._rowNumber,
        action: 'error',
        identifier: sku || barcode || rowName,
        existingId: product.id,
        message: branchName
          ? `Branch "${branchName}" must uniquely match an existing active Shop or Warehouse.`
          : 'A blank branch requires exactly one active canonical default Shop or Warehouse.',
        ...(branchName
          ? { code: INVENTORY_IMPORT_ROW_CODES.branchUnmatched, params: { branch: branchName } }
          : { code: INVENTORY_IMPORT_ROW_CODES.branchRequired }),
        changes: {},
        data: row,
      })
      continue
    }
    const matchedBranchId = Number(matchedBranch.id)
    // Optional per-row date -- same inline parse-and-validate pattern as
    // classifyContacts' `created_at` and classifySales' `sale_date`: an
    // unparseable or blank cell just leaves this null, which
    // materializeImportChunk below falls back to "now" for, exactly like
    // before this column existed. Lets a bulk stock-receiving file
    // backdate movements (e.g. "this was actually received last
    // Tuesday") instead of every imported movement silently landing at
    // today/now regardless of what the file says.
    // A date that cannot be read is refused, never replaced by today; a time in it is the shop's clock.
    const typedDate = row.date || row.received_date
    const dateCell = readImportDate(typedDate)
    let movementDate: string | null = null
    try {
      if (dateCell.kind === 'date') movementDate = dateCell.time ? parseSalesImportDateTime(`${dateCell.date}${dateCell.time}`) : `${dateCell.date}T00:00:00.000Z`
    } catch { /* refused below: a day with an impossible time */ }
    if (dateCell.kind !== 'blank' && !movementDate) {
      const refusal = dateCell.kind === 'refused' ? dateCell : unreadableDate(typedDate)
      results.push({ rowNumber: row._rowNumber, action: 'error', code: refusal.code, params: refusal.params, identifier: str(row.sku) || str(row.barcode) || str(row.name) || null, existingId: Number(product.id) || null, message: refusal.message, changes: {}, data: row })
      continue
    }
    const data: Record<string, unknown> = {
      product_id: product.id,
      product_name: product.name,
      branch_id: matchedBranchId,
      branch_name: matchedBranch.name,
      movement_type: movementType,
      quantity: Math.abs(signedQuantity),
      signedQuantity,
      reason: (str(row.reason) || 'import') + (matchedBranchResolution?.addressedName ? ` (addressed to ${matchedBranchResolution.addressedName}, stock recorded at ${matchedBranch.name})` : ''),
      created_at: movementDate,
    }
    if (matchedBranchResolution?.addressedName) data.branch_addressed_name = matchedBranchResolution.addressedName
    markImportBranchRedirect(data, matchedBranchResolution)
    const normalizedExplicitCost = (value: unknown): number => {
      const parsed = parseImportCost(value)
      if (parsed === 'invalid') {
        if (parseImportNumericValue(value, NaN, { allowNegative: true }) < 0) throw new Error('Unit cost cannot be negative')
        throw new Error('Invalid unit cost')
      }
      return parsed as number
    }
    let explicitCostUsd: number | undefined
    let explicitCostKhr: number | undefined
    const freeGoods = ['true', '1', 'yes'].includes(lower(row.free_goods))
    if (inventoryAction === 'add') {
      try {
        explicitCostUsd = parseImportCost(row.unit_cost_usd) === null ? undefined : normalizedExplicitCost(row.unit_cost_usd)
        explicitCostKhr = parseImportCost(row.unit_cost_khr) === null ? undefined : normalizedExplicitCost(row.unit_cost_khr)
        if (explicitCostKhr !== undefined && explicitCostKhr < 0) throw new Error('Unit cost cannot be negative')
        const refusal = inventoryReceiptCostRefusal(explicitCostUsd, freeGoods)
        if (refusal) throw new Error(refusal)
      } catch (error) {
        results.push({ rowNumber: row._rowNumber, action: 'error', identifier: sku || barcode, existingId: product.id,
          message: `${error instanceof Error ? error.message : 'Invalid receipt cost'}. Correct the row and analyze again.`, changes: {}, data: row })
        continue
      }
    }
    const movementCosts = (inventoryAction === 'add' ? inventoryReceiptCostSnapshot : inventoryMovementCostSnapshot)({
      explicitUsd: explicitCostUsd,
      explicitKhr: explicitCostKhr,
      quantity: Math.abs(signedQuantity),
    })
    data.unit_cost_usd = movementCosts.unitCostUsd
    data.unit_cost_khr = movementCosts.unitCostKhr
    data.total_cost_usd = movementCosts.totalCostUsd
    data.total_cost_khr = movementCosts.totalCostKhr
    // New add plans are receipts, never manual catalog overrides. Missing
    // receipt costs are refused; remove/set/null-action keep their snapshots.
    if (inventoryAction === 'add') {
      data.inventory_receipt_plan_version = INVENTORY_RECEIPT_PLAN_VERSION
      data.receipt_date_explicit = movementDate !== null
      data.created_at = movementDate || new Date().toISOString()
      data.free_goods = freeGoods
      data.reason = appendReceiptNotes(String(data.reason), freeGoods ? [FREE_GOODS_REASON_NOTE] : [])
    }
    const result: ImportRowResult = {
      rowNumber: row._rowNumber,
      action: 'create',
      identifier: sku || barcode,
      existingId: product.id,
      message: null,
      changes: {},
      data,
    }
    results.push(result)
    if (inventoryAction === 'set' || signedQuantity < 0) judged.push({ result, row, quantity })
  }
  await judgeAgainstBranchStock(db, inventoryAction, judged)
  return results
}

/** Row codes for the inventory Remove / Set rows the branch's stock refuses. */
export const INVENTORY_IMPORT_INSUFFICIENT_STOCK_CODE = 'import_insufficient_branch_stock'
export const INVENTORY_IMPORT_DUPLICATE_COUNT_CODE = 'import_duplicate_count_row'
export const INVENTORY_IMPORT_MIXED_DIRECTION_CODE = 'import_mixed_direction_rows'
// The rest of the inventory import's own row sentences (the classifier below). Each is a pack key of the same name
// (frontend importRowText.ts); the parse errors the numeric / cost helpers throw are shared with other imports and stay
// the Worker's English.
export const INVENTORY_IMPORT_ROW_CODES = {
  productNotFound: 'inventory_import_product_not_found',
  matchManyProducts: 'inventory_import_match_many_products',
  matchDuplicateProducts: 'inventory_import_match_duplicate_products',
  matchOtherName: 'inventory_import_match_other_name',
  nameMatchesSeveral: 'inventory_import_name_matches_several',
  zeroReceipt: 'inventory_import_zero_receipt',
  zeroRemoval: 'inventory_import_zero_removal',
  quantityZero: 'inventory_import_quantity_zero',
  quantityBlank: 'import_quantity_blank',
  branchUnmatched: 'inventory_import_branch_unmatched',
  branchRequired: 'inventory_import_branch_required',
  alreadyAtCount: 'inventory_import_already_at_count',
} as const

type BranchStockJudgedRow = { result: ImportRowResult; row: ParsedCsvRow; quantity: number }

function refuseInventoryRow(target: ImportRowResult, code: string, message: string, data?: Record<string, unknown>, params?: Record<string, string | number>): void {
  target.action = 'error'
  target.code = code
  target.message = message
  if (params) target.params = params
  if (data) target.data = data
}

/** On-hand of each (product, branch) pair, in one read. Pairs with no branch_stock row hold 0. */
async function readBranchOnHand(db: D1Compat, pairs: ReadonlyArray<readonly [number, number]>): Promise<Map<string, number>> {
  const onHand = new Map<string, number>()
  if (!pairs.length) return onHand
  const rows = await db.prepare(`SELECT bs.product_id, bs.branch_id, bs.quantity
    FROM json_each(@pairs) pair
    JOIN branch_stock bs ON bs.product_id = json_extract(pair.value, '$[0]') AND bs.branch_id = json_extract(pair.value, '$[1]')`)
    .all<{ product_id: number; branch_id: number; quantity: number }>({ pairs: JSON.stringify(pairs) })
  for (const row of rows) onHand.set(`${Number(row.product_id)}:${Number(row.branch_id)}`, Number(row.quantity) || 0)
  return onHand
}

function uniqueStockPairs(datas: ReadonlyArray<Record<string, unknown>>): Array<[number, number]> {
  const seen = new Map<string, [number, number]>()
  for (const data of datas) seen.set(`${Number(data.product_id)}:${Number(data.branch_id)}`, [Number(data.product_id), Number(data.branch_id)])
  return [...seen.values()]
}

const duplicateCountText = (earlier: number, branch: string) => `Row ${earlier} already counts this product at ${branch}. Keep one count per product and branch.`

/** A second count of one product and branch, also when the file was read in parts and the two rows fell into different ones. */
async function refuseLateCounts(db: D1Compat, jobId: string, fileName: string | null): Promise<void> {
  const late = await db.staging.prepare(`WITH counted AS (
      SELECT row_number, MIN(row_number) OVER (PARTITION BY json_extract(result_json,'$.existingId'), json_extract(result_json,'$.stockTarget.branchId')) AS earlier
      FROM import_job_rows WHERE job_id=@id AND phase='analyze' AND action<>'error' AND json_extract(result_json,'$.stockTarget') IS NOT NULL)
    SELECT late.row_number AS row_number, counted.earlier AS earlier, late.result_json AS result_json FROM counted
      JOIN import_job_rows late ON late.job_id=@id AND late.phase='analyze' AND late.row_number=counted.row_number WHERE counted.row_number>counted.earlier ORDER BY late.row_number`)
    .all<{ row_number: number; earlier: number; result_json: string }>({ id: jobId })
  if (!late.length) return
  const names = new Map((await db.prepare('SELECT id, name FROM branches').all<{ id: number; name: string }>()).map((branch) => [Number(branch.id), branch.name]))
  const refused = late.map((row) => {
    const result = JSON.parse(row.result_json) as ImportRowResult
    const branch = names.get(Number(result.stockTarget?.branchId)) ?? ''
    refuseInventoryRow(result, INVENTORY_IMPORT_DUPLICATE_COUNT_CODE, duplicateCountText(row.earlier, branch), undefined, { row: row.earlier, branch })
    return result
  })
  await persistChunkResults(db, jobId, 'analyze', refused)
  await runD1BatchInChunks(db, refused.map((result) => ({
    sql: `INSERT INTO import_job_errors (job_id, row_number, file_name, code, message, raw_json) VALUES (@job_id, @row_number, @file_name, 'validation_error', @message, @raw_json)`,
    params: { job_id: jobId, row_number: result.rowNumber, file_name: fileName, message: result.message ?? null, raw_json: JSON.stringify(result.data || {}) },
  })))
}

/** A sale of a stock sheet that is too long to be written is refused over the whole file, and so are the counts that build on its rows. */
async function refuseLongSales(db: D1Compat, jobId: string, fileName: string | null, maxLines: number): Promise<void> {
  const open = "job_id=@id AND phase='analyze' AND action NOT IN ('error','skip')"
  const key = "json_extract(result_json,'$.data.plan.saleGroupKey')"
  const groups = await db.staging.prepare(`SELECT ${key} AS sale, MIN(json_extract(result_json,'$.data.date')) AS day, MIN(row_number) AS first,
      SUM((SELECT COUNT(*) FROM json_each(result_json,'$.data.plan.branchActions') step WHERE json_extract(step.value,'$.direction')='sale' AND json_extract(step.value,'$.quantity')>0)) AS n
    FROM import_job_rows WHERE ${open} AND ${key} IS NOT NULL GROUP BY sale`).all<{ sale: string; day: string; first: number; n: number }>({ id: jobId })
  const long = groups.flatMap((group) => {
    const message = sheetSaleTooLong(Number(group.n), group.sale !== saleGroupKeyFor(group.day, null), maxLines)
    return message ? [{ key: group.sale, row: group.first, message }] : []
  })
  if (!long.length) return
  const refuse = (named: string, refused: ReadonlyArray<{ key: string | number; message: string }>) => db.staging.prepare(`UPDATE import_job_rows SET action='error', result_json=json_set(result_json,'$.action','error','$.message',
      (SELECT json_extract(value,'$.message') FROM json_each(@refused) WHERE json_extract(value,'$.key')=${named}))
    WHERE ${open} AND ${named} IN (SELECT json_extract(value,'$.key') FROM json_each(@refused))`).run({ id: jobId, refused: JSON.stringify(refused) })
  await refuse(key, long)
  const errors: Array<{ row: number; message: string }> = [...long]
  for (let round = 0; round < 10; round += 1) {
    const later = await db.staging.prepare(`SELECT row_number, (SELECT MIN(gone.row_number) FROM import_job_rows gone WHERE gone.job_id=@id AND gone.phase='analyze' AND gone.action='error'
        AND gone.row_number IN (SELECT value FROM json_each(later.result_json,'$.data.plan.follows'))) AS refused
      FROM import_job_rows later WHERE ${open} AND refused IS NOT NULL`).all<{ row_number: number; refused: number }>({ id: jobId })
    if (!later.length) break
    const rows = later.map((row) => ({ key: row.row_number, row: row.row_number, message: sheetRowAfterRefused(row.refused) }))
    await refuse('row_number', rows)
    errors.push(...rows)
  }
  await runD1BatchInChunks(db, errors.map(({ row, message }) => ({
    sql: `INSERT INTO import_job_errors (job_id, row_number, file_name, code, message, raw_json) VALUES (@job_id, @row_number, @file_name, 'validation_error', @message, '{}')`,
    params: { job_id: jobId, row_number: row, file_name: fileName, message },
  })))
}

/**
 * Remove and Set rows are judged against the stock of the branch each row resolved to, never the all-branch total
 * (AL-STOCK B): a Set's movement is its target minus THAT branch's on-hand (equal -> nothing to do), and a removal
 * larger than what the branch holds is a coded row error instead of a movement that drives stock below zero. One
 * read for every (product, branch) pair. Each row is judged against the stock before the file; rows that only
 * together remove more than the branch holds are refused at apply, where the earlier rows' removals are known
 * (planInventoryImportStockGroups). A second count of the same product and branch is refused: both would be judged
 * against the same on-hand, so applying both would land on a number nobody counted.
 */
async function judgeAgainstBranchStock(db: D1Compat, inventoryAction: InventoryImportAction | null | undefined, judged: BranchStockJudgedRow[]): Promise<void> {
  if (!judged.length) return
  const onHand = await readBranchOnHand(db, uniqueStockPairs(judged.map(({ result }) => result.data)))
  const firstCountRow = new Map<string, number>()
  for (const { result, row, quantity } of judged) {
    const data = result.data
    const pair = `${Number(data.product_id)}:${Number(data.branch_id)}`
    const here = onHand.get(pair) ?? 0
    if (inventoryAction === 'set') {
      const earlier = firstCountRow.get(pair)
      if (earlier != null) {
        refuseInventoryRow(result, INVENTORY_IMPORT_DUPLICATE_COUNT_CODE, duplicateCountText(earlier, String(data.branch_name)), row,
          { row: earlier, branch: String(data.branch_name) })
        continue
      }
      firstCountRow.set(pair, result.rowNumber)
      result.stockTarget = { branchId: Number(data.branch_id), quantity }
      const signedQuantity = quantity - here
      if (signedQuantity === 0) {
        Object.assign(result, { action: 'skip', message: `Already at ${quantity} -- no movement needed.`, code: INVENTORY_IMPORT_ROW_CODES.alreadyAtCount, params: { quantity }, data: row })
        continue
      }
      const movementCosts = inventoryMovementCostSnapshot({ quantity: Math.abs(signedQuantity) })
      Object.assign(data, {
        movement_type: signedQuantity > 0 ? 'in' : 'out', quantity: Math.abs(signedQuantity), signedQuantity,
        unit_cost_usd: movementCosts.unitCostUsd, unit_cost_khr: movementCosts.unitCostKhr,
        total_cost_usd: movementCosts.totalCostUsd, total_cost_khr: movementCosts.totalCostKhr,
      })
    } else if (-Number(data.signedQuantity) > here) {
      refuseInventoryRow(result, INVENTORY_IMPORT_INSUFFICIENT_STOCK_CODE, `Only ${here} on hand at ${String(data.branch_name)} -- cannot remove ${-Number(data.signedQuantity)}.`, row,
        { onHand: here, branch: String(data.branch_name), quantity: -Number(data.signedQuantity) })
    }
  }
}

// Groups CSV rows into orders. If an `order_reference` column is present,
// rows sharing the same reference become one sale with N line items;
// otherwise every row is its own single-line sale. New design (see file
// header) -- not a port of an existing grouping algorithm.
// Extracted so chunked callers (runImportAnalyze/runImportApply) can find
// GROUP boundaries -- which rows go together, and how many groups exist --
// over the FULL file before deciding a chunk window, without duplicating
// this partition logic. A group's rows must always classify together (an
// order's line items can't be split across two chunk windows), so sales
// chunking windows by whole GROUPS, not raw rows -- see how this is used
// below. Map iteration order is insertion order, so calling this twice
// against the identical rows array (same CSV, same decisions) always
// yields the same group order -- safe to call fresh per chunk rather than
// needing to cache it, unlike the image-match computation below.
function partitionSalesGroups(rows: ParsedCsvRow[]): Map<string, ParsedCsvRow[]> {
  const groups = new Map<string, ParsedCsvRow[]>()
  let lastExplicitKey = ''
  for (const row of rows) {
    // receipt_number is the real column on the sales-template.csv (see
    // downloadImportTemplate in frontend/src/api/methods.ts); order_reference
    // never shipped on any template but is kept as a fallback key so a
    // hand-built or externally-generated CSV using that name still groups
    // its line items into one order instead of each becoming its own
    // single-line sale.
    const explicitKey = str(row.receipt_number || row.order_reference)
    if (explicitKey) lastExplicitKey = explicitKey
    const key = explicitKey || str(row._sales_group_key) || lastExplicitKey || `__row_${row._rowNumber}`
    const list = groups.get(key) || []
    list.push(row)
    groups.set(key, list)
  }
  return groups
}

// Sales import records HISTORY, not live checkout activity -- these rows
// already happened, in whatever stock state the business was actually in
// at the time. Unlike POST /api/sales (routes/sales.ts), which deducts
// stock for a fresh 'completed'/'awaiting_delivery' sale because the sale
// is the event that removes the item from the shelf, an imported row of
// either status is not that event -- the item left the shelf whenever the
// real-world sale happened, long before this file was ever generated. If
// this also deducted stock, an import of last quarter's sales history
// against today's real stock counts would double-subtract everything
// that's already reflected in today's numbers.
//
// The one exception is a row already sitting in a RETURN_STATUSES status
// (see lib/salesStatus.ts's own comment on this): a return is stock
// physically coming BACK, and unlike a completed sale, nothing else in
// today's stock count already accounts for that unless this import adds
// it -- so this is the one case sales import does touch stock, and only
// for the quantity the row says actually came back (see returned_quantity
// below), never the full sold quantity by default for 'partial_return'.
// Matches routes/sales.ts's own round2 exactly (plain round-to-nearest-cent)
// -- deliberately NOT normalizeImportMoney's roundUpToDecimals, which is the
// right convention for a raw CSV-input value but would systematically bias
// a *computed* total/change figure upward on every fractional cent, unlike
// what a manual checkout actually records.
function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100
}

// Historical spreadsheet timestamps are business wall-clock values. The
// app's canonical business timezone is Asia/Phnom_Penh (UTC+07, no DST),
// so a compact `2026-08-28 14:30` cell must render back as 14:30 rather
// than being interpreted differently by whichever Worker/runtime parses
// it. Explicit ISO offsets/Z remain authoritative. Date-only and US-style
// spreadsheet dates are accepted too; every component is range checked so
// JavaScript's silent rollover (2026-02-31 -> March) cannot corrupt books.
export function parseSalesImportDateTime(value: unknown): string | null {
  const raw = str(value)
  if (!raw) return null

  const explicitZone = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i
  if (explicitZone.test(raw)) {
    const parsed = new Date(raw)
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString()
    throw new Error(`Invalid sale_date "${raw}". Use YYYY-MM-DD HH:mm (24-hour time) or ISO 8601 with a timezone.`)
  }

  const match = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/)
    || raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/)
  if (!match) throw new Error(`Invalid sale_date "${raw}". Use YYYY-MM-DD HH:mm (24-hour time) or ISO 8601 with a timezone.`)

  const isoFirst = /^\d{4}-/.test(raw)
  const year = Number(isoFirst ? match[1] : match[3])
  const month = Number(isoFirst ? match[2] : match[1])
  const day = Number(isoFirst ? match[3] : match[2])
  const hour = Number(match[4] || 0)
  const minute = Number(match[5] || 0)
  const second = Number(match[6] || 0)
  const daysInMonth = month >= 1 && month <= 12 ? new Date(Date.UTC(year, month, 0)).getUTCDate() : 0
  if (year < 1000 || year > 9999 || day < 1 || day > daysInMonth || hour > 23 || minute > 59 || second > 59) {
    throw new Error(`Invalid sale_date "${raw}". Use a real date and 24-hour time from 00:00 to 23:59.`)
  }
  return new Date(Date.UTC(year, month - 1, day, hour - 7, minute, second)).toISOString()
}

const SALE_LINE_AMOUNTS = ['unit_price_usd', 'unit_price_khr', 'base_price_usd', 'base_price_khr', 'cost_price_usd', 'cost_price_khr', 'product_discount_usd', 'product_discount_khr', 'manual_discount_value', 'manual_discount_usd', 'manual_discount_khr']
const SALE_AMOUNTS = ['exchange_rate', 'discount_usd', 'discount_khr', 'tax_usd', 'membership_discount_usd', 'membership_discount_khr', 'membership_points_redeemed', 'amount_paid_usd', 'amount_paid_khr', 'delivery_fee_usd', 'delivery_fee_khr']

const receiptOf = (row: ParsedCsvRow) => str(row.receipt_number || row.order_reference)
/** The moment of a sale, once the one reader of dates knows its day. */
function saleMoment(row: ParsedCsvRow): string | null {
  const cell = readImportDate(row.sale_date)
  return parseSalesImportDateTime(cell.kind === 'date' ? `${cell.date}${cell.time}` : row.sale_date)
}
const readSaleDate = (row: ParsedCsvRow) => { try { return saleMoment(row) } catch { return str(row.sale_date) } }

/** `sale_date` in the clock its receipt number shows, else in the one the other receipts of these rows show: our own export writes UTC. */
function saleDateReader(groups: Map<string, ParsedCsvRow[]>): (first: ParsedCsvRow) => string | null {
  const clocks = new Map<ParsedCsvRow, 'shop' | 'utc' | null>()
  for (const [first] of groups.values()) {
    try { clocks.set(first, clockOfSaleDate(str(first.receipt_number), first.sale_date, saleMoment(first))) } catch { /* refused below by its line */ }
  }
  const seen = new Set(clocks.values())
  const rest = seen.has('utc') && !seen.has('shop') ? 'utc' : 'shop'
  return (first) => {
    const at = saleMoment(first)
    return at && !/(?:Z|[+-]\d{2}:\d{2})$/i.test(str(first.sale_date)) && (clocks.get(first) ?? rest) === 'utc' ? fromUtcClock(at) : at
  }
}

export async function classifySales(db: D1Compat, rows: ParsedCsvRow[], branchOptions: ImportBranchRequestOptions | null = {}, jobId = ''): Promise<ImportRowResult[]> {
  const products = await db
    .prepare(`SELECT id, sku, barcode, name, stock_quantity, selling_price_usd, selling_price_khr FROM products`)
    .all<{ id: number; sku: string | null; barcode: string | null; name: string | null; stock_quantity: number; selling_price_usd: number; selling_price_khr: number }>()
  // Same collision-aware identity resolution as classifyInventory above
  // (and classifyProducts): sku maps keep every candidate, and a row that
  // names its product only attaches to a name-compatible one -- the old
  // single-value byBarcode put a sale line on whichever same-barcode
  // product loaded last. byNameAll keys use normalizeProductGroupName so
  // "same name" means the same thing here as in every other import path.
  const bySku = new Map<string, (typeof products)[number][]>()
  // Every product of an exact name (see classifyInventory's own byNameAll
  // for why this replaced a single-or-null marker under the wildcard rule).
  const byNameAll = new Map<string, (typeof products)[number][]>()
  for (const product of products) {
    if (str(product.sku)) { const k = lower(product.sku); bySku.set(k, [...(bySku.get(k) || []), product]) }
    const nameKey = normalizeProductGroupName(product.name)
    if (nameKey) { const list = byNameAll.get(nameKey) || []; list.push(product); byNameAll.set(nameKey, list) }
  }
  const pickSaleProduct = (candidates: (typeof products)[number][] | undefined, rowName: string): (typeof products)[number] | null => {
    if (!candidates?.length) return null
    if (!rowName) return candidates.length === 1 ? candidates[0] : null
    const compatible = candidates.filter((candidate) => normalizeProductGroupName(candidate.name) === normalizeProductGroupName(rowName))
    return compatible.length === 1 ? compatible[0] : null
  }
  // Name-only fallback, wildcard-aware (Sep 15 2026 ruling): several
  // same-name catalog rows still resolve to ONE product when at most one of
  // them carries a real barcode -- only 2+ distinct real barcodes stay a
  // genuine ambiguity ("Product not found", same as today).
  const pickSaleProductByName = (rowName: string): (typeof products)[number] | null => {
    const group = byNameAll.get(normalizeProductGroupName(rowName)) || []
    if (group.length === 1) return group[0]
    if (group.length > 1) {
      const clusters = clusterRowsByBarcodeIdentity(group)
      if (clusters.length === 1) return pickIdentityClusterWinner(clusters[0])
    }
    return null
  }

  // Branch identity, never the display name: the sheet's branch cell goes
  // through the same resolver every import uses (role / canonical_key, a
  // retired Shop routes to its successor), and a branch may carry a sale line
  // only by ROLE -- so "LC Store" sells and an unrenamed Warehouse still cannot.
  const branches = await db.prepare(`SELECT ${IMPORT_BRANCH_COLUMNS_SQL} FROM branches`).all<CanonicalImportBranchRow>()
  const salesBranchIndex = indexCanonicalImportBranches(branches)
  const activeShopBranches = branches.filter((branch) => Number(branch.is_active ?? 1) === 1 && branchCanSell(branch))

  // Track F parity: routes/sales.ts POST / (manual checkout) resolves and
  // stores a real customer_id whenever the cashier picked a customer at
  // checkout -- portal.ts's membership lookup (GET /membership/:number),
  // contacts.ts's per-customer sales/points history, and notifications.ts's
  // top-customer aggregation all key strictly off sales.customer_id with no
  // name-based fallback (only the portal's own order-history query has an
  // OR'd customer_name+phone fallback for rows with no customer_id). Without
  // this, an imported sale whose customer_name/phone match a real customer
  // would still record correctly as free text but silently never show up in
  // that customer's purchase history/points total anywhere else in the app.
  // No membership_number column exists on the sales import template (unlike
  // classifyContacts' own customer matching), so this matches the same two
  // signals classifyContacts already treats as identifying -- phone first
  // (more precise/unique), name only as a fallback -- and, same as
  // classifyContacts' byPhone/byName maps, only ever MATCHES an existing
  // customer, never creates one (a sales-history file isn't a customer
  // import; an unmatched name/phone just stays free text, same as today).
  const customers = await db.prepare(`SELECT id, name, phone, phone_normalized, is_anonymous FROM customers`).all<{ id: number; name: string | null; phone: string | null; phone_normalized?: string | null; is_anonymous?: number | null }>()
  const customerById = new Map(customers.map((customer) => [customer.id, customer]))
  const customerByPhone = new Map<string, number | null>() // null = ambiguous normalized phone
  const customerByName = new Map<string, number | null>() // null = ambiguous (>1 customer shares this name)
  const anonymousCustomerIds = new Set<number>()
  const anonymousCustomerNames = new Set<string>()
  for (const customer of customers) {
    if (Number(customer.is_anonymous || 0) === 1) {
      anonymousCustomerIds.add(customer.id)
      const anonymousNameKey = lower(customer.name)
      if (anonymousNameKey) anonymousCustomerNames.add(anonymousNameKey)
      continue
    }
    const phoneKey = canonicalizePhone(customer.phone)
    if (phoneKey) customerByPhone.set(phoneKey, customerByPhone.has(phoneKey) ? null : customer.id)
    const nameKey = lower(customer.name)
    if (nameKey) customerByName.set(nameKey, customerByName.has(nameKey) ? null : customer.id)
  }

  // Cashier matching resolves a row's `cashier_name` to a user account (a real
  // FK column a manual checkout resolves and stores). Match on BOTH `username`
  // and `name`, across ALL users: a cashier who has since been deactivated is
  // still the correct historical attribution when no reviewed alias supersedes
  // it, so is_active is intentionally NOT filtered here. A key that two
  // different accounts share stays ambiguous (-> null, never a guess), but the
  // same account contributing one string as both its username and name is not a
  // collision. Legacy display names that equal neither username nor name (e.g.
  // "aza" -> account "Za", "dev-usmart" -> "admin") resolve through the
  // user_aliases table (migration 0098), which is keyed by the stable user_id so
  // it keeps working after a username change -- the account id is the source of
  // truth. Users still have no phone column worth matching on (unlike customers).
  const cashiers = await db.prepare(`SELECT id, username, name FROM users`).all<{ id: number; username: string | null; name: string | null }>()
  const cashierByName = new Map<string, number | null>()
  const addCashierKey = (key: string, id: number) => {
    if (!key) return
    if (!cashierByName.has(key)) { cashierByName.set(key, id); return }
    if (cashierByName.get(key) !== id) cashierByName.set(key, null)
  }
  for (const cashierRow of cashiers) {
    addCashierKey(lower(cashierRow.username), cashierRow.id)
    addCashierKey(lower(cashierRow.name), cashierRow.id)
  }
  const cashierAliasByName = new Map<string, number>()
  try {
    const aliases = await db.prepare(`SELECT user_id, alias FROM user_aliases`).all<{ user_id: number; alias: string | null }>()
    for (const aliasRow of aliases) {
      const aliasKey = lower(aliasRow.alias)
      if (aliasKey && !cashierAliasByName.has(aliasKey)) cashierAliasByName.set(aliasKey, aliasRow.user_id)
    }
  } catch {
    // user_aliases may not exist yet on an un-migrated DB; fall back to
    // username/name matching only.
  }

  // delivery_contacts matching mirrors customers exactly (phone first, name
  // fallback, ambiguous name -> no match, match-only/never-create) -- same
  // reasoning as the customer block above, just a different table.
  const deliveryContacts = await db.prepare(`SELECT id, name, phone FROM delivery_contacts`).all<{ id: number; name: string | null; phone: string | null }>()
  const deliveryContactByPhone = new Map<string, number>()
  const deliveryContactByName = new Map<string, number | null>()
  for (const contact of deliveryContacts) {
    const phoneDigits = str(contact.phone).replace(/\D/g, '')
    if (phoneDigits) deliveryContactByPhone.set(phoneDigits, contact.id)
    const nameKey = lower(contact.name)
    if (nameKey) deliveryContactByName.set(nameKey, deliveryContactByName.has(nameKey) ? null : contact.id)
  }

  // Existing, active batches/lots only -- an optional `batch_label` column
  // on a sales row MATCHES an existing product_batches row (by product +
  // normalized lot code), it never creates one. Inventing a lot from a
  // sales-history file would be backwards: batches are receiving records
  // (lib/productBatches.ts's receiveBatchStock), and a sale/return can only
  // ever reference stock that was actually received under a real lot at
  // some point. An explicitly supplied label must resolve for that exact
  // product. A blank label remains an ordinary unallocated historical line,
  // but a wrong label is refused instead of being silently rewritten to NULL.
  const batches = await db
    .prepare(`SELECT id, variant_product_id, lot_code, expiry_date FROM product_batches WHERE is_active = 1`)
    .all<{ id: number; variant_product_id: number; lot_code: string | null; expiry_date: string | null }>()
  const batchesByProductAndLot = new Map<string, Array<{ id: number; expiry_date: string | null }>>()
  for (const batch of batches) {
    if (!str(batch.lot_code)) continue
    const key = `${batch.variant_product_id}\u0001${lower(batch.lot_code)}`
    const matches = batchesByProductAndLot.get(key) || []
    matches.push({ id: batch.id, expiry_date: batch.expiry_date })
    batchesByProductAndLot.set(key, matches)
  }

  // `rows` may be the whole file (loadAndClassify's bounded/synchronous
  // callers) or a chunk window containing only whole groups (the chunked
  // callers below) -- partitioning a subset that already respects group
  // boundaries gives the identical result as partitioning the full file
  // and discarding groups outside the window, just cheaper.
  const groups = partitionSalesGroups(rows.map((row) => scrubMaskedInput(row) as ParsedCsvRow))
  // The shop's own rate, for a sale whose file names none.
  const [rateSetting] = rows.every((row) => str(row.exchange_rate)) ? [] : await db.prepare("SELECT value FROM settings WHERE key = 'exchange_rate'").all<{ value: string | null }>()
  const shopRate = Number(rateSetting?.value) > 0 ? Number(rateSetting?.value) : 4100
  const saleDateOf = saleDateReader(groups)
  const heads = [...groups.values()].map(([first]) => first)
  const present = await readPresentReceipts(db, jobId, heads.map(receiptOf).filter(Boolean))
  const unnumbered = heads.filter((first) => !receiptOf(first))
  const salesAt = await readSalesAtMinutes(db, jobId, unnumbered.flatMap((first) => { try { return saleDateOf(first) ?? [] } catch { return [] } }))
  // Lines below a number belong to its receipt; one that stands above the first number of the file belongs to nobody.
  const fileHasNumbers = unnumbered.length > 0 && (unnumbered.length < heads.length || (jobId !== '' && Boolean((await getMaterializeState(db, jobId)).state.salesLastGroupKey)))

  const results: ImportRowResult[] = []
  for (const [, groupRows] of groups) {
    const first = groupRows[0]
    const identifier = str(first.receipt_number || first.order_reference) || `row ${first._rowNumber}`
    const exchangeRate = str(first.exchange_rate) ? (parseImportNumericValue(first.exchange_rate, shopRate, { field: 'exchange_rate' }) || shopRate) : shopRate
    if (groupRows.length > MAX_HISTORICAL_SALE_LINES) {
      results.push({
        rowNumber: first._rowNumber,
        action: 'error',
        identifier,
        existingId: null,
        message: `Sale exceeds the ${MAX_HISTORICAL_SALE_LINES}-line safety limit; split it into smaller receipts.`,
        changes: {},
        data: first,
      })
      continue
    }

    // Every line in one order shares one status -- a historical CSV row has
    // no mechanism to say "half this order's lines are still completed and
    // half already came back" (that's what per-item returned_quantity,
    // below, is for), so an inconsistent sale_status across lines sharing
    // one receipt_number would just be an ambiguous input, not a real
    // WYSIWYG case -- only `first`'s value is read.
    const rawStatus = str(first.sale_status)
    const saleStatus = rawStatus ? normalizeSaleStatus(rawStatus) : 'completed'
    if (rawStatus && !saleStatus) {
      results.push({ rowNumber: first._rowNumber, action: 'error', identifier, existingId: null, message: `Invalid sale_status "${rawStatus}". Must be one of: ${VALID_SALE_STATUSES.join(', ')}`, changes: {}, data: first })
      continue
    }
    const status = saleStatus || 'completed'
    const isReturnGroup = RETURN_STATUSES.has(status)

    const saleDate = readImportDate(first.sale_date)
    if (saleDate.kind === 'refused') {
      results.push({ rowNumber: first._rowNumber, action: 'error', code: saleDate.code, params: saleDate.params, identifier, existingId: null, message: saleDate.message, changes: {}, data: first })
      continue
    }
    let createdAt: string | null = null
    try {
      createdAt = saleDateOf(first)
    } catch (err) {
      results.push({ rowNumber: first._rowNumber, action: 'error', identifier, existingId: null, message: (err as Error).message, changes: {}, data: first })
      continue
    }

    const receipt = receiptOf(first)
    const refuse = (why: { code: string; params: Record<string, string | number>; message: string }, action: RowAction = 'error') =>
      results.push({ rowNumber: first._rowNumber, action, identifier, existingId: null, ...why, changes: {}, data: first })
    if (!receipt && !str(first.sale_date) && fileHasNumbers) { refuse(salesLineWithoutReceipt(first._rowNumber)); continue }
    const own = groupRows.find((row) => !receiptOf(row) && str(row.sale_date) && receipt)
    if (own) { refuse(salesLineWithOwnDate(own._rowNumber, receipt)); continue }
    const other = groupRows.find((row) => str(row.sale_date) && str(row.sale_date) !== str(first.sale_date) && readSaleDate(row) !== readSaleDate(first))
    if (other) { refuse(salesNumberOnTwoDates(receipt, other._rowNumber)); continue }
    const stored = present.get(receipt)
    if (stored) {
      const same = stored.some((sale) => isSameReceipt(groupRows, createdAt, status, sale))
      refuse(same ? salesReceiptPresent(receipt) : salesReceiptDiffers(receipt), same ? 'skip' : 'error')
      continue
    }
    const known = receipt || !createdAt ? undefined : salesAt(createdAt).find((sale) => hasSameLines(groupRows, sale))
    if (known) { refuse(salesSalePresent(String(known.receipt_number ?? ''))); continue }

    const branchName = str(first.branch || first.branch_name)
    // A legacy file may omit the branch column entirely. It can safely use
    // the one active canonical Shop; any explicit value is authoritative and
    // must match that same Shop rather than being guessed or auto-created.
    const branchResolution = branchName ? resolveImportBranchRequest(salesBranchIndex, branchName, branchOptions) : null
    const matchedBranch = branchName
      ? branchResolution?.branch ?? null
      : activeShopBranches.length === 1 ? activeShopBranches[0] : null
    const matchedBranchId = matchedBranch?.id ?? null
    // Historical receipts are still real sales: every line must belong to
    // the active canonical Shop, exactly like POS/manual sale writes. Refuse
    // blank, unknown, inactive, Warehouse, and other branch names while this
    // function is still read-only. Previously an unknown name became
    // branch_name_pending, so runImportApply created and backfilled a branch
    // before applyHistoricalSaleImport later rejected the receipt.
    if (!matchedBranch || Number(matchedBranch.is_active ?? 1) !== 1 || !branchCanSell(matchedBranch)) {
      results.push({
        rowNumber: first._rowNumber,
        action: 'error',
        identifier,
        existingId: null,
        message: branchName
          ? `${WAREHOUSE_NOT_SELLABLE_ERROR} Imported branch "${branchName}" is not the active Shop.`
          : `${WAREHOUSE_NOT_SELLABLE_ERROR} The imported receipt has no branch.`,
        changes: {},
        data: first,
      })
      continue
    }

    // Phone first (more precise/unique -- and cheap to get right, unlike a
    // shared name), name only as a fallback; an ambiguous name (>1 customer
    // shares it, see the `null` case above) intentionally resolves to no
    // match rather than guessing -- same as leaving it unmatched today.
    if (rowHasMaskedPhone(first)) {
      results.push({ rowNumber: first._rowNumber, action: 'error', code: 'masked_phone_input', identifier, existingId: null, message: MASKED_PHONE_MESSAGE, changes: {}, data: first })
      continue
    }
    const rowCustomerPhoneRaw = str(first.customer_phone).trim()
    const rowCustomerPhoneKey = canonicalizePhone(rowCustomerPhoneRaw)
    const rowCustomerNameKey = lower(first.customer_name)
    const explicitCustomerId = Number(first.customer_id)
    const explicitlyAnonymous = toBool01(first.customer_is_anonymous, 0) === 1
      || (Number.isSafeInteger(explicitCustomerId) && explicitCustomerId > 0 && anonymousCustomerIds.has(explicitCustomerId))
    // A phone match remains authoritative even if its display name is also
    // used by an anonymous checkout identity. With no phone, that shared name
    // is ambiguous and stays unlinked; choosing the unmarked profile would
    // turn a historical General sale into a real customer's purchase.
    const matchedCustomerId = explicitlyAnonymous
      ? null
      : rowCustomerPhoneRaw
        ? rowCustomerPhoneKey ? customerByPhone.get(rowCustomerPhoneKey) ?? null : null
        : (rowCustomerNameKey && !anonymousCustomerNames.has(rowCustomerNameKey) && customerByName.get(rowCustomerNameKey)) || null
    const matchedCustomer = matchedCustomerId == null ? null : customerById.get(matchedCustomerId) || null
    const customerMatchBasis = matchedCustomer
      ? rowCustomerPhoneKey ? 'phone' : 'name'
      : null
    const customerMatchKey = customerMatchBasis === 'phone'
      ? rowCustomerPhoneKey
      : customerMatchBasis === 'name'
        ? rowCustomerNameKey
        : null

    // Resolve cashier_name -> user id. Reviewed aliases take precedence over a
    // direct username/name match: an old label can intentionally map away from
    // a stale account (notably Sethyka/Pagna -> James). Without that precedence,
    // the inactive username `sethyka` would defeat the explicit canonical map.
    // When no alias exists, direct matching still includes inactive accounts and
    // an ambiguous shared name stays null rather than becoming a guess.
    const cashierKey = lower(first.cashier_name)
    const matchedCashierId = cashierKey
      ? (cashierAliasByName.has(cashierKey)
        ? (cashierAliasByName.get(cashierKey) ?? null)
        : (cashierByName.get(cashierKey) ?? null))
      : null

    // Only resolved/relevant when the row actually says this was a
    // delivery -- an is_delivery-less/falsy row leaves every delivery_*
    // column at its schema default, same as a normal in-store manual sale.
    const rowIsDelivery = toBool01(first.is_delivery, 0) === 1
    const rowDeliveryPhoneDigits = str(first.delivery_contact_phone).replace(/\D/g, '')
    const rowDeliveryNameKey = lower(first.delivery_contact_name)
    const matchedDeliveryContactId = rowIsDelivery
      ? ((rowDeliveryPhoneDigits && deliveryContactByPhone.get(rowDeliveryPhoneDigits))
        || (rowDeliveryNameKey && deliveryContactByName.get(rowDeliveryNameKey))
        || null)
      : null

    const items: Record<string, unknown>[] = []
    let error: string | null = null
    for (const row of groupRows) {
      const sku = str(row.sku || row.product_sku)
      const barcode = str(row.barcode)
      const productName = str(row.name || row.product_name)
      // The wildcard reach (Sep 15 2026 ruling) is scoped to "same name";
      // with no product name on the row there is no group to scope it to,
      // so an unnamed barcode falls back to an EXACT real-barcode match
      // only -- never every broken-barcode product catalog-wide.
      const barcodeCandidates = barcode
        ? (productName
          ? products.filter((candidate) => barcodeIdentityMatches(candidate.barcode, barcode))
          : products.filter((candidate) => identityBarcodeKey(candidate.barcode) === identityBarcodeKey(barcode) && identityBarcodeKey(barcode)))
        : []
      const product = (sku ? pickSaleProduct(bySku.get(lower(sku)), productName) : null)
        || (barcode ? pickSaleProduct(barcodeCandidates, productName) : null)
        || (productName ? pickSaleProductByName(productName) : null)
      if (!product) {
        error = `Product not found for sku/barcode/name "${sku || barcode || productName}"`
        break
      }
      const quantityCell = readImportQuantity(row.quantity)
      if (quantityCell.kind !== 'number') {
        // A receipt has several lines, so the line at fault is named here; an empty cell is not one sold piece.
        error = `Row ${row._rowNumber}: ${quantityCell.kind === 'blank'
          ? 'the quantity is empty. Type how many were sold.'
          : importQuantityRefusal(quantityCell).message}`
        break
      }
      // The amounts of the whole receipt are read from its first line only.
      const unreadablePrice = [...SALE_LINE_AMOUNTS, ...(row === first ? SALE_AMOUNTS : [])].find((column) => parseImportCost(row[column]) === 'invalid')
      if (unreadablePrice) {
        error = `Row ${row._rowNumber}: ${importNumberRefusal({ column: unreadablePrice, value: str(row[unreadablePrice]).slice(0, 40) }).message}`
        break
      }
      const quantity = quantityCell.value
      if (quantity <= 0) {
        error = `Sale item quantity must be positive for sku/barcode "${sku || barcode}"`
        break
      }

      // Only meaningful (and only ever non-zero) on a returned/partial_return
      // group -- see the header comment. Defaults to the full sold quantity
      // for 'returned' (the whole line came back, the common case for that
      // status), but is NOT defaulted for 'partial_return' -- that status
      // means "some, not necessarily all" by definition, so a blank cell
      // there is treated as "this specific line wasn't part of what came
      // back" (0) rather than guessed at, and the row still imports (as a
      // sales record) with a warning rather than being blocked.
      let returnedQuantity = 0
      if (isReturnGroup) {
        const hasExplicitValue = row.returned_quantity != null && str(row.returned_quantity) !== ''
        if (hasExplicitValue) {
          const returnedCell = readImportQuantity(row.returned_quantity)
          if (returnedCell.kind === 'refused') {
            error = `Row ${row._rowNumber}: ${importQuantityRefusal(returnedCell).message}`
            break
          }
          returnedQuantity = returnedCell.kind === 'number' ? returnedCell.value : 0
        } else if (status === 'returned') {
          returnedQuantity = quantity
        }
        if (returnedQuantity > quantity) {
          error = `Returned quantity (${returnedQuantity}) exceeds sold quantity (${quantity}) for sku/barcode "${sku || barcode}"`
          break
        }
      }

      const priceUsd = row.unit_price_usd != null && str(row.unit_price_usd) !== '' ? normalizeImportMoney(row.unit_price_usd) : product.selling_price_usd
      // A riel price the file does not name is this sale's dollar price at this sale's rate, as at the till.
      const priceKhr = row.unit_price_khr != null && str(row.unit_price_khr) !== '' ? normalizeImportMoney(row.unit_price_khr) : multiplyMoney4(Number(priceUsd) || 0, exchangeRate)
      let costPriceUsd: number | null = null
      let costPriceKhr: number | null = null
      let basePriceUsd = priceUsd
      let basePriceKhr = priceKhr
      let productDiscountUsd = 0
      let productDiscountKhr = 0
      let manualDiscountValue = 0
      let manualDiscountUsd = 0
      let manualDiscountKhr = 0
      try {
        const optionalMoney = (raw: unknown, fallback: number, field: string): number => {
          if (raw == null || str(raw) === '') return fallback
          return normalizeImportMoney(parseImportNumericValue(raw, fallback, { allowNegative: false, field, strict: true }))
        }
        const optionalCost = (raw: unknown, field: string): number | null => {
          if (raw == null || str(raw) === '') return null
          const cost = normalizeImportMoney(parseImportNumericValue(raw, 0, { allowNegative: false, field, strict: true }))
          return cost === 0 ? 0 : cost
        }
        costPriceUsd = optionalCost(row.cost_price_usd, 'cost_price_usd')
        costPriceKhr = optionalCost(row.cost_price_khr, 'cost_price_khr')
        basePriceUsd = optionalMoney(row.base_price_usd, basePriceUsd, 'base_price_usd')
        basePriceKhr = optionalMoney(row.base_price_khr, basePriceKhr, 'base_price_khr')
        productDiscountUsd = optionalMoney(row.product_discount_usd, 0, 'product_discount_usd')
        productDiscountKhr = optionalMoney(row.product_discount_khr, 0, 'product_discount_khr')
        manualDiscountValue = optionalMoney(row.manual_discount_value, 0, 'manual_discount_value')
        manualDiscountUsd = optionalMoney(row.manual_discount_usd, 0, 'manual_discount_usd')
        manualDiscountKhr = optionalMoney(row.manual_discount_khr, 0, 'manual_discount_khr')
      } catch (err) {
        error = (err as Error).message
        break
      }

      const batchLabel = str(row.batch_label || row.lot_code)
      const batchMatches = batchLabel ? batchesByProductAndLot.get(`${product.id}\u0001${lower(batchLabel)}`) || [] : []
      const batchMatch = batchMatches.length === 1 ? batchMatches[0] : null
      if (batchLabel && batchMatches.length !== 1) {
        error = `Received date "${batchLabel}" was not found for product "${product.name || sku || barcode}". The receipt was refused so the requested received date is not discarded.`
        if (batchMatches.length > 1) {
          error = `Received date "${batchLabel}" is ambiguous for product "${product.name || sku || barcode}". The receipt was refused so no received date is chosen by database row order.`
        }
        break
      }

      items.push({
        product_id: product.id, product_name: product.name, sku: product.sku,
        quantity, returned_quantity: returnedQuantity,
        applied_price_usd: priceUsd, applied_price_khr: priceKhr,
        total_usd: normalizeImportMoney(priceUsd * quantity), total_khr: Math.round(priceKhr * quantity),
        // Cost price at time of "sale" -- salesAnalytics.ts's COGS/profit
        // queries (getSalesSummary/getSalesTrend) sum
        // sale_items.cost_price_usd * quantity directly off this column,
        // the same as every manually-entered POS sale (routes/sales.ts POST
        // /). The initial `products` SELECT above already fetches
        // cost_price_usd/khr for every product -- this was previously
        // fetched and never read again, so every imported sale silently
        // recorded 0 cost (the column's DEFAULT) regardless of the
        // product's real cost, understating COGS and overstating margin on
        // any historical/imported sales data. A round-trip export carries
        // the original per-line snapshot; a hand-built file that leaves it
        // blank records an UNKNOWN cost (null), never today's catalog cost.
        cost_price_usd: costPriceUsd, cost_price_khr: costPriceKhr,
        base_price_usd: basePriceUsd, base_price_khr: basePriceKhr,
        product_discount_type: str(row.product_discount_type) || null,
        product_discount_label: str(row.product_discount_label) || null,
        product_discount_usd: productDiscountUsd, product_discount_khr: productDiscountKhr,
        manual_discount_type: str(row.manual_discount_type) || null,
        manual_discount_value: manualDiscountValue,
        manual_discount_usd: manualDiscountUsd, manual_discount_khr: manualDiscountKhr,
        // Item-level branch mirrors the order's single branch column --
        // the template has no per-line branch override, same as it has no
        // per-line status override, for the same reason.
        branch_id: matchedBranchId,
        batch_id: batchMatch?.id ?? null,
        batch_label: batchLabel || null,
        batch_expiry_date: batchMatch?.expiry_date ?? null,
      })
    }
    if (error) {
      results.push({ rowNumber: first._rowNumber, action: 'error', identifier, existingId: null, message: error, changes: {}, data: first })
      continue
    }

    const subtotalUsd = items.reduce((sum, item) => sum + Number(item.total_usd || 0), 0)
    const subtotalKhr = items.reduce((sum, item) => sum + Number(item.total_khr || 0), 0)

    // Track F parity, part 70: mirrors routes/sales.ts POST /'s own
    // exchangeRate -> discount -> tax -> total -> amountPaid -> change
    // sequence, so an imported historical sale's total/paid/change
    // reconcile the same way a manually-entered one does -- previously
    // `total_usd`/`total_khr` were always just the bare item subtotal, so
    // a historical sale that genuinely had an order-level discount or tax
    // would import silently overstated (see progress.md part 69). None of
    // these columns existed on the template before this session, so
    // there's no prior real-world file to have gotten this wrong yet --
    // unlike the classifyProducts bug, this is new capability, not a fix
    // to something that was silently dropping real input.
    const discountUsd = normalizeImportMoney(first.discount_usd, 0)
    const discountKhr = first.discount_khr != null && str(first.discount_khr) !== ''
      ? normalizeImportMoney(first.discount_khr)
      : Math.round(discountUsd * exchangeRate)
    const taxUsd = normalizeImportMoney(first.tax_usd, 0)
    const taxKhr = Math.round(taxUsd * exchangeRate)
    // Trusted as given, NOT re-validated against the customer's live points
    // balance the way a real-time checkout redemption is -- that check
    // guards against a stale/replayed live request overspending a balance
    // that could have changed since the cashier's screen last loaded it,
    // which has no equivalent for a historical file being loaded once. A
    // membership_points_redeemed value on a row with no resolved
    // customer_id still imports (same "unmatched just stays free text"
    // rule as customer_name/phone above) -- it just won't affect anyone's
    // live points balance since nothing keys off it without a customer_id.
    const membershipDiscountUsd = normalizeImportMoney(first.membership_discount_usd, 0)
    const membershipDiscountKhr = normalizeImportMoney(first.membership_discount_khr, 0)
    const membershipPointsRedeemed = parseImportNumericValue(first.membership_points_redeemed, 0, { allowNegative: false, field: 'membership_points_redeemed' })
    const totalUsd = round2(subtotalUsd - discountUsd - membershipDiscountUsd + taxUsd)
    const totalKhr = Math.round(totalUsd * exchangeRate)
    // `!= null && str(...) !== ''` (not `|| totalUsd`) so a file that
    // explicitly says a sale was paid 0 (fully unpaid/on credit) is
    // honored instead of silently defaulting to "paid in full" the way a
    // bare `Number(...) || totalUsd` would treat an explicit 0 the same as
    // a blank cell.
    // Riel alone means it was paid in riel: the empty dollar cell is then no full payment on top.
    const amountPaidKhr = normalizeImportMoney(first.amount_paid_khr, 0)
    const amountPaidUsd = first.amount_paid_usd != null && str(first.amount_paid_usd) !== ''
      ? normalizeImportMoney(first.amount_paid_usd)
      : amountPaidKhr > 0 ? 0 : totalUsd
    const changeUsd = round2(amountPaidUsd + (exchangeRate > 0 ? amountPaidKhr / exchangeRate : 0) - totalUsd)
    const changeKhr = Math.round(changeUsd * exchangeRate)

    const deliveryFeeUsd = rowIsDelivery ? normalizeImportMoney(first.delivery_fee_usd, 0) : 0
    const deliveryFeeKhr = rowIsDelivery
      ? (first.delivery_fee_khr != null && str(first.delivery_fee_khr) !== ''
        ? normalizeImportMoney(first.delivery_fee_khr)
        : Math.round(deliveryFeeUsd * exchangeRate))
      : 0

    let message: string | null = null
    if (isReturnGroup && !items.some((item) => Number(item.returned_quantity) > 0)) {
      message = `Status is "${status}" but no line has a returned_quantity -- this order will import with no stock restored. Add a returned_quantity column (or leave it blank only on lines that truly weren't returned) to restock what came back.`
    }

    const data: Record<string, unknown> = {
      receipt_number: str(first.receipt_number) || null,
      cashier_id: matchedCashierId,
      cashier_name: str(first.cashier_name) || null,
      branch_id: matchedBranchId,
      branch_name: matchedBranchId ? branchName : null,
      // The label the sheet used when it addressed a retired branch ("Shop");
      // the sale itself is recorded at the successor.
      branch_addressed_name: branchResolution?.addressedName ?? null,
      customer_id: matchedCustomerId,
      customer_name: explicitlyAnonymous ? null : str(first.customer_name) || null,
      customer_phone: explicitlyAnonymous ? null : str(first.customer_phone) || null,
      // N21: a CSV exported by a build older than the address fix carries the
      // Contact Options JSON in this column, and importing it would put machine
      // text back into sales.customer_address. A plainly typed address -- the
      // ordinary case, including a numeric house number -- passes through.
      customer_address: explicitlyAnonymous ? null : contactDisplayAddress(str(first.customer_address)) || null,
      customer_is_anonymous: explicitlyAnonymous ? 1 : 0,
      // Private review evidence. Apply rechecks this exact profile and match
      // basis in the same D1 batch as the sale; it never resolves the name or
      // phone again after the operator has reviewed the import.
      customer_match_basis: customerMatchBasis,
      customer_match_key: customerMatchKey,
      customer_match_name_snapshot: matchedCustomer?.name ?? null,
      customer_match_phone_snapshot: matchedCustomer?.phone ?? null,
      customer_match_phone_normalized_snapshot: matchedCustomer?.phone_normalized ?? null,
      payment_method: str(first.payment_method) || 'Cash',
      payment_currency: str(first.payment_currency) || 'USD',
      exchange_rate: exchangeRate,
      // A retired branch the sheet addressed ("Shop") stays on the record, in the note, so the sale reads as what it was.
      notes: [str(first.notes), branchResolution?.addressedName ? `Import addressed to ${branchResolution.addressedName}` : ''].filter(Boolean).join(' - ') || null,
      sale_status: status,
      subtotal_usd: subtotalUsd, subtotal_khr: subtotalKhr,
      discount_usd: discountUsd, discount_khr: discountKhr,
      tax_usd: taxUsd, tax_khr: taxKhr,
      total_usd: totalUsd, total_khr: totalKhr,
      amount_paid_usd: amountPaidUsd, amount_paid_khr: amountPaidKhr,
      change_usd: changeUsd, change_khr: changeKhr,
      membership_discount_usd: membershipDiscountUsd, membership_discount_khr: membershipDiscountKhr,
      membership_points_redeemed: membershipPointsRedeemed,
      is_delivery: rowIsDelivery ? 1 : 0,
      delivery_contact_id: matchedDeliveryContactId,
      delivery_contact_name: rowIsDelivery ? (str(first.delivery_contact_name) || null) : null,
      delivery_contact_phone: rowIsDelivery ? (str(first.delivery_contact_phone) || null) : null,
      delivery_contact_address: rowIsDelivery ? (deliveryDisplayAddress(str(first.delivery_contact_address)) || null) : null,
      delivery_fee_usd: deliveryFeeUsd, delivery_fee_khr: deliveryFeeKhr,
      delivery_fee_paid_by: rowIsDelivery ? (str(first.delivery_fee_paid_by) || 'customer') : 'customer',
      // C4: the staff export carries the actual courier cost (0068), so a
      // round-trip import must not drop it. Blank/absent stays NULL --
      // "not recorded", never 0 (the same honesty rule the kernel uses).
      delivery_actual_cost_usd: rowIsDelivery && str(first.delivery_actual_cost_usd) !== '' && Number.isFinite(Number(first.delivery_actual_cost_usd)) && Number(first.delivery_actual_cost_usd) >= 0
        ? Number(first.delivery_actual_cost_usd)
        : null,
      delivery_actual_cost_khr: rowIsDelivery && str(first.delivery_actual_cost_khr) !== '' && Number.isFinite(Number(first.delivery_actual_cost_khr)) && Number(first.delivery_actual_cost_khr) >= 0
        ? Number(first.delivery_actual_cost_khr)
        : null,
      created_at: createdAt,
      items,
    }
    markImportBranchRedirect(data, branchResolution)
    results.push({ rowNumber: first._rowNumber, action: 'create', identifier, existingId: null, message, changes: {}, data })
  }
  return results
}

function diffFields(existing: Record<string, unknown>, incoming: Record<string, unknown>): Record<string, { from: unknown; to: unknown }> {
  const changes: Record<string, { from: unknown; to: unknown }> = {}
  for (const [key, value] of Object.entries(incoming)) {
    const before = existing[key] ?? null
    const after = value ?? null
    if (String(before ?? '') !== String(after ?? '')) changes[key] = { from: before, to: after }
  }
  return changes
}

// The "Details" field-rule preset (BulkImportModal.tsx's applyFieldRulePreset
// / the products-review "Details" dropdown: Fill blanks only / Keep existing
// / Use imported) is sent on every row as a `_field_rules` JSON column
// (buildCsvForImportJob), but was never actually read anywhere on this
// side -- classifyProducts always wrote the imported value for these
// fields unconditionally, so picking "Keep existing" or "Fill blanks only"
// in the review UI silently had no effect on the real import (or on the
// changes/diff the reviewer was shown, since that's computed from the same
// `data` this mutates). Only covers the same six fields the UI itself
// offers a rule for; every other column keeps today's always-use-imported
// behavior. Requires `match` to carry these columns (see classifyProducts'
// `existing` SELECT above) -- a row with no match has nothing to reconcile
// against and data is left as the CSV provided, same as before.
const PRODUCT_DETAIL_FIELD_RULE_KEYS = ['sku', 'category', 'brand', 'unit', 'supplier', 'description', 'low_stock_threshold', 'out_of_stock_threshold', 'expiry_date', 'expiry_alert_days'] as const
const PRODUCT_DISCOUNT_FIELDS = ['discount_enabled', 'discount_type', 'discount_percent', 'discount_amount_usd', 'discount_amount_khr', 'discount_label', 'discount_badge_color', 'discount_starts_at', 'discount_ends_at'] as const
// Companion multi-value columns follow their primary field, so categories/brands always describe the same product as
// category/brand (migrations/0033_product_multi_category_brand.sql).
const MULTI_VALUE_COMPANION: Record<string, string> = { category: 'categories', brand: 'brands' }
// A kept field keeps its list as stored, an empty one too: keeping changes nothing.
const storedCompanion = (match: Record<string, unknown>, field: string, companion: string): unknown =>
  (match[companion] === undefined ? match[field] : match[companion]) ?? null

function isBlankFieldValue(value: unknown): boolean {
  return value === null || value === undefined || String(value).trim() === ''
}

/** A cell that says nothing: empty, only spaces or characters nobody sees, or the word null that other systems write for it. */
function isBlankCell(value: unknown): boolean {
  const text = quantityCellText(value)
  return !text || /^null$/i.test(text)
}

/** What the rows of a new product have stated so far; a field nobody stated stays null here, not the value a new product starts with. */
function onlyWhatWasTyped(data: Record<string, unknown>, row: Record<string, unknown>, before: Record<string, unknown> | undefined): Record<string, unknown> {
  const said: Record<string, unknown> = { ...data }
  for (const [field, sources] of [...PRODUCT_FIELD_SOURCES, ...PRODUCT_MONEY_FIELD_SOURCES]) {
    if (sources.every((key) => isBlankCell(row[key]))) said[field] = before?.[field] ?? null
  }
  return said
}

/** Values a person typed for a known product that this import does not write, with what the product keeps. */
function typedValuesNotUsed(row: Record<string, unknown>, typed: Record<string, unknown>, data: Record<string, unknown>,
  options: { columnCounts: (field: string) => boolean; stockHasNoBranch: boolean }): Array<{ field: string; kept: unknown; given: unknown }> {
  const stated = [
    ...PRODUCT_TEXT_FIELDS.filter((field) => !isBlankCell(typed[field])),
    // A cost is averaged with the stored one, which the step before applying shows as a change.
    ...[...PRODUCT_FIELD_SOURCES, ...PRODUCT_MONEY_FIELD_SOURCES.filter(([field]) => !field.startsWith('cost_price_'))]
      .filter(([, sources]) => sources.some((key) => !isBlankCell(row[key]))).map(([field]) => field),
  ]
  const unused = stated.filter((field) => options.columnCounts(field) && str(typed[field]) !== str(data[field])).map((field) => ({ field, kept: data[field] ?? null, given: typed[field] }))
  return options.stockHasNoBranch ? [...unused, { field: 'stock_quantity', kept: null, given: data.stock_quantity }] : unused
}

function applyProductDetailFieldRules(data: Record<string, unknown>, match: Record<string, unknown> | null, fieldRulesRaw: string, mode: ProductImportMode): void {
  if (!match) return
  let rules: Record<string, unknown>
  try {
    rules = JSON.parse(fieldRulesRaw || 'null')
  } catch {
    return
  }
  if (!rules || typeof rules !== 'object') return
  // An untouched choice arrives as {} while the window shows "Fill blanks only": then that is the rule.
  const shownDefault = mode === 'merge' && !Object.keys(rules).length ? 'merge_blank_only' : undefined
  // A discount is one thing: a product that runs one keeps all of it, a product without one takes the file's.
  const discountRule = rules.discount ?? shownDefault
  if (discountRule === 'keep_existing' || (discountRule === 'merge_blank_only' && Number(match.discount_enabled) === 1)) {
    for (const key of PRODUCT_DISCOUNT_FIELDS) data[key] = match[key] ?? null
  }
  for (const key of PRODUCT_DETAIL_FIELD_RULE_KEYS) {
    const rule = rules[key] ?? shownDefault
    const companion = MULTI_VALUE_COMPANION[key]
    if (rule === 'keep_existing') {
      data[key] = match[key] ?? null
      if (companion) data[companion] = storedCompanion(match, key, companion)
    } else if (rule === 'merge_blank_only') {
      // "Fill blanks only": only let the CSV's value land when the
      // existing product doesn't already have one -- an already-filled
      // existing field is preserved rather than overwritten by whatever
      // this file happens to carry for it.
      if (!isBlankFieldValue(match[key])) {
        data[key] = match[key]
        if (companion) data[companion] = storedCompanion(match, key, companion)
      }
    }
    // 'use_imported' (or no rule set for this key) -- leave data[key] (and
    // its companion, already set from the CSV row's own '||' parsing) as
    // the CSV already set it, same as before this fix.
  }
}

// Job-level 'fill_blank' import mode (see ProductImportMode's doc comment).
// Same "merge_blank_only" idea as applyProductDetailFieldRules above, but
// applied to every PRODUCT_REPLACE_COLUMNS field automatically -- a whole-
// import policy, not a per-row/per-field manual pick -- and run
// unconditionally for every matched row when the job is in this mode
// (does nothing for an unmatched row: `match` is null, nothing to compare
// against, so the CSV's own value is used and the row creates a new
// product exactly like 'merge' mode would). Deliberately does not touch
// stock_quantity/branch_id/branch_id_explicit or any
// other non-PRODUCT_REPLACE_COLUMNS key still sitting in `data` -- those
// aren't in the allow-list this function iterates, so they pass through
// untouched here; materializeImportChunk's own 'fill_blank' branch is
// what actually skips writing stock/batches for this mode (see its
// comment for why quantity needs a second, write-time guard and not just
// a data-shaping one here).
function applyFillBlankOnlyMode(data: Record<string, unknown>, match: Record<string, unknown> | null): void {
  if (!match) return
  for (const key of PRODUCT_REPLACE_COLUMNS) {
    if (!(key in match)) continue
    if (isBlankFieldValue(match[key])) continue
    // Existing value isn't blank -- keep it, don't let this file's value
    // land, matching applyProductDetailFieldRules' 'merge_blank_only'
    // branch above for the six fields it already covers.
    data[key] = match[key]
    const companion = MULTI_VALUE_COMPANION[key]
    if (companion) data[companion] = storedCompanion(match, key, companion)
  }
}

// Money columns come out of normalizeImportMoney as 0 whether the CSV cell
// said "0" or said nothing at all -- and unlike the detail fields above,
// none of the price/cost columns are covered by the field-rule presets. So
// in plain 'merge' mode a matched row whose cost cell was simply BLANK wrote
// that 0 over the product's real cost. Measured on the Aug-30 migration
// audit: the snapshot file's warehouse twin rows carry blank cost cells, and
// exactly 61 products (source cost present on the shop row only) had their
// cost wiped to 0 by the very next row of the same file.
//
// The rule this enforces: on a matched row, a blank money cell means "no
// value provided -- keep what the product already has", never "set to 0".
// An explicit 0 in the file still lands as 0. Every import mode calls it.
// Exported for the pure test harness.
export const PRODUCT_MONEY_FIELD_SOURCES: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ['selling_price_usd', ['selling_price_usd', 'price_usd']],
  ['selling_price_khr', ['selling_price_khr', 'price_khr']],
  // Wholesale is the only discounted tier now (migration 0111). The legacy
  // vip_price_*/special_price_* headers stay in the source list so an old
  // sheet that fills the tier under its old name still counts as "provided"
  // and is not overwritten by the existing wholesale value.
  ['wholesale_price_usd', ['wholesale_price_usd', 'vip_price_usd', 'special_price_usd']],
  ['wholesale_price_khr', ['wholesale_price_khr', 'vip_price_khr', 'special_price_khr']],
  ['cost_price_usd', ['cost_price_usd', 'purchase_price_usd', 'cost_usd']],
  ['cost_price_khr', ['cost_price_khr', 'purchase_price_khr', 'cost_khr']],
]

export function preserveExistingMoneyOnBlankCells(
  data: Record<string, unknown>,
  match: Record<string, unknown> | null,
  row: Record<string, unknown>,
): void {
  if (!match) return
  for (const [field, sources] of PRODUCT_MONEY_FIELD_SOURCES) {
    const provided = field.startsWith('cost_price_') ? parseImportCost(importCostSource(row, sources)) !== null : sources.some((key) => !isBlankCell(row[key]))
    if (provided) continue
    const existing = match[field]
    if (existing === null || existing === undefined) {
      if (field === 'cost_price_usd' || field === 'cost_price_khr') data[field] = null
      continue
    }
    data[field] = existing
  }
}

// Every other field of a matched product, in every mode: a column the file does not have, or an empty cell, says nothing.
// It never empties what the product has and never puts back the value a NEW product starts with. `sources` are the
// headers that can state the field; a field built from several cells (description) is judged by what they came to.
const PRODUCT_FIELD_SOURCES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['unit', ['unit']],
  ['low_stock_threshold', ['low_stock_threshold']],
  ['out_of_stock_threshold', ['out_of_stock_threshold']],
  ['expiry_alert_days', ['expiry_alert_days']],
  ['discount_enabled', ['discount_enabled', 'promotion_enabled', 'on_promotion']],
  ['discount_type', ['discount_type', 'discount_percent', 'discount_amount_usd', 'discount_amount_khr']],
  ['discount_percent', ['discount_percent']],
  ['discount_amount_usd', ['discount_amount_usd']],
  ['discount_amount_khr', ['discount_amount_khr']],
  ['discount_badge_color', ['discount_badge_color']],
]
const PRODUCT_DATE_COLUMNS = ['discount_starts_at', 'discount_ends_at', 'expiry_date'] as const
const PRODUCT_TEXT_FIELDS = ['sku', 'barcode', 'category', 'brand', 'supplier', 'description', 'discount_label', 'discount_starts_at', 'discount_ends_at', 'expiry_date'] as const
/**
 * A cell that repeats what the product has, as the export writes it, changes nothing: money rounded to the cent, only the first
 * category and brand, a description with its own headings, and 0 or "percent" where nothing is stored.
 */
function keepStoredValuesTheRowRepeats(data: Record<string, unknown>, match: Record<string, unknown>, row: Record<string, unknown>, isStored = true): void {
  const isCost = (field: string) => field.startsWith('cost_price_')
  for (const field of [...PRODUCT_MONEY_FIELD_SOURCES.map(([name]) => name), 'discount_percent', 'discount_amount_usd', 'discount_amount_khr']) {
    if (isCost(field) && match[field] == null) continue
    if (isStoredAmountAsShown(match[field], data[field])) data[field] = match[field] ?? null
  }
  for (const field of ['description', 'category', 'brand', 'expiry_date', 'discount_starts_at', 'discount_ends_at']) {
    const companion = MULTI_VALUE_COMPANION[field]
    if (isBlankFieldValue(match[field]) || str(row[field]) !== str(match[field]) || (companion && !isBlankCell(row[companion]))) continue
    data[field] = match[field]
    if (companion) data[companion] = storedCompanion(match, field, companion)
  }
  if (!isStored) return
  for (const [field, empty] of [['discount_enabled', 0], ['discount_type', 'percent'], ['low_stock_threshold', 0]] as const) {
    if (match[field] == null && data[field] === empty) data[field] = null
  }
}

function keepStoredFieldsOnBlankCells(data: Record<string, unknown>, match: Record<string, unknown> | null, row: Record<string, unknown>): void {
  if (!match) return
  for (const [field, sources] of PRODUCT_FIELD_SOURCES) {
    if (sources.every((key) => isBlankCell(row[key])) && match[field] != null) data[field] = match[field]
  }
  for (const field of PRODUCT_TEXT_FIELDS) {
    if (!isBlankFieldValue(data[field])) continue
    data[field] = match[field] ?? null
    const companion = MULTI_VALUE_COMPANION[field]
    if (companion) data[companion] = storedCompanion(match, field, companion)
  }
}

function importNumberRefusal({ column, value }: { column: string; value: string }): { code: string; message: string; params: Record<string, string> } {
  return {
    code: 'import_number_unreadable',
    message: `${column}: "${value}" is not a clear number from 0 up. Correct it or leave the cell empty.`,
    params: { column, value },
  }
}

function importCellRefusal(cell: { column: string; value: string; flag?: true }): { code: string; message: string; params: Record<string, string> } {
  if (!cell.flag) return importNumberRefusal(cell)
  const { column, value } = cell
  return { code: 'import_yes_no_unreadable', message: `${column}: "${value}" is not Yes or No. Correct it or leave the cell empty.`, params: { column, value } }
}

async function classifyRows(db: D1Compat, type: ImportType, rows: ParsedCsvRow[], jobId: string, policyJson?: string | null, writing = false): Promise<ImportRowResult[]> {
  if (type === 'products') return classifyProducts(db, rows, jobId, policyJson)
  if (type === 'customers' || type === 'suppliers' || type === 'delivery_contacts') {
    return classifyContacts(db, type, rows, policyJson, writing ? await confirmedEmptyFields(db, jobId, parsePolicyObject(policyJson), rows.map((row) => row._rowNumber)) : undefined)
  }
  if (type === 'inventory') return classifyInventory(db, rows, getInventoryImportAction(policyJson), { redirectTarget: importBranchRedirectTarget(policyJson) })
  if (type === 'stock_actions') {
    return classifyUnifiedStockActions(db, rows, policyJson, await readWrittenSheetRows(db, jobId, rows.map((row) => row._rowNumber)),
      (said) => findWrittenRows(db, { id: jobId, policy: parsePolicyObject(policyJson) }, said))
  }
  return classifySales(db, rows, { redirectTarget: importBranchRedirectTarget(policyJson) }, jobId)
}

// Plain-JSON-safe shape of the image match summary, for storage in
// summary_json (Maps/class instances don't survive JSON.stringify).
export type ImportImageMatchSummaryJson = {
  matchedCount: number
  unmatched: Array<{ id: number | string; originalName: string; publicPath: string }>
  overLimit: Array<{
    rowNumber: number | string
    productName: string
    limit: number
    images: Array<{ id: number | string; originalName: string; publicPath: string; score: number; kept: boolean }>
  }>
}

// Fetch + parse + decision-apply, shared by every reader of a job's CSV --
// loadAndClassify's bounded/synchronous preflight path AND the chunked
// analyze/apply engine below. Deliberately does NOT classify -- callers
// decide how much of `rows` to actually classify at once.
async function fetchDecidedRows(env: Env, jobId: string): Promise<{ rows: ParsedCsvRow[]; fileName: string; type: ImportType; policyJson: string | null } | null> {
  const csv = await fetchCsvText(env, jobId)
  if (!csv) return null
  const rows = parseCsvRows(csv.text).slice(0, MAX_SYNC_ROWS)
  const db = getDb(env)
  const job = await db.prepare(`SELECT type, policy_json FROM import_jobs WHERE id = @id`).get<{ type: ImportType; policy_json: string | null }>({ id: jobId })
  if (!job) return null
  const decisions = getDecisionMap(job.policy_json)
  const quantityEvidence = rows.reduce<QuantityEvidenceByColumn>((evidence, row) => addRowQuantityEvidence(evidence, row), {})
  const dates = importDateColumns(job.type)
  const dateEvidence = rows.reduce<DateOrderEvidence>((evidence, row) => addRowDateEvidence(evidence, row, dates), {})
  const decidedRows = rows.map((row) => settleDateRow(settleQuantityRow(applyDecision(row, decisions[String(row._rowNumber)]), quantityEvidence), dateEvidence, dates))
  return { rows: decidedRows, fileName: csv.fileName, type: job.type, policyJson: job.policy_json }
}

// Bounded, synchronous, NOT chunked -- for POST /:id/preflight only (a
// quick sanity check the frontend runs before POST /:id/start; see
// PREFLIGHT_MAX_ROWS's comment). The authoritative full-file pass is the
// chunked runImportAnalyze below. maxRows defaults to MAX_SYNC_ROWS so any
// other/future small-scale caller gets today's "classify everything"
// behavior unless it explicitly asks for a bounded sample.
export async function loadAndClassify(env: Env, jobId: string, maxRows: number = MAX_SYNC_ROWS): Promise<{ rows: ParsedCsvRow[]; results: ImportRowResult[]; fileName: string; timings: Record<string, number>; imageMatch: ImportImageMatchSummaryJson | null } | null> {
  const sw = makeStopwatch()
  const decided = await fetchDecidedRows(env, jobId)
  sw.lap('fetchAndParseMs')
  if (!decided) return null
  const rows = decided.rows.slice(0, maxRows)
  const db = getDb(env)
  const results = await classifyRows(db, decided.type, rows, jobId, decided.policyJson)
  sw.lap('classifyMs')
  const decisions = getDecisionMap(decided.policyJson)
  for (const result of results) {
    const decision = decisions[String(result.rowNumber)]
    if (decision?.action === 'skip') result.action = 'skip'
  }
  let imageMatch: ImportImageMatchSummaryJson | null = null
  if (decided.type === 'products') {
    const match = await computeImportImageMatch(db, jobId, rows, decided.policyJson)
    imageMatch = summarizeImageMatch(match)
  }
  return { rows, results, fileName: decided.fileName, timings: { ...sw.marks, rowCount: rows.length }, imageMatch }
}

function summarizeImageMatch(match: Awaited<ReturnType<typeof computeImportImageMatch>>): ImportImageMatchSummaryJson {
  const keptIds = new Set(match.matched.map((m) => `${m.productId}:${m.image.id}`))
  return {
    matchedCount: match.matched.length,
    unmatched: match.unmatched.map((img) => ({ id: img.id, originalName: img.originalName, publicPath: img.publicPath })),
    overLimit: match.overLimit.map((entry) => ({
      rowNumber: entry.productId,
      productName: entry.productName,
      limit: entry.limit,
      images: entry.all.map((m) => ({
        id: m.image.id,
        originalName: m.image.originalName,
        publicPath: m.image.publicPath,
        score: Math.round(m.score * 100) / 100,
        kept: keptIds.has(`${m.productId}:${m.image.id}`),
      })),
    })),
  }
}

// ---------------------------------------------------------------------------
// Chunk-state plumbing shared by runImportAnalyze/runImportApply -- see
// migration 0011_import_job_chunking.sql's header for the overall design.

type ImportChunkState = {
  // Populated once, on a phase run's first chunk, for job.type==='products'
  // only -- computeImportImageMatch is a full-file, cross-row computation
  // (see importImageMatch.ts's matchImagesToProducts, worst-case
  // O(images x rows) fuzzy scoring), so it's wrong to redo per-window (a
  // window doesn't see the whole file, so "too many images for this
  // product" resolution would come out different/incomplete) AND wasteful
  // to redo per-chunk even if it were window-safe. Cached here as plain
  // arrays (Maps aren't JSON-safe) and reused by every later chunk of the
  // SAME run via rehydrateImageMatchCache below.
  // Summary counts ONLY -- the per-row paths and the rename plan moved to
  // import_job_image_matches / import_job_image_renames in migration 0052.
  // Held here purely as the "already computed" flag and for the finished
  // job's summary_json; the bulk that made this column expensive is gone.
  imageMatch?: ImportImageMatchSummaryJson & { hasRenamePlan?: boolean; renameComplete?: boolean }
  summedGroups?: number // set once the rows that meet on one product and branch are summed (the last step of a products file)
  startedAtMs?: number // real wall-clock start of this whole (possibly many-invocation) phase run, for an honest summary_json.timings totalMs at the end
  // DIRECT-mode stock-action continuation (see applyStockActionsJob): the
  // apply runs as windowed CLASSIFY invocations (chunk_cursor = source-row
  // cursor) followed by windowed DISPATCH invocations. SCALARS ONLY — the
  // per-row plans live in import_job_rows, the sale-group key->index map and
  // poison marks live in import_stock_action_groups (migration 0063; putting
  // them here as collections is exactly what test-chunk-state-size-pure
  // forbids), and the idempotency that makes crash/redelivery safe lives in
  // the writers' import_stock_action_commits seals, never in this blob.
  stock?: {
    phase: 'classify' | 'dispatch' | 'finalize'
    classifyWindow?: number
    deferredRow?: number
    // next unassigned sale-group index (assigned rows are in 0063's table).
    nextGroupIndex: number
    // dispatch cursor: highest row_number whose unit has been dispatched
    // (or needed no dispatch). Rows at or below it are settled.
    dispatchAfterRow: number
    /** A counted sheet is written by date, then by row, in the order it was measured: the date part of the cursor. */
    dispatchAfterDay?: string
  }
  // NOTE: the cross-chunk in-file duplicate ledger USED to live here as
  // `productSignatures`. It moved to the import_job_row_signatures table in
  // migration 0051 -- as a state blob it was parsed and re-serialised in
  // full on every chunk, which is work proportional to (rows x chunks)
  // rather than rows. See applyCrossChunkProductDedupe for the rule itself
  // and why analyze needs it at all.
}

// Preview-only counterpart to productImportRowSignature, used solely by
// runImportAnalyze's cross-chunk dedup pass above -- NOT a replacement for
// productImportRowSignature, which runImportApply still uses as the source
// of truth once ids are real. Identical rule to productImportRowSignature
// (both delegate to productIdentitySignature), kept as a separate function
// only because analyze makes no writes and never resolves a pending new
// branch name to a real id the way apply does, so it takes a plain Record
// instead of the narrower ProductImportSignatureInput apply already has a
// real branch_id for.
// Marks any 'create' row whose product already appeared earlier in THIS file
// as an update instead, so the review screen matches what approving it will
// actually do.
//
// The ledger lives in import_job_row_signatures rather than in
// chunk_state_json (see migration 0051): as a state blob it was parsed and
// re-serialised in full on every chunk, which is work proportional to
// (rows x chunks) rather than rows. Here each chunk reads back only the
// signatures it actually asks about.
async function applyCrossChunkProductDedupe(
  db: D1Compat,
  jobId: string,
  results: ImportRowResult[],
): Promise<void> {
  const creates = results.filter((r) => r.action === 'create')
  if (!creates.length) return

  const signatureByResult = new Map<ImportRowResult, string>()
  const wanted = new Set<string>()
  for (const result of creates) {
    const signature = previewProductSignature(result.data as Record<string, unknown>)
    signatureByResult.set(result, signature)
    wanted.add(signature)
  }

  // One indexed lookup for this window's signatures, not the whole ledger.
  const seen = new Map<string, number>()
  // 100 signatures plus @job_id is 101 bound parameters -- one over D1's
  // hard limit, so the old hand-rolled chunk size failed on its FIRST
  // chunk against real D1 (better-sqlite3, which the import harness runs
  // on, allows 32k and hid it). chunkForBinding is told about @id.
  for (const slice of chunkForBinding([...wanted], 1)) {
    const { sql, params } = buildInClause('s', slice)
    const rows = await db.prepare(`
      SELECT signature, row_number FROM import_job_row_signatures
      WHERE job_id = @id AND signature IN (${sql})
    `).all<{ signature: string; row_number: number }>({ ...params, id: jobId })
    for (const row of rows) seen.set(row.signature, Number(row.row_number))
  }

  // Walk in order so the FIRST row carrying a signature wins, whether its
  // pair is in an earlier chunk (found above) or earlier in this one.
  const inserts: { signature: string; rowNumber: number }[] = []
  for (const result of creates) {
    const signature = signatureByResult.get(result)!
    const earlierRowNumber = seen.get(signature)
    if (earlierRowNumber != null) {
      result.action = 'update'
      result.message = `Merges with row #${earlierRowNumber} elsewhere in this file (same product, not yet in the database)`
      ;(result.data as Record<string, unknown>).merge_row_number = earlierRowNumber
      continue
    }
    seen.set(signature, result.rowNumber)
    inserts.push({ signature, rowNumber: result.rowNumber })
  }

  if (!inserts.length) return
  // OR IGNORE rather than a plain INSERT: a retried chunk re-processes rows
  // it already recorded, and that must be a no-op instead of an error.
  await runD1BatchInChunks(db, inserts.map((entry) => ({
    sql: `INSERT OR IGNORE INTO import_job_row_signatures (job_id, signature, row_number) VALUES (@id, @signature, @rowNumber)`,
    params: { id: jobId, signature: entry.signature, rowNumber: entry.rowNumber },
  })))
}

function previewProductSignature(d: Record<string, unknown>): string {
  // Mirrors productImportRowSignature exactly so analyze and apply agree:
  // name + barcode + cost is identity; selling/wholesale price is mergeable data.
  // A non-blank barcode + explicit lot code is the receipt-only exception:
  // later rows for that exact lot top up the first option without replacing
  // its catalog cost, while their own receipt costs remain on the batch and
  // inventory movement.
  return productImportRowSignature(d as unknown as ProductImportSignatureInput)
}

async function getChunkState(db: D1Compat, jobId: string): Promise<{ cursor: number; state: ImportChunkState }> {
  const row = await db.prepare(`SELECT chunk_cursor, chunk_state_json FROM import_jobs WHERE id = @id`).get<{ chunk_cursor: number; chunk_state_json: string | null }>({ id: jobId })
  let state: ImportChunkState = {}
  try { state = row?.chunk_state_json ? JSON.parse(row.chunk_state_json) : {} } catch { state = {} }
  return { cursor: row?.chunk_cursor ?? 0, state }
}

async function saveChunkState(db: D1Compat, jobId: string, cursor: number, state: ImportChunkState): Promise<void> {
  await db.prepare(`UPDATE import_jobs SET chunk_cursor = @cursor, chunk_state_json = @state, updated_at = CURRENT_TIMESTAMP WHERE id = @id`)
    .run({ id: jobId, cursor, state: JSON.stringify(state) })
}

// Wipes chunk state + this phase's persisted row results -- called once at
// the START of a fresh (non-continuation) phase run so an earlier
// failed/cancelled/completed attempt's leftovers never bleed into a new
// one. See runImportAnalyze/runImportApply's own "is this a fresh start"
// check for how a fresh run is detected.
async function resetChunkState(db: D1Compat, jobId: string, phase: 'analyze' | 'apply', type: ImportType): Promise<void> {
  if (type === 'stock_actions') await noteWrittenSheetRows(db, jobId)
  if (isStockAdjustImportType(type)) await noteUnfinishedSheets(db, jobId)
  await db.staging.prepare(`DELETE FROM import_job_rows WHERE job_id = @id AND phase = @phase`).run({ id: jobId, phase })
  // The cross-chunk dedupe ledger is per-RUN, not per-file: a fresh analyze
  // must not inherit the previous run's "already seen" marks, or rows would
  // be reported as merging with rows from a run that no longer exists. This
  // is what discarding chunk_state_json used to do implicitly.
  await db.prepare(`DELETE FROM import_job_row_signatures WHERE job_id = @id`).run({ id: jobId })
  await saveChunkState(db, jobId, 0, { startedAtMs: Date.now() })
}

// Decides whether a queue message landing in runImportAnalyze/runImportApply
// is a genuinely NEW run (reset chunk_cursor to 0 and wipe leftovers) or a
// CONTINUATION that must resume from wherever chunk_cursor already is.
//
// Exported (previously this was an inline `status !== 'analyzing'` check in
// each function) because getting it wrong silently destroyed real progress
// on large imports -- this deserves its own name and its own test, not to
// be buried as a one-liner.
//
// The only three statuses a queue message can actually observe here:
//   'queued'              -- a fresh POST /:id/start or /:id/retry (both set
//                             status='queued' before sending the message,
//                             see routes/importJobs.ts) => genuinely new run.
//   'analyzing'/'applying' -- this message is the phase's own
//                             self-continuation (see the
//                             `env.IMPORT_QUEUE.send` at the end of each
//                             chunk below) => resume.
//   'failed'               -- looks terminal, but can ALSO mean: THIS same
//                             message already ran once, threw, markJobFailed
//                             eagerly flipped status to 'failed' before the
//                             re-throw (see queue.ts's catch + markJobFailed
//                             below), and Cloudflare's own message.retry()
//                             is now redelivering that SAME message to cover
//                             a transient D1/R2 error -- not a new run. A
//                             genuine user-triggered retry can never reach
//                             this function with status='failed': it always
//                             goes through routes/importJobs.ts's
//                             /:id/retry, which sets status back to 'queued'
//                             FIRST, so that case is already covered above.
//
// This was the actual root cause of large imports (more chunks = more
// chances to hit one transient blip) appearing to hang or run far longer
// than their row count alone would predict: treating 'failed' as a fresh
// start here made resetChunkState wipe chunk_cursor back to 0 and delete
// every already-classified/applied row on the FIRST transient hiccup,
// silently restarting the whole phase from scratch instead of resuming --
// repeatedly, if the underlying transient condition (e.g. load-related D1
// latency) kept recurring. A 5,000-row import (~34 chunks/phase) rarely hit
// this more than once or twice before finishing anyway; an 11,000-row
// import (~74 chunks/phase) had roughly double the exposure per phase, so
// the same per-chunk hiccup rate translated into a much worse chance of
// never converging at all.
export function isFreshImportRun(status: string, phaseActiveStatus: 'analyzing' | 'applying'): boolean {
  return status !== phaseActiveStatus && status !== 'failed'
}

// Computes computeImportImageMatch ONCE (over the full, decision-applied
// row set) and caches the parts a chunked classify/apply run actually
// needs. Call only when state.imageMatch is still empty -- see call sites.
async function computeAndCacheImageMatch(
  db: D1Compat,
  jobId: string,
  allRows: ParsedCsvRow[],
  policyJson: string | null,
  cursor: number,
  state: ImportChunkState,
): Promise<NonNullable<ImportChunkState['imageMatch']>> {
  const match = await computeImportImageMatch(db, jobId, allRows, policyJson)

  // Replace rather than merge: a re-run can legitimately match different
  // rows (the operator changed a decision, or re-uploaded images), and a
  // leftover row from the previous attempt would silently attach the wrong
  // photo to a product.
  await db.prepare(`DELETE FROM import_job_image_matches WHERE job_id = @id`).run({ id: jobId })
  await db.prepare(`DELETE FROM import_job_image_renames WHERE job_id = @id`).run({ id: jobId })

  const rowStatements = [...match.rowImagePaths.entries()].map(([rowNumber, imagePath]) => ({
    sql: `INSERT OR REPLACE INTO import_job_image_matches (job_id, row_number, image_path) VALUES (@id, @rowNumber, @imagePath)`,
    params: { id: jobId, rowNumber, imagePath },
  }))
  if (rowStatements.length) await runD1BatchInChunks(db, rowStatements)

  const renameStatements = [...match.renamePlan.entries()].map(([fileId, newName]) => ({
    sql: `INSERT OR REPLACE INTO import_job_image_renames (job_id, file_id, new_name) VALUES (@id, @fileId, @newName)`,
    params: { id: jobId, fileId: String(fileId), newName },
  }))
  if (renameStatements.length) await runD1BatchInChunks(db, renameStatements)

  const cached = { ...summarizeImageMatch(match), hasRenamePlan: renameStatements.length > 0 }
  state.imageMatch = cached
  await saveChunkState(db, jobId, cursor, state)
  return cached
}

// ---------------------------------------------------------------------------
// Single-writer lease
// ---------------------------------------------------------------------------
// Cloudflare Queues is at-least-once: the same message can arrive twice, and
// a retry can overlap the invocation it retries. Without a lease, two
// invocations of the SAME job read the same chunk_cursor, classify the same
// ~150 rows, both see "no existing product matches" for every create, and
// both INSERT -- duplicate products that nothing later reconciles, because
// each looks like a legitimately distinct row. On the sales path the same
// overlap writes a receipt twice.
//
// Two DIFFERENT jobs never contend here: every table this engine writes
// during a run is keyed by job_id. This is specifically about one job being
// processed twice at once.
//
// The lease EXPIRES rather than being a status flag. An invocation that dies
// mid-chunk (CPU limit, isolate eviction) cannot release anything, and a
// sticky flag would wedge the job forever with no way back from inside the
// app. The worst case here is that the job waits out the remainder.
const IMPORT_LEASE_MS = 60_000

/**
 * Claims the job for this invocation, or returns null if another one holds
 * it. Atomic: the WHERE clause is what decides, so two racing invocations
 * cannot both see a free lease -- D1 reports how many rows the UPDATE
 * actually changed, and only one of them gets 1.
 *
 * A stock sheet that stopped does not go on once another sheet was confirmed
 * (stockSheetWritten.ts otherSheetWriting): it knows nothing of the rows that
 * one writes. Retry reads it again and leaves them out.
 */
async function acquireImportLease(db: D1Compat, jobId: string, status: string, activeStatus: 'analyzing' | 'applying'): Promise<string | null> {
  const token = crypto.randomUUID()
  const now = new Date()
  const result = await db.prepare(`
    UPDATE import_jobs
    SET lease_token = @token, lease_expires_at = @expires, updated_at = CURRENT_TIMESTAMP
    WHERE id = @id
      AND status = @status
      AND (status IN ('queued', 'failed', 'cancelling') OR status = @activeStatus
        OR (@activeStatus = 'applying' AND status = 'approved'))
      AND (lease_expires_at IS NULL OR lease_expires_at < @now)
      AND (@activeStatus <> 'applying' OR type <> 'stock_actions' OR NOT EXISTS (
        SELECT 1 FROM import_jobs later WHERE later.type = 'stock_actions' AND later.id <> import_jobs.id
          AND json_extract(later.policy_json, '$.apply_authorized_at') > json_extract(import_jobs.policy_json, '$.apply_authorized_at')))
  `).run({
    id: jobId,
    status,
    activeStatus,
    token,
    now: now.toISOString(),
    expires: new Date(now.getTime() + IMPORT_LEASE_MS).toISOString(),
  })
  return Number(result.changes ?? 0) > 0 ? token : null
}

/**
 * Releases the lease so the next continuation can start immediately rather
 * than waiting out the full expiry.
 *
 * Guarded on the token: an invocation whose lease already expired and was
 * taken by someone else must NOT clear the new holder's lease on its way
 * out, or it would hand a third invocation a job that is actively running.
 */
async function releaseImportLease(db: D1Compat, jobId: string, token: string): Promise<void> {
  await db.prepare(`
    UPDATE import_jobs SET lease_token = NULL, lease_expires_at = NULL
    WHERE id = @id AND lease_token = @token
  `).run({ id: jobId, token })
}

// SQL form of partitionSalesGroups' key, kept beside it deliberately: if the
// two ever disagree, a sales import silently splits one receipt across two
// chunks or merges two receipts into one order. Mirrors the JS rule exactly
// -- trimmed receipt_number, else trimmed order_reference, else the compact
// template's inherited key sealed during materialization, else a per-row
// key (only possible before any invoice header has appeared).
const SALES_GROUP_KEY_SQL = `COALESCE(
  NULLIF(TRIM(COALESCE(json_extract(data_json, '$.receipt_number'), '')), ''),
  NULLIF(TRIM(COALESCE(json_extract(data_json, '$.order_reference'), '')), ''),
  NULLIF(TRIM(COALESCE(json_extract(data_json, '$._sales_group_key'), '')), ''),
  '__row_' || row_number
)`

/**
 * How many order groups a sales job has.
 *
 * The chunk cursor for a sales import counts GROUPS, not rows -- a receipt's
 * line items must be classified together or the order is split across two
 * invocations and written twice.
 */
async function countSalesGroups(db: D1Compat, jobId: string): Promise<number> {
  const row = await db.staging.prepare(`
    SELECT COUNT(*) AS n FROM (
      SELECT ${SALES_GROUP_KEY_SQL} AS group_key
      FROM import_job_source_rows WHERE job_id = @id
      GROUP BY group_key
    )
  `).get<{ n: number }>({ id: jobId })
  return Number(row?.n || 0)
}

/**
 * One window of sales groups, as [groupKey, rows] in stable order.
 *
 * Replaces reading EVERY row of the file and re-partitioning it on every
 * chunk. For an 8,700-row file that was ~58 full reads and ~58 full
 * re-partitions per phase, each one JSON.parsing every row, inside a 10ms
 * budget -- the same shape as the two chunk-state costs already removed,
 * and the last one left on the import path.
 *
 * Ordering is by the group's FIRST appearance in the file, which is what
 * partitionSalesGroups produced (Map preserves insertion order) and what the
 * cursor's meaning depends on: window N must be the same set of groups on a
 * retry as it was on the first attempt.
 */
async function readSalesGroupWindow(
  db: D1Compat,
  jobId: string,
  decisions: Record<string, RowDecision>,
  cursor: number,
  limit: number,
): Promise<Array<[string, ParsedCsvRow[]]>> {
  const keyRows = await db.staging.prepare(`
    SELECT ${SALES_GROUP_KEY_SQL} AS group_key, MIN(sequence) AS first_seq
    FROM import_job_source_rows WHERE job_id = @id
    GROUP BY group_key
    ORDER BY first_seq ASC
    LIMIT @limit OFFSET @cursor
  `).all<{ group_key: string; first_seq: number }>({ id: jobId, limit, cursor })
  if (!keyRows.length) return []

  // `limit` is the caller's per-tier rowsPerImportChunk (600 paid / 150
  // free -- see lib/planTier.ts), so this list is always over
  // D1's 100-parameter ceiling on its own -- chunked, with @id reserved.
  const dataRows: Array<{ group_key: string; data_json: string }> = []
  for (const slice of chunkForBinding(keyRows.map((row) => row.group_key), 1)) {
    const { sql, params } = buildInClause('k', slice)
    const chunkRows = await db.staging.prepare(`
      SELECT ${SALES_GROUP_KEY_SQL} AS group_key, data_json
      FROM import_job_source_rows
      WHERE job_id = @id AND ${SALES_GROUP_KEY_SQL} IN (${sql})
      ORDER BY sequence ASC
    `).all<{ group_key: string; data_json: string }>({ ...params, id: jobId })
    dataRows.push(...chunkRows)
  }

  // Seed in key order first so a group with no rows cannot reorder the
  // window, then fill -- rows arrive in sequence order, so line items keep
  // their original order within each receipt.
  const grouped = new Map<string, ParsedCsvRow[]>()
  for (const key of keyRows) grouped.set(String(key.group_key), [])
  const parsedRows = await settleMaterializedCells(db, jobId, dataRows.map((row) => {
    const parsed = JSON.parse(row.data_json) as ParsedCsvRow
    return applyDecision(parsed, decisions[String(parsed._rowNumber)])
  }))
  parsedRows.forEach((parsed, index) => { grouped.get(String(dataRows[index].group_key))?.push(parsed) })
  return [...grouped.entries()]
}

// Image paths for just the rows in THIS window.
//
// The whole point of migration 0052: loading all 10,000 matched rows to use
// 150 of them was the cost. Returns undefined when the job has no image
// match at all, which is what classifyProducts already expects for a
// CSV-only import.
async function readRowImagePaths(
  db: D1Compat,
  jobId: string,
  rows: ParsedCsvRow[],
): Promise<Map<number, string> | undefined> {
  const rowNumbers = rows.map((row) => Number(row._rowNumber)).filter((n) => Number.isFinite(n))
  if (!rowNumbers.length) return undefined
  const found = new Map<number, string>()
  // Was 200 per chunk -- twice D1's whole per-statement parameter budget.
  for (const slice of chunkForBinding(rowNumbers, 1)) {
    const { sql, params } = buildInClause('r', slice)
    const matched = await db.prepare(`
      SELECT row_number, image_path FROM import_job_image_matches
      WHERE job_id = @id AND row_number IN (${sql})
    `).all<{ row_number: number; image_path: string }>({ ...params, id: jobId })
    for (const row of matched) found.set(Number(row.row_number), String(row.image_path))
  }
  return found
}

/** The full rename plan. Read once per apply run, on its first chunk. */
async function readImageRenamePlan(db: D1Compat, jobId: string): Promise<Array<[string, string]>> {
  const rows = await db
    .prepare(`SELECT file_id, new_name FROM import_job_image_renames WHERE job_id = @id`)
    .all<{ file_id: string; new_name: string }>({ id: jobId })
  return rows.map((row) => [String(row.file_id), String(row.new_name)])
}

// Persists this chunk's classification results so GET /:id/review (a
// plain SELECT, see importJobs.ts) doesn't need to reclassify the whole
// file on every paginated request, and so a later chunk/finalize step can
// derive aggregate counts with a cheap SQL GROUP BY instead of an
// in-memory accumulator that would need to survive across invocations.
async function persistChunkResults(db: D1Compat, jobId: string, phase: 'analyze' | 'apply', results: ImportRowResult[], groupIndexByRowNumber?: Map<number, number>): Promise<void> {
  if (!results.length) return
  const statements = results.map((r) => ({
    sql: `INSERT OR REPLACE INTO import_job_rows (job_id, phase, row_number, group_index, action, identifier, result_json) VALUES (@job_id, @phase, @row_number, @group_index, @action, @identifier, @result_json)`,
    params: {
      job_id: jobId,
      phase,
      row_number: r.rowNumber,
      group_index: groupIndexByRowNumber?.get(r.rowNumber) ?? null,
      action: r.action,
      identifier: r.identifier,
      result_json: JSON.stringify(r),
    },
  }))
  // db.staging: import_job_rows lives in the import-staging DB (see
  // lib/db.ts). Staging-only batch -- the per-row analyze/apply result log.
  await runD1BatchInChunks(db.staging, statements)
}

// ---------------------------------------------------------------------------
// ANALYZE: preview only, writes summary/error counts, no data-table writes.

// import_job_errors.code of the rows routes/importJobs.ts writes for files a
// person gave the job that were NOT imported -- a ZIP entry that is HEIC,
// BMP, a video or not an image, one that failed to extract, one over the
// per-upload limit (S-uploads2b). They describe the uploads, not the CSV,
// and the uploads happen BEFORE /start: a fresh analyze wiping every error
// row would erase the only report of them, so it keeps these.
export const IMPORT_FILE_SKIPPED_ERROR_CODE = 'import_file_skipped'

// Chunked + resumable (see migration 0011's header and ROWS_PER_IMPORT_CHUNK's
// comment). One call = one small window's worth of work: ensure the file is
// materialized (see ensureSourceRowsMaterialized -- a no-op after the first
// few chunks of a run), classify just this window, persist its results,
// then either re-enqueue a continuation message for the next window or, on
// the last window, write the final summary_json and flip the job to
// awaiting_review. queue.ts acks the CURRENT message after this returns
// either way -- the continuation is a separate, fresh message, not a retry
// of this one.
export async function runImportAnalyze(env: Env, jobId: string, queueLatencyMs?: number, attempt?: number): Promise<void> {
  const db = await getImportFencedDb(env)
  // Per-request shadow of the module-level ceilings. The exported constants
  // keep their Paid values, so every existing reader and test is unaffected;
  // THIS is what the running code uses, so a Free deployment actually gets
  // the Free-sized numbers instead of throwing partway through a chunk.
  // See lib/planTier.ts.
  const limits = getPlanLimits(env)
  // ...narrowed further on a redelivery: see chunkRowsForAttempt.
  const chunkRows = chunkRowsForAttempt(limits.rowsPerImportChunk, attempt)
  const sw = makeStopwatch()
  const jobRow = await db.prepare(`SELECT type, status, cancel_requested FROM import_jobs WHERE id = @id`).get<{ type: ImportType; status: string; cancel_requested: number }>({ id: jobId })
  if (!jobRow) throw new Error('Import job not found')
  // See isFreshImportRun's comment for the full "why", including the
  // 'failed' case -- Cloudflare's own message.retry() re-delivery of a
  // chunk that crashed before finishing lands here with status='failed'
  // (markJobFailed already ran), not 'analyzing', so it must be checked for
  // explicitly rather than assumed to still look like a continuation.
  const isFreshStart = isFreshImportRun(jobRow.status, 'analyzing')

  // Claim the job before touching a chunk. If another invocation holds it --
  // an at-least-once redelivery, or a retry overlapping the run it retries --
  // return without processing. Deliberately NOT an error: the holder is
  // making progress, so this message has nothing left to do and must ack
  // rather than retry, or it would spin against a healthy run.
  const leaseToken = await acquireImportLease(db, jobId, jobRow.status, 'analyzing')
  if (!leaseToken) {
    console.log('[import] skipping changed, wrong-phase or already claimed delivery', jobId)
    return
  }

  try {
    if (jobRow.status !== 'analyzing') {
      // Reclaim 'analyzing' status on every entry that isn't already an
      // in-progress continuation -- covers a genuine fresh start (status
      // was 'queued') AND a resume after a transient-error retry (status
      // was 'failed'), so the row never sits showing stale 'failed' while
      // this phase is actually still working.
      await db.prepare(`UPDATE import_jobs SET status = 'analyzing', phase = 'analyzing', updated_at = CURRENT_TIMESTAMP WHERE id = @id`).run({ id: jobId })
    }
    if (isFreshStart) {
      // A fresh run replaces the previous run's ROW errors; the report of
      // skipped upload files (IMPORT_FILE_SKIPPED_ERROR_CODE) stays.
      await db.prepare(`DELETE FROM import_job_errors WHERE job_id = @id AND COALESCE(code, '') <> @skippedFileCode`).run({ id: jobId, skippedFileCode: IMPORT_FILE_SKIPPED_ERROR_CODE })
      await resetChunkState(db, jobId, 'analyze', jobRow.type)
    }
    if (jobRow.cancel_requested) {
      await db.prepare(`UPDATE import_jobs SET status = 'cancelled', phase = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = @id`).run({ id: jobId })
      // S-uploads: a cancelled job's temporary import file goes now.
      await purgeImportIncomingFiles(env, db, jobId)
      return
    }

    const stillMaterializing = await ensureSourceRowsMaterialized(env, db, jobId, 'analyze')
    if (stillMaterializing) {
      sw.lap('materializeChunkMs')
      console.log('[import-timing] analyze materialize chunk', jobId, sw.marks)
      return
    }

    const meta = await fetchMaterializedMeta(db, jobId)
    sw.lap('fetchAndParseMs') // now a couple of narrow SELECTs, not a full re-parse -- see ensureSourceRowsMaterialized above
    if (!meta) throw new Error('No CSV file uploaded for this job')
    // Mode-aware row ceiling (Part 388 fix, caught by the full-migration
    // simulation): DIRECT mode's M4 continuation engine handles up to
    // STOCK_ACTION_DIRECT_MAX_ROWS across windowed invocations -- the
    // apply path has said so since M4, but THIS analyze gate still applied
    // the single-pass 480 cap to every stock job, so the 21k-row history
    // file was rejected at upload before the continuation engine ever got
    // a chance. RECONCILE keeps the strict cap (its delta math needs one
    // live-stock snapshot -- see applyStockActionsJob's own guard).
    const stockActionRowCap = meta.type === 'stock_actions'
      ? (getUnifiedStockMode(meta.policyJson) === 'direct' ? STOCK_ACTION_DIRECT_MAX_ROWS : limits.stockActionMaxRows)
      : Infinity
    if (meta.type === 'stock_actions' && meta.totalRows > stockActionRowCap) {
      // Same code + suffix as the apply-side refusals (applyStockActionsJob),
      // so the UI translates it. The direct-mode cap is data-bound, not a
      // tier limit, and keeps a plain message.
      const tierCap = stockActionRowCap === limits.stockActionMaxRows
      throw fileRefusal(Object.assign(
        new Error(`This stock import has ${meta.totalRows} rows; split it into files of at most ${stockActionRowCap} rows before importing.${tierCap ? freePlanRefusalSuffix(env) : ''}`),
        tierCap ? { code: 'stock_import_over_tier_cap' } : {},
      ))
    }
    const { cursor, state } = await getChunkState(db, jobId)
    const decisions = getDecisionMap(meta.policyJson)

    const isSales = meta.type === 'sales'
    // Only THIS window's groups, read by SQL. Previously every chunk read the
    // whole file back and re-partitioned it, which is work proportional to
    // (rows x chunks) rather than rows -- the last remaining cost of that
    // shape on the import path.
    const totalUnits = isSales ? await countSalesGroups(db, jobId) : meta.totalRows
    const windowEntries = isSales
      ? await readSalesGroupWindow(db, jobId, decisions, cursor, chunkRows)
      : null

    let imageMatchCache = state.imageMatch
    if (meta.type === 'products' && !imageMatchCache && shouldWireImages(meta.policyJson)) {
      const allRows = await readAllMaterializedRows(db, jobId, decisions)
      imageMatchCache = await computeAndCacheImageMatch(db, jobId, allRows, meta.policyJson, cursor, state)
    }

    const windowRows = windowEntries
      ? windowEntries.flatMap(([, rows]) => rows)
      // A counted sheet is read in one piece, as it is applied: its rows about one product follow each other.
      : await readMaterializedWindow(db, jobId, cursor, meta.type === 'stock_actions' && getUnifiedStockMode(meta.policyJson) === 'reconcile' ? meta.totalRows : chunkRows, decisions, meta.type)
    const groupIndexByRowNumber = windowEntries
      ? new Map(windowEntries.flatMap(([, rows], i) => rows.map((r) => [r._rowNumber, cursor + i] as const)))
      : undefined

    const rowImagePaths = imageMatchCache ? await readRowImagePaths(db, jobId, windowRows) : undefined
    const results = meta.type === 'products'
      ? await classifyProducts(db, windowRows, jobId, meta.policyJson, rowImagePaths)
      : await classifyRows(db, meta.type, windowRows, jobId, meta.policyJson)
    sw.lap('classifyChunkMs')

    // Cross-chunk in-file duplicate detection for products -- see
    // applyCrossChunkProductDedupe's comment for the full "why".
    // Only rows classifyProducts couldn't match to anything already in the
    // database ('create') are candidates; a row that already matched a
    // real existing product is a genuine update, unrelated to this.
    if (meta.type === 'products') {
      await applyCrossChunkProductDedupe(db, jobId, results)
    }
    if (meta.type === 'products' || meta.type === 'inventory') await leaveOutWrittenRows(db, { id: jobId, type: meta.type, policy: parsePolicyObject(meta.policyJson) }, results, PRODUCT_IMPORT_HISTORY_COLUMNS)

    for (const result of results) {
      const decision = decisions[String(result.rowNumber)]
      if (decision?.action === 'skip') result.action = 'skip'
    }

    const errorInserts = results
      .filter((r) => r.action === 'error')
      .map((r) => ({
        sql: `INSERT INTO import_job_errors (job_id, row_number, file_name, code, message, raw_json) VALUES (@job_id, @row_number, @file_name, @code, @message, @raw_json)`,
        params: { job_id: jobId, row_number: r.rowNumber, file_name: meta.fileName, code: 'validation_error', message: r.message || 'Row failed validation', raw_json: JSON.stringify(r.data || {}) },
      }))
    if (errorInserts.length) await runD1BatchInChunks(db, errorInserts)
    await persistChunkResults(db, jobId, 'analyze', results, groupIndexByRowNumber)

    const nextCursor = cursor + (windowEntries ? windowEntries.length : windowRows.length)

    if (nextCursor < totalUnits) {
      // More to do: checkpoint progress and hand off to a fresh invocation
      // (fresh 10ms CPU budget) rather than looping further in this one.
      // total_rows/processed_rows count GROUPS for sales imports (matching
      // this function's pre-chunking behavior, where `results.length` was
      // already one entry per order, not per CSV line) and raw rows for
      // every other type -- totalUnits/nextCursor already use whichever
      // unit is right for this job's type, see their definitions above.
      await saveChunkState(db, jobId, nextCursor, state)
      await db.prepare(`UPDATE import_jobs SET total_rows = @total, processed_rows = @processed, updated_at = CURRENT_TIMESTAMP WHERE id = @id`)
        .run({ id: jobId, total: totalUnits, processed: nextCursor })
      console.log('[import-timing] analyze chunk', jobId, { cursor, nextCursor, totalUnits, ...sw.marks })
      await dispatchImportWork(env, { jobId, kind: 'analyze' })
      return
    }

    // Last chunk: aggregate the persisted per-row results into the final
    // summary instead of an in-memory accumulator (which couldn't have
    // survived across the many invocations this run may have taken).
    if (meta.type === 'stock_actions') {
      await sealUnifiedStockAnalyzeConflicts(db, jobId)
      await refuseLongSales(db, jobId, meta.fileName, limits.rowsPerImportChunk)
      sw.lap('sealStockActionConflictsMs')
    }
    if (meta.type === 'inventory' && cursor > 0 && getInventoryImportAction(meta.policyJson) === 'set') await refuseLateCounts(db, jobId, meta.fileName)
    const counts = await db.staging.prepare(`SELECT action, COUNT(*) AS n FROM import_job_rows WHERE job_id = @id AND phase = 'analyze' GROUP BY action`)
      .all<{ action: RowAction; n: number }>({ id: jobId })
    const byAction: Record<RowAction, number> = { create: 0, update: 0, skip: 0, error: 0 }
    for (const row of counts) byAction[row.action] = row.n
    const total = totalUnits

    // Non-blocking, per-row notices (barcode-reused-by-a-different-product,
    // negative-stock-reset-to-0 -- see classifyProducts) live in
    // ImportRowResult.message on otherwise-normal create/update rows, not
    // as their own action -- they don't stop the row from importing, they
    // just deserve operator attention. `warning_count` (schema since
    // 0001_init.sql) previously just mirrored the error count, which meant
    // it never actually reported anything beyond what `failed_rows`
    // already did; this is the real count so the tracker widget can show
    // it distinctly from hard errors.
    const warnedRow = await db.staging.prepare(
      `SELECT COUNT(*) AS n FROM import_job_rows WHERE job_id = @id AND phase = 'analyze' AND action != 'error' AND json_extract(result_json, '$.message') IS NOT NULL`,
    ).get<{ n: number }>({ id: jobId })
    const warned = warnedRow?.n || 0
    const stockActionConfirmationRows = meta.type === 'stock_actions'
      ? await countUnifiedStockConfirmationRows(db, jobId)
      : 0

    // File-structure warnings (Part 316): NOT per-row -- these describe the
    // header row itself, so they don't fit ImportRowWarning's per-row shape
    // and don't affect byAction/warned above. Read back from the already-
    // persisted materialize state rather than recomputed here, since that's
    // the one place that saw the raw header row and (for blank columns)
    // every data row as materialization streamed through them. Only a
    // blank-header column CONFIRMED to have data is included -- see
    // blankHeaderColumnsWithData's own comment.
    const { state: materializeState } = await getMaterializeState(db, jobId)
    const headerWarnings = {
      blankHeaderColumns: materializeState.blankHeaderColumnsWithData || [],
      duplicateHeaderKeys: materializeState.duplicateHeaderKeys || [],
    }

    const isContactFile = ['customers', 'suppliers', 'delivery_contacts'].includes(meta.type)
    const emptied = isContactFile ? await contactValuesToEmpty(db, jobId, {}) : null
    const unusedDates = isContactFile
      ? await db.staging.prepare(`SELECT COUNT(*) AS n FROM import_job_rows WHERE job_id = @id AND phase = 'analyze' AND action != 'error' AND instr(result_json, '"${CONTACT_DATE_NOT_USED}"')`).get<{ n: number }>({ id: jobId })
      : null

    const summary = {
      created: byAction.create, updated: byAction.update, skipped: byAction.skip, errored: byAction.error, warned, total,
      ...(emptied ? { emptied_values: emptied.values } : {}),
      ...(unusedDates?.n ? { unused_dates: unusedDates.n } : {}),
      analyzed_rows: total,
      // Which reading of a file these rows come from (lib/importStockPlan.ts importAnalysisIsOld).
      analysis_rules: 2,
      ...(meta.type === 'stock_actions' ? {
        requires_stock_action_confirmation: stockActionConfirmationRows > 0,
        stock_action_confirmation_rows: stockActionConfirmationRows,
      } : {}),
      imageMatch: imageMatchCache
        ? { matchedCount: imageMatchCache.matchedCount, unmatched: imageMatchCache.unmatched, overLimit: imageMatchCache.overLimit }
        : null,
      // Omitted entirely (not just empty arrays) when there's nothing to
      // report, so existing summary_json consumers that don't know this
      // field yet see no shape change on the common case of a clean file.
      ...(headerWarnings.blankHeaderColumns.length || headerWarnings.duplicateHeaderKeys.length ? { headerWarnings } : {}),
      timings: {
        analyze: {
          totalMs: Date.now() - (state.startedAtMs ?? Date.now()),
          lastChunkMs: sw.marks,
          queueLatencyMs: queueLatencyMs ?? null,
        },
      },
    }
    await db.prepare(`
      UPDATE import_jobs SET
        status = 'awaiting_review', phase = 'awaiting_review',
        total_rows = @total, processed_rows = 0, failed_rows = @errored,
        warning_count = @warned, summary_json = @summary, updated_at = CURRENT_TIMESTAMP
      WHERE id = @id
    `).run({ id: jobId, total, errored: byAction.error, warned, summary: JSON.stringify(summary) })
    console.log('[import-timing] analyze done', jobId, summary.timings.analyze)
  } catch (error) {
    if (error instanceof StockTransactionUnavailableError || error instanceof StockTransactionOutcomeUnknownError || isImportMaintenanceFenceError(error) || (error as { code?: unknown } | null)?.code === 'outcome_unknown') throw error
    await markJobFailed(db, jobId, (error as Error).message || 'Analyze failed')
    throw error
  } finally {
    // Released on EVERY exit, including the failure path. A failed chunk is
    // retried by the queue, and that retry must be able to claim the job
    // rather than waiting out a 60s lease held by an invocation that is
    // already gone. Token-guarded inside, so an invocation whose lease had
    // already expired and been taken cannot clear the new holder's.
    await releaseImportLease(db, jobId, leaseToken).catch((error) => {
      if (!isImportMaintenanceFenceError(error)) throw error
    })
  }
}

// ---------------------------------------------------------------------------
// APPLY: writes to the real data tables. Runs analyze's classification
// again (decisions may have changed since the last analyze) then commits
// every create/update row not marked skip/error, per-type, using batched
// atomic writes (see lib/db.ts's D1Compat.batch comment on what "atomic"
// covers here: each table's batch is one transaction; the products batch
// and the inventory-movement batch are still two separate transactions,
// matching the original's own per-row-group commit shape rather than one
// giant single-table lock across types).

// CUTOVER-LR (owner ruling 6 Oct 2026): a row whose branch cell addressed a RETIRED branch ("shop" after the
// consolidation) carries the retired id, and -- until the operator confirms a landing branch -- a pending flag
// every writer refuses. Never set while every branch is active, so a row's data is then exactly what it was.
function markImportBranchRedirect(data: Record<string, unknown>, resolution: ImportBranchResolution | null | undefined): void {
  if (resolution?.addressedBranchId == null) return
  data.branch_redirect_addressed_id = resolution.addressedBranchId
  if (resolution.redirectPending) data.branch_redirect_pending = 1
}

export type ImportBranchRedirectGate =
  | { refusal: { error: string; code: string; redirect?: BranchRedirectDetail } }
  | { target: number | null; addressedBranchId: number | null }

const BRANCH_IMPORT_TYPES = new Set(['products', 'inventory', 'sales', 'stock_actions'])

/**
 * The operator's confirmation point for an import job (CUTOVER-LR): POST /:id/approve, and /:id/retry when it
 * re-applies. Analysis is a preview and writes no business row, so this is the first request that would move
 * anything. When the reviewed rows address a disabled branch -- a sheet's "shop" after the consolidation, or a
 * row analysed before the cutover whose branch has since been disabled -- the request must name the active branch
 * they go to (X-Branch-Redirect). Without it, or with a branch that cannot take them, the answer is the 409 refusal
 * and nothing is queued. Several disabled branches in one job: the detail names the lowest id and the one confirmed
 * target applies to all of them (each is checked against it). While every branch is active this reads the
 * directory once and answers { target: null } without looking at the requested target.
 */
export async function importBranchRedirectGate(db: D1Compat, job: { id: string; type: string }, requestedTarget: number | null): Promise<ImportBranchRedirectGate> {
  const none = { target: null, addressedBranchId: null }
  if (!BRANCH_IMPORT_TYPES.has(String(job.type || ''))) return none
  const directory = await readBranchDirectory(db)
  const retired = new Set(directory.filter((row) => Number(row.is_active ?? 1) !== 1).map((row) => Number(row.id)))
  if (!retired.size) return none
  // Every branch the reviewed, actionable rows name: the branch a row resolved to and, for a redirected row, the
  // retired branch it addressed. Staging only (import_job_rows), one DISTINCT read.
  const referenced = job.type === 'stock_actions'
    ? await db.staging.prepare(`SELECT DISTINCT CAST(json_extract(ref.value, '$.branchId') AS INTEGER) AS branch_id,
          CAST(json_extract(ref.value, '$.addressedBranchId') AS INTEGER) AS addressed_id
        FROM import_job_rows row, json_each(row.result_json, '$.data.branchRefs') ref
        WHERE row.job_id = @id AND row.phase = 'analyze' AND row.action IN ('create', 'update')`)
      .all<{ branch_id: number | null; addressed_id: number | null }>({ id: job.id })
    : await db.staging.prepare(`SELECT DISTINCT CAST(json_extract(result_json, '$.data.branch_id') AS INTEGER) AS branch_id,
          CAST(json_extract(result_json, '$.data.branch_redirect_addressed_id') AS INTEGER) AS addressed_id
        FROM import_job_rows
        WHERE job_id = @id AND phase = 'analyze' AND action IN ('create', 'update')`)
      .all<{ branch_id: number | null; addressed_id: number | null }>({ id: job.id })
  const addressed = [...new Set(referenced.flatMap((row) => [Number(row.addressed_id), Number(row.branch_id)]).filter((id) => retired.has(id)))]
    .sort((a, b) => a - b)
  if (!addressed.length) return none
  const sells = job.type === 'sales'
  try {
    for (const id of addressed) {
      const effect = resolveBranchEffect(directory, id, { target: requestedTarget, sells })
      // Stock imports land only on a canonical stock branch (shop / warehouse role).
      const landing = directory.find((row) => Number(row.id) === effect.effectBranchId)
      if (!landing || branchRole(landing) === 'other') {
        const detail = branchRedirectDetail(directory, id, { sells, requestedTargetId: requestedTarget })
        if (detail) throw new BranchRedirectTargetInvalidError(detail)
      }
    }
  } catch (error) {
    const refusal = branchEffectRefusal(error)
    if (refusal) return { refusal }
    throw error
  }
  return { target: requestedTarget, addressedBranchId: addressed[0] }
}

const MOVEMENT_INSERT_HEAD = /^(\s*INSERT\s+INTO\s+inventory_movements\s*\()([^()]*)(\)\s*(?:VALUES\s*\(|SELECT\s))/i

/**
 * A row redirected from a disabled branch: every inventory_movements INSERT in its write group also records the
 * branch the sheet addressed (addressed_branch_name, the kernel's provenance column). The column and its value lead
 * the lists; a movement INSERT of any other shape throws, so no redirected movement is written without its label.
 * Any other row's group is returned as it is (always, while every branch is active).
 */
function labelAddressedMovements<T extends { sql: string; params: Record<string, unknown> }>(group: T[], data: Record<string, unknown>): T[] {
  if (data.branch_redirect_addressed_id == null) return group
  const label = String(data.branch_addressed_name ?? '').trim() || null
  return group.map((statement) => {
    if (!/^\s*INSERT\s+INTO\s+inventory_movements\b/i.test(statement.sql)) return statement
    if (!MOVEMENT_INSERT_HEAD.test(statement.sql) || /\baddressed_branch_name\b/i.test(statement.sql)) {
      throw new Error('A redirected stock movement must name the branch it was addressed to')
    }
    return {
      ...statement,
      sql: statement.sql.replace(MOVEMENT_INSERT_HEAD, '$1addressed_branch_name, $2$3@importAddressedBranchName, '),
      params: { ...statement.params, importAddressedBranchName: label },
    }
  })
}

/** The in-batch guards for every actionable row redirected onto a confirmed landing (empty while all are active). */
export function importRowRedirectGuards(actionable: ImportRowResult[], sells = false): BranchEffectGuard[] {
  return importBranchRedirectGuards(actionable.flatMap((result) => {
    const data = result.data as Record<string, unknown>
    return data.branch_redirect_addressed_id == null || data.branch_redirect_pending
      ? [] : [{ addressed: data.branch_redirect_addressed_id, effect: data.branch_id, sells }]
  }))
}

// Analyze resolves only existing active canonical branches. Revalidate the
// selected ids immediately before apply so an imported row can never create
// a branch, fall back to a synthetic Main Branch, or write after its branch
// identity was deactivated/renamed/duplicated during review.
export async function validateResolvedImportBranches(db: D1Compat, actionable: ImportRowResult[], options: { sells?: boolean } = {}): Promise<void> {
  if (!actionable.length) return
  const branchIds: number[] = []
  for (const result of actionable) {
    const data = result.data as Record<string, unknown>
    if (data.branch_name_pending != null) throw new Error('Import contains an unresolved branch; review it before applying.')
    // CUTOVER-LR: a row addressed to a retired branch whose landing the operator never confirmed. Nothing is written;
    // the job fails with branch_redirect_required and a Retry asks for the landing branch.
    if (data.branch_redirect_pending) throw importBranchRedirectRequired(await readBranchDirectory(db), Number(data.branch_redirect_addressed_id), options)
    const branchId = Number(data.branch_id)
    branchIds.push(branchId)
  }
  const error = await validateCanonicalImportBranchIds(db, branchIds)
  if (error) throw new Error(`${error} Review the import before applying.`)
}

// Same-batch duplicate merge: two brand-new rows in ONE file with no
// sku/barcode to match on (classifyProducts's bySku/byBarcode lookups only
// cover EXISTING db rows) still count as "the same product" if they agree
// on name + barcode + cost -- the exact fallback rule
// classifyProducts already applies against existing rows (see its own
// comment above), just extended to this batch's own rows. Analyze can't
// resolve this (no row has a real id yet to merge into -- see the "no
// data-table writes" comment on analyze), so it's only resolvable at apply
// time, in runImportApply, at the one point ids are actually assigned.
// Pure/exported so it can be unit-tested without a database.
export type ProductImportSignatureInput = {
  name: unknown
  barcode: unknown
  cost_price_usd: unknown
  cost_price_khr: unknown
  selling_price_usd: unknown
  selling_price_khr: unknown
  branch_id: number | null
  lot_code?: unknown
}

// Branch is intentionally NOT part of this signature -- see classifyProducts'
// byName/cost/barcode fallback comment for why. Two rows in the same
// chunk with identical identity but different branches are the SAME product
// (each row's own branch just gets its own branch_stock entry via the
// normal update-path write once the second row resolves to the first's
// pre-allocated id below), not two products.
//
// The shared identity rule is exact and deliberately excludes selling/wholesale
// price AND cost: same normalized name + barcode merges, and only a barcode
// difference creates a sibling row. Branch never participates.
//
// This used to carry its own exception -- a non-blank barcode plus an
// explicit lot code returned a name|barcode|batch key -- so that two
// receipts of one batch at two costs could share a product option back when
// a cost difference otherwise forked a row. Cost stopped being identity on
// Sep 4 2026, so that branch could no longer merge anything: all it could
// still do was SPLIT one barcode into a row per lot code, which is exactly
// what the user's rule forbids ("only diffeerent barcode creates new child
// row... rest merge"). Lot codes belong to product_batches, which hang off
// one product row by variant_product_id -- a batch was never a child row.
// So the signature is now the identity rule, unmodified, and the apply path
// creates or tops up one batch per lot beneath the single row.
export function productImportRowSignature(d: ProductImportSignatureInput): string {
  return productIdentitySignature(d)
}

// The catch blocks in runImportAnalyze/runImportApply below record the
// failure onto the job row (status='failed', last_error) so it stops
// looking like a healthy in-progress job. But the error that lands here is
// very often *itself* a D1 problem (the CPU-time-limit reset this file
// already works around above) -- right after D1 resets a transaction, the
// binding can bounce a follow-up query for a moment too. If that recovery
// write also throws, the exception it produced replaces the original one
// and propagates out uncaught (queue.ts's handler only wraps the call to
// runImportApply/runImportAnalyze, not this catch's own body), so the job
// never actually gets `status = 'failed'` -- it's left exactly where it
// was, permanently reading "applying" with no last_error, which is the
// stuck/zombie card this whole thing is trying to prevent. A few retries
// with a short pause covers that -- D1 resets the failed transaction, not
// the whole binding, so a moment later it's normally fine again.
export async function markJobFailed(db: D1Compat, jobId: string, message: string): Promise<void> {
  const error = String(message || '').slice(0, 2000) // last_error is a display field, not a log -- keep it bounded
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await db.prepare(`UPDATE import_jobs SET status = 'failed', phase = 'failed', last_error = @error, updated_at = CURRENT_TIMESTAMP WHERE id = @id`).run({ id: jobId, error })
      return
    } catch (writeError) {
      if (isImportMaintenanceFenceError(writeError)) throw writeError
      if (attempt === 2) {
        // Out of retries -- log it so it's at least visible in Worker logs
        // even though the job row itself couldn't be updated. The frontend
        // tracker's Cancel/Remove now work on active-status jobs regardless
        // (see BackgroundImportTracker.tsx), so this isn't a total dead
        // end for the user even in this worst case.
        console.error('[import-engine] could not record job failure after retries', jobId, writeError)
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)))
    }
  }
}

// Shared apply-phase finalize. Both the generic (products/sales/contacts/
// inventory) tail of runImportApply and the dedicated stock-actions apply
// path funnel through here so the two can never disagree on how a finished
// import's status, counts, warning total, or summary_json is computed --
// the single-source-of-truth rule the batch/health helpers already follow.
// Reads the authoritative per-row outcomes from import_job_rows (every
// chunk's, not just the last), so it is correct whether the job ran in one
// pass or many. Caller does its own cache-invalidation/broadcast first (the
// channels differ by type); this only writes the terminal job row.
// D6b: after an apply that created or updated products, category/brand are
// unified inside every same-name group the job TOUCHED (any member with
// updated_at >= the job's start), and only those -- an import must not
// silently rewrite groups it never went near. Rule (progress.md D6b): the
// most frequent non-empty value in the group wins; on a tie, the value held
// by the group's first (lowest-id, i.e. oldest) row -- which also means an
// existing catalog product beats a just-imported newcomer on a 1v1 tie, so
// the authoritative template never loses to a single new child row. Blank
// members are filled with the winner too: "unified" means the whole group
// carries one value. Runs on the LAST chunk only, so cross-window groups
// (rows of one name split across chunks) are all present in the table by
// the time it looks.
export async function unifyTouchedProductGroups(db: D1Compat, cutoff: string, namedProductIds: Iterable<number> = []): Promise<number> {
  // A group is "touched" when a member was written at or after the job start OR
  // the import named a member (update/skip row). An unchanged row is not
  // rewritten any more, so only the named ids tell a re-import that a group is
  // in scope and its drift should still heal.
  const named = new Set<number>(namedProductIds)
  const products = await db
    .prepare(`SELECT id, name, category, brand, updated_at FROM products WHERE is_active = 1`)
    .all<{ id: number; name: string | null; category: string | null; brand: string | null; updated_at: string | null }>()
  const groups = new Map<string, typeof products>()
  for (const product of products) {
    const key = normalizeProductGroupName(product.name)
    if (!key) continue
    const list = groups.get(key)
    if (list) list.push(product)
    else groups.set(key, [product])
  }

  const pickWinner = (members: typeof products, field: 'category' | 'brand'): string | null => {
    const counts = new Map<string, number>()
    for (const member of members) {
      const value = String(member[field] ?? '').trim()
      if (value) counts.set(value, (counts.get(value) || 0) + 1)
    }
    if (!counts.size) return null
    const top = Math.max(...counts.values())
    const tied = new Set([...counts.entries()].filter(([, n]) => n === top).map(([value]) => value))
    if (tied.size === 1) return [...tied][0]
    for (const member of [...members].sort((a, b) => a.id - b.id)) {
      const value = String(member[field] ?? '').trim()
      if (tied.has(value)) return value
    }
    return [...tied][0]
  }

  const statements: Array<{ sql: string; params: Record<string, unknown> }> = []
  let changedGroups = 0
  for (const members of groups.values()) {
    if (members.length < 2) continue
    if (!members.some((member) => (member.updated_at || '') >= cutoff || named.has(member.id))) continue
    let groupChanged = false
    for (const field of ['category', 'brand'] as const) {
      const winner = pickWinner(members, field)
      if (!winner) continue
      for (const member of members) {
        if (String(member[field] ?? '').trim() === winner) continue
        statements.push({
          sql: `UPDATE products SET ${field} = @value, updated_at = CURRENT_TIMESTAMP WHERE id = @id`,
          params: { value: winner, id: member.id },
        })
        groupChanged = true
      }
    }
    if (groupChanged) changedGroups += 1
  }
  const groupedUpdates: Array<{ sql: string; params: Record<string, unknown> }> = []
  for (const field of ['category', 'brand'] as const) {
    const updates = statements.filter(statement => statement.sql.startsWith(`UPDATE products SET ${field} =`))
      .map(statement => ({ id: statement.params.id, value: statement.params.value }))
    if (!updates.length) continue
    const json = JSON.stringify(updates)
    if (new TextEncoder().encode(json).length > 1_000_000) throw new Error('Product group finalization exceeds the bounded update payload; split this import.')
    groupedUpdates.push({
      sql: `UPDATE products SET ${field}=json_extract(u.value,'$.value'),updated_at=CURRENT_TIMESTAMP
        FROM json_each(@updates) AS u WHERE products.id=json_extract(u.value,'$.id')`,
      params: { updates: json },
    })
  }
  if (groupedUpdates.length) await db.batch(groupedUpdates)
  return changedGroups
}

type DuplicateProductSnapshotGroup = {
  product_id: number
  branch_id: number
  expected_quantity: number
  created_in_job: number
  received_date: string
  row_number: number
  addressed_id: number | null
  addressed_name: string | null
}

// A catalog snapshot may legitimately contain more than one row for the same
// resolved product at the same branch (for example, two old-system rows that
// differ only in selling price). Product identity deliberately merges those
// rows, but the legacy snapshot writer processes them sequentially and uses a
// branch-stock REPLACE, so the last row used to erase the earlier row's units.
//
// Reconcile once, after every chunk is persisted, from the job's own normalized
// apply results. This is deliberately job-scoped (never adds a prior import)
// and runs only for product modes whose stock semantics are a full snapshot.
// New products also have their opening import lot brought to the same grouped
// quantity, preserving the branch_stock = active branch_batch_stock invariant
// from the first import.
//
// Only rows that state a quantity count: a price list with a product on two
// rows says nothing about stock. A product that was there before the file
// counts the rows that name a branch, as the row writer does; one that this
// file created counts every row, for all its stock comes from here. A row that
// adds belongs to the sum, before or after the one that states the figure: a
// part that is handed over again sets that figure anew and adds nothing twice.
export async function reconcileDuplicateProductSnapshotRows(db: D1Compat, jobId: string, onlyCreated = false): Promise<number> {
  const groups = await db.staging.prepare(`
    WITH normalized AS MATERIALIZED (
      SELECT
        CAST(COALESCE(
          json_extract(result_json, '$.existingId'),
          json_extract(result_json, '$.data.__importAssignedId')
        ) AS INTEGER) AS product_id,
        CAST(json_extract(result_json, '$.data.branch_id') AS INTEGER) AS branch_id,
        CAST(COALESCE(json_extract(result_json, '$.data.stock_quantity'), 0) AS REAL) AS quantity,
        json_extract(result_json, '$.data.received_date') AS received_date,
        action,
        row_number,
        json_extract(result_json, '$.data.branch_redirect_addressed_id') AS addressed_id,
        json_extract(result_json, '$.data.branch_addressed_name') AS addressed_name,
        json_extract(result_json, '$.plannedMode') IS NULL AS states,
        CASE WHEN COALESCE(json_extract(result_json, '$.data.branch_id_explicit'), 1) THEN 1 ELSE 0 END AS named
      FROM import_job_rows
      WHERE job_id = @id
        AND phase = 'apply'
        AND action IN ('create', 'update')
        AND COALESCE(json_extract(result_json, '$.plannedMode'), 'merge_stock') IN ('merge_stock', 'override_add')
        AND (action = 'create' OR COALESCE(json_extract(result_json, '$.data.__stockGiven'), 1) <> 0)
    )
    SELECT
      product_id,
      branch_id,
      SUM(quantity) AS expected_quantity,
      MIN(received_date) AS received_date,
      MIN(row_number) AS row_number,
      MAX(addressed_id) AS addressed_id,
      MAX(addressed_name) AS addressed_name,
      SUM(CASE WHEN action = 'create' THEN 1 ELSE 0 END) AS created_in_job
    FROM normalized
    WHERE product_id IS NOT NULL AND branch_id IS NOT NULL
      AND ((named AND NOT @only_created) OR product_id IN (SELECT product_id FROM normalized WHERE action = 'create' AND product_id IS NOT NULL))
    GROUP BY product_id, branch_id
    HAVING SUM(states) > 1 OR (SUM(states AND action <> 'create') > 0 AND COUNT(*) > 1) OR SUM(action <> 'create' AND (NOT named OR @only_created) AND quantity > 0) > 0
  `).all<DuplicateProductSnapshotGroup>({ id: jobId, only_created: onlyCreated ? 1 : 0 })

  if (!groups.length) return 0
  const branchIds = groups.map((group) => Number(group.branch_id))
  const branchAuthorityError = await validateCanonicalImportBranchIds(db, branchIds)
  if (branchAuthorityError) throw new Error(branchAuthorityError)
  const guardedDb = withCanonicalImportBranchWriteGuard(db, branchIds)

  // Duplicate snapshot rows use the same atomic lot/branch reconciliation
  // as an ordinary matched row, including products that predate this job.
  await runD1BatchGroupsInChunks(guardedDb, groups.map((group) => [
    ...(Number(group.expected_quantity) > 0 ? [productStockGuardStatement([Number(group.product_id)], 'active')] : []),
    ...planReconcileBranchSnapshot({
    productId: Number(group.product_id), branchId: Number(group.branch_id),
    quantity: Number(group.expected_quantity), receivedDate: group.received_date,
    source: { jobId, rowNumber: Number(group.row_number) },
  }).map((statement) => ({ sql: statement.sql, params: statement.params as Record<string, unknown> }))
    // Rows sent on to another branch keep the closed branch's name on their movement, as every import movement does.
    .map((statement) => (group.addressed_id == null ? statement
      : labelAddressedMovements([statement], { branch_redirect_addressed_id: group.addressed_id, branch_addressed_name: group.addressed_name })[0])),
  ]), D1_IMPORT_BATCH_CHUNK_SIZE, true)
  return groups.length
}

// Exported for scripts/test-import-incoming-files-native.cjs.
export async function finalizeImportApply(
  env: Env,
  db: D1Compat,
  jobId: string,
  totalUnits: number,
  startedAtMs: number | undefined,
  applyMarks: Record<string, number>,
  queueLatencyMs: number | undefined,
  deactivatedCount: number,
  unifiedGroupCount = 0,
  aggregatedSnapshotGroupCount = 0,
  skippedKeptCount = 0,
): Promise<{ applied: number; failed: number }> {
  const finalCounts = await db.staging.prepare(`SELECT action, COUNT(*) AS n, SUM(json_extract(result_json, '$.known') IS NOT NULL) AS known FROM import_job_rows WHERE job_id = @id AND phase = 'apply' GROUP BY action`)
    .all<{ action: RowAction; n: number; known?: number }>({ id: jobId })
  const leftOut = finalCounts.some((row) => Number(row.known) > 0) ? await leftOutSince(db, jobId) : null
  const byAction: Record<RowAction, number> = { create: 0, update: 0, skip: 0, error: 0 }
  for (const row of finalCounts) byAction[row.action] = row.n
  const totalApplied = byAction.create + byAction.update
  const totalFailed = byAction.error

  // A job with any failed row is marked completed_with_errors (not a
  // plain completed) -- the frontend tracker already special-cases this
  // status (keeps the "Download errors" / "Retry" actions visible after
  // the import finishes).
  const finalStatus = totalFailed > 0 ? 'completed_with_errors' : 'completed'
  const warnedApplyRow = await db.staging.prepare(
    `SELECT COUNT(*) AS n FROM import_job_rows WHERE job_id = @id AND phase = 'apply' AND action != 'error' AND json_extract(result_json, '$.message') IS NOT NULL`,
  ).get<{ n: number }>({ id: jobId })
  const warnedApply = warnedApplyRow?.n || 0
  await db.prepare(`
    UPDATE import_jobs SET status = @status, phase = @status,
      processed_rows = @processed, failed_rows = @failed, warning_count = @warned, last_error = NULL, finished_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
    WHERE id = @id
  `).run({ id: jobId, status: finalStatus, processed: totalApplied, failed: totalFailed, warned: warnedApply })

  const existing = await db.prepare(`SELECT summary_json FROM import_jobs WHERE id = @id`).get<{ summary_json: string | null }>({ id: jobId })
  let summary: Record<string, unknown> = {}
  try { summary = existing?.summary_json ? JSON.parse(existing.summary_json) : {} } catch { summary = {} }
  const priorTimings = (summary.timings as Record<string, unknown>) || {}
  summary.created = byAction.create
  summary.updated = byAction.update
  summary.skipped = byAction.skip
  summary.errored = totalFailed
  summary.warned = warnedApply
  summary.total = totalUnits
  delete summary.replacement_refused
  if (deactivatedCount > 0) summary.deactivated = deactivatedCount
  // Replace-all only: how many skipped rows kept their matched product (owner
  // ruling 17) -- a subset of `skipped`. Reset first so a retried final phase
  // never reports a stale count.
  delete summary.skippedKept
  if (skippedKeptCount > 0) summary.skippedKept = skippedKeptCount
  delete summary.leftOutSince
  if (leftOut) summary.leftOutSince = leftOut
  if (unifiedGroupCount > 0) summary.groupsUnified = unifiedGroupCount
  if (aggregatedSnapshotGroupCount > 0) summary.snapshotGroupsAggregated = aggregatedSnapshotGroupCount
  summary.timings = {
    ...priorTimings,
    apply: {
      totalMs: Date.now() - (startedAtMs ?? Date.now()),
      lastChunkMs: applyMarks,
      queueLatencyMs: queueLatencyMs ?? null,
    },
  }
  await db.prepare(`UPDATE import_jobs SET summary_json = @summary WHERE id = @id`).run({ id: jobId, summary: JSON.stringify(summary) })
  // S-uploads: the job is finished; its temporary CSV/ZIP goes now
  // (lib/importIncomingFiles.ts). Best-effort -- the scheduled sweep
  // retries anything this misses.
  await purgeImportIncomingFiles(env, db, jobId)
  return { applied: totalApplied, failed: totalFailed }
}

// Single-pass ceilings for one unified stock-action import. Unlike the
// generic apply path this is a SINGLE pass (see applyStockActionsJob's own
// comment on why it cannot be chunked), so BOTH raw rows and dispatched
// business units are bounded. A worst-case new-product row touching both
// branches can use roughly 12 D1 calls across resolve/create/add/
// verification. A4 (session 05) re-based these onto the Feb-2026 platform:
// Workers Paid now allows 10,000 subrequests per invocation by default
// (wrangler.toml pins it explicitly; Free stays 50 external / 1,000 to
// Cloudflare services -- the older note here that the 1,000 ceiling "does
// not rise on Paid" described the pre-Feb-2026 platform). 480 units x ~12
// calls ~= 5,760 (~58% of the pinned budget) -- raised from 240 to roughly
// halve the 21k-row migration dispatch time, still leaving ample room
// for classification, persistence, finalization and broadcasts; cpu_ms =
// 300000 covers the compute side. The 4x raise means RECONCILE mode --
// which genuinely needs one pass (below) -- accepts 4x bigger sheets
// before asking the operator to split.
// Both exported for the same cap-relative-test reason as
// ROWS_PER_IMPORT_CHUNK above. Note the unit cap is ALSO direct mode's
// per-invocation dispatch window (see the dispatch loop), so raising it
// widens how much one continuation invocation dispatches -- budgeted in
// the subrequest math above.
// 1920 = the 240-group ceiling this cap was set against x the writer's 8-line
// receipt ceiling. It was NOT re-derived when STOCK_ACTION_MAX_UNITS went 240
// -> 480 in the same A4 pass (the two were raised separately and this
// comment was left saying 240), so at 480 units the row cap is the binding
// one for sheets averaging more than 4 lines per receipt -- deliberate, and
// still a safe Paid-side ceiling. Recorded here rather than silently
// "corrected" to 3840, which would raise a live ceiling nobody measured.
export const STOCK_ACTION_MAX_ROWS = 1920
export const STOCK_ACTION_MAX_UNITS = 480
// DIRECT-mode continuation (M4): a direct sheet is not capped at the unit
// ceiling at all -- it classifies and dispatches in windows across
// self-enqueued invocations, each invocation staying inside the same
// per-invocation budgets the caps above encode. The window sizes below are
// M4's own proven values and deliberately NOT raised by A4: they are sized
// by job-state blob growth and per-window write batching, not by the
// platform limits that changed.
// RECONCILE mode keeps the single-pass caps on purpose: its deltas compare
// against ONE consistent live-stock snapshot, which windowed classification
// across invocations cannot promise.
const STOCK_ACTION_DIRECT_MAX_ROWS = 25000
const STOCK_ACTION_CLASSIFY_WINDOW = 480
const STOCK_ACTION_DISPATCH_READ = 400
// Direct add rows are independent, atomic, and idempotently sealed by
// applyUnifiedStockAdd. Dispatch a small bounded group concurrently so the
// continuation is not dominated by one D1 network round-trip at a time.
// Creates and sale groups stay serial because they have cross-row identity /
// receipt semantics. Twelve keeps pressure conservative while cutting the
// wall-clock time of large all-add migration files substantially.
export const STOCK_ACTION_ADD_CONCURRENCY = 12
// Pathology guards for the small continuation-state blob: distinct sale
// groups and poisoned groups are operator-scale numbers; a sheet exceeding
// these is malformed and fails loudly instead of growing job state.
const STOCK_ACTION_MAX_SALE_GROUPS = 5000
const STOCK_ACTION_MAX_POISONED_GROUPS = 2000

// Shared per-unit dispatchers — the ONE orchestration both the reconcile
// single-pass and the direct continuation path use, so the two modes cannot
// drift on how a unit reaches the atomic writers in stockActionCommit.ts.
type ResolveSupplierId = (name: string) => Promise<number | null>

function makeSupplierIdResolver(db: D1Compat): ResolveSupplierId {
  // Supplier linkage for add rows (migration 0062): match the as-entered
  // name against the suppliers table once per distinct name. Match-only —
  // an unknown supplier keeps its text on the batch with a NULL id, and an
  // import never auto-creates supplier contacts.
  const cache = new Map<string, number | null>()
  return async (name: string) => {
    // Compared with SQLite's lower(), which folds A to Z only.
    const normalized = name.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
    if (cache.has(normalized)) return cache.get(normalized) ?? null
    const row = await db.prepare(`SELECT id FROM suppliers WHERE lower(trim(name)) = @name LIMIT 1`)
      .get<{ id: number }>({ name: normalized })
    const id = row?.id ?? null
    cache.set(normalized, id)
    return id
  }
}

/**
 * The branches a counted sheet row lowers, as the statements "Set exact count" writes: the units leave the received dates in
 * the till's order (or the one the row names) at those dates' own cost. Empty when this import wrote them already.
 */
async function planStockSheetLowering(db: D1Compat, jobId: string, resolved: UnifiedStockResolvedRow, productId: number, reason: () => Promise<string>): Promise<{ statements: ImportStatement[]; branches: ImportRowResult[] }> {
  const falls = resolved.plan!.branchActions.filter((action) => action.direction === 'lower' && action.quantity > 0)
  if (!falls.length) return { statements: [], branches: [] }
  const guardKey = `row:${resolved.rowNumber}`
  const written = await db.prepare(`SELECT 1 AS n FROM import_stock_action_guards WHERE job_id=@jobId AND action_key=@actionKey AND guard_key=@guardKey`)
    .get<{ n: number }>({ jobId, actionKey: STOCK_SHEET_LOWER_ACTION, guardKey: `${guardKey}:0` })
  if (written) return { statements: [], branches: [] }
  const onHand = await readBranchOnHand(db, falls.map((fall) => [productId, fall.branchId] as const))
  const lots = await readStockedLots(db, [productId], falls.map((fall) => fall.branchId))
  const wanted = normalizedBatchLabel(resolved.batchLabel)
  const entries: StockGroupEntry[] = []
  for (const fall of falls) {
    const refs = resolved.branchRefs.filter((ref) => ref.branchId === fall.branchId)
    const now = onHand.get(`${productId}:${fall.branchId}`) ?? 0
    const need = fall.target == null ? fall.quantity : Math.round((now - fall.target) * 1e6) / 1e6
    if (!(need > 0)) continue
    if (need > now) {
      const branch = refs[0]?.branchName ?? ''
      throw Object.assign(new Error(`Only ${now} on hand at ${branch} -- cannot remove ${need}.`), { code: INVENTORY_IMPORT_INSUFFICIENT_STOCK_CODE, params: { onHand: now, branch, quantity: need } })
    }
    const here = lots.filter((lot) => Number(lot.branch_id) === fall.branchId && (!wanted || normalizedBatchLabel(lot.batch_key || lot.lot_code) === wanted))
    if (wanted && !here.length) throw new Error(sheetRowDateUnknown(resolved.rowNumber))
    const takes: StockGroupEntry['takes'] = []
    const components: MovementCostComponent[] = []
    let remaining = need
    for (const lot of here) {
      if (!(remaining > 0)) break
      const quantity = Math.min(remaining, Number(lot.quantity) || 0)
      takes.push({ batchId: Number(lot.id), quantity })
      components.push({ quantity, unitCostUsd: lot.unit_cost_usd })
      remaining -= quantity
    }
    if (wanted && remaining > 1e-7) throw new Error(sheetRowShort(resolved.rowNumber))
    const addressed = refs.find((ref) => ref.addressedBranchId != null && !ref.redirectPending)
    entries.push({
      productId, branchId: fall.branchId, delta: -need, takes, increase: null, cost: resolveMovementCostSnapshot({ quantity: need, components }),
      row: { rowNumber: resolved.rowNumber, action: 'update', identifier: resolved.identifier, existingId: productId, message: null, changes: {}, data: {
        product_id: productId, product_name: resolved.productName, branch_id: fall.branchId, branch_name: refs[0]?.branchName ?? '', movement_type: 'out', quantity: need, signedQuantity: -need,
        reason: await reason(), created_at: resolved.date,
        ...(addressed ? { branch_redirect_addressed_id: addressed.addressedBranchId, branch_addressed_name: addressed.addressedName ?? null } : {}),
      } },
    })
  }
  if (!entries.length) return { statements: [], branches: [] }
  let ordinal = 0
  const statements = inventoryStockGroupStatements(entries, () => ({
    sql: `INSERT INTO import_stock_action_guards (job_id, action_key, guard_key, guard_value) VALUES (@jobId, @actionKey, @guardKey, 1)`,
    params: { jobId, actionKey: STOCK_SHEET_LOWER_ACTION, guardKey: `${guardKey}:${ordinal++}` },
  }), new Date().toISOString())
  return { statements, branches: entries.map((entry) => entry.row) }
}

/** What a correction of a stock sheet carries as its reason: the file and the line, for example "count.csv, line 12". */
function makeSheetReason(db: D1Compat, jobId: string): (rowNumber: number) => Promise<string> {
  let name: string | null = null
  return async (rowNumber) => {
    name ??= (await db.prepare(`SELECT original_name FROM import_job_files WHERE job_id=@jobId AND kind='csv' ORDER BY id DESC LIMIT 1`).get<{ original_name: string | null }>({ jobId }))?.original_name || 'import.csv'
    return `${name.slice(0, 120)}, line ${rowNumber}`
  }
}

// Dispatches one single-row unit (create / add / lower / noop). Mutates
// r.action to 'skip' for a noop and r.existingId for a create; throws on
// failure and the caller records the error on the row.
async function dispatchStockActionSingle(
  db: D1Compat,
  jobId: string,
  r: StockActionImportResult,
  resolveSupplierId: ResolveSupplierId,
  sheetReason: (rowNumber: number) => Promise<string>,
): Promise<void> {
  const resolved = r.data as unknown as UnifiedStockResolvedRow
  const plan = resolved.plan!
  if (plan.kind === 'noop') { r.action = 'skip'; return }
  const branchNameById = new Map(resolved.branchRefs.map((ref) => [ref.branchId, ref.branchName]))
  const addressedById = new Map(resolved.branchRefs.filter((ref) => ref.addressedName).map((ref) => [ref.branchId, ref.addressedName ?? null]))
  const addressedIdById = stockRedirectedBranches(resolved)
  const supplierName = String(resolved.supplier || '').trim() || null
  // applyUnifiedStockAdd is the wire and runs the gate for every add; this
  // asks the SAME question early for one case only -- a CREATE that also
  // receives stock. Refused inside the writer, that row would already have
  // inserted its product, and the re-import that follows the fix carries a
  // new job id, so the orphan becomes a duplicate rather than being reused.
  // A create has no lot yet, so nothing can be inherited and both halves of
  // the gate apply in full. A create whose branch columns are an explicit 0
  // writes no receipt at all, so there is nothing here for a supplier or a
  // cost to describe and the gate must not touch it.
  const receivesStock = plan.branchActions.some((a) => a.direction === 'add' && a.quantity > 0)
  if (plan.kind === 'create' && receivesStock) {
    // sheetCostPriceUsd, not costPriceUsd: a create has no catalog row to
    // inherit a cost from anyway, but the gate must ask the same question
    // applyUnifiedStockAdd asks below -- what the sheet's own cell said, not
    // what a fallback happened to backfill (sibling:F13 verifier round 2).
    const refusal = unifiedStockReceiptRefusal({ supplierName, unitCostUsd: resolved.sheetCostPriceUsd, freeGoods: resolved.freeGoods })
    if (refusal) throw new Error(refusal)
  }
  let productId = resolved.productId ?? 0
  if (plan.kind === 'create') {
    const ensured = await ensureUnifiedStockProduct(db, {
      jobId,
      identityKey: resolved.identityKey,
      productName: resolved.productName,
      barcode: resolved.barcode || null,
      sellingPriceUsd: resolved.sellingPriceUsd,
      wholesalePriceUsd: resolved.wholesalePriceUsd,
      costPriceUsd: resolved.costPriceUsd,
    })
    productId = ensured.productId
    r.existingId = productId
  }
  if (!(productId > 0)) throw new Error('Could not resolve the product for this row.')
  // A create is an add that also inserts the product; both dispatch the
  // row's positive per-branch quantities through the same atomic writer.
  const adds = plan.branchActions.filter((a) => a.direction === 'add' && a.quantity > 0)
  const supplierId = supplierName ? await resolveSupplierId(supplierName) : null
  const write = async () => {
    const lowering = await planStockSheetLowering(db, jobId, resolved, productId, () => sheetReason(resolved.rowNumber))
    const writeDb = lowering.branches.length
      ? withCanonicalImportBranchWriteGuard(db, lowering.branches.map((branch) => Number(branch.data.branch_id)), importRowRedirectGuards(lowering.branches)) : db
    let together = lowering.statements
    for (const add of adds) {
      await applyUnifiedStockAdd(writeDb, {
        jobId,
        rowNumber: resolved.rowNumber,
        productId,
        productName: resolved.productName,
        branchId: add.branchId,
        branchName: branchNameById.get(add.branchId) || '',
        addressedBranchName: addressedById.get(add.branchId) ?? null,
        ...(addressedIdById.has(add.branchId) ? { addressedBranchId: addressedIdById.get(add.branchId) } : {}),
        quantity: add.quantity,
        date: resolved.date,
        batchLabel: resolved.batchLabel,
        sellingPriceUsd: plan.kind === 'create' ? resolved.sellingPriceUsd : resolved.raisesPrice?.selling ?? null,
        wholesalePriceUsd: plan.kind === 'create' ? resolved.wholesalePriceUsd : resolved.raisesPrice?.wholesale ?? null,
        costPriceUsd: resolved.costPriceUsd,
        sheetCostPriceUsd: resolved.sheetCostPriceUsd,
        supplierName,
        supplierId,
        freeGoods: resolved.freeGoods,
      }, together)
      together = []
    }
    if (together.length) await executeStockTransaction(writeDb, together, 'retry')
  }
  // Sold in the moment between looking and writing: nothing was written, so look once more.
  await write().catch((error) => {
    if (!/stock_removal_conflict|captured_batch_allocation_conflict/.test(error instanceof Error ? error.message : '')) throw error
    return write()
  }).catch((error) => {
    const named = error as { code?: string; params?: Record<string, string | number> }
    if (named?.code === INVENTORY_IMPORT_INSUFFICIENT_STOCK_CODE) Object.assign(r, { code: named.code, params: named.params })
    throw error
  })
}

// Dispatches one whole sale group (a day of sales, or one numbered receipt)
// atomically. Returns 'skipped' when the group resolves to no sale lines;
// throws on failure and the caller fails every row of the group together.
async function dispatchStockActionSaleGroup(
  db: D1Compat,
  jobId: string,
  saleGroupKey: string,
  groupRows: StockActionImportResult[],
  actor: SessionUser,
  maxLines: number,
): Promise<'applied' | 'skipped'> {
  const first = groupRows[0].data as unknown as UnifiedStockResolvedRow
  const lines: UnifiedStockSaleLine[] = []
  for (const r of groupRows) {
    const resolved = r.data as unknown as UnifiedStockResolvedRow
    const branchNameById = new Map(resolved.branchRefs.map((ref) => [ref.branchId, ref.branchName]))
    const addressedById = new Map(resolved.branchRefs.filter((ref) => ref.addressedName).map((ref) => [ref.branchId, ref.addressedName ?? null]))
    const addressedIdById = stockRedirectedBranches(resolved)
    // A single sheet row may sell from both branches; each becomes its own
    // sale line so the writer's FIFO/oversell guard runs per branch.
    for (const sale of resolved.plan!.branchActions) {
      if (sale.direction !== 'sale' || sale.quantity <= 0) continue
      lines.push({
        rowNumber: resolved.rowNumber,
        productId: resolved.productId ?? 0,
        productName: resolved.productName,
        branchId: sale.branchId,
        branchName: branchNameById.get(sale.branchId) || '',
        addressedBranchName: addressedById.get(sale.branchId) ?? null,
        ...(addressedIdById.has(sale.branchId) ? { addressedBranchId: addressedIdById.get(sale.branchId) } : {}),
        quantity: sale.quantity,
        sellingPriceUsd: Number(resolved.sellingPriceUsd ?? 0),
        costPriceUsd: resolved.costPriceUsd,
        batchLabel: resolved.batchLabel,
      })
    }
  }
  if (!lines.length) return 'skipped'
  await applyUnifiedStockSale(db, { jobId, saleGroupKey, date: first.date, lines, oneReceipt: saleGroupKey !== saleGroupKeyFor(first.date, null), maxLines, actor, recordedAt: new Date().toISOString() })
  return 'applied'
}

// CUTOVER-LR: the landing branch -> the retired branch its column addressed, for the columns the operator confirmed.
// A pending column never reaches a writer (refuseUnconfirmedStockRedirect below); empty while every branch is active.
function stockRedirectedBranches(resolved: UnifiedStockResolvedRow): Map<number, number> {
  const redirected = new Map<number, number>()
  for (const ref of resolved.branchRefs || []) {
    if (ref.addressedBranchId != null && !ref.redirectPending && !redirected.has(ref.branchId)) redirected.set(ref.branchId, ref.addressedBranchId)
  }
  return redirected
}

// A stock-action column addressed to a retired branch whose landing the operator never confirmed: nothing is
// dispatched and the job fails with branch_redirect_required (a Retry asks for the landing branch).
async function refuseUnconfirmedStockRedirect(db: D1Compat, results: StockActionImportResult[]): Promise<void> {
  for (const r of results) {
    if (r.action === 'error') continue
    const ref = ((r.data as unknown as UnifiedStockResolvedRow).branchRefs || []).find((candidate) => candidate.redirectPending && candidate.addressedBranchId != null)
    if (ref) throw importBranchRedirectRequired(await readBranchDirectory(db), Number(ref.addressedBranchId))
  }
}

const STOCK_POISON_MESSAGE = 'This sale group has a line that could not be resolved; a receipt is never imported partially — fix or remove that line, then re-import.'

/**
 * Applies a unified "Add / Sale / Reconciliation" stock-action import.
 *
 * Dedicated, isolated path (never the generic products/sales tail): each
 * add/create/sale is committed by stockActionCommit.ts's own atomic,
 * idempotent, oversell-proof writer, so this function only has to CLASSIFY,
 * GROUP, and dispatch -- it never writes stock tables itself.
 *
 * Why a single whole-sheet pass rather than the chunked cursor every other
 * type uses: a sale's grouping is a function of the resolver's mode AND the
 * per-branch numbers (a blank-action reconcile drop is an inferred daily
 * sale), which a SQL `GROUP BY` cannot reproduce. Windowing by any SQL key
 * would split an inferred receipt across two invocations; the second call's
 * extra lines would hit the writer's per-group idempotency seal and be
 * silently dropped -- exactly the data loss the whole feature exists to
 * prevent. So the sheet is classified together and grouped in memory, and
 * kept operator-scale by STOCK_ACTION_MAX_UNITS instead.
 */
const STOCK_QUERY_BUDGET = Symbol('stockQueryBudget')
class StockQueryBudgetDeferred extends Error {}
// call_counting (lib/callCounting.ts) registers its resolver on this Symbol.for global at Worker start, so this file gains no import for the
// dozens of tests that load it alone; no hook, or any failure, is OFF: the statement count it always was.
async function callCountingForImports(env: Env): Promise<boolean> {
  try {
    const hook = (globalThis as unknown as Record<symbol, { on?(env: Env): Promise<boolean> } | undefined>)[Symbol.for('business-os.call-counting.v1')]
    return (await hook?.on?.(env)) === true
  } catch { return false }
}
// 'statement' charges every statement of a batch (the stock-actions path's conservative count). 'call' charges one per
// db round trip, which is what the D1 binding sends (one fetch per batch) and what the per-invocation limit counts.
// baseUnit is the unit outside the historical-sales loop: 'call' when call_counting is ON (lib/callCounting.ts), else 'statement'.
type StockQueryBudget = { used: number; limit: number; reserve: number; enabled: boolean; physicalBatches: number; unit: 'statement' | 'call'; baseUnit: 'statement' | 'call' }
type BudgetDb = D1Compat & { [STOCK_QUERY_BUDGET]?: StockQueryBudget; readonly importWriteFenceStatements?: 0 | 1 }
export function stockQueryBudgetDb(db: D1Compat, limit: number, factoryQueries = 0, callCounting = false): BudgetDb {
  if ((db as BudgetDb)[STOCK_QUERY_BUDGET]) return db
  const unit = callCounting ? 'call' : 'statement'
  const budget: StockQueryBudget = { used: factoryQueries, limit, reserve: 0, enabled: false, physicalBatches: 0, unit, baseUnit: unit }
  const wrap = (source: D1Compat): BudgetDb => {
    const result = Object.create(source) as BudgetDb
    Object.defineProperty(result, STOCK_QUERY_BUDGET, { value: budget })
    const charge = (count: number) => {
      if (budget.enabled && budget.used + count > budget.limit - budget.reserve) throw new StockQueryBudgetDeferred()
      budget.used += count
    }
    result.prepare = ((sql: string) => {
      const prepared = source.prepare(sql)
      const read = (method: 'getOnce' | 'allOnce', params?: Parameters<typeof prepared.get>[0]) => {
        charge(1)
        const once = prepared[method]
        if (once) return once.call(prepared, params)
        if ((source as BudgetDb).importWriteFenceStatements != null) throw new Error('Budgeted import adapter requires single-attempt reads')
        return method === 'getOnce' ? prepared.get(params) : prepared.all(params)
      }
      return {
        get: (params?: Parameters<typeof prepared.get>[0]) => read('getOnce', params),
        all: (params?: Parameters<typeof prepared.all>[0]) => read('allOnce', params),
        getOnce: (params?: Parameters<typeof prepared.get>[0]) => read('getOnce', params),
        allOnce: (params?: Parameters<typeof prepared.all>[0]) => read('allOnce', params),
        run: async (params?: Parameters<typeof prepared.run>[0]) => {
          const results = await execute([{ sql, params }])
          const result = results[0] as D1Result & { changes?: number; lastInsertRowid?: number }
          return { changes: result.meta?.changes ?? result.changes ?? 0,
            lastInsertRowid: Number(result.meta?.last_row_id ?? result.lastInsertRowid ?? 0) }
        },
      }
    }) as D1Compat['prepare']
    const execute = (statements: Parameters<D1Compat['batch']>[0]) => {
      charge(budget.unit === 'call' ? 1 : statements.length + ((source as BudgetDb).importWriteFenceStatements ?? 0))
      if (statements.some(statement => /(?:UPDATE|INSERT INTO|INSERT OR IGNORE INTO)\s+(?:branch_stock|branch_batch_stock|products|sales)\b/i.test(statement.sql))) budget.physicalBatches++
      if (source.batchOnce) return source.batchOnce(statements)
      if ((source as BudgetDb).importWriteFenceStatements != null) throw new Error('Budgeted import adapter requires single-attempt batches')
      return source.batch(statements)
    }
    result.batch = statements => execute(statements)
    result.batchOnce = statements => execute(statements)
    return result
  }
  const result = wrap(db)
  result.staging = db.staging === db ? result : wrap(db.staging)
  return result
}

// A historical sale import commits one receipt per atomic db.batch() after about five reads, so a window of receipts
// costs round trips in proportion to its size. Every receipt of a window runs inside one queue invocation, and an
// invocation may make only d1QueriesPerInvocation calls (50 Free / 1000 Paid), so the receipt loop is bounded by the
// same call budget instead of by a row count: it stops at a receipt boundary, the cursor is checkpointed and the
// continuation runs in a fresh invocation. Each receipt writes and seals itself in ONE batch (salesImportCommit.ts),
// so a receipt is either fully committed and sealed or untouched, and a replay skips sealed receipts.
const SALES_APPLY_CALL_ESTIMATE = 8
// What the invocation still spends AFTER the receipt loop: persisting results, the cursor and progress counters or, on
// the last window, finalising the job (measured: 8 database calls plus the KV, R2 and Durable Object calls that end a job).
export const SALES_APPLY_TAIL_RESERVE = 14

export function salesApplyBlockSize(remainingCalls: number, concurrency: number): number {
  return Math.max(1, Math.min(concurrency, Math.floor(remainingCalls / SALES_APPLY_CALL_ESTIMATE)))
}

// How far a concurrent block got. Only receipts committed in order from the front of the block count as done:
// a later sibling that happened to commit is sealed too and replays as an already-applied no-op.
export function resolveSalesApplyBlock(outcomes: ReadonlyArray<PromiseSettledResult<unknown>>): { prefix: number; deferred: boolean; failed: boolean; failure: unknown } {
  let prefix = 0
  while (prefix < outcomes.length && outcomes[prefix].status === 'fulfilled') prefix++
  let deferred = false
  let failed = false
  let failure: unknown
  for (const outcome of outcomes) {
    if (outcome.status !== 'rejected') continue
    if (outcome.reason instanceof StockQueryBudgetDeferred) deferred = true
    else if (!failed) { failed = true; failure = outcome.reason }
  }
  return { prefix, deferred, failed, failure }
}

// Where a window that stopped early ends. `results` holds one entry per receipt group of the window in order,
// `actionable` is the subset that was committed in order, and `applied` of them are done. The window ends at the first
// receipt group that is not: everything before it (including groups that failed review) is final, everything from it on
// is read again by the next invocation.
export function cutSalesWindowAtFirstUnapplied<T extends { rowNumber: number }>(
  results: T[], actionable: T[], applied: number, groupIndexByRowNumber: ReadonlyMap<number, number>, cursor: number, windowUnitCount: number,
): { processedUnits: number; persisted: T[] } {
  if (applied >= actionable.length) return { processedUnits: windowUnitCount, persisted: results }
  const resumeAtGroup = groupIndexByRowNumber.get(actionable[applied].rowNumber)!
  return {
    processedUnits: resumeAtGroup - cursor,
    persisted: results.filter((result) => (groupIndexByRowNumber.get(result.rowNumber) ?? Infinity) < resumeAtGroup),
  }
}

type SalesApplyReceipt = { rowNumber: number; data: unknown }

/** Commits receipts in concurrent blocks. Returns how many, from the front, are committed (all of them unless the call budget ran out). */
export async function applyHistoricalSalesReceipts(
  db: D1Compat,
  receipts: SalesApplyReceipt[],
  input: { jobId: string; nowIso: string; actor: SessionUser; accrueLoyalty: boolean; concurrency: number; receiptNumbers?: ReadonlyMap<number, string> },
): Promise<number> {
  const budget = (db as BudgetDb)[STOCK_QUERY_BUDGET]
  let done = 0
  while (done < receipts.length) {
    // The first receipt of an invocation runs alone, so siblings can never spend the budget it needs: every invocation
    // therefore commits at least one receipt, or proves that one receipt does not fit a whole invocation.
    const size = !budget?.enabled ? input.concurrency
      : done === 0 ? 1
        : salesApplyBlockSize(budget.limit - budget.reserve - budget.used, input.concurrency)
    const settled = await Promise.allSettled(receipts.slice(done, done + size).map((receipt) => applyHistoricalSaleImport(db, {
      jobId: input.jobId,
      rowNumber: receipt.rowNumber,
      data: receipt.data as Record<string, unknown> & { items: Array<Record<string, unknown>>; sale_status: string; receipt_number: string | null; created_at: string | null },
      nowIso: input.nowIso,
      actor: input.actor,
      plannedReceiptNumber: input.receiptNumbers?.get(receipt.rowNumber),
      accrueLoyalty: input.accrueLoyalty,
    })))
    const block = resolveSalesApplyBlock(settled)
    // The whole block has settled before anything is thrown: siblings that committed are sealed, so the queue's retry
    // no-ops them and resumes without duplicate receipts.
    if (block.failed) throw block.failure
    done += block.prefix
    if (!block.deferred) continue
    if (done === 0) throw new Error('One sales receipt exceeds the deployment query budget; split the file.')
    return done
  }
  return done
}

async function persistStockResults(db: D1Compat, jobId: string, results: ImportRowResult[], groups?: Map<number, number>): Promise<void> {
  if (!results.length) return
  const rows = results.map(row => ({ rowNumber: row.rowNumber, groupIndex: groups?.get(row.rowNumber) ?? null,
    action: row.action, identifier: row.identifier, result: row }))
  const json = JSON.stringify(rows)
  if (new TextEncoder().encode(json).length > 1_000_000) throw new StockQueryBudgetDeferred()
  await db.staging.prepare(`INSERT OR REPLACE INTO import_job_rows(job_id,phase,row_number,group_index,action,identifier,result_json)
    SELECT @id,'apply',json_extract(value,'$.rowNumber'),json_extract(value,'$.groupIndex'),
      json_extract(value,'$.action'),json_extract(value,'$.identifier'),json_extract(value,'$.result')
    FROM json_each(@rows)`).run({ id: jobId, rows: json })
}

export async function applyStockActionsJob(
  env: Env,
  db: D1Compat,
  jobId: string,
  policyJson: string | null,
  sw: ReturnType<typeof makeStopwatch>,
  queueLatencyMs: number | undefined,
  actor: SessionUser,
  // The authorizing user no longer holds inventory:adjust (Full): any plan that moves stock is refused, not applied.
  stockWritesDenied: boolean,
  priceWritesDenied: boolean,
): Promise<{ applied: number; failed: number }> {
  const startedAtMs = Date.now()
  const callCounting = await callCountingForImports(env)
  db = stockQueryBudgetDb(db, getPlanLimits(env).d1QueriesPerInvocation, callCounting ? 1 : 0, callCounting) // ON: the switch read was one call
  // Same materialize-first contract as the generic apply path: this
  // self-enqueues and returns 'still working' until every raw row is in
  // import_job_source_rows, so this invocation just acks with 0/0.
  const stillMaterializing = await ensureSourceRowsMaterialized(env, db, jobId, 'apply')
  if (stillMaterializing) {
    sw.lap('materializeChunkMs')
    return { applied: 0, failed: 0 }
  }

  const rowCount = await db.staging.prepare(`SELECT COUNT(*) AS n FROM import_job_source_rows WHERE job_id = @id`).get<{ n: number }>({ id: jobId })
  const totalRows = Number(rowCount?.n || 0)
  if (!totalRows) throw new Error('No CSV file uploaded for this job')

  // RECONCILE captures the whole capped sheet once before bounded dispatch:
  // its deltas compare every row against ONE consistent live-stock snapshot,
  // which windowed classification across invocations cannot promise. DIRECT
  // rows ARE the change, so the sheet classifies and dispatches in windows
  // across self-enqueued continuation invocations — no total-unit ceiling,
  // only per-invocation budgets, with the writers' idempotency seals making
  // crash/redelivery resume exact.
  const limits = getPlanLimits(env)
  if (getUnifiedStockMode(policyJson) === 'reconcile') {
    if (totalRows > limits.stockActionMaxRows) {
      // Refuse, never truncate. Reconcile's deltas are computed against ONE
      // live-stock snapshot, so applying the first N rows of an oversized
      // sheet is not a partial import, it is a wrong one. The code is what
      // the UI translates (lang/*.json has a key of the same name); the
      // message stays English because a queue invocation has no locale.
      throw fileRefusal(Object.assign(
        new Error(`This stock import has ${totalRows} rows; reconcile mode checks every row against one live-stock snapshot, so split it into files of at most ${limits.stockActionMaxRows} rows before importing.${freePlanRefusalSuffix(env)}`),
        { code: 'stock_import_over_tier_cap' },
      ))
    }
    return await applyStockActionsContinuation(env, db, jobId, policyJson, sw, queueLatencyMs, startedAtMs, totalRows, actor, stockWritesDenied, priceWritesDenied)
  }
  if (totalRows > STOCK_ACTION_DIRECT_MAX_ROWS) {
    throw fileRefusal(new Error(`This stock import has ${totalRows} rows; the ceiling is ${STOCK_ACTION_DIRECT_MAX_ROWS} rows per file — split it before importing.`))
  }
  return await applyStockActionsContinuation(env, db, jobId, policyJson, sw, queueLatencyMs, startedAtMs, totalRows, actor, stockWritesDenied, priceWritesDenied)
}

// DIRECT-mode continuation engine (M4). Two windowed phases, resumed across
// self-enqueued queue invocations via chunk_state:
//
//   CLASSIFY — windows of source rows are classified against the live
//   catalog and persisted one-for-one into import_job_rows (plan included).
//   Sale rows get a stable group_index (chunk-state groupSeq) so a receipt
//   scattered across the sheet can be fetched back as ONE unit by SQL; a
//   blocked sale line poisons its would-be group exactly like single-pass.
//
//   DISPATCH — walks the persisted rows in row order, dispatching at most
//   STOCK_ACTION_MAX_UNITS units per invocation through the SAME shared
//   helpers single-pass uses. A sale group dispatches when its lowest row
//   is reached (later member rows cost nothing). Crash or queue redelivery
//   at ANY point re-dispatches at-most-one window, and every writer is
//   sealed per unit in import_stock_action_commits, so a resume can never
//   double-add stock or duplicate a receipt.
//
// Totals are computed at finalize FROM the persisted rows, so continuation
// needs no fragile accumulators.
async function applyStockActionsContinuation(
  env: Env,
  db: D1Compat,
  jobId: string,
  policyJson: string | null,
  sw: ReturnType<typeof makeStopwatch>,
  queueLatencyMs: number | undefined,
  startedAtMs: number,
  totalRows: number,
  actor: SessionUser,
  stockWritesDenied: boolean,
  priceWritesDenied: boolean,
): Promise<{ applied: number; failed: number }> {
  // Per-invocation dispatch budget, tier-aware -- see lib/planTier.ts. The
  // module-level STOCK_ACTION_* exports keep their Paid values.
  const limits = getPlanLimits(env)
  const budget = (db as BudgetDb)[STOCK_QUERY_BUDGET]!
  budget.enabled = true
  budget.reserve = 8
  const decisions = getDecisionMap(policyJson)
  const { cursor, state } = await getChunkState(db, jobId)
  if (!state.startedAtMs) state.startedAtMs = startedAtMs
  const freshRun = !state.stock
  const stock = state.stock ?? { phase: 'classify' as const, nextGroupIndex: 0, dispatchAfterRow: 0 }
  state.stock = stock
  if (freshRun) {
    // resetChunkState wiped the generic tables; the group bookkeeping table
    // (0063) is stock-action-specific, so this run clears its own leftovers.
    await db.prepare(`DELETE FROM import_stock_action_groups WHERE job_id = @id`).run({ id: jobId })
  }

  const reconcile = getUnifiedStockMode(policyJson) === 'reconcile'
  if (stock.phase === 'classify') {
    const windowSize = reconcile ? totalRows : stock.classifyWindow ?? STOCK_ACTION_CLASSIFY_WINDOW
    try {
    const windowRows = await readMaterializedWindow(db, jobId, cursor, windowSize, decisions, 'stock_actions')
    const results = (await classifyRows(db, 'stock_actions', windowRows, jobId, policyJson)) as StockActionImportResult[]
    sw.lap('classifyChunkMs')
    // Classification runs to the end before any dispatch, so a refusal here leaves every business table untouched.
    await refuseUnconfirmedStockRedirect(db, results)

    // This window's sale-group keys: planned rows need a stable group_index,
    // blocked rows poison their would-be group. Both live in
    // import_stock_action_groups (one row per DISTINCT receipt), never in
    // chunk state — collections there scale with the file.
    const windowPoisoned = new Set<string>()
    const rowsByGroupKey = new Map<string, number[]>()
    for (const r of results) {
      const resolved = r.data as unknown as UnifiedStockResolvedRow
      const plan = resolved.plan
      if (r.action === 'error' || !plan) {
        const parsed = parseStockAction(resolved.action)
        // A numbered sale is one receipt and stays whole; the unnumbered rows of a day are not.
        const standsAlone = resolved.refusedAlone && parsed.saleOrdinal == null
        if (parsed.kind === 'sale' && resolved.date && !standsAlone) windowPoisoned.add(saleGroupKeyFor(resolved.date, parsed.saleOrdinal))
        continue
      }
      if (plan.kind === 'sale' && plan.saleGroupKey) {
        const list = rowsByGroupKey.get(plan.saleGroupKey) || []
        list.push(r.rowNumber)
        rowsByGroupKey.set(plan.saleGroupKey, list)
      }
    }

    if (reconcile) {
      const planned = results.filter((row) => row.action !== 'error').map((row) => row.data as unknown as UnifiedStockResolvedRow).filter((row) => row.plan && row.plan.kind !== 'sale')
      // The falls of one day are cheap corrections and count as one action, as they did when a day's falls were one receipt.
      const lowered = planned.filter((row) => row.plan!.kind === 'lower')
      const units = rowsByGroupKey.size + planned.length - lowered.length + new Set(lowered.map((row) => row.date)).size
      if (units > limits.stockActionMaxUnits) throw fileRefusal(Object.assign(new Error(`This stock import resolves to ${units} actions; split it into files of at most ${limits.stockActionMaxUnits} actions before importing.${freePlanRefusalSuffix(env)}`), { code: 'stock_import_over_tier_cap' }))
    }
    const windowKeys = [...new Set([...rowsByGroupKey.keys(), ...windowPoisoned])]
    const groupIndexByKey = new Map<string, number>()
    if (windowKeys.length) {
      const known = await selectInChunks(windowKeys, 1, async (chunk: string[]) => {
        const clause = buildInClause('groupKey', chunk)
        return await db.prepare(`SELECT group_key, group_index FROM import_stock_action_groups WHERE job_id = @jobId AND group_key IN (${clause.sql})`)
          .all<{ group_key: string; group_index: number }>({ jobId, ...clause.params })
      })
      for (const row of known) groupIndexByKey.set(row.group_key, row.group_index)
      const upserts: Array<{ sql: string; params: Record<string, unknown> }> = []
      for (const key of windowKeys) {
        if (!groupIndexByKey.has(key)) {
          const groupIndex = stock.nextGroupIndex
          stock.nextGroupIndex += 1
          groupIndexByKey.set(key, groupIndex)
          upserts.push({
            sql: `INSERT OR IGNORE INTO import_stock_action_groups (job_id, group_key, group_index, poisoned) VALUES (@jobId, @key, @groupIndex, 0)`,
            params: { jobId, key, groupIndex },
          })
        }
      }
      for (const key of windowPoisoned) {
        upserts.push({
          sql: `UPDATE import_stock_action_groups SET poisoned = 1 WHERE job_id = @jobId AND group_key = @key`,
          params: { jobId, key },
        })
      }
      if (upserts.length) await db.batch(upserts)
    }
    const groupCounts = await db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(poisoned), 0) AS poisoned FROM import_stock_action_groups WHERE job_id = @id`)
      .get<{ total: number; poisoned: number }>({ id: jobId })
    if (Number(groupCounts?.total || 0) > STOCK_ACTION_MAX_SALE_GROUPS) {
      throw fileRefusal(new Error(`This stock import resolves to more than ${STOCK_ACTION_MAX_SALE_GROUPS} distinct sale receipts; that is beyond operator scale — check the action column, or split the file.`))
    }
    if (Number(groupCounts?.poisoned || 0) > STOCK_ACTION_MAX_POISONED_GROUPS) {
      throw fileRefusal(new Error(`More than ${STOCK_ACTION_MAX_POISONED_GROUPS} sale groups in this sheet have unresolvable lines; fix the file rather than importing it.`))
    }

    const groupIndexByRowNumber = new Map<number, number>()
    for (const [key, rowNumbers] of rowsByGroupKey) {
      const groupIndex = groupIndexByKey.get(key)
      if (groupIndex === undefined) continue
      for (const rowNumber of rowNumbers) groupIndexByRowNumber.set(rowNumber, groupIndex)
    }
    await persistStockResults(db, jobId, results, groupIndexByRowNumber)
    const nextCursor = cursor + windowRows.length
    const classifyDone = windowRows.length < windowSize || nextCursor >= totalRows
    if (classifyDone) stock.phase = 'dispatch'
    budget.reserve = 2
    await saveChunkState(db, jobId, nextCursor, state)
    await db.prepare(`UPDATE import_jobs SET processed_rows = @n, updated_at = CURRENT_TIMESTAMP WHERE id = @id`)
      .run({ id: jobId, n: Math.min(nextCursor, totalRows) })
    console.log('[import-timing] stock-action classify window', jobId, { cursor, nextCursor, totalRows, classifyDone, ...sw.marks })
    await dispatchImportWork(env, { jobId, kind: 'apply' })
    return { applied: 0, failed: 0 }
    } catch (error) {
      if (!(error instanceof StockQueryBudgetDeferred)) throw error
      if (reconcile) throw fileRefusal(Object.assign(new Error('This stock file is too large to check against one stock snapshot on the current plan. Split it into smaller files, then try again.'), { code: 'stock_import_reconcile_over_tier_budget' }))
      if (windowSize === 1) throw fileRefusal(new Error('One stock import row exceeds the deployment query budget during classification; simplify its branch details.'))
      stock.classifyWindow = Math.max(1, Math.floor(windowSize / 2))
      budget.reserve = 2
      await saveChunkState(db, jobId, cursor, state)
      await dispatchImportWork(env, { jobId, kind: 'apply' })
      return { applied: 0, failed: 0 }
    }
  }
  if (stock.phase !== 'finalize') {
  // ---- DISPATCH phase ----
  const poisonedRows = await db.prepare(`SELECT group_key FROM import_stock_action_groups WHERE job_id = @id AND poisoned = 1`)
    .all<{ group_key: string }>({ id: jobId })
  const poisoned = new Set(poisonedRows.map((row) => row.group_key))
  const resolveSupplierId = makeSupplierIdResolver(db)
  const sheetReason = makeSheetReason(db, jobId)
  const touched: StockActionImportResult[] = []
  const touchedGroupIndex = new Map<number, number>()
  const parseRow = (json: string): StockActionImportResult | null => {
    try { return JSON.parse(json) as StockActionImportResult } catch { return null }
  }
  /** The difference of a second count holds only when the counts before it are written. */
  const refusedBefore = async (row: StockActionImportResult): Promise<number | null> => {
    const follows = (row.data as unknown as UnifiedStockResolvedRow).plan?.follows ?? []
    if (!follows.length) return null
    const now = touched.find((other) => other.action === 'error' && follows.includes(other.rowNumber))
    if (now) return now.rowNumber
    const earlier = await db.staging.prepare(`SELECT MIN(row_number) AS n FROM import_job_rows WHERE job_id=@id AND phase='apply' AND action='error' AND row_number IN (SELECT value FROM json_each(@follows))`)
      .get<{ n: number | null }>({ id: jobId, follows: JSON.stringify(follows) })
    return earlier?.n ?? null
  }
  let unitsDispatched = 0
  // A counted sheet goes in the order it was measured, so each row meets the stock its difference was taken from.
  const dayOf = reconcile ? "COALESCE(json_extract(result_json,'$.data.date'),'')" : "''"
  let day = stock.dispatchAfterDay ?? ''
  let after = reconcile && stock.dispatchAfterDay == null ? 0 : stock.dispatchAfterRow
  let moreRows = true
  let deferred = false
  while (unitsDispatched < limits.stockActionMaxUnits && !deferred) {
    let batch: { row_number: number; group_index: number | null; result_json: string; day: string }[]
    try {
      batch = await db.staging.prepare(`SELECT row_number,group_index,result_json,${dayOf} AS day FROM import_job_rows
        WHERE job_id=@id AND phase='apply' AND ${reconcile ? `(${dayOf},row_number)>(@day,@after) ORDER BY ${dayOf},row_number` : 'row_number>@after ORDER BY row_number'} LIMIT ${STOCK_ACTION_DISPATCH_READ}`)
        .all(reconcile ? { id: jobId, day, after } : { id: jobId, after })
    } catch (error) {
      if (!(error instanceof StockQueryBudgetDeferred)) throw error
      deferred = true
      break
    }
    if (!batch.length) { moreRows = false; break }
    for (const record of batch) {
      if (unitsDispatched >= limits.stockActionMaxUnits) break
      const r = parseRow(record.result_json)
      const resolved = r?.data as unknown as UnifiedStockResolvedRow | undefined
      const plan = resolved?.plan
      if (!r || r.action === 'error' || r.action === 'skip' || !plan) { after = record.row_number; day = record.day; continue }
      // Checked on the plans this invocation actually dispatches, before any of this unit's writes (zero reads).
      if (stockWritesDenied && stockActionPlanChangesStock(plan)) {
        throw new ImportApplyAuthorizationError('inventory:adjust', 'The user who authorized this import does not have permission to adjust stock.')
      }
      if (priceWritesDenied && stockSheetRaisesPrice(resolved)) {
        throw new ImportApplyAuthorizationError('products:price', 'The user who authorized this import does not have permission to change product prices.')
      }
      let unitRows = [r]
      const beforePhysical = budget.physicalBatches
      try {
        if (plan.kind === 'sale' && plan.saleGroupKey && record.group_index != null) {
          const first = await db.staging.prepare(`SELECT MIN(row_number) m FROM import_job_rows
            WHERE job_id=@id AND phase='apply' AND group_index=@gi`).get<{ m: number }>({ id: jobId, gi: record.group_index })
          if (Number(first?.m) !== record.row_number) { after = record.row_number; day = record.day; continue }
          const members = await db.staging.prepare(`SELECT result_json FROM import_job_rows
            WHERE job_id=@id AND phase='apply' AND group_index=@gi ORDER BY row_number`).all<{ result_json: string }>({ id: jobId, gi: record.group_index })
          unitRows = members.map(member => parseRow(member.result_json)).filter((row): row is StockActionImportResult => !!row && !!(row.data as unknown as UnifiedStockResolvedRow)?.plan)
          for (const member of unitRows) touchedGroupIndex.set(member.rowNumber, record.group_index)
          if (poisoned.has(plan.saleGroupKey)) {
            for (const member of unitRows) { member.action = 'error'; member.message = STOCK_POISON_MESSAGE }
          } else {
            // A numbered sale is one receipt and stays whole; of a day only the row itself is left out.
            const whole = plan.saleGroupKey !== saleGroupKeyFor(resolved.date, null)
            for (const member of unitRows) {
              const refused = await refusedBefore(member)
              if (refused == null) continue
              for (const left of whole ? unitRows : [member]) { left.action = 'error'; left.message = sheetRowAfterRefused(refused) }
            }
            const open = unitRows.filter((member) => member.action !== 'error')
            const outcome = open.length ? await dispatchStockActionSaleGroup(db, jobId, plan.saleGroupKey, open, actor, limits.rowsPerImportChunk) : 'applied'
            if (outcome === 'skipped') for (const member of open) member.action = 'skip'
          }
        } else {
          const refused = await refusedBefore(r)
          if (refused != null) throw new Error(sheetRowAfterRefused(refused))
          await dispatchStockActionSingle(db, jobId, r, resolveSupplierId, sheetReason)
        }
        touched.push(...unitRows)
        delete stock.deferredRow
      } catch (error) {
        if (error instanceof StockTransactionUnavailableError || error instanceof StockTransactionOutcomeUnknownError || isImportMaintenanceFenceError(error) || (typeof isRetryableD1Error === 'function' && isRetryableD1Error(error)) || (error as { code?: unknown } | null)?.code === 'outcome_unknown') throw error
        if (error instanceof StockQueryBudgetDeferred) {
          if (budget.physicalBatches !== beforePhysical || stock.deferredRow !== record.row_number) {
            if (budget.physicalBatches === beforePhysical) stock.deferredRow = record.row_number
            else delete stock.deferredRow
            deferred = true
            break
          }
          for (const member of unitRows) {
            member.action = 'error'; member.code = 'stock_import_unit_over_tier_budget'
            member.message = 'This stock action is too large for the current plan. Use fewer items or received dates, then try again.'
          }
        } else {
          const stockError = productStockGuardError(error)
          for (const member of unitRows) {
            member.action = 'error'
            if (stockError) member.code = stockError.code
            member.message = stockError ? `${stockError.code}: ${stockError.message}` : error instanceof Error ? error.message : 'Stock action failed'
          }
        }
        touched.push(...unitRows); delete stock.deferredRow
      }
      after = record.row_number; day = record.day; unitsDispatched++
    }
  }
  budget.reserve = 2
  stock.dispatchAfterRow = after
  if (reconcile) stock.dispatchAfterDay = day
  await persistStockResults(db, jobId, touched, touchedGroupIndex)
  if (!moreRows && !deferred) stock.phase = 'finalize'
  await saveChunkState(db, jobId, cursor, state)
  if (unitsDispatched) await showWrittenRows(env, db, 'stock_actions')
  await dispatchImportWork(env, { jobId, kind: 'apply' })
  return { applied: 0, failed: 0 }
  }
  // Noted while the rows are here: they are cleaned up a day later, and the same rows may come again after that.
  await noteWrittenSheetRows(db, jobId)
  budget.reserve = 7 // failure status2, lease release2 and raw cache fallback up to3.
  // Raw cache helpers bypass this adapter: charge their traced maximum before invoking them.
  budget.used += 3
  budget.reserve = 4
  // Done — same refresh + finalize tail as single-pass.
  await bumpVersion(env, 'products').catch(() => {})
  await broadcast(env, 'products', { action: 'import', jobId }).catch(() => {})
  await broadcast(env, 'inventory', { action: 'import', jobId }).catch(() => {})
  await broadcast(env, 'sales', { action: 'import', jobId }).catch(() => {})
  sw.lap('cacheInvalidateMs')
  await saveChunkState(db, jobId, cursor, state)
  // Same D6b tail as the single-pass path -- runs once, on the final
  // continuation window only, after every created child row exists.
  const contJobRow = await db.prepare(`SELECT started_at FROM import_jobs WHERE id = @id`).get<{ started_at: string | null }>({ id: jobId })
  const unifiedGroupCount = contJobRow?.started_at ? await unifyTouchedProductGroups(db, contJobRow.started_at) : 0
  const outcome = await finalizeImportApply(env, db, jobId, totalRows, state.startedAtMs ?? startedAtMs, sw.marks, queueLatencyMs, 0, unifiedGroupCount)
  console.log('[import-timing] stock-action apply done', jobId, outcome)
  return outcome
}

// D1 has its own per-transaction CPU-time budget, separate from the Worker's
// own cpu_ms limit. db.batch() sends every statement as ONE atomic SQLite
// transaction (see db.ts) -- fine for a small edit, but a large products
// import can produce up to 3 statements per row (INSERT/UPDATE + branch_stock
// upsert + stock_quantity aggregate recompute), so an 11,896-row import was
// building a single ~35,000-statement transaction. That blew past D1's CPU
// budget and came back as "D1_ERROR: D1 DB exceeded its CPU time limit and
// was reset" -- the exact failure this fixes. Splitting into smaller
// sequential batches keeps each one comfortably inside the budget; this runs
// inside the queue consumer (queue.ts), not an HTTP request, so the extra
// wall-clock time from multiple round trips is not a problem.
// Trade-off: the whole import is no longer one atomic transaction -- a
// failure partway through leaves earlier chunks committed. That's still
// strictly better than today's behavior, where a CPU-limit reset can also
// leave partial writes (D1 resets the *connection*, not necessarily
// everything already flushed) with no way to finish the job at all.
const D1_IMPORT_BATCH_CHUNK_SIZE = 300 // statements per db.batch() call, not rows -- a products row can be 1-3 statements, so this is roughly 100-300 rows/chunk depending on import type. Lower this further if very large imports still hit the CPU-time error.
// Historical receipts are independent, records-only transactions. The
// writer gives every receipt a deterministic client_request_id and an
// import_sales_commits seal, so bounded concurrency is both retry-safe and
// much faster than paying D1 network latency one receipt at a time.
export const HISTORICAL_SALES_IMPORT_CONCURRENCY = 12

// onChunkDone (optional) fires after each chunk commits, with how many of
// the total statements are done so far -- used by runImportApply's main
// apply call to write a real, growing import_jobs.processed_rows as the
// import proceeds instead of only at the very end. Statement count is
// converted to an approximate row count by the caller (a row can be 1-3
// statements, so this is proportional, not exact -- still monotonically
// increasing and correct at completion, which is what the tracker's
// progress bar needs).
export function isD1CpuLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error || '')
  // The other backend says it by code. An unknown outcome is never split: the first half could apply twice.
  if (error instanceof Error && error.name === 'SqlError') {
    const code = (error as { code?: unknown }).code
    return code === 'too_large' || (code !== 'outcome_unknown' && /tim(?:ed?)?[ -]?out|SQLITE_INTERRUPT|interrupted/i.test(message))
  }
  return /CPU time limit|D1_ERROR/i.test(message)
}

export async function runD1BatchInChunks(
  db: D1Compat,
  statements: Array<{ sql: string; params: Record<string, unknown> }>,
  chunkSize: number = D1_IMPORT_BATCH_CHUNK_SIZE,
  onChunkDone?: (doneStatements: number, totalStatements: number) => Promise<void> | void,
): Promise<void> {
  for (let offset = 0; offset < statements.length; offset += chunkSize) {
    const chunk = statements.slice(offset, offset + chunkSize)
    try {
      await db.batch(chunk)
    } catch (error) {
      // D1_IMPORT_BATCH_CHUNK_SIZE is a fixed guess at what fits the CPU
      // budget -- it's usually right, but a chunk with an unusually
      // write-heavy mix of statements (e.g. more branch_stock upserts than
      // typical) can still blow it. Rather than let that fail the whole
      // job (leaving whatever's already committed stranded and forcing a
      // full retry-from-scratch of this window), split just this
      // over-budget chunk in half and retry each half -- bounded to a few
      // splits so a chunk that's failing for some other reason doesn't
      // spin recursively down to batches of size 1.
      if (!isD1CpuLimitError(error) || chunk.length <= 1) throw error
      const mid = Math.ceil(chunk.length / 2)
      const firstHalf = chunk.slice(0, mid)
      const secondHalf = chunk.slice(mid)
      // chunkSize = the half's own length, so each half is attempted as a
      // single batch first and only splits further (recursively) if it
      // fails again -- not pre-split down to 1 up front.
      await runD1BatchInChunks(db, firstHalf, firstHalf.length, onChunkDone ? (done) => onChunkDone(offset + done, statements.length) : undefined)
      await runD1BatchInChunks(db, secondHalf, secondHalf.length, onChunkDone ? (done) => onChunkDone(offset + mid + done, statements.length) : undefined)
      continue
    }
    if (onChunkDone) await onChunkDone(Math.min(offset + chunk.length, statements.length), statements.length)
  }
}

// Group-atomic sibling of runD1BatchInChunks (Part-77, pipelines audit):
// every inner array is a set of statements that must land in the SAME
// db.batch() call -- used for the additive apply writes whose redelivery
// guard rides in the group, so "guard present" can never disagree with
// "stock applied". Packs whole groups up to chunkSize statements per batch,
// and the CPU-limit split recurses at GROUP boundaries, never through the
// middle of one; a single group that alone blows the budget re-throws
// (splitting it would break exactly the atomicity this exists for -- real
// groups here are <= ~6 statements).
export async function runD1BatchGroupsInChunks(
  db: D1Compat,
  groups: Array<Array<{ sql: string; params: Record<string, unknown> }>>,
  chunkSize: number = D1_IMPORT_BATCH_CHUNK_SIZE,
  stockWrites: boolean = false,
): Promise<void> {
  const statementLimit = stockWrites ? chunkSize - stockTransactionStatementCount(0) : chunkSize
  const packs: Array<typeof groups> = []
  let pack: typeof groups = []
  let packSize = 0
  for (const group of groups) {
    if (!group.length) continue
    if (stockWrites && stockTransactionStatementCount(group.length) > chunkSize) throw new Error('import_stock_group_statement_budget_exceeded')
    if (packSize + group.length > statementLimit && pack.length) {
      packs.push(pack)
      pack = []
      packSize = 0
    }
    pack.push(group)
    packSize += group.length
  }
  if (pack.length) packs.push(pack)
  for (const packedGroups of packs) {
    try {
      if (stockWrites) await executeStockTransaction(db, packedGroups.flat(), 'retry')
      else await db.batch(packedGroups.flat())
    } catch (error) {
      if (!isD1CpuLimitError(error) || packedGroups.length <= 1) throw error
      const mid = Math.ceil(packedGroups.length / 2)
      await runD1BatchGroupsInChunks(db, packedGroups.slice(0, mid), chunkSize, stockWrites)
      await runD1BatchGroupsInChunks(db, packedGroups.slice(mid), chunkSize, stockWrites)
    }
  }
}

// Chunked + resumable, mirroring runImportAnalyze above -- see migration
// 0011's header. Reclassifies each window fresh against LIVE database
// state (not analyze's cached results) because decisions/policy_json can
// change after the last analyze, same reasoning the original single-shot
// version already documented. A useful side effect of reclassifying
// against live state per chunk: a product/contact/branch an EARLIER chunk
// of this same run just created is already committed and visible to a
// LATER chunk's classify pass, so it naturally resolves as an update
// instead of a duplicate create -- no separate cross-chunk dedup bookkeeping
// needed beyond the existing in-window same-batch dedup below (which only
// has to cover duplicates within one ~150-row window, same as it always
// covered duplicates within one batch).
export class ProductReplacementIncompleteError extends Error {
  readonly code = 'product_replacement_incomplete'
  readonly status = 409
  constructor() {
    super('Product replacement cannot remove omitted products while source rows failed. Earlier successful rows remain applied. Start a corrected replacement import to finish.')
    this.name = 'ProductReplacementIncompleteError'
  }
}

// Owner ruling 17 (13 Oct): a row the operator skipped in a replace-all import
// keeps its matched product -- a skipped row is never deactivated. The ids come
// from the apply-phase row log (import_job_rows, the staging database), which
// records `existingId` for every row the run classified, skipped or not. Both
// ways of skipping land here: the reviewer's per-row decision
// (decisionsByRowNumber) and the `skip_row` mode baked into the row's `_action`.
// A skipped row that matched nothing (it would have created a product) has no
// existingId and keeps nothing. One entry per skipped row that matched a
// product (a product skipped twice appears twice, so the length is the row
// count the summary reports). Pure read; the deactivation itself is
// finalizeProductReplacement.
export async function readSkippedProductIds(db: D1Compat, jobId: string): Promise<number[]> {
  const rows = await db.staging.prepare(`SELECT CAST(json_extract(result_json, '$.existingId') AS INTEGER) AS id
      FROM import_job_rows
      WHERE job_id = @id AND phase = 'apply' AND action = 'skip' AND json_extract(result_json, '$.existingId') IS NOT NULL`)
    .all<{ id: number | null }>({ id: jobId })
  return rows.map((row) => Number(row.id)).filter((id) => Number.isSafeInteger(id) && id > 0)
}

// Every product the apply rows NAME: the matched id of each row whose action is
// 'update' or 'skip'. This -- not updated_at -- is what decides membership in a
// replace-all file, and which product groups a re-import has to look at again:
// an unchanged row is deliberately not rewritten (its updated_at no longer
// moves), so "was written by this run" is no longer a proof of "is in the file".
// `skipped` is the 'skip' subset, one entry per skipped row (the summary count);
// `named` is the de-duplicated union; `updated` is the de-duplicated ids that have
// at least one 'update' row. Only `updated` may scope group unification: a skipped
// row means "leave this product alone", so it must not pull its group into a rewrite.
// Pure read of the staging row log.
export async function readNamedProductIds(db: D1Compat, jobId: string): Promise<{ named: number[]; skipped: number[]; updated: number[] }> {
  const rows = await db.staging.prepare(`SELECT CAST(json_extract(result_json, '$.existingId') AS INTEGER) AS id, action
      FROM import_job_rows
      WHERE job_id = @id AND phase = 'apply' AND action IN ('update', 'skip') AND json_extract(result_json, '$.existingId') IS NOT NULL`)
    .all<{ id: number | null; action: string }>({ id: jobId })
  const valid = rows.map((row) => ({ id: Number(row.id), action: row.action })).filter((row) => Number.isSafeInteger(row.id) && row.id > 0)
  return { named: [...new Set(valid.map((row) => row.id))], updated: [...new Set(valid.filter((row) => row.action === 'update').map((row) => row.id))], skipped: valid.filter((row) => row.action === 'skip').map((row) => row.id) }
}

/** What "replace all" would remove, from the read of the file: every product on sale that no row matched, and how many of them
 * hold stock (one of those refuses the whole removal). Null for any other import. */
export async function previewProductReplacement(db: D1Compat, job: Record<string, unknown>): Promise<{ remove: number; with_stock: number } | null> {
  if (job.type !== 'products' || getProductImportMode(job.policy_json as string) !== 'replace_all') return null
  const matched = await db.staging.prepare(`SELECT DISTINCT CAST(json_extract(result_json, '$.existingId') AS INTEGER) AS id FROM import_job_rows
      WHERE job_id = @id AND phase = 'analyze' AND action IN ('update', 'skip') AND json_extract(result_json, '$.existingId') IS NOT NULL`)
    .all<{ id: number }>({ id: String(job.id) })
  const row = await db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(${productHasStockSql()}), 0) AS stocked FROM products p
      WHERE p.is_active=1 AND p.id NOT IN (SELECT value FROM json_each(@keepIds))`)
    .get<{ n: number; stocked: number }>({ keepIds: JSON.stringify(matched.map((found) => Number(found.id))) })
  return { remove: Number(row?.n || 0), with_stock: Number(row?.stocked || 0) }
}

export async function finalizeProductReplacement(db: D1Compat, cutoff: string,
  context: { jobId?: string; actor?: { id: number | null; name: string | null }; keepProductIds?: number[] } = {},
): Promise<number> {
  // One JSON-array parameter rather than one placeholder per id: a catalog-sized
  // keep list would blow past D1's bound-parameter ceiling.
  const keepIds = JSON.stringify([...new Set((context.keepProductIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))])
  const candidates = `p.is_active=1 AND (p.updated_at IS NULL OR p.updated_at < @cutoff) AND p.id NOT IN (SELECT value FROM json_each(@keepIds))`
  const params = { cutoff, keepIds, jobId: context.jobId ?? null, actorId: context.actor?.id ?? null, actorName: context.actor?.name ?? null }
  try {
    const result = await executeStockTransaction(db, [
      { sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM products p WHERE ${candidates} AND ${productHasStockSql()})
          THEN json_extract('[]','$[product_has_stock]') ELSE 1 END`, params: { cutoff, keepIds } },
      { sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,details,table_name,record_id,new_value)
          SELECT @actorId,@actorName,'delete','product',p.id,
            json_object('source','replace_all','importJobId',@jobId,'cutoff',@cutoff,'productName',p.name,
              'membership','removed','priorMembership','present'), 'product',p.id,NULL
          FROM products p WHERE ${candidates}`, params },
      removalHistoryStatement(REPLACE_REMOVAL_APPLIER, 'Removed by a replace-all import', { sql: `SELECT p.id FROM products p WHERE ${candidates}`, params: { cutoff, keepIds } },
        { id: context.actor?.id ?? null, name: context.actor?.name ?? null }),
      { sql: `UPDATE products SET is_active=0,updated_at=CURRENT_TIMESTAMP
          WHERE is_active=1 AND (updated_at IS NULL OR updated_at < @cutoff) AND id NOT IN (SELECT value FROM json_each(@keepIds))`, params: { cutoff, keepIds } },
    ], 'retry')
    return Number(result[3]?.meta?.changes || 0)
  } catch (error) { throw productStockGuardError(error) || error }
}

/**
 * What is written shows at once, also while the rest of the file runs or when it stops half-way: cached lists follow this
 * version. It costs up to 3 calls past the adapter; without room for them the next window, or the end, shows the rows.
 */
async function showWrittenRows(env: Env, db: D1Compat, type: ImportType | undefined): Promise<void> {
  const budget = (db as BudgetDb)[STOCK_QUERY_BUDGET]
  if (budget?.enabled && budget.used + 3 > budget.limit - 4) return
  if (budget) budget.used += 3
  try {
    if (type === 'customers') await bumpVersion(env, 'customers')
    else if (type === 'suppliers') await bumpVersion(env, 'suppliers')
    else if (type === 'delivery_contacts') await bumpVersion(env, 'delivery_contacts')
    else if (type) await bumpVersion(env, 'products')
  } catch {
    // The rows are written either way, and what stopped a file must reach the person as it is.
  }
}

export function productImportStockStatements(productId: number, active: unknown, existing: boolean) {
  assertProductStatusInput({ is_active: active })
  return existing ? [productStockGuardStatement([productId], 'active')] : []
}

export async function runImportApply(env: Env, jobId: string, queueLatencyMs?: number, attempt?: number): Promise<{ applied: number; failed: number }> {
  const fencedDb = await getImportFencedDb(env)
  const callCounting = await callCountingForImports(env)
  const db = stockQueryBudgetDb(fencedDb, getPlanLimits(env).d1QueriesPerInvocation, callCounting ? 2 : 1, callCounting) // ON: the switch read was one more call
  // Same per-request shadow as runImportAnalyze -- see its comment -- and
  // the same redelivery back-off.
  const limits = getPlanLimits(env)
  const chunkRows = chunkRowsForAttempt(limits.rowsPerImportChunk, attempt)
  const sw = makeStopwatch()
  const jobRow = await db.prepare(`SELECT status, cancel_requested, started_at FROM import_jobs WHERE id = @id`).get<{ status: string; cancel_requested: number; started_at: string | null }>({ id: jobId })
  if (!jobRow) throw new Error('Import job not found')
  // See runImportAnalyze's identical check + isFreshImportRun's comment --
  // a crashed chunk's retry lands here with status='failed' (markJobFailed
  // already ran before the re-throw), not 'applying', so that has to be
  // checked for explicitly rather than assumed to still look like a
  // continuation.
  const isFreshStart = isFreshImportRun(jobRow.status, 'applying')

  // Claim the job before touching a chunk. If another invocation holds it --
  // an at-least-once redelivery, or a retry overlapping the run it retries --
  // return without processing. Deliberately NOT an error: the holder is
  // making progress, so this message has nothing left to do and must ack
  // rather than retry, or it would spin against a healthy run.
  const leaseToken = await acquireImportLease(db, jobId, jobRow.status, 'applying')
  if (!leaseToken) {
    console.log('[import] skipping changed, wrong-phase or already claimed delivery', jobId)
    // Zero applied, zero failed -- honest for an invocation that did
    // nothing. The holder reports the real totals when it finishes.
    return { applied: 0, failed: 0 }
  }

  let replacementFinalizing = false
  let runningType: ImportType | undefined
  try {
    // Cancellation is already an authoritative request to perform no import
    // work. Honor it without requiring a now-stale approving actor; the only
    // write here is the terminal job status itself.
    if (jobRow.cancel_requested) {
      await db.prepare(`UPDATE import_jobs SET status = 'cancelled', phase = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = @id`).run({ id: jobId })
      // S-uploads: a cancelled job's temporary import file goes now.
      await purgeImportIncomingFiles(env, db, jobId)
      return { applied: 0, failed: 0 }
    }
    const job = await db.prepare(`SELECT id, type, policy_json, summary_json FROM import_jobs WHERE id = @id`).get<ImportApplyJob>({ id: jobId })
    if (!job) throw new Error('Import job not found')
    runningType = job.type
    // The HTTP approval/retry request is only the enqueue boundary. A role
    // can be edited or revoked while the message waits, and every later
    // chunk is a fresh queue invocation. Resolve the persisted approving
    // actor from live users/roles before this invocation changes job/chunk
    // state or composes any catalog, stock, sales, or image write.
    const authority = await assertCurrentImportApplyAuthority(env, job, db)
    const productWriteDb = withProductImportCommitAuthority(db, job, authority.actor)
    const importCostActor = { id: actorId(authority.actor), name: actorSnapshot(authority.actor) }
    if (job.type === 'stock_actions' && !env.IMPORT_QUEUE) {
      throw Object.assign(new Error('Stock imports are temporarily unavailable. Ask an administrator to check the import service, then retry this job. Saved stock actions will not be applied again.'), { code: 'import_queue_required' })
    }
    if (jobRow.status !== 'applying') {
      // Reclaim 'applying' status on every entry that isn't already an
      // in-progress continuation -- see runImportAnalyze's identical block
      // for why (covers both a genuine fresh start and a resume after a
      // transient-error retry).
      await db.prepare(`UPDATE import_jobs SET status = 'applying', phase = 'applying', started_at = COALESCE(started_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP WHERE id = @id`).run({ id: jobId })
    }
    if (isFreshStart) {
      await resetChunkState(db, jobId, 'apply', job.type)
    }
    // Unified stock actions have their own dedicated, isolated apply path --
    // each add/sale/create is committed by stockActionCommit.ts's atomic,
    // idempotent, oversell-proof writer. It deliberately never reaches the
    // generic (products/sales-shaped) tail of this function below, which
    // would mutate sales tables with the wrong row shape. Returns here with
    // its own {applied, failed}; the lease is released in the shared finally.
    if (job.type === 'stock_actions') {
      return await applyStockActionsJob(env, db, jobId, job.policy_json, sw, queueLatencyMs, authority.actor, !authority.allowProductStockWrites, !authority.allowProductPriceWrites)
    }

    const stillMaterializing = await ensureSourceRowsMaterialized(env, db, jobId, 'apply')
    if (stillMaterializing) {
      sw.lap('materializeChunkMs')
      console.log('[import-timing] apply materialize chunk', jobId, sw.marks)
      return { applied: 0, failed: 0 }
    }

    const totalRows = await db.staging.prepare(`SELECT COUNT(*) AS n FROM import_job_source_rows WHERE job_id = @id`).get<{ n: number }>({ id: jobId })
    sw.lap('fetchAndParseMs') // now a COUNT + the getChunkState read below, not a full re-parse -- see ensureSourceRowsMaterialized above
    if (!totalRows?.n) throw new Error('No CSV file uploaded for this job')
    const { cursor, state } = await getChunkState(db, jobId)
    const decisions = getDecisionMap(job.policy_json)

    // Same SQL windowing the analyze path uses -- only this chunk's groups,
    // not the whole file re-partitioned on every invocation.
    const isSalesJob = job.type === 'sales'
    const totalUnits = isSalesJob ? await countSalesGroups(db, jobId) : totalRows.n
    const groupEntries = isSalesJob
      ? await readSalesGroupWindow(db, jobId, decisions, cursor, chunkRows)
      : null

    let imageMatchCache = state.imageMatch
    let deniedImagePaths: Map<number, string> | undefined
    if (job.type === 'products' && authority.allowProductImageWrites && !imageMatchCache && shouldWireImages(job.policy_json)) {
      const allRows = await readAllMaterializedRows(db, jobId, decisions)
      imageMatchCache = await computeAndCacheImageMatch(db, jobId, allRows, job.policy_json, cursor, state)
    } else if (job.type === 'products' && !authority.allowProductImageWrites && shouldWireImages(job.policy_json)) {
      // Compute the current invocation's effective paths without caching or
      // renaming anything. The result is used only to decide whether this
      // chunk contains a real image mutation after authority was revoked.
      const allRows = await readAllMaterializedRows(db, jobId, decisions)
      deniedImagePaths = (await computeImportImageMatch(db, jobId, allRows, job.policy_json)).rowImagePaths
    }

    if (cursor === 0 && job.type === 'products' && authority.allowProductImageWrites
      && imageMatchCache?.hasRenamePlan && !imageMatchCache.renameComplete) {
      const renamePlanEntries = await readImageRenamePlan(db, jobId)
      const renameRows = await db.prepare(`SELECT f.id, f.file_asset_id, f.original_name, a.original_name AS asset_name
        FROM import_job_files f LEFT JOIN file_assets a ON a.id=f.file_asset_id
        WHERE f.job_id = @jobId AND f.kind = 'image'`)
        .all<{ id: number; file_asset_id: number | null; original_name: string; asset_name: string | null }>({ jobId })
      const fileByJobFileId = new Map(renameRows.map((r) => [r.id, r]))
      const renameGroups: ImportStatement[][] = []
      for (const [fileId, newName] of renamePlanEntries) {
        const file = fileByJobFileId.get(Number(fileId))
        if (file?.original_name === newName && (!file.file_asset_id || file.asset_name === newName)) continue
        const group: ImportStatement[] = [{
          sql: `UPDATE import_job_files SET original_name = @name WHERE id = @id`,
          params: { id: fileId, name: newName },
        }]
        const assetId = file?.file_asset_id
        if (assetId) {
          group.push({
            sql: `UPDATE file_assets SET original_name = @name WHERE id = @id`,
            params: { id: assetId, name: newName },
          })
        }
        renameGroups.push(group)
      }
      await runD1BatchGroupsInChunks(productWriteDb, renameGroups)
      imageMatchCache.renameComplete = true
    }
    sw.lap('imageRenameMs')

    // Already windowed by readSalesGroupWindow's LIMIT/OFFSET -- slicing by
    // `cursor` again here would window it twice and skip whole receipts.
    const windowEntries = groupEntries
    const windowRows = windowEntries ? windowEntries.flatMap(([, rows]) => rows) : await readMaterializedWindow(db, jobId, cursor, chunkRows, decisions, job.type)
    const windowUnitCount = windowEntries ? windowEntries.length : windowRows.length
    const groupIndexByRowNumber = windowEntries
      ? new Map(windowEntries.flatMap(([, rows], i) => rows.map((r) => [r._rowNumber, cursor + i] as const)))
      : undefined

    const rowImagePaths = authority.allowProductImageWrites && imageMatchCache
      ? await readRowImagePaths(db, jobId, windowRows)
      : deniedImagePaths
    let results = job.type === 'products'
      ? await classifyProducts(db, windowRows, jobId, job.policy_json, rowImagePaths, await readJudgedModes(db, jobId, windowRows))
      : await classifyRows(db, job.type, windowRows, jobId, job.policy_json, true)
    for (const result of results) {
      const decision = decisions[String(result.rowNumber)]
      if (decision?.action === 'skip') result.action = 'skip'
    }
    // Redelivery guard for the ADDITIVE apply writes (Part-77, pipelines
    // audit): the queue is at-least-once and this chunk is NOT one atomic
    // transaction (runD1BatchInChunks splits it), so a redelivered or
    // crash-retried chunk used to re-run every merge_stock/override_add
    // branch_stock increment and every inventory movement/stock delta --
    // double-applying stock. Each such row's writes now travel as ONE group
    // (runD1BatchGroupsInChunks -- never split across batches) together
    // with a guard row in import_stock_action_guards, the same generic
    // (job_id, action_key, guard_key) ledger the stock-action path already
    // seals its units with. A retry pre-reads the applied guard keys and
    // composes nothing for those rows; the guard's PRIMARY KEY is the
    // backstop if a read somehow races. Idempotent writes (field UPDATEs,
    // snapshot REPLACEs, creates -- which the signature ledger already
    // dedupes) stay in the plain `statements` path, re-runnable as before.
    // Read before the inventory rows are judged: a row an earlier attempt
    // already applied is not judged again against stock that includes it.
    const GENERIC_APPLY_GUARD_ACTION = 'generic_apply'
    const appliedRowGuards = new Set(
      (await db.prepare(`SELECT guard_key FROM import_stock_action_guards WHERE job_id = @id AND action_key = @ak`)
        .all<{ guard_key: string }>({ id: jobId, ak: GENERIC_APPLY_GUARD_ACTION })).map((g) => g.guard_key),
    )
    const rowResults = new Map<number, ImportRowResult>()
    const rowGuardStatement = (rowNumber: number) => withWrittenMark({
      sql: `INSERT INTO import_stock_action_guards (job_id, action_key, guard_key, guard_value) VALUES (@jobId, @actionKey, @guardKey, 1)`,
      params: { jobId, actionKey: GENERIC_APPLY_GUARD_ACTION, guardKey: `row:${rowNumber}` },
    }, rowNumber, rowResults.has(rowNumber) ? writtenRowOf(job.type, rowResults.get(rowNumber)!) : null)
    // For a file without a choice, on a shop with sales: this import put the stock there, so its later rows may add to it.
    const marksOwnStock = job.type === 'products' && statedProductImportMode(job.policy_json) === null
    const ownStockStatements = (productId: number, branchId: unknown) => (marksOwnStock && branchId != null ? [{
      sql: `INSERT OR IGNORE INTO import_stock_action_guards (job_id, action_key, guard_key, guard_value) SELECT @jobId, @actionKey, @guardKey, 1 WHERE EXISTS (SELECT 1 FROM sales)`,
      params: { jobId, actionKey: GENERIC_APPLY_GUARD_ACTION, guardKey: `own:${productId}:${Number(branchId)}` },
    }] : [])
    const nowIso = new Date().toISOString()
    if (job.type === 'products' || job.type === 'inventory') {
      // Asked again: another file may have written the same rows since this one was looked at.
      const isOwn = (rowNumber: number) => appliedRowGuards.has(`row:${rowNumber}`) || appliedRowGuards.has(`made:${rowNumber}`)
      await leaveOutWrittenRows(db, { id: jobId, type: job.type, policy: parsePolicyObject(job.policy_json) }, results, PRODUCT_IMPORT_HISTORY_COLUMNS, isOwn, await readShownWrittenRows(db, jobId, results.map((result) => result.rowNumber)))
      if (job.type === 'inventory') await noteUnchangedCounts(db, jobId, GENERIC_APPLY_GUARD_ACTION, results, isOwn)
    }
    if (job.type === 'inventory') {
      // Identity/availability is still revalidated against live state, but
      // historical valuation is the snapshot the operator reviewed. Do not
      // let a catalogue edit between Analyze and Apply silently change it.
      results = await preserveAnalyzedInventoryCostSnapshots(db, jobId, results, appliedRowGuards)
    }
    // A part that is handed over again is judged against what its first run wrote. A row that added its stock stays one
    // that adds (its cost is the stored one now), and a row that made its product does not meet it: neither writes again.
    const madeItsProduct = (result: ImportRowResult) => appliedRowGuards.has(`made:${result.rowNumber}`)
    if (job.type === 'products') {
      for (const result of results) {
        if (result.action === 'update' && result.plannedMode !== 'override_add' && appliedRowGuards.has(`row:${result.rowNumber}`)) result.plannedMode = 'merge_stock'
        if (!result.existingId || !madeItsProduct(result)) continue
        Object.assign(result.data, { __importAssignedId: result.existingId })
        Object.assign(result, { action: 'create', existingId: null, plannedMode: undefined, unused: undefined, code: undefined, message: null, changes: {} })
      }
    }
    for (const result of results) rowResults.set(result.rowNumber, result)
    if (['customers', 'suppliers', 'delivery_contacts'].includes(job.type)) {
      const unresolvedTarget =results.find((result) => result.action === 'error' && result.contactMatchTargetInvalid)
      if (unresolvedTarget) {
        throw fileRefusal(new Error(`Contact import row ${unresolvedTarget.rowNumber} has an ambiguous or changed merge target. Review the row again before applying.`))
      }
    }
    if (['customers', 'suppliers', 'delivery_contacts'].includes(job.type)) {
      applyContactImportActionGates(results, authority.allowContactCreates, authority.allowContactUpdates)
    }
    if (job.type === 'products' && !authority.allowProductImageWrites) {
      if (await productImportResultsChangeImages(db, results, job.policy_json)) {
        throw new ImportApplyAuthorizationError('products:image', 'The user who authorized this import no longer has permission to change product images.')
      }
      // This invocation's effective results resolve to unchanged images.
      // Remove the field anyway: equality is
      // permission to continue the non-image import, not permission to
      // rewrite an alias-equivalent path or touch image bookkeeping.
      stripProductImportImageFields(results)
    }
    if (job.type === 'products' && !authority.allowProductSupplierWrites) {
      if (await productImportResultsChangeSupplier(db, results, job.policy_json)) {
        throw new ImportApplyAuthorizationError('products:supplier', 'The user who authorized this import does not have permission to change product suppliers.')
      }
      await lockProductImportSupplier(db, results, job.policy_json)
    }
    if (job.type === 'products' && !authority.allowProductPriceWrites) {
      if (await productImportResultsChangePrice(db, results, job.policy_json)) {
        throw new ImportApplyAuthorizationError('products:price', 'The user who authorized this import does not have permission to change product prices.')
      }
      await lockProductImportPrice(db, results, job.policy_json)
    }
    // Products and inventory files; a stock-actions file is gated where its plans are dispatched.
    if (!authority.allowProductStockWrites) {
      if (await importResultsChangeStock(db, job.type, results, job.policy_json)) {
        throw new ImportApplyAuthorizationError('inventory:adjust', 'The user who authorized this import does not have permission to adjust stock.')
      }
    }
    sw.lap('classifyChunkMs')

    // Replace mode (column-level) -- job-level choice, computed once per
    // chunk rather than re-parsed per row. Only meaningful for a products
    // job; every other job type keeps its existing per-row plannedMode
    // behavior untouched, same scoping 'replace_all' already uses just
    // below in this same function.
    const productImportMode = job.type === 'products' ? getProductImportMode(job.policy_json) : 'merge'
    const productReplaceColumns = productImportMode === 'replace_columns' ? getProductImportReplaceColumns(job.policy_json) : []

    const candidateRows = results.filter(r => r.action === 'create' || r.action === 'update')
    const productInboundQuantity = (row: ImportRowResult): number => {
      const d = row.data as Record<string, unknown>
      if (job.type === 'inventory') return Math.max(0, Number(d.signedQuantity) || 0)
      if (row.action === 'create') return Number(d.stock_quantity) || 0
      if (productImportMode === 'fill_blank' || productImportMode === 'replace_columns' || row.plannedMode === 'override_replace') return 0
      return d.branch_id_explicit && d.branch_id != null ? Number(d.stock_quantity) || 0 : 0
    }
    if (job.type === 'products' || job.type === 'inventory') {
      const ids = candidateRows.map(r => Number(job.type === 'products' ? r.existingId : (r.data as Record<string, unknown>).product_id)).filter(id => Number.isSafeInteger(id) && id > 0)
      const inactive = new Set((await db.prepare(`SELECT id FROM products WHERE is_active IS NOT 1
        AND id IN (SELECT value FROM json_each(@ids))`).all<{ id: number }>({ ids: JSON.stringify(ids) })).map(row => Number(row.id)))
      for (const r of candidateRows) {
        const d = r.data as Record<string, unknown>
        const id = Number(job.type === 'products' ? r.existingId : d.product_id)
        const incoming = productInboundQuantity(r)
        if ((job.type === 'products' && r.action === 'update' && inactive.has(id))
          || (incoming > 0 && inactive.has(id))) {
          r.action = 'error'; r.code = PRODUCT_HAS_STOCK_CODE; r.message = `${PRODUCT_HAS_STOCK_CODE}: ${PRODUCT_HAS_STOCK_MESSAGE}`
        }
      }
    }
    // AL-STOCK B: an inventory Remove / Set row moves the lots, branch_stock,
    // the product total and its movement together. Planned before `actionable`
    // is fixed, so a row the branch can no longer cover becomes a row error.
    const inventoryStockPlan = job.type === 'inventory'
      ? await planInventoryImportStockGroups(db, candidateRows.filter((r) => r.action === 'create'
          && (r.data as Record<string, unknown>).inventory_receipt_plan_version !== INVENTORY_RECEIPT_PLAN_VERSION
          && !appliedRowGuards.has(`row:${r.rowNumber}`)), rowGuardStatement, nowIso)
      : null
    for (const { row, code, message, params } of inventoryStockPlan?.refused ?? []) refuseInventoryRow(row, code, message, undefined, params)
    const actionable = results.filter((r) => r.action === 'create' || r.action === 'update')
    let importWriteDb = productWriteDb
    // CUTOVER-LR: rows addressed to a retired branch and landed on the branch the operator confirmed re-prove that
    // pair in every write batch. Empty while every branch is active (the guarded batches are then unchanged).
    const branchRedirects = importRowRedirectGuards(actionable, job.type === 'sales')
    if (job.type === 'products' || job.type === 'inventory' || job.type === 'sales') {
      await validateResolvedImportBranches(db, actionable, { sells: job.type === 'sales' })
      if ((job.type === 'products' || job.type === 'inventory') && actionable.length) {
        importWriteDb = withCanonicalImportBranchWriteGuard(productWriteDb, actionable.map((result) => Number((result.data as Record<string, unknown>).branch_id)), branchRedirects)
      }
      // Sales line items are nested one level deeper (data.items[]), each
      // carrying its own copy of the same validated order-level branch_id.
      if (job.type === 'sales') {
        for (const r of actionable) {
          const d = r.data as Record<string, unknown> & { branch_id: number | null; items: Array<Record<string, unknown>> }
          for (const item of d.items) item.branch_id = d.branch_id
        }
      }
    }
    sw.lap('resolveBranchesMs')

    const statements: Array<{ sql: string; params: Record<string, unknown> }> = []
    const guardedGroups: Array<Array<{ sql: string; params: Record<string, unknown> }>> = []
    // Product catalog + stock/batch statements for one imported row must
    // stay in one D1 batch. Besides preserving the row's own invariants,
    // this prevents a branch identity change between a product INSERT and
    // its branch_stock/batch writes from leaving a half-applied row.
    const productStatementGroups: Array<Array<{ sql: string; params: Record<string, unknown> }>> = []
    let productSeedBranchIds: number[] = []
    // 9.2 (Part 421): each in-file auto-merge (a later create row folding
    // into an earlier row's product via the identity signature) is
    // RECORDED -- the losing row's original values were previously
    // invisible the moment the fold happened. Filled by the products
    // in-batch dedupe below; written after the product INSERTs so the
    // counter lands on a row that exists.
    const autoMergeRecords: Array<{ productId: number; rowNumber: number; losingJson: string }> = []
    const snapshotLosingRow = (row: Record<string, unknown>): string => {
      const clean: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(row)) {
        // internal plumbing keys and derived search columns are noise, not
        // "details the first row's win erased"
        if (key.startsWith('__') || key === 'name_normalized' || key === 'unit_normalized' || key === 'brand_compact') continue
        if (value == null || value === '') continue
        clean[key] = value
      }
      return JSON.stringify(clean)
    }

    if (job.type === 'products') {
      // New product ids are pre-allocated here (rather than relying on
      // last_insert_rowid() inside the batch) because D1's batch() sends
      // every statement to run atomically as one transaction, but doesn't
      // document per-statement last_insert_rowid() visibility across that
      // batch the way a single sequential SQLite connection would -- see
      // db.ts's own "no interleaving reads and writes" comment on batch().
      // Pre-allocating avoids depending on that and keeps this a single
      // atomic batch (needed for import speed -- no per-row awaits).
      // Scoped to THIS chunk's actionable rows -- a duplicate against an
      // EARLIER chunk's row is already caught above (fresh classify sees
      // the earlier chunk's committed insert as an existing match), so
      // this in-batch map only needs to catch duplicates within the
      // current ~150-row window, exactly like it always caught duplicates
      // within one batch pre-chunking.
      const createRows = actionable.filter((r) => !(r.action === 'update' && r.existingId) && !madeItsProduct(r))
      let nextProductId = 0
      if (createRows.length) {
        const maxIdRow = await db.prepare(`SELECT COALESCE(MAX(id), 0) AS maxId FROM products`).get<{ maxId: number }>()
        nextProductId = maxIdRow?.maxId || 0
      }
      // Multi-branch stores' CSVs only ever name ONE branch per row (a
      // product's warehouse export names "Warehouse", its shop export names
      // "Shop" -- there's no per-row "and also 0 everywhere else" column).
      // Without this, a brand-new imported product ended up with a
      // branch_stock row ONLY at the branch its row happened to name --
      // every other active canonical branch had no row at all, which every
      // branch-filtered view (Products/Inventory/POS) reads as "not
      // tracked here", not as "0 in stock here" (see
      // seedBranchStockForNewProduct in productWrites.ts, which already
      // fixes this same gap for the manual Add Product form -- this
      // mirrors that fix for the bulk-import create path, which never
      // called it). Fetched once per chunk, after the selected canonical
      // branch ids have been revalidated.
      if (createRows.length) {
        const rows = await db.prepare(`SELECT ${IMPORT_BRANCH_COLUMNS_SQL} FROM branches WHERE is_active = 1`).all<CanonicalImportBranchRow>()
        const index = indexCanonicalImportBranches(rows)
        productSeedBranchIds = [...index.byRole.values()]
          .flatMap((matches) => matches.length === 1 ? [Number(matches[0].id)] : [])
      }
      // Same pre-allocation reasoning as nextProductId above, for the
      // product_batches row each new-product-with-stock create statement
      // below also inserts -- see that statement's own comment for why a
      // batch record gets created at all.
      let nextBatchId = 0
      // 'merge_stock'/'override_add' update rows (see the write loop below)
      // also insert a product_batches row, same pre-allocation reasoning as
      // the create path -- so they need to be counted here too, not just
      // createRows.length, or two such rows in the same chunk would both
      // try to claim the same next id.
      const updateRowsNeedingBatch = actionable.filter((r) => r.action === 'update' && r.existingId
        && (r.plannedMode === 'merge_stock' || r.plannedMode === 'override_add' || !r.plannedMode))
      if (createRows.length || updateRowsNeedingBatch.length) {
        const maxBatchIdRow = await db.prepare(`SELECT COALESCE(MAX(id), 0) AS maxId FROM product_batches`).get<{ maxId: number }>()
        nextBatchId = maxBatchIdRow?.maxId || 0
      }
      // Receipt identity is product/date/entered price/override baseline,
      // shared with interactive receiving. Include inactive candidates so a
      // same-price receipt can reactivate its lot. Reserve new IDs in memory
      // across this chunk; no per-row database reads or unguarded late writes.
      const receiptProductIds = [...new Set(updateRowsNeedingBatch.map(row => Number(row.existingId)))]
      const receiptLots = new Map<number, ReceiptLotCandidate[]>()
      const receiptBaselines = new Map<number, number>()
      for (const ids of chunkForBinding(receiptProductIds)) {
        const clause = buildInClause('receiptProduct', ids)
        const lots = await db.prepare(`SELECT id, variant_product_id, batch_key, received_at, unit_cost_usd
          FROM product_batches WHERE variant_product_id IN (${clause.sql})`)
          .all<ReceiptLotCandidate & { variant_product_id: number }>(clause.params)
        for (const lot of lots) {
          const list = receiptLots.get(lot.variant_product_id) || []
          list.push(lot)
          receiptLots.set(lot.variant_product_id, list)
        }
        const baselines = await db.prepare(`SELECT product_id, baseline_batch_id FROM product_cost_entries
          WHERE id IN (SELECT MAX(id) FROM product_cost_entries WHERE product_id IN (${clause.sql}) GROUP BY product_id)`)
          .all<{ product_id: number; baseline_batch_id: number | null }>(clause.params)
        for (const baseline of baselines) receiptBaselines.set(baseline.product_id, Number(baseline.baseline_batch_id) || 0)
      }
      // Identity folding may merge catalog fields below; receipt evidence must
      // retain the sheet's own entered cost, not the merged product scalar.
      const receiptCosts = new Map(actionable.map(row => {
        const data = row.data as Record<string, unknown>
        return [row.rowNumber, Number(data.__costPriceUsdProvided) === 1
          ? (data.__receiptCostUsd ?? data.cost_price_usd) as number : null] as const
      }))
      const inBatchSignatureToId = new Map<string, { id: number; data: Record<string, unknown> }>()
      for (const r of createRows) {
        const d = r.data as Record<string, unknown> & { branch_id: number | null }
        const signature = productImportRowSignature(d as unknown as ProductImportSignatureInput)
        const earlier = inBatchSignatureToId.get(signature)
        if (earlier != null) {
          r.action = 'update'
          r.existingId = earlier.id
          // The product starts with everything the file says about it: the first row seeds the product and its lot, every
          // later one is an additive receipt, whatever its cost or received date (S4-17), never a figure that replaces the
          // one before. A receipt carries its row guard, so a part of the file that is handed over twice adds it once.
          r.plannedMode = 'merge_stock'
          // 9.2: snapshot the losing row's ORIGINAL values before the
          // pricing merge mutates it -- this record is the only place
          // they survive.
          autoMergeRecords.push({ productId: earlier.id, rowNumber: r.rowNumber, losingJson: snapshotLosingRow(d) })
          // This row was judged against the ones above it, so its details are what all of them came to. The product starts
          // with those: a row that adds its stock (merge_stock) writes no details of its own. Prices and cost merge below.
          for (const field of [...PRODUCT_REPLACE_COLUMNS, 'name_normalized', 'unit_normalized', 'brand_compact']) {
            if (field in d && !PRODUCT_MONEY_FIELD_SOURCES.some(([money]) => money === field)) earlier.data[field] = d[field]
          }
          // The identity rule's merge semantics (Part 388): when the twin
          // rows disagree on selling/wholesale price, the HIGHEST wins --
          // applied to BOTH rows' data, because the first row's INSERT and
          // this row's later UPDATE each write their own params and the
          // update runs last (statement order preserves row order). Selling
          // AND wholesale both max through resolveMergedPricing since S4-32.
          // Cost is the exception: it MEANS rather than maxes (S4-17), so both
          // resolvers are needed and neither may be dropped.
          const costMerge = resolveMergedCostDetail([earlier.data, d])
          const merged = {
            ...resolveMergedPricing([earlier.data, d]),
            ...costMerge.merged,
          }
          Object.assign(earlier.data, merged)
          Object.assign(d, merged)
          // Two rows of the SAME file whose costs are too far apart to average
          // (see resolveMergedCostDetail): the fold keeps the higher cost, and
          // the row that lost says so. `results` is persisted for the apply
          // phase right after this loop, so the warning reaches the import
          // report rather than dying with the local variable.
          for (const outlier of costMerge.outliers) {
            r.warnings = [...(r.warnings || []), costOutlierWarning(outlier)]
          }
          // `message` is the joined human form of `warnings` everywhere else
          // (see classifyProducts' row result), and several readers show it
          // directly -- keep the two in step rather than leaving a row whose
          // structured warning has no sentence.
          if (costMerge.outliers.length) r.message = (r.warnings || []).map((w) => w.message).join(' ')
          continue
        }
        nextProductId += 1
        inBatchSignatureToId.set(signature, { id: nextProductId, data: d })
        d.__importAssignedId = nextProductId
      }
      // U-cost: the rows of this chunk that RECEIVE stock into an existing
      // product (the merge_stock / override_add receipt below). A receipt
      // plans its lot against the override baseline read at chunk start
      // (receiptBaselines) and re-checks that baseline in SQL, so a cost
      // entry recorded for the same product EARLIER in the chunk would fail
      // the check and abort the chunk. A product with a receipt still to come
      // keeps the receipt as its cost record (it re-derives, as before):
      // pushImportedCostEntry skips a row at or before that product's last
      // receipt row, which also covers an override_add row's own receipt.
      const importRowIndex = new Map(actionable.map((row, index) => [row, index] as const))
      const importRowReceives = (row: (typeof actionable)[number]): boolean => {
        const data = row.data as Record<string, unknown>
        return row.action === 'update' && Boolean(row.existingId)
          // (fill_blank and a column replace never reach the receipt code)
          && productImportMode !== 'fill_blank' && !(productReplaceColumns.length > 0 && productImportMode === 'replace_columns')
          && (row.plannedMode === 'merge_stock' || row.plannedMode === 'override_add')
          && !appliedRowGuards.has(`row:${row.rowNumber}`)
          && Boolean(data.branch_id_explicit) && data.branch_id != null && (data.stock_quantity as number) > 0
      }
      const lastReceiptRowIndex = new Map<number, number>()
      actionable.forEach((row, index) => { if (importRowReceives(row)) lastReceiptRowIndex.set(Number(row.existingId), index) })
      for (const r of actionable) {
        const d = r.data as Record<string, unknown> & { branch_id: number | null; branch_id_explicit: number }
        const receiptUnitCostUsd = receiptCosts.get(r.rowNumber) ?? null
        const targetId = Number(r.existingId || d.__importAssignedId)
        let rowWriteGroup: Array<{ sql: string; params: Record<string, unknown> }> = productImportStockStatements(
          targetId, d.is_active, r.action === 'update')
        let costConfirmation: ReturnType<typeof explicitCostReviewWritePlan> | null = null
        // U-cost: an imported cost must hold past the next stock movement,
        // which re-derives cost_price_usd (0195 triggers) and honours only a
        // cost with a product_cost_entries row -- the same row the product
        // form records. Pushed IMMEDIATELY BEFORE the UPDATE that writes the
        // cost (it reads the preimage); writes nothing when the cost is unmoved.
        // A row whose cost cells are both blank states no cost ("a BLANK cost
        // cell states nothing"): the 0 a replace writes for it is not typed,
        // so it records no override and the rule keeps deriving. An explicit
        // 0 in the file is stated and records one, as the form's clear does.
        const pushImportedCostEntry = (productId: number, next: { usd?: unknown; khr?: unknown }) => {
          if (Number(d.__costPriceUsdProvided) !== 1 && Number(d.__costPriceKhrProvided) !== 1) return
          if (Number(d.__costPriceUsdProvided) === 1 && typeof next.usd === 'number' && Number.isFinite(next.usd) && next.usd >= 0
            && next.usd === receiptUnitCostUsd) {
            costConfirmation = explicitCostReviewWritePlan({ whereSql: 'id=@importConfirmationProductId', nextUsdSql: '@importConfirmationUsd',
              params: { importConfirmationProductId: productId, importConfirmationUsd: next.usd }, actor: importCostActor })
            rowWriteGroup.push(...costConfirmation.before)
          }
          if ((lastReceiptRowIndex.get(productId) ?? -1) >= (importRowIndex.get(r) ?? 0)) return
          const statement = typedCostEntryBeforeWriteStatement(productId, {
            ...('usd' in next ? { usd: (next.usd ?? null) as number | null } : {}),
            ...('khr' in next ? { khr: (next.khr ?? null) as number | null } : {}),
          }, importCostActor)
          if (statement) rowWriteGroup.push(statement)
        }
        // The product's own Records say what the import changed, from and to. It follows the UPDATE it describes: a row the
        // UPDATE left alone (a repeated window, an unchanged file) writes none.
        const pushProductHistory = (columns: readonly string[] = PRODUCT_IMPORT_HISTORY_COLUMNS) => {
          const moved = columns.filter((column) => r.changes[column] && PRODUCT_IMPORT_HISTORY_COLUMNS.includes(column))
          const change = changedFields(Object.fromEntries(moved.map((column) => [column, r.changes[column].from])), Object.fromEntries(moved.map((column) => [column, d[column]])))
          if (change) {
            rowWriteGroup.push(buildAuditStatement(importCostActor.id, importCostActor.name, 'update', 'product', String(Number(r.existingId)), // text: a bound number lands in entity_id as "105.0"
              { source: 'import', importJobId: jobId, row: r.rowNumber }, change, { onlyAfterChange: true }))
          }
        }
        let rowWriteGroupFinished = false
        const finishProductRowWriteGroup = () => {
          if (rowWriteGroupFinished) return
          rowWriteGroupFinished = true
          const mergeRecords = autoMergeRecords.filter((record) => record.rowNumber === r.rowNumber)
          for (const record of mergeRecords) {
            rowWriteGroup.push({
              sql: `INSERT INTO import_auto_merges (product_id, import_job_id, row_number, losing_json, created_at)
                    VALUES (@product_id, @import_job_id, @row_number, @losing_json, @created_at)`,
              params: { product_id: record.productId, import_job_id: jobId, row_number: record.rowNumber, losing_json: record.losingJson, created_at: nowIso },
            })
          }
          if (mergeRecords.length) {
            rowWriteGroup.push({
              sql: 'UPDATE products SET auto_merged_count = COALESCE(auto_merged_count, 0) + @count WHERE id = @id',
              params: { count: mergeRecords.length, id: mergeRecords[0].productId },
            })
          }
          // A row redirected from a disabled branch labels its movements (CUTOVER-LR); any other row is untouched.
          if (costConfirmation) rowWriteGroup.push(...costConfirmation.after)
          rowWriteGroup = labelAddressedMovements(rowWriteGroup, d)
          if (rowWriteGroup.length) productStatementGroups.push(rowWriteGroup)
        }
        // Populates the same name_normalized/unit_normalized/brand_compact
        // columns lib/productWrites.ts's insertRow/updateRow compute for
        // the manual Add/Edit-product path (see migrations/0037_product_
        // search_compact_columns.sql and that file's own comment) -- bulk
        // import writes products via its own hand-built SQL statements
        // below rather than insertRow/updateRow, so it needs this same
        // computation done once here, up front, before any of the
        // per-mode branches spread `d` into a statement's params. Every
        // exhaustive-column UPDATE/INSERT below already lists every
        // products column by name in its own SQL text (@name_normalized
        // etc. added alongside @name/@brand/@unit); the narrower
        // column-level replace_columns branch only includes it if the
        // operator actually selected name/brand/unit for that column-set,
        // matching that branch's own "only touch what was selected"
        // contract.
        d.name_normalized = normalizeSearchText(d.name)
        d.unit_normalized = normalizeSearchText(d.unit)
        d.brand_compact = compactSearchText(d.brand)
        if (r.action === 'update' && r.existingId) {
          const mode = r.plannedMode
          if (productImportMode === 'fill_blank') {
            // 'fill_blank' mode (see ProductImportMode's doc comment):
            // `d` was already reconciled by applyFillBlankOnlyMode at
            // classify time -- every PRODUCT_REPLACE_COLUMNS field is
            // either the existing value (unchanged) or the CSV's value
            // (only where the existing one was blank), so this is the
            // same exhaustive UPDATE the default merge path below writes,
            // just with values already blank-filtered. The write-time
            // half of this mode's contract lives here, not just in the
            // data-shaping step: stock_quantity/branch_stock/
            // product_batches are deliberately never touched -- no
            // statement is pushed for them at all, regardless of what
            // this row's quantity column carries or whether the CSV named
            // an explicit branch -- since this mode exists specifically
            // so a supplementary "fill in the missing details" file can't
            // accidentally clobber stock via a stale/default quantity
            // column. Contrast with the legacy/default branch further
            // down, which does write branch_stock for an explicit-branch
            // row.
            pushImportedCostEntry(Number(r.existingId), { usd: d.cost_price_usd, khr: d.cost_price_khr })
            rowWriteGroup.push({
              sql: `UPDATE products SET name=@name, name_normalized=@name_normalized, sku=@sku, barcode=@barcode, category=@category, categories=@categories, unit=@unit, unit_normalized=@unit_normalized, description=@description, brand=@brand, brands=@brands, brand_compact=@brand_compact, supplier=@supplier, selling_price_usd=@selling_price_usd, selling_price_khr=@selling_price_khr, wholesale_price_usd=@wholesale_price_usd, wholesale_price_khr=@wholesale_price_khr, cost_price_usd=@cost_price_usd, cost_price_khr=@cost_price_khr, purchase_price_usd=${costMirrorSql('@cost_price_usd')}, purchase_price_khr=${costMirrorSql('@cost_price_khr')}, low_stock_threshold=@low_stock_threshold, out_of_stock_threshold=@out_of_stock_threshold, discount_enabled=@discount_enabled, discount_type=@discount_type, discount_percent=@discount_percent, discount_amount_usd=@discount_amount_usd, discount_amount_khr=@discount_amount_khr, discount_label=@discount_label, discount_badge_color=@discount_badge_color, discount_starts_at=@discount_starts_at, discount_ends_at=@discount_ends_at, expiry_date=@expiry_date, expiry_alert_days=@expiry_alert_days, updated_at=@updated_at${d.image_path ? ', image_path=@image_path' : ''} WHERE id=@id${productImportChangedGuardSql(Boolean(d.image_path))}`,
              params: { ...d, id: r.existingId, updated_at: nowIso },
            })
            pushProductHistory()
            finishProductRowWriteGroup()
            continue
          }
          if (productImportMode === 'replace_columns' && productReplaceColumns.length) {
            // Replace mode (column-level): a job-level choice, independent
            // of any per-row plannedMode -- only the operator-selected
            // columns are touched on a matched row; every other product
            // field, and stock/batches entirely, stay untouched. image_path
            // keeps the same "only if this row actually carries one" guard
            // the exhaustive override_replace UPDATE below uses, so
            // selecting the image column doesn't blank a matched product's
            // image just because this particular row's cell happened to be
            // empty.
            const setColumns = productReplaceColumns.filter((col) => col !== 'image_path' || d.image_path)
            if (setColumns.length) {
              // Keeps name_normalized/unit_normalized/brand_compact in
              // sync whenever the operator actually selected the source
              // column they derive from -- selecting 'name' but not
              // 'brand' must still refresh name_normalized without
              // touching brand_compact, matching this branch's own
              // "only touch what was selected" contract.
              const derivedColumns: Record<string, string> = { name: 'name_normalized', unit: 'unit_normalized', brand: 'brand_compact' }
              const allSetColumns = [...setColumns]
              for (const col of setColumns) {
                const derived = derivedColumns[col]
                if (derived && !allSetColumns.includes(derived)) allSetColumns.push(derived)
              }
              // A selected cost column carries its purchase_price_* twin in the same UPDATE.
              const setClause = [...allSetColumns.map((col) => `${col}=@${col}`),
                ...allSetColumns.filter((col): col is keyof typeof COST_MIRROR_COLUMNS => col in COST_MIRROR_COLUMNS)
                  .map((col) => `${COST_MIRROR_COLUMNS[col]}=${costMirrorSql(`@${col}`)}`)].join(', ')
              pushImportedCostEntry(Number(r.existingId), {
                ...(allSetColumns.includes('cost_price_usd') ? { usd: d.cost_price_usd } : {}),
                ...(allSetColumns.includes('cost_price_khr') ? { khr: d.cost_price_khr } : {}),
              })
              const params: Record<string, unknown> = { id: r.existingId, updated_at: nowIso }
              for (const col of allSetColumns) params[col] = d[col]
              const differs = [...allSetColumns.map((col) => `${col} IS NOT @${col} COLLATE BINARY`),
                ...allSetColumns.filter((col): col is keyof typeof COST_MIRROR_COLUMNS => col in COST_MIRROR_COLUMNS)
                  .map((col) => `${COST_MIRROR_COLUMNS[col]} IS NOT ${costMirrorSql(`@${col}`)}`)].join(' OR ')
              rowWriteGroup.push({
                sql: `UPDATE products SET ${setClause}, updated_at=@updated_at WHERE id=@id AND (${differs})`,
                params,
              })
              pushProductHistory(setColumns)
            }
            finishProductRowWriteGroup()
            continue
          }
          // 'merge_stock' means "only touch quantity/batch, leave every
          // other product field alone" -- the reviewer picked this because
          // the row is a restock of a product whose name/price/etc. are
          // already correct on file and shouldn't be clobbered by whatever
          // this CSV happens to carry for those columns. Every other case
          // (no plannedMode, or 'override_add'/'override_replace') updates
          // fields, same exhaustive column list as before: deliberately
          // exhaustive across every products column the manual Add/Edit
          // form (ProductForm.tsx) can write, other than stock_quantity
          // (a cross-branch aggregate, handled separately below) and
          // image_gallery (a separate side table synced through
          // syncProductImageGallery -- CSV import still only ever sets the
          // single image_path).
          // An additive replay must not restore the sheet's old catalog
          // scalar after its receipt already derived the current mean.
          if ((mode === 'merge_stock' || mode === 'override_add') && appliedRowGuards.has(`row:${r.rowNumber}`)) continue
          if (mode !== 'merge_stock') {
            // An override_add row that carries a receipt prices it as a lot
            // and re-derives in the same group: the lot is its cost record,
            // not an override (pushImportedCostEntry skips a row at or before
            // its product's last receipt row). Every other field write sets
            // the cost as typed.
            pushImportedCostEntry(Number(r.existingId), { usd: d.cost_price_usd, khr: d.cost_price_khr })
            rowWriteGroup.push({
              sql: `UPDATE products SET name=@name, name_normalized=@name_normalized, sku=@sku, barcode=@barcode, category=@category, categories=@categories, unit=@unit, unit_normalized=@unit_normalized, description=@description, brand=@brand, brands=@brands, brand_compact=@brand_compact, supplier=@supplier, selling_price_usd=@selling_price_usd, selling_price_khr=@selling_price_khr, wholesale_price_usd=@wholesale_price_usd, wholesale_price_khr=@wholesale_price_khr, cost_price_usd=@cost_price_usd, cost_price_khr=@cost_price_khr, purchase_price_usd=${costMirrorSql('@cost_price_usd')}, purchase_price_khr=${costMirrorSql('@cost_price_khr')}, low_stock_threshold=@low_stock_threshold, out_of_stock_threshold=@out_of_stock_threshold, discount_enabled=@discount_enabled, discount_type=@discount_type, discount_percent=@discount_percent, discount_amount_usd=@discount_amount_usd, discount_amount_khr=@discount_amount_khr, discount_label=@discount_label, discount_badge_color=@discount_badge_color, discount_starts_at=@discount_starts_at, discount_ends_at=@discount_ends_at, expiry_date=@expiry_date, expiry_alert_days=@expiry_alert_days, updated_at=@updated_at${d.image_path ? ', image_path=@image_path' : ''} WHERE id=@id${productImportChangedGuardSql(Boolean(d.image_path))}`,
              params: { ...d, id: r.existingId, updated_at: nowIso },
            })
            pushProductHistory()
          }

          if (mode === 'override_replace') {
            // Fields only, explicitly no stock/batch movement -- the
            // reviewer picked this because this row's stock_quantity
            // column isn't a real delta/count for this branch (e.g. a
            // catalog re-export that always echoes back whatever the
            // system already has) and writing it would misrepresent an
            // ordinary field correction as a stock change.
          } else if (mode === 'merge_stock' || mode === 'override_add') {
            // Both ADD to the branch's stock (never replace) and record a
            // batch/received-stock row, exactly like a manual Receive
            // Stock action would -- unlike the legacy/default branch
            // below, which replaces the branch's quantity outright and
            // reconciles product_batches. Only fires when the CSV
            // named an explicit branch (same guard as the legacy path)
            // and actually carries a positive quantity to add; a zero/
            // blank quantity is a no-op, not a request to zero out stock.
            // Redelivery-guarded (Part-77): these are ADDITIVE writes -- a
            // re-run doubles stock -- so the whole set travels as one
            // atomic group with its guard row (see guardedGroups above),
            // and an already-guarded row composes nothing on a retried
            // chunk.
            if (d.branch_id_explicit && d.branch_id != null && (d.stock_quantity as number) > 0 && !appliedRowGuards.has(`row:${r.rowNumber}`)) {
              const group: Array<{ sql: string; params: Record<string, unknown> }> = [rowGuardStatement(r.rowNumber), ...ownStockStatements(targetId, d.branch_id), ...rowWriteGroup]
              rowWriteGroup = group
              group.push({
                sql: `INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (@id, @branchId, @qty)
                      ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = branch_stock.quantity + excluded.quantity`,
                params: { id: r.existingId, branchId: d.branch_id, qty: d.stock_quantity },
              })
              group.push({
                sql: `UPDATE products SET stock_quantity = (SELECT COALESCE(SUM(quantity), 0) FROM branch_stock WHERE product_id = @id) WHERE id = @id`,
                params: { id: r.existingId },
              })
              const receiptTotalCostUsd = receiptUnitCostUsd == null ? null : multiplyMoney4(receiptUnitCostUsd, Number(d.stock_quantity))
              const productId = Number(r.existingId)
              const plannedLots = receiptLots.get(productId) || []
              const target = resolveReceiptLotTarget(plannedLots, String(d.received_date), receiptUnitCostUsd, receiptBaselines.get(productId) || 0, null,
                { time: `import:${jobId}:${d.received_date}`, supplierName: str(d.supplier) })
              const matchedBatch = plannedLots.find(lot => lot.id === target.existingBatchId)
              group.push({
                sql: `SELECT CASE WHEN
                  COALESCE((SELECT baseline_batch_id FROM product_cost_entries WHERE product_id=@productId ORDER BY id DESC LIMIT 1),0)=@baseline
                  AND ((@existingId IS NULL AND NOT EXISTS (SELECT 1 FROM product_batches WHERE variant_product_id=@productId AND batch_key=@batchKey))
                  OR EXISTS (SELECT 1 FROM product_batches WHERE id=@existingId AND variant_product_id=@productId
                    AND batch_key=@batchKey AND id>@baseline AND unit_cost_usd IS @unitCostUsd))
                  THEN 1 ELSE json('IMPORT_RECEIPT_TARGET_CHANGED') END`,
                params: { productId, baseline: target.baselineBatchId, existingId: target.existingBatchId, batchKey: target.batchKey, unitCostUsd: receiptUnitCostUsd },
              })
              if (matchedBatch) {
                // Same batch key / lot code already exists on this product,
                // including an inactive emptied lot. Reactivate it before
                // the positive lot-stock write in this same atomic group,
                // without replacing its first received date or established
                // cost identity. A legacy blank may be filled from this
                // explicit receipt.
                group.push({
                  sql: `UPDATE product_batches SET received_at = COALESCE(NULLIF(received_at,''), @receivedAt), is_active = 1,
                          unit_cost_usd = COALESCE(unit_cost_usd, @unitCostUsd),
                          received_quantity = COALESCE(received_quantity, 0) + @qty,
                          received_cost_usd = CASE WHEN @receiptTotalCostUsd IS NULL THEN NULL
                            WHEN received_cost_usd IS NULL AND COALESCE(received_quantity, 0) > 0 THEN NULL
                            ELSE ROUND(COALESCE(received_cost_usd, 0) + @receiptTotalCostUsd, 4) END,
                          received_branch_id = COALESCE(received_branch_id, @branchId),
                          received_branch_name = CASE WHEN received_branch_id IS NULL THEN (SELECT name FROM branches WHERE id = @branchId) ELSE received_branch_name END,
                          updated_at = @updatedAt WHERE id = @id`,
                  params: {
                    id: matchedBatch.id, receivedAt: d.received_date, updatedAt: nowIso,
                    unitCostUsd: receiptUnitCostUsd, receiptTotalCostUsd, qty: d.stock_quantity, branchId: d.branch_id,
                  },
                })
                group.push({
                  sql: `INSERT INTO branch_batch_stock (batch_id, branch_id, quantity) VALUES (@batchId, @branchId, @qty)
                        ON CONFLICT(batch_id, branch_id) DO UPDATE SET quantity = quantity + excluded.quantity, updated_at = datetime('now')`,
                  params: { batchId: matchedBatch.id, branchId: d.branch_id, qty: d.stock_quantity },
                })
              } else {
                nextBatchId += 1
                const batchId = nextBatchId
                // Keep the imported label for display, but use the shared
                // price/baseline identity for receipt matching.
                group.push({
                  sql: `INSERT INTO product_batches (id, variant_product_id, batch_key, lot_code, expiry_date, received_at, is_active, notes, batch_number, unit_cost_usd, received_quantity, received_cost_usd, received_branch_id, received_branch_name, created_at, updated_at)
                        VALUES (@batchId, @productId, @batchKey, @lotCode, date(@expiryDate), @receivedAt, 1, @notes, (SELECT COALESCE(MAX(batch_number), 0) + 1 FROM product_batches WHERE variant_product_id = @productId), @unitCostUsd, @qty, @receiptTotalCostUsd, @branchId, (SELECT name FROM branches WHERE id = @branchId), @createdAt, @createdAt)`,
                  params: {
                    batchId,
                    productId: r.existingId,
                    batchKey: target.batchKey,
                    lotCode: d.lot_code,
                    expiryDate: d.lot_expiry_date ?? null,
                    receivedAt: d.received_date,
                    unitCostUsd: receiptUnitCostUsd,
                    receiptTotalCostUsd,
                    qty: d.stock_quantity,
                    branchId: d.branch_id,
                    notes: mode === 'merge_stock' ? 'Stock merged via product import' : 'Stock added via product import (override)',
                    createdAt: nowIso,
                  },
                })
                group.push({
                  sql: `INSERT INTO branch_batch_stock (batch_id, branch_id, quantity) VALUES (@batchId, @branchId, @qty)`,
                  params: { batchId, branchId: d.branch_id, qty: d.stock_quantity },
                })
                // Record it in the lookup so a second row in this same
                // chunk naming the same product+lot (e.g. two branches'
                // worth of the same batch in one CSV) tops this row up
                // too, instead of also missing the map (which was only
                // populated from rows already committed before this
                // chunk started) and creating yet another duplicate.
                // (A redelivered chunk reloads the map from the DB at
                // chunk start, so a guarded-skipped row's lot still
                // matches for its later siblings.)
                {
                  const createdBatch: ReceiptLotCandidate = {
                    id: batchId,
                    batch_key: target.batchKey,
                    received_at: d.received_date as string,
                    unit_cost_usd: receiptUnitCostUsd,
                  }
                  plannedLots.push(createdBatch)
                  receiptLots.set(productId, plannedLots)
                }
              }
              // One movement per receipt row keeps its own cost even when
              // several receipts share the same product+batch option.
              group.push({
                sql: `INSERT INTO inventory_movements
                        (product_id, product_name, branch_id, branch_name, movement_type, quantity,
                         unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, created_at, batch_id)
                      VALUES (@productId, @productName, @branchId,
                        (SELECT name FROM branches WHERE id = @branchId), 'add', @qty,
                        @unitCostUsd, NULL,
                        @receiptTotalCostUsd, NULL,
                        @reason, @receivedAt, @batchId)`,
                params: {
                  productId: r.existingId, productName: d.name, branchId: d.branch_id,
                  qty: d.stock_quantity, unitCostUsd: receiptUnitCostUsd,
                  receiptTotalCostUsd,
                  reason: `Product import ${jobId}, row ${r.rowNumber}`,
                  receivedAt: d.received_date,
                  batchId: matchedBatch?.id ?? nextBatchId,
                },
              })
              group.push(catalogCostRecomputeStatement(productId))
            }
          } else {
            // Legacy/default: no plannedMode was set (every non-products
            // import, every row imported before this feature existed, or
            // any `_action` value this engine doesn't recognize as one of
            // the three modes above). This is an absolute branch snapshot;
            // reconcile dated lots and the aggregate in the same row group.
            //
            // NOTE: stock_quantity is intentionally NOT part of the
            // products UPDATE above. products.stock_quantity is a
            // cross-branch aggregate; a single CSV row only ever carries
            // one branch's count (see products-template-warehouse.csv vs
            // products-template-shop.csv, which import the *same* barcode
            // with two different stock_quantity values for two different
            // branches). Writing the CSV's stock_quantity straight onto
            // products here would let a later branch's import clobber an
            // earlier branch's total instead of merging with it. The real
            // aggregate is recomputed below from branch_stock after the
            // branch-specific row is written.
            if (d.branch_id_explicit && d.branch_id != null && d.__stockGiven !== 0) {
              // Reserve from the same allocator as new/import-add lots;
              // auto IDs here could collide with a later row in this chunk.
              nextBatchId += 1
              rowWriteGroup.push(...planReconcileBranchSnapshot({
                productId: Number(r.existingId), branchId: Number(d.branch_id),
                quantity: Number(d.stock_quantity), receivedDate: String(d.received_date), batchId: nextBatchId,
                source: { jobId, rowNumber: r.rowNumber },
              }).map((statement) => ({ sql: statement.sql, params: statement.params as Record<string, unknown> })))
            }
            // Re-derive the aggregate total from branch_stock every time
            // (not just when this row touched a branch) so any
            // pre-existing drift self-heals on the next import too. Runs
            // as a later statement in the same D1 batch, so it sees the
            // branch_stock write above -- statements in one batch execute
            // sequentially inside a single SQLite transaction.
            // B-C7: written only when the aggregate actually moves (drift still self-heals): an unchanged re-import writes no product
            // row here either, so the stock-revision trigger does not fire for a row whose total did not change.
            rowWriteGroup.push({
              sql: `UPDATE products SET stock_quantity = (SELECT COALESCE(SUM(quantity), 0) FROM branch_stock WHERE product_id = @id) WHERE id = @id
                    AND stock_quantity IS NOT (SELECT COALESCE(SUM(quantity), 0) FROM branch_stock WHERE product_id = @id)`,
              params: { id: r.existingId },
            })
          }
        } else {
          if (madeItsProduct(r)) continue
          const newId = d.__importAssignedId as number
          rowWriteGroup.push({ ...rowGuardStatement(r.rowNumber), params: { ...rowGuardStatement(r.rowNumber).params, guardKey: `made:${r.rowNumber}` } }, ...ownStockStatements(newId, d.branch_id))
          // Same exhaustive column list as the UPDATE branch above (see
          // its comment) so a brand-new imported product starts with the
          // same fields a manually-created one would, instead of leaving
          // special pricing/discount/expiry columns to bind as an
          // explicit NULL (which -- unlike simply omitting a column from
          // an INSERT -- overrides that column's own SQLite DEFAULT, e.g.
          // out_of_stock_threshold's 0 or discount_badge_color's
          // '#e11d48'). normalizeProductImportRow pre-fills those three
          // with the same defaults for exactly this reason.
          rowWriteGroup.push({
            sql: `INSERT INTO products (id, name, name_normalized, sku, barcode, category, categories, unit, unit_normalized, description, brand, brands, brand_compact, supplier, selling_price_usd, selling_price_khr, wholesale_price_usd, wholesale_price_khr, cost_price_usd, cost_price_khr, purchase_price_usd, purchase_price_khr, stock_quantity, low_stock_threshold, out_of_stock_threshold, discount_enabled, discount_type, discount_percent, discount_amount_usd, discount_amount_khr, discount_label, discount_badge_color, discount_starts_at, discount_ends_at, expiry_date, expiry_alert_days, is_active, image_path, created_at, updated_at) VALUES (@id, @name, @name_normalized, @sku, @barcode, @category, @categories, @unit, @unit_normalized, @description, @brand, @brands, @brand_compact, @supplier, @selling_price_usd, @selling_price_khr, @wholesale_price_usd, @wholesale_price_khr, @cost_price_usd, @cost_price_khr, ${costMirrorSql('@cost_price_usd')}, ${costMirrorSql('@cost_price_khr')}, @stock_quantity, @low_stock_threshold, @out_of_stock_threshold, @discount_enabled, @discount_type, @discount_percent, @discount_amount_usd, @discount_amount_khr, @discount_label, @discount_badge_color, @discount_starts_at, @discount_ends_at, @expiry_date, @expiry_alert_days, @is_active, @image_path, @created_at, @updated_at)`,
            params: { ...d, id: newId, image_path: d.image_path ?? null, created_at: nowIso, updated_at: nowIso },
          })
          // Every new product gets a branch_stock row -- explicit branch
          // column if the CSV had one, otherwise the org's default branch
          // (resolved in classifyProducts). This is the fix for imported
          // products silently ending up unassigned to any branch.
          if (d.branch_id != null) {
            rowWriteGroup.push({
              sql: `INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (@id, @branchId, @qty)
                    ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = excluded.quantity`,
              params: { id: newId, branchId: d.branch_id, qty: d.stock_quantity },
            })
            // Keeps the same "aggregate = SUM(branch_stock)" invariant as
            // the update path above. For a brand-new product this is a
            // no-op today (one branch row = the CSV's own value), but it's
            // what protects a *second* file (re-importing the same barcode
            // for a different branch, which the update path turns into)
            // from ever depending on which import ran first.
            rowWriteGroup.push({
              sql: `UPDATE products SET stock_quantity = (SELECT COALESCE(SUM(quantity), 0) FROM branch_stock WHERE product_id = @id) WHERE id = @id`,
              params: { id: newId },
            })
            // Give the initial stock a batch record so it shows up under
            // the Products page's "Created" filter (product_batches.
            // received_at -- see CreatedDateFilterOptions.tsx) the same
            // way manually-received stock does. Previously the import path
            // never touched product_batches at all, so an imported
            // product's stock had no received date on record and could
            // never match that filter. received_date (parsed above,
            // defaulting to today when the CSV column is blank) becomes
            // this batch's received_at, and lot_code is the same
            // date-derived code every other batch now gets (see
            // batchCode.ts's dateToBatchCode) -- no expiry from the CSV's
            // plain product columns though; this is a receipt record, not a
            // lot-tracked batch pick, and batch_number 1 is always correct
            // here since a brand-new product has no earlier batches to
            // count against (see productBatches.ts's nextBatchNumber,
            // which would return the same 1 via an extra query this avoids).
            // Deliberately skips receiveBatchStock() itself: that helper
            // also writes branch_batch_stock/branch_stock/products.
            // stock_quantity as one atomic three-way update, which would
            // double the quantity on top of the branch_stock insert and
            // aggregate recompute already queued above.
            nextBatchId += 1
            const batchId = nextBatchId
            rowWriteGroup.push({
                sql: `INSERT INTO product_batches (id, variant_product_id, batch_key, lot_code, expiry_date, received_at, is_active, notes, batch_number, unit_cost_usd, received_quantity, received_cost_usd, received_branch_id, received_branch_name, created_at, updated_at)
                      VALUES (@batchId, @productId, @batchKey, @lotCode, date(@expiryDate), @receivedAt, 1, @notes, 1, @unitCostUsd, @qty, @receiptTotalCostUsd, @branchId, (SELECT name FROM branches WHERE id = @branchId), @createdAt, @createdAt)`,
                params: {
                  batchId,
                  productId: newId,
                  batchKey: str(d.lot_code) || `import:${newId}:${nowIso}`,
                  lotCode: d.lot_code,
                  expiryDate: d.lot_expiry_date ?? null,
                  receivedAt: d.received_date,
                  notes: 'Received via product import',
                  unitCostUsd: receiptUnitCostUsd,
                  receiptTotalCostUsd: receiptUnitCostUsd == null ? null : multiplyMoney4(receiptUnitCostUsd, Number(d.stock_quantity)),
                  qty: d.stock_quantity,
                  branchId: d.branch_id,
                  createdAt: nowIso,
                },
            })
            rowWriteGroup.push({
                sql: `INSERT INTO branch_batch_stock (batch_id, branch_id, quantity) VALUES (@batchId, @branchId, @qty)`,
                params: { batchId, branchId: d.branch_id, qty: d.stock_quantity },
            })
            // The opening stock arrives as a movement too, as every other import receipt does.
            if (Number(d.stock_quantity) > 0) {
              rowWriteGroup.push({
                // The person is the job's approver, as on the replaced-figure movement.
                sql: `INSERT INTO inventory_movements
                        (product_id, product_name, branch_id, branch_name, movement_type, quantity,
                         unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, created_at, batch_id, user_id, user_name)
                      SELECT @productId, @productName, @branchId,
                        (SELECT name FROM branches WHERE id = @branchId), 'add', @qty,
                        @unitCostUsd, NULL,
                        @receiptTotalCostUsd, NULL,
                        @reason, @receivedAt, @batchId, who.id, (SELECT COALESCE(name, username) FROM users WHERE id = who.id)
                      FROM (SELECT (SELECT COALESCE(json_extract(policy_json, '$.apply_authorized_by_id'), created_by_id) FROM import_jobs WHERE id = @jobId) AS id) who`,
                params: {
                  jobId,
                  productId: newId, productName: d.name, branchId: d.branch_id,
                  qty: d.stock_quantity, unitCostUsd: receiptUnitCostUsd,
                  receiptTotalCostUsd: receiptUnitCostUsd == null ? null : multiplyMoney4(receiptUnitCostUsd, Number(d.stock_quantity)),
                  reason: `Product import ${jobId}, row ${r.rowNumber}`,
                  receivedAt: d.received_date,
                  batchId,
                },
              })
            }
            {
              const createdBatch: ReceiptLotCandidate = {
                id: batchId,
                batch_key: str(d.lot_code) || `import:${newId}:${nowIso}`,
                received_at: d.received_date as string,
                unit_cost_usd: receiptUnitCostUsd,
              }
              receiptLots.set(newId, [createdBatch])
            }
            rowWriteGroup.push(catalogCostRecomputeStatement(newId))
            // Seed every OTHER unambiguous active canonical branch at 0
            // (tracked, not absent) -- see productSeedBranchIds above.
            // Runs
            // AFTER the chosen branch's real-quantity insert above, and
            // uses ON CONFLICT DO NOTHING rather than DO UPDATE: if a
            // later row in this same chunk names one of these branches for
            // the SAME product (an in-batch duplicate merged into this
            // product a few statements below, via inBatchSignatureToId),
            // that later statement must be the one that wins with the
            // real quantity -- this seed must never fire after it and
            // stomp a real value back down to 0. Statements in one D1
            // batch execute sequentially, so "pushed earlier" is
            // guaranteed to mean "applied first" here.
            for (const branchId of productSeedBranchIds) {
              if (branchId === d.branch_id) continue
              rowWriteGroup.push({
                sql: `INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (@id, @branchId, 0)
                      ON CONFLICT(product_id, branch_id) DO NOTHING`,
                params: { id: newId, branchId },
              })
            }
          }
        }
        finishProductRowWriteGroup()
      }
    } else if (job.type === 'customers' || job.type === 'suppliers' || job.type === 'delivery_contacts') {
      const table = job.type
      const columns = CONTACT_IMPORT_COLUMNS[table]
      for (const r of actionable) {
        const d = r.data as Record<string, unknown>
        const group: Array<{ sql: string; params: Record<string, unknown> }> = []
        // Only a number this row brings in can collide: one the contact had already, and shares with another saved contact, is not
        // the file's doing and must not stop it. The stale guard below holds the saved numbers to what was read.
        const mode = table === 'delivery_contacts' ? 'area' : 'address'
        const was = (key: string) => (r.changes?.[key] ? r.changes[key].from : d[key])
        const held = new Set(r.action === 'update' ? collectAllContactPhones({ phone: was('phone'), address: was('address') }, mode) : [])
        const duplicateGuard = contactDuplicateWriteGuardStatement(table, {
          id: r.action === 'update' ? r.existingId : null,
          phones: collectContactPhones(d, mode).filter((phone) => !held.has(phone)),
        })
        if (duplicateGuard) group.push(duplicateGuard)
        if (r.action === 'update' && r.existingId) {
          // A saved import review may predate a customer edit. Never replace identity.
          group.push({
            sql: `SELECT CASE WHEN EXISTS (SELECT 1 FROM "${table}" WHERE id=@id AND updated_at IS @expectedUpdatedAt)
              THEN 1 ELSE json('CONTACT_IMPORT_STALE_WRITE_GUARD') END AS contact_import_stale_guard`,
            params: { id: r.existingId, expectedUpdatedAt: r.expectedUpdatedAt ?? null },
          })
          const assignments = columns.filter((c) => c !== 'membership_number').map((c) => `"${c}"=@${c}`).join(', ')
          group.push({ sql: `UPDATE "${table}" SET ${assignments}, updated_at=@updated_at WHERE id=@id`, params: { ...d, id: r.existingId, updated_at: nowIso } })
          const history = contactImportHistoryStatement(table, r, importCostActor, jobId)
          if (history) group.push(history)
        } else {
          const cols = [...columns, 'created_at', 'updated_at']
          group.push({
            sql: `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')})`,
            // `created_at` on a new row honors an imported date (all three
            // contact tables -- see classifyContacts' own shared
            // `data.created_at`, sourced from the CSV's Created/
            // created_date/created_at/join_date/date_joined column) so
            // historical join/creation dates carry over on import instead
            // of every imported contact silently getting "now".
            // `d.created_at` is spread first, then overridden by `nowIso`
            // only when the row didn't supply one -- explicit order matters
            // here (a bare `{ ...d, created_at: nowIso }` would always win
            // regardless of what the CSV had, the same class of bug part 68
            // found in classifyProducts).
            params: { ...d, created_at: (d.created_at as string | null | undefined) || nowIso, updated_at: nowIso },
          })
        }
        guardedGroups.push(group)
      }
    } else if (job.type === 'inventory') {
      const receiptRows = actionable.filter(row => (row.data as Record<string, unknown>).inventory_receipt_plan_version === INVENTORY_RECEIPT_PLAN_VERSION
        && !appliedRowGuards.has(`row:${row.rowNumber}`))
      guardedGroups.push(...await planInventoryImportReceiptGroups(db, receiptRows, rowGuardStatement, importCostActor, jobId))
      // Remove / Set / legacy rows: each row's redelivery guard and movement in
      // the same atomic group as the lot, branch and product writes, planned
      // above (planInventoryImportStockGroups). A guarded row composes nothing.
      guardedGroups.push(...(inventoryStockPlan?.groups ?? []))
    }

    if (job.type === 'products' && productSeedBranchIds.length) {
      importWriteDb = withCanonicalImportBranchWriteGuard(productWriteDb, [
        ...actionable.map((result) => Number((result.data as Record<string, unknown>).branch_id)),
        ...productSeedBranchIds,
      ], branchRedirects)
    }
    if (productStatementGroups.length) await runD1BatchGroupsInChunks(importWriteDb, productStatementGroups, D1_IMPORT_BATCH_CHUNK_SIZE, true)
    if (statements.length) await runD1BatchInChunks(importWriteDb, statements)
    // The guarded additive groups run AFTER the plain statements (their
    // UPDATEs may reference products the create statements above insert)
    // and through the group-atomic runner, so each row's guard commits in
    // the same db.batch() as its stock writes -- see guardedGroups'
    // declaration comment.
    if (guardedGroups.length) await runD1BatchGroupsInChunks(importWriteDb, guardedGroups, D1_IMPORT_BATCH_CHUNK_SIZE, job.type === 'inventory' || job.type === 'products')
    sw.lap('buildAndWriteStatementsMs')

    // Each reviewed receipt is one idempotent D1 transaction: header,
    // items, return-restock writes, and its commit marker either all land
    // or all roll back. The deterministic client_request_id resolves the
    // parent id inside SQL, removing the concurrency-unsafe "latest N sale
    // ids" lookup that could attach one user's lines to another sale.
    let appliedReceipts = actionable.length
    if (job.type === 'sales' && actionable.length) {
      appliedReceipts = 0
      // Loyalty accrual is the operator's import-time choice (default OFF for
      // historical data). Read it once per chunk from the reviewed policy.
      const accrueLoyalty = getSalesImportAccrueLoyalty(job.policy_json)
      // Tier-aware: paid 12, free 6 -- see lib/planTier.ts. The module-level
      // export keeps its Paid value for existing readers.
      // Receipts of one moment commit concurrently: number the whole window first so they cannot race for one number.
      const receiptNumbers = await planHistoricalSaleReceiptNumbers(db, jobId, actionable, nowIso)
      // Bounded by the per-invocation call budget, not by the row window: see applyHistoricalSalesReceipts.
      const callBudget = (db as BudgetDb)[STOCK_QUERY_BUDGET]
      if (callBudget) Object.assign(callBudget, { unit: 'call', enabled: true, reserve: SALES_APPLY_TAIL_RESERVE })
      try {
        appliedReceipts = await applyHistoricalSalesReceipts(db, actionable, {
          jobId, nowIso, actor: authority.actor, accrueLoyalty, concurrency: limits.historicalSalesImportConcurrency, receiptNumbers,
        })
      } finally {
        if (callBudget) Object.assign(callBudget, { unit: callBudget.baseUnit, enabled: false, reserve: 0 })
      }
    }
    sw.lap('salesItemsMs')

    // A window cut short by the call budget ends at the first uncommitted receipt: only the receipts (and the rows
    // that failed review) before it are final; the next invocation re-reads from there.
    const { processedUnits, persisted: persistedResults } = appliedReceipts < actionable.length && groupIndexByRowNumber
      ? cutSalesWindowAtFirstUnapplied(results, actionable, appliedReceipts, groupIndexByRowNumber, cursor, windowUnitCount)
      : { processedUnits: windowUnitCount, persisted: results }
    await persistChunkResults(db, jobId, 'apply', persistedResults, groupIndexByRowNumber)
    const chunkFailed = persistedResults.filter((r) => r.action === 'error').length
    const nextCursor = cursor + processedUnits

    if (nextCursor < totalUnits) {
      await saveChunkState(db, jobId, nextCursor, state)
      // + rather than = -- these accumulate across chunks (unlike
      // analyze's total_rows/processed_rows, which is one number computed
      // fresh each chunk from a stable denominator).
      await db.prepare(`UPDATE import_jobs SET processed_rows = processed_rows + @applied, failed_rows = failed_rows + @failed, updated_at = CURRENT_TIMESTAMP WHERE id = @id`)
        .run({ id: jobId, applied: appliedReceipts, failed: chunkFailed })
      console.log('[import-timing] apply chunk', jobId, { cursor, nextCursor, totalUnits, ...sw.marks })
      if (appliedReceipts) await showWrittenRows(env, db, job.type)
      await dispatchImportWork(env, { jobId, kind: 'apply' })
      return { applied: appliedReceipts, failed: chunkFailed }
    }

    // Several source rows can resolve to one product and branch, and the row writer is last-write-wins: the figure of such a
    // group is their sum (reconcileDuplicateProductSnapshotRows). Before the removal below, which may refuse and leave the
    // written rows standing, and once per run: the queue hands a refused removal over again, and by then stock may have sold.
    if (job.type === 'products' && state.summedGroups === undefined) {
      // The other modes write no stock of a product that was there before; one that this file created still gets all its rows.
      const onlyCreated = productImportMode !== 'merge' && productImportMode !== 'replace_all'
      state.summedGroups = await reconcileDuplicateProductSnapshotRows(productWriteDb, jobId, onlyCreated)
      sw.lap('aggregateProductSnapshotMs')
    }
    const aggregatedSnapshotGroupCount = state.summedGroups ?? 0

    // Replace-all mode: this import is the complete, current catalog --
    // every active product the file does NOT name gets soft-deactivated,
    // same as products.ts's DELETE /:id (is_active=0, not a hard delete,
    // so any sale/movement/audit row that still references its id stays
    // valid). Runs exactly once, here at the true last chunk, after every
    // row across every chunk has already been written.
    //
    // Membership is decided from the ids the apply rows NAME, not from
    // updated_at. A matched row whose values already equal the stored product
    // is deliberately not rewritten (the guarded UPDATE), so its updated_at no
    // longer moves and "touched by this run" would wrongly read as "not in the
    // file". readNamedProductIds lists the matched product of every 'update'
    // AND every 'skip' row (owner ruling 17, 13 Oct: a skipped row is never
    // deactivated -- "skip" is the operator's explicit keep-this-one signal),
    // and finalizeProductReplacement leaves exactly those out of the
    // deactivation AND out of the product_has_stock refusal. A product created
    // by this run is fresh (updated_at >= started_at) and needs no listing.
    // Genuinely unnamed products are deactivated, and refused when they hold
    // stock, exactly as before.
    const namedProducts = job.type === 'products' ? await readNamedProductIds(db, jobId) : { named: [] as number[], skipped: [] as number[], updated: [] as number[] }
    let deactivatedCount = 0
    let skippedKeptCount = 0
    if (job.type === 'products' && getProductImportMode(job.policy_json) === 'replace_all') {
      // Rows are already committed. Save their cursor before the final phase:
      // a refused replacement retries only this phase, never stock receipts.
      await saveChunkState(db, jobId, nextCursor, state)
      replacementFinalizing = true
      const refusedRows = await db.staging.prepare(`SELECT COUNT(*) AS n FROM import_job_rows
        WHERE job_id=@id AND phase='apply' AND action='error'`).get<{ n: number }>({ id: jobId })
      if (Number(refusedRows?.n || 0) > 0) throw new ProductReplacementIncompleteError()
      deactivatedCount = await finalizeProductReplacement(productWriteDb, jobRow.started_at || nowIso, { jobId, actor: importCostActor, keepProductIds: namedProducts.named })
      skippedKeptCount = namedProducts.skipped.length
    }

    // D6b group unification -- see unifyTouchedProductGroups. After the
    // replace_all deactivation on purpose: a deactivated row is no longer
    // part of any group and must not vote on its group's category/brand.
    let unifiedGroupCount = 0
    if (job.type === 'products') {
      unifiedGroupCount = await unifyTouchedProductGroups(productWriteDb, jobRow.started_at || nowIso, namedProducts.updated)
    }

    // Last chunk: cache invalidation + broadcast, once, now that every
    // chunk has committed.
    //
    // Real gap found here: this only ever ran for 'products' | 'inventory'
    // | 'sales' -- a contacts import (customers/suppliers/delivery_contacts)
    // never broadcast anything at all, on any channel. Every other import
    // type tells other open tabs/devices (and, via Dashboard.tsx's
    // sync-channel effect, the dashboard's own Recent Imports card) that
    // something changed; contacts imports silently didn't, so a contacts
    // import finished in one tab (or via background polling) never live-
    // refreshed the Contacts pages or the dashboard card anywhere else --
    // matching the "recent imports" mapping this project actually keeps
    // (see routes/importJobs.ts's own permissionForType: contacts covers
    // exactly these three job types). Broadcasting on the specific
    // per-table channel (not a shared 'contacts' channel) matches how
    // Contacts.tsx's own three tabs already listen -- see
    // durable-objects/broadcastHub.ts's BroadcastChannel union, which has
    // 'customers'/'suppliers'/'deliveryContacts' as three distinct entries,
    // not one combined one.
    const CONTACT_IMPORT_CHANNEL: Record<string, 'customers' | 'suppliers' | 'deliveryContacts'> = {
      customers: 'customers',
      suppliers: 'suppliers',
      delivery_contacts: 'deliveryContacts',
    }
    if (job.type === 'products' || job.type === 'inventory' || job.type === 'sales') {
      // No ExecutionContext available here -- await directly rather than
      // waitUntil. This runs inside queue.ts's queue consumer, not an HTTP
      // response path, so there's no early-return race to avoid.
      await bumpVersion(env, 'products').catch(() => {})
      await broadcast(env, job.type === 'sales' ? 'sales' : job.type === 'inventory' ? 'inventory' : 'products', { action: 'import', jobId }).catch(() => {})
      // An imported sale can carry a courier cost, which the Expenses list shows (and no longer reloads on 'sales').
      if (job.type === 'sales') await broadcast(env, 'fees', { action: 'import', jobId }).catch(() => {})
    } else if (CONTACT_IMPORT_CHANNEL[job.type]) {
      // The job type is the table name and the cache namespace (customers / suppliers / delivery_contacts). Await the bump BEFORE the
      // broadcast so a peer refetching on the push keys on the new version; the Sales caches key on 'customers'.
      // A job whose every row was an unchanged skip wrote no contact row, so no cached list can be stale: no bump (one KV write plus a
      // quota row saved). The broadcast still goes, because the Recent Imports card shows the job itself.
      const wroteRows = await db.staging.prepare(`SELECT COUNT(*) AS n FROM import_job_rows WHERE job_id=@id AND phase='apply' AND action <> 'skip'`)
        .get<{ n: number }>({ id: jobId })
      if (Number(wroteRows?.n || 0) > 0) await bumpVersions(env, [job.type])
      await broadcast(env, CONTACT_IMPORT_CHANNEL[job.type], { action: 'import', jobId }).catch(() => {})
    }
    sw.lap('cacheInvalidateMs')

    // Final status/counts/summary are computed once, in the shared
    // finalizeImportApply helper, from the persisted per-row results of
    // EVERY chunk (not just this last one) -- see runImportAnalyze's
    // finalize step for the same reasoning. Shared so the dedicated
    // stock-actions apply path can never disagree with this one.
    const outcome = await finalizeImportApply(env, db, jobId, totalUnits, state.startedAtMs, sw.marks, queueLatencyMs, deactivatedCount, unifiedGroupCount, aggregatedSnapshotGroupCount, skippedKeptCount)
    console.log('[import-timing] apply done', jobId, outcome)
    return outcome
  } catch (error) {
    const budget = (db as BudgetDb)[STOCK_QUERY_BUDGET]
    if (budget) budget.reserve = 2
    if (error instanceof StockTransactionUnavailableError || error instanceof StockTransactionOutcomeUnknownError || isImportMaintenanceFenceError(error) || (error as { code?: unknown } | null)?.code === 'outcome_unknown') throw error
    const stockError = productStockGuardError(error)
    const refusalCode = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
    const savedRefusal = ['stock_import_unit_over_tier_budget', 'stock_import_reconcile_over_tier_budget', 'import_queue_required'].includes(refusalCode)
      ? refusalCode + ': ' + (error as Error).message : null
    await markJobFailed(db, jobId, stockError ? `${stockError.code}: ${stockError.message}` : savedRefusal || (error as Error).message || 'Apply failed')
    await showWrittenRows(env, db, runningType)
    const replacementError = stockError || (error instanceof ProductReplacementIncompleteError ? error : null)
    if (replacementError && replacementFinalizing) {
      fileRefusal(replacementError)
      const counts = await db.staging.prepare(`SELECT
        SUM(CASE WHEN action IN ('create','update') THEN 1 ELSE 0 END) AS applied,
        SUM(CASE WHEN action='error' THEN 1 ELSE 0 END) AS failed
        FROM import_job_rows WHERE job_id=@id AND phase='apply'`).get<{ applied: number; failed: number }>({ id: jobId })
      await db.prepare(`UPDATE import_jobs SET phase='replace_all_refused',processed_rows=@applied,failed_rows=@failed,
        summary_json=json_set(COALESCE(summary_json,'{}'),'$.replacement_refused',json(@refusal)) WHERE id=@id`)
        .run({ id: jobId, applied: Number(counts?.applied || 0), failed: Number(counts?.failed || 0),
          refusal: JSON.stringify({ code: replacementError.code, message: replacementError.message, committedRows: Number(counts?.applied || 0) }) })
    }
    throw stockError || error
  } finally {
    const budget = (db as BudgetDb)[STOCK_QUERY_BUDGET]
    if (budget) budget.reserve = 0
    // Released on EVERY exit, including the failure path. A failed chunk is
    // retried by the queue, and that retry must be able to claim the job
    // rather than waiting out a 60s lease held by an invocation that is
    // already gone. Token-guarded inside, so an invocation whose lease had
    // already expired and been taken cannot clear the new holder's.
    await releaseImportLease(db, jobId, leaseToken).catch((error) => {
      if (!isImportMaintenanceFenceError(error)) throw error
    })
  }
}

// One quoted errors.csv cell. A cell Excel would evaluate as a formula (a leading = + - @, tab or CR) gets a leading single
// quote, the neutralisation frontend/src/utils/csv.ts escapeCsvValue applies to every human-bound download: the file name of a
// ZIP entry, and a message that quotes it, come from the uploaded file, and quoting a cell does not stop Excel evaluating it.
// (importCsv.ts stripExcelTextGuard removes the quote again if the file is imported.)
function errorsCsvCell(value: unknown): string {
  let text = String(value ?? '')
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export async function buildErrorsCsv(env: Env, jobId: string): Promise<string> {
  const db = getDb(env)
  const rows = await db.prepare(`SELECT row_number, file_name, code, message FROM import_job_errors WHERE job_id = @id ORDER BY row_number ASC`).all<{ row_number: number; file_name: string; code: string; message: string }>({ id: jobId })
  const header = 'row_number,file_name,code,message'
  const lines = rows.map((r) => [r.row_number, r.file_name, r.code, r.message].map(errorsCsvCell).join(','))
  return [header, ...lines].join('\n')
}
