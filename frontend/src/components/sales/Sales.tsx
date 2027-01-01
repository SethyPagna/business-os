import Sentences from '../shared/Sentences.tsx'
import { Suspense, useState, useEffect, useCallback, useMemo, useRef } from 'react'
import type { ComponentProps } from 'react'
import { toggleMultiValue, isMultiActive } from '../../utils/multiSelect'
import { READ_BUDGET_EVENT, loadErrorClass, pausedUntilOf, readBudgetSentence } from '../../api/readBudgetShed.ts'
import { useDebouncedValue } from '../../utils/useDebouncedValue.ts'
import Download from 'lucide-react/dist/esm/icons/download.js'
import Settings2 from 'lucide-react/dist/esm/icons/settings-2.js'
import { isBrokenLocalizedString as isBrokenLocalizedStringHook, useApp as useAppHook, useSync as useSyncHook } from '../../AppContext.tsx'
import { fmtClock24 } from '../../utils/formatters'
import { buildEquation, revenueTerms, profitTerms, isRevenueCountedSale } from '../../utils/statsFormulas'
import { requireSalesStatsResult, type SalesStatsResult } from '../../api/salesStatsContract.ts'
import { captureActorReadScope, assertActorReadScope, isActorReadScopeCurrent } from '../../api/actorReadScope.ts'
import { getSaleReturnBlockReason } from '../../utils/saleReturnGuard.ts'
import { formatUsd4 } from '../../utils/reportMoney.ts'
import type { SaleAmendmentRow } from '../../utils/saleAmendments.ts'
import LazyPortalMenu from '../shared/LazyPortalMenu'
import type { PortalMenuItem } from '../shared/PortalMenu'
import FilterMenu from '../shared/FilterMenu'
import SearchInput from '../shared/SearchInput'
import ScanSearchButton from '../shared/ScanSearchButton'
import { useScannerWedge, type ScanOrigin } from '../shared/useScannerWedge.ts'
import { loadSortSpec, saveSortSpec, sortRecords, type SortField, type SortSpec } from '../../utils/listSort'
import ActionHistoryBar from '../shared/ActionHistoryBar'
import PaginationControls, { clampPage, DEFAULT_PAGE_SIZE } from '../shared/PaginationControls'
import { ALL_STATUSES, getStatusBadgeLabel as getStatusLabel } from './StatusBadge'
import type { SaleCancelPayload } from './CancelSaleModal'
import { useIsPageActive } from '../shared/pageActivity'
import { useActionHistory } from '../../utils/actionHistory.ts'
import { pruneSelectionToVisibleIds } from '../../utils/rowSelection.ts'
import { createLongPressState, type LongPressState } from '../../utils/longPress.ts'
import { buildTimeActionSections, toggleIdSet } from '../../utils/groupedRecords.ts'
import { beginKeyedAction, beginSingleAction, finishKeyedAction, finishSingleAction } from '../../utils/actionGuards.ts'
import { isProductSearchTooShort } from '../../api/productSearchIndex.ts'
import { SALES_PAGE_SYNC_SOURCE, createSalesReloadCoalescer, type SalesReloadPlan } from './salesReloadCoalescer.ts'
import { buildBulkSaleCancelInput, getSales as fetchSales, getSalesStats as fetchSalesStats, getSalesStatsStrip, getSalesExportList, SALES_LIST_REQUEST_TIMEOUT_MS, previewSalesBulkField, updateSalesBulkField, updateSalesBulkStatus, type BulkSaleStatusItem, type BulkSaleStatusPayload, type BulkSaleUpdatePayload, type PreparedSaleStatusRequest, type SaleAmendmentRequest } from '../../api/salesTransport.ts'
import { getSalesCustomerPicker, getDeliveryContacts } from '../../api/contactReadTransport.ts'
import { customerRequestIsCurrent, saleCustomerMode } from '../../utils/saleCustomerMode.ts'
import StatsStrip, { type StatCardDef } from '../shared/StatsStrip.tsx'
import IncludeLossesSwitch from '../shared/IncludeLossesSwitch.tsx'
import { lossCard, lossFiguresOf, lossLabels, useIncludeLosses } from '../../utils/lossView.ts'
import { withoutCostText } from '../../utils/lossUnits.ts'
import ShiftHistoryModal from '../shifts/ShiftHistoryModal.tsx'
import { useTodayRange } from '../shared/useTodayRange.ts'
import { EMPTY_DATE_TIME_RANGE } from '../shared/DateTimeRangePicker.tsx'
import { getUsers as fetchUsers } from '../../api/userReadTransport.ts'
import {
  beginTrackedRequest,
  invalidateTrackedRequest,
  isTrackedRequestCurrent,
  withLoaderTimeout,
} from '../../utils/loaders.ts'
import { lazyRetry } from '../../utils/lazyImport.ts'
// The Expenses transport is its own chunk ('fees-api'). SaleDetailModal and CancelSaleModal import shared code from this page's chunk, so a static import here made
// every page that opens either modal (Dashboard, POS) fetch the Expenses transport too. The period strip loads it when it needs the expense figures.
const getFeesReport = (params: { startDate: string; endDate: string }): Promise<unknown> => import('../../api/feesTransport.ts').then((module) => module.getFeesReport(params))

const Receipt = lazyRetry(() => import('../receipt/Receipt'), 'sales-receipt')
const SaleDetailModal = lazyRetry(() => import('./SaleDetailModal'), 'sales-sale-detail-modal')
const SaleCustomerActionModal = lazyRetry(() => import('./SaleCustomerActionModal'), 'sales-customer-action-modal')
const SaleCustomerNameModal = lazyRetry(() => import('./SaleCustomerNameModal'), 'sales-customer-name-modal')
const CustomerSourceModal = lazyRetry(() => import('../contacts/CustomerSourceModal'), 'sales-customer-source-modal')
const SaleRecordsFloat = lazyRetry(() => import('./SaleRecordsFloat'), 'sales-sale-records-float')
const CancelSaleModal = lazyRetry(() => import('./CancelSaleModal'), 'sales-cancel-sale-modal')
// S4-2: the confirmation every sale status change now goes through -- it
// states the old status, the new one and what happens to stock.
const SaleStatusConfirmModal = lazyRetry(() => import('./SaleStatusConfirmModal'), 'sales-status-confirm-modal')
const ExportModal = lazyRetry(() => import('./ExportModal'), 'sales-export-modal')
const SalesImportModal = lazyRetry(() => import('./SalesImportModal'), 'sales-import')
const ExportOptionsDialog = lazyRetry(() => import('../shared/ExportOptionsDialog'), 'sales-export-options')
const ExportStepsDialog = lazyRetry(() => import('../shared/ExportStepsDialog.tsx'), 'sales-export-steps')
// The SAME component the Returns section opens for "Add Return" -- opened
// here from a sale the user is already looking at, with the receipt number
// prefilled. No forked return logic lives in Sales.
const NewReturnModal = lazyRetry(() => import('../returns/NewReturnModal'), 'sales-new-return-modal')
import SalesListSurface from './SalesListSurface'
import { buildSalesImportRows, SALES_IMPORT_COLUMNS } from '../../utils/salesImportContract.ts'
import { exportColumnLabel } from '../../utils/exportOptions.ts'
import { exportIsCut, exportRangeText, type ExportRequest } from '../../utils/exportSteps.ts'
import BulkSaleChangeModal, { type BulkSaleChangeRow, type BulkSaleChoice, type BulkSaleField } from './BulkSaleChangeModal.tsx'
import BulkSaleCancelModal, { type BulkSaleCancelDraft } from './BulkSaleCancelModal.tsx'
import SectionExportAction from '../shared/SectionExportAction.tsx'
import PagerActionRow from '../shared/PagerActionRow.tsx'
import InfoHint from '../shared/InfoHint.tsx'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import { createSingleUseResult, type SingleUseResult } from './saleStatusConfirmation.ts'
import {
  directMutationOutcomeIsUnknown,
  directMutationRefusedBeforeWrite,
  freezeDirectMutationBody,
  loadPendingDirectMutationSlot,
  pendingDirectMutationForScope,
  savePendingDirectMutationSlot,
  type DirectMutationHistoryContext,
  type PendingDirectMutation,
} from '../../utils/directMutationRequest.ts'
import { dispatchResolvedSyncError } from '../../utils/syncProblemLifecycle.ts'
import { confirmSaleReturn, getAuthoritativeSale, getSaleStatusReceipt, getSaleLineReceipt } from '../../api/salesTransport.ts'
import { saleSubmitRefusalText } from '../../api/saleSubmitErrors.ts'
import { mutationVersionAtLeast, reconcileDirectMutationReceipt, readCommittedMutationState } from '../../utils/directMutationRequest.ts'
import { canViewAcquisitionCosts } from '../../utils/acquisitionCostAccess.ts'
import { isAdminControlUser, saleAmendmentWindowAllows } from '../../utils/permissions.ts'
import { advanceSaleSecurityScope, saleSecurityFingerprint } from './saleSettlementConfig.ts'
import { activeSalesFocusId, salesHandoffState, useSettleSalesFocus, type SalesFocus } from './salesFocus.ts'
import { NO_SALES_FOUND, useSearchedTotals } from './searchedTotals.ts'
import { recoverSaleStatus, type SaleStatusRecoveryResult } from '../../utils/saleStatusRecovery.ts'
import { PAID_SALE_STATUSES, salePaymentStatus, statusChangeNeedsPayment } from '../../utils/saleStatusResolution.ts'
import { RETURN_TO_CONFIRM, saleStatusDisplay, saleStatusWords } from '../../utils/saleStatusDisplay.ts'
import { returnOwedReductionUsd } from '../../utils/receiptTotals.ts'

const SALES_USER_OPTIONS_TIMEOUT_MS = 8000
// A status settlement writes the sale, every paired KHR line snapshot, the
// immutable settlement receipt, Sales Records and the audit row in one D1
// batch. Twelve seconds was shorter than the server's own 45s write window,
// so a slow but valid commit surfaced as "unknown" while the request was
// still running. Keep the UI deadline aligned with apiFetch's write ceiling;
// the durable request id still makes a retry safe if the edge really drops.
const SALES_STATUS_MUTATION_TIMEOUT_MS = 45000
const SALES_BULK_LINKED_PAGE_SIZE = 100
const SALES_BULK_LINKED_SEARCH_DEBOUNCE_MS = 180
// S4-24b: adding lines deducts stock and rewrites the sale's totals in one
// atomic batch -- a longer ceiling than a status flip, but still bounded so a
// stalled request cannot leave the cashier staring at a spinner.
const SALES_ADD_ITEMS_MUTATION_TIMEOUT_MS = 45000


// S4-2: which statuses hold units OUT of stock -- the same set
// lib/saleTransitions.ts's heldQuantity() uses (STOCK_DEDUCTED_STATUSES
// plus the two return statuses). A transition moves stock only when it
// crosses this line, which is what the confirmation dialog states up front.
//
// S4-3: `awaiting_payment` is in the set, because the server now holds stock
// for it. This list is a MIRROR of the server's rule, so it has to move in
// the same commit -- a stale copy here does not just mislabel a dialog, it
// promises the shop a deduction that already happened (or denies one that
// is about to). cancelled is the only live status left outside.
const STOCK_HOLDING_STATUSES = new Set(['completed', 'awaiting_payment', 'awaiting_delivery', 'partial_return', 'returned'])
const transitionMovesStock = (fromStatus: string, toStatus: string): boolean => (
  STOCK_HOLDING_STATUSES.has(String(fromStatus || 'completed')) !== STOCK_HOLDING_STATUSES.has(String(toStatus || 'completed'))
)

type TranslateFn = (key: string) => string
type NotifyFn = (message: string, tone?: string) => void
type MoneyFormatter = (value: number | string) => string
type SalesGroupMode = 'time' | 'time+action'
type SortDirection = 'asc' | 'desc'

type PendingSalesLoad = { silent: boolean }

// A trailing load represents newer filters or a sync event that arrived while
// the current request was in flight. It is safe to replay after a successful
// response, but replaying it after a timeout/failure immediately clears the
// error and starts another foreground deadline. Keep the failed state stable
// until the user explicitly retries; their retry reads the latest filters.
function resolvePendingSalesLoad(
  pending: PendingSalesLoad | null,
  completedSuccessfully: boolean,
): PendingSalesLoad | null {
  return completedSuccessfully ? pending : null
}

interface SaleItemRecord {
  id?: number | string
  product_id?: number | string
  branch_name?: string
  quantity?: number | string
  product_name?: string
  sku?: string
  barcode?: string
  [key: string]: unknown
}

interface SaleRecord extends Record<string, unknown> {
  id: number | string
  receipt_number?: string
  created_at?: string
  updated_at?: string
  sale_status?: string
  status_before_return?: string | null
  // S4-2 (migration 0114): 1 on an imported sale whose units the app never
  // took (set by the import or a migration). It is outside the stock ledger, so the confirmation says so instead of promising a
  // deduction that will not happen.
  stock_skipped?: number
  cashier_name?: string
  payment_method?: string
  payment_details?: string | Array<{ method?: string }> | null
  customer_id?: number | null
  customer_is_anonymous?: number | boolean | null
  notes?: string
  customer_name?: string
  customer_membership_number?: string
  customer_phone?: string
  customer_present_phone?: string | null
  customer_present_address?: string | null
  customer_address?: string
  delivery_contact_id?: number | null
  delivery_contact_name?: string | null
  branch_name?: string
  items?: SaleItemRecord[] | string | null
  total_usd?: number
  total?: number
  total_khr?: number
  net_total_usd?: number
  // GET /api/sales: the active customer refunds, and the part of them that lowered the debt.
  refund_usd?: number
  return_owed_reduction_usd?: number
}

// The page's sort vocabulary (see utils/listSort.ts). Labels are attached
// in-component (they need `t`); ids/kinds/getters are static. 'date' keeps
// the existing time-section pipeline; every other field sorts flat.
const SALES_SORT_FIELD_DEFS = [
  { id: 'date', kind: 'date' as const, get: (sale: SaleRecord) => sale?.created_at },
  { id: 'total', kind: 'number' as const, get: (sale: SaleRecord) => sale?.total_usd ?? sale?.total },
  { id: 'customer', kind: 'text' as const, get: (sale: SaleRecord) => sale?.customer_name },
  { id: 'cashier', kind: 'text' as const, get: (sale: SaleRecord) => sale?.cashier_name },
  { id: 'status', kind: 'text' as const, get: (sale: SaleRecord) => sale?.sale_status },
  { id: 'receipt', kind: 'text' as const, get: (sale: SaleRecord) => sale?.receipt_number },
]

interface UserOption {
  id?: number | string | null
  name?: string | null
  username?: string | null
}

interface AppUser {
  id?: number | string | null
  name?: string | null
  username?: string | null
  role_code?: string | null
  permissions?: unknown
}

interface AppContextValue {
  authReady: boolean
  t: TranslateFn
  settings?: { language?: string | null; [key: string]: unknown } | null
  fmtUSD: MoneyFormatter
  fmtKHR: MoneyFormatter
  notify: NotifyFn
  user?: AppUser | null
  getPermissionTier: (key: string) => string
  can: (permissionKey: string, actionKey: string) => boolean
  clearSyncError?: () => void
}

interface SyncContextValue {
  syncChannel?: {
    channel?: string | null
    ts?: string | number | null
    source?: string | null
  } | null
}

function emitOwnSalesSync(channel: string): void {
  window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel, source: SALES_PAGE_SYNC_SOURCE } }))
}

interface SaleItemAddition {
  product_id: number
  quantity: number
  applied_price_usd?: number
}

// S4-30: what the detail view asks the server to change, and the ledger rows
// it reads back. The request shape is the one salesTransport.amendSale sends,
// and it is now IMPORTED from there rather than restated here. It used to be a
// third hand-kept copy, and when the actual-courier-cost kind was added to the
// transport and to the modal this copy was the one left behind -- so the page
// that passes the callback stopped compiling against the modal that receives
// it. A shape declared once cannot be updated in two places out of three.

type SaleMutationReview = { client_request_id: string; expected_exchange_rate: number; expected_updated_at?: string; money_precision_version?: 1; expected_header_quote?: import('../../utils/saleMutationHeaderQuote.ts').SaleMutationHeaderQuote }
type SaleMutationUiResult = boolean | { exchangeRateChanged: number; proven_uncommitted?: boolean } | { mutationError: string; code?: string; params?: unknown; header_quote?: unknown; proven_uncommitted?: boolean } | { committed: true; response: unknown }
type SaleStatusUiResult = boolean | { exchangeRateChanged: number } | { settlementError: string } | { statusUpdatedAt: string }

function statusReplayExtra(request: PreparedSaleStatusRequest): Record<string, unknown> | null {
  const allowedKeys = [
    'cancel_reason', 'cancel_note', 'cancel_fee_usd', 'cancel_fee_khr', 'cancel_fee_note',
    'payment_details', 'expected_exchange_rate', 'replace_existing_payment',
  ] as const
  const entries = allowedKeys
    .filter((key) => Object.prototype.hasOwnProperty.call(request, key))
    .map((key) => [key, request[key]] as const)
  return entries.length > 0 ? Object.fromEntries(entries) : null
}

interface SalesApi {
  updateSaleStatus: (saleId: number | string, status: string, notes?: string, extra?: Record<string, unknown>) => Promise<unknown>
  prepareSaleStatusRequest: (saleId: number | string, status: string, notes?: string, extra?: Record<string, unknown>) => Promise<PreparedSaleStatusRequest>
  submitSaleStatusRequest: (saleId: number | string, payload: PreparedSaleStatusRequest) => Promise<unknown>
  addSaleItems: (saleId: number | string, items: SaleItemAddition[], notes: string, review: SaleMutationReview) => Promise<unknown>
  // S4-30: amend a recorded sale, and read its history.
  amendSale: (saleId: number | string, request: SaleAmendmentRequest) => Promise<unknown>
  getSaleAmendments: (saleId: number | string) => Promise<unknown>
}

type ActionHistoryBarHistory = ComponentProps<typeof ActionHistoryBar>['history']
type SalesListSurfaceProps = ComponentProps<typeof SalesListSurface>

const useApp = useAppHook as () => AppContextValue
const useSync = useSyncHook as () => SyncContextValue
const isBrokenLocalizedString = isBrokenLocalizedStringHook as (value: unknown) => boolean

function getSalesApi(): SalesApi {
  if (typeof window === 'undefined' || !window.api) throw new Error('Sales API is not available.')
  return window.api as SalesApi
}

function normalizeSaleRows(value: unknown): SaleRecord[] {
  if (Array.isArray(value)) return value as SaleRecord[]
  if (value && typeof value === 'object' && Array.isArray((value as { items?: unknown }).items)) {
    return (value as { items: SaleRecord[] }).items
  }
  return []
}

