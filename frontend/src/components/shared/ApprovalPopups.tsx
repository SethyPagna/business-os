import { X } from 'lucide-react'
import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { useApp } from '../../AppContext.tsx'
import ApprovalCard from './ApprovalCard.tsx'
import { closeApprovalPopup, useWaitingApprovals, watchWaitingApprovals } from './waitingApprovals.ts'

/** The requests that wait for this person, on every page. A new one comes under the first, so it never lies over the first one's buttons, and it takes no focus from what is being typed. */
export default function ApprovalPopups() {
  const { t } = useApp() as { t: (key: string) => string }
  const { waiting, closed, bellOpen } = useWaitingApprovals()
  useEffect(() => watchWaitingApprovals(), [])
  const shown = bellOpen ? [] : waiting.filter((request) => !closed.has(request.id))
  if (!shown.length) return null
  return createPortal((
    <div className="fixed right-3 top-[4.75rem] z-[1090] max-h-[70vh] w-[min(24rem,92vw)] space-y-2 overflow-y-auto" role="status" aria-label={t('approvals')} data-approval-popups>
      {shown.map((request) => (
        <div key={request.id} className="flex items-start gap-2 rounded-xl border border-gray-200 bg-white p-3 shadow-2xl dark:border-gray-700 dark:bg-gray-800">
          <ApprovalCard request={request} />
          <button type="button" aria-label={t('close')} title={t('close')} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700" onClick={() => closeApprovalPopup(request.id)}>
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  ), document.body)
}
