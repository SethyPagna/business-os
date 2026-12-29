import { useEffect, useRef, useState, type ReactNode } from 'react'
import Check from 'lucide-react/dist/esm/icons/check.js'
import Eye from 'lucide-react/dist/esm/icons/eye.js'
import Hand from 'lucide-react/dist/esm/icons/hand.js'
import History from 'lucide-react/dist/esm/icons/history.js'
import Lock from 'lucide-react/dist/esm/icons/lock.js'
import Undo2 from 'lucide-react/dist/esm/icons/undo-2.js'
import { readInventoryCheckTaskDetails, type InventoryCheckTask, type InventoryCheckTaskDetails } from '../../api/inventoryChecksTransport.ts'
import Fold from '../shared/kit/Fold.tsx'
import Modal from '../shared/Modal.tsx'
import { TaskStateChip } from './InventoryCheckTasksList.tsx'
import { completeDetails, detailRows,differingProducts, historyLines, provisionalDetails } from './inventoryCheckTaskDetailsText.ts'
import { isWaitingForApproval, movedProducts } from './inventoryCheckTaskApproval.ts'
import { stockChangedText, taskName, taskNumberText } from './inventoryCheckTaskText.ts'

type Translator = (key: string) => string | null | undefined
const label = (t: Translator, key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }

/**
 * The sheet of one task, opened from a press on its row or on "...": the facts, one short line each, then every action this account may use, each with an icon and a word. A bottom sheet on a
 * phone, the shared dialog on a PC. The row already holds most facts; the Worker is read only for what it does not (the differences of a counted task, how a closed one ended, the history).
 */
