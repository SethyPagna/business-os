'use strict'
// Owner, 27 Dec 2026: pairs marked "Keep both" are never joined by the system, also when a third row links them.
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const owner = { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' }
const h = createProductsRouteHarness({ user: owner })
const raw = h.raw
const identity = h.load('lib/productIdentity.ts')
const DB = { prepare: (sql) => raw.prepare(sql), batch: (items) => raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params }))) }
const run = (sql) => seedStockFixture(raw, () => raw.prepare(sql).run({}))
const send = async (method, path, body) => {
  const res = await h.app.request(`http://local${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
  return { status: res.status, json: await res.json() }
}
const product = (id, name, barcode, price = 5) => run(`INSERT INTO products(id,name,name_key,barcode,unit,selling_price_usd,cost_price_usd,is_active,updated_at)
  VALUES(${id},'${name}','${name.toLowerCase()}','${barcode}','pcs',${price},2,1,'2026-12-27 09:00:00')`)
const active = (id) => raw.prepare('SELECT is_active FROM products WHERE id=@id').get({ id }).is_active
const groups = async () => (await identity.findDuplicateProductGroups(h.db ?? DB)).map((group) => [group.canonical.id, ...group.duplicates.map((row) => row.id)].sort((a, b) => a - b))

;(async () => {
  // Three rows of one name; 1 and 2 share no barcode, the empty third row would link them to either.
  product(1, 'Soap', '0601')
  product(2, 'Soap', '601')
  product(3, 'Soap', '')
  assert.deepEqual(await groups(), [[1, 2, 3]])
  const kept = await send('POST', '/possible-duplicates/dismiss', { type: 'leadingzero', value: '601' })
  assert.equal(kept.status, 200, JSON.stringify(kept.json))
  const after = await groups()
  assert.ok(after.every((group) => !(group.includes(1) && group.includes(2))), JSON.stringify(after))
  assert.equal(after.length, 1, 'the third row still joins one of them')

  // A marked pair made identical by an edit is saved, not merged.
  product(4, 'Oil', '7001')
  product(5, 'Oil Big', '7001')
  await send('POST', '/possible-duplicates/dismiss', { type: 'barcode', value: '7001' })
  const renamed = await send('PUT', '/5', { name: 'Oil', expectedUpdatedAt: '2026-12-27 09:00:00' })
  assert.equal(renamed.status, 200, JSON.stringify(renamed.json))
  assert.equal(renamed.json.merged_into, undefined, JSON.stringify(renamed.json))
  assert.deepEqual([active(4), active(5)], [1, 1])

  // An unmarked pair still joins on the same edit.
  product(6, 'Gel', '7002')
  product(7, 'Gel Big', '7002')
  const joined = await send('PUT', '/7', { name: 'Gel', expectedUpdatedAt: '2026-12-27 09:00:00' })
  assert.equal(joined.status, 200, JSON.stringify(joined.json))
  assert.equal(joined.json.merged_into, 6)
  console.log('PASS kept-apart pairs are never joined by the system')
})().catch((error) => { console.error(error); process.exit(1) })
