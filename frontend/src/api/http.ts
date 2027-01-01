/**
 * api/http.ts - HTTP client for the sync server.
 *
 * Provides:
 *   apiFetch(method, path, body)  - typed JSON fetch with cookie credentials and timeout
 *   isNetErr(err)                 - classify network errors (vs server errors)
 *   readCache / writeCache        - short-lived in-memory read cache (20 s TTL)
 *   route(channel, serverFn, localFn, isWrite) - smart dispatcher used by every api/* module
 *
 * Consumers import from this file; they never access syncServerUrl directly.
 * Call setSyncServerUrl() and setSyncToken() from AppContext or web-api bootstrap.
 */

import { SYNC } from '../constants.ts'
import { getClientMetaHeaders as sharedGetClientMetaHeaders } from '../utils/deviceInfo.ts'
import { createSyncErrorId } from '../utils/syncProblemLifecycle.ts'
import { timeoutSignal } from '../utils/abortTimeout.ts'
import { assertNoUnresolvedSignout, assertSignoutIntentCurrent, confirmSignoutIntent, setSignoutStatus, signoutError, signoutOrganizationMatches, type SignoutIntent } from './unresolvedSignout.ts'
import { assertActorReadScope, assertActorSessionDispatchAllowed, assertActorWriteIdentity, beginActorCookieMutation, finishActorCookieMutation, prepareActorOauthCookieRedirect, isActorCookieMutationPending, captureActorReadScope, captureActorWriteIdentity, invalidateActorReadChannel, isActorReadScopeCurrent, isActorWriteIdentityCurrent, markActorReadResult, type ActorReadScope, type ActorWriteIdentity } from './actorReadScope.ts'
import {
  getSyncServerUrl,
  getSyncToken,
} from './httpState.ts'
import { recordServerSignals } from './serverSignals.ts'
import { announceProductNotes } from './productNotes.ts'
import { invalidationsForChannelFamily, invalidationsForWritePath } from './writeInvalidation.ts'
import { noteOwnWriteForBell } from './bellFreshness.ts'
import { epochEchoCount } from './dataEpoch.ts'
import {
  READ_BUDGET_PAUSED_KEY, READ_BUDGET_PAUSED_MESSAGE, isReadBudgetCode, noteReadBudgetShed, observeReadBudgetZone, readBudgetHold,
  readBudgetSentence, retryAfterSeconds, type ReadBudgetPause,
} from './readBudgetShed.ts'
// The disabled-branch redirect and the Khmer refusal restatement load on the refusal path only, so the storefront's
// catalog closure (which shares this module) does not carry them.
const BRANCH_REDIRECT_HEADER = 'X-Branch-Redirect'
const BRANCH_REDIRECT_CODES: ReadonlySet<string> = new Set(['branch_redirect_required', 'branch_redirect_target_invalid'])

export {
  getSyncServerUrl,
  getSyncToken,
  setSyncServerUrl,
  setSyncToken,
} from './httpState.ts'

declare const __FRONTEND_BUILD_HASH__: string | undefined
declare const __FRONTEND_BUILD_REVISION__: string | undefined

type LooseRecord = Record<string, any>
type ApiRuntimeError = Error & LooseRecord
type CacheEntry = { data: any; ts: number; scope: ActorReadScope }
type CacheState = { data: any; stale: boolean }
type ReadCacheToken = { channel: string; valid: boolean; pending: number; scope: ActorReadScope; echoes: number }
type InflightWrite = { promise: Promise<any>; startedAt: number }
// `epoch` is _readEpoch when the read started; see apiFetchOnce's read dedupe.
type InflightRead = InflightWrite & { epoch: number }
// RouteFn optionally receives the AbortSignal for the search group it was
// dispatched under (see `searchGroup` on RouteOptions below and
// `beginSearchGroup`/`endSearchGroup`). Existing zero-arg closures
// (`() => apiFetch(...)`) remain valid RouteFn values -- TS accepts a
// function with fewer params wherever one with more (optional) params is
// expected -- so this is additive and doesn't require touching every
// existing route() caller, only the ones that opt into a searchGroup.
type RouteFn<T = any> = (signal?: AbortSignal) => T | Promise<T>
const ACTOR_RECOVERY_READ = Symbol('actor-recovery-read')
// `branchRedirect`: the active branch the operator confirmed for a change addressed to a disabled branch, sent as
// X-Branch-Redirect (api/branchRedirect.ts). Set by apiFetch's own retry, or by a caller that asked up front.
/** `changesNoRecord`: a POST that only asks or answers (a request for an OK), so every read this device holds stays right. */
type ApiFetchOptions = { skipWriteDedupe?: boolean; signal?: AbortSignal; actorRecovery?: symbol; signoutRecovery?: string; branchRedirect?: number; changesNoRecord?: boolean }

/** The sole quarantine exception: no shared route cache, local fallback,
 * embedded bootstrap, mutation or general private-read bypass. */
export function readActorSessionRecoveryBootstrap(): Promise<any> {
  assertNoUnresolvedSignout()
  if (isActorCookieMutationPending()) return Promise.reject(Object.assign(new Error('Authentication is still in progress in another tab.'), { code: 'actor_session_quarantined', outcome: 'not_dispatched' }))
  return apiFetch('GET', '/api/auth/bootstrap', undefined, 8000, { actorRecovery: ACTOR_RECOVERY_READ })
}

/** Never use cached/embedded bootstrap or the broad invalid-session classifier
 * to prove logout. This exact no-store endpoint confirms the current cookie. */
export async function recoverUnresolvedSignout(intent: SignoutIntent, retryLogout = false): Promise<void> {
  const token = intent.token
  const probe = async (): Promise<boolean> => {
    const current = assertSignoutIntentCurrent(token)
    if (isActorCookieMutationPending()) throw signoutError()
    try {
      const response = await apiFetch('GET', '/api/sync/owner', undefined, 8000, { signoutRecovery: token })
      assertSignoutIntentCurrent(token)
      if (response?.owner?.actor_id !== current.actor_id || !signoutOrganizationMatches(current.organization_id, response?.owner?.organization_id)
        || response?.owner?.authority !== current.authority) {
        throw Object.assign(signoutError(), { code: 'signout_actor_changed' })
      }
      return false
    } catch (error) {
      const detail = error as { status?: unknown; code?: unknown }
      assertSignoutIntentCurrent(token)
      if (detail.status === 401 && detail.code === 'invalid_session' && !isActorCookieMutationPending()) {
        await confirmSignoutIntent(token)
        return true
      }
      throw error
    }
  }
  try {
    setSignoutStatus('signout-checking')
    if (await probe()) return
    if (retryLogout) {
      const current = assertSignoutIntentCurrent(token)
      try {
        await apiFetch('POST', '/api/auth/logout', {
          expected_actor_id: current.actor_id, expected_organization_id: current.organization_id,
        }, 8000, { signoutRecovery: token, skipWriteDedupe: true })
      } catch { /* An unknown acknowledgment is resolved by the fresh probe below. */ }
      if (await probe()) return
    }
    throw signoutError()
  } catch (error) {
    setSignoutStatus((error as { code?: string })?.code === 'signout_actor_changed' ? 'signout-different-account' : 'signout-unresolved')
    throw error
  }
}
type RouteOptions = {
  isWrite?: boolean
  writeScope?: ActorReadScope
  // The Stock Session's writes: refused only when the owner changes, not on same-user churn.
  writeIdentity?: ActorWriteIdentity
  raceLocalFallback?: boolean
  staleWhileRevalidate?: boolean
  signal?: AbortSignal
  // Most reads retain one retry for a transient connection failure. A caller
  // with one outer deadline can disable retry specifically after apiFetch's
  // own timeout, while still retrying an immediate failure such as
  // `Failed to fetch` within that outer deadline.
  retryTimedOutRead?: boolean
  // Skip the fresh/stale read cache for this call (in-flight dedupe still
  // applies, and the answer still refreshes the cache for other readers).
  // For a caller polling faster than CACHE_TTL, which would otherwise be
  // handed the same cached answer until it expires.
  bypassCache?: boolean
  // Opt a read into "only the latest request in this group survives"
  // semantics: starting a new route() call tagged with the same
  // searchGroup aborts whatever request is still in flight for that
  // group. Each distinct search box (products, inventory, POS, each
  // contacts tab, portal) should pass its own stable group name --
  // e.g. 'products:search' -- NOT the per-keystroke cache channel
  // (which already varies per query string and so never groups
  // anything). See beginSearchGroup/endSearchGroup.
  searchGroup?: string
}
type RequestInitWithBody = RequestInit & { body?: string }
type RefreshEventDetail = { reason?: string; channel?: string }
type CallLogEntry = { ts: string; channel: string; source: string; ms: number; ok: boolean }
type RaceReadResult = { source: 'server' | 'local'; data: any }
type RuntimeBuildInfo = { hash?: string; revision?: string; builtAt?: string }
type ServerHealthProbeResult = {
  online: boolean
  status: number
  cloudflareAccessRequired: boolean
  payload: LooseRecord | null
  runtimeMismatch?: boolean
}

// ?€?€?€ Mutable connection state (module-level, intentionally not React state) ?€?€?€
const RECONNECT_REFRESH_CHANNELS = [
  'settings',
  'products',
  'inventory',
  'sales',
  // The Expenses list carries courier rows through sales and no longer reloads on a 'sales' push, so a
  // reconnect or a new data epoch (restore, cutover, maintenance clear, reset) must refresh it by name.
  'fees',
  'returns',
  'customers',
  'suppliers',
  'delivery_contacts',
  'deliveryContacts',
  'branches',
  'dashboard',
  'catalog',
  'files',
  'audit_log',
  'users',
  // Was missing entirely -- PATCH /api/roles/:id broadcasts a 'roles'
  // channel (cloudflare/src/routes/users.ts) but nothing here ever forced
  // a stale roles list to refresh after a reconnect, matching 'users'
  // (its sibling entity) rather than being the one broadcast channel this
  // list silently dropped.
  'roles',
  'pendingActions',
]

// ?€?€?€ In-memory read cache with request deduplication ?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€
const _cache: Record<string, CacheEntry> = {}
const _inflight: Record<string, Promise<any>> = {}  // Track in-flight requests to dedupe
const _inflightStartedAt: Record<string, number> = {}
const _inflightScopes = new WeakMap<Promise<any>, ActorReadScope>()
// Every local contender (including deduped callers) observes the same server
// acceptance boundary. Weak ownership retains no completed request history.
const _successfulServerReads = new WeakSet<Promise<any>>()
// Only pending work owns tokens; completed query keys leave no generation map.
const _readCacheTokens = new Set<ReadCacheToken>()
const _writeInflight = new Map<string, InflightWrite>()
// Identical concurrent GETs share one network call (apiFetchOnce). A GET that started before a data-change
// invalidation may predate the change, so it is joined only while _readEpoch (bumped by every such
// invalidation) is the value it started under.
const _readInflight = new Map<string, InflightRead>()
let _readEpoch = 0
const _apiMismatchCooldown = new Map<string, { error: ApiRuntimeError; until: number }>()
const CACHE_TTL   = 20_000   // 20 seconds
const OWNER_PROBE_PATH = '/api/sync/owner'
const INFLIGHT_REUSE_WINDOW_MS = Math.max(SYNC.REQUEST_TIMEOUT_MS || 15_000, 15_000)
const WRITE_INFLIGHT_REUSE_WINDOW_MS = Math.max(SYNC.REQUEST_TIMEOUT_MS || 15_000, 15_000)
const API_MISMATCH_COOLDOWN_MS = 30_000
const TRANSIENT_GATEWAY_STATUSES = new Set([502, 503, 504])
const CLOUDFLARE_ACCESS_LOGIN_RE = /(?:^|\/\/)[^/]*cloudflareaccess\.com\/cdn-cgi\/access\/login|\/cdn-cgi\/access\/login/i
const HEALTH_CHECK_INTERVAL_MS = 30_000
// While the sync socket is open and answering pings (the hub pongs every 25 s
// and websocket.ts closes it after 55 s of silence), the socket already proves
// the server is reachable, so the 30 s /health probe only needs to run often
// enough to keep its other job: noticing that the Worker was redeployed under a
// long-lived tab (checkRuntimeVersionFromHealth). A redeploy also drops every
// socket, and the reconnect probes at once (see ensureHealthLifecycleListeners).
const HEALTH_CHECK_SOCKET_LIVE_INTERVAL_MS = 5 * 60_000
const HEALTH_CHECK_INITIAL_DELAY_MS = 2_500
const HEALTH_PROBE_TIMEOUT_MS = 4_000
const HEALTH_PROBE_REUSE_MS = 8_000
const HEALTHY_SERVER_LOCAL_FALLBACK_MS = 350
export const FRONTEND_BUILD_INFO = {
  hash: typeof __FRONTEND_BUILD_HASH__ !== 'undefined' ? String(__FRONTEND_BUILD_HASH__ || '') : 'dev',
  revision: typeof __FRONTEND_BUILD_REVISION__ !== 'undefined' ? String(__FRONTEND_BUILD_REVISION__ || '') : 'dev',
}

