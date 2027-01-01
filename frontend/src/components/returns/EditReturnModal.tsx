import Sentences from '../shared/Sentences.tsx'
import { useNoApprovalPopups } from '../shared/waitingApprovals.ts'
import X from 'lucide-react/dist/esm/icons/x.js'
import Minus from 'lucide-react/dist/esm/icons/minus.js'
import Plus from 'lucide-react/dist/esm/icons/plus.js'
import AlertTriangle from 'lucide-react/dist/esm/icons/alert-triangle.js'
import Pencil from 'lucide-react/dist/esm/icons/pencil.js'
import StockActionIcon from './StockActionIcon.tsx'
import { priceText } from '../../utils/pricing.ts'
import { createPortal } from 'react-dom'
import { useEffect, useRef, useState, type ChangeEvent, type MouseEvent } from 'react'
import { useApp as useAppHook } from '../../AppContext.tsx'
import AppSelect from '../shared/AppSelect.tsx'
import { beginSingleAction, finishSingleAction } from '../../utils/actionGuards.ts'
import { getLoaderErrorMessage, withLoaderTimeout } from '../../utils/loaders.ts'
import { normalizeStockAction, stockActionOptions, wentBackToDamagedStock, type ReturnStockAction, type DamagedDisposition } from './helpers/returnOptions.ts'
import StockConditionTagRow from '../inventory/StockConditionTagRow.tsx'
import { DEFAULT_STOCK_CONDITION_TAG } from '../../utils/stockCondition.ts'
import { normalizeReturnReasonList, returnReasonWords } from './helpers/returnReasonPresets.ts'
import { useReturnReasonPresets } from './helpers/useReturnReasonPresets.ts'
import { returnRefusalText } from './helpers/returnRefusalError.ts'
import { returnEditLock } from './helpers/returnEditLock.ts'
import { useFormDirty } from '../../utils/formDirty.ts'
import { useCloseGuard } from '../../utils/useCloseGuard.ts'
import { useVisualViewportInset } from '../../utils/useVisualViewportInset.ts'
import {
  directMutationOutcomeIsUnknown,
  freezeDirectMutationBody,
  loadPendingDirectMutation,
  pendingDirectMutationForScope,
  savePendingDirectMutation,
} from '../../utils/directMutationRequest.ts'
import UnsavedChangesPrompt from '../shared/UnsavedChangesPrompt.tsx'
import Modal from '../shared/Modal.tsx'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import { ReturnLegacyLockPanel } from './ReturnLegacyConvert.tsx'
import { INVALID_INPUT_CLASS, RequiredMark } from '../shared/fieldMarks.tsx'
import type { PreparedReturnUpdateRequest } from '../../api/returnsTransport.ts'
import RefundParts from './RefundParts.tsx'
import { initialRefundRows, refundPartsBody, refundPartsIssue, type RefundDue } from './helpers/refundParts.ts'
import { refundsAsked, storedRefundParts } from './helpers/refundPartsText.ts'
import { configuredSettlementMethods, type SettlementRow } from '../sales/saleSettlement.ts'
import { parsePaymentMethodKinds } from '../../utils/paymentMethodKind.ts'
import { roundMoney4 } from '../../utils/moneyPrecision.ts'

const RETURN_UPDATE_TIMEOUT_MS = 15000

type TranslateFn = (key: string) => string | undefined
type NotifyFn = (message: string, type?: string) => void
type MoneyFormatter = (value: number | string) => string
type ReturnType = 'restock' | 'writeoff' | 'refund' | string

interface AppUser {
  id?: number | string | null
  name?: string | null
  username?: string | null
}

interface EditableReturnItem {
  id?: number | string | null
  sale_item_id?: number | string | null
  product_id?: number | string | null
  product_name?: string | null
  quantity?: number | string | null
  returnQty: number
  applied_price_usd?: number | string | null
  applied_price_khr?: number | string | null
  cost_price_usd?: number | string | null
  cost_price_khr?: number | string | null
  return_to_stock?: boolean | null
  // 11.13: three-way chooser state; seeded from the stored row (or the
  // legacy boolean) by normalizeStockAction.
  stock_action?: ReturnStockAction
  branch_id?: number | string | null
  // P4-3: return_items has no persisted condition_tag/damaged_disposition
  // column (only damaged_stock_lots/inventory_movements do), so there is
  // nothing to seed here on open -- these always start at the defaults
  // (DEFAULT_STOCK_CONDITION_TAG / 'keep') and only matter for a NEW
  // 'damaged' choice made in this edit.
  condition_tag?: string
  damaged_disposition?: DamagedDisposition
}

