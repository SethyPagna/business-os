// Batch / lot / expiry-date tracking.
//
// Schema (cloudflare/migrations/0001_init.sql) has carried `product_batches`,
// `branch_batch_stock`, `sale_item_batch_allocations`, and
// `return_item_batch_allocations` since the original Postgres->D1 migration,
// but until now nothing in this app ever wrote to them (see the removed-
// route comment in routes/products.ts's old `/stats` handler, and the
// disclosure comment at the top of routes/inventory.ts) -- every batch
// query returned empty/zero. This file is the first real implementation:
// routes/batches.ts (CRUD + POS lookups) and routes/sales.ts (stock
// deduct/restore on sale/return) both depend on it.
//
// Design notes:
// - `product_batches.variant_product_id` is the FK to `products.id` --
//   named `variant_product_id` (not `product_id`) because a "product" row
//   in this app's model can itself be one variant of a grouped product;
//   batches always belong to one specific product row, never a group.
// - A batch's stock is per-branch, in `branch_batch_stock` (batch_id,
//   branch_id) -- the same batch can have different quantities sitting at
//   different branches, mirroring how plain (non-batched) stock already
//   works via `branch_stock`.
// - `product_batches.batch_key` + the unique index on
//   (variant_product_id, batch_key) is what lets `receiveBatchStock` "top
//   up" an existing batch instead of always creating a new row: when the
//   cashier/admin provides a lot code, batch_key is that lot code
//   (normalized), so receiving stock against the same lot code twice adds
//   to the same batch. Receipts with no lot code always create a new batch
//   (there's nothing to match on), keyed by a generated value that can
//   never collide with a real lot code.
// - FIFO ordering (`listBatchesForProduct`) is oldest-expiry-first, then
//   oldest-received-first, then id -- "sell the lot that expires soonest",
//   the standard expiry-tracked-inventory rule referenced in
//   routes/inventory.ts's disclosure comment.
import type { D1Compat } from './db'
import { receivingBranchAssertion } from './receivingBranch'
import { dateToBatchCode, isStorableDate, normalizeTypedDate } from './batchCode'
import { businessToday } from './businessDateWindow'
import { addMoney4, multiplyMoney4, nullableMoney4, roundMoney4, sellingPriceCeilCent } from './moneyPrecision'
import { buildInClause, selectInChunks } from './sqlBinding'
import { executeStockTransaction } from './stockTransaction'

export type ProductBatchRow = {
  id: number
  lot_code: string | null
  expiry_date: string | null
  received_at: string | null
  notes: string | null
  is_active: number
  quantity: number
  batch_number: number | null
  // D5a: the lot's supplier attribution rides with every list read so the
  // add-stock pickers can mirror first-attribution-sticks -- an attributed
  // lot shows its supplier read-only, an unattributed one offers the
  // picker (a choice there FILLS the blank, see receiveBatchStock's
  // COALESCE). Name-only rule: routes/batches.ts already lets the K6
  // image-only grant see supplier names; money terms are stripped there,
  // not here.
  supplier_id: number | null
  supplier_name: string | null
  // Optimistic-concurrency token: the lot's last-modified stamp, surfaced on
  // every list read so an editor can echo it back and the server can reject a
  // stale write (see routes/batches.ts's PATCH /:id conflict check).
  updated_at: string | null
}

function normalizeLotCode(lotCode: string | null | undefined): string | null {
  const trimmed = String(lotCode || '').trim()
  return trimmed ? trimmed : null
}

// Generated batch_key for lot-code-less receipts -- guaranteed not to
// collide with any normalized real lot code, which is always trimmed
// (so this leading/trailing-space-free-but-still-not-a-real-code marker
// can never equal one).
function generateBatchKey(): string {
  return ` no-lot:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`
}

// GET /api/batches/tracked-product-ids -- product ids that have a lot HOLDING STOCK (quantity > 0). Its only code reader is
// TransferModal single mode, which is unreachable today (mode has no setter; the live multiple mode loads each row's lots itself,
// and the POS stopped reading this list in 6.0.1639, where the lot sheet's own per-product check decides what it shows). The owner ruled on 14 Nov that its list shows only products whose lots still hold stock: an empty lot cannot be
// transferred. So an active zero-stock lot, a negative one or an inactive empty one no longer counts; an inactive lot with positive
// stock does (migration 0154 keeps every positive lot active, and its provenance still has to show). When branchId is given, only
// lots at that branch count, so another branch's lots do not make a product appear here.
// A product whose lots are all empty is not lost: the lot sheet, the returns restock (which finds its own lot by id) and the
// stock writers do not read this list. Ops diagnostics ops/queries/*-stock-ledgers.sql and branch-exceeds-lots.sql keep the wider
// "active or positive" test on purpose: they measure what the lot sheet shows, not what the Transfer list offers.
// Per-product batch COUNT for a list badge (Products + Inventory). The list
// reads deliberately do NOT ship every product's full batch array
// (production has ~6,700 batches -- the detail view loads them on demand),
// but the row badge still needs the real number instead of the 0 an absent
// array produced. So this attaches a scalar `batch_count` per row: the
// number of ACTIVE batches that still hold stock somewhere. Chunked for
// D1's bound-parameter limit (see lib/sqlBinding.ts). One implementation,
// used by both routes/inventory.ts and routes/products.ts, so the two pages
// can never disagree on how a batch is counted.
export async function attachBatchCounts(db: D1Compat, items: Array<Record<string, unknown>>): Promise<void> {
  const ids = Array.from(new Set(items.map((row) => Number(row.id)).filter((id) => Number.isFinite(id) && id > 0)))
  if (!ids.length) return
  const rows = await selectInChunks(ids, 0, (chunk) => {
    const { sql, params } = buildInClause('id', chunk)
    return db.prepare(`
      SELECT pb.variant_product_id AS product_id, COUNT(DISTINCT pb.id) AS batch_count
      FROM product_batches pb
      JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id AND bbs.quantity > 0
      WHERE pb.is_active = 1 AND pb.variant_product_id IN (${sql})
      GROUP BY pb.variant_product_id
    `).all<{ product_id: number; batch_count: number }>(params)
  })
  const countByProduct = new Map<number, number>()
  for (const row of rows) countByProduct.set(Number(row.product_id), Number(row.batch_count) || 0)
  for (const item of items) item.batch_count = countByProduct.get(Number(item.id)) || 0
}

// A receipt's unit cost, or null when none was recorded. Same acceptance
// rule the insert/top-up paths already applied inline (finite and >= 0),
// pulled out so the quantity write and the money write can never disagree
// about whether this particular receipt carried a price.
function unitCostForReceipt(value: unknown, preserveHistoricalPrecision = false): number | null {
  if (value == null) return null
  const cost = Number(value)
  if (!Number.isFinite(cost) || cost < 0) throw new Error('Unit cost must be a non-negative finite number')
  return preserveHistoricalPrecision ? cost : roundMoney4(cost)
}

// This receipt's own money: its quantity at its own unit cost, or null
// when no price was recorded for it.
function receiptCostUsd(unitCost: number | null, quantity: number): number | null {
  return unitCost === null ? null : multiplyMoney4(unitCost, quantity)
}

export type ReceiptCostPreimage = {
  batchExists: boolean
  receivedCostUsd: number | null
}

export type ReceiptLotCandidate = {
  id: number
  batch_key: string
  received_at: string | null
  unit_cost_usd: number | null
}
export type ReceiptLotTarget = {
  batchKey: string
  baselineBatchId: number
  existingBatchId: number | null
}

/** Who sold, how it is paid, and when (the stock-in session or import job; its retry is the same purchase). */
export type PurchaseIdentity = {
  time: string
  supplierId?: number | null
  supplierName?: string | null
  paymentStatus?: string | null
  creditDueDate?: string | null
}

/** The end of a purchase's lot key. Two deliveries of one day are one lot only when all of it is the same (owner, 27 Dec 2026). */
export function purchaseTag(purchase: PurchaseIdentity): string {
  const supplier = purchase.supplierId || String(purchase.supplierName ?? '').trim().toLowerCase() || ''
  return `:buy:${encodeURIComponent(JSON.stringify([purchase.time, supplier, purchase.paymentStatus || '', purchase.creditDueDate || '']))}`
}

/** Prospective receipt identity. Dates remain display labels, not price identity. */
// THE answer to "which received date do incoming goods join": every road asks it, and must say which purchase they are
// (null only for goods that are no purchase: a correction or a count).
export function resolveReceiptLotTarget(
  lots: ReceiptLotCandidate[],
  receivedAt: string,
  unitCostUsd: number | null,
  baselineBatchId: number,
  explicitBatchId: number | null | undefined,
  purchase: PurchaseIdentity | string | null,
): ReceiptLotTarget {
  // Null for a receipt that is no purchase (a correction, a count): it joins by date and cost as before. A string is the
  // tag of a purchase already recorded (a stock-in line moved to another date stays that purchase).
  const tag = !purchase ? '' : typeof purchase === 'string' ? purchase : purchaseTag(purchase)
  // Do not normalize an old recorded cost: a legacy five-place price is
  // distinct from a newly entered four-place price, never silently rewritten.
  const sameCost = (lot: ReceiptLotCandidate) => lot.unit_cost_usd === unitCostUsd
  if (explicitBatchId != null) {
    const lot = lots.find(candidate => Number(candidate.id) === explicitBatchId)
    if (!lot || lot.id <= baselineBatchId || !sameCost(lot)) {
      throw new Error('Selected received-date price or override baseline changed; choose the received date again.')
    }
    return { batchKey: lot.batch_key, baselineBatchId, existingBatchId: lot.id }
  }
  const eligible = lots.filter(lot => lot.id > baselineBatchId
    && String(lot.received_at || '').slice(0, 10) === receivedAt && sameCost(lot) && lot.batch_key.endsWith(tag))
    .sort((a, b) => a.id - b.id)[0]
  if (eligible) return { batchKey: eligible.batch_key, baselineBatchId, existingBatchId: eligible.id }
  // Deterministic identity makes competing equal-price receipts collide at
  // the guarded insert. Explicit zero and unknown cost never share identity.
  const key = ` receipt:${receivedAt}:cost:${unitCostUsd === null ? 'unknown' : unitCostUsd}:after:${baselineBatchId}`
  // A later authorized lot correction may have changed the price on a row
  // originally created under this key. Its durable identity must not move.
  const batchKey = lots.some(lot => lot.batch_key === key + tag)
    ? `${key}:next:${Math.max(...lots.map(lot => Number(lot.id)))}${tag}` : key + tag
  return { batchKey,
    baselineBatchId, existingBatchId: null }
}

