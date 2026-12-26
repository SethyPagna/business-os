import Sentences from '../../shared/Sentences.tsx'
import { useEffect, useMemo, useState } from 'react'
import Download from 'lucide-react/dist/esm/icons/download.js'
import Printer from 'lucide-react/dist/esm/icons/printer.js'
import Clock3 from 'lucide-react/dist/esm/icons/clock-3.js'
import {
  fetchShiftHistory,
  listShifts,
  SHIFT_SEARCH_DEBOUNCE_MS,
  SHIFT_SEARCH_MAX_LENGTH,
  type ShiftHistoryResult,
  type ShiftListResult,
} from '../../../api/shiftTransport.ts'
import { useApp } from '../../../AppContext.tsx'
import { fmtDateOnly, fmtDateTime24 } from '../../../utils/formatters.ts'
import type { PermissionUser } from '../../../utils/permissions.ts'
import { useDebouncedValue } from '../../../utils/useDebouncedValue.ts'
import PaginationControls, { DEFAULT_PAGE_SIZE } from '../../shared/PaginationControls.tsx'
import SuggestionTextInput from '../../shared/SuggestionTextInput.tsx'
import { SHIFT_STATE_CHANGED_EVENT } from '../../pos/ShiftGate.tsx'
import { downloadCSV } from '../../../utils/csv.ts'
import { openPrintExport } from '../../../utils/exportOptions.ts'
import ShiftHistoryPanel from '../../shifts/ShiftHistoryPanel.tsx'
import ShiftSummary from '../../shifts/ShiftSummary.tsx'
import ShiftHeaderRow from '../../shifts/ShiftHeaderRow.tsx'
import { lateCloseReview, shiftCloseDriftRows, shiftComparisonRowNotCounted, shiftComparisonRows, shiftFigureRows, shiftExportRows, shiftFiguresForViewer, shiftFiguresOf, shiftHasUsd, shiftMoneyColumns, shiftRegisteredRows, shiftRowNotCounted, type ShiftExportRow } from '../../shifts/shiftReportModel.ts'
import { Button, EmptyState, Skeleton } from '../../shared/kit'
import ReportExportMenu from './ReportExportMenu.tsx'
import ReportFrame, { useReportData } from './ReportFrame.tsx'
import { reportFileName, reportQueryParams } from './reportModel.ts'
import { exportMenuItems, type ReportViewProps } from './reportTypes.ts'

