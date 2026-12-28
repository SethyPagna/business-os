'use strict'
// C-8: a sold-out product that came in through a stock-in can be removed. Its stock-in can no longer be undone (the units are
// gone), so it holds nothing back. A line of no units can still be undone, and the refusal then names the stock-in.
const assert = require('node:assert/strict')
const W = require('./harness/cutover_lr_world.cjs')

const world = W.makeWorld(null)
const products = world.load('routes/products.ts').default, inventory = world.load('routes/inventory.ts').default
const soldOut = (db) => W.seed(db, () => db.exec('UPDATE branch_batch_stock SET quantity=0 WHERE batch_id IN (SELECT id FROM product_batches WHERE variant_product_id=10); UPDATE branch_stock SET quantity=0 WHERE product_id=10; UPDATE products SET stock_quantity=0 WHERE id=10'))
const zero = () => { const db = W.build('after'); soldOut(db); return db }

;(async () => {
  for (const [units, status, code] of [[5, 200], [0, 409, 'product_in_stock_in']]) {
    const db = zero()
    const received = await W.call(inventory, db, 'POST', '/sessions', { client_request_id: `remove-after-${units}-units`, mode: 'stock_in',
      items: [{ line_id: 'a', kind: 'receive', product_id: 10, branch_id: 1, quantity: 5, unit_cost_usd: 4, received_date: '2026-09-01', supplier_name: 'Acme' }] })
    assert.equal(received.status, 200, JSON.stringify(received.body))
    soldOut(db)
    // A new product added with no stock leaves a line of 0 units (command create_receive).
    if (units === 0) W.seed(db, () => db.exec('UPDATE stock_session_members SET quantity=0 WHERE product_id=10'))
    const res = await W.call(products, db, 'DELETE', '/10', { reason: 'discontinued' })
    assert.equal(res.status, status, JSON.stringify(res.body))
    if (code) assert.equal(res.body.code, code)
    assert.equal(db.prepare('SELECT is_active FROM products WHERE id=10').get().is_active, status === 200 ? 0 : 1)
    console.log(`PASS a stock-in of ${units}: removal ${status === 200 ? 'goes through' : 'refused, naming the stock-in'}`)
  }
})().catch((error) => { console.error(error); process.exit(1) })
