import assert from 'node:assert/strict'
// These transport tests model a browser with readable coordination storage.
function createReadableStorage(): Storage {
  const values = new Map<string, string>()
  return {
    get length() { return values.size },
    clear: () => { values.clear() },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(String(key)) ?? null,
    setItem: (key: string, value: string) => { values.set(String(key), String(value)) },
    removeItem: (key: string) => { values.delete(String(key)) },
  }
}
import fs from 'node:fs'
import ts from 'typescript'
import {
  __resetApiHealthForTests,
  __resetApiWriteDedupeForTests,
  apiFetch,
  buildApiRequestDedupeKey,
  cacheGet,
  cacheClearAll,
  cacheInvalidate,
  cacheInvalidateWithDerived,
  cacheSet,
  createApiVersionMismatchError,
  dispatchGlobalDataRefresh,
  isTransientGatewayError,
  isCloudflareAccessRedirectResponse,
  isReachableServerResponseStatus,
  route,
  shouldCompareRuntimeVersions,
  isApiVersionMismatchError,
  isRequiredRuntimeApiPath,
  pingServerHealth,
  primeServerHealthFromRuntime,
  setSyncServerUrl,
  setSyncToken,
} from '../src/api/http.ts'
import { appendActorQuery, getCurrentUserContext } from '../src/api/actorQuery.ts'
import { getImageDataUrl, openImageDialog } from '../src/api/browserDialogs.ts'
import { buildAttemptedReturnItems, buildAttemptedSettings } from '../src/api/conflicts.ts'
import {
  clearDriveSyncStatusCooldown,
  clearNotificationSummaryMissing,
  getDriveSyncStatusFallback,
  getNotificationSummaryFallback,
  markDriveSyncStatusCooldown,
  markNotificationSummaryMissing,
  readDriveSyncStatusCooldown,
  readNotificationSummaryMissingUntil,
} from '../src/api/cooldownFallbacks.ts'
import { createImportJob, startImportJob, uploadImportJobCsv } from '../src/api/importJobsTransport.ts'
import { apiFormPost, buildMultipartHeaders, withImportDeviceInfo } from '../src/api/importTransport.ts'
import { mirrorReadResult } from '../src/api/localMirrors.ts'
import { fetchJsonWithTimeout, getPortalBaseUrl } from '../src/api/portalHttp.ts'
import { appendQuery, buildQueryString, normalizePositiveUniqueIds } from '../src/api/query.ts'
import { buildQueryCacheStorageKey } from '../src/api/queryCache.ts'
import { resetActorReadSession } from '../src/api/actorReadScope.ts'
import { createClientRequestId, ensureClientRequestId } from '../src/api/requestIds.ts'
import { dispatchSyncUpdates } from '../src/api/syncRuntime.ts'
import { PENDING_SYNC_PREVIEW_LIMIT, serializePendingSyncPreview } from '../src/api/syncPreview.ts'

type TestCallback = () => void | Promise<void>
type FetchCall = Parameters<typeof fetch>

let failed = 0

