import { apiFetch, route } from './http.ts'
import { createClientRequestId } from './requestIds.ts'

export type ReceivingCostPreviewLine = { key: string; wire: 'receive' | 'adjust' | 'stock_session'; body: object }
export type ReceivingCostPreviewResult = { key: string; productId: number; status: 'ready' | 'unavailable'; beforeUsd: number | null; afterUsd: number | null; reason: string | null }
export type ReceivingCostPreviewResponse = { advisory: true; results: ReceivingCostPreviewResult[] }

export function receivingCostPreviewBatches(lines: ReceivingCostPreviewLine[]): ReceivingCostPreviewLine[][] {
  const batches: ReceivingCostPreviewLine[][] = []
  let batch: ReceivingCostPreviewLine[] = []
  const bytes = (rows: ReceivingCostPreviewLine[]) => new TextEncoder().encode(JSON.stringify({ lines: rows })).byteLength
  for (const line of lines) {
    if (bytes([line]) > 65536) continue
    if (batch.length === 25 || bytes([...batch, line]) > 65536) { batches.push(batch); batch = [] }
    batch.push(line)
  }
  if (batch.length) batches.push(batch)
  return batches
}

export function getReceivingCostPreview(lines: ReceivingCostPreviewLine[], signal?: AbortSignal): Promise<ReceivingCostPreviewResponse> {
  return apiFetch('POST', '/api/products/receiving-cost-preview', { lines }, undefined, signal ? { signal } : undefined) as Promise<ReceivingCostPreviewResponse>
}

// Batch / lot / expiry-date tracking transport (see
// cloudflare/src/routes/batches.ts + cloudflare/src/lib/productBatches.ts).
// No local/offline mirror -- like notes, this rides on top of the same
// sync server every other write already goes through, but batch data
// itself isn't cached/queued locally the way inventory/sales writes are;
// a failed read/write while offline surfaces as a normal error.

export type ProductBatch = {
  id: number
  /** False: the date names no supplier. Sent to everyone, the name only to those who may see it. */
  source_known?: boolean
  lot_code: string | null
  expiry_date: string | null
  received_at: string | null
  notes: string | null
  is_active: number
  quantity: number
  batch_number: number | null
  // D5a: the lot's supplier attribution (first attribution sticks). The
  // add-stock pickers read these to decide whether picking this lot means
  // "supplier already recorded" (shown read-only) or "choice will fill the
  // blank". Optional because older cached list payloads predate the field.
  supplier_id?: number | null
  supplier_name?: string | null
  // Optimistic-concurrency token echoed back on edit so the server can reject
  // a stale write (see updateBatch). Optional because older cached list
  // payloads predate the field.
  updated_at?: string | null
  // Sent only for a read over several branches: what each of them holds; `quantity` is their sum.
  branches?: ProductBatchBranch[]
}

export type ProductBatchBranch = { branch_id: number; branch_name: string; quantity: number }

export type ProductBatchListResponse = {
  batches: ProductBatch[]
  // All positive product_batches at this exact branch, including inactive
  // rows intentionally omitted from batches. POS uses this only to bound the
  // explicit-unrecorded remainder; it never makes inactive lots selectable.
  known_positive_quantity?: number
}

