// The Shift history opening level (owner A122, 9 Dec 2026): GET /api/shifts/people, one row per account that has a shift the caller may see, with
// Open / Left open / Closed, its last shift and how many shift records it has. Runs the real routes/shifts.ts against a real SQLite with the real
// migrations, so each rule below is read from the statement the Worker sends. Every fixture row separates ONE rule: the rule removed turns the
// named assertion red (each rule was checked by removing it and watching its assertion fail).
// Mutation hook: SHIFT_PEOPLE_SOURCE points the loader at another copy of routes/shifts.ts.
// Run: node scripts/test-shift-people-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const Module = require('module')

const root = path.join(__dirname, '..')
const Database = require(path.join(root, 'node_modules', 'better-sqlite3'))

function loadReal(relPath, overrides = {}, sourceOverride = null) {
  const sourcePath = sourceOverride || path.join(root, 'src', relPath)
  const { outputText } = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }, fileName: sourcePath,
  })
  const original = Module._load
  Module._load = function (request, parent, main) { return request in overrides ? overrides[request] : original.call(this, request, parent, main) }
  const mod = { exports: {} }
  try { new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(mod.exports, require, mod, sourcePath, path.dirname(sourcePath)) }
  finally { Module._load = original }
  return mod.exports
}

const stats = { prepare: 0, sqls: [] }
function d1(sqlite) {
  const translate = (sql, params = {}) => {
    const values = []
    return { sql: sql.replace(/@(\w+)/g, (_m, key) => { values.push(params[key] ?? null); return '?' }), values }
  }
  const statement = (sql) => {
    stats.prepare += 1; stats.sqls.push(sql)
    return {
      async get(params) { const q = translate(sql, params); return sqlite.prepare(q.sql).get(...q.values) },
      async all(params) { const q = translate(sql, params); return sqlite.prepare(q.sql).all(...q.values) },
      async run(params) { const q = translate(sql, params); const info = sqlite.prepare(q.sql).run(...q.values); return { changes: info.changes, meta: { changes: info.changes } } },
    }
  }
  return { prepare: statement, async batch() { throw new Error('the people read never batches') } }
}

function database() {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(fs.readFileSync(path.join(root, 'migrations', '0116_shift_sessions.sql'), 'utf8'))
  db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
    CREATE TABLE branches (id INTEGER PRIMARY KEY,name TEXT NOT NULL,is_active INTEGER DEFAULT 1);
    CREATE TABLE users (id INTEGER PRIMARY KEY,username TEXT NOT NULL,name TEXT NOT NULL);
    CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT,user_id INTEGER,user_name TEXT,action TEXT,
      entity TEXT,entity_id TEXT,details TEXT,table_name TEXT,record_id TEXT,old_value TEXT,new_value TEXT,
      device_name TEXT,device_tz TEXT,client_time TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP)`)
  for (const file of ['0089_system_flags', '0118_shift_policy_and_amendments', '0119_shift_restore_guard', '0123_shift_reopen_segments', '0132_shift_opening_count_presence', '0147_shift_additional_cash', '0306_shift_adjacent_indexes']) {
    db.exec(fs.readFileSync(path.join(root, 'migrations', `${file}.sql`), 'utf8'))
  }
  db.prepare('INSERT INTO branches(id,name,is_active) VALUES (1,?,1),(2,?,1),(3,?,0)').run('Branch One', 'Branch Two', 'Branch Retired')
  return db
}

const user = (id, name, permissions, extra = {}) => ({ id, name, username: name, permissions: JSON.stringify(permissions), ...extra })
const CASHIER_A = user(11, 'Cashier A', { pos: true })
const ADMIN = user(1, 'Admin X', { pos: true }, { role_code: 'admin' })
const NO_SHIFTS = user(77, 'Reader Z', { reports: true })

function harness(sqlite, limit) {
  const state = { user: ADMIN }
  const dbModule = { getDb: () => d1(sqlite) }
  const route = loadReal('routes/shifts.ts', {
    '../lib/saleStatusResolution': require('./harness/sale_status_resolution.cjs'),
    '../lib/branchRedirectWrite': require('./harness/branch_redirect_write.cjs'),
    '../lib/continuousReadWindow': loadReal('lib/continuousReadWindow.ts'),
    '../lib/businessDateWindow': loadReal('lib/businessDateWindow.ts'),
    '../lib/shiftLateClose': loadReal('lib/shiftLateClose.ts'),
    '../lib/clientTimestamp': loadReal('lib/clientTimestamp.ts'), '../lib/phoneAccess': { phoneSearchAccessOf: () => ({ fullPhone: true }) }, '../lib/phoneSearchGuard': { searchableColumnSql: (column) => (typeof column === 'string' ? column : column.sql) },
    '../lib/db': dbModule,
    '../lib/auth': { requireAuth: async (c, next) => { c.set('user', state.user); await next() } },
    '../lib/permissions': loadReal('lib/permissions.ts'),
    '../lib/shiftReconciliation': { SHIFT_REVIEW: {}, shiftLastActivityMs: async () => null, readShiftTimeReview: async () => null, loadShiftReconciliation: async () => null, loadShiftFigures: async () => null },
    '../lib/telegramLang': loadReal('lib/telegramLang.ts'),
    '../lib/planTier': { getPlanLimits: () => ({ d1QueriesPerInvocation: 1000, forgottenShiftListMax: 50, shiftPeopleListMax: limit }) },
    '../lib/acquisitionCostAccess': { holdsCostViewGrant: () => true },
    '../lib/telegram': { scheduleTelegramShiftOverview: async () => 'unavailable', scheduleTelegramShiftReport: async () => 'unavailable', loadTelegramConfig: async () => ({}), sendTelegramShiftReport: async () => true, sendTelegramStaleShiftAlert: async () => true },
  }, process.env.SHIFT_PEOPLE_SOURCE || null)
  const app = route.default || route
  const get = async (url) => {
    const res = await app.fetch(new Request(`http://test${url}`), {}, { waitUntil() {}, passThroughOnException() {} })
    return { status: res.status, body: await res.json() }
  }
  return { state, get, as: (who) => { state.user = who } }
}

