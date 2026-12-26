import { useState, type Dispatch, type KeyboardEvent, type SetStateAction } from 'react'
import { INVALID_INPUT_CLASS, RequiredMark } from '../shared/fieldMarks.tsx'
import QuickAddModal from './QuickAddModal'
import CustomerGenderChoice from '../contacts/CustomerGenderChoice.tsx'
import SavingBlockedNote from '../shared/SavingBlockedNote.tsx'
import { formatPhoneInputElement, handlePhoneInputBeforeInput, handlePhoneInputKeyDown } from '../../utils/phoneInput.ts'
import type { ContactDuplicateCheck, ContactDuplicateMatch } from '../contacts/contactDuplicates.ts'

type Translator = (key: string) => string

type CustomerFormState = {
  address: string
  gender?: string
  membership_number: string
  name: string
  phone: string
}

type DeliveryFormState = {
  area: string
  name: string
  phone: string
}

type POSQuickAddModalsProps = {
  closeAddCustomerModal: () => void
  closeAddDeliveryModal: () => void
  customerDuplicateCheck: ContactDuplicateCheck | null
  customerGenderError?: string
  deliveryDuplicateCheck: ContactDuplicateCheck | null
  clearCustomerDuplicateCheck: () => void
  clearDeliveryDuplicateCheck: () => void
  handleAddCustomer: () => void
  handleAddDelivery: () => void
  handleCreateSeparateCustomer: () => void
  handleCreateSeparateDelivery: () => void
  handleUseExistingCustomer: (match: ContactDuplicateMatch) => void | Promise<void>
  handleUseExistingDelivery: (match: ContactDuplicateMatch) => void | Promise<void>
  onOpenCustomerAddressPresets: () => void
  newCustomerForm: CustomerFormState
  newDeliveryForm: DeliveryFormState
  savingBlockedText?: string
  savingCustomer: boolean
  savingDelivery: boolean
  setNewCustomerForm: Dispatch<SetStateAction<CustomerFormState>>
  setNewDeliveryForm: Dispatch<SetStateAction<DeliveryFormState>>
  showAddCustomer: boolean
  showAddDelivery: boolean
  t: Translator
}

function DuplicateDecisionPanel({ check, entityLabel, saving, onUseExisting, onCreateSeparate, onBack, t }: {
  check: ContactDuplicateCheck | null
  entityLabel: string
  saving: boolean
  onUseExisting: (match: ContactDuplicateMatch) => void | Promise<void>
  onCreateSeparate: () => void
  onBack: () => void
  t: Translator
}) {
  if (!check?.matches.length) return null
  const hasPhoneConflict = check.matches.some((match) => match.severity === 'phone_conflict')
  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100" role="alert">
      <p className="font-semibold">{t('contact_duplicate_decision_title') || 'Possible duplicate'}</p>
      <p className="mt-1 text-xs">
        {hasPhoneConflict
          ? (t('contact_duplicate_phone_conflict_message') || `This phone belongs to an existing ${entityLabel}. Choose the correct record or enter a different phone.`)
          : (t('contact_duplicate_possible_message') || `An existing ${entityLabel} has this name and phone. Use it or explicitly create a separate record.`)}
      </p>
      <div className="mt-2 flex flex-col gap-2">
        {check.matches.map((match) => (
          <button key={match.id} type="button" className="btn-secondary justify-start" disabled={saving} onClick={() => { void onUseExisting(match) }}>
            {t('contact_duplicate_use_existing') || 'Use existing'}: {match.name || `#${match.id}`}{match.phone ? ` (${match.phone})` : ''}
          </button>
        ))}
        {check.allowedActions.includes('create_separate') ? (
          <button type="button" className="btn-primary" disabled={saving} onClick={onCreateSeparate}>
            {t('contact_duplicate_create_separately') || 'Create separately'}
          </button>
        ) : null}
        <button type="button" className="text-left text-xs font-semibold underline underline-offset-2" disabled={saving} onClick={onBack}>
          {t('contact_duplicate_back_to_edit') || 'Back to edit'}
        </button>
      </div>
    </div>
  )
}