export type ReceiveBatchPayload = {
  /** Migration 0192: stable per-line id so a retry after a lost response replays instead of re-receiving. */
  clientRequestId?: string | null
  productId: number
  branchId: number
  quantity: number
  expiryDate?: string | null
  receivedDate?: string | null
  notes?: string | null
  // P3-L2: the operator's reason for this receipt, stored on the movement as
  // typed; null keeps the Worker's own "Stock received (<lot>)" label.
  reason?: string | null
  // D4b: explicit existing lot to top up (the same picker every adjust
  // surface has). When set it always wins over date matching; the server
  // validates the lot belongs to this product and keeps its received_at.
  batchId?: number | null
  // Migrations 0062/0065: supplier attribution, per-lot unit cost, and the
  // paid / on-credit choice (credit requires the due date the admin
  // reminder is built on — the server enforces it too).
  supplierId?: number | null
  supplierName?: string | null
  unitCostUsd?: number | null
  // N14-D: the explicit "these goods were free" declaration. POST /api/batches
  // refuses a $0.00 unit cost without it, exactly as /api/inventory/adjust does.
  freeGoods?: boolean
  paymentStatus?: 'paid' | 'credit' | null
  creditDueDate?: string | null
  sessionId?: number | null
  /** Stock Session "Free": units on top of `quantity` the supplier did not charge for. */
  freeQuantity?: number
  /** Stock Session: the product's new selling price, only when the line changes it. */
  sellingPriceUsd?: number
  /** The same for its wholesale price. */
  wholesalePriceUsd?: number
}

// The lot a cashier picked at checkout for a batch-tracked product -- see
// ProductDetailSheet's batch-picker step and POS.tsx's addToCart overload.
// `quantity` here is the batch's own remaining stock at pick time, used to
// clamp the cart line (a batch-tracked product's sellable quantity is
// whichever single lot was picked, not the product's overall stock).
export type BatchSelection = {
  batchId?: number
  batchLabel?: string | null
  batchExpiryDate?: string | null
  // A selected Shop remainder whose stock has no received-date record. The
  // backend validates it against branch_stock minus every positive known lot.
  unlottedStock?: boolean
  // The lot's own received date, carried so a host that DISPLAYS the picked
  // intake ("Batch 2 · Received: 09/01/2026" on a staged sale line) does not
  // have to re-fetch the lot list to find out what it just picked. Optional:
  // the POS cart line stores the label and the expiry only, and nothing
  // upstream is required to supply it.
  batchReceivedAt?: string | null
  quantity: number
}

// GET /api/batches/tracked-product-ids?branchId= -- product ids with a lot
// HOLDING STOCK (quantity > 0), optionally scoped to one branch (owner 14 Nov:
// an empty lot cannot be transferred, so it does not count). The POS stopped
// reading it in 6.0.1639 (its tap always opens the lot sheet). Its only caller
// is TransferModal single mode, unreachable today (mode has no setter); the live
// multiple mode loads each row's lots itself. Cached on products + stock +
// inventory, so a sale that empties a lot shows here at once.
export function getTrackedBatchProductIds(branchId?: number | string | null): Promise<{ productIds: number[] }> {
  const scope = branchId != null && branchId !== 'all' ? String(branchId) : 'all'
  const query = scope === 'all' ? '' : `?branchId=${encodeURIComponent(scope)}`
  return route(
    // The branch is part of the cache key. route()'s read cache is keyed by
    // the channel string ALONE (see http.ts's cacheGetStale), so a constant
    // channel makes every branch share one cached answer -- the first
    // branch's tracked-id list would be replayed for all the others.
    `batches:tracked-product-ids:${scope}`,
    () => apiFetch('GET', `/api/batches/tracked-product-ids${query}`),
    // NO local fallback, deliberately. Supplying `() => ({ productIds: [] })`
    // here looked harmless but was a correctness hole: http.ts's
    // hasUsableLocalData counts ANY non-empty object as usable data (it only
    // special-cases `items`/`rows`), so a 403/500/timeout resolved as a
    // SUCCESSFUL empty list and was written into the read cache. Every
    // batch-tracked product then looked untracked, the lot picker never
    // appeared, and batch-tracked stock was sold with no lot chosen --
    // bypassing FIFO/expiry silently, with nothing on screen. Letting the
    // error propagate lets callers tell "nothing is tracked" apart from "we
    // don't know what's tracked", which are opposite situations.
    undefined,
    { raceLocalFallback: false },
  )
}