export async function prepareReceiptLotTarget(db: D1Compat, input: {
  productId: number; receivedDate?: string | null; unitCostUsd?: number | null;
  batchId?: number | null; preserveHistoricalUnitCost?: boolean;
  /** A purchase's stock-in session or request, the same on a retry; null for a correction or a count. */
  purchaseTime: string | null; supplierId?: number | null; supplierName?: string | null;
  paymentStatus?: string | null; creditDueDate?: string | null;
}): Promise<ReceiptLotTarget & { maximumBatchId: number; existingReceivedCostUsd: number | null }> {
  const rows = await db.prepare(`SELECT pb.id,pb.batch_key,pb.received_at,pb.unit_cost_usd,pb.received_cost_usd,
    COALESCE((SELECT baseline_batch_id FROM product_cost_entries WHERE product_id=@productId ORDER BY id DESC LIMIT 1),0) AS baseline_batch_id,
    (SELECT COALESCE(MAX(id),0) FROM product_batches) AS maximum_batch_id
    FROM (SELECT 1) LEFT JOIN product_batches pb ON pb.variant_product_id=@productId`)
    .all<ReceiptLotCandidate & { received_cost_usd: number | null; baseline_batch_id: number; maximum_batch_id: number }>({ productId: input.productId })
  const lots = rows.filter(row => row.id != null)
  const target = resolveReceiptLotTarget(lots, normalizeTypedDate(input.receivedDate) || businessToday(),
    unitCostForReceipt(input.unitCostUsd, input.preserveHistoricalUnitCost === true), Number(rows[0]?.baseline_batch_id) || 0, input.batchId,
    input.purchaseTime ? { time: input.purchaseTime, supplierId: input.supplierId, supplierName: input.supplierName,
      paymentStatus: input.paymentStatus, creditDueDate: input.creditDueDate } : null)
  return { ...target, maximumBatchId: Number(rows[0]?.maximum_batch_id) || 0,
    existingReceivedCostUsd: lots.find(lot => lot.id === target.existingBatchId)?.received_cost_usd ?? null }
}

export type StockWriteStatement = {
  sql: string
  params?: Record<string, unknown> | unknown[]
}

export type ReceiveBatchPlanInput = {
  productId?: number | null
  productClientRequestId?: string | null
  branchId: number
  quantity: number
  expiryDate?: string | null
  receivedDate?: string | null
  notes?: string | null
  /** Who gives `notes`: named in the history row of a note this delivery replaces. */
  noteActor?: { id: number | null; name: string | null }
  batchId?: number | null
  supplierId?: number | null
  supplierName?: string | null
  unitCostUsd?: number | null
  /**
   * This receipt's own money when it is not quantity x unit cost: free units
   * ride at the effective cost, while the supplier was paid for the paid units.
   */
  receiptTotalUsd?: number | null
  paymentStatus?: 'paid' | 'credit' | null
  creditDueDate?: string | null
  /** Identity matching only (prepareReceiptLotTarget): find a lot by its stored legacy cost. Never makes a write unrounded. */
  preserveHistoricalUnitCost?: boolean
  /**
   * Required whenever a receipt records a unit cost. It freezes the current
   * cumulative lot total so the planner can add exactly in JS and guard that
   * preimage inside the same D1 batch instead of relying on SQLite REAL math.
   */
  receiptCostPreimage?: ReceiptCostPreimage
  /** Server-resolved target; never read directly from an operator payload. */
  receiptLotTarget?: ReceiptLotTarget
  /** Internal chunk-planner reservation for a NEW lot; never operator input. */
  reservedBatchId?: number
  /** Internal provenance key, e.g. a return event; never an operator lot code. */
  provenanceKey?: string
}

export type ReceiveBatchStatementPlan = {
  statements: StockWriteStatement[]
  productIdSql: string
  batchIdSql: string
  batchKey: string
  lotCode: string
  receivedAt: string
  params: Record<string, unknown>
}

// First attribution sticks on a top-up: a lot's recorded supplier / cost /
// payment is only filled where still NULL. The one exception is a lot that
// is fully reverted (received_quantity = 0 AND is_active = 0: every receipt
// on it was reverted or undone AND nothing of it remains in any branch's
// stock, see planUnreceiveBatchStock). A NEW receipt landing on such a lot
// (same product, same date code) is a different purchase, so it takes the
// row over completely -- supplier, cost and payment state all come from the
// new receipt, including a supplier-less receipt clearing the old supplier
// to NULL, so the old supplier's purchases list never keeps units it never
// sold. A lot that is merely zeroed but still "live" (is_active = 1,
// because stock of it still sits somewhere) is NOT this case and keeps
// first-attribution-sticks like any other lot.
// Prospective receipt resolution only reuses equal-cost lots after the
// latest manual override. Equal-cost same-day receipts from different
// suppliers can still share attribution; this policy remains per lot.
// Unqualified names are the stored row both in an UPDATE and in an upsert's
// DO UPDATE SET, so one fragment serves both receipt shapes below.
const LOT_ATTRIBUTION_SET_SQL = `
          supplier_name = CASE WHEN received_quantity = 0 AND is_active = 0 THEN @supplierName ELSE COALESCE(supplier_name, @supplierName) END,
          supplier_id = CASE WHEN received_quantity = 0 AND is_active = 0 THEN @supplierId ELSE COALESCE(supplier_id, @supplierId) END,
          unit_cost_usd = CASE WHEN received_quantity = 0 AND is_active = 0 THEN @unitCostUsd ELSE COALESCE(unit_cost_usd, @unitCostUsd) END,
          credit_due_date = CASE WHEN payment_status IS NULL OR (received_quantity = 0 AND is_active = 0) THEN @creditDueDate ELSE credit_due_date END,
          payment_status = CASE WHEN received_quantity = 0 AND is_active = 0 THEN @paymentStatus ELSE COALESCE(payment_status, @paymentStatus) END,
          received_branch_id = CASE WHEN received_quantity = 0 AND is_active = 0 THEN @receivedBranchId ELSE COALESCE(received_branch_id, @receivedBranchId) END,
          -- The label is written exactly when the id is (first attribution sticks), so a lot keeps
          -- naming the branch it was received at after that branch is renamed or retired.
          received_branch_name = CASE WHEN (received_quantity = 0 AND is_active = 0) OR received_branch_id IS NULL
            THEN (SELECT name FROM branches WHERE id = @receivedBranchId) ELSE received_branch_name END`

