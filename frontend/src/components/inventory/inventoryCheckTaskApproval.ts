import type { InventoryCheckSessionItem, InventoryCheckStockDifference, InventoryCheckTask } from '../../api/inventoryChecksTransport.ts'
import type { ConfirmRequest } from '../shared/useConfirmDialog.tsx'
import { fmtDateOnly } from '../../utils/formatters.ts'
import { computeExpiryStatus } from '../pos/posCore.ts'
import { stockReasonWords, type StockKindNoteValue } from '../../utils/stockKindNote.ts'
import { DEFAULT_COUNT_NOTE } from './inventoryCheckStatus.ts'
import { taskName, taskNumberText, type TaskReview } from './inventoryCheckTaskText.ts'

type Translator = (key: string) => string | null | undefined
const label = (t: Translator, key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }

/** The most products the second review lists by name; the rest are counted in one "and N more" row. */
export const SET_REVIEW_ROWS = 8

/** An open task whose every countable product is counted and that no approver has decided yet. */
export const isWaitingForApproval = (task: Pick<InventoryCheckTask, 'status' | 'approval_state'>) => task.status === 'open' && task.approval_state === 'waiting'

/** The one state a task row or sheet names: waiting for approval wins over open. */
export const taskStateChip = (task: Pick<InventoryCheckTask, 'status' | 'approval_state'>): 'waiting' | 'open' | 'closed' => isWaitingForApproval(task) ? 'waiting' : task.status === 'open' ? 'open' : 'closed'

export const waitingText = (t: Translator) => label(t, 'inventory_check_task_waiting', 'Attention!')

/** The first review: approving closes the task and moves no stock. */
export function approveReview(t: Translator, task: Pick<InventoryCheckTask, 'title' | 'issued_at' | 'selection' | 'total' | 'done' | 'task_no'>, branchName: string | null): TaskReview {
  const number = taskNumberText(task)
  return {
    title: label(t, 'inventory_check_task_approve_review_title', 'Approve this task?'),
    message: [number, taskName(t, task)].filter(Boolean).join(' · '),
    items: [{ label: label(t, 'inventory_check_counted', 'Counted'), value: `${task.done}/${task.total}` }, { label: label(t, 'branch', 'Branch'), value: branchName || '—' }],
    note: label(t, 'inventory_check_task_approve_note', 'Approving closes the task. Stock does not change.'),
    confirmLabel: label(t, 'inventory_check_task_approve', 'Approve'),
  }
}

/** One counted product (or received date) as the approver sees it. `stock` is absent for a viewer without the stock field. */
export type CountFigure = { name: string; counted: number; stock?: number | null; differs: boolean; moved?: boolean; superseded?: boolean }

/** One counted unit of a task (the details' `counted_units`) or of a count (`/units?all=1`): `stock` is the stock NOW, `differs` is counted against it, `moved` marks stock that changed since the count. */
export function figuresFromUnits(t: Translator, units: readonly (InventoryCheckStockDifference & { differs: boolean })[]): CountFigure[] {
  return units.map(unit => ({ name: unitLabel(t, unit), counted: unit.counted, stock: unit.stock_now, differs: unit.differs, moved: unit.moved_since_count !== false }))
}

/** A task's counted figures for a viewer without the stock field: the counted figure only. */
export function figuresFromCounted(t: Translator, figures: readonly { product_id: number; name: string; scope?: 'lot' | 'branch'; received_at?: string | null; counted: number }[]): CountFigure[] {
  return figures.map(figure => ({ name: unitLabel(t, figure as InventoryCheckStockDifference), counted: figure.counted, stock: null, differs: false }))
}

/**
 * A count's items (`GET /sessions/:id`) as figures with the counted figure only: for a viewer without the stock field (no stock, no difference), and for the lines a newer count replaced
 * (`/units` leaves those out, so the dialog still names them and says a newer count exists).
 */
export function figuresFromItems(items: readonly InventoryCheckSessionItem[], onlySuperseded = false): CountFigure[] {
  return items.filter(item => item.state !== 'unstarted' && typeof item.counted_quantity === 'number' && (!onlySuperseded || item.superseded === true)).map(item => (
    { name: item.current_product_name || item.product_snapshot?.name || String(item.product_id), counted: item.counted_quantity as number, stock: null, differs: false, superseded: item.superseded === true }))
}

