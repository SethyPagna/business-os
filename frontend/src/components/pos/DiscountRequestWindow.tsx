import { useEffect, useRef, useState } from 'react'
import { listDiscountApprovers, type DiscountApprover } from '../../api/discountRequestTransport.ts'
import AppSelect from '../shared/AppSelect.tsx'
import ConfirmDialog from '../shared/ConfirmDialog'
import { RequiredMark } from '../shared/fieldMarks.tsx'
import Sentences from '../shared/Sentences.tsx'

export type DiscountRequestWords = { discount_reason: string; send_to: number | null }

/** A price the cashier may not give alone: asks somebody who may approve it, somewhere else or at this till. The order stays open meanwhile. */
export default function DiscountRequestWindow({ title, sending = false, refusal = '', onSend, onHere, onClose, t }: {
  title: string
  sending?: boolean
  /** Why the server did not take the request; what was typed stays. */
  refusal?: string
  onSend: (words: DiscountRequestWords) => void
  /** An administrator stands at this till and confirms with a password. */
  onHere: (words: DiscountRequestWords) => void
  onClose: () => void
  t: (key: string) => string
}) {
  const [reason, setReason] = useState('')
  const [sendTo, setSendTo] = useState('')
  const [missing, setMissing] = useState(false)
  const [approvers, setApprovers] = useState<readonly DiscountApprover[]>([])
  const reasonRef = useRef<HTMLInputElement | null>(null)
  // Without the names it still goes to everyone who may approve.
  useEffect(() => {
    let open = true
    listDiscountApprovers().then((people) => { if (open) setApprovers(people) }, () => {})
    return () => { open = false }
  }, [])
  const withReason = (then: (words: DiscountRequestWords) => void) => {
    if (reason.trim()) return then({ discount_reason: reason.trim(), send_to: sendTo ? Number(sendTo) : null })
    setMissing(true)
    reasonRef.current?.focus()
  }
  return (
    <ConfirmDialog title={title} confirmLabel={t(sending ? 'loading' : 'send')} confirmDisabled={sending} typed={reason.trim() !== ''} onConfirm={() => withReason(onSend)} onClose={onClose} t={t}>
      <div className="space-y-3">
        <div>
          <label htmlFor="discount-request-reason" className="mb-1 block text-xs text-gray-500 dark:text-gray-400">{t('reason')}<RequiredMark /></label>
          <input
            ref={reasonRef}
            id="discount-request-reason"
            name="discount_request_reason"
            className="input w-full"
            autoComplete="off"
            maxLength={120}
            aria-required="true"
            aria-invalid={missing || undefined}
            autoFocus
            disabled={sending}
            value={reason}
            onChange={(event) => { setReason(event.target.value); setMissing(false) }}
            onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); withReason(onSend) } }}
          />
        </div>
        <div>
          <label htmlFor="discount-request-to" className="mb-1 block text-xs text-gray-500 dark:text-gray-400">{t('approval_send_to')}</label>
          <AppSelect id="discount-request-to" name="discount_request_to" ariaLabel={t('approval_send_to')} className="w-full" buttonClassName="w-full" disabled={sending} value={sendTo} onChange={setSendTo}
            options={[{ value: '', label: t('approval_everyone') }, ...approvers.map((person) => ({ value: person.id, label: person.name }))]} />
        </div>
        {refusal ? <p role="alert" className="ui-error-field"><Sentences text={refusal} /></p> : null}
        <button type="button" className="text-xs font-medium text-blue-600 hover:text-blue-700 dark:text-blue-400" disabled={sending} onClick={() => withReason(onHere)}>{t('approval_admin_here')}</button>
      </div>
    </ConfirmDialog>
  )
}