// Side-effect-free receipt planner. Stock-session commands use this inside
// their one operation batch; the legacy helper below uses the same plan so
// metadata can no longer commit ahead of stock even on older endpoints.
export function planReceiveBatchStock(input: ReceiveBatchPlanInput): ReceiveBatchStatementPlan {
  const reservedBatchId = input.reservedBatchId
  if (reservedBatchId !== undefined && (!Number.isSafeInteger(reservedBatchId) || reservedBatchId <= 0
    || !input.receiptLotTarget || input.receiptLotTarget.existingBatchId != null || input.batchId != null
    || input.provenanceKey || input.receiptCostPreimage?.batchExists
    || reservedBatchId <= input.receiptLotTarget.baselineBatchId)) {
    throw new Error('A receipt ID reservation requires a new eligible server-resolved lot')
  }
  const quantity = Number(input.quantity)
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('Quantity must be a positive number')
  const productId = Number(input.productId)
  const productClientRequestId = String(input.productClientRequestId || '').trim()
  if (!(Number.isSafeInteger(productId) && productId > 0) && !productClientRequestId) {
    throw new Error('A product id or stable product request id is required')
  }
  const branchId = Number(input.branchId)
  if (!Number.isSafeInteger(branchId) || branchId <= 0) throw new Error('A valid branch is required')
  const receivedAt = normalizeTypedDate(input.receivedDate) || businessToday()
  const lotCode = dateToBatchCode(receivedAt) as string
  const batchKey = input.provenanceKey ? ` event:${input.provenanceKey}` : input.receiptLotTarget?.batchKey ?? lotCode
  // A lot's cost is stored to 4 places whichever door wrote it (cost-4dp): preserveHistoricalUnitCost only widens the identity MATCH of
  // prepareReceiptLotTarget (a legacy 5-place lot is found by its own cost); the value a receipt writes is always rounded.
  const unitCostUsd = unitCostForReceipt(input.unitCostUsd)
  const receivedCost = unitCostUsd !== null && input.receiptTotalUsd != null
    ? roundMoney4(input.receiptTotalUsd)
    : receiptCostUsd(unitCostUsd, quantity)
  if (unitCostUsd !== null && !input.receiptCostPreimage) {
    throw new Error('A receipt cost preimage is required before recording priced stock')
  }
  // A lot whose earlier receipts have no recorded money keeps an unknown total: a known receipt added to it
  // never turns the whole lot's received cost into "known".
  const receivedCostAfter = receivedCost === null
    ? null
    : input.receiptCostPreimage?.batchExists
      ? input.receiptCostPreimage.receivedCostUsd == null ? null : addMoney4(input.receiptCostPreimage.receivedCostUsd, receivedCost)
      : receivedCost
  const paymentStatus = input.paymentStatus === 'paid' || input.paymentStatus === 'credit' ? input.paymentStatus : null
  const params: Record<string, unknown> = {
    productId: Number.isSafeInteger(productId) && productId > 0 ? productId : null,
    productClientRequestId: productClientRequestId || null,
    branchId,
    receivedBranchId: branchId,
    quantity,
    batchId: Number.isSafeInteger(Number(input.batchId)) && Number(input.batchId) > 0 ? Number(input.batchId) : null,
    batchKey,
    lotCode,
    receivedAt,
    expiryDate: input.expiryDate || null,
    expiryProvided: input.expiryDate !== undefined && input.expiryDate !== null ? 1 : 0,
    notes: input.notes || null,
    notesProvided: input.notes !== undefined && input.notes !== null ? 1 : 0,
    supplierId: Number.isSafeInteger(Number(input.supplierId)) && Number(input.supplierId) > 0 ? Number(input.supplierId) : null,
    supplierName: input.supplierName?.trim() || null,
    unitCostUsd,
    paymentStatus,
    creditDueDate: paymentStatus === 'credit' ? (input.creditDueDate || null) : null,
    receivedCostUsd: receivedCost,
    receivedCostBefore: input.receiptCostPreimage?.receivedCostUsd ?? null,
    receivedCostAfter,
    receivedCostBatchExists: input.receiptCostPreimage?.batchExists ? 1 : 0,
    receiptBaseline: input.receiptLotTarget?.baselineBatchId ?? 0,
    receiptExistingBatchId: input.receiptLotTarget?.existingBatchId ?? null,
    reservedBatchId: reservedBatchId ?? null,
  }
  const productIdSql = productClientRequestId
    ? `(SELECT id FROM products WHERE client_request_id = @productClientRequestId AND client_request_id <> '')`
    : '@productId'
  const explicitBatch = params.batchId != null
  const metadata: StockWriteStatement = explicitBatch
    ? {
        sql: `UPDATE product_batches SET
          is_active = 1,
          expiry_date = CASE WHEN @expiryProvided = 1 THEN @expiryDate ELSE expiry_date END,
          notes = CASE WHEN @notesProvided = 1 THEN @notes ELSE notes END,
          ${LOT_ATTRIBUTION_SET_SQL},
          received_quantity = COALESCE(received_quantity, 0) + @quantity,
          received_cost_usd = CASE WHEN @receivedCostUsd IS NULL THEN received_cost_usd
            ELSE @receivedCostAfter END,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = @batchId AND variant_product_id = ${productIdSql}`,
        params,
      }
    : {
        sql: `INSERT INTO product_batches (
          ${reservedBatchId !== undefined ? 'id,' : ''}
          variant_product_id, batch_key, lot_code, expiry_date, received_at, is_active, notes,
          batch_number, supplier_id, supplier_name, unit_cost_usd, payment_status, credit_due_date,
          received_quantity, received_branch_id, received_branch_name, received_cost_usd
        ) VALUES (
          ${reservedBatchId !== undefined ? '@reservedBatchId,' : ''}
          ${productIdSql}, @batchKey, @lotCode, @expiryDate, @receivedAt, 1, @notes,
          (SELECT COALESCE(MAX(batch_number), 0) + 1 FROM product_batches WHERE variant_product_id = ${productIdSql}),
          @supplierId, @supplierName, @unitCostUsd, @paymentStatus, @creditDueDate,
          @quantity, @receivedBranchId, (SELECT name FROM branches WHERE id = @receivedBranchId), @receivedCostUsd
        ) ON CONFLICT(variant_product_id, batch_key) DO UPDATE SET
          is_active = 1,
          expiry_date = CASE WHEN @expiryProvided = 1 THEN @expiryDate ELSE expiry_date END,
          notes = CASE WHEN @notesProvided = 1 THEN @notes ELSE notes END,
          ${LOT_ATTRIBUTION_SET_SQL},
          received_quantity = COALESCE(received_quantity, 0) + excluded.received_quantity,
          received_cost_usd = CASE WHEN excluded.received_cost_usd IS NULL THEN product_batches.received_cost_usd
            ELSE @receivedCostAfter END,
          updated_at = CURRENT_TIMESTAMP`,
        params,
      }
  const batchIdSql = explicitBatch
    ? '@batchId'
    : `(SELECT id FROM product_batches WHERE variant_product_id = ${productIdSql} AND batch_key = @batchKey)`
  // The note this delivery replaces stays in the received date's history, read in the same save just before it is overwritten.
  // Only sent when there is a new note and the received date can already exist: a new one costs nothing extra.
  const mayReplaceNote = params.notesProvided === 1 && (explicitBatch || !input.receiptLotTarget || input.receiptLotTarget.existingBatchId != null)
  const replacedNote: StockWriteStatement[] = !mayReplaceNote ? [] : [{
    sql: `INSERT INTO audit_logs(user_id,user_name,action,entity,entity_id,details,table_name,record_id,old_value,new_value)
      SELECT @noteActorId,@noteActorName,'batch_update','product_batch',CAST(lot.id AS TEXT),
        json_object('source','receipt','product_id',lot.variant_product_id,'lot_code',lot.lot_code),
        'product_batch',CAST(lot.id AS TEXT),json_object('notes',lot.notes),json_object('notes',@notes)
      FROM product_batches lot WHERE lot.variant_product_id=${productIdSql} AND ${explicitBatch ? 'lot.id=@batchId' : 'lot.batch_key=@batchKey'}
        AND TRIM(COALESCE(lot.notes,''))<>'' AND lot.notes IS NOT @notes`,
    params: { ...params, noteActorId: input.noteActor?.id ?? null, noteActorName: input.noteActor?.name ?? null },
  }]
  return {
    productIdSql,
    batchIdSql,
    batchKey,
    lotCode,
    receivedAt,
    params,
    statements: [
      { sql: `SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM products WHERE id=${productIdSql} AND is_active IS 1)
          THEN json_extract('[]','$[product_has_stock]') ELSE 1 END`, params },
      ...(reservedBatchId !== undefined ? [{
        sql: `INSERT INTO stock_session_guards(guard_value) SELECT CASE WHEN NOT EXISTS(
          SELECT 1 FROM product_batches WHERE id=@reservedBatchId) THEN 1 ELSE 0 END`, params,
      }] : []),
      ...(input.receiptLotTarget ? [{
        sql: `INSERT INTO stock_session_guards(guard_value) SELECT CASE WHEN
          COALESCE((SELECT baseline_batch_id FROM product_cost_entries WHERE product_id=${productIdSql} ORDER BY id DESC LIMIT 1),0)=@receiptBaseline
          AND ((@receiptExistingBatchId IS NULL AND NOT EXISTS (
            SELECT 1 FROM product_batches WHERE variant_product_id=${productIdSql} AND batch_key=@batchKey))
          OR EXISTS (SELECT 1 FROM product_batches WHERE id=@receiptExistingBatchId
            AND variant_product_id=${productIdSql} AND batch_key=@batchKey
            AND id>@receiptBaseline AND unit_cost_usd IS @unitCostUsd))
          THEN 1 ELSE 0 END`, params,
      }] : []),
      ...(receivedCost === null ? [] : [{
        sql: `INSERT INTO stock_session_guards(guard_value) SELECT CASE
          WHEN @receivedCostBatchExists = 1 THEN EXISTS(
            SELECT 1 FROM product_batches WHERE variant_product_id = ${productIdSql}
              AND ((@batchId IS NOT NULL AND id = @batchId)
                OR (@batchId IS NULL AND batch_key = @batchKey))
              AND received_cost_usd IS @receivedCostBefore
          )
          ELSE NOT EXISTS(
            SELECT 1 FROM product_batches WHERE variant_product_id = ${productIdSql}
              AND ((@batchId IS NOT NULL AND id = @batchId)
                OR (@batchId IS NULL AND batch_key = @batchKey))
          ) END`,
        params,
      }]),
      ...replacedNote,
      metadata,
      {
        sql: `INSERT INTO branch_batch_stock (batch_id, branch_id, quantity)
          VALUES (${batchIdSql}, @branchId, @quantity)
          ON CONFLICT(batch_id, branch_id) DO UPDATE SET
            quantity = branch_batch_stock.quantity + excluded.quantity,
            updated_at = CURRENT_TIMESTAMP`,
        params,
      },
      {
        sql: `INSERT INTO branch_stock (product_id, branch_id, quantity)
          VALUES (${productIdSql}, @branchId, @quantity)
          ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = branch_stock.quantity + excluded.quantity`,
        params,
      },
      {
        sql: `UPDATE products SET stock_quantity = COALESCE(stock_quantity, 0) + @quantity,
          updated_at = CURRENT_TIMESTAMP WHERE id = ${productIdSql}`,
        params,
      },
    ],
  }
}

// The batch_key a branch's snapshot-reconciliation lot for one date starts from.
function snapshotLotBatchKey(branchId: number, receivedAt: string): string {
  return ` snapshot:${branchId}:${receivedAt}`
}

// Every unit of a product held under a lot at one branch, active lots or not.
function branchLotQuantitySql(productId: string, branchId: string): string {
  return `(SELECT COALESCE(SUM(bbs.quantity),0) FROM branch_batch_stock bbs
    JOIN product_batches pb ON pb.id=bbs.batch_id WHERE pb.variant_product_id=${productId}
    AND bbs.branch_id=${branchId})`
}

// The batch_key of the snapshot-reconciliation lot to use. Reuse an active
// snapshot lot, but never unarchive a previous one. The fallback suffix is
// above every existing row id and is evaluated inside the atomic write group.
// After insertion this resolves to that active row.
function snapshotLotKeySql(productId: string, batchKey: string): string {
  return `COALESCE((SELECT batch_key FROM product_batches
    WHERE variant_product_id=${productId} AND is_active=1
      AND (batch_key=${batchKey} OR substr(batch_key,1,length(${batchKey})+8)=${batchKey}||':active:')
    ORDER BY id DESC LIMIT 1), CASE WHEN EXISTS (
      SELECT 1 FROM product_batches WHERE variant_product_id=${productId} AND batch_key=${batchKey}
    ) THEN ${batchKey}||':active:'||(SELECT COALESCE(MAX(id),0)+1 FROM product_batches) ELSE ${batchKey} END)`
}

