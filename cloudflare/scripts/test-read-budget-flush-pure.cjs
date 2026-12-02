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
const counting = load('lib/readBudgetCount.ts', { './requestMetrics': metrics, './planTier': planTier, './readBudget': readBudget }, process.env.READ_BUDGET_COUNT_SOURCE)
const FREE_ENV = { PLAN_TIER: 'free' }
const FREE = planTier.PLAN_LIMITS_BY_TIER.free

function world() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec('CREATE TABLE quota_usage (resource TEXT NOT NULL, window_key TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, updated_at TEXT, PRIMARY KEY (resource, window_key))')
  sqlite.exec('CREATE TABLE system_flags (key TEXT PRIMARY KEY, value TEXT)')
  const fake = { calls: 0, failNext: 0, statements: [] }
  fake.DB = {
    prepare(sql) { return { bind: (...values) => ({ sql, values }) } },
    async batch(statements) {
      fake.calls += 1
      if (fake.failNext > 0) { fake.failNext -= 1; throw new Error('D1_ERROR: synthetic') }
      return statements.map(({ sql, values }) => {
        fake.statements.push(sql)
        const results = sqlite.prepare(sql).all(...values)
        return { results, meta: { rows_read: sql.startsWith('SELECT') ? 1 : 0, rows_written: sql.startsWith('INSERT') ? 2 : 0 } }
      })
    },
  }
  fake.used = (resource, day) => sqlite.prepare('SELECT used FROM quota_usage WHERE resource = ? AND window_key = ?').get(resource, day)?.used
  fake.rows = () => sqlite.prepare('SELECT resource, window_key, used FROM quota_usage ORDER BY 1, 2').all()
  fake.setFlag = (value) => sqlite.prepare('INSERT OR REPLACE INTO system_flags (key, value) VALUES (?, ?)').run('governor_mode', value)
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
  const counter = counting.createGovernorCounter({ now: () => DAY1 })
  counter.onSealed(sealedRequest(1000, 7, 1, 40), FREE_ENV)
  assert.deepEqual(counter.pending(), { read: 1000, written: 7 })
})

check('one upsert flush adds exactly the pending rows to today and returns the new totals; a second flush adds, never replaces', async () => {
  const w = world()
  const counter = counting.createGovernorCounter({ now: () => DAY1 })
  counter.note(25_000, 90)
  await counter.flush(w)
  assert.equal(w.used('d1_rows_read', '2026-12-01'), 25_000)
  assert.equal(w.used('d1_rows_written', '2026-12-01'), 90)
  assert.equal(w.calls, 1, 'one D1 call')
  assert.equal(w.statements.filter((sql) => sql.startsWith('INSERT')).length, 1, 'one upsert statement for both counters')
  counter.note(5, 1)
  await counter.flush(w)
  assert.equal(w.used('d1_rows_read', '2026-12-01'), 25_000 + 5 + 1, 'the 5 counted rows plus the one row the first flush read for the mode')
})

check('two isolates flushing at once lose nothing', async () => {
  const w = world()
  const a = counting.createGovernorCounter({ now: () => DAY1 })
  const b = counting.createGovernorCounter({ now: () => DAY1 })
  a.note(30_000, 10)
  b.note(7_000, 3)
  await Promise.all([a.flush(w), b.flush(w)])
  assert.equal(w.used('d1_rows_read', '2026-12-01'), 37_000)
  assert.equal(w.used('d1_rows_written', '2026-12-01'), 13)
  assert.ok(a.usage().read >= 30_000 && b.usage().read >= 7_000)
})

check('the flush is due by rows or by time, and never without room: 0 calls, 46 calls on Free, a flush already running', () => {
  let clock = DAY1
  const counter = counting.createGovernorCounter({ now: () => clock })
  counter.note(10, 1)
  assert.equal(counter.flushDue(FREE, 3), false, 'few rows, not yet 60 s')
  clock += FREE.governorFlushSeconds * 1000
  assert.equal(counter.flushDue(FREE, 3), true, 'by time')
  assert.equal(counter.flushDue(FREE, 0), false, 'a request with no D1 call of its own adds none')
  assert.equal(counter.flushDue(FREE, FREE.governorFlushMaxCalls), true, 'the 45th call still leaves room')
  assert.equal(counter.flushDue(FREE, FREE.governorFlushMaxCalls + 1), false, 'the 46th does not')
  const fresh = counting.createGovernorCounter({ now: () => DAY1 })
  fresh.note(FREE.governorFlushRows, 0)
  assert.equal(fresh.flushDue(FREE, 2), true, 'by rows')
})

