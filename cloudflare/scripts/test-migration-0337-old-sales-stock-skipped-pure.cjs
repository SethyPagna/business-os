const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
// Migration 0337: marks the old-system sales 0235 left out as stock_skipped, only where the app never took or gave
// back units. Made-up sales on the real migration chain (no production data), the real status route and line
// planner, the census file ops/queries/old-sales-stock-mark-census.sql, and the header's recovery SQL.
//
// Run (from cloudflare/): node scripts/test-migration-0337-old-sales-stock-skipped-pure.cjs
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')

let fixtureSource = fs.readFileSync(path.join(__dirname, 'test-sale-bulk-status-pure.cjs'), 'utf8')
const end = fixtureSource.indexOf('async function run() {')
assert.ok(end > 0, 'sibling fixture boundary must exist')
fixtureSource = fixtureSource.slice(0, end)
const loaderAnchor = "const sales = load('routes/sales.ts').default"
assert.ok(fixtureSource.includes(loaderAnchor))
fixtureSource = fixtureSource.replace(loaderAnchor, "for (const name of ['returnsStock','saleTotals','saleLineAddition','moneyPrecision','saleAmendments']) actual.add(name);\n" + loaderAnchor)
const { fixture, sales, load } = new Function('require', '__dirname', fixtureSource + '\nreturn { fixture, sales, load }')(require, __dirname)
const { planLineQuantityDecrease } = load('lib/saleAmendments.ts')

const sql0337 = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0337_old_sales_stock_skipped.sql'), 'utf8')
const censusSql = () => fs.readFileSync(path.join(__dirname, '..', '..', 'ops', 'queries', 'old-sales-stock-mark-census.sql'), 'utf8')
const M = 'migration:0337_old_sales_stock_skipped'

// id -> what the sale is. CLEAN are the ones 0337 must mark.
const CLEAN = { 1: 'old receipt number', 2: 'legacy-sale: key', 3: 'Legacy import note', 4: 'sales-import: key', 14: 'real customer return', 15: 'received date already released' }
const LEFT = { 5: 'has a sale movement', 6: 'units already given back', 7: 'cancelled', 8: 'line still holds a received date', 9: 'held-stock line', 10: 'exchange sale', 11: 'priced by the till', 12: 'plain till sale' }
const MARKED = 13

