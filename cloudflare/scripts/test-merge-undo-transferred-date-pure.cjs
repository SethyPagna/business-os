'use strict'
// A received date that was once transferred moves in a merge. Undo moves it back and gives the transfer record its own
// product again, so the transfer can still be undone afterwards.
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const h = createProductsRouteHarness({ user: { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' } })
const raw = h.raw
const DB = { prepare: (sql) => raw.prepare(sql), batch: (items) => raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params }))) }
const run = (sql) => seedStockFixture(raw, () => raw.prepare(sql).run({}))
const send = async (app, path, body) => {
  const res = await app.request(`http://local${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
  return { status: res.status, json: await res.json() }
}
const all = (sql) => raw.prepare(sql).all({})
const members = () => all('SELECT receipt_id, ordinal, source_product_id AS s, destination_product_id AS d FROM transfer_operation_members ORDER BY receipt_id')
const triggers = () => all("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('product_batches','transfer_operation_members') ORDER BY name")

run(`INSERT INTO branches(id,name,is_active) VALUES(91,'Shop A',1),(92,'Shop B',1)`)
for (const id of [1, 2]) run(`INSERT INTO products(id,name,name_key,barcode,unit,stock_quantity,selling_price_usd,cost_price_usd,is_active) VALUES(${id},'Tea','tea','8100','pcs',5,5,2,1)`)
for (const [lot, product, date] of [[11, 1, '2026-01-01'], [21, 2, '2026-02-02']]) {
  run(`INSERT INTO product_batches(id,variant_product_id,batch_key,received_at,unit_cost_usd,is_active) VALUES(${lot},${product},'k${lot}','${date}',2,1)`)
  run(`INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(${lot},91,5)`)
  run(`INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(${product},91,5)`)
}
// One applied transfer of each product: the kept product's own must stay with it through the Undo.
for (const [receipt, product, lot] of [[1, 2, 21], [2, 1, 11]]) {
  run(`INSERT INTO transfer_operation_receipts(id,actor_id,request_id,request_digest,request_json,status,replay_state,provenance_version) VALUES(${receipt},1,'r${receipt}','d','{}','pending','applied',1)`)
  run(`INSERT INTO transfer_operation_members(receipt_id,ordinal,source_product_id,destination_product_id,source_branch_id,destination_branch_id,quantity,untracked_quantity,source_snapshot,destination_snapshot,allocations_json)
    VALUES(${receipt},0,${product},${product},91,92,1,0,'{}','{}','[{"source_batch_id":${lot},"destination_batch_id":${lot},"quantity":1}]')`)
  run(`UPDATE transfer_operation_receipts SET status='committed' WHERE id=${receipt}`)
}

;(async () => {
  const before = { members: members(), triggers: triggers() }
  const merged = await send(h.app, '/possible-duplicates/merge', { keepId: 1, mergeId: 2, stock: 'merge' })
  assert.equal(merged.status, 200, JSON.stringify(merged.json))
  assert.deepEqual(members().map((m) => [m.s, m.d]), [[1, 1], [1, 1]])

  const actions = h.load('routes/actionHistory.ts').default
  const history = raw.prepare('SELECT id FROM action_history ORDER BY id DESC LIMIT 1').get({})
  const undo = await send(actions, `/${history.id}/undo`, { require_applied: true, expected_generation: 0 })
  assert.equal(undo.status, 200, JSON.stringify(undo.json))
  assert.equal(raw.prepare('SELECT variant_product_id AS p FROM product_batches WHERE id=21').get({}).p, 2)
  assert.deepEqual(members(), before.members, 'each transfer record names its own product again')
  assert.deepEqual(triggers(), before.triggers)

  const redo = await send(actions, `/${history.id}/redo`, { require_applied: true, expected_generation: 1 })
  assert.equal(redo.status, 200, JSON.stringify(redo.json))
  assert.deepEqual(members().map((m) => [m.s, m.d]), [[1, 1], [1, 1]])
  const again = await send(actions, `/${history.id}/undo`, { require_applied: true, expected_generation: 2 })
  assert.equal(again.status, 200, JSON.stringify(again.json))
  assert.deepEqual(members(), before.members)
  console.log('PASS a merge with a transferred date is undone, records included')
})().catch((error) => { console.error(error); process.exit(1) })