// An inventory-import Set that RAISES a branch's count names no lot (the sheet
// has no lot column). The extra units land in the branch's snapshot-
// reconciliation lot for that date -- the lot planReconcileBranchSnapshot gives
// an uncovered product-import count -- as a DELTA, so the till (which reads
// lots) can sell them and the lot ledger moves with branch_stock and the
// movement (AL-STOCK B). Units the branch already held under no lot are folded
// into the same lot, as the snapshot count does, so the first lot of a product
// never hides them from the till. A count correction, not a purchase: no
// received quantity, cost or supplier is written.
//
// The caller increments branch_stock and re-derives the product total AFTER
// these statements, in the same batch: the fold reads the branch before it.
// `batchIdSql` resolves the lot for the movement row written after them.
export function planImportCountIncrease(input: { productId: number; branchId: number; quantity: number; receivedDate: string }): {
  statements: StockWriteStatement[]; batchIdSql: string; batchIdParams: Record<string, unknown>
} {
  const receivedAt = normalizeTypedDate(input.receivedDate)
  if (!receivedAt) throw new Error('A valid received date is required for a counted stock increase')
  if (![input.productId, input.branchId].every((n) => Number.isSafeInteger(n) && n > 0)
    || !Number.isFinite(input.quantity) || !(input.quantity > 0)) throw new Error('Invalid counted stock increase')
  const batchKey = snapshotLotBatchKey(input.branchId, receivedAt)
  const params = { productId: input.productId, branchId: input.branchId, quantity: input.quantity, receivedAt, batchKey, lotCode: dateToBatchCode(receivedAt) }
  const lotKey = snapshotLotKeySql('@productId', '@batchKey')
  const unlotted = `MAX(0, COALESCE((SELECT quantity FROM branch_stock WHERE product_id=@productId AND branch_id=@branchId),0)
    - ${branchLotQuantitySql('@productId', '@branchId')})`
  return {
    statements: [
      { sql: `INSERT INTO product_batches(variant_product_id,batch_key,lot_code,received_at,is_active,notes,batch_number,received_branch_id,received_branch_name)
        SELECT @productId,${lotKey},@lotCode,@receivedAt,1,'Stock counted up by an inventory import',
          (SELECT COALESCE(MAX(batch_number),0)+1 FROM product_batches WHERE variant_product_id=@productId),@branchId,(SELECT name FROM branches WHERE id=@branchId)
        WHERE 1
        ON CONFLICT(variant_product_id,batch_key) DO NOTHING`, params },
      { sql: `INSERT INTO branch_batch_stock(batch_id,branch_id,quantity)
        SELECT id,@branchId,@quantity+${unlotted} FROM product_batches
        WHERE variant_product_id=@productId AND is_active=1 AND batch_key=${lotKey}
        ON CONFLICT(batch_id,branch_id) DO UPDATE SET quantity=branch_batch_stock.quantity+excluded.quantity,updated_at=CURRENT_TIMESTAMP`, params },
    ],
    batchIdSql: `(SELECT id FROM product_batches WHERE variant_product_id=@countProductId AND is_active=1
      AND batch_key=${snapshotLotKeySql('@countProductId', '@countBatchKey')})`,
    batchIdParams: { countProductId: input.productId, countBatchKey: batchKey },
  }
}

// Absolute import counts retain the oldest dated lots up to the target count.
// Only an uncovered increase gets an explicit snapshot-reconciliation lot;
// its date is the import's receipt date, never the product's creation date.
// SQL computes against the state inside the caller's atomic row group, so
// repeated snapshots and two branches cannot add the same stock twice.
// Inactive lots still own their attributed units. Count and trim them too,
// without reactivating them; growth belongs in an active reconciliation lot.
export function planReconcileBranchSnapshot(input: {
  productId: number; branchId: number; quantity: number; receivedDate: string; batchId?: number
  /** The product import row that asks: its change is then written as a movement. */
  source?: { jobId: string; rowNumber: number }
}): StockWriteStatement[] {
  const receivedAt = normalizeTypedDate(input.receivedDate)
  if (!receivedAt) throw new Error('A valid received date is required for a stock snapshot')
  if (![input.productId, input.branchId].every((n) => Number.isSafeInteger(n) && n > 0)
    || !Number.isFinite(input.quantity) || input.quantity < 0) throw new Error('Invalid stock snapshot')
  const params = { ...input, batchId: input.batchId ?? null, receivedAt, batchKey: snapshotLotBatchKey(input.branchId, receivedAt), lotCode: dateToBatchCode(receivedAt) }
  const available = branchLotQuantitySql('@productId', '@branchId')
  const snapshotKey = snapshotLotKeySql('@productId', '@batchKey')
  // FIRST, so it reads the branch before anything below changes it. No movement when the figure is the same, which is also what a redelivered row finds.
  const actorSql = `(SELECT COALESCE(json_extract(policy_json,'$.apply_authorized_by_id'),created_by_id) FROM import_jobs WHERE id=@jobId)`
  const figure = (value: string) => `RTRIM(RTRIM(printf('%.6f',${value}),'0'),'.')`
  const movement: StockWriteStatement[] = input.source ? [{ sql: `INSERT INTO inventory_movements(product_id,product_name,branch_id,branch_name,movement_type,quantity,unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr,reason,reference_id,user_id,user_name,created_at)
      SELECT @productId,(SELECT name FROM products WHERE id=@productId),@branchId,(SELECT name FROM branches WHERE id=@branchId),
        CASE WHEN @quantity > held.q THEN 'in' ELSE 'out' END,ABS(@quantity-held.q),NULL,NULL,NULL,NULL,
        'Product import ' || @jobId || ', row ' || CAST(@rowNumber AS INTEGER) || ' (stock from ' || ${figure('held.q')} || ' to ' || ${figure('@quantity')} || ')',
        'product-import:' || @jobId || ':' || CAST(@rowNumber AS INTEGER),${actorSql},(SELECT COALESCE(name,username) FROM users WHERE id=${actorSql}),CURRENT_TIMESTAMP
      FROM (SELECT COALESCE((SELECT quantity FROM branch_stock WHERE product_id=@productId AND branch_id=@branchId),0) AS q) held WHERE @quantity <> held.q`,
    params: { productId: input.productId, branchId: input.branchId, quantity: input.quantity, jobId: input.source.jobId, rowNumber: input.source.rowNumber } }] : []
  return [
    ...movement,
    { sql: `INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,is_active,notes,batch_number,received_branch_id,received_branch_name)
      SELECT @batchId,@productId,${snapshotKey},@lotCode,@receivedAt,1,'Stock reconciled from product import snapshot',
        (SELECT COALESCE(MAX(batch_number),0)+1 FROM product_batches WHERE variant_product_id=@productId),@branchId,(SELECT name FROM branches WHERE id=@branchId)
      WHERE @quantity > ${available}
      ON CONFLICT(variant_product_id,batch_key) DO NOTHING`, params },
    { sql: `INSERT INTO branch_batch_stock(batch_id,branch_id,quantity)
      SELECT id,@branchId,@quantity-${available} FROM product_batches
      WHERE variant_product_id=@productId AND is_active=1 AND batch_key=${snapshotKey} AND @quantity > ${available}
      ON CONFLICT(batch_id,branch_id) DO UPDATE SET quantity=branch_batch_stock.quantity+excluded.quantity,updated_at=CURRENT_TIMESTAMP`, params },
    { sql: `WITH ranked AS MATERIALIZED (
        SELECT bbs.batch_id,bbs.quantity,COALESCE(SUM(bbs.quantity) OVER (
          ORDER BY (pb.received_at IS NULL),pb.received_at,pb.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS prior
        FROM branch_batch_stock bbs JOIN product_batches pb ON pb.id=bbs.batch_id
        WHERE pb.variant_product_id=@productId AND bbs.branch_id=@branchId
      ) UPDATE branch_batch_stock SET quantity=(SELECT MIN(r.quantity,MAX(0,@quantity-r.prior)) FROM ranked r WHERE r.batch_id=branch_batch_stock.batch_id),updated_at=CURRENT_TIMESTAMP
      WHERE branch_id=@branchId AND batch_id IN (SELECT batch_id FROM ranked)`, params },
    { sql: `INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(@productId,@branchId,@quantity)
      ON CONFLICT(product_id,branch_id) DO UPDATE SET quantity=excluded.quantity`, params },
    { sql: `UPDATE products SET stock_quantity=(SELECT COALESCE(SUM(quantity),0) FROM branch_stock WHERE product_id=@productId),updated_at=CURRENT_TIMESTAMP WHERE id=@productId`, params },
  ]
}

export async function getTrackedProductIds(db: D1Compat, branchId: number | null): Promise<number[]> {
  // Branch: idx_branch_batch_stock_branch_qty (branch_id, quantity DESC, batch_id) answers "positive lots at this branch" as one
  // range seek. No branch: the positive-only partial index idx_branch_batch_stock_positive_batch_0155 holds exactly these rows.
  const sql = `SELECT DISTINCT pb.variant_product_id AS productId
       FROM branch_batch_stock bbs
       JOIN product_batches pb ON pb.id = bbs.batch_id
       WHERE ${branchId ? 'bbs.branch_id = @branchId AND ' : ''}bbs.quantity > 0`
  const rows = await db.prepare(sql).all<{ productId: number }>(branchId ? { branchId } : {})
  return rows.map((row) => Number(row.productId)).filter((id) => Number.isFinite(id))
}

// GET /api/batches?productId=&branchId= -- every active batch for one
// product, with that batch's quantity at the given branch (0 if the batch
// has no stock at that branch), FIFO-ordered (soonest expiry first, then
// oldest received, then id).
export async function listBatchesForProduct(
  db: D1Compat,
  productId: number,
  branchId: number,
  options: { onlyAvailable?: boolean } = {},
): Promise<ProductBatchRow[]> {
  const rows = await db.prepare(`
    SELECT
      pb.id AS id,
      pb.lot_code AS lot_code,
      pb.expiry_date AS expiry_date,
      pb.received_at AS received_at,
      pb.notes AS notes,
      pb.is_active AS is_active,
      pb.batch_number AS batch_number,
      pb.supplier_id AS supplier_id,
      pb.supplier_name AS supplier_name,
      pb.updated_at AS updated_at,
      COALESCE(bbs.quantity, 0) AS quantity
    FROM product_batches pb
    LEFT JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id AND bbs.branch_id = @branchId
    WHERE pb.variant_product_id = @productId AND pb.is_active = 1
    ${options.onlyAvailable ? 'AND COALESCE(bbs.quantity, 0) > 0' : ''}
    ORDER BY (pb.expiry_date IS NULL), pb.expiry_date ASC, pb.received_at ASC, pb.id ASC
  `).all<ProductBatchRow>({ productId, branchId })
  return rows.map((row) => ({ ...row, quantity: Number(row.quantity) || 0 }))
}

// The product details window's branch choice. Ids travel as ONE bound JSON value, whatever their number.
export const MAX_BRANCH_IDS = 50
export const BRANCH_ID_LIST_SQL = '(SELECT CAST(value AS INTEGER) FROM json_each(@branchIds))'
export const BRANCH_IDS_REFUSAL = { error: `branchIds must be a comma-separated list of at most ${MAX_BRANCH_IDS} branch ids` }