/**
 * The approve dialog with every figure: a summary row, then each counted line (the ones that differ first, then the rest, each group in the given order).
 * The shared dialog scrolls, so no line is left out. `head` is the title, name line, note and button of the task or count.
 */
export function approveFiguresReview(t: Translator, head: Pick<TaskReview, 'title' | 'message' | 'note' | 'confirmLabel'>, figures: readonly CountFigure[], branchName: string | null, withStock: boolean): TaskReview {
  const settable = (figure: CountFigure) => figure.differs && !figure.moved
  const ordered = [...figures.filter(settable), ...figures.filter(figure => !settable(figure))]
  const differing = figures.filter(settable).length
  const summary = withStock
    ? label(t, 'inventory_check_figures_summary', '{counted} counted · {differ} differ').replace('{counted}', String(figures.length)).replace('{differ}', String(differing))
    : label(t, 'inventory_check_figures_summary_plain', '{counted} counted').replace('{counted}', String(figures.length))
  const line = (figure: CountFigure) => {
    const text = figure.stock === null || figure.stock === undefined
      ? label(t, 'inventory_check_figures_counted', 'Counted {counted}').replace('{counted}', String(figure.counted))
      : label(t, 'inventory_check_figures_line', 'Counted {counted} · Now {stock}').replace('{counted}', String(figure.counted)).replace('{stock}', String(figure.stock))
    const mark = figure.superseded ? label(t, 'inventory_check_figures_newer', 'A newer count exists') : figure.moved && figure.differs ? label(t, 'inventory_check_task_line_moved', 'Stock changed: count again') : ''
    return { label: figure.name, value: mark ? `${text} · ${mark}` : text }
  }
  const branch = branchName ? [{ label: label(t, 'branch', 'Branch'), value: branchName }] : []
  return { ...head, items: [{ label: summary, value: '' }, ...branch, ...ordered.map(line)] }
}

/**
 * The second review, asked after an approval. Lines that will be set read "stock now → counted"; lines whose stock moved since the count
 * will NOT be set and sit under their own heading with the counted figure only (no arrow). With nothing to set it is an explanation and Close.
 */
export function stockSetReview(t: Translator, differences: readonly InventoryCheckStockDifference[], branchName: string | null): ConfirmRequest {
  const { settable, recount, noLot, oldShape } = splitDifferences(differences)
  const more = (list: readonly InventoryCheckStockDifference[]) => list.length > SET_REVIEW_ROWS ? [{ label: label(t, 'inventory_check_task_set_more', 'and {count} more').replace('{count}', String(list.length - SET_REVIEW_ROWS)), value: '' }] : []
  // The limit counts products: a product is listed with every one of its dates, or not at all.
  const listed = [...new Set(settable.map(row => row.product_id))]
  const shownProducts = new Set(listed.slice(0, SET_REVIEW_ROWS))
  const dateLines = (row: InventoryCheckStockDifference) => (row.spread ?? []).map(line => ({
    label: `\u00a0\u00a0\u00a0${line.received_at ? fmtDateOnly(line.received_at) : '—'}${line.expiry_date && computeExpiryStatus(line.expiry_date.slice(0, 10))?.status === 'expired' ? ` · ${label(t, 'expired', 'Expired')}` : ''}`,
    value: `${line.from} → ${line.to}`,
  }))
  // What the counter said of it goes under the product's last row, so the person who sets reads what will be written.
  const set = settable.filter(row => shownProducts.has(row.product_id))
  const saidLines = (row: InventoryCheckStockDifference, index: number) => {
    if (set.slice(index + 1).some(later => later.product_id === row.product_id)) return []
    const { lowers, reason, note } = setSays(set.filter(other => other.product_id === row.product_id))
    const word = lowers ? stockReasonWords(reason, (key, fallback) => label(t, key, fallback)) : ''
    return word || note ? [{ label: `\u00a0\u00a0\u00a0${word || label(t, 'stock_note', 'Note')}`, value: note }] : []
  }
  const toSet = [...set.flatMap((row, index) => [{ label: unitLabel(t, row), value: `${row.stock_now} → ${row.counted}` }, ...dateLines(row), ...saidLines(row, index)]),
    ...(listed.length > SET_REVIEW_ROWS ? [{ label: label(t, 'inventory_check_task_set_more', 'and {count} more').replace('{count}', String(listed.length - SET_REVIEW_ROWS)), value: '' }] : [])]
  const countedText = label(t, 'inventory_check_task_counted_line', 'counted {count}')
  const countedLine = (row: InventoryCheckStockDifference) => ({ label: unitLabel(t, row), value: countedText.replace('{count}', String(row.counted)) })
  const group = (key: string, fallback: string, rows: readonly InventoryCheckStockDifference[]) => rows.length
    ? [{ label: label(t, key, fallback), value: String(productCount(rows)) }, ...rows.slice(0, SET_REVIEW_ROWS).map(countedLine), ...more(rows)] : []
  const skipped = [...group('inventory_check_task_recount_group', 'Not set: stock changed since the count', recount), ...group('inventory_check_task_nolot_group', 'Not set: no received date', noLot)]
  const branch = { label: label(t, 'branch', 'Branch'), value: branchName || '—' }
  if (oldShape || !settable.length) {
    return {
      title: label(t, 'inventory_check_task_none_title', 'No stock to set'),
      message: oldShape ? label(t, 'inventory_check_task_oldshape_message', 'Stock can be set from the Inventory list.')
        : recount.length ? label(t, 'inventory_check_task_none_message', 'Stock changed since the count for every product. Count them again.')
          : label(t, 'inventory_check_task_nolot_message', 'These products have no received date, so stock cannot be set here.'),
      items: oldShape ? [...differences.slice(0, SET_REVIEW_ROWS).map(countedLine), ...more(differences), branch] : [...skipped, branch],
      confirmLabel: label(t, 'close', 'Close'),
    }
  }
  const products = productCount(settable)
  const message = products === 1
    ? label(t, 'inventory_check_task_set_message_one', '1 product will be set. Cancel changes no stock.')
    : label(t, 'inventory_check_task_set_message_many', '{count} products will be set. Cancel changes no stock.').replace('{count}', String(products))
  return {
    title: label(t, 'inventory_check_task_set_title', 'Set stock to these counts?'),
    message,
    items: [...toSet, ...skipped, branch],
    confirmLabel: label(t, 'inventory_check_set', 'Set'),
  }
}

