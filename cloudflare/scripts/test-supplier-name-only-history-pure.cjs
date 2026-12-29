'use strict'
// Goods received under a supplier's typed name only are that supplier's history too: the supplier cannot be deleted.
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const h = createProductsRouteHarness({})
const raw = h.raw
const guard = h.load('lib/contactDeleteGuard.ts')
const run = (sql) => seedStockFixture(raw, () => raw.prepare(sql).run({}))
const db = { prepare: (sql) => raw.prepare(sql) }
const refused = (ids) => {
  const statement = guard.buildContactHistoryGuard('suppliers', ids)
  try { raw.prepare(statement.sql).all(statement.params); return false } catch (error) {
    if (guard.isContactHasHistoryError(error)) return true
    throw error
  }
}

run(`INSERT INTO suppliers(id,name) VALUES(1,'Dara Co'),(2,'Sok Trading'),(3,'Twin'),(4,'twin '),(5,'Invoice Only'),(6,'Unused')`)
run(`INSERT INTO products(id,name,name_key,unit,stock_quantity,is_active) VALUES(1,'Tea','tea','pcs',0,1)`)
run(`INSERT INTO product_batches(id,variant_product_id,batch_key,supplier_name,payment_status,is_active) VALUES(11,1,'k11',' dara co ','unpaid',1),(12,1,'k12','Twin','paid',1)`)
run(`INSERT INTO supplier_invoices(source_branch,legacy_id,supplier_name,invoice_date,status,source_file,source_row) VALUES('old',1,'Invoice Only','2025-01-01','paid','f',1)`)

;(async () => {
  assert.equal(refused([1]), true, 'name-only received goods')
  assert.equal(refused([5]), true, 'name-only old invoice')
  assert.equal(refused([2]), false)
  assert.equal(refused([6]), false)
  assert.equal(refused([3]), false, 'another supplier keeps the name')
  assert.equal(refused([3, 4]), true, 'both suppliers of the name')
  assert.deepEqual([...await guard.loadContactsWithHistory(db, 'suppliers', [1, 2, 3, 4, 5, 6])].sort(), [1, 3, 4, 5])
  assert.deepEqual([...await guard.loadContactsWithHistory(db, 'suppliers', [1, 2, 3, 6])].sort(), [1])
  assert.deepEqual([...await guard.loadContactsWithHistory(db, 'suppliers', [3, 4, 6])].sort(), [3, 4])
  console.log('PASS a supplier named on received goods is not deleted')
})().catch((error) => { console.error(error); process.exit(1) })
