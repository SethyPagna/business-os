import type { ComponentType, ReactNode } from 'react'
import Award from 'lucide-react/dist/esm/icons/award.js'
import Factory from 'lucide-react/dist/esm/icons/factory.js'
import Store from 'lucide-react/dist/esm/icons/store.js'
import CalendarDays from 'lucide-react/dist/esm/icons/calendar-days.js'
import AppSelect from '../shared/AppSelect.tsx'
import DateEntryInput from '../shared/DateEntryInput.tsx'
import SuggestionTextInput from '../shared/SuggestionTextInput.tsx'
import { RequiredMark } from '../shared/fieldMarks.tsx'
import { useSupplierSuggestions, type SupplierChoice } from '../shared/SupplierPickerField.tsx'
import { branchChoiceSettled } from '../../utils/branchScope.ts'
import { isImeComposingKey } from '../../utils/imeComposition.ts'

type Translate = (key: string, fallbackEn?: string, fallbackKm?: string) => string
type IconType = ComponentType<{ className?: string; 'aria-hidden'?: boolean | 'true' }>

export const INVALID_RING = 'ring-2 ring-red-400 dark:ring-red-500'
/** The small name inside a box, at its top edge; the box keeps room for it with pt-3. */
export const INSET_LABEL = 'pointer-events-none absolute top-0 z-10 truncate text-[9px] font-medium leading-[1.6] text-gray-500 dark:text-gray-400'

/** A control whose name is its 16px leading icon (labels live inside the control, S9). */
export function IconField({ icon: Icon, title, children, className = '' }: { icon: IconType; title: string; children: ReactNode; className?: string }) {
  return (
    <div className={`relative min-w-0 ${className}`.trim()} title={title}>
      <Icon className="pointer-events-none absolute left-2.5 top-1/2 z-10 h-4 w-4 -translate-y-1/2 text-gray-400" aria-hidden="true" />
      {children}
    </div>
  )
}

/**
 * A number box with its name inset at the top-left, so the name stays readable
 * once the box holds a value (a placeholder would vanish).
 */
export function InsetNumberField({ label, required = false, value, onChange, disabled = false, invalid = false, step = '1', min = '0', onEnter, onBlur, id, placeholder, title }: {
  label: string
  /** Marked with the red asterisk. */
  required?: boolean
  value: string
  onChange: (next: string) => void
  disabled?: boolean
  invalid?: boolean
  step?: string
  min?: string
  onEnter?: () => void
  onBlur?: () => void
  id?: string
  placeholder?: string
  title?: string
}) {
  return (
    <label className="relative block min-w-0" title={title || label}>
      <span className={`left-2 max-w-[calc(100%-0.75rem)] ${INSET_LABEL}`}>{label}<RequiredMark show={required} /></span>
      <input
        aria-required={required || undefined}
        id={id}
        type="number"
        inputMode={step === '1' ? 'numeric' : 'decimal'}
        min={min}
        step={step}
        aria-label={label}
        placeholder={placeholder}
        disabled={disabled}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
        onKeyDown={onEnter ? (event) => { if (event.key === 'Enter' && !isImeComposingKey(event)) { event.preventDefault(); onEnter() } } : undefined}
        className={`input h-10 w-full min-w-0 px-2 pb-0.5 pt-3 text-right text-sm tabular-nums disabled:cursor-not-allowed disabled:opacity-60 ${invalid ? INVALID_RING : ''}`}
      />
    </label>
  )
}

/**
 * Supplier as one box: the Factory icon and the placeholder name it. The names
 * read and the exact-name resolver are SupplierPickerField's own hook; the
 * box lives here so components/shared (the catalog's app-shared) stays as it was.
 */
export function CompactSupplierField({ id = 'stock-session-supplier', value, onChange, tr, required, disabled, invalid }: {
  id?: string
  value: SupplierChoice
  onChange: (next: SupplierChoice) => void
  tr: Translate
  /** Marked with the red asterisk, after the name in the empty box. */
  required?: boolean
  disabled?: boolean
  invalid?: boolean
}) {
  const { options, loading, ensureLoaded, handleChange } = useSupplierSuggestions(value, onChange)
  const label = tr('supplier', 'Supplier')
  const shown = value.supplierName.trim()
  return (
    <IconField icon={Factory} title={shown ? `${label}: ${shown}` : label}>
      <SuggestionTextInput
        id={id}
        value={value.supplierName}
        options={options}
        limit={8}
        disabled={disabled}
        loading={loading}
        loadingLabel={tr('loading', 'Loading...')}
        onRequestOptions={ensureLoaded}
        ariaLabel={label}
        placeholder={label}
        inputClassName={`input h-10 w-full min-w-0 pl-8 text-sm ${invalid ? INVALID_RING : ''}`}
        onChange={handleChange}
      />
      {required && !value.supplierName ? (
        // As large as the input's own text: text-sm, and on a phone the 16 px that styles/main.css forces on every input over it.
        <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-8 flex items-center text-sm max-md:[&&&]:!text-[length:max(16px,1em)]"><span className="invisible">{label}</span><RequiredMark /></span>
      ) : null}
    </IconField>
  )
}

