import Sentences from '../shared/Sentences.tsx'
import { todayStr } from '../../utils/dateHelpers.ts'
import { loadErrorClass } from '../../api/readBudgetShed.ts'
// Main Inventory page sub-components imported from sibling files.

import { Suspense, useState, useEffect, useCallback, useMemo, useRef } from 'react'
import type { ReactNode } from 'react'
import ClipboardList from 'lucide-react/dist/esm/icons/clipboard-list.js'
import Boxes from 'lucide-react/dist/esm/icons/boxes.js'
import Download from 'lucide-react/dist/esm/icons/download.js'
import Upload from 'lucide-react/dist/esm/icons/upload.js'
import Settings2 from 'lucide-react/dist/esm/icons/settings-2.js'
import ListChecks from 'lucide-react/dist/esm/icons/list-checks.js'
import Tags from 'lucide-react/dist/esm/icons/tags.js'
import { isBrokenLocalizedString, useApp, useSync } from '../../AppContext'
import { canViewAcquisitionCosts } from '../../utils/acquisitionCostAccess.ts'
import { canChangeProductSupplier } from '../../utils/productSupplierAccess.ts'
import { formatSupplierCostTotal } from '../../utils/costDisplay.ts'
import { fmtTime } from '../../utils/formatters'
import { matchesSearchTermGroups } from '../../utils/searchMatch.ts'
import { productSearchRequest, rankedSearchOverride, useProductSearchIndex } from '../../api/productSearchIndex.ts'
import { useDebouncedValue } from '../../utils/useDebouncedValue.ts'
import { productSearchDelay } from '../../utils/productSearchDelay.ts'
import LazyPortalMenu from '../shared/LazyPortalMenu'
import type { PortalMenuItem } from '../shared/PortalMenu'
import FilterMenu from '../shared/FilterMenu'
import SearchInput from '../shared/SearchInput'
import ScanSearchButton from '../shared/ScanSearchButton'
import { useScannerWedge, type ScanOrigin } from '../shared/useScannerWedge.ts'
import { toggleMultiValue, isMultiActive, matchesMulti, parseMultiValues } from '../../utils/multiSelect'
import ActionHistoryBar from '../shared/ActionHistoryBar'
import PaginationControls, { clampPage, DEFAULT_PAGE_SIZE } from '../shared/PaginationControls'
import SectionSwitcher from '../shared/SectionSwitcher'
import LoadingWatchdog from '../shared/LoadingWatchdog'
import { TOOLBAR_BUTTON_WIDTH, manageToolbarButtonClassName } from '../shared/toolbarButtonStyles'
import { columnsFromRows } from '../../utils/exportOptions.ts'
import { exportIsCut, type ExportRequest } from '../../utils/exportSteps.ts'
import ConfirmDialog from '../shared/ConfirmDialog'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import { lazyRetry } from '../../utils/lazyImport.ts'
const ProductDetailModal = lazyRetry(() => import('./ProductDetailModal'), 'inventory-product-detail-modal') as any
const InventoryImportModal = lazyRetry(() => import('./InventoryImportModal'), 'inventory-import') as any
const InventoryMovementsSurface = lazyRetry(() => import('./InventoryMovementsSurface'), 'inventory-movements-surface') as any
const InventoryProductsSurface = lazyRetry(() => import('./InventoryProductsSurface'), 'inventory-products-surface') as any
const InventoryRfidSurface = lazyRetry(() => import('./InventoryRfidSurface'), 'inventory-rfid-surface') as any
const InventoryStockModals = lazyRetry(() => import('./InventoryStockModals'), 'inventory-stock-modals') as any
const FastStockInModal = lazyRetry(() => import('./FastStockInModal'), 'inventory-fast-stock-in-modal') as any
// Fast Stock-in can still launch here, but its minimized chip resumes through
// the canonical Products -> Stock Changes host. This retained Inventory body
// accepts only its own transfer restore, never the Products stock-in event.
import { FAST_STOCK_IN_RESTORE_HOST, minimizeWork, transferDraftKey, readTransferDraft, writeTransferDraft, discardTransferDraft, completeTransferDraft, parkTransferDraft, RESTORE_WORK_EVENT, peekPendingRestore, reparkDeniedRestore, type MinimizedWorkEntry } from '../../utils/minimizedWork.ts'
import { scopedWorkDraftKey } from '../../utils/workDrafts.ts'
import { registerDirtyWork } from '../../utils/dirtyWork.ts'
const ExportOptionsDialog = lazyRetry(() => import('../shared/ExportOptionsDialog'), 'inventory-export-options') as any
const ExportStepsDialog = lazyRetry(() => import('../shared/ExportStepsDialog.tsx'), 'inventory-export-steps')
const ManageBatchesModal = lazyRetry(() => import('./ManageBatchesModal'), 'inventory-manage-batches-modal') as any
const OldLossesModal = lazyRetry(() => import('./OldLossesModal'), 'inventory-old-losses')
const StockReasonsManagerModal = lazyRetry(() => import('../shared/StockReasonsManagerModal'), 'inventory-stock-reasons-manager')
const MovementDetailFloat = lazyRetry(() => import('./MovementDetailFloat'), 'inventory-movement-detail-float') as any
const ProductHistoryPreviewModal = lazyRetry(() => import('./ProductHistoryPreviewModal'), 'inventory-product-history-preview-modal') as any
const ExportRangeDialog = lazyRetry(() => import('../shared/ExportRangeDialog'), 'inventory-export-range-dialog') as any

import { buildMovementGroups, getMovementGroupPage, movementColorClass, movementColorClassForRecord, movementGroupHaystack, translateMovementType } from './movementGroups'
import { buildStockHealthSegments } from './stockHealthSummary'
import { buildInventoryProductsSearchParams, buildInventorySalesFiguresScope } from './inventoryProductsQuery.ts'
import { inventoryChooserColumns, inventoryColumnsFor, inventoryColumnsSurfaceKey, nextSalesFiguresState, salesFiguresWanted, visibleInventoryColumns } from './config/inventoryTableColumns.ts'
import ColumnChooser from '../shared/ColumnChooser.tsx'
import { useColumnPreferences } from '../shared/useColumnPreferences.ts'
import StatsStrip, { type StatCardDef } from '../shared/StatsStrip.tsx'
import StatsRangeRow from '../shared/StatsRangeRow.tsx'
import ChipRail, { RailChip } from '../shared/kit/ChipRail.tsx'
import { useTodayRange } from '../shared/useTodayRange.ts'
import { type DateTimeRange } from '../shared/DateTimeRangePicker'
import { continuousRangeParams } from '../../utils/continuousRangeParams.ts'
import type { ExportRange } from '../shared/ExportRangeDialog.tsx'
import { getSalesStatsStrip } from '../../api/salesTransport.ts'
import { getReturnsReport } from '../../api/returnsReadTransport.ts'
import { normalizeDashboardGrossMetrics } from '../../api/dashboardTransport.ts'

// Default quantity the Adjust-stock "Add" form starts with -- see
// InventoryStockModals.tsx's quick-pick chips (1 / this value / 5 / 10 /
// 20, deduplicated). A plain constant for now rather than a per-business
// setting; if a settings-driven default is wanted later, this is the one
// place to read it from.
// All received-date defaults use the fixed Cambodia business calendar day.
function todayIsoDate(): string {
  return todayStr()
}
import { useIsPageActive } from '../shared/pageActivity'
import { useActionHistory } from '../../utils/actionHistory.ts'
import { effectivePermissions } from '../../utils/permissions.ts'
import { buildTimeActionSections, toggleIdSet } from '../../utils/groupedRecords.ts'
import { pruneSelectionToVisibleIds } from '../../utils/rowSelection.ts'
import { beginSingleAction, finishSingleAction } from '../../utils/actionGuards.ts'
import { isApiVersionMismatchError } from '../../api/http.ts'
import { localizeBranchRuleError } from '../../api/branchRuleErrors.ts'
import { branchCanBeTransferSource, branchCanTransferBetween } from '../../utils/branchRoles.ts'
import { hasTransferPair } from '../../utils/branchCollapse.ts'
import type { QueryParams } from '../../api/query.ts'
import type { PendingInventoryTransfer } from '../../api/inventoryWriteTransport.ts'
import { inventoryTransferEditForm, isRefusedTransferRun, localizeTransferError, localizeTransferRefusal } from '../../api/transferRunRefusal.ts'
import {
  beginTrackedRequest,
  getFirstLoaderError,
  invalidateTrackedRequest,
  isTrackedRequestCurrent,
  settleLoaderMap,
  withLoaderTimeout,
} from '../../utils/loaders.ts'

type LegacyInventoryRecord = Record<string, any>
type InventoryId = number | string
type Translator = (key: string) => string | undefined
type MoneyFormatter = (value: number) => string

type InventoryProduct = LegacyInventoryRecord & {
  id?: InventoryId
  name?: string
  unit?: string
  parent_id?: InventoryId | null
  is_group?: boolean
  branch_stock?: LegacyInventoryRecord[]
}

type InventoryBranch = LegacyInventoryRecord & {
  id?: InventoryId
  name?: string
  // Explicit operational role (NULL before the identity backfill: the name decides).
  role?: string | null
  is_default?: boolean
}

type InventoryMovement = LegacyInventoryRecord & {
  id?: InventoryId
  movement_type?: string
  quantity?: number
}

type MovementMeta = {
  total: number
  page: number
  pageSize: number
  totalPages: number
}

type InventoryUserOption = {
  id: InventoryId
  name?: string
  username?: string
}

type InventoryStats = LegacyInventoryRecord | null

type InventoryFormValue = string | number

type TransferForm = {
  from_branch_id: InventoryId | ''
  to_branch_id: InventoryId | ''
  quantity: InventoryFormValue
  reason: string
  // The received date to move from and its quantity when read (mirrors
  // InventoryStockModals.tsx's TransferForm).
  batch_id?: InventoryId | ''
  batch_quantity?: number | ''
}

type InventoryAppContext = {
  // Per-action gate (utils/permissionActions.ts) -- the same table the admin
  // permission editor renders, so a control's visibility here always matches
  // what an admin was shown when granting the tier.
  can: (permissionKey: string, actionKey: string) => boolean
  t: Translator
  user?: LegacyInventoryRecord | null
  notify: (message: string, type?: string) => void
  fmtUSD: MoneyFormatter
  fmtKHR: MoneyFormatter
  usdSymbol: string
  exchangeRate?: number
  navigateTo?: (pageId: string) => void
}

type InventorySyncContext = {
  syncChannel?: LegacyInventoryRecord | null
}

type InventoryApi = Record<string, any>
type BranchTransportModule = typeof import('../../api/branchTransport.ts')
type DashboardTransportModule = typeof import('../../api/dashboardTransport.ts')
type InventoryTransportModule = typeof import('../../api/inventoryTransport.ts')
type ProductReadTransportModule = typeof import('../../api/productReadTransport.ts')
type ReturnsReadTransportModule = typeof import('../../api/returnsReadTransport.ts')
type RfidTransportModule = typeof import('../../api/rfidTransport.ts')
type UserReadTransportModule = typeof import('../../api/userReadTransport.ts')
type InventoryWriteTransportModule = typeof import('../../api/inventoryWriteTransport.ts')
type InventoryExportModule = typeof import('./inventoryExport.ts')

type LoadOptions = {
  force?: boolean
}

let branchTransportPromise: Promise<BranchTransportModule> | null = null
let dashboardTransportPromise: Promise<DashboardTransportModule> | null = null
let inventoryTransportPromise: Promise<InventoryTransportModule> | null = null
let productReadTransportPromise: Promise<ProductReadTransportModule> | null = null
let returnsReadTransportPromise: Promise<ReturnsReadTransportModule> | null = null
let rfidTransportPromise: Promise<RfidTransportModule> | null = null
let userReadTransportPromise: Promise<UserReadTransportModule> | null = null
let inventoryWriteTransportPromise: Promise<InventoryWriteTransportModule> | null = null
let inventoryExportModulePromise: Promise<InventoryExportModule> | null = null

function loadBranchTransport(): Promise<BranchTransportModule> {
  if (!branchTransportPromise) branchTransportPromise = import('../../api/branchTransport.ts')
  return branchTransportPromise
}

function loadDashboardTransport(): Promise<DashboardTransportModule> {
  if (!dashboardTransportPromise) dashboardTransportPromise = import('../../api/dashboardTransport.ts')
  return dashboardTransportPromise
}

function loadInventoryTransport(): Promise<InventoryTransportModule> {
  if (!inventoryTransportPromise) inventoryTransportPromise = import('../../api/inventoryTransport.ts')
  return inventoryTransportPromise
}

function loadInventoryWriteTransport(): Promise<InventoryWriteTransportModule> {
  if (!inventoryWriteTransportPromise) inventoryWriteTransportPromise = import('../../api/inventoryWriteTransport.ts')
  return inventoryWriteTransportPromise
}

function loadProductReadTransport(): Promise<ProductReadTransportModule> {
  if (!productReadTransportPromise) productReadTransportPromise = import('../../api/productReadTransport.ts')
  return productReadTransportPromise
}

function loadReturnsReadTransport(): Promise<ReturnsReadTransportModule> {
  if (!returnsReadTransportPromise) returnsReadTransportPromise = import('../../api/returnsReadTransport.ts')
  return returnsReadTransportPromise
}

function loadRfidTransport(): Promise<RfidTransportModule> {
  if (!rfidTransportPromise) rfidTransportPromise = import('../../api/rfidTransport.ts')
  return rfidTransportPromise
}

function loadUserReadTransport(): Promise<UserReadTransportModule> {
  if (!userReadTransportPromise) userReadTransportPromise = import('../../api/userReadTransport.ts')
  return userReadTransportPromise
}

function loadInventoryExportModule(): Promise<InventoryExportModule> {
  if (!inventoryExportModulePromise) inventoryExportModulePromise = import('./inventoryExport.ts')
  return inventoryExportModulePromise
}

function getInventoryApi(): InventoryApi {
  return {
    getBranches: async () => (await loadBranchTransport()).getBranches(),
    getDashboard: async () => (await loadDashboardTransport()).getDashboard(),
    getInventoryBootstrap: async (params: QueryParams = {}) => (await loadInventoryTransport()).getInventoryBootstrap(params),
    getInventoryMovements: async (params: QueryParams = {}) => (await loadInventoryTransport()).getInventoryMovements(params),
    getInventoryMovementExportList: async (params: Record<string, string | number | undefined>, options: Pick<ExportRequest, 'signal' | 'onProgress'>) => (await loadInventoryTransport()).getInventoryMovementExportList(params, options),
    getInventoryMovementBalance: async (id: string | number) => (await loadInventoryTransport()).getInventoryMovementBalance(id),
    getInventoryStats: async (params: QueryParams = {}) => (await loadInventoryTransport()).getInventoryStats(params),
    getProductsByIds: async (ids: unknown[] = [], params: QueryParams = {}) => (await loadProductReadTransport()).getProductsByIds(ids, params),
    getReturns: async (params: QueryParams = {}) => (await loadReturnsReadTransport()).getReturns(params),
    getRfidStatus: async (params: QueryParams = {}) => (await loadRfidTransport()).getRfidStatus(params),
    getUsers: async () => (await loadUserReadTransport()).getUsers(),
    searchInventoryProducts: async (params: QueryParams = {}) => (await loadInventoryTransport()).searchInventoryProducts(params),
    adjustStock: async (payload: Record<string, unknown> = {}) => (await loadInventoryWriteTransport()).adjustStock(payload),
    moveStockRow: async (payload: Record<string, unknown> = {}) => (await loadInventoryWriteTransport()).moveStockRow(payload),
    transferInventoryStock: async (payload: Record<string, unknown> = {}) => (await loadInventoryWriteTransport()).transferInventoryStock(payload),
  }
}

const INVENTORY_USER_OPTIONS_TIMEOUT_MS = 8000
const INVENTORY_BRANCHES_TIMEOUT_MS = 8000
const INVENTORY_STATS_TIMEOUT_MS = 12000
const INVENTORY_MOVEMENTS_TIMEOUT_MS = 15000
const INVENTORY_PRODUCTS_TIMEOUT_MS = 15000
const INVENTORY_RFID_TIMEOUT_MS = 8000
const INVENTORY_PRODUCT_DETAIL_TIMEOUT_MS = 10000

function countActiveFlags(flags: unknown[] = []): number {
  let count = 0
  for (const flag of flags) {
    if (flag) count += 1
  }
  return count
}

const RFID_INVENTORY_WORKFLOWS = [
  { id: 'receiving', labelKey: 'rfid_workflow_receiving', descriptionKey: 'rfid_workflow_receiving_desc', label: 'Receiving', description: 'Pair EPC tags to new stock, supplier received-date records, cartons, or individual products before adding inventory.' },
  { id: 'stock-count', labelKey: 'rfid_workflow_stock_count', descriptionKey: 'rfid_workflow_stock_count_desc', label: 'Stock count', description: 'Walk shelves with a reader, compare reads against on-hand stock, then approve counted differences.' },
  { id: 'transfer', labelKey: 'rfid_workflow_branch_transfer', descriptionKey: 'rfid_workflow_branch_transfer_desc', label: 'Branch transfer', description: 'Scan tags out of one branch and into another so transfer movements keep item identity.' },
  { id: 'pos-verify', labelKey: 'rfid_workflow_pos_verify', descriptionKey: 'rfid_workflow_pos_verify_desc', label: 'POS verify', description: 'Use doorway or counter reads to confirm sold items before bagging and reduce missed scans.' },
  { id: 'returns', labelKey: 'rfid_workflow_returns', descriptionKey: 'rfid_workflow_returns_desc', label: 'Returns', description: 'Validate returned tags against the original sale before restock, write-off, or supplier return.' },
]

const RFID_READER_REQUIREMENTS = [
  { id: 'gateway', key: 'rfid_requirement_gateway', text: 'RFID reader gateway must post reads with EPC / TID, antenna, branch, RSSI, and timestamp.' },
  { id: 'mapping', key: 'rfid_requirement_mapping', text: 'Each tag must be mapped to a product, variant, received-date record, carton, or serial-level unit before stock can change.' },
  { id: 'fallback', key: 'rfid_requirement_barcode_fallback', text: 'Barcode fallback remains available for products that are not tagged or when the reader is offline.' },
]

