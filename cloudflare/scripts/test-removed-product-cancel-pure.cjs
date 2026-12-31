'use strict'
// The cancel of one sale (PATCH /api/sales/:id/status) puts units of a removed product back: the same write brings the product back as it was, and bringing the
// sale back removes it again unless something else has happened to it. The other roads: test-removed-product-comes-back-pure.cjs.
// Whole Worker, full schema (harness/exact-world.cjs). Run: node scripts/test-removed-product-cancel-pure.cjs
const { createDamagedLineShop, SERUM, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

const MASK = 103 // at the shop: 5 of 1 July, 5 of 15 August, 30 of 20 September
const NAME = 'Clay Mask'

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }

;(async () => {
  // The till: everything about sales and returns, nothing about products.
  const shop = await createDamagedLineShop({ accounts: { till: { permissions: { pos: true, sales: true, returns: true } } } })
  const { world } = shop
  shop.ok(await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 500, opening_float_khr: 0 }, { as: 'till' }), 'open a shift')
  shop.as = 'till'
  const active = (id = MASK) => world.row('SELECT is_active FROM products WHERE id=?', id).is_active
  const product = () => JSON.stringify([
    world.rows('SELECT * FROM products WHERE id=?', MASK), world.rows('SELECT * FROM product_batches WHERE variant_product_id=? ORDER BY id', MASK),
    world.rows('SELECT s.* FROM branch_batch_stock s JOIN product_batches b ON b.id=s.batch_id WHERE b.variant_product_id=? ORDER BY s.id', MASK),
  ])
  const withoutTimes = (rows) => rows.replace(/"updated_at":"[^"]*"/g, '')
  const history = (action) => world.rows("SELECT user_name,details FROM audit_logs WHERE entity='product' AND entity_id=? AND action=? ORDER BY id", String(MASK), action).map((row) => ({ who: row.user_name, ...JSON.parse(row.details) }))
  const sell = async (quantity) => shop.ok(await shop.sell({ items: [{ product: MASK, quantity }], payment: [{ method: 'ABA', amount_usd: 500 }] }), 'sell').id
  const remove = {
    'clean-up': async () => shop.ok(await shop.call('POST', '/api/products/zero-quantity-delete', { ids: [MASK] }, { as: 'admin' }), 'clean-up'),
    'one by one': async () => shop.ok(await shop.call('DELETE', `/api/products/${MASK}`, { client_request_id: shop.key('rm'), reason: 'not sold any more' }, { as: 'admin' }), 'remove'),
  }

  for (const way of Object.keys(remove)) await world.run(async () => {
    const sold = product()
    const sale = await sell(40)
    await remove[way]()
    assert.equal(active(), 0)
    const removed = product()
    assert.deepEqual(shop.ok(await shop.cancel(sale), `${way}: cancel`).products_back, [NAME])
    assert.equal(withoutTimes(product()), withoutTimes(sold), `${way}: the product and its dates are as before the sale, but for the time`)
    shop.checkFigures(way)
    const [line] = history('product_removal_undo')
    assert.deepEqual([line.who, line.reason, line.receipt, line.sources], ['till', 'Its goods came back', [shop.saleRow(sale).receipt_number], [`sale:${sale}`]])
    assert.deepEqual(shop.ok(await shop.bringBack(sale), `${way}: the sale comes back`).products_removed_again, [NAME])
    assert.equal(product(), removed, `${way}: every row of the product is as the removal left it, times too`)
    assert.deepEqual(shop.ok(await shop.cancel(sale), `${way}: cancel again`).products_back, [NAME])
    shop.checkFigures(way)
  })
  pass('the cancel brings a removed product back as it was, by a person without any product right; bringing the sale back removes it again, exactly')

  await world.run(async () => {
    const one = await sell(10), two = await sell(30)
    await remove['clean-up']()
    assert.deepEqual(shop.ok(await shop.cancel(one), 'cancel one').products_back, [NAME])
    assert.equal(shop.ok(await shop.cancel(two), 'cancel the other').products_back, undefined, 'the other finds it back already')
    assert.deepEqual(shop.ok(await shop.bringBack(one), 'one comes back').products_kept, [NAME], 'the units of the other sale are still there, and the answer says so')
    assert.equal(active(), 1)
    shop.checkFigures('two sales')
  })
  await world.run(async () => {
    const sale = await sell(20), other = await sell(20)
    await remove['clean-up']()
    const line = shop.saleItems(sale)[0].id
    const answers = await Promise.all([shop.returnItems(sale, [{ item: line, quantity: 2 }]), shop.cancel(other)])
    answers.forEach((answer) => shop.ok(answer, 'two at once'))
    assert.equal(answers.filter((answer) => answer.json.products_back).length, 1, 'one of the two brought it back')
    assert.deepEqual([shop.stock(MASK, SHOP), history('product_removal_undo').length], [22, 1])
    shop.checkFigures('two at once')
  })
  pass('it stays while units of another sale are left; two people at once bring it back once')

  await world.run(async () => {
    const sale = await sell(40)
    await remove['clean-up']()
    world.stockWrite(() => world.exec(`INSERT INTO products(id,name,sku,barcode,category,unit,stock_quantity,selling_price_usd,selling_price_khr,is_active) VALUES(203,'${NAME}','SKU-203','8850000103','Skin','pcs',0,3.68,15088,1)`))
    const before = shop.everything()
    const answer = await shop.cancel(sale)
    shop.refused(answer, 'removed_product_twin', 'twin')
    assert.deepEqual(answer.json.params, { names: NAME })
    shop.assertUntouched(before, 'twin')
  })
  // A pair marked "Keep both" is two products: the other one does not replace it, so the goods come back.
  await world.run(async () => {
    const sale = await sell(40)
    await remove['clean-up']()
    world.stockWrite(() => world.exec(`INSERT INTO products(id,name,sku,barcode,category,unit,stock_quantity,selling_price_usd,selling_price_khr,is_active) VALUES(203,'${NAME}','SKU-203','8850000103','Skin','pcs',0,3.68,15088,1)`))
    world.exec(`INSERT INTO product_duplicate_dismissals(cluster_type,cluster_value) VALUES('name',lower('${NAME}'))`)
    shop.ok(await shop.cancel(sale), 'kept apart')
  })
  await world.run(async () => {
    world.stockWrite(() => {
      world.exec(`INSERT INTO products(id,name,sku,barcode,category,unit,stock_quantity,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active) VALUES(201,'Rose Serum','SKU-201','8850000101','Skin','pcs',10,12.5,51250,5,20500,1)`)
      world.exec(`INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,received_quantity,received_cost_usd,received_branch_id,unit_cost_usd,is_active,batch_number) VALUES(2011,201,'lot-2011','LOT2011','2026-08-20',10,50,${SHOP},5,1,1)`)
      world.exec(`INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(2011,${SHOP},10)`)
      world.exec(`INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(201,${SHOP},10)`)
    })
    const sale = shop.ok(await shop.sell({ items: [{ product: 201, quantity: 4 }], payment: [{ method: 'ABA', amount_usd: 50 }] }), 'sell').id
    shop.ok(await shop.call('POST', '/api/products/possible-duplicates/merge', { keepId: SERUM, mergeId: 201, stock: 'write_off', stock_reason: 'Missing', reason: 'Not on the shelf' }, { as: 'admin' }), 'merge')
    const before = shop.everything()
    const answer = await shop.cancel(sale)
    shop.refused(answer, 'removed_product_merged', 'merged')
    assert.deepEqual(answer.json.params, { names: 'Rose Serum' })
    shop.assertUntouched(before, 'merged')
  })
  pass('a merged product, and one that another product has replaced, is refused by name, and nothing is written')

  world.dispose()
  console.log(`\n${passed} passed (branch ${SHOP})`)
})().catch((error) => { console.error(error); process.exit(1) })
