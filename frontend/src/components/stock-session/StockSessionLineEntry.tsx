import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import Search from 'lucide-react/dist/esm/icons/search.js'
import CalendarDays from 'lucide-react/dist/esm/icons/calendar-days.js'
import CalendarClock from 'lucide-react/dist/esm/icons/calendar-clock.js'
import Plus from 'lucide-react/dist/esm/icons/plus.js'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
// Not message-square: the public catalog imports that icon (chunk cycle, 30 Sep).
import MessageSquareText from 'lucide-react/dist/esm/icons/message-square-text.js'
import Tags from 'lucide-react/dist/esm/icons/tags.js'
import AppSelect, { type AppSelectOption } from '../shared/AppSelect.tsx'
import Modal from '../shared/Modal.tsx'
import DateEntryInput from '../shared/DateEntryInput.tsx'
import ScanSearchButton from '../shared/ScanSearchButton.tsx'
import { useScannerWedge, type ScanOrigin } from '../shared/useScannerWedge.ts'
import SuggestionTextInput from '../shared/SuggestionTextInput.tsx'
import StockConditionTagRow from '../inventory/StockConditionTagRow.tsx'
import StockQty from '../inventory/StockQty.tsx'
import StockKindNote, { type StockKindNoteProps } from '../inventory/StockKindNote.tsx'
import type { SavedStockReason } from '../../utils/useSavedStockReasons.ts'
import type { LineEntryField, StockMode, StockSessionProduct } from '../../utils/stockSessionDraft.ts'
import { CompactSupplierField, IconField, INSET_LABEL, InsetNumberField, INVALID_RING } from './StockSessionSharedDetails.tsx'
import { RequiredMark } from '../shared/fieldMarks.tsx'
import type { SupplierChoice } from '../shared/SupplierPickerField.tsx'
import { isImeComposingKey } from '../../utils/imeComposition.ts'
import { hasFinePointer } from '../../utils/pointerFocus.ts'
import { stockConditionLabel } from '../../utils/stockCondition.ts'

type Translate = (key: string, fallbackEn?: string, fallbackKm?: string) => string

// StockReasonField's limit: every reason wire takes 512, and the headroom lets
// undo prepend 'Undo: ' to a maximum-length reason.
const REASON_MAX_LENGTH = 500
const QTY_ID = 'stock-session-qty'

export type CandidateGroupRow = { key: string; name: string; options: number; stock: number }

