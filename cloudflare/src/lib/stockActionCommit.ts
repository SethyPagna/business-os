import { loyaltyAccrualSql } from './loyaltyEligibility'
import { executeStockTransaction } from './stockTransaction'
import type { D1Compat } from './db'
import { assertProductsActive, productStockGuardStatement, productStockGuardError } from './productStockGuard'
import { roundMoney4, multiplyMoney4, sellingPriceCeilCent } from './moneyPrecision'
import { dateToBatchCode, normalizeToIsoDate } from './batchCode'
import { foldNativeDigits, normalizeSearchText } from './searchMatch'
import { appendReceiptNotes, FREE_GOODS_REASON_NOTE, stockReceiptGateCode, stockReceiptGateMessage, type StockReceiptGateInput } from './stockReceiptGate'
import { firstUnsellableBranch, WAREHOUSE_NOT_SELLABLE_ERROR } from './branchRoleGuards'
import type { ActorLike } from './actorSnapshot'
import { buildSaleCreationSnapshot } from './saleCreationSnapshot'
import { catalogCostRecomputeStatement, costMirrorSql } from './catalogCostRecompute'
import { resolveReceiptLotTarget, type ReceiptLotCandidate } from './productBatches'
import { BRANCH_REDIRECT_REQUIRED_ERROR, BRANCH_REDIRECT_TARGET_INVALID_ERROR, branchEffectGuardPredicate } from './branchEffect'

/**
 * The FOURTH receipt wire (N14-D).
 *
 * routes/inventory.ts POST /adjust, routes/batches.ts and lib/stockSession.ts
 * each run stockReceiptGateCode before they write a receipt. This file did
 * not, and it INSERTs a product_batches row carrying supplier_id,
 * supplier_name and unit_cost_usd -- so a stock-action import could mint the
 * one receipt every interactive surface refuses: no supplier, no cost, and a
 * lot whose blank cost then reads as free goods nobody declared. A gate on
 * three of the four wires is not a gate.
 *
 * Exported because the import dispatcher must ask the SAME question before it
 * creates a product for a row it is about to refuse: one kernel, four call
 * sites, not a second implementation.
 */
export function unifiedStockReceiptRefusal(
  input: Pick<StockReceiptGateInput, 'supplierName' | 'lotSupplierName' | 'lotAttributionDeferred' | 'unitCostUsd' | 'freeGoods'>,
): string | null {
  return stockReceiptGateMessage(stockReceiptGateCode({
    isStockIn: true,
    supplierName: input.supplierName,
    lotSupplierName: input.lotSupplierName,
    lotAttributionDeferred: input.lotAttributionDeferred,
    unitCostUsd: input.unitCostUsd,
    freeGoods: input.freeGoods,
    // An import row is always a new receipt. 'correction' is the undo/restore
    // exemption and no import can claim it.
    attribution: 'receipt',
  }))
}

// Provenance of a sheet that addressed a retired branch: the stock was recorded
// at its successor, and the movement says so (nothing is relabelled).
function addressedSuffix(addressedName: string | null | undefined, recordedName: string): string {
  const addressed = String(addressedName || '').trim()
  return addressed ? ` (addressed to ${addressed}, recorded at ${recordedName})` : ''
}

// CUTOVER-LR in-batch refusals. A bad JSON path aborts the whole batch with its own name in the message (the
// receivingBranch idiom), so the writer can answer with the coded English instead of a bare SQLite error.
const LANDING_INACTIVE_PATH = '$[import_branch_landing_inactive]'
const REDIRECT_CHANGED_PATH = '$[import_branch_redirect_changed]'

function positiveId(value: unknown): number | null {
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

/** A batch the branch guards above aborted wrote nothing: rethrown as the coded English. Any other failure as it was. */
function rethrowBranchGuardFailure(error: unknown): never {
  const stockError = productStockGuardError(error)
  if (stockError) throw stockError
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('import_branch_redirect_changed')) throw new Error(BRANCH_REDIRECT_TARGET_INVALID_ERROR)
  if (message.includes('import_branch_landing_inactive')) throw new Error(BRANCH_REDIRECT_REQUIRED_ERROR)
  throw error
}

export interface UnifiedStockAddInput {
  jobId: string
  rowNumber: number
  productId: number
  productName: string
  branchId: number
  branchName: string
  /** The label the sheet addressed ("Shop") when its stock was routed to a successor branch. */
  addressedBranchName?: string | null
  /**
   * The retired branch that column addressed, when the operator confirmed `branchId` as its landing (CUTOVER-LR).
   * The batch re-proves the pair and the movement records the addressed label in addressed_branch_name.
   */
  addressedBranchId?: number | null
  quantity: number
  date: string
  batchLabel?: string | null
  sellingPriceUsd?: number | null
  wholesalePriceUsd?: number | null
  costPriceUsd?: number | null
  /**
   * The sheet's OWN cost_price cell, with no catalog fallback. The gate must
   * be asked about what the operator actually typed on this row, never a
   * value costPriceUsd inherited from an existing product's catalog cost --
   * that inheritance feeds the product-price columns, not the receipt gate.
   * Import callers (importEngine.ts) always pass this explicitly, including
   * an explicit `null` when the sheet's cost column was blank. A caller that
   * builds one receipt cost with no sheet/catalog distinction (a direct
   * unit-level caller with no import sheet behind it) may omit the field
   * entirely, in which case the gate falls back to costPriceUsd itself,
   * unchanged from before this field existed.
   */
  sheetCostPriceUsd?: number | null
  /** Supplier this batch was bought from (migration 0062). Stored on batch
   *  creation; an existing batch's blank supplier is backfilled, but a
   *  supplier already recorded on the lot is never overwritten. */
  supplierName?: string | null
  supplierId?: number | null
  /** The operator's explicit "these goods were free" declaration (N14-D),
   *  threaded from the sheet's optional free_goods column. */
  freeGoods?: boolean | null
}

export interface UnifiedStockCommitResult {
  actionKey: string
  applied: boolean
  alreadyApplied: boolean
}

export interface UnifiedStockSaleLine {
  rowNumber: number
  productId: number
  productName: string
  branchId: number
  branchName: string
  /** The label the sheet addressed ("Shop") when its stock was routed to a successor branch. */
  addressedBranchName?: string | null
  /** The retired branch the line addressed, when the operator confirmed `branchId` as its landing (CUTOVER-LR). */
  addressedBranchId?: number | null
  quantity: number
  sellingPriceUsd: number
  costPriceUsd?: number | null
  batchLabel?: string | null
}

export interface UnifiedStockSaleInput {
  jobId: string
  saleGroupKey: string
  date: string
  lines: UnifiedStockSaleLine[]
  /** A numbered sale (sale2) is one receipt of that day and is never split. */
  oneReceipt?: boolean
  /** The most lines one day of one file may hold: they are written together or not at all. */
  maxLines?: number
  actor: ActorLike
  recordedAt: string
}

