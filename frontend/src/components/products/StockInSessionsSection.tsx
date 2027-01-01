import HiddenColumns from '../shared/HiddenColumns.tsx'
import Sentences from '../shared/Sentences.tsx'
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { supplierDisplay } from '../../utils/supplierDisplay.ts'
import Pencil from 'lucide-react/dist/esm/icons/pencil.js'
import Plus from 'lucide-react/dist/esm/icons/plus.js'
import Undo2 from 'lucide-react/dist/esm/icons/undo-2.js'
import Truck from 'lucide-react/dist/esm/icons/truck.js'
import CalendarDays from 'lucide-react/dist/esm/icons/calendar-days.js'
import CalendarClock from 'lucide-react/dist/esm/icons/calendar-clock.js'
import MessageSquare from 'lucide-react/dist/esm/icons/message-square.js'
import { getStockInSessionLines, getStockInSessions, getStockLedger } from '../../api/productReadTransport.ts'
import { editStockInLine, revertStockMovement } from '../../api/inventoryWriteTransport.ts'
import { stockRevertErrorText } from '../../utils/stockRevertError.ts'
import { laterSetsWarning } from '../../utils/stockRevertPreview.ts'
import type { LaterOpenSet } from '../../api/actionHistoryTransport.ts'
import { STOCK_IN_LINE_FOCUS_EVENT, stockInSessionKeyForReceipt, stockRefusalInfo, takeStockInLineFocus, type StockRefusalInfo } from '../../utils/stockRefusal.ts'
import StockRefusalLine from '../shared/StockRefusalLine.tsx'
import StockKindNote from '../inventory/StockKindNote.tsx'
import {
  buildStockInLineEditBody, buildStockInLineRevertBody, isStockInLineEditable, newStockInLineEditRequestId, stockInLineAsks, stockInLineDraft, stockInLineEditErrorText,
  freezeStockInLineEditAttempt, isKnownStockInLineEditRefusal, isStockInLineEditAcknowledged,
  type StockInLineEditDraft, type StockInLineEditAttempt,
} from '../../utils/stockInLineEdit.ts'
import { updateBatch } from '../../api/batchesTransport.ts'
import { fmtClock24, fmtDate, fmtDateTime24 } from '../../utils/formatters.ts'
import { groupByBusinessDay } from '../../utils/businessDayGroups.ts'
import { stockSessionId } from '../../utils/timestampId.ts'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { FAST_STOCK_IN_RESTORE_HOST, minimizeWork } from '../../utils/minimizedWork.ts'
import { scopedWorkDraftKey } from '../../utils/workDrafts.ts'
import Modal from '../shared/Modal.tsx'
import ConfirmDialog, { type ConfirmReviewItem } from '../shared/ConfirmDialog.tsx'
import { StockLineChange } from '../shared/StockLineChange.tsx'
import DateEntryInput from '../shared/DateEntryInput.tsx'
import SearchInput from '../shared/SearchInput.tsx'
import ScanSearchButton from '../shared/ScanSearchButton.tsx'
import { useScannerWedge, type ScanOrigin } from '../shared/useScannerWedge.ts'
import { useSupplierSuggestions, type SupplierChoice } from '../shared/SupplierPickerField.tsx'
import SuggestionTextInput from '../shared/SuggestionTextInput.tsx'
import SavedReasonInput from '../inventory/SavedReasonInput.tsx'
import { IconField, InsetNumberField } from '../stock-session/StockSessionSharedDetails.tsx'
import PaginationControls, { clampPage, DEFAULT_PAGE_SIZE, TopPager } from '../shared/PaginationControls.tsx'
import InfoHint from '../shared/InfoHint.tsx'
import { ProductImg, ProductImagePlaceholder } from './shared/primitives.tsx'
import { batchDisplayLabel } from '../../utils/batchLabel.ts'
import CostCalculationFloat from '../shared/CostCalculationFloat.tsx'
import CostValue from '../shared/CostValue.tsx'
import { useApp } from '../../AppContext'
import { canEditAcquisitionCosts, canViewAcquisitionCosts } from '../../utils/acquisitionCostAccess.ts'
import { canViewSupplier } from '../../utils/supplierAccess.ts'

const FastStockInModal = lazyRetry(() => import('../inventory/FastStockInModal.tsx'), 'stock-session-fast-stock-in')

type T = (key: string) => string

// Supplier as one box, the Truck icon and the placeholder naming it -- the
// look of the Stock Session's own box (its copy is private to that float).
function CompactSupplierBox({ idPrefix, value, tr, onChange }: {
  idPrefix: string
  value: SupplierChoice
  tr: (key: string, fallback: string) => string
  onChange: (next: SupplierChoice) => void
}) {
  const { options, loading, ensureLoaded, handleChange } = useSupplierSuggestions(value, onChange)
  const label = tr('supplier', 'Supplier')
  const shown = value.supplierName.trim()
  return (
    <IconField icon={Truck} title={shown ? `${label}: ${shown}` : label}>
      <SuggestionTextInput
        id={`${idPrefix}-supplier`}
        value={value.supplierName}
        options={options}
        loading={loading}
        loadingLabel={tr('loading', 'Loading...')}
        onRequestOptions={ensureLoaded}
        ariaLabel={label}
        placeholder={label}
        inputClassName="input h-10 w-full min-w-0 pl-8 text-sm"
        onChange={handleChange}
      />
    </IconField>
  )
}
type Branch = { id?: string | number; name?: string }
type Row = {
  // N29: null for a line the Add-products session CREATED at quantity 0 --
  // there is no movement behind it, so nothing to revert. Such a line is
  // identified by session_line_id instead.
  id: number | null; session_line_id?: string | null
  product_id: number; product_name: string; barcode?: string | null; quantity: number
  sku?: string | null; image_path?: string | null
  branch_id?: number | null; branch_name?: string | null; user_name?: string | null; created_at: string
  reference_id?: number | string | null; batch_id?: number | null; batch_lot_code?: string | null; batch_received_at?: string | null
  batch_supplier_id?: number | null; batch_supplier_name?: string | null; movement_type: string
  unit?: string | null; brand?: string | null; category?: string | null; tag_label?: string | null; reason?: string | null
  unit_cost_usd?: number | null; total_cost_usd?: number | null
  selling_price_usd?: number | null; selling_price_khr?: number | null
  purchase_price_usd?: number | null; purchase_price_khr?: number | null
  cost_price_usd?: number | null; cost_price_khr?: number | null
  batch_unit_cost_usd?: number | null; batch_received_cost_usd?: number | null
  batch_payment_status?: string | null; batch_credit_due_date?: string | null
  batch_expiry_date?: string | null; batch_updated_at?: string | null
  batch_revision?: number | null
  batch_receipt_session_count?: number | null
  // N14: 1 when this line CREATED the product, 0 when it received into one
  // that already existed, null when the receipt did not come through the
  // stock-in session endpoint and therefore never recorded the answer.
  created_product?: number | null
  session_command_kind?: string | null
  // N6: how many edit rows the Worker folded into this line (0 = as saved).
  edit_count?: number | null
  // 1 while a Revert has this receipt undone: its stock went back and it left
  // the purchase (owner, 1 Oct 2026). The line stays listed as history.
  reverted?: number | null
  // Its own Revert exists, even if that Revert was reverted in turn: only the
  // chain's latest Revert can be reverted, from Stock Changes.
  has_revert?: number | null
  // U-records: the product's stock just before and just after this receipt,
  // derived by the Worker with the Stock Changes ledger's own expression.
  // null when there is no movement (a zero-quantity create) or the balance
  // could not be derived -- shown as "—", never guessed.
  before_qty?: number | null
  after_qty?: number | null
  // Owner, 26 Sep: the same receipt at the line's OWN branch (before_qty/
  // after_qty above are the total across branches). Same one statement.
  branch_before_qty?: number | null
  branch_after_qty?: number | null
  // U-records: the line as RECEIVED, before any N6 edit. The cost pair is
  // absent for a user without cost-view access (the Worker strips it).
  received_quantity?: number | null
  received_unit_cost_usd?: number | null
  received_total_cost_usd?: number | null
  // REVERT-SET: Sets still applied after this line on its product and branch,
  // which its Revert leaves in place (null = the Worker could not check).
  later_open_sets?: LaterOpenSet[] | null
}
type Session = {
  key: string; rows: Row[]; supplier: SupplierChoice; receivedDate: string; branchId: string
  branchName: string; userName: string; createdAt: string; quantity: number; lineCount: number; revertedLines: number
  costUsd: number | null; linesWithoutCost: number; paymentStatus: 'paid' | 'credit' | 'mixed' | ''
  creditDueDate: string; hasSharedBatch: boolean; hasMixedHeader: boolean
  // Active branches when the lines were read (the Worker counts them), so a
  // line's float collapses to one balance line once there is one branch.
  activeBranchCount?: number | null
}
// The write a ConfirmDialog is currently reviewing.
type SessionReview = { kind: 'header' } | { kind: 'line'; row: Row } | { kind: 'session' }

