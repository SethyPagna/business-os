import { productStockGuardStatement } from './productStockGuard'
// K2 (Part 410, 11.12/11.13): the kernel for the NEW return stock semantics
// -- the three-way per-item chooser and Replace. The locked design notes
// this implements (progress.md "Returns/replacements" + "Damaged stock"):
//
//   - Returned stock is classified per item as no restock, restock as
//     sellable, or restock as DAMAGED.
//   - Damaged stock lives as traceable lots tied to the exact return,
//     branch and batch (damaged_stock_lots, migration 0074) -- never as a
//     duplicate "damaged" product row and never inside sellable
//     branch_stock. POS's damage option (11.9) draws quantity_remaining
//     down later; a lot that has been drawn from blocks un-doing the
//     return edit that created it.
//   - Replace may hand out any catalog product. routes/returns.ts records the
//     hand-out as a linked sale/receipt as well as this stock movement.
//   - A return is ONLY a return: the customer gets back exactly what the
//     original sale line charged. A replacement is ONLY a sale: priced,
//     tendered and recorded like any other. Neither nets against the other,
//     so there is no exchange arithmetic, no price-difference settlement
//     and no permission gate on a value gap. (Returns rows written before
//     this carry settlement_mode/settlement_diff_* from migration 0074;
//     those columns are read-only history now -- ReturnDetailModal still
//     renders them for old rows, nothing writes them again.)
//
// Which received dates a restock goes to is decided in routes/returns.ts;
// this file owns the statements, so
// scripts/test-returns-replace-damaged-pure.cjs can drive the real logic
// against a real sqlite database.
import type { D1Compat } from './db'
import {
  allocateAcrossLots, planRemoveStockFromBatch, readFifoLotAvailabilityForCart, restoreBatchStockStatements, type StockWriteStatement,
} from './productBatches'
import { roundMoney4 } from './moneyPrecision'
import {
  DEFAULT_STOCK_CONDITION_TAG, parseStockConditionTag,
  TAGGED_DISPOSAL_MOVEMENT_TYPE, taggedReasonText,
  type StockConditionSource, type StockConditionTag,
} from './stockCondition'

export type ReturnStockAction = 'none' | 'restock' | 'damaged'

// Movement-ledger types for the product's information trail (11.13's "adds
// a damage entry in the product's information" is exactly these rows).
export const DAMAGE_IN_MOVEMENT = 'damage_in'
export const DAMAGE_REVERSAL_MOVEMENT = 'damage_reversal'
export const REPLACEMENT_OUT_MOVEMENT = 'replacement_out'

// The historical wire shape (return_to_stock boolean, default TRUE) keeps
// its exact meaning when stock_action is absent -- older clients mid-deploy
// and every existing test payload behave as before.
export function normalizeStockAction(input: { stock_action?: unknown; return_to_stock?: unknown }): ReturnStockAction {
  const explicit = String(input.stock_action ?? '').trim().toLowerCase()
  if (explicit === 'none' || explicit === 'restock' || explicit === 'damaged') return explicit
  return input.return_to_stock !== false ? 'restock' : 'none'
}

/** Returned units back on the shelf under a received date they were sold from. The supplier did not deliver them again, so what that date received stays as it is. */
export function backToReceivedDateStatements(input: { productId: number; branchId: number; batchId: number; quantity: number }): StockWriteStatement[] {
  const { productId, branchId, batchId, quantity } = input
  return [
    ...restoreBatchStockStatements(batchId, branchId, quantity),
    {
      sql: `INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (@productId, @branchId, @quantity)
        ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = branch_stock.quantity + excluded.quantity`,
      params: { productId, branchId, quantity },
    },
    { sql: 'UPDATE products SET stock_quantity = COALESCE(stock_quantity, 0) + @quantity, updated_at = CURRENT_TIMESTAMP WHERE id = @productId', params: { productId, quantity } },
  ]
}

export type SupplierReturnLinePlan = { takes: Array<{ batchId: number; quantity: number }>; unitCostUsd: number | null }

/**
 * The received dates a return to a supplier takes, line by line, and what those units cost: the dates that supplier delivered first (oldest first), then the
 * others in the till's order. A date without a recorded cost, and units under no date, cost what the request says. The supplier is matched as on the
 * supplier's own page (contacts.ts purchases): by id, or by name on a date that carries no id.
 */
