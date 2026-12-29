import { useState } from 'react'
import { useApp } from '../../AppContext.tsx'
import { answerDiscountRequest, type WaitingDiscount } from '../../api/discountRequestTransport.ts'
import { approvalAnswered } from './waitingApprovals.ts'

const PLAIN_BUTTON = 'min-h-9 flex-1 rounded-lg border border-gray-300 px-3 text-sm font-medium text-gray-700 disabled:opacity-40 dark:border-gray-600 dark:text-gray-200'

/** One discount that waits for this person: the same card in the pop-up on every page and in the bell. */
export default function ApprovalCard({ request }: { request: WaitingDiscount }) {
  const { t, notify, fmtUSD } = useApp() as { t: (key: string) => string; notify: (text: string, kind: string) => void; fmtUSD: (amount: number) => string }
  const [rejecting, setRejecting] = useState(false)
  const [why, setWhy] = useState('')
  const [working, setWorking] = useState(false)

  const answer = async (choice: 'approve' | 'reject') => {
    if (working) return
    setWorking(true)
    try {
      await answerDiscountRequest(request.id, choice, choice === 'reject' ? why.trim() : '')
      approvalAnswered(request.id)
      notify(t(choice === 'approve' ? 'approved' : 'rejected'), 'success')
    } catch (error) {
      const { code, status } = (error ?? {}) as { code?: string; status?: number }
      setWorking(false)
      // Somebody else was faster, or nobody waits any more: the card has nothing left to ask.
      if (status !== 409 && status !== 404) return notify(t('approval_failed'), 'error')
      approvalAnswered(request.id)
      notify(t(code === 'discount_request_ended' ? code : 'approval_answered'), 'warning')
    }
  }

  const facts = [
    request.who, request.branch,
    request.item ? (request.item.quantity === 1 ? request.item.name : `${request.item.name} x${request.item.quantity}`) : t('approval_items').replace('{count}', String(request.item_count)),
    t('approval_price_change').replace('{from}', () => fmtUSD(request.before_usd)).replace('{to}', () => fmtUSD(request.after_usd)),
  ]
  return (
    <div className="min-w-0 flex-1 text-left" data-approval-id={request.id}>
      <div className="flex flex-wrap items-center gap-x-2 text-sm font-semibold text-gray-900 dark:text-white">
        {request.percent === null ? t('approval_needed_price') : t('approval_discount').replace('{percent}', String(request.percent))}
        {request.below_cost ? <span className="rounded border border-red-300 px-1.5 text-xs font-medium text-red-700 dark:border-red-800 dark:text-red-300">{t('approval_below_cost')}</span> : null}
      </div>
      <p className="break-words text-xs text-gray-600 dark:text-gray-300">{facts.filter(Boolean).join(' · ')}</p>
      <p className="break-words text-xs text-gray-900 dark:text-gray-100">{request.reason}</p>
      {rejecting ? (
        <input
          name="approval_reject_reason"
          className="input mt-2 w-full text-sm"
          autoComplete="off"
          autoFocus
          maxLength={120}
          placeholder={t('approval_reject_reason')}
          aria-label={t('approval_reject_reason')}
          disabled={working}
          value={why}
          onChange={(event) => setWhy(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); void answer('reject') } }}
        />
      ) : null}
      <div className="mt-2 flex gap-2">
        {rejecting ? (
          <>
            <button type="button" className="min-h-9 flex-1 rounded-lg bg-red-600 px-3 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-40" disabled={working} onClick={() => { void answer('reject') }}>{t('reject')}</button>
            <button type="button" className={PLAIN_BUTTON} disabled={working} onClick={() => setRejecting(false)}>{t('back')}</button>
          </>
        ) : (
          <>
            <button type="button" className="min-h-9 flex-1 rounded-lg bg-blue-600 px-3 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-40" disabled={working} onClick={() => { void answer('approve') }}>{t('approve')}</button>
            <button type="button" className={PLAIN_BUTTON} disabled={working} onClick={() => setRejecting(true)}>{t('reject')}</button>
          </>
        )}
      </div>
    </div>
  )
}