function getSameOriginApiBaseUrl(): string {
  if (typeof window === 'undefined') return ''
  try {
    return String(window.location?.origin || '').replace(/\/$/, '')
  } catch (_) {
    return ''
  }
}

function getReadServerBaseUrl(): string {
  return String(getSyncServerUrl() || getSameOriginApiBaseUrl() || '').replace(/\/$/, '')
}

function hasStoredAuthSession(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return !!(window.sessionStorage.getItem('businessos_user') || window.localStorage.getItem('businessos_user'))
  } catch (_) {
    return false
  }
}

function isProtectedAdminHost(): boolean {
  if (typeof window === 'undefined') return false
  try {
    const hostname = String(window.location?.hostname || '').trim()
    return /^admin\./i.test(hostname) && !/^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0)$/i.test(hostname)
  } catch (_) {
    return false
  }
}

const REQUIRED_RUNTIME_API_PATTERNS = [
  /^\/api\/products\/search(?:\?|$)/,
  /^\/api\/products\/filters(?:\?|$)/,
  /^\/api\/inventory\/products\/search(?:\?|$)/,
  /^\/api\/portal\/catalog\/products\/search(?:\?|$)/,
]

function normalizeApiPath(path: unknown): string {
  const value = String(path || '')
  if (!value) return ''
  try {
    if (/^https?:\/\//i.test(value)) {
      const url = new URL(value)
      return `${url.pathname}${url.search || ''}`
    }
  } catch (_) {}
  return value
}

export function isRequiredRuntimeApiPath(path: unknown): boolean {
  const normalized = normalizeApiPath(path)
  return REQUIRED_RUNTIME_API_PATTERNS.some((pattern) => pattern.test(normalized))
}

function getApiMismatchKey(path: unknown): string {
  return normalizeApiPath(path).split('?')[0]
}

export function getApiVersionMismatchCooldown(path: unknown): ApiRuntimeError | null {
  const key = getApiMismatchKey(path)
  const record = _apiMismatchCooldown.get(key)
  if (!record) return null
  if (Date.now() > record.until) {
    _apiMismatchCooldown.delete(key)
    return null
  }
  return record.error
}

function dispatchApiVersionMismatch(error: ApiRuntimeError): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent('runtime:api-mismatch', {
    detail: {
      path: error.path,
      status: error.status,
      code: error.code,
      frontend: FRONTEND_BUILD_INFO,
      message: error.message,
      ts: new Date().toISOString(),
    },
  }))
}

export function createApiVersionMismatchError(path: unknown, status = 404): ApiRuntimeError {
  const normalizedPath = getApiMismatchKey(path)
  const error = new Error('A server update is required. The app is using newer catalog APIs than the running server provides.') as ApiRuntimeError
  error.status = status
  error.code = 'api_version_mismatch'
  error.path = normalizedPath
  error.reason = 'missing_required_api'
  error.frontend = FRONTEND_BUILD_INFO
  return error
}

export function isApiVersionMismatchError(error: any): boolean {
  return !!(error && (error.code === 'api_version_mismatch' || error.reason === 'missing_required_api'))
}

export function markApiVersionMismatch(path: unknown, status = 404): ApiRuntimeError {
  const error = createApiVersionMismatchError(path, status)
  _apiMismatchCooldown.set(getApiMismatchKey(path), {
    error,
    until: Date.now() + API_MISMATCH_COOLDOWN_MS,
  })
  dispatchApiVersionMismatch(error)
  return error
}

export function cacheGet(key: string): any {
  const e = _cache[key]
  return (e && isActorReadScopeCurrent(e.scope) && Date.now() - e.ts < freshCacheTtl(key)) ? e.data : null
}
export function cacheSet(key: string, data: any): void  { _cache[key] = { data, ts: Date.now(), scope: captureActorReadScope(key) } }
export function cacheEvictValue(key: string, value: unknown): void {
  const entry = _cache[key]
  if (entry && entry.data === value && isActorReadScopeCurrent(entry.scope)) delete _cache[key]
}
// Stable lookup lists change only through writes that push their own channel (categories/units
// also follow product values, see DERIVED_READ_PREFIXES). While the sync socket is open every
// change clears the entry, so it may outlive CACHE_TTL; the socket opening drops the entries read
// before it (a closed socket may have missed a push). Exact keys only: stock, permission, role,
// user and session reads keep CACHE_TTL.
const SOCKET_BACKED_LOOKUP_TTL_MS: Record<string, number> = {
  'branches:get': 5 * 60_000,
  'categories:get': 5 * 60_000,
  'units:get': 5 * 60_000,
}
function freshCacheTtl(key: string): number {
  const lookupTtl = SOCKET_BACKED_LOOKUP_TTL_MS[key]
  return lookupTtl && _syncSocketOpen ? lookupTtl : CACHE_TTL
}

async function trackCacheRead<T>(token: ReadCacheToken, work: () => T | Promise<T>): Promise<T> {
  token.pending++
  if (token.valid) _readCacheTokens.add(token)
  try {
    return await work()
  } finally {
    if (--token.pending === 0) _readCacheTokens.delete(token)
  }
}

function cacheReadResult(token: ReadCacheToken, data: any): boolean {
  // A response that carried a retired data epoch tag came from an isolate still on the old epoch: its body is not stored (api/dataEpoch.ts).
  if (!token.valid || token.echoes !== epochEchoCount() || !isActorReadScopeCurrent(token.scope)) return false
  cacheSet(token.channel, data)
  return true
}

/** The value apiFetch's read dedupe and getAppBootstrap's single flight compare: unchanged means no data-change invalidation since a read began. */
export function currentReadEpoch(): number {
  return _readEpoch
}

/**
 * Drops the cached entries under `prefix` and fences every read in flight from refilling the cache.
 * By default the invalidation says data changed, so a request already in flight may predate the change
 * and is no longer shared: the next caller starts a fresh one (and callers after that share it).
 * `precaution: true` is for an invalidation that does not claim a change (a socket opening, which may
 * have missed a push while closed): the cache is dropped, but the read in flight stays shareable.
 */
export function cacheInvalidate(prefix: string, options: { precaution?: boolean } = {}): void {
  invalidateActorReadChannel(prefix)
  Object.keys(_cache).forEach(k => { if (k.startsWith(prefix)) delete _cache[k] })
  for (const k of Object.keys(_inflight)) {
    if (!k.startsWith(prefix)) continue
    // invalidateActorReadChannel above moved the scope the read began under; a precaution re-stamps it so the read stays
    // shareable, but only for the same account: a read begun under another one is retired like any other.
    const began = _inflightScopes.get(_inflight[k])
    const now = captureActorReadScope(k)
    if (options.precaution && began && began.authority === now.authority) _inflightScopes.set(_inflight[k], now)
    else clearInflight(k)
  }
  if (!options.precaution) _readEpoch++
  for (const token of _readCacheTokens) {
    if (token.channel.startsWith(prefix)) {
      token.valid = false
      _readCacheTokens.delete(token)
    }
  }
}

// Y18: reads DERIVED from an entity die with it. The map lives in api/writeInvalidation.ts (one declarative table, used by
// this channel path, the sync:update listener and apiFetch's own after-write hook).
export function cacheInvalidateWithDerived(prefix: string): void {
  cacheInvalidate(prefix)
  for (const derived of invalidationsForChannelFamily(prefix)) cacheInvalidate(derived)
}

function invalidateAfterMutation(path: string, options: ApiFetchOptions): void {
  if (options.changesNoRecord) return
  const prefixes = invalidationsForWritePath(path)
  // The bell may be 5 minutes old for everyone but the writer: its next read asks the Worker for a fresh answer.
  noteOwnWriteForBell(prefixes, path)
  if (prefixes === null) { cacheInvalidate(''); return }
  for (const prefix of prefixes) cacheInvalidate(prefix)
}
export function cacheClearAll(): void {
  cacheInvalidate('')
  _writeInflight.clear()
  _apiMismatchCooldown.clear()
}

let syncUpdateCacheListenerRegistered = false

// Invalidate only the affected cache group on real sync updates. Cache-refresh
// events are emitted after a background read has already stored fresh data; if
// we clear that cache immediately, pages can fall into refresh churn.
export function ensureSyncUpdateCacheListener(): void {
  if (typeof window === 'undefined' || syncUpdateCacheListenerRegistered) return
  syncUpdateCacheListenerRegistered = true
  window.addEventListener('sync:update', (event) => {
    const detail = ((event as CustomEvent<RefreshEventDetail>)?.detail || {}) as RefreshEventDetail
    if (detail.reason === 'cache-refresh') return
    const channel = getChannelRefreshKey(detail.channel || '')
    if (!channel || channel === 'all' || channel === 'runtime') {
      cacheClearAll()
      return
    }
    cacheInvalidateWithDerived(channel)
  })
}

// ?€?€?€ Logging ring buffer ?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€
let callLog: CallLogEntry[] = []
const MAX_LOG    = 300

function logCall(channel: string, source: string, ms: number, ok = true): void {
  callLog.unshift({ ts: new Date().toISOString(), channel, source, ms, ok })
  if (callLog.length > MAX_LOG) callLog.pop()
}

export function getCallLog(): CallLogEntry[]  { return [...callLog] }
export function clearCallLog(): void { callLog = [] }

function getClientMetaHeaders(): Record<string, string> {
  return sharedGetClientMetaHeaders()
}

// What a body that is not the app's JSON says, by status. The English text is the pack key word for word (km.json has the
// Khmer; restateForeignBodyError swaps it in by error.messageKey). Only a 5xx says the server is unavailable.
export const SERVER_ERROR_PAGE_MESSAGE = 'Server unavailable. Please try again.'
export const FOREIGN_BODY_ERRORS = {
  tooLarge: { key: 'request_too_large', message: 'The request is too large.' },
  rateLimited: { key: 'request_rate_limited', message: 'Too many requests. Please wait a moment and try again.' },
  notFound: { key: 'request_not_found', message: 'Not found.' },
  unavailable: { key: 'server_error_page', message: SERVER_ERROR_PAGE_MESSAGE },
  failed: { key: 'request_failed_page', message: 'The request failed. Please try again.' },
} as const

/** A write whose answer cannot be read: it may have been done. */
export const UNKNOWN_OUTCOME_MESSAGE = { key: 'write_outcome_unknown_bar', message: 'Result unknown. Check the record first.' } as const

function foreignBodyError(status: number): { key: string; message: string } {
  if (status === 413) return FOREIGN_BODY_ERRORS.tooLarge
  if (status === 429) return FOREIGN_BODY_ERRORS.rateLimited
  if (status === 404) return FOREIGN_BODY_ERRORS.notFound
  return status >= 500 ? FOREIGN_BODY_ERRORS.unavailable : FOREIGN_BODY_ERRORS.failed
}

// The Free plan caps D1 at a daily number of rows read and written. Past it every query fails until 00:00 UTC (07:00 in
// Cambodia), and the Worker answers 503 with this code. It is not an outage (the server answers and /health is fine), so
// it never feeds the offline probe or the refresh events; it raises one banner (components/server/D1LimitBanner.tsx),
// blocks saving with the same sentence, and lifts at the first API request that succeeds. While it holds, one cheap read
// a minute (visible tab only) checks whether the day has turned over.
export const D1_DAILY_LIMIT_CODE = 'd1_daily_limit'
export const D1_DAILY_LIMIT_EVENT = 'server:d1-limit'
export const D1_DAILY_LIMIT_KEY = 'd1_daily_limit_banner'
export const D1_DAILY_LIMIT_MESSAGE = 'Daily limit. Nothing saves until 07:00.'

