import { useState } from 'react'
import AlertCircle from 'lucide-react/dist/esm/icons/alert-circle.js'
import Check from 'lucide-react/dist/esm/icons/check.js'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import ChevronUp from 'lucide-react/dist/esm/icons/chevron-up.js'
import Hourglass from 'lucide-react/dist/esm/icons/hourglass.js'
import ListTodo from 'lucide-react/dist/esm/icons/list-todo.js'
import Lock from 'lucide-react/dist/esm/icons/lock.js'
import Replace from 'lucide-react/dist/esm/icons/replace.js'
import X from 'lucide-react/dist/esm/icons/x.js'
import FilterMenu, { type FilterOption, type FilterSection } from '../shared/FilterMenu.tsx'
import type { InventoryCheckSession } from '../../api/inventoryChecksTransport.ts'
import { fmtDate, fmtDateTime24 } from '../../utils/formatters.ts'
import { progressOrAllText } from './inventoryCheckTaskText.ts'
import TaskNoChip from './InventoryCheckTaskNoChip.tsx'
import { foldSessionsByTask, type SessionEntry } from './inventoryCheckSessionFold.ts'

type TaskEntry = Extract<SessionEntry, { kind: 'task' }>

type Translator = (key: string) => string | null | undefined
const label = (t: Translator, key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }

export type SessionListFilters = { status: '' | 'open' | 'closed'; mine: boolean; /** Only counts waiting for approval. */ waiting: boolean }
export const initialSessionFilters: SessionListFilters = { status: '', mine: false, waiting: false }

/** "dd/mm/yyyy · Branch": the name is built from the session's own start and branch, so it follows the viewer's language and never reads the stored title. */
export function sessionDisplayName(session: Pick<InventoryCheckSession, 'started_at'>, branchName?: string | null): string {
  return [fmtDate(session.started_at), branchName].filter(Boolean).join(' · ')
}

export function SessionStatusChip({ status, t }: { status: InventoryCheckSession['status']; t: Translator }) {
  const open = status === 'open'
  return <span data-session-status={status} className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] font-semibold leading-relaxed ${open ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300' : 'bg-gray-100 text-gray-600 dark:bg-zinc-800 dark:text-gray-300'}`}>
    {open ? label(t, 'open', 'Open') : label(t, 'shift_status_closed', 'Closed')}
  </span>
}

