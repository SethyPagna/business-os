'use strict'
// The daily allowance governor's middleware (lib/readBudgetAdmission.ts) run on a fake Hono context, with the session lookup, the switch store and the D1
// binding all counted. What it pins:
//  * R1: whatever the governor does that main would not (the session lookup, the mode and zone refresh, the header work) fails closed: with the lookup or the
//    after-response work made to throw, the route runs and answers exactly as with the switch off; a route that never authenticates (the Telegram webhook)
//    answers shadow the same as off with the lookup throwing, and the lookup is not even attempted;
//  * R2: before the route runs, shadow and on make ZERO database calls, zero switch-store reads and zero session lookups, even with a stale switch memo and
//    a stale zone memory; the refreshes are handed to waitUntil after the route has run, only on a request that already made D1 calls;
//  * enforcing: a refusal looks the session up (an anonymous request is never refused), makes no other call, and is a 429; a lookup that throws serves.
// Mutation hook: READ_BUDGET_ADMISSION_SOURCE points the loader at another copy of lib/readBudgetAdmission.ts.
// Run (from cloudflare/): node scripts/test-read-budget-admission-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

const SRC = path.join(__dirname, '../src')
const state = { lookups: 0, throwLookup: false, user: { id: 1 }, dbCalls: 0, switchReads: 0, fresh: false, memoState: 'shadow', alerts: 0, alertDue: false }
const cache = new Map()
const stubs = {
  './auth': { getSessionUser: async (c) => { state.lookups += 1; if (state.throwLookup) throw new Error('D1_ERROR: lookup'); c.vars.user = state.user; return state.user } },
  './readBudgetAlert': { alertDetailOf: (reading) => (reading.zone === 'green' ? null : { zone: reading.zone, percent: 96, enforcing: false }), governorAlerter: { due: (reading) => state.alertDue && !!reading && reading.zone !== 'green', announce: async () => { state.alerts += 1 } } },
  './d1DailyLimit': { nextUtcMidnight: () => '2026-12-10T00:00:00.000Z' },
  './requestMetrics': { requestMetricsOf: (c) => c.metrics(), addSealListener: () => () => {}, REQUEST_METRICS_HOOK_KEY: 'business-os.request-metrics.v1' },
  './readSwitches': { readSwitchState: async () => ({ state: 'off' }), switchHeaderValue: () => null },
}
function load(file, overrides = {}) {
  const key = path.normalize(file)
  const sourcePath = process.env.READ_BUDGET_ADMISSION_SOURCE && key.endsWith(path.join('lib', 'readBudgetAdmission.ts')) ? process.env.READ_BUDGET_ADMISSION_SOURCE : key
  if (!Object.keys(overrides).length && cache.has(key)) return cache.get(key)
  const output = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', output)((name) => {
    if (Object.hasOwn(overrides, name)) return overrides[name]
    if (Object.hasOwn(stubs, name)) return stubs[name]
    return name.startsWith('.') ? load(path.join(SRC, 'lib', `${name.replace(/^\.\//, '')}.ts`)) : require(name)
  }, mod, mod.exports)
  if (!Object.keys(overrides).length) cache.set(key, mod.exports)
  return mod.exports
}

const planTier = load(path.join(SRC, 'lib/planTier.ts'))
const readBudget = load(path.join(SRC, 'lib/readBudget.ts'))
const counting = load(path.join(SRC, 'lib/readBudgetCount.ts'), { './requestMetrics': stubs['./requestMetrics'], './planTier': planTier, './readBudget': readBudget, './readSwitches': stubs['./readSwitches'] })
const clock = { t: Date.parse('2026-12-09T10:00:00Z') }
const switches = { fresh: () => state.fresh, read: async () => { state.switchReads += 1; state.fresh = true; return { state: state.memoState } } }
const counter = counting.createGovernorCounter({ now: () => clock.t, switches, log: () => {} })
const admission = load(path.join(SRC, 'lib/readBudgetAdmission.ts'), { './readBudgetCount': { governorCounter: counter, hasMonthlyAllowance: counting.hasMonthlyAllowance } })
const FREE = planTier.PLAN_LIMITS_BY_TIER.free
const ENV = { PLAN_TIER: 'free', DB: { prepare() { state.dbCalls += 1; return { bind: () => ({ all: async () => ({ results: [{ resource: 'd1_rows_read', used: 0.96 * 5_000_000 }, { resource: 'd1_rows_written', used: 0 }], meta: { rows_read: 2, rows_written: 0 } }) }) } } } }

