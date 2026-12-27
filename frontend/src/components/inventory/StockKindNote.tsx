import { useEffect, useId, useRef, type KeyboardEvent } from 'react'
import { INVALID_INPUT_CLASS, RequiredMark } from '../shared/fieldMarks.tsx'
import { isImeComposingKey } from '../../utils/imeComposition.ts'
import { SCAN_GUARD_PROPS } from '../../utils/scannerWedge.ts'
import { STOCK_NOTE_MAX, stockKindNoteGaps, type StockKind, type StockKindNoteAsks, type StockKindNoteValue } from '../../utils/stockKindNote.ts'

type Translate = (key: string, fallbackEn?: string, fallbackKm?: string) => string

export type StockKindNoteProps = {
  value: StockKindNoteValue
  onChange: (next: StockKindNoteValue) => void
  asks: StockKindNoteAsks
  tr: Translate
  /** How often saving was refused. From the first time on, what is missing is red and says so; each time the first gap takes the focus. */
  refusals?: number
  disabled?: boolean
  /** The line before this one: one tap fills both fields. Nothing is carried over without it. */
  above?: StockKindNoteValue | null
  /** Enter in the note. */
  onEnter?: () => void
}

const LABEL = 'text-xs font-semibold text-gray-600 dark:text-gray-300'
const CHOSEN: Record<StockKind, string> = {
  count: 'border-blue-600 bg-blue-50 text-blue-700 dark:border-blue-400 dark:bg-blue-900/30 dark:text-blue-200',
  loss: 'border-red-600 bg-red-50 text-red-700 dark:border-red-400 dark:bg-red-900/30 dark:text-red-200',
}

/** Operation (Count or Loss; `kind` in the code) and Note, asked in the same way wherever stock is lowered by hand. The rule is utils/stockKindNote.ts. */
export default function StockKindNote({ value, onChange, asks, tr, refusals = 0, disabled = false, above = null, onEnter }: StockKindNoteProps) {
  const id = useId()
  const firstKind = useRef<HTMLInputElement | null>(null), noteInput = useRef<HTMLInputElement | null>(null)
  const gaps = stockKindNoteGaps(value, asks)
  const red = { kind: refusals > 0 && gaps.kind, note: refusals > 0 && gaps.note }
  useEffect(() => {
    if (refusals > 0) (gaps.kind ? firstKind : gaps.note ? noteInput : null)?.current?.focus()
  }, [refusals])
  const kinds: Array<[StockKind, string]> = [['count', tr('stock_kind_count', 'Count', 'រាប់')], ['loss', tr('stock_kind_loss', 'Loss', 'ខាតបង់')]]
  const fills = above && (above.note.trim() || above.kind) && (above.kind !== value.kind || above.note !== value.note)
  const onKeyDown = (event: KeyboardEvent) => {
    if (!onEnter || event.key !== 'Enter' || isImeComposingKey(event)) return
    event.preventDefault()
    onEnter()
  }

  return (
    <div className="space-y-2" data-stock-kind-note={asks}>
      {asks === 'kind-note' ? (
        <div role="radiogroup" aria-labelledby={`${id}-kind`} aria-required="true" aria-invalid={red.kind || undefined} aria-describedby={red.kind ? `${id}-kind-gap` : undefined}>
          <span id={`${id}-kind`} className={LABEL}>{tr('stock_kind', 'Operation', 'ប្រតិបត្តិការ')}<RequiredMark /></span>
          <div className="mt-1 grid grid-cols-2 gap-1.5">
            {kinds.map(([kind, label], index) => (
              <label
                key={kind}
                className={`flex min-h-11 min-w-0 items-center justify-center rounded-lg border px-2 py-1.5 text-center text-sm font-semibold focus-within:ring-2 focus-within:ring-blue-500 ${disabled ? 'opacity-60' : 'cursor-pointer'} ${value.kind === kind ? CHOSEN[kind] : red.kind ? INVALID_INPUT_CLASS : 'border-gray-300 text-gray-800 dark:border-gray-600 dark:text-gray-100'}`}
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
                <span className="min-w-0 break-words">{label}</span>
              </label>
            ))}
          </div>
          {red.kind ? <p id={`${id}-kind-gap`} role="alert" className="mt-1 text-xs text-red-700 dark:text-red-300">{tr('stock_kind_required', 'Choose Count or Loss.', 'ជ្រើសរើស រាប់ ឬ ខាតបង់។')}</p> : null}
        </div>
      ) : null}
      <div>
        <div className="flex flex-wrap items-center justify-between gap-x-3">
          <label htmlFor={`${id}-note`} className={LABEL}>{tr('stock_note', 'Note', 'កំណត់ចំណាំ')}<RequiredMark /></label>
          {fills ? (
            <button type="button" disabled={disabled} onClick={() => onChange({ kind: above.kind, note: above.note })} className="min-h-8 text-xs font-medium text-blue-700 disabled:opacity-60 dark:text-blue-300">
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