const INVENTORY_SECTION_OPTIONS = [
  { value: 'all', labelKey: 'all', label: 'All', hintKey: 'inventory_section_all_hint', hint: 'Show inventory statistics, products, movements, and RFID tools together.' },
  { value: 'stats', labelKey: 'stats', label: 'Stats', hintKey: 'inventory_section_stats_hint', hint: 'Show only the inventory summary cards.' },
  { value: 'products', labelKey: 'products', label: 'Products', hintKey: 'inventory_section_products_hint', hint: 'Show product stock, values, and item-level controls.' },
  { value: 'movements', labelKey: 'movements', label: 'Movements', hintKey: 'inventory_section_movements_hint', hint: 'Show stock movement history and grouped movement filters.' },
  { value: 'rfid', labelKey: 'rfid', label: 'RFID', hintKey: 'inventory_section_rfid_hint', hint: 'Show branch-locked RFID tagging, stock count, search, exception, and session tools.' },
]

const RFID_SECTION_OPTIONS = [
  { value: 'overview', labelKey: 'rfid_section_overview', hintKey: 'rfid_section_overview_hint', label: 'Overview', hint: 'Show RFID status, branch lock state, reader readiness, and the pilot checklist.' },
  { value: 'tagging', labelKey: 'rfid_section_tagging', hintKey: 'rfid_section_tagging_hint', label: 'Tagging', hint: 'Link EPC/TID tags to products without changing the master stock ledger.' },
  { value: 'stock-count', labelKey: 'rfid_section_stock_count', hintKey: 'rfid_section_stock_count_hint', label: 'Stock Count', hint: 'Run a branch-locked scan session and compare RFID presence against barcode stock.' },
  { value: 'search', labelKey: 'rfid_section_search', hintKey: 'rfid_section_search_hint', label: 'Search', hint: 'Find a product or tag with the handheld reader and browser scan box.' },
  { value: 'exceptions', labelKey: 'rfid_section_exceptions', hintKey: 'rfid_section_exceptions_hint', label: 'Exceptions', hint: 'Review wrong-branch, unknown, missing, and extra tag detections before applying.' },
  { value: 'sessions', labelKey: 'rfid_section_sessions', hintKey: 'rfid_section_sessions_hint', label: 'Sessions', hint: 'Audit RFID scan sessions and manually apply approved results.' },
]

// E1 (Part 413): Inventory renders as sections of the Branches hub now --
// BranchesHubPage owns the chip row and passes the slice to show via
// hostSection; internal section changes (a product's "view history" jump,
// the Dashboard focus handoff) report back through onHostSectionChange so
// the hub's chips stay truthful. Standalone rendering (no props) keeps
// working exactly as before -- the internal SectionSwitcher only hides
// when a host is driving.
export type InventoryHostSection = 'all' | 'stats' | 'products' | 'movements' | 'rfid'

