// Receipt facts for a stock-IN, shared by every adjust surface (S4-15/S4-16).
//
// The Sessions list has always had Supplier, Payment and Total cost columns,
// and POST /api/inventory/adjust has always accepted `unitCostUsd`,
// `paymentStatus`, `creditDueDate` and `sessionId` -- FastStockInModal sends
// all four. The Products-section adjust modal and the Stock-changes ledger
// (both of which open StockAdjustModal, which reuses InventoryStockModals'
// form) sent none of them, so a receipt entered from either surface landed in
// the Sessions list with an empty Payment and a "-" Total cost. Nothing was
// missing from the schema; the fields simply never left the browser.
//
// Deliberately pure and React-free so the rule has one implementation both
// surfaces share and can be unit-tested without a DOM. The two rules that
// live here rather than in either modal:
//
//   1. WHAT COUNTS AS A STOCK-IN. An explicit 'add' -- and a 'set' whose new
//      total is above what the branch holds now, because routes/inventory.ts
//      converts exactly that case into an 'add' before it writes. That is why
//      "Set quantity" rows showed no cost (S4-16): they are real receipts
//      server-side, but the form treated 'set' as neither add nor remove and
//      offered no receipt fields at all.
//   2. WHAT GOES ON THE WIRE. Only what the operator actually typed. A blank
//      cost stays blank -- the Sessions list already reports "N line(s) have
//      no receipt-level cost" honestly, which is better than inventing one
//      from the product's stored cost price.

export type StockReceiptDraft = {
  /** Per-unit cost for THIS receipt. '' when the operator left it blank. */
  unit_cost_usd: string | number
  /** The operator's explicit "these goods were free" declaration (N14-D). */
  free_goods?: boolean
  payment_status: string
  credit_due_date: string
}

export type StockReceiptWire = {
  unitCostUsd?: number
  paymentStatus?: 'paid' | 'credit'
  creditDueDate?: string
  sessionId?: number
  freeGoods?: true
}

export type BranchStockEntry = { branch_id?: unknown; quantity?: unknown }

/**
 * THE figure an adjust submission is measured against: the on-hand quantity of
 * the BRANCH the form is adjusting.
 *
 * Every verdict below -- receipt or removal, picker or no picker, which fields
 * the operator is shown -- is a comparison against this number, and
 * routes/inventory.ts makes the same comparison against `branchStockQty(env,
 * productId, branchId)`. So it has to be the branch's own row.
 *
 * Inventory.tsx used to derive it from the page's branch filter instead
 * (`getStockQty`, which answers with the product TOTAL while the list is
 * filtered to "All branches"). With the page on All branches and the form on a
 * branch that holds less, "set to 20" read as a set-DOWN in the modal and as an
 * add on the Worker: the operator was shown a batch picker and no supplier or
 * cost field, the picked lot rode the wire into an ADD that then topped up --
 * and inherited the first-attribution supplier of -- the lot they had picked to
 * REMOVE from, and the submission came back 400 supplier_required with nothing
 * on screen able to answer it.
 *
 * `fallbackQuantity` is used only when no branch is named: the route falls back
 * to the default branch, which this form cannot resolve, so it keeps the only
 * figure it can see rather than inventing a zero. A named branch with no
 * branch_stock row holds nothing, which is exactly what branchStockQty returns.
 */
export function adjustBranchQuantity(
  branchStock: readonly BranchStockEntry[] | null | undefined,
  branchId: unknown,
  fallbackQuantity: unknown,
): number {
  const numericBranchId = Number(branchId)
  if (!(numericBranchId > 0)) return Number(fallbackQuantity) || 0
  const rows = Array.isArray(branchStock) ? branchStock : []
  const entry = rows.find((row) => Number(row?.branch_id) === numericBranchId)
  return Number(entry?.quantity || 0)
}

/**
 * True when this submission puts stock in, so the receipt fields apply.
 * A 'set' is only a receipt when it raises the on-hand figure; a set that
 * lowers it becomes a 'remove' server-side and carries no supplier or cost.
 */
export type StockSetScope = 'lot' | 'branch'

