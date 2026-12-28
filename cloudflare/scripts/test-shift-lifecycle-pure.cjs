const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const Module = require('module')
const root = path.join(__dirname, '..')
const Database = require(path.join(root, 'node_modules', 'better-sqlite3'))

function loadReal(relPath, overrides = {}) {
  const sourcePath = path.join(root, 'src', relPath)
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

function d1(sqlite) {
  const translate = (sql, params = {}) => {
    const values = []
    return { sql: sql.replace(/@(\w+)/g, (_m, key) => { values.push(params[key] ?? null); return '?' }), values }
  }
  const statement = (sql) => ({
    async get(params) { const q = translate(sql, params); return sqlite.prepare(q.sql).get(...q.values) },
    async all(params) { const q = translate(sql, params); return sqlite.prepare(q.sql).all(...q.values) },
    async run(params) { const q = translate(sql, params); const info = sqlite.prepare(q.sql).run(...q.values); return { changes: info.changes, meta: { changes: info.changes } } },
  })
  return {
    prepare: statement,
    async batch(items) {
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
    CREATE TABLE sales (
      id INTEGER PRIMARY KEY, created_at TEXT, cashier_id INTEGER, branch_id INTEGER,
      sale_status TEXT, payment_method TEXT, payment_details TEXT,
      amount_paid_usd REAL, amount_paid_khr REAL, change_usd REAL, change_khr REAL,
      change_is_actual INTEGER, change_exchange_rate REAL, total_usd REAL, exchange_rate REAL,
      subtotal_usd REAL, discount_usd REAL, membership_discount_usd REAL, tax_usd REAL,
      delivery_fee_usd REAL, delivery_fee_paid_by TEXT, delivery_actual_cost_usd REAL,
      delivery_actual_cost_khr REAL, is_delivery INTEGER, source_return_id INTEGER,
      customer_id INTEGER, delivery_contact_id INTEGER, delivery_contact_name TEXT
    );
ALTER TABLE sales ADD COLUMN payments_version INTEGER NOT NULL DEFAULT 0;
CREATE TABLE sale_payment_events(id INTEGER PRIMARY KEY AUTOINCREMENT, sale_id INTEGER NOT NULL, direction TEXT NOT NULL, origin TEXT NOT NULL,
 payment_method TEXT NOT NULL, payment_details TEXT NOT NULL, amount_paid_usd REAL NOT NULL DEFAULT 0, amount_paid_khr REAL NOT NULL DEFAULT 0,
 change_usd REAL NOT NULL DEFAULT 0, change_khr REAL NOT NULL DEFAULT 0, change_is_actual INTEGER NOT NULL DEFAULT 0, change_exchange_rate REAL,
 exchange_rate REAL NOT NULL, drawer_effect INTEGER NOT NULL DEFAULT 1, received_at TEXT NOT NULL, branch_id INTEGER, cashier_id INTEGER);
    -- 0120's trigger-maintained per-sale revision: the close's input digest reads it.
    CREATE TABLE sale_write_revisions (sale_id INTEGER PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE sale_items (
      id INTEGER PRIMARY KEY, sale_id INTEGER, quantity REAL, cost_price_usd REAL,
      product_discount_usd REAL, manual_discount_usd REAL
    );
    CREATE TABLE returns (
      id INTEGER PRIMARY KEY, sale_id INTEGER, created_at TEXT, cashier_id INTEGER, branch_id INTEGER,
      status TEXT, return_scope TEXT, total_refund_usd REAL, total_refund_khr REAL, owed_reduction_usd REAL NOT NULL DEFAULT 0, refund_currency TEXT, refund_payments TEXT, refund_rate REAL, refund_cash_usd REAL, refund_cash_khr REAL
    );
    CREATE TABLE return_items (
      id INTEGER PRIMARY KEY, return_id INTEGER, quantity REAL, cost_price_usd REAL,
      return_to_stock INTEGER, stock_action TEXT
    );
    CREATE TABLE fees (
      id INTEGER PRIMARY KEY, created_at TEXT, created_by INTEGER, branch_id INTEGER,
      fee_date TEXT, fee_type TEXT, label TEXT, amount_usd REAL, amount_khr REAL,
      sale_id INTEGER, delivery_contact_id INTEGER, notes TEXT
    );
    CREATE TABLE customers (id INTEGER PRIMARY KEY, membership_number TEXT);
    CREATE TABLE delivery_contacts (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT,user_id INTEGER,user_name TEXT,action TEXT,
      entity TEXT,entity_id TEXT,details TEXT,table_name TEXT,record_id TEXT,old_value TEXT,new_value TEXT,
      device_name TEXT,device_tz TEXT,client_time TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP)`)
  db.exec(fs.readFileSync(path.join(root, 'migrations', '0089_system_flags.sql'), 'utf8'))
  db.exec(fs.readFileSync(path.join(root, 'migrations', '0118_shift_policy_and_amendments.sql'), 'utf8'))
  db.exec(fs.readFileSync(path.join(root, 'migrations', '0119_shift_restore_guard.sql'), 'utf8'))
  db.exec(fs.readFileSync(path.join(root, 'migrations', '0123_shift_reopen_segments.sql'), 'utf8'))
  db.exec(fs.readFileSync(path.join(root, 'migrations', '0132_shift_opening_count_presence.sql'), 'utf8'))
  db.exec(fs.readFileSync(path.join(root, 'migrations', '0147_shift_additional_cash.sql'), 'utf8'))
  // N4: the close writes the figures it was made on in the same batch.
  db.exec(fs.readFileSync(path.join(root, 'migrations', '0237_shift_close_figures.sql'), 'utf8'))
  db.prepare('INSERT INTO branches(id,name,is_active) VALUES (1,?,1)').run('Shop')
  return db
}

function restoreRows(db, table, rows) {
  if (!rows.length) return
  const columns = Object.keys(rows[0])
  const placeholders = columns.map(() => '?').join(',')
  const insert = db.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${placeholders})`)
  for (const row of rows) insert.run(...columns.map((column) => row[column]))
}

async function main() {
  const sqlite = database()
  let user = { id: 7, name: 'Owner', username: 'owner', permissions: JSON.stringify({ pos: true }) }
  const sent = []; const waited = []; const overviews = []
  const dbModule = { getDb: () => d1(sqlite) }
  const businessDateWindow = loadReal('lib/businessDateWindow.ts')
  const financialPrecision = loadReal('lib/financialPrecision.ts')
  const moneyPrecision = loadReal('lib/moneyPrecision.ts')
  const reportMoneyPrecision = loadReal('lib/reportMoneyPrecision.ts', { './moneyPrecision': moneyPrecision })
  const windowRules = loadReal('lib/businessDateWindow.ts')
  const promotionRules = loadReal('lib/promotionRules.ts', { './moneyPrecision': moneyPrecision, './businessDateWindow': windowRules })
  const saleItemPricing = loadReal('lib/saleItemPricing.ts', { './moneyPrecision': moneyPrecision, './promotionRules': promotionRules, './businessDateWindow': windowRules })
  const saleMoneyPrecision = loadReal('lib/saleMoneyPrecision.ts', { './moneyPrecision': moneyPrecision })
  const refundMoneyPrecision = loadReal('lib/refundMoneyPrecision.ts', { './moneyPrecision': moneyPrecision, './saleMoneyPrecision': saleMoneyPrecision })
  const customerReturnEntitlement = loadReal('lib/customerReturnEntitlement.ts', { './moneyPrecision': moneyPrecision, './refundMoneyPrecision': refundMoneyPrecision, './saleItemPricing': saleItemPricing, './saleMoneyPrecision': saleMoneyPrecision })
  const analyticsPrecision = { './saleMoneyPrecision': saleMoneyPrecision, './reportMoneyPrecision': reportMoneyPrecision, './customerReturnEntitlement': customerReturnEntitlement, './refundMoneyPrecision': refundMoneyPrecision }
  const saleTotals = loadReal('lib/saleTotals.ts', { './moneyPrecision': moneyPrecision, './saleMoneyPrecision': saleMoneyPrecision })
  const nativeSaleChange = loadReal('lib/nativeSaleChange.ts', {
    './financialPrecision': financialPrecision,
    './saleTotals': saleTotals,
  })
  const paymentMethodRegistry = loadReal('lib/paymentMethodRegistry.ts')
const schemaProbeReal = loadReal('lib/schemaProbe.ts')
  const salesAnalytics = loadReal('lib/salesAnalytics.ts', { './saleStatusResolution': require('./harness/sale_status_resolution.cjs'), './schemaProbe': schemaProbeReal,
    './db': dbModule,
    './removalLosses': loadReal('lib/removalLosses.ts'), './businessDateWindow': businessDateWindow,
    ...analyticsPrecision,
  })
  const shiftReconciliation = loadReal('lib/shiftReconciliation.ts', { './saleStatusResolution': require('./harness/sale_status_resolution.cjs'),
    './db': dbModule,
    './nativeSaleChange': nativeSaleChange,
    './salesAnalytics': salesAnalytics,
    './paymentMethodRegistry': paymentMethodRegistry,
  })
  const permissions = loadReal('lib/permissions.ts')
  const route = loadReal('routes/shifts.ts', {
    '../lib/saleStatusResolution': require('./harness/sale_status_resolution.cjs'), // riel cash rule (owner, 27 Oct 2026)
    '../lib/branchRedirectWrite': require('./harness/branch_redirect_write.cjs'), // CUTOVER-LR: shift open may land at the redirect target
    '../lib/continuousReadWindow': loadReal('lib/continuousReadWindow.ts'),
    '../lib/businessDateWindow': businessDateWindow,
    '../lib/shiftLateClose': loadReal('lib/shiftLateClose.ts'),
  '../lib/clientTimestamp': loadReal('lib/clientTimestamp.ts'), '../lib/phoneAccess': { phoneSearchAccessOf: () => ({ fullPhone: true }) }, '../lib/phoneSearchGuard': { searchableColumnSql: (column) => (typeof column === 'string' ? column : column.sql) },
    '../lib/db': dbModule,
    '../lib/auth': { requireAuth: async (c, next) => { c.set('user', user); await next() } },
    '../lib/permissions': permissions,
    '../lib/shiftReconciliation': shiftReconciliation,
    '../lib/audit': { audit: async () => { throw new Error('lifecycle audit must be in the D1 batch') } },
    '../lib/telegramLang': loadReal('lib/telegramLang.ts'),
    '../lib/planTier': { getPlanLimits: () => ({ d1QueriesPerInvocation: 1000 }) },
    '../lib/acquisitionCostAccess': { holdsCostViewGrant: () => true }, // figuresFor reaches it only for a reader canManageShifts already admitted (an administrator holds it)
    '../lib/telegram': {
      scheduleTelegramShiftReport: async () => 'unavailable', loadTelegramConfig: async () => ({}), sendTelegramShiftReport: async (_env, shiftId) => { sent.push(shiftId); return true },
      // T10: the Reports overview a minute after a close (lib/telegram.ts).
      scheduleTelegramShiftOverview: async (_env, shiftId) => { overviews.push(shiftId); return 'queued' },
    },
  })
  const app = route.default || route
  const call = (method, url, body) => app.fetch(new Request(`http://test${url}`, {
    method, headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), {}, { waitUntil(promise) { waited.push(promise) }, passThroughOnException() {} })

  const opened = await call('POST', '/open', { branch_id: 1, opening_float_usd: 10, opening_float_khr: 10000 })
  assert.equal(opened.status, 201)
  const rootShift = (await opened.json()).shift
  const openingReconciliation = await shiftReconciliation.loadShiftReconciliation({}, rootShift)
  assert.deepEqual(openingReconciliation.opening, { usd: 10, khr: 10000 },
    'the lifecycle harness executes the real reconciliation helper')
  assert.equal(rootShift.parent_shift_id, null)
  assert.deepEqual(rootShift.capabilities, { can_edit: true, can_close: true, can_reopen: false, can_cancel: false })
  assert.deepEqual(sent, [rootShift.id], 'winning root open schedules one open-state report')

  const rootCloseInput = {
    expected_revision: rootShift.revision, closed_at: new Date().toISOString(),
    closing_counted_usd: 12, closing_counted_khr: 12000,
  }
  const [rootCloseA, rootCloseB] = await Promise.all([
    call('POST', `/${rootShift.id}/close`, rootCloseInput),
    call('POST', `/${rootShift.id}/close`, rootCloseInput),
  ])
  assert.deepEqual([rootCloseA.status, rootCloseB.status].sort(), [200, 409], 'concurrent exact close has one winner')
  const rootClose = rootCloseA.status === 200 ? rootCloseA : rootCloseB
  const closedRoot = (await rootClose.json()).shift
  assert.equal(closedRoot.reconciliation, null, 'staff exact-id close redacts derived comparison')
  const originalUser = user
  user = { ...user, role_code: 'admin' }
  const adminClosedRoot = (await (await call('GET', `/${rootShift.id}/history`)).json()).shift
  user = originalUser
  assert.deepEqual(adminClosedRoot.reconciliation.opening, { usd: 10, khr: 10000 },
    'the lifecycle route loads the real reconciliation helper and returns its opening registration')
  assert.deepEqual(adminClosedRoot.reconciliation.counted, { usd: 12, khr: 12000 },
    'the real helper returns the persisted closing registration')
  assert.deepEqual(adminClosedRoot.reconciliation.expected, { usd: 10, khr: 10000 },
    'an empty trading window keeps the expected drawer at the opening registration')
  assert.equal(closedRoot.capabilities.can_reopen, true)
  assert.equal(sent.filter((id) => id === rootShift.id).length, 2,
    'root has one opening and one winning close notification')
  assert.deepEqual(overviews, [rootShift.id], 'T10: only the winning concurrent close schedules the Reports overview; an open schedules none')
  const parentBeforeReopen = sqlite.prepare('SELECT * FROM shift_sessions WHERE id=?').get(rootShift.id)

  const ordinarySameDay = await call('POST', '/open', { branch_id: 1, opening_float_usd: 99, opening_float_khr: 99 })
  assert.equal(ordinarySameDay.status, 200)
  assert.equal((await ordinarySameDay.json()).already_registered, true, 'ordinary same-day open returns the closed root and does not create a row')
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM shift_sessions WHERE parent_shift_id IS NULL').get().n, 1)

  assert.equal((await call('POST', `/${rootShift.id}/reopen`, {
    expected_revision: closedRoot.revision, opening_float_usd: 3, opening_float_khr: 3000,
  })).status, 400, 'reopen requires a reason')
  assert.equal((await call('POST', `/${rootShift.id}/reopen`, {
    expected_revision: closedRoot.revision, reason: 'Recount', opening_float_usd: 3, opening_float_khr: [3000],
  })).status, 400, 'reopen rejects a malformed opening count')

  user = { id: 8, name: 'Other', username: 'other', permissions: JSON.stringify({ pos: true }) }
  assert.equal((await call('POST', `/${rootShift.id}/reopen`, {
    expected_revision: closedRoot.revision, reason: 'Not owner', opening_float_usd: 3, opening_float_khr: 3000,
  })).status, 404, 'another POS user cannot reopen the owner shift: per_account hides it, so it is not found')
  user = { id: 9, name: 'Settings', username: 'settings', permissions: JSON.stringify({ settings: true }) }
  assert.equal((await call('POST', `/${rootShift.id}/reopen`, {
    expected_revision: closedRoot.revision, reason: 'Settings', opening_float_usd: 3, opening_float_khr: 3000,
  })).status, 403, 'Settings permission does not elevate reopen')

  user = { id: 7, name: 'Owner', username: 'owner', permissions: JSON.stringify({ pos: true }) }
  assert.equal((await call('POST', `/${rootShift.id}/reopen`, {
    expected_revision: 0, reason: 'Stale', opening_float_usd: 3, opening_float_khr: 3000,
  })).status, 409, 'reopen requires the exact parent revision')
  const reopen = await call('POST', `/${rootShift.id}/reopen`, {
    expected_revision: closedRoot.revision, reason: 'Recount drawer', opening_float_usd: 3, opening_float_khr: 3000,
  })
  assert.equal(reopen.status, 201)
  const child = (await reopen.json()).shift
  assert.equal(child.parent_shift_id, rootShift.id)
  assert.equal(child.reopen_reason, 'Recount drawer')
  assert.equal(child.user_id, rootShift.user_id, 'reopen copies canonical owner rather than the actor request body')
  assert.equal(child.business_date, rootShift.business_date)
  assert.equal(child.opening_float_usd, 12, 'the typed 3 is ignored: the segment opens with the parent counted close')
  assert.equal(child.opening_float_khr, 12000)
  assert.deepEqual(sqlite.prepare('SELECT * FROM shift_sessions WHERE id=?').get(rootShift.id), parentBeforeReopen,
    'reopen leaves every stored parent field unchanged')
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action='shift.reopen'").get().n, 1)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM shift_session_amendments WHERE shift_session_id=?').get(child.id).n, 1,
    'reopen reason/provenance commits with the child')
  assert.equal(sent.at(-1), child.id, 'winning reopen schedules one open-state report for the child')

  const current = await call('GET', '/current?branch_id=1')
  assert.equal((await current.json()).shift.id, child.id, 'current resolves the latest linked segment')
  const rootDetail = await call('GET', `/${rootShift.id}/history`)
  assert.equal((await rootDetail.json()).shift.capabilities.can_reopen, false, 'parent loses reopen capability after a child exists')
  assert.equal((await call('PATCH', `/${child.id}`, {
    expected_revision: child.revision, reason: 'Invalid money', opening_float_usd: 'NaN',
  })).status, 400, 'amendment never converts invalid money to zero')
  assert.equal((await call('PATCH', `/${child.id}`, {
    expected_revision: child.revision, reason: 'x'.repeat(501), opening_float_usd: 4,
  })).status, 400, 'amendment reason is bounded')
  assert.equal((await call('PATCH', `/${child.id}`, {
    expected_revision: child.revision, reason: 'Overlap parent', opened_at: new Date(new Date(closedRoot.closed_at).getTime() - 1).toISOString(),
  })).status, 400, 'child amendment cannot overlap its parent')
  assert.equal((await call('PATCH', `/${rootShift.id}`, {
    expected_revision: closedRoot.revision, reason: 'Overlap child', closed_at: new Date(new Date(child.opened_at).getTime() + 1).toISOString(),
  })).status, 400, 'parent amendment cannot overlap its child')

  assert.equal((await call('PATCH', `/${child.id}`, {
    reason: 'Missing revision', opening_note: 'must not save',
  })).status, 400, 'amendment requires a caller-supplied expected revision')
  const firstAmendResponse = await call('PATCH', `/${child.id}`, {
    expected_revision: child.revision, reason: 'Verified opening note', opening_note: 'First accepted value',
  })
  assert.equal(firstAmendResponse.status, 200)
  const amendedChild = (await firstAmendResponse.json()).shift
  // The dependents read the AMENDED row, not a cached one: the Telegram shift
  // report is re-sent for this shift after the commit, and it re-reads the row
  // (lib/telegram.ts sendTelegramShiftReport), as do the reconciliation and
  // the figures the report block and the Reports export render.
  assert.equal(sent.at(-1), child.id, 'an accepted amendment re-sends the shift report')
  const sentAfterAmend = sent.length
  const staleAmendResponse = await call('PATCH', `/${child.id}`, {
    expected_revision: child.revision, reason: 'Stale overwrite', opening_note: 'Stale second value',
  })
  assert.equal(staleAmendResponse.status, 409, 'sequential stale amendment is rejected')
  assert.equal(sent.length, sentAfterAmend, 'and a rejected one reports nothing')
  assert.equal(sqlite.prepare('SELECT opening_note FROM shift_sessions WHERE id=?').get(child.id).opening_note, 'First accepted value',
    'stale amendment cannot overwrite the accepted value')

  const childClose = await call('POST', `/${child.id}/close`, {
    expected_revision: amendedChild.revision, closed_at: new Date().toISOString(),
    closing_counted_usd: 4, closing_counted_khr: 4000,
  })
  assert.equal(childClose.status, 200)
  const closedChild = (await childClose.json()).shift
  // Reopen + close again is a NEW segment with its own id, and it gets its own
  // overview -- the rule the shift report itself follows. The reopen and the
  // amendment of the still-open child scheduled nothing.
  assert.deepEqual(overviews, [rootShift.id, child.id], 'T10: reopen + reclose schedules one more overview, for the new segment')
  sent.length = 0
  user = { id: 1, name: 'Admin', username: 'admin', role_code: 'admin', permissions: '{}' }
  const reopenBody = { expected_revision: closedChild.revision, reason: 'Second count', opening_float_usd: '', opening_float_khr: 5000 }
  const [raceA, raceB] = await Promise.all([
    call('POST', `/${child.id}/reopen`, reopenBody),
    call('POST', `/${child.id}/reopen`, reopenBody),
  ])
  assert.deepEqual([raceA.status, raceB.status].sort(), [201, 409], 'concurrent reopen has one winner')
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM shift_sessions WHERE parent_shift_id=?').get(child.id).n, 1)
  assert.equal(sqlite.prepare('SELECT user_id,reopened_by_user_id FROM shift_sessions WHERE parent_shift_id=?').get(child.id).user_id, 7,
    'admin reopen preserves the original owner')
  assert.equal(sqlite.prepare('SELECT user_id,reopened_by_user_id FROM shift_sessions WHERE parent_shift_id=?').get(child.id).reopened_by_user_id, 1,
    'admin override is recorded as the reopen actor')
  assert.equal(sent.length, 1, 'only the winning concurrent reopen schedules Telegram')
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action='shift.reopen'").get().n, 2,
    'only winning reopen transitions have audit rows')

  const grandchild = sqlite.prepare('SELECT * FROM shift_sessions WHERE parent_shift_id=?').get(child.id)
  assert.equal(grandchild.opening_float_usd_registered, 1, 'the typed blank USD is ignored: the parent was counted at 4')
  assert.equal(grandchild.opening_float_khr_registered, 1, 'and so is the typed 5,000 riel: the parent was counted at 4,000')
  const grandchildRead = await call('GET', `/${grandchild.id}/history`)
  const grandchildShift = (await grandchildRead.json()).shift
  assert.equal(grandchildShift.opening_float_usd, 4)
  assert.equal(grandchildShift.opening_float_khr, 4000)

  // ---- ONE ROW PER SHIFT RECORD (owner ruling, Sep 14 2026) --------------
  //
  // "each shift have record shown one row last row of each record". Three
  // rows exist in D1 for this ONE working shift -- opened, reopened, reopened
  // again -- and the list used to print all three, the older two carrying
  // superseded figures. Now the continued segments are not listed and the one
  // row that is carries the latest values.
  //
  // Its amendment_count is the whole record's, not the segment's: the only
  // real EDIT here was made on the MIDDLE segment ("Verified opening note"),
  // and it must still light the badge on the row the owner can see. The close
  // and the two reopens each wrote an amendment row too and none of them is an
  // edit, so a plain COUNT(*) would have said 5.
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM shift_sessions').get().n, 3, 'all three segments are still stored')
  const lineageRows = (await (await call('GET', '/?branch_id=1')).json()).shifts
  assert.equal(lineageRows.length, 1, 'a reopened shift lists as ONE row, not one row per segment')
  assert.equal(lineageRows[0].id, grandchild.id, 'and that row is the latest segment')
  assert.equal(lineageRows[0].opening_float_khr, 4000, 'carrying the latest values')
  assert.equal(lineageRows[0].parent_shift_id, child.id, 'with the rest of the chain reachable from it')
  assert.equal(lineageRows[0].amendment_count, 1, 'and an edit made on an earlier segment still counts on the row that is shown')
  const lineageDetail = await (await call('GET', `/${grandchild.id}/history`)).json()
  assert.deepEqual(lineageDetail.segments.map((segment) => segment.id), [rootShift.id, child.id, grandchild.id],
    'the detail read returns every segment of the record, oldest first')
  assert.equal(lineageDetail.amendments.length, 5, 'with every segment record on one timeline')
  assert.deepEqual([...new Set(lineageDetail.amendments.map((row) => row.shift_session_id))].sort((left, right) => left - right),
    [rootShift.id, child.id, grandchild.id], 'each record naming the segment it belongs to')
  // Asking for the MIDDLE segment returns the same record, so an old link or a
  // stale tab cannot land on a half view.
  const fromMiddle = await (await call('GET', `/${child.id}/history`)).json()
  assert.deepEqual(fromMiddle.segments.map((segment) => segment.id), [rootShift.id, child.id, grandchild.id],
    'the lineage is the same read from any segment')
  const notificationsBeforeRejectedCancels = sent.length
  const waitsBeforeRejectedCancels = waited.length
  user = { id: 7, name: 'Owner', username: 'owner', permissions: JSON.stringify({ pos: true }) }
  assert.equal((await call('POST', `/${grandchild.id}/cancel`, {
    expected_revision: grandchild.revision, reason: 'Owner cannot cancel',
  })).status, 403, 'owner nonadmin cannot cancel a shift')
  user = { id: 1, name: 'Admin', username: 'admin', role_code: 'admin', permissions: '{}' }
  const grandchildDetail = await call('GET', `/${grandchild.id}/history`)
  assert.equal((await grandchildDetail.json()).shift.capabilities.can_cancel, true, 'latest leaf exposes admin-only cancel capability')
  assert.equal((await call('POST', `/${grandchild.id}/cancel`, {
    expected_revision: grandchild.revision, reason: 'x'.repeat(501),
  })).status, 400, 'cancel reason is bounded')
  assert.equal(sent.length, notificationsBeforeRejectedCancels, 'rejected cancellation attempts do not schedule Telegram')
  assert.equal(waited.length, waitsBeforeRejectedCancels, 'rejected cancellation attempts do not register background work')
  const beforeCancel = sqlite.prepare('SELECT * FROM shift_sessions WHERE id=?').get(grandchild.id)
  sent.length = 0
  const waitsBeforeCancelRace = waited.length
  const overviewsBeforeCancelRace = overviews.length
  const cancelBody = { expected_revision: grandchild.revision, reason: 'Opening was registered against the wrong drawer' }
  const [cancelA, cancelB] = await Promise.all([
    call('POST', `/${grandchild.id}/cancel`, cancelBody),
    call('POST', `/${grandchild.id}/cancel`, cancelBody),
  ])
  assert.deepEqual([cancelA.status, cancelB.status].sort(), [200, 409], 'concurrent cancellation has one winner')
  const cancel = cancelA.status === 200 ? cancelA : cancelB
  assert.equal(cancel.status, 200)
  const cancelled = (await cancel.json()).shift
  assert.equal(cancelled.cancel_reason, 'Opening was registered against the wrong drawer')
  assert.equal(cancelled.cancelled_by_user_id, 1)
  assert.equal(cancelled.closed_at, beforeCancel.closed_at, 'cancelling open does not invent a close time')
  assert.equal(cancelled.closing_counted_usd, beforeCancel.closing_counted_usd, 'cancelling never invents USD closing cash')
  assert.equal(cancelled.closing_counted_khr, beforeCancel.closing_counted_khr, 'cancelling never invents KHR closing cash')
  assert.equal(cancelled.opening_float_usd, 4, 'cancellation retains the opening registration')
  const afterCancel = sqlite.prepare('SELECT * FROM shift_sessions WHERE id=?').get(grandchild.id)
  assert.equal(afterCancel.opening_float_usd, beforeCancel.opening_float_usd)
  assert.equal(afterCancel.opening_float_usd_registered, beforeCancel.opening_float_usd_registered,
    'cancellation retains the stored opening amount and its presence fact')
  assert.deepEqual(cancelled.capabilities, { can_edit: false, can_close: false, can_reopen: false, can_cancel: false })
  assert.deepEqual(sent, [grandchild.id], 'only the winning cancellation schedules its cancellation-aware Telegram report')
  assert.equal(waited.length, waitsBeforeCancelRace + 1, 'only the winning cancellation registers background work')
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action='shift.cancel'").get().n, 1,
    'cancel and audit commit together')
  assert.equal((await call('POST', `/${grandchild.id}/cancel`, cancelBody)).status, 409,
    'retrying a completed cancellation is rejected')
  assert.deepEqual(sent, [grandchild.id], 'retrying a completed cancellation does not schedule Telegram again')
  assert.equal(waited.length, waitsBeforeCancelRace + 1, 'retrying a completed cancellation registers no background work')
  assert.equal(overviews.length, overviewsBeforeCancelRace, 'T10: a cancellation schedules no Reports overview')
  assert.throws(() => sqlite.prepare('UPDATE shift_sessions SET cancel_reason=? WHERE id=?').run('rewrite', grandchild.id), /immutable/)

  user = { id: 7, name: 'Owner', username: 'owner', permissions: JSON.stringify({ pos: true }) }
  const cancelledCurrent = await call('GET', '/current?branch_id=1')
  const cancelledState = await cancelledCurrent.json()
  assert.equal(cancelledState.shift.id, grandchild.id)
  assert.equal(cancelledState.needs_registration, true)
  assert.equal(cancelledState.is_open, false)
  assert.equal(cancelledState.can_end, false)
  assert.equal((await call('POST', '/open', {
    branch_id: 1, opening_float_usd: 'NaN', opening_float_khr: 1,
  })).status, 400, 'replacement opening requires finite native counts')
  const cancelledBeforeReplacement = sqlite.prepare('SELECT * FROM shift_sessions WHERE id=?').get(grandchild.id)
  const replacementResponse = await call('POST', '/open', {
    branch_id: 1, opening_float_usd: 6, opening_float_khr: 6000,
  })
  assert.equal(replacementResponse.status, 201)
  const replacement = (await replacementResponse.json()).shift
  assert.equal(replacement.parent_shift_id, grandchild.id, 'same-day replacement is linked to the cancelled leaf')
  assert.equal(replacement.opening_float_usd, 6)
  assert.deepEqual(sqlite.prepare('SELECT * FROM shift_sessions WHERE id=?').get(grandchild.id), cancelledBeforeReplacement,
    'replacement opening leaves cancelled history unchanged')
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action='shift.open_after_cancel'").get().n, 1)
  const replacementAmendResponse = await call('PATCH', `/${replacement.id}`, {
    expected_revision: replacement.revision,
    reason: 'Correct replacement opening note',
    opening_note: 'Replacement float verified',
  })
  assert.equal(replacementAmendResponse.status, 200,
    'a child opened after a cancelled parent remains amendable')
  const replacementAmended = (await replacementAmendResponse.json()).shift
  assert.equal(replacementAmended.opening_note, 'Replacement float verified')
  assert.equal(replacementAmended.revision, replacement.revision + 1)
  assert.deepEqual(sqlite.prepare('SELECT * FROM shift_sessions WHERE id=?').get(grandchild.id), cancelledBeforeReplacement,
    'amending the replacement leaves its cancelled parent unchanged')

  user = { id: 1, name: 'Admin', username: 'admin', role_code: 'admin', permissions: '{}' }
  assert.equal((await call('POST', `/${grandchild.id}/cancel`, {
    expected_revision: cancelled.revision, reason: 'Cannot cancel ancestor again',
  })).status, 409, 'cancelled or non-leaf history cannot be cancelled again')

  sqlite.prepare(`INSERT INTO shift_sessions
    (shift_code,scope_mode,user_id,user_name,branch_id,branch_name,business_date,opened_at)
    VALUES ('OLD-OPEN','per_account',20,'Old cashier',1,'Shop','2026-01-01','2026-01-01T01:00:00.000Z')`).run()
  const bounded = await call('GET', '/?branch_id=1&limit=1')
  const boundedRows = (await bounded.json()).shifts
  assert.equal(boundedRows.some((shift) => shift.shift_code === 'OLD-OPEN'), true,
    'historic unresolved shifts remain visible outside the closed-row limit')
  assert.equal(boundedRows[0].closed_at, null, 'unresolved shifts are ordered before bounded closed rows')

  const tomorrowDate = new Date(`${rootShift.business_date}T00:00:00.000Z`)
  tomorrowDate.setUTCDate(tomorrowDate.getUTCDate() + 1)
  const tomorrow = tomorrowDate.toISOString().slice(0, 10)
  assert.notEqual(tomorrow, rootShift.business_date,
    'the next-day uniqueness fixture must use a distinct business date')
  assert.doesNotThrow(() => sqlite.prepare(`INSERT INTO shift_sessions
    (shift_code,scope_mode,user_id,user_name,branch_id,branch_name,business_date,opened_at)
    VALUES ('NEXT-DAY','per_account',7,'Owner',1,'Shop',?,?)`).run(tomorrow, `${tomorrow}T01:00:00.000Z`),
  'a new root remains valid on the next business day')
  assert.throws(() => sqlite.prepare(`INSERT INTO shift_sessions
    (shift_code,scope_mode,user_id,user_name,branch_id,branch_name,business_date,opened_at)
    VALUES ('DUP-ROOT','per_account',7,'Owner',1,'Shop',?,?)`).run(rootShift.business_date, new Date().toISOString()), /UNIQUE/,
  'linked children do not weaken same-day root uniqueness')

  sqlite.prepare(`INSERT INTO shift_sessions
    (shift_code,scope_mode,user_id,user_name,branch_id,branch_name,business_date,opened_at)
    VALUES ('HIST-OPEN','per_account',30,'Historic',1,'Shop','2026-02-01','2026-02-01T01:00:00.000Z'),
      ('HIST-NEXT','per_account',30,'Historic',1,'Shop','2026-02-02','2026-02-01T10:00:00.000Z')`).run()
  const historic = sqlite.prepare("SELECT id,revision FROM shift_sessions WHERE shift_code='HIST-OPEN'").get()
  const overlapping = await call('POST', `/${historic.id}/close`, {
    expected_revision: historic.revision, reason: 'Forgot to close', closed_at: '2026-02-01T12:00:00.000Z',
  })
  assert.equal(overlapping.status, 409, 'historic close cannot run into the next existing shift')
  assert.equal((await overlapping.json()).code, 'shift_overlaps_next_segment', 'the refusal is the overlap, not the day bound (the time is inside the shift day)')

  // Real route + transactional SQLite: a lost ack is simulated by ignoring
  // the first success, reopening elsewhere, then replaying the frozen body.
  user = { id: 40, name: 'Retry owner', username: 'retry', permissions: JSON.stringify({ pos: true }) }
  const retryOpened = (await (await call('POST', '/open', { branch_id: 1 })).json()).shift
  const exactClose = { client_request_id: 'shift-close-exact-0001', expected_revision: retryOpened.revision,
    closed_at: new Date().toISOString(), closing_counted_usd: null, closing_counted_khr: 0 }
  assert.equal((await call('POST', `/${retryOpened.id}/close`, exactClose)).status, 200)
  const exactReopen = { client_request_id: 'shift-reopen-exact-0001', expected_revision: 1, reason: 'Second device', opening_float_usd: 7 }
  const retryChildResponse = await call('POST', `/${retryOpened.id}/reopen`, exactReopen)
  assert.equal(retryChildResponse.status, 201)
  const retryChild = (await retryChildResponse.json()).shift
  const auditCount = () => sqlite.prepare('SELECT COUNT(*) n FROM audit_logs').get().n
  const historyCount = () => sqlite.prepare('SELECT COUNT(*) n FROM shift_session_amendments').get().n
  const proofBefore = [auditCount(), historyCount(), sent.length]
  const replayClose = await call('POST', `/${retryOpened.id}/close`, exactClose)
  assert.equal(replayClose.status, 200)
  assert.equal((await replayClose.json()).shift.id, retryOpened.id, 'lost close ack resolves its original segment')
  assert.equal(sqlite.prepare('SELECT closed_at FROM shift_sessions WHERE id=?').get(retryChild.id).closed_at, null,
    'old close counts can never close a continuation created on another device')
  const replayReopen = await call('POST', `/${retryOpened.id}/reopen`, exactReopen)
  assert.equal(replayReopen.status, 200)
  assert.equal((await replayReopen.json()).shift.id, retryChild.id)
  assert.deepEqual([auditCount(), historyCount(), sent.length], proofBefore, 'exact replays add no audit, history or Telegram work')
  assert.equal((await call('POST', `/${retryOpened.id}/close`, { ...exactClose, closing_counted_usd: 99 })).status, 409,
    'reusing a receipt identity with changed counts is rejected')
  assert.equal((await call('POST', `/${retryChild.id}/close`, exactClose)).status, 409, 'a receipt cannot target another shift')
  const exactAmend = { client_request_id: 'shift-amend-exact-0001', expected_revision: 0, reason: 'Note correction', opening_note: 'Counted with the second device' }
  const beforeAmendNotice = sent.length
  assert.equal((await call('PATCH', `/${retryChild.id}`, exactAmend)).status, 200)
  assert.equal(sent.length, beforeAmendNotice + 1, 'amendments schedule the same report refresh as other transitions')
  const afterAmendProof = [auditCount(), historyCount(), sent.length]
  assert.equal((await call('PATCH', `/${retryChild.id}`, exactAmend)).status, 200)
  assert.deepEqual([auditCount(), historyCount(), sent.length], afterAmendProof)
  assert.equal((await call('PATCH', `/${retryChild.id}`, { ...exactAmend, client_request_id: 'shift-amend-stale-0001' })).status, 409)
  // Ten minutes ahead: beyond the five-minute device clock-skew tolerance
  // (routes/shifts.ts withinServerClock), so still a genuine future time.
  // A few seconds ahead is now clamped to the server clock instead --
  // test-shift-close-clock-skew-pure.cjs pins that side.
  const future = new Date(Date.now() + 10 * 60_000).toISOString()
  const cashier = user
  user = { ...user, role_code: 'admin' }
  assert.equal((await call('PATCH', `/${retryChild.id}`, { expected_revision: 1, reason: 'Future open', opened_at: future })).status, 400)
  assert.equal((await call('PATCH', `/${retryOpened.id}`, { expected_revision: 1, reason: 'Future close', closed_at: future })).status, 400)
  user = { ...cashier, permissions: '{}' }
  assert.equal((await call('PATCH', `/${retryChild.id}`, exactAmend)).status, 403, 'receipt replay rechecks revoked action permissions')
  user = { id: 1, name: 'Admin', username: 'admin', role_code: 'admin', permissions: '{}' }
  const exactCancel = { client_request_id: 'shift-cancel-exact-0001', expected_revision: 1, reason: 'Wrong drawer' }
  const cancelProof = [auditCount(), historyCount(), sent.length]
  const cancelRace = await Promise.all([call('POST', `/${retryChild.id}/cancel`, exactCancel), call('POST', `/${retryChild.id}/cancel`, exactCancel)])
  assert.deepEqual(cancelRace.map((response) => response.status), [200, 200], 'concurrent identical requests both receive the one commit receipt')
  assert.deepEqual([auditCount(), historyCount(), sent.length], cancelProof.map((n) => n + 1))
  assert.equal((await call('POST', `/${retryChild.id}/cancel`, exactCancel)).status, 200)
  console.log('PASS exact close/reopen/amend/cancel receipts, lost ack plus another-device reopen, changed identity, stale/revoked requests and future-time guards')

  user = { id: 41, name: 'Legacy owner', username: 'legacy', permissions: JSON.stringify({ pos: true }) }
  const legacyRoot = (await (await call('POST', '/open', { branch_id: 1 })).json()).shift
  const legacyInput = { shift_id: legacyRoot.id, expected_revision: legacyRoot.revision, client_request_id: 'legacy-safe-close-0001', branch_id: 1, closing_counted_usd: 12 }
  assert.equal((await call('POST', '/close', { branch_id: 1, closing_counted_usd: 12 })).status, 400, 'old unpinned close requests fail closed')
  assert.equal((await call('POST', '/close', legacyInput)).status, 200)
  const legacyChild = (await (await call('POST', `/${legacyRoot.id}/reopen`, { expected_revision: 1, reason: 'Other device', opening_float_usd: 2 })).json()).shift
  const legacyProof = [auditCount(), historyCount(), sent.length]
  const legacyReplay = await call('POST', '/close', legacyInput)
  assert.equal(legacyReplay.status, 200)
  assert.equal((await legacyReplay.json()).shift.id, legacyRoot.id)
  assert.equal(sqlite.prepare('SELECT closed_at FROM shift_sessions WHERE id=?').get(legacyChild.id).closed_at, null)
  assert.deepEqual([auditCount(), historyCount(), sent.length], legacyProof)
  assert.equal((await call('POST', '/close', { ...legacyInput, shift_id: legacyChild.id })).status, 409)
  console.log('PASS legacy close rejects missing identity and pins receipt replay across another-device reopen')

  const backupSource = fs.readFileSync(path.join(root, 'src', 'lib', 'backup.ts'), 'utf8')
  assert.match(backupSource, /'shift_sessions'/)
  assert.match(backupSource, /SELECT (?:rowid AS \$\{qid\(cursorAlias\)\}, )?\* FROM \$\{qid\(table\)\}/,
    'dynamic SELECT-star backup includes appended lineage columns without a backup.ts write')
  const backedUpShifts = sqlite.prepare('SELECT * FROM shift_sessions ORDER BY id').all()
  const backedUpAmendments = sqlite.prepare('SELECT * FROM shift_session_amendments ORDER BY id').all()
  // 0237's close figures are children of shift_sessions too; backup.ts lists
  // them after the amendments, so its reverse-order delete removes them first.
  const backedUpCloseFigures = sqlite.prepare('SELECT * FROM shift_close_figures ORDER BY shift_session_id').all()
  assert.ok(backedUpCloseFigures.length > 0, 'the closes above stored their figures')
  sqlite.prepare("INSERT OR REPLACE INTO system_flags(key,value) VALUES ('maintenance',?)").run(JSON.stringify({ mode: 'restore' }))
  sqlite.prepare('DELETE FROM shift_close_figures').run()
  sqlite.prepare('DELETE FROM shift_session_amendments').run()
  assert.doesNotThrow(() => sqlite.prepare('DELETE FROM shift_sessions').run(),
    'maintenance restore can delete a self-referenced root/child table with foreign keys enabled')
  restoreRows(sqlite, 'shift_sessions', backedUpShifts)
  restoreRows(sqlite, 'shift_session_amendments', backedUpAmendments)
  restoreRows(sqlite, 'shift_close_figures', backedUpCloseFigures)
  assert.deepEqual(sqlite.prepare('SELECT * FROM shift_close_figures ORDER BY shift_session_id').all(), backedUpCloseFigures,
    'the close figures round-trip through the restore unchanged')
  assert.equal(sqlite.prepare('SELECT parent_shift_id FROM shift_sessions WHERE id=?').get(replacement.id).parent_shift_id, grandchild.id)
  assert.equal(sqlite.prepare('SELECT cancel_reason FROM shift_sessions WHERE id=?').get(grandchild.id).cancel_reason,
    'Opening was registered against the wrong drawer')
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM shift_session_amendments').get().n, backedUpAmendments.length,
    'full restore retains append-only amendments')

  const legacyRestore = database()
  legacyRestore.prepare(`INSERT INTO shift_sessions
    (id,shift_code,scope_mode,user_id,user_name,branch_id,branch_name,business_date,opened_at,
      opening_float_usd,opening_float_khr,opening_note,closed_at,closing_counted_usd,closing_counted_khr,closing_note,revision)
    VALUES (91,'LEGACY','per_account',44,'Legacy',1,'Shop','2025-12-01','2025-12-01T01:00:00.000Z',
      8,8000,'old backup',NULL,NULL,NULL,NULL,0)`).run()
  const legacyRow = legacyRestore.prepare('SELECT * FROM shift_sessions WHERE id=91').get()
  assert.equal(legacyRow.opening_float_usd, 8)
  assert.equal(legacyRow.opening_float_khr, 8000)
  assert.equal(legacyRow.parent_shift_id, null)
  assert.equal(legacyRow.cancelled_at, null, 'pre-0123 scoped rows restore as unchanged roots with nullable new metadata')
  assert.equal(waited.every((promise) => typeof promise.then === 'function'), true)
  assert.equal(new Set(overviews).size, overviews.length, 'T10: no shift segment is ever scheduled twice')
  for (const id of overviews) {
    assert.ok(sqlite.prepare('SELECT closed_at FROM shift_sessions WHERE id=?').get(id).closed_at, `T10: shift ${id} was scheduled only because it closed`)
  }
  console.log('OK shift lifecycle: linked reopen/cancel, permissions, intervals, atomic audit, backup restore and Telegram scheduling')
}

main().catch((error) => { console.error(error); process.exit(1) })