// GET /api/batches?productId=&branchId=&onlyAvailable= -- every active
// batch for one product, FIFO-ordered (soonest expiry first).
export function getProductBatches(productId: number | string, branchId: number | string, onlyAvailable = false): Promise<ProductBatchListResponse> {
  const params = new URLSearchParams({ productId: String(productId), branchId: String(branchId) })
  if (onlyAvailable) params.set('onlyAvailable', '1')
  return route(
    // Product, branch and the onlyAvailable flag ALL belong in the cache
    // key. route()'s read cache is keyed by the channel string alone, so a
    // constant 'batches:list' meant every product in the catalogue shared
    // one cached lot list: the first product's answer was replayed for the
    // next one, and an empty result cached before any batches existed stuck
    // permanently. That is the reported "batch pick not working" -- the POS
    // lot picker showed "No lots available at this branch" while the
    // request beside it returned two lots, and once warm it would have
    // shown ANOTHER product's lots, which is worse than showing none.
    `batches:list:${productId}:${branchId}:${onlyAvailable ? 1 : 0}`,
    () => apiFetch('GET', `/api/batches?${params.toString()}`),
    // NO local fallback -- same reasoning as getTrackedBatchProductIds
    // above. `() => ({ batches: [] })` turned any failure into a cached
    // "this product has no lots at this branch", which reads on screen as a
    // definitive answer ("No lots available at this branch") when in truth
    // the request never succeeded. Callers must be able to distinguish the
    // two, so the error propagates.
    undefined,
    { raceLocalFallback: false },
  )
}

// GET /api/batches?productId=&branchIds= -- each received date once, over the
// chosen branches (none chosen: all of them), with what each branch holds. A
// server from before this answers 400, and the caller reads branch by branch.
export function getProductBatchesForBranches(productId: number | string, branchIds: number[] = []): Promise<ProductBatchListResponse> {
  const params = new URLSearchParams({ productId: String(productId) })
  if (branchIds.length) params.set('branchIds', branchIds.join(','))
  return route(
    `batches:list:${productId}:[${branchIds.join(',')}]`,
    () => apiFetch('GET', `/api/batches?${params.toString()}`),
    undefined,
    { raceLocalFallback: false },
  )
}

// The camelCase ReceiveBatchPayload -> snake_case POST /api/batches wire
// body, pulled out (P4-B) so FastStockInModal.tsx's batched commit
// (inventoryWriteTransport.ts's commitFastStockIn) can build the exact same
// wire shape for its 'receive'-wire lines as this endpoint's own single-line
// call below, instead of a second hand-written copy that could drift.
export function receiveBatchWireBody(payload: ReceiveBatchPayload): Record<string, unknown> {
  return {
    product_id: payload.productId,
    branch_id: payload.branchId,
    quantity: payload.quantity,
    expiry_date: payload.expiryDate || null,
    received_date: payload.receivedDate || null,
    batch_id: payload.batchId ?? null,
    notes: payload.notes || null,
    reason: payload.reason || null,
    supplier_id: payload.supplierId ?? null,
    supplier_name: payload.supplierName || null,
    unit_cost_usd: payload.unitCostUsd ?? null,
    free_goods: payload.freeGoods === true,
    payment_status: payload.paymentStatus || null,
    credit_due_date: payload.creditDueDate || null,
    session_id: payload.sessionId ?? null,
    // Migration 0192: the per-line dedup identity. Absent for a caller that
    // has none, which keeps the Worker's pre-0192 path.
    client_request_id: payload.clientRequestId || null,
    // Absent rather than 0/null so a retried older line keeps its 0192 fingerprint.
    ...(Number(payload.freeQuantity) > 0 ? { free_quantity: Number(payload.freeQuantity) } : {}),
    ...(payload.sellingPriceUsd != null ? { selling_price_usd: payload.sellingPriceUsd } : {}),
    ...(payload.wholesalePriceUsd != null ? { wholesale_price_usd: payload.wholesalePriceUsd } : {}),
  }
}