export async function planSupplierReturnLines(db: D1Compat, supplier: { id: unknown; name: unknown }, lines: ReadonlyArray<{ productId: number; branchId: number; quantity: number; unitCostUsd: number | null }>): Promise<SupplierReturnLinePlan[]> {
  const dates = await readFifoLotAvailabilityForCart(db, lines)
  const ids = [...new Set([...dates.values()].flatMap((list) => list.map((lot) => lot.batchId)))]
  const received = new Map((ids.length ? await db.prepare('SELECT id,supplier_id,supplier_name,unit_cost_usd FROM product_batches WHERE id IN (SELECT value FROM json_each(?))')
    .all<{ id: number; supplier_id: number | null; supplier_name: string | null; unit_cost_usd: number | null }>([JSON.stringify(ids)]) : []).map((row) => [Number(row.id), row]))
  const supplierId = Number(supplier.id) || null
  const nameOf = (value: unknown) => String(value ?? '').trim().toLowerCase()
  const theirs = (batchId: number) => {
    const row = received.get(batchId)
    if (supplierId && row?.supplier_id != null) return Number(row.supplier_id) === supplierId
    return !!nameOf(supplier.name) && nameOf(row?.supplier_name) === nameOf(supplier.name)
  }
  for (const [key, list] of dates) dates.set(key, [...list.filter((lot) => theirs(lot.batchId)), ...list.filter((lot) => !theirs(lot.batchId))])
  return lines.map((line) => {
    const list = dates.get(`${line.productId}:${line.branchId}`) || []
    const { takes, uncovered } = allocateAcrossLots(list, line.quantity)
    for (const take of takes) list.find((lot) => lot.batchId === take.batchId)!.available -= take.quantity
    const parts = takes.map((take) => ({ quantity: take.quantity, cost: received.get(take.batchId)?.unit_cost_usd ?? line.unitCostUsd }))
    if (uncovered > 0) parts.push({ quantity: uncovered, cost: line.unitCostUsd })
    const cost = parts.some((part) => part.cost == null) ? null : parts.every((part) => part.cost === parts[0].cost) ? parts[0].cost
      : roundMoney4(parts.reduce((sum, part) => sum + part.quantity * Number(part.cost), 0) / line.quantity)
    return { takes: takes.map(({ batchId, quantity }) => ({ batchId, quantity })), unitCostUsd: cost ?? null }
  })
}

// Restock of a line that was SOLD from damaged stock (sale_items.damaged_lot_id) puts the units back into that same held
// lot (saleTransitions.ts soldDamagedLotStatements), never onto the shelf. The recorded line says so with stock_action
// 'restock' and return_to_stock 0. A line recorded before this rule carries return_to_stock 1: its units went onto the
// shelf, and that is where an edit or a cancel of that return takes them from.
export function wentBackToDamagedStock(row: { stock_action?: unknown; return_to_stock?: unknown }): boolean {
  return String(row.stock_action ?? '').trim().toLowerCase() === 'restock' && row.return_to_stock != null && Number(row.return_to_stock) === 0
}

// P4-3. Owner: "if restock as damaged etc... Don't we have the remove tag
// rule for returns. that should be consistent." A returned line marked
// 'damaged' now carries the SAME two-way choice the remove-stock flow's
// StockConditionTagRow offers: keep the units as a tagged, held row (the
// existing/default behavior -- untouched for old clients that never send
// either field below) or destroy them immediately as a booked loss. 'none'
// (no restock at all) is UNCHANGED by this -- the owner's ruling names the
// 'damaged' branch only.
export type DamagedDisposition = 'keep' | 'remove'

// Absent/blank means 'keep' -- the ONLY behavior a return's 'damaged' items
// have ever had, so an old client or test payload that never sends this
// field gets back exactly what it always got: a held, tagged row.
export function parseDamagedDisposition(value: unknown): { ok: true; disposition: DamagedDisposition } | { ok: false; error: string } {
  if (value == null || String(value).trim() === '') return { ok: true, disposition: 'keep' }
  const raw = String(value).trim().toLowerCase()
  if (raw === 'keep' || raw === 'remove') return { ok: true, disposition: raw }
  return { ok: false, error: `Unknown damaged disposition "${String(value)}". Use "keep" or "remove".` }
}

// The one place a return item's condition tag + disposition are decided,
// shared by POST / (create) and PATCH /:id (edit) so the two writers cannot
// drift on what counts as a valid tag or a valid disposition.
export function resolveDamagedReturnChoice(item: { condition_tag?: unknown; damaged_disposition?: unknown }):
  | { ok: true; tag: StockConditionTag; disposition: DamagedDisposition }
  | { ok: false; error: string } {
  const tagResult = parseStockConditionTag(item.condition_tag)
  if (!tagResult.ok) return { ok: false, error: tagResult.error }
  const dispositionResult = parseDamagedDisposition(item.damaged_disposition)
  if (!dispositionResult.ok) return { ok: false, error: dispositionResult.error }
  return { ok: true, tag: tagResult.tag ?? DEFAULT_STOCK_CONDITION_TAG, disposition: dispositionResult.disposition }
}