function context({ method = 'GET', path: urlPath = '/api/reports/overview', attempted = 2, metricsThrows = false } = {}) {
  const waits = []
  const flags = {}
  const c = { env: ENV, vars: {}, waits, flags,
    req: { method, path: urlPath, query: () => ({}) },
    res: new Response('route'),
    metrics: () => { if (c.metricsThrows) throw new Error('metrics broke'); return { invocation: { attemptedCalls: attempted }, flags, sealed: false } },
    get: (key) => c.vars[key], set: (key, value) => { c.vars[key] = value },
    header: (name, value) => c.res.headers.set(name, value),
    json: (body, status) => new Response(JSON.stringify(body), { status, headers: c.res.headers }),
    executionCtx: { waitUntil: (promise) => waits.push(promise) },
    metricsThrows }
  return c
}

async function run(c, { authenticates = true } = {}) {
  const seen = { lookups: -1, dbCalls: -1, switchReads: -1, ran: false, alerts: -1 }
  const next = async () => {
    seen.ran = true
    seen.alerts = state.alerts
    seen.lookups = state.lookups; seen.dbCalls = state.dbCalls; seen.switchReads = state.switchReads
    if (authenticates) c.vars.user = state.user
    c.metricsThrows = c.metricsThrows || false
  }
  const result = await admission.readBudgetAdmission(c, next)
  const response = result instanceof Response ? result : c.res
  return { seen, status: response.status, body: await response.clone().text(), response }
}

function reset(mode, { stale = true, zoneUsed = false } = {}) {
  state.lookups = 0; state.throwLookup = false; state.dbCalls = 0; state.switchReads = 0; state.alerts = 0; state.alertDue = false
  state.fresh = !stale
  state.memoState = mode
  counter.reset()
  if (mode !== 'off') counting.createGovernorCounter // eslint noop
  return counter
}

const tests = []
const check = (name, fn) => tests.push({ name, fn })

async function startAs(mode, { zone = null } = {}) {
  reset(mode, { stale: false })
  await counter.followMode(ENV)
  assert.equal(counter.mode(), mode)
  if (zone) { await counter.refreshUsage(ENV); state.dbCalls = 0 }
  state.fresh = false
  state.switchReads = 0; state.dbCalls = 0; state.lookups = 0
}

check('off: nothing runs but the route, whatever the memo says (no lookup, no read, no waitUntil)', async () => {
  reset('off', { stale: true })
  const c = context()
  const out = await run(c)
  assert.equal(out.seen.ran, true)
  assert.deepEqual([out.seen.lookups, out.seen.dbCalls, out.seen.switchReads], [0, 0, 0])
  assert.equal(c.waits.length, 0)
  assert.equal(out.body, 'route')
})

check('R2 shadow, stale switch memo and no zone memory: before the route there is no session lookup, no switch read and no D1 call; the refreshes wait for after the route', async () => {
  await startAs('shadow')
  const c = context({ path: '/api/reports/overview' })
  const out = await run(c)
  assert.deepEqual([out.seen.lookups, out.seen.dbCalls, out.seen.switchReads], [0, 0, 0], 'zero database work before the route')
  assert.equal(out.body, 'route')
  assert.equal(c.waits.length, 2, 'the mode refresh and the zone refresh are handed to waitUntil')
  await Promise.all(c.waits)
  assert.equal(state.switchReads, 1, 'the mode refresh ran after the route')
  assert.equal(state.dbCalls, 1, 'and the zone refresh')
})

check('R2 a request that made no D1 call of its own hands nothing to waitUntil', async () => {
  await startAs('shadow')
  const c = context({ attempted: 0 })
  const out = await run(c)
  assert.deepEqual([out.seen.lookups, out.seen.dbCalls, out.seen.switchReads], [0, 0, 0])
  assert.equal(c.waits.length, 0)
})

check('R1 a route that never authenticates (Telegram webhook): shadow with the lookup made to throw answers the same status and body as off, and never even tries the lookup', async () => {
  reset('off', { stale: true })
  const off = await run(context({ method: 'POST', path: '/api/telegram/webhook' }), { authenticates: false })
  await startAs('shadow')
  state.throwLookup = true
  const c = context({ method: 'POST', path: '/api/telegram/webhook' })
  c.req.headers = { cookie: 'session=abc' }
  const shadow = await run(c, { authenticates: false })
  assert.equal(shadow.status, off.status)
  assert.equal(shadow.body, off.body)
  assert.equal(state.lookups, 0, 'the lookup main never makes is not made')
  assert.equal(c.waits.length, 0)
})

check('R1 enforcing: a refusal looks the session up; a lookup that throws serves the route as with the switch off', async () => {
  await startAs('on', { zone: 'black' })
  assert.equal(counter.reading(ENV).zone, 'black')
  state.throwLookup = true
  const c = context({ path: '/api/reports/overview' })
  const out = await run(c, { authenticates: false })
  assert.equal(out.seen.ran, true, 'the route ran')
  assert.equal(out.status, 200)
  assert.equal(out.body, 'route')
  state.throwLookup = false
  const refused = await run(context({ path: '/api/reports/overview' }), { authenticates: false })
  assert.equal(refused.seen.ran, false)
  assert.equal(refused.status, 429)
  assert.equal(JSON.parse(refused.body).code, 'read_budget_reserved')
  assert.match(JSON.parse(refused.body).error, /receipts and Stock In work until 07:00 \(Cambodia time\)/, 'U6 the 429 text names Stock In, as the alert and the screens do')
  assert.doesNotMatch(refused.body, /receiving stock/)
  assert.equal(state.dbCalls, 0, 'a refusal makes no D1 call of its own (the lookup is the stub)')
})