/** null = all branches (absent or empty); false = refused. */
export function parseBranchIds(raw: string | undefined): number[] | null | false {
  if (raw === undefined || raw === '') return null
  const parts = raw.split(',')
  if (parts.length > MAX_BRANCH_IDS || !parts.every((part) => /^[1-9]\d*$/.test(part) && Number.isSafeInteger(Number(part)))) return false
  return [...new Set(parts.map(Number))]
}

export type BranchQuantity = { branch_id: number; branch_name: string | null; quantity: number }

/**
 * listBatchesForProduct for several branches, or all (branchIds null): each received date once, `quantity` summed over them and split in
 * `branches`. With chosen branches a date is listed when it has a stock row at one of them or was received there. known_positive_quantity
 * covers inactive dates too, as the single-branch answer does, so one statement reads them and drops them here.
 */
export async function listBatchesAcrossBranches(
  db: D1Compat,
  productId: number,
  branchIds: number[] | null,
  options: { onlyAvailable?: boolean } = {},
): Promise<{ batches: Array<ProductBatchRow & { branches: BranchQuantity[] }>; knownPositiveQuantity: number }> {
  const rows = await db.prepare(`
    SELECT pb.id AS id, pb.lot_code AS lot_code, pb.expiry_date AS expiry_date, pb.received_at AS received_at, pb.notes AS notes,
      pb.is_active AS is_active, pb.batch_number AS batch_number, pb.supplier_id AS supplier_id, pb.supplier_name AS supplier_name,
      pb.updated_at AS updated_at, bbs.branch_id AS branch_id, b.name AS branch_name, bbs.quantity AS quantity
    FROM product_batches pb
    LEFT JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id${branchIds ? ` AND +bbs.branch_id IN ${BRANCH_ID_LIST_SQL}` : ''}
    LEFT JOIN branches b ON b.id = bbs.branch_id
    WHERE pb.variant_product_id = @productId${branchIds ? ` AND (bbs.batch_id IS NOT NULL OR pb.received_branch_id IN ${BRANCH_ID_LIST_SQL})` : ''}
    ORDER BY (pb.expiry_date IS NULL), pb.expiry_date ASC, pb.received_at ASC, pb.id ASC, bbs.branch_id ASC
  `).all<ProductBatchRow & { branch_id: number | null; branch_name: string | null }>(
    branchIds ? { productId, branchIds: JSON.stringify(branchIds) } : { productId })
  const lots = new Map<number, ProductBatchRow & { branches: BranchQuantity[] }>()
  let knownPositiveQuantity = 0
  for (const { branch_id, branch_name, quantity, ...lot } of rows) {
    const held = Number(quantity) || 0
    if (held > 0) knownPositiveQuantity += held
    if (Number(lot.is_active) !== 1) continue
    let entry = lots.get(lot.id)
    if (!entry) lots.set(lot.id, entry = { ...lot, quantity: 0, branches: [] })
    if (branch_id == null) continue
    entry.quantity += held
    entry.branches.push({ branch_id, branch_name, quantity: held })
  }
  const batches = [...lots.values()].filter((lot) => !options.onlyAvailable || lot.quantity > 0)
  return { batches, knownPositiveQuantity }
}

// Next per-product batch number -- stable once assigned (see migration
// 0016's backfill comment), computed fresh from the existing max rather
// than tracked as a separate counter row, matching the rest of this
// codebase's "derive from existing data" preference over adding new
// stateful counters. Only ever called for a genuinely NEW batch (a
// lot-code top-up reuses its existing row/number, see receiveBatchStock
// below).
async function nextBatchNumber(db: D1Compat, productId: number): Promise<number> {
  const row = await db.prepare(
    'SELECT COALESCE(MAX(batch_number), 0) + 1 AS next FROM product_batches WHERE variant_product_id = @productId',
  ).get<{ next: number }>({ productId })
  return Number(row?.next) || 1
}

// POST /api/batches -- receive stock into a batch. Creates a new batch, or
// tops up an existing one (same product + same date-derived batch code, or
// an explicit batchId from an interactive picker -- see Inventory's
// mandatory add-stock batch selection, routes/inventory.ts's /adjust).
// The batch code is no longer an operator-typed lot code -- "lot code can
// be removed... batch column is just a translated version of received
// date" (see lib/batchCode.ts's dateToBatchCode) -- so a receipt on the
// same calendar date and same recorded price can top up an eligible lot.
// Different prices or a newer manual override need a new internal identity;
// the visible date code is unchanged. Explicit mismatches fail closed.
//
// Also the ONLY place that should ever move branch_batch_stock, since it's
// the one function that keeps three figures in sync atomically: the
// batch's own per-branch quantity, the plain per-branch aggregate
// (branch_stock), and the denormalized per-product total
// (products.stock_quantity). Earlier versions of this function only wrote
// branch_batch_stock -- receiving stock through ReceiveBatchModal silently
// never moved the product's visible/aggregate stock anywhere else in the
// app (Products list, POS one-tap add, stats all read branch_stock/
// stock_quantity, never branch_batch_stock directly). Fixed here rather
// than patched at each caller, same "one place, not every write site"
// preference the rest of this file already follows (mirrorCostFields,
// nextBatchNumber).
export async function receiveBatchStock(db: D1Compat, input: {
  productId: number
  branchId: number
  quantity: number
  expiryDate?: string | null
  // Read day-first, dd/mm/yyyy (batchCode.ts's normalizeTypedDate), or this
  // app's own ISO date shape; blank/omitted defaults to today, same as
  // every other receive-stock date field in this app. Every caller is a
  // field a person typed into -- Inventory Adjust, Receive Batch, fast
  // stock-in -- and all of them render the day-first DateEntryInput, so a
  // month-first read here would contradict the screen that produced it.
  receivedDate?: string | null
  notes?: string | null
  noteActor?: ReceiveBatchPlanInput['noteActor']
  // Explicit existing batch chosen by the person (Inventory's add-stock
  // batch picker) -- when given, this always wins over date matching;
  // must actually belong to productId (see validation below) so a caller
  // that resolved a *different* target product after fetching this
  // product's batch list (the price-unlock case in routes/inventory.ts)
  // can't silently top up the wrong product's batch.
  batchId?: number | null
  // Migration 0062/0065: who this lot was bought from, what one unit cost,
  // and whether it is paid or on credit (with the due date the admin is
  // reminded about). First attribution sticks on top-ups, same rule as the
  // import writer: a lot's recorded supplier/cost is only filled where still
  // NULL -- except on a lot whose receipts were all reverted (see
  // LOT_ATTRIBUTION_SET_SQL), where the new receipt supplies its own.
  supplierId?: number | null
  supplierName?: string | null
  unitCostUsd?: number | null
  receiptTotalUsd?: number | null
  paymentStatus?: 'paid' | 'credit' | null
  creditDueDate?: string | null
  provenanceKey?: string
  preserveHistoricalUnitCost?: boolean
  /** A purchase's stock-in session: it then joins only a lot of the same supplier, payment, due date and session. */
  purchaseTime: string | null
  ordinaryReceiving?: true
  /** Internal stock-revert only: replay the recorded lot, not a new purchase. */
  historicalReceiptReplay?: boolean
  atomicMark?: import('./stockMutationReceipt').StockMutationAtomicMark
  // P4-4a: statements that need this receipt's own resolved batch_id (e.g. an
  // inventory_movements row logging the receipt) but can only be built once
  // batchKey is known -- built here, after that, and folded into the SAME
  // db.batch call below instead of costing the caller its own separate round
  // trip after this function returns. `resolvedBatchIdSql` is a subquery
  // fragment matching the exact same batch-identity rule the final SELECT
  // below uses (explicit @batchId when one was picked, else @productId +
  // @batchKey), so it can be dropped into a statement's own VALUES list.
  buildBatchStatements?: (ctx: { batchKey: string; lotCode: string; resolvedBatchIdSql: string }) => StockWriteStatement[]
  // F1: a plain Set that rides this batch needs the answers of its own statements (whether it closed a difference); every other caller gets the same return as before.
  wantResults?: boolean
}): Promise<{ batchId: number; created: boolean; batchNumber: number | null; lotCode: string; results?: unknown[] }> {
  const receivedAt = normalizeTypedDate(input.receivedDate) || businessToday()
  // Goods that have arrived are never dated ahead (one day for a fast clock). Imports and a replayed receipt do not pass here.
  if (!input.historicalReceiptReplay && input.batchId == null && Date.parse(receivedAt) - Date.parse(businessToday()) > 86_400_000) throw new Error('The date cannot be after today. កាលបរិច្ឆេទមិនអាចនៅក្រោយថ្ងៃនេះទេ។')
  if (!input.historicalReceiptReplay && input.expiryDate && !isStorableDate(input.expiryDate)) throw new Error('The expiry date cannot be read. មិនអាចអានកាលបរិច្ឆេទផុតកំណត់បានទេ។')
  let receiptLotTarget: ReceiptLotTarget | undefined
  if (input.historicalReceiptReplay && input.batchId == null) throw new Error('Historical receipt replay requires its recorded batch')
  if (!input.provenanceKey && !input.historicalReceiptReplay) receiptLotTarget = await prepareReceiptLotTarget(db, input)
  const batchKey = input.provenanceKey ? ` event:${input.provenanceKey}` : receiptLotTarget?.batchKey ?? dateToBatchCode(receivedAt) as string
  const before = input.batchId != null
    ? await db.prepare(
      'SELECT id,received_cost_usd FROM product_batches WHERE id = @id AND variant_product_id = @productId',
    ).get<{ id: number; received_cost_usd: number | null }>({ id: input.batchId, productId: input.productId })
    : await db.prepare(
      'SELECT id,received_cost_usd FROM product_batches WHERE variant_product_id = @productId AND batch_key = @batchKey',
    ).get<{ id: number; received_cost_usd: number | null }>({ productId: input.productId, batchKey })
  if (input.batchId != null && !before) throw new Error('Selected received date does not belong to this product')
  const hasEnteredCost = input.unitCostUsd != null
  const plan = planReceiveBatchStock({
    ...input,
    receiptLotTarget,
    receiptCostPreimage: hasEnteredCost
      ? { batchExists: Boolean(before), receivedCostUsd: before?.received_cost_usd ?? null }
      : undefined,
  })
  const resolvedBatchIdSql = `(SELECT id FROM product_batches WHERE variant_product_id = @productId AND
        ((@batchId IS NOT NULL AND id = @batchId) OR (@batchId IS NULL AND batch_key = @batchKey)) LIMIT 1)`
  const extraStatements = input.buildBatchStatements
    ? input.buildBatchStatements({ batchKey: plan.batchKey, lotCode: plan.lotCode, resolvedBatchIdSql })
    : []
  const statements = [
    ...(input.ordinaryReceiving ? [receivingBranchAssertion(input.branchId)] : []),
    ...plan.statements,
    ...(hasEnteredCost || receiptLotTarget ? [{ sql: 'DELETE FROM stock_session_guards', params: {} }] : []),
    ...extraStatements,
  ]
  const results = input.atomicMark?.execute ? await input.atomicMark.execute(db, statements) : await executeStockTransaction(db, statements, 'retry')
  const batch = await db.prepare(
    `SELECT id, batch_number, lot_code FROM product_batches
      WHERE variant_product_id = @productId AND
        ((@batchId IS NOT NULL AND id = @batchId)
          OR (@batchId IS NULL AND batch_key = @batchKey)) LIMIT 1`,
  ).get<{ id: number; batch_number: number | null; lot_code: string | null }>({
    batchId: input.batchId ?? null,
    productId: input.productId,
    batchKey: plan.batchKey,
  })
  if (!batch) throw new Error('Could not resolve received stock batch')
  return {
    batchId: Number(batch.id),
    created: !before && input.batchId == null,
    batchNumber: batch.batch_number != null ? Number(batch.batch_number) : null,
    lotCode: batch.lot_code ?? plan.lotCode,
    ...(input.wantResults && Array.isArray(results) ? { results } : {}),
  }
}