// What one returned line refunds. The ONLY authority is the price the
// ORIGINAL sale line charged -- not the product's current selling price, and
// not whatever the client posted. An old return without a sale (no new one is
// accepted) has no such authority: its edit posts the price, held to what the
// return recorded by raisesReturnWithoutSale.
//
// matchedBy says how the caller found the sale line (see matchRefundSaleLine):
//   'sale_item' -- the line named its sale_item_id: the recorded price, as is.
//   'product'   -- a line on a sale that omitted sale_item_id, matched by
//                  product_id: the posted price is honoured only up to the
//                  recorded price (a lower goodwill refund stays possible, a
//                  higher one is capped), and an omitted price is the recorded
//                  price.
export function resolveRefundUnitPrice(input: {
  saleLine?: { applied_price_usd?: number | null; applied_price_khr?: number | null } | null
  matchedBy?: 'sale_item' | 'product'
  postedUsd: number | null | undefined
  postedKhr: number | null | undefined
}): { unitUsd: number; unitKhr: number; fromSaleLine: boolean } {
  const line = input.saleLine
  if (line && (line.applied_price_usd != null || line.applied_price_khr != null)) {
    const recordedUsd = Number(line.applied_price_usd) || 0
    const recordedKhr = Number(line.applied_price_khr) || 0
    if (input.matchedBy === 'product') {
      const cap = (posted: number | null | undefined, recorded: number) => {
        if (posted == null || !Number.isFinite(Number(posted))) return recorded
        return Math.min(Math.max(0, Number(posted)), recorded)
      }
      return { unitUsd: cap(input.postedUsd, recordedUsd), unitKhr: cap(input.postedKhr, recordedKhr), fromSaleLine: true }
    }
    return { unitUsd: recordedUsd, unitKhr: recordedKhr, fromSaleLine: true }
  }
  return { unitUsd: Number(input.postedUsd) || 0, unitKhr: Number(input.postedKhr) || 0, fromSaleLine: false }
}

type ReturnMoneyLine = { product_id?: number | null; product_name?: string | null; quantity?: number | null; applied_price_usd?: number | null; applied_price_khr?: number | null }

/** Whether an edit asks for more of an item, a higher price or another item than the return recorded. Items without a product are known by their name. */
export function raisesReturnWithoutSale(recorded: readonly ReturnMoneyLine[], edited: readonly ReturnMoneyLine[]): boolean {
  const itemOf = (line: ReturnMoneyLine) => Number(line.product_id) > 0 ? `#${Number(line.product_id)}` : String(line.product_name ?? '').trim()
  const units = (lines: readonly ReturnMoneyLine[], item: string) => lines.filter((line) => itemOf(line) === item).reduce((sum, line) => sum + (Number(line.quantity) || 0), 0)
  return edited.some((line) => {
    const item = itemOf(line)
    const same = recorded.filter((candidate) => itemOf(candidate) === item)
    const highest = (price: 'applied_price_usd' | 'applied_price_khr') => Math.max(0, ...same.map((candidate) => Number(candidate[price]) || 0))
    return !same.length || units(edited, item) > units(recorded, item)
      || (Number(line.applied_price_usd) || 0) > highest('applied_price_usd') || (Number(line.applied_price_khr) || 0) > highest('applied_price_khr')
  })
}

export type RefundSaleLine = {
  id: number
  product_id: number | null
  applied_price_usd: number | null
  applied_price_khr: number | null
}

export class RefundSaleLineError extends Error {
  code: 'return_refund_price_ambiguous' | 'return_refund_sale_line_required'
  constructor(code: RefundSaleLineError['code'], message: string) {
    super(message)
    this.name = 'RefundSaleLineError'
    this.code = code
  }
}

// Which recorded line of the ORIGINAL sale prices a return line. Mirrors the
// quantity cap (assertReturnCreateCapacity): sale_item_id wins; without one
// the line is matched by product_id against the sale's own lines. A line with
// no sale_item_id whose product was sold on more than one line at DIFFERENT
// prices is refused -- the server does not guess which price was paid.
// Returns null only when nothing on the sale matches; callers decide whether
// that is allowed (the quantity guards already refuse an unsold product).
export function matchRefundSaleLine<L extends RefundSaleLine>(
  saleLines: L[],
  item: { sale_item_id?: number | null; product_id?: number | null },
): { line: L; matchedBy: 'sale_item' | 'product' } | null {
  const saleItemId = Number(item.sale_item_id) || 0
  if (saleItemId > 0) {
    const line = saleLines.find((candidate) => Number(candidate.id) === saleItemId)
    return line ? { line, matchedBy: 'sale_item' } : null
  }
  const productId = Number(item.product_id) || 0
  if (!(productId > 0)) return null
  const matches = saleLines.filter((candidate) => Number(candidate.product_id) === productId)
  if (!matches.length) return null
  const priceKey = (candidate: L) => `${candidate.applied_price_usd ?? ''}|${candidate.applied_price_khr ?? ''}`
  const firstKey = priceKey(matches[0])
  if (matches.some((candidate) => priceKey(candidate) !== firstKey)) {
    throw new RefundSaleLineError('return_refund_price_ambiguous',
      `Product #${productId} was sold on more than one line of this sale at different prices. Pick the exact sale line being returned.`)
  }
  return { line: matches[0], matchedBy: 'product' }
}