async function runTest(name: string, fn: TestCallback): Promise<void> {
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

await runTest('both sale-create entries stamp ownership before routing or writing and retain the captured payload', async () => {
  const source = fs.readFileSync(new URL('../src/api/salesTransport.ts', import.meta.url), 'utf8')
  const parsed = ts.createSourceFile('salesTransport.ts', source, ts.ScriptTarget.Latest, true)
  const names = ['createSale', 'createSaleWithoutWriteDedupe']
  const functions = parsed.statements.filter((node) => ts.isFunctionDeclaration(node) && names.includes(node.name?.text || '')).map((node) => node.getText(parsed).replace(/^export /, '')).join('\n')
  const compiled = ts.transpileModule(functions + '\nreturn { createSale, createSaleWithoutWriteDedupe };', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  for (const name of names) {
    let actor = 1
    let deny = false
    const events: string[] = []
    let sent: Record<string, unknown> | null = null
    let options: Record<string, unknown> | undefined
    const api = new Function('stampOfflineSaleOwner', 'route', 'apiFetch', 'SYNC', compiled)(
      (payload: Record<string, unknown>) => { events.push('stamp'); if (deny) throw Error('owner denied'); return { ...payload, offline_owner: { actor_id: actor } } },
      (channel: string, write: () => unknown, fallback: unknown, isWrite: boolean) => { events.push('route'); assert.equal(channel, 'sales:create'); assert.equal(fallback, null); assert.equal(isWrite, true); return Promise.resolve().then(write) },
      (method: string, path: string, payload: Record<string, unknown>, _timeout?: number, requestOptions?: Record<string, unknown>) => { events.push('write'); assert.equal(method, 'POST'); assert.equal(path, '/api/sales'); sent = payload; options = requestOptions; return Promise.resolve({ id: 1 }) },
      { REQUEST_TIMEOUT_MS: 45000 },
    )
    const draft = { client_request_id: 'original-request', items: [{ product_id: 42 }] }
    const original = structuredClone(draft)
    const result = api[name](draft)
    actor = 2
    await result
    assert.equal(events[0], 'stamp')
    assert.deepEqual(events, name === 'createSale' ? ['stamp', 'route', 'write'] : ['stamp', 'write'])
    assert.deepEqual(sent, { ...draft, offline_owner: { actor_id: 1 } })
    assert.deepEqual(draft, original, 'owner admission must not rewrite the caller draft')
    assert.deepEqual(options, name === 'createSaleWithoutWriteDedupe' ? { skipWriteDedupe: true } : undefined)
    events.length = 0
    deny = true
    assert.throws(() => api[name](draft), /owner denied/)
    assert.deepEqual(events, ['stamp'], 'denied ownership must stop before routing or dispatch')
  }
})

function createDeferredResponse(payload: unknown = { ok: true }): { promise: Promise<Response>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<Response>((done) => {
    resolve = () => done(new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
  })
  return { promise, resolve }
}

function resetApiState() {
  __resetApiWriteDedupeForTests()
  __resetApiHealthForTests()
  setSyncServerUrl('')
  setSyncToken('')
}

await runTest('write dedupe key is stable for equivalent JSON bodies', () => {
  assert.equal(
    buildApiRequestDedupeKey('post', '/api/products', { b: 2, a: 1 }),
    buildApiRequestDedupeKey('POST', '/api/products', { a: 1, b: 2 }),
  )
  assert.equal(
    buildApiRequestDedupeKey('POST', '/api/products', { name: 'A', client_request_id: 'first' }),
    buildApiRequestDedupeKey('POST', '/api/products', { name: 'A', client_request_id: 'second' }),
  )
  assert.equal(buildApiRequestDedupeKey('GET', '/api/products', { a: 1 }), '')
})

await runTest('identical in-flight write requests reuse one network call', async () => {
  resetApiState()
  setSyncServerUrl('https://sync.example.test')
  const originalFetch = globalThis.fetch
  const deferred = createDeferredResponse({ success: true, id: 7 })
  const calls: FetchCall[] = []
  globalThis.fetch = ((...args: FetchCall) => {
    calls.push(args)
    return deferred.promise
  }) as typeof fetch

  try {
    const first = apiFetch('POST', '/api/products', { name: 'Serum', qty: 1, client_request_id: 'first' }, 1000)
    const second = apiFetch('POST', '/api/products', { qty: 1, name: 'Serum', client_request_id: 'second' }, 1000)

    assert.equal(calls.length, 1)
    deferred.resolve()
    assert.deepEqual(await first, { success: true, id: 7 })
    assert.deepEqual(await second, { success: true, id: 7 })
  } finally {
    globalThis.fetch = originalFetch
    resetApiState()
  }
})

await runTest('write dedupe clears after settle and keeps different writes separate', async () => {
  resetApiState()
  setSyncServerUrl('https://sync.example.test')
  const originalFetch = globalThis.fetch
  const payloads = [{ success: true, id: 1 }, { success: true, id: 2 }, { success: true, id: 3 }]
  const calls: FetchCall[] = []
  globalThis.fetch = ((...args: FetchCall) => {
    calls.push(args)
    const payload = payloads.shift()
    return Promise.resolve(new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
  }) as typeof fetch

  try {
    assert.deepEqual(await apiFetch('POST', '/api/products', { name: 'A' }, 1000), { success: true, id: 1 })
    assert.deepEqual(await apiFetch('POST', '/api/products', { name: 'A' }, 1000), { success: true, id: 2 })
    assert.deepEqual(await apiFetch('POST', '/api/products', { name: 'B' }, 1000), { success: true, id: 3 })
    assert.equal(calls.length, 3)
  } finally {
    globalThis.fetch = originalFetch
    resetApiState()
  }
})

await runTest('GET, HEAD, and OPTIONS requests never serialize a request body', async () => {
  resetApiState()
  setSyncServerUrl('https://sync.example.test')
  const originalFetch = globalThis.fetch
  const calls: FetchCall[] = []
  globalThis.fetch = ((...args: FetchCall) => {
    calls.push(args)
    return Promise.resolve(new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
  }) as typeof fetch

  try {
    await apiFetch('GET', '/api/system/integration-doctor', null, 1000)
    await apiFetch('HEAD', '/api/health', { unsafe: true }, 1000)
    await apiFetch('OPTIONS', '/api/products', { unsafe: true }, 1000)

    for (const [, init] of calls) {
      assert.ok(init)
      assert.ok(!Object.prototype.hasOwnProperty.call(init, 'body') || init.body === undefined)
    }
  } finally {
    globalThis.fetch = originalFetch
    resetApiState()
  }
})

await runTest('apiFetch uses HttpOnly cookie credentials and no JS-readable auth header', async () => {
  resetApiState()
  setSyncServerUrl('https://sync.example.test')
  const originalFetch = globalThis.fetch
  const calls: FetchCall[] = []
  globalThis.fetch = ((...args: FetchCall) => {
    calls.push(args)
    return Promise.resolve(new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
  }) as typeof fetch

  try {
    await apiFetch('POST', '/api/products', { name: 'Cookie Only' }, 1000)
    assert.equal(calls.length, 1)
    const [, init] = calls[0]
    assert.ok(init)
    assert.equal(init.credentials, 'include')
    assert.equal(Object.prototype.hasOwnProperty.call(init.headers, `x-auth-${'session'}`), false)
  } finally {
    globalThis.fetch = originalFetch
    resetApiState()
  }
})

await runTest('transient gateway statuses are classified for Cloudflare and proxy outages', () => {
  assert.equal(isTransientGatewayError(502), true)
  assert.equal(isTransientGatewayError(503), true)
  assert.equal(isTransientGatewayError(504), true)
  assert.equal(isTransientGatewayError(520), true)
  assert.equal(isTransientGatewayError(530), true)
  assert.equal(isTransientGatewayError(500), false)
  assert.equal(isTransientGatewayError(409), false)
})

await runTest('health connectivity check treats auth failures as reachable but gateway outages as offline', () => {
  assert.equal(isReachableServerResponseStatus(200), true)
  assert.equal(isReachableServerResponseStatus(401), true)
  assert.equal(isReachableServerResponseStatus(403), true)
  assert.equal(isReachableServerResponseStatus(500), true)
  assert.equal(isReachableServerResponseStatus(530), false)
  assert.equal(isReachableServerResponseStatus(0), false)
})

await runTest('health probes reuse in-flight and fresh startup checks', async () => {
  resetApiState()
  setSyncServerUrl('https://sync.example.test')
  const originalFetch = globalThis.fetch
  const calls: FetchCall[] = []
  const deferred = createDeferredResponse({ status: 'ok', runtime: { frontend: { hash: 'dev' } } })
  globalThis.fetch = ((...args: FetchCall) => {
    calls.push(args)
    return calls.length === 1
      ? deferred.promise
      : Promise.resolve(new Response(JSON.stringify({ status: 'ok' }), { status: 200 }))
  }) as typeof fetch

  try {
    const first = pingServerHealth()
    const second = pingServerHealth()
    assert.equal(calls.length, 1)
    deferred.resolve()
    const firstResult = await first
    const secondResult = await second
    assert.equal(firstResult.online, true)
    assert.equal(secondResult.online, true)

    const thirdResult = await pingServerHealth()
    assert.equal(thirdResult.online, true)
    assert.equal(calls.length, 1)
  } finally {
    globalThis.fetch = originalFetch
    resetApiState()
  }
})

await runTest('bootstrap runtime primes fresh health state without fetching health', async () => {
  resetApiState()
  setSyncServerUrl('https://sync.example.test')
  const originalFetch = globalThis.fetch
  const calls: FetchCall[] = []
  globalThis.fetch = ((...args: FetchCall) => {
    calls.push(args)
    return Promise.resolve(new Response(JSON.stringify({ status: 'ok' }), { status: 200 }))
  }) as typeof fetch

  try {
    const primed = primeServerHealthFromRuntime({ frontend: { revision: 'dev', hash: 'dev' } })
    assert.equal(primed.online, true)
    assert.equal(primed.status, 200)

    const reused = await pingServerHealth()
    assert.equal(reused.online, true)
    assert.equal(calls.length, 0)
  } finally {
    globalThis.fetch = originalFetch
    resetApiState()
  }
})

await runTest('api requests detect Cloudflare Access redirects without following them cross-origin', async () => {
  resetApiState()
  setSyncServerUrl('https://admin.example.test')
  const originalFetch = globalThis.fetch
  const calls: FetchCall[] = []
  globalThis.fetch = ((...args: FetchCall) => {
    calls.push(args)
    return Promise.resolve(new Response('', {
      status: 302,
      headers: { Location: 'https://team.cloudflareaccess.com/cdn-cgi/access/login/admin.example.test?redirect_url=%2Fapi%2Fproducts' },
    }))
  }) as typeof fetch

  try {
    await assert.rejects(
      () => apiFetch('GET', '/api/products', undefined, 1000),
      (error: unknown) => (error as { code?: string })?.code === 'cloudflare_access_required',
    )
    assert.equal(calls.length, 1)
    assert.equal(calls[0][1]?.redirect, 'manual')
    assert.equal(calls[0][1]?.credentials, 'include')
  } finally {
    globalThis.fetch = originalFetch
    resetApiState()
  }
})

await runTest('Cloudflare Access redirect classifier handles opaque browser redirects', () => {
  assert.equal(isCloudflareAccessRedirectResponse({ type: 'opaqueredirect' }), true)
  assert.equal(isCloudflareAccessRedirectResponse(new Response('', { status: 200 })), false)
})

await runTest('a bare non-JSON 401 (edge interference, e.g. Cloudflare Access) does not force a logout', async () => {
  resetApiState()
  setSyncServerUrl('https://sync.example.test')
  const originalFetch = globalThis.fetch
  const originalWindow = globalThis.window
  const originalCustomEvent = globalThis.CustomEvent
  const events: Event[] = []
  if (typeof globalThis.CustomEvent === 'undefined') {
    globalThis.CustomEvent = class TestCustomEvent extends Event {
      detail: unknown

      constructor(type: string, init: CustomEventInit = {}) {
        super(type)
        this.detail = init.detail
      }
    } as unknown as typeof CustomEvent
  }
  globalThis.window = {
    localStorage: createReadableStorage(),
    sessionStorage: createReadableStorage(),
    setTimeout,
    clearTimeout,
    dispatchEvent: (event: Event) => events.push(event),
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as Window & typeof globalThis
  // No JSON body at all - this app always returns { success, error, code }
  // JSON on failure, so a plain-text/HTML 401 like this can only have come
  // from something in front of the app (edge auth wall, WAF, stale cache).
  globalThis.fetch = (() => Promise.resolve(new Response('401 Not Found', { status: 401 }))) as typeof fetch

  try {
    let thrown: any = null
    try {
      await apiFetch('GET', '/api/organizations/bootstrap', undefined, 1000)
    } catch (error) {
      thrown = error
    }
    assert.ok(thrown, 'expected apiFetch to throw')
    assert.equal(thrown.code, 'edge_interference')
    assert.equal(events.some((event) => event.type === 'auth:unauthorized'), false, 'must not force a logout for edge interference')
  } finally {
    globalThis.fetch = originalFetch
    globalThis.window = originalWindow
    globalThis.CustomEvent = originalCustomEvent
    resetApiState()
  }
})

await runTest('a real invalid_session 401 (proper app JSON error) still forces a logout', async () => {
  resetApiState()
  setSyncServerUrl('https://sync.example.test')
  const originalFetch = globalThis.fetch
  const originalWindow = globalThis.window
  const originalCustomEvent = globalThis.CustomEvent
  const events: Event[] = []
  if (typeof globalThis.CustomEvent === 'undefined') {
    globalThis.CustomEvent = class TestCustomEvent extends Event {
      detail: unknown

      constructor(type: string, init: CustomEventInit = {}) {
        super(type)
        this.detail = init.detail
      }
    } as unknown as typeof CustomEvent
  }
  globalThis.window = {
    localStorage: createReadableStorage(),
    sessionStorage: createReadableStorage(),
    setTimeout,
    clearTimeout,
    dispatchEvent: (event: Event) => events.push(event),
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as Window & typeof globalThis
  globalThis.fetch = (() => Promise.resolve(new Response(
    JSON.stringify({ success: false, error: 'Please sign in again to continue.', code: 'invalid_session' }),
    { status: 401 },
  ))) as typeof fetch

  try {
    let thrown: any = null
    try {
      await apiFetch('GET', '/api/organizations/current', undefined, 1000)
    } catch (error) {
      thrown = error
    }
    assert.ok(thrown, 'expected apiFetch to throw')
    assert.equal(events.some((event) => event.type === 'auth:unauthorized'), true, 'a real invalid session should still force a logout')
  } finally {
    globalThis.fetch = originalFetch
    globalThis.window = originalWindow
    globalThis.CustomEvent = originalCustomEvent
    resetApiState()
  }
})

await runTest('read routes return fallback on transient gateway errors without sync:error', async () => {
  resetApiState()
  setSyncServerUrl('https://sync.example.test')
  const originalFetch = globalThis.fetch
  const originalWindow = globalThis.window
  const originalCustomEvent = globalThis.CustomEvent
  const events: Event[] = []
  if (typeof globalThis.CustomEvent === 'undefined') {
    globalThis.CustomEvent = class TestCustomEvent extends Event {
      detail: unknown

      constructor(type: string, init: CustomEventInit = {}) {
        super(type)
        this.detail = init.detail
      }
    } as unknown as typeof CustomEvent
  }
  globalThis.window = {
    localStorage: createReadableStorage(),
    sessionStorage: createReadableStorage(),
    setTimeout,
    clearTimeout,
    dispatchEvent: (event: Event) => events.push(event),
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as Window & typeof globalThis
  globalThis.fetch = (() => Promise.resolve(new Response('Gateway unavailable', { status: 530 }))) as typeof fetch

  try {
    const result = await route(
      'transient:read',
      () => apiFetch('GET', '/api/transient-read', undefined, 1000),
      () => ({ items: ['cached'] }),
    )
    assert.deepEqual(result, { items: ['cached'] })
    assert.equal(events.some((event) => event.type === 'sync:error'), false)
    assert.equal(events.some((event) => event.type === 'sync:transient-outage'), true)
  } finally {
    globalThis.fetch = originalFetch
    globalThis.window = originalWindow
    globalThis.CustomEvent = originalCustomEvent
    resetApiState()
  }
})

await runTest('integration doctor reads by GET with no null body; only the deep R2 write probe is a POST', () => {
  const source = fs.readFileSync(new URL('../src/api/systemRuntime.ts', import.meta.url), 'utf8')
  const block = source.match(/export function getIntegrationDoctor[\s\S]*?\n}/)?.[0] || ''
  assert.match(block, /apiFetch\('GET',\s*'\/api\/system\/integration-doctor',\s*undefined,/)
  assert.match(block, /deep\s*\?\s*apiFetch\('POST',\s*'\/api\/system\/integration-doctor',\s*\{\},/)
  assert.doesNotMatch(block, /apiFetch\('GET'[\s\S]*,\s*null\s*,/)
  assert.doesNotMatch(block, /\n\s*true,\s*\n\s*\)/)
})

await runTest('import job delete prefers canonical DELETE route with legacy fallback', () => {
  const source = fs.readFileSync(new URL('../src/api/importJobsTransport.ts', import.meta.url), 'utf8')
  assert.match(source, /export function deleteImportJob\(id:[\s\S]*apiFetch\('DELETE',\s*`\/api\/import-jobs\/\$\{encodedId\}/)
  assert.match(source, /apiFetch\('POST',\s*`\/api\/import-jobs\/\$\{encodedId\}\/delete`/)
})

await runTest('read-only 530 pollers use fallback data and backoff hooks', () => {
  const methodsSource = fs.readFileSync(new URL('../src/api/methods.ts', import.meta.url), 'utf8')
  const notificationSummarySource = fs.readFileSync(new URL('../src/api/notificationSummary.ts', import.meta.url), 'utf8')
  const importJobsTransportSource = fs.readFileSync(new URL('../src/api/importJobsTransport.ts', import.meta.url), 'utf8')
  const trackerSource = fs.readFileSync(new URL('../src/components/shared/BackgroundImportTracker.tsx', import.meta.url), 'utf8')
  const appContextSource = fs.readFileSync(new URL('../src/AppContext.tsx', import.meta.url), 'utf8')
  const appSource = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8')

  assert.doesNotMatch(methodsSource, /from '\.\/notificationSummary\.ts'/)
  assert.match(methodsSource, /function loadNotificationSummaryTransport\(\) \{[\s\S]*import\('\.\/notificationSummary\.ts'\)/)
  assert.match(notificationSummarySource, /isTransientGatewayError\(status\)/)
  assert.match(importJobsTransportSource, /lastImportJobsByQuery/)
  assert.match(importJobsTransportSource, /transient:\s*true/)
  assert.match(trackerSource, /pollBackoffMs/)
  assert.match(trackerSource, /nextImportTrackerBackoff/)
  assert.match(trackerSource, /IMPORT_TRACKER_LOAD_TIMEOUT_MS/)
  assert.match(trackerSource, /IMPORT_TRACKER_PREFLIGHT_TIMEOUT_MS/)
  assert.match(trackerSource, /withLoaderTimeout\(/)
  assert.match(trackerSource, /DISMISSABLE_STATUSES/)
  assert.match(trackerSource, /handleDismiss/)
  assert.match(appContextSource, /syncErrorLogAtRef/)
  assert.match(appContextSource, /console\.warn\('\[sync:transient\]'/)
  assert.match(appSource, /sync:transient-outage/)
  assert.match(appSource, /t\('server_tunnel_reconnecting'\) \|\| 'Reconnecting\. Saved data still shows\.'/)
})

await runTest('app bootstrap converts invalid sessions into an explicit unauthorized result', () => {
  const source = fs.readFileSync(new URL('../src/api/appBootstrapTransport.ts', import.meta.url), 'utf8')
  assert.match(source, /if\s*\(isInvalidSessionError\(error\)\)/)
  assert.match(source, /unauthorized:\s*true/)
  assert.match(source, /authError:[\s\S]*'Please sign in again to continue\.'/)
  assert.match(source, /apiFetch\('GET', '\/api\/auth\/bootstrap'\)/)
  assert.match(source, /ensureBootstrapServerUrl\(\)/)
  assert.match(source, /function buildLocalBootstrap\(\): AppBootstrapPayload[\s\S]*settings: \{\}/)
  assert.doesNotMatch(source, /purgeSensitiveLiveServerMirrors\(\)/)
  assert.doesNotMatch(source, /localGetSettings\(\)/)
})

await runTest('stable auth bootstrap side reads use shared read cache', () => {
  const source = fs.readFileSync(new URL('../src/api/authTransport.ts', import.meta.url), 'utf8')

  assert.match(source, /import \{ apiFetch, route \} from '\.\/http\.ts'/)
  assert.match(source, /route\(\s*'auth:verification-capabilities'/)
  assert.match(source, /route\(\s*'organizations:bootstrap'/)
  assert.doesNotMatch(source, /export function getVerificationCapabilities\(\): Promise<unknown> \{\s*return apiFetch\('GET', '\/api\/auth\/verification-capabilities'\)\s*\}/)
  assert.doesNotMatch(source, /export function getOrganizationBootstrap\(\): Promise<unknown> \{\s*return apiFetch\('GET', '\/api\/organizations\/bootstrap'\)\s*\}/)
})

await runTest('paged audit and user-attributed activity APIs expose user filters', () => {
  const source = fs.readFileSync(new URL('../src/api/methods.ts', import.meta.url), 'utf8')
  const auditLogTransportSource = fs.readFileSync(new URL('../src/api/auditLogTransport.ts', import.meta.url), 'utf8')
  const inventoryTransportSource = fs.readFileSync(new URL('../src/api/inventoryTransport.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /auditLogTransport\.ts|loadAuditLogTransport|export const getAuditLogs|export const deleteAuditLogsRetention/)
  assert.match(auditLogTransportSource, /appendQuery\('\/api\/system\/audit-logs', query\)/)
  assert.match(auditLogTransportSource, /const auditRows = Array\.isArray\(result\) \? result : \(result\?\.items \|\| \[\]\)/)
  assert.match(auditLogTransportSource, /const AUDIT_LOG_MIRROR_IDLE_DELAY_MS = 10_000/)
  assert.match(auditLogTransportSource, /scheduleAuditLogMirror\(auditRows\)/)
  assert.match(auditLogTransportSource, /getLocalMirrorsModule\(\)[\s\S]*\.then\(\(\{ mirrorTable \}\) => mirrorTable\('audit_logs'\)\(rows\)\)[\s\S]*\.catch\(\(\) => \{\}\)/)
  assert.match(auditLogTransportSource, /return result/)
  assert.doesNotMatch(auditLogTransportSource, /return mirrorTable\('audit_logs'\)\(rows\)/)
  assert.match(auditLogTransportSource, /nextCursor: null,\s*hasMore: false,/)
  assert.match(source, /getActionHistory\s*=\s*async\s*\([^)]*params\s*=\s*\{\}/)
  assert.match(source, /loadActionHistoryTransport\(\)[\s\S]*module\.getActionHistory\(scope, limit, params\)/)
  assert.match(source, /getInventoryMovements\s*=\s*async\s*\(params\s*=\s*\{\}/)
  assert.match(source, /loadInventoryTransport\(\)[\s\S]*getInventoryMovementsRequest\(params\)/)
  assert.match(inventoryTransportSource, /export function getInventoryMovements\(\{[\s\S]*userId/)
  assert.match(source, /getSales\s*=\s*async\s*\(params\)/)
})

await runTest('client API query strings use one shared builder', () => {
  const source = fs.readFileSync(new URL('../src/api/methods.ts', import.meta.url), 'utf8')
  const querySource = fs.readFileSync(new URL('../src/api/query.ts', import.meta.url), 'utf8')
  const actionHistoryTransportSource = fs.readFileSync(new URL('../src/api/actionHistoryTransport.ts', import.meta.url), 'utf8')
  const auditLogTransportSource = fs.readFileSync(new URL('../src/api/auditLogTransport.ts', import.meta.url), 'utf8')
  const productReadTransportSource = fs.readFileSync(new URL('../src/api/productReadTransport.ts', import.meta.url), 'utf8')
  const productWriteTransportSource = fs.readFileSync(new URL('../src/api/productWriteTransport.ts', import.meta.url), 'utf8')
  const salesTransportSource = fs.readFileSync(new URL('../src/api/salesTransport.ts', import.meta.url), 'utf8')
  const returnsTransportSource = fs.readFileSync(new URL('../src/api/returnsTransport.ts', import.meta.url), 'utf8')
  const returnsReadTransportSource = fs.readFileSync(new URL('../src/api/returnsReadTransport.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /from '\.\/query\.ts'/)
  assert.match(productReadTransportSource, /import \{ appendQuery, buildQueryString, normalizePositiveUniqueIds, type QueryParams \} from '\.\/query\.ts'/)
  assert.match(
    querySource,
    /export function buildQueryString\([\s\S]*for \(const key of Object\.keys\(params \|\| \{\}\)\)[\s\S]*appendQueryValue\(query, key, value, skipEmpty\)/,
  )
  assert.match(querySource, /export function appendQuery\(path: string, query: string\): string/)
  assert.equal(buildQueryString({ userId: 7, search: '', active: false }), 'userId=7&active=false')
  assert.equal(buildQueryString({ search: '' }, { skipEmpty: false }), 'search=')
  assert.equal(buildQueryString({ initial: ['A', 'B'], empty: '' }), 'initial=A&initial=B')
  assert.equal(appendQuery('/api/products', 'page=2'), '/api/products?page=2')
  assert.equal(appendQuery('/api/products', ''), '/api/products')
  assert.match(auditLogTransportSource, /const query = buildQueryString\(params\)/)
  assert.match(actionHistoryTransportSource, /const query = buildQueryString\(\{ scope, limit, \.\.\.\(params \|\| \{\}\) \}\)/)
  assert.match(productReadTransportSource, /const query = buildQueryString\(params\)/)
  assert.match(productWriteTransportSource, /ensureClientRequestId\(\{ \.\.\.getDevicePayload\(\), \.\.\.\(payload \|\| \{\}\) \}, 'product'\)/)
  assert.match(salesTransportSource, /buildQueryString\(params, \{ skipEmpty: false \}\)/)
  assert.match(returnsReadTransportSource, /buildQueryString\(params, \{ skipEmpty: false \}\)/)
  assert.match(returnsTransportSource, /export \{ getReturn, getReturns \}/)
  assert.match(source, /function loadReturnsTransport\(\) \{[\s\S]*import\('\.\/returnsTransport\.ts'\)/)
  assert.doesNotMatch(source, /getReturns\s*=\s*\(params\)[\s\S]*buildQueryString\(params, \{ skipEmpty: false \}\)/)
  assert.doesNotMatch(source, /new URLSearchParams\(Object\.entries/)
  assert.doesNotMatch(source, /\$\{q \? `\?\$\{q\}` : ''\}/)
  assert.doesNotMatch(source, /\$\{q \? '\?' \+ q : ''\}/)
})

await runTest('product id lookup normalizes ids without intermediate map/filter arrays', () => {
  const source = fs.readFileSync(new URL('../src/api/methods.ts', import.meta.url), 'utf8')
  const productReadTransportSource = fs.readFileSync(new URL('../src/api/productReadTransport.ts', import.meta.url), 'utf8')
  const querySource = fs.readFileSync(new URL('../src/api/query.ts', import.meta.url), 'utf8')
  assert.match(
    querySource,
    /export function normalizePositiveUniqueIds\(ids: unknown\[\] = \[\], limit = 100\): number\[\][\s\S]*const seen = new Set<number>\(\)[\s\S]*for \(const value of ids \|\| \[\]\)[\s\S]*uniqueIds\.push\(id\)[\s\S]*if \(uniqueIds\.length >= limit\) break/,
  )
  assert.match(productReadTransportSource, /const uniqueIds = normalizePositiveUniqueIds\(ids, Number\.MAX_SAFE_INTEGER\)/)
  assert.deepEqual(normalizePositiveUniqueIds([3, '3', '2', 0, -1, 'x', 4], 2), [3, 2])
  assert.doesNotMatch(source, /Array\.from\(new Set\(\(ids \|\| \[\]\)\.map/)
  assert.doesNotMatch(productReadTransportSource, /Array\.from\(new Set\(\(ids \|\| \[\]\)\.map/)
})

await runTest('idempotency request payload helpers preserve existing ids and cap user-provided ids', () => {
  const generated = createClientRequestId('sale')
  assert.match(generated, /^sale_/)
  assert.deepEqual(
    ensureClientRequestId({ client_request_id: ` ${'x'.repeat(125)} `, name: 'Serum' }, 'product'),
    { client_request_id: 'x'.repeat(120), name: 'Serum' },
  )
  const ensured = ensureClientRequestId({ name: 'Serum' }, 'product')
  assert.equal(ensured.name, 'Serum')
  assert.match(String(ensured.client_request_id), /^product_/)
})

await runTest('conflict preview helpers strip metadata and keep return item intent compact', () => {
  assert.deepEqual(
    buildAttemptedSettings({ storeName: 'Leang', updatedAt: 'server', expected_updated_at: 'old' }),
    { storeName: 'Leang' },
  )
  assert.deepEqual(
    buildAttemptedReturnItems([
      { product_name: 'Mask', quantity: 2 },
      { product_name: 'Serum', quantity: 0, return_to_stock: false },
    ]),
    [
      { product_name: 'Mask', quantity: 2, return_to_stock: true },
      { product_name: 'Serum', quantity: 0, return_to_stock: false },
    ],
  )
})

await runTest('pending sync preview serializes only the compact visible queue slice', () => {
  const items = Array.from({ length: PENDING_SYNC_PREVIEW_LIMIT + 2 }, (_, index) => ({
    _seq: index + 1,
    channel: 'sales:create',
    operation: '',
    entity_id: index + 10,
    status: index === 0 ? '' : 'failed',
    retry_count: String(index),
  }))
  const preview = serializePendingSyncPreview(items)
  assert.equal(preview.length, PENDING_SYNC_PREVIEW_LIMIT)
  assert.deepEqual(preview[0], {
    _seq: 1,
    channel: 'sales:create',
    operation: null,
    entity_table: null,
    entity_id: 10,
    entity_name: null,
    status: 'pending',
    created_at: null,
    updated_at: null,
    retry_count: 0,
    retry_at: null,
    error: null,
    error_code: null,
  })
  assert.equal(preview.at(-1)?._seq, PENDING_SYNC_PREVIEW_LIMIT)
})

await runTest('actor query helper appends current user context and extra parameters without empty values', () => {
  const originalWindow = globalThis.window
  const sessionValues = new Map<string, string>([
    ['businessos_user', JSON.stringify({ id: 42, name: ' Admin User ' })],
  ])
  const storage = {
    getItem: (key: string) => sessionValues.get(key) || null,
    setItem: (key: string, value: string) => sessionValues.set(key, value),
    removeItem: (key: string) => sessionValues.delete(key),
  }
  globalThis.window = {
    sessionStorage: storage,
    localStorage: storage,
  } as unknown as Window & typeof globalThis

  try {
    assert.deepEqual(getCurrentUserContext(), { userId: 42, userName: 'Admin User' })
    assert.equal(
      appendActorQuery('/api/users?limit=10', { page: 2, search: '', enabled: false }),
      '/api/users?limit=10&userId=42&userName=Admin+User&page=2&enabled=false',
    )
  } finally {
    globalThis.window = originalWindow
  }
})

await runTest('portal HTTP helper prefers browser origin and keeps fetch abort signals wired', async () => {
  resetApiState()
  setSyncServerUrl('https://sync.example.test/')
  assert.equal(getPortalBaseUrl(), 'https://sync.example.test')

  const originalWindow = globalThis.window
  const originalFetch = globalThis.fetch
  const calls: FetchCall[] = []
  globalThis.window = {
    localStorage: createReadableStorage(),
    sessionStorage: createReadableStorage(),
    location: { origin: 'https://browser.example.test/' },
  } as unknown as Window & typeof globalThis
  globalThis.fetch = ((...args: FetchCall) => {
    calls.push(args)
    return Promise.resolve(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
  }) as typeof fetch

  try {
    assert.equal(getPortalBaseUrl(), 'https://browser.example.test')
    const response = await fetchJsonWithTimeout('https://browser.example.test/api/portal/config', {
      headers: { 'bypass-tunnel-reminder': 'true' },
    }, 500)
    assert.equal(response.ok, true)
    assert.equal(calls.length, 1)
    assert.ok(calls[0][1]?.signal instanceof AbortSignal)
  } finally {
    globalThis.window = originalWindow
    globalThis.fetch = originalFetch
    resetApiState()
  }
})

await runTest('import transport helper posts multipart forms through the live server path', async () => {
  resetApiState()
  setSyncServerUrl('https://sync.example.test/')
  const originalFetch = globalThis.fetch
  const calls: FetchCall[] = []
  globalThis.fetch = ((...args: FetchCall) => {
    calls.push(args)
    return Promise.resolve(new Response(JSON.stringify({ data: { uploaded: 1 } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }))
  }) as typeof fetch

  try {
    const headers = buildMultipartHeaders()
    assert.equal(headers['bypass-tunnel-reminder'], 'true')
    assert.equal(typeof headers['x-client-time'], 'string')
    assert.equal(withImportDeviceInfo({ source: 'ui' }).source, 'ui')
    const form = new FormData()
    form.append('file', new Blob(['id\n1\n'], { type: 'text/csv' }), 'products.csv')
    assert.deepEqual(await apiFormPost('/api/import-jobs/7/csv', form, 'importJobs:csv'), { uploaded: 1 })
    assert.equal(calls.length, 1)
    assert.equal(String(calls[0][0]), 'https://sync.example.test/api/import-jobs/7/csv')
    assert.equal(calls[0][1]?.method, 'POST')
    assert.equal(calls[0][1]?.credentials, 'include')
    assert.equal((calls[0][1]?.headers as Record<string, string>)?.['bypass-tunnel-reminder'], 'true')
    assert.equal(calls[0][1]?.body, form)
  } finally {
    globalThis.fetch = originalFetch
    resetApiState()
  }
})

await runTest('import job transport emits explicit activity events for lazy tracker wakeup', async () => {
  resetApiState()
  setSyncServerUrl('https://sync.example.test/')
  const originalFetch = globalThis.fetch
  const originalWindow = globalThis.window
  const events: Array<{ type: string; detail: Record<string, unknown> }> = []
  const listeners = new Map<string, Set<(event: Event) => void>>()
  globalThis.window = {
    localStorage: createReadableStorage(),
    sessionStorage: createReadableStorage(),
    dispatchEvent: (event: Event) => {
      events.push({
        type: event.type,
        detail: event instanceof CustomEvent ? event.detail as Record<string, unknown> : {},
      })
      for (const listener of listeners.get(event.type) || []) listener(event)
      return true
    },
    addEventListener: (type: string, listener: (event: Event) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)?.add(listener)
    },
    removeEventListener: (type: string, listener: (event: Event) => void) => {
      listeners.get(type)?.delete(listener)
    },
  } as unknown as Window & typeof globalThis
  globalThis.fetch = (() => Promise.resolve(new Response(JSON.stringify({ data: { ok: true } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  }))) as typeof fetch

  try {
    await createImportJob({ type: 'products' })
    await startImportJob(7)
    await uploadImportJobCsv({ jobId: 7, text: 'sku\nA1\n', fileName: 'products.csv' })
    assert.deepEqual(events.map((event) => event.type), [
      'import-job:activity',
      'import-job:activity',
      'import-job:activity',
    ])
    assert.deepEqual(events.map((event) => event.detail.action), ['create', 'start', 'upload-csv'])
    assert.equal(events[1].detail.jobId, '7')
    assert.equal(events[2].detail.jobId, '7')
  } finally {
    globalThis.fetch = originalFetch
    globalThis.window = originalWindow
    resetApiState()
  }
})

await runTest('cooldown fallback helpers keep typed notification and Drive fallbacks', () => {
  clearNotificationSummaryMissing()
  clearDriveSyncStatusCooldown()

  assert.deepEqual(getNotificationSummaryFallback({ unavailable: true }), {
    unreadCount: 0,
    sections: [],
    preferences: {},
    unavailable: true,
  })
  assert.deepEqual(getDriveSyncStatusFallback({ cooldownUntil: 123 }), {
    item: null,
    unavailable: true,
    cooldownUntil: 123,
  })

  const notificationUntil = markNotificationSummaryMissing(1_000)
  const driveUntil = markDriveSyncStatusCooldown(2_000)
  assert.ok(notificationUntil > 1_000)
  assert.ok(driveUntil > 2_000)
  assert.equal(readNotificationSummaryMissingUntil(), notificationUntil)
  assert.equal(readDriveSyncStatusCooldown(), driveUntil)

  clearNotificationSummaryMissing()
  clearDriveSyncStatusCooldown()
  assert.equal(readNotificationSummaryMissingUntil(), 0)
  assert.equal(readDriveSyncStatusCooldown(), 0)
})

await runTest('local mirror helper returns server data while mirroring asynchronously', async () => {
  const result = { ok: true }
  let mirrored: unknown = null
  assert.equal(mirrorReadResult(async (value) => { mirrored = value }, result), result)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(mirrored, result)
})

// B5 G1: the Expenses page no longer reloads on a 'sales' push, so a reconnect or a new data epoch (restore, cutover, maintenance clear,
// reset) has to name 'fees' itself. 'sales' stays as the control that the list was not replaced.
await runTest('the global data refresh (reconnect, new data epoch) reaches the Expenses page', () => {
  const originalWindow = globalThis.window
  const originalCustomEvent = globalThis.CustomEvent
  const channels: string[] = []
  globalThis.CustomEvent = class { detail: unknown; constructor(_type: string, init: { detail?: unknown } = {}) { this.detail = init.detail } } as unknown as typeof CustomEvent
  globalThis.window = { dispatchEvent: (event: Event) => channels.push((event as CustomEvent).detail.channel) } as unknown as Window & typeof globalThis
  try {
    dispatchGlobalDataRefresh()
    assert.ok(channels.includes('fees'), 'fees is refreshed on reconnect / epoch change')
    assert.ok(channels.includes('sales'), 'control: sales is still refreshed')
  } finally {
    globalThis.window = originalWindow
    globalThis.CustomEvent = originalCustomEvent
  }
})

await runTest('sync runtime helpers emit compact window events with timestamps', () => {
  const originalWindow = globalThis.window
  const originalCustomEvent = globalThis.CustomEvent
  const events: Event[] = []
  if (typeof globalThis.CustomEvent === 'undefined') {
    globalThis.CustomEvent = class TestCustomEvent extends Event {
      detail: unknown

      constructor(type: string, init: CustomEventInit = {}) {
        super(type)
        this.detail = init.detail
      }
    } as unknown as typeof CustomEvent
  }
  globalThis.window = {
    localStorage: createReadableStorage(),
    sessionStorage: createReadableStorage(),
    dispatchEvent: (event: Event) => events.push(event),
  } as unknown as Window & typeof globalThis

  try {
    dispatchSyncUpdates(['products', 'dashboard'], 'unit-test')
    assert.equal(events.length, 2)
    assert.equal(events[0].type, 'sync:update')
    assert.equal((events[0] as CustomEvent).detail.channel, 'products')
    assert.equal((events[1] as CustomEvent).detail.channel, 'dashboard')
    assert.equal(typeof (events[1] as CustomEvent).detail.ts, 'number')
  } finally {
    globalThis.window = originalWindow
    globalThis.CustomEvent = originalCustomEvent
  }
})

await runTest('browser dialog image fallbacks stay null for browser-hosted media', async () => {
  assert.equal(await openImageDialog(), null)
  assert.equal(await getImageDataUrl('/uploads/product.jpg'), null)
})

await runTest('actor query and query cache cleanup avoid chained entry/filter allocations', () => {
  const source = fs.readFileSync(new URL('../src/api/methods.ts', import.meta.url), 'utf8')
  const actorQuerySource = fs.readFileSync(new URL('../src/api/actorQuery.ts', import.meta.url), 'utf8')
  const localMirrorsSource = fs.readFileSync(new URL('../src/api/localMirrors.ts', import.meta.url), 'utf8')
  const portalHttpSource = fs.readFileSync(new URL('../src/api/portalHttp.ts', import.meta.url), 'utf8')
  const portalTransportSource = fs.readFileSync(new URL('../src/api/portalTransport.ts', import.meta.url), 'utf8')
  const lookupTransportSource = fs.readFileSync(new URL('../src/api/lookupTransport.ts', import.meta.url), 'utf8')
  const branchTransportSource = fs.readFileSync(new URL('../src/api/branchTransport.ts', import.meta.url), 'utf8')
  const productReadTransportSource = fs.readFileSync(new URL('../src/api/productReadTransport.ts', import.meta.url), 'utf8')
  const productWriteTransportSource = fs.readFileSync(new URL('../src/api/productWriteTransport.ts', import.meta.url), 'utf8')
  const settingsTransportSource = fs.readFileSync(new URL('../src/api/settingsTransport.ts', import.meta.url), 'utf8')
  const actionHistoryTransportSource = fs.readFileSync(new URL('../src/api/actionHistoryTransport.ts', import.meta.url), 'utf8')
  const inventoryTransportSource = fs.readFileSync(new URL('../src/api/inventoryTransport.ts', import.meta.url), 'utf8')
  const inventoryWriteTransportSource = fs.readFileSync(new URL('../src/api/inventoryWriteTransport.ts', import.meta.url), 'utf8')
  const rfidTransportSource = fs.readFileSync(new URL('../src/api/rfidTransport.ts', import.meta.url), 'utf8')
  const aiTransportSource = fs.readFileSync(new URL('../src/api/aiTransport.ts', import.meta.url), 'utf8')
  const authTransportSource = fs.readFileSync(new URL('../src/api/authTransport.ts', import.meta.url), 'utf8')
  const browserDialogsSource = fs.readFileSync(new URL('../src/api/browserDialogs.ts', import.meta.url), 'utf8')
  const importTransportSource = fs.readFileSync(new URL('../src/api/importTransport.ts', import.meta.url), 'utf8')
  const importJobsTransportSource = fs.readFileSync(new URL('../src/api/importJobsTransport.ts', import.meta.url), 'utf8')
  const fileTransportSource = fs.readFileSync(new URL('../src/api/fileTransport.ts', import.meta.url), 'utf8')
  const productImageUploadTransportSource = fs.readFileSync(new URL('../src/api/productImageUploadTransport.ts', import.meta.url), 'utf8')
  const contactsTransportSource = fs.readFileSync(new URL('../src/api/contactsTransport.ts', import.meta.url), 'utf8')
  const userReadTransportSource = fs.readFileSync(new URL('../src/api/userReadTransport.ts', import.meta.url), 'utf8')
  const userAdminTransportSource = fs.readFileSync(new URL('../src/api/userAdminTransport.ts', import.meta.url), 'utf8')
  const appBootstrapTransportSource = fs.readFileSync(new URL('../src/api/appBootstrapTransport.ts', import.meta.url), 'utf8')
  const auditLogTransportSource = fs.readFileSync(new URL('../src/api/auditLogTransport.ts', import.meta.url), 'utf8')
  const dashboardTransportSource = fs.readFileSync(new URL('../src/api/dashboardTransport.ts', import.meta.url), 'utf8')
  const salesTransportSource = fs.readFileSync(new URL('../src/api/salesTransport.ts', import.meta.url), 'utf8')
  const returnsTransportSource = fs.readFileSync(new URL('../src/api/returnsTransport.ts', import.meta.url), 'utf8')
  const pendingSyncTransportSource = fs.readFileSync(new URL('../src/api/pendingSyncTransport.ts', import.meta.url), 'utf8')
  const queryCacheSource = fs.readFileSync(new URL('../src/api/queryCache.ts', import.meta.url), 'utf8')
  const syncRuntimeSource = fs.readFileSync(new URL('../src/api/syncRuntime.ts', import.meta.url), 'utf8')
  const systemJobsSource = fs.readFileSync(new URL('../src/api/systemJobs.ts', import.meta.url), 'utf8')
  const systemRuntimeSource = fs.readFileSync(new URL('../src/api/systemRuntime.ts', import.meta.url), 'utf8')
  const driveSyncSource = fs.readFileSync(new URL('../src/api/driveSync.ts', import.meta.url), 'utf8')
  const notificationSummarySource = fs.readFileSync(new URL('../src/api/notificationSummary.ts', import.meta.url), 'utf8')
  const scopedKey = buildQueryCacheStorageKey(' products:search:x ')
  assert.match(scopedKey, /^read_cache:v2:/)
  assert.ok(scopedKey.endsWith(':products:search:x'))
  assert.equal(scopedKey, buildQueryCacheStorageKey(' products:search:x '), 'same runtime authority reuses the same key')
  resetActorReadSession()
  assert.notEqual(scopedKey, buildQueryCacheStorageKey('products:search:x'), 'new authenticated session cannot reuse prior persisted data')
  assert.doesNotMatch(source, /from '\.\/actorQuery\.ts'/)
  assert.doesNotMatch(source, /from '\.\/lookupTransport\.ts'/)
  assert.match(source, /function loadLookupTransport\(\) \{[\s\S]*import\('\.\/lookupTransport\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/branchTransport\.ts'/)
  assert.match(source, /function loadBranchTransport\(\) \{[\s\S]*import\('\.\/branchTransport\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/productReadTransport\.ts'/)
  assert.match(source, /function loadProductReadTransport\(\) \{[\s\S]*import\('\.\/productReadTransport\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/productWriteTransport\.ts'/)
  assert.match(source, /function loadProductWriteTransport\(\) \{[\s\S]*import\('\.\/productWriteTransport\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/aiTransport\.ts'/)
  assert.match(source, /function loadAiTransport\(\) \{[\s\S]*import\('\.\/aiTransport\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/actionHistoryTransport\.ts'/)
  assert.match(source, /function loadActionHistoryTransport\(\) \{[\s\S]*import\('\.\/actionHistoryTransport\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/inventoryTransport\.ts'/)
  assert.match(source, /function loadInventoryTransport\(\) \{[\s\S]*import\('\.\/inventoryTransport\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/rfidTransport\.ts'/)
  assert.match(source, /function loadRfidTransport\(\) \{[\s\S]*import\('\.\/rfidTransport\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/portalTransport\.ts'/)
  assert.match(source, /function loadPortalTransport\(\) \{[\s\S]*import\('\.\/portalTransport\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/authTransport\.ts'/)
  assert.match(source, /function loadAuthTransport\(\) \{[\s\S]*import\('\.\/authTransport\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/importJobsTransport\.ts'/)
  assert.match(source, /function loadImportJobsTransport\(\) \{[\s\S]*import\('\.\/importJobsTransport\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/fileTransport\.ts'/)
  assert.match(source, /function loadFileTransport\(\) \{[\s\S]*import\('\.\/fileTransport\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/contactsTransport\.ts'/)
  assert.match(source, /function loadContactsTransport\(\) \{[\s\S]*import\('\.\/contactsTransport\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/accessControlTransport\.ts'/)
  assert.doesNotMatch(source, /accessControlTransport\.ts/)
  assert.match(source, /function loadUserReadTransport\(\) \{[\s\S]*import\('\.\/userReadTransport\.ts'\)/)
  assert.match(source, /function loadUserAdminTransport\(\) \{[\s\S]*import\('\.\/userAdminTransport\.ts'\)/)
  assert.doesNotMatch(source, /import \{ getAppBootstrap as getAppBootstrapRequest \} from '\.\/appBootstrapTransport\.ts'/)
  assert.match(source, /await import\('\.\/appBootstrapTransport\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/customTablesTransport\.ts'/)
  assert.doesNotMatch(source, /customTablesTransport\.ts|loadCustomTablesTransport|export const getCustomTables|export const createCustomTable|export const getCustomTableData|export const insertCustomRow|export const updateCustomRow|export const deleteCustomRow/)
  assert.doesNotMatch(source, /auditLogTransport\.ts|loadAuditLogTransport|export const getAuditLogs|export const deleteAuditLogsRetention/)
  assert.doesNotMatch(source, /dashboardTransport\.ts|loadDashboardTransport|export const getDashboard|export const getAnalytics/)
  assert.doesNotMatch(source, /from '\.\/salesTransport\.ts'/)
  assert.match(source, /function loadSalesTransport\(\) \{[\s\S]*import\('\.\/salesTransport\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/queryCache\.ts'/)
  assert.match(source, /function loadQueryCacheModule\(\) \{[\s\S]*import\('\.\/queryCache\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/expectedUpdatedAt\.ts'/)
  assert.doesNotMatch(source, /withSettingsExpectedUpdatedAt/)
  assert.doesNotMatch(settingsTransportSource, /expectedUpdatedAt\.ts|SettingsMeta/, 'settings saves carry the scoped server version or none, never the device-local meta')
  assert.doesNotMatch(salesTransportSource, /expectedUpdatedAt\.ts/)
  assert.doesNotMatch(source, /from '\.\/localMirrors\.ts'/)
  assert.match(source, /function loadLocalMirrorsModule\(\) \{[\s\S]*import\('\.\/localMirrors\.ts'\)/)
  assert.match(returnsTransportSource, /import \{ getLocalDb \} from '\.\/lazyLocalDb\.ts'/)
  assert.doesNotMatch(returnsTransportSource, /routeMirrored|mirrorTable/)
  assert.doesNotMatch(source, /from '\.\/syncRuntime\.ts'/)
  assert.doesNotMatch(source, /from '\.\/syncPreview\.ts'/)
  assert.doesNotMatch(source, /import\('\.\/localDb\.ts'\)/)
  assert.doesNotMatch(source, /pendingSyncTransport/)
  assert.doesNotMatch(source, /from '\.\/systemJobs\.ts'/)
  assert.match(source, /function loadSystemJobsTransport\(\) \{[\s\S]*import\('\.\/systemJobs\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/systemRuntime\.ts'/)
  assert.match(source, /function loadSystemRuntimeModule\(\) \{[\s\S]*import\('\.\/systemRuntime\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/driveSync\.ts'/)
  assert.match(source, /function loadDriveSyncTransport\(\) \{[\s\S]*import\('\.\/driveSync\.ts'\)/)
  assert.doesNotMatch(source, /from '\.\/notificationSummary\.ts'/)
  assert.match(source, /function loadNotificationSummaryTransport\(\) \{[\s\S]*import\('\.\/notificationSummary\.ts'\)/)
  assert.match(source, /function loadBrowserDialogsModule\(\)[\s\S]*import\('\.\/browserDialogs\.ts'\)/)
  assert.match(source, /export async function openCSVDialog\(\)[\s\S]*openBrowserCSVDialog\(\)/)
  assert.equal(fs.existsSync(new URL('../src/api/expectedUpdatedAt.ts', import.meta.url)), false, 'the local-mirror version fallback is gone; every write sends the version its screen holds')
  assert.match(localMirrorsSource, /export function mirrorReadResult[\s\S]*return result/)
  assert.match(localMirrorsSource, /MIRROR_WRITE_IDLE_DELAY_MS = 10_000/)
  assert.match(localMirrorsSource, /window\.setTimeout\(\(\) => \{[\s\S]*requestIdleCallback[\s\S]*idle\(\(\) => run\(\), \{ timeout: MIRROR_WRITE_IDLE_DELAY_MS \}\)[\s\S]*\}, MIRROR_WRITE_IDLE_DELAY_MS\)/)
  assert.match(localMirrorsSource, /export function mirrorTable[\s\S]*for \(const row of Array\.isArray\(rows\) \? rows : \[\]\)[\s\S]*replaceTableContents/)
  assert.match(lookupTransportSource, /export function getCategories/)
  assert.match(lookupTransportSource, /const LOOKUP_MIRROR_WRITE_DELAY_MS = 10_000/)
  assert.match(lookupTransportSource, /import\('\.\/localMirrors\.ts'\)[\s\S]*mirrorTable\(config\.kind\)\(result\)/)
  assert.match(lookupTransportSource, /route\([\s\S]*\{ raceLocalFallback: false \}/)
  assert.match(lookupTransportSource, /\(\) => apiFetch\(config\.kind === 'units' \? 'PATCH' : 'PUT', `\$\{config\.path\}\/\$\{id\}`, payload\)/)
  assert.match(lookupTransportSource, /config\.kind === 'units' \? 'PATCH' : 'PUT'/)
  assert.doesNotMatch(lookupTransportSource, /refreshAppData/)
  assert.match(branchTransportSource, /export function getBranches/)
  assert.match(branchTransportSource, /mirrorTable\('branches'\)/)
  assert.match(branchTransportSource, /const body = \{ \.\.\.getDevicePayload\(\), \.\.\.\(payload \|\| \{\}\) \}/)
  assert.match(branchTransportSource, /export function getBranchStockIntegrity/)
  assert.match(branchTransportSource, /encodeURIComponent\(String\(id\)\)/)
  assert.match(source, /export const getBranches = async \(\) => \{[\s\S]*loadBranchTransport\(\)[\s\S]*getBranchesRequest\(\)/, 'legacy branch reads should lazy-load branch transport')
  assert.match(source, /export const transferStock = async payload => \{[\s\S]*loadBranchTransport\(\)[\s\S]*transferStockRequest\(payload\)/, 'legacy branch transfer writes should lazy-load branch transport')
  assert.match(productReadTransportSource, /export function searchProducts/)
  assert.match(productReadTransportSource, /export function getProductBootstrap/)
  assert.match(productReadTransportSource, /\/api\/products\/bootstrap/)
  assert.match(productReadTransportSource, /normalizePositiveUniqueIds\(ids, Number\.MAX_SAFE_INTEGER\)/)
  assert.match(productReadTransportSource, /readCachedQueryResult\(cacheKey\)/)
  assert.match(productReadTransportSource, /requireLiveServerWrite\('products:lookup:replace'\)/)
  assert.doesNotMatch(productReadTransportSource, /requireLiveServerWrite\([^)]*,\s*apiFetch/)
  assert.match(
    productWriteTransportSource,
    /export async function createProduct\(payload: ProductPayload = \{\}, assertCurrent\?: \(\) => void, writeIdentity\?: ActorWriteIdentity\)[\s\S]*const body = ensureClientRequestId\(\{ \.\.\.getDevicePayload\(\), \.\.\.\(payload \|\| \{\}\) \}, 'product'\)[\s\S]*\{ check\(\); return apiFetch\('POST', '\/api\/products', body\) \}/,
    'product create sends the caller payload directly to the product route, behind the actor-scope fence (43f656d3)',
  )
  assert.match(
    productWriteTransportSource,
    /export async function updateProduct\(id: string \| number, payload: ProductPayload = \{\}, assertCurrent\?: \(\) => void\)[\s\S]*const body = ensureClientRequestId\(\{ \.\.\.getDevicePayload\(\), \.\.\.\(payload \|\| \{\}\) \}, 'product-edit'\)[\s\S]*apiFetch\('PUT', `\/api\/products\/\$\{encodeId\(id\)\}`, body\)/,
    'product update preserves the caller payload and concurrency metadata on the product route',
  )
  assert.doesNotMatch(productWriteTransportSource, /ensureSupplierExists|apiFetch\('POST', '\/api\/suppliers'/,
    'product writes never create a hidden supplier contact')
  assert.match(productWriteTransportSource, /apiFetch\('POST', '\/api\/products\/variant'/)
  assert.match(productWriteTransportSource, /apiFetch\('POST', '\/api\/products\/bulk-import'/)
  assert.doesNotMatch(productWriteTransportSource, /cacheInvalidate\('suppliers'\)/,
    'product writes do not pretend that a supplier contact was created')
  assert.match(
    actorQuerySource,
    /export function appendActorQuery\(path: string, extra: ActorQueryParams = \{\}\): string[\s\S]*for \(const key of Object\.keys\(extra \|\| \{\}\)\)[\s\S]*const queryString = query\.toString\(\)[\s\S]*return `\$\{path\}\$\{path\.includes\('\?'\) \? '&' : '\?'\}\$\{queryString\}`/,
  )
  assert.match(portalHttpSource, /export async function fetchJsonWithTimeout\([\s\S]*const controller = new AbortController\(\)[\s\S]*signal: controller\.signal/)
  assert.match(portalTransportSource, /export async function searchPortalCatalogProducts/)
  assert.match(portalTransportSource, /getApiVersionMismatchCooldown\(path\)/)
  assert.match(portalTransportSource, /markApiVersionMismatch\(path, res\.status\)/)
  assert.match(portalTransportSource, /export function getPortalSubmissionsForReview/)
  assert.match(actionHistoryTransportSource, /export function getActionHistory/)
  assert.match(actionHistoryTransportSource, /appendQuery\('\/api\/action-history', query\)/)
  assert.match(actionHistoryTransportSource, /export function undoActionHistory/)
  assert.match(inventoryTransportSource, /export function searchInventoryProducts/)
  assert.match(inventoryTransportSource, /export function getInventoryBootstrap/)
  assert.match(inventoryTransportSource, /appendQuery\('\/api\/inventory\/bootstrap', query\)/)
  assert.match(inventoryTransportSource, /readCachedQueryResult\(cacheKey\)/)
  assert.doesNotMatch(inventoryTransportSource, /ensureClientRequestId|getClientDeviceInfo|export function saveInventoryReasons|export function adjustStock/, 'inventory read transport should not carry mutation-only dependencies')
  assert.match(source, /export const getInventoryBootstrap = async \(params = \{\}\) => \{[\s\S]*loadInventoryTransport\(\)[\s\S]*getInventoryBootstrapRequest\(params\)/, 'legacy inventory bootstrap should lazy-load inventory read transport')
  assert.match(source, /export const getInventoryReasons = async \(\) => \{[\s\S]*loadInventoryTransport\(\)[\s\S]*getInventoryReasonsRequest\(\)/, 'legacy inventory reasons read should lazy-load inventory read transport')
  assert.match(inventoryWriteTransportSource, /export function saveInventoryReasons/)
  assert.match(inventoryWriteTransportSource, /export function adjustStock/)
  assert.match(inventoryWriteTransportSource, /ensureClientRequestId/)
  assert.match(rfidTransportSource, /export function getRfidStatus/)
  assert.match(rfidTransportSource, /encodeURIComponent\(String\(id\)\)/)
  assert.match(rfidTransportSource, /export function applyRfidSession/)
  assert.match(aiTransportSource, /export function getAiProviders/)
  assert.match(aiTransportSource, /appendActorQuery\('\/api\/ai\/providers'\)/)
  assert.match(aiTransportSource, /export function getAiResponses/)
  assert.match(authTransportSource, /export (async )?function login/)
  assert.match(authTransportSource, /getClientDeviceInfo\(\)/)
  assert.match(authTransportSource, /export function otpSetup/)
  assert.match(authTransportSource, /export function otpStatus/)
  assert.match(authTransportSource, /export (async )?function startGoogleOauth/)
  assert.match(authTransportSource, /export function searchOrganizations/)
  assert.match(source, /export const login = async \(payload\) => \{[\s\S]*loadAuthTransport\(\)[\s\S]*loginRequest\(payload\)/, 'legacy login should lazy-load auth transport')
  assert.match(source, /export const getOrganizationBootstrap = async \(\) => \{[\s\S]*loadAuthTransport\(\)[\s\S]*getOrganizationBootstrapRequest\(\)/, 'legacy organization bootstrap should lazy-load auth transport')
  assert.match(source, /export const otpSetup = async \(payload\) => \{[\s\S]*loadAuthTransport\(\)[\s\S]*otpSetupRequest\(payload\)/, 'legacy OTP setup should lazy-load auth transport')
  assert.match(importTransportSource, /export async function apiFormPost\([\s\S]*requireLiveServerWrite\(channel,[\s\S]*credentials: 'include'[\s\S]*body: form/)
  assert.match(importJobsTransportSource, /export function listImportJobs/)
  assert.match(importJobsTransportSource, /assertActorReadScope\(scope\)\s+lastImportJobsByQuery\.set\(query, \{ data: result, scope \}\)/)
  assert.match(importJobsTransportSource, /cached && isActorReadScopeCurrent\(cached\.scope\) \? cached\.data/)
  assert.match(importJobsTransportSource, /if \(permissionFailure\) throw permissionFailure/)
  assert.match(importJobsTransportSource, /export function deleteImportJob/)
  assert.match(importJobsTransportSource, /apiFetch\('DELETE', `\/api\/import-jobs\/\$\{encodedId\}\$\{force\}`/)
  assert.match(importJobsTransportSource, /apiFetch\('POST', `\/api\/import-jobs\/\$\{encodedId\}\/delete`/)
  assert.match(importJobsTransportSource, /appendDeviceFields\(form\)/)
  assert.match(importJobsTransportSource, /for \(let offset = 0; offset < browserFiles\.length; offset \+= batchSize\)/)
  assert.match(importJobsTransportSource, /downloadImportJobErrors/)
  assert.match(fileTransportSource, /export async function getFiles/)
  assert.match(fileTransportSource, /normalizeFileListResult\(result, params\)/)
  assert.match(fileTransportSource, /export async function uploadFileAsset/)
  assert.match(fileTransportSource, /xhr\.upload\.onprogress/)
  assert.match(fileTransportSource, /dataUrlToBlob\(filePath\)/)
  assert.match(fileTransportSource, /export async function uploadUserAvatar/)
  assert.doesNotMatch(fileTransportSource, /export async function uploadProductImage|products:uploadImage|\/api\/products\/upload-image/, 'focused file transport should not duplicate product image upload logic')
  assert.match(productImageUploadTransportSource, /export async function uploadProductImage/)
  assert.doesNotMatch(source, /productImageUploadTransport\.ts|loadProductImageUploadTransport|export const uploadProductImage/, 'legacy API registry should not retain product-image upload wrappers after Products owns the focused transport')
  assert.match(contactsTransportSource, /const CONTACT_ENTITY/)
  assert.match(contactsTransportSource, /function readContactList/)
  assert.match(contactsTransportSource, /hasPagedParams\(params\)/)
  assert.match(contactsTransportSource, /readCachedQueryResult\(cacheKey\)/)
  assert.match(contactsTransportSource, /ensureClientRequestId\(\{ \.\.\.getDevicePayload\(\), \.\.\.\(payload \|\| \{\}\) \}, config\.requestIdPrefix\)/)
  assert.doesNotMatch(contactsTransportSource, /updateContact|deleteContact|bulkImportContact/, 'contact writes live only in contactWriteTransport.ts')
  assert.match(contactsTransportSource, /export function getCustomerPointSummaries/)
  assert.match(contactsTransportSource, /function getCsvTemplateModule\(\): Promise<CsvTemplateModule>[\s\S]*import\('\.\.\/utils\/csvTemplate\.ts'\)/)
  assert.match(contactsTransportSource, /export function downloadCustomerTemplate\(\): Promise<void>[\s\S]*buildContactCsvTemplate\(\[/)
  assert.doesNotMatch(
    contactsTransportSource,
    /buildContactCsvTemplate\(\[\s*'_/,
    'customer/supplier templates should start at a real data column, not an internal bookkeeping field like _conflict_mode',
  )
  assert.doesNotMatch(
    source,
    /buildImportCsvTemplate\(\[\s*'_/,
    'delivery/sales/inventory templates should start at a real data column, not an internal bookkeeping field like _conflict_mode',
  )
  const productsTemplateBlock = source.match(/return buildImportCsvTemplate\(\[\s*\n([\s\S]*?)\], 'products-template\.csv'/)?.[1] || ''
  assert.ok(productsTemplateBlock.trim().startsWith("'name'"), 'products template should start at name, not internal fields like _action')
  assert.match(source, /export const getUsers = async \(\) => \{[\s\S]*loadUserReadTransport\(\)[\s\S]*getUsersRequest\(\)/, 'legacy user list reads should lazy-load the narrow user-read transport')
  assert.match(source, /export const createUser = async d => \{[\s\S]*loadUserAdminTransport\(\)[\s\S]*createUserRequest\(d\)/, 'legacy user writes should lazy-load the user-admin transport')
  assert.match(source, /export const getUserProfile = async \(id\) => \{[\s\S]*loadUserAdminTransport\(\)[\s\S]*getUserProfileRequest\(id\)/, 'legacy user profile reads should lazy-load the user-admin transport')
  assert.match(source, /export const getUserAuthMethods = async \(id\) => \{[\s\S]*loadUserAdminTransport\(\)[\s\S]*getUserAuthMethodsRequest\(id\)/, 'legacy user auth methods should lazy-load the user-admin transport')
  assert.match(source, /export const resetPassword = async \(id, d\) => \{[\s\S]*loadUserAdminTransport\(\)[\s\S]*resetPasswordRequest\(id, d\)/, 'legacy password resets should lazy-load the user-admin transport')
  assert.match(source, /export const getRoles = async \(\) => \{[\s\S]*loadUserAdminTransport\(\)[\s\S]*getRolesRequest\(\)/, 'legacy role reads should lazy-load the user-admin transport')
  assert.match(userReadTransportSource, /export function getUsers/)
  assert.match(userReadTransportSource, /appendActorQuery\('\/api\/users'\)/)
  assert.match(userReadTransportSource, /import\('\.\/lazyLocalDb\.ts'\)/)
  assert.match(userAdminTransportSource, /import \{ getUsers as getUsersRequest \} from '\.\/userReadTransport\.ts'/)
  assert.match(userAdminTransportSource, /export function getUserProfile/)
  assert.match(userAdminTransportSource, /export function getUserAuthMethods/)
  assert.doesNotMatch(userAdminTransportSource, /provider-disconnect/)
  assert.match(userAdminTransportSource, /export function resetPassword/)
  assert.match(userAdminTransportSource, /export function getRoles/)
  assert.match(userAdminTransportSource, /import\('\.\/lazyLocalDb\.ts'\)/)
  assert.match(userAdminTransportSource, /apiFetch\('PUT', `\/api\/roles\/\$\{encodeId\(id\)\}`, payload\)/)
  assert.match(userAdminTransportSource, /encodeURIComponent\(String\(id\)\)/)
  assert.doesNotMatch(userAdminTransportSource, /from '\.\/localMirrors\.ts'|from '\.\/lazyLocalDb\.ts'/, 'user-admin transport should not statically load local mirror or Dexie helpers')
  assert.match(appBootstrapTransportSource, /export async function getAppBootstrap/)
  assert.match(appBootstrapTransportSource, /getSyncServerUrl\(\)/)
  assert.match(appBootstrapTransportSource, /hasStoredUserSession\(\)/)
  assert.match(appBootstrapTransportSource, /isTransientGatewayError\(status\)/)
  assert.match(auditLogTransportSource, /export function getAuditLogs/)
  assert.match(auditLogTransportSource, /buildQueryString\(params\)/)
  assert.match(auditLogTransportSource, /const db = await getLocalDb\(\)[\s\S]*db\.table\('audit_logs'\)\.orderBy\('created_at'\)\.reverse\(\)\.limit\(pageSize\)\.toArray\(\)/)
  assert.match(auditLogTransportSource, /export function deleteAuditLogsRetention/)
  assert.match(auditLogTransportSource, /encodeURIComponent\(String\(olderThanDays\)\)/)
  assert.match(dashboardTransportSource, /export function getDashboard/)
  assert.match(dashboardTransportSource, /`dashboard:get:\$\{query\}`/)
  assert.match(dashboardTransportSource, /appendQuery\('\/api\/dashboard', query\)/)
  assert.match(dashboardTransportSource, /export function getAnalytics/)
  assert.match(dashboardTransportSource, /buildQueryString\(params, \{ skipEmpty: false \}\)/)
  assert.match(dashboardTransportSource, /`analytics:get:\$\{query\}`/)
  assert.match(dashboardTransportSource, /appendQuery\('\/api\/analytics', query\)/)
  assert.match(dashboardTransportSource, /export function getDashboardStartup/)
  assert.match(dashboardTransportSource, /`dashboard:startup:\$\{query\}`/)
  assert.match(dashboardTransportSource, /appendQuery\('\/api\/dashboard\/startup', query\)/)
  assert.match(salesTransportSource, /export function createSale/)
  assert.match(salesTransportSource, /route\(\s*'sales:create'/)
  assert.match(salesTransportSource, /const ownedPayload = stampOfflineSaleOwner\(payload\)[\s\S]*apiFetch\('POST', '\/api\/sales', ownedPayload\)/)
  assert.match(salesTransportSource, /export function createSaleWithoutWriteDedupe/)
  assert.match(salesTransportSource, /skipWriteDedupe: true/)
  assert.match(salesTransportSource, /export function getSales/)
  assert.match(salesTransportSource, /buildQueryString\(params, \{ skipEmpty: false \}\)/)
  assert.match(salesTransportSource, /mirrorReadResult\(/)
  assert.match(salesTransportSource, /raceLocalFallback: false/)
  assert.match(salesTransportSource, /staleWhileRevalidate: false/)
  assert.match(salesTransportSource, /retryTimedOutRead: false/)
  assert.match(salesTransportSource, /appendQuery\('\/api\/sales', query\)/)
  assert.match(salesTransportSource, /const db = await getLocalDb\(\)[\s\S]*db\.table\('sales'\)\.orderBy\('created_at'\)\.reverse\(\)\.limit\(1000\)\.toArray\(\)/)
  assert.match(salesTransportSource, /export async function updateSaleStatus\(/)
  assert.match(salesTransportSource, /const payload = ensureClientRequestId\(\{[\s\S]*sale_status: saleStatus,[\s\S]*\}, 'sale-status'\)/)
  assert.match(salesTransportSource, /apiFetch\('PATCH', `\/api\/sales\/\$\{encodeId\(id\)\}\/status`, payload\)/)
  assert.match(salesTransportSource, /export function getSalesExport\(params: QueryParams = \{\}\)/)
  assert.match(salesTransportSource, /appendQuery\('\/api\/sales\/export', query\)/)
  assert.doesNotMatch(source, /sales:updateStatus|sales:attachCustomer|sales:export|\/api\/sales\/export/)
  assert.match(returnsTransportSource, /export function createReturn\(payload: ReturnPayload = \{\}\)/)
  assert.match(returnsTransportSource, /ensureClientRequestId\(\{ \.\.\.getDevicePayload\(\), \.\.\.\(payload \|\| \{\}\) \}, 'return'\)/)
  assert.match(returnsTransportSource, /export function createSupplierReturn\(payload: ReturnPayload = \{\}\)/)
  assert.match(returnsTransportSource, /ensureClientRequestId\(\{ \.\.\.getDevicePayload\(\), \.\.\.\(payload \|\| \{\}\) \}, 'supplier_return'\)/)
  assert.match(returnsTransportSource, /export async function updateReturn\(id: number \| string, payload: ReturnPayload = \{\}\)/)
  assert.match(returnsTransportSource, /const body = ensureClientRequestId\(\{ \.\.\.getDevicePayload\(\), \.\.\.\(payload \|\| \{\}\) \}, 'return-edit'\)/)
  assert.match(returnsTransportSource, /buildAttemptedReturnItems\(Array\.isArray\(payload\.items\) \? payload\.items : \[\]\)/)
  assert.match(pendingSyncTransportSource, /import \{ getLocalDb \} from '\.\/lazyLocalDb\.ts'/)
  assert.match(pendingSyncTransportSource, /export async function discardPendingSyncQueue/)
  assert.doesNotMatch(pendingSyncTransportSource, /db\.table\('sync_queue'\)\.clear\(\)/)
  assert.match(pendingSyncTransportSource, /const review = await validatedReview\(reviewToken\)/)
  assert.match(pendingSyncTransportSource, /sameQueuedSaleRevision\(current, row\)/)
  assert.match(pendingSyncTransportSource, /offlineSaleOwnersMatch\(current\?\.payload\?\.offline_owner, review\.owner\)/)
  assert.match(pendingSyncTransportSource, /await queue\.delete\(row\._seq\)/)
  assert.match(pendingSyncTransportSource, /if \(row\._seq == null \|\| row\.status === 'syncing' \|\| !exported\.has\(row\._seq\)\) continue/)
  assert.match(pendingSyncTransportSource, /export async function getPendingSyncState/)
  assert.match(pendingSyncTransportSource, /serializePendingSyncPreview\(sorted\)/)
  assert.match(pendingSyncTransportSource, /export async function retryPendingSyncNow\(reviewToken\?: string\): Promise<unknown>[\s\S]*validatedReview\(reviewToken\)[\s\S]*syncPendingSalesQueue\(\{ force: true, manualRecovery: true, expectedOwner: review\.owner, reviewedRows: review\.rows \}\)/)
  assert.doesNotMatch(source, /sync_queue|serializePendingSyncPreview|syncPendingSalesQueue\(\{ force: true \}\)/)
  assert.match(
    queryCacheSource,
    /export async function clearCachedQueryResults\(prefixes: string\[\] = \[\]\): Promise<void>[\s\S]*const keys: string\[\] = \[\][\s\S]*for \(const value of Array\.isArray\(prefixes\) \? prefixes : \[\]\)[\s\S]*const matchingKeys: string\[\] = \[\][\s\S]*for \(const row of rows\)[\s\S]*for \(const prefix of keys\)/,
  )
  assert.doesNotMatch(source, /Object\.entries\(extra \|\| \{\}\)\.forEach/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/auth\/login'/)
  assert.doesNotMatch(source, /apiFetch\('GET', '\/api\/categories'/)
  assert.doesNotMatch(source, /apiFetch\('GET', '\/api\/units'/)
  assert.doesNotMatch(source, /apiFetch\('GET', '\/api\/branches'/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/branches'/)
  assert.doesNotMatch(source, /apiFetch\('GET', '\/api\/branches\/summary'/)
  assert.doesNotMatch(source, /apiFetch\('GET', appendQuery\('\/api\/products\/search'/)
  assert.doesNotMatch(source, /apiFetch\('GET', appendQuery\('\/api\/products\/filters'/)
  assert.doesNotMatch(source, /apiFetch\('GET', '\/api\/products\/lookups\/usage'/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/products\/lookups\/replace'/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/products'/)
  assert.doesNotMatch(source, /apiFetch\('PUT', `\/api\/products\/\$\{id\}`/)
  assert.doesNotMatch(source, /apiFetch\('DELETE', `\/api\/products\/\$\{id\}`/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/products\/variant'/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/products\/bulk-import'/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/import-jobs'/)
  assert.doesNotMatch(source, /apiFetch\('GET', appendQuery\('\/api\/import-jobs'/)
  assert.doesNotMatch(source, /apiFetch\('POST', `\/api\/import-jobs\/\$\{encodeURIComponent\(id\)\}/)
  assert.doesNotMatch(source, /lastImportJobsByQuery/)
  assert.doesNotMatch(source, /document\.createElement\('a'\)/)
  assert.doesNotMatch(source, /apiFetch\('GET', appendQuery\('\/api\/files'/)
  assert.doesNotMatch(source, /\/api\/files\/upload/)
  assert.doesNotMatch(source, /\/api\/products\/upload-image/)
  assert.doesNotMatch(source, /\/api\/users\/avatar-upload/)
  assert.doesNotMatch(source, /apiFetch\('GET', appendQuery\('\/api\/customers'/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/customers'/)
  assert.doesNotMatch(source, /apiFetch\('GET', appendQuery\('\/api\/suppliers'/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/suppliers'/)
  assert.doesNotMatch(source, /apiFetch\('GET', appendQuery\('\/api\/delivery-contacts'/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/delivery-contacts'/)
  assert.doesNotMatch(source, /apiFetch\('GET', appendActorQuery\('\/api\/users'/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/users'/)
  assert.doesNotMatch(source, /apiFetch\('GET', appendActorQuery\('\/api\/roles'/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/roles'/)
  assert.doesNotMatch(source, /provider-disconnect/)
  assert.doesNotMatch(source, /change-password/)
  assert.doesNotMatch(source, /apiFetch\('GET', '\/api\/auth\/bootstrap'\)/)
  assert.doesNotMatch(source, /sessionStorage\.getItem\(STORAGE_KEYS\.USER\)/)
  assert.doesNotMatch(source, /apiFetch\('GET', '\/api\/custom-tables'\)/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/custom-tables'/)
  assert.doesNotMatch(source, /custom-tables\/\$\{tableName\}/)
  assert.doesNotMatch(source, /apiFetch\('GET', appendQuery\('\/api\/system\/audit-logs'/)
  assert.doesNotMatch(source, /apiFetch\('DELETE', `\/api\/system\/audit-logs\/retention/)
  assert.doesNotMatch(source, /mirrorTable\('audit_logs'\)/)
  assert.doesNotMatch(source, /apiFetch\('GET', '\/api\/dashboard'\)/)
  assert.doesNotMatch(source, /apiFetch\('GET', appendQuery\('\/api\/analytics'/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/sales', payload/)
  assert.doesNotMatch(source, /apiFetch\('GET', appendQuery\('\/api\/sales',/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/auth\/otp\/setup'/)
  assert.doesNotMatch(source, /apiFetch\('GET', appendActorQuery\('\/api\/ai\/providers'\)/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/ai\/providers'/)
  assert.doesNotMatch(source, /fetchJsonWithTimeout\(`\$\{base\}\/api\/portal\/catalog\/products`/)
  assert.doesNotMatch(source, /getApiVersionMismatchCooldown\('\/api\/portal\/catalog\/products\/search'\)/)
  assert.doesNotMatch(source, /apiFetch\('GET', '\/api\/portal\/submissions\/review'/)
  assert.doesNotMatch(source, /apiFetch\('GET', appendQuery\('\/api\/action-history', query\)/)
  assert.doesNotMatch(source, /apiFetch\('POST', `\/api\/action-history\/\$\{id\}\/undo`/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/inventory\/adjust'/)
  assert.doesNotMatch(source, /apiFetch\('GET', appendQuery\('\/api\/inventory\/products\/search'/)
  assert.doesNotMatch(source, /apiFetch\('GET', appendQuery\('\/api\/inventory\/rfid\/status'/)
  assert.doesNotMatch(source, /apiFetch\('POST', '\/api\/inventory\/rfid\/tags'/)
  assert.doesNotMatch(source, /apiFetch\('GET', '\/api\/organizations\/bootstrap'/)
  assert.doesNotMatch(source, /\.map\(\(row\) => String\(row\?\.key \|\| ''\)\)\s*\.filter/)
  assert.doesNotMatch(source, /const QUERY_CACHE_PREFIX/)
  assert.doesNotMatch(source, /LIVE_SERVER_SENSITIVE_MIRROR_TABLES/)
  assert.doesNotMatch(source, /function registerOutboxBackgroundSync/)
  assert.doesNotMatch(source, /function hasStoredUserSession/)
  assert.doesNotMatch(source, /document\.createElement\('input'\)/)
  assert.doesNotMatch(source, /decodeTextBuffer/)
  assert.doesNotMatch(source, /function wait\(ms\)/)
  assert.doesNotMatch(source, /const startedAt = Date\.now\(\)/)
  assert.doesNotMatch(source, /driveSyncStatusRequestPromise/)
  assert.doesNotMatch(source, /markDriveSyncStatusCooldown/)
  assert.doesNotMatch(source, /clearDriveSyncStatusCooldown/)
  assert.match(source, /export const getGoogleDriveSyncStatus = async \(\) => \{[\s\S]*loadDriveSyncTransport\(\)[\s\S]*getGoogleDriveSyncStatusRequest\(\)/)
  assert.match(source, /export const queueGoogleDriveSyncNow = async \(\) => \{[\s\S]*loadDriveSyncTransport\(\)[\s\S]*queueGoogleDriveSyncNowRequest\(\)/)
  assert.doesNotMatch(source, /import \{[\s\S]*getGoogleDriveSyncStatus as getGoogleDriveSyncStatusRequest/)
  assert.doesNotMatch(source, /apiFetch\('GET', '\/api\/system\/config'/)
  assert.doesNotMatch(source, /apiFetch\('GET', '\/api\/system\/debug\/log'/)
  assert.doesNotMatch(source, /notificationSummaryRequestPromise/)
  assert.doesNotMatch(source, /markNotificationSummaryMissing/)
  assert.doesNotMatch(source, /clearNotificationSummaryMissing/)
  assert.match(source, /export async function getNotificationSummary\(\) \{[\s\S]*loadNotificationSummaryTransport\(\)[\s\S]*getNotificationSummaryRequest\(\)/)
  assert.doesNotMatch(syncRuntimeSource, /registerOutboxBackgroundSync|emitSyncQueueChanged/)
  assert.match(syncRuntimeSource, /export function dispatchSyncUpdates/)
  assert.match(browserDialogsSource, /export function openCSVDialog/)
  // openCSVDialog now delegates file-reading to parseImportFile (which
  // itself supports both CSV/TSV text and real Excel workbooks) rather
  // than calling decodeTextBuffer directly -- see spreadsheetImport.ts.
  // This is what lets the same native file dialog accept .xlsx/.xls/.xlsm
  // uploads, not just .csv/.tsv.
  assert.match(browserDialogsSource, /import \{ parseImportFile \} from '\.\.\/utils\/spreadsheetImport\.ts'/)
  assert.match(browserDialogsSource, /resolve\(await parseImportFile\(file\)\)/)
  assert.match(systemJobsSource, /export async function pollSystemJob/)
  assert.match(systemJobsSource, /await wait\(pollMs\)/)
  assert.match(systemJobsSource, /export async function queueBackupFolderExport/)
  assert.match(source, /export async function getSystemJob\(id\) \{[\s\S]*loadSystemJobsTransport\(\)[\s\S]*getSystemJobRequest\(id\)/)
  assert.match(source, /export async function queueBackupFolderExport\(destinationDir = ''\) \{[\s\S]*loadSystemJobsTransport\(\)[\s\S]*queueBackupFolderExportRequest\(destinationDir\)/)
  assert.match(source, /export const searchProducts = async \(params = \{\}\) => \{[\s\S]*loadProductReadTransport\(\)[\s\S]*searchProductsRequest\(params\)/, 'legacy product search should lazy-load product read transport')
  assert.match(source, /export const replaceProductLookupValues = async \(payload = \{\}\) => \{[\s\S]*loadProductReadTransport\(\)[\s\S]*replaceProductLookupValuesRequest\(payload\)/, 'legacy lookup normalization writes should lazy-load product read transport')
  assert.doesNotMatch(source, /from '\.\.\/platform\/runtime\/clientRuntime\.ts'/, 'legacy registry should not statically import runtime reset helpers')
  assert.doesNotMatch(source, /from '\.\.\/utils\/appRefresh\.ts'/, 'legacy registry should not statically import app refresh helpers')
  assert.doesNotMatch(source, /from '\.\.\/utils\/settingsRefresh\.ts'/, 'legacy registry should not statically import settings refresh constants')
  assert.doesNotMatch(source, /from '\.\/http\.ts'/, 'legacy registry should not statically import the heavy HTTP core')
  assert.match(source, /import \{ getSyncServerUrl \} from '\.\/httpState\.ts'/, 'legacy registry should keep synchronous server URL access through the tiny HTTP state module')
  assert.match(source, /function loadHttpCoreModule\(\) \{[\s\S]*import\('\.\/http\.ts'\)/, 'legacy runtime cache clears should lazy-load the HTTP core only when needed')
  assert.doesNotMatch(source, /export async function resetData[\s\S]*?invalidateClientRuntimeState[\s\S]*?cacheClearAll\(\)[\s\S]*?return result/, 'legacy resetData should clear runtime cache once through invalidateClientRuntimeState')
  assert.doesNotMatch(source, /export async function factoryReset[\s\S]*?invalidateClientRuntimeState[\s\S]*?cacheClearAll\(\)[\s\S]*?return result/, 'legacy factoryReset should clear runtime cache once through invalidateClientRuntimeState')
  // Regression guard for "Products Only Reset also emptied Inventory
  // Movements and other pages": resetData() must scope the local IndexedDB
  // mirror clear to only the tables the server actually touched for that
  // mode, instead of always wiping the entire mirror via
  // invalidateClientRuntimeState's no-args (full-wipe) call.
  assert.match(source, /function resetDataMirrorTables\(mode, options = \{\}\) \{/, 'resetData should compute a mode-scoped list of local mirror tables to clear')
  assert.match(source, /if \(mode === 'products'\) \{[\s\S]*const tables = \['products', 'branch_stock'\]/, 'products-mode mirror clear should be scoped to products/branch_stock, not the whole mirror')
  {
    const mirrorFnMatch = /function resetDataMirrorTables\(mode, options = \{\}\) \{[\s\S]*?\n\}/.exec(source)
    const mirrorFnBody = mirrorFnMatch ? mirrorFnMatch[0] : ''
    assert.ok(mirrorFnBody, 'resetDataMirrorTables function body should be present to check')
    for (const forbidden of ['customers', 'suppliers', 'delivery_contacts', 'audit_logs']) {
      assert.ok(!mirrorFnBody.includes(`'${forbidden}'`), `products/sales-mode mirror clear should never include the '${forbidden}' table`)
    }
  }
  assert.match(source, /export async function resetData\(mode = 'sales', options = \{\}\) \{[\s\S]*resetDataMirrorTables\(mode, options\)/, 'resetData should pass the scoped mirror table list into invalidateClientRuntimeState')
  assert.match(source, /async function invalidateClientRuntimeState\(reason = 'server-mutation', mirrorTables\?: string\[\]\)/, 'invalidateClientRuntimeState should accept an optional scoped mirror table list')
  assert.match(source, /function loadClientRuntimeModule\(\) \{[\s\S]*import\('\.\.\/platform\/runtime\/clientRuntime\.ts'\)/, 'legacy runtime invalidation should lazy-load runtime reset helpers')
  assert.match(source, /function loadAppRefreshModule\(\) \{[\s\S]*import\('\.\.\/utils\/appRefresh\.ts'\)/, 'legacy lookup mutations should lazy-load app refresh helpers')
  assert.match(source, /export const createCategory = async payload => \{[\s\S]*loadLookupTransport\(\)[\s\S]*createCategoryRequest\(payload\)[\s\S]*dispatchRefreshAppData\(CATEGORY_REFRESH_CHANNELS/, 'legacy category writes should lazy-load lookup transport and preserve refresh behavior')
  assert.match(source, /export const deleteUnit = async \(id, payload\) => \{[\s\S]*loadLookupTransport\(\)[\s\S]*deleteUnitRequest\(id, payload\)[\s\S]*dispatchRefreshAppData\(UNIT_REFRESH_CHANNELS/, 'legacy unit deletes should lazy-load lookup transport and preserve refresh behavior')
  assert.match(systemRuntimeSource, /export function getSystemConfig/)
  assert.match(systemRuntimeSource, /export function getSystemDebugLog/)
  assert.match(systemRuntimeSource, /export function getIntegrationDoctor/)
  assert.match(systemRuntimeSource, /export async function resetData/)
  assert.match(systemRuntimeSource, /export async function testSyncServer/)
  assert.match(systemRuntimeSource, /export function browseDir/)
  assert.doesNotMatch(systemRuntimeSource, /resetClientRuntimeState/)
  assert.doesNotMatch(systemRuntimeSource, /function invalidateClientRuntimeState/)
  assert.match(driveSyncSource, /let driveSyncStatusRequestPromise/)
  assert.match(driveSyncSource, /markDriveSyncStatusCooldown/)
  assert.match(driveSyncSource, /export function queueGoogleDriveSyncNow/)
  assert.match(notificationSummarySource, /let notificationSummaryRequestPromise/)
  assert.match(notificationSummarySource, /markNotificationSummaryMissing/)
  assert.match(notificationSummarySource, /export async function getNotificationSummary/)
})

await runTest('empty local mirrors are not treated as usable server read fallback data', () => {
  const source = fs.readFileSync(new URL('../src/api/http.ts', import.meta.url), 'utf8')
  assert.match(source, /if\s*\(\s*Array\.isArray\(value\)\s*\)\s*return\s+value\.length\s*>\s*0/)
})

await runTest('required paged search APIs are classified as runtime contract routes', () => {
  assert.equal(isRequiredRuntimeApiPath('/api/products/search?page=1&pageSize=20'), true)
  assert.equal(isRequiredRuntimeApiPath('/api/products/filters'), true)
  assert.equal(isRequiredRuntimeApiPath('/api/inventory/products/search?page=1'), true)
  assert.equal(isRequiredRuntimeApiPath('/api/portal/catalog/products/search?page=1'), true)
  assert.equal(isRequiredRuntimeApiPath('/api/products'), false)
})

await runTest('api version mismatch errors are explicit and detectable', () => {
  const error = createApiVersionMismatchError('/api/products/search?page=1', 404)
  assert.equal(error.code, 'api_version_mismatch')
  assert.equal(error.reason, 'missing_required_api')
  assert.equal(error.status, 404)
  assert.equal(isApiVersionMismatchError(error), true)
})

await runTest('runtime version guard compares served frontend metadata, not backend source revision', () => {
  const frontend = { revision: 'browser-rev', hash: 'browser-hash' }
  assert.equal(shouldCompareRuntimeVersions({
    revision: 'backend-newer-rev',
    frontend: { revision: 'browser-rev', hash: 'browser-hash' },
  }, frontend), false)
  assert.equal(shouldCompareRuntimeVersions({
    revision: 'backend-newer-rev',
    frontend: { revision: 'server-frontend-rev', hash: 'server-frontend-hash' },
  }, frontend), true)
  assert.equal(shouldCompareRuntimeVersions({
    revision: 'backend-newer-rev',
  }, frontend), false)
})

await runTest('runtime version guard still compares hashes when packaged runtimes report dev revisions', () => {
  const frontend = { revision: 'dev', hash: 'browser-hash' }
  assert.equal(shouldCompareRuntimeVersions({
    revision: 'backend-rev',
    frontend: { revision: 'dev', hash: 'browser-hash' },
  }, frontend), false)
  assert.equal(shouldCompareRuntimeVersions({
    revision: 'backend-rev',
    frontend: { revision: 'dev', hash: 'server-old-hash' },
  }, frontend), true)
})

await runTest('health payload exposes data, storage, queue, cache, and analytics drivers', () => {
  const payload = {
    status: 'ok',
    drivers: {
      database: 'postgres',
      objectStorage: 'minio',
      queue: 'bullmq',
      cache: 'redis',
      analytics: 'duckdb',
      parquetStore: 'minio',
    },
    analytics: {
      engine: 'duckdb',
      parquetStore: 'minio',
      roles: ['import_staging', 'analytics_snapshots'],
    },
  }
  assert.equal(payload.drivers.analytics, 'duckdb')
  assert.equal(payload.drivers.parquetStore, 'minio')
  assert.equal(payload.analytics.roles.includes('import_staging'), true)
})

await runTest('route() searchGroup aborts the previous in-flight search when a newer one starts', async () => {
  resetApiState()
  setSyncServerUrl('https://sync.example.test')
  const originalFetch = globalThis.fetch
  const calls: Array<{ url: string; signal?: AbortSignal | null }> = []
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    const signal = init?.signal ?? null
    calls.push({ url: String(url), signal })
    return new Promise<Response>((resolve, reject) => {
      if (signal?.aborted) {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        return
      }
      signal?.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      })
      // Real fetches for distinct queries resolve at different, unordered
      // times -- resolving the SECOND call's response first is deliberate,
      // so this test can't pass by accident just because promises happened
      // to settle in call order.
      setTimeout(() => resolve(new Response(JSON.stringify({ items: [], url }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })), calls.length === 1 ? 20 : 0)
    })
  }) as typeof fetch

  try {
    const firstPromise = route(
      'products:search:ab',
      (signal?: AbortSignal) => apiFetch('GET', '/api/products/search?q=ab', undefined, 5000, { signal }),
      () => ({ items: [] }),
      { raceLocalFallback: false, searchGroup: 'products:search' },
    )
    // Attach a handler immediately so Node doesn't flag this as an
    // unhandled rejection in the tick where it actually rejects (below,
    // once the second call aborts it) -- the real assertion on this same
    // promise still happens later via assert.rejects.
    firstPromise.catch(() => {})
    // Give the first request's real fetch() call a chance to actually start
    // (and register its abort listener) before the second one supersedes it.
    await new Promise((r) => setTimeout(r, 0))
    const secondPromise = route(
      'products:search:abc',
      (signal?: AbortSignal) => apiFetch('GET', '/api/products/search?q=abc', undefined, 5000, { signal }),
      () => ({ items: [] }),
      { raceLocalFallback: false, searchGroup: 'products:search' },
    )

    const second = await secondPromise
    assert.deepEqual(second, { items: [], url: 'https://sync.example.test/api/products/search?q=abc' })

    // The first request must have actually been cancelled (its fetch signal
    // aborted) rather than merely having its result ignored client-side --
    // that's the whole point of the searchGroup: stop wasting a real network/
    // server request once a newer keystroke has already superseded it.
    assert.equal(calls.length, 2)
    assert.equal(calls[0].signal?.aborted, true)
    // route()'s local-fallback branch treats a superseded (aborted) search
    // as "nothing usable to fall back to" and rethrows -- so the first
    // promise rejects rather than silently resolving to the local fallback,
    // which would be a stale/misleading answer for a query the user already
    // moved past.
    await assert.rejects(firstPromise, (error: unknown) => (error as { name?: string })?.name === 'AbortError')
  } finally {
    globalThis.fetch = originalFetch
    resetApiState()
  }
})

await runTest('the stock window search does not abort the Products page load, a newer letter in the same box does', async () => {
  resetApiState()
  setSyncServerUrl('https://sync.example.test')
  const originalFetch = globalThis.fetch
  const calls: { url: string; signal?: AbortSignal }[] = []
  globalThis.fetch = ((url: string, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const signal = init?.signal ?? undefined
    calls.push({ url: String(url), signal })
    signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    setTimeout(() => resolve(new Response(JSON.stringify({ items: [], url: String(url) }), { status: 200, headers: { 'Content-Type': 'application/json' } })), 40)
  })) as typeof fetch
  try {
    const { searchProducts } = await import('../src/api/productReadTransport.ts')
    const page = searchProducts({ page: 1, pageSize: 20 }) as Promise<{ url: string }>
    page.catch(() => {})
    await new Promise((r) => setTimeout(r, 0))
    const firstLetter = searchProducts({ q: 'zq', surface: 'inventory' })
    firstLetter.catch(() => {})
    await new Promise((r) => setTimeout(r, 0))
    const secondLetter = searchProducts({ q: 'zqx', surface: 'inventory' }) as Promise<{ url: string }>
    assert.match((await page).url, /pageSize=20/, 'the page list arrives')
    assert.match((await secondLetter).url, /zqx/)
    await assert.rejects(firstLetter, (error: unknown) => (error as { name?: string })?.name === 'AbortError')
    assert.deepEqual(calls.map((call) => Boolean(call.signal?.aborted)), [false, true, false])
  } finally {
    globalThis.fetch = originalFetch
    resetApiState()
  }
})

await runTest('apiFetch propagates a caller-supplied AbortSignal as a real AbortError', async () => {
  resetApiState()
  setSyncServerUrl('https://sync.example.test')
  const originalFetch = globalThis.fetch
  globalThis.fetch = ((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    })
  })) as typeof fetch

  try {
    const ctrl = new AbortController()
    const pending = apiFetch('GET', '/api/products/search?q=x', undefined, 5000, { signal: ctrl.signal })
    ctrl.abort()
    await assert.rejects(pending, (error: unknown) => (error as { name?: string })?.name === 'AbortError')
  } finally {
    globalThis.fetch = originalFetch
    resetApiState()
  }
})

await runTest('large search methods do not use empty local fallbacks for required APIs', () => {
  const source = fs.readFileSync(new URL('../src/api/methods.ts', import.meta.url), 'utf8')
  const productReadTransportSource = fs.readFileSync(new URL('../src/api/productReadTransport.ts', import.meta.url), 'utf8')
  const inventoryTransportSource = fs.readFileSync(new URL('../src/api/inventoryTransport.ts', import.meta.url), 'utf8')
  assert.match(productReadTransportSource, /function routeCachedProductQuery\(cacheKey: string, path: string, searchGroup\?: string\)[\s\S]*route\([\s\S]*\{ raceLocalFallback: false, searchGroup \}/)
  assert.match(productReadTransportSource, /return routeCachedProductQuery\(cacheKey, appendQuery\('\/api\/products\/search', query\), searchGroup\)/)
  assert.match(inventoryTransportSource, /function routeCachedInventoryQuery\(cacheKey: string, path: string, searchGroup\?: string\)[\s\S]*route\([\s\S]*\{ raceLocalFallback: false, searchGroup \}/)
  assert.match(inventoryTransportSource, /return routeCachedInventoryQuery\(cacheKey, appendQuery\('\/api\/inventory\/products\/search', query\), 'inventory:search'\)/)
  assert.doesNotMatch(source, /products:search:\$\{q\}`,[\s\S]{0,240}\(\)\s*=>\s*\(\{\s*items:\s*\[\]/)
  assert.doesNotMatch(productReadTransportSource, /products:search:\$\{query\}`,[\s\S]{0,240}\(\)\s*=>\s*\(\{\s*items:\s*\[\]/)
  assert.doesNotMatch(source, /inventory:products:search:\$\{q\}`,[\s\S]{0,260}\(\)\s*=>\s*\(\{\s*items:\s*\[\]/)
})

await runTest('Y18: derived dashboard/analytics caches die with their entity group', () => {
  const httpSource = fs.readFileSync(new URL('../src/api/http.ts', import.meta.url), 'utf8')
  // Behavioral: invalidating any of the four entity groups clears the
  // aggregation reads derived from them; unrelated groups leave them alone.
  for (const entity of ['sales', 'returns', 'products', 'inventory']) {
    cacheSet('dashboard:get', { marker: entity })
    cacheSet('analytics:get:x', { marker: entity })
    cacheSet(`${entity}:get:`, [1])
    cacheInvalidateWithDerived(entity)
    assert.equal(cacheGet('dashboard:get'), null, `dashboard cache must die with ${entity}`)
    assert.equal(cacheGet('analytics:get:x'), null, `analytics cache must die with ${entity}`)
    assert.equal(cacheGet(`${entity}:get:`), null)
  }
  cacheSet('dashboard:get', { keep: true })
  cacheInvalidateWithDerived('settings')
  assert.deepEqual(cacheGet('dashboard:get'), { keep: true }, 'unrelated groups must not clear dashboard')
  cacheInvalidate('dashboard')
  // Wiring: both invalidation paths (sync:update listener + write success)
  // and the conflict path go through the derived-aware helper.
  assert.match(httpSource, /cacheInvalidateWithDerived\(channel\)/)
  assert.match(httpSource, /cacheInvalidateWithDerived\(channel\.split\(':'\)\[0\]\)/)
  assert.match(httpSource, /cacheInvalidateWithDerived\(refreshChannel\)/)
})

await runTest('G4: a sales change also clears the Expenses read, and an open Expenses page reloads on it', () => {
  // The Expenses list carries each sale's courier rows (driver name, cost) through the sale itself, so a driver or
  // courier-cost edit made while it is cached would keep showing the old driver for the cache's 20 s.
  cacheSet('fees:get:all', { marker: 'old driver' })
  cacheSet('fees:get-one:7', { marker: 'old driver' })
  cacheSet('settings:get', { keep: true })
  cacheInvalidateWithDerived('sales')
  assert.equal(cacheGet('fees:get:all'), null, 'the Expenses list cache dies with a sales change')
  assert.equal(cacheGet('fees:get-one:7'), null)
  assert.deepEqual(cacheGet('settings:get'), { keep: true }, 'unrelated groups survive')
  cacheInvalidate('settings')
  // CONTROL: a fees-only change does not clear sales reads.
  cacheSet('sales:get:', [1])
  cacheInvalidateWithDerived('fees')
  assert.deepEqual(cacheGet('sales:get:'), [1])
  cacheInvalidate('sales')
  const feesPage = fs.readFileSync(new URL('../src/components/fees/FeesPage.tsx', import.meta.url), 'utf8')
  // B5 follow-up 1: every POS sale pushes 'sales' and an open Expenses page would re-read ~1.5K rows per sale. It reloads on
  // 'fees' only; the Worker's courier-row writers broadcast 'fees' (pinned by test-sale-courier-rows-broadcast-fees-pure.cjs).
  assert.ok(feesPage.includes("if (syncChannel.channel === 'fees') void load(true)"), 'FeesPage reloads on a fees push')
  assert.ok(!/syncChannel.channel === 'sales'/.test(feesPage), 'FeesPage must not reload on a sales push')
  const reportModal = fs.readFileSync(new URL('../src/components/contacts/DeliveryContactReportModal.tsx', import.meta.url), 'utf8')
  assert.ok(reportModal.includes("syncChannel?.channel === 'sales' || syncChannel?.channel === 'deliveryContacts') void load()"), 'an open Deliveries report reloads on a sale or driver change (G8)')
})

function deferredRead<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const flushReadCallbacks = () => new Promise<void>(resolve => setImmediate(resolve))

for (const oldFirst of [true, false]) {
  await runTest(`invalidated read starts fresh and preserves newer dedupe (oldFirst=${oldFirst})`, async () => {
    resetApiState()
    cacheClearAll()
    setSyncServerUrl('https://sync.example.test')
    const old = deferredRead<number>()
    const fresh = deferredRead<number>()
    let freshCalls = 0
    let duplicateCalls = 0
    const first = route('products:race', () => old.promise)
    cacheInvalidate('products')
    const next = route('products:race', () => { freshCalls++; return fresh.promise })
    try {
      if (oldFirst) {
        old.resolve(1)
        await first
        assert.equal(cacheGet('products:race'), null, 'invalidated result must not refill cache')
        const duplicate = route('products:race', () => { duplicateCalls++; return 3 })
        fresh.resolve(2)
        assert.equal(await duplicate, 2, 'older completion must not delete newer dedupe entry')
      } else {
        fresh.resolve(2)
        // Settle old even on the broken implementation, which reuses it.
        await flushReadCallbacks()
        old.resolve(1)
      }
      assert.equal(await first, 1, 'already-started caller keeps its result')
      assert.equal(await next, 2)
      assert.equal(freshCalls, 1)
      assert.equal(duplicateCalls, 0)
      assert.equal(cacheGet('products:race'), 2)
    } finally {
      old.resolve(1); fresh.resolve(2)
      await Promise.allSettled([first, next])
      cacheClearAll(); resetApiState()
    }
  })
}

for (const invalidate of [cacheClearAll, () => cacheInvalidateWithDerived('sales')]) {
  await runTest(`outstanding dashboard read respects ${invalidate === cacheClearAll ? 'clear-all' : 'derived sales invalidation'}`, async () => {
    resetApiState(); cacheClearAll(); setSyncServerUrl('https://sync.example.test')
    const old = deferredRead<number>()
    const pending = route('dashboard:race', () => old.promise)
    invalidate()
    old.resolve(1)
    await pending
    assert.equal(cacheGet('dashboard:race'), null)
    assert.equal(await route('dashboard:race', () => 2), 2)
    cacheClearAll(); resetApiState()
  })
}

await runTest('unrelated channel invalidation preserves pending read dedupe', async () => {
  resetApiState(); cacheClearAll(); setSyncServerUrl('https://sync.example.test')
  const old = deferredRead<number>()
  const first = route('settings:race', () => old.promise)
  cacheInvalidateWithDerived('sales')
  let duplicateCalls = 0
  const next = route('settings:race', () => { duplicateCalls++; return 2 })
  old.resolve(1)
  assert.deepEqual(await Promise.all([first, next]), [1, 1])
  assert.equal(duplicateCalls, 0)
  assert.equal(cacheGet('settings:race'), 1)
  cacheClearAll(); resetApiState()
})

await runTest('invalidated SWR completion cannot replace a newer foreground value or emit refresh', async () => {
  resetApiState(); cacheClearAll(); setSyncServerUrl('https://sync.example.test')
  const originalNow = Date.now
  const originalWindow = globalThis.window
  const events: string[] = []
  globalThis.window = { localStorage: createReadableStorage(), sessionStorage: createReadableStorage(), dispatchEvent: (event: Event) => { events.push(event.type); return true } } as unknown as Window & typeof globalThis
  const old = deferredRead<number>()
  try {
    cacheSet('products:swr-race', 0)
    const now = originalNow()
    Date.now = () => now + 21_000
    assert.equal(await route('products:swr-race', () => old.promise), 0)
    cacheInvalidate('products')
    assert.equal(await route('products:swr-race', () => 2), 2)
    old.resolve(1)
    await flushReadCallbacks()
    assert.equal(cacheGet('products:swr-race'), 2)
    assert.deepEqual(events, [])
  } finally {
    old.resolve(1); await flushReadCallbacks()
    Date.now = originalNow; globalThis.window = originalWindow
    cacheClearAll(); resetApiState()
  }
})

for (const localOnly of [true, false]) {
  await runTest(`invalidated pending local ${localOnly ? 'only' : 'error fallback'} cannot refill cache`, async () => {
    resetApiState(); cacheClearAll()
    if (!localOnly) setSyncServerUrl('https://sync.example.test')
    const local = deferredRead<number>()
    const started = deferredRead<void>()
    const pending = route('products:local-race', () => { throw new Error('read refused') }, () => {
      started.resolve(); return local.promise
    }, { raceLocalFallback: false })
    await started.promise
    cacheInvalidate('products')
    local.resolve(1)
    assert.equal(await pending, 1)
    assert.equal(cacheGet('products:local-race'), null)
    cacheClearAll(); resetApiState()
  })
}

await runTest('local race winner cannot let late invalidated server overwrite fresh cache or emit refresh', async () => {
  resetApiState(); cacheClearAll(); setSyncServerUrl('https://sync.example.test')
  const originalWindow = globalThis.window
  const events: string[] = []
  globalThis.window = {
    localStorage: createReadableStorage(),
    sessionStorage: createReadableStorage(),
    setTimeout: (fn: () => void) => setTimeout(fn, 0),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    dispatchEvent: (event: Event) => { events.push(event.type); return true },
  } as unknown as Window & typeof globalThis
  const server = deferredRead<number>()
  try {
    assert.equal(await route('products:local-winner', () => server.promise, () => 1), 1)
    cacheInvalidate('products')
    const fresh = route('products:local-winner', () => 3)
    await flushReadCallbacks()
    server.resolve(2)
    assert.equal(await fresh, 3)
    await flushReadCallbacks()
    assert.equal(cacheGet('products:local-winner'), 3)
    assert.deepEqual(events, [])
  } finally {
    server.resolve(2); await flushReadCallbacks()
    globalThis.window = originalWindow; cacheClearAll(); resetApiState()
  }
})

await runTest('older rejection cannot remove newer pending dedupe', async () => {
  resetApiState(); cacheClearAll(); setSyncServerUrl('https://sync.example.test')
  const old = deferredRead<number>()
  const fresh = deferredRead<number>()
  const first = route('products:rejection-race', () => old.promise)
  const rejected = assert.rejects(first, /read refused/)
  cacheInvalidate('products')
  const next = route('products:rejection-race', () => fresh.promise)
  old.reject(new Error('read refused'))
  await rejected
  let duplicateCalls = 0
  const duplicate = route('products:rejection-race', () => { duplicateCalls++; return 3 })
  fresh.resolve(2)
  assert.deepEqual(await Promise.all([next, duplicate]), [2, 2])
  assert.equal(duplicateCalls, 0)
  cacheClearAll(); resetApiState()
})

await runTest('pending local loser remains invalidatable after the server wins', async () => {
  resetApiState(); cacheClearAll(); setSyncServerUrl('https://sync.example.test')
  const originalWindow = globalThis.window
  globalThis.window = {
    localStorage: createReadableStorage(),
    sessionStorage: createReadableStorage(),
    setTimeout: (fn: () => void) => setTimeout(fn, 0),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  } as unknown as Window & typeof globalThis
  const server = deferredRead<number>()
  const local = deferredRead<number>()
  const started = deferredRead<void>()
  const pending = route('products:local-loser', () => server.promise, () => {
    started.resolve(); return local.promise
  })
  try {
    await started.promise
    server.resolve(2)
    assert.equal(await pending, 2)
    cacheClearAll()
    local.resolve(1)
    await flushReadCallbacks()
    assert.equal(cacheGet('products:local-loser'), null)
  } finally {
    server.resolve(2); local.resolve(1); await pending; await flushReadCallbacks()
    globalThis.window = originalWindow; cacheClearAll(); resetApiState()
  }
})

await runTest('non-invalidated SWR still caches and emits its refresh', async () => {
  resetApiState(); cacheClearAll(); setSyncServerUrl('https://sync.example.test')
  const originalNow = Date.now
  const originalWindow = globalThis.window
  const events: string[] = []
  globalThis.window = { localStorage: createReadableStorage(), sessionStorage: createReadableStorage(), dispatchEvent: (event: Event) => { events.push(event.type); return true } } as unknown as Window & typeof globalThis
  const refresh = deferredRead<number>()
  try {
    cacheSet('products:swr-control', 0)
    const now = originalNow()
    Date.now = () => now + 21_000
    assert.equal(await route('products:swr-control', () => refresh.promise), 0)
    refresh.resolve(1)
    await flushReadCallbacks()
    assert.equal(cacheGet('products:swr-control'), 1)
    assert.deepEqual(events, ['cache:updated', 'sync:update'])
  } finally {
    refresh.resolve(1); await flushReadCallbacks()
    Date.now = originalNow; globalThis.window = originalWindow
    cacheClearAll(); resetApiState()
  }
})

async function withImmediateFallbackTimers(work: () => Promise<void>) {
  resetApiState(); cacheClearAll(); setSyncServerUrl('https://sync.example.test')
  const originalWindow = globalThis.window
  globalThis.window = {
    localStorage: createReadableStorage(),
    sessionStorage: createReadableStorage(),
    setTimeout: (fn: () => void) => setTimeout(fn, 0),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    dispatchEvent: () => true,
  } as unknown as Window & typeof globalThis
  try {
    await work()
  } finally {
    await flushReadCallbacks()
    globalThis.window = originalWindow; cacheClearAll(); resetApiState()
  }
}

for (const deduped of [false, true]) {
  for (const serverFirst of [true, false]) {
    await runTest(`F54 server retains precedence (serverFirst=${serverFirst}, deduped=${deduped})`, () => withImmediateFallbackTimers(async () => {
      const server = deferredRead<number>()
      const locals = [deferredRead<number>(), deferredRead<number>()]
      const started = [deferredRead<void>(), deferredRead<void>()]
      const reads: Array<Promise<number | null>> = []
      let serverCalls = 0
      for (let index = 0; index < (deduped ? 2 : 1); index++) {
        reads.push(route('products:f54-orders', () => { serverCalls++; return server.promise }, () => {
          started[index].resolve(); return locals[index].promise
        }))
      }
      try {
        await Promise.all(started.slice(0, reads.length).map(item => item.promise))
        if (serverFirst) {
          server.resolve(2)
          assert.deepEqual(await Promise.all(reads), reads.map(() => 2))
          assert.equal(cacheGet('products:f54-orders'), 2)
          locals.forEach(local => local.resolve(1))
        } else {
          // A deduped caller's local data may still be pending when the first
          // caller returns local and the shared server later upgrades it.
          locals[0].resolve(1)
          assert.equal(await reads[0], 1)
          assert.equal(cacheGet('products:f54-orders'), 1)
          server.resolve(2)
          if (deduped) assert.equal(await reads[1], 2)
          await flushReadCallbacks()
          locals[1].resolve(1)
        }
        await flushReadCallbacks()
        assert.equal(serverCalls, 1)
        assert.equal(cacheGet('products:f54-orders'), 2, 'late local results must not replace authoritative server data')
      } finally {
        server.resolve(2); locals.forEach(local => local.resolve(1))
        await Promise.allSettled(reads); await flushReadCallbacks()
      }
    }))
  }
}

for (const failure of ['server-error', 'local-error', 'invalid-session', 'abort'] as const) {
  await runTest(`F54 fallback rejection handling: ${failure}`, () => withImmediateFallbackTimers(async () => {
    const server = deferredRead<number>()
    const local = deferredRead<number>()
    const started = deferredRead<void>()
    const pending = route('products:f54-rejection', () => server.promise, () => {
      started.resolve(); return local.promise
    })
    // Observe rejection immediately; late race losers must also be consumed.
    const settled = pending.then(value => ({ value, error: null }), error => ({ value: null, error }))
    try {
      await started.promise
      if (failure === 'local-error') {
        local.reject(new Error('local read failed'))
        server.resolve(2)
        assert.deepEqual(await settled, { value: 2, error: null })
        assert.equal(cacheGet('products:f54-rejection'), 2)
      } else if (failure === 'server-error') {
        server.reject(new Error('server read refused'))
        local.resolve(1)
        assert.deepEqual(await settled, { value: 1, error: null })
        assert.equal(cacheGet('products:f54-rejection'), 1)
      } else {
        const error = failure === 'invalid-session'
          ? Object.assign(new Error('sign in'), { code: 'invalid_session', status: 401 })
          : Object.assign(new Error('canceled'), { name: 'AbortError' })
        server.reject(error)
        assert.equal((await settled).error, error)
        local.resolve(1)
        await flushReadCallbacks()
        assert.equal(cacheGet('products:f54-rejection'), null, 'rejected auth/canceled race cannot cache its late local result')
      }
    } finally {
      server.resolve(2); local.resolve(1)
      await settled; await flushReadCallbacks()
    }
  }))
}

await runTest('F54 caller abort after server success consumes a late local rejection', () => withImmediateFallbackTimers(async () => {
  const signal = new AbortController()
  const server = deferredRead<number>()
  const local = deferredRead<number>()
  const started = deferredRead<void>()
  const pending = route('products:f54-late-abort', () => server.promise, () => {
    started.resolve(); return local.promise
  }, { signal: signal.signal })
  await started.promise
  server.resolve(2)
  assert.equal(await pending, 2)
  signal.abort()
  local.resolve(1)
  await flushReadCallbacks()
  assert.equal(cacheGet('products:f54-late-abort'), 2)
}))

await runTest('F54 local winner remains usable when its background server later rejects', () => withImmediateFallbackTimers(async () => {
  const server = deferredRead<number>()
  assert.equal(await route('products:f54-late-server-error', () => server.promise, () => 1), 1)
  server.reject(new Error('server read refused'))
  await flushReadCallbacks()
  assert.equal(cacheGet('products:f54-late-server-error'), 1)
}))

for (const deduped of [false, true]) {
  await runTest(`F54 near-simultaneous settlement never exposes local after server cache (deduped=${deduped})`, () => withImmediateFallbackTimers(async () => {
    const server = deferredRead<number>()
    const locals = [deferredRead<number>(), deferredRead<number>()]
    const started = [deferredRead<void>(), deferredRead<void>()]
    const reads: Array<Promise<number | null>> = []
    for (let index = 0; index < (deduped ? 2 : 1); index++) {
      reads.push(route('products:f54-microtasks', () => server.promise, () => {
        started[index].resolve(); return locals[index].promise
      }))
    }
    try {
      await Promise.all(started.slice(0, reads.length).map(item => item.promise))
      locals.forEach(local => local.resolve(1))
      queueMicrotask(() => server.resolve(2))
      let sawServer = false
      const exposedReads: Array<Promise<number | null>> = []
      for (let tick = 0; tick < 30; tick++) {
        await Promise.resolve()
        const cached = cacheGet('products:f54-microtasks')
        if (cached === 2) sawServer = true
        if (sawServer && cached === 1) {
          exposedReads.push(route('products:f54-microtasks', () => 3))
        }
      }
      assert.equal(sawServer, true)
      assert.deepEqual(await Promise.all(exposedReads), [], 'a new caller must never observe local data after the server value was cached')
      assert.equal(cacheGet('products:f54-microtasks'), 2)
    } finally {
      server.resolve(2); locals.forEach(local => local.resolve(1))
      await Promise.allSettled(reads); await flushReadCallbacks()
    }
  }))
}

await runTest('HTTP errors preserve only known outcome and action metadata without retrying', async () => {
  const originalFetch = globalThis.fetch
  try {
    for (const [outcome, action, expectedOutcome, expectedAction] of [
      ['unknown', 'refresh_before_create', 'unknown', 'refresh_before_create'],
      ['not_dispatched', 'retry_same_request', 'not_dispatched', 'retry_same_request'],
      ['unknown', 'refresh_before_edit', 'unknown', 'refresh_before_edit'],
      ['created', 'delete_everything', undefined, undefined],
      [{ unsafe: true }, ['refresh_before_create'], undefined, undefined],
    ]) {
      resetApiState(); setSyncServerUrl('https://sync.example.test')
      let calls = 0
      globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify({ error:'Specific refusal', code:'specific_refusal', outcome, action, privateField:'omitted' }), {status:409}) }) as typeof fetch
      await assert.rejects(apiFetch('POST','/api/review/41/approve',undefined,1000), (error: any) => {
        assert.equal(error.status,409); assert.equal(error.code,'specific_refusal'); assert.equal(error.message,'Specific refusal')
        assert.equal(error.outcome,expectedOutcome); assert.equal(error.action,expectedAction); assert.equal(error.privateField,undefined)
        return true
      })
      assert.equal(calls,1)
    }
  } finally { globalThis.fetch=originalFetch; resetApiState() }
})

if (failed > 0) {
  process.exitCode = 1
}
