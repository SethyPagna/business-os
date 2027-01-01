import { useEffect, useState } from 'react'
import Gift from 'lucide-react/dist/esm/icons/gift.js'
import X from 'lucide-react/dist/esm/icons/x.js'
import { stockReasonWords } from '../../utils/stockKindNote.ts'
import { stockConditionLabel } from '../../utils/stockCondition.ts'
import { freeRowText, linePaidTotal, type StockSessionLine } from '../../utils/stockSessionDraft.ts'

type Translate = (key: string, fallbackEn?: string, fallbackKm?: string) => string

const DOT: Record<StockSessionLine['status'], string> = {
  queued: 'bg-gray-300 dark:bg-gray-500',
  saving: 'animate-pulse bg-blue-500',
  saved: 'bg-emerald-500',
  error: 'bg-red-500',
}

const ICON_BUTTON = 'flex h-8 w-8 shrink-0 items-center justify-center rounded-md disabled:opacity-50'

/**
 * The session's lines (spec 3.5), tap to edit, x to remove: the name, and under it everything else in one row over the
 * whole width, below the buttons too (owner, 30 Dec 2026).
 * An Add item's free units are its own row underneath (owner, 30 Sep), opened
 * from the item's Free action; only the quantity is typed there.
 */
export default function StockSessionItems({
  lines, tr, usdSymbol, canViewCosts, canFree, busy, editingKey, freeEditKey, invalidKey, onEdit, onRemove, onFree, onFreeQuantity,
}: {
  lines: StockSessionLine[]
  tr: Translate
  usdSymbol: string
  canViewCosts: boolean
  /** Free units are receipt data: only users who may receive with costs add them. */
  canFree: boolean
  busy: boolean
  editingKey: string
  /** The item whose free row is open for typing, even at 0. */
  freeEditKey: string
  /** The item that stops Next (no units at all). */
  invalidKey: string
  onEdit: (line: StockSessionLine) => void
  onRemove: (key: string) => void
  onFree: (key: string | null) => void
  onFreeQuantity: (key: string, value: string) => void
}) {
  // Not everybody knows the gift: pressed, it says its name for a moment.
  const [named, setNamed] = useState('')
  useEffect(() => {
    if (!named) return undefined
    const timer = window.setTimeout(() => setNamed(''), 2000)
    return () => window.clearTimeout(timer)
  }, [named])
  if (!lines.length) return null
  const freeLabel = tr('stock_receipt_free_goods', 'Free'), giftName = tr('stock_free_units', 'Free units')
  return (
    <section aria-label={tr('items', 'Items')} className="min-w-0">
      <div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">
        {tr('items', 'Items')} <span className="tabular-nums">{lines.length}</span>
      </div>
      <ul className="divide-y divide-gray-100 rounded-xl border border-gray-200 dark:divide-gray-700 dark:border-gray-700">
        {lines.map((line) => {
          const editable = !busy && line.status !== 'saved' && !line.needsRemoval
          const amount = line.mode === 'remove' ? `−${line.quantity}` : line.mode === 'set' ? `= ${line.quantity}` : `+${line.quantity}`
          const tone = line.mode === 'remove' ? 'text-red-600 dark:text-red-400' : line.mode === 'set' ? 'text-amber-700 dark:text-amber-300' : 'text-emerald-700 dark:text-emerald-300'
          const cost = canViewCosts && line.mode === 'add' && !line.quantityOnly ? `${usdSymbol}${linePaidTotal(line).toFixed(2)}` : ''
          const freeOpen = line.mode === 'add' && (line.freeQuantity > 0 || freeEditKey === line.key)
          const canAddFree = editable && canFree && line.mode === 'add' && !freeOpen
          const freeText = freeRowText(line, usdSymbol)
          return (
            <li key={line.key} className={`${editingKey === line.key ? 'bg-blue-50/70 dark:bg-blue-900/20' : ''} ${invalidKey === line.key ? 'ring-2 ring-inset ring-red-400' : ''}`}>
              <div className="relative text-sm">
                <button
                  type="button"
                  disabled={!editable}
                  onClick={() => onEdit(line)}
                  aria-label={`${tr('edit', 'Edit')}: ${line.productName}`}
                  className="block w-full min-w-0 px-2 py-1.5 text-left disabled:cursor-default"
                >
                  <span className={`flex min-h-7 items-start gap-2 ${canAddFree ? 'pr-[4.25rem]' : 'pr-8'}`}>
                    <span aria-hidden="true" className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${DOT[line.status]}`} />
                    <span className="min-w-0 break-words text-gray-800 dark:text-gray-200">
                      {line.productName}
                      {line.createdProduct ? <span className="ml-1 inline-block rounded bg-emerald-100 px-1 align-middle text-[10px] font-semibold text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">{tr('stock_session_new_product', 'New')}</span> : null}
                    </span>
                  </span>
                  <span className="flex flex-wrap items-baseline gap-x-2 pl-4">
                    {line.product.barcode ? <span className="break-all dense-id text-[10px] text-gray-400">{line.product.barcode}</span> : null}
                    {line.reason ? <span className="min-w-0 break-words text-[11px] text-gray-400">{line.reason}</span> : null}
                    <span className="ml-auto text-right text-xs tabular-nums text-gray-500 dark:text-gray-400">
                      <span className={`font-semibold ${tone}`}>{amount}</span>
                      {(line.held?.steps || []).map((step) => ` · ${stockConditionLabel(step.tag)} ${step.before} → ${step.after}${step.action === 'dispose' ? ` (${tr('stock_held_thrown', 'Thrown away')})` : step.action === 'restore' ? ` (${tr('back_to_stock', 'Back to stock')})` : ''}`).join('')}
                      {line.batchLabel ? ` · ${line.batchLabel}` : ''}
                      {line.savedReason ? ` · ${stockReasonWords(line.savedReason, tr)}` : ''}
                      {cost ? ` · ${cost}` : ''}
                    </span>
                  </span>
                  {(line.status === 'error' || line.asked?.length) && line.detail ? <span className="ui-error-field block break-words pl-4">{line.detail}</span> : null}
                </button>
                <span className="absolute right-1 top-1 flex">
                {canAddFree ? (
                  <button type="button" onClick={() => { onFree(line.key); setNamed(line.key) }} aria-label={giftName} title={giftName} className={`${ICON_BUTTON} text-emerald-600 hover:bg-emerald-50 dark:text-emerald-300 dark:hover:bg-emerald-900/20`}>
                    <Gift className="h-4 w-4" />
                  </button>
                ) : null}
                {line.status !== 'saved' ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onRemove(line.key)}
                    aria-label={tr('remove', 'Remove')}
                    title={tr('remove', 'Remove')}
                    className={`${ICON_BUTTON} hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-900/20 ${line.needsRemoval ? 'bg-red-50 text-red-600 dark:bg-red-900/20' : 'text-gray-400'}`}
                  >
                    <X className="h-4 w-4" />
                  </button>
                ) : null}
                </span>
                {named === line.key ? <span role="status" className="pointer-events-none absolute right-10 top-1.5 z-10 rounded-md bg-gray-900 px-2 py-1 text-xs font-medium text-white shadow-lg dark:bg-gray-100 dark:text-gray-900">{giftName}</span> : null}
              </div>
              {freeOpen ? (
                <div className="flex items-center gap-1.5 pb-1.5 pl-6 pr-2 text-xs tabular-nums text-emerald-700 dark:text-emerald-300" data-stock-free-row>
                  <Gift className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  {editable && canFree ? (
                    <input
                      type="number"
                      min="0"
                      step="1"
                      inputMode="numeric"
                      autoFocus={freeEditKey === line.key && line.freeQuantity === 0}
                      aria-label={`${freeLabel}: ${line.productName}`}
                      title={freeLabel}
                      value={line.freeQuantity > 0 ? String(line.freeQuantity) : ''}
                      placeholder="0"
                      onChange={(event) => onFreeQuantity(line.key, event.target.value)}
                      onBlur={() => { if (line.freeQuantity === 0) onFree(null) }}
                      className="input h-8 min-h-0 w-16 px-2 py-0.5 text-right text-sm"
                    />
                  ) : <span className="font-semibold">{line.freeQuantity}</span>}
                  <span className="min-w-0 flex-1 break-words">
                    {canViewCosts ? freeText.slice(String(line.freeQuantity).length) : ` ${freeLabel}`}
                  </span>
                  {editable && canFree ? (
                    <button type="button" onClick={() => { onFreeQuantity(line.key, ''); onFree(null) }} aria-label={`${tr('remove', 'Remove')}: ${freeLabel}`} title={tr('remove', 'Remove')} className={`${ICON_BUTTON} h-7 w-7 text-gray-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-900/20`}>
                      <X className="h-3.5 w-3.5" />
                    </button>
                  ) : null}
                </div>
              ) : null}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
