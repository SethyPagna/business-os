// Real Hono + transpiled production modules; no SQL engine, network or files written.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { Hono } = require('hono')

// transform(source) plants a fault for a negative control.
function load(relative, dependencies = {}, transform = (text) => text) {
  const filename = path.join(__dirname, '../src', relative)
  const source = transform(fs.readFileSync(filename, 'utf8'))
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: filename,
  })
  const module = { exports: {} }
  const poisoned = new Proxy({}, { get: (_, key) => {
    if (key === '__esModule') return true
    return () => { throw new Error(`Unexpected dependency effect: ${relative}:${String(key)}`) }
  } })
  new Function('require', 'module', 'exports', outputText)((name) => {
    if (name in dependencies) return dependencies[name]
    if (name === 'hono') return { Hono }
    if (name === 'node:async_hooks') return require(name)
    return poisoned
  }, module, module.exports)
  return module.exports
}

// What index.ts imports for the app document and the manifests.
function documentModules() {
  const hostGate = load('lib/publicHostGate.ts')
  const documentRoutes = load('lib/documentRoutes.ts')
  const documentIdentity = load('lib/documentIdentity.ts', {
    './clientIdentity': load('lib/clientIdentity.ts'), './documentRoutes': documentRoutes, './publicHostGate': hostGate,
  })
  const adminDocumentIdentity = load('lib/adminDocumentIdentity.ts', {
    './documentRoutes': documentRoutes, './documentIdentity': documentIdentity, './publicHostGate': hostGate,
  })
  return { './lib/documentIdentity': documentIdentity, './lib/adminDocumentIdentity': adminDocumentIdentity }
}

function streamRequest(url, bytes, length, options = {}) {
  let offset = 0
  const state = { cancelled: false, pulls: 0 }
  const body = new ReadableStream({
    pull(controller) {
      state.pulls++
      if (options.fail) throw new Error('broken reader')
      if (offset === bytes.length) { controller.close(); return }
      const end = Math.min(bytes.length, offset + (options.chunkSize || 4093))
      controller.enqueue(bytes.subarray(offset, end))
      offset = end
    },
    cancel() { state.cancelled = true },
  }, { highWaterMark: 0 })
  const headers = { 'content-type': options.contentType || 'application/json', 'x-preserved': 'yes', ...(options.headers || {}) }
  if (length !== undefined) headers['content-length'] = length
  return { request: new Request(url, { method: 'POST', body, headers, duplex: 'half' }), state }
}

