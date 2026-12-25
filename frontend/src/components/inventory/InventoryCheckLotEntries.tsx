import Sentences from '../shared/Sentences.tsx'
import { useEffect, useState, type KeyboardEvent } from 'react'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import ChevronRight from 'lucide-react/dist/esm/icons/chevron-right.js'
import ChevronUp from 'lucide-react/dist/esm/icons/chevron-up.js'
import RotateCcw from 'lucide-react/dist/esm/icons/rotate-ccw.js'
import Save from 'lucide-react/dist/esm/icons/save.js'
import { fmtDateOnly } from '../../utils/formatters.ts'
import type { InventoryCheckLotRow, InventoryCheckLotsAnswer, InventoryCheckProduct } from '../../types/inventoryChecks.ts'
import { countCheckText, datesMissBranch, lotCountOf, rowSetPlan, type CountCheck, type LotDraft } from './inventoryCheckLots.ts'
import { UNSAVED_ROW_CLASS } from './inventoryCheckGroups.ts'

// The received dates of the count popover (ic_lot_counts), a fold under the product's total: one box per batch that holds stock and, collapsed at the end, the batches that hold 0 ("Show empty received dates (n)").
// An empty date is offered because units are sometimes found on a batch the system says is empty; it is never read from the server here (the row carries it).
//
// This chunk also owns everything that exists only when counting per date: the dates themselves (the row's own at the first paint, or one request for this product when the row does not carry them), the loading and
// failed lines and the direct Set of one date. The popover's header needs only the counted dates, which the entries report (onDates).

type Lots = { state: 'loading' } | { state: 'failed' } | { state: 'ready'; rows: InventoryCheckLotRow[]; more: boolean }

export type InventoryCheckLotEntriesProps = {
  product: InventoryCheckProduct
  /** The row carries its stocked dates in full and they are current: drawn at the first paint, nothing is read. Otherwise they are read once (one request, this product) when this mounts. */
  carried: boolean
  loadLots: (product: InventoryCheckProduct, signal: AbortSignal) => Promise<InventoryCheckLotsAnswer>
  /** The counted dates, whenever they become known or change (a Set): the popover's Total box works from them. */
  onDates: (rows: InventoryCheckLotRow[], more: boolean) => void
  draftLots: LotDraft | undefined
  canViewCounts: boolean
  locked: boolean
  tr: (key: string, fallback: string) => string
  onLotCount: (row: InventoryCheckLotRow, value: string) => void
  /** Full stock adjusters: Set one date to its typed figure now. Resolves the quantity it holds afterwards, or null when nothing changed. */
  onSet?: (product: InventoryCheckProduct, row: InventoryCheckLotRow, value: string) => Promise<number | null>
  onEnter: (event: KeyboardEvent<HTMLInputElement>) => void
  /** "typed dates / typed total", or '' when no date is typed. */
  sumText: string
  /** The count judged against its dates (countCheck), once a date is typed. */
  check: CountCheck | null
  /** The last Submit refused this product: the dates open by themselves. */
  refused: boolean
  onClearLots: () => void
  inputClass: string
  toolClass: string
}

type LotListProps = {
  product: InventoryCheckProduct
  /** The batches that hold stock at the branch. */
  rows: InventoryCheckLotRow[]
  /** The batches that hold 0 (carried on the row). Collapsed until asked for, or until something is typed on one. */
  emptyRows: InventoryCheckLotRow[]
  draftLots: LotDraft | undefined
  canViewCounts: boolean
  locked: boolean
  tr: (key: string, fallback: string) => string
  onLotCount: (row: InventoryCheckLotRow, value: string) => void
  onLotSet?: (row: InventoryCheckLotRow, value: string) => void
  onEnter: (event: KeyboardEvent<HTMLInputElement>) => void
  sumText: string
  check: CountCheck | null
  refused: boolean
  onClearLots: () => void
  inputClass: string
  toolClass: string
}

const idText = (row: InventoryCheckLotRow) => [row.lotCode ? String(row.lotCode) : '', row.batchNumber ? `#${row.batchNumber}` : ''].filter(Boolean).join(' ')

