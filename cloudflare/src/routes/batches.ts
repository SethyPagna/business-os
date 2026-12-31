import { productStockGuardError } from '../lib/productStockGuard'
import { requireReceivingBranch, isReceivingBranchError, RECEIVING_BRANCH_INACTIVE } from '../lib/receivingBranch'
import { Hono, type Context } from 'hono'
import { acquisitionCostResponses, canEditAcquisitionCosts, dropUnseenBlankSupplier, hasAcquisitionCostInput } from '../lib/acquisitionCostAccess'
import { getDb } from '../lib/db'
import { requireAuth, type SessionUser } from '../lib/auth'
import { audit, buildAuditStatement, changedFields } from '../lib/audit'
import { PRODUCT_SUPPLIER_REFUSAL, lotSupplierChanged } from '../lib/productSupplierGate'
import { hasPermission, getActionTier, getPermissionTier, isActionBlocked } from '../lib/permissions'
import { broadcast } from '../durable-objects/broadcastHub'
import { bumpVersion, bumpVersions, cachedJsonResponse, getVersionsWithFallback } from '../lib/cache'
import { cacheIdentity } from '../lib/cache'
import { BRANCH_IDS_REFUSAL, getTrackedProductIds, listBatchesAcrossBranches, listBatchesForProduct, parseBranchIds, parseReceiptSellingPrice, planReceiptSellingPrice, receiveBatchStock, type ReceiptSellingPriceRow } from '../lib/productBatches'
import { executeStockTransaction } from '../lib/stockTransaction'
import { listOpenDamagedLots } from '../lib/returnsStock'
import { dateToBatchCode, isStorableDate, normalizeTypedDate, typedDateForStorage } from '../lib/batchCode'
import { businessToday } from '../lib/businessDateWindow'
import { assertUpdatedAtMatch, getExpectedUpdatedAt, writeConflictResponse, WriteConflictError } from '../lib/conflictControl'
import { appendReceiptNotes, FREE_GOODS_REASON_NOTE, parseFreeQuantity, stockReceiptGateCode, stockReceiptGateMessage } from '../lib/stockReceiptGate'
import { effectiveUnitCost } from '../lib/stockSessionMath'
import { hasColumn } from '../lib/schemaProbe'
import { STOCK_REASON_MAX_LENGTH, stockReasonTooLong } from '../lib/stockReason'
import { StockMutationBudgetError, withStockMutationReceipt, type StockMutationAtomicMark } from '../lib/stockMutationReceipt'
import type { RequestMetrics } from '../lib/requestMetrics'
import { getPlanLimits } from '../lib/planTier'
import type { Env } from '../index'
import { actorSnapshot } from '../lib/actorSnapshot'
import { nullableMoney4, multiplyMoney4 } from '../lib/moneyPrecision'
import { catalogCostRecomputeStatement, catalogCostRecomputeIfChangedStatement } from '../lib/catalogCostRecompute'
import { addressedStatements, branchEffectRefusal, branchRedirectGuardRefusal, branchRedirectTarget, isBranchRedirectGuardError, landingLotId, requestBranchLanding } from '../lib/branchRedirectWrite'
import { icTasksNamespace } from '../lib/inventoryCheckTasks'

// Batch / expiry-date tracking -- schema notes and design rationale live in
// lib/productBatches.ts. Gated behind the same 'inventory' permission as
// routes/inventory.ts, since receiving/correcting batch stock is the same
// class of action as any other stock adjustment.
const app = new Hono<{ Bindings: Env; Variables: { user: SessionUser } }>()

// Shared with lib/stockInCommit.ts (batched fast stock-in): the same context
// type as POST '/' below, pulled out from runReceiveAction's own handler
// wrapper so a batched caller can build one without going through Hono.
export type BatchesContext = Context<{ Bindings: Env; Variables: { user: SessionUser } }>

async function positiveBatchStock(db: ReturnType<typeof getDb>, batchId: number): Promise<number> {
  const row = await db.prepare(`
    SELECT COALESCE(SUM(CASE WHEN quantity > 0 THEN quantity ELSE 0 END), 0) AS total
    FROM branch_batch_stock
    WHERE batch_id = @batchId
  `).get<{ total: number }>({ batchId })
  return Math.max(0, Number(row?.total) || 0)
}

function activeBatchStockError(quantity: number): string {
  return `This received date still has ${quantity} unit(s) of stock. Correct the quantity to 0 before deactivating.`
}