function world(ids = [...Object.keys(CLEAN), ...Object.keys(LEFT), MARKED].map(Number)) {
  const f = fixture()
  const insert = f.sql.prepare(`INSERT INTO sales(id,receipt_number,legacy_receipt_number,client_request_id,notes,sale_status,branch_id,updated_at,source_return_id,stock_skipped,stock_skipped_by_name,money_precision_version,calculated_total_usd,total_usd,rounding_adjustment_usd)
    VALUES(@id,@receipt,@legacy,@key,@notes,@status,1,'2026-09-01 00:00:00',@source,@mark,@by,@precision,@calculated,10,0)`)
  seedStockFixture(f.sql, () => {
    f.sql.exec(`INSERT INTO users(id,username,password,name) VALUES(1,'test-admin','unused','Admin') ON CONFLICT DO NOTHING;
      INSERT INTO product_batches(id,variant_product_id,batch_key) VALUES(1,1,'lot'); INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(1,1,20)`)
    for (const id of ids) {
      const plain = [2, 3, 4, 12].includes(id)
      const till = id === 11
      insert.run({ id, receipt: `R${id}`, legacy: plain ? null : `OLD-${id}`, key: id === 2 ? 'legacy-sale:2' : id === 4 ? 'sales-import:J:4' : id === 12 ? 'pos-12' : null,
        notes: id === 3 ? 'Legacy import (test)' : null, status: id === 7 ? 'cancelled' : 'completed', source: id === 10 ? 90 : null,
        mark: id === MARKED ? 1 : 0, by: id === MARKED ? 'import' : null, precision: till ? 1 : 0, calculated: till ? 10 : null })
      f.sql.prepare("INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity,branch_id,applied_price_usd,total_usd) VALUES(?,?,1,'A',2,1,5,10)").run(id, id)
    }
    const movement = f.sql.prepare("INSERT INTO inventory_movements(product_id,branch_id,movement_type,quantity,reason,reference_id,created_at) VALUES(1,1,?,?,?,?,'2026-09-02 00:00:00')")
    const allocation = f.sql.prepare('INSERT INTO sale_item_batch_allocations(id,sale_item_id,batch_id,branch_id,quantity,released_quantity) VALUES(?,?,1,1,2,?)')
    if (ids.includes(5)) movement.run('sale', -2, 'Sale', 5)
    if (ids.includes(6)) movement.run('return', 2, 'Grouped sale status', 6)
    if (ids.includes(8)) allocation.run(8, 8, 0)
    if (ids.includes(9)) { f.sql.exec('INSERT INTO damaged_stock_lots(id,product_id,branch_id,quantity,quantity_remaining) VALUES(1,1,1,5,0)'); f.sql.exec('UPDATE sale_items SET damaged_lot_id=1 WHERE id=9') }
    if (ids.includes(14)) { f.sql.exec('INSERT INTO returns(id,sale_id) VALUES(14,14); INSERT INTO return_items(return_id,sale_item_id,product_id,quantity) VALUES(14,14,1,1)'); movement.run('return', 1, 'Return: damaged', 14) }
    if (ids.includes(15)) allocation.run(15, 15, 2)
  })
  return f
}
function apply(sql, text = sql0337) {
  sql.exec('BEGIN')
  try { sql.exec(text); sql.exec('COMMIT') } catch (error) { sql.exec('ROLLBACK'); throw error }
}
const flags = f => Object.fromEntries(f.sql.prepare('SELECT id,stock_skipped,stock_skipped_by_name FROM sales ORDER BY id').all().map(r => [r.id, `${r.stock_skipped}:${r.stock_skipped_by_name ?? ''}`]))
const branchQuantity = f => f.sql.prepare('SELECT quantity FROM branch_stock WHERE product_id=1 AND branch_id=1').get().quantity
const untouched = f => JSON.stringify({
  ...Object.fromEntries(['products', 'branch_stock', 'branch_batch_stock', 'inventory_movements', 'sale_items', 'sale_item_batch_allocations', 'damaged_stock_lots', 'returns', 'return_items']
    .map(t => [t, f.sql.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()])),
  sales: f.sql.prepare('SELECT * FROM sales ORDER BY id').all().map(({ stock_skipped, stock_skipped_at, stock_skipped_by_name, ...rest }) => rest),
})
const revision = (f, id) => f.sql.prepare('SELECT revision FROM sale_write_revisions WHERE sale_id=?').get(id)?.revision ?? 0
let seq = 0
const cancel = (f, id) => f.call(sales, `/${id}/status`, {
  sale_status: 'cancelled', cancel_reason: 'mistake', client_request_id: `migration-0337-${++seq}`,
  expected_updated_at: f.sql.prepare('SELECT updated_at FROM sales WHERE id=?').get(id).updated_at,
}, 'PATCH')
function lower(f, id) {
  return planLineQuantityDecrease({
    saleId: id, sale: f.sql.prepare('SELECT * FROM sales WHERE id=?').get(id), line: f.sql.prepare('SELECT * FROM sale_items WHERE sale_id=?').get(id),
    removedQuantity: 1, allocations: [], exchangeRate: 4100, reason: 'test', userId: 1, userName: 'Admin',
  }).statements.some(s => s.sql.includes('inventory_movements'))
}

const failures = []
async function check(name, fn) {
  try { await fn(); console.log(`PASS ${name}`) }
  catch (error) { failures.push(name); console.error(`FAIL ${name}: ${error.message}`) }
}