// A reverted receipt stays listed as history, marked, out of the totals.
function SessionRevertTag({ session, tr }: { session: Session; tr: (key: string, fallback: string) => string }) {
  if (!(session.revertedLines > 0)) return null
  const label = session.revertedLines >= session.lineCount
    ? tr('movement_reverted_chip', 'Reverted')
    : tr('stock_session_lines_reverted', '{count} reverted').replace('{count}', String(session.revertedLines))
  return <span className="block text-[10px] font-semibold text-gray-500 dark:text-gray-400">{label}</span>
}

function sessionCost(rows: Row[]): { costUsd: number | null; linesWithoutCost: number } {
  let total = 0
  let known = false
  let missing = 0
  const fallbackBatches = new Set<number>()
  for (const row of rows) {
    // A reverted receipt is no longer part of the purchase.
    if (Number(row.reverted)) continue
    // A product created at 0 cost nothing to receive: a KNOWN $0, not a
    // missing receipt-level cost.
    if (Math.abs(Number(row.quantity) || 0) === 0) { known = true; continue }
    const movementTotal = row.total_cost_usd == null ? null : Number(row.total_cost_usd)
    if (movementTotal != null && Number.isFinite(movementTotal) && movementTotal >= 0) {
      total += movementTotal; known = true; continue
    }
    const batchId = Number(row.batch_id) || 0
    const batchTotal = row.batch_received_cost_usd == null ? null : Number(row.batch_received_cost_usd)
    // A cumulative lot total is exact for a receipt only when the lot is tied
    // to one session. Count it once if that session has several movement rows.
    if (batchId && Number(row.batch_receipt_session_count) <= 1 && batchTotal != null && Number.isFinite(batchTotal) && batchTotal >= 0 && !fallbackBatches.has(batchId)) {
      fallbackBatches.add(batchId); total += batchTotal; known = true; continue
    }
    missing += 1
  }
  return { costUsd: known ? Math.round(total * 100) / 100 : null, linesWithoutCost: missing }
}

function revertLocked(row: Row): boolean {
  return Boolean(Number(row.reverted) || Number(row.has_revert))
}

function liveUnits(rows: Row[]): number {
  return rows.reduce((sum, row) => sum + (Number(row.reverted) ? 0 : Math.abs(Number(row.quantity) || 0)), 0)
}