app.use('*', requireAuth)
app.use('*', acquisitionCostResponses)
// Deliberately before the general batch gate: return creators need stock
// provenance, not the supplier/cost/payment metadata on inventory reads.
// This handler terminates only its exact GET/HEAD route; other reads and all
// writes still use the unchanged general permission gate below.
app.get('/picker-lots', async (c) => {
  const user = c.get('user')
  const returnAdd = getActionTier(user, 'returns', 'add')
  const canCreateReturn = getPermissionTier(user, 'returns') !== 'none' && (returnAdd === 'full' || returnAdd === 'review')
  if (!(hasPermission(user, 'pos') || getActionTier(user, 'sales', 'view') === 'full' || canCreateReturn)) {
    return c.json({ error: 'You do not have permission to perform this action' }, 403)
  }
  const productId = Number(c.req.query('productId'))
  const branchId = Number(c.req.query('branchId'))
  if (!Number.isSafeInteger(productId) || productId <= 0 || !Number.isSafeInteger(branchId) || branchId <= 0) {
    return c.json({ error: 'Positive integer productId and branchId are required' }, 400)
  }
  const db = getDb(c.env)
  const rows = await listBatchesForProduct(db, productId, branchId)
  const knownPositive = await db.prepare(`
    SELECT COALESCE(SUM(bbs.quantity), 0) AS quantity
    FROM product_batches pb CROSS JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id
    WHERE pb.variant_product_id = ? AND bbs.branch_id = ? AND bbs.quantity > 0
  `).get<{ quantity: number }>([productId, branchId])
  c.header('Cache-Control', 'private, no-store')
  return c.json({
    batches: rows.map(({ id, lot_code, received_at, expiry_date, is_active, quantity, batch_number }) => ({
      id, lot_code, received_at, expiry_date, is_active, quantity, batch_number,
    })),
    known_positive_quantity: Math.max(0, Number(knownPositive?.quantity) || 0),
  })
})
app.use('*', async (c, next) => {
  const user = c.get('user')
  // Receiving or correcting batch stock is a stock adjustment, so WRITES
  // stay behind 'inventory', same as routes/inventory.ts.
  //
  // READS cannot. The POS used to call GET /tracked-product-ids on load (until 6.0.1639; today the
  // POS tap always opens the lot sheet) and still calls GET / and /picker-lots to list a product's
  // lots once one is tapped. A cashier holding only
  // 'pos' was getting 403 on those, and the frontend treats that failure as
  // "no product is batch-tracked" (a deliberate non-blocking fallback) --
  // so the picker never appeared and the cashier sold batch-tracked stock
  // WITHOUT choosing a lot. Silent, and wrong in the worst direction: it
  // quietly bypasses FIFO/expiry selection rather than failing visibly.
  //
  // Reading which lots exist is not a privileged action -- it is strictly
  // less than the product/price data 'pos' already grants.
  const isRead = c.req.method === 'GET' || c.req.method === 'HEAD'
  // products_image_only_show_batches (K6): the image-only role's opt-in
  // lot VIEW -- read-only by construction (writes stay inventory-only),
  // and note batch rows carry unit_cost_usd, so this grant is the
  // admin's explicit choice to show that.
  // Writes (receive batch stock, fast stock-in, edit/deactivate a lot)
  // ride the 'inventory:adjust' per-action override (Part 546) -- the same
  // action key Branches.tsx's canReceiveStock reads via can().
  const allowed = isRead
    ? (getActionTier(user, 'inventory', 'view') === 'full' || hasPermission(user, 'pos') || getActionTier(user, 'sales', 'view') === 'full' || hasPermission(user, 'products_image_only_show_batches'))
    : hasPermission(user, 'inventory') && !isActionBlocked(user, 'inventory', 'adjust')
  if (!allowed) return c.json({ error: 'You do not have permission to perform this action' }, 403)
  return next()
})

// GET /api/batches/tracked-product-ids?branchId= -- product ids with a lot holding stock. The POS stopped
// reading it in 6.0.1639 (its tap always opens the lot sheet) and the live Transfer screen (multiple mode)
// loads each row's lots itself (GET /api/batches?onlyAvailable=1); the one remaining caller is TransferModal
// single mode, which is unreachable today (mode has no setter). Kept as its own lightweight endpoint, off the
// main product-search hot path.
app.get('/tracked-product-ids', async (c) => {
  const db = getDb(c.env)
  const branchId = Number(c.req.query('branchId')) || null
  // Version-keyed (6.0.970): lots appear and empty out only through product/stock/inventory writes, each of which
  // moves one of these versions; the short TTL is the backstop for a writer that announces none of them.
  // The answer depends on quantity > 0, so `stock` belongs in the key: a sale that empties a lot, or a cancel/undo that refills
  // one, moves only `stock`. 6.0.2314 dropped it and was reverted: no shipped screen reads this list today (TransferModal single
  // mode is unreachable, the POS stopped in 6.0.1639), so the saving was about zero and the list went silently inexact.
  const namespaces = ['products', 'stock', 'inventory']
  const versions = await getVersionsWithFallback(c.env, namespaces)
  const productIds = await cachedJsonResponse(new Request(c.req.url, { method: 'GET' }), c.executionCtx,
    versions.map((version, index) => `${namespaces[index]}:${version}`).join('|'), 300, () => getTrackedProductIds(db, branchId), cacheIdentity(c))
  return c.json({ productIds })
})

// GET /api/batches/damaged-lots?productId=&branchId= -- 11.9 (Part 416):
// the POS picker lists a product's OPEN damaged lots beside its sellable
// ones ("Damage alongside batch/branch/barcode/SP/VIP" -- locked note).
// Registered on this router because it shares the POS-readable gate above;
// carries no cost by construction (the reader selects no cost column).
app.get('/damaged-lots', async (c) => {
  const db = getDb(c.env)
  const productId = Number(c.req.query('productId'))
  if (!productId) return c.json({ error: 'productId is required' }, 400)
  const branchId = Number(c.req.query('branchId')) || null
  const lots = await listOpenDamagedLots(db, { productId, branchId })
  return c.json({ lots })
})

// A reader admitted ONLY via the image-only lot-view grant (K6) sees the
// lots -- code, expiry, quantity, supplier NAME -- but never the money
// terms: unit cost and paid/credit state stay with the roles that manage
// purchasing. Same name-only supplier rule batches follow everywhere.
function withoutMoneyForImageOnly(user: SessionUser, batches: unknown[]): unknown[] {
  const moneyBlind = getActionTier(user, 'inventory', 'view') !== 'full' && !hasPermission(user, 'pos') && getActionTier(user, 'sales', 'view') !== 'full'
  return moneyBlind
    ? (batches as Array<Record<string, unknown>>).map(({ unit_cost_usd: _c, payment_status: _p, credit_due_date: _d, ...rest }) => rest)
    : batches
}

