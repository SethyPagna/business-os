import { Suspense, useState, useEffect, useCallback } from 'react'
import { createPortal } from 'react-dom'
import type { ReactNode } from 'react'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { loadErrorClass } from '../../api/readBudgetShed.ts'
import { isBrokenLocalizedString as isBrokenLocalizedStringHook, useApp as useAppHook, useLowStockConfig, useSync as useSyncHook } from '../../AppContext.tsx'
import { effectiveLowStockThreshold } from '../../utils/lowStockSettings.ts'
import { canViewAcquisitionCosts } from '../../utils/acquisitionCostAccess.ts'
import { formatUsd4 } from '../../utils/reportMoney.ts'
import { useMemo } from 'react'
import { useRef } from 'react'
import StatsStrip, { statsPresetRange, type StatCardDef, type StatsPresetKey } from '../shared/StatsStrip.tsx'
import ChipRail, { RailChip } from '../shared/kit/ChipRail.tsx'
import { STATS_PRESETS } from '../shared/statsStripPresets.ts'
import { fmtTime } from '../../utils/formatters'
import { todayStr } from '../../utils/dateHelpers'
import { buildEquation, revenueTerms, profitTerms } from '../../utils/statsFormulas'
import Download from 'lucide-react/dist/esm/icons/download.js'
import X from 'lucide-react/dist/esm/icons/x.js'
// Pinned by tests/performanceLoadingUx.test.ts: this component must keep a
// direct lucide-react/dist/esm/icons/layout-dashboard.js module import
// (not the app-wide barrel) even though the icon itself isn't rendered here.
import LayoutDashboard from 'lucide-react/dist/esm/icons/layout-dashboard.js'
import type { DateTimeRange } from '../shared/DateTimeRangePicker'
import { toolbarIconButtonClassName } from '../shared/toolbarButtonStyles.ts'
import { useIsPageActive } from '../shared/pageActivity'
import { withLoaderTimeout } from '../../utils/loaders.ts'
import { beginTrackedRequest, invalidateTrackedRequest, isTrackedRequestCurrent } from '../../utils/loaders.ts'
import { getDashboardInsightList, getDashboardStartup, getDashboardStockAlerts, normalizeDashboardGrossMetrics, type DashboardInsightKind, type DashboardStockAlertState } from '../../api/dashboardTransport.ts'
import { isInvalidSessionError } from '../../api/http.ts'
import { listImportJobs } from '../../api/importJobsTransport.ts'
import { IMPORT_JOBS_SHARED_LIMIT, onImportJobPush } from '../../utils/importJobRefresh.ts'
import { FOREGROUND_RESUME_GAP_REASON } from '../../utils/permissionRefreshAccumulator.ts'
import AlertTriangle from 'lucide-react/dist/esm/icons/alert-triangle.js'
import DollarSign from 'lucide-react/dist/esm/icons/dollar-sign.js'
import FileText from 'lucide-react/dist/esm/icons/file-text.js'
import { getDashboardSaleLabel, getDashboardSaleTone } from './dashboardSaleStatus.ts'
import { finishDashboardStockAlertRequest, invalidateDashboardStockAlertRequest } from './dashboardStockAlertRequests.ts'
import { dashboardRangeQuery, dashboardRangeLabel, type DashboardRangeQuery } from './dashboardRange.ts'
import { stockAsOfText } from './stockAsOf.ts'
import { chartRowsWithLosses, lossCard, lossFiguresOf, lossLabels, profitChartLines, useIncludeLosses } from '../../utils/lossView.ts'
import IncludeLossesSwitch from '../shared/IncludeLossesSwitch.tsx'
import { showsBranchComparison } from '../../utils/branchScope.ts'
import { useBranchRows } from '../../utils/useBranchRows.ts'
import { soleActiveBranch } from '../../utils/branchCollapse.ts'
import SoleBranchLabel from '../shared/SoleBranchLabel.tsx'
import { queueEntitySearch } from '../shared/entityLinkFocus.ts'
import { saleLinkTarget } from '../sales/salesFocus.ts'

const ImportReportModal = lazyRetry(() => import('../shared/ImportReportModal'), 'ImportReportModal')
const ExportChoiceDialog = lazyRetry(() => import('../shared/ExportChoiceDialog'), 'dashboard-export-choices')

const BarChart = lazyRetry(() => import('./charts/BarChart'), 'dashboard-bar-chart')
const LineChart = lazyRetry(() => import('./charts/LineChart'), 'dashboard-line-chart')
const DonutChart = lazyRetry(() => import('./charts/DonutChart'), 'dashboard-donut-chart')

type TranslateFn = (key: string) => string
type FormatMoneyFn = (value: unknown) => string
type NavigateFn = (page: string) => void
type EntityId = string | number
type DashboardRangeId = StatsPresetKey | 'custom'
type DashboardGranularity = 'day' | 'week' | 'month'
type DashboardChartMode = 'revenue' | 'profit' | 'volume'
type DashboardTopMode = 'revenue' | 'qty'
type InventoryStockFocus = 'all' | 'low' | 'out'
// Small-screen section switcher: the dashboard's cards are split into three
// tabbed groups shown one at a time on phones/tablets (< lg), so the page is
// not one long scroll of every card. lg+ ignores this and renders every group
// as the normal grid (see the `lg:block` on each group section).
type DashboardMobileSection = 'overview' | 'performers' | 'inventory'
type DashboardMetricMap = Record<string, number | undefined>

interface AppUser {
  id?: EntityId
  username?: string
  email?: string
}

interface AppContextValue {
  t: TranslateFn
  fmtUSD: FormatMoneyFn
  fmtKHR: FormatMoneyFn
  settings?: { currency_usd_symbol?: string } | null
  navigateTo: NavigateFn
  user?: AppUser | null
  hasPermission: (key: string) => boolean
  can: (permissionKey: string, actionKey: string) => boolean
}

interface SyncContextValue {
  syncChannel?: {
    channel?: string
    reason?: string | null
    ts?: string | number
  } | null
}

interface DashboardProduct {
  id?: EntityId
  product_id?: EntityId
  product_name?: string
  name?: string
  category?: string
  unit?: string
  stock_quantity?: number
  low_stock_threshold?: number
  out_of_stock_threshold?: number
  qty_sold?: number
  revenue_usd?: number
  expiry_date?: string
  days_until_expiry?: number
  insightType?: string
  rank?: number
  [key: string]: unknown
}

interface DashboardCustomer {
  customer_name?: string
  sale_count?: number
  gross_revenue_usd?: number
  store_discount_usd?: number
  membership_discount_usd?: number
  total_refund_usd?: number
  net_revenue_usd?: number
  rank?: number
  [key: string]: unknown
}

interface DashboardSaleItem {
  name?: string
  product_name?: string
  qty?: number
  quantity?: number
  price?: number
  total?: number
}

interface DashboardSale {
  id?: EntityId
  receipt_number?: string
  created_at?: string
  sale_status?: string
  branch_name?: string
  customer_name?: string
  cashier_name?: string
  total?: number
  total_usd?: number
  total_khr?: number
  item_count?: number
  items?: DashboardSaleItem[]
  [key: string]: unknown
}

interface DashboardPeriodRow {
  date?: string
  period?: string
  revenue_usd?: number
  gross_sales_usd?: number
  discount_usd?: number
  item_discount_usd?: number
  total_discount_usd?: number
  tax_usd?: number
  delivery_usd?: number
  delivery_actual_cost_usd?: number
  delivery_actual_cost_count?: number
  delivery_sale_count?: number
  delivery_margin_usd?: number
  refund_usd?: number
  profit_usd?: number
  cost_usd?: number
  tx_count?: number
  count?: number
  [key: string]: unknown
}

interface DashboardPaymentRow {
  method?: string
  payment_method?: string
  revenue_usd?: number
  count?: number
  [key: string]: unknown
}

interface DashboardBranchRow {
  branch_id?: EntityId
  branch_name?: string
  revenue_usd?: number
  tx_count?: number
  count?: number
  [key: string]: unknown
}

interface DashboardHourRow {
  hour: number | string
  count?: number
  revenue_usd?: number
}

interface DashboardSummary {
  today_count: number
  today_total: number
  today_total_khr: number
  today_return_count: number
  today_return_usd: number
  all_total: number
  all_total_khr: number
  // Cost-derived: the Worker omits these for a caller without product_cost_view, so they are never defaulted to 0.
  cost_in?: number
  cost_out?: number
  cost_in_khr?: number
  cost_out_khr?: number
  product_count: number
  in_stock_count: number
  low_stock_count: number
  out_of_stock_count: number
  stock_value_usd?: number
  stock_value_khr?: number
  low_stock: DashboardProduct[]
  out_of_stock: DashboardProduct[]
  expiring_products: DashboardProduct[]
  expiring_count: number
  // UTC ISO time the stock figures above were computed by the Worker (they can be a few minutes old). Absent from an older Worker.
  stock_as_of?: string
  recent_sales: DashboardSale[]
  low_stock_preview_limit?: number
  out_of_stock_preview_limit?: number
  low_stock_preview_truncated?: boolean
  out_of_stock_preview_truncated?: boolean
  [key: string]: unknown
}

interface DashboardAnalytics {
  totals: DashboardMetricMap
  prevTotals: DashboardMetricMap
  periodReturns: DashboardMetricMap
  periodSupplierReturns: DashboardMetricMap
  periodData: DashboardPeriodRow[]
  /** Stock losses per period, only for a person who may see cost. */
  lossPeriods?: unknown
  byPayment: DashboardPaymentRow[]
  byBranch: DashboardBranchRow[]
  topProducts: DashboardProduct[]
  topProductsQty: DashboardProduct[]
  topCustomers: DashboardCustomer[]
  hourlyDist: DashboardHourRow[]
  [key: string]: unknown
}

interface DashboardFilterPrefs {
  version: 2
  rangeId: DashboardRangeId
  customStart: string
  customEnd: string
  customStartTime?: string
  customEndTime?: string
}

interface KpiDetail {
  id: string
  label: ReactNode
  value?: ReactNode
  sub?: ReactNode
  details?: Array<{ label: ReactNode; value: ReactNode }>
}

// Trimmed shape the "Recent imports" card needs from an import_jobs row --
// deliberately not the full serialized job (see serializeJob in
// importJobs.ts), just enough to list + open a report. Lists recent import
// files generally (not only ones with warnings) -- clicking a row opens
// the same report screen (ImportReportModal) either way.
interface ImportFileSummary {
  id: string
  type?: string | null
  status?: string | null
  warning_count?: number | null
  created_at?: string | null
  fileName?: string | null
}

interface DashboardApi {
  getDashboardStartup: (params: DashboardRangeQuery & { granularity: DashboardGranularity }) => Promise<unknown>
  getDashboardStockAlerts: (params: { state: DashboardStockAlertState; page: number; pageSize: number }) => Promise<unknown>
  getDashboardInsightList: (params: DashboardRangeQuery & { insight: DashboardInsightKind; branchId?: string }) => ReturnType<typeof getDashboardInsightList>
}

type DashboardExportModule = typeof import('./dashboardExport.ts')

const useApp = useAppHook as () => AppContextValue
const useSync = useSyncHook as () => SyncContextValue
const isBrokenLocalizedString = isBrokenLocalizedStringHook as (value: unknown) => boolean

// Summary and analytics are both halves of GET /api/dashboard/startup, which the Worker builds
// from the same dashboardSummary/dashboardAnalytics calls /api/dashboard and /api/analytics answer
// with. Loaders started together (re-activation, a sync refresh, Retry) share that one read through
// route()'s in-flight de-duplication of the same range key.
function startupHalf(data: unknown, half: 'summary' | 'analytics'): unknown {
  return data && typeof data === 'object' ? (data as Record<string, unknown>)[half] : undefined
}