function world(limit = 200) {
  const sqlite = database()
  const d = (modifier) => sqlite.prepare(`SELECT date('now', '+7 hours'${modifier ? `, '${modifier}'` : ''}) AS d`).get().d
  const days = { today: d(), yesterday: d('-1 day'), d2: d('-2 day'), d3: d('-3 day'), d4: d('-4 day'), d5: d('-5 day') }
  let seq = 0
  const account = (id, username) => sqlite.prepare('INSERT INTO users(id,username,name) VALUES (?,?,?)').run(id, username, `${username} (free text)`)
  const shift = (userId, storedName, date, overrides = {}) => {
    seq += 1
    const row = {
      shift_code: `S-${seq}`, scope_mode: 'per_account', user_id: userId, user_name: storedName, branch_id: 1, branch_name: 'Branch One',
      business_date: date, opened_at: `${date}T01:00:00.000Z`, opening_float_usd: 20, opening_float_khr: 40000,
      opening_float_usd_registered: 1, opening_float_khr_registered: 1, revision: 0, ...overrides,
    }
    sqlite.prepare(`INSERT INTO shift_sessions (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map((c) => '@' + c).join(',')})`).run(row)
    return sqlite.prepare('SELECT * FROM shift_sessions WHERE shift_code=?').get(row.shift_code)
  }
  const closed = (userId, name, date, overrides = {}) => shift(userId, name, date, { closed_at: `${date}T09:00:00.000Z`, closed_by_user_id: userId, closed_by_user_name: name, ...overrides })
  const cancelledWhileOpen = (userId, name, date, overrides = {}) => shift(userId, name, date, { cancelled_at: `${date}T05:00:00.000Z`, cancelled_by_user_id: 1, cancelled_by_user_name: 'Admin X', cancel_reason: 'test', ...overrides })
  const reopen = (parent, overrides = {}) => shift(parent.user_id, parent.user_name, parent.business_date, {
    parent_shift_id: parent.id, reopen_reason: 'Counted again', reopened_by_user_id: 1, reopened_by_user_name: 'Admin X',
    opened_at: `${parent.business_date}T10:00:00.000Z`, scope_mode: parent.scope_mode, branch_id: parent.branch_id, branch_name: parent.branch_name, ...overrides })
  return { sqlite, days, account, shift, closed, cancelledWhileOpen, reopen, h: harness(sqlite, limit) }
}

const names = (body) => body.people.map((p) => p.user_name)
const byName = (body, name) => body.people.find((p) => p.user_name === name)

