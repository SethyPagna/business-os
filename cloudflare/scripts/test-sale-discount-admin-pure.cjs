'use strict'
// A discount above the shop's limit, or a price below cost, needs somebody else's yes. The till asks for it; this test shows that the server refuses the sale without it, whatever
// the till sent, and that a yes is good for that order alone. Drives the real routes (sales, the review queue's approve and reject) over in-memory node:sqlite with every migration.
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
const audited = [], pushed = [], announced = []
const stubs = {
  auth: { requireAuth: async (c, next) => { c.set('user', user); return next() }, currentSessionLimitFamily: async () => user.id },
  audit: { audit: async (_env, id, name, action, entity, entityId, details) => { audited.push({ id, name, action, entity, entityId, details }) },
    auditRefusalOnce: async (_env, id, name, route, reason) => { audited.push({ id, name, action: 'step_up_refused', route, reason }) },
    buildAuditStatement: (...args) => load('lib/audit.ts').buildAuditStatement(...args), changedFields: () => null, auditChangeColumns: () => ({ old_value: null, new_value: null }), isSecretShapedAuditKey: () => false },
  cache: { bumpVersion: async () => {}, bumpVersions: async () => {}, getVersionWithFallback: async () => 0, getVersionsWithFallback: async (_e, names) => names.map(() => 0), cachedJsonResponse: async (_env, _key, _ttl, fn) => fn() },
  broadcastHub: { broadcast: async (_env, channel, payload) => { pushed.push([channel, payload]) } },
  telegram: { formatSaleTelegramLines: () => [], formatSaleStatusTelegramLines: () => [], sendTelegramEvent: async () => false, sendReturnTelegramEvent: async () => false },
  undoAppliers: { recordSaleAddItemsUndoSnapshot: async () => null },
}
globalThis[Symbol.for('business-os.review-alert.v1')] = { announce: async (_env, event) => { announced.push(event) }, nameBeforeChange: async () => null }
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
const reviewApp = load('routes/reviewQueue.ts').default
const ownership = load('lib/offlineSaleOwnership.ts')
const { discountAsked, discountCovered, discountLimitPercent, discountNeed, discountStillAsAsked } = load('lib/discountLimit.ts')
const { hashPassword } = load('lib/passwordHash.ts')
const adminKeys = load('lib/settingsAdminKeys.ts')
const migrations = fs.readdirSync(path.join(root, 'migrations')).filter((name) => name.endsWith('.sql')).sort().map((name) => fs.readFileSync(path.join(root, 'migrations', name), 'utf8'))
const env = { APP_ENCRYPTION_KEY: 'test-only-key-for-this-file' }

const [COMB, GIFT, BRUSH, BALM] = [25, 26, 27, 28]
async function shop(limit = '20') {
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
  // Serum: 10.00, wholesale 7.00, cost 6.00. Cream: 10.00 with a running promotion of 40%, cost 7.00. Soap: 10.00, no cost known. Mask: 5.00, cost 6.00 (sold below cost by its own price).
  // Comb: 10.00, a wholesale price of 0. Gift: no price of its own, cost 6.00. Brush: 10.00, its cost of 9.00 only in riel. Balm: 10.00, cost 9.00, every piece of it with a received date.
  seedStockFixture(sql, () => sql.exec(`
    INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES ('exchange_rate','4100','s1'),('change_exchange_rate','4100','s1'),('pos_payment_methods','["ABA Bank","Cash"]','s1');
    INSERT INTO branches(id,name,is_active,is_default) VALUES(1,'Shop',1,1);
    INSERT INTO products(id,name,is_active,stock_quantity,selling_price_usd,wholesale_price_usd,cost_price_usd,cost_price_khr) VALUES(1,'Serum',1,90,10,7,6,NULL),(3,'Soap',1,90,10,NULL,0,0),(4,'Mask',1,90,5,NULL,6,NULL),
      (${COMB},'Comb',1,90,10,0,0,0),(${GIFT},'Gift',1,90,0,NULL,6,NULL),(${BRUSH},'Brush',1,90,10,NULL,0,36900),(${BALM},'Balm',1,90,10,NULL,9,NULL);
    INSERT INTO products(id,name,is_active,stock_quantity,selling_price_usd,cost_price_usd,discount_enabled,discount_type,discount_percent) VALUES(2,'Cream',1,90,10,7,1,'percent',40);
    INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(1,1,90),(2,1,90),(3,1,90),(4,1,90),(${COMB},1,90),(${GIFT},1,90),(${BRUSH},1,90),(${BALM},1,90);
    INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,is_active) VALUES(801,${BALM},'k801','L1','2026-01-01',1);
    INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(801,1,90);
  `))
  sql.exec('DELETE FROM users; DELETE FROM roles;')
  sql.prepare("INSERT INTO roles(id,name,code,permissions,is_system) VALUES(1,'Admin','admin','{\"all\":true}',1),(2,'Cashier','cashier','{\"pos\":true}',0),(3,'Reviewer','reviewer','{\"pos\":true,\"review\":true,\"product_cost_view\":true}',0),(4,'Reads','reads','{\"pos\":true,\"review\":true}',0)").run()
  const account = sql.prepare('INSERT INTO users(id,username,name,password,role_id,permissions,is_active) VALUES(?,?,?,?,?,?,1)')
  account.run(1, 'dara', 'Dara', await hashPassword('dara-right', env), 1, '{}')
  account.run(2, 'sok', 'Sok', await hashPassword('sok-right', env), 2, '{}')
  account.run(3, 'pich', 'Pich', 'x', 3, '{}')
  account.run(4, 'vanna', 'Vanna', 'x', 4, '{}')
  const ctx = { waitUntil: (promise) => { promise?.catch?.(() => {}) }, passThroughOnException() {} }
  const call = async (app, method, url, body) => {
    const response = await app.request(url, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, { DB, ...env }, ctx)
    return { status: response.status, body: await response.json() }
  }
  const setLimit = (value) => value === null ? sql.prepare("DELETE FROM settings WHERE key='pos_discount_admin_percent'").run() : sql.prepare("INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES('pos_discount_admin_percent',?,'s1')").run(value)
  setLimit(limit)
  return {
    sql, limit: setLimit, cost: (id, usd) => seedStockFixture(sql, () => sql.exec(`UPDATE products SET cost_price_usd=${usd} WHERE id=${id}`)), ring: (body) => call(salesApp, 'POST', '/', body),
    ask: (body, fields = {}) => call(salesApp, 'POST', '/discount-requests', { ...body, discount_reason: 'Regular customer', ...fields }),
    request: (id) => call(salesApp, 'GET', `/discount-requests/${id}`), end: (id) => call(salesApp, 'POST', `/discount-requests/${id}/end`, {}), waiting: async () => (await call(salesApp, 'GET', '/discount-requests')).body.requests,
    approvers: async () => (await call(salesApp, 'GET', '/discount-approvers')).body.approvers.map((person) => person.name),
    approve: (id) => call(reviewApp, 'POST', `/${id}/approve`, {}), reject: (id, reason) => call(reviewApp, 'POST', `/${id}/reject`, { reason }), review: (method, url, body) => call(reviewApp, method, url, body),
    discounts: () => sql.prepare("SELECT * FROM audit_logs WHERE action='discount_confirmed' ORDER BY id").all().map((row) => ({ ...row, details: JSON.parse(row.details) })),
    sales: () => sql.prepare('SELECT COUNT(*) AS n FROM sales').get().n, statuses: () => sql.prepare('SELECT status FROM pending_actions ORDER BY id').all().map((row) => row.status),
    edit: (url, body) => call(salesApp, 'POST', url, body), saleId: () => sql.prepare('SELECT MAX(id) AS id FROM sales').get().id, sale: (id) => sql.prepare('SELECT * FROM sales WHERE id=?').get(id), line: (id) => sql.prepare('SELECT * FROM sale_items WHERE sale_id=?').get(id),
  }
}
const person = (id, username, role) => ({ id, name: username, username, role_code: role, permissions: '{}', organization_id: null })
const dara = { ...person(1, 'dara', 'admin'), role_permissions: '{"all":true}' }
const sok = { ...person(2, 'sok', 'cashier'), role_permissions: '{"pos":true}' }
const pich = { ...person(3, 'pich', 'reviewer'), role_permissions: '{"pos":true,"review":true,"product_cost_view":true}' }
const vanna = { ...person(4, 'vanna', 'reads'), role_permissions: '{"pos":true,"review":true}' }
const as = async (who, run) => { const before = user; user = who; try { return await run() } finally { user = before } }

