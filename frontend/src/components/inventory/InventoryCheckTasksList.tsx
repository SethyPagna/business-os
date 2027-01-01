import Check from 'lucide-react/dist/esm/icons/check.js'
import ClipboardPlus from 'lucide-react/dist/esm/icons/clipboard-plus.js'
import Hand from 'lucide-react/dist/esm/icons/hand.js'
import MoreVertical from 'lucide-react/dist/esm/icons/more-vertical.js'
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.js'
import Smartphone from 'lucide-react/dist/esm/icons/smartphone.js'
import Undo2 from 'lucide-react/dist/esm/icons/undo-2.js'
import User from 'lucide-react/dist/esm/icons/user.js'
import type { InventoryCheckSession, InventoryCheckTask, InventoryCheckTasksAnswer } from '../../api/inventoryChecksTransport.ts'
import { countWaiting, type OutsideCounts } from './useInventoryCheckOutsideCounts.ts'
import { fmtDate, fmtDateTime24 } from '../../utils/formatters.ts'
import FilterMenu, { type FilterSection } from '../shared/FilterMenu.tsx'
import InfoHint from '../shared/InfoHint.tsx'
import Sentences from '../shared/Sentences.tsx'
import BranchPick from '../shared/BranchPick.tsx'
import { chosenBranchIds } from './inventoryWired.ts'
import { ApprovalChip, approvalChipStatus, ProgressRing, SessionCounts } from './InventoryCheckSessionsList.tsx'
import { isWaitingForApproval, taskStateChip, waitingText } from './inventoryCheckTaskApproval.ts'
import { deviceCountsText, pickerText, progressOrAllText, removedText, reopenedText, taskName, taskNumberText, wideDateTime } from './inventoryCheckTaskText.ts'
import { isMultiActive, parseMultiValues, toggleMultiValue } from '../../utils/multiSelect.ts'

type Translator = (key: string) => string | null | undefined
const label = (t: Translator, key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }

/** The board's header line: the branch (a label, or the Branch menu when there are several) and the labelled Issue button for someone who may issue. */
export function TasksHeader({ t, branches, branchId, onBranch, issue, issueBlocked, onIssue, busy, states = '', onStates, mine = false, onMine }: {
  t: Translator
  /** The chosen list states, a comma list ('' is All). */
  states?: string
  onStates?: (states: string) => void
  /** Only the viewer's own tasks and counts. */
  mine?: boolean
  onMine?: (mine: boolean) => void
  branches: ReadonlyArray<{ id: number; name: string }>
  branchId: string
  onBranch: (id: string) => void
  /** The viewer may issue tasks: the Issue button is drawn. */
  issue: boolean
  /** Why Issue cannot be used right now (the open-task limit), or ''. */
  issueBlocked: string
  onIssue: () => void
  busy: boolean
}) {
  const issueText = label(t, 'inventory_check_task_issue', 'Issue')
  // Several states at once, All alone (owner, 27 Dec 2026).
  const stateSections: FilterSection[] = [{ id: 'state', label: label(t, 'inventory_check_state', 'Check status'), multiple: true, options: [
    { id: 'all', label: label(t, 'all', 'All'), active: !states, onClick: () => onStates?.('') },
    ...([['waiting', waitingText(t)], ['open', label(t, 'open', 'Open')], ['closed', label(t, 'shift_status_closed', 'Closed')]] as const).map(([value, text]) => ({
      id: value, label: text, active: isMultiActive(states, value), onClick: () => { const next = toggleMultiValue(states, value); onStates?.(next === 'all' ? '' : next) },
    })),
  ] }]
  if (onMine) stateSections.push({ id: 'creator', label: label(t, 'inventory_check_created_by', 'Created by'), options: [
    { id: 'all', label: label(t, 'all', 'All'), active: !mine, onClick: () => onMine(false) },
    { id: 'mine', label: label(t, 'inventory_check_filter_creator_mine', 'Mine'), active: mine, onClick: () => onMine(true) },
  ] })
  return <div className="flex min-w-0 items-center gap-1" data-inventory-check-tasks-header>
    {/* All, one or several branches for looking (A240); one branch is a label. */}
    <BranchPick applyOnClose tall branches={[...branches]} value={chosenBranchIds(branchId)} onChange={ids => onBranch([...ids].sort((a, b) => a - b).join(','))} t={key => t(key) ?? undefined} className="max-w-[9rem] sm:max-w-none" />
    <span className="min-w-0 flex-1" />
    {onStates ? <FilterMenu label={label(t, 'filters', 'Filters')} activeCount={(states ? 1 : 0) + (mine ? 1 : 0)} sections={stateSections} onClear={() => { onStates(''); onMine?.(false) }} iconOnly large triggerClassName="min-h-11 min-w-11 lg:min-h-10 lg:min-w-10" /> : null}
    {issue ? <>
      {issueBlocked ?<InfoHint text={issueBlocked} label={issueBlocked} triggerClassName="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-600 lg:h-10 lg:w-10 dark:hover:bg-slate-700 dark:hover:text-slate-200" /> : null}
      <button type="button" data-task-issue className="btn-primary inline-flex min-h-11 shrink-0 items-center gap-1 px-3 text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-60 lg:min-h-10" aria-disabled={issueBlocked || busy ? true : undefined} title={issueBlocked || issueText}
        onClick={() => { if (!issueBlocked && !busy) onIssue() }}><ClipboardPlus className="h-4 w-4" aria-hidden="true" />{issueText}</button>
    </> : null}
  </div>
}