type LineEntryProps = {
  tr: Translate
  packLookup: (key: string) => string | undefined
  mode: StockMode
  /** Add by a person who may not edit costs: asked like a higher Set (date, Qty, Note). */
  quantityOnly?: boolean
  /** Such a person, and the product has no received date at this branch. */
  noDate?: boolean
  /** Such a person's new product: added alone, and the row says who adds units. */
  unitsLater?: boolean
  busy: boolean
  // E1
  searchInputRef: RefObject<HTMLInputElement | null>
  query: string
  onQuery: (text: string) => void
  groups: CandidateGroupRow[]
  /** Every match the search found (families), shown under the list. */
  total?: number
  /** Loads the next page of matches; null when every match is listed. */
  onMore?: (() => void) | null
  moreBusy?: boolean
  onOpenGroup: (key: string) => void
  /** Add + products.add: the typed text a "+ Create" row would create, else null. */
  createText: string | null
  onCreate: () => void
  onScan: (value: string) => void
  /** A scanner-gun burst landed in Qty / Cost / Price / Expiry, was put back and moved to the search. */
  onScanMoved?: () => void
  /** The picked item holds typed values (lineEntryHasTypedValues): a scan must not clear it. */
  hasTypedValues: boolean
  /** A scan arrived while the picked item holds typed values: it was kept and the code was not used. */
  onScanKept?: () => void
  picked: StockSessionProduct | null
  /** The window stands alone, without a session page under it: its X closes all, and its button goes on to the next step. */
  closesAll?: { typed: boolean; close: () => void } | null
  pickedStock: number
  /** A Set being typed on one received date: what that date and the branch hold now and would hold, by the calculation of the last step. */
  setFigures?: { date: [number, number]; branch: [number, number] } | null
  /** The branch the stock stands in; empty where there is only one. */
  pickedBranch?: string
  /** Puts the whole session aside, this window with it. */
  onMinimize?: () => void
  /** Add | Remove | Set, while the session holds no line: a product opened by itself is not always an Add. */
  modes?: ReactNode
  /** The day a new delivery came in: the session's own, so it holds for every line. */
  receivedDate?: string
  onReceivedDate?: (value: string) => void
  /** Another window stands over this one: Escape is not this one's. */
  covered?: boolean
  pickedIsNew: boolean
  onClearPick: () => void
  // E2 / E3
  quantity: string
  onQuantity: (next: string) => void
  unitCost: string
  onUnitCost: (next: string) => void
  canViewCosts: boolean
  canEditCosts: boolean
  canReceive: boolean
  sellingPrice: string
  onSellingPrice: (next: string) => void
  wholesalePrice: string
  onWholesalePrice: (next: string) => void
  canEditPrice: boolean
  freeUnits: string
  /** Free units are receipt data: null for a person who may not receive with costs. */
  onFreeUnits: ((next: string) => void) | null
  expiryDate: string
  onExpiryDate: (iso: string) => void
  lotOptions: AppSelectOption[]
  lotValue: string
  /** Units come in, so they need their received date. */
  lotNeeded: boolean
  onLot: (value: string) => void
  conditionTag: string
  onConditionTag: (next: string) => void
  tagDisabled: boolean
  /** Set only: the damaged (or other held) pieces at the branch, one figure per condition; null when there are none. */
  held?: {
    rows: Array<{ tag: string; quantity: number; text: string; away: '' | 'dispose' | 'restore'; lowered: boolean }>
    onText: (tag: string, text: string) => void
    onAway: (tag: string, away: 'dispose' | 'restore') => void
  } | null
  // E4: Remove and Set ask Reason and Note once a product is picked; Add has its own reason, which may stay blank.
  kindNote: Pick<StockKindNoteProps, 'value' | 'onChange' | 'asks' | 'refusals' | 'above'> | null
  reason: string
  onReason: (next: string) => void
  savedReasons: SavedStockReason[]
  onManageReasons?: () => void
  /** The delivery's supplier, while this line needs one: asked here too as long as the page has none. */
  supplier: { value: SupplierChoice; onChange: (next: SupplierChoice) => void; invalid: boolean } | null
  onAdd: () => void
  editing: boolean
  /** Why Add cannot take this line yet (its tooltip). */
  refusal: string | null
  /** The control to ring: the receipt gate's, or any after a refused Add. */
  invalidField: LineEntryField | null
}

/**
 * The search of the Items step, and the window of the product it found (owner, 30 Dec 2026): everything about this
 * line is asked there, so the page keeps the search and the list.
 */
