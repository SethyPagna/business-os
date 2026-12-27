'use strict'
// A discount above the shop's limit needs an administrator's yes. The till asks for it; this test shows that the server refuses the sale without it, whatever the till sent.
// Drives the real POST /api/sales, POST /api/sales/discount-confirmation and POST /api/settings over in-memory node:sqlite with every migration applied.
//
// Run: node scripts/test-sale-discount-admin-pure.cjs
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const ts = require('typescript')
const { DatabaseSync } = require('node:sqlite')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const root = path.join(__dirname, '..')
let user = null
const audited = []
const stubs = {
  auth: { requireAuth: async (c, next) => { c.set('user', user); return next() }, currentSessionLimitFamily: async () => user.id },
  audit: { audit: async (_env, id, name, action, entity, entityId, details) => { audited.push({ id, name, action, entity, entityId, details }) },
    auditRefusalOnce: async (_env, id, name, route, reason) => { audited.push({ id, name, action: 'step_up_refused', route, reason }) },
    changedFields: () => null, auditChangeColumns: () => ({ old_value: null, new_value: null }), isSecretShapedAuditKey: () => false },
  cache: { bumpVersion: async () => {}, bumpVersions: async () => {}, getVersionWithFallback: async () => 0, getVersionsWithFallback: async (_e, names) => names.map(() => 0), cachedJsonResponse: async (_env, _key, _ttl, fn) => fn() },
  broadcastHub: { broadcast: async () => {} },
  telegram: { formatSaleTelegramLines: () => [], formatSaleStatusTelegramLines: () => [], sendTelegramEvent: async () => false, sendReturnTelegramEvent: async () => false },
  undoAppliers: { recordSaleAddItemsUndoSnapshot: async () => null },
}
const transpile = (file) => ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: file }).outputText
const modules = new Map()
function load(rel) {
  if (modules.has(rel)) return modules.get(rel).exports
  const mod = { exports: {} }
  modules.set(rel, mod)
  const req = (name) => name.startsWith('.') ? (stubs[path.posix.basename(name)] || load(`${path.posix.join(path.posix.dirname(rel), name)}.ts`)) : require(name)
  new Function('require', 'module', 'exports', transpile(path.join(root, 'src', rel)))(req, mod, mod.exports)
  return mod.exports
}
const salesApp = load('routes/sales.ts').default
const ownership = load('lib/offlineSaleOwnership.ts')
const { discountLimitPercent, discountOverLimit } = load('lib/discountLimit.ts')
const { hashPassword } = load('lib/passwordHash.ts')
const adminKeys = load('lib/settingsAdminKeys.ts')
const migrations = fs.readdirSync(path.join(root, 'migrations')).filter((name) => name.endsWith('.sql')).sort().map((name) => fs.readFileSync(path.join(root, 'migrations', name), 'utf8'))
const env = { APP_ENCRYPTION_KEY: 'test-only-key-for-this-file' }