// A receipt may carry the selling price the operator typed for the product.
// The latest entered price wins, even when lower (owner, 30 Sep 2026), and it
// is rounded up to the cent like every selling price. KHR is optional: when it
// is not sent the row keeps its own KHR price.
export type ReceiptSellingPrice = { usd: number; khr: number | null }

/** undefined when no price was sent, null when one was sent but is unreadable. */
export function parseReceiptSellingPrice(usdValue: unknown, khrValue: unknown): ReceiptSellingPrice | null | undefined {
  const blank = (value: unknown) => value == null || (typeof value === 'string' && value.trim() === '')
  if (blank(usdValue)) return blank(khrValue) ? undefined : null
  try {
    const usd = sellingPriceCeilCent(usdValue as string | number)
    const khr = blank(khrValue) ? null : nullableMoney4(khrValue as string | number)
    if (khr != null && khr < 0) return null
    return { usd, khr }
  } catch {
    return null
  }
}

export type ReceiptSellingPriceRow = { id: number; selling_price_usd: number | null; selling_price_khr: number | null }

/** The price write a receipt carries, or null when the row already sells at that price. */
export function planReceiptSellingPrice(row: ReceiptSellingPriceRow, price: ReceiptSellingPrice): {
  statement: StockWriteStatement
  before: Record<string, number | null>
  after: Record<string, number | null>
} | null {
  const usdChanged = Number(row.selling_price_usd ?? 0) !== price.usd
  const khrChanged = price.khr != null && Number(row.selling_price_khr ?? 0) !== price.khr
  if (!usdChanged && !khrChanged) return null
  const before: Record<string, number | null> = { selling_price_usd: row.selling_price_usd }
  const after: Record<string, number | null> = { selling_price_usd: price.usd }
  if (price.khr != null) { before.selling_price_khr = row.selling_price_khr; after.selling_price_khr = price.khr }
  return {
    statement: {
      sql: `UPDATE products SET selling_price_usd = @sellingUsd${price.khr != null ? ', selling_price_khr = @sellingKhr' : ''},
          updated_at = CURRENT_TIMESTAMP WHERE id = @productId`,
      params: { productId: row.id, sellingUsd: price.usd, ...(price.khr != null ? { sellingKhr: price.khr } : {}) },
    },
    before,
    after,
  }
}

// Thrown when the chosen batch doesn't have enough
// at this branch -- distinct from a generic Error so routes/inventory.ts
// can report the batch's own available figure, not just "insufficient
// stock" (which would be misleading if the *product* has plenty of stock
// sitting in a different batch/lot).
export class InsufficientBatchStockError extends Error {
  available: number
  constructor(available: number) {
    super(`Only ${available} available under this received date at this branch`)
    this.name = 'InsufficientBatchStockError'
    this.available = available
  }
}

export type RemoveBatchStockPlanInput = {
  batchId: number
  productId: number
  branchId: number
  quantity: number
}

// Side-effect-free strict removal plan for callers that place lot stock,
// aggregate branch stock, and their surrounding domain write in one D1
// batch. Availability is read by the caller, while these unclamped updates
// make a stale concurrent decrement violate the stock CHECK and roll the
// entire action back instead of silently flooring a quantity at zero.
export function planRemoveStockFromBatch(input: RemoveBatchStockPlanInput): { statements: StockWriteStatement[] } {
  const batchId = Number(input.batchId)
  const productId = Number(input.productId)
  const branchId = Number(input.branchId)
  const quantity = Number(input.quantity)
  if (![batchId, productId, branchId].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new Error('A valid product, branch, and received date are required')
  }
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('Quantity must be a positive number')
  const params = { batchId, productId, branchId, quantity }
  return { statements: [
    {
      sql: `UPDATE branch_batch_stock SET quantity = quantity - @quantity, updated_at = datetime('now')
            WHERE batch_id = @batchId AND branch_id = @branchId`,
      params,
    },
    {
      sql: `UPDATE branch_stock SET quantity = quantity - @quantity
            WHERE product_id = @productId AND branch_id = @branchId`,
      params,
    },
    {
      sql: `UPDATE products SET stock_quantity = (
              SELECT COALESCE(SUM(quantity),0) FROM branch_stock WHERE product_id=@productId
            ), updated_at = CURRENT_TIMESTAMP WHERE id = @productId`,
      params,
    },
  ] }
}

// The compensating side of a receipt, for the writers that reverse one
// (lib/stockRevert.ts today; anything that un-receives a lot-stamped inflow
// tomorrow). A lot's supplier-facing columns -- received_quantity (0067),
// received_cost_usd (0080), payment_status/credit_due_date (0065) and the
// first-attribution supplier/cost (0062/0065) -- are what Contacts derives
// purchases, stock-in invoices, "not paid" balances and credit reminders
// from, so a reverted receipt that leaves them untouched keeps showing as a
// purchase. Rules, matching the stock-session undo's own lot target in
// lib/stockSession.ts:
//   - subtract THIS receipt's own units and money, never zero the row: two
//     same-day receipts share one lot (batch_key is the date code), and the
//     other receipt's purchase must survive.
//   - a lot that never tracked receipts (NULL received_quantity, pre-0067)
//     stays NULL rather than being guessed to 0; its payment state is left
//     alone because nothing says this was its only receipt.
//   - once the lot's tracked receipts are fully reverted (received_quantity
//     reaches 0) nothing was bought: the money resets to 0. The supplier,
//     unit cost, payment state and receiving branch STAY on the row -- they
//     are not on the movement, and reverting the revert (re-receiving) must
//     bring the purchase back under the same supplier and payment state.
//     Every purchase reader (Contacts purchases, the stock-in invoice report,
//     the credit reminder) treats "received_quantity 0 and no money" as "not
//     a purchase", so nothing is owed or listed meanwhile; and a new receipt
//     on the row supplies its own attribution (LOT_ATTRIBUTION_SET_SQL).
//   - once it is ALSO empty everywhere it leaves the pickers (is_active 0);
//     receiving on it again reactivates it.
// Run inside the caller's atomic db.batch AFTER the stock decrement so the
// emptiness test sees the post-revert quantities.
export function planUnreceiveBatchStock(input: { batchId: number; quantity: number; totalCostUsd: number | null }): StockWriteStatement[] {
  const batchId = Number(input.batchId)
  const quantity = Number(input.quantity)
  if (!Number.isSafeInteger(batchId) || batchId <= 0) throw new Error('A valid received date is required')
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('Quantity must be a positive number')
  const totalCostUsd = input.totalCostUsd == null ? null : roundMoney4(Number(input.totalCostUsd))
  const params = { batchId, quantity, totalCostUsd }
  return [
    {
      sql: `UPDATE product_batches SET
              received_quantity = CASE WHEN received_quantity IS NULL THEN NULL ELSE MAX(0, received_quantity - @quantity) END,
              received_cost_usd = CASE WHEN received_cost_usd IS NULL THEN NULL ELSE MAX(0, ROUND(received_cost_usd - COALESCE(@totalCostUsd, 0), 4)) END,
              updated_at = CURRENT_TIMESTAMP
            WHERE id = @batchId`,
      params,
    },
    {
      sql: `UPDATE product_batches SET received_cost_usd = 0
            WHERE id = @batchId AND received_quantity = 0 AND received_cost_usd IS NOT NULL`,
      params,
    },
    {
      sql: `UPDATE product_batches SET is_active = 0
            WHERE id = @batchId AND received_quantity = 0
              AND NOT EXISTS (SELECT 1 FROM branch_batch_stock WHERE batch_id = @batchId AND quantity > 0)`,
      params,
    },
  ]
}

