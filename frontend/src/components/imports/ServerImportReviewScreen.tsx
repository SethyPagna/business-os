import Sentences from '../shared/Sentences.tsx'
import { useEffect, useMemo, useRef, useState } from 'react'
import Loader2 from 'lucide-react/dist/esm/icons/loader-2.js'
import Search from 'lucide-react/dist/esm/icons/search.js'
import AlertTriangle from 'lucide-react/dist/esm/icons/alert-triangle.js'
import AppSelect from '../shared/AppSelect'
import PaginationControls, { TopPager } from '../shared/PaginationControls'
import { approveImportJob, getImportJob, getImportJobReview } from '../../api/importJobsTransport'
import { beginSingleAction, finishSingleAction } from '../../utils/actionGuards'
import { importPollDelayMs } from '../../utils/importPoll'
import { visibleTimeout } from '../../utils/visibilityPolling.ts'
import { importRowDetailText, type ImportReviewWarning } from './importRowText.ts'
import ImportStockPlan, { useImportPlan } from './ImportStockPlan.tsx'
import { importApprovalAnswers, importApprovalErrorText, importPlanNeedsALook, isImportReadAgain } from './importPlan.ts'

type TranslateFn = (key: string) => string | undefined
type NotifyFn = (message: string, tone?: string) => void

type ReviewRow = {
  code?: string | null
  // The values a coded row's sentence names (importRowText.ts restates it from the pack by `code` + `params`).
  params?: Record<string, unknown> | null
  rowNumber: number
  action: string
  identifier?: string | null
  message?: string | null
  warnings?: ImportReviewWarning[]
  data?: Record<string, unknown>
}

type ReviewPayload = {
  rows?: ReviewRow[]
  page?: number
  pageSize?: number
  total?: number
  counts?: Record<string, number>
}

const PAGE_SIZE = 50

function unwrapJob(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const nested = record.job
  return nested && typeof nested === 'object' ? nested as Record<string, unknown> : record
}

