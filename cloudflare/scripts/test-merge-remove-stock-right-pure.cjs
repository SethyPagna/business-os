'use strict'
// "Remove the stock" takes units off, so it asks the right of a direct removal; the merge right alone keeps "Move the stock".
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const merger = { id: 2, username: 'merger', name: 'Merger', permissions: '{"products":true}' }
const h = createProductsRouteHarness({ user: merger })
h.setActionTier((user, section) => (section === 'inventory' ? 'none' : 'full'))
const raw = h.raw
const DB = { prepare: (sql) => raw.prepare(sql), batch: (items) => raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params }))) }
const run = (sql) => seedStockFixture(raw, () => raw.prepare(sql).run({}))
const send = async (path, body) => {
  const res = await h.app.request(`http://local${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
  return { status: res.status, json: await res.json() }
}
const stockOf = (id) => raw.prepare('SELECT COALESCE(SUM(quantity),0) AS n FROM branch_stock WHERE product_id=@id').get({ id }).n

run(`INSERT INTO branches(id,name,is_active) VALUES(91,'Shop A',1)`)
for (const id of [1, 2]) run(`INSERT INTO products(id,name,name_key,barcode,unit,stock_quantity,selling_price_usd,cost_price_usd,is_active) VALUES(${id},'Tea','tea','8100','pcs',${id === 2 ? 4 : 0},5,2,1)`)
run('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(2,91,4)')
run(`INSERT INTO product_batches(id,variant_product_id,batch_key,unit_cost_usd,is_active) VALUES(11,2,'k11',2,1)`)
run('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(11,91,4)')

;(async () => {
  const removed = await send('/possible-duplicates/merge', { keepId: 1, mergeId: 2, stock: 'write_off', stock_reason: 'Missing', reason: 'Not on the shelf' })
  assert.equal(removed.status, 403, JSON.stringify(removed.json))
  assert.equal(removed.json.code, 'stock_remove_not_allowed')
  assert.equal(stockOf(2), 4)
  const moved = await send('/possible-duplicates/merge', { keepId: 1, mergeId: 2, stock: 'merge' })
  assert.equal(moved.status, 200, JSON.stringify(moved.json))
  assert.equal(stockOf(1), 4)

  // Redo takes the units off again, so it asks the right again; Undo only puts them back and does not.
  run(`INSERT INTO products(id,name,name_key,barcode,unit,stock_quantity,selling_price_usd,cost_price_usd,is_active) VALUES(3,'Tea','tea','8100','pcs',3,5,2,1)`)
  run('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(3,91,3)')
  run(`INSERT INTO product_batches(id,variant_product_id,batch_key,unit_cost_usd,is_active) VALUES(31,3,'k31',2,1)`)
  run('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(31,91,3)')
  h.setActionTier(() => 'full')
  // A merge into a product that already took one in closes that earlier merge's Undo; the preview counts them.
  const preview = await h.app.request('http://local/possible-duplicates/merge-preview?keepId=1&mergeId=3', {}, { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
  assert.equal((await preview.json()).closesMergeUndo, 1)
  const again =await send('/possible-duplicates/merge', { keepId: 1, mergeId: 3, stock: 'write_off', stock_reason: 'Missing', reason: 'Not on the shelf' })
  assert.equal(again.status, 200, JSON.stringify(again.json))
  const actions = h.load('routes/actionHistory.ts').default
  const history = raw.prepare('SELECT id FROM action_history ORDER BY id DESC LIMIT 1').get({})
  const replay = async (direction, generation) => {
    const res = await actions.request(`http://local/${history.id}/${direction}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ require_applied: true, expected_generation: generation }) }, { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
    return { status: res.status, json: await res.json() }
  }
  h.setActionTier((user, section) => (section === 'inventory' ? 'none' : 'full'))
  const undo = await replay('undo', 0)
  assert.equal(undo.status, 200, JSON.stringify(undo.json))
  const redo = await replay('redo', 1)
  assert.equal(redo.status, 403, JSON.stringify(redo.json))
  assert.equal(stockOf(3), 3)
  console.log('PASS the merge right alone moves stock but does not remove it')
})().catch((error) => { console.error(error); process.exit(1) })