function normalizeUserOptions(value: unknown): UserOption[] {
  if (Array.isArray(value)) return value as UserOption[]
  return []
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

function isWriteConflict(error: unknown): boolean {
  return !!error && typeof error === 'object' && (
    (error as { conflict?: unknown }).conflict === true ||
    (error as { code?: unknown }).code === 'write_conflict'
  )
}

/** The change to a sale's items was refused before any write, or never sent, so
 * the saved request can be released: every 4xx of the add and amend routes comes
 * before their one write (cloudflare/scripts/test-sale-line-answers-pure.cjs).
 * No answer, 408, 425, 429 and 5xx keep it, and so do these, each with a way on:
 *  - idempotency_conflict: the number belongs to another saved change; Discard asks and drops it.
 *  - money_precision*: the receipt is read at once and settles it.
 *  - a network layer's page in place of the server's answer: Retry. */
export function saleLineRefusalProvesNoCommit(error: unknown): boolean {
  const row = (error || {}) as { code?: unknown; reason?: unknown; outcome?: unknown; proven_uncommitted?: unknown }
  const code = String(row.code || '')
  if (row.outcome === 'unknown' || /^(edge_interference|cloudflare_access_required|request_(too_large|not_found|failed_page))$/.test(code)) return false
  return row.proven_uncommitted === true || row.outcome === 'not_dispatched' || (code === 'write_requires_live_server' && row.reason === 'server_offline')
    || (directMutationRefusedBeforeWrite(error) && !code.startsWith('money_precision'))
}

function normalizeFiniteIdsFrom<T = unknown>(items: T[] = [], getValue: (value: T) => unknown = (value) => value): number[] {
  return items.reduce<number[]>((normalized, item) => {
    const id = Number(getValue(item))
    if (Number.isFinite(id)) normalized.push(id)
    return normalized
  }, [])
}

function normalizeFiniteIds(ids: Array<number | string> = []): number[] {
  return normalizeFiniteIdsFrom(ids)
}

function countSelectedIds(ids: Array<number | string> = [], selectedIds: Set<number> = new Set()): number {
  let count = 0
  for (const id of ids) {
    if (selectedIds.has(Number(id))) count += 1
  }
  return count
}

function countActiveFlags(flags: boolean[] = []): number {
  let count = 0
  for (const flag of flags) {
    if (flag) count += 1
  }
  return count
}

function getSaleBranchLabel(sale: SaleRecord | null | undefined): string {
  if (sale?.branch_name) return sale.branch_name
  const itemBranchNames = [...new Set((Array.isArray(sale?.items) ? sale.items : []).map((item) => String(item?.branch_name || '')).filter(Boolean))]
  if (itemBranchNames.length === 1) return itemBranchNames[0]
  if (itemBranchNames.length > 1) return 'Multiple branches'
  return ''
}

function buildSaleExportRows(rows: SaleRecord[] = []): Array<Record<string, unknown>> {
  return buildSalesImportRows(rows.map((sale) => ({ ...sale, branch_name: getSaleBranchLabel(sale) })))
}

export function isKnownUncommittedSaleCustomerChangeError(error: unknown): boolean {
  const input = error as { message?: unknown; reason?: unknown; status?: unknown } | null
  const reason = String(input?.reason || '').trim().toLowerCase()
  if (reason === 'server_not_configured' || reason === 'server_offline') return true
  if (/connect to the server to update sales/i.test(String(input?.message || ''))) return true
  const status = Number(input?.status || 0)
  return status >= 400 && status < 500 && ![408, 425, 429].includes(status)
}

export default function Sales({ embedded = false }: { embedded?: boolean }) {
  const { t, settings, fmtUSD, fmtKHR, notify, user, authReady, can, getPermissionTier } = useApp()
  const securityFingerprint = saleSecurityFingerprint(user, authReady)
  const securityGenerationRef = useRef({ fingerprint: securityFingerprint, generation: 0 })
  const statusSecurityScope = advanceSaleSecurityScope(securityGenerationRef.current, securityFingerprint)
  const statusSecurityRef = useRef(statusSecurityScope)
  statusSecurityRef.current = statusSecurityScope
  // Part 557 slice 2: 'sales' is a view-tier section. A View-only grant reads
  // the list/stats/reports/export but every write (cancel, change status, edit
  // customer, import) is hidden here and refused by the backend. Full only.
  const canChangeSaleStatus = can('sales', 'status')
  const canChangeSaleCustomer = can('sales', 'customer')
  // Add/Edit on Contacts (which imply View) are what let a sales role work on
  // the customer's own profile from a sale; the Worker also needs Sales at Full.
  const canEditSaleCustomerProfile = can('contacts', 'edit') && getPermissionTier('sales') === 'full'
  const canAddSaleCustomer = can('contacts', 'add') && getPermissionTier('sales') === 'full'
  const customerEditMode = saleCustomerMode(canChangeSaleCustomer, can('sales', 'customer_reassign'))
  const canReassignSaleCustomer = customerEditMode === 'assignment'
  // S4-24b: adding goods to a recorded sale is its own grant -- it moves
  // stock and raises what the customer owes, so it is not covered by the
  // section tier and is not the same act as changing a status. The Worker
  // enforces the identical `sales -> add_items` action at Full tier; this
  // client check only decides whether the surface is offered at all.
  const canAddSaleItems = can('sales', 'add_items')
  // S4-30: amending is deliberately a SEPARATE grant from add_items. Adding a
  // forgotten item and taking one back off a paid sale are different levels of
  // trust, and a shop may well want to give one without the other. The Worker
  // enforces the identical `sales -> amend` action at Full tier; this client
  // check only decides whether the controls are offered at all.
  const canAmendSales = can('sales', 'amend')
  const canImportSales = can('sales', 'import')
  const canExportSales = can('sales', 'export')
  const canBulkSales = can('sales', 'bulk')
  const canViewSales = can('sales', 'view')
  const canUseShifts = getPermissionTier('pos') === 'full' || getPermissionTier('sales') === 'full'
  const canViewFees = can('fees', 'view')
  // Returning straight from the receipt is still a RETURNS write, so it is
  // gated on the returns section's own create action -- the same
  // `returns:add` grant behind the Returns page's Add Return button and the
  // same one routes/returns.ts enforces on POST /api/returns.
  const canAddReturn = can('returns', 'add')
  const canConfirmReturn = canChangeSaleStatus || canAddReturn
  const { syncChannel } = useSync()
  // The event already present when Sales mounts is covered by the first load.
  const handledSyncRef = useRef(syncChannel?.channel ? `${syncChannel.channel}:${String(syncChannel.ts ?? '')}` : '')
  const isActive = useIsPageActive('sales')
  const [sales, setSales] = useState<SaleRecord[]>([])
  const salesRef = useRef<SaleRecord[]>([])
  useEffect(() => { salesRef.current = sales }, [sales])
  const [search, setSearch] = useState('')
  // The scanner gun fills the search the camera and the keyboard fill (setSearch).
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  useScannerWedge({
    enabled: isActive,
    searchRef: searchInputRef,
    onScan: (code: string, origin: ScanOrigin) => {
      setSearch(code)
      if (origin === 'field') notify(t('scan_moved_to_search') || 'Barcode moved to search', 'info')
    },
  })
  const [statusFilter, setStatusFilter] = useState('all')
  const [userFilter, setUserFilter] = useState('all')
  const [userOptions, setUserOptions] = useState<UserOption[]>([])
  const [salesFiltersOpen, setSalesFiltersOpen] = useState(false)
  const [userOptionsLoaded, setUserOptionsLoaded] = useState(false)
  // ONE date scope for the whole page (user, Aug 31: "drive list + stats
  // together"): the Start→End range row above the search bar drives BOTH the
  // stats strip AND the receipts list — there is no separate hidden Period
  // filter. Receipts initially show all time; quick ranges are chosen inside
  // the opened date/time picker rather than silently pre-filtering to Today.
  const [stripRange, setStripRange] = useTodayRange()
  // The exact sale a link named (salesFocus.ts): while the search box still holds its receipt and no dates are set, the list and totals read it by id.
  const [salesFocus, setSalesFocus] = useState<SalesFocus | null>(null)
  // An EntityLink elsewhere (the shift report's "changed after close" sales)
  // queues a receipt number: search for it across all time, since the sale
  // may be from any day. Consumed once, the same handoff Contacts uses.
  useEffect(() => {
    if (!isActive || typeof window === 'undefined') return
    const consumeFocus = () => {
      let raw: string | null = null
      try { raw = window.sessionStorage.getItem('bos:sales:focus') } catch { return }
      if (!raw) return
      try {
        const handoff = salesHandoffState(JSON.parse(raw))
        if (handoff) {
          setSearch(handoff.search)
          setStripRange({ ...EMPTY_DATE_TIME_RANGE })
          // A leftover status or user filter would hide the sale the link names.
          setStatusFilter(handoff.statusFilter)
          setUserFilter(handoff.userFilter)
          setSalesFocus(handoff.focus)
        }
      } catch {
        // A malformed handoff must not block the Sales page.
      } finally {
        try { window.sessionStorage.removeItem('bos:sales:focus') } catch { /* nothing to clear */ }
      }
    }
    consumeFocus()
    window.addEventListener('bos:entity-focus', consumeFocus)
    return () => window.removeEventListener('bos:entity-focus', consumeFocus)
  }, [isActive])
  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set())
  // The by-day report moved out to its own top-level Reports hub section
  // (ReportsHub.tsx); Sales now shows only the receipts list.
  // 11.1/11.2 (B6): same selection model as Products/Inventory -- checkboxes
  // only exist while something is selected; a long-press on a row/card
  // enters select mode; the desktop column-header checkbox is select-all.
  // Ends automatically once the last item is deselected.
  const selectionModeActive = canBulkSales && selectedIds.size > 0
  // One long-press slot per visible row, keyed by sale id -- same reasoning
  // as Products.tsx/Inventory.tsx: SalesListSurface renders rows inside a
  // .map(), not as mounted components, so the mutable state lives here.
  const saleLongPressStateByRowIdRef = useRef<Map<number, LongPressState>>(new Map())
  const getSaleLongPressState = useCallback((rowId: number): LongPressState => {
    const existing = saleLongPressStateByRowIdRef.current.get(rowId)
    if (existing) return existing
    const created = createLongPressState()
    saleLongPressStateByRowIdRef.current.set(rowId, created)
    return created
  }, [])
  const [selectedSale, setSelectedSale] = useState<SaleRecord | null>(null)
  // The sale a Return was started for, from the detail modal or the receipt
  // view. Holds the sale itself so the prefill can fall back to its id when
  // a legacy row carries no receipt number.
  const [returnForSale, setReturnForSale] = useState<SaleRecord | null>(null)
  const [detailSale, setDetailSale] = useState<SaleRecord | null>(null)
  const [lineRefreshGate, setLineRefreshGate] = useState<{ saleId: number; version: string; security: string } | null>(null)
  const [saleCustomerProfile, setSaleCustomerProfile] = useState<{ sale: SaleRecord; mode: 'edit' | 'create' } | null>(null)
  const [saleCustomerPrompt, setSaleCustomerPrompt] = useState<{ sale: SaleRecord; choices: Array<{ id: number; name: string; phone?: string | null; membershipNumber?: string | null }>; loading?: boolean; error?: string; resultsQuery?: string } | null>(null)
  const [saleCustomerSaving, setSaleCustomerSaving] = useState(false)
  const [saleCustomerNameForm, setSaleCustomerNameForm] = useState<{ sale: SaleRecord; name: string; phone: string } | null>(null)
  const saleCustomerSearchVersionRef = useRef(0)
  const saleCustomerGenerationRef = useRef(0)
  const saleCustomerOpenRef = useRef<number | null>(null)
  const saleCustomerSearchAbortRef = useRef<AbortController | null>(null)
  const customerModeRef = useRef(customerEditMode)
  customerModeRef.current = customerEditMode
  useEffect(() => {
    saleCustomerGenerationRef.current += 1
    saleCustomerOpenRef.current = null
    saleCustomerSearchVersionRef.current += 1
    saleCustomerSearchAbortRef.current?.abort()
    setSaleCustomerPrompt(null)
    setSaleCustomerNameForm(null)
    return () => {
      saleCustomerGenerationRef.current += 1
      saleCustomerSearchVersionRef.current += 1
      saleCustomerSearchAbortRef.current?.abort()
    }
  }, [statusSecurityScope])
  // N41: the sale whose Records float is open. Its own state rather than a
  // mode of detailSale -- the list row's Records line opens it WITHOUT opening
  // the detail modal, which is the whole point of putting the line on the row.
  const [recordsSale, setRecordsSale] = useState<SaleRecord | null>(null)
  const [showExport, setShowExport] = useState(false)
  const [showImport, setShowImport] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [bulkStatusSaving, setBulkStatusSaving] = useState('')
  const [bulkChangePrompt, setBulkChangePrompt] = useState<{ field: BulkSaleField; rows: BulkSaleChangeRow[]; sales: SaleRecord[]; sourceChoices: BulkSaleChoice[]; targetChoices: BulkSaleChoice[]; cancelledCount?: number } | null>(null)
  const [bulkFieldSaving, setBulkFieldSaving] = useState(false)
  const bulkTargetSearchVersionRef = useRef(0)
  const bulkTargetSearchTimerRef = useRef<number | null>(null)
  const bulkTargetSearchResolveRef = useRef<(() => void) | null>(null)
  useEffect(() => () => {
    if (bulkTargetSearchTimerRef.current != null) window.clearTimeout(bulkTargetSearchTimerRef.current)
    bulkTargetSearchResolveRef.current?.()
  }, [])
  const bulkFieldRetryKey = `sales.bulk-update.retry:${user?.id || 'anonymous'}`
  const bulkFieldRetryMemory = useRef<{ key: string; request: BulkSaleUpdatePayload | null } | null>(null)
  const [bulkFieldRetryRevision, setBulkFieldRetryRevision] = useState(0)
  const pendingBulkFieldRequest = useMemo(() => {
    if (bulkFieldRetryMemory.current?.key === bulkFieldRetryKey) return bulkFieldRetryMemory.current.request
    try {
      const saved = JSON.parse(sessionStorage.getItem(bulkFieldRetryKey) || 'null') as BulkSaleUpdatePayload | null
      return saved && typeof saved.client_request_id === 'string' && Array.isArray(saved.items) && saved.action ? saved : null
    } catch { return null }
  }, [bulkFieldRetryKey, bulkFieldRetryRevision])
  const savePendingBulkFieldRequest = (request: BulkSaleUpdatePayload | null) => {
    bulkFieldRetryMemory.current = { key: bulkFieldRetryKey, request }
    try { if (request) sessionStorage.setItem(bulkFieldRetryKey, JSON.stringify(request)); else sessionStorage.removeItem(bulkFieldRetryKey) } catch { /* memory fallback */ }
    setBulkFieldRetryRevision((revision) => revision + 1)
  }
  // Cancel dialog (Part 383): who is being cancelled and how the confirm
  // routes -- 'single' feeds handleStatusChange with the collected
  // reason/fee payload, 'bulk' feeds handleBulkStatusUpdate.
  const [cancelPrompt, setCancelPrompt] = useState<
    | { mode: 'single'; saleId: number; notes: string; recordHistory: boolean; label: string; stockSkipped: boolean }
    | { mode: 'bulk'; sales: SaleRecord[]; requestSales: SaleRecord[]; sourceStatus: string }
    | null
  >(null)
  const [cancelSaving, setCancelSaving] = useState(false)
  // S4-2 status confirmation: what is about to change, before it changes.
  // 'single' re-enters handleStatusChange with confirmed=true, 'bulk' does
  // the same for handleBulkStatusUpdate.
  const [statusPrompt, setStatusPrompt] = useState<
    | { mode: 'single'; saleId: number; newStatus: string; notes: string; recordHistory: boolean; label: string; fromLabel: string; movesStock: boolean; alreadySkipped: boolean; pendingResult: SingleUseResult<SaleStatusUiResult> }
    | { mode: 'bulk'; nextStatus: string; sales: SaleRecord[]; requestSales: SaleRecord[]; sourceStatus: string; label: string; fromLabel: string; mixed: boolean; movesStock: boolean; alreadySkipped: boolean }
    | null
  >(null)
  const pendingStatusResultRef = useRef<SingleUseResult<SaleStatusUiResult> | null>(null)
  const [statusConfirmSaving, setStatusConfirmSaving] = useState(false)
  const [directStatusSaving, setDirectStatusSaving] = useState(false)
  const initialPendingDirectStatus = loadPendingDirectMutationSlot<PreparedSaleStatusRequest>('sale-status', user?.id)
  const [pendingDirectStatus, setPendingDirectStatus] = useState<PendingDirectMutation<PreparedSaleStatusRequest> | null>(initialPendingDirectStatus)
  const pendingDirectStatusRef = useRef<PendingDirectMutation<PreparedSaleStatusRequest> | null>(initialPendingDirectStatus)
  const pendingStatusProblemRef = useRef<{ errorId?: string; channel?: string; code?: string } | null>(null)
  const statusActorRef = useRef(String(user?.id || ''))
  statusActorRef.current = String(user?.id || '')
  const statusRecoveryRef = useRef<{ key: string; promise: Promise<SaleStatusRecoveryResult<SaleRecord>> } | null>(null)
  useEffect(() => {
    const pending = loadPendingDirectMutationSlot<PreparedSaleStatusRequest>('sale-status', user?.id)
    pendingDirectStatusRef.current = pending
    setPendingDirectStatus(pending)
    pendingStatusProblemRef.current = null
  }, [user?.id])
  const currentPendingDirectStatus = useCallback(() => (
    pendingDirectMutationForScope(pendingDirectStatusRef.current, user?.id)
      || loadPendingDirectMutationSlot<PreparedSaleStatusRequest>('sale-status', user?.id)
  ), [user?.id])
  const activePendingDirectStatus = pendingDirectMutationForScope(pendingDirectStatus, user?.id)
    || currentPendingDirectStatus()
  const savePendingDirectStatus = useCallback((
    saleId: number | string,
    body: PreparedSaleStatusRequest | null,
    history: DirectMutationHistoryContext | null = null,
  ) => {
    const pending = savePendingDirectMutationSlot('sale-status', user?.id, saleId, body, undefined, history)
    pendingDirectStatusRef.current = pending
    setPendingDirectStatus(pending)
    if (!body) {
      dispatchResolvedSyncError(pendingStatusProblemRef.current)
      pendingStatusProblemRef.current = null
    }
  }, [user?.id])
  // Group-by dropped (user, Aug 31: "the group by seems a bit redundant
  // with the arrange by") — the list always groups by day; sorting by a
  // non-date field flattens it. Kept as a const so the grouping pipeline
  // below reads unchanged.
  const salesGroupMode: SalesGroupMode = 'time'
  // Unified sort (listSort.ts): field + direction, folded into the Filters
  // menu (Part 549), persisted per page. When the field is 'date' the
  // existing time-section pipeline runs unchanged; any other field renders
  // a flat sorted list (time grouping has no meaning under a by-total
  // ordering).
  const [salesSortSpec, setSalesSortSpec] = useState<SortSpec>(() => loadSortSpec(
    'sales:sort',
    { field: 'date', direction: 'desc' },
    SALES_SORT_FIELD_DEFS as unknown as ReadonlyArray<SortField<unknown>>,
  ))
  useEffect(() => { saveSortSpec('sales:sort', salesSortSpec) }, [salesSortSpec])
  const salesSortDirection: SortDirection = salesSortSpec.field === 'date' ? salesSortSpec.direction : 'desc'
  const [salesPage, setSalesPage] = useState(1)
  const [salesPageSize, setSalesPageSize] = useState(DEFAULT_PAGE_SIZE)
  // The query the newest loadSales call asked for (filters, sort, page). A load whose query is no longer this publishes nothing.
  const latestQueryKeyRef = useRef('')
  const loadKeyRef = useRef('')
  const [collapsedSalesSections, setCollapsedSalesSections] = useState<Set<string>>(() => new Set())
  const [historyReady, setHistoryReady] = useState(false)
  const selectAllRef = useRef<HTMLInputElement>(null)
  const loadedOnceRef = useRef(false)
  const loadRequestRef = useRef(0)
  const salesStatsRequestRef = useRef(0)
  const loadPromiseRef = useRef<Promise<void> | null>(null)
  const loadSecurityRef = useRef(statusSecurityScope)
  const loadAbortRef = useRef<AbortController | null>(null)
  // A filter/search change can arrive while the initial Sales request is
  // still in flight. Returning that older promise without scheduling the
  // newer query leaves the new text visible but only re-filters the stale
  // first page locally (historical receipts outside that page show "No data
  // found"). Products already uses the same one-slot trailing-load pattern:
  // coalesce bursts, then run once more with the latest callback/filters.
  const pendingLoadRef = useRef<PendingSalesLoad | null>(null)
  const latestLoadRef = useRef<((silent?: boolean) => Promise<void>) | null>(null)
  const loadWatchdogRef = useRef<number | undefined>(undefined)
  const statusActionRef = useRef<Set<string>>(new Set())
  const bulkStatusInFlightRef = useRef(false)
  const bulkStatusSelectionRef = useRef<BulkSaleStatusItem[]>([])
  const bulkRetryKey = `sales.bulk-status.retry:${user?.id || 'anonymous'}`
  const [bulkRetryRevision, setBulkRetryRevision] = useState(0)
  const bulkRetryMemory = useRef<{ key: string; request: BulkSaleStatusPayload | null } | null>(null)
  const pendingBulkRequest = useMemo(() => {
    if (bulkRetryMemory.current?.key === bulkRetryKey) return bulkRetryMemory.current.request
    try {
      const saved = JSON.parse(sessionStorage.getItem(bulkRetryKey) || 'null') as BulkSaleStatusPayload | null
      if (saved && typeof saved.client_request_id === 'string' && Array.isArray(saved.items) && saved.items.length > 0 && saved.items.length <= 25 && typeof saved.target_status === 'string') return saved
    } catch { /* unavailable or invalid storage: no automatic replay */ }
    return null
  }, [bulkRetryKey, bulkRetryRevision])
  const savePendingBulkRequest = (request: BulkSaleStatusPayload | null) => {
    bulkRetryMemory.current = { key: bulkRetryKey, request }
    try {
      if (request) sessionStorage.setItem(bulkRetryKey, JSON.stringify(request))
      else sessionStorage.removeItem(bulkRetryKey)
    } catch { /* retain in memory when storage is unavailable */ }
    setBulkRetryRevision(value => value + 1)
  }
  useEffect(() => {
    if (canBulkSales) return
    // Permission refreshes apply while this page stays mounted. Make every
    // already-open bulk surface inert immediately; keep unknown-outcome
    // retry bodies in session storage so an authorized operator can resume.
    bulkTargetSearchVersionRef.current += 1
    setSelectedIds(new Set<number>())
    setBulkChangePrompt(null)
    setCancelPrompt((current) => current?.mode === 'bulk' ? null : current)
    setStatusPrompt((current) => current?.mode === 'bulk' ? null : current)
  }, [canBulkSales])
  const aliveRef = useRef(true)
  const actionHistory = useActionHistory({ limit: 3, notify, enabled: historyReady, user })
  // 180ms, matching Products.tsx/POS.tsx/Inventory.tsx's shared canonical
  // debounce -- this used to be two separate values (a useDeferredValue of
  // the raw search string driving the local re-filter, plus an independent
  // hand-rolled 350ms setState-in-a-useEffect debounce driving the server
  // fetch below), which produced the same "renders incrementally / narrows
  // then gets replaced" symptom Part 107 fixed on Products/POS: the local
  // list narrowed on ~every keystroke while the server response that
  // actually replaced it landed on a completely different, longer cadence.
  // One debounced value for both call sites closes that gap here too.
  const debouncedSearch = useDebouncedValue(search, 180)
  const salesSearchTooShort = isProductSearchTooShort(debouncedSearch)
  const lastSalesSearchRef = useRef('')
  const effectiveSalesSearch = useMemo(() => {
    if (isProductSearchTooShort(debouncedSearch)) return lastSalesSearchRef.current
    lastSalesSearchRef.current = debouncedSearch
    return debouncedSearch
  }, [debouncedSearch])
  // Sales organize by DAY always (user, Aug 30: "for date in sales …
  // do date by year month and day") — the day label is the full
  // dd/mm/yyyy, so year+month+day all read off every section header
  // instead of the old bare-year buckets.
  const timeGroupingMode = 'day' as const
  // AppContext uses the normalized role + user permission map. Raw user-only
  // permissions miss custom roles carrying all:true and wrongly expire edits.
  const isAdmin = isAdminControlUser(user)

  const cleanFallback = useCallback((fallbackEn: string, fallbackKm?: string) => {
    const candidate = fallbackKm || fallbackEn
    return isBrokenLocalizedString(String(candidate || '')) ? fallbackEn : candidate
  }, [])
  const translateOr = useCallback((key: string, fallbackEn: string, fallbackKm = fallbackEn) => {
    const value = t(key)
    if (value && value !== key) return value
    return settings?.language === 'km' ? cleanFallback(fallbackEn, fallbackKm) : fallbackEn
  }, [cleanFallback, settings?.language, t])
  const { askToConfirm, confirmDialog } = useConfirmDialog(t)
  // One question for every "Discard retry" on this page (direct status, bulk
  // status, bulk field, customer and customer-name retries).
  const confirmDiscardRetry = useCallback(() => askToConfirm({
    title: translateOr('sale_bulk_discard', 'Discard retry'),
    message: translateOr('sale_bulk_discard_warning', 'Discard this retry? The previous change may already have succeeded. Check sales and history before starting another request.'),
    confirmLabel: translateOr('sale_bulk_discard', 'Discard retry'),
    danger: true,
  }), [askToConfirm, translateOr])
  // The Worker answers 409 money_precision_invalid_rate when a sale has no
  // usable exchange rate of its own (owner rule, 24 Sep 2026: a sale keeps its
  // own rate and is never handed today's). Settle, add items and amend all say
  // so in the shop's language instead of the raw code.
  const saleInvalidRateMessage = (error: unknown): string | null =>
    (error as { code?: unknown } | null)?.code === 'money_precision_invalid_rate'
      ? translateOr('sale_invalid_own_rate', 'This sale has no exchange rate of its own, so it can\'t be settled or changed here. Contact an admin.', 'ការលក់នេះមិនមានអត្រាប្តូរប្រាក់ផ្ទាល់ខ្លួនទេ ដូច្នេះមិនអាចទូទាត់ ឬកែប្រែនៅទីនេះបានទេ។ សូមទាក់ទងអ្នកគ្រប់គ្រង។')
      : null
  // The list, its unbounded stats aggregate, and the strip all read this ONE
  // range now — so the receipts shown, the footer count, and the strip cards
  // always describe the same window.
  const salesDateRange = useMemo(() => {
    const startDate = String(stripRange.startDate || '').trim()
    const endDate = String(stripRange.endDate || '').trim()
    const startTime = String(stripRange.startTime || '').trim()
    const endTime = String(stripRange.endTime || '').trim()
    const out: { startDate?: string; endDate?: string; startTime?: string; endTime?: string } = {}
    if (startDate) out.startDate = startDate
    if (endDate) out.endDate = endDate
    if (/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(startTime) && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(endTime)) {
      out.startTime = startTime
      out.endTime = endTime
    }
    return out
  }, [stripRange.endDate, stripRange.endTime, stripRange.startDate, stripRange.startTime])

  // A link to one sale reads it by id (an indexed lookup) instead of running its receipt number as an all-time text search.
  const focusSaleId = activeSalesFocusId(salesFocus, search, effectiveSalesSearch, salesDateRange)
  // Editing the search (past the debounce lag) or picking dates ends the focus for good: typing the same receipt again is then a fresh search.
  useSettleSalesFocus(salesFocus, setSalesFocus, search, effectiveSalesSearch, salesDateRange)
  const salesFilterParams = useMemo(() => ({
    ...(isAdmin && userFilter !== 'all' ? { userId: userFilter } : {}),
    ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
    ...(focusSaleId ? { id: focusSaleId } : effectiveSalesSearch ? { search: effectiveSalesSearch } : {}),
    ...salesDateRange,
  }), [isAdmin, userFilter, statusFilter, effectiveSalesSearch, focusSaleId, salesDateRange])
  const salesReadAuthority = captureActorReadScope('sales').authority
  const salesPageParams = useMemo(() => ({
    ...salesFilterParams, page: salesPage, limit: salesPageSize,
    sortBy: salesSortSpec.field, sortDir: salesSortSpec.direction,
  }), [salesFilterParams, salesPage, salesPageSize, salesSortSpec.field, salesSortSpec.direction])
  const salesPageScope = JSON.stringify([statusSecurityScope, salesReadAuthority, salesPageParams])
  const salesPageRowsRef = useRef<{
    scope: string; count: number; readScope: ReturnType<typeof captureActorReadScope>
  } | null>(null)
  const isPageShown = salesPageRowsRef.current?.scope === salesPageScope && isActorReadScopeCurrent(salesPageRowsRef.current.readScope, false)
  const searched = useSearchedTotals({
    filter: JSON.stringify([statusSecurityScope, salesReadAuthority, salesFilterParams]), isSearch: 'search' in salesFilterParams, page: salesPage, pageSize: salesPageSize,
    rows: isPageShown ? sales : null, failed: Boolean(loadError),
  })
  // The sales that were found meet every filter already: their numbers alone say it all.
  const salesStatsParams = useMemo(() => searched.ids ? { id: searched.ids } : salesFilterParams, [salesFilterParams, searched.ids])
  const salesStatsScope = JSON.stringify([statusSecurityScope, salesReadAuthority, salesStatsParams])
  const salesStatsScopeRef = useRef(salesStatsScope)
  const salesStatsAbortRef = useRef<AbortController | null>(null)
  salesStatsScopeRef.current = salesStatsScope
  const [salesStatsRead, setSalesStatsRead] = useState<{
    scope: string; readScope: ReturnType<typeof captureActorReadScope>
    status: 'loading' | 'ready' | 'error'; value: SalesStatsResult | null; pausedUntil?: string
  } | null>(null)
  const currentSalesStatsRead = isActive && authReady && canViewSales && salesStatsRead?.scope === salesStatsScope
    && isActorReadScopeCurrent(salesStatsRead.readScope, false) ? salesStatsRead : null
  const salesStats = currentSalesStatsRead?.status === 'ready' && isActorReadScopeCurrent(currentSalesStatsRead.readScope, false)
    ? currentSalesStatsRead.value : null
  // Totals that pause near the daily limit are no failure: the list is loaded, and the banner says until when.
  const salesStatsError = (currentSalesStatsRead?.status === 'error' && !currentSalesStatsRead.pausedUntil)
    || (currentSalesStatsRead?.status === 'ready' && salesStats === null)
    ? translateOr('sales_load_failed', 'Sales not loaded') : null
  const salesReadError = loadError || salesStatsError

  const clearLoadWatchdog = useCallback(() => {
    window.clearTimeout(loadWatchdogRef.current)
    loadWatchdogRef.current = undefined
  }, [])

  const loadSales = useCallback(async (silent = false): Promise<void> => {
    const requestSecurity = statusSecurityScope
    if (requestSecurity !== statusSecurityRef.current) return
    // A closure an async handler kept from before a filter change reads with the newest filters, never its own old ones.
    const newestLoad = latestLoadRef.current
    if (newestLoad && newestLoad !== loadSales) return newestLoad(silent)
    if (loadSecurityRef.current !== requestSecurity) {
      // Detach the prior authority's read before coalescing. Its finally must
      // not consume this scope's queue or clear its watchdog.
      loadSecurityRef.current = requestSecurity
      loadAbortRef.current?.abort()
      loadAbortRef.current = null
      invalidateTrackedRequest(loadRequestRef)
      loadPromiseRef.current = null
      pendingLoadRef.current = null
      clearLoadWatchdog()
    }
    if (!authReady || !canViewSales) { setLoading(false); return }
    const params = salesPageParams
    // The query generation: viewer authority, every filter, the sort and the page.
    const queryKey = salesPageScope
    latestQueryKeyRef.current = queryKey
    // A different query supersedes the read in flight: stop its request now. It publishes nothing; the queued load reads this query.
    if (loadPromiseRef.current) {
      if (loadKeyRef.current !== queryKey) loadAbortRef.current?.abort()
      const pending = pendingLoadRef.current || { silent: true }
      pending.silent = pending.silent && silent
      pendingLoadRef.current = pending
      return loadPromiseRef.current
    }
    loadKeyRef.current = queryKey
    const pageReadScope = captureActorReadScope('sales:get')
    const requestId = beginTrackedRequest(loadRequestRef)
    const controller = new AbortController()
    loadAbortRef.current = controller
    let completedSuccessfully = false
    let superseded = false
    const isLatestQuery = () => latestQueryKeyRef.current === queryKey
    const isOwnRequest = () => aliveRef.current && requestSecurity === statusSecurityRef.current && isTrackedRequestCurrent(loadRequestRef, requestId)
    const isCurrent = () => isOwnRequest() && isLatestQuery()
    const cancelledElsewhere = (error: unknown) => (error as { name?: unknown } | null)?.name === 'AbortError'
    // The rows, and the ref the row-patch handlers read, change in the same step.
    const publishRows = (rows: SaleRecord[]) => {
      salesRef.current = rows
      salesPageRowsRef.current = { scope: queryKey, count: rows.length, readScope: pageReadScope }
      setSales(rows)
      loadedOnceRef.current = true
    }
    const promise = (async () => {
      if (!silent && aliveRef.current) {
        setLoading(true)
        setLoadError(null)
        clearLoadWatchdog()
        if (!loadedOnceRef.current) {
          loadWatchdogRef.current = window.setTimeout(() => {
            if (!aliveRef.current || requestSecurity !== statusSecurityRef.current || !isTrackedRequestCurrent(loadRequestRef, requestId)) return
            setLoadError(translateOr('sales_load_slow', 'Sales are taking longer than expected. Tap Refresh or revisit the page in a moment.'))
          }, 15000)
        }
      }
      try {
        const readPage = () => withLoaderTimeout(
          () => fetchSales(params, { signal: controller.signal }),
          'Sales',
          SALES_LIST_REQUEST_TIMEOUT_MS,
        )
        const result = await readPage().catch((error) => {
          if (controller.signal.aborted || !cancelledElsewhere(error)) throw error
          return readPage() // cancelled by a call that shared this read, not a failure: read once more, as the totals do
        })
        if (!isCurrent()) { superseded = isOwnRequest(); return }
        const rows = normalizeSaleRows(result)
        if (rows.length || Array.isArray(result)) {
          // The page read replaces the page shown, never merges into it: a refresh equals a fresh load of this page, so a
          // sale that left the filter goes and the order is the server's for the active sort.
          publishRows(rows)
          setLoadError(null)
          completedSuccessfully = true
        }
      } catch (error) {
        // This read was aborted because a newer query superseded it. That holds even when the user has since come back to
        // this same query (A -> B -> A): the abort is a hand-over, never a failure, and the queued load reads the query now.
        if (controller.signal.aborted) { superseded = isOwnRequest(); return }
        if (!isCurrent()) { superseded = isOwnRequest() && !isLatestQuery(); return }
        console.error('[Sales] load failed:', getErrorMessage(error, 'Unknown sales load error'))
        if (!silent && !loadedOnceRef.current) {
          const notLoaded = translateOr('sales_load_failed', 'Sales not loaded')
          setLoadError(cancelledElsewhere(error) ? notLoaded : getErrorMessage(error, notLoaded))
        } else if (!silent) {
          setLoadError(translateOr('sales_refresh_failed', 'Sales could not refresh right now. Showing the latest loaded data.'))
        }
      } finally {
        // Ends a retry that is still in flight when the one page-level
        // deadline wins. apiFetch forwards this signal to the real fetch, so
        // a timed-out request cannot keep running and later refill the cache.
        controller.abort()
        if (loadAbortRef.current === controller) {
          loadAbortRef.current = null
          clearLoadWatchdog()
        }
        // A superseded read leaves the spinner to the load that replaces it.
        if (!silent && !superseded && aliveRef.current && requestSecurity === statusSecurityRef.current && isTrackedRequestCurrent(loadRequestRef, requestId)) {
          setLoading(false)
        }
      }
    })()
    const wrappedPromise = promise.finally(() => {
      if (loadPromiseRef.current !== wrappedPromise) return
      loadPromiseRef.current = null
      // A superseded read always hands over to the query that replaced it, and a foreground read hands its spinner over too.
      const pending = resolvePendingSalesLoad(pendingLoadRef.current, completedSuccessfully || superseded)
      if (pending && superseded && !silent) pending.silent = false
      // Always consume a queued automatic load. On failure, the visible Retry
      // action starts one deliberate request with the latest filters instead.
      pendingLoadRef.current = null
      if (pending && requestSecurity === statusSecurityRef.current) {
        queueMicrotask(() => {
          if (requestSecurity !== statusSecurityRef.current) return
          const nextLoad = latestLoadRef.current || loadSales
          nextLoad(Boolean(pending.silent)).catch(() => {})
        })
      }
    })
    loadPromiseRef.current = wrappedPromise
    return wrappedPromise
  }, [authReady, canViewSales, statusSecurityScope, clearLoadWatchdog, salesPageParams, salesPageScope, translateOr])

  useEffect(() => {
    latestLoadRef.current = loadSales
  }, [loadSales])

  // Unbounded revenue/count aggregate (see routes/sales.ts's /stats) --
  // `sales` above is capped at the list endpoint's page limit, so the
  // header figures below read from this instead of reducing over `sales`
  // directly once a filtered range has more matching rows than that cap.
  // Z3a: the summary aggregate must refresh whenever a sale's status changes,
  // not only when a filter changes. Extracted into a callable so the sync
  // effect below (fired on 'sales'/'returns' events, which every status
  // mutation + return dispatches) can refetch it in lockstep with the row
  // list -- previously it went stale (a cancelled sale kept counting toward
  // the "N sales | $revenue" header until a filter change forced a refetch).
  const loadSalesStats = useCallback(async (reread = false): Promise<void> => {
    const requestSecurity = statusSecurityScope
    const requestScope = salesStatsScope
    if (!isActive || !authReady || !canViewSales || requestSecurity !== statusSecurityRef.current || requestScope !== salesStatsScopeRef.current) return
    const readScope = captureActorReadScope('sales:stats')
    const requestId = beginTrackedRequest(salesStatsRequestRef)
    salesStatsAbortRef.current?.abort()
    const controller = new AbortController()
    salesStatsAbortRef.current = controller
    setSalesStatsRead({ scope: requestScope, readScope, status: 'loading', value: null })
    const isCurrentRequest = () => aliveRef.current && requestSecurity === statusSecurityRef.current
      && requestScope === salesStatsScopeRef.current && isTrackedRequestCurrent(salesStatsRequestRef, requestId)
    try {
      const result = await fetchSalesStats(salesStatsParams, { signal: controller.signal, timeoutMs: SALES_LIST_REQUEST_TIMEOUT_MS })
      if (!isCurrentRequest()) return
      assertActorReadScope(readScope, false) // same actor is enough: a revision bump mid-read only means the cache was cleared, not that the answer is another account's
      const value = requireSalesStatsResult(result)
      setSalesStatsRead({ scope: requestScope, readScope, status: 'ready', value })
    } catch (error) {
      if (!isCurrentRequest() || !isActorReadScopeCurrent(readScope, false)) return
      if (!reread && !controller.signal.aborted && (error as { name?: unknown } | null)?.name === 'AbortError') return loadSalesStats(true) // cancelled by a call that shared this read, not a failure: read once more
      setSalesStatsRead({ scope: requestScope, readScope: captureActorReadScope('sales:stats'), status: 'error', value: null, pausedUntil: pausedUntilOf(error) })
    } finally {
      if (salesStatsAbortRef.current === controller) salesStatsAbortRef.current = null
    }
  }, [authReady, canViewSales, statusSecurityScope, salesStatsScope, salesStatsParams, isActive])

  const retrySalesReads = useCallback(() => {
    void loadSales(false)
    void loadSalesStats()
  }, [loadSales, loadSalesStats])

  useEffect(() => {
    if (searched.wait) return
    if (searched.ids === '') setSalesStatsRead({ scope: salesStatsScope, readScope: captureActorReadScope('sales:stats'), status: 'ready', value: NO_SALES_FOUND })
    else void loadSalesStats()
  }, [loadSalesStats, salesStatsScope, searched.ids, searched.wait])

  // The foldable stats strip (shared StatsStrip): range-scoped figures with
  // per-card breakdowns. Only the period is shared with the list: search,
  // status and cashier filters do not scope these endpoints.
  type SalesStripPayload = {
    totals?: Record<string, number>
    by_payment?: Array<{ payment_method?: string; tx_count?: number; collected_usd?: number; total_usd?: number }>
    by_status?: Array<{ sale_status?: string; count?: number; total_usd?: number }>
    returns?: { count?: number; refund_usd?: number }
  }
  type FeesStripPayload = {
    totals?: { count?: number; amount_usd?: number; amount_khr?: number }
    by_type?: Array<{ fee_type?: string; count?: number; amount_usd?: number; amount_khr?: number }>
  }
  const stripScopeKey = JSON.stringify([
    stripRange.startDate, stripRange.endDate, stripRange.startTime, stripRange.endTime,
    isActive, user?.id, user?.username, user?.role_code, user?.permissions,
    getPermissionTier('sales'), getPermissionTier('fees'), canViewSales, canViewFees,
  ])
  // A new identity also distinguishes A -> B -> A; matching old date strings
  // alone must not resurrect results from an earlier user/activity lifetime.
  const stripScope = useMemo(() => ({ key: stripScopeKey }), [stripScopeKey])
  const stripScopeRef = useRef<typeof stripScope | null>(stripScope)
  stripScopeRef.current = stripScope
  const [stripSnapshot, setStripSnapshot] = useState<{
    scope: typeof stripScope
    status: 'loading' | 'ready' | 'error'
    data: SalesStripPayload | null
    fees: FeesStripPayload | null
    pausedUntil?: string
  } | null>(null)
  const stripRequestRef = useRef(0)
  const stripAvailable = isActive && !!user && canViewSales
  const stripHasRange = !!stripRange.startDate && !!stripRange.endDate
  const stripStatus = !stripAvailable ? 'unavailable'
    : !stripHasRange ? 'no-range'
      : stripSnapshot?.scope === stripScope ? stripSnapshot.status : 'loading'
  // Mask on render, before effects/cleanup run, including open card details.
  const stripData = stripStatus === 'ready' ? stripSnapshot?.data : null
  const feeStripData = stripStatus === 'ready' ? stripSnapshot?.fees : null
  const stripLoading = stripStatus === 'loading'
  const stripPausedUntil = stripStatus === 'error' ? stripSnapshot?.pausedUntil : ''
  const loadStatsStrip = useCallback(async (): Promise<void> => {
    if (!stripAvailable || !stripHasRange || stripScopeRef.current !== stripScope) return
    const requestId = beginTrackedRequest(stripRequestRef)
    const isCurrent = () => stripScopeRef.current === stripScope && isTrackedRequestCurrent(stripRequestRef, requestId)
    setStripSnapshot({ scope: stripScope, status: 'loading', data: null, fees: null })
    try {
      const [result, fees] = await withLoaderTimeout(() => Promise.all([
        getSalesStatsStrip({
          startDate: stripRange.startDate,
          endDate: stripRange.endDate,
          startTime: stripRange.startTime,
          endTime: stripRange.endTime,
        }),
        canViewFees
          ? getFeesReport({ startDate: stripRange.startDate, endDate: stripRange.endDate })
          : Promise.resolve(null),
      ]), 'Sales period statistics')
      if (!isCurrent()) return
      // A null transport fallback/missing aggregate is unavailable, not a
      // successful zero-sales period. Both reports return totals on empty days.
      const data = result as SalesStripPayload | null
      const feeData = fees as FeesStripPayload | null
      if (!data?.totals || (canViewFees && !feeData?.totals)) throw new Error('Missing period totals')
      setStripSnapshot({ scope: stripScope, status: 'ready', data, fees: feeData })
    } catch (error) {
      if (!isCurrent()) return
      setStripSnapshot({ scope: stripScope, status: 'error', data: null, fees: null, pausedUntil: pausedUntilOf(error) })
    }
  }, [canViewFees, stripAvailable, stripHasRange, stripScope, stripRange.endDate, stripRange.endTime, stripRange.startDate, stripRange.startTime])
  // The pause is over: the totals it held back are read, without a tap.
  const totalsPaused = Boolean(stripPausedUntil || currentSalesStatsRead?.pausedUntil)
  useEffect(() => {
    if (!totalsPaused) return undefined
    const readAgain = (event: Event) => {
      if ((event as CustomEvent<{ active?: boolean }>).detail?.active) return
      void loadSalesStats()
      void loadStatsStrip()
    }
    window.addEventListener(READ_BUDGET_EVENT, readAgain)
    return () => window.removeEventListener(READ_BUDGET_EVENT, readAgain)
  }, [totalsPaused, loadSalesStats, loadStatsStrip])
  useEffect(() => {
    stripScopeRef.current = stripScope
    void loadStatsStrip()
    return () => {
      invalidateTrackedRequest(stripRequestRef)
      if (stripScopeRef.current === stripScope) stripScopeRef.current = null
    }
  }, [loadStatsStrip, stripScope])

  useEffect(() => {
    if (!isActive) {
      setHistoryReady(false)
      clearLoadWatchdog()
      loadAbortRef.current?.abort()
      loadAbortRef.current = null
      invalidateTrackedRequest(loadRequestRef)
      invalidateTrackedRequest(salesStatsRequestRef)
      salesStatsAbortRef.current?.abort()
      salesStatsAbortRef.current = null
      loadPromiseRef.current = null
      pendingLoadRef.current = null
      setLoading(false)
      return
    }
    aliveRef.current = true
    // Entering Sales or changing a visible filter is an active user read.
    // Keep already loaded rows on failure, but do not hide that failure behind
    // a silent refresh: the existing error surface includes the Retry action.
    loadSales(false)
  }, [clearLoadWatchdog, isActive, loadSales])

  useEffect(() => {
    if (!isActive) {
      setHistoryReady(false)
      return undefined
    }
    if (!loadedOnceRef.current || loading) return undefined
    setHistoryReady(true)
    return undefined
  }, [isActive, loading])

  const runSalesReloadRef = useRef<(plan: SalesReloadPlan) => void>(() => {})
  runSalesReloadRef.current = (plan) => {
    if (!isActive) return
    if (plan.userOptions) setUserOptionsLoaded(false)
    if (plan.rowsAndTotals) {
      void loadSales(true)
      if (searched.ids !== '') void loadSalesStats() // Z3a: the header totals reload in lockstep with the rows; a search that found nothing has totals again when the list finds something
    }
    if (plan.strip) void loadStatsStrip()
  }
  const salesReloadRef = useRef<ReturnType<typeof createSalesReloadCoalescer> | null>(null)
  useEffect(() => {
    const coalescer = createSalesReloadCoalescer(
      { setTimeout: (callback, ms) => window.setTimeout(callback, ms), clearTimeout: (timer) => window.clearTimeout(timer), now: () => Date.now() },
      (plan) => runSalesReloadRef.current(plan),
    )
    salesReloadRef.current = coalescer
    return () => { coalescer.dispose(); salesReloadRef.current = null }
  }, [])
  useEffect(() => {
    // React to each sync event once. This effect also re-runs whenever loadSales changes (every filter, date, sort or
    // page change); without this guard each of those re-sent the LAST event as a second, silent read right behind the
    // foreground one. An event that lands while Sales is hidden is covered by the read that runs when it is shown again.
    const syncKey = syncChannel?.channel ? `${syncChannel.channel}:${String(syncChannel.ts ?? '')}` : ''
    if (!syncKey || handledSyncRef.current === syncKey) return
    handledSyncRef.current = syncKey
    if (!isActive || !syncChannel?.channel) return
    // Sales rows/reports expose current linked customer, courier, cashier and
    // product metadata in addition to immutable receipt snapshots. Those
    // reference routes broadcast their own channels, so refresh on the full
    // dependency set instead of waiting for the next sale mutation.
    salesReloadRef.current?.note({ channel: syncChannel.channel, source: syncChannel.source })
  }, [isActive, syncChannel?.channel, syncChannel?.ts, syncChannel?.source])
  useEffect(() => {
    if (!isActive || !isAdmin || !salesFiltersOpen || userOptionsLoaded) return
    let cancelled = false
    withLoaderTimeout(() => fetchUsers(), 'Sales user filters', SALES_USER_OPTIONS_TIMEOUT_MS)
      .then((rows) => {
        if (cancelled) return
        setUserOptions(normalizeUserOptions(rows))
        setUserOptionsLoaded(true)
      })
      .catch(() => {
        if (cancelled) return
        setUserOptionsLoaded(false)
      })
    return () => {
      cancelled = true
    }
  }, [isActive, isAdmin, salesFiltersOpen, userOptionsLoaded])
  useEffect(() => () => {
    pendingStatusResultRef.current?.settle(false)
    pendingStatusResultRef.current = null
    aliveRef.current = false
    clearLoadWatchdog()
    loadAbortRef.current?.abort()
    loadAbortRef.current = null
    invalidateTrackedRequest(loadRequestRef)
    invalidateTrackedRequest(salesStatsRequestRef)
    loadPromiseRef.current = null
    pendingLoadRef.current = null
  }, [clearLoadWatchdog])

  const runSaleStatusMutation = useCallback((saleId: number | string, request: PreparedSaleStatusRequest) => (
    withLoaderTimeout(
      () => getSalesApi().submitSaleStatusRequest(saleId, request),
      'Update sale status',
      SALES_STATUS_MUTATION_TIMEOUT_MS,
    )
  ), [])

  const readAuthoritativeSale = useCallback(async (saleId: number, accept: (sale: SaleRecord) => boolean = () => true): Promise<SaleRecord | null> => {
    // A just-committed D1 write can be briefly hidden behind an edge/read
    // retry. Probe a few times before declaring the outcome unresolved; each
    // request has a unique cache key and remains bounded below the write
    // deadline, so this cannot turn a failed action into an unbounded spinner.
    return readCommittedMutationState(async () => {
        const payload = await getAuthoritativeSale(saleId)
        return normalizeSaleRows(payload).find((entry) => Number(entry?.id || 0) === saleId) || null
      }, accept, (attempt) => new Promise((resolve) => window.setTimeout(resolve, 250 * (attempt + 1))))
  }, [])

  const refreshCommittedLineSale = async (saleId: number, committedVersion: unknown, security: string): Promise<void> => {
    const isCurrent = () => aliveRef.current && statusSecurityRef.current === security
    if (!isCurrent()) return
    const version = typeof committedVersion === 'string' ? committedVersion : ''
    setLineRefreshGate({ saleId, version, security })
    const fresh = await readAuthoritativeSale(saleId, row => mutationVersionAtLeast(row.updated_at, version)).catch(() => null)
    if (!isCurrent() || !fresh) return
    const replace = (row: SaleRecord | null) => Number(row?.id) === saleId && mutationVersionAtLeast(fresh.updated_at, row?.updated_at) ? fresh : row
    salesRef.current = salesRef.current.map(row => replace(row) || row)
    setSales(salesRef.current)
    setDetailSale(replace)
    setSelectedSale(replace)
    setLineRefreshGate(current => current?.saleId === saleId && current.version === version && current.security === security ? null : current)
  }

  const resolveUnknownSaleWrite = useCallback(async (
    saleId: number,
    request: PreparedSaleStatusRequest | SaleAmendmentRequest,
    kind: 'status' | 'amendment',
    error: unknown,
  ): Promise<boolean> => {
    const requestSecurity = statusSecurityRef.current
    const receipt = kind === 'status' ? await reconcileDirectMutationReceipt(
      () => getSaleStatusReceipt(saleId, request as PreparedSaleStatusRequest),
      (attempt) => new Promise((resolve) => window.setTimeout(resolve, 250 * (attempt + 1))),
    ) : await reconcileDirectMutationReceipt(
      () => getSaleLineReceipt(saleId, 'amendment', { ...request }),
      (attempt) => new Promise((resolve) => window.setTimeout(resolve, 250 * (attempt + 1))),
    )
    // Receipt identity proves the request, while the fresh row drives display.
    // Never acknowledge a request from status/payment field coincidence.
    const current = receipt
      ? await readAuthoritativeSale(saleId, (row) => mutationVersionAtLeast(row.updated_at, receipt.updated_at))
      : null
    const applied = !!receipt && !!current
    if (!applied || requestSecurity !== statusSecurityRef.current) return false
    const unknown = error as { syncErrorId?: string; syncErrorChannel?: string; code?: string }
    // Dismiss only the error attached to this exact request. A later error
    // from another sale or section remains visible.
    dispatchResolvedSyncError({
      errorId: unknown.syncErrorId,
      channel: unknown.syncErrorChannel || (kind === 'status' ? 'sales:updateStatus' : 'sales:amendment'),
      code: unknown.code || 'write_outcome_unknown',
    })
    await loadSales(true)
    if (requestSecurity !== statusSecurityRef.current) return false
    if (current) {
      salesRef.current = salesRef.current.map((row) => Number(row.id) === saleId ? current : row)
      setSales(salesRef.current)
      setDetailSale((row) => Number(row?.id) === saleId ? current : row)
    }
    void loadSalesStats()
    actionHistory.refreshServerItems()
    emitOwnSalesSync('inventory')
    emitOwnSalesSync('products')
    emitOwnSalesSync('sales')
    return true
  }, [actionHistory, loadSales, loadSalesStats, readAuthoritativeSale])

  const reconcilePendingStatus = useCallback((pending: PendingDirectMutation<PreparedSaleStatusRequest>): Promise<SaleStatusRecoveryResult<SaleRecord>> => {
    const requestSecurity = statusSecurityRef.current
    const key = `${requestSecurity}:${pending.actorId}:${pending.entityId}:${pending.body.client_request_id}`
    if (statusRecoveryRef.current?.key === key) return statusRecoveryRef.current.promise
    const isCurrent = () => {
      const current = pendingDirectStatusRef.current
      return aliveRef.current && statusActorRef.current === pending.actorId
        && statusSecurityRef.current === requestSecurity
        && current?.actorId === pending.actorId && current.entityId === pending.entityId
        && current.body.client_request_id === pending.body.client_request_id
    }
    const promise = recoverSaleStatus<SaleRecord>({
      isCurrent,
      readReceipt: () => getSaleStatusReceipt(pending.entityId, pending.body),
      readSale: async () => normalizeSaleRows(await getAuthoritativeSale(pending.entityId))
        .find((row) => String(row.id) === pending.entityId) || null,
    }).then((result) => {
      if (!isCurrent()) return { state: 'superseded' } as const
      if (result.state === 'recovered') {
        const fresh = result.sale
        salesRef.current = salesRef.current.map((row) => String(row.id) === pending.entityId ? fresh : row)
        setSales(salesRef.current)
        setDetailSale((row) => String(row?.id) === pending.entityId ? fresh : row)
        savePendingDirectStatus(pending.entityId, null)
        // The row was patched in place above, which leaves it in a list its new status may no longer belong to. The 'sales'
        // echo below is tagged as this page's own, and the coalescer reloads only the strip for those, so the list
        // re-filters here, with the totals, exactly as the unknown-outcome branch above does.
        void loadSales(true)
        void loadSalesStats()
        void actionHistory.refreshServerItems()
        emitOwnSalesSync('sales')
        emitOwnSalesSync('inventory')
      }
      return result
    }).finally(() => {
      if (statusRecoveryRef.current?.promise === promise) statusRecoveryRef.current = null
    })
    statusRecoveryRef.current = { key, promise }
    return promise
  }, [savePendingDirectStatus, loadSales, loadSalesStats, actionHistory])

  // Reopening Sales or a receipt checks the retained operation without sending
  // another write. Missing proof leaves the existing retry card actionable.
  useEffect(() => {
    if (!isActive || !authReady || statusActionRef.current.size > 0) return
    const pending = currentPendingDirectStatus()
    if (pending) void reconcilePendingStatus(pending).catch(() => {})
    // Trigger only on navigation/identity, not on pending state created by an
    // active mutation or on incidental callback identity changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive, statusSecurityScope, detailSale?.id])

  // `extra` carries the full reviewed tender snapshot when SaleDetailModal
  // settles an awaiting-payment sale. That write returns a durable server
  // history row; ordinary status changes keep the local reversible entry.
  const handleStatusChange = async (
    saleId: number | string,
    newStatus: string,
    notes = '',
    recordHistory = true,
    extra: SaleCancelPayload | Record<string, unknown> | null = null,
    confirmed = false,
    preparedRetryInput: PreparedSaleStatusRequest | null = null,
    historyContext: DirectMutationHistoryContext | null = null,
  ): Promise<SaleStatusUiResult> => {
    const requestSecurity = statusSecurityScope
    if (!authReady || requestSecurity !== statusSecurityRef.current) return false
    // View-only (Part 557): status changes are Full-Access only. The backend
    // already refuses these through sales.status, so this matching client
    // guard also honors a Full role whose one action was switched off.
    if (!canChangeSaleStatus) {
      notify?.(translateOr('perm_view_only_action', 'View only: you do not have permission to change sales.'), 'error')
      return false
    }
    const numericId = Number(saleId)
    if (!Number.isFinite(numericId)) return false
    const storedPending = currentPendingDirectStatus()
    const storedHistoryMatches = !!historyContext
      && storedPending?.history?.entryId === historyContext.entryId
      && storedPending.history.direction === historyContext.direction
    const preparedRetry = preparedRetryInput || (storedHistoryMatches ? storedPending?.body || null : null)
    if (storedPending && !preparedRetry) {
      // The inline pending-retry card is already visible above the list. A
      // second red toast used to repeat the same message over the settlement
      // modal (the screenshot reported as "ERR A previous request...").
      // Keep the write frozen, but let that one persistent card be the only
      // instruction so it cannot be mistaken for a second failed request.
      return false
    }
    const previousSale = salesRef.current.find((entry) => Number(entry?.id || 0) === numericId)
    // The shown status: Mark delivered moves Awaiting Delivery to Completed, and Undo puts the delivery back.
    const previousStatus = previousSale ? saleStatusDisplay(previousSale).status : 'completed'
    // Cancelling needs its reason (+ optional lost fee) -- the backend
    // refuses without one. First entry opens the dialog; the dialog calls
    // back in with `extra` filled. Undo (recordHistory=false, back to the
    // previous status) is an UN-cancel and needs no reason; redo carries
    // the original extra through its closure.
    if (newStatus === 'cancelled' && previousStatus !== 'cancelled' && !extra && !preparedRetry) {
      setCancelPrompt({
        mode: 'single',
        saleId: numericId,
        notes,
        recordHistory,
        label: String(previousSale?.receipt_number || `#${numericId}`),
        stockSkipped: Number(previousSale?.stock_skipped || 0) === 1,
      })
      return false
    }
    // S4-2: the confirmation is a real dialog now, not window.confirm --
    // it has to show the old status and the new one. Same shape as the
    // cancel prompt above: first entry opens it and keeps the caller's promise pending,
    // then the dialog resolves that same request with the confirmed write's
    // result. This is how an open detail receives the authoritative updated_at
    // for a following payment write. An undo/redo replay (recordHistory=false)
    // and the already-collected cancel payload skip the dialog, exactly as
    // the old window.confirm did.
    if (recordHistory && !extra && !confirmed) {
      const pendingResult = createSingleUseResult<SaleStatusUiResult>()
      const replacedResult = pendingStatusResultRef.current
      pendingStatusResultRef.current = pendingResult
      replacedResult?.settle(false)
      setStatusPrompt({
        mode: 'single',
        saleId: numericId,
        newStatus,
        notes,
        recordHistory,
        label: String(previousSale?.receipt_number || `#${numericId}`),
        fromLabel: getStatusLabel(previousStatus, t),
        movesStock: transitionMovesStock(previousStatus, newStatus),
        alreadySkipped: Number(previousSale?.stock_skipped || 0) === 1,
        pendingResult,
      })
      return await pendingResult.promise
    }
    const actionKey = String(numericId)
    if (!beginKeyedAction(statusActionRef, actionKey)) return false
    setDirectStatusSaving(true)
    // A retry is allowed to come from the durable pending slot, so the
    // settlement shape must be detected from the frozen request too. The old
    // check only looked at `extra`; a retried payment was therefore treated
    // as a plain status change and silently dropped its tender rows.
    const isSettlementRequest = Array.isArray((extra as { payment_details?: unknown } | null)?.payment_details)
      || Array.isArray((preparedRetry as { payment_details?: unknown } | null)?.payment_details)
    let attemptedRequest: PreparedSaleStatusRequest | null = preparedRetry || null
    try {
      const preparedRequest = preparedRetry || freezeDirectMutationBody(await getSalesApi().prepareSaleStatusRequest(
        saleId,
        newStatus,
        isSettlementRequest ? undefined : notes,
        {
          ...(extra || {}),
          ...(previousSale?.updated_at && !(extra as { expected_updated_at?: unknown } | null)?.expected_updated_at
            ? { expected_updated_at: previousSale.updated_at }
            : {}),
        },
      ))
      if (requestSecurity !== statusSecurityRef.current) return false
      attemptedRequest = preparedRequest
      // Persist the exact frozen body before the network call for BOTH plain
      // status changes and payment settlements. If the edge times out after
      // the batch commits, the Sales page can tell the operator to check the
      // sale/Records and retry the same idempotent request.
      if (!preparedRetry) savePendingDirectStatus(saleId, preparedRequest, historyContext)
      const mutationResult = await runSaleStatusMutation(saleId, preparedRequest) as {
        actionHistoryId?: string | number | null
        actionKind?: string | null
        updated_at?: string | null
      } | null
      if (requestSecurity !== statusSecurityRef.current) return false
      const hasServerSettlementHistory = mutationResult?.actionKind === 'sale.settlement'
        && mutationResult.actionHistoryId != null
      const statusUpdatedAt = String(mutationResult?.updated_at || '').trim()
      await loadSales(true)
      if (requestSecurity !== statusSecurityRef.current) return false
      const committedSale = await readAuthoritativeSale(numericId, (row) => mutationVersionAtLeast(row.updated_at, statusUpdatedAt))
      if (requestSecurity !== statusSecurityRef.current) return false
      // A successful write/replay is not a refreshed receipt display. Keep the
      // frozen request and modal guard until its authoritative row is visible.
      if (!committedSale) return { settlementError: translateOr('sale_bulk_pending', 'A previous request has an unknown outcome. Retry the original request or discard it before starting another.') }
      if (committedSale) {
        salesRef.current = salesRef.current.map((row) => Number(row.id) === numericId ? committedSale : row)
        setSales(salesRef.current)
        setDetailSale((row) => Number(row?.id) === numericId ? committedSale : row)
      }
      savePendingDirectStatus(saleId, null)
      notify(`${t('status_updated') || 'Status updated'}: ${getStatusLabel(newStatus, t)}`)
      void loadSalesStats() // Z3a: refresh the summary aggregate immediately, not only via the sync round-trip
      emitOwnSalesSync('inventory')
      emitOwnSalesSync('products')
      emitOwnSalesSync('sales')
      emitOwnSalesSync('returns')
      if (hasServerSettlementHistory) {
        await actionHistory.refreshServerItems()
      } else if (recordHistory && previousSale && previousStatus !== newStatus) {
        const entryId = crypto.randomUUID()
        actionHistory.pushAction({
          id: entryId,
          label: `Update sale ${previousSale.receipt_number || numericId} to ${getStatusLabel(newStatus, t)}`,
          undo: () => replaySaleStatusHistory(saleId, previousStatus, 'Undo sale status update', null, { entryId, direction: 'undo' }),
          redo: () => replaySaleStatusHistory(
            saleId,
            newStatus,
            notes || 'Redo sale status update',
            extra || (preparedRetry ? statusReplayExtra(preparedRetry) : null),
            { entryId, direction: 'redo' },
          ),
        })
      }
      return statusUpdatedAt ? { statusUpdatedAt } : true
    } catch (error) {
      if (requestSecurity !== statusSecurityRef.current) return false
      const problem = error as { syncErrorId?: string; syncErrorChannel?: string; code?: string }
      if (attemptedRequest) pendingStatusProblemRef.current = { errorId: problem.syncErrorId, channel: problem.syncErrorChannel, code: problem.code }
      // A definitive rejection releases the frozen body before rate/conflict UI
      // returns, allowing a newly reviewed request to receive a new identity.
      if (attemptedRequest && !directMutationOutcomeIsUnknown(error) && problem.code !== 'pending_request_persistence_failed') savePendingDirectStatus(saleId, null)
      if (error && typeof error === 'object' && (error as { code?: unknown }).code === 'exchange_rate_changed') {
        const current = (error as { current?: unknown }).current
        const exchangeRateChanged = current && typeof current === 'object'
          ? Number((current as { exchange_rate?: unknown }).exchange_rate)
          : NaN
        if (Number.isFinite(exchangeRateChanged) && exchangeRateChanged > 0) return { exchangeRateChanged }
      }
      if (isSettlementRequest) {
        // Known validation/conflict errors are safe to clear; an unknown
        // network/timeout outcome must keep the exact request available for
        // an explicit check-and-retry. The global banner carries the same
        // localized wording, while the modal keeps the actionable detail.
        if (directMutationOutcomeIsUnknown(error) && attemptedRequest) {
          const applied = await resolveUnknownSaleWrite(numericId, attemptedRequest, 'status', error)
          if (requestSecurity !== statusSecurityRef.current) return false
          if (applied) {
            savePendingDirectStatus(saleId, null)
            notify(`${t('status_updated') || 'Status updated'}: ${getStatusLabel(newStatus, t)}`)
            return { statusUpdatedAt: String((await readAuthoritativeSale(numericId))?.updated_at || '') }
          }
        }
        if (!directMutationOutcomeIsUnknown(error) && (error as { code?: unknown } | null)?.code !== 'pending_request_persistence_failed') {
          savePendingDirectStatus(saleId, null)
        }
        const code = String((error as { code?: unknown } | null)?.code || '')
        const detail = directMutationOutcomeIsUnknown(error)
          ? translateOr('write_outcome_unknown', 'The request did not finish. Its result may be unknown. Check the sale and Records before retrying.', 'សំណើមិនទាន់បញ្ចប់។ លទ្ធផលអាចមិនទាន់ប្រាកដ។ សូមពិនិត្យការលក់ និងកំណត់ត្រា មុនសាកល្បងម្ដងទៀត។')
          : code === 'riel_cash_not_hundreds'
            ? translateOr('riel_cash_not_hundreds', 'Cash riel must be whole 100៛ notes.', 'រៀលសាច់ប្រាក់ ត្រូវគត់ ១០០៛។')
          : code === 'customer_state_conflict'
            ? translateOr('customer_state_conflict', 'The selected customer changed before the sale was saved. Review the customer and try again.', 'អតិថិជនដែលបានជ្រើសបានផ្លាស់ប្តូរ មុនពេលរក្សាទុកការលក់។ សូមពិនិត្យអតិថិជន ហើយសាកល្បងម្ដងទៀត។')
            : saleSubmitRefusalText(error, t) ?? saleInvalidRateMessage(error) ?? getErrorMessage(error, String(error || translateOr('sale_settlement_failed', 'Payment not saved. Check the sale.', 'មិនអាចកត់ត្រាការទូទាត់នេះបានទេ។ សូមពិនិត្យការលក់ ហើយសាកល្បងម្ដងទៀត។')))
        return { settlementError: detail }
      }
      if (directMutationOutcomeIsUnknown(error) && attemptedRequest) {
        const applied = await resolveUnknownSaleWrite(numericId, attemptedRequest, 'status', error)
        if (requestSecurity !== statusSecurityRef.current) return false
        if (applied) {
          savePendingDirectStatus(saleId, null)
          notify(`${t('status_updated') || 'Status updated'}: ${getStatusLabel(newStatus, t)}`)
          return { statusUpdatedAt: String((await readAuthoritativeSale(numericId))?.updated_at || '') }
        }
      }
      if (!directMutationOutcomeIsUnknown(error) && (error as { code?: unknown } | null)?.code !== 'pending_request_persistence_failed') savePendingDirectStatus(saleId, null)
      if (isWriteConflict(error)) {
        await loadSales()
        return false
      }
      // A cancel whose lost fee holds riel that is not whole 100៛ notes (riel_cash_not_hundreds; the fee field marks it inline first).
      if (problem.code === 'riel_cash_not_hundreds') {
        notify(translateOr('riel_cash_not_hundreds', 'Cash riel must be whole 100៛ notes.', 'រៀលសាច់ប្រាក់ ត្រូវគត់ ១០០៛។'), 'error')
        return false
      }
      // S4-41: the Worker will not give a Not Paid sale that still owes money a
      // paid status without a payment. The payment form always sends one, so this
      // is an Undo or Redo (or its retry) asking for it: say why, in the shop's language.
      notify(problem.code === 'insufficient_payment_for_status'
        ? translateOr('sale_settlement_full_required', 'The full sale balance must be covered before completing it.')
        : `Failed to update status: ${getErrorMessage(error, String(error || 'Unknown error'))}`, 'error')
      return false
    } finally {
      finishKeyedAction(statusActionRef, actionKey)
      setDirectStatusSaving(false)
    }
  }

  const replaySaleStatusHistory = async (
    saleId: number | string,
    saleStatus: string,
    notes: string,
    extra: SaleCancelPayload | Record<string, unknown> | null,
    history: DirectMutationHistoryContext,
  ): Promise<void> => {
    const result = await handleStatusChange(saleId, saleStatus, notes, false, extra, false, null, history)
    if (result === true || (result && typeof result === 'object' && 'statusUpdatedAt' in result)) return
    throw new Error(translateOr('sale_status_change_incomplete', 'The sale status change did not complete. Retry the original action.'))
  }

  const retryPendingDirectStatusRequest = async (): Promise<void> => {
    const requestSecurity = statusSecurityScope
    if (!authReady || requestSecurity !== statusSecurityRef.current) return
    const pending = currentPendingDirectStatus()
    if (!pending) return
    const recovery = await reconcilePendingStatus(pending)
    if (requestSecurity !== statusSecurityRef.current) return
    if (recovery.state !== 'pending') return
    // The exact receipt already proves commit: only the display read remains.
    // Resubmitting cannot fix that read and would restart a needless write wait.
    if (recovery.committed) return
    const current = currentPendingDirectStatus()
    if (statusActorRef.current !== pending.actorId || current?.actorId !== pending.actorId
      || current.entityId !== pending.entityId || current.body.client_request_id !== pending.body.client_request_id) return
    const history = pending.history
    if (history) {
      const source = history.direction === 'undo' ? actionHistory.undoItems : actionHistory.redoItems
      if (source.some((entry) => String(entry.id) === history.entryId)) {
        await actionHistory[history.direction](history.entryId)
        return
      }
    }
    const result = await handleStatusChange(
      pending.entityId,
      String(pending.body.sale_status || ''),
      String(pending.body.notes || ''),
      !history,
      null,
      true,
      pending.body,
      history,
    )
    if (requestSecurity !== statusSecurityRef.current) return
    if (result === true || (result && typeof result === 'object' && 'statusUpdatedAt' in result)) {
      setDetailSale((sale) => String(sale?.id) === pending.entityId ? null : sale)
    }
  }

  const discardPendingDirectStatus = async (): Promise<void> => {
    const pending = currentPendingDirectStatus()
    if (!pending || statusActionRef.current.size > 0) return
    if (!(await confirmDiscardRetry())) return
    // The question was open for a while: act only if the same retry is still
    // the pending one and no status write started meanwhile.
    if (currentPendingDirectStatus()?.entityId !== pending.entityId || statusActionRef.current.size > 0) return
    try { savePendingDirectStatus(pending.entityId, null) }
    catch (error) { notify(getErrorMessage(error, translateOr('pending_status_retry_discard_failed', 'Retry not discarded', 'មិនអាចបោះបង់ការព្យាយាមឡើងវិញដែលកំពុងរង់ចាំបានទេ។')), 'error') }
  }

  // S4-24b: add product lines to a sale that already exists. The server does
  // all the deciding (which statuses accept a line, how much stock moves,
  // which lots, what the new totals are) and records its own undoable
  // action_history row with a REAL payload, so there is deliberately no
  // pushAction here: a client-side entry would be a duplicate row whose undo
  // closure dies on reload, while the server row's Undo survives it. The
  // history bar is refreshed so that row appears immediately.
  const handleAddSaleItems = async (saleId: number | string, items: SaleItemAddition[], review: SaleMutationReview): Promise<SaleMutationUiResult> => {
    const requestSecurity = statusSecurityRef.current
    const isCurrent = () => aliveRef.current && statusSecurityRef.current === requestSecurity
    if (!canAddSaleItems) {
      notify?.(translateOr('perm_view_only_action', 'View only: you do not have permission to change sales.'), 'error')
      return false
    }
    const numericId = Number(saleId)
    if (!Number.isFinite(numericId) || !items.length) return false
    try {
      const result = await withLoaderTimeout(
        () => getSalesApi().addSaleItems(saleId, items, '', review),
        'Add items to sale',
        SALES_ADD_ITEMS_MUTATION_TIMEOUT_MS,
      ) as { addedLines?: number; stockMoved?: boolean; updated_at?: string } | null
      if (!isCurrent()) return false
      const added = Number(result?.addedLines || items.length)
      // The outcome names what actually happened to STOCK, because that is
      // the part a shopkeeper cannot see from the receipt.
      notify(
        result?.stockMoved
          ? (translateOr('sale_items_added_stock', 'Added {n} item(s) to the sale and took them out of stock.') || '').replace('{n}', String(added))
          : (translateOr('sale_items_added_no_stock', 'Added {n} item(s) to the sale. Stock moves when the sale is completed.') || '').replace('{n}', String(added)),
      )
      await refreshCommittedLineSale(numericId, result?.updated_at, requestSecurity)
      if (!isCurrent()) return false
      await loadSales(true).catch(() => {})
      if (!isCurrent()) return false
      void loadSalesStats()
      actionHistory.refreshServerItems()
      emitOwnSalesSync('inventory')
      emitOwnSalesSync('products')
      emitOwnSalesSync('sales')
      return { committed: true, response: result }
    } catch (error) {
      if (!isCurrent()) return false
      if (error && typeof error === 'object' && (error as { code?: unknown }).code === 'sale_header_quote_conflict') {
        const conflict = error as { header_quote?: unknown; proven_uncommitted?: unknown }
        return { mutationError: getErrorMessage(error, 'sale_header_quote_conflict'), code: 'sale_header_quote_conflict', header_quote: conflict.header_quote, proven_uncommitted: saleLineRefusalProvesNoCommit(error) }
      }
      if (error && typeof error === 'object' && (error as { code?: unknown }).code === 'exchange_rate_changed') {
        const current = (error as { current?: unknown }).current
        const exchangeRateChanged = current && typeof current === 'object' ? Number((current as { exchange_rate?: unknown }).exchange_rate) : NaN
        if (Number.isFinite(exchangeRateChanged) && exchangeRateChanged > 0) return { exchangeRateChanged, proven_uncommitted: true }
      }
      if (directMutationOutcomeIsUnknown(error)) {
        const receipt = await reconcileDirectMutationReceipt(
          () => getSaleLineReceipt(numericId, 'add_items', { items, notes: '', ...review }),
          (attempt) => new Promise((resolve) => window.setTimeout(resolve, 250 * (attempt + 1))),
        )
        if (!isCurrent()) return false
        if (receipt) {
          dispatchResolvedSyncError({
            errorId: (error as { syncErrorId?: string }).syncErrorId,
            channel: (error as { syncErrorChannel?: string }).syncErrorChannel || 'sales:addItems',
            code: (error as { code?: string }).code || 'write_outcome_unknown',
          })
          await loadSales(true)
          if (!isCurrent()) return false
          const committedSale = await readAuthoritativeSale(numericId, (row) => mutationVersionAtLeast(row.updated_at, receipt.updated_at))
          if (!isCurrent()) return false
          if (committedSale) {
            salesRef.current = salesRef.current.map((row) => Number(row.id) === numericId ? committedSale : row)
            setSales(salesRef.current)
            setDetailSale((row) => Number(row?.id) === numericId ? committedSale : row)
          }
          void loadSalesStats()
          actionHistory.refreshServerItems()
          emitOwnSalesSync('inventory')
          emitOwnSalesSync('products')
          emitOwnSalesSync('sales')
          notify(translateOr('sale_items_added', 'Items were added to the sale.'))
          return { committed: true, response: committedSale || receipt }
        }
      }
      if (isWriteConflict(error)) {
        await refreshCommittedLineSale(numericId, (error as { actualUpdatedAt?: unknown }).actualUpdatedAt, requestSecurity)
        if (!isCurrent()) return false
        await loadSales().catch(() => {})
        return { mutationError: `${(t('write_conflict_older_version') || '').replace('{entityLower}', t('sale') || 'sale')} ${t('sale_edit_redo_latest')}`, code: 'write_conflict', proven_uncommitted: true }
      }
      return { mutationError: `${translateOr('sale_items_add_failed', 'Could not add the items')}: ${saleInvalidRateMessage(error) ?? getErrorMessage(error, String(error || 'Unknown error'))}`, ...(typeof (error as { code?: unknown } | null)?.code === 'string' ? { code: (error as { code: string }).code, params: (error as { params?: unknown }).params } : {}), ...(saleLineRefusalProvesNoCommit(error) ? { proven_uncommitted: true } : {}) }
    }
  }

  // S4-30: amend a recorded sale. Like handleAddSaleItems above, the server
  // records its OWN audit trail -- an append-only ledger entry inside the same
  // atomic batch as the change -- so there is deliberately no pushAction here:
  // a client-side history entry would be a second, weaker record of the same
  // act, and its undo closure would die on reload.
  const handleAmendSale = async (saleId: number | string, request: SaleAmendmentRequest): Promise<SaleMutationUiResult> => {
    const requestSecurity = statusSecurityRef.current
    const isCurrent = () => aliveRef.current && statusSecurityRef.current === requestSecurity
    if (!canAmendSales) {
      notify?.(translateOr('perm_view_only_action', 'View only: you do not have permission to change sales.'), 'error')
      return false
    }
    const numericId = Number(saleId)
    if (!Number.isFinite(numericId)) return false
    try {
      const result = await withLoaderTimeout(
        () => getSalesApi().amendSale(saleId, request),
        'Amend sale',
        SALES_ADD_ITEMS_MUTATION_TIMEOUT_MS,
      ) as { stockMoved?: boolean; unitsMoved?: number; stockSkipped?: boolean; updated_at?: string } | null
      if (!isCurrent()) return false
      // The outcome names what actually happened to STOCK, because that is the
      // part a shopkeeper cannot see from the receipt -- and a stock-skipped
      // sale says so explicitly rather than looking like a silent no-op.
      const units = Math.abs(Number(result?.unitsMoved) || 0)
      notify(
        result?.stockSkipped
          ? translateOr('sale_amended_no_stock_skipped', 'Sale updated. This sale was completed without moving stock, so stock was left alone.')
          : units > 0
            ? (translateOr('sale_amended_stock', 'Sale updated, and {n} unit(s) moved in stock.') || '').replace('{n}', String(units))
            : translateOr('sale_amended', 'Sale updated.'),
      )
      await refreshCommittedLineSale(numericId, result?.updated_at, requestSecurity)
      if (!isCurrent()) return false
      await loadSales(true).catch(() => {})
      if (!isCurrent()) return false
      void loadSalesStats()
      actionHistory.refreshServerItems()
      emitOwnSalesSync('inventory')
      emitOwnSalesSync('products')
      emitOwnSalesSync('sales')
      return { committed: true, response: result }
    } catch (error) {
      if (!isCurrent()) return false
      if (error && typeof error === 'object' && (error as { code?: unknown }).code === 'sale_header_quote_conflict') {
        const conflict = error as { header_quote?: unknown; proven_uncommitted?: unknown }
        return { mutationError: getErrorMessage(error, 'sale_header_quote_conflict'), code: 'sale_header_quote_conflict', header_quote: conflict.header_quote, proven_uncommitted: saleLineRefusalProvesNoCommit(error) }
      }
      if (error && typeof error === 'object' && (error as { code?: unknown }).code === 'exchange_rate_changed') {
        const current = (error as { current?: unknown }).current
        const exchangeRateChanged = current && typeof current === 'object' ? Number((current as { exchange_rate?: unknown }).exchange_rate) : NaN
        if (Number.isFinite(exchangeRateChanged) && exchangeRateChanged > 0) return { exchangeRateChanged, proven_uncommitted: true }
      }
      if (directMutationOutcomeIsUnknown(error)) {
        const applied = await resolveUnknownSaleWrite(numericId, request, 'amendment', error)
        if (!isCurrent()) return false
        if (applied) {
          notify(translateOr('sale_amended', 'Sale updated.'))
          return true
        }
      }
      if (isWriteConflict(error)) {
        await refreshCommittedLineSale(numericId, (error as { actualUpdatedAt?: unknown }).actualUpdatedAt, requestSecurity)
        if (!isCurrent()) return false
        await loadSales().catch(() => {})
        return { mutationError: `${(t('write_conflict_older_version') || '').replace('{entityLower}', t('sale') || 'sale')} ${t('sale_edit_redo_latest')}`, code: 'write_conflict', proven_uncommitted: true }
      }
      return { mutationError: `${translateOr('sale_amend_failed', 'Could not update the sale')}: ${saleInvalidRateMessage(error) ?? getErrorMessage(error, String(error || 'Unknown error'))}`, ...(typeof (error as { code?: unknown } | null)?.code === 'string' ? { code: (error as { code: string }).code, params: (error as { params?: unknown }).params } : {}), ...(saleLineRefusalProvesNoCommit(error) ? { proven_uncommitted: true } : {}) }
    }
  }

  /**
   * The sale's amendment history, for the detail view's audit trail.
   *
   * Returns NULL when the history could not be fetched, and an empty array
   * only when the server really said there is none. The modal renders those
   * two differently on purpose: "could not load the history" and "this sale
   * was never amended" are opposite answers, and quietly showing the second
   * for the first would be the exact silent gap this feature exists to close.
   */
  const loadSaleAmendments = useCallback(async (saleId: number | string): Promise<SaleAmendmentRow[] | null> => {
    try {
      const result = await getSalesApi().getSaleAmendments(saleId) as { entries?: SaleAmendmentRow[] } | null
      return Array.isArray(result?.entries) ? result.entries : []
    } catch {
      return null
    }
  }, [])

  // "also has the returns button right in the sales receipt directly in
  // addition to being in returns section" (user, Sep 3 2026). Both receipt
  // surfaces -- the detail modal and the printable receipt view -- hand the
  // sale to the SAME returns/NewReturnModal the Returns section opens, with
  // the receipt number prefilled. Falls back to the sale id, which that
  // flow's own lookup accepts too.
  const startReturnForSale = useCallback((sale: SaleRecord | null): void => {
    if (!sale) return
    setDetailSale(null)
    setReturnForSale(sale)
  }, [])
  const returnBlockedReasonFor = useCallback((sale: SaleRecord | null): string => {
    const reason = getSaleReturnBlockReason(sale as { sale_status?: string | null; items?: unknown } | null)
    if (reason === 'cancelled') return translateOr('return_blocked_cancelled_sale', 'This sale was cancelled, so there is nothing to return.', 'ការលក់នេះត្រូវបានបោះបង់ ដូច្នេះគ្មានអ្វីត្រូវប្រគល់មកវិញទេ។')
    if (reason === 'fully_returned') return translateOr('return_blocked_fully_returned', 'Every item on this sale has already been returned.', 'ទំនិញទាំងអស់ក្នុងការលក់នេះ ត្រូវបានប្រគល់មកវិញរួចហើយ។')
    return ''
  }, [translateOr])

  // Search, status, date, cashier, sorting, and pagination are authoritative
  // on the server. Re-filtering a server page here used a different search
  // vocabulary (it cannot see current product brand/barcode joins) and could
  // hide valid rows that the database had deliberately returned.
  const filtered = sales

  const salesSortFields = useMemo<SortField<SaleRecord>[]>(() => {
    const labels: Record<string, string> = {
      date: translateOr('sort_by_date', 'Date', 'កាលបរិច្ឆេទ'),
      total: translateOr('sort_by_total', 'Total', 'សរុប'),
      customer: translateOr('customer', 'Customer', 'អតិថិជន'),
      cashier: translateOr('cashier', 'Cashier', 'អ្នកគិតលុយ'),
      status: translateOr('status', 'Status', 'ស្ថានភាព'),
      receipt: translateOr('receipt_number', 'Receipt #', 'លេខវិក្កយបត្រ'),
    }
    return SALES_SORT_FIELD_DEFS.map((field) => ({ ...field, label: labels[field.id] || field.id }))
  }, [translateOr])

  // Flat single-section shape (structurally what buildTimeActionSections
  // returns) for non-date sorts, where time grouping has no meaning.
  const buildSortedSection = useCallback((items: SaleRecord[]) => {
    const label = salesSortFields.find((field) => field.id === salesSortSpec.field)?.label || ''
    const ids = items.map((sale) => Number(sale?.id)).filter((id) => Number.isFinite(id))
    return [{
      id: 'sorted',
      label,
      ids,
      items,
      groups: [{ id: 'sorted:all', actionKey: 'all', label, ids, items, sortTime: 0, synthetic: true }],
    }]
  }, [salesSortFields, salesSortSpec.field])

  const allSalesSections = useMemo(
    () => salesSortSpec.field !== 'date'
      ? buildSortedSection(filtered)
      : buildTimeActionSections(filtered, {
        getDate: (sale) => sale?.created_at,
        getItemId: (sale) => Number(sale?.id),
        getActionKey: (sale) => saleStatusDisplay(sale).status,
        getActionLabel: (sale) => getStatusLabel(saleStatusDisplay(sale).status, t),
        // All-time day grouping: the actual date narrowing happens
        // server-side via salesDateRange, so the client grouper is never
        // asked to also filter by year/month (that Period picker is gone).
        year: 'all',
        month: 'all',
        timeMode: timeGroupingMode,
        groupMode: salesGroupMode,
        sortDirection: salesSortDirection,
      }),
    [buildSortedSection, filtered, salesGroupMode, salesSortDirection, salesSortFields, salesSortSpec, t, timeGroupingMode],
  )

  const allVisibleSales = useMemo(
    () => allSalesSections.flatMap((section) => section.groups.flatMap((group) => group.items)),
    [allSalesSections],
  )

  useEffect(() => {
    setSalesPage(1)
  }, [stripRange.startDate, stripRange.endDate, stripRange.startTime, stripRange.endTime, salesPageSize, salesSortSpec, search, statusFilter, userFilter])

  const totalSalesCount = salesStats?.total_count ?? null
  const currentSalesPageItems = salesPageRowsRef.current?.scope === salesPageScope
    && isActorReadScopeCurrent(salesPageRowsRef.current.readScope)
    ? salesPageRowsRef.current.count : 0

  useEffect(() => {
    if (totalSalesCount === null) return
    setSalesPage((current) => clampPage(current, totalSalesCount, salesPageSize))
  }, [salesPageSize, totalSalesCount])

  // GET /api/sales already returns exactly this database page. Slicing it a
  // second time made page 2 empty and was the original reason history beyond
  // the first server cap could never be reached.
  const pagedSales = allVisibleSales

  const salesSections = useMemo(
    () => salesSortSpec.field !== 'date'
      // Already flat-sorted upstream; the page slice keeps that order.
      ? buildSortedSection(pagedSales)
      : buildTimeActionSections(pagedSales, {
        getDate: (sale) => sale?.created_at,
        getItemId: (sale) => Number(sale?.id),
        getActionKey: (sale) => saleStatusDisplay(sale).status,
        getActionLabel: (sale) => getStatusLabel(saleStatusDisplay(sale).status, t),
        year: 'all',
        month: 'all',
        timeMode: timeGroupingMode,
        groupMode: salesGroupMode,
        sortDirection: salesSortDirection,
      }),
    [buildSortedSection, pagedSales, salesGroupMode, salesSortDirection, salesSortSpec.field, t, timeGroupingMode],
  )

  const visibleSales = useMemo(
    () => salesSections.flatMap((section) => section.groups.flatMap((group) => group.items)),
    [salesSections],
  )

  // Keep an already-open detail/print surface attached to the refreshed row
  // by stable sale id. Reference broadcasts can update cashier/customer/
  // courier/payment display fields while the modal is open; retaining the
  // object captured on the original click would leave that nested surface
  // stale even though the list behind it had refreshed correctly.
  useEffect(() => {
    const refreshOpen = (current: SaleRecord | null): SaleRecord | null => {
      if (!current) return current
      const candidate = visibleSales.find((sale) => Number(sale.id) === Number(current.id))
      return candidate && mutationVersionAtLeast(candidate.updated_at, current.updated_at) ? candidate : current
    }
    setDetailSale(refreshOpen)
    setSelectedSale(refreshOpen)
  }, [visibleSales])

  const filteredIds = useMemo(
    () => normalizeFiniteIdsFrom(visibleSales, (sale) => sale.id),
    [visibleSales],
  )

  const openSaleDetail = useCallback((sale: SaleRecord): void => {
    setDetailSale(sale)
    const numericId = Number(sale.id)
    if (!Number.isFinite(numericId)) return
    // The list payload normally includes its grouped sale_items. Re-read the
    // selected row by exact id as well so a cached/legacy list row can never
    // open a detail modal that shows a price but an empty item list. The fresh
    // row is adopted only while this same sale remains open.
    void readAuthoritativeSale(numericId).then((fresh) => {
      if (!fresh) return
      setDetailSale((current) => current && Number(current.id) === numericId ? fresh : current)
      setSelectedSale((current) => current && Number(current.id) === numericId ? fresh : current)
    })
  }, [readAuthoritativeSale])

  const confirmReturn = async (saleId: number): Promise<void> => {
    try {
      const confirmed = await confirmSaleReturn(saleId)
      const mark = <T extends SaleRecord | null>(row: T): T => Number(row?.id) === saleId ? { ...row, ...confirmed } as T : row
      salesRef.current = salesRef.current.map(mark)
      setSales(salesRef.current)
      setDetailSale(mark)
      setSelectedSale(mark)
      notify(translateOr('record_kind_return_confirmed', 'Return confirmed', 'បានបញ្ជាក់ការប្រគល់មកវិញ'), 'success')
    } catch (error) {
      // The return was taken back by someone else since the list was read: there is nothing to try again.
      const gone = (error as { code?: unknown } | null)?.code === 'no_return_to_confirm'
      notify(gone ? translateOr('no_return_to_confirm', 'There is nothing left to confirm.', 'គ្មានអ្វីត្រូវបញ្ជាក់ទៀតទេ។')
        : translateOr('return_not_confirmed', 'Return not confirmed. Try again.', 'ការប្រគល់មកវិញមិនទាន់បានបញ្ជាក់ទេ។ សូមព្យាយាមម្តងទៀត។'), 'error')
      if (gone) void loadSales(true)
    }
  }

  useEffect(() => {
    const validIds = new Set<number>(filteredIds)
    setSelectedIds((current) => pruneSelectionToVisibleIds(current, validIds))
  }, [filteredIds])

  useEffect(() => {
    const validIds = new Set<string>(salesSections.map((section) => section.id))
    setCollapsedSalesSections((current) => pruneSelectionToVisibleIds(current, validIds))
  }, [salesSections])

  const selectedSales = useMemo(
    () => visibleSales.filter((sale) => selectedIds.has(Number(sale.id))),
    [selectedIds, visibleSales],
  )
  // Owner rule (23 Sep 2026): a sale's fields are editable in every status
  // except cancelled. Group field changes (payment method, driver, customer)
  // leave cancelled sales out; the Worker refuses a group that contains one
  // (cancelled_sale_read_only). Status stays offered: it is how a sale is
  // un-cancelled.
  const fieldEditableSales = selectedSales.filter((sale) => String(sale.sale_status || 'completed') !== 'cancelled')
  const selectedCancelledCount = selectedSales.length - fieldEditableSales.length

  useEffect(() => {
    if (!selectAllRef.current) return
    selectAllRef.current.indeterminate = selectedIds.size > 0 && selectedIds.size < filteredIds.length
  }, [filteredIds.length, selectedIds.size])

  const stripHasTime = !!stripRange.startTime || !!stripRange.endTime
  const includeLosses = useIncludeLosses()
  const stripCards = useMemo<StatCardDef[]>(() => {
    const totals = (stripData?.totals || {}) as Record<string, number>
    const byStatus = stripData?.by_status || []
    const byPayment = stripData?.by_payment || []
    const stripReturns = stripData?.returns || {}
    const txCount = Number(totals.tx_count) || 0
    const revenueUsd = Number(totals.revenue_usd) || 0
    // The analytics wire keeps gross_sales_usd on its legacy post-item-
    // discount basis. Restore the recognized item discount exactly once at
    // this presentation boundary so Gross, Discounts and Revenue foot.
    const itemDiscountUsd = Number(totals.item_discount_usd) || 0
    const recognizedGrossUsd = (Number(totals.gross_sales_usd) || 0) + itemDiscountUsd
    const explicitTotalDiscountUsd = Number(totals.total_discount_usd)
    const invoiceDiscountUsd = Number(totals.discount_usd) || 0
    const totalDiscountUsd = Number.isFinite(explicitTotalDiscountUsd)
      ? explicitTotalDiscountUsd
      : itemDiscountUsd + invoiceDiscountUsd
    const returnCount = Number(stripReturns.count) || 0
    const refundUsd = Number(stripReturns.refund_usd) || 0
    // cost_usd / profit_usd reach only a cost reader: the Worker's gateTotals (routes/reports.ts) omits them for
    // every other caller and never sends 0 for "hidden". An absent key must not print $0.00 (it reads as a period
    // that broke even), so the two cards are left out, as the Dashboard's Gross Profit card is. Before the totals
    // arrive the placeholders follow the grant.
    const costReader = canViewAcquisitionCosts(user)
    const showCogs = stripStatus === 'ready' ? typeof totals.cost_usd === 'number' : costReader
    const showProfit = stripStatus === 'ready' ? typeof totals.profit_usd === 'number' : costReader
    const cogsUsd = Number(totals.cost_usd) || 0
    const profitUsd = Number(totals.profit_usd) || 0
    // AL finding L4 (13 Oct 2026): a cost viewer who is not an administrator
    // gets profit on goods alone (revenue - cost) and no courier cost, so the
    // card names it that way and leaves the delivery pair out of its drill.
    const profitExclDelivery = (stripData?.totals as Record<string, unknown> | undefined)?.profit_excludes_delivery === true
    const profitCardLabel = profitExclDelivery ? translateOr('rpt_profit_excl_delivery', 'Profit (excl. delivery)') : (t('gross_profit') || 'Gross profit')
    // Stock removed entirely, at cost (owner, Sep 14 2026), wired into this
    // strip's kernel call (F2, Sep 15 2026) the same way the Dashboard cards
    // already carry it. PRESENCE-signalled like cost_usd itself: the server
    // omits the block for a non-admin caller and for a window it cannot match
    // to stock movements, never sends 0 for "no losses" -- so `|| 0` on an
    // absent value would misreport a real absence as a real zero.
    const hasLosses = typeof totals.removal_loss_usd === 'number'
    const removalLossUsd = Number(totals.removal_loss_usd) || 0
    const revenueInclLosses = Number(totals.revenue_after_losses_usd ?? (revenueUsd - removalLossUsd))
    const profitInclLosses = Number(totals.profit_after_losses_usd ?? (profitUsd - removalLossUsd))
    // Owner, 27 Dec 2026: one switch, shared with the Dashboard and Reports. On, the two cards show the figures with the losses taken off, under their own names.
    const losses = costReader ? lossFiguresOf(totals) : null
    const lossLabel = lossLabels(translateOr)
    const withLosses = includeLosses && Boolean(losses)
    const lossesCard = losses ? lossCard(losses, { revenueUsd: revenueInclLosses, profitUsd: profitInclLosses }, translateOr, fmtUSD) : null
    // Owner, 20 Oct 2026: the kernel's revenue and profit WITHOUT Not Paid sales, and what those still owe.
    // Printed only when Not Paid sales moved the figure; absent from an older Worker, never derived here.
    const revenuePaidOnly = typeof totals.revenue_without_not_paid_usd === 'number' && totals.revenue_without_not_paid_usd !== revenueUsd
      ? totals.revenue_without_not_paid_usd : null
    const profitPaidOnly = revenuePaidOnly !== null && typeof totals.profit_without_not_paid_usd === 'number' ? totals.profit_without_not_paid_usd : null
    const notPaidOwedUsd = Number(totals.not_paid_owed_usd) || 0
    // The two figures the cards below print equations for. net_sales_usd
    // arrived with the Sep 6 kernel; read the identity backwards if an
    // older Worker is answering, rather than print a sum that will not foot.
    const kernelRefundUsd = Number(totals.refund_usd) || 0
    const formulaTotals = {
      ...totals,
      net_sales_usd: totals.net_sales_usd ?? (revenueUsd + kernelRefundUsd),
    }
    const feeTotals = feeStripData?.totals || {}
    const expensesUsd = Number(feeTotals.amount_usd) || 0
    const expensesKhr = Number(feeTotals.amount_khr) || 0
    const expenseValue = [
      expensesUsd > 0 ? fmtUSD(expensesUsd) : '',
      expensesKhr > 0 ? fmtKHR(expensesKhr) : '',
    ].filter(Boolean).join(' · ') || fmtUSD(0)
    const topPayment = byPayment[0]
    // Per-method rows split the Collected figure: 4 places so they add up to
    // it exactly (owner, 13 Oct 2026); the headline cards keep cents.
    const usdSymbol = String(settings?.currency_usd_symbol || '$')
    const fmtSplitUsd = (value: number) => formatUsd4(value, usdSymbol)
    const cards: StatCardDef[] = [
      {
        key: 'sales',
        label: t('sales') || 'Sales',
        value: String(txCount),
        sub: txCount > 0 ? `${translateOr('stats_avg_sale', 'avg')} ${fmtUSD(Number(totals.avg_order_usd) || 0)}` : undefined,
        hint: translateOr('stats_sales_hint', 'Every non-cancelled sale in the range. Not Paid is included in revenue and profit; the amount still owed is shown separately as a positive Not Paid figure.'),
        details: byStatus.map((row) => ({
          label: getStatusLabel(String(row.sale_status || 'completed'), t),
          value: `${Number(row.count) || 0} · ${fmtUSD(Number(row.total_usd) || 0)}`,
        })),
      },
      {
        key: 'revenue',
        label: withLosses ? lossLabel.revenue : t('revenue') || 'Revenue',
        value: fmtUSD(withLosses ? revenueInclLosses : revenueUsd),
        sub: withLosses ? `${t('revenue') || 'Revenue'} ${fmtUSD(revenueUsd)}` : undefined,
        tone: 'accent',
        hint: `${translateOr('stats_revenue_hint', 'Revenue is net sales minus the refunds that reverse them, before tax and delivery. Collected = what actually changed hands, including tax and customer-paid delivery.')}

${buildEquation({ key: 'revenue', fallback: 'Revenue', usd: revenueUsd }, revenueTerms(formulaTotals), fmtUSD, translateOr)}`,
        details: [
          { label: translateOr('stats_gross', 'Gross sales'), value: fmtUSD(recognizedGrossUsd) },
          { label: translateOr('discounts_total', 'Total discounts'), value: fmtUSD(totalDiscountUsd), tone: totalDiscountUsd > 0 ? ('warn' as const) : undefined },
          { label: t('revenue') || 'Revenue', value: fmtUSD(revenueUsd) },
          ...(revenuePaidOnly === null ? [] : [{ label: translateOr('revenue_paid_only', 'Revenue (paid only)'), value: fmtUSD(revenuePaidOnly) }]),
          ...(notPaidOwedUsd > 0 ? [{ label: translateOr('not_paid_owed', 'Still owed'), value: fmtUSD(notPaidOwedUsd) }] : []),
          { label: translateOr('stats_store_discount', 'Store discount'), value: fmtUSD(Number(totals.store_discount_usd) || 0), tone: 'warn' as const },
          { label: translateOr('stats_member_discount', 'Member discount'), value: fmtUSD(Number(totals.membership_discount_usd) || 0), tone: 'warn' as const },
          // The refund term of the revenue identity: refunds attributed back
          // to the period of the SALE they reverse. The Returns card's figure
          // is a different quantity (by return date) and this drill must not
          // borrow it -- revenue already has THIS one out.
          { label: translateOr('total_refunded', 'Refunds'), value: fmtUSD(kernelRefundUsd), tone: kernelRefundUsd > 0 ? ('warn' as const) : undefined },
          { label: translateOr('stats_tax', 'Tax'), value: fmtUSD(Number(totals.tax_usd) || 0) },
          { label: translateOr('stats_delivery_fees', 'Delivery fees'), value: fmtUSD(Number(totals.delivery_usd) || 0) },
          { label: translateOr('stats_collected', 'Collected'), value: fmtUSD(Number(totals.collected_total_usd) || 0), tone: 'ok' as const },
          // Same excluding/including pair the Dashboard's Revenue card shows,
          // same keys/labels (Dashboard.tsx), never a new pair of strings.
          ...(hasLosses ? [
            { label: translateOr('rpt_removal_loss', 'Losses (stock removed)'), value: fmtUSD(removalLossUsd), tone: 'warn' as const },
            { label: translateOr('rpt_revenue_after_losses', 'Revenue incl. losses'), value: fmtUSD(revenueInclLosses) },
          ] : []),
        ],
      },
      ...(showCogs ? [{
        key: 'cogs',
        label: t('cogs') || 'COGS',
        value: fmtUSD(cogsUsd),
        tone: cogsUsd > 0 ? ('warn' as const) : undefined,
        hint: translateOr('stats_cogs_hint', 'Cost of the products sold in this range, using the recorded cost on each sale line.'),
        details: [
          { label: t('cogs') || 'COGS', value: fmtUSD(cogsUsd) },
          { label: t('revenue') || 'Revenue', value: fmtUSD(revenueUsd) },
          { label: profitCardLabel, value: fmtUSD(profitUsd), tone: profitUsd < 0 ? ('crit' as const) : ('ok' as const) },
        ],
      }] : []),
      ...(showProfit ? [{
        key: 'profit',
        label: withLosses ? lossLabel.profit : profitExclDelivery ? profitCardLabel : (t('gross_profit') || 'Gross Profit'),
        value: fmtUSD(withLosses ? profitInclLosses : profitUsd),
        tone: (withLosses ? profitInclLosses : profitUsd) < 0 ? ('crit' as const) : ('ok' as const),
        sub: withLosses ? `${profitCardLabel} ${fmtUSD(profitUsd)}` : revenueUsd > 0 ? `${((profitUsd / revenueUsd) * 100).toFixed(1)}% ${translateOr('profit_margin_short', 'margin')}` : undefined,
        hint: `${profitExclDelivery
          ? translateOr('rpt_hint_profit_excl_delivery', 'Revenue − cost of goods sold. Delivery fees and actual delivery cost are not included. Includes Not Paid sales; operating expenses are separate.')
          : translateOr('stats_profit_hint', 'Profit = revenue − cost of goods sold + delivery fees charged − actual delivery cost. Includes Not Paid sales.', 'ចំណេញ = ចំណូល − ថ្លៃដើមទំនិញលក់ + ថ្លៃដឹកគិតពីអតិថិជន − ថ្លៃដឹកដើម។ រួមបញ្ចូលការលក់ជាប្រាក់ជំពាក់។')}

${buildEquation(profitExclDelivery ? { key: 'rpt_profit_excl_delivery', fallback: 'Profit (excl. delivery)', usd: profitUsd } : { key: 'gross_profit', fallback: 'Gross profit', usd: profitUsd }, profitTerms({ ...formulaTotals, profit_excludes_delivery: profitExclDelivery }), fmtUSD, translateOr)}`,
        details: [
          { label: t('revenue') || 'Revenue', value: fmtUSD(revenueUsd) },
          { label: t('cogs') || 'COGS', value: fmtUSD(cogsUsd), tone: 'warn' as const },
          // The hint has said "+ delivery fees charged − courier cost" since
          // the delivery correction; the drill still listed the WAIVED fee,
          // which profit does not subtract. These are the real two terms.
          ...(profitExclDelivery ? [] : [
            { label: translateOr('rpt_delivery_collected', 'Delivery fees charged'), value: fmtUSD(Number(totals.recognized_delivery_usd) || 0) },
            { label: translateOr('rpt_delivery_paid', 'Actual delivery cost'), value: fmtUSD(Number(totals.recognized_delivery_cost_usd) || 0), tone: 'warn' as const },
          ]),
          { label: profitCardLabel, value: fmtUSD(profitUsd), tone: profitUsd < 0 ? ('crit' as const) : ('ok' as const) },
          ...(profitPaidOnly === null ? [] : [{ label: translateOr('profit_paid_only', 'Profit (paid only)'), value: fmtUSD(profitPaidOnly) }]),
          // Same excluding/including pair the Dashboard's Profit card shows,
          // same keys/labels (Dashboard.tsx), never a new pair of strings.
          ...(hasLosses ? [
            { label: translateOr('rpt_removal_loss', 'Losses (stock removed)'), value: fmtUSD(removalLossUsd), tone: 'warn' as const },
            { label: translateOr('rpt_profit_after_losses', 'Profit incl. losses'), value: fmtUSD(profitInclLosses), tone: profitInclLosses < 0 ? ('crit' as const) : undefined },
          ] : []),
        ],
      }] : []),
      ...(lossesCard ? [{
        key: 'losses',
        label: lossesCard.label,
        value: lossesCard.value,
        sub: losses?.unvalued ? `${withoutCostText(losses.unvalued, translateOr)} | ${lossesCard.sub}` : lossesCard.sub,
        tone: removalLossUsd > 0 ? ('warn' as const) : undefined,
        hint: lossesCard.hint,
        details: lossesCard.details,
      }] : []),
      {
        key: 'payments',
        label: translateOr('stats_payments', 'Payments'),
        value: topPayment ? String(topPayment.payment_method || 'Unknown') : '—',
        sub: topPayment ? `${Number(topPayment.tx_count) || 0} · ${fmtSplitUsd(Number(topPayment.collected_usd) || 0)}` : undefined,
        hint: translateOr('stats_payments_hint', 'Money collected per payment method, including customer-paid delivery fees. The card shows the top method for the range.'),
        details: byPayment.map((row) => ({
          label: String(row.payment_method || 'Unknown'),
          value: `${Number(row.tx_count) || 0} · ${fmtSplitUsd(Number((row as Record<string, unknown>).collected_usd) || 0)}`,
        })),
      },
      {
        key: 'returns',
        label: t('returns') || 'Returns',
        value: String(returnCount),
        sub: returnCount > 0 ? fmtUSD(refundUsd) : undefined,
        tone: returnCount > 0 ? ('warn' as const) : undefined,
        hint: translateOr('stats_returns_hint', 'Customer returns created in the range (cancelled returns and cancelled sales excluded). Refunds here are not subtracted from the Revenue card — Revenue matches the Dashboard for the same range.'),
        details: [
          { label: t('returns') || 'Returns', value: String(returnCount) },
          { label: translateOr('stats_refunded_by_return_date', 'Refunded (by return date)'), value: fmtUSD(refundUsd), tone: returnCount > 0 ? ('crit' as const) : undefined },
          { label: translateOr('stats_refund_in_revenue', "Taken off this period's revenue"), value: fmtUSD(kernelRefundUsd) },
        ],
      },
    ]
    if (canViewFees) {
      cards.push({
        key: 'expenses',
        label: stripHasTime
          ? translateOr('sales_strip_expenses_whole_days', 'Expenses · whole days', 'ចំណាយ · ពេញមួយថ្ងៃ')
          : t('fees') || 'Expenses',
        value: expenseValue,
        tone: expensesUsd > 0 || expensesKhr > 0 ? ('warn' as const) : undefined,
        hint: stripHasTime
          ? translateOr('sales_strip_expenses_time_hint', 'Expenses cover the full selected dates; the time filter does not apply. Expenses stay separate from gross profit.', 'ចំណាយគិតពេញថ្ងៃតាមកាលបរិច្ឆេទដែលបានជ្រើស ហើយមិនអនុវត្តតម្រងម៉ោងទេ។ ចំណាយនៅដាច់ដោយឡែកពីប្រាក់ចំណេញដុល។')
          : translateOr('stats_expenses_hint', 'Expenses booked by date in this range. They are kept separate from gross profit so the accounting basis stays explicit.'),
        details: (feeStripData?.by_type || []).map((row) => ({
          label: String(row.fee_type || 'Other'),
          value: [
            Number(row.amount_usd) > 0 ? fmtUSD(Number(row.amount_usd)) : '',
            Number(row.amount_khr) > 0 ? fmtKHR(Number(row.amount_khr)) : '',
          ].filter(Boolean).join(' · ') || fmtUSD(0),
          tone: 'warn' as const,
        })),
      })
    }
    return stripStatus === 'ready' ? cards : cards.map(({ key, label, hint }) => ({ key, label, hint, value: '—' }))
  }, [canViewFees, feeStripData, fmtKHR, fmtUSD, includeLosses, settings?.currency_usd_symbol, stripData, stripHasTime, stripStatus, t, translateOr, user])

  // A sale "counts" toward the headline figures only when it contributes to
  // the money shown (user, Aug 31: "count only what the money counts"), and
  // what the money counts is the kernel's rule, not a second opinion: ONLY a
  // cancelled sale is out. Credit (awaiting_payment) is INSIDE revenue
  // and reported additionally as pending — clause 4 of the scoping rule in
  // cloudflare/src/lib/salesAnalytics.ts, lineage commit fd7c49ba — so it is
  // inside this count too, which is what GET /api/sales/stats returns as
  // revenue_count. Every row still renders in the list either way.
  const isCountedSale = useCallback((sale: SaleRecord) => isRevenueCountedSale(sale), [])

  const revenue: number | null = salesStats?.revenue_usd ?? null
  const revenueCount: number | null = salesStats?.revenue_count ?? null
  const creditUsd: number | null = salesStats?.pending_revenue_usd ?? null
  const paidOnlyUsd: number | null = salesStats?.revenue_without_not_paid_usd ?? null

  const toggleSelected = (saleId: number | string) => {
    if (!canBulkSales) return
    const numericId = Number(saleId)
    if (!Number.isFinite(numericId)) return
    setSelectedIds((current) => toggleIdSet(current, [numericId], !current.has(numericId)))
  }

  const toggleSelectAll = (checked: boolean) => {
    if (!canBulkSales) {
      setSelectedIds(new Set<number>())
      return
    }
    if (!checked) {
      setSelectedIds(new Set<number>())
      return
    }
    setSelectedIds(new Set<number>(filteredIds))
  }

  const toggleSelectionScope = useCallback((ids: Array<number | string>, checked: boolean) => {
    if (!canBulkSales) return
    const normalized = normalizeFiniteIds(ids)
    setSelectedIds((current) => toggleIdSet(current, normalized, checked))
  }, [canBulkSales])

  const toggleSalesSection = useCallback((sectionId: string) => {
    setCollapsedSalesSections((current) => {
      const next = new Set<string>(current)
      if (next.has(sectionId)) next.delete(sectionId)
      else next.add(sectionId)
      return next
    })
  }, [])

  const isSelectionScopeFullySelected = useCallback(
    (ids: Array<number | string> = []) => {
      const normalized = normalizeFiniteIds(ids)
      return normalized.length > 0 && countSelectedIds(normalized, selectedIds) === normalized.length
    },
    [selectedIds],
  )

  const isSelectionScopePartiallySelected = useCallback(
    (ids: Array<number | string> = []) => {
      const normalized = normalizeFiniteIds(ids)
      const selectedCount = countSelectedIds(normalized, selectedIds)
      return selectedCount > 0 && selectedCount < normalized.length
    },
    [selectedIds],
  )

  // H1+X5 (Part 401): every export scope opens the shared options dialog
  // (column chooser remembered per page, CSV / Excel / PDF) instead of an
  // immediate fixed-column download. Rows are built to the sales contract
  // ONCE when the dialog opens, so the chooser lists exactly the columns
  // the file will carry (incl. C4's staff-only actual delivery cost).
  const [exportDialog, setExportDialog] = useState<{ rows: Array<Record<string, unknown>>; baseName: string } | null>(null)
  const openExportOptions = useCallback((scopeRows: SaleRecord[], baseName: string) => {
    if (!canExportSales) {
      notify(translateOr('perm_view_only_action', 'You do not have permission to export sales.'), 'error')
      return
    }
    if (!scopeRows.length) {
      notify(t('no_data_to_export') || 'No data to export', 'error')
      return
    }
    setExportDialog({ rows: buildSaleExportRows(scopeRows), baseName })
  }, [canExportSales, notify, t, translateOr])

  // The filtered exports save every sale the filters match, not the page on screen: the window reads them all first.
  const [wholeExport, setWholeExport] = useState<{ baseName: string; filters: Record<string, string | number | undefined>; range: typeof salesDateRange; sort: SortSpec } | null>(null)
  const openWholeExport = (baseName: string) => {
    if (!canExportSales) return
    setWholeExport({ baseName, filters: salesFilterParams, range: salesDateRange, sort: salesSortSpec })
  }
  const readWholeExport = async ({ signal, onProgress }: ExportRequest) => {
    if (!wholeExport) return { rows: [], total: 0, stopped: true }
    const { sort } = wholeExport
    const direction: SortDirection = sort.field === 'date' ? sort.direction : 'desc'
    const read = await getSalesExportList(wholeExport.filters, direction, { signal, onProgress })
    const stillCurrent = () => {
      if (read.stillCurrent()) return true
      notify(translateOr('export_stopped', 'Export stopped. No file was saved.', 'ការនាំចេញបានឈប់។ មិនបានរក្សាទុកឯកសារទេ។'), 'error')
      return false
    }
    const answer = { ...read, stillCurrent }
    // A sale can be several rows of the file, so whether all arrived is judged on the sales, before they become rows.
    if (exportIsCut(answer)) return answer
    // Any other sort than by date orders the file as it orders the page (the date order stays between equals).
    const sales = sortRecords(normalizeSaleRows(answer.rows), sort, sort.field === 'date' ? [] : SALES_SORT_FIELD_DEFS as unknown as ReadonlyArray<SortField<SaleRecord>>)
    const rows = buildSaleExportRows(sales)
    return { ...answer, rows, total: rows.length }
  }

  const handleExportSelected = useCallback(() => {
    openExportOptions(selectedSales, 'sales-selected')
  }, [openExportOptions, selectedSales])

  const valueChoice = (value: unknown, emptyLabel: string): BulkSaleChoice => {
    const text = String(value ?? '').trim()
    return { key: text ? `value:${text.toLocaleLowerCase()}` : 'none', label: text || emptyLabel, value: text || null }
  }
  const linkedChoice = (id: unknown, value: unknown, emptyLabel: string): BulkSaleChoice => {
    const numericId = Number(id)
    const text = String(value ?? '').trim()
    return Number.isFinite(numericId) && numericId > 0
      ? { key: `id:${numericId}`, label: text || `#${numericId}`, id: numericId, value: text || null }
      : valueChoice(text, emptyLabel)
  }
  const uniqueChoices = (choices: BulkSaleChoice[]): BulkSaleChoice[] => Array.from(new Map(choices.map((choice) => [choice.key, choice])).values())
  const statusChoice = (status: string): BulkSaleChoice => ({ key: `value:${status.toLocaleLowerCase()}`, label: getStatusLabel(status, t), value: status })
  const choiceForSale = (sale: SaleRecord, field: Exclude<BulkSaleField, 'status'>): BulkSaleChoice => field === 'payment_method'
    ? valueChoice(sale.payment_method, translateOr('none', 'None'))
    : field === 'delivery_contact'
      ? linkedChoice(sale.delivery_contact_id, sale.delivery_contact_name, translateOr('no_driver', 'No driver'))
      : linkedChoice(sale.customer_id, sale.customer_name, translateOr('no_customer', 'No customer'))
  const choicesForSale = (sale: SaleRecord, field: BulkSaleField): BulkSaleChoice[] => {
    // A status matches as the Worker matches it: the shown status, and Completed for a paid order awaiting delivery.
    if (field === 'status') return saleStatusWords(sale).map(statusChoice)
    if (field !== 'payment_method') return [choiceForSale(sale, field)]
    let details: unknown = sale.payment_details
    if (typeof details === 'string') { try { details = JSON.parse(details) } catch { details = [] } }
    const methods = Array.isArray(details)
      ? details.map((detail) => String((detail as { method?: unknown })?.method || '').trim()).filter(Boolean)
      : []
    return uniqueChoices((methods.length ? methods : [sale.payment_method]).map((method) => valueChoice(method, translateOr('none', 'None'))))
  }

  const openBulkChange = async (field: BulkSaleField) => {
    if (!canBulkSales) return
    if (!(field === 'status' ? canChangeSaleStatus : field === 'customer' ? canReassignSaleCustomer : canAmendSales)) return
    if (!selectedSales.length) return
    if (selectedSales.length > 25) {
      notify(translateOr('sale_bulk_limit', 'Select at most 25 sales for one change.'), 'error')
      return
    }
    if (pendingBulkRequest || pendingBulkFieldRequest) {
      notify(translateOr('sale_bulk_pending', 'A previous request has an unknown outcome. Retry the original request or discard it before starting another.'), 'error')
      return
    }
    const frozenSales = (field === 'status' ? selectedSales : fieldEditableSales).map((sale) => ({ ...sale }))
    if (!frozenSales.length) return
    const sourceChoices = uniqueChoices(frozenSales.flatMap((sale) => choicesForSale(sale, field)))
    let targetChoices: BulkSaleChoice[] = sourceChoices
    try {
      if (field === 'status') {
        targetChoices = ALL_STATUSES.filter((status) => !['partial_return', 'returned'].includes(status)).map((status) => ({ key: `value:${status.toLocaleLowerCase()}`, label: getStatusLabel(status, t), value: status }))
      } else if (field === 'payment_method') {
        let configured: unknown = settings?.pos_payment_methods
        if (typeof configured === 'string') { try { configured = JSON.parse(configured) } catch { configured = [] } }
        targetChoices = uniqueChoices([...sourceChoices, ...(Array.isArray(configured) ? configured : []).map((method) => valueChoice(method, translateOr('none', 'None')))])
      } else {
        const result = field === 'customer'
          ? await getSalesCustomerPicker({ page: 1, pageSize: SALES_BULK_LINKED_PAGE_SIZE })
          : await getDeliveryContacts({ page: 1, pageSize: SALES_BULK_LINKED_PAGE_SIZE })
        const record = (result || {}) as Record<string, unknown>
        const rows = Array.isArray(result) ? result : Array.isArray(record.data) ? record.data : Array.isArray(record.items) ? record.items : []
        targetChoices = uniqueChoices([
          linkedChoice(null, null, field === 'customer' ? translateOr('no_customer', 'No customer') : translateOr('no_driver', 'No driver')),
          ...sourceChoices,
          ...(rows as Array<Record<string, unknown>>).map((row) => linkedChoice(row.id, row.name, translateOr('none', 'None'))),
        ])
      }
    } catch (error) {
      notify(getErrorMessage(error, translateOr('load_failed', 'Not loaded')), 'error')
      return
    }
    setBulkChangePrompt({
      field,
      sales: frozenSales,
      rows: frozenSales.map((sale) => ({
        id: Number(sale.id),
        receipt: String(sale.receipt_number || `#${sale.id}`),
        currentKeys: choicesForSale(sale, field).map((choice) => choice.key),
        // S4-41: a Not Paid sale whose recorded payment does not cover it cannot
        // become paid. The Worker refuses a group containing one, so the review
        // names it and leaves it out instead (the same rule, shared file).
        ...(field === 'status' ? { blockedTargetKeys: PAID_SALE_STATUSES.filter((status) => statusChangeNeedsPayment(salePaymentStatus(sale), status, { ...sale, refund_usd: returnOwedReductionUsd(sale) })).map((status) => `value:${status}`) } : {}),
      })),
      sourceChoices,
      targetChoices,
      cancelledCount: selectedSales.length - frozenSales.length,
    })
  }

  const searchBulkLinkedTargets = async (query: string) => {
    if (!canBulkSales) return
    const prompt = bulkChangePrompt
    if (!prompt || (prompt.field !== 'customer' && prompt.field !== 'delivery_contact')) return
    const searchVersion = ++bulkTargetSearchVersionRef.current
    await new Promise<void>((resolve) => {
      if (bulkTargetSearchTimerRef.current != null) window.clearTimeout(bulkTargetSearchTimerRef.current)
      // Resolve the superseded wait so its caller can settle; its version
      // check below prevents it from issuing a request.
      bulkTargetSearchResolveRef.current?.()
      bulkTargetSearchResolveRef.current = resolve
      bulkTargetSearchTimerRef.current = window.setTimeout(() => {
        bulkTargetSearchTimerRef.current = null
        if (bulkTargetSearchResolveRef.current === resolve) bulkTargetSearchResolveRef.current = null
        resolve()
      }, SALES_BULK_LINKED_SEARCH_DEBOUNCE_MS)
    })
    if (searchVersion !== bulkTargetSearchVersionRef.current) return
    try {
      const result = prompt.field === 'customer'
        ? await getSalesCustomerPicker({ search: query, page: 1, pageSize: SALES_BULK_LINKED_PAGE_SIZE })
        : await getDeliveryContacts({ search: query, page: 1, pageSize: SALES_BULK_LINKED_PAGE_SIZE })
      const record = (result || {}) as Record<string, unknown>
      const rows = Array.isArray(result) ? result : Array.isArray(record.data) ? record.data : Array.isArray(record.items) ? record.items : []
      if (searchVersion !== bulkTargetSearchVersionRef.current) return
      setBulkChangePrompt((current) => {
        if (!current || current.field !== prompt.field) return current
        const emptyLabel = current.field === 'customer' ? translateOr('no_customer', 'No customer') : translateOr('no_driver', 'No driver')
        return {
          ...current,
          targetChoices: uniqueChoices([
            linkedChoice(null, null, emptyLabel),
            ...current.sourceChoices,
            ...(rows as Array<Record<string, unknown>>).map((row) => linkedChoice(row.id, row.name, emptyLabel)),
          ]),
        }
      })
    } catch (error) {
      if ((error as { name?: string } | null)?.name === 'AbortError') throw error
      notify(getErrorMessage(error, translateOr('load_failed', 'Not loaded')), 'error')
      throw error
    }
  }


  const handleBulkStatusUpdate = async (nextStatus: string, extra: SaleCancelPayload | Record<string, unknown> | null = null, confirmed = false, retryOriginal = false) => {
    return handleScopedBulkStatusUpdate(nextStatus, extra, confirmed, retryOriginal, selectedSales, '')
  }

  const handleScopedBulkStatusUpdate = async (nextStatus: string, extra: SaleCancelPayload | Record<string, unknown> | null = null, confirmed = false, retryOriginal = false, scopeSales: SaleRecord[] = selectedSales, sourceStatus = '', requestSales: SaleRecord[] = scopeSales) => {
    // Keep the original selection vocabulary inside the frozen scoped flow;
    // focused compatibility checks and the prompt copy both rely on it.
    const selectedSales = scopeSales
    if (!canBulkSales) return
    // View-only (Part 557): bulk status writes share sales.status with single
    // status changes, including the per-action override.
    if (!canChangeSaleStatus) {
      notify?.(translateOr('perm_view_only_action', 'View only: you do not have permission to change sales.'), 'error')
      return
    }
    const retryRequest = retryOriginal ? pendingBulkRequest : null
    if (retryOriginal && !retryRequest) return
    // Retry is an explicit continuation of the already-confirmed frozen body.
    if (retryRequest) confirmed = true
    if (pendingBulkRequest && !retryOriginal) {
      notify(translateOr('sale_bulk_pending', 'A previous request has an unknown outcome. Retry the original request or discard it before starting another.'), 'error')
      return
    }
    if (!retryRequest && scopeSales.length > 25) {
      notify(translateOr('sale_bulk_limit', 'Select at most 25 sales for one status change.'), 'error')
      return
    }
    if ((!retryRequest && !selectedSales.length) || !beginSingleAction(bulkStatusInFlightRef, { blocked: !!bulkStatusSaving })) return
    if (!retryRequest && !scopeSales.length) {
      finishSingleAction(bulkStatusInFlightRef)
      return
    }
    if (!confirmed && !extra) {
      bulkStatusSelectionRef.current = requestSales.map(sale => ({ id: Number(sale.id), expected_status: String(sale.sale_status || 'completed'), expected_updated_at: sale.updated_at == null ? null : String(sale.updated_at) }))
    }
    // Bulk cancellation freezes the matched sales, then collects the same
    // reason, notes, and lost-fee questions independently for every sale.
    if (!retryRequest && nextStatus === 'cancelled' && !extra) {
      finishSingleAction(bulkStatusInFlightRef)
      setCancelPrompt({ mode: 'bulk', sales: scopeSales, requestSales, sourceStatus })
      return
    }
    // S4-2: a BULK status flip is exactly what deducted 9 already-counted
    // units on Sep 3 2026 -- it used to apply the moment the button was
    // pressed, with no confirmation at all. It now goes through the same
    // dialog as a single change, which states the before/after.
    if (!confirmed && !extra) {
      const distinctStatuses = Array.from(new Set(scopeSales.map((sale) => saleStatusDisplay(sale).status)))
      finishSingleAction(bulkStatusInFlightRef)
      setStatusPrompt({
        mode: 'bulk',
        nextStatus,
        sales: scopeSales,
        requestSales,
        sourceStatus,
        label: translateOr('sale_status_confirm_count', '{n} sales', 'ការលក់ {n}').replace('{n}', String(scopeSales.length)),
        fromLabel: distinctStatuses.map((status) => getStatusLabel(status, t)).join(', '),
        mixed: distinctStatuses.length > 1,
        // "Can this batch move stock at all" -- true if ANY selected sale that
        // is inside the stock ledger crosses the held() line.
        movesStock: scopeSales.some((sale) => Number(sale.stock_skipped || 0) !== 1 && transitionMovesStock(saleStatusDisplay(sale).status, nextStatus)),
        // Only meaningful when the whole batch is already outside the stock
        // ledger; a mixed batch still moves stock for the rest.
        alreadySkipped: selectedSales.length > 0 && selectedSales.every((sale) => Number(sale.stock_skipped || 0) === 1),
      })
      return
    }
    setBulkStatusSaving(nextStatus)
    try {
      const perSaleCancel = (extra as { per_sale_cancellations?: BulkSaleCancelDraft[] } | null)?.per_sale_cancellations
      const cancelById = new Map((perSaleCancel || []).map((draft) => [draft.id, draft]))
      const sharedCancellation = nextStatus === 'cancelled' ? { cancel_reason: String(extra?.cancel_reason || ''), cancel_note: String(extra?.cancel_note || '') } : {}
      const request: BulkSaleStatusPayload = retryRequest || {
        client_request_id: crypto.randomUUID(),
        items: bulkStatusSelectionRef.current.map((item) => {
          const draft = cancelById.get(item.id)
          if (!draft) return item
          return {
            ...item,
            cancel: buildBulkSaleCancelInput(draft),
          }
        }),
        target_status: nextStatus,
        ...(sourceStatus ? { source_status: sourceStatus } : {}),
        ...(!perSaleCancel ? sharedCancellation : {}),
      }
      // Preserve the entire frozen body before sending. A retry must not use
      // refreshed sales/selection, even when the first response was lost.
      savePendingBulkRequest(request)
      const result = await updateSalesBulkStatus(request)
      savePendingBulkRequest(null)
      setSelectedIds(new Set<number>())
      await Promise.all([loadSales(true), actionHistory.refreshServerItems()])
      for (const channel of ['inventory', 'products', 'returns']) window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel } }))
      notify(translateOr('sale_bulk_status_result', 'Updated {changed} sales; {unchanged} unchanged.', 'បានកែប្រែការលក់ {changed}; មិនផ្លាស់ប្តូរ {unchanged}។').replace('{changed}', String(result.changedCount)).replace('{unchanged}', String(result.unchangedCount)), 'success')
    } catch (error) {
      // The Worker refuses an unpaid member before it writes anything or records
      // the request id (a committed original would have been answered with its
      // receipt instead), so the outcome is known and there is nothing to retry.
      // The review saw that sale as paid, so this page's copy of it is stale:
      // reload, and the next review names it.
      const unpaid = (error as { code?: string } | null)?.code === 'insufficient_payment_for_status'
      // A request saved before the retired tick can never succeed (a committed one is answered by its receipt).
      const retired = (error as { code?: string } | null)?.code === 'sale_skip_stock_retired'
      if (unpaid || retired || (!retryRequest && directMutationRefusedBeforeWrite(error))) {
        savePendingBulkRequest(null)
        void loadSales(true)
      }
      notify(unpaid
        ? translateOr('sale_settlement_full_required', 'The full sale balance must be covered before completing it.')
        // A group cancel whose lost fee holds riel that is not whole 100៛ notes (the fee field marks it inline first).
        : (error as { code?: string } | null)?.code === 'riel_cash_not_hundreds' ? translateOr('riel_cash_not_hundreds', 'Cash riel must be whole 100៛ notes.', 'រៀលសាច់ប្រាក់ ត្រូវគត់ ១០០៛។')
        : getErrorMessage(error, translateOr('update_failed', 'Changes not saved')), 'error')
    } finally {
      finishSingleAction(bulkStatusInFlightRef)
      setBulkStatusSaving('')
    }
  }

  const driverWindowClosedMessage = (): string => translateOr('sale_driver_window_closed', 'The edit window for this sale has closed. An admin can still change the driver.', 'រយៈពេលកែប្រែការលក់នេះបានបិទហើយ។ អ្នកគ្រប់គ្រងនៅតែអាចប្ដូរអ្នកដឹកជញ្ជូនបាន។')
  const submitBulkFieldChange = async (field: Exclude<BulkSaleField, 'status'>, source: BulkSaleChoice, target: BulkSaleChoice, matched: BulkSaleChangeRow[], frozenSales: SaleRecord[], retryRequest?: BulkSaleUpdatePayload): Promise<boolean> => {
    // One sale's driver needs sales:amend alone, like its delivery cost; every other field change here is a group action.
    const oneSaleDriver = field === 'delivery_contact' && (retryRequest ? retryRequest.items.length : frozenSales.length) === 1
    if (!canBulkSales && !oneSaleDriver) return false
    if (!(field === 'customer' ? canReassignSaleCustomer : canAmendSales)) return false
    if (!retryRequest && !matched.length) return false
    // A driver change follows the sale edit window like the delivery-cost edit: outside it only an admin may change
    // a sale's driver (the Worker refuses the same way; this says so before sending).
    if (field === 'delivery_contact' && !retryRequest && !isAdmin) {
      const matchedIds = new Set(matched.map((row) => row.id))
      if (frozenSales.some((sale) => matchedIds.has(Number(sale.id)) && !saleAmendmentWindowAllows(settings?.sale_amendment_window_minutes, sale.created_at, isAdmin))) {
        notify(driverWindowClosedMessage(), 'error')
        return false
      }
    }
    if (!beginSingleAction(bulkStatusInFlightRef, { blocked: bulkFieldSaving })) return false
    setBulkFieldSaving(true)
    try {
      const payload: BulkSaleUpdatePayload = retryRequest || {
        client_request_id: crypto.randomUUID(),
        items: frozenSales.map((sale) => ({ id: Number(sale.id), expected_updated_at: sale.updated_at == null ? null : String(sale.updated_at) })),
        action: field === 'payment_method'
          ? { kind: 'payment_method', source: source.value ?? null, target: String(target.value || '') }
          : { kind: field, source_id: source.id ?? null, target_id: target.id ?? null },
      }
      savePendingBulkFieldRequest(payload)
      const result = await updateSalesBulkField(payload)
      savePendingBulkFieldRequest(null)
      setBulkChangePrompt(null)
      setSelectedIds(new Set<number>())
      await Promise.all([loadSales(true), actionHistory.refreshServerItems()])
      window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel: 'sales' } }))
      notify(translateOr('sale_bulk_status_result', 'Updated {changed} sales; {unchanged} unchanged.').replace('{changed}', String(result.changedCount)).replace('{unchanged}', String(result.unchangedCount)), 'success')
      return result.changedCount > 0
    } catch (error) {
      // A group holding a cancelled sale is refused before anything is written
      // (a committed original would have been answered with its receipt), so
      // the retry body is dropped and the list reloaded to show the status.
      const cancelled = saleCancelledRefusal(error)
      if (cancelled || (!retryRequest && directMutationRefusedBeforeWrite(error))) {
        savePendingBulkFieldRequest(null)
        setBulkChangePrompt(null)
        void loadSales(true)
      }
      if ((error as { code?: string } | null)?.code === 'window') {
        notify(driverWindowClosedMessage(), 'error')
        return false
      }
      // A relabel to cash of riel that is not whole 100៛ notes: a group action has no field to mark.
      if ((error as { code?: string } | null)?.code === 'riel_cash_not_hundreds') {
        notify(translateOr('riel_cash_not_hundreds', 'Cash riel must be whole 100៛ notes.', 'រៀលសាច់ប្រាក់ ត្រូវគត់ ១០០៛។'), 'error')
        return false
      }
      notify(cancelled ? cancelledRefusalMessage() : getErrorMessage(error, translateOr('update_failed', 'Changes not saved')), 'error')
      return false
    } finally {
      finishSingleAction(bulkStatusInFlightRef)
      setBulkFieldSaving(false)
    }
  }

  // G3: change or clear ONE sale's driver from its detail. It is the group driver change with one sale (the Worker
  // names it sale.delivery.single): the same before/after record and Undo, but authorised like the delivery cost
  // (sales:amend alone) and closed outside the sale edit window for a non-admin. The delivery expenses linked to the
  // sale and its old driver move to the new driver in the same write.
  const changeSaleDriver = async (sale: SaleRecord, target: { id: number; name: string } | null): Promise<boolean> => {
    if (pendingBulkFieldRequest) {
      notify(translateOr('sale_bulk_pending', 'A previous request has an unknown outcome. Retry the original request or discard it before starting another.'), 'error')
      return false
    }
    const source = choiceForSale(sale, 'delivery_contact')
    const changed = await submitBulkFieldChange('delivery_contact', source, linkedChoice(target?.id, target?.name, ''), [{ id: Number(sale.id), receipt: String(sale.receipt_number || sale.id), currentKeys: [source.key] }], [sale])
    // The detail can be open on a sale that is not on the visible list page (opened from Records, a search or a
    // report), where no list refresh reaches it: read the sale again so the open detail shows its new driver.
    if (changed && !visibleSales.some((row) => Number(row.id) === Number(sale.id))) {
      const fresh = await readAuthoritativeSale(Number(sale.id), (row) => Number(row.delivery_contact_id ?? 0) === Number(target?.id ?? 0)).catch(() => null)
      if (fresh) {
        const replace = (row: SaleRecord | null) => Number(row?.id) === Number(sale.id) ? fresh : row
        setDetailSale(replace)
        setSelectedSale(replace)
      }
    }
    return changed
  }

  // What the review dialog lists before the write: the delivery expenses that would move with the driver. The Worker
  // runs every refusal of the real write (edit window, cancelled, permission) and writes nothing; null = refused.
  const previewSaleDriver = async (sale: SaleRecord, target: { id: number; name: string } | null): Promise<{ expenseCount: number } | null> => {
    if (pendingBulkFieldRequest) {
      notify(translateOr('sale_bulk_pending', 'A previous request has an unknown outcome. Retry the original request or discard it before starting another.'), 'error')
      return null
    }
    const source = choiceForSale(sale, 'delivery_contact')
    try {
      const result = await previewSalesBulkField({
        client_request_id: crypto.randomUUID(),
        items: [{ id: Number(sale.id), expected_updated_at: sale.updated_at == null ? null : String(sale.updated_at) }],
        action: { kind: 'delivery_contact', source_id: source.id ?? null, target_id: target?.id ?? null },
      })
      // Expense detail is for people who may view expenses; the Worker already sends an amend-only caller a zero count.
      return { expenseCount: canViewFees ? Number(result.movedExpenseCount) || 0 : 0 }
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      const cancelled = saleCancelledRefusal(error)
      notify(code === 'window' ? driverWindowClosedMessage() : cancelled ? cancelledRefusalMessage() : getErrorMessage(error, translateOr('update_failed', 'Changes not saved')), 'error')
      void loadSales(true)
      return null
    }
  }

  const customerRows = (result: unknown): Array<Record<string, unknown>> => {
    const record = (result || {}) as Record<string, unknown>
    return Array.isArray(result) ? result as Array<Record<string, unknown>> : Array.isArray(record.data) ? record.data as Array<Record<string, unknown>> : Array.isArray(record.items) ? record.items as Array<Record<string, unknown>> : []
  }
  const loadSaleCustomerChoices = async (sale: SaleRecord, search = '') => {
    if (customerModeRef.current !== 'assignment' || statusSecurityScope !== statusSecurityRef.current || saleCustomerOpenRef.current !== Number(sale.id)) return
    const ticket = { security: statusSecurityScope, generation: saleCustomerGenerationRef.current }
    const current = () => customerRequestIsCurrent(ticket, statusSecurityRef.current, saleCustomerGenerationRef.current)
    const searchVersion = ++saleCustomerSearchVersionRef.current
    saleCustomerSearchAbortRef.current?.abort()
    const controller = new AbortController()
    saleCustomerSearchAbortRef.current = controller
    const normalizedSearch = String(search || '').trim()
    if (normalizedSearch.length < 2 && normalizedSearch.replace(/\D/g, '').length < 3) {
      setSaleCustomerPrompt((row) => row?.sale.id === sale.id ? { ...row, choices: [], loading: false, error: '' } : row)
      return
    }
    setSaleCustomerPrompt((row) => row?.sale.id === sale.id ? { ...row, choices: [], loading: true, error: '' } : row)
    try {
      const result = await getSalesCustomerPicker({ search: normalizedSearch, page: 1, pageSize: SALES_BULK_LINKED_PAGE_SIZE }, { requireFresh: true, signal: controller.signal })
      const choices = customerRows(result).map((row) => ({
        id: Number(row.id),
        name: String(row.name || `#${row.id}`),
        phone: typeof row.phone === 'string' ? row.phone : null,
        membershipNumber: typeof row.membership_number === 'string' ? row.membership_number : null,
      })).filter((row) => Number.isFinite(row.id) && row.id > 0)
      if (!current() || searchVersion !== saleCustomerSearchVersionRef.current) return
      setSaleCustomerPrompt((row) => row?.sale.id === sale.id ? { ...row, choices, loading: false, resultsQuery: normalizedSearch } : row)
    } catch (error) {
      if (!current() || searchVersion !== saleCustomerSearchVersionRef.current || controller.signal.aborted) return
      setSaleCustomerPrompt((row) => row?.sale.id === sale.id ? { ...row, choices: [], loading: false, error: getErrorMessage(error, translateOr('sale_customer_choices_load_failed', 'Customer search failed')) } : row)
    }
  }
  const openSaleCustomerEdit = (sale: SaleRecord) => {
    if (!authReady || statusSecurityScope !== statusSecurityRef.current || customerModeRef.current === 'denied') return
    const pendingBelongsToSale = (pendingBulkFieldRequest?.action.kind === 'customer' || pendingBulkFieldRequest?.action.kind === 'customer_name')
      && pendingBulkFieldRequest.items.length === 1
      && Number(pendingBulkFieldRequest.items[0]?.id) === Number(sale.id)
    if (pendingBulkFieldRequest && !pendingBelongsToSale) {
      notify(translateOr('sale_bulk_pending', 'A previous request has an unknown outcome. Retry the original request or discard it before starting another.'), 'error')
      return
    }
    saleCustomerSearchVersionRef.current += 1
    saleCustomerGenerationRef.current += 1
    saleCustomerOpenRef.current = Number(sale.id)
    saleCustomerSearchAbortRef.current?.abort()
    setSaleCustomerNameForm(null)
    setSaleCustomerPrompt(null)
    if (pendingBelongsToSale && pendingBulkFieldRequest?.action.kind === 'customer') {
      setSaleCustomerPrompt({ sale: { ...sale }, choices: [] })
      return
    }
    if (customerModeRef.current === 'name-only') {
      setSaleCustomerNameForm({ sale: { ...sale }, name: String(sale.customer_name || ''), phone: String(sale.customer_phone || '') })
      return
    }
    if (pendingBulkFieldRequest?.action.kind === 'customer_name') {
      setSaleCustomerNameForm({ sale: { ...sale }, name: String(sale.customer_name || ''), phone: String(sale.customer_phone || '') })
    } else setSaleCustomerPrompt({ sale: { ...sale }, choices: [] })
  }
  const refreshSaleCustomerViews = async () => {
    await Promise.all([loadSales(true), actionHistory.refreshServerItems()])
    window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel: 'sales' } }))
  }
  // Shared by the group field change above and the one-sale customer change.
  const saleCancelledRefusal = (error: unknown) => (error as { code?: string } | null)?.code === 'cancelled_sale_read_only'
  const cancelledRefusalMessage = () => translateOr('sale_cancelled_read_only', 'A cancelled sale cannot be edited. Nothing was changed.', 'ការលក់ដែលបានបោះបង់មិនអាចកែប្រែបានទេ។ គ្មានអ្វីត្រូវបានផ្លាស់ប្ដូរទេ។')
  const submitSaleCustomerChange = async (sale: SaleRecord, target: { id: number; name: string } | null, retryRequest?: BulkSaleUpdatePayload, name?: string) => {
    const nameOnly = name !== undefined || retryRequest?.action.kind === 'customer_name'
    if (!authReady || statusSecurityScope !== statusSecurityRef.current || customerModeRef.current === 'denied' || (!nameOnly && customerModeRef.current !== 'assignment') || saleCustomerOpenRef.current !== Number(sale.id)) return false
    const ticket = { security: statusSecurityScope, generation: saleCustomerGenerationRef.current }
    const current = () => customerRequestIsCurrent(ticket, statusSecurityRef.current, saleCustomerGenerationRef.current)
    if (retryRequest && (retryRequest !== pendingBulkFieldRequest || retryRequest.items.length !== 1 || Number(retryRequest.items[0]?.id) !== Number(sale.id) || !['customer', 'customer_name'].includes(retryRequest.action.kind))) return false
    if (pendingBulkFieldRequest && !retryRequest) {
      notify(translateOr('sale_bulk_pending', 'A previous request has an unknown outcome. Retry the original request or discard it before starting another.'), 'error')
      return false
    }
    if (!beginSingleAction(bulkStatusInFlightRef, { blocked: bulkFieldSaving || saleCustomerSaving })) return false
    setBulkFieldSaving(true); setSaleCustomerSaving(true)
    const payload: BulkSaleUpdatePayload = retryRequest || {
      client_request_id: crypto.randomUUID(),
      items: [{ id: Number(sale.id), expected_updated_at: sale.updated_at == null ? null : String(sale.updated_at) }],
      action: nameOnly ? { kind: 'customer_name', name: String(name || '').trim() } : { kind: 'customer', source_id: sale.customer_id == null ? null : Number(sale.customer_id), target_id: target?.id ?? null },
    }
    try {
      // Save before sending and never replace this body while its outcome is
      // unknown. The bulk endpoint owns receipt-backed exact-request replay.
      savePendingBulkFieldRequest(payload)
      const result = await updateSalesBulkField(payload)
      if (!current()) return false
      // Choosing the same customer again brings today's phone and address; unchanged then means the sale already has them.
      const sameCustomer = payload.action.kind === 'customer' && payload.action.source_id != null && payload.action.source_id === payload.action.target_id
      if (result.changedCount === 0 && !sameCustomer) {
        savePendingBulkFieldRequest(null)
        setSaleCustomerPrompt(null)
        setSaleCustomerNameForm(null)
        setDetailSale(null)
        await refreshSaleCustomerViews()
        if (!current()) return false
        notify(translateOr('sale_customer_conflict', 'This sale changed before the customer link could be saved. Refresh and review it.'), 'error')
        return false
      }
      savePendingBulkFieldRequest(null)
      await refreshSaleCustomerViews()
      if (!current()) return false
      // The refreshed sale can leave the active search/page after assignment.
      // Close the old detail instead of combining a new id/name with stale
      // phone, address, or membership snapshots.
      setDetailSale(null)
      setSaleCustomerPrompt(null)
      setSaleCustomerNameForm(null)
      notify(translateOr('sale_bulk_status_result', 'Updated {changed} sales; {unchanged} unchanged.').replace('{changed}', String(result.changedCount)).replace('{unchanged}', String(result.unchangedCount)), 'success')
      return true
    } catch (error) {
      if (!current()) return false
      // A rejected first attempt is known not to have committed. A rejected
      // retry (especially permission denial before receipt lookup) says
      // nothing about the original attempt: keep its exact recovery body.
      if (!retryRequest && isKnownUncommittedSaleCustomerChangeError(error)) savePendingBulkFieldRequest(null)
      notify((error as { code?: string } | null)?.code === 'loyalty_reassignment_requires_reconciliation'
        ? translateOr('sale_customer_loyalty_blocked', 'This customer change affects loyalty points and needs reconciliation. The sale was not changed. Ask an administrator to review it.')
        : saleCancelledRefusal(error) ? cancelledRefusalMessage() : getErrorMessage(error, translateOr('update_failed', 'Changes not saved')), 'error')
      return false
    } finally { finishSingleAction(bulkStatusInFlightRef); setBulkFieldSaving(false); setSaleCustomerSaving(false) }
  }
  const exportVisibleSales = useCallback(async (rows: SaleRecord[] = filtered, filePrefix = 'sales-visible') => {
    openExportOptions(rows, filePrefix)
  }, [filtered, openExportOptions])

  const saleCustomerPendingRequest = saleCustomerPrompt
    && pendingBulkFieldRequest?.action.kind === 'customer'
    && pendingBulkFieldRequest.items.length === 1
    && Number(pendingBulkFieldRequest.items[0]?.id) === Number(saleCustomerPrompt.sale.id)
    ? pendingBulkFieldRequest
    : null

  const salesExportItems = useMemo<Array<PortalMenuItem | null | false>>(() => canExportSales ? ([
    { label: translateOr('export_visible_sales', 'Export visible sales', 'នាំចេញការលក់ដែលកំពុងបង្ហាញ'), onClick: () => exportVisibleSales(filtered, 'sales-visible') },
    selectedSales.length ? { label: translateOr('export_selected_sales', 'Export selected sales', 'នាំចេញការលក់ដែលបានជ្រើស'), onClick: handleExportSelected, color: 'blue' } : null,
    statusFilter !== 'all' ? { label: translateOr('export_filtered_status', `Export ${getStatusLabel(statusFilter, t)}`, `នាំចេញតាមស្ថានភាព ${getStatusLabel(statusFilter, t)}`), onClick: () => openWholeExport(`sales-${statusFilter}`) } : null,
    (stripRange.startDate || stripRange.endDate) ? { label: translateOr('export_filtered_time_range', 'Export filtered time range', 'នាំចេញតាមចន្លោះពេលដែលបានតម្រង'), onClick: () => openWholeExport('sales-filtered') } : null,
    'divider',
    { label: translateOr('export_detailed_sales_report', 'Detailed sales report', 'របាយការណ៍លម្អិតការលក់'), onClick: () => setShowExport(true), color: 'green' },
  ].filter(Boolean) as Array<PortalMenuItem | null | false>) : [], [canExportSales, exportVisibleSales, filtered, handleExportSelected, stripRange.startDate, stripRange.endDate, selectedSales.length, statusFilter, t, translateOr, salesFilterParams, salesSortSpec])

  const salesFilterSections = useMemo(() => ([
    {
      id: 'status',
      label: t('status') || 'Status',
      options: [
        { id: 'all', label: t('all_statuses') || 'All statuses', active: statusFilter === 'all', onClick: () => setStatusFilter('all') },
        ...ALL_STATUSES.map((status) => ({
          id: status,
          label: getStatusLabel(status, t),
          active: isMultiActive(statusFilter, status),
          onClick: () => setStatusFilter(toggleMultiValue(statusFilter, status)),
        })),
        {
          id: RETURN_TO_CONFIRM,
          label: translateOr('returned_to_confirm', 'Returned, to confirm', 'បានប្រគល់ ត្រូវបញ្ជាក់'),
          active: isMultiActive(statusFilter, RETURN_TO_CONFIRM),
          onClick: () => setStatusFilter(toggleMultiValue(statusFilter, RETURN_TO_CONFIRM)),
        },
      ],
    },
    isAdmin ? {
      id: 'user',
      label: t('user') || 'User',
      searchable: true,
      options: [
        { id: 'all', label: t('all_users') || 'All users', active: userFilter === 'all', onClick: () => setUserFilter('all') },
        ...userOptions.map((option) => {
          const id = String(option?.id || '')
          return {
            id: `user-${id}`,
            // N13: actors are named by USERNAME everywhere the rows are, so the
            // filter that narrows those rows must offer the same name.
            label: option?.username || option?.name || `User ${id}`,
            active: isMultiActive(userFilter, id),
            onClick: () => setUserFilter(toggleMultiValue(userFilter, id)),
          }
        }).filter((option) => option.id !== 'user-'),
      ],
    } : null,
    // Sort folds INTO this menu (user, Aug 31: "the arrange by can be
    // folded into filter menu") — the toolbar keeps only Search + Scan +
    // Filters. Date/Total are the two meaningful orderings; Cashier stays a
    // FILTER (the 'user' section above), never a sort ("same for cashier").
    {
      id: 'sort',
      label: translateOr('sort', 'Sort', 'តម្រៀប'),
      options: [
        { id: 'date-desc', label: translateOr('sort_newest_first', 'Newest first', 'ថ្មីៗមុន'), active: salesSortSpec.field === 'date' && salesSortSpec.direction === 'desc', onClick: () => setSalesSortSpec({ field: 'date', direction: 'desc' }) },
        { id: 'date-asc', label: translateOr('sort_oldest_first', 'Oldest first', 'ចាស់ៗមុន'), active: salesSortSpec.field === 'date' && salesSortSpec.direction === 'asc', onClick: () => setSalesSortSpec({ field: 'date', direction: 'asc' }) },
        { id: 'total-desc', label: translateOr('sort_total_high', 'Total: high → low', 'សរុប៖ ច្រើន → តិច'), active: salesSortSpec.field === 'total' && salesSortSpec.direction === 'desc', onClick: () => setSalesSortSpec({ field: 'total', direction: 'desc' }) },
        { id: 'total-asc', label: translateOr('sort_total_low', 'Total: low → high', 'សរុប៖ តិច → ច្រើន'), active: salesSortSpec.field === 'total' && salesSortSpec.direction === 'asc', onClick: () => setSalesSortSpec({ field: 'total', direction: 'asc' }) },
      ],
    },
    // The Period date filter is gone from this menu: the Start→End range row
    // above the search bar (StatsRangeRow → stripRange) is the single date
    // scope now and drives the list directly, so a second date control here
    // would just be a way to disagree with it (user, Aug 31).
  ].filter(Boolean)), [isAdmin, salesSortSpec, statusFilter, t, translateOr, userFilter, userOptions])

  const activeSalesFilterCount = useMemo(
    () => countActiveFlags([statusFilter !== 'all', userFilter !== 'all', !(salesSortSpec.field === 'date' && salesSortSpec.direction === 'desc')]),
    [salesSortSpec.direction, salesSortSpec.field, statusFilter, userFilter],
  )
  // Group-by-status is gone (Part 549) — the list always groups by day.
  const showSalesActionGroups = false

  if (selectedSale) {
    return (
      <Suspense fallback={null}>
        <Receipt
          sale={selectedSale}
          settings={settings || undefined}
          onClose={() => setSelectedSale(null)}
          // The receipt view is a full-screen replacement for this page, so
          // starting a return has to leave it first -- the return modal
          // renders in the list tree below.
          onReturn={canAddReturn ? () => { setSelectedSale(null); startReturnForSale(selectedSale) } : undefined}
          returnLabel={t('return') || 'Return'}
          returnDisabledReason={returnBlockedReasonFor(selectedSale)}
        />
      </Suspense>
    )
  }
  if (loadError && !loading && !sales.length) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-4 p-8">
        <div className="text-4xl">!</div>
        <p role="alert" className={`${loadErrorClass(loadError)} text-center`}>{loadError}</p>
        <button type="button" onClick={retrySalesReads} className="btn-primary">
          {t('retry') || 'Retry'}
        </button>
      </div>
    )
  }

  return (
    <div className={`${embedded ? '' : 'page-scroll '}flex flex-col px-3 pb-3 pt-0 sm:px-6 sm:pb-6 sm:pt-0`}>
      {/* Import/Manage/History action row. The Sales daily/reports view moved
          out to its own top-level Reports hub section (ReportsHub.tsx), so
          Sales now shows only the receipts list. Import/Export each take an
          equal share of the row (flex-1); Manage folds Import + Export into
          one dropdown (same pattern Products.tsx uses), History before Manage,
          matching Products' ordering. */}
      {/* The stats strip leads the page: range row (with History + the ONE
          Manage menu folding Import/Export — "export history and stats can
          be in one manage button") then the mini stat cards. The old
          standalone action row and the centered pagination row are gone;
          the pager now rides the sticky search row below. */}
      <div className="mt-3 mb-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500 dark:text-gray-400">
        <span role="status" aria-live="polite">
          {stripStatus === 'loading' ? translateOr('sales_strip_loading', 'Loading period totals…', 'កំពុងផ្ទុកចំនួនសរុបតាមរយៈពេល…')
              : stripPausedUntil ? readBudgetSentence(translateOr('read_budget_paused', 'Paused until {time}'), stripPausedUntil)
              : stripStatus === 'error' ? translateOr('sales_strip_failed', 'Period totals unavailable.', 'មិនអាចផ្ទុកចំនួនសរុបតាមរយៈពេលបានទេ។')
                : stripStatus === 'unavailable' ? translateOr('sales_strip_unavailable', 'Period totals are not available in this view.', 'មិនអាចមើលចំនួនសរុបតាមរយៈពេលនៅទីនេះបានទេ។') : null}
        </span>
        {stripStatus === 'error' && !stripPausedUntil ? (
          <button type="button" className="btn-secondary min-h-[44px] px-3 text-xs" onClick={() => { void loadStatsStrip() }}>
            {translateOr('sales_strip_retry', 'Retry totals', 'ព្យាយាមផ្ទុកចំនួនសរុបម្ដងទៀត')}
          </button>
        ) : null}
      </div>
      <StatsStrip
        // Keep a clear visual breath after the Sales hub's section tabs;
        // without this, the first stats row reads as part of the title row.
        className="mb-4"
        cards={stripCards}
        loading={stripLoading}
        t={t}
        range={stripRange}
        onRangeChange={setStripRange}
        showTime
        iconOnly
        compactRange
        cardsControl={canViewAcquisitionCosts(user) && lossFiguresOf(stripData?.totals) ? <IncludeLossesSwitch tr={translateOr} /> : null}
        // No `summary` beside the Stats chip on Sales: the outside "N sales ·
        // $revenue" duplicated the strip's own Sales + Revenue cards (user,
        // Aug 31: "the outside stats is redundant with the stat in the stat
        // button"). Open the Stats chip to see the same figures.
        // Export + Manage stay beside the range whether the strip is folded
        // or open. History now occupies the stable trailing pager slot below.
        rangeActions={(
          <>
            {canExportSales ? (
              <SectionExportAction>
                <LazyPortalMenu
                  align="auto"
                  menuClassName="max-h-[calc(70*var(--app-vh))] overflow-auto"
                  trigger={<button type="button" className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-800" aria-label={translateOr('export', 'Export')} title={translateOr('export', 'Export')}><Download className="h-5 w-5 shrink-0" /></button>}
                  items={(salesExportItems || []).filter((item): item is PortalMenuItem => Boolean(item)).map((item) => item === 'divider' ? item : ({ ...item, icon: item.icon ?? <Download className="h-4 w-4 shrink-0" /> }))}
                />
              </SectionExportAction>
            ) : null}
            {canImportSales ? <LazyPortalMenu
              align="auto"
              menuClassName="max-h-[calc(70*var(--app-vh))] overflow-auto"
              trigger={(
                <button
                  type="button"
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center gap-1 rounded-lg border border-gray-200 bg-white px-0 text-xs font-semibold text-gray-700 transition-colors hover:border-blue-300 hover:text-blue-700 dark:border-gray-600 dark:bg-gray-900 dark:text-gray-200 sm:w-auto sm:px-2.5"
                  aria-haspopup="true"
                  aria-label={translateOr('manage', 'Manage')}
                  title={translateOr('manage', 'Manage')}
                >
                  <Settings2 className="h-3.5 w-3.5 shrink-0" />
                  <span className="hidden truncate sm:inline">{translateOr('manage', 'Manage')}</span>
                </button>
              )}
              items={([
                // Import writes sales, so it is Full-Access only (Part 557);
                // Export stays a read and is always offered.
                ...(canImportSales
                  ? [
                      { label: translateOr('import', 'Import'), onClick: () => setShowImport(true), color: 'blue', icon: <Download className="h-4 w-4 shrink-0" /> },
                      'divider' as const,
                    ]
                  : []),
              ] as PortalMenuItem[])}
            /> : null}
          </>
        )}
      />

      {/* Search bar and bulk-action bar pin to the top of the page's scroll
          container while scrolling (Aug 11 2026 UI-polish request, same
          treatment as Products.tsx/Inventory.tsx). Grouped into ONE sticky
          wrapper so there's no need to hand-compute a per-element `top`
          offset to stack them without overlapping -- previously the
          bulk-action bar was independently sticky below a non-sticky
          search row, which pinned the bar but let the search box scroll
          away. Pagination now lives above this group instead of below it,
          matching Products/Inventory's order. */}
      <div className="sticky top-0 z-30 -mx-1 space-y-1.5 bg-gray-50 pb-2 pt-2 dark:bg-gray-900 sm:mx-0">
        {/* The Start→End range that scopes the stats strip above now leads
            this pinned toolbar as its own row, directly above the search bar
            (user, Aug 31: "fish out the start date and end date from the stats
            button ... right above the search bar row"). Same range state
            (stripRange) still feeds the strip's cards. */}
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput
            id="sales-search"
            inputRef={searchInputRef}
            name="sales_search"
            value={search}
            onChange={setSearch}
            placeholder={t('search_sales_placeholder') || 'Search divide by comma, any order: receipt number, customer name, products name, barcode/sku, brand, mem id'}
            ariaLabel={t('search') || 'Search sales'}
          />
          {/* Placeholder above already advertises barcode/sku as a
              searchable field -- same capability Products.tsx/Inventory.tsx/
              POS.tsx expose a camera-scan shortcut for. Added here (and to
              Returns.tsx) to match; same onDetected={setSearch} wiring. */}
          <ScanSearchButton onDetected={setSearch} t={(key: string) => t(key) || key} />
          {/* Sort folded into the Filters menu (Part 549) — the toolbar is
              just Search + Scan + Filters now. */}
          <FilterMenu
            label={t('filters') || 'Filters'}
            activeCount={activeSalesFilterCount}
            sections={salesFilterSections}
            onOpenChange={setSalesFiltersOpen}
            onClear={() => {
              setStatusFilter('all')
              setUserFilter('all')
              setSalesSortSpec({ field: 'date', direction: 'desc' })
            }}
            mobileIconOnly
          />
        </div>
        {salesSearchTooShort ? <p className="mt-1 text-xs text-gray-500" role="status">{t('search_type_one_more')}</p> : null}

      </div>

      {/* Pagination on its own row directly BELOW the search row (user,
          Aug 31: "page back and forth ... below the search bar row"), matching
          Returns/Fees in this hub — never on the date row or the search row
          itself. The list's own footer keeps its pager too. */}
      <PagerActionRow
        className="mb-3"
        leading={canUseShifts ? (
          <ShiftHistoryModal
            label={translateOr('shift', 'Shift')}
            buttonClassName="btn-secondary inline-flex h-10 min-h-10 w-10 items-center justify-center overflow-hidden px-0 py-0 text-[10px]"
          />
        ) : null}
        trailing={<ActionHistoryBar history={actionHistory as unknown as ActionHistoryBarHistory} t={t} align="right" className="h-8 w-8" dense />}
      >
        <PaginationControls
          compact
          rangeAsPageSize
          compactCentered
          page={salesPage}
          pageSize={salesPageSize}
          totalItems={totalSalesCount} totalItemsKnown={totalSalesCount !== null} pageItems={currentSalesPageItems}
          label={t('sales') || 'sales'}
          t={t}
          onPageChange={setSalesPage}
          onPageSizeChange={(size) => {
            setSalesPageSize(size)
            setSalesPage(1)
          }}
        />
      </PagerActionRow>

      {!directStatusSaving && activePendingDirectStatus && String(detailSale?.id) !== activePendingDirectStatus.entityId ? (
        <div role="status" data-needs-reconciliation={activePendingDirectStatus.needsReconciliation || undefined} className="mb-2 grid min-w-0 grid-cols-1 gap-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-100">
          <span className="min-w-0 break-words">{activePendingDirectStatus.needsReconciliation
            ? translateOr('sale_bulk_discard_warning', 'Discard this retry? The previous change may already have succeeded. Check sales and history before starting another request.')
            : translateOr('sale_bulk_pending', 'A previous request has an unknown outcome. Retry the original request or discard it before starting another.')}</span>
          <button type="button" className="btn-secondary" disabled={statusActionRef.current.size > 0 || !canChangeSaleStatus} onClick={() => {
            void retryPendingDirectStatusRequest()
          }}>{translateOr('retry_original_request', 'Retry original request')}</button>
          <button type="button" className="btn-secondary" disabled={statusActionRef.current.size > 0} onClick={discardPendingDirectStatus}>{translateOr('discard_retry', 'Discard retry')}</button>
        </div>
      ) : null}
      {canBulkSales && pendingBulkRequest ? (
        <div role="status" className="mb-2 flex flex-wrap items-center gap-2 rounded-xl border p-3 text-sm">
          <span><Sentences text={translateOr('sale_bulk_pending', 'A previous request has an unknown outcome. Retry the original request or discard it before starting another.')} /></span>
          <button type="button" className="btn-secondary" disabled={!!bulkStatusSaving || !canChangeSaleStatus} onClick={() => handleBulkStatusUpdate(pendingBulkRequest.target_status, null, true, true)}>{translateOr('sale_bulk_retry', 'Retry original request')}</button>
          <button type="button" className="btn-secondary" disabled={!!bulkStatusSaving} onClick={() => {
            void confirmDiscardRetry().then((confirmed) => { if (confirmed) savePendingBulkRequest(null) })
          }}>{translateOr('sale_bulk_discard', 'Discard retry')}</button>
        </div>
      ) : null}
      {canBulkSales && selectedSales.length > 25 && (canChangeSaleStatus || canAmendSales || canChangeSaleCustomer) ? <p role="status" className="ui-error mb-2">{translateOr('sale_bulk_limit', 'Select at most 25 sales for one change.')}</p> : null}
      {canBulkSales && selectedSales.length > 0 ? (
          <div className="bulk-toolbar mb-2 flex flex-wrap items-center gap-1.5 rounded-xl border px-2.5 py-2 text-sm shadow-sm">
            <span className="rounded-full bg-blue-100 px-2.5 py-1 text-xs font-semibold text-blue-700 dark:bg-blue-900/40 dark:text-blue-200">{selectedSales.length}</span>
            {/* Bulk status writes are Full-Access only (Part 557): View-only
                keeps selection for Export, but the status buttons are hidden. */}
            {canChangeSaleStatus ? (
              <button type="button" className="btn-secondary px-2.5 py-1 text-xs" onClick={() => { void openBulkChange('status') }} disabled={selectedSales.length > 25 || !!bulkStatusSaving || bulkFieldSaving}>{translateOr('status', 'Status')}</button>
            ) : null}
            {canAmendSales ? <button type="button" className="btn-secondary px-2.5 py-1 text-xs" onClick={() => { void openBulkChange('payment_method') }} disabled={selectedSales.length > 25 || bulkFieldSaving || !fieldEditableSales.length}>{translateOr('payment_method', 'Payment method')}</button> : null}
            {canAmendSales ? <button type="button" className="btn-secondary px-2.5 py-1 text-xs" onClick={() => { void openBulkChange('delivery_contact') }} disabled={selectedSales.length > 25 || bulkFieldSaving || !fieldEditableSales.length}>{translateOr('delivery_contact', 'Driver')}</button> : null}
            {canReassignSaleCustomer ? <button type="button" className="btn-secondary px-2.5 py-1 text-xs" onClick={() => { void openBulkChange('customer') }} disabled={selectedSales.length > 25 || bulkFieldSaving || !fieldEditableSales.length}>{translateOr('customer', 'Customer')}</button> : null}
            {(canAmendSales || canReassignSaleCustomer) && selectedCancelledCount > 0 ? <InfoHint text={translateOr('sale_bulk_cancelled_skipped', '{n} cancelled sale(s) left out: a cancelled sale cannot be edited.', 'ការលក់ដែលបានបោះបង់ {n} មិនអាចកែប្រែបានទេ ហើយត្រូវបានទុកចោល។').replace('{n}', String(selectedCancelledCount))} label={translateOr('cancelled_sale', 'Cancelled sale', 'ការលក់ដែលបានបោះបង់')} /> : null}
            <button type="button" className="ml-auto rounded-lg px-2 py-1 text-xs font-medium text-gray-500 hover:bg-white/70 hover:text-gray-700 dark:text-gray-400 dark:hover:bg-slate-700/60 dark:hover:text-gray-200" onClick={() => setSelectedIds(new Set<number>())}>
              {translateOr('clear', 'Clear')}
            </button>
          </div>
        ) : null}

      {salesReadError && !loading ? (
        <div role="alert" className="ui-error mb-3 flex flex-wrap items-center justify-between gap-2">
          <span><Sentences text={salesReadError} /></span>
          <button type="button" onClick={retrySalesReads} className="btn-secondary px-3 py-1 text-xs">
            {t('retry') || 'Retry'}
          </button>
        </div>
      ) : null}


      <SalesListSurface
        openSaleId={detailSale?.id}
        collapsedSalesSections={collapsedSalesSections}
        filtered={filtered}
        filteredIds={filteredIds}
        fmtKHR={fmtKHR}
        // Each section already carries the calendar date. Keep row timestamps
        // to the business-time clock; the clicked detail modal still shows
        // the complete date and time via fmtTime.
        fmtTime={fmtClock24}
        fmtUSD={fmtUSD}
        getSaleBranchLabel={getSaleBranchLabel as SalesListSurfaceProps['getSaleBranchLabel']}
        isSelectionScopeFullySelected={isSelectionScopeFullySelected}
        isSelectionScopePartiallySelected={isSelectionScopePartiallySelected}
        loading={loading}
        revenue={revenue}
        revenueCount={revenueCount}
        creditUsd={creditUsd}
        paidOnlyUsd={paidOnlyUsd}
        isCountedSale={isCountedSale as SalesListSurfaceProps['isCountedSale']}
        salesSections={salesSections as SalesListSurfaceProps['salesSections']}
        selectAllRef={selectAllRef as SalesListSurfaceProps['selectAllRef']}
        selectedIds={selectedIds}
        selectionModeActive={selectionModeActive}
        getSaleLongPressState={getSaleLongPressState}
        setDetailSale={(sale) => openSaleDetail(sale as SaleRecord)}
        setSelectedSale={(sale) => setSelectedSale(sale as SaleRecord)}
        showSalesActionGroups={showSalesActionGroups}
        t={t}
        toggleSalesSection={toggleSalesSection}
        toggleSelected={toggleSelected}
        toggleSelectAll={toggleSelectAll}
        toggleSelectionScope={toggleSelectionScope}
      />

      <div data-sales-bottom-pager="" className="mt-3 flex justify-center">
        <PaginationControls compact rangeAsPageSize compactCentered page={salesPage} pageSize={salesPageSize} totalItems={totalSalesCount} totalItemsKnown={totalSalesCount !== null} pageItems={currentSalesPageItems} label={t('sales') || 'sales'} t={t} onPageChange={setSalesPage} onPageSizeChange={(size) => { setSalesPageSize(size); setSalesPage(1) }} />
      </div>

      {exportDialog ? (
        <Suspense fallback={null}>
          <ExportOptionsDialog
            title={t('export_options_title') || 'Export options'}
            fileBaseName={exportDialog.baseName}
            columns={SALES_IMPORT_COLUMNS.map((key) => ({ key, label: exportColumnLabel(key) }))}
            rows={exportDialog.rows}
            rememberKey="sales"
            t={t}
            notify={notify}
            onClose={() => setExportDialog(null)}
          />
        </Suspense>
      ) : null}
      {wholeExport && canExportSales ? (
        <Suspense fallback={null}>
          <ExportStepsDialog
            title={t('export_options_title') || 'Export options'}
            fileBaseName={wholeExport.baseName}
            sources={[{
              id: 'matching',
              label: translateOr('export_all_matching', 'All matching'),
              detail: [
                wholeExport.filters.status ? String(wholeExport.filters.status).split(',').map((status) => status === RETURN_TO_CONFIRM ? translateOr('returned_to_confirm', 'Returned, to confirm', 'បានប្រគល់ ត្រូវបញ្ជាក់') : getStatusLabel(status, t)).join(', ') : '',
                exportRangeText({ startDate: '', endDate: '', ...wholeExport.range }),
                wholeExport.filters.userId ? String(wholeExport.filters.userId).split(',').map((id) => {
                  const picked = userOptions.find((option) => String(option?.id) === id)
                  return picked?.username || picked?.name || `${t('user') || 'User'} ${id}`
                }).join(', ') : '',
                wholeExport.filters.search ? `"${wholeExport.filters.search}"` : '',
              ].filter(Boolean).join(' · '),
              fileRange: { startDate: '', endDate: '', startTime: '', endTime: '', ...wholeExport.range },
              load: readWholeExport,
            }]}
            columns={SALES_IMPORT_COLUMNS.map((key) => ({ key, label: exportColumnLabel(key) }))}
            rememberKey="sales"
            t={t}
            notify={notify}
            canExport={() => canExportSales}
            onClose={() => setWholeExport(null)}
          />
        </Suspense>
      ) : null}

      {detailSale ? (
        <Suspense fallback={null}>
          <SaleDetailModal
            key={`${statusSecurityScope}:${detailSale.id}`}
            sale={detailSale}
            lineRefreshRequired={lineRefreshGate?.security === statusSecurityScope && lineRefreshGate.saleId === Number(detailSale.id) && !mutationVersionAtLeast(detailSale.updated_at, lineRefreshGate.version)}
            onRefreshLineReview={() => refreshCommittedLineSale(Number(detailSale.id), lineRefreshGate?.saleId === Number(detailSale.id) ? lineRefreshGate.version : '', statusSecurityScope)}
            pendingStatus={!directStatusSaving && activePendingDirectStatus?.entityId === String(detailSale.id)}
            statusRecoveryOwner={isActive && activePendingDirectStatus && pendingStatusProblemRef.current ? { actorId: activePendingDirectStatus.actorId, requestId: activePendingDirectStatus.body.client_request_id, problem: pendingStatusProblemRef.current } : null}
            onRetryStatus={canChangeSaleStatus ? retryPendingDirectStatusRequest : undefined}
            onDiscardStatus={discardPendingDirectStatus}
            settings={settings}
            covered={Boolean(saleCustomerPrompt || saleCustomerProfile || saleCustomerNameForm || statusPrompt || cancelPrompt)}
            onClose={() => setDetailSale(null)}
            // View-only (Part 557): omit the write callbacks so the modal hides
            // its status buttons and membership form entirely.
            onStatusChange={canChangeSaleStatus ? handleStatusChange : undefined}
            onCustomerAction={canChangeSaleCustomer ? (sale) => { void openSaleCustomerEdit(sale as SaleRecord) } : undefined}
            onCustomerDetails={canEditSaleCustomerProfile ? (sale) => setSaleCustomerProfile({ sale: sale as SaleRecord, mode: 'edit' }) : undefined}
            // Same hide-by-omission gate as the other write callbacks: without
            // `sales:add_items` the prop is absent and the whole Add-items
            // section never renders.
            onAddItems={canAddSaleItems ? handleAddSaleItems : undefined}
            // Hide-by-omission, the same gate every other write callback on
            // this modal uses. The HISTORY read is not gated here -- anyone who
            // can open the sale can see how it got that way (the Worker
            // gates it on read access), so it is passed unconditionally.
            onAmend={canAmendSales && saleAmendmentWindowAllows(settings?.sale_amendment_window_minutes, detailSale.created_at, isAdmin) ? handleAmendSale : undefined}
            // A one-sale driver change is authorised like the delivery cost above: sales:amend alone, and closed outside
            // the sale edit window for a non-admin (returned sales stay editable). Hide-by-omission, the Worker refuses the same.
            onDriverChange={canAmendSales && saleAmendmentWindowAllows(settings?.sale_amendment_window_minutes, detailSale.created_at, isAdmin) ? (sale, target) => changeSaleDriver(sale as SaleRecord, target) : undefined}
            onDriverPreview={canAmendSales && saleAmendmentWindowAllows(settings?.sale_amendment_window_minutes, detailSale.created_at, isAdmin) ? (sale, target) => previewSaleDriver(sale as SaleRecord, target) : undefined}
            onLoadAmendments={loadSaleAmendments}
            onOpenRecords={(sale) => {
              setRecordsSale(sale as SaleRecord)
              setDetailSale(null)
            }}
            onConfirmReturn={canConfirmReturn ? (sale) => confirmReturn(Number(sale.id)) : undefined}
            onPrint={(sale) => setSelectedSale(sale as SaleRecord)}
            // Gated exactly like the write callbacks above: without
            // `returns:add` the prop is omitted and the action never renders.
            onReturn={canAddReturn ? (sale) => startReturnForSale(sale as SaleRecord) : undefined}
            t={t}
            fmtUSD={fmtUSD}
            fmtKHR={fmtKHR}
          />
        </Suspense>
      ) : null}

      {saleCustomerPrompt ? (
        <Suspense fallback={null}>
          <SaleCustomerActionModal
            key={`${statusSecurityScope}:${saleCustomerPrompt.sale.id}`}
            saleLabel={String(saleCustomerPrompt.sale.receipt_number || `#${saleCustomerPrompt.sale.id}`)}
            choices={saleCustomerPrompt.choices}
            currentCustomerName={String(saleCustomerPrompt.sale.customer_name || '')}
            resultsQuery={saleCustomerPrompt.resultsQuery}
            loading={saleCustomerPrompt.loading}
            error={saleCustomerPrompt.error}
            saving={saleCustomerSaving || bulkFieldSaving}
            pendingOutcome={!!saleCustomerPendingRequest}
            translate={translateOr}
            onClose={() => {
              if (saleCustomerSaving || bulkFieldSaving) return
              saleCustomerSearchVersionRef.current += 1
              saleCustomerGenerationRef.current += 1
              saleCustomerOpenRef.current = null
              saleCustomerSearchAbortRef.current?.abort()
              setSaleCustomerPrompt(null)
            }}
            onSearch={canReassignSaleCustomer ? (query) => { void loadSaleCustomerChoices(saleCustomerPrompt.sale, query) } : undefined}
            onAssign={(customer) => { void submitSaleCustomerChange(saleCustomerPrompt.sale, customer) }}
            onCreateCustomer={canAddSaleCustomer && canReassignSaleCustomer ? () => setSaleCustomerProfile({ sale: saleCustomerPrompt.sale, mode: 'create' }) : undefined}
            onRetryPending={saleCustomerPendingRequest && canReassignSaleCustomer ? () => {
              const targetId = saleCustomerPendingRequest.action.kind === 'customer' ? saleCustomerPendingRequest.action.target_id : null
              const target = targetId == null ? null : saleCustomerPrompt.choices.find((choice) => choice.id === targetId) || { id: targetId, name: `#${targetId}` }
              void submitSaleCustomerChange(saleCustomerPrompt.sale, target, saleCustomerPendingRequest)
            } : undefined}
            onDiscardPending={saleCustomerPendingRequest ? () => {
              void confirmDiscardRetry().then((confirmed) => { if (confirmed) savePendingBulkFieldRequest(null) })
            } : undefined}
          />
        </Suspense>
      ) : null}
      {saleCustomerProfile ? (
        <Suspense fallback={null}>
          <CustomerSourceModal
            key={`${statusSecurityScope}:${saleCustomerProfile.mode}:${saleCustomerProfile.sale.id}`}
            customerId={saleCustomerProfile.mode === 'edit' ? saleCustomerProfile.sale.customer_id ?? null : null}
            source={{ kind: 'sale', saleId: Number(saleCustomerProfile.sale.id) }}
            t={t}
            notify={notify}
            pushAction={saleCustomerProfile.mode === 'edit' ? actionHistory.pushAction : undefined}
            onSaved={async ({ record }) => {
              const { sale, mode } = saleCustomerProfile
              if (mode === 'create') {
                await submitSaleCustomerChange(sale, { id: Number(record.id), name: String(record.name || '') })
                return
              }
              setDetailSale(null)
              await refreshSaleCustomerViews()
            }}
            onClose={() => setSaleCustomerProfile(null)}
          />
        </Suspense>
      ) : null}
      {saleCustomerNameForm ? (
        <Suspense fallback={null}>
          <SaleCustomerNameModal
            key={`${statusSecurityScope}:${saleCustomerNameForm.sale.id}`}
            currentName={saleCustomerNameForm.name}
            currentPhone={saleCustomerNameForm.phone}
            pendingName={pendingBulkFieldRequest?.action.kind === 'customer_name' ? pendingBulkFieldRequest.action.name : undefined}
            saving={saleCustomerSaving || bulkFieldSaving}
            pendingOutcome={pendingBulkFieldRequest?.action.kind === 'customer_name'}
            translate={translateOr}
            onSave={({ name }) => submitSaleCustomerChange(saleCustomerNameForm.sale, null, undefined, name)}
            onRetryPending={pendingBulkFieldRequest?.action.kind === 'customer_name' ? () => { void submitSaleCustomerChange(saleCustomerNameForm.sale, null, pendingBulkFieldRequest) } : undefined}
            onDiscardPending={pendingBulkFieldRequest?.action.kind === 'customer_name' ? () => {
              void confirmDiscardRetry().then((confirmed) => { if (confirmed) savePendingBulkFieldRequest(null) })
            } : undefined}
            onClose={() => {
              if (saleCustomerSaving || bulkFieldSaving) return
              saleCustomerGenerationRef.current += 1
              saleCustomerOpenRef.current = null
              setSaleCustomerNameForm(null)
            }}
          />
        </Suspense>
      ) : null}

      {recordsSale ? (
        <Suspense fallback={null}>
          <SaleRecordsFloat
              sale={recordsSale}
              canViewCosts={canViewAcquisitionCosts(user)}
              onClose={() => {
                const sale = recordsSale
                setRecordsSale(null)
                openSaleDetail(sale)
              }}
            t={t}
            fmtUSD={fmtUSD}
            fmtKHR={fmtKHR}
          />
        </Suspense>
      ) : null}

      {returnForSale ? (
        <Suspense fallback={null}>
          <NewReturnModal
            initialReceiptQuery={returnForSale.receipt_number || String(returnForSale.id || '')}
            onClose={() => setReturnForSale(null)}
            onSuccess={async () => {
              // NewReturnModal already raises its own success notice (it is
              // the one that knows whether a replacement sale was created),
              // so this only has to refresh what the return changed.
              setReturnForSale(null)
              await loadSales(true)
              void loadSalesStats()
              emitOwnSalesSync('returns')
              emitOwnSalesSync('sales')
              emitOwnSalesSync('inventory')
            }}
            fmtUSD={fmtUSD}
            notify={notify as (message: string, kind?: string) => void}
          />
        </Suspense>
      ) : null}

      {statusPrompt ? (
        <Suspense fallback={null}>
          <SaleStatusConfirmModal
            label={statusPrompt.label}
            fromLabel={statusPrompt.fromLabel}
            toLabel={getStatusLabel(statusPrompt.mode === 'single' ? statusPrompt.newStatus : statusPrompt.nextStatus, t)}
            mixed={statusPrompt.mode === 'bulk' ? statusPrompt.mixed : false}
            movesStock={statusPrompt.movesStock}
            alreadySkipped={statusPrompt.alreadySkipped}
            saving={statusConfirmSaving}
            onClose={() => {
              if (statusConfirmSaving) return
              const prompt = statusPrompt
              if (prompt.mode === 'single' && pendingStatusResultRef.current === prompt.pendingResult) {
                pendingStatusResultRef.current = null
                prompt.pendingResult.settle(false)
              }
              setStatusPrompt((current) => current === prompt ? null : current)
            }}
            onConfirm={async () => {
              if (!statusPrompt || statusConfirmSaving) return
              setStatusConfirmSaving(true)
              try {
                if (statusPrompt.mode === 'single') {
                  const prompt = statusPrompt
                  const result = await handleStatusChange(prompt.saleId, prompt.newStatus, prompt.notes, prompt.recordHistory, null, true)
                  if (pendingStatusResultRef.current === prompt.pendingResult) {
                    pendingStatusResultRef.current = null
                    prompt.pendingResult.settle(result)
                  }
                  setStatusPrompt((current) => current === prompt ? null : current)
                } else {
                  await handleScopedBulkStatusUpdate(statusPrompt.nextStatus, null, true, false, statusPrompt.sales, statusPrompt.sourceStatus, statusPrompt.requestSales)
                  setStatusPrompt(null)
                }
              } finally {
                setStatusConfirmSaving(false)
              }
            }}
            t={t}
          />
        </Suspense>
      ) : null}
      {(canBulkSales || (canAmendSales && pendingBulkFieldRequest?.action.kind === 'delivery_contact' && pendingBulkFieldRequest.items.length === 1)) && pendingBulkFieldRequest ? (
        <div role="status" className="mb-2 flex flex-wrap items-center gap-2 rounded-xl border p-3 text-sm">
          <span><Sentences text={translateOr('sale_bulk_pending', 'A previous request has an unknown outcome. Retry the original request or discard it before starting another.')} /></span>
          <button type="button" className="btn-secondary" disabled={bulkFieldSaving} onClick={() => {
            const kind = pendingBulkFieldRequest.action.kind
            if (kind === 'customer_name') {
              const sale = salesRef.current.find((row) => Number(row.id) === Number(pendingBulkFieldRequest.items[0]?.id))
              if (sale) openSaleCustomerEdit(sale)
              else notify(translateOr('sale_customer_retry_find', 'Find and open the original sale to review this pending customer-name change.'), 'error')
            } else void submitBulkFieldChange(kind, { key: '', label: '' }, { key: '', label: '' }, [], [], pendingBulkFieldRequest)
          }}>{translateOr('sale_bulk_retry', 'Retry original request')}</button>
          <button type="button" className="btn-secondary" disabled={bulkFieldSaving} onClick={() => { void confirmDiscardRetry().then((confirmed) => { if (confirmed) savePendingBulkFieldRequest(null) }) }}>{translateOr('sale_bulk_discard', 'Discard retry')}</button>
        </div>
      ) : null}

      {canBulkSales && bulkChangePrompt ? (
        <BulkSaleChangeModal
          field={bulkChangePrompt.field}
          rows={bulkChangePrompt.rows}
          sourceChoices={bulkChangePrompt.sourceChoices}
          targetChoices={bulkChangePrompt.targetChoices}
          cancelledCount={bulkChangePrompt.cancelledCount}
          saving={bulkFieldSaving || !!bulkStatusSaving}
          translate={translateOr}
          onSearchTargets={bulkChangePrompt.field === 'customer' || bulkChangePrompt.field === 'delivery_contact' ? searchBulkLinkedTargets : undefined}
          onClose={() => { if (!bulkFieldSaving && !bulkStatusSaving) setBulkChangePrompt(null) }}
          onConfirm={(source, target, matched, blocked) => {
            const matchedIds = new Set(matched.map((row) => row.id))
            const matchedSales = bulkChangePrompt.sales.filter((sale) => matchedIds.has(Number(sale.id)))
            if (bulkChangePrompt.field === 'status') {
              // A blocked sale is not sent at all: it would match the source and refuse the group.
              const blockedIds = new Set(blocked.map((row) => row.id))
              setBulkChangePrompt(null)
              void handleScopedBulkStatusUpdate(String(target.value || ''), null, false, false, matchedSales, String(source.value || 'completed'), bulkChangePrompt.sales.filter((sale) => !blockedIds.has(Number(sale.id))))
              return
            }
            void submitBulkFieldChange(bulkChangePrompt.field, source, target, matched, bulkChangePrompt.sales)
          }}
        />
      ) : null}

      {cancelPrompt ? (
        <Suspense fallback={null}>
          {cancelPrompt.mode === 'single' ? (
            <CancelSaleModal
              label={cancelPrompt.label}
              stockSkipped={cancelPrompt.stockSkipped}
              saving={cancelSaving}
              onClose={() => { if (!cancelSaving) setCancelPrompt(null) }}
              onConfirm={async (payload) => {
                if (cancelSaving) return
                setCancelSaving(true)
                try { await handleStatusChange(cancelPrompt.saleId, 'cancelled', cancelPrompt.notes, cancelPrompt.recordHistory, payload); setCancelPrompt(null) } finally { setCancelSaving(false) }
              }}
              t={t}
            />
          ) : (
            <BulkSaleCancelModal
              sales={cancelPrompt.sales.map((sale) => ({ id: Number(sale.id), receipt: String(sale.receipt_number || `#${sale.id}`), stockSkipped: Number(sale.stock_skipped || 0) === 1 }))}
              saving={cancelSaving}
              onClose={() => { if (!cancelSaving) setCancelPrompt(null) }}
              onConfirm={async (drafts) => {
                if (cancelSaving) return
                setCancelSaving(true)
                try { await handleScopedBulkStatusUpdate('cancelled', { per_sale_cancellations: drafts }, true, false, cancelPrompt.sales, cancelPrompt.sourceStatus, cancelPrompt.requestSales); setCancelPrompt(null) } finally { setCancelSaving(false) }
              }}
              translate={translateOr}
            />
          )}
        </Suspense>
      ) : null}

      {showExport && canExportSales ? (
        <Suspense fallback={null}>
          <ExportModal onClose={() => setShowExport(false)} t={t} fmtUSD={fmtUSD} />
        </Suspense>
      ) : null}

      {showImport && canImportSales ? (
        <Suspense fallback={null}>
          <SalesImportModal
            onClose={() => setShowImport(false)}
            onDone={() => {
              setShowImport(false)
              loadSales()
            }}
          />
        </Suspense>
      ) : null}
      {confirmDialog}
    </div>
  )
}
