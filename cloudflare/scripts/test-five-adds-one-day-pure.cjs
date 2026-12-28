'use strict'
// Five Adds of one product on one day (same supplier, cost and terms) are one received date, one row in the till, on every
// Add road: what live does. Storing the purchases apart waits until the till can show them as one row.
const { createDamagedLineShop, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

const MASK = 103

;(async () => {
  const shop = await createDamagedLineShop()
  const { world } = shop
  await world.run(async () => {
    const start = world.row('SELECT MAX(id) AS id FROM product_batches').id
    const lots = () => world.rows(`SELECT b.id, s.quantity FROM product_batches b JOIN branch_batch_stock s ON s.batch_id=b.id AND s.branch_id=?
      WHERE b.variant_product_id=? AND b.id>? ORDER BY b.id`, SHOP, MASK, start)
    const terms = { supplierName: 'Supplier B', paymentStatus: 'paid' }
    for (let n = 0; n < 5; n += 1) {
      shop.ok(await shop.call('POST', '/api/inventory/adjust', { client_request_id: shop.key('add'), productId: MASK, branchId: SHOP,
        type: 'add', quantity: 4, unitCostUsd: 1.4, reason: 'Delivery', ...terms }, { as: 'admin' }), `Add ${n + 1}`)
    }
    assert.deepEqual(lots().map((row) => row.quantity), [20], JSON.stringify(lots()))
    shop.ok(await shop.call('POST', '/api/batches', { client_request_id: shop.key('receive'), product_id: MASK, branch_id: SHOP, quantity: 4, unit_cost_usd: 1.4,
      supplier_name: 'Supplier B', payment_status: 'paid' }, { as: 'admin' }), 'Receive')
    assert.deepEqual(lots().map((row) => row.quantity), [24], JSON.stringify(lots()))
  })
  console.log('PASS test-five-adds-one-day-pure')
})().catch((error) => { console.error(error); process.exit(1) })
