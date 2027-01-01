import type { InventoryCheckStockDifference, InventoryCheckTask, InventoryCheckTaskDetails } from '../../api/inventoryChecksTransport.ts'
import { createClientRequestId } from '../../api/requestIds.ts'
import type { ConfirmRequest } from '../shared/useConfirmDialog.tsx'
import { approveReview, isStockMovedRefusal, isUnknownResult, sendSetAgain, productCount,refusalCode, type FailedUnit, splitDifferences, stockSetBody, stockSetDatesBody, type StockSetRequestBody,stockSetResultReview, stockSetResultText, stockSetReview, unitKey, unitLabel, type SetTally, setReason, setSays } from './inventoryCheckTaskApproval.ts'
import { stockKindNoteRefusal, stockRuleAsk, type StockKindNoteValue } from '../../utils/stockKindNote.ts'
import type { SetCauseLine, SetCauses } from './useSetCausesDialog.tsx'
import type { TaskOutcome } from './useInventoryCheckTasks.ts'
import type { TaskReview } from './inventoryCheckTaskText.ts'

type Translator = (key: string) => string | null | undefined

/** The Set of a product (task, product, lots) keeps its request id until it went through, so asking again after a lost answer never sets twice. */
const setRequestIds = new Map<string, string>()
// Several dates in one request: other figures are another request, which the server would refuse under the first id.
const spreadSign = (row: InventoryCheckStockDifference) => (row.spread ?? []).map(line => `${line.batch_id}=${line.from}>${line.to}`).join(',')
const setRequestKey = (taskId: string, rows: readonly InventoryCheckStockDifference[]) => rows.length === 1 && !rows[0].spread
  ? `${taskId}:${unitKey(rows[0])}`
  : `${taskId}:${rows.map(row => `${unitKey(row)}:${row.counted}:${row.stock_now}:${row.branch_now}:${spreadSign(row)}`).join('|')}`
const setRequestId = (key: string) => {
  let id = setRequestIds.get(key)
  if (!id) { id = createClientRequestId('inventory_set'); setRequestIds.set(key, id) }
  return id
}

type CommonDeps = {
  branchName: string | null
  t: Translator
  tr: (key: string, fallback: string) => string
  askToConfirm: (request: ConfirmRequest) => Promise<boolean>
  /** The existing Set quantity path (`adjustStock`). */
  setStock: (body: StockSetRequestBody) => Promise<unknown>
  /** This account may set stock (the Set permission); without it the second step does not exist. */
  canSet: boolean
  /** Asks the Reason and the Note of the products whose stock goes down when the counter did not say, in one window; null when the person goes back. */
  askCauses: (lines: readonly SetCauseLine[]) => Promise<SetCauses | null>
  notify: (message: string, tone?: 'success' | 'warning' | 'error') => void
  current: () => boolean
}

export type ApproveFlowDeps = CommonDeps & {
  task: InventoryCheckTask
  /** The approval itself (asks the first review, sends one request). */
  approve: (task: InventoryCheckTask, review: TaskReview) => Promise<TaskOutcome>
  readDetails: (taskId: string) => Promise<InventoryCheckTaskDetails>
  /** The first review with every counted figure, read now; absent, null or failing: the review without figures. */
  figuresReview?: () => Promise<TaskReview | null>
  /** The differing units that read answered, or null when it read none (then the Set step reads them itself). */
  heldUnits?: () => ShownUnits | null
}

/** The differing, still-newest units of a subject and the branch they were counted at. */
export type ShownUnits = { differences: InventoryCheckStockDifference[] | null; branchId: number | undefined }

/** What is approved: a task or a count. `read` gives the differing, still-newest units and the branch for the Set step. */
export type ApproveSubject = {
  id: string
  review: () => Promise<TaskReview>
  approve: (review: TaskReview) => Promise<TaskOutcome>
  read: () => Promise<ShownUnits>
  /** What the review's own read already answered. The Set step offers it without a second read: pressing Set reads again and shows the dialog anew when anything changed. */
  held?: () => ShownUnits | null
  approvedText: string
}

