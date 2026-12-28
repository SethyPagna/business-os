import { useMemo, useRef, type RefObject } from 'react'
import Search from 'lucide-react/dist/esm/icons/search.js'
import CalendarDays from 'lucide-react/dist/esm/icons/calendar-days.js'
import CalendarClock from 'lucide-react/dist/esm/icons/calendar-clock.js'
import Plus from 'lucide-react/dist/esm/icons/plus.js'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import X from 'lucide-react/dist/esm/icons/x.js'
// Not message-square: the public catalog imports that icon (chunk cycle, 30 Sep).
import MessageSquareText from 'lucide-react/dist/esm/icons/message-square-text.js'
import Tags from 'lucide-react/dist/esm/icons/tags.js'
import AppSelect, { type AppSelectOption } from '../shared/AppSelect.tsx'
import DateEntryInput from '../shared/DateEntryInput.tsx'
import ScanSearchButton from '../shared/ScanSearchButton.tsx'
import { useScannerWedge, type ScanOrigin } from '../shared/useScannerWedge.ts'
import SuggestionTextInput from '../shared/SuggestionTextInput.tsx'
import StockConditionTagRow from '../inventory/StockConditionTagRow.tsx'
import StockQty from '../inventory/StockQty.tsx'
import StockKindNote, { type StockKindNoteProps } from '../inventory/StockKindNote.tsx'
import type { SavedStockReason } from '../../utils/useSavedStockReasons.ts'
import type { LineEntryField, StockMode, StockSessionProduct } from '../../utils/stockSessionDraft.ts'
import { IconField, INSET_LABEL, InsetNumberField, INVALID_RING } from './StockSessionSharedDetails.tsx'
import { RequiredMark } from '../shared/fieldMarks.tsx'
import { isImeComposingKey } from '../../utils/imeComposition.ts'

type Translate = (key: string, fallbackEn?: string, fallbackKm?: string) => string

// StockReasonField's limit: every reason wire takes 512, and the headroom lets
// undo prepend 'Undo: ' to a maximum-length reason.
const REASON_MAX_LENGTH = 500

export type CandidateGroupRow = { key: string; name: string; options: number; stock: number }

type LineEntryProps = {
  tr: Translate
  packLookup: (key: string) => string | undefined
  mode: StockMode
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
  pickedStock: number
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
  canEditPrice: boolean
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
  // E4: Remove and Set ask Operation and Note once a product is picked; Add has its own reason, which may stay blank.
  kindNote: Pick<StockKindNoteProps, 'value' | 'onChange' | 'asks' | 'refusals' | 'above'> | null
  reason: string
  onReason: (next: string) => void
  savedReasons: SavedStockReason[]
  onManageReasons?: () => void
  onAdd: () => void
  editing: boolean
  /** Why Add cannot take this line yet (its tooltip). */
  refusal: string | null
  /** The control to ring: the receipt gate's, or any after a refused Add. */
  invalidField: LineEntryField | null
}

