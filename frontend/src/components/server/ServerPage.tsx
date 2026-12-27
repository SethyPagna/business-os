import Sentences from '../shared/Sentences.tsx'
import { useState, useEffect, useRef, useCallback } from 'react'
import type { ChangeEvent, ReactNode } from 'react'
import AlertTriangle from 'lucide-react/dist/esm/icons/alert-triangle.js'
import CheckCircle2 from 'lucide-react/dist/esm/icons/check-circle-2.js'
import ChevronDown from 'lucide-react/dist/esm/icons/chevron-down.js'
import ChevronUp from 'lucide-react/dist/esm/icons/chevron-up.js'
import RefreshCw from 'lucide-react/dist/esm/icons/refresh-cw.js'
import Server from 'lucide-react/dist/esm/icons/server.js'
import Wifi from 'lucide-react/dist/esm/icons/wifi.js'
import WifiOff from 'lucide-react/dist/esm/icons/wifi-off.js'
import { useApp as useAppHook, useSync as useSyncHook } from '../../AppContext.tsx'
import PageHeader from '../shared/PageHeader'
import RailMore from '../shared/kit/RailMore.tsx'
import { useRailFold } from '../shared/kit/railFold.ts'
import ReadSwitchesPanel from './ReadSwitchesPanel'
import { isAdminControlUser, type PermissionUser } from '../../utils/permissions.ts'
import { useIsPageActive } from '../shared/pageActivity'
import {
  beginTrackedRequest,
  invalidateTrackedRequest,
  isTrackedRequestCurrent,
  withLoaderTimeout,
} from '../../utils/loaders.ts'
import { beginSingleAction, finishSingleAction } from '../../utils/actionGuards.ts'
import { fmtTimezoneLabel } from '../../utils/formatters.ts'
import { startVisibleInterval } from '../../utils/visibilityPolling.ts'
import { timeoutSignal } from '../../utils/abortTimeout.ts'

const SERVER_DIAGNOSTICS_TIMEOUT_MS = 10000
const SERVER_BOOTSTRAP_TIMEOUT_MS = 10000
const SERVER_SECURITY_CONFIG_TIMEOUT_MS = 8000
const SERVER_SYNC_TEST_TIMEOUT_MS = 12000
const SERVER_ONLINE_CHECK_READY_DELAY_MS = 250

type TranslationFn = (key: string) => string

type AppContextValue = {
  user?: ({ id?: number; organization_id?: number | null } & PermissionUser) | null
  settings?: Record<string, unknown>
  t: TranslationFn
  notify: (message: string, type?: string) => void
  syncUrl?: string | null
  updateSyncUrl: (url: string | null) => void
  formatDateTime: (value: Date | string | number | null | undefined) => string
  displayTimezone?: string
  deviceTimezone?: string
}

type StatusRowProps = {
  label: ReactNode
  value: ReactNode
  mono?: boolean
  extra?: ReactNode
}

type InfoTabProps = {
  syncUrl?: string | null
  syncConnected?: boolean
  active?: boolean
}

type DiagnosticsPanelProps = InfoTabProps & {
  initialDebugLog?: unknown
}
type DiagnosticsTab = 'client' | 'server' | 'sync-center' | 'info'

type CallLogEntry = {
  ts?: string
  source?: string
  channel?: string
  ms?: number | string
  ok?: boolean
}

type ServerLogEntry = {
  ts?: string
  channel?: string
  ms?: number | string
  ok?: boolean
}

type WriteErrorEntry = {
  _id: number
  ts?: string
  channel?: string
  error?: string
}

type ServerInfo = {
  clients?: number
  uptime?: number
}

type SystemConfig = {
  accessMode?: string
  runtime?: string
}

type SystemBootstrap = {
  config?: unknown
  debugLog?: unknown
}

type SyncTestResult = {
  ok: boolean
  message?: string
  detail?: string
  clients?: number
}

type ServerApi = {
  getCallLog?: () => CallLogEntry[]
  clearCallLog?: () => void
  getSystemBootstrap?: () => Promise<unknown>
  getSystemDebugLog: () => Promise<unknown>
  getSystemConfig?: () => Promise<unknown>
  testSyncServer: (url: string) => Promise<SyncTestResult>
}

const useApp = useAppHook as () => AppContextValue
const useSync = useSyncHook as () => { syncConnected?: boolean }

function getServerApi(): ServerApi {
  return (window as unknown as { api: ServerApi }).api
}

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

