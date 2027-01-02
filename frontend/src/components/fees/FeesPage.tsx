import HiddenColumns from '../shared/HiddenColumns.tsx'
import Sentences from '../shared/Sentences.tsx'
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FeeBranchOption } from './FeeForm.tsx'

type BranchModule = typeof import('../../api/branchTransport.ts')
let branchModulePromise: Promise<BranchModule> | null = null
function loadBranchModule(): Promise<BranchModule> {
  if (!branchModulePromise) branchModulePromise = import('../../api/branchTransport.ts')
  return branchModulePromise
}
import Pencil from 'lucide-react/dist/esm/icons/pencil.js'
import Plus from 'lucide-react/dist/esm/icons/plus.js'
import Receipt from 'lucide-react/dist/esm/icons/receipt.js'
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.js'
import History from 'lucide-react/dist/esm/icons/history.js'
import HandCoins from 'lucide-react/dist/esm/icons/hand-coins.js'
import Download from 'lucide-react/dist/esm/icons/download.js'
import Trash2 from 'lucide-react/dist/esm/icons/trash-2.js'
import Tags from 'lucide-react/dist/esm/icons/tags.js'
import { useApp as useAppHook, useSync as useSyncHook } from '../../AppContext.tsx'
import Modal from '../shared/Modal'
import { DetailRow, DetailRowGroup } from '../shared/DetailRows.tsx'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import MinimizeButton from '../shared/MinimizeButton.tsx'
import SearchInput from '../shared/SearchInput'
import FilterMenu, { type FilterOption } from '../shared/FilterMenu'
import PaginationControls, { DEFAULT_PAGE_SIZE, clampPage, TopPager } from '../shared/PaginationControls'
import ToolbarPagerRow from '../shared/ToolbarPagerRow.tsx'
import { useIsPageActive } from '../shared/pageActivity'
import PendingReviewSync from '../shared/PendingReviewSync'
import PendingReviewTag from '../shared/PendingReviewTag'
import { refreshPendingReviewAfterWrite } from '../../utils/pendingReviewTargets.ts'
import {
  beginTrackedRequest,
  invalidateTrackedRequest,
  isTrackedRequestCurrent,
  withLoaderTimeout,
} from '../../utils/loaders.ts'
import { beginKeyedAction, finishKeyedAction } from '../../utils/actionGuards.ts'
import { cacheInvalidate, isWriteConflictError } from '../../api/http.ts'
import { BUILTIN_FEE_TYPES } from '../../utils/feeTypeName.ts'
import {
  createFee as createFeeRequest,
  deleteFee as deleteFeeRequest,
  feeDeleteStaleKind,
  getFee as getFeeRequest,
  getAllFeesForExport,
  getFees as getFeesRequest,
  getFeeTypes,
  getFeesReport,
  feeRangeParams,
  updateFee as updateFeeRequest,
  type FeeListResult,
  type FeePayload,
  type FeeRecord,
  type FeeTypeEntry,
} from '../../api/feesTransport.ts'
import FeeForm, { feeFormDraftBaseKey, feeFormWorkKey, feeTypeDisplayName } from './FeeForm.tsx'
import EntityLink from '../shared/EntityLink.tsx'
import { catalogRefusalText, feeRefusalField } from './expenseCatalogErrors.ts'
import StatsStrip, { type StatCardDef } from '../shared/StatsStrip.tsx'
import ShiftHistoryModal from '../shifts/ShiftHistoryModal.tsx'
import type { ExportSource } from '../shared/ExportStepsDialog.tsx'
import type { ExportRequest } from '../../utils/exportSteps.ts'
import SectionExportAction from '../shared/SectionExportAction.tsx'
import { makeReportMoneyFormatter } from '../../utils/reportMoney.ts'
import { useTodayRange } from '../shared/useTodayRange.ts'
import { fmtClock24, fmtDateOnly, fmtDateTime24 } from '../../utils/formatters.ts'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { toolbarIconButtonClassName } from '../shared/toolbarButtonStyles.ts'
import { branchHistoryLabel, showsBranchHistoryFilter } from '../../utils/branchScope.ts'
import {
  RESTORE_WORK_EVENT,
  consumePendingRestore,
  markRestoreHandled,
  minimizeWork,
  reparkDeniedRestore,
  type MinimizedWorkEntry,
} from '../../utils/minimizedWork.ts'
import { clearWorkDraft, flushPendingWorkDraft } from '../../utils/workDrafts.ts'
import { draftAuthorityChangedText, isDraftAuthorityCurrent } from '../../utils/draftAuthority.ts'
import { useFrozenDraftAuthority } from '../../utils/useFrozenDraftAuthority.ts'
import { saleLinkTarget } from '../sales/salesFocus.ts'
import { picksParam, togglePick } from '../../utils/filterPicks.ts'
import ColumnResizeHandle from '../shared/ColumnResizeHandle.tsx'
import { useColumnWidths } from '../shared/useColumnWidths.ts'

const ExportStepsDialog = lazyRetry(() => import('../shared/ExportStepsDialog.tsx'), 'fees-export-steps')
const ExpenseLabelManagerModal = lazyRetry(() => import('./ExpenseLabelManagerModal'), 'expense-label-manager-modal')

type TranslateFn = (key: string) => string | undefined
type NotifyFn = (message: unknown, type?: string, duration?: number) => void

interface FeesAppContextValue {
  // Tier-aware read (utils/permissions.ts). Fees needs the TIER rather than
  // a per-action boolean, because nothing here is blocked -- it needs to
  // know whether a delete will queue, not whether it is allowed.
  getPermissionTier: (key: string) => string
  can: (permissionKey: string, actionKey: string) => boolean
  t: TranslateFn
  notify: NotifyFn
  fmtUSD: (value: unknown) => string
  fmtKHR: (value: unknown) => string
  khrToUsd: (value: unknown) => number
  usdToKhr: (value: unknown) => number
  displayCurrency: string
  user?: { id?: number | string | null } | null
  navigateTo?: (pageId: string, anchor?: string) => void
}

interface FeesSyncContextValue {
  syncChannel?: {
    channel?: string
    ts?: unknown
  } | null
}

const useApp = useAppHook as unknown as () => FeesAppContextValue
const useSync = useSyncHook as unknown as () => FeesSyncContextValue

// Standalone Fees page -- manual-entry fee records (tax, delivery, change,
// other) that can optionally be matched to a sale but survive independently
// of it (cloudflare/src/routes/fees.ts). Gated behind the dedicated `fees`
// permission at the route/nav level (App.tsx/AppContext.tsx/
// navigationConfig.ts); nothing further to check inside this component
// itself, same as every other permission-gated page in this app.
//
// No local/offline mirror and no undo/redo history -- fees aren't part of
// the POS checkout critical path, so a failed save while offline just
// surfaces as a normal error (see feesTransport.ts's own note on this).

const FEES_LOAD_TIMEOUT_MS = 12000
const FEES_MUTATION_TIMEOUT_MS = 12000

type FeeModal = 'detail' | 'form' | null

type ExpenseDeleteOperation = {
  canDelete: () => boolean
  confirmDelete: () => boolean | Promise<boolean>
  begin: () => boolean
  remove: () => Promise<unknown>
  onStart: () => void
  onSuccess: (outcome: 'deleted' | 'pending') => Promise<void>
  onError: (error: unknown) => void
  onFinish: () => void
}

export function expenseSaleLabel(receipt: string | null | undefined, saleId: number | null | undefined, saleLabel: string): string {
  const id = Number(saleId)
  const linkedId = Number.isSafeInteger(id) && id > 0 ? `${saleLabel} #${id}` : ''
  return [String(receipt || '').trim(), linkedId].filter(Boolean).join(' · ')
}