const CHIP_TONE = {
  waiting: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200',
  open: 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300',
  closed: 'bg-gray-100 text-gray-600 dark:bg-zinc-800 dark:text-gray-300',
} as const

/** The one state chip of a task: "Attention!" when it waits for approval, else Open or Closed. */
export function TaskStateChip({ task, t }: { task: Pick<InventoryCheckTask, 'status' | 'approval_state'>; t: Translator }) {
  const state = taskStateChip(task)
  const text = state === 'waiting' ? waitingText(t) : state === 'open' ? label(t, 'open', 'Open') : label(t, 'shift_status_closed', 'Closed')
  return <span {...(state === 'waiting' ? { 'data-task-waiting': '' } : { 'data-session-status': state })} className={`inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[11px] font-semibold leading-relaxed ${CHIP_TONE[state]}`}>{text}</span>
}

/** The task's short number, in the same rectangle as the state chip. */
export function TaskNumber({ task }: { task: Pick<InventoryCheckTask, 'task_no'> }) {
  return taskNumberText(task) ? <span data-task-no className="shrink-0 rounded bg-gray-100 px-1.5 py-0.5 text-[11px] font-semibold leading-relaxed tabular-nums text-gray-700 dark:bg-zinc-800 dark:text-gray-200">{taskNumberText(task)}</span> : null
}

/** Who has the task: a person icon and the name; the words "Picked up by" are its tooltip and what a screen reader hears. */
export function TaskPicker({ name, mine, t, className = '' }: { name: string; mine: boolean; t: Translator; className?: string }) {
  const sentence = pickerText(t, name)
  return <span data-task-picker title={sentence} className={`inline-flex min-w-0 items-center gap-1 ${mine ? 'font-semibold text-emerald-700 dark:text-emerald-300' : ''} ${className}`}>
    <User className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    <span aria-hidden="true" className="min-w-0 truncate">{name}</span>
    <span className="sr-only">{sentence}</span>
  </span>
}

const MORE_CLASS = 'inline-flex h-11 min-h-11 w-11 shrink-0 items-center justify-center rounded-lg border-0 bg-transparent text-gray-600 hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50 lg:h-10 lg:min-h-10 lg:w-10 dark:text-gray-300 dark:hover:bg-zinc-800'
const MAIN_CLASS = 'btn-primary inline-flex min-h-11 shrink-0 items-center gap-1 px-3 text-xs max-[389px]:px-2 max-[389px]:[&>svg]:hidden aria-disabled:cursor-not-allowed aria-disabled:opacity-50 lg:min-h-10'
const SECOND_CLASS = 'btn-secondary inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 px-3 text-xs disabled:opacity-50 lg:min-h-10'

