'use strict'
// Migration 0347: a product that was moved between branches is removed like any other, comes back with a return, and its
// transfer is refused whole while it is gone. Whole Worker, full schema.
const { createDamagedLineShop, SHOP, STORE, assert } = require('./harness/damaged-line-shop.cjs')

const MASK = 103
const NAME = 'Clay Mask'

;(async () => {
  const shop = await createDamagedLineShop({ accounts: { till: { permissions: { pos: true, sales: true, returns: true } } } })
  const { world } = shop
  await world.run(async () => {
    shop.ok(await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 500, opening_float_khr: 0 }, { as: 'till' }), 'open a shift')
    const move = async (from, to) => shop.ok(await shop.call('POST', '/api/branches/transfer', { transfer_provenance_version: 1, fromBranchId: from, toBranchId: to,
      productId: MASK, quantity: 3, reason: 'Restock', client_request_id: shop.key('move') }, { as: 'admin' }), 'transfer')
    const history = () => world.rows("SELECT id,status FROM action_history WHERE entity='stock_transfer' ORDER BY id")
    const state = () => JSON.stringify([world.rows('SELECT * FROM products WHERE id=?', MASK), world.rows('SELECT * FROM branch_stock WHERE product_id=? ORDER BY branch_id', MASK),
      world.rows('SELECT * FROM transfer_operation_members ORDER BY receipt_id,ordinal'), world.rows('SELECT replay_state,generation FROM transfer_operation_receipts ORDER BY id'), history()])
    await move(SHOP, STORE)
    await move(STORE, SHOP)
    shop.as = 'till'
    const sale = shop.ok(await shop.sell({ items: [{ product: MASK, quantity: 40 }], payment: [{ method: 'ABA', amount_usd: 500 }] }), 'sell all').id
    const members = world.rows('SELECT * FROM transfer_operation_members ORDER BY receipt_id')
    shop.ok(await shop.call('DELETE', `/api/products/${MASK}`, { client_request_id: shop.key('rm'), reason: 'gone' }, { as: 'admin' }), 'remove')
    assert.equal(world.row('SELECT is_active FROM products WHERE id=?', MASK).is_active, 0)
    assert.deepEqual(world.rows('SELECT * FROM transfer_operation_members ORDER BY receipt_id'), members)
    const listed = shop.ok(await shop.call('GET', '/api/transfers', undefined, { as: 'admin' }), 'list')
    assert.equal(JSON.stringify(listed).split(NAME).length > 2, true, 'the transfers are listed with the name')

    shop.as = 'admin'
    const before = state()
    const refused = await shop.step(history()[1].id, 'undo')
    shop.refused(refused, 'transfer_product_removed', 'undo of a removed product')
    assert.equal(state(), before, 'nothing half')

    const line = shop.saleItems(sale)[0].id
    const back = shop.ok(await shop.returnItems(sale, [{ item: line, quantity: 40 }]), 'return')
    assert.deepEqual(back.products_back, [NAME])
    assert.equal(world.row('SELECT is_active FROM products WHERE id=?', MASK).is_active, 1)
    shop.ok(await shop.step(history()[1].id, 'undo'), 'undo the transfer once it is back')
    assert.equal(world.row('SELECT quantity FROM branch_stock WHERE product_id=? AND branch_id=?', MASK, STORE).quantity, 3)
    shop.checkFigures('after')
  })
  console.log('PASS test-moved-product-removed-pure')
})().catch((error) => { console.error(error); process.exit(1) })
