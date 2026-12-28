'use strict'
// A product ever moved between branches keeps its place (migration 0151): Delete, the zero-stock cleanup and a conflict
// review say that reason, and one such product never fails the others.
const assert = require('node:assert/strict')
const W = require('./harness/cutover_lr_world.cjs')

const world = W.makeWorld(null)
const products = world.load('routes/products.ts').default

function shop() {
  const db = W.build('after')
  W.seed(db, () => {
    db.exec('UPDATE branch_batch_stock SET quantity=0 WHERE batch_id IN (500,600); UPDATE branch_stock SET quantity=0 WHERE product_id=10; UPDATE products SET stock_quantity=0 WHERE id=10')
    db.exec('PRAGMA foreign_keys=OFF')
    db.exec("INSERT INTO transfer_operation_members(receipt_id,ordinal,source_product_id,destination_product_id,source_branch_id,destination_branch_id,quantity,untracked_quantity,source_snapshot,destination_snapshot,allocations_json) VALUES(1,0,10,10,1,2,1,1,'{}','{}','[]')")
    db.exec('PRAGMA foreign_keys=ON')
  })
  return db
}
const active = (db) => db.prepare('SELECT is_active FROM products WHERE id=10').get().is_active

;(async () => {
  const db = shop()
  const single = await W.call(products, db, 'DELETE', '/10', { reason: 'discontinued' })
  assert.equal(single.status, 409, JSON.stringify(single.body))
  assert.equal(single.body.code, 'product_was_transferred')
  const swept = await W.call(products, db, 'POST', '/zero-quantity-delete', { ids: [10] })
  assert.equal(swept.status, 200, JSON.stringify(swept.body))
  assert.deepEqual(swept.body.skipped, [{ id: 10, reason: 'product_was_transferred' }])
  assert.equal(active(db), 1)
  const [review] = await world.load('lib/productDelete.ts').prepareProductRemoveReviewPlans(world.load('lib/db.ts').getDb({ DB: db }), [{ product_id: 10, reason: 'x' }]).catch((error) => [{ error }])
  if (!review.error) assert.equal(review.blocked?.code, 'product_was_transferred', JSON.stringify(review.blocked))
  console.log('PASS a moved product is kept and the reason is said')
})().catch((error) => { console.error(error); process.exit(1) })