type SharedDetailsProps = {
  tr: Translate
  packLookup: (key: string) => string | undefined
  brand: string
  onBrand: (next: string) => void
  brandOptions: readonly string[]
  onRequestBrands?: () => void
  supplier: SupplierChoice
  onSupplier: (next: SupplierChoice) => void
  supplierInvalid?: boolean
  supplierRequired?: boolean
  /** Off in Remove and Set for a person who cannot see which supplier a received date came from: it could narrow nothing. */
  showSupplier?: boolean
  branchId: string
  onBranch: (next: string) => void
  branchOptions: Array<{ value: string; label: string }>
  branchInvalid?: boolean
  submissionLocked?: boolean
  submissionMessage?: string
  receivedDate: string
  onReceivedDate: (iso: string) => void
  disabled?: boolean
}

/**
 * "Applies to every line" (S5, S9, S11): the same two rows in every mode --
 * Brand | Supplier, Branch | Received date -- so the float never changes shape.
 */
export default function StockSessionSharedDetails({
  tr, packLookup, brand, onBrand, brandOptions, onRequestBrands, supplier, onSupplier, supplierInvalid = false, supplierRequired = false, showSupplier = true,
  branchId, onBranch, branchOptions, branchInvalid = false, submissionLocked = false, submissionMessage, receivedDate, onReceivedDate, disabled = false,
}: SharedDetailsProps) {
  const brandLabel = tr('brand', 'Brand')
  const branchLabel = tr('branch', 'Branch')
  const dateLabel = tr('received_date', 'Received date')
  const shownBranches = branchId && !branchOptions.some(option => String(option.value) === branchId)
    ? [{ value: branchId, label: `${branchLabel} #${branchId}`, disabled: true }, ...branchOptions] : branchOptions
  // One branch to receive into and it is already chosen: show where the stock
  // goes as a plain label instead of a picker with a single entry. A stale
  // draft (a branch no longer offered) keeps the real picker and its alert so
  // the person can choose again.
  const soleBranch = !branchInvalid && branchChoiceSettled(branchOptions.map((option) => option.value), branchId) ? branchOptions[0] : null
  return (
    <fieldset className="min-w-0 rounded-xl border border-gray-200 px-2 pb-2 dark:border-gray-700" data-stock-session-shared>
      <legend className="px-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">{tr('applies_to_every_line', 'Applies to every line')}</legend>
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
        <IconField icon={Award} title={brand.trim() ? `${brandLabel}: ${brand.trim()}` : brandLabel}>
          <SuggestionTextInput
            id="stock-session-brand"
            value={brand}
            options={brandOptions}
            limit={50}
            disabled={disabled}
            onRequestOptions={onRequestBrands}
            ariaLabel={brandLabel}
            placeholder={brandLabel}
            inputClassName="input h-10 w-full min-w-0 pl-8 text-sm"
            onChange={(next) => onBrand(next)}
          />
        </IconField>
        {showSupplier ? <CompactSupplierField value={supplier} onChange={onSupplier} tr={tr} required={supplierRequired} disabled={disabled} invalid={supplierInvalid} /> : null}
        {soleBranch ? (
          <IconField icon={Store} title={`${branchLabel}: ${soleBranch.label}`}>
            <div role="group" aria-label={`${branchLabel}: ${soleBranch.label}`} data-stock-session-sole-branch className="input flex h-10 w-full min-w-0 cursor-default items-center pl-8 pr-2 text-sm">
              {/* A name scrolls, never ellipses (noEllipsisOnNames); the class carries the Khmer line-height floor. */}
              <span className="detail-scroll-text">{soleBranch.label}</span>
            </div>
          </IconField>
        ) : (
          <IconField icon={Store} title={branchLabel}>
            <AppSelect
              value={branchId}
              onChange={onBranch}
              ariaLabel={branchLabel}
              disabled={disabled}
              className="w-full"
              buttonClassName={`h-10 w-full pl-8 pr-2 text-sm ${branchInvalid ? INVALID_RING : ''}`}
              optionClassName="text-sm"
              options={shownBranches}
            />
          </IconField>
        )}
        <IconField icon={CalendarDays} title={dateLabel}>
          <DateEntryInput
            className="h-10 w-full pl-8 text-sm"
            t={packLookup}
            ariaLabel={dateLabel}
            placeholder={dateLabel}
            disabled={disabled}
            when="past"
            value={receivedDate}
            onChange={onReceivedDate}
          />
        </IconField>
      </div>
      {branchInvalid ? <p role="alert" className="ui-error-field mt-1">{tr('receiving_branch_inactive', 'This branch is inactive. Choose an active branch for new stock. Previously submitted lines keep their original branch.')}</p> : null}
      {submissionLocked ? <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{submissionMessage || tr('receiving_submission_locked', 'Previously submitted lines keep their original details. Retry them unchanged, or check Stock Changes before removing them.')}</p> : null}
    </fieldset>
  )
}
