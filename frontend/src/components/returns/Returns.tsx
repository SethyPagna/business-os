import Sentences from '../shared/Sentences.tsx'
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ComponentProps, ReactNode } from 'react'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { loadErrorClass } from '../../api/readBudgetShed.ts'
import { canViewAcquisitionCosts, canEditAcquisitionCosts } from '../../utils/acquisitionCostAccess.ts'
import { formatSupplierCostTotal } from '../../utils/costDisplay.ts'
import { customerDisplayName } from '../../utils/customerIdentity.ts'
import { toggleMultiValue, isMultiActive, matchesMulti, parseMultiValues } from '../../utils/multiSelect'
import { captureActorReadScope, assertActorReadScope } from '../../api/actorReadScope.ts'
import { returnsStatementRangeOrDefault, type ReturnsStatementRange } from '../../utils/returnsExportWindow.ts'
import { exportRangeText, type ExportRequest } from '../../utils/exportSteps.ts'
import type { ExportSource } from '../shared/ExportStepsDialog.tsx'
import { todayStr } from '../../utils/dateHelpers.ts'
import { useDebouncedValue } from '../../utils/useDebouncedValue.ts'
import { buildProductSearchTerms } from '../../utils/searchTerms.ts'
import { matchesSearchTermGroups } from '../../utils/searchMatch.ts'
import SearchInput from '../shared/SearchInput'
import ScanSearchButton from '../shared/ScanSearchButton'
import { useScannerWedge, type ScanOrigin } from '../shared/useScannerWedge.ts'
import Modal from '../shared/Modal.tsx'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import Undo2 from 'lucide-react/dist/esm/icons/undo-2.js'
import Plus from 'lucide-react/dist/esm/icons/plus.js'
import Tags from 'lucide-react/dist/esm/icons/tags.js'
import History from 'lucide-react/dist/esm/icons/history.js'
import RotateCcw from 'lucide-react/dist/esm/icons/rotate-ccw.js'
import { isBrokenLocalizedString as isBrokenLocalizedStringHook, useApp as useAppHook, useSync as useSyncHook } from '../../AppContext.tsx'
import { fmtClock24, fmtTime, parseServerTimestampMs } from '../../utils/formatters'
import Download from 'lucide-react/dist/esm/icons/download.js'
import FilterMenu from '../shared/FilterMenu'
import { loadSortSpec, saveSortSpec, sortRecords, type SortField, type SortSpec } from '../../utils/listSort'
import ActionHistoryBar from '../shared/ActionHistoryBar'
import PaginationControls, { paginateItems, TopPager } from '../shared/PaginationControls'
import { useIsPageActive } from '../shared/pageActivity'
import { useActionHistory } from '../../utils/actionHistory.ts'
import { cloneHistorySnapshot } from '../../utils/historyHelpers.ts'
import { UNDO_HIDDEN_VALUE_FALLBACK, undoNeedsHiddenValue } from '../../utils/hiddenValueUndo.ts'
import { toggleIdSet } from '../../utils/groupedRecords.ts'
import { groupByBusinessDay } from '../../utils/businessDayGroups.ts'
import { createLongPressState, type LongPressState } from '../../utils/longPress.ts'
import {
  beginTrackedRequest,
  invalidateTrackedRequest,
  isTrackedRequestCurrent,
  withLoaderTimeout,
} from '../../utils/loaders.ts'
import { beginSingleAction, finishSingleAction } from '../../utils/actionGuards.ts'
import { pruneSelectionToVisibleIds } from '../../utils/rowSelection.ts'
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
import {
  RESTORE_WORK_EVENT,
  canRestoreMinimizedWork,
  consumePendingRestore,
  markRestoreHandled,
  minimizeWork,
  removeMinimizedWork,
  reparkDeniedRestore,
  type MinimizedWorkEntry,
} from '../../utils/minimizedWork.ts'
import {
  createLatestReturnDetailRestoreRunner,
  getReturn as fetchReturnDetail,
  getReturns as fetchReturns,
  getReturnRecords as fetchReturnRecords,
  getReturnsReport,
  returnRangeParams,
} from '../../api/returnsReadTransport.ts'
import StatsStrip, { type StatCardDef } from '../shared/StatsStrip.tsx'
import ShiftHistoryModal from '../shifts/ShiftHistoryModal.tsx'
import { useTodayRange } from '../shared/useTodayRange.ts'
import { toolbarIconButtonClassName } from '../shared/toolbarButtonStyles.ts'
import SectionExportAction from '../shared/SectionExportAction.tsx'
import ToolbarPagerRow from '../shared/ToolbarPagerRow.tsx'
import ReturnsListSurface from './ReturnsListSurface'
import { useLegacyReturnConvert } from './ReturnLegacyConvert.tsx'
import { canConvertLegacyReturns, isLegacyReturnOnExactSale } from './helpers/returnLegacyConvert.ts'
import RefreshCcw from 'lucide-react/dist/esm/icons/refresh-ccw.js'
import { RETURN_BULK_LIMIT, type ReturnBulkPayload, type ReturnBulkResult } from './helpers/returnBulkAction.ts'
import { parseOutstanding, takeBackReplacement, takeBackRequestId, validateTakeBack, type ReplacementLine, type ReplacementOutstanding, type TakeBackDeps } from './helpers/returnReplacementCancel.ts'
import { businessDateTimeId } from '../../utils/timestampId.ts'
import { returnRefusalText } from './helpers/returnRefusalError.ts'
import { refundMethodNames, refundPartsText, refundsAsked, storedRefundParts, type RefundPart } from './helpers/refundPartsText.ts'
import { RETURN_STATE_NAMES, SETTLEMENT_NAMES, codeName, returnTypeName } from './returnNames.ts'
import type { PreparedReturnUpdateRequest } from '../../api/returnsTransport.ts'
import { RETURN_RECORDS_ADAPTER } from '../../utils/entityRecords.ts'
const ReturnDetailModal = lazyRetry(() => import('./ReturnDetailModal'), 'returns-detail-modal')
const EditReturnModal = lazyRetry(() => import('./EditReturnModal'), 'returns-edit-modal')
const NewReturnModal = lazyRetry(() => import('./NewReturnModal'), 'returns-new-modal')
const NewSupplierReturnModal = lazyRetry(() => import('./NewSupplierReturnModal'), 'returns-new-supplier-modal')
const ReturnReasonManagerModal = lazyRetry(() => import('./ReturnReasonManagerModal'), 'returns-reason-manager-modal')
const ReturnsBulkActionModal = lazyRetry(() => import('./ReturnsBulkActionModal'), 'returns-bulk-action-modal')
const ExportStepsDialog = lazyRetry(() => import('../shared/ExportStepsDialog.tsx'), 'returns-export-steps')
const RecordsFloat = lazyRetry(() => import('../shared/RecordsFloat'), 'returns-records-float')

type ActionHistoryBarHistory = ComponentProps<typeof ActionHistoryBar>['history']
type ReturnsListSurfaceProps = ComponentProps<typeof ReturnsListSurface>
type ReturnsWriteTransportModule = typeof import('../../api/returnsTransport.ts')

const CUSTOMER_SCOPE = 'customer'
const SUPPLIER_SCOPE = 'supplier'
const RETURNS_LOAD_TIMEOUT_MS = 20000
const RETURNS_DETAIL_TIMEOUT_MS = 10000
const RETURNS_SNAPSHOT_TIMEOUT_MS = 10000
const RETURNS_HISTORY_RESTORE_TIMEOUT_MS = 15000
// The most GET /api/returns gives, and it never says that there are more: exactly this many means the list may be cut.
const RETURNS_LIST_LIMIT = 1000

let returnsWriteTransportPromise: Promise<ReturnsWriteTransportModule> | null = null

function loadReturnsWriteTransport(): Promise<ReturnsWriteTransportModule> {
  if (!returnsWriteTransportPromise) returnsWriteTransportPromise = import('../../api/returnsTransport.ts')
  return returnsWriteTransportPromise
}

function returnDetailWorkKey(id: number | string): string {
  return `return-detail-${id}`
}

type ReturnScope = typeof CUSTOMER_SCOPE | typeof SUPPLIER_SCOPE
type ReturnGroupMode = 'time' | 'time+action'
type SortDirection = 'asc' | 'desc'

type TranslateFn = (key: string, fallbackEn?: string, fallbackKm?: string) => string

interface ReturnItem {
  sale_item_id?: number | string | null
  product_id?: number | string | null
  product_name?: string | null
  quantity?: number | string | null
  applied_price_usd?: number | string | null
  applied_price_khr?: number | string | null
  cost_price_usd?: number | string | null
  cost_price_khr?: number | string | null
  return_to_stock?: boolean | null
  branch_id?: number | string | null
}

interface ReturnRow extends Record<string, unknown> {
  id: number | string
  return_number?: string | null
  return_scope?: string | null
  supplier_settlement?: string | null
  return_type?: string | null
  created_at?: string | null
  updated_at?: string | null
  receipt_number?: string | null
  cashier_name?: string | null
  customer_name?: string | null
  customer_is_anonymous?: number | boolean
  supplier_name?: string | null
  reason?: string | null
  notes?: string | null
  total_refund_usd?: number | string | null
  total_refund_khr?: number | string | null
  /** How it was paid back (JSON); null on a return recorded before that was asked. */
  refund_payments?: string | null
  owed_reduction_usd?: number | string | null
  // The one-step exchange (6.0.958): the replacement sale this return opened, and what it came to.
  replacement_sale_id?: number | string | null
  replacement_receipt_number?: string | null
  replacement_total_usd?: number | string | null
  supplier_compensation_usd?: number | string | null
  supplier_loss_usd?: number | string | null
  supplier_compensation_khr?: number | string | null
  supplier_loss_khr?: number | string | null
  status?: string | null
  /** 1 when the sale it belongs to was cancelled: listed, but in no total. */
  sale_cancelled?: number | boolean | null
  branch_id?: number | string | null
  items?: ReturnItem[] | null
}

// The page's sort vocabulary (utils/listSort.ts) -- labels attached
// in-component. 'date' keeps the time-section pipeline; other fields flat.
const RETURN_SORT_FIELD_DEFS = [
  { id: 'date', kind: 'date' as const, get: (ret: ReturnRow) => ret?.created_at },
  { id: 'refund', kind: 'number' as const, get: (ret: ReturnRow) => ret?.total_refund_usd },
  { id: 'customer', kind: 'text' as const, get: (ret: ReturnRow) => ret?.customer_name || ret?.supplier_name },
  { id: 'processed_by', kind: 'text' as const, get: (ret: ReturnRow) => ret?.cashier_name },
  { id: 'type', kind: 'text' as const, get: (ret: ReturnRow) => ret?.return_type },
]

interface ReturnHistoryPayload extends Record<string, unknown> {
  reason: string
  return_type: string
  notes: string
  total_refund_usd: number | string
  total_refund_khr: number | string
  branch_id: number | string | null
  items: Array<{
    sale_item_id: number | string | null
    product_id: number | string | null
    product_name: string | null
    quantity: number | string
    applied_price_usd: number | string
    applied_price_khr: number | string
    return_to_stock: boolean
    branch_id: number | string | null
  }>
  refund_payments?: RefundPart[]
}

async function prepareReturnRequest(id: number | string, payload: ReturnHistoryPayload): Promise<PreparedReturnUpdateRequest> {
  const { prepareReturnUpdateRequest } = await loadReturnsWriteTransport()
  return prepareReturnUpdateRequest(id, payload)
}

async function updateReturnRequest(id: number | string, payload: PreparedReturnUpdateRequest): Promise<unknown> {
  const { submitReturnUpdateRequest } = await loadReturnsWriteTransport()
  return submitReturnUpdateRequest(id, payload)
}

interface ReturnMutation {
  kind?: string
  result?: ReturnRow | null
  previousSnapshot?: ReturnRow | null
  snapshot?: ReturnRow | null
  id?: number | string | null
}

interface ReturnGroup {
  id: string
  actionKey?: string
  label: string
  ids: number[]
  items: ReturnRow[]
  synthetic?: boolean
}

interface ReturnSection {
  id: string
  label: string
  ids: number[]
  items: ReturnRow[]
  groups: ReturnGroup[]
}

interface AppContextValue {
  // Per-action gate (utils/permissionActions.ts) -- the same table the
  // admin permission editor renders, so a control's visibility here always
  // matches what an admin was shown when granting the tier.
  can: (permissionKey: string, actionKey: string) => boolean
  t: (key: string) => string
  fmtUSD: (value: number | string | null | undefined) => string
  fmtKHR: (value: number | string | null | undefined) => string
  notify: (message: string, type?: string) => void
  settings?: { pos_payment_methods?: unknown; pos_payment_method_kinds?: unknown } | null
  user?: {
    id?: unknown
    name?: unknown
    username?: unknown
    role_code?: unknown
    permissions?: unknown
  } | null
}

interface SyncContextValue {
  syncChannel?: {
    channel?: string
    ts?: number | string
  } | null
}

const useApp = useAppHook as () => AppContextValue
const useSync = useSyncHook as () => SyncContextValue
const isBrokenLocalizedString = isBrokenLocalizedStringHook as (value: unknown) => boolean