// The database refuses or does not answer: the same bar and recheck for all three. Only the daily limit also blocks
// saving, since the others may lift a moment later.
export const DATABASE_REFUSALS = {
  [D1_DAILY_LIMIT_CODE]: { key: D1_DAILY_LIMIT_KEY, message: D1_DAILY_LIMIT_MESSAGE },
  database_usage_limit: { key: 'database_usage_limit', message: 'Database limit reached. Nothing can be saved.' },
  database_unreachable: { key: 'database_unreachable', message: "The shop's database does not answer, so nothing can be saved." },
} as const
export type DatabaseRefusalCode = keyof typeof DATABASE_REFUSALS

const D1_LIMIT_RECHECK_MS = 60_000
let _databaseRefusal: DatabaseRefusalCode | null = null
let _d1LimitRecheck: ReturnType<typeof setTimeout> | null = null
// One dropped connection is not an outage: the page asks again after three seconds, and only when that fails too the bar says so.
const UNANSWERED_PATIENCE_MS = 3_000
let _unansweredSince = 0

export function getDatabaseRefusal(): DatabaseRefusalCode | null {
  return _databaseRefusal
}

export function isD1DailyLimitActive(): boolean {
  return _databaseRefusal === D1_DAILY_LIMIT_CODE
}

export function isDatabaseRefusal(code: unknown): code is DatabaseRefusalCode {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(DATABASE_REFUSALS, code)
}

// The Worker's refusal becomes the banner sentence, and is not a gateway failure (the server answered).
function noteDatabaseRefusal(error: ApiRuntimeError, code: DatabaseRefusalCode): void {
  error.transientGateway = false
  error.message = DATABASE_REFUSALS[code].message
  error.messageKey = DATABASE_REFUSALS[code].key
  if (code === 'database_unreachable' && !_databaseRefusal) {
    if (!_unansweredSince) { _unansweredSince = Date.now(); scheduleD1LimitRecheck(UNANSWERED_PATIENCE_MS + 100) }
    if (Date.now() - _unansweredSince < UNANSWERED_PATIENCE_MS) return
  }
  setDatabaseRefusal(code)
}

function setDatabaseRefusal(code: DatabaseRefusalCode | null): void {
  if (code === _databaseRefusal) return
  _databaseRefusal = code
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(D1_DAILY_LIMIT_EVENT, { detail: { active: !!code, code } }))
  if (code) scheduleD1LimitRecheck()
}

function noteDatabaseAnswer(): void {
  _unansweredSince = 0
  if (_d1LimitRecheck) { clearTimeout(_d1LimitRecheck); _d1LimitRecheck = null }
  setDatabaseRefusal(null)
}

function scheduleD1LimitRecheck(delayMs = D1_LIMIT_RECHECK_MS): void {
  if (_d1LimitRecheck) return
  _d1LimitRecheck = setTimeout(() => {
    _d1LimitRecheck = null
    if (!_databaseRefusal && !_unansweredSince) return
    const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden'
    const probe = visible ? apiFetch('GET', '/api/branches', undefined, 8000).catch(() => {}) : Promise.resolve()
    void probe.then(() => { if (_databaseRefusal) scheduleD1LimitRecheck() })
  }, delayMs)
}

// Nothing is sent: the database refuses every query until the day turns over.
async function refuseWriteUnderD1Limit(channel: string): Promise<void> {
  if (!isD1DailyLimitActive()) return
  logCall(channel, 'd1-limit-write-blocked', 0, false)
  const error = new Error(D1_DAILY_LIMIT_MESSAGE) as ApiRuntimeError
  error.status = 503
  error.code = D1_DAILY_LIMIT_CODE
  error.messageKey = D1_DAILY_LIMIT_KEY
  error.outcome = 'not_dispatched'
  await restateInKhmer(error)
  throw error
}

// A governor refusal (api/readBudgetShed.ts) is a 429 the server chose to send before it read anything. The call fails with
// a typed error that says when the pause ends; it is not an outage, so no probe, no cache clear and no refresh follows.
function applyReadBudgetPause(error: ApiRuntimeError, pause: ReadBudgetPause, retryAfter: number): void {
  error.transientGateway = false
  error.code = pause.code
  error.retryAfterSeconds = retryAfter
  error.pausedUntilText = pause.timeText
  error.messageKey = READ_BUDGET_PAUSED_KEY
  error.message = readBudgetSentence(READ_BUDGET_PAUSED_MESSAGE, pause.timeText)
  error.outcome = 'not_dispatched'
}

function noteReadBudget(error: ApiRuntimeError, retryHeader: string | null, resetsAt: unknown, method: string, path: string): void {
  const retryAfter = retryAfterSeconds(retryHeader, error.retryAfterSeconds)
  applyReadBudgetPause(error, noteReadBudgetShed({ code: error.code, method, path, resetsAt, retryAfter }), retryAfter)
}

function readBudgetHeldError(held: { pause: ReadBudgetPause; retryAfter: number }): ApiRuntimeError {
  const error = new Error('') as ApiRuntimeError
  error.status = 429
  applyReadBudgetPause(error, held.pause, held.retryAfter)
  return error
}

async function restateInKhmer(error: ApiRuntimeError): Promise<void> {
  if (typeof document === 'undefined' || !String(document.documentElement?.getAttribute('lang') || '').trim().toLowerCase().startsWith('km')) return
  const language = await import('./branchRefusalLanguage.ts')
  await language.restateBranchRefusal(error)
  await language.restateForeignBodyError(error)
}

/** A 200 that is a page and not JSON (a sign-in page of a network): the browser's "Unexpected token '<'" is replaced. It stays a SyntaxError, which the
 *  callers that hold a request read as "unclear". */
async function sayUnreadableAnswer(error: unknown, isMutation: boolean): Promise<never> {
  if (error instanceof SyntaxError) {
    const { key, message } = isMutation ? UNKNOWN_OUTCOME_MESSAGE : FOREIGN_BODY_ERRORS.failed
    Object.assign(error, { message, messageKey: key })
    await restateInKhmer(error as ApiRuntimeError)
  }
  throw error
}

function createApiError(status: number, parsed: LooseRecord | null, text: string): ApiRuntimeError {
  // Every route of this app answers a failure as a JSON object, so a body that is not one came from a layer in front
  // of it (an HTML 503 or 1102 page). Never show that markup to the operator.
  const foreignBody = !(parsed && typeof parsed === 'object') && !!String(text || '').trim() ? foreignBodyError(status) : null
  const error = new Error(foreignBody ? foreignBody.message : (parsed?.error || text || `HTTP ${status}`)) as ApiRuntimeError
  error.status = status
  error.code = foreignBody ? foreignBody.key : (parsed?.code || null)
  if (foreignBody) error.messageKey = foreignBody.key
  if (parsed?.outcome === 'unknown' || parsed?.outcome === 'not_dispatched') error.outcome = parsed.outcome
  if (['refresh_before_create', 'refresh_before_edit', 'retry_same_request'].includes(parsed?.action)) error.action = parsed?.action
  // A refusal that states a wait (a sign-in lockout) keeps it, so the sign-in
  // screen can say it in the operator's language (utils/authErrorText.ts).
  error.retryAfterSeconds = parsed?.retryAfterSeconds ?? null
  // Carry the duplicate/phone-conflict match so a caller (e.g. POS quick-add)
  // can offer to SELECT the existing contact instead of dead-ending on the
  // 409 -- see routes/contacts.ts's duplicateErrorResponse.
  error.duplicate = parsed?.duplicate || null
  // A change addressed to a disabled branch: the branch, its successor and the active targets (api/branchRedirect.ts).
  error.redirect = parsed?.redirect && typeof parsed.redirect === 'object' && !Array.isArray(parsed.redirect) ? parsed.redirect : null
  // Carry the per-branch/per-lot breakdown a 400 stock_choice_required returns,
  // so the caller can open the merge/remove dialog with the real numbers
  // instead of a bare error toast -- see routes/products.ts's merge guard.
  error.stockImpact = parsed?.stockImpact || null
  // ...and whether the two rows are actually the same product (name + barcode
  // + cost), so the same dialog can warn about a cross-identity merge whether
  // it was opened from the preview or from this refusal.
  error.identity = parsed?.identity || null
  // A refusal that is a DECISION rather than a failure, so the merge flow can
  // restate it in the operator's own language instead of showing the server's
  // English sentence: which cost pair was too far apart to be one cost (409
  // cost_outlier_review).
  error.costOutlier = parsed?.costOutlier || null
  // A sale edit refused for its total (409 sale_header_quote_conflict) names
  // the exact quote the Worker would accept and that nothing was written, so
  // the sale detail can offer "Review the updated total" for that request.
  error.header_quote = parsed?.header_quote || null
  error.proven_uncommitted = parsed?.proven_uncommitted === true
  // A Library delete refused as still in use (409 forceable) names what uses
  // the file, so the dialog can switch to its locked / unlock-anyway form.
  error.usage = parsed?.usage || null
  // A product edit refused because somebody else changed these fields (PUT /api/products/:id), so the form can show both values.
  error.changed = Array.isArray(parsed?.changed) ? parsed.changed : null
  error.forceable = parsed?.forceable === true
  error.operationId = parsed?.operationId || null
  // A refusal that names products (an Inventory count whose stock moved since it was counted, an approval line that cannot be applied) keeps the list and, for an approval, the reason of each line.
  // A refused query names the parameter it refused (inventory_check_invalid_query), so the page can drop exactly that filter instead of failing the whole list.
  error.parameter = typeof parsed?.parameter === 'string' ? parsed.parameter : null
  error.productIds = Array.isArray(parsed?.productIds) ? parsed.productIds.filter((id: unknown) => Number.isSafeInteger(id)) : null
  error.refused = Array.isArray(parsed?.refused) ? parsed.refused : null
  // An Inventory count refused for leaving a stocked received date out (409 inventory_check_lots_incomplete) lists, per product, the dates it holds now (the page takes them into its rows and keeps the counts).
  error.lots = Array.isArray(parsed?.lots) ? parsed.lots : null
  error.transientGateway = isTransientGatewayError(status)
  error.conflict = !!parsed?.conflict || parsed?.code === 'write_conflict'
  error.entity = parsed?.entity || null
  error.reason = parsed?.reason || null
  // 403 review_action_full_required names the grant the reviewer lacks (fees:delete, product_cost_edit, ...), so the
  // refusal can be restated in the operator's language (api/branchRuleErrors.ts reviewApprovalRefusalText).
  error.permission = typeof parsed?.permission === 'string' ? parsed.permission : null
  // 409 review_identity_conflict names the product a queued rename now matches, so the Review page can ask the approver to
  // confirm the merge into exactly that product (api/reviewQueueTransport.ts approvePendingAction confirmMergeInto).
  // 409 review_merge_confirm_required / review_merge_target_changed carry the merge preview the approver confirms.
  error.preview = parsed?.preview && typeof parsed.preview === 'object' && !Array.isArray(parsed.preview) ? parsed.preview : null
  const existingProductId = Number(parsed?.existing_product_id)
  error.existingProduct = Number.isSafeInteger(existingProductId) && existingProductId > 0
    ? { id: existingProductId, name: typeof parsed?.existing_product_name === 'string' ? parsed.existing_product_name : null }
    : null
  // RET-D: the record that blocked a stock Revert / Undo / line edit, and
  // where to open it (cloudflare/src/lib/stockRefusalBlocker.ts ->
  // utils/stockRefusal.ts), so the refusal can say WHY and link WHERE.
  error.blocker = parsed?.blocker && typeof parsed.blocker === 'object' && !Array.isArray(parsed.blocker) ? parsed.blocker : null
  error.destination = parsed?.destination && typeof parsed.destination === 'object' && !Array.isArray(parsed.destination) ? parsed.destination : null
  // The values a coded refusal's sentence names (POST /api/returns/bulk's
  // return_restore_over_capacity: product, returned, sold), so the restated
  // sentence keeps them -- see returns/helpers/returnRefusalError.ts.
  error.params = parsed?.params && typeof parsed.params === 'object' && !Array.isArray(parsed.params) ? parsed.params : null
  // R40: a cash refusal says which shift state refused, which way the cash was going, and who can reopen it (the opener or an administrator).
  if (parsed?.code === 'shift_required_for_cash') {
    error.shift_state = parsed.shift_state
    error.direction = parsed.direction
    error.who = parsed.who
    error.opener_name = parsed.opener_name ?? null
  }
  // POST /api/shifts/open's 409 close_previous_shift_first names the earlier-day shift its opener must close first (with the close bound), so a
  // stale POS tab can show that shift's close form (components/pos/ShiftGate.tsx).
  if (parsed?.code === 'close_previous_shift_first') {
    error.previous_open_shift = parsed.previous_open_shift && typeof parsed.previous_open_shift === 'object' ? parsed.previous_open_shift : null
    error.previous_open_close_before = typeof parsed.previous_open_close_before === 'string' ? parsed.previous_open_close_before : null
  }
  // POST /api/returns/bulk's 409 return_cancel_replacement_choice_required lists, per cancelled exchange return, the replacement lines still
  // with the customer, so the cancel dialog can ask about exactly those (components/returns/helpers/returnReplacementCancel.ts).
  error.replacements = Array.isArray(parsed?.replacements) ? parsed.replacements : null
  // 409 return_refund_amount_changed names the returns that now pay back another amount, so the page asks how (components/returns/helpers/refundPartsText.ts).
  error.refunds = Array.isArray(parsed?.refunds) ? parsed.refunds : null
  error.current = parsed?.current || null
  // Older Workers only returned the generic `current` record for a settings
  // conflict. Prefer the newer, intentionally field-scoped payload, but
  // retain that compatibility fallback so an in-flight older deployment
  // cannot turn a recoverable save into a blank/default form.
  error.currentSettings = parsed?.currentSettings || parsed?.current || null
  error.attempted = parsed?.attempted || null
  error.expectedUpdatedAt = parsed?.expectedUpdatedAt || null
  error.actualUpdatedAt = parsed?.actualUpdatedAt || null
  // A count-task refusal's figures and names (open/limit/total/atLeast, who holds it) reach the screen that words them (components/inventory/inventoryCheckTaskText.ts).
  if (typeof parsed?.code === 'string' && parsed.code.startsWith('inventory_check_task_')) {
    for (const key of ['open', 'limit', 'total']) if (typeof parsed[key] === 'number') error[key] = parsed[key]
    if (parsed.atLeast === true) error.atLeast = true
    if (typeof parsed.pickedUpBy === 'string') error.pickedUpBy = parsed.pickedUpBy
    if (typeof parsed.mine === 'boolean') error.mine = parsed.mine
  }
  return error
}

