import Sentences from '../shared/Sentences.tsx'
import ProductNameRail from '../shared/ProductNameRail'
import EntityLink from '../shared/EntityLink.tsx'
import type { ComponentProps, ReactNode } from 'react'
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { exportRangeText, type ExportRequest } from '../../utils/exportSteps.ts'
import { picksParam, togglePick } from '../../utils/filterPicks.ts'
import { canViewAcquisitionCosts } from '../../utils/acquisitionCostAccess.ts'
import type { PermissionUser } from '../../utils/permissions.ts'
import ArrowRightLeft from 'lucide-react/dist/esm/icons/arrow-right-left.js'
import ArrowRight from 'lucide-react/dist/esm/icons/arrow-right.js'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import ChevronRight from 'lucide-react/dist/esm/icons/chevron-right.js'
import Pencil from 'lucide-react/dist/esm/icons/pencil.js'
// N13: Transfer History is a history surface, so its branch pair, actor and
// note go through the one shared row model -- the card said "N/A", the table
// said '-' and the detail said an em dash about the same transfer.
import { historyActor, historyExportField, historyField } from '../../utils/historyRowModel.ts'
import { fmtTime } from '../../utils/formatters.ts'
import Plus from 'lucide-react/dist/esm/icons/plus.js'
import Download from 'lucide-react/dist/esm/icons/download.js'
import Warehouse from 'lucide-react/dist/esm/icons/warehouse.js'
import { useApp as useAppHook, useLowStockConfig, useSync as useSyncHook } from '../../AppContext.tsx'
import { productSearchRequest, useProductSearchIndex } from '../../api/productSearchIndex.ts'
import { effectiveLowStockThreshold } from '../../utils/lowStockSettings.ts'
import type { QueryParams } from '../../api/query.ts'
import Modal from '../shared/Modal'
import InfoHint from '../shared/InfoHint.tsx'
import ChipRail, { RailChip } from '../shared/kit/ChipRail.tsx'
import ActionHistoryBar from '../shared/ActionHistoryBar'
import FilterMenu, { SectionOptionList, type FilterSection } from '../shared/FilterMenu'
import { useTodayRange } from '../shared/useTodayRange.ts'
import { type DateTimeRange } from '../shared/DateTimeRangePicker'
import PaginationControls, { clampPage, DEFAULT_PAGE_SIZE, TopPager } from '../shared/PaginationControls'
import ScanSearchButton from '../shared/ScanSearchButton.tsx'
import { useScannerWedge, type ScanOrigin } from '../shared/useScannerWedge.ts'
import StatsRangeRow from '../shared/StatsRangeRow.tsx'
import { continuousRangeParams } from '../../utils/continuousRangeParams.ts'
import BarChart3 from 'lucide-react/dist/esm/icons/bar-chart-3.js'
import MinimizeButton from '../shared/MinimizeButton.tsx'
import { useIsPageActive } from '../shared/pageActivity'
import PendingReviewSync from '../shared/PendingReviewSync'
import PendingReviewTag from '../shared/PendingReviewTag'
import { noteQueuedForReview } from '../../utils/pendingReviewTargets.ts'
import BranchForm, { branchFormDraftBaseKey, branchFormWorkKey } from './BranchForm'
import { replayBranchEdit, type BranchReplayRequest } from './branchHistoryReplay.ts'
import { localizeBranchSaveError } from '../../api/branchRuleErrors.ts'
import { useActionHistory } from '../../utils/actionHistory.ts'
import { cloneHistorySnapshot } from '../../utils/historyHelpers.ts'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { runConcurrentTasks } from '../../utils/bulkOps.ts'
import { beginSingleAction, finishSingleAction } from '../../utils/actionGuards.ts'
import { buildProductGroups } from '../../utils/productGrouping.ts'
import { branchRoleFromName } from '../../utils/branchRoles.ts'
import { hasTransferPair, soleActiveBranch } from '../../utils/branchCollapse.ts'
import SoleBranchLabel from '../shared/SoleBranchLabel.tsx'
import { branchHistoryLabel, showsBranchHistoryFilter } from '../../utils/branchScope.ts'
import {
  FAST_STOCK_IN_RESTORE_HOST,
  RESTORE_WORK_EVENT,
  consumePendingRestore,
  markRestoreHandled,
  minimizeWork,
  reparkDeniedRestore,
  type MinimizedWorkEntry,
  transferDraftKey,
  peekPendingRestore,
} from '../../utils/minimizedWork.ts'
import { clearWorkDraft, flushPendingWorkDraft, readWorkDraft, scopedWorkDraftKey } from '../../utils/workDrafts.ts'
import { draftAuthorityChangedText, isDraftAuthorityCurrent } from '../../utils/draftAuthority.ts'
import { useFrozenDraftAuthority } from '../../utils/useFrozenDraftAuthority.ts'
import { stockSessionHasItems, stockSessionSavedScope } from '../../utils/stockSessionBusy.ts'
import {
  beginTrackedRequest,
  getFirstLoaderError,
  invalidateTrackedRequest,
  isTrackedRequestCurrent,
  settleLoaderMap,
  withLoaderTimeout,
} from '../../utils/loaders.ts'
import { withWriteTimeout } from '../../utils/writeIntent.ts'
import {
  getBranches as getBranchesRequest,
  getBranchStock as getBranchStockRequest,
  getTransfers as getTransfersRequest,
  getBranchSummary,
  updateBranch as updateBranchRequest,
} from '../../api/branchTransport.ts'

/**
 * 1. Branches Page
 * 1.1 Purpose
 * - Manage branch records.
 * - Transfer inventory between branches.
 * - Review transfer history.
 */

const BRANCHES_LIST_TIMEOUT_MS = 10000
const BRANCH_SUMMARY_SYNC_CHANNELS = new Set(['branches', 'products', 'inventory', 'sales', 'returns', 'settings'])
const BRANCH_TRANSFERS_TIMEOUT_MS = 12000
const BRANCH_MUTATION_TIMEOUT_MS = 12000

type TranslateFunction = (key: string) => string | undefined
type NotifyFunction = (message: string, type?: string) => void
type BranchFlag = 0 | 1 | boolean
type BranchModal = 'form' | 'transfer' | null
type BranchTab = 'branches' | 'transfers'

type AppUser = NonNullable<PermissionUser> & {
  id?: string | number
  name?: string
}

interface AppContextValue {
  // Per-action gate (utils/permissionActions.ts) -- the same table the
  // admin permission editor renders, so a control's visibility here always
  // matches what an admin was shown when granting the tier.
  can: (permissionKey: string, actionKey: string) => boolean
  t: TranslateFunction
  user?: AppUser | null
  notify: NotifyFunction
  fmtUSD: (value: number) => string
  navigateTo: (pageId: string, anchor?: string) => void
}

interface SyncContextValue {
  syncChannel?: {
    channel?: string
    ts?: unknown
  } | null
}

interface BranchRecord {
  id: string | number
  name?: string | null
  location?: string | null
  phone?: string | null
  manager?: string | null
  notes?: string | null
  is_default?: BranchFlag | null
  is_active?: BranchFlag | null
  updated_at?: string | null
  edit_etag?: string | null
  role?: string | null
  canonical_key?: string | null
  successor_branch_id?: number | null
}

function canEditBranchRecord(branch: BranchRecord): boolean {
  const key = branch.canonical_key == null ? branch.name : branch.canonical_key
  if (branchRoleFromName(key) === 'other') return false
  if (branch.role != null && branchRoleFromName(branch.role) === 'other') return false
  if (branch.is_active === 1) return branch.successor_branch_id == null
  return branch.is_active === 0 && Number.isSafeInteger(branch.successor_branch_id) && Number(branch.successor_branch_id) > 0
}

interface BranchFormPayload {
  name: string
  location: string
  phone: string
  manager: string
  notes: string
  is_default: BranchFlag | boolean
  is_active: BranchFlag | boolean
  expectedEditEtag: string
}

interface BranchPayload {
  name: string
  location: string
  phone: string
  manager: string
  notes: string
  is_default: BranchFlag
  is_active: BranchFlag
  userId?: string | number
  userName?: string
}

type BranchTransportPayload = BranchPayload & Record<string, unknown>

interface BranchStockProduct {
  id: string | number
  name?: string | null
  sku?: string | null
  unit?: string | null
  branch_quantity?: number | string | null
  low_stock_threshold?: number | string | null
  out_of_stock_threshold?: number | string | null
  [key: string]: unknown
}

interface BranchStockSummary {
  total_products?: number | string
  total_product?: number | string
  in_stock_products?: number | string
  positive_products?: number | string
  healthy_products?: number | string
  low_stock_products?: number | string
  out_of_stock_products?: number | string
  positive_value_usd?: number | string
  total_value_usd?: number | string
}

interface BranchStockPage {
  items?: BranchStockProduct[]
  page?: number | string
  pageSize?: number | string
  totalPages?: number | string
  stockState?: string
  summary?: BranchStockSummary
}

type BranchStockState = BranchStockProduct[] | BranchStockPage

interface StockTransfer {
  id: string | number
  product_name?: string | null
  created_at?: string | null
  quantity?: number | string | null
  from_branch_id?: string | number | null
  to_branch_id?: string | number | null
  from_name?: string | null
  to_name?: string | null
  note?: string | null
  user_name?: string | null
}

interface BranchTransferPage {
  items?: StockTransfer[]
  total?: number | string
  page?: number | string
  pageSize?: number | string
  totalPages?: number | string
}

interface BranchMutationResult {
  success?: boolean
  error?: string
  pending?: boolean
  pendingActionId?: number
  branch?: BranchRecord
  id?: unknown
  data?: { id?: unknown } | null
  item?: { id?: unknown } | null
}

interface BranchApi {
  getBranches: () => Promise<unknown>
  getTransfers: (params: QueryParams) => Promise<unknown>
  getBranchStock: (branchId: string | number, options: { page: number; pageSize: number; stockState: string; query?: string; rankIds?: string; rankTiers?: string }) => Promise<BranchStockState>
  updateBranch: (id: string | number, payload: BranchTransportPayload) => Promise<BranchMutationResult>
}

interface BranchStatTileProps {
  label: ReactNode
  value: ReactNode
  detail?: ReactNode
  color?: string
  sub?: ReactNode
  onClick?: () => void
}

interface StatDetail {
  title: ReactNode
  value: ReactNode
  detail: ReactNode
}

type ActionHistoryProp = ComponentProps<typeof ActionHistoryBar>['history']

const useApp = useAppHook as () => AppContextValue
const useSync = useSyncHook as () => SyncContextValue
const LazyTransferModal = lazyRetry(async () => ({ default: (await import('./TransferModal')).default }), 'branches-transfer-modal')
// A product card's Receive opens the one Stock Session with that product
// picked and this branch preset, like every other stock entry point.
const LazyFastStockInModal = lazyRetry(async () => ({ default: (await import('../inventory/FastStockInModal')).default }), 'branches-stock-session')
const ExportStepsDialog = lazyRetry(() => import('../shared/ExportStepsDialog.tsx'), 'branches-export-steps')