// GET /api/batches?productId=&branchId=&onlyAvailable=1 -- one branch.
// GET /api/batches?productId=&branchIds=1,4 (or neither) -- several or all, see listBatchesAcrossBranches.
app.get('/', async (c) => {
  const db = getDb(c.env)
  const user = c.get('user')
  const productId = Number(c.req.query('productId'))
  const branchIds = parseBranchIds(c.req.query('branchIds'))
  if (branchIds === false) return c.json(BRANCH_IDS_REFUSAL, 400)
  const onlyAvailable = c.req.query('onlyAvailable') === '1' || c.req.query('onlyAvailable') === 'true'
  if (branchIds || c.req.query('branchId') === undefined) {
    if (!productId) return c.json({ error: 'productId is required' }, 400)
    const across = await listBatchesAcrossBranches(db, productId, branchIds, { onlyAvailable })
    return c.json({ batches: withoutMoneyForImageOnly(user, across.batches), known_positive_quantity: across.knownPositiveQuantity })
  }
  const branchId = Number(c.req.query('branchId'))
  if (!productId || !branchId) return c.json({ error: 'productId and branchId are required' }, 400)
  const batches = await listBatchesForProduct(db, productId, branchId, { onlyAvailable })
  // The picker keeps its active-lot array unchanged, but POS also needs the
  // authoritative total of EVERY positive known lot to decide whether the
  // branch_stock remainder is truly unrecorded. Inactive lots remain hidden
  // and unselectable; their existing stock still has provenance and must not
  // be offered as a date-less sale choice. This read is advisory for the UI;
  // sales.ts rechecks the same remainder inside its stock write transaction.
  const knownPositive = await db.prepare(`
    SELECT COALESCE(SUM(bbs.quantity), 0) AS quantity
    FROM product_batches pb
    CROSS JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id
    WHERE pb.variant_product_id = ?
      AND bbs.branch_id = ?
      AND bbs.quantity > 0
  `).get<{ quantity: number }>([productId, branchId])
  const knownPositiveQuantity = Math.max(0, Number(knownPositive?.quantity) || 0)
  // Whether the date names a supplier at all, for a till or stock page that is not sent the name (utils/stockSessionDraft.ts).
  const listed = (batches as Array<Record<string, unknown>>).map((batch) => ({ ...batch, source_known: Boolean(String(batch.supplier_name ?? '').trim()) }))
  return c.json({ batches: withoutMoneyForImageOnly(user, listed), known_positive_quantity: knownPositiveQuantity })
})

// POST /api/batches -- receive stock into a batch (creates a new batch, or
// tops up an existing one if the received date's derived code matches one
// already on this product -- see lib/batchCode.ts).
//
// `ReceiveBody` moved to module scope (P4-B) so it names the parameter type
// of both runReceiveBatchAction below and the batched-commit route in
// lib/stockInCommit.ts, instead of only existing inside the POST '/' closure.
export type ReceiveBody = {
  product_id?: number
  branch_id?: number
  quantity?: number
  expiry_date?: string | null
  received_date?: string | null
  // D4b: explicit existing lot to top up -- the same picker every adjust
  // surface has. receiveBatchStock validates it belongs to product_id and
  // keeps the lot's own received_at (first attribution sticks).
  batch_id?: number | null
  notes?: string | null
  // P3-L2: the operator's own reason for this receipt, written onto the
  // inventory_movements row as typed. Optional: a caller that sends none
  // keeps the generated "Stock received (<lot>)" label below.
  reason?: string | null
  supplier_id?: number | null
  supplier_name?: string | null
  unit_cost_usd?: number | null
  /** N14-D: the operator's explicit declaration that a $0.00 receipt was free. */
  free_goods?: boolean
  /** UI-STOCK 5.3: free units riding with the paid quantity; stock in = quantity + free_quantity. */
  free_quantity?: number | null
  /** UI-STOCK 5.2: the product's new selling price, typed on the receipt (latest wins). */
  selling_price_usd?: number | string | null
  selling_price_khr?: number | string | null
  wholesale_price_usd?: number | string | null
  payment_status?: string | null
  credit_due_date?: string | null
  session_id?: number | null
  /** Migration 0192 per-line idempotency id; absent means the pre-0192 path. */
  client_request_id?: string | null
}

// Pulled out from behind `app.post('/', ...)` (P4-B, batched fast stock-in)
// so lib/stockInCommit.ts's batched-commit route can run the exact same
// validation/write kernel per line instead of re-implementing it -- the body
// only, no logic changed.
// Per-line idempotency (migration 0192), the same wrapper POST
// /api/inventory/adjust uses. The kernel body below is unchanged; this only
// claims the caller-supplied client_request_id so a receipt whose response
// was lost is replayed from its stored result instead of topping the lot up
// a second time.
export async function runReceiveBatchAction(c: BatchesContext, body: ReceiveBody): Promise<Response> {
  if (hasAcquisitionCostInput(body, c.get('user'))) return c.json({ error: 'Entering receipt costs needs Edit product costs.', code: 'product_cost_edit_required' }, 403)
  const metrics = (c as unknown as { get(key: string): unknown }).get('requestMetrics') as RequestMetrics | undefined
  const callCounting = (await metrics?.callCounting?.()) === true
  return withStockMutationReceipt(
    () => getDb(c.env),
    c.get('user')?.id ?? null,
    'receive',
    body as unknown as Record<string, unknown>,
    (value, status) => c.json(value as never, status as never),
    async (_markWritten, atomicMark) => {
      try { return await runReceiveBatchActionKernel(c, body, atomicMark) }
      catch (error) {
        const stockGuard = productStockGuardError(error)
        if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
        if (isReceivingBranchError(error)) return c.json(RECEIVING_BRANCH_INACTIVE, 409)
        const refusal = branchEffectRefusal(error)
        if (refusal) return c.json(refusal, 409)
        if (isBranchRedirectGuardError(error)) return c.json(await branchRedirectGuardRefusal(getDb(c.env), Number(body.branch_id), () => branchRedirectTarget(c)), 409)
        throw error
      }
    },
    { requireReceipt: true, budget: (() => {
      // Receipt2 + result2 + audit2 + cache6; a price audit adds two.
      return metrics?.invocation ? { used: () => callCounting ? metrics.invocation.attemptedCalls : metrics.invocation.attemptedStatements, limit: getPlanLimits(c.env).d1QueriesPerInvocation,
        reserve: body.selling_price_usd != null || body.selling_price_khr != null || body.wholesale_price_usd != null ? 14 : 12, callCounting } : undefined
    })() },
  )
}