export default function InventoryCheckTaskDetailsSheet({ task, t, compact, busy, canWork, canIssue, seeStock, inTask, onClose, onOpen, onApprove, onPickup, onRelease, onRecount, onCountHistory, onCloseTask }: {
  task: InventoryCheckTask
  t: Translator
  /** A phone: the sheet comes up from the bottom. */
  compact: boolean
  busy: boolean
  canWork: boolean
  canIssue: boolean
  /** This account sees stock, so the answer may hold the differences. */
  seeStock: boolean
  /** The task's own view is already open: no Details button. */
  inTask: boolean
  onClose: () => void
  onOpen: () => void
  /** Approve this task through the page's own flow (the review, then the second review to set stock). */
  onApprove: (task: InventoryCheckTask) => void
  onPickup: () => void
  onRelease: () => void
  /** Hand a sent count back for a recount. */
  onRecount: (task: InventoryCheckTask) => void
  /** Open the history of a count a hand back took the figures of. */
  onCountHistory: (countId: string) => void
  onCloseTask: () => void
}) {
  const [details, setDetails] = useState<InventoryCheckTaskDetails | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // null: History never pressed. Folding it again keeps the answer, so it is read once.
  const [history, setHistory] = useState<boolean | null>(null)
  const live = useRef(true)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  const counted = task.status === 'open' && task.done > 0 && seeStock
  const needed = counted || task.status === 'closed' || history !== null
  useEffect(() => {
    if (!needed) return
    const controller = new AbortController()
    setFailed(false)
    readInventoryCheckTaskDetails(task.id, controller.signal).then(answer => {
      if (!live.current || controller.signal.aborted) return
      if (completeDetails(answer)) setDetails(answer); else setFailed(true)
    }, () => { if (live.current && !controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [needed, task.id, task.revision, task.approval_state, task.status, attempt])
  const shown = details ?? provisionalDetails(task)
  const current = details?.task ?? task
  const differences = !counted ? null : !details ? (failed ? null : '…') : details.stock_differences ? differingProducts(details.stock_differences) : null
  const rows = detailRows(t, shown, differences)
  const blocked = current.approve_blocked === 'own_count'
  // Said to whoever may act on the waiting count: approve it, or hand it back.
  const moved = isWaitingForApproval(current) && (current.can_approve === true || current.can_recount === true) ? movedProducts(details?.stock_differences ?? []) : 0
  const button = (action: string, text: string, icon: ReactNode, press: () => void, { primary = false, off = false } = {}) =>
    <button type="button" data-task-action={action} disabled={busy} aria-disabled={off ? true : undefined} aria-expanded={action === 'history' ? history === true : undefined}
      className={`${primary ? 'btn-primary' : 'btn-secondary'} inline-flex min-h-11 min-w-0 items-center justify-center gap-1.5 px-2 text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-50`}
      onClick={() => { if (!off) press() }}>{icon}<span className="min-w-0 break-words">{text}</span></button>
  const icon = 'h-4 w-4 shrink-0'
  const custom = !!task.title?.trim() || task.selection?.kind === 'filters'
  const body = <div data-task-details={task.id} className="flex min-w-0 flex-col gap-3 text-xs">
    {custom ? <p className="min-w-0 break-words text-sm font-semibold leading-relaxed">{taskName(t, task)}</p> : null}
    <dl className="grid min-w-0 grid-cols-[auto_1fr] gap-x-3 gap-y-1">
      {rows.map(row => <div key={row.id} data-task-detail-row={row.id} className="contents"><dt className="text-gray-500 dark:text-gray-400">{row.label}</dt><dd className="min-w-0 break-words leading-relaxed">{row.value}</dd></div>)}
    </dl>
    {moved > 0 ? <p data-task-stock-changed className="font-semibold leading-relaxed text-amber-800 dark:text-amber-200">{stockChangedText(t, moved)}</p> : null}
    {blocked ? <div data-task-own-count className="rounded border-l-4 border-amber-400 bg-amber-50 px-2 py-1 leading-relaxed text-amber-900 dark:border-amber-500 dark:bg-amber-950/40 dark:text-amber-100">{label(t, 'inventory_check_task_own_count', 'You counted this. Another person approves.')}</div> : null}
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" data-task-sheet-actions>
      {current.can_approve === true || blocked ? button('approve', label(t, 'inventory_check_task_approve', 'Approve'), <Check className={icon} aria-hidden="true" />, () => onApprove(current), { primary: true, off: blocked }) : null}
      {current.can_pickup && canWork ? button('pickup', label(t, 'inventory_check_task_pickup', 'Pick up'), <Hand className={icon} aria-hidden="true" />, onPickup, { primary: current.can_approve !== true && !blocked }) : null}
      {inTask ? null : button('details', label(t, 'details', 'Details'), <Eye className={icon} aria-hidden="true" />, onOpen)}
      {/* One Hand back: a sent count goes back to be counted again; before it is sent, the person only lets go of the task. */}
      {current.can_recount ? button('recount', label(t, 'inventory_check_task_release', 'Hand back'), <Undo2 className={icon} aria-hidden="true" />, () => onRecount(current))
        : current.can_release && !isWaitingForApproval(current) ? button('release', label(t, 'inventory_check_task_release', 'Hand back'), <Undo2 className={icon} aria-hidden="true" />, onRelease) : null}
      {current.can_close || (blocked && canIssue) ? button('close', label(t, 'inventory_check_task_close', 'Close task'), <Lock className={icon} aria-hidden="true" />, onCloseTask, { off: !current.can_close }) : null}
      {button('history', label(t, 'history', 'History'), <History className={icon} aria-hidden="true" />, () => setHistory(value => value !== true))}
    </div>
    {history || failed ? <section aria-label={label(t, 'history', 'History')} data-task-events>
      {failed ? <p role="alert" className="ui-error flex items-center justify-between gap-2"><span>{label(t, 'inventory_check_task_details_failed', 'Could not load the history.')}</span><button type="button" className="min-h-11 rounded-lg border border-gray-300 px-3 font-medium" onClick={() => setAttempt(value => value + 1)}>{label(t, 'retry', 'Retry')}</button></p>
        : details ? <ul className="flex min-w-0 flex-col gap-1">{historyLines(t, details.events).map((line, index) => <li key={`${line.code}-${line.at}-${index}`} data-task-event={line.code} className="min-w-0 break-words leading-relaxed">{line.text}{line.counts.map((countId, at) => <button key={countId} type="button" data-task-count-history={countId} disabled={busy} className="ml-2 inline-flex min-h-11 items-center font-semibold underline underline-offset-2 lg:min-h-8" onClick={() => onCountHistory(countId)}>{label(t, 'inventory_check_task_old_counts', 'Old figures')}{line.counts.length > 1 ? ` ${at + 1}` : ''}</button>)}</li>)}</ul>
          : <p className="text-gray-500" role="status">{label(t, 'loading', 'Loading...')}</p>}
    </section> : null}
  </div>
  const title = taskNumberText(task) || taskName(t, task)
  const chip = <TaskStateChip task={current} t={t} />
  return compact
    ? <Fold open onClose={onClose} title={title} actions={chip}>{body}</Fold>
    : <Modal title={title} headerExtra={chip} onClose={onClose} size="sm" keyboard beside unsavedChanges="read-only">{body}</Modal>
}