async function shop() {
  const sql = new DatabaseSync(':memory:')
  sql.exec('PRAGMA foreign_keys = OFF;')
  for (const text of migrations) sql.exec(text)
  const meta = (result) => ({ meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } })
  const statement = (text, values = []) => ({
    text, values,
    bind: (...next) => statement(text, next.map((value) => value === undefined ? null : typeof value === 'boolean' ? Number(value) : value)),
    first: async () => sql.prepare(text).get(...values) ?? null,
    all: async () => ({ results: sql.prepare(text).all(...values) }),
    run: async () => meta(sql.prepare(text).run(...values)),
  })
  const DB = {
    prepare: (text) => statement(text),
    async batch(list) {
      sql.exec('BEGIN IMMEDIATE')
      try {
        const results = list.map(({ text, values }) => {
          const prepared = sql.prepare(text)
          if (/^\s*(SELECT|WITH)\b/i.test(text)) return { results: prepared.all(...values), meta: { changes: 0 } }
          if (prepared.columns().length > 0) return { results: prepared.all(...values), meta: { changes: 1 } }
          return meta(prepared.run(...values))
        })
        sql.exec('COMMIT')
        return results
      } catch (error) { sql.exec('ROLLBACK'); throw error }
    },
  }
  seedStockFixture(sql, () => sql.exec(`
    INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES ('exchange_rate','4100','s1'),('change_exchange_rate','4100','s1'),('pos_payment_methods','["ABA Bank","Cash"]','s1');
    INSERT INTO branches(id,name,is_active,is_default) VALUES(1,'Shop',1,1);
    INSERT INTO products(id,name,is_active,stock_quantity,selling_price_usd) VALUES(1,'Serum',1,90,10);
    INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(1,1,90);
  `))
  sql.exec('DELETE FROM users; DELETE FROM roles;')
  sql.prepare("INSERT INTO roles(id,name,code,permissions,is_system) VALUES(1,'Admin','admin','{\"all\":true}',1),(2,'Cashier','cashier','{\"pos\":true}',0)").run()
  const account = sql.prepare('INSERT INTO users(id,username,name,password,role_id,permissions,is_active) VALUES(?,?,?,?,?,?,1)')
  account.run(1, 'Dara', 'Dara', await hashPassword('dara-right', env), 1, '{}')
  account.run(2, 'sok', 'Sok', await hashPassword('sok-right', env), 2, '{}')
  const ctx = { waitUntil: (promise) => { promise?.catch?.(() => {}) }, passThroughOnException() {} }
  const post = async (url, body) => { const response = await salesApp.request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB, ...env }, ctx); return { status: response.status, body: await response.json() } }
  return { sql, ring: (body) => post('/', body), confirm: (body) => post('/discount-confirmation', body), sales: () => sql.prepare('SELECT COUNT(*) AS n FROM sales').get().n,
    limit: (value) => value === null ? sql.prepare("DELETE FROM settings WHERE key='pos_discount_admin_percent'").run() : sql.prepare("INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES('pos_discount_admin_percent',?,'s1')").run(value) }
}
const dara = { id: 1, name: 'Dara', username: 'Dara', role_code: 'admin', permissions: '{}', role_permissions: '{"all":true}', organization_id: null }
const sok = { id: 2, name: 'Sok', username: 'sok', role_code: 'cashier', permissions: '{}', role_permissions: '{"pos":true}', organization_id: null }
let seq = 0
/** One line of 10.00 with a discount by hand: { percent } or { amount }. */
const line = ({ percent, amount } = {}) => {
  const off = percent != null ? percent / 10 : amount ?? 0, total = Math.round((10 - off) * 10000) / 10000
  return { product_id: 1, quantity: 1, branch_id: 1, client_line_key: `line-${++seq}`, pricing_source: 'selling', applied_price_usd: total,
    ...(off ? { manual_discount_type: percent != null ? 'percent' : 'fixed', manual_discount_value: percent ?? amount } : {}),
    pricing_quote: { gross_usd: 10, product_discount_usd: 0, manual_discount_usd: off, total_usd: total, total_khr: Math.round(total * 4100 * 10000) / 10000 } }
}
const order = (items, saleDiscount = 0, fields = {}) => {
  const total = Math.round((items.reduce((sum, item) => sum + item.pricing_quote.total_usd, 0) - saleDiscount) * 100) / 100
  return { offline_owner: ownership.canonicalOfflineSaleOwner(user, 'http://localhost/'), money_precision_version: 1, branch_id: 1, payment_currency: 'USD', exchange_rate: 4100, items, discount_usd: saleDiscount,
    payment_details: [{ method: 'ABA Bank', amount_usd: total, amount_khr: 0 }], amount_paid_usd: total, amount_paid_khr: 0, client_request_id: `sale-${++seq}`, ...fields }
}
let passed = 0
async function check(name, run) { await run(); passed += 1; console.log(`PASS ${name}`) }