interface ExistingReturnItem extends Omit<EditableReturnItem, 'returnQty'> {}

interface ExistingReturn {
  id: number | string
  money_precision_version?: number | string | null
  /** The linked sale's money version (GET /api/returns/:id). */
  sale_money_precision_version?: number | string | null
  total_refund_usd?: number | string | null
  return_number?: string | null
  reason?: string | null
  return_type?: ReturnType | null
  notes?: string | null
  branch_id?: number | string | null
  /** How it was paid back (JSON); null on a return recorded before that was asked. */
  refund_payments?: unknown
  items?: ExistingReturnItem[] | null
  updated_at?: string | null
}

interface ReturnUpdatePayload extends Record<string, unknown> {
  reason: string
  return_type: ReturnType
  notes: string | null
  total_refund_usd: number
  total_refund_khr: number
  cashier_id?: number | string | null
  cashier_name?: string | null
  items: Array<{
    sale_item_id: number | string | null
    product_id: number | string | null | undefined
    product_name: string | null | undefined
    quantity: number
    applied_price_usd: number
    applied_price_khr: number
    return_to_stock: boolean
    stock_action: ReturnStockAction
    branch_id: number | string | null
  }>
}

interface EditReturnModalProps {
  ret: ExistingReturn
  onClose: () => void
  onSuccess?: (result?: unknown) => void | Promise<void>
  onReloadLatest?: () => void
  /** 6.0.992: someone with full Returns access updated this locked return's money details (ReturnLegacyLockPanel). */
  onLegacyConverted?: () => void
  fmtUSD: MoneyFormatter
  notify: NotifyFn
}

interface ConflictLikeError {
  conflict?: boolean
  code?: string
}

const useApp = useAppHook as () => {
  user?: AppUser | null
  t?: TranslateFn
  settings?: { pos_payment_methods?: unknown; pos_payment_method_kinds?: unknown } | null
  fmtKHR: MoneyFormatter
}

type ReturnsTransportModule = typeof import('../../api/returnsTransport.ts')

let returnsTransportPromise: Promise<ReturnsTransportModule> | null = null

function loadReturnsTransport(): Promise<ReturnsTransportModule> {
  if (!returnsTransportPromise) returnsTransportPromise = import('../../api/returnsTransport.ts')
  return returnsTransportPromise
}

async function prepareReturnRequest(id: number | string, payload: ReturnUpdatePayload): Promise<PreparedReturnUpdateRequest> {
  const { prepareReturnUpdateRequest } = await loadReturnsTransport()
  return prepareReturnUpdateRequest(id, payload)
}

async function updateReturnRequest(id: number | string, payload: PreparedReturnUpdateRequest): Promise<unknown> {
  const { submitReturnUpdateRequest } = await loadReturnsTransport()
  return submitReturnUpdateRequest(id, payload)
}

function toNumber(value: number | string | null | undefined): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function clampReturnQuantity(value: unknown, maxQuantity: number): number {
  const parsed = typeof value === 'number' ? value : parseFloat(String(value || ''))
  const safeQuantity = Number.isFinite(parsed) ? parsed : 0
  return Math.max(0, Math.min(maxQuantity, safeQuantity))
}

function isWriteConflict(error: unknown): boolean {
  const candidate = error as ConflictLikeError | null | undefined
  return !!candidate?.conflict || candidate?.code === 'write_conflict'
}

