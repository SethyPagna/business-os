import { productStockGuardStatement } from './productStockGuard'
// The sale lifecycle transition kernel (Part 383 R3) -- one place that
// decides, for ANY old->new sale_status pair, exactly how much stock moves
// and which transitions are even legal. routes/sales.ts's PATCH /:id/status
// consumes this; the pure test drives it against a real in-memory schema.
//
// The single invariant everything hangs off:
//
//   held(status) = how many units of a line are PHYSICALLY OUT of stock
//                  while the sale sits in that status
//     completed / awaiting_payment / awaiting_delivery / partial_return /
//     returned:
//         quantity - alreadyReturned   (the returns flow restocks returned
//                                       units the moment each return is
//                                       recorded, whatever the label says)
//     cancelled:  0
//
// S4-3/S4-4: awaiting_payment joined the holding group. An unpaid order has
// still taken the goods off the shelf -- they are promised to that buyer and
// cannot be sold to anyone else -- so `cancelled` is now the only live
// status that holds nothing. WHICH statuses hold is stated once, in
// salesStatus.ts's STOCK_DEDUCTED_STATUSES; the early return below is only
// for the statuses that hold NOTHING. The two are one rule with two gates,
// and scripts/test-sale-stock-holding-parity-pure.cjs drives every status
// through both so a future edit cannot move one and forget the other.
//
// and every transition moves exactly held(new) - held(old), per line, on
// branch stock, the product total, AND the line's batch. That closes the
// holes the old boolean was/willBeDeducted logic had:
//   - partial_return -> cancelled restored NOTHING (the un-returned units
//     vanished from stock records silently);
//   - completed -> awaiting_payment restored the FULL quantity even when
//     part of it had already come back through a return (double-add);
//   - any transition that re-deducted (cancelled -> completed) skipped the
//     line's batch, leaving lot totals permanently high.
//
// Cancellation is a corrective ACTION, not just a label: stock comes back
// as new 'return' movements ("add stock back, not undo" -- the original
// sale's movements stay untouched), the reason is recorded, and a lost fee
// (e.g. a delivery fee the shop already paid and the buyer refused to
// cover) can be written to the fees ledger. Un-cancelling goes back ONLY
// to the status the sale was in when cancelled.

import { RETURN_STATUSES, STOCK_DEDUCTED_STATUSES } from './salesStatus'
import { decrementBatchStockStrictStatement, restoreBatchStockStatements } from './productBatches'

export const CANCEL_REASONS = ['mistake', 'buyer_refused', 'other'] as const
export type CancelReason = (typeof CANCEL_REASONS)[number]

export function normalizeCancelReason(value: unknown): CancelReason | null {
  const normalized = String(value ?? '').trim().toLowerCase()
  return (CANCEL_REASONS as readonly string[]).includes(normalized) ? (normalized as CancelReason) : null
}

export function cancelReasonLabel(reason: CancelReason): string {
  if (reason === 'mistake') return 'Mistake'
  if (reason === 'buyer_refused') return "Buyer didn't buy"
  return 'Other'
}

export function heldQuantity(status: string, quantity: number, returnedQuantity: number): number {
  const normalized = status || 'completed'
  // Only the statuses that hold NOTHING belong here. Anything that holds is
  // decided by STOCK_DEDUCTED_STATUSES below -- never by a second list.
  if (normalized === 'cancelled') return 0
  if (STOCK_DEDUCTED_STATUSES.has(normalized) || RETURN_STATUSES.has(normalized)) {
    return Math.max(0, (Number(quantity) || 0) - Math.max(0, Number(returnedQuantity) || 0))
  }
  return 0
}

// Z0: which lot(s) this line drew from, with per-unit release tracking
// (migration 0078). quantity = units attributed to the lot;
// released_quantity = how many of those are currently back in stock.
// Rows are fetched in draw order (id ASC); restores walk them in REVERSE
// (last-drawn units come back first), re-deducts walk them FORWARD.
export type SaleItemAllocation = {
  id: number
  batch_id: number
  quantity: number
  released_quantity: number
  /** Units standing returns brought back to this date (returnedToDateSql). */
  returned_quantity?: number
}

