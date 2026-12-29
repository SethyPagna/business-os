// Reports hub -- the Sales hub's "Reports" section, redesigned (Part 581 ask:
// per-sale profit list, multiple views, excel style + receipt style for
// mobile, multiple calculation options).
//
// One control row drives every view: the search box and the Start→End
// date/time range. Under it sits the ONE report list (every report this account
// may see, same names as their titles). Filters and Show sit beside the report
// title; the filter sheet keeps branch/status/payment, display style and
// currency. Exactly ONE view renders (Overview, By period, Sales list, Products, Customers, Cashiers,
// Payment methods, Hours, Days of week, Branches, Couriers, Returns,
// Expenses); each view is a ReportFrame with its own title-row actions,
// summary line, table/receipt body and drill-down folds. Every figure is a
// kernel figure (cloudflare/src/lib/salesAnalytics.ts): the views only
// arrange and present. Cost / profit never reach a non-admin (server-gated).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import BarChart3 from 'lucide-react/dist/esm/icons/bar-chart-3.js'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import Eye from 'lucide-react/dist/esm/icons/eye.js'
import Filter from 'lucide-react/dist/esm/icons/filter.js'
import SearchIcon from 'lucide-react/dist/esm/icons/search.js'
import { useApp as useAppHook } from '../../AppContext.tsx'
import { makeReportMoneyFormatter } from '../../utils/reportMoney.ts'
import { useIsCompactViewport, useIsWideViewport } from '../../utils/useViewport.ts'
import { useTodayRange } from '../shared/useTodayRange.ts'
import DateTimeRangePicker, { type DateTimeRange } from '../shared/DateTimeRangePicker.tsx'
import { statsPresetRange, STATS_PRESETS, type StatsPresetKey } from '../shared/statsStripPresets.ts'
import { Button, ControlRow, EmptyState, IconButton } from '../shared/kit'
import ChipRail, { RailChip } from '../shared/kit/ChipRail.tsx'
import { ALL_STATUSES, getStatusLabel } from './StatusBadge.tsx'
// Declares the `--ui-*` tokens the kit primitives read (they were ported onto
// this line without styles/tokens.css, so every one of them was undefined)
// plus this surface's density numbers and its Khmer line-box floor. See the
// long header in that file.
import './reports/reports-surface.css'
import { rangeSubtitle } from './reports/reportTypes.ts'
import ExpensesReport from './reports/ExpensesReport.tsx'
import GroupedReport from './reports/GroupedReport.tsx'
import OverviewReport from './reports/OverviewReport.tsx'
import PeriodReport from './reports/PeriodReport.tsx'
import type { ReportFilterRow } from './reports/ReportFilterRows.tsx'
import ReportOptionsFold from './reports/ReportOptionsFold.tsx'
import ReportSide from './reports/ReportSide.tsx'
import { ReportSlotsContext } from './reports/reportSlots.ts'
import ReportWindow from './reports/ReportWindow.tsx'
import ReturnsReport from './reports/ReturnsReport.tsx'
import SalesListReport from './reports/SalesListReport.tsx'
import ShiftReport from './reports/ShiftReport.tsx'
import {
  DEFAULT_REPORT_OPTIONS,
  REPORT_STORAGE_KEYS,
  defaultReportStyle,
  getReportView,
  normalizeReportOptions,
  normalizeReportStyle,
  persistReportStyleChoice,
  readStoredJson,
  resolveReportView,
  reportExportAllowed,
  reportQueryParams,
  visibleReportViews,
  writeStoredJson,
  type ReportFilters,
  type ReportOptions,
  type ReportExportPermissions,
  type ReportPermissions,
  type ReportScope,
  type ReportStyle,
  type ReportViewId,
} from './reports/reportModel.ts'
import type { DrillPatch, ReportViewProps } from './reports/reportTypes.ts'
import { branchHistoryLabel, showsBranchHistoryFilter } from '../../utils/branchScope.ts'
import { useBranchRows } from '../../utils/useBranchRows.ts'
import { peekReportsFocus, takeReportsFocus, REPORTS_FOCUS_EVENT, type ReportsFocus } from './reports/reportsFocus.ts'