// N14: the New/Existing pill. Deliberately three-valued -- a receipt taken
// through a path that leaves no stock_session_members row (fast stock-in's
// inline create, POST /batches, a legacy import) knows nothing about whether
// the product was new, and saying "Existing" for it would be a guess. Those
// rows get no pill and the column header's InfoHint says why.
function productOriginTag(row: Row, tr: (key: string, fallback: string) => string): { label: string; className: string } | null {
  if (row.created_product == null) return null
  return Number(row.created_product) === 1
    ? { label: tr('stock_session_new_product', 'New'), className: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-300' }
    : { label: tr('stock_session_existing_product', 'Existing'), className: 'bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-300' }
}

function paymentState(rows: Row[]): Session['paymentStatus'] {
  const values = [...new Set(rows.map((row) => String(row.batch_payment_status || '')).filter((value) => value === 'paid' || value === 'credit'))]
  return values.length > 1 ? 'mixed' : (values[0] as 'paid' | 'credit' | undefined) || ''
}

// React key + selection identity for a receipt line: the movement id when
// there is one, the session line id for a zero-quantity create.
function lineKey(row: Row): string {
  return row.id != null ? `movement:${row.id}` : `line:${row.session_line_id || row.product_id}`
}

function formatUsd(value: unknown): string {
  const amount = Number(value)
  return Number.isFinite(amount) ? `$${amount.toFixed(2)}` : '—'
}

function formatCostUsd(value: number): string {
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`
}

export default function StockInSessionsSection({ t, notify, branches, onChanged }: { t: T; notify: (message: string, kind?: string) => void; branches: Branch[]; onChanged: () => void }) {
  const tr = useCallback((key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }, [t])
  const receivedDateLabel = tr('received_date', 'Received date')
  const dueDateLabel = tr('due_date', 'Due date')
  const { fmtKHR, user } = useApp() as { fmtKHR: (value: unknown) => string; user: any }
  const canViewCosts = canViewAcquisitionCosts(user)
  const seesSupplier = canViewSupplier(user)
  // The Worker refuses a cost from anyone who is not an administrator, so
  // the field is only offered to those who have it.
  const canEditCosts = canViewCosts && canEditAcquisitionCosts(user)
  // N6: capture the complete attempt before dispatch. A retry after a lost
  // response sends that same body to reconcile the stored operation.
  const [lineEdit, setLineEdit] = useState<{ row: Row; draft: StockInLineEditDraft; requestId: string; noteRefusals?: number } | null>(null)
  const [pendingAttempt, setPendingAttempt] = useState<StockInLineEditAttempt | null>(null)
  const pendingAttemptRef = useRef<StockInLineEditAttempt | null>(null)
  const unknownAttemptRef = useRef<StockInLineEditAttempt | null>(null)
  const lineAttemptBusyRef = useRef(false)
  const sessionRemovalBusyRef = useRef(false)
  const reviewedRowsRef = useRef<Row[]>([])
  const actorRef = useRef(Number(user?.id) || null)
  actorRef.current = Number(user?.id) || null
  const rememberAttempt = (attempt: StockInLineEditAttempt | null) => {
    unknownAttemptRef.current = null
    pendingAttemptRef.current = attempt
    setPendingAttempt(attempt)
  }
  // P10-6: the calculated-cost float, opened from the "Catalog cost price" value below.
  const [costFloatOpen, setCostFloatOpen] = useState(false)
  const [sessions, setSessions] = useState<Session[]>([])
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  // Typing, the camera and the scanner gun all end here: a new search starts on page 1.
  const changeSearch = (value: string) => { setSearch(value); setPage(1) }
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  useScannerWedge({
    enabled: true,
    searchRef: searchInputRef,
    onScan: (code: string, origin: ScanOrigin) => {
      changeSearch(code)
      if (origin === 'field') notify(tr('scan_moved_to_search', 'Barcode moved to search'), 'info')
    },
  })
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE)
  const [totalSessions, setTotalSessions] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [opening, setOpening] = useState(false)
  const [selected, setSelected] = useState<Session | null>(null)
  const [selectedLine, setSelectedLine] = useState<Row | null>(null)
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  // Synchronous latch for a line removal (a ledger revert): `busy` only
  // blocks after a re-render, so a double tap could send two. The Worker
  // refuses the second (H-stock 2); this stops sending it.
  const removeInFlightRef = useRef(false)
  const [editDate, setEditDate] = useState('')
  const [editSupplier, setEditSupplier] = useState<SupplierChoice>({ supplierId: null, supplierName: '' })
  const [editPayment, setEditPayment] = useState<'paid' | 'credit'>('paid')
  const [editCreditDueDate, setEditCreditDueDate] = useState('')
  const [addMore, setAddMore] = useState<Session | null>(null)
  const [review, setReview] = useState<SessionReview | null>(null)
  // RET-D: WHY the last line edit / Revert was refused and WHERE the blocking
  // record is. Kept across the review reopen that follows a refusal.
  const [lineRefusal, setLineRefusal] = useState<StockRefusalInfo | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      const payload = await getStockInSessions({ page, pageSize, search }) as { sessions?: Array<Record<string, unknown>>; total?: number }
      if (!payload || !Array.isArray(payload.sessions)) {
        throw new Error(tr('stock_sessions_invalid_response', 'Stock-in sessions returned an unexpected response. Please retry.'))
      }
      const nextTotal = Math.max(0, Number(payload.total) || 0)
      const nextPage = clampPage(page, nextTotal, pageSize)
      if (nextPage !== page) {
        setPage(nextPage)
        return
      }
      const mapped = payload.sessions.map((row, index): Session => ({
        key: String(row.session_key || `session-row-${page}-${index + 1}`), rows: [], quantity: Number(row.quantity) || 0, lineCount: Number(row.line_count) || 0,
        revertedLines: Number(row.reverted_line_count) || 0,
        supplier: { supplierId: Number(row.supplier_id) || null, supplierName: Number(row.supplier_state_count) > 1 ? tr('mixed_suppliers', 'Multiple suppliers') : String(row.supplier_name || '') },
        receivedDate: String(row.received_at || ''), branchId: row.branch_id ? String(row.branch_id) : '',
        branchName: Number(row.branch_state_count) > 1 ? tr('multiple_branches', 'Multiple branches') : String(row.branch_name || ''),
        userName: Number(row.user_state_count) > 1 ? tr('multiple_users', 'Multiple users') : String(row.user_name || ''), createdAt: String(row.created_at || ''),
        // $0 is a real total when every line has a known cost (an all-zero
        // create session); '—' stays for lines whose cost was never recorded.
        costUsd: Number(row.movement_cost_usd) > 0 ? Number(row.movement_cost_usd) : (Number(row.lines_without_movement_cost) || 0) === 0 ? 0 : null,
        linesWithoutCost: Number(row.lines_without_movement_cost) || 0,
        paymentStatus: Number(row.payment_state_count) > 1 ? 'mixed' : (row.payment_status === 'paid' || row.payment_status === 'credit' ? row.payment_status : ''),
        creditDueDate: String(row.credit_due_date || ''), hasSharedBatch: false,
        hasMixedHeader: Number(row.supplier_state_count) > 1 || Number(row.branch_state_count) > 1 || Number(row.user_state_count) > 1,
      }))
      setSessions(mapped)
      setTotalSessions(nextTotal)
    } catch (error) {
      const message = error instanceof Error ? error.message : tr('load_failed', 'Not loaded')
      setLoadError(message)
      notify(message, 'error')
    } finally { setLoading(false) }
  }, [notify, page, pageSize, search, tr])
  useEffect(() => {
    const timer = window.setTimeout(() => { void load() }, 200)
    return () => window.clearTimeout(timer)
  }, [load])

  // N14: one date per business DAY on a divider row, and each session row then
  // carries only its wall clock -- the same treatment the Stock Changes ledger
  // has shipped since Aug 30 2026. The shared helper (utils/businessDayGroups)
  // keys on Asia/Phnom_Penh, not the device calendar, so a 23:30 Phnom Penh
  // receipt does not slide onto the neighbouring day for a device abroad.
  // Rows already arrive created_at DESC from GET /products/stock-in-sessions.
  const dayGroups = useMemo(() => groupByBusinessDay(sessions, (session) => session.createdAt), [sessions])

  const open = async (summary: Session, settledAttempt?: StockInLineEditAttempt, duringRemoval = false) => {
    if (opening || (sessionRemovalBusyRef.current && !settledAttempt && !duringRemoval) || (pendingAttemptRef.current && pendingAttemptRef.current !== settledAttempt)) return false
    const actor = actorRef.current
    setOpening(true)
    try {
      const payload = await getStockInSessionLines(summary.key) as { rows?: Row[]; truncated?: boolean; active_branch_count?: number | null }
      if (!payload || !Array.isArray(payload.rows)) {
        throw new Error(tr('stock_session_invalid_response', 'Stock-in session details returned an unexpected response. Please retry.'))
      }
      if (payload.truncated) throw new Error(tr('stock_session_too_large', 'This session has more than 2,000 lines. Narrow or split it before editing.'))
      if (actorRef.current !== actor || (settledAttempt && pendingAttemptRef.current !== settledAttempt)) return false
      const rows = payload.rows
      reviewedRowsRef.current = rows
      const cost = sessionCost(rows)
      const session = {
        // The lines are the Worker's current (edit-folded) figures; the header
        // total follows them so a just-edited line and the header agree.
        ...summary, rows, quantity: liveUnits(rows),
        costUsd: cost.costUsd, linesWithoutCost: cost.linesWithoutCost,
        paymentStatus: paymentState(rows), creditDueDate: rows.find((row) => row.batch_credit_due_date)?.batch_credit_due_date || '',
        hasSharedBatch: rows.some((row) => Number(row.batch_receipt_session_count) > 1),
        hasMixedHeader: summary.hasMixedHeader,
        activeBranchCount: payload.active_branch_count ?? null,
      } satisfies Session
      if (settledAttempt) rememberAttempt(null)
      else setLineRefusal(null)
      setSelected(session); setSelectedLine(null); setLineEdit(null); setReview(null); setEditing(false); setEditDate(session.receivedDate); setEditSupplier(session.supplier)
      setEditPayment(session.paymentStatus === 'credit' ? 'credit' : 'paid'); setEditCreditDueDate(session.creditDueDate)
      return true
    } catch (error) {
      notify(error instanceof Error ? error.message : tr('load_failed', 'Not loaded'), 'error')
      return false
    } finally { setOpening(false) }
  }
  // RET-D: Stock Changes links a stock-in correction row here (WHERE: the line
  // it corrects). Read that receipt row through the ledger kernel and open its
  // session; a legacy receipt with no session key falls back to a product search.
  const openRef = useRef(open)
  openRef.current = open
  useEffect(() => {
    const consume = async () => {
      const lineId = takeStockInLineFocus()
      if (!lineId) return
      try {
        const response = await getStockLedger({ movementId: lineId, page: 1, pageSize: 1 }) as { items?: Array<Record<string, unknown>> }
        const row = Array.isArray(response?.items) ? response.items[0] : undefined
        if (!row) throw new Error(tr('revert_err_movement_not_found', 'This change no longer exists. Refresh and try again.'))
        const key = stockInSessionKeyForReceipt(row.reference_id)
        if (!key) { setSearch(String(row.product_name || '')); setPage(1); return }
        await openRef.current({
          key, rows: [], quantity: 0, lineCount: 0, revertedLines: 0, costUsd: null, linesWithoutCost: 0,
          supplier: { supplierId: Number(row.batch_supplier_id) || null, supplierName: String(row.batch_supplier_name || '') },
          receivedDate: String(row.batch_received_at || ''), branchId: row.branch_id ? String(row.branch_id) : '',
          branchName: String(row.branch_name || ''), userName: String(row.user_name || ''), createdAt: String(row.created_at || ''),
          paymentStatus: '', creditDueDate: '', hasSharedBatch: false, hasMixedHeader: false,
        })
      } catch (error) { notify(error instanceof Error ? error.message : tr('load_failed', 'Not loaded'), 'error') }
    }
    const onFocus = () => { void consume() }
    onFocus()
    window.addEventListener(STOCK_IN_LINE_FOCUS_EVENT, onFocus)
    return () => window.removeEventListener(STOCK_IN_LINE_FOCUS_EVENT, onFocus)
  }, [notify, tr])
  // Why a header edit cannot be saved, or null. Checked when the review opens
  // AND again by saveHeader, which stays the one gate a confirm runs through.
  const headerSaveRefusal = (session: Session): string | null => {
    if (session.hasSharedBatch || session.hasMixedHeader) {
      return tr('shared_batch_session_edit_blocked', 'This session shares a received date with another receipt. Review both receipts before editing it; changing it here could rewrite another session.')
    }
    if (editPayment === 'credit' && !editCreditDueDate.trim()) return tr('fast_stockin_credit_due', 'Not Yet Paid stock needs a due date')
    return null
  }
  const saveHeader = async () => {
    if (!selected || busy || pendingAttemptRef.current || lineAttemptBusyRef.current || sessionRemovalBusyRef.current) return
    const refusal = headerSaveRefusal(selected)
    if (refusal) { notify(refusal, 'error'); return }
    setBusy(true)
    try {
      const batches = new Map<number, Row>()
      for (const row of selected.rows) if (Number(row.batch_id)) batches.set(Number(row.batch_id), row)
      for (const [batchId, row] of batches) await updateBatch(batchId, {
        receivedAt: editDate || null,
        supplierId: editSupplier.supplierId,
        supplierName: editSupplier.supplierName,
        paymentStatus: editPayment,
        creditDueDate: editPayment === 'credit' ? editCreditDueDate : null,
        expectedUpdatedAt: row.batch_updated_at || null,
      })
      notify(tr('stock_session_updated', 'Stock-in session updated'))
      setEditing(false); setSelected(null); await load(); onChanged()
    } catch (error) { notify(error instanceof Error ? error.message : tr('update_failed', 'Changes not saved'), 'error') }
    finally { setBusy(false) }
  }
  // N6: a line edited after it was saved is no longer just its receipt row, so
  // the ledger revert would take back the ORIGINAL quantity (the Worker
  // refuses it). Removing such a line is an edit to 0 -- a correction, never a
  // loss -- through the same guarded writer.
  const removeLine = (row: Row) => Number(row.edit_count) > 0 && row.id != null
    ? editStockInLine(row.id, lineRemovalAttempt(row).body)
    : revertStockMovement(row.id as number)
  const removeRow = async (row: Row) => {
    if (pendingAttemptRef.current || lineAttemptBusyRef.current || sessionRemovalBusyRef.current) return
    if (row.id == null) return
    if (revertLocked(row)) return
    if (busy) return
    if (removeInFlightRef.current) return
    if (Number(row.edit_count) > 0 && selected) {
      try { await commitLineAttempt(lineRemovalAttempt(row), selected, () => removeLine(row)) }
      catch (error) { notify(stockInLineEditErrorText(error, tr), 'error'); setLineRefusal(stockRefusalInfo(error, tr)) }
      return
    }
    removeInFlightRef.current = true
    setBusy(true)
    try { await removeLine(row); notify(tr('movement_reverted', 'Change reverted')); setSelected(null); await load(); onChanged() }
    catch (error) { notify(Number(row.edit_count) > 0 ? stockInLineEditErrorText(error, tr) : stockRevertErrorText(error, tr), 'error'); setLineRefusal(stockRefusalInfo(error, tr)) }
    finally { removeInFlightRef.current = false; setBusy(false) }
  }
  const startLineEdit = (row: Row) => {
    if (opening || !isStockInLineEditable(row) || busy || pendingAttemptRef.current || lineAttemptBusyRef.current || sessionRemovalBusyRef.current) return
    setSelectedLine(null)
    setEditing(false)
    setLineRefusal(null)
    setLineEdit({ row, draft: stockInLineDraft(row), requestId: newStockInLineEditRequestId() })
  }
  const patchLineDraft = (patch: Partial<StockInLineEditDraft>) => {
    if (sessionRemovalBusyRef.current) return
    if (pendingAttemptRef.current || lineAttemptBusyRef.current) return
    setLineEdit((current) => current ? { ...current, draft: { ...current.draft, ...patch } } : current)
  }
  const cancelLineEdit = () => { if (!pendingAttemptRef.current && !lineAttemptBusyRef.current && !sessionRemovalBusyRef.current) setLineEdit(null) }
  const closeSession = () => { if (!pendingAttemptRef.current && !lineAttemptBusyRef.current && !sessionRemovalBusyRef.current) { setSelected(null); setLineRefusal(null) } }
  const closeLine = () => { setSelectedLine(null); setCostFloatOpen(false) }
  const editHeader = () => {
    if (opening || busy || pendingAttemptRef.current || lineAttemptBusyRef.current || sessionRemovalBusyRef.current) return
    setEditing(true)
  }
  const addMoreStock = () => {
    if (!selected || busy || pendingAttemptRef.current || lineAttemptBusyRef.current || sessionRemovalBusyRef.current) return
    setAddMore(selected); setSelected(null)
  }

  const lineRemovalAttempt = (row: Row): StockInLineEditAttempt => {
    const pending = pendingAttemptRef.current
    if (pending && pending.movementId === row.id && pending.actorId === actorRef.current && pending.body.quantity === 0) return pending
    if (pending || row.id == null || actorRef.current == null) throw new Error(tr('access_denied', 'Access Denied'))
    const requestId = newStockInLineEditRequestId()
    const draft = { ...stockInLineDraft(row), quantity: '0' }
    const built = buildStockInLineRevertBody(row, requestId)
    if (!built.ok) throw new Error(tr(built.errorKey, built.fallback))
    const attempt = freezeStockInLineEditAttempt(actorRef.current, row.id, built.body)
    setLineEdit({ row, draft, requestId }); setEditing(false)
    rememberAttempt(attempt)
    return attempt
  }

  const commitLineAttempt = async (attempt: StockInLineEditAttempt, summary: Session, dispatch?: () => Promise<unknown>): Promise<boolean> => {
    if (lineAttemptBusyRef.current || pendingAttemptRef.current !== attempt || actorRef.current !== attempt.actorId) return false
    lineAttemptBusyRef.current = true
    setBusy(true)
    try {
      const response = await (dispatch ? dispatch() : editStockInLine(attempt.movementId, attempt.body))
      if (actorRef.current !== attempt.actorId) { unknownAttemptRef.current = attempt; return false }
      if (!isStockInLineEditAcknowledged(response, attempt)) {
        throw Object.assign(new Error(tr('stock_in_line_pending', 'This edit is not confirmed yet. Retry to check it before making another change.')), { outcome: 'unknown' })
      }
      notify(tr('stock_in_line_updated', 'Stock-in line updated'))
      await load(); onChanged()
      // Keep the frozen attempt until a fresh review arrives. If that read
      // fails, retry still reconciles the same receipt instead of a new edit.
      return await open(summary, attempt)
    } catch (error) {
      if (actorRef.current !== attempt.actorId) { unknownAttemptRef.current = attempt; return false }
      notify(stockInLineEditErrorText(error, tr), 'error')
      setLineRefusal(stockRefusalInfo(error, tr))
      if (isKnownStockInLineEditRefusal(error, unknownAttemptRef.current === attempt)) await open(summary, attempt)
      else unknownAttemptRef.current = attempt
      return false
    } finally { lineAttemptBusyRef.current = false; setBusy(sessionRemovalBusyRef.current) }
  }

  const saveLineEdit = async () => {
    if (!lineEdit || !selected || busy || lineAttemptBusyRef.current || sessionRemovalBusyRef.current || lineEdit.row.id == null || actorRef.current == null) return
    let attempt = pendingAttemptRef.current
    if (!attempt) {
      const built = buildStockInLineEditBody(lineEdit.row, lineEdit.draft, lineEdit.requestId, canEditCosts)
      // A missing Note is marked in its own field.
      if (!built.ok && built.field === 'note') { setLineEdit({ ...lineEdit, noteRefusals: (lineEdit.noteRefusals ?? 0) + 1 }); return }
      if (!built.ok) { notify(tr(built.errorKey, built.fallback), 'error'); return }
      if (!built.changed) { setLineEdit(null); return }
      attempt = freezeStockInLineEditAttempt(actorRef.current, lineEdit.row.id, built.body)
      rememberAttempt(attempt)
    }
    await commitLineAttempt(attempt, selected)
  }
  // Only lines with a movement can be reversed; a product created at 0 left
  // no stock to take back and stays as history, and a reverted line is done.
  const revertibleRows = selected ? selected.rows.filter((row) => row.id != null && !revertLocked(row)) : []
  const allLinesReverted = selected ? selected.rows.some(revertLocked) && !revertibleRows.length : false
  const editableLots = selected ? selected.rows.some((row) => Number(row.batch_id) > 0) : false
  const removeSession = async () => {
    if (!selected || busy || pendingAttemptRef.current || lineAttemptBusyRef.current || sessionRemovalBusyRef.current || !revertibleRows.length) return
    sessionRemovalBusyRef.current = true
    const actor = actorRef.current
    setBusy(true)
    try {
      // A preceding removal can change another line's lot revision. Keep the
      // original selection of ids, but take every request from the new review.
      for (const original of revertibleRows) if (original.id != null) {
        if (actorRef.current !== actor) return
        const row = reviewedRowsRef.current.find((candidate) => candidate.id === original.id)
        if (!row || row.id == null) continue
        if (Number(row.edit_count) > 0) {
          if (!await commitLineAttempt(lineRemovalAttempt(row), selected, () => removeLine(row))) return
        } else {
          await removeLine(row)
          if (actorRef.current !== actor) return
          if (!await open(selected, undefined, true)) return
        }
      }
      notify(tr('stock_session_reverted', 'Stock-in session reverted'))
      setSelected(null); await load(); onChanged()
    } catch (error) { notify(error instanceof Error ? stockRevertErrorText(error, tr) : tr('update_failed', 'Changes not saved'), 'error'); setLineRefusal(stockRefusalInfo(error, tr)) }
    finally { sessionRemovalBusyRef.current = false; setBusy(false) }
  }

  // U-records, owner rule: a mutating action is reviewed in the ONE shared
  // ConfirmDialog -- never native confirm() -- and the review names each value
  // before and after. These only OPEN the review; saveHeader / removeRow /
  // removeSession above stay the single gate, re-checking every lock when the
  // operator confirms.
  const writeLocked = () => busy || Boolean(pendingAttemptRef.current) || lineAttemptBusyRef.current || sessionRemovalBusyRef.current
  const reviewHeaderSave = () => {
    if (!selected || writeLocked()) return
    const refusal = headerSaveRefusal(selected)
    if (refusal) { notify(refusal, 'error'); return }
    setReview({ kind: 'header' })
  }
  const reviewLineRemoval = (row: Row) => { if (row.id != null && !revertLocked(row) && !writeLocked()) setReview({ kind: 'line', row }) }
  const reviewSessionRemoval = () => { if (selected && revertibleRows.length && !writeLocked()) setReview({ kind: 'session' }) }
  const confirmReview = () => {
    const current = review
    setReview(null)
    if (current?.kind === 'header') void saveHeader()
    else if (current?.kind === 'line') void removeRow(current.row)
    else if (current?.kind === 'session') void removeSession()
  }
  const paymentLabel = (status: string) => status === 'credit' ? tr('on_credit', 'Not Yet Paid') : status === 'paid' ? tr('paid', 'Paid') : tr('not_recorded', 'Not recorded')
  const change = (before: string, after: string) => `${before || '—'} → ${after || '—'}`
  const reviewItems = (current: SessionReview, session: Session): ConfirmReviewItem[] => {
    if (current.kind === 'header') {
      const noSupplier = tr('no_supplier_recorded', 'No supplier')
      return [
        { label: tr('lines', 'Lines'), value: String(session.rows.length) },
        { label: tr('received_date', 'Received date'), value: change(fmtDate(session.receivedDate || session.createdAt), editDate ? fmtDate(editDate) : '') },
        ...(seesSupplier ? [{ label: tr('supplier', 'Supplier'), value: change(session.supplier.supplierName || noSupplier, editSupplier.supplierName || noSupplier) }] : []),
        { label: tr('payment', 'Payment'), value: change(paymentLabel(session.paymentStatus), paymentLabel(editPayment)) },
        ...(session.paymentStatus === 'credit' || editPayment === 'credit' ? [{
          label: tr('due_date', 'Due date'),
          value: change(session.creditDueDate ? fmtDate(session.creditDueDate) : '', editPayment === 'credit' && editCreditDueDate ? fmtDate(editCreditDueDate) : ''),
        }] : []),
      ]
    }
    const rows = current.kind === 'line' ? [current.row] : revertibleRows
    const units = rows.reduce((sum, row) => sum + Math.abs(Number(row.quantity) || 0), 0)
    // REVERT-SET: a Set made after these lines stays applied -- say so before
    // the operator confirms (owner report, 6 Oct 2026).
    const laterSets = [...new Map(rows.flatMap((row) => row.later_open_sets ?? []).map((set) => [set.movementId, set])).values()]
    const warning = laterSetsWarning(laterSets, tr, fmtDate)
    return [
      current.kind === 'line'
        ? { label: tr('product', 'Product'), value: current.row.product_name }
        : { label: tr('lines', 'Lines'), value: String(rows.length) },
      ...(current.kind === 'line' && current.row.batch_received_at
        ? [{ label: receivedDateLabel, value: fmtDate(current.row.batch_received_at) }]
        : []),
      // The line's own quantity, before -> after the reversal.
      { label: tr('quantity', 'Quantity'), value: change(`+${units}`, '0') },
      ...(warning ? [{ label: tr('movement_type_stock_set', 'Set stock'), value: warning }] : []),
    ]
  }

  const pager = (
    <PaginationControls compact rangeAsPageSize page={page} pageSize={pageSize} totalItems={totalSessions} label={tr('stock_in_sessions', 'stock-in sessions')} t={t} onPageChange={setPage} onPageSizeChange={(size) => { setPageSize(size); setPage(1) }} />
  )
  return <div className="space-y-3">
    <div className="sticky top-0 z-20 flex gap-2 bg-gray-50 py-1 dark:bg-gray-900">
      <div className="min-w-0 flex-1"><SearchInput id="stock-in-session-search" inputRef={searchInputRef} value={search} onChange={changeSearch} placeholder={tr('search_stock_sessions', 'Search products, suppliers, users…')} /></div>
      <ScanSearchButton onDetected={changeSearch} t={t} />
    </div>
    <div className="flex justify-center"><TopPager>{pager}</TopPager></div>
    {loading ? <div className="py-10 text-center text-sm text-gray-400">{tr('loading', 'Loading')}…</div> : loadError ? <div role="alert" className="ui-error py-4 text-center"><p><Sentences text={loadError} /></p><button type="button" className="btn-secondary mt-3 h-9 px-3 text-xs" onClick={() => void load()}>{tr('retry', 'Retry')}</button></div> : !sessions.length ? <div className="rounded-xl border border-dashed border-gray-200 py-10 text-center text-sm text-gray-400 dark:border-gray-700">{tr('no_stock_sessions', 'No stock-in sessions found')}</div> : (<>
      <div className="desktop-dense-only dense-data-shell">
        <div className="scroll-x">
          <table className="dense-data-table min-w-[900px] beside-table" aria-label={tr('stock_in_sessions', 'Stock-in Sessions')}>
            <colgroup><col className="w-[8rem] beside:!w-28" />{seesSupplier ? <col className="w-[18%] beside:!w-auto" /> : null}<col className="beside:hidden w-[15%]" /><col className="beside:hidden w-[14%]" /><col className="w-[12%] beside:!w-[5.5rem]" /><col className="beside:hidden w-[4.5rem]" /><col className="w-[7rem] beside:!w-[4.5rem]" />{canViewCosts ? <col className="beside:hidden w-[7rem]" /> : null}<col className="beside:hidden" /><HiddenColumns count={canViewCosts ? 5 : 4} /></colgroup>
            <thead><tr><th>{tr('session_id', 'Session ID')}</th>{seesSupplier ? <th data-tone="blue">{tr('supplier', 'Supplier')}</th> : null}<th className="beside:hidden">{tr('branch', 'Branch')}</th><th className="beside:hidden">{tr('cashier_user', 'User')}</th><th data-tone="violet">{tr('payment', 'Payment')}</th><th className="beside:hidden text-right">{tr('items', 'Items')}</th><th data-tone="emerald" className="text-right">{tr('quantity', 'Quantity')}</th>{canViewCosts ? <th data-tone="amber" className="beside:hidden text-right">{tr('total_cost', 'Total cost')}</th> : null}<th className="beside:hidden">{tr('time', 'Time')}</th></tr></thead>
            <tbody>{dayGroups.flatMap((group) => [
              <tr key={`day-${group.key}`} className="dense-day-row"><td colSpan={(canViewCosts ? 9 : 8) - (seesSupplier ? 0 : 1)}>{group.key} · {group.rows.length}</td></tr>,
              ...group.rows.map((session) => <tr key={session.key} aria-current={selected?.key === session.key ? 'true' : undefined} data-clickable="true" tabIndex={0} onClick={() => void open(session)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); void open(session) } }} aria-label={`${seesSupplier ? session.supplier.supplierName || tr('no_supplier_recorded', 'No supplier') : stockSessionId(session.createdAt) || session.key}, ${session.quantity}`}>
              <td><span className="dense-cell-truncate dense-id font-semibold text-blue-700 dark:text-blue-300" title={session.key}>{stockSessionId(session.createdAt) || session.key}</span><SessionRevertTag session={session} tr={tr} /></td>
              {seesSupplier ? <td><span className="detail-scroll-text font-semibold">{session.supplier.supplierName || tr('no_supplier_recorded', 'No supplier')}</span></td> : null}
              <td className="beside:hidden"><span className="detail-scroll-text">{session.branchName || '—'}</span></td>
              <td className="beside:hidden"><span className="detail-scroll-text">{session.userName || tr('unknown_user', 'Unknown user')}</span></td>
              <td><span className={`inline-flex rounded px-1.5 py-0.5 font-semibold ${session.paymentStatus === 'credit' ? 'bg-amber-50 text-amber-700 dark:bg-amber-900/20 dark:text-amber-300' : session.paymentStatus === 'paid' ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-300' : 'bg-gray-100 text-gray-500 dark:bg-gray-800'}`}>{session.paymentStatus === 'credit' ? tr('on_credit', 'Not Yet Paid') : session.paymentStatus === 'paid' ? tr('paid', 'Paid') : tr('not_recorded', 'Not recorded')}</span></td>
              <td className="beside:hidden text-right tabular-nums text-gray-500">{session.lineCount}</td>
              <td className="text-right font-bold tabular-nums text-emerald-600">+{session.quantity}</td>
              {canViewCosts ? <td className="beside:hidden text-right font-semibold tabular-nums">{session.costUsd == null ? '—' : `$${session.costUsd.toFixed(2)}`}</td> : null}
              {/* Time only -- the day divider above carries the date, and the
                  full stamp stays revealable on hover (truncated-text rule). */}
              <td className="beside:hidden"><span className="dense-cell-truncate tabular-nums" title={fmtDateTime24(session.createdAt)}>{fmtClock24(session.createdAt)}</span></td>
            </tr>),
            ])}</tbody>
          </table>
        </div>
      </div>
      <div className="mobile-cards-only space-y-1.5">{dayGroups.flatMap((group) => [
        <div key={`day-${group.key}`} className="px-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wide text-gray-400">{group.key} · {group.rows.length}</div>,
        ...group.rows.map((session) => <button key={session.key} type="button" disabled={opening} onClick={() => void open(session)} className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-lg border border-gray-200 bg-white px-3 py-2 text-left shadow-sm hover:border-blue-300 disabled:opacity-60 dark:border-gray-700 dark:bg-gray-900">
          <span className="min-w-0">{seesSupplier ? <span className="block detail-scroll-text text-sm font-semibold text-gray-900 dark:text-white">{session.supplier.supplierName || tr('no_supplier_recorded', 'No supplier')}</span> : null}<SessionRevertTag session={session} tr={tr} /><span className="block detail-scroll-text dense-id text-gray-400" title={fmtDateTime24(session.createdAt)}>{stockSessionId(session.createdAt) || session.key} · {fmtClock24(session.createdAt)}</span><span className="block detail-scroll-text text-[11px] text-gray-400">{session.branchName || '—'} · {session.userName || tr('unknown_user', 'Unknown user')} · {session.lineCount} {tr('items', 'Items').toLowerCase()}</span></span>
          <span className="shrink-0 text-right"><span className="block text-sm font-bold text-emerald-600">+{session.quantity}</span>{canViewCosts ? <span className="block text-[11px] font-semibold text-gray-500">{session.costUsd == null ? '—' : `$${session.costUsd.toFixed(2)}`}</span> : null}</span>
        </button>),
      ])}</div>
    </>)}
    <div className="flex justify-center">{pager}</div>

    {/* S4-14: the id the list row shows is repeated in the title, so the row
        an operator clicked and the receipt they read back are the same thing. */}
    {selected ? <Modal title={`${tr('stock_in_session', 'Stock-in session')}${stockSessionId(selected.createdAt) ? ` · ${stockSessionId(selected.createdAt)}` : ''}`} onClose={closeSession} closeDisabled={busy || Boolean(pendingAttempt)} size="lg" beside unsavedChanges={{ dirty: editing || Boolean(lineEdit) || Boolean(pendingAttempt) }}>
      <div className="space-y-3">
        {editing ? <div className="space-y-1.5 rounded-lg bg-gray-50 p-2.5 dark:bg-gray-800/60">
          <div className="grid grid-cols-2 gap-1.5">
            <IconField icon={CalendarDays} title={receivedDateLabel}>
              <DateEntryInput when="past" className="h-10 w-full pl-8 text-sm" t={t} ariaLabel={receivedDateLabel} placeholder={receivedDateLabel} value={String(editDate || '').slice(0, 10)} onChange={(iso) => setEditDate(iso)} />
            </IconField>
            {seesSupplier ? <CompactSupplierBox idPrefix="stock-session-edit" value={editSupplier} onChange={setEditSupplier} tr={tr} /> : null}
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <div role="radiogroup" aria-label={tr('payment', 'Payment')} className="grid h-10 grid-cols-2 gap-0.5 rounded-xl bg-gray-100 p-0.5 dark:bg-gray-900/60">
              {(['paid', 'credit'] as const).map((status) => (
                <button key={status} type="button" role="radio" aria-checked={editPayment === status} onClick={() => setEditPayment(status)} className={`rounded-[0.6rem] px-1 text-sm font-semibold ${editPayment === status ? 'bg-white text-blue-700 shadow-sm dark:bg-gray-800 dark:text-blue-300' : 'text-gray-600 dark:text-gray-300'}`}>
                  {status === 'paid' ? tr('paid', 'Paid') : tr('on_credit', 'Not Yet Paid')}
                </button>
              ))}
            </div>
            <IconField icon={CalendarClock} title={dueDateLabel}>
              <DateEntryInput when="future" className="h-10 w-full pl-8 text-sm" t={t} ariaLabel={dueDateLabel} placeholder={dueDateLabel} disabled={editPayment !== 'credit'} value={editPayment === 'credit' ? String(editCreditDueDate || '').slice(0, 10) : ''} onChange={(iso) => setEditCreditDueDate(iso)} />
            </IconField>
          </div>
          {selected.hasSharedBatch || selected.hasMixedHeader ? <div className="text-[11px] text-amber-700 dark:text-amber-300"><Sentences text={tr('shared_batch_session_edit_blocked', 'This session contains shared received dates or mixed linked headers. Review its receipts before editing; changing them together could rewrite another session.')} /></div> : null}
        </div> : <div className="beside-pair grid grid-cols-2 gap-x-3 gap-y-1 rounded-lg bg-gray-50 p-2.5 text-xs dark:bg-gray-800/60 sm:grid-cols-4">
          <div className="col-span-2 min-w-0 sm:col-span-1">{seesSupplier ? <div className="detail-scroll-text font-semibold text-gray-900 dark:text-white">{selected.supplier.supplierName || tr('no_supplier_recorded', 'No supplier')}</div> : null}<div className="detail-scroll-text text-gray-400">{selected.branchName || '—'}</div></div>
          <div><div className="text-gray-400">{tr('received_date', 'Received date')}</div><div className="text-gray-700 dark:text-gray-200">{fmtDate(selected.receivedDate || selected.createdAt)}</div></div>
          <div><div className="text-gray-400">{tr('recorded', 'Recorded')}</div><div className="text-gray-700 dark:text-gray-200">{fmtDateTime24(selected.createdAt)}</div></div>
          <div><div className="text-gray-400">{tr('cashier_user', 'User')}</div><div className="detail-scroll-text text-gray-700 dark:text-gray-200">{selected.userName || tr('unknown_user', 'Unknown user')}</div></div>
          {canViewCosts ? <div><div className="text-gray-400">{tr('total_cost', 'Total cost')}</div><div className="font-semibold text-gray-700 dark:text-gray-200">{selected.costUsd == null ? '—' : `$${selected.costUsd.toFixed(2)}`}</div></div> : null}
          <div><div className="text-gray-400">{tr('payment', 'Payment')}</div><div className="text-gray-700 dark:text-gray-200">{selected.paymentStatus === 'credit' ? `${tr('on_credit', 'Not Yet Paid')}${selected.creditDueDate ? ` · ${fmtDate(selected.creditDueDate)}` : ''}` : selected.paymentStatus === 'paid' ? tr('paid', 'Paid') : tr('not_recorded', 'Not recorded')}</div></div>
          <div><div className="text-gray-400">{tr('quantity', 'Quantity')}</div><div className="font-semibold text-emerald-600">+{selected.quantity} <span className="font-normal text-gray-400">· {selected.rows.length} {tr('items', 'Items').toLowerCase()}</span></div></div>
          {canViewCosts && selected.linesWithoutCost ? <div className="col-span-2 text-[11px] text-amber-700 dark:text-amber-300 sm:col-span-4">{selected.linesWithoutCost} {tr('stock_lines_without_cost', 'line(s) have no receipt-level cost. Shared received-date totals are not guessed.')}</div> : null}
        </div>}
        {lineRefusal ? <StockRefusalLine info={lineRefusal} /> : null}
        {/* N6: edit one saved line. Compact: two columns on a phone, one row of
            four on desktop; the Worker decides what the lot allows. */}
        {lineEdit ? <div data-testid="stock-in-line-editor" className="space-y-2 rounded-xl border border-blue-100 bg-blue-50/55 p-2.5 text-xs dark:border-blue-900/60 dark:bg-blue-950/20">
          <div className="flex min-w-0 items-center gap-2"><Pencil className="h-3.5 w-3.5 shrink-0 text-blue-600" /><span className="min-w-0 break-words font-semibold text-gray-900 dark:text-white">{lineEdit.row.product_name}</span></div>
          <fieldset disabled={busy || Boolean(pendingAttempt)} className="beside-pair grid grid-cols-2 gap-1.5 sm:grid-cols-4">
            <InsetNumberField label={tr('quantity', 'Quantity')} value={lineEdit.draft.quantity} onChange={(next) => patchLineDraft({ quantity: next })} step="any" />
            {canEditCosts ? <InsetNumberField label={tr('unit_cost', 'Unit cost')} title={`${tr('unit_cost', 'Unit cost')} (USD)`} value={lineEdit.draft.unitCostUsd} onChange={(next) => patchLineDraft({ unitCostUsd: next })} step="any" /> : null}
            <IconField icon={CalendarDays} title={receivedDateLabel}>
              <DateEntryInput when="past" className="h-10 w-full pl-8 text-sm" t={t} ariaLabel={receivedDateLabel} placeholder={receivedDateLabel} value={lineEdit.draft.receivedDate} onChange={(iso) => patchLineDraft({ receivedDate: iso })} />
            </IconField>
            {seesSupplier ? <CompactSupplierBox idPrefix="stock-in-line-edit" value={{ supplierId: lineEdit.draft.supplierId, supplierName: lineEdit.draft.supplierName }} onChange={(choice) => patchLineDraft({ supplierId: choice.supplierId ?? null, supplierName: choice.supplierName || '' })} tr={tr} /> : null}
            {stockInLineAsks(lineEdit.row, lineEdit.draft.quantity) && pendingAttempt?.body.revert !== true ? <div className="col-span-2 sm:col-span-4">
              <StockKindNote asks="note" tr={tr} value={{ reason: '', note: lineEdit.draft.reason }} refusals={lineEdit.noteRefusals} onChange={(next) => patchLineDraft({ reason: next.note })} onEnter={() => void saveLineEdit()} />
              <p className="mt-1 text-[11px] text-gray-600 dark:text-gray-300">{tr('stock_in_line_not_a_loss', 'For broken or lost goods, use Remove Stock.')}</p>
            </div> : <IconField icon={MessageSquare} title={tr('reason', 'Reason')} className="col-span-2 sm:col-span-4">
              <SavedReasonInput type="adjust" id="stock-in-line-reason" inputClassName="input h-10 w-full pl-8 text-sm" inputProps={{ maxLength: 512 }} ariaLabel={tr('reason', 'Reason')} value={lineEdit.draft.reason} placeholder={tr('stock_in_line_edit_reason_placeholder', 'e.g. typo on the invoice')} onChange={(reason) => patchLineDraft({ reason })} />
            </IconField>}
          </fieldset>
          <div className="text-[11px] text-gray-500 dark:text-gray-400"><Sentences text={tr('stock_in_line_edit_hint', 'Units already sold cannot be taken back.')} /></div>
          {pendingAttempt ? <p role="status" className="text-[11px] text-amber-700 dark:text-amber-300"><Sentences text={tr('stock_in_line_pending', 'This edit is not confirmed yet. Retry to check it before making another change.')} /></p> : null}
          <div className="compact-action-row"><button type="button" disabled={busy || (pendingAttempt != null && pendingAttempt.actorId !== actorRef.current)} className="btn-primary h-8 px-2.5 text-xs" onClick={() => void saveLineEdit()}>{pendingAttempt ? tr('retry', 'Retry') : tr('save', 'Save')}</button><button type="button" disabled={busy || Boolean(pendingAttempt)} className="btn-secondary h-8 px-2.5 text-xs" onClick={cancelLineEdit}>{tr('cancel', 'Cancel')}</button></div>
        </div> : null}
        <div className="desktop-dense-only dense-data-shell">
          {/* N26: the Product column takes every pixel the fixed columns do
              not need, and the name WRAPS inside it -- "did not show the
              products full name, got cut by elipses". The barcode sits under
              the name instead of competing with it for width. */}
          <div className="scroll-x"><table className="dense-data-table min-w-[720px] lg:min-w-0">
            <colgroup><col /><col className="w-[7rem]" /><col className="w-[22%]" /><col className="w-[6rem]" />{canViewCosts ? <col className="w-[7rem]" /> : null}<col className="w-16" /></colgroup>
            <thead><tr><th data-tone="blue"><span className="inline-flex items-center gap-1">{tr('product', 'Product')}<InfoHint label={tr('product', 'Product')} text={tr('stock_session_origin_hint', 'New means this session created the product; Existing means it received into a product already in the catalogue. Receipts recorded outside an Add-products session carry no marker.')} /></span></th><th>{tr('batch', 'Received date')}</th><th>{tr('reason', 'Reason')}</th><th data-tone="emerald" className="text-right">{tr('quantity', 'Quantity')}</th>{canViewCosts ? <th data-tone="amber" className="text-right">{tr('cost_price', 'Cost price')}</th> : null}<th aria-label={tr('actions', 'Actions')} /></tr></thead>
            <tbody>{selected.rows.map((row) => {

              const originTag = productOriginTag(row, tr)
              return <tr key={lineKey(row)} className={selectedLine === row ? 'bg-blue-50/70 dark:bg-blue-950/20' : ''}>
                <td><button type="button" onClick={() => setSelectedLine(row)} className="grid min-w-0 grid-cols-[2rem_minmax(0,1fr)] items-start gap-2 text-left hover:text-blue-700 dark:hover:text-blue-300"><span>{row.image_path ? <ProductImg src={row.image_path} alt="" className="h-8 w-8 rounded object-cover" /> : <ProductImagePlaceholder compact className="h-8 w-8 rounded" />}</span><span className="min-w-0 whitespace-normal"><span className="flex min-w-0 flex-wrap items-center gap-1"><span className="break-words font-semibold">{row.product_name}</span>{originTag ? <span className={`shrink-0 rounded px-1 py-0.5 text-[10px] font-semibold ${originTag.className}`}>{originTag.label}</span> : null}{Number(row.edit_count) > 0 ? <span className="shrink-0 rounded bg-blue-50 px-1 py-0.5 text-[10px] font-semibold text-blue-700 dark:bg-blue-900/20 dark:text-blue-300">{tr('stock_in_line_edited', 'Edited')}</span> : null}{Number(row.reverted) ? <span className="shrink-0 rounded bg-gray-100 px-1 py-0.5 text-[10px] font-semibold text-gray-600 dark:bg-gray-800 dark:text-gray-300">{tr('movement_reverted_chip', 'Reverted')}</span> : null}</span><span className="block break-all dense-id text-gray-400">{row.barcode || tr('barcode_not_recorded', 'Barcode not recorded')}</span>{[row.unit, row.tag_label].filter(Boolean).length ? <span className="block break-words text-[10px] text-gray-400">{[row.unit, row.tag_label].filter(Boolean).join(' · ')}</span> : null}</span></button></td>
                {/* The column header says Received date, so the cell shows the
                    received-date LABEL -- the same `batchDisplayLabel` this
                    session's own detail panel below and the Stock Changes
                    ledger use -- rather than the raw batch id. It scrolls like
                    every other lot label; before this it was the one dense cell
                    in the app with neither a title nor `data-reveal-text`, so
                    the shared reveal controller never matched it and its
                    ellipsis was a dead end. */}
                <td><span className="detail-scroll-text dense-id">{row.batch_id ? batchDisplayLabel({ id: row.batch_id, lot_code: row.batch_lot_code, received_at: row.batch_received_at }, tr('batch', 'Received date')) : '—'}</span></td>
                <td><span className="detail-scroll-text text-gray-500">{row.reason || '—'}</span></td>
                <td className="text-right font-bold tabular-nums text-emerald-600">+{Math.abs(Number(row.quantity) || 0)}</td>
                {canViewCosts ? <td className="text-right tabular-nums"><CostValue value={row.unit_cost_usd} fmt={formatCostUsd} t={t} /></td> : null}
                <td>{row.id == null ? <InfoHint label={tr('quantity', 'Quantity')} text={tr('stock_session_zero_line', 'Created at 0 — nothing to reverse.')} /> : <span className="inline-flex items-center">{isStockInLineEditable(row) ? <button type="button" disabled={busy || Boolean(pendingAttempt)} onClick={() => startLineEdit(row)} className="rounded p-1 text-gray-400 hover:bg-blue-50 hover:text-blue-600" aria-label={tr('stock_in_line_edit', 'Edit line')}><Pencil className="h-3.5 w-3.5" /></button> : null}{revertLocked(row) ? null : <button type="button" disabled={busy || Boolean(pendingAttempt)} onClick={() => reviewLineRemoval(row)} className="rounded p-1 text-gray-400 hover:bg-red-50 hover:text-red-600" aria-label={tr('revert', 'Revert')} title={tr('revert', 'Revert')}><Undo2 className="h-3.5 w-3.5" /></button>}</span>}</td>
              </tr>
            })}</tbody>
          </table></div>
        </div>
        <div className="mobile-cards-only space-y-1">{selected.rows.map((row) => {

          const originTag = productOriginTag(row, tr)
          return <div key={lineKey(row)} className={`grid min-w-0 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 rounded-lg border px-2.5 py-1.5 ${selectedLine === row ? 'border-blue-300 bg-blue-50/60 dark:border-blue-800 dark:bg-blue-950/20' : 'border-gray-100 dark:border-gray-700'}`}>
            <button type="button" onClick={() => setSelectedLine(row)} className="grid min-w-0 grid-cols-[2.75rem_minmax(0,1fr)] items-center gap-2 text-left"><span>{row.image_path ? <ProductImg src={row.image_path} alt="" className="h-10 w-10 rounded-lg object-cover" /> : <ProductImagePlaceholder compact className="h-10 w-10 rounded-lg" />}</span><span className="min-w-0"><span className="block break-words text-[13px] font-medium leading-4 text-gray-800 dark:text-gray-100">{row.product_name}{originTag ? <span className={`ml-1 inline-block rounded px-1 py-0.5 align-middle text-[10px] font-semibold ${originTag.className}`}>{originTag.label}</span> : null}{Number(row.edit_count) > 0 ? <span className="ml-1 inline-block rounded bg-blue-50 px-1 py-0.5 align-middle text-[10px] font-semibold text-blue-700 dark:bg-blue-900/20 dark:text-blue-300">{tr('stock_in_line_edited', 'Edited')}</span> : null}{Number(row.reverted) ? <span className="ml-1 inline-block rounded bg-gray-100 px-1 py-0.5 align-middle text-[10px] font-semibold text-gray-600 dark:bg-gray-800 dark:text-gray-300">{tr('movement_reverted_chip', 'Reverted')}</span> : null}</span><span className="block break-all text-[11px] text-gray-400">{[row.barcode, row.unit, row.tag_label].filter(Boolean).join(' · ') || tr('details_not_recorded', 'Details not recorded')}</span>{row.reason ? <span className="block detail-scroll-text text-[11px] text-gray-400">{row.reason}</span> : null}</span></button>
            <span className="shrink-0 text-right"><b className="block text-sm text-emerald-600">+{Math.abs(Number(row.quantity) || 0)}</b>{canViewCosts ? <span className="block text-[11px] text-gray-400"><CostValue value={row.unit_cost_usd} fmt={formatCostUsd} t={t} />{row.unit_cost_usd != null ? ` / ${row.unit || tr('unit', 'unit')}` : ''}</span> : null}</span>
            {row.id == null ? <span className="p-2"><InfoHint label={tr('quantity', 'Quantity')} text={tr('stock_session_zero_line', 'Created at 0 — nothing to reverse.')} /></span> : <span className="flex shrink-0 items-center">{isStockInLineEditable(row) ? <button type="button" disabled={busy || Boolean(pendingAttempt)} onClick={() => startLineEdit(row)} className="rounded-lg p-2 text-gray-400 hover:bg-blue-50 hover:text-blue-600" aria-label={tr('stock_in_line_edit', 'Edit line')}><Pencil className="h-4 w-4" /></button> : null}{revertLocked(row) ? null : <button type="button" disabled={busy || Boolean(pendingAttempt)} onClick={() => reviewLineRemoval(row)} className="rounded-lg p-2 text-gray-400 hover:bg-red-50 hover:text-red-600" aria-label={tr('revert', 'Revert')} title={tr('revert', 'Revert')}><Undo2 className="h-4 w-4" /></button>}</span>}
          </div>
        })}</div>
        <div className="compact-action-row border-t border-gray-100 pt-3 dark:border-gray-700">{editing ? <><button type="button" disabled={busy || Boolean(pendingAttempt)} className="btn-primary h-8 px-2.5 text-xs" onClick={reviewHeaderSave}>{tr('save', 'Save')}</button><button type="button" disabled={busy || Boolean(pendingAttempt)} className="btn-secondary h-8 px-2.5 text-xs" onClick={() => setEditing(false)}>{tr('cancel', 'Cancel')}</button></> : <>{editableLots ? <button type="button" className="btn-secondary inline-flex h-8 items-center gap-1 px-2.5 text-xs" disabled={busy || Boolean(pendingAttempt)} onClick={editHeader}><Pencil className="h-3.5 w-3.5" />{tr('edit', 'Edit')}</button> : null}<button type="button" className="btn-primary inline-flex h-8 items-center gap-1 px-2.5 text-xs" disabled={busy || Boolean(pendingAttempt)} onClick={addMoreStock}><Plus className="h-3.5 w-3.5" />{tr('add_more', 'Add more')}</button>{revertibleRows.length ? <button type="button" disabled={busy || Boolean(pendingAttempt)} className="btn-danger ml-auto inline-flex h-8 items-center gap-1 px-2.5 text-xs" onClick={reviewSessionRemoval}><Undo2 className="h-3.5 w-3.5" />{tr('revert', 'Revert')}</button> : <span className="ml-auto self-center text-[11px] text-gray-400">{allLinesReverted ? tr('stock_session_all_reverted', 'Every line was reverted; nothing is left to revert.') : tr('stock_session_no_lot_to_edit', 'Every line was created at 0 — no received date to edit or reverse.')}</span>}</>}</div>
      </div>
    </Modal> : null}
    {/* U-records: a line opens as its OWN float, beside the session modal --
        never inline at the top of it, where on a phone it opened above the
        scrolled-to row and looked like nothing happened. It leads with what
        the owner asked for: the stock before -> after this receipt, and for
        an edited line the figures as received -> now. */}
    {selected && selectedLine ? <Modal title={selectedLine.product_name} onClose={closeLine} size="md" beside={editing || lineEdit || pendingAttempt ? 'held' : true} unsavedChanges="read-only">
      <div className="space-y-3 text-xs">
        <div className="grid grid-cols-[3.5rem_minmax(0,1fr)] items-center gap-3 sm:grid-cols-[4.5rem_minmax(0,1fr)]">
          {selectedLine.image_path ? <ProductImg src={selectedLine.image_path} alt={selectedLine.product_name} className="h-14 w-14 rounded-lg object-cover sm:h-[4.5rem] sm:w-[4.5rem]" /> : <ProductImagePlaceholder compact className="h-14 w-14 rounded-lg sm:h-[4.5rem] sm:w-[4.5rem]" />}
          <div className="min-w-0 break-all dense-id text-gray-500">{selectedLine.barcode || tr('barcode_not_recorded', 'Barcode not recorded')}{selectedLine.sku ? ` · ${selectedLine.sku}` : ''}</div>
        </div>
        <StockLineChange row={selectedLine} signedQuantity={Math.abs(Number(selectedLine.received_quantity ?? selectedLine.quantity) || 0)} canViewCosts={canViewCosts} tr={tr} branchName={selectedLine.branch_name} activeBranchCount={selected.activeBranchCount} />
        {/* The quantity leads in the balance block above; these are the line's other facts. */}
        <div className="beside-pair grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] sm:grid-cols-4">{canViewCosts ? <div><span className="block text-gray-400">{tr('cost_price', 'Cost price')}</span><b><CostValue value={selectedLine.unit_cost_usd} fmt={formatCostUsd} t={t} /></b></div> : null}<div><span className="block text-gray-400">{tr('selling_price', 'Selling price')}</span><b>{formatUsd(selectedLine.selling_price_usd)}</b></div>{canViewCosts ? <div><span className="block text-gray-400">{tr('catalog_cost_price', 'Catalog cost price')}</span><b><button type="button" className="decoration-dotted underline-offset-2 hover:underline" onClick={() => setCostFloatOpen(true)} title={tr('cost_breakdown_title', 'Calculated cost price')} aria-label={tr('cost_breakdown_title', 'Calculated cost price')}><CostValue value={selectedLine.cost_price_usd !== undefined ? selectedLine.cost_price_usd : selectedLine.purchase_price_usd} fmt={formatCostUsd} t={t} /></button></b></div> : null}<div><span className="block text-gray-400">{tr('brand', 'Brand')}</span><b className="break-words">{selectedLine.brand || '—'}</b></div><div><span className="block text-gray-400">{tr('category', 'Category')}</span><b className="break-words">{selectedLine.category || '—'}</b></div><div><span className="block text-gray-400">{tr('received_date', 'Received date')}</span><b className="dense-id">{selectedLine.batch_id ? batchDisplayLabel({ id: selectedLine.batch_id, lot_code: selectedLine.batch_lot_code, received_at: selectedLine.batch_received_at }, tr('batch', 'Received date')) : '—'}</b></div><div><span className="block text-gray-400">{tr('expiry_date', 'Expiry')}</span><b>{selectedLine.batch_expiry_date ? fmtDate(selectedLine.batch_expiry_date) : '—'}</b></div><div><span className="block text-gray-400">{tr('supplier', 'Supplier')}</span><b className="detail-scroll-text">{supplierDisplay(selectedLine.batch_supplier_name, tr)}</b></div><div><span className="block text-gray-400">{tr('payment', 'Payment')}</span><b>{selectedLine.batch_payment_status === 'credit' ? tr('on_credit', 'Not Yet Paid') : selectedLine.batch_payment_status === 'paid' ? tr('paid', 'Paid') : '—'}</b></div>{/* P3-L2: the reason, revealed on click -- the row shows it truncated. */}<div className="col-span-2 sm:col-span-4"><span className="block text-gray-400">{tr('reason', 'Reason')}</span><b className="break-words">{selectedLine.reason || '—'}</b></div></div>
      </div>
    </Modal> : null}
    {selected && selectedLine && canViewCosts && costFloatOpen ? (
      <CostCalculationFloat
        productId={selectedLine.product_id}
        productName={selectedLine.product_name}
        onClose={() => setCostFloatOpen(false)}
        fmtUSD={formatCostUsd}
        fmtKHR={fmtKHR}
        t={tr}
      />
    ) : null}
    {/* The review of a session write, beside the modals it guards. */}
    {selected && review ? (
      <ConfirmDialog
        layer="nested"
        title={review.kind === 'header' ? tr('stock_in_session', 'Stock-in session') : review.kind === 'line' ? tr('revert', 'Revert') : tr('revert_stock_session', 'Revert stock-in session')}
        message={review.kind === 'header'
          ? tr('confirm_update_stock_session', 'Update received date, supplier and payment for all {count} lines in this session?').replace('{count}', String(selected.rows.length))
          : review.kind === 'line'
            ? tr('confirm_remove_stock_line', 'Revert this stock-in line? A Revert record dated today takes its stock back and removes it from the purchase and the supplier totals.')
            : tr('confirm_remove_stock_session', 'Revert this stock-in session? Each line gets a Revert record dated today that takes its stock back and removes it from the purchase and the supplier totals. An edited line is set to 0 through its edit.')}
        items={reviewItems(review, selected)}
        confirmLabel={review.kind === 'header' ? tr('save', 'Save') : tr('revert', 'Revert')}
        danger={review.kind !== 'header'}
        working={busy}
        t={(key, fallback) => tr(key, fallback ?? key)}
        onConfirm={confirmReview}
        onClose={() => { if (!busy) setReview(null) }}
      />
    ) : null}
    {addMore ? <Suspense fallback={null}><FastStockInModal branchOptions={branches.map((branch) => ({ value: String(branch.id || ''), label: String(branch.name || branch.id || '') }))} defaultBranchId={addMore.branchId || null} initialHeader={{ branchId: addMore.branchId, receivedDate: addMore.receivedDate, supplier: addMore.supplier, paymentStatus: addMore.paymentStatus === 'credit' ? 'credit' : 'paid', creditDueDate: addMore.creditDueDate }} tr={(key, fallback = key) => tr(key, fallback)} notify={notify} onClose={() => setAddMore(null)} onDone={() => { void load(); onChanged() }} onMinimize={(label: string) => { minimizeWork({ key: 'fast-stockin', kind: 'fast_stockin', ...FAST_STOCK_IN_RESTORE_HOST, label, draftKey: scopedWorkDraftKey('fast_stockin'), requiredPermission: { permissionKey: 'inventory', actionKey: 'adjust' } }); notify(tr('minimized_to_chip', 'Minimized. Pick it back up from the chip — nothing was lost.'), 'info') }} /></Suspense> : null}
  </div>
}

