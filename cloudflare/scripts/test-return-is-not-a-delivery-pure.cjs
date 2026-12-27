'use strict'
// Units a customer gives back go to a received date without counting as delivered again: what the supplier delivered stays the same through a return, its edit, its
// cancel, Undo, Redo, restore and an exchange, on the lot and on the supplier's page. Whole Worker, full schema (harness/exact-world.cjs).
// Run: node scripts/test-return-is-not-a-delivery-pure.cjs
const { createDamagedLineShop, SERUM, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }
const MASK = 103

;(async () => {
  const shop = await createDamagedLineShop()
  const { world } = shop
  world.exec("INSERT INTO suppliers(id,name) VALUES(801,'Supplier One'); UPDATE product_batches SET supplier_id=801,supplier_name='Supplier One'")
  world.fresh()
  const delivered = async () => ({
    lots: world.rows('SELECT id,received_quantity,received_cost_usd,unit_cost_usd,supplier_id,received_at FROM product_batches ORDER BY id').map((row) => ({ ...row })),
    page: (({ totals, batches }) => ({ totals, batches: batches.map(({ id, received_quantity, received_cost_usd }) => ({ id, received_quantity, received_cost_usd })) }))(shop.ok(await shop.call('GET', '/api/suppliers/801/purchases'), 'purchases')),
  })
  const start = await delivered()
  assert.equal(start.page.totals.units_received, world.row('SELECT SUM(received_quantity) AS n FROM product_batches').n)
  const unchanged = async (at) => { assert.deepEqual(await delivered(), start, `${at}: nothing was delivered`); shop.checkFigures(at) }
  const pay = (usd) => [{ method: 'ABA', amount_usd: usd }]

  // 12 Clay Masks come from three received dates.
  for (const [product, quantity, usd] of [[SERUM, 2, 25], [MASK, 12, 44.16]]) await world.run(async () => {
    const sale = shop.ok(await shop.sell({ items: [{ product, quantity }], payment: pay(usd) }), 'sell').id
    const line = shop.saleItems(sale)[0].id
    const sold = shop.shelf()
    const id = shop.ok(await shop.returnItems(sale, [{ item: line, quantity }]), 'return').id
    await unchanged('returned')
    const returned = shop.shelf()
    shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel'); await unchanged('cancelled'); assert.deepEqual(shop.shelf(), sold)
    const action = shop.lastHistory().id
    shop.ok(await shop.step(action, 'undo'), 'undo'); await unchanged('undone'); assert.deepEqual(shop.shelf(), returned)
    shop.ok(await shop.step(action, 'redo'), 'redo'); await unchanged('redone')
    shop.ok(await shop.returnStatus(id, 'cancelled', 'completed'), 'restore'); await unchanged('restored'); assert.deepEqual(shop.shelf(), returned)
  })
  pass('return, cancel, Undo, Redo and restore, from one date and from three, leave the delivered figures alone')

  await world.run(async () => {
    const sale = shop.ok(await shop.sell({ items: [{ product: SERUM, quantity: 3 }], payment: pay(37.5) }), 'sell').id
    const id = shop.ok(await shop.returnItems(sale, [{ item: shop.saleItems(sale)[0].id, quantity: 1 }]), 'return').id
    world.exec(`UPDATE sales SET money_precision_version=0,calculated_total_usd=NULL,rounding_adjustment_usd=0 WHERE id=${sale}; UPDATE returns SET money_precision_version=0,calculated_refund_usd=NULL,rounding_adjustment_usd=0 WHERE id=${id}`)
    for (const quantity of [2, 1, 3]) {
      shop.ok(await shop.call('PATCH', `/api/returns/${id}`, { client_request_id: shop.key('edit'), expected_updated_at: world.row('SELECT updated_at FROM returns WHERE id=?', id).updated_at, reason: 'Exact walk',
        items: [{ sale_item_id: shop.saleItems(sale)[0].id, product_id: SERUM, product_name: 'Rose Serum', quantity, stock_action: 'restock', branch_id: SHOP }] }), `edit to ${quantity}`)
      await unchanged(`edited to ${quantity}`)
      assert.equal(shop.stock(SERUM, SHOP), 52 + quantity)
    }
  })
  pass('an edited return moves the shelf, not the delivered figures')

  await world.run(async () => {
    const sale = shop.ok(await shop.sell({ items: [{ product: SERUM, quantity: 2 }], payment: pay(25) }), 'sell').id
    shop.ok(await shop.returnItems(sale, [{ item: shop.saleItems(sale)[0].id, quantity: 1 }], { replacements: [{ product: MASK, quantity: 1 }] }), 'exchange')
    await unchanged('exchanged')
    assert.deepEqual([shop.stock(SERUM, SHOP), shop.stock(MASK, SHOP)], [54, 39])
  })
  pass('an exchange gives a unit back without a delivery')

  // The last unit of a date was sold and the date put away: a return makes it selectable again.
  await world.run(async () => {
    const sale = shop.ok(await shop.sell({ items: [{ product: SERUM, quantity: 30, batch: 1011 }], payment: pay(375) }), 'sell the whole date').id
    world.stockWrite(() => world.exec('UPDATE product_batches SET is_active=0 WHERE id=1011'))
    shop.ok(await shop.returnItems(sale, [{ item: shop.saleItems(sale)[0].id, quantity: 1 }]), 'return')
    assert.deepEqual([world.row('SELECT is_active FROM product_batches WHERE id=1011').is_active, shop.lot(1011, SHOP)], [1, 1])
    await unchanged('returned to a date put away')
  })
  pass('a return to a received date that was put away brings the date back, with its own delivered figure')

  world.dispose()
  console.log(`\n${passed} passed`)
})().catch((error) => { console.error(error); process.exit(1) })