export default function InventoryCheckLotEntries({ product, carried, loadLots, onDates, draftLots, canViewCounts, locked, tr, onLotCount, onSet, onEnter, sumText, check, refused, onClearLots, inputClass, toolClass }: InventoryCheckLotEntriesProps) {
  const [lots, setLots] = useState<Lots>(carried ? { state: 'ready', rows: product.lot_rows!, more: false } : { state: 'loading' })
  const [readHere] = useState(!carried)
  // The dates this branch holds at 0, carried by the row: behind "Show empty received dates", never read here, never part of "matches stock".
  const [emptied, setEmptied] = useState<InventoryCheckLotRow[]>(() => product.empty_lot_rows ?? [])
  // One request when this opens, for a row that does not carry its dates in full. A late answer after it closed is dropped by the abort.
  useEffect(() => {
    if (carried) return undefined
    const abort = new AbortController()
    loadLots(product, abort.signal).then(answer => { if (!abort.signal.aborted) setLots({ state: 'ready', rows: answer.lots ?? [], more: answer.more === true }) },
      () => { if (!abort.signal.aborted) setLots({ state: 'failed' }) })
    return () => abort.abort()
  }, [product.id])
  useEffect(() => { if (lots.state === 'ready') onDates(lots.rows, lots.more) }, [lots])
  // A direct Set changed what one date holds. A date that holds stock is a counted date; one Set to 0 holds none, so it leaves the counted dates (no 0 against 0 line is ever written for it)
  // and waits behind the empty dates, and a date Set up from empty joins the counted ones.
  function setLotQuantity(row: InventoryCheckLotRow, quantity: number) {
    const moved: InventoryCheckLotRow = { ...row, quantity }
    const same = (candidate: InventoryCheckLotRow) => candidate.batchId === row.batchId
    setLots(previous => previous.state !== 'ready' ? previous : { ...previous, rows: quantity <= 0 ? previous.rows.filter(candidate => !same(candidate)) : previous.rows.some(same) ? previous.rows.map(candidate => same(candidate) ? moved : candidate) : [...previous.rows, moved] })
    setEmptied(previous => quantity > 0 ? previous.filter(candidate => !same(candidate)) : previous.some(same) ? previous.map(candidate => same(candidate) ? moved : candidate) : [...previous, moved])
  }
  if (lots.state === 'loading') return <p data-popover-loading role="status" className="px-1 py-2 text-gray-500 dark:text-gray-400">{tr('inventory_check_popover_loading', 'Loading received dates…')}</p>
  if (lots.state === 'failed') return <p data-popover-failed role="alert" className="ui-error-field my-1"><Sentences text={tr('inventory_check_popover_failed', 'Received dates could not be loaded. Close and open again.')} /></p>
  // No stocked date: the popover counts one total instead (its own box).
  if (lots.rows.length === 0) return null
  // Dates just read that cannot tell the whole story give way to the popover's one total (a row that carries its dates has already decided that).
  if (readHere && !carried && (lots.more || datesMissBranch(product.quantity, lots.rows))) return null
  return <LotList product={product} rows={lots.rows} emptyRows={carried ? emptied : []} draftLots={draftLots} canViewCounts={canViewCounts} locked={locked} tr={tr} inputClass={inputClass} toolClass={toolClass}
    sumText={sumText} check={check} refused={refused} onClearLots={onClearLots} onLotCount={onLotCount} onEnter={onEnter}
    onLotSet={onSet ? (row, value) => { void onSet(product, row, value).then(quantity => { if (typeof quantity === 'number') setLotQuantity(row, quantity) }) } : undefined} />
}