function normalizeScope(value: unknown): ReturnScope {
  return value === SUPPLIER_SCOPE ? SUPPLIER_SCOPE : CUSTOMER_SCOPE
}

// A return can stand in an Undo/Redo body only with its lines. List rows have
// none (GET /api/returns hydrates items only on request), and neither does a
// bare {id, updated_at} write result; a body built from either sends
// `items: []`, which would empty the return. The Worker refuses that body
// (return_edit_empty); this keeps the client from building it.
function hasLoadedReturnLines(ret: ReturnRow | null | undefined): ret is ReturnRow & { items: ReturnItem[] } {
  return Array.isArray(ret?.items) && ret.items.length > 0
}

function getReturnTypeKey(ret?: ReturnRow | null): string {
  const scope = normalizeScope(ret?.return_scope)
  if (scope === SUPPLIER_SCOPE) return String(ret?.supplier_settlement || 'refund').trim().toLowerCase() || 'refund'
  return String(ret?.return_type || 'manual').trim().toLowerCase() || 'manual'
}

function normalizeFiniteIdsFrom<T>(items: T[] = [], getValue: (value: T) => unknown = (value: T) => value): number[] {
  return items.reduce<number[]>((normalized, item) => {
    const id = Number(getValue(item))
    if (Number.isFinite(id)) normalized.push(id)
    return normalized
  }, [])
}

function normalizeFiniteIds(ids: unknown[] = []): number[] {
  return normalizeFiniteIdsFrom(ids)
}