/** Units standing returns brought back to the received date of sale_item_batch_allocations `alias`. A return from before dates were recorded per unit names its one date on the line. */
export function returnedToDateSql(alias: string, except = ''): string {
  return `COALESCE((SELECT SUM(COALESCE(rd.quantity,ri.quantity)) FROM return_items ri JOIN returns r ON r.id=ri.return_id AND COALESCE(r.status,'completed')<>'cancelled'
      LEFT JOIN return_item_batch_allocations rd ON rd.return_item_id=ri.id
      WHERE ri.sale_item_id=${alias}.sale_item_id AND COALESCE(rd.batch_id,ri.batch_id)=${alias}.batch_id${except}),0)`
}

/**
 * What each received date of one sold line still has out, in the order drawn. Every reader that puts units back asks this, so
 * the dates get back what they gave whatever the number of returns. Units that came back without a date (not restocked, or
 * returned before dates were recorded) come off the last-drawn dates: together the dates never have more out than `unitsOut`.
 */
export function stillOutPerDate(dates: ReadonlyArray<Pick<SaleItemAllocation, 'batch_id' | 'quantity' | 'released_quantity' | 'returned_quantity'>>, unitsOut: number): number[] {
  const round = (value: number) => Math.round(value * 1e9) / 1e9
  const out = dates.map((date) => Math.max(0, round((Number(date.quantity) || 0) - (Number(date.released_quantity) || 0))))
  const takeOff = (units: number, batchId?: number): void => {
    for (let index = dates.length - 1; index >= 0 && units > 0; index -= 1) {
      if (batchId !== undefined && Number(dates[index].batch_id) !== batchId) continue
      const taken = Math.min(out[index], units)
      out[index] = round(out[index] - taken)
      units = round(units - taken)
    }
  }
  const returned = new Map(dates.map((date) => [Number(date.batch_id), Number(date.returned_quantity) || 0]))
  for (const [batchId, units] of returned) takeOff(units, batchId)
  takeOff(round(out.reduce((sum, units) => sum + units, 0) - Math.max(0, Number(unitsOut) || 0)))
  return out
}

/** One received date of a sold line as a return reads it (soldDateColumnsSql). */
export type SoldDateRow = { sale_item_id: number; batch_id: number; quantity: number; released_quantity: number; returned_quantity: number; units_out: number }

/** The columns of a SoldDateRow over sale_item_batch_allocations `alias`. `except` leaves returns out, over return_items `ri`. */
export function soldDateColumnsSql(alias: string, except = ''): string {
  return `${alias}.sale_item_id,${alias}.batch_id,${alias}.quantity,${alias}.released_quantity,${returnedToDateSql(alias, except)} AS returned_quantity,
    COALESCE((SELECT si.quantity-${importedReturnedQuantitySql('si')} FROM sale_items si WHERE si.id=${alias}.sale_item_id),0)
      -COALESCE((SELECT SUM(ri.quantity) FROM return_items ri JOIN returns r ON r.id=ri.return_id AND COALESCE(r.status,'completed')<>'cancelled'
        WHERE ri.sale_item_id=${alias}.sale_item_id${except}),0) AS units_out`
}

/** Per sale line, in the order drawn, what each date still has out. A date a cancel already emptied is left out. */
export function datesStillOut(rows: readonly SoldDateRow[]): Map<number, Array<{ batch_id: number; outstanding: number }>> {
  const lines = new Map<number, SoldDateRow[]>()
  for (const row of rows) {
    if (!((Number(row.quantity) || 0) - (Number(row.released_quantity) || 0) > 0)) continue
    lines.set(Number(row.sale_item_id), [...(lines.get(Number(row.sale_item_id)) ?? []), row])
  }
  return new Map([...lines].map(([lineId, dates]) => {
    const out = stillOutPerDate(dates, dates[0].units_out)
    return [lineId, dates.map((date, index) => ({ batch_id: Number(date.batch_id), outstanding: out[index] }))]
  }))
}

