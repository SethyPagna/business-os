// Read switch products_list_walk on a real local Worker (Miniflare D1, KV and Cache API) with the read-budget catalogue: what it saves, and that a save made through the app's own routes is in the
// till's next list.
//
//   1. The first list of a data version, and the kept one: rows read with the switch off and on, same bytes. Pinned: the first list reads less than 40% of what it did, the till's opening less than 10%.
//   2. After each real save (a rename, a Khmer name, a category, a price, a new product) the till's first page, its opening and Products show what today's production shows after the same save.
//   3. A price keeps the order (migration 0340: only what can move a product ends it): the list after it reads less than a tenth of today's; the list after a rename is ranked again.
//
// Run: node scripts/test-products-list-walk-native.cjs
'use strict'
const assert = require('node:assert/strict')
const { bootWorld } = require('./read-budget/world.cjs')

const TILL = '/api/products/search?page=1&pageSize=24&sort=name_asc&surface=pos&branchId=1&include=branch_stock,images&familyMetadata=0'
const OPENING = '/api/products/bootstrap?page=1&pageSize=24&sort=name_asc&surface=pos&branchId=1&metadata=0'
const PRODUCTS = '/api/products/search?page=1&pageSize=50&sort=created_desc&include=branch_stock,images,batches,tagged_lots'
const STATE = { report_atomic: 'on', report_atomic_long: 'on', ic_simple: 'on', ic_wired: 'on', ic_lot_counts: 'on', catalog_ranked_scope: 'on', products_typed_order_js: 'on' }

async function main() {
  // Two Workers on the same seed. `off` is today's production; it gets the same saves and is asked with nothing kept, so its answer is the fresh one.
  const on = await bootWorld({ tier: 'paid', switches: { ...STATE, products_list_walk: 'on' } })
  const off = await bootWorld({ tier: 'paid', switches: STATE })
  try {
    const ask = async (world, url) => { const r = await world.send('GET', url); assert.equal(r.status, 200, `${url} ${r.text.slice(0, 200)}`); return r }
    const figures = []
    for (const url of [TILL, OPENING, PRODUCTS]) {
      const [a, b] = [await ask(off, url), await ask(on, url)], [keptOff, kept] = [await ask(off, url), await ask(on, url)]
      assert.equal(b.text, a.text, `${url}: same bytes`)
      assert.equal(kept.text, a.text, `${url}: same bytes when kept`)
      figures.push({ url: url.slice(14, 60), first: `${a.rr} -> ${b.rr}`, kept: `${keptOff.rr} -> ${kept.rr}`, calls: `${a.calls} -> ${b.calls}` })
    }
    console.table(figures)
    const [firstOff, firstOn] = figures[0].first.split(' -> ').map(Number)
    assert.ok(firstOn * 2.5 < firstOff, `the first list reads far less: ${figures[0].first}`)
    const [openingOff, openingOn] = figures[1].first.split(' -> ').map(Number)
    assert.ok(openingOn * 10 < openingOff, `the till's opening uses the list kept for the grid: ${figures[1].first}`)

    const product = async (world, id) => (await world.all('SELECT * FROM products WHERE id = ?', id))[0]
    const both = async (label, method, url, body) => {
      for (const world of [on, off]) { const r = await world.send(method, url, typeof body === 'function' ? await body(world) : body); assert.ok(r.status < 300, `${label}: ${r.status} ${r.text.slice(0, 240)}`) }
    }
    const listed = JSON.parse((await ask(on, TILL)).text).items.map((row) => row.id)
    const SAVES = [
      ['a rename to the front', 'PUT', `/api/products/${listed[20]}`, { name: '000 First Now' }],
      ['a Khmer name', 'PUT', `/api/products/${listed[3]}`, { name: 'កក ថ្មី' }],
      ['a category', 'PUT', `/api/products/${listed[4]}`, { category: 'Speed Test' }],
      ['a price', 'PUT', `/api/products/${listed[5]}`, async (world) => { const p = await product(world, listed[5]); return { ...p, selling_price_usd: 77, expected_updated_at: p.updated_at, client_request_id: `speed-price-${world === on}` } }],
      ['a new product', 'POST', '/api/products', { name: '0000 New Cream', barcode: '7770001234', selling_price_usd: 3, selling_price_khr: 12000 }],
    ]
    const after = {}
    const asItIs = (id) => async (world) => { const p = await product(world, id); return { ...p, expected_updated_at: p.updated_at, client_request_id: `speed-as-it-is-${id}-${world === on}` } }
    // The first save of an old product also writes its category and brand in the newer columns: that moves nothing, but it is a change.
    await both('a product saved as it is', 'PUT', `/api/products/${listed[5]}`, asItIs(listed[5]))
    for (const [label, method, url, body] of SAVES) {
      for (const list of [TILL, OPENING, PRODUCTS]) await ask(on, list)
      await both(label, method, url, body)
      const next = await ask(on, TILL) // the very next request, no wait
      const right = await ask(off, TILL)
      after[label] = { today: right.rr, now: next.rr }
      const shape = (r) => JSON.stringify(JSON.parse(r.text).items.map((row) => [row.name, row.category, row.selling_price_usd, row.stock_quantity]))
      assert.equal(shape(next), shape(right), `the till's first page after ${label}`)
      assert.equal(shape(await ask(on, OPENING)), shape(await ask(off, OPENING)), `the till's opening after ${label}`)
      assert.equal(shape(await ask(on, PRODUCTS)), shape(await ask(off, PRODUCTS)), `Products after ${label}`)
    }
    console.table(after)
    assert.ok(after['a price'].now * 10 < after['a price'].today, `a price keeps the order: ${after['a price'].now} rows`)
    assert.ok(after['a rename to the front'].now > after['a price'].now * 3, 'a rename ends it')
    assert.match((await ask(on, TILL)).text, /0000 New Cream/)
    console.log(`ok  ${SAVES.length} saves through the routes are in the till's very next list, its opening and Products`)
    console.log('PASS test-products-list-walk-native')
  } finally { await on.dispose(); await off.dispose() }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1) })
