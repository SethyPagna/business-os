import { useCallback, useEffect, useState } from 'react'
import { useIsPageActive } from '../shared/pageActivity'
import { hubAnchor } from '../shared/hubNavigation.ts'
import { useApp as useAppHook } from '../../AppContext.tsx'
import { readInventoryCheckSessions, readInventoryCheckTasks, type InventoryCheckSession, type InventoryCheckTask } from '../../api/inventoryChecksTransport.ts'
import { getBranches } from '../../api/branchTransport.ts'
import { askCountOpen } from '../../utils/countOpenRequest.ts'
import { activeBranchRows } from '../../utils/branchCollapse.ts'
import { fmtDateTime24 } from '../../utils/formatters.ts'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import ExternalLink from 'lucide-react/dist/esm/icons/external-link.js'

/**
 * The counts that wait for an approval, on Review & Logs. Nothing is read until the part is opened, and nothing is decided
 * here: "Open" takes the person to the task or count on Inventory, which asks everything an approval asks.
 */
type Waiting = {
  key: string
  kind: 'task' | 'count'
  id: string
  title: string
  products: number | null
  branch: string
  /** The board is opened on it; '' for a branch no longer active, whose counts show with every branch. */
  branchId: string
  who: string
  since: string | null
  ownCount: boolean
}
type Read = { rows: Waiting[]; more: boolean; failed: boolean }

type App = {
  t: (key: string) => string | undefined
  hasPermission: (key: string) => boolean
  navigateTo: (page: string, anchor?: string) => void
}
const useApp = useAppHook as unknown as () => App

// The same number the Tasks page names at once.
const MOST_BRANCHES = 10

async function readWaiting(signal: AbortSignal): Promise<Read> {
  const rows = (await getBranches()) as Array<{ id?: unknown; name?: unknown; is_active?: unknown }>
  const all = rows.map((row) => ({ id: Number(row.id), name: String(row.name ?? '') })).filter((row) => Number.isSafeInteger(row.id) && row.id > 0)
  const branches = all.slice(0, MOST_BRANCHES)
  const nameOf = (id: number) => branches.find((row) => row.id === id)?.name || ''
  const active = new Set(activeBranchRows(rows).map((row) => Number(row.id)))
  const boardOf = (id: number) => (active.has(id) ? String(id) : '')
  // Each list answers on its own, and a list that did not answer is said: it must not read as "none waits".
  let failed = false
  const lost = <Row,>(): Row[] => { failed = true; return [] }
  const [tasks, counts] = await Promise.all([
    branches.length ? readInventoryCheckTasks(branches.map((row) => row.id).join(','), signal).then((answer) => answer.items, () => lost<InventoryCheckTask>()) : [],
    readInventoryCheckSessions({ approval: 'pending', page: 1, pageSize: 30 }, signal).then((answer) => answer, () => ({ items: lost<InventoryCheckSession>(), total: 0 })),
  ])
  return {
    failed,
    more: all.length > MOST_BRANCHES || counts.total > counts.items.length,
    rows: [
      ...tasks.filter((task) => task.status === 'open' && task.approval_state === 'waiting').map((task): Waiting => ({
        key: `task:${task.id}`, kind: 'task', id: task.id, title: [task.task_no ? `T-${task.task_no}` : '', task.title].filter(Boolean).join(' · '),
        products: task.total, branch: nameOf(task.branch_id), branchId: boardOf(task.branch_id), who: task.picked_up_by || task.issued_by || '', since: task.waiting_at ?? null, ownCount: task.approve_blocked === 'own_count',
      })),
      ...counts.items.map((count): Waiting => ({
        key: `count:${count.id}`, kind: 'count', id: count.id, title: count.title, products: count.progress?.total ?? null,
        branch: count.branch_name || nameOf(count.branch_id), branchId: boardOf(count.branch_id), who: count.creator_name || '', since: count.review?.waiting_at ?? count.updated_at, ownCount: false,
      })),
    ],
  }
}

