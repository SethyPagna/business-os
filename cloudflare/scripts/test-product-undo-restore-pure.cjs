// Undo / Redo of a product edit on the REAL route over every migration: a field goes back only where the product still holds
// what the undone action wrote; what somebody else changed since stays and is named; an older page's whole old row does no harm.
// Run: node scripts/test-product-undo-restore-pure.cjs
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const owner = { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' }
const h = createProductsRouteHarness({ user: owner })
const raw = h.raw
const run = (sql) => raw.prepare(sql).run({})
let beforeWrite = null
const DB = {
  prepare: (sql) => raw.prepare(sql),
  batch: (items) => {
    const mutate = beforeWrite
    if (mutate && items.some((item) => /UPDATE "products" SET/.test(item.sql))) { beforeWrite = null; mutate() }
    return raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params })))
  },
}
const put = async (id, body) => {
  const res = await h.app.request(`http://local/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
  return { status: res.status, json: await res.json() }
}
const row = (id) => raw.prepare('SELECT * FROM products WHERE id=@id').get({ id })
const otherPerson = (id, set) => seedStockFixture(raw, () => run(`UPDATE products SET ${set}, updated_at='2026-12-27 11:00:00' WHERE id=${id}`))
function product(id) {
  seedStockFixture(raw, () => run(`INSERT INTO products(id,name,name_key,barcode,unit,description,category,stock_quantity,selling_price_usd,selling_price_khr,wholesale_price_usd,cost_price_usd,cost_price_khr,updated_at)
    VALUES(${id},'Tea ${id}','tea ${id}','${id}','pcs','Green','Drinks',9,2,8000,1.5,1,4000,'2026-12-27 09:00:00')`))
  return row(id)
}
const pick = (from, keys) => Object.fromEntries(keys.map((key) => [key, from[key]]))
// The page's two payloads: what to put back, and what the action wrote.
const undo = (before, after, keys) => ({ ...pick(before, keys), seen: pick(after, keys), restore: true, userId: 1, userName: 'Owner' })

;(async () => {
  // ---- edit, somebody else changes the price, Undo, Redo ----
  const before = product(1)
  const edit = { category: 'Tea', selling_price_usd: 3, discount_label: 'Sale' }
  assert.equal((await put(1, { ...edit, seen: before })).status, 200)
  const after = row(1)
  const keys = Object.keys(edit)
  otherPerson(1, "selling_price_usd=15, wholesale_price_usd=12")
  let res = await put(1, undo(before, after, keys))
  assert.equal(res.status, 200, JSON.stringify(res.json))
  assert.deepEqual([row(1).category, row(1).selling_price_usd, row(1).wholesale_price_usd, row(1).discount_label || ''], ['Drinks', 15, 12, ''])
  assert.deepEqual(res.json.kept, [{ field: 'selling_price_usd', from: 3, to: 15 }])
  res = await put(1, undo(after, before, keys))
  assert.deepEqual([row(1).category, row(1).selling_price_usd, row(1).discount_label], ['Tea', 15, 'Sale'])
  assert.deepEqual(res.json.kept.map((change) => change.field), ['selling_price_usd'])
  assert.equal(row(1).cost_price_usd, 1, 'a cost the action did not change is never written')

  // ---- a right is asked only for what is really written ----
  h.setActionTier((user, section, action) => (action === 'price' ? 'none' : 'full'))
  otherPerson(1, 'selling_price_usd=20')
  res = await put(1, undo(before, row(1), ['category']))
  assert.equal(res.status, 200, JSON.stringify(res.json))
  assert.equal(row(1).category, 'Drinks')
  res = await put(1, undo(before, after, ['category', 'selling_price_usd']))
  assert.equal(res.status, 200, 'the price is not written, so no price right is asked')
  assert.equal(row(1).selling_price_usd, 20)
  h.setActionTier(() => 'full')

  // ---- nothing left to put back ----
  const stamp = row(1).updated_at
  res = await put(1, undo(before, after, ['selling_price_usd']))
  assert.deepEqual([res.status, res.json.unchanged, res.json.kept.length, row(1).updated_at], [200, true, 1, stamp])

  // ---- a change that lands between the read and the write is not overwritten ----
  const race = product(2)
  assert.equal((await put(2, { description: 'Black', seen: race })).status, 200)
  const raced = row(2)
  beforeWrite = () => otherPerson(2, "description='Theirs'")
  res = await put(2, undo(race, raced, ['description']))
  assert.equal(res.status, 409, JSON.stringify(res.json))
  assert.equal(row(2).description, 'Theirs')

  // ---- an older page sends the whole old row and no `seen` ----
  const old = product(3)
  assert.equal((await put(3, { category: 'Tea', selling_price_usd: 3, cost_price_usd: 2, seen: old })).status, 200)
  otherPerson(3, 'selling_price_usd=15, wholesale_price_usd=12')
  const wholeRow = { ...pick(old, ['name', 'barcode', 'category', 'unit', 'description', 'selling_price_usd', 'selling_price_khr', 'wholesale_price_usd', 'cost_price_usd', 'cost_price_khr']), is_group: 0, parent_id: null, expectedUpdatedAt: row(3).updated_at, userId: 1 }
  res = await put(3, wholeRow)
  assert.equal(res.status, 200, JSON.stringify(res.json))
  assert.deepEqual([row(3).category, row(3).selling_price_usd, row(3).wholesale_price_usd, row(3).cost_price_usd], ['Drinks', 15, 12, 2])
  const untouched = product(4)
  otherPerson(4, 'selling_price_usd=15')
  res = await put(4, { ...pick(untouched, ['name', 'category', 'selling_price_usd']), is_group: 0, parent_id: null })
  assert.equal(res.status, 409, 'no record of this person\'s own edit: nothing is written, and an older page is told')
  assert.equal(row(4).selling_price_usd, 15)
  console.log('PASS product Undo / Redo writes only what still holds')
})().catch((error) => { console.error(error); process.exit(1) })
