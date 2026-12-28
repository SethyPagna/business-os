'use strict'
// Undo and redo follow the rules the same change follows by hand: the sale edit window, the cost and the discount of a stock-in session, and
// the supplier of a received line. Real routes over a real migrated SQLite; all names are invented.
// Run (from cloudflare/): node scripts/test-undo-replay-rules-pure.cjs
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const admin = { id: 7, username: 'admin', name: 'Admin', role_code: 'admin', permissions: JSON.stringify({ all: true }) }
let nextUser = 30
const role = (changes = {}) => ({ id: ++nextUser, username: `staff${nextUser}`, name: `Staff ${nextUser}`, role_code: 'staff', permissions: '{}',
  role_permissions: JSON.stringify({ products: true, inventory: true, sales: true, audit_log: true, product_cost_view: true, product_cost_edit: true, product_supplier_view: true, ...changes }) })

const h = createProductsRouteHarness({ user: admin, overrides: { './cache': { bumpVersion: async () => {}, bumpVersions: async () => {}, getVersionWithFallback: async () => 1, getVersionsWithFallback: async (_env, names) => names.map(() => 1) } } })
const permissions = h.load('lib/permissions.ts')
h.setActionTier((...args) => permissions.getActionTier(...args))
const routes = { sales: h.load('routes/sales.ts').default, inventory: h.load('routes/inventory.ts').default, history: h.load('routes/actionHistory.ts').default }
const db = h.raw.db
const context = { waitUntil: (promise) => { promise?.catch?.(() => {}) }, passThroughOnException: () => {} }
const post = async (route, path, user, body) => {
  h.setUser(user)
  const res = await routes[route].request(`http://local${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB: h.raw }, context)
  return { status: res.status, json: await res.json().catch(() => null) }
}
const ok = (answer, what) => { assert.equal(answer.status, 200, `${what}: ${JSON.stringify(answer.json).slice(0, 400)}`); return answer.json }
/** Presses Undo or Redo the way the page does, with the generation the record holds now. */
const press = (id, direction, user) => {
  const saved = JSON.parse(db.prepare(`SELECT ${direction}_payload AS p FROM action_history WHERE id = ?`).get(id).p)
  return post('history', `/${id}/${direction}`, user, { require_applied: true, expected_generation: saved.generation })
}
const setWindow = (minutes) => db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('sale_amendment_window_minutes',?)").run(String(minutes))

seedStockFixture(db, () => {
  db.exec("INSERT INTO branches(id,name,is_default,is_active) VALUES(1,'Shop',1,1); INSERT INTO suppliers(id,name) VALUES(5,'Sample Trading'),(6,'Other Trading')")
  for (const [id, name] of [[1, 'Toner'], [2, 'Serum'], [3, 'Cream'], [4, 'Balm']]) {
    db.prepare('INSERT INTO products(id,name,barcode,stock_quantity,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active) VALUES(?,?,?,10,5,20000,2,8000,1)').run(id, name, `88500${id}`)
    db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,1,10)').run(id)
    db.prepare("INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,is_active,batch_number) VALUES(?,?,?,?,'2026-09-01',1,1)").run(id + 5000, id, `lot-${id}`, `L-${id}`)
    db.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,1,10)').run(id + 5000)
  }
})

/** Posts a sale or added items and answers the server's own price quote once, like the page. */
async function withQuotes(path, user, body) {
  for (let attempt = 0; ; attempt++) {
    const answer = await post('sales', path, user, body)
    if (attempt < 4 && answer.status === 409 && answer.json.code === 'sale_pricing_quote_conflict') {
      for (const item of body.items) {
        const quote = answer.json.pricing_quotes.find((row) => row.client_line_key === item.client_line_key)
        item.pricing_quote = Object.fromEntries(['gross_usd', 'product_discount_usd', 'manual_discount_usd', 'total_usd', 'total_khr'].map((name) => [name, quote[name]]))
      }
    } else if (attempt < 4 && answer.status === 409 && answer.json.code === 'sale_header_quote_conflict') body.expected_header_quote = answer.json.header_quote
    else return answer
  }
}
const saleLine = (product, key) => ({ product_id: product, quantity: 1, branch_id: 1, batch_id: product + 5000, client_line_key: key, pricing_source: 'selling',
  pricing_quote: { gross_usd: 0, product_discount_usd: 0, manual_discount_usd: 0, total_usd: 0, total_khr: 0 } })

let failed = 0
async function check(name, fn) {
  try { await fn(); console.log('PASS ' + name) } catch (error) { failed++; console.error('FAIL ' + name, error.stack || error.message) }
}

;(async () => {
  await check('items added to a sale: Undo takes them off only while the sale may still be edited, Redo adds them like adding by hand', async () => {
    const seller = role()
    const sale = ok(await withQuotes('/', seller, { branch_id: 1, money_precision_version: 1, sale_status: 'completed', exchange_rate: 4000, payment_currency: 'USD', client_request_id: 'window-sale-1',
      offline_owner: { version: 1, actor_id: seller.id, organization_id: null, authority: 'http://local', runtime: 'cloudflare-workers' }, payment_method: 'ABA', payment_details: [{ method: 'ABA', amount_usd: 50, amount_khr: 0 }], amount_paid_usd: 50, amount_paid_khr: 0, items: [saleLine(1, 'first')] }), 'sell')
    db.prepare("UPDATE sales SET created_at = datetime('now','-2 hours') WHERE id = ?").run(sale.id)
    const state = () => ({ lines: db.prepare('SELECT product_id, quantity, total_usd FROM sale_items WHERE sale_id = ? ORDER BY product_id').all(sale.id),
      total: db.prepare('SELECT total_usd FROM sales WHERE id = ?').get(sale.id).total_usd, stock: db.prepare('SELECT quantity FROM branch_stock WHERE product_id = 2').get().quantity })
    const before = state()
    setWindow(60)
    const added = ok(await withQuotes(`/${sale.id}/items`, seller, { money_precision_version: 1, expected_exchange_rate: 4000, client_request_id: 'window-items-1', items: [saleLine(2, 'second')] }), 'adding by hand never asks the window')
    const id = added.undoActionId || added.actionHistoryId
    const after = state()
    assert.deepEqual([after.lines.length, after.total, after.stock], [2, before.total + 5, 9])

    const refused = await press(id, 'undo', seller)
    assert.deepEqual([refused.status, refused.json.code], [409, 'undo_sale_window_closed'], JSON.stringify(refused.json).slice(0, 300))
    assert.deepEqual(state(), after)
    setWindow(180)
    ok(await press(id, 'undo', seller), 'undo inside the window')
    assert.deepEqual(state(), before)
    setWindow(60)
    ok(await press(id, 'redo', seller), 'redo adds, so it does not ask the window')
    assert.deepEqual(state(), after)
    ok(await press(id, 'undo', admin), 'an administrator is not bound by the window')
    assert.deepEqual(state(), before)
    setWindow(0)
    ok(await press(id, 'redo', seller), 'redo')
    ok(await press(id, 'undo', seller), 'no window set: nothing closes')
    assert.deepEqual(state(), before)
  })

  const session = (key, item) => ({ client_request_id: `replay-${key}`, mode: 'stock_in', defaults: { supplier_id: 5, supplier_name: 'Sample Trading', branch_id: 1, received_date: '2026-09-05' }, items: [{ line_id: 'line-1', ...item }] })
  const receive = (user, key, item) => post('inventory', '/sessions', user, session(key, item))

  const noCost = role({ product_cost_view: false, product_cost_edit: false }), noPrice = role({ 'products:price': false })
  const cream = (name, extra = {}) => ({ kind: 'create_receive', quantity: 3, unit_cost_usd: 2, product: { name, barcode: `NEW-${name}`, selling_price_usd: 9, branch_id: 1, ...extra } })
  for (const [what, without, code, item] of [
    ['a cost', noCost, 'product_cost_edit_required', { kind: 'receive', product_id: 3, quantity: 4, unit_cost_usd: 3 }],
    ['the cost of a new product', noCost, 'product_cost_edit_required', { kind: 'create_receive', quantity: 0, product: { name: 'Listed', barcode: 'NEW-LISTED', cost_price_usd: 2, selling_price_usd: 9, branch_id: 1 } }],
    ['a discount', noPrice, 'product_price_edit_required', cream('Promo', { discount_enabled: true, discount_type: 'percent', discount_percent: 10 })],
  ]) {
    await check(`a stock-in session with ${what}: Redo receives again, so it needs the right that entering it needed`, async () => {
      const keeper = role()
      const key = what.replace(/ /g, '-')
      const state = () => ({ ...(item.product_id
        ? db.prepare('SELECT stock_quantity, is_active FROM products WHERE id = ?').get(item.product_id)
        : db.prepare('SELECT stock_quantity, is_active, discount_enabled, discount_percent FROM products WHERE barcode = ?').get(item.product.barcode)) })
      const byHand = await receive(without, `hand-${key}`, item)
      assert.deepEqual([byHand.status, byHand.json.code], [403, code], `by hand, ${what}: ${JSON.stringify(byHand.json).slice(0, 300)}`)
      const id = ok(await receive(keeper, `made-${key}`, item), `receive with ${what}`).actionHistoryId
      const received = state()
      ok(await press(id, 'undo', without), `taking it back needs no right to enter ${what}`)
      const undone = state()
      assert.notDeepEqual(undone, received)
      const refused = await press(id, 'redo', without)
      assert.deepEqual([refused.status, refused.json.code], [403, code], `redo with ${what}: ${JSON.stringify(refused.json).slice(0, 300)}`)
      assert.deepEqual(state(), undone)
      ok(await press(id, 'redo', keeper), 'redo with the right')
      assert.deepEqual(state(), received)
    })
  }
  await check('a stock-in session without a cost or a discount: the same people redo their own work', async () => {
    for (const [user, item] of [[noCost, { kind: 'create_receive', quantity: 0, product: { name: 'Catalog only', barcode: 'NEW-CATALOG', selling_price_usd: 9, branch_id: 1 } }], [noPrice, cream('Plain')]]) {
      const id = ok(await receive(user, `own-${user.id}`, item), 'their own session').actionHistoryId
      ok(await press(id, 'undo', user), 'undo of their own')
      ok(await press(id, 'redo', user), 'redo of their own')
    }
  })

  await check('an edit of a received line saved before the supplier mark: Undo and Redo look at the saved suppliers', async () => {
    const keeper = role(), without = role({ 'products:supplier': false })
    let days = 0
    const line = async (key) => {
      ok(await receive(keeper, key, { kind: 'receive', product_id: 4, quantity: 2, unit_cost_usd: 2, received_date: `2026-09-${10 + ++days}` }), 'receive')
      const movement = db.prepare("SELECT id, batch_id FROM inventory_movements WHERE movement_type = 'add' ORDER BY id DESC LIMIT 1").get()
      return { ...movement, lot: () => ({ ...db.prepare('SELECT supplier_id, supplier_name, received_quantity FROM product_batches WHERE id = ?').get(movement.batch_id) }) }
    }
    const edit = async (saved, key, change) => {
      const revision = db.prepare("SELECT revision FROM stock_session_revisions WHERE entity_type = 'batch' AND entity_key = ?").get(String(saved.batch_id))?.revision ?? 0
      ok(await post('inventory', `/stock-in-lines/${saved.id}/edit`, keeper, { client_request_id: `edit-${key}`, quantity: 2, expected_batch_revision: revision, ...change }), 'edit')
      const id = db.prepare("SELECT MAX(id) AS id FROM action_history WHERE undo_payload LIKE '%stock.session_line_edit%'").get().id
      db.prepare("UPDATE action_history SET undo_payload = json_remove(undo_payload,'$.requires_supplier_edit'), redo_payload = json_remove(redo_payload,'$.requires_supplier_edit') WHERE id = ?").run(id)
      return id
    }
    for (const [key, change] of [['other-supplier', { supplier_id: 6 }], ['same-name-other-record', { supplier_id: null, supplier_name: 'Sample Trading' }], ['another-date-too', { supplier_id: 6, received_date: '2026-09-25' }]]) {
      const saved = await line(key)
      const before = saved.lot()
      const id = await edit(saved, key, change)
      const after = saved.lot()
      assert.notDeepEqual(after, before, key)
      for (const [direction, from, to] of [['undo', after, before], ['redo', before, after]]) {
        const refused = await press(id, direction, without)
        assert.deepEqual([refused.status, refused.json.code], [403, 'product_supplier_edit_required'], `${key} ${direction}: ${JSON.stringify(refused.json).slice(0, 300)}`)
        assert.deepEqual(saved.lot(), from)
        ok(await press(id, direction, keeper), `${key} ${direction}`)
        assert.deepEqual(saved.lot(), to)
      }
    }
    for (const [key, change] of [['quantity', { quantity: 5 }], ['date', { received_date: '2026-09-26' }]]) {
      const id = await edit(await line(key), key, change)
      ok(await press(id, 'undo', without), `an edit of the ${key} left the supplier alone, so it needs no supplier right`)
      ok(await press(id, 'redo', without), `nor does its redo (${key})`)
    }
  })

  process.exit(failed ? 1 : 0)
})()
