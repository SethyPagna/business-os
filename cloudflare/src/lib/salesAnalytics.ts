// Single source of truth for how "revenue", "COGS", and "profit" are
// defined and computed from sales/sale_items, shared by the Dashboard
// analytics endpoint (routes/compat.ts) and the Sales export/stats
// endpoints (routes/sales.ts). Both previously computed these numbers
// independently and disagreed with each other -- see progress.md for the
// specific bugs this replaces.
//
// Ground truth, read from routes/sales.ts's create-sale handler:
//   sales.subtotal_usd        = SUM of line totals (already net of each
//                                item's own product/manual discount)
//   sales.discount_usd        = cashier-entered whole-sale ("store") discount
//   sales.membership_discount_usd = points-redemption discount
//   sales.tax_usd              = tax charged on the sale
//   sales.total_usd            = subtotal - discount - membership_discount + tax
//                                 + customer-paid delivery_fee_usd
//   sales.delivery_fee_usd     = delivery fee, only meaningful when
//                                 is_delivery=1; delivery_fee_paid_by is
//                                 'customer' (the customer is charged) or
//                                 'store' (the store waives that charge). The
//                                 courier payout is recorded separately in
//                                 delivery_actual_cost_usd.
//   sale_items.cost_price_usd * quantity = COGS for that line
//
// Definitions used everywhere below (canonical revenue = NET SALES, user
// directive Sep 1 2026 -- see the "Canonical revenue" block further down):
//   gross_sales_usd   = SUM(subtotal_usd) over recognized sales. Despite the
//                       historical field name, subtotal is already net of
//                       item-level product/manual discounts; invoice-level
//                       store and membership discounts remain separate.
//   discount_usd      = store_discount_usd + membership_discount_usd
//   revenue_usd        = SUM over RECOGNIZED sales (every sale that is not
//                         cancelled -- see recognizedExpr) of (subtotal -
//                         store discount - membership discount), minus
//                         customer refunds -- "Net sales", excluding tax and
//                         delivery
//   pending_revenue_usd = the same net basis restricted to the awaiting_payment
//                         (unpaid credit) cohort. It is a SUBSET of
//                         revenue_usd, reported so the unpaid part is visible
//                         -- never a complement, and never added to revenue.
//   revenue_without_not_paid_usd = revenue_usd less WHOLE Not Paid sales
//                         (owner, 20 Oct 2026); revenue_usd minus it is
//                         pending_revenue_usd exactly
//   not_paid_owed_usd  = what Not Paid sales still owe after deposits and
//                         the debt their returns lowered (owner, 21 Oct 2026)
//   collected_total_usd = money actually taken (paid sales' payable, Not
//                         Paid sales' deposits) minus cash refunds
//   returned_cost_usd  = SUM(return_items.cost_price_usd * quantity) for lines
//                         that went back on the SELLABLE shelf (stock_action
//                         'restock'), on non-cancelled customer returns
//   cost_usd           = SUM(sale_items.cost_price_usd * quantity) over recognized
//                         sales, MINUS returned_cost_usd -- goods that came back
//                         are not cost of goods SOLD
//   delivery_net_usd   = recognized customer-paid fees - recognized courier cost
//                         actually recorded on the sale
//   profit_usd         = revenue_usd - cost_usd + delivery_net_usd
//
// ---- Two corrections made Sep 4 2026, both of them double-counted minuses ---
//
// (a) profit used to read `- store_delivery_usd`: the fee the shop WAIVED,
//     subtracted as though it were cash paid out. It is not. The shop never
//     collected it, so it is already absent from every income figure here;
//     subtracting it again charges the giveaway twice. Meanwhile the fee the
//     shop DID collect never entered profit at all, and neither did the courier
//     money actually paid out -- migration 0068 left that out on purpose and
//     said folding it in "is its own explicit decision later". This is that
//     decision. Delivery now contributes exactly what it is worth: collected
//     minus paid out, once.
//
//     What is NOT folded in, deliberately: the standalone courier payments in
//     `fees` (fee_type='delivery'). There are 2,540 of them and they are
//     denominated in RIEL (51,127,200 KHR against $3.50), they carry no
//     sale_id, and their calendar filter is fee_date rather than the sale's
//     created_at. Folding them into a USD profit would require inventing an
//     exchange rate that no other fee surface applies -- every one of them
//     reports USD and KHR side by side and converts nothing -- and a rate that
//     moves would silently restate historical profit. They are reported
//     separately by getDeliveryContactTotals, which keeps them apart for the
//     same reason. That is the honest scope: what can be attributed per sale
//     and in one currency is in profit; what cannot is visible beside it.
//
// (b) a refund used to come off revenue at its full charged line price, but
//     revenue is NET of the sale's store and membership discounts and a line
//     price is not. Returning one line of a discounted sale therefore subtracted
//     that line's share of the discount a second time. netRefundExpr scales the
//     refund onto the same net basis revenue is measured on.
//
//     And the cost of goods that came BACK is no longer cost of goods SOLD.
//     Only a 'restock' line qualifies: 'damaged' units are held in
//     damaged_stock_lots with no sale value, and 'none' means the customer kept
//     them -- in both cases the cost was really incurred and stays in cost_usd.
//
// ---- THE ONE SCOPING RULE (Sep 6 2026, owner ask N6) -----------------------
//
// Every money figure produced by this file obeys the same four clauses, and
// any surface that shows a period revenue/profit number must be measured
// against them rather than inventing a fifth:
//
//   1. A figure inside a window is scoped by the SALE's business day (UTC+7).
//      A refund and the cost it puts back on the shelf reverse the sale they
//      belong to, in THAT sale's bucket -- never in the return's own bucket.
//      (CUSTOMER_REFUND_JOIN carries no date filter of its own; the snapshot
//      kernel reads a return through its sale.) A count of returns PROCESSED in a window is a
//      legitimate but different question -- an ACTIVITY figure, scoped by the
//      return's date -- and it may never be subtracted from a figure measured
//      by this rule. Doing so subtracts the same refunds twice, on two
//      different populations, which is how a period revenue goes negative.
//   2. A cancelled sale contributes 0 on BOTH sides: no revenue, no COGS, and
//      no refund reversal. `cancelled_tx_count` reports how many there were.
//   3. Supplier-scope returns never touch customer revenue or customer COGS.
//   4. The awaiting_payment cohort is INSIDE revenue, COGS, profit and delivery
//      (recognizedExpr is `<> 'cancelled'`, lineage commit fd7c49ba) and is
//      ADDITIONALLY reported as pending_*. The pending block is a subset, not a
//      complement; nothing may add the two together.
//
// NON-NEGATIVITY (owner rule N6: a period revenue or profit figure that is
// negative is a scoping defect, never something to clamp at display). Two
// per-sale invariants make a negative period revenue unreachable by
// construction rather than mopped up afterwards:
//
//   * netSaleExpr floors ONE sale's net value at 0. A sale whose recorded
//     discounts exceed its own subtotal is a broken row, not negative income.
//   * netRefundExpr caps ONE sale's refund at that same net value. A refund
//     apportioned onto a sale can never exceed what the sale recognised, so
//     `net - netRefund >= 0` for every row and therefore for every SUM of rows.
//
// Neither is a display clamp and neither hides money: refund_paid_out_usd
// still reports the cash that actually left the till on the charged basis, and
// refund_excess_usd reports exactly how much of it the sale could not absorb
// (the zero-subtotal imported receipts are the live example). A window whose
// refund_excess_usd is non-zero has a DATA defect to repair, and says so.
//
// Profit is NOT floored: a period that genuinely sold below cost made a loss,
// and hiding it would be the same lie in the other direction. What is removed
// is the scoping paths that manufactured one -- returned_cost_shortfall_usd
// reports the reversal the COGS floor could not absorb, which is the missing
// cost snapshot the floor used to swallow silently.
import { getDb } from './db'
import { prefetchTableColumns, tableColumnSet } from './schemaProbe'
import type { Env } from '../index'
import {
  localRangeClockError,
  isLocalRangeClock,
  localDateExpr,
  localDateRangeClause,
  localDateAtOrAfter,
  localDateAtOrBefore,
  localTimeRangeClause,
  localHourExpr,
} from './businessDateWindow'
import {
  REPORT_MONEY_MAX_ROWS,
  REPORT_MONEY_PAGE_SIZE,
  ReportExactDecimal,
  ReportMoneyPrecisionError,
  type ReportMoneyPrecisionMode,
} from './reportMoneyPrecision'
import {
  parseCustomerReturnRefundSnapshot,
  prorateCustomerReturnMoney4,
  type CustomerReturnRefundSnapshotV1,
} from './customerReturnEntitlement'
import { validateRefundMoneySnapshot } from './refundMoneyPrecision'
import { validateSaleMoneySnapshot } from './saleMoneyPrecision'
import { paymentCoversSaleTotal } from './saleStatusResolution'
import {
  EMPTY_REMOVAL_LOSS,
  REMOVAL_LOSS_FROM,
  REMOVAL_LOSS_SELECT,
  removalLossMovementWhere,
  removalLossTotals,
  removalLossesByBucket,
  removalLossesByDayAndBranch,
  summarizeRemovalLosses,
  type RemovalLossDay,
  type RemovalLossGroupFigures,
  type RemovalLossRow,
  type RemovalLossSummary,
} from './removalLosses'

export interface SalesFilters {
  startDate?: string | null
  endDate?: string | null
  branchId?: string | number | null
  // Optional time-of-day window ('HH:MM'), evaluated in the FIXED business
  // timezone UTC+7 (Cambodia) -- created_at is stored UTC, so the clause shifts
  // by +7h before comparing (see businessDateWindow.ts). A window that crosses
  // midnight (start > end, e.g. 22:00–02:00) wraps. Callers that don't pass
  // these (Dashboard, /stats) are byte-for-byte unchanged.
  startTime?: string | null
  endTime?: string | null
  // Accepted for backward compatibility but IGNORED: the business is a single
  // fixed timezone, so a viewer-supplied offset must never re-anchor the data
  // (user, Sep 1 2026: "based on UTC+7 ... all Cambodia ... not other timezone").
  tzOffsetMinutes?: number | null
  // Optional report filters (Reports view). Absent on every existing caller
  // (Dashboard, /stats, per-contact drills), so those stay byte-for-byte
  // unchanged. `status` is matched against COALESCE(sale_status,'completed');
  // when set it REPLACES the default hide-cancelled guard, so picking
  // 'cancelled' actually surfaces cancelled sales. `paymentMethod` matches
  // the same normalized label the payment-method breakdown groups by.
  status?: string | null
  paymentMethod?: string | null
  // Optional immutable upper bound used by paged exports. Sales IDs are
  // monotonic, so page 1 can freeze a snapshot and every aggregate/detail
  // query in later pages stays on the same receipt set even while new sales
  // are being created. Absent for normal reports/dashboard paths.
  maxSaleId?: number | null
  // ---- Shift window (S4-7) ------------------------------------------------
  // An exact timestamp window, half-open [createdFrom, createdTo), for a
  // report whose boundary is a MOMENT rather than a day: a cash-drawer shift
  // runs from the minute the float was registered to the minute it was
  // counted, and both of those sit mid-day. startDate/endDate cannot express
  // that (whole local days) and startTime/endTime cannot either (a
  // time-of-day mask that repeats on every day in the range).
  //
  // The value must be in SQLite's CURRENT_TIMESTAMP shape,
  // 'YYYY-MM-DD HH:MM:SS' UTC -- NOT ISO-with-T. sales.created_at is stored
  // in that shape (lib/clientTimestamp.ts normalises the offline path to it
  // for exactly this reason), and at position 10 'T' sorts AFTER ' ', so an
  // ISO bound would silently drop or admit rows. shiftWindowBound() below is
  // the one converter; callers must not build these by hand.
  //
  // Deliberately NOT run through localDateRangeClause: these bounds are
  // already absolute UTC instants, so shifting them by the business offset
  // would move the window by seven hours.
  createdFrom?: string | null
  createdTo?: string | null
  // The cashier who rang the sale up. A shift belongs to one employee, so
  // every figure on their report is scoped to their own receipts; without
  // this a two-till shop would report each till the other's takings.
  // Matched on cashier_id (the account), never cashier_name (a snapshot two
  // people can end up sharing after a rename).
  cashierId?: number | string | null
}

/**
 * Normalise any timestamp to the shape `sales.created_at` is stored in --
 * 'YYYY-MM-DD HH:MM:SS' UTC. `shift_sessions.opened_at`/`closed_at` are full
 * ISO strings with a 'T' and a 'Z' (routes/shifts.ts writes
 * `new Date().toISOString()`), and comparing those against created_at
 * lexicographically without this converter is wrong in a way that still
 * produces plausible-looking numbers. Returns null for anything unparseable,
 * and a null bound is simply not applied.
 */
export function shiftWindowBound(value: unknown): string | null {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return null
  const parsed = new Date(/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`)
  if (!Number.isFinite(parsed.getTime())) return null
  return parsed.toISOString().slice(0, 19).replace('T', ' ')
}

/**
 * The plain (index-narrowing) lower bound for a shift window starting at the bound parameter `param` (the UTC 'YYYY-MM-DD HH:MM:SS' shiftWindowBound makes):
 * the instant twelve hours before it, as datetime(param, '-12 hours'). Timezone-independent and a strict superset of the exact window: the text of a row stored
 * with an offset (-12:00 .. +14:00) is its instant shifted by that offset, and the offset is never below -12 hours, so any row at or after param has a stored text
 * of at least datetime(param, '-12 hours') (a 'T' separator sorts above the space, so the same-instant text is never below it). Formula-exact, not a date
 * rounded down a day: the day-granular floors read 2950 rows at the gate's close and this reads 2332. Pinned, against the EMITTED clause, by
 * test-shift-window-created-bounds-native.cjs.
 */
export function shiftWindowFloor(param: string): string {
  return `datetime(${param}, '-12 hours')`
}

/**
 * The shift window as SQL, so there is exactly ONE definition of it.
 *
 * whereActiveSales() below calls this, and so does any query that needs the
 * same window without the kernel's other machinery (the shift report's
 * invoice counts, which must SEE cancelled sales and therefore cannot go
 * through the hide-cancelled guard). Writing `created_at >= ... AND < ...` a
 * second time by hand is exactly how the two would drift -- the boundary
 * being half-open is a decision, not an accident, and it has to be made in
 * one place.
 */
export function shiftWindowWhere(
  alias: string,
  f: Pick<SalesFilters, 'createdFrom' | 'createdTo' | 'cashierId'>,
): { clauses: string[]; params: Record<string, unknown> } {
  const clauses: string[] = []
  const params: Record<string, unknown> = {}
  const createdFrom = shiftWindowBound(f.createdFrom)
  if (createdFrom) {
    // Plain widened bounds beside the exact datetime() terms let the created_at index prune; the datetime() terms decide. A row stored with an offset has a text date
    // a day either side of its UTC date: 12 hours below (shiftWindowFloor), +2 days above (+1 drops +07:00 rows). Pinned by test-shift-window-created-bounds-native.cjs.
    clauses.push(`${alias}.created_at >= ${shiftWindowFloor('@createdFrom')}`)
    clauses.push(`datetime(${alias}.created_at) >= @createdFrom`)
    params.createdFrom = createdFrom
  }
  // EXCLUSIVE upper bound: with `<=`, a sale rung at the exact second the
  // drawer was counted would be reported on the closing shift AND on the
  // next one.
  const createdTo = shiftWindowBound(f.createdTo)
  if (createdTo) {
    clauses.push(`${alias}.created_at < date(@createdTo, '+2 day')`)
    clauses.push(`datetime(${alias}.created_at) < @createdTo`)
    params.createdTo = createdTo
  }
  if (f.cashierId != null && String(f.cashierId).trim() !== '') {
    clauses.push(`${alias}.cashier_id = @cashierId`)
    params.cashierId = Number(f.cashierId)
  }
  return { clauses, params }
}

export interface SalesTotals extends Partial<RemovalLossGroupFigures> {
  tx_count: number
  gross_sales_usd: number
  store_discount_usd: number
  membership_discount_usd: number
  discount_usd: number
  item_discount_usd: number
  total_discount_usd: number
  tax_usd: number
  delivery_usd: number
  store_delivery_usd: number
  // P6: courier money actually paid out (staff-only surface; NULL rows don't
  // count -- delivery_actual_cost_count says how many sales carried one, vs
  // delivery_sale_count deliveries total, so a partial record is visible
  // instead of read as free delivery). This descriptive total can include a
  // caller's explicit status scope; profit uses the matched recognized subset
  // in recognized_delivery_cost_usd.
  delivery_actual_cost_usd: number
  delivery_actual_cost_count: number
  delivery_sale_count: number
  delivery_margin_usd: number
  // The delivery contribution profit_usd actually uses: customer-paid fees
  // minus recorded courier cost, both over RECOGNIZED sales only, so it is a
  // matched pair with revenue_usd and cost_usd. Distinct from
  // delivery_margin_usd, which describes EVERY delivery including cancelled
  // ones and stays a descriptive figure.
  delivery_net_usd: number
  // The two HALVES of delivery_net_usd, reported separately (S4R3-6).
  //
  // The Reports income statement used to DERIVE its delivery line by
  // subtraction -- `revenue - cost - profit` -- and label the result
  // "Store-paid delivery". The bottom line always footed (a residual always
  // does; that is why nobody caught it), but the ROW's identity was wrong: it
  // carries -delivery_net, i.e. courier cost minus the fees customers paid,
  // under a label meaning store_delivery_usd, which is a different quantity
  // entirely (the fee the shop WAIVED). When customers paid more in fees than
  // the courier cost, the row went negative and read as a negative expense.
  //
  // These two are the actual terms of `profit = revenue - cost + income -
  // cost_paid`, on the SAME recognized basis as revenue_usd and cost_usd, so a
  // statement built from them shows which figure moved and by how much instead
  // of hiding it in a plug -- and it foots without inheriting the ~1c of error
  // that subtracting two independently round2'd figures introduces.
  //
  // Deliberately NOT the same as delivery_usd / delivery_actual_cost_usd:
  // those two describe EVERY delivery in the window (awaiting-payment ones
  // included) and stay descriptive figures for the courier breakdown. Using
  // them in the realised waterfall would pull unpaid deliveries into a
  // realised total, which the Sep-4 ruling forbids.
  recognized_delivery_usd: number
  recognized_delivery_cost_usd: number
  // ---- the awaiting-payment cohort, measured the same way (S4R3-6) --------
  // These fields isolate the unpaid-credit contribution already recognized
  // inside revenue, COGS, profit, and delivery. They are positive diagnostic
  // subsets for display beside the statement; callers must never add or
  // subtract them from the headline figures.
  //
  // pending_cost_usd / pending_profit_usd are admin-only money and are gated
  // with cost_usd / profit_usd by routes/reports.ts's gateTotals.
  pending_tx_count: number
  pending_gross_sales_usd: number
  pending_store_discount_usd: number
  pending_membership_discount_usd: number
  pending_delivery_usd: number
  pending_delivery_cost_usd: number
  // Gross cost of goods on the awaiting cohort. A customer return against a
  // sale that has not been paid for is NOT netted off here (recognized cost_usd
  // does net its restocked returns): before payment such a sale is cancelled
  // rather than returned, and if one ever exists it overstates pending COGS,
  // i.e. UNDER-states the credit subset's profit contribution.
  pending_cost_usd: number
  pending_profit_usd: number
  // The awaiting cohort's own line-level discount, the pending twin of
  // item_discount_usd. It was computed, typed and threaded through five call
  // sites and then dropped on the floor by deriveTotals; emitted here so the
  // PENDING block can be reconciled the way the realised one is.
  pending_item_discount_usd: number
  // Receipts VOIDED in this window. Scope clause 2: a cancelled sale
  // contributes 0 to every money figure above, so this count is the only
  // place it appears ("Voided invoices" beside the official count).
  cancelled_tx_count: number
  // Cost of goods that came back on the SELLABLE shelf and is therefore no
  // longer cost of goods SOLD. Already subtracted inside cost_usd; reported so
  // the reversal is visible rather than an unexplained dip.
  returned_cost_usd: number
  // The part of the restocked-return cost the window's own COGS could not
  // absorb (see the netCostUsd floor in deriveTotals). Non-zero means sold
  // lines in this window carry no cost snapshot while their returns do --
  // reported so the floor stops hiding it.
  returned_cost_shortfall_usd: number
  // Recognized receipts whose header value was never recorded, and the COGS
  // held out with them (valuedSaleExpr). Both are 0 on healthy data.
  unvalued_tx_count: number
  unvalued_cost_usd: number
  // Canonical revenue = NET SALES (user directive Sep 1 2026): subtotal net of
  // both discounts, over RECOGNIZED sales (every sale that is not cancelled),
  // BEFORE refunds. Tax and delivery fees are NOT revenue.
  // revenue_usd = net_sales_usd - refund_usd, exactly -- the equation every
  // "formula with real numbers" on the Dashboard and the Sales strip prints.
  net_sales_usd: number
  refund_usd: number
  // The same refunds on the CHARGED basis (what actually left the till) and
  // the part of them no sale could absorb. refund_usd is the recognition
  // reversal; these two keep the cash figure and the data defect visible
  // beside it (owner rule N6 -- never clamp silently).
  refund_charged_usd: number
  refund_excess_usd: number
  revenue_usd: number
  // Unpaid credit (awaiting_payment) measured on the same net basis. It is
  // INSIDE revenue_usd (clause 4 of the scoping rule) and isolated here so the
  // unpaid part is visible; never add the two together.
  // Owner 20 Oct 2026: revenue is shown WITH and WITHOUT Not Paid. The
  // "without" figure leaves out WHOLE Not Paid sales. revenue_usd and
  // revenue_without_not_paid_usd are each rounded once from the exact sums,
  // and pending_revenue_usd is their exact difference, so
  // revenue_usd - revenue_without_not_paid_usd = pending_revenue_usd to the cent.
  pending_revenue_usd: number
  revenue_without_not_paid_usd: number
  // What Not Paid sales still owe: total charged (delivery and tax included)
  // less deposits and the debt their returns lowered (owner, 21 Oct 2026).
  not_paid_owed_usd: number
  // Secondary cash figure: money actually taken -- sale value, tax and
  // customer-paid delivery on paid sales, deposits on Not Paid sales -- less
  // cash refunds. Never the headline.
  collected_total_usd: number
  cost_usd: number
  profit_usd: number
  // profit_usd without Not Paid sales; profit_usd - this = pending_profit_usd exactly. Cost money, gated with profit_usd.
  profit_without_not_paid_usd: number
  avg_order_usd: number
  // ---- unknown cost (owner, 14 Oct 2026) -----------------------------------
  // A NULL cost snapshot is UNKNOWN, not $0: cost_usd and profit_usd above sum
  // the KNOWN lines only, and this count says how many sold (or restocked
  // returned) lines were left out. A recorded $0 is a real $0 and is never
  // counted here. Plain enumerable fields, so a cached JSON payload (the Sales
  // strip) carries them. cost_known_lines is the matching count of valued
  // lines with a recorded cost: zero known beside a non-zero unknown count is
  // "every line unknown", which a screen shows as Unknown rather than $0.00.
  cost_missing_snapshot_lines: number
  cost_known_lines: number
  cost_complete: boolean
  // ---- stock removed entirely, valued at cost (owner, Sep 14 2026) --------
  // OPTIONAL because they are attached only where the window is a plain
  // date/branch window: a report filtered to one payment method or to
  // cancelled receipts has no meaningful stock-removal figure, and a grouped
  // row (per customer, per method) has none either. Absent means "not
  // applicable / not sent", never 0 -- the same absence contract cost_usd uses
  // for a non-admin caller, so the client can tell the two apart.
  //
  // revenue_usd / profit_usd above are the CANONICAL figures and are not
  // touched by any of this; these are the "including the losses" companions.
  removal_loss_usd?: number
  removal_loss_qty?: number
  removal_loss_unvalued_qty?: number
  removal_loss_unvalued_rows?: number
  /** Broken goods from returns: profit already carries their cost. Beside the sum, never in it. */
  removal_loss_returned_usd?: number
  removal_loss_returned_qty?: number
  removal_loss_returned_unvalued_rows?: number
  revenue_after_losses_usd?: number
  profit_after_losses_usd?: number
}

export interface SalesPeriodRow {
  period: string
  date: string
  count: number
  tx_count: number
  revenue_usd: number
  // gross_sales_usd and refund_usd are on this row because the Dashboard's
  // "Revenue Flow" chart plots exactly those three series. They were plotted
  // against keys the row never carried, so two of its three lines were
  // permanently flat zero; the row shape is the fix, not the chart.
  gross_sales_usd: number
  refund_usd: number
  discount_usd: number
  item_discount_usd: number
  total_discount_usd: number
  tax_usd: number
  delivery_usd: number
  cost_usd: number
  profit_usd: number
  cancelled_tx_count: number
  cost_missing_snapshot_lines: number
  cost_known_lines: number
  cost_complete: boolean
}

export function emptySalesTotals(): SalesTotals {
  return {
    tx_count: 0, gross_sales_usd: 0, store_discount_usd: 0, membership_discount_usd: 0,
    discount_usd: 0, item_discount_usd: 0, total_discount_usd: 0, tax_usd: 0, delivery_usd: 0, store_delivery_usd: 0,
    delivery_actual_cost_usd: 0, delivery_actual_cost_count: 0, delivery_sale_count: 0, delivery_margin_usd: 0,
    delivery_net_usd: 0, recognized_delivery_usd: 0, recognized_delivery_cost_usd: 0,
    pending_tx_count: 0, pending_gross_sales_usd: 0, pending_store_discount_usd: 0, pending_membership_discount_usd: 0,
    pending_delivery_usd: 0, pending_delivery_cost_usd: 0, pending_cost_usd: 0, pending_profit_usd: 0,
    pending_item_discount_usd: 0, cancelled_tx_count: 0,
    returned_cost_usd: 0, returned_cost_shortfall_usd: 0,
    unvalued_tx_count: 0, unvalued_cost_usd: 0, net_sales_usd: 0,
    refund_usd: 0, refund_charged_usd: 0, refund_excess_usd: 0,
    revenue_usd: 0, pending_revenue_usd: 0, revenue_without_not_paid_usd: 0, not_paid_owed_usd: 0, collected_total_usd: 0,
    cost_usd: 0, profit_usd: 0, profit_without_not_paid_usd: 0, avg_order_usd: 0,
    cost_missing_snapshot_lines: 0, cost_known_lines: 0, cost_complete: true,
  }
}

function num(v: unknown): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

// A summed quantity leaves the kernel as the EXACT sum rounded to the nearest double: no float drift
// (0.1 + 0.2 is 0.3, ten lines of 0.1 are 1) and no refusal when a stored quantity itself carries float noise.
const QUANTITY_SUM_PLACES = 12
function reportQuantity(sum: ReportExactDecimal): number {
  return Number(sum.toText(QUANTITY_SUM_PLACES))
}

// ---- Canonical revenue = NET SALES (user directive, Sep 1 2026) ------------
// One definition, used identically by every surface below so the Sales-page
// header and the Reports kernel can never disagree:
//   revenue = SUM over RECOGNIZED sales of (subtotal - store discount -
//             membership discount) - customer refunds
// A RECOGNIZED sale is one that is NOT CANCELLED -- clause 4 of the scoping
// rule above, restated so this block cannot drift from it: the
// awaiting_payment cohort is INSIDE revenue, COGS, profit and delivery
// (recognizedExpr is `<> 'cancelled'`, lineage commit fd7c49ba) and is
// ADDITIONALLY reported as pending_*. That block is a subset, not a
// complement; nothing may add the two together, and nothing may describe the
// cohort as becoming revenue later -- it is already in. Tax and delivery fees
// are excluded from revenue on both sides of the split. These are
// SQL-fragment builders (never user input) so string-building them is safe.
// `p` is the table-alias prefix for the `sales` row, e.g. '', 's.' or 'sales.'.
//
// The status is normalised exactly as GET /api/sales/stats does --
// COALESCE(NULLIF(...,''),'completed') -- so a blank status counts as completed
// on BOTH surfaces and the two revenue numbers converge to the byte.
export function saleStatusExpr(p: string): string { return `COALESCE(NULLIF(${p}sale_status, ''), 'completed')` }
// Business results count every sale that has left stock, including receivables.
// Cash collection is a separate concern (see collectedSaleExpr).
export function recognizedExpr(p: string): string { return `${saleStatusExpr(p)} <> 'cancelled'` }
export function reportingSaleStatusExpr(p: string, retainedStatusExpr = 'NULL'): string {
  return `CASE WHEN ${saleStatusExpr(p)} IN ('partial_return', 'returned') AND ${retainedStatusExpr} = 'awaiting_payment' THEN 'awaiting_payment' ELSE ${saleStatusExpr(p)} END`
}
export function awaitingExpr(p: string, retainedStatusExpr = 'NULL'): string { return `(${reportingSaleStatusExpr(p, retainedStatusExpr)}) = 'awaiting_payment'` }
export function collectedSaleExpr(p: string, retainedStatusExpr = 'NULL'): string { return `(${reportingSaleStatusExpr(p, retainedStatusExpr)}) NOT IN ('cancelled', 'awaiting_payment')` }
// Net sale value (subtotal minus both discounts) -- tax and delivery excluded.
//
// Floored at zero PER SALE (owner rule N6). Nothing in the schema stops
// discount_usd + membership_discount_usd exceeding subtotal_usd, and an
// imported receipt whose subtotal was never written has a basis of 0 while its
// discounts survive. Such a row is a broken record, not negative income: left
// unfloored it would drag the whole window's revenue down and present a data
// defect as a business result. The raw components stay visible beside it --
// gross_sales_usd is still SUM(subtotal_usd) and both discount lines are
// reported in full -- so the row that cannot foot is findable, and this is a
// row-level invariant rather than a clamp on the displayed total.
export function rawNetSaleExpr(p: string): string {
  return `(COALESCE(${p}subtotal_usd, 0) - COALESCE(${p}discount_usd, 0) - COALESCE(${p}membership_discount_usd, 0))`
}
export function netSaleExpr(p: string): string {
  return `MAX(0, ${rawNetSaleExpr(p)})`
}
// A receipt whose HEADER value was recorded at all.
//
// `subtotal_usd = 0` on a sale that has line items means the header total was
// never written -- the Sep 2-3 import wrote 22 such receipts (ids 16842-16863,
// see lib/legacySubtotalRepair.ts). A genuinely comped sale does not look like
// this: it records the goods at their price and takes the whole amount off as a
// discount, so its subtotal is positive and its net is 0. The second half
// catches the mirror defect -- discounts recorded larger than the subtotal they
// come off, a header that does not foot.
//
// WHY IT GATES COGS. An unvalued receipt already contributes 0 revenue
// (netSaleExpr floors it), so leaving its COGS in charges the goods against
// income that no row records -- one day's profit goes negative by the whole
// cost of the import defect, with nothing on screen to explain it. Revenue and
// COGS have to be a matched pair over ONE population or profit is not a
// difference of anything. Nothing is hidden: unvalued_tx_count and
// unvalued_cost_usd report the receipts and the money held out, so the repair
// is measurable instead of being averaged into the result.
//
// Also the fix for a live asymmetry: routes/compat.ts's by-product
// apportionment already drops zero-subtotal sales (it cannot divide by 0), so
// before this the by-product view and the by-sale view were measuring
// different populations of the same window.
//
// Rounded to money's 4 places, as the exact decimals of the report fold see it:
// 8.10 - 2.70 - 5.40 is 0, and in binary numbers a hair below it.
export function valuedSaleExpr(p: string): string {
  return `(COALESCE(${p}subtotal_usd, 0) > 0 AND ROUND(${rawNetSaleExpr(p)}, 4) >= 0)`
}
/** Recognized AND valued -- the population COGS is measured over. */
export function recognizedValuedExpr(p: string): string {
  return `(${recognizedExpr(p)} AND ${valuedSaleExpr(p)})`
}
// Money the till actually took for one sale row.
//
// For an ordinary sale that is total_usd, and a replacement sale written
// under the CURRENT model is an ordinary sale: the customer pays for it in
// full, so returns.ts records amount_paid_usd == total_usd and this CASE is a
// no-op for those rows.
//
// It still has to exist for HISTORY. Replacement rows written under the old
// exchange model (returns.ts wrote them with sales.source_return_id set,
// migration 0106, and an amount_paid of only the price difference the
// customer topped up) really did collect less than total_usd -- an even
// exchange collected $0 even though total_usd carried the full value of what
// left the shelf. Reading amount_paid_usd for source_return_id rows keeps
// those old days reporting the money the till actually took, while the sale
// is still COUNTED (goods really moved) rather than dropped from the
// breakdown.
//
// Revenue is untouched by this: the sale's value and the return's refund are
// each recognized on their own through CUSTOMER_REFUND_JOIN.
//
// Only a money-v0 row can be one of those history rows. A money-v1 replacement (lib/returnExchange.ts, 6.0.958) is paid for by
// the refund credit plus the customer's tender, and a give-back exchange hands change out of an amount_paid that exceeds its total;
// reading amount_paid_usd there would report the credit and the change as money the till took, so it reads total_usd like any v1 sale.
export function collectedExpr(p: string): string {
  return `CASE WHEN COALESCE(${p}source_return_id, 0) <> 0 AND COALESCE(${p}money_precision_version, 0) = 0 THEN COALESCE(${p}amount_paid_usd, 0) ELSE COALESCE(${p}total_usd, 0) END`
}
// The delivery fee the CUSTOMER paid (a store-absorbed fee was never collected).
export function customerDeliveryFeeExpr(p: string): string {
  return `CASE WHEN COALESCE(${p}delivery_fee_paid_by, 'customer') = 'store' THEN 0 ELSE COALESCE(${p}delivery_fee_usd, 0) END`
}
// The courier money actually paid out, as recorded ON THE SALE. Cash out.
//
// The NOT EXISTS is the anti-double-count: a sale whose courier payment was
// also written as a standalone `fees` delivery row would otherwise be charged
// twice, once here and once in that stream. No production row is linked that
// way today (all 2,540 delivery fee rows have sale_id NULL), which is exactly
// why the guard has to be written now rather than after the first one is.
//
// NULL means "not recorded", never zero. Measured Sep 4 2026: exactly 12 of
// 15,044 sales carry a courier cost, they are ids 16836-16872, and every one of
// them is awaiting_payment.
//
// CORRECTED Sep 6 2026: the note here used to conclude "so this expression
// contributes nothing to a recognized figure yet". That was already false when
// it was written -- recognizedExpr is `<> 'cancelled'`, which ADMITS
// awaiting_payment, so those 12 courier costs reduce delivery_net_usd and
// therefore profit_usd today, and are reported a second time as
// pending_delivery_cost_usd. Both readings are deliberate (the pending block is
// a subset of the realised one, see clause 4 of the scoping rule above); what
// was wrong was the claim that the cohort was invisible.
// delivery_actual_cost_count reports how many sales recorded a
// cost, so a near-empty column reads as missing data rather than free delivery.
export function deliveryActualCostExpr(p: string): string {
  return `CASE WHEN EXISTS (
      SELECT 1 FROM fees
      WHERE fees.sale_id = ${p}id AND COALESCE(fees.fee_type, '') = 'delivery'
    ) THEN 0 ELSE COALESCE(${p}delivery_actual_cost_usd, 0) END`
}
// The share of a refund that comes back OUT of net-sales revenue.
//
// revenue is (subtotal - store discount - membership discount); a refund is the
// line's CHARGED price, which has neither discount taken off it. Subtracting it
// whole removes the line's share of those discounts a second time -- they were
// already removed when the sale was recognized. Scaling by net/subtotal puts the
// refund on the same basis as the thing it is reducing.
//
// subtotal = 0 has no basis to scale against (a fully comped sale, or a manual
// return with no sale behind it), so the refund passes through unscaled: the
// money did leave the till.
//
// CAPPED at the sale's own net value (owner rule N6). The unscaled branch is
// exactly where a period revenue went negative: with subtotal_usd = 0 the
// sale's net is 0, and subtracting the full charged refund made that receipt
// contribute MINUS the refund -- the Sep 2-3 import's zero-subtotal receipts
// are the live population. The quantity guard in routes/returns.ts bounds
// UNITS per sale line, never money, so nothing else asserts this.
//
// A refund reverses recognition; it cannot reverse more than was recognised.
// The cash is not lost from the books: refund_paid_out_usd carries the full
// charged figure and refundExcessExpr carries the difference, so a window
// with unabsorbable refunds reports the defect instead of absorbing it.
export function refundBasisExpr(p: string, rf: string): string {
  return `CASE WHEN COALESCE(${p}subtotal_usd, 0) > 0
    THEN COALESCE(${rf}refund_usd, 0) * (${netSaleExpr(p)} / COALESCE(${p}subtotal_usd, 0))
    ELSE COALESCE(${rf}refund_usd, 0) END`
}
export function netRefundExpr(p: string, rf: string): string {
  return `MIN(${netSaleExpr(p)}, ${refundBasisExpr(p, rf)})`
}
// The part of a refund the sale it belongs to could not absorb -- always 0 on
// healthy data, and the size of the data defect when it is not.
export function refundExcessExpr(p: string, rf: string): string {
  return `MAX(0, ${refundBasisExpr(p, rf)} - ${netSaleExpr(p)})`
}
// Goods that went back on the SELLABLE shelf, in SQL. This is
// lib/returnsStock.ts's normalizeStockAction spelled for SQLite, and it has to
// stay that way: routes/returns.ts decides what to restock with that function,
// so if the two ever disagree the books say one thing and the shelf another.
// An explicit stock_action wins; absent, the historical return_to_stock boolean
// keeps its meaning (default TRUE).
export const RESTOCKED_RETURN_LINE = `CASE
    WHEN LOWER(TRIM(COALESCE(ri.stock_action, ''))) IN ('restock', 'damaged', 'none')
      THEN LOWER(TRIM(ri.stock_action)) = 'restock'
    ELSE COALESCE(ri.return_to_stock, 1) <> 0
  END`
// Pre-aggregated customer refunds per sale (non-cancelled customer returns), so
// a sale carrying two returns still subtracts once. Refunds attribute to the
// SALE's date bucket via sale_id -- identical to GET /api/sales/stats. Join it
// as `rf` and read COALESCE(rf.refund_usd, 0).
export const CUSTOMER_REFUND_JOIN = `LEFT JOIN (
      SELECT sale_id, SUM(total_refund_usd) AS refund_usd
      FROM returns
      WHERE COALESCE(status, 'completed') <> 'cancelled' AND COALESCE(return_scope, 'customer') = 'customer'
      GROUP BY sale_id
    ) rf ON rf.sale_id = `
// A cancelled sale is out of every money figure, so the refunds paid on it are
// too, and a count of returns counts only what the money counts (owner, 31 Aug
// 2026). Every total of returns leaves these out; the lists keep the return and
// mark it (`sale_cancelled`). The drawer is not a total of returns: what left
// it stays counted there (lib/shiftReconciliation.ts shiftRefunds).
export function returnSaleCancelledSql(returns: string): string {
  return `EXISTS (SELECT 1 FROM sales returned_sale WHERE returned_sale.id = ${returns}.sale_id AND returned_sale.sale_status = 'cancelled')`
}

// Builds the shared WHERE clause + bound params for "active sales in this
// date range (and optional branch)". `alias` lets callers use this against
// either a bare `sales` table or an aliased `s` in a join.
export function whereActiveSales(alias: string, f: SalesFilters, options: { plainCancelled?: boolean } = {}) {
  const clockError = localRangeClockError(f.startTime, f.endTime)
  if (clockError) throw new RangeError(clockError)
  const params: Record<string, unknown> = {}
  const clauses: string[] = []
  // Local-day range, bucketed in the fixed business timezone UTC+7 (Cambodia).
  // Both endpoints are optional so the Reports hub can represent true all-time
  // (or a one-sided range) without inventing a fake historical boundary.
  if (f.startDate && f.endDate) {
    params.startDate = f.startDate
    params.endDate = f.endDate
    clauses.push(localDateRangeClause(`${alias}.created_at`))
  } else if (f.startDate) {
    params.startDate = f.startDate
    clauses.push(localDateAtOrAfter(`${alias}.created_at`))
  } else if (f.endDate) {
    params.endDate = f.endDate
    clauses.push(localDateAtOrBefore(`${alias}.created_at`))
  }
  // Status: an explicit filter wins over the default hide-cancelled guard, so
  // a caller asking for 'cancelled' actually gets cancelled sales. Bound as a
  // param -- never interpolated -- so an arbitrary value is injection-safe and
  // simply matches nothing.
  const status = typeof f.status === 'string' ? f.status.trim() : ''
  if (status) {
    // 'cancelled' is the one status no NULL maps to (COALESCE only turns NULL into 'completed'), so for it the plain column is exactly the same set --
    // and lets idx_sales_status_created_pg answer it; the wrapped column cannot (a full walk of every sale on an undated report, once per pass).
    // `plainCancelled: false` (a report whose scope is already narrow: a filter's subquery or its id list) keeps the wrapped column: the planner then probes the scope
    // instead of seeking idx_sales_status_created_pg and reading every cancelled sale in the window (121 rows became 1,989 on the lab seed). Same set either way.
    clauses.push(status === 'cancelled' && options.plainCancelled !== false ? `${alias}.sale_status = @status` : `COALESCE(${alias}.sale_status, 'completed') = @status`)
    params.status = status
  } else {
    clauses.push(`COALESCE(${alias}.sale_status, 'completed') <> 'cancelled'`)
  }
  // Payment method: matched against the same normalized label the breakdown
  // groups by (trimmed, empty -> 'Unknown'), so the dropdown values line up.
  const paymentMethod = typeof f.paymentMethod === 'string' ? f.paymentMethod.trim() : ''
  if (paymentMethod) {
    clauses.push(`COALESCE(NULLIF(TRIM(${alias}.payment_method), ''), 'Unknown') = @paymentMethod`)
    params.paymentMethod = paymentMethod
  }
  if (f.branchId) {
    clauses.push(`${alias}.branch_id = @branchId`)
    params.branchId = f.branchId
  }
  if (Number.isSafeInteger(Number(f.maxSaleId)) && Number(f.maxSaleId) > 0) {
    clauses.push(`${alias}.id <= @maxSaleId`)
    params.maxSaleId = Number(f.maxSaleId)
  }
  // Shift window (S4-7). Absent on every pre-existing caller, so those
  // queries are unchanged.
  const shift = shiftWindowWhere(alias, f)
  clauses.push(...shift.clauses)
  Object.assign(params, shift.params)

  if (isLocalRangeClock(String(f.startTime || '').trim()) && isLocalRangeClock(String(f.endTime || '').trim(), true)) {
    // The time-of-day window is interpreted in the FIXED business timezone
    // (UTC+7), NOT the viewer's offset -- created_at is stored UTC, so shift by
    // +7h before taking time(). f.tzOffsetMinutes is deliberately ignored.
    params.startTime = String(f.startTime || '').trim()
    params.endTime = String(f.endTime || '').trim()
    clauses.push(localTimeRangeClause(`${alias}.created_at`))
  }
  return { sql: clauses.join(' AND '), params }
}

// ---- stock removed entirely, priced at cost (owner, Sep 14 2026) ----------
//
// The removal ledger lives in inventory_movements, not in `sales`, so it gets
// its own window builder -- but it is built from the SAME businessDateWindow
// helpers whereActiveSales uses, so "this month" means the same UTC+7 calendar
// month on both sides and the two figures are always comparable.
//
// Sale-only filters (status, paymentMethod, maxSaleId) have no meaning for a
// stock movement. Rather than silently ignoring them and printing a loss that
// does not belong to the filtered receipt set, `removalLossesFor` refuses the
// window entirely -- see there.
//
// maxSaleId itself is set by exactly one caller, the paginated
// business-summary export freezing its receipt set across pages
// (routes/sales.ts ~6013-6017); ordinary callers -- getSalesTotals, the
// day report, and /api/sales/stats-strip -- never set it and so are never
// excluded by this branch (F2, Sep 15 2026: /stats-strip went unwired for
// an unrelated reason -- salesTotalsFromSnapshot never called
// removalLossesFor at all -- not because of anything in this file).

/** True when `f` scopes the report to a receipt SUBSET that a stock movement
 *  cannot be matched against. Losses are then not reported at all. */
function removalLossWindowApplies(f: SalesFilters): boolean {
  const status = typeof f.status === 'string' ? f.status.trim() : ''
  const paymentMethod = typeof f.paymentMethod === 'string' ? f.paymentMethod.trim() : ''
  const maxSaleId = Number(f.maxSaleId)
  return !status && !paymentMethod && !(Number.isSafeInteger(maxSaleId) && maxSaleId > 0)
}

function whereRemovalMovements(f: SalesFilters): { sql: string; params: Record<string, unknown> } {
  const params: Record<string, unknown> = {}
  const clauses: string[] = [removalLossMovementWhere('m')]
  if (f.startDate && f.endDate) {
    params.startDate = f.startDate
    params.endDate = f.endDate
    clauses.push(localDateRangeClause('m.created_at'))
  } else if (f.startDate) {
    params.startDate = f.startDate
    clauses.push(localDateAtOrAfter('m.created_at'))
  } else if (f.endDate) {
    params.endDate = f.endDate
    clauses.push(localDateAtOrBefore('m.created_at'))
  }
  if (f.branchId) {
    clauses.push('m.branch_id = @branchId')
    params.branchId = f.branchId
  }
  // Shift window. inventory_movements records the ACTING account as user_id
  // (there is no cashier_id column), which is the same person the shift is
  // scoped to -- so a removal made during someone else's shift stays on theirs.
  const createdFrom = shiftWindowBound(f.createdFrom)
  if (createdFrom) {
    // The plain widened bounds beside the exact datetime() terms (the same pair shiftWindowWhere emits for sales, returns and fees): without them no index on
    // created_at can narrow this read and a shift close walked every removal the cashier ever made. 12 hours below (shiftWindowFloor), +2 days above: a row stored with an offset has a
    // text date a day either side of its UTC date (+1 day above drops +07:00 rows). Pinned by test-shift-removal-window-bounds-native.cjs.
    clauses.push(`m.created_at >= ${shiftWindowFloor('@createdFrom')}`)
    clauses.push('datetime(m.created_at) >= @createdFrom')
    params.createdFrom = createdFrom
  }
  const createdTo = shiftWindowBound(f.createdTo)
  if (createdTo) {
    clauses.push("m.created_at < date(@createdTo, '+2 day')")
    clauses.push('datetime(m.created_at) < @createdTo')
    params.createdTo = createdTo
  }
  if (f.cashierId != null && String(f.cashierId).trim() !== '') {
    clauses.push('m.user_id = @cashierId')
    params.cashierId = f.cashierId
  }

  if (isLocalRangeClock(String(f.startTime || '').trim()) && isLocalRangeClock(String(f.endTime || '').trim(), true)) {
    params.startTime = String(f.startTime || '').trim()
    params.endTime = String(f.endTime || '').trim()
    clauses.push(localTimeRangeClause('m.created_at'))
  }
  return { sql: clauses.join(' AND '), params }
}

/** The removal rows in this window, already filtered to the loss set. */
export async function readRemovalLossRows(env: Env, f: SalesFilters): Promise<RemovalLossRow[]> {
  if (!removalLossWindowApplies(f)) return []
  const { sql, params } = whereRemovalMovements(f)
  const rows = await getDb(env)
    .prepare(`SELECT ${REMOVAL_LOSS_SELECT} ${REMOVAL_LOSS_FROM} WHERE ${sql}`)
    .all<RemovalLossRow>(params)
  return rows || []
}

/**
 * The window's removal losses, or null when the figure is unavailable. null
 * propagates as ABSENT fields, never as zero -- so "we could not read the
 * removal ledger" never renders as "nothing was lost".
 *
 * Fail-soft on purpose. This block is an ADDITIVE memo beside the canonical
 * revenue/profit; a second query against a different table must not be able to
 * take down the figure the whole Reports hub, Dashboard and shift report are
 * built on. Same reasoning routes/shifts.ts's figuresFor() already applies to
 * the reconciliation half.
 */
export async function removalLossesFor(env: Env, f: SalesFilters): Promise<RemovalLossSummary | null> {
  if (!removalLossWindowApplies(f)) return null
  try {
    return summarizeRemovalLosses(await readRemovalLossRows(env, f))
  } catch {
    return null
  }
}

/** The Cambodia business day of a stored time, the day every report bucket uses. */
export function reportBusinessDay(createdAt: unknown): string {
  const raw = String(createdAt || '')
  const parsed = new Date(/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`)
  return new Date(parsed.getTime() + 7 * 3_600_000).toISOString().slice(0, 10)
}

/**
 * The one loss read for Reports, Dashboard and daily totals (owner, A258 and A263): the window's sum with its groups (broken, lost, not sorted), and the same
 * rows per day and branch, and per period of the graph (the keys and the 4 places of the period reports). One query, the rows removalLossesFor reads. null when
 * the figure is unavailable, as there.
 */
export type RemovalLossPeriod = RemovalLossSummary & { period: string }
export async function removalLossReportFor(
  env: Env, f: SalesFilters, granularity: 'day' | 'week' | 'month' = 'day',
): Promise<{ total: RemovalLossSummary; days: RemovalLossDay[]; periods: RemovalLossPeriod[] } | null> {
  if (!removalLossWindowApplies(f)) return null
  try {
    const rows = await readRemovalLossRows(env, f)
    const periods = [...removalLossesByBucket(rows, (row) => periodKeyFor({ id: 0, created_at: row.created_at }, granularity), BUCKET_MONEY_PLACES)]
      .map(([period, summary]) => ({ period, ...summary })).sort((a, b) => a.period.localeCompare(b.period))
    return { total: summarizeRemovalLosses(rows), days: removalLossesByDayAndBranch(rows, reportBusinessDay), periods }
  } catch {
    return null
  }
}

/** Attach the loss fields to a totals object. A null summary leaves the
 *  totals byte-for-byte unchanged. Exported so every totals-shaped caller --
 *  getSalesTotals here and routes/sales.ts's /stats-strip -- attaches the
 *  block the same way instead of each re-deriving revenue_after_losses_usd /
 *  profit_after_losses_usd by hand. */
export function withRemovalLosses<T extends SalesTotals>(totals: T, loss: RemovalLossSummary | null, places: 2 | 4 = 2): T {
  if (!loss) return totals
  const merged = { ...totals, ...removalLossTotals(totals.revenue_usd, totals.profit_usd, loss, places) }
  // The spread above drops the non-enumerable read diagnostic; carry it over so
  // a window with removal losses reports its unknown-cost state like one without.
  const diagnostic = reportMoneyDiagnostic(totals)
  return diagnostic ? attachReportDiagnostic(merged, diagnostic) : merged
}

type ReportScalarRow = Record<string, unknown> & { id: number }

export interface SalesReportSnapshot {
  sales: ReportScalarRow[]
  voidSales: ReportScalarRow[]
  items: ReportScalarRow[]
  returns: ReportScalarRow[]
  returnItems: ReportScalarRow[]
  deliveryFees: ReportScalarRow[]
  precision_mode: ReportMoneyPrecisionMode
  row_count: number
}

export class SalesReportExportTooLargeError extends RangeError {
  constructor() { super('report_export_too_large'); this.name = 'SalesReportExportTooLargeError' }
}

/** Only full-export callers opt into this receipt ceiling. The shared scalar
 * row ceiling still bounds every reader, including all child records. */
export interface SalesReportReadOptions {
  maxReceipts?: number
  /** INTERNAL to readSalesHeaderTotals: read no sale-line rows. Every public reader refuses it (a snapshot without lines would
   * show cost 0 and a plausible but WRONG profit). */
  headerOnly?: true
}

function refuseHeaderOnly(options: SalesReportReadOptions): void {
  if (options.headerOnly !== undefined) throw new ReportMoneyPrecisionError('unsupported_row')
}

export type SalesReportScalarScopeValue = string | number | null
export type SalesReportScalarScope = (saleAlias: string) => {
  sql: string
  params: Record<string, SalesReportScalarScopeValue>
}

type CapturedSalesReportScalarScope = { sql: string; params: Record<string, SalesReportScalarScopeValue>; narrow?: boolean }
// Scopes known to hold few sales: a short resolved id list, or a list filter with a clause beyond the window, a completed / awaiting_payment status and the branch (cashier, user, search, id, or a
// rare or unknown status). The cancelled group probes them by rowid instead of seeking every cancelled sale of the window. A window, a broad status and a branch alone are not narrow.
const REPORT_SCOPE_NARROW = new WeakSet<SalesReportScalarScope>()
// Lab seed, a typed search resolved to N ids, rows read narrow vs broad (95 points: windowed, with a cashier, all-time). Narrow saves the window's cancelled sales (about 5 rows a day, both passes) and
// pays about 3.7 rows per id, so the crossover is about 1.4 x D ids for D days (2 in a day, about 40 in 30 days, about 500 all time); one limit cannot fit every shape. 10 keeps the loss against the
// better form near 1.3% at worst (one first sample; repeats of that shape read narrow cheaper): 3 to 10 ids in a short window -0.6% to +0.8% narrow; an all-time search of 11 to 500 ids reads at most 0.8%
// more broad; 11 to 13 ids in one day would read 3-5% more narrow. Against the pre-lane route, 3 of the 17 points that have a base value read more in the narrow form (4,945 vs 4,881; 7,833 vs 7,629 twice).
export const REPORT_NARROW_SCOPE_IDS_MAX = 10

type ReportScopeProvenance = {
  sql: string
  params: Readonly<Record<string, SalesReportScalarScopeValue>>
}

const REPORT_SCOPE_PROVENANCE = new WeakMap<SalesReportScalarScope, ReportScopeProvenance>()
const REPORT_ATOMIC_PURE_FUNCTIONS = new Set([
  'COALESCE', 'NULLIF', 'TRIM', 'LOWER', 'UPPER', 'REPLACE', 'INSTR', 'CAST', 'CHAR', 'LENGTH',
  // The id-list scope (resolveReportScopeIds): a table-valued function over one bound JSON text, no table access.
  'JSON_EACH',
])
const REPORT_ATOMIC_GROUP_KEYWORDS = new Set([
  'AND', 'OR', 'NOT', 'IN', 'EXISTS', 'WHEN', 'THEN', 'ELSE', 'WHERE', 'ON', 'SELECT',
])
const REPORT_ATOMIC_BLOCKED_KEYWORDS = new Set([
  'CURRENT_TIME', 'CURRENT_DATE', 'CURRENT_TIMESTAMP', 'LIMIT', 'OFFSET', 'GROUP', 'HAVING',
  'WINDOW', 'OVER', 'FILTER', 'WITH', 'UNION', 'INTERSECT', 'EXCEPT', 'ORDER',
])

type ReportScopeToken = { kind: 'word' | 'literal' | 'parameter' | 'open' | 'close' | 'other'; value: string }

function reportScopeTokens(sql: string): ReportScopeToken[] | null {
  const tokens: ReportScopeToken[] = []
  for (let offset = 0; offset < sql.length;) {
    const char = sql[offset]
    if (/\s/.test(char)) { offset += 1; continue }
    if (char === "'") {
      let end = offset + 1
      let closed = false
      while (end < sql.length) {
        if (sql[end] !== "'") { end += 1; continue }
        if (sql[end + 1] === "'") { end += 2; continue }
        end += 1
        closed = true
        break
      }
      if (!closed) return null
      tokens.push({ kind: 'literal', value: sql.slice(offset, end) })
      offset = end
      continue
    }
    if (char === '"' || char === '`' || char === '[' || char === ';' || char === '?'
      || sql.startsWith('--', offset) || sql.startsWith('/*', offset)) return null
    if (char === '@') {
      const match = /^@[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(offset))
      if (!match) return null
      tokens.push({ kind: 'parameter', value: match[0] })
      offset += match[0].length
      continue
    }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(offset))
    if (word) {
      tokens.push({ kind: 'word', value: word[0].toUpperCase() })
      offset += word[0].length
      continue
    }
    tokens.push({ kind: char === '(' ? 'open' : char === ')' ? 'close' : 'other', value: char })
    offset += 1
  }
  return tokens
}

