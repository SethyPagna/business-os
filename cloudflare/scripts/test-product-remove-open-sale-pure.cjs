'use strict'
// C-6: a product at stock 0 stays while a sale holding it is not finished (not paid, or not delivered): cancelling that sale
// puts units back, and units are never put on a removed product. Delete, the zero-stock cleanup and the background job all
// keep it. The cleanup also checks the days it listed with.
const assert = require('node:assert/strict')
const W = require('./harness/cutover_lr_world.cjs')

const world = W.makeWorld(null)
const products = world.load('routes/products.ts').default

function shop(status) {
  const db = W.build('after')
  W.seed(db, () => {
    db.exec('UPDATE branch_batch_stock SET quantity=0 WHERE batch_id IN (500,600); UPDATE branch_stock SET quantity=0 WHERE product_id=10; UPDATE products SET stock_quantity=0 WHERE id=10')
    db.prepare("INSERT INTO sales(id,receipt_number,sale_status,branch_id,total_usd,created_at) VALUES(900,'R-900',?,1,9.5,'2026-08-01 03:00:00')").run([status])
    db.exec("INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity,branch_id) VALUES(901,900,10,'Powder',1,1)")
  })
  return db
}
const active = (db) => db.prepare('SELECT is_active FROM products WHERE id=10').get().is_active
const cleanup = (db, extra = {}) => W.call(products, db, 'POST', '/zero-quantity-delete', { ids: [10], ...extra })

;(async () => {
  for (const status of ['awaiting_payment', 'awaiting_delivery']) {
    const db = shop(status)
    const single = await W.call(products, db, 'DELETE', '/10', { reason: 'discontinued' })
    assert.equal(single.status, 409, JSON.stringify(single.body))
    assert.equal(single.body.code, 'product_in_open_sale')
    const swept = await cleanup(db)
    assert.equal(swept.status, 200, JSON.stringify(swept.body))
    assert.deepEqual(swept.body.skipped, [{ id: 10, reason: 'product_in_open_sale' }])
    assert.equal(active(db), 1)
    console.log(`PASS ${status}: Delete and the cleanup keep the product`)
  }
  for (const status of ['completed', 'cancelled', 'returned']) {
    const db = shop(status)
    const res = await W.call(products, db, 'DELETE', '/10', { reason: 'discontinued' })
    assert.equal(res.status, 200, `${status}: ${JSON.stringify(res.body)}`)
    console.log(`PASS ${status}: a finished sale holds nothing`)
  }
  {
    const db = shop('completed')
    W.seed(db, () => db.exec("INSERT INTO inventory_movements(product_id,branch_id,movement_type,quantity,created_at) VALUES(10,1,'sale',1,datetime('now'))"))
    const early = await cleanup(db, { thresholdDays: 30 })
    assert.deepEqual(early.body.skipped, [{ id: 10, reason: 'too_recent' }], JSON.stringify(early.body))
    assert.equal(active(db), 1)
    assert.equal((await cleanup(db, { thresholdDays: 0 })).body.deletedCount, 1)
    console.log('PASS the cleanup skips a product that moved within the days it listed with')
  }
})().catch((error) => { console.error(error); process.exit(1) })
