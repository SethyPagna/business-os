import { useEffect, useId, useRef, type KeyboardEvent } from 'react'
import { INVALID_INPUT_CLASS, RequiredMark } from '../shared/fieldMarks.tsx'
import { isImeComposingKey } from '../../utils/imeComposition.ts'
import { SCAN_GUARD_PROPS } from '../../utils/scannerWedge.ts'
import { readStockKind, STOCK_KINDS, STOCK_NOTE_MAX, stockKindNoteGaps, type StockKind, type StockKindNoteAsks, type StockKindNoteValue } from '../../utils/stockKindNote.ts'

type Translate = (key: string, fallbackEn: string, fallbackKm?: string) => string

export type StockKindNoteProps = {
  value: StockKindNoteValue
  onChange: (next: StockKindNoteValue) => void
  asks: StockKindNoteAsks
  tr: Translate
  /** The operations offered here, when it is not all of them (LOSS_STOCK_KINDS for a merge that removes stock). */
  offers?: readonly StockKind[]
  /** How often saving was refused. From the first time on, what is missing is red and says so; each time the first gap takes the focus. */
  refusals?: number
  disabled?: boolean
  /** The line before this one: one tap fills both fields. Nothing is carried over without it. */
  above?: StockKindNoteValue | null
  /** Enter in the note. */
  onEnter?: () => void
}

const LABEL = 'text-xs font-semibold text-gray-600 dark:text-gray-300'
const LOSS = 'border-red-600 bg-red-50 text-red-700 dark:border-red-400 dark:bg-red-900/30 dark:text-red-200'
const CHOSEN: Record<StockKind, string> = { count: 'border-blue-600 bg-blue-50 text-blue-700 dark:border-blue-400 dark:bg-blue-900/30 dark:text-blue-200', broken: LOSS, lost: LOSS }

/** As many in a row as there is room for: three on a phone of 320 px, one under the other in very large text. */
export const STOCK_KIND_ROW = 'grid grid-cols-[repeat(auto-fit,minmax(min(5rem,100%),1fr))] gap-1.5'
/** The box of one operation, here and where one tap saves it (OldLossesModal). */
export const stockKindBox = (kind: StockKind, { chosen, disabled, red = false }: { chosen: boolean; disabled: boolean; red?: boolean }): string =>
  `flex min-h-11 min-w-0 items-center justify-center rounded-lg border px-2 py-1.5 text-center text-sm font-semibold focus-within:ring-2 focus-within:ring-blue-500 ${disabled ? 'opacity-60' : 'cursor-pointer'} ${chosen ? CHOSEN[kind] : red ? INVALID_INPUT_CLASS : 'border-gray-300 text-gray-800 dark:border-gray-600 dark:text-gray-100'}`

/** Operation (Count, Broken or Lost; `kind` in the code) and Note, asked in the same way wherever stock is lowered by hand. The rule is utils/stockKindNote.ts. */
export default function StockKindNote({ value, onChange, asks, tr, offers = STOCK_KINDS, refusals = 0, disabled = false, above = null, onEnter }: StockKindNoteProps) {
  const id = useId()
  const firstKind = useRef<HTMLInputElement | null>(null), noteInput = useRef<HTMLInputElement | null>(null)
  const gaps = stockKindNoteGaps(value, asks, offers)
  const red = { kind: refusals > 0 && gaps.kind, note: refusals > 0 && gaps.note }
  useEffect(() => {
    if (refusals > 0) (gaps.kind ? firstKind : gaps.note ? noteInput : null)?.current?.focus()
  }, [refusals])
  const allOffered = offers.length === STOCK_KINDS.length
  // What a tap would put here: an operation this screen does not ask for or does not offer is not taken along.
  const same: StockKindNoteValue | null = above && { kind: asks === 'kind-note' ? readStockKind(above.kind, offers) : value.kind, note: above.note }
  const fills = same && (same.note.trim() || same.kind) && (same.kind !== value.kind || same.note !== value.note)
  const onKeyDown = (event: KeyboardEvent) => {
    if (!onEnter || event.key !== 'Enter' || isImeComposingKey(event)) return
    event.preventDefault()
    onEnter()
  }

  return (
    <div className="space-y-2" data-stock-kind-note={asks}>
      {asks === 'kind-note' ? (
        <div role="radiogroup" aria-labelledby={`${id}-kind`} aria-required="true" aria-invalid={red.kind || undefined} aria-describedby={[red.kind ? `${id}-kind-gap` : '', allOffered ? `${id}-kind-hint` : ''].filter(Boolean).join(' ') || undefined}>
          <span id={`${id}-kind`} className={LABEL}>{tr('stock_kind', 'Operation', 'ប្រតិបត្តិការ')}<RequiredMark /></span>
          <div className={`mt-1 ${STOCK_KIND_ROW}`}>
            {offers.map((kind, index) => (
              <label
                key={kind}
                className={stockKindBox(kind, { chosen: value.kind === kind, disabled, red: red.kind })}
              >
                <input
                  ref={index === 0 ? firstKind : undefined}
                  type="radio"
                  className="sr-only"
                  name={`${id}-kind`}
                  value={kind}
                  checked={value.kind === kind}
                  disabled={disabled}
                  onChange={() => onChange({ ...value, kind })}
                />
                <span className="min-w-0 break-words">{tr(`stock_kind_${kind}`, kind)}</span>
              </label>
            ))}
          </div>
          {allOffered ? <p id={`${id}-kind-hint`} className="mt-1 text-xs text-gray-500 dark:text-gray-400">{tr('stock_kind_hint', 'Count: no loss. Broken: damaged, expired. Lost: missing, mistake.', 'រាប់៖ មិនខាត។ ខូច៖ ខូចខាត ផុតកំណត់។ បាត់៖ រកមិនឃើញ ច្រឡំ។')}</p> : null}
          {red.kind ? (
            <p id={`${id}-kind-gap`} role="alert" className="mt-1 text-xs text-red-700 dark:text-red-300">
              {allOffered ? tr('stock_kind_required', 'Choose Count, Broken or Lost.', 'ជ្រើសរើស រាប់ ខូច ឬ បាត់។') : tr('stock_kind_required_loss', 'Choose Broken or Lost.', 'ជ្រើសរើស ខូច ឬ បាត់។')}
            </p>
          ) : null}
        </div>
      ) : null}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-x-3">
          <label htmlFor={`${id}-note`} className={LABEL}>{tr('stock_note', 'Note', 'កំណត់ចំណាំ')}<RequiredMark /></label>
          {fills ? (
            <button type="button" disabled={disabled} onClick={() => onChange(same)} className="min-h-8 text-xs font-medium text-blue-700 disabled:opacity-60 dark:text-blue-300">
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