// One row, one card. `!p-0` keeps the density setting's card padding off: the row inside sets its own, or it would grow taller and move the columns from xl.
// The amber of a waiting row is `!` in the dark theme because main.css gives `.dark .card` its background and border with !important.
const cardClass = (waiting: boolean) => `card min-w-0 [&.card.card]:!p-0${waiting ? ' border-l-4 border-l-amber-400 bg-amber-50 dark:!border-l-amber-500 dark:!bg-amber-950/30' : ''}`
// 4 px amber edge + 8 px, or 1 px border + 11 px: every row's content starts at the same place.
const rowPad = (waiting: boolean) => waiting ? 'pl-2 pr-1' : 'pl-[11px] pr-1'

/** The vertical "..." of one task: it opens the task's sheet, where every other action is. */
export function TaskMoreButton({ task, t, onMore }: { task: Pick<InventoryCheckTask, 'task_no' | 'title' | 'issued_at' | 'selection' | 'total'>; t: Translator; onMore: () => void }) {
  const name = `${label(t, 'more_actions', 'More actions')}: ${taskNumberText(task) || taskName(t, task)}`
  return <button type="button" data-task-action="more" className={MORE_CLASS} aria-label={name} title={name} onClick={event => { event.stopPropagation(); onMore() }}><MoreVertical className="h-5 w-5" aria-hidden="true" /></button>
}

/** Beside Approve on a narrow phone only the icon fits; the word is its name and tooltip. */
function HandBackButton({ action, t, busy, iconOnPhone, onPress }: { action: 'recount' | 'release'; t: Translator; busy: boolean; iconOnPhone: boolean; onPress: () => void }) {
  const handBack = label(t, 'inventory_check_task_release', 'Hand back')
  return <button type="button" data-task-action={action} className={SECOND_CLASS} disabled={busy} aria-label={handBack} title={handBack} onClick={event => { event.stopPropagation(); onPress() }}><Undo2 className="h-4 w-4" aria-hidden="true" /><span className={iconOnPhone ? 'hidden sm:inline' : undefined}>{handBack}</span></button>
}

/**
 * The row's controls: the one main action (Approve, or Pick up when nobody holds the task), Hand back, and "...". Approve stays on the row, greyed, for an approver who counted the task:
 * the press opens the sheet, which says why. Hand back on a task that waits sends the count back for a recount (approvers and issuers only); on any other held task it lets go of the task.
 */
function TaskRowActions({ task, t, busy, canWork, onApprove, onPickup, onRelease, onRecount, onMore }: {
  task: InventoryCheckTask
  t: Translator
  busy: boolean
  canWork: boolean
  onApprove: () => void
  onPickup: () => void
  onRelease: () => void
  onRecount: () => void
  onMore: () => void
}) {
  const blocked = task.approve_blocked === 'own_count'
  const approve = task.can_approve === true || blocked
  const back = task.can_recount === true ? { action: 'recount' as const, press: onRecount } : task.can_release && !isWaitingForApproval(task) ? { action: 'release' as const, press: onRelease } : null
  return <span className="inline-flex shrink-0 items-center gap-0.5" data-task-actions>
    {approve ? <button type="button" data-task-action="approve" className={MAIN_CLASS} disabled={busy} aria-disabled={blocked ? true : undefined} onClick={event => { event.stopPropagation(); if (blocked) onMore(); else onApprove() }}><Check className="h-4 w-4" aria-hidden="true" />{label(t, 'inventory_check_task_approve', 'Approve')}</button>
      : task.can_pickup && canWork ? <button type="button" data-task-action="pickup" className={MAIN_CLASS} disabled={busy} onClick={event => { event.stopPropagation(); onPickup() }}><Hand className="h-4 w-4" aria-hidden="true" />{label(t, 'inventory_check_task_pickup', 'Pick up')}</button> : null}
    {back ? <HandBackButton action={back.action} t={t} busy={busy} iconOnPhone={approve} onPress={back.press} /> : null}
    <TaskMoreButton task={task} t={t} onMore={onMore} />
  </span>
}