/** Units the return hands back from ONE recorded line of the sale, with the unit price that line was RECORDED at (null: none recorded). */
export type ReturnedSoldLine = { quantity: number; usd: number | null; khr: number | null }

// What a replacement of `productId` may lean on because the customer already paid it on the sale being returned: the units
// the return hands back of that product, each with the RECORDED unit price (sale_items.applied_price_*) of the sale line it
// comes from -- one entry per returned line, never pooled into a count and a single lowest price, because a sale can carry
// one product on several lines at different prices (a buy-2-get-1 line at $0 beside two at $5) and each returned unit was
// paid at its own line's price. Only the sale lines that the return's own lines resolve to AND that sold this very product
// count; they are read only from `saleLines`, the rows of the original sale. It is never the refund figure: a return line
// may post a lower price than the line charged (a goodwill refund stays possible, see resolveRefundUnitPrice), so a refund
// price of 0 would otherwise drag the floor to 0 and let a caller without the POS price grant record a free replacement.
// `null` per currency means that line recorded no figure, and its units are then floored at the catalog / promotion price.
// No original sale (a manual return, `saleLines` null) has no "sale being returned", so no lines at all: a sale_item_id posted
// without a sale_id names a line of some other sale and is not an authority. The units are counted whatever happens to the
// returned stock (restock, damaged, none): the customer gave those units back. A replacement of more units than these is not
// refused -- it is simply a purchase -- the units beyond them just do not get a sold price (lib/returnReplacementPrice.ts).
//
// A line the sales import wrote carries a dollar price and no riel price (applied_price_khr NULL). Its riel price is what
// the dollars were worth on that sale -- the dollar price at `exchangeRate` (the rate the sale booked), whole riel, rounded
// down so a till that rounds down is never refused -- not 0, which would switch the riel floor off for exactly those lines.
export function recordedSoldLinesForReplacement<L extends RefundSaleLine>(
  saleLines: readonly L[] | null | undefined,
  returnItems: ReadonlyArray<{ sale_item_id?: number | null; product_id?: number | null; quantity?: number | string | null }>,
  productId: number,
  exchangeRate: number,
): ReturnedSoldLine[] {
  const recorded = (value: unknown): number | null => value == null || !Number.isFinite(Number(value)) ? null : Number(value)
  return returnedLinesOfProduct(saleLines, returnItems, productId).flatMap(({ line, quantity }) => {
    if (!(Number.isFinite(quantity) && quantity > 0)) return []
    const usd = recorded(line.applied_price_usd)
    const khr = recorded(line.applied_price_khr) ?? (usd != null && Number(exchangeRate) > 0 ? Math.floor(usd * Number(exchangeRate) + 1e-6) : null)
    return [{ quantity, usd, khr }]
  })
}

// The recorded lines of `productId` on the sale that the return's own lines resolve to, each with the units returned against it.
function returnedLinesOfProduct<L extends RefundSaleLine>(
  saleLines: readonly L[] | null | undefined,
  returnItems: ReadonlyArray<{ sale_item_id?: number | null; product_id?: number | null; quantity?: number | string | null }>,
  productId: number,
): Array<{ line: L; quantity: number }> {
  const found: Array<{ line: L; quantity: number }> = []
  if (!saleLines?.length || !(productId > 0)) return found
  for (const item of returnItems) {
    let match: { line: L; matchedBy: 'sale_item' | 'product' } | null
    try {
      match = matchRefundSaleLine([...saleLines], item)
    } catch (error) {
      // Sold at different prices on several lines and the return did not pick one: the refund path already refuses it
      // (return_refund_price_ambiguous); with no way to tell which price was paid there is no sold price to lean on.
      if (error instanceof RefundSaleLineError) continue
      throw error
    }
    if (!match || Number(match.line.product_id) !== productId) continue
    found.push({ line: match.line, quantity: Number(item.quantity) })
  }
  return found
}

export type ReturnLotSplit = { batchId: number; quantity: number }

