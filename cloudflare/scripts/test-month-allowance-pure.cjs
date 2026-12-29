'use strict'
// The month of a shop whose database is Turso (lib/readBudget.ts readMonth, lib/readBudgetCount.ts, lib/readBudgetAdmission.ts, lib/systemAlarm.ts alarmForMonth):
// at the free plan's monthly limit that database refuses everything, reading too, so big reports pause from 85% and everything but selling from 95%, until the 1st.
// Real modules, real middleware on a Hono app, a migrated in-memory chain, a clock of its own; fetch is replaced, so no message leaves this file.
// Run (from cloudflare/): node scripts/test-month-allowance-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
const { Hono } = require('hono')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const SRC = path.join(__dirname, '..', 'src')
let clock = Date.parse('2027-01-20T10:30:00Z')
Date.now = () => clock
const sent = []
globalThis.fetch = async (url, init) => { assert.ok(String(url).startsWith('https://api.telegram.org/bot')); sent.push(JSON.parse(init.body)); return new Response('{"ok":true}') }
const rawDb = openDb(loadAll())
const dbShim = { prepare(sql) { const stmt = rawDb.prepare(sql); return { get: async (p) => stmt.get(p), all: async (p) => stmt.all(p) || [], run: async (p) => ({ changes: stmt.run(p).meta?.changes ?? 0 }) } } }
const asked = []
const DB = { prepare: (sql) => ({ bind: (...values) => ({ all: async () => { asked.push(sql); await new Promise((resolve) => setTimeout(resolve, 2)); return { results: rawDb.db.prepare(sql).all(...values), meta: { rows_read: 0, rows_written: 0 } } } }) }) }

const at = (file) => path.normalize(path.join(SRC, file))
const resolveTs = (base) => { for (const c of [base, `${base}.ts`, path.join(base, 'index.ts')]) if (fs.existsSync(c) && fs.statSync(c).isFile()) return c; return base }
let governor = 'shadow', flips = 1, unreadable = false
let user = { id: 1 }
const stubs = new Map([
  [at('lib/db.ts'), { getDb: () => dbShim }],
  [at('lib/auth.ts'), { getSessionUser: async () => user }],
  [at('lib/readSwitches.ts'), { readSwitchState: async () => (unreadable ? { state: 'off', epoch: 0 } : { state: governor, epoch: flips }), switchHeaderValue: () => (unreadable ? null : 'x') }],
])
const compiled = new Map()
function load(file) {
  const key = path.normalize(file)
  if (stubs.has(key)) return stubs.get(key)
  if (compiled.has(key)) return compiled.get(key).exports
  const mod = { exports: {} }
  compiled.set(key, mod)
  const own = Module.createRequire(key)
  new Function('exports', 'require', 'module', ts.transpileModule(fs.readFileSync(key, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: key }).outputText)(
    mod.exports, (r) => (r.startsWith('.') ? load(resolveTs(path.resolve(path.dirname(key), r))) : own(r)), mod)
  return mod.exports
}
const { governorCounter } = load(at('lib/readBudgetCount.ts'))
const { readBudgetAdmission, governorAllowsBackground } = load(at('lib/readBudgetAdmission.ts'))
const alarms = load(at('lib/systemAlarm.ts'))
const app = new Hono()
app.use('/api/*', readBudgetAdmission)
app.all('/api/*', (c) => c.json({ served: true }))

