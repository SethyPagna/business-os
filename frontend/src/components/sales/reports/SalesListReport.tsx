// Sales (each receipt) -- the per-sale profit list the user asked for in
// Part 581, over GET /api/reports/business-summary/sales walked newest-
// first in snapshot/cursor pages of 250. Cost / profit columns exist only
// when the server sent them (admin); a row opens a Fold with the receipt's
// full breakdown. The control-row search is sent to the server (`q`), so
// a search covers every matching receipt in the range, not only the loaded
// pages.
import { useMemo, useRef, useState } from 'react'
import { ReportSlotsContext } from './reportSlots.ts'
import Download from 'lucide-react/dist/esm/icons/download.js'
import FileSpreadsheet from 'lucide-react/dist/esm/icons/file-spreadsheet.js'
import Printer from 'lucide-react/dist/esm/icons/printer.js'
import { useApp } from '../../../AppContext.tsx'
import { captureActorReadScope } from '../../../api/actorReadScope.ts'
import { getBusinessSummarySalesPage } from '../../../api/reportsTransport.ts'
import { fmtDateTime24 } from '../../../utils/formatters.ts'
import InfoHint from '../../shared/InfoHint.tsx'
import Modal from '../../shared/Modal.tsx'
import { toolbarIconButtonClassName } from '../../shared/toolbarButtonStyles.ts'
import { Button, Fold, Skeleton } from '../../shared/kit'
import ReportExportMenu from './ReportExportMenu.tsx'
import { getStatusLabel } from '../StatusBadge.tsx'
import ReceiptSheet from './ReceiptSheet.tsx'
import { CustomerLink, ReceiptLink } from './reportLinks.tsx'
import ReportFrame from './ReportFrame.tsx'
import ReportTable, { type ReportColumn } from './ReportTable.tsx'
import { fmtInt, fmtPct, joinSummary, num, pct, profitLabel, reportFileName, reportQueryParams, round4, type SortState, countLabel, REPORT_NOUNS } from './reportModel.ts'
import { exportMenuItems, rangeSubtitle, tableLabels, type ReportViewProps } from './reportTypes.ts'
import { usePagedReport } from './usePagedReport.ts'
import { useSalesListExport } from './salesListExport.ts'
import { SalesExportError } from './salesReportExport.ts'

export interface SaleRow {
  id: number
  receipt_number: string
  date: string
  business_date: string
  branch: string
  cashier: string
  customer: string
  /** Null: the name belongs to no customer record. Missing in an answer of an older server. */
  customer_id?: number | null
  customer_phone: string
  payment_method: string
  status: string
  gross_sales_usd: number
  item_discount_usd: number
  store_discount_usd: number
  membership_discount_usd: number
  tax_usd: number
  delivery_usd: number
  refund_usd: number
  net_revenue_usd: number
  pending_revenue_usd: number
  collected_total_usd: number
  cost_usd?: number
  cost_before_floor_usd?: number
  gross_profit_usd?: number
  cost_missing_snapshot_lines?: number
  /** L4: a cost viewer's receipt profit is goods only (no delivery terms). */
  profit_excludes_delivery?: true
}

const MONEY_KEYS: Array<keyof SaleRow> = [
  'gross_sales_usd', 'item_discount_usd', 'store_discount_usd', 'membership_discount_usd', 'tax_usd', 'delivery_usd', 'refund_usd', 'net_revenue_usd', 'pending_revenue_usd', 'collected_total_usd',
]

export function mapSaleRow(raw: unknown, index: number): SaleRow {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const row: SaleRow = {
    id: num(r.id) || index,
    receipt_number: String(r.receipt_number || ''),
    date: String(r.date || ''),
    business_date: String(r.business_date || ''),
    branch: String(r.branch || ''),
    cashier: String(r.cashier || ''),
    customer: String(r.customer || ''),
    customer_id: r.customer_id === undefined ? undefined : num(r.customer_id) || null,
    customer_phone: String(r.customer_phone || ''),
    payment_method: String(r.payment_method || ''),
    status: String(r.status || ''),
    gross_sales_usd: 0, item_discount_usd: 0, store_discount_usd: 0, membership_discount_usd: 0, tax_usd: 0, delivery_usd: 0, refund_usd: 0, net_revenue_usd: 0, pending_revenue_usd: 0, collected_total_usd: 0,
  }
  for (const k of MONEY_KEYS) (row as unknown as Record<string, number>)[k] = num(r[k])
  // Admin-only keys: copied ONLY when present (never assigned as 0).
  if (typeof r.cost_usd === 'number') {
    row.cost_usd = num(r.cost_usd)
    row.cost_before_floor_usd = typeof r.cost_before_floor_usd === 'number' ? num(r.cost_before_floor_usd) : row.cost_usd
    row.gross_profit_usd = num(r.gross_profit_usd)
    row.cost_missing_snapshot_lines = num(r.cost_missing_snapshot_lines)
  }
  if (r.profit_excludes_delivery === true) row.profit_excludes_delivery = true
  return row
}

