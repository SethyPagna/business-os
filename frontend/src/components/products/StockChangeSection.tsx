import HiddenColumns from '../shared/HiddenColumns.tsx'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { supplierDisplay } from '../../utils/supplierDisplay.ts'
import { useApp } from '../../AppContext'
import { canEditAcquisitionCosts, canViewAcquisitionCosts } from '../../utils/acquisitionCostAccess.ts'
import { canViewSupplier } from '../../utils/supplierAccess.ts'
import { getStockLedger, getStockLedgerMovementBalance } from '../../api/productReadTransport.ts'
import { StockLedgerPager, walkLedgerForExport } from './stockLedgerPaging.ts'
import { revertStockMovement, editStockMovementReason } from '../../api/inventoryWriteTransport.ts'
import { getStockMovementRevertPreview, undoActionHistory, redoActionHistory, type LaterOpenSet, type StockMovementRevertPreview, type StockRevertEffect } from '../../api/actionHistoryTransport.ts'
import { stockRevertErrorText } from '../../utils/stockRevertError.ts'
import { laterSetLabel, laterSetsWarningFrame, revertEffectLine } from '../../utils/stockRevertPreview.ts'
import {
  STOCK_IN_SESSIONS_ANCHOR, STOCK_RECORD_FOCUS_EVENT, queueStockInLineFocus, stockInCorrectionLineId, stockRefusalInfo, takeStockRecordFocus,
  type StockRefusalInfo,
} from '../../utils/stockRefusal.ts'
import StockRefusalLine from '../shared/StockRefusalLine.tsx'

// The one Stock Session float, opened by the header Adjust and by resuming a
// failed attempt; lazy so it loads only when opened.
const FastStockInModal = lazy(() => import('../inventory/FastStockInModal'))
// The same window Returns > Supplier Returns opens.
const NewSupplierReturnModal = lazy(() => import('../returns/NewSupplierReturnModal'))
import type { StockMode } from '../inventory/FastStockInModal'
// The shared range step in front of an export -- defaults to this section's
// own Start → End range (user, Aug 31: "do the date range for all the
// exports").
const ExportRangeDialog = lazy(() => import('../shared/ExportRangeDialog'))
import { movementColorClass, translateMovementRowType, translateMovementType } from '../inventory/movementGroups.ts'
import { movementImportId, movementReasonWords } from '../../utils/movementWords.ts'
// U-records: a ledger row's float shows the SAME balance block, from the SAME
// walk, as the Movements tab's record float -- branch line, then total.
import { MovementBalance } from '../inventory/MovementDetailFloat.tsx'
import type { DateTimeRange } from '../shared/DateTimeRangePicker'
import StatsRangeRow from '../shared/StatsRangeRow'
import ChipRail, { RailChip } from '../shared/kit/ChipRail.tsx'
import FilterMenu, { type FilterSection } from '../shared/FilterMenu'
import Modal from '../shared/Modal'
import ConfirmDialog from '../shared/ConfirmDialog.tsx'
import PaginationControls, { TopPager } from '../shared/PaginationControls'
import SearchInput from '../shared/SearchInput'
import ScanSearchButton from '../shared/ScanSearchButton'
import { useScannerWedge, type ScanOrigin } from '../shared/useScannerWedge.ts'
import InfoHint from '../shared/InfoHint'
import ProductNameRail from '../shared/ProductNameRail'
// N13: a receipt id is never truncated -- it is shown in full and copied in
// one tap, through the same component the Sale and Return detail modals use.
import CopyableId from '../shared/CopyableId.tsx'
import SavedReasonInput from '../inventory/SavedReasonInput.tsx'
import Pencil from 'lucide-react/dist/esm/icons/pencil.js'
import Undo2 from 'lucide-react/dist/esm/icons/undo-2.js'
import RotateCcw from 'lucide-react/dist/esm/icons/rotate-ccw.js'
import Trash2 from 'lucide-react/dist/esm/icons/trash-2.js'
import TriangleAlert from 'lucide-react/dist/esm/icons/alert-triangle.js'
import { todayStr } from '../../utils/dateHelpers.ts'
import { useDebouncedValue } from '../../utils/useDebouncedValue.ts'
import {
  FAST_STOCK_IN_RESTORE_HOST,
  RESTORE_WORK_EVENT,
  canRestoreMinimizedWork,
  markRestoreHandled,
  minimizeWork,
  peekPendingRestore,
  reparkDeniedRestore,
  type MinimizedWorkEntry,
} from '../../utils/minimizedWork.ts'
import { scopedWorkDraftKey } from '../../utils/workDrafts.ts'
import { stockSessionHasItems, stockSessionParkedMode } from '../../utils/stockSessionBusy.ts'
import { fmtDate, fmtClock24, fmtDateTime24 } from '../../utils/formatters'
import { batchDisplayLabel } from '../../utils/batchLabel.ts'
import { branchHistoryLabel } from '../../utils/branchScope.ts'
import { buildHistoryRowModel, formatHistoryReference, historyExportField } from '../../utils/historyRowModel.ts'
import {
  isRevertibleStockMovement,
  recordedMovementCosts,
  revertDisplayReason,
  revertsMovementId,
  showReceiptAccounting,
} from '../../utils/stockMovementDetail.ts'
import {
  browserStockStorage,
  dropFailedStockAttempt,
  emitFailedAttemptsChanged,
  readFailedStockAttempts,
  FAILED_ATTEMPTS_EVENT,
  stockFailureText,
  type FailedStockAttempt,
} from '../../utils/stockAdjustOutcome.ts'

// D1 (Part 415): the user's Stock Change ledger on the Products page --
// one row per recorded action over the EXISTING movement history, with the
// derived running balance (before -> after) the /stock-ledger kernel
// computes by walking back from current stock. Row click opens only that
// selected movement's details; unrelated product history stays in the ledger.
//
// Part 553 (this session): reworked to the two-column In / Out model the
// user asked for -- the "Adjustments" view is gone (its rows fold into In),
// the date-range + search row leads and every mini-section (view toggle,
// filters, the now-always-visible In-vs-Out stats) sits BELOW it, and blank
// times on legacy/imported rows are shown honestly instead of as a mystery
// "—" (their date now groups correctly; the time reads "no time recorded").

type LedgerRow = {
  id: number
  product_id: number
  product_name: string
  barcode: string | null
  unit: string | null
  brand?: string | null
  category?: string | null
  tag_label?: string | null
  branch_name: string | null
  movement_type: string
  quantity: number
  signed_quantity: number
  reason: string | null
  reference_id?: number | string | null
  // N13: the record this movement belongs to, resolved by the Worker
  // (cloudflare/src/lib/movementReference.ts). reference_id alone identifies
  // nothing to a person -- and which table it points at depends on the
  // movement type, which is why the client never derives this itself.
  reference_kind?: 'sale' | 'return' | null
  reference_label?: string | null
  unit_cost_usd?: number | null
  unit_cost_khr?: number | null
  total_cost_usd?: number | null
  total_cost_khr?: number | null
  user_name: string | null
  created_at: string
  ledger_bucket: 'in' | 'out'
  before_qty: number
  after_qty: number
  // 0084 (D2a): the ONE lot this movement touched, when attributable --
  // NULL for multi-lot spreads, legacy aggregate stock and pre-0084 rows.
  batch_id: number | null
  batch_lot_code: string | null
  batch_received_at: string | null
  batch_supplier_id: number | null
  batch_supplier_name: string | null
  batch_payment_status?: string | null
  batch_credit_due_date?: string | null
  batch_expiry_date?: string | null
  batch_unit_cost_usd?: number | null
  batch_received_cost_usd?: number | null
  batch_receipt_session_count?: number | null
  // REVERT-FIX F4: the row this Revert reverts, and the Revert that reverted
  // this row -- both from the immutable reference_id (Worker stockLedgerQuery).
  reverts_movement_id?: number | null
  reverted_by_movement_id?: number | null
  // 1 while the chain's latest Revert undoes this row; a Revert that was itself
  // reverted puts it back in the reports (owner, 1 Oct 2026).
  reverted_now?: number | null
}

// The row as the list and the detail show it: a Revert's reason loses the
// Worker's English "Revert of #N:" prefix, since its label and link say that.
function displayRow(row: LedgerRow): LedgerRow {
  return { ...row, reason: revertDisplayReason(row) || null }
}

type LedgerSummary = {
  inCount: number
  outCount: number
  inQty: number
  outQty: number
  total: number
}

type LedgerResponse = {
  items?: LedgerRow[]
  total?: number
  totalPages?: number
  summary?: LedgerSummary
}

// Part 553: two columns only. The old 'adjustments' view was removed (its
// rows fold into In); 'all' shows everything.
type LedgerView = 'all' | 'in' | 'out'

type Translate = (key: string) => string

const PAGE_SIZE = 25
// The CSV export asks for the biggest page and takes what the server gives (it caps a page by the plan); it stops at this many rows.
const EXPORT_PAGE_ASKED = 1000
const EXPORT_MAX_ROWS = 10_000

const EMPTY_SUMMARY: LedgerSummary = { inCount: 0, outCount: 0, inQty: 0, outQty: 0, total: 0 }

function tr(t: Translate, key: string, fallback: string): string {
  const value = t(key)
  return value && value !== key ? value : fallback
}

function signedLabel(row: LedgerRow): string {
  const sign = row.signed_quantity > 0 ? '+' : row.signed_quantity < 0 ? '−' : ''
  return `${sign}${Math.abs(row.signed_quantity)}`
}

// A bare "YYYY-MM-DD" stamp (a legacy/imported movement with no time of
// day). The DATE still renders -- normalizeTimestampInput now treats it as
// midnight so day-grouping works -- but its clock would be a fabricated
// 00:00/07:00, so the time slot honestly reads "no time recorded" instead.
function isDateOnlyStamp(raw: unknown): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(raw ?? '').trim())
}

function fmtQty(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString('en-US') : '0'
}