function countSelectedIds(ids: number[] = [], selectedIds: Set<number> = new Set()): number {
  let count = 0
  for (const id of ids) {
    if (selectedIds.has(id)) count += 1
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

// H1+X5 (Part 402): the dialog's column list derives from this builder's own
// keys, so chooser and file can never disagree.
export const RETURN_EXPORT_KEYS = [
  'Return_Number', 'Scope', 'Date', 'Receipt', 'Customer', 'Supplier', 'Reason',
  'Type', 'Settlement', 'Refund_USD', 'Debt_Lowered_USD', 'Paid_Back_With', 'Replacement_Receipt', 'Replacement_USD', 'Compensation_USD', 'Compensation_KHR', 'Business_Loss_USD', 'Business_Loss_KHR', 'Status',
] as const

// The name of each column, for the Columns step and the file: the pack's words, with the currency after an amount.
const RETURN_EXPORT_NAMES: Record<(typeof RETURN_EXPORT_KEYS)[number], [string, string, string?]> = {
  Return_Number: ['return_number', 'Return #'],
  Scope: ['scope', 'Scope'],
  Date: ['date', 'Date'],
  Receipt: ['receipt', 'Receipt'],
  Customer: ['customer', 'Customer'],
  Supplier: ['supplier', 'Supplier'],
  Reason: ['reason', 'Reason'],
  Type: ['type', 'Type'],
  Settlement: ['settlement_method', 'Settlement Method'],
  Refund_USD: ['refund', 'Refund', 'USD'],
  Debt_Lowered_USD: ['debt_lowered', 'Debt lowered', 'USD'],
  Paid_Back_With: ['refund_paid_with', 'Paid back with'],
  Replacement_Receipt: ['replacement_sale_receipt', 'Replacement Sale Receipt'],
  Replacement_USD: ['replacement_sale_total', 'New sale total', 'USD'],
  Compensation_USD: ['supplier_compensation', 'Supplier Compensation', 'USD'],
  Compensation_KHR: ['supplier_compensation', 'Supplier Compensation', 'KHR'],
  Business_Loss_USD: ['business_loss', 'Business Loss', 'USD'],
  Business_Loss_KHR: ['business_loss', 'Business Loss', 'KHR'],
  Status: ['status', 'Status'],
}

function returnColumnLabel(key: (typeof RETURN_EXPORT_KEYS)[number], tr: TranslateFn): string {
  const [name, fallback, currency] = RETURN_EXPORT_NAMES[key]
  return currency ? `${tr(name, fallback)} (${currency})` : tr(name, fallback)
}

function exportReturnRows(rows: ReturnRow[] = [], tr: TranslateFn, canViewCosts: boolean, fmtUSD: (value: number) => string, fmtKHR: (value: number) => string): Array<Record<string, unknown>> {
  return rows.map((ret) => ({
    Return_Number: ret.return_number || '',
    Scope: normalizeScope(ret.return_scope) === SUPPLIER_SCOPE ? tr('supplier', 'Supplier') : tr('customer', 'Customer'),
    Date: ret.created_at ? fmtTime(ret.created_at) : '',
    Receipt: ret.receipt_number || '',
    Customer: normalizeScope(ret.return_scope) === SUPPLIER_SCOPE ? '' : customerDisplayName(ret, tr('walk_in', 'General')),
    Supplier: ret.supplier_name || '',
    Reason: ret.reason || '',
    Type: returnTypeName(ret, tr),
    Settlement: codeName(SETTLEMENT_NAMES, ret.supplier_settlement || '', tr),
    Refund_USD: ret.total_refund_usd || 0,
    // Both stay empty for a return recorded before the methods were asked.
    Debt_Lowered_USD: storedRefundParts(ret.refund_payments) ? ret.owed_reduction_usd || 0 : '',
    Paid_Back_With: refundPartsText(storedRefundParts(ret.refund_payments), fmtUSD, fmtKHR),
    Replacement_Receipt: ret.replacement_receipt_number || '',
    Replacement_USD: ret.replacement_total_usd ?? '',
    ...(canViewCosts ? { Compensation_USD: ret.supplier_compensation_usd ?? '', Business_Loss_USD: ret.supplier_loss_usd ?? '', Compensation_KHR: ret.supplier_compensation_khr ?? '', Business_Loss_KHR: ret.supplier_loss_khr ?? '' } : {}),
    Status: `${codeName(RETURN_STATE_NAMES, ret.status || 'completed', tr)}${Number(ret.sale_cancelled) ? ` · ${tr('record_kind_cancelled', 'Sale cancelled')}` : ''}`,
  }))
}

function getInitialReturnPageSize(): number {
  return 50
}

function sortReturnRowsByTime(items: ReturnRow[], direction: SortDirection): ReturnRow[] {
  const multiplier = direction === 'asc' ? 1 : -1
  return [...items].sort((left, right) => {
    const leftParsed = parseServerTimestampMs(left.created_at)
    const rightParsed = parseServerTimestampMs(right.created_at)
    const leftTime = Number.isFinite(leftParsed) ? leftParsed : 0
    const rightTime = Number.isFinite(rightParsed) ? rightParsed : 0
    const timeDelta = (leftTime - rightTime) * multiplier
    if (timeDelta !== 0) return timeDelta
    return (Number(left.id) - Number(right.id)) * multiplier
  })
}

// The "Add Return" button's icon: a return arrow (Undo2) with a small "+"
// built onto its empty top-right corner (user, Aug 31: "an add icon built on
// the icon ... similar to Add product's add icon product icon" — the Products
// page's PackagePlus). lucide has no ready-made return-plus glyph, so it is
// composed from the return arrow plus an overlaid Plus, both line-drawn in the
// same white stroke as the button's text. Undo2's arrowhead sits on the left
// and its loop curves down the bottom-right, leaving the top-right corner
// empty — so the "+" lands in clear space rather than muddying the arrow.
function ReturnPlusIcon({ className = '' }: { className?: string }) {
  return (
    <span className={`relative inline-flex shrink-0 items-center justify-center ${className}`}>
      <Undo2 className="h-full w-full" />
      <Plus className="absolute -right-1 -top-1 h-2.5 w-2.5" strokeWidth={3.5} />
    </span>
  )
}

export default function Returns({ embedded = false }: { embedded?: boolean }) {
  const { can, t, fmtUSD, fmtKHR, notify, user, settings } = useApp()
  const canPriceSupplierReturn = canViewAcquisitionCosts(user) && canEditAcquisitionCosts(user)
  const canViewCosts = canViewAcquisitionCosts(user)
  // Editing a return reverses and re-applies batch restocking against live
  // stock, so routes/returns.ts blocks it outright for the Review Required
  // tier (PATCH /:id) rather than queueing it -- see utils/permissionActions.ts.
  // Without this check the Edit button rendered for a review-tier user and
  // returned 403 on click. Creating a return is deliberately NOT gated here:
  // that tier is allowed to create directly, and the route has no extra check.
  const canEditReturn = can('returns', 'edit')
  const canViewReturns = can('returns', 'view')
  const canBulkReturns = can('returns', 'bulk')
  const canAddReturn = can('returns', 'add')
  const canExportReturns = can('returns', 'export')
  const isKhmer = /[\u1780-\u17FF]/.test(t('cancel') || '')
  const cleanFallback = useCallback((fallbackEn: string, fallbackKm?: string): string => {
    const candidate = fallbackKm || fallbackEn
    return isBrokenLocalizedString(String(candidate || '')) ? fallbackEn : candidate
  }, [])
  const tr = useCallback<TranslateFn>((key, fallbackEn = key, fallbackKm = fallbackEn) => {
    const value = t(key)
    if (value && value !== key) return value
    return isKhmer ? cleanFallback(fallbackEn, fallbackKm) : fallbackEn
  }, [cleanFallback, isKhmer, t])
  const supplierMoney = useCallback((value: unknown, currency: 'usd' | 'khr', unknown = 0): string => formatSupplierCostTotal(value, currency, unknown, t), [t])
  const { askToConfirm, confirmDialog } = useConfirmDialog(t)
  const confirmDiscardRetry = (message: string) => askToConfirm({
    title: tr('discard_retry', 'Discard retry', 'បោះបង់ការសាកល្បង'),
    message,
    confirmLabel: tr('discard_retry', 'Discard retry', 'បោះបង់ការសាកល្បង'),
    danger: true,
  })
  const { syncChannel } = useSync()
  // E2: Returns renders as a SECTION of the Sales hub now -- activity is
  // 'am I on the sales page', same re-key AuditLog/Users/Backup got in E3/E4.
  const isActive = useIsPageActive('sales')
  const [scope, setScope] = useState<ReturnScope>(CUSTOMER_SCOPE)
  const [rows, setRows] = useState<ReturnRow[]>([])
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
  // ONE date scope for the whole page (user, Aug 31: "drive list + stats
  // together"): the Start→End range row above the search bar drives BOTH the
  // stats strip AND the returns list — no separate year/month period control.
  // Starts all-time. Quick choices (Today / 7 days / week / month / year)
  // live inside the shared date/time picker so there is one range control.
  const [stripRange, setStripRange] = useTodayRange()
  const [typeFilter, setTypeFilter] = useState('all')
  // The search the loaded rows were fetched with. The server's search also matches SKU, barcode and brand, which the loaded rows do not carry, so once rows for the current search
  // have arrived the page must not re-filter them locally -- it would drop rows the server (and the statement export) return. The local filter is only the interim preview.
  const [loadedSearch, setLoadedSearch] = useState('')
  // What the rows on screen were asked with; an export never takes rows of another request for these filters.
  const [loadedQuery, setLoadedQuery] = useState('')
  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set())
  // 11.1/11.2 (B6): same selection model as Products/Inventory/Sales --
  // checkboxes only exist while something is selected; long-press a
  // row/card to enter select mode; the desktop column-header checkbox is
  // select-all. Ends automatically once the last item is deselected.
  const selectionModeActive = canBulkReturns && selectedIds.size > 0
  const returnLongPressStateByRowIdRef = useRef<Map<number, LongPressState>>(new Map())
  const getReturnLongPressState = useCallback((rowId: number): LongPressState => {
    const existing = returnLongPressStateByRowIdRef.current.get(rowId)
    if (existing) return existing
    const created = createLongPressState()
    returnLongPressStateByRowIdRef.current.set(rowId, created)
    return created
  }, [])
  const [detailRet, setDetailRet] = useState<ReturnRow | null>(null)
  // The return whose RECORDS float is open. Separate from detailRet so the
  // detail stays on screen underneath, exactly like the sale's.
  const [recordsRet, setRecordsRet] = useState<ReturnRow | null>(null)
  const [showCustomerForm, setShowCustomerForm] = useState(false)
  const [showSupplierForm, setShowSupplierForm] = useState(false)
  const [showReasonManager, setShowReasonManager] = useState(false)
  const [bulkActionSnapshot, setBulkActionSnapshot] = useState<{ rows: ReturnRow[]; scope: ReturnScope } | null>(null)
  const [editRet, setEditRet] = useState<ReturnRow | null>(null)
  // The return whose edit form could not be opened because its lines did not
  // load. Retry reloads it; the form is never opened from the list row.
  const [editLoadFailure, setEditLoadFailure] = useState<ReturnRow | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [returnGroupMode, setReturnGroupMode] = useState<ReturnGroupMode>('time')
  // Unified sort (listSort.ts + SortChip): see Sales.tsx's mirror of this.
  const [returnSortSpec, setReturnSortSpec] = useState<SortSpec>(() => loadSortSpec(
    'returns:sort',
    { field: 'date', direction: 'desc' },
    RETURN_SORT_FIELD_DEFS as unknown as ReadonlyArray<SortField<unknown>>,
  ))
  useEffect(() => { saveSortSpec('returns:sort', returnSortSpec) }, [returnSortSpec])
  const returnSortDirection: SortDirection = returnSortSpec.field === 'date' ? returnSortSpec.direction : 'desc'
  const [returnPage, setReturnPage] = useState(1)
  const [returnPageSize, setReturnPageSize] = useState(() => getInitialReturnPageSize())
  const [collapsedReturnSections, setCollapsedReturnSections] = useState<Set<string>>(() => new Set())
  const [isReturnsFilterMenuOpen, setIsReturnsFilterMenuOpen] = useState(false)
  const [historyReady, setHistoryReady] = useState(false)
  const loadedOnceRef = useRef(false)
  const returnsRequestRef = useRef(0)
  const editRequestRef = useRef(0)
  const detailRequestRef = useRef(0)
  const returnDetailRestoreRunnerRef = useRef<ReturnType<typeof createLatestReturnDetailRestoreRunner> | null>(null)
  if (!returnDetailRestoreRunnerRef.current) {
    returnDetailRestoreRunnerRef.current = createLatestReturnDetailRestoreRunner()
  }
  const canRef = useRef(can)
  canRef.current = can
  const canViewReturnsRef = useRef(canViewReturns)
  canViewReturnsRef.current = canViewReturns
  const historyRestoreInFlightRef = useRef(false)
  const [historyRestoreSaving, setHistoryRestoreSaving] = useState(false)
  const bulkActionInFlightRef = useRef(false)
  const bulkRetryMemory = useRef<{ key: string; request: ReturnBulkPayload | null } | null>(null)
  const [bulkActionSaving, setBulkActionSaving] = useState(false)
  const loadPromiseRef = useRef<Promise<void> | null>(null)
  const loadWatchdogRef = useRef<number | null>(null)
  const selectAllRef = useRef<HTMLInputElement | null>(null)
  const actionHistory = useActionHistory({ limit: 8, notify, scope: 'returns', enabled: historyReady, user })
  const bulkRetryKey = `returns.bulk.retry:${user?.id || 'anonymous'}`
  const [bulkRetryRevision, setBulkRetryRevision] = useState(0)
  useEffect(() => {
    if (canBulkReturns) return
    setSelectedIds(new Set())
    setBulkActionSnapshot(null)
  }, [canBulkReturns])
  const initialPendingHistoryRequest = loadPendingDirectMutationSlot<PreparedReturnUpdateRequest>('return-history', user?.id)
  const [pendingHistoryRequest, setPendingHistoryRequest] = useState<PendingDirectMutation<PreparedReturnUpdateRequest> | null>(initialPendingHistoryRequest)
  const pendingHistoryRequestRef = useRef<PendingDirectMutation<PreparedReturnUpdateRequest> | null>(initialPendingHistoryRequest)
  useEffect(() => {
    const pending = loadPendingDirectMutationSlot<PreparedReturnUpdateRequest>('return-history', user?.id)
    pendingHistoryRequestRef.current = pending
    setPendingHistoryRequest(pending)
  }, [user?.id])
  const currentPendingHistoryRequest = useCallback(() => (
    pendingDirectMutationForScope(pendingHistoryRequestRef.current, user?.id)
      || loadPendingDirectMutationSlot<PreparedReturnUpdateRequest>('return-history', user?.id)
  ), [user?.id])
  const activePendingHistoryRequest = pendingDirectMutationForScope(pendingHistoryRequest, user?.id)
    || currentPendingHistoryRequest()
  const savePendingHistoryRequest = useCallback((
    returnId: number | string,
    body: PreparedReturnUpdateRequest | null,
    history: DirectMutationHistoryContext | null = null,
  ) => {
    const pending = savePendingDirectMutationSlot('return-history', user?.id, returnId, body, undefined, history)
    pendingHistoryRequestRef.current = pending
    setPendingHistoryRequest(pending)
  }, [user?.id])
  const pendingBulkRequest = useMemo(() => {
    if (bulkRetryMemory.current?.key === bulkRetryKey) return bulkRetryMemory.current.request
    void bulkRetryRevision
    try {
      const saved = JSON.parse(sessionStorage.getItem(bulkRetryKey) || 'null') as ReturnBulkPayload | null
      bulkRetryMemory.current = { key: bulkRetryKey, request: saved }
      return saved
    } catch { return null }
  }, [bulkRetryKey, bulkRetryRevision])
  const savePendingBulkRequest = useCallback((request: ReturnBulkPayload | null) => {
    bulkRetryMemory.current = { key: bulkRetryKey, request }
    try {
      if (request) sessionStorage.setItem(bulkRetryKey, JSON.stringify(request))
      else sessionStorage.removeItem(bulkRetryKey)
    } catch {
      // Privacy modes can disable sessionStorage. The in-flight request is
      // still guarded server-side; only cross-refresh retry recovery is lost.
    }
    setBulkRetryRevision((current) => current + 1)
  }, [bulkRetryKey])
  // Same fix as Sales.tsx's debouncedSearch (see that file's comment for
  // the full "two different cadences" bug this replaces) -- found here
  // while rewriting routes/returns.ts's search in this same session, same
  // useDeferredValue-for-local-filter + separate-hand-rolled-350ms-debounce-
  // for-the-fetch pattern, not something specific to Sales.
  const debouncedSearch = useDebouncedValue(search, 180)
  const returnsDateRange = useMemo(() => ({
    startDate: stripRange.startDate, endDate: stripRange.endDate,
    startTime: stripRange.startTime, endTime: stripRange.endTime,
  }), [stripRange.startDate, stripRange.endDate, stripRange.startTime, stripRange.endTime])

  // A return "counts" toward the refund figures only if neither it nor its sale
  // is cancelled: the list GET returns those too, but every refund total (strip
  // + report) excludes them, so the day-group counts must exclude them as well
  // to reconcile (user, Aug 31: "count only what the money counts").
  const isCountedReturn = useCallback((ret: ReturnRow) => String((ret as { status?: string })?.status || 'completed') !== 'cancelled' && !Number(ret?.sale_cancelled), [])

  const clearLoadWatchdog = useCallback(() => {
    if (loadWatchdogRef.current != null) {
      window.clearTimeout(loadWatchdogRef.current)
      loadWatchdogRef.current = null
    }
  }, [])

  const loadReturns = useCallback(async (silent = false): Promise<void> => {
    if (loadPromiseRef.current) return loadPromiseRef.current
    const requestId = beginTrackedRequest(returnsRequestRef)
    const promise = (async () => {
      if (!silent) {
        setLoading(true)
        setLoadError(null)
        clearLoadWatchdog()
        if (!loadedOnceRef.current) {
          loadWatchdogRef.current = window.setTimeout(() => {
            if (!isTrackedRequestCurrent(returnsRequestRef, requestId)) return
            setLoadError(tr('returns_load_slow', 'Returns are taking longer than expected. Tap Refresh or revisit in a moment.', 'ការប្រគល់មកវិញកំពុងចំណាយពេលយូរជាងដែលរំពឹងទុក។ សូមចុចផ្ទុកឡើងវិញ ឬត្រឡប់មកវិញបន្តិចទៀត។'))
          }, 15000)
        }
      }
      try {
        const params = {
          scope,
          ...(debouncedSearch ? { search: debouncedSearch } : {}),
          ...returnRangeParams(returnsDateRange),
          limit: RETURNS_LIST_LIMIT,
        }
        const result = await withLoaderTimeout(() => fetchReturns(params), 'Returns', RETURNS_LOAD_TIMEOUT_MS)
        if (!isTrackedRequestCurrent(returnsRequestRef, requestId)) return
        setRows(Array.isArray(result) ? result as ReturnRow[] : [])
        setLoadedSearch(debouncedSearch)
        setLoadedQuery(JSON.stringify([scope, debouncedSearch, returnsDateRange]))
        loadedOnceRef.current = true
        setLoadError(null)
      } catch (error: unknown) {
        if (!isTrackedRequestCurrent(returnsRequestRef, requestId)) return
        const errorMessage = error instanceof Error ? error.message : ''
        console.error('[Returns] load failed:', errorMessage || error)
        if (!silent && !loadedOnceRef.current) {
          setLoadError(errorMessage || tr('returns_load_failed', 'Returns not loaded', 'មិនបានផ្ទុកការប្រគល់មកវិញ'))
        } else if (!silent) {
          setLoadError(tr('returns_refresh_failed', 'Returns could not refresh right now. Showing the latest loaded data.', 'មិនអាចធ្វើបច្ចុប្បន្នភាពការប្រគល់មកវិញបានទេ។ កំពុងបង្ហាញទិន្នន័យចុងក្រោយដែលបានផ្ទុក។'))
        }
      } finally {
        clearLoadWatchdog()
        if (isTrackedRequestCurrent(returnsRequestRef, requestId) && !silent) {
          setLoading(false)
        }
      }
    })()
    const wrappedPromise = promise.finally(() => {
      if (loadPromiseRef.current === wrappedPromise) loadPromiseRef.current = null
    })
    loadPromiseRef.current = wrappedPromise
    return wrappedPromise
  }, [clearLoadWatchdog, debouncedSearch, returnsDateRange, scope, tr])

  // 6.0.992: Update money details (full Returns access) -- one flow for the list row, the bulk bar and the Edit Return lock panel.
  const canConvertLegacy = canConvertLegacyReturns(user)
  const afterLegacyConvert = () => { void loadReturns(true); actionHistory.refreshServerItems() }
  const legacyConvert = useLegacyReturnConvert({ notify, onConverted: afterLegacyConvert })

  useEffect(() => {
    if (!isActive) {
      setHistoryReady(false)
      clearLoadWatchdog()
      invalidateTrackedRequest(returnsRequestRef)
      loadPromiseRef.current = null
      setLoading(false)
      return undefined
    }
    loadReturns(loadedOnceRef.current)
    return () => {
      clearLoadWatchdog()
      invalidateTrackedRequest(returnsRequestRef)
      loadPromiseRef.current = null
    }
  }, [clearLoadWatchdog, isActive, loadReturns])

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
    if (['returns', 'sales', 'inventory', 'products', 'customers', 'suppliers', 'users'].includes(syncChannel.channel)) {
      loadReturns(true)
    }
  }, [isActive, loadReturns, syncChannel?.channel, syncChannel?.ts])

  // A reference rename can land while a return detail/editor is open. Rebind
  // those nested surfaces to the newly fetched row by stable return id so
  // customer/supplier/cashier labels do not remain frozen at click time.
  useEffect(() => {
    const refreshOpen = (current: ReturnRow | null): ReturnRow | null => {
      if (!current) return current
      const fresh = rows.find((row) => Number(row.id) === Number(current.id))
      if (!fresh) return current
      // MERGE, don't replace: list rows carry no items (GET /api/returns only
      // hydrates them for a caller that asks), so replacing an open, hydrated
      // detail with its list row would empty the items table again the next
      // time anything refreshes the list underneath it.
      return {
        ...current,
        ...fresh,
        items: fresh.items ?? current.items,
        replacement_items: fresh.replacement_items ?? current.replacement_items,
      }
    }
    setDetailRet(refreshOpen)
    // The editor keeps the version its fields were loaded from: a newer row
    // must come back as a conflict the operator sees, never as a silent
    // overwrite of another person's change by the next Save.
    setEditRet((current) => current ? { ...(refreshOpen(current) as ReturnRow), updated_at: current.updated_at } : current)
  }, [rows])

  // The foldable stats strip (shared StatsStrip, app-wide stats pattern):
  // range-scoped (all-time by default), scope-aware -- customer returns show
  // refunds + type mix, supplier cases show compensation vs business loss.
  // Fold breakdowns come from GET /api/returns/report (same kernel the
  // Reports hub reads, so figures always agree).
  type ReturnsStripRow = { count?: number; refund_usd?: number } & Partial<Record<'compensation_usd' | 'compensation_khr' | 'loss_usd' | 'loss_khr' | 'compensation_usd_unknown_count' | 'compensation_khr_unknown_count' | 'loss_usd_unknown_count' | 'loss_khr_unknown_count', number | null>>
  type ReturnsStripPayload = {
    totals?: ReturnsStripRow
    by_reason?: Array<ReturnsStripRow & { reason?: string }>
    by_type?: Array<ReturnsStripRow & { return_type?: string }>
  }
  // `stripRange` (the single page date scope) is declared near the top.
  const [stripData, setStripData] = useState<ReturnsStripPayload | null>(null)
  const [stripLoading, setStripLoading] = useState(false)
  const stripRequestRef = useRef(0)
  const loadStatsStrip = useCallback(async (): Promise<void> => {
    if (!isActive) return
    const requestId = ++stripRequestRef.current
    setStripLoading(true)
    try {
      const result = await getReturnsReport({
        ...returnRangeParams(returnsDateRange),
        scope,
      })
      if (stripRequestRef.current !== requestId) return
      setStripData((result || {}) as ReturnsStripPayload)
    } catch {
      if (stripRequestRef.current !== requestId) return
      setStripData(null)
    } finally {
      if (stripRequestRef.current === requestId) setStripLoading(false)
    }
  }, [isActive, scope, returnsDateRange])
  useEffect(() => { void loadStatsStrip() }, [loadStatsStrip])
  useEffect(() => {
    if (!isActive || !syncChannel?.channel) return
    // A cancelled sale takes its returns out of the totals, so a sale change counts too.
    if (syncChannel.channel === 'returns' || syncChannel.channel === 'sales') void loadStatsStrip()
  }, [isActive, loadStatsStrip, syncChannel?.channel, syncChannel?.ts])

  const stripCards = useMemo<StatCardDef[]>(() => {
    const supplierValue = (row: ReturnsStripRow, field: 'compensation' | 'loss', detail = false) => (
      <span style={{ display: 'block', whiteSpace: 'normal', overflowWrap: 'anywhere', textAlign: 'right', ...(detail ? { width: 'min(55vw, 16rem)' } : { maxWidth: '100%' }) }}>
        <span style={{ display: 'block' }}>{supplierMoney(row[`${field}_usd`], 'usd', Number(row[`${field}_usd_unknown_count`]) || 0)}</span>
        <span style={{ display: 'block' }}>{supplierMoney(row[`${field}_khr`], 'khr', Number(row[`${field}_khr_unknown_count`]) || 0)}</span>
      </span>
    )
    const totals = stripData?.totals || {}
    const byType = stripData?.by_type || []
    const byReason = (stripData?.by_reason || []).slice(0, 8)
    const count = Number(totals.count) || 0
    const typeLabel = (value: string): string => (
      value === 'restock' ? tr('restocked', 'Restocked')
        : value === 'writeoff' ? tr('written_off', 'Written Off')
          : value === 'refund' ? tr('refund_only', 'Refund Only')
            : value === 'credit' ? tr('supplier_credit', 'Supplier balance')
              : value || '—'
    )
    if (scope === SUPPLIER_SCOPE) {
      return [
        {
          key: 'cases',
          label: tr('return_to_supplier', 'Return to Supplier'),
          value: String(count),
          hint: tr('stats_supplier_cases_hint', 'How many cases you sent back to a supplier in the range, broken down by what happened to the goods.'),
          details: byType.map((row) => ({ label: typeLabel(String(row.return_type || '')), value: String(Number(row.count) || 0) })),
        },
        {
          key: 'compensation',
          label: tr('supplier_compensation', 'Compensation'),
          value: supplierValue(totals, 'compensation'),
          tone: 'ok' as const,
          hint: tr('stats_supplier_compensation_hint', 'Money or credit the supplier gave back for goods you returned, broken down by reason.'),
          details: byReason.map((row) => ({ label: String(row.reason || '—'), value: supplierValue(row, 'compensation', true) })),
        },
        {
          key: 'loss',
          label: tr('business_loss', 'Business loss'),
          value: supplierValue(totals, 'loss'),
          tone: (Number(totals.loss_usd) || 0) > 0 ? ('crit' as const) : undefined,
          hint: tr('stats_business_loss_hint', 'What the returned goods cost you that the supplier did NOT cover — money the shop absorbs, broken down by reason.'),
          details: byReason.map((row) => ({ label: String(row.reason || '—'), value: supplierValue(row, 'loss', true), tone: (Number(row.loss_usd) || 0) > 0 ? ('crit' as const) : undefined })),
        },
      ].filter(card => canViewCosts || card.key === 'cases')
    }
    return [
      {
        key: 'returns',
        label: tr('returns', 'Returns'),
        value: String(count),
        hint: tr('stats_returns_count_hint', 'Customer returns created in the range (cancelled returns and cancelled sales excluded). The breakdown shows what happened to the goods: restocked, written off, or refund-only.'),
        details: byType.map((row) => ({
          label: typeLabel(String(row.return_type || '')),
          value: `${Number(row.count) || 0} · ${fmtUSD(Number(row.refund_usd) || 0)}`,
        })),
      },
      {
        key: 'refunded',
        label: tr('total_refunded', 'Total Refunded'),
        value: fmtUSD(Number(totals.refund_usd) || 0),
        tone: (Number(totals.refund_usd) || 0) > 0 ? 'warn' : undefined,
        hint: tr('stats_total_refunded_hint', 'Money paid back to customers across the range (cancelled sales excluded), broken down by return reason.'),
        details: byReason.map((row) => ({
          label: String(row.reason || '—'),
          value: `${Number(row.count) || 0} · ${fmtUSD(Number(row.refund_usd) || 0)}`,
        })),
      },
    ]
  }, [fmtUSD, scope, stripData, tr, canViewCosts, supplierMoney])

  // Opening a return showed "No item details available" for EVERY record,
  // whatever it actually held: the list these rows come from is fetched
  // without includeItems, so ret.items / ret.replacement_items are simply
  // absent, and the detail modal was handed that row directly. The edit flow
  // already re-fetches by id for the same reason (handleOpenEdit below); the
  // view flow now does too -- open instantly on the list row so the modal is
  // never a blank wait, then fill the line items in.
  const openReturnDetail = useCallback(async (ret: ReturnRow): Promise<void> => {
    returnDetailRestoreRunnerRef.current?.invalidate()
    removeMinimizedWork(returnDetailWorkKey(ret.id))
    setDetailRet(ret)
    const requestId = beginTrackedRequest(detailRequestRef)
    try {
      const fresh = await withLoaderTimeout(
        () => fetchReturnDetail(ret.id),
        'Return details',
        RETURNS_DETAIL_TIMEOUT_MS,
      )
      if (!fresh || !isTrackedRequestCurrent(detailRequestRef, requestId)) return
      setDetailRet((current) => (current && Number(current.id) === Number(ret.id)
        ? { ...current, ...(fresh as ReturnRow) }
        : current))
    } catch {
      // Leave the list row on screen: every field except the line items is
      // already on it, so a failed hydrate must not blank the modal.
    }
  }, [])

  const returnDetailRestoreAllowed = useCallback((entry: MinimizedWorkEntry): boolean => (
    canViewReturnsRef.current && canRestoreMinimizedWork(entry, (permissionKey, actionKey) => (
      canRef.current(permissionKey, actionKey)
    ))
  ), [])

  const reparkInvalidatedReturnDetail = useCallback((entry: MinimizedWorkEntry): void => {
    if (entry.kind !== 'return_detail') return
    minimizeWork({
      key: entry.key,
      kind: 'return_detail',
      pageId: entry.pageId,
      anchor: entry.anchor,
      label: entry.label,
      payload: entry.payload,
      draftKey: entry.draftKey,
      requiredPermission: entry.requiredPermission,
    })
  }, [])

  const restoreReturnDetail = useCallback(async (entry: MinimizedWorkEntry): Promise<void> => {
    const returnId = Number(entry.payload?.returnId)
    if (!Number.isFinite(returnId) || returnId <= 0) {
      reparkDeniedRestore(entry)
      notify(tr('failed_to_load_data', 'Not loaded', 'មិនបានផ្ទុក'), 'warning')
      return
    }
    await returnDetailRestoreRunnerRef.current!.restore<ReturnRow>({
      readFresh: (signal) => withLoaderTimeout(
        () => fetchReturnDetail(returnId, { fresh: true, signal }) as Promise<ReturnRow | null>,
        'Return details',
        RETURNS_DETAIL_TIMEOUT_MS,
      ),
      isAllowed: () => returnDetailRestoreAllowed(entry),
      commit: (fresh) => {
        // The runner rechecks the current permission immediately before this
        // commit boundary. Open and consume are intentionally adjacent.
        setDetailRet(fresh)
        markRestoreHandled('return_detail')
      },
      onDenied: () => {
        reparkDeniedRestore(entry)
        notify(tr('access_denied', 'Access denied', 'គ្មានសិទ្ធិចូលប្រើ'), 'warning')
      },
      onFailure: () => {
        reparkDeniedRestore(entry)
        notify(tr('failed_to_load_data', 'Not loaded', 'មិនបានផ្ទុក'), 'warning')
      },
      onInvalidate: (reason) => {
        // A newer restore has already installed its own pending entry, so it
        // must not be consumed while the older chip is put back. Direct
        // close/minimize/unmount invalidation, by contrast, clears this
        // attempt's pending replay before reparking it.
        if (reason === 'superseded') reparkInvalidatedReturnDetail(entry)
        else reparkDeniedRestore(entry)
      },
    })
  }, [notify, reparkInvalidatedReturnDetail, returnDetailRestoreAllowed, tr])

  useEffect(() => {
    const pending = consumePendingRestore('return_detail')
    if (pending) {
      void restoreReturnDetail(pending)
    }
    const onRestore = (event: Event) => {
      const detail = (event as CustomEvent).detail
      if (detail?.kind !== 'return_detail') return
      const entry = detail.entry as MinimizedWorkEntry | undefined
      if (!entry) return
      void restoreReturnDetail(entry)
    }
    window.addEventListener(RESTORE_WORK_EVENT, onRestore)
    return () => window.removeEventListener(RESTORE_WORK_EVENT, onRestore)
  }, [restoreReturnDetail])

  useEffect(() => () => {
    returnDetailRestoreRunnerRef.current?.invalidate()
  }, [])

  const closeReturnDetail = useCallback((): void => {
    returnDetailRestoreRunnerRef.current?.invalidate()
    invalidateTrackedRequest(detailRequestRef)
    setDetailRet(null)
  }, [])

  const minimizeReturnDetail = useCallback((ret: ReturnRow): void => {
    returnDetailRestoreRunnerRef.current?.invalidate()
    invalidateTrackedRequest(detailRequestRef)
    const returnId = Number(ret.id)
    if (!Number.isFinite(returnId) || returnId <= 0) return
    minimizeWork({
      key: returnDetailWorkKey(returnId),
      kind: 'return_detail',
      pageId: 'sales',
      anchor: 'hub:sales:returns',
      label: `${tr('return', 'Return', 'ការប្រគល់មកវិញ')} — ${ret.return_number || `#${returnId}`}`,
      payload: { returnId },
      requiredPermission: { permissionKey: 'returns', actionKey: 'view' },
    })
    setDetailRet(null)
  }, [tr])

  const handleOpenEdit = async (ret: ReturnRow): Promise<void> => {
    const requestId = beginTrackedRequest(editRequestRef)
    const retScope = normalizeScope(ret?.return_scope)
    if (retScope !== CUSTOMER_SCOPE) {
      notify(tr('supplier_return_edit_not_supported', 'Supplier returns cannot be edited from this form yet.'), 'info')
      return
    }
    setDetailRet(null)
    setEditLoadFailure(null)
    // The form is built only from the return as the server holds it now,
    // lines included. A list row has no lines: a form built from it saves --
    // and its Undo replays -- `items: []`, which empties the return. When the
    // detail does not load, open nothing and offer Retry.
    let fresh: ReturnRow | null = null
    try {
      fresh = await withLoaderTimeout(
        () => fetchReturnDetail(ret.id),
        'Return details',
        RETURNS_DETAIL_TIMEOUT_MS,
      ) as ReturnRow | null
    } catch {
      fresh = null
    }
    if (!isTrackedRequestCurrent(editRequestRef, requestId)) return
    if (fresh && Array.isArray(fresh.items)) {
      setEditRet(fresh)
      return
    }
    setEditRet(null)
    setEditLoadFailure(ret)
  }

  /** `current` is the return as it stands now: how it was paid back is sent only when the change is undone there too. */
  const buildReturnHistoryPayload = useCallback((snapshot: ReturnRow, current: ReturnRow | null = null): ReturnHistoryPayload => {
    if (!snapshot?.id) throw new Error('Return snapshot is missing an id')
    // Never build `items: []`: replaying it would empty the return.
    if (!hasLoadedReturnLines(snapshot)) {
      throw new Error(tr('return_history_lines_unavailable', 'The lines of this return were not loaded when this change was recorded, so it cannot be undone or redone here. Nothing was changed.'))
    }
    const refundParts = storedRefundParts(snapshot.refund_payments)
    return {
      reason: snapshot.reason || '',
      return_type: snapshot.return_type || 'restock',
      notes: snapshot.notes || '',
      total_refund_usd: snapshot.total_refund_usd || 0,
      total_refund_khr: snapshot.total_refund_khr || 0,
      branch_id: snapshot.branch_id || null,
      items: snapshot.items.map((item) => ({
        sale_item_id: item.sale_item_id || null,
        product_id: item.product_id || null,
        product_name: item.product_name || null,
        quantity: item.quantity || 0,
        applied_price_usd: item.applied_price_usd || 0,
        applied_price_khr: item.applied_price_khr || 0,
        // Undo/replay must not convert a permission-redacted snapshot to zero.
        return_to_stock: item.return_to_stock !== false,
        branch_id: item.branch_id || snapshot.branch_id || null,
      })),
      ...(refundParts && snapshot.refund_payments !== current?.refund_payments ? { refund_payments: refundParts } : {}),
    }
  }, [tr])

  const fetchReturnSnapshot = useCallback(async (returnId: number | string | null | undefined, fallback: ReturnRow | null = null): Promise<ReturnRow | null> => {
    const numericId = Number(returnId || 0)
    if (!numericId) return cloneHistorySnapshot(fallback || null) as ReturnRow | null
    try {
      const latest = await withLoaderTimeout(
        () => fetchReturnDetail(numericId),
        'Return snapshot',
        RETURNS_SNAPSHOT_TIMEOUT_MS,
      )
      return cloneHistorySnapshot((latest as ReturnRow | null) || fallback || null) as ReturnRow | null
    } catch {
      return cloneHistorySnapshot(fallback || null) as ReturnRow | null
    }
  }, [])

  const submitReturnHistoryRequest = useCallback(async (returnId: number | string, body: PreparedReturnUpdateRequest): Promise<unknown> => {
    try {
      const result = await withLoaderTimeout(
        () => updateReturnRequest(returnId, body),
        'Restore return snapshot',
        RETURNS_HISTORY_RESTORE_TIMEOUT_MS,
      )
      savePendingHistoryRequest(returnId, null)
      await loadReturns(true)
      return result
    } catch (error) {
      if (!directMutationOutcomeIsUnknown(error) && (error as { code?: unknown } | null)?.code !== 'pending_request_persistence_failed') savePendingHistoryRequest(returnId, null)
      // Undo/redo of a return edit on a return cancelled since then is refused
      // (return_edit_cancelled); the action history shows this message.
      const refusal = returnRefusalText(error, tr)
      if (refusal && error instanceof Error) error.message = refusal
      throw error
    }
  }, [loadReturns, savePendingHistoryRequest, tr])

  const restoreReturnSnapshot = useCallback(async (
    snapshot: ReturnRow,
    historyReason?: string,
    historyContext: DirectMutationHistoryContext | null = null,
  ): Promise<void> => {
    if (!snapshot?.id) throw new Error('Return snapshot is unavailable.')
    const storedPending = currentPendingHistoryRequest()
    const storedHistoryMatches = !!historyContext
      && storedPending?.history?.entryId === historyContext.entryId
      && storedPending.history.direction === historyContext.direction
    if (storedPending && !storedHistoryMatches) throw new Error(tr('sale_bulk_pending', 'A previous request has an unknown outcome. Retry the original request or discard it before starting another.'))
    if (!beginSingleAction(historyRestoreInFlightRef)) return
    setHistoryRestoreSaving(true)
    try {
      let body: PreparedReturnUpdateRequest
      if (storedHistoryMatches) {
        body = storedPending!.body
      } else {
        const current = await fetchReturnDetail(snapshot.id) as ReturnRow | null
        const currentUpdatedAt = String(current?.updated_at || '').trim()
        if (!currentUpdatedAt) throw new Error('Refresh the return before replaying this action.')
        body = freezeDirectMutationBody(await prepareReturnRequest(snapshot.id as number | string, {
          ...buildReturnHistoryPayload(snapshot, current),
          notes: historyReason || snapshot.notes || '',
          expected_updated_at: currentUpdatedAt,
        }))
        savePendingHistoryRequest(snapshot.id as number | string, body, historyContext)
      }
      await submitReturnHistoryRequest(snapshot.id as number | string, body)
    } finally {
      finishSingleAction(historyRestoreInFlightRef)
      setHistoryRestoreSaving(false)
    }
  }, [buildReturnHistoryPayload, currentPendingHistoryRequest, savePendingHistoryRequest, submitReturnHistoryRequest, tr])

  const retryPendingReturnHistoryRequest = async (): Promise<void> => {
    const pending = currentPendingHistoryRequest()
    if (!pending) return
    const history = pending.history
    if (history) {
      const source = history.direction === 'undo' ? actionHistory.undoItems : actionHistory.redoItems
      if (source.some((entry) => String(entry.id) === history.entryId)) {
        await actionHistory[history.direction](history.entryId)
        return
      }
    }
    if (!beginSingleAction(historyRestoreInFlightRef)) return
    setHistoryRestoreSaving(true)
    try {
      await submitReturnHistoryRequest(pending.entityId, pending.body)
    } finally {
      finishSingleAction(historyRestoreInFlightRef)
      setHistoryRestoreSaving(false)
    }
  }

  const handleReturnMutationSuccess = useCallback(async (mutation: ReturnMutation): Promise<void> => {
    const kind = String(mutation?.kind || '')
    const result = mutation?.result || null
    const previousSnapshot = cloneHistorySnapshot(mutation?.previousSnapshot || null) as ReturnRow | null
    const createdId = Number(result?.id || mutation?.id || 0)
    const effectiveId = createdId || Number(previousSnapshot?.id || 0)
    // An edit's latest state is only what the server holds now. Falling back to
    // the pre-edit snapshot would make Redo re-apply the old state, and the
    // bare {id, updated_at} write result has no lines.
    const latestSnapshot = effectiveId
      ? await fetchReturnSnapshot(effectiveId, kind === 'edit' ? null : (mutation?.snapshot || previousSnapshot || result))
      : null

    await loadReturns(true)

    if (kind === 'edit' && previousSnapshot?.id) {
      const returnLabel = latestSnapshot?.return_number || previousSnapshot.return_number || `#${previousSnapshot.id}`
      const entry = { label: `Edit return ${returnLabel}`, entity: 'return', entity_id: previousSnapshot.id, scope: 'returns' }
      // Undo and Redo each replay a whole snapshot, so each end needs its
      // lines. Without both, the edit is listed but offers no reversal.
      if (!hasLoadedReturnLines(previousSnapshot) || !hasLoadedReturnLines(latestSnapshot)) {
        actionHistory.pushAction(entry)
        return
      }
      const entryId = crypto.randomUUID()
      // A note, reason or name the edit changed that was shown masked (a number) cannot be put back from a masked snapshot.
      const undoBlocked = undoNeedsHiddenValue(previousSnapshot, latestSnapshot)
      actionHistory.pushAction({
        ...entry,
        id: entryId,
        undoRefused: undoBlocked,
        undo: undoBlocked ? () => { throw new Error(tr('contact_undo_phone_hidden', UNDO_HIDDEN_VALUE_FALLBACK)) } : () => restoreReturnSnapshot(previousSnapshot, 'Undo return edit', { entryId, direction: 'undo' }),
        redo: () => restoreReturnSnapshot(latestSnapshot, 'Redo return edit', { entryId, direction: 'redo' }),
      })
      return
    }

    if (latestSnapshot?.id) {
      const returnLabel = latestSnapshot.return_number || `#${latestSnapshot.id}`
      actionHistory.pushAction({
        label: kind === 'supplier-create'
          ? `Create supplier return ${returnLabel}`
          : `Create return ${returnLabel}`,
        entity: kind === 'supplier-create' ? 'supplier_return' : 'return',
        entity_id: latestSnapshot.id,
        scope: 'returns',
      })
    }
  }, [actionHistory, fetchReturnSnapshot, loadReturns, restoreReturnSnapshot, tr])

  const typeOptions = useMemo(() => {
    const options = new Map<string, string>()
    rows.forEach((ret) => {
      const key = getReturnTypeKey(ret)
      if (!key) return
      options.set(key, returnTypeName(ret, tr))
    })
    return [...options.entries()].sort((left, right) => left[1].localeCompare(right[1]))
  }, [rows, tr])

  // Comma-separated groups, same syntax/tokenizer Sales.tsx now uses
  // (buildProductSearchTerms) and the same syntax routes/returns.ts parses
  // server-side (tokenizeSearchTermGroups) -- built from `debouncedSearch`,
  // not raw `search`, so this local re-filter settles on the same cadence
  // as the server fetch above (see debouncedSearch's own comment for the
  // bug this fixes).
  const searchTerms = useMemo(() => buildProductSearchTerms(debouncedSearch), [debouncedSearch])
  // Search-only filter (no type) so the scope stat tiles below always show
  // true totals across every return type, regardless of which type is
  // currently selected -- `filtered` (which also applies typeFilter) drives
  // the visible/paginated list, but using it for the tiles too meant
  // picking e.g. "Written Off" made every other tile (Restocked, Refund
  // Only, even Total Refunded) collapse to just the writeoff subset, since
  // rows for other types were no longer present to sum.
  //
  // Mirrors routes/returns.ts's search as closely as this page's
  // already-loaded data allows: every flat return-level column it searches,
  // plus the return's own numeric id (matching the server's CAST(r.id AS
  // TEXT) fix), plus each line item's product_name. Deliberately NOT
  // sku/barcode/brand -- same reason as Sales.tsx's own local haystack:
  // those live on products, joined in only inside the server's own search
  // query, not present on the ReturnItem shape this page already has
  // loaded -- so a sku/barcode/brand search still narrows correctly once
  // the debounced server response lands, it just can't narrow the local
  // pre-response preview the same way a return number or product name can.
  const buildReturnHaystack = (ret: ReturnRow) => {
    const items = Array.isArray(ret.items) ? ret.items : []
    const itemHaystack = items.map((item) => item?.product_name || '').join(' ')
    return [
      String(ret.id ?? ''),
      ret.return_number,
      ret.receipt_number,
      ret.cashier_name,
      ret.customer_name,
      ret.supplier_name,
      ret.reason,
      ret.return_type,
      ret.supplier_settlement,
      itemHaystack,
    ].join(' ')
  }
  const filtered = useMemo(() => rows.filter((ret) => {
    if (!matchesMulti(typeFilter, getReturnTypeKey(ret))) return false
    if (!searchTerms.length || loadedSearch === debouncedSearch) return true
    return matchesSearchTermGroups(buildReturnHaystack(ret), searchTerms, 'AND')
  }), [rows, searchTerms, typeFilter, loadedSearch, debouncedSearch])

  const returnSortFields = useMemo<SortField<ReturnRow>[]>(() => {
    const labels: Record<string, string> = {
      date: tr('sort_by_date', 'Date'),
      refund: tr('sort_by_refund', 'Refund'),
      customer: tr('customer', 'Customer'),
      processed_by: tr('processed_by', 'Processed by'),
      type: tr('type', 'Type'),
    }
    return RETURN_SORT_FIELD_DEFS.map((field) => ({ ...field, label: labels[field.id] || field.id }))
  }, [tr])

  const buildReturnSections = useCallback((items: ReturnRow[]): ReturnSection[] => {
    // The generic grouped-record helper derives day boundaries from the
    // viewer's device timezone. Returns are business records, so establish
    // their day sections with the same Asia/Phnom_Penh formatter used by the
    // row's fmtClock24 value. Sort by the original instant first; the business
    // grouper preserves that day and within-day order.
    const orderedByTime = sortReturnRowsByTime(items, returnSortDirection)
    return groupByBusinessDay(orderedByTime, (ret) => ret.created_at).map((day) => {
      const sectionId = `business-day:${day.key}`
      const sortedItems = returnSortSpec.field === 'date'
        ? day.rows
        : sortRecords(day.rows, returnSortSpec, returnSortFields)
      const ids = sortedItems.map((ret) => Number(ret.id)).filter(Number.isFinite)
      if (returnGroupMode === 'time') {
        return {
          id: sectionId,
          label: day.key,
          ids,
          items: sortedItems,
          groups: [{
            id: `${sectionId}:all`,
            actionKey: 'all',
            label: day.key,
            ids,
            items: sortedItems,
            synthetic: true,
          }],
        } as ReturnSection
      }

      const byAction = new Map<string, ReturnRow[]>()
      for (const ret of day.rows) {
        const actionKey = getReturnTypeKey(ret)
        byAction.set(actionKey, [...(byAction.get(actionKey) || []), ret])
      }
      const groups = [...byAction.entries()].map(([actionKey, actionItems]) => {
        const groupItems = returnSortSpec.field === 'date'
          ? actionItems
          : sortRecords(actionItems, returnSortSpec, returnSortFields)
        return {
          id: `${sectionId}:${actionKey}`,
          actionKey,
          label: returnTypeName(actionItems[0], tr),
          ids: groupItems.map((ret) => Number(ret.id)).filter(Number.isFinite),
          items: groupItems,
          sortTime: Math.max(...actionItems.map((ret) => {
            const parsed = parseServerTimestampMs(ret.created_at)
            return Number.isFinite(parsed) ? parsed : 0
          })),
        }
      }).sort((left, right) => {
        const delta = returnSortDirection === 'asc'
          ? left.sortTime - right.sortTime
          : right.sortTime - left.sortTime
        return delta || left.label.localeCompare(right.label)
      }).map(({ sortTime: _sortTime, ...group }) => group)

      return {
        id: sectionId,
        label: day.key,
        ids,
        items: sortedItems,
        groups,
      } as ReturnSection
    })
  }, [returnGroupMode, returnSortDirection, returnSortFields, returnSortSpec, tr])

  const allReturnSections = useMemo<ReturnSection[]>(
    () => buildReturnSections(filtered),
    [buildReturnSections, filtered],
  )

  useEffect(() => {
    setReturnPage(1)
  }, [debouncedSearch, returnsDateRange, returnGroupMode, returnSortSpec, scope, typeFilter])

  const allVisibleReturns = useMemo(
    () => allReturnSections.flatMap((section) => section.groups.flatMap((group) => group.items)),
    [allReturnSections],
  )

  const pagedReturns = useMemo(
    () => paginateItems(allVisibleReturns, returnPage, returnPageSize),
    [allVisibleReturns, returnPage, returnPageSize],
  )

  const returnSections = useMemo<ReturnSection[]>(
    () => buildReturnSections(pagedReturns),
    [buildReturnSections, pagedReturns],
  )

  const visibleReturns = useMemo(
    () => returnSections.flatMap((section) => section.groups.flatMap((group) => group.items)),
    [returnSections],
  )

  const visibleIds = useMemo(
    () => normalizeFiniteIdsFrom(visibleReturns, (ret) => ret.id),
    [visibleReturns],
  )

  useEffect(() => {
    const validIds = new Set(visibleIds)
    setSelectedIds((current) => pruneSelectionToVisibleIds(current, validIds))
  }, [visibleIds])

  useEffect(() => {
    const validIds = new Set(returnSections.map((section) => section.id))
    setCollapsedReturnSections((current) => pruneSelectionToVisibleIds(current, validIds))
  }, [returnSections])

  const selectedReturns = useMemo(
    () => visibleReturns.filter((ret) => selectedIds.has(Number(ret.id))),
    [selectedIds, visibleReturns],
  )

  const applyBulkAction = useCallback(async (request: ReturnBulkPayload): Promise<ReturnBulkResult> => {
    if (!canBulkReturns) throw new Error(tr('permission_denied', 'You do not have permission to perform this action.'))
    if (!beginSingleAction(bulkActionInFlightRef)) throw new Error(tr('return_bulk_in_progress', 'A return bulk action is already running.'))
    setBulkActionSaving(true)
    const retry = bulkRetryMemory.current?.key === bulkRetryKey && bulkRetryMemory.current.request?.client_request_id === request.client_request_id
    savePendingBulkRequest(request)
    try {
      const { bulkUpdateReturns } = await loadReturnsWriteTransport()
      const result = await withLoaderTimeout(
        () => bulkUpdateReturns(request),
        'Bulk return action',
        RETURNS_HISTORY_RESTORE_TIMEOUT_MS,
      )
      savePendingBulkRequest(null)
      setSelectedIds(new Set())
      await loadReturns(true)
      await actionHistory.refreshServerItems()
      notify(tr('return_bulk_result', 'Updated {changed} returns; {unchanged} unchanged.', 'បានកែប្រែការប្រគល់មកវិញ {changed}; មិនផ្លាស់ប្តូរ {unchanged}។')
        .replace('{changed}', String(result.changedCount))
        .replace('{unchanged}', String(result.unchangedCount)), 'success')
      return result
    } catch (error) {
      // The same stable request stays in session storage when the outcome is
      // unknown. A retry therefore receives the server's original receipt
      // instead of applying stock/refund effects twice. A coded refusal (a
      // restore that would over-count a legacy sale) is shown in the UI language.
      // A first send the Worker refused before its atomic write is released.
      if (!retry && directMutationRefusedBeforeWrite(error)) {
        savePendingBulkRequest(null)
        void loadReturns(true)
      }
      // The window asks how the changed refunds are paid back, so there is nothing more to say here.
      if (retry || !refundsAsked(error)) notify(returnRefusalText(error, tr) ?? (error instanceof Error ? error.message : String(error || '')), 'error')
      throw error
    } finally {
      finishSingleAction(bulkActionInFlightRef)
      setBulkActionSaving(false)
    }
  }, [actionHistory, bulkRetryKey, canBulkReturns, loadReturns, notify, savePendingBulkRequest, tr])

  // The dry run behind the cancel dialog (6.0.964): sent before any replacement unit is taken back, it refuses what the real cancel would refuse -- the plan's
  // size, the price floor, an exchange that gave change back -- and writes nothing, so a refused cancel never leaves a take-back standing.
  const checkBulkAction = useCallback(async (request: ReturnBulkPayload): Promise<unknown> => {
    try {
      const { bulkUpdateReturns } = await loadReturnsWriteTransport()
      return await withLoaderTimeout(() => bulkUpdateReturns(request), 'Bulk return check', RETURNS_HISTORY_RESTORE_TIMEOUT_MS)
    } catch (error) {
      notify(returnRefusalText(error, tr) ?? (error instanceof Error ? error.message : String(error || '')), 'error')
      throw error
    }
  }, [notify, tr])

  // Cancelling a return that opened a replacement sale asks what happens to the replacement items still with the customer (owner, 22 Oct 2026).
  // The look-up is the return's own detail read, fresh; taking units back is an ordinary return of the replacement sale (v1 through the same quote and
  // frozen request the New Return screen uses), made before the cancel and linked to it.
  const loadReplacementOutstanding = useCallback(async (returnId: number): Promise<ReplacementOutstanding | null> => {
    const { getReturn } = await loadReturnsWriteTransport()
    const detail = await withLoaderTimeout(() => getReturn(returnId, { fresh: true }), 'Return detail', RETURNS_DETAIL_TIMEOUT_MS) as { replacement_outstanding?: unknown } | null
    return parseOutstanding(detail?.replacement_outstanding)
  }, [])
  const legacyTakeBackIdentities = useRef(new Map<string, { client_request_id: string; return_number: string }>())
  const takeBackDeps = useCallback(async (): Promise<TakeBackDeps> => {
    const transport = await loadReturnsWriteTransport()
    return {
      userId: user?.id,
      reason: tr('return_cancel_replacement_reason', 'Replacement items cancelled with the return', 'ទំនិញជំនួសត្រូវបានបោះបង់ជាមួយការប្រគល់មកវិញ'),
      getReturnQuoteV1: transport.getReturnQuoteV1,
      prepareReturnCreateV1: transport.prepareReturnCreateV1 as never,
      submitReturnCreateV1: transport.submitReturnCreateV1 as never,
      clearPendingReturnCreateV1: transport.clearPendingReturnCreateV1 as never,
      loadPendingReturnCreateV1: transport.loadPendingReturnCreateV1,
      createReturn: transport.createReturn,
      // One identity per (return, choice): a take-back retried after an unknown outcome is the same request, never a second return.
      legacyIdentity: (returnId, signature) => {
        const key = `${returnId}:${signature}`
        const known = legacyTakeBackIdentities.current.get(key)
        if (known) return known
        const created = { client_request_id: takeBackRequestId(returnId), return_number: `RET-${businessDateTimeId()}` }
        legacyTakeBackIdentities.current.set(key, created)
        return created
      },
    }
  }, [tr, user?.id])
  const reportTakeBackFailure = useCallback((error: unknown) => {
    const code = (error as { code?: string } | null)?.code
    notify(returnRefusalText(error, tr) ?? (code ? tr(code, error instanceof Error ? error.message : String(error || '')) : (error instanceof Error ? error.message : String(error || ''))), 'error')
  }, [notify, tr])
  // Each take-back is one complete return of the replacement sale; the cancel dialog asks every one of them (validateReplacementLines, a quote that writes
  // nothing) before it makes the first, then makes them one step at a time.
  const takeBackReplacementLines = useCallback(async (outstanding: ReplacementOutstanding, lines: ReplacementLine[]): Promise<number> => {
    try {
      return await takeBackReplacement(await takeBackDeps(), outstanding, lines)
    } catch (error) {
      reportTakeBackFailure(error)
      throw error
    }
  }, [reportTakeBackFailure, takeBackDeps])
  const validateReplacementLines = useCallback(async (outstanding: ReplacementOutstanding, lines: ReplacementLine[]): Promise<unknown> => {
    try {
      return await validateTakeBack(await takeBackDeps(), outstanding, lines)
    } catch (error) {
      reportTakeBackFailure(error)
      throw error
    }
  }, [reportTakeBackFailure, takeBackDeps])

  useEffect(() => {
    if (!selectAllRef.current) return
    selectAllRef.current.indeterminate = selectedIds.size > 0 && selectedIds.size < visibleIds.length
  }, [selectedIds.size, visibleIds.length])

  const toggleSelected = useCallback((returnId: ReturnRow['id']) => {
    if (!canBulkReturns) return
    const numericId = Number(returnId)
    if (!Number.isFinite(numericId)) return
    setSelectedIds((current) => toggleIdSet(current, [numericId], !current.has(numericId)))
  }, [canBulkReturns])

  const toggleSelectAll = useCallback((checked: boolean) => {
    if (!canBulkReturns) return
    if (!checked) {
      setSelectedIds(new Set())
      return
    }
    setSelectedIds(new Set(visibleIds))
  }, [canBulkReturns, visibleIds])

  const toggleSelectionScope = useCallback((ids: unknown[], checked: boolean) => {
    if (!canBulkReturns) return
    const normalized = normalizeFiniteIds(ids)
    setSelectedIds((current) => toggleIdSet(current, normalized, checked))
  }, [canBulkReturns])

  const toggleReturnSection = useCallback((sectionId: string) => {
    setCollapsedReturnSections((current) => {
      const next = new Set(current)
      if (next.has(sectionId)) next.delete(sectionId)
      else next.add(sectionId)
      return next
    })
  }, [])

  const isSelectionScopeFullySelected = useCallback(
    (ids: number[] = []) => {
      const normalized = normalizeFiniteIds(ids)
      return normalized.length > 0 && countSelectedIds(normalized, selectedIds) === normalized.length
    },
    [selectedIds],
  )

  const isSelectionScopePartiallySelected = useCallback(
    (ids: number[] = []) => {
      const normalized = normalizeFiniteIds(ids)
      const selectedCount = countSelectedIds(normalized, selectedIds)
      return selectedCount > 0 && selectedCount < normalized.length
    },
    [selectedIds],
  )

  // Export in steps (shared/ExportStepsDialog). "All matching" and "Selected" are the rows this page holds; the statements read the COMPLETE
  // period from GET /api/returns/export in verified cursor pages (api/returnsStatementApi.ts) and hand it over only when the server proves
  // nothing moved while it was read. A list cut at the server's limit is named as the newest rows, never as all of them.
  const exportScope = JSON.stringify([user, isActive, canViewReturns, canExportReturns, canViewCosts, scope, returnsDateRange, debouncedSearch, typeFilter])
  const exportScopeRef = useRef(exportScope)
  exportScopeRef.current = exportScope
  const [exportOpen, setExportOpen] = useState<string | null>(null)
  useEffect(() => { setExportOpen(null) }, [exportScope])

  const exportChangedText = tr('returns_export_changed', 'The returns changed. Try again.')
  const mayExport = (openedScope: string | null): boolean => (
    canRef.current('returns', 'export') && canViewReturnsRef.current && exportScopeRef.current === openedScope
  )
  const canExportNow = (): boolean => mayExport(exportOpen)

  const readHeldRows = (held: ReturnRow[], whole: boolean) => async () => (
    { rows: exportReturnRows(held, tr, canViewCosts, fmtUSD, fmtKHR), total: held.length, stopped: !whole }
  )

  const readStatement = (type: string | null) => async ({ range, signal, onProgress }: ExportRequest) => {
    const authorities = ['returns', 'sales', 'products', 'customers'].map(captureActorReadScope)
    const assertCurrent = () => { for (const authority of authorities) assertActorReadScope(authority) }
    const assertAllowed = () => {
      assertCurrent()
      if (signal.aborted || !mayExport(exportOpen)) throw new DOMException('Return export cancelled or authority changed', 'AbortError')
    }
    try {
      assertAllowed()
      const { loadReturnStatement } = await import('../../api/returnsStatementApi.ts')
      assertAllowed()
      const complete = await loadReturnStatement<ReturnRow & { id: number }>(range as ReturnsStatementRange, {
        scope, ...(debouncedSearch.trim() ? { search: debouncedSearch.trim() } : {}), ...(type ? { type } : {}),
      }, { signal, assertAllowed, onProgress })
      assertAllowed()
      // These rows alone stop being savable once what they were read from changes on this device; another read starts clean.
      const stillCurrent = (): boolean => {
        try { assertCurrent(); return true } catch { notify(exportChangedText, 'error'); return false }
      }
      return { rows: exportReturnRows(complete.rows, tr, canViewCosts, fmtUSD, fmtKHR), total: complete.rows.length, stopped: false, stillCurrent }
    } catch (error) {
      if (error instanceof RangeError) throw new Error(tr('returns_export_dates_limit', 'Choose dates covering at most one year.'))
      if ((error as { name?: unknown } | null)?.name === 'AbortError') throw new Error(exportChangedText)
      throw error
    }
  }

  const listCapped = rows.length >= RETURNS_LIST_LIMIT
  const cappedText = tr('returns_list_capped', 'Showing the newest 1,000 returns. Choose a shorter time to see the rest.')

  const exportSources = (): ExportSource[] => {
    const scopeName = scope === SUPPLIER_SCOPE ? tr('supplier_returns', 'Supplier Returns') : tr('customer_returns', 'Customer Returns')
    const typeNames = parseMultiValues(typeFilter).map((id) => typeOptions.find(([key]) => key === id)?.[1] || id).join(', ')
    const searched = debouncedSearch.trim() ? `"${debouncedSearch.trim()}"` : ''
    const filterText = [scopeName, exportRangeText(returnsDateRange) || tr('rpt_all_dates', 'All dates'), typeNames, searched].filter(Boolean).join(' · ')
    const datesNote = returnsStatementRangeOrDefault(returnsDateRange, todayStr()).defaulted
      ? tr('returns_export_dates_reset', 'The page dates are not one period of at most one year. Check the dates here.')
      : tr('returns_export_dates_note', 'Every return of the chosen dates, at most one year.')
    const statementDetail = [datesNote, searched].filter(Boolean).join(' · ')
    const rowsAreCurrent = !loading && loadedQuery === JSON.stringify([scope, debouncedSearch, returnsDateRange])
    // Each choice has its own file name; only the whole period of one scope is named by the scope alone.
    const fileStart = `returns-${scope}`
    const searchPart = searched ? '-search' : ''
    return [
      {
        id: 'all',
        label: listCapped ? tr('returns_export_newest', 'Newest 1,000 only') : tr('export_all_matching', 'All matching'),
        detail: listCapped ? `${cappedText} ${filterText}` : filterText,
        count: allVisibleReturns.length,
        fileName: `${fileStart}-${listCapped ? 'newest-1000' : 'matching'}`,
        fileRange: returnsDateRange,
        load: readHeldRows(allVisibleReturns, rowsAreCurrent),
      },
      ...(selectedReturns.length ? [{ id: 'selected', label: tr('selected', 'Selected'), count: selectedReturns.length, fileName: `${fileStart}-selected`, load: readHeldRows(selectedReturns, true) }] : []),
      ...(typeNames ? [{ id: 'type', label: `${scopeName} · ${typeNames}`, detail: statementDetail, dated: true, fileName: `${fileStart}-${parseMultiValues(typeFilter).join('-')}${searchPart}`, load: readStatement(typeFilter) }] : []),
      { id: 'statement', label: scopeName, detail: statementDetail, dated: true, fileName: `${fileStart}${searchPart}`, load: readStatement(null) },
    ]
  }

  const filterSections = useMemo(() => {
    if (!isReturnsFilterMenuOpen) return []
    return [
      {
        id: 'scope',
        label: tr('scope', 'Scope'),
        options: [
          { id: CUSTOMER_SCOPE, label: tr('customer_returns', 'Customer Returns'), active: scope === CUSTOMER_SCOPE, onClick: () => setScope(CUSTOMER_SCOPE) },
          { id: SUPPLIER_SCOPE, label: tr('supplier_returns', 'Supplier Returns'), active: scope === SUPPLIER_SCOPE, onClick: () => setScope(SUPPLIER_SCOPE) },
        ],
      },
      {
        id: 'type',
        label: tr('type', 'Type'),
        options: [
          { id: 'all', label: tr('all_types', 'All types'), active: typeFilter === 'all', onClick: () => setTypeFilter('all') },
          ...typeOptions.map(([id, label]) => ({
            id,
            label,
            active: isMultiActive(typeFilter, id),
            onClick: () => setTypeFilter(toggleMultiValue(typeFilter, id)),
          })),
        ],
      },
      {
        id: 'grouping',
        label: tr('group_by', 'Group by'),
        options: [
          { id: 'time', label: tr('group_by_time', 'Time only'), active: returnGroupMode === 'time', onClick: () => setReturnGroupMode('time') },
          { id: 'time-action', label: tr('group_by_time_action', 'Time + type'), active: returnGroupMode === 'time+action', onClick: () => setReturnGroupMode('time+action') },
        ],
      },
      {
        id: 'sort',
        label: tr('sort', 'Sort', 'តម្រៀប'),
        options: returnSortFields.flatMap((field) => {
          const descendingLabel = field.id === 'date'
            ? tr('sort_newest_first', 'Newest first', 'ថ្មីៗមុន')
            : field.kind === 'text'
              ? `${field.label}: Z → A`
              : `${field.label}: ${isKhmer ? 'ច្រើន → តិច' : 'high → low'}`
          const ascendingLabel = field.id === 'date'
            ? tr('sort_oldest_first', 'Oldest first', 'ចាស់ៗមុន')
            : field.kind === 'text'
              ? `${field.label}: A → Z`
              : `${field.label}: ${isKhmer ? 'តិច → ច្រើន' : 'low → high'}`
          return [
            { id: `${field.id}-desc`, label: descendingLabel, active: returnSortSpec.field === field.id && returnSortSpec.direction === 'desc', onClick: () => setReturnSortSpec({ field: field.id, direction: 'desc' }) },
            { id: `${field.id}-asc`, label: ascendingLabel, active: returnSortSpec.field === field.id && returnSortSpec.direction === 'asc', onClick: () => setReturnSortSpec({ field: field.id, direction: 'asc' }) },
          ]
        }),
      },
      // The period filter is gone from this menu: the Start→End range row above
      // the search bar (stripRange) is the single date scope now and drives the
      // list directly, so a second date control here would only disagree.
    ]
  }, [isKhmer, isReturnsFilterMenuOpen, returnGroupMode, returnSortFields, returnSortSpec, scope, tr, typeFilter, typeOptions])

  // Scope (customer vs supplier) is a VIEW, not a filter: it's a mandatory
  // one-of-two with no neutral "all", so being on the supplier view must
  // not light up "Filters (1)" -- and Clear must not teleport the user
  // back to the customer view (see FilterMenu onClear below).
  const activeFilterCount = useMemo(
    () => countActiveFlags([
      typeFilter !== 'all',
      returnGroupMode !== 'time',
      returnSortSpec.field !== 'date' || returnSortSpec.direction !== 'desc',
    ]),
    [returnGroupMode, returnSortSpec.direction, returnSortSpec.field, typeFilter],
  )
  const showReturnActionGroups = returnGroupMode === 'time+action'

  const renderAmount = (ret: ReturnRow): ReactNode => {
    const retScope = normalizeScope(ret.return_scope)
    if (retScope === SUPPLIER_SCOPE) {
      if (!canViewCosts) return null
      return (
        <div className="text-right">
          <div className="font-semibold text-emerald-600 dark:text-emerald-400">{supplierMoney(ret.supplier_compensation_usd, 'usd')} · {supplierMoney(ret.supplier_compensation_khr, 'khr')}</div>
          <div className="text-xs text-rose-500">{tr('business_loss', 'Business loss')}: {supplierMoney(ret.supplier_loss_usd, 'usd')} · {supplierMoney(ret.supplier_loss_khr, 'khr')}</div>
        </div>
      )
    }
    const paidWith = refundMethodNames(storedRefundParts(ret.refund_payments))
    return (
      <div className="text-right">
        <div className="font-semibold text-gray-900 dark:text-white">{fmtUSD(ret.total_refund_usd || 0)}</div>
        {paidWith ? <div data-return-paid-with="" className="text-xs text-gray-500 dark:text-gray-400">{paidWith}</div> : null}
      </div>
    )
  }

  if (loadError && !loading && !rows.length) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-4 p-8">
        <div className="text-4xl">!</div>
        <p role="alert" className={`${loadErrorClass(loadError)} text-center`}>{loadError}</p>
        <button type="button" onClick={() => loadReturns(false)} className="btn-primary">
          {t('retry') || 'Retry'}
        </button>
      </div>
    )
  }

  const returnsPager = (
    <PaginationControls compact rangeAsPageSize compactCentered page={returnPage} pageSize={returnPageSize} totalItems={allVisibleReturns.length} label={tr('returns_count', 'returns')} t={t} onPageChange={setReturnPage} onPageSizeChange={(size) => { setReturnPageSize(size); setReturnPage(1) }} />
  )
  return (
    <div className={`${embedded ? '' : 'page-scroll '}flex flex-col p-3 sm:p-6`}>
      {activePendingHistoryRequest ? (
        <div data-needs-reconciliation={activePendingHistoryRequest.needsReconciliation || undefined} className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100">
          <span className="min-w-0 flex-1"><Sentences text={activePendingHistoryRequest.needsReconciliation
            ? tr('sale_bulk_discard_warning', 'Discard this retry? The previous change may already have succeeded. Check sales and history before starting another request.')
            : tr('sale_bulk_pending', 'A previous request has an unknown outcome. Retry the original request or discard it before starting another.')} /></span>
          <button type="button" className="btn-secondary" disabled={historyRestoreSaving} onClick={() => {
            void retryPendingReturnHistoryRequest()
              .catch((error) => notify(String((error as { message?: unknown })?.message || error), 'error'))
          }}>{tr('retry_original_request', 'Retry original request')}</button>
          <button type="button" className="btn-secondary" disabled={historyRestoreSaving} onClick={() => {
            const entityId = activePendingHistoryRequest.entityId
            void confirmDiscardRetry(tr('sale_bulk_discard_warning', 'Discard this retry? The previous change may already have succeeded. Check sales and history before starting another request.')).then((confirmed) => {
              if (!confirmed) return
              try { savePendingHistoryRequest(entityId, null) }
              catch (error) { notify(String((error as { message?: unknown })?.message || error), 'error') }
            })
          }}>{tr('discard_retry', 'Discard retry')}</button>
        </div>
      ) : null}
      {canBulkReturns && pendingBulkRequest ? (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100">
          <span className="min-w-0 flex-1"><Sentences text={tr('return_bulk_pending', 'A previous bulk action has an unknown outcome. Retry that exact request or discard it after checking Returns and History.', 'សកម្មភាពជាក្រុមមុនមានលទ្ធផលមិនទាន់ច្បាស់។ សូមសាកល្បងសំណើដដែលឡើងវិញ ឬបោះបង់បន្ទាប់ពីពិនិត្យការប្រគល់មកវិញ និងប្រវត្តិ។')} /></span>
          <button type="button" className="btn-secondary" disabled={bulkActionSaving} onClick={() => { void applyBulkAction(pendingBulkRequest).catch(() => {}) }}>{tr('retry_original_request', 'Retry original request', 'សាកល្បងសំណើដើមឡើងវិញ')}</button>
          <button type="button" className="btn-secondary" onClick={() => {
            void confirmDiscardRetry(tr('discard_bulk_retry_warning', 'Discard this retry? The previous action may already have succeeded. Check Returns and History first.', 'បោះបង់ការសាកល្បងនេះ? សកម្មភាពមុនអាចបានជោគជ័យរួចហើយ។ សូមពិនិត្យការប្រគល់មកវិញ និងប្រវត្តិជាមុន។')).then((confirmed) => { if (confirmed) savePendingBulkRequest(null) })
          }} disabled={bulkActionSaving}>{tr('discard_retry', 'Discard retry', 'បោះបង់ការសាកល្បង')}</button>
        </div>
      ) : null}
      {canBulkReturns && selectedReturns.length > 0 ? (
        <div className="bulk-toolbar mb-3 flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-sm">
          <span className="rounded-md bg-blue-100 px-2.5 py-1 text-xs font-semibold text-blue-700 dark:bg-blue-900/40 dark:text-blue-200">{selectedReturns.length} {tr('selected', 'Selected')}</span>
          <button type="button" className="btn-secondary px-3 py-1 text-xs" disabled={!!pendingBulkRequest || selectedReturns.length > RETURN_BULK_LIMIT} onClick={() => setBulkActionSnapshot({ rows: selectedReturns.map((row) => ({ ...row })), scope })}>{tr('change_selected', 'Change selected', 'កែប្រែការជ្រើសរើស')}</button>
          {canConvertLegacy && selectedReturns.some(isLegacyReturnOnExactSale) ? (
            <button type="button" className={toolbarIconButtonClassName} disabled={legacyConvert.busy || selectedReturns.length > RETURN_BULK_LIMIT}
              onClick={() => { void legacyConvert.startConvert(selectedReturns.filter(isLegacyReturnOnExactSale).map((row) => Number(row.id))) }}
              aria-label={tr('return_convert_title', 'Update money details')} title={tr('return_convert_title', 'Update money details')}>
              <RefreshCcw className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : null}
          {selectedReturns.length > RETURN_BULK_LIMIT ? <span className="ui-error-field">{tr('return_bulk_limit', `Select at most ${RETURN_BULK_LIMIT} returns.`, `ជ្រើសរើសការត្រឡប់មិនលើស ${RETURN_BULK_LIMIT}។`)}</span> : null}
          <button type="button" className="ml-auto text-xs font-medium text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200" onClick={() => setSelectedIds(new Set())}>
            {tr('clear', 'Clear')}
          </button>
        </div>
      ) : null}

      {/* The foldable stats strip (shared StatsStrip, the app-wide stats
          pattern) replaces the per-scope tile grids: range-scoped mini
          cards (default today) whose folds carry the by-type / by-reason
          breakdowns from /api/returns/report. Type filtering stayed where
          it also already lived — the Filters menu's type section. */}
      <StatsStrip
        className="mb-3"
        cards={stripCards}
        loading={stripLoading}
        t={t}
        range={stripRange}
        onRangeChange={setStripRange}
        showTime
        continuous
        showPresets
        iconOnly
        compactRange
        // Export moves to the mobile title bar on a phone; History stays in this row. Add Return sits by the pager.
        rangeActions={(
          <>
            {canExportReturns ? (
              <SectionExportAction>
                <button type="button" className={toolbarIconButtonClassName} onClick={() => setExportOpen(exportScope)} aria-label={tr('export', 'Export')} title={tr('export', 'Export')} aria-haspopup="dialog">
                  <Download className="h-4 w-4" aria-hidden="true" />
                </button>
              </SectionExportAction>
            ) : null}
            <ActionHistoryBar history={actionHistory as unknown as ActionHistoryBarHistory} t={t} align="right" className="h-8 w-8 shrink-0" dense />
          </>
        )}
      />

      {/* Search + filter pin to the top of the page's scroll container while
          scrolling -- same `sticky top-2` treatment as Products/Inventory/
          Sales (Aug 11 2026 UI-polish request; this page was flagged as
          sharing the pattern but not yet wrapped). Returns has no top-level
          select-all/bulk-action row at this spot to include -- selection
          lives per-section inside ReturnsListSurface, and the "N selected"
          banner above the stat cards already has its own fixed position
          above them -- so only the search+filter row needs the wrapper. */}
      <div className="sticky top-2 z-30 -mx-1 bg-gray-50 pb-2 dark:bg-gray-900 sm:mx-0">
        <div className="flex min-w-0 flex-nowrap items-center gap-2">
          <SearchInput
            id="returns-search"
            inputRef={searchInputRef}
            name="returns_search"
            value={search}
            onChange={setSearch}
            className="min-w-0 flex-1"
            placeholder={tr('search_returns_placeholder', 'Search divide by comma, any order: return ID, return number, receipt, customer, product name, barcode/sku, brand')}
          />
          {/* Placeholder above already advertises barcode/sku as a
              searchable field -- same capability Products.tsx/Inventory.tsx/
              POS.tsx expose a camera-scan shortcut for. Added here (and to
              Sales.tsx) to match; same onDetected={setSearch} wiring. */}
          <ScanSearchButton onDetected={setSearch} t={(key: string) => t(key) || key} />
          <FilterMenu
            label={tr('filters', 'Filters')}
            activeCount={activeFilterCount}
            sections={filterSections}
            onOpenChange={setIsReturnsFilterMenuOpen}
            onClear={() => {
              setTypeFilter('all')
              setReturnGroupMode('time')
              setReturnSortSpec({ field: 'date', direction: 'desc' })
            }}
            compact
          />
        </div>
      </div>

      {/* Shift and Reasons, the pager on the centre line, Add return. Narrow, the pager takes its own line below; the word of Reasons goes first. */}
      <div className="mb-3">
        <ToolbarPagerRow
          oneLineFrom="sm"
          onePage={allVisibleReturns.length <= returnPageSize}
          leading={(
            <div className="flex min-w-0 items-center gap-1">
              <ShiftHistoryModal
                label={<><History className="h-4 w-4 shrink-0" aria-hidden="true" /><span>{tr('shift_code', 'Shift')}</span></>}
                buttonClassName="btn-secondary inline-flex h-10 min-h-10 min-w-10 shrink-0 items-center justify-center gap-1 px-2 py-0 text-xs"
              />
              {canEditReturn ? (
                <button type="button" className="btn-secondary inline-flex h-10 min-h-10 min-w-10 shrink-0 items-center justify-center gap-1 px-2 py-0 text-xs" onClick={() => setShowReasonManager(true)} aria-label={tr('manage_return_reasons', 'Manage return reasons')} title={tr('manage_return_reasons', 'Manage return reasons')}>
                  <Tags className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="max-[389px]:hidden">{tr('reasons', 'Reasons')}</span>
                </button>
              ) : null}
            </div>
          )}
          // POST /api/returns and POST /api/returns/supplier both refuse a role without returns:add (403), so the create
          // buttons are not drawn for it; the supplier one also needs the cost rights, which are administrator only (canPriceSupplierReturn).
          trailing={!canAddReturn ? null : scope === SUPPLIER_SCOPE ? (
            <button disabled={!canPriceSupplierReturn} onClick={() => setShowSupplierForm(true)} className="btn-primary inline-flex h-10 min-h-10 shrink-0 items-center justify-center gap-1 whitespace-nowrap px-3 py-0 text-xs" aria-label={tr('add_supplier_return', 'Add Supplier Return')} title={tr('add_supplier_return', 'Add Supplier Return')}>
              <ReturnPlusIcon className="h-4 w-4 shrink-0" />
              <span>{tr('supplier_return', 'Supplier Return').replace(/^ការ/u, '')}</span>
            </button>
          ) : (
            <button onClick={() => setShowCustomerForm(true)} className="btn-primary inline-flex h-10 min-h-10 shrink-0 items-center justify-center gap-1 whitespace-nowrap px-3 py-0 text-xs" aria-label={tr('add_return', 'Add Return')} title={tr('add_return', 'Add Return')}>
              <ReturnPlusIcon className="h-4 w-4 shrink-0" />
              <span>{tr('return', 'Return').replace(/^ការ/u, '')}</span>
            </button>
          )}
        >
          <TopPager>{returnsPager}</TopPager>
        </ToolbarPagerRow>
      </div>
      {listCapped ? (
        <p data-returns-capped="" role="status" className="mb-2 text-center text-xs font-medium leading-relaxed text-amber-800 dark:text-amber-200">{cappedText}</p>
      ) : null}
      <ReturnsListSurface
        openReturnId={detailRet?.id}
        collapsedReturnSections={collapsedReturnSections}
        filtered={filtered as ReturnsListSurfaceProps['filtered']}
        fmtTime={fmtClock24}
        isSelectionScopeFullySelected={isSelectionScopeFullySelected}
        isSelectionScopePartiallySelected={isSelectionScopePartiallySelected}
        loading={loading}
        normalizeScope={normalizeScope}
        renderAmount={renderAmount as ReturnsListSurfaceProps['renderAmount']}
        isCountedReturn={isCountedReturn as ReturnsListSurfaceProps['isCountedReturn']}
        returnSections={returnSections as ReturnsListSurfaceProps['returnSections']}
        scope={scope}
        selectAllRef={selectAllRef as ReturnsListSurfaceProps['selectAllRef']}
        selectedIds={selectedIds}
        selectionEnabled={canBulkReturns}
        selectionModeActive={selectionModeActive}
        getReturnLongPressState={getReturnLongPressState}
        setDetailRet={(ret) => { void openReturnDetail(ret as ReturnRow) }}
        onConvertLegacy={canConvertLegacy ? (id) => { void legacyConvert.startConvert([id]) } : undefined}
        showReturnActionGroups={showReturnActionGroups}
        SUPPLIER_SCOPE={SUPPLIER_SCOPE}
        t={t}
        toggleReturnSection={toggleReturnSection}
        toggleSelected={toggleSelected}
        toggleSelectAll={toggleSelectAll}
        toggleSelectionScope={toggleSelectionScope}
        tr={tr}
        visibleIds={visibleIds}
      />

      <div className="mt-3 flex justify-center">
        {returnsPager}
      </div>

      {canExportReturns && canViewReturns && exportOpen === exportScope ? (
        <Suspense fallback={null}>
          <ExportStepsDialog
            title={t('export_options_title') || 'Export options'}
            fileBaseName={`returns-${scope}`}
            sources={exportSources()}
            columns={RETURN_EXPORT_KEYS.filter(key => canViewCosts || !/^(Compensation|Business_Loss)_/.test(key)).map((key) => ({ key, label: returnColumnLabel(key, tr) }))}
            rememberKey="returns"
            pageRange={returnsStatementRangeOrDefault(returnsDateRange, todayStr()).range}
            showTime
            continuous
            t={t}
            notify={notify}
            canExport={canExportNow}
            onClose={() => setExportOpen(null)}
          />
        </Suspense>
      ) : null}

      {detailRet ? (
        <Suspense fallback={null}>
          <ReturnDetailModal
            key={String(detailRet.id)}
            ret={detailRet}
            onClose={closeReturnDetail}
            onMinimize={() => minimizeReturnDetail(detailRet)}
            onEdit={canEditReturn && normalizeScope(detailRet.return_scope) === CUSTOMER_SCOPE && (detailRet.status || 'completed') !== 'cancelled' ? () => handleOpenEdit(detailRet) : undefined}
            onFinishCancel={canBulkReturns && !pendingBulkRequest ? () => { closeReturnDetail(); setBulkActionSnapshot({ rows: [detailRet], scope: CUSTOMER_SCOPE }) } : undefined}
            onOpenRecords={() => setRecordsRet(detailRet)}
            fmtUSD={fmtUSD}
            fmtKHR={fmtKHR}
          />
        </Suspense>
      ) : null}

      {/* The return's records. Same float, same change table and same closed
          value states as the sale's -- one component, one place a Before/After
          column can go wrong. It is a READ: reaching this page already
          required returns:view, and the Worker gates GET /:id/records on the
          same tier. */}
      {recordsRet ? (
        <Suspense fallback={null}>
          <RecordsFloat
            title={recordsRet.return_number
              ? `${t('record_history') || 'Records'} · ${recordsRet.return_number}`
              : (t('record_history') || 'Records')}
            recordKey={`return:${recordsRet.id}`}
            load={() => fetchReturnRecords(recordsRet.id as number | string)}
            adapter={RETURN_RECORDS_ADAPTER}
            canViewCosts={canViewAcquisitionCosts(user)}
            onClose={() => setRecordsRet(null)}
            t={t}
            fmtUSD={fmtUSD}
            fmtKHR={fmtKHR}
          />
        </Suspense>
      ) : null}

      {editRet ? (
        <Suspense fallback={null}>
          <EditReturnModal
            key={`${editRet.id}:${editRet.updated_at ?? ''}`}
            ret={editRet}
            onReloadLatest={() => { void handleOpenEdit(editRet) }}
            onLegacyConverted={afterLegacyConvert}
            onClose={() => setEditRet(null)}
            onSuccess={(result) => handleReturnMutationSuccess({
              kind: 'edit',
              result: result as ReturnRow,
              previousSnapshot: editRet,
            })}
            fmtUSD={fmtUSD}
            notify={notify}
          />
        </Suspense>
      ) : null}

      {editLoadFailure ? (
        <Modal
          title={`${tr('edit_return', 'Edit Return')}${editLoadFailure.return_number ? ` · ${editLoadFailure.return_number}` : ''}`}
          onClose={() => setEditLoadFailure(null)}
          size="sm"
          keyboard
          unsavedChanges="read-only"
        >
          <div data-return-edit-load-failure="">
            <p role="alert" className="ui-error">
              <Sentences text={tr('return_edit_load_failed', 'The lines of this return could not be loaded, so it cannot be edited yet. Nothing was changed.')} />
            </p>
            <div className="mt-4 flex justify-end">
              <button type="button" className="btn-primary inline-flex items-center gap-1.5 text-sm" onClick={() => { void handleOpenEdit(editLoadFailure) }}>
                <RotateCcw className="h-4 w-4" /> {tr('retry', 'Retry')}
              </button>
            </div>
          </div>
        </Modal>
      ) : null}

      {showCustomerForm ? (
        <Suspense fallback={null}>
          <NewReturnModal
            onClose={() => setShowCustomerForm(false)}
            onSuccess={(result) => handleReturnMutationSuccess({ kind: 'create', result: result as ReturnRow })}
            fmtUSD={fmtUSD}
            notify={notify}
          />
        </Suspense>
      ) : null}

      {showSupplierForm && canPriceSupplierReturn ? (
        <Suspense fallback={null}>
          <NewSupplierReturnModal
            onClose={() => setShowSupplierForm(false)}
            onSuccess={(result) => handleReturnMutationSuccess({ kind: 'supplier-create', result: result as ReturnRow })}
            notify={notify}
            fmtUSD={fmtUSD}
            fmtKHR={fmtKHR}
          />
        </Suspense>
      ) : null}

      {showReasonManager ? (
        <Suspense fallback={null}>
          <ReturnReasonManagerModal
            onClose={() => setShowReasonManager(false)}
            onChanged={() => { void loadReturns(true) }}
            notify={notify}
            t={t}
            tr={tr}
          />
        </Suspense>
      ) : null}
      {canBulkReturns && bulkActionSnapshot?.rows.length ? (
        <Suspense fallback={null}>
          <ReturnsBulkActionModal
            rows={bulkActionSnapshot.rows}
            scope={bulkActionSnapshot.scope}
            tr={tr}
            fmtUSD={fmtUSD}
            fmtKHR={fmtKHR}
            t={t}
            paymentSettings={settings}
            loadOutstanding={loadReplacementOutstanding}
            takeBack={takeBackReplacementLines}
            validateTakeBack={validateReplacementLines}
            onCheck={checkBulkAction}
            canTakeBack={canAddReturn}
            onClose={() => setBulkActionSnapshot(null)}
            onApply={applyBulkAction}
          />
        </Suspense>
      ) : null}
      {confirmDialog}
      {legacyConvert.dialog}
    </div>
  )
}
