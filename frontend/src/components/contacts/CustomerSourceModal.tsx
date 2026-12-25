import Sentences from '../shared/Sentences.tsx'
import { useEffect, useState } from 'react'
import Modal from '../shared/Modal.tsx'
import CustomerFormModal from './CustomerFormModal'
import { readContactDuplicateDecisionError, type ContactDuplicateMatch } from './contactDuplicates'
import { getCustomerIdentityById, invalidateCustomerReadCache } from '../../api/contactReadTransport.ts'
import { createCustomer, updateCustomer } from '../../api/contactWriteTransport.ts'
import { useSavingGate } from '../../utils/useSavingGate.ts'
import { buildCustomerSourcePayload, customerSourceRestorePayload, type CustomerSource } from './customerSource.ts'
import { UNDO_PHONE_HIDDEN_FALLBACK, undoNeedsHiddenPhone, withoutUntouchedPhoneFields, type UntouchedPhoneFields } from './contactPhoneFields.ts'
import { undoNeedsHiddenValue } from '../../utils/hiddenValueUndo.ts'

type TranslateFn = (key: string) => string | undefined
type CustomerRow = Record<string, unknown> & { id?: number | string; name?: string; updated_at?: string }

export type CustomerSourceSaved = { before: CustomerRow | null; record: CustomerRow }
export type CustomerSourceHistoryAction = { label: string; undo: () => Promise<void> | void; redo: () => Promise<void>; undoRefused?: boolean }

function firstRow(data: unknown, id: number | string): CustomerRow | null {
  const rows = Array.isArray(data) ? data : Array.isArray((data as { items?: unknown } | null)?.items) ? (data as { items: unknown[] }).items : []
  return (rows.find((row) => String((row as CustomerRow)?.id) === String(id)) as CustomerRow | undefined) || null
}

function tr(t: TranslateFn, key: string, fallback: string): string {
  const value = t(key)
  return value && value !== key ? value : fallback
}

// The Worker refuses a sale source that is gone, not this customer's, or no longer
// open; each refusal carries a code so the message shows in the viewer's language.
const SALE_SOURCE_REFUSALS: Record<string, [string, string]> = {
  sale_not_found: ['sale_not_found', 'Sale not found'],
  sale_customer_mismatch: ['customer_sale_mismatch', 'This sale is not linked to that customer.'],
  sale_not_editable: ['customer_sale_not_editable', 'This sale is cancelled or fully returned, so its customer cannot be edited from it.'],
}

// One customer sheet for the POS and the sales flow (owner, 30 Sep 2026). It is the
// same form as Contacts; the Worker narrows what a request with a `source` may
// change (name, phone, email, address, notes, gender) and records it in the audit
// log and, from a sale, on the sale's records.
export default function CustomerSourceModal({ customerId = null, source, t, notify, pushAction, onSaved, onUseExisting, onClose }: {
  customerId?: number | string | null
  source: CustomerSource
  t: TranslateFn
  notify: (message: string, type?: string) => void
  pushAction?: (action: CustomerSourceHistoryAction) => void
  onSaved: (saved: CustomerSourceSaved) => void | Promise<void>
  onUseExisting?: (match: ContactDuplicateMatch) => void | Promise<void>
  onClose: () => void
}) {
  const [loaded, setLoaded] = useState<CustomerRow | null>(null)
  const [loadError, setLoadError] = useState('')
  const editing = customerId != null
  const savingGate = useSavingGate()

  useEffect(() => {
    if (!editing) return undefined
    let cancelled = false
    invalidateCustomerReadCache()
    getCustomerIdentityById(customerId)
      .then((data) => {
        if (cancelled) return
        const row = firstRow(data, customerId)
        if (row) setLoaded(row)
        else setLoadError(tr(t, 'customer_edit_not_found', 'This customer could not be loaded.'))
      })
      .catch((error) => { if (!cancelled) setLoadError(error instanceof Error ? error.message : tr(t, 'customer_edit_not_found', 'This customer could not be loaded.')) })
    return () => { cancelled = true }
  }, [customerId, editing]) // t only words the error, so a new translator must not refetch

  if (editing && !loaded) {
    return (
      <Modal title={tr(t, 'edit_customer', 'Edit Customer')} onClose={onClose} unsavedChanges="read-only" size="sm">
        {loadError
          ? <div role="alert" className="ui-error"><Sentences text={loadError} /></div>
          : <p role="status" className="text-sm text-gray-500">{tr(t, 'loading', 'Loading...')}</p>}
      </Modal>
    )
  }

  const save = async (form: Record<string, unknown>, untouched: UntouchedPhoneFields) => {
    if (savingGate.blocked) {
      notify(savingGate.reason, 'error')
      return { success: false }
    }
    try {
      // An edit that left the phone fields alone does not send them (contactPhoneFields.ts); a create sends everything.
      const payload = withoutUntouchedPhoneFields(buildCustomerSourcePayload(form, loaded, source), editing ? untouched : null)
      const record = (editing
        ? await updateCustomer(customerId, payload)
        : await createCustomer(payload)) as CustomerRow | null
      if (!record || (record as { success?: boolean }).success === false) {
        notify(String((record as { error?: unknown } | null)?.error || tr(t, 'update_failed', 'Changes not saved')), 'error')
        return { success: false }
      }
      invalidateCustomerReadCache()
      if (editing && loaded && pushAction) {
        const before = loaded
        const after = { ...before, ...record }
        const undoBlocked = undoNeedsHiddenPhone(before, untouched) || undoNeedsHiddenValue(before, { ...before, ...payload })
        pushAction({
          label: `${tr(t, 'edit_customer', 'Edit Customer')} ${String(before.name || '')}`.trim(),
          undoRefused: undoBlocked,
          undo: undoBlocked ? () => { throw new Error(tr(t, 'contact_undo_phone_hidden', UNDO_PHONE_HIDDEN_FALLBACK)) } : async () => { await updateCustomer(before.id as number | string, withoutUntouchedPhoneFields(customerSourceRestorePayload(before, source), untouched)); invalidateCustomerReadCache() },
          redo: async () => { await updateCustomer(after.id as number | string, withoutUntouchedPhoneFields(customerSourceRestorePayload(after, source), untouched)); invalidateCustomerReadCache() },
        })
      }
      notify(editing ? tr(t, 'customer_updated', 'Customer updated') : tr(t, 'customer_added', 'Customer added'))
      await onSaved({ before: loaded, record })
      onClose()
      return { success: true }
    } catch (error) {
      const duplicateDecisionRequired = readContactDuplicateDecisionError(error)
      if (duplicateDecisionRequired) return { duplicateDecisionRequired }
      const refusal = SALE_SOURCE_REFUSALS[String((error as { code?: unknown } | null)?.code || '')]
      notify(refusal ? tr(t, refusal[0], refusal[1]) : error instanceof Error ? error.message : tr(t, 'update_failed', 'Changes not saved'), 'error')
      return { success: false }
    }
  }

  return (
    <CustomerFormModal
      customer={loaded}
      onSave={save}
      savingBlockedText={savingGate.reason}
      onUseExisting={async (match) => { await onUseExisting?.(match) }}
      onClose={onClose}
      t={t}
    />
  )
}