/** Whether this viewer may approve the waiting count now. */
// A count with a stock approval is approved inside the count, where its lines are: the plain approve would leave that approval pending.
export const countApprovable = (count: InventoryCheckSession) => countWaiting(count) && !count.approval && count.review?.can_approve === true

/** Whether this viewer may hand the waiting count back; not once an approval has set stock from it. */
export const countRecountable = ({ approval, review }: { approval?: InventoryCheckSession['approval'] | null; review?: InventoryCheckSession['review'] }) => countWaiting({ approval: approval ?? undefined, review }) && !approval?.applied && review?.can_recount === true

type Entry = { kind: 'task'; task: InventoryCheckTask } | { kind: 'count'; count: InventoryCheckSession } | { kind: 'failed' }
const closedAt = (entry: Entry) => entry.kind === 'task' ? entry.task.closed_at ?? entry.task.issued_at : entry.kind === 'count' ? entry.count.closed_at ?? entry.count.updated_at : ''

/**
 * One list of tasks and counts: the open tasks, then the counts that wait or are open, then the closed tasks and the closed counts; each group newest first.
 * Nothing under the open tasks is drawn until the counts have answered, so a row already on screen never moves.
 */
export function listEntries(tasks: readonly InventoryCheckTask[], counts?: OutsideCounts | null, states = ''): Entry[] {
  const entries = mergedEntries(tasks, counts), chosen = parseMultiValues(states)
  // Page-side: everything waiting or open is in the list, and only closed ones are paged, so a choice never hides a match on another page.
  return chosen.length ? entries.filter(entry => entry.kind === 'failed' || chosen.includes(entryState(entry))) : entries
}
const entryState = (entry: Exclude<Entry, { kind: 'failed' }>): 'waiting' | 'open' | 'closed' =>
  entry.kind === 'task' ? taskStateChip(entry.task) : countWaiting(entry.count) ? 'waiting' : entry.count.status === 'closed' ? 'closed' : 'open'

function mergedEntries(tasks: readonly InventoryCheckTask[], counts?: OutsideCounts | null): Entry[] {
  const task = (one: InventoryCheckTask): Entry => ({ kind: 'task', task: one })
  const count = (one: InventoryCheckSession): Entry => ({ kind: 'count', count: one })
  if (!counts) return tasks.map(task)
  // Newest first, also when the tasks of several branches arrive one branch after another.
  const open = tasks.filter(one => one.status !== 'closed').sort((a, b) => b.issued_at.localeCompare(a.issued_at)).map(task)
  if (!counts.settled) return open
  // Closed rows read like the open ones: tasks, then counts, each newest first. Each pages on its own, so one date order could not hold from page to page.
  const newest = (rows: Entry[]) => rows.sort((a, b) => closedAt(b).localeCompare(closedAt(a)))
  const closed = [...newest(tasks.filter(one => one.status === 'closed').map(task)), ...newest((counts.data?.items ?? []).map(count))]
  return [...open, ...(counts.data?.active ?? []).map(count), ...(counts.failed ? [{ kind: 'failed' } as Entry] : []), ...closed]
}

/** The branch of a row, named only when the list shows several. It sits in the free space, so no column moves. */
const RowBranch = ({ name }: { name?: string }) => name ? <span data-row-branch className="ml-auto max-w-[7rem] shrink-0 truncate pl-1 text-[11px] font-normal leading-relaxed text-gray-500 dark:text-gray-400">{name}</span> : null