export function sumSaleRows(rows: SaleRow[]): SaleRow {
  const out = mapSaleRow({}, 0)
  const allProfit = rows.length > 0 && rows.every((r) => typeof r.gross_profit_usd === 'number')
  let cost = 0
  let profit = 0
  let missing = 0
  for (const r of rows) {
    for (const k of MONEY_KEYS) (out as unknown as Record<string, number>)[k] += num(r[k])
    if (allProfit) {
      cost += num(r.cost_before_floor_usd ?? r.cost_usd)
      profit += num(r.gross_profit_usd) + num(r.cost_usd)
      missing += num(r.cost_missing_snapshot_lines)
    }
  }
  // Receipt rows carry 4 places (owner, 13 Oct 2026), so their sum does too.
  for (const k of MONEY_KEYS) (out as unknown as Record<string, number>)[k] = round4((out as unknown as Record<string, number>)[k])
  if (allProfit) {
    // Same aggregate floor as the canonical server totals. Flooring each
    // receipt before summing loses imported/restocked cost corrections.
    out.cost_before_floor_usd = round4(cost)
    out.cost_usd = round4(Math.max(0, cost))
    out.gross_profit_usd = round4(profit - Math.max(0, cost))
    out.cost_missing_snapshot_lines = missing
    if (rows.some((r) => r.profit_excludes_delivery)) out.profit_excludes_delivery = true
  }
  return out
}