/** Owner, 24 Sep: "selected lot is the default". Anything but 'branch' is the lot. */
export function normalizeStockSetScope(value: unknown): StockSetScope {
  return value === 'branch' ? 'branch' : 'lot'
}

/** A Set carrying an explicit scope goes to the one lot-level Set writer. */
export function isScopedSetSubmission(type: string, setScope: unknown): boolean {
  return type === 'set' && (setScope === 'lot' || setScope === 'branch')
}

export function isStockInSubmission(type: string, quantity: unknown, currentQuantity: unknown, setScope?: unknown): boolean {
  if (type === 'add') return true
  if (type !== 'set') return false
  // A scoped Set is a count correction on an EXISTING lot, never a receipt:
  // no supplier, no cost entry, the lot keeps its own cost.
  if (isScopedSetSubmission(type, setScope)) return false
  const requested = Number(quantity)
  const current = Number(currentQuantity)
  return Number.isFinite(requested) && Number.isFinite(current) && requested > current
}

/**
 * The mirror image: a 'set' whose new total is BELOW what the branch holds.
 * routes/inventory.ts converts exactly that case into a `remove` of the
 * difference, so it takes stock out of real lots -- which is why the adjust
 * form offers the batch picker for it (N14-E) instead of letting the server
 * FIFO-drain whichever lots happen to be oldest.
 */
export function isSetDownSubmission(type: string, quantity: unknown, currentQuantity: unknown, setScope?: unknown): boolean {
  if (type !== 'set') return false
  if (isScopedSetSubmission(type, setScope)) return false
  const requested = Number(quantity)
  const current = Number(currentQuantity)
  return Number.isFinite(requested) && Number.isFinite(current) && requested < current
}

export type StockAdjustBatchContext = {
  type: string
  quantity: unknown
  currentQuantity: unknown
  /** An unlocked add always creates a fresh lot server-side, so it has no picker. */
  unlockPricing: boolean
  branchId: unknown
  /** Whatever the form is holding: '' (nothing picked), 'new', or a lot id. */
  batchId: string | number
  /** Explicit Set scope; omitted keeps the historical branch-total Set. */
  setScope?: StockSetScope
}

/**
 * Whether the adjust form's batch picker is ON SCREEN for this submission.
 *
 * One rule, three consumers: InventoryStockModals renders by it, and
 * Inventory.tsx and StockAdjustModal.tsx build their wire by it. They used to
 * derive it separately -- the modal from the live form, the two submitters
 * from `batch_id !== ''` alone -- so a lot id chosen while the picker was
 * showing rode along after the picker had gone: raise a set-DOWN into a
 * set-UP and the receipt silently topped up, and inherited the supplier of,
 * a lot the operator had picked to REMOVE from. A hidden picker chose nothing.
 */
export function isBatchPickerVisible(ctx: StockAdjustBatchContext): boolean {
  if (ctx.unlockPricing) return false
  if (!(Number(ctx.branchId) > 0)) return false
  if (ctx.type === 'add' || ctx.type === 'remove') return true
  if (isScopedSetSubmission(ctx.type, ctx.setScope)) return true
  return isSetDownSubmission(ctx.type, ctx.quantity, ctx.currentQuantity)
}

export type ScopedSetPreview = {
  scope: StockSetScope
  targetQuantity: number
  beforeLotQuantity: number
  beforeBranchQuantity: number
  /** Lot delta: what the selected received date gains (+) or gives up (-). */
  delta: number
  afterLotQuantity: number
  afterBranchQuantity: number
  /** What the other received dates hold, where all dates together hold more than the branch: the branch then ends at the sum of its dates. Null: it follows the date as always. */
  otherDates: number | null
  /** The figure that says whether a reason or a note is asked: the date, or the branch where the date stays and the branch is brought to it. */
  asks: { from: number; to: number }
  valid: boolean
}

/**
 * Pure mirror of cloudflare/src/lib/stockLotAdjustment.ts snapshotAfter, for
 * the review dialog and early validation (the Worker re-checks it):
 *   lot     d = q - L   L' = q      B' = max(B, all received dates) + d: dates that hold more than the branch bring it with them
 *   branch  d = q - B   L' = L + d  B' = q       (invalid when L + d < 0)
 */