function reportAtomicScopeSqlEligible(sql: string): boolean {
  const tokens = reportScopeTokens(sql)
  if (!tokens) return false
  const opens: number[] = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.kind === 'open') {
      const previous = tokens[index - 1]
      if (previous?.kind === 'literal' || previous?.kind === 'parameter') return false
      if (previous?.kind === 'word' && !REPORT_ATOMIC_PURE_FUNCTIONS.has(previous.value)
        && !REPORT_ATOMIC_GROUP_KEYWORDS.has(previous.value)) return false
      opens.push(index)
      continue
    }
    if (token.kind === 'close') {
      if (!opens.length) return false
      opens.pop()
      continue
    }
    if (token.kind !== 'word') continue
    if (REPORT_ATOMIC_BLOCKED_KEYWORDS.has(token.value)) return false
    if (token.value === 'SELECT') {
      const open = opens[opens.length - 1]
      const owner = open === undefined ? undefined : tokens[open - 1]
      if (open === undefined || index !== open + 1 || owner?.kind !== 'word'
        || (owner.value !== 'IN' && owner.value !== 'EXISTS')) return false
    }
  }
  return opens.length === 0
}

function rememberReportScopeProvenance(
  scope: SalesReportScalarScope,
  sql: string,
  params: Record<string, SalesReportScalarScopeValue>,
): void {
  REPORT_SCOPE_PROVENANCE.set(scope, Object.freeze({ sql, params: Object.freeze({ ...params }) }))
}

function reportAtomicScopeProvenanceEligible(
  scope: SalesReportScalarScope,
  captured: CapturedSalesReportScalarScope,
): boolean {
  const source = REPORT_SCOPE_PROVENANCE.get(scope)
  if (!source || captured.sql !== source.sql || Object.keys(captured.params).length !== Object.keys(source.params).length) return false
  if (!Object.keys(source.params).every(key => Object.hasOwn(captured.params, key) && Object.is(captured.params[key], source.params[key]))) return false
  return reportAtomicScopeSqlEligible(captured.sql)
}

function reportAtomicFiltersEligible(f: SalesFilters): boolean {
  return [f.startDate, f.endDate, f.startTime, f.endTime, f.createdFrom, f.createdTo]
    .every(value => value == null || value === '')
}

function reportDashboardDateFiltersEligible(f: SalesFilters): boolean {
  if (Object.getPrototypeOf(f) !== Object.prototype || Object.getOwnPropertySymbols(f).length) return false
  const supported = ['startDate', 'endDate', 'branchId', 'createdFrom', 'createdTo']
  for (const key of Object.getOwnPropertyNames(f)) {
    const descriptor = Object.getOwnPropertyDescriptor(f, key)
    if (!supported.includes(key) || !descriptor || !Object.hasOwn(descriptor, 'value')) return false
  }
  const date = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value + 'T00:00:00Z'))
    && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value
  if (!date(f.startDate) || !date(f.endDate) || f.startDate > f.endDate) return false
  if (f.branchId != null && typeof f.branchId !== 'string' && !Number.isSafeInteger(f.branchId)) return false
  const from = f.createdFrom, to = f.createdTo
  if (from == null && to == null) return true
  const instant = (value: unknown): value is string => typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) && shiftWindowBound(value) === value
  return instant(from) && instant(to) && from < to
}

// A sales-LIST filter (GET /api/sales/stats: `where` clauses over alias `s`
// plus their @params) as a report scope. Preserves the list's rich,
// server-built predicates, including the LEFT customer join and item-branch
// search. `where` starts with a '1=1' seed: with nothing else in it there is
// no filter, and returning a scope anyway would be a no-op
// `IN (... WHERE 1=1)` that still forces a full sales scan plus a
// temp-B-tree sort on every 2,000-row keyset page (all-time stats walk:
// 681 -> 48 ms on the seeded lab DB, identical rows; I4-2).
export function salesListFilterReportScope(where: string[], params: Record<string, unknown>, narrow = false): SalesReportScalarScope | undefined {
  if (!where.some((clause) => clause !== '1=1')) return undefined
  const { scopedWhere, scopedParams } = salesListScopedWhere(where, params)
  const sqlForAlias = (alias: string) => `${alias}.id IN (SELECT matched_sale.id FROM sales matched_sale LEFT JOIN customers c ON c.id=matched_sale.customer_id WHERE ${scopedWhere})`
  const scope: SalesReportScalarScope = (alias) => ({ sql: sqlForAlias(alias), params: scopedParams })
  rememberReportScopeProvenance(scope, sqlForAlias('s'), scopedParams)
  if (narrow) REPORT_SCOPE_NARROW.add(scope)
  return scope
}

/** The list's where clauses re-aliased for the matched_sale subquery, with their @params renamed into the reportScope_ namespace (shared by the scope builders below). */
function salesListScopedWhere(where: string[], params: Record<string, unknown>): { scopedWhere: string; scopedParams: Record<string, SalesReportScalarScopeValue> } {
  const scopedParams: Record<string, SalesReportScalarScopeValue> = {}
  const scopedWhere = where.join(' AND ').replace(/\bs\./g, 'matched_sale.').replace(/@([A-Za-z][A-Za-z0-9_]*)/g, (_match, key: string) => {
    const value = params[key]
    if (typeof value !== 'string' && typeof value !== 'number' && value !== null) throw new ReportMoneyPrecisionError('unsupported_row')
    scopedParams[`reportScope_${key}`] = value
    return `@reportScope_${key}`
  })
  return { scopedWhere, scopedParams }
}

/**
 * The most sale ids, and the most bytes of JSON text, a scope carries inline. D1 refuses a bound value over 2,000,000 bytes (lib/saleItemPricing.ts keeps its own well
 * under that) and every statement of every page, group and pass repeats the text, so a longer list keeps the subquery scope instead: exact, just not cheaper.
 * 50,000 ids is about 400 KB of text at 7-digit ids, three times the whole sales table of the shop today; 800,000 bytes holds it with room under the cap.
 */
export const REPORT_SCOPE_IDS_MAX = 50_000
export const REPORT_SCOPE_IDS_MAX_BYTES = 800_000
/** The bound value that carries a resolved id list (salesIdsScope); reportKeysetRows hands each page only the slice of it that page can return. */
const REPORT_SCOPE_IDS_PARAM = 'reportScope_ids'
/** A group pages on a sale id (its order expression is the sale id, plain or unary-plus): the only page cursor that is a position in the scope's id list. */
const REPORT_SALE_ID_ORDER = /^\+?s\.id$/
/**
 * The resolved ids of a keyset read, ascending, or null when the statement does not carry a resolved list (or one that is not strictly ascending safe integers: then the page keeps
 * the whole list, exact but not cheaper). With the whole list in every page, `s.id IN (SELECT value FROM json_each(@ids)) AND s.id > @after ORDER BY s.id LIMIT 2000` scans the list
 * (every element is a row read) and seeks every sale in it on EVERY page, so a match of N sales read about N*N/2000 rows: a broad search, or a match near the cap, cost as much as the
 * subquery the list replaced. Each page after the first carries only the ids it can still return (a slice sized at the density seen so far), so the walk reads each id about once.
 */
// The last list parsed: a request reads the same list in every group of both passes, and a parse of a list near the cap is not free on the Free plan's CPU budget.
let reportScopeIdsParsed: { json: string; ids: number[] | null } | null = null
function reportScopeIdSlices(selectSql: string, idExpr: string, params: Record<string, unknown>): number[] | null {
  const json = params[REPORT_SCOPE_IDS_PARAM]
  if (typeof json !== 'string' || !REPORT_SALE_ID_ORDER.test(idExpr) || !selectSql.includes(`json_each(@${REPORT_SCOPE_IDS_PARAM})`)) return null
  if (reportScopeIdsParsed?.json === json) return reportScopeIdsParsed.ids
  let ids: number[] | null = null
  try {
    const parsed: unknown = JSON.parse(json)
    if (Array.isArray(parsed)) {
      let previous = 0
      ids = parsed.every((id) => typeof id === 'number' && Number.isSafeInteger(id) && id > previous && ((previous = id), true)) ? parsed as number[] : null
    }
  } catch { ids = null }
  reportScopeIdsParsed = { json, ids }
  return ids
}
/** The index of the first id above `after`, searching `ids` (ascending) from `from`. */
function reportFirstIdAfter(ids: readonly number[], from: number, after: number): number {
  let low = from, high = ids.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (ids[middle] > after) high = middle
    else low = middle + 1
  }
  return low
}

/** A scope that is exactly this id set: `alias.id IN (SELECT value FROM json_each(@reportScope_ids))`, evaluated per statement without re-running a text match. */
function salesIdsScope(ids: readonly number[], json = JSON.stringify(ids)): SalesReportScalarScope {
  const scopedParams: Record<string, SalesReportScalarScopeValue> = { reportScope_ids: json }
  const sqlForAlias = (alias: string) => `${alias}.id IN (SELECT value FROM json_each(@reportScope_ids))`
  const scope: SalesReportScalarScope = (alias) => ({ sql: sqlForAlias(alias), params: scopedParams })
  rememberReportScopeProvenance(scope, sqlForAlias('s'), scopedParams)
  if (ids.length <= REPORT_NARROW_SCOPE_IDS_MAX) REPORT_SCOPE_NARROW.add(scope)
  return scope
}

/**
 * A list scope with the sales it matches resolved ONCE. The subquery scope (`s.id IN (SELECT matched_sale.id ... WHERE <filter>)`) re-runs the whole filter -- for a typed
 * search a text match over every sale and every line -- in each page of each group of each of the two passes (about 19 statements). Here ONE bounded statement, the scope's own
 * subquery with its own where text and params, reads the matching ids (sorted), and the passes test `id IN json_each(ids)` instead. The cohort is the same set (a sale is still
 * counted only if the reader's own window and status predicates also pass it).
 * A match of more than REPORT_SCOPE_IDS_MAX sales, or more JSON text than REPORT_SCOPE_IDS_MAX_BYTES, is never cut: the scope is returned unchanged and keeps the subquery.
 * Any scope that is not a list scope (none, or already an id list) is returned as it came. `ids` is the resolved set as JSON text (null when nothing was resolved) and `mark`
 * what readSalesReportTotalsPinned compares after the read: the write revisions of these sales, read in the statement that found them, and the restore state.
 */
// Only a typed search is worth resolving. A status, cashier, branch or user filter is served by an index inside every statement, so the subquery costs about what one resolve does and
// the two resolves (before and after the read) were a pure loss: `status=cancelled` over all time read 16,629 rows on the pre-lane route and 18,541 with them. The search text is the one
// predicate that scans every sale and every line per statement; its clause is the only one that names search_normalized.
const LIST_SCOPE_TEXT_SEARCH = /matched_sale\.search_normalized/
const LIST_SCOPE_SUBQUERY = /^s\.id IN \((SELECT matched_sale\.id FROM sales matched_sale LEFT JOIN customers c ON c\.id=matched_sale\.customer_id WHERE [\s\S]+)\)$/
/** Restores run without triggers, so no revision moves in one: the epoch they change and the mode they set stand in for it. */
const REPORT_SCOPE_STATE_SQL = "COALESCE((SELECT value FROM system_flags WHERE key='data_epoch'),'') || '|' || COALESCE((SELECT value FROM system_flags WHERE key='maintenance'),'')"
type ResolvedReportScope = { scope: SalesReportScalarScope | undefined; ids: string | null; mark: string }
async function resolveReportScopeIds(env: Env, scope: SalesReportScalarScope | undefined): Promise<ResolvedReportScope> {
  const unresolved = { scope, ids: null, mark: '' }
  if (!scope) return unresolved
  const captured = captureSalesReportScalarScope(scope)
  const subquery = captured ? LIST_SCOPE_SUBQUERY.exec(captured.sql) : null
  if (!captured || !subquery) return unresolved
  if (!LIST_SCOPE_TEXT_SEARCH.test(subquery[1])) return unresolved
  const [found, state] = await getDb(env).batch([
    { sql: `SELECT matched.id, COALESCE((SELECT v.revision FROM sale_write_revisions v WHERE v.sale_id = matched.id), 0) AS revision FROM (${subquery[1]} LIMIT @reportScopeLimit) matched`,
      params: { ...captured.params, reportScopeLimit: REPORT_SCOPE_IDS_MAX + 1 } },
    { sql: `SELECT ${REPORT_SCOPE_STATE_SQL} AS state`, params: {} },
  ])
  const rows = (found.results ?? []) as Array<{ id: unknown; revision: unknown }>
  if (rows.length > REPORT_SCOPE_IDS_MAX) return unresolved
  const ids = rows.map((row) => Number(row.id))
  if (ids.some((id) => !Number.isSafeInteger(id))) return unresolved
  ids.sort((a, b) => a - b)
  const json = JSON.stringify(ids)
  if (json.length > REPORT_SCOPE_IDS_MAX_BYTES) return unresolved
  const revisions = rows.reduce((sum, row) => sum + Number(row.revision), 0)
  return { scope: salesIdsScope(ids, json), ids: json, mark: `${revisions}|${(state.results as Array<{ state: string }>)[0].state}` }
}
async function reportScopeMark(env: Env, ids: string): Promise<string> {
  const row = await getDb(env).prepare(`SELECT COALESCE(SUM(v.revision), 0) AS revisions, ${REPORT_SCOPE_STATE_SQL} AS state FROM sale_write_revisions v WHERE v.sale_id IN (SELECT value FROM json_each(@ids))`)
    .get<{ revisions: number; state: string }>({ ids })
  return `${row?.revisions}|${row?.state}`
}

/**
 * The header totals through a resolved id list, kept coherent. The ids are read at one moment and the money at a later one. Every write to a sale, its lines, its returns, their
 * lines and its fees raises the sale's revision (migration 0120) and none ever lowers it: the same sum after the read means that no found sale changed in between, so the money
 * is that of the moment the sales were found, and the answer is the exact one of that moment, whatever happened to other sales. Another sum: the read is repeated once, then
 * refused as snapshot_changed (the refusal the two-pass reader already gives when its own passes disagree). This costs two rows a found sale, not the search a second time.
 * A scope that resolved to nothing (none, or kept as a subquery) evaluates its filter inside every statement, as before, and needs no check.
 */
async function readSalesReportTotalsPinned(
  env: Env,
  f: SalesFilters & { contactId?: number | string | null },
  scalarScope: SalesReportScalarScope | undefined,
): Promise<SalesReportTotalsResult> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const pinned = await resolveReportScopeIds(env, scalarScope)
    const report = await readSalesReportTotalsRouted(env, f, false, pinned.scope, { headerOnly: true })
    if (pinned.ids === null || await reportScopeMark(env, pinned.ids) === pinned.mark) return report
  }
  throw new ReportMoneyPrecisionError('snapshot_changed')
}