async function statuses() {
  const w = world()
  const { today, yesterday, d2, d3 } = w.days
  w.account(11, 'Cashier A'); w.account(12, 'Cashier B'); w.account(13, 'Cashier C'); w.account(14, 'Cashier D'); w.account(15, 'Cashier E')
  // A: an open shift today, two older closed ones.
  w.closed(11, 'Cashier A', d3); w.closed(11, 'Cashier A', d2); w.shift(11, 'Cashier A', today)
  // B: left open on yesterday, and a CLOSED shift of today on the other branch: the open one is still its last shift.
  w.shift(12, 'Cashier B', yesterday); w.closed(12, 'Cashier B', today, { branch_id: 2, branch_name: 'Branch Two' })
  // C: closed only, latest yesterday.
  w.closed(13, 'Cashier C', d3); w.closed(13, 'Cashier C', yesterday)
  // D: cancelled while open (closed_at stays null): not open.
  w.cancelledWhileOpen(14, 'Cashier D', today)
  // E: one record in three segments (closed, reopened and closed, reopened and open): one shift, the open last segment.
  const e1 = w.closed(15, 'Cashier E', yesterday)
  const e2 = w.reopen(e1)
  w.sqlite.prepare('UPDATE shift_sessions SET closed_at = ? WHERE id = ?').run(`${yesterday}T12:00:00.000Z`, e2.id)
  w.reopen(e2, { opened_at: `${yesterday}T13:00:00.000Z` })

  // F: two closed shifts on one day, different branches: the later opened time is last; and a same-opened-time tie goes to the higher id.
  w.account(16, 'Cashier F')
  w.closed(16, 'Cashier F', d2, { opened_at: `${d2}T01:00:00.000Z` })
  w.closed(16, 'Cashier F', d2, { opened_at: `${d2}T03:00:00.000Z`, branch_id: 2, branch_name: 'Branch Two' })
  w.account(17, 'Cashier G')
  w.closed(17, 'Cashier G', d2, { opened_at: `${d2}T03:00:00.000Z` })
  w.closed(17, 'Cashier G', d2, { opened_at: `${d2}T03:00:00.000Z`, branch_id: 2, branch_name: 'Branch Two' })

  // X: its only shift was cancelled while open on an EARLIER day: not Left open. Y: a cancelled earlier shift beside a newer closed one: the closed one is last.
  w.account(18, 'Cashier X')
  w.cancelledWhileOpen(18, 'Cashier X', yesterday)
  w.account(19, 'Cashier Y')
  w.cancelledWhileOpen(19, 'Cashier Y', d3)
  w.closed(19, 'Cashier Y', d2)

  const res = await w.h.get('/people')
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.scope, 'all')
  assert.equal(byName(res.body, 'Cashier X').status, 'closed', 'a shift cancelled while open on an earlier day is not Left open')
  assert.equal(byName(res.body, 'Cashier Y').status, 'closed')
  assert.equal(byName(res.body, 'Cashier Y').last.business_date, d2, 'a cancelled shift never outranks a newer closed one as the last shift')
  assert.equal(byName(res.body, 'Cashier Y').shift_count, 2)
  assert.equal(byName(res.body, 'Cashier F').last.branch_id, 2, 'the later opened time is the last shift on one day')
  assert.equal(byName(res.body, 'Cashier G').last.branch_id, 2, 'a tie on the opened time goes to the higher id, as the list orders')
  assert.equal(res.body.has_more, false)
  const a = byName(res.body, 'Cashier A'), b = byName(res.body, 'Cashier B'), c = byName(res.body, 'Cashier C'), dd = byName(res.body, 'Cashier D'), e = byName(res.body, 'Cashier E')
  assert.equal(a.status, 'open', 'an open shift of today is Open')
  assert.equal(b.status, 'left_open', 'an open shift of an earlier day is Left open, not Open')
  assert.equal(c.status, 'closed')
  assert.equal(dd.status, 'closed', 'a cancelled shift is not open')
  assert.equal(e.status, 'left_open', 'the open last segment of a reopened record from an earlier day is Left open')
  assert.equal(a.shift_count, 3, 'three records')
  assert.equal(e.shift_count, 1, 'a record with three segments is one shift (continuation rows are not counted)')
  assert.equal(dd.shift_count, 1)
  assert.equal(b.last.business_date, yesterday, 'the last shift is the OPEN one even though a closed shift has a later date')
  assert.equal(b.last.branch_id, 1)
  assert.equal(b.shift_count, 2)
  assert.equal(e.last.closed_at, null, 'the last shift of the reopened record is its final segment')
  assert.equal(e.last.opened_at, `${yesterday}T13:00:00.000Z`)
  assert.equal(c.last.business_date, yesterday, 'among closed shifts the latest business date is last')
  assert.equal(dd.last.cancelled_at !== null, true)
  assert.equal(a.last.business_date, today)
  assert.deepEqual(Object.keys(a).sort(), ['last', 'shift_count', 'status', 'user_id', 'user_name'])
  assert.deepEqual(Object.keys(a.last).sort(), ['branch_active', 'branch_id', 'branch_name', 'business_date', 'cancelled_at', 'closed_at', 'id', 'opened_at'])
  return w
}

