import { useState } from 'react'

export type Approval = {
  id: number
  /** What is asked, for example "Discount 25%". */
  title: string
  /** Who, where and how much, in this order; an empty part is left out. */
  facts: readonly string[]
  reason: string
  /** Only an account that may see costs gets this. */
  belowCost?: boolean
}

/** One request that waits for this person: the same card in the pop-up on every page and in the bell. */
export default function ApprovalCard({ approval, working = false, onApprove, onDecline, t }: {
  approval: Approval
  working?: boolean
  onApprove: () => void
  onDecline: (reason: string) => void
  t: (key: string) => string
}) {
  const [declining, setDeclining] = useState(false)
  const [why, setWhy] = useState('')
  const plain = 'min-h-9 flex-1 rounded-lg border border-gray-300 px-3 text-sm font-medium text-gray-700 disabled:opacity-40 dark:border-gray-600 dark:text-gray-200'
  return (
    <div className="min-w-0 flex-1 text-left" data-approval-id={approval.id}>
      <div className="flex flex-wrap items-center gap-x-2 text-sm font-semibold text-gray-900 dark:text-white">
        {approval.title}
        {approval.belowCost ? <span className="rounded border border-red-300 px-1.5 text-xs font-medium text-red-700 dark:border-red-800 dark:text-red-300">{t('approval_below_cost')}</span> : null}
      </div>
      <p className="text-xs text-gray-600 dark:text-gray-300">{approval.facts.filter(Boolean).join(' · ')}</p>
      <p className="break-words text-xs text-gray-900 dark:text-gray-100">{approval.reason}</p>
      {declining ? (
        <input
          name="approval_decline_reason"
          className="input mt-2 w-full text-sm"
          autoComplete="off"
          autoFocus
          maxLength={120}
          placeholder={t('approval_decline_reason')}
          aria-label={t('approval_decline_reason')}
          disabled={working}
          value={why}
          onChange={(event) => setWhy(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); onDecline(why.trim()) } }}
        />
      ) : null}
      <div className="mt-2 flex gap-2">
        {declining ? (
          <>
            <button type="button" className="min-h-9 flex-1 rounded-lg bg-red-600 px-3 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-40" disabled={working} onClick={() => onDecline(why.trim())}>{t('decline')}</button>
            <button type="button" className={plain} disabled={working} onClick={() => setDeclining(false)}>{t('back')}</button>
          </>
        ) : (
          <>
            <button type="button" className="min-h-9 flex-1 rounded-lg bg-blue-600 px-3 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-40" disabled={working} onClick={onApprove}>{t('approve')}</button>
            <button type="button" className={plain} disabled={working} onClick={() => setDeclining(true)}>{t('decline')}</button>
          </>
        )}
      </div>
    </div>
  )
}
