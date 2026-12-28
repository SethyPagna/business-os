// The action/delta kernel for the unified "Add / Sale / Reconciliation"
// import (progress.md item 2.1). One import mode, two OPTIONS, one column
// set: name, barcode, shop, warehouse, date, action, selling_price,
// wholesale_price, cost_price, batch. The whole point is that the SYSTEM decides
// create / add / sale from the numbers and the date -- "no guessing and
// comparing stock current with import" -- and the `action` column only
// disambiguates a same-day mix or names a specific POS sale.
//
// This file is deliberately PURE and DB-free: it takes a row's per-branch
// numbers plus the current per-branch stock and returns a concrete plan or
// a flagged conflict. Product/branch matching (which existing row a
// name/barcode resolves to) is a separate, DB-bound step, exactly as
// datedStockCountRoute.ts splits its DB lookups from its computation -- so
// this correctness-critical logic can be tested in isolation against every
// edge the spec names.
//
// The two OPTIONS the user described:
//
//   DIRECT  -- the shop/warehouse numbers ARE the change to apply, and the
//              `action` column says add vs sale. "shop add 2, warehouse
//              nothing" => shop=2, warehouse=0, action=add => add 2 at shop.
//              "sale 2 in warehouse" => shop=0, warehouse=2, action=sale =>
//              sell 2 from warehouse. No comparison with current stock.
//
//   RECONCILE -- the shop/warehouse numbers are the TOTAL count as of the
//              date, and the system computes the delta against current
//              stock: import > current => add the difference; import <
//              current => lower the stock by the difference. Count, Set and
//              Remove never make a sale (owner, 27 Dec 2026): only a row on
//              which a person wrote "sale" is one (howAFallIsWritten). The
//              `action` column, when present, must AGREE with the computed
//              direction, otherwise the row is flagged for review (a same-day
//              add-then-sale can net to a count that hides one of the two --
//              the action column is how a human says which really happened).
//
// Sale grouping, the user's own rule:
//   action = 'sale'    -> ONE aggregated daily sale: every 'sale' row on
//                         the same date is written together or not at all, on
//                         receipts of at most 8 lines (applyUnifiedStockSale).
//   action = 'sale1'/'sale2'/... -> a SPECIFIC POS sale that day: all rows
//                         sharing 'saleN' + date are one receipt, so several
//                         real sales in a day stay separate.
// This is why no per-sale template is needed: the ordinal on the action
// column carries the grouping.

/** A single row's per-branch numbers, already resolved to real branch ids. */
export interface StockActionRow {
  rowNumber: number
  /** Import number for each branch this row touches, keyed by real branch id. */
  branchValues: Array<{ branchId: number; value: number }>
  /** ISO date (YYYY-MM-DD) the change happened / the count is as of. */
  date: string
  /** The raw action-column text; '' means "let the system infer". */
  action: string
  costPriceUsd?: number | null
  sellingPriceUsd?: number | null
  wholesalePriceUsd?: number | null
  batchLabel?: string | null
  /** True when name+barcode matched no existing product. */
  isNewProduct?: boolean
}

export type StockActionMode = 'direct' | 'reconcile'

/** What one branch's stock should do for this row. */
export interface BranchStockAction {
  branchId: number
  /** lower: a stock correction downward, as "Set exact count" writes it; no receipt and no revenue. */
  direction: 'add' | 'sale' | 'lower' | 'none'
  quantity: number
  /** The count itself, when this is the sheet's only count of the product here: what sold since is then not taken off again. */
  target?: number
}