/** Approve a waiting task, then ask AGAIN about setting stock (see approveThenOfferSubject). */
export function approveThenOfferSet(deps: ApproveFlowDeps): Promise<TaskOutcome> {
  const { task, t, tr } = deps
  return approveThenOfferSubject({
    id: task.id,
    review: async () => {
      const fallback = approveReview(t, task, deps.branchName)
      try { return (await deps.figuresReview?.()) ?? fallback } catch { return fallback }
    },
    approve: review => deps.approve(task, review),
    read: async () => { const details = await deps.readDetails(task.id); return { differences: details.stock_differences, branchId: details.task?.branch_id } },
    held: deps.heldUnits,
    approvedText: tr('inventory_check_task_approved', 'Task approved'),
  }, deps)
}

/**
 * Approve a waiting task or count, then ask AGAIN whether to set the stock of the products whose count differs from the stock now.
 * Declining leaves it approved and stock unchanged. Stock is written only by `setStock`, one request for each product, each under its own request id.
 * With nothing to set, one toast says so; without the Set permission the second step does not exist.
 */
export async function approveThenOfferSubject(subject: ApproveSubject, deps: CommonDeps): Promise<TaskOutcome> {
  const { t, tr } = deps
  const task = { id: subject.id }
  const outcome = await subject.approve(await subject.review())
  if (outcome.kind !== 'done' || !deps.current()) return outcome
  if (!deps.canSet) { deps.notify(subject.approvedText, 'success'); return outcome }
  const unread = () => { if (deps.current()) deps.notify(tr('inventory_check_task_set_unread', 'Could not check which stock differs. Set it from Inventory.'), 'warning'); return outcome }
  const read = subject.read
  type Shown = { differences: InventoryCheckStockDifference[]; branchId: number | undefined }
  const shownOf = (answer: ShownUnits): Shown | null => answer.differences === null ? null : { differences: answer.differences, branchId: answer.branchId }
  const readUnits = async (): Promise<Shown | null> => shownOf(await read())
  let shown: Shown | null
  const held = subject.held?.() ?? null
  try { shown = held ? shownOf(held) : await readUnits() } catch { deps.notify(subject.approvedText, 'success'); return unread() }
  if (!deps.current()) return outcome
  if (shown === null) { deps.notify(subject.approvedText, 'success'); return outcome }
  if (!shown.differences.length) { deps.notify(tr('inventory_check_approved_nothing_to_set', 'Approved. Nothing to set.'), 'success'); return outcome }
  deps.notify(subject.approvedText, 'success')
  // Set on the figures read now, not the ones the dialog showed: a changed answer shows the dialog again and sends nothing.
  let fresh: Shown = shown
  for (;;) {
    const { settable } = splitDifferences(shown.differences)
    const confirmed = await deps.askToConfirm(stockSetReview(t, shown.differences, deps.branchName))
    if (!settable.length || !confirmed || !deps.current()) return outcome
    let again: Shown | null
    try { again = await readUnits() } catch { return unread() }
    if (!deps.current()) return outcome
    if (again === null) return unread()
    fresh = again
    if (sameUnits(settable, splitDifferences(fresh.differences).settable)) break
    if (!fresh.differences.length) { deps.notify(tr('inventory_check_task_none_title', 'No stock to set'), 'warning'); return outcome }
    shown = fresh
  }
  const { settable, recount } = splitDifferences(fresh.differences)
  const branchId = fresh.branchId
  if (typeof branchId !== 'number' || !Number.isSafeInteger(branchId) || branchId < 1) return unread()
  const reason = tr('inventory_check_fix_stock_reason', 'Inventory check')
  // One request for each product: all its dates are written together or not at all.
  const byProduct = new Map<number, InventoryCheckStockDifference[]>()
  for (const row of settable) byProduct.set(row.product_id, [...(byProduct.get(row.product_id) ?? []), row])
  const moved = [...recount], failed: FailedUnit[] = [], unknown: InventoryCheckStockDifference[] = []
  const tally: SetTally = { done: 0, failed: 0, recount: productCount(recount), unknown: 0 }
  // Stock is never changed without saying why: the products that say it are set, then one window asks the others, one line each. A reason that left the list since is refused, and asked there too.
  type Waiting = { rows: InventoryCheckStockDifference[]; lowers: boolean; says: StockKindNoteValue; ask: boolean; refusals: number }
  const asksOf = (lowers: boolean) => lowers ? 'reason-note' : 'note'
  let open: Waiting[] = [...byProduct.values()].map(rows => {
    const { lowers, ...says } = setSays(rows)
    return { rows, lowers, says, ask: stockKindNoteRefusal(says, asksOf(lowers)) !== null, refusals: 0 }
  })
  while (open.length) {
    const asked: Waiting[] = []
    for (const waiting of open) {
      if (waiting.ask) { asked.push(waiting); continue }
      const { rows, lowers, says } = waiting
      const stockReason = lowers ? says.reason : '', written = setReason(reason, says.note)
      // Other words are another request: the server would refuse them under the first id.
      const key = `${setRequestKey(task.id, rows)}${stockReason || says.note ? `:${stockReason}:${says.note}` : ''}`
      try {
        const send = () => deps.setStock(rows.length === 1 ? stockSetBody(rows[0], branchId, written, setRequestId(key), stockReason) : stockSetDatesBody(rows, branchId, written, setRequestId(key), stockReason))
        try { await send() } catch (cause) { if (!isUnknownResult(cause)) throw cause; await sendSetAgain(send) }
        setRequestIds.delete(key)
        tally.done += 1
      } catch (cause) {
        if (lowers && stockRuleAsk(cause)) asked.push({ ...waiting, ask: true, refusals: waiting.refusals + 1 })
        else if (isStockMovedRefusal(cause)) { setRequestIds.delete(key); tally.recount += 1; moved.push(...rows) }
        // The request id stays, so trying again repeats the same request.
        else if (isUnknownResult(cause)) { tally.unknown += 1; unknown.push(...rows) }
        else { tally.failed += 1; failed.push(...rows.map(row => ({ row, code: refusalCode(cause) }))) }
      }
      if (!deps.current()) return outcome
    }
    if (!asked.length) break
    const answers = await deps.askCauses(asked.map(({ rows, lowers, says, refusals }) => ({ id: rows[0].product_id, asks: asksOf(lowers), rows: rows.map(row => ({ label: unitLabel(t, row), value: `${row.stock_now} → ${row.counted}` })), says, refusals })))
    if (!deps.current()) return outcome
    if (!answers) { tally.failed += asked.length; failed.push(...asked.flatMap(({ rows }) => rows.map(row => ({ row, code: null })))); break }
    open = asked.map(waiting => { const { reason: chosen, note } = answers.get(waiting.rows[0].product_id) ?? waiting.says; return { ...waiting, says: { reason: chosen, note: note.trim() }, ask: false } })
  }
  const clean = !tally.failed && !tally.recount && !tally.unknown
  deps.notify(stockSetResultText(t, tally.done, tally.failed, tally.recount, tally.unknown), clean ? 'success' : 'warning')
  const result = stockSetResultReview(t, tally, moved, failed, unknown)
  if (result) await deps.askToConfirm(result)
  return outcome
}

/** The same settable units with the same figures and lots (order does not matter). */
function sameUnits(a: readonly InventoryCheckStockDifference[], b: readonly InventoryCheckStockDifference[]): boolean {
  const sign = (rows: readonly InventoryCheckStockDifference[]) => rows.map(row => `${unitKey(row)}:${row.scope}:${row.counted}:${row.stock_now}:${spreadSign(row)}`).sort().join('|')
  return a.length === b.length && sign(a) === sign(b)
}
