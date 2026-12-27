import Sentences from '../shared/Sentences.tsx'
import { Component, Suspense, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import Save from 'lucide-react/dist/esm/icons/save.js'
import RotateCcw from 'lucide-react/dist/esm/icons/rotate-ccw.js'
import type { InventoryCheckLotRow, InventoryCheckLotsAnswer, InventoryCheckProduct, InventoryCheckTranslator } from '../../types/inventoryChecks.ts'
import { countCheck, datesMissBranch, lotTotals, type LotDraft } from './inventoryCheckLots.ts'
import { SCAN_GUARD_PROPS } from '../../utils/scannerWedge.ts'
import { rowSetReady } from './inventoryCheckRowSet.ts'
import InventoryCheckStockMoved, { stockMovedSinceTyped } from './InventoryCheckStockMoved.tsx'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { loadLotEntries } from './inventoryCheckLotChunk.ts'
// The per-received-date entries are code only a viewer with ic_lot_counts on needs: they load as their own chunk, started when the list draws (preloadLotEntries), so they are there before any tap.
// lazyRetry: a failed or slow chunk is retried quietly and recovered by the project's own rules (never a reload while counts are unsubmitted: the page registers them as dirty work). Anything it still throws
// is caught by LotEntriesBoundary below, so a chunk that will not load can never take the page down or lose the counts typed (they live in the page's drafts, not here).
const newLotEntries = () => lazyRetry(loadLotEntries, 'inventory-check-lot-entries')
let InventoryCheckLotEntries = newLotEntries()
class LotEntriesBoundary extends Component<{ failed: (retry: () => void) => ReactNode; onRetry: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() { return this.state.failed ? this.props.failed(() => { this.props.onRetry(); this.setState({ failed: false }) }) : this.props.children }
}
import { INVALID_INPUT_CLASS } from '../shared/fieldMarks.tsx'
import { finiteQuantity, parseCount, signedDelta } from './InventoryCheckCountEditor.tsx'

// The count part of the product's window (owner, 27 Dec: one window for the details and the count). It stands on the Stock line: Count, the difference, Reset, and the reason a difference needs.
//
// The box is the product's one total. With ic_lot_counts on, its received dates sit folded under it: they are read ONCE when the window opens (one request, one product, never the page) and figures typed on them
// must add up to the total. A product that holds no batch here, or whose dates cannot tell the whole story (or any viewer / switch state that has none), has the total only. Counts are sellable units only.
// Nothing here shows or reads cost. Typing only changes the page's draft; nothing is written until Submit (or the direct Set of a Full stock adjuster, which confirms its own before and after).

export type InventoryCheckCountPanelProps = {
  product: InventoryCheckProduct
  /** The stock line it stands on (nothing for a viewer who may not see stock). */
  stockLine: ReactNode
  draft: { count: string; note?: string; lots?: LotDraft; selected: boolean; seen?: number | null; stockMoved?: unknown } | undefined
  /** Count per received date: the batches are read when this opens. False: one total (the switch is off, or the viewer cannot see stock). */
  byBatch: boolean
  loadLots?: (product: InventoryCheckProduct, signal: AbortSignal) => Promise<InventoryCheckLotsAnswer>
  canViewStock: boolean
  /** The viewer may read counts: each batch then shows what the latest count typed on it (it survives a reload). */
  canViewCounts?: boolean
  locked: boolean
  t: InventoryCheckTranslator
  /** Opened by a press on the count box: the cursor starts in it. */
  focus: boolean
  onClose: () => void
  /** Enter in the total: the window closes and the list moves on to the next row. */
  onAdvance?: () => void
  onCount: (product: InventoryCheckProduct, value: string) => void
  onNote: (product: InventoryCheckProduct, value: string) => void
  /** The stock changed after the count was typed, and the person says the count is still right. */
  onConfirmMoved?: (product: InventoryCheckProduct) => void
  onLotCount: (product: InventoryCheckProduct, row: InventoryCheckLotRow, value: string) => void
  onClear: (product: InventoryCheckProduct) => void
  onClearLots: (product: InventoryCheckProduct) => void
  /** The last Submit refused this product. */
  refused?: boolean
  /** Submit or Set found the reason missing. */
  needReason?: boolean
  /** What the last Set or Submit answered, while the window covers the page. */
  error?: string
  /** Full stock adjusters: Set the product to this complete count now. Resolves true once stock was written. */
  onSet?: (product: InventoryCheckProduct) => Promise<boolean>
}

const tool = 'inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full border-0 bg-transparent text-gray-600 hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50 lg:h-9 lg:w-9 dark:text-gray-300 dark:hover:bg-zinc-800'

export default function InventoryCheckCountPanel({ product, stockLine, draft, byBatch, loadLots, canViewStock, canViewCounts = false, locked, t, focus, onClose, onAdvance, onCount, onNote, onConfirmMoved, onLotCount, onClear, onClearLots, refused = false, needReason = false, error = '', onSet }: InventoryCheckCountPanelProps) {
  const tr = (key: string, fallback: string) => { const value = t(key); return value && value !== key ? value : fallback }
  // The row already carries its stocked batches (the list read them): the entries are drawn from them at the first paint, with no request. Only a row that says lots_more, or a list that did not carry
  // batches, reads them (one request, this product). A row that was changed on another device after the list was read (lots_stale) reads them too: a stock-in there adds a date this row does not carry.
  const carried = Array.isArray(product.lot_rows) && product.lots_more !== true && product.lots_stale !== true
  // Counting per date at all (switch on, a way to read the dates): everything that is only for that (reading the dates, the loading and failed lines, the Set) lives in the entries chunk.
  // The first paint without it (switch OFF, or a viewer who cannot see stock) is the one Total box below, in this chunk.
  const perBatch = byBatch && !!loadLots
  // The counted dates the Total box needs: the row's own at the first paint, null while the entries have not reported them, [] when there is no per-date counting.
  const [dates, setDates] = useState<InventoryCheckLotRow[] | null>(!perBatch ? [] : carried ? product.lot_rows! : null)
  const [more, setMore] = useState(false)
  // Only dates this popover had to read may give way to one total. Dates the row carried stay while the row is read again (a Set showed another date moved), and are drawn anew from the row that comes back.
  const [readHere] = useState(!carried)
  const stale = product.lots_stale === true
  const [row, setRow] = useState({ stale, reread: 0 })
  if (row.stale !== stale) setRow({ stale, reread: row.reread + (!stale && !readHere ? 1 : 0) })
  const bodyRef = useRef<HTMLDivElement | null>(null)
  // A retry builds a new lazy component (a rejected one stays rejected); the key makes the entries mount again.
  const [entriesTry, setEntriesTry] = useState(0)
  const rows = dates ?? []
  // Dates read here that cannot tell the whole story (more than one count carries, or units on no date) give way to the one Total box.
  const batches = byBatch && rows.length > 0 && (!readHere || carried || !(more || datesMissBranch(product.quantity, rows)))
  useEffect(() => { if (focus) bodyRef.current?.querySelector<HTMLInputElement>('input[data-popover-count]')?.focus() }, [])
  // A Set answers after this window was closed and another opened: it closes only its own.
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  // The reason stands here, under the count: asked for when it is missing, never behind the window.
  const reasonRef = useRef<HTMLInputElement | null>(null)
  useEffect(() => { if (needReason) reasonRef.current?.focus() }, [needReason])

  const stock = finiteQuantity(product.quantity) ? product.quantity : null
  const dated = lotTotals(draft?.lots)
  const total = parseCount(draft?.count ?? '')
  const delta = canViewStock && total.kind === 'valid' && typeof stock === 'number' ? total.value - stock : null
  const check = canViewStock && batches && dated.dates > 0 ? countCheck(carried ? product : { ...product, lot_rows: rows, lots_more: false, lots_stale: false }, draft) : null
  const needTotal = check?.kind === 'no_total'
  const datesDiffer = check?.kind === 'done' && check.datesDiffer
  const reasonShown = draft?.selected === true && delta !== null && (delta !== 0 || datesDiffer)
  const reasonMissing = reasonShown && needReason && !String(draft?.note ?? '').trim()
  const reasonWord = tr('inventory_check_reason', 'Reason'), countWord = tr('inventory_check_count', 'Count')
  const settable = !!onSet && canViewStock && rowSetReady(carried || !batches ? product : { ...product, lot_rows: rows, lots_more: false, lots_stale: false }, draft)

  function onEnter(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.key !== 'Enter') return
    event.preventDefault()
    const inputs = Array.from(bodyRef.current?.querySelectorAll<HTMLInputElement>('input[data-popover-count]') ?? [])
    const at = inputs.indexOf(event.currentTarget)
    // Enter in the total is done with the product; in a date it moves to the next date.
    const next = event.currentTarget.getAttribute('data-popover-total') === null ? inputs[at + 1] : undefined
    if (next) { next.focus(); next.select(); return }
    // A difference needs its reason: Enter goes there first.
    if (reasonShown && !String(draft?.note ?? '').trim() && reasonRef.current) { reasonRef.current.focus(); return }
    onClose(); onAdvance?.()
  }
  function onReasonEnter(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.key !== 'Enter') return
    event.preventDefault(); onClose(); onAdvance?.()
  }
  const input = 'h-10 w-14 lg:h-9 min-w-0 shrink-0 rounded-lg border px-2 text-right text-xs tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 read-only:opacity-60 dark:bg-gray-900'

  return <div ref={bodyRef} data-inventory-check-popover={String(product.id)} className="min-w-0 text-xs text-gray-800 dark:text-gray-100">
    <div data-popover-single className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5">
      {stockLine}
      <div className="flex min-w-0 items-center gap-x-1.5">
        <label className={`inline-flex shrink-0 items-center gap-1.5 font-medium ${needTotal ? 'text-red-700 dark:text-red-300' : ''}`}>{countWord}{needTotal ? ' *' : ''}
          <input data-popover-count data-popover-total type="text" inputMode="decimal" autoComplete="off" value={draft?.count ?? ''} readOnly={locked} placeholder={canViewStock && stock !== null ? String(stock) : ''} aria-label={`${countWord}: ${product.name}`} aria-required="true" aria-invalid={total.kind === 'invalid' || needTotal ? true : undefined}
            className={`${input} ${total.kind === 'invalid' || needTotal ? 'border-red-500' : delta !== null && delta !== 0 ? 'border-amber-500' : 'border-gray-300 dark:border-gray-600'}`}
            onChange={event => onCount(product, event.target.value)} onFocus={event => event.currentTarget.select()} onKeyDown={onEnter} /></label>
        {delta !== null && delta !== 0 ? <span data-popover-delta className="shrink-0 font-semibold tabular-nums text-amber-800 dark:text-amber-200">{signedDelta(Math.round(delta * 10000) / 10000)}</span> : null}
        <button type="button" data-popover-action="clear" disabled={locked || !draft} className={tool} aria-label={tr('inventory_check_popover_clear', 'Clear this count')} title={tr('inventory_check_popover_clear', 'Clear this count')} onClick={() => onClear(product)}><RotateCcw className="h-4 w-4" aria-hidden="true" /></button>
        {settable ? <button type="button" data-popover-action="set" disabled={locked} className="inline-flex h-11 shrink-0 items-center gap-1 rounded-lg border border-blue-600 bg-transparent px-2 text-xs font-semibold text-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50 lg:h-9 dark:text-blue-300"
          aria-label={`${tr('inventory_check_set', 'Set')}: ${product.name}`} onClick={() => { void onSet!(product).then(written => { if (written && alive.current) onClose() }) }}><Save className="h-4 w-4" aria-hidden="true" />{tr('inventory_check_set', 'Set')}</button> : null}
      </div>
    </div>
    {reasonShown ? <input ref={reasonRef} data-check-reason {...SCAN_GUARD_PROPS} type="text" maxLength={500} value={draft?.note ?? ''} readOnly={locked} placeholder={`${reasonWord} *`} aria-label={`${reasonWord}: ${product.name}`} aria-required="true" aria-invalid={reasonMissing ? true : undefined} onChange={event => onNote(product, event.target.value)} onKeyDown={onReasonEnter}
      className={`mt-1.5 h-10 w-full min-w-0 rounded-lg border bg-white px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 lg:h-9 dark:bg-gray-900 ${reasonMissing ? INVALID_INPUT_CLASS : 'border-gray-300 dark:border-gray-600'}`} /> : null}
    {canViewStock && stock !== null && stockMovedSinceTyped(product, draft, check?.kind) ? <InventoryCheckStockMoved product={product} onConfirm={onConfirmMoved} t={t} className="mt-1.5" /> : null}
    {error ? <p role="alert" data-popover-error className="ui-error-field mt-1.5"><Sentences text={error} /></p> : null}
    <div data-popover-entries className="min-w-0">
      {perBatch ? <LotEntriesBoundary key={entriesTry} onRetry={() => { InventoryCheckLotEntries = newLotEntries(); setEntriesTry(value => value + 1) }}
        failed={retry => <p data-popover-chunk-failed role="alert" className="ui-error-field flex items-center gap-1"><span className="min-w-0 flex-1 break-words"><Sentences text={tr('inventory_check_popover_chunk_failed', 'The received dates could not load. Your counts are kept.')} /></span>
          <button type="button" data-popover-action="retry-entries" className={tool} aria-label={tr('retry', 'Retry')} title={tr('retry', 'Retry')} onClick={retry}><RotateCcw className="h-4 w-4" aria-hidden="true" /></button></p>}>
        <Suspense fallback={<p data-popover-loading role="status" className="px-1 py-2 text-gray-500 dark:text-gray-400">{tr('inventory_check_popover_loading', 'Loading received dates…')}</p>}><InventoryCheckLotEntries key={row.reread} product={product} loadLots={loadLots!} carried={carried} onDates={(read, cut) => { setDates(read); setMore(cut) }}draftLots={draft?.lots} canViewCounts={canViewCounts} locked={locked} tr={tr} inputClass={input} toolClass={tool}
        sumText={dated.dates > 0 && dated.valid ? `${dated.counted} / ${total.kind === 'valid' ? total.value : '—'}` : ''} check={check} refused={refused} onClearLots={() => onClearLots(product)} onLotCount={(row, value) => onLotCount(product, row, value)} onEnter={onEnter} /></Suspense></LotEntriesBoundary> : null}
    </div>
  </div>
}
