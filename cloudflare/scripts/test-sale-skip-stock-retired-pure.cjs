const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
// "Don't touch stock" is retired (6.0.3818): the mark sales.stock_skipped is set only by the sales import and by
// migrations. A tick on an unmarked sale is refused, single and bulk, before any write; a marked sale behaves as
// before. Reuses the real routes, D1 adapter and SQLite fixture of test-sale-bulk-status-pure.cjs.
//
// Run (from cloudflare/): node scripts/test-sale-skip-stock-retired-pure.cjs
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')

let fixtureSource = fs.readFileSync(path.join(__dirname, 'test-sale-bulk-status-pure.cjs'), 'utf8')
const end = fixtureSource.indexOf('async function run() {')
assert.ok(end > 0, 'sibling fixture boundary must exist')
fixtureSource = fixtureSource.slice(0, end)
const loaderAnchor = "const sales = load('routes/sales.ts').default"
assert.ok(fixtureSource.includes(loaderAnchor))
fixtureSource = fixtureSource.replace(loaderAnchor, "actual.add('returnsStock'); actual.add('saleTotals');\n" + loaderAnchor)
const { fixture, seed, sales, request, snapshot, replay, setUser } = new Function('require', '__dirname',
  fixtureSource + '\nreturn { fixture, seed, sales, request, snapshot, replay, setUser(value) { user=value } }')(require, __dirname)
sales.onError((error, c) => c.json({ error: error.message }, 500))

const REFUSAL = { error: 'Stock cannot be left out of a status change. Nothing was changed.', code: 'sale_skip_stock_retired' }

// Sale ids 1..count are awaiting_payment (up to 7), line quantity 2 of product 1 at branch 1, drawn from lot 1.
function world(count = 1) {
  const f = fixture()
  seed(f, count)
  seedStockFixture(f.sql, () => f.sql.exec(`
    INSERT INTO product_batches(id,variant_product_id,batch_key) VALUES(1,1,'lot');
    INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(1,1,20);
    UPDATE sale_items SET batch_id=1;
    INSERT INTO sale_item_batch_allocations(id,sale_item_id,batch_id,branch_id,quantity,released_quantity) SELECT id,id,1,1,2,0 FROM sale_items;
  `))
  return f
}
const figures = f => ({
  branch: f.sql.prepare('SELECT quantity FROM branch_stock WHERE product_id=1 AND branch_id=1').get().quantity,
  lot: f.sql.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=1 AND branch_id=1').get().quantity,
  total: f.sql.prepare('SELECT stock_quantity q FROM products WHERE id=1').get().q,
  movements: f.sql.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n,
})
const sale = (f, id) => f.sql.prepare('SELECT sale_status,stock_skipped,stock_skipped_at,stock_skipped_by_name FROM sales WHERE id=?').get(id)
let seq = 0
const body = (f, id, target, extra = {}) => ({
  sale_status: target, ...(target === 'cancelled' ? { cancel_reason: 'mistake' } : {}),
  expected_updated_at: f.sql.prepare('SELECT updated_at FROM sales WHERE id=?').get(id).updated_at,
  client_request_id: `skip-retired-${++seq}`, ...extra,
})
const patch = (f, id, payload) => f.call(sales, `/${id}/status`, payload, 'PATCH')
const single = (f, id, target, extra) => patch(f, id, body(f, id, target, extra))
const bulk = (f, payload) => f.call(sales, '/bulk-status', payload)
function assertRefused(result) {
  assert.equal(result.status, 400, JSON.stringify(result))
  assert.equal(result.body.code, REFUSAL.code)
  assert.equal(result.body.error, REFUSAL.error)
}