export default function EditReturnModal({ ret, onClose, onSuccess, onReloadLatest, onLegacyConverted, fmtUSD, notify }: EditReturnModalProps) {
  const { user, t, settings, fmtKHR } = useApp()
  useNoApprovalPopups()
  const editLock = returnEditLock(ret)
  const T = (key: string, fallback: string): string => {
    const value = typeof t === 'function' ? t(key) : undefined
    return value && value !== key ? value : fallback
  }
  const { askToConfirm, confirmDialog } = useConfirmDialog(t)

  const OTHER_LABEL = T('reason_other', 'Other')
  const returnReasonPresets = useReturnReasonPresets(t)
  const RETURN_REASONS = normalizeReturnReasonList([...returnReasonPresets.customer, OTHER_LABEL])

  const existingItems = Array.isArray(ret.items) ? ret.items : []
  const [reason,       setReason]       = useState<string>(ret.reason || RETURN_REASONS[0])
  const [customReason, setCustomReason] = useState(RETURN_REASONS.includes(ret.reason || '') ? '' : ret.reason || '')
  const [reasonRefused, setReasonRefused] = useState(false)
  const [returnType,   setReturnType]   = useState<ReturnType>(ret.return_type || 'restock')
  const [notes,        setNotes]        = useState(ret.notes || '')
  const [items,        setItems]        = useState<EditableReturnItem[]>(
    existingItems.map((item) => ({ ...item, returnQty: toNumber(item.quantity), stock_action: normalizeStockAction(item as { stock_action?: unknown; return_to_stock?: unknown }) })),
  )
  const [submitting,   setSubmitting]   = useState(false)
  const [conflicted,   setConflicted]   = useState(false)
  const [pendingRequest, setPendingRequest] = useState(() => loadPendingDirectMutation<PreparedReturnUpdateRequest>('return-edit', user?.id, ret.id))
  const activePendingRequest = pendingDirectMutationForScope(pendingRequest, user?.id, ret.id)
    || loadPendingDirectMutation<PreparedReturnUpdateRequest>('return-edit', user?.id, ret.id)
  const submitInFlightRef = useRef(false)
  const isKnownReason = RETURN_REASONS.includes(reason)

  useEffect(() => {
    setPendingRequest(loadPendingDirectMutation<PreparedReturnUpdateRequest>('return-edit', user?.id, ret.id))
  }, [ret.id, user?.id])

  useEffect(() => {
    if (!reason || reason === OTHER_LABEL || isKnownReason) return
    setCustomReason((current) => current || reason)
  }, [OTHER_LABEL, isKnownReason, reason])

  const reasonValue = isKnownReason ? reason : OTHER_LABEL
  const finalReason = reasonValue === OTHER_LABEL ? customReason : reason

  const updateQty     = (idx: number, qty: unknown) => setItems(prev => prev.map((it, i) =>
    i === idx ? { ...it, returnQty: clampReturnQuantity(qty, toNumber(it.quantity)) } : it
  ))
  const updateAction = (idx: number, action: ReturnStockAction) => setItems(prev => prev.map((it, i) =>
    i === idx
      ? {
          ...it, stock_action: action, return_to_stock: action === 'restock',
          ...(action === 'damaged' && !it.condition_tag
            ? { condition_tag: DEFAULT_STOCK_CONDITION_TAG, damaged_disposition: 'keep' as DamagedDisposition }
            : null),
        }
      : it
  ))
  // P4-3: same remove-stock choice as the create flow -- '' means keep the
  // default tag/held row, a tag string means "remove entirely, tagged
  // <tag>" for the write-off's reason/audit trail.
  const updateItemDamagedChoice = (idx: number, value: string) => setItems(prev => prev.map((it, i) =>
    i === idx
      ? value === ''
        ? { ...it, damaged_disposition: 'remove' as DamagedDisposition }
        : { ...it, condition_tag: value, damaged_disposition: 'keep' as DamagedDisposition }
      : it
  ))

  const activeItems    = items.filter(it => it.returnQty > 0)
  // A return keeps at least one line. Saving none would reverse every restock
  // and zero the refund; the Worker refuses it too (return_edit_empty). Undoing
  // the whole return is a cancel.
  const keepsNoLine    = activeItems.length === 0
  const emptyEditText  = T('return_edit_empty', 'A return must keep at least one line. To undo the whole return, cancel it instead.')
  const totalRefund    = activeItems.reduce((sum, it) => sum + toNumber(it.applied_price_usd) * it.returnQty, 0)
  const totalRefundKhr = activeItems.reduce((sum, it) => sum + toNumber(it.applied_price_khr) * it.returnQty, 0)
  // A return that names how it was paid back and now pays back another amount: the Worker says how much, and the methods are entered here.
  const refundMethods = { configured: configuredSettlementMethods(settings?.pos_payment_methods), kinds: parsePaymentMethodKinds(settings?.pos_payment_method_kinds) }
  const [refundAsked, setRefundAsked] = useState<{ due: RefundDue; rows: SettlementRow[] } | null>(null)
  const refundIssue = refundAsked ? refundPartsIssue(refundAsked.rows, refundAsked.due, refundMethods) : null
  const refundAskedRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => setRefundAsked(null), [totalRefund])
  // Braces: newer browsers answer scrollIntoView with a promise, which an effect must not return.
  useEffect(() => { refundAskedRef.current?.scrollIntoView({ block: 'nearest' }) }, [refundAsked?.due])

  const clearPendingRequest = (): boolean => {
    try {
      savePendingDirectMutation('return-edit', user?.id, ret.id, null)
      setPendingRequest(null)
      return true
    } catch (error) {
      notify(getLoaderErrorMessage(error), 'error')
      return false
    }
  }

  const handleSubmit = async (): Promise<void> => {
    // Temporary create-only checkpoint: never reprice a v1 return through the
    // legacy edit request. Its original pending requests remain untouched.
    // A v0 return on a v1 sale is refused by the Worker as well (returnEditLock).
    if (returnEditLock(ret)) return
    if (!finalReason.trim()) {
      setReasonRefused(true)
      document.getElementById('edit-return-reason')?.focus()
      notify(T('return_reason','Please provide a reason'), 'error')
      return
    }
    // A stored retry is resent unchanged so the Worker can replay its receipt.
    if (!activePendingRequest && keepsNoLine) { notify(emptyEditText, 'error'); return }
    if (!beginSingleAction(submitInFlightRef)) return
    setSubmitting(true)
    try {
      const payload: ReturnUpdatePayload = {
        reason:            finalReason,
        return_type:       returnType,
        notes:             notes || null,
        total_refund_usd:  totalRefund,
        total_refund_khr:  totalRefundKhr,
        cashier_id:        user?.id,
        cashier_name:      user?.name || user?.username || null,
        items: activeItems.map(it => ({
          sale_item_id:      it.sale_item_id || null,
          product_id:        it.product_id,
          product_name:      it.product_name,
          quantity:          it.returnQty,
          applied_price_usd: toNumber(it.applied_price_usd),
          applied_price_khr: toNumber(it.applied_price_khr),
          // Preserve the recorded return cost at the server; this form does
          // not edit acquisition costs and may never have received them.
          return_to_stock:   it.return_to_stock !== false,
          stock_action:      it.stock_action || 'restock',
          branch_id:         it.branch_id || ret.branch_id || null,
          // P4-3: same shared remove-stock tag/disposition as the create
          // flow, only meaningful when stock_action is 'damaged'.
          ...(it.stock_action === 'damaged'
            ? { condition_tag: it.condition_tag || DEFAULT_STOCK_CONDITION_TAG, damaged_disposition: it.damaged_disposition || 'keep' }
            : null),
        })),
        ...(refundAsked ? { refund_payments: refundPartsBody(refundAsked.rows, refundMethods.configured) } : {}),
      }
      const prepared = activePendingRequest?.body || freezeDirectMutationBody(await prepareReturnRequest(ret.id, {
        ...payload,
        expected_updated_at: ret.updated_at || undefined,
      }))
      if (!activePendingRequest) {
        setPendingRequest(savePendingDirectMutation('return-edit', user?.id, ret.id, prepared))
      }
      const result = await withLoaderTimeout(
        () => updateReturnRequest(ret.id, prepared),
        'Update return',
        RETURN_UPDATE_TIMEOUT_MS,
      )
      if (!clearPendingRequest()) return
      notify(T('record_kind_return_updated', 'Return edited'))
      window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel: 'returns' } }))
      window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel: 'inventory' } }))
      window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel: 'sales' } }))
      await Promise.resolve(onSuccess?.(result))
      onClose()
    } catch (error) {
      if (isWriteConflict(error)) {
        clearPendingRequest()
        setConflicted(true)
        window.dispatchEvent(new CustomEvent('sync:update', { detail: { channel: 'returns' } }))
        return
      }
      if (!directMutationOutcomeIsUnknown(error) && (error as { code?: unknown } | null)?.code !== 'pending_request_persistence_failed') clearPendingRequest()
      const asked = refundsAsked(error)?.find((row) => row.id === Number(ret.id))
      if (asked) {
        const due = { dueUsd: asked.due_usd, rate: asked.exchange_rate }
        setRefundAsked({ due, rows: initialRefundRows(due, storedRefundParts(ret.refund_payments) ?? [], refundMethods) })
        return
      }
      notify((T('error','Error') || 'Error') + ': ' + (returnRefusalText(error, T) ?? getLoaderErrorMessage(error)), 'error')
    } finally {
      finishSingleAction(submitInFlightRef)
      setSubmitting(false)
    }
  }

  // Backdrop/X/Cancel close should not fire while a submit is in flight --
  // same guard ReceiveBatchModal.tsx/ManageBatchesModal.tsx/
  // InventoryBatchModal.tsx already use for this exact reason (only the
  // Save button here was disabled during `submitting`; the other three
  // close paths could still unmount the modal mid-request).
  // S4-21: an EDIT form, so "dirty" means "differs from the return as it
  // was opened". The comparison uses `finalReason` -- the value that would
  // actually be saved -- rather than the raw reason/customReason pair,
  // because a stored reason outside RETURN_REASONS is PRESENTED as Other
  // plus custom text (see the state init and the back-fill effect above).
  // The same saved value therefore has two on-screen shapes, and comparing
  // the raw pair would call a return dirty for re-reaching the reason it
  // already had.
  const editDirty = useFormDirty(
    { finalReason, returnType, notes, items: items.map((item) => ({ id: item.id, returnQty: item.returnQty, stock_action: item.stock_action })) },
    ret.id ?? null,
  )
  useVisualViewportInset()
  const closeGuard = useCloseGuard({ dirty: editDirty.dirty }, onClose)
  // 6.0.992: an old-format return on a current-format sale is refused by the Worker's edit route; show why and, for full
  // Returns access, Update money details -- never the form. After every hook, before any other panel. Every
  // legacy_return_on_exact_sale lock lands here (a non-customer row gets the reason without the action), so the panel
  // below only ever shows the exact-return lock.
  if (editLock === 'legacy_return_on_exact_sale') return <ReturnLegacyLockPanel ret={ret} onClose={onClose} fmtUSD={fmtUSD} notify={notify} onConverted={onLegacyConverted} />

  // The backdrop and the ✕ both land here.
  const closeIfIdle = () => {
    if (!submitting) closeGuard.requestClose()
  }

  if (editLock) return (
    <Modal title={T('edit_return', 'Edit Return')} onClose={onClose} size="sm" unsavedChanges="read-only">
      <p className="mb-4 text-sm leading-relaxed" role="status" data-return-edit-lock={editLock}><Sentences text={T('return_v1_edit_unavailable', 'This net-refund return cannot be edited in this version. Its saved refund remains unchanged.')} /></p>
      <div className="flex justify-between"><span>{T('refund', 'Refund')}</span><span>{fmtUSD(toNumber(ret.total_refund_usd))}</span></div>
    </Modal>
  )

  return createPortal(
    <div className="modal-viewport-safe window-close-room pointer-events-auto fixed inset-0 z-[1050] flex items-end justify-center overflow-y-auto bg-black/50 sm:items-center sm:p-4" onClick={closeIfIdle}>
      <div className="modal-panel-safe window-close-above flex w-full flex-col rounded-t-2xl bg-white shadow-2xl dark:bg-gray-800 sm:max-w-lg sm:rounded-2xl" onClick={(event: MouseEvent<HTMLDivElement>) => event.stopPropagation()}>

        {/* Header */}
        <div className="flex items-center justify-between gap-2 p-4 border-b border-gray-200 dark:border-gray-700 flex-shrink-0">
          <div className="min-w-0">
            <h2 className="text-lg font-bold text-gray-900 dark:text-white"><Pencil className="mr-1 inline h-4 w-4" aria-hidden="true" />{T('edit','')} {T('returns','Return')}</h2>
            <div className="text-xs text-gray-400 font-mono mt-0.5">{ret.return_number}</div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button type="button" onClick={closeIfIdle} disabled={submitting} aria-label={T('close', 'Close')} className="window-close"><X className="h-4 w-4" /></button>
          </div>
        </div>

        {activePendingRequest ? (
          <div role="status" data-needs-reconciliation={activePendingRequest.needsReconciliation || undefined} className="mx-4 mt-4 rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-100">
            <Sentences text={activePendingRequest.needsReconciliation
              ? T('sale_bulk_discard_warning', 'Discard this retry? The previous change may already have succeeded. Check sales and history before starting another request.')
              : T('sale_bulk_pending', 'A previous request has an unknown outcome. Retry the original request or discard it before starting another.')} />
          </div>
        ) : null}
        {conflicted ? (
          <div role="alert" data-return-edit-conflict="" className="ui-error mx-4 mt-4 flex items-start justify-between gap-2">
            <span><Sentences text={T('write_conflict_older_version', 'Changed on another device.').replace('{entityLower}', T('return', 'return').toLowerCase())} /></span>
            {onReloadLatest ? <button type="button" disabled={submitting} onClick={onReloadLatest} className="shrink-0 rounded border border-red-300 px-2 py-1 font-semibold dark:border-red-700">{T('write_conflict_reload_latest', 'Reload latest')}</button> : null}
          </div>
        ) : null}
        <fieldset disabled={submitting || !!activePendingRequest} className="contents">
        <div className="modal-scroll p-4 space-y-4">
          {/* Warning */}
          <div className="bg-orange-50 dark:bg-orange-900/20 rounded-xl p-3 text-xs text-orange-700 dark:text-orange-400">
            <AlertTriangle className="mr-1 inline h-3.5 w-3.5" aria-hidden="true" />{T('edit_return_warning','Editing a return will reverse the previous stock changes and apply the new ones. A record of both changes will appear in inventory movements.')}
          </div>

          {/* Return type */}
          <div>
            <label className="text-sm font-semibold text-gray-700 dark:text-gray-300 block mb-2">
              {T('return_type_label','Handling Method')}
            </label>
            <div className="grid grid-cols-3 gap-2">
              {[
                ['restock',  T('return_type_restock','↩️ Restock'),    T('return_type_restock_desc','Return items to inventory')],
                ['writeoff', T('return_type_writeoff','🗑 Write Off'),  T('return_type_writeoff_desc','Lost / damaged goods')],
                ['refund',   T('return_type_refund','💰 Refund Only'),  T('return_type_refund_desc','Money back, no stock change')],
              ].map(([v, label, desc]) => (
                <button key={v}
                  onClick={() => { setReturnType(v); setItems(prev => prev.map(it => ({ ...it, return_to_stock: v === 'restock', stock_action: (v === 'restock' ? 'restock' : 'none') as ReturnStockAction }))) }}
                  className={`p-2 rounded-xl border-2 text-left text-xs transition-colors ${returnType === v ? 'border-blue-600 bg-blue-50 dark:bg-blue-900/30' : 'border-gray-200 dark:border-gray-600 hover:border-gray-300'}`}>
                  <div className={`font-semibold ${returnType === v ? 'text-blue-700 dark:text-blue-300' : 'text-gray-700 dark:text-gray-300'}`}>{label}</div>
                  <div className="text-gray-400 mt-0.5">{desc}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Items */}
          {items.length > 0 && (
            <div>
              <label className="text-sm font-semibold text-gray-700 dark:text-gray-300 block mb-2">
                {T('items','Items')} &amp; {T('quantity','Quantities')}
                <span className="ml-1 text-xs font-normal text-gray-400">({T('remaining','max = original returned qty')})</span>
              </label>
              <div className="space-y-2">
                {items.map((item, idx) => {
                  const isActive = item.returnQty > 0
                  return (
                    <div key={`${item.id || item.sale_item_id || item.product_id || 'return-item'}-${idx}`} className={`border rounded-xl p-3 transition-colors ${
                      isActive ? 'border-blue-300 dark:border-blue-700 bg-blue-50/50 dark:bg-blue-900/10' : 'border-gray-200 dark:border-gray-700'
                    }`}>
                      <div className="flex items-center gap-3">
                        <div className="flex-1 min-w-0">
                          <div className="text-sm font-medium text-gray-800 dark:text-gray-200 detail-scroll-text">{item.product_name}</div>
                          <div className="text-xs text-gray-400">{priceText(fmtUSD, item.applied_price_usd || 0)} {T('each','each')}</div>
                        </div>
                        <div className="flex items-center gap-1 flex-shrink-0">
                          <button onClick={() => updateQty(idx, (item.returnQty || 0) - 1)} title={T('decrease_quantity', 'Decrease quantity')} aria-label={T('decrease_quantity', 'Decrease quantity')}
                            className="w-7 h-7 rounded-lg border border-gray-300 dark:border-gray-600 flex items-center justify-center text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 text-sm font-bold"><Minus className="h-3.5 w-3.5" aria-hidden="true" /></button>
                          <input type="number" min="0" max={toNumber(item.quantity)} step="1"
                            className="input w-14 text-center text-sm py-1"
                            value={item.returnQty}
                            onChange={(event: ChangeEvent<HTMLInputElement>) => updateQty(idx, event.target.value)} />
                          <button onClick={() => updateQty(idx, (item.returnQty || 0) + 1)} title={T('increase_quantity', 'Increase quantity')} aria-label={T('increase_quantity', 'Increase quantity')}
                            className="w-7 h-7 rounded-lg border border-gray-300 dark:border-gray-600 flex items-center justify-center text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 text-sm font-bold"><Plus className="h-3.5 w-3.5" aria-hidden="true" /></button>
                          <span className="text-[10px] text-gray-400 ml-1 w-10">/ {item.quantity}</span>
                        </div>
                      </div>
                      {isActive && (
                        <div className="mt-2 flex items-center justify-between gap-2">
                          {/* 11.13: the same ONE chooser the create flow uses */}
                          <div className="flex flex-wrap gap-1">
                            {stockActionOptions(wentBackToDamagedStock(existingItems[idx] ?? {})).map((option) => (
                              <button key={option.value} type="button"
                                onClick={() => updateAction(idx, option.value)}
                                title={T(option.descKey, option.descEn)}
                                className={`rounded-lg border px-2 py-1 text-[11px] transition-colors ${item.stock_action === option.value
                                  ? 'border-blue-500 bg-blue-100/70 font-semibold text-blue-700 dark:border-blue-500 dark:bg-blue-900/40 dark:text-blue-300'
                                  : 'border-gray-200 text-gray-500 hover:border-gray-300 dark:border-gray-600 dark:text-gray-400'}`}>
                                <StockActionIcon action={option.value} className="mr-1 h-3 w-3 align-[-1px]" />{T(option.labelKey, option.labelEn)}
                              </button>
                            ))}
                          </div>
                          <span className="flex-shrink-0 text-xs font-semibold text-blue-600 dark:text-blue-400">
                            {fmtUSD(toNumber(item.applied_price_usd) * item.returnQty)}
                          </span>
                        </div>
                      )}
                      {isActive && item.stock_action === 'damaged' && (
                        <div className="mt-1.5 space-y-1">
                          {/* P4-3: the SAME remove-stock chooser (StockConditionTagRow,
                              mode='remove') -- keep as a tagged, held row (default)
                              or destroy immediately as a booked loss. */}
                          <StockConditionTagRow
                            mode="remove"
                            value={item.damaged_disposition === 'remove' ? '' : (item.condition_tag || DEFAULT_STOCK_CONDITION_TAG)}
                            onChange={(next) => updateItemDamagedChoice(idx, next)}
                            tr={(key, fallback) => T(key, fallback ?? key)}
                            id={`return-edit-damaged-tag-${idx}`}
                          />
                          <div className="text-[10px] text-orange-500 dark:text-orange-400">
                            {item.damaged_disposition === 'remove'
                              ? T('stock_action_damaged_remove_hint', 'Destroyed immediately -- booked as a loss at cost.')
                              : T('stock_action_damaged_hint', 'Tracked as damaged stock tied to this return — kept out of sellable stock.')}
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {/* Reason */}
          <div>
            <label className="text-sm font-semibold text-gray-700 dark:text-gray-300 block mb-2">
              {T('return_reason','Reason')}<RequiredMark />
            </label>
            <AppSelect
              value={reasonValue}
              onChange={(nextValue) => setReason(nextValue)}
              ariaLabel={T('return_reason','Reason')}
              className="mb-2 w-full"
              buttonClassName="h-10 w-full text-sm"
              menuClassName="min-w-[14rem]"
              optionClassName="text-sm"
              options={RETURN_REASONS.map((returnReason) => ({ value: returnReason, label: returnReasonWords(returnReason, T) }))}
            />
            {reasonValue === OTHER_LABEL && (
              <input id="edit-return-reason" className={`input text-sm ${reasonRefused && !finalReason.trim() ? INVALID_INPUT_CLASS : ''}`} aria-required="true" aria-invalid={(reasonRefused && !finalReason.trim()) || undefined}
                placeholder={T('reason_placeholder','Describe the reason…')}
                value={customReason}
                onChange={(event: ChangeEvent<HTMLInputElement>) => setCustomReason(event.target.value)} />
            )}
          </div>

          {/* Notes */}
          <div>
            <label className="text-sm font-medium text-gray-700 dark:text-gray-300 block mb-1">
              {T('return_notes','Notes')}
            </label>
            <textarea className="input text-sm resize-none" rows={2}
              value={notes} onChange={(event: ChangeEvent<HTMLTextAreaElement>) => setNotes(event.target.value)} />
          </div>

          {/* Summary */}
          {keepsNoLine ? (
            <div role="alert" data-return-edit-empty="" className="ui-error">
              <Sentences text={emptyEditText} />
            </div>
          ) : (
            <div className="bg-gray-50 dark:bg-gray-700/50 rounded-xl p-3 flex justify-between font-bold text-gray-900 dark:text-white">
              <span>{T('total_refunded','New Total Refund')}</span>
              <span>{fmtUSD(totalRefund)}</span>
            </div>
          )}
          {refundAsked ? (
            <div data-refund-asked="" ref={refundAskedRef}>
              <p role="alert" className="ui-error"><Sentences text={T('return_refund_amount_changed', 'The refund amount changed. Choose how it is paid back.')} /></p>
              <RefundParts due={refundAsked.due} loweredUsd={Math.max(0, roundMoney4(totalRefund - refundAsked.due.dueUsd))} rows={refundAsked.rows} methods={refundMethods} branchId={toNumber(ret.branch_id) || null}
                saving={submitting} t={t} fmtUSD={fmtUSD} fmtKHR={fmtKHR} onChange={(rows) => setRefundAsked({ due: refundAsked.due, rows })} />
            </div>
          ) : null}

        </div>
        </fieldset>
        {/* S4-20: the actions live at the END of the form and nowhere else.
            Outside .modal-scroll, so they are the last thing in the panel
            without being the last thing behind a scroll. */}
        <div className="flex flex-shrink-0 gap-2 border-t border-gray-200 p-4 dark:border-gray-700">
          {activePendingRequest ? (
            <>
              <button onClick={handleSubmit} disabled={submitting} className="btn-primary text-sm flex-1 disabled:opacity-50">
                {submitting ? `⏳ ${T('saving_label','Saving…')}` : T('retry_original_request', 'Retry original request')}
              </button>
              <button type="button" disabled={submitting} className="btn-secondary text-sm flex-1 disabled:opacity-50" onClick={() => {
                void askToConfirm({
                  title: T('discard_retry', 'Discard retry'),
                  message: T('sale_bulk_discard_warning', 'Discard this retry? The previous change may already have succeeded. Check sales and history before starting another request.'),
                  confirmLabel: T('discard_retry', 'Discard retry'),
                  danger: true,
                }).then((confirmed) => { if (confirmed) clearPendingRequest() })
              }}>
                {T('discard_retry', 'Discard retry')}
              </button>
            </>
          ) : (
            <button onClick={handleSubmit}
              disabled={submitting || !finalReason.trim() || keepsNoLine || !!refundIssue}
              className="btn-primary text-sm flex-1 disabled:opacity-50">
              {submitting ? `⏳ ${T('saving_label','Saving…')}` : `✓ ${T('save','Save Changes')}`}
            </button>
          )}
        </div>
        {confirmDialog}
      </div>
      <UnsavedChangesPrompt guard={closeGuard} />
    </div>,
    document.body,
  )
}