export type TransitionItem = {
  id: number
  product_id: number | null
  product_name: string | null
  quantity: number
  cost_price_usd: number | null
  cost_price_khr: number | null
  branch_id: number | null
  batch_id: number | null
  // Absent/empty = fall back to the single-lot batch_id behavior (old
  // sales whose allocation insert failed, or callers that did not fetch).
  allocations?: SaleItemAllocation[]
  // Set only when the line was recorded at a branch that has since been retired and its stock effect was
  // redirected to the active successor (branch_id above is then the successor). The movement rows this
  // transition writes name the branch the stock really moved at and the label the sale was made under.
  effect?: { branchName: string | null; addressedName: string | null }
}

// Returns recorded against a sale reference either a specific sale_item
// (sale_item_id) or just the product (older/product-matched rows). The
// item-level ones map directly; the product-level remainder is allocated
// greedily across that product's lines, capped at each line's own
// quantity -- same two-branch shape assertReturnableItems in
// routes/returns.ts validates with, so the two can't disagree about how
// much of a sale "already came back".
export function allocateReturnedQuantities(
  items: TransitionItem[],
  itemLevelReturned: Map<number, number>,
  productLevelReturned: Map<number, number>,
): Map<number, number> {
  const result = new Map<number, number>()
  const productRemaining = new Map<number, number>()
  for (const [productId, quantity] of productLevelReturned) {
    productRemaining.set(productId, Math.max(0, Number(quantity) || 0))
  }
  for (const item of items) {
    const direct = Math.max(0, Number(itemLevelReturned.get(item.id)) || 0)
    let returned = Math.min(item.quantity, direct)
    const productId = Number(item.product_id) || 0
    if (productId && (productRemaining.get(productId) || 0) > 0) {
      const capacity = Math.max(0, item.quantity - returned)
      const take = Math.min(capacity, productRemaining.get(productId) || 0)
      returned += take
      productRemaining.set(productId, (productRemaining.get(productId) || 0) - take)
    }
    result.set(item.id, returned)
  }
  return result
}

// RET-B F4 / LH-2b (5 Oct 2026): returns that arrived WITH an imported sale.
//
// A sales-import row in a return status (partial_return / returned) carries
// the CSV's returned quantity on sale_items.returned_quantity (migration
// 0059), and lib/salesImportCommit.ts restocks exactly that quantity when it
// commits -- but it writes no returns / return_items rows. No other writer
// sets the column: the returns flow records its own rows instead. So every
// "how much of this line already came back" read must add the column to the
// return_items it sums, or the units count as still out with the sale:
//
//   held()            cancel would restock them again, un-cancel take them
//                     again (routes/sales.ts PATCH /:id/status and
//                     lib/saleBulkStatus.ts);
//   return capacity   a new return could restock them a second time
//                     (routes/returns.ts, lib/customerReturnEntitlement.ts --
//                     lane RET-A wires those through importedReturnLines()).
//
// Every imported sale is also stock_skipped (salesImportCommit.ts, migration
// 0235), so its transitions move nothing; held() still counts the column so
// the arithmetic is right for an import the backfill cannot link to its job.

export type ImportedReturnLine = { id: number; product_id?: number | null; returned_quantity?: unknown }

export function importedReturnedQuantity(line: { returned_quantity?: unknown } | null | undefined): number {
  const value = Number(line?.returned_quantity)
  return Number.isFinite(value) && value > 0 ? value : 0
}

// Adds each line's imported returned quantity to the item-level map that
// allocateReturnedQuantities() reads. Mutates and returns the map.
export function addImportedReturnedQuantities(
  itemLevelReturned: Map<number, number>,
  lines: ImportedReturnLine[],
): Map<number, number> {
  for (const line of lines) {
    const quantity = importedReturnedQuantity(line)
    if (!quantity) continue
    const id = Number(line.id)
    itemLevelReturned.set(id, (itemLevelReturned.get(id) || 0) + quantity)
  }
  return itemLevelReturned
}

// The same quantities in the committed-return-line shape that
// assertReturnCreateCapacity() (lib/returnCreateAction.ts) consumes, so a
// capacity check counts them exactly like a recorded return of that line.
export function importedReturnLines(lines: ImportedReturnLine[]): Array<{ sale_item_id: number; product_id: number | null; quantity: number }> {
  return lines.flatMap((line) => {
    const quantity = importedReturnedQuantity(line)
    return quantity ? [{ sale_item_id: Number(line.id), product_id: line.product_id == null ? null : Number(line.product_id), quantity }] : []
  })
}

