'use strict'
// Every new customer return names the sale it belongs to; without one nothing is written, whoever asks and whatever the stock choice. A return recorded without a sale
// before that rule is read, lowered, cancelled and restored, and its saved request still gets its saved answer. Whole Worker, full schema (harness/exact-world.cjs).
// Run: node scripts/test-return-needs-sale-pure.cjs
const { randomUUID, createHash } = require('node:crypto')
const { createDamagedLineShop, SERUM, CREAM, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }
const OLD = 90

;(async () => {
  const shop = await createDamagedLineShop()
  const { world } = shop
  const refused = (answer, code, at) => { assert.deepEqual([answer.status, answer.json?.code], [400, code], `${at}: ${JSON.stringify(answer.json ?? answer.text).slice(0, 300)}`); assert.ok(answer.json.error, `${at}: says why`) }
  const plain = (extra = {}, item = {}) => ({
    client_request_id: shop.key('plain'), reason: 'Exact walk', return_type: 'restock', branch_id: SHOP,
    items: [{ product_id: SERUM, quantity: 5, applied_price_usd: 100, stock_action: 'restock', branch_id: SHOP, ...item }], ...extra,
  })

  await world.run(async () => {
    const sale = shop.ok(await shop.sell({ items: [{ product: SERUM, quantity: 2 }], payment: [{ method: 'Cash', amount_usd: 25 }] }), 'a sale').id
    const line = shop.saleItems(sale)[0].id
    const requests = {
      'five units at 100.00': plain(),
      'money only': plain({}, { stock_action: 'none' }),
      'as damaged': plain({}, { stock_action: 'damaged' }),
      'naming the line of a sale but not the sale': plain({}, { sale_item_id: line }),
      'with a replacement': plain({ replacement_items: [{ product_id: CREAM, quantity: 1, branch_id: SHOP }] }),
      'sale 0': plain({ sale_id: 0 }),
      'sale null': plain({ sale_id: null }),
    }
    for (const as of ['admin', 'clerk']) for (const [name, body] of Object.entries(requests)) {
      const before = shop.everything()
      refused(await shop.call('POST', '/api/returns', body, { as }), 'return_sale_required', `${as}, ${name}`)
      refused(await shop.call('POST', '/api/returns', body, { as }), 'return_sale_required', `${as}, ${name}, again`)
      shop.assertUntouched(before, `${as}, ${name}`)
    }
    shop.ok(await shop.returnItems(sale, [{ item: line, quantity: 1 }]), 'the same item with its sale')
    assert.equal(world.row('SELECT total_refund_usd AS refund FROM returns WHERE sale_id=?', sale).refund, 12.5, 'at the price of the sale')
    shop.checkFigures('returned with its sale')
  })
  pass('a new return without a sale is refused for every stock choice, for staff and the administrator, and writes nothing; with its sale it is recorded at the sale\'s price')

  /** What a return without a sale left behind: 2 Rose Serum back on the shelf, 9.00 each. */
  const seedOld = () => {
    world.stockWrite(() => world.exec(`
      INSERT INTO returns(id,return_number,sale_id,return_scope,status,reason,return_type,branch_id,branch_name,exchange_rate,total_refund_usd,total_refund_khr,created_at,updated_at)
        VALUES(${OLD},'RET-OLD',NULL,'customer','completed','Old way','restock',${SHOP},'Shop',4100,18,73800,'2026-09-01 03:00:00','2026-09-01 03:00:00');
      INSERT INTO return_items(return_id,sale_item_id,product_id,product_name,quantity,applied_price_usd,applied_price_khr,cost_price_usd,cost_price_khr,return_to_stock,stock_action,branch_id,batch_id)
        VALUES(${OLD},NULL,${SERUM},'Rose Serum',2,9,36900,5.1,20910,1,'restock',${SHOP},1011);
      UPDATE branch_batch_stock SET quantity=quantity+2 WHERE batch_id=1011 AND branch_id=${SHOP};
      UPDATE branch_stock SET quantity=quantity+2 WHERE product_id=${SERUM} AND branch_id=${SHOP};
      UPDATE products SET stock_quantity=stock_quantity+2 WHERE id=${SERUM};
      INSERT INTO inventory_movements(product_id,product_name,branch_id,movement_type,quantity,unit_cost_usd,total_cost_usd,reason,reference_id,batch_id)
        VALUES(${SERUM},'Rose Serum',${SHOP},'return',2,5.1,10.2,'Old way',${OLD},1011);`))
  }
  const old = () => world.row('SELECT status,total_refund_usd AS refund FROM returns WHERE id=?', OLD)
  const edit = (items) => shop.call('PATCH', `/api/returns/${OLD}`, { client_request_id: shop.key('edit'), expected_updated_at: world.row('SELECT updated_at FROM returns WHERE id=?', OLD).updated_at, reason: 'Old way', items })
  const serum = (quantity, price, extra = {}) => ({ product_id: SERUM, product_name: 'Rose Serum', quantity, applied_price_usd: price, applied_price_khr: price * 4100, stock_action: 'restock', branch_id: SHOP, batch_id: 1011, ...extra })

  await world.run(async () => {
    const start = shop.shelf()
    seedOld()
    const recorded = shop.shelf()
    shop.checkFigures('an old return')
    assert.equal(shop.ok(await shop.call('GET', `/api/returns/${OLD}`), 'read').id, OLD)
    for (const [name, items] of Object.entries({
      'a higher price': [serum(2, 100)], 'more units': [serum(3, 9)], 'more units on two lines': [serum(2, 9), serum(1, 9)], 'another item': [serum(1, 9), serum(1, 9, { product_id: CREAM, product_name: 'Night Cream', batch_id: 1051 })],
      'a higher price in riel': [serum(2, 9, { applied_price_khr: 400000 })], 'no product': [{ product_name: 'Cash', quantity: 1, applied_price_usd: 500, stock_action: 'none', branch_id: SHOP }],
    })) {
      const before = shop.everything()
      refused(await edit(items), 'return_without_sale_lower_only', name)
      shop.assertUntouched(before, name)
    }
    shop.ok(await edit([serum(1, 8)]), 'one unit, 8.00')
    assert.deepEqual([old().refund, shop.stock(SERUM, SHOP), shop.lot(1011, SHOP)], [8, 56, 31], 'lowered')
    shop.checkFigures('lowered')
    refused(await edit([serum(2, 8)]), 'return_without_sale_lower_only', 'raised again')

    shop.ok(await shop.returnStatus(OLD, 'completed', 'cancelled'), 'cancel')
    assert.deepEqual([old().status, shop.shelf()], ['cancelled', start], 'cancelled: the shelf is as it was before the return')
    const action = shop.lastHistory().id
    shop.ok(await shop.step(action, 'undo'), 'undo'); assert.deepEqual([old().status, shop.stock(SERUM, SHOP)], ['completed', 56])
    shop.ok(await shop.step(action, 'redo'), 'redo'); assert.deepEqual(shop.shelf(), start)
    shop.ok(await shop.returnStatus(OLD, 'cancelled', 'completed'), 'restore'); assert.equal(shop.stock(SERUM, SHOP), 56)
    shop.checkFigures('restored')
    assert.notDeepEqual(recorded, start)
  })
  pass('a return recorded without a sale is read, lowered, cancelled, undone, redone and restored; it takes no more units, no higher price and no other item')

  await world.run(async () => {
    seedOld()
    const body = { client_request_id: 'before-the-rule', reason: 'Old way', branch_id: SHOP, items: [{ product_id: SERUM, quantity: 2, applied_price_usd: 9, stock_action: 'restock', branch_id: SHOP }] }
    const saved = JSON.stringify({
      sale_id: null, return_number: null, receipt_number: null, customer_id: null, customer_name: null, branch_id: SHOP, reason: 'Old way', return_type: 'restock', notes: null, exchange_rate: null,
      items: [{ sale_item_id: null, product_id: SERUM, product_name: null, quantity: 2, applied_price_usd: 9, applied_price_khr: 0, cost_price_usd: 0, cost_price_khr: 0, stock_action: 'restock', branch_id: SHOP, batch_id: null }],
      replacement_items: [], replacement_payment_method: 'Cash',
    })
    world.raw.prepare('INSERT INTO return_create_receipts(id,actor_id,return_id,sale_id,request_id,request_digest,request_json,response_json,occurred_at) VALUES(?,?,?,NULL,?,?,?,?,?)').run(
      randomUUID(), world.users.admin, OLD, body.client_request_id, createHash('sha256').update(saved).digest('hex'), saved, JSON.stringify({ id: OLD, returnNumber: 'RET-OLD' }), '2026-09-01T03:00:00.000Z')
    const before = shop.everything()
    const answer = await shop.call('POST', '/api/returns', body)
    assert.deepEqual([answer.status, answer.json?.id], [200, OLD], JSON.stringify(answer.json))
    shop.assertUntouched(before, 'the answer of a saved request')
  })
  pass('a request that was saved before the rule and is sent again gets its saved answer')

  world.dispose()
  console.log(`\n${passed} passed`)
})().catch((error) => { console.error(error); process.exit(1) })
