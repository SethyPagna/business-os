import { useCallback, useEffect, useRef, useState } from 'react'
import ConfirmDialog from '../shared/ConfirmDialog'
import { useIsPageActive } from '../shared/pageActivity'
import { hubAnchor } from '../shared/hubNavigation.ts'
import { useApp as useAppHook } from '../../AppContext.tsx'
import {
  approveInventoryCheckCount, approveInventoryCheckTask, captureInventoryCheckWriteScope, readInventoryCheckSessions, readInventoryCheckTasks,
  type InventoryCheckSession, type InventoryCheckTask,
} from '../../api/inventoryChecksTransport.ts'
import { getBranches } from '../../api/branchTransport.ts'
import { REFUSAL_MESSAGES } from '../inventory/inventoryCheckRefusals.ts'
import { createClientRequestId } from '../../api/requestIds.ts'
import { fmtDateTime24 } from '../../utils/formatters.ts'
import CheckCircle2 from 'lucide-react/dist/esm/icons/check-circle-2.js'
import ExternalLink from 'lucide-react/dist/esm/icons/external-link.js'

/**
 * The counts that wait for an approval, on Review & Logs. Read from the two lists the count pages read and approved by their
 * own routes, so nothing is copied and the second of two answers changes nothing. A count with a stock approval is decided on
 * its own page, so only "Open" is offered for it.
 */
type Waiting = {
  key: string
  kind: 'task' | 'count'
  id: string
  title: string
  branch: string
  since: string | null
  approve: boolean
  ownCount: boolean
  revision: number
}

type App = {
  t: (key: string) => string | undefined
  notify: (message: unknown, type?: string) => void
  hasPermission: (key: string) => boolean
  navigateTo: (page: string, anchor?: string) => void
}
const useApp = useAppHook as unknown as () => App

// The same number the Tasks page names at once.
const MOST_BRANCHES = 10

async function readWaiting(signal: AbortSignal): Promise<Waiting[]> {
  const branches = ((await getBranches()) as Array<{ id?: unknown; name?: unknown }>)
    .map((row) => ({ id: Number(row.id), name: String(row.name ?? '') })).filter((row) => Number.isSafeInteger(row.id) && row.id > 0).slice(0, MOST_BRANCHES)
  const nameOf = (id: number) => branches.find((row) => row.id === id)?.name || ''
  // Each list answers on its own: a viewer refused one of them still gets the other.
  const [tasks, counts] = await Promise.all([
    branches.length ? readInventoryCheckTasks(branches.map((row) => row.id).join(','), signal).then((answer) => answer.items, () => [] as InventoryCheckTask[]) : [],
    readInventoryCheckSessions({ approval: 'pending', page: 1, pageSize: 30 }, signal).then((answer) => answer.items, () => [] as InventoryCheckSession[]),
  ])
  return [
    ...tasks.filter((task) => task.status === 'open' && task.approval_state === 'waiting').map((task): Waiting => ({
      key: `task:${task.id}`, kind: 'task', id: task.id, title: [task.task_no ? `T-${task.task_no}` : '', task.title].filter(Boolean).join(' · '),
      branch: nameOf(task.branch_id), since: task.waiting_at ?? null, approve: task.can_approve === true, ownCount: task.approve_blocked === 'own_count', revision: task.revision,
    })),
    ...counts.map((count): Waiting => ({
      key: `count:${count.id}`, kind: 'count', id: count.id, title: count.title, branch: count.branch_name || nameOf(count.branch_id), since: count.review?.waiting_at ?? count.updated_at,
      approve: !count.approval && count.review?.can_approve === true, ownCount: false, revision: count.revision,
    })),
  ]
}