// SQL twin for in-batch capacity guards: add to a SUM over return_items for
// the sale line aliased `alias`.
export function importedReturnedQuantitySql(alias: string): string {
  return `MAX(COALESCE(${alias}.returned_quantity, 0), 0)`
}

export type TransitionGuardResult = { ok: true } | { ok: false; error: string }

// Which old->new pairs this route may perform at all. partial_return and
// returned belong to the returns flow (routes/returns.ts sets them from
// real return records); letting PATCH flip a sale into one of them
// manually would claim stock came back with no return record behind it.
// Out of 'cancelled' the only road is back to where the sale was when it
// was cancelled -- the stock math for any other target would be a guess.
// A sale with a return tag (returnTagged, or a retired return label as
// oldStatus) may otherwise only be paid: Not Paid -> a paid status moves its
// payment state, never the tag (owner, 20 Oct 2026).
export function guardSaleStatusTransition(
  oldStatus: string,
  newStatus: string,
  statusBeforeCancel: string | null,
  returnTagged = false,
): TransitionGuardResult {
  if (oldStatus === newStatus) return { ok: true }
  // Un-cancel first: its one allowed target may itself BE a return status
  // (a sale cancelled while partial_return goes back to partial_return --
  // its return records still exist and the held() math accounts for them),
  // so this must run before the manual-return-status block below.
  if (oldStatus === 'cancelled') {
    const allowed = statusBeforeCancel || 'completed'
    if (newStatus !== allowed) {
      return { ok: false, error: `A cancelled sale can only be un-cancelled back to its previous status (${allowed}).` }
    }
    return { ok: true }
  }
  if (RETURN_STATUSES.has(newStatus)) {
    return { ok: false, error: 'Return statuses are set by recording an actual return (Returns page), not by switching the status by hand.' }
  }
  if ((returnTagged || RETURN_STATUSES.has(oldStatus)) && newStatus !== 'cancelled') {
    if (oldStatus === 'awaiting_payment') return { ok: true }
    return { ok: false, error: 'This sale has recorded returns -- its status is managed by the returns flow. Only cancellation is allowed from here.' }
  }
  return { ok: true }
}

export type StockStatement = { sql: string; params: Record<string, unknown> }

export type SaleStockTransitionPlan = {
  statements: StockStatement[]
  // Positive deltas (stock that must be TAKEN) aggregated per
  // product+branch, for the route's pre-flight availability read. The
  // CHECK(quantity >= 0) constraints remain the real race guard.
  deductions: Array<{ product_id: number; branch_id: number; quantity: number }>
  restoredUnits: number
  deductedUnits: number
  // S4-2: units this transition WOULD have moved but deliberately did not,
  // because the caller passed skipStock (a marked sale).
  // Non-zero only in that mode; it is what the audit trail records so a
  // skipped sale is never mistaken for a lost deduction.
  skippedUnits: number
}

// The sale's own note while its status changes. Only words a person typed may replace it: an empty box is not an
// instruction, and the page's Undo and Redo send a fixed text that was never a note.
const STATUS_UNDO_TEXT = 'Undo sale status update'
const STATUS_REDO_TEXT = 'Redo sale status update'
export const STATUS_NOTE_BYTES = 8000

export function typedStatusNote(notes: unknown): string | undefined {
  const text = String(notes ?? '')
  return !text.trim() || text === STATUS_UNDO_TEXT || text === STATUS_REDO_TEXT ? undefined : text
}

export function isStatusUndo(notes: unknown): boolean {
  return notes === STATUS_UNDO_TEXT
}

type NoteState = { state: 'known_none' } | { state: 'known_value'; value: string } | { state: 'unknown' }

/** The note as the sale's history keeps it. One too long to keep is said to be unknown, never cut short. */
export function statusNoteState(note: unknown, limit = STATUS_NOTE_BYTES): NoteState {
  const text = String(note ?? '')
  if (!text.trim()) return { state: 'known_none' }
  return new TextEncoder().encode(text).byteLength > limit ? { state: 'unknown' } : { state: 'known_value', value: text }
}

