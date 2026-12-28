'use strict'
// An undone transfer does not close its products to a merge. Its Redo then says the products were merged, and works again
// once the merge is undone.
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

// The transfer route also reads toDbBool from lib/db, which the harness's stub does not carry.
let harnessDb = null
const database = { getDb: () => harnessDb, toDbBool: (value) => (value ? 1 : 0) }
const h = createProductsRouteHarness({ user: { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' }, overrides: { '../lib/db': database, './db': database } })
harnessDb = h.db
const raw = h.raw
const DB = { prepare: (sql) => raw.prepare(sql), batch: (items) => raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params }))) }
const run = (sql) => seedStockFixture(raw, () => raw.prepare(sql).run({}))
const send = async (app, path, body) => {
  const res = await app.request(`http://local${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
  return { status: res.status, json: await res.json() }
}
const stock = () => raw.prepare('SELECT product_id AS p, branch_id AS b, quantity AS q FROM branch_stock WHERE quantity<>0 ORDER BY 1,2').all({}).map((row) => ({ ...row }))

run(`INSERT INTO branches(id,name,is_active) VALUES(91,'Shop',1),(92,'Warehouse',1)`)
for (const id of [1, 2]) run(`INSERT INTO products(id,name,name_key,barcode,unit,stock_quantity,selling_price_usd,cost_price_usd,is_active) VALUES(${id},'Tea','tea','8100','pcs',5,5,2,1)`)
for (const [lot, product, date] of [[11, 1, '2026-01-01'], [21, 2, '2026-02-02']]) {
  run(`INSERT INTO product_batches(id,variant_product_id,batch_key,received_at,unit_cost_usd,is_active) VALUES(${lot},${product},'k${lot}','${date}',2,1)`)
  run(`INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(${lot},91,5)`)
  run(`INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(${product},91,5)`)
}

;(async () => {
  const inventory = h.load('routes/inventory.ts').default
  const actions = h.load('routes/actionHistory.ts').default
  const moved = await send(inventory, '/transfer', { transfer_provenance_version: 1, productId: 2, fromBranchId: 91, toBranchId: 92, quantity: 2, reason: 'shelf', client_request_id: '2f1c9a6e-4b7d-4c1e-9a3f-8d5e6c7b1a20' })
  assert.equal(moved.status, 200, JSON.stringify(moved.json))
  const transfer = raw.prepare('SELECT id FROM action_history ORDER BY id DESC LIMIT 1').get({})
  const replay = (id, direction, generation) => send(actions, `/${id}/${direction}`, { require_applied: true, expected_generation: generation })
  const reversed = await replay(transfer.id, 'undo', 0)
  assert.equal(reversed.status, 200, JSON.stringify(reversed.json))

  const merged = await send(h.app, '/possible-duplicates/merge', { keepId: 1, mergeId: 2, stock: 'merge' })
  assert.equal(merged.status, 200, JSON.stringify(merged.json))
  const merge = raw.prepare('SELECT id FROM action_history ORDER BY id DESC LIMIT 1').get({})
  const afterMerge = stock()
  const redo = await replay(transfer.id, 'redo', 1)
  assert.equal(redo.status, 409, JSON.stringify(redo.json))
  assert.match(String(redo.json.error), /merged/)
  assert.deepEqual(stock(), afterMerge)

  const undone = await replay(merge.id, 'undo', 0)
  assert.equal(undone.status, 200, JSON.stringify(undone.json))
  const again = await replay(transfer.id, 'redo', 1)
  assert.equal(again.status, 200, JSON.stringify(again.json))
  assert.deepEqual(stock(), [{ p: 1, b: 91, q: 5 }, { p: 2, b: 91, q: 3 }, { p: 2, b: 92, q: 2 }])
  console.log('PASS an undone transfer does not close a product to merges')
})().catch((error) => { console.error(error); process.exit(1) })