/** A count made outside a task: the task row's design, with "Count" in the number's place. */
function CountRow({ count, t, busy, branch, onOpen, onApprove, onRecount, open }: { count: InventoryCheckSession; t: Translator; busy: boolean; open: boolean; branch?: string; onOpen: () => void; onApprove: () => void; onRecount: () => void }) {
  const waiting = countWaiting(count)
  const word = label(t, 'inventory_check_count', 'Count')
  const name = [word, fmtDate(count.started_at)].join(' · ')
  const more = `${label(t, 'more_actions', 'More actions')}: ${name}`
  const progress = count.progress
  const checked = progress ? Math.min(progress.total, progress.done + progress.issue) : 0
  return <li aria-current={open ? 'true' : undefined} data-inventory-check-count={count.id} data-task-status={count.status} data-task-attention={waiting ? '' : undefined} className={cardClass(waiting)}>
    <div data-task-open className={`flex w-full min-w-0 cursor-pointer flex-wrap items-center gap-x-2 gap-y-0.5 max-[389px]:gap-x-1.5 py-[3px] text-left text-xs ${rowPad(waiting)}`} onClick={onOpen}>
      <span className="shrink-0 roomy:w-14"><span data-count-word className="inline-flex shrink-0 items-center rounded bg-gray-100 px-1.5 py-0.5 text-[11px] font-semibold leading-relaxed text-gray-700 dark:bg-zinc-800 dark:text-gray-200">{word}</span></span>
      <span className="shrink-0 roomy:w-28"><TaskStateChip task={waiting ? { status: 'open', approval_state: 'waiting' } : { status: count.status, approval_state: null }} t={t} /></span>
      <button type="button" data-task-name title={name} aria-label={name} className="flex min-h-11 min-w-0 flex-1 items-center border-0 bg-transparent p-0 text-left text-xs lg:min-h-10">
        {/* Rejected, approved or replaced: "Closed" alone does not say which. */}
        {!waiting && count.approval ? <ApprovalChip status={approvalChipStatus(count.approval)} t={t} /> : null}
        {progress ? <span className="hidden min-w-0 md:block"><SessionCounts progress={progress} t={t} /></span> : null}
        <RowBranch name={branch} />
      </button>
      <span className="shrink-0 roomy:order-last roomy:flex roomy:w-60 roomy:justify-end"><span className="inline-flex shrink-0 items-center gap-0.5" data-task-actions>
        {countApprovable(count) ? <button type="button" data-task-action="approve" className={MAIN_CLASS} disabled={busy} onClick={event => { event.stopPropagation(); onApprove() }}><Check className="h-4 w-4" aria-hidden="true" />{label(t, 'inventory_check_task_approve', 'Approve')}</button> : null}
        {countRecountable(count) ? <HandBackButton action="recount" t={t} busy={busy} iconOnPhone={countApprovable(count)} onPress={onRecount} /> : null}
        <button type="button" data-task-action="more" className={MORE_CLASS} aria-label={more} title={more} onClick={event => { event.stopPropagation(); onOpen() }}><MoreVertical className="h-5 w-5" aria-hidden="true" /></button>
      </span></span>
      <div className="flex min-w-0 basis-full flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] leading-relaxed text-gray-600 roomy:contents roomy:text-xs dark:text-gray-300">
        <span className="inline-flex shrink-0 items-center gap-1 roomy:w-24" data-task-progress>
          {progress ? <><ProgressRing figure={false} progress={progress} t={t} /><span className="tabular-nums">{checked}/{progress.total}</span></> : null}
        </span>
        <span className="shrink-0 roomy:w-28" data-task-issued title={fmtDateTime24(count.started_at)}><span className="roomy:hidden">{fmtDate(count.started_at)}</span><span className="hidden roomy:inline">{wideDateTime(count.started_at)}</span></span>
        {count.creator_name ? <TaskPicker name={count.creator_name} mine={false} t={t} className="roomy:w-40 roomy:shrink-0" /> : <span aria-hidden="true" className="hidden roomy:block roomy:w-40 roomy:shrink-0" />}
      </div>
    </div>
  </li>
}