/** What an Undo puts back: the note the last status change replaced, while the note is still the one it wrote. undefined: leave the note alone. */
export function noteReplacedByLastStatusChange(changesJson: string | null | undefined, currentNote: unknown): string | null | undefined {
  const changes = JSON.parse(changesJson || '[]') as Array<{ field: string; before: NoteState; after: NoteState }>
  const change = changes.find((entry) => entry.field === 'notes')
  if (!change || change.before.state === 'unknown' || JSON.stringify(change.after) !== JSON.stringify(statusNoteState(currentNote))) return undefined
  return change.before.state === 'known_value' ? change.before.value : null
}

// A line sold from damaged stock (sale_items.damaged_lot_id) took its units from that held lot, never from the
// shelf, so whatever gives them back or takes more -- a status change, an edit, a return -- moves the SAME lot and
// leaves branch stock and received dates alone. Every such writer uses these statements.
export type SoldDamagedLotMove = {
  lotId: number
  productId: number
  productName: string | null
  branchId: number | null
  /** Above zero: back into the lot. Below zero: out of it. */
  quantity: number
  reason: string
  /** The sale's id, or the SQL that finds the return this batch is writing (its parameters in `referenceParams`). */
  reference: number | string | { sql: string; params: Record<string, unknown> }
  userId: number | string | null
  userName: string | null
  /** Out of the lot because a return is taken back, not because units were sold. */
  reversesReturn?: boolean
  effect?: { branchName: string | null; addressedName: string | null }
}

export const DAMAGED_STOCK_SHORT = { error: 'Not enough units are left in this damaged stock. Nothing was changed.', code: 'damaged_stock_short' } as const
export const DAMAGED_STOCK_NO_ROOM = { error: 'These units can no longer go back into their damaged stock. Record a return and choose Damaged.', code: 'damaged_stock_no_room' } as const

/** Refuses the whole batch when the lot cannot give, or can no longer take, the units. */
export function soldDamagedLotGuard(move: Pick<SoldDamagedLotMove, 'lotId' | 'productId' | 'branchId' | 'quantity'>): StockStatement {
  const refusal = move.quantity < 0 ? DAMAGED_STOCK_SHORT : DAMAGED_STOCK_NO_ROOM
  return {
    sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM damaged_stock_lots WHERE id=@lot AND product_id=@product AND branch_id IS @branch
      AND quantity_remaining+@q BETWEEN 0 AND quantity) THEN 1 ELSE json_extract('[]','$[${refusal.code}]') END`,
    params: { lot: move.lotId, product: move.productId, branch: move.branchId, q: move.quantity },
  }
}

export function soldDamagedLotRefusal(error: unknown): typeof DAMAGED_STOCK_SHORT | typeof DAMAGED_STOCK_NO_ROOM | null {
  const message = error instanceof Error ? `${error.message} ${error.cause instanceof Error ? error.cause.message : ''}` : String(error)
  return [DAMAGED_STOCK_SHORT, DAMAGED_STOCK_NO_ROOM].find((refusal) => message.includes(refusal.code)) ?? null
}

export function soldDamagedLotStatements(move: SoldDamagedLotMove): StockStatement[] {
  const back = move.quantity > 0
  const reference = typeof move.reference === 'object' ? move.reference : { sql: '@reference_id', params: { reference_id: move.reference } }
  return [
    ...(back ? [productStockGuardStatement([Number(move.productId)], 'active')] : []),
    soldDamagedLotGuard(move),
    {
      sql: `UPDATE damaged_stock_lots SET quantity_remaining=quantity_remaining+@q, updated_at=datetime('now') WHERE id=@lot`,
      params: { lot: move.lotId, q: move.quantity },
    },
    {
      // The units move at the held lot's own cost (NULL = unknown); a literal 0 would record "free".
      sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id${move.effect ? ', branch_name, addressed_branch_name' : ''}, movement_type, quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, reference_id, user_id, user_name)
            VALUES (@product_id, @product_name, @branch_id${move.effect ? ', @branch_name, @addressed_branch_name' : ''}, '${back ? 'damage_in' : move.reversesReturn ? 'damage_reversal' : 'damage_out'}', @quantity,
              (SELECT unit_cost_usd FROM damaged_stock_lots WHERE id = @lot), NULL,
              (SELECT ROUND(unit_cost_usd * ABS(@quantity), 4) FROM damaged_stock_lots WHERE id = @lot), NULL,
              @reason, ${reference.sql}, @user_id, @user_name)`,
      params: {
        ...reference.params,
        product_id: move.productId,
        product_name: move.productName,
        branch_id: move.branchId,
        ...(move.effect ? { branch_name: move.effect.branchName, addressed_branch_name: move.effect.addressedName } : {}),
        quantity: move.quantity,
        lot: move.lotId,
        reason: move.reason,
        user_id: move.userId,
        user_name: move.userName,
      },
    },
  ]
}

