// A product edit is judged by the fields the person saw and is changing, not by the row's time stamp, on the REAL routes
// over every migration: a sale while the form is open, another person's change while it is open, approval after a sale,
// approval after a price change.
// Run: node scripts/test-product-edit-clash-pure.cjs
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const owner = { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' }
let h
h = createProductsRouteHarness({ user: owner, overrides: { '../lib/reviewGate': { maybeQueueForReview: (...args) => h.load('lib/reviewGate.ts').maybeQueueForReview(...args) } } })
const raw = h.raw
const reviews = h.load('routes/reviewQueue.ts').default
const run = (sql) => raw.prepare(sql).run({})
const DB = { prepare: (sql) => raw.prepare(sql), batch: (items) => raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params }))) }
const send = async (app, method, path, body) => {
  const res = await app.request(`http://local${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
  return { status: res.status, json: await res.json() }
}
const row = (id) => raw.prepare('SELECT * FROM products WHERE id=@id').get({ id })
let sales = 0
const sell = (id) => seedStockFixture(raw, () => run(`UPDATE products SET stock_quantity=stock_quantity-1, updated_at='2026-12-27 10:00:0${++sales}' WHERE id=${id}`))
const otherPerson = (id, set) => seedStockFixture(raw, () => run(`UPDATE products SET ${set}, updated_at='2026-12-27 11:00:00' WHERE id=${id}`))
const typedCost = (id, cost) => seedStockFixture(raw, () => run(`INSERT INTO product_cost_entries(product_id,cost_usd,previous_cost_usd,source,created_at) VALUES(${id},${cost},1,'manual','2026-12-27 11:00:00')`))
function product(id) {
  seedStockFixture(raw, () => run(`INSERT INTO products(id,name,name_key,barcode,unit,description,category,stock_quantity,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,updated_at)
    VALUES(${id},'Tea ${id}','tea ${id}','${id}','pcs','Green','Drinks',9,2,8000,1,4000,'2026-12-27 09:00:00')`))
  return row(id)
}
// What the editor sends: the whole row it opened, the person's edits on top, and what it saw.
const form = (opened, edits) => ({ ...opened, ...edits, expectedUpdatedAt: opened.updated_at, seen: { ...opened } })

;(async () => {
  // ---- a sale while the form is open ----
  let opened = product(1)
  sell(1)
  let res = await send(h.app, 'PUT', '/1', form(opened, { description: 'Black', selling_price_usd: 3 }))
  assert.equal(res.status, 200, JSON.stringify(res.json))
  assert.deepEqual([row(1).description, row(1).selling_price_usd, row(1).stock_quantity], ['Black', 3, 8])

  // ---- another person changes the price while the form is open ----
  opened = product(2)
  otherPerson(2, 'selling_price_usd=5')
  res = await send(h.app, 'PUT', '/2', form(opened, { selling_price_usd: 3, description: 'Black' }))
  assert.equal(res.status, 409)
  assert.equal(res.json.code, 'write_conflict')
  assert.deepEqual(res.json.changed, [{ field: 'selling_price_usd', from: 2, to: 5 }])
  assert.match(res.json.error, /selling price \(USD\) from "2" to "5"/)
  assert.deepEqual([row(2).selling_price_usd, row(2).description], [5, 'Green'], 'nothing was saved')
  // The same press again is refused again: the old form never wins by being sent twice.
  assert.equal((await send(h.app, 'PUT', '/2', form(opened, { selling_price_usd: 3 }))).status, 409)
  // A field the person did not change keeps the other person's value.
  res = await send(h.app, 'PUT', '/2', form(opened, { description: 'Black' }))
  assert.equal(res.status, 200, JSON.stringify(res.json))
  assert.deepEqual([row(2).selling_price_usd, row(2).description], [5, 'Black'])
  // A clash in a detail is named too.
  opened = product(3)
  otherPerson(3, "description='Theirs'")
  res = await send(h.app, 'PUT', '/3', form(opened, { description: 'Mine' }))
  assert.deepEqual(res.json.changed, [{ field: 'description', from: 'Green', to: 'Theirs' }])

  // An older page sends no `seen`: the stamp check stays.
  opened = product(4)
  sell(4)
  res = await send(h.app, 'PUT', '/4', { description: 'Black', expectedUpdatedAt: opened.updated_at })
  assert.equal(res.status, 409)

  // ---- approval after a sale, and after a price change ----
  const reviewer = { id: 2, username: 'staff', name: 'Staff', permissions: JSON.stringify({ products: 'review', product_cost_view: true, product_cost_edit: true }) }
  const queue = async (id, edits, withSeen) => {
    const before = row(id)
    h.setUser(reviewer)
    const body = withSeen ? form(before, edits) : { ...edits, expectedUpdatedAt: before.updated_at }
    const queued = await send(h.app, 'PUT', `/${id}`, body)
    h.setUser(owner)
    assert.equal(queued.status, 202, JSON.stringify(queued.json))
    return queued.json.pendingActionId
  }
  const approve = (pending) => send(reviews, 'POST', `/${pending}/approve`, {})
  product(5)
  let waiting = await queue(5, { selling_price_usd: 3, description: 'Black' }, true)
  sell(5)
  res = await approve(waiting)
  assert.equal(res.status, 200, JSON.stringify(res.json))
  assert.deepEqual([row(5).selling_price_usd, row(5).description, row(5).stock_quantity], [3, 'Black', 8])
  // Saved by an older page, with no before-values: the time stamp stays the guard, so nothing is overwritten unseen.
  product(6)
  waiting = await queue(6, { description: 'Black' }, false)
  otherPerson(6, "category='Theirs'")
  res = await approve(waiting)
  assert.equal(res.status, 409, JSON.stringify(res.json))
  assert.deepEqual([row(6).description, row(6).category], ['Green', 'Theirs'])
  // A page that sends a before-value for only some fields is judged by the stamp too.
  const partial = product(10)
  sell(10)
  res = await send(h.app, 'PUT', '/10', { description: 'Black', category: 'Tea', expectedUpdatedAt: partial.updated_at, seen: { description: 'Green' } })
  assert.equal(res.status, 409, JSON.stringify(res.json))
  product(7)
  let pending = await queue(7, { selling_price_usd: 3 }, true)
  otherPerson(7, 'selling_price_usd=5')
  res = await approve(pending)
  assert.equal(res.status, 409)
  assert.equal(res.json.code, 'product_money_state_conflict')
  assert.match(res.json.error, /selling price \(USD\) from "2" to "5"/)
  assert.equal(row(7).selling_price_usd, 5)
  product(8)
  pending = await queue(8, { description: 'Mine' }, true)
  otherPerson(8, "description='Theirs'")
  res = await approve(pending)
  assert.equal(res.status, 409)
  assert.match(res.json.error, /description from "Green" to "Theirs"/)
  assert.equal(row(8).description, 'Theirs')
  product(9)
  pending = await queue(9, { cost_price_usd: 2 }, true)
  otherPerson(9, 'cost_price_usd=7')
  typedCost(9, 7)
  res = await approve(pending)
  assert.equal(res.status, 409)
  assert.match(res.json.error, /cost price \(USD\)/)
  assert.doesNotMatch(res.json.error, /"7"/, 'a cost is named, never printed')

  // ---- B-4c: a sale moves the average cost by itself; that is nobody's change ----
  opened = product(11)
  otherPerson(11, 'cost_price_usd=1.0002')
  res = await send(h.app, 'PUT', '/11', form(opened, { cost_price_usd: 3 }))
  assert.equal(res.status, 200, JSON.stringify(res.json))
  assert.equal(row(11).cost_price_usd, 3)
  product(12)
  pending = await queue(12, { cost_price_usd: 3 }, true)
  otherPerson(12, 'cost_price_usd=1.0002')
  res = await approve(pending)
  assert.equal(res.status, 200, JSON.stringify(res.json))
  assert.equal(row(12).cost_price_usd, 3)
  // Typed by somebody, or received at another cost, since the product was opened: still refused.
  opened = product(13)
  otherPerson(13, 'cost_price_usd=7')
  typedCost(13, 7)
  res = await send(h.app, 'PUT', '/13', form(opened, { cost_price_usd: 3 }))
  assert.equal(res.status, 409, JSON.stringify(res.json))
  assert.equal(row(13).cost_price_usd, 7)
  opened = product(14)
  otherPerson(14, 'cost_price_usd=1.5')
  seedStockFixture(raw, () => run(`INSERT INTO product_batches(variant_product_id,batch_key,unit_cost_usd,is_active,created_at,updated_at) VALUES(14,'d14',2,1,'2026-12-27 11:00:00','2026-12-27 11:00:00')`))
  res = await send(h.app, 'PUT', '/14', form(opened, { cost_price_usd: 3 }))
  assert.equal(res.status, 409, JSON.stringify(res.json))
  assert.notEqual(row(14).cost_price_usd, 3)
  // P-6: judged from the values SEEN, not from a newer row version the page picked up after a refusal.
  opened = product(15)
  otherPerson(15, 'cost_price_usd=7')
  typedCost(15, 7)
  seedStockFixture(raw, () => run(`UPDATE products SET updated_at='2026-12-27 12:00:00' WHERE id=15`))
  res = await send(h.app, 'PUT', '/15', { ...form(opened, { cost_price_usd: 6 }), expectedUpdatedAt: '2026-12-27 12:00:00' })
  assert.equal(res.status, 409, JSON.stringify(res.json))
  // P-6: a received date's cost corrected, or a merge into the product, is a person's change too.
  seedStockFixture(raw, () => run(`INSERT INTO branches(id,name,is_active) VALUES(77,'B',1)`))
  for (const [id, change] of [
    [16, `UPDATE product_batches SET unit_cost_usd=6.84, updated_at='2026-12-27 11:00:00' WHERE variant_product_id=16`],
    [17, `INSERT INTO inventory_movements(product_id,branch_id,movement_type,quantity,reason,created_at) VALUES(17,77,'adjustment',1,'Merged duplicate product "x" (#2) into this product -- edit','2026-12-27 11:00:00')`],
  ]) {
    product(id)
    seedStockFixture(raw, () => run(`INSERT INTO product_batches(variant_product_id,batch_key,unit_cost_usd,is_active,created_at,updated_at) VALUES(${id},'d${id}',1,1,'2026-12-26 09:00:00','2026-12-26 09:00:00')`))
    seedStockFixture(raw, () => run(`UPDATE products SET cost_price_usd=1, updated_at='2026-12-27 09:00:00' WHERE id=${id}`))
    opened = row(id)
    seedStockFixture(raw, () => run(change))
    seedStockFixture(raw, () => run(`UPDATE products SET cost_price_usd=6, updated_at='2026-12-27 11:00:00' WHERE id=${id}`))
    res = await send(h.app, 'PUT', `/${id}`, form(opened, { cost_price_usd: 3 }))
    assert.equal(res.status, 409, `${id} ${JSON.stringify(res.json)}`)
  }
  // P-8: a waiting cost edit, one sale that moves the cost and its purchase twin: approved.
  product(18)
  seedStockFixture(raw, () => run(`UPDATE products SET purchase_price_usd=1, updated_at='2026-12-27 09:00:00' WHERE id=18`))
  // The request names the cost alone, as the reviewer's did.
  h.setUser(reviewer)
  const waits = await send(h.app, 'PUT', '/18', { cost_price_usd: 6, expectedUpdatedAt: row(18).updated_at, seen: { cost_price_usd: 1, updated_at: row(18).updated_at } })
  h.setUser(owner)
  assert.equal(waits.status, 202, JSON.stringify(waits.json))
  pending = waits.json.pendingActionId
  otherPerson(18, 'cost_price_usd=1.0002, purchase_price_usd=1.0002')
  res = await approve(pending)
  assert.equal(res.status, 200, JSON.stringify(res.json))
  assert.equal(row(18).cost_price_usd, 6)
  console.log('PASS product edit clashes are judged by field')
})().catch((error) => { console.error(error); process.exit(1) })
