// Conflicts: the received dates of every product that name no supplier (owner, 1 Jan 2027). Nothing is read until the
// type is pressed; then a page at a time. A supplier is given with the window the product's details already use.
import { useCallback, useEffect, useRef, useState } from 'react'
import { useApp } from '../../AppContext'
import { getNoSupplierDates, type NoSupplierDate } from '../../api/productReadTransport.ts'
import { batchDisplayLabel } from '../../utils/batchLabel.ts'
import { fmtDate } from '../../utils/formatters'
import { canViewSupplier } from '../../utils/supplierAccess.ts'
import type { PermissionUser } from '../../utils/permissions.ts'
import { ConflictIcon, CONFLICT_ICON_CLASS } from '../shared/ConflictIcon.ts'
import ChipRail, { RailChip } from '../shared/kit/ChipRail.tsx'
import AttributeSupplierModal from './surfaces/AttributeSupplierModal.tsx'

type Translate = (key: string) => string | undefined
type List = { items: NoSupplierDate[]; next: string | null; status: 'idle' | 'loading' | 'ready' | 'failed' }

const EMPTY: List = { items: [], next: null, status: 'idle' }

export default function NoSupplierDatesSection({ t, notify, onPreviewProduct, refreshToken = 0 }: {
  t: Translate
  notify: (message: string, tone?: string) => void
  onPreviewProduct?: (productId: number) => void
  /** The tab's own Refresh bumps this. */
  refreshToken?: number
}) {
  const { user, can } = useApp() as { user: PermissionUser; can?: (section: string, action: string) => boolean }
  const tr = useCallback((key: string, fallback?: string) => t(key) || fallback || key, [t])
  const allowed = canViewSupplier(user)
  // The server asks for the same two before it writes a supplier (POST /:id/suppliers/backfill).
  const canAssign = !can || (can('products', 'edit') && can('products', 'supplier'))
  const [open, setOpen] = useState(false)
  const [list, setList] = useState<List>(EMPTY)
  const [assign, setAssign] = useState<{ productId: number; lots: NoSupplierDate[] } | null>(null)
  const [opening, setOpening] = useState(0)
  const round = useRef(0)

  const load = useCallback(async (after?: string) => {
    const mine = ++round.current
    setList((current) => (after ? { ...current, status: 'loading' } : { ...EMPTY, status: 'loading' }))
    try {
      const page = await getNoSupplierDates(after ? { after } : {})
      if (mine !== round.current) return
      setList((current) => ({ items: after ? [...current.items, ...page.items] : page.items, next: page.next, status: 'ready' }))
    } catch {
      if (mine === round.current) setList((current) => ({ ...current, status: 'failed' }))
    }
  }, [])

  useEffect(() => { if (open) void load() }, [open, refreshToken, load])

  if (!allowed) return null

  const startAssign = async (productId: number) => {
    setOpening(productId)
    try {
      // Every date of the product without one, not only those on the page shown.
      const result = await getNoSupplierDates({ productId })
      if (result.items.length) setAssign({ productId, lots: result.items })
      else void load()
    } catch {
      notify(tr('batches_load_failed', 'Could not load received dates.'), 'error')
    } finally {
      setOpening(0)
    }
  }

  // Only that product's rows are read again: the pages already walked stay.
  const assigned = async (productId: number) => {
    try {
      const left = new Set((await getNoSupplierDates({ productId })).items.map((row) => row.id))
      setList((current) => ({ ...current, items: current.items.filter((row) => row.product_id !== productId || left.has(row.id)) }))
      setAssign((current) => (current && current.productId === productId ? { ...current, lots: current.lots.filter((row) => left.has(row.id)) } : current))
    } catch {
      void load()
    }
  }

  return (
    <section data-no-supplier-dates className="space-y-2 border-t border-gray-100 pt-3 dark:border-zinc-800">
      <div className="flex min-w-0 items-center gap-1.5">
        <ConflictIcon aria-hidden="true" className={`h-4 w-4 shrink-0 ${CONFLICT_ICON_CLASS}`} />
        <ChipRail label={tr('type', 'Type')} className="flex-1">
          <RailChip data-no-supplier-chip selected={open} onClick={() => setOpen((value) => !value)}>
            {tr('conflict_type_no_supplier', 'No supplier')}
          </RailChip>
        </ChipRail>
      </div>
      {open ? (
        <>
          {list.items.length ? (
            <ul className="divide-y divide-gray-100 rounded-xl border border-gray-200 dark:divide-zinc-800 dark:border-zinc-700">
              {list.items.map((row) => {
                const name = row.product_name || `#${row.product_id}`
                const date = row.received_at ? fmtDate(row.received_at) : '--'
                const label = batchDisplayLabel({ id: row.id, lot_code: row.lot_code, received_at: row.received_at })
                return (
                  <li key={row.id} data-no-supplier-row className="flex items-center gap-2 px-2 py-1 text-sm">
                    <button type="button" onClick={() => onPreviewProduct?.(row.product_id)} disabled={!onPreviewProduct} className="min-w-0 flex-1 py-0.5 text-left disabled:cursor-default">
                      <span className="break-words font-medium text-gray-800 dark:text-gray-200">{name}</span>
                      {/* Under the name on a phone, beside it from there up. */}
                      <span className="block break-words text-[11px] tabular-nums text-gray-500 sm:ml-2 sm:inline dark:text-gray-400">
                        {row.barcode ? `${row.barcode} · ` : ''}{date}{label && label !== date ? ` · ${label}` : ''} · ×{row.quantity}
                      </span>
                    </button>
                    {canAssign ? (
                      <button type="button" data-no-supplier-assign disabled={opening === row.product_id} onClick={() => void startAssign(row.product_id)} className="h-9 max-w-[45%] shrink-0 rounded-lg border border-gray-200 px-2.5 text-xs font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-50 dark:border-gray-600 dark:text-blue-300 dark:hover:bg-blue-900/30">
                        {tr('attribute_supplier', 'Attribute supplier')}
                      </button>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          ) : null}
          {list.status === 'loading' ? <div className="py-3 text-center text-sm text-gray-400">{tr('loading', 'Loading...')}</div> : null}
          {list.status === 'ready' && !list.items.length && !list.next ? (
            <div className="rounded-xl border border-dashed border-gray-200 px-4 py-4 text-center text-sm text-gray-400 dark:border-zinc-700">{tr('no_supplier_dates_empty', 'Every received date names a supplier.')}</div>
          ) : null}
          {list.status === 'failed' ? (
            <div role="alert" className="ui-error flex items-center justify-center gap-2 py-2">
              {tr('batches_load_failed', 'Could not load received dates.')}
              <button type="button" onClick={() => void load()} className="underline">{tr('retry', 'Retry')}</button>
            </div>
          ) : null}
          {list.next && list.status === 'ready' ? (
            <div className="flex justify-center">
              <button type="button" onClick={() => void load(list.next || undefined)} className="btn-secondary text-sm">{tr('load_more', 'Load more')}</button>
            </div>
          ) : null}
        </>
      ) : null}
      {assign ? (
        <AttributeSupplierModal
          productId={assign.productId}
          lots={assign.lots.map((row) => ({ id: row.id, lot_code: row.lot_code, batch_number: row.batch_number, received_at: row.received_at, supplier_name: null }))}
          tr={tr}
          notify={(message, type) => notify(String(message), type)}
          onClose={() => setAssign(null)}
          onDone={() => { void assigned(assign.productId) }}
        />
      ) : null}
    </section>
  )
}