export function scopedSetPreview(input: {
  scope: unknown
  targetQuantity: unknown
  lotQuantity: unknown
  branchQuantity: unknown
  /** What all received dates of the product hold at the branch. */
  datesQuantity?: number
}): ScopedSetPreview {
  const scope = normalizeStockSetScope(input.scope)
  const targetQuantity = Number(input.targetQuantity)
  const beforeLotQuantity = Number(input.lotQuantity)
  const beforeBranchQuantity = Number(input.branchQuantity)
  const finite = [targetQuantity, beforeLotQuantity, beforeBranchQuantity].every(Number.isFinite)
  const delta = scope === 'lot' ? targetQuantity - beforeLotQuantity : targetQuantity - beforeBranchQuantity
  const afterLotQuantity = beforeLotQuantity + delta
  const datesQuantity = Math.max(beforeLotQuantity, input.datesQuantity ?? 0)
  const over = scope === 'lot' && datesQuantity > beforeBranchQuantity
  const afterBranchQuantity = scope === 'lot' ? (over ? datesQuantity : beforeBranchQuantity) + delta : targetQuantity
  return {
    scope, targetQuantity, beforeLotQuantity, beforeBranchQuantity, delta, afterLotQuantity, afterBranchQuantity,
    otherDates: over ? datesQuantity - beforeLotQuantity : null,
    asks: scope === 'lot' && delta !== 0 ? { from: beforeLotQuantity, to: targetQuantity } : { from: beforeBranchQuantity, to: afterBranchQuantity },
    valid: finite && targetQuantity >= 0 && afterLotQuantity >= 0 && afterBranchQuantity >= 0,
  }
}

/**
 * The batch half of an /api/inventory/adjust body: the lot id that may ride
 * the wire, and whether the SUPPLIER half of the receipt gate is deferred to
 * the server for it.
 *
 * `lotAttributionDeferred` is true only for an existing lot picked by a
 * VISIBLE picker: an attributed lot keeps its first supplier server-side, so
 * the picker blanks the supplier field and shows the locked name instead, and
 * routes/inventory.ts reads the lot's own attribution before deciding. It is
 * never true for a stale id, which would defer the supplier question to a lot
 * this submission never named.
 */
export function stockAdjustBatchWire(ctx: StockAdjustBatchContext): {
  batchId?: string | number
  lotAttributionDeferred: boolean
} {
  if (!isBatchPickerVisible(ctx)) return { lotAttributionDeferred: false }
  const chosen = String(ctx.batchId ?? '')
  if (chosen === '') return { lotAttributionDeferred: false }
  return { batchId: ctx.batchId, lotAttributionDeferred: chosen !== 'new' }
}

/**
 * N14-D on the BULK surface: only 'add' states receipt facts. A bulk 'set'
 * used to carry them too, because the unscoped Set converted a raise into an
 * add the Worker gated as a receipt. Every bulk Set is now SCOPED (owner,
 * 24 Sep): a count correction on the row's named received date
 * (lib/stockLotAdjustment.ts), which keeps that lot's own cost and has no
 * supplier, and the Worker refuses receipt prices on it.
 */
export function bulkActionCanReceive(action: string): boolean {
  return action === 'add'
}

export type BulkStockReceiptDraft = {
  unitCost: string | number
  freeGoods: boolean
  supplierId: number | null
  supplierName: string
  receivedDate: string
}

export type BulkStockReceiptWire = {
  unitCostUsd?: number
  freeGoods?: true
  supplierId?: number
  supplierName?: string
  receivedDate?: string
}

/** The receipt half of one bulk row's payload; empty for an action that removes. */
export function bulkStockReceiptWire(action: string, draft: BulkStockReceiptDraft): BulkStockReceiptWire {
  if (!bulkActionCanReceive(action)) return {}
  const wire: BulkStockReceiptWire = {}
  const typedCost = String(draft.unitCost ?? '').trim()
  const cost = typedCost === '' ? Number.NaN : Number(typedCost)
  if (Number.isFinite(cost) && cost >= 0) wire.unitCostUsd = cost
  // Only ever sent as `true`: the flag is a claim the operator made, and an
  // explicit `false` would read as a claim they did not make.
  if (draft.freeGoods) wire.freeGoods = true
  if (draft.supplierId != null) wire.supplierId = draft.supplierId
  const supplierName = String(draft.supplierName || '').trim()
  if (supplierName) wire.supplierName = supplierName
  const receivedDate = String(draft.receivedDate || '').trim()
  if (receivedDate) wire.receivedDate = receivedDate
  return wire
}