const hasLot = (row: InventoryCheckStockDifference) => typeof row.batch_id === 'number' && Number.isSafeInteger(row.batch_id)

/** An older Worker answers one item per product with no `scope`: nothing in it can be set, whatever its other fields say. */
export const isOldShape = (differences: readonly InventoryCheckStockDifference[]) => differences.some(row => row.scope !== 'lot' && row.scope !== 'branch')

/**
 * Set units: settable only with a received date and stock unmoved since the count (strictly `false`); the rest are never set, grouped by why.
 * The dates of one product are Set together or not at all, so one moved date sends every date of that product to a new count.
 */
export function splitDifferences(differences: readonly InventoryCheckStockDifference[]) {
  if (isOldShape(differences)) return { settable: [], recount: [], noLot: [], oldShape: true }
  const withLot = differences.filter(hasLot)
  const moved = new Set(withLot.filter(row => row.moved_since_count !== false).map(row => row.product_id))
  return {
    settable: withLot.filter(row => !moved.has(row.product_id)), recount: withLot.filter(row => moved.has(row.product_id)),
    noLot: differences.filter(row => !hasLot(row)), oldShape: false,
  }
}

export const productCount = (rows: readonly Pick<InventoryCheckStockDifference, 'product_id'>[]) => new Set(rows.map(row => row.product_id)).size
/** The products of a sent count whose stock moved after it was counted, so their numbers are never set (the Worker's own mark, as the Approve review reads it). */
export const movedProducts = (differences: readonly InventoryCheckStockDifference[]): number => productCount(differences.filter(row => row.moved_since_count === true))
export const unitKey = (row: Pick<InventoryCheckStockDifference, 'product_id' | 'batch_id'>) => `${row.product_id}:${row.batch_id ?? ''}`

/** A unit's line: the product name with its received date (lot) or "Branch total". */
export function unitLabel(t: Translator, row: InventoryCheckStockDifference): string {
  if (row.scope === 'lot') return `${row.name} · ${row.received_at ? fmtDateOnly(row.received_at) : '—'}`
  if (row.scope === 'branch') return `${row.name} · ${label(t, 'inventory_check_branch_total', 'Branch total')}`
  return row.name
}

/** A Set the server refused because the stock is not what the read said (nothing was written): the line needs a new count. */
export const isStockMovedRefusal = (cause: unknown): boolean => { const code = (cause as { code?: unknown } | null)?.code; return code === 'stock_conflict' || code === 'stock_changed' }