async function run() {
  await check('an unmarked old sale: cancel adds units before 0337, adds 0 after', async () => {
    const before = world([1]), start = branchQuantity(before)
    assert.equal((await cancel(before, 1)).status, 200)
    assert.equal(branchQuantity(before), start + 2, 'control: the fault without the mark')
    const after = world([1])
    apply(after.sql)
    assert.equal((await cancel(after, 1)).status, 200)
    assert.equal(branchQuantity(after), start)
  })

  await check('lower a line: the same, before and after', () => {
    const f = world([1])
    assert.equal(lower(f, 1), true, 'control: the fault without the mark')
    apply(f.sql)
    assert.equal(lower(f, 1), false)
  })

  await check('each old-system sign is marked, and a sale with a real customer return is still marked', () => {
    const f = world()
    apply(f.sql)
    const got = flags(f)
    for (const [id, what] of Object.entries(CLEAN)) assert.equal(got[id], `1:${M}`, what)
    assert.ok(f.sql.prepare('SELECT COUNT(*) n FROM sales WHERE stock_skipped_by_name=? AND stock_skipped_at IS NOT NULL').get(M).n === Object.keys(CLEAN).length)
  })

  await check('left alone: every doubtful sale, the till sale and the sale already marked', () => {
    const f = world()
    apply(f.sql)
    const got = flags(f)
    for (const [id, what] of Object.entries(LEFT)) assert.equal(got[id], '0:', what)
    assert.equal(got[MARKED], '1:import')
  })

  await check('stock, movements, lines and every other sales column are identical', () => {
    const f = world()
    const before = untouched(f), rev = revision(f, 1), left = revision(f, 5)
    apply(f.sql)
    assert.equal(untouched(f), before)
    assert.equal(revision(f, 1), rev + 1, 'the mark bumps the sale revision, so an old Undo is refused')
    assert.equal(revision(f, 5), left)
  })

  await check('second run changes nothing, revision included; empty database unchanged; LF only', () => {
    const f = world()
    apply(f.sql)
    const snap = () => JSON.stringify([f.sql.prepare('SELECT * FROM sales ORDER BY id').all(), f.sql.prepare('SELECT * FROM sale_write_revisions ORDER BY sale_id').all()])
    const once = snap()
    apply(f.sql)
    assert.equal(snap(), once)
    const empty = fixture(), changes = () => empty.sql.prepare('SELECT total_changes() n').get().n, base = changes()
    apply(empty.sql)
    assert.equal(changes(), base)
    assert.ok(!sql0337.includes('\r'), 'migration SQL must be LF')
  })

  await check('the census reads to_mark before and marked_by_0337 after as the same number', () => {
    const f = world()
    const census = () => ({ ...f.sql.prepare(censusSql()).get() })
    const before = census()
    // 5 has a movement so it is not an F07 row; 6, 7, 8, 9, 10, 11 are F07 rows in doubt.
    assert.equal(before.to_mark, Object.keys(CLEAN).length)
    assert.equal(before.f07_unmarked, Object.keys(CLEAN).length + 6)
    assert.equal(before.marked_by_0337, 0)
    assert.equal(before.unmarked_with_sale_movement, 1)
    assert.equal(before.unmarked_part_or_all_taken_by_app, 1)
    assert.equal(before.f07_cancelled, 1)
    assert.equal(before.f07_gave_back, 1)
    assert.equal(before.f07_holds_dates, 1)
    assert.equal(before.f07_made_by_till, 3)
    apply(f.sql)
    const after = census()
    assert.equal(after.marked_by_0337, before.to_mark)
    assert.equal(after.to_mark, 0)
    assert.equal(after.f07_unmarked, before.f07_unmarked - before.to_mark)
  })

  await check('recovery clears an unchanged sale and leaves one cancelled later', async () => {
    const f = world([1, 2])
    apply(f.sql)
    assert.equal((await cancel(f, 2)).status, 200)
    const recovery = sql0337.split('\n').filter(line => line.startsWith('--   ')).map(line => line.slice(5)).join('\n')
    assert.match(recovery, /^UPDATE sales SET stock_skipped = 0/)
    apply(f.sql, recovery)
    assert.deepEqual(flags(f), { 1: '0:', 2: `1:${M}` })
  })

  if (failures.length) { console.error(`\n${failures.length} check(s) failed.`); process.exitCode = 1 }
  else console.log('\nAll migration 0337 tests passed')
}
run().catch(error => { console.error(error); process.exitCode = 1 })
