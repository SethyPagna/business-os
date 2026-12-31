const assert = require('node:assert/strict')
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')
const ts = require('typescript')
const { Hono } = require('hono')

const root = path.resolve(__dirname, '..')
const originalLoad = Module._load

// ADMISSION_MUTANT=skip_next restores the defect this test guards against in the daily allowance governor's /api middleware: a middleware that does not
// call next() leaves the typed-error handler's answer unfinalized, so every probe turns into a 500 (RED).
// post_throws makes the middleware's post-route work throw, behind its guard: the typed answers must stay what they are and only the X-BOS-Budget header is lost (fail closed, PASSES with the header expectation inverted).
// post_throws_unguarded does the same with the guard removed: the error reaches the caller (RED).
const BUDGET_SET = '    setHeader(c, BUDGET_HEADER, budgetHeaderValue(reading, would))'
const GUARD_WARN = "    console.warn('governor after-response work failed;"
const ADMISSION_MUTANTS = {
  skip_next: [['  await next()\n  try {\n    const user', '  try {\n    const user']],
  post_throws: [[BUDGET_SET, `    throw new Error('post-route work broke')\n${BUDGET_SET}`]],
  post_throws_unguarded: [[BUDGET_SET, `    throw new Error('post-route work broke')\n${BUDGET_SET}`], [GUARD_WARN, `    throw error\n${GUARD_WARN}`]],
}
const FAIL_CLOSED_RUN = process.env.ADMISSION_MUTANT === 'post_throws'
require.extensions['.ts'] = (module, filename) => {
  let source = fs.readFileSync(filename, 'utf8')
  const mutant = ADMISSION_MUTANTS[process.env.ADMISSION_MUTANT || '']
  if (mutant && filename.endsWith(path.join('lib', 'readBudgetAdmission.ts'))) {
    source = source.replace(/\r\n/g, '\n')
    for (const [from, to] of mutant) {
      assert.ok(source.includes(from), 'the admission mutant no longer applies')
      source = source.replace(from, to)
    }
  }
  module._compile(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: filename,
  }).outputText, filename)
}

const emptyRoute = () => new Hono()
const routeNames = new Set([
  './routes/settings','./routes/products','./routes/portal','./routes/auth','./routes/files','./routes/branches',
  './routes/promotions','./routes/backups','./routes/lookups','./routes/contacts','./routes/inventory','./routes/compat',
  './routes/ai','./routes/importJobs','./routes/returns','./routes/system','./routes/notifications','./routes/organizations',
  './routes/actionHistory','./routes/runtime','./routes/users','./routes/devices','./routes/notes','./routes/batches',
  './routes/fees','./routes/telegram','./routes/reviewQueue','./routes/shifts','./routes/pos',
])

