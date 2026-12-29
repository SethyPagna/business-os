import { useEffect, useId, useRef, type KeyboardEvent } from 'react'
import AppSelect from '../shared/AppSelect'
import { INVALID_INPUT_CLASS, RequiredMark } from '../shared/fieldMarks.tsx'
import { isImeComposingKey } from '../../utils/imeComposition.ts'
import { SCAN_GUARD_PROPS } from '../../utils/scannerWedge.ts'
import { STOCK_NOTE_MAX, stockKindNoteGaps, stockReasonWords, type StockKindNoteAsks, type StockKindNoteValue } from '../../utils/stockKindNote.ts'
import { useSavedStockReasonCatalog } from '../../utils/useSavedStockReasons.ts'

type Translate = (key: string, fallbackEn: string, fallbackKm?: string) => string

export type StockKindNoteProps = {
  value: StockKindNoteValue
  onChange: (next: StockKindNoteValue) => void
  asks: StockKindNoteAsks
  tr: Translate
  /** A merge that removes stock is never a count: reasons marked as no loss are not offered. */
  lossOnly?: boolean
  /** How often saving was refused. From the first time on, what is missing is red and says so; each time the first gap takes the focus. */
  refusals?: number
  disabled?: boolean
  /** The line before this one: one tap fills both fields. Nothing is carried over without it. */
  above?: StockKindNoteValue | null
  /** Enter in the note. */
  onEnter?: () => void
}

const LABEL = 'text-xs font-semibold text-gray-600 sm:block dark:text-gray-300'

/** Reason (one of the saved ones) and Note, asked in the same way wherever stock is lowered by hand. The rule is utils/stockKindNote.ts. */
export default function StockKindNote({ value, onChange, asks, tr, lossOnly = false, refusals = 0, disabled = false, above = null, onEnter }: StockKindNoteProps) {
  const id = useId()
  const reasonBox = useRef<HTMLDivElement | null>(null), noteInput = useRef<HTMLInputElement | null>(null)
  const { reasons, state, reload } = useSavedStockReasonCatalog('adjust', asks === 'reason-note')
  const offered = lossOnly ? reasons.filter((entry) => entry.countsAs !== 'none') : reasons
  const gaps = stockKindNoteGaps(value, asks)
  // Renamed or deleted by somebody else since it was chosen: the server refuses it, so it has to be chosen again.
  if (asks === 'reason-note' && state === 'ready' && !offered.some((entry) => entry.label === value.reason)) gaps.reason = true
  const red = { reason: refusals > 0 && gaps.reason, note: refusals > 0 && gaps.note }
  useEffect(() => {
    if (refusals <= 0) return
    // Refused although both are given: this list and the server's are not the same.
    if (value.reason && !gaps.note) reload()
    if (gaps.reason) reasonBox.current?.querySelector('button')?.focus()
    else if (gaps.note) noteInput.current?.focus()
  }, [refusals])
  // What a tap would put here: a reason this screen does not ask for is not taken along.
  const same: StockKindNoteValue | null = above && { reason: asks === 'reason-note' ? above.reason : value.reason, note: above.note }
  const fills = same && (same.note.trim() || same.reason) && (same.reason !== value.reason || same.note !== value.note)
  const onKeyDown = (event: KeyboardEvent) => {
    if (!onEnter || event.key !== 'Enter' || isImeComposingKey(event)) return
    event.preventDefault()
    onEnter()
  }
  const reasonName = tr('reason', 'Reason', 'មូលហេតុ')
  // The server always answers with the first reasons, so an empty list is one that did not come through.
  const failed = state === 'failed' || (state === 'ready' && !reasons.length)
  const placeholder = state === 'loading' ? tr('loading', 'Loading...') : tr('stock_reason_choose', 'Choose a reason', 'ជ្រើសរើសមូលហេតុ')

  return (
    // From 640 px on both stand in one row where the place is wide enough for it.
    <div className="grid grid-cols-1 items-start gap-x-3 gap-y-2 sm:grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))]" data-stock-kind-note={asks}>
      {asks === 'reason-note' ? (
        <div ref={reasonBox} data-stock-gap={red.reason || undefined}>
          <label htmlFor={`${id}-reason`} className={LABEL}>{reasonName}<RequiredMark /></label>
          <AppSelect
            id={`${id}-reason`}
            ariaLabel={reasonName}
            className="mt-1 w-full sm:flex"
            buttonClassName={`min-h-11 w-full !rounded-lg ${red.reason ? INVALID_INPUT_CLASS : value.reason ? '' : '!font-normal !text-gray-500 dark:!text-gray-400'}`}
            value={value.reason}
            options={[{ value: '', label: placeholder, disabled: true }, ...offered.map((entry) => ({ value: entry.label, label: stockReasonWords(entry.label, tr) }))]}
            onChange={(reason) => onChange({ ...value, reason })}
            disabled={disabled || state === 'loading' || failed}
          />
          {failed ? (
            <div role="alert" className="ui-error-field mt-1 flex items-center justify-between gap-2">
              <span>{tr('stock_reasons_load_failed', 'Reasons not loaded')}</span>
              <button type="button" className="min-h-8 shrink-0 font-semibold underline" onClick={reload}>{tr('try_again', 'Try again')}</button>
            </div>
          ) : red.reason ? <p role="alert" className="mt-1 text-xs text-red-700 dark:text-red-300">{tr('stock_reason_required', 'Choose a reason.', 'ជ្រើសរើសមូលហេតុ។')}</p> : null}
        </div>
      ) : null}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-x-3">
          <label htmlFor={`${id}-note`} className={LABEL}>{tr('stock_note', 'Note', 'កំណត់ចំណាំ')}<RequiredMark /></label>
          {fills ? (
            <button type="button" disabled={disabled} onClick={() => onChange(same)} className="min-h-8 text-xs font-medium text-blue-700 disabled:opacity-60 sm:-my-2 dark:text-blue-300">
              {tr('stock_same_as_above', 'Same as above', 'ដូចខាងលើ')}
            </button>
          ) : null}
        </div>
        <input
          ref={noteInput}
          id={`${id}-note`}
          type="text"
          className={`input mt-1 min-h-11 w-full min-w-0 text-sm ${red.note ? INVALID_INPUT_CLASS : ''}`}
          value={value.note}
          maxLength={STOCK_NOTE_MAX}
          placeholder={tr('stock_note_placeholder', 'What happened?', 'មានរឿងអ្វីកើតឡើង?')}
          autoComplete="off"
          disabled={disabled}
          aria-required="true"
          aria-invalid={red.note || undefined}
          data-stock-gap={red.note || undefined}
          aria-describedby={red.note ? `${id}-note-gap` : undefined}
          {...SCAN_GUARD_PROPS}
          onChange={(event) => onChange({ ...value, note: event.target.value })}
          onKeyDown={onKeyDown}
        />
        {red.note ? <p id={`${id}-note-gap`} role="alert" className="mt-1 text-xs text-red-700 dark:text-red-300">{tr('stock_note_required', 'Write a note.', 'សរសេរកំណត់ចំណាំ។')}</p> : null}
      </div>
    </div>
  )
}
