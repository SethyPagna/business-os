import Sentences from '../shared/Sentences.tsx'
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import RenameCascadeModal, { type RenameCascadeChoice, type RenameCascadeRequest } from '../shared/RenameCascadeModal.tsx'
import { getRenameImpact } from '../../api/renameCascadeTransport.ts'
import { lazyRetry } from '../../utils/lazyImport.ts'
import { contactWriteAccess, isContactFormAllowed } from './contactWriteAccess.ts'
import { supplierFoldNotice } from './supplierFoldNotice.ts'
import { contactBulkKeptMessage, isContactHistoryRefusal, localizeContactHistoryRefusal } from './deliveryRefusal'
import { consumeLongPressClick, createLongPressHandlers } from '../../utils/longPress.ts'
import type { ExportSource } from '../shared/ExportStepsDialog.tsx'
import type { ExportRequest } from '../../utils/exportSteps.ts'
import type { ComponentProps } from 'react'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import ChevronRight from 'lucide-react/dist/esm/icons/chevron-right.js'
import Upload from 'lucide-react/dist/esm/icons/upload.js'
import PackageOpen from 'lucide-react/dist/esm/icons/package-open.js'
import Download from 'lucide-react/dist/esm/icons/download.js'
import Settings2 from 'lucide-react/dist/esm/icons/settings-2.js'
import Phone from 'lucide-react/dist/esm/icons/phone.js'
import List from 'lucide-react/dist/esm/icons/list.js'
import Receipt from 'lucide-react/dist/esm/icons/receipt.js'
import { useApp as useAppHook, useSync as useSyncHook } from '../../AppContext.tsx'
import type { QueryParams } from '../../api/query.ts'
import { isWriteConflictError } from '../../api/http.ts'
import { fmtDateTime24 } from '../../utils/formatters'
import Modal from '../shared/Modal'
import { INVALID_INPUT_CLASS, RequiredMark } from '../shared/fieldMarks.tsx'
import { useFormDirty } from '../../utils/formDirty.ts'
import ConfirmDialog, { type ConfirmReviewItem } from '../shared/ConfirmDialog.tsx'
import { useConfirmDialog } from '../shared/useConfirmDialog.tsx'
import { formatPhoneInputElement, handlePhoneInputBeforeInput, handlePhoneInputKeyDown } from '../../utils/phoneInput.ts'
import AppSelect from '../shared/AppSelect.tsx'
import FilterMenu from '../shared/FilterMenu'
import ChipRail, { RailChip } from '../shared/kit/ChipRail.tsx'
import SearchInput from '../shared/SearchInput'
import ActionHistoryBar from '../shared/ActionHistoryBar'
import ContactToolbar, { contactPageActions } from './ContactToolbar.tsx'
import type { PortalMenuItem } from '../shared/PortalMenu'
import { ThreeDotMenu, DetailModal, ContactTable, buildSelectedSnapshots, countActiveFlags, useContactSelection } from './shared'
import { DEFAULT_PAGE_SIZE } from '../shared/PaginationControls'
import { useContactDuplicateFlag } from './useContactDuplicateFlag'
import DuplicateFlagBanner from './DuplicateFlagBanner'
import { readContactDuplicateDecisionError, resolveContactDuplicateSyncError, type ContactDuplicateCheck, type ContactDuplicateMatch } from './contactDuplicates'
import { withLoaderTimeout } from '../../utils/loaders.ts'
import { beginTrackedRequest, invalidateTrackedRequest, isTrackedRequestCurrent } from '../../utils/loaders.ts'
import { beginSingleAction, finishSingleAction } from '../../utils/actionGuards.ts'
import { buildAlphabetActionSections, buildTimeActionSections, getAvailableYears, getTimeGroupingMode } from '../../utils/groupedRecords.ts'
import { buildPeriodFilterOptions } from '../../utils/periodFilterOptions.ts'
import { useActionHistory } from '../../utils/actionHistory.ts'
import { cloneHistorySnapshot, extractHistoryResultId } from '../../utils/historyHelpers.ts'
import { runConcurrentTasks } from '../../utils/bulkOps.ts'
import { useDebouncedValue } from '../../utils/useDebouncedValue.ts'
import {
  CONTACT_OPTION_LIMIT,
  buildContactOptionSummary,
  createContactOption,
  getPrimaryContactOption,
  parseStoredContactOptions,
  serializeContactOptions,
} from './contactOptionUtils'
import type { ContactOption } from './contactOptionUtils'
import { ALL_PHONE_FIELDS_SENT, UNDO_PHONE_HIDDEN_FALLBACK, undoNeedsHiddenPhone, untouchedPhoneFields, withoutUntouchedPhoneFields, type UntouchedPhoneFields } from './contactPhoneFields.ts'
import { undoNeedsHiddenValue } from '../../utils/hiddenValueUndo.ts'
import { picksParam, togglePick } from '../../utils/filterPicks.ts'

const ContactImportModal = lazyRetry(() => import('./ContactImportModal'), 'suppliers-contact-import')
const SupplierPurchasesModal = lazyRetry(() => import('./SupplierPurchasesModal'), 'suppliers-purchases-modal')
// The Stock-In + AP ledgers merged into one switchable section (its own lazy
// chunk, which in turn lazy-loads each report). Only fetched when the
// Invoices section is opened.
const SupplierInvoicesSection = lazyRetry(() => import('./SupplierInvoicesSection'), 'suppliers-invoices-section')
const ExportStepsDialog = lazyRetry(() => import('../shared/ExportStepsDialog.tsx'), 'suppliers-export-steps')

// The columns of the file, in order: the row's key, then the pack's word for it.
const SUPPLIER_EXPORT_COLUMNS = [
  ['Name', 'name', 'Name'], ['Phone', 'phone', 'Phone'], ['Email', 'email', 'Email'], ['Company', 'company', 'Company'], ['ContactPerson', 'contact_person', 'Contact Person'],
  ['Address', 'address', 'Address'], ['ContactOptions', 'contact_options_title', 'Contact options'], ['Gender', 'gender', 'Gender'], ['Notes', 'notes', 'Notes'], ['Created', 'col_added', 'Added'],
] as const
// Loaded on open like every other modal here: the field history is a rare
// read, and its float pulls the shared change table with it.
const EntityRecordsFloat = lazyRetry(() => import('../shared/EntityRecordsFloat.tsx'), 'suppliers-records-float')
const SUPPLIER_MUTATION_TIMEOUT_MS = 12000

type TranslateFn = (key: string) => string | undefined
type NotifyFn = (message: string, tone?: string) => void
type ContactModal = 'form' | 'import' | 'detail' | 'purchases' | 'records' | null
type SortDirection = 'asc' | 'desc'
type SupplierGroupMode = 'time' | 'alphabet'
// Top-level section of the Suppliers tab: the supplier directory (rows) OR
// the merged invoice ledgers -- one shown at a time, never stacked in the
// same scroll (per the app's section-chip layout convention).
type SupplierSection = 'directory' | 'stock_in' | 'ap'

interface AppUser {
  id?: string | number | null
  name?: string | null
}

interface AppContextValue {
  // App language ('en' | 'km'); drives the period filter's month names.
  language: string
  // Per-action gate (utils/permissionActions.ts) -- the same table the
  // admin permission editor renders, so a control's visibility here always
  // matches what an admin was shown when granting the tier.
  can: (permissionKey: string, actionKey: string) => boolean
  // Page-granularity tier, for the one control whose correctness depends on
  // it: the field-history float reads an endpoint whose 'view' tier answers
  // own-entries-only.
  getPermissionTier: (key: string) => string
  fmtUSD: (value: unknown) => string
  fmtKHR: (value: unknown) => string
  navigateTo: (pageId: string, anchor?: string) => void
  user?: AppUser | null
}

interface SyncContextValue {
  syncChannel?: {
    channel?: string | null
    ts?: string | number | null
  } | null
}

interface SuppliersTabProps {
  t: TranslateFn
  notify: NotifyFn
  active?: boolean
  // See CustomersTab.tsx's identical prop for why this exists.
  initialSearch?: string
  /** The place in the page's tab row for Manage and Add, when it has one. */
  actionHost?: HTMLElement | null
}

interface SupplierRow extends Record<string, unknown> {
  id: number | string
  updated_at?: string | null
  name?: string | null
  phone?: string | null
  email?: string | null
  company?: string | null
  contact_person?: string | null
  address?: string | null
  notes?: string | null
  gender?: string | null
  created_at?: string | null
}

interface SupplierPayload {
  name?: string | null
  phone?: string | null
  email?: string | null
  company?: string | null
  contact_person?: string | null
  address?: string | null
  notes?: string | null
  gender?: string | null
  userId?: string | number | null
  userName?: string | null
  __rename_cascade?: 'carry' | 'record_only'
  // A replay by Undo or Redo: the Worker then adds nothing to a same-name supplier that is already there.
  isUndoRestore?: boolean
}

interface SupplierMutationResult {
  success?: boolean
  error?: string
  id?: unknown
  data?: { id?: unknown } | null
}

interface SectionRow extends Record<string, unknown> {
  __kind: 'section'
  section: {
    id: string
    label: string
    ids: Array<number | string>
    items: SupplierRow[]
  }
  collapsed: boolean
}

type SupplierDisplayRow = SupplierRow | SectionRow

interface SupplierApi {
  getSuppliers: (query?: QueryParams) => Promise<unknown>
  createSupplier: (payload: SupplierPayload) => Promise<SupplierMutationResult | unknown>
  updateSupplier: (id: number | string, payload: SupplierPayload) => Promise<SupplierMutationResult | unknown>
  deleteSupplier: (id: number | string, expectedUpdatedAt?: string | null) => Promise<SupplierMutationResult | unknown>
}

type ActionHistoryBarHistory = ComponentProps<typeof ActionHistoryBar>['history']

function buildLocalizedSupplierContactOptionSummary(options: ContactOption[], tr: (key: string, fallbackEn: string, fallbackKm?: string) => string): string {
  if (!options.length) return '-'
  return options.map((option, index) => {
    const rawLabel = String(option.label || '').trim()
    // "Default" is canonical application copy stored by older forms. Keep
    // user-entered labels verbatim; only localize the canonical label.
    const label = rawLabel.toLowerCase() === 'default' ? tr('default', 'Default') : rawLabel
    const parts = [option.name, option.phone, option.email, option.address].filter(Boolean)
    return `#${index + 1} ${label ? `(${label}) ` : ''}${parts.join(' | ') || '-'}`
  }).join('\n')
}

const useApp = useAppHook as () => AppContextValue
const useSync = useSyncHook as () => SyncContextValue