;(async () => {
  await check('the rule: above the limit, by hand, on a line and on the whole sale', () => {
    for (const [setting, limit] of [[undefined, 20], [null, 20], ['', 20], ['20', 20], ['0', 0], ['12.5', 12.5], ['100', 100], ['-1', 20], ['101', 20], ['twenty', 20]]) assert.equal(discountLimitPercent(setting), limit, `setting ${setting}`)
    const row = (total_usd, manual_discount_usd, key = 'a') => ({ key, total_usd, manual_discount_usd })
    assert.equal(discountOverLimit([row(8, 2)], 0, 20), null, 'exactly 20% is allowed')
    assert.equal(discountOverLimit([row(7.9973, 1.9994)], 0, 20), null, 'a rounded 20% is allowed')
    assert.deepEqual(discountOverLimit([row(7.99, 2.01)], 0, 20), { highest: 20.1, sale: 20.1, lines: [{ key: 'a', percent: 20.1 }] }, 'one cent more is not')
    assert.deepEqual(discountOverLimit([row(90, 0), row(5, 5, 'b')], 0, 20), { highest: 50, sale: null, lines: [{ key: 'b', percent: 50 }] }, 'one line, also in a large sale')
    assert.deepEqual(discountOverLimit([row(8.5, 1.5)], 0.85, 20), { highest: 23.5, sale: 23.5, lines: [] }, 'a line discount and a sale discount count together')
    assert.deepEqual(discountOverLimit([row(0, 10)], 0, 20), { highest: 100, sale: 100, lines: [{ key: 'a', percent: 100 }] }, 'a gift')
    assert.equal(discountOverLimit([row(0, 10)], 0, 0), null, '0 is no limit')
    assert.equal(discountOverLimit([row(0, 0)], 0, 20), null, 'a line that costs nothing has no discount')
  })
  await check('the till and the server use one rule', () => {
    const [server, page] = ['src/lib', '../frontend/src/utils'].map((folder) => fs.readFileSync(path.join(root, folder, 'discountLimit.ts'), 'utf8').replaceAll('\r\n', '\n'))
    assert.equal(page, server)
  })
  await check('a sale up to the limit is recorded, one above it is refused and writes nothing', async () => {
    const now = await shop()
    user = sok
    assert.equal((await now.ring(order([line({ percent: 20 })], 0))).status, 200, '20% on a line')
    assert.equal((await now.ring(order([line({ amount: 2 })], 0))).status, 200, 'the same as an amount')
    assert.equal((await now.ring(order([line()], 2))).status, 200, '20% on the sale')
    const cases = [['a line in percent', order([line({ percent: 25 })]), 25], ['a line as an amount', order([line({ amount: 2.5 })]), 25], ['the whole sale', order([line()], 3), 30], ['both together', order([line({ percent: 15 })], 0.85), 23.5]]
    for (const [name, body, percent] of cases) {
      const refused = await now.ring(body)
      assert.deepEqual([refused.status, refused.body], [409, { error: 'An admin must confirm a discount above 20%.', code: 'discount_admin_required', params: { limit: 20, percent } }], name)
    }
    user = dara
    assert.equal((await now.ring(order([line({ percent: 25 })]))).body.code, 'discount_admin_required', 'also for an administrator who has not confirmed it')
    assert.equal(now.sales(), 3)
    now.limit('0')
    assert.equal((await now.ring(order([line({ percent: 90 })]))).status, 200, '0 is no limit')
    now.limit('50')
    assert.equal((await now.ring(order([line({ percent: 50 })]))).status, 200)
    assert.equal((await now.ring(order([line({ percent: 51 })]))).body.params.limit, 50)
  })
  await check('an administrator confirms with their own name and password, for this sale only', async () => {
    const now = await shop()
    user = sok
    const body = order([line({ percent: 30 })])
    const ask = (fields) => now.confirm({ client_request_id: body.client_request_id, percent: 30, admin_username: 'dara', currentPassword: 'dara-right', ...fields })
    audited.length = 0
    const refusals = []
    for (const fields of [{ currentPassword: 'wrong' }, { admin_username: 'sok', currentPassword: 'sok-right' }, { admin_username: 'nobody' }]) refusals.push(await ask(fields))
    for (const refusal of refusals) assert.deepEqual([refusal.status, refusal.body], [403, { success: false, error: 'This is not the username and password of an admin.', code: 'admin_confirmation_refused' }], 'a wrong password, a cashier and an unknown name get one answer')
    assert.equal((await ask({ currentPassword: '' })).body.code, 'admin_confirmation_required')
    assert.equal((await ask({ admin_username: '', currentPassword: 'sok-right' })).body.code, 'admin_confirmation_required', 'the cashier cannot confirm alone')
    assert.doesNotMatch(JSON.stringify(audited), /right|wrong/, 'no password in the audit log')
    assert.ok(audited.every((row) => row.action === 'step_up_refused' && row.id === 2))

    const yes = await ask({})
    assert.deepEqual([yes.status, yes.body.percent, yes.body.confirmed_by], [200, 30, 'Dara'])
    const ticket = yes.body.ticket
    const refused = async (name, sale) => assert.equal((await now.ring(sale)).body.code, 'discount_admin_required', name)
    await refused('another sale', order([line({ percent: 30 })], 0, { discount_ticket: ticket }))
    await refused('a larger discount', { ...order([line({ percent: 31 })], 0, { discount_ticket: ticket }), client_request_id: body.client_request_id })
    await refused('a changed ticket', { ...body, discount_ticket: ticket.replace(/^1\.3000/, '1.9900') })
    for (const wrong of ['', 'x', '1.3000.', `${ticket}.x`, 7, null, { ticket }]) await refused(`not a ticket: ${JSON.stringify(wrong)}`, { ...body, discount_ticket: wrong })
    user = { ...sok, id: 3 }
    await refused('another account', { ...body, offline_owner: ownership.canonicalOfflineSaleOwner(user, 'http://localhost/'), discount_ticket: ticket })
    user = sok
    now.sql.prepare('UPDATE users SET is_active=0 WHERE id=1').run()
    await refused('the administrator has left', { ...body, discount_ticket: ticket })
    now.sql.prepare('UPDATE users SET is_active=1 WHERE id=1').run()
    assert.equal(now.sales(), 0)

    audited.length = 0
    const sold = await now.ring({ ...body, discount_ticket: ticket })
    assert.equal(sold.status, 200, JSON.stringify(sold.body))
    assert.deepEqual(audited.map(({ id, action, entity, entityId, details }) => ({ id, action, entity, entityId, details })), [{ id: 2, action: 'discount_confirmed', entity: 'sale', entityId: sold.body.id,
      details: { receipt_number: sold.body.receiptNumber, percent: 30, limit: 20, confirmed_by: { id: 1, name: 'Dara' } } }], 'the record says who sold and who confirmed')
    const again = await now.ring({ ...body, discount_ticket: ticket })
    assert.deepEqual([again.body.duplicate, now.sales()], [true, 1], 'the same request is the same sale')
  })
  await check('an administrator at the till confirms with their own password alone', async () => {
    const now = await shop()
    user = dara
    const body = order([line({ percent: 30 })])
    assert.equal((await now.confirm({ client_request_id: body.client_request_id, percent: 30, currentPassword: 'wrong' })).body.code, 'admin_confirmation_refused')
    const yes = await now.confirm({ client_request_id: body.client_request_id, percent: 30, currentPassword: 'dara-right' })
    assert.equal((await now.ring({ ...body, discount_ticket: yes.body.ticket })).status, 200)
  })
  await check('passwords cannot be tried without end, and a wrong question is refused', async () => {
    const now = await shop()
    user = sok
    const ask = (fields) => now.confirm({ client_request_id: 'one', percent: 30, admin_username: 'dara', currentPassword: 'wrong', ...fields })
    for (let n = 0; n < 10; n += 1) assert.equal((await ask({})).status, 403)
    const stopped = await ask({ currentPassword: 'dara-right' })
    assert.deepEqual([stopped.status, stopped.body.code], [429, 'current_password_rate_limited'])
    for (const fields of [{ percent: 0 }, { percent: 101 }, { percent: 'x' }, { client_request_id: '' }]) assert.equal((await ask(fields)).status, 400)
    user = { ...sok, role_permissions: '{}' }
    assert.equal((await ask({})).status, 403, 'an account that may not sell')
  })
  await check('only an administrator changes the limit', () => {
    assert.equal(adminKeys.firstChangedAdminOnlySettingKey(['pos_discount_admin_percent'], {}, () => '90'), 'pos_discount_admin_percent')
    assert.equal(adminKeys.firstChangedAdminOnlySettingKey(['pos_discount_admin_percent'], { pos_discount_admin_percent: '30' }, () => '30'), null, 'a saved form that leaves it as it is passes')
    const settings = fs.readFileSync(path.join(root, 'src', 'routes', 'settings.ts'), 'utf8')
    assert.match(settings, /code: 'invalid_discount_limit' \}, 400\)/)
  })
  console.log(`\n${passed} checks passed`)
})().catch((error) => { console.error(error); process.exit(1) })