export interface StockActionPlan {
  rowNumber: number
  /**
   * create -- new product, seed its initial stock (an add that also
   *           inserts the product row).
   * add    -- receive stock into one or more branches (a batch/receipt);
   *           a counted row may lower another branch in the same step.
   * sale   -- deduct stock as a recorded sale.
   * lower  -- a counted row whose branches only go down.
   * noop   -- the numbers describe no change (reconcile with zero delta).
   */
  kind: 'create' | 'add' | 'sale' | 'lower' | 'noop'
  /**
   * For a sale: the receipt this row belongs to. Rows sharing a saleGroupKey
   * are one sale. `${date}` for a plain daily 'sale'; `${date}#${n}` for
   * 'saleN'. Null for non-sales.
   */
  saleGroupKey: string | null
  branchActions: BranchStockAction[]
  /** An earlier row of the same day states another count for this product and branch. */
  contradicts?: { rowNumber: number; branchId: number }
  /** A count of a past day that is smaller than what went out after it. */
  soldSince?: { branchId: number; counted: number; out: number }
  /** The rows whose counts this one was measured against: when one of them is not written, this one must not be either. */
  follows?: number[]
  /** Branches of this row that are done: this import wrote them before, or wrote a later count there. */
  settled?: number[]
  /**
   * Human-readable reasons this row cannot be applied unattended. A
   * non-empty list means the review screen must show the row and the whole
   * import is gated behind an explicit "Confirm Action" before it can run
   * (per the user: multiple batches + multiple cost prices, or a sale that
   * would go negative, get flagged rather than guessed).
   */
  conflicts: string[]
}

/** True when applying the plan adds or deducts stock at some branch (a noop, or only zero quantities, does not). */
export function stockActionPlanChangesStock(plan: StockActionPlan | null | undefined): boolean {
  return !!plan && plan.kind !== 'noop' && plan.branchActions.some((action) => action.direction !== 'none' && action.quantity > 0)
}

const SALE_ACTION_RE = /^sale\s*(\d+)?$/i
const ADD_ACTION_RE = /^(add|receive|stock|purchase|in)$/i
const CREATE_ACTION_RE = /^(create|new)$/i

export interface ParsedStockAction {
  kind: 'add' | 'sale' | 'create' | 'auto'
  /** For 'saleN', the N; null for a plain daily 'sale' or a non-sale. */
  saleOrdinal: number | null
}

/**
 * Reads the free-text action column. Blank (or 'auto') defers to the mode's
 * own inference. Unknown text is treated as 'auto' too, NOT silently
 * dropped -- an unrecognised action still produces a plan (inferred) and,
 * where the mode cannot infer safely, a conflict, so a typo can never make
 * a row vanish.
 */
export function parseStockAction(raw: unknown): ParsedStockAction {
  const text = String(raw ?? '').trim()
  if (!text) return { kind: 'auto', saleOrdinal: null }
  if (CREATE_ACTION_RE.test(text)) return { kind: 'create', saleOrdinal: null }
  if (ADD_ACTION_RE.test(text)) return { kind: 'add', saleOrdinal: null }
  const saleMatch = text.match(SALE_ACTION_RE)
  if (saleMatch) {
    const ordinal = saleMatch[1] ? Number(saleMatch[1]) : null
    return { kind: 'sale', saleOrdinal: ordinal && ordinal > 0 ? ordinal : null }
  }
  return { kind: 'auto', saleOrdinal: null }
}

/** False for a word that is none of the sheet's actions. A sheet of changes cannot infer what it means; a counted one does not need to. */
export function isKnownStockAction(raw: unknown): boolean {
  const text = String(raw ?? '').trim()
  return !text || /^auto$/i.test(text) || parseStockAction(text).kind !== 'auto'
}

/** What a count below the stock is: a sale only when the person wrote "sale" on the row, else a correction. The one place that decides it. */
function howAFallIsWritten(parsed: ParsedStockAction): 'sale' | 'lower' {
  return parsed.kind === 'sale' ? 'sale' : 'lower'
}

/** The receipt key for a sale row: daily, or per-POS-sale when numbered. */
export function saleGroupKeyFor(date: string, saleOrdinal: number | null): string {
  return saleOrdinal ? `${date}#${saleOrdinal}` : date
}

function roundQty(value: number): number {
  // Stock is tracked to whole/decimal units elsewhere; keep 3dp to avoid
  // float dust turning a real 0 delta into a spurious add/sale.
  return Math.round((Number(value) || 0) * 1000) / 1000
}