export function isCloudflareAccessRedirectResponse(response: Response | LooseRecord | null | undefined): boolean {
  if (!response) return false
  if (response.type === 'opaqueredirect') return true
  const status = Number(response.status || 0)
  const url = String(response.url || '')
  if (CLOUDFLARE_ACCESS_LOGIN_RE.test(url)) return true
  if (status >= 300 && status < 400) {
    const location = response.headers?.get?.('Location') || response.headers?.get?.('location') || ''
    return CLOUDFLARE_ACCESS_LOGIN_RE.test(location)
  }
  return false
}

/**
 * Detects an error response that almost certainly did not come from this
 * app. Every route in this codebase returns a JSON body of the shape
 * `{ success: false, error, code? }` on failure (see authToken, requireAuth,
 * etc.), so a 401/403/404 with a body that fails to parse as JSON - or that
 * parses but doesn't look like our error shape - is a strong signal that
 * something in front of the app (Cloudflare Access without its usual
 * redirect, a WAF rule, a stale/misrouted edge cache entry) answered
 * instead. Distinguishing this from a real "your session is invalid"
 * response matters: the former should never wipe a perfectly good local
 * session and force a re-login.
 */
function looksLikeEdgeInterferenceResponse(status: number, parsed: LooseRecord | null, text: string): boolean {
  if (![401, 403, 404].includes(status)) return false
  if (parsed && typeof parsed === 'object') {
    // Parses as JSON but doesn't look like anything this app's error
    // middleware would ever emit.
    return typeof parsed.error !== 'string' && typeof parsed.success === 'undefined'
  }
  // Didn't parse as JSON at all. Our API never sends a non-JSON error body,
  // so any non-empty, non-JSON body (an HTML block page, a plain-text
  // "404 Not Found", etc.) means this wasn't our app answering.
  return !!String(text || '').trim()
}

function createEdgeInterferenceError(path: unknown, status: number): ApiRuntimeError {
  const error = new Error(
    'A network or security layer in front of the server blocked this request instead of the app itself. '
    + 'This usually clears up after a refresh; if it keeps happening, check any edge/proxy access policy in front of this domain.',
  ) as ApiRuntimeError
  error.status = status
  // A 404 from the edge says what the operator can act on; the 401/403 sentence above stays.
  if (status === 404) {
    error.message = FOREIGN_BODY_ERRORS.notFound.message
    error.messageKey = FOREIGN_BODY_ERRORS.notFound.key
  }
  error.code = 'edge_interference'
  error.path = normalizeApiPath(path)
  error.reason = 'edge_interference'
  error.transientGateway = true
  return error
}

function createCloudflareAccessError(path: unknown): ApiRuntimeError {
  const error = new Error('Cloudflare Access sign-in is required before the app can reach the server.') as ApiRuntimeError
  error.status = 401
  error.code = 'cloudflare_access_required'
  error.path = normalizeApiPath(path)
  error.reason = 'cloudflare_access_redirect'
  error.transientGateway = false
  return error
}

// S-auth4b owner requirement (27 Sep 2026): while an account must change a
// publicly known password, the Worker refuses every call but its own password
// change and the sign-out probe with 403 password_change_required
// (cloudflare/src/lib/auth.ts requireAuth). Whichever screen made the call,
// AppContext answers this event with the change screen instead of an app
// whose every call fails. `sequence` orders requests as sent, so a refusal of
// a request sent before the flag cleared cannot bring the screen back.
export const PASSWORD_CHANGE_REQUIRED_EVENT = 'auth:password-change-required'
const PASSWORD_CHANGE_REQUIRED_CODE = 'password_change_required'
let apiRequestSequence = 0

export function currentApiRequestSequence(): number {
  return apiRequestSequence
}

function dispatchPasswordChangeRequired(path: string, sequence: number): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(PASSWORD_CHANGE_REQUIRED_EVENT, { detail: { path, sequence } }))
}

function dispatchUnauthorized(detail: LooseRecord = {}): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent('auth:unauthorized', {
    detail: {
      code: detail.code || 'invalid_session',
      error: detail.error || 'Please sign in again to continue.',
      reason: detail.reason || null,
      path: detail.path || null,
    },
  }))
}

export function shouldCompareRuntimeVersions(serverRuntime: LooseRecord = {}, frontendBuildInfo: RuntimeBuildInfo = FRONTEND_BUILD_INFO): boolean {
  const servedFrontend = serverRuntime?.frontend || {}
  const servedFrontendRevision = String(servedFrontend.revision || '').trim()
  const servedFrontendHash = String(servedFrontend.hash || '').trim()
  const frontendRevision = String(FRONTEND_BUILD_INFO.revision || '').trim()
  const frontendHash = String(frontendBuildInfo.hash || FRONTEND_BUILD_INFO.hash || '').trim()
  const effectiveFrontendRevision = String(frontendBuildInfo.revision || frontendRevision || '').trim()
  if (!servedFrontendRevision && !servedFrontendHash) return false
  if (servedFrontendHash && frontendHash) {
    return servedFrontendHash !== frontendHash
  }
  if (!effectiveFrontendRevision || !servedFrontendRevision) return false
  if (effectiveFrontendRevision === 'dev' || servedFrontendRevision === 'dev') return false
  return effectiveFrontendRevision !== servedFrontendRevision
}

function dispatchRuntimeVersionMismatch(serverRuntime: LooseRecord = {}): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent('runtime:version-mismatch', {
    detail: {
      frontend: FRONTEND_BUILD_INFO,
      backend: serverRuntime,
      message: 'Server and browser app versions do not match. Restart or update the server before continuing.',
      ts: new Date().toISOString(),
    },
  }))
}

function checkRuntimeVersionFromHealth(payload: LooseRecord = {}): boolean {
  const serverRuntime = payload?.runtime || {}
  if (!shouldCompareRuntimeVersions(serverRuntime)) return false
  dispatchRuntimeVersionMismatch(serverRuntime)
  return true
}

function createWriteBlockedError(channel: string, message: string, detail: LooseRecord = {}): ApiRuntimeError {
  const error = new Error(message) as ApiRuntimeError
  error.code = 'write_requires_live_server'
  error.channel = channel
  error.reason = detail.reason || 'server_unavailable'
  error.serverOnline = detail.serverOnline !== false
  error.serverConfigured = detail.serverConfigured !== false
  error.status = Number(detail.status || 0) || null
  return error
}

function dispatchWriteBlocked(channel: string, message: string, detail: LooseRecord = {}): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent('sync:write-blocked', {
    detail: {
      channel,
      error: message,
      reason: detail.reason || 'server_unavailable',
      serverOnline: detail.serverOnline !== false,
      serverConfigured: detail.serverConfigured !== false,
      status: Number(detail.status || 0) || null,
      ts: new Date().toISOString(),
    },
  }))
}

function dispatchTransientGatewayOutage(channel: string, error: ApiRuntimeError | null = null, active = true): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent('sync:transient-outage', {
    detail: {
      active,
      channel,
      status: Number(error?.status || 0) || null,
      error: active
        ? (error?.message || 'Server/tunnel is reconnecting. Read-only data will refresh automatically.')
        : '',
      transient: true,
      ts: new Date().toISOString(),
    },
  }))
}

export function isWriteConflictError(error: any): boolean {
  return !!(error && (error.conflict || error.code === 'write_conflict' || error.code === 'settings_conflict'))
}

export function isWriteBlockedError(error: any): boolean {
  return !!(error && error.code === 'write_requires_live_server')
}

export function isInvalidSessionError(error: any): boolean {
  return !!(error && (
    error.code === 'invalid_session'
    || error.code === 'cloudflare_access_required'
    || error.reason === 'cloudflare_access_redirect'
    // The message-text fallback used to only match "sign in again"/
    // "invalid session"/"cloudflare access" -- none of which appear in
    // the plain "Not authenticated" text most authenticated routes send
    // (see lib/auth.ts's requireAuth). Now that requireAuth also sends
    // `code: 'invalid_session'` this fallback is mostly a safety net for
    // any other 401 shape, but kept in sync so a differently-worded
    // backend error ("not authenticated", any casing) still doesn't slip
    // through unrecognized the way it used to.
    || (Number(error.status) === 401 && /sign in again|invalid session|not authenticated|cloudflare access/i.test(String(error.message || '')))
  ))
}

export function isReadAuthorizationError(error: any): boolean {
  return Number(error?.status) === 401 || Number(error?.status) === 403 || isInvalidSessionError(error)
}

export function requireLiveServerWrite(channel: string, options: { notConfiguredMessage?: string; offlineMessage?: string } = {}): true {
  const syncServerUrl = getSyncServerUrl()
  if (!syncServerUrl) {
    const message = options.notConfiguredMessage || 'Server is not connected. Changes are invalid until a live server is configured.'
    dispatchWriteBlocked(channel, message, {
      reason: 'server_not_configured',
      serverOnline: false,
      serverConfigured: false,
    })
    throw createWriteBlockedError(channel, message, {
      reason: 'server_not_configured',
      serverOnline: false,
      serverConfigured: false,
    })
  }

  if (!_serverOnline && typeof navigator !== 'undefined' && navigator.onLine === false) {
    const message = options.offlineMessage || 'Server is offline. Changes are invalid until the server reconnects.'
    dispatchWriteBlocked(channel, message, {
      reason: 'server_offline',
      serverOnline: false,
      serverConfigured: true,
    })
    throw createWriteBlockedError(channel, message, {
      reason: 'server_offline',
      serverOnline: false,
      serverConfigured: true,
    })
  }

  return true
}

function getConflictRefreshChannels(error: any, fallbackChannel: string): string[] {
  const entity = String(error?.entity || '').trim().toLowerCase()
  if (entity === 'settings') return ['settings']
  if (entity === 'sale') return ['sales', 'returns', 'inventory', 'dashboard']
  if (entity === 'return') return ['returns', 'sales', 'inventory', 'dashboard']
  if (entity === 'ai_provider_config') return ['settings']
  return [getChannelRefreshKey(fallbackChannel)]
}

