'use strict'
// Owner, 27 Dec 2026: stock removed by a product merge ("Remove the stock") is a loss like any other removal, and Undo of the
// merge takes the loss back.
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const owner = { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' }
const h = createProductsRouteHarness({ user: owner })
const raw = h.raw
const losses = h.load('lib/removalLosses.ts')
const DB = { prepare: (sql) => raw.prepare(sql), batch: (items) => raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params }))) }
const run = (sql) => seedStockFixture(raw, () => raw.prepare(sql).run({}))
const send = async (app, path, body) => {
  const res = await app.request(`http://local${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
  return { status: res.status, json: await res.json() }
}
const lost = () => losses.summarizeRemovalLosses(raw.prepare(`SELECT ${losses.REMOVAL_LOSS_SELECT} ${losses.REMOVAL_LOSS_FROM} WHERE ${losses.removalLossMovementWhere('m')}`).all({}))

run(`INSERT INTO branches(id,name,is_active) VALUES(91,'Shop A',1),(92,'Shop B',1)`)
function product(id, stock) {
  run(`INSERT INTO products(id,name,name_key,barcode,unit,stock_quantity,selling_price_usd,cost_price_usd,is_active) VALUES(${id},'Tea','tea','8100','pcs',${stock},5,2,1)`)
}
function lot(id, productId, branchId, quantity, cost) {
  run(`INSERT INTO product_batches(id,variant_product_id,batch_key,unit_cost_usd,is_active) VALUES(${id},${productId},'k${id}',${cost},1)`)
  run(`INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(${id},${branchId},${quantity})`)
}
product(1, 0)
product(2, 9)
run('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(2,91,7),(2,92,2)')
lot(11, 2, 91, 4, 3)
lot(12, 2, 91, 3, 2)
lot(13, 2, 92, 2, 'NULL') // cost never recorded: those pieces are flagged, not priced
lot(14, 2, 91, 0, 9)
run("UPDATE product_batches SET received_at='2026-09-01' WHERE id IN (11,13)")
run("UPDATE product_batches SET received_at='2026-09-02' WHERE id=12")
// In one branch, 3 pieces at $3 and 2 of unknown cost: the known $9 counts.
run("INSERT INTO branches(id,name,is_active) VALUES(93,'Shop C',1)")
run('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(2,93,5)')
lot(15, 2, 93, 3, 3)
lot(16, 2, 93, 2, 'NULL')
// Two costs on one day in one branch: each piece is valued at its own, on one line for the day.
lot(17, 2, 91, 2, 5)
run("UPDATE product_batches SET received_at='2026-09-01' WHERE id=17")
run('UPDATE branch_stock SET quantity=9 WHERE product_id=2 AND branch_id=91')
run("UPDATE products SET stock_quantity=16 WHERE id=2")

;(async () => {
  const merged = await send(h.app, '/possible-duplicates/merge', { keepId: 1, mergeId: 2, stock: 'write_off', stock_reason: 'Missing', reason: 'Not on the shelf' })
  assert.equal(merged.status, 200, JSON.stringify(merged.json))
  const expected = { qty: 16, usd: 37, unvalued: 2 }
  const read = () => { const s = lost(); return { qty: s.removal_loss_qty, usd: s.removal_loss_usd, unvalued: s.removal_loss_unvalued_rows } }
  assert.deepEqual(read(), expected)
  // A named loss is one line per received date of the given-up product, each at its own cost: Shop A 4 x $3, 3 x $2, 2 x $5.
  assert.deepEqual(raw.prepare("SELECT branch_id AS b, quantity AS q, total_cost_usd AS usd FROM inventory_movements WHERE movement_type='write_off' AND branch_id=91 ORDER BY quantity DESC").all({}).map((row) => [row.q, row.usd]),
    [[4, 12], [3, 6], [2, 10]])

  const actions = h.load('routes/actionHistory.ts').default
  const history = raw.prepare('SELECT id FROM action_history ORDER BY id DESC LIMIT 1').get({})
  const undo = await send(actions, `/${history.id}/undo`, { require_applied: true, expected_generation: 0 })
  assert.equal(undo.status, 200, JSON.stringify(undo.json))
  assert.deepEqual(read(), { qty: 0, usd: 0, unvalued: 0 }, 'Undo takes the loss back')
  const redo = await send(actions, `/${history.id}/redo`, { require_applied: true, expected_generation: 1 })
  assert.equal(redo.status, 200, JSON.stringify(redo.json))
  assert.deepEqual(read(), expected)
  console.log('PASS stock removed in a merge is a loss')
})().catch((error) => { console.error(error); process.exit(1) })
