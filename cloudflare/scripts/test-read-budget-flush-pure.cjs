// The daily allowance governor's counting half (lib/readBudgetCount.ts) against a real SQLite quota_usage table behind a D1-shaped fake whose batch
// returns the metas a real D1 would. What it pins: rows come from D1's meta (never from statement counts), the flush is ONE upsert that cannot lose an
// update between isolates, it is skipped when the invocation has no room (and the delta survives), a failed flush is swallowed and retried, the UTC day
// rollover starts a new row, a runBackground job's rows are counted, and 'off' counts and writes nothing.
// Mutation hooks: READ_BUDGET_COUNT_SOURCE points the loader at another copy of lib/readBudgetCount.ts.
// Run: node scripts/test-read-budget-flush-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { DatabaseSync } = require('node:sqlite')

const SRC = path.join(__dirname, '../src')
function load(rel, overrides = {}, sourcePath) {
  const output = ts.transpileModule(fs.readFileSync(sourcePath || path.join(SRC, rel), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', output)((name) => (Object.hasOwn(overrides, name) ? overrides[name] : require(name)), mod, mod.exports)
  return mod.exports
}

const metrics = load('lib/requestMetrics.ts')
const planTier = load('lib/planTier.ts')
const readBudget = load('lib/readBudget.ts')
// The counter's default switch access is the real store; the tests hand it their own (a fake clock, a state they set), so the store is stubbed out of the load.
// The module registers its own counter as a seal listener when loaded; that one is left out, each test adds the counter it checks.
const unlisted = { ...metrics, addSealListener: () => () => {} }
const counting = load('lib/readBudgetCount.ts', { './requestMetrics': unlisted, './planTier': planTier, './readBudget': readBudget, './readSwitches': { readSwitchState: async () => ({ state: 'off' }), switchHeaderValue: () => null } }, process.env.READ_BUDGET_COUNT_SOURCE)
// A switch memo with a clock: `state` is what the stored row says, `memoMs` how long an isolate trusts what it read, `reads` the statements the counter paid for.
// It behaves like the real store (lib/readSwitches.ts): a read that cannot reach D1 does not throw, it answers all OFF with readable false and the memo holds
// that answer for the period (a read inside it makes no statement), while fresh() (the header of a fresh AND readable memo) is false for it. `broken` makes the next read fail that way.
function fakeSwitches(clock, state = 'shadow', memoMs = 15_000) {
  const sw = { state, readAt: -Infinity, reads: 0, learned: null, readable: true, broken: false }
  const timeFresh = () => clock() - sw.readAt < memoMs
  sw.fresh = () => timeFresh() && sw.readable
  const take = () => { sw.readAt = clock(); sw.readable = !sw.broken; sw.learned = sw.broken ? 'off' : sw.state }
  sw.read = async () => { if (!timeFresh()) { sw.reads += 1; take() } return { state: sw.learned, readable: sw.readable } }
  sw.consult = () => { take() }
  sw.consult()
  return sw
}
const shadowCounter = (clock = () => DAY1, extra = {}) => counting.createGovernorCounter({ now: clock, switches: fakeSwitches(clock), startMode: 'shadow', ...extra })
const FREE_ENV = { PLAN_TIER: 'free' }
const FREE = planTier.PLAN_LIMITS_BY_TIER.free

function world() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('CREATE TABLE quota_usage (resource TEXT NOT NULL, window_key TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, updated_at TEXT, PRIMARY KEY (resource, window_key))')
  const fake = { PLAN_TIER: 'free', calls: 0, failNext: 0, statements: [] }
  fake.DB = {
    prepare(sql) {
      return {
        bind: (...values) => ({
          async all() {
            fake.calls += 1
            if (fake.failNext > 0) { fake.failNext -= 1; throw new Error('D1_ERROR: synthetic') }
            fake.statements.push(sql)
            const results = sqlite.prepare(sql).all(...values)
            if (sql.startsWith('SELECT')) await new Promise((resolve) => setImmediate(resolve))
            return { results, meta: { rows_read: sql.startsWith('SELECT') ? results.length : 0, rows_written: sql.startsWith('INSERT') ? 2 : 0 } }
          },
        }),
      }
    },
  }
  fake.used = (resource, day) => sqlite.prepare('SELECT used FROM quota_usage WHERE resource = ? AND window_key = ?').get(resource, day)?.used
  fake.rows = () => sqlite.prepare('SELECT resource, window_key, used FROM quota_usage ORDER BY 1, 2').all()
  return fake
}

function sealedRequest(rowsRead, rowsWritten, calls = 1, statements = 1) {
  const acc = metrics.createRequestMetrics('api', '')
  metrics.addD1Call(acc, 1, Array.from({ length: statements }, (_, i) => ({ rows_read: i === 0 ? rowsRead : 0, rows_written: i === 0 ? rowsWritten : 0 })))
  acc.invocation.attemptedCalls = calls
  acc.sealed = true
  return acc
}

const tests = []
function check(name, fn) { tests.push({ name, fn }) }
const DAY1 = Date.parse('2026-12-01T10:00:00Z')

check('counts come from D1 meta rows, not from statement counts: 40 statements reading 1,000 rows count 1,000', () => {
  const counter = shadowCounter()
  counter.onSealed(sealedRequest(1000, 7, 1, 40), FREE_ENV)
  assert.deepEqual(counter.pending(), { read: 1000, written: 7 })
})

check('one upsert flush adds exactly the pending rows to today and returns the new totals; a second flush adds, never replaces', async () => {
  const w = world()
  const counter = shadowCounter()
  counter.note(25_000, 90)
  await counter.flush(w)
  assert.equal(w.used('d1_rows_read', '2026-12-01'), 25_000)
  assert.equal(w.used('d1_rows_written', '2026-12-01'), 90)
  assert.equal(w.calls, 1, 'one D1 call')
  assert.equal(w.statements.filter((sql) => sql.startsWith('INSERT')).length, 1, 'one upsert statement for both counters')
  counter.note(5, 1)
  await counter.flush(w)
  assert.equal(w.used('d1_rows_read', '2026-12-01'), 25_000 + 5, 'the 5 counted rows; the flush is one statement and reads no mode row')
})

check('two isolates flushing at once lose nothing', async () => {
  const w = world()
  const a = shadowCounter()
  const b = shadowCounter()
  a.note(30_000, 10)
  b.note(7_000, 3)
  await Promise.all([a.flush(w), b.flush(w)])
  assert.equal(w.used('d1_rows_read', '2026-12-01'), 37_000)
  assert.equal(w.used('d1_rows_written', '2026-12-01'), 13)
  assert.ok(a.usage().read >= 30_000 && b.usage().read >= 7_000)
})

check('the flush registers its own D1 call in the request\'s call count, as the zone refresh does', async () => {
  const hookKey = Symbol.for('business-os.request-metrics.v1')
  const saved = globalThis[hookKey]
  const registered = []
  globalThis[hookKey] = { rawD1Start: (statements, calls) => registered.push([statements, calls]) }
  try {
    const w = world()
    const counter = shadowCounter()
    counter.note(100, 2)
    await counter.flush(w)
    assert.deepEqual(registered, [[1, undefined]], 'one raw call registered by the flush')
    counter.note(100, 2)
    await counter.refreshUsage(w)
    assert.equal(registered.length, 2, 'the refresh registers its call too')
    await counter.flush(w)
    assert.equal(registered.length, 3)
    await shadowCounter().flush(w)
    assert.equal(registered.length, 3, 'a flush with nothing pending makes no call and registers none')
  } finally { globalThis[hookKey] = saved }
})

check('the flush is due by rows or by time, and never without room: 0 calls, 46 calls on Free, a flush already running', () => {
  let clock = DAY1
  const counter = shadowCounter(() => clock)
  counter.note(10, 1)
  assert.equal(counter.flushDue(FREE, 3), false, 'few rows, not yet 60 s')
  clock += FREE.governorFlushSeconds * 1000
  assert.equal(counter.flushDue(FREE, 3), true, 'by time')
  assert.equal(counter.flushDue(FREE, 0), false, 'a request with no D1 call of its own adds none')
  assert.equal(counter.flushDue(FREE, FREE.governorFlushMaxCalls), true, 'the 45th call still leaves room')
  assert.equal(counter.flushDue(FREE, FREE.governorFlushMaxCalls + 1), false, 'the 46th does not')
  const fresh = shadowCounter()
  fresh.note(FREE.governorFlushRows, 0)
  assert.equal(fresh.flushDue(FREE, 2), true, 'by rows')
})

check('a request at the call ceiling skips the flush through the seal listener and its rows survive for the next request', async () => {
  const w = world()
  const counter = shadowCounter()
  const queued = []
  counter.onSealed(sealedRequest(FREE.governorFlushRows + 5, 2, FREE.governorFlushMaxCalls + 1), { ...FREE_ENV, ...w }, (promise) => queued.push(promise))
  assert.equal(queued.length, 0)
  assert.equal(w.calls, 0)
  counter.onSealed(sealedRequest(10, 1, 4), { ...FREE_ENV, ...w }, (promise) => queued.push(promise))
  assert.equal(queued.length, 1, 'the next request carries it')
  await Promise.all(queued)
  assert.equal(w.used('d1_rows_read', '2026-12-01'), FREE.governorFlushRows + 15)
})

check('a failed flush is swallowed, keeps its delta, and the retry adds it once', async () => {
  const w = world()
  const logs = []
  const counter = shadowCounter(() => DAY1, { log: (message) => logs.push(message) })
  counter.note(500, 5)
  w.failNext = 1
  await counter.flush(w)
  assert.equal(logs.length, 1)
  assert.deepEqual(counter.pending(), { read: 500, written: 5 })
  assert.equal(w.rows().length, 0)
  await counter.flush(w)
  assert.equal(w.used('d1_rows_read', '2026-12-01'), 500)
  assert.equal(w.used('d1_rows_written', '2026-12-01'), 5)
})

check('the UTC rollover starts a new row and an isolate does not carry yesterday as today', async () => {
  const w = world()
  let clock = Date.parse('2026-12-01T23:59:59.999Z')
  const counter = shadowCounter(() => clock)
  counter.note(100, 1)
  await counter.flush(w)
  assert.equal(counter.usage().read, 100, 'the 100 counted rows; the flush itself read none')
  clock = Date.parse('2026-12-02T00:00:00.000Z')
  assert.equal(counter.usage(), null, 'a day-old memo is not today')
  counter.note(40, 1)
  await counter.flush(w)
  assert.equal(w.used('d1_rows_read', '2026-12-01'), 100)
  assert.equal(w.used('d1_rows_read', '2026-12-02'), 40, 'the new day starts from its own counted rows')
})

check('a runBackground job counts: its rows reach the pending count through the seal listener', async () => {
  const counter = shadowCounter()
  const remove = metrics.addSealListener(counter.onSealed)
  try {
    const hook = globalThis[Symbol.for(metrics.REQUEST_METRICS_HOOK_KEY)]
    await metrics.runBackground(undefined, 'cron-step', async () => { hook.d1Call(1, [{ rows_read: 321, rows_written: 4 }]) })
    assert.deepEqual(counter.pending(), { read: 321, written: 4 })
  } finally { remove() }
})

check('switch off, learned: no count, no flush, no statement, no zone refresh, whatever the request metrics say', async () => {
  const w = world()
  let clock = DAY1
  const sw = fakeSwitches(() => clock, 'off')
  const counter = counting.createGovernorCounter({ now: () => clock, switches: sw })
  assert.equal(await counter.followMode(FREE_ENV), 'off')
  const queued = []
  counter.onSealed(sealedRequest(FREE.governorFlushRows * 3, 50, 2), { ...FREE_ENV, ...w }, (promise) => queued.push(promise))
  assert.deepEqual(counter.pending(), { read: 0, written: 0 }, 'off counts nothing')
  assert.equal(counter.flushDue(FREE, 2), false, 'off never flushes')
  assert.equal(counter.refreshDue(FREE, 2), false, 'off never refreshes the zone memory')
  clock += 10 * 60_000
  assert.equal(await counter.followMode(FREE_ENV), 'off')
  assert.equal(queued.length, 0)
  assert.equal(w.calls, 0, 'zero statements')
  assert.equal(sw.reads, 0, 'an off isolate never asks the switch store for a read of its own')
  assert.deepEqual(w.rows(), [], 'zero quota_usage rows')
  const never = counting.createGovernorCounter({ now: () => clock, switches: { fresh: () => false, read: async () => { throw new Error('must not be asked') } } })
  assert.equal(await never.followMode(FREE_ENV), 'off')
  assert.equal(never.mode(), 'off')
})

check('the mode follows a flip in both directions within the switch memo time: off -> shadow -> off -> on, fake clock, no statement of the counter\'s own', async () => {
  let clock = DAY1
  const sw = fakeSwitches(() => clock, 'off', 15_000)
  const counter = counting.createGovernorCounter({ now: () => clock, switches: sw })
  assert.equal(await counter.followMode(FREE_ENV), 'off')
  sw.state = 'shadow'
  clock += 14_000
  assert.equal(await counter.followMode(FREE_ENV), 'off', 'inside the memo time the old answer stands')
  sw.consult()
  assert.equal(await counter.followMode(FREE_ENV), 'shadow', 'some other feature refreshed the memo: the flip arrives with it, and the read cost no statement')
  assert.equal(sw.reads, 0)
  counter.note(10, 1)
  assert.deepEqual(counter.pending(), { read: 10, written: 1 })
  sw.state = 'off'
  clock += 16_000
  assert.equal(await counter.followMode(FREE_ENV), 'shadow', 'a stale memo is NOT refreshed before the route: the mode last learned serves this request')
  assert.equal(sw.reads, 0, 'no statement before the route')
  assert.equal(counter.modeRefreshDue(FREE, 2), true, 'an isolate that is counting refreshes it after the route')
  assert.equal(counter.modeRefreshDue(FREE, 0), false, 'never on a request that made no D1 call')
  assert.equal(counter.modeRefreshDue(FREE, FREE.governorFlushMaxCalls + 1), false, 'never without call room')
  await counter.refreshMode(FREE_ENV)
  assert.equal(counter.mode(), 'off', 'the refresh follows the flip to off')
  assert.equal(sw.reads, 1)
  assert.equal(counter.modeRefreshDue(FREE, 2), false, 'off never refreshes')
  const failing = counting.createGovernorCounter({ now: () => clock, switches: { fresh: () => false, read: async () => { throw new Error('d1 down') } }, startMode: 'shadow', log: () => {} })
  await failing.refreshMode(FREE_ENV)
  assert.equal(failing.mode(), 'shadow', 'a failed refresh keeps the mode and never throws')
  counter.note(99, 9)
  assert.deepEqual(counter.pending(), { read: 0, written: 0 }, 'learning off drops what was pending, and rows met while the switch reads off are not counted')
  clock += 2 * FREE.governorFlushSeconds * 1000
  assert.equal(counter.flushDue(FREE, 2), false, 'rows counted before the flip are not flushed once the switch reads off: off runs no statement')
  sw.state = 'on'
  sw.consult()
  assert.equal(await counter.followMode(FREE_ENV), 'on')
  counter.note(5, 0)
  assert.deepEqual(counter.pending(), { read: 5, written: 0 }, 'only what was met after the flip back on')
  const sticky = counting.createGovernorCounter({ now: () => clock, switches: fakeSwitches(() => clock, 'shadow', 15_000) })
  assert.equal(await sticky.followMode(FREE_ENV), 'shadow')
  clock += 60_000
  sticky.note(1, 1)
  assert.deepEqual(sticky.pending(), { read: 1, written: 1 }, 'between two follows a stale memo keeps the mode last learned')
})

check('zone memory: refreshed on a request that made a D1 call, at most once per refresh period, one statement, never beside a flush that landed meanwhile', async () => {
  const w = world()
  let clock = DAY1
  const counter = shadowCounter(() => clock)
  assert.equal(counter.refreshDue(FREE, 0), false, 'a request with no D1 call of its own adds none')
  assert.equal(counter.refreshDue(FREE, FREE.governorFlushMaxCalls + 1), false, 'no room under the call ceiling')
  assert.equal(counter.refreshDue(FREE, 2), true, 'nothing learned yet')
  await counter.refreshUsage(w)
  assert.equal(w.calls, 1)
  assert.equal(counter.refreshDue(FREE, 2), false, 'fresh for the refresh period')
  clock += FREE.governorZoneRefreshSeconds * 1000
  assert.equal(counter.refreshDue(FREE, 2), true)
  const racing = shadowCounter(() => clock)
  racing.note(500, 5)
  const pending = racing.refreshUsage(w)
  await racing.flush(w)
  await pending
  assert.equal(racing.usage().read, 500, 'the refresh that began before the flush is dropped; the flush figure stands')
})

check('the governor reading of an isolate follows today\'s memo plus its pending rows', async () => {
  const w = world()
  const counter = shadowCounter()
  assert.equal(counter.reading(FREE_ENV), null)
  counter.note(4_300_000, 10)
  await counter.flush(w)
  assert.equal(counter.reading(FREE_ENV).zone, 'red')
})

// A request through the REAL requestMetricsMiddleware (no recorder): the middleware seals it and notifies the listener after its store has ended.
async function throughRealMiddleware(counter, env, calls, { waits = [], rows = 30_000, method = 'GET', template = '/api/probe' } = {}) {
  const hook = globalThis[Symbol.for('business-os.request-metrics.v1')]
  const remove = metrics.addSealListener(counter.onSealed)
  const store = new Map()
  const c = {
    env, executionCtx: { waitUntil: (promise) => waits.push(promise) },
    req: { method, routePath: template, query: () => ({}) }, res: new Response('ok'),
    get: (key) => store.get(key), set: (key, value) => { store.set(key, value) }, header() {},
  }
  try {
    await metrics.createRequestMetricsMiddleware()(c, async () => { for (let i = 0; i < calls; i += 1) { hook.d1Start(1); hook.d1Call(1, [{ rows_read: rows, rows_written: 1 }]) } })
    await Promise.all(waits)
  } finally { remove() }
  return store.get('requestMetrics')
}

check('T1 the flush a request seal starts is added to that request\'s invocation call count, through the real metrics middleware (no recorder)', async () => {
  const w = world()
  const counter = shadowCounter()
  const acc = await throughRealMiddleware(counter, { ...FREE_ENV, DB: w.DB }, 1)
  assert.equal(w.calls, 1, 'the flush ran')
  assert.equal(acc.invocation.attemptedCalls, 2, 'the request\'s own call plus the flush')
  assert.equal(acc.invocation.attemptedStatements, 2)
})

check('T2 an isolate that learned shadow stops flushing within one memo period of the switch going off, when it serves only requests the admission middleware never sees', async () => {
  let clock = DAY1
  const w = world()
  const sw = fakeSwitches(() => clock, 'shadow', 15_000)
  const counter = counting.createGovernorCounter({ now: () => clock, switches: sw, startMode: 'shadow' })
  const env = { ...FREE_ENV, DB: w.DB }
  await throughRealMiddleware(counter, env, 1, { rows: 100 })
  assert.equal(w.calls, 0, 'rows are pending but not yet due')
  clock += FREE.governorFlushSeconds * 1000
  sw.consult()
  await throughRealMiddleware(counter, env, 1, { rows: 100 })
  assert.equal(w.calls, 1, 'while the switch reads shadow the isolate flushes')
  sw.state = 'off'
  clock += FREE.governorFlushSeconds * 1000
  const acc = await throughRealMiddleware(counter, env, 1, { rows: 100 })
  assert.equal(sw.reads, 1, 'the stale memo was refreshed once, before the flush')
  assert.equal(counter.mode(), 'off')
  assert.equal(w.calls, 1, 'the flush did not run: the mode learned is off')
  assert.deepEqual(counter.pending(), { read: 0, written: 0 }, 'what was pending is dropped')
  assert.equal(acc.invocation.attemptedCalls, 2, 'the mode read is added to the request\'s call count')
  clock += 10 * FREE.governorFlushSeconds * 1000
  for (let i = 0; i < 3; i += 1) await throughRealMiddleware(counter, env, 1, { rows: 100 })
  assert.equal(w.calls, 1, 'no further statement, ever')
})

check('U1 the switch goes off while storefront-style requests keep the memo fresh (another feature consulted it): the next seal learns off from the fresh memo, drops pending and flushes nothing', async () => {
  let clock = DAY1
  const w = world()
  const sw = fakeSwitches(() => clock, 'shadow', 15_000)
  const counter = counting.createGovernorCounter({ now: () => clock, switches: sw, startMode: 'shadow' })
  const env = { ...FREE_ENV, DB: w.DB }
  await throughRealMiddleware(counter, env, 1, { rows: 100 })
  assert.deepEqual(counter.pending(), { read: 100, written: 1 })
  clock += FREE.governorFlushSeconds * 1000
  sw.state = 'off'
  sw.consult()
  assert.equal(sw.fresh(), true, 'the memo is fresh and says off, as after a storefront read')
  const acc = await throughRealMiddleware(counter, env, 1, { rows: 100 })
  assert.equal(counter.mode(), 'off', 'learned from the fresh memo')
  assert.equal(w.calls, 0, 'no flush')
  assert.equal(sw.reads, 0, 'and no statement of the counter\'s own')
  assert.deepEqual(counter.pending(), { read: 0, written: 0 })
  assert.equal(acc.invocation.attemptedCalls, 1, 'nothing was added to the request\'s call count')
  for (let i = 0; i < 3; i += 1) { clock += FREE.governorFlushSeconds * 1000; sw.consult(); await throughRealMiddleware(counter, env, 1, { rows: 100 }) }
  assert.equal(w.calls, 0, 'only sealed requests from then on: still nothing')
})

check('U3 while another mode read is in flight the seal skips its flush and counts no call (rows stay pending); once it has landed the next seal flushes both deltas; a fresh memo adds no call either', async () => {
  const clock = () => DAY1
  const w = world()
  let release = () => {}
  const inflight = new Promise((resolve) => { release = resolve })
  let stale = true
  const switches = { fresh: () => !stale, read: async () => { await inflight; return { state: 'shadow', readable: true } } }
  const counter = counting.createGovernorCounter({ now: clock, switches, startMode: 'shadow' })
  const env = { ...FREE_ENV, DB: w.DB }
  const refresh = counter.refreshMode(env)
  const first = await throughRealMiddleware(counter, env, 1)
  assert.equal(w.calls, 0, 'no flush on the old mode while a mode read is in flight')
  assert.equal(first.invocation.attemptedCalls, 1, 'and no call counted for a read that this seal did not make')
  assert.deepEqual(counter.pending(), { read: 30_000, written: 1 }, 'the rows wait for the next seal')
  release()
  await refresh
  stale = false
  const second = await throughRealMiddleware(counter, env, 1)
  assert.equal(w.calls, 1, 'one flush')
  assert.equal(second.invocation.attemptedCalls, 2, 'the request\'s own call plus the flush; the fresh memo cost no statement')
  assert.equal(w.used('d1_rows_read', '2026-12-01'), 60_000, 'both deltas in it')
})

check('U4 a flush that fails after the isolate learned off does not put its rows back; one that fails while the mode is still counting does', async () => {
  let clock = DAY1
  let fail = () => {}
  const failing = new Promise((_, reject) => { fail = () => reject(new Error('D1_ERROR: synthetic')) })
  failing.catch(() => {})
  const db = { PLAN_TIER: 'free', DB: { prepare: () => ({ bind: () => ({ all: () => failing }) }) } }
  const sw = fakeSwitches(() => clock, 'shadow', 15_000)
  const counter = counting.createGovernorCounter({ now: () => clock, switches: sw, startMode: 'shadow', log: () => {} })
  counter.note(900, 9)
  const flushing = counter.flush(db)
  assert.deepEqual(counter.pending(), { read: 0, written: 0 }, 'the delta is in flight')
  sw.state = 'off'
  clock += 16_000
  await counter.refreshMode(FREE_ENV)
  assert.equal(counter.mode(), 'off')
  fail()
  await flushing
  assert.deepEqual(counter.pending(), { read: 0, written: 0 }, 'nothing restored into an isolate at off')
  const w = world()
  const still = shadowCounter(() => clock, { log: () => {} })
  still.note(900, 9)
  w.failNext = 1
  await still.flush(w)
  assert.deepEqual(still.pending(), { read: 900, written: 9 }, 'a counting isolate keeps the delta for the retry')
})

check('T3 a flush, a zone refresh or a mode refresh that never finished (its invocation was torn down) stops blocking after the hold time', async () => {
  let clock = DAY1
  const never = new Promise(() => {})
  const stuckDb = { PLAN_TIER: 'free', DB: { prepare: () => ({ bind: () => ({ all: () => never }) }) } }
  const counter = counting.createGovernorCounter({ now: () => clock, switches: fakeSwitches(() => clock), startMode: 'shadow' })
  counter.note(100, 1)
  void counter.flush(stuckDb)
  clock += 1000
  counter.note(100, 1)
  assert.equal(counter.flushDue(FREE, 2), false, 'a flush in flight blocks another')
  clock += (FREE.governorHoldSeconds + FREE.governorFlushSeconds) * 1000
  counter.note(100, 1)
  assert.equal(counter.flushDue(FREE, 2), true, 'after the hold time the stuck flush counts as gone')
  void counter.refreshUsage(stuckDb)
  assert.equal(counter.refreshDue(FREE, 2), false, 'a zone read in flight blocks another')
  clock += FREE.governorHoldSeconds * 1000
  assert.equal(counter.refreshDue(FREE, 2), true)
  const stale = counting.createGovernorCounter({ now: () => clock, switches: { fresh: () => false, read: () => never }, startMode: 'shadow' })
  void stale.refreshMode(FREE_ENV)
  assert.equal(stale.modeRefreshDue(FREE, 2), false, 'a mode read in flight blocks another')
  clock += FREE.governorHoldSeconds * 1000
  assert.equal(stale.modeRefreshDue(FREE, 2), true)
})

check('U2 a switch read that fails the way the real store fails (all off, readable false, no throw) keeps the mode last learned and what is pending; a throwing read does too', async () => {
  let clock = DAY1
  const sw = fakeSwitches(() => clock, 'shadow', 15_000)
  const counter = counting.createGovernorCounter({ now: () => clock, switches: sw, startMode: 'shadow', log: () => {} })
  counter.note(700, 7)
  sw.broken = true
  clock += 16_000
  await counter.refreshMode(FREE_ENV)
  assert.equal(sw.reads, 1, 'the store was asked once and answered unreadable')
  assert.equal(sw.learned, 'off', 'the answer was all off')
  assert.equal(counter.mode(), 'shadow', 'an unreadable answer is not learned')
  assert.deepEqual(counter.pending(), { read: 700, written: 7 }, 'and nothing pending is dropped')
  assert.equal(sw.fresh(), false, 'the store does not call an unreadable memo fresh')
  assert.equal(await counter.followMode(FREE_ENV), 'shadow', 'followMode on a time-fresh but unreadable memo keeps the mode')
  assert.deepEqual(counter.pending(), { read: 700, written: 7 })
  clock += 16_000
  sw.broken = false
  await counter.refreshMode(FREE_ENV)
  assert.equal(counter.mode(), 'shadow', 'a readable shadow answer after the failure')
  sw.state = 'off'
  clock += 16_000
  await counter.refreshMode(FREE_ENV)
  assert.equal(counter.mode(), 'off', 'a readable off is still obeyed')
  const throwing = counting.createGovernorCounter({ now: () => clock, switches: { fresh: () => true, read: async () => { throw new Error('d1 down') } }, startMode: 'shadow', log: () => {} })
  throwing.note(5, 1)
  await throwing.followMode(FREE_ENV)
  await throwing.refreshMode(FREE_ENV)
  assert.equal(throwing.mode(), 'shadow')
  assert.deepEqual(throwing.pending(), { read: 5, written: 1 })
  // The counter's own adapter to the real store: the store's memo header is null for an unreadable memo, and is what tells the two answers apart.
  const storeState = { state: 'off', header: null }
  const adapted = load('lib/readBudgetCount.ts', { './requestMetrics': unlisted, './planTier': planTier, './readBudget': readBudget, './readSwitches': { readSwitchState: async () => ({ state: storeState.state }), switchHeaderValue: () => storeState.header } }, process.env.READ_BUDGET_COUNT_SOURCE)
  const viaStore = adapted.createGovernorCounter({ now: () => clock, startMode: 'shadow', log: () => {} })
  viaStore.note(9, 1)
  await viaStore.refreshMode(FREE_ENV)
  assert.equal(viaStore.mode(), 'shadow', 'the real store answered all off with no readable memo behind it: not learned')
  assert.deepEqual(viaStore.pending(), { read: 9, written: 1 })
  storeState.header = 'e=1;probe=0'
  await viaStore.refreshMode(FREE_ENV)
  assert.equal(viaStore.mode(), 'off', 'the same answer from a readable memo is the owner\'s word')
})

const PAID_ENV = { PLAN_TIER: 'paid' }
// One Worker copy from its first request: it has read no switch yet, every request follows the mode (as the admission middleware does), then seals.
async function workerCopy(requests, gapSeconds, state = 'shadow') {
  const w = world()
  let clock = DAY1
  const sw = fakeSwitches(() => clock, state, 5000)
  sw.learned = null
  sw.readAt = -Infinity
  const counter = counting.createGovernorCounter({ now: () => clock, switches: sw })
  for (const rows of requests) {
    await counter.followMode(PAID_ENV)
    sw.consult()
    clock += 400
    const queued = []
    counter.onSealed(sealedRequest(rows, 0, 5), { ...PAID_ENV, DB: w.DB }, (p) => queued.push(p))
    await Promise.all(queued)
    clock += gapSeconds * 1000
  }
  return { w, sw, counter, kept: Number(w.used('d1_rows_read', '2026-12-01') || 0), total: requests.reduce((a, b) => a + b, 0) }
}

check('a new Worker copy counts from its first request: the four traffic patterns are counted in full', async () => {
  for (const [requests, gap] of [
    [[24000], 1],
    [[24000, 24000, 9000], 2],
    [[9000, 5000, 5000], 15],
    [[24000, 900, 900, 9000, 900, 200, 9000, 900, 900, 200], 20],
  ]) {
    const { kept, counter, total } = await workerCopy(requests, gap)
    assert.equal(kept + counter.pending().read, total, `kept in the table or still pending: ${requests}`)
    assert.ok(total - kept < planTier.PLAN_LIMITS_BY_TIER.paid.governorFlushRows, `${requests}: only a rest below the flush size may wait, lost ${total - kept}`)
  }
  const one = await workerCopy([24000], 1)
  assert.equal(one.kept, 24000, 'one opening, then the copy ends')
})

check('switch off: a new copy asks the switch once, drops what it kept, writes nothing and never asks again', async () => {
  const { w, sw, counter } = await workerCopy([24000, 900, 900, 9000, 900, 200, 9000, 900, 900, 200], 20, 'off')
  assert.equal(w.calls, 0)
  assert.deepEqual(w.rows(), [])
  assert.deepEqual(counter.pending(), { read: 0, written: 0 })
  assert.equal(sw.reads, 0, 'the fresh memo answered: no statement of the counter\'s own')
  let clock = DAY1
  const w2 = world()
  const cold = fakeSwitches(() => clock, 'off', 5000)
  cold.readAt = -Infinity
  const alone = counting.createGovernorCounter({ now: () => clock, switches: cold })
  const queued = []
  for (let i = 0; i < 4; i += 1) {
    alone.onSealed(sealedRequest(24000, 0, 5), { ...PAID_ENV, DB: w2.DB }, (p) => queued.push(p))
    await Promise.all(queued)
    clock += 90_000
  }
  assert.equal(cold.reads, 1, 'one read of the switch, then off is known')
  assert.equal(w2.calls, 0)
  assert.deepEqual(alone.pending(), { read: 0, written: 0 })
})

check('a new copy whose switch cannot be read keeps the rows and writes nothing until it has learned it', async () => {
  let clock = DAY1
  const w = world()
  const sw = fakeSwitches(() => clock, 'shadow', 5000)
  sw.readAt = -Infinity
  sw.broken = true
  const counter = counting.createGovernorCounter({ now: () => clock, switches: sw, log: () => {} })
  const queued = []
  counter.onSealed(sealedRequest(24000, 0, 5), { ...PAID_ENV, DB: w.DB }, (p) => queued.push(p))
  await Promise.all(queued)
  assert.equal(w.calls, 0)
  assert.equal(counter.pending().read, 24000)
  sw.broken = false
  clock += 90_000
  counter.onSealed(sealedRequest(10, 0, 5), { ...PAID_ENV, DB: w.DB }, (p) => queued.push(p))
  await Promise.all(queued)
  assert.equal(w.used('d1_rows_read', '2026-12-01'), 24010)
})

// A timed job runs through the real runBackground: no waitUntil, the flush is awaited there.
async function runJob(counter, env, rowsRead, rowsWritten, { fail = false } = {}) {
  const hook = globalThis[Symbol.for(metrics.REQUEST_METRICS_HOOK_KEY)]
  const remove = metrics.addSealListener(counter.onSealed)
  try {
    return await metrics.runBackground(env, 'cron:test', async () => {
      hook.d1Start(1)
      hook.d1Call(1, [{ rows_read: rowsRead, rows_written: rowsWritten }])
      if (fail) throw new Error('job failed')
      return 'done'
    })
  } finally { remove() }
}

check('a timed job\'s rows arrive before the job returns; a small job waits; a failing job still counts and keeps its error', async () => {
  const w = world()
  const counter = shadowCounter()
  const env = { ...PAID_ENV, DB: w.DB }
  assert.equal(await runJob(counter, env, 1234, 0), 'done')
  assert.equal(w.used('d1_rows_read', '2026-12-01'), 1234, 'awaited, not left for a request that may never come')
  await runJob(counter, env, 99, 0)
  assert.equal(w.calls, 1, 'under 100 rows and nothing written: no flush of its own')
  await runJob(counter, env, 0, 3)
  assert.equal(w.used('d1_rows_written', '2026-12-01'), 3 + 2, 'a job that wrote flushes (with the 2 rows the first flush wrote)')
  await assert.rejects(runJob(counter, env, 500, 0, { fail: true }), /job failed/)
  assert.equal(w.used('d1_rows_read', '2026-12-01'), 1234 + 99 + 500)
})

check('a timed job whose flush fails is not broken by it and keeps the count', async () => {
  const w = world()
  const counter = shadowCounter(() => DAY1, { log: () => {} })
  w.failNext = 1
  assert.equal(await runJob(counter, { ...PAID_ENV, DB: w.DB }, 500, 0), 'done')
  assert.equal(counter.pending().read, 500)
})

const routeRows = (w) => Object.fromEntries(w.rows().filter((r) => /^(rows|heavy)_route:/.test(r.resource)).map((r) => [r.resource, r.used]))

check('a request of 5,000 rows or more adds them to its route; above the heavy mark it is counted; smaller ones add nothing', async () => {
  const w = world()
  const counter = shadowCounter()
  const env = { ...PAID_ENV, DB: w.DB }
  for (const rows of [4_999, 5_000, 100_000, 100_001]) await throughRealMiddleware(counter, env, 1, { rows, template: '/api/products/:id' })
  await throughRealMiddleware(counter, env, 1, { rows: 200_000, method: 'POST', template: '/api/sales' })
  assert.deepEqual(routeRows(w), {
    'rows_route:GET /api/products/:id': 5_000 + 100_000 + 100_001,
    'heavy_route:GET /api/products/:id': 1,
    'rows_route:POST /api/sales': 200_000,
    'heavy_route:POST /api/sales': 1,
  })
  assert.equal(w.calls, 5, 'one statement per request (its one written row brings the first to the flush size); the route rows are more VALUES rows of the same upsert')
})

check('an address no route is registered for adds no row, and neither does a switch that is off', async () => {
  const w = world()
  const counter = shadowCounter()
  const env = { ...PAID_ENV, DB: w.DB }
  await throughRealMiddleware(counter, env, 1, { rows: 200_000, template: '/api/*' })
  await throughRealMiddleware(counter, env, 1, { rows: 200_000, template: '' })
  assert.deepEqual(routeRows(w), {})
  const off = counting.createGovernorCounter({ now: () => DAY1, switches: fakeSwitches(() => DAY1, 'off') })
  await off.followMode(env)
  const w2 = world()
  await throughRealMiddleware(off, { ...env, DB: w2.DB }, 1, { rows: 200_000 })
  assert.equal(w2.calls, 0)
})

check('at most 12 routes go in one flush, the rest waits for the next one, and a failed flush keeps them all', async () => {
  const w = world()
  const counter = shadowCounter(() => DAY1, { log: () => {} })
  const env = { ...PAID_ENV, DB: w.DB }
  for (let i = 0; i < 15; i += 1) {
    const acc = sealedRequest(6_000, 0)
    acc.route = `GET /api/r${i}`
    counter.onSealed(acc, env)
  }
  w.failNext = 1
  await counter.flush(w)
  assert.deepEqual(routeRows(w), {})
  await counter.flush(w)
  assert.equal(Object.keys(routeRows(w)).length, 12, 'twelve routes in one statement')
  counter.note(1, 0)
  await counter.flush(w)
  assert.equal(Object.keys(routeRows(w)).length, 15, 'the other three with the next one')
  assert.equal(routeRows(w)['rows_route:GET /api/r0'], 6_000)
})

check('a timed job\'s rows are kept under its job name, and it is never a heavy request (the nightly backup reads everything)', async () => {
  const w = world()
  const counter = shadowCounter()
  await runJob(counter, { ...PAID_ENV, DB: w.DB }, 150_000, 0)
  assert.deepEqual(routeRows(w), { 'rows_route:BG bg:cron:test': 150_000 })
})

;(async () => {
  let passed = 0
  for (const { name, fn } of tests) {
    try { await fn(); passed += 1; console.log(`ok - ${name}`) } catch (error) { console.error(`FAIL - ${name}\n${error && error.stack || error}`); process.exitCode = 1 }
  }
  console.log(`${passed}/${tests.length} passed`)
})()