export function dispatchGlobalDataRefresh(channels: string[] = RECONNECT_REFRESH_CHANNELS): void {
  if (typeof window === 'undefined') return
  ;(Array.isArray(channels) ? channels : RECONNECT_REFRESH_CHANNELS).forEach((channel) => {
    window.dispatchEvent(new CustomEvent('sync:update', {
      detail: { channel, ts: Date.now() },
    }))
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

// Does this device really hold an answer? Many readers have an empty stand-in ({ fees: [], total: 0, limit: 100 }): empty lists, page
// numbers and nulls are nothing, or a lost connection would look like "no expenses". A list (`items`, `rows`) speaks for the whole.
function hasUsableLocalData(value: any): boolean {
  if (value == null) return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value !== 'object') return true
  if (Number(value.total || 0) > 0) return true
  const list = [value.items, value.rows].find(Array.isArray)
  if (list) return list.length > 0
  return Object.values(value).some((part) => (typeof part === 'string' ? part !== '' : typeof part === 'object' && hasUsableLocalData(part)))
}

function isRequestTimeoutError(error: any): boolean {
  return error?.code === 'request_timeout'
    || String(error?.message || '').toLowerCase().includes('request timed out after')
}

async function tryServerReadWithRetry<T>(
  serverFn: RouteFn<T>,
  signal?: AbortSignal,
  retryTimedOutRead = true,
): Promise<T> {
  try {
    return await serverFn(signal)
  } catch (error: any) {
    // A superseded search (newer keystroke took over) isn't a connectivity
    // problem -- retrying it would just fire yet another request for a
    // query the user has already moved on from.
    if (isAbortError(error)) throw error
    if (!retryTimedOutRead && isRequestTimeoutError(error)) throw error
    if (isTransientGatewayError(error?.status)) throw error
    if (!isConnectivityError(error)) throw error
    await sleep(SYNC.READ_SERVER_RETRY_DELAY_MS)
    return serverFn(signal)
  }
}

// One failed read is not an outage: Cloudflare answers a single over-limit request (1102) or a busy edge with a 503
// while the app is up, and marking the server offline made recovery clear every cache and refresh every page, which
// loaded the server further. A failure now asks the health probe, and only a failed probe marks the server offline.
// A probe answered in the last HEALTH_PROBE_REUSE_MS is reused, so a burst of failures costs one /health call, and
// reads that keep failing reach a fresh probe within that window.
function suspectServerDown(): void {
  if (_serverOnline) pingServerHealth().catch(() => {})
}

function noteReadFailure(channel: string, error: any, source: string, startedAt: number): boolean {
  if (isDatabaseRefusal(error?.code) || isReadBudgetCode(error?.code)) {
    logCall(channel, source || (isDatabaseRefusal(error.code) ? error.code : 'read-budget-paused'), Date.now() - startedAt, false)
    return false
  }
  const gateway = isTransientGatewayError(error?.status)
  if (gateway || isConnectivityError(error)) suspectServerDown()
  logCall(channel, source || (gateway ? 'transient-gateway' : 'local-fallback'), Date.now() - startedAt, false)
  return gateway
}

function throwIfRequestAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  const abortError = new Error('Request canceled')
  abortError.name = 'AbortError'
  throw abortError
}

async function resolveLocalRead<T>(
  channel: string,
  localFn: RouteFn<T>,
  token: ReadCacheToken,
  source = 'local',
  signal?: AbortSignal,
): Promise<T> {
  throwIfRequestAborted(signal)
  const localResult = await localFn(signal)
  // A local IndexedDB read may finish after its owning page deadline. Check
  // again at the write boundary so cancellation cannot refill shared cache.
  throwIfRequestAborted(signal)
  cacheReadResult(token, localResult)
  logCall(channel, source, 0)
  return localResult
}

function stableStringifyForDedupe(value: any): string {
  if (value === undefined) return ''
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringifyForDedupe).join(',')}]`
  const keys = Object.keys(value)
    .filter(key => !['client_request_id', 'clientRequestId', 'request_id', 'idempotency_key'].includes(key))
    .sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringifyForDedupe(value[key])}`).join(',')}}`
}

function clampDedupeBody(value: any): string {
  const bodyKey = stableStringifyForDedupe(value)
  if (bodyKey.length <= 20_000) return bodyKey
  return `${bodyKey.slice(0, 20_000)}:${bodyKey.length}`
}

export function buildApiRequestDedupeKey(method: unknown, path: unknown, body: unknown): string {
  const verb = String(method || 'GET').toUpperCase()
  if (verb === 'GET' || verb === 'HEAD' || verb === 'OPTIONS') return ''
  return `${verb} ${String(path || '')} ${clampDedupeBody(body)}`
}

function methodAllowsRequestBody(method: unknown): boolean {
  const verb = String(method || 'GET').toUpperCase()
  return verb !== 'GET' && verb !== 'HEAD' && verb !== 'OPTIONS'
}

export function __resetApiWriteDedupeForTests(): void {
  _writeInflight.clear()
  _readInflight.clear()
}

export function __resetApiHealthForTests(): void {
  if (_healthTimer) clearInterval(_healthTimer)
  if (_healthInitialTimer) clearTimeout(_healthInitialTimer)
  _healthTimer = null
  _healthInitialTimer = null
  _healthProbeInFlight = null
  _databaseRefusal = null
  _unansweredSince = 0
  if (_d1LimitRecheck) clearTimeout(_d1LimitRecheck)
  _d1LimitRecheck = null
  _lastHealthProbeResult = null
  _lastHealthProbeAt = 0
  _serverOnline = true
  _syncSocketOpen = false
}

// HTTP helpers ?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€
export const WRITE_REQUEST_TIMEOUT_MS = 45_000

/**
 * One request; a write refused because it is addressed to a disabled branch asks the operator where it should go
 * (the float and confirm of components/shared/BranchRedirectHost.tsx) and sends the SAME request again with the
 * confirmed branch. Back answers with a branch_redirect_declined error and nothing is written. Nothing else changes:
 * before the branch consolidation no Worker sends that refusal.
 */
export async function apiFetch(method: unknown, path: string, body?: unknown, timeoutMs?: number, options: ApiFetchOptions = {}): Promise<any> {
  const owner = captureActorWriteIdentity()
  try {
    return await apiFetchOnce(method, path, body, timeoutMs, options)
  } catch (error) {
    const verb = String(method || 'GET').toUpperCase()
    const refusedCode = String((error as { code?: unknown } | null)?.code || '')
    if (verb === 'GET' || verb === 'HEAD' || verb === 'OPTIONS' || !BRANCH_REDIRECT_CODES.has(refusedCode)) throw error
    const redirectModule = await import('./branchRedirect.ts')
    await assertRedirectOwner(owner)
    const request = redirectModule.branchRedirectRequestOf(error)
    if (!request || !redirectModule.hasBranchRedirectHandler()) throw error
    const target = await redirectModule.askBranchRedirect(request)
    await assertRedirectOwner(owner)
    if (target === null) {
      const declined = new Error(`Nothing was changed. ${request.detail.addressed_branch_name || ''} is disabled.`) as ApiRuntimeError
      declined.status = 409
      declined.code = redirectModule.BRANCH_REDIRECT_DECLINED_CODE
      declined.redirect = request.detail
      declined.userCancelled = true
      throw await (await import('./branchRefusalLanguage.ts')).restateRedirectDeclined(declined, request.detail.addressed_branch_name || '')
    }
    return apiFetch(method, path, body, timeoutMs, { ...options, skipWriteDedupe: true, branchRedirect: target })
  }
}

// The operator's answer is resent only for the owner who was asked: a session
// reset or a same-user profile rewrite keeps it, another account or server does not.
async function assertRedirectOwner(owner: ActorWriteIdentity): Promise<void> {
  try { assertActorWriteIdentity(owner) } catch (error) {
    throw await (await import('./branchRefusalLanguage.ts')).restateActorGuard(error as Error & { code?: unknown })
  }
}

async function apiFetchOnce(method: unknown, path: string, body?: unknown, timeoutMs?: number, options: ApiFetchOptions = {}): Promise<any> {
  const readScope = ['GET', 'HEAD'].includes(String(method || 'GET').toUpperCase()) ? captureActorReadScope() : null
  const sideEffectScope = readScope || captureActorReadScope()
  const signoutProbe = !!options.signoutRecovery && method === 'GET' && path === '/api/sync/owner'
  const signoutWrite = !!options.signoutRecovery && method === 'POST' && path === '/api/auth/logout'
  if (signoutProbe || signoutWrite) {
    const intent = assertSignoutIntentCurrent(options.signoutRecovery!)
    if (isActorCookieMutationPending()) throw signoutError()
    if (signoutWrite && ((body as LooseRecord)?.expected_actor_id !== intent.actor_id || (body as LooseRecord)?.expected_organization_id !== intent.organization_id)) throw signoutError()
  } else assertNoUnresolvedSignout()
  const recoveryRead = (options.actorRecovery === ACTOR_RECOVERY_READ && method === 'GET' && path === '/api/auth/bootstrap') || signoutProbe
  if (!recoveryRead && !signoutWrite) assertActorSessionDispatchAllowed()
  const normalizedMethod = String(method || 'GET').toUpperCase()
  const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(normalizedMethod)
  timeoutMs = timeoutMs ?? (isMutation ? WRITE_REQUEST_TIMEOUT_MS : SYNC.REQUEST_TIMEOUT_MS)
  if (normalizedMethod === 'GET' && isRequiredRuntimeApiPath(path)) {
    const mismatchError = getApiVersionMismatchCooldown(path)
    if (mismatchError) {
      dispatchApiVersionMismatch(mismatchError)
      throw mismatchError
    }
  }
  // The identical GET the Worker just refused for the read budget is not sent again before its Retry-After.
  if (normalizedMethod === 'GET') {
    const held = readBudgetHold(normalizedMethod, path)
    if (held) {
      logCall(path, 'read-budget-held', 0, false)
      const heldError = readBudgetHeldError(held)
      await restateInKhmer(heldError)
      throw heldError
    }
  }
  const dedupeKey = options.skipWriteDedupe ? '' : buildApiRequestDedupeKey(normalizedMethod, path, body)
  if (dedupeKey) {
    const existing = _writeInflight.get(dedupeKey)
    if (existing && Date.now() - existing.startedAt <= Math.max(timeoutMs, WRITE_INFLIGHT_REUSE_WINDOW_MS)) {
      return existing.promise
    }
    if (existing) {
      _writeInflight.delete(dedupeKey)
    }
  }

  // An identical GET already on the wire is joined, not repeated (sign-in fired /api/auth/bootstrap three times).
  // Not for recovery probes (each is its own proof), nor a caller with an abort signal (its abort would cancel the others),
  // nor for the account-proof probe /api/sync/owner: a sale checks it again after dispatch and must not be answered by a
  // probe that began before the sale was sent.
  const readDedupeKey = normalizedMethod === 'GET' && readScope && !recoveryRead && !options.signal && path.split('?')[0] !== OWNER_PROBE_PATH
    ? `${path} ${readScope.authority} ${readScope.revision} ${timeoutMs}` : ''
  if (readDedupeKey) {
    const existing = _readInflight.get(readDedupeKey)
    if (existing && existing.epoch === _readEpoch && Date.now() - existing.startedAt <= Math.max(timeoutMs, INFLIGHT_REUSE_WINDOW_MS)) {
      const shared = await existing.promise
      assertActorReadScope(readScope!, false, recoveryRead)
      // Each caller owns its copy, so one screen sorting or trimming its answer cannot change another's.
      return markActorReadResult(typeof structuredClone === 'function' ? structuredClone(shared) : shared, readScope!)
    }
  }

  const requestPromise: Promise<any> = (async () => {
    const syncServerUrl = getReadServerBaseUrl()
    const syncToken = getSyncToken()
    const base = syncServerUrl.replace(/\/$/, '')
    if (!base) throw new Error('Sync server URL is not configured.')
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'bypass-tunnel-reminder': 'true', ...getClientMetaHeaders() }
    if (syncToken) headers['x-sync-token'] = syncToken
    if (options.branchRedirect) headers[BRANCH_REDIRECT_HEADER] = String(options.branchRedirect)

  const ctrl  = new AbortController()
  let timedOut = false
  let externallyAborted = false
  const timer = setTimeout(() => {
    timedOut = true
    ctrl.abort()
  }, timeoutMs)
  // Thread through a caller-supplied signal (e.g. a per-search-group
  // controller from route()'s searchGroup option) so a superseded search
  // request actually stops the underlying fetch instead of just having its
  // result ignored client-side once it resolves. Two abort sources need to
  // share one real fetch: the timeout controller above (already fires
  // ctrl.abort() itself) and this caller signal, which we forward onto the
  // same ctrl so the fetch below only ever needs to look at one signal.
  const externalSignal = options.signal
  const onExternalAbort = () => {
    externallyAborted = true
    ctrl.abort()
  }
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort()
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }

  let cookieMutation: string | null = null
  let holdCookieAcrossRedirect = false
  const oauthLogin = normalizedMethod === 'POST' && path === '/api/auth/oauth/start' && String((body as { mode?: unknown } | null)?.mode || 'login').trim().toLowerCase() !== 'link'
  const establishesActor = normalizedMethod === 'POST' && ['/api/auth/login', '/api/auth/otp/verify'].includes(path)
  let ownerReconciliation = establishesActor
  let cookieUser: object | undefined
  try {
    const requestInit: RequestInitWithBody = {
      method: normalizedMethod,
      headers,
      credentials: 'include',
      redirect: 'manual',
      signal: ctrl.signal,
      ...(signoutProbe ? { cache: 'no-store' as const } : {}),
    }
    if (methodAllowsRequestBody(normalizedMethod) && body !== undefined) {
      requestInit.body = JSON.stringify(body)
    }
    if (oauthLogin || (normalizedMethod === 'POST' && ['/api/auth/login', '/api/auth/otp/verify', '/api/auth/logout', '/api/auth/session-duration'].includes(path))) {
      cookieMutation = await beginActorCookieMutation(signoutWrite ? options.signoutRecovery : undefined, path === '/api/auth/session-duration')
    }
    if (oauthLogin && cookieMutation) {
      const payload = (body || {}) as Record<string, unknown>
      requestInit.body = JSON.stringify({ ...payload, redirectTo: prepareActorOauthCookieRedirect(cookieMutation, String(payload.redirectTo || window.location.href)) })
    }
    if (signoutProbe || signoutWrite) assertSignoutIntentCurrent(options.signoutRecovery!)
    const requestSequence = ++apiRequestSequence
    const res = await fetch(`${base}${path}`, requestInit)
    if (path.startsWith('/api/')) observeReadBudgetZone(recordServerSignals(res.headers))
    if (signoutProbe || signoutWrite) assertSignoutIntentCurrent(options.signoutRecovery!)
    if (establishesActor && res.status >= 400 && res.status < 500) ownerReconciliation = false
    if (readScope) assertActorReadScope(readScope, false, recoveryRead)
    if (isCloudflareAccessRedirectResponse(res)) {
      const accessError = createCloudflareAccessError(path)
      if (!recoveryRead && isActorReadScopeCurrent(sideEffectScope, false)) dispatchUnauthorized({
        code: accessError.code,
        error: accessError.message,
        reason: accessError.reason,
        path: accessError.path,
      })
      throw accessError
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      if (readScope) assertActorReadScope(readScope, false, recoveryRead)
      const parsed = (() => { try { return JSON.parse(text) } catch { return null } })()
      if (res.status === 404 && normalizedMethod === 'GET' && isRequiredRuntimeApiPath(path)) {
        throw markApiVersionMismatch(path, res.status)
      }
      if (looksLikeEdgeInterferenceResponse(res.status, parsed, text)) {
        const edgeError = createEdgeInterferenceError(path, res.status)
        await restateInKhmer(edgeError)
        // Deliberately does NOT call dispatchUnauthorized: an edge/proxy
        // layer answering on the app's behalf is not evidence the user's
        // actual session is invalid, so we shouldn't force a logout for it.
        throw edgeError
      }
      const msg  = parsed?.error || text
      const apiError = createApiError(res.status, parsed, text)
      if (!recoveryRead && isActorReadScopeCurrent(sideEffectScope, false) && typeof window !== 'undefined' && shouldDispatchUnauthorized(path, res.status, parsed)) {
        dispatchUnauthorized({
          code: parsed?.code || 'invalid_session',
          error: parsed?.error || 'Please sign in again to continue.',
          reason: parsed?.reason || null,
          path,
        })
      }
      if (res.status === 403 && parsed?.code === PASSWORD_CHANGE_REQUIRED_CODE && !recoveryRead && isActorReadScopeCurrent(sideEffectScope, false)) {
        dispatchPasswordChangeRequired(path, requestSequence)
      }
      // A branch-rule refusal is restated in the UI language by its code (api/branchRefusalLanguage.ts).
      if (isDatabaseRefusal(apiError.code)) noteDatabaseRefusal(apiError, apiError.code)
      else if (res.status === 429 && isReadBudgetCode(apiError.code)) noteReadBudget(apiError, res.headers.get('Retry-After'), parsed?.resetsAt, normalizedMethod, path)
      if (apiError) await restateInKhmer(apiError)
      throw apiError || new Error(msg || `HTTP ${res.status}`)
    }
    // Any API answer proves the database is serving again.
    if ((_databaseRefusal || _unansweredSince) && path.startsWith('/api/')) noteDatabaseAnswer()
    const result = await res.json().catch((error: unknown) => sayUnreadableAnswer(error, isMutation))
    if (isMutation) { invalidateAfterMutation(path, options); announceProductNotes(result) }
    if (establishesActor) {
      cookieUser = result?.user && typeof result.user === 'object' ? result.user : undefined
      ownerReconciliation = !!cookieUser
    }
    if (oauthLogin && result?.success !== false && result?.url) holdCookieAcrossRedirect = true
    return result
  } catch (e: any) {
    if (e?.code === 'stale_read_scope') throw e
    clearTimeout(timer)
    if (externallyAborted) {
      // Cancelled because a newer request in the same search group took
      // over -- not a timeout, not a server/network failure. Keep it
      // identifiable as an AbortError (route()'s isAbortError checks
      // e.name) so callers skip retry/local-fallback/health-down logic
      // that only makes sense for a real failure.
      const abortError = new Error('Request superseded by a newer search') as ApiRuntimeError
      abortError.name = 'AbortError'
      throw abortError
    }
    if (timedOut || e?.name === 'AbortError') {
      const timeoutError = new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`) as ApiRuntimeError
      timeoutError.code = 'request_timeout'
      timeoutError.timeoutMs = timeoutMs
      if (isMutation) { timeoutError.outcome = 'unknown'; invalidateAfterMutation(path, options) }
      throw timeoutError
    }
    // A missing response cannot prove a dispatched write was rolled back.
    // Preserve the error for callers that can reconcile their operation ID.
    if (isMutation && (isConnectivityError(e) || Number(e?.status) >= 500 || e instanceof SyntaxError)) {
      invalidateAfterMutation(path, options)
      e.outcome = 'unknown'
      e.code = e.code || 'write_outcome_unknown'
    }
    throw e
  } finally {
    if (cookieMutation && !holdCookieAcrossRedirect) finishActorCookieMutation(cookieMutation, ownerReconciliation, cookieUser)
    clearTimeout(timer)
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
  }
  })()

  if (dedupeKey) {
    _writeInflight.set(dedupeKey, { promise: requestPromise, startedAt: Date.now() })
    requestPromise.finally(() => {
      const current = _writeInflight.get(dedupeKey)
      if (current?.promise === requestPromise) {
        _writeInflight.delete(dedupeKey)
      }
    }).catch(() => {})
  }

  if (readDedupeKey) {
    _readInflight.set(readDedupeKey, { promise: requestPromise, startedAt: Date.now(), epoch: _readEpoch })
    requestPromise.finally(() => {
      if (_readInflight.get(readDedupeKey)?.promise === requestPromise) _readInflight.delete(readDedupeKey)
    }).catch(() => {})
  }

  if (!readScope) return requestPromise
  const result = await requestPromise
  assertActorReadScope(readScope, false, recoveryRead)
  return markActorReadResult(result, readScope)
}