async function ordering() {
  const w = world()
  const { today, yesterday, d2, d3 } = w.days
  for (const [id, name] of [[21, 'Order 1'], [22, 'Order 2'], [23, 'Order 3'], [24, 'Order 4'], [25, 'Order 5'], [26, 'Order 6'], [27, 'Order 7'], [28, 'Order 8']]) w.account(id, name)
  w.closed(21, 'Order 1', yesterday)                                   // closed, newer
  w.closed(22, 'Order 2', d3)                                          // closed, older
  w.shift(23, 'Order 3', today, { opened_at: `${today}T01:00:00.000Z` }) // open today, earlier opened
  w.shift(24, 'Order 4', today, { opened_at: `${today}T02:00:00.000Z` }) // open today, later opened
  w.shift(25, 'Order 5', d2)                                           // left open, older
  w.shift(26, 'Order 6', yesterday)                                    // left open, newer
  w.closed(27, 'Order 7', yesterday, { opened_at: `${yesterday}T01:00:00.000Z` }) // same last shift as Order 1: the name breaks the tie
  w.closed(28, 'Order 8', today)                                       // closed today: still after every open group
  const res = await w.h.get('/people')
  assert.equal(res.status, 200)
  assert.deepEqual(names(res.body), ['Order 6', 'Order 5', 'Order 4', 'Order 3', 'Order 8', 'Order 1', 'Order 7', 'Order 2'],
    'Left open first, then Open, then Closed; inside a group the newest last shift first, then the name')
}

async function visibility() {
  const w = world()
  const { today, yesterday, d2 } = w.days
  w.account(11, 'Cashier A'); w.account(12, 'Cashier B'); w.account(13, 'Cashier C')
  w.shift(11, 'Cashier A', today)
  w.closed(11, 'Cashier A', yesterday)
  w.shift(12, 'Cashier B', today)
  w.closed(13, 'Cashier C', yesterday, { scope_mode: 'shop_wide' })
  w.closed(13, 'Cashier C', d2, { scope_mode: 'shop_wide', branch_id: 2, branch_name: 'Branch Two' })

  w.h.as(ADMIN)
  let res = await w.h.get('/people')
  assert.deepEqual(names(res.body).sort(), ['Cashier A', 'Cashier B', 'Cashier C'], 'a reviewer sees every account')
  assert.equal(res.body.scope, 'all')

  w.h.as(CASHIER_A)
  stats.prepare = 0; stats.sqls.length = 0
  res = await w.h.get('/people')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, { people: [], scope: 'own', has_more: false }, 'an own-only viewer (per-account policy) is told so and given no people: the screen opens on their list')
  assert.equal(stats.sqls.filter((sql) => /shift_sessions/.test(sql)).length, 0, 'and no statement on shift_sessions runs for them')
  assert.equal(stats.prepare, 1, 'only the policy read runs')

  w.sqlite.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('shift_scope_mode','shop_wide')").run()
  res = await w.h.get('/people')
  assert.deepEqual(names(res.body).sort(), ['Cashier A', 'Cashier C'], 'under the shop-wide policy a cashier also sees the shop-wide rows of others, still not another account\'s per-account row')
  assert.equal(res.body.scope, 'all')
  assert.equal(byName(res.body, 'Cashier C').shift_count, 2)
  w.sqlite.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('shift_scope_mode','per_account')").run()

  w.h.as(NO_SHIFTS)
  res = await w.h.get('/people')
  assert.equal(res.status, 403, 'an account that may not use shifts is refused, as GET /api/shifts refuses it')
  assert.equal((await w.h.get('/')).status, 403)
}