function normalizeSystemDebugLog(value: unknown): { entries: ServerLogEntry[]; clients?: number; uptime?: number } {
  const candidate = typeof value === 'object' && value !== null ? value as { entries?: unknown; clients?: unknown; uptime?: unknown } : {}
  return {
    entries: Array.isArray(candidate.entries) ? candidate.entries as ServerLogEntry[] : [],
    clients: typeof candidate.clients === 'number' ? candidate.clients : undefined,
    uptime: typeof candidate.uptime === 'number' ? candidate.uptime : undefined,
  }
}

function normalizeSystemConfig(value: unknown): SystemConfig | null {
  return typeof value === 'object' && value !== null ? value as SystemConfig : null
}

function normalizeSystemBootstrap(value: unknown): SystemBootstrap {
  const candidate = typeof value === 'object' && value !== null ? value as SystemBootstrap : {}
  return {
    config: candidate.config,
    debugLog: candidate.debugLog,
  }
}

function isAutoDetected(syncUrl?: string | null): boolean {
  if (!syncUrl || typeof window === 'undefined') return false
  const isViteDev = window.location.hostname === 'localhost' &&
    (window.location.port === '5173' || window.location.port === '5174')
  return !isViteDev && syncUrl === window.location.origin
}

function StatusRow({ label, value, mono = false, extra = null }: StatusRowProps) {
  return (
    <div className="flex gap-2 py-0.5">
      <span className="w-32 flex-shrink-0 text-xs text-gray-500 dark:text-gray-400">{label}</span>
      <span className={`flex-1 break-all text-xs text-gray-800 dark:text-gray-200 ${mono ? 'font-mono' : ''}`}>
        {value}
        {extra ? <span className="ml-2 text-gray-400">{extra}</span> : null}
      </span>
    </div>
  )
}

