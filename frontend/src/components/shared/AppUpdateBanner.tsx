import { useState } from 'react'
import { createPortal } from 'react-dom'
import { useApp } from '../../AppContext.tsx'
import { restartIntoLatestApp } from '../../utils/appUpdate.ts'
import { translateOr } from '../../utils/translationFallback.ts'

interface AppUpdateBannerProps {
  update: object | null
  onDismiss: () => void
}

export default function AppUpdateBanner({ update, onDismiss }: AppUpdateBannerProps) {
  const { t } = useApp() as { t: (key: string) => string }
  const [restarting, setRestarting] = useState(false)

  if (!update) return null

  const restart = async () => {
    if (restarting) return
    setRestarting(true)
    const result = await restartIntoLatestApp({
      unsavedWorkMessage: translateOr(t, 'save_or_discard_before_update', 'Save or discard your unfinished work before updating the app.'),
    })
    if (result === 'blocked') setRestarting(false)
  }

  const node = (
    <div
      role="alert"
      aria-live="assertive"
      className="fixed inset-x-0 top-0 z-[1500] flex min-h-[calc(3rem+env(safe-area-inset-top))] w-full items-center bg-blue-700 px-[calc(0.75rem+env(safe-area-inset-left))] pb-1.5 pt-[calc(0.375rem+env(safe-area-inset-top))] text-white shadow-lg dark:bg-blue-600"
    >
      <div className="mx-auto flex w-full max-w-[1680px] items-center justify-between gap-3">
        <span className="min-w-0 text-sm font-semibold">
          {translateOr(t, 'app_update_ready', 'A new version is ready.')}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => { void restart() }}
            disabled={restarting}
            className="h-9 rounded-lg bg-white px-3 text-sm font-bold text-blue-700 shadow-sm transition hover:bg-blue-50 disabled:cursor-wait disabled:opacity-70 dark:text-blue-700"
          >
            {restarting
              ? translateOr(t, 'restarting_app', 'Restarting...')
              : translateOr(t, 'restart_now', 'Restart now')}
          </button>
          <button type="button" onClick={onDismiss} aria-label={translateOr(t, 'dismiss_notification', 'Dismiss notification')}
            className="flex h-9 w-9 items-center justify-center rounded-full text-xl leading-none text-white/80 hover:bg-white/15 hover:text-white">
            <span aria-hidden="true">×</span>
          </button>
        </div>
      </div>
    </div>
  )
  return typeof document !== 'undefined' ? createPortal(node, document.body) : node
}