export function isNetErr(e: any): boolean {
  const m = e?.message || ''
  return ['Failed to fetch', 'Load failed', 'NetworkError', 'ECONNREFUSED', 'abort', 'network', 'timed out']
    .some(s => m.toLowerCase().includes(s.toLowerCase()))
}

export function isTransientGatewayError(statusOrError: any): boolean {
  const status = Number(typeof statusOrError === 'object' ? statusOrError?.status : statusOrError)
  return TRANSIENT_GATEWAY_STATUSES.has(status) || (status >= 520 && status <= 530)
}

export function isReachableServerResponseStatus(statusOrResponse: any): boolean {
  const status = Number(
    typeof statusOrResponse === 'object'
      ? statusOrResponse?.status
      : statusOrResponse,
  )
  if (!Number.isFinite(status) || status <= 0) return false
  if (isTransientGatewayError(status)) return false
  return true
}

function shouldDispatchUnauthorized(path: unknown, status: unknown, parsed: LooseRecord | null): boolean {
  if (Number(status) !== 401) return false
  if (String(parsed?.code || '').trim().toLowerCase() === 'invalid_session') return true
  const normalizedPath = normalizeApiPath(path).split('?')[0]
  if (!normalizedPath.startsWith('/api/')) return false
  if (
    /^\/api\/auth\/(?:login|verify-otp|forgot-password|request-password-reset|reset-password|providers|oauth\/start|oauth\/complete|owned-google-config)$/.test(normalizedPath)
  ) {
    return false
  }
  return true
}

function isConnectivityError(error: any): boolean {
  if (!error) return false
  if (isInvalidSessionError(error)) return false
  if (isTransientGatewayError(error?.status)) return true
  if (isNetErr(error)) return true
  const name = String(error?.name || '').toLowerCase()
  if (name.includes('abort')) return true
  const message = String(error?.message || '').toLowerCase()
  return (
    message.includes('timed out')
    || message.includes('failed to fetch')
    || message.includes('network')
    || message.includes('load failed')
    || message.includes('econnrefused')
  )
}

// ?€?€?€ Server health state ?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€
let _serverOnline = true          // optimistic until proven otherwise
let _healthTimer: ReturnType<typeof setInterval> | null = null
let _healthInitialTimer: ReturnType<typeof setTimeout> | null = null
let _healthProbeInFlight: Promise<ServerHealthProbeResult> | null = null
let _lastHealthProbeResult: ServerHealthProbeResult | null = null
let _lastHealthProbeAt = 0
let healthLifecycleListenersRegistered = false
// Mirrors websocket.ts's sync:status events. Read through an event rather than
// an import because websocket.ts already imports this module.
let _syncSocketOpen = false

function setServerHealth(online: boolean): void {
  if (online === _serverOnline) return
  _serverOnline = online
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('server:health', { detail: { online } }))
  }
  if (online && typeof window !== 'undefined') {
    dispatchTransientGatewayOutage('server:health', null, false)
    // Server just came back. The channel events invalidate their caches (the rest expire in 20 s) and reach the
    // pages as one bulk sync:flush that calls only the pages listening, staggered (api/syncRuntime.ts). Clearing every
    // cache here made all mounted pages refetch at once.
    dispatchGlobalDataRefresh()
    window.dispatchEvent(new CustomEvent('sync:reconnected'))
  }
}

export async function pingServerHealth(force = false): Promise<ServerHealthProbeResult> {
  const skippedResult: ServerHealthProbeResult = {
    online: _serverOnline,
    status: 0,
    cloudflareAccessRequired: false,
    payload: null,
  }
  const syncServerUrl = getSyncServerUrl()
  if (!syncServerUrl) return skippedResult
  if (isProtectedAdminHost() && !hasStoredAuthSession()) return skippedResult

  const now = Date.now()
  if (!force && _lastHealthProbeResult && now - _lastHealthProbeAt < HEALTH_PROBE_REUSE_MS) {
    return _lastHealthProbeResult
  }
  if (!force && _healthProbeInFlight) return _healthProbeInFlight

  _healthProbeInFlight = (async () => {
    let result: ServerHealthProbeResult
    const timeout = timeoutSignal(HEALTH_PROBE_TIMEOUT_MS)
    try {
      const res = await fetch(`${syncServerUrl}/health`, {
        signal: timeout.signal,
        headers: { 'bypass-tunnel-reminder': 'true' },
        credentials: 'include',
        redirect: 'manual',
      })
      const cloudflareAccessRequired = isCloudflareAccessRedirectResponse(res)
      if (cloudflareAccessRequired) {
        dispatchUnauthorized({
          code: 'cloudflare_access_required',
          error: 'Please sign in again to continue.',
          reason: 'cloudflare_access_redirect',
          path: '/health',
        })
        result = {
          online: true,
          status: res.status,
          cloudflareAccessRequired,
          payload: null,
        }
      } else {
        const payload = res.ok ? await res.clone().json().catch(() => null) : null
        const runtimeMismatch = payload ? checkRuntimeVersionFromHealth(payload) : false
        result = {
          online: isReachableServerResponseStatus(res),
          status: res.status,
          cloudflareAccessRequired: false,
          payload,
          runtimeMismatch,
        }
      }
    } catch {
      result = {
        online: false,
        status: 0,
        cloudflareAccessRequired: false,
        payload: null,
      }
    } finally {
      timeout.clear()
    }

    setServerHealth(result.online)
    if (!result.online && isTransientGatewayError(result.status)) {
      dispatchTransientGatewayOutage('server:health', Object.assign(new Error('Server/tunnel is reconnecting. Read-only data will refresh automatically.'), { status: result.status }) as ApiRuntimeError, true)
    }
    _lastHealthProbeResult = result
    _lastHealthProbeAt = Date.now()
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('server:probe', { detail: { online: result.online, cloudflareAccessRequired: result.cloudflareAccessRequired, runtimeMismatch: result.runtimeMismatch === true } }))
    return result
  })()

  try {
    return await _healthProbeInFlight
  } finally {
    _healthProbeInFlight = null
  }
}

