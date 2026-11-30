// Owner, 29 Nov 2026 (A96 + A97): "when shift is left open, and passed the day 23:59. it will prompt continuously for said
// employee until it is closed. can't open new shift" -- "option 1 close it first ... this is meant for the one who opens the
// shift. others not affected."
//
// The rule under test (Worker half, routes/shifts.ts):
//   D1  only the account whose user_id OPENED an earlier-day shift that is still open (not closed, not cancelled, last
//       segment of its lineage), on ANY branch, in either scope mode, is blocked. Every other account is not affected.
//   D2  GET /current folds that row into the ONE readPreviousOpen statement (own rows first, then oldest first) and marks
//       the offered row `must_close: true` when its opener is the caller. No new D1 call.
//   D3  POST /open: a registration that already exists answers already_registered exactly as before; otherwise the opener of
//       a still-open earlier day is refused 409 `close_previous_shift_first` BEFORE any write, by a clause inside the INSERT
//       the open already runs (no new D1 call). An exempt administrator keeps its 403.
//
// Run: node scripts/test-shift-opener-must-close-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const Module = require('module')

const root = path.join(__dirname, '..')
const Database = require(path.join(root, 'node_modules', 'better-sqlite3'))
const ROUTE_SOURCE = fs.readFileSync(path.join(root, 'src', 'routes', 'shifts.ts'), 'utf8').replace(/\r\n/g, '\n')

function loadReal(relPath, overrides = {}, text) {
  const sourcePath = path.join(root, 'src', relPath)
  const { outputText } = ts.transpileModule(text ?? fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }, fileName: sourcePath,
  })
  const original = Module._load
  Module._load = function (request, parent, main) { return request in overrides ? overrides[request] : original.call(this, request, parent, main) }
  const mod = { exports: {} }
  try { new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(mod.exports, require, mod, sourcePath, path.dirname(sourcePath)) }
  finally { Module._load = original }
  return mod.exports
}

/** Every statement the route sends to D1, counted one by one (a batch counts each of its statements). */
function d1(sqlite, counter) {
  const translate = (sql, params = {}) => {
    const values = []
    return { sql: sql.replace(/@(\w+)/g, (_m, key) => { values.push(params[key] ?? null); return '?' }), values }
  }
  const statement = (sql) => ({
    async get(params) { counter.calls += 1; const q = translate(sql, params); return sqlite.prepare(q.sql).get(...q.values) },
    async all(params) { counter.calls += 1; const q = translate(sql, params); return sqlite.prepare(q.sql).all(...q.values) },
    async run(params) { counter.calls += 1; const q = translate(sql, params); const info = sqlite.prepare(q.sql).run(...q.values); return { changes: info.changes, meta: { changes: info.changes } } },
  })
  return {
    prepare: statement,
    async batch(items) {
      counter.calls += items.length
      return sqlite.transaction(() => items.map(({ sql, params }) => {
        const q = translate(sql, params); const info = sqlite.prepare(q.sql).run(...q.values)
        return { meta: { changes: info.changes } }
      }))()
    },
  }
}