export default function Inventory({ hostSection, onHostSectionChange, embedded = false, dateRange, onDateRangeChange }: {
  hostSection?: InventoryHostSection
  onHostSectionChange?: (section: InventoryHostSection) => void
  // `embedded`: render inline (no own `page-scroll` root) so a host can flow
  // this section directly above/below another in ONE shared scroll -- used by
  // the Branches hub's merged "Stats & Branches" view so the stats cards sit
  // right on top of the branch list with no capped-pane gap between them.
  embedded?: boolean
  /** Controlled by BranchesHubPage in the merged Stats & Branches view so
   * this strip and the branch transfer history share one page date scope. */
  dateRange?: DateTimeRange
  onDateRangeChange?: (range: DateTimeRange) => void
} = {}) {
  const { can, t, user, notify, fmtUSD, fmtKHR, exchangeRate, navigateTo } = useApp() as InventoryAppContext
  const { askToConfirm, confirmDialog } = useConfirmDialog()
  const canViewCosts = canViewAcquisitionCosts(user)
  // Every stock-moving action here mutates live batch/stock state that could
  // go stale between a Review Required user's request and an admin's
  // approval, so routes/inventory.ts blocks them outright for that tier
  // rather than queueing them (POST /adjust, /transfer, /move-row and the
  // dated-stock-count routes all 403) -- see utils/permissionActions.ts.
  // Editing the saved reasons list is the one Inventory write that DOES
  // queue, so it is deliberately not gated here.
  const canAdjustStock = can('inventory', 'adjust')
  const canTransferStock = can('inventory', 'transfer')
  const { syncChannel } = useSync() as InventorySyncContext
  // E1: the standalone 'inventory' page id retired -- this component only
  // renders inside the Branches hub, so activity is "am I on the branches
  // page" (the same re-key AuditLog/Users/Backup/Returns/Fees got in E3/E4/E2).
  const isActive = useIsPageActive('branches')
  const isKhmer = /[\u1780-\u17FF]/.test(t('cancel') || '')
  const safeT = useCallback((key: string, fallback: string) => {
    const value = typeof t === 'function' ? t(key) : null
    return value && value !== key && !isBrokenLocalizedString(value) ? value : fallback
  }, [t])
  const tr = useCallback((key: string, fallbackEn = '', fallbackKm = fallbackEn) => {
    const value = typeof t === 'function' ? t(key) : null
    if (value && value !== key && !isBrokenLocalizedString(value)) return value
    if (isKhmer && !isBrokenLocalizedString(fallbackKm)) return fallbackKm
    return fallbackEn
  }, [isKhmer, t])
  const [stockStats,    setStockStats]    = useState<InventoryStats>(null)
  const [stockStatsLoaded, setStockStatsLoaded] = useState(false)
  const [stockStatsScope, setStockStatsScope] = useState('')
  const [statsRefreshError, setStatsRefreshError] = useState('')
  const [movements,     setMovements]     = useState<InventoryMovement[]>([])
  const [movementsLoaded, setMovementsLoaded] = useState(false)
  const [movementMeta,  setMovementMeta]  = useState<MovementMeta>({ total: 0, page: 1, pageSize: 50, totalPages: 1 })
  const [branches,      setBranches]      = useState<InventoryBranch[]>([])
  // Range-scoped money figures for the foldable stats strip (shared
  // StatsStrip, app-wide pattern; default TODAY). These replace the old
  // all-time client-side sums (getReturns({scope:'all'}) walked EVERY
  // return row into the browser just to add them up): the sales kernel
  // (/api/sales/stats-strip) and /api/returns/report answer the same
  // questions server-side for exactly the picked range, agreeing with the
  // Dashboard and Reports for the same dates.
  type InventoryStripKernel = { totals?: Record<string, number> }
  type InventoryStripReturns = { totals?: { count?: number; refund_usd?: number; compensation_usd?: number | null; loss_usd?: number | null; loss_khr?: number | null; loss_usd_unknown_count?: number; loss_khr_unknown_count?: number }; by_type?: Array<{ return_type?: string; count?: number }> }
  const [localStripRange, setLocalStripRange] = useTodayRange()
  const stripRange = dateRange ?? localStripRange
  const handleStripRangeChange = onDateRangeChange ?? setLocalStripRange
  const [stripKernel, setStripKernel] = useState<InventoryStripKernel | null>(null)
  const [stripCustomerReturns, setStripCustomerReturns] = useState<InventoryStripReturns | null>(null)
  const [stripSupplierReturns, setStripSupplierReturns] = useState<InventoryStripReturns | null>(null)
  const [stripLoading, setStripLoading] = useState(false)
  const stripRequestRef = useRef(0)
  const loadStatsStrip = useCallback(async (): Promise<void> => {
    if (!isActive) return
    const requestId = ++stripRequestRef.current
    if (!stripRange.startDate || !stripRange.endDate) {
      setStripKernel(null)
      setStripCustomerReturns(null)
      setStripSupplierReturns(null)
      setStripLoading(false)
      return
    }
    setStripLoading(true)
    try {
      const dates = { ...continuousRangeParams(stripRange), startDate: stripRange.startDate, endDate: stripRange.endDate }
      const [kernel, customer, supplier] = await Promise.all([
        getSalesStatsStrip(dates).catch(() => null),
        getReturnsReport({ ...dates, scope: 'customer' }).catch(() => null),
        getReturnsReport({ ...dates, scope: 'supplier' }).catch(() => null),
      ])
      if (stripRequestRef.current !== requestId) return
      setStripKernel((kernel || null) as InventoryStripKernel | null)
      setStripCustomerReturns((customer || null) as InventoryStripReturns | null)
      setStripSupplierReturns((supplier || null) as InventoryStripReturns | null)
    } catch {
      if (stripRequestRef.current !== requestId) return
      setStripKernel(null)
      setStripCustomerReturns(null)
      setStripSupplierReturns(null)
      notify(tr('failed_to_load_data', 'Not loaded'), 'error')
    } finally {
      if (stripRequestRef.current === requestId) setStripLoading(false)
    }
  }, [isActive, notify, stripRange.endDate, stripRange.startDate, stripRange.endTime, stripRange.startTime, tr])
  // The two effects that actually run loadStatsStrip live further down, right
  // after showInventoryStats is known -- see the note there.
  const [branchFilter,  setBranchFilter]  = useState('all')
  // Products has its own request lifecycle. It must remain usable even when
  // the independently ranged statistics loaders fail or finish out of order.
  const [productsItems, setProductsItems] = useState<InventoryProduct[]>([])
  const [productsPage, setProductsPage] = useState(1)
  const [productsPageSize, setProductsPageSize] = useState(DEFAULT_PAGE_SIZE)
  const [productsTotal, setProductsTotal] = useState(0)
  const [productsTotalPages, setProductsTotalPages] = useState(1)
  const [productsLoading, setProductsLoading] = useState(false)
  const [productsError, setProductsError] = useState<string | null>(null)
  const [productsResultScope, setProductsResultScope] = useState('')
  const productsRequestRef = useRef(0)
  const [manageBatchesModal, setManageBatchesModal] = useState<InventoryProduct | null>(null)
  const [transferModal, setTransferModal] = useState<InventoryProduct | null>(null)
  const [transferForm,  setTransferForm]  = useState<TransferForm>({ from_branch_id: '', to_branch_id: '', quantity: 1, reason: '' })
  const [search,        setSearch]        = useState('')
  // AND/OR toggle restored (Aug 20 2026) -- no longer a standalone button
  // next to the search box (still gone, per the Aug 19 2026 UI request),
  // but reachable again from inside the Filter menu, via
  // buildSearchModeFilterSection (components/shared/SearchModeFilterOptions.tsx),
  // same as Products.tsx/POS.tsx. AND stays the default.
  const [searchMode, setSearchMode] = useState<'AND' | 'OR'>('AND')
  // Debounced (matches Products.tsx/POS.tsx's 180ms) rather than a plain
  // alias of `search` -- this used to fire a full bootstrap/products/stats/
  // movements re-fetch on every keystroke (no debounce at all on this page),
  // which is what actually caused the long-standing "search results render
  // incrementally / one at a time" report: the visible list was being
  // replaced mid-typing, once per character, not once the person paused.
  // `search` itself stays undebounced for the input's own `value` so typing
  // still feels instant; only the value driving network effects/pagination
  // resets below waits out the pause.
  const debouncedSearch = useDebouncedValue(search, productSearchDelay(search, 180))
  const deferredSearch = String(debouncedSearch || '').trim()
  // G37: product search (products tab + stats) matches on this device with
  // the shared search core and sends ranked ids; movements keep their own
  // server text search.
  const searchIndexGeneration = useProductSearchIndex(isActive)
  const productSearchParamsKey = useMemo(
    () => JSON.stringify(productSearchRequest(deferredSearch, { mode: searchMode }).params),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [deferredSearch, searchMode, searchIndexGeneration],
  )
  const [rfidStatus, setRfidStatus] = useState<LegacyInventoryRecord | null>(null)
  const [tab,           setTab]           = useState<string>(hostSection && !['stats', 'all'].includes(hostSection) ? hostSection : 'products')
  const [inventorySection, setInventorySection] = useState<string>(hostSection || 'products')
  // E1: the hub's chip is authoritative -- when it changes, re-slice. Runs
  // only on hostSection changes, so internal jumps (view-history, focus
  // handoff) still work between chip clicks; they report back through
  // onHostSectionChange instead of being overridden here.
  useEffect(() => {
    if (!hostSection) return
    setInventorySection(hostSection)
    if (hostSection === 'all') setTab('products')
    else if (hostSection !== 'stats') setTab(hostSection)
  }, [hostSection])
  // Declared here rather than beside the other show* flags further down
  // because the stats-strip loaders below need it: the strip's three
  // range-scoped requests (sales kernel + both returns reports) must not fire
  // for a section that never draws the strip. That became reachable when the
  // Products section gained its own range row (N10) -- before that, this
  // component only ever had a range when the strip was on screen.
  const showInventoryStats = inventorySection === 'all' || inventorySection === 'stats'
  useEffect(() => { if (showInventoryStats) void loadStatsStrip() }, [loadStatsStrip, showInventoryStats])
  useEffect(() => {
    if (!isActive || !syncChannel?.channel || !showInventoryStats) return
    if (['sales', 'returns', 'inventory'].includes(syncChannel.channel)) void loadStatsStrip()
  }, [isActive, loadStatsStrip, showInventoryStats, syncChannel?.channel, syncChannel?.ts])
  const [rfidSection, setRfidSection] = useState('all')
  const [movFilter,     setMovFilter]     = useState('all')
  const [movementUserFilter, setMovementUserFilter] = useState('all')
  const [userOptions, setUserOptions] = useState<InventoryUserOption[]>([])
  // Initialize to the Cambodia business day; an explicit Clear stays all-time.
  const [movementStartDate, setMovementStartDate] = useState(todayIsoDate)
  const [movementEndDate, setMovementEndDate] = useState(todayIsoDate)
  const [movementStartTime, setMovementStartTime] = useState('00:00')
  const [movementEndTime, setMovementEndTime] = useState('23:59')
  // The Start → End range picker is the ONE date control on Movements now
  // (user, Aug 31: "remove [All time]; the date is default, and start date
  // and end date for customizing which is for many sections and pages
  // already") -- the old "Custom range" toggle + year/month period filter
  // (with its "All time" option) are gone with their state.
  //
  // Checkboxes on movement rows only render in an explicit Select mode
  // (user, Aug 31: "the check box can be removed... show only in select
  // mode") -- same principle as the products surface's selectionModeActive.
  const [movementSelectMode, setMovementSelectMode] = useState(false)
  const [movementGroupMode, setMovementGroupMode] = useState('time')
  const [movementSortDirection, setMovementSortDirection] = useState('desc')
  const [selectedMovementIds, setSelectedMovementIds] = useState<Set<string>>(() => new Set())
  const [detailProduct, setDetailProduct] = useState<InventoryProduct | null>(null)
  const [historyPreview, setHistoryPreview] = useState<{
    product: InventoryProduct
    movements: Array<Record<string, any>> | null
    loading: boolean
    error: string | null
  } | null>(null)
  const [expandedMovementGroups, setExpandedMovementGroups] = useState<Set<string>>(() => new Set())
  const [expandedMovementPages, setExpandedMovementPages] = useState<Record<string, number>>({})
  const [collapsedMovementSections, setCollapsedMovementSections] = useState<Set<string>>(() => new Set())
  const [loading,       setLoading]       = useState(true)
  const [loadError,     setLoadError]     = useState<string | null>(null)
  const [transferSaving, setTransferSaving] = useState(false)
  // Set by a refused Transfer; another product starts clean.
  const [transferRefused, setTransferRefused] = useState(false)
  useEffect(() => { setTransferRefused(false) }, [transferModal?.id])
  const [pendingTransfer, setPendingTransfer] = useState<PendingInventoryTransfer | null>(null)
  const [transferRetryError, setTransferRetryError] = useState('')
  const [transferRetryReady, setTransferRetryReady] = useState(false)
  // Discarding a saved transfer always goes through the shared review dialog.
  const [discardingInventoryTransfer, setDiscardingInventoryTransfer] = useState(false)
  const [showImport, setShowImport] = useState(false)
  // F2 (Part 419): the fast per-shipment stock-in flow -- see
  // FastStockInModal.tsx; writes ride the same receive kernel as every
  // other add-stock surface.
  const [showFastStockIn, setShowFastStockIn] = useState(false)
  // A row's Adjust pre-picks its product; the Manage menu opens the session blank.
  const [fastStockInProduct, setFastStockInProduct] = useState<InventoryProduct | null>(null)
  const openFastStockIn = useCallback((product: InventoryProduct | null) => {
    setFastStockInProduct(product)
    setShowFastStockIn(true)
  }, [])
  // Manage > Reasons opens the one stock reasons manager (spec 9).
  const [reasonsManagerOpen, setReasonsManagerOpen] = useState(false)
  const [oldLossesOpen, setOldLossesOpen] = useState(false)
  const canEditStockReasons = can('inventory', 'edit_reasons')
  const [historyReady, setHistoryReady] = useState(false)
  const movementSelectAllRef = useRef<HTMLInputElement | null>(null)
  const loadRequestRef = useRef(0)
  const loadedOnceRef = useRef(false)
  const loadWatchdogRef = useRef<number | null>(null)
  const inventoryMetadataCancelRef = useRef<(() => void) | null>(null)
  const loadPromiseRef = useRef<Promise<void> | null>(null)
  const pendingLoadRef = useRef<{ silent: boolean; options?: LoadOptions } | null>(null)
  const latestLoadRef = useRef<((silent?: boolean, options?: LoadOptions) => Promise<void>) | null>(null)
  const inventoryUsersLoadedRef = useRef(false)
  const inventoryUsersPromiseRef = useRef<Promise<InventoryUserOption[]> | null>(null)
  const transferStockInFlightRef = useRef(false)
  const actionHistory = useActionHistory({ limit: 10, notify, scope: 'inventory', enabled: historyReady, user })
  const transferAuthorityRef = useRef({ actorId: String(user?.id ?? ''), allowed: canTransferStock })
  transferAuthorityRef.current = { actorId: String(user?.id ?? ''), allowed: canTransferStock }
  const transferHistoryRef = useRef(actionHistory)
  transferHistoryRef.current = actionHistory
  const transferDraft = transferDraftKey('inventory_transfer')
  const [transferRestoredDirty, setTransferRestoredDirty] = useState(false)
  const transferDraftOwnerRef = useRef({ key: transferDraft, actorId: String(user?.id ?? '') })
  const transferDraftSnapshotRef = useRef<{ key: string; actorId: string; product: InventoryProduct; form: TransferForm } | null>(null)
  const transferDraftGuardRef = useRef({ busy: transferSaving, pending: !!pendingTransfer })
  transferDraftGuardRef.current = { busy: transferSaving, pending: !!pendingTransfer }
  useEffect(() => {
    if (!transferModal || transferDraftOwnerRef.current.actorId !== String(user?.id ?? '')) return
    const snapshot = { ...transferDraftOwnerRef.current, product: transferModal, form: transferForm }
    transferDraftSnapshotRef.current = snapshot
    writeTransferDraft('inventory_transfer', snapshot.actorId, snapshot.key, { product: snapshot.product, form: snapshot.form })
  }, [transferModal, transferForm, user?.id])
  const parkCurrentTransfer = useCallback(() => {
    const snapshot = transferDraftSnapshotRef.current
    if (!snapshot) return false
    if (!writeTransferDraft('inventory_transfer', snapshot.actorId, snapshot.key, { product: snapshot.product, form: snapshot.form })) return false
    parkTransferDraft('inventory_transfer', snapshot.actorId, snapshot.key, `${tr('transfer', 'Transfer')} — ${snapshot.product.name || ''}`)
    return true
  }, [tr])
  useEffect(() => {
    window.addEventListener('pagehide', parkCurrentTransfer)
    return () => { window.removeEventListener('pagehide', parkCurrentTransfer); parkCurrentTransfer() }
  }, [parkCurrentTransfer])
  const restoreInventoryTransfer = useCallback(async (entry?: MinimizedWorkEntry) => {
    const actorId = String(user?.id ?? '')
    const key = transferDraftKey('inventory_transfer')
    if (entry && (entry.draftKey !== key || String(entry.payload?.actorId) !== actorId)) return
    if (!canTransferStock) { if (entry) reparkDeniedRestore(entry); return }
    const draft = readTransferDraft<{ product: InventoryProduct; form: TransferForm }>('inventory_transfer', actorId)
    if (!draft?.product?.id) return
    try {
      const result = await getInventoryApi().getProductsByIds([draft.product.id], { include: 'branch_stock' })
      if (transferAuthorityRef.current.actorId !== actorId || !transferAuthorityRef.current.allowed) {
        if (entry) reparkDeniedRestore(entry)
        return
      }
      const product = result?.items?.find((row: InventoryProduct) => String(row.id) === String(draft.product.id))
      if (!product) throw new Error(tr('product_not_found', 'Product not found'))
      transferDraftOwnerRef.current = { key, actorId }
      setTransferRestoredDirty(true)
      setTransferForm(draft.form)
      setTransferModal(product)
    } catch (error) { notify(error instanceof Error ? error.message : tr('failed_to_load_data', 'Not loaded'), 'error') }
  }, [canTransferStock, user?.id, notify, tr])
  useEffect(() => {
    const pending = peekPendingRestore('inventory_transfer')
    if (pending) void restoreInventoryTransfer(pending)
    const listener = (event: Event) => {
      const detail = (event as CustomEvent).detail
      if (detail?.kind === 'inventory_transfer' && detail.entry) void restoreInventoryTransfer(detail.entry)
    }
    window.addEventListener(RESTORE_WORK_EVENT, listener)
    return () => window.removeEventListener(RESTORE_WORK_EVENT, listener)
  }, [restoreInventoryTransfer])
  useEffect(() => {
    if (!isActive || !canTransferStock) { parkCurrentTransfer(); setTransferModal(null) }
  }, [isActive, canTransferStock, parkCurrentTransfer])
  const closeTransferDraft = () => {
    if (transferStockInFlightRef.current || transferSaving) return
    if (!pendingTransfer) {
      discardTransferDraft('inventory_transfer', user?.id, transferDraftOwnerRef.current.key)
      transferDraftSnapshotRef.current = null
    } else parkCurrentTransfer()
    setTransferModal(null)
  }
  const minimizeTransferDraft = () => {
    if (transferStockInFlightRef.current || transferSaving || !canTransferStock) return
    if (!parkCurrentTransfer()) { notify(tr('save_failed', 'Save failed'), 'error'); return }
    setTransferModal(null)
  }
  useEffect(() => {
    if (!transferModal) return
    const key = transferDraftOwnerRef.current.key
    const actorId = transferDraftOwnerRef.current.actorId
    return registerDirtyWork({
      key, pageId: 'branches', label: tr('transfer', 'Transfer'),
      isDirty: () => transferDraftGuardRef.current.busy || (!transferDraftGuardRef.current.pending && !!transferDraftSnapshotRef.current),
      discard: () => {
        if (transferDraftGuardRef.current.busy || transferDraftGuardRef.current.pending) return
        if (discardTransferDraft('inventory_transfer', actorId, key)) transferDraftSnapshotRef.current = null
      },
    })
  }, [transferModal?.id, user?.id, tr])
  useEffect(() => {
    let current = true
    setTransferRetryReady(false)
    setPendingTransfer(null)
    setTransferModal(null)
    setTransferRetryError('')
    void loadInventoryWriteTransport().then((api) => {
      const saved = api.loadInventoryTransfer(user?.id)
      if (current) { setPendingTransfer(saved); setTransferRetryReady(true) }
    }).catch((error: unknown) => {
      if (current) setTransferRetryError(error instanceof Error ? error.message : 'Transfer retry unavailable')
    })
    return () => { current = false }
  }, [user?.id])
  // DAY sections always (user, Aug 31: "the date can be moved as group
  // wrap... show only time for rows") -- the date lives once on each day's
  // divider header, so rows need only their clock time.
  const movementTimeMode = 'day'
  const isAdmin = useMemo(() => effectivePermissions(user).isAdmin, [user])
  const branchesById = useMemo(() => new Map(
    (Array.isArray(branches) ? branches : []).map((branch) => [String(branch?.id), branch]),
  ), [branches])
  // `branches` holds the active branches only; derived from data, never a flag.
  const transferPairAvailable = useMemo(() => hasTransferPair(branches), [branches])
  const defaultBranch = useMemo(() => (
    branches.find((branch) => branch.is_default) || branches[0] || null
  ), [branches])
  const defaultTransferDestinationBySourceId = useMemo(() => {
    const eligibleBranches = (Array.isArray(branches) ? branches : [])
      .filter((branch) => branchCanBeTransferSource(branch))
    return new Map(eligibleBranches.map((sourceBranch) => {
      const destination = eligibleBranches.find((candidate) => (
        branchCanTransferBetween(sourceBranch, candidate)
      ))
      return [String(sourceBranch?.id || ''), String(destination?.id || '')]
    }))
  }, [branches])
  const getBranchLabel = useCallback((branchId: InventoryId | null | undefined, fallback = '') => (
    branchesById.get(String(branchId))?.name || fallback || String(branchId || '')
  ), [branchesById])

  const rfidGatewayStatus = useMemo(() => {
    const branchName = branchFilter === 'all'
      ? (t('all_branches') || 'All branches')
      : getBranchLabel(branchFilter, `Branch ${branchFilter}`)
    return {
      connected: false,
      label: tr('rfid_not_connected', 'Not connected'),
      branchName,
      readerCount: Number(rfidStatus?.readerCount || 0),
      activeSession: rfidStatus?.activeSession?.id ? `${tr('rfid_session', 'Session')} #${rfidStatus.activeSession.id}` : tr('rfid_no_active_session', 'No active RFID session'),
      queuedReads: 0,
      unknownTags: Number(rfidStatus?.exceptionCount || 0),
      lastHeartbeat: rfidStatus?.tagCount ? `${rfidStatus.tagCount} ${tr('rfid_tags_linked', 'tags linked')}` : tr('rfid_no_reader_heartbeat', 'No reader heartbeat yet'),
    }
  }, [branchFilter, getBranchLabel, rfidStatus, t, tr])

  const rfidSectionOptions = useMemo(() => (
    RFID_SECTION_OPTIONS.map((option) => ({
      ...option,
      label: tr(option.labelKey, option.label),
      hint: tr(option.hintKey, option.hint),
    }))
  ), [tr])
  const inventorySectionOptions = useMemo(() => (
    INVENTORY_SECTION_OPTIONS.map((option) => ({
      value: option.value,
      label: tr(option.labelKey, option.label),
      hint: tr(option.hintKey, option.hint),
    }))
  ), [tr])

  const needsStatsData = inventorySection === 'all' || inventorySection === 'stats' || inventorySection === 'products'
  const needsProductsData = inventorySection === 'products' || (inventorySection === 'all' && tab === 'products')
  // Stock state (the summary cards: products, in/low/out of stock, stock
  // value) is a "right now" fact and stays deliberately date-free -- so does
  // its scope key, and /api/inventory/stats takes no date params at all.
  const inventoryStatsScope = JSON.stringify([branchFilter, deferredSearch, searchMode, productSearchParamsKey])
  // Sales figures (owner, 3 Dec 2026): the list asks for them only while a column that shows one is on.
  // Once a page was read with them it keeps them until the page's own scope changes, so switching the
  // last such column off costs no re-read and never swaps the rows under the table.
  const inventoryColumnDefs = useMemo(() => inventoryColumnsFor({ canViewCosts }), [canViewCosts])
  const columnPrefs = useColumnPreferences(inventoryColumnsSurfaceKey(user?.id), inventoryColumnDefs)
  const inventoryColumns = useMemo(() => visibleInventoryColumns(inventoryColumnDefs, columnPrefs.isVisible), [inventoryColumnDefs, columnPrefs.isVisible])
  const salesFiguresShown = salesFiguresWanted(inventoryColumns)
  const salesFiguresRef = useRef({ base: '', on: false })
  const salesFiguresBase = JSON.stringify([inventoryStatsScope, productsPage, productsPageSize, stripRange.startDate, stripRange.endDate, stripRange.startTime, stripRange.endTime])
  salesFiguresRef.current = nextSalesFiguresState(salesFiguresRef.current, salesFiguresBase, salesFiguresShown)
  const salesFigures = salesFiguresRef.current.on
  // The date window only scopes the sales figures, so without them a window change is not a new read.
  const salesRange = salesFigures ? stripRange : ({ startDate: '', endDate: '', startTime: '', endTime: '' } as typeof stripRange)
  // The details window of a row read without figures asks for that one product under the window the list would send with them.
  const detailSalesScope = useMemo(() => {
    try { return buildInventorySalesFiguresScope(branchFilter, stripRange) } catch { return null }
  }, [branchFilter, stripRange.startDate, stripRange.endDate, stripRange.startTime, stripRange.endTime])
  const inventoryChooser = useMemo(() => inventoryChooserColumns(inventoryColumnDefs, (key) => t(key)), [inventoryColumnDefs, t])
  // The products page DOES carry the range: its Net sold / Revenue / COGS /
  // Profit columns are scoped by it server-side, so two different windows are
  // two different results and must not share one cached page (N10).
  const productsScope = JSON.stringify([inventoryStatsScope, productsPage, productsPageSize, salesFigures, salesRange.startDate, salesRange.endDate, salesRange.startTime, salesRange.endTime])
  const needsMovementData = inventorySection === 'movements' || (inventorySection === 'all' && tab === 'movements')
  const needsRfidData = inventorySection === 'rfid' || (inventorySection === 'all' && tab === 'rfid')

  const loadProducts = useCallback(async (): Promise<void> => {
    if (!isActive || !needsProductsData) return
    const requestId = beginTrackedRequest(productsRequestRef)
    setProductsLoading(true)
    setProductsError(null)
    try {
      const response = await withLoaderTimeout(
        () => getInventoryApi().searchInventoryProducts({
          ...buildInventoryProductsSearchParams({
            branchFilter,
            query: deferredSearch,
            searchMode,
            page: productsPage,
            pageSize: productsPageSize,
            range: salesRange,
            salesFigures,
          }),
          ...rankedSearchOverride(productSearchParamsKey),
        }),
        'Inventory products',
        INVENTORY_PRODUCTS_TIMEOUT_MS,
      )
      if (!isTrackedRequestCurrent(productsRequestRef, requestId)) return
      const total = Math.max(0, Number(response?.total) || 0)
      const pageSize = Math.max(1, Number(response?.pageSize) || productsPageSize)
      const responsePage = Math.max(1, Number(response?.page) || productsPage)
      const totalPages = Math.max(1, Number(response?.totalPages) || Math.ceil(total / pageSize) || 1)
      const nextPage = clampPage(responsePage, total, pageSize)
      if (nextPage !== responsePage) {
        setProductsPage(nextPage)
        return
      }
      setProductsItems(Array.isArray(response?.items) ? response.items : [])
      setProductsResultScope(productsScope)
      setProductsTotal(total)
      setProductsTotalPages(totalPages)
    } catch (error) {
      if (!isTrackedRequestCurrent(productsRequestRef, requestId)) return
      setProductsError(error instanceof Error ? error.message : tr('inventory_products_load_failed', 'Products could not be loaded.'))
      setProductsResultScope(productsScope)
      setProductsItems([])
    } finally {
      if (isTrackedRequestCurrent(productsRequestRef, requestId)) setProductsLoading(false)
    }
  }, [branchFilter, deferredSearch, isActive, needsProductsData, productSearchParamsKey, productsPage, productsPageSize, productsScope, salesFigures, salesRange.endDate, salesRange.startDate, salesRange.endTime, salesRange.startTime, searchMode, tr])

  useEffect(() => {
    setProductsPage(1)
  }, [branchFilter, deferredSearch, searchMode, salesRange.endDate, salesRange.startDate, salesRange.endTime, salesRange.startTime])

  useEffect(() => {
    if (!isActive || !needsProductsData) {
      invalidateTrackedRequest(productsRequestRef)
      setProductsLoading(false)
      return
    }
    void loadProducts()
  }, [isActive, loadProducts, needsProductsData])

  const ensureInventoryUsersLoaded = useCallback(async () => {
    if (!isAdmin) return []
    if (inventoryUsersLoadedRef.current) return userOptions
    if (inventoryUsersPromiseRef.current) return inventoryUsersPromiseRef.current
    const promise = withLoaderTimeout(() => getInventoryApi().getUsers(), 'Inventory user filters', INVENTORY_USER_OPTIONS_TIMEOUT_MS)
      .then((rows) => {
        const nextRows = Array.isArray(rows) ? rows : []
        setUserOptions(nextRows)
        inventoryUsersLoadedRef.current = true
        return nextRows
      })
      .catch(() => {
        inventoryUsersLoadedRef.current = false
        return userOptions
      })
      .finally(() => {
        inventoryUsersPromiseRef.current = null
      })
    inventoryUsersPromiseRef.current = promise
    return promise
  }, [isAdmin, userOptions])

  const load = useCallback(async (silent = false, options: LoadOptions = {}) => {
    const force = !!options?.force
    if (loadPromiseRef.current && !force) {
      const currentPending = pendingLoadRef.current || { silent: true }
      currentPending.silent = currentPending.silent && silent
      pendingLoadRef.current = currentPending
      return loadPromiseRef.current
    }
    const requestId = beginTrackedRequest(loadRequestRef)
    const promise = (async () => {
      if (!silent) {
        setLoadError(null)
        setLoading(true)
        if (loadWatchdogRef.current !== null) window.clearTimeout(loadWatchdogRef.current)
        if (!loadedOnceRef.current) {
          loadWatchdogRef.current = window.setTimeout(() => {
            if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
            setLoadError(tr('inventory_load_slow', 'Inventory is taking longer than expected. Tap Refresh or revisit in a moment.'))
          }, 15000)
        }
      }
      const branchOpts = {
        ...(branchFilter !== 'all' ? { branchId: parseInt(branchFilter, 10) } : {}),
        ...(isAdmin && movementUserFilter !== 'all' && parseMultiValues(movementUserFilter).length === 1
          ? { userId: parseMultiValues(movementUserFilter)[0] }
          : {}),
      }
      const statsQuery = {
        branchId: branchOpts.branchId,
        query: deferredSearch,
        searchMode,
        ...rankedSearchOverride(productSearchParamsKey),
      }
      try {
        const primaryLoaders = {
          branches: () => withLoaderTimeout(
            () => getInventoryApi().getBranches(),
            'Inventory branches',
            INVENTORY_BRANCHES_TIMEOUT_MS,
          ),
          ...(needsStatsData ? {
            stats: () => withLoaderTimeout(
              () => getInventoryApi().getInventoryStats(statsQuery),
              'Inventory stats',
              INVENTORY_STATS_TIMEOUT_MS,
            ),
          } : {}),
          ...(needsMovementData ? {
            movements: () => withLoaderTimeout(
              () => getInventoryApi().getInventoryMovements({
                ...branchOpts,
                search: deferredSearch || undefined,
                searchMode,
                ...continuousRangeParams({ startDate: movementStartDate, endDate: movementEndDate, startTime: movementStartTime, endTime: movementEndTime }),
                page: movementMeta.page,
                pageSize: movementMeta.pageSize,
              }),
              'Inventory movements',
              INVENTORY_MOVEMENTS_TIMEOUT_MS,
            ),
          } : {}),
          ...(needsRfidData ? {
            rfid: () => withLoaderTimeout(
              () => (getInventoryApi().getRfidStatus ? getInventoryApi().getRfidStatus(branchOpts).catch(() => null) : Promise.resolve(null)),
              'Inventory RFID status',
              INVENTORY_RFID_TIMEOUT_MS,
            ),
          } : {}),
        }
        const result = await settleLoaderMap(primaryLoaders) as LegacyInventoryRecord
        const statsResult = result.values.stats
        const movs = result.values.movements
        const rfid = result.values.rfid
        const brs = result.values.branches

        if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
        const versionMismatchError = Object.values(result.errors || {}).find(isApiVersionMismatchError) as Error | undefined
        if (versionMismatchError) {
          setLoadError(versionMismatchError.message)
          throw versionMismatchError
        }
        if (needsStatsData && statsResult?.item) {
          setStockStats(statsResult.item)
          setStockStatsScope(inventoryStatsScope)
          setStockStatsLoaded(true)
          setStatsRefreshError('')
        } else if (needsStatsData && (needsProductsData || loadedOnceRef.current)) {
          setStockStatsScope(inventoryStatsScope)
          if (needsProductsData) {
            setStockStats(null)
            setStockStatsLoaded(false)
          }
          setStatsRefreshError(needsProductsData ? tr('inventory_products_load_failed', 'Products could not be loaded.') : tr('inventory_stats_refresh_failed', 'Inventory stats could not refresh. Showing the last confirmed values.'))
        }
        if (needsMovementData && Array.isArray(movs)) {
          setMovements(movs || [])
          setMovementsLoaded(true)
          setMovementMeta((current) => ({
            ...current,
            total: movs.length,
            totalPages: 1,
          }))
        } else if (needsMovementData && movs && typeof movs === 'object') {
          const total = Number(movs.total || 0)
          const pageSize = Number(movs.pageSize || movementMeta.pageSize) || movementMeta.pageSize
          const responsePage = Number(movs.page || movementMeta.page) || 1
          const totalPages = Number(movs.totalPages || 1) || 1
          const clampedPage = clampPage(responsePage, total, pageSize)
          if (clampedPage !== responsePage) {
            setMovementMeta({
              total,
              page: clampedPage,
              pageSize,
              totalPages,
            })
          } else {
            setMovements(Array.isArray(movs.items) ? movs.items : [])
            setMovementsLoaded(true)
            setMovementMeta({
              total,
              page: responsePage,
              pageSize,
              totalPages,
            })
          }
        }
        if (needsRfidData && rfid?.item) setRfidStatus(rfid.item)
        if (Array.isArray(brs)) setBranches(brs.filter((branch) => branch.is_active))
        if (!result.hasAnySuccess) {
          throw new Error(getFirstLoaderError(result.errors, 'Failed to load inventory'))
        }
        loadedOnceRef.current = true
        setLoadError(null)

        // (The old needsStatsData secondary fetch -- getReturns({scope:'all'})
        // summed client-side plus the dashboard summary for tax/delivery --
        // is gone: the range-driven stats strip reads those figures
        // server-side via /api/sales/stats-strip and /api/returns/report.)
      } catch (e: unknown) {
        if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
        const message = e instanceof Error ? e.message : 'Failed to load inventory'
        console.warn('[Inventory] load failed:', message)
        if (!silent && !loadedOnceRef.current) {
          setLoadError(message)
        } else if (!silent) {
          setLoadError(tr('inventory_refresh_failed', 'Inventory could not refresh right now. Showing the latest loaded data.'))
        }
      } finally {
        if (loadWatchdogRef.current !== null) window.clearTimeout(loadWatchdogRef.current)
        if (!silent && isTrackedRequestCurrent(loadRequestRef, requestId)) setLoading(false)
      }
    })()
    const wrappedPromise = promise.finally(() => {
      if (loadPromiseRef.current === wrappedPromise) loadPromiseRef.current = null
      const pending = pendingLoadRef.current
      if (pending) {
        pendingLoadRef.current = null
        queueMicrotask(() => {
          const nextLoad = latestLoadRef.current || load
          nextLoad(Boolean(pending?.silent), { force: true }).catch(() => {})
        })
      }
    })
    loadPromiseRef.current = wrappedPromise
    return wrappedPromise
  }, [
    branchFilter,
    deferredSearch,
    isAdmin,
    movementUserFilter,
    movementStartDate,
    movementEndDate,
    movementStartTime,
    movementEndTime,
    movementMeta.page,
    movementMeta.pageSize,
    needsMovementData,
    needsRfidData,
    needsStatsData,
    needsProductsData,
    inventoryStatsScope,
    searchMode,
    tr,
  ])
  useEffect(() => {
    latestLoadRef.current = load
  }, [load])

  useEffect(() => {
      if (!isActive) {
        setHistoryReady(false)
        if (loadWatchdogRef.current !== null) window.clearTimeout(loadWatchdogRef.current)
        if (inventoryMetadataCancelRef.current) {
          inventoryMetadataCancelRef.current()
          inventoryMetadataCancelRef.current = null
        }
        invalidateTrackedRequest(loadRequestRef)
        loadPromiseRef.current = null
      pendingLoadRef.current = null
      setLoading(false)
      return
    }
    load(loadedOnceRef.current)
  }, [isActive, load])
  useEffect(() => {
    if (!isActive) {
      setHistoryReady(false)
      return undefined
    }
    if (!loadedOnceRef.current || loading) return undefined
    setHistoryReady(true)
    return undefined
  }, [isActive, loading])
  useEffect(() => {
    if (!isActive || !syncChannel?.channel) return
    const ch = syncChannel.channel
    if (['inventory', 'products', 'sales', 'returns', 'suppliers', 'users'].includes(ch)) load(true)
  }, [isActive, load, syncChannel?.channel, syncChannel?.ts])

  useEffect(() => {
    const showingMovements = inventorySection === 'movements' || (inventorySection === 'all' && tab === 'movements')
    if (!isActive || !isAdmin || !showingMovements) return
    void ensureInventoryUsersLoaded()
  }, [ensureInventoryUsersLoaded, inventorySection, isActive, isAdmin, tab])
  useEffect(() => () => {
    if (loadWatchdogRef.current !== null) window.clearTimeout(loadWatchdogRef.current)
    if (inventoryMetadataCancelRef.current) {
      inventoryMetadataCancelRef.current()
      inventoryMetadataCancelRef.current = null
    }
    invalidateTrackedRequest(loadRequestRef)
    loadPromiseRef.current = null
  }, [])

  const getStockQty = useCallback((product?: InventoryProduct | null): number => {
    if (!product) return 0
    if (branchFilter !== 'all') return product.display_quantity ?? product.stock_quantity ?? 0
    return product.stock_quantity ?? 0
  }, [branchFilter])
  const branchSelectOptions = useMemo(() => branches.map((branch) => ({
    value: String(branch.id),
    label: branch.name || String(branch.id),
  })), [branches])
  // The transfer selects carry no caption, so their empty option names them.
  const sourceBranchLabel = tr('source_branch', 'Source branch')
  const destinationBranchLabel = tr('destination_branch', 'Destination branch')
  const transferSourceBranchOptions = useMemo(() => [
    { value: '', label: sourceBranchLabel },
    ...branches.map((branch) => {
      const branchQty = Number((transferModal?.branch_stock || []).find((item) => String(item.branch_id) === String(branch.id))?.quantity || 0)
      return {
        value: String(branch.id),
        label: `${branch.name || branch.id} (${branchQty})`,
        disabled: !branchCanBeTransferSource(branch),
      }
    }),
  ], [branches, sourceBranchLabel, transferModal])
  const transferDestinationBranchOptions = useMemo(() => {
    const selectedSource = branchesById.get(String(transferForm.from_branch_id))
    return [
      { value: '', label: destinationBranchLabel },
      ...branches.map((branch) => ({
        value: String(branch.id),
        label: branch.name || String(branch.id),
        disabled: !branchCanTransferBetween(selectedSource, branch),
      })),
    ]
  }, [branches, branchesById, destinationBranchLabel, transferForm.from_branch_id])
  const handleTransferSourceChange = useCallback((sourceBranchId: string) => {
    setTransferForm((current) => ({
      ...current,
      from_branch_id: sourceBranchId,
      to_branch_id: defaultTransferDestinationBySourceId.get(String(sourceBranchId)) || '',
      // A received date belongs to the source it was picked under.
      batch_id: '',
      batch_quantity: '',
    }))
  }, [defaultTransferDestinationBySourceId])
  // A fresh search is exactly the "search again" moment
  // pinnedEditedInventoryRef's own comment refers to -- once the person is
  // intentionally re-querying, a just-adjusted/transferred row that no
  // longer matches should behave like any other non-matching row again.
  // Same pattern as Products.tsx's handleSearchInputChange.
  const handleSearchChange = useCallback((value: string) => {
    setSearch(value)
  }, [])
  // The scanner gun fills the search the camera and the keyboard fill, through
  // the same handler.
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  useScannerWedge({
    enabled: isActive,
    searchRef: searchInputRef,
    onScan: (code: string, origin: ScanOrigin) => {
      handleSearchChange(code)
      if (origin === 'field') notify(t('scan_moved_to_search') || 'Barcode moved to search', 'info')
    },
  })

  // The row and detail Adjust open the Stock Session with that product picked.
  const openAdjust = (p: InventoryProduct) => openFastStockIn(p)

  const openManageBatches = (p: InventoryProduct) => {
    setManageBatchesModal(p)
  }

  const openTransfer = (p: InventoryProduct) => {
    if (!canTransferStock || !transferRetryReady || pendingTransfer || transferStockInFlightRef.current) return
    if (readTransferDraft('inventory_transfer', user?.id)) { void restoreInventoryTransfer(); return }
    transferDraftOwnerRef.current = { key: transferDraftKey('inventory_transfer'), actorId: String(user?.id ?? '') }
    setTransferRestoredDirty(false)
    const branchStock = Array.isArray(p?.branch_stock) ? p.branch_stock : []
    const firstStockBranch = branchStock.find((item: LegacyInventoryRecord) => Number(item?.quantity || 0) > 0)?.branch_id
    const requestedSourceId = branchFilter !== 'all'
      ? String(branchFilter)
      : String(firstStockBranch || defaultBranch?.id || '')
    const requestedSource = branchesById.get(requestedSourceId)
    const firstCanonicalStockBranchId = branchStock.find((item: LegacyInventoryRecord) => {
      const branch = branchesById.get(String(item?.branch_id))
      return Number(item?.quantity || 0) > 0 && branchCanBeTransferSource(branch)
    })?.branch_id
    const fallbackCanonicalBranch = branches.find((branch) => branchCanBeTransferSource(branch))
    const defaultSourceId = branchCanBeTransferSource(requestedSource)
      ? requestedSourceId
      : String(firstCanonicalStockBranchId || fallbackCanonicalBranch?.id || '')
    const defaultDestinationId = String(
      defaultTransferDestinationBySourceId.get(defaultSourceId) || '',
    )
    setTransferModal(p)
    setTransferForm({
      from_branch_id: defaultSourceId,
      to_branch_id: defaultDestinationId !== defaultSourceId ? defaultDestinationId : '',
      quantity: 1,
      reason: '',
    })
  }

  // Reverse direction of openMovementProductDetail below: jump FROM the
  // product detail modal's "view stock history" row TO the Movements tab,
  // pre-filtered to just this product. Movements filtering already keys off
  // the shared `search` box (movHay includes product_name -- see matchesSearch
  // usage on filteredMovements), so reusing that same state here is enough to
  // scope the tab to this product with no separate filter plumbing needed.
  const openProductHistoryFromDetail = useCallback((product: InventoryProduct) => {
    const name = String(product?.name || '').trim()
    setDetailProduct(null)
    setHistoryPreview(null)
    setInventorySection('movements')
    setTab('movements')
    onHostSectionChange?.('movements')
    if (name) setSearch(name)
  }, [setSearch, onHostSectionChange])

  // Scoped preview of a single product's stock movements, opened from the
  // "View stock history" row in ProductDetailModal. Uses the precise
  // productId-scoped `/api/inventory/movements` query (landed part 39)
  // rather than the fuzzy name-based `search` filter openProductHistoryFromDetail
  // above still uses for the full Movements tab, so it can't under/over-match
  // a renamed or similarly-named product. Stacks on top of the still-open
  // detail modal instead of navigating away from it.
  const fetchProductHistoryPreview = useCallback(async (product: InventoryProduct) => {
    setHistoryPreview({ product, movements: null, loading: true, error: null })
    const productId = Number(product?.id || 0)
    try {
      const result = await withLoaderTimeout(
        () => getInventoryApi().getInventoryMovements({ productId, pageSize: 25 }),
        'Inventory product history preview',
        INVENTORY_PRODUCT_DETAIL_TIMEOUT_MS,
      )
      const items = Array.isArray(result?.items) ? result.items : []
      setHistoryPreview({ product, movements: items, loading: false, error: null })
    } catch (error: unknown) {
      setHistoryPreview({
        product,
        movements: null,
        loading: false,
        error: error instanceof Error ? error.message : tr('history_load_failed', 'History not loaded'),
      })
    }
  }, [tr])

  // U-records: the Movements row whose own record float is open, and the
  // one-statement read of its stock before -> after.
  const [movementDetail, setMovementDetail] = useState<InventoryMovement | null>(null)
  const loadMovementBalance = useCallback((id: string | number) => getInventoryApi().getInventoryMovementBalance(id), [])

  const openMovementProductDetail = useCallback(async (movement: InventoryMovement) => {
    const productId = Number(movement?.product_id || 0)
    if (productId && getInventoryApi().getProductsByIds) {
      try {
        const result = await withLoaderTimeout(
          () => getInventoryApi().getProductsByIds([productId], { include: 'branch_stock,images,batches' }),
          'Inventory product detail',
          INVENTORY_PRODUCT_DETAIL_TIMEOUT_MS,
        )
        // By id, not by position: a response that is not this movement's
        // product must fall through to the movement-derived detail below
        // rather than open a different product's card. (/api/products/search
        // ignored `ids` until this lane fixed it and answered with the
        // catalog's first row by name.)
        const product = Array.isArray(result?.items)
          ? result.items.find((row: { id?: unknown }) => Number(row?.id) === productId) || null
          : null
        if (product) {
          setDetailProduct(product)
          return
        }
      } catch (_) {}
    }
    setDetailProduct({
      // A movement with no product keeps id 0: the card reads lots and sales figures by this id, and the movement's own id names another product.
      id: productId,
      name: movement?.product_name || t('product') || 'Product',
      stock_quantity: Number(movement?.quantity || 0),
      unit: movement?.unit || '',
      purchase_price_usd: Number(movement?.unit_cost_usd || 0),
      purchase_price_khr: Number(movement?.unit_cost_khr || 0),
      branch_stock: movement?.branch_id ? [{
        branch_id: movement.branch_id,
        branch_name: movement.branch_name || '',
        quantity: Number(movement.quantity || 0),
      }] : [],
    })
  }, [t])


  // A transfer failure is translated even when the Worker sent plain English
  // ("Insufficient stock in source branch"); wording only -- whether the saved
  // run may be edited is decided by isRefusedTransferRun, never by this text.
  const transferErrorMessage = (error: unknown) => localizeTransferError(error, (key) => tr(key, '')) || localizeBranchRuleError(
    error instanceof Error ? error.message : tr('stock_transfer_failed', 'Stock transfer failed'), (key) => tr(key, ''),
  ) || tr('stock_transfer_failed', 'Stock transfer failed')

  const completeInventoryTransfer = async (run: PendingInventoryTransfer) => {
    if (transferAuthorityRef.current.actorId !== run.actorId || !transferAuthorityRef.current.allowed) throw new Error(tr('access_denied', 'Access denied'))
    const api = await loadInventoryWriteTransport()
    if (transferAuthorityRef.current.actorId !== run.actorId || !transferAuthorityRef.current.allowed) throw new Error(tr('access_denied', 'Access denied'))
    const actorId = run.actorId
    const completedDraftKey = transferDraftKey('inventory_transfer')
    const checkpoint = (next: PendingInventoryTransfer) => {
      api.saveInventoryTransfer(actorId, next)
      if (transferAuthorityRef.current.actorId === actorId) setPendingTransfer(next)
    }
    const completed = await api.executeInventoryTransfer(run, checkpoint)
    api.saveInventoryTransfer(actorId, null)
    completeTransferDraft(actorId, completedDraftKey)
    if (transferAuthorityRef.current.actorId !== actorId || !transferAuthorityRef.current.allowed) return
    const { context } = completed
    // The Worker created the provenance-backed history in the stock transaction.
    void transferHistoryRef.current.refreshServerItems()
    transferDraftSnapshotRef.current = null
    setPendingTransfer(null)
    setTransferRetryError('')
    setTransferModal(null)
    notify(tr('stock_transferred_details', 'Transferred {quantity} of {product} from {from} to {to}.')
      .replace('{quantity}', String(completed.requests[0].body.quantity))
      .replace('{product}', context.productName)
      .replace('{from}', branchesById.get(String(completed.requests[0].body.fromBranchId))?.name || String(completed.requests[0].body.fromBranchId))
      .replace('{to}', branchesById.get(String(completed.requests[0].body.toBranchId))?.name || String(completed.requests[0].body.toBranchId)))
    // A refresh failure cannot turn a confirmed movement into a retryable write.
    await load(true).catch(() => {})
  }

  const runInventoryTransferIntent = async (
    kind: PendingInventoryTransfer['context']['kind'], body: Record<string, unknown>,
    context: Omit<PendingInventoryTransfer['context'], 'kind' | 'entryId'> & { entryId?: string },
  ) => {
    if (!transferAuthorityRef.current.allowed || !transferAuthorityRef.current.actorId) throw new Error(tr('access_denied', 'Access denied'))
    if (!beginSingleAction(transferStockInFlightRef, { blocked: transferSaving })) throw new Error(tr('loading', 'Loading...'))
    const actorId = transferAuthorityRef.current.actorId
    if (String(body.userId ?? '') !== actorId) {
      finishSingleAction(transferStockInFlightRef)
      throw new Error(tr('access_denied', 'Access denied'))
    }
    setTransferSaving(true)
    let unlocked = false
    try {
      const api = await loadInventoryWriteTransport()
      const saved = api.loadInventoryTransfer(actorId)
      if (saved && (saved.context.kind !== kind || (kind !== 'submit' && saved.context.entryId !== context.entryId))) {
        throw new Error(tr('sale_bulk_pending', 'Resolve the pending operation first.'))
      }
      const run = saved || api.prepareInventoryTransfer(actorId, body, { ...context, kind })
      api.saveInventoryTransfer(actorId, run)
      setPendingTransfer(run)
      if (transferAuthorityRef.current.actorId !== actorId || !transferAuthorityRef.current.allowed) throw new Error(tr('access_denied', 'Access denied'))
      try { await completeInventoryTransfer(run) }
      catch (error) {
        // U-transfer3: the server REFUSED it with an answer that proves
        // nothing moved (recorded on the saved run, never after an unknown
        // result -- R-transfer3), and the open form still holds every value.
        // Clear the saved run here so the form unlocks for the operator to fix
        // the number, instead of locking it behind a Retry that answers the same.
        const refused = api.loadInventoryTransfer(actorId)
        if (refused && isRefusedTransferRun(refused) && refused.requests[0].body.client_request_id === run.requests[0].body.client_request_id) {
          api.saveInventoryTransfer(actorId, null)
          if (transferAuthorityRef.current.actorId === actorId) setPendingTransfer(null)
          unlocked = true
        }
        throw error
      }
    } catch (error) {
      if (transferAuthorityRef.current.actorId === actorId) setTransferRetryError(unlocked ? '' : transferErrorMessage(error))
      throw new Error(transferErrorMessage(error), { cause: error })
    } finally {
      finishSingleAction(transferStockInFlightRef)
      setTransferSaving(false)
    }
  }

  const retryInventoryTransfer = async () => {
    if (!pendingTransfer || !canTransferStock || transferSaving) return
    const run = pendingTransfer
    if (!beginSingleAction(transferStockInFlightRef, { blocked: transferSaving })) return
    setTransferSaving(true)
    try { await completeInventoryTransfer(run) }
    catch (error) { setTransferRetryError(transferErrorMessage(error)) }
    finally { finishSingleAction(transferStockInFlightRef); setTransferSaving(false) }
  }

  // U-transfer3: a saved transfer the server REFUSED (a definitive 4xx that
  // api/transferRunRecovery.ts recorded on the run) answers the same on every
  // Retry, and while it is saved no transfer form can open. Edit reopens the
  // form with the product, branches, quantity, reason and received date it
  // carried and clears the saved run; sending again is a new transfer. A
  // received date the source no longer offers falls back to Automatic in
  // InventoryStockModals' lot load. The run is cleared only after the
  // product's current stock loaded, so a failed reload loses nothing.
  const editInventoryTransfer = async () => {
    const run = pendingTransfer
    if (!run || !isRefusedTransferRun(run) || run.context.kind !== 'submit' || transferSaving || transferStockInFlightRef.current || !canTransferStock) return
    const actorId = run.actorId
    const form = inventoryTransferEditForm(run)
    try {
      const result = await getInventoryApi().getProductsByIds([form.productId], { include: 'branch_stock' })
      if (transferAuthorityRef.current.actorId !== actorId || !transferAuthorityRef.current.allowed) return
      const product = result?.items?.find((row: InventoryProduct) => String(row.id) === form.productId)
      if (!product) throw new Error(tr('product_not_found', 'Product not found'))
      const api = await loadInventoryWriteTransport()
      const saved = api.loadInventoryTransfer(actorId)
      // Only the run that was refused; anything newer is left alone.
      if (!saved || saved.requests[0].body.client_request_id !== run.requests[0].body.client_request_id) return
      api.saveInventoryTransfer(actorId, null)
      setPendingTransfer(null)
      setTransferRetryError('')
      transferDraftOwnerRef.current = { key: transferDraftKey('inventory_transfer'), actorId }
      setTransferRestoredDirty(true)
      setTransferForm({
        from_branch_id: form.from_branch_id,
        to_branch_id: form.to_branch_id,
        quantity: form.quantity,
        reason: form.reason,
        batch_id: form.batch_id,
        batch_quantity: form.batch_quantity,
      })
      setTransferModal(product)
    } catch (error) {
      notify(error instanceof Error ? error.message : tr('failed_to_load_data', 'Not loaded'), 'error')
    }
  }

  // Discard, after the shared review dialog. A refused run moved nothing; any
  // other saved run may already have been applied, and the dialog says so.
  const discardInventoryTransfer = async () => {
    const run = pendingTransfer
    setDiscardingInventoryTransfer(false)
    if (!run || transferSaving || transferStockInFlightRef.current) return
    try {
      const api = await loadInventoryWriteTransport()
      api.saveInventoryTransfer(run.actorId, null)
    } catch (error) {
      notify(error instanceof Error ? error.message : tr('save_failed', 'Save failed'), 'error')
      return
    }
    if (transferAuthorityRef.current.actorId !== run.actorId) return
    setPendingTransfer(null)
    setTransferRetryError('')
  }

  const handleTransferStock = async () => {
    if (transferSaving || !transferModal || pendingTransfer || !transferRetryReady || !canTransferStock) return
    const quantity = Number(transferForm.quantity)
    setTransferRefused(true)
    if (!transferForm.from_branch_id || !transferForm.to_branch_id) {
      notify(tr('select_transfer_branches', 'Choose both source and destination branches.'), 'error')
      return
    }
    if (transferForm.from_branch_id === transferForm.to_branch_id) {
      notify(tr('transfer_branch_must_differ', 'Source and destination branches must be different.'), 'error')
      return
    }
    if (!Number.isFinite(quantity) || quantity <= 0) {
      notify(tr('invalid_quantity', 'Invalid quantity'), 'error')
      return
    }
    if (!String(transferForm.reason || '').trim()) {
      notify(tr('transfer_reason_required', 'A transfer reason is required.'), 'error')
      return
    }
    // The received date is optional, as in the branch TransferModal: a
    // chosen lot (among lots with stock at the source, InventoryStockModals)
    // bounds the move and the Worker refuses 409 if it cannot cover it; no
    // lot sends batchId null and the Worker allocates FIFO across the source
    // lots, bounded by the source branch total (400 when it cannot cover it).
    const transferBatchId = Number(transferForm.batch_id) > 0 ? Number(transferForm.batch_id) : null
    if (transferBatchId && transferForm.batch_quantity !== '' && Number.isFinite(Number(transferForm.batch_quantity)) && quantity > Number(transferForm.batch_quantity)) {
      notify(tr('transfer_only_available', 'Only {n} available').replace('{n}', String(transferForm.batch_quantity)), 'error')
      return
    }
    const sourceStockEntry = (transferModal.branch_stock || []).find((item) => String(item.branch_id) === String(transferForm.from_branch_id))
    const sourceAvailable = sourceStockEntry ? Number(sourceStockEntry.quantity) : NaN
    if (Number.isFinite(sourceAvailable) && quantity > sourceAvailable) {
      notify(tr('transfer_only_available', 'Only {n} available').replace('{n}', String(Math.max(0, sourceAvailable))), 'error')
      return
    }
    const fromBranch = branchesById.get(String(transferForm.from_branch_id))
    const toBranch = branchesById.get(String(transferForm.to_branch_id))
    if (!fromBranch || !toBranch) {
      notify(tr('select_transfer_branches', 'Choose both source and destination branches.'), 'error')
      return
    }
    if (!branchCanTransferBetween(fromBranch, toBranch)) {
      notify(tr('transfer_branches_pair_only', 'Transfers move stock only between a selling branch and a storage branch.'), 'error')
      return
    }
    if (branches.filter((branch) => branchCanBeTransferSource(branch)).length !== 2) {
      notify(tr('transfer_branches_pair_only', 'Transfers move stock only between a selling branch and a storage branch.'), 'error')
      return
    }
    const confirmation = tr(
      'confirm_transfer_stock_details',
      'Transfer {quantity} of {product} from {from} to {to}? This posts a traceable stock movement.',
    )
      .replace('{quantity}', String(quantity))
      .replace('{product}', transferModal.name || '')
      .replace('{from}', fromBranch.name || '')
      .replace('{to}', toBranch.name || '')
    const unitSuffix = transferModal.unit ? ` ${transferModal.unit}` : ''
    if (!(await askToConfirm({
      title: tr('confirm_transfer', 'Confirm Transfer'),
      message: confirmation,
      items: [
        { label: tr('product', 'Product'), value: transferModal.name || '' },
        { label: tr('quantity', 'Quantity'), value: `${quantity}${unitSuffix}` },
        ...(Number.isFinite(sourceAvailable)
          ? [{ label: `${tr('source_branch', 'Source Branch')} · ${fromBranch.name || ''}`, value: `${sourceAvailable}${unitSuffix} → ${Math.max(0, sourceAvailable - quantity)}${unitSuffix}` }]
          : []),
        { label: tr('destination_branch', 'Destination branch'), value: toBranch.name || '' },
      ],
      confirmLabel: tr('transfer', 'Transfer'),
      cancelLabel: tr('cancel', 'Cancel'),
    }))) {
      return
    }

    try {
      const original = {
        productId: transferModal.id,
        fromBranchId: transferForm.from_branch_id,
        toBranchId: transferForm.to_branch_id,
        quantity,
        reason: transferForm.reason,
        batchId: transferBatchId,
        userId: user?.id,
        userName: user?.name || user?.username,
      }
      await runInventoryTransferIntent('submit', original, { original, productName: transferModal.name || '' })
    } catch (error: unknown) {
      notify(error instanceof Error ? error.message : tr('stock_transfer_failed', 'Stock transfer failed'), 'error')
    }
  }

  // Search: comma-separated terms, AND/OR mode matching Products page behaviour
  const searchTerms: string[] = useMemo(() => (
    deferredSearch.trim()
      ? (deferredSearch.includes(',') ? deferredSearch.split(',') : deferredSearch.split(/\s+/))
          .map((s: string) => s.trim().toLowerCase())
          .filter(Boolean)
      : []
  ), [deferredSearch])

  // Routed through matchesSearchTermGroups (searchMatch.ts) for typo/
  // joiner/word-order/diacritic tolerance, same fix as Products.tsx's
  // filterProductsForPage -- this call itself is a no-op today per the
  // comment above productHay (hasServerBackedProductSearch gates it out
  // whenever searchTerms is non-empty), but matches server-side search
  // quality rather than silently regressing to a plain substring check
  // if that gating logic ever changes.
  const matchesSearch = useCallback((hay: string): boolean => (
    matchesSearchTermGroups(hay, searchTerms, searchMode)
  ), [searchMode, searchTerms])

  const movHay = useCallback((m: InventoryMovement): string => (
    `${m.product_name||''} ${m.branch_name||''} ${m.reason||''} ${m.user_name||''} ${m.movement_type||''} ${m.reference_id||''} ${m.lot_code||''} ${m.expiry_date||''} ${m.created_at||''}`.toLowerCase()
  ), [])



  useEffect(() => {
    setMovementMeta((current) => ({ ...current, page: 1 }))
    if (needsMovementData) setMovementsLoaded(false)
  }, [branchFilter, deferredSearch, movementEndDate, movementStartDate, movementEndTime, movementStartTime, movementUserFilter, needsMovementData, searchMode])

  useEffect(() => {
    if (!isActive || !loadedOnceRef.current || !needsMovementData) return
    load(true, { force: true }).catch(() => {})
  }, [
    branchFilter,
    deferredSearch,
    isActive,
    load,
    movementEndDate,
    movementEndTime,
    movementMeta.page,
    movementMeta.pageSize,
    movementStartDate,
    movementStartTime,
    movementUserFilter,
    needsMovementData,
    searchMode,
  ])


  const hasServerBackedMovementSearch = !!searchTerms.length
  const filteredMovements = useMemo(() => movements.filter(m => {
    if (!matchesMulti(movFilter, m.movement_type)) return false
    if (!matchesMulti(movementUserFilter, m.user_id)) return false
    return hasServerBackedMovementSearch ? true : matchesSearch(movHay(m))
  }), [hasServerBackedMovementSearch, matchesSearch, movFilter, movementUserFilter, movHay, movements])

  const groupedMovements = useMemo(() => {
    const groups = buildMovementGroups(filteredMovements)
    return hasServerBackedMovementSearch
      ? groups
      : groups.filter((group) => matchesSearch(movementGroupHaystack(group)))
  }, [filteredMovements, hasServerBackedMovementSearch, matchesSearch])

  const movementSections = useMemo(() => (
    buildTimeActionSections(groupedMovements, {
      getDate: (group) => group?.latest_at || group?.created_at,
      getItemId: (group) => group?.id,
      getActionKey: (group) => group?.movement_type || 'other',
      getActionLabel: (group) => translateMovementType(group?.movement_type, t),
      timeMode: movementTimeMode,
      groupMode: movementGroupMode,
      sortDirection: movementSortDirection,
    })
  ), [groupedMovements, movementGroupMode, movementSortDirection, movementTimeMode, t])

  const visibleMovementGroups = useMemo(
    () => movementSections.flatMap((section) => section.groups.flatMap((group) => group.items)),
    [movementSections],
  )
  const visibleMovementGroupIds = useMemo(
    () => new Set(visibleMovementGroups.map((group) => group.id)),
    [visibleMovementGroups],
  )

  const getMovementRecordCount = useCallback(
    (group: LegacyInventoryRecord) => Math.max(0, Number(group?.recordCount || group?.items?.length || 0)),
    [],
  )

  const getMovementActionGroupRecordCount = useCallback(
    (actionGroup: LegacyInventoryRecord) => (Array.isArray(actionGroup?.items)
      ? actionGroup.items.reduce((sum: number, group: LegacyInventoryRecord) => sum + getMovementRecordCount(group), 0)
      : 0),
    [getMovementRecordCount],
  )

  const getMovementSectionRecordCount = useCallback(
    (section: LegacyInventoryRecord) => (Array.isArray(section?.groups)
      ? section.groups.reduce((sum: number, actionGroup: LegacyInventoryRecord) => sum + getMovementActionGroupRecordCount(actionGroup), 0)
      : 0),
    [getMovementActionGroupRecordCount],
  )

  useEffect(() => {
    setExpandedMovementGroups((current) => pruneSelectionToVisibleIds(current, visibleMovementGroupIds))
  }, [visibleMovementGroupIds])

  useEffect(() => {
    setExpandedMovementPages((current) => Object.fromEntries(
      Object.entries(current).filter(([groupId]) => visibleMovementGroupIds.has(groupId)),
    ))
  }, [visibleMovementGroupIds])

  useEffect(() => {
    setSelectedMovementIds((current) => pruneSelectionToVisibleIds(current, visibleMovementGroupIds))
  }, [visibleMovementGroupIds])

  useEffect(() => {
    if (!movementSelectAllRef.current) return
    movementSelectAllRef.current.indeterminate = selectedMovementIds.size > 0 && selectedMovementIds.size < visibleMovementGroups.length
  }, [selectedMovementIds.size, visibleMovementGroups.length])

  const toggleMovementGroup = useCallback((groupId: string) => {
    setExpandedMovementGroups((current) => {
      const next = new Set(current)
      if (next.has(groupId)) next.delete(groupId)
      else next.add(groupId)
      return next
    })
    setExpandedMovementPages((current) => ({ ...current, [groupId]: current[groupId] || 1 }))
  }, [])

  const setExpandedMovementGroupPage = useCallback((groupId: string, page: number) => {
    setExpandedMovementPages((current) => ({ ...current, [groupId]: Math.max(1, Number(page || 1) || 1) }))
  }, [])

  const toggleMovementSelection = useCallback((groupId: string) => {
    setSelectedMovementIds((current) => toggleIdSet(current, [groupId], !current.has(groupId)))
  }, [])

  const toggleMovementScopeSelection = useCallback((ids: string[], checked: boolean) => {
    setSelectedMovementIds((current) => toggleIdSet(current, ids, checked))
  }, [])

  const toggleAllMovementSelection = useCallback((checked: boolean) => {
    if (!checked) {
      setSelectedMovementIds(new Set())
      return
    }
    setSelectedMovementIds(new Set(visibleMovementGroups.map((group) => group.id)))
  }, [visibleMovementGroups])

  const toggleMovementSectionCollapsed = useCallback((sectionId: string) => {
    setCollapsedMovementSections((current) => {
      const next = new Set(current)
      if (next.has(sectionId)) next.delete(sectionId)
      else next.add(sectionId)
      return next
    })
  }, [])

  useEffect(() => {
    setCollapsedMovementSections((current) => {
      const validIds = new Set(movementSections.map((section) => section.id))
      return pruneSelectionToVisibleIds(current, validIds)
    })
  }, [movementSections])

  // Semantic color resolver for a grouped movement row -- see
  // movementColorClass's own doc comment in movementGroups.ts for the
  // red/green/yellow/gray rule this replaced the old 13-unrelated-colors
  // map with. A group's `signedQuantity` already carries the group's net
  // direction (all items in one group share the same movement_type, so
  // the sign is consistent across the whole group).
  const movementGroupColorClass = useCallback(
    (group: { movement_type?: unknown; signedQuantity?: number }) =>
      movementColorClass(group.movement_type, Number(group.signedQuantity || 0)),
    [],
  )
  const totalValue = Number(stockStats?.stock_value_usd || 0)
  const lowStockCount = Number(stockStats?.low_stock || 0)
  const outStockCount = Number(stockStats?.out_of_stock || 0)
  const inStockCount = Number(stockStats?.in_stock || 0)
  // Strict subset of inStockCount (above the low-stock threshold, not just
  // above zero/out-of-stock) -- see familyStockStats.ts's own `healthy`
  // column comment for why this is now split out from in_stock rather than
  // being the same number. No client-side fallback needed the way the
  // other counts have one: this is a purely additive breakdown figure
  // (inStockCount - lowStockCount already gets you the same number), so a
  // stale/missing stockStats just means the "Healthy" line doesn't render
  // yet, not a wrong total anywhere else on the page.
  const healthyCount = Number(stockStats?.healthy ?? Math.max(0, inStockCount - lowStockCount))
  const totalProducts = Number(stockStats?.total_products || 0)

  // Same class of bug as Products.tsx (see the comment there): the backend's
  // /products bootstrap endpoint clamps `page` to [1, 100000], not to the
  // query's actual totalPages, and echoes the requested page straight back
  // (see cloudflare/src/routes/inventory.ts) -- so `setInventoryProductPage
  // (sumResult.page ...)` after a fetch never actually corrects anything.
  // Deleting/adjusting the last item(s) on the current page shrinks
  // totalProducts without any filter change to trigger a reset-to-1, so the
  // raw `inventoryProductPage` used in the fetch (below) can end up past
  // inventoryProductTotalPages and get stuck showing an empty grid under a
  // clamped-looking "page N of N" label. Self-heal it client-side instead.
  const inventoryThresholdFormulaText = tr('inventory_formula_thresholds', 'Low/Out counts are derived from stock thresholds')
  const inventoryStockValueFormulaText = tr('inventory_formula_stock_value', 'Stock value = positive quantity x effective cost for all matching stock, not just the visible page')
  const inventoryDiscountFormulaText = `${tr('discounts_total', 'Total discounts')} = ${tr('rpt_item_discounts', 'Item discounts')} + ${tr('store_discounts', 'Store discounts')} + ${tr('membership_discounts', 'Membership discounts')}`
  const inventoryFeesFormulaText = tr('inventory_formula_fees', 'Fees collected combines sales tax and delivery fees captured on completed sales.')
  const statsValue = (value: ReactNode) => (stockStatsLoaded ? value : '...')
  const inventoryStatLabels = {
    products: safeT('products', safeT('products_total', 'Products')),
    inStock: tr('in_stock', 'In stock'),
    healthy: tr('healthy_stock', 'Healthy'),
    lowStock: tr('low_stock', 'Low stock'),
    outOfStock: tr('out_of_stock', 'No stock'),
    stockValue: tr('stock_value', 'Stock value'),
    netSold: tr('net_sold', 'Net sold'),
    revenue: tr('revenue', 'Revenue'),
    discounts: tr('discounts_combined', 'Discounts'),
    cogs: tr('cogs', 'COGS'),
    grossProfit: tr('gross_profit', 'Gross Profit'),
    feesCollected: tr('fees_collected', 'Fees collected'),
    returns: tr('returns_combined', 'Returns'),
    afterReturns: tr('after_returns', 'After returns'),
    afterRefunds: tr('after_refunds', 'After refunds'),
    costOfGoodsSold: tr('cost_of_goods_sold', 'Cost of Goods Sold'),
    allocatedToProducts: tr('allocated_to_products', 'Allocated to sold products'),
    taxCollected: tr('tax_collected', 'Tax collected'),
    deliveryFees: tr('delivery_fees', 'Delivery fees'),
    transactions: tr('transactions', 'Transactions'),
    returnsCount: tr('returns_count', 'Returns'),
    refunded: tr('total_refunded', 'Refunded'),
    taxPlusDelivery: `${tr('tax_collected', 'Tax')} + ${tr('delivery_fees', 'Delivery')}`,
  }
  const lowShortLabel = tr('low_stock_short', 'Low')
  const outShortLabel = tr('out_of_stock_short', 'Out')
  const healthyShortLabel = tr('healthy_stock_short', 'Healthy')
  const matchStockShortLabel = tr('matching_stock_short', 'Matching')
  const taxShortLabel = tr('tax_short', 'Tax')
  const deliveryShortLabel = tr('delivery_short', 'Del')
  const customerShortLabel = tr('customer_returns_short', 'Cust')
  const supplierShortLabel = tr('supplier_returns_short', 'Supp')
  const marginShortLabel = tr('profit_margin_short', 'margin')
  // Range-scoped money figures for the strip (the sales kernel + the two
  // returns-report scopes; see loadStatsStrip). Stock-state cards keep
  // reading stockStats -- shelf counts are "as of now", not range-scoped.
  const kernelTotals = (stripKernel?.totals || {}) as Record<string, number>
  const stripDisplayTotals = normalizeDashboardGrossMetrics(kernelTotals)
  const stripHasRange = !!stripRange.startDate && !!stripRange.endDate
  const stripMoney = (value: number): string => (!stripHasRange ? '—' : stripLoading ? '···' : fmtUSD(value))
  const stripCount = (value: number): string => (!stripHasRange ? '—' : stripLoading ? '···' : String(value))
  const stripRevenue = Number(kernelTotals.revenue_usd) || 0
  const stripCogs = Number(kernelTotals.cost_usd) || 0
  const stripProfit = Number(kernelTotals.profit_usd) || 0
  // Owner, 20 Oct 2026: the kernel's revenue and profit WITHOUT Not Paid sales, shown only when Not Paid moved them.
  const stripRevenuePaidOnly = typeof kernelTotals.revenue_without_not_paid_usd === 'number' && kernelTotals.revenue_without_not_paid_usd !== stripRevenue
    ? kernelTotals.revenue_without_not_paid_usd : null
  const stripProfitPaidOnly = stripRevenuePaidOnly !== null && typeof kernelTotals.profit_without_not_paid_usd === 'number' ? kernelTotals.profit_without_not_paid_usd : null
  const stripGross = Number(stripDisplayTotals.gross_sales_usd) || 0
  const stripItemDiscount = Number(kernelTotals.item_discount_usd) || 0
  const stripStoreDiscount = Number(kernelTotals.store_discount_usd) || 0
  const stripMemberDiscount = Number(kernelTotals.membership_discount_usd) || 0
  const stripTotalDiscount = Number(stripDisplayTotals.total_discount_usd) || 0
  const stripTax = Number(kernelTotals.tax_usd) || 0
  const stripDeliveryFees = Number(kernelTotals.delivery_usd) || 0
  const stripDeliveryCount = Number(kernelTotals.delivery_sale_count) || 0
  const custReturnTotals = stripCustomerReturns?.totals || {}
  const suppReturnTotals = stripSupplierReturns?.totals || {}
  const stripCustomerReturnCount = Number(custReturnTotals.count) || 0
  const stripRefunded = Number(custReturnTotals.refund_usd) || 0
  const stripRestocked = Number((stripCustomerReturns?.by_type || []).find((row) => String(row.return_type || 'restock') === 'restock')?.count) || 0
  const stripSupplierReturnCount = Number(suppReturnTotals.count) || 0
  const stripSupplierLoss = suppReturnTotals.loss_usd ?? null
  const stripCards: StatCardDef[] = [
    {
      key: 'products',
      label: String(inventoryStatLabels.products),
      hint: `${tr('inventory_info_products', 'How many products you carry. A group of same-name items counts as ONE product here, the same way it appears as one row in the list below.')}

${inventoryThresholdFormulaText}`,
      value: statsValue(totalProducts),
      // 11.20: colour carries healthy/low/out here (green/amber/red counts),
      // not text labels -- the fold keeps the names. The label rides along
      // as title/aria so colour is not the only cue.
      sub: stockStatsLoaded ? (
        <span className="inline-flex items-center gap-1">
          {buildStockHealthSegments(
            { healthy: healthyCount, low: lowStockCount, out: outStockCount },
            { healthy: healthyShortLabel, low: lowShortLabel, out: outShortLabel },
          ).map((seg, i) => (
            <span key={seg.key} className="inline-flex items-center gap-1">
              {i > 0 ? <span className="text-gray-300 dark:text-gray-600" aria-hidden="true">·</span> : null}
              <span
                className={`font-semibold ${seg.colorClass}`}
                title={`${seg.count} ${seg.label}`}
                aria-label={`${seg.count} ${seg.label}`}
              >
                {seg.count}
              </span>
            </span>
          ))}
        </span>
      ) : safeT('loading', 'Loading...'),
      details: [
        { label: String(inventoryStatLabels.products), value: totalProducts },
        { label: String(inventoryStatLabels.inStock), value: inStockCount },
        { label: String(inventoryStatLabels.healthy), value: healthyCount },
        { label: String(inventoryStatLabels.lowStock), value: lowStockCount, tone: lowStockCount > 0 ? 'warn' : undefined },
        { label: String(inventoryStatLabels.outOfStock), value: outStockCount, tone: outStockCount > 0 ? 'crit' : undefined },
      ],
    },
    {
      key: 'stock-value',
      label: String(inventoryStatLabels.stockValue),
      hint: `${tr('inventory_info_stock_value', 'What the stock you are holding right now cost you to buy. Not what it will sell for.')}

${inventoryStockValueFormulaText}`,
      value: statsValue(fmtUSD(totalValue)),
      tone: 'accent',
      sub: matchStockShortLabel,
      details: [
        { label: String(inventoryStatLabels.stockValue), value: fmtUSD(totalValue) },
        { label: tr('avg_value_per_product', 'Avg value / product'), value: fmtUSD(totalProducts > 0 ? totalValue / totalProducts : 0) },
        { label: String(inventoryStatLabels.lowStock), value: lowStockCount, tone: lowStockCount > 0 ? 'warn' : undefined },
        { label: String(inventoryStatLabels.outOfStock), value: outStockCount, tone: outStockCount > 0 ? 'crit' : undefined },
      ],
    },
    {
      key: 'revenue',
      label: String(inventoryStatLabels.revenue),
      // Z10 (user, Aug 29 -- "follow dashboard, keeps them separate"): Revenue
      // is net of discounts, BEFORE refunds, exactly like the Dashboard; now
      // computed by the SAME salesAnalytics kernel over the strip's range.
      hint: `${tr('inventory_info_revenue', 'Money kept from sales: gross sales minus discounts. Refunds are shown separately in Returns.')}

${tr('gross_profit', 'Gross profit')} = ${String(inventoryStatLabels.revenue)} − ${String(inventoryStatLabels.cogs)}`,
      value: stripMoney(stripRevenue),
      tone: 'ok',
      sub: stripLoading || !canViewCosts ? undefined : `${tr('gross_profit', 'Gross profit')} ${fmtUSD(stripProfit)}`,
      details: [
        { label: tr('stats_gross', 'Gross sales'), value: fmtUSD(stripGross) },
        { label: String(inventoryStatLabels.revenue), value: fmtUSD(stripRevenue) },
        ...(stripRevenuePaidOnly === null ? [] : [{ label: tr('revenue_paid_only', 'Revenue (paid only)'), value: fmtUSD(stripRevenuePaidOnly) }]),
        ...(canViewCosts ? [
          { label: String(inventoryStatLabels.cogs), value: fmtUSD(stripCogs) },
          { label: tr('gross_profit', 'Gross profit'), value: fmtUSD(stripProfit), tone: 'ok' as const },
          ...(stripProfitPaidOnly === null ? [] : [{ label: tr('profit_paid_only', 'Profit (paid only)'), value: fmtUSD(stripProfitPaidOnly) }]),
          { label: marginShortLabel, value: stripRevenue > 0 ? `${((stripProfit / stripRevenue) * 100).toFixed(1)}%` : '—' },
        ] : []),
      ],
    },
  ]
  stripCards.push(
    {
      key: 'discounts',
      label: String(inventoryStatLabels.discounts),
      hint: inventoryDiscountFormulaText,
      value: stripMoney(stripTotalDiscount),
      tone: stripTotalDiscount > 0 ? 'warn' : undefined,
      details: [
        { label: tr('rpt_item_discounts', 'Item discounts'), value: fmtUSD(stripItemDiscount) },
        { label: tr('store_discounts', 'Store discounts'), value: fmtUSD(stripStoreDiscount) },
        { label: tr('membership_discounts', 'Membership discounts'), value: fmtUSD(stripMemberDiscount) },
        { label: tr('discounts_total', 'Total discounts'), value: fmtUSD(stripTotalDiscount) },
        // Discount rate = total discounts / gross -- mirrors Dashboard.
        { label: tr('discount_rate', 'Discount rate'), value: `${stripGross > 0 ? ((stripTotalDiscount / stripGross) * 100).toFixed(1) : '0.0'}%` },
      ],
    },
    {
      key: 'fees',
      label: String(inventoryStatLabels.feesCollected),
      hint: `${tr('inventory_info_fees', 'Extra charges collected on top of the price: tax and delivery fees.')}

${inventoryFeesFormulaText}`,
      value: stripMoney(stripTax + stripDeliveryFees),
      sub: stripLoading ? undefined : `${taxShortLabel} ${fmtUSD(stripTax)} | ${deliveryShortLabel} ${fmtUSD(stripDeliveryFees)}`,
      details: [
        { label: String(inventoryStatLabels.taxCollected), value: fmtUSD(stripTax) },
        { label: String(inventoryStatLabels.deliveryFees), value: fmtUSD(stripDeliveryFees) },
        { label: tr('deliveries', 'Deliveries'), value: stripDeliveryCount },
      ],
    },
    {
      key: 'returns',
      label: String(inventoryStatLabels.returns),
      hint: tr('inventory_info_returns', 'Items sent back: by customers to you, and by you to suppliers.'),
      value: stripCount(stripCustomerReturnCount + stripSupplierReturnCount),
      tone: (stripCustomerReturnCount + stripSupplierReturnCount) > 0 ? 'warn' : undefined,
      sub: stripLoading ? undefined : `${stripCustomerReturnCount} ${customerShortLabel} | ${stripSupplierReturnCount} ${supplierShortLabel}`,
      details: [
        { label: tr('customer_returns', 'Customer returns'), value: stripCustomerReturnCount },
        { label: String(inventoryStatLabels.refunded), value: fmtUSD(stripRefunded), tone: stripRefunded > 0 ? 'crit' : undefined },
        { label: t('restocked_to_inventory') || 'Restocked', value: stripRestocked },
        ...(canViewCosts ? [{ label: `${t('supplier_returns') || 'Supplier returns'} (${stripSupplierReturnCount})`, value: (
          <span style={{ display: 'block', maxWidth: 'min(270px, 55vw)', whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
            <span style={{ display: 'block' }}>{formatSupplierCostTotal(stripSupplierLoss, 'usd', Number(suppReturnTotals.loss_usd_unknown_count) || 0, t)}</span>
            <span style={{ display: 'block' }}>{formatSupplierCostTotal(suppReturnTotals.loss_khr, 'khr', Number(suppReturnTotals.loss_khr_unknown_count) || 0, t)}</span>
          </span>
        ), tone: stripSupplierLoss !== null && stripSupplierLoss > 0 ? 'crit' as const : undefined }] : []),
      ],
    },
  )
  // The sales kernel requires concrete endpoints. Mask the whole flow card,
  // including an already-open detail, immediately when All time is selected.
  const displayedStripCards = stripCards.filter((card) => canViewCosts || card.key !== 'stock-value').map((card) => stripHasRange || ['products', 'stock-value'].includes(card.key)
    ? card
    : { ...card, value: '—', sub: undefined, details: undefined, tone: undefined })
  const selectedMovementGroups = useMemo(
    () => visibleMovementGroups.filter((group) => selectedMovementIds.has(group.id)),
    [selectedMovementIds, visibleMovementGroups],
  )
  const visibleMovementQuantity = useMemo(
    () => visibleMovementGroups.reduce((sum, group) => sum + Number(group.totalQuantity || 0), 0),
    [visibleMovementGroups],
  )
  const visibleMovementRecordCount = useMemo(
    () => visibleMovementGroups.reduce((sum, group) => sum + Number(group.items?.length || group.recordCount || 0), 0),
    [visibleMovementGroups],
  )
  // H1+X5 (Part 405): movement exports open the shared options dialog
  // (column chooser remembered per kind + CSV/Excel/PDF) with rows from the
  // export module's collector. The old products-catalog exports (summary /
  // low-stock / out-of-stock / full package / stats) left with the products
  // slice -- the Products PAGE owns catalog exports, and the Stats &
  // Branches section carries its own ranged stats export now. They were
  // also quietly exporting EMPTY rows from this tab (the catalog was never
  // loaded here) -- removing beats silently exporting nothing.
  const [exportDialog, setExportDialog] = useState<{ rows: Array<Record<string, unknown>>; baseName: string; rememberKey: string } | null>(null)
  const exportMovementGroups = useCallback(async (groups: LegacyInventoryRecord[], filePrefix = 'inventory-movements') => {
    const exportModule = await loadInventoryExportModule()
    setExportDialog({ rows: exportModule.collectInventoryMovementRows(groups, canViewCosts), baseName: filePrefix, rememberKey: 'inventory-movements' })
  }, [canViewCosts])

  // The movements export reads every movement of its dates from the server, never the page on screen, then applies the
  // activity and user filters the list applies.
  const [movementExport, setMovementExport] = useState<{ range: ExportRange; columns: Array<{ key: string; label: string }> } | null>(null)
  const openMovementExport = useCallback(async () => {
    const exportModule = await loadInventoryExportModule()
    setMovementExport({
      range: { startDate: movementStartDate, endDate: movementEndDate, startTime: movementStartTime, endTime: movementEndTime },
      columns: columnsFromRows(exportModule.collectInventoryMovementRows([{ items: [] }], canViewCosts)),
    })
  }, [canViewCosts, movementEndDate, movementEndTime, movementStartDate, movementStartTime])
  const readMovementExport = useCallback(async ({ range, signal, onProgress }: ExportRequest) => {
    const answer = await getInventoryApi().getInventoryMovementExportList({
      ...(branchFilter !== 'all' ? { branchId: parseInt(branchFilter, 10) } : {}),
      search: deferredSearch || undefined,
      searchMode,
      ...continuousRangeParams(range || {}),
    }, { signal, onProgress })
    const stillCurrent = () => {
      if (answer.stillCurrent()) return true
      notify(tr('export_stopped', 'Export stopped. No file was saved.'), 'error')
      return false
    }
    if (exportIsCut(answer)) return { ...answer, stillCurrent }
    const newest = (answer.rows as InventoryMovement[])
      .filter((m) => matchesMulti(movFilter, m.movement_type) && matchesMulti(movementUserFilter, m.user_id))
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')) || Number(b.id) - Number(a.id))
    const groups = buildMovementGroups(newest)
    if (movementSortDirection === 'asc') groups.reverse()
    const exportModule = await loadInventoryExportModule()
    const rows = exportModule.collectInventoryMovementRows(groups, canViewCosts)
    return { rows, total: rows.length, stopped: false, stillCurrent }
  }, [branchFilter, canViewCosts, deferredSearch, movFilter, movementSortDirection, movementUserFilter, notify, searchMode, tr])

  // Ranged stats export for the Stats & Branches section (user, Aug 31:
  // "make sure the branch section has the export for these as well and can
  // range the date start and end date to choose as well"): a compact CSV of
  // the section's own numbers, fetched fresh for the chosen range (kernel +
  // returns reports -- the same reads the strip itself uses). The shelf
  // figures (products / stock value / low / out) come from the live
  // stockStats and are labelled as current-state, not range-scoped.
  const [statsExportRange, setStatsExportRange] = useState<ExportRange | null>(null)
  const runRangedStatsExport = useCallback(async (range: ExportRange) => {
    const startDate = range.startDate
    const endDate = range.endDate
    const dates = { ...continuousRangeParams(range), startDate, endDate }
    const hasRange = !!startDate && !!endDate
    const [kernel, customer, supplier] = await Promise.all(hasRange ? [
      getSalesStatsStrip(dates).catch(() => null),
      getReturnsReport({ ...dates, scope: 'customer' }).catch(() => null),
      getReturnsReport({ ...dates, scope: 'supplier' }).catch(() => null),
    ] : [null, null, null]) as Array<Record<string, any> | null>
    const totals = (kernel?.totals || {}) as Record<string, number>
    const cust = (customer?.totals || {}) as Record<string, number>
    const supp = (supplier?.totals || {}) as Record<string, number | null>
    const { downloadCSV } = await import('../../utils/csv.ts')
    downloadCSV(`inventory-stats-${startDate || 'all'}-${endDate || 'all'}.csv`, [
      { metric: 'range_start', value: startDate || 'all' },
      { metric: 'range_end', value: endDate || 'all' },
      { metric: 'range_start_time', value: range.startTime || '00:00' },
      { metric: 'range_end_time', value: range.endTime || '23:59' },
      { metric: 'products_current', value: totalProducts },
      { metric: 'in_stock_current', value: inStockCount },
      { metric: 'low_stock_current', value: lowStockCount },
      { metric: 'out_of_stock_current', value: outStockCount },
      { metric: 'stock_value_usd_current', value: totalValue },
      { metric: 'revenue_usd', value: Number(totals.revenue_usd) || 0 },
      { metric: 'cogs_usd', value: Number(totals.cost_usd) || 0 },
      { metric: 'profit_usd', value: Number(totals.profit_usd) || 0 },
      { metric: 'gross_sales_usd', value: Number(totals.gross_sales_usd) || 0 },
      { metric: 'store_discount_usd', value: Number(totals.store_discount_usd) || 0 },
      { metric: 'membership_discount_usd', value: Number(totals.membership_discount_usd) || 0 },
      { metric: 'tax_usd', value: Number(totals.tax_usd) || 0 },
      { metric: 'delivery_usd', value: Number(totals.delivery_usd) || 0 },
      { metric: 'delivery_sale_count', value: Number(totals.delivery_sale_count) || 0 },
      { metric: 'customer_returns', value: Number(cust.count) || 0 },
      { metric: 'customer_refund_usd', value: Number(cust.refund_usd) || 0 },
      { metric: 'supplier_returns', value: Number(supp.count) || 0 },
      { metric: 'supplier_loss_usd', value: supp.loss_usd ?? '' },
      { metric: 'supplier_loss_usd_known_count', value: Number(supp.loss_usd_known_count) || 0 },
      { metric: 'supplier_loss_usd_unknown_count', value: Number(supp.loss_usd_unknown_count) || 0 },
      { metric: 'supplier_loss_khr', value: supp.loss_khr ?? '' },
      { metric: 'supplier_loss_khr_known_count', value: Number(supp.loss_khr_known_count) || 0 },
      { metric: 'supplier_loss_khr_unknown_count', value: Number(supp.loss_khr_unknown_count) || 0 },
    ].filter((row) => canViewCosts || (!row.metric.startsWith('supplier_loss_') && !['stock_value_usd_current', 'cogs_usd', 'profit_usd'].includes(row.metric))).map((row) => !hasRange && !row.metric.endsWith('_current') && !row.metric.startsWith('range_')
      ? { ...row, value: '—' } : row))
  }, [canViewCosts, inStockCount, lowStockCount, outStockCount, stripRange.endDate, stripRange.startDate, totalProducts, totalValue])

  const inventoryExportItems = useMemo<any[]>(() => {
    if (tab !== 'movements') return []
    return [
      {
        label: tr('export_movements_range', `Export ${t('movements') || 'movements'}…`),
        onClick: () => openMovementExport(),
        color: 'green',
      },
      selectedMovementGroups.length
        ? { label: tr('export_selected_movement_groups', 'Export selected movement groups'), onClick: () => exportMovementGroups(selectedMovementGroups, 'inventory-movements-selected'), color: 'blue' }
        : null,
    ].filter(Boolean)
  }, [exportMovementGroups, openMovementExport, selectedMovementGroups, tab, t, tr])

  const inventoryFilterSections = useMemo(() => {
    if (tab === 'rfid') {
      return [
        branches.length > 1 ? {
          id: 'branch',
          label: t('branch') || 'Branch',
          options: [
            { id: 'all', label: t('all_branches') || 'All branches', active: branchFilter === 'all', onClick: () => setBranchFilter('all') },
            ...branches.map((branch) => ({
              id: `branch-${branch.id}`,
              label: branch.name,
              active: branchFilter === String(branch.id),
              onClick: () => setBranchFilter(branchFilter === String(branch.id) ? 'all' : String(branch.id)),
            })),
          ],
        } : null,
      ].filter(Boolean)
    }

    if (tab === 'movements') {
      return [
        branches.length > 1 ? {
          id: 'branch',
          label: t('branch') || 'Branch',
          options: [
            { id: 'all', label: t('all_branches') || 'All branches', active: branchFilter === 'all', onClick: () => setBranchFilter('all') },
            ...branches.map((branch) => ({
              id: `branch-${branch.id}`,
              label: branch.name,
              active: branchFilter === String(branch.id),
              onClick: () => setBranchFilter(branchFilter === String(branch.id) ? 'all' : String(branch.id)),
            })),
          ],
        } : null,
        {
          id: 'movement-type',
          label: t('activity') || 'Activity',
          options: [
            { id: 'all', label: t('all_types') || 'All types', active: movFilter === 'all', onClick: () => setMovFilter('all') },
            ...([
              ['sale', t('sale') || 'Sale'],
              ['purchase', t('purchase') || 'Purchase'],
              ['return', t('returns') || 'Return'],
              ['return_reversal', t('return_type_writeoff') || 'Return reversal'],
              ['adjustment', t('adjustment') || 'Adjustment'],
              ['transfer', t('stock_transfer') || 'Transfer'],
            ] as [string, string][]).map(([value, label]) => ({
              id: value,
              label,
              active: isMultiActive(movFilter, value),
              onClick: () => setMovFilter(toggleMultiValue(movFilter, value)),
            })),
          ],
        },
        isAdmin ? {
          id: 'movement-user',
          label: t('user') || 'User',
          searchable: true,
          options: [
            { id: 'all', label: t('all_users') || 'All users', active: movementUserFilter === 'all', onClick: () => setMovementUserFilter('all') },
            ...userOptions.map((option) => {
              const id = String(option?.id || '')
              return id ? {
                id: `user-${id}`,
                label: option?.name || option?.username || `User ${id}`,
                active: isMultiActive(movementUserFilter, id),
                onClick: () => setMovementUserFilter(toggleMultiValue(movementUserFilter, id)),
              } : null
            }).filter(Boolean) as { id: string; label: string; active: boolean; onClick: () => void }[],
          ],
        } : null,
        {
          id: 'movement-grouping',
          label: t('group_by') || 'Group by',
          options: [
            { id: 'time', label: t('group_by_time') || 'Time only', active: movementGroupMode === 'time', onClick: () => setMovementGroupMode('time') },
            { id: 'time-action', label: t('group_by_time_action') || 'Time + activity', active: movementGroupMode === 'time+action', onClick: () => setMovementGroupMode('time+action') },
          ],
        },
        {
          // Sort only -- the year/month period options (and their default
          // "All time" pick, which surfaced as a chip next to the Filters
          // trigger) are gone (user, Aug 31: "remove that, the date is
          // default, and start date and end date for customizing which is
          // for many sections and pages already"): the toolbar's Start → End
          // range picker is the one date control.
          id: 'movement-sort',
          label: t('sort') || 'Sort',
          options: [
            { id: 'desc', label: t('newest_first') || 'Newest first', active: movementSortDirection === 'desc', onClick: () => setMovementSortDirection('desc') },
            { id: 'asc', label: t('oldest_first') || 'Oldest first', active: movementSortDirection === 'asc', onClick: () => setMovementSortDirection('asc') },
          ],
        },
      ].filter(Boolean)
    }

    if (tab === 'products') {
      return branches.length > 1 ? [{
        id: 'branch',
        label: t('branch') || 'Branch',
        options: [
          { id: 'all', label: t('all_branches') || 'All branches', active: branchFilter === 'all', onClick: () => setBranchFilter('all') },
          ...branches.map((branch) => ({
            id: `branch-${branch.id}`,
            label: branch.name || String(branch.id),
            active: branchFilter === String(branch.id),
            onClick: () => setBranchFilter(String(branch.id)),
          })),
        ],
      }] : []
    }

    return []
  }, [
    branchFilter,
    branches,
    movFilter,
    movementGroupMode,
    movementSortDirection,
    movementUserFilter,
    isAdmin,
    t,
    tab,
    userOptions,
  ])

  const activeInventoryFilterCount = useMemo(() => {
    if (tab === 'rfid') {
      return countActiveFlags([
        branchFilter !== 'all',
      ])
    }

    if (tab === 'movements') {
      return countActiveFlags([
        branchFilter !== 'all',
        movFilter !== 'all',
        movementUserFilter !== 'all',
        movementGroupMode !== 'time',
        movementSortDirection !== 'desc',
      ])
    }

    if (tab === 'products') return countActiveFlags([branchFilter !== 'all'])

    return 0
  }, [branchFilter, movFilter, movementGroupMode, movementSortDirection, movementUserFilter, tab])

  const clearInventoryFilters = useCallback(() => {
    setBranchFilter('all')
    setMovFilter('all')
    setMovementUserFilter('all')
    setMovementGroupMode('time')
    setMovementSortDirection('desc')
    setSearchMode('AND')
  }, [])

  const isMovementScopeFullySelected = useCallback(
    (ids = []) => ids.length > 0 && ids.every((id) => selectedMovementIds.has(id)),
    [selectedMovementIds],
  )

  const isMovementScopePartiallySelected = useCallback(
    (ids = []) => ids.some((id) => selectedMovementIds.has(id)) && !isMovementScopeFullySelected(ids),
    [isMovementScopeFullySelected, selectedMovementIds],
  )
  const toggleMovementSelectMode = useCallback(() => {
    setMovementSelectMode((current) => !current)
  }, [])
  // Leaving Select mode drops the selection with it -- a hidden selection
  // that still drives the "N selected" export state would be a trap.
  useEffect(() => {
    if (!movementSelectMode) setSelectedMovementIds(new Set())
  }, [movementSelectMode])
  const showMovementActionGroups = movementGroupMode === 'time+action'
  const sectionStorageKey = 'business-os:inventory:section:v2'
  // showInventoryStats is declared near the top, with the strip's loaders.
  const showInventorySections = inventorySection === 'all' || ['products', 'movements', 'rfid'].includes(inventorySection)
  const showInventoryTabs = inventorySection === 'all'
  const showProductsSection = showInventorySections && tab === 'products'
  const showMovementsSection = showInventorySections && tab === 'movements'
  const showRfidSection = showInventorySections && tab === 'rfid'
  const isMovementsFirstLoad = showMovementsSection && needsMovementData && !movementsLoaded
  const selectInventorySection = (nextSection: string) => {
    setInventorySection(nextSection)
    if (['products', 'movements', 'rfid'].includes(nextSection)) setTab(nextSection)
  }

  const refusedInventoryTransfer = pendingTransfer && isRefusedTransferRun(pendingTransfer) ? pendingTransfer : null
  const transferRetryPanel = pendingTransfer || transferRetryError ? (
    <section role="status" className="mb-3 rounded-xl border border-amber-300 bg-amber-50 p-3 dark:bg-amber-950/30 dark:border-amber-800">
      <p className="font-semibold"><Sentences text={refusedInventoryTransfer ? tr('transfer_run_refused', 'The server refused this transfer. Nothing in the refused part was moved.') : tr('sale_bulk_pending', 'Pending operation')} /></p>
      {pendingTransfer ? <p className="mt-1 break-words text-sm">{pendingTransfer.context.productName} · {String(pendingTransfer.requests[0].body.fromBranchId)} → {String(pendingTransfer.requests[0].body.toBranchId)} · {String(pendingTransfer.requests[0].body.quantity)} · {String(pendingTransfer.requests[0].body.reason)}</p> : null}
      {/* A refused run shows its reason read from the run, so it survives a
          reload and is translated even when the Worker sent plain English. */}
      {refusedInventoryTransfer ? <p className="ui-error mt-1"><Sentences text={tr('transfer_run_refused_reason', 'Reason: {reason}').replace('{reason}', localizeTransferRefusal(refusedInventoryTransfer.refusal, (key) => tr(key, '')))} /></p> : <>
      {transferRetryError ? <p className="ui-error mt-1"><Sentences text={transferRetryError} /></p> : null}
      </>}
      {pendingTransfer ? <div className="mt-2 flex flex-wrap gap-2">
        {refusedInventoryTransfer && refusedInventoryTransfer.context.kind === 'submit' ? (
          <button type="button" className="btn-primary h-10" disabled={transferSaving || !canTransferStock} onClick={() => { void editInventoryTransfer() }}>{tr('transfer_run_edit', 'Edit transfer')}</button>
        ) : null}
        <button type="button" className={`${refusedInventoryTransfer ? 'btn-secondary' : 'btn-primary'} h-10`} disabled={transferSaving || !canTransferStock} onClick={() => { void retryInventoryTransfer() }}>{transferSaving ? tr('loading', 'Loading...') : tr('retry', 'Retry')}</button>
        <button type="button" className="btn-secondary h-10" disabled={transferSaving} onClick={() => setDiscardingInventoryTransfer(true)}>{tr('discard', 'Discard')}</button>
      </div> : null}
    </section>
  ) : null

  if (loadError && !loading && !movements.length) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-4 p-8">
        {transferRetryPanel}
        <div className="text-4xl">!</div>
        <p role="alert" className={`${loadErrorClass(loadError)} text-center`}>{loadError}</p>
        <button type="button" onClick={() => load(false)} className="btn-primary">
          {t('retry') || 'Retry'}
        </button>
      </div>
    )
  }

  return (
    <div className={embedded ? 'px-3 pt-3 pb-1 sm:px-6 sm:pt-6 sm:pb-2' : 'page-scroll p-3 sm:p-6'}>
      {transferRetryPanel}
      {/* E1: when the Branches hub is driving (hostSection set), its chip
          row replaces this internal picker -- rendering both would be two
          competing section controls. Standalone use keeps it, including its
          remembered-section restore. */}
      {hostSection ? null : (
      <SectionSwitcher
        className="mb-3"
        label=""
        name={t('inventory') || 'Inventory'}
        options={inventorySectionOptions}
        value={inventorySection}
        onChange={selectInventorySection}
        storageKey={sectionStorageKey}
        shouldRestoreStoredValue={(storedValue) => storedValue !== 'all'}
      />
      )}

      <LoadingWatchdog
        loading={loading && !isMovementsFirstLoad}
        timeoutMs={8000}
        label={t('loading') || 'Loading...'}
        details={tab === 'rfid' ? 'Checking RFID status, tag mappings, and inventory data.' : tab === 'products' ? 'Loading branch product stock.' : 'Loading stock stats and movement summaries.'}
        onRetry={() => { if (showProductsSection) void loadProducts(); else void load(false) }}
        className="mb-3"
      />

      {statsRefreshError && stockStatsScope === inventoryStatsScope && !showProductsSection ? (
        <div className="mb-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200">
          {statsRefreshError}
        </div>
      ) : null}

      {showInventoryStats ? (
        // The foldable stats strip (shared StatsStrip, the app-wide stats
        // pattern) replaces the 8-card grid + its drill-down modal: tapping
        // a card folds its breakdown open INLINE. Shelf-state cards
        // (Products, Stock value) read the filter-scoped stockStats; the
        // money cards are range-scoped (default today) via the sales
        // kernel + returns report, agreeing with Dashboard/Reports.
        //
        // The Start→End range that scopes those money cards now leads as its
        // OWN row directly above the strip (user, Aug 31: "fish out the start
        // date and end date from the stats button ... the start and end date
        // will also apply to it"). Inventory's stats sit on their own top-level
        // section chip, so there's no search bar here for the date row to sit
        // above — it leads the section instead, driving the same stripRange.
        <div className="mb-2 space-y-1.5">
          <StatsRangeRow
            showTime continuous
            range={stripRange} onRangeChange={handleStripRangeChange}
            t={t}
            actions={(
              // Ranged stats export -- the dialog opens seeded with the
              // section's own Start → End range (user, Aug 31).
              <button
                type="button"
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 text-[11px] font-medium text-slate-600 transition hover:border-slate-300 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800"
                onClick={() => setStatsExportRange({ ...stripRange })}
                title={tr('export', 'Export')}
              >
                <Download className="h-3.5 w-3.5 shrink-0" />
                {tr('export', 'Export')}
              </button>
            )}
          />
          <StatsStrip
            cards={displayedStripCards}
            t={t}
          />
        </div>
      ) : null}
      {showInventoryTabs ? (
      <ChipRail label={tr('sections', 'Sections')} className="mb-4">
        {([['movements', t('movements') || 'Movements'], ['rfid', 'RFID']] as [string, string][]).map(([id, label]) => (
          <RailChip key={id} selected={tab === id} onClick={() => setTab(id)}>{label}</RailChip>
        ))}
      </ChipRail>
      ) : null}

      {/* Merged toolbar row: Import/Export/History each take an equal share
          of the row's full width (flex-1 on all three, not just History)
          with labels always visible -- previously only History grew to fill
          the row while Import/Export stayed icon-sized, and growing
          History's wrapper alone didn't help either since the small icon
          button inside it didn't stretch, so the row rendered as a cluster
          of small squares on the left with a large empty gap to the right.
          Kept above the search row (rather than below it) so Import/Export/
          History are the first thing in the flow, with search/filter
          directly underneath. */}
      {/* Manage (Import + Export folded into one dropdown, same pattern
          Products.tsx uses) / History -- History before Manage, matching
          Products' ordering. Export items only apply to the Products tab
          (Movements/RFID don't have exportable rows the same way), so
          they're only added to the menu when showProductsSection is true;
          Import stays available regardless of tab. */}
      {showInventorySections ? (
      <div className="inventory-history-row mb-2 flex min-w-0 items-stretch gap-1.5 overflow-x-auto pb-1">
        <ActionHistoryBar history={actionHistory} className="shrink-0 sm:min-w-0 sm:flex-1" showLabel t={t} />
        <LazyPortalMenu
          align="auto"
          triggerWrapperClassName={`min-w-0 ${TOOLBAR_BUTTON_WIDTH}`}
          menuClassName="max-h-[calc(70*var(--app-vh))] overflow-auto"
          trigger={(
            <button
              type="button"
              // Was a fully hand-rolled border/bg/hover color set -- the
              // only "Manage" trigger in the app NOT using the shared
              // .btn-secondary look (Products/Sales both do), and it also
              // had no desktop width cap (`w-full` inside an uncapped
              // `flex-1` wrapper), so it stretched wider than every other
              // page's Manage button on large screens. Switched to the
              // same shared class + sizing (Aug 23 2026, "History/Manage/
              // Product button sizing on large screens").
              className={`w-full ${manageToolbarButtonClassName}`}
              aria-haspopup="true"
              aria-label={tr('manage', 'Manage')}
              title={tr('manage', 'Manage')}
            >
              <Settings2 className="h-4 w-4 shrink-0" />
              <span className="truncate">{tr('manage', 'Manage')}</span>
            </button>
          )}
          items={([
            // Import = Upload (data INTO the app), Export = Download -- same
            // icon convention as HeaderActions; these two were swapped.
            { label: tr('import', 'Import'), onClick: () => setShowImport(true), color: 'blue', icon: <Upload className="h-4 w-4 shrink-0" /> },
            ...(canAdjustStock ? [{ label: tr('adjust', 'Adjust'), onClick: () => openFastStockIn(null), color: 'green', icon: <Boxes className="h-4 w-4 shrink-0" /> }] : []),
            ...(canEditStockReasons ? [{ label: tr('reasons', 'Reasons'), onClick: () => setReasonsManagerOpen(true), icon: <Tags className="h-4 w-4 shrink-0" /> }] : []),
            ...(isAdmin ? [{ label: tr('old_losses', 'Old losses'), onClick: () => setOldLossesOpen(true), icon: <ListChecks className="h-4 w-4 shrink-0" /> }] : []),
          ] as PortalMenuItem[])}
        />
      </div>
      ) : null}


      {/* Search bar, select-all, and bulk-action bar all pin to the top of
          the page's scroll container while scrolling (same Aug 11 2026
          request as the pagination note above, now consistent with
          Products.tsx's layout). Grouped into ONE sticky wrapper, rather
          than independently-sticky siblings, so there's no need to
          hand-compute a per-element `top` offset to stack them without
          overlapping. The search row itself is shared across every
          Inventory tab (Products/Movements/RFID all filter through the
          same box); the select-all/bulk-action card underneath only
          renders for the Products tab, same as before. */}
      {showInventorySections ? (
      <div className="sticky top-2 z-30 -mx-1 space-y-2 bg-gray-50 pb-2 dark:bg-gray-900 sm:mx-0">
        {/* N10: the Products list's Net sold / Revenue / COGS / Profit columns
            are scoped server-side by this range, so the tab needs the same
            Start → End row every other list pins above its search box. It is
            skipped when the stats strip is showing, because that block already
            draws this exact control for the same stripRange -- two pickers for
            one clock would be the duplicate-control trap. In the Branches hub
            the range is the hub's own, shared with Overview and Transfers.
            */}
        {showProductsSection && !showInventoryStats ? (
          <StatsRangeRow showTime continuous className="pt-1" range={stripRange} onRangeChange={handleStripRangeChange} t={t} />
        ) : null}
        {/* Search row: search input + (products) AND/OR toggle + icon-only
            Filter. Filter placement is consistent across every tab,
            matching the Sales/Returns pattern. Same overflow fix as
            Products.tsx's identical row -- see that file's comment for
            the full reasoning: a hard min-w-[19.5rem] row floor forced a
            horizontal scrollbar on narrow screens instead of letting
            SearchInput's own `min-w-0 flex-1` do the shrinking it already
            supports, since every other child here is already shrink-0. */}
        <div className="pt-1">
          <div className="flex items-center gap-1.5">
            <SearchInput
              id="inventory-search"
              inputRef={searchInputRef}
              name="inventory_search"
              ariaLabel={t('search_products') || 'Search products…'}
              value={search}
              onChange={handleSearchChange}
              placeholder={tab === 'rfid'
                ? tr('search_rfid_placeholder', 'Search RFID sessions, EPC / TID, reader, or product mapping')
                : tab === 'products'
                  ? `${t('search') || 'Search'} ${t('products') || 'Products'}`
                  : `${t('search') || 'Search'} ${t('movements') || 'Movements'}`}
              className="min-w-[3.5rem] flex-1"
              inputClassName="text-sm"
            />
            <ScanSearchButton onDetected={handleSearchChange} t={(key) => t(key) || key} />
            {/* AND/OR toggle removed (Aug 19 2026 UI request) -- search is
                always 'AND' now, same change as Products.tsx/POS.tsx. */}
            <FilterMenu
              label={t('filters') || 'Filters'}
              activeCount={activeInventoryFilterCount}
              sections={inventoryFilterSections}
              onClear={clearInventoryFilters}
              mobileIconOnly
            />
          </div>
        </div>

      </div>
      ) : null}

      {showInventorySections && (tab === 'rfid' || isMovementsFirstLoad) ? (
      <p className="text-xs text-gray-400 mb-2">
        {tab === 'rfid'
          ? `RFID inventory for ${rfidGatewayStatus.branchName} - reader gateway, tag mapping, sessions, and barcode fallback`
          : `${t('loading') || 'Loading'} ${t('movements') || 'movements'}...`}
      </p>
      ) : null}

      {showProductsSection ? (
        <Suspense fallback={<div className="card p-8 text-center text-sm text-slate-500">{t('loading') || 'Loading'}...</div>}>
          <InventoryProductsSurface
            active={isActive}
            items={productsResultScope === productsScope ? productsItems : []}
            loading={productsLoading || productsResultScope !== productsScope}
            error={productsResultScope === productsScope ? productsError : null}
            serverStats={stockStatsScope === inventoryStatsScope ? stockStats : null}
            statsLoading={stockStatsScope !== inventoryStatsScope}
            statsError={stockStatsScope === inventoryStatsScope ? statsRefreshError : null}
            fmtUSD={fmtUSD}
            fmtKHR={fmtKHR}
            onAdjust={canAdjustStock ? openAdjust : undefined}
            page={productsPage}
            pageSize={productsPageSize}
            total={productsResultScope === productsScope ? productsTotal : 0}
            totalPages={productsResultScope === productsScope ? productsTotalPages : 1}
            branchFilter={branchFilter}
            onPageChange={setProductsPage}
            onPageSizeChange={(size: number) => { setProductsPageSize(size); setProductsPage(1) }}
            onOpenDetail={setDetailProduct}
            onOpenInCatalogue={(product: InventoryProduct) => {
              try { window.sessionStorage.setItem('bos:dashboard:products-focus', JSON.stringify({ search: product.name || product.barcode || product.sku || '' })) } catch { /* navigation still works without storage */ }
              navigateTo?.('products')
            }}
            columns={inventoryColumns}
            columnChooser={<ColumnChooser columns={inventoryChooser} isVisible={(key) => key === 'product' || columnPrefs.isVisible(key)} toggle={columnPrefs.toggle} reset={columnPrefs.reset} label={t('columns')} resetLabel={t('reset')} />}
            t={t}
          />
        </Suspense>
      ) : null}

      {/* Movements */}
      {showMovementsSection ? (
        <Suspense fallback={<div className="rounded-2xl border border-slate-200 bg-white/90 px-4 py-8 text-center text-sm text-slate-500 shadow-sm dark:border-slate-700 dark:bg-slate-900/80 dark:text-slate-300">{tr('loading_inventory_movements', 'Loading inventory movements...', 'Loading inventory movements...')}</div>}>
          <InventoryMovementsSurface
            canViewCosts={canViewCosts}
            actionHistory={actionHistory}
            collapsedMovementSections={collapsedMovementSections}
            movementColorClass={movementGroupColorClass}
            PaginationControls={PaginationControls}
            expandedMovementGroups={expandedMovementGroups}
            expandedMovementPages={expandedMovementPages}
            exportMovementGroups={exportMovementGroups}
            fmtTime={fmtTime}
            fmtUSD={fmtUSD}
            getMovementActionGroupRecordCount={getMovementActionGroupRecordCount}
            getMovementGroupPage={getMovementGroupPage}
            getMovementRecordCount={getMovementRecordCount}
            getMovementSectionRecordCount={getMovementSectionRecordCount}
            inventoryExportItems={inventoryExportItems}
            isMovementScopeFullySelected={isMovementScopeFullySelected}
            isMovementScopePartiallySelected={isMovementScopePartiallySelected}
            loading={(loading && !movementsLoaded) || isMovementsFirstLoad}
            movementEndDate={movementEndDate}
            movementEndTime={movementEndTime}
            movementMeta={movementMeta}
            movementSections={movementSections}
            movementSelectAllRef={movementSelectAllRef}
            movementSelectMode={movementSelectMode}
            movementStartDate={movementStartDate}
            movementStartTime={movementStartTime}
            onToggleMovementSelectMode={toggleMovementSelectMode}
            openMovementDetail={setMovementDetail}
            selectedMovementGroups={selectedMovementGroups}
            selectedMovementIds={selectedMovementIds}
            setSelectedMovementIds={setSelectedMovementIds}
            setExpandedMovementGroupPage={setExpandedMovementGroupPage}
            setMovementEndDate={setMovementEndDate}
            setMovementEndTime={setMovementEndTime}
            setMovementMeta={setMovementMeta}
            setMovementStartDate={setMovementStartDate}
            setMovementStartTime={setMovementStartTime}
            showMovementActionGroups={showMovementActionGroups}
            t={t}
            toggleAllMovementSelection={toggleAllMovementSelection}
            toggleMovementGroup={toggleMovementGroup}
            toggleMovementScopeSelection={toggleMovementScopeSelection}
            toggleMovementSectionCollapsed={toggleMovementSectionCollapsed}
            toggleMovementSelection={toggleMovementSelection}
            tr={tr}
            visibleMovementGroups={visibleMovementGroups}
            visibleMovementQuantity={visibleMovementQuantity}
            visibleMovementRecordCount={visibleMovementRecordCount}
          />
        </Suspense>
      ) : null}

      {showRfidSection ? (
        <Suspense fallback={<div className="rounded-2xl border border-slate-200 bg-white/90 px-4 py-8 text-center text-sm text-slate-500 shadow-sm dark:border-slate-700 dark:bg-slate-900/80 dark:text-slate-300">{tr('loading_inventory_rfid', 'Loading RFID tools...', 'Loading RFID tools...')}</div>}>
          <InventoryRfidSurface
            ClipboardList={ClipboardList}
            RFID_INVENTORY_WORKFLOWS={RFID_INVENTORY_WORKFLOWS}
            RFID_READER_REQUIREMENTS={RFID_READER_REQUIREMENTS}
            SectionSwitcher={SectionSwitcher}
            rfidGatewayStatus={rfidGatewayStatus}
            rfidSection={rfidSection}
            rfidSectionOptions={rfidSectionOptions}
            setRfidSection={setRfidSection}
            tr={tr}
          />
        </Suspense>
      ) : null}

      {transferModal ? (
        <Suspense fallback={null}>
          <InventoryStockModals
            getStockQty={getStockQty}
            onCloseTransfer={closeTransferDraft}
            onMinimizeTransfer={minimizeTransferDraft}
            transferRestoredDirty={transferRestoredDirty}
            transferPending={!!pendingTransfer}
            transferWorkKey={transferDraftOwnerRef.current.key}
            onTransfer={handleTransferStock}
            onTransferSourceChange={handleTransferSourceChange}
            setTransferForm={(next: typeof transferForm) => { if (!transferStockInFlightRef.current && !pendingTransfer) setTransferForm(next) }}
            t={t}
            tr={tr}
            transferForm={transferForm}
            transferDestinationBranchOptions={transferDestinationBranchOptions}
            transferModal={transferModal}
            transferRefused={transferRefused}
            transferSaving={transferSaving}
            transferSourceBranchOptions={transferSourceBranchOptions}
          />
        </Suspense>
      ) : null}

      {discardingInventoryTransfer && pendingTransfer ? (
        <ConfirmDialog
          t={t}
          title={tr('transfer_run_discard_title', 'Discard saved transfer?')}
          message={refusedInventoryTransfer
            ? tr('transfer_run_discard_refused', 'The server refused this transfer, so the refused part moved no stock. Discarding removes it and its lines are not sent.')
            : tr('transfer_run_discard_unknown', 'The result of this transfer is unknown: it may already have been applied. Check Stock Changes before sending it again. Discarding removes the saved retry, so it cannot be resumed.')}
          items={[
            { label: tr('product', 'Product'), value: pendingTransfer.context.productName },
            { label: tr('quantity', 'Quantity'), value: String(pendingTransfer.requests[0].body.quantity) },
            { label: tr('from_branch', 'From Branch'), value: `${branchesById.get(String(pendingTransfer.requests[0].body.fromBranchId))?.name || String(pendingTransfer.requests[0].body.fromBranchId)} → ${branchesById.get(String(pendingTransfer.requests[0].body.toBranchId))?.name || String(pendingTransfer.requests[0].body.toBranchId)}` },
          ]}
          danger={!refusedInventoryTransfer}
          confirmLabel={tr('discard', 'Discard')}
          working={transferSaving}
          onConfirm={() => { void discardInventoryTransfer() }}
          onClose={() => setDiscardingInventoryTransfer(false)}
        />
      ) : null}

      {reasonsManagerOpen ? (
        <Suspense fallback={null}>
          <StockReasonsManagerModal initialTab="adjust" onClose={() => setReasonsManagerOpen(false)} />
        </Suspense>
      ) : null}

      {oldLossesOpen && isAdmin ? (
        <Suspense fallback={null}>
          <OldLossesModal tr={tr} onClose={() => setOldLossesOpen(false)} />
        </Suspense>
      ) : null}

      {exportDialog ? (
        <Suspense fallback={null}>
          <ExportOptionsDialog
            title={t('export_options_title') || 'Export options'}
            fileBaseName={exportDialog.baseName}
            columns={columnsFromRows(exportDialog.rows)}
            rows={exportDialog.rows}
            rememberKey={exportDialog.rememberKey}
            t={t}
            notify={notify}
            onClose={() => setExportDialog(null)}
          />
        </Suspense>
      ) : null}

      {manageBatchesModal ? (
        <Suspense fallback={null}>
          <ManageBatchesModal
            product={manageBatchesModal}
            branchSelectOptions={branchSelectOptions}
            defaultBranchId={defaultBranch?.id?.toString() || ''}
            notify={notify}
            onClose={() => setManageBatchesModal(null)}
            onChanged={() => load(true)}
            canEditBatches={canAdjustStock}
            canChangeSupplier={canChangeProductSupplier(user)}
            t={t}
            tr={tr}
          />
        </Suspense>
      ) : null}

      {showFastStockIn ? (
        <Suspense fallback={null}>
          <FastStockInModal
            branchOptions={branchSelectOptions}
            defaultBranchId={branchFilter !== 'all' ? branchFilter : null}
            initialProduct={fastStockInProduct}
            initialMode="set"
            tr={tr}
            notify={notify}
            exchangeRate={exchangeRate}
            onClose={() => { setShowFastStockIn(false); setFastStockInProduct(null) }}
            onDone={() => load(false)}
            // S4-20: minimizing is silent otherwise -- the panel just
            // vanishes, which reads as lost work. Say where it went.
            onMinimize={(label: string) => {
              minimizeWork({
                key: 'fast-stockin',
                kind: 'fast_stockin',
                ...FAST_STOCK_IN_RESTORE_HOST,
                label,
                draftKey: scopedWorkDraftKey('fast_stockin'),
                requiredPermission: { permissionKey: 'inventory', actionKey: 'adjust' },
              })
              notify(tr('minimized_to_chip', 'Minimized. Pick it back up from the chip — nothing was lost.', 'បានបង្រួម។ បន្តវាឡើងវិញពីស្លាក — គ្មានអ្វីបាត់បង់ទេ។'), 'info')
            }}
          />
        </Suspense>
      ) : null}

      {showImport ? (
        <Suspense fallback={null}>
          <InventoryImportModal
            onClose={() => setShowImport(false)}
            onDone={() => {
              setShowImport(false)
              load()
            }}
          />
        </Suspense>
      ) : null}

      {detailProduct && (
        <Suspense fallback={null}>
          <ProductDetailModal
            key={String((detailProduct as { id?: unknown }).id)}
            product={detailProduct}
            salesScope={detailSalesScope}
            onClose={() => setDetailProduct(null)}
            onAdjust={canAdjustStock ? openAdjust : undefined}
            // with one active branch (or no shop/warehouse pair) there is nothing to transfer: no entry point
            onTransfer={canTransferStock && transferPairAvailable ? openTransfer : undefined}
            onViewHistory={fetchProductHistoryPreview}
            onManageBatches={openManageBatches}
            fmtUSD={fmtUSD}
            fmtKHR={fmtKHR}
            t={t}
          />
        </Suspense>
      )}

      {/* U-records: a Movements row's own record float -- before -> after --
          with the product card one tap away. */}
      {movementDetail ? (
        <Suspense fallback={null}>
          <MovementDetailFloat
            movement={movementDetail}
            t={t}
            fmtTime={fmtTime}
            loadBalance={loadMovementBalance}
            onOpenProduct={() => { const movement = movementDetail; setMovementDetail(null); void openMovementProductDetail(movement) }}
            onClose={() => setMovementDetail(null)}
          />
        </Suspense>
      ) : null}

      {historyPreview && (
        <Suspense fallback={null}>
          <ProductHistoryPreviewModal
            state={historyPreview}
            onClose={() => setHistoryPreview(null)}
            onRetry={fetchProductHistoryPreview}
            onViewFullHistory={openProductHistoryFromDetail}
            fmtTime={fmtTime}
            movementColorClass={movementColorClassForRecord}
            t={t}
          />
        </Suspense>
      )}

      {/* Ranged export prompts -- each opens seeded with its surface's own
          Start → End range (user, Aug 31: "do the date range for all the
          exports"). */}
      {movementExport ? (
        <Suspense fallback={null}>
          <ExportStepsDialog
            title={`${tr('export', 'Export')} — ${t('movements') || 'Movements'}`}
            fileBaseName="inventory-movements"
            sources={[{
              id: 'matching',
              label: tr('export_all_matching', 'All matching'),
              dated: true,
              detail: [
                branchFilter !== 'all' ? branchSelectOptions.find((option) => String(option.value) === String(branchFilter))?.label || '' : '',
                movFilter !== 'all' ? parseMultiValues(movFilter).map((type) => translateMovementType(type, t)).join(', ') : '',
                movementUserFilter !== 'all' ? parseMultiValues(movementUserFilter).map((id) => {
                  const picked = userOptions.find((option) => String(option?.id) === id)
                  return picked?.name || picked?.username || `${t('user') || 'User'} ${id}`
                }).join(', ') : '',
                deferredSearch ? `"${deferredSearch}"` : '',
              ].filter(Boolean).join(' · '),
              load: readMovementExport,
            }]}
            columns={movementExport.columns}
            pageRange={movementExport.range}
            showTime
            continuous
            rememberKey="inventory-movements"
            t={t}
            notify={notify}
            canExport={() => true}
            onClose={() => setMovementExport(null)}
          />
        </Suspense>
      ) : null}
      {statsExportRange ? (
        <Suspense fallback={null}>
          <ExportRangeDialog
            initial={statsExportRange}
            showTime
            continuous
            title={`${tr('export', 'Export')} — ${tr('stats', 'Stats')}`}
            t={t}
            onClose={() => setStatsExportRange(null)}
            onExport={runRangedStatsExport}
          />
        </Suspense>
      ) : null}
      {confirmDialog}
    </div>
  )
}