function captureSalesReportScalarScope(scope?: SalesReportScalarScope): CapturedSalesReportScalarScope | null {
  if (!scope) return null
  const captured = scope('s')
  if (!captured || typeof captured.sql !== 'string' || !captured.sql.trim()
    || captured.sql.includes(';') || captured.sql.includes('--') || captured.sql.includes('/*') || captured.sql.includes('?')) {
    throw new ReportMoneyPrecisionError('unsupported_row')
  }
  const params = captured.params
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new ReportMoneyPrecisionError('unsupported_row')
  const keys = Object.keys(params).sort()
  if (keys.some((key) => !/^reportScope_[A-Za-z][A-Za-z0-9_]*$/.test(key))) {
    throw new ReportMoneyPrecisionError('unsupported_row')
  }
  for (const key of keys) {
    const value = params[key]
    if (value !== null && typeof value !== 'string' && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw new ReportMoneyPrecisionError('unsupported_row')
    }
  }
  const placeholders = [...new Set([...captured.sql.matchAll(/@([A-Za-z_][A-Za-z0-9_]*)/g)].map((match) => match[1]))].sort()
  if (placeholders.length !== keys.length || placeholders.some((key, index) => key !== keys[index])
    || /(?:^|[^A-Za-z0-9_])[:$][A-Za-z_]/.test(captured.sql)) {
    throw new ReportMoneyPrecisionError('unsupported_row')
  }
  return Object.freeze({ sql: captured.sql.trim(), params: Object.freeze({ ...params }), narrow: REPORT_SCOPE_NARROW.has(scope) })
}

function applySalesReportScalarScope<T extends { sql: string; params: Record<string, unknown> }>(
  base: T,
  scope: CapturedSalesReportScalarScope | null,
): T {
  if (!scope) return base
  if (Object.keys(scope.params).some((key) => Object.hasOwn(base.params, key))) {
    throw new ReportMoneyPrecisionError('unsupported_row')
  }
  return { ...base, sql: `(${base.sql}) AND (${scope.sql})`, params: { ...base.params, ...scope.params } }
}

// Report generation calls this up to nine times per request (see the
// getSalesDayReport/getSalesPeriodSeries call sites below); each column set
// is memoized per isolate by schemaProbe.ts's shared helper instead of
// firing a fresh PRAGMA table_info() every time.
// The tables every report read probes (the legacy and the planned pass, the restore check). A cold isolate asks for all eight in ONE statement instead of
// eight PRAGMAs; a table the combined probe does not return falls back to its own PRAGMA (schemaProbe.prefetchTableColumns).
const REPORT_COLUMN_TABLES = ['system_flags', 'sales', 'sale_items', 'returns', 'return_items', 'fees', 'customers', 'delivery_contacts'] as const
export async function prefetchReportColumns(env: Env): Promise<void> {
  await prefetchTableColumns(getDb(env), REPORT_COLUMN_TABLES)
}
async function reportTableColumns(db: ReturnType<typeof getDb>, table: string): Promise<Set<string>> {
  if ((REPORT_COLUMN_TABLES as readonly string[]).includes(table)) await prefetchTableColumns(db, REPORT_COLUMN_TABLES)
  return tableColumnSet(db, table)
}

function reportRestoreValuesActive(rows: Array<{ value: unknown }>): boolean {
  return (rows || []).some((row) => {
    const raw = String(row.value ?? '').trim()
    if (raw.toLowerCase() === 'restore') return true
    try { return String((JSON.parse(raw) as { mode?: unknown }).mode || '').toLowerCase() === 'restore' } catch { return false }
  })
}

async function reportRestoreActive(db: ReturnType<typeof getDb>): Promise<boolean> {
  const columns = await reportTableColumns(db, 'system_flags')
  if (!columns.has('key') || !columns.has('value')) return false
  const rows = await db.prepare("SELECT value FROM system_flags WHERE key IN ('maintenance','maintenance_mode') ORDER BY key")
    .all<{ value: unknown }>()
  return reportRestoreValuesActive(rows || [])
}

async function assertReportReadable(db: ReturnType<typeof getDb>): Promise<void> {
  if (await reportRestoreActive(db)) throw new ReportMoneyPrecisionError('maintenance_restore')
}

async function reportKeysetRows(
  db: ReturnType<typeof getDb>,
  selectSql: string,
  idExpr: string,
  params: Record<string, unknown>,
  rowBudget: { count: number },
  maxReceipts?: number,
  // Keyset cursor to start from (exclusive); 0 = the start of the table.
  startAfterId = 0,
): Promise<ReportScalarRow[]> {
  const output: ReportScalarRow[] = []
  let afterId = startAfterId
  // A resolved id list is handed to each page as a slice (see reportScopeIdSlices). The first page carries the whole list (a match that fits one page, or a window that cuts most of it,
  // costs one statement exactly as before); after that a slice is the ids a page needs at the density seen so far, so the list is read about once in total, not once per page.
  const ids = reportScopeIdSlices(selectSql, idExpr, params)
  let start = ids ? reportFirstIdAfter(ids, 0, afterId) : 0
  let sliceLength = ids ? ids.length - start : 0
  for (;;) {
    const pageSize = maxReceipts === undefined ? REPORT_MONEY_PAGE_SIZE
      : Math.min(REPORT_MONEY_PAGE_SIZE, maxReceipts - output.length + 1)
    let pageParams = params
    let end = 0
    if (ids) {
      if (start >= ids.length) break
      end = Math.min(start + sliceLength, ids.length)
      pageParams = { ...params, [REPORT_SCOPE_IDS_PARAM]: JSON.stringify(ids.slice(start, end)) }
    }
    const page = await db.prepare(`${selectSql} AND ${idExpr} > @reportAfterId ORDER BY ${idExpr} LIMIT @reportPageSize`)
      .all<ReportScalarRow>({ ...pageParams, reportAfterId: afterId, reportPageSize: pageSize })
    if (!page?.length && !ids) break
    const rows = page ?? []
    if (maxReceipts !== undefined && output.length + rows.length > maxReceipts) throw new SalesReportExportTooLargeError()
    rowBudget.count += rows.length
    if (rows.length > REPORT_MONEY_PAGE_SIZE || rowBudget.count > REPORT_MONEY_MAX_ROWS) {
      throw new ReportMoneyPrecisionError('too_many_rows')
    }
    for (const row of rows) {
      const id = Number(row.id)
      if (!Number.isSafeInteger(id) || id <= afterId) throw new ReportMoneyPrecisionError('unsupported_row')
      afterId = id
      output.push(row)
    }
    if (!ids) {
      if (rows.length < pageSize) break
      continue
    }
    const sliceIds = end - start
    if (rows.length >= pageSize) {
      // The page stopped at its limit: the ids after the last row it returned are still to be read, and the ids it spent on pageSize rows say how many the next page needs.
      const next = reportFirstIdAfter(ids, start, afterId)
      sliceLength = Math.max(REPORT_MONEY_PAGE_SIZE, Math.ceil((next - start) * 1.25))
      start = next
    } else {
      // The whole slice was read and yielded rows.length rows: the next slice is sized for a page of rows at that density (no rows: everything left, in one statement).
      sliceLength = rows.length ? Math.max(REPORT_MONEY_PAGE_SIZE, Math.ceil(pageSize * sliceIds / rows.length * 1.25)) : ids.length
      start = end
    }
  }
  return output
}

// The report's sale-item read. The keyset walk drives from the sale_items
// rowid and probes `sales` per item, so on its own it visits every item ever
// sold even when the window holds one day of sales (I4-4). With a date or
// shift window, the matching items occupy a narrow id band: read that band's
// exact bounds first (sales through idx_sales_created_pg, their items through
// the covering idx_sale_items_sale_id_pg) and walk only inside it. The band
// is exact -- MIN/MAX over the very rows the walk keeps -- so the output is
// row-for-row identical. Without a window the band is the whole table and the
// bounds read is pure overhead, so the plain walk is kept (seeded lab DB:
// 1 day 30 -> 1.4 ms, 30 days 31 -> 8 ms, all-time unchanged at ~83 ms).
// `sale_id IN (...)` as the walk itself was measured and rejected: it
// re-sorts the whole match set on every 2,000-row page (all-time 83 -> 627 ms).
function reportFilterHasDateWindow(f: SalesFilters): boolean {
  return Boolean(f.startDate || f.endDate || shiftWindowBound(f.createdFrom) || shiftWindowBound(f.createdTo))
}

const REPORT_ITEM_PLAIN_FROM = 'FROM sale_items si NOT INDEXED CROSS JOIN sales s ON s.id=si.sale_id'
const REPORT_CUSTOMER_SCOPE_SUFFIX = ' AND (s.customer_id = @reportScope_customerId)'

// The customer report's scope is a plain customer_id column predicate (getCustomerSalesTotals), so its lines
// can be found from the customer's own sales instead of walking every line in the date window.
function readReportSaleItemsCustomer(
  primary: { sql: string; params: Record<string, unknown> },
  itemSelectSql: string,
): { customerId: unknown } | null {
  const customerId = primary.params.reportScope_customerId
  if (customerId === undefined || !primary.sql.endsWith(REPORT_CUSTOMER_SCOPE_SUFFIX)) return null
  if (!itemSelectSql.includes(REPORT_ITEM_PLAIN_FROM) || !itemSelectSql.startsWith('SELECT ')) return null
  return { customerId }
}

async function readReportCustomerSaleItems(
  db: ReturnType<typeof getDb>,
  f: SalesFilters,
  primary: { sql: string; params: Record<string, unknown> },
  rowBudget: { count: number },
  itemSelectSql: string,
): Promise<ReportScalarRow[]> {
  const fromCustomer = 'FROM sales s INDEXED BY idx_sales_customer_created CROSS JOIN sale_items si INDEXED BY idx_sale_items_sale_id_pg ON si.sale_id=s.id'
  const select = itemSelectSql.replace(REPORT_ITEM_PLAIN_FROM, fromCustomer)
    .replace(/^SELECT /, 'SELECT s.created_at AS report_cursor_at,si.sale_id AS report_cursor_sale,')
  // With a cursor, the window's own upper bounds on created_at are made non-sargable (+col): two upper bounds on one index column leave the planner to
  // seek from the window's, which would re-read every earlier page. The cursor stays the only upper bound; the same predicates still filter.
  const cursorSelect = select.replace(/\bs\.created_at (<=?) /g, '+s.created_at $1 ')
  const output: ReportScalarRow[] = []
  // Each page keys on the index order itself (the sale's created_at DESC then id, then the line id), so it reads only its own rows.
  // A NULL created_at sorts last in that index and cannot be compared, so those sales are a second pass keyed on (sale id, line id);
  // every date or shift window compares created_at, which a NULL never satisfies, so a windowed read has no second pass.
  for (const dated of reportFilterHasDateWindow(f) ? [true] : [true, false]) {
    let cursor: { at: unknown; sale: number; item: number } | null = null
    for (;;) {
      let keyset: string
      if (dated) keyset = cursor ? ' AND s.created_at <= @reportCursorAt AND (s.created_at < @reportCursorAt OR s.id > @reportCursorSale OR (s.id = @reportCursorSale AND si.id > @reportCursorItem))' : ' AND s.created_at IS NOT NULL'
      else keyset = cursor ? ' AND s.created_at IS NULL AND (s.id > @reportCursorSale OR (s.id = @reportCursorSale AND si.id > @reportCursorItem))' : ' AND s.created_at IS NULL'
      const order = dated ? 's.created_at DESC,s.id,si.id' : 's.id,si.id'
      const params: Record<string, unknown> = { ...primary.params, reportPageSize: REPORT_MONEY_PAGE_SIZE }
      if (cursor) { params.reportCursorSale = cursor.sale; params.reportCursorItem = cursor.item; if (dated) params.reportCursorAt = cursor.at }
      const rows = (await db.prepare(`${cursor && dated ? cursorSelect : select}${keyset} ORDER BY ${order} LIMIT @reportPageSize`).all<ReportScalarRow>(params)) ?? []
      rowBudget.count += rows.length
      if (rows.length > REPORT_MONEY_PAGE_SIZE || rowBudget.count > REPORT_MONEY_MAX_ROWS) throw new ReportMoneyPrecisionError('too_many_rows')
      for (const row of rows) {
        const { report_cursor_at: at, report_cursor_sale: sale, ...item } = row as ReportScalarRow & { report_cursor_at: unknown; report_cursor_sale: unknown }
        if (!Number.isSafeInteger(Number(item.id)) || !Number.isSafeInteger(Number(sale))) throw new ReportMoneyPrecisionError('unsupported_row')
        cursor = { at, sale: Number(sale), item: Number(item.id) }
        output.push(item as ReportScalarRow)
      }
      if (rows.length < REPORT_MONEY_PAGE_SIZE) break
    }
  }
  // Callers fold the lines by sale and keep their order inside a sale, so the id order of the old walk is restored here.
  return output.sort((left, right) => Number(left.id) - Number(right.id))
}

async function readReportSaleItems(
  db: ReturnType<typeof getDb>,
  f: SalesFilters,
  primary: { sql: string; params: Record<string, unknown> },
  rowBudget: { count: number },
  itemSelectSql: string,
): Promise<ReportScalarRow[]> {
  const customer = readReportSaleItemsCustomer(primary, itemSelectSql)
  if (customer) return readReportCustomerSaleItems(db, f, primary, rowBudget, itemSelectSql)
  if (!reportFilterHasDateWindow(f)) return reportKeysetRows(db, itemSelectSql, 'si.id', primary.params, rowBudget)
  // The band only has to CONTAIN the matching items (the walk below still filters by primary.sql), so it is read
  // from the report filter alone. Including a caller's scope subquery here nested it inside an expression that is
  // already near SQLite's depth limit (the Sales stats search) and made D1 refuse the statement.
  const bandWhere = whereActiveSales('s', f)
  const band = await db.prepare(`SELECT MIN(si.id) AS lo, MAX(si.id) AS hi FROM sale_items si
    WHERE si.sale_id IN (SELECT s.id FROM sales s WHERE ${bandWhere.sql})`).get<{ lo: number | null; hi: number | null }>(bandWhere.params)
  const lo = Number(band?.lo), hi = Number(band?.hi)
  if (band?.lo == null || band?.hi == null) return []
  if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || lo < 1 || hi < lo) throw new ReportMoneyPrecisionError('unsupported_row')
  return reportKeysetRows(db, `${itemSelectSql} AND si.id <= @reportItemIdMax`, 'si.id',
    { ...primary.params, reportItemIdMax: hi }, rowBudget, undefined, lo - 1)
}

function reportRowsEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return false
  return true
}

function reportSnapshotScalars(snapshot: SalesReportSnapshot): string[] {
  const rows = [`precision:${snapshot.precision_mode}`]
  for (const [kind, values] of [
    ['sales', snapshot.sales], ['void-sales', snapshot.voidSales], ['items', snapshot.items],
    ['returns', snapshot.returns], ['return-items', snapshot.returnItems], ['delivery-fees', snapshot.deliveryFees],
  ] as const) for (const value of values) rows.push(`${kind}:${JSON.stringify(value)}`)
  return rows
}

type ReportReadPurpose = 'full' | 'totals' | 'dashboard'

const REPORT_TOTALS_SALE_FIELDS = new Set([
  'id', 'sale_status', 'status_before_return', 'subtotal_usd', 'discount_usd', 'membership_discount_usd', 'tax_usd', 'total_usd',
  'delivery_fee_usd', 'delivery_fee_paid_by', 'delivery_actual_cost_usd', 'is_delivery', 'source_return_id',
  'amount_paid_usd', 'amount_paid_khr', 'exchange_rate', 'money_precision_version', 'calculated_total_usd',
  'rounding_adjustment_usd', 'delivery_has_linked_fee',
])
const REPORT_TOTALS_ITEM_FIELDS = new Set([
  'id', 'sale_id', 'quantity', 'total_usd', 'cost_price_usd', 'product_discount_usd', 'manual_discount_usd',
  'before_usd',
])
const REPORT_TOTALS_VOID_FIELDS = new Set(['id'])

function reportDashboardAllTimeProjectionEligible(f: SalesFilters): boolean {
  if (Object.getPrototypeOf(f) !== Object.prototype || Object.getOwnPropertySymbols(f).length) return false
  const supported = ['startDate', 'endDate', 'branchId', 'createdFrom', 'createdTo']
  for (const key of Object.getOwnPropertyNames(f)) {
    const descriptor = Object.getOwnPropertyDescriptor(f, key)
    if (!supported.includes(key) || !descriptor || !Object.hasOwn(descriptor, 'value')) return false
  }
  return reportAtomicFiltersEligible(f)
    && (f.branchId == null || typeof f.branchId === 'string' || Number.isSafeInteger(f.branchId))
}

const REPORT_DASHBOARD_OMITTED_HEADER_FIELDS = new Set([
  'cashier_id', 'cashier_name', 'customer_phone', 'receipt_number', 'delivery_contact_id', 'delivery_contact_name',
])

function reportSelectForPurpose(
  fields: Record<string, string>, purpose: ReportReadPurpose, totalsFields: ReadonlySet<string>,
  dashboardOmittedFields?: ReadonlySet<string>,
): { sql: string; columns: string[] } {
  const selected = Object.entries(fields).filter(([key]) => (purpose !== 'totals' || totalsFields.has(key))
    && (purpose !== 'dashboard' || !dashboardOmittedFields?.has(key)))
  return { sql: selected.map(([, sql]) => sql).join(','), columns: selected.map(([key]) => key) }
}

type ReportReadGroupKind = 'sales' | 'voidSales' | 'items' | 'returns' | 'returnItems' | 'deliveryFees'
type ReportReadGroups = Pick<SalesReportSnapshot, ReportReadGroupKind>
// The cancelled group keys its pages on a non-rowid expression: with `s.id > @after ORDER BY s.id` the planner walks the primary key of every sale (and, with table
// statistics, still does after the status test is a plain equality); with the unary plus it seeks idx_sales_status_created_pg for the few cancelled rows and sorts them.
const REPORT_VOID_ID_EXPR = '+s.id'
// An unscoped or broad-scoped report takes the plain status test and pages on `+s.id`; a narrow one (a filter's subquery or id list holds the few sales that matter) keeps
// the pre-lane wrapped test and plain `s.id`, so the planner probes the scope by rowid and never reads every cancelled sale in the window.
const reportStatusPredicate = (scope: CapturedSalesReportScalarScope | null) => ({ plainCancelled: !scope?.narrow })
const reportVoidIdExpr = (scope: CapturedSalesReportScalarScope | null) => scope?.narrow ? 's.id' : REPORT_VOID_ID_EXPR
type ReportReadGroup = { kind: ReportReadGroupKind; sql: string; idExpr: string; params: Record<string, unknown>; columns: string[] }
type ReportReadBand = { sql: string; params: Record<string, unknown> }
type ReportReadPlan = { groups: ReportReadGroup[]; primary: { sql: string; params: Record<string, unknown> }; preciseSales: boolean; preciseReturns: boolean; itemBand?: ReportReadBand }

function reportDashboardDateContextEligible(
  f: SalesFilters, includeDeliveryFees: boolean, scalarScope: CapturedSalesReportScalarScope | null,
  options: SalesReportReadOptions, purpose: ReportReadPurpose,
): boolean {
  return (purpose === 'full' || purpose === 'dashboard') && !includeDeliveryFees && scalarScope === null
    && Object.getPrototypeOf(options) === Object.prototype && Reflect.ownKeys(options).length === 0
    && reportDashboardDateFiltersEligible(f)
}

function reportDashboardProjectionContextEligible(
  f: SalesFilters, includeDeliveryFees: boolean, scalarScope: CapturedSalesReportScalarScope | null,
  options: SalesReportReadOptions, dashboardDateContext: boolean,
): boolean {
  if (dashboardDateContext) return reportDashboardDateContextEligible(f, includeDeliveryFees, scalarScope, options, 'dashboard')
  return !includeDeliveryFees && scalarScope === null
    && Object.getPrototypeOf(options) === Object.prototype && Reflect.ownKeys(options).length === 0
    && reportDashboardAllTimeProjectionEligible(f)
}

function reportEmptyGroups(): ReportReadGroups {
  return { sales: [], voidSales: [], items: [], returns: [], returnItems: [], deliveryFees: [] }
}

function reportSnapshotFromPlan(plan: ReportReadPlan, groups: ReportReadGroups): SalesReportSnapshot {
  const legacy = !plan.preciseSales || !plan.preciseReturns
    || groups.sales.some(row => Number(row.money_precision_version) === 0)
    || groups.returns.some(row => Number(row.money_precision_version) === 0)
  return { ...groups, precision_mode: legacy ? 'exact_recorded' : 'canonical_v1',
    row_count: Object.values(groups).reduce((sum, rows) => sum + rows.length, 0) }
}

async function buildSalesReportReadPlan(
  env: Env,
  f: SalesFilters & { contactId?: number | string | null },
  includeDeliveryFees: boolean,
  scalarScope: CapturedSalesReportScalarScope | null,
  options: SalesReportReadOptions,
  purpose: ReportReadPurpose,
  dashboardDateContext = false,
): Promise<ReportReadPlan> {
  if (purpose === 'dashboard' && !reportDashboardProjectionContextEligible(f, includeDeliveryFees, scalarScope, options, dashboardDateContext)) purpose = 'full'
  const datedDashboard = dashboardDateContext && reportDashboardDateContextEligible(f, includeDeliveryFees, scalarScope, options, purpose)
  const db = getDb(env)
  const salesColumns = await reportTableColumns(db, 'sales')
  const itemColumns = await reportTableColumns(db, 'sale_items')
  const returnColumns = await reportTableColumns(db, 'returns')
  const returnItemColumns = await reportTableColumns(db, 'return_items')
  const feeColumns = await reportTableColumns(db, 'fees')
  const customerColumns = await reportTableColumns(db, 'customers')
  const contactColumns = await reportTableColumns(db, 'delivery_contacts')
  const preciseSales = salesColumns.has('money_precision_version')
    && salesColumns.has('calculated_total_usd') && salesColumns.has('rounding_adjustment_usd')
  const preciseReturns = returnColumns.has('money_precision_version')
    && returnColumns.has('calculated_refund_usd') && returnColumns.has('rounding_adjustment_usd')
  // Never name 0158 columns in SQL prepared against a pre-0158 database.
  // Missing properties naturally select the version-0 exact-recorded path.
  const returnPrecision = preciseReturns
    ? ',r.money_precision_version,r.calculated_refund_usd,r.rounding_adjustment_usd'
    : ''
  const customerAnonymous = customerColumns.has('is_anonymous')
    ? 'COALESCE((SELECT is_anonymous FROM customers WHERE customers.id=s.customer_id),0)'
    : '0'
  const itemColumn = (name: string, fallback: string) => itemColumns.has(name) ? `si.${name}` : `${fallback} AS ${name}`
  const saleColumn = (name: string, fallback: string) => salesColumns.has(name) ? `s.${name}` : `${fallback} AS ${name}`
  const linkedDeliveryFee = feeColumns.has('sale_id') && feeColumns.has('fee_type')
    ? "EXISTS(SELECT 1 FROM fees WHERE fees.sale_id=s.id AND COALESCE(fees.fee_type,'')='delivery')" : '0'
  const primary = applySalesReportScalarScope(whereActiveSales('s', f, reportStatusPredicate(scalarScope)), scalarScope)
  const voids = applySalesReportScalarScope(whereActiveSales('s', { ...f, status: 'cancelled' }, reportStatusPredicate(scalarScope)), scalarScope)
  const groups: ReportReadGroup[] = []
  const saleSelect = reportSelectForPurpose({
    id: 's.id', created_at: 's.created_at', sale_status: 's.sale_status', status_before_return: saleColumn('status_before_return', 'NULL'),
    branch_id: 's.branch_id', branch_name: 's.branch_name', cashier_id: 's.cashier_id', cashier_name: 's.cashier_name',
    customer_id: 's.customer_id', customer_name: 's.customer_name', customer_phone: 's.customer_phone', receipt_number: 's.receipt_number',
    payment_method: 's.payment_method', customer_is_anonymous: `${customerAnonymous} AS customer_is_anonymous`,
    subtotal_usd: 's.subtotal_usd', discount_usd: 's.discount_usd', membership_discount_usd: 's.membership_discount_usd',
    tax_usd: 's.tax_usd', total_usd: 's.total_usd', delivery_fee_usd: 's.delivery_fee_usd', delivery_fee_paid_by: 's.delivery_fee_paid_by',
    delivery_actual_cost_usd: 's.delivery_actual_cost_usd', is_delivery: 's.is_delivery', source_return_id: 's.source_return_id',
    amount_paid_usd: 's.amount_paid_usd', amount_paid_khr: saleColumn('amount_paid_khr', '0'), exchange_rate: saleColumn('exchange_rate', 'NULL'),
    ...(preciseSales ? {
      money_precision_version: 's.money_precision_version', calculated_total_usd: 's.calculated_total_usd',
      rounding_adjustment_usd: 's.rounding_adjustment_usd',
    } : {}),
    delivery_contact_id: saleColumn('delivery_contact_id', 'NULL'), delivery_contact_name: saleColumn('delivery_contact_name', "''"),
    delivery_has_linked_fee: `${linkedDeliveryFee} AS delivery_has_linked_fee`,
  }, purpose, REPORT_TOTALS_SALE_FIELDS, REPORT_DASHBOARD_OMITTED_HEADER_FIELDS)
  const voidSelect = reportSelectForPurpose({
    id: 's.id', created_at: 's.created_at', sale_status: 's.sale_status', branch_id: 's.branch_id', branch_name: 's.branch_name',
    cashier_id: 's.cashier_id', cashier_name: 's.cashier_name', customer_id: 's.customer_id', customer_name: 's.customer_name',
    customer_phone: 's.customer_phone', payment_method: 's.payment_method', customer_is_anonymous: `${customerAnonymous} AS customer_is_anonymous`,
  }, purpose, REPORT_TOTALS_VOID_FIELDS, REPORT_DASHBOARD_OMITTED_HEADER_FIELDS)
  const itemSelect = reportSelectForPurpose({
    id: 'si.id', sale_id: 'si.sale_id', product_id: itemColumn('product_id', 'NULL'), product_name: itemColumn('product_name', "''"),
    quantity: 'si.quantity', total_usd: itemColumn('total_usd', '0'), cost_price_usd: 'si.cost_price_usd',
    product_discount_usd: reportNoDiscountAsNull(itemColumns, 'product_discount_usd'), manual_discount_usd: reportNoDiscountAsNull(itemColumns, 'manual_discount_usd'),
    before_usd: reportPriceBefore(itemColumns),
  }, purpose, REPORT_TOTALS_ITEM_FIELDS)
  groups.push({ kind: 'sales', sql: `SELECT ${saleSelect.sql}
    FROM sales s WHERE ${primary.sql}`, idExpr: 's.id', params: primary.params, columns: saleSelect.columns })
  if (options.maxReceipts === undefined) groups.push({ kind: 'voidSales', sql: `SELECT ${voidSelect.sql}
    FROM sales s WHERE ${voids.sql}`, idExpr: reportVoidIdExpr(scalarScope), params: voids.params, columns: voidSelect.columns })
  const itemFrom = datedDashboard ? 'sales s CROSS JOIN sale_items si ON si.sale_id=s.id'
    : 'sale_items si NOT INDEXED CROSS JOIN sales s ON s.id=si.sale_id'
  if (!options.headerOnly) groups.push({ kind: 'items', sql: `SELECT ${itemSelect.sql}
    FROM ${itemFrom} WHERE ${primary.sql}`,
    idExpr: 'si.id', params: primary.params, columns: itemSelect.columns })
  // The debt half of a refund (0260); absent columns read as a pre-0260 row.
  const returnDebt = returnColumns.has('owed_reduction_usd') && returnColumns.has('refund_currency') ? ',r.owed_reduction_usd,r.refund_currency' : ''
  const returnMethods = returnColumns.has('refund_payments') ? ',r.refund_payments,r.refund_rate' : ''
  groups.push({ kind: 'returns', sql: `SELECT r.id,r.sale_id,r.total_refund_usd,r.status,r.return_scope${returnDebt}${returnMethods}${returnPrecision}
    FROM returns r CROSS JOIN sales s ON s.id=r.sale_id WHERE r.sale_id IS NOT NULL
      AND COALESCE(r.status,'completed')<>'cancelled' AND COALESCE(r.return_scope,'customer')='customer'
      AND (${primary.sql})`, idExpr: 'r.id', params: primary.params,
    columns: ['id', 'sale_id', 'total_refund_usd', 'status', 'return_scope',
      ...(returnDebt ? ['owed_reduction_usd', 'refund_currency'] : []),
      ...(returnMethods ? ['refund_payments', 'refund_rate'] : []),
      ...(preciseReturns ? ['money_precision_version', 'calculated_refund_usd', 'rounding_adjustment_usd'] : [])] })
  const returnItemPrecision = returnItemColumns.has('refund_snapshot_json')
    ? ',ri.sale_item_id,ri.total_usd,ri.refund_snapshot_json'
    : ''
  groups.push({ kind: 'returnItems', sql: `SELECT ri.id,ri.return_id,ri.cost_price_usd,ri.quantity,ri.stock_action,ri.return_to_stock${returnItemPrecision}
    FROM return_items ri NOT INDEXED CROSS JOIN returns r ON r.id=ri.return_id CROSS JOIN sales s ON s.id=r.sale_id
      WHERE COALESCE(r.status,'completed')<>'cancelled'
        AND COALESCE(r.return_scope,'customer')='customer' AND (${primary.sql})`, idExpr: 'ri.id', params: primary.params,
    columns: ['id', 'return_id', 'cost_price_usd', 'quantity', 'stock_action', 'return_to_stock',
      ...(returnItemPrecision ? ['sale_item_id', 'total_usd', 'refund_snapshot_json'] : [])] })
  const deliveryFeeColumns = ['id', 'delivery_contact_id', 'amount_usd', 'amount_khr', 'created_at']
  if (includeDeliveryFees && deliveryFeeColumns.every((name) => feeColumns.has(name))) {
    const feeClauses = ['f.delivery_contact_id IS NOT NULL']
    const feeParams: Record<string, unknown> = {}
    const feeCreatedFrom = shiftWindowBound(f.createdFrom)
    const feeCreatedTo = shiftWindowBound(f.createdTo)
    if (feeCreatedFrom && feeCreatedTo) {
      feeClauses.push('datetime(f.created_at) >= @feeCreatedFrom', 'datetime(f.created_at) < @feeCreatedTo')
      feeParams.feeCreatedFrom = feeCreatedFrom
      feeParams.feeCreatedTo = feeCreatedTo
    } else {
      if (f.startDate && feeColumns.has('fee_date')) { feeClauses.push('f.fee_date >= @feeStartDate'); feeParams.feeStartDate = f.startDate }
      if (f.endDate && feeColumns.has('fee_date')) { feeClauses.push('f.fee_date <= @feeEndDate'); feeParams.feeEndDate = f.endDate }
    }
    if (f.branchId && feeColumns.has('branch_id')) { feeClauses.push('f.branch_id = @feeBranchId'); feeParams.feeBranchId = f.branchId }

    if (!feeCreatedFrom && !feeCreatedTo && isLocalRangeClock(String(f.startTime || '').trim()) && isLocalRangeClock(String(f.endTime || '').trim(), true)) {
      feeClauses.push(localTimeRangeClause('f.created_at').replaceAll('@startTime', '@feeStartTime').replaceAll('@endTime', '@feeEndTime'))
      feeParams.feeStartTime = String(f.startTime || '').trim()
      feeParams.feeEndTime = String(f.endTime || '').trim()
    }
    if (f.contactId != null && f.contactId !== '') {
      feeClauses.push('f.delivery_contact_id = @feeContactId')
      feeParams.feeContactId = f.contactId
    }
    const contactName = feeColumns.has('delivery_contact_name')
      ? "COALESCE(NULLIF(TRIM(f.delivery_contact_name),''),'')"
      : contactColumns.has('id') && contactColumns.has('name') ? "COALESCE(NULLIF(TRIM(dc.name),''),'')" : "''"
    const joinContacts = contactName.includes('dc.') ? 'LEFT JOIN delivery_contacts dc ON dc.id=f.delivery_contact_id' : ''
    groups.push({ kind: 'deliveryFees', sql: `SELECT f.id,f.delivery_contact_id,${contactName} AS delivery_contact_name,
        f.amount_usd,f.amount_khr,f.created_at
      FROM fees f ${joinContacts} WHERE ${feeClauses.join(' AND ')}`, idExpr: 'f.id', params: feeParams,
      columns: ['id', 'delivery_contact_id', 'delivery_contact_name', 'amount_usd', 'amount_khr', 'created_at'] })
  }
  const plan: ReportReadPlan = { groups, primary, preciseSales, preciseReturns }
  if (datedDashboard) plan.itemBand = {
    sql: `SELECT MIN(si.id) AS lo,MAX(si.id) AS hi FROM sales s
      CROSS JOIN sale_items si ON si.sale_id=s.id WHERE ${primary.sql}`, params: primary.params,
  }
  return plan
}

async function readSalesReportPass(
  env: Env, f: SalesFilters & { contactId?: number | string | null }, includeDeliveryFees: boolean,
  scalarScope: CapturedSalesReportScalarScope | null, options: SalesReportReadOptions, purpose: ReportReadPurpose,
): Promise<SalesReportSnapshot> {
  const db = getDb(env)
  const plan = await buildSalesReportReadPlan(env, f, includeDeliveryFees, scalarScope, options, purpose)
  const groups = reportEmptyGroups()
  const rowBudget = { count: 0 }
  for (const group of plan.groups) {
    groups[group.kind] = group.kind === 'items'
      ? await readReportSaleItems(db, f, plan.primary, rowBudget, group.sql)
      : await reportKeysetRows(db, group.sql, group.idExpr, group.params, rowBudget, group.kind === 'sales' ? options.maxReceipts : undefined)
  }
  return reportSnapshotFromPlan(plan, groups)
}

type ReportBatchStatement = { sql: string; params?: Record<string, unknown> }
type ReportTotalsPolicy = { maxRows: number; maxBytes: number; maxRowBytes: number; maxControlRowBytes: number }
const REPORT_TOTALS_POLICY: Readonly<ReportTotalsPolicy> = Object.freeze({
  maxRows: REPORT_MONEY_MAX_ROWS, maxBytes: 32 * 1024 * 1024, maxRowBytes: 1_800_000, maxControlRowBytes: 16 * 1024 * 1024,
})
const REPORT_TOTALS_FRAME_BYTES = 4096
const REPORT_FLAG_META_BYTES = 256
const REPORT_FLAG_MAX_ROWS = 100_000
const REPORT_FLAG_WHERE = "key IN ('maintenance','maintenance_mode')"
class ReportAtomicPlanUnsupported extends Error {}
class ReportAtomicResourceMiss extends Error {}
type ReportRestoreFlag = { key: string; kind: 'text' | 'blob'; bytes: ArrayBuffer }
type ReportRestoreState = { flags: ReportRestoreFlag[]; atomicSupported: boolean; firstRestoreChecked: true; flagRows: number; payloadUpper: number; bindUpper: number; postUpper: number; requestUpper: number; postRequestUpper: number }

function reportTotalsPolicy(input: ReportTotalsPolicy): ReportTotalsPolicy {
  for (const key of ['maxRows', 'maxBytes', 'maxRowBytes', 'maxControlRowBytes'] as const) {
    if (!Number.isSafeInteger(input[key]) || input[key] < 0 || input[key] > REPORT_TOTALS_POLICY[key]) throw new ReportAtomicPlanUnsupported()
  }
  return { ...input }
}

function reportGuardFailure(error: unknown, marker: string): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /bad JSON path|JSON path error/i.test(message) && message.includes(marker)
}