/**
 * The core: turn one row + the branch's current stock into a plan.
 *
 * DIRECT mode: `value` is the magnitude of the change; the action column
 * gives the direction (add unless it says sale). A create row is an add
 * that also inserts the product.
 *
 * RECONCILE mode: `value` is the target total; the delta against current
 * stock gives both magnitude and direction. If the action column disagrees
 * with the computed direction, the row is flagged rather than guessed.
 */
export function resolveRowStockAction(
  row: StockActionRow,
  currentByBranch: Map<number, number>,
  mode: StockActionMode,
): StockActionPlan {
  const parsed = parseStockAction(row.action)
  const conflicts: string[] = []

  // A brand-new product can only be a create/add -- there is nothing to
  // sell yet. An explicit 'sale' on an unmatched row is a real mistake, so
  // it is flagged, not silently turned into a create.
  const isCreate = parsed.kind === 'create' || (row.isNewProduct === true && parsed.kind !== 'sale')
  if (row.isNewProduct && parsed.kind === 'sale') {
    conflicts.push('Row is a sale but its name/barcode matches no existing product — nothing to sell.')
  }

  const branchActions: BranchStockAction[] = []
  let sawSale = false
  let sawAdd = false
  let sawLower = false

  for (const entry of row.branchValues) {
    const value = roundQty(entry.value)
    const current = roundQty(currentByBranch.get(entry.branchId) ?? 0)

    if (mode === 'direct') {
      // The number is the change magnitude; 0 means this branch is untouched.
      if (value === 0) { branchActions.push({ branchId: entry.branchId, direction: 'none', quantity: 0 }); continue }
      if (parsed.kind === 'sale') {
        sawSale = true
        if (value > current) {
          conflicts.push(`Sale of ${value} at branch ${entry.branchId} exceeds current stock ${current}.`)
        }
        branchActions.push({ branchId: entry.branchId, direction: 'sale', quantity: value })
      } else {
        // add, create, or auto -> a stock addition
        sawAdd = true
        branchActions.push({ branchId: entry.branchId, direction: 'add', quantity: value })
      }
      continue
    }

    // reconcile: value is the target total; the delta decides.
    const delta = roundQty(value - current)
    if (delta === 0) { branchActions.push({ branchId: entry.branchId, direction: 'none', quantity: 0 }); continue }
    const direction = delta > 0 ? 'add' as const : howAFallIsWritten(parsed)
    if (direction === 'add') sawAdd = true
    else if (direction === 'sale') sawSale = true
    else sawLower = true
    // Action column, when explicit, must agree with the computed direction. A row
    // that rises at one branch and falls at the other agrees with "add" in part.
    if (parsed.kind === 'add' && direction === 'lower' && row.branchValues.every((other) => roundQty(other.value) <= roundQty(currentByBranch.get(other.branchId) ?? 0))) {
      conflicts.push(`Action says add, but the count dropped from ${current} to ${value} at branch ${entry.branchId}.`)
    }
    if (parsed.kind === 'sale' && direction === 'add') {
      conflicts.push(`Action says sale, but the count rose from ${current} to ${value} at branch ${entry.branchId}.`)
    }
    branchActions.push({ branchId: entry.branchId, direction, quantity: Math.abs(delta) })
  }

  // A single row that both adds and sells across its branches is only
  // legitimate under an explicit action; otherwise it is the ambiguous
  // same-day case the action column exists to resolve.
  let kind: StockActionPlan['kind']
  if (isCreate) {
    kind = 'create'
  } else if (sawSale && !sawAdd) {
    kind = 'sale'
  } else if (sawAdd && !sawSale) {
    kind = 'add'
  } else if (!sawAdd && !sawSale) {
    kind = sawLower ? 'lower' : 'noop'
  } else {
    // mixed add+sale in one row
    if (parsed.kind === 'sale') kind = 'sale'
    else if (parsed.kind === 'add') kind = 'add'
    else {
      kind = 'add'
      conflicts.push('Row both adds and sells stock across branches on the same date — set the action column (add / sale) to say which.')
    }
  }

  const saleGroupKey = kind === 'sale' ? saleGroupKeyFor(row.date, parsed.saleOrdinal) : null
  return { rowNumber: row.rowNumber, kind, saleGroupKey, branchActions, conflicts }
}