const failures = []
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`) }
  catch (error) { failures.push(name); console.error(`FAIL ${name}: ${error.message}`) }
}

async function run() {
  await check('tick on a Not Paid sale that took units is refused', async () => {
    const f = world()
    const before = snapshot(f)
    assertRefused(await single(f, 1, 'completed', { skip_stock: true }))
    assert.equal(snapshot(f), before)
  })

  await check('then a plain complete and a cancel give every unit back', async () => {
    const f = world()
    const start = figures(f)
    await single(f, 1, 'completed', { skip_stock: true })
    assert.equal((await single(f, 1, 'completed')).status, 200)
    assert.equal((await single(f, 1, 'cancelled')).status, 200)
    const after = figures(f)
    assert.deepEqual([after.branch, after.lot, after.total], [start.branch + 2, start.lot + 2, start.total + 2])
  })

  await check('bulk: one unmarked sale refuses the whole group', async () => {
    const f = world(7)
    f.sql.exec('UPDATE sales SET stock_skipped=1 WHERE id<7')
    const before = snapshot(f)
    const result = await bulk(f, { ...request(f, 'completed', 'skip-retired-bulk-0001'), skip_stock: true })
    assertRefused(result)
    assert.deepEqual(result.body.sale_ids, [7])
    assert.equal(snapshot(f), before)
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM sale_bulk_operations').get().n, 0)
  })

  await check('cancel with the flag is refused, single and bulk', async () => {
    const f = world(3)
    const before = snapshot(f)
    assertRefused(await single(f, 1, 'cancelled', { skip_stock: true }))
    assertRefused(await bulk(f, { ...request(f, 'cancelled', 'skip-retired-bulk-0002'), skip_stock: true }))
    assert.equal(snapshot(f), before)
  })

  await check('restore with the flag is refused, and a plain restore takes the units', async () => {
    const f = world()
    seedStockFixture(f.sql, () => f.sql.exec("UPDATE sales SET sale_status='cancelled',status_before_cancel='completed' WHERE id=1; UPDATE sale_item_batch_allocations SET released_quantity=2"))
    const start = figures(f), before = snapshot(f)
    assertRefused(await single(f, 1, 'completed', { skip_stock: true }))
    assertRefused(await bulk(f, { ...request(f, 'completed', 'skip-retired-bulk-0003'), skip_stock: true }))
    assert.equal(snapshot(f), before)
    assert.equal((await single(f, 1, 'completed')).status, 200)
    const after = figures(f)
    assert.deepEqual([after.branch, after.lot, after.total], [start.branch - 2, start.lot - 2, start.total - 2])
  })

  await check('a held-stock line and an exchange sale are refused too', async () => {
    const held = world()
    seedStockFixture(held.sql, () => held.sql.exec('INSERT INTO damaged_stock_lots(id,product_id,branch_id,quantity,quantity_remaining) VALUES(1,1,1,5,0); UPDATE sale_items SET damaged_lot_id=1'))
    const exchange = world()
    exchange.sql.exec('INSERT INTO returns(id,sale_id) VALUES(9,1); UPDATE sales SET source_return_id=9 WHERE id=1')
    for (const f of [held, exchange]) {
      const before = snapshot(f)
      assertRefused(await single(f, 1, 'cancelled', { skip_stock: true }))
      assert.equal(snapshot(f), before)
    }
  })

  await check('the same refused request sent twice writes nothing and answers the same', async () => {
    const f = world(2)
    const before = snapshot(f)
    const one = body(f, 1, 'completed', { skip_stock: true })
    const first = await patch(f, 1, one), second = await patch(f, 1, one)
    assertRefused(first)
    assert.deepEqual(second, first)
    const group = { ...request(f, 'completed', 'skip-retired-bulk-0004'), skip_stock: true }
    const third = await bulk(f, group), fourth = await bulk(f, group)
    assertRefused(third)
    assert.deepEqual(fourth, third)
    assert.equal(snapshot(f), before)
  })

  await check('a request committed before the release returns its first answer', async () => {
    // Commit on marked sales, then take the mark away: the stored receipt must answer before the new rule.
    const f = world(2)
    f.sql.exec('UPDATE sales SET stock_skipped=1')
    const one = body(f, 1, 'completed', { skip_stock: true })
    const first = await patch(f, 1, one)
    assert.equal(first.status, 200, JSON.stringify(first))
    f.sql.exec('UPDATE sales SET stock_skipped=0 WHERE id=1')
    assert.deepEqual(await patch(f, 1, one), first)
    const group = { ...request(f, 'cancelled', 'skip-retired-bulk-0005'), skip_stock: true }
    group.items = group.items.filter(item => item.id === 2)
    const groupFirst = await bulk(f, group)
    assert.equal(groupFirst.status, 200, JSON.stringify(groupFirst))
    f.sql.exec('UPDATE sales SET stock_skipped=0 WHERE id=2')
    assert.deepEqual(await bulk(f, group), groupFirst)
  })

  await check('an already marked sale with the flag still changes status and moves 0', async () => {
    const f = world(2)
    f.sql.exec("UPDATE sales SET stock_skipped=1,stock_skipped_by_name='import'")
    const start = figures(f)
    assert.equal((await single(f, 1, 'cancelled', { skip_stock: true })).status, 200)
    const group = { ...request(f, 'cancelled', 'skip-retired-bulk-0006'), skip_stock: true }
    group.items = group.items.filter(item => item.id === 2)
    assert.equal((await bulk(f, group)).status, 200)
    for (const id of [1, 2]) {
      assert.equal(sale(f, id).sale_status, 'cancelled')
      assert.equal(sale(f, id).stock_skipped_by_name, 'import')
    }
    assert.deepEqual(figures(f), start)
  })

  await check('undo and redo of a group never write the mark', async () => {
    // A marked sale without a stamp: any write of the mark would fill the stamp.
    const f = world(2)
    f.sql.exec('UPDATE sales SET stock_skipped=1')
    const applied = await bulk(f, request(f, 'cancelled', 'skip-retired-bulk-0007'))
    assert.equal(applied.status, 200, JSON.stringify(applied))
    for (const [direction, generation] of [['undo', 0], ['redo', 1]]) {
      assert.equal((await replay(f, applied.body.actionHistoryId, direction, generation)).status, 200)
    }
    for (const id of [1, 2]) assert.deepEqual([sale(f, id).stock_skipped_at, sale(f, id).stock_skipped_by_name], [null, null])
  })

  await check('a non-admin still gets 403', async () => {
    const f = world()
    const before = snapshot(f)
    setUser({ id: 2, name: 'Clerk', role_code: 'user', permissions: JSON.stringify({ sales: true }) })
    try {
      const one = await single(f, 1, 'completed', { skip_stock: true })
      assert.equal(one.status, 403, JSON.stringify(one))
      assert.equal(one.body.code, 'sale_status_no_stock_admin_only', JSON.stringify(one.body))
      assert.equal((await bulk(f, { ...request(f, 'completed', 'skip-retired-bulk-0008'), skip_stock: true })).status, 403)
    } finally { setUser({ id: 1, name: 'Admin', username: 'admin', role_code: 'admin', permissions: { all: true } }) }
    assert.equal(snapshot(f), before)
  })

  if (failures.length) { console.error(`\n${failures.length} check(s) failed.`); process.exitCode = 1 }
  else console.log('\nAll skip-stock-retired tests passed')
}
run().catch(error => { console.error(error); process.exitCode = 1 })