// The server's words for "it may have been written".
const UNKNOWN_CODES = ['stock_request_outcome_unknown', 'stock_request_partially_applied', 'stock_request_in_flight', 'stock_transaction_outcome_unknown']
/** A Set whose answer cannot say whether stock was written: the connection dropped, or the server cannot tell. Never shown as "not set". */
export const isUnknownResult = (cause: unknown): boolean => { const failure = cause as { outcome?: unknown; code?: unknown } | null; return failure?.outcome === 'unknown' || UNKNOWN_CODES.includes(String(failure?.code)) }

/**
 * After a Set whose result is unknown (isUnknownResult): send the same request (same request id, so it is written once) one more time for the true answer. `send` must send the same body each time.
 * "Stock changed" on the second send is an answer too: nothing was written the first time. Anything else leaves the result unknown.
 * Callers test isUnknownResult themselves: a first send that succeeds or is plainly refused takes no extra async step (the count row's re-read is ordered against it).
 */
export async function sendSetAgain<T>(send: () => Promise<T>): Promise<T> {
  try { return await send() } catch (again) {
    if (isStockMovedRefusal(again)) throw again
    throw Object.assign(new Error('result unknown'), { outcome: 'unknown' })
  }
}

/** A unit the writer refused for its own reason: the line says that reason instead of "Not set". */
export const OWN_REFUSALS: Record<string, { key: string; fallback: string }> = {
  selected_lot_unavailable: { key: 'inventory_check_error_lot_unavailable', fallback: 'This received date no longer has that stock. Nothing was changed.' },
  inventory_check_count_pending: { key: 'inventoryCheckCountPending', fallback: 'Set is blocked while a count of this product is waiting for approval. Approve or reject that count first.' },
  stock_set_too_many_dates: { key: 'inventory_check_error_too_many_dates', fallback: 'Too many dates. Set them on Products.' },
  stock_dates_over_branch: { key: 'stock_dates_over_branch', fallback: 'The received dates of this product hold more than the branch. Nothing was changed. Ask an administrator to correct its stock with a product import.' },
}
// A one-total Set without a spread puts the whole difference on one received date, so "no longer has that stock" means that date is smaller than the shortage.
const NEWEST_DATE_TOO_SMALL = { key: 'inventory_check_error_newest_date_small', fallback: 'Newest date is too small. Set the dates on Products.' }
const ownRefusal = (row: InventoryCheckStockDifference, code: string | null) => {
  if (!code || !Object.hasOwn(OWN_REFUSALS, code)) return null
  return code === 'selected_lot_unavailable' && row.scope === 'branch' && !row.spread ? NEWEST_DATE_TOO_SMALL : OWN_REFUSALS[code]
}
export type FailedUnit = { row: InventoryCheckStockDifference; code: string | null }
export const refusalCode = (cause: unknown): string | null => { const code = (cause as { code?: unknown } | null)?.code; return typeof code === 'string' ? code : null }

/** The result of the Sets: one line per product that was refused or failed, so the person sees which ones need a new count. Null when every Set went through. */
export function stockSetResultReview(t: Translator, tally: SetTally, moved: readonly InventoryCheckStockDifference[], failed: readonly FailedUnit[], unknown: readonly InventoryCheckStockDifference[] = []): ConfirmRequest | null {
  if (!moved.length && !failed.length && !unknown.length) return null
  const items = [
    ...unknown.map(row => ({ label: unitLabel(t, row), value: label(t, 'inventory_check_set_unknown', 'Result unknown. Check the stock before trying again.') })),
    ...moved.map(row => ({ label: unitLabel(t, row), value: label(t, 'inventory_check_task_line_moved', 'Stock changed: count again') })),
    ...failed.map(({ row, code }) => {
      const own = ownRefusal(row, code)
      return { label: unitLabel(t, row), value: own ? label(t, own.key, own.fallback) : label(t, 'inventory_check_task_line_failed', 'Not set') }
    }),
  ]
  return { title: stockSetResultText(t, tally.done, tally.failed, tally.recount, tally.unknown), items, confirmLabel: label(t, 'done', 'Done') }
}

/** Products by outcome: set, need a new count, not set, result unknown. One product is one request, so there is no "partly". */
export type SetTally = { done: number; recount: number; failed: number; unknown: number }