// `markWritten` is the receipt guard's write barrier -- see the same argument
// on runAdjustActionKernel and lib/stockMutationReceipt.ts's header.
async function runReceiveBatchActionKernel(c: BatchesContext, body: ReceiveBody, atomicMark: StockMutationAtomicMark): Promise<Response> {
  const user = c.get('user')
  if (hasAcquisitionCostInput(body, user)) return c.json({ error: 'Entering receipt costs needs Edit product costs.', code: 'product_cost_edit_required' }, 403)
  const db = getDb(c.env)

  const productId = Number(body.product_id)
  const addressedBranchId = Number(body.branch_id)
  const paidQuantity = Number(body.quantity)
  // A body without free units or a selling price takes the path it always took.
  const freeQuantity = body.free_quantity == null ? 0 : parseFreeQuantity(body.free_quantity)
  if (freeQuantity == null) return c.json({ error: 'Free units must be a whole number from 0', code: 'invalid_free_quantity' }, 400)
  const sellingPrice = body.selling_price_usd == null && body.selling_price_khr == null && body.wholesale_price_usd == null ? undefined
    : parseReceiptSellingPrice(body.selling_price_usd, body.selling_price_khr, body.wholesale_price_usd)
  if (sellingPrice === null) return c.json({ error: 'The selling price is not a valid amount', code: 'invalid_selling_price' }, 400)
  if (!productId || !addressedBranchId) return c.json({ error: 'product_id and branch_id are required' }, 400)
  // A fully free receipt pays for nothing: 0 paid units plus its free units.
  if (!Number.isFinite(paidQuantity) || (freeQuantity > 0 ? paidQuantity < 0 : paidQuantity <= 0)) return c.json({ error: 'quantity must be a positive number' }, 400)
  // Stock in = paid + free units at the effective cost; the supplier is owed for the paid units.
  const quantity = paidQuantity + freeQuantity
  let unitCostUsd: number | null
  let totalCostUsd: number | null
  try {
    if (body.unit_cost_usd != null && Number(body.unit_cost_usd) < 0) throw new RangeError('Cost must be non-negative')
    unitCostUsd = nullableMoney4(body.unit_cost_usd)
    if (unitCostUsd != null && unitCostUsd < 0) throw new RangeError('Cost must be non-negative')
    totalCostUsd = unitCostUsd == null ? null : multiplyMoney4(unitCostUsd, paidQuantity)
  } catch {
    return c.json({ error: 'Invalid or out-of-range receipt cost' }, 400)
  }
  // Paid vs on-credit (migration 0065). A credit purchase without a due
  // date has no reminder to fire, which defeats the point of recording it.
  const paymentStatus = body.payment_status === 'paid' || body.payment_status === 'credit' ? body.payment_status : null
  const creditDueDate = String(body.credit_due_date || '').slice(0, 10) || null
  if (paymentStatus === 'credit' && !creditDueDate) {
    return c.json({ error: 'A Not Yet Paid purchase needs its due date — that is what the admin reminder is built on.' }, 400)
  }
  // N14-D: this is the THIRD receipt wire (FastStockInModal's ordinary lines
  // and ReceiveBatchModal both land here, not on /api/inventory/adjust), so it
  // runs the same gate -- supplier and unit cost required, $0.00 only as
  // declared free goods. A rule enforced on two of three wires is not enforced.
  const freeGoods = body.free_goods === true || (freeQuantity > 0 && paidQuantity === 0)
  const reason = String(body.reason ?? '').trim() || null
  // The one cap every reason writer shares (lib/stockReason.ts): a receipt
  // reason this wire accepted unbounded could not be edited afterwards.
  if (stockReasonTooLong(reason)) return c.json({ error: `Reason is too long (max ${STOCK_REASON_MAX_LENGTH} characters)`, code: 'reason_too_long' }, 400)
  // A top-up of an existing lot inherits that lot's supplier: first attribution
  // sticks, so ReceiveBatchModal deliberately sends none for an attributed lot.
  const topUpBatchId = Number.isSafeInteger(Number(body.batch_id)) && Number(body.batch_id) > 0 ? Number(body.batch_id) : null
  const lotSupplierName = topUpBatchId
    ? (await getDb(c.env).prepare('SELECT supplier_name FROM product_batches WHERE id = @id').get<{ supplier_name: string | null }>({ id: topUpBatchId }))?.supplier_name ?? null
    : null
  const receiptGate = stockReceiptGateCode({
    isStockIn: true,
    supplierName: body.supplier_name,
    lotSupplierName,
    unitCostUsd,
    freeGoods,
    quantity: paidQuantity,
    freeQuantity,
  })
  if (receiptGate) return c.json({ error: stockReceiptGateMessage(receiptGate), code: receiptGate }, 400)
  const paidUnitCostUsd = unitCostUsd
  if (freeQuantity > 0) {
    unitCostUsd = paidQuantity === 0 ? 0 : effectiveUnitCost(paidQuantity, freeQuantity, paidUnitCostUsd ?? 0)
    totalCostUsd = paidQuantity === 0 ? 0 : totalCostUsd
  }

  const product = await db.prepare('SELECT id, name, selling_price_usd, selling_price_khr, wholesale_price_usd FROM products WHERE id = ?').get<{ id: number; name: string } & ReceiptSellingPriceRow>([productId])
  if (!product) return c.json({ error: 'Product not found' }, 404)
  const sellingPricePlan = sellingPrice ? planReceiptSellingPrice(product, sellingPrice) : null
  // An unchanged price writes nothing and needs no price permission.
  // Owner, 5 Oct 2026: the default selling price is also behind the products price action (off for Employee).
  if (sellingPricePlan && (getActionTier(user, 'products', 'edit') !== 'full' || getActionTier(user, 'products', 'price') === 'none')) {
    return c.json({ error: 'Price edit permission is required to change the selling price', code: 'price_edit_required' }, 403)
  }
  const movementFreeColumn = freeQuantity > 0 && await hasColumn(db, 'inventory_movements', 'free_quantity')
  // One branches read gives both the landing (a disabled branch -> the confirmed active one) and its name.
  const { landing, branch } = await requestBranchLanding(db, addressedBranchId, () => branchRedirectTarget(c))
  const branchId = landing.effectBranchId
  await requireReceivingBranch(db, branchId)

  const explicitBatchId = Number.isFinite(Number(body.batch_id)) && Number(body.batch_id) > 0 ? Number(await landingLotId(db, landing, Number(body.batch_id))) : null
  const sessionId = Number.isSafeInteger(Number(body.session_id)) && Number(body.session_id) > 0 ? Number(body.session_id) : null
  let received: { batchId: number; batchNumber: number | null; lotCode: string }
  // Physical stock, movement, cost refresh and written mark commit together.
  try {
    received = await receiveBatchStock(db, {
      ordinaryReceiving: true,
      atomicMark,
      productId,
      branchId,
      quantity,
      expiryDate: typedDateForStorage(body.expiry_date) || null,
      receivedDate: body.received_date || null,
      batchId: explicitBatchId,
      notes: body.notes || null,
      noteActor: { id: user?.id ?? null, name: actorSnapshot(user) },
      supplierId: Number.isFinite(Number(body.supplier_id)) && Number(body.supplier_id) > 0 ? Number(body.supplier_id) : null,
      supplierName: body.supplier_name || null,
      unitCostUsd,
      receiptTotalUsd: freeQuantity > 0 ? totalCostUsd : null,
      paymentStatus,
      creditDueDate,
      // receiveBatchStock now also moves branch_stock/products.stock_quantity
      // (see that function's own comment for why -- it used to only touch
      // branch_batch_stock, silently leaving the aggregate stock unchanged).
      // Log it as an ordinary inventory_movements 'add' row too, same as any
      // other stock addition, so this doesn't become a receipt that's visible
      // in the batch ledger and the audit log but invisible in Stock History.
      // P4-4a: folded into receiveBatchStock's own db.batch call (via the
      // resolved-batch-id subquery it hands back) instead of a second,
      // separate INSERT round trip after receiveBatchStock returns.
      buildBatchStatements: ({ batchKey, lotCode: planLotCode, resolvedBatchIdSql }) => addressedStatements(landing, [...(sellingPricePlan ? [sellingPricePlan.statement] : []), {
        sql: `
          INSERT INTO inventory_movements (
            product_id, product_name, branch_id, branch_name, movement_type, quantity,
            unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, reference_id, user_id, user_name,
            created_at, batch_id${movementFreeColumn ? ', free_quantity' : ''}
          )
          VALUES (
            @productId, @productName, @branchId, @branchName, 'add', @quantity,
            @unitCostUsd, NULL, @totalCostUsd, NULL, @reason, @referenceId, @userId, @userName,
            CURRENT_TIMESTAMP, ${resolvedBatchIdSql}${movementFreeColumn ? ', @freeQuantity' : ''}
          )
        `,
        params: {
          productId,
          productName: product.name,
          branchId,
          branchName: branch?.name || null,
          quantity,
          // A receipt's money belongs to this movement, not only to the
          // cumulative lot row. Same-day top-ups can share one
          // product_batches row while carrying different costs; movement
          // snapshots let Stock-in Sessions report each receipt accurately
          // without mutating the product's cost.
          unitCostUsd,
          totalCostUsd,
          // planLotCode matches the batch's real lot_code for every newly
          // created lot (by far the common case -- it is the exact value
          // just inserted into product_batches.lot_code). It can differ from
          // the FINAL received.lotCode only when topping up an EXISTING lot
          // (an explicit batch picked from a different date) via a request
          // that also leaves reason blank -- a narrow, cosmetic edge case in
          // the auto-generated label, traded here for not re-adding the
          // round trip this fix removes.
          reason: appendReceiptNotes(reason || `Stock received (${planLotCode})`, freeGoods ? [FREE_GOODS_REASON_NOTE] : []),
          referenceId: sessionId,
          userId: user?.id ?? null,
          userName: actorSnapshot(user),
          batchId: explicitBatchId,
          batchKey,
          ...(movementFreeColumn ? { freeQuantity } : {}),
        },
      }, catalogCostRecomputeIfChangedStatement(productId)]),
    })
  } catch (err) {
    if (err instanceof StockMutationBudgetError) throw err
    const stockGuard = productStockGuardError(err)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    // The explicit-lot pick can fail validation ("Selected batch does not
    // belong to this product") -- a caller mistake, not a server fault, so
    // it answers 400 exactly as /inventory/adjust's batch path does.
    if (isReceivingBranchError(err)) return c.json(RECEIVING_BRANCH_INACTIVE, 409)
    if (isBranchRedirectGuardError(err)) throw err
    return c.json({ error: err instanceof Error ? err.message : 'Failed to receive stock' }, 400)
  }
  const { batchId, batchNumber, lotCode } = received

  // P10-4 (owner ruling 2026-09-16): a receipt just wrote a new lot cost --
  // re-derive products.cost_price_* from the DISTINCT non-zero active-lot
  // costs, same as the other two receipt wires. See catalogCostRecompute.ts.
  // Catalog cost refresh shares the receipt transaction above.

  // P4-4a: the response below does not read the audit row, so it can run
  // alongside the broadcasts instead of its own awaited round trip. The cache bump is awaited first (W3 Slice A).
  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(Promise.all([
    audit(c.env, user?.id ?? null, actorSnapshot(user), 'batch_receive', 'product_batch', batchId, {
      product_id: productId,
      product_name: product.name,
      branch_id: branchId,
      quantity,
      expiry_date: typedDateForStorage(body.expiry_date) || null,
      lot_code: lotCode,
      reason,
      ...(freeQuantity > 0 ? { free_quantity: freeQuantity, paid_quantity: paidQuantity } : {}),
    }),
    ...(sellingPricePlan ? [audit(c.env, user?.id ?? null, actorSnapshot(user), 'update', 'product', productId, { source: 'stock_receipt', batchId }, changedFields(sellingPricePlan.before, sellingPricePlan.after))] : []),
    broadcast(c.env, 'inventory', { type: 'batch_received', productId, branchId }),
    broadcast(c.env, 'products', { action: 'update', id: productId }),
  ]))

  return c.json({ success: true, batchId, batchNumber, lotCode, freeQuantity, sellingPriceUsd: sellingPricePlan?.after.selling_price_usd ?? null, wholesalePriceUsd: sellingPricePlan?.after.wholesale_price_usd ?? null })
}

