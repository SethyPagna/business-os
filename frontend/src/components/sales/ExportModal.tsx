import Sentences from '../shared/Sentences.tsx'
import { useEffect, useRef, useState } from 'react'
import Download from 'lucide-react/dist/esm/icons/download.js'
import Eye from 'lucide-react/dist/esm/icons/eye.js'
import Loader2 from 'lucide-react/dist/esm/icons/loader-2.js'
import InfoHint from '../shared/InfoHint.tsx'
import Modal from '../shared/Modal'
import DateTimeRangePicker, { todayDateTimeRange, type DateTimeRange } from '../shared/DateTimeRangePicker.tsx'
import StatusBadge from './StatusBadge'
import { ProductLink } from './reports/reportLinks.tsx'
import { withLoaderTimeout } from '../../utils/loaders.ts'
import { fmtDateOnly } from '../../utils/formatters.ts'
import { buildSalesExportCsv } from '../../utils/salesImportContract.ts'
import { formatUsd4 } from '../../utils/reportMoney.ts'
import { useApp, type AppContextCoreValue } from '../../app/AppContextCore.tsx'
import { primaryToolbarButtonClassName, toolbarIconButtonClassName } from '../shared/toolbarButtonStyles.ts'

const SALES_EXPORT_PREVIEW_TIMEOUT_MS = 20000
const SALES_EXPORT_CSV_TIMEOUT_MS = 30000

type TranslateFn = (key: string) => string
type MoneyFormatter = (value: number) => string

interface ExportModalProps {
  onClose: () => void
  t?: TranslateFn
  fmtUSD: MoneyFormatter
}

interface ExportDates {
  start: string
  end: string
  startTime: string
  endTime: string
}

type CsvRow = Record<string, unknown>

interface SalesExportSummary {
  total_transactions?: number
  completed_transactions?: number
  revenue_usd?: number
  cogs_usd?: number
  gross_profit_usd?: number
  gross_margin_pct?: number
  total_discounts_usd?: number
  total_tax_usd?: number
  total_delivery_usd?: number
  total_refunds_usd?: number
  net_revenue_usd?: number
  /** Owner, 20-21 Oct 2026: net revenue without Not Paid sales, and what those still owe. */
  net_revenue_without_not_paid_usd?: number
  not_paid_owed_usd?: number
  avg_order_usd?: number
  /** A cost viewer who is not an administrator gets profit on goods alone (L4). */
  profit_excludes_delivery?: boolean
  [key: string]: unknown
}

interface SalesExportStatusRow {
  status?: unknown
  count?: number
  revenue?: number
}

interface SalesExportProductRow {
  product_id?: string | number | null
  product_name?: string | null
  qty_sold?: number
  revenue_usd?: number
}

interface SalesExportData {
  period?: Partial<ExportDates>
  summary?: SalesExportSummary
  by_status?: SalesExportStatusRow[]
  by_product?: SalesExportProductRow[]
  sales?: CsvRow[]
  truncated?: boolean
  total_matching?: number
  snapshot_max_id?: number | null
  has_more?: boolean
  next_cursor?: { created_at?: string; id?: number } | null
}

interface SalesExportApi {
  getSalesExport: (params: {
    startDate: string; endDate: string; startTime: string; endTime: string; format?: 'csv'; detailsOnly?: string; pageSize?: string
    snapshotMaxId?: string; afterCreatedAt?: string; afterId?: string
  }) => Promise<SalesExportData | string>
}