/**
 * True when the operator chose "On credit" but left the due date empty.
 * routes/inventory.ts refuses that combination with a 400, so the surfaces
 * check it before submitting and say so in their own words.
 */
export function isStockReceiptCreditIncomplete(draft: StockReceiptDraft): boolean {
  return draft.payment_status === 'credit' && String(draft.credit_due_date || '').trim() === ''
}

/**
 * The receipt half of an /api/inventory/adjust body. Returns an empty object
 * for anything that is not a stock-in, so a caller can spread it
 * unconditionally and a remove never carries a lingering cost or due date.
 *
 * `sessionId` is what groups several lines typed in one sitting into ONE row
 * in the Sessions list: the route stores it as the movement's `reference_id`,
 * which is the grouping key stockInSessionsQuery.ts prefers. Without it those
 * movements fall back to the legacy key (created_at + user + branch +
 * supplier), which splits one receipt across seconds. Mint it once per modal
 * opening, exactly as FastStockInModal does.
 */
export function stockReceiptWire(
  draft: StockReceiptDraft,
  sessionId: number | null,
  isStockIn: boolean,
): StockReceiptWire {
  if (!isStockIn) return {}
  const wire: StockReceiptWire = {}
  const typedCost = String(draft.unit_cost_usd ?? '').trim()
  const cost = typedCost === '' ? Number.NaN : Number(typedCost)
  if (Number.isFinite(cost) && cost >= 0) wire.unitCostUsd = cost
  if (draft.payment_status === 'credit' || draft.payment_status === 'paid') {
    wire.paymentStatus = draft.payment_status
    if (draft.payment_status === 'credit') {
      const due = String(draft.credit_due_date || '').trim()
      if (due) wire.creditDueDate = due
    }
  }
  if (Number.isSafeInteger(Number(sessionId)) && Number(sessionId) > 0) wire.sessionId = Number(sessionId)
  // Only ever sent as `true`: the flag is a claim the operator made, and an
  // explicit `false` on the wire would read as a claim they did not make.
  if (draft.free_goods) wire.freeGoods = true
  return wire
}

// ---------------------------------------------------------------------------
// N14-D: what a stock-IN must say about itself before it may be submitted.
//
// The browser-side mirror of cloudflare/src/lib/stockReceiptGate.ts. The rule
// is enforced on the server -- this copy exists so the operator is told at the
// field rather than by a 400 after the round trip. The two implementations are
// held together by the shared case table in
// cloudflare/scripts/fixtures/stock-receipt-gate-cases.json: tests/
// stockReceiptFields.test.ts runs every case through this one and
// cloudflare/scripts/test-stock-receipt-gate-pure.cjs runs the same cases
// through the other, and both assert the same codes. Change one side alone and
// both suites go red.
//
// Codes, not sentences: the sentence differs per language here and is English
// on the server, but the verdict must not.
// ---------------------------------------------------------------------------

export type StockReceiptGateCode =
  | 'supplier_required'
  | 'cost_required'
  | 'cost_negative'
  | 'free_goods_required'

export const STOCK_RECEIPT_GATE_CODES: readonly StockReceiptGateCode[] = [
  'supplier_required',
  'cost_required',
  'cost_negative',
  'free_goods_required',
]

/** The pack key each refusal is shown with. Both packs carry all four. */
export const STOCK_RECEIPT_GATE_KEYS: Record<StockReceiptGateCode, string> = {
  supplier_required: 'stock_receipt_supplier_required',
  cost_required: 'stock_receipt_cost_required',
  cost_negative: 'stock_receipt_cost_negative',
  free_goods_required: 'stock_receipt_free_goods_required',
}