export class ReturnLotRequiredError extends Error {
  code = 'return_lot_required'
  constructor(productName: string, quantity: number) {
    super(`Pick the lot ${quantity} unit(s) of "${productName}" go back into. This product's stock is tracked by lot, and the original sale line does not say which one -- a return never lands on unspecified stock.`)
    this.name = 'ReturnLotRequiredError'
  }
}

// Which lot(s) a returned line restocks into, decided BEFORE any write.
//
// An explicit operator pick is authoritative for the WHOLE line -- the person
// looked at the shelf and said "these units belong in that lot", and letting
// it merge with a derived split would put units somewhere nobody chose. With
// no pick, the sale itself answers: the lots the line actually drew from
// (last drawn first, mirroring the cancel path), or the single lot recorded
// on the line.
//
// A lot-tracked product with neither a pick nor a sale-side answer is
// REFUSED, never silently bumped onto the unspecified branch_stock
// aggregate. A product that has never used lot tracking (`lotTracked` false)
// keeps the plain aggregate bump, which for it is the only truthful
// destination.
export function planReturnLot(input: {
  allocations: Array<{ batch_id: number; outstanding: number }>
  saleLineBatchId: number | null
  operatorBatchId: number | null
  quantity: number
  lotTracked: boolean
}): { splits: ReturnLotSplit[]; plainQuantity: number; requiresLotPick: boolean } {
  const quantity = Math.max(0, Number(input.quantity) || 0)
  if (input.operatorBatchId != null) {
    return { splits: [{ batchId: Number(input.operatorBatchId), quantity }], plainQuantity: 0, requiresLotPick: false }
  }
  const splits: ReturnLotSplit[] = []
  let remaining = quantity
  for (let index = input.allocations.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const alloc = input.allocations[index]
    const give = Math.min(Math.max(0, Number(alloc.outstanding) || 0), remaining)
    if (give <= 0) continue
    splits.push({ batchId: Number(alloc.batch_id), quantity: give })
    remaining -= give
  }
  if (remaining > 0 && input.saleLineBatchId != null) {
    splits.push({ batchId: Number(input.saleLineBatchId), quantity: remaining })
    remaining = 0
  }
  return {
    splits,
    plainQuantity: input.lotTracked ? 0 : remaining,
    requiresLotPick: remaining > 0 && input.lotTracked,
  }
}

/**
 * The received dates one returned line goes back to. Damaged units go into damaged stock, not onto the shelf, but keep the
 * date they were taken from as well, so that "Restore to sellable" and the next return find it; a line sold from one date
 * needs no record of that. `dates` is what the sold line still has out per date (saleTransitions.ts datesStillOut): the units
 * planned here are taken off it, because another line of the same request may return more of the same sold line.
 */
export function planReturnedDates(input: {
  action: ReturnStockAction
  dates: Array<{ batch_id: number; outstanding: number }>
  saleLineBatchId: number | null
  operatorBatchId: number | null
  quantity: number
}): ReturnType<typeof planReturnLot> {
  const { dates, action } = input
  if (action === 'none' || (action === 'damaged' && dates.length < 2)) return { splits: [], plainQuantity: 0, requiresLotPick: false }
  const plan = planReturnLot({
    allocations: dates, saleLineBatchId: input.saleLineBatchId, operatorBatchId: action === 'damaged' ? null : input.operatorBatchId,
    // Units without a date get a dated return-event lot of their own from the caller.
    quantity: input.quantity, lotTracked: false,
  })
  for (const split of plan.splits) {
    const date = dates.find((candidate) => Number(candidate.batch_id) === split.batchId)
    if (date) date.outstanding = Math.max(0, date.outstanding - split.quantity)
  }
  return plan
}

/** One held lot per received date for a damaged return (planReturnedDates), else the line's own date. */
export function damagedReturnParts(plan: { splits: ReturnLotSplit[]; plainQuantity: number }, lineBatchId: number | null, quantity: number): Array<{ batchId: number | null; quantity: number }> {
  if (!plan.splits.length) return [{ batchId: lineBatchId, quantity }]
  return plan.plainQuantity > 0 ? [...plan.splits, { batchId: null, quantity: plan.plainQuantity }] : plan.splits
}