export default function ShiftReport(p: ReportViewProps) {
  const { filters, tr, view } = p
  const { user } = useApp() as { user: PermissionUser & { id?: number | string } }
  const branchId = filters.branchId ? Number(filters.branchId) : undefined
  // The authorized list works for admin-exempt reviewers too. Keep selection
  // scoped to actor/permissions/branch, and load expensive figures on demand.
  const openingRange = reportQueryParams(filters, view)
  const depsKey = JSON.stringify([branchId, filters.startDate, filters.endDate, filters.startTime, filters.endTime, user?.id, user?.username, user?.role_code, user?.permissions, user?.role_permissions])
  // Owner, 23 Sep 2026: "when entering shift, i can search the cashier, or
  // id." The picker is a search box that also lists the shifts. The search
  // runs on the SERVER (q, cashier name or shift ID) because the list is
  // paged there: filtering the loaded page would miss every older shift. A
  // new search starts again at page 1 and the pager then pages the search.
  const [search, setSearch] = useState('')
  const query = useDebouncedValue(search, SHIFT_SEARCH_DEBOUNCE_MS).trim()
  // Typed but not yet sent: the options on hand answer the previous search.
  const searchPending = search.trim() !== query
  const pageScope = JSON.stringify([depsKey, query])
  const [selection, setSelection] = useState<{ scope: string; id: number | null }>({ scope: '', id: null })
  const [paging, setPaging] = useState({ scope: '', page: 1, size: DEFAULT_PAGE_SIZE })
  const page = paging.scope === pageScope ? paging.page : 1
  const pageSize = paging.size
  const listKey = `${pageScope}:${page}:${pageSize}`
  const listing = useReportData<ShiftListResult>(() => listShifts({ branchId, openedFrom: openingRange.createdFrom, openedTo: openingRange.createdTo, from: filters.startDate, to: filters.endDate, page, pageSize, q: query }, { fresh: true }), listKey)
  const shifts = listing.data?.shifts ?? []
  // A picked shift stays the report until another pick, or until the dates,
  // branch or actor change: searching and paging only change what the picker
  // offers, so looking for the next shift never throws away the one on
  // screen. Before any pick, the newest shift in the current results shows.
  const pickedId = selection.scope === depsKey ? selection.id : null
  const selectedId = pickedId ?? shifts[0]?.id
  const state = useReportData<ShiftHistoryResult>(
    () => fetchShiftHistory(selectedId!), pickedId != null ? `${depsKey}:${pickedId}` : `${listKey}:${selectedId ?? ''}`, selectedId != null,
  )
  const receivedShift = state.data?.shift ?? null
  useEffect(() => {
    const refresh = () => { listing.reload(); state.reload() }
    window.addEventListener(SHIFT_STATE_CHANGED_EVENT, refresh)
    return () => window.removeEventListener(SHIFT_STATE_CHANGED_EVENT, refresh)
  }, [listing.reload, state.reload])
  const shift = shiftFiguresForViewer(receivedShift, user)

  // Closed late: read from the history response the report already holds (no second fetch), by the one shared reader.
  const review = useMemo(() => (shift?.closed_at ? lateCloseReview((state.data?.amendments ?? []).filter((row) => row.shift_session_id === shift.id)) : null), [shift, state.data])
  const closedLate = review != null

  const closedLateText = (found: NonNullable<typeof review>) => [found.reason, found.by, found.at ? fmtDateTime24(found.at) : ''].filter(Boolean).join(' · ')

  // Riel first; the dollar cell of a PAIR row is filled only when the shift has any dollar figure (owner A72 + Q3). Business results are dollars (canonical
  // revenue) and keep their USD cell, which is what keeps the USD column on a riel-only shift that has them.
  const rows = useMemo((): ShiftExportRow[] => {
    if (!shift) return []
    const showUsd = shiftHasUsd(shift)
    return [
      // Open, additional change used, end -- the same shared order the shift
      // screen prints, so an exported row never contradicts the app.
      ...shiftRegisteredRows(shift).map((row) => ({
        Section: tr('shift_registered_cash', 'Registered cash'),
        Line: shiftRowNotCounted(row, shift, closedLate) ? `${tr(row.key, row.fallback)} · ${tr('shift_late_not_counted', 'Not counted (closed late)')}` : tr(row.key, row.fallback),
        ...shiftMoneyColumns(row, showUsd),
      })),
      ...shiftFigureRows(shiftFiguresOf(shift)).map((row) => ({
        Section: tr('shift_report_figures', 'Business results'),
        Line: tr(row.key, row.key === 'credit_awaiting_payment' ? 'Not Paid' : row.key),
        ...(row.khr == null ? { KHR: '', USD: row.usd } : shiftMoneyColumns({ usd: row.usd, khr: row.khr }, showUsd)),
      })),
      ...shiftComparisonRows(shift).map((row) => ({
        Section: tr('shift_cash_breakdown', 'Cash breakdown'),
        Line: shiftComparisonRowNotCounted(row, shift, closedLate) ? `${tr(row.key, row.key)} · ${tr('shift_late_not_counted', 'Not counted (closed late)')}` : tr(row.key, row.key),
        ...shiftMoneyColumns(row, showUsd),
      })),
      // N4: the breakdown above is the drawer as closed; what moved since is
      // its own section -- today's value per moved line, and each sale's cash
      // movement -- so an export never presents drift as the closed figure.
      ...shiftCloseDriftRows(shift).map((row) => ({
        Section: tr('shift_changed_after_close', 'Changed after close'),
        Line: row.label ? `${row.label} · ${tr(row.labelKey, row.labelKey)}` : tr(row.labelKey, row.labelKey),
        ...shiftMoneyColumns(row, showUsd),
      })),
      // The reason, who closed it and when: one row, in the CSV and the print alike.
      ...(review ? [{
        Section: tr('shift_closed_late', 'Closed late'),
        Line: closedLateText(review),
        KHR: '',
        USD: '',
      }] : []),
    ]
  }, [shift, tr, review, closedLate])

  const exportCsv = () => {
    if (shift) downloadCSV(reportFileName(`shift-${shift.shift_code}`, filters, 'csv'), shiftExportRows(rows).rows)
  }
  const exportPrint = () => {
    if (!shift) return
    const table = shiftExportRows(rows)
    openPrintExport({
      title: `${tr('shift_report', 'Shift Report')} · ${shift.shift_code}`,
      subtitle: [fmtDateOnly(shift.business_date), shift.shift_code, shift.user_name || tr('shift_staff', 'Staff'), shift.branch_name || tr('all_branches', 'All branches')].join(' · '),
      headers: table.headers,
      rows: table.rows,
    })
  }

  return (
    <ReportFrame
      title={tr(view.labelKey, view.fallback)}
      titleControl={p.titleControl}
      hint={{ label: tr('shift_report', 'Shift Report'), text: tr('shift_report_hint', 'Registered OPEN and END cash is report-only. Business results come from sales, COGS, profit, delivery, expenses, refunds, and positive Not Paid.') }}
      secondaryLabel={tr('shift_history', 'Shift history')}
      secondaryActions={<ShiftHistoryPanel branchId={branchId} compact label={tr('shift_history', 'Shift history')} />}
      menuAction={p.canExport() ? <ReportExportMenu label={tr('export', 'Export')} items={exportMenuItems(tr, p.canExport, exportCsv, exportPrint, { csv: <Download className="h-3.5 w-3.5" />, print: <Printer className="h-3.5 w-3.5" /> }).map((item) => ({ ...item, disabled: !shift }))} /> : null}
      summary={shift ? `${shift.user_name || tr('shift_staff', 'Staff')} · ${shift.branch_name || tr('all_branches', 'All branches')}` : ''}
      error={listing.error || state.error}
      onRetry={() => { listing.reload(); state.reload() }}
      retryLabel={tr('retry', 'Retry')}
    >
      {/* The picker sits at the top of the report body, not on the secondary
          rail: the rail scrolls sideways (overflow-x: auto), which also clips
          vertically, so the list a search box drops would be cut off there.
          Here it floats over the report below it. It is never disabled while
          a page loads -- that would drop the keyboard mid-word. */}
      <p className="text-xs text-gray-500 dark:text-gray-400"><Sentences text={tr('shift_opening_time_filter', 'Opening time; each selected shift is reported in full.')} /></p>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <SuggestionTextInput
          id="shift-report-search"
          className="min-w-[12rem] flex-1"
          value={search}
          // Picking a row chooses the shift and leaves the search as typed,
          // so the next pick is still one tap away in the same results.
          onChange={(text, option) => {
            if (option) setSelection({ scope: depsKey, id: Number(option.payload) })
            else setSearch(text.slice(0, SHIFT_SEARCH_MAX_LENGTH))
          }}
          options={searchPending ? [] : shifts.map((row) => ({
            key: String(row.id),
            value: `${fmtDateOnly(row.business_date)} · ${row.user_name || tr('shift_staff', 'Staff')}`,
            meta: row.shift_code,
            // The one header row (date · ID · cashier · branch). The list rows do not say who closed
            // late, so the tag shows on the shift whose history this report holds.
            node: (
              <ShiftHeaderRow shift={row} inline>
                {row.id === shift?.id && closedLate ? <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800 dark:bg-amber-900/40 dark:text-amber-200">{tr('shift_closed_late', 'Closed late')}</span> : null}
              </ShiftHeaderRow>
            ),
            selected: row.id === selectedId,
            payload: row.id,
          }))}
          // The server already matched the search; every row of the page shows.
          filter="none"
          limit={0}
          loading={listing.loading || searchPending}
          loadingLabel={tr('searching', 'Searching...')}
          emptyHint={!listing.data ? undefined : query ? tr('shift_search_no_match', 'No shifts match the search.') : tr('shift_history_empty', 'No shifts recorded.')}
          ariaLabel={tr('shift_search_placeholder', 'Search cashier or ID')}
          placeholder={tr('shift_search_placeholder', 'Search cashier or ID')}
        />
        {!listing.loading && listing.data ? <PaginationControls compact page={listing.data.page ?? page} pageSize={pageSize}
          totalItems={listing.data.total ?? shifts.length} t={(key) => tr(key, key)}
          onPageChange={(next) => setPaging({ scope: pageScope, page: next, size: pageSize })}
          onPageSizeChange={(size) => setPaging({ scope: pageScope, page: 1, size })} /> : null}
      </div>
      {(pickedId == null && listing.loading) || (state.loading && !state.data) ? <Skeleton rows={6} variant="text" />
        : shift ? <>
          <ShiftSummary shift={shift} detail closedLate={closedLate} className="report-shift-plain" />
          {review ? <p className="min-w-0 break-words text-xs text-gray-700 dark:text-gray-200"><span className="font-semibold">{tr('shift_closed_late', 'Closed late')}</span>{': '}{closedLateText(review)}</p> : null}
        </>
          : query && listing.data && !shifts.length
            ? <EmptyState icon={<Clock3 />} title={tr('shift_search_no_match', 'No shifts match the search.')}
              action={<Button size="sm" variant="secondary" onClick={() => setSearch('')}>{tr('clear_search', 'Clear search')}</Button>} />
            : <EmptyState icon={<Clock3 />} title={tr('shift_no_current', 'No current shift')} text={tr('shift_no_current_hint', 'Open a shift to see its registered cash and business results.')} />}
    </ReportFrame>
  )
}
