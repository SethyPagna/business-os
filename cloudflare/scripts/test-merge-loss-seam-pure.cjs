'use strict'
// A merge that removes stock writes ONE loss line for it: with the person's reason when one was given, and one all the same on
// the road that has none (a redo of a merge from before the reason was asked). Never two, never none.
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const owner = { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' }

function world() {
  const h = createProductsRouteHarness({ user: owner })
  const raw = h.raw
  const DB = { prepare: (sql) => raw.prepare(sql), batch: (items) => raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params }))) }
  const run = (sql) => seedStockFixture(raw, () => raw.prepare(sql).run({}))
  run(`INSERT INTO branches(id,name,is_active) VALUES(91,'Shop',1)`)
  for (const [id, stock] of [[1, 0], [2, 5]]) run(`INSERT INTO products(id,name,name_key,barcode,unit,stock_quantity,selling_price_usd,cost_price_usd,is_active) VALUES(${id},'Tea','tea','8100','pcs',${stock},5,2,1)`)
  run(`INSERT INTO product_batches(id,variant_product_id,batch_key,received_at,unit_cost_usd,is_active) VALUES(21,2,'k21','2026-12-28',2,1)`)
  run('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(21,91,5)')
  run('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(2,91,5)')
  const lines = () => raw.prepare("SELECT quantity AS q, total_cost_usd AS usd, reason FROM inventory_movements WHERE movement_type IN ('write_off','adjustment')").all({}).map((row) => ({ ...row }))
  const losses = h.load('lib/removalLosses.ts')
  const lost = () => losses.summarizeRemovalLosses(raw.prepare(`SELECT ${losses.REMOVAL_LOSS_SELECT} ${losses.REMOVAL_LOSS_FROM} WHERE ${losses.removalLossMovementWhere('m')}`).all({}))
  const check = (name, note) => {
    assert.deepEqual(lines().map((row) => [row.q, row.usd]), [[5, 10]], `${name}: ${JSON.stringify(lines())}`)
    assert.match(lines()[0].reason, note, name)
    assert.deepEqual([lost().removal_loss_qty, lost().removal_loss_usd], [5, 10], name)
    console.log(`PASS ${name}`)
  }
  return { h, raw, DB, check }
}

;(async () => {
  const named = world()
  const res = await named.h.app.request('http://local/possible-duplicates/merge', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ keepId: 1, mergeId: 2, stock: 'write_off', stock_reason: 'Missing', reason: 'Not on the shelf' }) },
  { DB: named.DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
  assert.equal(res.status, 200, JSON.stringify(await res.json()))
  named.check('with a reason', /Not on the shelf.*removed -- stock written off/s)

  const unnamed = world()
  await unnamed.h.load('routes/products.ts').foldDuplicateProductInto({ DB: unnamed.DB }, unnamed.h.db, owner, { id: 1, name: 'Tea' }, { id: 2, name: 'Tea' },
    new Map([[91, 'Shop']]), 'test merge', 'write_off')
  unnamed.check('without a reason', /removed -- stock written off/)
})().catch((error) => { console.error(error); process.exit(1) })