const harmless = new Proxy(() => undefined, { get: () => harmless, apply: () => undefined })
Module._load = function(request, parent, isMain) {
  if (request === './routes/sales' && parent?.filename === path.join(root, 'src', 'index.ts')) {
    const { ReportMoneyPrecisionError } = originalLoad.call(this, path.join(root, 'src', 'lib', 'reportMoneyPrecision.ts'), parent, isMain)
    const route = new Hono()
    // A signed-in user is set before the throw, as requireAuth does on every real route, so in shadow and on the governor's post-route work (the X-BOS-Budget header, the refreshes) runs on an answer the GLOBAL error handler wrote.
    const signedIn = (c) => c.set('user', { id: 1, role: 'admin', permissions: { all: true } })
    route.get('/probe/:code', (c) => { signedIn(c); throw new ReportMoneyPrecisionError(c.req.param('code')) })
    route.get('/ordinary', (c) => { signedIn(c); throw new Error('ordinary failure') })
    return { __esModule: true, default: route }
  }
  if (routeNames.has(request) && parent?.filename === path.join(root, 'src', 'index.ts')) {
    return { __esModule: true, default: emptyRoute() }
  }
  if (request === './routes/reports' && parent?.filename === path.join(root, 'src', 'index.ts')) {
    return originalLoad.call(this, path.join(root, 'src', 'routes', 'reports.ts'), parent, isMain)
  }
  if (request === './routes/sync') return { createSyncRoute: emptyRoute }
  if (request === '../lib/auth') return {
    requireAuth: async (c, next) => {
      c.set('user', { id: 1, role: 'admin', permissions: { all: true } })
      return next()
    },
  }
  if (request === '../lib/permissions') return require('./harness/permissions_stub.cjs').permissionsWith({ getActionTier: () => 'full', isAdminControlUser: () => true })
  if (request === '../lib/db') return { getDb: () => ({}) }
  if (request === './lib/db' && parent?.filename === path.join(root, 'src', 'index.ts')) return { getDb: () => ({}), guardEnvDatabases: (env) => env }
  if (request === '../lib/saleTotals') return { round2: (value) => Math.round(Number(value) * 100) / 100 }
  if (request === '../lib/businessDateWindow') return new Proxy({}, { get: () => harmless })
  if (request === '../lib/salesAnalytics') {
    const { ReportMoneyPrecisionError } = originalLoad.call(this, path.join(root, 'src', 'lib', 'reportMoneyPrecision.ts'), parent, isMain)
    // GET /api/reports/overview reads getSalesOverviewBlocks since 6.0.48; getSalesTotals feeds the other report routes. In
    // production either throws too_many_rows when the window is over the row ceiling, and the route must answer 413 for it.
    return new Proxy({
      getSalesOverviewBlocks: async () => { throw new ReportMoneyPrecisionError('too_many_rows') },
      getSalesTotals: async () => { throw new ReportMoneyPrecisionError('too_many_rows') },
      SALES_GROUP_KEYS: ['branch'],
      reportMoneyDiagnostic: () => null,
    }, { get: (target, key) => key in target ? target[key] : harmless })
  }
  if (request === '../lib/reportMoneyPrecision') {
    return originalLoad.call(this, path.join(root, 'src', 'lib', 'reportMoneyPrecision.ts'), parent, isMain)
  }
  // index.ts iterates APP_DOCUMENT_ROUTES at module scope to register the
  // admin-host document handler, so this one lib must be the real module: a
  // harmless proxy is not iterable and the Worker never finishes loading.
  if (request === './lib/adminDocumentIdentity') return originalLoad.call(this, path.join(root, 'src', 'lib', 'adminDocumentIdentity.ts'), parent, isMain)
  // The F4 origin guard is /api middleware: a harmless proxy returns
  // undefined without calling next(), so every request would die unfinalized.
  if (request === './lib/originGuard') return originalLoad.call(this, path.join(root, 'src', 'lib', 'originGuard.ts'), parent, isMain)
  // The error report names the running build.
  if (request === './lib/buildStamp') return originalLoad.call(this, path.join(root, 'src', 'lib', 'buildStamp.ts'), parent, isMain)
  if (request === './lib/plainQueryNames') return originalLoad.call(this, path.join(root, 'src', 'lib', 'plainQueryNames.ts'), parent, isMain)
  // A0's per-request metrics middleware is mounted first on /api/*: same
  // reason as the origin guard, the real module (it calls next()).
  if (request === './lib/requestMetrics') return originalLoad.call(this, path.join(root, 'src', 'lib', 'requestMetrics.ts'), parent, isMain)
  // The /api cache-header middleware (6.0.1040) sits right behind it and calls next(): same reason, the real module.
  if (request === './lib/apiCacheHygiene') return originalLoad.call(this, path.join(root, 'src', 'lib', 'apiCacheHygiene.ts'), parent, isMain)
  // The call_counting resolver (6.0.1049) is /api middleware too: same reason, the real module.
  if (request === './lib/callCounting') return originalLoad.call(this, path.join(root, 'src', 'lib', 'callCounting.ts'), parent, isMain)
  // P2.8 (6.0.1046): the phone-mask middleware is mounted on /api/* ahead of every route and must call next(); this test has no phones.
  if (request === './lib/phoneMaskMiddleware') return { phoneMaskResponses: async (_c, next) => next() }
  // The review-alert deferral scope is /api middleware too (it calls next() inside AsyncLocalStorage.run): same reason.
  if (request === './lib/requestDefer') return originalLoad.call(this, path.join(root, 'src', 'lib', 'requestDefer.ts'), parent, isMain)
  // The /api cache-header and read-switch-header middleware call next() after the handler: the real modules, not a proxy.
  if (request === './lib/apiCacheHygiene') return originalLoad.call(this, path.join(root, 'src', 'lib', 'apiCacheHygiene.ts'), parent, isMain)
  if (request === './lib/readSwitches') return originalLoad.call(this, path.join(root, 'src', 'lib', 'readSwitches.ts'), parent, isMain)
  // The count of public tries (6.0.5118) is /api middleware that must call next(); with no limiter it does nothing else.
  if (request === './lib/edgeLimit') return { publicEdgeLimit: async (_c, next) => next() }
  // The plan grant middleware is `next()` for a shop with no plan console.
  if (request === './lib/planPrime') return { primePlan: async (_c, next) => next(), loadPlanGrant: async () => {} }
  // The daily allowance governor is /api middleware that must call next() and counts through the seal listener: the real modules (its session lookup and alert are
  // the only stubs, the same way requireAuth is), so a typed error that passes through it is the real thing.
  if (request === './lib/readBudgetAdmission') return originalLoad.call(this, path.join(root, 'src', 'lib', 'readBudgetAdmission.ts'), parent, isMain)
  if (request === './lib/readBudgetCount') return originalLoad.call(this, path.join(root, 'src', 'lib', 'readBudgetCount.ts'), parent, isMain)
  if (request === './auth' && parent?.filename === path.join(root, 'src', 'lib', 'readBudgetAdmission.ts')) return { getSessionUser: async (c) => c.get('user') ?? null }
  if (request === './readBudgetAlert' && parent?.filename === path.join(root, 'src', 'lib', 'readBudgetAdmission.ts')) return { alertDetailOf: () => null, governorAlerter: { due: () => false, announce: async () => false } }
  if (request === './lib/coreInvariantsGate') return { ensureCoreDataInvariantsForRequest: async () => {} }
  if (request === './lib/maintenance') return { getMaintenance: async () => null, isMaintenanceGatedRequest: () => false }
  if (request === './lib/errorReporting') return { reportError: async () => {} }
  // The gate of the sign-in bot's address is middleware too and must call next().
  if (request === './routes/portalTelegram') return { __esModule: true, default: harmless, PORTAL_TELEGRAM_WEBHOOK_PATH: '/api/portal/telegram/webhook', portalTelegramWebhookGate: async (_c, next) => next() }
  if (request.startsWith('./queue')) return new Proxy({}, { get: () => harmless })
  if (request.startsWith('./lib/') || request.startsWith('./routes/')) {
    if (request === './lib/reportMoneyPrecision' || request === './lib/moneyPrecision') {
      return originalLoad.call(this, request, parent, isMain)
    }
    return new Proxy({ __esModule: true, default: harmless }, { get: () => harmless })
  }
  return originalLoad.call(this, request, parent, isMain)
}