function getDashboardApi(): DashboardApi {
  return { getDashboardStartup, getDashboardStockAlerts, getDashboardInsightList }
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

const DASHBOARD_FILTER_STORAGE_PREFIX = 'bos_dashboard_filters:'
const DASHBOARD_CHART_POINT_LIMIT = 180
const DASHBOARD_SUMMARY_TIMEOUT_MS = 30000
const DASHBOARD_ANALYTICS_TIMEOUT_MS = 30000
const DASHBOARD_STARTUP_TIMEOUT_MS = 30000
const DASHBOARD_STOCK_ALERT_PAGE_SIZE = 10
const DASHBOARD_STOCK_ALERT_SCROLL_THRESHOLD_PX = 64
const EMPTY_DASHBOARD_SUMMARY: DashboardSummary = {
  today_count: 0,
  today_total: 0,
  today_total_khr: 0,
  today_return_count: 0,
  today_return_usd: 0,
  all_total: 0,
  all_total_khr: 0,
  product_count: 0,
  in_stock_count: 0,
  low_stock_count: 0,
  out_of_stock_count: 0,
  low_stock: [],
  out_of_stock: [],
  expiring_products: [],
  expiring_count: 0,
  recent_sales: [],
}
const EMPTY_DASHBOARD_ANALYTICS: DashboardAnalytics = {
  totals: {},
  prevTotals: {},
  periodReturns: {},
  periodSupplierReturns: {},
  periodData: [],
  byPayment: [],
  byBranch: [],
  topProducts: [],
  topProductsQty: [],
  topCustomers: [],
  hourlyDist: [],
}
const DASHBOARD_INVENTORY_FOCUS_KEY = 'bos:dashboard:inventory-focus'

// Shared list-body sizing for the dashboard's list cards (recent sales, top
// products/customers, low/out of stock, expiry, branches, imports, payment).
// P6-7 (Sep 15, owner screenshots showed a misaligned "red line" under every
// card row): the previous Sep-1 rule let each card size to its own content
// and used items-start, so a short card's bottom border stopped short of a
// tall sibling's. The owner reversed that explicitly ("cut the sales length
// to match the analytics card... if the card went over, resize it, if the
// card did not reach, resize it"). The card grid rows now use items-stretch
// (CSS grid's default), so every card's outer box always matches the tallest
// sibling in its row -- a short card's border grows to meet it, a tall card's
// border stops there too. The list body itself keeps a compact min/max band
// (a low min floor so a short list stays short when its row is also short,
// a max + scroll so a very long list can't blow the row past a sane height)
// and flex-1 so it fills whatever height the stretched card ends up with.
const CARD_LIST_BODY = 'flex-1 min-h-[8rem] max-h-[16rem] overflow-y-auto'

// A card's list body is capped at CARD_LIST_BODY's max-height and scrolls in
// place, but scrolling inside a small tile is awkward on a phone -- so once a
// card's full list is longer than fits comfortably (same >5 threshold the
// Sales card already used), it also gets a "View more" row that opens the
// same list at full size in a float. One shared modal shell (not a second
// modal system) is reused by every card below instead of each pasting its
// own header/close/backdrop markup.
function DashboardListModal({ open, title, subtitle, closeLabel, onClose, children }: {
  open: boolean
  title: ReactNode
  subtitle?: ReactNode
  closeLabel: string
  onClose: () => void
  children: ReactNode
}) {
  if (!open || typeof document === 'undefined') return null
  return createPortal((
    <div className="modal-viewport-safe window-close-room fixed inset-0 z-[1040] flex items-end justify-center bg-black/50 p-0 sm:items-center sm:p-4" onClick={onClose}>
      <div className="modal-panel-safe window-close-above flex w-full flex-col rounded-t-2xl bg-white shadow-2xl dark:bg-gray-800 sm:max-w-lg sm:rounded-2xl pb-[env(safe-area-inset-bottom)] sm:pb-0" onClick={(event) => event.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-gray-200 p-4 dark:border-gray-700">
          <div className="min-w-0">
            <h2 className="font-bold text-gray-900 dark:text-white">{title}</h2>
            {subtitle ? <div className="mt-0.5 text-xs text-gray-400">{subtitle}</div> : null}
          </div>
          <button type="button" onClick={onClose} className="window-close" aria-label={closeLabel} title={closeLabel}><X className="h-5 w-5" aria-hidden="true" /></button>
        </div>
        <div className="modal-scroll divide-y divide-gray-100 dark:divide-gray-700">{children}</div>
      </div>
    </div>
  ), document.body)
}

// P11-16: the shared body for a "View more" float once it fetches its own
// real full list (see loadInsightList) instead of replaying the card's
// truncated preview array. One shell handles the loading/error/empty states
// so each of the four call sites below only supplies how to render a row.
function DashboardInsightListBody<T>({ state, translateOr, renderRow, emptyLabel }: {
  state: { items: unknown[]; truncated: boolean; loading: boolean; error: string } | undefined
  translateOr: (key: string, fallback: string, khmerFallback?: string) => string
  renderRow: (item: T, index: number) => ReactNode
  emptyLabel: string
}) {
  if (state?.error) {
    return <div role="alert" className={`${loadErrorClass(state.error)} mx-4 my-4 text-center`}>{state.error}</div>
  }
  if (!state || (state.loading && state.items.length === 0)) {
    return <div className="px-4 py-6 text-center text-sm text-gray-400">{translateOr('loading', 'Loading...')}</div>
  }
  if (state.items.length === 0) {
    return <div className="px-4 py-6 text-center text-sm text-gray-400">{emptyLabel}</div>
  }
  return (
    <>
      {(state.items as T[]).map((item, i) => renderRow(item, i))}
      {state.truncated
        ? <div className="px-4 py-2 text-center text-xs text-gray-400">{translateOr('insight_list_truncated', 'Showing the first results only -- narrow the date range for the rest.')}</div>
        : null}
    </>
  )
}

// Footer row shown at the bottom of a list card once its list is longer than
// the compact CARD_LIST_BODY comfortably shows. mt-auto pins it to the
// card's stretched bottom edge (see items-stretch on the grid rows) instead
// of trailing right after a short list with blank space under it.
function DashboardViewMoreFooter({ show, translateOr, onClick }: {
  show: boolean
  translateOr: (key: string, fallback: string, khmerFallback?: string) => string
  onClick: () => void
}) {
  if (!show) return null
  return (
    <div className="relative z-10 mt-auto border-t border-gray-100 px-4 py-2 dark:border-gray-700">
      <button type="button" onClick={onClick} className="relative z-10 w-full py-0.5 text-xs font-medium text-blue-600 hover:underline dark:text-blue-400">{translateOr('view_more', 'View more')}</button>
    </div>
  )
}

function getDashboardFilterStorageKey(user?: AppUser | null): string {
  const userKey = user?.id ?? user?.username ?? user?.email
  return userKey == null || String(userKey).trim() === '' ? '' : `${DASHBOARD_FILTER_STORAGE_PREFIX}${userKey}`
}

function todayDashboardFilterPrefs(): DashboardFilterPrefs {
  return { version: 2, rangeId: 'today', customStart: '', customEnd: '' }
}

function validDashboardCustomDates(start: unknown, end: unknown): boolean {
  const valid = (value: unknown): value is string => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
    const parsed = new Date(`${value}T00:00:00.000Z`)
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
      && value >= '1970-01-01' && value <= '2999-12-31'
  }
  return valid(start) && valid(end) && start <= end
}

function readDashboardFilterPrefs(storageKey: string): DashboardFilterPrefs {
  if (typeof window === 'undefined' || !storageKey) return todayDashboardFilterPrefs()
  try {
    const parsed = JSON.parse(window.localStorage.getItem(storageKey) || 'null')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return todayDashboardFilterPrefs()
    const rangeId = normalizeDashboardRangeId(parsed.rangeId)
    if (!rangeId || (parsed.version !== undefined && parsed.version !== 2)) return todayDashboardFilterPrefs()
    // Legacy custom dates may have been written automatically for Today;
    // legacy empty dates cannot prove an intentional All-time selection.
    if (parsed.version !== 2 && (rangeId === 'all' || rangeId === 'custom')) return todayDashboardFilterPrefs()
    if (rangeId === 'custom') {
      if (!validDashboardCustomDates(parsed.customStart, parsed.customEnd)) return todayDashboardFilterPrefs()
      const startTime = parsed.customStartTime ?? ''
      const endTime = parsed.customEndTime ?? ''
      if (typeof startTime !== 'string' || typeof endTime !== 'string') return todayDashboardFilterPrefs()
      dashboardRangeQuery({ startDate: parsed.customStart, endDate: parsed.customEnd, startTime, endTime })
      return { version: 2, rangeId, customStart: parsed.customStart, customEnd: parsed.customEnd, customStartTime: startTime, customEndTime: endTime }
    }
    return { version: 2, rangeId, customStart: '', customEnd: '' }
  } catch {
    return todayDashboardFilterPrefs()
  }
}

function downsampleChartRows(rows: DashboardPeriodRow[] = [], limit = DASHBOARD_CHART_POINT_LIMIT): DashboardPeriodRow[] {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : []
  if (list.length <= limit) return list
  const step = Math.ceil(list.length / limit)
  const sampled: DashboardPeriodRow[] = []
  for (let index = 0; index < list.length; index += 1) {
    if (index === 0 || index === list.length - 1 || index % step === 0) sampled.push(list[index])
  }
  return sampled
}

function normalizeDashboardRangeId(rangeId: unknown): DashboardRangeId | null {
  if (rangeId === 'custom') return rangeId
  return STATS_PRESETS.find(preset => preset.id === rangeId)?.id ?? null
}

function resolveDashboardFilterRange(prefs: DashboardFilterPrefs | null): DateTimeRange {
  if (!prefs) {
    const today = todayStr()
    return { startDate: today, endDate: today, startTime: '', endTime: '' }
  }
  if (prefs.rangeId === 'custom') {
    return { startDate: prefs.customStart, endDate: prefs.customEnd, startTime: prefs.customStartTime || '', endTime: prefs.customEndTime || '' }
  }
  const preset = statsPresetRange(prefs.rangeId)
  return { ...preset, startTime: '', endTime: '' }
}

function dashboardPrefsForSelection(nextRange: DateTimeRange, source: DashboardRangeId = 'custom'): DashboardFilterPrefs | null {
  if (!normalizeDashboardRangeId(source)) return null
  if (source === 'custom') {
    if (!validDashboardCustomDates(nextRange.startDate, nextRange.endDate)) return null
    try { dashboardRangeQuery(nextRange) } catch { return null }
    return { version: 2, rangeId: 'custom', customStart: nextRange.startDate, customEnd: nextRange.endDate, customStartTime: nextRange.startTime || '', customEndTime: nextRange.endTime || '' }
  }
  return { version: 2, rangeId: source, customStart: '', customEnd: '' }
}

function compactDashboardMetaParts(parts: unknown[] = []): string[] {
  return parts
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter((part) => part && part !== '-' && part !== '--')
}

function getDashboardSaleItemCount(sale: DashboardSale): number {
  const explicit = Number(sale.item_count)
  if (Number.isFinite(explicit) && explicit >= 0) return explicit
  return (Array.isArray(sale.items) ? sale.items : []).reduce((total, item) => {
    const quantity = Number(item.quantity ?? item.qty ?? 1)
    return total + (Number.isFinite(quantity) ? Math.max(0, quantity) : 0)
  }, 0)
}

function ChartFallback({ className = 'h-52' }: { className?: string }) {
  return (
    <div className={`${className} rounded-2xl border border-slate-200 bg-slate-50/70 dark:border-slate-700 dark:bg-slate-800/50`} />
  )
}

// Owner rule: 24-hour clock everywhere ("17:00", never "5 PM").
function formatDashboardHourLabel(hourValue: unknown): string {
  const hour = ((Number(hourValue) % 24) + 24) % 24
  return `${String(hour).padStart(2, '0')}:00`
}

function PaymentMethodCard({ analytics, analyticsPending, analyticsUnavailable, analyticsError, translateOr, fmtUSD, onOpen }: {
  analytics: DashboardAnalytics | null
  analyticsPending: boolean
  analyticsUnavailable: boolean
  analyticsError: string
  translateOr: (key: string, fallback: string, khmerFallback?: string) => string
  fmtUSD: FormatMoneyFn
  onOpen: (payment: DashboardPaymentRow) => void
}) {
  const payments = analytics?.byPayment || []
  const total = payments.reduce((sum, row) => sum + (row.revenue_usd || 0), 0)
  // Same ramp DonutChart paints its wedges with, so each legend dot lines up
  // with its ring slice.
  const colors = ['#2563eb', '#16a34a', '#ea580c', '#7c3aed', '#dc2626', '#0891b2', '#0f766e']
  return (
    <div className="card flex flex-col p-3 sm:p-4">
      <h2 className="mb-2 text-base font-semibold text-gray-900 dark:text-white">{translateOr('payment_method', 'Payment Method', 'វិធីទូទាត់')}</h2>
      {analyticsPending ? <div className="h-28 animate-pulse rounded-xl bg-gray-100 dark:bg-gray-700" /> : analyticsUnavailable ? (
        <div className="flex h-28 items-center justify-center rounded-xl border border-amber-200 bg-amber-50/60 px-3 text-center text-xs text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/20 dark:text-amber-100">{analyticsError || 'Analytics unavailable for this range.'}</div>
      ) : !payments.length ? (
        <p className="flex flex-1 items-center justify-center py-8 text-center text-xs text-gray-400">{translateOr('no_data', 'No data found', 'រកមិនឃើញទិន្នន័យ')}</p>
      ) : (
        // A SINGLE legend, beside the ring (donut left, detail right). The card
        // used to draw the ring's own legend AND a second list under it -- the
        // same data twice (user: "showing two sets of same data"). This keeps
        // one richer legend: dot, method, collected amount, share %, and count.
        <div className="flex flex-1 flex-col items-center gap-3 sm:flex-row sm:items-center">
          <div className="w-full max-w-[8.5rem] shrink-0">
            <Suspense fallback={<ChartFallback className="h-28" />}>
              <DonutChart data={payments} valueKey="revenue_usd" showLegend={false} />
            </Suspense>
          </div>
          <div className="min-h-0 w-full min-w-0 flex-1 space-y-0.5 self-stretch overflow-y-auto sm:max-h-44">
            {payments.map((payment, index) => {
              const percent = total > 0 ? ((payment.revenue_usd || 0) / total * 100).toFixed(1) : '0.0'
              return (
                // min-w-0 on both the legend column above and this row lets the
                // method label truncate and keeps the (shrink-0) amount/%/count
                // cluster pinned inside the card. Without it the flex column kept
                // its content's intrinsic width and the numbers bled past the
                // card's right edge on the narrow 1/3-width dashboard tile
                // (user: "the legend is being over bounds"). Cluster tightened
                // (gap-1, tabular-nums, smaller %/count) to compact the space.
                <button key={`${payment.payment_method || payment.method || 'payment'}-${index}`} type="button" onClick={() => onOpen(payment)} className="flex w-full min-w-0 items-center justify-between gap-2 rounded-lg px-1.5 py-1 text-left text-xs transition hover:bg-slate-50 dark:hover:bg-slate-800/50">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <div className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: colors[index % colors.length] }} />
                    <span className="detail-scroll-text text-gray-600 dark:text-gray-400">{payment.payment_method || payment.method}</span>
                  </div>
                  <div className="flex shrink-0 items-baseline gap-1 whitespace-nowrap text-right tabular-nums">
                    <span className="font-semibold text-gray-900 dark:text-white">{fmtUSD(payment.revenue_usd || 0)}</span>
                    <span className="text-[11px] text-gray-500 dark:text-gray-400">{percent}%</span>
                    <span className="text-[11px] text-gray-400">({payment.count})</span>
                  </div>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

function RecentSalesCard({ summary, t, translateOr, fmtUSD, fmtKHR, formatStatus, onOpenSale, onViewMore }: {
  summary: DashboardSummary | null
  t: TranslateFn
  translateOr: (key: string, fallback: string, khmerFallback?: string) => string
  fmtUSD: FormatMoneyFn
  fmtKHR: FormatMoneyFn
  formatStatus: (sale: DashboardSale) => string
  onOpenSale: (sale: DashboardSale) => void
  onViewMore: () => void
}) {
  const sales = summary?.recent_sales || []
  return (
    <div className="card flex flex-col">
      <div className="border-b border-gray-100 px-3 py-2.5 sm:px-4 dark:border-gray-700"><h2 className="font-semibold text-gray-900 dark:text-white">{t('sales') || 'Sales'}</h2></div>
      <div className={`divide-y divide-gray-100 dark:divide-gray-700 ${CARD_LIST_BODY}`}>
        {!sales.length ? <p className="p-4 text-center text-sm text-gray-400">{translateOr('no_data', 'No data found', 'រកមិនឃើញទិន្នន័យ')}</p> : sales.map((sale) => (
          <button key={sale.id} type="button" className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left transition hover:bg-slate-50 dark:hover:bg-slate-800/50 sm:px-4" onClick={() => onOpenSale(sale)}>
            <div className="min-w-0"><p className="detail-scroll-text text-sm font-medium text-gray-700 dark:text-gray-300">{sale.receipt_number}</p><p className="detail-scroll-text text-xs text-gray-400">{compactDashboardMetaParts([fmtTime(sale.created_at), sale.branch_name, sale.customer_name || t('walk_in') || 'General']).join(' | ')}</p></div>
            <div className="shrink-0 text-right"><div className="flex items-baseline justify-end gap-1 whitespace-nowrap"><span className="font-semibold text-green-600">{fmtUSD(sale.total_usd || sale.total || 0)}</span>{(sale.total_khr || 0) > 0 ? <span className="text-[10px] text-gray-400">{fmtKHR(sale.total_khr || 0)}</span> : null}</div><div className={`mt-1 inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${getDashboardSaleTone(sale)}`}>{formatStatus(sale)}</div></div>
          </button>
        ))}
      </div>
      <DashboardViewMoreFooter show={sales.length > 5} translateOr={translateOr} onClick={onViewMore} />
    </div>
  )
}

function BranchPerformanceCard({ analytics, analyticsPending, analyticsUnavailable, analyticsError, t, translateOr, fmtUSD, onOpen, onViewMore }: {
  analytics: DashboardAnalytics | null
  analyticsPending: boolean
  analyticsUnavailable: boolean
  analyticsError: string
  t: TranslateFn
  translateOr: (key: string, fallback: string, khmerFallback?: string) => string
  fmtUSD: FormatMoneyFn
  onOpen: (branch: DashboardBranchRow) => void
  onViewMore: () => void
}) {
  const all = analytics?.byBranch || []
  const colors = ['#2563eb', '#16a34a', '#ea580c', '#7c3aed', '#0891b2']
  const maxRevenue = Math.max(...all.map((branch) => branch.revenue_usd || 0), 0.01)
  return <div className="card flex flex-col p-3 sm:p-4">
    <h2 className="mb-2 text-base font-semibold text-gray-900 dark:text-white">{t('branch_performance')}</h2>
    {analyticsPending ? <div className="h-28 animate-pulse rounded-xl bg-gray-100 dark:bg-gray-700" /> : analyticsUnavailable ? <div className="flex h-28 items-center justify-center rounded-xl border border-amber-200 bg-amber-50/60 px-3 text-center text-xs text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/20 dark:text-amber-100">{analyticsError || 'Analytics unavailable for this range.'}</div> : (
      <>
        <div className={`space-y-1 ${CARD_LIST_BODY}`}>
          {!all.length ? <p className="py-4 text-center text-xs text-gray-400">{translateOr('no_data', 'No data found', 'រកមិនឃើញទិន្នន័យ')}</p> : all.map((branch, index) => {
            const percent = ((branch.revenue_usd || 0) / maxRevenue * 100).toFixed(0)
            return <button key={`${branch.branch_id || branch.branch_name || 'branch'}-${index}`} type="button" onClick={() => onOpen(branch)} className="block w-full rounded-xl px-2 py-1.5 text-left transition hover:bg-slate-50 dark:hover:bg-slate-800/50"><div className="mb-0.5 flex justify-between text-xs"><span className="max-w-28 detail-scroll-text text-gray-600 dark:text-gray-400">{branch.branch_name}</span><span className="font-medium text-gray-900 dark:text-white">{fmtUSD(branch.revenue_usd || 0)}</span></div><div className="h-2 overflow-hidden rounded-full bg-gray-100 dark:bg-gray-700"><div className="h-full rounded-full" style={{ width: `${percent}%`, background: colors[index % colors.length] }} /></div><div className="mt-0.5 text-right text-xs text-gray-400">{branch.count} {t('sale')}</div></button>
          })}
        </div>
        <DashboardViewMoreFooter show={all.length > 5} translateOr={translateOr} onClick={onViewMore} />
      </>
    )}
  </div>
}

function ExpiryAlertsCard({ summary, translateOr, onOpen, onViewMore }: {
  summary: DashboardSummary | null
  translateOr: (key: string, fallback: string, khmerFallback?: string) => string
  onOpen: (item: DashboardProduct) => void
  onViewMore: () => void
}) {
  const items = summary?.expiring_products || []
  return <div className="card flex flex-col">
    <div className="flex items-center justify-between border-b border-gray-100 px-3 py-2.5 sm:px-4 dark:border-gray-700"><h2 className="font-semibold text-gray-900 dark:text-white">{translateOr('product_expiry_alerts', 'Expiry alerts', 'ការជូនដំណឹងផុតកំណត់')}</h2>{Number(summary?.expiring_count || 0) > 0 ? <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:bg-amber-900/30 dark:text-amber-300">{summary?.expiring_count}</span> : null}</div>
    <div className={`divide-y divide-gray-100 dark:divide-gray-700 ${CARD_LIST_BODY}`}>{!items.length ? <p className="p-4 text-center text-sm text-gray-400">{translateOr('no_data', 'No data found', 'រកមិនឃើញទិន្នន័យ')}</p> : items.map((item) => <button key={item.id} type="button" onClick={() => onOpen(item)} className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left transition hover:bg-slate-50 dark:hover:bg-slate-800/50 sm:px-4"><p className="min-w-0 break-words text-[13px] leading-4 text-gray-700 dark:text-gray-300 sm:text-sm">{item.name}</p><span className={`shrink-0 ${Number(item.days_until_expiry || 0) < 0 ? 'badge-red' : 'badge-yellow'}`}>{item.expiry_date}</span></button>)}</div>
    <DashboardViewMoreFooter show={items.length > 5} translateOr={translateOr} onClick={onViewMore} />
  </div>
}

// Shared between BestHourCard and the dashboard's own "View more" float so
// both agree on the exact same ranked list -- a single source of truth
// instead of two copies of the merge/sort logic drifting apart.
function computeDashboardBusyHours(analytics: DashboardAnalytics | null): DashboardHourRow[] {
  const hourly = analytics?.hourlyDist || []
  // The backend already emits UTC+7 business-hour buckets. Applying the
  // offset again here moved every value seven hours forward on the chart.
  const merged: Record<number, DashboardHourRow> = {}
  hourly.forEach((hour) => {
    const localHour = ((Number.parseInt(String(hour.hour), 10) % 24) + 24) % 24
    if (!merged[localHour]) merged[localHour] = { hour: localHour, count: 0, revenue_usd: 0 }
    merged[localHour].count = (merged[localHour].count || 0) + (Number(hour.count) || 0)
    merged[localHour].revenue_usd = (merged[localHour].revenue_usd || 0) + (Number.parseFloat(String(hour.revenue_usd || 0)) || 0)
  })
  return Object.values(merged).filter((hour) => (hour.count || 0) > 0).sort((left, right) => (right.count || 0) - (left.count || 0))
}

function BestHourCard({ analytics, analyticsPending, analyticsUnavailable, analyticsError, t, translateOr, fmtUSD, onOpenHour, onViewMore }: {
  analytics: DashboardAnalytics | null
  analyticsPending: boolean
  analyticsUnavailable: boolean
  analyticsError: string
  t: TranslateFn
  translateOr: (key: string, fallback: string, khmerFallback?: string) => string
  fmtUSD: FormatMoneyFn
  onOpenHour: (hour: DashboardHourRow, rank?: number | null) => void
  onViewMore: () => void
}) {
  const hourly = analytics?.hourlyDist || []
  const merged: Record<number, DashboardHourRow> = {}
  hourly.forEach((hour) => {
    const localHour = ((Number.parseInt(String(hour.hour), 10) % 24) + 24) % 24
    if (!merged[localHour]) merged[localHour] = { hour: localHour, count: 0, revenue_usd: 0 }
    merged[localHour].count = (merged[localHour].count || 0) + (Number(hour.count) || 0)
    merged[localHour].revenue_usd = (merged[localHour].revenue_usd || 0) + (Number.parseFloat(String(hour.revenue_usd || 0)) || 0)
  })
  const maxCount = Math.max(...Object.values(merged).map((hour) => hour.count || 0), 1)
  const allHours = Array.from({ length: 24 }, (_, hour) => merged[hour] || { hour, count: 0, revenue_usd: 0 })
  // Same merge, so this stays the same ranked list the "View more" float
  // (computeDashboardBusyHours) shows -- one merge computed once, not two
  // copies that could drift.
  const busyHours = Object.values(merged).filter((hour) => (hour.count || 0) > 0).sort((left, right) => (right.count || 0) - (left.count || 0))
  return <div className="card flex flex-col p-3 sm:p-4">
    <div className="mb-2 flex items-center justify-between gap-2"><h2 className="text-base font-semibold text-gray-900 dark:text-white">{t('best_hour')}</h2><span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">{translateOr('tap_to_view', 'Tap to view')}</span></div>
    {analyticsPending ? <div className="h-28 animate-pulse rounded-xl bg-gray-100 dark:bg-gray-700" /> : analyticsUnavailable ? <div className="flex h-28 items-center justify-center rounded-xl border border-amber-200 bg-amber-50/60 px-3 text-center text-xs text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/20 dark:text-amber-100">{analyticsError || 'Analytics unavailable for this range.'}</div> : <>
      <div className="relative mb-3"><div className="grid gap-px" style={{ gridTemplateColumns: 'repeat(24,1fr)' }}>{allHours.map((hour) => { const opacity = (hour.count || 0) === 0 ? 0.06 : 0.12 + (hour.count || 0) / maxCount * 0.88; return <button key={hour.hour} type="button" title={`${String(hour.hour).padStart(2, '0')}:00 - ${hour.count} ${t('sale')}(s), ${fmtUSD(hour.revenue_usd)}`} aria-label={`${translateOr('best_hour', 'Best hour')} ${formatDashboardHourLabel(hour.hour)}`} className="rounded-sm transition hover:ring-2 hover:ring-blue-300 dark:hover:ring-blue-700" style={{ height: 40, background: `rgba(37,99,235,${opacity.toFixed(2)})` }} onClick={() => onOpenHour(hour, busyHours.findIndex((item) => item.hour === hour.hour) + 1 || null)} /> })}</div><div className="relative mt-1 flex h-[18px] text-[11px] font-medium text-gray-400">{[0, 6, 12, 18, 23].map((hour) => <span key={hour} className="absolute" style={{ left: `${hour / 23 * 100}%`, transform: 'translateX(-50%)' }}>{formatDashboardHourLabel(hour).replace(' ', '')}</span>)}</div></div>
      <div className={`space-y-1 ${CARD_LIST_BODY}`}>{!busyHours.length ? <p className="text-center text-xs text-gray-400">{translateOr('no_data', 'No data found', 'រកមិនឃើញទិន្នន័យ')}</p> : busyHours.map((hour, index) => <button key={hour.hour} type="button" className="flex w-full items-center justify-between rounded-xl border border-gray-100 bg-gray-50 px-3 py-2 text-left transition hover:border-blue-200 hover:bg-blue-50/60 dark:border-gray-700 dark:bg-gray-900/40 dark:hover:border-blue-800 dark:hover:bg-blue-950/20" onClick={() => onOpenHour(hour, index + 1)}><div><div className="text-sm font-semibold text-gray-800 dark:text-gray-100">{`#${index + 1} ${formatDashboardHourLabel(hour.hour)}`}</div><div className="text-[11px] text-gray-500 dark:text-gray-400">{String(hour.hour).padStart(2, '0')}:00 - {String((Number(hour.hour) + 1) % 24).padStart(2, '0')}:00</div></div><div className="text-right"><div className="text-sm font-semibold text-gray-900 dark:text-white">{hour.count} {t('sale')}{hour.count !== 1 ? 's' : ''}</div><div className="text-[11px] text-green-600 dark:text-green-400">{fmtUSD(hour.revenue_usd)}</div></div></button>)}</div>
      <DashboardViewMoreFooter show={busyHours.length > 5} translateOr={translateOr} onClick={onViewMore} />
    </>}
  </div>
}

// Requires only keys the Worker sends to EVERY role that may open the Dashboard. stock_value_usd is deliberately not one of them:
// compat.ts mounts acquisitionCostResponses on /dashboard/*, which removes it (with cost_in, cost_out and the *_khr twins) for a
// caller without product_cost_view, so requiring it made the seeded Manager's Dashboard fail as "incomplete summary data".
function isDashboardSummaryPayload(value: unknown): value is DashboardSummary {
  if (!value || typeof value !== 'object') return false
  const payload = value as Partial<DashboardSummary>
  return (
    Number.isFinite(Number(payload.product_count))
    && Number.isFinite(Number(payload.today_count))
    && Number.isFinite(Number(payload.expiring_count))
    && Array.isArray(payload.recent_sales)
    && Array.isArray(payload.low_stock)
    && Array.isArray(payload.out_of_stock)
    && Array.isArray(payload.expiring_products)
  )
}

function isDashboardAnalyticsPayload(value: unknown): value is DashboardAnalytics {
  if (!value || typeof value !== 'object') return false
  const payload = value as Partial<DashboardAnalytics>
  const totals = payload.totals as DashboardMetricMap | undefined
  return (
    Boolean(totals && typeof totals === 'object')
    && Number.isFinite(Number(totals?.revenue_usd))
    && Number.isFinite(Number(totals?.tx_count))
    && Array.isArray(payload.periodData)
    && Array.isArray(payload.byPayment)
    && Array.isArray(payload.byBranch)
    && Array.isArray(payload.topProducts)
    && Array.isArray(payload.topProductsQty)
    && Array.isArray(payload.topCustomers)
    && Array.isArray(payload.hourlyDist)
  )
}

function normalizeDashboardSummaryPayload(value: unknown): DashboardSummary | null {
  if (!value || typeof value !== 'object') return null
  const payload = value as Partial<DashboardSummary>
  return {
    ...EMPTY_DASHBOARD_SUMMARY,
    ...payload,
    low_stock: Array.isArray(payload.low_stock) ? payload.low_stock : [],
    out_of_stock: Array.isArray(payload.out_of_stock) ? payload.out_of_stock : [],
    expiring_products: Array.isArray(payload.expiring_products) ? payload.expiring_products : [],
    recent_sales: Array.isArray(payload.recent_sales) ? payload.recent_sales : [],
  }
}

function normalizeDashboardAnalyticsPayload(value: unknown): DashboardAnalytics | null {
  if (!value || typeof value !== 'object') return null
  const payload = value as Partial<DashboardAnalytics>
  return {
    ...EMPTY_DASHBOARD_ANALYTICS,
    ...payload,
    totals: payload.totals && typeof payload.totals === 'object' ? payload.totals : {},
    prevTotals: payload.prevTotals && typeof payload.prevTotals === 'object' ? payload.prevTotals : {},
    periodReturns: payload.periodReturns && typeof payload.periodReturns === 'object' ? payload.periodReturns : {},
    periodSupplierReturns: payload.periodSupplierReturns && typeof payload.periodSupplierReturns === 'object' ? payload.periodSupplierReturns : {},
    periodData: Array.isArray(payload.periodData) ? payload.periodData : [],
    byPayment: Array.isArray(payload.byPayment) ? payload.byPayment : [],
    byBranch: Array.isArray(payload.byBranch) ? payload.byBranch : [],
    topProducts: Array.isArray(payload.topProducts) ? payload.topProducts : [],
    topProductsQty: Array.isArray(payload.topProductsQty) ? payload.topProductsQty : [],
    topCustomers: Array.isArray(payload.topCustomers) ? payload.topCustomers : [],
    hourlyDist: Array.isArray(payload.hourlyDist) ? payload.hourlyDist : [],
  }
}

export default function Dashboard() {
  const { t, fmtUSD, fmtKHR, navigateTo, user, hasPermission, can, settings } = useApp()
  // The payment-method and branch cards are split rows: 4 places so they add up to
  // the window figure exactly (owner, 13 Oct 2026); the headline KPI cards keep cents.
  const usdSymbol = String(settings?.currency_usd_symbol || '$')
  const fmtSplitUsd = useCallback((value: unknown): string => formatUsd4(Number(value) || 0, usdSymbol), [usdSymbol])
  // Settings > Stock Alerts -- the number the low-stock card's rows were
  // judged by, shown in the drill panel and carried into the export.
  const lowStockConfig = useLowStockConfig()
  const { syncChannel } = useSync()
  const isActive = useIsPageActive('dashboard')
  const isKhmer = /[\u1780-\u17FF]/.test(t('cancel') || '')
  const translateOr = useCallback((key: string, fallbackEn: string, fallbackKm = fallbackEn): string => {
    const value = t(key)
    if (value && value !== key && !isBrokenLocalizedString(value)) return value
    const safeKm = fallbackKm && !isBrokenLocalizedString(fallbackKm) ? fallbackKm : fallbackEn
    return isKhmer ? safeKm : fallbackEn
  }, [isKhmer, t])
  const exportLabel = translateOr('export', 'Export')
  const refreshLabel = translateOr('refresh', 'Refresh')
  // The 5 detail-drawer close buttons below (recent sales, sale detail,
  // product detail, customer detail, KPI detail) were hardcoded "Close" in
  // English, bypassing i18n entirely -- same bug class as the icon-only
  // close buttons fixed app-wide in Part 124 (see progress.md), just a
  // text-button variant that grep missed there. One shared label, same
  // `close` key already used everywhere else in the app.
  const closeLabel = translateOr('close', 'Close')
  const dashboardFilterStorageKey = useMemo(() => getDashboardFilterStorageKey(user), [user?.email, user?.id, user?.username])
  const initialFilterPrefs = useMemo(
    () => readDashboardFilterPrefs(dashboardFilterStorageKey),
    [dashboardFilterStorageKey],
  )

  // Small-screen section chips. Labels use translateOr (the same guarded-
  // fallback path uses) so no lang-pack edit is needed: 'overview'
  // and 'inventory' reuse existing pack keys, and the "top performers" chip
  // carries its own English + Khmer fallback inline.
  const MOBILE_SECTIONS: Array<{ id: DashboardMobileSection; label: string }> = [
    { id: 'overview',   label: translateOr('overview', 'Overview', 'ទិដ្ឋភាពរួម') },
    { id: 'performers', label: translateOr('dashboard_group_performers', 'Top performers', 'ការលក់កំពូល') },
    { id: 'inventory',  label: translateOr('dashboard_group_inventory', 'Inventory & activity', 'ស្តុក និងសកម្មភាព') },
  ]

  const [summarySnapshot, setSummary] = useState<{ scope: string; data: DashboardSummary } | null>(null)
  const [analyticsSnapshot, setAnalytics] = useState<{ scope: string; data: DashboardAnalytics } | null>(null)
  const [loading, setLoading]     = useState(true)
  const [aLoading, setALoading]   = useState(true)
  const [silentRefresh, setSilentRefresh] = useState(false)
  const [summaryError, setSummaryError] = useState('')
  const [analyticsError, setAnalyticsError] = useState('')
  // The shared preset rail and custom picker both write these dates. A new
  // user starts on TODAY; a saved all-time range deliberately restores as two
  // empty endpoints. The range governs the flow cards only; stock and alert
  // cards stay catalog-wide whatever the range (see compat.ts).
  const [filterSelection, setFilterSelection] = useState(() => ({ storageKey: dashboardFilterStorageKey, prefs: initialFilterPrefs }))
  // Account changes resolve synchronously, before either the first request or
  // persistence effect can reuse the previous account's selection.
  const filterPrefs = filterSelection.storageKey === dashboardFilterStorageKey ? filterSelection.prefs : initialFilterPrefs
  const businessDay = todayStr()
  const dashboardRange = useMemo(() => resolveDashboardFilterRange(filterPrefs), [filterPrefs, businessDay])
  const customStart = dashboardRange.startDate
  const customEnd = dashboardRange.endDate
  const rangeQuery = useMemo(() => dashboardRangeQuery(dashboardRange), [dashboardRange])
  const dashboardScope = `${dashboardFilterStorageKey}:${JSON.stringify(rangeQuery)}`
  const dashboardScopeRef = useRef(dashboardScope)
  const loadingScopeRef = useRef(dashboardScope)
  const rangePending = loadingScopeRef.current !== dashboardScope
  dashboardScopeRef.current = dashboardScope
  // Mask old-window values synchronously; effects must not relabel old totals
  // or exported figures while a new interval is loading.
  const summary = summarySnapshot?.scope === dashboardScope ? summarySnapshot.data : null
  const analytics = analyticsSnapshot?.scope === dashboardScope ? analyticsSnapshot.data : null
  // One active branch makes a branch comparison noise; a range that really
  // holds sales from two branches (the retired one included) keeps it. Decided
  // from the branch rows and the data, never from a name or a flag.
  const branchRows = useBranchRows()
  const showBranchPerformance = showsBranchComparison(branchRows, analytics?.byBranch?.length ?? 0)
  // The card it replaces: with one branch the totals are that branch's, so say which.
  const soleBranchName = showBranchPerformance ? '' : String(soleActiveBranch(branchRows)?.name || '')
  const [activeChart, setActiveChart] = useState<DashboardChartMode>('revenue')
  const [topMode, setTopMode]         = useState<DashboardTopMode>('revenue')
  const [customerDetail, setCustomerDetail]     = useState<DashboardCustomer | null>(null)
  const [productDetail, setProductDetail]       = useState<DashboardProduct | null>(null)
  const [lowStockRows, setLowStockRows] = useState<DashboardProduct[]>([])
  const [outOfStockRows, setOutOfStockRows] = useState<DashboardProduct[]>([])
  const [lowStockPage, setLowStockPage] = useState(0)
  const [outOfStockPage, setOutOfStockPage] = useState(0)
  const [lowStockHasMore, setLowStockHasMore] = useState(false)
  const [outOfStockHasMore, setOutOfStockHasMore] = useState(false)
  const [lowStockLoadingMore, setLowStockLoadingMore] = useState(false)
  const [outOfStockLoadingMore, setOutOfStockLoadingMore] = useState(false)
  const [lowStockLoadError, setLowStockLoadError] = useState('')
  const [outOfStockLoadError, setOutOfStockLoadError] = useState('')
  // Every list card fills its row height and scrolls in place (see
  // CARD_LIST_BODY); a card whose full list is longer than that still needs
  // a comfortable way to see the rest, so each in-memory list card also gets
  // a "View more" float, same as the recentSalesOpen pattern below (P6-7,
  // owner: "do like sale ... click on view to open a float to show even
  // more"). Reused through the single DashboardListModal shell.
  const [recentSalesOpen, setRecentSalesOpen]   = useState(false)
  const [recentSaleDetail, setRecentSaleDetail] = useState<DashboardSale | null>(null)
  const [topProductsListOpen, setTopProductsListOpen] = useState(false)
  const [topCustomersListOpen, setTopCustomersListOpen] = useState(false)
  const [branchPerformanceListOpen, setBranchPerformanceListOpen] = useState(false)
  const [expiryAlertsListOpen, setExpiryAlertsListOpen] = useState(false)
  const [bestHourListOpen, setBestHourListOpen] = useState(false)
  const [recentImportsListOpen, setRecentImportsListOpen] = useState(false)
  const [recentImportFiles, setRecentImportFiles] = useState<ImportFileSummary[]>([])
  const [recentImportFilesLoading, setRecentImportFilesLoading] = useState(true)
  const [importReportJobId, setImportReportJobId] = useState<string | null>(null)
  const [exportChoicesOpen, setExportChoicesOpen] = useState(false)
  // Which card group the small-screen switcher is showing (ignored at lg+,
  // where every group renders together). Defaults to the overview group so a
  // phone opens on the chart + recent sales rather than an empty pane.
  const [mobileSection, setMobileSection] = useState<DashboardMobileSection>('overview')
  const summaryRequestRef = useRef(0)
  const analyticsRequestRef = useRef(0)
  const startupRequestRef = useRef(0)
  const refreshRequestRef = useRef(0)
  const lowStockRequestRef = useRef(0)
  const outOfStockRequestRef = useRef(0)
  const lowStockLoadInFlightRef = useRef(false)
  const outOfStockLoadInFlightRef = useRef(false)
  const lowStockListRef = useRef<HTMLDivElement | null>(null)
  const outOfStockListRef = useRef<HTMLDivElement | null>(null)
  const analyticsLoadingRef = useRef(true)
  const startupLoadingRef = useRef(false)
  const startupAttemptedRef = useRef(false)
  const dashboardExportModulePromiseRef = useRef<Promise<DashboardExportModule> | null>(null)

  const invalidateStockAlertPageRequests = useCallback(() => {
    invalidateDashboardStockAlertRequest(lowStockRequestRef, lowStockLoadInFlightRef)
    invalidateDashboardStockAlertRequest(outOfStockRequestRef, outOfStockLoadInFlightRef)
    setLowStockLoadingMore(false)
    setOutOfStockLoadingMore(false)
    setLowStockHasMore(false)
    setOutOfStockHasMore(false)
  }, [])

  const loadDashboardExportModule = useCallback(() => {
    if (!dashboardExportModulePromiseRef.current) {
      dashboardExportModulePromiseRef.current = import('./dashboardExport.ts')
    }
    return dashboardExportModulePromiseRef.current
  }, [])

  const setAnalyticsLoading = useCallback((value: boolean) => {
    analyticsLoadingRef.current = value
    setALoading(value)
  }, [])

  const openInventoryOverview = useCallback((stockState: InventoryStockFocus = 'all') => {
    if (typeof window !== 'undefined') {
      try {
        window.sessionStorage.setItem(DASHBOARD_INVENTORY_FOCUS_KEY, JSON.stringify({
          section: 'products',
          tab: 'products',
          stockFilter: stockState,
        }))
      } catch {
        // Storage blocked (iOS "Block All Cookies"): navigate without the
        // optional focus payload rather than let a card tap throw. Same
        // stance as the filter-prefs writer further down this file.
      }
    }
    setProductDetail(null)
    // E1: the inventory page id retired into the Branches hub -- the focus
    // payload written above still targets Inventory (the hub peeks it to
    // open the Products chip; Inventory consumes it exactly as before).
    navigateTo('branches')
  }, [navigateTo])

  const getCurrentDashboardRange = useCallback(() => {
    return { ...rangeQuery, granularity: 'day' as DashboardGranularity }
  }, [rangeQuery])
  const handleDashboardRangeChange = useCallback((nextRange: DateTimeRange, source?: DashboardRangeId) => {
    const prefs = dashboardPrefsForSelection(nextRange, source)
    if (prefs) setFilterSelection({ storageKey: dashboardFilterStorageKey, prefs })
  }, [dashboardFilterStorageKey])

  const loadDashboardStartup = useCallback(async () => {
    const requestScope = dashboardScope
    const requestId = beginTrackedRequest(startupRequestRef)
    startupLoadingRef.current = true
    startupAttemptedRef.current = true
    setLoading(true)
    setAnalyticsLoading(true)
    const query = getCurrentDashboardRange()
    try {
      const data = await withLoaderTimeout(
        () => getDashboardApi().getDashboardStartup(query),
        'Dashboard startup',
        DASHBOARD_STARTUP_TIMEOUT_MS,
      )
      if (requestScope !== dashboardScopeRef.current || !isTrackedRequestCurrent(startupRequestRef, requestId)) return null
      const payload = data && typeof data === 'object' ? data as { summary?: unknown; analytics?: unknown } : {}
      if (!isDashboardSummaryPayload(payload.summary)) {
        throw new Error('Dashboard startup returned incomplete summary data.')
      }
      if (!isDashboardAnalyticsPayload(payload.analytics)) {
        throw new Error('Dashboard startup returned incomplete analytics data.')
      }
      const normalizedSummary = normalizeDashboardSummaryPayload(payload.summary)
      const normalizedAnalytics = normalizeDashboardAnalyticsPayload(payload.analytics)
      if (!normalizedSummary || !normalizedAnalytics) throw new Error('Dashboard startup returned invalid data.')
      setSummary({ scope: requestScope, data: normalizedSummary })
      setAnalytics({ scope: requestScope, data: normalizedAnalytics })
      setSummaryError('')
      setAnalyticsError('')
      return data
    } catch (error) {
      if (requestScope !== dashboardScopeRef.current || !isTrackedRequestCurrent(startupRequestRef, requestId)) return null
      const message = isInvalidSessionError(error)
        ? 'Please sign in again to continue.'
        : getErrorMessage(error, 'Dashboard startup failed to load.')
      if (!isInvalidSessionError(error)) {
        console.error('[Dashboard] startup failed:', message)
      }
      setSummaryError(message)
      setAnalyticsError(message)
      return null
    } finally {
      if (requestScope === dashboardScopeRef.current && isTrackedRequestCurrent(startupRequestRef, requestId)) {
        startupLoadingRef.current = false
        setLoading(false)
        setAnalyticsLoading(false)
      }
    }
  }, [dashboardScope, getCurrentDashboardRange, setAnalyticsLoading])

  const loadSummary = useCallback(async ({
    label = 'Dashboard summary',
    markLoading = false,
  }: { label?: string; markLoading?: boolean } = {}) => {
    // The summary is page 1 for both family-alert lists. Invalidate an old
    // page request before fetching a new filter/refresh summary so its late
    // response cannot append rows or advance the new cursor.
    invalidateStockAlertPageRequests()
    const requestId = beginTrackedRequest(summaryRequestRef)
    const requestScope = dashboardScope
    if (markLoading) setLoading(true)
    try {
      const query = getCurrentDashboardRange()
      const data = startupHalf(await withLoaderTimeout(
        () => getDashboardApi().getDashboardStartup(query),
        label,
        DASHBOARD_SUMMARY_TIMEOUT_MS,
      ), 'summary')
      if (requestScope !== dashboardScopeRef.current || !isTrackedRequestCurrent(summaryRequestRef, requestId)) return null
      if (!isDashboardSummaryPayload(data)) {
        throw new Error('Dashboard summary returned incomplete data.')
      }
      const normalized = normalizeDashboardSummaryPayload(data)
      if (!normalized) throw new Error('Dashboard summary returned invalid data.')
      setSummary({ scope: requestScope, data: normalized })
      setSummaryError('')
      return data
    } catch (error) {
      if (requestScope !== dashboardScopeRef.current || !isTrackedRequestCurrent(summaryRequestRef, requestId)) return null
      if (isInvalidSessionError(error)) {
        setSummaryError('Please sign in again to continue.')
        return null
      }
      console.error('[Dashboard] summary failed:', getErrorMessage(error, 'Dashboard summary failed to load.'))
      setSummaryError(getErrorMessage(error, 'Dashboard summary failed to load.'))
      return null
    } finally {
      if (markLoading && requestScope === dashboardScopeRef.current && isTrackedRequestCurrent(summaryRequestRef, requestId)) {
        setLoading(false)
      }
    }
  }, [dashboardScope, getCurrentDashboardRange, invalidateStockAlertPageRequests])

  const loadStockAlertPage = useCallback(async (state: DashboardStockAlertState, page: number) => {
    const requestRef = state === 'low' ? lowStockRequestRef : outOfStockRequestRef
    const inFlightRef = state === 'low' ? lowStockLoadInFlightRef : outOfStockLoadInFlightRef
    if (inFlightRef.current) return null
    inFlightRef.current = true
    const requestId = beginTrackedRequest(requestRef)
    const setLoadingMore = state === 'low' ? setLowStockLoadingMore : setOutOfStockLoadingMore
    const setLoadError = state === 'low' ? setLowStockLoadError : setOutOfStockLoadError
    setLoadingMore(true)
    setLoadError('')
    try {
      const data = await withLoaderTimeout(
        () => getDashboardApi().getDashboardStockAlerts({ state, page, pageSize: DASHBOARD_STOCK_ALERT_PAGE_SIZE }),
        state === 'low' ? 'Low-stock alerts' : 'No-stock alerts',
        DASHBOARD_SUMMARY_TIMEOUT_MS,
      ) as { items?: unknown[]; page?: number; hasMore?: boolean } | null
      if (!isTrackedRequestCurrent(requestRef, requestId)) return null
      if (!data || !Array.isArray(data.items)) throw new Error('Dashboard stock alerts returned an invalid response.')
      const nextRows = data.items.filter((item): item is DashboardProduct => !!item && typeof item === 'object')
      const mergeRows = (current: DashboardProduct[]) => {
        const byId = new Map(current.map((item) => [String(item.id), item]))
        nextRows.forEach((item) => byId.set(String(item.id), item))
        return Array.from(byId.values())
      }
      if (state === 'low') {
        setLowStockRows(mergeRows)
        setLowStockPage(Math.max(1, Number(data.page) || page))
        setLowStockHasMore(Boolean(data.hasMore))
      } else {
        setOutOfStockRows(mergeRows)
        setOutOfStockPage(Math.max(1, Number(data.page) || page))
        setOutOfStockHasMore(Boolean(data.hasMore))
      }
      return data
    } catch (error) {
      if (!isTrackedRequestCurrent(requestRef, requestId)) return null
      setLoadError(getErrorMessage(error, 'Could not load more stock alerts.'))
      return null
    } finally {
      if (finishDashboardStockAlertRequest(requestRef, requestId, inFlightRef)) setLoadingMore(false)
    }
  }, [])

  // P11-16: real "View more" data for the cards that used to just replay
  // their already-truncated preview array (recent sales, expiring products,
  // top products/customers). Fetched fresh each time its float opens, scoped
  // to the SAME window the card itself is showing.
  const [insightSnapshots, setInsightLists] = useState<Record<string, { scope: string; items: unknown[]; truncated: boolean; loading: boolean; error: string }>>({})
  const insightLists = Object.fromEntries(Object.entries(insightSnapshots).filter(([, value]) => value.scope === dashboardScope))
  const insightRequestRef = useRef<Record<string, number>>({})
  const loadInsightList = useCallback(async (kind: DashboardInsightKind) => {
    const requestScope = dashboardScope
    const requestId = (insightRequestRef.current[kind] || 0) + 1
    insightRequestRef.current[kind] = requestId
    const isCurrent = () => requestScope === dashboardScopeRef.current && insightRequestRef.current[kind] === requestId
    setInsightLists((prev) => ({ ...prev, [kind]: { scope: requestScope, items: prev[kind]?.scope === requestScope ? prev[kind].items : [], truncated: false, loading: true, error: '' } }))
    try {
      const query = getCurrentDashboardRange()
      const result = await withLoaderTimeout(
        () => getDashboardApi().getDashboardInsightList({ ...query, insight: kind }),
        'Dashboard insight list',
        DASHBOARD_SUMMARY_TIMEOUT_MS,
      )
      if (!isCurrent()) return
      setInsightLists((prev) => ({ ...prev, [kind]: { scope: requestScope, items: result.items, truncated: result.truncated, loading: false, error: '' } }))
    } catch (error) {
      if (!isCurrent()) return
      setInsightLists((prev) => ({ ...prev, [kind]: { scope: requestScope, items: prev[kind]?.items || [], truncated: prev[kind]?.truncated || false, loading: false, error: getErrorMessage(error, 'Could not load the full list.') } }))
    }
  }, [dashboardScope, getCurrentDashboardRange])

  const loadAnalytics = useCallback(async ({ silent = false }: { silent?: boolean } = {}) => {
    const requestId = beginTrackedRequest(analyticsRequestRef)
    const requestScope = dashboardScope
    const shouldClearLoading = !silent || analyticsLoadingRef.current
    if (!silent) setAnalyticsLoading(true)
    const query = getCurrentDashboardRange()
    try {
      const data = startupHalf(await withLoaderTimeout(
        () => getDashboardApi().getDashboardStartup(query),
        'Dashboard analytics',
        DASHBOARD_ANALYTICS_TIMEOUT_MS,
      ), 'analytics')
      if (requestScope !== dashboardScopeRef.current || !isTrackedRequestCurrent(analyticsRequestRef, requestId)) return null
      if (!isDashboardAnalyticsPayload(data)) {
        throw new Error('Dashboard analytics returned incomplete data.')
      }
      const normalized = normalizeDashboardAnalyticsPayload(data)
      if (!normalized) throw new Error('Dashboard analytics returned invalid data.')
      setAnalytics({ scope: requestScope, data: normalized })
      setAnalyticsError('')
      return data
    } catch (error) {
      if (requestScope !== dashboardScopeRef.current || !isTrackedRequestCurrent(analyticsRequestRef, requestId)) return null
      if (isInvalidSessionError(error)) {
        setAnalyticsError('Please sign in again to continue.')
        return null
      }
      console.error('[Dashboard] analytics failed:', getErrorMessage(error, 'Dashboard analytics failed to load.'))
      setAnalyticsError(getErrorMessage(error, 'Dashboard analytics failed to load.'))
      return null
    } finally {
      if (shouldClearLoading && requestScope === dashboardScopeRef.current && isTrackedRequestCurrent(analyticsRequestRef, requestId)) {
        setAnalyticsLoading(false)
      }
    }
  }, [dashboardScope, getCurrentDashboardRange, setAnalyticsLoading])

  // Runs before loader effects: an old startup must not suppress the new
  // interval's requests, nor may its finally block release the new loading UI.
  useEffect(() => {
    loadingScopeRef.current = dashboardScope
    invalidateTrackedRequest(startupRequestRef)
    invalidateTrackedRequest(summaryRequestRef)
    invalidateTrackedRequest(analyticsRequestRef)
    invalidateTrackedRequest(refreshRequestRef)
    Object.keys(insightRequestRef.current).forEach((kind) => { insightRequestRef.current[kind]++ })
    startupLoadingRef.current = false
    setSummaryError('')
    setAnalyticsError('')
    setSilentRefresh(false)
    setKpiDetail(null)
    setCustomerDetail(null)
    setProductDetail(null)
    setRecentSaleDetail(null)
    setRecentSalesOpen(false)
    setTopProductsListOpen(false)
    setTopCustomersListOpen(false)
    setBranchPerformanceListOpen(false)
    setBestHourListOpen(false)
    setExportChoicesOpen(false)
  }, [dashboardScope])

  useEffect(() => {
    if (typeof window === 'undefined' || !dashboardFilterStorageKey) return
    try {
      const serialized = JSON.stringify(filterPrefs)
      window.localStorage.setItem(dashboardFilterStorageKey, serialized)
    } catch {
      // Ignore persistence failures and keep the dashboard usable.
    }
  }, [filterPrefs, dashboardFilterStorageKey])

  useEffect(() => {
    if (!isActive) {
      invalidateTrackedRequest(startupRequestRef)
      invalidateTrackedRequest(summaryRequestRef)
      invalidateTrackedRequest(refreshRequestRef)
      startupLoadingRef.current = false
      setLoading(false)
      setSilentRefresh(false)
      return
    }

    if (summary == null && analytics == null && !startupAttemptedRef.current) {
      void loadDashboardStartup()
      return
    }
    if (startupLoadingRef.current) return

    void loadSummary({
      markLoading: summary == null,
    })
  }, [isActive, loadSummary]) // eslint-disable-line

  useEffect(() => {
    invalidateStockAlertPageRequests()
    if (!isActive) {
      setLowStockRows([])
      setOutOfStockRows([])
      setLowStockPage(0)
      setOutOfStockPage(0)
      setLowStockHasMore(false)
      setOutOfStockHasMore(false)
      setLowStockLoadingMore(false)
      setOutOfStockLoadingMore(false)
      setLowStockLoadError('')
      setOutOfStockLoadError('')
      if (lowStockListRef.current) lowStockListRef.current.scrollTop = 0
      if (outOfStockListRef.current) outOfStockListRef.current.scrollTop = 0
      return
    }

    const initialLowRows = Array.isArray(summary?.low_stock) ? summary.low_stock : []
    const initialOutRows = Array.isArray(summary?.out_of_stock) ? summary.out_of_stock : []
    setLowStockRows(initialLowRows)
    setOutOfStockRows(initialOutRows)
    setLowStockPage(initialLowRows.length ? 1 : 0)
    setOutOfStockPage(initialOutRows.length ? 1 : 0)
    setLowStockHasMore(Boolean(summary?.low_stock_preview_truncated || Number(summary?.low_stock_count || 0) > initialLowRows.length))
    setOutOfStockHasMore(Boolean(summary?.out_of_stock_preview_truncated || Number(summary?.out_of_stock_count || 0) > initialOutRows.length))
    setLowStockLoadError('')
    setOutOfStockLoadError('')
    if (lowStockListRef.current) lowStockListRef.current.scrollTop = 0
    if (outOfStockListRef.current) outOfStockListRef.current.scrollTop = 0
  }, [invalidateStockAlertPageRequests, isActive, summary?.low_stock, summary?.low_stock_count, summary?.low_stock_preview_truncated, summary?.out_of_stock, summary?.out_of_stock_count, summary?.out_of_stock_preview_truncated])

  useEffect(() => {
    if (!isActive) {
      invalidateTrackedRequest(analyticsRequestRef)
      setAnalyticsLoading(false)
      return
    }

    if (startupLoadingRef.current) return
    if (summary == null && analytics == null && !startupAttemptedRef.current) return

    void loadAnalytics({
      silent: summary != null,
    })
  }, [isActive, loadAnalytics, setAnalyticsLoading])

  useEffect(() => {
    if (!isActive || !syncChannel?.channel) return
    const ch = syncChannel.channel
    // 'dashboard' itself is one of the channels a completed background
    // import broadcasts (see importJobRefresh.ts's
    // getImportCompletionRefreshChannels) -- it was missing from this list,
    // so on the (common) case where 'dashboard' happened to be the last of
    // several same-tick channel events to settle, the Dashboard would end
    // up NOT refreshing even though earlier channels in the same batch
    // (products/inventory/sales) usually did trigger a refresh moments
    // before. Listing it explicitly closes that gap instead of relying on
    // a sibling channel happening to still be "in flight".
    if (ch === 'sales' || ch === 'products' || ch === 'returns' || ch === 'inventory' || ch === 'dashboard' || ch === 'settings') {
      const refreshId = beginTrackedRequest(refreshRequestRef)
      setSilentRefresh(true)
      Promise.allSettled([
        loadSummary({ label: 'Dashboard summary refresh' }),
        loadAnalytics({ silent: true }),
      ]).finally(() => {
        if (isTrackedRequestCurrent(refreshRequestRef, refreshId)) {
          setSilentRefresh(false)
        }
      })
    }
  }, [isActive, loadAnalytics, loadSummary, syncChannel?.channel, syncChannel?.ts])

  useEffect(() => () => {
    invalidateTrackedRequest(summaryRequestRef)
    invalidateTrackedRequest(analyticsRequestRef)
    invalidateTrackedRequest(refreshRequestRef)
    invalidateTrackedRequest(startupRequestRef)
    Object.keys(insightRequestRef.current).forEach((kind) => { insightRequestRef.current[kind]++ })
    invalidateStockAlertPageRequests()
  }, [invalidateStockAlertPageRequests])

  // "Recent imports" card -- a lightweight, independent fetch of the last
  // few import files/jobs (any type), regardless of whether they had any
  // warnings. This used to only surface jobs with warning_count > 0 under
  // an "Import warnings" heading -- narrower than useful (a routine,
  // warning-free import had no trace here at all) and framed around
  // warnings specifically rather than "here are your recent import
  // files, open one to see its report". Deliberately not folded into
  // loadSummary/loadAnalytics above -- this doesn't depend on the
  // date-range filter those use, and a failure here shouldn't block the
  // rest of the dashboard from rendering.
  // Read with the tracker's and the bell's limit so all three share one cached
  // request; the card shows the newest five.
  const mapRecentImportJobs = (result: unknown): ImportFileSummary[] => {
    const jobs = Array.isArray((result as { jobs?: unknown })?.jobs) ? (result as { jobs: Record<string, unknown>[] }).jobs : []
    return jobs.slice(0, 5).map((j) => ({
      id: String(j.id),
      type: (j.type as string) ?? null,
      status: (j.status as string) ?? null,
      warning_count: Number(j.warning_count) || 0,
      created_at: (j.created_at as string) ?? null,
      fileName: (j.file_name as string) ?? null,
    })) as ImportFileSummary[]
  }

  useEffect(() => {
    if (!isActive) return
    let cancelled = false
    const loadRecentImportFiles = () => {
      listImportJobs({ limit: IMPORT_JOBS_SHARED_LIMIT })
        .then((result) => {
          if (cancelled) return
          setRecentImportFiles(mapRecentImportJobs(result))
        })
        .catch(() => { /* non-critical widget -- silently leave the list as-is on failure, the card itself still renders with a no-data/error-tolerant state below */ })
        .finally(() => { if (!cancelled) setRecentImportFilesLoading(false) })
    }
    loadRecentImportFiles()
    const onActivity = () => loadRecentImportFiles()
    window.addEventListener('import-job:activity', onActivity)
    const stopPush = onImportJobPush(onActivity)
    // A job that finishes purely from background polling (nobody in this
    // tab triggered it -- 'import-job:activity' only fires for actions the
    // current tab itself initiated, see notifyImportJobActivity in
    // importJobsTransport.ts) never fires that event, so this card could
    // sit stale even after a real import completed elsewhere. Piggyback on
    // the same sync-channel signal the rest of the Dashboard reacts to
    // above (see the effect right below this one).
    return () => {
      cancelled = true
      window.removeEventListener('import-job:activity', onActivity)
      stopPush()
    }
  }, [isActive])

  // Imports finished on another tab or device arrive as the Worker's
  // { action: 'import' } push (effect above). Re-reading on every products/
  // inventory/sales event re-read import jobs after each sale at a till
  // (G39 item 7), so the only other catch-up is a resume after a socket gap,
  // when a push may have been missed.
  useEffect(() => {
    if (!isActive || syncChannel?.channel !== 'dashboard' || syncChannel.reason !== FOREGROUND_RESUME_GAP_REASON) return
    let cancelled = false
    listImportJobs({ limit: IMPORT_JOBS_SHARED_LIMIT })
      .then((result) => {
        if (cancelled) return
        setRecentImportFiles(mapRecentImportJobs(result))
      })
      .catch(() => { /* non-critical widget -- silently leave it as-is on failure */ })
    return () => { cancelled = true }
  }, [isActive, syncChannel?.channel, syncChannel?.reason, syncChannel?.ts])

  const summaryReady = isDashboardSummaryPayload(summary)
  const analyticsReady = isDashboardAnalyticsPayload(analytics)
  const summaryUnavailable = !rangePending && !loading && !summaryReady
  const analyticsPending = !analyticsReady && (rangePending || aLoading)
  const analyticsUnavailable = !rangePending && !analyticsReady && !aLoading
  const staleSummaryNotice = summaryReady && summaryError
  const staleAnalyticsNotice = analyticsReady && analyticsError
  const calcTrend = (curr: number, prev: number) => (!prev || prev === 0) ? undefined : ((curr - prev) / prev) * 100
  const displayTotals = useMemo(
    () => normalizeDashboardGrossMetrics(analytics?.totals || {}),
    [analytics?.totals],
  )
  const aRevenue  = analytics?.totals?.revenue_usd || 0
  const aGrossSales = Number(displayTotals.gross_sales_usd) || 0
  const aDiscounts = Number(displayTotals.discount_usd) || 0
  const aItemDiscounts = analytics?.totals?.item_discount_usd || 0
  const aInvoiceDiscounts = analytics?.totals?.discount_usd || 0
  const aStoreDiscounts = analytics?.totals?.store_discount_usd || 0
  const aMemberDiscounts = analytics?.totals?.membership_discount_usd || Math.max(0, aInvoiceDiscounts - aStoreDiscounts)
  const aTax = analytics?.totals?.tax_usd || 0
  const aDelivery = analytics?.totals?.delivery_usd || 0
  // Stock value is quantity x unit cost: cost-derived, so it needs the cost grant AND the Worker having sent it (PRESENCE-signalled like
  // aHasProfit below). A Manager without product_cost_view gets no stock-value card instead of a $0.00 that reads as an empty shelf.
  const aHasStockValue = canViewAcquisitionCosts(user) && Number.isFinite(Number(summary?.stock_value_usd ?? NaN))
  const aStockValue = summary?.stock_value_usd || 0
  const lowStockCount = summary?.low_stock_count ?? summary?.low_stock?.length ?? 0
  const outOfStockCount = summary?.out_of_stock_count ?? summary?.out_of_stock?.length ?? 0
  const aStoreDelivery = analytics?.totals?.store_delivery_usd || 0
  // P6: actual courier money out vs what customers were charged --
  // staff-only figures (this whole page is permission-gated), never on
  // receipts. Count vs sale-count makes a partial record visible.
  const aDeliveryActual = analytics?.totals?.delivery_actual_cost_usd || 0
  const aDeliveryActualCount = analytics?.totals?.delivery_actual_cost_count || 0
  const aDeliverySales = analytics?.totals?.delivery_sale_count || 0
  const aDeliveryMargin = analytics?.totals?.delivery_margin_usd ?? (aDelivery - aDeliveryActual)
  // Positive annotation: this amount is already included in revenue and
  // profit by the server kernel. Showing it here must never add or subtract
  // it from either headline.
  const aCredit = analytics?.totals?.pending_revenue_usd || 0
  // Owner, 20 Oct 2026: revenue and profit WITH and WITHOUT Not Paid, each
  // rounded once by the kernel (revenue - paid only = Not Paid to the cent),
  // and what Not Paid sales still owe. Presence-signalled: an older Worker
  // sends none, and the lines are left out rather than derived here.
  const aRevenuePaidOnly = analytics?.totals?.revenue_without_not_paid_usd
  const aProfitPaidOnly = analytics?.totals?.profit_without_not_paid_usd
  const aNotPaidOwed = analytics?.totals?.not_paid_owed_usd
  const aShowPaidOnly = typeof aRevenuePaidOnly === 'number' && aRevenuePaidOnly !== aRevenue
  const revenuePaidOnlyLabel = translateOr('revenue_paid_only', 'Revenue (paid only)')
  // Stock removed entirely, priced at cost (owner, Sep 14 2026: "i want in
  // stat a break down of revenue/profit excluding the losses caused by this.
  // and including caused by this"). PRESENCE-signalled, never defaulted to 0:
  // the server omits the block for a non-admin caller and for a window it
  // cannot match to stock movements, and a 0 there would read as "nothing was
  // removed". The headline revenue and profit above stay the canonical
  // figures -- this is reported beside them, never subtracted from them.
  // Owner, 15 Nov 2026: every cost, profit, margin, stock value and loss figure is administrator-only. The Worker omits them for anyone else,
  // and the client also refuses them without canViewAcquisitionCosts, so a payload that leaked them still draws no card, never a $0.00.
  const aSeesCost = canViewAcquisitionCosts(user)
  const aHasLosses = aSeesCost && typeof analytics?.totals?.removal_loss_usd === 'number'
  const aRemovalLoss = analytics?.totals?.removal_loss_usd || 0
  // p5/losses (Sep 15 2026): removed rows the loss chain still could not
  // price at all -- the owner's own example ("i see the report says row
  // removed has 1 no cost price") -- must say so beside the figure rather
  // than silently reading as "every removal was accounted for".
  const aRemovalUnvalued = Number(analytics?.totals?.removal_loss_unvalued_rows) || 0
  const aRemovalLossLabel = aRemovalUnvalued > 0
    ? `${fmtUSD(aRemovalLoss)} (${translateOr('rpt_note_removal_unvalued', '{count} removed row(s) had no recorded cost').replace('{count}', String(aRemovalUnvalued))})`
    : fmtUSD(aRemovalLoss)
  const aRevenueInclLosses = analytics?.totals?.revenue_after_losses_usd ?? (aRevenue - aRemovalLoss)
  // Owner, 27 Dec 2026: one switch shows revenue and profit with the losses taken off, under their own names. The losses stand on their own either way.
  const includeLosses = useIncludeLosses() && aHasLosses
  const lossLabel = useMemo(() => lossLabels(translateOr), [translateOr])
  const aLosses = useMemo(() => (aHasLosses ? lossFiguresOf(analytics?.totals) : null), [aHasLosses, analytics?.totals])
  const aPrevRevenue = analytics?.prevTotals?.revenue_usd || 0
  const aTxCount  = analytics?.totals?.tx_count || 0
  const aPrevTxCount = analytics?.prevTotals?.tx_count || 0
  // PRESENCE-signalled like aHasLosses just above: cost_usd / profit_usd are
  // admin-only money (routes/reports.ts's gateTotals, reused verbatim by
  // routes/compat.ts's dashboardAnalytics -- F1, Sep 15 2026) and are OMITTED
  // for a non-admin dashboard permission, never sent as 0. `|| 0` on an
  // absent profit_usd used to read as a real zero-profit period; the Gross
  // Profit card is hidden below instead when this is false.
  const aHasProfit = aSeesCost && typeof analytics?.totals?.profit_usd === 'number'
  const aProfit   = analytics?.totals?.profit_usd || 0
  // AL finding L4 (13 Oct 2026): the courier's actual cost is administrator-
  // only. A cost viewer who is not an administrator receives profit restated
  // on goods alone (revenue - cost) with this flag, and no courier-cost keys,
  // so the cards below drop the delivery terms instead of printing $0.00.
  const aProfitExclDelivery = (analytics?.totals as Record<string, unknown> | undefined)?.profit_excludes_delivery === true
  // Owner, 16 Nov 2026: the courier cost follows its own grant (sales:view_courier_cost, admin always); the Worker omits it without the grant, so the key being present is the gate.
  const aCourierCostShown = typeof analytics?.totals?.delivery_actual_cost_usd === 'number'
  // The period rows pass the same gate as the totals, so a caller without
  // cost and profit has no profit chart to draw: that tab is not offered.
  const chartMode: DashboardChartMode = activeChart === 'profit' && !aHasProfit ? 'revenue' : activeChart
  // Unclamped: a period that destroyed more stock than it earned really is
  // negative here, and hiding that is the one thing this view exists to stop.
  // The no-negative rule governs the canonical aProfit above, not this.
  const aProfitInclLosses = analytics?.totals?.profit_after_losses_usd ?? (aProfit - aRemovalLoss)
  const aCost     = analytics?.totals?.cost_usd   || 0
  const aAvgOrder = analytics?.totals?.avg_order_usd || 0
  // "What actually changed hands" = net revenue + tax + customer-paid
  // delivery (the kernel exposes it; fall back to the sum for an older
  // payload). Used as the Transactions card's collected-total drill line.
  const aCollected = analytics?.totals?.collected_total_usd ?? (aRevenue + aTax + aDelivery)
  const aProductCount = summary?.product_count || 0
  const aDiscountRate = aGrossSales > 0 ? (aDiscounts / aGrossSales) * 100 : 0
  const aAvgStockValue = aProductCount > 0 ? aStockValue / aProductCount : 0
  // RETURN-DATE ACTIVITY: how many returns were processed in this range and
  // what was paid out for them, counted on the date the RETURN happened. It
  // answers "how busy was the returns desk", and it is NOT the figure revenue
  // was reduced by -- a return processed today against a sale from last month
  // is in this number and in last month's revenue. Nothing may subtract it
  // from a revenue or profit figure. The sale-basis reversal, which revenue
  // already has out, is `aKernelRefund` below.
  const aReturns   = analytics?.periodReturns?.return_count  || 0
  const aRefundUsd = analytics?.periodReturns?.refund_usd    || 0
  const aKernelRefund = analytics?.totals?.refund_usd || 0
  // net_sales_usd arrived with the Sep 6 kernel; an older Worker still in
  // front of this bundle gets the identity read backwards rather than a
  // formula that silently fails to foot.
  const aFormulaTotals: DashboardMetricMap = {
    ...displayTotals,
    net_sales_usd: analytics?.totals?.net_sales_usd ?? (aRevenue + aKernelRefund),
  }
  const aItemsRet  = analytics?.periodReturns?.items_returned || 0
  const aSupplierReturns = analytics?.periodSupplierReturns?.return_count || 0
  const aSupplierLossUsd = analytics?.periodSupplierReturns?.loss_usd || 0
  // Supplier loss is cost money: the Worker omits it for a non-admin, so the row shows the count, never a $0.00.
  const aHasSupplierLoss = aSeesCost && typeof analytics?.periodSupplierReturns?.loss_usd === 'number'
  const chartData = useMemo(
    () => chartRowsWithLosses((analytics?.periodData || []).map((row) => normalizeDashboardGrossMetrics(row) as DashboardPeriodRow), aSeesCost ? analytics?.lossPeriods : null, includeLosses),
    [aSeesCost, analytics?.lossPeriods, analytics?.periodData, includeLosses],
  )
  const chartRenderData = useMemo(() => downsampleChartRows(chartData), [chartData])
  const topList   = topMode === 'qty' ? (analytics?.topProductsQty || []) : (analytics?.topProducts || [])
  const dashboardBusyHours = useMemo(() => computeDashboardBusyHours(analytics), [analytics])
  const revenueFlowLabel = translateOr('revenue_flow', 'Revenue Flow')
  const grossSalesLabel = translateOr('gross_sales', 'Gross Sales')
  const netRevenueLabel = translateOr('net_revenue', 'Net Revenue')
  const refundsLabel = translateOr('refunds', 'Refunds')
  const salesCountLabel = translateOr('sales_count', 'Sales Count')
  // Profit-vs-COGS labels. This tab used to pass its three LineChart lines with
  // NO `label`, so the chart tooltip fell back to the raw field keys
  // (`revenue_usd`/`cost_usd`/`profit_usd`) -- the only analytics tab that did,
  // which is why the user saw untranslated data on this chart while Revenue
  // Flow (which passes labels) read correctly. Defined once here and reused for
  // both the chart line labels and the legend chips below, all guarded via
  // translateOr so a missing/loading lang pack never surfaces a raw key.
  const profitVsCogsLabel = translateOr('profit_vs_cogs', 'Profit vs COGS', 'ចំណេញ vs ថ្លៃទំនិញ')
  const profitRevenueLabel = translateOr('revenue', 'Revenue', 'ចំណូល')
  const cogsLabel = translateOr('cogs', 'COGS', 'តម្លៃទំនិញដែលបានលក់')
  const estProfitLabel = translateOr('profit', 'Est. Profit', 'ប្រាក់ចំណេញ')
  const profitLines = useMemo(
    () => profitChartLines(chartData, includeLosses, { revenue: profitRevenueLabel, cogs: cogsLabel, profit: estProfitLabel }, translateOr),
    [chartData, cogsLabel, estProfitLabel, includeLosses, profitRevenueLabel, translateOr],
  )
  const revenueLine = includeLosses ? { key: 'shown_revenue_usd', color: '#2563eb', label: lossLabel.revenue } : { key: 'revenue_usd', color: '#2563eb', label: netRevenueLabel }
  const stockValueFormulaText = translateOr('dashboard_formula_stock_value', 'Stock value = quantity on hand x unit cost')
  const revenueFormulaText = translateOr('dashboard_formula_revenue', 'Net revenue = Gross sales - Discounts - Refunds')
  const collectedFormulaText = translateOr('dashboard_formula_collected_total', 'Collected total = paid sales with tax and delivery + amounts paid on Not Paid sales − cash refunds')
  const storeDiscountFormulaText = translateOr('dashboard_formula_store_discounts', 'Store discounts are the cashier-entered sale discounts and product promotions.')
  const profitFormulaText = translateOr('dashboard_formula_profit', 'Profit = revenue − cost of goods sold + delivery fees charged − actual delivery cost')
  const avgOrderFormulaText = translateOr('dashboard_formula_avg_order', 'Average order = Net revenue / transaction count')
  const returnsFormulaText = translateOr('dashboard_formula_returns', 'Returns decrease net revenue and loyalty points')
  const revenueExampleText = `${fmtUSD(aRevenue)} = ${fmtUSD(aGrossSales)} - ${fmtUSD(aDiscounts)} - ${fmtUSD(aKernelRefund)}`
  const collectedExampleText = `${fmtUSD(aRevenue + aTax + aDelivery)} = ${fmtUSD(aRevenue)} + ${fmtUSD(aTax)} + ${fmtUSD(aDelivery)}`
  const rangeLabel = !customStart && !customEnd
    ? translateOr('all_time', 'All time')
    : dashboardRangeLabel(dashboardRange)

  const periodShort = !rangeQuery.createdFrom && customStart === todayStr() && customEnd === todayStr()
    ? translateOr('range_today', 'Today')
    : rangeLabel
  const lowShortLabel = translateOr('low_stock_short', 'Low')
  const outShortLabel = translateOr('out_of_stock_short', 'Out')
  const matchStockShortLabel = translateOr('matching_stock_short', 'Matching')
  // The stock cards can be up to 5 minutes old, so the Worker's compute time is shown under the range.
  const stockAsOfLine = stockAsOfText(summary?.stock_as_of, translateOr('dashboard_stock_as_of', 'Stock as of {time}', 'ស្តុក ត្រឹម {time}'))
  const storeShortLabel = translateOr('store_discounts_short', 'Store')
  const memberShortLabel = translateOr('membership_short', 'Mem')
  const refundShortLabel = translateOr('refunded_short', 'Refund')
  const itemsShortLabel = translateOr('items_short', 'itm')
  const grossShortLabel = translateOr('gross_short', 'Gross')
  const saleShortLabel = translateOr('sale_short', 'sale')
  const marginShortLabel = translateOr('profit_margin_short', 'margin')
  const formatSaleStatus = useCallback((sale: DashboardSale) => {
    return getDashboardSaleLabel(sale, t)
  }, [t])

  // Still serves the Best Hour drill below (openHourDetail). The period
  // KPI cards no longer use it -- they fold inline via StatsStrip.
  const [kpiDetail, setKpiDetail] = useState<KpiDetail | null>(null)

  const openHourDetail = useCallback((hourStat: DashboardHourRow | null | undefined, rank: number | null = null) => {
    if (!hourStat) return
    setKpiDetail({
      id: `hour-${hourStat.hour}`,
      label: `${translateOr('best_hour', 'Best hour')} - ${formatDashboardHourLabel(hourStat.hour)}`,
      details: [
        { label: translateOr('time_window', 'Time window'), value: `${String(hourStat.hour).padStart(2, '0')}:00 - ${String((Number(hourStat.hour) + 1) % 24).padStart(2, '0')}:00` },
        { label: translateOr('local_time', 'Local time'), value: formatDashboardHourLabel(hourStat.hour) },
        { label: translateOr('transactions', 'Transactions'), value: Number(hourStat.count || 0) },
        { label: translateOr('revenue', 'Revenue'), value: fmtSplitUsd(hourStat.revenue_usd || 0) },
        rank ? { label: translateOr('rank', 'Rank'), value: `#${rank}` } : null,
      ].filter(Boolean) as Array<{ label: ReactNode; value: ReactNode }>,
    })
  }, [fmtUSD, translateOr])

  // Row-level drills for the cards whose rows weren't clickable before
  // (branches, payment methods, expiry alerts). Each reuses the generic
  // kpiDetail panel below. Branches/payment stay period metrics (the panel's
  // default period subtitle fits); expiry passes its own subtitle since an
  // item's expiry date has nothing to do with the selected sales range.
  const openBranchDetail = useCallback((branch: DashboardBranchRow) => {
    const branches = analytics?.byBranch || []
    const totalRevenue = branches.reduce((sum, row) => sum + (row.revenue_usd || 0), 0)
    const share = totalRevenue > 0 ? ((branch.revenue_usd || 0) / totalRevenue) * 100 : 0
    setKpiDetail({
      id: `branch-${branch.branch_id || branch.branch_name || 'branch'}`,
      label: branch.branch_name || translateOr('branch', 'Branch'),
      details: [
        { label: translateOr('revenue', 'Revenue'), value: fmtSplitUsd(branch.revenue_usd || 0) },
        { label: translateOr('transactions', 'Transactions'), value: Number(branch.count ?? branch.tx_count ?? 0) },
        { label: translateOr('share_of_total', 'Share of total', 'ចំណែក'), value: `${share.toFixed(1)}%` },
      ],
    })
  }, [analytics?.byBranch, fmtSplitUsd, translateOr])

  const openPaymentDetail = useCallback((payment: DashboardPaymentRow) => {
    const payments = analytics?.byPayment || []
    const totalRevenue = payments.reduce((sum, row) => sum + (row.revenue_usd || 0), 0)
    const share = totalRevenue > 0 ? ((payment.revenue_usd || 0) / totalRevenue) * 100 : 0
    setKpiDetail({
      id: `payment-${payment.payment_method || payment.method || 'payment'}`,
      label: payment.payment_method || payment.method || translateOr('payment_method', 'Payment Method', 'វិធីទូទាត់'),
      details: [
        { label: translateOr('revenue', 'Revenue'), value: fmtSplitUsd(payment.revenue_usd || 0) },
        { label: translateOr('transactions', 'Transactions'), value: Number(payment.count || 0) },
        { label: translateOr('share_of_total', 'Share of total', 'ចំណែក'), value: `${share.toFixed(1)}%` },
      ],
    })
  }, [analytics?.byPayment, fmtSplitUsd, translateOr])

  const openExpiryDetail = useCallback((item: DashboardProduct) => {
    const days = Number(item.days_until_expiry ?? NaN)
    setKpiDetail({
      id: `expiry-${item.id ?? item.name ?? 'item'}`,
      label: item.name || translateOr('product', 'Product'),
      sub: translateOr('product_expiry_alerts', 'Expiry alerts', 'ការជូនដំណឹងផុតកំណត់'),
      details: [
        { label: t('category') || 'Category', value: item.category || '--' },
        { label: translateOr('expiry_date', 'Expiry date'), value: item.expiry_date || '--' },
        Number.isFinite(days) ? { label: translateOr('days_until_expiry', 'Days until expiry'), value: days < 0 ? `${Math.abs(days)} ${translateOr('days_overdue', 'overdue')}` : days } : null,
      ].filter(Boolean) as Array<{ label: ReactNode; value: ReactNode }>,
    })
  }, [t, translateOr])

  const periodKpis = useMemo(() => ([
      {
        id: 'products',
        info: translateOr('dash_info_products', "How many products you carry. A group of same-name items counts as ONE product, matching how the Products list pages them. Always the current total, not the selected date range."),
        label: translateOr('products', 'Products'),
        value: summary?.product_count || 0,
        sub: `${lowStockCount} ${lowShortLabel} | ${outOfStockCount} ${outShortLabel}`,
      details: [
        { label: translateOr('products_total', 'Products'), value: summary?.product_count || 0 },
        { label: translateOr('in_stock', 'In stock'), value: summary?.in_stock_count || 0 },
        { label: translateOr('low_stock', 'Low stock'), value: lowStockCount },
        { label: translateOr('out_of_stock', 'No stock'), value: outOfStockCount },
        { label: translateOr('product_expiry_alerts', 'Expiry alerts'), value: summary?.expiring_count ?? summary?.expiring_products?.length ?? 0 },
      ],
    },
    ...(aHasStockValue ? [{
      id: 'stock-value',
      info: translateOr('dash_info_stock_value', "What the stock you are holding right now cost you to buy. Not what it will sell for. Always the current total, not the selected date range."),
      label: translateOr('stock_value', 'Stock value'),
      value: fmtUSD(aStockValue),
      color: 'text-cyan-600',
      sub: matchStockShortLabel,
      // Evened out (user, Aug 29): the money on the shelf plus what's behind
      // it -- average value per product and the risk counts (low/out) -- so
      // this card carries a real drill instead of two lines.
      details: [
        { label: translateOr('stock_value', 'Stock value'), value: fmtUSD(aStockValue) },
        { label: translateOr('avg_value_per_product', 'Avg value / product'), value: fmtUSD(aAvgStockValue) },
        { label: translateOr('low_stock', 'Low stock'), value: lowStockCount },
        { label: translateOr('out_of_stock', 'No stock'), value: outOfStockCount },
      ],
    }] : []),
    {
      id: 'revenue',
      // Part 388: expressive/expression-based info -- the FORMULA with this
      // period's real numbers substituted. Built from statsFormulas so the
      // sentence is the server's identity rather than prose: it used to read
      // `Gross − Discounts`, which named no refund term at all and could not
      // foot on any period where somebody returned something.
      info: `${translateOr('dash_info_revenue', "Money actually kept from sales in this period: gross sales, minus discounts and refunds.")}

${buildEquation({ key: 'revenue_short', fallback: 'Revenue', usd: aRevenue }, revenueTerms(aFormulaTotals), fmtUSD, translateOr)}`,
      label: includeLosses ? lossLabel.revenue : translateOr('revenue', 'Revenue'),
      value: fmtUSD(includeLosses ? aRevenueInclLosses : aRevenue),
      sub: includeLosses ? `${translateOr('revenue', 'Revenue')} ${fmtUSD(aRevenue)}`
        : aShowPaidOnly ? `${revenuePaidOnlyLabel} ${fmtUSD(aRevenuePaidOnly)}`
        : aGrossSales !== aRevenue ? `${grossShortLabel} ${fmtUSD(aGrossSales)}` : `${translateOr('net_revenue', 'Net revenue')} ${fmtUSD(aRevenue)}`,
      color: 'text-green-600',
      // The period before is read without its losses: no comparison while they are taken off here.
      trend: includeLosses ? null : calcTrend(aRevenue, aPrevRevenue),
      // Slimmed (user, Aug 29 -- "too many folded stats inside, i want it
      // less"): the core money-in story only. COGS + Gross profit live in
      // the Profit card; the delivery lines moved to their own outer
      // Delivery card below (which also makes the outer count EVEN at 8).
      details: [
        { label: translateOr('revenue', 'Net revenue'), value: fmtUSD(aRevenue) },
        ...(aShowPaidOnly ? [{ label: revenuePaidOnlyLabel, value: fmtUSD(aRevenuePaidOnly) }] : []),
        // The equation's own two terms, in order, so the drill and the info
        // formula are the same arithmetic. Refunds here is the SALE-basis
        // reversal already taken off revenue -- not the Returns card's
        // return-date total, which used to sit on this line and invited the
        // reader to subtract it a second time.
        { label: translateOr('rpt_net_sales', 'Net sales'), value: fmtUSD(Number(aFormulaTotals.net_sales_usd) || 0) },
        { label: translateOr('total_refunded', 'Refunds'), value: fmtUSD(aKernelRefund) },
        ...(aCredit > 0 ? [{ label: translateOr('rpt_pending_credit', 'Not Paid'), value: fmtUSD(aCredit) }] : []),
        ...(typeof aNotPaidOwed === 'number' && aNotPaidOwed > 0 ? [{ label: translateOr('not_paid_owed', 'Still owed'), value: fmtUSD(aNotPaidOwed) }] : []),
        ...(aGrossSales !== aRevenue ? [{ label: translateOr('gross_revenue', 'Gross revenue'), value: fmtUSD(aGrossSales) }] : []),
        { label: translateOr('discounts', 'Discounts'), value: fmtUSD(aDiscounts) },
        { label: translateOr('tax_collected', 'Tax'), value: fmtUSD(aTax) },
        // The owner's excluding/including pair, inside this card rather than as
        // a new one. The headline above IS the excluding figure, so only the
        // loss and the including figure need naming.
        ...(aHasLosses ? [
          { label: translateOr('rpt_removal_loss', 'Losses (stock removed)'), value: aRemovalLossLabel },
          { label: translateOr('rpt_revenue_after_losses', 'Revenue incl. losses'), value: fmtUSD(aRevenueInclLosses) },
        ] : []),
      ],
    },
    {
      id: 'discounts',
      info: translateOr('dash_info_discounts', "Money given away in this period: shop discounts plus member points redeemed."),
      label: translateOr('discounts_combined', 'Discounts'),
      value: fmtUSD(aDiscounts),
      sub: `${storeShortLabel} ${fmtUSD(aStoreDiscounts)} | ${memberShortLabel} ${fmtUSD(aMemberDiscounts)}`,
      color: aStoreDiscounts > 0 ? 'text-amber-600' : 'text-gray-500',
      details: [
        { label: translateOr('discounts', 'Discounts'), value: fmtUSD(aDiscounts) },
        { label: translateOr('rpt_item_discounts', 'Item discounts'), value: fmtUSD(aItemDiscounts) },
        { label: translateOr('store_discounts', 'Store discounts'), value: fmtUSD(aStoreDiscounts) },
        { label: translateOr('membership_discounts', 'Membership discounts'), value: fmtUSD(aMemberDiscounts) },
        { label: translateOr('discount_rate', 'Discount rate'), value: `${aDiscountRate.toFixed(1)}%` },
      ],
    },
    // The standalone COGS card is gone (Part 388: it held a single row --
    // "cogs only shows one stat inside"); COGS now lives inside Revenue
    // above and in Profit's own formula below.
    //
    // Omitted entirely (not a $0.00 placeholder) for a non-admin dashboard
    // permission, the same way Reports hides its profit column/row when
    // hasProfit() is false (reportModel.ts, GroupedReport.tsx / PeriodReport.tsx)
    // -- cost/profit are admin-only money and a hidden card cannot be read
    // as "this period broke even".
    ...(aHasProfit ? [{
      id: 'profit',
      // The delivery pair replaces the old `− Store-paid delivery` term: the
      // waived fee was never charged, so there is no cash to take off profit
      // (it is revenue foregone, reported on the Delivery card). What profit
      // really carries is the fees charged minus what the couriers were paid.
      info: `${translateOr('dash_info_profit', "What is left after subtracting what the goods cost you from what you kept, plus what delivery earned or cost.")}

${buildEquation(aProfitExclDelivery ? { key: 'rpt_profit_excl_delivery', fallback: 'Profit (excl. delivery)', usd: aProfit } : { key: 'gross_profit', fallback: 'Gross profit', usd: aProfit }, profitTerms({ ...aFormulaTotals, profit_excludes_delivery: aProfitExclDelivery }), fmtUSD, translateOr)}
${translateOr('profit_margin', 'Margin')} = ${translateOr('gross_profit', 'Profit')} ÷ ${translateOr('revenue_short', 'Revenue')} = ${aRevenue > 0 ? ((aProfit / aRevenue) * 100).toFixed(2) : '0.00'}%`,
      label: includeLosses ? lossLabel.profit : aProfitExclDelivery ? translateOr('rpt_profit_excl_delivery', 'Profit (excl. delivery)') : translateOr('gross_profit', 'Gross Profit'),
      value: fmtUSD(includeLosses ? aProfitInclLosses : aProfit),
      color: (includeLosses ? aProfitInclLosses : aProfit) >= 0 ? 'text-blue-600' : 'text-red-600',
      sub: includeLosses ? `${translateOr('gross_profit', 'Gross Profit')} ${fmtUSD(aProfit)}` : aRevenue > 0 ? `${((aProfit / aRevenue) * 100).toFixed(1)}% ${marginShortLabel}` : '',
      // Evened out (user, Aug 29): dropped the duplicate "Revenue" line (it
      // headlines its own card) -- the profit formula's own parts remain.
      details: [
        { label: translateOr('est_profit', 'Est. profit'), value: fmtUSD(aProfit) },
        ...(aShowPaidOnly && typeof aProfitPaidOnly === 'number' ? [{ label: translateOr('profit_paid_only', 'Profit (paid only)'), value: fmtUSD(aProfitPaidOnly) }] : []),
        { label: `${translateOr('cost_price', 'Cost price')} (${translateOr('cogs', 'COGS')})`, value: fmtUSD(aCost) },
        // The two delivery terms profit actually carries. Store-paid delivery
        // is NOT one of them and moved to the Delivery card, where it is a
        // memo figure rather than a subtraction nothing performs.
        ...(aProfitExclDelivery ? [] : [
          { label: translateOr('rpt_delivery_collected', 'Delivery fees charged'), value: fmtUSD(Number(aFormulaTotals.recognized_delivery_usd) || 0) },
          { label: translateOr('rpt_delivery_paid', 'Actual delivery cost'), value: fmtUSD(Number(aFormulaTotals.recognized_delivery_cost_usd) || 0) },
        ]),
        { label: translateOr('profit_margin', 'Profit margin'), value: aRevenue > 0 ? `${((aProfit / aRevenue) * 100).toFixed(2)}%` : '0.00%' },
        ...(aHasLosses ? [
          { label: translateOr('rpt_removal_loss', 'Losses (stock removed)'), value: aRemovalLossLabel },
          { label: translateOr('rpt_profit_after_losses', 'Profit incl. losses'), value: fmtUSD(aProfitInclLosses) },
        ] : []),
      ],
    }] : []),
    ...(aLosses ? [{
      id: 'losses',
      info: translateOr('rpt_hint_removal_loss', 'Stock removed entirely from inventory, at cost.'),
      color: aLosses.usd > 0 ? 'text-amber-600' : 'text-gray-500',
      ...lossCard(aLosses, { revenueUsd: aRevenueInclLosses, profitUsd: aProfitInclLosses }, translateOr, fmtUSD),
    }] : []),
    {
      id: 'transactions',
      info: translateOr('dash_info_transactions', "How many completed sales happened in this period."),
      label: translateOr('transactions', 'Transactions'),
      value: aTxCount,
      sub: `${translateOr('avg_short', 'Avg')} ${fmtUSD(aAvgOrder)}/${saleShortLabel}`,
      trend: calcTrend(aTxCount, aPrevTxCount),
      // Evened out (user, Aug 29): the activity card now carries how many of
      // those sales were deliveries and the collected total (what actually
      // changed hands = net revenue + tax + delivery), not just count + avg.
      details: [
        { label: translateOr('transactions', 'Transactions'), value: aTxCount },
        { label: translateOr('avg_order_value', 'Avg order'), value: fmtUSD(aAvgOrder) },
        { label: translateOr('deliveries', 'Deliveries'), value: aDeliverySales },
        { label: translateOr('collected_total', 'Collected total'), value: fmtUSD(aCollected) },
      ],
    },
    {
      id: 'returns',
      // This card is returns ACTIVITY, and says so. The "Net after refunds =
      // Revenue − Refunded" line that used to sit here is deleted, not
      // relabelled: it subtracted refunds from a revenue figure that already
      // had them out, and it did it with the return-date total, so on a
      // period whose returns mostly reversed older sales it printed a number
      // far below revenue -- and, with enough of them, below zero.
      info: translateOr('dash_info_returns', "Returns processed in this period, counted on the day the return was made, with what was paid out for them. Revenue already has its refunds taken off in the period of the original sale, so this figure is never subtracted from it."),
      label: translateOr('returns_count', 'Returns'),
      value: aReturns,
      color: aReturns > 0 ? 'text-orange-600' : 'text-gray-500',
      sub: aReturns > 0 ? `${refundShortLabel} ${fmtUSD(aRefundUsd)} | ${aItemsRet} ${itemsShortLabel}` : translateOr('no_returns', 'No returns'),
      // Evened out (user, Aug 29): customer + supplier returns in one balanced
      // drill. Supplier count + its money loss fold into one line; the
      // derivable "net after refunds" (shown in the chart + the info formula)
      // drops from the drill.
      details: [
        { label: translateOr('customer_returns', 'Customer returns'), value: aReturns },
        { label: translateOr('items', 'Items'), value: aItemsRet },
        { label: translateOr('stats_refunded_by_return_date', 'Refunded (by return date)'), value: fmtUSD(aRefundUsd) },
        { label: translateOr('stats_refund_in_revenue', "Taken off this period's revenue"), value: fmtUSD(aKernelRefund) },
        aHasSupplierLoss
          ? { label: `${translateOr('supplier_returns', 'Supplier returns')} (${aSupplierReturns})`, value: fmtUSD(aSupplierLossUsd) }
          : { label: translateOr('supplier_returns', 'Supplier returns'), value: aSupplierReturns },
      ],
    },
    // Promoted to its own outer card (user, Aug 29): pulled out of Revenue's
    // folded list so Revenue reads less AND the outer count is even (8). The
    // customer-charged fee is the headline; actual courier cost + margin +
    // store-absorbed delivery are the drill (P6 -- staff-only, never on
    // receipts, and cost never touches Profit).
    {
      id: 'delivery',
      // The courier's cost and the margin built on it are administrator-only:
      // a caller the server did not send them to sees the fees alone, never a
      // $0.00 cost and a "margin" equal to the whole fee (L4, 13 Oct 2026).
      info: aCourierCostShown ? `${translateOr('dash_info_delivery', "Delivery in this period: what customers were charged, what the couriers actually cost, and the margin between them.")}

${translateOr('delivery_margin', 'Delivery profit')} ${fmtUSD(aDeliveryMargin)} = ${translateOr('delivery_fees', 'Delivery fees')} ${fmtUSD(aDelivery)} − ${translateOr('delivery_actual_cost', 'Actual delivery cost')} ${fmtUSD(aDeliveryActual)}` : translateOr('dash_info_delivery', "Delivery in this period: what customers were charged, what the couriers actually cost, and the margin between them."),
      label: translateOr('delivery', 'Delivery'),
      value: fmtUSD(aDelivery),
      color: 'text-violet-600',
      sub: aCourierCostShown ? `${translateOr('margin_short', 'Margin')} ${fmtUSD(aDeliveryMargin)}` : '',
      details: [
        { label: translateOr('delivery_fees', 'Delivery fees'), value: fmtUSD(aDelivery) },
        ...(aCourierCostShown ? [
          {
            label: translateOr('delivery_actual_cost', 'Actual delivery cost'),
            value: `${fmtUSD(aDeliveryActual)}${aDeliverySales > 0 && aDeliveryActualCount < aDeliverySales ? ` (${aDeliveryActualCount}/${aDeliverySales} ${translateOr('recorded_short', 'recorded')})` : ''}`,
          },
          { label: translateOr('delivery_margin', 'Delivery profit'), value: fmtUSD(aDeliveryMargin) },
        ] : []),
        { label: translateOr('store_paid_delivery', 'Store-paid delivery fee'), value: fmtUSD(aStoreDelivery) },
      ],
    },
  ]), [
    aCourierCostShown,
    aProfitExclDelivery,
    aStoreDelivery,
    aDelivery,
    aDeliveryActual,
    aDeliveryActualCount,
    aDeliveryMargin,
    aDeliverySales,
    aCollected,
    aDiscountRate,
    aAvgStockValue,
    aHasStockValue,
    aLosses,
    aHasLosses,
    aRemovalLossLabel,
    aRevenueInclLosses,
    aProfitInclLosses,
    includeLosses,
    lossLabel,
    aCost,
    aDelivery,
    aDiscounts,
    aGrossSales,
    aItemDiscounts,
    aItemsRet,
    aKernelRefund,
    aMemberDiscounts,
    aPrevRevenue,
    aPrevTxCount,
    aProfit,
    aHasProfit,
    aRefundUsd,
    aReturns,
    aRevenue,
    aStockValue,
    aStoreDiscounts,
    aSupplierLossUsd,
    aHasSupplierLoss,
    aSupplierReturns,
    aTax,
    aTxCount,
    avgOrderFormulaText,
    collectedExampleText,
    collectedFormulaText,
    fmtUSD,
    grossShortLabel,
    itemsShortLabel,
    lowShortLabel,
    lowStockCount,
    marginShortLabel,
    matchStockShortLabel,
    memberShortLabel,
    outOfStockCount,
    outShortLabel,
    profitFormulaText,
    refundShortLabel,
    returnsFormulaText,
    revenueExampleText,
    revenueFormulaText,
    saleShortLabel,
    stockValueFormulaText,
    storeDiscountFormulaText,
    summary?.expiring_count,
    summary?.expiring_products?.length,
    summary?.in_stock_count,
    summary?.product_count,
    translateOr,
  ])

  // Business-day stamp (Phnom Penh), not the UTC date: between 00:00 and
  // 06:59 local time toISOString() still reads yesterday.
  const exportStamp = useMemo(() => todayStr(), [])

  const displayAnalytics = useMemo(() => analytics ? {
    ...analytics,
    totals: displayTotals,
    periodData: chartData,
  } : null, [analytics, chartData, displayTotals])

  const buildDashboardExportContext = useCallback(() => ({
    activeChart,
    analytics: displayAnalytics,
    chartData,
    collectedExampleText,
    collectedFormulaText,
    exportStamp,
    fmtUSD,
    grossSalesLabel,
    lowStock: lowStockConfig,
    lowStockCount,
    netRevenueLabel,
    outOfStockCount,
    periodKpis,
    periodShort,
    profitLabel: t('profit') || 'Profit',
    profitLines,
    rangeLabel,
    refundsLabel,
    revenueExampleText,
    revenueFormulaText,
    summary,
    topList,
    topMode,
    translateOr,
  }), [
    activeChart,
    displayAnalytics,
    chartData,
    collectedExampleText,
    collectedFormulaText,
    exportStamp,
    fmtUSD,
    grossSalesLabel,
    lowStockConfig,
    lowStockCount,
    netRevenueLabel,
    outOfStockCount,
    periodKpis,
    periodShort,
    profitLines,
    rangeLabel,
    refundsLabel,
    revenueExampleText,
    revenueFormulaText,
    summary,
    t,
    topList,
    topMode,
    translateOr,
  ])

  const buildExportAll = useCallback(async () => {
    const { exportDashboardFull } = await loadDashboardExportModule()
    exportDashboardFull(buildDashboardExportContext())
  }, [buildDashboardExportContext, loadDashboardExportModule])

  const exportDashboardStats = useCallback(async () => {
    const { exportDashboardStats: exportStats } = await loadDashboardExportModule()
    exportStats(buildDashboardExportContext())
  }, [buildDashboardExportContext, loadDashboardExportModule])

  const exportDashboardPackage = useCallback(async () => {
    const { exportDashboardPackage: exportPackage } = await loadDashboardExportModule()
    await exportPackage(buildDashboardExportContext())
  }, [buildDashboardExportContext, loadDashboardExportModule])

  // Grouped for ExportChoiceDialog (the float "which export?" page every
  // export button opens now): whole-dashboard bundles first, then the
  // per-section breakdowns.
  const dashboardExportGroups = useMemo(() => [
    {
      id: 'whole',
      label: translateOr('export_group_whole', 'Whole dashboard'),
      choices: [
        { id: 'package', label: t('export_dashboard_package') || 'Export dashboard package', hint: 'ZIP', onClick: exportDashboardPackage },
        { id: 'all', label: t('export_all_report'), hint: 'Excel', onClick: buildExportAll },
        { id: 'kpis', label: t('export_kpi_summary'), hint: 'Excel', onClick: async () => {
          const { exportDashboardKpis } = await loadDashboardExportModule()
          exportDashboardKpis(buildDashboardExportContext())
        } },
        { id: 'stats', label: t('export_dashboard_calculations') || 'Export dashboard stats and calculations', hint: 'Excel', onClick: exportDashboardStats },
      ],
    },
    {
      id: 'sections',
      label: translateOr('export_group_sections', 'By section'),
      choices: [
        { id: 'sales-chart', label: t('export_sales_chart'), hint: 'Excel', onClick: async () => {
          const { exportDashboardSalesChart } = await loadDashboardExportModule()
          exportDashboardSalesChart(buildDashboardExportContext())
        } },
        { id: 'top-products', label: t('export_top_products'), hint: 'Excel', onClick: async () => {
          const { exportDashboardTopProducts } = await loadDashboardExportModule()
          exportDashboardTopProducts(buildDashboardExportContext())
        } },
        { id: 'top-customers', label: t('export_top_customers'), hint: 'Excel', onClick: async () => {
          const { exportDashboardTopCustomers } = await loadDashboardExportModule()
          exportDashboardTopCustomers(buildDashboardExportContext())
        } },
        { id: 'payment-methods', label: t('export_payment_methods'), hint: 'Excel', onClick: async () => {
          const { exportDashboardPaymentMethods } = await loadDashboardExportModule()
          exportDashboardPaymentMethods(buildDashboardExportContext())
        } },
        ...(showBranchPerformance ? [{ id: 'branches', label: t('export_branch_performance'), hint: 'Excel', onClick: async () => {
          const { exportDashboardBranches } = await loadDashboardExportModule()
          exportDashboardBranches(buildDashboardExportContext())
        } }] : []),
      ],
    },
  ], [
    buildDashboardExportContext,
    buildExportAll,
    exportDashboardPackage,
    exportDashboardStats,
    loadDashboardExportModule,
    showBranchPerformance,
    t,
    translateOr,
  ])

  if (summaryUnavailable) {
    return (
      <div className="page-scroll p-3 sm:p-5">
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 shadow-sm dark:border-amber-800/70 dark:bg-amber-950/30 dark:text-amber-100">
          <div className="font-semibold">Dashboard summary unavailable</div>
          <div className="mt-1 text-xs text-amber-800/90 dark:text-amber-200/80">
            {summaryError || 'The dashboard summary did not finish loading. Retry to fetch fresh totals and activity.'}
          </div>
          <button
            type="button"
            className="btn-secondary mt-3 px-3 py-1.5 text-xs"
            onClick={() => {
              void Promise.allSettled([
                loadSummary({ label: 'Dashboard summary retry', markLoading: true }),
                loadAnalytics(),
              ])
            }}
          >
            {refreshLabel}
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="page-scroll p-3 sm:p-5 space-y-4 sm:space-y-5">
      {/* Header */}
      {/* Page title removed: sidebar/nav already identify this page. */}
      {/* Refresh button removed: data already refreshes automatically (see
          silentRefresh indicator below), so a manual control was redundant. */}
      {silentRefresh ? (
        <div className="flex min-w-0 items-center justify-end gap-2">
          <span className="text-xs text-blue-500 animate-pulse">{t('loading')}</span>
        </div>
      ) : null}

      {(staleSummaryNotice || staleAnalyticsNotice) ? (
        <div className="rounded-2xl border border-amber-200 bg-amber-50/90 px-3 py-2 text-xs text-amber-900 shadow-sm dark:border-amber-800/70 dark:bg-amber-950/30 dark:text-amber-100">
          <div className="font-semibold">
            {staleSummaryNotice && staleAnalyticsNotice
              ? 'Showing saved dashboard totals and analytics while refresh finishes.'
              : staleSummaryNotice
                ? 'Showing saved dashboard totals while the latest summary refresh failed.'
                : 'Showing saved dashboard analytics while the latest analytics refresh failed.'}
          </div>
          <div className="mt-0.5 text-[11px] text-amber-800/90 dark:text-amber-200/80">
            {summaryError || analyticsError}
          </div>
        </div>
      ) : null}

      {/* One shared control surface keeps Stats, the effective date range and
          Export on a stable non-wrapping row. Its preset rail remains directly
          below and every change writes the same dates used by fetches and
          export context. */}
      <div className="rounded-xl border border-blue-100 bg-blue-50/40 p-2 dark:border-blue-900/40 dark:bg-blue-950/20 sm:p-2.5">
        {soleBranchName ? <SoleBranchLabel name={soleBranchName} label={t('branch') || 'Branch'} className="mb-1.5 px-1 text-xs text-slate-600 dark:text-slate-300" /> : null}
        <StatsStrip
          t={(key: string) => t(key)}
          range={dashboardRange}
          onRangeChange={handleDashboardRangeChange}
          showTime
          continuous
          loading={analyticsPending}
          summary={stockAsOfLine}
          cardsControl={aHasLosses ? <IncludeLossesSwitch tr={translateOr} /> : null}
          rangeActions={hasPermission('dashboard_export') ? (
            <button
              type="button"
              onClick={() => setExportChoicesOpen(true)}
              disabled={!summary || !analytics || loading || aLoading}
              className={toolbarIconButtonClassName}
              aria-label={exportLabel}
              title={exportLabel}
            >
              <Download className="h-5 w-5" aria-hidden="true" />
            </button>
          ) : null}
          cards={periodKpis.map((kpi): StatCardDef => ({
            key: kpi.id,
            label: String(kpi.label),
            value: kpi.value,
            sub: kpi.sub,
            trend: kpi.trend,
            hint: (kpi as { info?: string }).info,
            tone: /green|emerald/.test(String(kpi.color || '')) ? 'ok'
              : /red|rose/.test(String(kpi.color || '')) ? 'crit'
                : /amber|orange|yellow/.test(String(kpi.color || '')) ? 'warn'
                  : /blue|purple|indigo|violet/.test(String(kpi.color || '')) ? 'accent'
                    : undefined,
            details: (kpi.details || []).map((row) => ({ label: String(row.label), value: row.value })),
          }))}
        />
        {analyticsUnavailable ? (
          <div className="mt-2 rounded-xl border border-amber-200 bg-white px-3 py-4 text-center text-sm text-amber-900 dark:border-amber-800/70 dark:bg-slate-900 dark:text-amber-100">
            <div className="font-semibold">Analytics unavailable</div>
            <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              {analyticsError || 'The dashboard analytics could not be loaded for this range.'}
            </div>
          </div>
        ) : null}
      </div>

      {/* Small-screen section switcher -- splits the long card stack into
          three tabbed groups shown one at a time (< lg), so a phone opens on a
          compact dashboard instead of scrolling through every card. Hidden at
          lg+, where each group's `lg:block` forces every group to render as the
          normal grid. Full-width segmented chips (flex-1); overflow-x-auto is a
          safety valve for long translated labels. */}
      <ChipRail role="tablist" stretch label={t('dashboard') || 'Dashboard'} className="lg:hidden">
        {MOBILE_SECTIONS.map(s => (
          <RailChip key={s.id} tab selected={mobileSection === s.id} onClick={() => setMobileSection(s.id)}>
            {s.label}
          </RailChip>
        ))}
      </ChipRail>

      {/* Charts */}
      <section className={`${mobileSection === 'overview' ? '' : 'hidden'} lg:block`}>
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 sm:gap-5 items-stretch">
        <div className="lg:col-span-2 card flex flex-col p-3 sm:p-3.5">
          <div className="mb-1.5 flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
            <h2 className="text-lg font-bold tracking-tight text-gray-900 dark:text-white">{t('analytics')}</h2>
            <ChipRail label={t('analytics')} className="w-full sm:w-auto">
              {([
                ['revenue', revenueFlowLabel],
                ...(aHasProfit ? [['profit', profitVsCogsLabel]] as Array<[DashboardChartMode, string]> : []),
                ['volume', salesCountLabel],
              ] satisfies Array<[DashboardChartMode, string]>).map(([id,lbl]) => (
                <RailChip key={id} selected={chartMode===id} onClick={() => setActiveChart(id)}>
                  {lbl}
                </RailChip>
              ))}
            </ChipRail>
            {aHasLosses && chartMode !== 'volume' ? <IncludeLossesSwitch tr={translateOr} className="self-end sm:self-auto" /> : null}
          </div>
          {/* P11-15: this wrapper (and each branch's chart sub-wrapper below)
              is flex-1 so the plot grows to fill whatever height the
              stretched card ends up with (items-stretch on the grid row
              above) -- the fixed h-52 this replaced never adapted, leaving
              blank space under a short chart whenever a taller sibling card
              (e.g. Recent Sales with a long list) stretched the row. */}
          <div className="flex flex-1 flex-col">
          {analyticsPending ? <div className="h-52 flex-1 min-h-[13rem] animate-pulse rounded-2xl bg-gray-100 dark:bg-gray-700" />
          : analyticsUnavailable ? <div className="flex flex-1 min-h-[13rem] flex-col items-center justify-center rounded-2xl border border-amber-200 bg-amber-50/60 px-4 text-center text-sm text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/20 dark:text-amber-100">{analyticsError || 'Analytics unavailable for this range.'}</div>
          : chartRenderData.length === 0 ? <div className="flex flex-1 min-h-[13rem] items-center justify-center text-sm text-gray-400">{translateOr('no_data', 'No data found', 'រកមិនឃើញទិន្នន័យ')}</div>
          : chartMode === 'revenue' ? (
            <>
              <div className="flex-1 min-h-[13rem]">
                <Suspense fallback={<ChartFallback />}>
                  <LineChart data={chartRenderData} lines={[
                    { key:'gross_sales_usd', color:'#0891b2', label: grossSalesLabel },
                    { key:'refund_usd', color:'#f97316', label: refundsLabel },
                    revenueLine,
                  ]} />
                </Suspense>
              </div>
              <div className="compact-analytics-legend mt-1.5 flex flex-nowrap items-center gap-1 overflow-x-auto">
                <div className="inline-flex shrink-0 items-center gap-1 rounded-full bg-slate-50 px-1.5 py-0.5 dark:bg-slate-800/70"><div className="h-1.5 w-2.5 shrink-0 rounded-full bg-cyan-600"/><span className="whitespace-nowrap text-[10px] font-semibold leading-tight text-slate-600 dark:text-slate-200">{grossSalesLabel}</span></div>
                <div className="inline-flex shrink-0 items-center gap-1 rounded-full bg-slate-50 px-1.5 py-0.5 dark:bg-slate-800/70"><div className="h-1.5 w-2.5 shrink-0 rounded-full bg-orange-500"/><span className="whitespace-nowrap text-[10px] font-semibold leading-tight text-slate-600 dark:text-slate-200">{refundsLabel}</span></div>
                <div className="inline-flex shrink-0 items-center gap-1 rounded-full bg-slate-50 px-1.5 py-0.5 dark:bg-slate-800/70"><div className="h-1.5 w-2.5 shrink-0 rounded-full bg-blue-600"/><span className="whitespace-nowrap text-[10px] font-semibold leading-tight text-slate-600 dark:text-slate-200">{revenueLine.label}</span></div>
              </div>
            </>
          ) : chartMode === 'profit' ? (
            <>
              <div className="flex-1 min-h-[13rem]">
                <Suspense fallback={<ChartFallback />}>
                  <LineChart data={chartRenderData} lines={profitLines} />
                </Suspense>
              </div>
              <div className="compact-analytics-legend mt-1.5 flex flex-nowrap items-center gap-1 overflow-x-auto">
                {profitLines.map((line) => (
                  <div key={line.key} className="inline-flex shrink-0 items-center gap-1 rounded-full bg-slate-50 px-1.5 py-0.5 dark:bg-slate-800/70"><div className="h-1.5 w-2.5 shrink-0 rounded-full" style={{ background: line.color }} /><span className="whitespace-nowrap text-[10px] font-semibold leading-tight text-slate-600 dark:text-slate-200">{line.label}</span></div>
                ))}
              </div>
            </>
          ) : (
            <>
              <div className="flex-1 min-h-[13rem]">
                <Suspense fallback={<ChartFallback className="h-48" />}>
                  <BarChart data={chartRenderData} valueKey="count" labelKey="period" color="#7c3aed" isCount />
                </Suspense>
              </div>
              <div className="mt-1.5 flex items-center gap-1.5"><div className="inline-flex items-center gap-2 rounded-full bg-slate-50 px-2.5 py-1 dark:bg-slate-800/70"><div className="h-3.5 w-3.5 rounded bg-purple-600"/><span className="text-sm font-semibold text-slate-600 dark:text-slate-200">{salesCountLabel}</span></div></div>
            </>
          )}
          </div>
        </div>

        <RecentSalesCard
          summary={summary}
          t={t}
          translateOr={translateOr}
          fmtUSD={fmtUSD}
          fmtKHR={fmtKHR}
          formatStatus={formatSaleStatus}
          onOpenSale={setRecentSaleDetail}
          onViewMore={() => { setRecentSalesOpen(true); void loadInsightList('recent_sales') }}
        />
      </div>
      </section>

      {/* Branches, products, and customers. Deliberately 3 columns on large
          screens, not 4 -- this row only ever renders 3 real cards
          (BestHourCard, Top Products, Top Customers); the two `hidden`
          legacy blocks below are dead markup kept for reference, not a
          4th/5th visible card. A 4-column grid for 3 real cards was
          leaving a full empty column's worth of width unused on large
          screens instead of giving the 3 real cards room to breathe
          (user-reported: "the row of top product, best hour, top customer
          can take more space in large screens"). */}
      <section className={`${mobileSection === 'performers' ? '' : 'hidden'} lg:block`}>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-5 items-stretch">
        {/* Branch */}
        <BestHourCard
          analytics={analytics}
          analyticsPending={analyticsPending}
          analyticsUnavailable={analyticsUnavailable}
          analyticsError={analyticsError}
          t={t}
          translateOr={translateOr}
          fmtUSD={fmtSplitUsd}
          onOpenHour={openHourDetail}
          onViewMore={() => setBestHourListOpen(true)}
        />

        {/* Top Products */}
        <div className="card flex flex-col p-3 sm:p-4">
          <div className="flex min-w-0 flex-col items-start gap-2 mb-2 sm:flex-row sm:items-center sm:justify-between">
            <h2 className="min-w-0 text-base font-semibold text-gray-900 dark:text-white">{t('top_products')}</h2>
            {/* A real DollarSign icon on Revenue: a "$" spliced into the translated label read as a stray typo. */}
            <ChipRail label={t('top_products')} className="w-full sm:w-auto">
              {([
                ['revenue', t('revenue')],
                ['qty', t('quantity')],
              ] satisfies Array<[DashboardTopMode, string]>).map(([m,lbl]) => (
                <RailChip key={m} selected={topMode===m} onClick={() => setTopMode(m)}
                  icon={m === 'revenue' ? <DollarSign className="h-3.5 w-3.5" aria-hidden="true" /> : null}>
                  {lbl}
                </RailChip>
              ))}
            </ChipRail>
          </div>
          {analyticsPending ? <div className="h-28 animate-pulse bg-gray-100 dark:bg-gray-700 rounded-xl" /> : analyticsUnavailable ? (
            <div className="flex h-28 items-center justify-center rounded-xl border border-amber-200 bg-amber-50/60 px-3 text-center text-xs text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/20 dark:text-amber-100">{analyticsError || 'Analytics unavailable for this range.'}</div>
          ) : (
            <>
              <div className={`space-y-1.5 ${CARD_LIST_BODY}`}>
                {topList.length === 0 ? <p className="text-xs text-gray-400 text-center py-4">{translateOr('no_data', 'No data found', 'រកមិនឃើញទិន្នន័យ')}</p>
                : topList.map((p,i) => {
                  const maxVal = topMode==='qty' ? topList[0]?.qty_sold||1 : topList[0]?.revenue_usd||1
                  const val    = topMode==='qty' ? p.qty_sold || 0 : p.revenue_usd || 0
                  const pct    = (val/maxVal*100).toFixed(0)
                  return (
                    <button
                      key={i}
                      type="button"
                      className="flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left transition hover:bg-slate-50 dark:hover:bg-slate-800/50"
                      onClick={() => setProductDetail({ ...p, insightType: 'top_product', rank: i + 1 })}
                    >
                      <div className="flex-1 min-w-0">
                        <div className="flex justify-between text-xs mb-0.5">
                          <div className="flex items-center gap-1.5">
                            <span className="text-gray-400 w-4 text-right">{i+1}.</span>
                            <span className="text-gray-700 dark:text-gray-300 detail-scroll-text max-w-32 sm:max-w-48 lg:max-w-72 xl:max-w-96">{p.product_name}</span>
                          </div>
                          <span className="font-medium text-gray-900 dark:text-white">
                            {topMode==='qty' ? `${p.qty_sold} ${t('qty_sold')}` : fmtSplitUsd(p.revenue_usd)}
                          </span>
                        </div>
                        <div className="h-1.5 bg-gray-100 dark:bg-gray-700 rounded-full overflow-hidden ml-5">
                          <div className="h-full bg-blue-500 rounded-full" style={{ width:`${pct}%` }} />
                        </div>
                      </div>
                    </button>
                  )
                })}
              </div>
              <DashboardViewMoreFooter show={topList.length > 5} translateOr={translateOr} onClick={() => { setTopProductsListOpen(true); void loadInsightList(topMode === 'qty' ? 'top_products_qty' : 'top_products') }} />
            </>
          )}
        </div>

        {/* Top Customers */}
        {(() => {
          const customers = analytics?.topCustomers || []
          const visible   = customers
          return (
            <div className="card flex flex-col p-3 sm:p-4">
              <div className="flex items-center justify-between mb-2">
                <h2 className="text-base font-semibold text-gray-900 dark:text-white">{t('top_customers')}</h2>
                <span className="text-[10px] text-gray-400 bg-gray-100 dark:bg-gray-700 px-2 py-0.5 rounded-full">{t('net_of_returns')}</span>
              </div>
              {analyticsPending ? <div className="h-28 animate-pulse bg-gray-100 dark:bg-gray-700 rounded-xl" /> : analyticsUnavailable ? (
                <div className="flex h-28 items-center justify-center rounded-xl border border-amber-200 bg-amber-50/60 px-3 text-center text-xs text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/20 dark:text-amber-100">{analyticsError || 'Analytics unavailable for this range.'}</div>
              ) : (
                <>
                  {customers.length === 0
                    ? <p className="text-xs text-gray-400 text-center py-4">{t('no_named_customers')}</p>
                    : (
                      <>
                        <div className={`space-y-1.5 ${CARD_LIST_BODY}`}>
                          {visible.map((c,i) => {
                            const maxRev = customers[0]?.net_revenue_usd || 1
                            const pct = Math.max(2,((c.net_revenue_usd || 0)/maxRev*100)).toFixed(0)
                            return (
                              <button
                                key={i}
                                type="button"
                                className="flex w-full items-center gap-2 rounded-xl px-2 py-1.5 text-left transition hover:bg-slate-50 dark:hover:bg-slate-800/50"
                                onClick={() => setCustomerDetail({ ...c, rank: i + 1 })}
                              >
                                <div className="flex-1 min-w-0">
                                  <div className="flex justify-between text-xs mb-0.5">
                                    <div className="flex items-center gap-1.5">
                                      <span className="text-gray-400 w-4 text-right">{i+1}.</span>
                                      <span className="text-gray-700 dark:text-gray-300 detail-scroll-text max-w-36">{c.customer_name || t('walk_in') || 'General'}</span>
                                    </div>
                                    <span className="font-medium text-green-700 dark:text-green-400">{fmtSplitUsd(c.net_revenue_usd || 0)}</span>
                                  </div>
                                  <div className="h-1.5 bg-gray-100 dark:bg-gray-700 rounded-full overflow-hidden ml-5">
                                    <div className="h-full bg-green-500 rounded-full" style={{ width:`${pct}%` }} />
                                  </div>
                                </div>
                              </button>
                            )
                          })}
                        </div>
                        <DashboardViewMoreFooter show={customers.length > 5} translateOr={translateOr} onClick={() => { setTopCustomersListOpen(true); void loadInsightList('top_customers') }} />
                      </>
                    )}
                </>
              )}
            </div>
          )
        })()}
      </div>
      </section>

      {/* Hours, low stock, and recent activity */}
      <section className={`${mobileSection === 'inventory' ? '' : 'hidden'} lg:block`}>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-5 items-stretch">
        {/* Best Hour */}
        <ExpiryAlertsCard summary={summary} translateOr={translateOr} onOpen={openExpiryDetail} onViewMore={() => { setExpiryAlertsListOpen(true); void loadInsightList('expiring_products') }} />

        {/* Low Stock */}
        <div className="card flex flex-col">
          <div className="px-3 py-2.5 sm:px-4 border-b border-gray-100 dark:border-gray-700 flex items-center justify-between">
            <h2 className="font-semibold text-gray-900 dark:text-white">{t('low_stock_items')}</h2>
            {lowStockCount > 0 && (
              <span className="text-[10px] bg-yellow-100 dark:bg-yellow-900/30 text-yellow-700 dark:text-yellow-300 px-2 py-0.5 rounded-full font-medium">{lowStockCount}</span>
            )}
          </div>
          <div
            ref={lowStockListRef}
            className={`divide-y divide-gray-100 dark:divide-gray-700 ${CARD_LIST_BODY}`}
            aria-busy={lowStockLoadingMore}
            onScroll={(event) => {
              const node = event.currentTarget
              if (node.scrollHeight - node.scrollTop - node.clientHeight <= DASHBOARD_STOCK_ALERT_SCROLL_THRESHOLD_PX && lowStockHasMore) {
                void loadStockAlertPage('low', lowStockPage + 1)
              }
            }}
          >
            {!lowStockRows.length
              ? <p className="p-4 text-sm text-gray-400 text-center">{t('in_stock')}</p>
              : lowStockRows.map(p => (
                <button
                  key={p.id}
                  type="button"
                  className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left transition hover:bg-slate-50 dark:hover:bg-slate-800/50 sm:px-4"
                  onClick={() => setProductDetail({ ...p, insightType: 'low_stock' })}
                >
                  <div className="min-w-0">
                    <p className="detail-scroll-text text-sm text-gray-700 dark:text-gray-300">{p.name}</p>
                    {p.category && <p className="detail-scroll-text text-xs text-gray-400">{p.category}</p>}
                  </div>
                  <span className="badge-yellow shrink-0">{p.stock_quantity} {p.unit}</span>
                </button>
              ))}
          </div>
          {lowStockLoadingMore || lowStockLoadError ? (
            <div className="border-t border-gray-100 px-4 py-2 text-center text-[11px] text-slate-500 dark:border-gray-700">
              {lowStockLoadingMore
                ? (t('loading') || 'Loading...')
                : <button type="button" className="font-semibold text-blue-600 hover:underline dark:text-blue-400" onClick={() => void loadStockAlertPage('low', lowStockPage + 1)}>{lowStockLoadError} {translateOr('try_again', 'Try again')}</button>}
            </div>
          ) : null}
        </div>

        {/* Out Of Stock */}
        <div className="card flex flex-col">
          <div className="p-3 sm:p-4 border-b border-gray-100 dark:border-gray-700 flex items-center justify-between">
            <h2 className="font-semibold text-gray-900 dark:text-white">{t('out_of_stock') || 'No stock'}</h2>
            {outOfStockCount > 0 && (
              <span className="rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-medium text-red-700 dark:bg-red-900/30 dark:text-red-300">{outOfStockCount}</span>
            )}
          </div>
          <div
            ref={outOfStockListRef}
            className={`divide-y divide-gray-100 dark:divide-gray-700 ${CARD_LIST_BODY}`}
            aria-busy={outOfStockLoadingMore}
            onScroll={(event) => {
              const node = event.currentTarget
              if (node.scrollHeight - node.scrollTop - node.clientHeight <= DASHBOARD_STOCK_ALERT_SCROLL_THRESHOLD_PX && outOfStockHasMore) {
                void loadStockAlertPage('out', outOfStockPage + 1)
              }
            }}
          >
            {!outOfStockRows.length
              ? <p className="p-4 text-sm text-gray-400 text-center">{t('in_stock')}</p>
              : outOfStockRows.map(p => (
                <button
                  key={p.id}
                  type="button"
                  className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left transition hover:bg-slate-50 dark:hover:bg-slate-800/50 sm:px-4"
                  onClick={() => setProductDetail({ ...p, insightType: 'out_of_stock' })}
                >
                  <div className="min-w-0">
                    <p className="detail-scroll-text text-sm text-gray-700 dark:text-gray-300">{p.name}</p>
                    {p.category && <p className="detail-scroll-text text-xs text-gray-400">{p.category}</p>}
                  </div>
                  <span className="badge-red shrink-0">{p.stock_quantity} {p.unit}</span>
                </button>
              ))}
          </div>
          {outOfStockLoadingMore || outOfStockLoadError ? (
            <div className="border-t border-gray-100 px-4 py-2 text-center text-[11px] text-slate-500 dark:border-gray-700">
              {outOfStockLoadingMore
                ? (t('loading') || 'Loading...')
                : <button type="button" className="font-semibold text-blue-600 hover:underline dark:text-blue-400" onClick={() => void loadStockAlertPage('out', outOfStockPage + 1)}>{outOfStockLoadError} {translateOr('try_again', 'Try again')}</button>}
            </div>
          ) : null}
        </div>

        {/* Expiring Products */}
        {showBranchPerformance ? (
          <BranchPerformanceCard
            analytics={analytics}
            analyticsPending={analyticsPending}
            analyticsUnavailable={analyticsUnavailable}
            analyticsError={analyticsError}
            t={t}
            translateOr={translateOr}
            fmtUSD={fmtSplitUsd}
            onOpen={openBranchDetail}
            onViewMore={() => setBranchPerformanceListOpen(true)}
          />
        ) : null}

        {/* Recent imports -- a general list of the last few imported files
            (any type, any outcome), so it's discoverable and clickable the
            same way Sales/Inventory activity below is. Click a row to open
            that file's full report (ImportReportModal) -- counts, any
            warnings, and errors all live there rather than being summarized
            with a "warnings"-first framing up here. A small amber badge
            still calls out a job that did have warnings worth a look, but
            it's a detail on the row, not the reason the card exists.
            Deliberately always renders its container (previously gated
            the whole card, header included, on `recentImportFiles.length
            > 0` -- the only card on this dashboard that did that, unlike
            every sibling card above/below it which always renders and
            shows a "No data found" placeholder when empty. That made this
            specific card blink out of existence on first load before its
            fetch resolved, and stay gone for the rest of the session if
            that fetch ever failed silently -- reported as "the card
            sometimes disappears". Matches the same
            loading/empty/populated three-way the rest of the file uses. */}
        <div className="card flex flex-col">
          <div className="p-3 sm:p-4 border-b border-gray-100 dark:border-gray-700 flex items-center justify-between">
            <h2 className="font-semibold text-gray-900 dark:text-white flex items-center gap-1.5">
              <FileText className="w-4 h-4 text-slate-400" />
              {translateOr('recent_imports', 'Recent imports')}
            </h2>
          </div>
          <div className={`divide-y divide-gray-100 dark:divide-gray-700 ${CARD_LIST_BODY}`}>
            {recentImportFilesLoading
              ? <p className="p-4 text-sm text-gray-400 text-center">{translateOr('loading', 'Loading...', 'កំពុងផ្ទុក...')}</p>
              : recentImportFiles.length === 0
                ? <p className="p-4 text-sm text-gray-400 text-center">{translateOr('no_data', 'No data found', 'រកមិនឃើញទិន្នន័យ')}</p>
                : recentImportFiles.map((job) => (
                  <button
                    key={job.id}
                    type="button"
                    className="flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left transition hover:bg-slate-50 dark:hover:bg-slate-800/50 sm:px-4"
                    onClick={() => setImportReportJobId(job.id)}
                  >
                    <div className="min-w-0">
                      <p className="detail-scroll-text text-sm text-gray-700 dark:text-gray-300">
                        {job.fileName || `${job.type || 'products'} import`}
                      </p>
                      <p className="detail-scroll-text text-xs text-gray-400 capitalize">
                        {[job.created_at ? fmtTime(job.created_at) : job.status, job.fileName ? `${job.type || 'products'} import` : null].filter(Boolean).join(' \u00b7 ')}
                      </p>
                    </div>
                    {(job.warning_count || 0) > 0 && (
                      <span className="badge-yellow flex-shrink-0 flex items-center gap-1">
                        <AlertTriangle className="w-3 h-3" />
                        {job.warning_count} {translateOr('warnings_short', 'warnings')}
                      </span>
                    )}
                  </button>
                ))}
          </div>
          <DashboardViewMoreFooter show={recentImportFiles.length > 5} translateOr={translateOr} onClick={() => setRecentImportsListOpen(true)} />
        </div>

        <PaymentMethodCard
          analytics={analytics}
          analyticsPending={analyticsPending}
          analyticsUnavailable={analyticsUnavailable}
          analyticsError={analyticsError}
          translateOr={translateOr}
          fmtUSD={fmtSplitUsd}
          onOpen={openPaymentDetail}
        />
      </div>
      </section>

      <DashboardListModal
        open={recentSalesOpen}
        title={t('sales') || 'Sales'}
        subtitle={`${insightLists.recent_sales?.items.length ?? summary?.recent_sales?.length ?? 0} ${t('entries') || 'entries'}`}
        closeLabel={closeLabel}
        onClose={() => setRecentSalesOpen(false)}
      >
        <DashboardInsightListBody
          state={insightLists.recent_sales}
          translateOr={translateOr}
          emptyLabel={translateOr('no_data', 'No data found', 'រកមិនឃើញទិន្នន័យ')}
          renderRow={(sale: DashboardSale) => (
            <button
              key={`recent-sale-${sale.id}`}
              type="button"
              className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-slate-50 dark:hover:bg-slate-800/50"
              onClick={() => setRecentSaleDetail(sale)}
            >
              <div className="min-w-0">
                <div className="detail-scroll-text text-sm font-semibold text-gray-800 dark:text-gray-100">{sale.receipt_number || `#${sale.id}`}</div>
                <div className="detail-scroll-text text-xs text-gray-400">
                  {compactDashboardMetaParts([fmtTime(sale.created_at), sale.branch_name, sale.customer_name || t('walk_in') || 'General']).join(' | ')}
                </div>
              </div>
              <div className="shrink-0 text-right">
                <div className="flex items-baseline justify-end gap-1 whitespace-nowrap"><span className="font-semibold text-green-600">{fmtUSD(sale.total_usd || sale.total || 0)}</span>{(sale.total_khr || 0) > 0 ? <span className="text-[10px] text-gray-400">{fmtKHR(sale.total_khr || 0)}</span> : null}</div>
                <div className={`mt-1 inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${getDashboardSaleTone(sale)}`}>
                  {formatSaleStatus(sale)}
                </div>
              </div>
            </button>
          )}
        />
      </DashboardListModal>

      <DashboardListModal
        open={topProductsListOpen}
        title={t('top_products')}
        subtitle={`${(insightLists[topMode === 'qty' ? 'top_products_qty' : 'top_products']?.items.length ?? topList.length)} ${t('entries') || 'entries'}`}
        closeLabel={closeLabel}
        onClose={() => setTopProductsListOpen(false)}
      >
        <DashboardInsightListBody
          state={insightLists[topMode === 'qty' ? 'top_products_qty' : 'top_products']}
          translateOr={translateOr}
          emptyLabel={translateOr('no_data', 'No data found', 'រកមិនឃើញទិន្នន័យ')}
          renderRow={(p: DashboardProduct, i: number) => (
            <button
              key={`top-product-${i}`}
              type="button"
              className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-slate-50 dark:hover:bg-slate-800/50"
              onClick={() => { setTopProductsListOpen(false); setProductDetail({ ...p, insightType: 'top_product', rank: i + 1 }) }}
            >
              <div className="min-w-0"><span className="text-gray-400">{i + 1}.</span> <span className="text-sm text-gray-700 dark:text-gray-300">{p.product_name}</span></div>
              <div className="shrink-0 text-right text-sm font-semibold text-gray-900 dark:text-white">
                {topMode === 'qty' ? `${p.qty_sold} ${t('qty_sold')}` : fmtSplitUsd(p.revenue_usd)}
              </div>
            </button>
          )}
        />
      </DashboardListModal>

      <DashboardListModal
        open={topCustomersListOpen}
        title={t('top_customers')}
        subtitle={`${insightLists.top_customers?.items.length ?? (analytics?.topCustomers || []).length} ${t('entries') || 'entries'}`}
        closeLabel={closeLabel}
        onClose={() => setTopCustomersListOpen(false)}
      >
        <DashboardInsightListBody
          state={insightLists.top_customers}
          translateOr={translateOr}
          emptyLabel={translateOr('no_data', 'No data found', 'រកមិនឃើញទិន្នន័យ')}
          renderRow={(c: DashboardCustomer, i: number) => (
            <button
              key={`top-customer-${i}`}
              type="button"
              className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-slate-50 dark:hover:bg-slate-800/50"
              onClick={() => { setTopCustomersListOpen(false); setCustomerDetail({ ...c, rank: i + 1 }) }}
            >
              <div className="min-w-0"><span className="text-gray-400">{i + 1}.</span> <span className="text-sm text-gray-700 dark:text-gray-300">{c.customer_name || t('walk_in') || 'General'}</span></div>
              <div className="shrink-0 text-sm font-semibold text-green-700 dark:text-green-400">{fmtSplitUsd(c.net_revenue_usd || 0)}</div>
            </button>
          )}
        />
      </DashboardListModal>

      <DashboardListModal
        open={branchPerformanceListOpen}
        title={t('branch_performance')}
        subtitle={`${(analytics?.byBranch || []).length} ${t('entries') || 'entries'}`}
        closeLabel={closeLabel}
        onClose={() => setBranchPerformanceListOpen(false)}
      >
        {(analytics?.byBranch || []).map((branch, i) => (
          <button
            key={`branch-performance-${branch.branch_id || branch.branch_name || i}`}
            type="button"
            className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-slate-50 dark:hover:bg-slate-800/50"
            onClick={() => { setBranchPerformanceListOpen(false); openBranchDetail(branch) }}
          >
            <div className="min-w-0 text-sm text-gray-700 dark:text-gray-300">{branch.branch_name}</div>
            <div className="shrink-0 text-right"><div className="text-sm font-semibold text-gray-900 dark:text-white">{fmtSplitUsd(branch.revenue_usd || 0)}</div><div className="text-xs text-gray-400">{branch.count} {t('sale')}</div></div>
          </button>
        ))}
      </DashboardListModal>

      <DashboardListModal
        open={expiryAlertsListOpen}
        title={translateOr('product_expiry_alerts', 'Expiry alerts', 'ការជូនដំណឹងផុតកំណត់')}
        subtitle={`${insightLists.expiring_products?.items.length ?? (summary?.expiring_products || []).length} ${t('entries') || 'entries'}`}
        closeLabel={closeLabel}
        onClose={() => setExpiryAlertsListOpen(false)}
      >
        <DashboardInsightListBody
          state={insightLists.expiring_products}
          translateOr={translateOr}
          emptyLabel={translateOr('no_data', 'No data found', 'រកមិនឃើញទិន្នន័យ')}
          renderRow={(item: DashboardProduct) => (
            <button
              key={`expiry-${item.id}`}
              type="button"
              className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-slate-50 dark:hover:bg-slate-800/50"
              onClick={() => { setExpiryAlertsListOpen(false); openExpiryDetail(item) }}
            >
              <div className="min-w-0 break-words text-sm text-gray-700 dark:text-gray-300">{item.name}</div>
              <span className={`shrink-0 ${Number(item.days_until_expiry || 0) < 0 ? 'badge-red' : 'badge-yellow'}`}>{item.expiry_date}</span>
            </button>
          )}
        />
      </DashboardListModal>

      <DashboardListModal
        open={bestHourListOpen}
        title={t('best_hour')}
        subtitle={`${dashboardBusyHours.length} ${t('entries') || 'entries'}`}
        closeLabel={closeLabel}
        onClose={() => setBestHourListOpen(false)}
      >
        {dashboardBusyHours.map((hour, i) => (
          <button
            key={`best-hour-${hour.hour}`}
            type="button"
            className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-slate-50 dark:hover:bg-slate-800/50"
            onClick={() => { setBestHourListOpen(false); openHourDetail(hour, i + 1) }}
          >
            <div className="min-w-0 text-sm text-gray-700 dark:text-gray-300">{`#${i + 1} ${formatDashboardHourLabel(hour.hour)}`}</div>
            <div className="shrink-0 text-right"><div className="text-sm font-semibold text-gray-900 dark:text-white">{hour.count} {t('sale')}{hour.count !== 1 ? 's' : ''}</div><div className="text-xs text-green-600 dark:text-green-400">{fmtSplitUsd(hour.revenue_usd)}</div></div>
          </button>
        ))}
      </DashboardListModal>

      <DashboardListModal
        open={recentImportsListOpen}
        title={translateOr('recent_imports', 'Recent imports')}
        subtitle={`${recentImportFiles.length} ${t('entries') || 'entries'}`}
        closeLabel={closeLabel}
        onClose={() => setRecentImportsListOpen(false)}
      >
        {recentImportFiles.map((job) => (
          <button
            key={`recent-import-${job.id}`}
            type="button"
            className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-slate-50 dark:hover:bg-slate-800/50"
            onClick={() => { setRecentImportsListOpen(false); setImportReportJobId(job.id) }}
          >
            <div className="min-w-0">
              <p className="detail-scroll-text text-sm text-gray-700 dark:text-gray-300">{job.fileName || `${job.type || 'products'} import`}</p>
              <p className="detail-scroll-text text-xs text-gray-400 capitalize">{[job.created_at ? fmtTime(job.created_at) : job.status, job.fileName ? `${job.type || 'products'} import` : null].filter(Boolean).join(' · ')}</p>
            </div>
            {(job.warning_count || 0) > 0 && (
              <span className="badge-yellow flex-shrink-0 flex items-center gap-1"><AlertTriangle className="w-3 h-3" />{job.warning_count} {translateOr('warnings_short', 'warnings')}</span>
            )}
          </button>
        ))}
      </DashboardListModal>

      {recentSaleDetail && typeof document !== 'undefined' ? createPortal((
        <div className="modal-viewport-safe window-close-room fixed inset-0 z-[1050] flex items-end justify-center bg-black/50 p-0 sm:items-center sm:p-4" onClick={() => setRecentSaleDetail(null)}>
          <div className="modal-panel-safe window-close-above flex w-full flex-col rounded-t-2xl bg-white shadow-2xl dark:bg-gray-800 sm:max-w-sm sm:rounded-2xl pb-[env(safe-area-inset-bottom)] sm:pb-0" onClick={(event) => event.stopPropagation()}>
            <div className="flex items-center justify-between border-b border-gray-200 p-4 dark:border-gray-700">
              <div>
                <h2 className="font-bold text-gray-900 dark:text-white">{t('sale') || 'Sale'}</h2>
                <div className="detail-scroll-text mt-0.5 max-w-56 text-xs text-gray-400">{recentSaleDetail.receipt_number || `#${recentSaleDetail.id}`}</div>
              </div>
              <button type="button" onClick={() => setRecentSaleDetail(null)} className="window-close" aria-label={closeLabel} title={closeLabel}><X className="h-5 w-5" aria-hidden="true" /></button>
            </div>
            <div className="modal-scroll grid grid-cols-2 gap-2 p-4">
              {([
                { label: t('date') || 'Date', value: fmtTime(recentSaleDetail.created_at) },
                { label: t('status') || 'Status', value: formatSaleStatus(recentSaleDetail) },
                { label: t('total') || 'Total', value: fmtUSD(recentSaleDetail.total_usd || recentSaleDetail.total || 0) },
                { label: 'KHR', value: fmtKHR(recentSaleDetail.total_khr || 0) },
                { label: t('branch') || 'Branch', value: recentSaleDetail.branch_name || '--' },
                { label: t('customer') || 'Customer', value: recentSaleDetail.customer_name || t('walk_in') || 'General' },
                { label: t('cashier') || 'Cashier', value: recentSaleDetail.cashier_name || '--' },
                { label: t('items') || 'Items', value: String(getDashboardSaleItemCount(recentSaleDetail)) },
              ] as Array<{ label: ReactNode; value: ReactNode } | null>).filter((item): item is { label: ReactNode; value: ReactNode } => Boolean(item)).map((item, index) => (
                <div key={String(item.label || index)} className="rounded-xl border border-gray-100 bg-gray-50 px-3 py-2 dark:border-gray-700 dark:bg-gray-900/40">
                  <div className="text-[11px] uppercase tracking-wide text-gray-400">{item.label}</div>
                  <div className="detail-scroll-text mt-1 text-sm font-semibold text-gray-900 dark:text-white">{item.value}</div>
                </div>
              ))}
              {/* Only for someone who may open Sales (the Expenses "Open sale" link gates the same way): a custom role without it must not be offered a page it cannot read. */}
              {can('sales', 'view') ? (
                <button
                  type="button"
                  className="btn-secondary col-span-2 w-full"
                  onClick={() => {
                    // The sale on screen is the one the Sales page opens, not just the page (same handoff as the other Open sale links).
                    const target = saleLinkTarget(recentSaleDetail.id, recentSaleDetail.receipt_number)
                    queueEntitySearch('sales', target.search, 'hub:sales:sales', target.focus)
                    setRecentSaleDetail(null)
                    setRecentSalesOpen(false)
                    navigateTo('sales')
                  }}
                >
                  {translateOr('open_sales_page', 'Open sales page')}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ), document.body) : null}

      {/* Product detail modal. This and the two overlays below render
          through a portal to document.body (5.3): position:fixed anchors to
          the nearest transformed/contained ancestor, not the viewport, so an
          overlay rendered inline deep in the page tree can end up partially
          covering the screen the moment any wrapper gains a transform. The
          shared Modal and InfoHint already portal for exactly this reason. */}
      {productDetail && createPortal(
        <div className="modal-viewport-safe window-close-room fixed inset-0 z-[1050] flex items-end justify-center bg-black/50 p-0 sm:items-center sm:p-4" onClick={() => setProductDetail(null)}>
          <div className="modal-panel-safe window-close-above flex w-full flex-col rounded-t-2xl bg-white shadow-2xl dark:bg-gray-800 sm:max-w-sm sm:rounded-2xl pb-[env(safe-area-inset-bottom)] sm:pb-0" onClick={e=>e.stopPropagation()}>
            <div className="flex items-center justify-between p-4 border-b border-gray-200 dark:border-gray-700">
              <div className="min-w-0 flex-1">
                <h2 className="font-bold text-gray-900 dark:text-white">
                  {productDetail.insightType === 'low_stock' || productDetail.insightType === 'out_of_stock'
                    ? translateOr('inventory_item_details', 'Inventory item details')
                    : t('product_details')}
                </h2>
                <div className="break-words text-xs text-gray-400 mt-0.5">{productDetail.product_name || productDetail.name}</div>
              </div>
              <button type="button" onClick={() => setProductDetail(null)} className="window-close" aria-label={closeLabel} title={closeLabel}><X className="h-5 w-5" aria-hidden="true" /></button>
            </div>
            <div className="p-4 space-y-3 overflow-y-auto">
              <div className="grid grid-cols-2 gap-2">
                {(
                  productDetail.insightType === 'low_stock' || productDetail.insightType === 'out_of_stock'
                    ? [
                        { label: translateOr('current_stock', 'Current stock'), value: `${productDetail.stock_quantity || 0} ${productDetail.unit || ''}`.trim(), cls:'text-blue-600', bg:'bg-blue-50 dark:bg-blue-900/20' },
                        { label: translateOr('stock_status', 'Stock status'), value: productDetail.insightType === 'low_stock' ? translateOr('low_stock', 'Low stock') : translateOr('out_of_stock', 'No stock'), cls: productDetail.insightType === 'low_stock' ? 'text-amber-600' : 'text-red-600', bg: productDetail.insightType === 'low_stock' ? 'bg-amber-50 dark:bg-amber-900/20' : 'bg-red-50 dark:bg-red-900/20' },
                        { label: translateOr('low_stock_threshold', 'Low threshold'), value: effectiveLowStockThreshold(lowStockConfig, productDetail.low_stock_threshold), cls:'text-slate-700 dark:text-slate-200', bg:'bg-slate-100 dark:bg-slate-800' },
                        { label: translateOr('out_of_stock_threshold', 'Out threshold'), value: productDetail.out_of_stock_threshold ?? 0, cls:'text-slate-700 dark:text-slate-200', bg:'bg-slate-100 dark:bg-slate-800' },
                      ]
                    : [
                        { label: t('qty_sold'),  value: productDetail.qty_sold||0, cls:'text-blue-600', bg:'bg-blue-50 dark:bg-blue-900/20' },
                        { label: translateOr('revenue', 'Revenue'), value: fmtSplitUsd(productDetail.revenue_usd||0), cls:'text-green-600', bg:'bg-green-50 dark:bg-green-900/20' },
                      ]
                ).map(item => (
                  <div key={item.label} className={`${item.bg} rounded-xl p-3 text-center`}>
                    <div className={`text-lg font-bold ${item.cls}`}>{item.value}</div>
                    <div className="text-[10px] text-gray-500 mt-0.5">{item.label}</div>
                  </div>
                ))}
              </div>
              {productDetail.insightType === 'low_stock' || productDetail.insightType === 'out_of_stock' ? (
                <>
                  <div className="rounded-xl border border-gray-100 bg-gray-50 px-3 py-2 dark:border-gray-700 dark:bg-gray-900/40">
                    <div className="text-[11px] uppercase tracking-wide text-gray-400">{t('category') || 'Category'}</div>
                    <div className="detail-scroll-text mt-1 text-sm font-semibold text-gray-900 dark:text-white">{productDetail.category || '--'}</div>
                  </div>
                  <button
                    type="button"
                    className="btn-secondary w-full"
                    onClick={() => {
                      openInventoryOverview(productDetail.insightType === 'out_of_stock' ? 'out' : productDetail.insightType === 'low_stock' ? 'low' : 'all')
                    }}
                  >
                    {translateOr('open_inventory_page', 'Open inventory')}
                  </button>
                </>
              ) : (
                <>
                  {productDetail.rank ? (
                    <div className="rounded-xl border border-gray-100 bg-gray-50 px-3 py-2 text-center text-sm font-semibold text-gray-700 dark:border-gray-700 dark:bg-gray-900/40 dark:text-gray-200">
                      #{productDetail.rank} {translateOr('top_product', 'Top product')}
                    </div>
                  ) : null}
                  <div className="text-xs text-gray-400 text-center pt-1">{t('revenue_net_returns')}</div>
                </>
              )}
            </div>
          </div>
        </div>,
        document.body,
      )}

      {/* Customer detail modal -- portaled, see the product detail note. */}
      {customerDetail && createPortal(
        <div className="modal-viewport-safe window-close-room fixed inset-0 z-[1050] flex items-end justify-center bg-black/50 p-0 sm:items-center sm:p-4" onClick={() => setCustomerDetail(null)}>
          <div className="modal-panel-safe window-close-above flex w-full flex-col rounded-t-2xl bg-white shadow-2xl dark:bg-gray-800 sm:max-w-sm sm:rounded-2xl pb-[env(safe-area-inset-bottom)] sm:pb-0" onClick={e=>e.stopPropagation()}>
            <div className="flex items-center justify-between p-4 border-b border-gray-200 dark:border-gray-700">
              <div className="min-w-0 flex-1">
                <h2 className="font-bold text-gray-900 dark:text-white">{t('customer_details')}</h2>
                <div className="detail-scroll-text text-xs text-gray-400 mt-0.5">{customerDetail.customer_name || t('walk_in') || 'General'}</div>
              </div>
              <button type="button" onClick={() => setCustomerDetail(null)} className="window-close" aria-label={closeLabel} title={closeLabel}><X className="h-5 w-5" aria-hidden="true" /></button>
            </div>
            <div className="p-4 space-y-3 overflow-y-auto">
              <div className="grid grid-cols-2 gap-2">
                {[
                  { label: t('total_sales'),   value: customerDetail.sale_count,                     cls:'text-blue-600',   bg:'bg-blue-50 dark:bg-blue-900/20' },
                  { label: t('gross_revenue'), value: fmtSplitUsd(customerDetail.gross_revenue_usd||0),   cls:'text-purple-600', bg:'bg-purple-50 dark:bg-purple-900/20' },
                  { label: t('store_discounts') || 'Store discounts', value: fmtSplitUsd(customerDetail.store_discount_usd||0), cls:'text-amber-600', bg:'bg-amber-50 dark:bg-amber-900/20' },
                  { label: t('membership_discounts') || 'Membership discounts', value: fmtSplitUsd(customerDetail.membership_discount_usd||0), cls:'text-emerald-600', bg:'bg-emerald-50 dark:bg-emerald-900/20' },
                  { label: t('refunded') || 'Refunded', value: fmtSplitUsd(customerDetail.total_refund_usd||0), cls:'text-red-600', bg:'bg-red-50 dark:bg-red-900/20' },
                  { label: t('net_revenue'),   value: fmtSplitUsd(customerDetail.net_revenue_usd||0),     cls:'text-green-600',  bg:'bg-green-50 dark:bg-green-900/20' },
                ].map(item => (
                  <div key={item.label} className={`${item.bg} rounded-xl p-3 text-center`}>
                    <div className={`text-base font-bold ${item.cls}`}>{item.value}</div>
                    <div className="text-[10px] text-gray-500 mt-0.5">{item.label}</div>
                  </div>
                ))}
              </div>
              <div className="bg-gray-50 dark:bg-gray-700/50 rounded-xl p-3 flex justify-between items-center">
                <span className="text-xs text-gray-500">{t('avg_order_value')}</span>
                <span className="text-sm font-semibold text-gray-800 dark:text-gray-200">
                  {fmtUSD((customerDetail.sale_count || 0) > 0 ? (customerDetail.net_revenue_usd || 0)/(customerDetail.sale_count || 1) : 0)}
                </span>
              </div>
              <p className="text-[10px] text-gray-400 text-center">{t('net_revenue_desc')}</p>
              <button
                type="button"
                className="btn-secondary w-full"
                onClick={() => {
                  setCustomerDetail(null)
                  navigateTo('contacts')
                }}
              >
                {translateOr('open_contacts_page', 'Open contacts page')}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
      {/* KPI drill panel -- portaled, see the product detail note. */}
      {kpiDetail && createPortal(
        <div className="modal-viewport-safe window-close-room fixed inset-0 z-[1050] flex items-end justify-center bg-black/50 sm:items-center" onClick={() => setKpiDetail(null)}>
          <div className="modal-panel-safe window-close-above flex w-full flex-col rounded-2xl bg-white shadow-2xl dark:bg-gray-800 sm:max-w-sm" onClick={(event) => event.stopPropagation()}>
            <div className="flex items-center justify-between border-b border-gray-200 p-4 dark:border-gray-700">
              <div>
                <h2 className="font-bold text-gray-900 dark:text-white">{kpiDetail.label}</h2>
                <p className="text-xs text-gray-400 mt-1">{kpiDetail.sub ?? periodShort}</p>
              </div>
              <button type="button" onClick={() => setKpiDetail(null)} className="window-close" aria-label={closeLabel} title={closeLabel}><X className="h-5 w-5" aria-hidden="true" /></button>
            </div>
            <div className="modal-scroll p-4 space-y-2">
              {Array.isArray(kpiDetail.details) && kpiDetail.details.length ? kpiDetail.details.map((row, index) => (
                <div key={`${kpiDetail.id}-${index}`} className="rounded-xl border border-gray-100 bg-gray-50 px-3 py-2 dark:border-gray-700 dark:bg-gray-900/40">
                  <div className="text-[11px] uppercase tracking-wide text-gray-400">{row.label}</div>
                  <div className="mt-1 text-sm font-semibold text-gray-900 dark:text-white">{row.value}</div>
                </div>
              )) : null}
            </div>
          </div>
        </div>,
        document.body,
      )}
      {exportChoicesOpen && (
        <Suspense fallback={null}>
          <ExportChoiceDialog
            title={exportLabel}
            groups={dashboardExportGroups}
            onClose={() => setExportChoicesOpen(false)}
          />
        </Suspense>
      )}
      {importReportJobId && (
        <Suspense fallback={null}>
          <ImportReportModal jobId={importReportJobId} onClose={() => setImportReportJobId(null)} />
        </Suspense>
      )}
    </div>
  )
}
