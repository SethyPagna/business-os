import { useEffect, useRef, useState } from 'react'
import { readInventoryCheckTaskDetails, type InventoryCheckTask, type InventoryCheckTaskDetails } from '../../api/inventoryChecksTransport.ts'
import Modal from '../shared/Modal.tsx'
import TaskNoChip from './InventoryCheckTaskNoChip.tsx'
import { detailRows, eventText, provisionalDetails } from './inventoryCheckTaskDetailsText.ts'
import { taskName } from './inventoryCheckTaskText.ts'

type Translator = (key: string) => string | null | undefined
const label = (t: Translator, key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }

/** The details of one task: who issued it and when, who is doing it, progress, approval, how it closed, and the newest events. Opened from the board row or the task bar. */
export default function InventoryCheckTaskDetailsSheet({ task, t, onClose, onApprove, busy }: {
  task: InventoryCheckTask
  t: Translator
  onClose: () => void
  /** Approve this task through the page's own flow (the review, then the second review to set stock). */
  onApprove?: (task: InventoryCheckTask) => void
  busy: boolean
}) {
  const [details, setDetails] = useState<InventoryCheckTaskDetails | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const live = useRef(true)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  useEffect(() => {
    const controller = new AbortController()
    setFailed(false)
    readInventoryCheckTaskDetails(task.id, controller.signal).then(answer => { if (live.current && !controller.signal.aborted) setDetails(answer) }, () => { if (live.current && !controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [task.id, task.revision, task.approval_state, task.status, attempt])
  const shown = details ?? provisionalDetails(task)
  const rows = detailRows(t, shown)
  const canApprove = details ? details.can_approve : task.can_approve === true
  const cell = 'min-w-0 break-words text-xs leading-relaxed'
  return <Modal title={label(t, 'inventory_check_task_details', 'Task details')} onClose={onClose} size="sm" keyboard unsavedChanges="read-only">
    <div data-task-details={task.id} className="flex min-w-0 flex-col gap-3 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-2"><TaskNoChip task={task} /><span className="min-w-0 break-words text-sm font-semibold">{taskName(t, task)}</span></div>
      <dl className="grid min-w-0 grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
        {rows.map(row => <div key={row.id} data-task-detail-row={row.id} className="contents"><dt className="text-gray-500 dark:text-gray-400">{row.label}</dt><dd className={cell}>{row.value}</dd></div>)}
      </dl>
      <section aria-label={label(t, 'inventory_check_task_events', 'History')} data-task-events>
        <h3 className="mb-1 font-semibold">{label(t, 'inventory_check_task_events', 'History')}</h3>
        {details ? <ul className="flex min-w-0 flex-col gap-1">{details.events.map((event, index) => <li key={`${event.code}-${event.at}-${index}`} data-task-event={event.code} className={cell}>{eventText(t, event)}</li>)}</ul>
          : failed ? <p role="alert" className="flex items-center justify-between gap-2 text-red-700"><span>{label(t, 'inventory_check_task_details_failed', 'Could not load the history.')}</span><button type="button" className="min-h-11 rounded-lg border border-gray-300 px-3 font-medium" onClick={() => setAttempt(value => value + 1)}>{label(t, 'retry', 'Retry')}</button></p>
            : <p className="text-gray-500" role="status">{label(t, 'loading', 'Loading...')}</p>}
      </section>
      {canApprove && onApprove ? <div className="flex justify-end"><button type="button" data-task-details-approve disabled={busy} className="inline-flex min-h-11 items-center rounded-lg bg-blue-600 px-4 text-xs font-semibold text-white disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500" onClick={() => onApprove(details?.task ?? task)}>{label(t, 'inventory_check_task_approve', 'Approve')}</button></div> : null}
    </div>
  </Modal>
}