async function branches() {
  const w = world()
  const { today, yesterday } = w.days
  w.account(11, 'Cashier A'); w.account(12, 'Cashier B'); w.account(13, 'Cashier C'); w.account(14, 'Cashier D'); w.account(15, 'Cashier E')
  w.shift(11, 'Cashier A', today)                                                   // branch 1
  w.closed(11, 'Cashier A', yesterday, { branch_id: 2, branch_name: 'Branch Two' }) // branch 2
  w.closed(12, 'Cashier B', today, { branch_id: 2, branch_name: 'Branch Two' })
  w.closed(13, 'Cashier C', today, { branch_id: null, branch_name: null })
  w.closed(14, 'Cashier D', today, { branch_id: 3, branch_name: 'Branch Retired' })
  w.h.as(ADMIN)
  let res = await w.h.get('/people?branch_id=2')
  assert.deepEqual(names(res.body), ['Cashier B', 'Cashier A'], 'a branch filter keeps only the accounts with a shift on that branch')
  assert.equal(byName(res.body, 'Cashier A').shift_count, 1, 'and counts only that branch\'s shifts')
  assert.equal(byName(res.body, 'Cashier A').status, 'closed', 'status follows the filtered shifts: A\'s open shift is on branch 1')
  assert.equal(byName(res.body, 'Cashier A').last.branch_id, 2)
  res = await w.h.get('/people?branch_id=1')
  assert.deepEqual(names(res.body), ['Cashier A'])
  assert.equal(byName(res.body, 'Cashier A').status, 'open')
  res = await w.h.get('/people')
  assert.equal(byName(res.body, 'Cashier C').last.branch_id, null)
  assert.equal(byName(res.body, 'Cashier C').last.branch_active, true, 'no branch counts as active')
  assert.equal(byName(res.body, 'Cashier D').last.branch_active, false, 'a retired branch is marked')
  assert.equal(byName(res.body, 'Cashier B').last.branch_active, true)
  assert.equal(byName(res.body, 'Cashier B').last.branch_name, 'Branch Two')
  assert.equal((await w.h.get('/people?branch_id=abc')).status, 400, 'an invalid branch id is refused')
  assert.equal((await w.h.get('/people?branch_id=99')).status, 400, 'an unknown branch is refused')
  assert.equal((await w.h.get('/people?branch_id=3')).status, 200, 'a retired branch is still a valid filter')
  w.h.as(CASHIER_A)
  w.sqlite.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('shift_scope_mode','shop_wide')").run()
  w.closed(15, 'Cashier E', yesterday, { scope_mode: 'shop_wide', branch_id: 2, branch_name: 'Branch Two' })
  res = await w.h.get('/people?branch_id=2')
  assert.deepEqual(names(res.body).sort(), ['Cashier A', 'Cashier E'], 'the branch filter composes with visibility: A\'s own branch-2 shift and E\'s shop-wide one, not B\'s per-account one')
}

async function accountNames() {
  const w = world()
  const { today, yesterday } = w.days
  w.sqlite.prepare('INSERT INTO users(id,username,name) VALUES (31,?,?)').run('Current Name', 'Free Text Name')
  w.sqlite.prepare('INSERT INTO users(id,username,name) VALUES (32,?,?)').run('   ', 'Name Only')
  w.closed(31, 'Recorded Old Name', yesterday)
  w.closed(32, 'Recorded Other', today)
  w.closed(33, 'Removed Account', today)
  w.closed(34, null, today)
  const res = await w.h.get('/people')
  const byId = Object.fromEntries(res.body.people.map((p) => [p.user_id, p.user_name]))
  assert.equal(byId[31], 'Current Name', 'the current account name when the account exists (not the stored one)')
  assert.equal(byId[32], 'Name Only', 'a blank username falls to the account\'s name')
  assert.equal(byId[33], 'Removed Account', 'the recorded name when the account no longer exists')
  assert.equal(byId[34], null, 'never invented: the screen shows its own staff label')
}