function getBranchApi(): BranchApi {
  return {
    getBranches: getBranchesRequest,
    getTransfers: (params) => getTransfersRequest(params),
    getBranchStock: (branchId, options) => getBranchStockRequest(branchId, options) as Promise<BranchStockState>,
    updateBranch: (id, payload) => updateBranchRequest(id, payload) as Promise<BranchMutationResult>,
  }
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

function isBranchRecord(value: unknown): value is BranchRecord {
  return !!value && typeof value === 'object' && 'id' in value
}

function isTransferRecord(value: unknown): value is StockTransfer {
  return !!value && typeof value === 'object' && 'id' in value
}

function BranchStatTile({ label, value, detail, color = 'text-slate-700 dark:text-slate-100', sub, onClick }: BranchStatTileProps) {
  const detailText = String(detail || '')
  // The explanation used to be a `title` attribute, i.e. the browser's own
  // black tooltip: unreadable on touch (no hover), unstyleable, and slow to
  // appear. It now goes through the shared InfoHint, which opens on hover AND
  // tap. The tile becomes a container with the clickable region inside it,
  // because InfoHint is a <button> and a button nested in a button is invalid
  // HTML -- the browser drops one, silently breaking either the hint or the
  // drill-down.
  return (
    <div className="min-w-0 rounded-lg border border-gray-200 bg-white px-2 py-1.5 text-left shadow-sm transition focus-within:ring-2 focus-within:ring-blue-500/30 hover:border-blue-200 hover:bg-blue-50/40 dark:border-gray-700 dark:bg-gray-800/70 dark:hover:border-blue-900 dark:hover:bg-blue-950/20">
      <div className="flex min-w-0 items-center gap-1">
        <div className="min-w-0 flex-1 truncate text-[10px] font-semibold uppercase text-gray-400 dark:text-gray-500 sm:text-[11px]">{label}</div>
        {detailText ? <InfoHint className="shrink-0" label={String(label || '')} text={detailText} /> : null}
      </div>
      <button type="button" className="block w-full min-w-0 text-left focus:outline-none" onClick={onClick}>
        <div className={`detail-scroll-text text-sm font-bold leading-tight sm:text-base ${color}`}>{value}</div>
        {sub ? <div className="mt-0.5 min-w-0 detail-scroll-text text-[9.5px] leading-3 text-gray-500 dark:text-gray-400">{sub}</div> : null}
      </button>
    </div>
  )
}

// One scanner-gun target per expanded branch (a hook cannot run inside the map):
// a scan made with nothing focused goes to the branch opened last. Typing, the
// camera and the gun all end in `onChange`, so a scan reaches the same
// debounced server search a typed code does.
function BranchStockSearch({ id, branchName, value, enabled, onChange, notify, t, tr }: {
  id: string | number
  branchName: string
  value: string
  enabled: boolean
  onChange: (value: string) => void
  notify: NotifyFunction
  t: TranslateFunction
  tr: (key: string, fallback: string) => string
}) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  useScannerWedge({
    enabled,
    searchRef: inputRef,
    onScan: (code: string, origin: ScanOrigin) => {
      onChange(code)
      if (origin === 'field') notify(tr('scan_moved_to_search', 'Barcode moved to search'), 'info')
    },
  })
  const placeholder = tr('branch_stock_search_placeholder', 'Search products in this branch')
  return (
    <div className="mb-2 flex min-w-0 items-center gap-1.5 sm:max-w-sm">
      <input
        ref={inputRef}
        id={`branch-stock-search-${id}`}
        name={`branch_stock_search_${id}`}
        type="search"
        className="input h-9 min-w-0 flex-1 text-sm"
        placeholder={placeholder}
        aria-label={`${placeholder} — ${branchName}`}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      <ScanSearchButton onDetected={onChange} t={(key) => t(key) || key} className="h-9 w-9 rounded-lg" />
    </div>
  )
}

/**
 * 1.2 Shared format helper for transfer timestamps.
 */
function formatTransferDate(rawValue: string | null | undefined): string {
  // Business time (Asia/Phnom_Penh), never the viewer's device zone -- see
  // utils/formatters.ts's fmtTime, which already normalizes the space/Z/
  // offset shapes this used to hand-roll and renders dd/mm/yyyy, HH:mm.
  const formatted = fmtTime(rawValue)
  return formatted === '—' ? 'N/A' : formatted
}

/**
 * Transfer rows do not carry a receipt number. Present the immutable row id as
 * a compact transfer reference so the UI stays traceable without inventing a
 * receipt identifier that cannot be reconciled with the API.
 */
// The name of each export column, for the Columns step and the file: the pack's words, with the currency after an amount.
const BRANCH_EXPORT_NAMES: Record<string, [string, string, string?]> = {
  Date: ['date', 'Date'],
  Product: ['product', 'Product'],
  From: ['from_branch', 'From Branch'],
  To: ['to_branch', 'To Branch'],
  Quantity: ['quantity', 'Quantity'],
  Note: ['note', 'Note'],
  User: ['user', 'User'],
  Branch: ['branch', 'Branch'],
  SKU: ['sku', 'SKU'],
  Unit: ['unit', 'Unit'],
  Selling_USD: ['selling_price', 'Selling price', 'USD'],
  Cost_USD: ['cost_price', 'Cost price', 'USD'],
  Stock_Value_USD: ['stock_value', 'Stock Value', 'USD'],
}

function formatTransferReference(id: string | number | null | undefined): string {
  const value = String(id ?? '').trim()
  return value ? `TRF-${value}` : 'TRF—'
}