export async function performExpenseDelete(operation: ExpenseDeleteOperation): Promise<boolean> {
  if (!operation.canDelete()) return false
  if (!(await operation.confirmDelete())) return false
  if (!operation.canDelete()) return false
  if (!operation.begin()) return false
  operation.onStart()
  try {
    const result = await operation.remove()
    if (!result || typeof result !== 'object' || !('success' in result) || result.success !== true) {
      throw new Error('The server did not confirm the expense deletion request.')
    }
    const pending = 'pending' in result && result.pending === true
    await operation.onSuccess(pending ? 'pending' : 'deleted')
    return true
  } catch (error) {
    operation.onError(error)
    return false
  } finally {
    operation.onFinish()
  }
}


function formatFeeDate(value: string | null | undefined): string {
  if (!value) return '--'
  const date = new Date(`${value}T00:00:00`)
  if (Number.isNaN(date.getTime())) return String(value)
  // dd/mm/yyyy, day-first (Sep 4 2026).
  const dd = String(date.getDate()).padStart(2, '0')
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  return `${dd}/${mm}/${date.getFullYear()}`
}

export function groupFeesByDate(rows: readonly FeeRecord[]): Array<{ date: string; rows: FeeRecord[] }> {
  const groups: Array<{ date: string; rows: FeeRecord[] }> = []
  for (const row of rows) {
    const date = String(row.fee_date || '')
    const current = groups[groups.length - 1]
    if (!current || current.date !== date) groups.push({ date, rows: [row] })
    else current.rows.push(row)
  }
  return groups
}

export function feeTypeToneClass(type: string): string {
  switch (type) {
    case 'delivery': return 'bg-blue-50 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300'
    case 'tax': return 'bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300'
    case 'change': return 'bg-violet-50 text-violet-700 dark:bg-violet-950/50 dark:text-violet-300'
    case 'expense': return 'bg-rose-50 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300'
    default: return 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
  }
}

const EMPTY_RESULT: FeeListResult = { fees: [], total: 0, limit: DEFAULT_PAGE_SIZE, offset: 0, summary: [] }

// Who the row shows: who entered a stored expense, or who made the sale a courier row comes from.
export const feePerson = (fee: Pick<FeeRecord, 'kind' | 'created_by_name' | 'cashier_name'>): string | null | undefined =>
  fee.kind === 'sale_delivery' ? fee.cashier_name : fee.created_by_name

// The receipt number alone; the sale's inner number only when there is none.
export function expenseReceiptId(receipt: string | null | undefined, saleId: number | null | undefined, saleLabel: string): string {
  return String(receipt || '').trim() || expenseSaleLabel(null, saleId, saleLabel)
}

// Money going out.
const MONEY_OUT = 'text-red-600 dark:text-red-400'

// One small unbroken line on a narrow phone; it scrolls, so all of it can still be read.
const RECEIPT_ID_CLASS = 'detail-scroll-text !text-[11px]'

// Rows that carry a courier cost recorded on a sale add a `source` column (every row then says where it comes from); a list of stored expenses only keeps the original columns.
export function buildFeeExportRows(rows: FeeRecord[], feeTypeLabel: (type: string) => string, sourceLabels?: { recorded: string; sale: string }): Array<Record<string, unknown>> {
  const withSource = Boolean(sourceLabels) && rows.some((fee) => fee.kind === 'sale_delivery')
  return rows.map((fee) => ({
    date: fee.fee_date || '',
    type: feeTypeLabel(fee.fee_type),
    label: fee.label || '',
    amount_usd: Number(fee.amount_usd) || 0,
    amount_khr: Number(fee.amount_khr) || 0,
    sale_receipt: fee.sale_receipt_number || '',
    branch: fee.branch_name || '',
    notes: fee.notes || '',
    created_by: (fee.kind === 'sale_delivery' ? fee.cashier_name : fee.created_by_name) || '',
    created_at: fee.created_at || '',
    ...(withSource ? { source: fee.kind === 'sale_delivery' ? sourceLabels!.sale : sourceLabels!.recorded } : {}),
  }))
}

// The columns of the file, in order: the row's key, then the pack's word for it.
const FEE_EXPORT_COLUMNS = [
  ['date', 'date', 'Date'], ['type', 'type', 'Type'], ['label', 'fee_label', 'Label'], ['amount_usd', 'amount_usd', 'Amount (USD)'], ['amount_khr', 'amount_khr', 'Amount (KHR)'],
  ['sale_receipt', 'receipt_id', 'Receipt ID'], ['branch', 'branch', 'Branch'], ['notes', 'notes', 'Notes'], ['created_by', 'recorded_by', 'Recorded By'],
  ['created_at', 'created_at', 'Created At'], ['source', 'source', 'Source'],
] as const

// An expense id and a sale id are different numbers: a list row is keyed by both.
export const feeRowKey = (fee: Pick<FeeRecord, 'id' | 'kind'>): string => `${fee.kind === 'sale_delivery' ? 's' : 'e'}${fee.id}`

// Details takes the spare width. Category is the shorter one below 1280px.
// On a small tablet beside the menu (about 498 px) the amount must still be in view.
const FEE_COLUMN_CLASS = { time: 'w-[4.5rem] lg:w-[5.5rem] beside:!w-14', type: 'w-[8rem] beside:!w-[6.25rem]', category: 'w-[9rem] lg:w-[11rem] xl:w-[12rem] beside:!w-auto', amount: 'w-[9rem] beside:!w-[6.25rem]' } as const
type FeeColumn = keyof typeof FEE_COLUMN_CLASS
const FEE_COLUMNS = Object.keys(FEE_COLUMN_CLASS) as FeeColumn[]