// The browser's navigator.onLine can be wrong in either direction; this asks the server itself.
export async function confirmServerReachable(): Promise<boolean> {
  if (!getSyncServerUrl()) return false
  const result = await pingServerHealth(true)
  return result.online && !result.runtimeMismatch && !result.cloudflareAccessRequired
}

export function primeServerHealthFromRuntime(serverRuntime: LooseRecord = {}): ServerHealthProbeResult {
  const runtime = serverRuntime && typeof serverRuntime === 'object' ? serverRuntime : {}
  checkRuntimeVersionFromHealth({ runtime })
  const result: ServerHealthProbeResult = {
    online: true,
    status: 200,
    cloudflareAccessRequired: false,
    payload: {
      status: 'ok',
      runtime,
    },
  }
  setServerHealth(true)
  _lastHealthProbeResult = result
  _lastHealthProbeAt = Date.now()
  return result
}

// Whether a tick of the 30 s health interval should actually hit /health.
// - A hidden tab never probes: nobody can see the banner, and web-api.ts's
//   focus/visibility/online recovery forces a probe the moment it is shown.
// - An open, answering sync socket is liveness; probe only every 5 minutes
//   for the runtime-version check. Never while the server is marked offline:
//   the probe is what notices it came back.
export function shouldRunScheduledHealthProbe(state: {
  hidden: boolean
  serverOnline: boolean
  syncSocketOpen: boolean
  msSinceLastProbe: number
}): boolean {
  if (state.hidden) return false
  if (state.serverOnline && state.syncSocketOpen) return state.msSinceLastProbe >= HEALTH_CHECK_SOCKET_LIVE_INTERVAL_MS
  return true
}

function runScheduledHealthProbe(): void {
  const probe = shouldRunScheduledHealthProbe({
    hidden: typeof document !== 'undefined' && document.visibilityState === 'hidden',
    serverOnline: _serverOnline,
    syncSocketOpen: _syncSocketOpen,
    msSinceLastProbe: Date.now() - _lastHealthProbeAt,
  })
  if (probe) pingServerHealth().catch(() => {})
}

// Active health check runs on a slower cadence after the first shared probe.
// Also re-attempts the server for reads when it was previously marked offline,
// ensuring recovery after a server restart without requiring a user login.
export function startHealthCheck(): void {
  ensureHealthLifecycleListeners()
  if (_healthTimer) return
  _healthTimer = setInterval(runScheduledHealthProbe, HEALTH_CHECK_INTERVAL_MS)
  _healthInitialTimer = setTimeout(() => {
    _healthInitialTimer = null
    pingServerHealth().catch(() => {})
  }, HEALTH_CHECK_INITIAL_DELAY_MS)
}

