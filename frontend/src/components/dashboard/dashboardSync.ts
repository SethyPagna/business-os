import { useEffect, useRef } from 'react'
import { subscribeSyncFlush, type SyncFlushDetail } from '../../api/syncRuntime.ts'
import { FOREGROUND_RESUME_GAP_REASON } from '../../utils/permissionRefreshAccumulator.ts'

const DASHBOARD_CHANNELS = ['sales', 'products', 'returns', 'inventory', 'dashboard', 'settings'] as const

type Actions = { refresh: () => void; reloadImports: () => void }

/**
 * One refresh for one burst of changes: a sale names two areas, a phone that wakes names twenty-two. A burst that lands while the page is hidden is refreshed once, when the page is shown again.
 * The recent imports are read again only after a gap in the connection, when a push may have been missed.
 */
export function createDashboardSync(actions: Actions, subscribe: typeof subscribeSyncFlush = subscribeSyncFlush): { show: (active: boolean) => void; stop: () => void } {
  let active = false, missed = false
  const stop = subscribe(DASHBOARD_CHANNELS, (detail: SyncFlushDetail) => {
    if (!active) { missed = true; return }
    actions.refresh()
    if (detail.reason === FOREGROUND_RESUME_GAP_REASON && detail.channels.includes('dashboard')) actions.reloadImports()
  })
  return {
    show(next) {
      active = next
      if (!active || !missed) return
      missed = false
      actions.refresh()
    },
    stop,
  }
}

export function useDashboardSync(isActive: boolean, refresh: () => void, reloadImports: () => void): void {
  const latest = useRef<Actions>({ refresh, reloadImports })
  latest.current = { refresh, reloadImports }
  const sync = useRef<ReturnType<typeof createDashboardSync> | null>(null)
  useEffect(() => {
    const current = createDashboardSync({ refresh: () => latest.current.refresh(), reloadImports: () => latest.current.reloadImports() })
    sync.current = current
    return () => { sync.current = null; current.stop() }
  }, [])
  useEffect(() => { sync.current?.show(isActive) }, [isActive])
}