function fmtOptionalUsd(value: unknown): string {
  const amount = Number(value)
  if (!Number.isFinite(amount)) return '—'
  return `$${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function fmtOptionalKhr(value: unknown): string {
  const amount = Number(value)
  if (!Number.isFinite(amount)) return '—'
  return `${amount.toLocaleString('en-US', { maximumFractionDigits: 0 })}៛`
}

function recordedCostLabel(usd: number | null, khr: number | null, notRecorded: string): string {
  const values: string[] = []
  if (usd !== null) values.push(fmtOptionalUsd(usd))
  if (khr !== null) values.push(fmtOptionalKhr(khr))
  return values.length ? values.join(' · ') : notRecorded
}

type BranchOption = { id: number; name: string; isActive: boolean }

// The Stock Changes section's header-row actions, registered UP to Products.tsx
// so its "Adjust" menu and ledger export render on the page header row beside
// info/History/Manage (user, Aug 31) instead of in this section's body. The
// modals and the ledger's live filter state stay in this component -- only the
// trigger UI is lifted, via these stable callbacks.
type FastStockInResumeLine = {
  product: { id: number | string; name: string }
  quantity: number
  mode: StockMode
  batchId: number | null
  reason: string
}

export type StockChangeHeaderActions = {
  canAdjust: boolean
  // Opens the Stock Session; the header Adjust opens it in Add.
  openFastStockIn: (mode?: StockMode) => void
  runExport: () => void
}

type StockChangeSectionProps = {
  t: Translate
  // Called with the action set on mount (and whenever it changes), and with
  // null on unmount so Products.tsx can drop the header controls when this
  // section is not shown.
  onRegisterActions?: (actions: StockChangeHeaderActions | null) => void
}

function FastStockInRestoreCommit({ onCommit }: { onCommit: () => void }) {
  useEffect(() => { onCommit() }, [onCommit])
  return null
}

export default function StockChangeSection({ t, onRegisterActions }: StockChangeSectionProps) {
  // Row write actions (revert / edit reason) reuse the same app context the
  // rest of the Products page reads -- can() gates them exactly as the server
  // does (Inventory adjust access), notify() surfaces the result.
  const app = useApp() as {
    can: (section: string, action: string) => boolean
    notify: (message: string, type?: string) => void
    user?: { id?: string | number; username?: string } | null
    navigateTo?: (page: string, anchor?: string) => void
    fmtUSD: (value: unknown) => string
    fmtKHR: (value: unknown) => string
  }
  const canAdjust = app.can('inventory', 'adjust')
  const canViewCosts = canViewAcquisitionCosts(app.user)
  // Return to supplier, offered here as on the Returns page, to the same people (owner, 1 Jan 2027): POST /api/returns/supplier
  // asks for returns:add and the cost rights.
  const canReturnToSupplier = app.can('returns', 'add') && canViewCosts && canEditAcquisitionCosts(app.user)
  const [supplierReturnOpen, setSupplierReturnOpen] = useState(false)
  const [view, setView] = useState<LedgerView>('all')
  const [page, setPage] = useState(1)
  const [search, setSearch] = useState('')
  const debouncedSearch = useDebouncedValue(search, 350)
  // D2's ledger filters: branch + inclusive date range + supplier. The
  // supplier filter reads the movement's lot attribution (migration 0084's
  // movements.batch_id, stamped by every writer where ONE lot is truthfully
  // known); rows without an attributed lot are honestly excluded from a
  // supplier-filtered view, never guessed in.
  const [branchId, setBranchId] = useState(0)
  const [branches, setBranches] = useState<BranchOption[]>([])
  const [supplierId, setSupplierId] = useState(0)
  const [suppliers, setSuppliers] = useState<Array<{ id: number; name: string }>>([])
  const initialToday = todayStr()
  const [startDate, setStartDate] = useState(initialToday)
  const [endDate, setEndDate] = useState(initialToday)
  const [startTime, setStartTime] = useState('')
  const [endTime, setEndTime] = useState('')
  const [rows, setRows] = useState<LedgerRow[]>([])
  const [total, setTotal] = useState(0)
  const [summary, setSummary] = useState<LedgerSummary>(EMPTY_SUMMARY)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [detail, setDetail] = useState<LedgerRow | null>(null)
  // The open row's before -> after: one read per opened record, the same
  // walk and block as the Movements float (see MovementBalance), behind the
  // ledger's own products-OR-inventory gate -- the Movements route is
  // Inventory-only, and a Products-only user reads this ledger.
  const loadDetailBalance = useCallback((id: string | number) => getStockLedgerMovementBalance(id), [])
  // Row context actions on the open detail: an inline reason editor and a
  // two-step revert confirm. rowBusy blocks both while a write is in flight.
  const [rowBusy, setRowBusy] = useState(false)
  // Synchronous in-flight latch for Revert: rowBusy only disables the button
  // after a re-render, so a double tap inside one frame could send two
  // requests. The Worker refuses the second (H-stock 2); this stops sending it.
  const revertInFlightRef = useRef(false)
  const [editingReason, setEditingReason] = useState<string | null>(null)
  const [confirmRevert, setConfirmRevert] = useState(false)
  // REVERT-SET: the server's decision plus what it will do (effect) and the
  // later Sets it leaves applied, cleared together by every reset below.
  const [revertPreview, setRevertPreview] = useState<(StockMovementRevertPreview & { effect: StockRevertEffect | null; laterSets: LaterOpenSet[] }) | null>(null)
  // RET-D: WHY a Revert was refused and WHERE the blocking record is (utils/stockRefusal.ts).
  const [revertRefusal, setRevertRefusal] = useState<StockRefusalInfo | null>(null)
  const detailEpochRef = useRef(0)
  const previewInFlightRef = useRef<number | null>(null)
  const detailActorRef = useRef(app.user?.id ?? app.user?.username ?? null)
  detailActorRef.current = app.user?.id ?? app.user?.username ?? null
  useEffect(() => () => { detailEpochRef.current += 1 }, [])
  // U-records: the reason edit awaiting review in the shared ConfirmDialog
  // (never native confirm()), holding the recorded and the typed reason.
  const [reasonReview, setReasonReview] = useState<{ before: string; after: string } | null>(null)
  const [fastStockInOpen, setFastStockInOpen] = useState(false)
  const [fastStockInMode, setFastStockInMode] = useState<StockMode>('add')
  // A resumed failed attempt opens the session with its lines queued.
  const [fastStockInResume, setFastStockInResume] = useState<{ lines: FastStockInResumeLine[]; branchId: number | null; attemptId: string } | null>(null)
  const restoringFastStockInRef = useRef<MinimizedWorkEntry | null>(null)
  const [exportRange, setExportRange] = useState<DateTimeRange | null>(null)
  // Unsaved failed adjustments (user, Sep 3: "also show the failed in the
  // stock change as well"). These never reached the server -- inventory_
  // movements only records movements that committed, and no stock-action table
  // carries a 'failed' status -- so they are kept per user in localStorage and
  // listed here, above the committed ledger, until they are fixed or discarded.
  const failedStorage = useMemo(() => browserStockStorage(), [])
  const failedUserKey = app.user?.id ?? app.user?.username ?? null
  const [failedAttempts, setFailedAttempts] = useState<FailedStockAttempt[]>([])
  const requestRef = useRef(0)
  // Pages the list by cursor when the server does (read switch ledger_keyset): the total and summary come with page 1 and are kept, later pages ask for rows only,
  // and the page after the one on screen is read ahead once the person has paged forward. A server that pages by number is asked exactly as before.
  const pagerRef = useRef<StockLedgerPager<LedgerRow> | null>(null)
  if (!pagerRef.current) pagerRef.current = new StockLedgerPager<LedgerRow>(getStockLedger)
  const lastPageRef = useRef(1)
  const stockWorkflowOpen = fastStockInOpen || supplierReturnOpen
  // The scanner gun fills the ledger search the camera and the keyboard fill
  // (setSearch). While the Stock Session is open it is a dialog above this
  // section and takes the scans itself.
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  useScannerWedge({
    enabled: !stockWorkflowOpen,
    searchRef: searchInputRef,
    onScan: (code: string, origin: ScanOrigin) => {
      setSearch(code)
      if (origin === 'field') app.notify(tr(t, 'scan_moved_to_search', 'Barcode moved to search'), 'info')
    },
  })

  // A hardware scanner behaves like a keyboard. Blur and disable the ledger
  // search before opening an adjustment workflow so its barcode cannot be
  // typed into Stock Change History while the modal is taking over.
  const blurLedgerSearch = useCallback(() => {
    const activeElement = typeof document === 'undefined' ? null : document.activeElement
    if (activeElement instanceof HTMLElement) activeElement.blur()
  }, [])
  const openFastStockIn = useCallback((nextMode: StockMode = 'add') => {
    blurLedgerSearch()
    setFastStockInResume(null)
    setFastStockInMode(nextMode)
    setFastStockInOpen(true)
  }, [blurLedgerSearch])

  const restoreFastStockIn = useCallback((entry: MinimizedWorkEntry | null | undefined) => {
    if (!entry || entry.kind !== 'fast_stockin') return
    if (!canAdjust || !canRestoreMinimizedWork(entry, app.can)) {
      reparkDeniedRestore(entry)
      app.notify(tr(t, 'permission_denied', 'You no longer have permission for this action.'), 'error')
      return
    }
    if (restoringFastStockInRef.current?.key === entry.key) return
    restoringFastStockInRef.current = entry
    openFastStockIn(stockSessionParkedMode())
  }, [app, canAdjust, openFastStockIn, t])

  useEffect(() => {
    const onRestore = (event: Event) => {
      const detail = (event as CustomEvent<{ kind?: string; entry?: MinimizedWorkEntry }>).detail
      if (detail?.kind === 'fast_stockin') restoreFastStockIn(detail.entry)
    }
    window.addEventListener(RESTORE_WORK_EVENT, onRestore)
    restoreFastStockIn(peekPendingRestore('fast_stockin'))
    return () => window.removeEventListener(RESTORE_WORK_EVENT, onRestore)
  }, [restoreFastStockIn])

  const commitFastStockInRestore = useCallback(() => {
    const entry = restoringFastStockInRef.current
    if (!entry) return
    if (!canAdjust || !canRestoreMinimizedWork(entry, app.can)) {
      restoringFastStockInRef.current = null
      setFastStockInOpen(false)
      reparkDeniedRestore(entry)
      app.notify(tr(t, 'permission_denied', 'You no longer have permission for this action.'), 'error')
      return
    }
    restoringFastStockInRef.current = null
    markRestoreHandled('fast_stockin')
  }, [app, canAdjust, t])

  // `fresh`: after a write made here (a revert, a reason edit, a stock-in) or a Retry, what was read is dropped and the page is read again with its totals.
  const load = useCallback(async (options: { fresh?: boolean } = {}) => {
    const requestId = ++requestRef.current
    setLoading(true)
    try {
      const scope = {
        view,
        search: debouncedSearch || undefined,
        branchId: branchId || undefined,
        startDate: startDate || undefined,
        endDate: endDate || undefined,
        startTime: startTime || (endTime ? '00:00' : undefined),
        endTime: endTime || (startTime ? '23:59' : undefined),
        supplierId: supplierId || undefined,
      }
      const pager = pagerRef.current!
      const result = await pager.load(scope, page, PAGE_SIZE, options)
      if (requestRef.current !== requestId) return
      const movedForward = page > lastPageRef.current
      lastPageRef.current = page
      setRows(result.items)
      setTotal(result.total)
      setSummary(result.summary ? { ...EMPTY_SUMMARY, ...result.summary } : EMPTY_SUMMARY)
      setLoadError('')
      if (movedForward) void pager.prefetch(scope, page)
    } catch (error) {
      if (requestRef.current !== requestId) return
      setLoadError(error instanceof Error ? error.message : String(error))
    } finally {
      if (requestRef.current === requestId) setLoading(false)
    }
  }, [view, page, debouncedSearch, branchId, startDate, endDate, startTime, endTime, supplierId])

  useEffect(() => { void load() }, [load])
  useEffect(() => { setPage(1) }, [view, debouncedSearch, branchId, startDate, endDate, startTime, endTime, supplierId])

  // Keep the unsaved-failure list in step with whatever modal recorded it.
  useEffect(() => {
    const sync = () => setFailedAttempts(readFailedStockAttempts(failedStorage, failedUserKey))
    sync()
    if (typeof window === 'undefined') return
    window.addEventListener(FAILED_ATTEMPTS_EVENT, sync)
    return () => window.removeEventListener(FAILED_ATTEMPTS_EVENT, sync)
  }, [failedStorage, failedUserKey])

  const discardFailedAttempt = useCallback((attemptId: string) => {
    setFailedAttempts(dropFailedStockAttempt(failedStorage, failedUserKey, attemptId))
    emitFailedAttemptsChanged()
  }, [failedStorage, failedUserKey])

  // Reopen a failed attempt in its mode with its lines queued as Items. It
  // stays listed until that session writes; an open session with items of its
  // own reopens as it is (the float ignores new lines then).
  const resumeFailedAttempt = useCallback((attempt: FailedStockAttempt) => {
    const first = attempt.rows[0]
    if (!first) return
    const mode: StockMode = first.type === 'remove' || first.type === 'set' ? first.type : 'add'
    const lines = attempt.rows.flatMap((row) => (row.productId != null && (row.type === mode || (mode === 'add' && row.type !== 'remove' && row.type !== 'set'))
      ? [{
          product: { id: row.productId, name: row.productName },
          quantity: Number(row.quantity) || 0,
          mode,
          batchId: Number(row.batchId) > 0 ? Number(row.batchId) : null,
          reason: row.reason || '',
        }]
      : []))
    if (!lines.length) return
    blurLedgerSearch()
    setFastStockInResume(stockSessionHasItems() ? null : { lines, branchId: first.branchId ?? null, attemptId: attempt.id })
    setFastStockInMode(mode)
    setFastStockInOpen(true)
  }, [blurLedgerSearch])

  useEffect(() => {
    let cancelled = false
    import('../../api/branchTransport.ts')
      .then(({ getBranches }) => getBranches())
      .then((rows) => {
        if (cancelled || !Array.isArray(rows)) return
        setBranches(rows
          .filter((row): row is Record<string, unknown> => !!row && typeof row === 'object')
          .map((row) => ({ id: Number(row.id) || 0, name: String(row.name || ''), isActive: row.is_active === true || row.is_active === 1 }))
          .filter((row) => row.id > 0))
      })
      .catch(() => { /* filter row simply stays branch-less */ })
    // The shared cached name-only suppliers read every role may call (the
    // same loader the supplier pickers use).
    import('../shared/SupplierPickerField.tsx')
      .then(({ loadSupplierNames }) => loadSupplierNames())
      .then((rows) => { if (!cancelled) setSuppliers(rows) })
      .catch(() => { /* filter row simply stays supplier-less */ })
    return () => { cancelled = true }
  }, [])

  const openDetail = useCallback((row: LedgerRow) => {
    detailEpochRef.current += 1
    previewInFlightRef.current = null
    setRevertPreview(null)
    setRevertRefusal(null)
    setRowBusy(false)
    setDetail(row)
    setEditingReason(null)
    setConfirmRevert(false)
    setReasonReview(null)
  }, [])

  const closeDetail = useCallback(() => {
    detailEpochRef.current += 1
    previewInFlightRef.current = null
    setRevertPreview(null)
    setRevertRefusal(null)
    setRowBusy(false)
    setDetail(null); setEditingReason(null); setConfirmRevert(false); setReasonReview(null)
  }, [])

  // A Revert's "#N" link (and a reverted row's "Reverted by #N"): read that one
  // row through the same ledger kernel -- it may be on another page or outside
  // the filters -- and open its detail in place of this one.
  const openMovementById = useCallback(async (id: number) => {
    const epoch = detailEpochRef.current
    try {
      const response = await getStockLedger({ movementId: id, page: 1, pageSize: 1 }) as LedgerResponse
      if (detailEpochRef.current !== epoch) return
      const next = Array.isArray(response?.items) ? response.items[0] : undefined
      if (!next) throw new Error(tr(t, 'revert_err_movement_not_found', 'This change no longer exists. Refresh and try again.'))
      openDetail(next)
    } catch (error) {
      if (detailEpochRef.current === epoch) app.notify(error instanceof Error ? error.message : String(error), 'error')
    }
  }, [app, openDetail, t])

  useEffect(() => { closeDetail() }, [app.user?.id, app.user?.username, closeDetail])

  // RET-D: a refusal elsewhere (Stock-in Sessions) links here to the record
  // that blocked it. Declared after the reset above so the record it opens
  // is not closed again on the same mount.
  useEffect(() => {
    const consume = () => { const id = takeStockRecordFocus(); if (id) void openMovementById(id) }
    consume()
    window.addEventListener(STOCK_RECORD_FOCUS_EVENT, consume)
    return () => window.removeEventListener(STOCK_RECORD_FOCUS_EVENT, consume)
  }, [openMovementById])

  // N13: the ONE composition of "which record is this" -- "Sale 20260901-193100",
  // "Return RET-...". Defined once here and used by the desktop row, the mobile
  // card, the detail modal and the CSV export, so the four renderers of a
  // single ledger row cannot word it four ways. The receipt itself is the
  // server's answer (sales.receipt_number / returns.return_number); the free
  // text in `reason` -- including the old system's "004419@2026-09-01" -- is
  // never treated as a receipt number.
  const referenceWords = useMemo(() => ({
    sale: tr(t, 'sale', 'Sale'),
    return: tr(t, 'return', 'Return'),
  }), [t])
  const referenceText = useCallback(
    (row: LedgerRow): string => formatHistoryReference(buildHistoryRowModel(row).reference, referenceWords),
    [referenceWords],
  )

  // Ranged CSV export of the ledger, honoring the section's current search/
  // branch/supplier/view filters. Walks /stock-ledger pages (as many rows a page
  // as the server allows, 10,000 rows in all -- the page size is the server's
  // answer, so a plan with a smaller page only takes more pages) and says so
  // honestly if the range holds more.
  const runLedgerExport = useCallback(async (range: { startDate: string; endDate: string; startTime?: string; endTime?: string }) => {
    const { rows, grandTotal } = await walkLedgerForExport<LedgerRow>(getStockLedger, {
      view,
      search: debouncedSearch || undefined,
      branchId: branchId || undefined,
      startDate: range.startDate || undefined,
      endDate: range.endDate || undefined,
      startTime: range.startTime || (range.endTime ? '00:00' : undefined),
      endTime: range.endTime || (range.startTime ? '23:59' : undefined),
      supplierId: supplierId || undefined,
    }, EXPORT_PAGE_ASKED, EXPORT_MAX_ROWS)
    if (grandTotal > rows.length) {
      app.notify(tr(t, 'export_truncated', `Export capped at ${rows.length} of ${grandTotal} records — narrow the range for the rest.`), 'warning')
    }
    const { downloadCSV } = await import('../../utils/csv.ts')
    downloadCSV(`stock-changes-${range.startDate || 'all'}-${range.endDate || 'all'}.csv`, rows.map((row) => ({
      date: isDateOnlyStamp(row.created_at) ? fmtDate(row.created_at) : fmtDateTime24(row.created_at),
      product: row.product_name,
      barcode: historyExportField(row.barcode),
      branch: historyExportField(row.branch_name),
      type: revertsMovementId(row) != null ? 'revert' : row.movement_type,
      quantity: row.signed_quantity,
      before: row.before_qty,
      after: row.after_qty,
      batch: row.batch_id ? batchDisplayLabel({ id: row.batch_id, lot_code: row.batch_lot_code, received_at: row.batch_received_at }, tr(t, 'batch', 'Received date')) : '',
      ...(canViewSupplier(app.user) ? { supplier: historyExportField(row.batch_supplier_name) } : {}),
      // N13: the export carries the SAME columns the table shows. `receipt` is
      // the record a person recognises ("Sale 20260901-193100"); `reference`
      // stays as the raw stored id beside it, for the rows whose reference is
      // a stock-in session token rather than a receipt.
      receipt: historyExportField(referenceText(row)),
      reason: historyExportField(movementReasonWords(revertDisplayReason(row), t)),
      // A Revert names the row it reverts as "#N", never the raw revert:N token.
      reference: revertsMovementId(row) != null ? `#${revertsMovementId(row)}` : row.reference_id ?? '',
      reverted_by: row.reverted_by_movement_id ? `#${row.reverted_by_movement_id}` : '',
      unit: row.unit || '',
      category: row.category || '',
      brand: row.brand || '',
      tag: row.tag_label || '',
      user: historyExportField(row.user_name),
      ...(canViewCosts ? { unit_cost_usd: row.unit_cost_usd ?? row.batch_unit_cost_usd ?? '',
      unit_cost_khr: row.unit_cost_khr ?? '',
      total_cost_usd: row.total_cost_usd ?? row.batch_received_cost_usd ?? '',
      total_cost_khr: row.total_cost_khr ?? '' } : {}),
      batch_expiry: row.batch_expiry_date || '',
      payment_status: row.batch_payment_status || '',
      credit_due_date: row.batch_credit_due_date || '',
    })))
  }, [app, branchId, canViewCosts, debouncedSearch, referenceText, supplierId, t, view])

  const prepareRevert = useCallback(async () => {
    if (!detail || !canAdjust || rowBusy || previewInFlightRef.current !== null) return
    const epoch = detailEpochRef.current
    const actor = detailActorRef.current
    const isCurrent = () => detailEpochRef.current === epoch && detailActorRef.current === actor
    previewInFlightRef.current = epoch
    setRowBusy(true)
    try {
      const response = await getStockMovementRevertPreview(detail.id)
      if (!isCurrent()) return
      const preview = response?.revert
      if (!response?.success || !preview || preview.movementId !== detail.id
        || !['movement', 'stock_set', 'stock_session'].includes(preview.kind)
        || !Number.isSafeInteger(preview.lineCount) || preview.lineCount < 1
        || (preview.kind !== 'movement' && (!['undo', 'redo'].includes(String(preview.direction))
          || !Number.isSafeInteger(preview.expectedGeneration) || Number(preview.expectedGeneration) < 0
          || !Number.isSafeInteger(preview.historyId) || Number(preview.historyId) < 1
          || !(preview.operationId || preview.historyId)))) {
        throw new Error(tr(t, 'revert_failed', 'Revert failed'))
      }
      setRevertPreview({ ...preview, effect: response.effect ?? null, laterSets: Array.isArray(response.laterSets) ? response.laterSets : [] })
      setConfirmRevert(true)
    } catch (error) {
      if (isCurrent()) {
        app.notify(stockRevertErrorText(error, (key, fallback) => tr(t, key, fallback)), 'error')
        setRevertRefusal(stockRefusalInfo(error, (key, fallback) => tr(t, key, fallback)))
      }
    } finally {
      if (isCurrent()) {
        previewInFlightRef.current = null
        setRowBusy(false)
      }
    }
  }, [detail, canAdjust, rowBusy, app, t])

  // Revert: post the compensating counter-movement, then refresh the list (the
  // reverted row stays -- the ledger is append-only -- and the new counter-
  // movement appears). Close the detail so the person sees the updated list.
  const doRevert = useCallback(async () => {
    if (!detail || !canAdjust || !revertPreview || revertPreview.movementId !== detail.id || revertInFlightRef.current) return
    const epoch = detailEpochRef.current
    const actor = detailActorRef.current
    const isCurrent = () => detailEpochRef.current === epoch && detailActorRef.current === actor
    revertInFlightRef.current = true
    setRowBusy(true)
    try {
      const res = await (revertPreview.kind === 'movement'
        ? revertStockMovement(detail.id)
        : (revertPreview.direction === 'undo' ? undoActionHistory : redoActionHistory)(revertPreview.historyId!, {
          require_applied: true,
          expected_generation: revertPreview.expectedGeneration,
        })) as { success?: boolean; applied?: boolean; error?: string } | undefined
      if (res && res.success === false) throw Object.assign(new Error(res.error || tr(t, 'revert_failed', 'Revert failed')), { code: (res as { code?: string }).code })
      if (revertPreview.kind !== 'movement' && res?.applied !== true) throw new Error(tr(t, 'revert_failed', 'Revert failed'))
      if (!isCurrent()) return
      app.notify(tr(t, 'movement_reverted', 'Change reverted'))
      closeDetail()
      void load({ fresh: true })
    } catch (error) {
      if (isCurrent()) {
        app.notify(stockRevertErrorText(error, (key, fallback) => tr(t, key, fallback)), 'error')
        setRevertRefusal(stockRefusalInfo(error, (key, fallback) => tr(t, key, fallback)))
      }
    } finally {
      revertInFlightRef.current = false
      if (isCurrent()) setRowBusy(false)
    }
  }, [detail, canAdjust, revertPreview, app, t, closeDetail, load])

  // Save opens the review; commitReason is the write the review confirms.
  const saveReason = useCallback(() => {
    if (!detail || editingReason == null || rowBusy) return
    const next = editingReason.trim()
    if (!next) { app.notify(tr(t, 'reason_required', 'A reason is required'), 'error'); return }
    setReasonReview({ before: String(detail.reason || '').trim(), after: next })
  }, [detail, editingReason, rowBusy, app, t])

  const commitReason = useCallback(async () => {
    if (!detail || !reasonReview) return
    const next = reasonReview.after
    setReasonReview(null)
    setRowBusy(true)
    try {
      const res = await editStockMovementReason(detail.id, next) as { success?: boolean; error?: string } | undefined
      if (res && res.success === false) throw new Error(res.error || tr(t, 'update_failed', 'Changes not saved'))
      app.notify(tr(t, 'reason_updated', 'Reason updated'))
      setDetail((current) => (current ? { ...current, reason: next } : current))
      setEditingReason(null)
      void load({ fresh: true })
    } catch (error) {
      app.notify(error instanceof Error ? error.message : tr(t, 'unknown_error', 'Something went wrong'), 'error')
    } finally {
      setRowBusy(false)
    }
  }, [detail, reasonReview, app, t, load])

  // Header-row action bridge (user, Aug 31): the Adjust menu + ledger export
  // moved onto the page header row, rendered by Products.tsx. Its trigger
  // callbacks are registered here. runExport must open with THIS section's
  // current Start -> End range, so it reads the latest range from a ref rather
  // than closing over a stale value (which would let the export dialog seed
  // itself with whatever the range was when the section first mounted).
  const rangeRef = useRef({ startDate, endDate, startTime, endTime })
  useEffect(() => { rangeRef.current = { startDate, endDate, startTime, endTime } }, [startDate, endDate, startTime, endTime])
  const openExport = useCallback(() => setExportRange({ ...rangeRef.current }), [])
  useEffect(() => {
    if (!onRegisterActions) return
    onRegisterActions({
      canAdjust,
      openFastStockIn,
      runExport: openExport,
    })
    return () => onRegisterActions(null)
  }, [onRegisterActions, canAdjust, openExport, openFastStockIn])

  // Part 553: two view chips plus All -- the Adjustment chip is gone (its
  // rows fold into In).
  const views: Array<{ id: LedgerView; label: string }> = [
    { id: 'all', label: tr(t, 'all', 'All') },
    { id: 'in', label: tr(t, 'stock_in', 'Stock In') },
    { id: 'out', label: tr(t, 'stock_out', 'Stock Out') },
  ]

  const beforeLabel = tr(t, 'before_qty', 'Before')
  const afterLabel = tr(t, 'after_qty', 'After')
  const noTimeLabel = tr(t, 'time_not_recorded', 'Time not recorded (imported record)')

  // Branch + supplier folded into the shared FilterMenu (user, Aug 30 2026:
  // "fold supplier and branch into filter menu") instead of two loose selects
  // on the toolbar row. Keep the branch identity visible even with one
  // branch; the supplier list gets its own in-panel search once it's long
  // (searchable). Empty when neither applies -> no filter trigger renders.
  const filterSections = useMemo<FilterSection[]>(() => {
    const sections: FilterSection[] = []
    if (branches.length > 0) {
      sections.push({
        id: 'branch',
        label: tr(t, 'branch', 'Branch'),
        options: [
          { id: '', label: tr(t, 'all', 'All'), active: !branchId, onClick: () => setBranchId(0) },
          // History filter: the retired branch stays selectable, labelled.
          ...branches.map((branch) => ({ id: branch.id, label: branchHistoryLabel({ name: branch.name, is_active: branch.isActive }, tr(t, 'inactive', 'Inactive')), active: branchId === branch.id, onClick: () => setBranchId(branch.id) })),
        ],
      })
    }
    if (suppliers.length && canViewSupplier(app.user)) {
      sections.push({
        id: 'supplier',
        label: tr(t, 'supplier', 'Supplier'),
        searchable: true,
        options: [
          { id: '', label: tr(t, 'all', 'All'), active: !supplierId, onClick: () => setSupplierId(0) },
          ...suppliers.map((supplier) => ({ id: supplier.id, label: supplier.name, active: supplierId === supplier.id, onClick: () => setSupplierId(supplier.id) })),
        ],
      })
    }
    return sections
  }, [branches, suppliers, branchId, supplierId, t])

  // Group the current page's rows by their business-timezone DAY so the date
  // lives once on a divider header and each card need only show its time
  // (user, Aug 30 2026: "for date just show outside separating the change by
  // day... in the card just put the time as we have date to divide outside").
  // fmtDate renders one business day as exactly one string (dd/mm/yyyy since
  // Sep 4 2026), so grouping by that string IS a business-day grouping. What
  // makes that safe is that the mapping is one-to-one per day -- NOT the
  // field order, which is why going day-first did not disturb this. Nothing
  // here sorts or compares the rendered text: rows already arrive sorted
  // created_at desc and iteration preserves the day and within-day order.
  // Keep it that way; a comparison on a display string would break the
  // moment the format moves again. A day
  // can straddle a page edge -- that's fine, the header just reappears on the
  // next page, same as every other server-paged day-grouped list here.
  const dayGroups = useMemo(() => {
    const groups: Array<{ key: string; rows: LedgerRow[] }> = []
    const index = new Map<string, number>()
    for (const row of rows) {
      const key = fmtDate(row.created_at)
      let at = index.get(key)
      if (at === undefined) { at = groups.length; index.set(key, at); groups.push({ key, rows: [] }) }
      groups[at].rows.push(row)
    }
    return groups
  }, [rows])

  // REVERT-FIX F4: a Revert names the row it reverts; a reverted row says so.
  // Plain text here -- the whole row opens the detail, where both are links.
  const revertTag = (row: LedgerRow) => {
    const reverts = revertsMovementId(row)
    // A Revert that was itself reverted shows both: what it reverts and that it is undone now.
    const chip = Number(row.reverted_now)
      ? <span data-revert-tag="reverted" className="shrink-0 rounded bg-gray-100 px-1 text-[10px] font-semibold text-gray-600 dark:bg-gray-800 dark:text-gray-300">{tr(t, 'movement_reverted_chip', 'Reverted')}</span>
      : null
    if (reverts == null) return chip
    return <><span data-revert-tag="reverts" className="shrink-0 font-normal opacity-80">#{reverts}</span>{chip}</>
  }

  const renderCard = (row: LedgerRow) => {
    const dateOnly = isDateOnlyStamp(row.created_at)
    const clock = dateOnly ? '' : fmtClock24(row.created_at)
    const timeUnknown = dateOnly || clock === '—' || clock === ''
    const model = buildHistoryRowModel(displayRow(row))
    return (
      <button
        key={row.id}
        type="button"
        onClick={() => openDetail(row)}
        className="block w-full min-w-0 rounded-xl border border-gray-200 bg-white p-3 text-left shadow-sm transition hover:border-blue-300 hover:bg-blue-50/40 dark:border-gray-700 dark:bg-gray-900 dark:hover:border-blue-700 dark:hover:bg-blue-900/10"
      >
        {/* Mobile row 1: the action at a glance. The shared rail keeps the
            complete product name available in at most two readable lines;
            its stable wrapper does not change ledger semantics. */}
        <div data-stock-mobile-row="primary" className="flex min-w-0 items-start gap-2">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            {/* Time only -- the day header above carries the date. A
                legacy/imported row with no time of day shows a muted marker
                (with an explanatory tooltip) rather than a fabricated 00:00. */}
            <span
              className={`shrink-0 tabular-nums text-xs font-medium ${timeUnknown ? 'text-gray-300 dark:text-gray-600' : 'text-gray-400'}`}
              title={timeUnknown ? noTimeLabel : undefined}
            >
              {timeUnknown ? '––:––' : clock}
            </span>
            <span data-stock-mobile-product-name="true" className="min-w-0 flex-1">
              <ProductNameRail name={row.product_name} className="text-[13px] font-semibold leading-4 text-gray-800 dark:text-gray-100" />
            </span>
          </div>
          <span className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-0.5 text-xs font-semibold ${movementColorClass(row.movement_type, row.signed_quantity)}`}>
            {signedLabel(row)}
            <span className="font-normal opacity-80">{translateMovementRowType(row, t)}</span>
            {revertTag(row)}
          </span>
        </div>

        {/* Mobile row 2: the source record and barcode form one horizontally
            readable identity rail. Neither identifier is clipped; a long
            receipt or barcode pans inside the card with no visible bar. */}
        <div
          data-stock-mobile-row="reference"
          className="mt-1 flex min-w-0 max-w-full flex-nowrap items-center gap-1.5 overflow-x-auto overscroll-x-contain whitespace-nowrap text-[10px] text-gray-400 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {model.reference.label ? (
            <CopyableId
              compact
              className="shrink-0"
              value={referenceText(row)}
              copyValue={model.reference.label}
              copyLabel={model.reference.kind === 'return'
                ? tr(t, 'copy_return_id', 'Copy return ID')
                : tr(t, 'copy_receipt_number', 'Copy receipt number')}
              copiedLabel={tr(t, 'copied', 'Copied')}
              valueClassName="!whitespace-nowrap !break-normal text-[11px] font-semibold text-gray-600 dark:text-gray-300"
            />
          ) : null}
          {model.reference.label ? <span aria-hidden="true">·</span> : null}
          <div className="shrink-0 font-mono leading-[0.9rem]">{model.barcode}</div>
        </div>

        {/* Mobile row 3: user leads in bold, followed by the lot's true
            received date, branch and reason. The complete metadata remains
            reachable by horizontal pan instead of growing the card through
            an arbitrary number of wrapped reason lines. Supplier provenance
            remains in the opened detail. */}
        <div
          data-stock-mobile-row="metadata"
          className="mt-1 flex min-w-0 max-w-full flex-nowrap items-center gap-1.5 overflow-x-auto overscroll-x-contain whitespace-nowrap text-[11px] text-gray-400 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <span className="shrink-0 font-bold text-gray-600 dark:text-gray-200" title={`${tr(t, 'cashier_user', 'User')}: ${model.actor}`}>{model.actor}</span>
          {row.batch_id ? (
            <span className="shrink-0 rounded-full bg-gray-100 px-1.5 py-0.5 text-gray-500 dark:bg-gray-800 dark:text-gray-300">
              {batchDisplayLabel({ id: row.batch_id, lot_code: row.batch_lot_code, received_at: row.batch_received_at }, tr(t, 'batch', 'Received date'))}
            </span>
          ) : null}
          <span className="shrink-0" title={`${tr(t, 'branch', 'Branch')}: ${model.branch}`}>· {model.branch}</span>
          <span data-stock-mobile-reason="true" className="shrink-0 text-gray-400" title={`${tr(t, 'reason', 'Reason')}: ${movementReasonWords(model.reason, t)}`}>· {movementReasonWords(model.reason, t)}</span>
        </div>
      </button>
    )
  }

  const renderDesktopRows = () => (
    <div className="desktop-dense-only dense-data-shell">
      <div className="scroll-x">
        <table className="dense-data-table min-w-[980px] beside-table" aria-label={tr(t, 'stock_change_ledger', 'Stock Changes')}>
          {/* O3 (owner, Sep 6 2026: "barcode still placed very ugly in large
              screens"). The column budget, not the barcode line, was the
              problem: Product held 18% -- about 180px of a 1005px content
              width at 1280 -- so a real name ("L'Occitane Hand Cream Shea
              Butter 20% 150ml") was cut after a third of itself while four
              fixed-width numeric columns held width they cannot use.

              The budget is solved against three hard constraints, not tuned by
              eye, because trimming the numeric columns "as far as they go" only
              moves the clipping one column along:
                - every FIXED column holds its own widest content at the dense
                  13px scale plus ~16px cell padding: Time 4.25rem ('19:31'),
                  Type 7.5rem (the longest chip, 'Adjust Quantity', ~95px + the
                  chip's own px-1.5), Quantity 5rem (the uppercase 'QUANTITY'
                  header, wider than any signed integer under it),
                  Before -> After 5.75rem ('1280 → 1300');
                - Reason keeps >= 140px at the 980px floor: enough for a
                  composed sale receipt ("Sale 20260901-142200") plus the
                  compact copy button on one line; a longer return label
                  wraps onto a second row rather than clipping, per the owner
                  ruling that a receipt id is never truncated;
                - Product keeps the largest proportional share, 24%.
              22.5rem fixed + 48.5% = 360px + 475px at 980, leaving Reason
              145px -- so the table still fits its floor with no horizontal
              scrollbar at 1280, and nothing is starved to get there. The
              numbers are pinned in tests/stockChangeLedgerReference.test.ts
              section 3 with floors AND ceilings; a ceiling alone passed a
              1rem Type column that wraps its own chip. */}
          <colgroup>
            <col className="w-[4.25rem] beside:!w-14" />
            <col className="w-[24%] beside:!w-auto" />
            <col className="w-[7.5rem] beside:!w-[6.25rem]" />
            <col className="w-[5rem] beside:!w-[4.5rem]" />
            <col className="beside:hidden w-[5.75rem]" />
            <col className="beside:hidden w-[8%]" />
            <col className="beside:hidden w-[9.5%]" />
            <col className="beside:hidden w-[7%]" />
            <col className="beside:hidden" />
            <HiddenColumns count={5} />
          </colgroup>
          <thead>
            <tr>
              <th>{tr(t, 'time', 'Time')}</th>
              <th data-tone="blue">{tr(t, 'product', 'Product')}</th>
              <th data-tone="violet">{tr(t, 'type', 'Type')}</th>
              <th data-tone="emerald" className="text-center">{tr(t, 'quantity', 'Quantity')}</th>
              <th className="beside:hidden dense-th-wrap text-center">{beforeLabel} → {afterLabel}</th>
              <th className="beside:hidden">{tr(t, 'branch', 'Branch')}</th>
              <th className="beside:hidden">{canViewSupplier(app.user) ? tr(t, 'supplier', 'Supplier') : tr(t, 'batch', 'Received date')}</th>
              <th className="beside:hidden">{tr(t, 'cashier_user', 'User')}</th>
              <th className="beside:hidden">{tr(t, 'reason', 'Reason')}</th>
            </tr>
          </thead>
          <tbody>
            {dayGroups.flatMap((group) => [
              <tr key={`day-${group.key}`} className="dense-day-row"><td colSpan={9}>{group.key} · {group.rows.length}</td></tr>,
              ...group.rows.map((row) => {
                const dateOnly = isDateOnlyStamp(row.created_at)
                const clock = dateOnly ? '' : fmtClock24(row.created_at)
                const timeUnknown = dateOnly || clock === '—' || clock === ''
                const model = buildHistoryRowModel(displayRow(row))
                return (
                  <tr
                    key={row.id}
                    aria-current={detail?.id === row.id ? 'true' : undefined}
                    data-clickable="true"
                    tabIndex={0}
                    onClick={() => openDetail(row)}
                    onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openDetail(row) } }}
                    aria-label={`${row.product_name}, ${signedLabel(row)}`}
                  >
                    <td className="tabular-nums text-gray-400" title={timeUnknown ? noTimeLabel : undefined}>{timeUnknown ? '––:––' : clock}</td>
                    {/* O3/N8: name on line one, barcode on its OWN muted mono
                        line under it. Both stay on ONE line -- the name by
                        scrolling, the barcode by clipping -- so a long name can
                        no longer wrap and stretch the whole row past the dense
                        floor; every row is the same height.
                        The batch label moved to the Supplier cell (a lot
                        belongs with its supplier) so this cell means one thing
                        per line instead of multiplexing barcode/batch/dash. */}
                    <td>
                      {/* The NAME is never cut (owner, 22 Sep 2026: "product
                          names are using elipses when too long, remember we
                          don't do that. we do scroll left and right") -- it
                          scrolls sideways in the shared `.detail-scroll-text`
                          box, like every other name in the app. The BARCODE
                          under it is an id, not a name: it keeps the dense-cell
                          contract the app-level text-affordance controller
                          serves, so hover or press-and-hold reveals it in full
                          while the row's own tap still opens the movement. */}
                      <span className="detail-scroll-text font-semibold text-gray-800 dark:text-gray-100">{row.product_name}</span>
                      <span className="block dense-cell-truncate dense-id leading-[0.85rem] text-gray-400" title={model.barcode}>{model.barcode}</span>
                    </td>
                    <td><span className={`inline-flex max-w-full items-center gap-1 rounded px-1.5 py-0.5 font-semibold ${movementColorClass(row.movement_type, row.signed_quantity)}`}><span className="dense-cell-truncate" title={translateMovementRowType(row, t)}>{translateMovementRowType(row, t)}</span>{revertTag(row)}</span></td>
                    <td className={`text-center font-bold tabular-nums ${row.signed_quantity >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>{signedLabel(row)}</td>
                    <td className="beside:hidden text-center tabular-nums text-gray-500">{row.before_qty} → <b className="text-gray-800 dark:text-gray-100">{row.after_qty}</b></td>
                    <td className="beside:hidden"><span className="detail-scroll-text">{model.branch}</span></td>
                    <td className="beside:hidden">
                      {canViewSupplier(app.user) ? <span className="detail-scroll-text">{supplierDisplay(row.batch_supplier_name, (key, fallback) => tr(t, key, fallback))}</span> : null}
                      {row.batch_id ? (
                        // The lot label is the batch's own name, so it scrolls with
                        // the rest of them instead of ending in an ellipsis. It used
                        // to clip, and the tooltip that was its only way of being
                        // read once carried the FIELD name ("Received date", the
                        // 'batch' key) rather than the code it was covering.
                        <span className="detail-scroll-text dense-id leading-[0.85rem] text-gray-400">
                          {batchDisplayLabel({ id: row.batch_id, lot_code: row.batch_lot_code, received_at: row.batch_received_at }, tr(t, 'batch', 'Received date'))}
                        </span>
                      ) : null}
                    </td>
                    <td className="beside:hidden"><span className="detail-scroll-text">{model.actor}</span></td>
                    {/* N13: WHICH RECORD leads, the free text follows. A sale
                        row used to show only its reason -- "Old-system sale
                        004419@2026-09-01" on imported rows, nothing at all on
                        rows the POS wrote -- so nothing on the line named the
                        receipt. The receipt comes from the sales/returns row;
                        the legacy "@date" text stays in the reason line under
                        it, where it belongs, and is never printed as a
                        receipt number. */}
                    <td className="beside:hidden">
                      {/* Owner ruling (Sep 6 2026): a receipt id is shown in
                          FULL, never truncated, and is one tap to copy. So it
                          renders through CopyableId -- the same component the
                          Sale detail, the Return detail and this section's own
                          movement modal use. The column budget above keeps the common
                          case on one line; beyond it the id WRAPS rather than
                          losing its tail, which is the half of an id that
                          distinguishes two receipts made the same day.
                          Displayed as the record ("Sale 20260901-142200") and
                          copied as the bare receipt, because that is what a
                          search box takes. CopyableId stops the click from
                          reaching the row, so copying an id is not also the
                          gesture that opens the movement modal. */}
                      {model.reference.label ? (
                        <CopyableId
                          compact
                          value={referenceText(row)}
                          copyValue={model.reference.label}
                          copyLabel={model.reference.kind === 'return'
                            ? tr(t, 'copy_return_id', 'Copy return ID')
                            : tr(t, 'copy_receipt_number', 'Copy receipt number')}
                          copiedLabel={tr(t, 'copied', 'Copied')}
                          valueClassName="font-semibold text-gray-600 dark:text-gray-300"
                        />
                      ) : null}
                      {/* The free-text reason is a per-record value too: it scrolls
                          rather than losing its tail, matching the mobile card
                          below and the Returns/Stock-in reason cells. */}
                      <span className={`detail-scroll-text ${model.reference.label ? 'leading-[0.85rem] text-[0.68rem] text-gray-400' : 'text-gray-500'}`}>{movementReasonWords(model.reason, t)}</span>
                    </td>
                  </tr>
                )
              }),
            ])}
          </tbody>
        </table>
      </div>
    </div>
  )

  // Always-visible In vs Out stats (user, Aug 31: "stats should be visible
  // directly without expand/collapse"). Colour-coded so the reported
  // "70+ in vs very few out" reads at a glance -- and now honest, since the
  // completed outflow list means damaged/moved/replacement rows finally land
  // in Out instead of inflating In. Numbers come from the server summary,
  // computed over the current date/search/branch/supplier scope but ignoring
  // the In/Out chip, so the split is the same whichever view is selected.
  const stat = (kind: 'in' | 'out', count: number, qty: number) => {
    const active = view === kind
    const isIn = kind === 'in'
    return (
      <button
        type="button"
        onClick={() => setView(active ? 'all' : kind)}
        title={isIn ? tr(t, 'stock_in', 'Stock In') : tr(t, 'stock_out', 'Stock Out')}
        className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-xs font-semibold transition ${
          isIn
            ? 'border-emerald-600 bg-emerald-50 text-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-300'
            : 'border-rose-600 bg-rose-50 text-rose-700 dark:border-rose-400 dark:bg-rose-900/20 dark:text-rose-300'
        } ${active ? 'ring-2 ring-inset ' + (isIn ? 'ring-emerald-400 dark:ring-emerald-600' : 'ring-rose-400 dark:ring-rose-600') : 'hover:brightness-95'}`}
      >
        <span aria-hidden="true">{isIn ? '↑' : '↓'}</span>
        <span className="tabular-nums">{count}</span>
        <span className="font-normal opacity-80">{isIn ? tr(t, 'stock_in', 'Stock In') : tr(t, 'stock_out', 'Stock Out')}</span>
        <span className="font-normal tabular-nums opacity-60">· {fmtQty(qty)}</span>
      </button>
    )
  }

  const detailCosts = detail ? recordedMovementCosts(detail) : null
  const detailRevertsId = detail ? revertsMovementId(detail) : null
  const detailRevertedById = detail?.reverted_by_movement_id ?? null
  // A Revert that puts stock back is not a receipt, whatever its type.
  const detailShowsReceiptAccounting = detail ? showReceiptAccounting(detail.movement_type) && detailRevertsId == null : false
  // A reverted row offers its Revert's link instead: a second revert is refused.
  // RET-D: a stock-in line correction is changed from its line (edit it again,
  // or Undo the edit in History), never reverted here -- the Worker refuses it
  // (revert_use_history). Say so up front, with the way to the line.
  const detailCorrectionLineId = detail ? stockInCorrectionLineId(detail.reference_id) : null
  const detailCanRevert = detail ? isRevertibleStockMovement(detail.movement_type, detail.reference_id) && detailRevertedById == null && detailCorrectionLineId == null : false
  // Stock a sale or a return moved is changed from that record, never here.
  const detailSourceKind = detail && !detailCanRevert && detailCorrectionLineId == null
    ? (detail.movement_type === 'sale' || detail.movement_type === 'sale_from_damaged' ? 'sale' : detail.reference_kind ?? null)
    : null
  const revertScopeText = !revertPreview || revertPreview.kind === 'movement'
    ? tr(t, 'confirm_revert', 'Revert this change?')
    : tr(t, `movement_revert_${revertPreview.kind}_${revertPreview.direction}`,
      `${revertPreview.direction === 'redo' ? 'Redo' : 'Undo'} the entire ${revertPreview.kind === 'stock_set' ? 'stock correction' : 'stock session'} {action} ({count} lines)?`)
      // The History label names what is undone ("Set Serum received 2026-09-02 to 30"), not an operation id.
      .replace('{action}', String(revertPreview.label || revertPreview.operationId || revertPreview.historyId))
      .replace('{count}', String(revertPreview.lineCount))

  const pager = (
    <PaginationControls
      compact
      rangeAsPageSize
      page={page}
      pageSize={PAGE_SIZE}
      totalItems={total}
      onPageChange={setPage}
      editablePageSizeInput={false}
      t={t}
    />
  )
  return (
    <div className="space-y-3">
      {/* Rows 1+2 pin together while the ledger scrolls (user, Aug 31: "the
          search bar row and the date both can be pinned and stick ... for
          all sections and pages") -- same sticky treatment as the Products
          listing's own search row above this section. */}
      <div className="sticky top-0 z-30 -mx-1 space-y-3 bg-gray-50 px-1 pb-2 pt-1 dark:bg-gray-900 sm:mx-0 sm:px-0">
      {/* Row 1: the date-range + search bar row. It leads; every mini-section
          drops BELOW it (user, Aug 31 2026: "move all mini sections (filters,
          stats, etc.) below the date range and search bar row"). Unified
          Start → End pill -- the same control as the Dashboard, Fees,
          Inventory movements and Audit Log range filters. The section's Adjust
          menu and ledger export now live on the page header row above (see
          Products.tsx / HeaderActions' primaryActionSlot), so this row leads
          straight with the date range. */}
      <div className="flex flex-wrap items-center gap-2">
        <StatsRangeRow
          range={{ startDate, endDate, startTime, endTime }}
          onRangeChange={(next) => {
            setStartDate(next.startDate || '')
            setEndDate(next.endDate || '')
            setStartTime(next.startTime || '')
            setEndTime(next.endTime || '')
          }}
          t={t}
          showTime
          className="w-full"
        />
        <div className="min-w-48 flex-1 sm:max-w-96">
          <SearchInput id="stock-ledger-search" inputRef={searchInputRef} name="stock_ledger_search" value={search} onChange={setSearch} placeholder={tr(t, 'search', 'Search')} disabled={stockWorkflowOpen} />
        </div>
        {/* The barcode scanner rides the ledger search too (user, Aug 31:
            "bring the barcode scanner back") -- scanning a product fills the
            search box, same as the Products / POS / Inventory search rows. */}
        {!stockWorkflowOpen ? <ScanSearchButton onDetected={setSearch} t={t} /> : null}
        {/* The loose "↓ <total> ⓘ" export affordance that used to sit at the
            end of this row was removed (user, Aug 31: "remove the whole thing")
            -- the ledger CSV export is now folded into the page header's
            Manage → Export (context-aware on this section, via the registered
            runExport above). The running total stays on the pagination row. */}
      </div>

      {/* Row 2: the mini-sections, BELOW the date/search row -- the In/Out/All
          view toggle, the branch/supplier filter menu, and the
          always-visible In-vs-Out stats (no Stats expander; the Adjustments
          column is gone -- everything nets to In or Out). */}
      <div className="flex flex-wrap items-center gap-2">
        <ChipRail label={tr(t, 'view', 'View')}>
          {views.map((option) => (
            <RailChip key={option.id} selected={view === option.id} onClick={() => setView(option.id)}>
              {option.label}
            </RailChip>
          ))}
        </ChipRail>
        {filterSections.length ? (
          <FilterMenu
            label={tr(t, 'filters', 'Filters')}
            activeCount={(branchId ? 1 : 0) + (supplierId ? 1 : 0)}
            sections={filterSections}
            onClear={() => { setBranchId(0); setSupplierId(0) }}
            mobileIconOnly
          />
        ) : null}
        {/* The icon alone on a phone, so the row does not break. */}
        {canReturnToSupplier ? (
          <button type="button" data-ledger-supplier-return onClick={() => setSupplierReturnOpen(true)} aria-label={tr(t, 'return_to_supplier', 'Return to Supplier')} title={tr(t, 'return_to_supplier', 'Return to Supplier')}
            className="btn-secondary inline-flex h-10 min-w-10 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap px-2.5 py-0 text-xs">
            <Undo2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="hidden sm:inline">{tr(t, 'return_to_supplier', 'Return to Supplier')}</span>
          </button>
        ) : null}
      </div>
      </div>

      {/* The In/Out totals get their own row DIRECTLY above the list (user,
          Aug 31: "the total rows ... can be moved to above the rows, below
          the current placement") -- out of the pinned toolbar, leading the
          data they summarize. */}
      <div className="flex flex-wrap items-center gap-1.5">
        {stat('in', summary.inCount, summary.inQty)}
        {stat('out', summary.outCount, summary.outQty)}
      </div>

      <div className="flex justify-center"><TopPager>{pager}</TopPager></div>
      {loadError ? (
        <div className="ui-error">
          {loadError}
          <button type="button" className="ml-2 underline" onClick={() => void load({ fresh: true })}>{tr(t, 'retry', 'Retry')}</button>
        </div>
      ) : null}

      {/* Failed, UNSAVED adjustments lead the ledger -- they are not history,
          they are work still owed. Each shows the server's reason, the time,
          and its rows; "Fix" reopens the Stock Session with those lines queued. */}
      {failedAttempts.length ? (
        <div data-failed-stock-attempts="true" className="space-y-2">
          {failedAttempts.map((attempt) => (
            <div
              key={attempt.id}
              className="rounded-xl border border-rose-300 bg-rose-50/70 px-3 py-2 dark:border-rose-800 dark:bg-rose-950/30"
            >
              <div className="flex min-w-0 items-center gap-1.5">
                <span
                  className="rounded bg-rose-600 px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-white"
                  title={tr(t, 'unsaved_not_applied', 'Unsaved — not applied')}
                >
                  {tr(t, 'failed', 'Failed')}
                </span>
                <span className="min-w-0 truncate text-xs tabular-nums text-gray-500">{fmtDateTime24(attempt.createdAt)}</span>
                <InfoHint
                  text={tr(t, 'failed_attempt_hint', 'This change never reached the server, so no stock moved. Fix it and retry, or discard it.')}
                  label={tr(t, 'unsaved_not_applied', 'Unsaved — not applied')}
                />
                <div className="ml-auto flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50"
                    onClick={() => resumeFailedAttempt(attempt)}
                    disabled={!canAdjust}
                    aria-label={tr(t, 'fix_and_retry', 'Fix and retry')}
                    title={tr(t, 'fix_and_retry', 'Fix and retry')}
                  >
                    <RotateCcw className="h-4 w-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-gray-500 hover:bg-white hover:text-rose-600 dark:text-gray-300"
                    onClick={() => discardFailedAttempt(attempt.id)}
                    aria-label={tr(t, 'discard', 'Discard')}
                    title={tr(t, 'discard', 'Discard')}
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
              </div>
              {attempt.rows.map((row) => (
                <div key={row.rowId} className="mt-1.5 text-xs text-gray-700 dark:text-gray-200">
                  <span className="font-semibold">{row.productName || `#${row.productId}`}</span>
                  <span className="text-gray-500">
                    {' · '}{translateMovementType(row.type, t)}{' '}
                    <b className="tabular-nums">{row.quantity}</b>
                    {row.branchName ? ` · ${row.branchName}` : ''}
                    {row.reason ? ` · ${row.reason}` : ''}
                  </span>
                  <div className="ui-error-field mt-0.5 break-words">
                    {row.failure ? stockFailureText({ code: row.failure.code, message: row.failure.message }, (key, fallback) => tr(t, key, fallback), row.failure.message) : null}
                    {row.failure?.available != null ? ` (${tr(t, 'available', 'Available')}: ${row.failure.available})` : ''}
                  </div>
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : null}

      {/* Desktop uses a compact workbook-style ledger. Mobile retains the
          day-grouped cards so values do not squeeze into unreadable columns. */}
      {loading && !rows.length ? (
        <div className="space-y-2">
          {[...Array(6)].map((_, i) => <div key={i} className="h-[4.25rem] animate-pulse rounded-xl border border-gray-100 bg-gray-50 dark:border-gray-800 dark:bg-gray-800/40" />)}
        </div>
      ) : !rows.length ? (
        <div className="rounded-xl border border-dashed border-gray-200 px-3 py-10 text-center text-sm text-gray-400 dark:border-gray-700">{tr(t, 'no_data_found', 'No data found')}</div>
      ) : (
        <>
          {renderDesktopRows()}
          <div className="mobile-cards-only space-y-4">
            {dayGroups.map((group) => (
              <div key={group.key} className="space-y-2">
                <div className="flex items-center gap-2 px-0.5">
                  <span className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">{group.key}</span>
                  <span className="text-[11px] text-gray-400">{group.rows.length}</span>
                  <div className="h-px flex-1 bg-gray-100 dark:bg-gray-800" />
                </div>
                <div className="space-y-2">
                  {group.rows.map(renderCard)}
                </div>
              </div>
            ))}
          </div>
          {loading ? <p className="text-center text-xs text-gray-400">{tr(t, 'loading', 'Loading')}...</p> : null}
        </>
      )}

      <div className="flex justify-center">
        {pager}
      </div>

      {detail ? (
        <Modal title={`${detail.product_name}`} onClose={closeDetail} beside={editingReason !== null || confirmRevert || reasonReview || rowBusy ? 'held' : true} closeDisabled={rowBusy && revertInFlightRef.current} unsavedChanges="read-only">
          <div className="space-y-3">
            {/* Identity belongs with the title. It is deliberately not another
                fact card competing with the action summary below. */}
            {detail.barcode ? (
              <div className="-mt-1 break-all font-mono text-xs text-gray-500 dark:text-gray-400">
                {detail.barcode}
              </div>
            ) : null}
            <div className="grid grid-cols-2 gap-2">
              <div className="rounded-xl bg-gray-50 px-3 py-2 dark:bg-gray-800/60">
                <div className="text-[11px] uppercase tracking-wide text-gray-400">{tr(t, 'date', 'Date')}</div>
                <div className="mt-0.5 break-words text-sm font-semibold text-gray-800 dark:text-gray-100" title={isDateOnlyStamp(detail.created_at) ? noTimeLabel : undefined}>
                  {isDateOnlyStamp(detail.created_at) ? fmtDate(detail.created_at) : fmtDateTime24(detail.created_at)}
                </div>
              </div>
              <div className="rounded-xl bg-gray-50 px-3 py-2 dark:bg-gray-800/60">
                <div className="text-[11px] uppercase tracking-wide text-gray-400">{translateMovementRowType(detail, t)}</div>
                <div className={`mt-0.5 inline-flex max-w-full flex-wrap rounded-lg px-2 py-0.5 text-sm font-semibold ${movementColorClass(detail.movement_type, detail.signed_quantity)}`}>
                  <span className="tabular-nums">{signedLabel(detail)}</span>
                  {detail.unit ? <span className="ml-1 break-words font-normal opacity-80">{detail.unit}</span> : null}
                </div>
              </div>
            </div>
            {/* Stock before -> after: the movement's branch line, then the
                total across branches -- the shared block the Movements float
                renders, from the same walk, so one movement reads the same
                on both screens (owner, 26 Sep). The type chip above already
                shows the signed quantity, so the block drops its own; a
                failed read still shows the row's own total pair. */}
            {detailRevertsId != null || detailRevertedById != null ? (
              <div data-revert-links="true" className="flex flex-wrap items-center gap-2 text-sm">
                {Number(detail.reverted_now) ? (
                  <span className="rounded bg-gray-100 px-1.5 py-0.5 text-xs font-semibold text-gray-600 dark:bg-gray-800 dark:text-gray-300">{tr(t, 'movement_reverted_chip', 'Reverted')}</span>
                ) : null}
                {detailRevertsId != null ? (
                  <button type="button" className="font-semibold text-blue-700 underline-offset-2 hover:underline dark:text-blue-300" onClick={() => void openMovementById(detailRevertsId)}>
                    {tr(t, 'movement_reverts_link', 'Reverts #{id}').replace('{id}', String(detailRevertsId))}
                  </button>
                ) : null}
                {detailRevertedById != null ? (
                  <button type="button" className="font-semibold text-blue-700 underline-offset-2 hover:underline dark:text-blue-300" onClick={() => void openMovementById(detailRevertedById)}>
                    {tr(t, 'movement_reverted_by_link', 'Reverted by #{id}').replace('{id}', String(detailRevertedById))}
                  </button>
                ) : null}
              </div>
            ) : null}
            <div className="text-xs">
              <MovementBalance movement={detail} tr={(key, fallback) => tr(t, key, fallback)} loadBalance={loadDetailBalance} fallback={detail} showQuantity={false} />
            </div>
            {detail.batch_id ? (
              <p className="rounded-xl bg-gray-50 px-3 py-2 text-sm text-gray-600 dark:bg-gray-800/60 dark:text-gray-300">
                <span className="text-[11px] uppercase tracking-wide text-gray-400">{tr(t, 'batch', 'Received date')}: </span>
                {batchDisplayLabel({ id: detail.batch_id, lot_code: detail.batch_lot_code, received_at: detail.batch_received_at }, tr(t, 'batch', 'Received date'))}
                {canViewSupplier(app.user) ? <span className="text-gray-400"> · {supplierDisplay(detail.batch_supplier_name, (key, fallback) => tr(t, key, fallback))}</span> : null}
              </p>
            ) : null}
            {/* N13: the record this movement belongs to. Shown as a fact of
                its own rather than folded into the reason line, and through
                CopyableId -- the same component the Sale and Return detail
                modals use -- so the id is never truncated and is one tap to
                copy (owner rule: receipt ids are shown in full and copied
                easily). */}
            {(() => {
              const reference = buildHistoryRowModel(detail).reference
              if (!reference.label) return null
              const isReturn = reference.kind === 'return'
              return (
                <div className="rounded-xl bg-gray-50 px-3 py-2 text-sm text-gray-600 dark:bg-gray-800/60 dark:text-gray-300">
                  <div className="text-[11px] uppercase tracking-wide text-gray-400">
                    {isReturn ? tr(t, 'return_number', 'Return #') : tr(t, 'receipt', 'Receipt')}
                  </div>
                  <CopyableId
                    value={reference.label}
                    copyLabel={isReturn ? tr(t, 'copy_return_id', 'Copy return ID') : tr(t, 'copy_receipt_number', 'Copy receipt number')}
                    copiedLabel={tr(t, 'copied', 'Copied')}
                    className="mt-0.5"
                    valueClassName="font-mono text-sm font-semibold text-gray-800 dark:text-gray-100"
                  />
                </div>
              )
            })()}
            {revertDisplayReason(detail) ? (
              <p className="rounded-xl bg-gray-50 px-3 py-2 text-sm text-gray-600 dark:bg-gray-800/60 dark:text-gray-300">
                <span className="text-[11px] uppercase tracking-wide text-gray-400">{tr(t, 'reason', 'Reason')}: </span>
                {movementReasonWords(revertDisplayReason(detail), t)}
                {movementImportId(detail.reason) ? <span data-import-id="" className="block break-all text-[10px] text-gray-400">{movementImportId(detail.reason)}</span> : null}
              </p>
            ) : null}
            {/* These are costs recorded on THIS movement. A zero is real; a
                missing snapshot is said plainly. Never substitute today's
                product price or the lot's mutable aggregate valuation. */}
            {canViewCosts ? <dl className="grid grid-cols-2 gap-2 rounded-xl bg-gray-50 px-3 py-2 text-xs dark:bg-gray-800/60">
              <div className="min-w-0">
                <dt className="uppercase tracking-wide text-gray-400">{tr(t, 'cost_price', 'Cost price')}</dt>
                <dd className="mt-0.5 break-words font-medium text-gray-700 dark:text-gray-200">
                  {recordedCostLabel(detailCosts?.unitUsd ?? null, detailCosts?.unitKhr ?? null, tr(t, 'not_recorded', 'Not recorded'))}
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="uppercase tracking-wide text-gray-400">{tr(t, 'total_cost', 'Total cost')}</dt>
                <dd className="mt-0.5 break-words font-medium text-gray-700 dark:text-gray-200">
                  {recordedCostLabel(detailCosts?.totalUsd ?? null, detailCosts?.totalKhr ?? null, tr(t, 'not_recorded', 'Not recorded'))}
                </dd>
              </div>
            </dl> : null}
            <dl className="grid grid-cols-2 gap-2 rounded-xl bg-gray-50 px-3 py-2 text-xs dark:bg-gray-800/60">
              {([
                [tr(t, 'category', 'Category'), detail.category],
                [tr(t, 'brand', 'Brand'), detail.brand],
                [tr(t, 'tag', 'Tag'), detail.tag_label],
                [tr(t, 'expiry_date', 'Expiry'), detail.batch_expiry_date ? fmtDate(detail.batch_expiry_date) : null],
                ...(detailShowsReceiptAccounting ? [
                  [tr(t, 'payment_status', 'Payment status'), detail.batch_payment_status === 'credit' ? tr(t, 'on_credit', 'Not Yet Paid') : detail.batch_payment_status === 'paid' ? tr(t, 'paid', 'Paid') : detail.batch_payment_status],
                  [tr(t, 'credit_due_date', 'Due date (Not Yet Paid)'), detail.batch_credit_due_date ? fmtDate(detail.batch_credit_due_date) : null],
                  [tr(t, 'receipt_sessions', 'Receipt sessions'), detail.batch_receipt_session_count],
                ] : []),
              ] as Array<[string, string | number | null | undefined]>).filter(([, value]) => value !== null && value !== undefined && value !== '').map(([label, value]) => (
                <div key={label} className="min-w-0">
                  <dt className="uppercase tracking-wide text-gray-400">{label}</dt>
                  <dd className="mt-0.5 whitespace-normal break-words font-medium text-gray-700 dark:text-gray-200">{String(value)}</dd>
                </div>
              ))}
            </dl>
            <div className="flex items-center justify-between text-xs text-gray-400">
              <span title={`${tr(t, 'branch', 'Branch')}`}>{buildHistoryRowModel(detail).branch}</span>
              <span title={`${tr(t, 'cashier_user', 'User')}`}>{buildHistoryRowModel(detail).actor}</span>
            </div>
            {revertRefusal ? <StockRefusalLine info={revertRefusal} onOpen={(id) => void openMovementById(id)} /> : null}
            {/* Row context actions -- Edit reason + Revert -- only for a user
                with Inventory adjust access (the server enforces the same).
                Revert remains a two-step inline confirmation. */}
            {canAdjust ? (
              editingReason == null ? (
                <div className="flex flex-wrap items-center gap-2 border-t border-gray-100 pt-2 dark:border-gray-800">
                  {/* Shared button-kit actions retain their accessible names.
                      Revert keeps visible text at every width so the destructive
                      action is never represented by an unexplained icon. */}
                  <button
                    type="button"
                    disabled={rowBusy}
                    onClick={() => { setConfirmRevert(false); setRevertPreview(null); setEditingReason(detail.reason || '') }}
                    aria-label={tr(t, 'edit_reason', 'Edit reason')}
                    title={tr(t, 'edit_reason', 'Edit reason')}
                    className="btn-secondary inline-flex items-center gap-1.5 px-3 text-sm disabled:opacity-50"
                  >
                    <Pencil className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className="hidden sm:inline">{tr(t, 'edit_reason', 'Edit reason')}</span>
                  </button>
                  {detailCanRevert && confirmRevert ? (
                    <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-2 text-xs">
                      <span className="w-full min-w-0 break-words text-gray-500 dark:text-gray-400">{revertScopeText}</span>
                      {/* A Set's damaged changes are records of their own, which this Undo does not take back. */}
                      {revertPreview?.kind === 'stock_set' ? <span data-revert-damaged-kept="true" className="w-full min-w-0 break-words text-gray-500 dark:text-gray-400">{tr(t, 'stock_revert_damaged_kept', 'Damaged pieces are not changed.')}</span> : null}
                      {revertPreview?.effect ? (
                        <span data-revert-effect="true" className="w-full min-w-0 break-words font-semibold text-gray-700 dark:text-gray-200">
                          {revertEffectLine(revertPreview.effect, (key, fallback) => tr(t, key, fallback), fmtDate)}
                        </span>
                      ) : null}
                      {revertPreview?.laterSets.length ? (
                        <span data-revert-later-sets="true" className="flex w-full min-w-0 items-start gap-1 break-words text-amber-700 dark:text-amber-300">
                          <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          <span className="min-w-0">
                            {laterSetsWarningFrame((key, fallback) => tr(t, key, fallback)).before}
                            {revertPreview.laterSets.map((set, index) => (
                              <span key={set.movementId}>
                                {index > 0 ? ', ' : ''}
                                <button type="button" className="font-semibold underline underline-offset-2" onClick={() => void openMovementById(set.movementId)}>
                                  {laterSetLabel(set, fmtDate)}
                                </button>
                              </span>
                            ))}
                            {laterSetsWarningFrame((key, fallback) => tr(t, key, fallback)).after}
                          </span>
                        </span>
                      ) : null}
                      <button
                        type="button"
                        disabled={rowBusy}
                        onClick={() => void doRevert()}
                        aria-label={tr(t, 'revert', 'Revert')}
                        title={tr(t, 'revert', 'Revert')}
                        className="btn-danger inline-flex items-center gap-1.5 px-3 text-sm disabled:opacity-50"
                      >
                        <Undo2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                        <span>{tr(t, 'revert', 'Revert')}</span>
                      </button>
                      <button
                        type="button"
                        disabled={rowBusy}
                        onClick={() => { setConfirmRevert(false); setRevertPreview(null) }}
                        className="btn-secondary px-3 text-sm disabled:opacity-50"
                      >
                        {tr(t, 'cancel', 'Cancel')}
                      </button>
                    </span>
                  ) : detailCanRevert ? (
                    <button
                      type="button"
                      disabled={rowBusy}
                      onClick={() => void prepareRevert()}
                      aria-label={tr(t, 'revert', 'Revert')}
                      title={tr(t, 'revert', 'Revert')}
                      className="btn-secondary inline-flex items-center gap-1.5 border-rose-300 px-3 text-sm text-rose-600 hover:bg-rose-50 disabled:opacity-50 dark:border-rose-900/60 dark:text-rose-300 dark:hover:bg-rose-900/20"
                    >
                      <Undo2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>{tr(t, 'revert', 'Revert')}</span>
                    </button>
                  ) : detailCorrectionLineId != null ? (
                    <span data-revert-source="stock_in_correction" className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-gray-500 dark:text-gray-400">
                      <span className="min-w-0 break-words">{tr(t, 'stock_in_correction_change_from_line', 'A correction of stock-in line #{id}. Change it by editing that line.').replace('{id}', String(detailCorrectionLineId))}</span>
                      <button
                        type="button"
                        className="shrink-0 font-semibold text-blue-700 underline-offset-2 hover:underline dark:text-blue-300"
                        onClick={() => { queueStockInLineFocus(detailCorrectionLineId); closeDetail(); app.navigateTo?.('products', STOCK_IN_SESSIONS_ANCHOR) }}
                      >
                        {tr(t, 'stock_in_correction_open_line', 'Open stock-in line')}
                      </button>
                    </span>
                  ) : detailSourceKind ? (
                    <span data-revert-source={detailSourceKind} className="min-w-0 break-words text-xs text-gray-500 dark:text-gray-400">
                      {detailSourceKind === 'sale'
                        ? tr(t, 'revert_err_from_sale', 'This change came from a sale. Change it from the sale: cancel it or change its status.')
                        : tr(t, 'revert_err_from_return', 'This change came from a return. Change it from the return instead.')}
                    </span>
                  ) : null}
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2 border-t border-gray-100 pt-2 dark:border-gray-800">
                  <SavedReasonInput
                    type="adjust"
                    id="stock-change-edit-reason"
                    autoFocus
                    value={editingReason}
                    onChange={setEditingReason}
                    className="min-w-[10rem] flex-1"
                    inputClassName="input w-full text-sm"
                    ariaLabel={tr(t, 'reason', 'Reason')}
                    placeholder={tr(t, 'reason', 'Reason')}
                    inputProps={{ onKeyDown: (event) => { if (event.key === 'Enter') saveReason() } }}
                  />
                  <button type="button" disabled={rowBusy} onClick={saveReason} className="btn-primary px-3 text-sm disabled:opacity-50">{tr(t, 'save', 'Save')}</button>
                  <button type="button" disabled={rowBusy} onClick={() => setEditingReason(null)} className="btn-secondary px-3 text-sm disabled:opacity-50">{tr(t, 'cancel', 'Cancel')}</button>
                </div>
              )
            ) : null}
          </div>
        </Modal>
      ) : null}
      {/* The reason edit's review, beside the detail modal it guards: the
          recorded reason before -> the typed one after. */}
      {detail && reasonReview ? (
        <ConfirmDialog
          layer="nested"
          title={tr(t, 'edit_reason', 'Edit reason')}
          message={tr(t, 'confirm_update_stock_reason', 'Update the reason recorded for this stock movement?')}
          items={[
            { label: tr(t, 'product', 'Product'), value: detail.product_name },
            { label: tr(t, 'reason', 'Reason'), value: `${reasonReview.before || '—'} → ${reasonReview.after}` },
          ]}
          confirmLabel={tr(t, 'save', 'Save')}
          working={rowBusy}
          t={(key, fallback) => tr(t, key, fallback ?? key)}
          onConfirm={() => void commitReason()}
          onClose={() => { if (!rowBusy) setReasonReview(null) }}
        />
      ) : null}

      {exportRange ? (
        <Suspense fallback={null}>
          <ExportRangeDialog
            initial={exportRange}
            showTime
            title={`${tr(t, 'export', 'Export')} — ${tr(t, 'stock_change_ledger', 'Stock Changes')}`}
            t={t}
            onClose={() => setExportRange(null)}
            onExport={runLedgerExport}
          />
        </Suspense>
      ) : null}

      {supplierReturnOpen && canReturnToSupplier ? (
        <Suspense fallback={null}>
          <NewSupplierReturnModal
            onClose={() => setSupplierReturnOpen(false)}
            onSuccess={() => { void load({ fresh: true }) }}
            notify={(message: string, kind?: string) => app.notify(message, kind)}
            fmtUSD={app.fmtUSD}
            fmtKHR={app.fmtKHR}
          />
        </Suspense>
      ) : null}

      {fastStockInOpen ? (
        <Suspense fallback={null}>
          <FastStockInModal
            branchOptions={branches.map((branch) => ({ value: String(branch.id), label: branch.name || String(branch.id) }))}
            receivingBranchOptions={branches.filter((branch) => branch.isActive).map((branch) => ({ value: String(branch.id), label: branch.name || String(branch.id) }))}
            defaultBranchId={fastStockInResume?.branchId || branchId || null}
            initialMode={fastStockInMode}
            initialLines={fastStockInResume?.lines}
            tr={(key: string, fallback = key) => tr(t, key, fallback)}
            notify={(message: string, kind?: string) => app.notify(message, kind)}
            onClose={() => { setFastStockInOpen(false); setFastStockInResume(null) }}
            onDone={() => {
              if (fastStockInResume) discardFailedAttempt(fastStockInResume.attemptId)
              void load({ fresh: true })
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
              app.notify(tr(t, 'minimized_to_chip', 'Minimized. Pick it back up from the chip — nothing was lost.'), 'info')
            }}
          />
          {restoringFastStockInRef.current ? <FastStockInRestoreCommit onCommit={commitFastStockInRestore} /> : null}
        </Suspense>
      ) : null}
    </div>
  )
}