export default function Branches({ embedded = false, view, onViewChange, showSectionNavigation = true, dateRange, onDateRangeChange, showDateRange = true }: {
  embedded?: boolean
  /** Hub-controlled focused surface. Standalone use keeps internal state. */
  view?: BranchTab
  /** Given with `view`, the Branches | Transfer records switch is drawn and reports here. */
  onViewChange?: (view: BranchTab) => void
  /** The hub owns section navigation; do not render a second nested tab row. */
  showSectionNavigation?: boolean
  /** Controlled by BranchesHubPage in the merged view. */
  dateRange?: DateTimeRange
  onDateRangeChange?: (range: DateTimeRange) => void
  /** The merged hub already renders Inventory's shared top picker. A
   * branch-only viewer keeps this local presentation enabled. */
  showDateRange?: boolean
} = {}) {
  const { can, t, user, notify, fmtUSD, navigateTo } = useApp()
  // Settings > Stock Alerts -- the per-branch product cards use the same
  // number the Branches stats above them are counted by.
  const lowStockConfig = useLowStockConfig()
  // Transferring stock moves real quantities against live state, so
  // routes/branches.ts blocks it outright for the Review Required tier
  // (POST /transfer and /transfer-bulk) instead of queueing it -- see
  // utils/permissionActions.ts. Canonical branch identity is fixed; only
  // metadata edits remain available here.
  const canTransferStock = can('branches', 'transfer')
  const canEditBranch = can('branches', 'edit')
  const canExportBranch = can('branches', 'export')
  const canViewCosts = canViewAcquisitionCosts(user)
  const branchExportAuthorityRef = useRef({ actorId: String(user?.id ?? ''), allowed: canExportBranch, canViewCosts })
  branchExportAuthorityRef.current = { actorId: String(user?.id ?? ''), allowed: canExportBranch, canViewCosts }
  // Same grant Inventory's own adjust/receive affordances check, because
  // POST /api/batches sits behind 'inventory' server-side -- a button the
  // server would 403 is worse than no button.
  const canReceiveStock = can('inventory', 'adjust')
  const { syncChannel } = useSync()
  const isActive = useIsPageActive('branches')
  const branchApi = useMemo(() => getBranchApi(), [])
  const tr = useCallback((key: string, fallback: string): string => {
    const value = t(key)
    return value && value !== key ? value : fallback
  }, [t])

  /**
   * 2. Page State
   * 2.1 Branch + transfer data sources.
   * 2.2 UI selection/expansion state.
   */
  const [branches, setBranches] = useState<BranchRecord[]>([])
  const [statsOpen, setStatsOpen] = useState(false)
  const [branchSummary, setBranchSummary] = useState<Record<string, number> | null>(null)
  const [statsLoading, setStatsLoading] = useState(false)
  const [statsError, setStatsError] = useState('')
  const [statsRefresh, setStatsRefresh] = useState(0)
  // The summary counts active products, stock levels against the low-stock
  // settings, and branches. Any other channel (customers, fees, users, ...)
  // left it unchanged but re-ran the whole family-stock scan (G39 5.1).
  useEffect(() => {
    if (syncChannel?.channel && BRANCH_SUMMARY_SYNC_CHANNELS.has(syncChannel.channel)) setStatsRefresh((current) => current + 1)
  }, [syncChannel?.channel, syncChannel?.ts])
  useEffect(() => {
    if (!statsOpen || !isActive) return
    let current = true
    setStatsLoading(true)
    setStatsError('')
    void withLoaderTimeout(() => getBranchSummary(), 'Branch summary', BRANCHES_LIST_TIMEOUT_MS)
      .then((summary) => { if (current) setBranchSummary(summary as Record<string, number>) })
      .catch((error) => { if (current) { setBranchSummary(null); setStatsError(getErrorMessage(error, tr('failed_to_load_data', 'Not loaded'))) } })
      .finally(() => { if (current) setStatsLoading(false) })
    return () => { current = false }
  }, [statsOpen, isActive, statsRefresh, tr])
  const [internalTab, setInternalTab] = useState<BranchTab>('branches')
  const tab = view ?? internalTab
  const setTab = useCallback((nextTab: BranchTab) => {
    if (view == null) setInternalTab(nextTab)
    else onViewChange?.(nextTab)
  }, [view, onViewChange])
  const [modal, setModal] = useState<BranchModal>(null)
  const [selected, setSelected] = useState<BranchRecord | null>(null)
  const [transfers, setTransfers] = useState<StockTransfer[]>([])
  // Transfer ledger rows are immutable inventory evidence. Opening one shows
  // the complete recorded movement and offers a correcting transfer, rather
  // than pretending a posted stock movement can be edited in place.
  const [transferDetail, setTransferDetail] = useState<StockTransfer | null>(null)
  const [transferTotal, setTransferTotal] = useState(0)
  const [transferPage, setTransferPage] = useState(1)
  const [transferPageSize, setTransferPageSize] = useState(DEFAULT_PAGE_SIZE)
  const [branchStocks, setBranchStocks] = useState<Record<string | number, BranchStockState>>({})
  // Per-branch product search (user, Aug 30): sits between the mini stat
  // tiles and the product grid inside an expanded branch. Server-backed --
  // the paged stock endpoint already filters on `query` (name/sku/barcode/
  // brand/category), so matches aren't limited to the rows already loaded.
  const [branchStockSearch, setBranchStockSearch] = useState<Record<string, string>>({})
  const branchSearchTimersRef = useRef<Map<string, number>>(new Map())
  // Which product card's Receive was clicked, into which branch. A chip parked
  // by the retired receive form comes back as a queued line instead.
  const [receiveTarget, setReceiveTarget] = useState<{
    product: BranchStockProduct | null
    branchId: string
    lines?: Array<{ product: BranchStockProduct; quantity: number; mode: 'add'; reason: string }>
    // A parked Receive chip's own draft, cleared once the session has closed.
    legacyDraftKey?: string
  } | null>(null)
  const restoreBranchForm = useCallback(async (entry: MinimizedWorkEntry): Promise<boolean> => {
    const branchId = entry.payload?.branchId
    const isEdit = (typeof branchId === 'number' || typeof branchId === 'string') && String(branchId).trim() !== ''
    if (!isEdit || !canEditBranch) {
      reparkDeniedRestore(entry)
      notify(tr('access_denied', 'Access denied'), 'warning')
      return false
    }

    let currentBranch: BranchRecord | null = null
    if (isEdit) {
      try {
        const result = await branchApi.getBranches()
        currentBranch = Array.isArray(result)
          ? result.filter(isBranchRecord).find((branch) => String(branch.id) === String(branchId)) || null
          : null
      } catch {
        reparkDeniedRestore(entry)
        notify(tr('failed_to_load_data', 'Not loaded'), 'warning')
        return false
      }
      if (!currentBranch) {
        reparkDeniedRestore(entry)
        notify(tr('branch_not_found', 'Branch not found'), 'warning')
        return false
      }
      if (!canEditBranchRecord(currentBranch)) {
        reparkDeniedRestore(entry)
        notify(tr('access_denied', 'Access denied'), 'warning')
        return false
      }
    }

    setSelected(currentBranch)
    setModal('form')
    return true
  }, [branchApi, canEditBranch, notify, tr])

  useEffect(() => {
    const pending = consumePendingRestore('branch_form')
    if (pending) {
      void restoreBranchForm(pending).then((restored) => {
        if (restored) markRestoreHandled('branch_form')
      })
    }
    const onRestore = (event: Event) => {
      const detail = (event as CustomEvent).detail
      if (detail?.kind !== 'branch_form') return
      const entry = detail.entry as MinimizedWorkEntry | undefined
      if (!entry) return
      void restoreBranchForm(entry).then((restored) => {
        if (restored) markRestoreHandled('branch_form')
      })
    }
    window.addEventListener(RESTORE_WORK_EVENT, onRestore)
    return () => window.removeEventListener(RESTORE_WORK_EVENT, onRestore)
  }, [restoreBranchForm])
  const restoreReceiveBatch = useCallback((entry: MinimizedWorkEntry): boolean => {
    if (!canReceiveStock) return false
    const payload = entry.payload || {}
    const productId = payload.productId
    const branchId = String(payload.branchId || '')
    if ((typeof productId !== 'number' && typeof productId !== 'string') || !String(productId).trim() || !branchId) return false
    const product = { id: productId, name: String(payload.productName || ''), unit: String(payload.productUnit || '') }
    const draftKey = entry.draftKey || scopedWorkDraftKey(`receive_${productId}`)
    const draft = readWorkDraft<{ quantity?: unknown; reason?: unknown }>(draftKey)?.data
    const quantity = Number(draft?.quantity) || 0
    if (quantity > 0 && stockSessionHasItems()) {
      // The open session would drop this line: keep the chip and its draft.
      reparkDeniedRestore(entry)
      setReceiveTarget({ product: null, branchId })
      return false
    }
    setReceiveTarget(quantity > 0
      ? { product: null, branchId, lines: [{ product, quantity, mode: 'add', reason: String(draft?.reason || '') }], legacyDraftKey: draftKey }
      : { product, branchId, legacyDraftKey: draftKey })
    return true
  }, [canReceiveStock])
  useEffect(() => {
    const pending = consumePendingRestore('receive_batch')
    if (pending) {
      if (canReceiveStock) restoreReceiveBatch(pending)
      else reparkDeniedRestore(pending)
    }
    const onRestore = (event: Event) => {
      const detail = (event as CustomEvent).detail
      if (detail?.kind !== 'receive_batch') return
      const entry = detail.entry as MinimizedWorkEntry | undefined
      if (!canReceiveStock) {
        if (entry) reparkDeniedRestore(entry)
        return
      }
      // New dispatches carry the complete entry. Keep the payload-only fallback
      // for a chip created by an older same-version tab.
      const candidate = entry || {
        key: `receive-batch-${String(detail.payload?.productId || '')}`,
        kind: 'receive_batch',
        pageId: 'branches',
        label: '',
        payload: detail.payload || {},
        minimizedAt: Date.now(),
      }
      if (!restoreReceiveBatch(candidate)) return
      markRestoreHandled('receive_batch')
    }
    window.addEventListener(RESTORE_WORK_EVENT, onRestore)
    return () => window.removeEventListener(RESTORE_WORK_EVENT, onRestore)
  }, [canReceiveStock, restoreReceiveBatch])
  // A Set (not a single value) so more than one branch card can be open at
  // once -- was accordion-style (opening one silently closed any other),
  // reported as "can only open one branch at a time, should allow checking
  // all branches like collapse/expand".
  const [expandedBranches, setExpandedBranches] = useState<Set<string | number>>(() => new Set())
  // Collapse state for the "wrap" product-group headers inside a branch's
  // stock grid (name/rows/qty title, click to expand/collapse the variant
  // cards below it) -- keyed `${branchId}:${group.key}` since more than one
  // branch card can be expanded at once and each has its own independent
  // set of groups. New groups default to expanded (not in this set), same
  // convention as Products.tsx's collapsedProductGroups.
  const [collapsedBranchGroups, setCollapsedBranchGroups] = useState<Set<string>>(() => new Set())
  const toggleBranchGroup = useCallback((groupToggleKey: string) => {
    setCollapsedBranchGroups((current) => {
      const next = new Set(current)
      if (next.has(groupToggleKey)) next.delete(groupToggleKey)
      else next.add(groupToggleKey)
      return next
    })
  }, [])
  const [branchStatusFilter, setBranchStatusFilter] = useState<'all' | 'active' | 'inactive'>('all')
  // Several sending and receiving branches; an empty list is All.
  const [transferFromFilter, setTransferFromFilter] = useState<string[]>([])
  const [transferToFilter, setTransferToFilter] = useState<string[]>([])
  // The ~3,400 closed consolidation moves (Shop -> LC Store at cutover) are hidden from the default list so a day's real
  // transfers are not buried; this toggle brings them back.
  const [showConsolidationTransfers, setShowConsolidationTransfers] = useState(false)
  // One page-level date scope. Current-stock branch cards are intentionally
  // snapshots, while every dated branch surface (transfer history and its
  // export) reads this same range.
  const [localBranchDateRange, setLocalBranchDateRange] = useTodayRange()
  const branchDateRange = dateRange ?? localBranchDateRange
  const handleBranchDateRangeChange = onDateRangeChange ?? setLocalBranchDateRange
  const [statDetail, setStatDetail] = useState<StatDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  // The records request alone can fail while the branch list arrives; the rows kept are those of the filters they answered.
  const [transfersError, setTransfersError] = useState<string | null>(null)
  const shownTransfersKeyRef = useRef('')
  const [historyReady, setHistoryReady] = useState(false)
  const loadedOnceRef = useRef(false)
  const loadRequestRef = useRef(0)
  const loadWatchdogRef = useRef<number | null>(null)
  const loadPromiseRef = useRef<Promise<unknown> | null>(null)
  const loadPromiseKeyRef = useRef('')
  const saveInFlightRef = useRef(false)
  const actionHistory = useActionHistory({ limit: 3, notify, enabled: historyReady, user, scope: 'branches' })
  useEffect(() => {
    const restore = (entry: MinimizedWorkEntry) => {
      if (!canTransferStock || entry.draftKey !== transferDraftKey('branch_transfer') || String(entry.payload?.actorId) !== String(user?.id)) {
        reparkDeniedRestore(entry)
        return
      }
      setModal('transfer')
    }
    const pending = peekPendingRestore('branch_transfer')
    if (pending) restore(pending)
    const listener = (event: Event) => {
      const detail = (event as CustomEvent).detail
      if (detail?.kind === 'branch_transfer' && detail.entry) restore(detail.entry)
    }
    window.addEventListener(RESTORE_WORK_EVENT, listener)
    return () => window.removeEventListener(RESTORE_WORK_EVENT, listener)
  }, [canTransferStock, user?.id])
  useEffect(() => { if (!isActive || !canTransferStock) setModal((current) => current === 'transfer' ? null : current) }, [isActive, canTransferStock])

  /**
   * 3. Data Loading
   * 3.1 Fetch branches + transfer history.
   */
  const load = useCallback(async (silent = loadedOnceRef.current) => {
    const requestedMode = tab === 'transfers' ? 'transfers' : 'branches'
    const requestedKey = JSON.stringify([requestedMode, ...(requestedMode === 'transfers' ? [branchDateRange, transferFromFilter, transferToFilter, showConsolidationTransfers, transferPage, transferPageSize] : [])])
    if (loadPromiseRef.current && loadPromiseKeyRef.current === requestedKey) return loadPromiseRef.current
    const requestId = beginTrackedRequest(loadRequestRef)
    const promise = (async () => {
      if (loadWatchdogRef.current) window.clearTimeout(loadWatchdogRef.current)
      if (!silent || !loadedOnceRef.current) {
        setLoading(true)
        setLoadError(null)
        loadWatchdogRef.current = window.setTimeout(() => {
          if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
          setLoadError(tr('branches_load_slow', 'Branches are taking longer than expected. Tap Retry or revisit in a moment.'))
        }, 15_000)
      }

      try {
        const tasks: Record<string, () => Promise<unknown>> = {
          branches: () => withLoaderTimeout(
            () => branchApi.getBranches(),
            'Branches list',
            BRANCHES_LIST_TIMEOUT_MS,
          ),
        }
        if (tab === 'transfers') {
          tasks.transfers = () => withLoaderTimeout(
            () => branchApi.getTransfers({
              ...continuousRangeParams(branchDateRange),
              fromBranchId: picksParam(transferFromFilter),
              toBranchId: picksParam(transferToFilter),
              ...(showConsolidationTransfers ? { includeCutover: '1' } : {}),
              page: transferPage,
              pageSize: transferPageSize,
            }),
            'Branch transfers',
            BRANCH_TRANSFERS_TIMEOUT_MS,
          )
        }
        const result = await settleLoaderMap(tasks)

        if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return null
        if (Array.isArray(result.values.branches)) setBranches(result.values.branches.filter(isBranchRecord))
        if (Array.isArray(result.values.transfers)) {
          const rows = result.values.transfers.filter(isTransferRecord)
          setTransfers(rows)
          setTransferTotal(rows.length)
        } else if (result.values.transfers && typeof result.values.transfers === 'object') {
          const pageResult = result.values.transfers as BranchTransferPage
          const rows = Array.isArray(pageResult.items) ? pageResult.items.filter(isTransferRecord) : []
          setTransfers(rows)
          setTransferTotal(Math.max(0, Number(pageResult.total) || 0))
        }

        if (requestedMode === 'transfers') {
          if (result.values.transfers && typeof result.values.transfers === 'object') {
            shownTransfersKeyRef.current = requestedKey
            setTransfersError(null)
          } else {
            // Rows of other dates or filters are no answer to this request.
            if (shownTransfersKeyRef.current !== requestedKey) {
              setTransfers([])
              setTransferTotal(0)
            }
            setTransfersError(getFirstLoaderError({ transfers: result.errors.transfers }, tr('failed_to_load_data', 'Not loaded')))
          }
        }

        if (!result.hasAnySuccess) {
          throw new Error(getFirstLoaderError(result.errors, tr('failed_to_load_data', 'Not loaded')))
        }

        loadedOnceRef.current = true
        setLoadError(null)
        return result
      } catch (error) {
        if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return null
        const message = getErrorMessage(error, tr('failed_to_load_data', 'Not loaded'))
        if (!silent && !loadedOnceRef.current) {
          setLoadError(message)
        } else if (!silent) {
          setLoadError(tr('branches_refresh_failed', 'Branches could not refresh right now. Showing the latest loaded data.'))
          notify(message, 'warning')
        }
        return null
      } finally {
        if (isTrackedRequestCurrent(loadRequestRef, requestId)) {
          if (loadWatchdogRef.current) window.clearTimeout(loadWatchdogRef.current)
          setLoading(false)
        }
      }
    })()
    const wrappedPromise = promise.finally(() => {
      if (loadPromiseRef.current === wrappedPromise) {
        loadPromiseRef.current = null
        loadPromiseKeyRef.current = ''
      }
    })
    loadPromiseRef.current = wrappedPromise
    loadPromiseKeyRef.current = requestedKey
    return wrappedPromise
  }, [branchApi, branchDateRange.endDate, branchDateRange.startDate, branchDateRange.endTime, branchDateRange.startTime, notify, showConsolidationTransfers, transferFromFilter, transferPage, transferPageSize, transferToFilter, tr, tab])

  useEffect(() => {
    if (!isActive) {
      setHistoryReady(false)
      if (loadWatchdogRef.current) window.clearTimeout(loadWatchdogRef.current)
      invalidateTrackedRequest(loadRequestRef)
      loadPromiseRef.current = null
      loadPromiseKeyRef.current = ''
      setLoading(false)
      return
    }
    const shouldSilentLoad = loadedOnceRef.current && !(tab === 'transfers' && !transfers.length)
    void load(shouldSilentLoad)
  // Not on the count of rows: the first answer of the records would ask for the same page again.
  }, [isActive, load, tab])

  useEffect(() => {
    if (!isActive) {
      setHistoryReady(false)
      return undefined
    }
    if (!loadedOnceRef.current || loading) return undefined
    setHistoryReady(true)
    return undefined
  }, [isActive, loading])

  /**
   * 3.2 Sync refresh hooks.
   * - Branch changes.
   * - Product changes (stock movement can affect branch views).
   */
  useEffect(() => {
    if (!isActive || !syncChannel?.channel) return
    const channel = syncChannel.channel
    if (channel === 'branches' || channel === 'products' || channel === 'inventory' || channel === 'users' || channel === 'settings') void load(true)
  }, [isActive, load, syncChannel?.channel, syncChannel?.ts])

  useEffect(() => () => {
    if (loadWatchdogRef.current) window.clearTimeout(loadWatchdogRef.current)
    invalidateTrackedRequest(loadRequestRef)
    loadPromiseRef.current = null
    branchSearchTimersRef.current.forEach((timer) => window.clearTimeout(timer))
    branchSearchTimersRef.current.clear()
  }, [])

  /**
   * 4. Derived State
   */
  const activeBranches = useMemo(() => branches.filter((branch) => branch.is_active), [branches])
  const transferBranchOptions = useMemo(
    // role travels with the row: the transfer modal decides endpoints by role, not by the (renamable) name
    () => activeBranches.map((branch) => ({ id: branch.id, name: branch.name || `Branch ${branch.id}`, role: branch.role ?? null, is_active: branch.is_active ?? undefined })),
    [activeBranches],
  )
  // Transfer HISTORY keeps every branch selectable, the retired one included
  // (labelled): old transfers still name it. The modal's options above stay
  // active-only because a NEW transfer can only use an active branch.
  const transferHistoryBranchOptions = useMemo(
    () => branches.map((branch) => ({ id: branch.id, name: branchHistoryLabel({ name: branch.name || `Branch ${branch.id}`, is_active: branch.is_active ?? undefined }, tr('inactive', 'Inactive')) })),
    [branches, tr],
  )
  // Branch filters (status on the list, From/To on the history) only tell
  // something apart while more than one branch exists in total.
  const hasBranchFilters = showsBranchHistoryFilter(branches)
  // A transfer needs two active branches of the canonical pair. Before the
  // list loads there is nothing to judge, so nothing is blocked yet.
  const transferBlocked = branches.length > 0 && !hasTransferPair(branches)
  const transferBlockedReason = tr('transfer_single_branch', 'Only one active branch, so there is nothing to transfer.')
  // The overview's "Branches" count tile: only worth a tile while it can say more than one.
  const showBranchCountTile = branchSummary?.branch_count == null || Number(branchSummary.branch_count) > 1
  // The tile it replaces: with one active branch its name is shown instead of a count of one.
  const soleBranchName = showBranchCountTile ? '' : String(soleActiveBranch(branches)?.name || '')
  // The Stock Session's AppSelect option shape ({value,label}), distinct
  // from TransferModal's ({id,name}) above.
  const receiveBranchSelectOptions = useMemo(
    () => activeBranches.map((branch) => ({ value: String(branch.id), label: branch.name || `Branch ${branch.id}` })),
    [activeBranches],
  )
  const visibleBranches = useMemo(() => branches.filter((branch) => (
    !hasBranchFilters || branchStatusFilter === 'all' ? true : branchStatusFilter === 'active' ? Boolean(branch.is_active) : !branch.is_active
  )), [branches, branchStatusFilter, hasBranchFilters])
  // Transfer filters are applied in D1 before pagination. Do not re-filter
  // the returned page in the browser: besides hiding valid rows from a page,
  // slicing the raw UTC timestamp here would disagree with the backend's
  // required Cambodia UTC+7 business-day boundary around midnight.
  const visibleTransfers = transfers
  const transferTotalCount = tab === 'transfers' ? transferTotal : 0
  useEffect(() => {
    setTransferPage((current) => clampPage(current, transferTotalCount, transferPageSize))
  }, [transferPageSize, transferTotalCount])

  const branchFilterActiveCount = tab === 'branches'
    ? (branchStatusFilter !== 'all' ? 1 : 0)
    : (transferFromFilter.length ? 1 : 0) + (transferToFilter.length ? 1 : 0) + (showConsolidationTransfers ? 1 : 0)
  const branchFilterSections = useMemo((): FilterSection[] => {
    if (tab === 'branches') {
      if (!hasBranchFilters) return []
      return [{
        id: 'status',
        label: tr('status', 'Status'),
        options: [
          { id: 'all', label: tr('all', 'All'), active: branchStatusFilter === 'all', onClick: () => setBranchStatusFilter('all') },
          { id: 'active', label: tr('active', 'Active'), active: branchStatusFilter === 'active', onClick: () => setBranchStatusFilter('active') },
          { id: 'inactive', label: tr('inactive', 'Inactive'), active: branchStatusFilter === 'inactive', onClick: () => setBranchStatusFilter('inactive') },
        ],
      }]
    }
    const branchPicks = (id: string, label: string, picks: string[], setPicks: (next: (current: string[]) => string[]) => void): FilterSection => ({
      id,
      label,
      searchable: true,
      multiple: true,
      options: [
        { id: 'all', label: tr('all', 'All'), active: !picks.length, onClick: () => { setPicks(() => []); setTransferPage(1) } },
        ...transferHistoryBranchOptions.map((branch) => ({
          id: branch.id,
          label: branch.name,
          active: picks.includes(String(branch.id)),
          onClick: () => { setPicks((current) => togglePick(current, String(branch.id))); setTransferPage(1) },
        })),
      ],
    })
    return [
      ...(hasBranchFilters ? [
        branchPicks('from', tr('from_branch', 'From'), transferFromFilter, setTransferFromFilter),
        branchPicks('to', tr('to_branch', 'To'), transferToFilter, setTransferToFilter),
      ] : []),
      {
        id: 'merge_moves',
        label: tr('branch_merge_moves', 'Branch-merge moves'),
        summary: showConsolidationTransfers ? tr('show', 'Show') : tr('hide', 'Hide'),
        active: showConsolidationTransfers,
        render: () => (
          <SectionOptionList
            several
            options={[{
              id: 'show',
              label: tr('show_branch_merge_moves', 'Show old branch-merge moves'),
              active: showConsolidationTransfers,
              onClick: () => { setShowConsolidationTransfers((value) => !value); setTransferPage(1) },
            }]}
          />
        ),
      },
    ]
  }, [hasBranchFilters, tab, branchStatusFilter, transferFromFilter, transferToFilter, showConsolidationTransfers, transferHistoryBranchOptions, tr])
  // Clear empties the open section's filters only.
  const clearBranchFilters = useCallback(() => {
    if (tab === 'branches') {
      setBranchStatusFilter('all')
      return
    }
    setTransferFromFilter([])
    setTransferToFilter([])
    setShowConsolidationTransfers(false)
    setTransferPage(1)
  }, [tab])
  const openStatDetail = useCallback((title: ReactNode, value: ReactNode, detail: ReactNode) => {
    setStatDetail({ title, value, detail })
  }, [])

  const buildBranchPayload = useCallback((branch: Partial<BranchRecord> = {}): BranchTransportPayload => ({
    name: branch.name || '',
    location: branch.location || '',
    phone: branch.phone || '',
    manager: branch.manager || '',
    notes: branch.notes || '',
    is_default: branch.is_default ? 1 : 0,
    is_active: branch.is_active ?? 1,
    userId: user?.id,
    userName: user?.name,
  }), [user?.id, user?.name])

  // A Review Required branch edit answers 202 { pending: true } and applies
  // nothing; noteQueuedForReview refreshes the "waiting for review" tag on the
  // card at once instead of at the next page visit.
  const runBranchMutation = useCallback((loader: () => Promise<BranchMutationResult>, label: string) => (
    withWriteTimeout(loader, label, BRANCH_MUTATION_TIMEOUT_MS, (key) => tr(key, '')).then(noteQueuedForReview)
  ), [tr])

  // The in-tab Undo / Redo of a branch edit (the history row has no server id
  // yet, or its create failed) restores `restore` only while the branch still
  // holds `expected`, as the server applier does -- see branchHistoryReplay.ts.
  const branchReplayRequest = useCallback((direction: 'undo' | 'redo', restore: BranchRecord, expected: BranchRecord): BranchReplayRequest => {
    const label = direction === 'undo' ? 'Undo branch edit' : 'Redo branch edit'
    return {
      id: restore.id,
      fields: buildBranchPayload(restore),
      expected,
      readBranch: async (id) => {
        const result = await withLoaderTimeout(() => branchApi.getBranches(), label, BRANCHES_LIST_TIMEOUT_MS)
        return Array.isArray(result)
          ? result.filter(isBranchRecord).find((branch) => String(branch.id) === String(id)) || null
          : null
      },
      writeBranch: async (id, body) => {
        try {
          return await runBranchMutation(() => branchApi.updateBranch(id, body as BranchTransportPayload), label)
        } catch (error) {
          const message = localizeBranchSaveError(error, (key) => tr(key, ''))
          if (error instanceof Error && message !== error.message) {
            throw Object.assign(new Error(message), error, { message, cause: error })
          }
          throw error
        }
      },
      refusal: direction === 'undo'
        ? tr('undo_refused_record_changed', 'Someone changed this record after this action, so Undo was refused to protect the newer data.')
        : tr('redo_refused_record_changed', 'Someone changed this record after this action, so Redo was refused to protect the newer data.'),
      failure: direction === 'undo' ? 'Failed to restore branch' : 'Failed to reapply branch changes',
    }
  }, [branchApi, buildBranchPayload, runBranchMutation, tr])

  /**
   * 5. Branch Stock Expansion
   * 5.1 Lazy-load stock per branch on first open.
   */
  const loadBranchStock = async (branchId: string | number) => {
    if (expandedBranches.has(branchId)) {
      setExpandedBranches((prev) => {
        const next = new Set(prev)
        next.delete(branchId)
        return next
      })
      return
    }
    if (!branchStocks[branchId]) {
      try {
        const stock = await withLoaderTimeout(
          () => branchApi.getBranchStock(branchId, { page: 1, pageSize: 20, stockState: 'positive' }),
          'Branch stock',
          12000,
        )
        setBranchStocks((prev) => ({ ...prev, [branchId]: stock }))
      } catch (error) {
        notify(getErrorMessage(error, tr('failed_to_load_data', 'Not loaded')), 'warning')
        return
      }
    }
    setExpandedBranches((prev) => new Set(prev).add(branchId))
  }

  const getBranchStockQuery = (branchId: string | number): string => (branchStockSearch[String(branchId)] ?? '').trim()
  // G37: the per-branch search box matches on this device with the shared
  // search core and asks for the ranked ids; the text search answers until
  // the index is ready.
  useProductSearchIndex()

  const loadMoreBranchStock = async (branchId: string | number) => {
    const current = branchStocks[branchId]
    if (!current || Array.isArray(current)) return
    const nextPage = Number(current.page || 1) + 1
    if (nextPage > Number(current.totalPages || 1)) return
    const activeQuery = getBranchStockQuery(branchId)
    try {
      const stock = await withLoaderTimeout(
        () => branchApi.getBranchStock(branchId, {
          page: nextPage,
          pageSize: Number(current.pageSize || 20) || 20,
          stockState: current.stockState || 'positive',
          // Keep the active search on later pages, or "Show more" would
          // silently switch back to the unfiltered listing mid-scroll.
          ...(activeQuery ? productSearchRequest(activeQuery).params : {}),
        }),
        'More branch stock',
        12000,
      )
      const nextStockPage: BranchStockPage = Array.isArray(stock) ? { items: stock } : stock
      setBranchStocks((prev) => ({
        ...prev,
        [branchId]: {
          ...nextStockPage,
          // The stat tiles stay branch-wide during a search (see
          // runBranchStockSearch), so keep whichever summary is displayed
          // rather than adopting the query-filtered one from this page.
          summary: current.summary ?? nextStockPage.summary,
          items: [...(current.items || []), ...(nextStockPage.items || [])],
        },
      }))
    } catch (error) {
      notify(getErrorMessage(error, tr('failed_to_load_data', 'Not loaded')), 'warning')
    }
  }

  // Debounced per-branch search: refetch page 1 with the query. The mini
  // stat tiles deliberately KEEP the branch-wide summary while a search is
  // active -- the endpoint recomputes its summary under the query filter,
  // which would make "Total 17" flicker to "Total 2" as someone types.
  const runBranchStockSearch = async (branchId: string | number, rawQuery: string) => {
    const query = rawQuery.trim()
    try {
      const stock = await withLoaderTimeout(
        () => branchApi.getBranchStock(branchId, { page: 1, pageSize: 20, stockState: 'positive', ...(query ? productSearchRequest(query).params : {}) }),
        'Branch stock search',
        12000,
      )
      setBranchStocks((prev) => {
        const previous = prev[branchId]
        const previousSummary = previous && !Array.isArray(previous) ? previous.summary : undefined
        const next: BranchStockState = Array.isArray(stock) || !query || !previousSummary
          ? stock
          : { ...stock, summary: previousSummary }
        return { ...prev, [branchId]: next }
      })
    } catch (error) {
      notify(getErrorMessage(error, tr('failed_to_load_data', 'Not loaded')), 'warning')
    }
  }

  const handleBranchStockSearchChange = (branchId: string | number, value: string) => {
    const key = String(branchId)
    setBranchStockSearch((prev) => ({ ...prev, [key]: value }))
    const timers = branchSearchTimersRef.current
    const existing = timers.get(key)
    if (existing) window.clearTimeout(existing)
    timers.set(key, window.setTimeout(() => {
      timers.delete(key)
      void runBranchStockSearch(branchId, value)
    }, 350))
  }

  // Refetch page 1 of one branch's stock in place (section stays expanded)
  // -- used after a receive so the new quantity shows without collapsing
  // or nuking every other branch's cache the way the transfer path does.
  const refreshBranchStock = async (branchId: string | number) => {
    // Post-receive refresh routes through the search-aware fetch so an
    // active per-branch search survives receiving stock into that branch.
    await runBranchStockSearch(branchId, getBranchStockQuery(branchId))
  }

  /**
   * 6. Canonical branch metadata edits
   */
  const handleSaveBranch = async (form: BranchFormPayload): Promise<boolean> => {
    if (!selected) return false
    if (!beginSingleAction(saveInFlightRef)) return false
    try {
      if (typeof form.expectedEditEtag !== 'string' || !form.expectedEditEtag.trim()) {
        notify(tr('branch_edit_conflict', 'This branch edit can no longer be verified. Refresh Branches and submit a new edit.'), 'error')
        return false
      }
      const existingSnapshot = cloneHistorySnapshot(selected)
      const payload: BranchTransportPayload = {
        ...form,
        is_default: form.is_default ? 1 : 0,
        is_active: form.is_active ? 1 : 0,
        // The version this form opened with (BranchForm keeps only its own
        // fields), so the save is checked against the row it showed.
        expectedUpdatedAt: selected.updated_at || undefined,
        userId: user?.id,
        userName: user?.name,
      }
      const res = await runBranchMutation(() => branchApi.updateBranch(selected.id, payload), 'Update branch')
      if (res?.success === false) {
        notify(localizeBranchSaveError(res, (key) => tr(key, '')) || 'Failed to save branch', 'error')
        return false
      }
      if (res?.pending) {
        notify(tr('reason_submitted_for_review', 'Submitted for review -- changes will appear once approved.'))
        return true
      }
      if (!res?.branch || String(res.branch.id) !== String(selected.id) || !res.branch.edit_etag) {
        notify(tr('branch_edit_conflict', 'This branch edit can no longer be verified. Refresh Branches and submit a new edit.'), 'error')
        return false
      }
      const nextSnapshot = cloneHistorySnapshot(res.branch)
      actionHistory.pushAction({
        label: `Edit branch ${existingSnapshot.name || nextSnapshot.name || ''}`.trim(),
        undo_payload: { applier: 'branch.update', id: selected.id, fields: buildBranchPayload(existingSnapshot) },
        redo_payload: { applier: 'branch.update', id: selected.id, fields: buildBranchPayload(nextSnapshot) },
        refresh: async () => { await load() },
        undo: async () => {
          Object.assign(existingSnapshot, await replayBranchEdit(branchReplayRequest('undo', existingSnapshot, nextSnapshot)))
          await load()
        },
        redo: async () => {
          Object.assign(nextSnapshot, await replayBranchEdit(branchReplayRequest('redo', nextSnapshot, existingSnapshot)))
          await load()
        },
      })
      notify(tr('branch_updated', 'Branch updated'))
      void load()
      return true
    } catch (error) {
      notify(localizeBranchSaveError(error, (key) => tr(key, '')) || getErrorMessage(error, 'Failed to save branch'), 'error')
      return false
    } finally {
      finishSingleAction(saveInFlightRef)
    }
  }

  // The account and server the open form was opened under, frozen with it
  // (draftAuthority.ts): minimize must park the draft the form wrote, not the
  // one the current account and server would resolve to.
  const branchAuthority = useFrozenDraftAuthority(modal === 'form' && selected ? branchFormDraftBaseKey(selected.id) : null, { formIdentity: String(selected?.id ?? '') }).authority
  const canMinimizeBranchForm = selected != null && canEditBranch
  const preserveBranchForm = () => {
    if (!branchAuthority) return
    flushPendingWorkDraft(branchAuthority.draftKey)
    // A chip parked now would sit in the new account's list pointing at the
    // old account's draft, and dismissing it would delete that draft.
    if (!isDraftAuthorityCurrent(branchAuthority)) {
      notify(draftAuthorityChangedText((key) => tr(key, '')), 'warning')
      return
    }
    minimizeWork({
      key: branchFormWorkKey(selected?.id),
      kind: 'branch_form',
      pageId: 'branches',
      label: `${tr('edit_branch', 'Edit Branch')} — ${selected?.name || selected?.id}`,
      payload: { branchId: selected?.id },
      draftKey: branchAuthority.draftKey,
      requiredPermission: { permissionKey: 'branches', actionKey: 'edit' },
    })
    setModal(null)
    setSelected(null)
  }

  // H1+X5 (Part 403): per-branch stock export -- the unpaged
  // GET /branches/:id/stock (no query params) returns EVERY product with
  // its quantity for that branch in one response, so no page loop; one
  // fetch per active branch, flattened into Branch-per-row records for the
  // shared options dialog.
  // The export window holds the rights it opened with; its readers stop as soon as one of them changes.
  const [exportOpen, setExportOpen] = useState<{ tab: BranchTab; actorId: string; canViewCosts: boolean } | null>(null)
  useEffect(() => { setExportOpen(null) }, [canExportBranch, canViewCosts, user?.id, tab])
  const exportStillAllowed = (opened: { actorId: string; canViewCosts: boolean }): boolean => (
    branchExportAuthorityRef.current.allowed
    && branchExportAuthorityRef.current.actorId === opened.actorId
    && (branchExportAuthorityRef.current.canViewCosts === true) === opened.canViewCosts
  )
  const exportStopped = () => new Error(tr('permission_denied', 'You no longer have permission for this action.'))

  // Every record of the dates and filters. The window saves nothing when fewer rows arrive than the server counted.
  const readTransferExport = (opened: { actorId: string; canViewCosts: boolean }) => async ({ signal, onProgress }: ExportRequest) => {
    const found = new Map<string, Record<string, unknown>>()
    let total = 0
    for (let page = 1; ; page += 1) {
      if (signal.aborted || !exportStillAllowed(opened)) throw exportStopped()
      const response = await branchApi.getTransfers({
        ...continuousRangeParams(branchDateRange),
        fromBranchId: picksParam(transferFromFilter),
        toBranchId: picksParam(transferToFilter),
        ...(showConsolidationTransfers ? { includeCutover: '1' } : {}),
        page,
        pageSize: 200,
      }) as BranchTransferPage
      if (!Array.isArray(response?.items)) throw new Error(tr('failed_to_load_data', 'Not loaded'))
      const rows = response.items.filter(isTransferRecord)
      // Kept by id: a record added while the pages are read moves the others and must not count twice.
      for (const transfer of rows) {
        found.set(String(transfer.id), {
          Date: formatTransferDate(transfer.created_at),
          Product: transfer.product_name || '',
          From: historyExportField(transfer.from_name),
          To: historyExportField(transfer.to_name),
          Quantity: Number(transfer.quantity || 0),
          Note: historyExportField(transfer.note),
          User: historyExportField(transfer.user_name),
        })
      }
      total = Math.max(0, Number(response.total) || 0)
      onProgress?.(found.size, total)
      if (!rows.length || page * 200 >= total) break
    }
    if (!exportStillAllowed(opened)) throw exportStopped()
    return { rows: [...found.values()], total, stopped: false }
  }

  const readStockExport = (opened: { actorId: string; canViewCosts: boolean }) => async ({ signal }: ExportRequest) => {
    const isExportCurrent = () => !signal.aborted && exportStillAllowed(opened)
    const rows: Array<Record<string, unknown>> = []
    // A small bounded pool is faster than serial reads without creating an
    // unbounded burst when an account has many branches.
    const stockLoad = await runConcurrentTasks<BranchRecord, Array<Record<string, unknown>> | null>(
      branches,
      async (branch: BranchRecord) => {
        if (!isExportCurrent()) return null
        return getBranchStockRequest(branch.id, {}) as Promise<Array<Record<string, unknown>> | null>
      },
      { concurrency: 4 },
    )
    if (!isExportCurrent()) throw exportStopped()
    if (stockLoad.failures.length) throw stockLoad.failures[0]?.error
    for (const { item: branch, value: stock } of stockLoad.successes) {
      for (const product of Array.isArray(stock) ? stock : []) {
        const quantity = Number(product.branch_quantity || 0)
        const rawCost = product.purchase_price_usd
        const costUsd = rawCost === null || rawCost === undefined || rawCost === '' ? null : Number(rawCost)
        const knownCost = costUsd !== null && Number.isFinite(costUsd)
        rows.push({
          Branch: branch.name || `Branch ${branch.id}`,
          Product: product.name || '',
          SKU: product.sku || '',
          Unit: product.unit || '',
          Quantity: quantity,
          Selling_USD: Number(product.selling_price_usd || 0),
          ...(opened.canViewCosts ? {
            Cost_USD: knownCost ? costUsd : '',
            Stock_Value_USD: knownCost ? Math.round(quantity * costUsd * 100) / 100 : '',
          } : {}),
        })
      }
    }
    return { rows, total: rows.length, stopped: false }
  }

  const openBranchExport = () => {
    if (!branchExportAuthorityRef.current.allowed) return
    setExportOpen({ tab, actorId: branchExportAuthorityRef.current.actorId, canViewCosts: branchExportAuthorityRef.current.canViewCosts === true })
  }
  const exportKeys = (tabId: BranchTab, costs: boolean): string[] => (tabId === 'transfers'
    ? ['Date', 'Product', 'From', 'To', 'Quantity', 'Note', 'User']
    : ['Branch', 'Product', 'SKU', 'Unit', 'Quantity', 'Selling_USD', ...(costs ? ['Cost_USD', 'Stock_Value_USD'] : [])])
  // The old moves are left out unless asked for, so an empty list and a file say so.
  const withoutMergeMoves = tr('transfers_without_merge_moves', 'Without the old branch-merge moves')
  // What the records export follows, in the page's words.
  const transferFilterText = (): string => {
    const names = (picks: string[]) => picks.map((id) => transferHistoryBranchOptions.find((branch) => String(branch.id) === id)?.name || id).join(', ')
    return [
      exportRangeText(branchDateRange) || tr('rpt_all_dates', 'All dates'),
      transferFromFilter.length ? `${tr('from_branch', 'From')}: ${names(transferFromFilter)}` : '',
      transferToFilter.length ? `${tr('to_branch', 'To')}: ${names(transferToFilter)}` : '',
      showConsolidationTransfers ? tr('show_branch_merge_moves', 'Show old branch-merge moves') : withoutMergeMoves,
    ].filter(Boolean).join(' · ')
  }
  const noRecords = (
    <>
      {tr('no_data', 'No data')}
      {showConsolidationTransfers ? null : <div className="mt-1 text-xs">{withoutMergeMoves}</div>}
    </>
  )

  const branchExportButton = canExportBranch ? (
    <button
      type="button"
      className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-slate-700 transition-colors hover:bg-emerald-50 dark:text-slate-200 dark:hover:bg-slate-700"
      onClick={openBranchExport}
      aria-haspopup="dialog"
      title={tab === 'transfers' ? tr('export_transfer_history', 'Export transfer history') : tr('export_branch_stock', 'Export per-branch stock')}
      aria-label={tab === 'transfers' ? tr('export_transfer_history', 'Export transfer history') : tr('export_branch_stock', 'Export per-branch stock')}
    >
      <Download className="h-4 w-4 shrink-0" />
      <span className="sr-only">{tr('export', 'Export')}</span>
    </button>
  ) : null

  // A moved product's name opens it in Products; without that right it is plain text.
  const productLink = (name: string | null | undefined, leave?: () => void): ReactNode => {
    const text = String(name || '').trim()
    if (!text || !can('products', 'view')) return text || '—'
    return <EntityLink page="products" anchor="hub:products:products" search={text} navigate={(page, anchor) => { leave?.(); navigateTo(page, anchor) }}>{text}</EntityLink>
  }

  const pager = (
    <PaginationControls
      compact
      rangeAsPageSize
      page={transferPage}
      pageSize={transferPageSize}
      totalItems={transferTotalCount}
      label={tr('transfers', 'transfers')}
      t={t}
      onPageChange={setTransferPage}
      onPageSizeChange={(size) => { setTransferPageSize(size); setTransferPage(1) }}
    />
  )
  return (
    <div className={`flex min-h-0 flex-col ${embedded ? 'flex-1 px-3 pb-3 pt-1 sm:px-6 sm:pb-6 sm:pt-2' : 'page-scroll p-3 sm:p-6'}`}>
      <PendingReviewSync active={isActive} />
      {/* Current stock totals stay independent of the transfer-history range. */}

      {loadError && !loading && !branches.length && !transfers.length ? (
        <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
          <div className="font-semibold">{tr('page_load_warning', 'Page could not finish loading')}</div>
          <div className="mt-1">{loadError}</div>
          <button
            type="button"
            className="mt-3 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700"
            onClick={() => load(false)}
          >
            {tr('retry', 'Retry')}
          </button>
        </div>
      ) : null}

      {/* Toolbar + tabs/filter both pin to the top of the page's scroll
          container together -- same `sticky top-2` treatment as
          Products/Inventory/Sales/Returns (Aug 11 2026 UI-polish request),
          extended (Aug 13 2026) to cover the toolbar row too. These used
          to be two separate blocks with only the tabs row sticky; the
          toolbar (History/Transfer/Add Branch/Delete) sat in normal flow
          just above it, so scrolling down -- e.g. after expanding a
          branch's stock list, exactly what the reported screenshot
          showed -- slid that whole row up and under the sticky tabs bar,
          leaving Add Branch (and the rest) hidden/unreachable behind it
          rather than staying reachable like the rest of the page's sticky
          toolbars. Merging them into one sticky unit keeps every button
          on-screen and tappable regardless of scroll position. The
          select-all row below stays non-sticky and un-moved -- it only
          renders inside the 'branches' tab (conditional on
          `visibleBranches.length`), the 'transfers' tab has no equivalent,
          and pulling a tab-conditional row up into this always-rendered
          wrapper would change its behavior, not just its position. */}
      <div className="sticky top-2 z-30 -mx-1 mb-3 space-y-2 bg-gray-50 pb-1.5 dark:bg-gray-900 sm:mx-0">
        {!showDateRange ? <div className="flex min-w-0 items-stretch justify-end gap-1 overflow-x-auto pt-1">
          {branchExportButton}
        </div> : null}
        {showDateRange ? (
          <StatsRangeRow
            continuous
            showTime={tab === 'transfers'}
            range={branchDateRange}
            onRangeChange={(range) => {
              handleBranchDateRangeChange(range)
              setTransferPage(1)
            }}
            t={t}
            leading={tab === 'branches' ? (
              <button type="button" aria-expanded={statsOpen} aria-controls="branch-overview-stats" onClick={() => setStatsOpen((open) => !open)}
                className={`edge-control inline-flex h-10 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-semibold ${statsOpen ? 'bg-slate-800 text-white dark:bg-slate-200 dark:text-slate-900' : 'bg-gray-100 text-gray-600 dark:bg-zinc-800 dark:text-gray-300'}`}>
                <BarChart3 className="h-4 w-4" />{tr('stats', 'Stats')}
              </button>
            ) : undefined}
            actions={branchExportButton}
            className="min-w-0"
          />
        ) : null}
        {onViewChange || showSectionNavigation ? (
          <ChipRail label={tr('sections', 'Sections')} stretch className="sm:max-w-md" data-sub-sections="">
            {([['branches', tr('branches', 'Branches')], ['transfers', tr('transfer_records', 'Transfer records')]] as Array<[BranchTab, string]>).map(([id, label]) => (
              <RailChip key={id} data-branch-view={id} selected={tab === id} onClick={() => setTab(id)} className="min-h-10">{label}</RailChip>
            ))}
          </ChipRail>
        ) : null}
        {/* Both sections keep this order: Filters, Transfer, History at the end. */}
        <div data-branch-tools="" className="flex min-w-0 items-center gap-1.5 border-b border-gray-200 pb-1 dark:border-gray-700">
          {branchFilterSections.length > 0 ? (
            <div data-branch-tool="filters" className="shrink-0">
              <FilterMenu
                label={tr('filters', 'Filters')}
                activeCount={branchFilterActiveCount}
                sections={branchFilterSections}
                onClear={branchFilterActiveCount > 0 ? clearBranchFilters : null}
                compact
              />
            </div>
          ) : null}
          {canTransferStock ? (
            // A disabled button swallows hover, so the reason sits on the wrapper.
            <span data-branch-tool="transfer" className="inline-flex shrink-0" title={transferBlocked ? transferBlockedReason : undefined}>
              <button
                type="button"
                className="inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-700 shadow-sm transition-colors hover:border-blue-400 hover:bg-blue-50/60 hover:text-blue-700 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:border-slate-300 disabled:hover:bg-white disabled:hover:text-slate-700 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-blue-500 dark:hover:bg-slate-700/80 dark:hover:text-blue-300"
                onClick={() => setModal('transfer')}
                disabled={transferBlocked}
                title={transferBlocked ? transferBlockedReason : tr('transfer', 'Transfer')}
                aria-label={tr('transfer', 'Transfer')}
              >
                <ArrowRightLeft className="h-4 w-4 shrink-0" />
                <span>{tr('transfer', 'Transfer')}</span>
              </button>
            </span>
          ) : null}
          <div data-branch-tool="history" className="ml-auto shrink-0">
            <ActionHistoryBar history={actionHistory as unknown as ActionHistoryProp} t={t} className="w-auto shrink-0" showLabel dense />
          </div>
        </div>
      </div>

      {tab === 'branches' && statsOpen ? (
        <section id="branch-overview-stats" className="mb-3 space-y-2" aria-label={tr('current_stock', 'Current Stock')}>
          <div className="flex min-w-0 items-center justify-between gap-2">
            <p className="text-xs text-slate-500">{tr('current_stock', 'Current Stock')}</p>
            {soleBranchName ? <SoleBranchLabel name={soleBranchName} label={tr('branch', 'Branch')} className="text-xs text-slate-500" /> : null}
          </div>
          {statsLoading ? <p role="status">{tr('loading', 'Loading')}…</p> : statsError ? (
            <div role="status"><p>{statsError}</p><button type="button" className="btn-secondary h-10" onClick={() => setStatsRefresh((value) => value + 1)}>{tr('retry', 'Retry')}</button></div>
          ) : branchSummary ? (
            // A count of one active branch says nothing, so the tile goes with it.
            <div className={`grid grid-cols-2 gap-2 ${showBranchCountTile && canViewCosts ? 'sm:grid-cols-3' : ''}`}>
              {showBranchCountTile ? <BranchStatTile label={tr('branches', 'Branches')} value={branchSummary.branch_count ?? 0} /> : null}
              <BranchStatTile label={tr('products', 'Products')} value={branchSummary.total_products ?? 0} />
              {canViewCosts ? <BranchStatTile label={tr('stock_value', 'Stock Value')} value={fmtUSD(branchSummary.stock_value_usd ?? 0)} /> : null}
            </div>
          ) : null}
        </section>
      ) : null}

      {tab === 'branches' ? (
        <div className="space-y-3">
          {loading && !branches.length ? (
            <div className="space-y-3" aria-hidden="true">
              {[0, 1].map((index) => (
                <div key={`branch-loading-${index}`} className="card p-3 sm:p-4">
                  <div className="flex items-start gap-3">
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="h-5 w-40 max-w-[70%] rounded bg-slate-200 dark:bg-slate-700" />
                      <div className="h-3 w-52 max-w-[85%] rounded bg-slate-100 dark:bg-slate-800" />
                      <div className="h-3 w-36 max-w-[60%] rounded bg-slate-100 dark:bg-slate-800" />
                    </div>
                    <div className="h-7 w-20 rounded-lg bg-slate-100 dark:bg-slate-800" />
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {!loading && branches.length === 0 ? (
            <div className="py-12 text-center text-gray-400">
              <p>{tr('no_data', 'No data')}</p>
            </div>
          ) : null}

          {!loading && branches.length > 0 && visibleBranches.length === 0 ? (
            <div className="py-12 text-center text-gray-400">
              <p>{tr('no_filter_matches', 'No branches match the current filter')}</p>
            </div>
          ) : null}

          {visibleBranches.map((branch) => {
            const isExpanded = expandedBranches.has(branch.id)
            const stockState = branchStocks[branch.id] || null
            const stockRows = Array.isArray(stockState) ? stockState : (Array.isArray(stockState?.items) ? stockState.items : [])
            const inStock = stockRows.filter((product) => Number(product.branch_quantity || 0) > 0)
            const stockSummary = !Array.isArray(stockState) ? stockState?.summary || {} : {}
            const totalProducts = Number(stockSummary.total_products ?? stockSummary.total_product ?? stockRows.length)
            // `in_stock_products` (routes/branches.ts) is already the
            // combined healthy+low figure -- only fall back to the row-based
            // `positive_products`/`inStock.length` counts when the family-
            // aware summary hasn't loaded at all, never add low on top of it.
            const stockCount = Number(stockSummary.in_stock_products ?? stockSummary.positive_products ?? inStock.length)
            const healthyCount = Number(stockSummary.healthy_products ?? 0)
            const lowStockCount = Number(stockSummary.low_stock_products ?? 0)
            const outStockCount = Number(stockSummary.out_of_stock_products ?? 0)
            const totalValue = Number(stockSummary.positive_value_usd ?? stockSummary.total_value_usd ?? 0)

            return (
              <div
                key={branch.id}
                className="card relative overflow-hidden transition-all"
              >
                {/* "Waiting for review" tag in the card's start gutter (the
                    p-3 / sm:p-4 padding below), out of the flow. */}
                <PendingReviewTag section="branches" entityType="branch" ids={[branch.id]} className="left-px top-1" />
                <div className="p-3 sm:p-4">
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-start justify-between gap-3">
                        {/* The whole name/details block is now the click
                            target for expanding/collapsing the stock
                            section below, not just the small 28px Warehouse
                            icon button in the toolbar to the right -- a much
                            more forgiving tap target for something people
                            reach for constantly, plus a chevron so the
                            row's expand/collapse affordance is visible at a
                            glance (same ChevronDown/ChevronRight pattern
                            already used for the collapsible transfer groups
                            further down this file). The Warehouse icon
                            button stays as a second, equally valid way to
                            trigger the same toggle -- both call the same
                            loadBranchStock, so there's no risk of the two
                            controls disagreeing about the section's state. */}
                        <button
                          type="button"
                          onClick={() => loadBranchStock(branch.id)}
                          className="min-w-0 flex-1 rounded-lg text-left transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/60"
                          aria-expanded={isExpanded}
                          title={isExpanded ? tr('hide_stock', 'Hide Stock') : tr('stock', 'Stock')}
                        >
                          <div className="mb-0.5 flex flex-wrap items-center gap-1.5">
                            {isExpanded
                              ? <ChevronDown className="h-3.5 w-3.5 flex-shrink-0 text-slate-400" aria-hidden="true" />
                              : <ChevronRight className="h-3.5 w-3.5 flex-shrink-0 text-slate-400" aria-hidden="true" />}
                            <span className="text-base font-bold text-gray-900 dark:text-white">{branch.name}</span>
                            {branch.is_default ? <span className="badge-blue text-xs">{tr('default_branch', 'Default')}</span> : null}
                            {branch.is_active
                              ? <span className="badge-green text-xs">{tr('active', 'Active')}</span>
                              : <span className="badge-red text-xs">{tr('inactive', 'Inactive')}</span>}
                          </div>
                          <div className="flex flex-wrap gap-x-3 gap-y-0 pl-5 text-xs text-gray-500 dark:text-gray-400">
                            {branch.location ? <span>{branch.location}</span> : null}
                            {branch.phone ? <span>{branch.phone}</span> : null}
                            {branch.manager ? <span>{branch.manager}</span> : null}
                          </div>
                          {branch.notes ? <p className="mt-0.5 detail-scroll-text pl-5 text-xs text-gray-400">{branch.notes}</p> : null}
                        </button>
                        <div className="flex max-w-full flex-shrink-0 items-center gap-1 overflow-x-auto pb-1">
                          <button
                            onClick={() => loadBranchStock(branch.id)}
                            className="inline-flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-600 transition-colors hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700 dark:border-slate-600 dark:text-slate-300 dark:hover:border-blue-500 dark:hover:bg-blue-900/20"
                            title={isExpanded ? tr('hide_stock', 'Hide Stock') : tr('stock', 'Stock')}
                            aria-label={isExpanded ? tr('hide_stock', 'Hide Stock') : tr('stock', 'Stock')}
                          >
                            <Warehouse className="h-3.5 w-3.5" />
                          </button>
                          {canEditBranch && canEditBranchRecord(branch) ? <button
                            onClick={() => { setSelected(branch); setModal('form') }}
                            className="inline-flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-600 transition-colors hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700 dark:border-slate-600 dark:text-slate-300 dark:hover:border-blue-500 dark:hover:bg-blue-900/20"
                            title={tr('edit', 'Edit')}
                            aria-label={tr('edit', 'Edit')}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button> : null}
                        </div>
                      </div>

                      {isExpanded ? (
                        <div className="mt-4 border-t border-gray-100 pt-4 dark:border-gray-700">
                          <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                            <div className={`grid w-full min-w-0 grid-cols-3 gap-1.5 sm:max-w-3xl sm:gap-2 ${canViewCosts ? 'lg:grid-cols-6' : 'lg:grid-cols-5'} beside:!grid-cols-3`}>
                              {[
                                { key: 'total', label: tr('total_short', 'Total'), value: totalProducts, color: 'text-gray-900 dark:text-white', detail: tr('branch_stock_total_detail', 'All products returned by this branch stock view (one per product group, matching the listing).') },
                                // `stockCount` is already the combined healthy+low figure
                                // (in_stock_products) -- adding lowStockCount on top of it
                                // double-counted every low-stock product here too.
                                { key: 'in', label: tr('in_stock_short', 'In Stock'), value: stockCount, color: 'text-green-600 dark:text-green-300', detail: tr('branch_stock_in_detail', 'Products in this branch with positive stock (includes both healthy and low stock; {n} of these are healthy, above the low stock threshold).').replace('{n}', String(healthyCount)) },
                                { key: 'healthy', label: tr('healthy_stock_short', 'Healthy'), value: healthyCount, color: 'text-teal-600 dark:text-teal-300', detail: tr('branch_stock_healthy_detail', 'Products in this branch above their low stock threshold (a strict subset of In Stock).') },
                                { key: 'low', label: tr('low_stock_short', 'Low'), value: lowStockCount, color: 'text-amber-600 dark:text-amber-300', detail: tr('branch_stock_low_detail', 'Products in this branch at or below low stock threshold.') },
                                { key: 'out', label: tr('out_of_stock_short', 'Out'), value: outStockCount, color: 'text-red-600 dark:text-red-300', detail: tr('branch_stock_out_detail', 'Products in this branch at or below the no-stock threshold.') },
                                // Quantity x cost: shown only to a viewer the server sends it to (product_cost_view).
                                ...(canViewCosts ? [{ key: 'value', label: tr('stock_value_short', 'Value'), value: fmtUSD(totalValue), color: 'text-blue-600 dark:text-blue-300', detail: tr('branch_stock_value_detail', 'Estimated value for positive branch stock.') }] : []),
                              ].map(({ key, label, value, color, detail }) => (
                                <BranchStatTile
                                  key={`${branch.id}-${key}`}
                                  label={label}
                                  value={value}
                                  color={color}
                                  detail={detail}
                                  onClick={() => openStatDetail(label, value, `${branch.name}: ${detail}`)}
                                />
                              ))}
                            </div>
                            <span className="hidden text-sm font-semibold text-gray-700 dark:text-gray-300">
                              {tr('branch_stock_count', '{n} products in stock').replace('{n}', String(stockCount))}
                              {' | '}
                              {tr('branch_stock_value', 'Value')}: <span className="text-blue-600">{fmtUSD(totalValue)}</span>
                            </span>
                            {transferBlocked ? null : <button onClick={() => setModal('transfer')} disabled={!canTransferStock} className="text-xs text-blue-500 hover:underline disabled:cursor-not-allowed disabled:text-slate-400 disabled:no-underline dark:disabled:text-slate-500">
                              {tr('transfer_stock_link', 'Transfer stock')}
                            </button>}
                          </div>

                          {/* Per-branch product search (user, Aug 30: "search
                              function ... above the each branch['s products] and
                              below the mini sections") -- server-backed, so it
                              finds products beyond the 20 rows already loaded. */}
                          <BranchStockSearch
                            id={branch.id}
                            branchName={branch.name || ''}
                            value={branchStockSearch[String(branch.id)] ?? ''}
                            enabled={isActive}
                            onChange={(value) => handleBranchStockSearchChange(branch.id, value)}
                            notify={notify}
                            t={t}
                            tr={tr}
                          />

                          {inStock.length === 0 ? (
                            <p className="rounded-lg bg-gray-50 py-4 text-center text-sm text-gray-400 dark:bg-gray-700/30">
                              <Sentences text={getBranchStockQuery(branch.id)
                                ? tr('branch_stock_search_no_matches', 'No products in this branch match the search.')
                                : tr('no_branch_stock', 'No stock in this branch. Use Transfer or Adjust Stock to add items.')} />
                            </p>
                          ) : (
                            <>
                              {/* One column on phones, wider row-cards after: the row layout
                                  (name left, qty right) needs the width; 4-5 skinny columns
                                  truncated every real product name. */}
                              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4 beside:!grid-cols-1">
                                {/* preserveInputOrder while a term is in the box: this list is
                                    the server response from runBranchStockSearch, already ranked
                                    by relevance (exact barcode, then exact/prefix name, then
                                    bm25 -- cloudflare/src/lib/productSearchQuery.ts). Grouping
                                    used to re-sort it A-Z and bury the scanned product. With an
                                    empty box this is a plain browse list and stays A-Z. */}
                                {buildProductGroups(inStock, undefined, { preserveInputOrder: Boolean(getBranchStockQuery(branch.id)) }).flatMap((group) => {
                                  const cards = group.rows.map((row) => {
                                    const product = row as unknown as BranchStockProduct
                                    // Neutral surface + a thin colored left edge and colored qty,
                                    // replacing the old solid red/yellow card fills -- with real
                                    // catalog data most rows are low-stock, so the grid rendered
                                    // as a wall of loud yellow/red blocks (reported as the expanded
                                    // branch's product info looking "very ugly"). One row per card:
                                    // name+SKU left, qty right, receive at the edge.
                                    const cardQty = Number(product.branch_quantity || 0)
                                    const stockTone = cardQty <= Number(product.out_of_stock_threshold || 0)
                                      ? 'out'
                                      : cardQty <= effectiveLowStockThreshold(lowStockConfig, product.low_stock_threshold) ? 'low' : 'ok'
                                    return (
                                    <div
                                      key={product.id}
                                      className={`flex min-w-0 items-center gap-2 rounded-lg border border-gray-200 border-l-4 bg-white px-2 py-1.5 text-xs shadow-sm dark:border-gray-700 dark:bg-gray-800 ${
                                        stockTone === 'out'
                                          ? 'border-l-red-400 dark:border-l-red-500'
                                          : stockTone === 'low'
                                            ? 'border-l-amber-400 dark:border-l-amber-500'
                                            : 'border-l-emerald-400 dark:border-l-emerald-500'
                                      }`}
                                    >
                                      {/* Qty sits right AFTER the name (user, Aug 30: "much
                                          spaces between the name and stock quantity") -- the
                                          name block no longer stretches (no flex-1), only the
                                          receive button floats to the card edge (ml-auto). */}
                                      {/* No SKU sub-line (N10): SKU was an
                                          app-wide outlier and left the Products
                                          tab's table; the same field in the same
                                          branch-stock context goes with it, and
                                          stays on the product's own detail
                                          surfaces. */}
                                      <div className="min-w-0">
                                        {/* Product names wrap into two lines; the shared rail keeps the remaining text reachable. */}
                                        <div className="min-w-0 font-medium text-gray-800 dark:text-gray-200"><ProductNameRail name={String((product.name) ?? '')} /></div>
                                      </div>
                                      <span
                                        className={`shrink-0 whitespace-nowrap text-sm font-bold tabular-nums ${
                                          stockTone === 'out' ? 'text-red-600 dark:text-red-400' : stockTone === 'low' ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'
                                        }`}
                                      >
                                        {product.branch_quantity} {product.unit}
                                      </span>
                                      {/* Receive into THIS branch: the Stock Session in Add,
                                          product picked, branch preset. */}
                                      {canReceiveStock ? (
                                        <button
                                          type="button"
                                          className="ml-auto flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full text-gray-400 transition-colors hover:bg-blue-100 hover:text-blue-600 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-gray-400 dark:hover:bg-blue-900/40 dark:hover:text-blue-300"
                                          // CUTOVER-LR: a disabled branch (Old Shop after the consolidation) is never a new
                                          // stock target; its card keeps the button greyed rather than opening a session there.
                                          disabled={!branch.is_active}
                                          data-branch-receive-disabled={branch.is_active ? undefined : 'true'}
                                          title={branch.is_active ? tr('receive_batch', 'Receive Stock') : tr('branch_redirect_title', '{branch} is disabled').split('{branch}').join(branch.name || '')}
                                          aria-label={`${tr('receive_batch', 'Receive Stock')} — ${product.name || ''}`}
                                          onClick={() => { if (branch.is_active) setReceiveTarget({ product, branchId: String(branch.id) }) }}
                                        >
                                          <Plus className="h-3.5 w-3.5" />
                                        </button>
                                      ) : null}
                                    </div>
                                    )
                                  })
                                  // Grouped products (same name, different branch/price/barcode/etc.)
                                  // get a full-width wrapping title row above their variant cards --
                                  // "wrap title with rows below" -- instead of each variant looking
                                  // like an unrelated standalone product. `col-span-full` makes this
                                  // header break onto its own row in the surrounding CSS grid without
                                  // disturbing the packed layout of standalone (non-grouped) cards.
                                  // Clicking the title collapses/expands the cards below it, so a
                                  // branch with many same-name variants doesn't turn into a wall of
                                  // near-identical cards -- same "click title to expand" convention
                                  // as the Products/Inventory group headers.
                                  if (group.rows.length <= 1) return cards
                                  const groupToggleKey = `${branch.id}:${group.key}`
                                  const groupCollapsed = collapsedBranchGroups.has(groupToggleKey)
                                  const qtyTotal = group.rows.reduce((sum, row) => sum + Number((row as unknown as BranchStockProduct).branch_quantity || 0), 0)
                                  const groupUnit = String((group.rows[0] as unknown as BranchStockProduct)?.unit || '')
                                  return [
                                    <button
                                      type="button"
                                      key={`${group.key}-header`}
                                      onClick={() => toggleBranchGroup(groupToggleKey)}
                                      className="col-span-full flex min-w-0 items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-left text-xs transition-colors hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800/60 dark:hover:bg-slate-800"
                                    >
                                      {groupCollapsed ? <ChevronRight className="h-3.5 w-3.5 flex-shrink-0 text-slate-400" /> : <ChevronDown className="h-3.5 w-3.5 flex-shrink-0 text-slate-400" />}
                                      {/* Product names wrap into two lines; the shared rail keeps the remaining text reachable. */}
                                      <span className="min-w-0 font-semibold text-slate-700 dark:text-slate-200"><ProductNameRail name={String((group.name) ?? '')} /></span>
                                      <span className="flex-shrink-0 rounded-full bg-slate-200 px-1.5 text-[10px] font-semibold text-slate-600 dark:bg-slate-700 dark:text-slate-300">
                                        {group.rows.length}
                                      </span>
                                      <span className="flex-shrink-0 detail-scroll-text text-[10px] text-slate-500 dark:text-slate-400">
                                        {qtyTotal} {groupUnit}
                                      </span>
                                    </button>,
                                    ...(groupCollapsed ? [] : cards),
                                  ]
                                })}
                              </div>
                              {!Array.isArray(stockState) && Number(stockState.page || 1) < Number(stockState.totalPages || 1) ? (
                                <div className="mt-3 flex justify-center">
                                  <button type="button" onClick={() => loadMoreBranchStock(branch.id)} className="btn-secondary px-3 py-1.5 text-xs">
                                    {tr('show_more', 'Show more')}
                                  </button>
                                </div>
                              ) : null}
                            </>
                          )}
                        </div>
                      ) : null}
                    </div>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      ) : null}

      {tab === 'transfers' ? (
        <>
          {transfersError && !(loadError && !branches.length && !transfers.length) ? (
            <div role="alert" className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200">
              <span className="min-w-0 break-words">{transfersError}</span>
              <button type="button" className="btn-secondary min-h-10 shrink-0 px-3 py-1.5 text-sm" onClick={() => load(false)}>{tr('retry', 'Retry')}</button>
            </div>
          ) : null}
          <div className="mb-3 flex justify-center"><TopPager>{pager}</TopPager></div>
          <div className="space-y-2 sm:hidden">
            {loading && !transfers.length ? (
              <div className="card py-10 text-center text-gray-400">{tr('loading', 'Loading...')}</div>
            ) : transfers.length === 0 ? (
              transfersError ? null : <div className="card py-10 text-center text-gray-400">{noRecords}</div>
            ) : visibleTransfers.length === 0 ? (
              <div className="card py-10 text-center text-gray-400">{tr('no_filter_matches', 'No transfers match the current filter')}</div>
            ) : visibleTransfers.map((transfer) => (
              // Not a <button>: the product name inside is a link of its own.
              <div role="button" tabIndex={0} key={transfer.id} onClick={() => setTransferDetail(transfer)}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return
                  event.preventDefault()
                  setTransferDetail(transfer)
                }}
                className="card w-full cursor-pointer p-2.5 text-left transition hover:border-violet-300 hover:bg-violet-50/30 dark:hover:border-violet-800 dark:hover:bg-violet-950/10">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="mb-0.5 detail-scroll-text font-mono text-[10px] font-semibold text-violet-600 dark:text-violet-300" title={`${tr('transfer', 'Transfer')} #${transfer.id}`}>
                      {formatTransferReference(transfer.id)}
                    </div>
                    <div className="whitespace-normal break-words text-sm font-semibold text-gray-900 dark:text-white">{productLink(transfer.product_name)}</div>
                    <div className="mt-0.5 text-[11px] text-gray-400">{formatTransferDate(transfer.created_at)}</div>
                  </div>
                  <div className="text-right">
                    <div className="text-base font-bold text-blue-700 dark:text-blue-300">{transfer.quantity}</div>
                    <div className="text-[10px] text-gray-400">{tr('quantity', 'Qty')}</div>
                  </div>
                </div>
                <div className="mt-2 flex min-w-0 items-center gap-1 text-[11px]">
                  <span className="min-w-0 detail-scroll-text rounded bg-rose-50 px-1.5 py-0.5 font-medium text-rose-700 dark:bg-rose-950/30 dark:text-rose-300">{historyField(transfer.from_name)}</span>
                  <ArrowRight className="h-3 w-3 shrink-0 text-gray-400" aria-hidden="true" />
                  <span className="min-w-0 detail-scroll-text rounded bg-emerald-50 px-1.5 py-0.5 font-medium text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300">{historyField(transfer.to_name)}</span>
                </div>
                <div className="mt-2 flex min-w-0 items-center justify-between gap-2 text-[11px] text-gray-500 dark:text-gray-400">
                  <div className="min-w-0 detail-scroll-text" title={transfer.note || undefined}>{historyField(transfer.note)}</div>
                  <div className="shrink-0 detail-scroll-text">{historyActor(transfer.user_name)}</div>
                </div>
              </div>
            ))}
          </div>

        <div className="card hidden flex-col sm:flex">
          <div className="overflow-x-auto">
            <table className="table-bordered w-full text-xs beside-table" style={{ minWidth: 680 }}>
              <thead className="sticky top-0 z-10">
                <tr>
                  <th data-tone="violet" className="whitespace-nowrap px-2.5 py-2 text-left">{tr('reference', 'Reference')}</th>
                  <th className="beside:hidden whitespace-nowrap px-2.5 py-2 text-left font-semibold text-gray-600 dark:text-gray-400">{tr('date', 'Date')}</th>
                  <th className="px-2.5 py-2 text-left font-semibold text-gray-600 dark:text-gray-400">{tr('product_name', 'Product')}</th>
                  <th className="whitespace-nowrap px-2.5 py-2 text-left font-semibold text-gray-600 dark:text-gray-400">{tr('route', 'Route')}</th>
                  <th data-tone="blue" className="px-2.5 py-2 text-right">{tr('quantity', 'Qty')}</th>
                  <th className="beside:hidden px-2.5 py-2 text-left font-semibold text-gray-600 dark:text-gray-400">{tr('transfer_note', 'Note')}</th>
                  <th className="beside:hidden px-2.5 py-2 text-left font-semibold text-gray-600 dark:text-gray-400">{tr('user', 'User')}</th>
                </tr>
              </thead>
              <tbody>
                {loading && !transfers.length ? (
                  <tr><td colSpan={7} className="py-10 text-center text-gray-400">{tr('loading', 'Loading...')}</td></tr>
                ) : transfers.length === 0 ? (
                  transfersError ? null : <tr><td colSpan={7} className="py-10 text-center text-gray-400">{noRecords}</td></tr>
                ) : visibleTransfers.length === 0 ? (
                  <tr><td colSpan={7} className="py-10 text-center text-gray-400">{tr('no_filter_matches', 'No transfers match the current filter')}</td></tr>
                ) : visibleTransfers.map((transfer) => (
                  <tr key={transfer.id} aria-current={transferDetail?.id === transfer.id ? 'true' : undefined} className="table-row cursor-pointer hover:bg-violet-50/50 dark:hover:bg-violet-950/10" onClick={() => setTransferDetail(transfer)}>
                    <td className="whitespace-nowrap px-2.5 py-1.5">
                      <div className="font-mono text-[11px] font-semibold text-violet-700 dark:text-violet-300" title={`${tr('transfer', 'Transfer')} #${transfer.id}`}>{formatTransferReference(transfer.id)}</div>
                      <span className="hidden beside:block whitespace-normal text-[11px] text-gray-500">{formatTransferDate(transfer.created_at)}</span>
                    </td>
                    <td className="beside:hidden whitespace-nowrap px-2.5 py-1.5 text-[11px] text-gray-400">{formatTransferDate(transfer.created_at)}</td>
                    <td className="max-w-[16rem] whitespace-normal break-words px-2.5 py-1.5 font-medium text-gray-800 dark:text-gray-200">{productLink(transfer.product_name)}</td>
                    <td className="px-2.5 py-1.5">
                      <div className="flex min-w-0 items-center gap-1">
                        <span className="max-w-[8rem] detail-scroll-text rounded bg-rose-50 px-1.5 py-0.5 text-[10px] font-medium text-rose-700 dark:bg-rose-950/30 dark:text-rose-300" title={transfer.from_name || undefined}>{historyField(transfer.from_name)}</span>
                        <ArrowRight className="h-3 w-3 shrink-0 text-gray-400" aria-hidden="true" />
                        <span className="max-w-[8rem] detail-scroll-text rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300" title={transfer.to_name || undefined}>{historyField(transfer.to_name)}</span>
                      </div>
                    </td>
                    <td className="bg-blue-50/30 px-2.5 py-1.5 text-right font-bold text-blue-700 dark:bg-blue-950/10 dark:text-blue-300">{transfer.quantity}</td>
                    <td className="beside:hidden max-w-[14rem] px-2.5 py-1.5 text-gray-500"><div className="detail-scroll-text" title={transfer.note || undefined}>{historyField(transfer.note)}</div></td>
                    <td className="beside:hidden max-w-[10rem] px-2.5 py-1.5 text-gray-500"><div className="detail-scroll-text" title={transfer.user_name || undefined}>{historyActor(transfer.user_name)}</div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {transfersError && !transfers.length ? null : <div className="border-t border-gray-100 px-4 py-2 text-xs text-gray-400 dark:border-gray-700">
            {transferTotalCount > visibleTransfers.length
              ? `${visibleTransfers.length} / ${transferTotalCount} ${tr('transfers', 'transfers')}`
              : tr('transfers_count', '{n} transfers').replace('{n}', String(visibleTransfers.length))}
          </div>}
        </div>
        <div className="mt-3 flex justify-center">
          {pager}
        </div>
        </>
      ) : null}

      {modal === 'form' && selected ? (
        <Modal
          title={`${tr('edit_branch', 'Edit Branch')}: ${selected.name}`}
          onClose={() => setModal(null)}
          onMinimize={canMinimizeBranchForm ? preserveBranchForm : undefined}
          headerExtra={canMinimizeBranchForm ? <MinimizeButton tr={(key, fallback) => tr(key, fallback)} onMinimize={preserveBranchForm} /> : null}
          unsavedChanges={{ workKey: branchFormWorkKey(selected?.id) }}
        >
          <BranchForm branch={selected} draftAuthority={branchAuthority ?? undefined} onSave={handleSaveBranch} onClose={() => setModal(null)} />
        </Modal>
      ) : null}

      {exportOpen && exportOpen.tab === tab && canExportBranch && exportOpen.actorId === String(user?.id ?? '') && exportOpen.canViewCosts === canViewCosts ? (
        <Suspense fallback={null}>
          <ExportStepsDialog
            title={t('export_options_title') || 'Export options'}
            fileBaseName={exportOpen.tab === 'transfers' ? 'branch-transfers' : 'branch-stock'}
            sources={[{
              id: 'all',
              label: tr('export_all_matching', 'All matching'),
              detail: exportOpen.tab === 'transfers' ? transferFilterText() : branches.map((branch) => branch.name || `Branch ${branch.id}`).join(' · '),
              fileRange: exportOpen.tab === 'transfers' ? branchDateRange : undefined,
              load: exportOpen.tab === 'transfers' ? readTransferExport(exportOpen) : readStockExport(exportOpen),
            }]}
            columns={exportKeys(exportOpen.tab, exportOpen.canViewCosts).map((key) => {
              const [name, fallback, currency] = BRANCH_EXPORT_NAMES[key]
              return { key, label: currency ? `${tr(name, fallback)} (${currency})` : tr(name, fallback) }
            })}
            rememberKey={exportOpen.tab === 'transfers' ? 'branch-transfers' : 'branches'}
            canExport={() => exportStillAllowed(exportOpen)}
            t={t}
            notify={notify}
            onClose={() => setExportOpen(null)}
          />
        </Suspense>
      ) : null}
      {modal === 'transfer' ? (
        <Suspense fallback={null}>
          <LazyTransferModal
            key={`transfer-${user?.id}`}
            branches={transferBranchOptions}
            onClose={() => setModal(null)}
            onDone={() => {
              setModal(null)
              load()
              setBranchStocks({})
              setStatsRefresh((value) => value + 1)
              actionHistory.refreshServerItems()
            }}
            user={user || undefined}
            notify={notify}
          />
        </Suspense>
      ) : null}
      {transferDetail ? (
        <Modal title={`${tr('transfer_history', 'Transfer History')} · ${formatTransferReference(transferDetail.id)}`} onClose={() => setTransferDetail(null)} beside unsavedChanges="read-only">
          <div className="space-y-3 text-sm">
            <dl className="beside-rows divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-slate-700 dark:border-slate-700">
              {([
                [tr('product_name', 'Product'), productLink(transferDetail.product_name, () => setTransferDetail(null))],
                [tr('route', 'Route'), `${historyField(transferDetail.from_name)} → ${historyField(transferDetail.to_name)}`],
                [tr('quantity', 'Quantity'), String(transferDetail.quantity ?? '—')],
                [tr('date', 'Date'), formatTransferDate(transferDetail.created_at)],
                [tr('user', 'User'), historyActor(transferDetail.user_name)],
                [tr('transfer_note', 'Note'), historyField(transferDetail.note)],
              ] as Array<[string, ReactNode]>).map(([label, value]) => (
                <div key={label} className="flex items-start justify-between gap-3 px-3 py-2">
                  <dt className="text-xs text-slate-500 dark:text-slate-400">{label}</dt>
                  <dd className="text-right font-medium text-slate-900 dark:text-white">{value}</dd>
                </div>
              ))}
            </dl>
            <p className="text-xs text-slate-500 dark:text-slate-400"><Sentences text={tr('transfer_immutable_hint', 'Posted transfers stay unchanged for stock and audit accuracy. Use a new transfer to correct the movement.')} /></p>
            {canTransferStock ? <div className="flex justify-end" title={transferBlocked ? transferBlockedReason : undefined}><button type="button" className="btn-primary px-3 py-1.5 text-sm disabled:cursor-not-allowed disabled:opacity-50" disabled={transferBlocked} onClick={() => { setTransferDetail(null); setModal('transfer') }}><ArrowRightLeft className="mr-1 inline h-4 w-4" />{tr('new_transfer', 'New transfer')}</button></div> : null}
          </div>
        </Modal>
      ) : null}
      {receiveTarget ? (
        <Suspense fallback={null}>
          <LazyFastStockInModal
            branchOptions={receiveBranchSelectOptions}
            defaultBranchId={receiveTarget.branchId}
            initialMode="add"
            initialProduct={receiveTarget.product}
            initialLines={receiveTarget.lines}
            tr={(key: string, fallbackEn = key) => tr(key, fallbackEn)}
            notify={notify}
            onClose={() => {
              if (receiveTarget.legacyDraftKey) clearWorkDraft(receiveTarget.legacyDraftKey)
              setReceiveTarget(null)
            }}
            onDone={() => {
              // The session's Branch can be changed from the card's: refresh both when shown.
              const sessionBranch = stockSessionSavedScope()?.branchId
              void refreshBranchStock(receiveTarget.branchId)
              if (sessionBranch && sessionBranch !== String(receiveTarget.branchId) && branchStocks[sessionBranch]) void refreshBranchStock(sessionBranch)
            }}
            onMinimize={(label: string) => {
              minimizeWork({
                key: 'fast-stockin',
                kind: 'fast_stockin',
                ...FAST_STOCK_IN_RESTORE_HOST,
                label,
                draftKey: scopedWorkDraftKey('fast_stockin'),
                requiredPermission: { permissionKey: 'inventory', actionKey: 'adjust' },
              })
            }}
          />
        </Suspense>
      ) : null}

      {statDetail ? (
        <Modal title={statDetail.title} onClose={() => setStatDetail(null)} beside unsavedChanges="read-only">
          <div className="space-y-3">
            <div className="rounded-xl bg-slate-50 px-4 py-3 dark:bg-slate-800/70">
              <div className="text-xs font-semibold uppercase text-slate-400">{statDetail.title}</div>
              <div className="mt-1 text-2xl font-bold text-slate-900 dark:text-white">{statDetail.value}</div>
            </div>
            <p className="text-sm leading-6 text-slate-600 dark:text-slate-300"><Sentences text={statDetail.detail} /></p>
          </div>
        </Modal>
      ) : null}
    </div>
  )
}
