import Sentences from '../shared/Sentences.tsx'
import { useState } from 'react'
import Modal from '../shared/Modal'
import { useFormDirty } from '../../utils/formDirty.ts'
import {
  CONTACT_OPTION_LIMIT,
  createContactOption,
  parseStoredContactOptions,
  serializeContactOptions,
} from './contactOptionUtils'
import type { ContactOption } from './contactOptionUtils'
import { ALL_PHONE_FIELDS_SENT, untouchedPhoneFields, type UntouchedPhoneFields } from './contactPhoneFields'
import { CUSTOMER_MEMBERSHIP_PLACEHOLDER } from './customerMembershipNumber'
import { useContactDuplicateFlag } from './useContactDuplicateFlag'
import DuplicateFlagBanner from './DuplicateFlagBanner'
import { createSeparateContactDecision, resolveContactDuplicateSyncError, type ContactDuplicateCheck, type ContactDuplicateDecision, type ContactDuplicateMatch } from './contactDuplicates'
import ConfirmDialog, { type ConfirmReviewItem } from '../shared/ConfirmDialog.tsx'
import SavingBlockedNote from '../shared/SavingBlockedNote.tsx'
import { formatPhoneInputElement, handlePhoneInputBeforeInput, handlePhoneInputKeyDown } from '../../utils/phoneInput.ts'

type TranslateFn = (key: string) => string | undefined

interface CustomerRecord {
  id?: string | number
  name?: string | null
  membership_number?: string | null
  phone?: string | null
  email?: string | null
  address?: string | null
  notes?: string | null
  gender?: string | null
  created_at?: string | null
  [key: string]: unknown
}

interface CustomerFormState extends CustomerRecord {
  name: string
  membership_number: string
  phone: string
  email: string
  notes: string
  gender: string
}

interface CustomerFormModalProps {
  customer?: CustomerRecord | null
  onSave: (payload: CustomerFormState & { address: string | null; duplicateDecision?: ContactDuplicateDecision }, untouched: UntouchedPhoneFields) => unknown | Promise<unknown>
  onUseExisting: (match: ContactDuplicateMatch) => void | Promise<void>
  onClose: () => void
  savingBlockedText?: string
  t?: TranslateFn
}

interface OptionEditorProps {
  option: ContactOption
  index: number
  total: number
  onChange: (option: ContactOption) => void
  onRemove: () => void
  t?: TranslateFn
}

function tr(t: TranslateFn | undefined, key: string, fallback: string): string {
  const value = typeof t === 'function' ? t(key) : null
  return value && value !== key ? value : fallback
}

function parseContactOptions(raw: unknown): ContactOption[] {
  return parseStoredContactOptions(raw, { legacyField: 'address' })
}

