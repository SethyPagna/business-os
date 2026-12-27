import { keepRowInSight } from './rowBesideWindow.ts'
import Sentences from '../shared/Sentences.tsx'
import { Component, Suspense, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import Save from 'lucide-react/dist/esm/icons/save.js'
import RotateCcw from 'lucide-react/dist/esm/icons/rotate-ccw.js'
import type { InventoryCheckLotRow, InventoryCheckLotsAnswer, InventoryCheckProduct, InventoryCheckTranslator } from '../../types/inventoryChecks.ts'
import { countCheck, datesMissBranch, lotTotals, type LotDraft } from './inventoryCheckLots.ts'
import { rowSetReady } from './inventoryCheckRowSet.ts'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { loadLotEntries } from './inventoryCheckLotChunk.ts'
// The per-received-date entries are code only a viewer with ic_lot_counts on needs: they load as their own chunk, started when the list draws (preloadLotEntries), so they are there before any tap.
// lazyRetry: a failed or slow chunk is retried quietly and recovered by the project's own rules (never a reload while counts are unsubmitted: the page registers them as dirty work). Anything it still throws
// is caught by LotEntriesBoundary below, so a chunk that will not load can never take the page down or lose the counts typed (they live in the page's drafts, not in this popover).
const newLotEntries = () => lazyRetry(loadLotEntries, 'inventory-check-lot-entries')
let InventoryCheckLotEntries = newLotEntries()
// A warm-up only: its failure is swallowed (the popover's own load retries and reports).
export const preloadLotEntries = (): void => { loadLotEntries().catch(() => {}) }
class LotEntriesBoundary extends Component<{ failed: (retry: () => void) => ReactNode; onRetry: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() { return this.state.failed ? this.props.failed(() => { this.props.onRetry(); this.setState({ failed: false }) }) : this.props.children }
}
import { finiteQuantity, parseCount, signedDelta } from './InventoryCheckCountEditor.tsx'

// The count popover of one row (the owner, 14 Nov: "clicking check shows the entries, and you enter there. Make it compact"). It opens from the row's status icon and renders its
// real content from the first paint: the product, Reset, and the entries (owner, 24 Dec: the typed number sits beside the figure before it, so no matches / does-not-match buttons).
//
// The product's one total is on top. With ic_lot_counts on, its received dates sit folded under it: they are read ONCE when the popover opens (one request, one product, never the page) and figures typed on them
// must add up to the total. A product that holds no batch here, or whose dates cannot tell the whole story (or any viewer / switch state that has none), has the total only. Counts are sellable units only.
// Nothing here shows or reads cost. Typing only changes the page's draft; nothing is written until Submit (or the direct Set of a Full stock adjuster, which confirms its own before and after).

export type InventoryCheckCountPopoverProps = {
  product: InventoryCheckProduct
  draft: { count: string; lots?: LotDraft; selected: boolean; seen?: number | null } | undefined
  /** Count per received date: the batches are read when this opens. False: one total (the switch is off, or the viewer cannot see stock). */
  byBatch: boolean
  loadLots?: (product: InventoryCheckProduct, signal: AbortSignal) => Promise<InventoryCheckLotsAnswer>
  canViewStock: boolean
  /** The viewer may read counts: each batch then shows what the latest count typed on it (it survives a reload). */
  canViewCounts?: boolean
  locked: boolean
  t: InventoryCheckTranslator
  statusIcon: ReactNode
  statusText: string
  /** The status in words (what the icon means), printed in the header: a tooltip never shows on touch. */
  statusWord?: string
  onClose: () => void
  /** Where keyboard focus goes when the popover closes by any path (the row's status icon), unless the person has deliberately moved into another field. */
  returnFocus?: () => void
  /** Enter in the last entry: the popover closes and the list moves on to the next row. */
  onAdvance?: () => void
  onCount: (product: InventoryCheckProduct, value: string) => void
  onLotCount: (product: InventoryCheckProduct, row: InventoryCheckLotRow, value: string) => void
  onClear: (product: InventoryCheckProduct) => void
  onClearLots: (product: InventoryCheckProduct) => void
  /** The last Submit refused this product. */
  refused?: boolean
  /** Full stock adjusters: Set the product to this complete count now. Resolves true once stock was written. */
  onSet?: (product: InventoryCheckProduct) => Promise<boolean>
}

// Under the row: the close button above the window and the gaps around it.
const CLOSE_ROOM = 64
const tool = 'inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full border-0 bg-transparent text-gray-600 hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50 lg:h-9 lg:w-9 dark:text-gray-300 dark:hover:bg-zinc-800'

export default function InventoryCheckCountPopover({ product, draft, byBatch, loadLots, canViewStock, canViewCounts = false, locked, t, statusIcon, statusText, statusWord, onClose, returnFocus, onAdvance, onCount, onLotCount, onClear, onClearLots, refused = false, onSet }: InventoryCheckCountPopoverProps) {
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
  // Every way out (X, Enter in the last entry, a tap outside, Escape) unmounts this popover, and the unmount returns focus to the status icon: the focused entry has just left the page, so focus would
  // otherwise fall to the body. When it is on any field that is still on the page the person went there on purpose (a tap into another input), and it stays.
  const giveFocusBack = useRef(returnFocus)
  giveFocusBack.current = returnFocus
  // A tap outside closes on mousedown and the browser then blurs the page on that same press, after this runs: so it is checked again on the next frame.
  useEffect(() => () => {
    const back = giveFocusBack.current
    const check = () => {
      const active = document.activeElement
      if (!active || active === document.body || active === document.documentElement || !document.body.contains(active)) back?.()
    }
    check()
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(check)
  }, [])
  const rows = dates ?? []
  // Dates read here that cannot tell the whole story (more than one count carries, or units on no date) give way to the one Total box.
  const batches = byBatch && rows.length > 0 && (!readHere || carried || !(more || datesMissBranch(product.quantity, rows)))
  // Focus the total, and keep the product's own row in sight above this window: again when the phone keyboard takes its part of the screen.
  useEffect(() => {
    bodyRef.current?.querySelector<HTMLInputElement>('input[data-popover-count]')?.focus()
    let release = () => {}
    const show = () => {
      const height = bodyRef.current?.parentElement?.parentElement?.offsetHeight ?? 0
      const screen = window.visualViewport
      release()
      release = keepRowInSight(String(product.id), (screen ? screen.offsetTop + screen.height : window.innerHeight) - height - CLOSE_ROOM)
    }
    show()
    const screen = window.visualViewport
    screen?.addEventListener('resize', show)
    return () => { screen?.removeEventListener('resize', show); release() }
  }, [product.id])

  const stock = finiteQuantity(product.quantity) ? product.quantity : null
  const dated = lotTotals(draft?.lots)
  const total = parseCount(draft?.count ?? '')
  const delta = canViewStock && total.kind === 'valid' && typeof stock === 'number' ? total.value - stock : null
  const check = canViewStock && batches && dated.dates > 0 ? countCheck(carried ? product : { ...product, lot_rows: rows, lots_more: false, lots_stale: false }, draft) : null
  const needTotal = check?.kind === 'no_total'
  const settable = !!onSet && canViewStock && rowSetReady(carried || !batches ? product : { ...product, lot_rows: rows, lots_more: false, lots_stale: false }, draft)

  function onEnter(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.key !== 'Enter') return
    event.preventDefault()
    const inputs = Array.from(bodyRef.current?.querySelectorAll<HTMLInputElement>('input[data-popover-count]') ?? [])
    const at = inputs.indexOf(event.currentTarget)
    // Enter in the total is done with the product; in a date it moves to the next date.
    const next = event.currentTarget.getAttribute('data-popover-total') === null ? inputs[at + 1] : undefined
    if (next) { next.focus(); next.select() } else { onClose(); onAdvance?.() }
  }
  const input = 'h-10 w-14 lg:h-9 min-w-0 shrink-0 rounded-lg border px-2 text-right text-xs tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 read-only:opacity-60 dark:bg-gray-900'

  const now = canViewStock && stock !== null ? stock : null

  // The entries come first in the document so the keyboard walks them, then Close (above the corner, drawn by the menu); the header is drawn above them by `order-first`.
  return <div data-inventory-check-popover={String(product.id)} role="dialog" aria-label={tr('inventory_check_open_count', 'Check and count: {name}').replace('{name}', product.name)} className="flex w-[min(21rem,calc(100vw-1rem))] max-w-full flex-col p-2 text-xs text-gray-800 dark:text-gray-100">
    <div ref={bodyRef} data-popover-entries className="min-w-0">
      <div data-popover-single className="flex min-w-0 items-center gap-x-1.5 px-0.5">
        <span className={`min-w-0 flex-1 font-semibold ${needTotal ? 'text-red-700 dark:text-red-300' : ''}`}>{tr('inventory_check_popover_total', 'Total')} *
          <button type="button" data-popover-action="clear" disabled={locked || !draft} className={`${tool} align-middle`} aria-label={tr('inventory_check_popover_clear', 'Clear this count')} title={tr('inventory_check_popover_clear', 'Clear this count')} onClick={() => onClear(product)}><RotateCcw className="h-4 w-4" aria-hidden="true" /></button></span>
        {delta !== null && delta !== 0 ? <span data-popover-delta className="shrink-0 font-semibold tabular-nums text-amber-800 dark:text-amber-200">{signedDelta(Math.round(delta * 10000) / 10000)}</span> : null}
        <input data-popover-count data-popover-total type="text" inputMode="decimal" autoComplete="off" value={draft?.count ?? ''} readOnly={locked} placeholder={canViewStock && stock !== null ? String(stock) : ''} aria-label={`${tr('inventory_check_count', 'Count')}: ${product.name}`} aria-required="true" aria-invalid={total.kind === 'invalid' || needTotal ? true : undefined}
          className={`${input} ${total.kind === 'invalid' || needTotal ? 'border-red-500' : delta !== null && delta !== 0 ? 'border-amber-500' : 'border-gray-300 dark:border-gray-600'}`}
          onChange={event => onCount(product, event.target.value)} onFocus={event => event.currentTarget.select()} onKeyDown={onEnter} />
        {settable ? <button type="button" data-popover-action="set" disabled={locked} className="inline-flex h-11 shrink-0 items-center gap-1 rounded-lg border border-blue-600 bg-transparent px-2 text-xs font-semibold text-blue-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50 lg:h-9 dark:text-blue-300"
          aria-label={`${tr('inventory_check_set', 'Set')}: ${product.name}`} onClick={() => { void onSet!(product).then(written => { if (written) onClose() }) }}><Save className="h-4 w-4" aria-hidden="true" />{tr('inventory_check_set', 'Set')}</button> : null}
      </div>
      {perBatch ? <LotEntriesBoundary key={entriesTry} onRetry={() => { InventoryCheckLotEntries = newLotEntries(); setEntriesTry(value => value + 1) }}
        failed={retry => <p data-popover-chunk-failed role="alert" className="ui-error-field flex items-center gap-1"><span className="min-w-0 flex-1 break-words"><Sentences text={tr('inventory_check_popover_chunk_failed', 'The received dates could not load. Your counts are kept.')} /></span>
          <button type="button" data-popover-action="retry-entries" className={tool} aria-label={tr('retry', 'Retry')} title={tr('retry', 'Retry')} onClick={retry}><RotateCcw className="h-4 w-4" aria-hidden="true" /></button></p>}>
        <Suspense fallback={<p data-popover-loading role="status" className="px-1 py-2 text-gray-500 dark:text-gray-400">{tr('inventory_check_popover_loading', 'Loading received dates…')}</p>}><InventoryCheckLotEntries key={row.reread} product={product} loadLots={loadLots!} carried={carried} onDates={(read, cut) => { setDates(read); setMore(cut) }}draftLots={draft?.lots} canViewCounts={canViewCounts} locked={locked} tr={tr} inputClass={input} toolClass={tool}
        sumText={dated.dates > 0 && dated.valid ? `${dated.counted} / ${total.kind === 'valid' ? total.value : '—'}` : ''} check={check} refused={refused} onClearLots={() => onClearLots(product)} onLotCount={(row, value) => onLotCount(product, row, value)} onEnter={onEnter} /></Suspense></LotEntriesBoundary> : null}
    </div>

    <div data-popover-header className="order-first min-w-0">
      <div className="flex min-w-0 items-start gap-1">
        {statusIcon ? <span data-popover-status title={statusText} aria-label={statusText} role="img" className="inline-flex h-5 w-5 shrink-0 items-center justify-center">{statusIcon}</span> : null}
        <span className="min-w-0 flex-1 break-words text-xs font-semibold leading-5">{product.name}</span>
        {now !== null ? <span data-popover-now className="shrink-0 leading-5 tabular-nums"><span className="text-gray-500 dark:text-gray-400">{tr('inventory_check_now', 'Now')}</span> <strong>{now}</strong></span> : null}
      </div>
      {statusWord ? <span data-popover-status-word className="block min-w-0 break-words text-[11px] leading-relaxed text-gray-500 dark:text-gray-400">{statusWord}</span> : null}
    </div>
  </div>
}