/**
 * What the units of one product are Set with: whether its stock goes down, and the Reason and Note the counter gave (the server's own words for no note are none). Only a lowered
 * product is Set with a Reason, so for any other one the Reason alone is its note.
 */
export function setSays(rows: readonly InventoryCheckStockDifference[]): StockKindNoteValue & { lowers: boolean } {
  const lowers = rows.reduce((sum, row) => sum + row.counted - row.stock_now, 0) < -1e-9
  const reason = rows.find(row => row.stock_reason)?.stock_reason ?? '', note = rows.find(row => row.note && row.note !== DEFAULT_COUNT_NOTE)?.note ?? ''
  return { lowers, reason, note: note || (lowers ? '' : reason) }
}
/** The reason of the Set: what it came from, then the note, within what the writer and its undo accept. */
export const setReason = (reason: string, note: string): string => note ? `${reason}: ${note}`.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '') : reason

/**
 * The Set request of one unit, through the existing Set quantity path (`adjustStock`): the unit's lot (`batchId`) becomes the counted figure,
 * only while the stock is still the figure the read showed (`expectedLotQuantity` for a lot unit, `expectedBranchQuantity` for a branch unit).
 * A unit without a received date is never turned into a body.
 */
export function stockSetBody(row: InventoryCheckStockDifference, branchId: number, reason: string, clientRequestId: string, stockReason = '') {
  if (!hasLot(row) || (row.scope !== 'lot' && row.scope !== 'branch')) throw new Error('This unit cannot be set: it has no received date.')
  const why = stockReason ? { stock_reason: stockReason } : {}
  // One total: the dates the server said it goes on, and the total, which the server checks against its own spread of the dates as they are then.
  if (row.scope === 'branch' && row.spread?.length) return { type: 'set' as const, setScope: 'lot' as const, productId: row.product_id, branchId, total: row.counted,
    lots: row.spread.map(line => ({ batchId: line.batch_id, quantity: line.to, expectedLotQuantity: line.from })), expectedBranchQuantity: row.stock_now, ...why, reason, client_request_id: clientRequestId }
  const base = { type: 'set' as const, setScope: row.scope, productId: row.product_id, branchId, batchId: row.batch_id as number, quantity: row.counted, ...why }
  return row.scope === 'lot'
    ? { ...base, expectedLotQuantity: row.stock_now, reason, client_request_id: clientRequestId }
    : { ...base, expectedBranchQuantity: row.stock_now, reason, client_request_id: clientRequestId }
}

/**
 * The one Set request of a product counted on two or more received dates: every date with its shown quantity, and the shown branch quantity. The server writes all of them or none.
 */
export function stockSetDatesBody(rows: readonly InventoryCheckStockDifference[], branchId: number, reason: string, clientRequestId: string, stockReason = '') {
  const [first] = rows
  if (rows.some(row => !hasLot(row) || row.scope !== 'lot' || row.product_id !== first.product_id) || typeof first.branch_now !== 'number') throw new Error('These dates cannot be set together.')
  return { type: 'set' as const, setScope: 'lot' as const, productId: first.product_id, branchId,
    lots: rows.map(row => ({ batchId: row.batch_id as number, quantity: row.counted, expectedLotQuantity: row.stock_now })),
    expectedBranchQuantity: first.branch_now, ...(stockReason ? { stock_reason: stockReason } : {}), reason, client_request_id: clientRequestId }
}

export type StockSetRequestBody = ReturnType<typeof stockSetBody> | ReturnType<typeof stockSetDatesBody>

/** The one line after the Sets: how many products were set, how many need a new count, how many failed otherwise, how many results are unknown. */
export function stockSetResultText(t: Translator, done: number, failed: number, recount = 0, unknown = 0): string {
  const parts = [label(t, 'inventory_check_task_set_done', 'Stock set for {count} products').replace('{count}', String(done))]
  if (recount > 0) parts.push(label(t, 'inventory_check_task_recount_result', '{count} need a new count: stock changed.').replace('{count}', String(recount)))
  if (failed > 0) parts.push(label(t, 'inventory_check_task_set_failed', '{count} not set.').replace('{count}', String(failed)))
  if (unknown > 0) parts.push(label(t, 'inventory_check_task_set_unknown', '{count} result unknown.').replace('{count}', String(unknown)))
  return parts.length > 1 ? `${parts[0]}. ${parts.slice(1).join(' ')}` : parts[0]
}