const MAX_RECEIPT_LINES = 8
export const sheetRowShort = (rowNumber: number) => `Row ${rowNumber} takes out more than is in stock. This action was not written.`
export const sheetRowAfterRefused = (rowNumber: number) => `Row ${rowNumber} counts the same product earlier and was not written, so this count was not written either.`
export const sheetRowDateUnknown = (rowNumber: number) => `Row ${rowNumber}: this received date was not found.`
/** Why a sale of a stock sheet does not fit: a numbered one is one receipt, a day is written as a whole. Asked while the file is read and again before it is written. */
export const sheetSaleTooLong = (count: number, oneReceipt: boolean, maxLines?: number): string | null =>
  oneReceipt && count > MAX_RECEIPT_LINES ? `A numbered sale is one receipt and holds at most ${MAX_RECEIPT_LINES} products. Use one more number for the rest.`
    : maxLines && count > maxLines ? `This day has ${count} sold rows. One file holds at most ${maxLines} for one day. Put the rest in another file.` : null

export interface UnifiedStockCreateProductInput {
  jobId: string
  identityKey: string
  productName: string
  barcode?: string | null
  sellingPriceUsd?: number | null
  wholesalePriceUsd?: number | null
  costPriceUsd?: number | null
}

function positiveFinite(value: unknown, field: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${field} must be greater than 0`)
  return parsed
}

function positiveInteger(value: unknown, field: string): number {
  const parsed = positiveFinite(value, field)
  if (!Number.isSafeInteger(parsed)) throw new Error(`${field} must be a safe integer`)
  return parsed
}

function optionalMoney(value: unknown, sellingDefault = false): number | null {
  if (value == null || value === '') return null
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error('Price must be a non-negative finite number')
  return sellingDefault ? sellingPriceCeilCent(parsed) : roundMoney4(parsed)
}

function requiredMoney(value: unknown, field: string): number {
  // This is the existing sale-import price boundary, not a cost writer.
  // Keep its legacy calculation until versioned sale settlement is audited.
  if (value == null || value === '') throw new Error(`${field} is required`)
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error('Price must be a non-negative finite number')
  return Math.round(parsed * 100) / 100
}

export function normalizedBatchLabel(value: unknown): string {
  return String(value || '').trim().replace(/[\u0000-\u001f]/g, '').slice(0, 120).toLowerCase().replace(/\s+/g, ' ')
}

/**
 * Exported so the import dispatcher can compute the SAME lot key this writer
 * keys its idempotency/attribution reads on (productId + batchKey) -- it
 * needs that key to serialize concurrent add rows that would otherwise race
 * each other's first-read-of-lot_supplier_name (see importEngine.ts's
 * pendingLotKeys). One identity rule, not a second hand-copy of it.
 */
export function batchIdentity(date: string, label: string | null | undefined): { batchKey: string; lotCode: string; receivedAt: string } {
  // `date` is already ISO by the time it reaches here (stockActionImport.ts
  // normalised the sheet cell under its own column's order), so this is a
  // re-read, not a fresh parse -- the order is stated anyway so the call
  // cannot silently change meaning if the default ever moves.
  const receivedAt = normalizeToIsoDate(date, 'month-first')
  if (!receivedAt) throw new Error('Stock action date is invalid')
  const datedCode = dateToBatchCode(receivedAt)
  const explicit = String(label || '').trim().replace(/[\u0000-\u001f]/g, '').slice(0, 120)
  const lotCode = explicit || String(datedCode)
  // Keys are normalized only for identity; retain the person's label for
  // display in lot_code. Same label with case/spacing differences is one lot.
  const batchKey = lotCode.toLowerCase().replace(/\s+/g, ' ')
  return { batchKey, lotCode, receivedAt }
}

function pendingGuard(): string {
  return `EXISTS (
    SELECT 1 FROM import_stock_action_commits
    WHERE job_id = @jobId AND action_key = @actionKey AND status = 'pending'
  )`
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function ensureUnifiedStockProduct(db: D1Compat, input: UnifiedStockCreateProductInput): Promise<{ productId: number; created: boolean; clientRequestId: string }> {
  const jobId = String(input.jobId || '').trim()
  const identityKey = String(input.identityKey || '').trim()
  const productName = String(input.productName || '').trim()
  if (!jobId) throw new Error('Import job id is required')
  if (!identityKey) throw new Error('Product identity is required')
  if (!productName) throw new Error('Product name is required')

  const identityHash = await sha256Hex(`${jobId}\n${identityKey}`)
  const clientRequestId = `stock-import:${jobId}:${identityHash}`
  let product = await db.prepare(`
    SELECT id FROM products WHERE client_request_id = @clientRequestId AND client_request_id <> ''
  `).get<{ id: number }>({ clientRequestId })
  let created = false
  const seedBranches = {
    sql: `INSERT OR IGNORE INTO branch_stock (product_id, branch_id, quantity)
      SELECT p.id, b.id, 0 FROM products p CROSS JOIN branches b
      WHERE p.client_request_id=@clientRequestId AND p.client_request_id<>'' AND b.is_active=1`,
    params: { clientRequestId },
  }
  const existed = !!product
  if (!product) {
    const [inserted] = await executeStockTransaction(db, [{ sql: `
      INSERT OR IGNORE INTO products (
        name, name_normalized, barcode, unit, selling_price_usd, wholesale_price_usd, cost_price_usd, cost_price_khr,
        purchase_price_usd, stock_quantity, is_active, client_request_id, created_at, updated_at
      ) VALUES (
        @productName, @nameNormalized, @barcode, 'pcs', @sellingPriceUsd, @wholesalePriceUsd, @costPriceUsd, NULL,
        ${costMirrorSql('@costPriceUsd')},
        0, 1, @clientRequestId, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
      )
    `, params: {
      productName,
      nameNormalized: normalizeSearchText(productName),
      barcode: foldNativeDigits(String(input.barcode || '').trim()) || null, // a plan sealed before the fold may carry Khmer digits
      sellingPriceUsd: optionalMoney(input.sellingPriceUsd, true) ?? 0,
      wholesalePriceUsd: optionalMoney(input.wholesalePriceUsd, true) ?? 0,
      costPriceUsd: optionalMoney(input.costPriceUsd),
      clientRequestId,
    } }, seedBranches], 'retry')
    created = Number(inserted.meta?.changes ?? 0) > 0
    product = await db.prepare(`
      SELECT id FROM products WHERE client_request_id = @clientRequestId AND client_request_id <> ''
    `).get<{ id: number }>({ clientRequestId })
  }
  const productId = Number(product?.id || 0)
  if (!Number.isSafeInteger(productId) || productId <= 0) throw new Error('Could not resolve the imported product after creation')

  // An existing identity may still need branches created since its import.
  // New identities seeded their branches atomically with the INSERT above.
  if (existed) await executeStockTransaction(db, [seedBranches], 'retry')
  return { productId, created, clientRequestId }
}

/** `together`: statements of the same sheet row (a branch that goes down) that must be written with this delivery or not at all. */
export async function applyUnifiedStockAdd(db: D1Compat, input: UnifiedStockAddInput, together: ReadonlyArray<{ sql: string; params: Record<string, unknown> }> = []): Promise<UnifiedStockCommitResult> {
  const jobId = String(input.jobId || '').trim()
  if (!jobId) throw new Error('Import job id is required')
  const rowNumber = positiveInteger(input.rowNumber, 'Row number')
  const productId = positiveInteger(input.productId, 'Product id')
  const branchId = positiveInteger(input.branchId, 'Branch id')
  const quantity = positiveFinite(input.quantity, 'Quantity')
  const productName = String(input.productName || '').trim()
  const branchName = String(input.branchName || '').trim()
  if (!productName) throw new Error('Product name is required')
  if (!branchName) throw new Error('Branch name is required')

  const actionKey = `row:${rowNumber}:add:branch:${branchId}`
  // Set only for a column addressed to a retired branch whose landing the operator confirmed (CUTOVER-LR).
  const redirect = positiveId(input.addressedBranchId)
  const { lotCode, receivedAt } = batchIdentity(input.date, input.batchLabel)
  // Read the override baseline with the journal. The next read resolves the
  // price-compatible lot and its supplier, never a date-only pooled receipt.
  const pre = await db.prepare(`
    SELECT
      (SELECT status FROM import_stock_action_commits WHERE job_id = @jobId AND action_key = @actionKey) AS status,
      (SELECT baseline_batch_id FROM product_cost_entries WHERE product_id = @productId ORDER BY id DESC LIMIT 1) AS baseline
  `).get<{ status: string | null; baseline: number | null }>({ jobId, actionKey, productId })
  // A redelivery of a row that already landed stays idempotent: the gate runs
  // on receipts this call would WRITE, never on one the ledger already holds.
  if (pre?.status === 'applied') return { actionKey, applied: true, alreadyApplied: true }
  await assertProductsActive(db, [productId])
  const sheetCostPriceUsd = 'sheetCostPriceUsd' in input ? input.sheetCostPriceUsd : input.costPriceUsd
  // Leave malformed prices for the receipt gate's established error order.
  const costPriceUsd = Number.isFinite(Number(input.costPriceUsd)) && Number(input.costPriceUsd) >= 0
    ? optionalMoney(input.costPriceUsd) : null
  const lots = await db.prepare(`SELECT id, batch_key, received_at, unit_cost_usd, supplier_name
    FROM product_batches WHERE variant_product_id = @productId`)
    .all<ReceiptLotCandidate & { supplier_name: string | null }>({ productId })
  // A row that names a supplier is this file's purchase of the day and joins no other delivery's received date (owner, 27 Dec 2026).
  // A row that names the received date itself (its batch label) has picked it.
  const target = resolveReceiptLotTarget(lots, receivedAt, costPriceUsd, Number(pre?.baseline) || 0, null,
    !String(input.batchLabel ?? '').trim() && (String(input.supplierName ?? '').trim() || Number(input.supplierId) > 0)
      ? { time: `import:${jobId}:${receivedAt}`, supplierId: Number(input.supplierId) || null, supplierName: input.supplierName } : null)
  const { batchKey } = target
  const lotSupplierName = lots.find(lot => lot.id === target.existingBatchId)?.supplier_name ?? null
  const guard = pendingGuard()
  const supplierName = String(input.supplierName || '').trim().replace(/\s{2,}/g, ' ').slice(0, 120) || null
  const supplierId = Number.isSafeInteger(Number(input.supplierId)) && Number(input.supplierId) > 0 ? Number(input.supplierId) : null
  // The same refusal, with the same words, that POST /adjust, POST /api/batches
  // and the stock-in session return. Thrown before the first write, so a
  // refused row leaves no pending commit, no lot and no movement behind --
  // applyStockActionsJob records the message on the row and the operator sees
  // it in the finished report.
  const freeGoods = input.freeGoods === true
  // The GATE must see what the sheet's own cost_price cell said, never a
  // value costPriceUsd inherited from an existing product's catalog cost --
  // that inheritance exists to keep the product-price columns filled, not to
  // manufacture a receipt cost the operator never typed (sibling:F13
  // verifier round 2). A caller with no sheet/catalog distinction (no
  // sheetCostPriceUsd key at all) keeps today's behavior unchanged.
  const refusal = unifiedStockReceiptRefusal({
    supplierName,
    lotSupplierName,
    unitCostUsd: sheetCostPriceUsd,
    freeGoods,
  })
  if (refusal) throw new Error(refusal)
  // A positive sub-tick input may quantize to zero. The persisted zero still
  // needs the operator's free-goods declaration, just like an explicit zero.
  const roundedRefusal = unifiedStockReceiptRefusal({
    supplierName,
    lotSupplierName,
    unitCostUsd: optionalMoney(sheetCostPriceUsd),
    freeGoods,
  })
  if (roundedRefusal) throw new Error(roundedRefusal)
  optionalMoney(input.costPriceUsd)
  const totalCostUsd = costPriceUsd == null ? null : multiplyMoney4(costPriceUsd, quantity)
  const params = {
    jobId, actionKey, rowNumber, productId, productName, branchId, branchName,
    quantity, batchKey, lotCode, receivedAt, supplierName, supplierId,
    sellingPriceUsd: optionalMoney(input.sellingPriceUsd, true),
    wholesalePriceUsd: optionalMoney(input.wholesalePriceUsd, true),
    costPriceUsd,
    totalCostUsd,
    receiptBaseline: target.baselineBatchId,
    receiptExistingBatchId: target.existingBatchId,
    // The declaration is stamped into the words, not just the zero -- the
    // same appendReceiptNotes routes/batches.ts:218 uses for the interactive
    // wire, so a $0.00 accepted receipt reads as free goods on this wire too.
    reason: appendReceiptNotes(`Unified stock import ${jobId}, row ${rowNumber}${addressedSuffix(input.addressedBranchName, branchName)}`, freeGoods ? [FREE_GOODS_REASON_NOTE] : []),
    ...(redirect ? { addressedBranchName: String(input.addressedBranchName || '').trim() || null } : {}),
  }

  await executeStockTransaction(db, [
    productStockGuardStatement([productId], 'active'),
    {
      sql: `INSERT OR IGNORE INTO import_stock_action_commits
              (job_id, action_key, row_number, action_kind, status)
            VALUES (@jobId, @actionKey, @rowNumber, 'add', 'pending')`,
      params,
    },
    {
      // Stale planning must roll back the journal and every receipt write.
      // A concurrent redelivery already sealed by another call is a no-op.
      sql: `SELECT CASE WHEN NOT (${guard}) OR (
        COALESCE((SELECT baseline_batch_id FROM product_cost_entries WHERE product_id=@productId ORDER BY id DESC LIMIT 1),0)=@receiptBaseline
        AND ((@receiptExistingBatchId IS NULL AND NOT EXISTS (
          SELECT 1 FROM product_batches WHERE variant_product_id=@productId AND batch_key=@batchKey))
        OR EXISTS (SELECT 1 FROM product_batches WHERE id=@receiptExistingBatchId
          AND variant_product_id=@productId AND batch_key=@batchKey
          AND id>@receiptBaseline AND unit_cost_usd IS @costPriceUsd)))
        THEN 1 ELSE json('IMPORT_RECEIPT_TARGET_CHANGED') END`,
      params,
    },
    {
      // The landing branch is still active and was never retired into another (CUTOVER-LR): the pre-read above
      // resolved it, and a branch disabled before this batch must not receive stock nobody can sell. A sealed
      // redelivery (no pending journal row) is a no-op either way.
      sql: `SELECT CASE WHEN NOT (${guard}) OR EXISTS (SELECT 1 FROM branches
          WHERE id = @branchId AND COALESCE(is_active, 1) = 1 AND successor_branch_id IS NULL)
        THEN 1 ELSE json_extract('[1]', '${LANDING_INACTIVE_PATH}') END AS landing_branch_guard`,
      params,
    },
    ...(redirect ? [{
      // The confirmed redirect: the addressed branch is still retired and the landing still takes stock.
      sql: `SELECT CASE WHEN NOT (${guard}) OR (${branchEffectGuardPredicate('@branchRedirectGuardsJson')})
        THEN 1 ELSE json_extract('[1]', '${REDIRECT_CHANGED_PATH}') END AS branch_redirect_guard`,
      params: { ...params, branchRedirectGuardsJson: JSON.stringify([{ addressed: redirect, effect: branchId, sells: 0 }]) },
    }] : []),
    {
      sql: `INSERT OR IGNORE INTO product_batches
              (variant_product_id, batch_key, lot_code, received_at, is_active, notes, batch_number, supplier_id, supplier_name, unit_cost_usd, received_branch_id, received_branch_name)
            SELECT @productId, @batchKey, @lotCode, @receivedAt, 1, @reason,
              (SELECT COALESCE(MAX(batch_number), 0) + 1 FROM product_batches WHERE variant_product_id=@productId),
              @supplierId, @supplierName, @costPriceUsd, @branchId, (SELECT name FROM branches WHERE id=@branchId)
            WHERE ${guard}`,
      params,
    },
    {
      // The add may land on an EXISTING lot (INSERT OR IGNORE above). A lot
      // with no supplier/cost yet adopts this row's; values already recorded
      // on the lot win — first attribution sticks, imports never rewrite it.
      // Same exception as lib/productBatches.ts LOT_ATTRIBUTION_SET_SQL: a lot
      // whose receipts were all reverted (received_quantity 0) keeps its old
      // supplier only until a receipt that carries one lands on it.
      // A matching inactive lot is reactivated in this same atomic batch so
      // the received stock remains reachable from POS/FIFO reads.
      sql: `UPDATE product_batches SET
              is_active = 1,
              supplier_name = CASE WHEN received_quantity = 0 AND (@supplierId IS NOT NULL OR @supplierName IS NOT NULL) THEN @supplierName ELSE COALESCE(supplier_name, @supplierName) END,
              supplier_id = CASE WHEN received_quantity = 0 AND (@supplierId IS NOT NULL OR @supplierName IS NOT NULL) THEN @supplierId ELSE COALESCE(supplier_id, @supplierId) END,
              unit_cost_usd = CASE WHEN received_quantity = 0 AND @costPriceUsd IS NOT NULL THEN @costPriceUsd ELSE COALESCE(unit_cost_usd, @costPriceUsd) END
            WHERE variant_product_id = @productId AND batch_key = @batchKey
              AND ${guard}`,
      params,
    },
    {
      // Cumulative received total (0067): EVERY applied add counts, create
      // and top-up alike — unlike the fill-if-NULL attribution above. The
      // pending guard keeps redeliveries from double-counting, same as
      // every other statement in this batch. Receiving branch (0070) rides
      // along fill-if-NULL: an add landing on an existing lot only fills a
      // branch that was never recorded — first attribution sticks.
      // 0080: the money accumulates the same way the quantity does. Before
      // it, a lot's spend was read as `received_quantity * unit_cost_usd` --
      // and since batch_key is the date code, a second receipt of the same
      // product on the same day tops THIS lot up, so its units were valued
      // at the FIRST receipt's cost. @costPriceUsd is NULL whenever the
      // source row recorded no price. That receipt's money is then unknown,
      // so the running total is unknown too: neither a $0 contribution nor a
      // sibling receipt's price, and a lot whose earlier receipt was unknown
      // does not become "known" by adding a priced top-up to it.
      sql: `UPDATE product_batches SET received_quantity = COALESCE(received_quantity, 0) + @quantity,
              received_cost_usd = CASE WHEN @totalCostUsd IS NULL THEN NULL
                WHEN received_cost_usd IS NULL AND COALESCE(received_quantity, 0) > 0 THEN NULL
                ELSE ROUND(COALESCE(received_cost_usd, 0) + @totalCostUsd, 4) END,
              received_branch_id = CASE WHEN received_quantity = 0 THEN @branchId ELSE COALESCE(received_branch_id, @branchId) END,
              received_branch_name = CASE WHEN received_quantity = 0 OR received_branch_id IS NULL THEN (SELECT name FROM branches WHERE id=@branchId) ELSE received_branch_name END
            WHERE variant_product_id = @productId AND batch_key = @batchKey AND ${guard}`,
      params,
    },
    {
      sql: `INSERT INTO branch_batch_stock (batch_id, branch_id, quantity)
            SELECT id, @branchId, @quantity FROM product_batches
            WHERE variant_product_id = @productId AND batch_key = @batchKey AND ${guard}
            ON CONFLICT(batch_id, branch_id) DO UPDATE SET
              quantity = branch_batch_stock.quantity + excluded.quantity,
              updated_at = CURRENT_TIMESTAMP`,
      params,
    },
    {
      sql: `INSERT INTO branch_stock (product_id, branch_id, quantity)
            SELECT @productId, @branchId, @quantity WHERE ${guard}
            ON CONFLICT(product_id, branch_id) DO UPDATE SET
              quantity = branch_stock.quantity + excluded.quantity`,
      params,
    },
    {
      sql: `UPDATE products SET
              stock_quantity = COALESCE(stock_quantity, 0) + @quantity,
              selling_price_usd = CASE WHEN @sellingPriceUsd IS NULL THEN selling_price_usd
                ELSE MAX(COALESCE(selling_price_usd, 0), @sellingPriceUsd) END,
              wholesale_price_usd = CASE WHEN @wholesalePriceUsd IS NULL THEN wholesale_price_usd
                ELSE MAX(COALESCE(wholesale_price_usd, 0), @wholesalePriceUsd) END,
              updated_at = CURRENT_TIMESTAMP
            WHERE id = @productId AND ${guard}`,
      params,
    },
    {
      // 0084: the add just created/topped exactly one lot (keyed
      // productId+batchKey above), so the movement records it.
      sql: `INSERT INTO inventory_movements
              (product_id, product_name, branch_id, branch_name${redirect ? ', addressed_branch_name' : ''}, movement_type, quantity,
               unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, created_at, batch_id)
            SELECT @productId, @productName, @branchId, @branchName${redirect ? ', @addressedBranchName' : ''}, 'add', @quantity,
              @costPriceUsd, NULL,
              @totalCostUsd, NULL,
              @reason, @receivedAt,
              (SELECT id FROM product_batches WHERE variant_product_id = @productId AND batch_key = @batchKey)
            WHERE ${guard}`,
      params,
    },
    {
      ...catalogCostRecomputeStatement(productId),
      sql: `${catalogCostRecomputeStatement(productId).sql} AND ${guard}`,
      params,
    },
    {
      sql: `UPDATE import_stock_action_commits SET status = 'applied', applied_at = CURRENT_TIMESTAMP
            WHERE job_id = @jobId AND action_key = @actionKey AND status = 'pending'`,
      params,
    },
    ...together,
  ], 'retry').catch(rethrowBranchGuardFailure)

  // No post-commit verify read: db.batch is atomic and its final statement
  // flips this row's status to 'applied', and the pre-read above already
  // returns early for an already-applied row -- a verify would only confirm
  // what the atomic batch guarantees. Dropped to save a round-trip per unit.

  // Catalog recomputation precedes the applied seal in that same batch.

  return { actionKey, applied: true, alreadyApplied: false }
}

export interface StockedLot {
  product_id: number
  branch_id: number
  id: number
  quantity: number
  unit_cost_usd: number | null
  batch_key: string | null
  lot_code: string | null
  expiry_date: string | null
}

/**
 * Every received date of the products that still holds stock at the branches, in the order the till sells them. One read.
 * CROSS JOIN keeps the order products, their dates, their stock: left to itself SQLite reads every stocked date of the branch.
 */
export function readStockedLots(db: D1Compat, productIds: number[], branchIds: number[]): Promise<StockedLot[]> {
  return db.prepare(`SELECT pb.variant_product_id AS product_id, bbs.branch_id, pb.id, bbs.quantity, pb.unit_cost_usd, pb.batch_key, pb.lot_code, pb.expiry_date
    FROM json_each(@products) wanted
    CROSS JOIN product_batches pb ON pb.variant_product_id = wanted.value AND pb.is_active = 1
    CROSS JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id AND bbs.branch_id IN (SELECT value FROM json_each(@branches)) AND bbs.quantity > 0
    ORDER BY (pb.expiry_date IS NULL), pb.expiry_date, pb.received_at, pb.id`)
    .all<StockedLot>({ products: JSON.stringify([...new Set(productIds)]), branches: JSON.stringify([...new Set(branchIds)]) })
}

interface SaleAllocation {
  batchId: number
  quantity: number
  lotCode: string | null
  expiryDate: string | null
}

interface NormalizedSaleLine extends UnifiedStockSaleLine {
  rowNumber: number
  productId: number
  productName: string
  branchId: number
  branchName: string
  quantity: number
  sellingPriceUsd: number
  costPriceUsd: number | null
  batchLabel: string
  allocations: SaleAllocation[]
}

/** The lines in receipts of at most 8, in the order of the sheet. A row that sells at several branches stays on one receipt. */
function receiptsOf(lines: NormalizedSaleLine[]): NormalizedSaleLine[][] {
  const receipts: NormalizedSaleLine[][] = []
  for (let at = 0; at < lines.length;) {
    let end = at + 1
    while (end < lines.length && lines[end].rowNumber === lines[at].rowNumber) end += 1
    const row = lines.slice(at, end)
    const open = receipts[receipts.length - 1]
    if (open && open.length + row.length <= MAX_RECEIPT_LINES) open.push(...row)
    else receipts.push(row)
    at = end
  }
  return receipts
}

/**
 * Atomically commits one `sale`/`saleN` import group: every receipt of it in one transaction, or nothing.
 *
 * Each table is written by one statement however many lines there are, so a day of sales costs the same number of
 * statements as a single line and fits every plan. The journal key names the group, so a group is written once.
 */
export async function applyUnifiedStockSale(db: D1Compat, input: UnifiedStockSaleInput, lookAgain = true): Promise<UnifiedStockCommitResult> {
  const jobId = String(input.jobId || '').trim()
  const saleGroupKey = String(input.saleGroupKey || '').trim().slice(0, 120)
  if (!jobId) throw new Error('Import job id is required')
  if (!saleGroupKey) throw new Error('Sale group is required')
  if (!Array.isArray(input.lines) || input.lines.length === 0) throw new Error('Sale group has no lines')
  const tooLong = sheetSaleTooLong(input.lines.length, Boolean(input.oneReceipt), input.maxLines)
  if (tooLong) throw new Error(tooLong)
  // Same: an already-ISO date carried through from the import rows.
  const soldAt = normalizeToIsoDate(input.date, 'month-first')
  if (!soldAt) throw new Error('Sale date is invalid')

  const groupHash = await sha256Hex(saleGroupKey)
  const actionKey = `sale:${groupHash.slice(0, 32)}`
  const clientRequestId = `stock-import-sale:${jobId}:${groupHash}`
  const existing = await db.prepare(`
    SELECT status FROM import_stock_action_commits WHERE job_id = @jobId AND action_key = @actionKey
  `).get<{ status: string }>({ jobId, actionKey })
  if (existing?.status === 'applied') return { actionKey, applied: true, alreadyApplied: true }

  // One row may sell at several branches, each once.
  const seenRows = new Set<string>()
  const lines: NormalizedSaleLine[] = input.lines.map((line) => {
    const rowNumber = positiveInteger(line.rowNumber, 'Row number')
    const rowAtBranch = `${rowNumber}:${line.branchId}`
    if (seenRows.has(rowAtBranch)) throw new Error(`Sale group repeats row ${rowNumber}`)
    seenRows.add(rowAtBranch)
    const productName = String(line.productName || '').trim().slice(0, 240)
    const branchName = String(line.branchName || '').trim().slice(0, 160)
    if (!productName) throw new Error(`Product name is required on row ${rowNumber}`)
    if (!branchName) throw new Error(`Branch name is required on row ${rowNumber}`)
    return {
      ...line,
      rowNumber,
      productId: positiveInteger(line.productId, 'Product id'),
      productName,
      branchId: positiveInteger(line.branchId, 'Branch id'),
      branchName,
      quantity: positiveFinite(line.quantity, 'Quantity'),
      sellingPriceUsd: requiredMoney(line.sellingPriceUsd, 'Selling price'),
      costPriceUsd: optionalMoney(line.costPriceUsd),
      batchLabel: normalizedBatchLabel(line.batchLabel),
      allocations: [],
    }
  })

  // The import payload carries a branch label for review, but the permission
  // boundary is the current branch row. Read every referenced branch once,
  // reject a missing id, and run the same branchCanSell-backed guard as POS
  // before constructing any write statement. An already-applied replay has
  // returned above, so this only gates a new generated sale.
  const branchIds = [...new Set(lines.map((line) => line.branchId))]
  // role: a sale line is allowed by the branch ROLE (LC Store sells); the name is only a label.
  const branchRows = await db.prepare(`
    SELECT id, name, role, is_active, (SELECT value FROM settings WHERE key = 'exchange_rate') AS shop_rate FROM branches
    WHERE id IN (SELECT value FROM json_each(@branches))
  `).all<{ id: number; name: string | null; role: string | null; is_active: number | null; shop_rate: string | null }>({ branches: JSON.stringify(branchIds) })
  if (branchRows.length !== branchIds.length) throw new Error('Sale branch does not exist')
  // The shop's own rate and the riel of every amount, as the till books them.
  const exchangeRate = Number(branchRows[0].shop_rate) > 0 ? Number(branchRows[0].shop_rate) : 4100
  const unsellableBranch = firstUnsellableBranch(branchRows)
  if (unsellableBranch || branchRows.some((branch) => Number(branch.is_active ?? 1) !== 1)) throw new Error(WAREHOUSE_NOT_SELLABLE_ERROR)
  const branchNameById = new Map(branchRows.map((branch) => [Number(branch.id), String(branch.name || '').trim()]))
  for (const line of lines) line.branchName = branchNameById.get(line.branchId) || line.branchName

  // Read the received dates once, then reserve them in memory in row order.
  // The live quantities are asserted again *inside* db.batch; these reads
  // decide allocation shape, not transaction safety.
  const productIds = [...new Set(lines.map((line) => line.productId))]
  const dated = new Map((await db.prepare(`
    SELECT p.id, EXISTS (SELECT 1 FROM product_batches pb WHERE pb.variant_product_id = p.id AND pb.is_active = 1) AS dated
    FROM products p WHERE p.id IN (SELECT value FROM json_each(@products))
  `).all<{ id: number; dated: number }>({ products: JSON.stringify(productIds) })).map((row) => [Number(row.id), Boolean(row.dated)]))
  const missing = productIds.find((productId) => !dated.has(productId))
  if (missing) throw new Error(`Product ${missing} does not exist`)
  const pools = new Map<string, StockedLot[]>()
  for (const lot of await readStockedLots(db, productIds, branchIds)) {
    const poolKey = `${lot.product_id}:${lot.branch_id}`
    pools.set(poolKey, [...(pools.get(poolKey) || []), { ...lot, quantity: Number(lot.quantity) || 0 }])
  }

  // Explicit operator choices reserve their named batch before automatic
  // FIFO lines draw from the same pool. Otherwise an earlier unlabelled row
  // could consume that stock and make a valid explicit choice fail.
  const allocationOrder = [
    ...lines.filter((line) => line.batchLabel),
    ...lines.filter((line) => !line.batchLabel),
  ]
  for (const line of allocationOrder) {
    if (!dated.get(line.productId)) continue // Legacy product without batch history: aggregate stock is authoritative.
    const pool = pools.get(`${line.productId}:${line.branchId}`) || []
    let remaining = line.quantity
    const candidates = line.batchLabel
      ? pool.filter((batch) => normalizedBatchLabel(batch.batch_key || batch.lot_code) === line.batchLabel)
      : pool
    if (line.batchLabel && candidates.length === 0) throw new Error(sheetRowDateUnknown(line.rowNumber))
    for (const batch of candidates) {
      if (remaining <= 0) break
      if (batch.quantity <= 0) continue
      const take = Math.min(remaining, batch.quantity)
      line.allocations.push({ batchId: Number(batch.id), quantity: take, lotCode: batch.lot_code, expiryDate: batch.expiry_date })
      batch.quantity -= take
      remaining -= take
    }
    if (remaining > 0.0000001) throw new Error(sheetRowShort(line.rowNumber))
  }

  const sold = new Map<string, { productId: number; branchId: number; quantity: number }>()
  const taken = new Map<string, { batchId: number; branchId: number; quantity: number }>()
  for (const line of lines) {
    const key = `${line.productId}:${line.branchId}`
    const total = sold.get(key) || { productId: line.productId, branchId: line.branchId, quantity: 0 }
    total.quantity += line.quantity
    sold.set(key, total)
    for (const allocation of line.allocations) {
      const lotKey = `${allocation.batchId}:${line.branchId}`
      const lotTotal = taken.get(lotKey) || { batchId: allocation.batchId, branchId: line.branchId, quantity: 0 }
      lotTotal.quantity += allocation.quantity
      taken.set(lotKey, lotTotal)
    }
  }
  const soldJson = JSON.stringify([...sold.values()])
  const takenJson = JSON.stringify([...taken.values()])
  const firstRow = Math.min(...lines.map((line) => line.rowNumber))
  const guard = pendingGuard()
  const common = { jobId, actionKey }
  const statements: Array<{ sql: string; params: Record<string, unknown> }> = [{
    sql: `INSERT OR IGNORE INTO import_stock_action_commits
            (job_id, action_key, row_number, action_kind, status)
          VALUES (@jobId, @actionKey, @rowNumber, 'sale', 'pending')`,
    params: { ...common, rowNumber: firstRow },
  }, {
    sql: `INSERT INTO import_stock_action_guards (job_id, action_key, guard_key, guard_value)
          SELECT @jobId, @actionKey, 'stock', CASE WHEN EXISTS (
            SELECT 1 FROM json_each(@sold) x
            LEFT JOIN branch_stock bs ON bs.product_id = json_extract(x.value,'$.productId') AND bs.branch_id = json_extract(x.value,'$.branchId')
            WHERE COALESCE(bs.quantity, 0) < json_extract(x.value,'$.quantity')
          ) THEN 0 ELSE 1 END
          WHERE ${guard}`,
    params: { ...common, sold: soldJson },
  }]
  // CUTOVER-LR: every line addressed to a retired branch whose landing the operator confirmed re-proves that pair in
  // this batch (addressed still retired, landing still active and selling). Absent while every branch is active.
  const redirectGuards = new Map<string, { addressed: number; effect: number; sells: 1 }>()
  for (const line of lines) {
    const addressed = positiveId(line.addressedBranchId)
    if (addressed) redirectGuards.set(`${addressed}>${line.branchId}`, { addressed, effect: line.branchId, sells: 1 })
  }
  if (redirectGuards.size) {
    statements.push({
      sql: `INSERT INTO import_stock_action_guards (job_id, action_key, guard_key, guard_value)
            SELECT @jobId, @actionKey, 'branch-redirect',
              CASE WHEN (${branchEffectGuardPredicate('@branchRedirectGuardsJson')}) THEN 1 ELSE 0 END
            WHERE ${guard}`,
      params: { ...common, branchRedirectGuardsJson: JSON.stringify([...redirectGuards.values()]) },
    })
  }
  if (taken.size) {
    statements.push({
      sql: `INSERT INTO import_stock_action_guards (job_id, action_key, guard_key, guard_value)
            SELECT @jobId, @actionKey, 'batch', CASE WHEN EXISTS (
              SELECT 1 FROM json_each(@taken) x
              LEFT JOIN branch_batch_stock bbs ON bbs.batch_id = json_extract(x.value,'$.batchId') AND bbs.branch_id = json_extract(x.value,'$.branchId')
              WHERE COALESCE(bbs.quantity, 0) < json_extract(x.value,'$.quantity')
            ) THEN 0 ELSE 1 END
            WHERE ${guard}`,
      params: { ...common, taken: takenJson },
    })
  }

  // Job-scoped: the sale group key is only date + ordinal ("sale", "sale2"),
  // so hashing it alone gave every import job's same-date group the SAME
  // number for a different sale (client_request_id is job-scoped, so nothing
  // deduped it). Still deterministic per job, so a same-job retry is stable.
  const receiptHash = await sha256Hex(`${jobId}:${saleGroupKey}`)
  const receiptBase = `IMP-${soldAt.replace(/-/g, '')}-${receiptHash.slice(0, 8).toUpperCase()}`
  const receipts = receiptsOf(lines).map((receiptLines, index) => {
    const part = index ? `-${index + 1}` : ''
    const receiptNumber = `${receiptBase}${part}`
    const branches = new Set(receiptLines.map((line) => line.branchId))
    const subtotalUsd = Math.round(receiptLines.reduce((sum, line) => sum + line.quantity * line.sellingPriceUsd, 0) * 100) / 100
    return {
      lines: receiptLines,
      row: {
        receiptNumber,
        clientRequestId: `${clientRequestId}${part}`,
        branchId: branches.size === 1 ? receiptLines[0].branchId : null,
        branchName: branches.size === 1 ? receiptLines[0].branchName : 'Multiple branches',
        subtotalUsd,
        subtotalKhr: multiplyMoney4(subtotalUsd, exchangeRate),
        items: JSON.stringify(receiptLines.map((line) => ({
          row: line.rowNumber, product_id: line.productId, product_name: line.productName,
          branch_id: line.branchId, quantity: line.quantity, price_usd: line.sellingPriceUsd,
        }))),
        creationSnapshotJson: buildSaleCreationSnapshot({
          origin: 'stock_action_import',
          recordedAt: input.recordedAt,
          saleAt: soldAt,
          receiptNumber,
          actor: input.actor,
          cashierName: 'Unified stock import',
          saleStatus: 'completed',
          items: receiptLines.map((line) => ({
            product_id: line.productId,
            product_name: line.productName,
            quantity: line.quantity,
            applied_price_usd: line.sellingPriceUsd,
            total_usd: Math.round(line.quantity * line.sellingPriceUsd * 100) / 100,
          })),
          totalUsd: subtotalUsd,
          paymentMethod: 'Cash',
          paymentDetails: [{ method: 'Cash', amount_usd: subtotalUsd, amount_khr: 0 }],
          amountPaidUsd: subtotalUsd,
          amountPaidKhr: 0,
          changeUsd: 0,
          changeKhr: 0,
          isDelivery: false,
          deliveryFeeUsd: 0,
          customerSnapshot: null,
          membershipSnapshot: null,
        }),
      },
    }
  })
  const receiptsJson = JSON.stringify(receipts.map((receipt) => receipt.row))
  const receiptNumbers = JSON.stringify(receipts.map((receipt) => receipt.row.receiptNumber))
  // In-transaction receipt uniqueness (receipt_number has no UNIQUE index):
  // another sale holding one of these numbers fails the guard CHECK and rolls
  // the whole group back; reported below as a receipt collision.
  statements.push({
    sql: `INSERT INTO import_stock_action_guards (job_id, action_key, guard_key, guard_value)
          SELECT @jobId, @actionKey, 'receipt',
            CASE WHEN EXISTS (SELECT 1 FROM sales WHERE receipt_number IN (SELECT value FROM json_each(@receiptNumbers))) THEN 0 ELSE 1 END
          WHERE ${guard}`,
    params: { ...common, receiptNumbers },
  }, {
    sql: `INSERT INTO sales (
            receipt_number, client_request_id, cashier_name, branch_id, branch_name,
            payment_method, payment_currency, exchange_rate, subtotal_usd, subtotal_khr, total_usd, total_khr, amount_paid_usd,
            loyalty_accrual, sale_status, notes, items, creation_snapshot_json, created_at, updated_at
          )
          SELECT json_extract(r.value,'$.receiptNumber'), json_extract(r.value,'$.clientRequestId'), 'Unified stock import',
            json_extract(r.value,'$.branchId'), json_extract(r.value,'$.branchName'), 'Cash', 'USD', @exchangeRate,
            json_extract(r.value,'$.subtotalUsd'), json_extract(r.value,'$.subtotalKhr'), json_extract(r.value,'$.subtotalUsd'),
            json_extract(r.value,'$.subtotalKhr'), json_extract(r.value,'$.subtotalUsd'),
            ${loyaltyAccrualSql()}, 'completed', @notes, json_extract(r.value,'$.items'), json_extract(r.value,'$.creationSnapshotJson'), @soldAt, CURRENT_TIMESTAMP
          FROM json_each(@receipts) r WHERE ${guard} ORDER BY r.key`,
    params: { ...common, receipts: receiptsJson, exchangeRate, notes: `Unified stock import ${jobId}, group ${saleGroupKey}`, soldAt },
  })

  // The lines of all receipts, counted through: a line's sale item is found again by its place in this list.
  const written = receipts.flatMap((receipt) => receipt.lines.map((line) => ({ line, clientRequestId: receipt.row.clientRequestId })))
  const linesJson = JSON.stringify(written.map(({ line, clientRequestId: receipt }) => {
    const totalUsd = Math.round(line.quantity * line.sellingPriceUsd * 100) / 100
    // The sheet's own cost cell, $0 included. A blank cell is an unknown cost (NULL): the catalog cost of the day
    // this file is imported is not what a past sale's goods cost.
    const costPriceUsd = line.costPriceUsd ?? null
    const primaryAllocation = line.allocations[0]
    return {
      receipt, productId: line.productId, productName: line.productName, quantity: line.quantity, branchId: line.branchId, branchName: line.branchName,
      sellingPriceUsd: line.sellingPriceUsd, sellingPriceKhr: multiplyMoney4(line.sellingPriceUsd, exchangeRate),
      costPriceUsd, totalUsd, totalKhr: multiplyMoney4(totalUsd, exchangeRate),
      batchId: primaryAllocation?.batchId ?? null, batchLabel: primaryAllocation?.lotCode ?? null, batchExpiryDate: primaryAllocation?.expiryDate ?? null,
      addressedBranchName: positiveId(line.addressedBranchId) ? line.addressedBranchName ?? null : null,
      totalCostUsd: costPriceUsd == null ? null : multiplyMoney4(costPriceUsd, line.quantity),
      reason: `Unified stock import ${jobId}, group ${saleGroupKey}, row ${line.rowNumber}${addressedSuffix(line.addressedBranchName, line.branchName)}`,
      // Full coverage required: a single allocation that covers only part
      // of the line (rest drawn from legacy unlotted stock) must not
      // claim the whole movement for that lot.
      movementBatchId: line.allocations.length === 1 && line.allocations[0].quantity === line.quantity ? line.allocations[0].batchId : null,
    }
  }))
  const field = (name: string) => `json_extract(x.value,'$.${name}')`
  const lineOfItsSale = `FROM json_each(@lines) x CROSS JOIN sales s ON s.client_request_id = ${field('receipt')} AND s.client_request_id <> '' WHERE ${guard} ORDER BY x.key`
  statements.push({
    sql: `INSERT INTO sale_items (
            sale_id, product_id, product_name, quantity, unit, applied_price_usd, applied_price_khr,
            cost_price_usd, total_usd, total_khr, branch_id, price_mode, base_price_usd, base_price_khr,
            batch_id, batch_label, batch_expiry_date
          )
          SELECT s.id, ${field('productId')}, ${field('productName')}, ${field('quantity')}, 'pcs', ${field('sellingPriceUsd')}, ${field('sellingPriceKhr')},
            ${field('costPriceUsd')}, ${field('totalUsd')}, ${field('totalKhr')}, ${field('branchId')}, 'selling', ${field('sellingPriceUsd')}, ${field('sellingPriceKhr')},
            ${field('batchId')}, ${field('batchLabel')}, ${field('batchExpiryDate')}
          ${lineOfItsSale}`,
    params: { ...common, lines: linesJson },
  })
  if (taken.size) {
    const allocations = JSON.stringify(written.flatMap(({ line }, index) => line.allocations.map((allocation) => ({ ...allocation, at: index + 1, branchId: line.branchId }))))
    statements.push({
      sql: `INSERT INTO sale_item_batch_allocations (sale_item_id, batch_id, branch_id, quantity, lot_code, expiry_date)
            SELECT item.id, ${field('batchId')}, ${field('branchId')}, ${field('quantity')}, ${field('lotCode')}, ${field('expiryDate')}
            FROM json_each(@allocations) x JOIN (
              SELECT si.id, ROW_NUMBER() OVER (ORDER BY si.id) AS at
              FROM json_each(@receipts) r
              CROSS JOIN sales s ON s.client_request_id = json_extract(r.value,'$.clientRequestId') AND s.client_request_id <> ''
              CROSS JOIN sale_items si ON si.sale_id = s.id
            ) item ON item.at = ${field('at')}
            WHERE ${guard} ORDER BY x.key`,
      params: { ...common, allocations, receipts: receiptsJson },
    }, {
      sql: `UPDATE branch_batch_stock SET quantity = branch_batch_stock.quantity - json_extract(x.value,'$.quantity'), updated_at = CURRENT_TIMESTAMP
            FROM json_each(@taken) x
            WHERE branch_batch_stock.batch_id = json_extract(x.value,'$.batchId') AND branch_batch_stock.branch_id = json_extract(x.value,'$.branchId') AND ${guard}`,
      params: { ...common, taken: takenJson },
    })
  }
  const redirected = redirectGuards.size > 0
  statements.push({
    // 0084: single-lot lines stamp their lot; a line allocated across
    // several lots stays NULL (the per-lot detail is in
    // sale_item_batch_allocations), blank-honest.
    sql: `INSERT INTO inventory_movements (
            product_id, product_name, branch_id, branch_name${redirected ? ', addressed_branch_name' : ''}, movement_type,
            quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, reference_id, created_at, batch_id
          )
          SELECT ${field('productId')}, ${field('productName')}, ${field('branchId')}, ${field('branchName')}${redirected ? `, ${field('addressedBranchName')}` : ''}, 'sale',
            -${field('quantity')}, ${field('costPriceUsd')}, NULL, ${field('totalCostUsd')}, NULL, ${field('reason')}, s.id, @soldAt, ${field('movementBatchId')}
          ${lineOfItsSale}`,
    params: { ...common, lines: linesJson, soldAt },
  }, {
    sql: `UPDATE branch_stock SET quantity = branch_stock.quantity - json_extract(x.value,'$.quantity')
          FROM json_each(@sold) x
          WHERE branch_stock.product_id = json_extract(x.value,'$.productId') AND branch_stock.branch_id = json_extract(x.value,'$.branchId') AND ${guard}`,
    params: { ...common, sold: soldJson },
  }, {
    sql: `UPDATE products SET
            stock_quantity = COALESCE((SELECT SUM(quantity) FROM branch_stock WHERE product_id = products.id), 0),
            updated_at = CURRENT_TIMESTAMP
          WHERE id IN (SELECT json_extract(value,'$.productId') FROM json_each(@sold)) AND ${guard}`,
    params: { ...common, sold: soldJson },
  })
  statements.push(
    {
      sql: `DELETE FROM import_stock_action_guards WHERE job_id = @jobId AND action_key = @actionKey AND ${guard}`,
      params: common,
    },
    {
      sql: `UPDATE import_stock_action_commits SET status = 'applied', applied_at = CURRENT_TIMESTAMP
            WHERE job_id = @jobId AND action_key = @actionKey AND status = 'pending'`,
      params: common,
    },
  )

  try {
    await executeStockTransaction(db, statements, 'retry')
  } catch (error) {
    const own = new Set(receipts.map((receipt) => receipt.row.clientRequestId))
    const holder = (await db.prepare(`SELECT receipt_number, client_request_id FROM sales WHERE receipt_number IN (SELECT value FROM json_each(@receiptNumbers))`)
      .all<{ receipt_number: string; client_request_id: string | null }>({ receiptNumbers })).find((sale) => !own.has(String(sale.client_request_id)))
    if (holder) {
      throw new Error(`Sale group ${saleGroupKey} could not be recorded: receipt number ${holder.receipt_number} is already held by another sale. Nothing was written for this group.`)
    }
    // Sold in the moment between looking and writing: nothing was written, so look once more.
    if (lookAgain && /CHECK constraint failed/i.test(error instanceof Error ? error.message : '')) return applyUnifiedStockSale(db, input, false)
    throw error
  }
  const committed = await db.prepare(`
    SELECT status FROM import_stock_action_commits WHERE job_id = @jobId AND action_key = @actionKey
  `).get<{ status: string }>({ jobId, actionKey })
  if (committed?.status !== 'applied') throw new Error('Grouped sale did not commit')
  return { actionKey, applied: true, alreadyApplied: false }
}
