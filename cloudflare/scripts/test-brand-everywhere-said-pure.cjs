'use strict'
// "Rename the brand everywhere" is not carried when the same save merges the product or waits for review: it is said.
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

let queue = null
const h = createProductsRouteHarness({ user: { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' },
  overrides: { '../lib/reviewGate': { maybeQueueForReview: async () => queue } } })
const raw = h.raw
const DB = { prepare: (sql) => raw.prepare(sql), batch: (items) => raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params }))) }
const run = (sql) => seedStockFixture(raw, () => raw.prepare(sql).run({}))
const put = async (id, body) => {
  const res = await h.app.request(`http://local/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
  return { status: res.status, json: await res.json() }
}
const brandOf = (id) => raw.prepare('SELECT brand FROM products WHERE id=@id').get({ id }).brand
for (const [id, name, barcode] of [[1, 'Tea', '111'], [2, 'Coffee', '222'], [3, 'Cocoa', '333']]) {
  run(`INSERT INTO products(id,name,name_key,barcode,brand,brands,unit,stock_quantity,selling_price_usd,is_active,updated_at)
    VALUES(${id},'${name}',lower('${name}'),'${barcode}','Dior','Dior','pcs',0,5,1,'2026-12-28 09:00:00')`)
}
const everywhere = { brand: 'Dior Beauty', brands: 'Dior Beauty', __brand_scope: 'all', __brand_from: 'Dior', seen: { brand: 'Dior', brands: 'Dior' } }

;(async () => {
  queue = 7
  const waiting = await put(3, everywhere)
  assert.equal(waiting.status, 202, JSON.stringify(waiting.json))
  assert.deepEqual(waiting.json.renamed_alone, ['brand'])
  queue = null
  const merged = await put(1, { ...everywhere, name: 'Coffee', barcode: '222', seen: { ...everywhere.seen, name: 'Tea', barcode: '111' } })
  assert.equal(merged.status, 200, JSON.stringify(merged.json))
  assert.equal(merged.json.merged_into, 2)
  assert.deepEqual(merged.json.renamed_alone, ['brand'])
  assert.equal(brandOf(3), 'Dior', 'the other products keep their brand')
  console.log('PASS a brand rename that is not carried is said')
})().catch((error) => { console.error(error); process.exit(1) })