function reportJsonBytes(value: string): number { return new TextEncoder().encode(JSON.stringify(value)).byteLength }
function reportRowFraming(columns: readonly string[]): number {
  return 2 + Math.max(columns.length - 1, 0) + columns.reduce((sum, key) => sum + reportJsonBytes(key) + 1, 0)
}

function reportSqlScalarUpper(expression: string, rowKind: 'data' | 'control' = 'control'): string {
  const integerUpper = rowKind === 'data' ? 20 : 32
  const rawBytes = `length(CAST(${expression} AS BLOB))`
  const textUpper = rowKind === 'data'
    ? `2+(CASE WHEN instr(CAST(${expression} AS BLOB),x'00')=0 AND ${expression} NOT GLOB '*[^ -~]*'
      THEN ${rawBytes}+(${rawBytes}-length(CAST(replace(${expression},char(34),'') AS BLOB)))+(${rawBytes}-length(CAST(replace(${expression},char(92),'') AS BLOB)))
      ELSE 6*${rawBytes} END)`
    : `2+6*${rawBytes}`
  return `CASE typeof(${expression}) WHEN 'null' THEN 4 WHEN 'integer' THEN ${integerUpper} WHEN 'real' THEN 32
    WHEN 'text' THEN ${textUpper} WHEN 'blob' THEN 2+4*length(${expression})
    ELSE json_extract('[1]','$[report_totals_storage]') END`
}

function reportBindingUpper(value: unknown): number {
  if (value == null) return 4
  if (typeof value === 'string') return reportJsonBytes(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value).length
  if (value instanceof ArrayBuffer) return 2 + 4 * value.byteLength
  throw new ReportAtomicPlanUnsupported()
}

function reportStatementControlUpper(statement: ReportBatchStatement): number {
  const slots = new Map<string, number>()
  let bindings = 0
  const translated = statement.sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\r\n]*|\/\*[\s\S]*?\*\/|@(\w+)|(\?\d*)/g, (match, name: string | undefined, positional: string | undefined) => {
    if (positional !== undefined) throw new ReportAtomicPlanUnsupported()
    if (name === undefined) return match
    let slot = slots.get(name)
    if (slot === undefined) {
      slot = slots.size + 1
      slots.set(name, slot)
      bindings += reportBindingUpper(statement.params?.[name] ?? null) + 16
    }
    return `?${slot}`
  })
  if (slots.size > 100 || new TextEncoder().encode(translated).byteLength > 100_000) throw new ReportAtomicPlanUnsupported()
  return reportJsonBytes(translated) + bindings + 64
}

function reportBatchRows(result: D1Result | undefined): Record<string, unknown>[] {
  if (!result || result.success !== true || !Array.isArray(result.results)) throw new ReportMoneyPrecisionError('unsupported_row')
  return result.results as Record<string, unknown>[]
}

function reportBatchSingleRow(result: D1Result | undefined): Record<string, unknown> {
  const rows = reportBatchRows(result)
  if (rows.length !== 1 || !rows[0] || typeof rows[0] !== 'object' || Array.isArray(rows[0])) throw new ReportMoneyPrecisionError('unsupported_row')
  return rows[0]
}

function reportNonnegativeInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new ReportMoneyPrecisionError('unsupported_row')
  return value
}

function reportFlagBuffer(value: unknown, length: number): ArrayBuffer {
  if (!reportRestoreBlobSupported(value)) throw new ReportMoneyPrecisionError('unsupported_row')
  let source: Uint8Array
  if (value instanceof ArrayBuffer) source = new Uint8Array(value)
  else if (ArrayBuffer.isView(value)) source = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  else if (Array.isArray(value) && value.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255)) source = Uint8Array.from(value)
  else throw new ReportMoneyPrecisionError('unsupported_row')
  if (source.byteLength !== length) throw new ReportMoneyPrecisionError('unsupported_row')
  const copy = new Uint8Array(length)
  copy.set(source)
  return copy.buffer
}

function reportRestoreStatements(maxBytes: number, capture: boolean, policy: ReportTotalsPolicy, postRequestReserve = 0): ReportBatchStatement[] {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > policy.maxBytes) throw new ReportAtomicPlanUnsupported()
  if (!Number.isSafeInteger(postRequestReserve) || postRequestReserve < 0 || postRequestReserve > REPORT_TOTALS_POLICY.maxBytes) throw new ReportAtomicPlanUnsupported()
  const size = 'length(CAST(value AS BLOB))'
  const valueRow = `${reportRowFraming(['value'])}+(${reportSqlScalarUpper('value')})`
  const tokenRow = `${reportRowFraming(['key', 'storage_type', 'raw_bytes', 'byte_length'])}+(2+6*length(CAST(key AS BLOB)))+6+(2+4*${size})+32`
  const nativeRow = capture ? `COALESCE(SUM(CASE WHEN length(CAST(key AS BLOB))+${size}+64>2000000 THEN 1 ELSE 0 END),0)` : '0'
  const summary = `SELECT COUNT(*) n,COUNT(DISTINCT key) unique_n,COALESCE(SUM(${valueRow}),0) v,COALESCE(SUM(${tokenRow}),0) t,
      COALESCE(MAX(${valueRow}),0) vmax,COALESCE(MAX(${tokenRow}),0) tmax,
      COALESCE(SUM((2+6*length(CAST(key AS BLOB)))+6+(2+4*${size})+64),0) b,
      COALESCE(SUM(CASE WHEN typeof(value) IN ('text','blob') THEN 0 ELSE 1 END),0) bad,
      COALESCE(SUM(CASE WHEN CAST(key AS BLOB) IN (CAST('maintenance' AS BLOB),CAST('maintenance_mode' AS BLOB)) THEN 0 ELSE 1 END),0) bad_key,
      ${nativeRow} native_over FROM system_flags WHERE ${REPORT_FLAG_WHERE}`
  const supported = capture ? '(n<=2 AND unique_n=n AND bad=0 AND bad_key=0 AND native_over=0)' : '0'
  const values = `2+v+MAX(n-1,0)+${REPORT_FLAG_META_BYTES}`
  const payload = capture ? `(${values})+CASE WHEN ${supported} THEN 2+t+MAX(n-1,0) ELSE 2 END` : values
  const bind = capture ? `CASE WHEN ${supported} THEN b ELSE 0 END` : '0'
  const post = capture ? `CASE WHEN ${supported} THEN (${values}) ELSE 0 END` : '0'
  const reserve = capture ? `CASE WHEN ${supported} THEN ${postRequestReserve} ELSE 0 END` : '0'
  const largest = capture ? `CASE WHEN ${supported} THEN MAX(vmax,tmax) ELSE vmax END` : 'vmax'
  const total = capture ? `(${payload})+(${bind})+(${post})+(${reserve})+${REPORT_TOTALS_FRAME_BYTES}` : payload
  const guard: ReportBatchStatement = { sql: `SELECT CASE WHEN n>${REPORT_FLAG_MAX_ROWS} THEN json_extract('[1]','$[report_flags_rows]')
      WHEN (${total})>${maxBytes} OR (${largest})>${policy.maxControlRowBytes} THEN json_extract('[1]','$[report_flags_bytes]') ELSE 1 END AS allowed,
      CASE WHEN ${supported} THEN 1 ELSE 0 END AS atomic_supported,
      n AS flag_rows,(${payload}) AS payload_upper,(${bind}) AS bind_upper,(${post}) AS post_upper FROM (${summary})` }
  const statements = [guard, { sql: `SELECT value FROM system_flags WHERE ${REPORT_FLAG_WHERE} ORDER BY key` }]
  if (capture) statements.push({ sql: `SELECT key,typeof(value) AS storage_type,CAST(value AS BLOB) AS raw_bytes,
    length(CAST(value AS BLOB)) AS byte_length FROM system_flags WHERE ${REPORT_FLAG_WHERE}
      AND (SELECT CASE WHEN ${supported} THEN 1 ELSE 0 END FROM (${summary}))=1 ORDER BY key` })
  return statements
}

function reportRestoreBlobSupported(value: unknown): boolean {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return true
  if (!Array.isArray(value)) return false
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index) || !Number.isInteger(value[index]) || value[index] < 0 || value[index] > 255) return false
  }
  return true
}

function reportRestoreValueSupported(value: unknown): boolean {
  if (value === null || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value)
  return reportRestoreBlobSupported(value)
}

async function readBoundedReportRestoreState(
  db: ReturnType<typeof getDb>, maxBytes: number, capture: boolean, policy: ReportTotalsPolicy,
  resourceBehavior: 'refuse' | 'fallback' = 'refuse',
): Promise<ReportRestoreState | null> {
  const columns = await reportTableColumns(db, 'system_flags')
  if (!columns.has('key') || !columns.has('value')) return null
  const postRequestUpper = capture
    ? reportRestoreStatements(policy.maxBytes, false, policy).reduce((sum, statement) => sum + reportStatementControlUpper(statement), 0) + 128 : 0
  const requestUpper = reportRestoreStatements(maxBytes, capture, policy, postRequestUpper).reduce((sum, statement) => sum + reportStatementControlUpper(statement), 0) + 128
  const payloadBudget = maxBytes - requestUpper
  if (payloadBudget < 0) throw new ReportMoneyPrecisionError('too_many_rows')
  const statements = reportRestoreStatements(payloadBudget, capture, policy, postRequestUpper)
  if (statements.reduce((sum, statement) => sum + reportStatementControlUpper(statement), 0) > requestUpper) throw new ReportAtomicPlanUnsupported()
  let results: D1Result[]
  try { results = await db.batch(statements) } catch (error) {
    if (reportGuardFailure(error, 'report_flags_bytes') || reportGuardFailure(error, 'report_flags_rows')) {
      if (resourceBehavior === 'fallback') throw new ReportAtomicResourceMiss()
      throw new ReportMoneyPrecisionError('too_many_rows')
    }
    throw error
  }
  if (results.length !== statements.length) throw new ReportMoneyPrecisionError('unsupported_row')
  const admission = reportBatchSingleRow(results[0])
  if (!admission || admission.allowed !== 1) throw new ReportMoneyPrecisionError('unsupported_row')
  const count = reportNonnegativeInteger(admission.flag_rows)
  if (count > REPORT_FLAG_MAX_ROWS || (admission.atomic_supported !== 0 && admission.atomic_supported !== 1)) throw new ReportMoneyPrecisionError('unsupported_row')
  const atomicSupported = capture && admission.atomic_supported === 1
  const values = reportBatchRows(results[1])
  if (values.length !== count || values.some(row => !row || typeof row !== 'object' || Array.isArray(row) || !Object.hasOwn(row, 'value') || !reportRestoreValueSupported(row.value))) throw new ReportMoneyPrecisionError('unsupported_row')
  const flags: ReportRestoreFlag[] = []
  if (capture) {
    const tokens = reportBatchRows(results[2])
    if (tokens.length !== (atomicSupported ? count : 0) || (atomicSupported && count > 2)) throw new ReportMoneyPrecisionError('unsupported_row')
    const seen = new Set<string>()
    for (let index = 0; index < tokens.length; index += 1) {
      const row = tokens[index]
      if (typeof row.key !== 'string' || !['maintenance', 'maintenance_mode'].includes(row.key)
        || (row.storage_type !== 'text' && row.storage_type !== 'blob')) throw new ReportMoneyPrecisionError('unsupported_row')
      if (seen.has(row.key)) throw new ReportMoneyPrecisionError('unsupported_row')
      seen.add(row.key)
      if (row.storage_type === 'text' && typeof values[index].value !== 'string') throw new ReportMoneyPrecisionError('unsupported_row')
      if (row.storage_type === 'blob' && !reportRestoreBlobSupported(values[index].value)) throw new ReportMoneyPrecisionError('unsupported_row')
      flags.push({ key: row.key, kind: row.storage_type, bytes: reportFlagBuffer(row.raw_bytes, reportNonnegativeInteger(row.byte_length)) })
    }
  }
  if (reportRestoreValuesActive(values as Array<{ value: unknown }>)) throw new ReportMoneyPrecisionError('maintenance_restore')
  return { flags, atomicSupported, firstRestoreChecked: true, flagRows: count,
    payloadUpper: reportNonnegativeInteger(admission.payload_upper), bindUpper: reportNonnegativeInteger(admission.bind_upper), postUpper: reportNonnegativeInteger(admission.post_upper),
    requestUpper, postRequestUpper: atomicSupported ? postRequestUpper : 0 }
}

function reportRestoreFence(state: ReportRestoreState): ReportBatchStatement {
  const params: Record<string, unknown> = {}
  const matches = state.flags.map((flag, index) => {
    params[`flagKey${index}`] = flag.key
    params[`flagKind${index}`] = flag.kind
    params[`flagBytes${index}`] = flag.bytes
    return `(key=@flagKey${index} AND typeof(value)=@flagKind${index} AND CAST(value AS BLOB) IS @flagBytes${index})`
  })
  return { sql: `SELECT CASE WHEN (SELECT COUNT(*) FROM system_flags WHERE ${REPORT_FLAG_WHERE})=${state.flags.length}
    AND NOT EXISTS(SELECT 1 FROM system_flags WHERE ${REPORT_FLAG_WHERE} AND NOT(${matches.join(' OR ') || '0'}))
    THEN 1 ELSE json_extract('[1]','$[report_restore_state_changed]') END AS allowed`, params }
}

function reportNamespacePlans(
  groups: readonly ReportReadGroup[], itemBand?: ReportReadBand,
): { groups: ReportReadGroup[]; params: Record<string, unknown>; itemBand?: string } {
  const values: unknown[] = []
  const params: Record<string, unknown> = {}
  const remap = (sql: string, bindings: Record<string, unknown>) => sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\r\n]*|\/\*[\s\S]*?\*\/|@(\w+)|(\?\d*)/g, (match, name: string | undefined, positional: string | undefined) => {
    if (positional !== undefined) throw new ReportAtomicPlanUnsupported()
    if (name === undefined) return match
    const value = bindings[name] ?? null
    let index = values.findIndex(known => Object.is(known, value))
    if (index < 0) { index = values.length; values.push(value); params[`reportBound${index}`] = value }
    return `@reportBound${index}`
  })
  const remapped = groups.map(group => ({ ...group, sql: remap(group.sql, group.params) }))
  if (itemBand) return { groups: remapped, params, itemBand: remap(itemBand.sql, itemBand.params) }
  return { groups: remapped, params }
}

function reportTotalsBatchStatements(plan: ReportReadPlan, state: ReportRestoreState, options: SalesReportReadOptions, policy: ReportTotalsPolicy) {
  policy = reportTotalsPolicy(policy)
  const named = reportNamespacePlans(plan.groups, plan.itemBand)
  const summaries = named.groups.map(group => {
    const values = group.columns.map(key => key === 'delivery_has_linked_fee' && group.kind === 'sales' ? '1' : reportSqlScalarUpper(`q."${key}"`, 'data'))
    const row = `${reportRowFraming(group.columns)}+${values.join('+')}`
    const bandColumn = plan.itemBand ? ',0 AS invalid_item_band' : ''
    const summary = `SELECT '${group.kind}' kind,COUNT(*) n,COALESCE(SUM(b),0) bytes,COALESCE(MAX(b),0) largest${bandColumn} FROM
      (SELECT ${row} b FROM (${group.sql} AND ${group.idExpr}>0 LIMIT ${policy.maxRows + 1}) q)`
    if (!plan.itemBand || group.kind !== 'items') return summary
    return `SELECT sized.kind,sized.n,sized.bytes,sized.largest,
      CASE WHEN band.lo IS NULL OR band.hi IS NULL THEN 0
        WHEN typeof(band.lo)<>'integer' OR typeof(band.hi)<>'integer'
          OR band.lo<1 OR band.hi<band.lo OR band.lo>9007199254740991 OR band.hi>9007199254740991
        THEN 1 ELSE 0 END AS invalid_item_band
      FROM (${summary}) sized CROSS JOIN (${named.itemBand}) band`
  })
  let summaryLevel = summaries
  while (summaryLevel.length > 5) {
    const chunks: string[] = []
    for (let index = 0; index < summaryLevel.length; index += 5) {
      chunks.push(`SELECT * FROM (${summaryLevel.slice(index, index + 5).join(' UNION ALL ')})`)
    }
    summaryLevel = chunks
  }
  const summarySql = summaryLevel.join(' UNION ALL ')
  const details: ReportBatchStatement[] = plan.groups.map(group => {
    // Unary plus preserves ID order while allowing dated headers to use the date index.
    const orderExpr = plan.itemBand && (group.kind === 'sales' || group.kind === 'voidSales') ? `+${group.idExpr}` : group.idExpr
    return { sql: `${group.sql} AND ${group.idExpr}>0 ORDER BY ${orderExpr} LIMIT ${policy.maxRows + 1}`, params: group.params }
  })
  const fence = reportRestoreFence(state)
  const baseControl = reportStatementControlUpper(fence) + details.reduce((sum, statement) => sum + reportStatementControlUpper(statement), 0)
    + state.payloadUpper + state.requestUpper + REPORT_TOTALS_FRAME_BYTES
  const arrays = `SUM(bytes+2+MAX(n-1,0))+${2 + Math.max(plan.groups.length - 1, 0)}`
  const counts = ['sales', 'voidSales', 'items', 'returns', 'returnItems', 'deliveryFees'].map(kind => `SUM(CASE WHEN kind='${kind}' THEN n ELSE 0 END) AS rows_${kind}`).join(',')
  const receipt = options.maxReceipts === undefined ? '' : `WHEN SUM(CASE WHEN kind='sales' THEN n ELSE 0 END)>${options.maxReceipts} THEN json_extract('[1]','$[report_totals_receipts]')`
  const bandGuard = plan.itemBand ? `
      WHEN SUM(CASE WHEN kind IN ('sales','voidSales') THEN n ELSE 0 END)>${policy.maxRows}
        THEN json_extract('[1]','$[report_totals_rows]')
      WHEN SUM(invalid_item_band)>0 THEN json_extract('[1]','$[report_totals_storage]')` : ''
  const make = (control: number): ReportBatchStatement => ({ sql: `SELECT CASE ${receipt}${bandGuard}
      WHEN SUM(n)>${policy.maxRows} THEN json_extract('[1]','$[report_totals_rows]')
      WHEN (${arrays})+${control}+${state.postUpper}+${state.postRequestUpper}>${policy.maxBytes} OR MAX(largest)>${policy.maxRowBytes}
        THEN json_extract('[1]','$[report_totals_bytes]') ELSE 1 END AS allowed,
      SUM(n) AS data_rows,(${arrays}) AS detail_upper,${counts} FROM (${summarySql})`, params: named.params })
  const allowance = reportStatementControlUpper(make(baseControl)) + 128
  const control = baseControl + allowance
  const admission = make(control)
  if (reportStatementControlUpper(admission) > allowance) throw new ReportAtomicPlanUnsupported()
  const statements = [fence, admission, ...details]
  return { statements, control, postBudget(detailUpper: number) { return policy.maxBytes - control - detailUpper } }
}

async function readSalesReportAtomicTotalsSnapshot(
  env: Env, f: SalesFilters & { contactId?: number | string | null }, includeDeliveryFees: boolean,
  capturedScope: CapturedSalesReportScalarScope | null, options: SalesReportReadOptions, purpose: ReportReadPurpose,
  dashboardDateContext = false,
): Promise<SalesReportSnapshot> {
  const fullFamily = purpose !== 'totals'
  const fallbackPurpose: ReportReadPurpose = purpose === 'dashboard' ? 'full' : purpose
  if (purpose === 'dashboard' && !reportDashboardProjectionContextEligible(f, includeDeliveryFees, capturedScope, options, dashboardDateContext)) {
    return readSalesReportCapturedSnapshot(env, f, includeDeliveryFees, capturedScope, options, fallbackPurpose)
  }
  if (dashboardDateContext && !reportDashboardDateContextEligible(f, includeDeliveryFees, capturedScope, options, purpose)) {
    return readSalesReportCapturedSnapshot(env, f, includeDeliveryFees, capturedScope, options, fallbackPurpose)
  }
  const db = getDb(env)
  const policy = reportTotalsPolicy(REPORT_TOTALS_POLICY)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let state: ReportRestoreState | null
    try { state = await readBoundedReportRestoreState(db, policy.maxBytes, true, policy, fullFamily ? 'fallback' : 'refuse') } catch (error) {
      if (fullFamily && error instanceof ReportAtomicResourceMiss) return readSalesReportCapturedSnapshot(env, f, includeDeliveryFees, capturedScope, options, fallbackPurpose, false)
      throw error
    }
    if (!state) return readSalesReportCapturedSnapshot(env, f, includeDeliveryFees, capturedScope, options, fallbackPurpose)
    if (!state.atomicSupported) return readSalesReportCapturedSnapshot(env, f, includeDeliveryFees, capturedScope, options, fallbackPurpose, state.firstRestoreChecked)
    const plan = await buildSalesReportReadPlan(env, f, includeDeliveryFees, capturedScope, options, purpose, dashboardDateContext)
    let batch: ReturnType<typeof reportTotalsBatchStatements>
    try { batch = reportTotalsBatchStatements(plan, state, options, policy) } catch (error) {
      if (error instanceof ReportAtomicPlanUnsupported) return readSalesReportCapturedSnapshot(env, f, includeDeliveryFees, capturedScope, options, fallbackPurpose, state.firstRestoreChecked)
      throw error
    }
    let results: D1Result[]
    try { results = await db.batch(batch.statements) } catch (error) {
      if (reportGuardFailure(error, 'report_restore_state_changed')) continue
      if (reportGuardFailure(error, 'report_totals_receipts')) throw new SalesReportExportTooLargeError()
      if (reportGuardFailure(error, 'report_totals_rows')) throw new ReportMoneyPrecisionError('too_many_rows')
      if (fullFamily && reportGuardFailure(error, 'report_totals_bytes')) return readSalesReportCapturedSnapshot(env, f, includeDeliveryFees, capturedScope, options, fallbackPurpose, state.firstRestoreChecked)
      if (reportGuardFailure(error, 'report_totals_bytes')) throw new ReportMoneyPrecisionError('too_many_rows')
      if (reportGuardFailure(error, 'report_totals_storage')) throw new ReportMoneyPrecisionError('unsupported_row')
      throw error
    }
    if (results.length !== batch.statements.length || reportBatchSingleRow(results[0]).allowed !== 1) throw new ReportMoneyPrecisionError('unsupported_row')
    const admission = reportBatchSingleRow(results[1])
    if (!admission || admission.allowed !== 1) throw new ReportMoneyPrecisionError('unsupported_row')
    const groups = reportEmptyGroups()
    for (let index = 0; index < plan.groups.length; index += 1) {
      const group = plan.groups[index]
      const rows = reportBatchRows(results[index + 2]) as ReportScalarRow[]
      if (rows.length !== reportNonnegativeInteger(admission[`rows_${group.kind}`])) throw new ReportMoneyPrecisionError('unsupported_row')
      let previous = 0
      for (const row of rows) {
        const id = Number(row.id)
        if (!Number.isSafeInteger(id) || id <= previous) throw new ReportMoneyPrecisionError('unsupported_row')
        previous = id
      }
      groups[group.kind] = rows
    }
    const snapshot = reportSnapshotFromPlan(plan, groups)
    if (snapshot.row_count !== reportNonnegativeInteger(admission.data_rows) || snapshot.row_count > policy.maxRows) throw new ReportMoneyPrecisionError('unsupported_row')
    let post: ReportRestoreState | null
    try { post = await readBoundedReportRestoreState(db, batch.postBudget(reportNonnegativeInteger(admission.detail_upper)), false, policy, fullFamily ? 'fallback' : 'refuse') } catch (error) {
      if (fullFamily && error instanceof ReportAtomicResourceMiss) return readSalesReportCapturedSnapshot(env, f, includeDeliveryFees, capturedScope, options, fallbackPurpose, false)
      throw error
    }
    if (!post) continue
    return snapshot
  }
  throw new ReportMoneyPrecisionError('snapshot_changed')
}


function validateReportReadOptions(options: SalesReportReadOptions): void {
  if (options.maxReceipts !== undefined && (!Number.isSafeInteger(options.maxReceipts)
    || options.maxReceipts < 1 || options.maxReceipts > 10_000)) throw new SalesReportExportTooLargeError()
}

async function readSalesReportSnapshotForPurpose(
  env: Env, f: SalesFilters & { contactId?: number | string | null }, includeDeliveryFees: boolean,
  scalarScope: SalesReportScalarScope | undefined, options: SalesReportReadOptions, purpose: ReportReadPurpose,
): Promise<SalesReportSnapshot> {
  validateReportReadOptions(options)
  const capturedScope = captureSalesReportScalarScope(scalarScope)
  return readSalesReportCapturedSnapshot(env, f, includeDeliveryFees, capturedScope, options, purpose)
}

/** Full readers and unsupported atomic scopes retain both scalar passes. */
async function readSalesReportCapturedSnapshot(
  env: Env, f: SalesFilters & { contactId?: number | string | null }, includeDeliveryFees: boolean,
  capturedScope: CapturedSalesReportScalarScope | null, options: SalesReportReadOptions, purpose: ReportReadPurpose,
  initialRestoreChecked = false,
): Promise<SalesReportSnapshot> {
  const db = getDb(env)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt !== 0 || !initialRestoreChecked) await assertReportReadable(db)
    const first = await readSalesReportPass(env, f, includeDeliveryFees, capturedScope, options, purpose)
    await assertReportReadable(db)
    const second = await readSalesReportPass(env, f, includeDeliveryFees, capturedScope, options, purpose)
    await assertReportReadable(db)
    if (reportRowsEqual(reportSnapshotScalars(first), reportSnapshotScalars(second))) return first
  }
  throw new ReportMoneyPrecisionError('snapshot_changed')
}

async function readSalesReportPassLegacy(
  env: Env,
  f: SalesFilters & { contactId?: number | string | null },
  includeDeliveryFees: boolean,
  scalarScope: CapturedSalesReportScalarScope | null,
  options: SalesReportReadOptions,
): Promise<SalesReportSnapshot> {
  const db = getDb(env)
  const salesColumns = await reportTableColumns(db, 'sales')
  const itemColumns = await reportTableColumns(db, 'sale_items')
  const returnColumns = await reportTableColumns(db, 'returns')
  const returnItemColumns = await reportTableColumns(db, 'return_items')
  const feeColumns = await reportTableColumns(db, 'fees')
  const customerColumns = await reportTableColumns(db, 'customers')
  const contactColumns = await reportTableColumns(db, 'delivery_contacts')
  const preciseSales = salesColumns.has('money_precision_version')
    && salesColumns.has('calculated_total_usd') && salesColumns.has('rounding_adjustment_usd')
  const preciseReturns = returnColumns.has('money_precision_version')
    && returnColumns.has('calculated_refund_usd') && returnColumns.has('rounding_adjustment_usd')
  // Never name 0158 columns in SQL prepared against a pre-0158 database.
  // Missing properties naturally select the version-0 exact-recorded path.
  const salePrecision = preciseSales
    ? ',s.money_precision_version,s.calculated_total_usd,s.rounding_adjustment_usd'
    : ''
  const returnPrecision = preciseReturns
    ? ',r.money_precision_version,r.calculated_refund_usd,r.rounding_adjustment_usd'
    : ''
  const customerAnonymous = customerColumns.has('is_anonymous')
    ? 'COALESCE((SELECT is_anonymous FROM customers WHERE customers.id=s.customer_id),0)'
    : '0'
  const itemColumn = (name: string, fallback: string) => itemColumns.has(name) ? `si.${name}` : `${fallback} AS ${name}`
  const saleColumn = (name: string, fallback: string) => salesColumns.has(name) ? `s.${name}` : `${fallback} AS ${name}`
  const linkedDeliveryFee = feeColumns.has('sale_id') && feeColumns.has('fee_type')
    ? "EXISTS(SELECT 1 FROM fees WHERE fees.sale_id=s.id AND COALESCE(fees.fee_type,'')='delivery')" : '0'
  const primary = applySalesReportScalarScope(whereActiveSales('s', f, reportStatusPredicate(scalarScope)), scalarScope)
  const voids = applySalesReportScalarScope(whereActiveSales('s', { ...f, status: 'cancelled' }, reportStatusPredicate(scalarScope)), scalarScope)
  const rowBudget = { count: 0 }
  const sales = await reportKeysetRows(db, `SELECT s.id,s.created_at,s.sale_status,${saleColumn('status_before_return','NULL')},s.branch_id,s.branch_name,
      s.cashier_id,s.cashier_name,s.customer_id,s.customer_name,s.customer_phone,s.receipt_number,s.payment_method,
      ${customerAnonymous} AS customer_is_anonymous,
      s.subtotal_usd,s.discount_usd,s.membership_discount_usd,s.tax_usd,s.total_usd,
      s.delivery_fee_usd,s.delivery_fee_paid_by,s.delivery_actual_cost_usd,s.is_delivery,
      s.source_return_id,s.amount_paid_usd,${saleColumn('amount_paid_khr','0')},${saleColumn('exchange_rate','NULL')}${salePrecision},
      ${saleColumn('delivery_contact_id','NULL')},${saleColumn('delivery_contact_name',"''")},
      ${linkedDeliveryFee} AS delivery_has_linked_fee
    FROM sales s WHERE ${primary.sql}`, 's.id', primary.params, rowBudget, options.maxReceipts)
  const voidSales = options.maxReceipts !== undefined ? [] : await reportKeysetRows(db, `SELECT s.id,s.created_at,s.sale_status,s.branch_id,s.branch_name,
      s.cashier_id,s.cashier_name,s.customer_id,s.customer_name,s.customer_phone,s.payment_method,
      ${customerAnonymous} AS customer_is_anonymous
    FROM sales s WHERE ${voids.sql}`, reportVoidIdExpr(scalarScope), voids.params, rowBudget)
  const items = options.headerOnly ? [] : await readReportSaleItems(db, f, primary, rowBudget, `SELECT si.id,si.sale_id,${itemColumn('product_id','NULL')},${itemColumn('product_name',"''")},si.quantity,
      ${itemColumn('total_usd','0')},si.cost_price_usd,${reportNoDiscountAsNull(itemColumns,'product_discount_usd')},${reportNoDiscountAsNull(itemColumns,'manual_discount_usd')},
      ${reportPriceBefore(itemColumns)}
    FROM sale_items si NOT INDEXED CROSS JOIN sales s ON s.id=si.sale_id WHERE ${primary.sql}`)
  // The debt half of a refund (0260); absent columns read as a pre-0260 row.
  const returnDebt = returnColumns.has('owed_reduction_usd') && returnColumns.has('refund_currency') ? ',r.owed_reduction_usd,r.refund_currency' : ''
  const returnMethods = returnColumns.has('refund_payments') ? ',r.refund_payments,r.refund_rate' : ''
  const returns = await reportKeysetRows(db, `SELECT r.id,r.sale_id,r.total_refund_usd,r.status,r.return_scope${returnDebt}${returnMethods}${returnPrecision}
    FROM returns r CROSS JOIN sales s ON s.id=r.sale_id WHERE r.sale_id IS NOT NULL
      AND COALESCE(r.status,'completed')<>'cancelled' AND COALESCE(r.return_scope,'customer')='customer'
      AND (${primary.sql})`, 'r.id', primary.params, rowBudget)
  const returnItemPrecision = returnItemColumns.has('refund_snapshot_json')
    ? ',ri.sale_item_id,ri.total_usd,ri.refund_snapshot_json'
    : ''
  const returnItems = await reportKeysetRows(db, `SELECT ri.id,ri.return_id,ri.cost_price_usd,ri.quantity,ri.stock_action,ri.return_to_stock${returnItemPrecision}
    FROM return_items ri NOT INDEXED CROSS JOIN returns r ON r.id=ri.return_id CROSS JOIN sales s ON s.id=r.sale_id
      WHERE COALESCE(r.status,'completed')<>'cancelled'
        AND COALESCE(r.return_scope,'customer')='customer' AND (${primary.sql})`, 'ri.id', primary.params, rowBudget)
  let deliveryFees: ReportScalarRow[] = []
  const deliveryFeeColumns = ['id', 'delivery_contact_id', 'amount_usd', 'amount_khr', 'created_at']
  if (includeDeliveryFees && deliveryFeeColumns.every((name) => feeColumns.has(name))) {
    const feeClauses = ['f.delivery_contact_id IS NOT NULL']
    const feeParams: Record<string, unknown> = {}
    const feeCreatedFrom = shiftWindowBound(f.createdFrom)
    const feeCreatedTo = shiftWindowBound(f.createdTo)
    if (feeCreatedFrom && feeCreatedTo) {
      feeClauses.push('datetime(f.created_at) >= @feeCreatedFrom', 'datetime(f.created_at) < @feeCreatedTo')
      feeParams.feeCreatedFrom = feeCreatedFrom
      feeParams.feeCreatedTo = feeCreatedTo
    } else {
      if (f.startDate && feeColumns.has('fee_date')) { feeClauses.push('f.fee_date >= @feeStartDate'); feeParams.feeStartDate = f.startDate }
      if (f.endDate && feeColumns.has('fee_date')) { feeClauses.push('f.fee_date <= @feeEndDate'); feeParams.feeEndDate = f.endDate }
    }
    if (f.branchId && feeColumns.has('branch_id')) { feeClauses.push('f.branch_id = @feeBranchId'); feeParams.feeBranchId = f.branchId }

    if (!feeCreatedFrom && !feeCreatedTo && isLocalRangeClock(String(f.startTime || '').trim()) && isLocalRangeClock(String(f.endTime || '').trim(), true)) {
      feeClauses.push(localTimeRangeClause('f.created_at').replaceAll('@startTime', '@feeStartTime').replaceAll('@endTime', '@feeEndTime'))
      feeParams.feeStartTime = String(f.startTime || '').trim()
      feeParams.feeEndTime = String(f.endTime || '').trim()
    }
    if (f.contactId != null && f.contactId !== '') {
      feeClauses.push('f.delivery_contact_id = @feeContactId')
      feeParams.feeContactId = f.contactId
    }
    const contactName = feeColumns.has('delivery_contact_name')
      ? "COALESCE(NULLIF(TRIM(f.delivery_contact_name),''),'')"
      : contactColumns.has('id') && contactColumns.has('name') ? "COALESCE(NULLIF(TRIM(dc.name),''),'')" : "''"
    const joinContacts = contactName.includes('dc.') ? 'LEFT JOIN delivery_contacts dc ON dc.id=f.delivery_contact_id' : ''
    deliveryFees = await reportKeysetRows(db, `SELECT f.id,f.delivery_contact_id,${contactName} AS delivery_contact_name,
        f.amount_usd,f.amount_khr,f.created_at
      FROM fees f ${joinContacts} WHERE ${feeClauses.join(' AND ')}`, 'f.id', feeParams, rowBudget)
  }
  const legacy = !preciseSales || !preciseReturns
    || sales.some((row) => Number(row.money_precision_version) === 0)
    || returns.some((row) => Number(row.money_precision_version) === 0)
  return {
    sales, voidSales, items, returns, returnItems, deliveryFees,
    precision_mode: legacy ? 'exact_recorded' : 'canonical_v1',
    row_count: rowBudget.count,
  }
}

/** Two complete ordered scalar passes are compared directly. A changed pass
 * is discarded in full, retried once, and never leaks a partial aggregate. */