function OptionEditor({ option, index, total, onChange, onRemove, t }: OptionEditorProps) {
  const setField = (key: keyof ContactOption, value: string) => onChange({ ...option, [key]: value })
  const fieldId = (suffix: string) => `customer-option-${index}-${suffix}`

  return (
    <div className="rounded-xl border border-gray-200 bg-gray-50 p-3 space-y-2 dark:border-zinc-600 dark:bg-zinc-800/60">
      <div className="flex items-center gap-2">
        <span className="w-5 flex-shrink-0 text-xs font-bold text-gray-400">#{index + 1}</span>
        <input
          id={fieldId('label')}
          name={fieldId('label')}
          autoComplete="off"
          className="input flex-1 text-xs py-1"
          placeholder={tr(t, 'contact_option_label', 'Option label')}
          value={option.label}
          onChange={(event) => setField('label', event.target.value)}
        />
        {total > 1 ? (
          <button type="button" onClick={onRemove} className="rounded px-1.5 py-1 text-xs text-red-500 hover:text-red-700">
            {tr(t, 'remove', 'Remove')}
          </button>
        ) : null}
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div>
          <label htmlFor={fieldId('name')} className="mb-0.5 block text-xs text-gray-400">{tr(t, 'name', 'Name')}</label>
          <input id={fieldId('name')} name={fieldId('name')} autoComplete="name" className="input text-xs py-1" placeholder={tr(t, 'contact_option_name', 'Contact name')} value={option.name} onChange={(event) => setField('name', event.target.value)} />
        </div>
        <div>
          <label htmlFor={fieldId('phone')} className="mb-0.5 block text-xs text-gray-400">{tr(t, 'phone', 'Phone')}</label>
          <input id={fieldId('phone')} name={fieldId('phone')} autoComplete="tel" inputMode="tel" className="input text-xs py-1" placeholder={tr(t, 'phone_number', 'Phone number')} value={option.phone} onChange={(event) => setField('phone', formatPhoneInputElement(event.currentTarget))} onKeyDown={(event) => handlePhoneInputKeyDown(event, (phone) => setField('phone', phone))} onBeforeInput={(event) => handlePhoneInputBeforeInput(event, (phone) => setField('phone', phone))} />
        </div>
      </div>
      <div>
        <label htmlFor={fieldId('email')} className="mb-0.5 block text-xs text-gray-400">{tr(t, 'email', 'Email')}</label>
        <input id={fieldId('email')} name={fieldId('email')} autoComplete="email" className="input text-xs py-1" type="email" placeholder={tr(t, 'contact_option_email', 'Email address')} value={option.email} onChange={(event) => setField('email', event.target.value)} />
      </div>
      <div>
        <label htmlFor={fieldId('address')} className="mb-0.5 block text-xs text-gray-400">{tr(t, 'address', 'Address')}</label>
        <input id={fieldId('address')} name={fieldId('address')} autoComplete="street-address" className="input text-xs py-1" placeholder={tr(t, 'customer_option_address', 'Delivery or billing address')} value={option.address} onChange={(event) => setField('address', event.target.value)} />
      </div>
    </div>
  )
}

