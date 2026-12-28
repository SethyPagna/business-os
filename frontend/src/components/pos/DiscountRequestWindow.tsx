import { useState } from 'react'
import ConfirmDialog from '../shared/ConfirmDialog'
import { RequiredMark } from '../shared/fieldMarks.tsx'

export type Approver = { id: number; name: string }
export type DiscountRequest = { reason: string; sendTo: number | null }

/** A discount the cashier may not give alone: asks an administrator who is somewhere else. The order stays open meanwhile. */
export default function DiscountRequestWindow({ title, approvers, sending = false, onSend, onHere, onClose, t }: {
  title: string
  approvers: readonly Approver[]
  sending?: boolean
  onSend: (request: DiscountRequest) => void
  /** An administrator stands at this till and confirms with a password. */
  onHere: () => void
  onClose: () => void
  t: (key: string) => string
}) {
  const [reason, setReason] = useState('')
  const [sendTo, setSendTo] = useState('')
  const send = () => { if (reason.trim()) onSend({ reason: reason.trim(), sendTo: sendTo ? Number(sendTo) : null }) }
  return (
    <ConfirmDialog title={title} confirmLabel={t('send')} confirmDisabled={!reason.trim()} working={sending} onConfirm={send} onClose={onClose} t={t}>
      <div className="space-y-3">
        <div>
          <label htmlFor="discount-request-reason" className="mb-1 block text-xs text-gray-500 dark:text-gray-400">{t('reason')}<RequiredMark /></label>
          <input
            id="discount-request-reason"
            name="discount_request_reason"
            className="input w-full"
            autoComplete="off"
            maxLength={120}
            aria-required="true"
            autoFocus
            disabled={sending}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); send() } }}
          />
        </div>
        <div>
          <label htmlFor="discount-request-to" className="mb-1 block text-xs text-gray-500 dark:text-gray-400">{t('approval_send_to')}</label>
          <select id="discount-request-to" name="discount_request_to" className="input w-full" disabled={sending} value={sendTo} onChange={(event) => setSendTo(event.target.value)}>
            <option value="">{t('approval_everyone')}</option>
            {approvers.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}
          </select>
        </div>
        <button type="button" className="text-xs font-medium text-blue-600 hover:text-blue-700 dark:text-blue-400" disabled={sending} onClick={onHere}>{t('approval_admin_here')}</button>
      </div>
    </ConfirmDialog>
  )
}