// Resolves which batch a transferred lot should land in at the
// destination, for the one case where the destination isn't literally the
// same product row: routes/branches.ts's identity-merge (findIdentityMatch)
// can redirect a transfer's destination-side branch_stock to a *different*
// product_id that's the same real item under a different row -- when that
// happens, the batch has to be redirected too, since product_batches rows
// belong to one specific product_id and can't just move with the stock.
//
// Same "does this identify the same lot" rule as receiveBatchStock's own
// top-up check: an existing active batch on destProductId with the same
// lot_code (if the source batch has one) or, lacking a lot code, the same
// expiry_date, is treated as the same batch and reused (branch_batch_stock
// then just gains a row/quantity there, same as any other transfer). No
// match -> clone a new product_batches row under destProductId carrying
// the same lot_code/expiry_date/notes, so the destination product gains an
// equivalent batch instead of losing lot/expiry tracking on the transfer.
// FIFO ordering elsewhere (listBatchesForProduct) already sorts by
// expiry_date, so a cloned batch takes its place in that order for free --
// nothing extra to "rename" or reorder here.
export async function resolveDestinationBatch(
  db: D1Compat,
  sourceBatch: { lot_code: string | null; expiry_date: string | null; received_at?: string | null; notes: string | null },
  destProductId: number,
  options?: { writeGuard?: { sql: string; params?: Record<string, unknown> } },
): Promise<number> {
  const lotCode = normalizeLotCode(sourceBatch.lot_code)
  const match = lotCode
    ? await db.prepare(
        `SELECT id FROM product_batches WHERE variant_product_id = @productId AND is_active = 1 AND batch_key = @batchKey`,
      ).get<{ id: number }>({ productId: destProductId, batchKey: lotCode })
    : sourceBatch.expiry_date
      ? await db.prepare(
          `SELECT id FROM product_batches WHERE variant_product_id = @productId AND is_active = 1 AND expiry_date = @expiryDate ORDER BY id ASC LIMIT 1`,
        ).get<{ id: number }>({ productId: destProductId, expiryDate: sourceBatch.expiry_date })
      : null
  if (match) return Number(match.id)

  // Cloned batch on the destination product gets its own batch_number in
  // that product's own sequence too -- same "every product_batches INSERT
  // assigns one" rule receiveBatchStock follows above, so a transferred
  // batch doesn't end up with a NULL number and fall back to the bare
  // "Batch #id" label in formatDefaultBatchLabel (frontend/src/utils/
  // batchLabel.ts).
  const batchNumber = await nextBatchNumber(db, destProductId)
  const batchKey = lotCode || generateBatchKey()
  const insertStatement = {
    sql: `INSERT INTO product_batches (variant_product_id, batch_key, lot_code, expiry_date, received_at, is_active, notes, batch_number)
      VALUES (@productId, @batchKey, @lotCode, @expiryDate, @receivedAt, 1, @notes, @batchNumber)`,
    params: {
      productId: destProductId,
      batchKey,
      lotCode,
      expiryDate: sourceBatch.expiry_date || null,
      receivedAt: sourceBatch.received_at || null,
      notes: sourceBatch.notes || null,
      batchNumber,
    },
  }
  const results = await executeStockTransaction(db, [
    ...(options?.writeGuard ? [options.writeGuard] : []),
    insertStatement,
  ], 'retry')
  const insertedId = Number(results[results.length - 1]?.meta?.last_row_id ?? 0)
  if (!Number.isSafeInteger(insertedId) || insertedId <= 0) throw new Error('Destination received date was not created')
  return insertedId
}


// No MAX(0) clamp: taking more than the lot holds at the branch violates
// branch_batch_stock's CHECK(quantity >= 0) (migration 0058) and aborts the
// caller's whole atomic batch, so an oversell fails instead of flooring the lot.
export function decrementBatchStockStrictStatement(batchId: number, branchId: number, quantity: number): { sql: string; params: Record<string, unknown> } {
  return {
    sql: `UPDATE branch_batch_stock SET quantity = quantity - @quantity, updated_at = datetime('now')
          WHERE batch_id = @batchId AND branch_id = @branchId`,
    params: { batchId, branchId, quantity },
  }
}

export function incrementBatchStockStatement(batchId: number, branchId: number, quantity: number): { sql: string; params: Record<string, unknown> } {
  return {
    sql: `INSERT INTO branch_batch_stock (batch_id, branch_id, quantity) VALUES (@batchId, @branchId, @quantity)
          ON CONFLICT(batch_id, branch_id) DO UPDATE SET quantity = quantity + @quantity, updated_at = datetime('now')`,
    params: { batchId, branchId, quantity },
  }
}