function LotList({ product, rows, emptyRows, draftLots, canViewCounts, locked, tr, onLotCount, onLotSet, onEnter, sumText, check, refused, onClearLots, inputClass, toolClass }: LotListProps) {
  const typedAny = Object.keys(draftLots ?? {}).length > 0
  // Shut unless a date has a figure or was refused; what the person opens or shuts afterwards stays.
  const [unfolded, setUnfolded] = useState(() => typedAny || refused)
  // Something already typed on an empty date keeps it in view.
  const [shown, setShown] = useState(() => emptyRows.some(row => draftLots?.[String(row.batchId)] !== undefined))
  const open = shown || emptyRows.some(row => draftLots?.[String(row.batchId)] !== undefined)
  const toggleText = tr('inventory_check_popover_show_empty', 'Show empty received dates ({count})').replace('{count}', String(emptyRows.length))
  const hideText = tr('inventory_check_popover_hide_empty', 'Hide empty received dates ({count})').replace('{count}', String(emptyRows.length))

  const line = (row: InventoryCheckLotRow) => {
    const text = draftLots?.[String(row.batchId)]?.count ?? ''
    const typed = lotCountOf(text)
    const plan = onLotSet ? rowSetPlan(row, text) : null
    const received = tr('inventory_check_lot_received', 'Received {date}').replace('{date}', row.receivedAt ? fmtDateOnly(row.receivedAt) : '—')
    const identity = idText(row)
    // What the latest count typed on this batch, kept in the session: it is still there after a reload.
    const recorded = canViewCounts && product.check_approval === 'waiting' ? product.check_lines?.find(entry => entry.scope === 'lot' && entry.batch_id === row.batchId) : undefined
    const setLabel = plan ? tr('inventory_check_lot_set', 'Set to {count}').replace('{count}', String(plan.after)) : ''
    const blank = check?.kind === 'left' && row.quantity > 0 && text.trim() === ''
    return <li key={row.batchId} data-popover-lot={row.batchId} data-popover-lot-empty={row.quantity > 0 ? undefined : ''} className={`flex min-w-0 items-center gap-x-1.5 rounded ${text.trim() !== '' ? UNSAVED_ROW_CLASS : ''}`}>
      <span className="min-w-0 flex-1 leading-relaxed">
        <span className="block truncate font-semibold" title={received}>{row.receivedAt ? fmtDateOnly(row.receivedAt) : '—'}{identity ? <span className="ml-1 font-normal text-gray-500 dark:text-gray-400">{identity}</span> : null}</span>
        {row.expiry || recorded ? <span className="flex min-w-0 flex-wrap gap-x-2 text-[11px] text-gray-500 dark:text-gray-400">
          {row.expiry ? <span className="truncate">{tr('expiry', 'Expiry')} {fmtDateOnly(row.expiry)}</span> : null}
          {recorded ? <span data-popover-lot-recorded className="tabular-nums">{tr('inventory_check_counted', 'Counted')} <strong>{recorded.counted}</strong></span> : null}
        </span> : null}
      </span>
      <span className="shrink-0 tabular-nums text-gray-500 dark:text-gray-400" title={tr('inventory_check_now', 'Now')}>{row.quantity}</span>
      <input data-popover-count data-popover-lot-count={row.batchId} type="text" inputMode="decimal" autoComplete="off" value={text} readOnly={locked} placeholder={String(row.quantity)} aria-label={`${received}: ${product.name}`} aria-invalid={typed.kind === 'invalid' || blank ? true : undefined}
        className={`${inputClass} ${typed.kind === 'invalid' || blank ? 'border-red-500' :typed.kind === 'valid' && typed.value !== row.quantity ? 'border-amber-500' : 'border-gray-300 dark:border-gray-600'}`}
        onChange={event => onLotCount(row, event.target.value)} onFocus={event => event.currentTarget.select()} onKeyDown={onEnter} />
      {onLotSet ? <span className="inline-flex h-11 w-11 shrink-0 items-center justify-center lg:h-9 lg:w-9">{plan ? <button type="button" data-popover-action="set-lot" disabled={locked} className={toolClass} aria-label={`${setLabel}: ${product.name}`} title={setLabel}
        onClick={() => onLotSet(row, text)}><Save className="h-4 w-4" aria-hidden="true" /></button> : null}</span> : null}
    </li>
  }

  // A product with one received date is its total; a figure already typed on it stays in view.
  if (rows.length + emptyRows.length <= 1 && !typedAny) return null
  const datesLabel = tr('inventory_check_lot_dates', 'Received dates')
  const words = countCheckText(tr, check)
  const off = check?.kind === 'missing' || check?.kind === 'too_many'
  return <div className="mt-1 min-w-0 border-t border-gray-100 pt-1 dark:border-gray-800">
  <div data-popover-dates className="flex min-w-0 items-center gap-x-1.5 tabular-nums">
    <button type="button" data-popover-action="toggle-dates" aria-expanded={unfolded} onClick={() => setUnfolded(!unfolded)}
      className={`inline-flex h-11 min-w-0 flex-1 items-center gap-1 rounded-lg border-0 bg-transparent px-1 text-left text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 lg:h-9 ${off ? 'text-red-700 dark:text-red-300' : ''}`}>
      {unfolded ? <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" /> : <ChevronRight className="h-4 w-4 shrink-0" aria-hidden="true" />}<span className="min-w-0 break-words">{datesLabel} ({rows.length})</span>
    </button>
    {sumText ? <strong data-popover-sum className="shrink-0">{sumText}</strong> : null}
    {words ? <span data-popover-left className="shrink-0 font-semibold text-red-700 dark:text-red-300">{words}</span> : null}
    {check?.kind === 'done' && check.datesDiffer ? <span data-popover-dates-differ className="shrink-0 font-semibold text-amber-800 dark:text-amber-200">{tr('inventory_check_dates_differ', 'Dates differ')}</span> : null}
    {typedAny ? <button type="button" data-popover-action="clear-lots" disabled={locked} className={toolClass} aria-label={`${tr('inventory_check_popover_clear', 'Clear this count')}: ${datesLabel}`} title={`${tr('inventory_check_popover_clear', 'Clear this count')}: ${datesLabel}`} onClick={onClearLots}><RotateCcw className="h-4 w-4" aria-hidden="true" /></button> : null}
  </div>
  {unfolded ? <ul className="min-w-0 space-y-1" aria-label={datesLabel}>
    {rows.map(line)}
    {emptyRows.length > 0 ? <li data-popover-empty-toggle className="flex min-w-0 items-center">
      <button type="button" data-popover-action="toggle-empty" aria-expanded={open} aria-label={open ? hideText : toggleText} title={open ? hideText : toggleText} onClick={() => setShown(!open)}
        className="inline-flex h-9 min-w-0 items-center gap-1 rounded-lg border-0 bg-transparent px-2 text-gray-500 hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 dark:text-gray-400 dark:hover:bg-zinc-800">
        {open ? <ChevronUp className="h-4 w-4" aria-hidden="true" /> : <ChevronDown className="h-4 w-4" aria-hidden="true" />}<span className="tabular-nums">({emptyRows.length})</span>
      </button>
    </li> : null}
    {open ? emptyRows.map(line) : null}
  </ul> : null}
  </div>
}
