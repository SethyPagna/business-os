// The cancellation answers for ONE sale -- reason, note and the optional lost
// fee -- shared by the single-sale dialog and every row of the bulk review, so
// the two can never ask different questions.
import { useEffect, useId, useRef } from 'react'
import { rielCashAmountValid } from '../../utils/saleStatusResolution.ts'
import { INVALID_INPUT_CLASS, RequiredMark } from '../shared/fieldMarks.tsx'

export type CancelReason = 'mistake' | 'buyer_refused' | 'other'

export type CancelFieldsValue = {
  cancel_reason: '' | CancelReason
  cancel_note: string
  cancel_fee_usd: string
  cancel_fee_khr: string
  cancel_fee_note: string
}

export const EMPTY_CANCEL_FIELDS: CancelFieldsValue = {
  cancel_reason: '', cancel_note: '', cancel_fee_usd: '', cancel_fee_khr: '', cancel_fee_note: '',
}

type Translate = (key: string, fallback: string) => string

const REASONS: Array<[CancelReason, string, string]> = [
  ['mistake', 'cancel_reason_mistake', 'Mistake'],
  ['buyer_refused', 'cancel_reason_buyer_refused', "Buyer didn't buy"],
  ['other', 'cancel_reason_other', 'Other'],
]

/** A lost fee is paid out of the drawer: its riel is whole 100៛ notes (owner, 27 Oct 2026; riel_cash_not_hundreds). */
export function cancelFeeRielInvalid(value: Pick<CancelFieldsValue, 'cancel_fee_khr'>): boolean {
  return !rielCashAmountValid(value.cancel_fee_khr)
}

/** "Other" without a word of what happened. Confirm stays pressable then, so a press can show where. */
export function cancelNoteMissing(value: CancelFieldsValue): boolean {
  return value.cancel_reason === 'other' && !value.cancel_note.trim()
}

/** A sale cannot be cancelled without a reason, and "Other" must say what happened. */
export function cancelFieldsComplete(value: CancelFieldsValue): boolean {
  return cancelFieldsPressable(value) && !cancelNoteMissing(value)
}

export function cancelFieldsPressable(value: CancelFieldsValue): boolean {
  return !!value.cancel_reason && !cancelFeeRielInvalid(value)
}

export function cancelFieldsDirty(value: CancelFieldsValue): boolean {
  return Boolean(value.cancel_reason)
    || value.cancel_note.trim().length > 0
    || value.cancel_fee_usd.trim().length > 0
    || value.cancel_fee_khr.trim().length > 0
    || value.cancel_fee_note.trim().length > 0
}

export default function CancelSaleFields({ value, onChange, disabled = false, withFee, tried = false, tr }: {
  value: CancelFieldsValue
  onChange: (patch: Partial<CancelFieldsValue>) => void
  disabled?: boolean
  /** A press on Confirm was refused: show what is missing. */
  tried?: boolean
  /** A lost fee belongs to ONE sale, so the single dialog and each bulk row ask for it. */
  withFee: boolean
  tr: Translate
}) {
  const noteRequired = value.cancel_reason === 'other'
  const noteLabel = noteRequired ? tr('cancel_note_required', 'What happened?') : tr('cancel_note_placeholder', 'Details')
  const noteId = useId()
  const note = useRef<HTMLTextAreaElement>(null)
  const noteWrong = tried && cancelNoteMissing(value)
  useEffect(() => { if (tried && cancelNoteMissing(value)) note.current?.focus() }, [tried]) // eslint-disable-line react-hooks/exhaustive-deps
  const feeLabel = tr('cancel_lost_fee', 'Money lost on this sale')
  return (
    <div className="space-y-2">
      <div aria-hidden="true" className="text-xs font-medium leading-relaxed text-gray-600 dark:text-gray-300">{tr('cancel_reason_label', 'Why is it cancelled?')}<RequiredMark /></div>
      <div role="radiogroup" aria-required="true" aria-label={tr('cancel_reason_label', 'Why is it cancelled?')} className="grid grid-cols-3 gap-1">
        {REASONS.map(([reason, key, fallback]) => (
          <button
            key={reason}
            type="button"
            role="radio"
            aria-checked={value.cancel_reason === reason}
            disabled={disabled}
            className={`min-h-10 rounded-lg border px-2 py-1 text-xs font-medium leading-relaxed disabled:opacity-60 ${value.cancel_reason === reason ? 'border-red-600 bg-red-600 text-white' : 'border-gray-300 text-gray-600 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700'}`}
            onClick={() => onChange({ cancel_reason: reason })}
          >
            {tr(key, fallback)}
          </button>
        ))}
      </div>
      {noteRequired ? <label htmlFor={noteId} className="block text-xs font-medium leading-relaxed text-gray-600 dark:text-gray-300">{noteLabel}<RequiredMark /></label> : null}
      <textarea
        ref={note}
        id={noteId}
        className={`input min-h-[56px] w-full resize-none text-sm ${noteWrong ? INVALID_INPUT_CLASS : ''}`}
        disabled={disabled}
        value={value.cancel_note}
        onChange={(event) => onChange({ cancel_note: event.target.value })}
        placeholder={noteRequired ? undefined : noteLabel}
        aria-label={noteLabel}
        aria-required={noteRequired}
        aria-invalid={noteWrong || undefined}
      />
      {withFee ? (
        <div role="group" aria-label={feeLabel} className="space-y-2 rounded-xl border border-amber-200 bg-amber-50/60 p-2 dark:border-amber-700/50 dark:bg-amber-900/20">
          <div className="text-xs font-medium leading-relaxed text-amber-800 dark:text-amber-200">{feeLabel}</div>
          <div className="grid grid-cols-2 gap-2">
            <input className="input w-full text-sm" disabled={disabled} type="number" min="0" step="any" inputMode="decimal" placeholder="USD" aria-label="USD" value={value.cancel_fee_usd} onChange={(event) => onChange({ cancel_fee_usd: event.target.value })} />
            <input className="input w-full text-sm" disabled={disabled} type="number" min="0" step="100" inputMode="numeric" placeholder="KHR" aria-label="KHR" aria-invalid={cancelFeeRielInvalid(value) || undefined} value={value.cancel_fee_khr} onChange={(event) => onChange({ cancel_fee_khr: event.target.value })} />
          </div>
          {cancelFeeRielInvalid(value) ? <p className="ui-error-field text-right" role="alert" data-riel-cash-error>{tr('riel_cash_not_hundreds', 'Cash riel must be whole 100៛ notes.')}</p> : null}
          <input
            className="input w-full text-sm"
            disabled={disabled}
            value={value.cancel_fee_note}
            onChange={(event) => onChange({ cancel_fee_note: event.target.value })}
            placeholder={tr('cancel_fee_note_placeholder', 'What this fee was (e.g. delivery to buyer)')}
            aria-label={tr('cancel_fee_note_placeholder', 'What this fee was (e.g. delivery to buyer)')}
          />
        </div>
      ) : null}
    </div>
  )
}
