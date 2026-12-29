'use strict'
// Owner, 28 Dec 2026: riel handed back for goods at an exchange is counted at the rate of the sale, so the customer gets back exactly what was paid.
// Change on money the customer hands over too much stays at the shop's change rate, as at the till. Real routes on the whole Worker.
const assert = require('node:assert/strict')
const { createExactShop, SHOP } = require('./harness/exact-shop.cjs')

const SALE_RATE = 4080
const CHANGE_RATE = 4000
const SERUM = 101
const BALM = 102
const NIGHT = 105
const FLOAT_KHR = 400000
const pass = (name) => console.log(`PASS ${name}`)

;(async () => {
  const shop = await createExactShop({ rate: SALE_RATE, changeRate: CHANGE_RATE })
  const { world } = shop
  shop.as = 'clerk'
  const ok = (answer, at) => { assert.ok(answer.status >= 200 && answer.status < 300, `${at}: ${answer.status} ${JSON.stringify(answer.json ?? answer.text).slice(0, 400)}`); return answer.json }
  const sell = async () => ok(await shop.sell({ items: [{ product: SERUM, quantity: 2 }], payment: [{ method: 'ABA', amount_usd: 25 }] }), 'sell').id
  const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1100))
  // A sale is stamped to the second and the shift's window to the millisecond: rows of the second of the opening or of the read fall outside.
  const drawer = async () => { await nextSecond(); world.fresh(); return ok(await shop.call('GET', '/api/shifts/1/history', undefined, { as: 'admin' }), 'drawer').shift.reconciliation.expected }
  const quoteFor = async (sale, out) => {
    const item = shop.saleItems(sale)[0].id
    return ok(await shop.quote(sale, [{ item, quantity: 2 }], { replacement_items: [{ ...out, branch_id: SHOP, quantity: 1 }] }), 'quote')
  }
  const create = async (sale, out, quote, payment, key = shop.key('xc')) => {
    const { customer_return_create_version: _c, customer_return_edit_version: _e, exchange, ...expected } = quote
    const sold = shop.saleItems(sale)[0]
    return shop.call('POST', '/api/returns', {
      client_request_id: key, money_precision_version: 1, sale_id: sale, reason: 'Exact walk', return_type: 'restock', expected_quote: expected,
      items: [{ sale_item_id: sold.id, product_id: sold.product_id, quantity: 2, stock_action: 'restock', branch_id: SHOP }],
      replacement_items: [{ ...out, branch_id: SHOP, quantity: 1 }], expected_exchange: exchange, exchange_payment: payment,
    })
  }
  const replacementOf = (answer) => world.row('SELECT s.* FROM returns r JOIN sales s ON s.id=r.replacement_sale_id WHERE r.id=?', answer.id)
  const khr = { details: [], change_currency: 'KHR' }
  // Goods worth $25.00 back, $5.00 of goods out: $20.00 to give.
  const cheaper = { product_id: BALM, applied_price_usd: 5 }

  await world.run(async () => {
    ok(await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 100, opening_float_khr: FLOAT_KHR }), 'open a shift')
    await nextSecond()
    const sale = await sell()
    const before = await drawer()
    const quote = await quoteFor(sale, cheaper)
    assert.equal(quote.exchange.net_usd, -20)
    assert.equal(quote.exchange.change_exchange_rate, SALE_RATE, 'the figure on the screen is at the rate of the sale')

    // A page that reviewed the change rate (the old figure, 80,000) is told to look again; nothing is saved.
    const stale = structuredClone(quote)
    stale.exchange.change_exchange_rate = CHANGE_RATE
    const sales = world.row('SELECT COUNT(*) AS n FROM sales').n
    const refused = await create(sale, cheaper, stale, khr)
    assert.deepEqual([refused.status, refused.json.code], [409, 'customer_return_quote_stale'], JSON.stringify(refused.json))
    assert.equal(world.row('SELECT COUNT(*) AS n FROM sales').n, sales)

    // A request that hands money over although money is owed to the customer would mix the two rates: refused.
    const extra = await create(sale, cheaper, quote, { details: [{ method: 'Cash', amount_usd: 5 }], change_currency: 'KHR' })
    assert.deepEqual([extra.status, extra.json.code], [400, 'return_exchange_payment_invalid'], JSON.stringify(extra.json))
    assert.equal(world.row('SELECT COUNT(*) AS n FROM sales').n, sales)

    const made = ok(await create(sale, cheaper, quote, khr), 'exchange')
    const s2 = replacementOf(made)
    assert.deepEqual([s2.change_usd, s2.change_khr, s2.change_exchange_rate, s2.change_is_actual], [0, 81600, SALE_RATE, 1], '$20.00 at 4,080')
    const after = await drawer()
    assert.deepEqual([after.usd - before.usd, after.khr - before.khr], [0, -81600], 'the drawer expects the same figure')

    world.fresh()
    const list = ok(await shop.call('GET', '/api/sales', undefined, { as: 'admin' }), 'the sales list the receipt is drawn from')
    assert.equal(JSON.stringify(list).includes('"change_khr":81600'), true, 'the receipt reads the same figure')

    const stored = world.row('SELECT status,return_type,updated_at FROM returns WHERE id=?', made.id)
    const undo = await shop.call('POST', '/api/returns/bulk', { client_request_id: shop.key('cancel'), field: 'status', source: 'completed', target: 'cancelled',
      items: [{ id: made.id, expected_status: stored.status || 'completed', expected_method: stored.return_type || 'restock', expected_updated_at: stored.updated_at ?? null, replacement: { return_ids: [] } }] })
    assert.deepEqual([undo.status, undo.json.code], [409, 'return_cancel_exchange_change'], 'money left the drawer: the exchange is not undone by a button')
  })
  pass('riel given back for goods: 81,600 (rate of the sale), in the quote, the record, the receipt and the drawer')

  await world.run(async () => {
    ok(await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 100, opening_float_khr: FLOAT_KHR }), 'open a shift')
    const sale = await sell()
    const dearer = { product_id: NIGHT, applied_price_usd: 30 }
    const quote = await quoteFor(sale, dearer)
    assert.equal(quote.exchange.net_usd, 5)
    assert.equal(quote.exchange.change_exchange_rate, CHANGE_RATE, 'change on money handed over is at the change rate of the shop')
    const made = ok(await create(sale, dearer, quote, { details: [{ method: 'Cash', amount_usd: 10 }], change_currency: 'KHR' }), 'exchange')
    const s2 = replacementOf(made)
    assert.deepEqual([s2.change_khr, s2.change_exchange_rate], [20000, CHANGE_RATE], '$5.00 too much at 4,000')
  })
  pass('money handed over too much comes back at the change rate of the shop, as at the till')
  // The payment of the new sale corrected: Not Paid, then paid again with the same refund credit.
  const correct = async (made) => {
    const id = replacementOf(made).id
    const rows = JSON.parse(shop.saleRow(id).payment_details)
    ok(await shop.status(id, 'awaiting_payment'), 'back to Not Paid')
    ok(await shop.settle(id, rows, { replace_existing_payment: true }), 'paid again')
    return shop.saleRow(id)
  }

  await world.run(async () => {
    ok(await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 100, opening_float_khr: FLOAT_KHR }), 'open a shift')
    await nextSecond()
    const sale = await sell()
    const made = ok(await create(sale, cheaper, await quoteFor(sale, cheaper), khr), 'exchange')
    const before = await drawer()
    const paid = await correct(made)
    assert.deepEqual([paid.change_usd, paid.change_khr], [20, 81600], '$20.00 back stays at 4,080')
    // A corrected payment does not say which notes left, so the drawer counts no change for it and marks it for review.
    const after = await drawer()
    assert.deepEqual([before.usd, before.khr, after.usd, after.khr], [100, FLOAT_KHR - 81600, 100, FLOAT_KHR])
  })
  pass('a corrected payment of the new sale keeps the riel of the rate of the sale: 81,600, not 80,000')

  await world.run(async () => {
    ok(await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 100, opening_float_khr: FLOAT_KHR }), 'open a shift')
    const sale = await sell()
    const dearer = { product_id: NIGHT, applied_price_usd: 30 }
    const made = ok(await create(sale, dearer, await quoteFor(sale, dearer), { details: [{ method: 'Cash', amount_usd: 10 }], change_currency: 'KHR' }), 'exchange')
    assert.equal((await correct(made)).change_khr, 20000, '$5.00 too much stays at 4,000')
  })
  pass('change on money handed over stays at the change rate of the shop after a correction')
})().catch((error) => { console.error(error); process.exit(1) })
