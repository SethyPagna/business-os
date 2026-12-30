import X from 'lucide-react/dist/esm/icons/x.js'
import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { useApp } from '../../app/AppContextCore.tsx'
import ApprovalCard from './ApprovalCard.tsx'
import { closeApprovalPopup, useWaitingApprovals, watchWaitingApprovals } from './waitingApprovals.ts'

/** The requests that wait for this person, on every page but the till and an open sale or return: there only the bell counts them. A new one comes under the first, so it never lies
 * over the first one's buttons, and it takes no focus from what is being typed. */
export default function ApprovalPopups() {
  const { t, page = '' } = useApp() as { t: (key: string) => string; page?: string }
  const { waiting, closed, bellOpen, busyPages } = useWaitingApprovals()
  useEffect(() => watchWaitingApprovals(), [])
  const shown = bellOpen || page === 'pos' || busyPages.includes(page) ? [] : waiting.filter((request) => !closed.has(request.id))
  if (!shown.length) return null
  return createPortal((
    // The room around the cards is for their shadow; what lies under it stays usable.
    <div className="pointer-events-none fixed right-[env(safe-area-inset-right)] top-16 z-[1090] max-h-[calc(75*var(--app-vh))] w-[min(25.5rem,100vw)] space-y-2 overflow-y-auto p-3 pb-8" role="status" aria-label={t('approvals')} data-approval-popups>
      {shown.map((request) => (
        <div key={request.id} className="pointer-events-auto flex items-start gap-2 rounded-xl border border-gray-200 bg-white p-3 shadow-lg dark:border-gray-700 dark:bg-gray-800">
          <ApprovalCard request={request} />
          <button type="button" aria-label={t('close')} title={t('close')} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700" onClick={() => closeApprovalPopup(request.id)}>
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  ), document.body)
}
