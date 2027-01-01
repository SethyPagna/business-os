import { useEffect, useRef, useState } from 'react'
import { hasSupplier, supplierDisplay } from '../../utils/supplierDisplay.ts'
import { createPortal } from 'react-dom'
import { fmtDateOnly } from '../../utils/formatters'
import X from 'lucide-react/dist/esm/icons/x.js'
import { useCloseGuard } from '../../utils/useCloseGuard.ts'
import { useVisualViewportInset } from '../../utils/useVisualViewportInset.ts'
import UnsavedChangesPrompt from '../shared/UnsavedChangesPrompt.tsx'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import Trash2 from 'lucide-react/dist/esm/icons/trash-2.js'
import AppSelect, { type AppSelectOption } from '../shared/AppSelect'
import SectionCard from '../shared/SectionCard'
import { deactivateBatch, getProductBatches, getProductBatchesForBranches, updateBatch, updateBatchBranchQuantity, type ProductBatch } from '../../api/batchesTransport.ts'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import BranchPick from '../shared/BranchPick.tsx'
import StockKindNote from './StockKindNote.tsx'
import { EMPTY_STOCK_KIND_NOTE, stockKindNoteAsks, stockKindNoteRefusal, stockKindNoteWire, stockRuleAsk, withServerAsk, type StockKindNoteValue, type StockRuleAsk } from '../../utils/stockKindNote.ts'
import { adjustBranchQuantity, scopedSetPreview } from '../../utils/stockReceiptFields.ts'
import { branchPickIds, useProductBranchChoice } from '../../utils/productBranchChoice.ts'
import { splitReceivedDates } from '../../utils/receivedDatesView.ts'
import SupplierPickerField from '../shared/SupplierPickerField.tsx'
import { getInventoryMovements } from '../../api/inventoryTransport.ts'
import { batchDisplayLabel, batchReceivedIsoDay } from '../../utils/batchLabel.ts'
import { dateToBatchCode } from '../../utils/batchCode.ts'
import { isDepletedLot, mergeBranchLots, orderLotsOnHandFirst } from '../../utils/productBatches.ts'
import { sortLotsForDisplay } from '../../utils/lotDisplayOrder.ts'
import { beginSingleAction, finishSingleAction } from '../../utils/actionGuards.ts'
import DateEntryInput from '../shared/DateEntryInput.tsx'
import TruncatedText from '../shared/TruncatedText.tsx'
import { buildHistoryRowModel, formatHistoryReference } from '../../utils/historyRowModel.ts'
import { movementReasonWords } from '../../utils/movementWords.ts'

type DayMovement = {
  id?: number | string
  movement_type?: string
  quantity?: number
  reason?: string | null
  branch_name?: string | null
  user_name?: string | null
  created_at?: string | null
  // N13: which record the row belongs to, resolved by the Worker on the same
  // /api/inventory/movements response this day drill already reads.
  reference_kind?: 'sale' | 'return' | null
  reference_label?: string | null
}

// Everyday use shows the batch DATE only; the day view is where the TIMES
// live (user, Aug 28): selecting a batch's received date drills into that
// day's movements with the clock time of each add — a historical import's
// movements carry only the date, shown honestly as date-only.
function movementTime(createdAt: string | null | undefined): string | null {
  const value = String(createdAt || '')
  const match = value.match(/[T ](\d{2}:\d{2})/)
  if (!match) return null
  // A midnight timestamp on an imported historical movement is the date
  // standing in for an unknown time, not a real 00:00 receipt.
  return match[1] === '00:00' ? null : match[1]
}

type InventoryId = number | string
type Translator = (key: string) => string | undefined
type TranslationWithFallback = (key: string, fallbackEn?: string, fallbackKm?: string) => string

type InventoryProduct = Record<string, any> & {
  id?: InventoryId
  name?: string
  unit?: string
}

type ManageBatchesModalProps = {
  product: InventoryProduct | null
  branchSelectOptions: AppSelectOption[]
  defaultBranchId?: string
  notify: (message: string, type?: string) => void
  onClose: () => void
  onChanged: () => void
  /**
   * Whether the signed-in role may change a lot: Edit (dates, notes, supplier, the quantity correction) and Deactivate. The Worker
   * answers every write on /api/batches with 403 unless the role holds Inventory at Full and Adjust / receive (routes/batches.ts), so
   * the opener passes can('inventory', 'adjust'). Absent means false: a caller that forgets gets a read-only list, never a button
   * that only ever answers 403 (PERM-UI review E3).
   */
  canEditBatches?: boolean
  /**
   * Whether the role may re-attribute a lot to another supplier (Change supplier): the Worker refuses a different supplier with 403
   * without it, so the picker is not drawn. Absent means false.
   */
  canChangeSupplier?: boolean
  t: Translator
  tr: TranslationWithFallback
}