// An environment whose read-switch row holds `governor` at the given token, behind a D1 stand-in that answers every statement with that row or nothing.
function envWith(governor) {
  const row = { key: 'read_switches', value: JSON.stringify({ epoch: 1, switches: governor === 'absent' ? {} : { governor } }) }
  return {
    PLAN_TIER: 'free',
    DB: { prepare: (sql) => ({ bind: () => ({ all: async () => ({ results: /system_flags/.test(sql) && !/quota_usage/.test(sql) ? [row] : [], meta: { rows_read: 1, rows_written: 0 } }) }) }) },
  }
}

async function main() {
  const worker = require(path.join(root, 'src', 'index.ts')).default
  const switches = require(path.join(root, 'src', 'lib', 'readSwitches.ts'))
  const counter = require(path.join(root, 'src', 'lib', 'readBudgetCount.ts')).governorCounter
  // The typed-error answers must be identical with the governor off, in shadow and on: the same statuses and bodies as main, through the real middleware.
  for (const [label, token, mode] of [['off', 'absent', 'off'], ['shadow', 'shadow:0.05', 'shadow'], ['on', 'on', 'on']]) {
    switches.resetReadSwitchMemo()
    counter.reset()
    const env = envWith(token)
    // Something else in the Worker (the bootstrap, every cached read) consults the switch store; here the test does, so the memo is fresh and the governor learns its mode from it.
    await switches.readSwitchState(env, 'governor')
    for (let warm = 0; warm < 3; warm += 1) await worker.fetch(new Request('http://local/api/sales/ordinary'), env, { waitUntil() {}, passThroughOnException() {}, props: {} })
    assert.equal(counter.mode(), mode, `${label}: the governor learned its mode, so the probes below run through its real branch`)
    await probes(worker, env, label)
  }
  console.log('PASS the typed-error answers are the same with the daily allowance governor off, in shadow and on')
}

