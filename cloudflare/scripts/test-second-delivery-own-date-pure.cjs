'use strict'
// Two deliveries of one product on one day join only when supplier, payment, due date and time agree (owner, 27 Dec 2026), on
// every Add road: a received date never takes another supplier's goods.
const { createDamagedLineShop, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

const MASK = 103

;(async () => {
  const shop = await createDamagedLineShop()
  const { world } = shop
  await world.run(async () => {
    const lots = () => world.rows('SELECT id,supplier_name,payment_status FROM product_batches WHERE variant_product_id=? AND id>(SELECT ?) ORDER BY id', MASK, start)
    const start = world.row('SELECT MAX(id) AS id FROM product_batches').id
    shop.ok(await shop.call('POST', '/api/batches', { client_request_id: shop.key('a'), product_id: MASK, branch_id: SHOP, quantity: 4, unit_cost_usd: 1.4,
      supplier_name: 'Supplier A', payment_status: 'paid' }, { as: 'admin' }), 'A by Receive')
    const add = async (extra, at) => shop.ok(await shop.call('POST', '/api/inventory/adjust', { client_request_id: shop.key('b'), productId: MASK, branchId: SHOP,
      type: 'add', quantity: 4, unitCostUsd: 1.4, reason: 'Delivery', supplierName: 'Supplier B', paymentStatus: 'credit', creditDueDate: '2027-01-15', ...extra }, { as: 'admin' }), at)
    await add({}, 'B by Add')
    assert.deepEqual(lots().map((row) => [row.supplier_name, row.payment_status]), [['Supplier A', 'paid'], ['Supplier B', 'credit']], 'plain Add keeps B apart')
    await add({ conditionTag: 'damaged' }, 'B by Add with a condition')
    assert.equal(lots().length, 3, `a tagged Add is another delivery: ${JSON.stringify(lots())}`)
  })
  console.log('PASS test-second-delivery-own-date-pure')
})().catch((error) => { console.error(error); process.exit(1) })
