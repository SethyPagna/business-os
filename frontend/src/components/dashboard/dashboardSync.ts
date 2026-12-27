import { useEffect, useRef } from 'react'
import { cacheInvalidate } from '../../api/http.ts'
import { subscribeSyncFlush, type SyncFlushDetail } from '../../api/syncRuntime.ts'
import { FOREGROUND_RESUME_GAP_REASON } from '../../utils/permissionRefreshAccumulator.ts'

const DASHBOARD_CHANNELS = ['sales', 'products', 'returns', 'inventory', 'dashboard', 'settings'] as const

type Actions = { refresh: () => void; reloadImports: () => void }
const AFTER_RECONNECT_MS = 600

/**
 * One refresh for one burst of changes: a sale names two areas, a phone that wakes names twenty-two. A burst that lands while the page is hidden is refreshed once, when the page is shown again.
 * The recent imports are read again only after a gap in the connection, when a push may have been missed: a phone that slept, or a live connection that dropped and came back while nothing else noticed.
 */
export function createDashboardSync(actions: Actions, subscribe: typeof subscribeSyncFlush = subscribeSyncFlush): { show: (active: boolean) => void; stop: () => void } {
  let active = false, missed = false, refreshedAt = 0
  let reconnect: ReturnType<typeof setTimeout> | null = null
  const refresh = (importsToo: boolean) => {
    if (!active) { missed = true; return }
    refreshedAt = Date.now()
    actions.refresh()
    if (importsToo) actions.reloadImports()
  }
  const stop = subscribe(DASHBOARD_CHANNELS, (detail: SyncFlushDetail) => {
    refresh(detail.reason === FOREGROUND_RESUME_GAP_REASON && detail.channels.includes('dashboard'))
  })
  // A phone that wakes reconnects too: one refresh serves both. What was read just before the connection came back may lack the change that was missed, so it is not used again.
  const onReconnected = () => {
    if (reconnect) clearTimeout(reconnect)
    const at = Date.now()
    reconnect = setTimeout(() => { reconnect = null; if (refreshedAt >= at) return; cacheInvalidate('dashboard'); refresh(true) }, AFTER_RECONNECT_MS)
  }
  window.addEventListener('sync:reconnected', onReconnected)
  return {
    show(next) {
      active = next
      if (!active || !missed) return
      missed = false
      refresh(false)
    },
    stop() {
      stop()
      if (reconnect) clearTimeout(reconnect)
      window.removeEventListener('sync:reconnected', onReconnected)
    },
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