let seq = 0
const cents4 = (value) => Math.round(value * 10000) / 10000
/** One line, priced as the till prices it. `typed` is a price typed over the shown one; `percent` and `amount` are a discount by hand; `promotion` is what a running promotion takes off. */
const line = ({ product = 1, price = 10, quantity = 1, typed, tag, percent, amount, promotion = 0, source } = {}) => {
  const gross = cents4((typed ?? price) * quantity), after = cents4(gross - promotion * quantity), off = percent != null ? cents4(after * percent / 100) : cents4((amount ?? 0) * quantity), total = cents4(after - off)
  return { product_id: product, quantity, branch_id: 1, client_line_key: `line-${++seq}`, pricing_source: source ?? (typed != null ? 'manual' : promotion ? 'promotion' : 'selling'), applied_price_usd: total / quantity,
    ...(typed != null ? { selling_price_input_usd: typed } : {}), ...(tag ? { display_price_mode: tag } : {}),
    ...(off ? { manual_discount_type: percent != null ? 'percent' : 'fixed', manual_discount_value: percent ?? amount } : {}),
    pricing_quote: { gross_usd: gross, product_discount_usd: cents4(promotion * quantity), manual_discount_usd: off, total_usd: total, total_khr: cents4(total * 4100) } }
}
const paidFor = (items, saleDiscount = 0) => {
  const total = Math.round((items.reduce((sum, item) => sum + item.pricing_quote.total_usd, 0) - saleDiscount) * 100) / 100
  return { payment_details: [{ method: 'ABA Bank', amount_usd: total, amount_khr: 0 }], amount_paid_usd: total }
}
const order = (items, saleDiscount = 0, fields = {}) => {
  return { offline_owner: ownership.canonicalOfflineSaleOwner(user, 'http://localhost/'), money_precision_version: 1, branch_id: 1, payment_currency: 'USD', exchange_rate: 4100, items, discount_usd: saleDiscount,
    ...paidFor(items, saleDiscount), amount_paid_khr: 0, client_request_id: `sale-${++seq}`, ...fields }
}
let passed = 0, failed = 0
async function check(name, run) {
  try { await run(); passed += 1; console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}\n`, error) }
}

;(async () => {
  user = sok
  await check('the rule: above the limit by hand, or below cost, on a line and on the whole sale', () => {
    for (const [setting, limit] of [[undefined, 0], [null, 0], ['', 0], [' ', 0], ['0', 0], ['20', 20], ['12.5', 12.5], ['100', 100], ['-1', 20], ['101', 20], ['twenty', 20]]) assert.equal(discountLimitPercent(setting), limit, `setting ${setting}`)
    const row = (total_usd, off_by_hand_usd, key = 'a', cost_usd = null) => ({ key, product_id: 1, quantity: 1, total_usd, off_by_hand_usd, cost_usd })
    const lineOnly = (percent, below_cost = false, key = 'a') => ({ percent, below_cost, sale: null, lines: [{ key, percent, below_cost }] })
    assert.equal(discountNeed([row(8, 2)], 0, 20), null, 'exactly 20% is allowed')
    assert.equal(discountNeed([row(7.9973, 1.9994)], 0, 20), null, 'a rounded 20% is allowed')
    assert.deepEqual(discountNeed([row(7.99, 2.01)], 0, 20), lineOnly(20.1), 'one cent more is not')
    assert.deepEqual(discountNeed([row(90, 0), row(5, 5, 'b')], 0, 20), lineOnly(50, false, 'b'), 'one line, also in a large sale')
    assert.deepEqual(discountNeed([row(8.5, 1.5)], 0.85, 20), { percent: 23.5, below_cost: false, sale: { percent: 23.5, below_cost: false }, lines: [] }, 'a line discount and a sale discount count together')
    assert.deepEqual(discountNeed([row(0, 10)], 0, 20), lineOnly(100), 'a gift')
    assert.equal(discountNeed([row(0, 10, 'a', 6)], 0, 0), null, '0 is no rule at all')
    assert.equal(discountNeed([row(0, 0)], 0, 20), null, 'a line that costs nothing has no discount')
    assert.deepEqual(discountNeed([row(9, 1, 'a', 9.5)], 0, 20), lineOnly(null, true), 'a small discount below cost')
    assert.equal(discountNeed([row(9, 1, 'a', 9)], 0, 20), null, 'down to the cost is allowed')
    assert.equal(discountNeed([row(9, 0, 'a', 9.5)], 0, 20), null, "the shop's own price below cost is not the cashier's")
    assert.deepEqual(discountNeed([row(10, 0, 'a', 9.5)], 1, 20), { percent: null, below_cost: true, sale: { percent: null, below_cost: true }, lines: [] }, 'the sale discount takes the line below its cost')
    assert.deepEqual(discountNeed([row(5, 5, 'a', 6)], 0, 100), lineOnly(null, true), 'at 100 only a price below cost asks')
    const lines = [row(5, 5), row(10, 0, 'b')], need = discountNeed(lines, 0, 20), asked = discountAsked(lines, 0)
    assert.equal(discountCovered(need, asked, lines, 0), true)
    assert.equal(discountCovered(need, asked, [lines[0], row(20, 0, 'c')], 0), true, 'another line without a discount may change')
    for (const changed of [{ quantity: 2 }, { total_usd: 4.99 }, { total_usd: 5.01 }, { product_id: 2 }, { key: 'z' }]) assert.equal(discountStillAsAsked(asked, [{ ...lines[0], ...changed }, lines[1]], 0), false, JSON.stringify(changed))
    const whole = discountAsked(lines, 6)
    assert.equal(discountStillAsAsked(whole, lines, 6), true)
    assert.equal(discountStillAsAsked(whole, [lines[0], row(9, 0, 'b')], 6), false, 'a yes to the whole sale is about every line')
    assert.equal(discountStillAsAsked(whole, lines, 7), false)
    assert.equal(discountStillAsAsked(whole, [...lines, row(1, 0, 'c')], 6), false)
  })
  await check('the till and the server use one rule', () => {
    const [server, page] = ['src/lib', '../frontend/src/utils'].map((folder) => fs.readFileSync(path.join(root, folder, 'discountLimit.ts'), 'utf8').replaceAll('\r\n', '\n'))
    assert.equal(page, server)
    const typed = ['src/lib/discountApproval.ts', '../frontend/src/components/pos/posCore.ts'].map((file) => /\/\*\* What was taken off each line by hand[\s\S]*?\n}\n/.exec(fs.readFileSync(path.join(root, file), 'utf8').replaceAll('\r\n', '\n'))?.[0])
    assert.ok(typed[0]); assert.equal(typed[1], typed[0])
  })
  await check('a sale up to the limit is recorded, one above it is refused and writes nothing', async () => {
    const now = await shop()
    for (const [name, body] of [['20% on a line', order([line({ percent: 20 })])], ['the same as an amount', order([line({ amount: 2 })])], ['20% on the sale', order([line()], 2)], ['a price typed 20% lower', order([line({ typed: 8 })])], ['a higher price', order([line({ typed: 12 })])],
      ['a higher price and 20% off it', order([line({ typed: 12, percent: 20 })])], ['the wholesale price on a wholesale line', order([line({ typed: 7, tag: 'wholesale' })])]]) assert.equal((await now.ring(body)).status, 200, name)
    const recorded = now.sales()
    const cases = [['a line in percent', order([line({ percent: 25 })]), 25], ['a line as an amount', order([line({ amount: 2.5 })]), 25], ['the whole sale', order([line()], 3), 30], ['both together', order([line({ percent: 15 })], 0.85), 23.5],
      ['a lower price typed', order([line({ typed: 7.5 })]), 25], ['a lower price typed and a discount on it', order([line({ typed: 9, percent: 15 })]), 23.5], ['three pieces', order([line({ typed: 7, quantity: 3 })]), 30]]
    for (const [name, body, percent] of cases) {
      const refused = await now.ring(body)
      assert.deepEqual([refused.status, refused.body.code, refused.body.params.limit, refused.body.params.percent], [409, 'discount_ok_required', 20, percent], name)
      assert.match(refused.body.error, /^This price needs an OK: reload the page to ask for it\. .*[ក-៿]/, 'a till page from before the request shows this text as it is, in both languages')
    }
    assert.equal(now.sales(), recorded)
    for (const off of ['0', '', null]) {
      now.limit(off)
      assert.equal((await now.ring(order([line({ percent: 90 })]))).status, 200, `no rule with ${off}: also below cost`)
    }
    now.limit('50')
    assert.equal((await now.ring(order([line({ product: 3, percent: 50 })]))).status, 200)
    assert.equal((await now.ring(order([line({ product: 3, percent: 51 })]))).body.params.limit, 50)
  })
  await check('a price below cost is refused without saying why, a promotion never is', async () => {
    const now = await shop()
    now.cost(1, 9)
    for (const [name, body] of [['5% off', order([line({ percent: 5, amount: undefined }), line({ product: 3 })]) ], ['typed', order([line({ typed: 8.5 })])], ['on the whole sale', order([line(), line({ product: 3 })], 2.5)]]) {
      const answer = await now.ring(body)
      if (name === '5% off') { assert.equal(answer.status, 200, '9.50 is above the cost of 9.00'); continue }
      assert.deepEqual([answer.status, answer.body.code, answer.body.params.percent], [409, 'discount_ok_required', null], name)
      assert.doesNotMatch(JSON.stringify(answer.body), /cost|below|9(\.0+)?[^0-9]/i, `${name}: the cashier is not told why`)
    }
    assert.equal((await now.ring(order([line({ percent: 10 })]))).status, 200, 'down to the cost')
    assert.equal((await now.ring(order([line({ product: 3, percent: 20 })]))).status, 200, 'a product whose cost is not known')
    assert.equal((await now.ring(order([line({ product: 4, price: 5 })]))).status, 200, "the shop's own price")
    assert.equal((await now.ring(order([line({ product: 2, promotion: 4 })]))).status, 200, 'the promotion alone, 40% and below cost')
    assert.equal((await now.ring(order([line({ product: 2, promotion: 4, percent: 1 })]))).body.code, 'discount_ok_required', 'a discount on top of it, below cost')
    now.cost(2, 0)
    assert.equal((await now.ring(order([line({ product: 2, typed: 5 })]))).status, 200, 'a typed price is compared with the promotion price: 5.00 is 16.67% below 6.00')
    assert.equal((await now.ring(order([line({ product: 2, typed: 4.5 })]))).body.params.percent, 25)
  })
  await check('an administrator needs nobody, and the sale keeps who gave the discount', async () => {
    const now = await shop()
    await as(dara, async () => {
      const sold = await now.ring(order([line({ percent: 50 })]))
      assert.equal(sold.status, 200)
      const [record, ...more] = now.discounts()
      assert.deepEqual([more.length, record.entity_id, record.details.percent, record.details.below_cost, record.details.confirmed_by], [0, String(sold.body.id), 50, true, { id: 1, name: 'dara' }])
      assert.equal((await now.ask(order([line({ percent: 50 })]))).body.request, null, 'there is nothing to ask')
    })
    assert.deepEqual(now.statuses(), [])
  })
  await check('ask, approve, sell: one yes for this order alone', async () => {
    const now = await shop()
    pushed.length = 0; announced.length = 0
    const body = order([line({ percent: 50, quantity: 2 }), line({ product: 3 })])
    for (const [reason, code] of [['', 'discount_reason_required'], ['   ', 'discount_reason_required'], ['x'.repeat(201), 'discount_reason_required']]) assert.equal((await now.ask(body, { discount_reason: reason })).body.code, code)
    assert.deepEqual(await now.approvers(), ['dara', 'pich'], 'administrators and reviewers who may see costs, by the name every record shows')
    for (const nobody of [2, 4, 99, 'x']) assert.equal((await now.ask(body, { send_to: nobody })).body.code, 'discount_approver_unknown', `send to ${nobody}`)
    assert.equal((await now.ask(order([line()]))).body.request, null, 'an order without such a discount needs no yes')
    assert.deepEqual([now.statuses(), pushed.length, now.sales()], [[], 0, 0])
    const asked = await now.ask(body)
    const { id } = asked.body.request
    assert.deepEqual([asked.status, asked.body.request.status, asked.body.request.percent, asked.body.request.by], [200, 'open', 50, null], JSON.stringify(asked.body))
    assert.doesNotMatch(JSON.stringify(asked.body), /cost/, 'the till is not told')
    assert.doesNotMatch(JSON.stringify((await now.review('GET', '/mine')).body), /cost/, 'nor in the list of own requests')
    assert.deepEqual([pushed, announced.map((event) => [event.kind, event.row.section, event.row.action_type])], [[['pendingActions', { id, status: 'open', action: 'discount' }]], [['created', 'pos', 'discount']]])
    assert.equal(now.sales(), 0, 'asking records no sale')

    const withRequest = { ...body, discount_request_id: id }
    assert.deepEqual([(await now.ring(withRequest)).body.code, (await now.ring(body)).body.code], ['discount_ok_waiting', 'discount_ok_required'])
    assert.deepEqual(await now.waiting(), [], 'the cashier has nothing to answer')
    assert.deepEqual(await as(vanna, now.waiting), [], 'a reviewer who may not see costs is not asked')
    const [card] = await as(dara, now.waiting)
    assert.deepEqual({ ...card, created_at: '' }, { id, percent: 50, item: { name: 'Serum', quantity: 2 }, item_count: 1, before_usd: 20, after_usd: 10, reason: 'Regular customer', who: 'sok', branch: 'Shop', below_cost: true, created_at: '' })
    assert.equal((await now.approve(id)).status, 403, 'not by the cashier')
    assert.equal((await as({ ...pich, id: 2 }, () => now.approve(id))).body.code, 'review_self_approval', 'nobody approves their own request')
    assert.equal((await as(vanna, () => now.approve(id))).body.code, 'review_action_full_required')
    assert.equal((await as(pich, () => now.approve(id))).status, 200)
    assert.equal((await as(dara, () => now.approve(id))).status, 409, 'the first answer counts')
    assert.deepEqual([(await now.request(id)).body.request.status, (await now.request(id)).body.request.by], ['approved', 'pich'])
    assert.equal((await as(vanna, () => now.request(id))).status, 404, "somebody else's request")

    // Paid in full, so that nothing but the price is in the way.
    const refused = async (name, sale, who = sok) => assert.equal((await as(who, () => now.ring({ ...sale, ...paidFor(sale.items, sale.discount_usd) }))).body.code, 'discount_ok_required', name)
    const [asIs, other] = body.items
    await refused('another sale number', { ...withRequest, client_request_id: 'sale-other' })
    await refused('one piece more', { ...withRequest, items: [{ ...line({ percent: 50, quantity: 3 }), client_line_key: asIs.client_line_key }, other] })
    await refused('a lower price', { ...withRequest, items: [{ ...line({ percent: 51, quantity: 2 }), client_line_key: asIs.client_line_key }, other] })
    await refused('another product', { ...withRequest, items: [{ ...line({ product: 3, percent: 50, quantity: 2 }), client_line_key: asIs.client_line_key }, other] })
    await refused('another line', { ...withRequest, items: [line({ percent: 50, quantity: 2 }), other] })
    await refused('a second discounted line', { ...withRequest, items: [asIs, line({ product: 3, percent: 30 })] })
    await refused('a discount on the whole sale on top', { ...withRequest, discount_usd: 1 })
    await as({ ...sok, id: 5 }, async () => refused('another person', { ...withRequest, offline_owner: ownership.canonicalOfflineSaleOwner(user, 'http://localhost/') }, user))
    for (const wrong of [id + 1, 0, -1, 'x', null, { id }]) await refused(`not that request: ${JSON.stringify(wrong)}`, { ...body, discount_request_id: wrong })
    now.sql.prepare(`UPDATE pending_actions SET payload_json=json_set(payload_json,'$.branch_id',2) WHERE id=?`).run(id)
    await refused('another branch', withRequest)
    now.sql.prepare(`UPDATE pending_actions SET payload_json=json_set(payload_json,'$.branch_id',1) WHERE id=?`).run(id)
    assert.equal(now.sales(), 0)

    const paid = order([asIs, { ...line({ product: 3, quantity: 2 }) }], 0, { client_request_id: body.client_request_id, discount_request_id: id })
    const sold = await now.ring(paid)
    assert.equal(sold.status, 200, `another line without a discount may change: ${JSON.stringify(sold.body)}`)
    const [record, ...more] = now.discounts(), { confirmed_at: at, ...details } = record.details
    assert.match(at, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/)
    assert.deepEqual([more.length, record.user_id, record.entity, record.entity_id, details], [0, 2, 'sale', String(sold.body.id),
      { receipt_number: sold.body.receiptNumber, request_id: id, percent: 50, limit: 20, below_cost: true, reason: 'Regular customer', asked_by: 'sok', confirmed_by: { id: 3, name: 'pich' } }], 'the record says who asked, why, who approved and when')
    assert.deepEqual([(await now.ring(paid)).body.duplicate, now.sales()], [true, 1], 'the same request is the same sale')
    await refused('the same yes for a new sale', { ...paid, client_request_id: 'sale-again' })
  })
  await check('sent to one person, only that person is asked', async () => {
    const now = await shop()
    const { id } = (await now.ask(order([line({ percent: 30 })]), { send_to: 3 })).body.request
    assert.deepEqual([(await as(dara, now.waiting)).length, (await as(pich, now.waiting)).map((card) => card.id)], [0, [id]])
    assert.equal((await as(dara, () => now.approve(id))).status, 200, 'an administrator can still answer it on the Review page')
  })
  await check('rejected, asked again, withdrawn, out of time', async () => {
    const now = await shop()
    const body = order([line({ percent: 30 })])
    const first = (await now.ask(body)).body.request.id
    assert.equal((await as(dara, () => now.reject(first, 'Too much'))).status, 200)
    assert.deepEqual((({ status, by, why }) => [status, by, why])((await now.request(first)).body.request), ['rejected', 'dara', 'Too much'])
    assert.equal((await now.ring({ ...body, discount_request_id: first })).body.code, 'discount_ok_required')
    assert.equal((await now.review('POST', `/${first}/resubmit`, { payload: { percent: 1 } })).status, 404, 'a rejected request is not reopened with other figures')
    const second = (await now.ask(body)).body.request.id, third = (await now.ask(body, { discount_reason: 'Box is dented' })).body.request.id
    assert.deepEqual([now.statuses(), (await as(dara, now.waiting)).map((card) => card.id)], [['rejected', 'ended', 'open'], [third]], 'a newer request of the same order replaces the older one')
    assert.equal((await as(dara, () => now.approve(second))).status, 409)
    assert.deepEqual([(await as(vanna, () => now.end(third))).body.ended, (await now.end(third)).body.ended, (await now.end(third)).body.ended], [false, true, false], 'only by the cashier who asked, once')
    assert.deepEqual([(await as(dara, now.waiting)), (await now.request(third)).body.request.status], [[], 'ended'])

    const late = (await now.ask(body)).body.request.id
    now.sql.prepare("UPDATE pending_actions SET created_at=datetime('now','-61 minutes') WHERE id=?").run(late)
    assert.deepEqual([(await as(dara, now.waiting)), (await now.request(late)).body.request.status], [[], 'ended'], 'nobody is asked after an hour')
    assert.deepEqual((({ status, body: { code } }) => [status, code])(await as(dara, () => now.approve(late))), [409, 'discount_request_ended'])
    await now.ask(order([line({ percent: 40 })]))
    assert.equal(now.statuses()[3], 'ended', 'the next request of anybody clears it away')

    const old = (await now.ask(body)).body.request.id
    assert.equal((await as(dara, () => now.approve(old))).status, 200)
    now.sql.prepare("UPDATE pending_actions SET reviewed_at=datetime('now','-61 minutes') WHERE id=?").run(old)
    assert.equal((await now.ring({ ...body, discount_request_id: old })).body.code, 'discount_ok_required', 'a yes ends after an hour')
    now.sql.prepare("UPDATE pending_actions SET reviewed_at=datetime('now','-59 minutes') WHERE id=?").run(old)
    assert.equal((await now.ring({ ...body, discount_request_id: old })).status, 200)
  })
  await check('an administrator who stands at the till confirms with a user name and password', async () => {
    const now = await shop()
    const body = order([line({ percent: 30 })])
    const ask = (fields) => now.ask(body, { admin_username: ' Dara ', currentPassword: 'dara-right', ...fields })
    audited.length = 0
    for (const fields of [{ currentPassword: 'wrong' }, { admin_username: 'sok', currentPassword: 'sok-right' }, { admin_username: 'nobody' }]) {
      const refusal = await ask(fields)
      assert.deepEqual([refusal.status, refusal.body], [403, { success: false, error: 'This is not the username and password of an admin.', code: 'admin_confirmation_refused' }], 'a wrong password, a cashier and an unknown name get one answer')
    }
    assert.equal((await ask({ currentPassword: '' })).body.code, 'admin_confirmation_required')
    assert.equal((await ask({ admin_username: '', currentPassword: 'sok-right' })).body.code, 'admin_confirmation_required', 'the cashier cannot confirm alone')
    assert.doesNotMatch(JSON.stringify(audited), /right|wrong/, 'no password in the audit log')
    assert.deepEqual([now.statuses(), audited.every((row) => row.action === 'step_up_refused' && row.id === 2)], [[], true])
    const yes = await ask({})
    assert.deepEqual([yes.body.request.status, yes.body.request.by, now.statuses()], ['approved', 'dara', ['approved']])
    assert.doesNotMatch(JSON.stringify(now.sql.prepare('SELECT * FROM pending_actions').all()), /dara-right|currentPassword/, 'the password is stored nowhere')
    assert.equal((await now.ring({ ...body, discount_request_id: yes.body.request.id })).status, 200)
  })
  await check('passwords cannot be tried without end', async () => {
    const now = await shop()
    const body = order([line({ percent: 30 })])
    for (let n = 0; n < 10; n += 1) assert.equal((await now.ask(body, { admin_username: 'dara', currentPassword: 'wrong' })).status, 403)
    const stopped = await now.ask(body, { admin_username: 'dara', currentPassword: 'dara-right' })
    assert.deepEqual([stopped.status, stopped.body.code], [429, 'current_password_rate_limited'])
    await as({ ...sok, role_permissions: '{}' }, async () => {
      assert.equal((await now.ask(body)).status, 403, 'an account that may not sell')
      assert.equal((await now.waiting()).length, 0)
    })
  })
  const seller = { ...sok, role_permissions: '{"pos":true,"sales":true}' }
  const unpaid = { sale_status: 'awaiting_payment', payment_details: [], amount_paid_usd: 0 }
  // A change of the last recorded sale, sent like the page does: the server answers with the new total, and the same change goes again with it.
  const send = async (now, url, fields) => {
    const body = { money_precision_version: 1, client_request_id: `later-${++seq}`, expected_updated_at: now.sale(now.saleId()).updated_at, expected_exchange_rate: 4100, ...fields }
    const first = await now.edit(`/${now.saleId()}/${url}`, body)
    return first.body.code === 'sale_header_quote_conflict' ? now.edit(`/${now.saleId()}/${url}`, { ...body, expected_header_quote: first.body.header_quote }) : first
  }
  /** Records an unpaid sale of one line and makes it one from before prices were kept. Gives back how a price is typed on that line. */
  const oldSale = async (now, item, cost) => {
    assert.equal((await now.ring({ ...order([item]), ...unpaid })).status, 200)
    const id = now.saleId()
    const { sql: guard } = now.sql.prepare("SELECT sql FROM sqlite_master WHERE name='sales_money_precision_update_0161'").get()
    now.sql.exec('DROP TRIGGER sales_money_precision_update_0161') // a new sale cannot become an old one; only this fixture makes one
    seedStockFixture(now.sql, () => {
      now.sql.prepare('UPDATE sale_items SET pricing_snapshot_json=NULL, base_price_usd=NULL, cost_price_usd=? WHERE sale_id=?').run(cost, id)
      now.sql.prepare('UPDATE sales SET money_precision_version=0, calculated_total_usd=NULL, rounding_adjustment_usd=0 WHERE id=?').run(id)
    })
    now.sql.exec(guard)
    return (typed, quantity = item.quantity, row = now.line(id).id) => {
      const total_usd = cents4(typed * quantity)
      return send(now, 'amendments', { sale_item_id: row, kind: 'line_updated', selling_price_input_usd: typed, quantity, pricing_quote: { gross_usd: total_usd, product_discount_usd: 0, manual_discount_usd: 0, total_usd, total_khr: cents4(total_usd * 4100) } })
    }
  }
  const said = ({ status, body }) => [status, body.code ?? 'saved']
  await check('a price counts from the price the shop has set; 0 is no price', async () => {
    const now = await shop()
    const refused = async (name, item, percent) => {
      const answer = await now.ring(order([item]))
      assert.deepEqual([...said(answer), answer.body.params?.percent], [409, 'discount_ok_required', percent], `${name}: ${JSON.stringify(answer.body)}`)
    }
    await refused('typed on a line marked wholesale, of a product without a wholesale price', line({ product: COMB, typed: 0.5, tag: 'wholesale' }), 95)
    await refused('sold at a wholesale price that the shop does not have', line({ product: COMB, price: 0, source: 'wholesale' }), 100)
    assert.equal((await now.ring(order([line({ product: COMB, typed: 8, tag: 'wholesale' })]))).status, 200, '20% off the selling price')
    await refused('typed for a product without a price, below its cost', line({ product: GIFT, typed: 1 }), null)
    assert.equal((await now.ring(order([line({ product: GIFT, typed: 6 })]))).status, 200, 'at its cost')
    await refused('below a cost that is known in riel only', line({ product: BRUSH, typed: 8.5 }), null)
    assert.equal((await now.ring(order([line({ product: BRUSH, typed: 9 })]))).status, 200, 'at that cost')
    const body = order([line({ product: GIFT, typed: 1 })]), { id } = (await now.ask(body)).body.request
    assert.equal((await as(dara, () => now.approve(id))).status, 200)
    assert.equal((await now.ring({ ...body, items: [{ ...line({ product: GIFT, typed: 0.5 }), client_line_key: body.items[0].client_line_key }], discount_request_id: id })).body.code, 'discount_ok_required', 'the yes was for 1.00')
    assert.equal((await now.ring({ ...body, discount_request_id: id })).status, 200, 'with a yes')
    await as(seller, async () => {
      assert.equal((await now.ring({ ...order([line({ product: GIFT, price: 0 })]), ...unpaid })).status, 200, 'the price the shop has, which is none')
      for (const [name, item] of [['wholesale', line({ product: COMB, price: 0, source: 'wholesale' })], ['marked wholesale', line({ product: COMB, typed: 0.5, tag: 'wholesale' })], ['without a price', line({ product: GIFT, typed: 1 })], ['cost in riel', line({ product: BRUSH, typed: 8.5 })]]) {
        assert.deepEqual(said(await send(now, 'items', { items: [item] })), [409, 'discount_admin_only'], `added later, ${name}`)
      }
      const typed = line({ product: GIFT, typed: 1 })
      assert.deepEqual(said(await send(now, 'amendments', { sale_item_id: now.line(now.saleId()).id, kind: 'line_updated', selling_price_input_usd: 1, pricing_quote: typed.pricing_quote })), [409, 'discount_admin_only'], 'typed later')
    })
  })
  await check('an old sale is not walked down step by step', async () => {
    await as(seller, async () => {
      const now = await shop(), type = await oldSale(now, line({ product: 3 }), 0)
      assert.deepEqual(said(await type(8)), [200, 'saved'], '20% off the recorded price')
      assert.deepEqual(said(await type(6.4)), [409, 'discount_admin_only'], 'another 20% off that')
      assert.deepEqual(said(await type(8, 3)), [200, 'saved'], 'more pieces at 20%')
      assert.deepEqual(said(await type(9)), [200, 'saved'], 'back up')
      assert.deepEqual(said(await type(7.2)), [409, 'discount_admin_only'], 'and down from there')
      await as(dara, async () => assert.deepEqual(said(await type(5)), [200, 'saved'], 'an administrator'))
      assert.deepEqual(said(await type(5, 4)), [409, 'discount_admin_only'], 'more pieces of what an administrator gave')
      assert.deepEqual(said(await send(now, 'items', { items: [line({ product: 3, typed: 8 })] })), [200, 'saved'], 'a line added at 20%')
      const added = now.sql.prepare('SELECT MAX(id) AS id FROM sale_items').get().id
      assert.deepEqual(said(await type(6.4, 1, added)), [409, 'discount_admin_only'], 'the added line')
    })
  })
  await check('the answer about a price comes after every other one, on every road', async () => {
    const everything = (now) => JSON.stringify(['sales', 'sale_items', 'sale_amendments', 'sale_mutation_receipts', 'branch_stock', 'branch_batch_stock', 'inventory_movements', 'audit_logs', 'undo_snapshots', 'action_history'].map((name) => now.sql.prepare(`SELECT * FROM ${name}`).all()))
    /** `run` sends one change at a price. Balm costs 9.00: 9.50 is fine, 8.50 is below cost and 7.00 also above the limit. */
    const same = async (name, now, run) => {
      const before = everything(now), answers = []
      for (const typed of [9.5, 8.5, 7]) answers.push(said(await run(typed)))
      assert.ok(answers[0][0] >= 400 && !/discount/.test(answers[0][1]), `${name}: the fixture stands in the way: ${answers[0]}`)
      assert.deepEqual(answers, [answers[0], answers[0], answers[0]], name)
      assert.equal(everything(now), before, `${name}: nothing is written`)
    }
    const plant = (now, table) => now.sql.exec(`CREATE TRIGGER planted BEFORE ${table} BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: planted'); END`)
    const last = { sale: 'INSERT ON audit_logs', change: 'UPDATE ON sale_mutation_receipts' }
    const typedBalm = (typed, more = {}) => ({ ...line({ product: BALM, typed }), batch_id: 801, ...more })
    const sold = async (item) => { const now = await shop(); assert.equal((await now.ring({ ...order([item]), ...unpaid })).status, 200); return now }
    await as(seller, async () => {
      const dateless = { batch_id: undefined, unlotted_stock: true }
      let now = await shop()
      await same('a new sale of pieces without a date', now, (typed) => now.ring(order([typedBalm(typed, dateless)])))
      plant(now, last.sale)
      await same('a new sale', now, (typed) => now.ring(order([typedBalm(typed)])))

      now = await sold(line({ product: 3 }))
      await same('pieces without a date added to a sale', now, (typed) => send(now, 'items', { items: [typedBalm(typed, dateless)] }))
      const swap = (typed) => send(now, 'amendments', { sale_item_id: now.line(now.saleId()).id, kind: 'line_replaced', replacement: typedBalm(typed) })
      plant(now, last.change)
      await same('a line added to a sale', now, (typed) => send(now, 'items', { items: [typedBalm(typed)] }))
      await same('a product exchanged on a sale', now, swap)

      now = await sold(typedBalm(10))
      plant(now, last.change)
      await same('a price typed on a sale', now, (typed) => send(now, 'amendments', { sale_item_id: now.line(now.saleId()).id, kind: 'line_updated', selling_price_input_usd: typed, pricing_quote: line({ product: BALM, typed }).pricing_quote }))

      now = await shop()
      const type = await oldSale(now, line({ product: 3 }), 9)
      plant(now, last.change)
      await same('a price typed on an old sale', now, (typed) => type(typed))
    })
  })
  await check('the sale and the record of its discount are written together or not at all', async () => {
    const now = await shop(), body = order([line({ percent: 50 })]), { id } = (await now.ask(body)).body.request
    assert.equal((await as(dara, () => now.approve(id))).status, 200)
    now.sql.exec("CREATE TRIGGER planted BEFORE INSERT ON audit_logs WHEN NEW.action='discount_confirmed' BEGIN SELECT RAISE(ABORT,'planted'); END")
    assert.notEqual((await now.ring({ ...body, discount_request_id: id })).status, 200)
    assert.equal(now.sales(), 0)
    now.sql.exec('DROP TRIGGER planted')
    assert.equal((await now.ring({ ...body, discount_request_id: id })).status, 200)
    assert.deepEqual([now.sales(), now.discounts().length], [1, 1])
  })
  await check('a recorded sale is not changed around the limit', async () => {
    const now = await shop()
    await as(seller, async () => {
      const { client_line_key: _key, ...first } = line({ product: 3 })
      assert.equal((await now.ring({ ...order([{ ...first, client_line_key: 'sold' }]), ...unpaid })).status, 200)
      const add = (item) => send(now, 'items', { items: [item] })
      const amend = (fields, item) => send(now, 'amendments', { sale_item_id: now.line(now.saleId()).id, ...fields, ...(item ? { pricing_quote: item.pricing_quote } : {}) })
      const isRefused = (name, answer) => assert.deepEqual([answer.status, answer.body.code], [409, 'discount_admin_only'], `${name}: ${JSON.stringify(answer.body)}`)
      isRefused('a line added', await add(line({ product: 3, percent: 30 })))
      isRefused('a line added below cost', await add(line({ typed: 5.9 })))
      isRefused('a price typed later', await amend({ kind: 'line_updated', selling_price_input_usd: 7 }, line({ product: 3, typed: 7 })))
      isRefused('a discount given later', await amend({ kind: 'line_updated', manual_discount_type: 'percent', manual_discount_value: 30 }, line({ product: 3, percent: 30 })))
      isRefused('a product exchanged', await amend({ kind: 'line_replaced', replacement: line({ percent: 30 }) }))
      const isSaved = (name, answer) => assert.equal(answer.status, 200, `${name}: ${JSON.stringify(answer.body)}`)
      isSaved('20% later', await amend({ kind: 'line_updated', manual_discount_type: 'percent', manual_discount_value: 20 }, line({ product: 3, percent: 20 })))
      isSaved('more pieces at 20%', await amend({ kind: 'line_updated', quantity: 3 }, line({ product: 3, percent: 20, quantity: 3 })))
      isSaved('another line within the limit', await add(line({ product: 3, percent: 10 })))
      await as(dara, async () => isSaved('an administrator', await amend({ kind: 'line_updated', manual_discount_type: 'percent', manual_discount_value: 50 }, line({ product: 3, percent: 50, quantity: 3 }))))
      isSaved('fewer pieces of what an administrator gave', await amend({ kind: 'line_updated', quantity: 2 }, line({ product: 3, percent: 50, quantity: 2 })))
      isRefused('and more of them', await amend({ kind: 'line_updated', quantity: 3 }, line({ product: 3, percent: 50, quantity: 3 })))
    })
  })
  await check('nor is a sale from before prices were kept with it', async () => {
    const now = await shop()
    await as(seller, async () => {
      const type = await oldSale(now, line({ product: 3, quantity: 2 }), 9)
      for (const typed of [7, 8.5]) {
        const answer = await type(typed)
        assert.deepEqual([answer.status, answer.body.code], [409, 'discount_admin_only'], `${typed}: ${JSON.stringify(answer.body)}`)
      }
      const small = await type(9.5)
      assert.equal(small.status, 200, `5% and above the cost: ${JSON.stringify(small.body)}`)
      await as(dara, async () => assert.equal((await type(7)).status, 200, 'an administrator'))
    })
  })
  await check('one yes is not stretched over more pieces, and a discount on the whole sale not over fewer lines', async () => {
    const change = (now, row, body, item) => send(now, 'amendments', { sale_item_id: row.id, ...body, ...(item ? { pricing_quote: item.pricing_quote } : {}) })
    const rows = (now) => now.sql.prepare('SELECT * FROM sale_items WHERE sale_id=? ORDER BY id').all(now.saleId())
    await as(seller, async () => {
      const now = await shop()
      const body = { ...order([line({ percent: 50 })]), ...unpaid }
      const { id } = (await now.ask(body)).body.request
      assert.equal((await as(dara, () => now.approve(id))).status, 200)
      assert.equal((await now.ring({ ...body, discount_request_id: id })).status, 200)
      const [sold] = rows(now)
      for (const [name, fields] of [['five more', { kind: 'line_quantity_increased', quantity: 5 }], ['six in all', { kind: 'line_updated', quantity: 6 }]]) {
        const answer = await change(now, sold, fields, line({ percent: 50, quantity: 6 }))
        assert.deepEqual([answer.status, answer.body.code, rows(now)[0].quantity], [409, 'discount_admin_only', 1], `${name}: ${JSON.stringify(answer.body)}`)
      }
    })
    await as(seller, async () => {
      const now = await shop()
      const left = line({ product: 3 }), gone = line({ product: 3, quantity: 9 })
      assert.equal((await now.ring({ ...order([left, gone], 9), ...unpaid })).status, 200, '9% of 100.00')
      const [, off] = rows(now)
      for (const [name, fields, item] of [['the other line removed', { kind: 'line_removed' }], ['the other line made smaller', { kind: 'line_updated', quantity: 1 }, line({ product: 3 })]]) {
        const answer = await change(now, off, fields, item)
        assert.deepEqual([answer.status, answer.body.code, rows(now).length], [409, 'discount_admin_only', 2], `${name}: ${JSON.stringify(answer.body)}`)
      }
      const small = await change(now, off, { kind: 'line_updated', quantity: 8 }, line({ product: 3, quantity: 8 }))
      assert.equal(small.status, 200, `9.00 of 90.00 is still 10%: ${JSON.stringify(small.body)}`)
      now.cost(1, 9.5)
      const added = await send(now, 'items', { items: [line()] })
      assert.deepEqual([added.status, added.body.code], [409, 'discount_admin_only'], `a line that falls below its cost by its share of the discount: ${JSON.stringify(added.body)}`)
    })
  })
  await check('trying prices does not tell the cost for nothing', async () => {
    const now = await shop()
    now.cost(1, 9)
    const pair = (typed) => order([line({ typed }), line({ product: 3, typed: 9.9 })])
    const told = ({ status, body: { request } }) => ({ status, request: request && { ...request, id: 0, asked: { ...request.asked, lines: request.asked.lines.map((entry) => ({ ...entry, key: '', total_usd: 0 })) } } })
    const above = await now.ask(pair(9.5)), below = await now.ask(pair(8.5))
    assert.deepEqual(told(above), told(below), 'the same answer above and below the cost, and somebody is asked both times')
    assert.equal((await as(dara, now.waiting)).length, 2)
    const mine = (await now.review('GET', '/mine')).body.data.map((row) => JSON.parse(row.payload_json))
    assert.deepEqual(mine.map(({ percent, item, item_count: count }) => ({ percent, item, count })), [{ percent: null, item: null, count: 2 }, { percent: null, item: null, count: 2 }], 'nor does the list of own requests')
    for (const [name, wrong] of [['delivery', { is_delivery: true, delivery_fee_usd: 1, delivery_fee_paid_by: 'nobody' }], ['too little paid', { payment_details: [], amount_paid_usd: 0, sale_status: 'completed' }]]) {
      const answers = []
      for (const typed of [9.5, 8.5]) { const { status, body } = await now.ring({ ...order([line({ typed })]), ...wrong }); answers.push([status, body.code ?? body.error]) }
      assert.deepEqual(answers[0], answers[1], `${name}: a sale that would be refused anyway`)
    }
    assert.equal(now.sales(), 0)
  })
  await check('only an administrator changes the limit', () => {
    assert.equal(adminKeys.firstChangedAdminOnlySettingKey(['pos_discount_admin_percent'], {}, () => '90'), 'pos_discount_admin_percent')
    assert.equal(adminKeys.firstChangedAdminOnlySettingKey(['pos_discount_admin_percent'], { pos_discount_admin_percent: '30' }, () => '30'), null, 'a saved form that leaves it as it is passes')
    const settings = fs.readFileSync(path.join(root, 'src', 'routes', 'settings.ts'), 'utf8')
    assert.match(settings, /code: 'invalid_discount_limit' \}, 400\)/)
  })
  console.log(`\n${passed} checks passed, ${failed} failed`)
  if (failed) process.exit(1)
})().catch((error) => { console.error(error); process.exit(1) })