async function main() {
  const { admitRequestBody, smallBodyAccess, requireJsonSameOriginCredentialPost, SMALL_BODY_BYTES: small, PORTAL_SCREENSHOT_BODY_BYTES: large, MIGRATION_FINALIZE_BODY_BYTES: repairLimit } = load('lib/requestBodyGuard.ts')
  let effects = 0
  const app = new Hono()
  app.onError((_, c) => c.json({ error: 'generic handler' }, 500))
  app.use('*', async (c, next) => { await next(); c.header('X-Content-Type-Options', 'nosniff') })
  app.use('*', async (c, next) => {
    const rejection = await admitRequestBody(c, c.req.path === '/screenshots' ? large : small)
    if (rejection) return rejection
    return next()
  })
  app.post('*', async (c) => {
    const bytes = new Uint8Array(await c.req.arrayBuffer())
    // Reproduce a parser catch that must NEVER get to turn overflow into success.
    const parsed = await c.req.json().catch(() => ({}))
    effects++
    return c.json({ size: bytes.length, parsed, header: c.req.header('x-preserved'), url: c.req.url })
  })
  for (const limit of [small, large]) {
    const route = limit === small ? '/' : '/screenshots'
    for (const length of [undefined, '1', 'invalid', '-1', String(limit)]) {
      for (const size of [0, limit, limit + 1]) {
        const bytes = new Uint8Array(size).fill(32)
        if (size >= 3) bytes.set(new TextEncoder().encode('€'), size - 3)
        const { request, state } = streamRequest(`https://unit.test${route}`, bytes, length)
        const before = effects
        const response = await app.fetch(request)
        assert.equal(response.status, size > limit ? 413 : 200)
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
        const result = await response.json()
        if (size > limit) {
          assert.equal(result.code, 'request_body_too_large')
          assert.equal(result.maxBytes, limit)
          assert.equal(state.cancelled, true)
          assert.equal(effects, before)
        } else {
          assert.equal(result.size, size)
          assert.equal(result.header, 'yes')
        }
      }
    }
  }
  // Large declared bodies are cancelled without a pull, even if actual bytes are small.
  const declared = streamRequest('https://unit.test/', new Uint8Array(2), String(small + 1))
  assert.equal((await app.fetch(declared.request)).status, 413)
  assert.deepEqual(declared.state, { cancelled: true, pulls: 0 })
  const broken = streamRequest('https://unit.test/', new Uint8Array(2), undefined, { fail: true })
  const beforeBroken = effects
  assert.equal((await app.fetch(broken.request)).status, 400)
  assert.equal(effects, beforeBroken)
  const json = { note: 'ខ្មែរ € 😀', nested: { number: 42 } }
  const jsonResponse = await app.fetch(streamRequest('https://unit.test/?q=keep', new TextEncoder().encode(JSON.stringify(json))).request)
  assert.deepEqual((await jsonResponse.json()).parsed, json)
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json))
  const exactJson = new Uint8Array(small).fill(32); exactJson.set(jsonBytes)
  const tinyChunks = await app.fetch(streamRequest('https://unit.test/', exactJson, '0', { chunkSize: 1 }).request)
  assert.equal(tinyChunks.status, 200)
  assert.deepEqual((await tinyChunks.json()).parsed, json, 'exact-size JSON survives one-byte chunking')

  // Multipart survives admission byte-for-byte and remains parseable by Hono.
  const formApp = new Hono()
  formApp.post('/', async (c) => {
    const rejection = await admitRequestBody(c, small)
    if (rejection) return rejection
    const bytes = Buffer.from(await c.req.raw.clone().arrayBuffer())
    const form = await c.req.formData()
    return c.json({ bytes: bytes.toString('base64'), note: form.get('note') })
  })
  const form = new FormData(); form.set('note', 'ខ្មែរ 😀')
  const formRequest = new Request('https://unit.test/', { method: 'POST', body: form })
  const formBytes = new Uint8Array(await formRequest.arrayBuffer())
  const formResponse = await formApp.fetch(streamRequest('https://unit.test/', formBytes, '1', { contentType: formRequest.headers.get('content-type') }).request)
  assert.deepEqual(await formResponse.json(), { bytes: Buffer.from(formBytes).toString('base64'), note: 'ខ្មែរ 😀' })

  // Exact classification: no broad auth prefix or payload/content-type exemptions.
  for (const route of ['/api/import-jobs/abc/csv', '/api/import-jobs/%61/zip', '/api/sync/outbox', '/api/sync/uploads/a/chunk', '/api/settings', '/api/products/bulk', '/api/files/upload', '/api/auth/login/', '/api/auth/%6cogin', '/api/backups/other', '/api/portal/submissions', '/api/portal/submissions/1/review']) {
    assert.equal(smallBodyAccess('POST', route), null, route)
  }
  for (const method of ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE']) assert.equal(smallBodyAccess(method, '/api/auth/login'), null)

  // Execute the actual index middleware order and actual portal/backup handlers.
  const calls = { bootstrap: 0, maintenance: 0, rate: 0, settings: 0, effect: 0 }
  let authenticated = false, backup = false, restore = false, admin = false, enabled = true, allowed = true
  const auth = {
    getSessionUser: async () => authenticated ? { id: 1 } : null,
    requireAuth: async (c, next) => {
      if (!authenticated) return c.json({ error: 'Unauthorized' }, 401)
      c.set('user', { id: 1 }); return next()
    },
  }
  const permissions = { hasPermission: (_, key) => key === 'backup' ? backup : restore, isAdminControlUser: () => admin }
  // The real storefront credential guard too (routes/portal.ts registers it on
  // /auth/*, /account/* and /submissions): a request that must reach a guarded
  // portal handler says it comes from the shop's own page (SAME_ORIGIN).
  const guard = { admitRequestBody, smallBodyAccess, requireJsonSameOriginCredentialPost, SMALL_BODY_BYTES: small, PORTAL_SCREENSHOT_BODY_BYTES: large, MIGRATION_FINALIZE_BODY_BYTES: repairLimit }
  const SAME_ORIGIN = { headers: { 'sec-fetch-site': 'same-origin' } }
  const portalImagePrivacy = load('lib/portalImagePrivacy.ts')
  const portal = load('routes/portal.ts', {
    '../lib/loyaltyEligibility': load('lib/loyaltyEligibility.ts'),
    '../lib/productPlan': { planHasFeature: () => true },
    '../lib/requestBodyGuard': guard, '../lib/auth': auth,
    '../lib/portalAbuseKey': { portalAbuseKey: async () => 'unit-portal-abuse-key' },
    '../lib/portalImagePrivacy': portalImagePrivacy,
    '../lib/safeLinkUrl': load('lib/safeLinkUrl.ts'),
    '../lib/portalText': load('lib/portalText.ts'),
    '../lib/portalSession': {
      createPortalSession: async () => ({ token: '', expiresAt: '' }),
      setPortalCookie: () => {}, clearPortalCookie: () => {}, revokePortalSession: async () => {},
      getPortalAccountState: async () => ({ status: 'unauthenticated', account: null }),
    },
    '../lib/rateLimit': { getClientIp: () => 'unit', getClientNetworkKey: () => 'unit', checkRateLimit: async () => { calls.rate++; return { allowed, retryAfterSeconds: 1 } } },
    '../lib/db': { getDb: () => ({ prepare: (sql) => {
      assert.match(sql, /^SELECT key, value FROM settings$/)
      calls.settings++
      const values = {
        customer_portal_ai_enabled: String(enabled),
        customer_portal_submission_enabled: String(enabled),
        business_legal_name: 'Unit Test Seller Ltd',
        business_registration_number: 'UNIT-123',
        business_address: '1 Test Street',
        business_phone: '+855 12 345 678',
        business_email: 'seller@unit.test',
      }
      return { all: async () => Object.entries(values).map(([key, value]) => ({ key, value })) }
    } }) },
  }).default
  const refusalAudit = { audit: async (_env, _id, _name, action) => { if (action !== 'step_up_refused') throw new Error(`Unexpected audit write: ${action}`) }, auditRefusalOnce: async () => {} }
  const backups = load('routes/backups.ts', { '../lib/auth': auth, '../lib/permissions': permissions, '../lib/audit': refusalAudit, '../lib/requestBodyGuard': guard })
  const devices = load('routes/devices.ts', { '../lib/auth': auth, '../lib/permissions': permissions })
  const authRoutes = new Hono()
  authRoutes.post('*', async (c, next) => {
    if (c.req.path.startsWith('/api/auth/devices/')) return next()
    if (smallBodyAccess(c.req.method, c.req.path) === 'staff' && !authenticated) return c.json({ error: 'Unauthorized' }, 401)
    await c.req.json().catch(() => ({})); calls.effect++; return c.json({ ok: true })
  })
  const indexSource = fs.readFileSync(path.join(__dirname, '../src/index.ts'), 'utf8')
  const system = new Hono()
  system.use('*', auth.requireAuth)
  system.post('/finalize-migration', async (c) => {
    if (!restore) return c.json({ error: 'No permission' }, 403)
    await c.req.json().catch(() => ({}))
    calls.effect++
    return c.json({ ok: true })
  })
  const routes = Object.fromEntries([...indexSource.matchAll(/import \w+ from '(\.\/routes\/[^']+)'/g)].map(([, name]) => [name, { __esModule: true, default: new Hono() }]))
  const dependencies = {
    './lib/productStockGuard': load('lib/productStockGuard.ts'),
    './lib/db': { guardEnvDatabases: (env) => env },
    ...routes,
    './routes/portal': { __esModule: true, default: portal },
    './routes/backups': backups,
    './routes/devices': devices,
    './routes/auth': { __esModule: true, default: authRoutes },
    './routes/system': { __esModule: true, default: system },
    './routes/sync': { createSyncRoute: () => new Hono() },
    // Real modules, not stubs: index.ts iterates APP_DOCUMENT_ROUTES and
    // MANIFEST_ROUTES at module scope, and the poisoned proxy is not iterable.
    ...documentModules(),
    // Real module too: the poisoned proxy would throw as middleware on every
    // /api request (F4 origin guard, mounted ahead of body admission).
    './lib/originGuard': load('lib/originGuard.ts'),
    // Real module too: G38 P0's storefront-host gate runs ahead of everything.
    './lib/publicHostGate': load('lib/publicHostGate.ts'),
    // Real module too, for the same reason: A0's per-request metrics
    // middleware is mounted first on /api/* and must call next().
    './lib/requestMetrics': load('lib/requestMetrics.ts', { './analytics': load('lib/analytics.ts'), 'node:async_hooks': require('node:async_hooks') }),
    // Real module too: the /api cache-header middleware (6.0.1040) is mounted right behind the metrics wrapper and must
    // call next(); a poisoned stub would throw on every /api request and send the error handler's own poisoned calls astray.
    './lib/apiCacheHygiene': load('lib/apiCacheHygiene.ts'),
    // Real module too: the call_counting resolver (6.0.1049) is /api middleware. The tier is paid here, so it never reads the switch.
    './lib/callCounting': load('lib/callCounting.ts', { './planTier': load('lib/planTier.ts'), './readSwitches': { readSwitch: async () => false }, './requestMetrics': load('lib/requestMetrics.ts', { './analytics': load('lib/analytics.ts'), 'node:async_hooks': require('node:async_hooks') }) }),
    // P2.8 (6.0.1046): mounted on /api/* ahead of every route; it must call next() (this test has no phones).
    './lib/phoneMaskMiddleware': { phoneMaskResponses: async (_c, next) => next() },
    // Real module too: the review-alert deferral scope is /api middleware that must call next(). The alert installer is
    // called once at module scope and this test sends no review alert, so it is a no-op here.
    './lib/requestDefer': load('lib/requestDefer.ts', { 'node:async_hooks': require('node:async_hooks') }),
    // Real modules too: the /api cache-header and read-switch-header middleware wrap the handler and must call next().
    './lib/apiCacheHygiene': load('lib/apiCacheHygiene.ts'),
    './lib/readSwitches': load('lib/readSwitches.ts', { './db': { getDb() { throw new Error('no database in this test') } }, './analytics': { recordAnalytics() {} } }),
    './lib/reviewAlert': { installReviewAlerts() {} },
    // With no PLAN_CONSOLE_URL it is `next()`.
    './lib/planPrime': { primePlan: async (_c, next) => next(), loadPlanGrant: async () => {} },
    // The daily allowance governor's /api middleware is `next()` with the switch off; it must not throw here.
    './lib/readBudgetAdmission': { readBudgetAdmission: async (_c, next) => next(), governorAllowsBackground: async () => true },
    './lib/requestBodyGuard': guard, './lib/auth': auth, './lib/permissions': permissions,
    './lib/coreInvariantsGate': { ensureCoreDataInvariantsForRequest: async () => { calls.bootstrap++ } },
    './lib/maintenance': { isMaintenanceGatedRequest: () => true, getMaintenance: async () => { calls.maintenance++; return null } },
    './lib/errorReporting': { reportError: async () => {} },
  }
  const worker = load('index.ts', dependencies).default
  const ctx = { waitUntil() {} }
  const env = { BUSINESS_OS_PUBLIC_URL: 'https://unit.test' }
  // The staff app's host: on a storefront host only the storefront API exists
  // (lib/publicHostGate.ts), so staff routes are exercised on admin.*.
  async function send(route, size, length, extra = {}) {
    return worker.fetch(streamRequest(`https://admin.unit.test${route}`, new Uint8Array(size).fill(32), length, extra).request, env, ctx)
  }
  {
    const before = { ...calls }
    const shop = await worker.fetch(streamRequest('https://unit.test/api/auth/login', new Uint8Array(small + 1).fill(32), '1').request, env, ctx)
    assert.equal(shop.status, 404, 'staff login does not exist on the storefront host')
    assert.deepEqual(calls, before, 'the host gate answers before body admission, bootstrap or any handler')
  }
  assert.equal(smallBodyAccess('POST', '/api/system/finalize-migration'), 'staff')
  const repairPath = '/api/system/finalize-migration'
  assert.equal((await send(repairPath, repairLimit + 1)).status, 401)
  authenticated = true
  assert.equal((await send(repairPath, repairLimit + 1)).status, 403)
  restore = true
  for (const length of [undefined, '1', String(repairLimit + 1)]) {
    const before = calls.effect
    assert.equal((await send(repairPath, repairLimit + 1, length)).status, 413)
    assert.equal(calls.effect, before, 'over-limit streamed repair never reaches parser/backup/batch')
  }
  assert.equal((await send(repairPath, repairLimit)).status, 200)
  assert.equal(calls.effect, 1, 'exact-limit repair reaches handler exactly once')
  calls.effect = 0
  authenticated = false; restore = false
  for (const route of ['/api/auth/login', '/api/auth/password-reset/complete', '/api/auth/password-reset/admin-request', '/api/portal/auth/signup', '/api/portal/auth/signin', '/api/portal/auth/signout', '/api/portal/account/consent/renew']) {
    const before = { ...calls }
    const response = await send(route, small + 1, '1')
    assert.equal(response.status, 413, route)
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.deepEqual(calls, before, 'public rejection before ALL downstream effects')
  }
  // Actual router strictness: a trailing slash or encoded literal must not
  // reach an unguarded version of a public auth/submission handler. Sent as
  // the shop's own page, so a 404 means no handler, not the credential guard.
  for (const route of ['/api/portal/auth/signup/', '/api/portal/submissions/']) {
    assert.equal((await send(route, small + 1, '1', SAME_ORIGIN)).status, 404, route)
  }
  assert.equal((await send('/api/portal/auth/%73ignup', small + 1, '1')).status, 413)
  assert.equal((await send('/api/portal/%73ubmissions', large + 1, '1', SAME_ORIGIN)).status, 413)
  // Encoding the literal does not slip past the credential guard either: a
  // header-less write to the decoded /submissions is refused before the body.
  {
    const refused = await send('/api/portal/%73ubmissions', large + 1, '1')
    assert.equal(refused.status, 403)
    assert.equal((await refused.json()).code, 'credential_origin_refused')
  }
  for (const route of ['/api/auth/session-duration', '/api/auth/devices/sessions/revoke-user', '/api/backups', '/api/backups/maintenance/clear']) {
    assert.equal((await send(route, small + 1)).status, 401, route)
  }
  authenticated = true
  assert.equal((await send('/api/auth/devices/sessions/revoke-user', small + 1)).status, 403)
  admin = true
  assert.equal((await send('/api/auth/devices/sessions/revoke-user', small + 1)).status, 413)
  assert.equal((await send('/api/backups', small + 1)).status, 403)
  backup = true
  assert.equal((await send('/api/backups/maintenance/clear', small + 1)).status, 403)
  restore = true
  for (const route of ['/api/backups', '/api/backups/maintenance/clear', '/api/auth/session-duration']) {
    assert.equal((await send(route, small + 1, '1')).status, 413, route)
  }
  for (const [route, limit] of [['/api/portal/ai/chat', small], ['/api/portal/submissions', large]]) {
    const response = await send(route, limit + 1, '1', SAME_ORIGIN)
    assert.equal(response.status, 413, route)
    assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN')
    // At the exact limit the real route continues past admission. AI reaches
    // validation; submissions stop at the account boundary before body fields
    // can identify another customer.
    assert.equal((await send(route, limit, undefined, SAME_ORIGIN)).status, route.endsWith('/submissions') ? 401 : 400, route)
    enabled = false
    assert.equal((await send(route, limit + 1, undefined, SAME_ORIGIN)).status, 403, route)
    enabled = true; allowed = false
    assert.equal((await send(route, limit + 1, undefined, SAME_ORIGIN)).status, 429, route)
    allowed = true
  }
  // Existing client screenshot ceiling fits: eight 2,000,000-character images
  // plus JSON metadata. Stop at the real membership validator, before effects.
  const screenshots = Array(8).fill('data:image/png;base64,' + 'A'.repeat(2_000_000 - 22))
  const screenshotBody = new TextEncoder().encode(JSON.stringify({ screenshots, membershipNumber: '' }))
  assert.ok(screenshotBody.byteLength < large)
  const screenshotResponse = await worker.fetch(streamRequest('https://unit.test/api/portal/submissions', screenshotBody, undefined, SAME_ORIGIN).request, env, ctx)
  assert.equal(screenshotResponse.status, 401)
  const screenshotError = await screenshotResponse.json()
  assert.equal(screenshotError.code, 'portal_unauthenticated')
  assert.equal(screenshotError.error, 'Please sign in to your account before sharing a screenshot.')
  assert.equal(JSON.stringify(screenshotError).includes('membershipNumber'), false, 'body membership data is not reflected or disclosed')
  assert.equal(calls.effect, 0)

  // Every made-up address starts the Worker (not_found_handling "none"), and
  // scanners ask for thousands. No database read on any of these roads, and a
  // name with a file ending is refused before the document step.
  async function unknownAddresses(subject, paths, method, headers) {
    let reads = 0, assetReads = 0
    const statement = { bind: () => statement, first: async () => null, all: async () => ({ results: [] }), run: async () => ({}) }
    const counted = {
      BUSINESS_OS_PUBLIC_URL: 'https://unit.test',
      DB: new Proxy({}, { get: () => () => { reads += 1; return statement } }),
      STATIC_ASSETS: { fetch: async (request) => {
        assetReads += 1
        return new URL(request.url).pathname === '/' ? new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }) : new Response('', { status: 404 })
      } },
    }
    const answers = []
    for (const host of ['unit.test', 'admin.unit.test']) {
      for (const route of paths) {
        const response = await subject.fetch(new Request(`https://${host}${route}`, { method, headers }), counted, ctx)
        answers.push({ route: `${method} ${host}${route}`, status: response.status, cache: response.headers.get('cache-control'), text: await response.text() })
      }
    }
    return { reads, assetReads, answers }
  }
  const FILES = ['/wp-login.php', '/.env', '/.env.local', '/app.js.map', '/missing.js', '/backup.sql', '/wp-admin/setup-config.php', '/x.php/', '/phpinfo.PHP', '/pos.html', '/admin/.env', '/app/config.php', '/pos/shell.php']
  const NAVIGATION = { 'sec-fetch-mode': 'navigate', accept: 'text/html' }
  const unchanged = { ...calls }
  for (const [method, headers] of [['GET', NAVIGATION], ['GET', { accept: '*/*' }], ['HEAD', { accept: '*/*' }], ['POST', { accept: '*/*' }]]) {
    const cost = await unknownAddresses(worker, FILES, method, headers)
    for (const answer of cost.answers) {
      assert.equal(answer.status, 404, answer.route)
      assert.doesNotMatch(answer.text, /doctype/i, answer.route)
    }
    assert.deepEqual([cost.reads, cost.assetReads], [0, 0], `${method}: a file name costs no database and no asset read`)
  }
  const pages = await unknownAddresses(worker, ['/nothing', '/wp-admin', '/.git/config', '/a/b/c'], 'GET', NAVIGATION)
  assert.deepEqual([pages.reads, pages.answers.every((answer) => answer.status === 200)], [0, true], 'a mistyped page address gets the document without a database read')
  assert.deepEqual(calls, unchanged, 'no bootstrap or maintenance step either')
  // Negative controls: the counts see a read on the road, and a missing refusal.
  const planted = (find, replace) => load('index.ts', dependencies, (file) => {
    const source = file.replace(/\r\n/g, '\n')
    assert.ok(source.includes(find), `the fault can be planted: ${find}`)
    return source.replace(find, replace)
  }).default
  const reading = planted("app.on(['GET', 'HEAD'], '*', async (c, next) => {", "app.on(['GET', 'HEAD'], '*', async (c, next) => { await c.env.DB.prepare('SELECT 1').first()")
  assert.ok((await unknownAddresses(reading, ['/wp-login.php'], 'GET', NAVIGATION)).reads > 0, 'a database read on the road is counted')
  const serving = planted("  if (isMissingFileRequest(c.req.path)) return c.text('Not found', 404, { 'Cache-Control': 'no-store' })\n  const assets", '  const assets')
  assert.ok((await unknownAddresses(serving, ['/admin/.env'], 'GET', NAVIGATION)).assetReads > 0, 'a file name that reaches the document step is seen')
  console.log('PASS unknown addresses: no database read; file names are refused before the document step')
  console.log('PASS request admission: byte boundaries, cancellation, parser preservation, exact scope, real index/portal/backups, 401/403/429 and no downstream effects')
}

module.exports = { load, streamRequest }
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1 })