async function readSalesReportSnapshotLegacy(
  env: Env,
  f: SalesFilters & { contactId?: number | string | null },
  includeDeliveryFees = false,
  scalarScope?: SalesReportScalarScope,
  options: SalesReportReadOptions = {},
): Promise<SalesReportSnapshot> {
  if (options.maxReceipts !== undefined && (!Number.isSafeInteger(options.maxReceipts)
    || options.maxReceipts < 1 || options.maxReceipts > 10_000)) throw new SalesReportExportTooLargeError()
  const db = getDb(env)
  // Capture a code-generated scope exactly once. Both passes and every child
  // EXISTS consume the same immutable SQL/params, so a stateful callback
  // cannot silently change the cohort between reads.
  const capturedScope = captureSalesReportScalarScope(scalarScope)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await assertReportReadable(db)
    const first = await readSalesReportPassLegacy(env, f, includeDeliveryFees, capturedScope, options)
    await assertReportReadable(db)
    const second = await readSalesReportPassLegacy(env, f, includeDeliveryFees, capturedScope, options)
    await assertReportReadable(db)
    if (reportRowsEqual(reportSnapshotScalars(first), reportSnapshotScalars(second))) return first
  }
  throw new ReportMoneyPrecisionError('snapshot_changed')
}

// Imported on demand: dozens of pure harnesses transpile this file alone and have no such sibling. Without the module every
// reader runs the legacy path, which is what those harnesses were written against; in the Worker the import always succeeds.
async function routeReportRead<T>(
  env: Env, route: string, legacy: () => Promise<T>, atomic: () => Promise<T>, options: { compare?: boolean; switch?: 'report_atomic' | 'report_atomic_long' } = {},
): Promise<T> {
  let router: typeof import('./reportAtomicSwitch')
  try { router = await import('./reportAtomicSwitch') } catch { return legacy() }
  return router.routeReportRead(env, route, legacy, atomic, options)
}

/** A plain data object: nothing inherited, no accessor, no symbol, so every read of a field answers the same. */
function reportPlainFilters(f: SalesFilters): boolean {
  if (Object.getPrototypeOf(f) !== Object.prototype || Object.getOwnPropertySymbols(f).length) return false
  return Object.getOwnPropertyNames(f).every((key) => Object.hasOwn(Object.getOwnPropertyDescriptor(f, key) ?? {}, 'value'))
}

/** The full report family behind report_atomic_long: one bounded batch for an undated window or a plain dated Dashboard-style window
 * (no scope, no courier fees, no export cap); every other request keeps the two scalar passes and their compare. */
async function readSalesReportSnapshotAtomic(
  env: Env, f: SalesFilters & { contactId?: number | string | null }, includeDeliveryFees: boolean,
  scalarScope: SalesReportScalarScope | undefined, options: SalesReportReadOptions,
): Promise<SalesReportSnapshot> {
  validateReportReadOptions(options)
  const capturedScope = captureSalesReportScalarScope(scalarScope)
  const unscoped = capturedScope === null && Object.getPrototypeOf(options) === Object.prototype && Reflect.ownKeys(options).length === 0
  const bare = !includeDeliveryFees && unscoped
  // The UNDATED window also takes the delivery-fee group: the plan builder already builds it (buildSalesReportReadPlan) and the batch counts it (rows_deliveryFees), so
  // Reports overview (readSalesReportSnapshot(..., true)) no longer falls to the two-pass reader. Dated windows keep the passes: their fee window rules (fee_date vs created_at) differ.
  if (unscoped && reportPlainFilters(f) && reportAtomicFiltersEligible(f)) return readSalesReportAtomicTotalsSnapshot(env, f, includeDeliveryFees, null, {}, 'full')
  if (bare && reportDashboardDateFiltersEligible(f)) return readSalesReportAtomicTotalsSnapshot(env, f, false, null, {}, 'full', true)
  return readSalesReportCapturedSnapshot(env, f, includeDeliveryFees, capturedScope, options, 'full')
}

export async function readSalesReportSnapshot(
  env: Env,
  f: SalesFilters & { contactId?: number | string | null },
  includeDeliveryFees = false,
  scalarScope?: SalesReportScalarScope,
  options: SalesReportReadOptions = {},
): Promise<SalesReportSnapshot> {
  refuseHeaderOnly(options)
  return routeReportRead(env, 'snapshot',
    () => readSalesReportSnapshotLegacy(env, f, includeDeliveryFees, scalarScope, options),
    () => readSalesReportSnapshotAtomic(env, f, includeDeliveryFees, scalarScope, options),
    { switch: 'report_atomic_long' })
}

export interface SalesReportTotalsResult {
  totals: SalesTotals
  sale_count: number
  cancelled_count: number
  precision_mode: ReportMoneyPrecisionMode
  row_count: number
}

export async function readSalesReportTotals(
  env: Env,
  f: SalesFilters & { contactId?: number | string | null },
  includeDeliveryFees = false,
  scalarScope?: SalesReportScalarScope,
  options: SalesReportReadOptions = {},
): Promise<SalesReportTotalsResult> {
  refuseHeaderOnly(options)
  return readSalesReportTotalsRouted(env, f, includeDeliveryFees, scalarScope, options)
}

/** The six numbers GET /api/sales/stats shows, read from sale HEADERS and returns only (no sale-line rows).
 * Deliberately NOT a SalesTotals: there is no cost or profit here to leak, because without lines they would be wrong. */
export interface SalesHeaderTotals {
  revenue_usd: number
  pending_revenue_usd: number
  revenue_without_not_paid_usd: number
  not_paid_owed_usd: number
  sale_count: number
  cancelled_count: number
}

export async function readSalesHeaderTotals(
  env: Env,
  f: SalesFilters & { contactId?: number | string | null },
  scalarScope?: SalesReportScalarScope,
): Promise<SalesHeaderTotals> {
  const report = await readSalesReportTotalsPinned(env, f, scalarScope)
  return {
    revenue_usd: report.totals.revenue_usd,
    pending_revenue_usd: report.totals.pending_revenue_usd,
    revenue_without_not_paid_usd: report.totals.revenue_without_not_paid_usd,
    not_paid_owed_usd: report.totals.not_paid_owed_usd,
    sale_count: report.sale_count,
    cancelled_count: report.cancelled_count,
  }
}

/** The EXACT money bucket (not yet rounded) of a plain window, read exactly as readSalesHeaderTotals reads it (same snapshot, same legacy/atomic routing, header rows only).
 * The stored-days header reader merges it with stored days for the days it must compute live. */
export async function readSalesHeaderExactBucket(env: Env, f: SalesFilters): Promise<ReportExactBucket> {
  const options: SalesReportReadOptions = { headerOnly: true }
  const snapshot = await routeReportRead(env, 'totals',
    () => readSalesReportSnapshotLegacy(env, f, false, undefined, options),
    () => readSalesReportTotalsAtomicSnapshot(env, f, false, undefined, options),
    { compare: false })
  return snapshotBucket(snapshot)
}

async function readSalesReportTotalsRouted(
  env: Env,
  f: SalesFilters & { contactId?: number | string | null },
  includeDeliveryFees: boolean,
  scalarScope: SalesReportScalarScope | undefined,
  options: SalesReportReadOptions,
): Promise<SalesReportTotalsResult> {
  return routeReportRead(env, 'totals',
    async () => {
      const snapshot = await readSalesReportSnapshotLegacy(env, f, includeDeliveryFees, scalarScope, options)
      return { totals: salesTotalsFromSnapshot(snapshot), sale_count: snapshot.sales.length, cancelled_count: snapshot.voidSales.length,
        precision_mode: snapshot.precision_mode, row_count: snapshot.row_count }
    },
    () => readSalesReportTotalsAtomic(env, f, includeDeliveryFees, scalarScope, options))
}

async function readSalesReportTotalsAtomicSnapshot(
  env: Env,
  f: SalesFilters & { contactId?: number | string | null },
  includeDeliveryFees: boolean,
  scalarScope: SalesReportScalarScope | undefined,
  options: SalesReportReadOptions,
): Promise<SalesReportSnapshot> {
  validateReportReadOptions(options)
  const capturedScope = captureSalesReportScalarScope(scalarScope)
  const eligible = reportAtomicFiltersEligible(f) && (scalarScope === undefined
    || (capturedScope !== null && reportAtomicScopeProvenanceEligible(scalarScope, capturedScope)))
  return eligible
    ? await readSalesReportAtomicTotalsSnapshot(env, f, includeDeliveryFees, capturedScope, options, 'totals')
    : await readSalesReportCapturedSnapshot(env, f, includeDeliveryFees, capturedScope, options, 'totals')
}

async function readSalesReportTotalsAtomic(
  env: Env,
  f: SalesFilters & { contactId?: number | string | null },
  includeDeliveryFees: boolean,
  scalarScope: SalesReportScalarScope | undefined,
  options: SalesReportReadOptions,
): Promise<SalesReportTotalsResult> {
  const snapshot = await readSalesReportTotalsAtomicSnapshot(env, f, includeDeliveryFees, scalarScope, options)
  return {
    totals: salesTotalsFromSnapshot(snapshot), sale_count: snapshot.sales.length, cancelled_count: snapshot.voidSales.length,
    precision_mode: snapshot.precision_mode, row_count: snapshot.row_count,
  }
}

const REPORT_EXACT_KEYS = [
  'gross','storeDiscount','membershipDiscount','tax','delivery','storeDelivery','deliveryActual',
  'recognizedNet','pendingRevenue','recognizedTax','recognizedDelivery','recognizedStoreDelivery','recognizedDeliveryCost',
  'collected','refund','refundPaid','refundCharged','refundExcess','pendingGross','pendingStoreDiscount',
  'pendingMembershipDiscount','pendingDelivery','pendingDeliveryCost','cost','pendingCost','returnedCost','pendingReturnedCost',
  'itemDiscount','pendingItemDiscount','unvaluedCost','notPaidOwed',
] as const
type ReportExactKey = typeof REPORT_EXACT_KEYS[number]
type ReportExactBucket = {
  money: Record<ReportExactKey, ReportExactDecimal>
  tx: number; pendingTx: number; deliveryActualCount: number; deliverySaleCount: number
  cancelledTx: number; unvaluedTx: number; missingCostLines: number; knownCostLines: number
}

function reportBucket(): ReportExactBucket {
  return {
    money: Object.fromEntries(REPORT_EXACT_KEYS.map((key) => [key, ReportExactDecimal.zero()])) as Record<ReportExactKey, ReportExactDecimal>,
    tx: 0, pendingTx: 0, deliveryActualCount: 0, deliverySaleCount: 0, cancelledTx: 0, unvaluedTx: 0, missingCostLines: 0, knownCostLines: 0,
  }
}
function reportAdd(bucket: ReportExactBucket, key: ReportExactKey, value: ReportExactDecimal): void {
  bucket.money[key] = bucket.money[key].add(value)
}
function reportVersion(row: ReportScalarRow): 0 | 1 {
  const version = Number(row.money_precision_version ?? 0)
  if (version !== 0 && version !== 1) throw new ReportMoneyPrecisionError('unsupported_precision_version')
  return version
}
function reportMoney(row: ReportScalarRow, key: string, version: 0 | 1, nullableZero = true): ReportExactDecimal {
  const value = row[key]
  if (value == null && nullableZero) return ReportExactDecimal.money(0, version)
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new ReportMoneyPrecisionError(version === 1 ? 'invalid_saved_money4' : 'invalid_recorded_decimal')
  }
  return ReportExactDecimal.money(value, version)
}
function reportStatus(row: ReportScalarRow): string { return String(row.sale_status || 'completed') }
function reportAwaiting(row: ReportScalarRow): boolean {
  const status = reportStatus(row)
  return status === 'awaiting_payment' || (['partial_return', 'returned'].includes(status) && row.status_before_return === 'awaiting_payment')
}
function reportHeaderAdjustment(row: ReportScalarRow, version: 0 | 1): ReportExactDecimal {
  const owns = (key: string) => Object.prototype.hasOwnProperty.call(row, key)
  if (!owns('money_precision_version') && !owns('calculated_total_usd') && !owns('rounding_adjustment_usd')) {
    return ReportExactDecimal.zero()
  }
  try {
    validateSaleMoneySnapshot({ money_precision_version: row.money_precision_version,
      calculated_total_usd: row.calculated_total_usd, rounding_adjustment_usd: row.rounding_adjustment_usd,
      total_usd: row.total_usd })
  } catch { throw new ReportMoneyPrecisionError('unsupported_row') }
  // Migration 0161 permits reviewed legacy sales to carry a durable raw/payable
  // equation while retaining version 0 line/refund semantics. Presence of the
  // validated raw value is the authority; untouched legacy rows remain NULL.
  if (version === 0 && row.calculated_total_usd == null) return ReportExactDecimal.zero()
  return reportMoney(row, 'rounding_adjustment_usd', version, false)
}
/** No discount goes as NULL, which reads as 0: that keeps a long report small enough for one read. */
const reportNoDiscountAsNull = (columns: ReadonlySet<string>, name: string): string => `${columns.has(name) ? `NULLIF(si.${name},0)` : 'NULL'} AS ${name}`
/** The price of one unit before the line's own discounts, sent only for a line that has one: the base price with the promotion put back, or the line price where no base price was kept. */
const reportPriceBefore = (columns: ReadonlySet<string>): string => (['applied_price_usd', 'base_price_usd', 'product_discount_usd', 'manual_discount_usd'].every((name) => columns.has(name))
  ? `CASE WHEN COALESCE(si.product_discount_usd,0)+COALESCE(si.manual_discount_usd,0)>0
      THEN COALESCE(NULLIF(si.base_price_usd,0)+COALESCE(si.product_discount_usd,0),si.applied_price_usd) END AS before_usd` : 'NULL AS before_usd')
/**
 * What the line's own discounts took off all its units. The stored discount is for one unit and rounded, so the exact amount is the price before it, times the
 * units, less the line's total. It counts when it fits the stored discount, for each unit or, on some old imports, for the whole line. If not, the stored one counts
 * for each unit: some imports keep only the price that was paid, and the amount is then nothing or a trace of rounding.
 */
function reportLineDiscount(item: ReportScalarRow, version: 0 | 1, quantity: ReportExactDecimal, total: ReportExactDecimal): ReportExactDecimal {
  const stored = reportMoney(item, 'product_discount_usd', version).add(reportMoney(item, 'manual_discount_usd', version)), each = stored.multiply(quantity)
  if (!stored.isPositive() || item.total_usd == null || !(Number(item.before_usd) > 0)) return each
  const near = (a: ReportExactDecimal, b: ReportExactDecimal, room: number) => a.subtract(b).max(b.subtract(a)).compare(ReportExactDecimal.recorded(room)) <= 0
  const kept = ReportExactDecimal.recorded(item.before_usd as string | number), cents = ReportExactDecimal.recorded(kept.toNumber(2))
  const amount = (near(cents, kept, 0.0002) ? cents : kept).multiply(quantity).subtract(total) // base and promotion are each rounded; a price is whole cents
  return [each, stored].some((said) => near(amount, said, 0.005 * Number(item.quantity)) && amount.add(amount).compare(said) > 0) ? amount : each
}
function reportRestocked(row: ReportScalarRow): boolean {
  const action = String(row.stock_action || '').trim().toLowerCase()
  return ['restock', 'damaged', 'none'].includes(action) ? action === 'restock' : Number(row.return_to_stock ?? 1) !== 0
}

type ReportSaleFacts = {
  sale: ReportScalarRow; version: 0 | 1; recognized: boolean; awaiting: boolean; valued: boolean
  subtotal: ReportExactDecimal; storeDiscount: ReportExactDecimal; membershipDiscount: ReportExactDecimal
  net: ReportExactDecimal; adjustment: ReportExactDecimal; refund: ReportExactDecimal; refundPaid: ReportExactDecimal
  refundExcess: ReportExactDecimal
  delivery: ReportExactDecimal; deliveryActual: ReportExactDecimal; cost: ReportExactDecimal; returnedCost: ReportExactDecimal
  itemDiscount: ReportExactDecimal; unvaluedCost: ReportExactDecimal; missingCostLines: number; knownCostLines: number
  /** What a recognized Not Paid sale still owes; 0 on every other sale. */
  owed: ReportExactDecimal
  /** What each payment method gives or keeps because a refund named its own methods; adds up to 0. */
  refundMoves: Array<{ method: string; usd: ReportExactDecimal }>
}

type V1RefundLine = { row: ReportScalarRow; snapshot: CustomerReturnRefundSnapshotV1 }

function reportV1RefundReversal(
  saleId: number,
  returnedRows: ReportScalarRow[],
  linesByReturn: Map<number, ReportScalarRow[]>,
): { merchandise: ReportExactDecimal; tax: ReportExactDecimal } {
  const bySaleItem = new Map<number, V1RefundLine[]>()
  for (const returned of returnedRows) {
    if (reportVersion(returned) !== 1) continue
    const lines = linesByReturn.get(Number(returned.id)) || []
    if (lines.length === 0) throw new ReportMoneyPrecisionError('unsupported_row')
    let calculated = ReportExactDecimal.zero()
    for (const row of lines) {
      let parsed: CustomerReturnRefundSnapshotV1 | null = null
      try { parsed = parseCustomerReturnRefundSnapshot(row.refund_snapshot_json as string | null | undefined) }
      catch { throw new ReportMoneyPrecisionError('unsupported_row') }
      if (!parsed || parsed.sale_id !== saleId || parsed.sale_item_id !== Number(row.sale_item_id)
        || ReportExactDecimal.quantity(row.quantity as string | number).compare(ReportExactDecimal.quantity(parsed.return_quantity)) !== 0
        || reportMoney(row, 'total_usd', 1, false).compare(ReportExactDecimal.money(parsed.calculated_refund_usd, 1)) !== 0) {
        throw new ReportMoneyPrecisionError('unsupported_row')
      }
      calculated = calculated.add(ReportExactDecimal.money(parsed.calculated_refund_usd, 1))
      bySaleItem.set(parsed.sale_item_id, [...(bySaleItem.get(parsed.sale_item_id) || []), { row, snapshot: parsed }])
    }
    if (calculated.compare(reportMoney(returned, 'calculated_refund_usd', 1, false)) !== 0) {
      throw new ReportMoneyPrecisionError('unsupported_row')
    }
  }
  let merchandise = ReportExactDecimal.zero(), tax = ReportExactDecimal.zero()
  for (const cohort of bySaleItem.values()) {
    const source = cohort[0].snapshot
    let returnedQuantity = ReportExactDecimal.zero()
    for (const { row, snapshot } of cohort) {
      if (snapshot.sold_quantity !== source.sold_quantity
        || snapshot.net_entitlement_usd !== source.net_entitlement_usd
        || snapshot.receipt_allocation.tax_usd !== source.receipt_allocation.tax_usd
        || snapshot.source_pricing_snapshot_digest !== source.source_pricing_snapshot_digest) {
        throw new ReportMoneyPrecisionError('unsupported_row')
      }
      returnedQuantity = returnedQuantity.add(ReportExactDecimal.quantity(row.quantity as string | number))
    }
    if (returnedQuantity.compare(ReportExactDecimal.quantity(source.sold_quantity)) > 0) {
      throw new ReportMoneyPrecisionError('unsupported_row')
    }
    const quantity = returnedQuantity.toExactNumber()
    let entitlementValue: number, taxValue: number
    try {
      entitlementValue = prorateCustomerReturnMoney4(source.net_entitlement_usd, quantity, source.sold_quantity)
      taxValue = prorateCustomerReturnMoney4(source.receipt_allocation.tax_usd, quantity, source.sold_quantity)
    } catch { throw new ReportMoneyPrecisionError('unsupported_row') }
    const entitlement = ReportExactDecimal.money(entitlementValue, 1)
    const taxPart = ReportExactDecimal.money(taxValue, 1)
    if (taxPart.isNegative() || taxPart.compare(entitlement) > 0) throw new ReportMoneyPrecisionError('unsupported_row')
    tax = tax.add(taxPart)
    merchandise = merchandise.add(entitlement.subtract(taxPart))
  }
  return { merchandise, tax }
}

// What a Not Paid sale still owes (owner, 21 Oct 2026): the exact-rational reading of
// saleStatusResolution.ts recordedSaleOutstandingUsd over the debt its returns lowered
// (returnRefundSplit.ts planReturnMoney). Every amount is quantized half-up to four places
// as that formula does; a legacy rate is quantized too, a V1 rate stays exact; a shortfall
// of at most half a cent is paid, and so is a riel tender short by under 100 riel (owner ruling,
// 27 Oct 2026), asked of the one coverage answer (saleStatusResolution paymentCoversSaleTotal ->
// shortfallCovered), never restated here. Held to that formula by test-revenue-not-paid-split-pure.cjs.
// Money that cannot be read refuses the report, like every other unreadable amount here.
const reportQ4 = (value: unknown): ReportExactDecimal =>
  ReportExactDecimal.recorded(ReportExactDecimal.recorded(value == null || value === '' ? 0 : value as string | number).toText(4))
const reportMethodLabel = (sale: ReportScalarRow): string => String(sale.payment_method || '').trim() || 'Unknown'
/**
 * A refund that names its methods (returns.refund_payments, 0345) leaves those methods and not the one the sale was paid with. Riel counts at the refund's own rate;
 * the few riel that rounding leaves go to its largest part, so that the methods still add up to what was collected. No list: an older return, read as before.
 */
function reportRefundMoves(sale: ReportScalarRow, returned: ReportScalarRow[]): ReportSaleFacts['refundMoves'] {
  return returned.flatMap((row) => {
    if (row.refund_payments == null) return []
    const list = JSON.parse(String(row.refund_payments)) as unknown
    if (!Array.isArray(list) || list.some((part) => !part || typeof part !== 'object')) throw new ReportMoneyPrecisionError('unsupported_row')
    const parts = (list as Array<{ method?: unknown; amount_usd?: unknown; amount_khr?: unknown }>)
      .map((part) => ({ method: String(part.method || '').trim() || 'Unknown', usd: reportQ4(num(part.amount_usd) + num(part.amount_khr) / (num(row.refund_rate) || 1)) }))
    if (!parts.length) return []
    const paid = reportQ4(row.total_refund_usd).subtract(reportQ4(row.owed_reduction_usd))
    const largest = parts.reduce((best, part) => (part.usd.compare(best.usd) > 0 ? part : best))
    largest.usd = largest.usd.add(paid.subtract(parts.reduce((sum, part) => sum.add(part.usd), ReportExactDecimal.zero())))
    return [{ method: reportMethodLabel(sale), usd: paid }, ...parts.map((part) => ({ method: part.method, usd: ReportExactDecimal.zero().subtract(part.usd) }))]
  })
}
function reportStillOwed(sale: ReportScalarRow, returned: ReportScalarRow[]): ReportExactDecimal {
  // A pre-0260 return (no currency) lowered its whole refund on a sale that reads Not Paid.
  const lowered = returned.reduce((sum, row) => sum.add(reportQ4(row.refund_currency == null ? row.total_refund_usd : row.owed_reduction_usd)),
    ReportExactDecimal.zero())
  const paidKhr = reportQ4(sale.amount_paid_khr)
  let shortfall = reportQ4(sale.total_usd).subtract(lowered).subtract(reportQ4(sale.amount_paid_usd))
  const rielPaid = paidKhr.compare(ReportExactDecimal.zero()) !== 0
  const v1 = Number(sale.money_precision_version) === 1 || sale.calculated_total_usd != null
  if (rielPaid) {
    const rate = sale.exchange_rate == null || sale.exchange_rate === '' ? null
      : v1 ? ReportExactDecimal.recorded(sale.exchange_rate as string | number) : reportQ4(sale.exchange_rate)
    if (!rate || !rate.isPositive()) throw new ReportMoneyPrecisionError('unsupported_row')
    shortfall = shortfall.subtract(paidKhr.divide(rate))
  }
  if (shortfall.compare(ReportExactDecimal.recorded('0.005')) <= 0) return ReportExactDecimal.zero()
  if (rielPaid) {
    let covered: boolean
    try {
      covered = paymentCoversSaleTotal({
        totalUsd: reportQ4(sale.total_usd).subtract(lowered).toText(4), paidUsd: reportQ4(sale.amount_paid_usd).toText(4),
        paidKhr: paidKhr.toText(4), exchangeRate: sale.exchange_rate as string | number, moneyPrecisionVersion: v1 ? 1 : 0,
      })
    } catch { throw new ReportMoneyPrecisionError('unsupported_row') }
    if (covered) return ReportExactDecimal.zero()
  }
  return ReportExactDecimal.recorded(shortfall.toText(4))
}

// Every view of one snapshot (totals, period series, each grouping, the product split) walks the same per-sale
// facts, which are the expensive part (exact decimals, return cohorts). They are derived once per snapshot and
// shared; callers read them and never write to them.
const SALE_FACTS = new WeakMap<SalesReportSnapshot, ReportSaleFacts[]>()
function reportSaleFacts(snapshot: SalesReportSnapshot): ReportSaleFacts[] {
  const known = SALE_FACTS.get(snapshot)
  if (known) return known
  const facts = deriveReportSaleFacts(snapshot)
  SALE_FACTS.set(snapshot, facts)
  return facts
}

function deriveReportSaleFacts(snapshot: SalesReportSnapshot): ReportSaleFacts[] {
  const items = new Map<number, ReportScalarRow[]>()
  for (const row of snapshot.items) { const id = Number(row.sale_id); items.set(id, [...(items.get(id) || []), row]) }
  const returns = new Map<number, ReportScalarRow[]>()
  for (const row of snapshot.returns) { const id = Number(row.sale_id); returns.set(id, [...(returns.get(id) || []), row]) }
  const returnItems = new Map<number, ReportScalarRow[]>()
  for (const row of snapshot.returnItems) { const id = Number(row.return_id); returnItems.set(id, [...(returnItems.get(id) || []), row]) }
  return snapshot.sales.map((sale) => {
    const version = reportVersion(sale)
    const subtotal = reportMoney(sale, 'subtotal_usd', version)
    const storeDiscount = reportMoney(sale, 'discount_usd', version)
    const membershipDiscount = reportMoney(sale, 'membership_discount_usd', version)
    const rawNet = subtotal.subtract(storeDiscount).subtract(membershipDiscount)
    const net = rawNet.max(ReportExactDecimal.zero())
    const valued = subtotal.isPositive() && !rawNet.isNegative()
    const recognized = reportStatus(sale) !== 'cancelled'
    const awaiting = reportAwaiting(sale)
    const adjustment = reportHeaderAdjustment(sale, version)
    let refundPaid = ReportExactDecimal.zero()
    let legacyRefundPaid = ReportExactDecimal.zero()
    let v1RefundRounding = ReportExactDecimal.zero()
    let v1Returns = 0
    let returnedCost = ReportExactDecimal.zero()
    let missingCostLines = 0
    let knownCostLines = 0
    for (const returned of returns.get(Number(sale.id)) || []) {
      const returnVersion = reportVersion(returned)
      if (returnVersion === 1) {
        try { validateRefundMoneySnapshot({ money_precision_version: returned.money_precision_version,
          calculated_refund_usd: returned.calculated_refund_usd,
          rounding_adjustment_usd: returned.rounding_adjustment_usd,
          total_refund_usd: returned.total_refund_usd }) }
        catch { throw new ReportMoneyPrecisionError('unsupported_row') }
      }
      const payout = reportMoney(returned, 'total_refund_usd', returnVersion, false)
      if (returnVersion === 1) {
        reportMoney(returned, 'calculated_refund_usd', returnVersion, false)
        v1RefundRounding = v1RefundRounding.add(reportMoney(returned, 'rounding_adjustment_usd', returnVersion, false))
        v1Returns += 1
      }
      refundPaid = refundPaid.add(payout)
      if (returnVersion === 0) legacyRefundPaid = legacyRefundPaid.add(payout)
      for (const line of returnItems.get(Number(returned.id)) || []) {
        const quantity = ReportExactDecimal.quantity(line.quantity as string | number)
        if (line.cost_price_usd == null) { if (reportRestocked(line)) missingCostLines += 1; continue }
        const unit = reportMoney(line, 'cost_price_usd', returnVersion, false)
        if (unit.isNegative()) throw new ReportMoneyPrecisionError(returnVersion === 1 ? 'invalid_saved_money4' : 'invalid_recorded_decimal')
        if (reportRestocked(line)) returnedCost = returnedCost.add(unit.multiply(quantity))
      }
    }
    const v1Refund = reportV1RefundReversal(Number(sale.id), returns.get(Number(sale.id)) || [], returnItems)
    const legacyBasis = subtotal.isPositive() ? legacyRefundPaid.multiply(net).divide(subtotal) : legacyRefundPaid
    const basis = legacyBasis.add(v1Refund.merchandise)
    // The sale's rounding adjustment is recognized with it, so once v1 refunds
    // take back its whole entitlement the reversal is on the charged basis:
    // the merchandise plus the refunds' own rounding, never more than the sale
    // recognized (net + adjustment). Partial refunds keep the merchandise basis.
    const fullyRefunded = version === 1 && v1Returns > 0 && basis.compare(net) >= 0
    const refund = fullyRefunded ? net.add(v1RefundRounding).min(net.add(adjustment)) : net.min(basis)
    const refundExcess = basis.subtract(net).max(ReportExactDecimal.zero())
    let cost = ReportExactDecimal.zero(), unvaluedCost = ReportExactDecimal.zero()
    let itemDiscount = ReportExactDecimal.zero()
    for (const item of items.get(Number(sale.id)) || []) {
      const quantity = ReportExactDecimal.quantity(item.quantity as string | number)
      const discount = reportLineDiscount(item, version, quantity, reportMoney(item, 'total_usd', version))
      if (recognized) itemDiscount = itemDiscount.add(discount)
      if (item.cost_price_usd == null) { if (recognized && valued) missingCostLines += 1; continue }
      const unit = reportMoney(item, 'cost_price_usd', version, false)
      if (unit.isNegative()) throw new ReportMoneyPrecisionError(version === 1 ? 'invalid_saved_money4' : 'invalid_recorded_decimal')
      const lineCost = unit.multiply(quantity)
      if (recognized && valued) { cost = cost.add(lineCost); knownCostLines += 1 }
      if (recognized && !valued) unvaluedCost = unvaluedCost.add(lineCost)
    }
    const delivery = String(sale.delivery_fee_paid_by || 'customer') === 'store'
      ? ReportExactDecimal.zero() : reportMoney(sale, 'delivery_fee_usd', version)
    const deliveryActual = Number(sale.delivery_has_linked_fee) !== 0
      ? ReportExactDecimal.zero() : reportMoney(sale, 'delivery_actual_cost_usd', version)
    const owed = recognized && awaiting ? reportStillOwed(sale, returns.get(Number(sale.id)) || []) : ReportExactDecimal.zero()
    return { sale, version, recognized, awaiting, valued, subtotal, storeDiscount, membershipDiscount,
      net, adjustment, refund, refundPaid, refundExcess, delivery, deliveryActual,
      cost, returnedCost, itemDiscount, unvaluedCost, missingCostLines, knownCostLines, owed,
      refundMoves: recognized ? reportRefundMoves(sale, returns.get(Number(sale.id)) || []) : [] }
  })
}

export type ReportMoneyReadDiagnostic = {
  precision_mode: ReportMoneyPrecisionMode
  complete: boolean
  unknown_cost_lines: number
  contributing_rows: number
}
const REPORT_MONEY_DIAGNOSTIC = Symbol('report-money-diagnostic')
type WithReportDiagnostic = { [REPORT_MONEY_DIAGNOSTIC]?: ReportMoneyReadDiagnostic }
export function reportMoneyDiagnostic(value: object): ReportMoneyReadDiagnostic | null {
  return (value as WithReportDiagnostic)[REPORT_MONEY_DIAGNOSTIC] || null
}
function attachReportDiagnostic<T extends object>(value: T, diagnostic: ReportMoneyReadDiagnostic): T {
  Object.defineProperty(value, REPORT_MONEY_DIAGNOSTIC, { value: diagnostic, enumerable: false })
  return value
}

/**
 * Money actually taken on one recognized sale, less what was given back. A
 * paid sale took its payable; a Not Paid sale took its total less the debt its
 * returns lowered and what it still owes (its deposits). refundPaid is every
 * refund on the sale, so the debt half cancels and only cash refunds remain.
 */
function reportCollected(fact: ReportSaleFacts): ReportExactDecimal {
  const { sale, version } = fact
  if (fact.awaiting) return reportMoney(sale, 'total_usd', version).subtract(fact.refundPaid).subtract(fact.owed)
  // Only a money-v0 row can be an old-exchange-model row (see collectedExpr); a v1 replacement took its total.
  const payable = Number(sale.source_return_id || 0) !== 0 && version === 0
    ? reportMoney(sale, 'amount_paid_usd', version) : reportMoney(sale, 'total_usd', version)
  return payable.subtract(fact.refundPaid)
}

function aggregateReportSnapshot(
  snapshot: SalesReportSnapshot,
  bucketForSale: (sale: ReportScalarRow) => string,
): Map<string, ReportExactBucket> {
  const buckets = new Map<string, ReportExactBucket>()
  const getBucket = (key: string) => { const found = buckets.get(key) || reportBucket(); buckets.set(key, found); return found }
  for (const fact of reportSaleFacts(snapshot)) {
    const { sale, version } = fact
    const bucket = getBucket(bucketForSale(sale))
    bucket.tx += 1
    const { subtotal, storeDiscount, membershipDiscount } = fact
    const tax = reportMoney(sale, 'tax_usd', version)
    const deliveryFee = reportMoney(sale, 'delivery_fee_usd', version)
    const storeDelivery = String(sale.delivery_fee_paid_by || 'customer') === 'store' ? deliveryFee : ReportExactDecimal.zero()
    const rawActual = reportMoney(sale, 'delivery_actual_cost_usd', version)
    reportAdd(bucket, 'gross', subtotal); reportAdd(bucket, 'storeDiscount', storeDiscount)
    reportAdd(bucket, 'membershipDiscount', membershipDiscount); reportAdd(bucket, 'tax', tax)
    reportAdd(bucket, 'delivery', fact.delivery); reportAdd(bucket, 'storeDelivery', storeDelivery)
    reportAdd(bucket, 'deliveryActual', rawActual)
    if (sale.delivery_actual_cost_usd != null) bucket.deliveryActualCount += 1
    if (Number(sale.is_delivery) === 1) bucket.deliverySaleCount += 1
    bucket.missingCostLines += fact.missingCostLines
    bucket.knownCostLines += fact.knownCostLines
    if (!fact.recognized) continue
    const recognizedNet = fact.net.add(fact.adjustment)
    reportAdd(bucket, 'recognizedNet', recognizedNet); reportAdd(bucket, 'recognizedTax', tax)
    reportAdd(bucket, 'recognizedDelivery', fact.delivery); reportAdd(bucket, 'recognizedStoreDelivery', storeDelivery)
    reportAdd(bucket, 'recognizedDeliveryCost', fact.deliveryActual)
    reportAdd(bucket, 'refund', fact.refund); reportAdd(bucket, 'refundCharged', fact.refundPaid)
    reportAdd(bucket, 'refundExcess', fact.refundExcess); reportAdd(bucket, 'cost', fact.cost)
    reportAdd(bucket, 'returnedCost', fact.valued ? fact.returnedCost : ReportExactDecimal.zero())
    reportAdd(bucket, 'itemDiscount', fact.itemDiscount); reportAdd(bucket, 'unvaluedCost', fact.unvaluedCost)
    if (!fact.valued) bucket.unvaluedTx += 1
    reportAdd(bucket, 'collected', reportCollected(fact))
    reportAdd(bucket, 'refundPaid', fact.refundPaid)
    if (fact.awaiting) {
      bucket.pendingTx += 1
      reportAdd(bucket, 'notPaidOwed', fact.owed)
      reportAdd(bucket, 'pendingRevenue', recognizedNet.subtract(fact.refund)); reportAdd(bucket, 'pendingGross', subtotal)
      reportAdd(bucket, 'pendingStoreDiscount', storeDiscount); reportAdd(bucket, 'pendingMembershipDiscount', membershipDiscount)
      reportAdd(bucket, 'pendingDelivery', fact.delivery); reportAdd(bucket, 'pendingDeliveryCost', fact.deliveryActual)
      reportAdd(bucket, 'pendingCost', fact.cost)
      reportAdd(bucket, 'pendingReturnedCost', fact.valued ? fact.returnedCost : ReportExactDecimal.zero())
      reportAdd(bucket, 'pendingItemDiscount', fact.itemDiscount)
    }
  }
  for (const sale of snapshot.voidSales) getBucket(bucketForSale(sale)).cancelledTx += 1
  return buckets
}

