import CostValue from '../shared/CostValue.tsx'
import { useApp } from '../../AppContext'
import { canViewAcquisitionCosts } from '../../utils/acquisitionCostAccess.ts'
import { useRef, useState, type ReactNode } from 'react'
import InfoHint from '../shared/InfoHint'
import { useContactColumns } from './useContactColumns.tsx'
import ChevronRight from 'lucide-react/dist/esm/icons/chevron-right.js'
import FilterMenu from '../shared/FilterMenu'
import { nameFilterSection, useNameLabels } from './NamePickList.tsx'
import { picksParam, togglePick } from '../../utils/filterPicks.ts'
import StatsRangeRow from '../shared/StatsRangeRow.tsx'
import PaginationControls, { DEFAULT_PAGE_SIZE, TopPager } from '../shared/PaginationControls'
import { fmtDateOnly } from '../../utils/formatters'
import { todayStr } from '../../utils/dateHelpers.ts'
import { useStockInInvoiceReport, groupKeyOf, LINE_PAGE_SIZE, type InvoiceGroup, type InvoiceLine, type ReportPayload } from './useStockInInvoiceReport.ts'
import InvoiceLedgerSummary from './InvoiceLedgerSummary.tsx'
import InvoiceDetailFloat from './InvoiceDetailFloat.tsx'
import CopyableId from '../shared/CopyableId.tsx'
import EntityLink from '../shared/EntityLink.tsx'
import { batchDisplayLabel } from '../../utils/batchLabel.ts'
import { stockInInvoiceBranchNames, stockInReportBranchOptions } from '../../utils/stockInInvoiceBranches.ts'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import { LotSupplierBar, mayAttributeLots, supplierMissing, useLotSupplier } from './StockInSupplierSet.tsx'

/** What tells two invoices apart beside open details. */
const LEAD_COLUMNS: ReadonlySet<string> = new Set(['date', 'supplier', 'units', 'cost'])

type TranslateFn = (key: string) => string | undefined

// D1b: the Stock-In Invoice report — purchases grouped supplier → invoice
// (received date) → product lines, modeled on the old system's report,
// with the standard filter row: branch · supplier · date range. Lines load
// per invoice on expand and page separately, so one huge group (the
// catalog import's synthetic same-day batches) can never balloon the
// response. Mounted inside the Suppliers tab, so the contacts_suppliers
// gate covers it front and back — per-lot costs and supplier spend are
// exactly what that grant protects.
//
// An "invoice" is one supplier's receipts on one calendar day: the old
// system's invoice NUMBER was never stored in this schema, so the date is
// the honest grouping. Lots with no recorded branch/date/supplier show
// under explicit "not recorded" labels instead of being hidden.

type StockInInvoicesSectionProps = {
  t: TranslateFn
  leading?: ReactNode
  /** What this ledger is, shown behind the (i) mark. */
  note?: string
}