// Edit/deactivate a batch after it's already been received -- the admin
// surface `routes/batches.ts`'s PATCH/DELETE /api/batches/:id endpoints
// existed for but had nothing calling them (flagged in progress.md).
// Deliberately separate from ReceiveBatchModal (which only ever creates/
// tops up a batch): this is a live-fetched list of a product's EXISTING
// received dates, edited in place, over the branches the person chose. A date
// can hold stock at several branches, so a quantity correction is for ONE of
// them (PATCH .../branches/:branchId).
export default function ManageBatchesModal({
  product,
  branchSelectOptions,
  defaultBranchId,
  notify,
  onClose,
  onChanged,
  canEditBatches = false,
  canChangeSupplier = false,
  t,
  tr,
}: ManageBatchesModalProps) {
  const { askToConfirm, confirmDialog } = useConfirmDialog()
  const branches = branchSelectOptions
    .map((option) => ({ id: Number(option.value), name: typeof option.label === 'string' || typeof option.label === 'number' ? String(option.label) : String(option.value) }))
    .filter((branch) => branch.id > 0)
  const branchKey = branches.map((branch) => branch.id).join(',')
  // One choice for the windows open on this product; none chosen means all branches.
  const [branchChoice, setBranchChoice] = useProductBranchChoice(Number(product?.id) || 0)
  const chosen = branchPickIds(branchChoice, branches.map((branch) => branch.id))
  const shownIds = chosen.length ? chosen : branches.map((branch) => branch.id)
  const shownKey = shownIds.join(',')
  const [showMore, setShowMore] = useState(false)
  const [showEmpty, setShowEmpty] = useState(false)
  const loadSeqRef = useRef(0)
  const [batches, setBatches] = useState<ProductBatch[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [editingId, setEditingId] = useState<InventoryId | null>(null)
  /** What a branch holds after a quantity saved here; `product` is the list's row from before it. */
  const [branchNow, setBranchNow] = useState<Record<string, number>>({})
  const [draft, setDraft] = useState<{ expiryDate: string; receivedAt: string; notes: string; quantity: string; branchId: string; supplierId: number | null; supplierName: string }>({ expiryDate: '', receivedAt: '', notes: '', quantity: '', branchId: '', supplierId: null, supplierName: '' })
  // Reason and Note of a changed quantity: what was given, how often Save found a gap, and what the server asked beyond this page.
  const [change, setChange] = useState<StockKindNoteValue>(EMPTY_STOCK_KIND_NOTE)
  const [refusals, setRefusals] = useState(0)
  const [asked, setAsked] = useState<StockRuleAsk[]>([])
  const [savingId, setSavingId] = useState<InventoryId | null>(null)
  // Synchronous double-submit guard for the batch edit save. State (savingId)
  // updates asynchronously, so two fast clicks can both pass a state check
  // before it settles; the ref flips synchronously. (Restores the guard that
  // moved out of Inventory.tsx when Part 562 relocated batch management here.)
  const saveBatchInFlightRef = useRef(false)
  // Drill level: null = the batch list; a yyyy-mm-dd date = that day's
  // movement detail (with times). Back always returns to the list.
  const [dayDetail, setDayDetail] = useState<string | null>(null)
  const [dayMovements, setDayMovements] = useState<DayMovement[]>([])
  const [dayLoading, setDayLoading] = useState(false)
  const [dayError, setDayError] = useState('')

  const productId = product ? Number(product.id) : null

  // Each received date once, with what each branch shown holds. One branch is read the way every server answers it;
  // several need GET /api/batches without branchId, which a server from before refuses, so it is read branch by branch.
  const readDates = async (): Promise<ProductBatch[]> => {
    const nameOf = (id: number) => branches.find((branch) => branch.id === id)?.name || String(id)
    const readOne = async (id: number): Promise<ProductBatch[]> => {
      const res = await getProductBatches(productId as number, String(id))
      return (Array.isArray(res?.batches) ? res.batches : []).map((batch) => ({ ...batch, branches: [{ branch_id: id, branch_name: nameOf(id), quantity: Number(batch.quantity) || 0 }] }))
    }
    if (shownIds.length === 1) return readOne(shownIds[0])
    try {
      const res = await getProductBatchesForBranches(productId as number, chosen)
      return Array.isArray(res?.batches) ? res.batches : []
    } catch (error: unknown) {
      if ((error as { status?: unknown } | null)?.status !== 400) throw error
      const lists = await Promise.all(shownIds.map(readOne))
      return mergeBranchLots(lists).map((batch) => ({ ...batch, branches: lists.flatMap((list) => list.filter((entry) => entry.id === batch.id).flatMap((entry) => entry.branches || [])) }))
    }
  }

  const load = async () => {
    if (!productId || !shownKey) return
    const asked = ++loadSeqRef.current
    setLoading(true)
    setLoadError('')
    try {
      const rows = await readDates()
      if (asked === loadSeqRef.current) setBatches(rows)
    } catch (e: unknown) {
      if (asked === loadSeqRef.current) setLoadError(e instanceof Error ? e.message : tr('load_failed', 'Not loaded'))
    } finally {
      if (asked === loadSeqRef.current) setLoading(false)
    }
  }

  // Start again whenever a different product is opened, or the branch choice changes.
  useEffect(() => {
    setEditingId(null)
    setDayDetail(null)
    setShowMore(false)
    setShowEmpty(false)
  }, [product?.id, shownKey])

  useEffect(() => {
    if (!dayDetail || !productId) return
    let alive = true
    setDayLoading(true)
    setDayError('')
    const oneBranch = shownIds.length === 1 ? String(shownIds[0]) : ''
    const names = new Set(branches.filter((branch) => chosen.includes(branch.id)).map((branch) => branch.name))
    Promise.resolve(getInventoryMovements({ productId, ...(oneBranch ? { branchId: oneBranch } : {}), startDate: dayDetail, endDate: dayDetail, page: 1, pageSize: 200 }))
      .then((res: unknown) => {
        const items = (res as { items?: DayMovement[] } | null)?.items
        const rows = Array.isArray(items) ? items : []
        // Several chosen branches (not all, not one): the read has no list filter, so theirs are picked out here.
        if (alive) setDayMovements(oneBranch || !chosen.length ? rows : rows.filter((row) => !row.branch_name || names.has(row.branch_name)))
      })
      .catch((e: unknown) => { if (alive) setDayError(e instanceof Error ? e.message : tr('load_failed', 'Not loaded')) })
      .finally(() => { if (alive) setDayLoading(false) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dayDetail, productId, shownKey])

  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productId, shownKey, branchKey])

  // S4-21: row edits here auto-save per row, so the ONLY unsaved thing is a
  // row currently open in edit mode with a draft in it. Nothing else in
  // this modal is authored -- the branch choice and the day drill-down are
  // navigation.
  useVisualViewportInset()
  const closeGuard = useCloseGuard({ dirty: editingId !== null }, onClose)

  if (!product) return null

  // The backdrop and the ✕ both land here.
  const closeIfIdle = () => {
    if (!savingId) closeGuard.requestClose()
  }

  // A quantity is one branch's figure: what it holds now, which is what the save checks against.
  const heldAt = (batch: ProductBatch, branchId: string): number => (
    batch.branches
      ? Number(batch.branches.find((entry) => String(entry.branch_id) === branchId)?.quantity) || 0
      : Number(batch.quantity) || 0
  )
  // A correction changes real stock, so the branch is the one the card shows: the only one holding this date, else the
  // person chooses ('' while several hold it). A date held nowhere starts at the default branch.
  const editBranch = (batch: ProductBatch): string => {
    if (shownIds.length === 1) return String(shownIds[0])
    const holding = shownIds.filter((id) => heldAt(batch, String(id)) !== 0)
    if (holding.length > 1) return ''
    if (holding.length === 1) return String(holding[0])
    const preferred = String(defaultBranchId || '')
    return shownIds.map(String).includes(preferred) ? preferred : String(shownIds[0] ?? '')
  }

  const startEdit = (batch: ProductBatch) => {
    setEditingId(batch.id)
    setChange(EMPTY_STOCK_KIND_NOTE)
    setRefusals(0)
    setAsked([])
    const branchId = editBranch(batch)
    setDraft({ expiryDate: batch.expiry_date || '', receivedAt: batchReceivedIsoDay(batch.received_at), notes: batch.notes || '', quantity: branchId ? String(heldAt(batch, branchId)) : '', branchId, supplierId: batch.supplier_id ?? null, supplierName: String(batch.supplier_name || '') })
  }

  /** The quantity typed for this date at its branch, and what that change asks: lower, Reason and Note; higher, the Note (owner, A263 and A274). */
  const quantityEdit = (batch: ProductBatch) => {
    const held = heldAt(batch, draft.branchId)
    const next = Number(draft.quantity)
    const changed = !!draft.branchId && draft.quantity !== '' && Number.isFinite(next) && next >= 0 && next !== held
    return { held, next, changed, asks: changed ? withServerAsk(stockKindNoteAsks({ mode: 'set', from: held, to: next }), asked) : null }
  }

  const cancelEdit = () => setEditingId(null)

  const saveEdit = async (batch: ProductBatch) => {
    const { held, next: nextQuantity, changed: quantityChange, asks } = quantityEdit(batch)
    if (stockKindNoteRefusal(change, asks)) { setRefusals((count) => count + 1); return }
    const quantityBranch = branches.length > 1 ? branches.find((branch) => String(branch.id) === draft.branchId)?.name : ''
    const batchLabel = batchDisplayLabel({ id: batch.id, lot_code: batch.lot_code ?? null, received_at: batch.received_at ?? null, batch_number: batch.batch_number ?? null }, t('batch') || 'Received date')
    const quantityNote = quantityChange
      ? ` ${tr('batch_quantity_change_note', 'Quantity will change from {from} to {to} at this branch.')
          .replace('{from}', String(held))
          .replace('{to}', String(nextQuantity))}`
      : ''
    // Dates that hold more than the branch bring it with them: both figures are said before saving.
    const branchStock = branchNow[draft.branchId] ?? (Array.isArray(product.branch_stock) ? adjustBranchQuantity(product.branch_stock, draft.branchId, 0) : null)
    const preview = quantityChange && branchStock != null ? scopedSetPreview({ scope: 'lot', targetQuantity: nextQuantity, lotQuantity: held, branchQuantity: branchStock,
      datesQuantity: batches.reduce((sum, entry) => sum + heldAt(entry, draft.branchId), 0) }) : null
    const overBranch = preview?.otherDates == null ? null : preview
    if (!(await askToConfirm({
      title: tr('save_changes', 'Save Changes'),
      message: tr(
        'confirm_update_batch_details',
        'Update {batch} for {product}?{note}',
      )
        .replace('{batch}', batchLabel)
        .replace('{product}', product.name || 'this product')
        .replace('{note}', quantityNote),
      items: quantityChange
        ? [{ label: quantityBranch ? `${tr('quantity', 'Quantity')} · ${quantityBranch}` : tr('quantity', 'Quantity'), value: `${held} → ${nextQuantity}` },
          ...(overBranch ? [
            { label: tr('branch_stock', 'Branch Stock'), value: `${overBranch.beforeBranchQuantity} → ${overBranch.afterBranchQuantity}` },
            ...(overBranch.otherDates ? [{ label: tr('stock_other_dates_hold', 'Other dates hold {n}').replace('{n}', String(overBranch.otherDates)), value: '' }] : []),
            { label: tr('stock_dates_over_branch_note', 'The dates held more than the branch. The branch follows its dates.'), value: '' },
          ] : [])]
        : undefined,
      confirmLabel: tr('save', 'Save'),
      cancelLabel: tr('cancel', 'Cancel'),
    }))) return
    if (!beginSingleAction(saveBatchInFlightRef, { blocked: savingId != null })) return
    setSavingId(batch.id)
    try {
      const res = await updateBatch(batch.id, {
        expiryDate: draft.expiryDate || null,
        receivedAt: draft.receivedAt || null,
        notes: draft.notes.trim() || null,
        // Owner (Sep 17): a batch that arrived without a supplier can be
        // given one here, and a wrong one corrected -- the same PATCH the
        // stock-in session editor already used, on the surface that edits
        // one batch directly.
        supplierId: draft.supplierName.trim() ? draft.supplierId : null,
        supplierName: draft.supplierName.trim() || null,
        expectedUpdatedAt: batch.updated_at ?? null,
      })
      if (res?.success === false) {
        notify((res as any)?.error || tr('update_failed', 'Changes not saved'), 'error')
        return
      }

      // Quantity is a separate scoped correction (PATCH .../branches/:id,
      // a stock-take SET for this batch at this branch only) rather than
      // part of the lot/expiry/notes PATCH above -- it moves
      // branch_stock/products.stock_quantity too, so it's only sent when
      // the field actually changed. This is what lets a stock change be
      // applied to one specific batch instead of the product overall.
      if (quantityChange) {
        try {
          const qtyRes = await updateBatchBranchQuantity(batch.id, draft.branchId, nextQuantity, held, stockKindNoteWire(change, asks))
          if ((qtyRes as any)?.success === false) throw new Error((qtyRes as any)?.error || tr('update_failed', 'Changes not saved'))
          const saved = Number((qtyRes as any)?.after?.branchQuantity)
          if (Number.isFinite(saved)) setBranchNow((prev) => ({ ...prev, [draft.branchId]: saved }))
        } catch (error) {
          // The date's own fields are saved, so the row is read again before the next Save; what was typed stays.
          await load()
          const ask = stockRuleAsk(error)
          if (!ask) throw error
          setAsked([ask])
          setRefusals((count) => count + 1)
          return
        }
      }

      notify(tr('batch_updated', 'Received date updated'))
      setEditingId(null)
      await load()
      onChanged()
    } catch (e: unknown) {
      // A Set is held while a count of this product waits for approval: said in the person's language, not the Worker's English.
      notify((e as { code?: unknown } | null)?.code === 'inventory_check_count_pending' ? tr('inventoryCheckCountPending', 'This is blocked while a count of this product is waiting for approval. Approve or reject that count first.') : e instanceof Error ? e.message : tr('update_failed', 'Changes not saved'), 'error')
    } finally {
      finishSingleAction(saveBatchInFlightRef)
      setSavingId(null)
    }
  }

  const deactivate = async (batch: ProductBatch) => {
    const batchLabel = batchDisplayLabel({ id: batch.id, lot_code: batch.lot_code ?? null, received_at: batch.received_at ?? null, batch_number: batch.batch_number ?? null }, t('batch') || 'Received date')
    if (!(await askToConfirm({
      title: tr('deactivate', 'Deactivate'),
      message: tr(
        'confirm_deactivate_batch_details',
        'Deactivate {batch} for {product}? It will no longer be available for new stock operations.',
      )
        .replace('{batch}', batchLabel)
        .replace('{product}', product?.name || 'this product'),
      confirmLabel: tr('deactivate', 'Deactivate'),
      cancelLabel: tr('cancel', 'Cancel'),
      danger: true,
    }))) return
    setSavingId(batch.id)
    try {
      const res = await deactivateBatch(batch.id)
      if (res?.success === false) {
        notify((res as any)?.error || tr('deactivate_failed', 'Not deactivated'), 'error')
        return
      }
      notify(tr('batch_deactivated', 'Received date deactivated'))
      if (editingId === batch.id) setEditingId(null)
      await load()
      onChanged()
    } catch (e: unknown) {
      notify(e instanceof Error ? e.message : tr('deactivate_failed', 'Not deactivated'), 'error')
    } finally {
      setSavingId(null)
    }
  }

  const ordered = orderLotsOnHandFirst(sortLotsForDisplay(batches), (batch) => batch.quantity)
  const view = splitReceivedDates(ordered, { quantityOf: (batch) => batch.quantity, isEditing: (batch) => editingId === batch.id, showMore, showEmpty })
  const foldClass = 'flex min-h-9 w-full items-center justify-center gap-1 rounded-lg border border-dashed border-gray-200 px-2 text-xs leading-relaxed text-gray-500 hover:bg-gray-50 dark:border-gray-700 dark:text-gray-400 dark:hover:bg-gray-700/50'

  // The list: dates with stock, "Show N more", the "No stock (N)" row, then the dates without stock that are in view.
  const items: Array<ProductBatch | 'more' | 'none'> = [
    ...view.stock,
    ...(view.moreCount > 0 || view.canShowLess ? ['more' as const] : []),
    ...(view.emptyCount > 0 ? ['none' as const] : []),
    ...view.empty,
  ]

  return createPortal(
    <>
    <div className="modal-viewport-safe window-close-room pointer-events-auto fixed inset-0 z-[1050] flex items-end justify-center overflow-y-auto bg-black/50 sm:items-center" onClick={closeIfIdle}>
      <div className="modal-panel-safe window-close-above flex w-full flex-col rounded-t-2xl bg-white shadow-2xl dark:bg-gray-800 sm:max-w-lg sm:rounded-2xl" onClick={(event) => event.stopPropagation()}>
        {/* Title and branch on ONE row, the product under it (owner, 27 Dec). The choice waits while a date is being edited. */}
        <div className="border-b border-gray-200 px-4 py-3 dark:border-gray-700">
          <div className="flex items-center gap-2">
            <h2 className="min-w-0 flex-1 text-sm font-bold leading-relaxed text-gray-900 dark:text-white sm:text-base">{tr('manage_batches', 'Manage Received Dates')}</h2>
            <BranchPick branches={branches} value={branchChoice} onChange={setBranchChoice} t={t} className={editingId !== null ? 'invisible' : ''} />
            <button type="button" onClick={closeIfIdle} className="window-close" disabled={!!savingId} title={t('close') || 'Close'} aria-label={t('close') || 'Close'}>
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="mt-0.5 detail-scroll-text text-xs text-gray-400">{product.name}</div>
        </div>

        <div className="modal-scroll space-y-2 p-4">
          {dayDetail ? (
            <SectionCard
              kind="stock"
              collapsible={false}
              onBack={() => setDayDetail(null)}
              backLabel={tr('back', 'Back', 'ថយក្រោយ')}
              title={`${tr('movements_on_day', 'Movements on', 'ចលនាស្តុកនៅ')} ${fmtDateOnly(dayDetail)}`}
              subtitle={tr('day_detail_time_hint', 'Times shown where recorded — imported history carries the date only.', 'បង្ហាញម៉ោងដែលបានកត់ត្រា — ប្រវត្តិនាំចូលមានតែកាលបរិច្ឆេទប៉ុណ្ណោះ។')}
            >
              <div className="space-y-1.5 p-3">
                {dayLoading ? (
                  <div className="py-6 text-center text-sm text-gray-400">{t('loading') || 'Loading...'}</div>
                ) : dayError ? (
                  <div className="ui-error">{dayError}</div>
                ) : dayMovements.length === 0 ? (
                  <div className="py-6 text-center text-sm text-gray-400">{tr('no_movements_that_day', 'No recorded movements on this day for this branch.', 'គ្មានចលនាស្តុកដែលបានកត់ត្រានៅថ្ងៃនេះសម្រាប់សាខានេះទេ។')}</div>
                ) : dayMovements.map((movement, index) => {
                  const type = String(movement.movement_type || '').toLowerCase()
                  const label = type === 'add' ? tr('stock_in', 'Stock in', 'ស្តុកចូល')
                    : type === 'sale' ? tr('sale', 'Sale', 'ការលក់')
                    : type === 'remove' || type === 'out' ? tr('stock_out', 'Stock out', 'ស្តុកចេញ')
                    : type.startsWith('adjust') ? tr('adjustment', 'Adjustment', 'ការកែតម្រូវ')
                    : movement.movement_type || '—'
                  const inbound = type === 'add'
                  const time = movementTime(movement.created_at)
                  const model = buildHistoryRowModel(movement)
                  // N13 (round 2): a sale row here named nothing either. The
                  // receipt leads the fact line -- same composition, same
                  // wording as every other reader of a movement row.
                  const receipt = formatHistoryReference(model.reference, {
                    sale: tr('sale', 'Sale', 'ការលក់'),
                    return: tr('return', 'Return', 'ការប្រគល់មកវិញ'),
                  })
                  const factLine = [receipt, movementReasonWords(model.reason, t), model.branch, model.actor].filter(Boolean).join(' · ')
                  return (
                    <div key={movement.id ?? index} className="flex items-center gap-2 rounded-lg border border-gray-100 px-2.5 py-1.5 text-xs dark:border-gray-700">
                      <span className="w-12 flex-shrink-0 font-mono text-gray-500 dark:text-gray-400">
                        {time || tr('date_only', 'date', 'កាលបរិច្ឆេទ')}
                      </span>
                      <span className={`flex-shrink-0 rounded-full px-2 py-0.5 font-medium ${inbound ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300' : 'bg-orange-50 text-orange-700 dark:bg-orange-900/30 dark:text-orange-300'}`}>
                        {label}
                      </span>
                      <span className="flex-shrink-0 font-semibold text-gray-900 dark:text-white">
                        {inbound ? '+' : '-'}{Math.abs(Number(movement.quantity) || 0)}
                      </span>
                      {/* N13: this printed `reason || branch_name`, so one cell
                          silently meant two different things and you could not
                          tell which. Same facts, same order, same shared
                          placeholder as every other history surface -- with the
                          receipt in front when the row names a record.
                          Through TruncatedText, like the ledger's own receipt
                          line: the line now LEADS with a receipt id, and a
                          `title` on a clipped span is unreachable by tap. */}
                      <TruncatedText text={factLine} className="min-w-0 flex-1 text-gray-400" />
                    </div>
                  )
                })}
              </div>
            </SectionCard>
          ) : loading ? (
            <div className="py-8 text-center text-sm text-gray-400">{t('loading') || 'Loading...'}</div>
          ) : loadError ? (
            <div className="ui-error">{loadError}</div>
          ) : batches.length === 0 ? (
            <div className="py-8 text-center text-sm text-gray-400">{shownIds.length === 1 ? tr('no_batches_for_branch', 'No received dates for this branch') : tr('no_data_found', 'No data found')}</div>
          ) : items.map((batch) => {
            if (batch === 'more') {
              return (
                <button key="more" type="button" data-received-more="" aria-expanded={showMore} className={foldClass} onClick={() => setShowMore((value) => !value)}>
                  {view.canShowLess ? tr('show_less', 'Show less') : tr('show_n_more', 'Show {n} more').replace('{n}', String(view.moreCount))}
                </button>
              )
            }
            if (batch === 'none') {
              return (
                <button key="none" type="button" data-received-empty="" aria-expanded={showEmpty} className={foldClass} onClick={() => setShowEmpty((value) => !value)}>
                  <span>{tr('out_of_stock', 'No Stock')} ({view.emptyCount})</span>
                  <ChevronDown className={`h-3.5 w-3.5 shrink-0 ${showEmpty ? 'rotate-180' : ''}`} aria-hidden="true" />
                </button>
              )
            }
            const isEditing = editingId === batch.id
            const isSaving = savingId === batch.id
            const quantityAsks = isEditing ? quantityEdit(batch).asks : null
            // Dates that hold no stock are greyed but still viewable and
            // editable (owner, 2026-09-25). The editor itself is never dimmed.
            const soldOut = batch.is_active && isDepletedLot(batch.quantity) && !isEditing
            // Over several branches: each branch's figure, small, beside the total.
            const perBranch = shownIds.length > 1 && batch.branches?.length
              ? batch.branches.map((entry) => `${entry.branch_name} ${entry.quantity}`).join(' · ')
              : ''
            // A heading that is the received day itself is the link to that day, so the card says the date once.
            const heading = batchDisplayLabel(batch, tr('batch', 'Received date'))
            const receivedDay = batch.received_at ? batchReceivedIsoDay(batch.received_at) : ''
            const headingOpensDay = !!receivedDay && heading === fmtDateOnly(receivedDay)
            return (
              <div key={batch.id} data-received-date={batch.id} className={`rounded-xl border px-3 py-2.5 ${batch.is_active ? 'border-amber-100 bg-amber-50/70 dark:border-amber-900/50 dark:bg-amber-950/20' : 'border-gray-200 bg-gray-50 opacity-60 dark:border-gray-700 dark:bg-gray-900/40'} ${soldOut ? 'opacity-50' : ''}`}>
                {isEditing ? (
                  <div className="space-y-2">
                    <div className="grid gap-2 sm:grid-cols-2">
                      <label className="block">
                        <span className="mb-1 block text-[11px] font-medium text-gray-600 dark:text-gray-400">{tr('batch_date', 'Received date')}</span>
                        {/* Typed, not a native picker (Sep 3) -- this date
                            IS the lot code, and staff key it as digits. */}
                        <DateEntryInput
                          className="w-full text-sm"
                          t={t}
                          ariaLabel={tr('batch_date', 'Received date')}
                          when="past"
                          value={draft.receivedAt}
                          onChange={(iso) => setDraft((prev) => ({ ...prev, receivedAt: iso }))}
                        />
                        {/* Preview only -- the backend always recomputes
                            and stores the authoritative code itself from
                            whichever date is actually submitted (see
                            batchCode.ts's dateToBatchCode). There is no
                            more separately-editable lot code; correcting
                            this date IS how the batch's code is
                            corrected. */}
                        <span className="mt-1 block text-[11px] text-gray-400">
                          {tr('batch_code_preview', 'Received date code')}: {dateToBatchCode(draft.receivedAt) || '--'}
                        </span>
                      </label>
                      <label className="block">
                        <span className="mb-1 block text-[11px] font-medium text-gray-600 dark:text-gray-400">{tr('expiry_date', 'Expiry date')}</span>
                        <DateEntryInput
                          className="w-full text-sm"
                          t={t}
                          ariaLabel={tr('expiry_date', 'Expiry date')}
                          when="future"
                          value={draft.expiryDate}
                          onChange={(iso) => setDraft((prev) => ({ ...prev, expiryDate: iso }))}
                        />
                      </label>
                    </div>
                    <label className="block">
                      <span className="mb-1 block text-[11px] font-medium text-gray-600 dark:text-gray-400">
                        {tr('batch_quantity_at_branch', 'Quantity at this branch')}
                      </span>
                      {/* One quantity per save, for one branch: named beside the box, picked only when more than one is possible. */}
                      <span className="flex min-w-0 flex-wrap items-center gap-2">
                        <input
                          className="input min-w-[5rem] flex-1 text-sm"
                          type="number"
                          min={0}
                          step="any"
                          inputMode="decimal"
                          value={draft.quantity}
                          disabled={!draft.branchId}
                          onChange={(event) => { setAsked([]); setDraft((prev) => ({ ...prev, quantity: event.target.value })) }}
                        />
                        {shownIds.length > 1 ? (
                          <AppSelect
                            value={draft.branchId}
                            onChange={(branchId) => { setAsked([]); setDraft((prev) => ({ ...prev, branchId, quantity: String(heldAt(batch, branchId)) })) }}
                            ariaLabel={t('branch') || 'Branch'}
                            className="w-36 max-w-full"
                            buttonClassName="h-10 w-full text-sm"
                            menuClassName="min-w-[13rem]"
                            optionClassName="text-sm"
                            options={[
                              // Without this the select would show the first branch as if it were chosen.
                              ...(draft.branchId ? [] : [{ value: '', label: tr('select_branch', 'Select Branch') }]),
                              ...branchSelectOptions.filter((option) => shownIds.map(String).includes(String(option.value))),
                            ]}
                          />
                        ) : branches.length > 1 ? (
                          <span data-quantity-branch="" className="detail-scroll-text max-w-[9rem] shrink-0 text-xs leading-relaxed text-gray-500 dark:text-gray-400">{branches.find((branch) => String(branch.id) === draft.branchId)?.name}</span>
                        ) : null}
                      </span>
                      <span className="mt-1 block text-[11px] text-gray-400">
                        {tr('batch_quantity_scoped_hint', 'A stock-take correction for this received date only -- other received dates of this product are not affected.')}
                      </span>
                    </label>
                    {quantityAsks ? (
                      <div className="rounded-lg border border-gray-200 bg-white p-2 dark:border-gray-700 dark:bg-gray-800">
                        <StockKindNote value={change} onChange={setChange} asks={quantityAsks} refusals={refusals} tr={tr} disabled={isSaving} onEnter={() => { void saveEdit(batch) }} />
                      </div>
                    ) : null}
                    {/* The stored supplier is posted back unchanged on save; only a role holding Change supplier may pick another. */}
                    {canChangeSupplier ? (
                      <SupplierPickerField
                        idPrefix={`manage-batch-${batch.id}`}
                        value={{ supplierId: draft.supplierId, supplierName: draft.supplierName }}
                        onChange={(next) => setDraft((prev) => ({ ...prev, supplierId: next.supplierId, supplierName: next.supplierName }))}
                        tr={(key, fallbackEn) => tr(key, fallbackEn || '')}
                      />
                    ) : null}
                    <label className="block">
                      <span className="mb-1 block text-[11px] font-medium text-gray-600 dark:text-gray-400">{t('notes') || 'Notes'}</span>
                      <textarea
                        className="input min-h-[60px] w-full text-sm"
                        value={draft.notes}
                        onChange={(event) => setDraft((prev) => ({ ...prev, notes: event.target.value }))}
                      />
                    </label>
                    <div className="sticky bottom-0 -mx-1 flex justify-end gap-2 border-t border-amber-100 bg-amber-50 px-1 pt-2 dark:border-amber-900/50 dark:bg-amber-950">
                      <button type="button" className="btn-secondary px-3 py-1.5 text-xs" onClick={cancelEdit} disabled={isSaving}>
                        {t('cancel') || 'Cancel'}
                      </button>
                      <button type="button" className="btn-primary px-3 py-1.5 text-xs" onClick={() => saveEdit(batch)} disabled={isSaving}>
                        {isSaving ? (t('saving') || 'Saving...') : (t('save') || 'Save')}
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-baseline gap-2">
                        {headingOpensDay
                          ? <button type="button" data-received-day="" aria-label={`${tr('received_on', 'Received', 'បានទទួល')} ${heading}`} className="shrink-0 font-semibold text-blue-600 hover:underline dark:text-blue-300" onClick={() => setDayDetail(receivedDay)}>{heading} ›</button>
                          : <span className="shrink-0 font-semibold text-amber-700 dark:text-amber-200">{heading}</span>}
                        {perBranch ? <span data-received-branches="" className="detail-scroll-text min-w-0 flex-1 text-[11px] leading-relaxed text-gray-500 dark:text-gray-400">{perBranch}</span> : null}
                      </div>
                      {/* Compact product-card-style meta: received date (drills
                          to the day view where the times live), expiry and
                          supplier collapse onto ONE wrapping line instead of a
                          stack of separate rows (user, Aug 29: "like product
                          cards ... compact, less rows"). */}
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-gray-500 dark:text-gray-300">
                        {[
                          batch.received_at && !headingOpensDay ? (
                            <button
                              type="button"
                              className="text-blue-600 hover:underline dark:text-blue-300"
                              onClick={() => setDayDetail(receivedDay || null)}
                            >
                              {tr('received_on', 'Received', 'បានទទួល')} {fmtDateOnly(batchReceivedIsoDay(batch.received_at))} ›
                            </button>
                          ) : null,
                          <span>{tr('expiry', 'Expiry')} {batch.expiry_date ? fmtDateOnly(batch.expiry_date) : tr('no_expiry', 'No expiry')}</span>,
                          batch.supplier_name === undefined ? null : <span className={`max-w-[9rem] detail-scroll-text ${hasSupplier(batch.supplier_name) ? '' : 'text-gray-400'}`} title={supplierDisplay(batch.supplier_name, tr)}>{supplierDisplay(batch.supplier_name, tr)}</span>,
                          !batch.is_active ? <span className="font-medium text-gray-400">{tr('deactivated', 'Deactivated')}</span> : null,
                        ].filter(Boolean).map((node, i) => (
                          <span key={i} className="inline-flex min-w-0 items-center gap-1.5">
                            {i > 0 ? <span className="text-gray-300 dark:text-gray-600" aria-hidden="true">·</span> : null}
                            {node}
                          </span>
                        ))}
                      </div>
                      {batch.notes ? <div className="mt-0.5 detail-scroll-text text-[11px] text-gray-400" title={batch.notes}>{batch.notes}</div> : null}
                    </div>
                    <div className="flex flex-shrink-0 flex-col items-end gap-1">
                      <div className="whitespace-nowrap text-sm font-medium text-gray-900 dark:text-white">{batch.quantity} {product.unit}</div>
                      {/* Edit and Deactivate are Inventory writes (Adjust / receive at Full); a role without them sees the lots, not buttons the Worker refuses. */}
                      {canEditBatches ? (
                        <div className="flex items-center gap-0.5">
                          <button type="button" className="rounded-lg px-2 py-1 text-xs font-medium text-blue-600 hover:bg-blue-50 dark:text-blue-300 dark:hover:bg-blue-950/30" onClick={() => startEdit(batch)} disabled={isSaving}>
                            {t('edit') || 'Edit'}
                          </button>
                          {batch.is_active ? (
                            <button
                              type="button"
                              className="flex items-center rounded-lg px-1.5 py-1 text-xs font-medium text-red-600 hover:bg-red-50 disabled:opacity-50 dark:text-red-300 dark:hover:bg-red-950/30"
                              onClick={() => deactivate(batch)}
                              disabled={isSaving}
                              title={tr('deactivate', 'Deactivate')}
                              aria-label={tr('deactivate', 'Deactivate')}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>

        {/* The header X is the single close affordance -- the old footer
            "Close" button duplicated it (user ask); edits here auto-save per
            row, so there was no other footer action to keep. */}
      </div>
      <UnsavedChangesPrompt guard={closeGuard} />
    </div>
    {/* Beside the backdrop, not inside it: React bubbles the dialog's clicks
        through the component tree, so inside it Confirm and Cancel also closed
        Manage Received Dates. */}
    {confirmDialog}
    </>,
    document.body,
  )
}