/** Rows E1-E4 of the Items step (spec 3.4). */
export default function StockSessionLineEntry(props: LineEntryProps) {
  const {
    tr, packLookup, mode, busy, searchInputRef, query, onQuery, groups, total = 0, onMore = null, moreBusy = false, onOpenGroup, createText, onCreate, onScan, onScanMoved, hasTypedValues, onScanKept,
    picked, pickedStock, pickedIsNew, onClearPick, quantity, onQuantity,
    unitCost, onUnitCost, canViewCosts, canEditCosts, canReceive, sellingPrice, onSellingPrice, canEditPrice,
    expiryDate, onExpiryDate, lotOptions, lotValue, lotNeeded, onLot, conditionTag, onConditionTag, tagDisabled,
    kindNote, reason, onReason, savedReasons, onManageReasons, onAdd, editing, refusal, invalidField,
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
        disabled={busy || !picked || lotOptions.every((option) => option.disabled)}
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
      disabled={busy || !picked || tagDisabled}
      id="stock-session-condition-tag"
    />
  )

  const addButton = (size: string) => (
    <button
      type="button"
      onClick={onAdd}
      disabled={busy}
      aria-disabled={refusal ? true : undefined}
      title={refusal || undefined}
      className={`btn-primary ${size} px-2 text-sm ${refusal ? 'opacity-50' : ''}`}
    >
      {editing ? tr('save', 'Save') : tr('add', 'Add')}
    </button>
  )

  return (
    <div ref={entryRef} className="space-y-1.5" data-stock-session-entry={mode}>
      {/* E1 */}
      {picked ? (
        <div className="flex min-h-10 items-center gap-2 rounded-lg border border-blue-200 bg-blue-50/60 py-1 pl-2.5 pr-1 text-sm dark:border-blue-800 dark:bg-blue-900/20">
          <span className="min-w-0 flex-1 break-words font-medium text-gray-900 dark:text-gray-100">
            {String(picked.name || `#${picked.id}`)}
            {pickedIsNew ? <span className="ml-1.5 inline-block rounded bg-emerald-100 px-1 align-middle text-[10px] font-semibold text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">{tr('stock_session_new_product', 'New')}</span> : null}
          </span>
          <span className="shrink-0 text-xs tabular-nums text-gray-500 dark:text-gray-400">{tr('stock', 'Stock')} {pickedIsNew ? pickedStock : <StockQty qty={pickedStock} product={picked} />}</span>
          <button type="button" disabled={busy} onClick={onClearPick} aria-label={tr('clear', 'Clear')} title={tr('clear', 'Clear')} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-gray-400 hover:bg-white hover:text-gray-600 disabled:opacity-50 dark:hover:bg-gray-800">
            <X className="h-4 w-4" />
          </button>
        </div>
      ) : (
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
            {showList ? (
              <div role="listbox" aria-label={tr('stock_session_search', 'Product or barcode')} className="absolute inset-x-0 top-full z-30 mt-1 max-h-[min(15rem,calc(45*var(--app-vh)))] overflow-y-auto overscroll-contain rounded-xl border border-gray-200 bg-white shadow-xl dark:border-gray-600 dark:bg-gray-800">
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
          </IconField>
          <ScanSearchButton onDetected={onScan} t={(key) => tr(key, key)} title={tr('scan_product_for_stock_in', 'Scan product for this stock-in')} />
        </div>
      )}

      {/* E2 (+ E3 for Add) */}
      {mode === 'add' ? (
        <>
          {/* Without the right to a cost there is no cost here, not even an empty box (owner, A263). */}
          <div className={`grid gap-1.5 ${canViewCosts || canEditCosts ? 'grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1.2fr)]' : 'grid-cols-2'}`}>
            <InsetNumberField required label={tr('stock_line_qty', 'Qty')} value={quantity} onChange={onQuantity} disabled={busy || !canReceive} invalid={ring('qty')} onEnter={onAdd} />
            {canViewCosts || canEditCosts ? (
              <InsetNumberField required label={tr('cost', 'Cost')} value={unitCost} onChange={onUnitCost} step="0.0001" disabled={busy || !canEditCosts || !canReceive} invalid={ring('cost')} onEnter={onAdd} />
            ) : null}
            <InsetNumberField label={tr('price', 'Price')} value={sellingPrice} onChange={onSellingPrice} step="0.01" disabled={busy || !picked || !canEditPrice} invalid={ring('price')} onEnter={onAdd} />
          </div>
          {/* Phones split the row: at 360 px the selects clipped their text. */}
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,1.2fr)_minmax(0,1.2fr)]">
            <div className="col-span-2 sm:col-span-1">{lotSelect}</div>
            <IconField icon={CalendarClock} title={tr('expiry', 'Expiry')}>
              <DateEntryInput
                className="h-10 w-full pl-8 text-xs sm:text-sm"
                t={packLookup}
                ariaLabel={tr('expiry', 'Expiry')}
                placeholder={tr('expiry', 'Expiry')}
                disabled={busy || !picked}
                when="future"
                value={expiryDate}
                onChange={onExpiryDate}
              />
            </IconField>
            {tagSelect}
          </div>
        </>
      ) : (
        <div className="grid grid-cols-[minmax(0,0.7fr)_minmax(0,1.3fr)] gap-1.5 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,0.8fr)_minmax(0,1.2fr)]">
          <div className="col-span-2 sm:col-span-1">{lotSelect}</div>
          <InsetNumberField
            required
            label={mode === 'set' ? tr('set_to', 'Set to') : tr('stock_line_qty', 'Qty')}
            value={quantity}
            onChange={onQuantity}
            disabled={busy}
            invalid={ring('qty')}
            onEnter={onAdd}
          />
          {/* A new date: its cost, as on Add, in the place of the condition, which only units that go can have. */}
          {mode === 'set' && lotValue === 'new' ? (
            <InsetNumberField required label={tr('cost', 'Cost')} value={unitCost} onChange={onUnitCost} step="0.0001" disabled={busy || !canEditCosts} invalid={ring('cost')} onEnter={onAdd} />
          ) : tagSelect}
        </div>
      )}

      {/* E4: Remove and Set: Operation and Note, then Add across the row on a phone. */}
      {mode !== 'add' ? (
        <>
          {kindNote ? <StockKindNote {...kindNote} tr={tr} disabled={busy} onEnter={onAdd} /> : null}
          <div className="flex justify-end">{addButton('min-h-11 w-full sm:w-32')}</div>
        </>
      ) : (
      // Add: the reason box (saved reasons, free text), manage, then Add. Lives
      // here, not in components/shared, so the catalog closure does not grow.
      <div
        className="flex min-w-0 items-center gap-1.5"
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
        {addButton('h-10 w-16 shrink-0')}
      </div>
      )}
    </div>
  )
}
