import { useState } from 'react'
import { createPortal } from 'react-dom'
import Info from 'lucide-react/dist/esm/icons/info.js'
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.js'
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
      className="fixed inset-x-0 top-0 z-[1500] ui-notice is-info rounded-none border-0 flex min-h-[calc(2.5rem+env(safe-area-inset-top))] w-full items-center px-[calc(0.75rem+env(safe-area-inset-left))] pb-0.5 pt-[calc(0.125rem+env(safe-area-inset-top))] shadow-md"
    >
      <div className="mx-auto flex w-full max-w-[1680px] items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2">
          <Info className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="ui-notice-text">{translateOr(t, 'app_update_ready', 'A new version is ready.')}</span>
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => { void restart() }}
            disabled={restarting}
            className="h-9 ui-notice-btn text-sm disabled:cursor-wait disabled:opacity-70"
          >
            {restarting
              ? translateOr(t, 'restarting_app', 'Restarting...')
              : <><RefreshCw aria-hidden="true" />{translateOr(t, 'restart_now', 'Restart now')}</>}
          </button>
          <button type="button" onClick={onDismiss} aria-label={translateOr(t, 'dismiss_notification', 'Dismiss notification')}
            className="flex h-9 w-9 items-center justify-center rounded-full text-xl leading-none opacity-70 hover:bg-current/10 hover:opacity-100">
            <span aria-hidden="true">×</span>
          </button>
        </div>
      </div>
    </div>
  )
  return typeof document !== 'undefined' ? createPortal(node, document.body) : node
}