export function createDamagedLotStatement(input: {
  productId: number
  productName: string | null
  branchId: number | null
  batchId: number | null
  returnIdSql: string
  quantity: number
  reason: string | null
  userId: number | string | null
  userName: string | null
  // P3-L6 (migration 0162). ONE insert shape for every writer of this table.
  // The returns callers below omit all three and keep the identity their rows
  // always had implicitly -- the same values 0162 backfilled history with --
  // so nothing about the returns flow changes. The stock-side writers
  // (lib/damagedLotActions.ts) always pass them explicitly.
  conditionTag?: StockConditionTag | null
  source?: StockConditionSource | null
  unitCostUsd?: number | null
}): StockWriteStatement {
  const quantity = Number(input.quantity)
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('Damaged quantity must be positive')
  return {
    sql: `INSERT INTO damaged_stock_lots (
      product_id, product_name, branch_id, batch_id, return_id, quantity,
      quantity_remaining, reason, created_by_user_id, created_by_user_name,
      condition_tag, source, unit_cost_usd
    ) VALUES (
      @product_id,@product_name,@branch_id,@batch_id,${input.returnIdSql},@quantity,
      @quantity,@reason,@user_id,@user_name,
      @condition_tag,@source,@unit_cost_usd
    )`,
    params: {
      product_id: input.productId,
      product_name: input.productName,
      branch_id: input.branchId,
      batch_id: input.batchId,
      quantity,
      reason: input.reason,
      user_id: input.userId,
      user_name: input.userName,
      condition_tag: input.conditionTag ?? DEFAULT_STOCK_CONDITION_TAG,
      source: input.source ?? 'return',
      unit_cost_usd: input.unitCostUsd ?? null,
    },
  }
}

export class ConsumedDamagedStockError extends Error {
  constructor(productName: string, consumed: number) {
    super(`${consumed} unit(s) of "${productName}" from this return's damaged stock ${consumed === 1 ? 'has' : 'have'} already been drawn (sold or written off) -- the return can no longer be edited. Record a separate adjustment instead.`)
    this.name = 'ConsumedDamagedStockError'
  }
}

