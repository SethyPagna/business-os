'use strict'
// In a merge two received dates of one day, supplier and terms are one only when they were entered within an hour of each
// other (owner, 27 Dec 2026: separate purchases stay apart). product_batches.created_at says when.
// Known and harmless until the date keeps its first entry time: a transfer into another product and a stock-in line moved to
// another date enter the date anew, so such a date stays apart in a merge although it may belong with the other one.
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

function world(first, second) {
  const h = createProductsRouteHarness({ user: { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' } })
  const raw = h.raw
  const DB = { prepare: (sql) => raw.prepare(sql), batch: (items) => raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params }))) }
  const run = (sql, params = {}) => seedStockFixture(raw, () => raw.prepare(sql).run(params))
  const call = async (method, path, body) => {
    const res = await h.app.request(`http://local${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) }, { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
    const json = await res.json()
    assert.equal(res.status, 200, `${path} ${JSON.stringify(json)}`)
    return json
  }
  run(`INSERT INTO branches(id,name,is_active) VALUES(91,'Shop',1)`)
  for (const [id, quantity, cost] of [[1, 8, 2], [2, 2, 4]]) {
    run(`INSERT INTO products(id,name,name_key,barcode,unit,stock_quantity,selling_price_usd,cost_price_usd,is_active) VALUES(${id},'Tea','tea','8100','pcs',${quantity},9,${cost},1)`)
    run(`INSERT INTO product_batches(id,variant_product_id,batch_key,batch_number,received_at,unit_cost_usd,supplier_name,payment_status,is_active,created_at)
      VALUES(${id}1,${id},'k${id}',1,'2026-12-28',${cost},'Acme','paid',1,@at)`, { at: id === 1 ? first : second })
    run(`INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(${id}1,91,${quantity})`)
    run(`INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(${id},91,${quantity})`)
  }
  const held = () => raw.prepare(`SELECT b.variant_product_id AS p, b.id, s.quantity AS q, b.created_at AS at FROM product_batches b
    JOIN branch_batch_stock s ON s.batch_id=b.id WHERE s.quantity<>0 ORDER BY b.id`).all({}).map((row) => ({ ...row }))
  return { h, raw, call, held }
}

const CASES = [
  ['one stock-in list', '2026-12-28 03:00:01', '2026-12-28 03:00:03', true],
  ['50 minutes apart', '2026-12-28 03:00:00', '2026-12-28 03:50:00', true],
  ['three hours apart', '2026-12-28 03:00:00', '2026-12-28 06:00:00', false],
  ['a date entered anew by a transfer days later (known, harmless)', '2026-12-28 03:00:00', '2026-12-30 01:00:00', false],
  ['one without a time', '2026-12-28 03:00:00', null, true],
]

;(async () => {
  for (const [name, first, second, joined] of CASES) {
    const w = world(first, second)
    const before = w.held()
    const preview = await w.call('GET', '/possible-duplicates/merge-preview?keepId=1&mergeId=2')
    await w.call('POST', '/possible-duplicates/merge', { keepId: 1, mergeId: 2, stock: 'merge' })
    assert.deepEqual(w.held().map((row) => [row.p, row.id, row.q]), joined ? [[1, 11, 10]] : [[1, 11, 8], [1, 21, 2]], name)
    // The preview's cost is the result's: 8 at $2 and 2 at $4 are $2.40, weighed by the pieces.
    const cost = w.raw.prepare('SELECT cost_price_usd AS c FROM products WHERE id=1').get({}).c
    assert.equal(cost, 2.4, name)
    assert.equal(preview.pricing?.cost_price_usd ?? preview.costAuthority?.cost_price_usd, cost, `${name}: preview ${JSON.stringify(preview)}`)
    const merge = w.raw.prepare('SELECT id FROM action_history ORDER BY id DESC LIMIT 1').get({})
    const actions = w.h.load('routes/actionHistory.ts').default
    const DB = { prepare: (sql) => w.raw.prepare(sql), batch: (items) => w.raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params }))) }
    const res = await actions.request(`http://local/${merge.id}/undo`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ require_applied: true, expected_generation: 0 }) },
      { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
    assert.equal(res.status, 200, `${name}: undo ${JSON.stringify(await res.json())}`)
    assert.deepEqual(w.held(), before, `${name}: Undo gives both dates back, with their times`)
    console.log(`PASS ${name}`)
  }
})().catch((error) => { console.error(error); process.exit(1) })
