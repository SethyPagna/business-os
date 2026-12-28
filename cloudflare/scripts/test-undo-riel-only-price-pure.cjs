'use strict'
// Undo of a price edit on a product that had a riel price only, after somebody else changed its cost: the riel price comes
// back, the newer cost stays. The riel rule is passed only by an Undo of a person who may change prices.
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const h = createProductsRouteHarness({ user: { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' } })
const raw = h.raw
const DB = { prepare: (sql) => raw.prepare(sql), batch: (items) => raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params }))) }
const run = (sql) => seedStockFixture(raw, () => raw.prepare(sql).run({}))
const put = async (body) => {
  const res = await h.app.request('http://local/1', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
  return { status: res.status, json: await res.json() }
}
const row = () => ({ ...raw.prepare('SELECT selling_price_usd AS usd, selling_price_khr AS khr, cost_price_usd AS cost FROM products WHERE id=1').get({}) })

run(`INSERT INTO products(id,name,name_key,barcode,unit,stock_quantity,selling_price_usd,selling_price_khr,cost_price_usd,is_active,updated_at)
  VALUES(1,'Tea','tea','8100','pcs',0,0,4000,1,1,'2026-12-27 09:00:00')`)

const before = { selling_price_usd: 0, selling_price_khr: 4000 }
const after = { selling_price_usd: 2, selling_price_khr: 8200 }
const undo = (extra) => ({ ...before, seen: after, restore: true, ...extra })

;(async () => {
  const edited = await put({ ...after, seen: before })
  assert.equal(edited.status, 200, JSON.stringify(edited.json))
  run(`UPDATE products SET cost_price_usd=1.5, updated_at='2026-12-27 11:00:00' WHERE id=1`)

  const plain = await put({ ...before, seen: after, restore_prices: true })
  assert.equal(plain.json.code, 'product_price_needs_usd', 'an ordinary edit does not pass the riel rule by naming the flag')
  h.setActionTier((user, section, action) => (action === 'price' ? 'none' : 'full'))
  const noRight = await put(undo({ restore_prices: true }))
  assert.ok(noRight.status >= 400, JSON.stringify(noRight.json))
  assert.deepEqual(row(), { usd: 2, khr: 8200, cost: 1.5 })

  h.setActionTier(() => 'full')
  const undone = await put(undo({ restore_prices: true }))
  assert.equal(undone.status, 200, JSON.stringify(undone.json))
  assert.deepEqual(row(), { usd: 0, khr: 4000, cost: 1.5 })
  console.log('PASS Undo puts back a riel-only price and keeps the newer cost')
})().catch((error) => { console.error(error); process.exit(1) })