export default function SalesListReport(p: ReportViewProps) {
  const { tr, t, fmtMoney, options, style, filters, view, search } = p
  // Receipt rows are splits of the range: 4 places in the table, its totals
  // row, a receipt's own detail and the Excel/print export, so they add up
  // exactly to the Overview (owner, 13 Oct 2026). The summary line keeps cents.
  const fmtRow = p.fmtBucketMoney ?? fmtMoney
  const { language, exchangeRate, settings, user } = (useApp() || {}) as {
    language?: string; exchangeRate?: number; settings?: { business_name?: unknown }
    user?: { id?: unknown; permissions?: unknown; role_permissions?: unknown }
  }
  const base = useMemo(() => reportQueryParams(filters, view), [filters, view])
  const depsKey = JSON.stringify({ base, search })
  const paged = usePagedReport<SaleRow>(
    (page) =>
      getBusinessSummarySalesPage({
        ...base,
        q: search,
        order: 'desc',
        pageSize: 250,
        snapshotMaxId: page.snapshotMaxId ?? '',
        afterCreatedAt: page.cursor && typeof page.cursor.created_at === 'string' ? page.cursor.created_at : '',
        afterId: page.cursor && page.cursor.id != null ? String(page.cursor.id) : '',
      }),
    depsKey,
    true,
    mapSaleRow,
  )
  const rows = paged.rows
  const totals = useMemo(() => sumSaleRows(rows), [rows])
  const showProfit = rows.length > 0 && typeof totals.gross_profit_usd === 'number'
  const basisOf = (r: SaleRow) => (options.basis === 'gross' ? round4(r.gross_sales_usd + r.item_discount_usd) : options.basis === 'collected' ? r.collected_total_usd : r.net_revenue_usd)
  const basisLabel = options.basis === 'gross' ? tr('rpt_total_sales', 'Total sales') : options.basis === 'collected' ? tr('collected_total', 'Collected total') : tr('revenue', 'Revenue')

  const buildColumns = (profitVisible: boolean, goodsOnly = !!totals.profit_excludes_delivery): Array<ReportColumn<SaleRow>> => {
    const list: Array<ReportColumn<SaleRow> | null> = [
      { key: 'receipt_number', label: tr('receipt', 'Receipt'), primary: true, value: (r) => r.receipt_number, linked: true, render: (r) => <ReceiptLink saleId={r.id} receipt={r.receipt_number} /> },
      { key: 'id', label: tr('record_id', 'Record ID'), value: (r) => r.id ? String(r.id) : '', defaultVisible: false },
      { key: 'date', label: tr('date', 'Date'), kind: 'datetime', value: (r) => r.date, sortDir: 'desc' },
      { key: 'business_date', label: tr('rpt_business_date', 'Business date'), kind: 'date', value: (r) => r.business_date, defaultVisible: false },
      { key: 'customer', label: tr('customer', 'Customer'), value: (r) => r.customer || tr('walk_in', 'General'), linked: true, render: (r) => <CustomerLink id={r.customer_id} name={r.customer} general={tr('walk_in', 'General')} /> },
      { key: 'customer_phone', label: tr('rpt_phone', 'Phone'), value: (r) => r.customer_phone, defaultVisible: false },
      { key: 'cashier', label: tr('cashier', 'Cashier'), value: (r) => r.cashier },
      { key: 'branch', label: tr('branch', 'Branch'), value: (r) => r.branch, defaultVisible: false },
      { key: 'payment_method', label: tr('payment_method', 'Payment method'), value: (r) => r.payment_method },
      { key: 'status', label: tr('status', 'Status'), value: (r) => r.id ? getStatusLabel(r.status, t) : '' },
      { key: 'gross_sales_usd', label: tr('rpt_total_sales', 'Total sales'), kind: 'money', value: (r) => round4(r.gross_sales_usd + r.item_discount_usd), defaultVisible: options.basis === 'gross', emphasis: options.basis === 'gross' },
      { key: 'discounts', label: tr('discounts', 'Discounts'), kind: 'money', value: (r) => round4(r.item_discount_usd + r.store_discount_usd + r.membership_discount_usd), defaultVisible: false },
      { key: 'tax_usd', label: tr('tax', 'Tax'), kind: 'money', value: (r) => r.tax_usd, defaultVisible: false },
      { key: 'delivery_usd', label: tr('delivery', 'Delivery'), kind: 'money', value: (r) => r.delivery_usd, defaultVisible: false },
      { key: 'refund_usd', label: tr('refunds', 'Refunds'), kind: 'money', value: (r) => r.refund_usd },
      { key: 'net_revenue_usd', label: tr('revenue', 'Revenue'), kind: 'money', value: (r) => r.net_revenue_usd, emphasis: options.basis === 'revenue' },
      { key: 'pending_revenue_usd', label: tr('rpt_pending_credit', 'Not Paid'), kind: 'money', value: (r) => r.pending_revenue_usd, defaultVisible: false },
      { key: 'collected_total_usd', label: tr('collected_total', 'Collected total'), kind: 'money', value: (r) => r.collected_total_usd, defaultVisible: options.basis === 'collected', emphasis: options.basis === 'collected' },
      profitVisible ? { key: 'cost_usd', label: tr('cost', 'Cost'), kind: 'money', value: (r) => r.cost_usd ?? null, defaultVisible: false } : null,
      profitVisible ? { key: 'gross_profit_usd', label: profitLabel(goodsOnly ? { profit_excludes_delivery: true } : null, tr), kind: 'money', value: (r) => r.gross_profit_usd ?? null } : null,
      profitVisible ? { key: 'margin_pct', label: tr('rpt_margin', 'Margin'), kind: 'pct', value: (r) => pct(num(r.gross_profit_usd), basisOf(r)) } : null,
      profitVisible ? { key: 'cost_missing_snapshot_lines', label: tr('rpt_missing_cost_lines', 'Lines without cost snapshot'), kind: 'int', value: (r) => r.cost_missing_snapshot_lines ?? null, defaultVisible: false } : null,
    ]
    return list.filter((c): c is ReportColumn<SaleRow> => !!c)
  }
  const columns = useMemo(() => buildColumns(showProfit), [tr, t, options.basis, showProfit, totals.profit_excludes_delivery]) // eslint-disable-line react-hooks/exhaustive-deps

  const [sort, setSort] = useState<SortState | null>(null)
  const [openRow, setOpenRow] = useState<SaleRow | null>(null)
  const anchorRef = useRef<HTMLElement | null>(null)
  const labels = tableLabels(tr)

  const summary = rows.length
    ? joinSummary([
        countLabel(rows.length, REPORT_NOUNS.sale, tr, paged.hasMore),
        `${basisLabel} ${fmtMoney(basisOf(totals))}`,
        totals.refund_usd ? `${tr('refunds', 'Refunds')} ${fmtMoney(totals.refund_usd)}` : null,
        totals.pending_revenue_usd ? `${tr('rpt_pending_credit', 'Not Paid')} ${fmtMoney(totals.pending_revenue_usd)}` : null,
        // Each receipt row is exact at 4 places, so this difference is the paid-only sum itself (owner, 20 Oct 2026).
        totals.pending_revenue_usd ? `${tr('revenue_paid_only', 'Revenue (paid only)')} ${fmtMoney(round4(totals.net_revenue_usd - totals.pending_revenue_usd))}` : null,
        showProfit ? `${profitLabel(totals, tr)} ${fmtMoney(num(totals.gross_profit_usd))} (${fmtPct(pct(num(totals.gross_profit_usd), basisOf(totals)))})` : null,
      ])
    : ''

  const exportKey = JSON.stringify({ base, search, immediateSearch: p.exportScopeKey, options, language, exchangeRate, business: settings?.business_name,
    actor: captureActorReadScope('reports:sales'), user: [user?.id, user?.permissions, user?.role_permissions] })
  const exporter = useSalesListExport({ key: exportKey, query: { ...base, q: search },
    canExport: () => p.canExport() && (p.exportScopeKey === undefined || p.exportScopeKey.trim() === search),
    document: (result) => ({ ...result, totals: { ...result.totals, receipt_number: labels.total },
      columns: buildColumns(typeof result.totals.gross_profit_usd === 'number', result.totals.profit_excludes_delivery === true),
      title: `${tr('reports', 'Reports')} · ${tr(view.labelKey, view.fallback)}`, subtitle: rangeSubtitle(filters, tr),
      language: language || 'en', fmtMoney: fmtRow, filename: reportFileName('sales', filters, '').replace(/\.$/, ''),
      metadata: [String(settings?.business_name || ''), countLabel(result.rowCount, REPORT_NOUNS.sale, tr),
        `${tr('rpt_export_generated', 'Generated')}: ${fmtDateTime24(new Date().toISOString())} (UTC+7)`,
        ...(result.totals.cost_missing_snapshot_lines ? [`${tr('rpt_missing_cost_lines', 'Lines without cost snapshot')}: ${result.totals.cost_missing_snapshot_lines}`] : [])].filter(Boolean),
    }),
  })
  const exportCsv = () => { void exporter.prepare() }
  const exportPrint = () => { void exporter.prepare() }
  const errorMessages = {
    invalid: tr('rpt_export_invalid', 'The report could not be verified. Try again.'),
    empty: tr('rpt_export_empty', 'No matching receipts to export.'),
    large: tr('rpt_export_too_large', 'This report is too large to export. Narrow the dates or filters.'),
    changed: tr('rpt_export_changed', 'Report data changed. Prepare the export again.'),
    unavailable: tr('rpt_export_unavailable', 'This export is no longer available. Prepare it again.'),
  }
  const exportError = exporter.error ? exporter.error instanceof SalesExportError ? errorMessages[exporter.error.code] : tr('export_failed', 'Export failed') : null
  const [previewLimit, setPreviewLimit] = useState(250)
  // The preview is its own window: its table's column menu sits in its header, never in the report behind it.
  const [previewColumns, setPreviewColumns] = useState<HTMLElement | null>(null)
  const completed = exporter.document

  const detailLines = (r: SaleRow) => [
    { key: 'date', label: tr('date', 'Date'), value: fmtDateTime24(r.date), kind: 'info' as const },
    { key: 'receipt', label: tr('receipt', 'Receipt'), value: <ReceiptLink saleId={r.id} receipt={r.receipt_number} />, kind: 'info' as const },
    { key: 'customer', label: tr('customer', 'Customer'), value: <CustomerLink id={r.customer_id} name={r.customer} general={tr('walk_in', 'General')} />, kind: 'info' as const },
    ...(r.customer_phone ? [{ key: 'phone', label: tr('rpt_phone', 'Phone'), value: r.customer_phone, kind: 'info' as const }] : []),
    { key: 'cashier', label: tr('cashier', 'Cashier'), value: r.cashier || '—', kind: 'info' as const },
    ...(r.branch ? [{ key: 'branch', label: tr('branch', 'Branch'), value: r.branch, kind: 'info' as const }] : []),
    { key: 'payment', label: tr('payment_method', 'Payment method'), value: r.payment_method || '—', kind: 'info' as const },
    { key: 'status', label: tr('status', 'Status'), value: getStatusLabel(r.status, t), kind: 'info' as const },
  ]
  const moneyLines = (r: SaleRow) => {
    const lines = [
      { key: 'gross', label: tr('rpt_total_sales', 'Total sales'), value: fmtRow(round4(r.gross_sales_usd + r.item_discount_usd)), kind: 'add' as const },
      { key: 'item_disc', label: tr('rpt_item_discounts', 'Item discounts'), value: fmtRow(r.item_discount_usd), kind: 'sub' as const },
      { key: 'store_disc', label: tr('rpt_store_discounts', 'Store discounts'), value: fmtRow(r.store_discount_usd), kind: 'sub' as const },
      { key: 'member_disc', label: tr('rpt_membership_discounts', 'Membership discounts'), value: fmtRow(r.membership_discount_usd), kind: 'sub' as const },
      { key: 'refund', label: tr('refunds', 'Refunds'), value: fmtRow(r.refund_usd), kind: 'sub' as const },
      { key: 'revenue', label: tr('revenue', 'Revenue'), value: fmtRow(r.net_revenue_usd), kind: 'total' as const },
      ...(r.pending_revenue_usd ? [{ key: 'pending', label: tr('rpt_pending_credit', 'Not Paid'), value: fmtRow(r.pending_revenue_usd), kind: 'info' as const }] : []),
      { key: 'tax', label: tr('tax', 'Tax'), value: fmtRow(r.tax_usd), kind: 'add' as const },
      { key: 'delivery', label: tr('rpt_delivery_charged', 'Delivery fee charged'), value: fmtRow(r.delivery_usd), kind: 'add' as const },
      { key: 'collected', label: tr('collected_total', 'Collected total'), value: fmtRow(r.collected_total_usd), kind: 'total' as const },
    ]
    if (typeof r.gross_profit_usd === 'number') {
      lines.push(
        { key: 'cost', label: tr('cogs', 'Cost of goods'), value: fmtRow(num(r.cost_usd)), kind: 'sub' as const },
        { key: 'profit', label: profitLabel(r, tr), value: `${fmtRow(r.gross_profit_usd)} (${fmtPct(pct(r.gross_profit_usd, basisOf(r)))})`, kind: 'total' as const },
      )
      if (r.cost_missing_snapshot_lines) lines.push({ key: 'missing', label: tr('rpt_missing_cost_lines', 'Lines without cost snapshot'), value: fmtInt(r.cost_missing_snapshot_lines), kind: 'info' as const })
    }
    return lines
  }

  return (
    <ReportFrame
      title={tr(view.labelKey, view.fallback)}
      titleControl={p.titleControl}
      hint={{ label: tr(view.labelKey, view.fallback), text: tr('rpt_hint_sales_list', 'One row per receipt, newest first, 250 at a time. Revenue per receipt = net sale minus its refunds; Not Paid sales are recognized and only cancelled rows show 0.') }}
      menuAction={p.canExport() ? <ReportExportMenu label={tr('export', 'Export')} items={[...exportMenuItems(tr, p.canExport, exportCsv, exportPrint, { csv: <Download className="h-3.5 w-3.5" />, print: <Printer className="h-3.5 w-3.5" /> }), { label: tr('rpt_export_excel', 'Export Excel'), onSelect: () => { if (p.canExport()) void exporter.prepare() } }]} /> : null}
      summary={summary}
      error={exportError || paged.error}
      onRetry={exporter.error ? () => { void exporter.prepare() } : paged.reload}
      retryLabel={tr('retry', 'Retry')}
    >
      {exporter.busy ? <div aria-busy="true" aria-label={tr('rpt_export_preparing', 'Preparing the complete report…')}><Skeleton rows={4} /></div> : null}
      {completed ? <Modal
        title={`${tr('rpt_export_preview', 'Export preview')} · ${countLabel(completed.rowCount, REPORT_NOUNS.sale, tr)}`}
        onClose={exporter.close}
        size="xl"
        unsavedChanges="read-only"
        headerExtra={<span className="flex shrink-0 items-center">
          <span ref={setPreviewColumns} />
          <InfoHint label={tr('rpt_export_preview', 'Export preview')} text={tr('rpt_export_money_note', 'Excel amounts are in USD. Preview and print use the selected currency.')} />
          <button type="button" className={toolbarIconButtonClassName} aria-label={tr('export_csv', 'Export CSV')} title={tr('export_csv', 'Export CSV')} onClick={exporter.csv}><Download className="h-4 w-4" aria-hidden="true" /></button>
          <button type="button" className={toolbarIconButtonClassName} aria-label={tr('rpt_export_excel', 'Export Excel')} title={tr('rpt_export_excel', 'Export Excel')} onClick={() => { void exporter.excel() }}><FileSpreadsheet className="h-4 w-4" aria-hidden="true" /></button>
          <button type="button" className={toolbarIconButtonClassName} aria-label={tr('print', 'Print')} title={tr('print', 'Print')} onClick={exporter.print}><Printer className="h-4 w-4" aria-hidden="true" /></button>
        </span>}
      >
        <div data-reports-fold className="min-w-0">
          <p className="mb-2 text-xs">{[completed.subtitle, ...completed.metadata].join(' · ')}</p>
          <ReportSlotsContext.Provider value={{ columns: previewColumns, leave: exporter.close }}>
            <ReportTable surfaceKey={`reports-sales-export-${options.basis}`} columns={completed.columns} rows={completed.rows.slice(0, previewLimit)}
              rowKey={r => String(r.id)} style="excel" fmtMoney={completed.fmtMoney} labels={labels} totalsRow={completed.totals} maxHeight="calc(50 * var(--app-vh))"
              footer={completed.rowCount > previewLimit ? <Button size="sm" className="min-h-11 min-w-11" variant="secondary" onClick={() => setPreviewLimit(n => n + 250)}>{tr('load_more', 'Load more')} ({fmtInt(Math.min(previewLimit, completed.rowCount))}/{fmtInt(completed.rowCount)})</Button> : null} />
          </ReportSlotsContext.Provider>
        </div>
      </Modal> : null}
      <ReportTable
        surfaceKey={`reports-sales-${options.basis}`}
        columns={columns}
        rows={rows}
        rowKey={(r) => String(r.id)}
        style={style}
        fmtMoney={fmtRow}
        labels={labels}
        loading={paged.loading}
        totalsRow={rows.length > 1 ? ({ ...totals, receipt_number: labels.total, status: '' } as SaleRow) : null}
        sort={sort}
        onSortChange={setSort}
        selectedKey={openRow ? String(openRow.id) : null}
        onRowClick={(row, el) => {
          anchorRef.current = el
          setOpenRow((cur) => (cur?.id === row.id ? null : row))
        }}
        maxHeight="calc(70 * var(--app-vh))"
        footer={
          paged.hasMore ? (
            <div className="flex items-center gap-2 text-[length:var(--ui-size-meta)] text-[var(--ui-ink-3)]">
              <Button size="sm" variant="secondary" loading={paged.loadingMore} onClick={paged.loadMore}>
                {tr('load_more', 'Load more')}
              </Button>
              <span>{fmtInt(rows.length)} {tr('rpt_loaded', 'loaded')}</span>
            </div>
          ) : null
        }
      />
      <Fold className="reports-fold-panel" open={!!openRow} onClose={() => setOpenRow(null)} anchorRef={anchorRef} anchorKey={openRow?.id ?? undefined} title={openRow ? `${tr('receipt', 'Receipt')} ${openRow.receipt_number}` : ''}>
        <div className="p-2">
          {openRow ? (
            <ReceiptSheet
              blocks={[
                // A row detail is a STATEMENT, not one card in a list, so the
                // breakdown keeps the weight it had before the Sep 22 pass. The
                // 'who' block does not carry the flag: ReceiptSheet reads it in
                // exactly two places (ReceiptSheet.tsx:150-152), the block TITLE
                // and a `kind: 'total'` line, and 'who' has neither -- every
                // `detailLines` entry is `kind: 'info'` and there is no title.
                { key: 'who', lines: detailLines(openRow) },
                { key: 'money', summary: true, title: tr('rpt_breakdown', 'Breakdown'), lines: moneyLines(openRow) },
              ]}
            />
          ) : null}
        </div>
      </Fold>
    </ReportFrame>
  )
}