type ReportsHubAppContext = {
  t: (key: string) => string | undefined
  fmtUSD: (value: number | string) => string
  fmtKHR: (value: number | string) => string
  khrToUsd: (value: unknown) => number
  usdToKhr: (value: unknown) => number
  getPermissionTier: (key: string) => string
  can: (permissionKey: string, actionKey: string) => boolean
  settings?: { pos_payment_methods?: unknown; currency_usd_symbol?: unknown }
}
const useApp = useAppHook as unknown as () => ReportsHubAppContext

// Retired methods still exist on old sales; they stay OUT of the filter list
// (same rule the old daily report applied).
const RETIRED_PAYMENT_METHODS = new Set(['pi pay', 'transfer'])
const PAYMENT_METHOD_FALLBACK = ['Cash', 'Card', 'ABA Bank', 'Wing', 'KHQR']
const SEARCH_DEBOUNCE_MS = 250
const NO_SLOTS = {}

type MobileRangePreset = StatsPresetKey

export function mobilePresetRange(preset: MobileRangePreset, now?: Date): DateTimeRange {
  return statsPresetRange(preset, now)
}

export function activeMobilePreset(range: DateTimeRange, now?: Date): MobileRangePreset | null {
  for (const { id: preset } of STATS_PRESETS) {
    const candidate = mobilePresetRange(preset, now)
    if (range.startDate === candidate.startDate && range.endDate === candidate.endDate) return preset
  }
  return null
}

/** The POS payment-method list from settings (JSON), retired methods dropped; the fallback when unset/malformed. */
export function parsePaymentMethods(raw: unknown): string[] {
  try {
    const parsed = typeof raw === 'string' ? (JSON.parse(raw || '[]') as unknown) : raw
    if (!Array.isArray(parsed)) return PAYMENT_METHOD_FALLBACK
    const seen = new Set<string>()
    const methods = parsed
      .map((m) => (typeof m === 'string' ? m : m && typeof m === 'object' ? String((m as { name?: unknown; label?: unknown; value?: unknown }).name ?? (m as { label?: unknown }).label ?? (m as { value?: unknown }).value ?? '') : ''))
      .map((m) => m.trim())
      .filter((m) => m && !RETIRED_PAYMENT_METHODS.has(m.toLowerCase()) && !seen.has(m.toLowerCase()) && !!seen.add(m.toLowerCase()))
    return methods.length ? methods : PAYMENT_METHOD_FALLBACK
  } catch {
    return PAYMENT_METHOD_FALLBACK
  }
}