// Restoring real, previously allocated sale stock makes its original lot
// selectable again. Keep both statements in the caller's atomic db.batch:
// activating first also satisfies the inactive-positive-stock invariant.
// Neither statement rewrites the lot's received date, cost or identity.
export function restoreBatchStockStatements(batchId: number, branchId: number, quantity: number): Array<{ sql: string; params: Record<string, unknown> }> {
  if (!Number.isFinite(quantity) || quantity <= 0) return []
  return [
    { sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM product_batches pb JOIN products p ON p.id=pb.variant_product_id
        WHERE pb.id=@batchId AND p.is_active IS NOT 1) THEN json_extract('[]','$[product_has_stock]') ELSE 1 END`, params: { batchId } },
    {
      sql: `UPDATE product_batches SET is_active = 1, updated_at = datetime('now') WHERE id = @batchId AND is_active IS NOT 1`,
      params: { batchId },
    },
    incrementBatchStockStatement(batchId, branchId, quantity),
  ]
}

// ---------------------------------------------------------------------------
// Z0: FIFO lot allocation for sales that did not explicitly pick a batch.
// The user's rule -- "returns and cancels must return stock to the SAME
// batch, never a new one" -- only works when the SALE knows which lot(s) it
// drew from, so a checkout line with no picked lot is auto-allocated across
// the product's active lots at that branch, oldest received first.

export type FifoLotAvailability = {
  batchId: number
  lotCode: string | null
  /** Operator-facing received date source; lotCode remains a wire/storage alias. */
  receivedAt?: string | null
  expiryDate: string | null
  available: number
}

// CROSS JOIN pins product_batches (variant_product_id index) as the outer
// loop: without table statistics SQLite otherwise walks every positive lot of
// the branch (idx_branch_batch_stock_branch_qty) and probes product_batches
// per lot. Same rows and ORDER BY either way.
//
// Active lots with sellable stock at the branch, oldest received_at first
// (NULL received dates sort last -- an undated legacy lot is drawn only
// after every dated one), then batch_number/id for a stable tiebreak.
export const TILL_LOT_ORDER_SQL = '(pb.received_at IS NULL) ASC, pb.received_at ASC, pb.batch_number ASC, pb.id ASC'
export async function readFifoLotAvailability(db: D1Compat, productId: number, branchId: number): Promise<FifoLotAvailability[]> {
  const rows = await db.prepare(`
    SELECT pb.id AS batch_id, pb.lot_code, pb.received_at, pb.expiry_date, bbs.quantity AS available
    FROM product_batches pb
    CROSS JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id AND bbs.branch_id = @branchId
    WHERE pb.variant_product_id = @productId AND pb.is_active = 1 AND bbs.quantity > 0
    ORDER BY ${TILL_LOT_ORDER_SQL}
  `).all<{ batch_id: number; lot_code: string | null; received_at: string | null; expiry_date: string | null; available: number }>({ productId, branchId })
  return rows.map((row) => ({
    batchId: Number(row.batch_id),
    lotCode: row.lot_code ?? null,
    receivedAt: row.received_at ?? null,
    expiryDate: row.expiry_date ?? null,
    available: Math.max(0, Number(row.available) || 0),
  }))
}

// Batched form of readFifoLotAvailability for a whole cart: fetches the FIFO
// lot availability for many (product, branch) pairs in ONE chunked query
// instead of one round-trip per product, then groups the rows by
// `product:branch` preserving the same FIFO order. The checkout's
// auto-allocation used to fire a read per batch-tracked line; a cart with
// several such lines is now a single round-trip.
export async function readFifoLotAvailabilityForCart(
  db: D1Compat,
  pairs: ReadonlyArray<{ productId: number; branchId: number }>,
): Promise<Map<string, FifoLotAvailability[]>> {
  const map = new Map<string, FifoLotAvailability[]>()
  const productIds = [...new Set(pairs.map((pair) => Number(pair.productId)).filter((id) => Number.isFinite(id) && id > 0))]
  const branchIds = [...new Set(pairs.map((pair) => Number(pair.branchId)).filter((id) => Number.isFinite(id) && id > 0))]
  if (!productIds.length || !branchIds.length) return map
  // reservedParams = branchIds.length -- those bind alongside each chunk of
  // product ids (branches are few, usually one POS branch).
  const rows = await selectInChunks(productIds, branchIds.length, (chunk) => db.prepare(`
    SELECT pb.variant_product_id AS product_id, bbs.branch_id AS branch_id,
           pb.id AS batch_id, pb.lot_code, pb.received_at, pb.expiry_date, bbs.quantity AS available
    FROM product_batches pb
    CROSS JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id
    WHERE pb.variant_product_id IN (${chunk.map(() => '?').join(',')})
      AND bbs.branch_id IN (${branchIds.map(() => '?').join(',')})
      AND pb.is_active = 1 AND bbs.quantity > 0
    ORDER BY pb.variant_product_id ASC, bbs.branch_id ASC,
             ${TILL_LOT_ORDER_SQL}
  `).all<{ product_id: number; branch_id: number; batch_id: number; lot_code: string | null; received_at: string | null; expiry_date: string | null; available: number }>([...chunk, ...branchIds]))
  for (const row of rows) {
    const key = `${Number(row.product_id)}:${Number(row.branch_id)}`
    const list = map.get(key) || []
    list.push({
      batchId: Number(row.batch_id),
      lotCode: row.lot_code ?? null,
      receivedAt: row.received_at ?? null,
      expiryDate: row.expiry_date ?? null,
      available: Math.max(0, Number(row.available) || 0),
    })
    map.set(key, list)
  }
  return map
}

export type FifoLotTake = { batchId: number; lotCode: string | null; receivedAt?: string | null; expiryDate: string | null; quantity: number }

// Pure split of `quantity` across the lots in the given (already FIFO)
// order, clamped to each lot's availability. Any remainder beyond what the
// lots can cover is returned as `uncovered` -- legacy stock the lot ledger
// never tracked; the sale still proceeds on branch_stock alone for that
// part, it is just not attributable to a lot (and so not restorable to one).
export function allocateAcrossLots(lots: FifoLotAvailability[], quantity: number): { takes: FifoLotTake[]; uncovered: number } {
  const takes: FifoLotTake[] = []
  let remaining = Math.max(0, Number(quantity) || 0)
  for (const lot of lots) {
    if (remaining <= 0) break
    const take = Math.min(lot.available, remaining)
    if (take <= 0) continue
    const allocation: FifoLotTake = { batchId: lot.batchId, lotCode: lot.lotCode, expiryDate: lot.expiryDate, quantity: take }
    // Keep optional metadata absent when the caller supplied no received-date
    // field. This preserves the pure allocator's minimal shape while real DB
    // rows still carry their nullable receivedAt value for audit/returns.
    if (lot.receivedAt !== undefined) allocation.receivedAt = lot.receivedAt
    takes.push(allocation)
    remaining -= take
  }
  return { takes, uncovered: remaining }
}

// True if this product row has ever had a batch created for it (active or
// not). Used by routes/inventory.ts's /adjust as the auto-routing signal
// for callers that omit `batchId` entirely -- undo/redo replay, bulk add-
// stock, and "clear stock to zero" have no interactive picker to source a
// batchId from, but a product that's already batch-tracked (has at least
// one product_batches row) still needs those writes to land in the batch
// ledger, or its aggregate stock (branch_stock/stock_quantity) silently
// drifts away from what listBatchesForProduct/the POS lot-picker shows. A
// product with zero batch rows ever has genuinely never used batch
// tracking, so it correctly keeps going through the plain applyStockDelta
// path unchanged -- this flag doesn't newly opt anything in, only stops
// already-opted-in products from being silently bypassed by callers that
// can't supply a batchId.
export async function productHasBatchHistory(db: D1Compat, productId: number): Promise<boolean> {
  const row = await db.prepare(
    'SELECT 1 AS found FROM product_batches WHERE variant_product_id = @productId LIMIT 1',
  ).get<{ found: number }>({ productId })
  return Boolean(row)
}

// FIFO allocation of `quantity` across a product's available lots at one
// branch, in the order the caller read them -- listBatchesForProduct's
// expiry-then-received-then-id order ("remove the lot that expires soonest"
// applies as much to a programmatic removal as to an interactive one).
// Pure: the caller reads the lots, planRemoveStockAcrossBatches below applies
// exactly this allocation and guards it, so a lot consumed between the read
// and the write fails the whole batch instead of being silently clamped.
export function fifoRemovalAllocations(
  lots: ReadonlyArray<{ id: number; quantity: number }>,
  quantity: number,
): Array<{ batchId: number; quantity: number }> {
  let remaining = Number(quantity)
  const allocations: Array<{ batchId: number; quantity: number }> = []
  for (const lot of lots) {
    if (!(remaining > 0)) break
    const take = Math.min(remaining, Number(lot.quantity) || 0)
    if (!(take > 0)) continue
    allocations.push({ batchId: Number(lot.id), quantity: take })
    remaining -= take
  }
  return allocations
}

// The one way the aggregate (branch_stock + products.stock_quantity) is
// decremented by a removal that has to be strict: an in-batch guard that the
// branch row exists and still holds the quantity, then a PLAIN UPDATE --
// never the accumulating UPSERT. SQLite checks CHECK(quantity >= 0)
// (migration 0058) on an UPSERT's candidate VALUES row before ON CONFLICT is
// considered, so `INSERT ... VALUES(-n) ON CONFLICT DO UPDATE` can never
// decrement anything: it fails every time (SCAN1 STK-C). The plain UPDATE is
// the idiom lib/stockRevert.ts's aggregate statements already use; the guard
// is what refuses a row that vanished (an UPDATE of a missing row changes
// nothing and reports no error). The product rollup is re-derived from the
// branch rows, as planRemoveStockFromBatch does, so it cannot drift further.
export function planBranchStockRemoval(input: { productId: number; branchId: number; quantity: number }): StockWriteStatement[] {
  const params = { productId: Number(input.productId), branchId: Number(input.branchId), quantity: Number(input.quantity) }
  return [
    {
      sql: `SELECT CASE WHEN EXISTS(
          SELECT 1 FROM branch_stock
          WHERE product_id=@productId AND branch_id=@branchId AND quantity>=@quantity
        ) THEN 1 ELSE json_extract('stock_removal_conflict','$') END AS branch_stock_guard`,
      params,
    },
    {
      sql: `UPDATE branch_stock SET quantity = quantity - @quantity
            WHERE product_id = @productId AND branch_id = @branchId`,
      params,
    },
    {
      sql: `UPDATE products SET stock_quantity = (
              SELECT COALESCE(SUM(quantity),0) FROM branch_stock WHERE product_id=@productId
            ), updated_at = CURRENT_TIMESTAMP WHERE id = @productId`,
      params,
    },
  ]
}

/**
 * True when a removal batch was refused because the stock it read is no longer
 * there: one of the in-batch guards above aborted (json_extract on a non-JSON
 * code raises "malformed JSON"), or a strict decrement hit a stock CHECK. The
 * whole D1 batch rolled back, so NOTHING was written -- the caller answers 409
 * and the operator refreshes and retries.
 */
export function isStockRemovalConflict(error: unknown): boolean {
  return /malformed JSON|stock_removal_conflict|captured_batch_allocation_conflict|CHECK constraint failed/i
    .test(error instanceof Error ? error.message : String(error))
}

export type StockRemovalPlan = {
  statements: StockWriteStatement[]
  batchIds: number[]
  /** Signed negative (this is a removal), one entry per touched lot. */
  batchQuantities: Array<{ batchId: number; quantity: number }>
  /** Units the lots covered. */
  drained: number
  /** Units no lot covered: legacy / imported stock that rides branch_stock alone. */
  remainder: number
}

// Removal of `quantity` from a product at one branch across its lots, as ONE
// set of statements for the caller's own db.batch -- the caller adds its
// movement (or held-lot) rows to the SAME batch, so stock can never leave
// without its ledger line and a failure anywhere leaves both ledgers exactly
// where they were (SCAN1 STK-C / OV-6).
//
// `allocations` is the exact per-lot split the caller read (see
// fifoRemovalAllocations, or /adjust's cost capture): each one is guarded in
// the batch and decremented strictly. Whatever the lots do not cover is the
// `remainder` -- stock that predates batch tracking for this product and sits
// in branch_stock with nothing in branch_batch_stock behind it. That is a
// legitimate state, not an error (blocking the removal would be a regression
// against the plain pre-batch behaviour), so the aggregate is decremented for
// the FULL quantity -- lots plus remainder -- through planBranchStockRemoval.
//
// This replaced removeStockAcrossBatches, which committed the lot drain in a
// batch of its own with MAX(0) clamps and left the remainder to a separate
// UPSERT that the CHECK always refused: a mixed lot + unlotted removal drained
// the lots, wrote no movement, and answered 400.
export function planRemoveStockAcrossBatches(input: {
  productId: number
  branchId: number
  quantity: number
  allocations: ReadonlyArray<{ batchId: number; quantity: number }>
}): StockRemovalPlan {
  const productId = Number(input.productId)
  const branchId = Number(input.branchId)
  const quantity = Number(input.quantity)
  if (![productId, branchId].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new Error('A valid product and branch are required')
  }
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('Quantity must be a positive number')
  let remaining = quantity
  const touched: { batchId: number; take: number }[] = []
  const ids = new Set<number>()
  for (const allocation of input.allocations) {
    const batchId = Number(allocation.batchId)
    const take = Number(allocation.quantity)
    if (!Number.isSafeInteger(batchId) || batchId <= 0 || !Number.isFinite(take) || !(take > 0) || ids.has(batchId)) {
      throw new Error('The captured received-date allocation is invalid. Refresh and try again.')
    }
    ids.add(batchId)
    touched.push({ batchId, take })
    remaining -= take
  }
  if (remaining < -0.000000001) throw new Error('The captured received-date allocation exceeds the stock removal.')
  remaining = Math.max(0, remaining)

  const statements: StockWriteStatement[] = [
    // The exact pre-read allocation and its cost snapshot travel together.
    // Fail the entire D1 batch before any decrement if a concurrent write
    // consumed/deleted/reassigned one of those lots. A newly inserted FIFO
    // lot is deliberately irrelevant: this applies only the captured IDs.
    ...touched.map(({ batchId, take }) => ({
      sql: `SELECT CASE WHEN EXISTS(
          SELECT 1 FROM branch_batch_stock bbs
          JOIN product_batches pb ON pb.id=bbs.batch_id
          WHERE bbs.batch_id=@batchId AND bbs.branch_id=@branchId
            AND pb.variant_product_id=@productId AND pb.is_active=1 AND bbs.quantity>=@quantity
        ) THEN 1 ELSE json_extract('captured_batch_allocation_conflict','$') END AS allocation_guard`,
      params: { batchId, branchId, productId, quantity: take },
    })),
    ...touched.map(({ batchId, take }) => decrementBatchStockStrictStatement(batchId, branchId, take)),
    ...planBranchStockRemoval({ productId, branchId, quantity }),
  ]

  return {
    statements,
    batchIds: touched.map((entry) => entry.batchId),
    // Signed negative, symmetric with how a receiveBatchStock top-up's
    // quantity is recorded positive.
    batchQuantities: touched.map((entry) => ({ batchId: entry.batchId, quantity: -entry.take })),
    drained: quantity - remaining,
    remainder: remaining,
  }
}

// A removal that no single lot covers has no batch_id (0084), so its Revert needs what it took from each lot. The
// rows go in dated_stock_count_batch_actions (0035, negative = taken); lib/stockRevert.ts reads them from the chain's
// root. The statement MUST directly follow its movement INSERT in the same db.batch: it names the highest movement id.
export function planMovementLotShares(takes: ReadonlyArray<{ batchId: number; quantity: number }>): StockWriteStatement[] {
  const shares = takes.filter((take) => Number(take.quantity) > 0).map((take) => ({ batchId: Number(take.batchId), quantity: Math.abs(Number(take.quantity)) }))
  if (!shares.length) return []
  if (shares.some((share) => !Number.isSafeInteger(share.batchId) || share.batchId <= 0)) throw new Error('A recorded lot share needs a valid received date.')
  return [{
    sql: `INSERT INTO dated_stock_count_batch_actions (movement_id, batch_id, quantity)
          SELECT (SELECT MAX(id) FROM inventory_movements), json_extract(s.value, '$.batchId'), -json_extract(s.value, '$.quantity')
          FROM json_each(@lotShares) s ORDER BY s.key`,
    params: { lotShares: JSON.stringify(shares) },
  }]
}

// A removal that took nothing from lots still records that, as a zero row on the product's newest lot, so its Revert can
// tell "drew 0 from lots" from "written before shares were recorded". A product with no lot yet needs no record.
export function planRemovalLotRecord(productId: number, takes: ReadonlyArray<{ batchId: number; quantity: number }>): StockWriteStatement[] {
  const shares = planMovementLotShares(takes)
  if (shares.length) return shares
  return [{
    sql: `INSERT INTO dated_stock_count_batch_actions (movement_id, batch_id, quantity)
          SELECT (SELECT MAX(id) FROM inventory_movements), newest.id, 0
          FROM (SELECT MAX(id) AS id FROM product_batches WHERE variant_product_id = @productId) newest WHERE newest.id IS NOT NULL`,
    params: { productId },
  }]
}