export type StockReceiptGateInput = {
  isStockIn: boolean
  supplierName?: string | null
  /** The supplier the target lot already carries (first attribution sticks). */
  lotSupplierName?: string | null
  /** "Not visible here -- let the server decide": defers only the supplier half. */
  lotAttributionDeferred?: boolean
  unitCostUsd?: number | string | null
  freeGoods?: boolean | null
  attribution?: string | null
  /**
   * The paid quantity and the free units riding with it. Nothing paid and
   * something free is a fully free receipt: it declares itself free, so its
   * cost is 0 whatever was typed.
   */
  quantity?: number | string | null
  freeQuantity?: number | string | null
}

/** Owner, 30 Sep: "qty 0 + free" is the free-goods declaration, the same as ticking it. */
export function receiptDeclaresFree(input: Pick<StockReceiptGateInput, 'freeGoods' | 'quantity' | 'freeQuantity'>): boolean {
  if (input.freeGoods) return true
  const quantity = input.quantity == null || String(input.quantity).trim() === '' ? Number.NaN : Number(input.quantity)
  return quantity === 0 && Number(input.freeQuantity) > 0
}

/** '' when the receipt may be submitted, otherwise the reason it may not. */
export function stockReceiptGateCode(input: StockReceiptGateInput): '' | StockReceiptGateCode {
  if (!input.isStockIn) return ''
  if (input.attribution === 'correction') return ''
  if (!String(input.supplierName ?? '').trim() && !String(input.lotSupplierName ?? '').trim() && !input.lotAttributionDeferred) return 'supplier_required'
  if (Number(input.quantity) === 0 && Number(input.freeQuantity) > 0) return ''
  const typed = typeof input.unitCostUsd === 'string' ? input.unitCostUsd.trim() : input.unitCostUsd
  if (typed === '' || typed == null) return 'cost_required'
  const cost = Number(typed)
  if (!Number.isFinite(cost)) return 'cost_required'
  if (cost < 0) return 'cost_negative'
  if (cost === 0 && !input.freeGoods) return 'free_goods_required'
  return ''
}

/** English fallbacks for tr(), so a missing pack entry still says something real. */
export const STOCK_RECEIPT_GATE_FALLBACKS: Record<StockReceiptGateCode, string> = {
  supplier_required: 'Choose the supplier these goods came from.',
  cost_required: 'Enter the unit cost you paid. A blank cost is not recorded as zero.',
  cost_negative: 'Unit cost cannot be negative.',
  free_goods_required: 'A $0.00 unit cost needs the Free goods box ticked.',
}

/** The pack key of a quantity refusal on a stock-adjust surface. */
export type StockAdjustQuantityCode = 'invalid_quantity' | 'fast_stockin_set_qty'

/**
 * ONE rule for "may this quantity be posted", read by every stock-adjust
 * surface (the Inventory page's per-row adjust, the Products page's
 * StockAdjustModal, and the fast stock-in flow) and by nothing else.
 *
 * An add and a remove are MOVEMENTS -- zero moves nothing, so zero is a typo.
 * A set is a TARGET, and zero is a number an operator counts: the last one
 * sold, a branch being emptied. routes/inventory.ts enforces exactly this
 * split (`type === 'set' ? !(quantity >= 0) : !(quantity > 0)`), so this is
 * the same rule read early rather than a second rule that happens to agree.
 *
 * Blank is never "set to zero": `Number('')` is 0, and an empty box must
 * refuse rather than silently empty a branch.
 *
 * Returns the pack key of the refusal, or null when the quantity is postable.
 */
export function stockAdjustQuantityError(type: string, rawQuantity: unknown): StockAdjustQuantityCode | null {
  const raw = String(rawQuantity ?? '').trim()
  const quantity = raw ? Number(raw) : Number.NaN
  if (type === 'set') return Number.isFinite(quantity) && quantity >= 0 ? null : 'fast_stockin_set_qty'
  return Number.isFinite(quantity) && quantity > 0 ? null : 'invalid_quantity'
}

/** English fallbacks for tr(), so a missing pack entry still says something real. */
export const STOCK_ADJUST_QUANTITY_FALLBACKS: Record<StockAdjustQuantityCode, string> = {
  invalid_quantity: 'Invalid quantity',
  fast_stockin_set_qty: 'Quantity must be 0 or more',
}