/** Owner, 13 Oct 2026: split reports carry money at 4 decimals. Every bucket
 *  row -- day, week, month, customer, cashier, branch, hour, weekday, payment
 *  method, product, courier, receipt -- leaves the kernel at 4 places, so its
 *  rows add up exactly to the window total; a single headline total keeps 2. */
export const BUCKET_MONEY_PLACES = 4

function exactReportTotals(bucket: ReportExactBucket, snapshot: SalesReportSnapshot, places = 2): SalesTotals {
  const m = bucket.money
  const zero = ReportExactDecimal.zero()
  const discount = m.storeDiscount.add(m.membershipDiscount)
  const totalDiscount = discount.add(m.itemDiscount)
  const revenue = m.recognizedNet.subtract(m.refund)
  const netCost = m.cost.subtract(m.returnedCost).max(zero)
  const returnedCostShortfall = m.returnedCost.subtract(m.cost).max(zero)
  const deliveryNet = m.recognizedDelivery.subtract(m.recognizedDeliveryCost)
  const profit = revenue.subtract(netCost).add(deliveryNet)
  const pendingCost = m.pendingCost.subtract(m.pendingReturnedCost).max(zero)
  const pendingProfit = m.pendingRevenue.subtract(pendingCost).add(m.pendingDelivery.subtract(m.pendingDeliveryCost))
  // With and without Not Paid, each rounded once; the Not Paid part is their
  // difference at the same places, so the pair foots to the cent (owner, 20 Oct 2026).
  const rounded = (value: ReportExactDecimal) => ReportExactDecimal.recorded(value.toText(places))
  const revenueWithout = rounded(revenue.subtract(m.pendingRevenue))
  const profitWithout = rounded(profit.subtract(pendingProfit))
  const diagnostic: ReportMoneyReadDiagnostic = {
    precision_mode: snapshot.precision_mode,
    complete: bucket.missingCostLines === 0,
    unknown_cost_lines: bucket.missingCostLines,
    contributing_rows: snapshot.row_count,
  }
  return attachReportDiagnostic({
    tx_count: bucket.tx,
    gross_sales_usd: m.gross.toNumber(places),
    store_discount_usd: m.storeDiscount.toNumber(places),
    membership_discount_usd: m.membershipDiscount.toNumber(places),
    discount_usd: discount.toNumber(places),
    item_discount_usd: m.itemDiscount.toNumber(places),
    total_discount_usd: totalDiscount.toNumber(places),
    tax_usd: m.tax.toNumber(places),
    delivery_usd: m.delivery.toNumber(places),
    store_delivery_usd: m.storeDelivery.toNumber(places),
    delivery_actual_cost_usd: m.deliveryActual.toNumber(places),
    delivery_actual_cost_count: bucket.deliveryActualCount,
    delivery_sale_count: bucket.deliverySaleCount,
    delivery_margin_usd: m.delivery.subtract(m.deliveryActual).toNumber(places),
    delivery_net_usd: deliveryNet.toNumber(places),
    recognized_delivery_usd: m.recognizedDelivery.toNumber(places),
    recognized_delivery_cost_usd: m.recognizedDeliveryCost.toNumber(places),
    pending_tx_count: bucket.pendingTx,
    pending_gross_sales_usd: m.pendingGross.toNumber(places),
    pending_store_discount_usd: m.pendingStoreDiscount.toNumber(places),
    pending_membership_discount_usd: m.pendingMembershipDiscount.toNumber(places),
    pending_delivery_usd: m.pendingDelivery.toNumber(places),
    pending_delivery_cost_usd: m.pendingDeliveryCost.toNumber(places),
    pending_cost_usd: pendingCost.toNumber(places),
    pending_profit_usd: rounded(profit).subtract(profitWithout).toNumber(places),
    pending_item_discount_usd: m.pendingItemDiscount.toNumber(places),
    cancelled_tx_count: bucket.cancelledTx,
    returned_cost_usd: m.cost.min(m.returnedCost).toNumber(places),
    returned_cost_shortfall_usd: returnedCostShortfall.toNumber(places),
    unvalued_tx_count: bucket.unvaluedTx,
    unvalued_cost_usd: m.unvaluedCost.toNumber(places),
    net_sales_usd: m.recognizedNet.toNumber(places),
    refund_usd: m.refund.toNumber(places),
    refund_charged_usd: m.refundCharged.toNumber(places),
    refund_excess_usd: m.refundExcess.toNumber(places),
    revenue_usd: revenue.toNumber(places),
    pending_revenue_usd: rounded(revenue).subtract(revenueWithout).toNumber(places),
    revenue_without_not_paid_usd: revenueWithout.toNumber(places),
    not_paid_owed_usd: m.notPaidOwed.toNumber(places),
    collected_total_usd: m.collected.toNumber(places),
    cost_usd: netCost.toNumber(places),
    profit_usd: profit.toNumber(places),
    profit_without_not_paid_usd: profitWithout.toNumber(places),
    avg_order_usd: bucket.tx > 0 ? revenue.divide(ReportExactDecimal.recorded(String(bucket.tx))).toNumber(places) : 0,
    cost_missing_snapshot_lines: bucket.missingCostLines,
    cost_known_lines: bucket.knownCostLines,
    cost_complete: bucket.missingCostLines === 0,
  }, diagnostic)
}

/** Reuse the canonical reducer when one caller needs several views of the
 * same verified snapshot. No second read and no parallel report formula. */
export function salesTotalsFromSnapshot(snapshot: SalesReportSnapshot, places = 2): SalesTotals {
  return exactReportTotals(snapshotBucket(snapshot), snapshot, places)
}

function snapshotBucket(snapshot: SalesReportSnapshot): ReportExactBucket {
  return aggregateReportSnapshot(snapshot, () => '').get('') || reportBucket()
}

export async function getBusinessSummarySalesRows(env: Env, f: SalesFilters): Promise<Array<Record<string, unknown>>> {
  const snapshot = await readSalesReportSnapshot(env, f)
  return businessSummarySalesRowsFromSnapshot(snapshot)
}