// POST /api/batches -- receive stock into a batch (creates a new batch, or
// tops up an existing one when the received date's derived code already
// matches one on this product -- see cloudflare/src/lib/batchCode.ts).
export function receiveBatchStock(payload: ReceiveBatchPayload): Promise<{ success: boolean; batchId: number; lotCode?: string }> {
  return route(
    'batches:receive',
    () => apiFetch('POST', '/api/batches', receiveBatchWireBody(payload)),
    null,
    true,
  )
}

// PATCH /api/batches/:id -- edit a batch's own fields (expiry/notes/
// received date), or reactivate/deactivate it via is_active. There is no
// more separately-editable lot code -- correcting receivedAt recomputes
// the batch's code automatically server-side (see cloudflare/src/lib/
// batchCode.ts's dateToBatchCode).
export function updateBatch(id: number | string, patch: { expiryDate?: string | null; notes?: string | null; isActive?: boolean; receivedAt?: string | null; supplierId?: number | null; supplierName?: string | null; paymentStatus?: 'paid' | 'credit' | null; creditDueDate?: string | null; expectedUpdatedAt?: string | null }): Promise<{ success: boolean }> {
  const body: Record<string, unknown> = {}
  if (patch.expiryDate !== undefined) body.expiry_date = patch.expiryDate || null
  if (patch.notes !== undefined) body.notes = patch.notes || null
  if (patch.isActive !== undefined) body.is_active = patch.isActive
  if (patch.receivedAt !== undefined) body.received_at = patch.receivedAt || null
  if (patch.supplierName !== undefined || patch.supplierId !== undefined) {
    body.supplier_name = patch.supplierName || null
    body.supplier_id = patch.supplierId ?? null
  }
  if (patch.paymentStatus !== undefined) body.payment_status = patch.paymentStatus || null
  if (patch.creditDueDate !== undefined) body.credit_due_date = patch.creditDueDate || null
  // Sent through so the server can reject a stale edit (conflictControl).
  if (patch.expectedUpdatedAt) body.expectedUpdatedAt = patch.expectedUpdatedAt
  return route(
    'batches:update',
    () => apiFetch('PATCH', `/api/batches/${encodeURIComponent(String(id))}`, body),
    null,
    true,
  )
}

// PATCH /api/batches/:id/branches/:branchId -- corrects one batch's
// on-hand quantity at one branch (a stock-take SET, not a delta; the
// server computes and applies the delta to branch_stock/stock_quantity
// itself). The lot-scope Set (cloudflare lib/stockLotAdjustment.ts):
// the lot figure it was read at rides along as a 409 guard, and one request id
// per call makes a retried PATCH replay instead of setting stock twice.
// `words`: Reason and Note of the change (utils/stockKindNote.ts stockKindNoteWire).
export function updateBatchBranchQuantity(id: number | string, branchId: number | string, quantity: number, expectedLotQuantity?: number, words: { reason?: string; stock_reason?: string } = {}): Promise<{ success: boolean }> {
  const body = {
    quantity,
    ...words,
    ...(Number.isFinite(expectedLotQuantity) ? { expectedLotQuantity } : {}),
    client_request_id: createClientRequestId('lot-set'),
  }
  return route(
    'batches:update-branch-quantity',
    () => apiFetch('PATCH', `/api/batches/${encodeURIComponent(String(id))}/branches/${encodeURIComponent(String(branchId))}`, body),
    null,
    true,
  )
}

// DELETE /api/batches/:id -- soft delete (is_active = 0). Server never
// hard-deletes a batch row (sale_item_batch_allocations still reference
// it for historical reports), so this just stops it being offered again.
export function deactivateBatch(id: number | string): Promise<{ success: boolean }> {
  return route(
    'batches:deactivate',
    () => apiFetch('DELETE', `/api/batches/${encodeURIComponent(String(id))}`),
    null,
    true,
  )
}