function database() {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(fs.readFileSync(path.join(root, 'migrations', '0116_shift_sessions.sql'), 'utf8'))
  db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
    CREATE TABLE branches (id INTEGER PRIMARY KEY,name TEXT NOT NULL,is_active INTEGER DEFAULT 1);
    CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT,user_id INTEGER,user_name TEXT,action TEXT,
      entity TEXT,entity_id TEXT,details TEXT,table_name TEXT,record_id TEXT,old_value TEXT,new_value TEXT,
      device_name TEXT,device_tz TEXT,client_time TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP)`)
  for (const file of ['0089_system_flags', '0118_shift_policy_and_amendments', '0119_shift_restore_guard', '0123_shift_reopen_segments', '0132_shift_opening_count_presence', '0147_shift_additional_cash']) {
    db.exec(fs.readFileSync(path.join(root, 'migrations', `${file}.sql`), 'utf8'))
  }
  db.prepare('INSERT INTO branches(id,name,is_active) VALUES (1,?,1)').run('Shop')
  db.prepare('INSERT INTO branches(id,name,is_active) VALUES (2,?,1)').run('Second')
  return db
}

const CASHIER = { id: 7, name: 'Cashier', username: 'cashier', permissions: JSON.stringify({ pos: true }) }
const OTHER_CASHIER = { id: 8, name: 'Other', username: 'other', permissions: JSON.stringify({ pos: true }) }
const ADMIN = { id: 9, name: 'Boss', username: 'boss', role_code: 'admin', permissions: JSON.stringify({ pos: true }) }
const HOLDER = { id: 10, name: 'Holder', username: 'holder', permissions: JSON.stringify({ pos: true, shift_close_forgotten: true }) }

function harness(sqlite, routeText) {
  const counter = { calls: 0 }
  const state = { user: CASHIER }
  const shiftReconciliation = {
    shiftLastActivityMs: async () => null, readShiftTimeReview: async () => null, SHIFT_REVIEW: { earlierClose: 'closed_at_earlier_time', closedLate: 'closed_late' },
    loadShiftReconciliation: async () => ({ marker: 'reconciliation-was-computed' }),
    loadShiftFigures: async () => ({ marker: 'figures-were-computed' }),
  }
  const route = loadReal('routes/shifts.ts', {
    '../lib/saleStatusResolution': require('./harness/sale_status_resolution.cjs'),
    '../lib/branchRedirectWrite': require('./harness/branch_redirect_write.cjs'),
    '../lib/continuousReadWindow': loadReal('lib/continuousReadWindow.ts'),
    '../lib/businessDateWindow': loadReal('lib/businessDateWindow.ts'),
    '../lib/shiftLateClose': loadReal('lib/shiftLateClose.ts'),
    '../lib/clientTimestamp': loadReal('lib/clientTimestamp.ts'), '../lib/phoneAccess': { phoneSearchAccessOf: () => ({ fullPhone: true }) }, '../lib/phoneSearchGuard': { searchableColumnSql: (column) => (typeof column === 'string' ? column : column.sql) },
    '../lib/db': { getDb: () => d1(sqlite, counter) },
    '../lib/auth': { requireAuth: async (c, next) => { c.set('user', state.user); await next() } },
    '../lib/permissions': loadReal('lib/permissions.ts'),
    '../lib/shiftReconciliation': shiftReconciliation,
    '../lib/telegramLang': loadReal('lib/telegramLang.ts'),
    '../lib/planTier': { getPlanLimits: () => ({ d1QueriesPerInvocation: 1000 }) },
    '../lib/acquisitionCostAccess': { holdsCostViewGrant: () => true },
    '../lib/telegram': { scheduleTelegramShiftReport: async () => 'unavailable', scheduleTelegramShiftOverview: async () => 'unavailable', loadTelegramConfig: async () => ({}), sendTelegramShiftReport: async () => true, sendTelegramStaleShiftAlert: async () => true },
  }, routeText)
  const app = route.default || route
  const json = async (method, url, body) => {
    const before = counter.calls
    const res = await app.fetch(new Request(`http://test${url}`, {
      method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }), {}, { waitUntil() {}, passThroughOnException() {} })
    return { status: res.status, body: await res.json(), calls: counter.calls - before }
  }
  return { state, json, as: (user) => { state.user = user } }
}

function days(sqlite) {
  const day = (offset) => sqlite.prepare(`SELECT date('now', '+7 hours', '${offset} day') AS d`).get().d
  return { today: day(0), yesterday: day(-1), twoDaysAgo: day(-2), threeDaysAgo: day(-3) }
}
function insertShift(sqlite, row) {
  const columns = Object.keys(row)
  sqlite.prepare(`INSERT INTO shift_sessions (${columns.join(',')}) VALUES (${columns.map((c) => '@' + c).join(',')})`).run(row)
  return sqlite.prepare('SELECT * FROM shift_sessions WHERE shift_code=?').get(row.shift_code)
}
let seq = 0
function openOnDate(sqlite, businessDate, overrides = {}) {
  seq += 1
  return insertShift(sqlite, {
    shift_code: `S-OPENER-${seq}`, scope_mode: 'per_account', user_id: 7, user_name: 'cashier', branch_id: 1, branch_name: 'Shop',
    business_date: businessDate, opened_at: `${businessDate}T13:00:00.000Z`, opening_float_usd: 20, opening_float_khr: 40000,
    opening_float_usd_registered: 1, opening_float_khr_registered: 1, revision: 0, ...overrides,
  })
}
const openYesterday = (sqlite, overrides) => openOnDate(sqlite, days(sqlite).yesterday, overrides)
const openToday = (sqlite, overrides) => openOnDate(sqlite, days(sqlite).today, { opened_at: new Date(Date.now() - 60_000).toISOString(), ...overrides })
const shopWide = (sqlite) => sqlite.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('shift_scope_mode','shop_wide')").run()
const count = (sqlite, sql = 'SELECT COUNT(*) n FROM shift_sessions') => sqlite.prepare(sql).get().n
const OPEN_BODY = { branch_id: 1, opening_float_usd: 5, opening_float_khr: 0 }