export function businessSummarySalesRowsFromSnapshot(snapshot: SalesReportSnapshot): Array<Record<string, unknown>> {
  return reportSaleFacts(snapshot).map((fact) => {
    const sale = fact.sale; const version = fact.version
    const revenue = fact.recognized ? fact.net.add(fact.adjustment).subtract(fact.refund) : ReportExactDecimal.zero()
    const rawCost = fact.recognized && fact.valued ? fact.cost.subtract(fact.returnedCost) : ReportExactDecimal.zero()
    const cost = rawCost.max(ReportExactDecimal.zero())
    const delivery = fact.recognized ? fact.delivery : ReportExactDecimal.zero()
    const deliveryActual = fact.recognized ? fact.deliveryActual : ReportExactDecimal.zero()
    const collected = fact.recognized ? reportCollected(fact) : ReportExactDecimal.zero()
    const raw = String(sale.created_at || '')
    const parsed = new Date(/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`)
    const row: Record<string, unknown> = {
      id: Number(sale.id), cursor_at: raw, date: raw,
      business_date: new Date(parsed.getTime() + 7 * 3_600_000).toISOString().slice(0, 10),
      receipt_number: String(sale.receipt_number || ''), branch: String(sale.branch_name || ''), cashier: String(sale.cashier_name || ''),
      customer: Number(sale.customer_is_anonymous) !== 0 ? '' : String(sale.customer_name || ''),
      customer_phone: String(sale.customer_phone || ''), payment_method: String(sale.payment_method || ''), status: reportStatus(sale),
      gross_sales_usd: reportMoney(sale, 'subtotal_usd', version).toNumber(BUCKET_MONEY_PLACES),
      // The line discounts the subtotal already took off: with them the list's Total sales is the report's.
      item_discount_usd: fact.itemDiscount.toNumber(BUCKET_MONEY_PLACES),
      store_discount_usd: reportMoney(sale, 'discount_usd', version).toNumber(BUCKET_MONEY_PLACES),
      membership_discount_usd: reportMoney(sale, 'membership_discount_usd', version).toNumber(BUCKET_MONEY_PLACES),
      tax_usd: reportMoney(sale, 'tax_usd', version).toNumber(BUCKET_MONEY_PLACES), delivery_usd: fact.delivery.toNumber(BUCKET_MONEY_PLACES),
      refund_usd: fact.refund.toNumber(BUCKET_MONEY_PLACES), net_revenue_usd: revenue.toNumber(BUCKET_MONEY_PLACES),
      pending_revenue_usd: fact.awaiting ? revenue.toNumber(BUCKET_MONEY_PLACES) : 0, collected_total_usd: collected.toNumber(BUCKET_MONEY_PLACES),
      cost_usd: cost.toNumber(BUCKET_MONEY_PLACES), cost_before_floor_usd: rawCost.toNumber(BUCKET_MONEY_PLACES), cost_missing_snapshot_lines: fact.missingCostLines,
      cost_complete: fact.missingCostLines === 0,
      gross_profit_usd: revenue.add(delivery).subtract(deliveryActual).subtract(cost).toNumber(BUCKET_MONEY_PLACES),
    }
    return attachReportDiagnostic(row, {
      precision_mode: snapshot.precision_mode, complete: fact.missingCostLines === 0,
      unknown_cost_lines: fact.missingCostLines, contributing_rows: snapshot.row_count,
    })
  })
}

// The item-level cost columns, written ONCE so every query that measured
// COGS measured it identically. Each caller supplies its own bucket column and
// GROUP BY; these are the money columns. Aliased `si` (sale_items) joined to
// `s` (sales).
//
// The status split moved from the WHERE into the CASEs so the awaiting cohort
// can be summed in the SAME round trip. cost_usd is byte-identical to the old
// `WHERE ... AND recognized` form, and pending_cost_usd comes for free instead
// of costing a second query on every report. Pair it with
// ITEM_COST_STATUS_CLAUSE.
//
// NOTE (corrected Sep 6 2026): recognizedExpr admits awaiting_payment, so an
// awaiting line lands in BOTH cost_usd and pending_cost_usd -- the pending
// column isolates the unpaid part of the realised figure rather than naming a
// cohort held outside it (clause 4 of the scoping rule). This is what keeps
// revenue and COGS a matched pair: the same sales are on both sides.
export const ITEM_COST_COLUMNS = `
             COALESCE(SUM(CASE WHEN ${recognizedValuedExpr('s.')} THEN si.cost_price_usd * si.quantity ELSE 0 END), 0) AS cost_usd,
             COALESCE(SUM(CASE WHEN ${recognizedExpr('s.')} AND NOT ${valuedSaleExpr('s.')} THEN si.cost_price_usd * si.quantity ELSE 0 END), 0) AS unvalued_cost_usd,
             COALESCE(SUM(CASE WHEN ${recognizedValuedExpr('s.')} AND si.cost_price_usd IS NULL THEN 1 ELSE 0 END), 0) AS missing_snapshot_lines,
             COALESCE(SUM(CASE WHEN ${awaitingExpr('s.')} THEN si.cost_price_usd * si.quantity ELSE 0 END), 0) AS pending_cost_usd,
             COALESCE(SUM(CASE WHEN ${recognizedExpr('s.')} THEN COALESCE(si.product_discount_usd, 0) + COALESCE(si.manual_discount_usd, 0) ELSE 0 END), 0) AS item_discount_usd,
             COALESCE(SUM(CASE WHEN ${awaitingExpr('s.')} THEN COALESCE(si.product_discount_usd, 0) + COALESCE(si.manual_discount_usd, 0) ELSE 0 END), 0) AS pending_item_discount_usd`
export const ITEM_COST_STATUS_CLAUSE = `(${recognizedExpr('s.')} OR ${awaitingExpr('s.')})`

interface ItemCostRow { cost_usd: number; unvalued_cost_usd: number; missing_snapshot_lines: number; pending_cost_usd: number; item_discount_usd: number; pending_item_discount_usd: number }

/**
 * Receipts VOIDED in the window, bucketed the same way everything else is.
 *
 * It needs its own query for one structural reason: whereActiveSales pushes
 * `sale_status <> 'cancelled'` into every other aggregate here (clause 2 of the
 * scoping rule -- a cancelled sale contributes 0 on both sides), so a cancelled
 * row is not reachable from the level query at all. Forcing `status:
 * 'cancelled'` reuses the SAME window, branch, time-of-day, shift and
 * maxSaleId construction rather than re-spelling it, and the count is the
 * window's own regardless of any status filter the caller applied -- "how many
 * were voided here" is asked beside the official count, not inside it.
 */
// The SQL alias is voided_tx_count, not cancelled_tx_count: the shift
// report next door has its own per-shift count query with a column literally
// aliased `cancelled`, and its test picks that statement out of the issued
// set by column name. Two different questions should not answer to one name.
// The RESPONSE field stays cancelled_tx_count -- that is the contract.
async function cancelledCountByBucket(env: Env, f: SalesFilters, bucketExpr: string | null): Promise<Map<string, number>> {
  const db = getDb(env)
  const { sql: whereSql, params } = whereActiveSales('sales', { ...f, status: 'cancelled' })
  const rows = await db.prepare(`
    SELECT ${bucketExpr ? `${bucketExpr} AS bucket,` : `'' AS bucket,`} COUNT(*) AS voided_tx_count
    FROM sales
    WHERE ${whereSql}
    ${bucketExpr ? 'GROUP BY bucket' : ''}
  `).all<{ bucket: string | number | null; voided_tx_count: number }>(params)
  return new Map((rows || []).map((r) => [r.bucket == null ? '' : String(r.bucket), num(r.voided_tx_count)]))
}

/** Same query, grouped, carrying the display label and entity id so a group
 *  with nothing BUT voids can still be rendered as a row. */
async function cancelledGroupCounts(env: Env, f: SalesFilters, exprs: { key: string; label: string; id: string }): Promise<Map<string, { count: number; label: string; entity_id: number | null }>> {
  const db = getDb(env)
  const { sql: whereSql, params } = whereActiveSales('sales', { ...f, status: 'cancelled' })
  const rows = await db.prepare(`
    SELECT ${exprs.key} AS grp_key, ${exprs.label} AS grp_label, ${exprs.id} AS grp_id,
           COUNT(*) AS voided_tx_count
    FROM sales
    WHERE ${whereSql}
    GROUP BY grp_key
  `).all<{ grp_key: string | number | null; grp_label: string | null; grp_id: number | null; voided_tx_count: number }>(params)
  return new Map((rows || []).map((r) => [
    r.grp_key == null ? '' : String(r.grp_key),
    { count: num(r.voided_tx_count), label: r.grp_label == null ? '' : String(r.grp_label), entity_id: r.grp_id == null ? null : Number(r.grp_id) },
  ]))
}

/**
 * Discount given away on the LINES, as opposed to on the invoice (S4-7).
 *
 * SalesTotals already carries the two invoice-level discounts --
 * store_discount_usd (the cashier's whole-sale discount) and
 * membership_discount_usd -- because both are columns on the sales row. The
 * item-level one has no header column at all: `sales.subtotal_usd` is the sum
 * of the LINE totals, which are already net of each line's own discount, so
 * the money never appears anywhere on the header. Recovering it means summing
 * the two per-line columns, and that is what this does.
 *
 * Same recognized-only basis as cost, and joined the same way, so
 * `revenue + item discount + invoice discount` reconciles against the
 * pre-discount value of what left the shelf.
 */
export async function getItemDiscountUsd(env: Env, f: SalesFilters): Promise<number> {
  const db = getDb(env)
  const { sql: whereSql, params } = whereActiveSales('s', f)
  const row = await db.prepare(`
    SELECT COALESCE(SUM(COALESCE(si.product_discount_usd, 0) + COALESCE(si.manual_discount_usd, 0)), 0) AS item_discount_usd
    FROM sale_items si
    JOIN sales s ON s.id = si.sale_id
    WHERE ${whereSql} AND ${recognizedExpr('s.')}
  `).get<{ item_discount_usd: number }>(params)
  return round2(num(row?.item_discount_usd))
}

/**
 * The awaiting-payment cohort's own item-level cost, kept OUT of `costUsd`.
 * A separate parameter rather than a fifth positional number so the call
 * sites read as what they are (S4R3-6).
 */
export interface DeriveTotalsOptions {
  /** The AWAITING cohort's COGS, despite the name -- pending_cost_usd. */
  costUsd?: number
  /** REQUIRED, not optional (Sep 6 2026, owner ask N6.6). Every entry point
   *  already computed it in the same ITEM_COST_COLUMNS round trip; leaving it
   *  optional meant a new caller could omit it and silently report
   *  item_discount_usd = 0 and a total_discount_usd short by the whole
   *  line-discount column, with nothing to catch it. The type catches it. */
  itemDiscountUsd: number
  pendingItemDiscountUsd?: number
  /** Receipts VOIDED in this bucket -- never reachable from `level`, whose
   *  own WHERE hides cancelled sales. Supplied by cancelledCountByBucket. */
  cancelledTxCount?: number
  /** COGS on recognized-but-unvalued receipts, held out of cost_usd. */
  unvaluedCostUsd?: number
  /** Stock removed entirely in this bucket, priced at cost (lib/removalLosses.ts).
   *  Omitted -> the five loss fields stay ABSENT, which is how a caller whose
   *  window cannot be matched to movements reports "not applicable". */
  removalLoss?: RemovalLossSummary | null
}

export function deriveTotals(level: Record<string, number>, costUsd: number, returnedCostUsd: number, options: DeriveTotalsOptions): SalesTotals {
  const txCount = num(level.tx_count)
  const grossSalesUsd = num(level.gross_sales_usd)
  const storeDiscountUsd = num(level.store_discount_usd)
  const membershipDiscountUsd = num(level.membership_discount_usd)
  const discountUsd = storeDiscountUsd + membershipDiscountUsd
  const taxUsd = num(level.tax_usd)
  const deliveryUsd = num(level.delivery_usd)
  const storeDeliveryUsd = num(level.store_delivery_usd)
  const deliveryActualCostUsd = num(level.delivery_actual_cost_usd)
  // Canonical revenue = NET SALES over recognized sales, minus customer refunds
  // (user directive Sep 1 2026). CORRECTED Sep 6 2026: the `recognized_*` fields
  // exclude ONLY cancelled -- awaiting_payment (unpaid credit) is INSIDE them,
  // per recognizedExpr and lineage commit fd7c49ba, and is additionally reported
  // through the pending_* subset. When a caller does not supply them we fall back
  // to the old gross-minus-discount basis so no other consumer of deriveTotals
  // silently zeroes out. gross_sales_usd / tax_usd / delivery_usd stay the full
  // display line items and are intentionally NOT changed.
  const hasRecognized = level.recognized_net_usd !== undefined && level.recognized_net_usd !== null
  const recognizedNetUsd = hasRecognized ? num(level.recognized_net_usd) : grossSalesUsd - discountUsd
  const refundUsd = num(level.refund_usd)
  const pendingRevenueUsd = num(level.pending_revenue_usd)
  const recognizedTaxUsd = hasRecognized ? num(level.recognized_tax_usd) : taxUsd
  const recognizedDeliveryUsd = hasRecognized ? num(level.recognized_delivery_usd) : deliveryUsd
  const recognizedStoreDeliveryUsd = hasRecognized ? num(level.recognized_store_delivery_usd) : storeDeliveryUsd
  const recognizedDeliveryCostUsd = hasRecognized ? num(level.recognized_delivery_cost_usd) : deliveryActualCostUsd
  const revenueUsd = recognizedNetUsd - refundUsd
  // "Total collected" (secondary): recognized revenue + tax + customer delivery
  // fee. This one uses the refund the till actually PAID OUT, not the
  // net-basis share, because it answers "what changed hands" rather than
  // "what did we earn". refund_paid_out_usd is carried for exactly that.
  const collectedNetUsd = hasRecognized ? num(level.collected_net_usd) : recognizedNetUsd
  const collectedTaxUsd = hasRecognized ? num(level.collected_tax_usd) : recognizedTaxUsd
  const collectedDeliveryUsd = hasRecognized ? num(level.collected_delivery_usd) : recognizedDeliveryUsd
  const collectedTotalUsd = collectedNetUsd + collectedTaxUsd + collectedDeliveryUsd - num(level.refund_paid_out_usd)
  // Goods back on the shelf are not cost of goods SOLD, floored at zero so a
  // reversal can never manufacture profit.
  //
  // CORRECTED Sep 6 2026. The floor's stated reason was "a return against a
  // sale outside the range" -- which cannot happen: a return is read through
  // its own sale (the retired returnedCostSql joined `JOIN sales s ON s.id = r.sale_id`;
  // the snapshot kernel does the same), so a return only ever reverses cost in its own sale's bucket. The reachable
  // cause is the opposite one: a SOLD line with a NULL cost_price_usd snapshot
  // contributes $0 to costUsd while the return_items row for the same goods
  // carries a real cost. The floor then silently absorbed the difference and
  // over-stated profit. It still floors -- a negative COGS is not a thing --
  // but the shortfall is now reported instead of vanishing, next to the
  // missing_snapshot_lines count that explains it.
  const netCostUsd = Math.max(0, costUsd - returnedCostUsd)
  const returnedCostShortfallUsd = Math.max(0, returnedCostUsd - costUsd)
  // Delivery contributes what it is worth, once: collected minus paid out. The
  // absorbed fee is NOT subtracted here -- see correction (a) in the header.
  const deliveryNetUsd = recognizedDeliveryUsd - recognizedDeliveryCostUsd
  const profitUsd = revenueUsd - netCostUsd + deliveryNetUsd
  // ---- the awaiting-payment subset, S4R3-6 --------------------------------
  // Same shape as the recognized figures above and computed with the same
  // formula. It is already inside revenueUsd, netCostUsd and profitUsd and is
  // returned only to show how much of those results is unpaid. It remains out
  // of collectedTotalUsd, and callers must not add or subtract it again.
  const pendingCostUsd = num(options.costUsd)
  const pendingDeliveryUsd = num(level.pending_delivery_usd)
  const pendingDeliveryCostUsd = num(level.pending_delivery_cost_usd)
  const pendingProfitUsd = pendingRevenueUsd - pendingCostUsd + (pendingDeliveryUsd - pendingDeliveryCostUsd)
  // Stock removed entirely, at cost. Spread LAST so the two after-losses
  // figures are derived from the very revenue/profit this object reports, and
  // absent altogether when the caller supplied no summary.
  const removalLoss = options.removalLoss
    ? removalLossTotals(round2(revenueUsd), round2(profitUsd), options.removalLoss)
    : null
  return {
    tx_count: txCount,
    gross_sales_usd: round2(grossSalesUsd),
    store_discount_usd: round2(storeDiscountUsd),
    membership_discount_usd: round2(membershipDiscountUsd),
    discount_usd: round2(discountUsd),
    item_discount_usd: round2(num(options.itemDiscountUsd)),
    total_discount_usd: round2(discountUsd + num(options.itemDiscountUsd)),
    tax_usd: round2(taxUsd),
    delivery_usd: round2(deliveryUsd),
    store_delivery_usd: round2(storeDeliveryUsd),
    delivery_actual_cost_usd: round2(deliveryActualCostUsd),
    delivery_actual_cost_count: num(level.delivery_actual_cost_count),
    delivery_sale_count: num(level.delivery_sale_count),
    // Margin over the CHARGED fees: what customers paid for delivery minus
    // what the couriers were actually paid.
    delivery_margin_usd: round2(deliveryUsd - deliveryActualCostUsd),
    delivery_net_usd: round2(deliveryNetUsd),
    recognized_delivery_usd: round2(recognizedDeliveryUsd),
    recognized_delivery_cost_usd: round2(recognizedDeliveryCostUsd),
    pending_tx_count: num(level.pending_tx_count),
    pending_gross_sales_usd: round2(num(level.pending_gross_sales_usd)),
    pending_store_discount_usd: round2(num(level.pending_store_discount_usd)),
    pending_membership_discount_usd: round2(num(level.pending_membership_discount_usd)),
    pending_delivery_usd: round2(pendingDeliveryUsd),
    pending_delivery_cost_usd: round2(pendingDeliveryCostUsd),
    pending_cost_usd: round2(pendingCostUsd),
    pending_profit_usd: round2(pendingProfitUsd),
    pending_item_discount_usd: round2(num(options.pendingItemDiscountUsd)),
    cancelled_tx_count: num(options.cancelledTxCount),
    returned_cost_usd: round2(Math.min(costUsd, returnedCostUsd)),
    returned_cost_shortfall_usd: round2(returnedCostShortfallUsd),
    unvalued_tx_count: num(level.unvalued_tx_count),
    unvalued_cost_usd: round2(num(options.unvaluedCostUsd)),
    net_sales_usd: round2(recognizedNetUsd),
    refund_usd: round2(refundUsd),
    refund_charged_usd: round2(num(level.refund_charged_usd)),
    refund_excess_usd: round2(num(level.refund_excess_usd)),
    revenue_usd: round2(revenueUsd),
    pending_revenue_usd: round2(pendingRevenueUsd),
    revenue_without_not_paid_usd: round2(revenueUsd - pendingRevenueUsd),
    not_paid_owed_usd: round2(num(level.not_paid_owed_usd)),
    collected_total_usd: round2(collectedTotalUsd),
    cost_usd: round2(netCostUsd),
    profit_usd: round2(profitUsd),
    profit_without_not_paid_usd: round2(profitUsd - pendingProfitUsd),
    avg_order_usd: txCount > 0 ? round2(revenueUsd / txCount) : 0,
    cost_missing_snapshot_lines: num(level.missing_snapshot_lines),
    cost_known_lines: num(level.cost_known_lines),
    cost_complete: num(level.missing_snapshot_lines) === 0,
    ...(removalLoss || {}),
  }
}

// A bucket whose ONLY activity was a VOID has no level row at all --
// whereActiveSales hides cancelled sales -- so it used to disappear from the
// series entirely and a chart drew one straight line across a day that did
// have activity. Union the cancelled buckets back in as zero-money rows.
function unionBuckets(levelKeys: Iterable<string>, cancelled: Map<string, number>): string[] {
  const seen = new Set<string>(levelKeys)
  for (const k of cancelled.keys()) if (k !== '') seen.add(k)
  return [...seen]
}

/** hasRecognized must stay true for a synthesised bucket, or deriveTotals
 *  falls back to the gross-minus-discount basis and reports a phantom. */
const VOID_ONLY_LEVEL: Record<string, number> = { tx_count: 0, recognized_net_usd: 0 }

/** The totals of one verified window without the removal-loss block, for a comparison that reads revenue and sale count only. */
export async function getSalesTotalsWithoutLosses(env: Env, f: SalesFilters): Promise<SalesTotals> {
  return routeReportRead(env, 'totals_without_losses',
    async () => salesTotalsFromSnapshot(await readSalesReportSnapshotLegacy(env, f)),
    async () => {
      const snapshot = reportDashboardDateFiltersEligible(f)
        ? await readSalesReportAtomicTotalsSnapshot(env, f, false, null, {}, 'dashboard', true)
        : await readSalesReportSnapshotForPurpose(env, f, false, undefined, {}, 'full')
      return salesTotalsFromSnapshot(snapshot)
    })
}

/**
 * One PHASE's report snapshot, shared. getSalesTotals and getPaymentMethodBreakdown both read `readSalesReportSnapshot(env, f)` (no delivery fees, no scope), so two
 * readers of the SAME window in the SAME phase -- the Telegram shift report prints both -- may pass one memo and run the two-pass reader once. The memo holds the
 * promise, is made per phase by the caller and dropped with it (lib/shiftReconciliation.ts ShiftReadMemo is the same Map); nothing is kept across requests.
 */
export type ReportReadMemo = Map<string, Promise<unknown>>
/**
 * `withDeliveryFees` (wave 3, M9 step 5): the snapshot the delivery-contact breakdown reads is the same two passes plus the window's courier-fee rows, and nothing
 * that totals or payment methods compute looks at those rows (deliveryFees is consumed only by deliveryContactTotalsFromSnapshot). A phase that prints all three --
 * the Telegram shift report -- asks for the superset once and the three readers share it, instead of running the two-pass reader twice.
 */
function readWindowSnapshot(env: Env, f: SalesFilters & { contactId?: number | string | null }, memo?: ReportReadMemo, withDeliveryFees = false): Promise<SalesReportSnapshot> {
  if (!memo) return readSalesReportSnapshot(env, f, withDeliveryFees)
  const key = `report-snapshot|${withDeliveryFees ? 'fees|' : ''}${JSON.stringify(f)}`
  let hit = memo.get(key) as Promise<SalesReportSnapshot> | undefined
  if (!hit) { hit = readSalesReportSnapshot(env, f, withDeliveryFees); memo.set(key, hit) }
  return hit
}

export async function getSalesTotals(env: Env, f: SalesFilters, memo?: ReportReadMemo, withDeliveryFees = false): Promise<SalesTotals> {
  const [snapshot, loss] = await Promise.all([
    readWindowSnapshot(env, f, memo, withDeliveryFees),
    removalLossesFor(env, f),
  ])
  return withRemovalLosses(salesTotalsFromSnapshot(snapshot), loss)
}

function periodKeyFor(sale: ReportScalarRow, granularity: 'day' | 'week' | 'month'): string {
  const raw = String(sale.created_at || '')
  const parsed = new Date(/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`)
  const local = new Date(parsed.getTime() + 7 * 60 * 60 * 1000)
  const day = local.toISOString().slice(0, 10)
  if (granularity === 'month') return day.slice(0, 7)
  if (granularity === 'week') {
    const dow = local.getUTCDay(); const back = dow === 0 ? 6 : dow - 1
    return new Date(local.getTime() - back * 86_400_000).toISOString().slice(0, 10)
  }
  return day
}

/** Reuse an already-read snapshot for the period-bucketed trend series (the
 * Dashboard revenue/cost/profit line chart and count bar chart) instead of a
 * second full keyset read -- see getSalesTotalsAndPeriodSeries below, the
 * only caller that needs both views of the same window. */
function salesPeriodRowsFromSnapshot(snapshot: SalesReportSnapshot, granularity: 'day' | 'week' | 'month'): SalesPeriodRow[] {
  const bucketFor = (sale: ReportScalarRow) => periodKeyFor(sale, granularity)
  return [...aggregateReportSnapshot(snapshot, bucketFor).entries()].map(([period, bucket]) => {
    const totals = exactReportTotals(bucket, snapshot, BUCKET_MONEY_PLACES)
    return { period, date: period, count: totals.tx_count, tx_count: totals.tx_count,
      revenue_usd: totals.revenue_usd, gross_sales_usd: totals.gross_sales_usd, refund_usd: totals.refund_usd,
      discount_usd: totals.discount_usd, item_discount_usd: totals.item_discount_usd,
      total_discount_usd: totals.total_discount_usd, tax_usd: totals.tax_usd, delivery_usd: totals.delivery_usd,
      cost_usd: totals.cost_usd, profit_usd: totals.profit_usd, cancelled_tx_count: totals.cancelled_tx_count,
      cost_missing_snapshot_lines: totals.cost_missing_snapshot_lines, cost_known_lines: totals.cost_known_lines, cost_complete: totals.cost_complete }
  }).sort((a, b) => a.period.localeCompare(b.period))
}

// Period-bucketed trend series (for the Dashboard revenue/cost/profit line
// chart and count bar chart). Reads one snapshot and buckets it in JS -- same
// fan-out-avoidance reasoning as getSalesTotals above.
export async function getSalesPeriodSeries(env: Env, f: SalesFilters, granularity: 'day' | 'week' | 'month'): Promise<SalesPeriodRow[]> {
  const snapshot = await readSalesReportSnapshot(env, f)
  return salesPeriodRowsFromSnapshot(snapshot, granularity)
}

// P11-14 (all-time dashboard timeout): the Dashboard's analytics card and its
// trend chart used to call getSalesTotals() and getSalesPeriodSeries()
// separately even though both take the SAME filters -- each one reads its
// own full snapshot (readSalesReportSnapshot keyset-pages sales, sale_items,
// returns and return_items TWICE per read, as a concurrent-write guard), so
// the pair cost FOUR full paginated reads of the same rows. Over an all-time
// window with years of imported sales this serialized enough D1 round trips
// to blow past the Worker's request budget before it could finish, which is
// what the owner saw as a hang rather than a fast, honest error. One shared
// snapshot read now backs both figures; non-temporal reads use the bounded atomic path.
export async function getSalesTotalsAndPeriodSeries(
  env: Env,
  f: SalesFilters,
  granularity: 'day' | 'week' | 'month',
  rankingLimit = DASHBOARD_TOP_ROWS,
): Promise<{ totals: SalesTotals; periodSeries: SalesPeriodRow[]; lossPeriods?: RemovalLossPeriod[]; byPayment: DashboardPaymentRow[]; byBranch: DashboardBranchRow[] } & DashboardRankings> {
  const fromSnapshot = (snapshot: SalesReportSnapshot, loss: Awaited<ReturnType<typeof removalLossReportFor>>) => ({
    totals: withRemovalLosses(salesTotalsFromSnapshot(snapshot), loss?.total ?? null),
    periodSeries: salesPeriodRowsFromSnapshot(snapshot, granularity),
    // On their own, not in periodSeries: a day with a removal and no sale is a row only for who may see losses.
    ...(loss ? { lossPeriods: loss.periods } : {}),
    ...dashboardSplitsFromSnapshot(snapshot),
    ...dashboardRankingsFromSnapshot(snapshot, rankingLimit),
  })
  return routeReportRead(env, 'totals_and_series',
    async () => {
      const [snapshot, loss] = await Promise.all([readSalesReportSnapshotLegacy(env, f), removalLossReportFor(env, f, granularity)])
      return fromSnapshot(snapshot, loss)
    },
    async () => {
      const [snapshot, loss] = await Promise.all([
        reportAtomicFiltersEligible(f)
          ? readSalesReportAtomicTotalsSnapshot(env, f, false, null, {}, reportDashboardAllTimeProjectionEligible(f) ? 'dashboard' : 'full')
          : reportDashboardDateFiltersEligible(f)
            ? readSalesReportAtomicTotalsSnapshot(env, f, false, null, {}, 'dashboard', true)
            : readSalesReportSnapshotForPurpose(env, f, false, undefined, {}, 'full'),
        removalLossReportFor(env, f, granularity),
      ])
      return fromSnapshot(snapshot, loss)
    })
}

// The Dashboard's payment-method and branch cards read the SAME snapshot and the SAME grouped buckets as
// Reports (rounding adjustment included), at 4 places: split rows carry 4 decimals, a single headline keeps cents.
export interface DashboardPaymentRow { method: string; payment_method: string; count: number; revenue_usd: number }
export interface DashboardBranchRow { branch_id: number | null; branch_name: string; tx_count: number; count: number; revenue_usd: number }

function revenueFirst(a: SalesGroupedRow, b: SalesGroupedRow): number {
  return b.revenue_usd - a.revenue_usd || b.tx_count - a.tx_count || a.label.localeCompare(b.label)
}

export function dashboardSplitsFromSnapshot(snapshot: SalesReportSnapshot): { byPayment: DashboardPaymentRow[]; byBranch: DashboardBranchRow[] } {
  // A group that only ever held voided sales has no revenue and no count to show.
  const live = (groupBy: SalesGroupKey) => groupedRowsFromSnapshot(snapshot, groupBy).filter((row) => row.tx_count > 0).sort(revenueFirst)
  return {
    byPayment: live('payment_method').map((row) => ({
      method: row.label || 'Unknown', payment_method: row.label || 'Unknown', count: row.tx_count, revenue_usd: row.revenue_usd,
    })),
    byBranch: live('branch').map((row) => ({
      branch_id: row.entity_id, branch_name: row.label || 'Unassigned', tx_count: row.tx_count, count: row.tx_count, revenue_usd: row.revenue_usd,
    })),
  }
}

// The Dashboard's other four rankings -- top customers, busy hours, top products by revenue and by quantity --
// and their "view more" lists read the SAME verified snapshot and the SAME buckets as Reports, at 4 places, so a
// ranked row is the Reports row of the same key and the rows add up to the window revenue.
export interface DashboardCustomerRow {
  customer_name: string; sale_count: number; gross_revenue_usd: number
  store_discount_usd: number; membership_discount_usd: number; total_refund_usd: number; net_revenue_usd: number
}
export interface DashboardHourRow { hour: number; count: number; revenue_usd: number }
export interface DashboardProductRow { product_id: number | null; product_name: string; qty_sold: number; revenue_usd: number }
export interface DashboardRankings {
  topCustomers: DashboardCustomerRow[]
  hourlyDist: DashboardHourRow[]
  topProducts: DashboardProductRow[]
  topProductsQty: DashboardProductRow[]
}
export const DASHBOARD_TOP_ROWS = 20

export type DashboardRankKind = 'top_customers' | 'top_products' | 'top_products_qty'

function customerRanking(snapshot: SalesReportSnapshot, limit: number): DashboardCustomerRow[] {
  return groupedRowsFromSnapshot(snapshot, 'customer').filter((row) => row.tx_count > 0).sort(revenueFirst).slice(0, limit)
    .map((row) => ({
      customer_name: row.label, sale_count: row.tx_count, gross_revenue_usd: row.gross_sales_usd,
      store_discount_usd: row.store_discount_usd, membership_discount_usd: row.membership_discount_usd,
      total_refund_usd: row.refund_usd, net_revenue_usd: row.revenue_usd,
    }))
}

function productRanking(groups: ProductRevenueGroup[], kind: 'top_products' | 'top_products_qty', limit: number): DashboardProductRow[] {
  return [...groups].sort(kind === 'top_products' ? byProductRevenue : byProductQty).slice(0, limit).map((group) => ({
    product_id: group.id, product_name: group.name, qty_sold: group.qty.toNumber(2), revenue_usd: group.units / MONEY_UNITS,
  }))
}

/** Pure: the four rankings of one verified snapshot. Product names are the sale lines' own; applyLiveProductNames swaps in the current ones. */
export function dashboardRankingsFromSnapshot(snapshot: SalesReportSnapshot, limit = DASHBOARD_TOP_ROWS): DashboardRankings {
  const hourlyDist = groupedRowsFromSnapshot(snapshot, 'hour').filter((row) => row.tx_count > 0)
    .map((row) => ({ hour: Number(row.key), count: row.tx_count, revenue_usd: row.revenue_usd })).sort((a, b) => a.hour - b.hour)
  const { groups } = productRevenueGroups(snapshot)
  return {
    topCustomers: customerRanking(snapshot, limit), hourlyDist,
    topProducts: productRanking(groups, 'top_products', limit), topProductsQty: productRanking(groups, 'top_products_qty', limit),
  }
}

/** Pure: ONE ranking of a verified snapshot, the rows the card of the same kind keeps, without building the other three. */
export function dashboardRankingFromSnapshot(snapshot: SalesReportSnapshot, kind: DashboardRankKind, limit: number): Array<DashboardCustomerRow | DashboardProductRow> {
  return kind === 'top_customers' ? customerRanking(snapshot, limit) : productRanking(productRevenueGroups(snapshot).groups, kind, limit)
}

/** The product rows under their CURRENT names (a renamed or merged product shows its current name; the sale line's name is the fallback). One lookup for every list given. */
export async function applyLiveProductNames<T extends { product_id: number | null; product_name: string }>(env: Env, lists: T[][]): Promise<T[][]> {
  const ids = [...new Set(lists.flat().map((row) => row.product_id).filter((id): id is number => id != null))]
  if (!ids.length) return lists
  const live = await liveProductNames(env, ids)
  return lists.map((list) => list.map((row) => ({ ...row, product_name: (row.product_id != null && live.get(row.product_id)) || row.product_name })))
}

/** The Dashboard "view more" list of one ranking: the same snapshot, the same buckets, just more rows than the card keeps. Product names are the sale lines' own (see applyLiveProductNames). */
export async function dashboardRankingRows(
  env: Env, f: SalesFilters, kind: DashboardRankKind, limit: number,
): Promise<Array<DashboardCustomerRow | DashboardProductRow>> {
  return dashboardRankingFromSnapshot(await readSalesReportSnapshot(env, f), kind, limit)
}

// The Sales export preview's two splits, by the same rule as the Dashboard cards above: the export's own verified
// snapshot, each sale at the kernel's revenue, at 4 places, so the rows add up to the window revenue exactly;
// only the single headline stays in cents.
export interface ExportStatusRow { status: string; count: number; revenue: number }
export interface ExportProductRow { product_id: number | null; product_name: string; qty_sold: number; revenue_usd: number }

export function exportStatusSplitFromSnapshot(snapshot: SalesReportSnapshot): ExportStatusRow[] {
  return [...aggregateReportSnapshot(snapshot, (sale) => reportStatus(sale)).entries()].map(([status, bucket]) => ({
    status,
    // Voided sales keep their count and a zero revenue.
    count: bucket.tx + bucket.cancelledTx,
    revenue: exactReportTotals(bucket, snapshot, BUCKET_MONEY_PLACES).revenue_usd,
  })).sort((a, b) => b.revenue - a.revenue || a.status.localeCompare(b.status))
}

const MONEY_UNITS = 10 ** BUCKET_MONEY_PLACES
const EXPORT_PRODUCT_ROWS = 99
const toUnits = (value: ReportExactDecimal): number => Math.round(value.toNumber(BUCKET_MONEY_PLACES) * MONEY_UNITS)

/** `total` units split across `weights` with no unit lost or invented (largest remainder, ties to the earlier line); null when no weight can carry it. */
function allocateUnits(total: number, weights: number[]): number[] | null {
  const sum = weights.reduce((acc, weight) => acc + weight, 0)
  if (!(sum > 0)) return null
  const abs = Math.abs(total)
  const raw = weights.map((weight) => (abs * weight) / sum)
  const parts = raw.map((value) => Math.floor(value))
  const left = abs - parts.reduce((acc, part) => acc + part, 0)
  const order = raw.map((value, index) => ({ index, rest: value - Math.floor(value) })).sort((a, b) => b.rest - a.rest || a.index - b.index)
  for (let i = 0; i < left; i += 1) parts[order[i % order.length].index] += 1
  return parts.map((part) => (total < 0 ? -part : part))
}

type ProductRevenueGroup = { key: string; id: number | null; name: string; qty: ReportExactDecimal; units: number }

/**
 * Revenue and quantity per product over the recognized sales of the snapshot.
 * Each sale's revenue (net + rounding adjustment - refund, the kernel's one
 * definition) is split across that sale's product lines by their share of the
 * line value. A sale with no line value cannot be split: its revenue comes back
 * as `unallocated`, its quantities still count. The export preview and the
 * Dashboard's top-product lists both read this, so they cannot disagree.
 */
function productRevenueGroups(snapshot: SalesReportSnapshot): { groups: ProductRevenueGroup[]; unallocated: number } {
  const itemsBySale = new Map<number, ReportScalarRow[]>()
  for (const item of snapshot.items) { const id = Number(item.sale_id); itemsBySale.set(id, [...(itemsBySale.get(id) || []), item]) }
  const groups = new Map<string, ProductRevenueGroup>()
  let unallocated = 0
  for (const fact of reportSaleFacts(snapshot)) {
    if (!fact.recognized) continue
    const lines = new Map<string, { key: string; id: number | null; name: string; weight: number; qty: ReportExactDecimal }>()
    for (const item of itemsBySale.get(Number(fact.sale.id)) || []) {
      const id = item.product_id == null ? null : Number(item.product_id)
      const name = String(item.product_name || '')
      const key = id == null ? `name:${name.trim().toLowerCase()}` : `id:${id}`
      const line = lines.get(key) || { key, id, name, weight: 0, qty: ReportExactDecimal.zero() }
      line.weight += Math.max(0, toUnits(reportMoney(item, 'total_usd', fact.version)))
      line.qty = line.qty.add(ReportExactDecimal.quantity(item.quantity as string | number))
      line.name = name || line.name
      lines.set(key, line)
    }
    const list = [...lines.values()]
    const units = toUnits(fact.net.add(fact.adjustment).subtract(fact.refund))
    const shares = allocateUnits(units, list.map((line) => line.weight))
    if (!shares) unallocated += units
    list.forEach((line, index) => {
      const group = groups.get(line.key) || { key: line.key, id: line.id, name: line.name, qty: ReportExactDecimal.zero(), units: 0 }
      group.qty = group.qty.add(line.qty)
      group.units += shares ? shares[index] : 0
      group.name = line.name || group.name
      groups.set(line.key, group)
    })
  }
  return { groups: [...groups.values()], unallocated }
}

const byProductRevenue = (a: ProductRevenueGroup, b: ProductRevenueGroup): number =>
  b.units - a.units || b.qty.compare(a.qty) || a.name.localeCompare(b.name) || (a.id ?? 0) - (b.id ?? 0)
const byProductQty = (a: ProductRevenueGroup, b: ProductRevenueGroup): number =>
  b.qty.compare(a.qty) || b.units - a.units || a.name.localeCompare(b.name) || (a.id ?? 0) - (b.id ?? 0)

/** Current names of products, one statement per 99 ids. */
async function liveProductNames(env: Env, ids: number[]): Promise<Map<number, string>> {
  const live = new Map<number, string>()
  for (let from = 0; from < ids.length; from += 99) {
    const slice = ids.slice(from, from + 99)
    // sql-bound-params: bounded by construction -- sliced to 99 ids per statement, under D1's 100-parameter limit.
    // (Not routed through the chunk helper on purpose: this module is compiled by tests that copy a fixed
    // dependency list, and the lookup must stay one statement for any list this module produces today.)
    const rows = await getDb(env).prepare(`SELECT id, name FROM products WHERE id IN (${slice.map(() => '?').join(',')})`).all<{ id: number; name: string | null }>(slice)
    for (const row of rows || []) if (row.name) live.set(Number(row.id), String(row.name))
  }
  return live
}

/**
 * The export preview's product split: the top products, one "Other products" row
 * for the overflow, and the unallocated row when there is one, so the rows add up
 * to the window revenue exactly.
 */
export async function exportProductSplitFromSnapshot(env: Env, snapshot: SalesReportSnapshot): Promise<ExportProductRow[]> {
  const { groups, unallocated } = productRevenueGroups(snapshot)
  const ranked = groups.sort(byProductRevenue)
  const named = ranked.slice(0, unallocated !== 0 ? EXPORT_PRODUCT_ROWS - 1 : EXPORT_PRODUCT_ROWS)
  const rest = ranked.slice(named.length)
  // A renamed or merged product exports under its current name; the sale's own
  // snapshot name is the fallback for a product that no longer exists.
  const ids = named.map((group) => group.id).filter((id): id is number => id != null)
  const live = ids.length ? await liveProductNames(env, ids) : new Map<number, string>()
  const rows: ExportProductRow[] = named.map((group) => ({
    product_id: group.id, product_name: (group.id != null && live.get(group.id)) || group.name,
    qty_sold: group.qty.toNumber(2), revenue_usd: group.units / MONEY_UNITS,
  }))
  if (rest.length) {
    rows.push({ product_id: null, product_name: 'Other products', qty_sold: rest.reduce((acc, group) => acc.add(group.qty), ReportExactDecimal.zero()).toNumber(2),
      revenue_usd: rest.reduce((acc, group) => acc + group.units, 0) / MONEY_UNITS })
  }
  if (unallocated !== 0) rows.push({ product_id: null, product_name: 'Unallocated sales', qty_sold: 0, revenue_usd: unallocated / MONEY_UNITS })
  return rows.sort((a, b) => b.revenue_usd - a.revenue_usd || b.qty_sold - a.qty_sold || a.product_name.localeCompare(b.product_name))
}

// ---- Phase X (Part 395): daily report + per-contact delivery totals -------
// Same single-source rule as everything above: these are KERNEL functions so
// the Sales daily report, the delivery-contact drill and any export all
// agree. USD-centric like the rest of the file (KHR derives at display).

export interface PaymentMethodBreakdownRow {
  payment_method: string
  tx_count: number
  // What actually changed hands for these sales: total_usd plus the
  // customer-PAID delivery fee (a store-absorbed fee was never collected).
  collected_usd: number
  total_usd: number
}

export interface DeliveryContactTotalsRow {
  delivery_contact_id: number | null
  delivery_contact_name: string
  deliveries: number
  charged_fee_usd: number
  absorbed_fee_usd: number
  // NULL actual costs don't count (same honesty rule as SalesTotals):
  // actual_cost_count says how many deliveries carried a recorded cost.
  actual_cost_usd: number
  actual_cost_count: number
  linked_expense_count: number
  linked_expense_usd: number
  linked_expense_khr: number
  delivery_margin_usd: number
  last_delivery_at: string | null
  last_expense_at: string | null
  // ---- additive (peer reports-redesign lane, Sep 6 2026) ----------------
  // charged_fee_usd split by whether the sale it rode on has been settled.
  // The two always sum back to charged_fee_usd: the window is recognized
  // sales, and every recognized sale is either collected or awaiting
  // payment. Nothing here re-derives a fee -- it is the same
  // customerDeliveryFeeExpr, cut by sale status.
  paid_fee_usd: number
  receivable_fee_usd: number
  // How the settled fees were taken, so a courier line reconciles against a
  // till. Only methods with a fee appear.
  paid_by_method: { payment_method: string; count: number; fee_usd: number }[]
}

// One receipt inside a day's drill. revenue_usd is computed the SAME way the
// kernel defines revenue -- net sale (subtotal minus both discounts) minus this
// sale's own customer refunds, and 0 only for a cancelled sale. Awaiting-payment
// credit remains recognized, so these rows sum to the day's revenue_usd. The
// single-source rule applied per row: the per-sale breakdown can never disagree
// with the day total above it.
export interface SalesDayRow {
  id: number
  receipt_number: string
  created_at: string
  customer_name: string
  payment_method: string
  sale_status: string
  revenue_usd: number
  discount_usd: number
  collected_usd: number
}

export interface SalesDayReport {
  date: string
  totals: SalesTotals
  payment_methods: PaymentMethodBreakdownRow[]
  delivery_contacts: DeliveryContactTotalsRow[]
  discounts: {
    store_usd: number
    membership_usd: number
    store_tx_count: number
    membership_tx_count: number
  }
  // The individual receipts making up the day (newest first, capped).
  sales: SalesDayRow[]
}

export function paymentMethodBreakdownFromSnapshot(snapshot: SalesReportSnapshot): PaymentMethodBreakdownRow[] {
  const methods = new Map<string, { tx_count: number; collected: ReportExactDecimal; total: ReportExactDecimal }>()
  const none = () => ({ tx_count: 0, collected: ReportExactDecimal.zero(), total: ReportExactDecimal.zero() })
  for (const fact of reportSaleFacts(snapshot)) {
    const sale = fact.sale
    const method = reportMethodLabel(sale)
    const found = methods.get(method) || none()
    found.tx_count += 1
    found.total = found.total.add(reportMoney(sale, 'total_usd', fact.version))
    if (fact.recognized) found.collected = found.collected.add(reportCollected(fact))
    methods.set(method, found)
  }
  // A method that only paid refunds gets a row of its own: 0 sales, and less than nothing collected.
  for (const move of reportSaleFacts(snapshot).flatMap((fact) => fact.refundMoves)) {
    const label = methods.has(move.method) ? move.method : [...methods.keys()].find((known) => known.toLowerCase() === move.method.toLowerCase()) ?? move.method
    const found = methods.get(label) || none()
    found.collected = found.collected.add(move.usd)
    methods.set(label, found)
  }
  return [...methods.entries()].map(([payment_method, value]) => ({
    payment_method, tx_count: value.tx_count, collected_usd: value.collected.toNumber(BUCKET_MONEY_PLACES), total_usd: value.total.toNumber(BUCKET_MONEY_PLACES),
  })).sort((a, b) => b.collected_usd - a.collected_usd)
}

export async function getPaymentMethodBreakdown(env: Env, f: SalesFilters, memo?: ReportReadMemo, withDeliveryFees = false): Promise<PaymentMethodBreakdownRow[]> {
  const snapshot = await readWindowSnapshot(env, f, memo, withDeliveryFees)
  if (snapshot) return paymentMethodBreakdownFromSnapshot(snapshot)
  const db = getDb(env)
  const { sql: whereSql, params } = whereActiveSales('sales', f)
  const rows = await db.prepare(`
    SELECT COALESCE(NULLIF(TRIM(payment_method), ''), 'Unknown') AS payment_method,
           COUNT(*) AS tx_count,
           COALESCE(SUM(total_usd), 0) AS total_usd,
           COALESCE(SUM(${collectedExpr('')}), 0) AS collected_usd
    FROM sales
    WHERE ${whereSql}
    GROUP BY COALESCE(NULLIF(TRIM(payment_method), ''), 'Unknown')
    ORDER BY collected_usd DESC
  `).all<Record<string, unknown>>(params)
  return (rows || []).map((r) => ({
    payment_method: String(r.payment_method || 'Unknown'),
    tx_count: num(r.tx_count),
    collected_usd: round2(num(r.collected_usd)),
    total_usd: round2(num(r.total_usd)),
  }))
}

// Per-courier totals over a range -- X3's "check expenses of delivery by
// contact". Grouped by the LINK (delivery_contact_id) with the name snapshot
// merged per id in JS, so a renamed contact still shows as one line under
// its latest name; unlinked deliveries group by their name snapshot alone
// (imported history links by id where the contact exists -- T3).
function deliveryContactTotalsFromSnapshot(
  snapshot: SalesReportSnapshot,
  f: SalesFilters & { contactId?: number | string | null },
): DeliveryContactTotalsRow[] {
  type ExactDelivery = Omit<DeliveryContactTotalsRow,
    'charged_fee_usd' | 'absorbed_fee_usd' | 'paid_fee_usd' | 'receivable_fee_usd' | 'actual_cost_usd'
    | 'linked_expense_usd' | 'linked_expense_khr' | 'delivery_margin_usd' | 'paid_by_method'> & {
      charged: ReportExactDecimal; absorbed: ReportExactDecimal; paid: ReportExactDecimal; receivable: ReportExactDecimal
      actual: ReportExactDecimal; expenseUsd: ReportExactDecimal; expenseKhr: ReportExactDecimal
      methods: Map<string, { count: number; fee: ReportExactDecimal }>; _lastAt: string
    }
  const groups = new Map<string, ExactDelivery>()
  const groupFor = (id: number | null, name: string) => {
    const key = id == null ? `name:${name.toLowerCase()}` : `id:${id}`
    let group = groups.get(key)
    if (!group) {
      group = { delivery_contact_id: id, delivery_contact_name: name, deliveries: 0, actual_cost_count: 0,
        linked_expense_count: 0, last_delivery_at: null, last_expense_at: null,
        charged: ReportExactDecimal.zero(), absorbed: ReportExactDecimal.zero(), paid: ReportExactDecimal.zero(),
        receivable: ReportExactDecimal.zero(), actual: ReportExactDecimal.zero(), expenseUsd: ReportExactDecimal.zero(),
        expenseKhr: ReportExactDecimal.zero(), methods: new Map(), _lastAt: '' }
      groups.set(key, group)
    }
    return group
  }
  const requestedContact = f.contactId == null || f.contactId === '' ? null : Number(f.contactId)
  for (const sale of snapshot.sales) {
    if (Number(sale.is_delivery) !== 1) continue
    const id = sale.delivery_contact_id == null ? null : Number(sale.delivery_contact_id)
    if (requestedContact != null && id !== requestedContact) continue
    const name = String(sale.delivery_contact_name || '').trim()
    const group = groupFor(id, name)
    const version = reportVersion(sale)
    const fee = reportMoney(sale, 'delivery_fee_usd', version)
    const customerFee = String(sale.delivery_fee_paid_by || 'customer') === 'store' ? ReportExactDecimal.zero() : fee
    group.deliveries += 1
    group.charged = group.charged.add(customerFee)
    if (String(sale.delivery_fee_paid_by || 'customer') === 'store') group.absorbed = group.absorbed.add(fee)
    if (reportAwaiting(sale)) group.receivable = group.receivable.add(customerFee)
    else if (reportStatus(sale) !== 'cancelled') {
      group.paid = group.paid.add(customerFee)
      const method = String(sale.payment_method || '').trim() || 'Unknown'
      const found = group.methods.get(method) || { count: 0, fee: ReportExactDecimal.zero() }
      found.count += 1; found.fee = found.fee.add(customerFee); group.methods.set(method, found)
    }
    if (sale.delivery_actual_cost_usd != null) {
      group.actual = group.actual.add(reportMoney(sale, 'delivery_actual_cost_usd', version, false))
      group.actual_cost_count += 1
    }
    const createdAt = String(sale.created_at || '')
    if (createdAt > group._lastAt) { group._lastAt = createdAt; group.last_delivery_at = createdAt || null; if (name) group.delivery_contact_name = name }
  }
  for (const fee of snapshot.deliveryFees) {
    const id = Number(fee.delivery_contact_id)
    const name = String(fee.delivery_contact_name || '').trim()
    const group = groupFor(id, name)
    group.linked_expense_count += 1
    group.expenseUsd = group.expenseUsd.add(ReportExactDecimal.recorded(fee.amount_usd as string | number))
    group.expenseKhr = group.expenseKhr.add(ReportExactDecimal.recorded(fee.amount_khr as string | number))
    const createdAt = String(fee.created_at || '')
    if (!group.last_expense_at || createdAt > group.last_expense_at) group.last_expense_at = createdAt || null
    if (!group.delivery_contact_name && name) group.delivery_contact_name = name
  }
  return [...groups.values()].map((group) => ({
    delivery_contact_id: group.delivery_contact_id, delivery_contact_name: group.delivery_contact_name,
    deliveries: group.deliveries, charged_fee_usd: group.charged.toNumber(BUCKET_MONEY_PLACES), absorbed_fee_usd: group.absorbed.toNumber(BUCKET_MONEY_PLACES),
    paid_fee_usd: group.paid.toNumber(BUCKET_MONEY_PLACES), receivable_fee_usd: group.receivable.toNumber(BUCKET_MONEY_PLACES), actual_cost_usd: group.actual.toNumber(BUCKET_MONEY_PLACES),
    actual_cost_count: group.actual_cost_count, linked_expense_count: group.linked_expense_count,
    linked_expense_usd: group.expenseUsd.toNumber(BUCKET_MONEY_PLACES), linked_expense_khr: group.expenseKhr.toNumber(BUCKET_MONEY_PLACES),
    delivery_margin_usd: group.charged.subtract(group.actual).toNumber(BUCKET_MONEY_PLACES), last_delivery_at: group.last_delivery_at,
    last_expense_at: group.last_expense_at, paid_by_method: [...group.methods.entries()].map(([payment_method, value]) => ({
      payment_method, count: value.count, fee_usd: value.fee.toNumber(BUCKET_MONEY_PLACES),
    })).sort((a, b) => b.fee_usd - a.fee_usd || a.payment_method.localeCompare(b.payment_method)),
  })).sort((a, b) => (b.deliveries + b.linked_expense_count) - (a.deliveries + a.linked_expense_count))
}

/** The Overview's sales block off ONE snapshot: its totals, payment-method
 *  fold and courier fold read the same rows once, as getSalesDayReport does.
 *  Three separate reads cost about 45 D1 statements of the Free plan's 50. */
export async function getSalesOverviewBlocks(env: Env, f: SalesFilters): Promise<{
  totals: SalesTotals; paymentMethods: SalesGroupedReport; couriers: DeliveryContactTotalsRow[]
}> {
  const [snapshot, loss] = await Promise.all([readSalesReportSnapshot(env, f, true), removalLossesFor(env, f)])
  return {
    totals: withRemovalLosses(salesTotalsFromSnapshot(snapshot), loss),
    paymentMethods: await getSalesGroupedReport(env, f, 'payment_method', 500, snapshot),
    couriers: deliveryContactTotalsFromSnapshot(snapshot, f),
  }
}

export async function getDeliveryContactTotals(
  env: Env,
  f: SalesFilters & { contactId?: number | string | null },
  memo?: ReportReadMemo,
): Promise<DeliveryContactTotalsRow[]> {
  const snapshot = await readWindowSnapshot(env, f, memo, true)
  if (snapshot) return deliveryContactTotalsFromSnapshot(snapshot, f)
  const db = getDb(env)
  const { sql: whereSql, params } = whereActiveSales('sales', f)
  const clauses = [whereSql, 'COALESCE(sales.is_delivery, 0) = 1']
  if (f.contactId != null && f.contactId !== '') {
    clauses.push('sales.delivery_contact_id = @contactId')
    params.contactId = f.contactId
  }
  const rows = await db.prepare(`
    SELECT delivery_contact_id,
           COALESCE(NULLIF(TRIM(delivery_contact_name), ''), '') AS delivery_contact_name,
           COUNT(*) AS deliveries,
           COALESCE(SUM(CASE WHEN COALESCE(delivery_fee_paid_by, 'customer') = 'store' THEN 0 ELSE COALESCE(delivery_fee_usd, 0) END), 0) AS charged_fee_usd,
           COALESCE(SUM(CASE WHEN delivery_fee_paid_by = 'store' THEN COALESCE(delivery_fee_usd, 0) ELSE 0 END), 0) AS absorbed_fee_usd,
           COALESCE(SUM(CASE WHEN ${collectedSaleExpr('')} THEN ${customerDeliveryFeeExpr('')} ELSE 0 END), 0) AS paid_fee_usd,
           COALESCE(SUM(CASE WHEN ${awaitingExpr('')} THEN ${customerDeliveryFeeExpr('')} ELSE 0 END), 0) AS receivable_fee_usd,
           COALESCE(SUM(delivery_actual_cost_usd), 0) AS actual_cost_usd,
           COALESCE(SUM(CASE WHEN delivery_actual_cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS actual_cost_count,
           MAX(created_at) AS last_delivery_at
    FROM sales
    WHERE ${clauses.join(' AND ')}
    GROUP BY delivery_contact_id, LOWER(TRIM(COALESCE(delivery_contact_name, '')))
  `).all<Record<string, unknown>>(params)

  // Settled delivery fees by the method the sale was paid with. Grouped on
  // the same contact identity as the totals above so the rows merge by the
  // same key, and on the same normalized method label getPaymentMethodBreakdown
  // uses, so a courier fold and the payments fold name a method identically.
  const methodRows = await db.prepare(`
    SELECT delivery_contact_id,
           COALESCE(NULLIF(TRIM(delivery_contact_name), ''), '') AS delivery_contact_name,
           COALESCE(NULLIF(TRIM(payment_method), ''), 'Unknown') AS payment_method,
           COUNT(*) AS count,
           COALESCE(SUM(${customerDeliveryFeeExpr('')}), 0) AS fee_usd
    FROM sales
    WHERE ${clauses.join(' AND ')} AND ${collectedSaleExpr('')}
    GROUP BY delivery_contact_id, LOWER(TRIM(COALESCE(delivery_contact_name, ''))), COALESCE(NULLIF(TRIM(payment_method), ''), 'Unknown')
  `).all<Record<string, unknown>>(params)

  // Standalone courier payments are expense rows, not sale rows. Keep the
  // accounting amounts separate from charged/absorbed sale fees so reports
  // never double-count or silently reinterpret an Expense-classified label.
  // Exact report moments use system-entry created_at. Date-only callers retain
  // the historical fee_date basis; the legacy recurring time mask remains for
  // direct callers that have not migrated to createdFrom/createdTo.
  const feeClauses: string[] = ['fees.delivery_contact_id IS NOT NULL']
  const feeParams: Record<string, unknown> = {}
  const feeCreatedFrom = shiftWindowBound(f.createdFrom)
  const feeCreatedTo = shiftWindowBound(f.createdTo)
  if (feeCreatedFrom && feeCreatedTo) {
    feeClauses.push('datetime(fees.created_at) >= @feeCreatedFrom', 'datetime(fees.created_at) < @feeCreatedTo')
    feeParams.feeCreatedFrom = feeCreatedFrom
    feeParams.feeCreatedTo = feeCreatedTo
  } else {
    if (f.startDate) { feeClauses.push('fees.fee_date >= @feeStartDate'); feeParams.feeStartDate = f.startDate }
    if (f.endDate) { feeClauses.push('fees.fee_date <= @feeEndDate'); feeParams.feeEndDate = f.endDate }
  }
  if (f.branchId) { feeClauses.push('fees.branch_id = @feeBranchId'); feeParams.feeBranchId = f.branchId }

  if (!feeCreatedFrom && !feeCreatedTo && isLocalRangeClock(String(f.startTime || '').trim()) && isLocalRangeClock(String(f.endTime || '').trim(), true)) {
    feeClauses.push(localTimeRangeClause('fees.created_at').replaceAll('@startTime', '@feeStartTime').replaceAll('@endTime', '@feeEndTime'))
    feeParams.feeStartTime = String(f.startTime || '').trim()
    feeParams.feeEndTime = String(f.endTime || '').trim()
  }
  if (f.contactId != null && f.contactId !== '') {
    feeClauses.push('fees.delivery_contact_id = @feeContactId')
    feeParams.feeContactId = f.contactId
  }
  const expenseRows = await db.prepare(`
    SELECT fees.delivery_contact_id,
           COALESCE(NULLIF(TRIM(dc.name), ''), '') AS delivery_contact_name,
           COUNT(*) AS linked_expense_count,
           COALESCE(SUM(fees.amount_usd), 0) AS linked_expense_usd,
           COALESCE(SUM(fees.amount_khr), 0) AS linked_expense_khr,
           MAX(fees.created_at) AS last_expense_at
    FROM fees
    JOIN delivery_contacts dc ON dc.id = fees.delivery_contact_id
    WHERE ${feeClauses.join(' AND ')}
    GROUP BY fees.delivery_contact_id, LOWER(TRIM(COALESCE(dc.name, '')))
  `).all<Record<string, unknown>>(feeParams)

  // Merge rows that share a real contact id (name-snapshot renames), keep
  // NULL-id rows separate per name.
  const merged = new Map<string, DeliveryContactTotalsRow & { _lastAt: string }>()
  for (const r of rows || []) {
    const id = r.delivery_contact_id == null ? null : Number(r.delivery_contact_id)
    const name = String(r.delivery_contact_name || '')
    const key = id != null ? `id:${id}` : `name:${name.toLowerCase()}`
    const lastAt = String(r.last_delivery_at || '')
    const existing = merged.get(key)
    const add = {
      deliveries: num(r.deliveries),
      charged: num(r.charged_fee_usd),
      paid: num(r.paid_fee_usd),
      receivable: num(r.receivable_fee_usd),
      absorbed: num(r.absorbed_fee_usd),
      actual: num(r.actual_cost_usd),
      actualCount: num(r.actual_cost_count),
    }
    if (!existing) {
      merged.set(key, {
        delivery_contact_id: id,
        delivery_contact_name: name,
        deliveries: add.deliveries,
        charged_fee_usd: add.charged,
        paid_fee_usd: add.paid,
        receivable_fee_usd: add.receivable,
        paid_by_method: [],
        absorbed_fee_usd: add.absorbed,
        actual_cost_usd: add.actual,
        actual_cost_count: add.actualCount,
        linked_expense_count: 0,
        linked_expense_usd: 0,
        linked_expense_khr: 0,
        delivery_margin_usd: 0,
        last_delivery_at: lastAt || null,
        last_expense_at: null,
        _lastAt: lastAt,
      })
      continue
    }
    existing.deliveries += add.deliveries
    existing.charged_fee_usd += add.charged
    existing.paid_fee_usd += add.paid
    existing.receivable_fee_usd += add.receivable
    existing.absorbed_fee_usd += add.absorbed
    existing.actual_cost_usd += add.actual
    existing.actual_cost_count += add.actualCount
    if (lastAt > existing._lastAt) {
      existing._lastAt = lastAt
      existing.last_delivery_at = lastAt
      // Latest snapshot wins the display name for a renamed contact.
      if (name) existing.delivery_contact_name = name
    }
  }
  for (const r of expenseRows || []) {
    const id = Number(r.delivery_contact_id)
    const name = String(r.delivery_contact_name || '')
    const key = `id:${id}`
    const existing = merged.get(key)
    const expenseAt = String(r.last_expense_at || '')
    if (!existing) {
      merged.set(key, {
        delivery_contact_id: id,
        delivery_contact_name: name,
        deliveries: 0,
        charged_fee_usd: 0,
        paid_fee_usd: 0,
        receivable_fee_usd: 0,
        paid_by_method: [],
        absorbed_fee_usd: 0,
        actual_cost_usd: 0,
        actual_cost_count: 0,
        linked_expense_count: num(r.linked_expense_count),
        linked_expense_usd: num(r.linked_expense_usd),
        linked_expense_khr: num(r.linked_expense_khr),
        delivery_margin_usd: 0,
        last_delivery_at: null,
        last_expense_at: expenseAt || null,
        _lastAt: '',
      })
      continue
    }
    existing.linked_expense_count += num(r.linked_expense_count)
    existing.linked_expense_usd += num(r.linked_expense_usd)
    existing.linked_expense_khr += num(r.linked_expense_khr)
    existing.last_expense_at = expenseAt || existing.last_expense_at
    if (name) existing.delivery_contact_name = name
  }
  for (const r of methodRows || []) {
    const id = r.delivery_contact_id == null ? null : Number(r.delivery_contact_id)
    const name = String(r.delivery_contact_name || '')
    const target = merged.get(id != null ? `id:${id}` : `name:${name.toLowerCase()}`)
    if (!target) continue
    const method = String(r.payment_method || 'Unknown')
    const existing = target.paid_by_method.find((m) => m.payment_method === method)
    if (existing) {
      existing.count += num(r.count)
      existing.fee_usd += num(r.fee_usd)
    } else {
      target.paid_by_method.push({ payment_method: method, count: num(r.count), fee_usd: num(r.fee_usd) })
    }
  }
  return [...merged.values()]
    .map(({ _lastAt, ...row }) => ({
      ...row,
      charged_fee_usd: round2(row.charged_fee_usd),
      paid_fee_usd: round2(row.paid_fee_usd),
      receivable_fee_usd: round2(row.receivable_fee_usd),
      paid_by_method: row.paid_by_method
        .map((m) => ({ ...m, fee_usd: round2(m.fee_usd) }))
        .sort((a, b) => b.fee_usd - a.fee_usd || a.payment_method.localeCompare(b.payment_method)),
      absorbed_fee_usd: round2(row.absorbed_fee_usd),
      actual_cost_usd: round2(row.actual_cost_usd),
      linked_expense_usd: round2(row.linked_expense_usd),
      linked_expense_khr: round2(row.linked_expense_khr),
      delivery_margin_usd: round2(row.charged_fee_usd - row.actual_cost_usd),
    }))
    .sort((a, b) => (b.deliveries + b.linked_expense_count) - (a.deliveries + a.linked_expense_count))
}

// X4: per-customer purchase totals -- the "same for customer" leg of the
// per-contact drills (suppliers have D5's purchases; couriers have X3).
export interface CustomerSalesTotalsRow {
  tx_count: number
  collected_usd: number
  discount_usd: number
  membership_discount_usd: number
  points_redeemed: number
  first_sale_at: string | null
  last_sale_at: string | null
}

export async function getCustomerSalesTotals(
  env: Env,
  f: SalesFilters & { customerId: number | string },
): Promise<CustomerSalesTotalsRow> {
  const db = getDb(env)
  const { sql: whereSql, params } = whereActiveSales('sales', f)
  params.customerId = f.customerId
  // Collected is the kernel's money taken less cash refunds, the figure Reports print under the same label.
  const customerScope: SalesReportScalarScope = (alias) => ({
    sql: `${alias}.customer_id = @reportScope_customerId`, params: { reportScope_customerId: f.customerId },
  })
  const [snapshot, row] = await Promise.all([readSalesReportSnapshot(env, f, false, customerScope), db.prepare(`
    SELECT COUNT(*) AS tx_count,
           COALESCE(SUM(discount_usd), 0) AS discount_usd,
           COALESCE(SUM(membership_discount_usd), 0) AS membership_discount_usd,
           COALESCE(SUM(membership_points_redeemed), 0) AS points_redeemed,
           MIN(created_at) AS first_sale_at,
           MAX(created_at) AS last_sale_at
    FROM sales
    WHERE ${whereSql} AND sales.customer_id = @customerId
  `).get<Record<string, unknown>>(params)])
  return {
    tx_count: num(row?.tx_count),
    collected_usd: salesTotalsFromSnapshot(snapshot).collected_total_usd,
    discount_usd: round2(num(row?.discount_usd)),
    membership_discount_usd: round2(num(row?.membership_discount_usd)),
    points_redeemed: round2(num(row?.points_redeemed)),
    first_sale_at: row?.first_sale_at ? String(row.first_sale_at) : null,
    last_sale_at: row?.last_sale_at ? String(row.last_sale_at) : null,
  }
}

export async function getSalesDayReport(
  env: Env,
  day: string,
  opts: Pick<SalesFilters, 'branchId' | 'startTime' | 'endTime' | 'tzOffsetMinutes' | 'status' | 'paymentMethod'> = {},
): Promise<SalesDayReport> {
  const f: SalesFilters = { startDate: day, endDate: day, ...opts }
  const [snapshot, loss] = await Promise.all([
    readSalesReportSnapshot(env, f, true),
    removalLossesFor(env, f),
  ])
  const facts = reportSaleFacts(snapshot)
  const totals = withRemovalLosses(
    exactReportTotals(aggregateReportSnapshot(snapshot, () => '').get('') || reportBucket(), snapshot),
    loss,
  )
  const paymentMethods = paymentMethodBreakdownFromSnapshot(snapshot)
  let storeTx = 0, membershipTx = 0
  for (const fact of facts) {
    const sale = fact.sale; const version = fact.version
    if (reportMoney(sale, 'discount_usd', version).isPositive()) storeTx += 1
    if (reportMoney(sale, 'membership_discount_usd', version).isPositive()) membershipTx += 1
  }
  const sales = facts.slice().sort((a, b) => String(b.sale.created_at).localeCompare(String(a.sale.created_at)) || Number(b.sale.id) - Number(a.sale.id))
    .slice(0, 1000).map((fact) => {
      const sale = fact.sale
      const discount = reportMoney(sale, 'discount_usd', fact.version).add(reportMoney(sale, 'membership_discount_usd', fact.version))
      const collected = fact.recognized ? reportCollected(fact) : ReportExactDecimal.zero()
      return { id: Number(sale.id), receipt_number: String(sale.receipt_number || ''), created_at: String(sale.created_at || ''),
        customer_name: Number(sale.customer_is_anonymous) !== 0 ? '' : String(sale.customer_name || ''),
        payment_method: String(sale.payment_method || '').trim() || 'Unknown', sale_status: reportStatus(sale),
        revenue_usd: fact.recognized ? fact.net.add(fact.adjustment).subtract(fact.refund).toNumber(BUCKET_MONEY_PLACES) : 0,
        discount_usd: discount.toNumber(BUCKET_MONEY_PLACES), collected_usd: collected.toNumber(BUCKET_MONEY_PLACES) }
    })
  return { date: day, totals,
    payment_methods: paymentMethods,
    delivery_contacts: deliveryContactTotalsFromSnapshot(snapshot, f),
    discounts: { store_usd: totals.store_discount_usd, membership_usd: totals.membership_discount_usd,
      store_tx_count: storeTx, membership_tx_count: membershipTx }, sales }
}

// Shifts [startDate, endDate] back by its own length, for a same-length
// "previous period" comparison (used for the Dashboard's trend arrows).
export function previousPeriodFilters(f: SalesFilters): SalesFilters {
  const start = new Date(`${f.startDate}T00:00:00Z`)
  const end = new Date(`${f.endDate}T00:00:00Z`)
  const dayMs = 24 * 60 * 60 * 1000
  const spanMs = Math.max(0, end.getTime() - start.getTime()) + dayMs
  const prevEnd = new Date(start.getTime() - dayMs)
  const prevStart = new Date(prevEnd.getTime() - spanMs + dayMs)
  const previous: SalesFilters = {
    startDate: prevStart.toISOString().slice(0, 10),
    endDate: prevEnd.toISOString().slice(0, 10),
    branchId: f.branchId,
  }
  const createdFrom = shiftWindowBound(f.createdFrom)
  const createdTo = shiftWindowBound(f.createdTo)
  if (createdFrom && createdTo) {
    const shift = (value: string) => new Date(`${value.replace(' ', 'T')}Z`).getTime() - spanMs
    previous.createdFrom = new Date(shift(createdFrom)).toISOString().slice(0, 19).replace('T', ' ')
    previous.createdTo = new Date(shift(createdTo)).toISOString().slice(0, 19).replace('T', ' ')
  }
  return previous
}

// ---------------------------------------------------------------------------
// Reports views (Sep 3 2026, lane sec-10 / session 8c). New EXPORTS only --
// nothing above this line changed. Grouped totals + product ranking for the
// Reports section's "by customer / cashier / payment / hour / weekday /
// branch" and "Products" views. Every grouped row is a full canonical
// SalesTotals built from the SAME per-sale expressions salesLevelTotals uses
// (recognized net sales - customer refunds = revenue; profit = revenue - COGS
// + delivery fees charged - courier cost paid), so the rows of one view sum
// to getSalesTotals for the same filters -- one revenue definition, sliced,
// never re-derived.
// ---------------------------------------------------------------------------

export type SalesGroupKey = 'customer' | 'cashier' | 'payment_method' | 'hour' | 'weekday' | 'branch'
export const SALES_GROUP_KEYS: readonly SalesGroupKey[] = ['customer', 'cashier', 'payment_method', 'hour', 'weekday', 'branch']

export interface SalesGroupedRow extends SalesTotals {
  /** Stable group key ('id:12', 'name:walk in', '13' for an hour, '0'..'6' for a weekday, ...). */
  key: string
  /** Display label as stored on the sale (customer/cashier/branch/payment name; hour 'HH'; weekday '0'..'6'). */
  label: string
  entity_id: number | null
  cost_missing_snapshot_lines: number
  // ---- additive per-group columns (peer reports-redesign lane, Sep 6 2026).
  // Present only on the groupings they mean something for; none of them
  // changes a money field above. by=customer gets the identity three,
  // by=cashier the cohort counts, by=branch the two activity counts.
  is_new?: boolean
  gender?: string
  phone?: string
  new_customer_count?: number
  return_customer_count?: number
  unregistered_count?: number
  paid_tx_count?: number
  customer_count?: number
  items_sold_qty?: number
}

/**
 * A customer is NEW when their first-ever recognized sale is the one inside
 * this window, and RETURNING when they bought before it. "First-ever" is not
 * window-relative: a roll-up over the whole table decides it, so one customer
 * is not counted new in every range they happen to appear in.
 *
 * Walk-ins (customer_id NULL) are neither -- there is no identity to be new,
 * and counting a nameless receipt as a new customer inflates acquisition.
 * They are reported separately, as unregistered_count.
 */
// Read-time identity normalization only. Persisted snapshots and foreign keys
// remain intact; an explicit customer marker is the sole anonymity authority.
export function identifiedCustomerExpr(prefix: string): string {
  return `CASE WHEN EXISTS (SELECT 1 FROM customers identity_customer WHERE identity_customer.id = ${prefix}customer_id AND identity_customer.is_anonymous = 1) THEN NULL ELSE ${prefix}customer_id END`
}

export function reportCustomerNameExpr(prefix: string): string {
  return `CASE WHEN EXISTS (SELECT 1 FROM customers identity_customer WHERE identity_customer.id = ${prefix}customer_id AND identity_customer.is_anonymous = 1) THEN '' ELSE COALESCE(${prefix}customer_name, '') END`
}

const FIRST_SALE_CTE = `WITH first_sale AS (
  SELECT customer_id, MIN(datetime(created_at)) AS first_at
  FROM sales
  WHERE ${identifiedCustomerExpr('sales.')} IS NOT NULL AND ${recognizedExpr('')}
  GROUP BY customer_id
)`

interface CohortCounts { new_customer_count: number; return_customer_count: number; unregistered_count: number; paid_tx_count: number }

async function cohortCountsByGroup(env: Env, f: SalesFilters, keyExpr: string): Promise<Map<string, CohortCounts>> {
  const db = getDb(env)
  const retainedStatusExpr = (await reportTableColumns(db, 'sales')).has('status_before_return') ? 'sales.status_before_return' : 'NULL'
  const { sql: whereSql, params } = whereActiveSales('sales', f)
  const rows = await db.prepare(`
    ${FIRST_SALE_CTE}
    SELECT ${keyExpr} AS grp_key,
           COUNT(DISTINCT CASE WHEN sales.customer_id IS NOT NULL AND datetime(sales.created_at) = fs.first_at THEN sales.customer_id END) AS new_customer_count,
           COUNT(DISTINCT CASE WHEN sales.customer_id IS NOT NULL AND datetime(sales.created_at) > fs.first_at THEN sales.customer_id END) AS return_customer_count,
           COALESCE(SUM(CASE WHEN ${identifiedCustomerExpr('sales.')} IS NULL THEN 1 ELSE 0 END), 0) AS unregistered_count,
           COALESCE(SUM(CASE WHEN ${collectedSaleExpr('sales.', retainedStatusExpr)} THEN 1 ELSE 0 END), 0) AS paid_tx_count
    FROM sales
    LEFT JOIN first_sale fs ON fs.customer_id = sales.customer_id
    WHERE ${whereSql}
    GROUP BY grp_key
  `).all<Record<string, unknown>>(params)
  return new Map((rows || []).map((r) => [
    r.grp_key == null ? '' : String(r.grp_key),
    {
      new_customer_count: num(r.new_customer_count),
      return_customer_count: num(r.return_customer_count),
      unregistered_count: num(r.unregistered_count),
      paid_tx_count: num(r.paid_tx_count),
    },
  ]))
}

interface CustomerIdentity { is_new: boolean; gender: string; phone: string }

/** The identity three for by=customer. The phone falls back to the snapshot
 *  on the sale, because a walk-in row has no customers record to read. */
async function customerIdentityByGroup(env: Env, f: SalesFilters, keyExpr: string): Promise<Map<string, CustomerIdentity>> {
  const db = getDb(env)
  const { sql: whereSql, params } = whereActiveSales('sales', f)
  const rows = await db.prepare(`
    ${FIRST_SALE_CTE}
    SELECT ${keyExpr} AS grp_key,
           MAX(CASE WHEN sales.customer_id IS NOT NULL AND datetime(sales.created_at) = fs.first_at THEN 1 ELSE 0 END) AS is_new,
           MAX(CASE WHEN ${identifiedCustomerExpr('sales.')} IS NULL THEN '' ELSE COALESCE(NULLIF(TRIM(c.gender), ''), '') END) AS gender,
           MAX(CASE WHEN ${identifiedCustomerExpr('sales.')} IS NULL THEN '' ELSE COALESCE(NULLIF(TRIM(c.phone), ''), NULLIF(TRIM(sales.customer_phone), ''), '') END) AS phone
    FROM sales
    LEFT JOIN first_sale fs ON fs.customer_id = sales.customer_id
    LEFT JOIN customers c ON c.id = sales.customer_id
    WHERE ${whereSql}
    GROUP BY grp_key
  `).all<Record<string, unknown>>(params)
  return new Map((rows || []).map((r) => [
    r.grp_key == null ? '' : String(r.grp_key),
    { is_new: num(r.is_new) === 1, gender: String(r.gender || ''), phone: String(r.phone || '') },
  ]))
}

interface BranchActivity { customer_count: number; items_sold_qty: number }

/** by=branch activity. customer_count is DISTINCT identified customers: a
 *  branch's walk-in receipts have no identity to count and would otherwise
 *  collapse into one phantom customer. */
async function branchActivityByGroup(env: Env, f: SalesFilters, levelKey: string, joinedKey: string): Promise<Map<string, BranchActivity>> {
  const db = getDb(env)
  const { sql: whereLevel, params: paramsLevel } = whereActiveSales('sales', f)
  const { sql: whereJoined, params: paramsJoined } = whereActiveSales('s', f)
  const [customerRows, itemRows] = await Promise.all([
    db.prepare(`
      SELECT ${levelKey} AS grp_key, COUNT(DISTINCT ${identifiedCustomerExpr('sales.')}) AS customer_count
      FROM sales WHERE ${whereLevel} GROUP BY grp_key
    `).all<Record<string, unknown>>(paramsLevel),
    db.prepare(`
      SELECT ${joinedKey} AS grp_key, COALESCE(SUM(si.quantity), 0) AS items_sold_qty
      FROM sale_items si JOIN sales s ON s.id = si.sale_id
      WHERE ${whereJoined} GROUP BY grp_key
    `).all<Record<string, unknown>>(paramsJoined),
  ])
  const keyOf = (v: unknown) => (v == null ? '' : String(v))
  const out = new Map<string, BranchActivity>()
  for (const r of customerRows || []) out.set(keyOf(r.grp_key), { customer_count: num(r.customer_count), items_sold_qty: 0 })
  for (const r of itemRows || []) {
    const key = keyOf(r.grp_key)
    const existing = out.get(key) || { customer_count: 0, items_sold_qty: 0 }
    existing.items_sold_qty = num(r.items_sold_qty)
    out.set(key, existing)
  }
  return out
}

function salesGroupExprs(alias: string, groupBy: SalesGroupKey): { key: string; label: string; id: string } {
  const a = alias ? `${alias}.` : ''
  const created = `${a}created_at`
  switch (groupBy) {
    case 'customer':
      // The customer id is the identity (a rename cascades to customer_name
      // snapshots); legacy sales without an id fall back to the name.
      return {
        key: `CASE WHEN ${identifiedCustomerExpr(a)} IS NOT NULL THEN 'id:' || ${a}customer_id ELSE 'general' END`,
        label: `MAX(CASE WHEN ${identifiedCustomerExpr(a)} IS NULL THEN '' ELSE COALESCE(NULLIF(trim(${a}customer_name), ''), '') END)`,
        id: `MAX(${identifiedCustomerExpr(a)})`,
      }
    case 'cashier':
      return {
        key: `CASE WHEN ${a}cashier_id IS NOT NULL THEN 'id:' || ${a}cashier_id ELSE 'name:' || lower(trim(COALESCE(${a}cashier_name, ''))) END`,
        label: `MAX(COALESCE(NULLIF(trim(${a}cashier_name), ''), ''))`,
        id: `MAX(${a}cashier_id)`,
      }
    case 'payment_method':
      return {
        key: `lower(trim(COALESCE(NULLIF(trim(${a}payment_method), ''), 'unknown')))`,
        label: `MAX(COALESCE(NULLIF(trim(${a}payment_method), ''), ''))`,
        id: 'NULL',
      }
    case 'hour':
      return { key: localHourExpr(created), label: `MAX(${localHourExpr(created)})`, id: 'NULL' }
    case 'weekday':
      // '0' (Sunday) .. '6' (Saturday) of the UTC+7 business date.
      return { key: `strftime('%w', ${localDateExpr(created)})`, label: `MAX(strftime('%w', ${localDateExpr(created)}))`, id: 'NULL' }
    case 'branch':
      return { key: `COALESCE(${a}branch_id, 0)`, label: `MAX(COALESCE(${a}branch_name, ''))`, id: `MAX(${a}branch_id)` }
  }
}

function reportGroupIdentity(row: ReportScalarRow, groupBy: SalesGroupKey): { key: string; label: string; entity_id: number | null } {
  const customerId = row.customer_id == null || Number(row.customer_is_anonymous) !== 0 ? null : Number(row.customer_id)
  if (groupBy === 'customer') return { key: customerId == null ? 'general' : `id:${customerId}`, label: customerId == null ? '' : String(row.customer_name || '').trim(), entity_id: customerId }
  if (groupBy === 'cashier') {
    const id = row.cashier_id == null ? null : Number(row.cashier_id)
    const name = String(row.cashier_name || '').trim()
    return { key: id == null ? `name:${name.toLowerCase()}` : `id:${id}`, label: name, entity_id: id }
  }
  if (groupBy === 'payment_method') {
    const label = String(row.payment_method || '').trim() || 'Unknown'
    return { key: label.toLowerCase(), label: String(row.payment_method || '').trim(), entity_id: null }
  }
  if (groupBy === 'hour' || groupBy === 'weekday') {
    const rawDate = String(row.created_at || '')
    const local = new Date(new Date(/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(rawDate) ? rawDate : `${rawDate.replace(' ', 'T')}Z`).getTime() + 7 * 3_600_000)
    if (groupBy === 'hour') { const key = String(local.getUTCHours()).padStart(2, '0'); return { key, label: key, entity_id: null } }
    if (groupBy === 'weekday') { const key = String(local.getUTCDay()); return { key, label: key, entity_id: null } }
  }
  const id = row.branch_id == null ? null : Number(row.branch_id)
  return { key: String(id || 0), label: String(row.branch_name || ''), entity_id: id }
}

export interface SalesGroupedReport {
  rows: SalesGroupedRow[]
  /** Every group in the window; rows holds at most `limit` of them. */
  total_groups: number
  /** The whole window's totals -- never the sum of the returned rows. */
  totals: SalesTotals
}

/** One grouping of a verified snapshot, unsorted, at BUCKET_MONEY_PLACES. The
 *  Reports views and the Dashboard's payment and branch cards all read their
 *  buckets here, so a card can never disagree with the report it summarises. */
function groupedRowsFromSnapshot(snapshot: SalesReportSnapshot, groupBy: SalesGroupKey): SalesGroupedRow[] {
  const identity = (row: ReportScalarRow) => reportGroupIdentity(row, groupBy)
  const metadata = new Map([...snapshot.sales, ...snapshot.voidSales].map((row) => [identity(row).key, identity(row)]))
  const buckets = aggregateReportSnapshot(snapshot, (sale) => identity(sale).key)
  if (groupBy === 'payment_method') for (const { method, usd } of reportSaleFacts(snapshot).flatMap((fact) => fact.refundMoves)) {
    const group = reportGroupIdentity({ id: 0, payment_method: method }, groupBy), bucket = buckets.get(group.key) || reportBucket()
    if (!metadata.has(group.key)) metadata.set(group.key, group)
    reportAdd(bucket, 'collected', usd)
    buckets.set(group.key, bucket)
  }
  return [...buckets.entries()].map(([key, bucket]) => {
    const totals = exactReportTotals(bucket, snapshot, BUCKET_MONEY_PLACES)
    const meta = metadata.get(key) || { key, label: '', entity_id: null }
    const row = { key, label: meta.label, entity_id: meta.entity_id, ...totals } as SalesGroupedRow
    return attachReportDiagnostic(row, reportMoneyDiagnostic(totals)!)
  })
}

/** Grouped rows plus what a capped response needs to stay honest: how many
 *  groups exist and the window's own totals. An already-read snapshot (the
 *  Overview's) is reused rather than read a second time. */
export async function getSalesGroupedReport(
  env: Env, f: SalesFilters, groupBy: SalesGroupKey, limit = 500, read?: SalesReportSnapshot,
): Promise<SalesGroupedReport> {
  const snapshot = read ?? await readSalesReportSnapshot(env, f)
  const rows = groupedRowsFromSnapshot(snapshot, groupBy)
  const level = salesGroupExprs('sales', groupBy)
  const joined = salesGroupExprs('s', groupBy)
  if (groupBy === 'customer') {
    const extra = await customerIdentityByGroup(env, f, level.key)
    for (const row of rows) { const hit = extra.get(row.key) || { is_new: false, gender: '', phone: '' }; Object.assign(row, hit) }
  } else if (groupBy === 'cashier') {
    const extra = await cohortCountsByGroup(env, f, level.key)
    for (const row of rows) Object.assign(row, extra.get(row.key) || { new_customer_count: 0, return_customer_count: 0, unregistered_count: 0, paid_tx_count: 0 })
  } else if (groupBy === 'branch') {
    const extra = await branchActivityByGroup(env, f, level.key, joined.key)
    for (const row of rows) Object.assign(row, extra.get(row.key) || { customer_count: 0, items_sold_qty: 0 })
  }
  if (groupBy === 'hour' || groupBy === 'weekday') rows.sort((a, b) => a.key.localeCompare(b.key))
  else rows.sort((a, b) => b.revenue_usd - a.revenue_usd || b.tx_count - a.tx_count || a.label.localeCompare(b.label))
  const cap = Math.max(1, Math.min(2000, Math.trunc(limit) || 500))
  return { rows: rows.slice(0, cap), total_groups: rows.length, totals: salesTotalsFromSnapshot(snapshot, BUCKET_MONEY_PLACES) }
}

/**
 * Canonical SalesTotals per group, read through getSalesGroupedReport (the
 * verified snapshot) so a group can never disagree with the Reports buckets.
 * Sorted by revenue (desc) except hour/weekday which come back in clock order.
 */
export async function getSalesGroupedTotals(env: Env, f: SalesFilters, groupBy: SalesGroupKey, limit = 500): Promise<SalesGroupedRow[]> {
  return (await getSalesGroupedReport(env, f, groupBy, limit)).rows
}

export interface ProductSalesRankingRow {
  product_id: number | null
  product_name: string
  sale_count: number
  qty: number
  /** SUM(sale_items.total_usd): line totals after line discounts, before order-level store/membership discounts. */
  line_sales_usd: number
  cost_usd: number
  /** line_sales_usd - cost_usd (item-level gross profit over the lines with a known cost; NULL snapshots are left out and counted in cost_missing_snapshot_lines). */
  profit_usd: number
  cost_missing_snapshot_lines: number
  // ---- additive identity/stock columns (peer reports-redesign lane, Sep 6
  // 2026). None of them touches the money above. `category_id` is NULL when
  // the product's free-text category does not match a row in `categories` --
  // products.category is TEXT, there is no FK, so the id is a best-effort
  // resolution by name rather than a claim of one.
  category_id: number | null
  category_name: string
  barcode: string
  // On-hand NOW, not as of the range: a stock level has no history here.
  // Branch-scoped to f.branchId when one is set (branch_stock), otherwise the
  // catalog-wide products.stock_quantity -- the same two ledgers the rest of
  // the app reads, never mixed.
  on_hand_qty: number
}

export interface ProductSalesReport {
  rows: ProductSalesRankingRow[]
  /** Every product group in the window; rows holds at most `limit` of them. */
  total_groups: number
  /** The whole window's product totals -- never the sum of the returned rows. */
  totals: { sale_count: number; qty: number; line_sales_usd: number; cost_usd: number; profit_usd: number; cost_missing_snapshot_lines: number }
}

export async function getProductSalesReport(env: Env, f: SalesFilters, limit = 200): Promise<ProductSalesReport> {
  const snapshot = await readSalesReportSnapshot(env, f)
  const saleById = new Map(snapshot.sales.map((sale) => [Number(sale.id), sale]))
  const groups = new Map<string, { product_id: number | null; product_name: string; saleIds: Set<number>; qty: ReportExactDecimal;
    lineSales: ReportExactDecimal; cost: ReportExactDecimal; missing: number }>()
  for (const item of snapshot.items) {
    const sale = saleById.get(Number(item.sale_id)); if (!sale || reportStatus(sale) === 'cancelled') continue
    const productId = item.product_id == null ? null : Number(item.product_id)
    const name = String(item.product_name || '')
    const key = productId == null ? `name:${name.trim().toLowerCase()}` : `id:${productId}`
    const group = groups.get(key) || { product_id: productId, product_name: name, saleIds: new Set<number>(), qty: ReportExactDecimal.zero(),
      lineSales: ReportExactDecimal.zero(), cost: ReportExactDecimal.zero(), missing: 0 }
    const version = reportVersion(sale)
    const quantity = ReportExactDecimal.quantity(item.quantity as string | number)
    group.qty = group.qty.add(quantity)
    group.saleIds.add(Number(sale.id))
    group.lineSales = group.lineSales.add(reportMoney(item, 'total_usd', version))
    if (item.cost_price_usd == null) group.missing += 1
    else {
      const unit = reportMoney(item, 'cost_price_usd', version, false)
      if (unit.isNegative()) throw new ReportMoneyPrecisionError(version === 1 ? 'invalid_saved_money4' : 'invalid_recorded_decimal')
      group.cost = group.cost.add(unit.multiply(quantity))
    }
    groups.set(key, group)
  }
  const db = getDb(env)
  const productColumns = await reportTableColumns(db, 'products')
  const categoryColumns = await reportTableColumns(db, 'categories')
  const metadata = new Map<number, Record<string, unknown>>()
  if (productColumns.has('id')) {
    const categoryJoin = categoryColumns.has('id') && categoryColumns.has('name')
      ? "LEFT JOIN categories cat ON lower(trim(cat.name))=lower(trim(COALESCE(p.category,''))) AND COALESCE(p.category,'')<>''" : ''
    const categoryId = categoryJoin ? 'cat.id' : 'NULL'
    const onHand = f.branchId
      ? 'COALESCE((SELECT SUM(bs.quantity) FROM branch_stock bs WHERE bs.product_id=p.id AND bs.branch_id=@branchId),0)'
      : 'COALESCE(p.stock_quantity,0)'
    const rows = await db.prepare(`SELECT p.id,p.name,p.barcode,p.category,${categoryId} AS category_id,${onHand} AS on_hand_qty FROM products p ${categoryJoin}`)
      .all<Record<string, unknown>>(f.branchId ? { branchId: f.branchId } : {})
    for (const row of rows || []) metadata.set(Number(row.id), row)
  }
  const diagnostic = { precision_mode: snapshot.precision_mode, complete: true, unknown_cost_lines: 0, contributing_rows: snapshot.row_count }
  const rows = [...groups.values()].map((group) => {
    const meta = group.product_id == null ? null : metadata.get(group.product_id)
    const row: ProductSalesRankingRow = {
      product_id: group.product_id, product_name: String(meta?.name || group.product_name), sale_count: group.saleIds.size, qty: reportQuantity(group.qty),
      line_sales_usd: group.lineSales.toNumber(BUCKET_MONEY_PLACES), cost_usd: group.cost.toNumber(BUCKET_MONEY_PLACES),
      profit_usd: group.lineSales.subtract(group.cost).toNumber(BUCKET_MONEY_PLACES), cost_missing_snapshot_lines: group.missing,
      category_id: meta?.category_id == null ? null : Number(meta.category_id), category_name: String(meta?.category || ''),
      barcode: String(meta?.barcode || ''), on_hand_qty: num(meta?.on_hand_qty),
    }
    return attachReportDiagnostic(row, { ...diagnostic, complete: group.missing === 0, unknown_cost_lines: group.missing })
  })
  rows.sort((a, b) => b.line_sales_usd - a.line_sales_usd || b.qty - a.qty)
  const all = { sales: new Set<number>(), qty: ReportExactDecimal.zero(), lineSales: ReportExactDecimal.zero(), cost: ReportExactDecimal.zero(), missing: 0 }
  for (const group of groups.values()) {
    for (const id of group.saleIds) all.sales.add(id)
    all.qty = all.qty.add(group.qty); all.lineSales = all.lineSales.add(group.lineSales); all.cost = all.cost.add(group.cost); all.missing += group.missing
  }
  return { rows: rows.slice(0, Math.max(1, Math.min(1000, Math.trunc(limit) || 200))), total_groups: rows.length,
    totals: { sale_count: all.sales.size, qty: reportQuantity(all.qty), line_sales_usd: all.lineSales.toNumber(BUCKET_MONEY_PLACES), cost_usd: all.cost.toNumber(BUCKET_MONEY_PLACES),
      profit_usd: all.lineSales.subtract(all.cost).toNumber(BUCKET_MONEY_PLACES), cost_missing_snapshot_lines: all.missing } }
}

/**
 * Products ranked by line sales over RECOGNIZED sales only (the same
 * population revenue and COGS are computed from), respecting every
 * SalesFilters field through the verified snapshot getProductSalesReport reads.
 */
export async function getProductSalesRanking(env: Env, f: SalesFilters, limit = 200): Promise<ProductSalesRankingRow[]> {
  return (await getProductSalesReport(env, f, limit)).rows
}

// Ported with the reports lane (S4-26): /periods builds its day rows from
// this one call, so a period roll-up can never disagree with the Sales header
// for the same range. Authored by the business-workbook lane; unchanged here.

// Section 5 (Business summary workbook, Sep 2): one row per BUSINESS DAY
// (UTC+7) carrying the FULL canonical SalesTotals shape, not the narrowed
// SalesPeriodRow getSalesPeriodSeries returns for the Dashboard chart. This
// is the Summary sheet's data source -- gross sales, both discount lines,
// tax, delivery, refunds, net revenue, pending (awaiting_payment) credit,
// collected total, cost and profit all come out of ONE call to deriveTotals
// per day, so the workbook can never disagree with the Sales-page header or
// the Dashboard for the same range (single-source rule). Only days that
// actually have at least one sale are returned -- same convention
// getSalesPeriodSeries already uses -- callers that need every calendar day
// in a range (e.g. to merge in expense-only days for Reconciliation) union
// this with their own day set.
// cost_missing_snapshot_lines: how many RECOGNIZED sold lines that day have
// no cost_price_usd snapshot (NULL = UNKNOWN cost: legacy/imported rows, or a
// product sold while its catalog cost was blank). Those lines are left OUT of
// cost_usd -- cost_usd is the sum of the known lines -- on the same basis the
// Dashboard/Sales-page figure for the same range uses. The count is how a
// screen or workbook says "N sold lines have an unknown cost" beside the
// COGS and profit figures; it never changes cost_usd itself. A recorded $0 is
// a real $0 and is not counted.
export type BusinessSummaryDayRow = { date: string; cost_missing_snapshot_lines: number } & SalesTotals

export async function getBusinessSummaryPeriodRows(env: Env, f: SalesFilters, granularity: 'day' | 'week' | 'month') {
  const snapshot = await readSalesReportSnapshot(env, f)
  const dayFor = (sale: ReportScalarRow) => reportBusinessDay(sale.created_at)
  const periodFor = (sale: ReportScalarRow) => {
    const day = dayFor(sale)
    if (granularity === 'month') return day.slice(0, 7)
    if (granularity === 'week') {
      const date = new Date(`${day}T00:00:00Z`); const dow = date.getUTCDay(); const back = dow === 0 ? 6 : dow - 1
      return new Date(date.getTime() - back * 86_400_000).toISOString().slice(0, 10)
    }
    return day
  }
  const daySets = new Map<string, Set<string>>()
  for (const sale of [...snapshot.sales, ...snapshot.voidSales]) {
    const key = periodFor(sale); const days = daySets.get(key) || new Set<string>(); days.add(dayFor(sale)); daySets.set(key, days)
  }
  // Removal losses bucketed by the SAME period key the sales are bucketed by,
  // derived from the movement's own created_at through the same UTC+7 shift --
  // so a removal and a sale made in the same minute land in the same row.
  const lossRows = removalLossWindowApplies(f)
    ? await readRemovalLossRows(env, f).catch((): RemovalLossRow[] | null => null)
    : null
  const lossBuckets = lossRows
    ? removalLossesByBucket(lossRows, (row) => periodFor({ id: 0, created_at: row.created_at }), BUCKET_MONEY_PLACES)
    : null
  const buckets = aggregateReportSnapshot(snapshot, periodFor)
  // A period whose only activity was a stock removal has no sales bucket at
  // all, so it used to vanish -- and the per-period losses would then not sum
  // to the range's loss total. Union those periods back in as zero-money rows,
  // the same repair unionBuckets() makes for a void-only bucket.
  if (lossBuckets) for (const period of lossBuckets.keys()) if (!buckets.has(period)) buckets.set(period, reportBucket())
  return [...buckets.entries()].map(([period, bucket]) => {
    const totals = exactReportTotals(bucket, snapshot, BUCKET_MONEY_PLACES); const diagnostic = reportMoneyDiagnostic(totals)!
    const day = granularity === 'day' ? period : granularity === 'month' ? `${period}-01` : period
    const from = new Date(`${day}T00:00:00Z`)
    const to = granularity === 'month' ? new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 0))
      : granularity === 'week' ? new Date(from.getTime() + 6 * 86_400_000) : from
    return attachReportDiagnostic({ period, date_from: day, date_to: to.toISOString().slice(0, 10), days: daySets.get(period)?.size || 0,
      ...withRemovalLosses(totals, lossBuckets ? lossBuckets.get(period) || EMPTY_REMOVAL_LOSS : null, BUCKET_MONEY_PLACES) }, diagnostic)
  }).sort((a, b) => a.period.localeCompare(b.period))
}