function getSalesExportApi(): SalesExportApi {
  if (!window.api) throw new Error('Sales export API is not available.')
  return window.api as SalesExportApi
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

export default function ExportModal({ onClose, t, fmtUSD }: ExportModalProps) {
  const [range, setRange] = useState<DateTimeRange>(todayDateTimeRange)
  const [loading, setLoading] = useState(false)
  const [previewResult, setPreview] = useState<{ owner: string; data: SalesExportData } | null>(null)
  const { user, getPermissions, notify, settings } = useApp() as AppContextCoreValue
  // The status and product rows are splits of the headline: 4 places so they add up to it
  // exactly (owner, 13 Oct 2026); the summary figures above keep cents.
  const fmtSplitUsd = (value: number): string => formatUsd4(Number(value) || 0, String(settings?.currency_usd_symbol || '$'))
  const owner = JSON.stringify([user, getPermissions()])
  const ownerRef = useRef(owner)
  ownerRef.current = owner
  const previewGenerationRef = useRef(0)
  const pendingPreviewRef = useRef<number | null>(null)
  const mountedRef = useRef(true)
  const preview = previewResult?.owner === owner ? previewResult.data : null

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      previewGenerationRef.current++
      pendingPreviewRef.current = null
    }
  }, [])

  useEffect(() => {
    previewGenerationRef.current++
    setPreview(null)
    if (pendingPreviewRef.current !== null) {
      pendingPreviewRef.current = null
      setLoading(false)
    }
  }, [owner])

  const changeRange = (next: DateTimeRange) => {
    previewGenerationRef.current++
    setRange(next)
    setPreview(null)
    if (pendingPreviewRef.current !== null) {
      pendingPreviewRef.current = null
      setLoading(false)
    }
  }

  const closeModal = () => {
    mountedRef.current = false
    previewGenerationRef.current++
    pendingPreviewRef.current = null
    onClose()
  }

  const tr = (key: string, fallback: string): string => {
    const value = typeof t === 'function' ? t(key) : null
    return value && value !== key ? value : fallback
  }

  const validateDates = (): ExportDates => {
    const dates = { start: range.startDate, end: range.endDate, startTime: range.startTime, endTime: range.endTime }
    if (!dates.start || !dates.end) {
      throw new Error(tr('please_select_start_end_dates', 'Pick both dates'))
    }
    return dates
  }

  const downloadCsvBlob = (text: string, dates: ExportDates): void => {
    const blob = new Blob([text], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `sales-export-${dates.start}-${dates.end}.csv`
    anchor.click()
    URL.revokeObjectURL(url)
  }

  const buildCsvFallback = (data: SalesExportData): string => {
    if (!data?.sales?.length) throw new Error(tr('no_data_to_export', 'No data to export'))
    // The authoritative import-compatible detail file; the accounting summary stays in Preview.
    return buildSalesExportCsv(data.sales)
  }

  const handlePreview = async () => {
    const generation = ++previewGenerationRef.current
    const isCurrent = () => mountedRef.current && previewGenerationRef.current === generation && ownerRef.current === owner
    try {
      const dates = validateDates()
      pendingPreviewRef.current = generation
      setLoading(true)
      const data = await withLoaderTimeout(
        () => getSalesExportApi().getSalesExport({ startDate: dates.start, endDate: dates.end, startTime: dates.startTime, endTime: dates.endTime }),
        'Sales export preview',
        SALES_EXPORT_PREVIEW_TIMEOUT_MS,
      )
      if (typeof data === 'string') throw new Error(tr('error_loading_export', 'Error loading export'))
      if (isCurrent()) setPreview({ owner, data })
    } catch (error) {
      if (isCurrent()) notify(getErrorMessage(error, tr('error_loading_export', 'Error loading export')), 'error')
    } finally {
      if (isCurrent()) {
        pendingPreviewRef.current = null
        setLoading(false)
      }
    }
  }

  const handleExportCSV = async () => {
    try {
      const dates = validateDates()
      setLoading(true)
      const api = getSalesExportApi()
      const first = await withLoaderTimeout(
        () => api.getSalesExport({ startDate: dates.start, endDate: dates.end, startTime: dates.startTime, endTime: dates.endTime, detailsOnly: 'true', pageSize: '500' }),
        'Sales export CSV',
        SALES_EXPORT_CSV_TIMEOUT_MS,
      )
      if (typeof first === 'string') throw new Error(tr('error_loading_export', 'Error loading export'))
      const rows = [...(first.sales || [])]
      let page = first
      while (page.has_more) {
        const cursor = page.next_cursor
        if (!cursor?.created_at || !cursor.id || !page.snapshot_max_id) {
          throw new Error(tr('sales_export_cursor_stalled', 'Sales export could not advance to the next page safely.'))
        }
        const next = await withLoaderTimeout(
          () => api.getSalesExport({
            startDate: dates.start, endDate: dates.end, startTime: dates.startTime, endTime: dates.endTime, detailsOnly: 'true', pageSize: '500',
            snapshotMaxId: String(page.snapshot_max_id), afterCreatedAt: cursor.created_at, afterId: String(cursor.id),
          }),
          'Sales export CSV page',
          SALES_EXPORT_CSV_TIMEOUT_MS,
        )
        if (typeof next === 'string') throw new Error(tr('error_loading_export', 'Error loading export'))
        rows.push(...(next.sales || []))
        page = next
      }
      const csvText = buildCsvFallback({ ...first, sales: rows })
      downloadCsvBlob(csvText, dates)
    } catch (error) {
      notify(getErrorMessage(error, tr('export_error', 'Export error')), 'error')
    } finally {
      setLoading(false)
    }
  }

  return (
    <Modal title={tr('export_sales_report', 'Export Sales Report')} onClose={closeModal} wide unsavedChanges="read-only">
      <div className="space-y-5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <InfoHint align="left" label={tr('export_sales_report', 'Export Sales Report')} text={tr('export_sales_hint', 'Preview the accounting summary first, then export the detailed CSV for the selected date range.')} />
          <fieldset className="min-w-max flex-1" disabled={loading}>
            <legend className="sr-only">{tr('report_period', 'Report Period')}</legend>
            <DateTimeRangePicker value={range} onChange={changeRange} t={(key) => tr(key, key)} showTime continuous={false} className="w-full" triggerClassName="flex w-full items-center justify-between gap-2 px-3 py-2 text-sm" />
          </fieldset>
          <button type="button" onClick={handlePreview} disabled={loading} className={`${toolbarIconButtonClassName} disabled:opacity-50`} aria-label={tr('preview_summary', 'Preview Summary')} title={tr('preview_summary', 'Preview Summary')}>
            {loading ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
          </button>
          <button type="button" onClick={handleExportCSV} disabled={loading} className={`${primaryToolbarButtonClassName} !flex-none disabled:opacity-50`}>
            <Download className="h-4 w-4" aria-hidden="true" />
            {tr('export', 'Export')}
          </button>
        </div>

        {preview ? (
          <div className="space-y-4">
            {preview.truncated ? (
              <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-200">
                <Sentences text={tr('sales_export_truncated_warning', 'This date range has {total} matching sales, but only the first 5,000 are included in this preview and the CSV export. Narrow the date range to get everything.').replace('{total}', String(preview.total_matching ?? ''))} />
              </div>
            ) : null}
            <div className="rounded-xl bg-gray-50 p-4 dark:bg-gray-700/50">
              <div className="mb-3 text-sm font-semibold text-gray-700 dark:text-gray-300">
                {tr('accounting_summary', 'Accounting Summary')} {tr('accounting_summary_period', '{start} to {end}').replace('{start}', fmtDateOnly(preview.period?.start ?? '')).replace('{end}', fmtDateOnly(preview.period?.end ?? ''))}
              </div>
              <div className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
                {([
                  [tr('total_transactions', 'Total Transactions'), preview.summary?.total_transactions],
                  [tr('completed_sales', 'Completed Sales'), preview.summary?.completed_transactions],
                  [tr('revenue_usd', 'Revenue (USD)'), fmtUSD(preview.summary?.revenue_usd || 0)],
                  // Cost and profit print only when the server sent them (a caller
                  // without the cost grant receives neither), and a cost viewer's
                  // profit is labelled as the goods-only figure it is (L4).
                  ...(typeof preview.summary?.gross_profit_usd === 'number' ? [
                    [`${tr('cogs', 'COGS')} (USD)`, fmtUSD(preview.summary?.cogs_usd || 0)],
                    [preview.summary?.profit_excludes_delivery === true ? tr('rpt_profit_excl_delivery', 'Profit (excl. delivery)') : tr('gross_profit', 'Gross Profit'), fmtUSD(preview.summary.gross_profit_usd)],
                    [tr('margin_pct', 'Margin %'), `${preview.summary?.gross_margin_pct || 0}%`],
                  ] satisfies Array<[string, string | number | undefined]> : []),
                  [tr('discounts', 'Discounts'), fmtUSD(preview.summary?.total_discounts_usd || 0)],
                  [tr('tax_collected', 'Tax Collected'), fmtUSD(preview.summary?.total_tax_usd || 0)],
                  [tr('delivery_fees', 'Delivery Fees'), fmtUSD(preview.summary?.total_delivery_usd || 0)],
                  [tr('total_refunded', 'Total Refunded'), fmtUSD(preview.summary?.total_refunds_usd || 0)],
                  [tr('net_revenue', 'Net Revenue'), fmtUSD(preview.summary?.net_revenue_usd || 0)],
                  ...(typeof preview.summary?.net_revenue_without_not_paid_usd === 'number' && preview.summary.net_revenue_without_not_paid_usd !== preview.summary.net_revenue_usd ? [
                    [tr('revenue_paid_only', 'Revenue (paid only)'), fmtUSD(preview.summary.net_revenue_without_not_paid_usd)],
                    [tr('not_paid_owed', 'Still owed'), fmtUSD(preview.summary.not_paid_owed_usd || 0)],
                  ] satisfies Array<[string, string | number | undefined]> : []),
                  [tr('avg_order', 'Avg Order'), fmtUSD(preview.summary?.avg_order_usd || 0)],
                ] satisfies Array<[string, string | number | undefined]>).map(([label, value]) => (
                  <div key={label} className="flex items-center justify-between gap-3">
                    <span className="text-gray-500 dark:text-gray-400">{label}</span>
                    <span className="font-medium text-gray-800 dark:text-gray-200">{value}</span>
                  </div>
                ))}
              </div>
            </div>

            {preview.by_status?.length ? (
              <div>
                <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-500">{tr('by_status', 'By Status')}</div>
                <div className="space-y-1">
                  {preview.by_status.map((row) => (
                    <div key={String(row.status || 'status')} className="flex items-center justify-between border-b border-gray-100 py-1 text-sm dark:border-gray-700">
                      <StatusBadge status={row.status} t={t} />
                      <span className="text-gray-500">{tr('export_status_sales_count', '{count} sales').replace('{count}', String(row.count ?? 0))} · {fmtSplitUsd(row.revenue || 0)}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {preview.by_product?.length ? (
              <div>
                <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-500">{tr('top_products', 'Top Products')}</div>
                <div className="space-y-1">
                  {preview.by_product.slice(0, 8).map((row, index) => (
                    <div key={`${row.product_id || row.product_name}-${index}`} className="flex items-center justify-between border-b border-gray-100 py-1 text-sm dark:border-gray-700">
                      <span className="mr-2 min-w-0 flex-1 detail-scroll-text text-gray-700 dark:text-gray-300"><ProductLink name={String(row.product_name || '')} onLeave={closeModal} /></span>
                      <span className="shrink-0 text-gray-500">{tr('export_product_qty_sold', '{count} sold').replace('{count}', String(row.qty_sold ?? 0))} · {fmtSplitUsd(row.revenue_usd || 0)}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </Modal>
  )
}