export default function FeesPage({ embedded = false }: { embedded?: boolean }) {
  const { can, getPermissionTier, t, notify, fmtUSD, fmtKHR, khrToUsd, usdToKhr, displayCurrency, user, navigateTo } = useApp()
  const { askToConfirm, confirmDialog } = useConfirmDialog(t)
  // Display-currency-aware money formatter (see utils/reportMoney.ts) —
  // honors the display_currency setting without touching stored data.
  const fmtMoney = useMemo(
    () => makeReportMoneyFormatter({ displayCurrency, fmtUSD, fmtKHR, khrToUsd, usdToKhr }),
    [displayCurrency, fmtUSD, fmtKHR, khrToUsd, usdToKhr],
  )
  // Fees is the one section where NOTHING is blocked for the Review
  // Required tier -- add and edit apply directly, and delete goes to the
  // approval queue rather than 403ing (routes/fees.ts's
  // maybeQueueForReview). So hiding controls here, the way Products /
  // Inventory / Branches / Returns / Contacts do, would be wrong: the
  // person genuinely can press every one of them.
  //
  // What they need instead is to know that deleting will not take effect
  // immediately. Labelling the outcome is the whole job on this page.
  const feesNeedsApproval = getPermissionTier('fees') === 'review'
  const canAddFee = can('fees', 'add')
  const { widths, change: changeWidth } = useColumnWidths('expenses', user?.id)
  const columnHandle = (column: FeeColumn, label: string) => <ColumnResizeHandle label={`${tr('column_width', 'Column width')}: ${label}`} edge="right" onResize={(rem) => changeWidth(column, rem)} onReset={() => changeWidth(column, null)} />
  const canEditFee = can('fees', 'edit')
  const canDeleteFee = can('fees', 'delete')
  const canExportFee = can('fees', 'export')
  const canViewSales = can('sales', 'view')
  const canEditFeeRef = useRef(canEditFee)
  const canDeleteFeeRef = useRef(canDeleteFee)
  const canExportFeeRef = useRef(canExportFee)
  canEditFeeRef.current = canEditFee
  canDeleteFeeRef.current = canDeleteFee
  canExportFeeRef.current = canExportFee
  const { syncChannel } = useSync()
  // E2: Fees renders as a SECTION of the Sales hub now (see Returns.tsx's
  // matching re-key note).
  const isActive = useIsPageActive('sales')
  const tr = useCallback((key: string, fallback: string): string => {
    const value = t(key)
    return value && value !== key ? value : fallback
  }, [t])

  const [result, setResult] = useState<FeeListResult>(EMPTY_RESULT)
  const [loading, setLoading] = useState(true)
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [search, setSearch] = useState('')
  // Several types and branches at once; an empty list is All.
  const [typeFilter, setTypeFilter] = useState<string[]>([])
  // ONE date scope for the whole page (user, Aug 31: "drive list + stats
  // together"): the Start→End range row above the search bar drives BOTH the
  // stats strip AND the expenses list — there is no separate Filters-menu date
  // range that could disagree with it. Presets live in the shared external
  // scroll row; times remain inside the picker. Strip data is declared below.
  const [stripRange, setStripRange] = useTodayRange()
  const [branchFilter, setBranchFilter] = useState<string[]>([])
  const typeParam = picksParam(typeFilter)
  const branchParam = picksParam(branchFilter)
  const [branches, setBranches] = useState<FeeBranchOption[]>([])
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE)

  const [modal, setModal] = useState<FeeModal>(null)
  const [selected, setSelected] = useState<FeeRecord | null>(null)
  const [feeFormLocked, setFeeFormLocked] = useState(false)
  const [deletingId, setDeletingId] = useState<number | null>(null)
  const [exportOpen, setExportOpen] = useState(false)
  const [showLabelManager, setShowLabelManager] = useState(false)

  const loadRequestRef = useRef(0)
  const deleteActionRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    if (!canEditFee) setShowLabelManager(false)
  }, [canEditFee])
  // A window opened by one account, or with a right that is gone, closes.
  useEffect(() => { setExportOpen(false) }, [canExportFee, user?.id])

  const load = useCallback(async (silent = false) => {
    const requestId = beginTrackedRequest(loadRequestRef)
    if (!silent) setLoading(true)
    setLoadError(null)
    try {
      const response = await withLoaderTimeout(
        () => getFeesRequest({
          search: search.trim() || undefined,
          source: 'all',
          fee_type: typeParam,
          ...feeRangeParams(stripRange),
          branch_id: branchParam,
          limit: pageSize,
          offset: (page - 1) * pageSize,
        }),
        'fees:list',
        FEES_LOAD_TIMEOUT_MS,
      )
      if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
      const nextResult = response || EMPTY_RESULT
      const nextPage = clampPage(page, nextResult.total, pageSize)
      if (nextPage !== page) {
        // A filtered or deleted final page can disappear between requests.
        // Correct the controlled page before accepting its now-empty rows;
        // the page change triggers one request at the valid offset.
        setPage(nextPage)
        return
      }
      setResult(nextResult)
    } catch (error) {
      if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
      setLoadError(error instanceof Error ? error.message : String(error || ''))
    } finally {
      if (isTrackedRequestCurrent(loadRequestRef, requestId)) {
        setLoading(false)
        setHasLoadedOnce(true)
      }
    }
  }, [search, typeParam, stripRange.startDate, stripRange.endDate, stripRange.startTime, stripRange.endTime, branchParam, page, pageSize])

  useEffect(() => {
    if (!isActive) return
    void load()
  }, [isActive, load])

  // Reset to page 1 whenever a filter changes underneath an existing page
  // position, so a narrowed result set never lands on an empty out-of-range
  // page.
  useEffect(() => {
    setPage(1)
  }, [search, typeParam, stripRange.startDate, stripRange.endDate, stripRange.startTime, stripRange.endTime, branchParam])

  // Branch list for the filter dropdown -- loaded once, independent of
  // isActive/load() so the filter menu has options even before the fees
  // list itself has loaded. Failure here just leaves the branch filter
  // empty (search/type/date filters remain fully usable).
  useEffect(() => {
    let cancelled = false
    loadBranchModule()
      .then((mod) => mod.getBranches())
      .then((rows) => {
        if (cancelled) return
        setBranches((rows || []) as FeeBranchOption[])
      })
      .catch(() => { if (!cancelled) setBranches([]) })
    return () => { cancelled = true }
  }, [])

  // The expense types (built-in and custom, archived ones too: old expenses still carry them) for the Type filter. A failure keeps the built-in five.
  const [feeTypes, setFeeTypes] = useState<FeeTypeEntry[]>([])
  const loadFeeTypes = useCallback(async (): Promise<void> => {
    try {
      const response = await getFeeTypes({ includeArchived: true })
      if (Array.isArray(response?.types)) setFeeTypes(response.types)
    } catch {
      setFeeTypes([])
    }
  }, [])
  useEffect(() => { if (isActive) void loadFeeTypes() }, [isActive, loadFeeTypes])

  useEffect(() => {
    if (!isActive || !syncChannel?.channel) return
    // Not 'sales': every POS sale pushes it, and reloading here costs about 1.5K rows per sale on a month range. The
    // writers that change a courier row shown through a sale (driver change, courier-cost amendment, add delivery,
    // cancel or restore, a sale created with a courier cost) broadcast 'fees' themselves.
    if (syncChannel.channel === 'fees') void load(true)
  }, [isActive, load, syncChannel?.channel, syncChannel?.ts])

  // The foldable stats strip (shared StatsStrip, app-wide stats pattern):
  // range-scoped (all-time by default) with per-card fold breakdowns from
  // GET /api/fees/report -- by type, and the range's busiest days.
  type FeesStripPayload = {
    totals?: { count?: number; amount_usd?: number; amount_khr?: number }
    days?: Array<{ date?: string; count?: number; amount_usd?: number; amount_khr?: number }>
    by_type?: Array<{ fee_type?: string; count?: number; amount_usd?: number; amount_khr?: number }>
    by_category?: Array<{ label?: string; fee_type?: string; count?: number; amount_usd?: number; amount_khr?: number }>
    // The courier cost recorded on sales in the same range; null when the caller may not read it, absent from an older Worker.
    sale_delivery?: { count?: number; usd?: number; khr?: number } | null
  }
  const [stripData, setStripData] = useState<FeesStripPayload | null>(null)
  const [stripLoading, setStripLoading] = useState(false)
  const stripRequestRef = useRef(0)
  const loadStatsStrip = useCallback(async (): Promise<void> => {
    if (!isActive) return
    const requestId = ++stripRequestRef.current
    setStripLoading(true)
    try {
      const result = await getFeesReport({
        ...feeRangeParams(stripRange),
        ...(branchParam ? { branchId: branchParam } : {}),
        include: 'sales',
      })
      if (stripRequestRef.current !== requestId) return
      setStripData((result || {}) as FeesStripPayload)
    } catch {
      if (stripRequestRef.current !== requestId) return
      setStripData(null)
    } finally {
      if (stripRequestRef.current === requestId) setStripLoading(false)
    }
  }, [branchParam, isActive, stripRange.endDate, stripRange.startDate, stripRange.startTime, stripRange.endTime])
  useEffect(() => { void loadStatsStrip() }, [loadStatsStrip])
  useEffect(() => {
    if (!isActive || !syncChannel?.channel) return
    if (syncChannel.channel === 'fees') void loadStatsStrip()
  }, [isActive, loadStatsStrip, syncChannel?.channel, syncChannel?.ts])

  const stripCards = useMemo<StatCardDef[]>(() => {
    const totals = stripData?.totals || {}
    const byType = stripData?.by_type || []
    const byCategory = stripData?.by_category || []
    const days = stripData?.days || []
    const count = Number(totals.count) || 0
    const amountUsd = Number(totals.amount_usd) || 0
    const amountKhr = Number(totals.amount_khr) || 0
    // The courier cost recorded on sales rides with the expenses (the same figure the Reports expense total adds).
    const sale = stripData?.sale_delivery || null
    const saleCount = Number(sale?.count) || 0
    const saleUsd = Number(sale?.usd) || 0
    const saleKhr = Number(sale?.khr) || 0
    const courierName = tr('expense_sale_delivery_stat', 'Courier cost')
    // Dollars and riel kept apart: a courier is paid in either, and the two are never one converted number here.
    const courierText = `${fmtUSD(saleUsd)} + ${fmtKHR(saleKhr)}`
    const saleLine = sale ? [{ label: courierName, value: `${saleCount} · ${courierText}` }] : []
    return [
      {
        key: 'fees',
        label: tr('fees', 'Expenses'),
        value: String(count + saleCount),
        hint: tr('stats_fees_hint', 'Expense records dated inside the range. The breakdown shows how many of each type.'),
        details: [...byType.map((row) => {
          const type = String(row.fee_type || '')
          return {
            label: type ? feeTypeDisplayName(type, t) : '—',
            value: `${Number(row.count) || 0} · ${fmtMoney(Number(row.amount_usd) || 0, Number(row.amount_khr) || 0)}`,
          }
        }), ...saleLine],
      },
      {
        key: 'categories',
        label: tr('expense_categories', 'Categories'),
        value: String(byCategory.length),
        hint: tr('expense_categories_hint', 'Saved expense labels in this range, grouped without changing their source wording.'),
        details: [...byCategory.slice(0, 12).map((row) => ({
          label: row.label || tr('unlabeled', 'Unlabeled'),
          value: `${Number(row.count) || 0} · ${fmtMoney(Number(row.amount_usd) || 0, Number(row.amount_khr) || 0)}`,
        })), ...(byCategory.length > 12 ? [{ label: tr('search_results_shown', '{shown} of {total}').replace('{shown}', '12').replace('{total}', String(byCategory.length)), value: '' }] : [])],
      },
      // Three figures, each named for what it is and equal to one counterpart: Recorded expenses = the Reports overview expenses line,
      // Courier cost = what the reports add for delivery the shop paid, Total = the Telegram report's Expenses. Shown only when the viewer may read
      // courier cost; without it the Total is the recorded figure alone and a second card would repeat it.
      ...(sale ? [
        {
          key: 'recorded',
          label: tr('expense_recorded_stat', 'Recorded expenses'),
          value: fmtMoney(amountUsd, amountKhr),
          hint: tr('expense_recorded_hint', 'Expenses saved in the range. The same figure as Expenses on the Reports overview.'),
          details: [],
        },
        {
          key: 'courier',
          label: courierName,
          value: courierText,
          hint: tr('expense_courier_hint', 'Courier cost recorded on the sales in the range, dollars and riel apart. Cost of goods is not included.'),
          details: [{ label: tr('sales', 'Sales'), value: String(saleCount) }],
        },
      ] : []),
      {
        key: 'total',
        label: tr('total', 'Total'),
        value: fmtMoney(Math.round((amountUsd + saleUsd) * 100) / 100, amountKhr + saleKhr),
        tone: 'accent',
        hint: sale
          ? tr('stats_fees_total_with_sales_hint', 'Recorded expenses plus the courier cost. The same figure as Expenses in the Telegram report. Cost of goods is not included. The breakdown lists the days with the most spend.')
          : tr('stats_fees_total_hint', 'Sum of expense amounts in the range. Expenses are recorded in USD or KHR, so both totals are shown. The breakdown lists the days with the most spend.'),
        details: [...days.slice(0, 8).map((day) => {
          const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(day.date || ''))
          return {
            label: m ? `${m[3]}/${m[2]}/${m[1]}` : String(day.date || ''),
            value: `${Number(day.count) || 0} · ${fmtMoney(Number(day.amount_usd) || 0, Number(day.amount_khr) || 0)}`,
          }
        })],
      },
    ]
  }, [fmtKHR, fmtMoney, fmtUSD, stripData, t, tr])

  useEffect(() => () => {
    invalidateTrackedRequest(loadRequestRef)
  }, [])

  // A courier cost on a sale is named by its courier; with no courier it says what it is. Its id is the SALE's, so it is negated here:
  // no expense id (and no pending-review tag, which looks rows up by expense id) can ever match it. The sale itself is `sale_id`.
  const fees = useMemo(() => (result.fees || []).map((row) => (
    row.kind === 'sale_delivery' ? { ...row, id: -Math.abs(row.id), label: row.label || tr('expense_courier_cost', 'Courier cost') } : row
  )), [result.fees, tr])
  const feeDayGroups = useMemo(() => groupFeesByDate(fees), [fees])

  const feeTypeLabel = useCallback((type: string): string => feeTypeDisplayName(type, t), [t])

  const readExpenses = (filters: Parameters<typeof getAllFeesForExport>[0]) => async ({ range, signal, onProgress }: ExportRequest) => {
    let bounds = {}
    if (range) {
      try {
        bounds = feeRangeParams(range)
      } catch {
        throw new Error(tr('export_range_invalid', 'Check the dates and times.'))
      }
    }
    const answer = await getAllFeesForExport({ source: 'all', ...filters, ...bounds }, { signal, onProgress })
    const recorded = tr('expense', 'Expense')
    const rows = buildFeeExportRows(answer.rows, feeTypeLabel, { recorded, sale: tr('expense_courier_cost', 'Courier cost') }).map((row) => ({
      ...row,
      date: row.date ? fmtDateOnly(row.date as string) : '',
      created_at: row.created_at ? fmtDateTime24(row.created_at as string) : '',
      source: row.source ?? recorded,
    }))
    return { rows, total: answer.total, stopped: answer.stopped }
  }

  const exportSources = (): ExportSource[] => {
    const searched = search.trim()
    const picked = [
      searched ? `"${searched}"` : '',
      typeFilter.map((value) => feeTypeDisplayName(value, t)).join(', '),
      branchFilter.map((id) => branches.find((branch) => String(branch.id) === id)?.name || id).join(', '),
    ].filter(Boolean)
    return [
      {
        id: 'matching',
        label: tr('export_all_matching', 'All matching'),
        dated: true,
        count: loading || loadError ? null : result.total,
        detail: picked.join(' · '),
        fileName: picked.length ? 'expenses-filtered' : 'expenses',
        load: readExpenses({ search: searched || undefined, fee_type: typeParam, branch_id: branchParam }),
      },
      // No dates step: this choice holds every date, whatever the page shows.
      { id: 'all', label: tr('expenses_all', 'All expenses'), fileName: 'expenses', fileRange: { startDate: '', endDate: '' }, load: readExpenses({}) },
    ]
  }

  const openAdd = () => { if (canAddFee) { setFeeFormLocked(false); setSelected(null); setModal('form') } }
  const openDetail = (fee: FeeRecord) => { setSelected(fee); setModal('detail') }
  const openEdit = (fee: FeeRecord) => { if (canEditFeeRef.current) { setFeeFormLocked(false); setSelected(fee); setModal('form') } }
  const openLabelManager = useCallback(() => {
    if (canEditFeeRef.current) setShowLabelManager(true)
  }, [])
  // A label or type changed in the manager: the list, the totals and the Type filter follow.
  const refreshAfterCatalogChange = useCallback(async (): Promise<void> => {
    await Promise.all([load(true), loadStatsStrip(), loadFeeTypes()])
  }, [load, loadFeeTypes, loadStatsStrip])
  const closeModal = () => { setFeeFormLocked(false); setModal(null); setSelected(null); setFeeConflictId(null) }

  const restoreFeeForm = useCallback(async (entry: MinimizedWorkEntry): Promise<boolean> => {
    const rawFeeId = entry.payload?.feeId
    const feeId = typeof rawFeeId === 'number' || typeof rawFeeId === 'string' ? Number(rawFeeId) : 0
    const isEdit = Number.isFinite(feeId) && feeId > 0
    if ((isEdit && !canEditFee) || (!isEdit && !canAddFee)) {
      reparkDeniedRestore(entry)
      notify(tr('access_denied', 'Access denied'), 'warning')
      return false
    }
    if (!isEdit) {
      setFeeFormLocked(false)
      setSelected(null)
      setModal('form')
      return true
    }
    try {
      const result = await getFeeRequest(feeId)
      if (!result?.fee) throw new Error('fee missing')
      setFeeFormLocked(false)
      setSelected(result.fee)
      setModal('form')
      return true
    } catch {
      reparkDeniedRestore(entry)
      notify(tr('failed_to_load_data', 'Not loaded'), 'warning')
      return false
    }
  }, [canAddFee, canEditFee, notify, tr])

  useEffect(() => {
    const pending = consumePendingRestore('fee_form')
    if (pending) {
      void restoreFeeForm(pending).then((restored) => {
        if (restored) markRestoreHandled('fee_form')
      })
    }
    const onRestore = (event: Event) => {
      const detail = (event as CustomEvent).detail
      if (detail?.kind !== 'fee_form') return
      const entry = detail.entry as MinimizedWorkEntry | undefined
      if (!entry) return
      void restoreFeeForm(entry).then((restored) => {
        if (restored) markRestoreHandled('fee_form')
      })
    }
    window.addEventListener(RESTORE_WORK_EVENT, onRestore)
    return () => window.removeEventListener(RESTORE_WORK_EVENT, onRestore)
  }, [restoreFeeForm])

  // The account and server the open form was opened under, frozen with it
  // (draftAuthority.ts): minimize and Reload must act on the draft the form
  // wrote, not on whatever account or server is current by then.
  const feeFormIdentity = `${selected?.id ?? 'new'}:${selected?.updated_at ?? ''}:${user?.id ?? 'anonymous'}`
  const feeAuthority = useFrozenDraftAuthority(modal === 'form' ? feeFormDraftBaseKey(selected?.id) : null, { formIdentity: feeFormIdentity }).authority
  const feeAuthorityNotice = () => notify(draftAuthorityChangedText((key) => tr(key, '')), 'warning')

  // A refused edit keeps the version its fields came from and says so; only
  // an explicit Reload reopens the form on the latest row, without the draft.
  const [feeConflictId, setFeeConflictId] = useState<number | null>(null)
  const reloadConflictedFee = async (): Promise<void> => {
    if (!selected) return
    if (feeAuthority && !isDraftAuthorityCurrent(feeAuthority)) { feeAuthorityNotice(); return }
    const id = selected.id
    try {
      const result = await getFeeRequest(id)
      if (!result?.fee) return
      if (feeAuthority && !isDraftAuthorityCurrent(feeAuthority)) { feeAuthorityNotice(); return }
      if (feeAuthority) clearWorkDraft(feeAuthority.draftKey)
      setFeeConflictId(null)
      setSelected((current) => current && current.id === id ? result.fee : current)
    } catch {
      notify(tr('failed_to_load_data', 'Not loaded'), 'warning')
    }
  }

  const handleSave = async (payload: FeePayload) => {
    try {
      if (selected) {
        await withLoaderTimeout(
          () => updateFeeRequest(selected.id, { ...payload, expectedUpdatedAt: selected.updated_at }),
          'fees:update',
          FEES_MUTATION_TIMEOUT_MS,
        )
        notify(tr('fee_updated', 'Expense updated'), 'success')
      } else {
        // createFee owns its uncertain-outcome lifecycle. Wrapping it in a
        // UI timeout would reject while the underlying request kept running,
        // allowing a late success to clear the receipt behind an "unknown"
        // form and turn the next Save into a duplicate request.
        await createFeeRequest(payload, user?.id)
        notify(tr('fee_created', 'Expense added'), 'success')
      }
      await load(true)
    } catch (error) {
      // AppContext's global sync:conflict listener already shows a
      // notification for this exact error (route() in http.ts dispatches
      // it for every write-conflict, not just fees) -- notifying again
      // here would double it up. Reload instead so the list reflects the
      // latest server state, same pattern Sales.tsx/EditReturnModal.tsx
      // already use for this case.
      if (isWriteConflictError(error) || String((error as { code?: unknown } | null)?.code || '') === 'idempotency_conflict') {
        if (selected && isWriteConflictError(error)) setFeeConflictId(selected.id)
        await load(true)
      } else if (!feeRefusalField(error)) {
        // A refusal of one field is shown at that field, by the form.
        notify(catalogRefusalText(error, tr) ?? (error instanceof Error ? error.message : String(error || '')), 'error')
      }
      throw error
    }
  }

  const canMinimizeFeeForm = selected ? canEditFee : canAddFee
  const preserveFeeForm = () => {
    if (feeFormLocked || !feeAuthority) return
    flushPendingWorkDraft(feeAuthority.draftKey)
    // A chip parked now would sit in the new account's list pointing at the
    // old account's draft, and dismissing it would delete that draft.
    if (!isDraftAuthorityCurrent(feeAuthority)) { feeAuthorityNotice(); return }
    const isEdit = selected != null
    minimizeWork({
      key: feeFormWorkKey(selected?.id),
      kind: 'fee_form',
      pageId: 'sales',
      anchor: 'hub:sales:fees',
      label: isEdit
        ? `${tr('edit_fee', 'Edit Expense')} — ${selected.label || selected.id}`
        : tr('add_fee', 'Add Expense'),
      payload: { feeId: selected?.id ?? null },
      draftKey: feeAuthority.draftKey,
      requiredPermission: { permissionKey: 'fees', actionKey: isEdit ? 'edit' : 'add' },
    })
    closeModal()
  }

  // A delete refused as stale (feeDeleteStaleKind) changed nothing. The list is re-read, and the
  // open detail follows it: a changed expense shows its latest values in place, so the next Delete
  // asks about -- and sends the version of -- what is really there; an expense that is gone (or
  // cannot be re-read) closes its detail rather than leaving stale facts on screen. The read cache
  // is cleared first: a 404 does not go through the conflict path that normally clears it.
  const refreshAfterStaleDelete = async (id: number, stale: 'changed' | 'gone'): Promise<void> => {
    cacheInvalidate('fees')
    const closeDetail = () => {
      setSelected((current) => (current?.id === id ? null : current))
      setModal((current) => (current === 'detail' ? null : current))
    }
    await load(true)
    if (stale === 'gone') { closeDetail(); return }
    try {
      const latest = await getFeeRequest(id)
      if (!latest?.fee) throw new Error('fee missing')
      setSelected((current) => (current?.id === id ? latest.fee : current))
    } catch {
      closeDetail()
    }
  }

  const handleDelete = async (fee: FeeRecord): Promise<boolean> => {
    return performExpenseDelete({
      canDelete: () => canDeleteFeeRef.current,
      confirmDelete: () => askToConfirm({
        title: tr('delete_fee_title', 'Delete expense?'),
        message: tr('delete_fee_confirm', 'Delete this expense record? This cannot be undone.'),
        items: [
          { label: tr('fee_label', 'Label'), value: fee.label || `#${fee.id}` },
          { label: tr('fee_date', 'Date'), value: fmtDateOnly(fee.fee_date) },
          { label: tr('amount', 'Amount'), value: fmtUSD(fee.amount_usd) },
        ],
        confirmLabel: tr('delete', 'Delete'),
        danger: true,
      }),
      begin: () => beginKeyedAction(deleteActionRef, fee.id),
      onStart: () => setDeletingId(fee.id),
      // The version this screen read: a delete of an expense edited since is refused as stale
      // instead of removing the newer record.
      remove: () => withLoaderTimeout(
        () => deleteFeeRequest(fee.id, fee.updated_at ?? null),
        'fees:delete',
        FEES_MUTATION_TIMEOUT_MS,
      ),
      onSuccess: async (outcome) => {
        if (outcome === 'pending') refreshPendingReviewAfterWrite()
        notify(outcome === 'pending'
          ? tr('reason_submitted_for_review', 'Submitted for review -- changes will appear once approved.')
          : tr('fee_deleted', 'Expense deleted'), 'success')
        await load(true)
      },
      onError: (error) => {
        const stale = feeDeleteStaleKind(error)
        if (!stale) {
          notify(error instanceof Error ? error.message : String(error || ''), 'error')
          return
        }
        // AppContext's sync:conflict listener skips 'fees:delete' (it would only say "Item changed"
        // in a dialog over this one): the message below says what happened to THIS expense, in the
        // operator's language.
        notify(stale === 'gone'
          ? tr('fee_delete_gone', 'This expense was already removed on another device. The list has been refreshed.')
          : tr('fee_delete_conflict', 'This expense changed on another device, so it was not deleted. The latest version is shown. Check it, then delete it again if you still want to.'), 'warning')
        void refreshAfterStaleDelete(fee.id, stale)
      },
      onFinish: () => {
        finishKeyedAction(deleteActionRef, fee.id)
        setDeletingId(null)
      },
    })
  }

  const activeFilterCount = useMemo(
    () => [typeFilter.length > 0, branchFilter.length > 0].filter(Boolean).length,
    [typeFilter, branchFilter],
  )

  // The five built-in types, then the custom ones (archived included), then a filter value the list no longer knows.
  const typeFilterValues = useMemo(() => {
    const values: string[] = [...BUILTIN_FEE_TYPES]
    for (const entry of feeTypes) if (!entry.builtin && !values.some((value) => value.toLowerCase() === entry.value.toLowerCase())) values.push(entry.value)
    for (const picked of typeFilter) if (!values.includes(picked)) values.push(picked)
    return values
  }, [feeTypes, typeFilter])

  const filterSections = useMemo(() => ([
    {
      id: 'type',
      label: tr('fee_type', 'Type'),
      multiple: true,
      options: [
        { id: 'all', label: tr('all_types', 'All Types'), active: typeFilter.length === 0, onClick: () => setTypeFilter([]) },
        ...typeFilterValues.map((value): FilterOption => ({
          id: value,
          label: feeTypeDisplayName(value, t),
          active: typeFilter.includes(value),
          onClick: () => setTypeFilter((current) => togglePick(current, value)),
        })),
      ],
    },
    // The date filter is gone from this menu: the Start→End range row above
    // the search bar (stripRange) is the single date scope now and drives the
    // list directly, so a second date control here would only disagree with it.
    // A branch filter over history: worth showing while two or more branches
    // exist at all (the retired one included, labelled), gone with just one.
    ...(showsBranchHistoryFilter(branches) ? [{
      id: 'branch',
      label: tr('branch', 'Branch'),
      multiple: true,
      options: [
        { id: '', label: tr('all_branches', 'All Branches'), active: branchFilter.length === 0, onClick: () => setBranchFilter([]) },
        ...branches.map((branch): FilterOption => ({
          id: String(branch.id),
          label: branchHistoryLabel({ name: branch.name || String(branch.id), is_active: branch.is_active }, tr('inactive', 'Inactive')),
          active: branchFilter.includes(String(branch.id)),
          onClick: () => setBranchFilter((current) => togglePick(current, String(branch.id))),
        })),
      ],
    }] : []),
  ]), [tr, t, typeFilter, typeFilterValues, branchFilter, branches])

  // The phone's day headings pin just under the sticky search block, which is one pager row (2.75rem) taller below 390px when there are more pages.
  const onePage = result.total <= pageSize
  const dayHeadingTop = (canEditFee || canAddFee) && !onePage ? 'top-[10rem] min-[390px]:top-[7.25rem]' : 'top-[7.25rem]'

  const pager = (
    <PaginationControls
      compact
      rangeAsPageSize
      compactCentered
      page={page}
      pageSize={pageSize}
      totalItems={result.total}
      t={t}
      onPageChange={setPage}
      onPageSizeChange={(size) => { setPageSize(size); setPage(1) }}
    />
  )
  return (
    <div className={`${embedded ? '' : 'page-scroll '}flex flex-col p-3 sm:p-6`}>
      <PendingReviewSync active={isActive} />
      {/* Page title removed (Aug 19 2026 UI request): no other page in the
          app repeats its own name in an h1 here -- the sidebar nav item
          already names the page -- so Fees having one was the odd one out,
          not a deliberate design choice. Hint text kept (it's page-usage
          guidance, not a title) but now only rendered when there's nothing
          else to anchor the row, so an empty state doesn't look bare. */}
      {/* The foldable stats strip (shared StatsStrip, the app-wide stats
          pattern) replaces the old lone Total pill: range-scoped mini cards
          (default today) whose folds carry the by-type and by-day
          breakdowns. */}
      <StatsStrip
        className="mb-3"
        cards={stripCards}
        loading={stripLoading}
        t={t}
        iconOnly
        compactRange
        rangeActions={(
          <>
            {canExportFee ? <SectionExportAction>
              <button
                type="button"
                className={`${toolbarIconButtonClassName} !h-10 !min-h-10 !w-10 !rounded-full !border-0 !bg-transparent !p-0`}
                onClick={() => { if (canExportFeeRef.current) setExportOpen(true) }}
                aria-haspopup="dialog"
                aria-label={tr('export', 'Export')}
                title={tr('export', 'Export')}
              >
                <Download className="h-4 w-4" aria-hidden="true" />
              </button>
            </SectionExportAction> : null}
          </>
        )}
        range={stripRange}
        showTime
        continuous
        onRangeChange={setStripRange}
      />

      {exportOpen && canExportFee ? (
        <Suspense fallback={null}>
          <ExportStepsDialog
            title={tr('export_options_title', 'Export options')}
            fileBaseName="expenses"
            sources={exportSources()}
            columns={FEE_EXPORT_COLUMNS.map(([key, word, fallback]) => ({ key, label: tr(word, fallback) }))}
            rememberKey="expenses"
            pageRange={stripRange}
            showTime
            continuous
            canExport={() => canExportFeeRef.current}
            t={t}
            notify={notify}
            onClose={() => setExportOpen(false)}
          />
        </Suspense>
      ) : null}

      <div className="sticky top-2 z-30 -mx-1 mb-4 space-y-2 bg-gray-50 pb-2 dark:bg-gray-900 sm:mx-0">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:flex-nowrap">
          <SearchInput
            id="fees-search"
            name="fees_search"
            value={search}
            onChange={setSearch}
            placeholder={tr('search_fees_placeholder', 'Search expenses by label or notes')}
            className="min-w-0 flex-1"
          />
          <FilterMenu
            label={tr('filters', 'Filters')}
            activeCount={activeFilterCount}
            sections={filterSections}
            onClear={() => { setTypeFilter([]); setBranchFilter([]) }}
            compact
          />
        </div>
        <ToolbarPagerRow
          oneLineFrom="phone"
          onePage={onePage}
          leading={(
            <div className="flex min-w-0 items-center gap-1">
              <ShiftHistoryModal
                label={<><History className="h-4 w-4 shrink-0" aria-hidden="true" /><span>{tr('shift_code', 'Shift')}</span></>}
                buttonClassName="btn-secondary inline-flex h-10 min-h-10 min-w-10 shrink-0 items-center justify-center gap-1 px-2 py-0 text-xs"
              />
              {canEditFee ? (
                <button
                  type="button"
                  className={toolbarIconButtonClassName}
                  onClick={openLabelManager}
                  aria-label={tr('manage_expense_labels', 'Manage expense labels')}
                  title={tr('manage_expense_labels', 'Manage expense labels')}
                >
                  <Tags className="h-4 w-4" />
                </button>
              ) : null}
            </div>
          )}
          trailing={canAddFee ? (
            <button
              type="button"
              className="inline-flex h-10 min-h-10 shrink-0 items-center justify-center gap-1 rounded-lg border border-blue-600 bg-blue-600 text-white px-2 text-xs font-semibold hover:border-blue-700 hover:bg-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:border-blue-500 dark:bg-blue-600 dark:text-white dark:hover:bg-blue-500 sm:gap-1.5 sm:px-3 sm:text-sm"
              onClick={openAdd}
              aria-label={tr('add_fee', 'Add Expense')}
              title={tr('add_fee', 'Add Expense')}
            >
              <Plus className="h-4 w-4" />
              <span className="whitespace-nowrap">{tr('add', 'Add')}</span>
            </button>
          ) : null}
        >
          <TopPager>{pager}</TopPager>
        </ToolbarPagerRow>
      </div>

      {loadError ? (
        <div className="ui-error mb-3">
          <Sentences text={loadError} />
          <button type="button" className="ml-2 inline-flex h-8 w-8 items-center justify-center rounded-full align-middle hover:bg-red-100 dark:hover:bg-red-900/40" onClick={() => load()} aria-label={tr('try_again', 'Try again')} title={tr('try_again', 'Try again')}>
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {loading && !hasLoadedOnce ? (
        <div className="space-y-2">
          {Array.from({ length: 5 }).map((_, index) => (
            <div key={index} className="h-14 animate-pulse rounded-xl border border-slate-200 bg-white/80 dark:border-slate-700 dark:bg-slate-900/70" />
          ))}
        </div>
      ) : fees.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-16 text-center text-sm text-slate-400">
          <HandCoins className="h-8 w-8 text-slate-300" />
          <span>{tr('no_fees', 'No expenses recorded yet.')}</span>
        </div>
      ) : (
        <>
          {/* Rows open a single read-only detail surface. Mutating actions live
              there rather than competing with the record facts in this list. */}
          <div className="dense-data-shell hidden overflow-x-auto md:block">
            <table className="dense-data-table min-w-[720px] table-fixed beside-table">
              <colgroup>{FEE_COLUMNS.map((column) => <col key={column} className={FEE_COLUMN_CLASS[column]} style={widths[column] ? { width: `${widths[column]}rem` } : undefined} />)}<col className="beside:hidden" /><HiddenColumns count={1} /></colgroup>
              <thead>
                <tr>
                  <th aria-label={tr('time', 'Time')} className="relative">{tr('time', 'Time')}{columnHandle('time', tr('time', 'Time'))}</th>
                  <th aria-label={tr('type', 'Type')} data-tone="violet" className="relative">{tr('type', 'Type')}{columnHandle('type', tr('type', 'Type'))}</th>
                  <th aria-label={tr('expense_category', 'Category')} data-tone="blue" className="relative">{tr('expense_category', 'Category')}{columnHandle('category', tr('expense_category', 'Category'))}</th>
                  <th aria-label={tr('amount', 'Amount')} className="relative !text-right">{tr('amount', 'Amount')}{columnHandle('amount', tr('amount', 'Amount'))}</th>
                  <th className="beside:hidden">{tr('details', 'Details')}</th>
                </tr>
              </thead>
              {feeDayGroups.map((group) => (
                <tbody key={group.date || 'unknown'}>
                  <tr className="bg-slate-50/90 dark:bg-slate-800/80">
                    <td colSpan={5} className="!py-1.5 text-xs font-semibold text-slate-600 dark:text-slate-200">{formatFeeDate(group.date)}</td>
                  </tr>
                  {group.rows.map((fee) => (
                  <tr key={feeRowKey(fee)} aria-current={modal === 'detail' && selected && feeRowKey(selected) === feeRowKey(fee) ? 'true' : undefined} data-clickable="true" tabIndex={0} onClick={() => openDetail(fee)} onKeyDown={(event) => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); openDetail(fee) } }}>
                    <td className="relative whitespace-nowrap text-slate-500 dark:text-slate-400"><PendingReviewTag section="fees" entityType="fee" ids={[fee.id]} className="-left-px top-1" />{fmtClock24(fee.created_at)}</td>
                    <td className="whitespace-nowrap">
                      <span className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${feeTypeToneClass(fee.fee_type)}`} title={fee.kind === 'sale_delivery' ? tr('expense_from_sale', 'From a sale') : undefined}>
                        {fee.kind === 'sale_delivery' ? <Receipt className="h-3 w-3" aria-label={tr('expense_from_sale', 'From a sale')} /> : null}
                        {feeTypeLabel(fee.fee_type)}
                      </span>
                    </td>
                    <td><span className="detail-scroll-text font-medium text-blue-700 dark:text-blue-300">{fee.label || ''}</span></td>
                    <td data-expense-amount-cell="" className="bg-red-500/5 text-right font-semibold !text-red-600 dark:!text-red-400">
                      {fmtMoney(Number(fee.amount_usd) || 0, Number(fee.amount_khr) || 0)}
                    </td>
                    <td className="beside:hidden">
                      <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
                        {fee.sale_receipt_number || fee.sale_id ? (
                          <span className="inline-flex min-w-0 items-center gap-1 rounded-md bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                            <Receipt className="h-3 w-3 shrink-0" />
                            {canViewSales && navigateTo && fee.sale_id ? (
                              // A press on the link is the link's alone, also with a modifier key (a new tab).
                              <span className="min-w-0" onClick={(event) => event.stopPropagation()}>
                                <EntityLink page="sales" anchor="hub:sales:sales" {...saleLinkTarget(fee.sale_id, fee.sale_receipt_number)} navigate={navigateTo} className="detail-scroll-text">
                                  {expenseSaleLabel(fee.sale_receipt_number, fee.sale_id, tr('sale', 'Sale'))}
                                </EntityLink>
                              </span>
                            ) : (
                              <span className="detail-scroll-text">{expenseSaleLabel(fee.sale_receipt_number, fee.sale_id, tr('sale', 'Sale'))}</span>
                            )}
                          </span>
                        ) : null}
                        {feePerson(fee) ? (
                          <span className="detail-scroll-text text-[11px] text-slate-400">{feePerson(fee)}</span>
                        ) : null}
                        {fee.branch_name ? (
                          <span className="detail-scroll-text text-[11px] text-slate-400">{fee.branch_name}</span>
                        ) : null}
                        {fee.delivery_contact_name ? (
                          <span className="detail-scroll-text text-[11px] text-slate-400">{fee.delivery_contact_name}</span>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                  ))}
                </tbody>
              ))}
            </table>
          </div>

          {/* Card layout for narrow screens -- the dense table doesn't
              fit comfortably below sm, same pattern as the other list pages
              in this app (Branches, Returns). */}
          <div className="space-y-3 md:hidden">
            {feeDayGroups.map((group) => (
              <section key={group.date || 'unknown'} className="space-y-1.5" aria-label={formatFeeDate(group.date)}>
                <div data-expense-day="" className={`sticky z-10 rounded-md bg-slate-100 px-2 py-1 text-xs font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-200 ${dayHeadingTop}`}>
                  {formatFeeDate(group.date)}
                </div>
                {group.rows.map((fee) => (
              <button type="button" key={feeRowKey(fee)} data-expense-card="" onClick={() => openDetail(fee)} className="relative block w-full rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-left shadow-sm transition hover:border-blue-300 hover:bg-blue-50/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:border-slate-700 dark:bg-slate-900 dark:hover:border-blue-700 dark:hover:bg-blue-950/20">
                <PendingReviewTag section="fees" entityType="fee" ids={[fee.id]} className="left-0 top-1" />
                <div data-expense-line="primary" className="flex min-w-0 flex-wrap items-center gap-x-1.5">
                  <span className="shrink-0 text-xs text-slate-400">{fmtClock24(fee.created_at)}</span>
                  <span className={`inline-flex max-w-[9rem] shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-semibold ${feeTypeToneClass(fee.fee_type)}`} title={fee.kind === 'sale_delivery' ? tr('expense_from_sale', 'From a sale') : undefined}>
                    {fee.kind === 'sale_delivery' ? <Receipt className="h-3 w-3 shrink-0" aria-label={tr('expense_from_sale', 'From a sale')} /> : null}
                    <span className="detail-scroll-text">{feeTypeLabel(fee.fee_type)}</span>
                  </span>
                  <span className="min-w-0 flex-1 detail-scroll-text text-sm font-medium text-slate-700 dark:text-slate-200">{fee.label || ''}</span>
                  <span data-expense-amount="" className={`ml-auto shrink-0 text-sm font-semibold ${MONEY_OUT}`}>
                    {fmtMoney(Number(fee.amount_usd) || 0, Number(fee.amount_khr) || 0)}
                  </span>
                </div>
                <div data-expense-line="secondary" className="mt-1 flex min-w-0 flex-nowrap items-center gap-1.5 overflow-x-auto overscroll-x-contain whitespace-nowrap text-sm font-normal text-slate-700 dark:text-slate-200 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                  {feePerson(fee) ? <span className="shrink-0" aria-label={`${tr('cashier', 'Cashier')}: ${feePerson(fee)}`}>{feePerson(fee)}</span> : null}
                  {feePerson(fee) && fee.branch_name ? <span aria-hidden="true" className="shrink-0">·</span> : null}
                  {fee.branch_name ? <span className="shrink-0" aria-label={`${tr('branch', 'Branch')}: ${fee.branch_name}`}>{fee.branch_name}</span> : null}
                </div>
              </button>
                ))}
              </section>
            ))}
          </div>

          <div className="mt-3 flex justify-center">
            {pager}
          </div>
        </>
      )}

      {modal === 'detail' && selected && selected.kind !== 'sale_delivery' ? (
        <Modal
          title={tr('details', 'Details')}
          onClose={closeModal}
          size="sm"
          beside
          closeDisabled={deletingId === selected.id}
          unsavedChanges="read-only"
        >
          <div data-expense-detail="" className="space-y-4">
            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-700 dark:bg-slate-900/50">
              <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3">
                <div className="min-w-0 flex-1 basis-40">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className={`shrink-0 rounded-md px-1.5 py-0.5 text-xs font-semibold ${feeTypeToneClass(selected.fee_type)}`}>
                      {feeTypeLabel(selected.fee_type)}
                    </span>
                    <span className="min-w-0 break-words text-sm font-semibold text-slate-800 dark:text-slate-100">{selected.label || '—'}</span>
                  </div>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                    {formatFeeDate(selected.fee_date)} · {fmtClock24(selected.created_at)}
                  </p>
                </div>
                <span data-expense-detail-amount="" className={`ml-auto shrink-0 text-base font-bold ${MONEY_OUT}`}>
                  {fmtMoney(Number(selected.amount_usd) || 0, Number(selected.amount_khr) || 0)}
                </span>
              </div>
            </div>

            <DetailRowGroup>
              <DetailRow label={tr('cashier', 'Cashier')} value={selected.created_by_name} />
              <DetailRow label={tr('branch', 'Branch')} value={selected.branch_name} />
              <DetailRow label={tr('receipt_id', 'Receipt ID')} mono valueClassName={RECEIPT_ID_CLASS} value={expenseReceiptId(selected.sale_receipt_number, selected.sale_id, tr('sale', 'Sale'))} />
              <DetailRow label={tr('delivery', 'Delivery')} value={selected.delivery_contact_name} />
              <DetailRow label={tr('notes', 'Notes')} valueClassName="whitespace-pre-wrap" value={selected.notes} />
            </DetailRowGroup>

            <div data-expense-detail-actions="" className="flex items-stretch justify-end gap-2 border-t border-slate-200 pt-3 dark:border-slate-700">
              {canEditFee ? (
                <button type="button" onClick={() => openEdit(selected)} disabled={deletingId === selected.id} className="btn-secondary inline-flex h-10 min-h-10 w-10 items-center justify-center px-0 disabled:cursor-not-allowed disabled:opacity-50" aria-label={tr('edit', 'Edit')} title={tr('edit', 'Edit')}>
                  <Pencil className="h-4 w-4" aria-hidden="true" />
                </button>
              ) : null}
              {canDeleteFee ? (
                <button
                  type="button"
                  onClick={() => { void handleDelete(selected).then((accepted) => { if (accepted) closeModal() }) }}
                  disabled={deletingId === selected.id}
                  className="inline-flex h-10 min-h-10 w-10 items-center justify-center rounded-lg border border-red-200 text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-red-900 dark:text-red-300 dark:hover:bg-red-950/40"
                  aria-label={feesNeedsApproval ? tr('delete_needs_approval', 'Delete (needs approval)') : tr('delete', 'Delete')}
                  title={feesNeedsApproval ? tr('delete_needs_approval', 'Delete (needs approval)') : tr('delete', 'Delete')}
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </div>
        </Modal>
      ) : null}

      {modal === 'form' ? (
        <Modal
          title={selected ? tr('edit_fee', 'Edit Expense') : tr('add_fee', 'Add Expense')}
          onClose={closeModal}
          closeDisabled={feeFormLocked}
          onMinimize={canMinimizeFeeForm && !feeFormLocked ? preserveFeeForm : undefined}
          headerExtra={canMinimizeFeeForm ? <MinimizeButton tr={(key, fallback) => tr(key, fallback)} onMinimize={preserveFeeForm} disabled={feeFormLocked} /> : null}
          size="sm"
          unsavedChanges={{ workKey: feeFormWorkKey(selected?.id) }}
        >
          <FeeForm
            key={feeFormIdentity}
            draftAuthority={feeAuthority ?? undefined}
            fee={selected}
            conflicted={!!selected && feeConflictId === selected.id}
            onReloadLatest={() => { void reloadConflictedFee() }}
            actorId={user?.id}
            labelSuggestions={[...new Set(fees.filter((row) => row.kind !== 'sale_delivery').map((row) => String(row.label || '').trim()).filter(Boolean))].sort()}
            onSave={handleSave}
            onClose={closeModal}
            onInteractionLockChange={setFeeFormLocked}
          />
        </Modal>
      ) : null}

      {/* A courier cost recorded on a sale opens its own read-only surface: nothing there can be edited or deleted. */}
      {selected?.kind === 'sale_delivery' && modal === 'detail' ? (
        <Modal title={tr('details', 'Details')} onClose={closeModal} size="sm" beside unsavedChanges="read-only">
          <div data-expense-sale-detail="" className="space-y-4">
            <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-700 dark:bg-slate-900/50">
              <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3">
                <div className="min-w-0 flex-1 basis-40">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-semibold ${feeTypeToneClass(selected.fee_type)}`}>
                      <Receipt className="h-3 w-3" aria-hidden="true" />
                      {tr('expense_from_sale', 'From a sale')}
                    </span>
                    <span className="min-w-0 break-words text-sm font-semibold text-slate-800 dark:text-slate-100">{selected.label || tr('expense_courier_cost', 'Courier cost')}</span>
                  </div>
                  <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{formatFeeDate(selected.fee_date)}</p>
                </div>
                <span data-expense-detail-amount="" className={`ml-auto shrink-0 text-base font-bold ${MONEY_OUT}`}>
                  {fmtMoney(Number(selected.amount_usd) || 0, Number(selected.amount_khr) || 0)}
                </span>
              </div>
            </div>
            <DetailRowGroup>
              <DetailRow label={tr('receipt_id', 'Receipt ID')} mono valueClassName={RECEIPT_ID_CLASS} value={expenseReceiptId(selected.sale_receipt_number, selected.sale_id, tr('sale', 'Sale'))} />
              <DetailRow label={tr('cashier', 'Cashier')} value={selected.cashier_name} />
              <DetailRow label={tr('courier', 'Courier')} value={selected.delivery_contact_name} />
              <DetailRow label={tr('branch', 'Branch')} value={selected.branch_name} />
            </DetailRowGroup>
            <p className="text-xs text-slate-500 dark:text-slate-400"><Sentences text={tr('expense_sale_delivery_note', 'This is the courier cost recorded on the sale. Change it on the sale.')} /></p>
            {canViewSales && navigateTo ? (
              <div className="flex justify-end border-t border-slate-200 pt-3 text-sm dark:border-slate-700">
                <EntityLink page="sales" anchor="hub:sales:sales" {...saleLinkTarget(selected.sale_id, selected.sale_receipt_number)} navigate={navigateTo}>
                  {tr('open_sale', 'Open sale')}
                </EntityLink>
              </div>
            ) : null}
          </div>
        </Modal>
      ) : null}

      {showLabelManager && canEditFee ? (
        <Suspense fallback={null}>
          <ExpenseLabelManagerModal
            canEdit={() => canEditFeeRef.current}
            onClose={() => setShowLabelManager(false)}
            onChanged={refreshAfterCatalogChange}
            notify={notify}
            t={t}
            canViewRecords={getPermissionTier('audit_log') === 'full'}
            fmtUSD={fmtUSD}
            fmtKHR={fmtKHR}
          />
        </Suspense>
      ) : null}
      {confirmDialog}
    </div>
  )
}