/**
 * Cross-row check the per-row resolver cannot do: the same product
 * (name+barcode) appearing on several rows with DIFFERENT cost prices AND
 * more than one batch is genuinely ambiguous for a sale — which lot, at
 * which cost, is being drawn down? Per the user this is flagged with a
 * reason and held behind the Confirm Action gate, not resolved by a guess.
 *
 * Pricing that only differs in SELLING / WHOLESALE price is NOT a conflict: those
 * both resolve to the selling price for a sale, so they never force a
 * choice. Only cost + batch multiplicity does. A recorded cost of 0 is a cost (free goods at $0 against stock at $5
 * is two costs); only a blank, unknown cost (null) is left out.
 *
 * `identityKey` groups the rows (typically `${nameKey}|${barcode}`). Returns
 * one reason per conflicting group, keyed by every row number in it, so the
 * review screen can mark each affected row.
 */
export function detectCostBatchConflicts(
  rows: Array<{ rowNumber: number; identityKey: string; costPriceUsd?: number | null; batchLabel?: string | null }>,
): Map<number, string> {
  const byIdentity = new Map<string, typeof rows>()
  for (const row of rows) {
    const list = byIdentity.get(row.identityKey)
    if (list) list.push(row)
    else byIdentity.set(row.identityKey, [row])
  }

  const reasonByRow = new Map<number, string>()
  for (const [, group] of byIdentity) {
    if (group.length < 2) continue
    const distinctCosts = new Set(
      group
        .map((r) => (r.costPriceUsd == null ? null : roundQty(r.costPriceUsd)))
        .filter((v) => v != null),
    )
    const distinctBatches = new Set(
      group.map((r) => String(r.batchLabel ?? '').trim()).filter((v) => v !== ''),
    )
    if (distinctCosts.size > 1 && distinctBatches.size > 1) {
      const reason = COST_BATCH_CONFLICT_MESSAGE
      for (const r of group) reasonByRow.set(r.rowNumber, reason)
    }
  }
  return reasonByRow
}

export const COST_BATCH_CONFLICT_MESSAGE = 'Same product has multiple batches at different cost prices — choose which lot each sale draws from before importing.'

export interface StockActionResolution {
  plans: StockActionPlan[]
  /** True when ANY plan carries a conflict — the review screen must gate the import behind Confirm Action. */
  needsReview: boolean
}

/**
 * Resolve a whole sheet: every row gets a plan, cross-row cost/batch
 * conflicts are merged into the affected rows' conflict lists, and
 * `needsReview` says whether the Confirm Action gate is required.
 *
 * Every input row produces exactly one plan — nothing is dropped, matching
 * the "no products hidden/forgotten/lost" rule the dated-count decisions
 * layer already enforces.
 */