function ddmmyyyy(date) { const [y, m, d] = date.split('-'); return `${d}/${m}/${y}` }

let passed = 0; const failures = []
async function check(name, fn) {
  try { await fn(); passed += 1; console.log(`PASS ${name}`) } catch (error) {
    failures.push(name)
    console.log(`FAIL ${name}`)
    console.log(`  ${String((error && error.message) || error).split(String.fromCharCode(10)).slice(0, 14).join(' | ')}`)
  }
}

/** The scenarios every mutant is run against: the first assertion the mutant breaks names the guard it removed. */
async function scenarioOpenerBlocked(routeText) {
  const sqlite = database(); const app = harness(sqlite, routeText)
  const stale = openYesterday(sqlite)
  const current = await app.json('GET', '/current?branch_id=1')
  assert.equal(current.body.previous_open_shift?.id, stale.id, 'the own stale row is offered')
  assert.equal(current.body.previous_open_shift.must_close, true, 'and marked must_close for its opener')
  const before = count(sqlite); const audits = count(sqlite, 'SELECT COUNT(*) n FROM audit_logs')
  const refused = await app.json('POST', '/open', OPEN_BODY)
  assert.equal(refused.status, 409, JSON.stringify(refused.body))
  assert.equal(refused.body.code, 'close_previous_shift_first')
  assert.equal(count(sqlite), before, 'no shift row is written')
  assert.equal(count(sqlite, 'SELECT COUNT(*) n FROM audit_logs'), audits, 'no audit row is written')
}
async function scenarioOtherNotBlocked(routeText) {
  const sqlite = database(); const app = harness(sqlite, routeText)
  shopWide(sqlite)
  const stale = openYesterday(sqlite, { scope_mode: 'shop_wide', user_id: 7 })
  app.as(OTHER_CASHIER)
  const current = await app.json('GET', '/current?branch_id=1')
  assert.equal(current.body.previous_open_shift?.id, stale.id, 'shop-wide, a colleague still sees the row (header panel)')
  assert.equal(current.body.previous_open_shift.must_close, false, 'but it is not theirs to close first')
  const opened = await app.json('POST', '/open', OPEN_BODY)
  assert.equal(opened.status, 201, JSON.stringify(opened.body))
}
async function scenarioOwnTodayOtherBranch(routeText) {
  for (const wide of [false, true]) {
    const sqlite = database(); const app = harness(sqlite, routeText)
    if (wide) shopWide(sqlite)
    const today = openToday(sqlite, { branch_id: 2, branch_name: 'Second', scope_mode: wide ? 'shop_wide' : 'per_account' })
    const current = await app.json('GET', '/current?branch_id=1')
    assert.notEqual(current.body.previous_open_shift?.must_close, true, `${wide ? 'shop_wide' : 'per_account'}: the own row still open TODAY elsewhere is not must_close`)
    assert.notEqual(current.body.previous_open_shift?.id, today.id, 'and is not offered as an earlier day')
    const opened = await app.json('POST', '/open', OPEN_BODY)
    assert.equal(opened.status, 201, `${wide ? 'shop_wide' : 'per_account'}: today's own open row on another branch does not block /open: ${JSON.stringify(opened.body)}`)
  }
}