export default function StockInInvoicesSection({ t, leading, note }: StockInInvoicesSectionProps) {
  const { user, can, notify, navigateTo } = useApp() as { user: any; can: (permissionKey: string, actionKey: string) => boolean; notify: (message: string, tone?: string) => void; navigateTo: (pageId: string, anchor?: string) => void }
  const canViewCosts = canViewAcquisitionCosts(user)
  const maySetSupplier = mayAttributeLots(user)
  const tr = (key: string, fallback: string): string => t(key) || fallback
  const sizing = useContactColumns('contacts_stock_in')
  const head = (key: string, label: string, align = '') => (
    <th data-column={key} style={sizing.style(key)} className={`${LEAD_COLUMNS.has(key) ? '' : 'beside:hidden '}relative px-3 py-2 ${align}`}>{label}{sizing.grip(key, label)}</th>
  )
  // Several of each; an empty list is All.
  const [branchPicks, setBranchPicks] = useState<string[]>([])
  const [supplierPicks, setSupplierPicks] = useState<string[]>([])
  const supplierNames = useNameLabels()
  const branchParam = picksParam(branchPicks) ?? 'all'
  const supplierParam = picksParam(supplierPicks) ?? 'all'
  const initialToday = todayStr()
  const [fromDate, setFromDate] = useState(initialToday)
  const [toDate, setToDate] = useState(initialToday)
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE)
  const [refreshToken, setRefreshToken] = useState(0)
  const { data, loading, error, lineCache, detailGroup, closeGroup, openGroup: openInvoice, loadLines, reload } = useStockInInvoiceReport({
    branchId: branchParam, supplierKey: supplierParam, fromDate, toDate, page, pageSize, refreshToken,
    actorKey: JSON.stringify(user ?? null), setPage,
    errorText: tr('stock_in_invoices_failed', 'Stock-in report not loaded'),
  })
  const { askToConfirm, confirmDialog } = useConfirmDialog(t)
  const lotSupplier = useLotSupplier({ t, notify, onRead: reload, askToConfirm })
  const openGroup = (group: InvoiceGroup) => { lotSupplier.reset(); openInvoice(group) }
  // A supplier picked and not saved is not lost to a link: names are plain text until it is saved or discarded.
  const productName = (line: InvoiceLine) => {
    if (!line.product_name || lotSupplier.dirty || !can('products', 'view')) return line.product_name || '--'
    return <EntityLink page="products" anchor="hub:products:products" search={line.product_name} navigate={(target, anchor) => { closeGroup(); navigateTo(target, anchor) }} className="-my-2 inline-block py-2">{line.product_name}</EntityLink>
  }
  const setSupplierMark = (group: InvoiceGroup, gap = '') => maySetSupplier && supplierMissing(group.supplier_key) ? (
    <span data-set-supplier="" className={`${gap} inline-block shrink-0 whitespace-nowrap rounded bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-200`}>
      {tr('set_supplier', 'Set supplier')}
    </span>
  ) : null

  // The report is emptied while a new filter loads, but the Filters panel stays open for the next tick: the choice lists are kept
  // for the same account only.
  const actorKey = JSON.stringify(user ?? null)
  const metaRef = useRef<{ actorKey: string; meta: NonNullable<ReportPayload['meta']> } | null>(null)
  if (data?.meta) metaRef.current = { actorKey, meta: data.meta }
  const meta = metaRef.current?.actorKey === actorKey ? metaRef.current.meta : undefined

  const totals = data?.totals || {}
  const invoices = Array.isArray(data?.invoices) ? data!.invoices! : []
  const branches = Array.isArray(meta?.branches) ? meta!.branches! : []
  const supplierOptions = Array.isArray(meta?.suppliers) ? meta!.suppliers! : []
  const totalInvoices = Number(data?.total_invoices) || 0
  const branchNameById = new Map(branches.map((branch) => [String(branch.id), String(branch.name || '')]))

  const money = (value: number): string => `$${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`
  const cost = (value: unknown, unknown = 0, lines = 0) => <CostValue value={lines > 0 && unknown >= lines ? null : value} unknownCount={unknown} fmt={money} t={t} />
  const groupCost = (group: InvoiceGroup) => cost(group.cost_usd, group.lines_without_cost, group.line_count)
  const qty = (value: unknown): string => (value == null ? '--' : String(Number(value) || 0))

  const changeFilter = (apply: () => void) => {
    apply()
    setPage(1)
  }

  const supplierLabel = (group: InvoiceGroup): string => {
    if (group.supplier_key === 'none') return tr('no_supplier_recorded', 'No supplier')
    return String(group.supplier_name || '').trim() || tr('no_supplier_recorded', 'No supplier')
  }

  // A received lot names the branch AS IT WAS when received; the live branch list is only the fallback.
  const groupBranchNames = (group: InvoiceGroup): string => stockInInvoiceBranchNames(group, branchNameById)

  const paymentChip = (line: InvoiceLine) => {
    if (line.payment_status === 'credit') {
      return (
        <span className="rounded bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-200">
          {tr('on_credit', 'Not Yet Paid')}{line.credit_due_date ? ` · ${fmtDateOnly(line.credit_due_date)}` : ''}
        </span>
      )
    }
    if (line.payment_status === 'paid') {
      return <span className="rounded bg-emerald-100 px-2 py-0.5 text-[11px] font-medium text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200">{tr('paid', 'Paid')}</span>
    }
    return <span className="text-[11px] text-gray-400">--</span>
  }

  const pager = (
    <PaginationControls compact rangeAsPageSize page={page} pageSize={pageSize} totalItems={totalInvoices} label={tr('stock_in_invoices_count', 'Invoices').toLowerCase()} t={t} onPageChange={setPage} onPageSizeChange={(size) => { setPageSize(size); setPage(1) }} />
  )
  return (
    <div className="space-y-3 px-3 py-3">
      {/* The filter + date row pins while the supplier-day groups scroll --
          the app-wide "search bar row and the date both can be pinned and
          stick ... for all sections and pages" convention, at the same
          `sticky top-2` offset the Customers/Suppliers/Delivery search rows
          use one level up. Outside the overflow-x-auto row on purpose: a
          horizontally scrolling box cannot itself be the sticky element. */}
      <div className="sticky top-2 z-30 -mx-3 -mt-3 space-y-1.5 bg-gray-50 px-3 pb-2 pt-3 dark:bg-gray-900">
      {/* P3-10. The Start→End range leads the pinned block on its OWN
          full-width row, exactly as Sales/Inventory/Branches do, because it
          used to be the THIRD control inside the `overflow-x-auto` filter
          line below -- on a phone that pushed it past the right edge, so the
          owner reported "invoice doesn't have start and end date ... i don't
          see it in small screens". StatsRangeRow also brings the preset chips
          (All time / Today / Yesterday / 7d / 30d / week / month / year), so
          widening a ledger no longer means opening the picker. */}
      <StatsRangeRow
        range={{ startDate: fromDate, endDate: toDate, startTime: '', endTime: '' }}
        onRangeChange={(range) => changeFilter(() => {
          setFromDate(range.startDate || '')
          setToDate(range.endDate || '')
        })}
        t={t}
        leading={leading}
        actions={(
        <>
        <FilterMenu
          label={tr('filters', 'Filters')}
          activeCount={Number(branchPicks.length > 0) + Number(supplierPicks.length > 0)}
          sections={[
            branches.length > 1 && {
              id: 'branch', label: tr('branch', 'Branch'), multiple: true,
              options: [
                { id: 'branch-all', label: tr('all', 'All'), active: !branchPicks.length, onClick: () => changeFilter(() => setBranchPicks([])) },
                ...stockInReportBranchOptions(branches, tr('branch_retired_tag', 'inactive')).map(({ value, label }) => (
                  { id: value, label, active: branchPicks.includes(value), onClick: () => changeFilter(() => setBranchPicks((current) => togglePick(current, value))) }
                )),
              ],
            },
            // Names can repeat: the choice is the supplier's key.
            nameFilterSection({
              id: 'supplier', label: tr('supplier', 'Supplier'), t,
              choices: [
                { value: 'none', label: tr('no_supplier_recorded', 'No supplier') },
                ...supplierOptions.filter((option) => option.key !== 'none').map((option) => ({ value: option.key, label: String(option.name || option.key) })),
              ],
              picks: supplierPicks, onChange: (next) => changeFilter(() => setSupplierPicks(next)), labels: supplierNames,
            }),
          ]}
          onClear={() => changeFilter(() => { setBranchPicks([]); setSupplierPicks([]) })}
          compact
        />
        {note ? <InfoHint label={tr('supplier_invoices', 'Supplier invoices')} text={note} /> : null}
        </>
        )}
      />
      </div>

      {error ? (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900/60 dark:bg-amber-900/20 dark:text-amber-200">
          <span>{error}</span>
          <button type="button" className="btn-secondary whitespace-nowrap py-1 text-xs" disabled={loading} onClick={() => setRefreshToken((current) => current + 1)}>
            {tr('retry', 'Retry')}
          </button>
        </div>
      ) : null}

      {loading && !data ? (
        <div className="py-8 text-center text-sm text-gray-400">{tr('loading', 'Loading...')}</div>
      ) : (
        <>
          <InvoiceLedgerSummary
            ariaLabel={tr('stock_in_invoices', 'Stock-In invoices')}
            items={[
              { key: 'invoices', label: `${tr('stock_in_invoices_count', 'Invoices')} / ${tr('invoice_lines', 'Lines')}`, value: `${totals.invoices ?? 0} / ${totals.lines ?? 0}` },
              { key: 'units', label: tr('units_received', 'Units received'), value: qty(totals.units_received) },
              { key: 'credit', label: tr('credit_open', 'Not Yet Paid'), value: String(totals.credit_lines ?? 0) },
            ]}
            total={canViewCosts ? { key: 'total', label: tr('purchase_cost', 'Purchase cost'), value: cost(totals.cost_usd, Number(totals.lines_without_cost) || 0, Number(totals.lines) || 0) } : undefined}
          />
          {canViewCosts && Number(totals.lines_without_cost) > 0 ? (
            <div className="text-[11px] text-gray-400">
              {tr('purchase_cost_partial_hint', 'Some received dates have no recorded quantity/cost yet (received before tracking, or cost unknown) -- the totals above only count received dates where both are known:')} {totals.lines_without_cost}
            </div>
          ) : null}
          {branchPicks.length > 0 && Number(totals.invoices_without_branch) > 0 ? (
            <div className="text-[11px] text-amber-700 dark:text-amber-300">
              {tr('stock_in_invoices_no_branch_note', 'Invoices with no recorded receiving branch are not shown under this branch filter:')} {totals.invoices_without_branch}
            </div>
          ) : null}

          <div className="flex justify-center"><TopPager>{pager}</TopPager></div>
          {invoices.length === 0 ? (
            <div className="py-6 text-center text-sm text-gray-400">{tr('stock_in_invoices_empty', 'No stock-in invoices match these filters.')}</div>
          ) : (
            <>
            {/* P10-15 (owner: "the supplier display is not consistent like
                excel style in large screens"): this ledger used to be a bare
                stacked list of buttons at every width -- the only supplier
                list in the Suppliers tab without the dense header-row table
                its own sibling (Supplier AP Invoices, immediately below in
                the same chip switcher) already uses. Matching that sibling's
                exact table/card split rather than inventing a third shape. */}
            <div data-invoice-ledger-scroll className="list-frame hidden max-w-full overflow-x-auto overscroll-x-contain md:block">
              <table className={`list-table w-full min-w-[860px] text-left text-xs tabular-nums ${sizing.tableClass} beside-table`}>
                <thead>
                  <tr ref={sizing.rowRef}>
                    {head('date', tr('received_date', 'Received date'))}
                    {head('supplier', tr('supplier', 'Supplier'))}
                    {head('branch', tr('received_branch', 'Received into'))}
                    {head('lines', tr('invoice_lines', 'Lines'), 'text-right')}
                    {head('units', tr('units_received', 'Units received'), 'text-right')}
                    {canViewCosts ? head('cost', tr('purchase_cost', 'Purchase cost'), 'text-right') : null}
                    <th data-column="credit" className="beside:hidden px-3 py-2">{tr('on_credit', 'Not Yet Paid')}</th>
                  </tr>
                </thead>
                <tbody>
                  {invoices.map((group) => {
                    const key = groupKeyOf(group)
                    const branchNames = groupBranchNames(group)
                    return (
                      <tr
                        key={key}
                        aria-current={detailGroup && groupKeyOf(detailGroup) === key ? 'true' : undefined}
                        className="cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-700/40"
                        onClick={() => openGroup(group)}
                        aria-haspopup="dialog"
                      >
                        <td className="whitespace-nowrap px-3 py-2 text-gray-800 dark:text-gray-100">
                          {group.received_day ? <time dateTime={group.received_day}>{fmtDateOnly(group.received_day)}</time> : tr('no_date_recorded', 'No date recorded')}
                        </td>
                        <td className="px-3 py-2 text-gray-800 dark:text-gray-100">{supplierLabel(group)}{setSupplierMark(group, 'ml-2')}</td>
                        <td className="beside:hidden px-3 py-2 text-gray-500">{branchNames || tr('not_recorded', 'Not recorded')}</td>
                        <td className="beside:hidden px-3 py-2 text-right text-gray-500">{group.line_count}</td>
                        <td className="px-3 py-2 text-right text-gray-500">{qty(group.units_received)}</td>
                        {canViewCosts ? <td className="px-3 py-2 text-right font-medium text-gray-800 dark:text-gray-100">{groupCost(group)}</td> : null}
                        <td className="beside:hidden px-3 py-2">
                          {group.credit_lines > 0 ? (
                            <span className="rounded bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-200">{group.credit_lines}</span>
                          ) : <span className="text-[11px] text-gray-400">--</span>}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <div className="space-y-2 md:hidden">
              {invoices.map((group) => {
                const key = groupKeyOf(group)
                const branchNames = groupBranchNames(group)
                return (
                  <div key={key} className="overflow-hidden rounded-xl border border-gray-200 dark:border-gray-700">
                    {/* P3-2: the row opens the invoice's float instead of
                        pushing an inline table into the list. One compact line
                        on a wide screen, wrapping on a phone. */}
                    <button
                      type="button"
                      className="flex w-full min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-left hover:bg-gray-50 dark:hover:bg-gray-700/40"
                      onClick={() => openGroup(group)}
                      aria-haspopup="dialog"
                    >
                      <ChevronRight className="h-4 w-4 flex-shrink-0 text-gray-400" />
                      <span className="whitespace-nowrap text-sm font-semibold tabular-nums text-gray-900 dark:text-white">
                        {group.received_day ? <time dateTime={group.received_day}>{fmtDateOnly(group.received_day)}</time> : tr('no_date_recorded', 'No date recorded')}
                      </span>
                      <span className="min-w-0 flex-1 detail-scroll-text text-sm text-gray-700 dark:text-gray-200">{supplierLabel(group)}</span>
                      {setSupplierMark(group)}
                      {branchNames ? <span className="text-[11px] text-gray-400">{branchNames}</span> : null}
                      {group.credit_lines > 0 ? (
                        <span className="rounded bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-200">{tr('on_credit', 'Not Yet Paid')}: {group.credit_lines}</span>
                      ) : null}
                      <span className="text-xs text-gray-500">{group.line_count} {tr('invoice_lines', 'Lines').toLowerCase()}</span>
                      <span className="text-xs text-gray-500">{qty(group.units_received)} {tr('units', 'Units').toLowerCase()}</span>
                      {canViewCosts ? <span className="text-xs font-semibold text-gray-800 dark:text-gray-100">{groupCost(group)}</span> : null}
                    </button>
                  </div>
                )
              })}
            </div>
            </>
          )}

          <div className="flex justify-center">
            {pager}
          </div>
        </>
      )}

      {detailGroup ? (() => {
        const linesState = lineCache[groupKeyOf(detailGroup)]
        const linePages = linesState ? Math.max(1, Math.ceil(linesState.total / linesState.pageSize)) : 1
        // Owner 14 Nov: the opened invoice's lines page like every list -- ONE pager element, above and below the table.
        const linesPager = linesState ? (
          <PaginationControls compact rangeAsPageSize page={linesState.page} pageSize={linesState.pageSize} pageSizeOptions={[LINE_PAGE_SIZE]} editablePageSizeInput={false} totalItems={linesState.total} label={tr('invoice_lines', 'Lines').toLowerCase()} t={t} onPageChange={(nextPage) => loadLines(detailGroup, nextPage)} />
        ) : null
        const settable = maySetSupplier && supplierMissing(detailGroup.supplier_key)
        const lineIds = linesState ? linesState.lines.filter((line) => line.is_active !== 0).map((line) => line.id) : []
        return (
          <InvoiceDetailFloat
            t={t}
            wide
            beside
            onClose={closeGroup}
            dirty={settable ? lotSupplier.dirty : undefined}
            title={`${tr('invoice_details', 'Invoice details')} -- ${supplierLabel(detailGroup)}`}
            idLabel={tr('received_date', 'Received date')}
            idValue={detailGroup.received_day ? fmtDateOnly(detailGroup.received_day) : tr('no_date_recorded', 'No date recorded')}
            badge={detailGroup.credit_lines > 0 ? (
              <span className="rounded bg-amber-100 px-2 py-0.5 text-[11px] font-medium leading-5 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200">
                {tr('on_credit', 'Not Yet Paid')}: {detailGroup.credit_lines}
              </span>
            ) : null}
            sections={[
              {
                key: 'invoice',
                title: tr('details', 'Details'),
                facts: [
                  { key: 'supplier', label: tr('supplier', 'Supplier'), value: supplierLabel(detailGroup) },
                  { key: 'received_day', label: tr('received_date', 'Received date'), value: detailGroup.received_day ? <time dateTime={detailGroup.received_day}>{fmtDateOnly(detailGroup.received_day)}</time> : tr('no_date_recorded', 'No date recorded') },
                  { key: 'branches', label: tr('received_branch', 'Received into'), value: groupBranchNames(detailGroup) || tr('not_recorded', 'Not recorded') },
                  { key: 'lines', label: tr('invoice_lines', 'Lines'), value: String(detailGroup.line_count) },
                  { key: 'units', label: tr('units_received', 'Units received'), value: qty(detailGroup.units_received) },
                  ...(canViewCosts ? [{ key: 'cost', label: tr('purchase_cost', 'Purchase cost'), value: groupCost(detailGroup) }] : []),
                ],
              },
              {
                key: 'lines',
                title: tr('invoice_lines', 'Lines'),
                // Same table the ledger used to push inline. It lives here now
                // (user: the row click opens a float), still paging through the
                // existing per-invoice loader.
                content: linesState?.error ? (
                  <div className="flex items-center justify-between gap-2 px-3 py-2 text-sm leading-6 text-amber-800 dark:text-amber-200">
                    <span>{linesState.error}</span>
                    <button type="button" className="btn-secondary min-h-10 whitespace-nowrap py-1 text-xs" onClick={() => loadLines(detailGroup, linesState.page)}>{tr('retry', 'Retry')}</button>
                  </div>
                ) : !linesState || (linesState.loading && linesState.lines.length === 0) ? (
                  <div className="px-3 py-3 text-center text-sm leading-6 text-gray-400">{tr('loading', 'Loading...')}</div>
                ) : (
                  <>
                    {linePages > 1 ? (
                      <div className="flex justify-center border-b border-gray-100 px-3 py-2 dark:border-gray-800">
                        <TopPager>{linesPager}</TopPager>
                      </div>
                    ) : null}
                    {settable ? <LotSupplierBar state={lotSupplier} t={t} lineIds={lineIds} /> : null}
                    <div data-invoice-ledger-scroll className="max-w-full overflow-x-auto overscroll-x-contain">
                      <table className="beside-cards list-table w-full min-w-[860px] text-left text-xs tabular-nums">
                        <thead>
                          <tr>
                            {settable ? <th className="w-10 px-3 py-2"><span className="sr-only">{tr('select', 'Select')}</span></th> : null}
                            <th className="px-3 py-2">{tr('product', 'Product')}</th>
                            <th className="px-3 py-2">{tr('barcode', 'Barcode')}</th>
                            <th className="px-3 py-2">{tr('batch', 'Received date')}</th>
                            <th className="px-3 py-2 text-right">{tr('quantity_received', 'Qty received')}</th>
                            <th className="px-3 py-2">{tr('unit', 'Unit')}</th>
                            {canViewCosts ? <th className="px-3 py-2 text-right">{tr('unit_cost_usd', 'Unit cost (USD)')}</th> : null}
                            {canViewCosts ? <th className="px-3 py-2 text-right">{tr('total', 'Total')}</th> : null}
                            <th className="px-3 py-2">{tr('payment_to_supplier', 'Payment')}</th>
                            <th className="px-3 py-2">{tr('received_branch', 'Received into')}</th>
                            <th className="px-3 py-2 text-right">{tr('remaining', 'Remaining')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {linesState.lines.map((line) => (
                            <tr key={line.id}>
                              {settable ? (
                                <td className="p-0">
                                  {line.is_active === 0 ? null : <label className="flex min-h-10 min-w-10 cursor-pointer items-center justify-center">
                                    <input data-lot-tick="" type="checkbox" className="h-4 w-4 rounded" aria-label={`${tr('select', 'Select')} ${line.product_name || ''}`} checked={lotSupplier.ticked(line.id)} onChange={() => lotSupplier.toggle(line.id)} />
                                  </label>}
                                </td>
                              ) : null}
                              <td data-card-name="" className="px-3 py-2 leading-6 text-gray-800 dark:text-gray-100">{productName(line)}</td>
                              <td className="px-3 py-2 leading-6 text-gray-500">
                                {line.barcode ? (
                                  <CopyableId value={line.barcode} copyLabel={tr('copy', 'Copy')} copiedLabel={tr('copied', 'Copied')} valueClassName="whitespace-nowrap text-xs leading-5 text-gray-500" />
                                ) : '--'}
                              </td>
                              <td className="px-3 py-2 leading-6 text-gray-500">{batchDisplayLabel({ id: line.id, lot_code: line.lot_code, received_at: line.received_at, batch_number: line.batch_number }, tr('batch', 'Received date'))}</td>
                              <td data-label={tr('quantity_received', 'Quantity received')} className="px-3 py-2 text-right leading-6 text-gray-800 dark:text-gray-100">{qty(line.received_quantity)}</td>
                              <td className="px-3 py-2 leading-6 text-gray-500">{line.unit || '--'}</td>
                              {canViewCosts ? <td data-label={tr('unit_cost_usd', 'Unit cost (USD)')} className="px-3 py-2 text-right leading-6 text-gray-800 dark:text-gray-100">{cost(line.unit_cost_usd)}</td> : null}
                              {canViewCosts ? <td data-label={tr('total', 'Total')} className="px-3 py-2 text-right font-medium leading-6 text-gray-800 dark:text-gray-100">{cost(line.line_total_usd)}</td> : null}
                              <td className="px-3 py-2">{paymentChip(line)}</td>
                              <td className="px-3 py-2 leading-6 text-gray-500">{line.received_branch_name || tr('not_recorded', 'Not recorded')}</td>
                              <td data-label={tr('remaining', 'Remaining')} className="px-3 py-2 text-right leading-6 text-gray-500">{qty(line.remaining_quantity)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {linePages > 1 ? (
                      <div className="flex justify-center border-t border-gray-100 px-3 py-2 dark:border-gray-800">
                        {linesPager}
                      </div>
                    ) : null}
                  </>
                ),
              },
            ]}
          />
        )
      })() : null}
      {confirmDialog}
    </div>
  )
}