export function resolveStockActions(
  rows: StockActionRow[],
  currentStock: Array<{ branchId: number; productKey: string; quantity: number }>,
  mode: StockActionMode,
  identityKeyOf: (row: StockActionRow) => string,
  // A row that will not be written (an unreadable cell, a refusal): the rows after it meet the stock as it was.
  willBeWritten: (row: StockActionRow, plan: StockActionPlan) => boolean = () => true,
  /** What an earlier run already wrote of this row at this branch. The stock that is there now holds it. */
  isWritten: (row: StockActionRow, branchId: number) => boolean = () => false,
  // A count of a past day: what came in (+) and went out (-) after that day, which the count does not hold. Null: counted today.
  movedSince: (row: StockActionRow, branchId: number) => number | null = () => null,
): StockActionResolution {
  // current stock keyed per (productKey, branchId)
  const currentByProductBranch = new Map<string, Map<number, number>>()
  for (const entry of currentStock) {
    const branchMap = currentByProductBranch.get(entry.productKey) ?? new Map<number, number>()
    branchMap.set(entry.branchId, entry.quantity)
    currentByProductBranch.set(entry.productKey, branchMap)
  }

  // Counts follow each other: a row is judged against what the rows before it leave, in the order of their dates, so a
  // product counted twice is not lowered or raised twice.
  const counted = new Map<string, { row: StockActionRow; value: number; written: boolean; fall?: BranchStockAction }>()
  const planOf = new Map<StockActionRow, StockActionPlan>()
  const inOrder = mode === 'reconcile' ? rows.map((row, index) => ({ row, index })).sort((a, b) => a.row.date.localeCompare(b.row.date) || a.index - b.index).map(({ row }) => row) : rows
  // A count that comes before one that is written already says nothing about the stock of now.
  const lastWritten = new Map<string, number>()
  if (mode === 'reconcile') {
    inOrder.forEach((row, index) => { for (const entry of row.branchValues) if (isWritten(row, entry.branchId)) lastWritten.set(`${identityKeyOf(row)}|${entry.branchId}`, index) })
  }
  for (const [index, row] of inOrder.entries()) {
    const key = identityKeyOf(row)
    const branchMap = currentByProductBranch.get(key) ?? new Map<number, number>()
    currentByProductBranch.set(key, branchMap)
    const figures = row.branchValues.map((entry) => {
      const settled = isWritten(row, entry.branchId) || index <= (lastWritten.get(`${key}|${entry.branchId}`) ?? -1)
      const moved = settled || mode !== 'reconcile' ? null : movedSince(row, entry.branchId)
      return { ...entry, settled, moved, counted: entry.value, value: moved == null ? entry.value : roundQty(entry.value + moved) }
    })
    const open = figures.filter((entry) => !entry.settled)
    const plan = resolveRowStockAction({ ...row, branchValues: open.map(({ branchId, value }) => ({ branchId, value })) }, branchMap, mode)
    if (open.length < figures.length) plan.settled = figures.filter((entry) => entry.settled).map((entry) => entry.branchId)
    if (plan.settled && !open.length) Object.assign(plan, { kind: 'noop', saleGroupKey: null, conflicts: [] })
    planOf.set(row, plan)
    if (mode !== 'reconcile') continue
    const short = open.find((entry) => entry.value < 0)
    if (short) plan.soldSince = { branchId: short.branchId, counted: short.counted, out: roundQty(-short.moved!) }
    // Two different counts of one day cannot both be true. Typed sales may follow each other.
    const other = parseStockAction(row.action).kind === 'sale' ? undefined : row.branchValues.map((entry) => ({ entry, earlier: counted.get(`${key}|${entry.branchId}`) }))
      .find(({ entry, earlier }) => earlier && earlier.row.date === row.date && earlier.value !== entry.value)
    if (other) plan.contradicts = { rowNumber: other.earlier!.row.rowNumber, branchId: other.entry.branchId }
    if (plan.contradicts || plan.soldSince || !willBeWritten(row, plan)) continue
    const follows = new Set<number>()
    for (const entry of figures) {
      const at = `${key}|${entry.branchId}`
      if (entry.settled) { counted.set(at, { row, value: entry.value, written: true }); continue }
      const fall = plan.branchActions.find((action) => action.branchId === entry.branchId && action.direction === 'lower')
      const last = counted.get(at)
      const earlier = last?.written ? undefined : last
      if (earlier) { delete earlier.fall?.target; follows.add(earlier.row.rowNumber) }
      // Only a count of today is the figure to end at; of a past day the difference is written, whatever is sold meanwhile.
      else if (fall && entry.moved == null) fall.target = entry.value
      branchMap.set(entry.branchId, entry.value)
      counted.set(at, { row, value: entry.counted, written: false, fall: earlier ? undefined : fall })
    }
    if (follows.size) plan.follows = [...follows]
  }
  const plans = rows.map((row) => planOf.get(row)!)

  const conflictRows = detectCostBatchConflicts(
    rows.map((row) => ({
      rowNumber: row.rowNumber,
      identityKey: identityKeyOf(row),
      costPriceUsd: row.costPriceUsd,
      batchLabel: row.batchLabel,
    })),
  )
  for (const plan of plans) {
    const reason = conflictRows.get(plan.rowNumber)
    if (reason && !plan.conflicts.includes(reason)) plan.conflicts.push(reason)
  }

  return { plans, needsReview: plans.some((plan) => plan.conflicts.length > 0) }
}