const TURSO = { PLAN_TIER: 'paid', DB_BACKEND: 'libsql', DB, TELEGRAM_BOT_TOKEN: 'PLACEHOLDER-TOKEN-NOT-A-REAL-BOT' }
const D1 = { ...TURSO, DB_BACKEND: undefined }
const put = (resource, day, used) => rawDb.prepare('INSERT INTO quota_usage (resource, window_key, used) VALUES (@r, @d, @u)').run({ r: resource, d: day, u: used })
const flagRow = (value) => rawDb.prepare("INSERT INTO system_flags (key, value) VALUES ('database_month', @value) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run({ value: typeof value === 'string' ? value : JSON.stringify(value) })
const FULL = { rows_read: 500_000_000, rows_written: 10_000_000 }
/** `percent` of the month used, no margin and no starting figure: half of it earlier in the month, half today. */
function used(percent, what = 'rows_read') {
  rawDb.exec("DELETE FROM quota_usage; DELETE FROM system_flags WHERE key = 'database_month'")
  flagRow({ marginPercent: 0 })
  const half = (FULL[what] * percent) / 200
  put(`d1_${what}`, '2027-01-07', half); put(`d1_${what}`, '2027-01-20', half)
  put('d1_rows_read', '2026-12-31', 9e9) // the month before counts for nothing
  put('d1_rows_read', '2027-01-01', 0) // counted from the first day on
  newIsolate()
}
function newIsolate() { governorCounter.reset(); alarms.resetSystemAlarmMemory(); asked.length = 0 }
const waits = []
const ctx = { waitUntil: (promise) => waits.push(promise), passThroughOnException() {} }
const ask = async (method, url, env = TURSO) => { const r = await app.request(url, { method }, env, ctx); return { status: r.status, body: await r.json(), retry: r.headers.get('Retry-After') } }

// What each act asks of the server, reads first: a form that cannot read cannot save. Each address stands in the page file beside it, which is checked too.
const DAY = 'startDate=2027-01-20&endDate=2027-01-20'
const ACTS = {
  'sign in, also on a new phone': [['POST', '/api/auth/login', 'authTransport.ts', '/api/auth/login'], ['GET', '/api/auth/bootstrap', 'appBootstrapTransport.ts', '/api/auth/bootstrap'], ['GET', '/api/sync/owner', 'http.ts', '/api/sync/owner'],
    ['GET', '/api/auth/devices/pending', 'deviceAdminTransport.ts', '/api/auth/devices/pending'], ['POST', '/api/auth/devices/4/approve', 'deviceAdminTransport.ts', '/approve'], ['POST', '/api/auth/devices/4/approve-replacing', 'deviceAdminTransport.ts', '/approve-replacing'],
    ['POST', '/api/auth/devices/4/reject', 'deviceAdminTransport.ts', '/reject'], ['GET', '/api/users', 'userAdminTransport.ts', '/api/users'], ['GET', '/api/users/password-reset-requests', 'userAdminTransport.ts', '/api/users/password-reset-requests'],
    ['POST', '/api/users/4/reset-password', 'userAdminTransport.ts', '/reset-password']],
  'open the till and find a product': [['GET', '/api/settings', 'settingsTransport.ts', '/api/settings'], ['GET', '/api/branches', 'branchTransport.ts', '/api/branches'], ['GET', '/api/products/bootstrap', 'productReadTransport.ts', '/api/products/bootstrap'],
    ['GET', '/api/products/filters', 'productReadTransport.ts', '/api/products/filters'], ['GET', '/api/products/search', 'productReadTransport.ts', '/api/products/search'], ['GET', '/api/products/search-index?page=0', 'productSearchIndex.ts', '/api/products/search-index'],
    ['GET', '/api/promotions/rules/active', 'promotionsTransport.ts', '/api/promotions/rules/active'], ['GET', '/api/batches/damaged-lots?productId=5', 'damagedLotsTransport.ts', '/api/batches/damaged-lots?'], ['GET', '/api/batches?productId=5&branchId=3&onlyAvailable=1', 'batchesTransport.ts', '/api/batches?']],
  'sell, to a customer, by a courier': [['GET', '/api/customers', 'contactReadTransport.ts', '/api/customers'], ['GET', '/api/delivery-contacts', 'contactReadTransport.ts', '/api/delivery-contacts'], ['GET', '/api/sales/delivery-options', 'salesTransport.ts', '/api/sales/delivery-options'],
    ['POST', '/api/sales', 'salesTransport.ts', '/api/sales'], ['POST', '/api/sales/5/items', 'salesTransport.ts', '/items'], ['POST', '/api/sales/5/amendments', 'salesTransport.ts', '/amendments'], ['POST', '/api/settings', 'settingsTransport.ts', '/api/settings']],
  'find a sale, take its payment, change its status': [['GET', `/api/sales?${DAY}&page=1`, 'salesTransport.ts', '/api/sales'], ['GET', '/api/sales?status=awaiting_payment&startDate=2026-10-01&endDate=2027-01-20', 'salesTransport.ts', '/api/sales'],
    ['GET', '/api/sales?id=5&limit=2', 'salesTransport.ts', '/api/sales?id='], ['PATCH', '/api/sales/5/status', 'salesTransport.ts', '/status'], ['POST', '/api/sales/bulk-status', 'salesTransport.ts', '/api/sales/bulk-status']],
  'take a return or an exchange': [['GET', `/api/returns?${DAY}`, 'returnsReadTransport.ts', '/api/returns'], ['GET', '/api/returns/receipt-lookup?query=1001', 'returnsReadTransport.ts', '/api/returns/receipt-lookup'], ['GET', '/api/returns?saleId=77', 'returnsReadTransport.ts', '/api/returns'],
    ['GET', '/api/returns/capabilities', 'returnsTransport.ts', '/api/returns/capabilities'], ['GET', '/api/returns/reason-presets', 'returnsReadTransport.ts', '/api/returns/reason-presets'], ['GET', '/api/batches?productId=5&branchId=2', 'batchesTransport.ts', '/api/batches?'],
    ['POST', '/api/returns/quote', 'returnsTransport.ts', '/api/returns/quote'], ['POST', '/api/returns', 'returnsTransport.ts', '/api/returns']],
  'open and close a shift': [['GET', '/api/shifts', 'shiftTransport.ts', '/api/shifts'], ['GET', '/api/shifts/current', 'shiftTransport.ts', '/api/shifts/current'], ['GET', '/api/shifts/policy', 'shiftTransport.ts', '/api/shifts/policy'],
    ['POST', '/api/shifts/open', 'shiftTransport.ts', '/api/shifts/open'], ['POST', '/api/shifts/close', 'shiftTransport.ts', '/close'], ['POST', '/api/shifts/7/close', 'shiftTransport.ts', '/close']],
  'pay an expense from the drawer': [['GET', '/api/fees', 'feesTransport.ts', '/api/fees'], ['GET', '/api/fees/types', 'feesTransport.ts', '/api/fees/types'], ['GET', '/api/fees/labels', 'feesTransport.ts', '/api/fees/labels'], ['POST', '/api/fees', 'feesTransport.ts', '/api/fees']],
  'receive stock': [['GET', '/api/inventory/products/search', 'inventoryTransport.ts', '/api/inventory/products/search'], ['GET', '/api/suppliers', 'contactReadTransport.ts', '/api/suppliers'], ['GET', '/api/batches?productId=5&branchId=2', 'batchesTransport.ts', '/api/batches?'],
    ['POST', '/api/products/receiving-cost-preview', 'batchesTransport.ts', '/api/products/receiving-cost-preview'], ['POST', '/api/batches', 'batchesTransport.ts', '/api/batches'], ['POST', '/api/inventory/sessions', 'inventoryWriteTransport.ts', '/api/inventory/sessions'],
    ['POST', '/api/inventory/fast-stock-in/commit', 'inventoryWriteTransport.ts', '/api/inventory/fast-stock-in/commit']],
}
const SELLING = Object.values(ACTS).flat()
const BIG = [['GET', '/api/reports/overview'], ['GET', '/api/sales/export'], ['GET', '/api/sales?search=cream'], ['GET', '/api/returns?startDate=2026-10-01&endDate=2027-01-20']]
const OTHER = [['PUT', '/api/products/5'], ['GET', '/api/files'], ['POST', '/api/import-jobs'], ['GET', '/api/sales/stats?startDate=2027-01-20&endDate=2027-01-20']]

let passed = 0
const check = async (name, run) => {
  clock = Date.parse('2027-01-20T10:30:00Z'); sent.length = 0; governor = 'shadow'; flips = 1; user = { id: 1 }
  await run(); passed += 1; process.stdout.write(`PASS ${name}\n`)
}
const setSetting = (key, value) => rawDb.exec(value === null ? `DELETE FROM settings WHERE key = '${key}'` : `INSERT INTO settings(key,value) VALUES('${key}','${value}') ON CONFLICT(key) DO UPDATE SET value=excluded.value`)

async function main() {
  await check('every address of the acts stands in the page that asks for it', () => {
    for (const [act, asks] of Object.entries(ACTS)) for (const [, url, file, words] of asks) {
      assert.ok(fs.readFileSync(path.join(SRC, '../../frontend/src/api', file), 'utf8').includes(words), `${act}: ${words} is not in ${file}`)
      assert.ok(url.replace(/\/\d+\//, '/:id/').includes(words.replace(/\?$/, '')) , `${act}: ${url} is not ${words}`)
    }
  })

  await check('at 49, 50, 84, 85, 95 and 99% of the rows read or written: selling always goes through, big reports pause from 85, everything else from 95', async () => {
    for (const what of ['rows_read', 'rows_written']) for (const percent of [49, 50, 84, 85, 95, 99]) {
      used(percent, what)
      for (const [method, url] of [...BIG, ...SELLING, ...OTHER]) {
        const big = BIG.some((entry) => entry[1] === url && entry[0] === method), selling = SELLING.some((entry) => entry[1] === url && entry[0] === method)
        const code = selling ? null : percent >= 95 ? 'read_budget_reserved' : percent >= 85 && big ? 'read_budget_shed' : null
        const answer = await ask(method, url)
        assert.deepEqual([answer.status, answer.body.code ?? null], code ? [429, code] : [200, null], `${what} ${percent}% ${method} ${url}`)
        if (code) { assert.equal(answer.body.resetsAt, '2027-02-01T00:00:00.000Z'); assert.equal(answer.retry, '86400'); assert.match(answer.body.error, /until the 1st/) }
      }
    }
  })

  await check('on D1, with the same rows, nothing is paused, asked or said', async () => {
    used(99)
    for (const [method, url] of [...BIG, ...SELLING, ...OTHER]) assert.equal((await ask(method, url, D1)).status, 200, url)
    assert.equal(asked.length, 0)
    assert.equal(await governorAllowsBackground(D1), true)
    await alarms.alarmForMonth(D1, clock)
    assert.equal(asked.length, 0); assert.equal(sent.length, 0)
  })

  await check('the switch governor turns it off; at on it pauses as at shadow; nobody signed in is never refused', async () => {
    used(99); governor = 'off'
    for (const [method, url] of [...BIG, ...OTHER]) assert.equal((await ask(method, url)).status, 200, url)
    newIsolate(); flips = 0
    assert.equal((await ask('GET', '/api/reports/overview')).status, 429, 'no switch was ever stored (a database filled from a backup): the guard stands')
    newIsolate(); flips = 1; governor = 'on'
    assert.equal((await ask('GET', '/api/reports/overview')).status, 429)
    user = null
    assert.equal((await ask('GET', '/api/reports/overview')).status, 200)
  })

  await check('big reports that arrive together on a new isolate are all paused, also while another read is still running', async () => {
    used(90)
    const answers = await Promise.all(['/api/dashboard/startup', '/api/dashboard', '/api/notifications/summary', '/api/reports/overview', '/api/sales/export'].map((url) => ask('GET', url)))
    assert.deepEqual(answers.map((answer) => answer.status), [429, 429, 429, 429, 429])
  })

  await check('a new isolate asks once before a big report, never before a sale', async () => {
    used(90)
    assert.equal((await ask('POST', '/api/sales')).status, 200); assert.equal(asked.length, 0)
    assert.equal((await ask('GET', '/api/reports/overview')).status, 429); assert.equal(asked.length, 1)
    assert.equal((await ask('GET', '/api/sales/export')).status, 429); assert.equal(asked.length, 1, 'then it knows')
  })

  await check('the month changes over by itself: on the 1st everything works again, and the starting figure stays with its month', async () => {
    used(80)
    flagRow({ marginPercent: 0, start: { from: '2027-01-07', read: 80_000_000, written: 0 } })
    newIsolate()
    assert.equal((await ask('GET', '/api/reports/overview')).status, 429, '80% counted and 16% before the counter began')
    clock = Date.parse('2027-01-31T23:59:50Z')
    assert.equal((await ask('GET', '/api/reports/overview')).status, 429, 'the last seconds of the month')
    clock = Date.parse('2027-02-01T00:00:05Z')
    assert.equal((await ask('GET', '/api/reports/overview')).status, 200, 'the same isolate')
    assert.equal((await governorCounter.learnedMonth(TURSO, true)).readPercent, 0, 'a new month starts at nothing')
    assert.equal((await ask('PUT', '/api/products/5')).status, 200)
  })

  await check('the margin is added to what was counted, not to the starting figure; an own limit counts; an unreadable row means the plan\'s figures', async () => {
    const percentOf = async (row, counted) => {
      rawDb.exec('DELETE FROM quota_usage'); put('d1_rows_written', '2027-01-10', counted); flagRow(row); newIsolate()
      return (await governorCounter.learnedMonth(TURSO)).writtenPercent
    }
    assert.equal(await percentOf({ marginPercent: 20 }, 1_000_000), 12)
    assert.equal(await percentOf({ marginPercent: 20, start: { from: '2027-01-07', read: 0, written: 5_000_000 } }, 1_000_000), 62)
    assert.equal(await percentOf({ marginPercent: 0, rowsWritten: 2_000_000 }, 1_000_000), 50)
    assert.equal(await percentOf({ marginPercent: '20', start: { from: '2027-01-10', written: '5000000' } }, 1_000_000), 62, 'figures written as text')
    assert.equal(await percentOf({ marginPercent: 0, eachMonth: { written: 2_000_000 } }, 1_000_000), 30, 'what our own checks use every month')
    for (const broken of ['not json', 'null', '7', '{"rowsWritten":"many","marginPercent":-3,"start":5}']) assert.equal(await percentOf(broken, 1_000_000), 11.5, broken)
    rawDb.exec("DELETE FROM system_flags WHERE key = 'database_month'"); newIsolate()
    assert.equal((await governorCounter.learnedMonth(TURSO)).writtenPercent, 11.5, 'no row: 15% on top')
  })

  await check('one message for each stage a month, to the System alarms topic, in both languages; none below half', async () => {
    for (const [key, value] of [['business_name', 'Synthetic Shop'], ['telegram_chat_id', '555000111'], ['telegram_topic_reports', '66'], ['telegram_topic_system', '77']]) setSetting(key, value)
    const said = async (percent, minute = 30) => {
      const rows = rawDb.db.prepare("SELECT resource, window_key FROM quota_usage WHERE resource LIKE 'alarm:%'").all()
      used(percent); for (const row of rows) put(row.resource, row.window_key, 1)
      sent.length = 0
      await alarms.alarmForMonth(TURSO, Date.parse(`2027-01-20T10:${minute}:00Z`)); return sent.map((body) => body.text)
    }
    assert.deepEqual(await said(49), [])
    const half = await said(50)
    assert.equal(half.length, 1); assert.match(half[0], /50% of this month's allowance[\s\S]*Synthetic Shop[\s\S]*Nothing stops\. It starts anew on 01\/02\/2027\./); assert.match(half[0], /[ក-៿]/); assert.equal(sent[0].message_thread_id, 77)
    assert.deepEqual(await said(60), [], 'half is said once')
    assert.equal((await said(70)).length, 1); assert.deepEqual(await said(84), [])
    assert.match((await said(85))[0], /Big reports, long dates and exports are paused until 01\/02\/2027\. At 100% selling stops too\./); assert.deepEqual(await said(94), [])
    assert.match((await said(95))[0], /Only selling, payments, returns, shifts and Stock In work until 01\/02\/2027\. At 100% they stop too\./); assert.deepEqual(await said(99), [])
    rawDb.exec("DELETE FROM quota_usage WHERE resource LIKE 'alarm:%'")
    assert.deepEqual(await said(99, 25), [], 'looked at once an hour'); assert.equal((await said(99)).length, 1)
  })

  await check('the guard says so itself when it is off, or began inside the month without a starting figure of that day', async () => {
    const told = async (row, days) => {
      rawDb.exec('DELETE FROM quota_usage'); for (const day of days) put('d1_rows_read', day, 1000)
      flagRow(row); newIsolate(); sent.length = 0
      await alarms.alarmForMonth(TURSO, clock); return sent.map((body) => body.text)
    }
    const late = ['2027-01-05', '2027-01-06', '2027-01-20'], start = (from) => ({ start: { from, read: 5, written: 5_200_000 } })
    for (const wrong of [{}, start('2026-12-31'), start('2027-01-02'), { start: { month: '2027-01', rowsWritten: 5_200_000 } },
      ...['5,200,000', '5.2M', undefined, -1].map((written) => ({ start: { from: '2027-01-05', read: 5, written } })), { start: { from: '2027-01-05', read: 5, rowsWritten: 5_200_000 } }]) {
      const texts = await told(wrong, late)
      assert.match(texts[0] || '', /This month's count of the database is not complete[\s\S]*It began on 05\/01\/2027\. What was used before is missing\./, JSON.stringify(wrong)); assert.match(texts[0], /[ក-៿]/)
    }
    for (const from of ['2027-01-04', '2027-01-05', '2027-01-06']) assert.ok(!(await told(start(from), late)).some((text) => /not complete/.test(text)), from)
    assert.deepEqual(await told({}, ['2027-01-01', ...late]), [], 'counted from the 1st: nothing is missing')
    unreadable = true
    assert.deepEqual(await told({}, ['2027-01-01', '2027-01-20']), [], 'a switch that could not be read is not a switch that is off')
    unreadable = false; governor = 'off'
    const off = await told({}, ['2027-01-01', '2027-01-20'])
    assert.equal(off.length, 1); assert.match(off[0], /Nobody counts this month's use of the database[\s\S]*No warning comes before the limit\. At 100% selling stops too\./)
    sent.length = 0; await alarms.alarmForMonth(TURSO, clock); assert.equal(sent.length, 0, 'once a month')
  })

  await check('the daily line shows the month of a Turso database, to be held against its own page; on D1 it says nothing of a month', async () => {
    const line = load(at('lib/readsLine.ts'))
    const told = async (env) => {
      rawDb.exec("DELETE FROM quota_usage; DELETE FROM system_flags WHERE key = 'database_month'")
      put('d1_rows_read', '2027-01-01', 0); put('d1_rows_read', '2027-01-19', 100_000_000); put('d1_rows_written', '2027-01-19', 3_000_000)
      flagRow({ marginPercent: 10, start: { from: '2027-01-01', read: 0, written: 2_000_000 } })
      newIsolate(); sent.length = 0; clock = Date.parse('2027-01-20T00:00:00Z')
      await line.sendReadsLine(env, clock); return sent.map((body) => body.text).join('\n')
    }
    assert.match(await told(TURSO), /Database yesterday: 100\.0 M rows read\.[^/]*This month, margin included: 22% read, 53% written\.\/.*អាន 22% សរសេរ 53%/s)
    assert.doesNotMatch(await told(D1), /month|ខែ/)
  })

  await check('from 85% the background extras stop, not before', async () => {
    used(84); assert.equal(await governorAllowsBackground(TURSO), true)
    used(85); assert.equal(await governorAllowsBackground(TURSO), false)
  })

  await check('an import is counted like a timed job, and the 5-minute visit looks at the month', () => {
    const index = fs.readFileSync(path.join(SRC, 'index.ts'), 'utf8')
    assert.match(index, /await runBackground\(env, 'queue:import', \(\) => handleImportQueue\(/)
    assert.match(index, /cron === CRON_TELEGRAM\) await alarmForMonth\(env, controller\.scheduledTime \?\? Date\.now\(\)\)/)
  })
  await Promise.all(waits)
  process.stdout.write(`${passed} passed\n`)
}
main().catch((error) => { process.stdout.write(`FAIL ${error.stack || error}\n`); process.exit(1) })