export default function ServerImportReviewScreen({ jobId, label, source, t, notify, onApproved, onReviewLater, autoApprove = false, rowCount = 0, confirmStockActions = false }: {
  jobId: string | number
  label: string
  source: 'sales_modal' | 'inventory_modal' | 'stock_action_modal'
  t: TranslateFn
  notify: NotifyFn
  onApproved: () => void | Promise<void>
  onReviewLater: () => void | Promise<void>
  // Direct-apply: once analysis reaches awaiting_review, approve automatically
  // instead of showing the review table -- the operator already reviewed on the
  // upload screen. Inventory/sales approve never conflict-blocks server-side, so
  // this just applies; on any unexpected approve error we fall back to the
  // manual table so the operator isn't stuck.
  autoApprove?: boolean
  // Rows being imported (known from the caller before the server round-trip):
  // shown in the direct-apply progress as "Importing N rows…" until the server's
  // create/update breakdown lands.
  rowCount?: number
  // Stock-action jobs: approve carries the explicit confirm_stock_actions
  // flag (the server 409s a conflicted stock plan without it). The operator
  // reviewed the rows client-side before upload; any conflict a row carried
  // is recorded per-row and lands in the finished job's report.
  confirmStockActions?: boolean
}) {
  const tr = (key: string, fallback: string): string => {
    const value = t(key)
    return value && value !== key ? value : fallback
  }
  const [status, setStatus] = useState('queued')
  const [jobError, setJobError] = useState('')
  const [rows, setRows] = useState<ReviewRow[]>([])
  const [total, setTotal] = useState(0)
  const [counts, setCounts] = useState<Record<string, number>>({})
  const [page, setPage] = useState(1)
  const [filter, setFilter] = useState('all')
  const [sort, setSort] = useState('row_asc')
  const [queryDraft, setQueryDraft] = useState('')
  const [query, setQuery] = useState('')
  const [loadingRows, setLoadingRows] = useState(false)
  const [approving, setApproving] = useState(false)
  const approvingRef = useRef(false)
  // Direct-apply: fell back to the manual review after an unexpected approve
  // error; autoAttemptedRef makes the auto-approve fire once.
  const [autoFellBack, setAutoFellBack] = useState(false)
  const autoAttemptedRef = useRef(false)
  // What the import is about to change; a refused approval reads it again, for the shop goes on selling meanwhile.
  const [planRevision, setPlanRevision] = useState(0)
  // Counts the times the server read the file once more (import_read_again): the status is followed again.
  const [readAgain, setReadAgain] = useState(0)
  const { plan, ready: planReady, error: planError } = useImportPlan(jobId, status === 'awaiting_review', planRevision)
  const [zeroConfirmed, setZeroConfirmed] = useState('')
  const zeroOpen = Boolean(plan?.zero.count && zeroConfirmed !== plan.zero.key)

  useEffect(() => {
    const timeout = window.setTimeout(() => {
      setQuery(queryDraft.trim())
      setPage(1)
    }, 300)
    return () => window.clearTimeout(timeout)
  }, [queryDraft])

  useEffect(() => {
    let cancelled = false
    // The next status read waits for the tab to be visible (F2).
    let cancelNextPoll: (() => void) | null = null
    let attempt = 0
    const poll = async () => {
      try {
        const raw = await getImportJob(jobId)
        if (cancelled) return
        const job = unwrapJob(raw)
        const nextStatus = String(job?.status || 'queued').toLowerCase()
        setStatus(nextStatus)
        setJobError(String(job?.error_message || ''))
        if (!['awaiting_review', 'failed', 'cancelled', 'completed', 'completed_with_errors'].includes(nextStatus)) {
          cancelNextPoll = visibleTimeout(() => { void poll() }, importPollDelayMs(attempt++))
        }
      } catch (error) {
        if (cancelled) return
        setJobError(error instanceof Error ? error.message : tr('import_status_failed', 'Could not read import status.'))
        cancelNextPoll = visibleTimeout(() => { void poll() }, importPollDelayMs(attempt++))
      }
    }
    void poll()
    return () => {
      cancelled = true
      cancelNextPoll?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId, readAgain])

  useEffect(() => {
    // Skip the paged review fetch in the clean direct-apply case -- the screen
    // auto-approves and closes without ever showing the table, so pulling a
    // 50-row page here would be a wasted round-trip.
    if (status !== 'awaiting_review' || (autoApprove && !autoFellBack)) return
    let cancelled = false
    setLoadingRows(true)
    getImportJobReview(jobId, { page, pageSize: PAGE_SIZE, type: filter, query: query || undefined, sort })
      .then((raw) => {
        if (cancelled) return
        const payload = (raw || {}) as ReviewPayload
        setRows(Array.isArray(payload.rows) ? payload.rows : [])
        setTotal(Math.max(0, Number(payload.total) || 0))
        setCounts(payload.counts && typeof payload.counts === 'object' ? payload.counts : {})
      })
      .catch((error) => {
        if (!cancelled) setJobError(error instanceof Error ? error.message : tr('import_review_failed', 'Could not load import review.'))
      })
      .finally(() => { if (!cancelled) setLoadingRows(false) })
    return () => { cancelled = true }
  }, [filter, jobId, page, query, sort, status, autoApprove, autoFellBack])

  const summary = useMemo(() => ['create', 'update', 'skip', 'error']
    .filter((key) => Number(counts[key] || 0) > 0)
    .map((key) => `${key}: ${Number(counts[key] || 0)}`)
    .join(' · '), [counts])

  const confirm = async ({ auto = false, writeAgain = false }: { auto?: boolean; writeAgain?: boolean } = {}) => {
    if (!beginSingleAction(approvingRef)) return
    setApproving(true)
    try {
      await approveImportJob(jobId, { source, ...(confirmStockActions ? { confirmStockActions: true } : {}), ...importApprovalAnswers(plan, zeroConfirmed), writeAgain })
      if (!auto) notify(tr('import_approved_now', 'Confirmed — the import is applying now.'), 'success')
      await onApproved()
    } catch (error) {
      setPlanRevision((current) => current + 1)
      if (isImportReadAgain(error)) {
        autoAttemptedRef.current = false
        setStatus('queued')
        setReadAgain((current) => current + 1)
        notify(importApprovalErrorText(error, tr), 'info')
        return
      }
      // Direct-apply hit an unexpected error: drop to the manual review so the
      // operator can see it and retry, rather than a dead-ended spinner.
      if (auto) setAutoFellBack(true)
      notify(importApprovalErrorText(error, tr), 'error')
    } finally {
      finishSingleAction(approvingRef)
      setApproving(false)
    }
  }

  // Direct-apply mode: approve automatically once analysis reaches
  // awaiting_review, unless the plan has something to look at. Fires once;
  // disabled after a fallback.
  const needsALook = importPlanNeedsALook(plan)
  useEffect(() => {
    if (!autoApprove || autoFellBack) return
    if (status !== 'awaiting_review' || !planReady || needsALook) return
    if (approvingRef.current || autoAttemptedRef.current) return
    autoAttemptedRef.current = true
    void confirm({ auto: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, autoApprove, autoFellBack, planReady, needsALook])

  const step = plan && needsALook ? <ImportStockPlan plan={plan} t={t} disabled={approving} onWriteAgain={() => void confirm({ writeAgain: true })} zeroConfirmed={!zeroOpen} onZeroConfirmed={(yes) => setZeroConfirmed(yes ? plan.zero.key : '')} /> : null
  if (step && autoApprove && !autoFellBack) {
    return (
      <div className="space-y-4">
        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{tr('import_review_title', 'Review before importing')} — {label}</h3>
        {step}
        <div className="flex flex-wrap justify-end gap-2 border-t border-slate-100 pt-3 dark:border-slate-800">
          <button type="button" className="btn-secondary" disabled={approving} onClick={() => void onReviewLater()}>{tr('review_later', 'Review later')}</button>
          <button type="button" className="btn-primary" disabled={approving || zeroOpen} onClick={() => void confirm()}>{approving ? tr('approving', 'Approving...') : tr('confirm_import', 'Confirm & import')}</button>
        </div>
      </div>
    )
  }

  // Direct-apply mode (no second review): one progress state while the server
  // analyzes and we auto-approve; the modal closes on onApproved and the apply
  // runs in the background tracker. Skipped once autoFellBack flips true.
  if (autoApprove && !autoFellBack) {
    const terminal = ['failed', 'cancelled', 'completed', 'completed_with_errors'].includes(status)
    // Server create/update breakdown once analysis lands, else the known row
    // count -- so the progress reads "Importing N rows…" rather than a bare spinner.
    const progressDetail = summary
      || (rowCount > 0 ? `${rowCount.toLocaleString()} ${tr('rows', 'rows')}` : '')
    return (
      <div className="space-y-4 py-8 text-center">
        {!terminal ? <Loader2 className="mx-auto h-6 w-6 animate-spin text-blue-500" /> : <AlertTriangle className="mx-auto h-6 w-6 text-amber-500" />}
        <p className="text-sm font-semibold text-slate-800 dark:text-slate-100">
          {terminal ? tr('import_analysis_stopped', 'Import analysis stopped') : tr('import_applying_now', 'Importing…')}
        </p>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {jobError || (terminal ? status : (progressDetail || tr('import_applying_hint', 'Applying your reviewed import. This closes when it starts.')))}
        </p>
        {planError ? <div role="alert" className="ui-error-field"><Sentences text={planError} /> <button type="button" className="btn-secondary text-sm" onClick={() => setPlanRevision((current) => current + 1)}>{tr('try_again', 'Try again')}</button></div> : null}
        <button type="button" className="btn-secondary text-sm" onClick={() => void onReviewLater()}>
          {tr('continue_in_background', 'Continue in background')}
        </button>
      </div>
    )
  }

  if (status !== 'awaiting_review') {
    const terminal = ['failed', 'cancelled', 'completed', 'completed_with_errors'].includes(status)
    return (
      <div className="space-y-4 py-8 text-center">
        {!terminal ? <Loader2 className="mx-auto h-6 w-6 animate-spin text-blue-500" /> : <AlertTriangle className="mx-auto h-6 w-6 text-amber-500" />}
        <p className="text-sm font-semibold text-slate-800 dark:text-slate-100">
          {terminal ? tr('import_analysis_stopped', 'Import analysis stopped') : tr('import_analyzing', 'Analyzing on the server…')}
        </p>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {jobError || (terminal ? status : tr('import_analyzing_hint', 'Screen 2 will open here as soon as the persisted review is ready.'))}
        </p>
        <button type="button" className="btn-secondary text-sm" onClick={() => void onReviewLater()}>
          {tr('continue_in_background', 'Continue in background')}
        </button>
      </div>
    )
  }

  const pager = (
    <PaginationControls compact rangeAsPageSize page={page} pageSize={PAGE_SIZE} totalItems={total} label={tr('records', 'records')} t={t} onPageChange={setPage} />
  )
  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{tr('import_review_title', 'Review before importing')} — {label}</h3>
        <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{summary || tr('import_review_no_actions', 'No actionable rows were found.')}</p>
      </div>
      {step}
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
        <label className="relative block">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input type="search" value={queryDraft} onChange={(event) => setQueryDraft(event.target.value)} placeholder={tr('search_rows', 'Search rows')} className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-8 pr-3 text-sm dark:border-slate-700 dark:bg-slate-900" />
        </label>
        <AppSelect value={filter} onChange={(value) => { setFilter(value); setPage(1) }} ariaLabel={tr('filter_rows', 'Filter rows')} buttonClassName="w-full px-2.5 py-2 text-sm" options={[
          { value: 'all', label: tr('all', 'All') }, { value: 'create', label: tr('create', 'Create') }, { value: 'update', label: tr('update', 'Update') }, { value: 'skip', label: tr('skip', 'Skip') }, { value: 'error', label: tr('errors', 'Errors') },
        ]} />
        <AppSelect value={sort} onChange={(value) => { setSort(value); setPage(1) }} ariaLabel={tr('sort_rows', 'Sort rows')} buttonClassName="w-full px-2.5 py-2 text-sm" options={[
          { value: 'row_asc', label: tr('first_to_last', 'First–last') }, { value: 'row_desc', label: tr('last_to_first', 'Last–first') }, { value: 'name_asc', label: tr('sort_name_az', 'Name A–Z') }, { value: 'name_desc', label: tr('sort_name_za', 'Name Z–A') },
        ]} />
      </div>
      <div className="flex justify-center"><TopPager>{pager}</TopPager></div>
      <div className="max-h-[28rem] overflow-auto rounded-xl border border-slate-200 dark:border-slate-700">
        {loadingRows ? <div className="flex justify-center p-8"><Loader2 className="h-5 w-5 animate-spin" /></div> : rows.length ? (
          <table className="w-full min-w-[38rem] text-left text-xs">
            <thead className="sticky top-0 bg-slate-50 dark:bg-slate-800"><tr><th className="px-3 py-2">#</th><th className="px-3 py-2">{tr('item', 'Item')}</th><th className="px-3 py-2">{tr('action', 'Action')}</th><th className="px-3 py-2">{tr('details', 'Details')}</th></tr></thead>
            <tbody>{rows.map((row) => <tr key={row.rowNumber} className="border-t border-slate-100 dark:border-slate-800"><td className="px-3 py-2">{row.rowNumber}</td><td className="px-3 py-2 font-medium">{row.identifier || String(row.data?.name || '—')}</td><td className="px-3 py-2">{row.action}</td><td className="max-w-md px-3 py-2 text-slate-500 dark:text-slate-400">{importRowDetailText(row, tr)}</td></tr>)}</tbody>
          </table>
        ) : <div className="p-8 text-center text-sm text-slate-500">{tr('no_matching_rows', 'No matching rows.')}</div>}
      </div>
      <div className="flex justify-center">{pager}</div>
      {jobError ? <p role="alert" className="ui-error-field"><Sentences text={jobError} /></p> : null}
      <div className="flex justify-end gap-2 border-t border-slate-100 pt-3 dark:border-slate-800">
        <button type="button" className="btn-secondary" disabled={approving} onClick={() => void onReviewLater()}>{tr('review_later', 'Review later')}</button>
        <button type="button" className="btn-primary" disabled={approving || loadingRows || zeroOpen} onClick={() => void confirm()}>{approving ? tr('approving', 'Approving…') : tr('confirm_import', 'Confirm & import')}</button>
      </div>
    </div>
  )
}