function InfoTab({ syncUrl, syncConnected, active = true }: InfoTabProps) {
  const { settings, t, formatDateTime, displayTimezone, deviceTimezone } = useApp()
  const [clientTime, setClientTime] = useState<Date>(new Date())
  const [serverTime, setServerTime] = useState<Date | null>(null)
  const [serverErr, setServerErr] = useState<string | null>(null)
  const [drift, setDrift] = useState<number | null>(null)
  const [fetching, setFetching] = useState(false)
  const [lastFetch, setLastFetch] = useState<Date | null>(null)
  const fetchRequestRef = useRef(0)

  useEffect(() => {
    if (!active) return undefined
    const timer = setInterval(() => setClientTime(new Date()), 1000)
    return () => clearInterval(timer)
  }, [active])

  const fetchServerTime = useCallback(async () => {
    if (!active || !syncUrl) return
    const requestId = beginTrackedRequest(fetchRequestRef)
    setFetching(true)
    setServerErr(null)
    const startedAt = Date.now()
    const timeout = timeoutSignal(5000)
    try {
      const res = await fetch(`${syncUrl}/health`, {
        signal: timeout.signal,
        headers: { 'bypass-tunnel-reminder': 'true' },
      })
      const rtt = Date.now() - startedAt
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json().catch(() => ({})) as { serverTime?: string }
      const raw = data.serverTime || res.headers.get('date')
      if (!raw) {
        if (!isTrackedRequestCurrent(fetchRequestRef, requestId)) return
        setServerTime(null)
        setServerErr('')
      } else {
        const serverDate = new Date(raw)
        const adjusted = new Date(serverDate.getTime() + rtt / 2)
        if (!isTrackedRequestCurrent(fetchRequestRef, requestId)) return
        setServerTime(adjusted)
        setDrift(Math.round(Date.now() - adjusted.getTime()))
      }
    } catch (error) {
      if (!isTrackedRequestCurrent(fetchRequestRef, requestId)) return
      setServerErr(getErrorMessage(error, ''))
      setServerTime(null)
    } finally {
      timeout.clear()
    }
    if (!isTrackedRequestCurrent(fetchRequestRef, requestId)) return
    setLastFetch(new Date())
    setFetching(false)
  }, [active, syncUrl])

  useEffect(() => {
    if (!active) {
      invalidateTrackedRequest(fetchRequestRef)
      setFetching(false)
      return undefined
    }
    fetchServerTime()
    return startVisibleInterval(() => { void fetchServerTime() }, 15000)
  }, [active, fetchServerTime])
  useEffect(() => () => {
    invalidateTrackedRequest(fetchRequestRef)
  }, [])

  const fmt = (value: Date | string | number | null | undefined): string => formatDateTime(value)
  // fmtTimezoneLabel: an Asia/Bangkok value labels itself Asia/Phnom_Penh
  // (identical UTC+7 clock) -- naming only, formatting stays untouched.
  const appliedTimezone = fmtTimezoneLabel(settings?.display_timezone || displayTimezone)
  const mode = syncUrl ? (isAutoDetected(syncUrl) ? t('sync_auto_mode') : t('manual')) : t('not_connected')
  const ws = syncUrl ? (syncConnected ? t('connected') : t('reconnecting')) : t('not_connected')

  const driftLabel = drift === null
    ? '--'
    : Math.abs(drift) < 1000
      ? t('sync_drift_ok').replace('{n}', String(drift))
      : t(Math.abs(drift) < 10000 ? 'sync_drift_small' : 'sync_drift_large').replace('{n}', (drift / 1000).toFixed(1))

  const driftColor = drift === null
    ? 'text-gray-400'
    : Math.abs(drift) < 1000
      ? 'text-green-600 dark:text-green-400'
      : Math.abs(drift) < 10000
        ? 'text-yellow-600'
        : 'text-red-600'

  return (
    <div className="space-y-3 px-4 py-3 text-xs">
      <div className="space-y-1">
        <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-700 dark:text-gray-300">{t('sync_connection')}</p>
        <StatusRow label={t('sync_mode')} value={mode} />
        <StatusRow label={t('sync_manual_url')} value={syncUrl || t('none')} mono />
        <StatusRow label={t('sync_websocket')} value={ws} />
      </div>

      <div className="space-y-1 border-t border-gray-100 pt-2 dark:border-gray-700">
        <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-700 dark:text-gray-300">{t('sync_client_this_device')}</p>
        <StatusRow label={t('local_time')} value={fmt(clientTime)} mono />
        <StatusRow label={t('display_timezone')} value={appliedTimezone} mono />
        <StatusRow label={t('device_timezone')} value={fmtTimezoneLabel(deviceTimezone)} mono />
      </div>

      {syncUrl ? (
        <div className="space-y-1 border-t border-gray-100 pt-2 dark:border-gray-700">
          <div className="mb-1 flex items-center justify-between">
            <p className="text-xs font-semibold uppercase tracking-wide text-gray-700 dark:text-gray-300">{t('server_time')}</p>
            <button
              onClick={fetchServerTime}
              disabled={fetching}
              className="inline-flex items-center gap-1 text-xs text-blue-600 hover:underline disabled:opacity-50 dark:text-blue-400"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${fetching ? 'animate-spin' : ''}`} />
              {fetching ? t('fetching') : t('refresh')}
            </button>
          </div>

          {serverErr !== null ? (
            <div className="rounded-lg bg-red-50 p-2 text-red-600 dark:bg-red-900/20 dark:text-red-400">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" />
                <span>
                  {t('sync_time_failed')}
                  {serverErr ? <small className="block opacity-70">{serverErr}</small> : null}
                </span>
              </div>
            </div>
          ) : (
            <>
              <StatusRow label={t('server_time')} value={fmt(serverTime)} mono />
              <div className="flex gap-2 py-0.5">
                <span className="w-32 flex-shrink-0 text-gray-500 dark:text-gray-400">{t('sync_drift')}</span>
                <span className={`text-xs font-mono ${driftColor}`}>{driftLabel}</span>
              </div>
              {lastFetch ? <StatusRow label={t('sync_last_checked')} value={fmt(lastFetch)} /> : null}
            </>
          )}

          <div className="mt-1 space-y-0.5 rounded-lg bg-blue-50 p-2 text-blue-700 dark:bg-blue-900/20 dark:text-blue-400">
            <p className="font-semibold">{t('sync_time_handling')}</p>
            <p>{t('sync_time_zone_note')}</p>
            <p>{t('sync_time_history_note')}</p>
            <p>{t('sync_time_clock_note')}</p>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function DiagnosticsPanel({ syncUrl, syncConnected, active = true, initialDebugLog = null }: DiagnosticsPanelProps) {
  const { t } = useApp()
  const [clientLog, setClientLog] = useState<CallLogEntry[]>([])
  const [serverLog, setServerLog] = useState<ServerLogEntry[]>([])
  const [serverInfo, setServerInfo] = useState<ServerInfo | null>(null)
  const [writeErrors, setWriteErrors] = useState<WriteErrorEntry[]>([])
  const [tab, setTab] = useState<DiagnosticsTab>('client')
  const tabRow = useRailFold('')
  const [autoRefresh, setAutoRefresh] = useState(true)
  const mounted = useRef(true)
  const serverLogRequestRef = useRef(0)

  useEffect(() => {
    if (!active) {
      mounted.current = false
      invalidateTrackedRequest(serverLogRequestRef)
      return undefined
    }
    mounted.current = true
    if (getServerApi().getCallLog) setClientLog(getServerApi().getCallLog?.() || [])
    const onErr = (event: Event) => {
      if (!mounted.current) return
      const detail = event instanceof CustomEvent && typeof event.detail === 'object' && event.detail !== null ? event.detail as Partial<WriteErrorEntry> : {}
      setWriteErrors((prev) => [{ ...detail, _id: Date.now() }, ...prev].slice(0, 20))
    }
    window.addEventListener('sync:error', onErr)
    window.addEventListener('sync:write-blocked', onErr)
    return () => {
      mounted.current = false
      invalidateTrackedRequest(serverLogRequestRef)
      window.removeEventListener('sync:error', onErr)
      window.removeEventListener('sync:write-blocked', onErr)
    }
  }, [active])

  const fetchServerLog = useCallback(async () => {
    if (!active || !syncUrl) return
    const requestId = beginTrackedRequest(serverLogRequestRef)
    try {
      const data = await withLoaderTimeout(
        () => getServerApi().getSystemDebugLog(),
        'Server diagnostics',
        SERVER_DIAGNOSTICS_TIMEOUT_MS,
      )
      if (mounted.current && isTrackedRequestCurrent(serverLogRequestRef, requestId)) {
        const normalized = normalizeSystemDebugLog(data)
        setServerLog(normalized.entries)
        setServerInfo({ clients: normalized.clients, uptime: normalized.uptime })
      }
    } catch {
      // keep previous diagnostics visible if the authenticated fetch fails once
    }
  }, [active, syncUrl])

  useEffect(() => {
    if (!initialDebugLog) return
    const normalized = normalizeSystemDebugLog(initialDebugLog)
    setServerLog(normalized.entries)
    setServerInfo({ clients: normalized.clients, uptime: normalized.uptime })
  }, [initialDebugLog])

  useEffect(() => {
    if (!active || !syncUrl || !autoRefresh) return
    // 15s, not 3s -- this debug log is an occasional diagnostics read, not a
    // live feed anything depends on staying under a few seconds stale; 3s
    // was 5x the request volume this view actually needs.
    return startVisibleInterval(() => { void fetchServerLog() }, 15000)
  }, [active, syncUrl, autoRefresh, fetchServerLog])

  const badge = {
    server: 'bg-blue-100 text-blue-700',
    local: 'bg-gray-100 text-gray-600',
  }

  return (
    <div className="mt-6 overflow-hidden rounded-xl border border-gray-200 dark:border-gray-700">
      <div className="flex items-center justify-between border-b border-gray-200 bg-gray-50 px-4 py-2.5 dark:border-gray-700 dark:bg-gray-800">
        <div className="flex items-center gap-3">
          <span className="text-sm font-semibold text-gray-800 dark:text-white">{t('diagnostics')}</span>
          <span className={`h-2 w-2 rounded-full ${syncConnected ? 'bg-green-500' : syncUrl ? 'animate-pulse bg-yellow-400' : 'bg-gray-300'}`} />
          {serverInfo?.clients !== undefined ? <span className="text-xs text-gray-500">{t('sync_online_devices').replace('{n}', String(serverInfo.clients))}</span> : null}
          {serverInfo?.uptime !== undefined ? <span className="text-xs text-gray-500">{t('sync_uptime_seconds').replace('{n}', String(Math.round(serverInfo.uptime)))}</span> : null}
          {writeErrors.length > 0 ? (
            <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs text-red-700">
              {t('sync_write_problems').replace('{n}', String(writeErrors.length))}
            </span>
          ) : null}
        </div>
        <div className="flex gap-2">
          <label htmlFor="server-diagnostics-auto-refresh" className="flex cursor-pointer items-center gap-1 text-xs text-gray-500">
            <input
              id="server-diagnostics-auto-refresh"
              name="server_diagnostics_auto_refresh"
              type="checkbox"
              checked={autoRefresh}
              onChange={(event) => setAutoRefresh(event.target.checked)}
              className="h-3 w-3"
            />
            {t('auto')}
          </label>
          <button onClick={fetchServerLog} className="min-h-10 shrink-0 whitespace-nowrap text-xs text-blue-600 hover:underline sm:min-h-0">{t('refresh')}</button>
          <button onClick={() => { getServerApi().clearCallLog?.(); setClientLog([]) }} className="text-xs text-gray-400 hover:text-red-500">{t('clear')}</button>
        </div>
      </div>

      {writeErrors.length > 0 ? (
        <div className="ui-error mx-4 my-2">
          <p className="mb-1 text-xs font-semibold">{t('sync_write_problems_title')}</p>
          {writeErrors.slice(0, 5).map((entry) => (
            <p key={entry._id} className="truncate text-xs">
              [{entry.ts?.slice(11, 19)}] <strong>{entry.channel}</strong>: {entry.error}
            </p>
          ))}
          <button onClick={() => setWriteErrors([])} className="mt-1 text-xs text-red-400 hover:underline">{t('dismiss')}</button>
        </div>
      ) : null}

      <div ref={tabRow.rowRef} className="flex min-w-0 border-b border-gray-200 dark:border-gray-700">
        {[
          { id: 'client', label: `${t('sync_client_this_device')} (${clientLog.length})` },
          { id: 'server', label: `${t('server')} (${serverLog.length})`, disabled: !syncUrl },
          { id: 'sync-center', label: t('sync_center') },
          { id: 'info', label: t('info') },
        ].map(({ id, label, disabled }) => (
          <button
            key={id}
            disabled={!!disabled}
            onClick={() => setTab(id as DiagnosticsTab)}
            aria-pressed={tab === id}
            className={`min-h-10 shrink-0 whitespace-nowrap border-b-2 px-4 py-2 text-xs font-medium sm:min-h-0 ${tab === id ? 'border-blue-500 text-blue-600' : 'border-transparent text-gray-500'} ${disabled ? 'cursor-not-allowed opacity-40' : ''}`}
          >
            {label}
          </button>
        ))}
        {tabRow.folds ? <RailMore moreRef={tabRow.moreRef} hidden={tabRow.hidden} rowLabel={t('server')} className="inline-flex h-10 min-w-10 items-center justify-center text-gray-500" /> : null}
      </div>

      <div className="overflow-y-auto bg-white dark:bg-gray-900" style={{ maxHeight: 280 }}>
        {tab === 'client' ? (
          <div className="px-3 py-2">
            {clientLog.length === 0 ? (
              <p className="py-4 text-center text-xs text-gray-400">{t('sync_no_calls')}</p>
            ) : clientLog.map((entry, index) => (
              <div key={index} className={`flex items-center gap-2 border-b border-gray-50 py-1 font-mono text-xs dark:border-gray-700/30 ${entry.ok === false ? 'bg-red-50 dark:bg-red-900/10' : ''}`}>
                <span className="w-16 flex-shrink-0 text-gray-400">{entry.ts?.slice(11, 19)}</span>
                <span className={`flex-shrink-0 rounded px-1 text-xs ${badge[entry.source === 'server' ? 'server' : 'local']}`}>{entry.source || 'local'}</span>
                <span className={`flex-1 truncate ${entry.ok === false ? 'text-red-600' : 'text-gray-800 dark:text-gray-200'}`}>{entry.channel}</span>
                <span className="flex-shrink-0 text-gray-400">{entry.ms}ms</span>
                <span className={entry.ok === false ? 'text-red-500' : 'text-green-500'}>{entry.ok === false ? 'x' : 'ok'}</span>
              </div>
            ))}
          </div>
        ) : null}

        {tab === 'server' ? (
          <div className="px-3 py-2">
            {serverLog.length === 0 ? (
              <p className="py-4 text-center text-xs text-gray-400">{t(syncUrl ? 'sync_no_server_records' : 'sync_no_server')}</p>
            ) : serverLog.map((entry, index) => (
              <div key={index} className="flex items-center gap-2 border-b border-gray-50 py-1 font-mono text-xs dark:border-gray-700/30">
                <span className="w-16 text-gray-400">{entry.ts?.slice(11, 19)}</span>
                <span className="flex-1 truncate text-gray-800 dark:text-gray-200">{entry.channel}</span>
                <span className="text-gray-400">{entry.ms}ms</span>
                <span className={entry.ok ? 'text-green-500' : 'text-red-500'}>{entry.ok ? 'ok' : 'x'}</span>
              </div>
            ))}
          </div>
        ) : null}

        {tab === 'sync-center' ? (
          <div className="space-y-3 px-3 py-3 text-xs text-gray-700 dark:text-gray-200">
            <div className="rounded-lg border border-gray-200 p-3 dark:border-gray-700">
              <div className="mb-2 font-semibold text-gray-900 dark:text-white">{t('sync_center')}</div>
              <div className="grid gap-2 sm:grid-cols-3">
                <span>{t('sync_security_line')}</span>
              </div>
            </div>
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-800 dark:border-amber-800 dark:bg-amber-950/20 dark:text-amber-200">
              {t('sync_access_advice')}
            </div>
          </div>
        ) : null}

        {tab === 'info' ? <InfoTab syncUrl={syncUrl} syncConnected={syncConnected} active={active} /> : null}
      </div>
    </div>
  )
}

export default function ServerPage() {
  const { t, notify, syncUrl, updateSyncUrl, user } = useApp()
  const { syncConnected } = useSync()
  const isActive = useIsPageActive('server')
  const [urlInput, setUrlInput] = useState('')
  const [securityConfig, setSecurityConfig] = useState<SystemConfig | null>(null)
  const [serverBootstrapDebugLog, setServerBootstrapDebugLog] = useState<unknown>(null)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<SyncTestResult | null>(null)
  const [onlineCount, setOnlineCount] = useState<number | null>(null)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const onlineCheckRequestRef = useRef(0)
  const serverBootstrapRequestRef = useRef(0)
  const testSyncInFlightRef = useRef(false)

  const autoDetected = isAutoDetected(syncUrl)
  const hasServer = !!(syncUrl?.trim())

  useEffect(() => {
    setUrlInput(syncUrl || '')
  }, [syncUrl])

  useEffect(() => {
    if (!isActive || !syncUrl) {
      if (!isActive) invalidateTrackedRequest(onlineCheckRequestRef)
      setOnlineCount(null)
      return
    }

    const check = async () => {
      const requestId = beginTrackedRequest(onlineCheckRequestRef)
      const timeout = timeoutSignal(4000)
      try {
        const res = await fetch(`${syncUrl}/health`, {
          signal: timeout.signal,
          headers: { 'bypass-tunnel-reminder': 'true' },
        })
        if (res.ok) {
          const data = await res.json().catch(() => ({}))
          if (!isTrackedRequestCurrent(onlineCheckRequestRef, requestId)) return
          setOnlineCount(typeof data?.clients === 'number' ? data.clients : null)
        }
      } catch {} finally {
        timeout.clear()
      }
    }

    const initialTimer = window.setTimeout(check, SERVER_ONLINE_CHECK_READY_DELAY_MS)
    const stopPolling = startVisibleInterval(() => { void check() }, 10000)
    return () => {
      window.clearTimeout(initialTimer)
      stopPolling()
    }
  }, [isActive, syncUrl, syncConnected])
  useEffect(() => () => {
    invalidateTrackedRequest(onlineCheckRequestRef)
  }, [])

  useEffect(() => {
    if (!isActive) {
      invalidateTrackedRequest(serverBootstrapRequestRef)
      return
    }
    const loadServerBootstrap = async () => {
      const requestId = beginTrackedRequest(serverBootstrapRequestRef)
      try {
        const bootstrap = await withLoaderTimeout(
          () => {
            const api = getServerApi()
            if (!api.getSystemBootstrap) throw new Error('Server bootstrap unavailable')
            return api.getSystemBootstrap()
          },
          'Server bootstrap',
          SERVER_BOOTSTRAP_TIMEOUT_MS,
        )
        if (!isTrackedRequestCurrent(serverBootstrapRequestRef, requestId)) return
        const normalized = normalizeSystemBootstrap(bootstrap)
        if (normalized.config) setSecurityConfig(normalizeSystemConfig(normalized.config))
        if (normalized.debugLog) setServerBootstrapDebugLog(normalized.debugLog)
      } catch {
        const requestId = beginTrackedRequest(serverBootstrapRequestRef)
        try {
          const config = await withLoaderTimeout(
            () => getServerApi().getSystemConfig?.(),
            'Sync settings',
            SERVER_SECURITY_CONFIG_TIMEOUT_MS,
          )
          if (!isTrackedRequestCurrent(serverBootstrapRequestRef, requestId)) return
          if (config) setSecurityConfig(normalizeSystemConfig(config))
        } catch {}
      }
    }
    loadServerBootstrap()
  }, [isActive, syncUrl, syncConnected])
  useEffect(() => () => {
    invalidateTrackedRequest(serverBootstrapRequestRef)
  }, [])

  async function handleTest() {
    const url = urlInput.trim().replace(/\/$/, '')
    if (!url) {
      setTestResult({ ok: false, message: t('sync_url_required') })
      return
    }

    if (!beginSingleAction(testSyncInFlightRef, { blocked: testing })) return
    setTestResult(null)
    setTesting(true)
    try {
      const result = await withLoaderTimeout(
        () => getServerApi().testSyncServer(url),
        'Test sync server',
        SERVER_SYNC_TEST_TIMEOUT_MS,
      )
      setOnlineCount(result.clients ?? null)
      const online = typeof result.clients === 'number' ? ` - ${t('sync_online_devices').replace('{n}', String(result.clients))}` : ''
      setTestResult(result.ok
        ? { ok: true, message: `${t('connected')}${online}` }
        : { ok: false, message: t('sync_test_failed'), detail: result.message })
    } catch (error) {
      setTestResult({ ok: false, message: t('sync_test_failed'), detail: getErrorMessage(error, '') })
    } finally {
      finishSingleAction(testSyncInFlightRef)
      setTesting(false)
    }
  }

  function handleSave() {
    const url = urlInput.trim().replace(/\/$/, '')
    updateSyncUrl(url || null)
    if (url) notify(t('sync_saved_reconnecting'), 'success')
    else notify(t('sync_disconnected_notice'), 'warning')
  }

  function handleDisconnect() {
    setUrlInput('')
    setTestResult(null)
    setOnlineCount(null)
    updateSyncUrl(null)
    notify(t('sync_disconnected_notice'), 'warning')
  }

  return (
    <div className="page-scroll p-4 sm:p-6">
      <div className="mx-auto max-w-5xl space-y-5">
        <PageHeader
          icon={Server}
          tone="blue"
          title={t('sync_server_title')}
          subtitle={t('sync_server_desc')}
        />

        <div className={`card flex items-center gap-4 p-4 ${
          hasServer && syncConnected ? 'border-green-300 dark:border-green-700' :
          hasServer ? 'border-yellow-300 dark:border-yellow-700' : ''
        }`}>
          <div className={`flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full ${
            hasServer && syncConnected ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300' :
            hasServer ? 'bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-300' : 'bg-gray-100 text-gray-500 dark:bg-gray-800 dark:text-gray-400'
          }`}>
            {hasServer && syncConnected ? <Wifi className="h-5 w-5" /> : <WifiOff className="h-5 w-5" />}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-gray-900 dark:text-white">
              {t(hasServer && syncConnected ? 'sync_connected_label' : hasServer ? 'sync_connecting_label' : 'not_connected')}
              {autoDetected ? (
                <span className="rounded-full bg-green-100 px-2 py-0.5 text-xs font-normal text-green-700 dark:bg-green-900/30 dark:text-green-400">
                  {t('sync_auto_detected')}
                </span>
              ) : null}
            </div>
            {hasServer ? <div className="mt-0.5 truncate font-mono text-xs text-gray-500 dark:text-gray-400">{syncUrl}</div> : null}
            {onlineCount !== null ? <div className="mt-0.5 text-xs text-blue-600 dark:text-blue-400">{t('sync_online_devices').replace('{n}', String(onlineCount))}</div> : null}
            {!hasServer ? <div className="mt-0.5 text-xs text-gray-400"><Sentences text={t('sync_local_only_desc')} /></div> : null}
          </div>
          {hasServer ? <button onClick={handleDisconnect} className="btn-danger flex-shrink-0 px-3 py-1 text-xs">{t('sync_disconnect')}</button> : null}
        </div>

        {autoDetected && syncConnected ? (
          <div className="card border-green-200 bg-green-50 p-5 dark:border-green-800 dark:bg-green-900/20">
            <div className="flex items-start gap-3">
              <CheckCircle2 className="mt-0.5 h-7 w-7 flex-shrink-0 text-green-600 dark:text-green-400" />
              <div>
                <p className="mb-1 font-semibold text-green-800 dark:text-green-200">{t('sync_you_are_set')}</p>
                <p className="text-sm text-green-700 dark:text-green-300">
                  {t('sync_auto_connected_desc')}
                  {' '}
                  <span className="break-all font-mono font-medium">{syncUrl}</span>
                </p>
              </div>
            </div>
          </div>
        ) : (
          <div className="card border-blue-200 bg-blue-50 p-5 dark:border-blue-800 dark:bg-blue-900/20">
            <p className="mb-3 font-semibold text-blue-800 dark:text-blue-300">{t('sync_how_to_connect')}</p>
            <ol className="space-y-3 text-sm text-blue-700 dark:text-blue-300">
              <li className="flex gap-2">
                <span className="flex-shrink-0 font-bold text-blue-800 dark:text-blue-200">1.</span>
                <div>
                  <p className="font-medium text-blue-800 dark:text-blue-200">{t('sync_step1_title')}</p>
                  <p className="mt-0.5"><Sentences text={t('sync_step1_desc')} /></p>
                </div>
              </li>
              <li className="flex gap-2">
                <span className="flex-shrink-0 font-bold text-blue-800 dark:text-blue-200">2.</span>
                <div>
                  <p className="font-medium text-blue-800 dark:text-blue-200">{t('sync_step2_title')}</p>
                  <p className="mt-0.5"><Sentences text={t('sync_step2_desc')} /></p>
                </div>
              </li>
              <li className="flex gap-2">
                <span className="flex-shrink-0 font-bold text-blue-800 dark:text-blue-200">3.</span>
                <div>
                  <p className="font-medium text-blue-800 dark:text-blue-200">{t('sync_step3_title')}</p>
                </div>
              </li>
            </ol>
          </div>
        )}

        <div>
          <button
            onClick={() => setShowAdvanced((value) => !value)}
            className="flex items-center gap-1 text-sm text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
          >
            {showAdvanced ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            <span>{t('sync_advanced_settings')} {autoDetected ? `(${t('sync_auto_detected')})` : ''}</span>
          </button>

          {showAdvanced ? (
            <div className="card mt-2 space-y-4 p-5">
              {autoDetected ? (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-700 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-300">
                  <Sentences text={t('sync_auto_detected_note')} />
                </div>
              ) : null}

              <div>
                <label htmlFor="server-manual-url" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">{t('sync_manual_url')}</label>
                <input
                  id="server-manual-url"
                  name="server_manual_url"
                  type="url"
                  autoComplete="url"
                  value={urlInput}
                  onChange={(event: ChangeEvent<HTMLInputElement>) => { setUrlInput(event.target.value); setTestResult(null) }}
                  placeholder="https://admin.example.com"
                  className="input text-sm"
                />
                <p className="mt-1 text-xs text-gray-400"><Sentences text={t('sync_manual_url_hint')} /></p>
              </div>

              {securityConfig ? (
                <div className="rounded-lg border border-gray-200 bg-gray-50 p-3 text-xs text-gray-600 dark:border-gray-700 dark:bg-gray-800/60 dark:text-gray-300">
                  <p><strong>{t('sync_detected_mode')}</strong> {securityConfig.accessMode || (securityConfig.runtime === 'cloudflare-workers' ? 'Cloudflare' : '--')}</p>
                  <p><strong>{t('sync_sign_in')}</strong> {t('sync_sign_in_normal')}</p>
                  <p><strong>{t('sync_path')}</strong> {t(securityConfig.accessMode === 'tailscale-private' ? 'sync_path_private' : 'sync_path_web')}</p>
                </div>
              ) : null}

              {testResult ? (
                <div className={`flex items-start gap-2 rounded-lg border px-4 py-3 text-sm ${
                  testResult.ok ? 'border-green-200 bg-green-50 text-green-700 dark:bg-green-900/20' : 'border-red-200 bg-red-50 text-red-700 dark:bg-red-900/20'
                }`}>
                  {testResult.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 flex-shrink-0" /> : <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0" />}
                  <span>
                    {testResult.message}
                    {testResult.detail ? <small className="block opacity-70">{testResult.detail}</small> : null}
                  </span>
                </div>
              ) : null}

              <div className="flex flex-wrap gap-3 pt-1">
                <button onClick={handleTest} disabled={testing || !urlInput.trim()} className="btn-secondary inline-flex items-center gap-2 disabled:opacity-40">
                  <RefreshCw className={`h-4 w-4 ${testing ? 'animate-spin' : ''}`} />
                  {t(testing ? 'testing' : 'sync_test')}
                </button>
                <button onClick={handleSave} className="btn-primary">{t('sync_save_connect')}</button>
                {hasServer ? <button onClick={handleDisconnect} className="btn-danger">{t('sync_disconnect')}</button> : null}
              </div>
            </div>
          ) : null}
        </div>

        <div className="card bg-gray-50 p-4 text-sm text-gray-600 dark:bg-gray-800/50 dark:text-gray-400">
          <strong className="text-gray-700 dark:text-gray-300">{t('offline_first')} </strong>
          <Sentences text={t('offline_first_desc')} />
        </div>

        {isAdminControlUser(user) ? <ReadSwitchesPanel /> : null}

        <DiagnosticsPanel syncUrl={syncUrl} syncConnected={syncConnected} active={isActive} initialDebugLog={serverBootstrapDebugLog} />
      </div>
    </div>
  )
}