export default function CustomerFormModal({ customer, onSave, onUseExisting, onClose, savingBlockedText = '', t }: CustomerFormModalProps) {
  const initial = customer
    ? {
      ...customer,
      name: String(customer.name || ''),
      membership_number: String(customer.membership_number || ''),
      phone: String(customer.phone || ''),
      email: String(customer.email || ''),
      notes: String(customer.notes || ''),
      gender: String(customer.gender || ''),
    }
    : { name: '', membership_number: '', phone: '', email: '', notes: '', gender: '' }
  const [form, setForm] = useState<CustomerFormState>(initial)
  // S4-21: dismissing this modal with edits raises the discard prompt.
  const { dirty: formDirty } = useFormDirty(form, String(customer?.id ?? 'new'))
  // A new customer starts with no gender chosen; "Not known" and nothing chosen both store ''.
  const [genderChosen, setGenderChosen] = useState(Boolean(customer))
  // The Contact Options as the form first showed them: a save that leaves them alone does not send them (contactPhoneFields.ts).
  const [initialOptions] = useState(() => {
    const parsed = parseContactOptions(initial.address)
    return parsed.length ? parsed : [createContactOption()]
  })
  const [options, setOptions] = useState(initialOptions)
  const [saving, setSaving] = useState(false)
  const [localError, setLocalError] = useState('')
  // Part 563: the review dialog is open (handleSubmit validated + opened it;
  // commitCustomer calls onSave on confirm).
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [serverDuplicateCheck, setServerDuplicateCheck] = useState<ContactDuplicateCheck | null>(null)
  const [pendingDuplicateCheck, setPendingDuplicateCheck] = useState<ContactDuplicateCheck | null>(null)
  const duplicateCheck = useContactDuplicateFlag('customers', form.name, [form.phone, ...options.map((option) => option.phone)], customer?.id)
  const activeDuplicateCheck = serverDuplicateCheck || duplicateCheck
  const duplicateMatches = activeDuplicateCheck.matches
  const exactMatch = duplicateMatches.find((match) => match.severity === 'exact_match')
  const pendingExactMatch = pendingDuplicateCheck?.matches.find((match) => match.severity === 'exact_match')
  const membershipNumberReadOnly = !customer || Boolean(String(customer.membership_number || '').trim())

  const clearServerDuplicateCheck = () => setServerDuplicateCheck(null)
  const setField = <Key extends keyof CustomerFormState>(key: Key, value: CustomerFormState[Key]) => {
    clearServerDuplicateCheck()
    setForm((current) => ({ ...current, [key]: value }))
  }
  const addOption = () => {
    clearServerDuplicateCheck()
    setOptions((current) => current.length >= CONTACT_OPTION_LIMIT ? current : [...current, createContactOption()])
  }
  const removeOption = (index: number) => { clearServerDuplicateCheck(); setOptions((current) => current.filter((_, itemIndex) => itemIndex !== index)) }
  const updateOption = (index: number, nextOption: ContactOption) => { clearServerDuplicateCheck(); setOptions((current) => current.map((item, itemIndex) => (itemIndex === index ? nextOption : item))) }
  // Part 563: validate, then open the review dialog. commitCustomer calls
  // onSave once confirmed. The old exact-duplicate window.confirm() is folded
  // INTO the review dialog (danger note when an exact match exists) so there is
  // one on-brand confirmation instead of a native popup plus a save.
  const nameMissing = localError === tr(t, 'name_required', 'Name is required') && !String(form.name || '').trim()

  const genderMissing = !genderChosen && localError === tr(t, 'gender_required', 'Choose a gender')

  const handleSubmit = () => {
    if (saving) return
    if (savingBlockedText) return
    const name = String(form.name || '').trim()
    const membershipNumber = String(form.membership_number || '').trim()
    if (!name) {
      setLocalError(tr(t, 'name_required', 'Name is required'))
      // The field sits at the top of a long form; the error must be seen where it is.
      document.getElementById('customer-form-name')?.focus()
      return
    }
    if (!genderChosen) {
      setLocalError(tr(t, 'gender_required', 'Choose a gender'))
      document.getElementById('customer-form-gender')?.focus()
      return
    }
    // A new customer has no number yet -- the server mints the next one in
    // the LC- sequence when this field arrives blank. Only an EXISTING
    // customer, being edited, must still carry one.
    if (customer && !membershipNumber) {
      setLocalError(tr(t, 'membership_number_required', 'Membership number is required'))
      return
    }
    const phoneConflict = duplicateMatches.find((match) => match.severity === 'phone_conflict')
    if (phoneConflict) {
      setLocalError(`This phone number already belongs to "${phoneConflict.name}". Each phone number can only be used by one customer.`)
      return
    }
    setLocalError('')
    setPendingDuplicateCheck(exactMatch ? activeDuplicateCheck : null)
    setConfirmOpen(true)
  }

  const buildCustomerReviewItems = (): ConfirmReviewItem[] => {
    const items: ConfirmReviewItem[] = [
      { label: tr(t, 'membership_number', 'Membership number'), value: String(form.membership_number || '').trim().toUpperCase() || tr(t, 'membership_number_auto', 'Assigned on save') },
    ]
    const phone = String(form.phone || '').trim()
    if (phone) items.push({ label: tr(t, 'phone_number', 'Phone Number'), value: phone })
    const email = String(form.email || '').trim()
    if (email) items.push({ label: tr(t, 'email', 'Email'), value: email })
    return items
  }

  const commitCustomer = async () => {
    if (saving) return
    setConfirmOpen(false)
    if (savingBlockedText) return
    const name = String(form.name || '').trim()
    const membershipNumber = String(form.membership_number || '').trim()
    setSaving(true)
    try {
      const duplicateDecision = pendingDuplicateCheck ? createSeparateContactDecision(pendingDuplicateCheck) : null
      const payload = {
        ...form,
        name,
        membership_number: membershipNumber.toUpperCase(),
        address: serializeContactOptions(options),
        ...(duplicateDecision ? { duplicateDecision } : {}),
      }
      const untouched = customer ? untouchedPhoneFields({ phone: initial.phone, address: serializeContactOptions(initialOptions) }, payload) : ALL_PHONE_FIELDS_SENT
      const result = await Promise.resolve(onSave(payload, untouched))
      const nextCheck = (result as { duplicateDecisionRequired?: ContactDuplicateCheck } | null)?.duplicateDecisionRequired
      if (nextCheck && nextCheck.matches.length === 0) {
        // The server refused a duplicate phone but could name no owner: say so and keep the form editable (no empty review, no silent dead end).
        setLocalError(tr(t, 'phone_belongs_to_other_customer', 'This phone number already belongs to another customer.'))
      } else if (nextCheck) {
        setServerDuplicateCheck(nextCheck)
        setLocalError(tr(t, 'contact_duplicate_review_changed', 'Review the current possible duplicate records before saving.'))
      } else if (duplicateDecision && (result as { success?: boolean } | null)?.success === true) {
        resolveContactDuplicateSyncError(pendingDuplicateCheck)
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal title={customer ? `${tr(t, 'edit_customer', 'Edit Customer')}` : tr(t, 'add_customer', 'Add Customer')} onClose={onClose} unsavedChanges={{ dirty: formDirty }}>
      <div className="space-y-3">
        <div>
          <label htmlFor="customer-form-name" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{tr(t, 'name', 'Name')} *</label>
          <input id="customer-form-name" name="customer_name" autoComplete="name" className="input" value={form.name} onChange={(event) => setField('name', event.target.value)} autoFocus aria-invalid={nameMissing || undefined} />
          {nameMissing ? <p role="alert" className="ui-error-field mt-1"><Sentences text={localError} /></p> : null}
        </div>

        {/* Phone comes right after the name -- it is the default/first piece
            of contact information and the key duplicates are matched on
            (user, Aug 28); membership follows it. */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="customer-form-phone" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{tr(t, 'phone_number', 'Phone Number')}</label>
            <input id="customer-form-phone" name="customer_phone" autoComplete="tel" inputMode="tel" className="input" value={form.phone || ''} onChange={(event) => setField('phone', formatPhoneInputElement(event.currentTarget))} onKeyDown={(event) => handlePhoneInputKeyDown(event, (phone) => setField('phone', phone))} onBeforeInput={(event) => handlePhoneInputBeforeInput(event, (phone) => setField('phone', phone))} />
          </div>
          <div>
            <label htmlFor="customer-form-email" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{tr(t, 'email', 'Email')}</label>
            <input id="customer-form-email" name="customer_email" autoComplete="email" className="input" type="email" value={form.email || ''} onChange={(event) => setField('email', event.target.value)} />
          </div>
        </div>

        <div>
          <label htmlFor="customer-form-membership" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
            {tr(t, 'membership_number', 'Membership number')}{customer ? ' *' : ''}
          </label>
          {/* Minted by the server, not the browser: the LC- sequence gap-fills,
              which only the database can know. A new customer sees the field
              read-only until save. Existing stored numbers are preserved by the
              backend; only a legacy existing record with no number stays editable. */}
          <input
            id="customer-form-membership"
            name="customer_membership_number"
            autoComplete="off"
            className={`input w-full ${membershipNumberReadOnly ? 'cursor-default bg-gray-50 text-gray-600 dark:bg-zinc-800 dark:text-gray-300' : ''}`}
            value={form.membership_number || ''}
            onChange={(event) => setField('membership_number', event.target.value.toUpperCase())}
            placeholder={customer ? CUSTOMER_MEMBERSHIP_PLACEHOLDER : tr(t, 'membership_number_auto', 'Assigned on save')}
            readOnly={membershipNumberReadOnly}
            aria-readonly={membershipNumberReadOnly}
          />
          {!customer ? (
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{tr(t, 'membership_number_auto_hint', 'The next available LC- number is assigned when you save.')}</p>
          ) : membershipNumberReadOnly ? (
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{tr(t, 'membership_number_preserved_hint', 'This existing membership number is preserved and cannot be changed.')}</p>
          ) : null}
        </div>

        <DuplicateFlagBanner matches={duplicateMatches} entityLabel="customer" onUseExisting={onUseExisting} t={t} />

        <div>
          <span className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{tr(t, 'gender', 'Gender')}{customer ? '' : ' *'}</span>
          <div id="customer-form-gender" tabIndex={-1} role="radiogroup" aria-label={tr(t, 'gender', 'Gender')} aria-invalid={genderMissing || undefined} className={`grid grid-cols-4 gap-1 rounded-lg border p-0.5 ${genderMissing ? 'border-red-600' : 'border-transparent'}`}>
            {([['male', 'male', 'Male'], ['female', 'female', 'Female'], ['other', 'other', 'Other'], ['', 'not_known', 'Not known']] as const).map(([value, key, fallback]) => {
              const chosen = genderChosen && String(form.gender || '').trim().toLowerCase() === value
              return (
                <button
                  key={key}
                  type="button"
                  role="radio"
                  aria-checked={chosen}
                  className={`min-h-11 rounded-lg border px-1 py-1 text-xs font-medium leading-relaxed lg:min-h-10 ${chosen ? 'border-blue-600 bg-blue-600 text-white' : 'border-gray-300 text-gray-600 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700'}`}
                  onClick={() => { setGenderChosen(true); setField('gender', value) }}
                >
                  {tr(t, key, fallback)}
                </button>
              )
            })}
          </div>
          {genderMissing ? <p role="alert" className="ui-error-field mt-1"><Sentences text={localError} /></p> : null}
        </div>

        <div>
          <div className="mb-2 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <label className="text-sm font-medium text-gray-700 dark:text-gray-300">
              Contact Options
              <span className="ml-1.5 text-xs font-normal text-gray-400">Up to {CONTACT_OPTION_LIMIT} names, phones, emails, or addresses</span>
            </label>
            <button type="button" onClick={addOption} disabled={options.length >= CONTACT_OPTION_LIMIT} className="rounded-lg px-2 py-1 text-xs font-medium text-blue-500 hover:bg-blue-50 hover:text-blue-700 disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-blue-900/20">
              + Add Option
            </button>
          </div>
          <div className="max-h-64 space-y-2 overflow-y-auto pr-0.5">
            {options.map((option, index) => (
              <OptionEditor
                key={index}
                option={option}
                index={index}
                total={options.length}
                onChange={(nextOption) => updateOption(index, nextOption)}
                onRemove={() => removeOption(index)}
                t={t}
              />
            ))}
          </div>
        </div>

        <div>
          <label htmlFor="customer-form-notes" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{tr(t, 'notes', 'Notes')}</label>
          <textarea id="customer-form-notes" name="customer_notes" autoComplete="off" className="input resize-none" rows={2} value={form.notes || ''} onChange={(event) => setField('notes', event.target.value)} />
        </div>

        {localError && !nameMissing && !genderMissing ? (
          <div role="alert" className="ui-error">
            <Sentences text={localError} />
          </div>
        ) : null}

        <SavingBlockedNote id="customer-saving-blocked" text={savingBlockedText} />

        {/* Sticky footer, same reasoning/pattern as ProductForm.tsx and
            FeeForm.tsx's own fix (see their comments): pinned to the
            bottom of Modal.tsx's scrollable area so Save/Cancel stay
            reachable without scrolling to the end of a long form. */}
        <div className="sticky bottom-0 -mx-5 -mb-5 flex flex-col gap-3 border-t border-gray-200 bg-white px-5 pb-5 pt-4 dark:border-gray-700 dark:bg-gray-800 sm:flex-row">
          <button className="btn-primary flex-1" onClick={handleSubmit} disabled={saving || !!savingBlockedText} aria-describedby={savingBlockedText ? 'customer-saving-blocked' : undefined}>{saving ? tr(t, 'saving', 'Saving...') : tr(t, 'save', 'Save')}</button>
          <button className="btn-secondary" onClick={onClose} disabled={saving}>{tr(t, 'cancel', 'Cancel')}</button>
        </div>
      </div>
      {confirmOpen ? (
        <ConfirmDialog
          t={t}
          title={customer ? tr(t, 'edit_customer', 'Edit Customer') : tr(t, 'add_customer', 'Add Customer')}
          message={String(form.name || '').trim()}
          items={buildCustomerReviewItems()}
          note={pendingExactMatch ? tr(t, 'contact_duplicate_possible_message', 'A contact already has this name and phone number. Use the existing record or create a separate one.') : undefined}
          danger={!!pendingExactMatch}
          confirmLabel={pendingExactMatch ? tr(t, 'contact_duplicate_create_separately', 'Create separately') : customer ? tr(t, 'save', 'Save') : tr(t, 'add_customer', 'Add Customer')}
          cancelLabel={tr(t, 'cancel', 'Cancel')}
          working={saving}
          workingLabel={tr(t, 'saving', 'Saving...')}
          onConfirm={commitCustomer}
          onClose={() => { if (!saving) setConfirmOpen(false) }}
        />
      ) : null}
    </Modal>
  )
}