app.post('/', async (c) => {
  const body = await c.req.json<ReceiveBody>().catch(() => ({} as ReceiveBody))
  return runReceiveBatchAction(c, body)
})

// PATCH /api/batches/:id -- edit a batch's own fields (expiry/lot/notes) or
// deactivate it. Does NOT take a branch_id/quantity -- a batch can span
// several branches (one branch_batch_stock row each), so quantity
// corrections are scoped separately below.
app.patch('/:id', async (c) => {
  const db = getDb(c.env)
  const user = c.get('user')
  const id = Number(c.req.param('id'))
  const body = await c.req.json<{ expiry_date?: string | null; notes?: string | null; is_active?: boolean; received_at?: string | null }>()
    .catch(() => ({} as { expiry_date?: string | null; notes?: string | null; is_active?: boolean; received_at?: string | null }))

  if (!canEditAcquisitionCosts(user) && Object.prototype.hasOwnProperty.call(body, 'unit_cost_usd')) {
    return c.json({ error: 'Changing stored receipt costs needs Edit product costs.', code: 'product_cost_edit_required' }, 403)
  }
  const existing = await db.prepare(`SELECT id, variant_product_id, updated_at, supplier_id, supplier_name, expiry_date, notes, is_active, received_at, lot_code,
    payment_status, credit_due_date, unit_cost_usd FROM product_batches WHERE id = ?`).get<{ id: number; variant_product_id: number; updated_at: string | null; supplier_id: number | null; supplier_name: string | null; expiry_date: string | null; received_at: string | null }>([id])
  if (!existing) return c.json({ error: 'Received date not found' }, 404)
  // Owner, 19 Oct 2026: re-attributing a received lot to another supplier is a supplier change (as the backfill route is).
  // The editor posts the stored supplier back on every save; only a different one is refused.
  dropUnseenBlankSupplier(body, user)
  if (getActionTier(user, 'products', 'supplier') === 'none') {
    if (lotSupplierChanged(existing, body as Record<string, unknown>)) return c.json(PRODUCT_SUPPLIER_REFUSAL, 403)
    delete (body as Record<string, unknown>).supplier_name
    delete (body as Record<string, unknown>).supplier_id
  }

  // Optimistic-concurrency guard, the same one products/contacts/sales use.
  // No-op when the editor sends no token; a stale token means someone else
  // changed this lot first, so reject instead of silently clobbering it.
  try {
    assertUpdatedAtMatch('batch', existing, getExpectedUpdatedAt(body as Record<string, unknown>))
  } catch (error) {
    const stockGuard = productStockGuardError(error)
    if (stockGuard) return c.json({ error: stockGuard.message, code: stockGuard.code }, 409)
    if (error instanceof WriteConflictError) {
      const { body: conflictBody, status } = writeConflictResponse(error)
      return c.json(conflictBody, status)
    }
    throw error
  }

  const updates: string[] = []
  const params: Record<string, unknown> = { id }
  // A date saved before these rules is kept as it is: only a changed one is asked.
  if (body.expiry_date !== undefined) body.expiry_date = typedDateForStorage(body.expiry_date)
  if (body.expiry_date !== undefined && body.expiry_date !== existing.expiry_date && !isStorableDate(body.expiry_date)) return c.json({ error: 'The expiry date cannot be read. មិនអាចអានកាលបរិច្ឆេទផុតកំណត់បានទេ។', code: 'invalid_expiry_date' }, 400)
  if (body.expiry_date !== undefined) { updates.push('expiry_date = @expiry_date'); params.expiry_date = body.expiry_date || null }
  if (body.notes !== undefined) { updates.push('notes = @notes'); params.notes = body.notes || null }
  const deactivating = body.is_active !== undefined && !body.is_active
  if (body.is_active !== undefined) { updates.push('is_active = @is_active'); params.is_active = body.is_active ? 1 : 0 }
  // The displayed lot code follows its received date, but batch_key is a
  // durable receipt identity. Multiple prices can share a date; changing
  // display metadata must neither collapse those lots nor change replay keys.
  if (body.received_at !== undefined) {
    // This value comes from the operator-facing editor, whose display/input
    // convention is day-first. Ambiguous 03/09/2026 must therefore remain
    // September 3, matching the frontend lineage date shown to the user.
    const iso = normalizeTypedDate(body.received_at) || (body.received_at ? null : businessToday())
    if (body.received_at && !iso) return c.json({ error: 'received_at is not a valid date (use dd/mm/yyyy)' }, 400)
    const resolvedIso = iso || businessToday()
    if (resolvedIso !== String(existing.received_at || '').slice(0, 10) && Date.parse(resolvedIso) - Date.parse(businessToday()) > 86_400_000) return c.json({ error: 'The date cannot be after today. កាលបរិច្ឆេទមិនអាចនៅក្រោយថ្ងៃនេះទេ។', code: 'date_in_future' }, 400)
    const code = dateToBatchCode(resolvedIso) as string
    updates.push('received_at = @received_at', 'lot_code = @lot_code')
    params.received_at = resolvedIso
    params.lot_code = code
  }
  // Supplier credit lifecycle (0065): the admin can flip credit -> paid
  // (clearing the reminder), fix the due date, or correct supplier/cost —
  // an explicit EDIT overrides, unlike the receive path's fill-if-NULL.
  const bodyExtra = body as typeof body & { payment_status?: string | null; credit_due_date?: string | null; supplier_name?: string | null; supplier_id?: number | null; unit_cost_usd?: number | null }
  if (bodyExtra.payment_status !== undefined) {
    const nextStatus = bodyExtra.payment_status === 'paid' || bodyExtra.payment_status === 'credit' ? bodyExtra.payment_status : null
    const nextDue = String(bodyExtra.credit_due_date || '').slice(0, 10) || null
    if (nextStatus === 'credit' && !nextDue) return c.json({ error: 'A Not Yet Paid purchase needs its due date.' }, 400)
    updates.push('payment_status = @payment_status', 'credit_due_date = @credit_due_date')
    params.payment_status = nextStatus
    params.credit_due_date = nextStatus === 'credit' ? nextDue : null
  } else if (bodyExtra.credit_due_date !== undefined) {
    updates.push('credit_due_date = @credit_due_date')
    params.credit_due_date = String(bodyExtra.credit_due_date || '').slice(0, 10) || null
  }
  if (bodyExtra.supplier_name !== undefined) {
    updates.push('supplier_name = @supplier_name', 'supplier_id = @supplier_id')
    params.supplier_name = String(bodyExtra.supplier_name || '').trim() || null
    params.supplier_id = Number.isFinite(Number(bodyExtra.supplier_id)) && Number(bodyExtra.supplier_id) > 0 ? Number(bodyExtra.supplier_id) : null
  }
  if (bodyExtra.unit_cost_usd !== undefined) {
    let cost: number | null
    try {
      if (bodyExtra.unit_cost_usd != null && Number(bodyExtra.unit_cost_usd) < 0) throw new RangeError('Cost must be non-negative')
      cost = nullableMoney4(bodyExtra.unit_cost_usd)
      if (cost != null && cost < 0) throw new RangeError('Cost must be non-negative')
    } catch {
      return c.json({ error: 'Invalid or out-of-range received-date cost' }, 400)
    }
    updates.push('unit_cost_usd = @unit_cost_usd')
    params.unit_cost_usd = cost
  }
  if (!updates.length) return c.json({ error: 'No fields to update' }, 400)
  updates.push(`updated_at = datetime('now')`)

  // Deactivation and the positive-stock check are one SQL statement. A
  // separate pre-read would allow a receipt/quantity correction to land in
  // between the check and this UPDATE, hiding stock in an inactive lot.
  const updateSql = `UPDATE product_batches SET ${updates.join(', ')} WHERE id = @id${deactivating
    ? ` AND NOT EXISTS (
          SELECT 1 FROM branch_batch_stock
          WHERE batch_id = @id AND quantity > 0
        )`
    : ''}`
  // Catalog projection and lot correction commit together. Receipt totals,
  // movements, sale/return snapshots and allocation prices are never edited.
  const recompute = catalogCostRecomputeStatement(existing.variant_product_id)
  const affectsCatalogCost = bodyExtra.unit_cost_usd !== undefined || body.is_active !== undefined
  // The replaced note, date and price stay in this received date's history, in the same save. It is written only after a real change (a refused
  // switch-off changes nothing), so changes() is 1 after it exactly when it was 1 before it, and the recompute below still sees the same answer.
  const { id: _id, ...written } = params
  const history = buildAuditStatement(user?.id ?? null, actorSnapshot(user), 'batch_update', 'product_batch', id, body,
    changedFields(existing, written, { keys: Object.keys(written) }), { onlyAfterChange: true })
  const updateStatements = [
    { sql: updateSql, params },
    history,
    ...(affectsCatalogCost ? [{ ...recompute, sql: `${recompute.sql} AND changes() > 0` }] : []),
  ]
  const results = affectsCatalogCost || body.received_at !== undefined
    ? await executeStockTransaction(db, updateStatements, 'retry')
    : await db.batch(updateStatements)
  if (deactivating && Number(results[0]?.meta?.changes ?? 0) === 0) {
    return c.json({ error: activeBatchStockError(await positiveBatchStock(db, id)) }, 400)
  }
  // The bump is awaited before the broadcast (W3 Slice A).
  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(Promise.all([
    broadcast(c.env, 'products', { action: 'update', id: existing.variant_product_id }),
    broadcast(c.env, 'inventory', { type: 'batch_updated', batchId: id }),
  ]))
  return c.json({ success: true })
})