export default function WaitingCounts() {
  const { t, notify, hasPermission, navigateTo } = useApp()
  const tr = useCallback((key: string, fallback: string): string => {
    const value = t(key)
    return value && value !== key ? value : fallback
  }, [t])
  const may = hasPermission('inventory_check_approve')
  const isActive = useIsPageActive('review')
  const [rows, setRows] = useState<Waiting[]>([])
  const [asking, setAsking] = useState<Waiting | null>(null)
  const [busy, setBusy] = useState(false)
  const [stamp, setStamp] = useState(0)
  const requestRef = useRef<Record<string, string>>({})

  useEffect(() => {
    if (!isActive || !may) return
    const controller = new AbortController()
    readWaiting(controller.signal).then((next) => { if (!controller.signal.aborted) setRows(next) }, () => {})
    return () => controller.abort()
  }, [isActive, may, stamp])

  const approve = async (row: Waiting) => {
    setBusy(true)
    // One key per row until it is answered, so a retry after a lost reply is the same approval.
    const requestId = requestRef.current[row.key] ||= createClientRequestId('inventory_check')
    try {
      const scope = captureInventoryCheckWriteScope({ branchId: '', sessionId: '', epoch: 0 }, () => true)
      if (row.kind === 'task') await approveInventoryCheckTask(scope, row.id, requestId, row.since)
      else await approveInventoryCheckCount(scope, row.id, requestId, row.revision)
      delete requestRef.current[row.key]
      notify(row.kind === 'task' ? tr('inventory_check_task_approved', 'Task approved') : tr('inventory_check_count_approved', 'Count approved'), 'success')
    } catch (error) {
      const { code, status } = (error ?? {}) as { code?: string; status?: number }
      // A refusal is final for this key; without an answer the key stays for the retry.
      if (status && status < 500) delete requestRef.current[row.key]
      const known = code ? REFUSAL_MESSAGES[code] : undefined
      notify(known ? tr(known.key, known.fallback) : error instanceof Error ? error.message : String(error || ''), 'error')
    } finally {
      setBusy(false)
      setAsking(null)
      setStamp((value) => value + 1)
    }
  }

  if (!may || !rows.length) return null
  return (
    <section className="mx-3 -mb-2 shrink-0 rounded-xl sm:-mb-4 border border-amber-200 bg-amber-50/60 sm:mx-6 dark:border-amber-900/60 dark:bg-amber-950/20" data-waiting-counts="">
      <h2 className="px-3 pt-2 text-sm font-semibold text-slate-800 dark:text-slate-100">{tr('review_counts_waiting', 'Counts waiting for approval')} <span className="tabular-nums">({rows.length})</span></h2>
      <ul className="max-h-48 divide-y divide-amber-100 overflow-y-auto dark:divide-amber-900/40">
        {rows.map((row) => (
          <li key={row.key} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-1.5" data-waiting-count={row.key}>
            <div className="min-w-0 flex-1 basis-56">
              <p className="break-words text-sm text-slate-800 dark:text-slate-100">{row.title}</p>
              <p className="break-words text-xs text-slate-500 dark:text-slate-400">
                {[row.branch, row.since ? tr('review_count_since', 'Waiting since {date}').replace('{date}', () => fmtDateTime24(row.since!)) : ''].filter(Boolean).join(' · ')}
                {row.ownCount ? ` · ${tr('inventory_check_task_own_count', 'You counted this. Another person approves.')}` : ''}
              </p>
            </div>
            <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1">
              {row.approve ? (
                <button type="button" disabled={busy} onClick={() => setAsking(row)} className="inline-flex items-center gap-1 rounded-full bg-green-50 px-2.5 py-1 text-xs font-medium text-green-700 hover:bg-green-100 disabled:opacity-50 dark:bg-green-950/40 dark:text-green-300">
                  <CheckCircle2 className="h-3.5 w-3.5" />{tr('approve', 'Approve')}
                </button>
              ) : null}
              <button type="button" onClick={() => navigateTo('inventory', hubAnchor('inventory', 'tasks'))} className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-200">
                <ExternalLink className="h-3.5 w-3.5" />{tr('view_details', 'View Details')}
              </button>
            </div>
          </li>
        ))}
      </ul>
      {asking ? (
        <ConfirmDialog
          t={t}
          title={asking.kind === 'task' ? tr('inventory_check_task_approve_review_title', 'Approve this task?') : tr('inventory_check_count_approve_review_title', 'Approve this count?')}
          message={asking.title}
          items={[{ label: tr('branch', 'Branch'), value: asking.branch || '--' }]}
          confirmLabel={tr('approve', 'Approve')}
          working={busy}
          onConfirm={() => { void approve(asking) }}
          onClose={() => setAsking(null)}
        >
          <p className="text-xs leading-relaxed text-gray-600 dark:text-gray-300">{asking.kind === 'task' ? tr('inventory_check_task_approve_note', 'Approving closes the task. Stock does not change.') : tr('inventory_check_count_approve_note', 'Approving does not change stock.')}</p>
        </ConfirmDialog>
      ) : null}
    </section>
  )
}