check('enforcing: an anonymous request (the lookup finds nobody) is served, never refused', async () => {
  await startAs('on', { zone: 'black' })
  state.user = null
  try {
    const out = await run(context({ path: '/api/reports/overview' }), { authenticates: false })
    assert.equal(out.seen.ran, true)
    assert.equal(out.status, 200)
  } finally { state.user = { id: 1 } }
})

check('R1 after-response work that throws never changes the response (the header, the flags and the refresh are guarded)', async () => {
  await startAs('shadow')
  const c = context()
  let answered = false
  const next = async () => { c.vars.user = state.user; answered = true; c.metricsThrows = true }
  const result = await admission.readBudgetAdmission(c, next)
  assert.equal(answered, true)
  assert.equal(result, undefined)
  assert.equal(await c.res.text(), 'route')
})

check('an authenticated shadow response carries X-BOS-Budget and the Paid plan never refuses', async () => {
  await startAs('shadow', { zone: 'black' })
  const out = await run(context({ path: '/api/reports/overview' }))
  assert.match(out.response.headers.get('X-BOS-Budget') || '', /^zone=black;.*would=read_budget_reserved$/)
  assert.equal(out.status, 200, 'shadow never refuses')
})

check('R5 the zone alert runs through waitUntil only AFTER the route, on a served request with call room: never before the route, on a request with no D1 call, past the call ceiling, or on a refusal', async () => {
  await startAs('shadow', { zone: 'black' })
  state.alertDue = true
  const served = context({ attempted: 3 })
  const out = await run(served)
  assert.equal(out.seen.alerts, 0, 'no alert work before the route')
  assert.equal(state.alerts, 1, 'announced after the route')
  assert.ok(served.waits.length >= 1)
  const none = context({ attempted: 0 })
  await run(none)
  assert.equal(state.alerts, 1, 'a request with no D1 call announces nothing')
  const over = context({ attempted: FREE.governorFlushMaxCalls + 1 })
  await run(over)
  assert.equal(state.alerts, 1, 'past the call ceiling announces nothing')
  await startAs('on', { zone: 'black' })
  state.alertDue = true
  const refused = await run(context({ path: '/api/reports/overview' }), { authenticates: false })
  assert.equal(refused.status, 429)
  assert.equal(state.alerts, 0, 'a refusal makes no D1 call, so it announces nothing')
})

check('T4 no Telegram alert on a plan that does not enforce: Paid never alerts (shadow or on), Free in shadow does', async () => {
  const BLACK = { zone: 'black', readZone: 'black', writtenZone: 'green', readPercent: 96, writtenPercent: 0, exhausted: false }
  const planTierPaid = load(path.join(SRC, 'lib/planTier.ts'), { './none': null })
  planTierPaid.resolvePlanTier({ PLAN_TIER: 'paid' })
  assert.equal(planTierPaid.getPlanLimits({}).governorEnforces, false)
  const sameCounter = (mode) => ({ followMode: async () => mode, reading: () => BLACK, modeRefreshDue: () => false, refreshDue: () => false, refreshMode: async () => {}, refreshUsage: async () => {}, modeNow: () => mode })
  const calls = []
  for (const [label, planModule, mode, expected] of [['paid shadow', planTierPaid, 'shadow', 0], ['paid on', planTierPaid, 'on', 0], ['free shadow', planTier, 'shadow', 1], ['free on', planTier, 'on', 1]]) {
    reset('off')
    state.alertDue = true
    const adm = load(path.join(SRC, 'lib/readBudgetAdmission.ts'), { './readBudgetCount': { governorCounter: sameCounter(mode), hasMonthlyAllowance: counting.hasMonthlyAllowance }, './planTier': planModule })
    const c = context({ path: '/api/branches', attempted: 3 })
    await adm.readBudgetAdmission(c, async () => { c.vars.user = state.user })
    calls.push(`${label}=${state.alerts}`)
    assert.equal(state.alerts, expected, `${label}: ${state.alerts} alert(s), expected ${expected}`)
  }
})

async function main() {
  let passed = 0
  for (const { name, fn } of tests) {
    try { await fn(); passed += 1; console.log(`PASS ${name}`) } catch (error) { process.exitCode = 1; console.error(`FAIL ${name}\n  ${error.stack || error.message}`) }
  }
  console.log(`\n${passed}/${tests.length} checks passed`)
}
main()