// SalesHubPage still passes the compatibility `embedded` prop. Layout no
// longer branches on it: the gutter is unconditional in reports-surface.css.
export default function ReportsHub(_props: { embedded?: boolean } = {}) {
  const { t, fmtUSD, fmtKHR, khrToUsd, usdToKhr, getPermissionTier, can, settings } = useApp()
  const trh = useCallback((key: string, fallback: string): string => { const v = t(key); return v && v !== key ? v : fallback }, [t])
  const tStr = useCallback((key: string): string => { const v = t(key); return v == null ? key : v }, [t])
  const compact = useIsCompactViewport()
  const wide = useIsWideViewport()

  // Read effective action authority, not just the coarse tier: an explicit
  // section:view=false must remove that domain's tabs and Overview block.
  const canSales = can('sales', 'view')
  const canReturns = can('returns', 'view')
  const canFees = can('fees', 'view')
  const canShift = getPermissionTier('sales') === 'full' || getPermissionTier('pos') === 'full'
  const perms = useMemo<ReportPermissions>(() => ({ sales: canSales, returns: canReturns, fees: canFees, shift: canShift }), [canFees, canReturns, canSales, canShift])
  const exportPermissions = useMemo<ReportExportPermissions>(() => ({
    sales: can('sales', 'export'),
    returns: can('returns', 'export'),
    fees: can('fees', 'export'),
  }), [can])
  const permsRef = useRef(perms)
  const exportPermissionsRef = useRef(exportPermissions)
  permsRef.current = perms
  exportPermissionsRef.current = exportPermissions
  // The branch rows decide whether a branch filter / Branches report is worth
  // offering at all (utils/branchScope.ts). Not loaded yet = today's behaviour.
  const branchRows = useBranchRows()
  const reportScope = useMemo<ReportScope>(
    () => ({ branchComparison: branchRows === null || showsBranchHistoryFilter(branchRows) }),
    [branchRows],
  )
  const views = useMemo(() => visibleReportViews(perms, reportScope), [perms, reportScope])

  // ---- persisted choices (view, style, calculation options) ----
  const storage = typeof window !== 'undefined' ? window.localStorage : null
  // A link from another page (Inventory check's Sales) names the view, the search and the dates this report opens with; it is read once here
  // (peeked while rendering, so a second render sees the same answer, and consumed after mount).
  const arrival = useRef<ReportsFocus | null | undefined>(undefined)
  if (arrival.current === undefined) arrival.current = peekReportsFocus()
  const [viewId, setViewId] = useState<ReportViewId | null>(() => resolveReportView(arrival.current ? arrival.current.view : readStoredJson(storage, REPORT_STORAGE_KEYS.view, (raw) => raw), perms, reportScope))
  const [styleChoice, setStyleChoice] = useState<ReportStyle | null>(() => readStoredJson(storage, REPORT_STORAGE_KEYS.style, normalizeReportStyle))
  const [options, setOptions] = useState<ReportOptions>(() => readStoredJson(storage, REPORT_STORAGE_KEYS.options, normalizeReportOptions))
  const style: ReportStyle = styleChoice ?? defaultReportStyle(compact)
  const resolvedViewId = resolveReportView(viewId, perms, reportScope)
  useEffect(() => { setViewId((cur) => resolveReportView(cur, perms, reportScope)) }, [perms, reportScope])
  useEffect(() => { if (resolvedViewId) writeStoredJson(storage, REPORT_STORAGE_KEYS.view, resolvedViewId) }, [resolvedViewId, storage])
  useEffect(() => { persistReportStyleChoice(storage, styleChoice) }, [styleChoice, storage])
  useEffect(() => { writeStoredJson(storage, REPORT_STORAGE_KEYS.options, options) }, [options, storage])
  // Resolve synchronously as well as in the state effect. That prevents a
  // revoked Shift view from rendering long enough to issue one stale request.
  const view = resolvedViewId ? getReportView(resolvedViewId) : null
  const canExportReport = useCallback(
    () => !!view && reportExportAllowed(view, permsRef.current, exportPermissionsRef.current),
    [view],
  )
  const supportsTime = !!view?.supportsTime
  const supportsSaleFilters = !!view?.supportsSaleFilters
  const supportsSearch = !!view?.supportsSearch
  const onOptionsChange = useCallback((patch: Partial<ReportOptions>) => setOptions((cur) => ({ ...cur, ...patch })), [])

  // ---- filters ----
  // An empty range left the Expenses report without an actionable initial
  // request. Today gives every report a concrete, business-time scope.
  const [range, setRange] = useTodayRange()
  const [branchFilter, setBranchFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [paymentFilter, setPaymentFilter] = useState('')
  const [searchText, setSearchText] = useState('')
  const [search, setSearch] = useState('')
  useEffect(() => {
    const focus = arrival.current
    if (!focus) return
    setRange((current) => ({ ...current, startDate: focus.startDate, endDate: focus.endDate }))
    setSearchText(focus.search); setSearch(focus.search)
    takeReportsFocus()
  }, [])
  // The page can already be open when the link is followed.
  useEffect(() => {
    const follow = () => {
      const focus = takeReportsFocus()
      if (!focus) return
      setViewId((current) => resolveReportView(focus.view, permsRef.current, reportScope) ?? current)
      setRange((current) => ({ ...current, startDate: focus.startDate, endDate: focus.endDate }))
      setSearchText(focus.search); setSearch(focus.search)
    }
    window.addEventListener(REPORTS_FOCUS_EVENT, follow)
    return () => window.removeEventListener(REPORTS_FOCUS_EVENT, follow)
  }, [reportScope])
  useEffect(() => {
    const handle = window.setTimeout(() => setSearch(searchText.trim()), SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(handle)
  }, [searchText])

  // Views without a clock are date-only ledgers. If a user narrows a sales
  // view to a time window and then switches, restore full-day bounds so no
  // hidden time filter survives while the 24-hour control is absent.
  useEffect(() => {
    if (supportsTime) return
    setRange((current) => current.startTime === '00:00' && current.endTime === '23:59'
      ? current
      : { ...current, startTime: '00:00', endTime: '23:59' })
  }, [supportsTime])

  // A filter over HISTORY: a retired branch stays selectable (labelled), since
  // its sales still belong to it.
  const branchOptions = useMemo<Array<{ value: string; label: string }>>(() => [
    { value: '', label: trh('all_branches', 'All Branches') },
    ...(branchRows ?? []).map((branch) => ({ value: String(branch.id), label: branchHistoryLabel(branch, trh('inactive', 'Inactive')) })),
  ], [branchRows, trh])
  const statusOptions = useMemo<Array<{ value: string; label: string }>>(() => [
    { value: '', label: trh('all_statuses', 'All statuses') },
    ...ALL_STATUSES.map((status) => ({ value: status, label: getStatusLabel(status, tStr) })),
  ], [tStr, trh])
  const paymentOptions = useMemo<Array<{ value: string; label: string }>>(() => {
    const methods = parsePaymentMethods(settings?.pos_payment_methods)
    // A filter picked through a drill-down (e.g. a legacy method) must stay selectable.
    if (paymentFilter && !methods.some((m) => m.toLowerCase() === paymentFilter.toLowerCase())) methods.push(paymentFilter)
    return [{ value: '', label: trh('all_payment_methods', 'All methods') }, ...methods.map((m) => ({ value: m, label: m }))]
  }, [settings?.pos_payment_methods, paymentFilter, trh])

  const filters = useMemo<ReportFilters>(() => ({
    startDate: range.startDate || '',
    endDate: range.endDate || '',
    startTime: range.startTime || '',
    endTime: range.endTime || '',
    branchId: branchFilter,
    status: statusFilter,
    paymentMethod: paymentFilter,
  }), [range, branchFilter, statusFilter, paymentFilter])
  const rangeError = useMemo(() => {
    if (!view) return ''
    try { reportQueryParams(filters, view); return '' } catch {
      return !filters.startDate || !filters.endDate
        ? trh('please_select_start_end_dates', 'Pick both dates')
        : `${trh('end_date', 'End date')} / ${trh('end_time', 'End time')} ≥ ${trh('start_date', 'Start date')} / ${trh('start_time', 'Start time')}`
    }
  }, [filters, view, trh])
  const activeFilterCount = (branchFilter ? 1 : 0) + (supportsSaleFilters ? (statusFilter ? 1 : 0) + (paymentFilter ? 1 : 0) : 0)
  const clearFilters = () => { setBranchFilter(''); setStatusFilter(''); setPaymentFilter('') }

  // Display-only money formatter: the raw usd+khr amounts stay the single
  // source of truth; the Currency option only changes how they're shown.
  const fmtMoney = useMemo(
    () => makeReportMoneyFormatter({ displayCurrency: options.currency, fmtUSD, fmtKHR, khrToUsd, usdToKhr }),
    [options.currency, fmtUSD, fmtKHR, khrToUsd, usdToKhr],
  )
  // Split rows print 4 places so they add up to the window figure exactly
  // (owner, 13 Oct 2026); headline totals keep fmtMoney's cents.
  const usdSymbol = String(settings?.currency_usd_symbol || '$')
  const fmtBucketMoney = useMemo(
    () => makeReportMoneyFormatter({ displayCurrency: options.currency, fmtUSD, fmtKHR, khrToUsd, usdToKhr, usdSymbol }, 4),
    [options.currency, fmtUSD, fmtKHR, khrToUsd, usdToKhr, usdSymbol],
  )
  const khrToUsdNum = useCallback((khr: number) => Number(khrToUsd(khr)) || 0, [khrToUsd])

  // ---- drill-downs from a view into the per-receipt list ----
  const onDrill = useCallback((patch: DrillPatch) => {
    if (patch.startDate || patch.endDate) setRange((cur) => ({ ...cur, startDate: patch.startDate ?? cur.startDate, endDate: patch.endDate ?? cur.endDate }))
    if (patch.search != null) { setSearchText(patch.search); setSearch(patch.search.trim()) }
    if (patch.paymentMethod != null) setPaymentFilter(patch.paymentMethod)
    if (patch.branchId != null) setBranchFilter(patch.branchId)
    if (patch.view) setViewId((cur) => resolveReportView(patch.view, perms) ?? cur)
  }, [perms])

  // ---- the one filter menu ----
  // Part 586 folded the former four control-row citizens (a Filters fold, a
  // style IconButton, an Options button and an OverflowMenu) into ONE menu,
  // so the row is just: search · range · Filters.
  const [optionsOpen, setOptionsOpen] = useState(false)
  // Compact tier only: after Show, the filter card folds to one line (the
  // range) with a handle, so the results start at the top of the
  // screen -- the old-POS reference (owner, Sep 5 2026, screenshots #3/#4:
  // the panel collapses behind a handle once SHOW is pressed). It opens
  // again from the handle, and stays open until the next Show.
  const [controlsFolded, setControlsFolded] = useState(false)
  const optionsAnchor = useRef<HTMLElement | null>(null)

  const searchInput = supportsSearch ? (
    <div className="relative min-w-0">
      <SearchIcon className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ui-ink-3)]" aria-hidden="true" />
      <input
        type="search"
        value={searchText}
        onChange={(e) => setSearchText(e.target.value)}
        placeholder={trh('search', 'Search')}
        aria-label={trh('search', 'Search')}
        className="h-7 w-full rounded-[var(--ui-radius-sm)] border border-[var(--ui-line)] bg-[var(--ui-surface)] pl-7 pr-2 text-[length:var(--ui-size-body)] text-[var(--ui-ink)] placeholder:text-[var(--ui-ink-3)] focus:outline-none focus:ring-2 focus:ring-[var(--ui-focus)]"
      />
    </div>
  ) : null

  // The one report list: the model's order and permission rules, each name the same as the report's title.
  const reportList = views.length ? (
    <ChipRail label={trh('reports', 'Reports')} data-reports-list="">
      {views.map((v) => (
        <RailChip key={v.id} selected={resolvedViewId === v.id} onClick={() => setViewId(v.id)}>
          {trh(v.labelKey, v.fallback)}
        </RailChip>
      ))}
    </ChipRail>
  ) : null
  const searchSlot = searchInput ? <div className="min-w-[9rem] flex-1 sm:max-w-[22rem]">{searchInput}</div> : null

  // One row per filter this report uses, then how it is drawn and in which currency.
  const pickRow = (id: string, label: string, current: string, options: Array<{ value: string; label: string }>, pick: (value: string) => void): ReportFilterRow => ({
    id,
    label,
    options: options.map((o) => ({ id: o.value, label: o.label, active: o.value === current, onClick: () => pick(o.value) })),
  })
  const filterRows: ReportFilterRow[] = [
    ...(showsBranchHistoryFilter(branchRows) ? [pickRow('branch', trh('branch', 'Branch'), branchFilter, branchOptions, setBranchFilter)] : []),
    ...(supportsSaleFilters ? [
      pickRow('status', trh('status', 'Status'), statusFilter, statusOptions, setStatusFilter),
      pickRow('payment', trh('payment_method', 'Payment method'), paymentFilter, paymentOptions, setPaymentFilter),
    ] : []),
    pickRow('display', trh('display', 'Display settings'), style, [
      { value: 'excel', label: trh('rpt_style_excel', 'Excel style') },
      { value: 'receipt', label: trh('rpt_style_receipt', 'Receipt style') },
    ], (value) => setStyleChoice(value as ReportStyle)),
    pickRow('currency', trh('rpt_currency', 'Currency'), options.currency, [
      { value: 'usd', label: 'USD' },
      { value: 'khr', label: 'KHR' },
      { value: 'both', label: trh('rpt_currency_both', 'Both') },
    ], (value) => onOptionsChange({ currency: value as ReportOptions['currency'] })),
  ]
  const optionsAreDefault = options.currency === DEFAULT_REPORT_OPTIONS.currency
  const styleIsDefault = styleChoice == null
  // The badge counts everything the menu now owns, so a person can see at a
  // glance that a non-default display choice is in force without opening it.
  const menuCount = activeFilterCount + (optionsAreDefault ? 0 : 1) + (styleIsDefault ? 0 : 1)
  const filtersLabel = `${trh('filters', 'Filters')}${menuCount ? ` · ${menuCount}` : ''}`
  const filtersButton = (
    <span ref={(el) => { optionsAnchor.current = el }} className="relative inline-flex shrink-0">
      <IconButton
        label={filtersLabel}
        icon={<Filter className="h-3.5 w-3.5" />}
        variant="secondary"
        className="reports-filter-trigger"
        onClick={() => setOptionsOpen((o) => !o)}
      />
      {menuCount ? (
        <span aria-hidden="true" className="pointer-events-none absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--ui-ink)] px-1 text-[10px] font-semibold leading-none text-[var(--ui-ground)]">{menuCount}</span>
      ) : null}
    </span>
  )

  const resetChoices = () => { clearFilters(); setStyleChoice(null); setOptions({ ...DEFAULT_REPORT_OPTIONS, granularity: options.granularity }) }
  // The report draws its export button at the foot of the wide controls side.
  const [exportSlot, setExportSlot] = useState<HTMLElement | null>(null)
  const sideSlots = useMemo(() => ({ exportSlot }), [exportSlot])

  const showReports = () => {
    setSearch(searchText.trim())
    setOptionsOpen(false)
    if (compact) setControlsFolded(true)
  }
  const reportControlRow = (
    <span className="reports-title-actions">
      {filtersButton}
      <Button className="reports-show-action" icon={<Eye className="h-3.5 w-3.5" />} onClick={showReports}>
        {trh('show', 'Show')}
      </Button>
    </span>
  )

  const viewProps: ReportViewProps | null = view ? {
    view,
    filters,
    search: supportsSearch ? search : '',
    exportScopeKey: supportsSearch ? searchText : '',
    options,
    style,
    fmtMoney,
    fmtBucketMoney,
    khrToUsd: khrToUsdNum,
    tr: trh,
    t: tStr,
    perms,
    canExport: canExportReport,
    compact,
    onDrill,
    onOptionsChange,
    titleControl: wide ? undefined : reportControlRow,
  } : null

  const mobilePresets = STATS_PRESETS.map((preset) => ({ id: preset.id, label: trh(preset.key, preset.fallback) }))
  const selectedMobilePreset = activeMobilePreset(range)
  const rangePicker = (
    <DateTimeRangePicker
      value={range}
      onChange={setRange}
      t={t}
      showTime={supportsTime}
      continuous
      showQuickRanges={false}
      showCalendarIcon={false}
      compactTriggerLabels={wide}
      triggerClassName={compact ? 'reports-mobile-range flex w-full min-w-0 items-center gap-2 rounded-md px-3 py-2'
        : wide ? 'reports-side-range flex w-full min-w-0 items-center justify-center gap-1 rounded-md px-1' : undefined}
    />
  )

  const presetControls = (
    <ChipRail label={trh('quick_range', 'Quick range')} data-reports-presets="">
      {mobilePresets.map((preset) => (
        <RailChip key={preset.id} selected={selectedMobilePreset === preset.id}
          onClick={() => setRange(mobilePresetRange(preset.id))}>
          {preset.label}
        </RailChip>
      ))}
    </ChipRail>
  )

  const report = (props: ReportViewProps) => rangeError ? (
    <div role="alert" className="min-w-0 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/20 dark:text-amber-100">
      <p className="font-semibold">{trh('date_time_range', 'Date and time range')}</p>
      <p className="break-words">{rangeError}</p>
    </div>
  ) : props.view.id === 'overview' ? <OverviewReport {...props} />
    : props.view.id === 'shift' ? <ShiftReport {...props} />
      : props.view.id === 'periods' ? <PeriodReport {...props} />
        : props.view.id === 'sales' ? <SalesListReport {...props} />
          : props.view.id === 'returns' ? <ReturnsReport {...props} />
            : props.view.id === 'expenses' ? <ExpensesReport {...props} />
              : <GroupedReport key={props.view.id} {...props} />

  // On a phone every other report opens in a window over the Overview; with more room it takes the Overview's place on the
  // page, under the dates and the list of reports (owner, 30 Dec: on a tablet the window hid both). The Overview behind it keeps
  // the filters it was last shown with, so a change made in the window costs no second read, and one that was never
  // shown is not read until the window closes.
  const windowed = compact && !!view && view.id !== 'overview' && views.some((v) => v.id === 'overview')
  const overviewSeen = useRef(false)
  if (view?.id === 'overview') overviewSeen.current = true
  const overviewFilters = useRef(filters)
  if (!windowed) overviewFilters.current = filters
  const overviewBehind: ReportViewProps | null = windowed && overviewSeen.current && viewProps ? {
    ...viewProps,
    view: getReportView('overview'),
    filters: overviewFilters.current,
    search: '',
    exportScopeKey: '',
    canExport: () => reportExportAllowed(getReportView('overview'), permsRef.current, exportPermissionsRef.current),
  } : null

  const body = !viewProps || !view ? (
    <EmptyState icon={<BarChart3 className="h-5 w-5" />} title={trh('reports', 'Reports')} text={trh('rpt_no_access', 'No report is available for your permissions.')} />
  ) : (
    // The Overview keeps its place in this list, so opening and closing a window never reloads it.
    <>
      {!windowed ? report(viewProps) : overviewBehind ? <OverviewReport {...overviewBehind} /> : null}
      {windowed ? (
        <ReportWindow title={trh(view.labelKey, view.fallback)} onClose={() => setViewId('overview')}>
          <div className="reports-window-controls">
            {searchInput ? <div className="reports-window-search">{searchInput}</div> : null}
            {rangePicker}
            {filtersButton}
          </div>
          {presetControls}
          {report({ ...viewProps, titleControl: undefined })}
        </ReportWindow>
      ) : null}
    </>
  )

  // Once Show is pressed, only the date/search card folds. The report list and
  // the report's title with Filters/Show stay below, so the selected title is
  // never repeated in this handle.
  const foldedControls = (
    <section className="reports-mobile-controls" aria-label={trh('filters', 'Report filters')}>
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          className="flex min-h-[44px] min-w-0 flex-1 items-center gap-2 text-left"
          aria-expanded={false}
          aria-label={trh('show_filters', 'Show filters')}
          onClick={() => setControlsFolded(false)}
        >
          <ChevronDown className="h-4 w-4 shrink-0 text-[var(--ui-ink-3)]" />
          {/* The folded handle's only text is the active range ("dd/mm/yyyy –
              dd/mm/yyyy 08:00–17:00"), so an ellipsis here hides exactly the
              thing the handle exists to report. It scrolls sideways instead
              (`detail-scroll-text`, the app-wide scroller), which also keeps
              the date and its time on ONE row -- the date-range rule -- on a
              narrow phone. */}
          <span className="detail-scroll-text min-w-0 text-[length:var(--ui-size-meta)] text-[var(--ui-ink-2)]">{rangeSubtitle(filters, trh)}</span>
        </button>
      </div>
    </section>
  )

  const fold = (
    <ReportOptionsFold
      open={optionsOpen}
      onClose={() => setOptionsOpen(false)}
      anchorRef={optionsAnchor}
      onReset={resetChoices}
      tr={trh}
      rows={filterRows}
      resetDisabled={!menuCount}
    />
  )

  const stackedControls = (
    <>
      {compact ? (controlsFolded ? foldedControls : (
        <section className="reports-mobile-controls" aria-label={trh('filters', 'Report filters')}>
          {searchInput}
          <div className="reports-mobile-primary">{rangePicker}</div>
          {presetControls}
        </section>
      )) : (
        <div className="reports-desktop-controls report-segment">
          <ControlRow className="reports-desktop-primary" sticky search={searchSlot} range={rangePicker} filters={null} actions={null} overflow={null} />
          {presetControls}
        </div>
      )}
      {reportList}
    </>
  )

  // The Overview keeps one place in the tree at every width, so crossing 1280 px never reloads it. Any other report moves
  // between the page and its window there, and is read again.
  return (
    <div className={wide ? 'reports-wide' : 'space-y-2'} data-reports-hub data-reports-wide={wide ? '' : undefined}>
      {wide ? (
        <ReportSide
          tr={trh}
          rangePicker={rangePicker}
          presets={mobilePresets}
          selectedPreset={selectedMobilePreset}
          onPreset={(id) => setRange(mobilePresetRange(id))}
          views={views}
          viewId={resolvedViewId}
          onView={setViewId}
          search={searchInput}
          filterRows={filterRows}
          onReset={resetChoices}
          resetDisabled={!menuCount}
          exportRef={setExportSlot}
        />
      ) : stackedControls}

      <div className="reports-side-report" data-reports-report={wide ? '' : undefined}>
        <ReportSlotsContext.Provider value={wide ? sideSlots : NO_SLOTS}>{body}</ReportSlotsContext.Provider>
      </div>

      {wide ? null : fold}
    </div>
  )
}