export default function WaitingCounts() {
  const { t, hasPermission, navigateTo } = useApp()
  const tr = useCallback((key: string, fallback: string): string => {
    const value = t(key)
    return value && value !== key ? value : fallback
  }, [t])
  const may = hasPermission('inventory_check_approve')
  const isActive = useIsPageActive('review')
  const [open, setOpen] = useState(false)
  const [read, setRead] = useState<Read | null>(null)
  const [stamp, setStamp] = useState(0)

  // Read when opened, and again each time the page is come back to while open.
  useEffect(() => {
    if (!isActive || !may || !open) return
    const controller = new AbortController()
    readWaiting(controller.signal).then(
      (next) => { if (!controller.signal.aborted) setRead(next) },
      () => { if (!controller.signal.aborted) setRead({ rows: [], more: false, failed: true }) },
    )
    return () => controller.abort()
  }, [isActive, may, open, stamp])

  const show = (row: Waiting) => {
    askCountOpen({ kind: row.kind, id: row.id, branchId: row.branchId })
    navigateTo('inventory', hubAnchor('inventory', 'tasks'))
  }

  if (!may) return null
  return (
    <section className="mx-3 -mb-2 shrink-0 rounded-xl border border-amber-200 bg-amber-50/60 sm:-mb-4 sm:mx-6 dark:border-amber-900/60 dark:bg-amber-950/20" data-waiting-counts="">
      <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} className="flex min-h-10 w-full items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-left text-sm font-semibold text-slate-800 dark:text-slate-100">
        <span>
          {tr('review_counts_waiting', 'Counts waiting for approval')}
          {read && !read.failed ? <span className="tabular-nums"> ({read.rows.length}{read.more ? '+' : ''})</span> : null}
        </span>
        <ChevronDown aria-hidden="true" className={`h-4 w-4 shrink-0 ${open ? 'rotate-180' : ''}`} />
      </button>
      {!open ? null : !read ? <p className="px-3 pb-2 text-xs text-slate-500">{tr('loading', 'Loading...')}</p> : (
        <>
          {read.failed ? (
            <div role="alert" className="ui-error flex items-center gap-2 px-3 pb-2 text-xs">
              {tr('inventory_check_load_failed', 'Inventory not loaded. Try again.')}
              <button type="button" onClick={() => { setRead(null); setStamp((value) => value + 1) }} className="underline">{tr('retry', 'Retry')}</button>
            </div>
          ) : null}
          {!read.failed && !read.rows.length ? <p className="px-3 pb-2 text-xs text-slate-500 dark:text-slate-400">{tr('review_counts_none', 'No count is waiting.')}</p> : null}
          <ul className="max-h-48 divide-y divide-amber-100 overflow-y-auto dark:divide-amber-900/40">
            {read.rows.map((row) => (
              <li key={row.key} className="flex items-center justify-between gap-2 px-3 py-1.5" data-waiting-count={row.key}>
                <div className="min-w-0 flex-1">
                  <p className="break-words text-sm text-slate-800 dark:text-slate-100">{row.title}</p>
                  <p className="break-words text-xs text-slate-500 dark:text-slate-400">
                    {[
                      row.products == null ? '' : tr('review_count_products', '{n} products').replace('{n}', String(row.products)),
                      row.branch,
                      row.who,
                      row.since ? tr('review_count_since', 'Waiting since {date}').replace('{date}', () => fmtDateTime24(row.since!)) : '',
                    ].filter(Boolean).join(' · ')}
                    {row.ownCount ? ` · ${tr('inventory_check_task_own_count', 'You counted this. Another person approves.')}` : ''}
                  </p>
                </div>
                <button type="button" onClick={() => show(row)} className="btn-secondary inline-flex h-9 shrink-0 items-center gap-1 rounded-lg px-3 py-0 text-xs">
                  <ExternalLink aria-hidden="true" className="h-3.5 w-3.5" />{tr('open', 'Open')}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}