export async function getBusinessSummaryDayRows(env: Env, f: SalesFilters): Promise<BusinessSummaryDayRow[]> {
  const snapshot = await readSalesReportSnapshot(env, f)
  const dateFor = (sale: ReportScalarRow) => {
    const raw = String(sale.created_at || '')
    const parsed = new Date(/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`)
    return new Date(parsed.getTime() + 7 * 3_600_000).toISOString().slice(0, 10)
  }
  return [...aggregateReportSnapshot(snapshot, dateFor).entries()].map(([date, bucket]) => {
    const totals = exactReportTotals(bucket, snapshot, BUCKET_MONEY_PLACES)
    return attachReportDiagnostic({ date, ...totals }, reportMoneyDiagnostic(totals)!)
  }).sort((a, b) => a.date.localeCompare(b.date))
}

// The kernel's per-sale facts and finishing steps that lib/salesDailyPayload.ts stores and re-finishes; exported unchanged, nothing here is new logic.
export {
  REPORT_EXACT_KEYS, aggregateReportSnapshot, allocateUnits, attachReportDiagnostic, exactReportTotals, groupedRowsFromSnapshot, num, periodKeyFor, productRanking, productRevenueGroups,
  reportBucket, reportGroupIdentity, reportMoney, reportQuantity, reportSaleFacts, revenueFirst, salesPeriodRowsFromSnapshot, toUnits,
}
export type { ProductRevenueGroup, ReportExactBucket, ReportExactKey, ReportSaleFacts, ReportScalarRow }