export default function InventoryCheckTasksList({ board, t, canWork, busy, onPickup, onApprove, onRelease, onRecount, onDetails, deviceCounts, counts, onCountOpen, onCountApprove, onCountRecount, states = '', branchName, countBranch, openId }: {
  /** The task or count whose details are open. */
  openId?: string
  /** The chosen list states, a comma list ('' is All). */
  states?: string
  /** Given when several branches are shown: the name of each row's branch. */
  branchName?: (branchId: number) => string | undefined
  /** The same for a count made outside a task, which may be of a branch that is no longer active. */
  countBranch?: (count: InventoryCheckSession) => string | undefined
  board: InventoryCheckTasksAnswer
  /** How many typed, unsubmitted counts this device holds for a task. */
  deviceCounts?: (task: InventoryCheckTask) => number
  t: Translator
  canWork: boolean
  busy: boolean
  onPickup: (task: InventoryCheckTask) => void
  onApprove: (task: InventoryCheckTask) => void
  /** Hand back: the same as the sheet's button. */
  onRelease: (task: InventoryCheckTask) => void
  /** Hand a sent count back for a recount. */
  onRecount: (task: InventoryCheckTask) => void
  /** A press anywhere on the row, or on "...": the task's sheet. */
  onDetails: (task: InventoryCheckTask) => void
  /** The counts made outside a task, listed with the tasks. */
  counts?: OutsideCounts | null
  onCountOpen?: (count: InventoryCheckSession) => void
  onCountApprove?: (count: InventoryCheckSession) => void
  onCountRecount?: (count: InventoryCheckSession) => void
}) {
  const entries = listEntries(board.items, counts, states)
  if (!entries.length) {
    if (counts && !counts.settled) return <p role="status" className="py-6 text-center text-xs text-gray-500">{label(t, 'loading', 'Loading...')}</p>
    if (states) return <p role="status" className="py-6 text-center text-xs text-gray-500">{label(t, 'no_results', 'No results found')}</p>
    return <div className="flex min-w-0 flex-col items-center gap-2 py-6 text-center text-xs text-gray-500" data-inventory-check-empty="tasks">
      <p className="break-words leading-relaxed">{label(t, 'inventory_check_tasks_empty', 'No count tasks.')}</p>
    </div>
  }
  return <ul className="min-w-0 space-y-2" aria-label={label(t, 'inventory_check_tasks', 'Tasks')} data-inventory-check-tasks>
    {entries.map(entry => {
      if (entry.kind === 'failed') return <li key="counts-failed" data-counts-failed className="min-w-0 py-1"><TasksReadError text={label(t, 'inventory_check_counts_load_failed', 'Counts not loaded. Try again.')} retry={label(t, 'retry', 'Retry')} onRetry={() => counts?.retry()} /></li>
      if (entry.kind === 'count') return <CountRow key={`count-${entry.count.id}`} open={openId === entry.count.id} count={entry.count} t={t} busy={busy} branch={countBranch?.(entry.count)} onOpen={() => onCountOpen?.(entry.count)} onApprove={() => onCountApprove?.(entry.count)} onRecount={() => onCountRecount?.(entry.count)} />
      const task = entry.task
      const name = taskName(t, task)
      const number = taskNumberText(task)
      const progress = progressOrAllText(t, task)
      const progressName = `${progress}${task.removed > 0 ? ` · ${removedText(t, task.removed)}` : ''}`
      const attention = isWaitingForApproval(task)
      const typed = task.status === 'open' && deviceCounts ? deviceCounts(task) : 0
      // Only a Worker that sends the field draws the line; today's sends nothing.
      const reopened = task.reopened
      return <li key={task.id} aria-current={openId === task.id ? 'true' : undefined} data-inventory-check-task={task.id} data-task-status={task.status} data-task-mine={task.mine ? '' : undefined} data-task-attention={attention ? '' : undefined} className={cardClass(attention)}>
        {/* The whole row opens the task's sheet (a tap anywhere). The name is a real button (on a phone it is the free space between the state and the action), so the keyboard and screen readers have a control named by the task. */}
        <div data-task-open className={`flex w-full min-w-0 cursor-pointer flex-wrap items-center gap-x-2 gap-y-0.5 max-[389px]:gap-x-1.5 py-[3px] text-left text-xs ${rowPad(attention)}`} onClick={() => onDetails(task)}>
          {number ? <span className="shrink-0 roomy:w-14"><TaskNumber task={task} /></span> : null}
          <span className="shrink-0 roomy:w-28"><TaskStateChip task={task} t={t} /></span>
          <button type="button" data-task-name title={name} aria-label={[number, name].filter(Boolean).join(' · ')} className="flex min-h-11 min-w-0 flex-1 items-center border-0 bg-transparent p-0 text-left text-inherit focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 roomy:basis-20">
            <span className="hidden min-w-0 flex-1 truncate font-semibold leading-relaxed md:block">{name}</span>
            <RowBranch name={branchName?.(task.branch_id)} />
          </button>
          <span className="shrink-0 roomy:order-last roomy:flex roomy:w-60 roomy:justify-end"><TaskRowActions task={task} t={t} busy={busy} canWork={canWork} onApprove={() => onApprove(task)} onPickup={() => onPickup(task)} onRelease={() => onRelease(task)} onRecount={() => onRecount(task)} onMore={() => onDetails(task)} /></span>
          <div className="flex min-w-0 basis-full flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] leading-relaxed text-gray-600 roomy:contents roomy:text-xs dark:text-gray-300">
            {/* Before the progress in the one-line row, so the name gives up the room and no column moves; last on the two-line row. */}
            {typed > 0 ? <span data-task-device-counts title={deviceCountsText(t, typed)} className="order-last inline-flex shrink-0 items-center gap-0.5 rounded bg-amber-100 px-1 text-amber-800 roomy:order-none dark:bg-amber-900/40 dark:text-amber-200">
              <Smartphone className="h-3 w-3" aria-hidden="true" /><span aria-hidden="true" className="tabular-nums">{typed}</span><span className="sr-only">{deviceCountsText(t, typed)}</span>
            </span> : null}
            <span className="inline-flex shrink-0 items-center gap-1 roomy:w-24" data-task-progress role="group" aria-label={progressName} title={progressName}>
              <ProgressRing figure={false} progress={{ total: task.total, done: task.done, issue: 0, unstarted: Math.max(0, task.total - task.done) }} t={t} />
              <span aria-hidden="true" className="tabular-nums">{task.done}/{task.total}</span>
              {task.removed > 0 ? <span data-task-removed aria-hidden="true" className="tabular-nums text-amber-800 dark:text-amber-200">−{task.removed}</span> : null}
            </span>
            {task.status === 'closed' && task.closed_at
              ? <span className="shrink-0 text-gray-500 roomy:w-28" data-task-closed title={`${label(t, 'shift_status_closed', 'Closed')} ${fmtDateTime24(task.closed_at)}`}><span className="roomy:hidden">{fmtDate(task.closed_at)}</span><span className="hidden roomy:inline">{wideDateTime(task.closed_at)}</span></span>
              : <span className="shrink-0 roomy:w-28" data-task-issued title={fmtDateTime24(task.issued_at)}><span className="roomy:hidden">{fmtDate(task.issued_at)}</span><span className="hidden roomy:inline">{wideDateTime(task.issued_at)}</span></span>}
            {task.picked_up_by ? <TaskPicker name={task.picked_up_by} mine={task.mine} t={t} className="roomy:w-40 roomy:shrink-0" /> : <span aria-hidden="true" className="hidden roomy:block roomy:w-40 roomy:shrink-0" />}
          </div>
        </div>
        {reopened ? <p data-task-reopened className={`cursor-pointer pb-2 text-[11px] leading-relaxed text-amber-700 dark:text-amber-300 ${rowPad(attention)}`} onClick={() => onDetails(task)}>{reopenedText(t, reopened)}</p> : null}
      </li>
    })}
    {counts?.data?.activeMore ? <li data-counts-more className="py-1 text-[11px] leading-relaxed text-gray-500 dark:text-gray-400"><Sentences text={label(t, 'inventory_check_counts_more', 'More counts are open than are listed. Choose one branch or a date.')} /></li> : null}
  </ul>
}

/** The board's one failed-read line: the sentence and a Retry icon. */
export function TasksReadError({ text, retry, onRetry }: { text: string; retry: string; onRetry: () => void }) {
  return <div role="alert" className="ui-error flex items-center justify-between gap-2">
    <span className="min-w-0 break-words"><Sentences text={text} /></span>
    <button type="button" className="inline-flex h-10 min-h-10 w-10 shrink-0 items-center justify-center rounded-full border-0 bg-transparent text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-zinc-800" aria-label={retry} title={retry} onClick={onRetry}><RefreshCw className="h-4 w-4" aria-hidden="true" /></button>
  </div>
}