const APPROVAL_CHIP = {
  pending: { key: 'inventory_check_approval_pending', fallback: 'Waiting for approval', tone: 'bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-200', Icon: Hourglass },
  approved: { key: 'inventory_check_approval_approved', fallback: 'Approved', tone: 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300', Icon: Check },
  rejected: { key: 'inventory_check_approval_rejected', fallback: 'Rejected', tone: 'bg-gray-100 text-gray-600 dark:bg-zinc-800 dark:text-gray-300', Icon: X },
  replaced: { key: 'inventory_check_approval_replaced', fallback: 'Replaced', tone: 'bg-gray-100 text-gray-600 dark:bg-zinc-800 dark:text-gray-300', Icon: Replace },
  closed: { key: 'inventory_check_approval_closed', fallback: 'Closed', tone: 'bg-gray-100 text-gray-700 dark:bg-zinc-800 dark:text-gray-200', Icon: Lock },
} as const

/** The tag an approval wears: a close reads as Closed whatever status it was recorded with. */
export const approvalChipStatus = (approval: { status: 'pending' | 'approved' | 'rejected'; closed?: unknown; replaced?: unknown }): keyof typeof APPROVAL_CHIP =>
  approval.replaced ? 'replaced' : approval.closed ? 'closed' : approval.status

/** Where a submitted count stands with its approver: waiting (the pending tag), approved or rejected. */
export function ApprovalChip({ status, t }: { status: keyof typeof APPROVAL_CHIP; t: Translator }) {
  const { key, fallback, tone, Icon } = APPROVAL_CHIP[status]
  return <span data-approval-status={status} className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold leading-relaxed ${tone}`}>
    <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />{label(t, key, fallback)}
  </span>
}

type Progress = NonNullable<InventoryCheckSession['progress']>

/** Checked / total as a ring: emerald for done, amber for issues, a grey track for what is left. `figure={false}` leaves out the "done/total" figure and hides the ring from screen readers, for a caller that prints the progress in words beside it (a task's "1/4 counted"). */
export function ProgressRing({ progress, t, figure = true }: { progress: Progress; t: Translator; figure?: boolean }) {
  const total = Math.max(0, progress.total)
  const checked = Math.min(total, progress.done + progress.issue)
  const radius = 9, circumference = 2 * Math.PI * radius
  const share = (count: number) => total > 0 ? Math.min(count, total) / total * circumference : 0
  const done = share(progress.done), issue = share(progress.issue)
  const named = `${label(t, 'inventory_check_progress', 'Checked')} ${checked}/${total}`
  return <span data-session-progress className="inline-flex shrink-0 items-center gap-1 tabular-nums">
    <svg width="24" height="24" viewBox="0 0 24 24" {...figure ? { role: 'img', 'aria-label': named } : { 'aria-hidden': true }} className="shrink-0 -rotate-90">
      <circle cx="12" cy="12" r={radius} fill="none" strokeWidth="3" className="stroke-gray-200 dark:stroke-zinc-700" />
      {done > 0 ? <circle data-ring-arc="done" cx="12" cy="12" r={radius} fill="none" strokeWidth="3" strokeDasharray={`${done} ${circumference}`} className="stroke-emerald-500" /> : null}
      {issue > 0 ? <circle data-ring-arc="issue" cx="12" cy="12" r={radius} fill="none" strokeWidth="3" strokeDasharray={`${issue} ${circumference}`} strokeDashoffset={-done} className="stroke-amber-500" /> : null}
    </svg>
    {figure ? <span aria-hidden="true">{checked}/{total}</span> : null}
  </span>
}

/** ✓done  !issue, each figure named for tooltips and screen readers; what is left is the ring's grey. */
export function SessionCounts({ progress, t }: { progress: Progress; t: Translator }) {
  const done = label(t, 'inventory_check_done', 'Done'), issue = label(t, 'inventory_check_issue', 'Differs')
  return <span data-session-counts className="inline-flex shrink-0 items-center gap-2 tabular-nums">
    <span className="inline-flex items-center gap-0.5 text-emerald-700 dark:text-emerald-300" title={done} aria-label={`${done}: ${progress.done}`}><Check className="h-3.5 w-3.5" aria-hidden="true" />{progress.done}</span>
    <span className="inline-flex items-center gap-0.5 text-amber-700 dark:text-amber-300" title={issue} aria-label={`${issue}: ${progress.issue}`}><AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />{progress.issue}</span>
  </span>
}

/** The cells of a count-session row: state, approval, when, branch, who, task number, progress, closed time. A task's folded rows use the same cells. */
function SessionRowCells({ item, t }: { item: InventoryCheckSession; t: Translator }) {
  const pickup = item.scope?.membership === 'pickup'
  const onBoard = pickup && item.task && typeof item.task.total === 'number' && typeof item.task.done === 'number'
  const task = onBoard && item.task ? { total: item.task.total as number, done: item.task.done as number, status: item.task.status ?? 'open', at_close: item.task.at_close } : undefined
  return <>
    <SessionStatusChip status={item.status} t={t} />
    {item.approval ? <ApprovalChip status={approvalChipStatus(item.approval)} t={t} /> : item.review && !item.review.task_open ? <ApprovalChip status={item.review.state === 'waiting' ? 'pending' : 'approved'} t={t} /> : null}
    {pickup ? <ListTodo className="h-4 w-4 shrink-0 text-gray-500" role="img" aria-label={label(t, 'inventory_check_tasks', 'Tasks')} /> : null}
    <span className="font-semibold">{fmtDateTime24(item.started_at)}</span>
    {item.branch_name ? <span className="detail-scroll-text min-w-0 leading-relaxed">{item.branch_name}</span> : null}
    {item.creator_name ? <span className="text-gray-500" title={label(t, 'inventory_check_created_by', 'Created by')}>@{item.creator_name}</span> : null}
    {item.task ? <TaskNoChip task={item.task} /> : null}
    {task ? <span className="inline-flex items-center gap-1" data-task-progress><ProgressRing figure={false} progress={{ total: task.total, done: task.done, issue: 0, unstarted: Math.max(0, task.total - task.done) }} t={t} /><span className="tabular-nums">{progressOrAllText(t, task)}</span></span>
      : item.progress ? <><ProgressRing progress={item.progress} t={t} /><SessionCounts progress={item.progress} t={t} /></> : null}
    {item.status === 'closed' && item.closed_at ? <span className="text-gray-500">{label(t, 'shift_status_closed', 'Closed')} {fmtDateTime24(item.closed_at)}</span> : null}
  </>
}

export default function InventoryCheckSessionsList({ items, onOpen, onOpenTask, t }: { items: readonly InventoryCheckSession[]; onOpen: (session: InventoryCheckSession) => void; /** A task's one row opens the task. */ onOpenTask: (entry: TaskEntry) => void; t: Translator }) {
  return <ul className="min-w-0 divide-y" aria-label={label(t, 'inventory_check_sessions', 'Count sessions')}>
    {foldSessionsByTask(items).map(entry => {
      if (entry.kind === 'task') return <SessionTaskRow key={`task-${entry.taskId}`} entry={entry} t={t} onOpenTask={onOpenTask} onOpenSession={onOpen} />
      const item = entry.item
      // A pickup is the picker's own session for a task: it holds no items, so its progress is the task's, and a tap goes to the task.
      const pickup = item.scope?.membership === 'pickup'
      return <li key={item.id} data-inventory-check-session={item.id} data-session-pickup={pickup ? '' : undefined} className="min-w-0">
      <button type="button" className="flex min-h-10 w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 py-2 text-left text-xs" onClick={() => onOpen(item)}>
        <SessionRowCells item={item} t={t} />
      </button>
    </li>})}
  </ul>
}

/** One task in Count sessions: its number and name, how many counts it holds, its progress; a tap opens the task, the chevron lists its counts. */
function SessionTaskRow({ entry, onOpenTask, onOpenSession, t }: { entry: TaskEntry; onOpenTask: (entry: TaskEntry) => void; onOpenSession: (session: InventoryCheckSession) => void; t: Translator }) {
  const [open, setOpen] = useState(false)
  const { task, pickup, submissions, latest } = entry
  const status = task.status ?? pickup?.status ?? latest.status
  const board = typeof task.total === 'number' && typeof task.done === 'number' ? { total: task.total, done: task.done, status: task.status ?? 'open', at_close: task.at_close } : null
  const title = (task.title && task.title.trim()) || latest.title
  const counts = label(t, 'inventory_check_task_counts', '{count} counts').replace('{count}', String(submissions.length))
  const rows = label(t, 'inventory_check_task_rows', 'Counts of this task')
  return <li data-inventory-check-task-group={entry.taskId} className="min-w-0">
    <div className="flex min-w-0 items-center gap-1">
      <button type="button" data-task-group-open className="flex min-h-10 min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 py-2 text-left text-xs" onClick={() => onOpenTask(entry)}>
        <SessionStatusChip status={status} t={t} />
        <ListTodo className="h-4 w-4 shrink-0 text-gray-500" role="img" aria-label={label(t, 'inventory_check_tasks', 'Tasks')} />
        <TaskNoChip task={task} />
        <span className="min-w-0 break-words font-semibold">{title}</span>
        {submissions.length ? <span data-task-group-counts className="tabular-nums text-gray-500">{counts}</span> : null}
        {board ? <span className="inline-flex items-center gap-1" data-task-progress><ProgressRing figure={false} progress={{ total: board.total, done: board.done, issue: 0, unstarted: Math.max(0, board.total - board.done) }} t={t} /><span className="tabular-nums">{progressOrAllText(t, board)}</span></span> : null}
        <span className="text-gray-500">{fmtDateTime24(latest.started_at)}</span>
        {latest.branch_name ? <span className="text-gray-500">{latest.branch_name}</span> : null}
      </button>
      {submissions.length ? <button type="button" data-task-group-toggle aria-expanded={open} aria-label={rows} title={rows} className="inline-flex h-11 min-h-11 w-11 shrink-0 items-center justify-center rounded-full border-0 bg-transparent text-gray-600 hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 lg:h-10 lg:min-h-10 lg:w-10 dark:text-gray-300 dark:hover:bg-zinc-800" onClick={() => setOpen(value => !value)}>{open ? <ChevronUp className="h-5 w-5" aria-hidden="true" /> : <ChevronDown className="h-5 w-5" aria-hidden="true" />}</button> : null}
    </div>
    {open ? <ul className="ml-4 min-w-0 divide-y border-l pl-2" data-task-group-rows>
      {submissions.map(item => <li key={item.id} data-inventory-check-session={item.id} className="min-w-0">
        <button type="button" className="flex min-h-10 w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 py-2 text-left text-xs" onClick={() => onOpenSession(item)}>
          <SessionRowCells item={item} t={t} />
        </button>
      </li>)}
    </ul> : null}
  </li>
}

/** The Sessions tab's one Filters menu: Open/Closed and Mine, plus Branch when the viewer has more than one. */
export function InventoryCheckSessionFilterMenu({ value, onChange, branches, branchId, onBranchChange, onClear, approvals = false, t }: {
  value: SessionListFilters
  /** The viewer is shown approvals (ic_fix_stock): the list may be narrowed to counts waiting for one. */
  approvals?: boolean
  onChange: (patch: Partial<SessionListFilters>) => void
  branches: ReadonlyArray<{ id: number; name: string }>
  branchId: string
  onBranchChange: (branchId: string) => void
  onClear: () => void
  t: Translator
}) {
  const choice = (id: string, text: string, active: boolean, onClick: () => void): FilterOption => ({ id, label: text, active, onClick })
  const branchChosen = branches.length > 1 && branchId !== ''
  const sections = ([
    { id: 'status', label: label(t, 'status', 'Status'), options: [
      choice('all', label(t, 'all', 'All'), value.status === '', () => onChange({ status: '' })),
      choice('open', label(t, 'open', 'Open'), value.status === 'open', () => onChange({ status: 'open' })),
      choice('closed', label(t, 'shift_status_closed', 'Closed'), value.status === 'closed', () => onChange({ status: 'closed' })),
    ] },
    { id: 'creator', label: label(t, 'inventory_check_created_by', 'Created by'), options: [
      choice('all', label(t, 'all', 'All'), !value.mine, () => onChange({ mine: false })),
      choice('mine', label(t, 'inventory_check_filter_creator_mine', 'Mine'), value.mine, () => onChange({ mine: true })),
    ] },
    approvals ? { id: 'approval', label: label(t, 'inventory_check_approval', 'Count approval'), options: [
      choice('all', label(t, 'all', 'All'), !value.waiting, () => onChange({ waiting: false })),
      choice('waiting', label(t, 'inventory_check_approval_pending', 'Waiting for approval'), value.waiting, () => onChange({ waiting: true })),
    ] } : null,
    branches.length > 1 ? { id: 'branch', label: label(t, 'branch', 'Branch'), searchable: true, options: [
      choice('all', label(t, 'all_branches', 'All Branches'), branchId === '', () => onBranchChange('')),
      ...branches.map(branch => choice(String(branch.id), branch.name, branchId === String(branch.id), () => onBranchChange(String(branch.id)))),
    ] } : null,
  ] as Array<FilterSection | null>).filter((section): section is FilterSection => section !== null)
  const activeCount = (value.status ? 1 : 0) + (value.mine ? 1 : 0) + (value.waiting ? 1 : 0) + (branchChosen ? 1 : 0)
  return <FilterMenu label={label(t, 'filters', 'Filters')} activeCount={activeCount} sections={sections} onClear={onClear} iconOnly large />
}