check('a request at the call ceiling skips the flush through the seal listener and its rows survive for the next request', async () => {
  const w = world()
  const counter = counting.createGovernorCounter({ now: () => DAY1 })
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
  const counter = counting.createGovernorCounter({ now: () => DAY1, log: (message) => logs.push(message) })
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
  const counter = counting.createGovernorCounter({ now: () => clock })
  counter.note(100, 1)
  await counter.flush(w)
  assert.equal(counter.usage().read, 100 + 1, 'the 100 counted rows plus the mode row the flush read, still pending')
  clock = Date.parse('2026-12-02T00:00:00.000Z')
  assert.equal(counter.usage(), null, 'a day-old memo is not today')
  counter.note(40, 1)
  await counter.flush(w)
  assert.equal(w.used('d1_rows_read', '2026-12-01'), 100)
  assert.equal(w.used('d1_rows_read', '2026-12-02'), 40 + 1, 'the new day starts from its own counted rows (plus the previous flush cost)')
})

check('a runBackground job counts: its rows reach the pending count through the seal listener', async () => {
  const counter = counting.createGovernorCounter({ now: () => DAY1 })
  const remove = metrics.addSealListener(counter.onSealed)
  try {
    const hook = globalThis[Symbol.for(metrics.REQUEST_METRICS_HOOK_KEY)]
    await metrics.runBackground(undefined, 'cron-step', async () => { hook.d1Call(1, [{ rows_read: 321, rows_written: 4 }]) })
    assert.deepEqual(counter.pending(), { read: 321, written: 4 })
  } finally { remove() }
})

check('the stored mode is read by the flush: unset, junk and unreadable are observe; off stops counting and flushing; enforce is enforce', async () => {
  assert.equal(counting.parseGovernorMode(undefined), 'observe')
  assert.equal(counting.parseGovernorMode('ON'), 'observe')
  assert.equal(counting.parseGovernorMode('off'), 'off')
  assert.equal(counting.parseGovernorMode('enforce'), 'enforce')
  const w = world()
  const counter = counting.createGovernorCounter({ now: () => DAY1 })
  counter.note(10, 1)
  await counter.flush(w)
  assert.equal(counter.mode(), 'observe')
  w.setFlag('off')
  counter.note(10, 1)
  await counter.flush(w)
  assert.equal(counter.mode(), 'off')
  const pendingOff = counter.pending()
  counter.note(99, 9)
  assert.deepEqual(counter.pending(), pendingOff, 'off counts nothing')
  assert.equal(counter.flushDue(FREE, 2), false, 'off never flushes')
  const callsOff = w.calls
  await counter.flush(w)
  w.setFlag('enforce')
  counter.reset()
  counter.note(5, 1)
  await counter.flush(w)
  assert.equal(counter.mode(), 'enforce')
  assert.ok(w.calls > callsOff)
})

check('the governor reading of an isolate follows today\'s memo plus its pending rows', async () => {
  const w = world()
  const counter = counting.createGovernorCounter({ now: () => DAY1 })
  assert.equal(counter.reading(FREE_ENV), null)
  counter.note(4_300_000, 10)
  await counter.flush(w)
  assert.equal(counter.reading(FREE_ENV).zone, 'red')
})

;(async () => {
  let passed = 0
  for (const { name, fn } of tests) {
    try { await fn(); passed += 1; console.log(`ok - ${name}`) } catch (error) { console.error(`FAIL - ${name}\n${error && error.stack || error}`); process.exitCode = 1 }
  }
  console.log(`${passed}/${tests.length} passed`)
})()