// PATCH /api/batches/:id/branches/:branchId -- correct the quantity sitting
// in one branch for this batch (e.g. a stock-take found the real number is
// different from what sales/receipts computed). A direct set, not an add --
// distinct from POST / above, which always adds.
app.patch('/:id/branches/:branchId', async (c) => {
  const db = getDb(c.env)
  const user = c.get('user')
  const batchId = Number(c.req.param('id'))
  const branchId = Number(c.req.param('branchId'))
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>))
  const quantity = Number(body.quantity)
  if (!Number.isFinite(quantity) || quantity < 0) return c.json({ error: 'quantity must be a non-negative number' }, 400)

  const batch = await db.prepare('SELECT id, variant_product_id AS productId FROM product_batches WHERE id = ?').get<{ id: number; productId: number }>([batchId])
  if (!batch) return c.json({ error: 'Received date not found' }, 404)

  // A direct SET of one lot at one branch (a stock-take correction) is the
  // lot-scope Set, and there is exactly ONE writer for it: lib/
  // stockLotAdjustment.ts, shared with POST /api/inventory/adjust. It keeps
  // this route's Part-77 decisions (the lot figure is authoritative; the
  // branch aggregate floors at zero; positive stock reactivates the lot) and
  // adds what this route never had: one atomic batch under the maintenance
  // guard, the owner's loss rule (a downward correction is a 'remove' at the
  // lot's cost), a per-request idempotency id and exact undo/redo. It also asks
  // a saved reason and the Note (lib/stockKindRule.ts): nothing is written for the person.
  const requestIdText = typeof body.client_request_id === 'string' ? body.client_request_id.trim() : ''
  // A direct Set is held while any count of this product at this branch waits for approval (owner rule), whatever the request id is; the hold is the same one POST /api/inventory/adjust
  // applies to a scoped Set (lib/inventoryCheckFixStock.ts), so Products can never settle stock around a queued count either.
  const { scopedSetHeld, FIX_STOCK_COUNT_PENDING } = await import('../lib/inventoryCheckFixStock')
  if (await scopedSetHeld(c.env, db, { productId: batch.productId, branchId, alsoBranchId: branchRedirectTarget(c) })) return c.json(FIX_STOCK_COUNT_PENDING, 409)
  const { applyStockLotSet, scopedSetBump } = await import('../lib/stockLotAdjustment')
  const closeIssue = await (await import('../lib/readSwitches')).readSwitch(c.env, 'ic_lot_counts')
  const result = await applyStockLotSet(db, user, /^[A-Za-z0-9_-]{8,120}$/.test(requestIdText) ? requestIdText : null, {
    productId: batch.productId, branchId, batchId, quantity, setScope: 'lot', ...(body.stock_reason === undefined ? {} : { stock_reason: body.stock_reason }), reason: typeof body.reason === 'string' ? body.reason : '', conditionTag: null,
    // The lot figure the editor showed: a count that moved since refuses 409.
    ...(typeof body.expectedLotQuantity === 'number' && Number.isFinite(body.expectedLotQuantity) && body.expectedLotQuantity >= 0
      ? { expectedLotQuantity: body.expectedLotQuantity } : {}),
  }, undefined, () => branchRedirectTarget(c), undefined, closeIssue)
  if (result.status !== 200) return c.json(result.body as never, result.status as never)
  // One awaited bump call for the whole write (W3 Slice A): one quota upsert on Free, and the next read already keys on the new versions.
  const bumpNamespaces: string[] = []
  if (result.body.issue_closed === true && !result.body.replayed) bumpNamespaces.push('inventory_checks', icTasksNamespace(Number(result.body.branchId) || branchId))
  const stockMoved = Number(result.body.quantity) > 0 && !result.body.replayed
  // A Set that only changed quantities bumps the version a sale bumps (stock_bump_narrow); anything more, or the switch OFF, bumps 'products' as before.
  if (stockMoved) bumpNamespaces.push(await scopedSetBump(c.env, result.body))
  if (bumpNamespaces.length) await bumpVersions(c.env, bumpNamespaces)

  if (stockMoved) {
    c.executionCtx.waitUntil(Promise.all([
      audit(c.env, user?.id ?? null, actorSnapshot(user), 'batch_quantity_correction', 'product_batch', batchId, {
        branch_id: branchId, quantity, previous_quantity: (result.body.before as { lotQuantity?: number } | undefined)?.lotQuantity ?? null,
        operation_id: result.body.operation_id ?? null,
      }),
      broadcast(c.env, 'inventory', { type: 'batch_updated', batchId }),
      broadcast(c.env, 'products', { action: 'update', id: batch.productId }),
    ]))
  }
  return c.json(result.body)
})