// P4-3. ONE writer for a return line marked 'damaged', called by BOTH POST /
// (create) and PATCH /:id (edit) so the lot's condition_tag/source/
// unit_cost_usd are stamped identically everywhere instead of the edit path
// hand-rolling its own INSERT (which is what left those three columns NULL
// on every return-created lot before this).
//
// 'keep' (the default, and the ONLY behavior before this lane): a damage_in
// movement records the physical return, and createDamagedLotStatement opens
// a held row -- exactly damagedLotActions.ts's HOLD, minus the sellable-stock
// leg, because a return's damaged units never entered sellable stock to
// begin with (they came from the customer, not off the shelf). From here on
// the row is indistinguishable from a remove-stock-created tagged row: the
// SAME planDisposeTagged/planRestoreTagged and the SAME product-page Tagged
// Stock Rows surface own it (readTaggedLotGroups/readOpenTaggedLots read
// damaged_stock_lots without caring about `source`).
//
// 'remove' (new): the units are destroyed immediately -- damage_in still
// records the return, then the SAME row is opened and drained to zero in one
// batch, with a write_off booking the loss (removalLosses.ts counts
// 'write_off' at cost). Opening the row rather than skipping it is
// deliberate: reverseDamagedLots (return edit) finds it exactly like an
// already-disposed remove-stock row -- quantity_remaining(0) <
// quantity(original) -- and refuses the edit with the SAME
// ConsumedDamagedStockError a sold-from lot gets, rather than silently
// leaving an unreversed loss with nothing in `damaged_stock_lots` to key off.
// Cancelling the return takes the write-off back with it
// (returnBulkAction.ts writtenOffLotStatements), found by its reference_id.
export function planDamagedReturnLine(input: {
  productId: number
  productName: string | null
  branchId: number
  batchId: number | null
  /** SQL expression (with its own params bound by the caller) identifying
   *  the return row -- returnCreateIdSql()'s subquery for POST /, '@return_id'
   *  for PATCH /:id. */
  returnIdSql: string
  quantity: number
  reason: string | null
  userId: number | string | null
  userName: string | null
  tag: StockConditionTag
  disposition: DamagedDisposition
  unitCostUsd: number | null
  unitCostKhr: number | null
}): StockWriteStatement[] {
  const quantity = Number(input.quantity)
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('Damaged quantity must be positive')
  const statements: StockWriteStatement[] = [
    productStockGuardStatement([input.productId], 'active'),
    createDamagedLotStatement({
      productId: input.productId,
      productName: input.productName,
      branchId: input.branchId,
      batchId: input.batchId,
      returnIdSql: input.returnIdSql,
      quantity,
      reason: input.reason,
      userId: input.userId,
      userName: input.userName,
      conditionTag: input.tag,
      source: 'return',
      unitCostUsd: input.unitCostUsd,
    }),
    {
      sql: `INSERT INTO inventory_movements(product_id,product_name,branch_id,movement_type,quantity,unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr,reason,reference_id,user_id,user_name,batch_id)
            VALUES(@dmg_product_id,@dmg_product_name,@dmg_branch_id,'${DAMAGE_IN_MOVEMENT}',@dmg_quantity,@dmg_unit_cost_usd,@dmg_unit_cost_khr,ROUND(@dmg_unit_cost_usd*@dmg_quantity,4),ROUND(@dmg_unit_cost_khr*@dmg_quantity,4),@dmg_reason,${input.returnIdSql},@dmg_user_id,@dmg_user_name,@dmg_batch_id)`,
      params: {
        dmg_product_id: input.productId, dmg_product_name: input.productName, dmg_branch_id: input.branchId,
        dmg_quantity: quantity, dmg_unit_cost_usd: input.unitCostUsd, dmg_unit_cost_khr: input.unitCostKhr,
        dmg_reason: input.reason, dmg_user_id: input.userId, dmg_user_name: input.userName, dmg_batch_id: input.batchId,
      },
    },
  ]
  if (input.disposition === 'remove') {
    // The row this SAME call just opened, keyed the same way the create
    // path's own fallback-batch subquery pattern keys a just-inserted row:
    // by business identity within THIS batch/transaction, not a returned id.
    const lotRefSql = `(SELECT id FROM damaged_stock_lots WHERE return_id=${input.returnIdSql} AND product_id=@dsp_product_id AND branch_id=@dsp_branch_id ORDER BY id DESC LIMIT 1)`
    statements.push(
      {
        sql: `UPDATE damaged_stock_lots SET quantity_remaining = quantity_remaining - @dsp_quantity, updated_at = CURRENT_TIMESTAMP
              WHERE id = ${lotRefSql} AND quantity_remaining >= @dsp_quantity`,
        params: { dsp_product_id: input.productId, dsp_branch_id: input.branchId, dsp_quantity: quantity },
      },
      {
        // reference_id = the return (SAME as damage_in above), not a
        // damaged_lot: marker: routes/returns.ts's create-path postcondition
        // counts every return-tied movement by reference_id=<this return>,
        // and movementReference.ts never resolves a write_off's reference_id
        // to a receipt label regardless of its shape, so there is nothing to
        // gain from the marker here -- unlike damagedLotActions.ts's DISPOSE,
        // this write_off is not reachable from the generic Stock Change
        // ledger revert in the first place ('write_off' is not on
        // stockRevert.ts's REVERTIBLE_MOVEMENT_TYPES allowlist at all).
        sql: `INSERT INTO inventory_movements(product_id,product_name,branch_id,movement_type,quantity,unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr,reason,reference_id,user_id,user_name,batch_id)
              VALUES(@wo_product_id,@wo_product_name,@wo_branch_id,'${TAGGED_DISPOSAL_MOVEMENT_TYPE}',@wo_quantity,@wo_unit_cost_usd,@wo_unit_cost_khr,ROUND(@wo_unit_cost_usd*@wo_quantity,4),ROUND(@wo_unit_cost_khr*@wo_quantity,4),@wo_reason,${input.returnIdSql},@wo_user_id,@wo_user_name,@wo_batch_id)`,
        params: {
          wo_product_id: input.productId, wo_product_name: input.productName, wo_branch_id: input.branchId,
          wo_quantity: quantity, wo_unit_cost_usd: input.unitCostUsd, wo_unit_cost_khr: input.unitCostKhr,
          wo_reason: taggedReasonText(input.tag, input.reason), wo_user_id: input.userId, wo_user_name: input.userName, wo_batch_id: input.batchId,
        },
      },
    )
  }
  return statements
}

// Editing a return re-applies its stock from scratch (see PATCH /:id in
// routes/returns.ts), so its damaged lots must come back out first. A lot
// that POS already drew from cannot be silently un-damaged -- that stock
// left the building -- so consumption blocks the edit outright.
export async function reverseDamagedLots(
  db: D1Compat,
  returnId: number | string,
): Promise<Array<{ product_id: number; product_name: string | null; branch_id: number | null; batch_id: number | null; quantity: number; unit_cost_usd: number | null; reason: string | null; created_by_user_id: number | string | null; created_by_user_name: string | null }>> {
  const lots = await db.prepare(`
    SELECT id, product_id, product_name, branch_id, batch_id, quantity, quantity_remaining, unit_cost_usd, reason, created_by_user_id, created_by_user_name
    FROM damaged_stock_lots WHERE return_id = @return_id
  `).all<{ id: number; product_id: number; product_name: string | null; branch_id: number | null; batch_id: number | null; quantity: number; quantity_remaining: number; unit_cost_usd: number | null; reason: string | null; created_by_user_id: number | string | null; created_by_user_name: string | null }>({ return_id: returnId })
  if (!lots.length) return []
  for (const lot of lots) {
    if (Number(lot.quantity_remaining) < Number(lot.quantity)) {
      throw new ConsumedDamagedStockError(String(lot.product_name || `product #${lot.product_id}`), Number(lot.quantity) - Number(lot.quantity_remaining))
    }
  }
  await db.prepare('DELETE FROM damaged_stock_lots WHERE return_id = @return_id').run({ return_id: returnId })
  // batch_id = the original sale lot the damaged units belonged to (0084
  // reads it for the reversal movement's attribution). reason/created_by
  // ride along so a failed EDIT can re-create these rows faithfully -- the
  // validation above guarantees quantity_remaining === quantity, so a
  // re-creation loses nothing.
  return lots.map((lot) => ({ product_id: lot.product_id, product_name: lot.product_name, branch_id: lot.branch_id, batch_id: lot.batch_id ?? null, quantity: Number(lot.quantity), unit_cost_usd: lot.unit_cost_usd ?? null, reason: lot.reason ?? null, created_by_user_id: lot.created_by_user_id ?? null, created_by_user_name: lot.created_by_user_name ?? null }))
}