// The mark sales.stock_skipped: this sale's units were never taken by the app
// (sales from the old system, whose stock was already counted). A marked sale
// must never move stock in either direction.
//
// Only the sales import and migrations set it. A person cannot: ticked on a
// sale that did take units, a later cancel gave none back.
export const SKIP_STOCK_RETIRED = { error: 'Stock cannot be left out of a status change. Nothing was changed.', code: 'sale_skip_stock_retired' } as const

export function skipStockRefused(requested: boolean, storedMark: unknown): boolean {
  return requested && Number(storedMark) !== 1
}

// WHAT skipStock DOES. The transition still happens in every other respect
// (status, payment fields, cancellation record, audit, notifications); the
// stock ledger is simply not touched -- no branch_stock, no
// products.stock_quantity, no branch_batch_stock, no allocation release,
// and above all NO inventory_movements row. Zero statements, not
// compensating ones: an inventory_movements row asserts that units
// physically moved, and none did.
//
// WHY IT MUST BE STICKY (the routes re-read sales.stock_skipped on every later
// transition; nothing clears it). held() is a state
// machine over the sale's status, and it assumes the system itself put the
// units out. Once a sale reaches `completed` without the system deducting
// anything, held(completed) is a lie for that sale: a later cancel would
// compute delta = 0 - qty and ADD units that were never taken -- inventing
// stock, the exact failure this feature exists to stop. So a stock-skipped
// sale is permanently outside the stock ledger and every subsequent
// transition of it moves zero. Real returns against it still restock
// normally: routes/returns.ts works from the return record (goods actually
// came back over the counter), not from held().
export function planSaleStockTransition(input: {
  saleId: number | string
  oldStatus: string
  newStatus: string
  items: TransitionItem[]
  returnedByItem: Map<number, number>
  reason: string
  userId: number | string | null
  userName: string | null
  // The sale carries the stock_skipped mark (set by the import or a migration).
  skipStock?: boolean
}): SaleStockTransitionPlan {
  const statements: StockStatement[] = []
  const deductionMap = new Map<string, { product_id: number; branch_id: number; quantity: number }>()
  let restoredUnits = 0
  let deductedUnits = 0
  let skippedUnits = 0
  const skipStock = input.skipStock === true

  for (const item of input.items) {
    if (!item.product_id || !item.branch_id) continue
    const returned = Math.max(0, Number(input.returnedByItem.get(item.id)) || 0)
    const before = heldQuantity(input.oldStatus, item.quantity, returned)
    const after = heldQuantity(input.newStatus, item.quantity, returned)
    const delta = after - before
    if (delta === 0) continue

    if (skipStock) {
      // Count what was NOT moved, emit nothing at all, and leave
      // restoredUnits/deductedUnits at zero so the audit trail cannot
      // read as if stock had moved.
      skippedUnits += Math.abs(delta)
      continue
    }

    if (delta > 0) {
      // Taking stock (un-cancel back into a holding status). Since S4-3
      // awaiting_payment -> completed moves NOTHING: both hold, so the
      // delta is 0 and the units left the shelf when the order was taken.
      deductedUnits += delta
      const key = `${item.product_id}:${item.branch_id}`
      const existing = deductionMap.get(key)
      if (existing) existing.quantity += delta
      else deductionMap.set(key, { product_id: item.product_id, branch_id: item.branch_id, quantity: delta })
      // Plain subtraction on purpose: branch_stock's CHECK(quantity >= 0)
      // (migration 0058) turns a concurrent shortage into an atomic abort
      // instead of a silent clamp -- same strictness as POST / checkout.
      statements.push({
        sql: `INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (@product_id, @branch_id, 0)
              ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = branch_stock.quantity - @quantity`,
        params: { product_id: item.product_id, branch_id: item.branch_id, quantity: delta },
      })
      statements.push({
        sql: `UPDATE products SET stock_quantity = MAX(0, stock_quantity - @quantity), updated_at = CURRENT_TIMESTAMP WHERE id = @product_id`,
        params: { product_id: item.product_id, quantity: delta },
      })
      // 0084: which lots this item's movement row actually touched -- the
      // row stamps a batch_id only when ONE lot covered the whole delta.
      const touchedLots: Array<{ batchId: number; quantity: number }> = []
      const deductAllocations = item.allocations || []
      if (deductAllocations.length) {
        // Z0: re-take the units from the SAME lots the sale drew from,
        // forward (FIFO) order, each capped at what that lot has released.
        // Strict decrements, like a sale: a lot that cannot cover its share
        // aborts the whole transition (batch CHECK, migration 0058).
        let remaining = delta
        for (const alloc of deductAllocations) {
          if (remaining <= 0) break
          const take = Math.min(Math.max(0, Number(alloc.released_quantity) || 0), remaining)
          if (take <= 0) continue
          statements.push(decrementBatchStockStrictStatement(alloc.batch_id, item.branch_id, take))
          touchedLots.push({ batchId: alloc.batch_id, quantity: take })
          statements.push({
            sql: `UPDATE sale_item_batch_allocations
                  SET released_quantity = released_quantity - @take,
                      released_at = CASE WHEN released_quantity - @take <= 0 THEN NULL ELSE released_at END
                  WHERE id = @id`,
            params: { take, id: alloc.id },
          })
          remaining -= take
        }
      } else if (item.batch_id) {
        // Strict, like a sale: a lot that cannot cover the re-deduct
        // aborts the whole transition (batch CHECK, migration 0058).
        statements.push(decrementBatchStockStrictStatement(item.batch_id, item.branch_id, delta))
        touchedLots.push({ batchId: item.batch_id, quantity: delta })
        statements.push({
          sql: `UPDATE sale_item_batch_allocations SET released_at = NULL, released_quantity = 0
                WHERE sale_item_id = @sale_item_id AND batch_id = @batch_id`,
          params: { sale_item_id: item.id, batch_id: item.batch_id },
        })
      }
      statements.push({
        sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id${item.effect ? ', branch_name, addressed_branch_name' : ''}, movement_type, quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, reference_id, user_id, user_name, batch_id)
              VALUES (@product_id, @product_name, @branch_id${item.effect ? ', @branch_name, @addressed_branch_name' : ''}, 'sale', @quantity, @unit_cost_usd, @unit_cost_khr, ROUND(@unit_cost_usd * ABS(@quantity), 4), ROUND(@unit_cost_khr * ABS(@quantity), 4), @reason, @reference_id, @user_id, @user_name, @batch_id)`,
        params: {
          product_id: item.product_id,
          product_name: item.product_name,
          branch_id: item.branch_id,
          ...(item.effect ? { branch_name: item.effect.branchName, addressed_branch_name: item.effect.addressedName } : {}),
          quantity: -delta,
          // 0084: attributable only when one lot covered the whole delta.
          batch_id: touchedLots.length === 1 && touchedLots[0].quantity === delta ? touchedLots[0].batchId : null,
          unit_cost_usd: item.cost_price_usd ?? null,
          unit_cost_khr: item.cost_price_khr ?? null,
          reason: input.reason,
          reference_id: input.saleId,
          user_id: input.userId,
          user_name: input.userName,
        },
      })
    } else {
      // Giving stock back. Since S4-3 that means cancellation (the only
      // status holding nothing) -- completed -> awaiting_payment no longer
      // restores, because an unpaid order still holds its units.
      const restore = -delta
      statements.unshift(productStockGuardStatement([Number(item.product_id)], 'active'))
      restoredUnits += restore
      statements.push({
        sql: `INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (@product_id, @branch_id, @quantity)
              ON CONFLICT(product_id, branch_id) DO UPDATE SET quantity = branch_stock.quantity + @quantity`,
        params: { product_id: item.product_id, branch_id: item.branch_id, quantity: restore },
      })
      statements.push({
        sql: `UPDATE products SET stock_quantity = stock_quantity + @quantity, updated_at = CURRENT_TIMESTAMP WHERE id = @product_id`,
        params: { product_id: item.product_id, quantity: restore },
      })
      // 0084: same single-lot attribution rule as the deduct branch above.
      const restoredLots: Array<{ batchId: number; quantity: number }> = []
      const restoreAllocations = item.allocations || []
      if (restoreAllocations.length) {
        // Z0: put the units back into the SAME lots the sale drew from --
        // reverse order (last-drawn units return first), each capped at what
        // that date still has out, so units a recorded return already
        // brought back are never re-added.
        const stillOut = stillOutPerDate(restoreAllocations, restore)
        let remaining = restore
        for (let index = restoreAllocations.length - 1; index >= 0 && remaining > 0; index -= 1) {
          const alloc = restoreAllocations[index]
          const give = Math.min(stillOut[index], remaining)
          if (give <= 0) continue
          statements.push(...restoreBatchStockStatements(alloc.batch_id, item.branch_id, give))
          restoredLots.push({ batchId: alloc.batch_id, quantity: give })
          statements.push({
            sql: `UPDATE sale_item_batch_allocations
                  SET released_quantity = released_quantity + @give,
                      released_at = CASE WHEN released_quantity + @give >= quantity THEN datetime('now') ELSE released_at END
                  WHERE id = @id`,
            params: { give, id: alloc.id },
          })
          remaining -= give
        }
      } else if (item.batch_id) {
        statements.push(...restoreBatchStockStatements(item.batch_id, item.branch_id, restore))
        restoredLots.push({ batchId: item.batch_id, quantity: restore })
        statements.push({
          sql: `UPDATE sale_item_batch_allocations SET released_at = datetime('now'), released_quantity = quantity
                WHERE sale_item_id = @sale_item_id AND batch_id = @batch_id AND released_at IS NULL`,
          params: { sale_item_id: item.id, batch_id: item.batch_id },
        })
      }
      // ADDED-BACK stock, visibly: a new 'return' movement whose reason
      // carries the cancellation ("add stock back with a note, never undo
      // the original movements").
      statements.push({
        sql: `INSERT INTO inventory_movements (product_id, product_name, branch_id${item.effect ? ', branch_name, addressed_branch_name' : ''}, movement_type, quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr, reason, reference_id, user_id, user_name, batch_id)
              VALUES (@product_id, @product_name, @branch_id${item.effect ? ', @branch_name, @addressed_branch_name' : ''}, 'return', @quantity, @unit_cost_usd, @unit_cost_khr, ROUND(@unit_cost_usd * ABS(@quantity), 4), ROUND(@unit_cost_khr * ABS(@quantity), 4), @reason, @reference_id, @user_id, @user_name, @batch_id)`,
        params: {
          product_id: item.product_id,
          product_name: item.product_name,
          branch_id: item.branch_id,
          ...(item.effect ? { branch_name: item.effect.branchName, addressed_branch_name: item.effect.addressedName } : {}),
          quantity: restore,
          // 0084: attributable only when one lot received the whole restore.
          batch_id: restoredLots.length === 1 && restoredLots[0].quantity === restore ? restoredLots[0].batchId : null,
          unit_cost_usd: item.cost_price_usd ?? null,
          unit_cost_khr: item.cost_price_khr ?? null,
          reason: input.reason,
          reference_id: input.saleId,
          user_id: input.userId,
          user_name: input.userName,
        },
      })
    }
  }

  return { statements, deductions: [...deductionMap.values()], restoredUnits, deductedUnits, skippedUnits }
}