// DELETE /api/batches/:id -- soft delete (is_active = 0). Never a hard
// delete: sale_item_batch_allocations rows reference batch_id for
// historical receipts/reports, so the row needs to keep existing even once
// it's no longer offered in the POS picker.
app.delete('/:id', async (c) => {
  const db = getDb(c.env)
  const user = c.get('user')
  const id = Number(c.req.param('id'))
  const existing = await db.prepare('SELECT id, variant_product_id FROM product_batches WHERE id = ?').get<{ id: number; variant_product_id: number }>([id])
  if (!existing) return c.json({ error: 'Received date not found' }, 404)

  // A deactivated batch drops out of every FIFO picker (listBatchesForProduct
  // filters `is_active = 1`) -- POS's lot picker, Inventory's mandatory
  // batch selection, everything. If it still holds stock anywhere,
  // deactivating it here would leave that quantity permanently
  // unreachable through any batch-aware path while the aggregate
  // (branch_stock/stock_quantity) still counts it -- exactly the ledger-
  // divergence bug fixed elsewhere in this file. Block instead of quietly
  // stranding it; the admin corrects the quantity to zero first (PATCH
  // .../branches/:branchId, which reconciles the aggregate down with it),
  // then deactivates.
  // Keep the invariant atomic with the state change. If a receipt/correction
  // committed first, this matches zero rows; if this committed first, every
  // positive producer reactivates the lot in its own atomic write.
  const [deactivated] = await executeStockTransaction(db, [{ sql: `
    UPDATE product_batches
    SET is_active = 0, updated_at = datetime('now')
    WHERE id = @id
      AND NOT EXISTS (
        SELECT 1 FROM branch_batch_stock
        WHERE batch_id = @id AND quantity > 0
      )
  `, params: { id } }], 'retry')
  if (Number(deactivated?.meta?.changes ?? 0) === 0) {
    return c.json({ error: activeBatchStockError(await positiveBatchStock(db, id)) }, 400)
  }
  // Perf-2: `{ success: true }` reads nothing audit() writes -- defer it
  // into the same waitUntil the broadcast already used. The bump is awaited first (W3 Slice A).
  await bumpVersion(c.env, 'products')
  c.executionCtx.waitUntil(Promise.all([
    audit(c.env, user?.id ?? null, actorSnapshot(user), 'batch_deactivate', 'product_batch', id, null),
    broadcast(c.env, 'products', { action: 'update', id: existing.variant_product_id }),
    broadcast(c.env, 'inventory', { type: 'batch_updated', batchId: id }),
  ]))
  return c.json({ success: true })
})

export default app
