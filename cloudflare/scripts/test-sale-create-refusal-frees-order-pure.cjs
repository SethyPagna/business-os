'use strict'
// Two tills, one received date with one piece. The second till's sale was refused with a text and no code, so its order stayed frozen on the screen:
// the same request met the same refusal until that date got stock again. Every stock refusal before the write now carries the code the till frees an
// order for, with the product, the stock it was taken from and what is left there; nothing is recorded; and the till's own rule
// (frontend/src/components/pos/cashShiftRefusalRelease.ts) and sentence (frontend/src/api/saleSubmitErrors.ts) are run on the real answers.
// Drives the real POST /api/sales and GET /api/sales/create-receipt over in-memory node:sqlite with every migration applied.
//
// Run: node scripts/test-sale-create-refusal-frees-order-pure.cjs
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const ts = require('typescript')
const { DatabaseSync } = require('node:sqlite')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const root = path.join(__dirname, '..')
let user = null
const stubs = {
  auth: { requireAuth: async (c, next) => { c.set('user', user); return next() } },
  audit: { audit: async () => {}, changedFields: () => null, auditChangeColumns: () => ({ old_value: null, new_value: null }), isSecretShapedAuditKey: () => false },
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
function loadPage(rel) {
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', transpile(path.join(root, '..', 'frontend', 'src', rel)))((name) => { if (name.startsWith('.')) return loadPage(path.posix.join(path.posix.dirname(rel), name)); throw new Error(`${rel} imports ${name}`) }, mod, mod.exports)
  return mod.exports
}
const salesApp = load('routes/sales.ts').default
const ownership = load('lib/offlineSaleOwnership.ts')
const { saleRefusalReleaseKind } = loadPage('components/pos/cashShiftRefusalRelease.ts')
const { saleSubmitRefusalText } = loadPage('api/saleSubmitErrors.ts')
const { savedSaleIsSent, savedSalePaidOtherwise } = loadPage('components/pos/posOrderTabs.ts')
const { saleStatusDisplay } = loadPage('utils/saleStatusDisplay.ts')
const paidOtherwise = (saved, sent) => savedSalePaidOtherwise(saved, sent, { status: (sale) => saleStatusDisplay(sale).status, change: 'Change', delivery: 'Delivery', noDelivery: 'No delivery', storePays: 'Store pays', usd: (amount) => `$${amount}`, khr: (amount) => `${amount} riel` })
const packs = Object.fromEntries(['en', 'km'].map((name) => [name, JSON.parse(fs.readFileSync(path.join(root, '..', 'frontend', 'src', 'lang', `${name}.json`), 'utf8'))]))
const migrations = fs.readdirSync(path.join(root, 'migrations')).filter((name) => name.endsWith('.sql')).sort().map((name) => fs.readFileSync(path.join(root, 'migrations', name), 'utf8'))

const DATE_A = 'Batch 1: 01/12/2026'
const DATE_B = 'Batch 2: 05/12/2026'
/** Serum: 6 on the shelf, received date A holds 1 and date B 5. Toner: 4 on the shelf, 3 of them on a received date. Mask: 5 on the shelf, no dates. */
function shop() {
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
    INSERT INTO products(id,name,is_active,stock_quantity,selling_price_usd) VALUES(1,'Serum',1,6,5),(2,'Toner',1,4,5),(3,'Mask',1,5,5);
    INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(1,1,6),(2,1,4),(3,1,5);
    INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,batch_number,is_active) VALUES(11,1,'A','A','2026-12-01',1,1),(12,1,'B','B','2026-12-05',2,1),(21,2,'C','C','2026-12-05',1,1);
    INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(11,1,1),(12,1,5),(21,1,3);
    INSERT INTO damaged_stock_lots(id,product_id,product_name,branch_id,quantity,quantity_remaining,condition_tag,source) VALUES(71,1,'Serum',1,2,2,'damaged','remove');
  `))
  const ctx = { waitUntil: (promise) => { promise?.catch?.(() => {}) }, passThroughOnException() {} }
  const send = async (url, init) => { const response = await salesApp.request(url, init, { DB }, ctx); return { status: response.status, body: await response.json() } }
  return {
    sql,
    ring: (body) => send('/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    receipt: (id) => send(`/create-receipt?client_request_id=${encodeURIComponent(id)}`, { method: 'GET' }),
    state: () => JSON.stringify(['sales', 'sale_items', 'branch_stock', 'branch_batch_stock', 'damaged_stock_lots', 'products', 'inventory_movements', 'audit_logs'].map((table) => sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())),
  }
}
const till = (id) => ({ id, name: `Till ${id}`, username: `till${id}`, role_code: 'admin', permissions: { all: true }, organization_id: null })
let seq = 0
const line = (fields) => ({ product_id: 1, quantity: 1, branch_id: 1, client_line_key: `line-${++seq}`, pricing_source: 'selling', applied_price_usd: 5, ...fields,
  pricing_quote: { gross_usd: 5 * (fields.quantity ?? 1), product_discount_usd: 0, manual_discount_usd: 0, total_usd: 5 * (fields.quantity ?? 1), total_khr: 20500 * (fields.quantity ?? 1) } })
const order = (items, fields = {}) => {
  const total = items.reduce((sum, item) => sum + item.pricing_quote.total_usd, 0)
  return { offline_owner: ownership.canonicalOfflineSaleOwner(user, 'http://localhost/'), money_precision_version: 1, branch_id: 1, payment_currency: 'USD', exchange_rate: 4100, items,
    payment_details: [{ method: 'ABA Bank', amount_usd: total, amount_khr: 0 }], amount_paid_usd: total, amount_paid_khr: 0, client_request_id: `till-${user.id}-${++seq}`, ...fields }
}

let passed = 0
async function check(name, run) { await run(); passed += 1; console.log(`PASS ${name}`) }
/** The refused order: nothing is written, the receipt check says so, and the till's own rule frees it, on every press of the same request. */
async function refusedAndFreed(shopNow, body, expected) {
  const before = shopNow.state()
  for (const press of [1, 2]) {
    const refused = await shopNow.ring(body)
    assert.equal(refused.status, expected.status ?? 409, `press ${press}: ${JSON.stringify(refused.body)}`)
    assert.equal(refused.body.code, expected.code ?? 'insufficient_stock_for_item', JSON.stringify(refused.body))
    if (expected.params) assert.deepEqual(refused.body.params, expected.params)
    assert.equal(shopNow.state(), before, 'a refused sale writes nothing')
    assert.deepEqual((await shopNow.receipt(body.client_request_id)).body, { committed: false }, 'and the receipt check proves it')
    const error = Object.assign(new Error(refused.body.error), { status: refused.status, code: refused.body.code, params: refused.body.params ?? null })
    assert.equal(saleRefusalReleaseKind(error), 'definitive', 'the till frees the order')
    for (const [language, sentence] of Object.entries(expected.says ?? {})) assert.equal(saleSubmitRefusalText(error, (key) => packs[language][key]), sentence)
  }
}

;(async () => {
  await check('two tills pick the last piece of one received date: the second is told the product, the date and that none is left, and its order is free', async () => {
    const now = shop()
    user = till(1)
    const first = await now.ring(order([line({ batch_id: 11, batch_label: DATE_A })]))
    assert.equal(first.status, 200, JSON.stringify(first.body))
    user = till(2)
    await refusedAndFreed(now, order([line({ batch_id: 11, batch_label: DATE_A })]), {
      params: { product: 'Serum', requested: 1, available: 0, received_date: DATE_A },
      says: { en: `Not enough stock for Serum (${DATE_A}): 0 left.`, km: `ស្តុកមិនគ្រប់គ្រាន់សម្រាប់ Serum (${DATE_A})៖ នៅសល់ 0។` },
    })
    const other = await now.ring(order([line({ batch_id: 12, batch_label: DATE_B })]))
    assert.equal(other.status, 200, 'the other date still sells')
    assert.equal(now.sql.prepare('SELECT COUNT(*) AS n FROM sales').get().n, 2, 'two sales, never three')
  })
  await check('more pieces than the received date holds, also split over two lines of that date', async () => {
    const now = shop()
    user = till(1)
    await refusedAndFreed(now, order([line({ batch_id: 12, batch_label: DATE_B, quantity: 6 })]), { params: { product: 'Serum', requested: 6, available: 5, received_date: DATE_B } })
    await refusedAndFreed(now, order([line({ batch_id: 12, batch_label: DATE_B, quantity: 3 }), line({ batch_id: 12, batch_label: DATE_B, quantity: 3 })]), { params: { product: 'Serum', requested: 3, available: 2, received_date: DATE_B } })
  })
  await check('a page that sent no label for the date still gets the product and what is left', async () => {
    const now = shop()
    user = till(1)
    await refusedAndFreed(now, order([line({ batch_id: 12, quantity: 6 })]), { params: { product: 'Serum', requested: 6, available: 5, received_date: null }, says: { en: 'Not enough stock for Serum: 5 left.' } })
  })
  await check('pieces without a received date: one is left, two are asked', async () => {
    const now = shop()
    user = till(1)
    await refusedAndFreed(now, order([line({ product_id: 2, unlotted_stock: true, quantity: 2 })]), {
      params: { product: 'Toner', requested: 2, available: 1, stock: 'no_received_date' },
      says: { en: 'Not enough stock for Toner (Received date not recorded): 1 left.', km: 'ស្តុកមិនគ្រប់គ្រាន់សម្រាប់ Toner (មិនបានកត់ត្រាថ្ងៃចូល)៖ នៅសល់ 1។' },
    })
  })
  await check('damaged pieces: too many, gone, or split over two lines', async () => {
    const now = shop()
    user = till(1)
    await refusedAndFreed(now, order([line({ damaged_lot_id: 71, quantity: 3 })]), {
      params: { product: 'Serum', requested: 3, available: 2, stock: 'damaged' },
      says: { en: 'Not enough stock for Serum (Damaged): 2 left.', km: 'ស្តុកមិនគ្រប់គ្រាន់សម្រាប់ Serum (ខូចខាត)៖ នៅសល់ 2។' },
    })
    await refusedAndFreed(now, order([line({ damaged_lot_id: 99 })]), { params: { product: 'Serum', requested: 1, available: 0, stock: 'damaged' } })
    await refusedAndFreed(now, order([line({ damaged_lot_id: 71, quantity: 1 }), line({ damaged_lot_id: 71, quantity: 2 })]), { params: { product: 'Serum', requested: 2, available: 1, stock: 'damaged' } })
    const sold = await now.ring(order([line({ damaged_lot_id: 71, quantity: 1 }), line({ damaged_lot_id: 71, quantity: 1 })]))
    assert.equal(sold.status, 200, `control: both pieces over two lines still sell: ${JSON.stringify(sold.body)}`)
  })
  await check('two lines of one product that together pass the shelf fail in the write, the same way on every press: the till frees that order too', async () => {
    const now = shop()
    user = till(1)
    await refusedAndFreed(now, order([line({ product_id: 3, quantity: 3 }), line({ product_id: 3, quantity: 3 })]), { code: 'stock_conflict', says: { en: packs.en.insufficient_stock_for_item_generic, km: packs.km.insufficient_stock_for_item_generic } })
  })
  await check('change that does not match what is owed', async () => {
    const now = shop()
    user = till(1)
    const paidTen = { payment_details: [{ method: 'ABA Bank', amount_usd: 10, amount_khr: 0 }], amount_paid_usd: 10, change_is_actual: true }
    await refusedAndFreed(now, order([line({})], { ...paidTen, change_usd: 3, change_khr: 0 }), { status: 400, code: 'invalid_actual_change_total', says: { en: packs.en.invalid_actual_change_total, km: packs.km.invalid_actual_change_total } })
    await refusedAndFreed(now, order([line({})], { ...paidTen, change_usd: 0, change_khr: 0 }), { status: 400, code: 'invalid_actual_change_total' })
    const right = await now.ring(order([line({})], { ...paidTen, change_usd: 5, change_khr: 0 }))
    assert.equal(right.status, 200, JSON.stringify(right.body))
  })
  await check('a refused order keeps its number: changed and sent again it is recorded as it is now, and a second tab that sends it too gets that sale', async () => {
    const now = shop()
    user = till(1)
    const refused = order([line({ batch_id: 12, batch_label: DATE_B, quantity: 6 })])
    await refusedAndFreed(now, refused, { params: { product: 'Serum', requested: 6, available: 5, received_date: DATE_B } })
    const changed = order([line({ batch_id: 12, batch_label: DATE_B, quantity: 5 })], { client_request_id: refused.client_request_id })
    const [first, second] = [await now.ring(changed), await now.ring(order([line({ batch_id: 12, batch_label: DATE_B, quantity: 4 })], { client_request_id: refused.client_request_id }))]
    assert.deepEqual([first.status, second.status, second.body.duplicate, second.body.id], [200, 200, true, first.body.id], JSON.stringify([first.body, second.body]))
    assert.deepEqual({ ...now.sql.prepare('SELECT COUNT(*) AS lines, SUM(quantity) AS pieces, (SELECT COUNT(*) FROM sales) AS sales FROM sale_items').get() }, { lines: 1, pieces: 5, sales: 1 })
    assert.equal(now.sql.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=12').get().quantity, 0, 'the stock went once')
  })
  await check('an earlier press that lands late: the changed order gets that sale as its answer, and the till sees that it is not the one it sent', async () => {
    const now = shop()
    user = till(1)
    // What the page sends: the product as `id`, and the total it shows.
    const sent = (items, fields = {}) => { const body = order(items, { client_request_id: 'sale_kept', ...fields }); return { ...body, items: body.items.map((item) => ({ ...item, id: item.product_id })), total_usd: fields.total_usd ?? body.amount_paid_usd } }
    const early = sent([line({ batch_id: 11, batch_label: DATE_A, quantity: 2 })], { customer_name: 'Buyer A' })
    assert.equal((await now.ring(early)).status, 409, 'the second press of the order is refused, which opens it again')
    assert.deepEqual((await now.receipt('sale_kept')).body, { committed: false })
    seedStockFixture(now.sql, () => now.sql.exec('UPDATE branch_batch_stock SET quantity = 5 WHERE batch_id = 11; UPDATE branch_stock SET quantity = 10 WHERE product_id = 1; UPDATE products SET stock_quantity = 10 WHERE id = 1'))
    const landed = await now.ring(early)
    assert.deepEqual([landed.status, landed.body.duplicate], [200, undefined], 'the first press lands')
    const changed = sent([line({ product_id: 3, quantity: 3 })], { customer_name: 'Buyer B' })
    const answers = [await now.ring(changed), { body: (await now.receipt('sale_kept')).body.response }]
    for (const { body } of answers) {
      assert.deepEqual([body.duplicate, body.sale.customer_name], [true, 'Buyer A'])
      assert.equal(savedSaleIsSent(body.sale, changed), false, 'another customer and other products')
      assert.equal(savedSaleIsSent(body.sale, early), true, 'the first press itself is that sale')
    }
    const { sale } = answers[0].body
    for (const [what, other] of Object.entries({
      customer: { ...early, customer_name: 'Buyer B' }, 'a chosen customer': { ...early, customer_id: 9 }, 'no customer': { ...early, customer_name: null },
      pieces: { ...early, items: [{ ...early.items[0], quantity: 1 }] }, 'one more product': { ...early, items: [...early.items, changed.items[0]] },
    })) assert.equal(savedSaleIsSent(sale, other), false, what)
    // The same goods for the same customer are one sale, also at another total or with a delivery added: never sold twice, and the till says what is saved.
    for (const [what, fields, says] of [
      ['another total', { total_usd: 9.5, payment_details: [{ method: 'ABA Bank', amount_usd: 9.5, amount_khr: 0 }], amount_paid_usd: 9.5 }, { saved: '$10', sent: '$9.5' }],
      ['a delivery the shop pays', { is_delivery: 1, delivery_fee_usd: 1.5, delivery_fee_paid_by: 'store' }, { saved: 'No delivery', sent: 'Delivery $1.5 (Store pays)' }],
    ]) {
      const again = { ...early, ...fields }, answer = await now.ring(again)
      assert.deepEqual([answer.body.duplicate, savedSaleIsSent(answer.body.sale, again), paidOtherwise(answer.body.sale, again), now.sql.prepare('SELECT COUNT(*) AS n FROM sales').get().n], [true, true, says, 1], what)
    }
  })
  await check('a repeated order that was not changed is recognised, whatever it holds', async () => {
    user = till(1)
    const total =(items, change) => Math.round((items.reduce((sum, item) => sum + item.pricing_quote.total_usd, 0) + change) * 100) / 100
    const mixed = () => [line({ batch_id: 12, batch_label: DATE_B, quantity: 1 }), line({ product_id: 3, quantity: 1 }), line({ batch_id: 11, batch_label: DATE_A, quantity: 1 }), line({ product_id: 2, unlotted_stock: true, quantity: 0.5 })]
    const cases = {
      'one product on two lines, half a piece, no customer': [mixed(), {}, 0],
      'a chosen customer': [[line({ product_id: 3 })], { customer_id: 9, customer_name: 'Sokha', customer_phone: '012345678' }, 0],
      'a typed name with a space behind it': [[line({ product_id: 3 })], { customer_name: 'Buyer A ' }, 0],
      'discount, tax and a delivery fee the customer pays': [[line({ product_id: 3 })], { discount_usd: 0.5, tax_usd: 0.45, is_delivery: 1, delivery_fee_usd: 1.25, delivery_fee_paid_by: 'customer' }, 1.2],
      'a delivery fee the shop pays': [[line({ product_id: 3 })], { is_delivery: 1, delivery_fee_usd: 1.25, delivery_fee_paid_by: 'store' }, 0],
      'not paid yet': [[line({ product_id: 2, batch_id: 21, batch_label: 'Batch 1: 05/12/2026' })], { sale_status: 'awaiting_payment', payment_method: '', payment_details: [], amount_paid_usd: 0 }, 0],
      'a deposit': [[line({ product_id: 3 })], { sale_status: 'awaiting_payment', payment_details: [{ method: 'Cash', amount_usd: 1, amount_khr: 0 }], amount_paid_usd: 1 }, 0],
      'paid and still to be delivered': [[line({ product_id: 3 })], { sale_status: 'awaiting_delivery', is_delivery: 1, delivery_fee_usd: 0, delivery_fee_paid_by: 'store' }, 0],
      'riel and dollars, in three rows': [[line({ product_id: 3 })], { payment_details: [{ method: 'Cash', amount_usd: 1, amount_khr: 0 }, { method: 'ABA Bank', amount_usd: 0, amount_khr: 8200 }, { method: 'Cash', amount_usd: 2, amount_khr: 0 }], amount_paid_usd: 3, amount_paid_khr: 8200 }, 0],
      'too much paid, the change worked out by the page': [[line({ product_id: 3 })], { payment_details: [{ method: 'Cash', amount_usd: 20, amount_khr: 0 }], amount_paid_usd: 20, change_usd: 15, change_khr: 61500 }, 0],
      'too much paid, the change typed': [[line({ product_id: 3 })], { payment_details: [{ method: 'Cash', amount_usd: 20, amount_khr: 0 }], amount_paid_usd: 20, change_is_actual: true, change_usd: 14, change_khr: 4100 }, 0],
    }
    for (const [name, [items, fields, change]] of Object.entries(cases)) {
      const now = shop()
      now.sql.exec("INSERT INTO customers(id,name,phone) VALUES(9,'Sokha','012345678')")
      const body = order(items), paid = total(items, change)
      const whole = { ...body, payment_details: [{ method: 'ABA Bank', amount_usd: paid, amount_khr: 0 }], amount_paid_usd: paid, ...fields, total_usd: paid, items: body.items.map((item) => ({ ...item, id: item.product_id })) }
      const first = await now.ring(whole), second = await now.ring(whole)
      assert.deepEqual([first.status, second.status, second.body.duplicate], [200, 200, true], `${name}: ${JSON.stringify([first.body.error, second.body.error])}`)
      assert.equal(savedSaleIsSent(second.body.sale, whole), true, `${name}: ${JSON.stringify([second.body.sale.total_usd, paid, second.body.sale.customer_id, second.body.sale.customer_name])}`)
      const checked = (await now.receipt(whole.client_request_id)).body.response.sale
      assert.equal(savedSaleIsSent(checked, whole), true, `${name}, by the receipt check`)
      assert.deepEqual([paidOtherwise(second.body.sale, whole), paidOtherwise(checked, whole)], [null, null], `${name}: the payment is the one that was sent`)
      // The same order under the same number, paid another way: still one sale, and the till can say what is saved.
      const card = { ...whole, payment_details: [{ method: 'Wing', amount_usd: paid, amount_khr: 0 }], amount_paid_usd: paid, amount_paid_khr: 0, change_is_actual: false }
      const answer = await now.ring(card), saved = paidOtherwise(answer.body.sale, card)
      assert.deepEqual([answer.body.duplicate, savedSaleIsSent(answer.body.sale, card), now.sql.prepare('SELECT COUNT(*) AS n FROM sales').get().n], [true, true, 1], name)
      assert.ok(saved.sent.includes('Wing') && !saved.saved.includes('Wing'), `${name}: ${JSON.stringify(saved)}`)
    }
  })
  await check('another account at the till: its receipt check cannot see the sale, so the order is kept for the account that rang it', async () => {
    const now = shop()
    const cashier = (id) => ({ ...till(id), role_code: 'employee', permissions: '{"pos":true}' })
    user = cashier(1)
    const body = order([line({ batch_id: 12, batch_label: DATE_B })])
    assert.equal((await now.ring(body)).status, 200)
    user = cashier(2)
    const refused = await now.ring(body)
    assert.deepEqual([refused.status, refused.body.code], [409, 'offline_owner_mismatch'])
    assert.deepEqual((await now.receipt(body.client_request_id)).body, { committed: false }, 'the sale is recorded, yet this account is told it is not')
    assert.equal(saleRefusalReleaseKind({ status: refused.status, code: refused.body.code }), 'none', 'so the order stays')
  })
  console.log(`${passed} groups passed`)
})().catch((error) => { console.error(error); process.exit(1) })