type ContactReadTransportModule = typeof import('../../api/contactReadTransport.ts')
type ContactWriteTransportModule = typeof import('../../api/contactWriteTransport.ts')

let contactReadTransportModulePromise: Promise<ContactReadTransportModule> | null = null
let contactWriteTransportModulePromise: Promise<ContactWriteTransportModule> | null = null

function loadContactReadTransportModule(): Promise<ContactReadTransportModule> {
  if (!contactReadTransportModulePromise) contactReadTransportModulePromise = import('../../api/contactReadTransport.ts')
  return contactReadTransportModulePromise
}

function loadContactWriteTransportModule(): Promise<ContactWriteTransportModule> {
  if (!contactWriteTransportModulePromise) contactWriteTransportModulePromise = import('../../api/contactWriteTransport.ts')
  return contactWriteTransportModulePromise
}

function getSupplierApi(): SupplierApi {
  return {
    getSuppliers: async (query = {}) => (await loadContactReadTransportModule()).getSuppliers(query),
    createSupplier: async (payload) => (await loadContactWriteTransportModule()).createSupplier(payload as Record<string, unknown>),
    updateSupplier: async (id, payload) => (await loadContactWriteTransportModule()).updateSupplier(id, payload as Record<string, unknown>),
    deleteSupplier: async (id, expectedUpdatedAt) => (await loadContactWriteTransportModule()).deleteSupplier(id, expectedUpdatedAt),
  }
}

function normalizeSupplierRows(value: unknown): SupplierRow[] {
  if (Array.isArray(value)) return value as SupplierRow[]
  if (value && typeof value === 'object' && Array.isArray((value as { items?: unknown }).items)) {
    return (value as { items: SupplierRow[] }).items
  }
  return []
}

