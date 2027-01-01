import Check from 'lucide-react/dist/esm/icons/check.js'
import Eye from 'lucide-react/dist/esm/icons/eye.js'
import History from 'lucide-react/dist/esm/icons/history.js'
import Undo2 from 'lucide-react/dist/esm/icons/undo-2.js'
import type { ReactNode } from 'react'
import type { InventoryCheckSession } from '../../api/inventoryChecksTransport.ts'
import { fmtDateTime24 } from '../../utils/formatters.ts'
import Fold from '../shared/kit/Fold.tsx'
import Modal from '../shared/Modal.tsx'
import { countApprovable, countRecountable, TaskStateChip } from './InventoryCheckTasksList.tsx'
import { countWaiting } from './useInventoryCheckOutsideCounts.ts'
import { ApprovalChip, approvalChipStatus } from './InventoryCheckSessionsList.tsx'

type Translator = (key: string) => string | null | undefined
const label = (t: Translator, key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }

/** The sheet of one count made outside a task: its facts, then Approve, Details (the count itself), Hand back and History. */
export default function InventoryCheckCountDetailsSheet({ count, t, compact, busy, onClose, onOpen, onApprove, onRecount, onHistory }: {
  count: InventoryCheckSession
  t: Translator
  compact: boolean
  busy: boolean
  onClose: () => void
  onOpen: () => void
  onApprove: () => void
  onRecount: () => void
  onHistory: () => void
}) {
  const waiting = countWaiting(count)
  const progress = count.progress
  const rows = [
    { id: 'branch', label: label(t, 'branch', 'Branch'), value: count.branch_name ?? '' },
    { id: 'by', label: label(t, 'inventory_check_created_by', 'Created by'), value: count.creator_name ? `@${count.creator_name}` : '' },
    { id: 'started', label: label(t, 'inventory_check_started', 'Started'), value: fmtDateTime24(count.started_at) },
    { id: 'checked', label: label(t, 'inventory_check_progress', 'Checked'), value: progress ? `${Math.min(progress.total, progress.done + progress.issue)}/${progress.total}` : '' },
    { id: 'differs', label: label(t, 'inventory_check_issue', 'Differs'), value: progress && progress.issue > 0 ? String(progress.issue) : '' },
    { id: 'approved', label: label(t, 'inventory_check_approval_approved', 'Approved'), value: count.review?.state === 'approved' ? [count.review.approved_by_name ? `@${count.review.approved_by_name}` : '', count.review.approved_at ? fmtDateTime24(count.review.approved_at) : ''].filter(Boolean).join(' · ') : '' },
    { id: 'closed', label: label(t, 'shift_status_closed', 'Closed'), value: count.closed_at ? fmtDateTime24(count.closed_at) : '' },
  ].filter(row => row.value)
  const button = (action: string, text: string, icon: ReactNode, press: () => void, primary = false) =>
    <button type="button" data-task-action={action} disabled={busy} className={`${primary ? 'btn-primary' : 'btn-secondary'} inline-flex min-h-11 min-w-0 items-center justify-center gap-1.5 px-2 text-xs`} onClick={press}>{icon}<span className="min-w-0 break-words">{text}</span></button>
  const icon = 'h-4 w-4 shrink-0'
  const body = <div data-count-details={count.id} className="flex min-w-0 flex-col gap-3 text-xs">
    <dl className="grid min-w-0 grid-cols-[auto_1fr] gap-x-3 gap-y-1">
      {rows.map(row => <div key={row.id} data-count-detail-row={row.id} className="contents"><dt className="text-gray-500 dark:text-gray-400">{row.label}</dt><dd className="min-w-0 break-words leading-relaxed">{row.value}</dd></div>)}
    </dl>
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" data-task-sheet-actions>
      {countApprovable(count) ? button('approve', label(t, 'inventory_check_task_approve', 'Approve'), <Check className={icon} aria-hidden="true" />, onApprove, true) : null}
      {button('details', label(t, 'details', 'Details'), <Eye className={icon} aria-hidden="true" />, onOpen)}
      {countRecountable(count) ? button('recount', label(t, 'inventory_check_task_release', 'Hand back'), <Undo2 className={icon} aria-hidden="true" />, onRecount) : null}
      {button('history',label(t, 'history', 'History'), <History className={icon} aria-hidden="true" />, onHistory)}
    </div>
  </div>
  const title = `${label(t, 'inventory_check_count', 'Count')} · ${fmtDateTime24(count.started_at)}`
  const chip = <span className="inline-flex flex-wrap items-center gap-1"><TaskStateChip task={waiting ? { status: 'open', approval_state: 'waiting' } : { status: count.status, approval_state: null }} t={t} />{!waiting && count.approval ? <ApprovalChip status={approvalChipStatus(count.approval)} t={t} /> : null}</span>
  return compact
    ? <Fold open onClose={onClose} title={title} actions={chip}>{body}</Fold>
    : <Modal title={title} headerExtra={chip} onClose={onClose} size="sm" keyboard beside unsavedChanges="read-only">{body}</Modal>
}