async function main() {
  await check('opener, per_account: /current marks the row must_close; /open is refused 409 close_previous_shift_first with the row and nothing written', async () => {
    const sqlite = database(); const app = harness(sqlite)
    const { yesterday } = days(sqlite)
    const stale = openYesterday(sqlite)
    const current = await app.json('GET', '/current?branch_id=1')
    assert.equal(current.body.needs_registration, true)
    assert.equal(current.body.previous_open_shift.id, stale.id)
    assert.equal(current.body.previous_open_shift.must_close, true)
    assert.equal(current.body.previous_open_shift.capabilities.can_close, true)
    const shifts = count(sqlite); const audits = count(sqlite, 'SELECT COUNT(*) n FROM audit_logs')
    const refused = await app.json('POST', '/open', OPEN_BODY)
    assert.equal(refused.status, 409, JSON.stringify(refused.body))
    assert.equal(refused.body.code, 'close_previous_shift_first')
    assert.equal(refused.body.error, `Close your shift from ${ddmmyyyy(yesterday)} first.`)
    assert.equal(refused.body.previous_open_shift.id, stale.id, 'the 409 names the row to close')
    assert.equal(refused.body.previous_open_shift.must_close, true)
    assert.equal(refused.body.previous_open_shift.business_date, yesterday)
    assert.ok('previous_open_close_before' in refused.body, 'and the close bound, as /current answers it')
    assert.equal(count(sqlite), shifts, 'no shift row written')
    assert.equal(count(sqlite, 'SELECT COUNT(*) n FROM audit_logs'), audits, 'no audit row written')
    // Closing it is the way through: the next open registers today.
    const closed = await app.json('POST', `/${stale.id}/close`, { expected_revision: stale.revision, reason: 'Forgot to close' })
    assert.equal(closed.status, 200, JSON.stringify(closed.body))
    const opened = await app.json('POST', '/open', OPEN_BODY)
    assert.equal(opened.status, 201, JSON.stringify(opened.body))
    assert.equal(opened.body.already_registered, false)
  })

  await check('opener on ANOTHER branch, per_account and shop_wide: offered at this till and blocks /open here', async () => {
    for (const wide of [false, true]) {
      const sqlite = database(); const app = harness(sqlite)
      if (wide) shopWide(sqlite)
      const stale = openYesterday(sqlite, { branch_id: 2, branch_name: 'Second', scope_mode: wide ? 'shop_wide' : 'per_account' })
      const current = await app.json('GET', '/current?branch_id=1')
      assert.equal(current.body.previous_open_shift?.id, stale.id, `${wide ? 'shop_wide' : 'per_account'}: the own row on branch 2 is offered at branch 1`)
      assert.equal(current.body.previous_open_shift.must_close, true)
      const refused = await app.json('POST', '/open', OPEN_BODY)
      assert.equal(refused.status, 409, JSON.stringify(refused.body))
      assert.equal(refused.body.code, 'close_previous_shift_first')
      assert.equal(refused.body.previous_open_shift.id, stale.id)
    }
  })

  await check('another account is not affected: shop_wide colleague keeps the row visible (must_close false) and opens; per_account never sees it', async () => {
    await scenarioOtherNotBlocked()
    const sqlite = database(); const app = harness(sqlite)
    openYesterday(sqlite)
    app.as(OTHER_CASHIER)
    const current = await app.json('GET', '/current?branch_id=1')
    assert.equal(current.body.previous_open_shift, null, 'per_account: not theirs, not shown')
    assert.equal((await app.json('POST', '/open', OPEN_BODY)).status, 201)
    const holderDb = database(); const holder = harness(holderDb); shopWide(holderDb)
    const row = openYesterday(holderDb, { scope_mode: 'shop_wide', user_id: 7 })
    holder.as(HOLDER)
    const view = await holder.json('GET', '/current?branch_id=1')
    assert.equal(view.body.previous_open_shift.id, row.id)
    assert.equal(view.body.previous_open_shift.must_close, false, 'a holder of shift_close_forgotten may close it but is not blocked by it')
    assert.equal(view.body.previous_open_shift.capabilities.can_close, true)
    assert.equal((await holder.json('POST', '/open', OPEN_BODY)).status, 201)
    const adminDb = database(); const admin = harness(adminDb); shopWide(adminDb)
    adminDb.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('shift_admin_exempt','false')").run()
    const adminRow = openYesterday(adminDb, { scope_mode: 'shop_wide', user_id: 7 })
    admin.as(ADMIN)
    const adminView = await admin.json('GET', '/current?branch_id=1')
    assert.equal(adminView.body.previous_open_shift.id, adminRow.id)
    assert.equal(adminView.body.previous_open_shift.must_close, false, 'an administrator is not blocked by a cashier\'s row')
    assert.equal((await admin.json('POST', '/open', OPEN_BODY)).status, 201)
  })

  await check('the caller\'s own shift still open TODAY on another branch does not block /open and is not must_close', async () => {
    await scenarioOwnTodayOtherBranch()
  })

  await check('cancelled, continued and closed earlier rows do not block /open and are not must_close', async () => {
    const sqlite = database(); const app = harness(sqlite)
    const { yesterday } = days(sqlite)
    const { threeDaysAgo, twoDaysAgo } = days(sqlite)
    openOnDate(sqlite, threeDaysAgo, { cancelled_at: `${threeDaysAgo}T15:00:00.000Z`, cancelled_by_user_id: 9, cancelled_by_user_name: 'boss', cancel_reason: 'mistake' })
    openOnDate(sqlite, twoDaysAgo, { closed_at: `${twoDaysAgo}T16:00:00.000Z`, closing_counted_usd: 1, closing_counted_khr: 0 })
    const parent = openYesterday(sqlite, { opened_at: `${yesterday}T01:00:00.000Z` })
    sqlite.prepare(`INSERT INTO system_flags (key,value,updated_at) VALUES ('maintenance','{"mode":"restore"}',datetime('now'))`).run()
    insertShift(sqlite, { shift_code: 'S-OPENER-CHILD', scope_mode: 'per_account', user_id: 7, user_name: 'cashier', branch_id: 1, branch_name: 'Shop',
      business_date: yesterday, opened_at: `${yesterday}T05:00:00.000Z`, closed_at: `${yesterday}T09:00:00.000Z`, opening_float_usd: 0, opening_float_khr: 0, revision: 0,
      parent_shift_id: parent.id, reopen_reason: 'Recount', reopened_by_user_id: 7, reopened_by_user_name: 'cashier' })
    sqlite.prepare("DELETE FROM system_flags WHERE key='maintenance'").run()
    const current = await app.json('GET', '/current?branch_id=1')
    assert.equal(current.body.previous_open_shift, null, JSON.stringify(current.body.previous_open_shift))
    const opened = await app.json('POST', '/open', OPEN_BODY)
    assert.equal(opened.status, 201, JSON.stringify(opened.body))
  })

  await check('already_registered is unchanged: today\'s row exists, the opener with an own stale row still gets 200 already_registered and no 409', async () => {
    const sqlite = database(); const app = harness(sqlite)
    openYesterday(sqlite)
    const today = openToday(sqlite)
    const again = await app.json('POST', '/open', OPEN_BODY)
    assert.equal(again.status, 200, JSON.stringify(again.body))
    assert.equal(again.body.already_registered, true)
    assert.equal(again.body.shift.id, today.id)
    const current = await app.json('GET', '/current?branch_id=1')
    assert.equal(current.body.shift.id, today.id)
    assert.equal(current.body.previous_open_shift.must_close, true, 'today\'s shift exists, yet the opener still must close the old one (POS blocks on it)')
  })

  await check('another account registered today\'s shared shift: the stale opener is must_close at /current, and /open answers already_registered (no new shift is opened)', async () => {
    const sqlite = database(); const app = harness(sqlite); shopWide(sqlite)
    const stale = openYesterday(sqlite, { scope_mode: 'shop_wide', user_id: 7 })
    const today = openToday(sqlite, { scope_mode: 'shop_wide', user_id: 8, user_name: 'other' })
    const current = await app.json('GET', '/current?branch_id=1')
    assert.equal(current.body.shift.id, today.id, 'the shared shift is already open (someone else opened it)')
    assert.equal(current.body.previous_open_shift.id, stale.id)
    assert.equal(current.body.previous_open_shift.must_close, true)
    const open = await app.json('POST', '/open', OPEN_BODY)
    assert.equal(open.status, 200)
    assert.equal(open.body.already_registered, true, 'the opener is not opening a new shift')
  })

  await check('exempt administrator keeps its 403 on /open and is never must_close; non-exempt admin with an own stale row is blocked like any opener', async () => {
    const sqlite = database(); const app = harness(sqlite)
    openYesterday(sqlite, { user_id: ADMIN.id, user_name: 'boss' })
    app.as(ADMIN)
    const current = await app.json('GET', '/current?branch_id=1')
    assert.equal(current.body.exempt, true)
    assert.equal(current.body.previous_open_shift.must_close, false, 'an exempt account is never gated by a shift')
    const refused = await app.json('POST', '/open', OPEN_BODY)
    assert.equal(refused.status, 403)
    assert.equal(refused.body.exempt, true)
    assert.equal(refused.body.code, undefined)
    sqlite.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('shift_admin_exempt','false')").run()
    const subject = await app.json('GET', '/current?branch_id=1')
    assert.equal(subject.body.previous_open_shift.must_close, true)
    const blocked = await app.json('POST', '/open', OPEN_BODY)
    assert.equal(blocked.status, 409)
    assert.equal(blocked.body.code, 'close_previous_shift_first')
  })

  await check('own rows come first, then the oldest: shop_wide, an older colleague row and a newer own row offer the OWN row; two own rows drain oldest first', async () => {
    const sqlite = database(); const app = harness(sqlite); shopWide(sqlite)
    const { yesterday, threeDaysAgo } = days(sqlite)
    const colleague = openOnDate(sqlite, threeDaysAgo, { scope_mode: 'shop_wide', user_id: 8, user_name: 'other' })
    const own = openOnDate(sqlite, yesterday, { scope_mode: 'shop_wide', user_id: 7 })
    const first = await app.json('GET', '/current?branch_id=1')
    assert.equal(first.body.previous_open_shift.id, own.id, 'the opener\'s own row leads, though the colleague\'s is older')
    assert.equal(first.body.previous_open_shift.must_close, true)
    assert.notEqual(first.body.previous_open_shift.id, colleague.id)
    const secondDb = database(); const second = harness(secondDb)
    const oldest = openOnDate(secondDb, threeDaysAgo)
    const newer = openOnDate(secondDb, yesterday)
    assert.equal((await second.json('GET', '/current?branch_id=1')).body.previous_open_shift.id, oldest.id)
    assert.equal((await second.json('POST', `/${oldest.id}/close`, { expected_revision: 0, reason: 'Forgot to close' })).status, 200)
    const next = await second.json('GET', '/current?branch_id=1')
    assert.equal(next.body.previous_open_shift.id, newer.id, 'after a close the next own stale row is offered')
    assert.equal(next.body.previous_open_shift.must_close, true)
    assert.equal((await second.json('POST', '/open', OPEN_BODY)).body.code, 'close_previous_shift_first', 'still blocked by the second row')
    assert.equal((await second.json('POST', `/${newer.id}/close`, { expected_revision: 0, reason: 'Forgot to close' })).status, 200)
    assert.equal((await second.json('POST', '/open', OPEN_BODY)).status, 201)
  })

  await check('a cancelled today row (replacement path) is blocked by an own stale row too, and nothing is written', async () => {
    const sqlite = database(); const app = harness(sqlite)
    const stale = openYesterday(sqlite)
    const { today } = days(sqlite)
    openOnDate(sqlite, today, { opened_at: new Date(Date.now() - 120_000).toISOString(), cancelled_at: new Date(Date.now() - 60_000).toISOString(), cancelled_by_user_id: 9, cancelled_by_user_name: 'boss', cancel_reason: 'mistake' })
    const before = count(sqlite)
    const refused = await app.json('POST', '/open', OPEN_BODY)
    assert.equal(refused.status, 409, JSON.stringify(refused.body))
    assert.equal(refused.body.code, 'close_previous_shift_first')
    assert.equal(refused.body.previous_open_shift.id, stale.id)
    assert.equal(count(sqlite), before, 'no replacement row written')
    assert.equal((await app.json('POST', `/${stale.id}/close`, { expected_revision: 0, reason: 'Forgot to close' })).status, 200)
    const replaced = await app.json('POST', '/open', OPEN_BODY)
    assert.equal(replaced.status, 201, JSON.stringify(replaced.body))
    assert.ok(replaced.body.replaced_cancelled_shift_id)
  })

  await check('zero added D1 calls: the ordinary /current and /open cost exactly what they cost before this rule; only the refusal reads the row', async () => {
    const sqlite = database(); const app = harness(sqlite)
    const idle = await app.json('GET', '/current?branch_id=1')
    openYesterday(sqlite, { user_id: 8, user_name: 'other' })
    const opened = await app.json('POST', '/open', OPEN_BODY)
    assert.equal(opened.status, 201)
    const clean = database(); const cleanApp = harness(clean)
    const plain = await cleanApp.json('POST', '/open', OPEN_BODY)
    assert.equal(plain.status, 201)
    const stale = database(); const staleApp = harness(stale)
    openYesterday(stale)
    const staleCurrent = await staleApp.json('GET', '/current?branch_id=1')
    assert.deepEqual({ currentIdle: idle.calls, openBesideSomeoneElsesStaleRow: opened.calls, openCleanDay: plain.calls, currentOwnStale: staleCurrent.calls },
      { currentIdle: 4, openBesideSomeoneElsesStaleRow: 9, openCleanDay: 9, currentOwnStale: 5 },
      'the calls of the ordinary /current and /open, as measured before this rule')
  })

  await check('MUTANTS: each removed guard turns a scenario red', async () => {
    await scenarioOpenerBlocked(); await scenarioOtherNotBlocked(); await scenarioOwnTodayOtherBranch()
    const mutate = (anchor, replacement, label) => {
      assert.ok(ROUTE_SOURCE.includes(anchor), `mutant anchor present: ${label}`)
      return ROUTE_SOURCE.replace(anchor, replacement)
    }
    const mutants = [
      ['/open check removed', mutate("AND NOT EXISTS (${ownOpenEarlierDaySql('@userId', '@scopeMode', '@openedAt')})`, params: row }", 'AND 1 = 1`, params: row }', '/open guard'), scenarioOpenerBlocked],
      ['opener check removed from /current (must_close never set)', mutate('must_close: offered.user_id === user.id && !exempt', 'must_close: false', 'must_close flag'), scenarioOpenerBlocked],
      ['non-opener blocked at /open (guard ignores the caller)', mutate('AND stale.user_id = ${userParam}', 'AND stale.user_id IS NOT NULL', '/open caller'), scenarioOtherNotBlocked],
      ['guard counts today as earlier (< became <=)', mutate("AND stale.business_date < date(${openedAtParam}", "AND stale.business_date <= date(${openedAtParam}", 'earlier-day comparison'), scenarioOwnTodayOtherBranch],
      ['non-opener marked must_close', mutate('must_close: offered.user_id === user.id && !exempt', 'must_close: true', 'must_close flag'), scenarioOtherNotBlocked],
    ]
    for (const [name, text, scenario] of mutants) {
      let red = false
      try { await scenario(text) } catch { red = true }
      assert.ok(red, `mutant survived: ${name}`)
    }
    // An extra D1 call on the ordinary open is caught by the call count above.
    const extra = mutate("  const policy = await readShiftPolicy(db)\n  if (policy.admin_exempt && isAdminControlUser(user)) return c.json({ error: 'This account is exempt from shifts.', exempt: true }, 403)",
      "  const policy = await readShiftPolicy(db)\n  await db.prepare('SELECT 1 AS one').get()\n  if (policy.admin_exempt && isAdminControlUser(user)) return c.json({ error: 'This account is exempt from shifts.', exempt: true }, 403)", 'extra call')
    const sqlite = database(); const app = harness(sqlite, extra)
    assert.equal((await app.json('POST', '/open', OPEN_BODY)).calls, 10, 'the extra-call mutant costs one more call than the pinned 9 of a clean-day open')
  })

  if (failures.length) { console.log(`${failures.length} FAILED, ${passed} passed`); process.exit(1) }
  console.log(`PASS ${passed} shift opener must-close checks`)
}

main().catch((error) => { console.error(error); process.exit(1) })