function isSectionRow(row: SupplierDisplayRow | null | undefined): row is SectionRow {
  return row?.__kind === 'section'
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

// P4-4b item 6 (parity): handleSave's edit path used to call
// load({ silent: true }) after every update -- a full re-search of the
// current filtered/sorted/paginated Suppliers page just to reflect one row
// changing. updateSupplier's PUT response already IS that one row (see
// routes/contacts.ts's PUT handler: `SELECT * FROM suppliers WHERE
// id = @id`), so this patches it into place instead -- same pattern
// CustomersTab.tsx's patchCustomerRow uses (see that file's own comment
// for why the response is spread OVER the existing row rather than
// replacing it, even though SupplierRow carries no computed-only fields
// analogous to customers' points_balance/portal_account today; keeping the
// merge direction identical guards against that changing later). Returns
// null (asking the caller to fall back to a full load) when the id isn't
// present on the currently-loaded page.
function patchSupplierRow(rows: SupplierRow[], id: number | string, patch: Record<string, unknown>): SupplierRow[] | null {
  let matched = false
  const next = rows.map((row) => {
    if (Number(row.id) !== Number(id)) return row
    matched = true
    return { ...row, ...patch }
  })
  return matched ? next : null
}

interface SupplierFormProps {
  supplier?: SupplierRow | null
  onSave: (payload: SupplierPayload, untouched: UntouchedPhoneFields) => Promise<unknown> | unknown
  onUseExisting: (match: ContactDuplicateMatch) => void | Promise<void>
  onClose: () => void
  t: TranslateFn
}

function SupplierForm({ supplier, onSave, onUseExisting, onClose, t }: SupplierFormProps) {
  const init: SupplierPayload = supplier
    ? { ...supplier }
    : { name: '', phone: '', email: '', company: '', contact_person: '', address: '', notes: '', gender: '' }
  const [form, setForm] = useState<SupplierPayload>(init)
  // The Contact Options as the form first showed them: a save that leaves them alone does not send them (contactPhoneFields.ts).
  const [initialOptions] = useState<ContactOption[]>(() => {
    const parsed = parseStoredContactOptions(init.address, { legacyField: 'address' })
    if (parsed.length) return parsed
    return [createContactOption({
      name: init.contact_person || '',
      phone: init.phone || '',
      email: init.email || '',
      address: init.address || '',
    })]
  })
  const [options, setOptions] = useState<ContactOption[]>(initialOptions)
  // S4-21: dismissing this modal with edits raises the discard prompt. The Contact Options count as they would be saved: a blank one is nothing.
  const { dirty: formDirty } = useFormDirty([form, serializeContactOptions(options)], String(supplier?.id ?? 'new'))
  const [saving, setSaving] = useState(false)
  const [localError, setLocalError] = useState('')
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [nameRefused, setNameRefused] = useState(false)
  const nameMissing = nameRefused && !String(form.name || '').trim()
  // P4-2: a same-name supplier is no longer a choice the operator makes --
  // the server (routes/contacts.ts checkContactDuplicateBlock) resolves it
  // straight to the existing record, silently, so there is nothing left to
  // echo back on save. `serverDuplicateCheck` stays only for the one case
  // that IS still a real conflict server-side: a stale client missed a
  // phone_conflict (a different name already owns this phone), and the 409
  // refreshes the banner below with the current match.
  const [serverDuplicateCheck, setServerDuplicateCheck] = useState<ContactDuplicateCheck | null>(null)
  const primaryOptionPhone = getPrimaryContactOption(options).phone || form.phone || ''
  const duplicateCheck = useContactDuplicateFlag('suppliers', form.name || '', [form.phone || '', ...options.map((option) => option.phone)], supplier?.id)
  const activeDuplicateCheck = serverDuplicateCheck || duplicateCheck
  const duplicateMatches = activeDuplicateCheck.matches
  // The worst non-phone-conflict match currently known -- purely informational
  // now (see above): saving resolves to this record instead of creating or
  // renaming onto a second row, and the confirm dialog says so below.
  const existingNameMatch = duplicateMatches.find((match) => match.severity !== 'phone_conflict')
  const clearServerDuplicateCheck = () => setServerDuplicateCheck(null)
  const set = (key: keyof SupplierPayload, value: string) => { clearServerDuplicateCheck(); setForm((current) => ({ ...current, [key]: value })) }
  const addOption = () => {
    clearServerDuplicateCheck()
    setOptions((current) => current.length >= CONTACT_OPTION_LIMIT ? current : [...current, createContactOption()])
  }
  const updateOption = (index: number, nextOption: ContactOption) => { clearServerDuplicateCheck(); setOptions((current) => current.map((option, itemIndex) => (itemIndex === index ? nextOption : option))) }
  const removeOption = (index: number) => { clearServerDuplicateCheck(); setOptions((current) => current.filter((_, itemIndex) => itemIndex !== index)) }
  // Part 563: validate, then open the review dialog; commitSupplier saves on
  // confirm.
  const handleSubmit = () => {
    if (saving) return
    if (!String(form.name || '').trim()) {
      setNameRefused(true)
      document.getElementById('supplier-form-name')?.focus()
      return
    }
    const phoneConflict = duplicateMatches.find((match) => match.severity === 'phone_conflict')
    if (phoneConflict) {
      setLocalError(`This phone number already belongs to "${phoneConflict.name}". Each phone number can only be used by one supplier.`)
      return
    }
    setLocalError('')
    setConfirmOpen(true)
  }

  const buildSupplierReviewItems = (): ConfirmReviewItem[] => {
    const items: ConfirmReviewItem[] = []
    const company = String(form.company || '').trim()
    if (company) items.push({ label: t('company') || 'Company', value: company })
    const phone = primaryOptionPhone.trim()
    if (phone) items.push({ label: t('phone_number') || 'Phone', value: phone })
    const email = String(getPrimaryContactOption(options).email || form.email || '').trim()
    if (email) items.push({ label: t('email') || 'Email', value: email })
    return items
  }

  const commitSupplier = async () => {
    if (saving) return
    setConfirmOpen(false)
    setSaving(true)
    try {
      const primaryOption = getPrimaryContactOption(options)
      const payload: SupplierPayload = {
        ...form,
        phone: primaryOption.phone || form.phone || '',
        email: primaryOption.email || form.email || '',
        address: serializeContactOptions(options) || '',
        contact_person: primaryOption.name || form.contact_person || '',
        gender: form.gender || '',
      }
      const baseline = { phone: getPrimaryContactOption(initialOptions).phone || init.phone || '', address: serializeContactOptions(initialOptions) || '' }
      const result = await Promise.resolve(onSave(payload, supplier ? untouchedPhoneFields(baseline, payload) : ALL_PHONE_FIELDS_SENT))
      const nextCheck = (result as { duplicateDecisionRequired?: ContactDuplicateCheck } | null)?.duplicateDecisionRequired
      if (nextCheck && nextCheck.matches.length === 0) {
        // The server refused a duplicate phone but could name no owner: say so and keep the form editable (no empty review).
        setLocalError(t('phone_belongs_to_other_contact') || 'This phone number already belongs to another contact.')
      } else if (nextCheck) {
        setServerDuplicateCheck(nextCheck)
        setLocalError(t('contact_duplicate_review_changed') || 'Review the current possible duplicate records before saving.')
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal title={supplier ? (t('edit_supplier') || 'Edit Supplier') : (t('add_supplier') || 'Add Supplier')} onClose={onClose} unsavedChanges={{ dirty: formDirty }}>
      <div className="space-y-3">
        <div>
          <label htmlFor="supplier-form-name" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{t('name')}<RequiredMark /></label>
          <input id="supplier-form-name" name="supplier_name" autoComplete="organization" className={`input ${nameMissing ? INVALID_INPUT_CLASS : ''}`} value={form.name || ''} onChange={(event) => set('name', event.target.value)} autoFocus aria-required="true" aria-invalid={nameMissing || undefined} />
          {nameMissing ? <p role="alert" className="ui-error-field mt-1"><Sentences text={t('name_required') || 'Name is required'} /></p> : null}
        </div>
        {/* This slot used to edit contact_person, but the label promised one
            thing and the first information a supplier needs is the phone
            (user, Aug 28) -- so the default/first field is the PRIMARY
            option's phone number. The contact person's NAME stays editable
            in the option rows below and is still derived on save. */}
        <div>
          <label htmlFor="supplier-form-phone" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{t('phone_number') || 'Phone Number'}</label>
          <input
            id="supplier-form-phone"
            name="supplier_phone"
            autoComplete="tel"
            inputMode="tel"
            className="input sm:w-1/2"
            value={options[0]?.phone || ''}
            onChange={(event) => {
              const phone = formatPhoneInputElement(event.currentTarget)
              setOptions((current) => current.map((option, itemIndex) => (itemIndex === 0 ? { ...option, phone } : option)))
            }}
            onKeyDown={(event) => handlePhoneInputKeyDown(event, (phone) => setOptions((current) => current.map((option, itemIndex) => (itemIndex === 0 ? { ...option, phone } : option))))}
            onBeforeInput={(event) => handlePhoneInputBeforeInput(event, (phone) => setOptions((current) => current.map((option, itemIndex) => (itemIndex === 0 ? { ...option, phone } : option))))}
          />
        </div>
        <div>
          <div className="mb-2 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <label className="text-sm font-medium text-gray-700 dark:text-gray-300">
              {t('contact_options_title') || 'Contact options'}
              <span className="ml-1.5 text-xs font-normal text-gray-400">{(t('contact_options_limit') || 'Up to {limit}.').replace('{limit}', String(CONTACT_OPTION_LIMIT))}</span>
            </label>
            <button type="button" onClick={addOption} disabled={options.length >= CONTACT_OPTION_LIMIT} className="rounded-lg px-2 py-1 text-xs font-medium text-blue-500 hover:bg-blue-50 hover:text-blue-700 disabled:cursor-not-allowed disabled:opacity-50 dark:hover:bg-blue-900/20">
              + {t('add_address_option') || 'Add option'}
            </button>
          </div>
          <div className="max-h-64 space-y-2 overflow-y-auto pr-0.5">
            {options.map((option, index) => (
              <div key={`supplier-option-${index}`} className="rounded-xl border border-gray-200 bg-gray-50 p-3 space-y-2 dark:border-zinc-600 dark:bg-zinc-800/60">
                {(() => {
                  const fieldId = (suffix: string) => `supplier-option-${index}-${suffix}`
                  return (
                    <>
                <div className="flex items-center gap-2">
                  <span className="w-5 flex-shrink-0 text-xs font-bold text-gray-400">#{index + 1}</span>
                  <input id={fieldId('label')} name={fieldId('label')} className="input flex-1 text-xs py-1" autoComplete="off" placeholder={t('contact_option_label') || 'Option label'} value={option.label || ''} onChange={(event) => updateOption(index, { ...option, label: event.target.value })} />
                  {options.length > 1 ? <button type="button" onClick={() => removeOption(index)} className="rounded px-1.5 py-1 text-xs text-red-500 hover:text-red-700">{t('remove') || 'Remove'}</button> : null}
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div>
                    <label htmlFor={fieldId('name')} className="mb-0.5 block text-xs text-gray-400">{t('name') || 'Name'}</label>
                    <input id={fieldId('name')} name={fieldId('name')} className="input text-xs py-1" autoComplete="name" placeholder={t('contact_option_name') || 'Contact name'} value={option.name || ''} onChange={(event) => updateOption(index, { ...option, name: event.target.value })} />
                  </div>
                  <div>
                    <label htmlFor={fieldId('phone')} className="mb-0.5 block text-xs text-gray-400">{t('phone') || 'Phone'}</label>
                    <input id={fieldId('phone')} name={fieldId('phone')} className="input text-xs py-1" autoComplete="tel" inputMode="tel" placeholder={t('phone_number') || 'Phone number'} value={option.phone || ''} onChange={(event) => updateOption(index, { ...option, phone: formatPhoneInputElement(event.currentTarget) })} onKeyDown={(event) => handlePhoneInputKeyDown(event, (phone) => updateOption(index, { ...option, phone }))} onBeforeInput={(event) => handlePhoneInputBeforeInput(event, (phone) => updateOption(index, { ...option, phone }))} />
                  </div>
                </div>
                <div>
                  <label htmlFor={fieldId('email')} className="mb-0.5 block text-xs text-gray-400">{t('email') || 'Email'}</label>
                  <input id={fieldId('email')} name={fieldId('email')} className="input text-xs py-1" autoComplete="email" type="email" placeholder={t('contact_option_email') || 'Email address'} value={option.email || ''} onChange={(event) => updateOption(index, { ...option, email: event.target.value })} />
                </div>
                <div>
                  <label htmlFor={fieldId('address')} className="mb-0.5 block text-xs text-gray-400">{t('address') || 'Address'}</label>
                  <input id={fieldId('address')} name={fieldId('address')} className="input text-xs py-1" autoComplete="street-address" placeholder={t('supplier_option_address') || 'Office or pickup address'} value={option.address || ''} onChange={(event) => updateOption(index, { ...option, address: event.target.value })} />
                </div>
                    </>
                  )
                })()}
              </div>
            ))}
          </div>
        </div>
        <div>
          <label htmlFor="supplier-form-gender" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{t('gender') || 'Gender'}</label>
          <AppSelect
            id="supplier-form-gender"
            name="supplier_gender"
            value={form.gender || ''}
            onChange={(nextValue) => set('gender', nextValue)}
            ariaLabel={t('gender') || 'Gender'}
            className="w-full max-w-xs"
            buttonClassName="h-10 w-full"
            menuClassName="min-w-[10rem]"
            options={[
              { value: '', label: t('unspecified') || 'Unspecified' },
              { value: 'male', label: t('male') || 'Male' },
              { value: 'female', label: t('female') || 'Female' },
              { value: 'other', label: t('other') || 'Other' },
            ]}
          />
        </div>
        <div>
          <label htmlFor="supplier-form-notes" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{t('notes') || 'Notes'}</label>
          <textarea id="supplier-form-notes" name="supplier_notes" autoComplete="off" className="input resize-none" rows={2} value={form.notes || ''} onChange={(event) => set('notes', event.target.value)} />
        </div>

        {localError ? (
          <div className="ui-error">
            <Sentences text={localError} />
          </div>
        ) : null}

        <DuplicateFlagBanner matches={duplicateMatches} entityLabel="supplier" autoResolves onUseExisting={onUseExisting} t={t} />

        {/* Sticky footer, same pattern as ProductForm.tsx/FeeForm.tsx/
            CustomerFormModal.tsx's own fix. */}
        <div className="sticky bottom-0 -mx-5 -mb-5 flex gap-3 border-t border-gray-200 bg-white px-5 pb-5 pt-4 dark:border-gray-700 dark:bg-gray-800">
          <button className="btn-primary flex-1" onClick={handleSubmit} disabled={saving}>{saving ? (t('saving') || 'Saving...') : t('save')}</button>
        </div>
      </div>
      {confirmOpen ? (
        <ConfirmDialog
          t={t}
          title={supplier ? (t('edit_supplier') || 'Edit Supplier') : (t('add_supplier') || 'Add Supplier')}
          message={String(form.name || '').trim()}
          items={buildSupplierReviewItems()}
          // P4-2: a same-name match is never a choice for suppliers any more
          // (the server resolves it silently) -- this note is purely
          // informational, naming the record the save will actually land on.
          note={existingNameMatch
            ? (t('contact_duplicate_will_use_existing') || `This name matches an existing supplier. Saving will use "${existingNameMatch.name}" instead of creating a new one.`)
            : undefined}
          confirmLabel={supplier ? (t('save') || 'Save') : (t('add_supplier') || 'Add Supplier')}
          cancelLabel={t('cancel') || 'Cancel'}
          working={saving}
          workingLabel={t('saving') || 'Saving...'}
          onConfirm={commitSupplier}
          onClose={() => { if (!saving) setConfirmOpen(false) }}
        />
      ) : null}
    </Modal>
  )
}

function SuppliersTab({ t, notify, active = true, initialSearch, actionHost }: SuppliersTabProps) {
  const [pagerHost, setPagerHost] = useState<HTMLDivElement | null>(null)
  const { can, user, getPermissionTier, fmtUSD, fmtKHR, language, navigateTo } = useApp()
  // routes/contacts.ts 403s DELETE and POST /bulk-delete-jobs outright for
  // the Review Required tier rather than queueing them, so those controls
  // are withheld instead of rendered and then failing on click. Add stays
  // available (that tier may create directly) and edit stays available but
  // is narrowed server-side to the name column only -- see
  // utils/permissionActions.ts, where edit is 'limited' rather than
  // 'block'.
  // Add and Edit imply View (owner, 30 Sep 2026), so a role with either one
  // still reaches this tab; the Worker refuses POST/PUT without the matching
  // action, so the controls are withheld rather than rendered and 403'd.
  const contactWrite = contactWriteAccess(can)
  const { canAdd: canAddContact, canEdit: canEditContact } = contactWrite
  const canDeleteContact = can('contacts', 'delete')
  const canBulkDeleteContacts = can('contacts', 'bulk_delete')
  const canBulkContacts = can('contacts', 'bulk')
  const canBulkContactsRef = useRef(canBulkContacts)
  canBulkContactsRef.current = canBulkContacts
  // Import creates (Add) and updates (Edit) rows; the Worker decides per row, so offer it to a role that can do either.
  const canImportContacts = canBulkContacts && can('contacts', 'import') && (canAddContact || canEditContact)
  const canImportContactsRef = useRef(canImportContacts)
  canImportContactsRef.current = canImportContacts
  // Export is assembled client-side from already-loaded rows; gating it
  // enforces the stated policy (review-tier cannot export) and matches the
  // modeled 'contacts:export' action + the Products/Customers/Delivery tabs.
  const canExportContacts = can('contacts', 'export')
  const canRef = useRef(can)
  canRef.current = can
  const mayExport = () => canRef.current('contacts', 'export')

  const { syncChannel } = useSync()
  const loadRequestRef = useRef(0)
  const loadedOnceRef = useRef(false)
  const loadWatchdogRef = useRef<number | null>(null)
  const loadPromiseRef = useRef<Promise<void> | null>(null)
  const saveInFlightRef = useRef(false)

  // D6 rename gate: a promise the save flow awaits while the shared
  // before->after dialog asks what happens to attached rows.
  const [renameRequest, setRenameRequest] = useState<RenameCascadeRequest | null>(null)
  const renameResolveRef = useRef<((choice: RenameCascadeChoice) => void) | null>(null)
  const askRenameChoice = (request: RenameCascadeRequest) => new Promise<RenameCascadeChoice>((resolve) => {
    renameResolveRef.current = resolve
    setRenameRequest(request)
  })
  const handleRenameChoice = (choice: RenameCascadeChoice) => {
    setRenameRequest(null)
    const resolve = renameResolveRef.current
    renameResolveRef.current = null
    resolve?.(choice)
  }
  const deleteInFlightRef = useRef(false)
  const bulkDeleteInFlightRef = useRef(false)
  const isKhmer = /[\u1780-\u17FF]/.test(t('cancel') || '')
  const tr = useCallback((key: string, fallbackEn: string, fallbackKm = fallbackEn): string => {
    const value = typeof t === 'function' ? t(key) : null
    if (value && value !== key) return value
    return isKhmer ? fallbackKm : fallbackEn
  }, [isKhmer, t])
  const { askToConfirm, confirmDialog } = useConfirmDialog(t)
  const [suppliers, setSuppliers] = useState<SupplierRow[]>([])
  const [search, setSearch] = useState('')
  const appliedInitialSearchRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!initialSearch || initialSearch === appliedInitialSearchRef.current) return
    appliedInitialSearchRef.current = initialSearch
    setSearch(initialSearch)
    setSection('directory')
  }, [initialSearch])
  const [modal, setModal] = useState<ContactModal>(null)
  const [section, setSection] = useState<SupplierSection>('directory')
  const [selected, setSelected] = useState<SupplierRow | null>(null)
  // The open form keeps the operator's edits (its state seeds once), but the
  // version it sends follows the list: a reload -- the 409 handler's, or a
  // broadcast's -- re-seeds `selected`, so the next save press carries the
  // version that won instead of the one this screen opened with.
  useEffect(() => {
    if (!selected) return
    const fresh = suppliers.find((row) => Number(row.id) === Number(selected.id))
    if (fresh && fresh.updated_at !== selected.updated_at) setSelected(fresh)
  }, [suppliers]) // eslint-disable-line react-hooks/exhaustive-deps -- list reloads only
  const [loading, setLoading] = useState(true)
  // Y1: true while ANY load is in flight (incl. silent search refetches)
  // so an empty list can say Searching... instead of a false empty state.
  const [refreshing, setRefreshing] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [bulkActionBusy, setBulkActionBusy] = useState(false)
  const [yearFilter, setYearFilter] = useState('all')
  const [monthFilter, setMonthFilter] = useState('all')
  const [genderPicks, setGenderPicks] = useState<string[]>([])
  const [sortDirection, setSortDirection] = useState<SortDirection>('desc')
  const [groupMode, setGroupMode] = useState<SupplierGroupMode>('time')
  // Server paging state -- see supplierQuery below (Part-77 parity finding).
  const [supplierPage, setSupplierPage] = useState(1)
  const [supplierPageSize, setSupplierPageSize] = useState(DEFAULT_PAGE_SIZE)
  const [supplierTotal, setSupplierTotal] = useState(0)
  const [availableYears, setAvailableYears] = useState<string[]>([])
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(() => new Set())
  const [historyReady, setHistoryReady] = useState(false)
  // Y1: same shared 180ms debounce as the other list pages (was only
  // useDeferredValue -- every keystroke could fire its own server query).
  const deferredSearch = useDebouncedValue(search, 180)
  const syncChannelName = String(syncChannel?.channel || '')
  const syncChannelTs = Number(syncChannel?.ts || 0)
  const actionHistory = useActionHistory({ limit: 3, notify, enabled: historyReady, user })
  const supplierQuery = useMemo(() => ({
    search: deferredSearch.trim() || undefined,
    year: yearFilter !== 'all' ? yearFilter : undefined,
    month: yearFilter !== 'all' && monthFilter !== 'all' ? monthFilter : undefined,
    gender: picksParam(genderPicks),
    // Server-side ORDER BY + paging (Part-77 parity finding): the shared
    // contacts list handler has supported sort/dir/page/pageSize since the
    // CustomersTab wiring; this tab used to fetch every row unpaged and
    // only reorder client-side, which stops being honest the moment the
    // list outgrows one fetch. Alphabet grouping reads best A→Z regardless
    // of the date-sort toggle, matching the client section builder.
    sort: groupMode === 'alphabet' ? 'name' : 'created',
    dir: groupMode === 'alphabet' ? 'asc' : sortDirection,
    page: supplierPage,
    pageSize: supplierPageSize,
  }), [deferredSearch, genderPicks, groupMode, monthFilter, sortDirection, supplierPage, supplierPageSize, yearFilter])
  // A search/filter/sort change re-scopes the whole result set -- start
  // back at page 1 (the sibling resets on sort; filters are included here
  // deliberately so a filter applied from page 3 can't land on an empty
  // page).
  useEffect(() => { setSupplierPage(1) }, [deferredSearch, genderPicks, groupMode, monthFilter, sortDirection, yearFilter])
  const supplierTotalPages = Math.max(1, Math.ceil(Math.max(0, Number(supplierTotal || 0)) / Math.max(1, Number(supplierPageSize || 1))))
  // Same self-heal as CustomersTab/Products/Inventory (see the CustomersTab
  // comment): the server clamps `page` to [1, 100000], not to the query's
  // real totalPages, so deleting the last rows of a later page would strand
  // the view on an empty page.
  useEffect(() => {
    if (supplierPage > supplierTotalPages) setSupplierPage(supplierTotalPages)
  }, [supplierPage, supplierTotalPages])

  // Search, date, and gender are server-side before paging. Do not narrow
  // the current page again in the browser; doing so makes valid rows on other
  // pages unreachable and can contradict the FTS match set.
  const timeMode = useMemo(() => getTimeGroupingMode(yearFilter, monthFilter), [monthFilter, yearFilter])
  const filteredSections = useMemo(() => (
    groupMode === 'alphabet'
      ? buildAlphabetActionSections(suppliers, {
        getName: (supplier) => supplier?.name,
        getItemId: (supplier) => Number(supplier?.id),
        sortDirection: 'asc',
      })
      : buildTimeActionSections(suppliers, {
        getDate: (supplier) => supplier?.created_at,
        getItemId: (supplier) => Number(supplier?.id),
        year: 'all',
        month: 'all',
        timeMode,
        groupMode: 'time',
        sortDirection,
      })
  ), [groupMode, sortDirection, suppliers, timeMode])

  useEffect(() => {
    setCollapsedSections((current) => new Set([...current].filter((id) => filteredSections.some((section) => section.id === id))))
  }, [filteredSections])

  const visibleSuppliers = useMemo(
    () => filteredSections.flatMap((section) => section.items),
    [filteredSections],
  )
  const displayRows = useMemo<SupplierDisplayRow[]>(
    () => filteredSections.flatMap((section) => {
      const collapsed = collapsedSections.has(section.id)
      return [
        { __kind: 'section', section, collapsed },
        ...(!collapsed ? section.items : []),
      ] as SupplierDisplayRow[]
    }),
    [collapsedSections, filteredSections],
  )

  const contactSelection = useContactSelection(visibleSuppliers)
  const { setSelectedIds, getRowLongPressState } = contactSelection
  const selectedIds = canBulkContacts ? contactSelection.selectedIds : new Set<number>()
  const selectionModeActive = canBulkContacts && contactSelection.selectionModeActive
  const toggleOne = (id: unknown) => {
    if (!canBulkContactsRef.current) return
    contactSelection.toggleOne(id)
  }
  const selectAllProp = {
    ...contactSelection.selectAllProp,
    onChange: (checked: boolean) => {
      if (!canBulkContactsRef.current) return
      contactSelection.selectAllProp.onChange(checked)
    },
  }
  useEffect(() => {
    if (canImportContacts) return
    setSelectedIds((current) => current.size ? new Set<number>() : current)
    setModal((current) => current === 'import' ? null : current)
  }, [canImportContacts, setSelectedIds])
  const [exportOpen, setExportOpen] = useState(false)
  useEffect(() => { setExportOpen(false) }, [canExportContacts, user?.id])
  // 11.1/11.2 (B6): in select mode a cell click toggles the row; out of it
  // the cell keeps opening the detail panel (long-press enters the mode).
  const handleContactCellClick = (supplier: SupplierRow) => {
    if (selectionModeActive) {
      toggleOne(supplier.id)
      return
    }
    setSelected(supplier)
    setModal('detail')
  }
  // 'Company' dropped from the table column set per explicit user
  // direction -- still stored/editable on the record (form, detail panel,
  // XLSX export) and still searchable via the filter box, just no longer
  // its own always-visible column.
  const supplierColumns = [t('name') || 'Name', t('phone') || 'Phone', t('email') || 'Email', t('contact_person') || 'Contact', t('gender') || 'Gender', t('col_added') || 'Added']
  const contactFilterSections = useMemo(() => ([
    {
      id: 'sort',
      label: tr('sort', 'Sort'),
      searchable: true,
      options: [
        { id: 'sort-desc', label: tr('newest_first', 'Newest first'), active: sortDirection === 'desc', onClick: () => setSortDirection('desc') },
        { id: 'sort-asc', label: tr('oldest_first', 'Oldest first'), active: sortDirection === 'asc', onClick: () => setSortDirection('asc') },
        ...buildPeriodFilterOptions({
          yearFilter, setYearFilter, monthFilter, setMonthFilter, availableYears,
          allTimeLabel: tr('all_time', 'All time'), language,
        }),
      ],
    },
    {
      id: 'group',
      label: tr('sort_by', 'Sort by'),
      options: [
        { id: 'group-time', label: tr('date', 'Date'), active: groupMode === 'time', onClick: () => setGroupMode('time') },
        { id: 'group-alphabet', label: 'A-Z / ខ្មែរ', active: groupMode === 'alphabet', onClick: () => setGroupMode('alphabet') },
      ],
    },
    {
      id: 'gender',
      label: tr('gender', 'Gender'),
      multiple: true,
      options: [
        { id: 'gender-all', label: tr('all', 'All'), active: !genderPicks.length, onClick: () => setGenderPicks([]) },
        ...([['male', 'Male'], ['female', 'Female'], ['other', 'Other'], ['unspecified', 'Unspecified']] as const).map(([value, fallback]) => (
          { id: `gender-${value}`, label: tr(value, fallback), active: genderPicks.includes(value), onClick: () => setGenderPicks((current) => togglePick(current, value)) }
        )),
      ],
    },

  ]), [availableYears, genderPicks, groupMode, language, monthFilter, sortDirection, tr, yearFilter])
  const activeFilterCount = countActiveFlags([yearFilter !== 'all', monthFilter !== 'all', sortDirection !== 'desc', groupMode !== 'time', genderPicks.length > 0])
  const toggleSectionCollapsed = (sectionId: string) => setCollapsedSections((current) => {
    const next = new Set(current)
    if (next.has(sectionId)) next.delete(sectionId)
    else next.add(sectionId)
    return next
  })
  const isSectionFullySelected = (ids: Array<number | string> = []) => ids.length > 0 && ids.every((id) => selectedIds.has(Number(id)))
  const isSectionPartiallySelected = (ids: Array<number | string> = []) => ids.some((id) => selectedIds.has(Number(id))) && !isSectionFullySelected(ids)
  const toggleSectionSelection = (ids: Array<number | string>, checked: boolean) => {
    if (!canBulkContactsRef.current) return
    ids.forEach((id) => {
      const numericId = Number(id)
      const isSelected = selectedIds.has(numericId)
      if ((checked && !isSelected) || (!checked && isSelected)) toggleOne(numericId)
    })
  }

  const buildSupplierPayload = useCallback((supplier: Partial<SupplierRow> = {}): SupplierPayload => ({
    name: supplier.name || '',
    phone: supplier.phone || '',
    email: supplier.email || '',
    company: supplier.company || '',
    contact_person: supplier.contact_person || '',
    address: supplier.address || '',
    notes: supplier.notes || '',
    gender: supplier.gender || '',
    userId: user?.id,
    userName: user?.name,
    __rename_cascade: 'carry',
  }), [user?.id, user?.name])

  const runSupplierMutation = useCallback(async (loader: () => unknown | Promise<unknown>, label: string): Promise<SupplierMutationResult> => {
    try {
      return await withLoaderTimeout(loader, label, SUPPLIER_MUTATION_TIMEOUT_MS) as SupplierMutationResult
    } catch (error) {
      // Every delete (button, bulk, undo of an add, redo of a delete) passes here.
      throw localizeContactHistoryRefusal(error, (key, fallback) => tr(key, fallback), 'supplier_has_history')
    }
  }, [tr])

  const clearLoadWatchdog = useCallback(() => {
    if (loadWatchdogRef.current != null) {
      window.clearTimeout(loadWatchdogRef.current)
      loadWatchdogRef.current = null
    }
  }, [])

  const load = useCallback(async ({ silent = false, label = 'Suppliers' }: { silent?: boolean, label?: string } = {}): Promise<void> => {
    if (loadPromiseRef.current) return loadPromiseRef.current
    const requestId = beginTrackedRequest(loadRequestRef)
    const promise = (async () => {
      clearLoadWatchdog()
      setRefreshing(true)
      if (!silent || !loadedOnceRef.current) {
        setLoading(true)
        setLoadError('')
        loadWatchdogRef.current = window.setTimeout(() => {
          if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
          setLoadError(tr('suppliers_load_slow', 'Suppliers are taking longer than expected. Tap Retry or revisit the page in a moment.'))
        }, 15000)
      }
      try {
        const data = await withLoaderTimeout(() => getSupplierApi().getSuppliers(supplierQuery), label, 20000)
        if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
        const rows = normalizeSupplierRows(data)
        setSuppliers(rows)
        // Paged response envelope ({items,total,page,pageSize}) -- same
        // extraction the Customers sibling does; a bare-array response
        // (older cache shapes) falls back to the row count.
        const payload = data && typeof data === 'object' && !Array.isArray(data)
          ? data as { total?: unknown; page?: unknown; pageSize?: unknown; availableYears?: unknown }
          : null
        setSupplierTotal(Number(payload?.total || rows.length || 0))
        if (payload) {
          setSupplierPage(Number(payload.page || supplierPage) || 1)
          setSupplierPageSize(Number(payload.pageSize || supplierPageSize) || supplierPageSize)
          const years = Array.isArray(payload.availableYears)
            ? payload.availableYears.map((value) => String(value)).filter((value) => /^\d{4}$/.test(value))
            : getAvailableYears(rows, (supplier) => supplier?.created_at)
          setAvailableYears(years)
        } else {
          setAvailableYears(getAvailableYears(rows, (supplier) => supplier?.created_at))
        }
        loadedOnceRef.current = true
        setLoadError('')
      } catch (error: unknown) {
        if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
        const message = getErrorMessage(error, 'Failed to load suppliers')
        if (!loadedOnceRef.current) {
          setLoadError(message)
          notify(message, 'error')
        } else {
          const refreshMessage = tr('suppliers_refresh_failed', 'Not refreshed. Showing last loaded.')
          setLoadError((current) => current || refreshMessage)
          notify(refreshMessage, 'warning')
        }
      } finally {
        clearLoadWatchdog()
        if (!isTrackedRequestCurrent(loadRequestRef, requestId)) return
        setLoading(false)
        setRefreshing(false)
      }
    })()
    const wrappedPromise = promise.finally(() => {
      if (loadPromiseRef.current === wrappedPromise) {
        loadPromiseRef.current = null
      }
    })
    loadPromiseRef.current = wrappedPromise
    return wrappedPromise
  }, [clearLoadWatchdog, notify, supplierPage, supplierPageSize, supplierQuery, tr])

  useEffect(() => {
    if (!active) {
      setHistoryReady(false)
      clearLoadWatchdog()
      invalidateTrackedRequest(loadRequestRef)
      loadPromiseRef.current = null
      setLoading(false)
      return undefined
    }
    load({ silent: loadedOnceRef.current })
    return () => {
      clearLoadWatchdog()
      invalidateTrackedRequest(loadRequestRef)
      loadPromiseRef.current = null
    }
  }, [active, clearLoadWatchdog, load])
  useEffect(() => {
    if (!active) {
      setHistoryReady(false)
      return undefined
    }
    if (!loadedOnceRef.current || loading) return undefined
    setHistoryReady(true)
    return undefined
  }, [active, loading])
  useEffect(() => {
    if (!active || syncChannelName !== 'suppliers') return
    load({ silent: true, label: 'Suppliers refresh' })
  }, [active, load, syncChannelName, syncChannelTs])

  const handleSave = async (form: SupplierPayload, untouched: UntouchedPhoneFields = ALL_PHONE_FIELDS_SENT) => {
    if (!beginSingleAction(saveInFlightRef)) return
    if (!String(form.name || '').trim()) {
      finishSingleAction(saveInFlightRef)
      return notify(t('name_required') || 'Name required', 'error')
    }
    try {
      const existingSnapshot = selected ? cloneHistorySnapshot(selected) : null
      const payload: Record<string, unknown> = { ...form, ...(selected ? { updated_at: selected.updated_at } : {}), userId: user?.id, userName: user?.name }
      // D6: renaming a supplier previews the products/batches carrying the
      // old free-text name and asks -- carry them to the new name, keep a
      // copy (a fresh supplier, the old keeps its rows), or cancel.
      let renameCopy = false
      const oldSupplierName = selected ? String(selected.name || '').trim() : ''
      const newSupplierName = String(form.name || '').trim()
      if (selected && oldSupplierName && oldSupplierName.toLowerCase() !== newSupplierName.toLowerCase()) {
        try {
          const impact = await getRenameImpact('supplier', oldSupplierName, newSupplierName)
          if (impact.target_exists) {
            notify(tr('contact_name_exists', '"{name}" already exists. Choose in Conflicts which to keep.', '«{name}» មានរួចហើយ។ ជ្រើសក្នុងទំនាស់ទិន្នន័យ ថាត្រូវទុកមួយណា។').replace('{name}', () => newSupplierName), 'warning')
            return
          }
          const choice = await askRenameChoice({ kind: 'supplier', from: oldSupplierName, to: newSupplierName, impact, choices: ['carry', 'only', 'copy'] })
          if (choice === 'cancel') { finishSingleAction(saveInFlightRef); return }
          if (choice === 'carry') payload.__rename_cascade = 'carry'
          if (choice === 'only') payload.__rename_cascade = 'record_only'
          if (choice === 'copy') renameCopy = true
        } catch (previewError) {
          notify(getErrorMessage(previewError, 'Could not verify linked supplier records. Nothing was changed.'), 'error')
          return
        }
      }
      const useUpdate = Boolean(selected) && !renameCopy
      const result = useUpdate
        ? await runSupplierMutation(() => getSupplierApi().updateSupplier((selected as { id: number | string }).id, withoutUntouchedPhoneFields(payload, untouched)), 'Update supplier')
        : await runSupplierMutation(() => getSupplierApi().createSupplier(payload), 'Create supplier')
      if (result?.success === false) {
        notify(result.error || 'Failed', 'error')
        return
      }
      // The save landed on a same-name supplier. A merge has no undo, and undoing an "add" would delete the supplier that was
      // already there, so nothing is put into history.
      const folded = supplierFoldNotice(result, tr)
      if (folded) {
        // no history entry
      } else if (useUpdate && existingSnapshot) {
        const nextSnapshot = cloneHistorySnapshot({ ...existingSnapshot, ...payload, id: (selected as { id: number | string }).id })
        const undoBlocked = undoNeedsHiddenPhone(existingSnapshot, untouched) || undoNeedsHiddenValue(existingSnapshot, nextSnapshot)
        actionHistory.pushAction({
          label: `Edit supplier ${existingSnapshot.name || nextSnapshot.name || ''}`.trim(),
          undoRefused: undoBlocked,
          undo: undoBlocked ? () => { throw new Error(tr('contact_undo_phone_hidden', UNDO_PHONE_HIDDEN_FALLBACK)) } : async () => {
            const restoreResult = await runSupplierMutation(
              () => getSupplierApi().updateSupplier(existingSnapshot.id, withoutUntouchedPhoneFields(buildSupplierPayload(existingSnapshot), untouched)),
              'Undo supplier edit',
            )
            if (restoreResult?.success === false) throw new Error(restoreResult.error || 'Failed to restore supplier')
            await load({ silent: true, label: 'Suppliers undo edit' })
          },
          redo: async () => {
            const redoResult = await runSupplierMutation(
              () => getSupplierApi().updateSupplier(nextSnapshot.id, withoutUntouchedPhoneFields(buildSupplierPayload(nextSnapshot), untouched)),
              'Redo supplier edit',
            )
            if (redoResult?.success === false) throw new Error(redoResult.error || 'Failed to reapply supplier changes')
            await load({ silent: true, label: 'Suppliers redo edit' })
          },
        })
      } else {
        let createdSupplierId = extractHistoryResultId(result)
        const createdSnapshot = cloneHistorySnapshot({ ...(payload as Partial<SupplierRow>), id: createdSupplierId })
        if (createdSupplierId > 0) {
          actionHistory.pushAction({
            label: `Add supplier ${createdSnapshot.name || ''}`.trim(),
            undo: async () => {
              if (createdSupplierId <= 0) return
              await runSupplierMutation(() => getSupplierApi().deleteSupplier(createdSupplierId), 'Undo supplier create')
              await load({ silent: true, label: 'Suppliers undo create' })
            },
            redo: async () => {
              const recreateResult = await runSupplierMutation(
                () => getSupplierApi().createSupplier({ ...buildSupplierPayload(createdSnapshot), isUndoRestore: true }),
                'Redo supplier create',
              )
              if (recreateResult?.success === false) throw new Error(recreateResult.error || 'Failed to recreate supplier')
              createdSupplierId = supplierFoldNotice(recreateResult, tr) ? 0 : extractHistoryResultId(recreateResult)
              await load({ silent: true, label: 'Suppliers redo create' })
            },
          })
        }
      }
      // Part 157: same partial-save signal CustomersTab handles -- see
      // routes/contacts.ts's PUT handler.
      if (selected && (result as { partial?: boolean } | null)?.partial) {
        const partialNotice = t('contact_partial_update_notice') || 'Only the name was saved -- your other changes need Full Access to Contacts.'
        notify(folded ? `${folded} ${partialNotice}` : partialNotice, 'warning')
      } else {
        notify(folded || (selected ? (t('supplier_updated') || 'Updated') : (t('supplier_added') || 'Added')))
      }
      setModal(null)
      setSelected(null)
      // P4-4b item 6 (parity): patch the edited row in place instead of the
      // full load() -- same "patch only when the target position is
      // already known" rule CustomersTab.tsx's handleSave uses. `useUpdate`
      // (not just `selected`) gates this: a rename-copy keeps `selected`
      // truthy but the write created a DIFFERENT new row than the one
      // selected, so that path (like every create) still needs the full
      // load() to find where the new row landed on the server-sorted/
      // paginated list.
      if (useUpdate && !folded && result && typeof result === 'object') {
        const patched = patchSupplierRow(suppliers, (selected as { id: number | string }).id, result as Record<string, unknown>)
        if (patched) {
          setSuppliers(patched)
        } else {
          await load({ silent: true, label: 'Suppliers after save' })
        }
      } else {
        await load({ silent: true, label: 'Suppliers after save' })
      }
      return { success: true }
    } catch (error: unknown) {
      const duplicateCheck = readContactDuplicateDecisionError(error)
      if (duplicateCheck) return { duplicateDecisionRequired: duplicateCheck }
      // A refused version: refresh the list so the row, and the form it
      // reopens with, carry the version that won instead of replaying the
      // one this screen loaded with.
      if (isWriteConflictError(error)) void load({ silent: true, label: 'Suppliers conflict reload' })
      notify(getErrorMessage(error, 'Failed'), 'error')
      return { success: false }
    } finally {
      finishSingleAction(saveInFlightRef)
    }
  }

  const handleUseExisting = async (match: ContactDuplicateMatch) => {
    try {
      const data = await withLoaderTimeout(
        () => getSupplierApi().getSuppliers({ ids: [String(match.id)] }),
        'Load existing supplier',
        12000,
      )
      const existing = normalizeSupplierRows(data).find((supplier) => Number(supplier.id) === Number(match.id))
      if (!existing) throw new Error('The existing supplier could not be loaded')
      setSelected(existing)
      setModal('detail')
      resolveContactDuplicateSyncError(match)
    } catch (error) {
      notify(getErrorMessage(error, t('contact_duplicate_existing_load_failed') || 'Could not load the existing record. Try again.'), 'error')
    }
  }

  const handleDelete = async (supplier: SupplierRow) => {
    if (!beginSingleAction(deleteInFlightRef)) return
    if (!(await askToConfirm({
      title: tr('confirm_delete_supplier', 'Delete supplier?'),
      message: supplier.name,
      confirmLabel: tr('delete', 'Delete'),
      danger: true,
    }))) {
      finishSingleAction(deleteInFlightRef)
      return
    }
    try {
      const snapshot = cloneHistorySnapshot(supplier)
      await runSupplierMutation(() => getSupplierApi().deleteSupplier(supplier.id, supplier.updated_at), 'Delete supplier')
      let restoredSupplierId = 0
      actionHistory.pushAction({
        label: `Delete supplier ${snapshot.name || ''}`.trim(),
        undo: async () => {
          const restoreResult = await runSupplierMutation(
            () => getSupplierApi().createSupplier({ ...buildSupplierPayload(snapshot), isUndoRestore: true }),
            'Undo supplier delete',
          )
          if (restoreResult?.success === false) throw new Error(restoreResult.error || 'Failed to restore supplier')
          // -1: a same-name supplier is already there, so there is nothing of ours to delete again.
          restoredSupplierId = supplierFoldNotice(restoreResult, tr) ? -1 : extractHistoryResultId(restoreResult)
          await load({ silent: true, label: 'Suppliers undo delete' })
        },
        redo: async () => {
          const targetId = restoredSupplierId || Number(snapshot.id || 0)
          if (targetId <= 0) return
          await runSupplierMutation(() => getSupplierApi().deleteSupplier(targetId), 'Redo supplier delete')
          await load({ silent: true, label: 'Suppliers redo delete' })
        },
      })
      notify(t('supplier_deleted') || 'Deleted')
      setModal(null)
      setSelected(null)
      await load({ silent: true, label: 'Suppliers after delete' })
    } catch (error: unknown) {
      notify(getErrorMessage(error, 'Failed'), 'error')
    } finally {
      finishSingleAction(deleteInFlightRef)
    }
  }

  const handleBulkDelete = async () => {
    if (!canBulkContactsRef.current || !selectedIds.size || !beginSingleAction(bulkDeleteInFlightRef, { blocked: bulkActionBusy })) return
    if (!(await askToConfirm({
      title: tr('confirm_delete_suppliers', 'Delete selected suppliers?'),
      items: [{ label: tr('selected', 'Selected'), value: selectedIds.size }],
      confirmLabel: tr('delete', 'Delete'),
      danger: true,
    }))) {
      finishSingleAction(bulkDeleteInFlightRef)
      return
    }
    const ids = [...selectedIds]
    const snapshots = buildSelectedSnapshots(suppliers, ids)
    const snapshotById = new Map(snapshots.map((row) => [Number(row.id), row]))
    const failedIds: number[] = []
    setBulkActionBusy(true)
    try {
      const deleteRun = await runConcurrentTasks(ids, async (id: number) => {
        await runSupplierMutation(() => getSupplierApi().deleteSupplier(id, snapshotById.get(Number(id))?.updated_at as string | null | undefined), 'Bulk delete suppliers')
        return Number(id)
      })
      const deletedCount = deleteRun.successes.length
      failedIds.push(...deleteRun.failures.map((entry) => Number(entry.item)).filter((id) => Number.isFinite(id)))
      setSelectedIds(new Set(failedIds))
      await load({ silent: true, label: 'Suppliers refresh after delete' })
      const failedIdSet = new Set(failedIds)
      const deletedSnapshots = snapshots.filter((snapshot) => !failedIdSet.has(Number(snapshot?.id || 0)))
      if (deletedCount > 0 && deletedSnapshots.length) {
        let restoredEntries: Array<{ restoredId: number }> = []
        actionHistory.pushAction({
          label: `Delete ${deletedCount} supplier${deletedCount === 1 ? '' : 's'}`,
          undo: async () => {
            if (!canBulkContactsRef.current) throw new Error(t('no_permission') || 'No permission')
            const restoreRun = await runConcurrentTasks(deletedSnapshots, async (snapshot: SupplierRow) => {
              const result = await runSupplierMutation(() => getSupplierApi().createSupplier({
                name: snapshot.name || '',
                phone: snapshot.phone || '',
                email: snapshot.email || '',
                company: snapshot.company || '',
                contact_person: snapshot.contact_person || '',
                address: snapshot.address || '',
                notes: snapshot.notes || '',
                userId: user?.id,
                userName: user?.name,
                isUndoRestore: true,
              }), 'Restore deleted suppliers')
              return { restoredId: supplierFoldNotice(result, tr) ? 0 : Number(result?.id || result?.data?.id || 0) }
            })
            if (restoreRun.failures.length) throw (restoreRun.failures[0]?.error || new Error('Failed to restore supplier'))
            restoredEntries = restoreRun.successes.map((entry) => entry.value as { restoredId: number })
            await load({ silent: true, label: 'Suppliers restore deleted' })
          },
          redo: async () => {
            if (!canBulkContactsRef.current) throw new Error(t('no_permission') || 'No permission')
            const idsToDelete = restoredEntries.map((entry) => Number(entry.restoredId || 0)).filter((id) => id > 0)
            const redoRun = await runConcurrentTasks(idsToDelete, async (id: number) => (
              runSupplierMutation(() => getSupplierApi().deleteSupplier(id), 'Redo bulk supplier delete')
            ))
            if (redoRun.failures.length) throw (redoRun.failures[0]?.error || new Error('Failed to re-delete supplier'))
            await load({ silent: true, label: 'Suppliers redo delete' })
          },
        })
      }
      const keptNames = deleteRun.failures.filter((entry) => isContactHistoryRefusal(entry.error)).map((entry) => String(snapshotById.get(Number(entry.item))?.name || `#${entry.item}`))
      if (keptNames.length) {
        notify(contactBulkKeptMessage((key, fallback) => tr(key, fallback), deletedCount, failedIds.length, keptNames), 'warning')
      } else if (failedIds.length) {
        notify(tr('delivery_contacts_bulk_partial', 'Deleted {deleted}, {failed} not deleted.').replace('{deleted}', String(deletedCount)).replace('{failed}', String(failedIds.length)), 'warning')
      } else {
        notify(`${deletedCount} ${t('deleted') || 'deleted'}`)
      }
    } finally {
      finishSingleAction(bulkDeleteInFlightRef)
      setBulkActionBusy(false)
    }
  }

  // Three sections on one level: the directory and the two supplier ledgers.
  const sectionChips: Array<{ key: SupplierSection; label: string; icon: typeof List }> = [
    { key: 'directory', label: tr('supplier_directory', 'Directory', 'បញ្ជីអ្នកផ្គត់ផ្គង់'), icon: List },
    { key: 'stock_in', label: tr('stock_in_invoices', 'Stock-In Invoices', 'វិក្កយបត្រស្តុកចូល'), icon: PackageOpen },
    { key: 'ap', label: tr('supplier_bills', 'Supplier bills', 'វិក្កយបត្រជំពាក់'), icon: Receipt },
  ]
  const sectionTabs = (
    <ChipRail label={tr('sections', 'Sections')}>
      {sectionChips.map((chip) => {
        const Icon = chip.icon
        return (
          <RailChip key={chip.key} selected={section === chip.key} onClick={() => setSection(chip.key)} icon={<Icon className="h-3.5 w-3.5" />}>
            {chip.label}
          </RailChip>
        )
      })}
    </ChipRail>
  )
  const supplierExportRows = (rows: SupplierRow[]) => rows.map((supplier) => {
    const gender = String(supplier.gender || '').toLowerCase()
    const options = parseStoredContactOptions(supplier.address, { legacyField: 'address' })
    const primaryOption = getPrimaryContactOption(options, {
      fallback: { name: supplier.contact_person || '', phone: supplier.phone || '', email: supplier.email || '', address: '' },
    })
    return {
      Name: supplier.name || '',
      Phone: primaryOption.phone || supplier.phone || '',
      Email: primaryOption.email || supplier.email || '',
      Company: supplier.company || '',
      ContactPerson: primaryOption.name || supplier.contact_person || '',
      Address: primaryOption.address || '',
      ContactOptions: buildContactOptionSummary(options),
      Gender: ['male', 'female', 'other'].includes(gender) ? tr(gender, gender) : supplier.gender || '',
      Notes: supplier.notes || '',
      Created: supplier.created_at ? fmtDateTime24(supplier.created_at) : '',
    }
  })

  const readSupplierExport = async ({ signal, onProgress }: ExportRequest) => {
    try {
      const { sort, dir, page, pageSize, ...filters } = supplierQuery
      const answer = await (await loadContactReadTransportModule()).getContactExport('suppliers', filters, { sort, dir }, { signal, onProgress })
      return {
        ...answer,
        rows: supplierExportRows(answer.rows as SupplierRow[]),
        stillCurrent: () => {
          if (answer.stillCurrent()) return true
          notify(tr('export_stopped', 'Export stopped. No file was saved.'), 'error')
          return false
        },
      }
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'export_unavailable') throw new Error(tr('export_not_available', 'Export is not available yet.'))
      if ((error as { name?: unknown } | null)?.name === 'AbortError') throw new Error('')
      throw error
    }
  }

  const exportSources = (): ExportSource[] => {
    const searched = deferredSearch.trim()
    const picked = [
      searched ? `"${searched}"` : '',
      genderPicks.map((value) => (value === 'unspecified' ? tr('no_gender', 'No gender') : tr(value, value))).join(', '),
      yearFilter === 'all' ? '' : monthFilter === 'all' ? yearFilter : `${monthFilter.padStart(2, '0')}/${yearFilter}`,
    ].filter(Boolean)
    const ticked = suppliers.filter((supplier) => selectedIds.has(Number(supplier.id)))
    return [
      {
        id: 'matching',
        label: tr('export_all_matching', 'All matching'),
        detail: picked.join(' · '),
        count: refreshing || loadError || search !== deferredSearch ? null : supplierTotal,
        fileName: picked.length ? 'suppliers-filtered' : 'suppliers',
        load: readSupplierExport,
      },
      // A ticked row this page does not hold cannot be written, so the file is refused rather than cut.
      ...(selectedIds.size ? [{
        id: 'selected',
        label: tr('selected', 'Selected'),
        count: ticked.length,
        fileName: 'suppliers-selected',
        load: async () => ({ rows: supplierExportRows(ticked), total: selectedIds.size, stopped: ticked.length < selectedIds.size }),
      }] : []),
    ]
  }

  const pageActions = contactPageActions({
    manageLabel: tr('manage', 'Manage', 'គ្រប់គ្រង'),
    add: canAddContact ? { label: tr('add_supplier', 'Add Supplier', 'បន្ថែមអ្នកផ្គត់ផ្គង់'), short: tr('add', 'Add', 'បន្ថែម'), onClick: () => { setSelected(null); setModal('form') } } : null,
    manageItems: ([
            ...(canImportContacts ? [{ label: tr('import_contacts', 'Import', 'នាំចូល'), onClick: () => { if (!canImportContactsRef.current) return; setModal('import') }, color: 'blue' as const, icon: <Download className="h-4 w-4 shrink-0" /> }] : []),
            ...(canExportContacts ? [{
              label: tr('export', 'Export', 'នាំចេញ'),
              color: 'green',
              icon: <Upload className="h-4 w-4 shrink-0" />,
              onClick: () => { if (mayExport()) setExportOpen(true) },
            }] : []),
          ] as PortalMenuItem[]),
  })

  return (
    <div className="flex flex-col gap-3">
      {section !== 'directory' ? (
        <Suspense fallback={<>{sectionTabs}<div className="py-6 text-center text-sm text-gray-400">{tr('loading', 'Loading...', 'កំពុងផ្ទុក...')}</div></>}>
          <SupplierInvoicesSection t={t} view={section} leading={sectionTabs} onSupplier={(name) => { setSection('directory'); setSearch(name); setYearFilter('all'); setMonthFilter('all'); setGenderPicks([]) }} />
        </Suspense>
      ) : (
      <>
      <ContactToolbar
        tabs={sectionTabs}
        history={<ActionHistoryBar history={actionHistory as unknown as ActionHistoryBarHistory} t={t} className="shrink-0" showLabel />}
        actions={pageActions}
        actionHost={actionHost}
        pagerRef={setPagerHost}
        search={(
          <SearchInput
            id="supplier-search"
            name="supplier_search"
            value={search}
            onChange={setSearch}
            placeholder={t('search_suppliers_placeholder') || `${t('search') || 'Search'} suppliers`}
            className="block w-full"
          />
        )}
      >
          {loadError ? (
            <button
              type="button"
              className="btn-secondary whitespace-nowrap text-sm text-amber-700 dark:text-amber-300"
              onClick={() => load({ silent: false, label: 'Suppliers retry' })}
            >
              {tr('retry', 'Retry')}
            </button>
          ) : null}
          {canBulkContacts && selectedIds.size > 0 && canBulkDeleteContacts ? (
            <button
              className="btn-secondary whitespace-nowrap text-sm text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20 disabled:cursor-not-allowed disabled:opacity-60"
              onClick={handleBulkDelete}
              disabled={bulkActionBusy}
            >
              {tr('delete_selected_count', 'Delete {count}').replace('{count}', String(selectedIds.size))}
            </button>
          ) : null}
          <FilterMenu
            label={tr('filters', 'Filters')}
            activeCount={activeFilterCount}
            sections={contactFilterSections}
            onClear={() => {
              setYearFilter('all')
              setMonthFilter('all')
              setSortDirection('desc')
              setGroupMode('time')
              setGenderPicks([])
            }}
            compact
            mobileIconOnly
          />
      </ContactToolbar>

      {loadError ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900/60 dark:bg-amber-900/20 dark:text-amber-200">
          {loadError}
        </div>
      ) : null}

      <ContactTable
        loading={loading}
        // Time/alphabet sections still determine ordering, but their
        // synthetic header rows are not rendered as extra entries in the
        // supplier directory.
        //
        // No cards-at-all-widths opt-out here: suppliers get the same wide
        // table on large screens as Customers and Delivery. The owner's rule
        // is that a large screen shows the spreadsheet, and a directory that
        // rendered cards at every width was the one surface disobeying it.
        rows={visibleSuppliers}
        emptyLabel={refreshing ? (t('searching') || 'Searching...') : (t('no_suppliers') || 'No suppliers')}
        columns={supplierColumns}
        widthTable="contacts_suppliers"
        columnKeys={['name', 'phone', 'email', 'contact', 'gender', 'added']}
        selectAll={selectAllProp}
        selectionModeActive={selectionModeActive}
        totalCount={supplierTotal || visibleSuppliers.length}
        page={supplierPage}
        pageSize={supplierPageSize}
        onPageChange={setSupplierPage}
        onPageSizeChange={setSupplierPageSize}
        onRetry={() => load({ silent: false, label: 'Suppliers retry' })}
        loadingLabel={tr('loading_suppliers', 'Loading suppliers...')}
        loadingDetails={tr('contacts_loading_details', 'Fetching suppliers, filters, and grouped sections.')}
        t={t}
        renderRow={(row) => {
          if (isSectionRow(row)) {
            const section = row.section
            return (
            <tr key={section.id} className="bg-slate-100/90 dark:bg-slate-800/80">
              <td colSpan={supplierColumns.length + 2} className="px-4 py-2">
                <div className="flex items-center justify-between gap-3">
                  <label className="inline-flex min-w-0 items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-300">
                    {selectionModeActive ? (
                    <input
                      type="checkbox"
                      className="h-4 w-4 rounded"
                      checked={isSectionFullySelected(section.ids)}
                      ref={(node) => {
                        if (node) node.indeterminate = isSectionPartiallySelected(section.ids)
                      }}
                      onChange={(event) => toggleSectionSelection(section.ids, event.target.checked)}
                      aria-label={`${t('select')} ${section.label}`}
                    />
                    ) : null}
                    <span>{section.label}</span>
                    <span className="normal-case tracking-normal text-slate-400">{section.items.length}</span>
                  </label>
                  <div className="flex items-center gap-1">
                    <button type="button" className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-500 hover:bg-white/70 hover:text-slate-700 dark:text-slate-300 dark:hover:bg-slate-700/60 dark:hover:text-white" onClick={() => toggleSectionCollapsed(section.id)}>
                      {row.collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                      {row.collapsed ? (t('expand') || 'Expand') : (t('collapse') || 'Collapse')}
                    </button>
                  </div>
                </div>
              </td>
            </tr>
            )
          }
          const supplier = row as SupplierRow
          const options = parseStoredContactOptions(supplier.address, { legacyField: 'address' })
          const primaryOption = getPrimaryContactOption(options, {
            fallback: {
              name: supplier.contact_person || '',
              phone: supplier.phone || '',
              email: supplier.email || '',
              address: '',
            },
          })
          const rowLongPressState = getRowLongPressState(Number(supplier.id))
          const rowLongPress = createLongPressHandlers(rowLongPressState, {
            disabled: !canBulkContacts || selectionModeActive,
            onLongPress: () => {
              if (!selectedIds.has(Number(supplier.id))) toggleOne(supplier.id)
            },
            // No onClick: plain taps keep hitting the cells' own handlers.
          })
          return (
          <tr
            key={supplier.id}
            className={`table-row cursor-pointer select-none hover:bg-gray-50 dark:hover:bg-gray-700/30 ${selectedIds.has(Number(supplier.id)) ? 'bg-blue-50 dark:bg-blue-900/20' : ''}`}
            {...(canBulkContacts && !selectionModeActive ? rowLongPress : {})}
            onClickCapture={(event) => {
              // Swallow the ghost click that follows a fired long-press.
              if (consumeLongPressClick(rowLongPressState)) {
                event.preventDefault()
                event.stopPropagation()
              }
            }}
          >
            <td className={selectionModeActive ? 'w-10 px-3 py-2' : 'w-0 px-0 py-2'} onClick={(event) => event.stopPropagation()}>
              {selectionModeActive ? (
              <>
              <label htmlFor={`supplier-select-${supplier.id}`} className="sr-only">{`${t('select')} ${supplier.name}`}</label>
              <input id={`supplier-select-${supplier.id}`} name={`supplier_select_${supplier.id}`} type="checkbox" className="h-4 w-4 cursor-pointer rounded" checked={selectedIds.has(Number(supplier.id))} onChange={() => toggleOne(supplier.id)} />
              </>
              ) : null}
            </td>
            <td className="max-w-[13rem] cursor-pointer px-3 py-1.5 font-medium text-gray-900 dark:text-white" onClick={() => handleContactCellClick(supplier)}><span className="detail-scroll-text">{supplier.name}</span></td>
            <td className="cursor-pointer whitespace-nowrap px-3 py-1.5 text-gray-500" onClick={() => handleContactCellClick(supplier)}>{primaryOption.phone || supplier.phone || '--'}</td>
            <td className="max-w-[12rem] cursor-pointer px-3 py-1.5 text-[11px] text-gray-500" onClick={() => handleContactCellClick(supplier)}><span className="detail-scroll-text">{primaryOption.email || supplier.email || '--'}</span></td>
            <td className="cursor-pointer px-3 py-1.5 text-gray-500" onClick={() => handleContactCellClick(supplier)}>{primaryOption.name || supplier.contact_person || '--'}</td>
            <td className="cursor-pointer px-3 py-1.5 text-gray-500" onClick={() => handleContactCellClick(supplier)}>{supplier.gender ? tr(supplier.gender, supplier.gender) : tr('unspecified', 'Unspecified')}</td>
            <td className="cursor-pointer whitespace-nowrap px-3 py-1.5 text-[11px] text-gray-500" onClick={() => handleContactCellClick(supplier)}>{fmtDateTime24(supplier.created_at)}</td>
            <td className="px-2 py-1.5 text-right" onClick={(event) => event.stopPropagation()}>
              <ThreeDotMenu onDetails={() => { setSelected(supplier); setModal('detail') }} onEdit={canEditContact ? () => { setSelected(supplier); setModal('form') } : undefined} onDelete={canDeleteContact ? () => handleDelete(supplier) : undefined} />
            </td>
          </tr>
          )
        }}
        renderCard={(row) => {
          if (isSectionRow(row)) {
            const section = row.section
            return (
            <div key={section.id} className="rounded-xl bg-slate-100 px-3 py-2 dark:bg-slate-800/70">
              <div className="flex items-center justify-between gap-3">
                <label className="inline-flex min-w-0 items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-300">
                  {selectionModeActive ? (
                  <input
                    type="checkbox"
                    className="h-4 w-4 rounded"
                    checked={isSectionFullySelected(section.ids)}
                    ref={(node) => {
                      if (node) node.indeterminate = isSectionPartiallySelected(section.ids)
                    }}
                    onChange={(event) => toggleSectionSelection(section.ids, event.target.checked)}
                    aria-label={`${t('select')} ${section.label}`}
                  />
                  ) : null}
                  <span>{section.label}</span>
                  <span className="normal-case tracking-normal text-slate-400">{section.items.length}</span>
                </label>
                <div className="flex items-center gap-1">
                  <button type="button" className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-500 hover:bg-white/70 hover:text-slate-700 dark:text-slate-300 dark:hover:bg-slate-700/60 dark:hover:text-white" onClick={() => toggleSectionCollapsed(section.id)}>
                    {row.collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </div>
            </div>
            )
          }
          const supplier = row as SupplierRow
          const options = parseStoredContactOptions(supplier.address, { legacyField: 'address' })
          const primaryOption = getPrimaryContactOption(options, {
            fallback: {
              name: supplier.contact_person || '',
              phone: supplier.phone || '',
              email: supplier.email || '',
              address: '',
            },
          })
          const cardLongPressState = getRowLongPressState(Number(supplier.id))
          const cardLongPress = createLongPressHandlers(cardLongPressState, {
            disabled: !canBulkContacts || selectionModeActive,
            onLongPress: () => {
              if (!selectedIds.has(Number(supplier.id))) toggleOne(supplier.id)
            },
          })
          // Suppliers store their default contact as option[0] (the phone
          // column mirrors it), so the option count already includes the
          // default; fall back to the phone column for legacy rows with no
          // options JSON.
          const contactCount = options.length || ((supplier.phone || supplier.email) ? 1 : 0)
          const cardPhone = primaryOption.phone || supplier.phone || ''
          const cardEmail = primaryOption.email || supplier.email || ''
          const cardMetaPrimary = [cardPhone, cardEmail].filter(Boolean).join(' · ')
          return (
          <div
            key={supplier.id}
            role="button"
            tabIndex={0}
            aria-label={`${tr('details', 'Details')}: ${supplier.name || ''}`}
            className={`card flex min-h-11 cursor-pointer select-none items-center gap-2 px-3 py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${selectedIds.has(Number(supplier.id)) ? 'bg-blue-50 ring-2 ring-blue-400 dark:bg-blue-900/20' : ''}`}
            onClick={() => handleContactCellClick(supplier)}
            onKeyDown={(event) => {
              if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return
              event.preventDefault()
              handleContactCellClick(supplier)
            }}
            {...(canBulkContacts && !selectionModeActive ? cardLongPress : {})}
            onClickCapture={(event) => {
              if (consumeLongPressClick(cardLongPressState)) {
                event.preventDefault()
                event.stopPropagation()
              }
            }}
          >
            {selectionModeActive ? (
            <div className="flex-shrink-0" onClick={(event) => { event.stopPropagation(); toggleOne(supplier.id) }}>
              <label htmlFor={`supplier-card-select-${supplier.id}`} className="sr-only">{`${t('select')} ${supplier.name}`}</label>
              <input id={`supplier-card-select-${supplier.id}`} name={`supplier_card_select_${supplier.id}`} type="checkbox" className="h-5 w-5 cursor-pointer rounded" checked={selectedIds.has(Number(supplier.id))} onChange={() => toggleOne(supplier.id)} />
            </div>
            ) : null}
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="detail-scroll-text text-sm font-semibold text-gray-900 dark:text-white">{supplier.name}</span>
                {contactCount > 0 ? (
                  <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-orange-100 px-1.5 py-0.5 text-[10px] font-semibold text-orange-600 dark:bg-orange-900/40 dark:text-orange-300" title={`${contactCount} ${tr('contact_options', 'contact options')}`}>
                    <Phone className="h-2.5 w-2.5" />{contactCount}
                  </span>
                ) : null}
              </div>
              {cardMetaPrimary ? <div className="detail-scroll-text text-[11px] text-gray-500">{cardMetaPrimary}</div> : null}
            </div>
          </div>
          )
        }}
        pagerHost={pagerHost}
      />
      </>
      )}

      {modal === 'form' && isContactFormAllowed(contactWrite, selected) ? <SupplierForm supplier={selected} onSave={handleSave} onUseExisting={handleUseExisting} onClose={() => { setModal(null); setSelected(null) }} t={t} /> : null}
      {canImportContacts && modal === 'import' ? (
        <Suspense fallback={null}>
          <ContactImportModal type="supplier" onClose={() => setModal(null)} onDone={() => load({ silent: true, label: 'Suppliers after import' })} />
        </Suspense>
      ) : null}
      {modal === 'detail' && selected ? (
        <DetailModal
          item={selected}
          fields={(() => {
            const options = parseStoredContactOptions(selected.address, { legacyField: 'address' })
            const primaryOption = getPrimaryContactOption(options, {
              fallback: {
                name: selected.contact_person || '',
                phone: selected.phone || '',
                email: selected.email || '',
                address: '',
              },
            })
            return [
              [t('name'), selected.name],
              [t('phone'), primaryOption.phone || selected.phone],
              [t('email'), primaryOption.email || selected.email],
              [t('contact_person') || 'Contact', primaryOption.name || selected.contact_person],
              [t('gender') || 'Gender', selected.gender ? (tr(selected.gender, selected.gender)) : (tr('unspecified', 'Unspecified'))],
              [t('address'), primaryOption.address],
              [tr('contact_options', 'Contact options'), buildLocalizedSupplierContactOptionSummary(options, tr)],
              [t('notes'), selected.notes],
              [t('col_added') || t('added_on') || 'Added', fmtDateTime24(selected.created_at)],
            ]
          })()}
          onEdit={canEditContact ? () => setModal('form') : undefined}
          onDelete={canDeleteContact ? () => handleDelete(selected) : undefined}
          onClose={() => { setModal(null); setSelected(null) }}
          t={t}
          wrapValuesAnywhere
          extraButtons={[
            { label: tr('supplier_purchases', 'Purchases'), onClick: () => setModal('purchases') },
            ...(getPermissionTier('audit_log') === 'full' ? [{ label: tr('field_history', 'Records'), onClick: () => setModal('records') }] : []),
          ]}
        />
      ) : null}

      {/* The contact's field history: who changed this name, phone, address
          or note, when, and what it was before -- including the pre-image a
          merge keeps. Same float and same change table as the sale's and the
          return's. Its rows are audit rows, read through the audit_log
          permission, whose 'view' tier answers with the CALLER'S OWN entries
          only; a list scoped to one reader presented as this contact's history
          would be a wrong answer, so the button appears only at the tier that
          sees all of it. */}
      {modal === 'records' && selected ? (
        <Suspense fallback={null}>
          <EntityRecordsFloat
            entity="supplier"
            entityId={selected.id as number}
            subject={String(selected.name || '')}
            onClose={() => setModal('detail')}
            t={(key) => t(key) || key}
            fmtUSD={fmtUSD}
            fmtKHR={fmtKHR}
          />
        </Suspense>
      ) : null}
      {exportOpen && canExportContacts ? (
        <Suspense fallback={null}>
          <ExportStepsDialog
            title={t('export_options_title') || 'Export options'}
            fileBaseName="suppliers"
            sources={exportSources()}
            columns={SUPPLIER_EXPORT_COLUMNS.map(([key, word, fallback]) => ({ key, label: tr(word, fallback) }))}
            rememberKey="contacts-suppliers"
            canExport={mayExport}
            t={t}
            notify={notify}
            onClose={() => setExportOpen(false)}
          />
        </Suspense>
      ) : null}
      {modal === 'purchases' && selected ? (
        <Suspense fallback={null}>
          <SupplierPurchasesModal
            supplierId={selected.id as number}
            supplierName={String(selected.name || '')}
            fetchPurchases={async (id, params) => (await loadContactReadTransportModule()).getSupplierPurchases(id, params)}
            onClose={() => setModal('detail')}
            t={t}
            navigate={can('products', 'view') ? (page, anchor) => { setModal(null); navigateTo(page, anchor) } : undefined}
          />
        </Suspense>
      ) : null}
      <RenameCascadeModal request={renameRequest} busy={false} t={(key, fallback) => t(key) || fallback || key} onChoose={handleRenameChoice} />
      {confirmDialog}
    </div>
  )
}

export { SupplierForm, SuppliersTab }