export function ensureHealthLifecycleListeners(): void {
  if (typeof window === 'undefined' || healthLifecycleListenersRegistered) return
  healthLifecycleListenersRegistered = true
  window.addEventListener('offline', () => setServerHealth(false))
  window.addEventListener('sync:status', (event: Event) => {
    const connected = (event as CustomEvent<{ connected?: boolean }>).detail?.connected === true
    const changed = connected !== _syncSocketOpen
    _syncSocketOpen = connected
    if (changed && connected) {
      // A precaution (the socket may have missed a push while closed), not a data change: reads already in flight stay shared.
      for (const key of Object.keys(SOCKET_BACKED_LOOKUP_TTL_MS)) cacheInvalidate(key, { precaution: true })
    }
    // The socket is the fastest signal we have. It dropping (server outage,
    // redeploy, dead network that 'offline' never reported) or coming back
    // (possibly onto a new Worker build) is worth one probe right away rather
    // than at the next tick. Forced, because a result from the last 8 s
    // predates the change. Hidden tabs wait for the resume probe instead.
    if (!changed || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return
    pingServerHealth(true).catch(() => {})
  })
}

// ?€?€?€ Stale-while-revalidate cache (extended TTL for offline resilience) ?€?€?€?€
const STALE_TTL   = 45_000    // 45 s ??serve stale while revalidating (was 5 min; reduced so a
                               // server restart clears stale data quickly without blanking the UI)

export function cacheGetStale(key: string): CacheState {
  const e = _cache[key]
  if (!e || !isActorReadScopeCurrent(e.scope)) return { data: null, stale: false }
  const age = Date.now() - e.ts
  if (age < freshCacheTtl(key)) return { data: e.data, stale: false }
  if (age < STALE_TTL) return { data: e.data, stale: true  }
  return { data: null, stale: false }
}

function getChannelRefreshKey(channel: unknown): string {
  const channelKey = String(channel || '')
  return channelKey.split(':')[0] || channelKey
}

function emitCacheRefresh(channel: string): void {
  if (typeof window === 'undefined') return
  const refreshKey = getChannelRefreshKey(channel)
  window.dispatchEvent(new CustomEvent('cache:updated', { detail: { channel } }))
  window.dispatchEvent(new CustomEvent('sync:update', {
    detail: {
      channel: refreshKey,
      ts: Date.now(),
      reason: 'cache-refresh',
      source: channel,
    },
  }))
}

function clearInflight(channel: string, owner?: Promise<any>): void {
  if (owner && _inflight[channel] !== owner) return
  delete _inflight[channel]
  delete _inflightStartedAt[channel]
}

// One AbortController per search group (e.g. 'products:search',
// 'inventory:search', 'pos:search', 'contacts:customers:search',
// 'portal:search'), keyed separately from the per-query-string cache
// `channel` above. The cache channel is intentionally unique per keystroke
// (so distinct queries don't collide) which is exactly why it could never
// dedupe/cancel anything across keystrokes -- the search group is the
// stable identity ("this is the products search box") that a NEW request
// under the same group should supersede the previous one for.
const _searchGroupControllers: Record<string, AbortController> = {}

function beginSearchGroup(group: string): AbortController {
  const previous = _searchGroupControllers[group]
  if (previous) previous.abort()
  const ctrl = new AbortController()
  _searchGroupControllers[group] = ctrl
  return ctrl
}

function endSearchGroup(group: string, ctrl: AbortController): void {
  if (_searchGroupControllers[group] === ctrl) delete _searchGroupControllers[group]
}

function isAbortError(e: any): boolean {
  return e?.name === 'AbortError' || e?.code === 20
}

function hasReusableInflight(channel: string): boolean {
  if (!_inflight[channel]) return false
  const scope = _inflightScopes.get(_inflight[channel])
  if (scope && !isActorReadScopeCurrent(scope)) { clearInflight(channel); return false }
  const startedAt = _inflightStartedAt[channel] || 0
  if (startedAt && Date.now() - startedAt > INFLIGHT_REUSE_WINDOW_MS) {
    clearInflight(channel)
    return false
  }
  return true
}

async function raceServerReadWithLocalFallback<T>(
  channel: string,
  inflightPromise: Promise<T>,
  localFn: RouteFn<T>,
  token: ReadCacheToken,
  t0: number,
  sourceLabel = 'cache-dedup',
  fallbackDelayMs: number = SYNC.READ_LOCAL_FALLBACK_MS,
  signal?: AbortSignal,
): Promise<T> {
  let localPromise: Promise<T | null> | null = null
  const startLocalRead = (): Promise<T | null> => {
    if (!localPromise) {
      localPromise = trackCacheRead(token, () => Promise.resolve()
        .then(() => {
          throwIfRequestAborted(signal)
          return localFn(signal)
        })
        .then((result) => {
          throwIfRequestAborted(signal)
          // Cache only when this race accepts the local result below. A local
          // read can finish after server success, auth rejection or cancellation.
          return result
        }))
        .catch((error) => {
          if (isAbortError(error)) throw error
          return null
        })
    }
    return localPromise
  }

  let fallbackTimer: number | null = null
  const localFallbackPromise = new Promise<RaceReadResult>((resolve, reject) => {
    fallbackTimer = window.setTimeout(async () => {
      try {
        const localResult = await startLocalRead()
        throwIfRequestAborted(signal)
        if (hasUsableLocalData(localResult)) {
          resolve({ source: 'local', data: localResult })
          return
        }
        resolve({ source: 'local', data: null })
      } catch (error) {
        reject(error)
      }
    }, fallbackDelayMs)
  })

  try {
    const winner = await Promise.race([
      inflightPromise.then((result) => ({ source: 'server' as const, data: result })),
      localFallbackPromise,
    ])
    if (fallbackTimer != null) {
      window.clearTimeout(fallbackTimer)
    }

    if (winner?.source === 'local' && winner.data !== null) {
      throwIfRequestAborted(signal)
      if (!_successfulServerReads.has(inflightPromise)) cacheReadResult(token, winner.data)
      logCall(channel, sourceLabel ? `${sourceLabel}-local` : 'local-fast', Date.now() - t0)
      trackCacheRead(token, () => inflightPromise
        .then((result) => {
          throwIfRequestAborted(signal)
          if (cacheReadResult(token, result)) emitCacheRefresh(channel)
        })
        .catch(() => {}))
      return winner.data
    }

    if (sourceLabel) {
      logCall(channel, sourceLabel, Date.now() - t0)
    }
    return winner?.data ?? await inflightPromise
  } catch (error: any) {
    if (fallbackTimer != null) {
      window.clearTimeout(fallbackTimer)
    }
    if (isApiVersionMismatchError(error)) {
      logCall(channel, 'api-version-mismatch', Date.now() - t0, false)
      throw error
    }
    if (isReadAuthorizationError(error)) {
      logCall(channel, 'auth-required', Date.now() - t0, false)
      throw error
    }
    if (isAbortError(error)) throw error
    const localResult = await startLocalRead()
    throwIfRequestAborted(signal)
    if (hasUsableLocalData(localResult)) {
      if (!_successfulServerReads.has(inflightPromise)) cacheReadResult(token, localResult)
      if (isTransientGatewayError(error?.status)) {
        const recoverySource = sourceLabel
          ? `${sourceLabel}-transient-gateway-local-recovery`
          : 'transient-gateway-local-recovery'
        noteReadFailure(channel, error, recoverySource, t0)
      }
      logCall(channel, sourceLabel ? `${sourceLabel}-local-recovery` : 'local-recovery', Date.now() - t0)
      trackCacheRead(token, () => inflightPromise
        .then((result) => {
          throwIfRequestAborted(signal)
          if (cacheReadResult(token, result)) emitCacheRefresh(channel)
        })
        .catch(() => {}))
      return localResult as T
    }
    noteReadFailure(channel, error, 'local-fallback', t0)
    return resolveLocalRead(channel, localFn, token, 'local', signal)
  }
}

// ?€?€?€ Smart dispatcher ?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€
async function routeWithRetry<T = any>(
  channel: string,
  serverFn: RouteFn<T>,
  localFn?: RouteFn<T> | null,
  options: boolean | RouteOptions = false,
): Promise<T | null> {
  const isWrite = typeof options === 'boolean' ? options : !!options?.isWrite
  const owner = isWrite ? null : captureActorWriteIdentity()
  try {
    return await routeOnce(channel, serverFn, localFn, options)
  } catch (error: any) {
    // Sign-in resets the read scope and the bootstrap may then rewrite the stored grants, so a read begun in that
    // window dies with stale_read_scope although the account is the same. Re-issue it once under the settled scope.
    // Never for a write, another account, a locked session or a caller that has gone away.
    const callerSignal = typeof options === 'boolean' ? undefined : options?.signal
    if (error?.code !== 'stale_read_scope' || !owner || !isActorWriteIdentityCurrent(owner) || callerSignal?.aborted) throw error
    return routeOnce(channel, serverFn, localFn, options)
  }
}

async function routeOnce<T = any>(
  channel: string,
  serverFn: RouteFn<T>,
  localFn?: RouteFn<T> | null,
  options: boolean | RouteOptions = false,
): Promise<T | null> {
  const t0 = Date.now()
  const readServerBaseUrl = getReadServerBaseUrl()
  const isWrite = typeof options === 'boolean' ? options : !!options?.isWrite
  // An authenticated read must observe the server's permission decision before
  // considering offline data; a fast mirror must not beat a later 401/403.
  // Cookie-authenticated cold starts may not have recreated their JS session
  // marker yet. A browser origin is therefore private-read capable as well.
  const privateRead = hasStoredAuthSession() || !!getSameOriginApiBaseUrl()
  const raceLocalFallback = !privateRead && (typeof options === 'boolean' ? true : options?.raceLocalFallback !== false)
  const staleWhileRevalidate = !privateRead && (typeof options === 'boolean' ? true : options?.staleWhileRevalidate !== false)
  const retryTimedOutRead = typeof options === 'boolean' ? true : options?.retryTimedOutRead !== false
  const callerSignal = typeof options === 'boolean' ? undefined : options?.signal
  throwIfRequestAborted(callerSignal)

  // ?€?€ Reads ?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€
  if (!isWrite) {
    const scope = captureActorReadScope(channel)
    const guard = (fn: RouteFn<T>): RouteFn<T> => async (signal) => {
      assertActorReadScope(scope, false)
      let result: T
      try { result = await fn(signal) } catch (error) {
        assertActorReadScope(scope, false)
        if (isReadAuthorizationError(error)) cacheInvalidate(channel)
        throw error
      }
      assertActorReadScope(scope, false)
      return markActorReadResult(result, scope)
    }
    serverFn = guard(serverFn)
    if (localFn) localFn = guard(localFn)
    // Invalidation detaches cache ownership, without canceling the original
    // caller or adding automatic retries. Detached background/local work keeps
    // the token alive until its final cache write boundary has passed.
    const token: ReadCacheToken = { channel, valid: true, pending: 0, scope, echoes: epochEchoCount() }
    return trackCacheRead(token, async () => {
      if (readServerBaseUrl) {
        const bypassCache = typeof options === 'object' && options.bypassCache === true
        const { data: cached, stale } = bypassCache ? { data: null, stale: false } : cacheGetStale(channel)

        if (cached !== null && !stale) {
          // Fresh cache hit ??return immediately
          logCall(channel, 'cache', 0)
          return cached
        }

        if (cached !== null && stale && staleWhileRevalidate) {
          // Stale-while-revalidate: return stale now, refresh in background
          logCall(channel, 'cache-stale', 0)
          trackCacheRead(token, () => tryServerReadWithRetry(serverFn, callerSignal, retryTimedOutRead).then(result => {
            throwIfRequestAborted(callerSignal)
            if (cacheReadResult(token, result)) emitCacheRefresh(channel)
          }).catch((error) => {
            if (isTransientGatewayError(error?.status)) {
              noteReadFailure(channel, error, 'transient-gateway-stale-refresh', t0)
            }
          }))
          return cached
        }

        // No cache: ask the server, whatever navigator.onLine says (a VPN or an iPhone home-screen app can leave it false with a
        // working server). A real loss of signal fails in the fetch, and an empty local copy is then never shown as "nothing here".
        // Request deduplication: if same request already in flight, wait for it instead of re-requesting
        if (hasReusableInflight(channel)) {
          if (localFn) {
            if (raceLocalFallback) {
              return raceServerReadWithLocalFallback(channel, _inflight[channel], localFn, token, t0, 'cache-dedup', HEALTHY_SERVER_LOCAL_FALLBACK_MS, callerSignal)
            }
            logCall(channel, 'cache-dedup', Date.now() - t0)
            return _inflight[channel]
          }
          logCall(channel, 'cache-dedup', Date.now() - t0)
          return _inflight[channel]
        }

        const searchGroup = typeof options === 'object' ? options.searchGroup : undefined
        const groupCtrl = searchGroup ? beginSearchGroup(searchGroup) : null
        const promise = trackCacheRead(token, () => tryServerReadWithRetry(serverFn, groupCtrl?.signal || callerSignal, retryTimedOutRead).then(result => {
          throwIfRequestAborted(callerSignal)
          _successfulServerReads.add(promise)
          cacheReadResult(token, result)
          setServerHealth(true)
          logCall(channel, 'server', Date.now() - t0)
          clearInflight(channel, promise)
          if (searchGroup && groupCtrl) endSearchGroup(searchGroup, groupCtrl)
          return result
        }).catch(e => {
          clearInflight(channel, promise)
          if (searchGroup && groupCtrl) endSearchGroup(searchGroup, groupCtrl)
          throw e
        }))

        _inflight[channel] = promise
        _inflightScopes.set(promise, scope)
        _inflightStartedAt[channel] = Date.now()

        if (localFn && raceLocalFallback) {
          return raceServerReadWithLocalFallback(channel, promise, localFn, token, t0, '', HEALTHY_SERVER_LOCAL_FALLBACK_MS, callerSignal)
        } else {
          try {
            return await promise
          } catch (e) {
            if (isAbortError(e)) {
              // Superseded by a newer search in the same group -- not a
              // real failure, so skip noteReadFailure (which would
              // otherwise wrongly mark the server unhealthy) and skip the
              // local-fallback read (the caller's own tracked-request-id
              // check already discards whatever this resolves to, so
              // reading local data for it would be pure waste).
              logCall(channel, 'search-superseded', Date.now() - t0, false)
              throw e
            }
            if (isApiVersionMismatchError(e)) {
              logCall(channel, 'api-version-mismatch', Date.now() - t0, false)
              throw e
            }
            if (isReadAuthorizationError(e)) {
              logCall(channel, 'auth-required', Date.now() - t0, false)
              throw e
            }
            noteReadFailure(channel, e, 'local-fallback', t0)
            if (localFn) {
              throwIfRequestAborted(callerSignal)
              const localResult = await localFn(callerSignal)
              throwIfRequestAborted(callerSignal)
              if (hasUsableLocalData(localResult)) {
                cacheReadResult(token, localResult)
                logCall(channel, 'local-fallback', Date.now() - t0)
                return localResult
              }
            }
            // Nothing usable to fall back to -- surface the real failure
            // instead of silently resolving as an empty-but-successful read.
            throw e
          }
        }
      }

      // Local fallback
      if (localFn) {
        return resolveLocalRead(channel, localFn, token, 'local', callerSignal)
      }

      return null
    })
  }
  throw new Error('routeOnce is the read path; writes go through route()')
}

/**
 * route() ??unified read/write dispatcher with:
 *   - Stale-while-revalidate: serve cached data immediately, refresh in background
 *   - Writes fail closed when the live server is unavailable
 *   - Cache tag invalidation: invalidate whole entity groups instantly
 *   - Active health awareness: skips server call if known offline
 */
export async function route<T = any>(
  channel: string,
  serverFn: RouteFn<T>,
  localFn?: RouteFn<T> | null,
  options: boolean | RouteOptions = false,
): Promise<T | null> {
  const isWrite = typeof options === 'boolean' ? options : !!options?.isWrite
  // Reads (with the sign-in re-issue) are routeWithRetry; the rest of this function is the write path.
  if (!isWrite) return routeWithRetry(channel, serverFn, localFn, options)
  const t0 = Date.now()
  const syncServerUrl = getSyncServerUrl()
  const writeScope = typeof options === 'boolean' ? undefined : options.writeScope
  const writeIdentity = typeof options === 'boolean' ? undefined : options.writeIdentity
  throwIfRequestAborted(typeof options === 'boolean' ? undefined : options?.signal)

  // ?€?€ Writes ?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€?€
  if (writeScope) assertActorSessionDispatchAllowed(writeScope)
  if (writeIdentity) assertActorWriteIdentity(writeIdentity)
  await refuseWriteUnderD1Limit(channel)
  if (!syncServerUrl) {
    const message = 'Server is not connected. Changes are invalid until a live server is configured.'
    logCall(channel, 'local-write-skipped', 0, false)
    dispatchWriteBlocked(channel, message, {
      reason: 'server_not_configured',
      serverOnline: false,
      serverConfigured: false,
    })
    throw createWriteBlockedError(channel, message, {
      reason: 'server_not_configured',
      serverOnline: false,
      serverConfigured: false,
    })
  }

  if (!_serverOnline && typeof navigator !== 'undefined' && navigator.onLine === false) {
    const message = 'Server is offline. Changes are invalid until the server reconnects.'
    logCall(channel, 'server-offline-write-blocked', 0, false)
    dispatchWriteBlocked(channel, message, {
      reason: 'server_offline',
      serverOnline: false,
      serverConfigured: true,
    })
    throw createWriteBlockedError(channel, message, {
      reason: 'server_offline',
      serverOnline: false,
      serverConfigured: true,
    })
  }

  try {
    // Do not let a stale failed health probe block real user actions. Tunnel
    // edge hiccups can mark the browser offline for a few seconds even though
    // the next write would succeed; try the write and let the request result
    // decide whether the operation is valid.
    const result = await serverFn()
    if (writeScope) assertActorReadScope(writeScope, false)
    // The server answered for an owner who has since changed: nothing is published here, but the answer travels
    // with the refusal so the caller can keep it for that owner.
    if (writeIdentity && !isActorWriteIdentityCurrent(writeIdentity)) {
      try { assertActorWriteIdentity(writeIdentity, 'unknown') } catch (refusal) { throw Object.assign(refusal as Error, { confirmedResult: result }) }
    }
    cacheInvalidateWithDerived(channel.split(':')[0])
    setServerHealth(true)
    logCall(channel, 'server', Date.now() - t0)
    return result
  } catch (e: any) {
    if ((writeScope && !isActorReadScopeCurrent(writeScope, false)) || (writeIdentity && !isActorWriteIdentityCurrent(writeIdentity))) {
      if (e && typeof e === 'object') e.outcome = 'unknown'
      throw e
    }
    const ms = Date.now() - t0
    if (isConnectivityError(e) || e?.outcome === 'unknown') {
      e.outcome = 'unknown'
      e.code = e.code || 'write_outcome_unknown'
      e.syncErrorId = createSyncErrorId()
      e.syncErrorChannel = channel
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('sync:error', {
        detail: {
          errorId: e.syncErrorId, channel, error: e.message, code: e.code,
          status: Number(e?.status || 0) || null, outcome: 'unknown',
          timeoutMs: e.timeoutMs || null, ts: new Date().toISOString(),
        },
      }))
      logCall(channel, 'server-outcome-unknown', ms, false)
      throw e
    }
    logCall(channel, 'server', ms, false)
    if (isWriteConflictError(e)) {
      const refreshChannels = getConflictRefreshChannels(e, channel)
      refreshChannels.forEach((refreshChannel) => cacheInvalidateWithDerived(refreshChannel))
      dispatchGlobalDataRefresh(refreshChannels)
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('sync:conflict', {
          detail: {
            channel,
            entity: e.entity || null,
            reason: e.reason || null,
            message: e.message || 'This item changed on another device. Refresh and try again.',
            expectedUpdatedAt: e.expectedUpdatedAt || null,
            actualUpdatedAt: e.actualUpdatedAt || null,
            current: e.current || null,
            attempted: e.attempted || null,
            refreshChannels,
            ts: new Date().toISOString(),
          },
        }))
      }
      throw e
    }
    if (isInvalidSessionError(e)) {
      throw e
    }
    // The server's machine-readable code and status travel with the event.
    // Without them the global write banner could only reprint the raw error
    // sentence, so a failure the user can actually FIX -- an out-of-date app
    // shell rejected by a newer Worker (code client_request_id_required) --
    // read as the same opaque "Write failed" as everything else.
    const errorId = createSyncErrorId()
    e.syncErrorId = errorId
    e.syncErrorChannel = channel
    window.dispatchEvent(new CustomEvent('sync:error', {
      detail: {
        errorId,
        channel,
        error: e.message,
        code: e.code || null,
        status: Number(e?.status || 0) || null,
        ts: new Date().toISOString(),
      },
    }))
    throw e
  }
}