export default function StockSessionLineEntry(props: LineEntryProps) {
  const {
    tr, packLookup, mode, quantityOnly = false, noDate = false, unitsLater = false, busy, searchInputRef, query, onQuery, groups, total = 0, onMore = null, moreBusy = false, onOpenGroup, createText, onCreate, onScan, onScanMoved, hasTypedValues, onScanKept,
    picked, closesAll = null, pickedStock, setFigures = null, pickedBranch = '', covered = false, onMinimize, modes = null, receivedDate = '', onReceivedDate, pickedIsNew, onClearPick, quantity, onQuantity,
    unitCost, onUnitCost, canViewCosts, canEditCosts, canReceive, sellingPrice, onSellingPrice, wholesalePrice, onWholesalePrice, canEditPrice, freeUnits, onFreeUnits,
    expiryDate, onExpiryDate, lotOptions, lotValue, lotNeeded, onLot, conditionTag, onConditionTag, tagDisabled, held = null,
    kindNote, reason, onReason, savedReasons, onManageReasons, supplier, onAdd, editing, refusal, invalidField,
  } = props
  const ring = (field: LineEntryField): boolean => invalidField === field
  // The scanner gun. Qty, Cost and Price add the line on Enter, so a burst into one
  // of them (the usual place to be after picking a product) used to add a line whose
  // quantity was the barcode. The hook now puts the field back and sends the code to
  // the search. That search box is not rendered while a product is picked, so the
  // entry row anchors the hook then, and a scan reopens the search as the chip's X does.
  const entryRef = useRef<HTMLDivElement | null>(null)
  const wedgeSearchRef = useMemo<RefObject<HTMLElement | null>>(
    () => ({ get current() { return searchInputRef.current ?? entryRef.current } }),
    [searchInputRef],
  )
  // A scan clears a picked item, and with it every quantity, cost, price and date typed on it. When something was
  // typed, the item stays: the person finishes it (Add) or drops it (the X) first, and scans again. The flag is read
  // through a ref because the hook calls the handler it held before it put a burst back into its field; the render
  // that followed the put-back has refreshed the ref, so a burst typed into Qty does not make a clean item look typed.
  const typedRef = useRef(hasTypedValues)
  typedRef.current = hasTypedValues
  useScannerWedge({
    enabled: !busy,
    searchRef: wedgeSearchRef,
    onScan: (code: string, origin: ScanOrigin) => {
      if (picked && typedRef.current) { onScanKept?.(); return }
      if (picked) onClearPick()
      onScan(code)
      if (origin === 'field') onScanMoved?.()
    },
  })
  const reasonLabel = tr('reason', 'Reason')
  const reasonOptions = useMemo(() => savedReasons.map((entry) => ({ value: entry.label, key: entry.id, selected: entry.label === reason })), [savedReasons, reason])
  const lotLabel = tr('received_date', 'Received date')
  const showList = !picked && (groups.length > 0 || createText != null)
  const lotSelect = (
    <IconField icon={CalendarDays} title={lotLabel}>
      <span className={`left-8 ${INSET_LABEL}`}>{lotLabel}<RequiredMark show={lotNeeded} /></span>
      <AppSelect
        value={lotValue}
        options={lotOptions}
        onChange={onLot}
        ariaLabel={lotLabel}
        disabled={busy || lotOptions.every((option) => option.disabled)}
        className="w-full"
        buttonClassName={`h-10 w-full pb-0.5 pl-8 pr-1.5 pt-3 text-xs sm:text-sm ${ring('lot') ? INVALID_RING : ''}`}
        optionClassName="text-sm"
      />
    </IconField>
  )
  const tagSelect = (
    <StockConditionTagRow
      variant="select"
      mode={mode === 'add' ? 'add' : 'remove'}
      value={conditionTag}
      onChange={onConditionTag}
      tr={tr}
      disabled={busy || tagDisabled}
      id="stock-session-condition-tag"
    />
  )

  // A session that opens with a product stands first: of two windows drawn at once the page would hold the keyboard.
  const [standing, setStanding] = useState(false)
  useEffect(() => { setStanding(true) }, [])

  // The product's window opens on the quantity where typing brings up no keyboard over it.
  const pickedKey = picked ? String(picked.id || picked.name || '') : ''
  useEffect(() => {
    if (!standing || !pickedKey || !hasFinePointer()) return
    const box = document.getElementById(QTY_ID) as HTMLInputElement | null
    box?.focus()
    box?.select()
  }, [pickedKey, standing])

  const [supplierAskedFor, setSupplierAskedFor] = useState('')
  const asksSupplier = supplier !== null && (!supplier.value.supplierName.trim() || supplierAskedFor === pickedKey)
  useEffect(() => { if (asksSupplier) setSupplierAskedFor(pickedKey) }, [asksSupplier, pickedKey])

  const newDate = lotValue === 'new' ? onReceivedDate : undefined
  const heldRows = mode === 'set' && held ? held.rows : []

  // More stays as it was left, for every product of the session.
  const [more, setMore] = useState(false)
  const freeLabel = tr('stock_free_units', 'Free units')
  const costShown = canViewCosts || canEditCosts
  const moreFilled = [conditionTag ? stockConditionLabel(conditionTag) : '', Number(freeUnits) > 0 ? `${freeLabel}: ${freeUnits}` : '', reason.trim()].filter(Boolean).join(' · ')

  const addButton = (
    <button
      type="button"
      onClick={onAdd}
      disabled={busy}
      aria-disabled={refusal ? true : undefined}
      title={refusal || undefined}
      className={`btn-primary min-h-11 w-full px-3 text-sm sm:w-40 ${refusal ? 'opacity-50' : ''}`}
    >
      {closesAll ? tr('next', 'Next') : editing ? tr('save', 'Save') : tr('add', 'Add')}
    </button>
  )

  return (
    <div data-stock-session-entry={mode}>
      {picked ? <div aria-hidden="true" className="h-10" /> : (
        <>
          <div className="flex gap-1.5">
            <IconField icon={Search} title={tr('stock_session_search', 'Product or barcode')} className="flex-1">
              <input
                ref={searchInputRef}
                className={`input h-10 w-full min-w-0 pl-8 text-sm ${ring('product') ? INVALID_RING : ''}`}
                placeholder={tr('stock_session_search', 'Product or barcode')}
                aria-label={tr('stock_session_search', 'Product or barcode')}
                value={query}
                disabled={busy}
                onChange={(event) => onQuery(event.target.value)}
                autoComplete="off"
              />
            </IconField>
            <ScanSearchButton onDetected={onScan} t={(key) => tr(key, key)} title={tr('scan_product_for_stock_in', 'Scan product for this stock-in')} />
          </div>
        {showList ? (
          <div role="listbox" aria-label={tr('stock_session_search', 'Product or barcode')} className="mt-1 max-h-[min(24rem,calc(50*var(--app-vh)))] overflow-y-auto overscroll-contain rounded-xl border border-gray-200 bg-white dark:border-gray-600 dark:bg-gray-800">
            {groups.map((group) => (
              <button key={group.key} type="button" role="option" aria-selected={false} onClick={() => onOpenGroup(group.key)} className="flex min-h-10 w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-blue-50 dark:hover:bg-blue-900/20">
                <span className="min-w-0 break-words text-gray-800 dark:text-gray-200">{group.name}</span>
                <span className="shrink-0 text-[11px] tabular-nums text-gray-400">{group.options > 1 ? `${group.options} · ` : ''}{group.stock}</span>
              </button>
            ))}
            {groups.length > 0 ? (
              <div className="flex min-h-9 items-center justify-between gap-2 border-t border-gray-100 px-3 py-1 text-[11px] tabular-nums text-gray-500 dark:border-gray-700 dark:text-gray-400" data-stock-session-search-total={total}>
                <span>{tr('search_results_shown', '{shown} of {total}').replace('{shown}', String(groups.length)).replace('{total}', String(Math.max(total, groups.length)))}</span>
                {onMore ? (
                  <button
                    type="button"
                    onClick={onMore}
                    disabled={moreBusy}
                    aria-label={tr('show_more', 'Show more')}
                    title={tr('show_more', 'Show more')}
                    data-stock-session-search-more=""
                    className="flex h-8 w-8 items-center justify-center rounded-md text-blue-600 hover:bg-blue-50 disabled:opacity-50 dark:text-blue-300 dark:hover:bg-blue-900/20"
                  >
                    <ChevronDown className="h-4 w-4" />
                  </button>
                ) : null}
              </div>
            ) : null}
            {createText != null ? (
              <button type="button" role="option" aria-selected={false} onClick={onCreate} className="flex min-h-10 w-full items-center gap-2 border-t border-gray-100 px-3 py-2 text-left text-sm font-medium text-emerald-700 hover:bg-emerald-50 dark:border-gray-700 dark:text-emerald-300 dark:hover:bg-emerald-900/20">
                <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-words">{tr('create_named_product', 'Create "{name}"').replace('{name}', createText)}</span>
              </button>
            ) : null}
          </div>
        ) : null}
        </>
      )}

      {picked && standing ? (
        <Modal
          title={<>
            {String(picked.name || `#${picked.id}`)}
            {pickedIsNew ? <span className="ml-1.5 inline-block rounded bg-emerald-100 px-1 align-middle text-[10px] font-semibold text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">{tr('stock_session_new_product', 'New')}</span> : null}
          </>}
          onClose={closesAll ? closesAll.close : onClearPick}
          closeDisabled={busy || covered}
          onMinimize={onMinimize}
          layer="nested"
          size="sm"
          keyboard
          unsavedChanges={{ dirty: closesAll ? closesAll.typed : hasTypedValues }}
        >
          <div ref={entryRef} role="region" tabIndex={0} aria-label={String(picked.name || `#${picked.id}`)} className="space-y-2 outline-none" data-stock-session-line={mode}>
            {modes ? <div className="flex">{modes}</div> : null}
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs text-gray-500 dark:text-gray-400">
              <span className="dense-id break-all">{picked.barcode || ''}</span>
              {setFigures ? (
                // One date holding all the branch has gives two equal pairs: one is said.
                <span className="tabular-nums font-semibold text-gray-900 dark:text-white" data-set-figures="">
                  {setFigures.date[0] === setFigures.branch[0] ? null : `${tr('stock_set_this_date', 'This date')} ${setFigures.date[0]} → ${setFigures.date[1]} · `}{pickedBranch || tr('stock', 'Stock')} {setFigures.branch[0]} → {setFigures.branch[1]}
                </span>
              ) : <span className="tabular-nums">{pickedBranch ? `${pickedBranch} · ` : ''}{tr('stock', 'Stock')} {pickedIsNew ? pickedStock : <StockQty qty={pickedStock} product={picked} />}</span>}
            </div>
            {supplier && asksSupplier ? <CompactSupplierField id="stock-session-line-supplier" value={supplier.value} onChange={supplier.onChange} tr={tr} required disabled={busy} invalid={supplier.invalid} /> : null}

            {noDate ? <p className="text-sm text-amber-700 dark:text-amber-300">{tr('stock_add_no_date', 'No received date here, so a person who can edit costs must enter it.')}</p> : null}

            {unitsLater ? <p className="text-sm text-amber-700 dark:text-amber-300">{tr('stock_units_by_cost_editor', 'Units are added by someone who can edit costs.')}</p> : mode === 'add' && !quantityOnly ? (
              <>
                {/* Without the right to a cost there is no cost here, not even an empty box (owner, A263). */}
                <div className={`grid gap-2 ${costShown ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-3'}`}>
                  <InsetNumberField id={QTY_ID} required label={tr('stock_line_qty', 'Qty')} value={quantity} onChange={onQuantity} disabled={busy || !canReceive} invalid={ring('qty')} onEnter={onAdd} />
                  {costShown ? (
                    <InsetNumberField required label={tr('cost', 'Cost')} value={unitCost} onChange={onUnitCost} step="0.0001" disabled={busy || !canEditCosts || !canReceive} invalid={ring('cost')} onEnter={onAdd} />
                  ) : null}
                  <InsetNumberField label={tr('price', 'Price')} value={sellingPrice} onChange={onSellingPrice} step="0.01" disabled={busy || !canEditPrice} invalid={ring('price')} onEnter={onAdd} />
                  <InsetNumberField label={tr('wholesale_short', 'Wholesale')} value={wholesalePrice} onChange={onWholesalePrice} step="0.01" disabled={busy || !canEditPrice} onEnter={onAdd} />
                </div>
                <div className="grid grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] gap-2">
                  {lotSelect}
                  <IconField icon={CalendarClock} title={tr('expiry', 'Expiry')}>
                    <DateEntryInput
                      className="h-10 w-full pl-8 text-xs sm:text-sm"
                      t={packLookup}
                      ariaLabel={tr('expiry', 'Expiry')}
                      placeholder={tr('expiry', 'Expiry')}
                      disabled={busy}
                      when="future"
                      value={expiryDate}
                      onChange={onExpiryDate}
                    />
                  </IconField>
                </div>
                <button
                  type="button"
                  aria-expanded={more}
                  onClick={() => setMore((open) => !open)}
                  className="flex min-h-10 w-full items-center gap-2 rounded-lg bg-gray-50 px-2.5 py-1.5 text-left text-sm font-medium text-gray-700 hover:bg-gray-100 dark:bg-gray-700/50 dark:text-gray-200 dark:hover:bg-gray-700"
                >
                  <ChevronDown className={`h-4 w-4 shrink-0 text-gray-400 transition-transform ${more ? 'rotate-180' : ''}`} aria-hidden="true" />
                  <span className="shrink-0">{tr('more', 'More')}</span>
                  {!more && moreFilled ? <span className="min-w-0 flex-1 break-words text-right text-xs font-normal text-gray-500 dark:text-gray-400">{moreFilled}</span> : null}
                </button>
                {more ? (
                  <>
                    <div className={`grid gap-2 ${newDate || onFreeUnits ? 'grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]' : ''}`}>
                      {newDate ? (
                        <IconField icon={CalendarDays} title={tr('received_date', 'Received date')}>
                          <DateEntryInput
                            className="h-10 w-full pl-8 text-xs sm:text-sm"
                            t={packLookup}
                            ariaLabel={tr('received_date', 'Received date')}
                            placeholder={tr('received_date', 'Received date')}
                            disabled={busy}
                            when="past"
                            value={receivedDate}
                            onChange={newDate}
                          />
                        </IconField>
                      ) : null}
                      <div className={newDate && onFreeUnits ? 'order-last col-span-2' : ''}>{tagSelect}</div>
                      {onFreeUnits ? <InsetNumberField label={freeLabel} value={freeUnits} onChange={onFreeUnits} disabled={busy} onEnter={onAdd} /> : null}
                    </div>
                    <div
                      className="flex min-w-0 items-center gap-2"
                      onKeyDown={(event) => {
                        // Only the box's own Enter adds; a picked suggestion has already handled it.
                        if (event.key !== 'Enter' || event.defaultPrevented || isImeComposingKey(event) || (event.target as HTMLElement).tagName !== 'INPUT') return
                        event.preventDefault()
                        onAdd()
                      }}
                    >
                      <div className="relative min-w-0 flex-1" title={reason.trim() ? `${reasonLabel}: ${reason.trim()}` : reasonLabel}>
                        <MessageSquareText className="pointer-events-none absolute left-2.5 top-1/2 z-10 h-4 w-4 -translate-y-1/2 text-gray-400" aria-hidden="true" />
                        <SuggestionTextInput
                          id="stock-session-reason"
                          value={reason}
                          options={reasonOptions}
                          limit={50}
                          ariaLabel={reasonLabel}
                          placeholder={reasonLabel}
                          inputClassName="input h-10 w-full min-w-0 pl-8 text-sm"
                          onChange={(next) => onReason(next.slice(0, REASON_MAX_LENGTH))}
                          guardScans
                        />
                      </div>
                      {onManageReasons ? (
                        <button
                          type="button"
                          onClick={onManageReasons}
                          aria-label={tr('manage_reasons', 'Manage reasons')}
                          title={tr('manage_reasons', 'Manage reasons')}
                          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-gray-200 text-gray-500 hover:bg-gray-50 hover:text-gray-700 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
                        >
                          <Tags className="h-4 w-4" />
                        </button>
                      ) : null}
                    </div>
                  </>
                ) : null}
              </>
            ) : (
              <>
                <div className={heldRows.length ? 'grid grid-cols-2 gap-2 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,0.8fr)_minmax(0,1.2fr)]' : 'grid grid-cols-[minmax(0,0.7fr)_minmax(0,1.3fr)] gap-2 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,0.8fr)_minmax(0,1.2fr)]'}>
                  <div className="col-span-2 sm:col-span-1">{lotSelect}</div>
                  <InsetNumberField
                    id={QTY_ID}
                    required
                    label={heldRows.length ? tr('stock_held_set_good', 'Good, set to') : mode === 'set' ? tr('set_to', 'Set to') : tr('stock_line_qty', 'Qty')}
                    value={quantity}
                    onChange={onQuantity}
                    disabled={busy}
                    invalid={ring('qty')}
                    onEnter={onAdd}
                  />
                  {/* A new date: its cost, as on Add, in the place of the condition, which only units that go can have. */}
                  {heldRows.length ? heldRows.map((row) => (
                    <InsetNumberField key={row.tag} label={stockConditionLabel(row.tag)} value={row.text} onChange={(text) => held?.onText(row.tag, text)} disabled={busy} invalid={ring('held')} onEnter={onAdd} />
                  )) : mode === 'set' && lotValue === 'new' ? (
                    <InsetNumberField required label={tr('cost', 'Cost')} value={unitCost} onChange={onUnitCost} step="0.0001" disabled={busy || !canEditCosts} invalid={ring('cost')} onEnter={onAdd} />
                  ) : tagSelect}
                </div>
                {/* Fewer than are held: say what happened to them. */}
                {heldRows.filter((row) => row.lowered).map((row) => (
                  <div key={row.tag} role="group" aria-label={stockConditionLabel(row.tag)} className="flex flex-wrap items-center gap-1.5">
                    <span className="mr-auto text-xs font-medium tabular-nums text-gray-600 dark:text-gray-300">{stockConditionLabel(row.tag)} −{row.quantity - Number(row.text)}</span>
                    {([['dispose', tr('stock_held_thrown', 'Thrown away'), 'border-red-500 bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-200'], ['restore', tr('back_to_stock', 'Back to stock'), 'border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-200']] as const).map(([away, label, chosen]) => (
                      <button key={away} type="button" disabled={busy} aria-pressed={row.away === away} onClick={() => held?.onAway(row.tag, away)}
                        className={`h-10 rounded-lg border px-3 text-xs font-medium ${row.away === away ? chosen : 'border-gray-200 text-gray-600 dark:border-gray-600 dark:text-gray-300'} ${ring('held') && !row.away ? INVALID_RING : ''}`}>
                        {label}
                      </button>
                    ))}
                  </div>
                ))}
                {/* Another condition can still be given to units a lower figure takes, while the held figures are as they were. */}
                {heldRows.length && !tagDisabled && heldRows.every((row) => row.text.trim() === String(row.quantity)) ? tagSelect : null}
                {kindNote ? <StockKindNote {...kindNote} tr={tr} disabled={busy} onEnter={onAdd} /> : null}
              </>
            )}
            <div className="flex justify-end pt-1">{addButton}</div>
          </div>
        </Modal>
      ) : null}
    </div>
  )
}
