// GET /api/products/stock-ledger?branchIds= on the REAL route over every migration: rows, total and summary for the chosen
// branches, with read switches off and with cursor paging on; what before -> after means; refused input.
// Run: node scripts/test-stock-ledger-branches-pure.cjs
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

async function main(switches) {
  const h = createProductsRouteHarness({ user: { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' }, overrides: { '../lib/readSwitches': { readSwitch: async (_env, name) => switches.includes(name) } } })
  const raw = h.raw
  const run = (sql) => raw.prepare(sql).run({})
  seedStockFixture(raw, () => {
    run("INSERT OR REPLACE INTO branches(id,name,is_active) VALUES(1,'One',1),(2,'Two',1),(3,'Closed',0)")
    run("INSERT INTO products(id,name,name_key,name_normalized,barcode,sku,stock_quantity,selling_price_usd,selling_price_khr,is_active) VALUES(100,'P','p','p','b','s',17,1,4000,1)")
    for (const [branch, quantity] of [[1, 8], [2, 5], [3, 4]]) run(`INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(100,${branch},${quantity})`)
    // Oldest first: +10 at 1, +5 at 2, +4 at the closed branch, -2 at 1, and one row that names no branch.
    for (const [id, type, quantity, branch] of [[1, 'add', 10, 1], [2, 'add', 5, 2], [3, 'add', 4, 3], [4, 'sale', 2, 1], [5, 'add', 0, null]]) {
      run(`INSERT INTO inventory_movements(id,product_id,product_name,movement_type,quantity,branch_id,created_at) VALUES(${id},100,'P','${type}',${quantity},${branch ?? 'NULL'},'2026-12-0${id} 03:00:00')`)
    }
  })
  const get = async (query) => h.request('GET', `/stock-ledger?productId=100&pageSize=30${query}`)
  const ids = (json) => json.items.map((row) => row.id)

  const all = (await get('')).json
  assert.deepEqual(ids(all), [5, 4, 3, 2, 1])
  assert.equal(all.total, 5)
  assert.equal('branch_before_qty' in all.items[0], false, 'no branch chosen: the rows are as before')
  const single = {}
  for (const id of [1, 2, 3]) single[id] = (await get(`&branchIds=${id}`)).json
  assert.deepEqual([1, 2, 3].map((id) => ids(single[id])), [[4, 1], [2], [3]], 'the closed branch keeps its rows')
  const two = (await get('&branchIds=2,1')).json
  assert.deepEqual(ids(two), [4, 2, 1])
  assert.equal(two.total, single[1].total + single[2].total)
  assert.equal(two.summary.total, 3)
  assert.equal(two.summary.outQty, single[1].summary.outQty + single[2].summary.outQty)
  assert.deepEqual([...ids(single[1]), ...ids(single[2]), ...ids(single[3]), 5].sort(), ids(all).sort(), 'All = the branches + the rows without a branch')

  // before -> after stays the product's total, exactly as in the unfiltered list; the branch pair is the row's own branch.
  const pair = (row) => [row.before_qty, row.after_qty]
  for (const row of two.items) assert.deepEqual(pair(row), pair(all.items.find((other) => other.id === row.id)), `total pair of row ${row.id}`)
  // Row 5 names no branch, so no older row's branch can be walked back past it.
  assert.deepEqual(two.items.map((row) => [row.branch_before_qty, row.branch_after_qty]), [[null, null], [null, null], [null, null]])
  run('DELETE FROM inventory_movements WHERE id=5')
  const walked = (await get('&branchIds=1,2')).json.items.map((row) => [row.id, row.branch_before_qty, row.branch_after_qty])
  assert.deepEqual(walked, [[4, 10, 8], [2, 0, 5], [1, 0, 10]])

  assert.deepEqual(ids((await get('&branchId=2')).json), [2], 'the old branchId is unchanged')
  assert.deepEqual(ids((await get('&branchId=2&branchIds=')).json), [2])
  assert.deepEqual(ids((await get('&branchId=2&branchIds=1')).json), [4, 1], 'branchIds wins')
  assert.equal('branch_before_qty' in (await get('&branchId=2')).json.items[0], false)
  for (const bad of ['x', '0', '1,,2', Array.from({ length: 51 }, (_, i) => i + 1).join(',')]) assert.equal((await get(`&branchIds=${bad}`)).status, 400, bad)

  h.setActionTier((user, section, action) => (action === 'history' ? 'none' : 'full'))
  h.setUser({ id: 2, username: 'staff', name: 'Staff', permissions: JSON.stringify({ products: true }) })
  assert.equal((await get('&branchIds=1')).status, 403)

  if (switches.includes('ledger_keyset')) {
    h.setActionTier(() => 'full')
    h.setUser({ id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' })
    const page = async (cursor) => (await h.request('GET', `/stock-ledger?productId=100&pageSize=2&branchIds=1,2${cursor}`)).json
    const first = await page('')
    const next = await page(`&page=2&cursor=${first.next_cursor}`)
    assert.deepEqual([...ids(first), ...ids(next)], [4, 2, 1], 'cursor pages keep the branch choice')
    assert.deepEqual([next.items[0].branch_before_qty, next.items[0].branch_after_qty], [0, 10])
  }
  console.log(`PASS stock ledger branch choice (switches: ${switches.join(', ') || 'none'})`)
}

;(async () => {
  await main([])
  await main(['ledger_filter_sets', 'ledger_keyset'])
})().catch((error) => { console.error(error); process.exit(1) })
