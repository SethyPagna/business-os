import { useState } from 'react'
import SupplierPickerField, { type SupplierChoice } from '../shared/SupplierPickerField.tsx'
import type { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import { attributeSupplierLots } from '../../api/contactWriteTransport.ts'
import { effectivePermissions, type PermissionUser } from '../../utils/permissions.ts'
import { canViewSupplier } from '../../utils/supplierAccess.ts'

// Owner list G19: received dates with no linked supplier are given one from the stock-in invoice window. The server records one
// Undo line, the same kind the product window's attribution writes.

type Translate = (key: string) => string | undefined
type Notify = (message: string, tone?: string) => void
type Ask = ReturnType<typeof useConfirmDialog>['askToConfirm']

/** A stock-in group with no linked supplier: none at all, or a name only. */
export function supplierMissing(supplierKey: string): boolean {
  return supplierKey === 'none' || supplierKey.startsWith('name:')
}

/** The grants POST /api/suppliers/attribute-lots asks for. */
export function mayAttributeLots(user: PermissionUser): boolean {
  const authority = effectivePermissions(user)
  return canViewSupplier(user) && authority.getPermissionTier('products') === 'full' && authority.can('products', 'edit') && authority.can('products', 'supplier')
}

const NOT_PICKED: SupplierChoice = { supplierId: null, supplierName: '' }

export function useLotSupplier({ t, notify, onRead, askToConfirm }: { t: Translate; notify: Notify; onRead: () => void; askToConfirm: Ask }) {
  const tr = (key: string, fallback: string): string => t(key) || fallback
  const [choice, setChoice] = useState<SupplierChoice>(NOT_PICKED)
  // Lines are ticked unless taken out, so a page is ticked as it arrives.
  const [unticked, setUnticked] = useState<ReadonlySet<number>>(() => new Set())
  const [busy, setBusy] = useState(false)

  const reset = () => { setChoice(NOT_PICKED); setUnticked(new Set()) }
  const toggle = (id: number) => setUnticked((current) => {
    const next = new Set(current)
    if (!next.delete(id)) next.add(id)
    return next
  })
  // Only the page in view: what was taken out on another page stays out.
  const toggleAll = (ids: number[]) => setUnticked((current) => {
    const takeOut = ids.every((id) => !current.has(id))
    const next = new Set(current)
    for (const id of ids) {
      if (takeOut) next.add(id)
      else next.delete(id)
    }
    return next
  })

  const save = async (ids: number[]) => {
    const { supplierId, supplierName } = choice
    const batchIds = ids.filter((id) => !unticked.has(id))
    if (supplierId == null || !batchIds.length) return
    const confirmed = await askToConfirm({
      title: tr('set_supplier', 'Set supplier'),
      message: tr('set_supplier_confirm', 'Set supplier to {name}? Lines: {n}').replace('{n}', String(batchIds.length)).replace('{name}', () => supplierName),
      confirmLabel: tr('save', 'Save'),
    })
    if (!confirmed) return
    setBusy(true)
    try {
      // "already" answers a repeat of a save whose first answer was lost: every line sent has this supplier.
      const result = await attributeSupplierLots(supplierId, batchIds) as { updated?: number; already?: boolean } | null
      const set = result?.already ? batchIds.length : result?.updated ?? batchIds.length
      notify(tr('set_supplier_done', 'Supplier set to {name}. Lines: {n}').replace('{n}', String(set)).replace('{name}', () => supplierName), 'success')
      // What was taken out stays out: the next supplier must not get those lines unseen.
      setChoice(NOT_PICKED)
    } catch (error) {
      const code = (error as { code?: string }).code
      notify(code === 'supplier_already_set' ? tr('supplier_already_set', 'Some already have a supplier. Nothing was saved.')
        : code === 'received_date_gone' ? tr('supplier_line_gone', 'Some lines are no longer in use. Nothing was saved.')
          : (error as Error).message || tr('supplier_attribute_failed', 'Could not attribute the supplier.'), 'error')
    } finally {
      // Read again after a refusal or a lost answer too: the write may have arrived.
      onRead()
      setBusy(false)
    }
  }

  return { choice, setChoice, ticked: (id: number) => !unticked.has(id), toggle, toggleAll, save, reset, busy, dirty: choice.supplierId != null || choice.supplierName.trim() !== '' }
}

/** The row above the invoice's lines: select all on this page, the supplier, Save. */
export function LotSupplierBar({ state, t, lineIds }: { state: ReturnType<typeof useLotSupplier>; t: Translate; lineIds: number[] }) {
  const tr = (key: string, fallback: string): string => t(key) || fallback
  // Only a supplier from the list can be saved here, so the picker says that instead of "recorded by name only".
  const pickerTr = (key: string, fallback?: string) => key === 'supplier_free_text_note'
    ? tr('supplier_pick_existing', 'Choose a supplier from the list.')
    : tr(key, fallback ?? key)
  const ready = state.choice.supplierId != null && lineIds.some(state.ticked) && !state.busy
  return (
    <div className="flex flex-wrap items-start gap-2 border-b border-gray-100 px-3 py-2 dark:border-gray-800">
      <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-gray-700 sm:mt-5 dark:text-gray-200">
        <input type="checkbox" className="h-4 w-4 rounded" checked={lineIds.length > 0 && lineIds.every(state.ticked)} onChange={() => state.toggleAll(lineIds)} />
        {tr('select_all', 'Select all')}
      </label>
      <div className="min-w-[12rem] flex-1 sm:max-w-sm">
        <SupplierPickerField value={state.choice} onChange={state.setChoice} tr={pickerTr} idPrefix="lot-supplier" disabled={state.busy} />
      </div>
      <button type="button" data-lot-supplier-save="" className="btn-primary min-h-11 px-4 text-sm sm:mt-5" disabled={!ready} onClick={() => void state.save(lineIds)}>
        {state.busy ? tr('saving', 'Saving...') : tr('save', 'Save')}
      </button>
    </div>
  )
}