export function planReplacementStock(input: {
  productId: number
  productName: string
  branchId: number
  batchId: number | null
  quantity: number
  unitCostUsd: number | null
  unitCostKhr: number | null
  returnIdSql: string
  returnNumber: string | null
  userId: number | string | null
  userName: string | null
}): { statements: StockWriteStatement[]; usedBatch: boolean } {
  const quantity = Number(input.quantity)
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('Replacement quantity must be positive')
  const shared = {
    product_id: input.productId,
    product_name: input.productName,
    branch_id: input.branchId,
    quantity,
    unit_cost_usd: input.unitCostUsd,
    unit_cost_khr: input.unitCostKhr,
    reason: `Replacement for return ${input.returnNumber ? `#${input.returnNumber}` : 'being recorded'}`,
    user_id: input.userId,
    user_name: input.userName,
    batch_id: input.batchId,
  }
  const statements: StockWriteStatement[] = input.batchId != null
    ? [...planRemoveStockFromBatch({ batchId: input.batchId, productId: input.productId, branchId: input.branchId, quantity }).statements]
    : [
        {
          sql: `UPDATE branch_stock SET quantity=quantity-@quantity
                WHERE product_id=@product_id AND branch_id=@branch_id`,
          params: shared,
        },
        {
          sql: `UPDATE products SET stock_quantity=(
                  SELECT COALESCE(SUM(quantity),0) FROM branch_stock WHERE product_id=@product_id
                ), updated_at=CURRENT_TIMESTAMP WHERE id=@product_id`,
          params: shared,
        },
      ]
  statements.push({
    sql: `INSERT INTO inventory_movements (
      product_id,product_name,branch_id,movement_type,quantity,unit_cost_usd,
      unit_cost_khr,total_cost_usd,total_cost_khr,reason,reference_id,user_id,user_name,batch_id
    ) VALUES (
      @product_id,@product_name,@branch_id,'${REPLACEMENT_OUT_MOVEMENT}',-@quantity,
      @unit_cost_usd,@unit_cost_khr,ROUND(@unit_cost_usd*@quantity,4),ROUND(@unit_cost_khr*@quantity,4),@reason,${input.returnIdSql},@user_id,@user_name,@batch_id
    )`,
    params: shared,
  })
  return { statements, usedBatch: input.batchId != null }
}

export const DAMAGE_OUT_MOVEMENT = 'damage_out'

// Open damaged lots for one product (optionally one branch) -- the product
// detail's damage entries (D3) and, next part, POS's damage source option.
// Never exposes cost: unit_cost_usd on a held lot is for cost-viewers only.
export async function listOpenDamagedLots(db: D1Compat, input: {
  productId: number
  branchId?: number | null
}): Promise<Array<{ id: number; branch_id: number | null; batch_id: number | null; return_id: number | null; quantity_remaining: number; reason: string | null; created_at: string | null; condition_tag: string | null }>> {
  const branchClause = input.branchId != null ? 'AND branch_id = @branch_id' : ''
  // P3-L6: condition_tag rides along so the POS damage picker can name the
  // condition it is offering ("expired", "opened") instead of calling every
  // held lot "damaged". unit_cost_usd (0162) deliberately does NOT: this
  // reader is behind the POS-readable gate, which must not hand a cashier
  // cost figures -- see routes/batches.ts GET /damaged-lots.
  return await db.prepare(`
    SELECT id, branch_id, batch_id, return_id, quantity_remaining, reason, created_at, condition_tag
    FROM damaged_stock_lots
    WHERE product_id = @product_id AND quantity_remaining > 0 ${branchClause}
    ORDER BY created_at ASC, id ASC
  `).all({ product_id: input.productId, branch_id: input.branchId ?? null })
}