async function capAndMore() {
  const w = world(3)
  const { today, yesterday, d2, d3 } = w.days
  for (const [id, date] of [[41, today], [42, yesterday], [43, d2]]) { w.account(id, `Cap ${id}`); w.closed(id, `Cap ${id}`, date) }
  let res = await w.h.get('/people')
  assert.equal(res.body.people.length, 3)
  assert.equal(res.body.has_more, false, 'exactly the cap is not "more"')
  w.account(44, 'Cap 44'); w.closed(44, 'Cap 44', d3)
  res = await w.h.get('/people')
  assert.deepEqual(names(res.body), ['Cap 41', 'Cap 42', 'Cap 43'], 'the cap keeps the head of the ordered list')
  assert.equal(res.body.has_more, true, 'one more than the cap says so')
  w.account(45, 'Cap 45'); w.shift(45, 'Cap 45', yesterday)
  res = await w.h.get('/people')
  assert.deepEqual(names(res.body), ['Cap 45', 'Cap 41', 'Cap 42'], 'the cap is applied after the ordering: a Left open account is never cut for a Closed one')
  assert.equal(res.body.has_more, true)
}

async function oneStatement() {
  const counts = {}
  for (const people of [1, 12, 60]) {
    const w = world()
    for (let i = 0; i < people; i += 1) { w.account(100 + i, `Many ${i}`); w.closed(100 + i, `Many ${i}`, w.days.yesterday); w.shift(100 + i, `Many ${i}`, w.days.today) }
    stats.prepare = 0; stats.sqls.length = 0
    const res = await w.h.get('/people')
    assert.equal(res.status, 200)
    assert.equal(res.body.people.length, people)
    counts[people] = stats.prepare
    assert.ok(stats.sqls.some((sql) => /WITH people AS/.test(sql)))
  }
  assert.deepEqual(Object.values(counts), [2, 2, 2], 'the shift policy read plus ONE list statement, whatever the number of people')
  const w = world()
  w.account(1, 'Admin X'); w.closed(1, 'Admin X', w.days.today)
  stats.prepare = 0
  await w.h.get('/people?branch_id=1')
  assert.equal(stats.prepare, 3, 'a branch filter adds the one branch-exists statement, as the list does')
  console.log('statements at 1, 12, 60 people:', JSON.stringify(counts), '(policy + one list statement); with a branch filter 3')
}

async function plan() {
  const w = world()
  const { today, yesterday } = w.days
  for (let i = 0; i < 7; i += 1) w.account(200 + i, `Plan ${i}`)
  for (let i = 0; i < 300; i += 1) { const date = new Date(Date.UTC(2025, 0, 1) + i * 86400000).toISOString().slice(0, 10); w.closed(200 + (i % 7), `Plan ${i % 7}`, date) }
  w.shift(1, 'Admin X', today)
  w.shift(2, 'Admin Y', yesterday)
  stats.sqls.length = 0
  const res = await w.h.get('/people')
  assert.equal(res.status, 200)
  const sql = stats.sqls.find((s) => /WITH people AS/.test(s))
  const flat = sql.replace(/@(\w+)/g, () => 'NULL')
  const rows = w.sqlite.prepare('EXPLAIN QUERY PLAN ' + flat).all().map((row) => row.detail)
  console.log('plan:', rows.join(' | '))
  assert.ok(!rows.some((detail) => /SCAN later/.test(detail)), 'the continuation test is an index seek, never a scan of the shifts per row')
  assert.ok(rows.some((detail) => /later USING (COVERING )?INDEX idx_shift_sessions_parent/.test(detail)), rows.join('\n'))
  const route = fs.readFileSync(path.join(root, 'src', 'routes', 'shifts.ts'), 'utf8')
  assert.ok(route.includes('getPlanLimits(c.env).shiftPeopleListMax'), 'the cap comes from the plan limits')
  const planTier = fs.readFileSync(path.join(root, 'src', 'lib', 'planTier.ts'), 'utf8')
  assert.equal((planTier.match(/shiftPeopleListMax: 200,/g) || []).length, 2, 'both plans cap the list at 200')
}

async function main() {
  await statuses()
  await ordering()
  await visibility()
  await branches()
  await accountNames()
  await capAndMore()
  await oneStatement()
  await plan()
  console.log('PASS the shift people read: statuses, order, visibility, branch, names, cap, one statement')
}
main().catch((error) => { console.error(error); process.exit(1) })