// The governor's post-route work wrote its header on an answer the global error handler produced (shadow and on), and wrote none with the switch off. With
// ADMISSION_MUTANT=post_throws the work is broken on purpose: the answers must stay what they are and the header is the only thing lost.
function expectBudgetHeader(response, label, what) {
  const header = response.headers.get('X-BOS-Budget')
  if (label === 'off' || FAIL_CLOSED_RUN) assert.equal(header, null, `${label} ${what}: no X-BOS-Budget header`)
  else assert.match(String(header), /^zone=[a-z]+/, `${label} ${what}: the post-route work ran on the error handler's answer, so the header is there`)
}

async function probes(worker, env, label) {
  const cases = [
    ['snapshot_changed', 409], ['maintenance_restore', 409], ['too_many_rows', 413],
    ['invalid_saved_money4', 422], ['invalid_recorded_decimal', 422],
  ]
  for (const [code, status] of cases) {
    const response = await worker.fetch(new Request(`http://local/api/sales/probe/${code}`), env, {
      waitUntil() {}, passThroughOnException() {}, props: {},
    })
    assert.equal(response.status, status, code)
    expectBudgetHeader(response, label, code)
    assert.match(response.headers.get('content-type') || '', /application\/json/)
    const body = await response.json()
    assert.equal(body.success, false)
    assert.equal(body.code, code)
    assert.equal(JSON.stringify(body).includes('cost'), false, 'typed refusal must not leak report values')
  }

  const child = await worker.fetch(new Request('http://local/api/reports/overview'), env, {
    waitUntil() {}, passThroughOnException() {}, props: {},
  })
  assert.equal(child.status, 413, 'the reports child handler must share the global capacity mapping')
  expectBudgetHeader(child, label, 'reports child')
  const childBody = await child.json()
  assert.equal(childBody.code, 'too_many_rows')
  assert.equal(JSON.stringify(childBody).includes('cost'), false)

  const ordinary = await worker.fetch(new Request('http://local/api/sales/ordinary'), env, {
    waitUntil() {}, passThroughOnException() {}, props: {},
  })
  assert.equal(ordinary.status, 500)
  expectBudgetHeader(ordinary, label, 'ordinary failure')
  assert.deepEqual(await ordinary.json(), {
    success: false,
    error: 'Something went wrong processing that request. Please try again.',
  })
  console.log('PASS global and /api/reports child routing share 409/413/422 mappings and preserve ordinary 500')
}

main().finally(() => { Module._load = originalLoad }).catch((error) => {
  console.error(error)
  process.exitCode = 1
})