export default function POSQuickAddModals({
  closeAddCustomerModal,
  closeAddDeliveryModal,
  customerDuplicateCheck,
  customerGenderError = '',
  deliveryDuplicateCheck,
  clearCustomerDuplicateCheck,
  clearDeliveryDuplicateCheck,
  handleAddCustomer,
  handleAddDelivery,
  handleCreateSeparateCustomer,
  handleCreateSeparateDelivery,
  handleUseExistingCustomer,
  handleUseExistingDelivery,
  onOpenCustomerAddressPresets,
  newCustomerForm,
  newDeliveryForm,
  savingBlockedText = '',
  savingCustomer,
  savingDelivery,
  setNewCustomerForm,
  setNewDeliveryForm,
  showAddCustomer,
  showAddDelivery,
  t,
}: POSQuickAddModalsProps) {
  const [refused, setRefused] = useState<'customer' | 'delivery' | null>(null)
  if (!showAddCustomer && !showAddDelivery) return null

  const nameMissing = refused === 'customer' && !newCustomerForm.name.trim()
  // A delivery contact needs a name or a phone: both carry the mark until one of them is typed.
  const deliveryMissing = refused === 'delivery' && !newDeliveryForm.name.trim() && !newDeliveryForm.phone.trim()
  const deliveryNameNeeded = !newDeliveryForm.phone.trim()
  const deliveryPhoneNeeded = !newDeliveryForm.name.trim()

  const saveCustomer = () => {
    setRefused('customer')
    if (!newCustomerForm.name.trim()) document.getElementById('pos-quick-customer-name')?.focus()
    handleAddCustomer()
  }
  const saveDelivery = () => {
    setRefused('delivery')
    if (!newDeliveryForm.name.trim() && !newDeliveryForm.phone.trim()) document.getElementById('pos-quick-delivery-name')?.focus()
    handleAddDelivery()
  }

  const saveCustomerOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || savingCustomer || customerDuplicateCheck) return
    event.preventDefault()
    saveCustomer()
  }

  return (
    <>
      {showAddCustomer ? (
        <QuickAddModal title={t('add_new_customer')} saving={savingCustomer} formValue={newCustomerForm} saveDisabled={!!customerDuplicateCheck || !!savingBlockedText} onSave={saveCustomer} t={t} onClose={closeAddCustomerModal}>
          <SavingBlockedNote text={savingBlockedText} />
          <DuplicateDecisionPanel check={customerDuplicateCheck} entityLabel="customer" saving={savingCustomer} onUseExisting={handleUseExistingCustomer} onCreateSeparate={handleCreateSeparateCustomer} onBack={clearCustomerDuplicateCheck} t={t} />
          <div>
            <label htmlFor="pos-quick-customer-name" className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-400">{t('name')}<RequiredMark /></label>
            <input id="pos-quick-customer-name" name="pos_quick_customer_name" className={`input ${nameMissing ? INVALID_INPUT_CLASS : ''}`} aria-required="true" aria-invalid={nameMissing || undefined} value={newCustomerForm.name} onChange={(event) => setNewCustomerForm((form) => ({ ...form, name: event.target.value }))} onKeyDown={saveCustomerOnEnter} autoComplete="name" autoFocus />
          </div>
          {/* Phone directly after the name -- the default/first contact
              information (user, Aug 28); membership follows. */}
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor="pos-quick-customer-phone" className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-400">{t('phone_number') || 'Phone Number'}</label>
              <input id="pos-quick-customer-phone" name="pos_quick_customer_phone" className="input" value={newCustomerForm.phone} onChange={(event) => {
                const phone = formatPhoneInputElement(event.currentTarget)
                setNewCustomerForm((form) => ({ ...form, phone }))
              }} onKeyDown={(event) => { handlePhoneInputKeyDown(event, (phone) => setNewCustomerForm((form) => ({ ...form, phone }))); saveCustomerOnEnter(event) }} onBeforeInput={(event) => handlePhoneInputBeforeInput(event, (phone) => setNewCustomerForm((form) => ({ ...form, phone })))} autoComplete="tel" inputMode="tel" />
            </div>
            <div>
              <label htmlFor="pos-quick-customer-address" className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-400">{t('address')}</label>
              <input id="pos-quick-customer-address" name="pos_quick_customer_address" className="input cursor-pointer" value={newCustomerForm.address} onChange={(event) => setNewCustomerForm((form) => ({ ...form, address: event.target.value }))} onClick={onOpenCustomerAddressPresets} aria-haspopup="dialog" autoComplete="street-address" />
            </div>
          </div>
          <CustomerGenderChoice
            id="pos-quick-customer-gender"
            t={t}
            value={newCustomerForm.gender}
            required
            error={customerGenderError}
            labelClassName="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-400"
            onChoose={(gender) => setNewCustomerForm((form) => ({ ...form, gender }))}
          />
          <div>
            <label htmlFor="pos-quick-customer-membership" className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-400">
              {t('customer_membership_id')}
            </label>
            <input id="pos-quick-customer-membership" name="pos_quick_customer_membership" className="input" value={newCustomerForm.membership_number} onChange={(event) => setNewCustomerForm((form) => ({ ...form, membership_number: event.target.value }))} placeholder={t('membership_auto_generated_if_blank')} autoComplete="off" />
          </div>
        </QuickAddModal>
      ) : null}

      {showAddDelivery ? (
        <QuickAddModal title={t('add_delivery_contact') || 'Add Delivery Contact'} saving={savingDelivery} formValue={newDeliveryForm} saveDisabled={!!deliveryDuplicateCheck || !!savingBlockedText} onSave={saveDelivery} t={t} onClose={closeAddDeliveryModal}>
          <SavingBlockedNote text={savingBlockedText} />
          <DuplicateDecisionPanel check={deliveryDuplicateCheck} entityLabel="delivery contact" saving={savingDelivery} onUseExisting={handleUseExistingDelivery} onCreateSeparate={handleCreateSeparateDelivery} onBack={clearDeliveryDuplicateCheck} t={t} />
          <div>
            <label htmlFor="pos-quick-delivery-name" className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-400">
              {t('name')}<RequiredMark show={deliveryNameNeeded} /> <span className="font-normal text-gray-400">({t('delivery_driver_or_rider')})</span>
            </label>
            <input id="pos-quick-delivery-name" name="pos_quick_delivery_name" className={`input ${deliveryMissing ? INVALID_INPUT_CLASS : ''}`} aria-required={deliveryNameNeeded || undefined} aria-invalid={deliveryMissing || undefined} value={newDeliveryForm.name} onChange={(event) => setNewDeliveryForm((form) => ({ ...form, name: event.target.value }))} autoComplete="name" autoFocus />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor="pos-quick-delivery-phone" className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-400">{t('phone')}<RequiredMark show={deliveryPhoneNeeded} /></label>
              <input id="pos-quick-delivery-phone" name="pos_quick_delivery_phone" className={`input ${deliveryMissing ? INVALID_INPUT_CLASS : ''}`} aria-required={deliveryPhoneNeeded || undefined} aria-invalid={deliveryMissing || undefined} value={newDeliveryForm.phone} onChange={(event) => {
                const phone = formatPhoneInputElement(event.currentTarget)
                setNewDeliveryForm((form) => ({ ...form, phone }))
              }} onKeyDown={(event) => handlePhoneInputKeyDown(event, (phone) => setNewDeliveryForm((form) => ({ ...form, phone })))} onBeforeInput={(event) => handlePhoneInputBeforeInput(event, (phone) => setNewDeliveryForm((form) => ({ ...form, phone })))} placeholder="012 345 678" autoComplete="tel" inputMode="tel" />
            </div>
            <div>
              <label htmlFor="pos-quick-delivery-area" className="mb-1 block text-xs font-medium text-gray-600 dark:text-gray-400">{t('area_zone')}</label>
              <input id="pos-quick-delivery-area" name="pos_quick_delivery_area" className="input" value={newDeliveryForm.area} onChange={(event) => setNewDeliveryForm((form) => ({ ...form, area: event.target.value }))} placeholder={t('delivery_area_placeholder')} autoComplete="address-level2" />
            </div>
          </div>
          <p className="text-xs text-gray-400">{t('delivery_option_hint')}</p>
        </QuickAddModal>
      ) : null}
    </>
  )
}
