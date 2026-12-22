import type { InventoryCheckStockDifference, InventoryCheckTask, InventoryCheckTaskDetails } from '../../api/inventoryChecksTransport.ts'
import { createClientRequestId } from '../../api/requestIds.ts'
import type { ConfirmRequest } from '../shared/useConfirmDialog.tsx'
import { approveReview, isStockMovedRefusal, productCount, refusalCode, type FailedUnit, splitDifferences, stockSetBody, stockSetResultReview, stockSetResultText, stockSetReview, unitKey, type SetTally } from './inventoryCheckTaskApproval.ts'
import type { TaskOutcome } from './useInventoryCheckTasks.ts'
import type { TaskReview } from './inventoryCheckTaskText.ts'

type Translator = (key: string) => string | null | undefined

/** The Set of a unit (task, product, lot) keeps its request id until it went through, so asking again after a lost answer never sets twice. */
const setRequestIds = new Map<string, string>()
const setRequestKey = (taskId: string, row: InventoryCheckStockDifference) => `${taskId}:${unitKey(row)}`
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
  setStock: (body: ReturnType<typeof stockSetBody>) => Promise<unknown>
  /** This account may set stock (the Set permission); without it the second step does not exist. */
  canSet: boolean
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
 * Declining leaves it approved and stock unchanged. Stock is written only by `setStock`, one product at a time, each under its own request id.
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
  const byProduct = new Map<number, { ok: number; moved: number; failed: number }>()
  const moved = [...recount], failed: FailedUnit[] = []
  for (const row of settable) {
    const key = setRequestKey(task.id, row)
    const count = byProduct.get(row.product_id) ?? { ok: 0, moved: 0, failed: 0 }
    byProduct.set(row.product_id, count)
    try {
      await deps.setStock(stockSetBody(row, branchId, reason, setRequestId(key)))
      setRequestIds.delete(key)
      count.ok += 1
    } catch (cause) {
      if (isStockMovedRefusal(cause)) { setRequestIds.delete(key); count.moved += 1; moved.push(row) } else { count.failed += 1; failed.push({ row, code: refusalCode(cause) }) }
    }
    if (!deps.current()) return outcome
  }
  const outcomes = [...byProduct.values()]
  const tally: SetTally = {
    done: outcomes.filter(p => !p.moved && !p.failed).length,
    partly: outcomes.filter(p => p.ok && (p.moved || p.failed)).length,
    failed: outcomes.filter(p => !p.ok && p.failed).length,
    recount: outcomes.filter(p => !p.ok && !p.failed).length + productCount(recount.filter(row => !byProduct.has(row.product_id))),
  }
  const clean = !tally.partly && !tally.failed && !tally.recount
  deps.notify(stockSetResultText(t, tally.done, tally.failed, tally.recount, tally.partly), clean ? 'success' : 'warning')
  const result = stockSetResultReview(t, tally, moved, failed)
  if (result) await deps.askToConfirm(result)
  return outcome
}

/** The same settable units with the same figures and lots (order does not matter). */
function sameUnits(a: readonly InventoryCheckStockDifference[], b: readonly InventoryCheckStockDifference[]): boolean {
  const sign = (rows: readonly InventoryCheckStockDifference[]) => rows.map(row => `${unitKey(row)}:${row.scope}:${row.counted}:${row.stock_now}`).sort().join('|')
  return a.length === b.length && sign(a) === sign(b)
}
