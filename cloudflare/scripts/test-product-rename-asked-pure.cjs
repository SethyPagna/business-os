'use strict'
// "Rename the brand everywhere" and "rename the whole name" act only on the brand or name the person was asked about.
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const owner = { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' }
const h = createProductsRouteHarness({ user: owner })
const raw = h.raw
const DB = { prepare: (sql) => raw.prepare(sql), batch: (items) => raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params }))) }
const run = (sql) => seedStockFixture(raw, () => raw.prepare(sql).run({}))
const put = async (id, body) => {
  const res = await h.app.request(`http://local/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
  return { status: res.status, json: await res.json() }
}
let next = 0
const product = (name, brand) => {
  const id = ++next
  run(`INSERT INTO products(id,name,name_key,barcode,unit,brand,brands,is_active,updated_at) VALUES(${id},'${name}','${name.toLowerCase()}','90${id}','pcs','${brand}','${brand}',1,'2026-12-27 09:00:00')`)
  return id
}
const row = (id) => raw.prepare('SELECT * FROM products WHERE id=@id').get({ id })
const column = (ids, key) => ids.map((id) => row(id)[key])
const form = (opened, edits, extra) => ({ ...opened, ...edits, ...extra, expectedUpdatedAt: opened.updated_at, seen: { ...opened } })
// Somebody else saves, then the person picks "Save mine": what was seen is now what is stored.
const mine = (id, edits, extra) => form(row(id), edits, extra)

;(async () => {
  // Brand: B gave the edited product another brand while A was answering.
  const dior = [product('A', 'Dior'), product('B', 'Dior')]
  const mac = [product('C', 'Mac'), product('D', 'Mac')]
  run(`UPDATE products SET brand='Mac', brands='Mac' WHERE id=${dior[0]}`)
  let res = await put(dior[0], mine(dior[0], { brand: 'Chanel', brands: 'Chanel' }, { __brand_scope: 'all', __brand_from: 'Dior' }))
  assert.equal(res.status, 200, JSON.stringify(res.json))
  assert.deepEqual(column([...dior, ...mac], 'brand'), ['Chanel', 'Chanel', 'Mac', 'Mac'])

  // Name: the whole-name rename of a name the product no longer has renames this product alone.
  const rose = [product('Rose', 'x'), product('Rose', 'x')]
  const mint = [product('Mint', 'x'), product('Mint', 'x')]
  run(`UPDATE products SET name='Mint', name_key='mint' WHERE id=${rose[0]}`)
  res = await put(rose[0], mine(rose[0], { name: 'Silk' }, { __rename_scope: 'group', __rename_from: 'Rose' }))
  assert.equal(res.status, 200, JSON.stringify(res.json))
  assert.deepEqual(column([...rose, ...mint], 'name'), ['Silk', 'Rose', 'Mint', 'Mint'])
  assert.deepEqual(res.json.renamed_alone, ['name'])

  // S-4: a retry after a lost answer is not told that the others kept the name, when they did not.
  const oak = [product('Oak', 'x'), product('Oak', 'x')]
  const sent = mine(oak[0], { name: 'Elm' }, { __rename_scope: 'group', __rename_from: 'Oak' })
  res = await put(oak[0], sent)
  assert.equal(res.status, 200, JSON.stringify(res.json))
  res = await put(oak[0], sent)
  assert.equal(res.status, 200, JSON.stringify(res.json))
  assert.equal(res.json.renamed_alone, undefined, JSON.stringify(res.json.renamed_alone))
  assert.deepEqual(column(oak, 'name'), ['Elm', 'Elm'])

  // A page that names no old brand, on a product somebody else rebranded: the save is refused and nothing is renamed.
  const nars = [product('E', 'Nars'), product('F', 'Nars')]
  const opened = row(nars[0])
  run(`UPDATE products SET brand='Mac', brands='Mac' WHERE id=${nars[0]}`)
  res = await put(nars[0], form(opened, { brand: 'Kiko', brands: 'Kiko' }, { __brand_scope: 'all' }))
  assert.equal(res.status, 409, JSON.stringify(res.json))
  assert.deepEqual(column([...nars, ...mac], 'brand'), ['Mac', 'Nars', 'Mac', 'Mac'])
  // P-5: the others cannot be renamed: the product itself is saved, recorded and answered as renamed alone.
  const lola = [product('G', 'Lola'), product('H', 'Lola')]
  raw.prepare("CREATE TRIGGER no_history BEFORE INSERT ON action_history BEGIN SELECT RAISE(ABORT, 'no history'); END").run({})
  res = await put(lola[0], form(row(lola[0]), { brand: 'Nova', brands: 'Nova' }, { __brand_scope: 'all', __brand_from: 'Lola' }))
  raw.prepare('DROP TRIGGER no_history').run({})
  assert.equal(res.status, 200, JSON.stringify(res.json))
  assert.deepEqual(res.json.renamed_alone, ['brand'])
  assert.deepEqual(column(lola, 'brand'), ['Nova', 'Lola'])
  assert.ok(raw.prepare("SELECT 1 AS n FROM audit_logs WHERE entity='product' AND action='update' AND entity_id=@id").get({ id: String(lola[0]) }))
  console.log('PASS a rename acts only on what was asked about')
})().catch((error) => { console.error(error); process.exit(1) })
