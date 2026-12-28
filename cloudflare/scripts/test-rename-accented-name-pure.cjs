'use strict'
// "Rename them all" for a name with an accented capital. name_key is SQLite's lower(), which leaves "Ô" alone, so every
// comparison with it folds A to Z only.
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const h = createProductsRouteHarness({ user: { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' } })
const raw = h.raw
const DB = { prepare: (sql) => raw.prepare(sql), batch: (items) => raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params }))) }
const run = (sql) => seedStockFixture(raw, () => raw.prepare(sql).run({}))
const send = async (method, path, body) => {
  const res = await h.app.request(`http://local${path}`, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) }, { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
  return { status: res.status, json: await res.json() }
}
const names = () => raw.prepare('SELECT name FROM products ORDER BY id').all({}).map((row) => row.name)

for (const [id, barcode] of [[1, '111'], [2, '222']]) {
  run(`INSERT INTO products(id,name,name_key,barcode,unit,stock_quantity,selling_price_usd,is_active,updated_at)
    VALUES(${id},'LANCÔME Powder',lower('LANCÔME Powder'),'${barcode}','pcs',0,5,1,'2026-12-28 09:00:00')`)
}

;(async () => {
  const res = await send('PUT', '/1', { name: 'Loose Powder', __rename_scope: 'group', __rename_from: 'LANCÔME Powder', seen: { name: 'LANCÔME Powder' } })
  assert.equal(res.status, 200, JSON.stringify(res.json))
  assert.deepEqual(names(), ['Loose Powder', 'Loose Powder'])
  assert.deepEqual((res.json.renamed_rows || []).map((row) => row.id).sort(), [1, 2], 'the Undo gets every product that was renamed')
  // And back to the accented name, together.
  const back = await send('PUT', '/1', { name: 'LANCÔME Powder', __rename_scope: 'group', __rename_from: 'Loose Powder', seen: { name: 'Loose Powder' } })
  assert.equal(back.status, 200, JSON.stringify(back.json))
  assert.deepEqual(names(), ['LANCÔME Powder', 'LANCÔME Powder'])
  // The twin lookup finds it too, so a second copy is not made.
  const twin = await h.load('lib/productIdentity.ts').findSameIdentityProduct(h.db, 'LANCÔME  Powder', '111', null)
  assert.equal(twin?.id, 1)
  console.log('PASS a name with an accented capital is renamed for all its products')
})().catch((error) => { console.error(error); process.exit(1) })
