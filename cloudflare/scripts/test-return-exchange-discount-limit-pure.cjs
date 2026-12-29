'use strict'
// An exchange sells a product too, so it follows the shop's discount limit (owner, 28 Dec 2026): a cashier may take off what a cashier may give alone, never go below the cost, and
// otherwise sells at the shop's price, the promotion price or the price of the old sale. Both refusals use the same words, and neither the quote nor a save that something else would
// refuse tells that a price is below the cost. Real routes on the whole Worker.
const assert = require('node:assert/strict')
const { createExactShop, SHOP } = require('./harness/exact-shop.cjs')
const KHMER = require('../../frontend/src/lang/km.json')

const SERUM = 101 // 12.50
const BALM = 102 // costs 2.05, sold at 2.20 here: 20% off is already below the cost
const [ABOVE_COST, BELOW_COST, OVER_LIMIT, HALF] = [2.1, 2, 1.7, 1.1]
const pass = (name) => console.log(`PASS ${name}`)
const REFUSED = [403, 'return_replacement_price_forbidden']

async function open(limit) {
  const shop = await createExactShop({ settings: { pos_discount_admin_percent: limit }, accounts: { helper: { permissions: { returns: true } } } })
  shop.world.raw.prepare('UPDATE products SET selling_price_usd=2.2,selling_price_khr=9020 WHERE id=?').run(BALM)
  shop.as = 'clerk'
  const { world } = shop
  /** Runs with an open shift; everything is taken back afterwards. */
  const during = (steps) => world.run(async () => {
    const shift = await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 100, opening_float_khr: 0 })
    assert.equal(shift.status, 201, JSON.stringify(shift.json))
    await new Promise((resolve) => setTimeout(resolve, 1100)) // sales are stamped to the second, the shift to the millisecond
    await steps()
  })
  const saved = () => [world.row('SELECT COUNT(*) AS n FROM sales').n, world.row('SELECT COUNT(*) AS n FROM returns').n]
  const sell = async (price, { quantity = 1, as = 'clerk', product = SERUM } = {}) => {
    const answer = await shop.sell({ as, items: [{ product, quantity,...(price ? { price } : {}) }], payment: [{ method: 'ABA', amount_usd: (price ?? 12.5) * quantity }] })
    assert.equal(answer.status, 200, JSON.stringify(answer.json))
    return answer.json.id
  }
  /** The two requests of the Returns page. `change` spoils the second one. */
  const exchange = async (sale, product, price, { quantity = 1, back = 1, as = 'clerk', change = (body) => body } = {}) => {
    const sold = shop.saleItems(sale)[0], replacement = { product_id: product, quantity, branch_id: SHOP, ...(price ? { applied_price_usd: price } : {}) }
    const quote = await shop.call('POST', '/api/returns/quote', { sale_id: sale, items: [{ sale_item_id: sold.id, quantity: back }], replacement_items: [replacement] }, { as })
    if (quote.status !== 200) return { at: 'quote', status: quote.status, body: quote.json, quote }
    const { customer_return_create_version: _c, customer_return_edit_version: _e, exchange: expected, ...refund } = quote.json
    const answer = await shop.call('POST', '/api/returns', change({
      client_request_id: shop.key('xc'), money_precision_version: 1, sale_id: sale, reason: 'Too small', return_type: 'restock', expected_quote: refund, expected_exchange: expected,
      items: [{ sale_item_id: sold.id, product_id: sold.product_id, quantity: back, stock_action: 'restock', branch_id: SHOP }], replacement_items: [replacement],
      exchange_payment: { details: expected.net_usd > 0 ? [{ method: 'ABA', amount_usd: expected.net_usd }] : [], change_currency: 'USD' },
    }), { as })
    return { at: 'save', status: answer.status, body: answer.json, quote }
  }
  const isRefused = (name, answer, at, refusal = REFUSED) => assert.deepEqual([answer.status, answer.body.code, answer.at], [...refusal, at], `${name}: ${JSON.stringify(answer.body)}`)
  const isSaved = (name, answer) => { assert.deepEqual([answer.at, answer.status], ['save', 200], `${name}: ${JSON.stringify(answer.body)}`); return answer.body }
  return { shop, world, during, saved, sell, exchange, isRefused, isSaved }
}

;(async () => {
  {
    const { during, saved, sell, exchange, isRefused, isSaved } = await open('20')
    await during(async () => {
      const sale = await sell(), before = saved()
      isRefused('22% off another product', await exchange(sale, BALM, OVER_LIMIT), 'quote')
      isRefused('for nothing', await exchange(sale, BALM, 0.01), 'quote')
      const below = await exchange(sale, BALM, BELOW_COST), over = await exchange(sale, BALM, OVER_LIMIT)
      // A reviewed exchange is refused under the one code for which a page of an earlier release gives up its saved request; that page shows `error` as it stands.
      isRefused('9% off, below the cost', below, 'save', [409, 'customer_return_quote_stale'])
      assert.deepEqual([below.body.params, below.body.product_id], [{ refusal: over.body.code }, over.body.product_id], 'the same words for both')
      assert.ok(below.body.error.startsWith(`${over.body.error} `), below.body.error)
      assert.equal(below.body.error.slice(over.body.error.length + 1), KHMER.return_replacement_price_forbidden, 'and in Khmer, as on the page')
      assert.deepEqual(saved(), before, 'nothing was saved')
      assert.doesNotMatch(JSON.stringify([below.quote.json, below.body]), /cost|below|2\.05\b/i, 'the clerk is not told why')
      pass('above the limit and below the cost: refused with the same words, nothing saved')

      const spoiled = {
        'a stale quote': (body) => ({ ...body, expected_exchange: { ...body.expected_exchange, total_usd: 1 } }),
        'an unknown payment method': (body) => ({ ...body, exchange_payment: { details: [{ method: 'Gold', amount_usd: 1 }], change_currency: 'USD' } }),
      }
      for (const [name, change] of Object.entries(spoiled)) {
        const [above, under] = [await exchange(sale, BALM, ABOVE_COST, { change }), await exchange(sale, BALM, BELOW_COST, { change })]
        assert.deepEqual([under.at, under.status, under.body], [above.at, above.status, above.body], name)
        assert.ok(under.status >= 400 && !under.body.params, name)
      }
      const shape = (answer) => JSON.stringify(answer.quote.json).replace(/-?\d+(\.\d+)?/g, '0')
      assert.equal(shape(below), shape(await exchange(sale, BALM, ABOVE_COST, { change: spoiled['a stale quote'] })), 'the quote looks the same above and below the cost')
      assert.deepEqual(saved(), before)
      pass('trying prices tells nothing about the cost')

      isSaved('5% off, above the cost', await exchange(sale, BALM, ABOVE_COST))
      isSaved("the shop's price", await exchange(await sell(), BALM))
      isSaved('exactly 20% off', await exchange(await sell(), SERUM, 10))
      pass('what a cashier may give alone goes through')
    })
  }
  {
    const { shop, world, during, sell, exchange, isRefused, isSaved } = await open('20')
    await during(async () => {
      const half = await sell(6.25, { quantity: 2, as: 'admin' })
      isRefused('two pieces for one at the old price', await exchange(half, SERUM, 6.25, { quantity: 2 }), 'quote')
      isRefused('another product at the old discount', await exchange(half, BALM, HALF), 'quote')
      const swapped = isSaved('one for one at the price it was sold at', await exchange(half, SERUM, 6.25))
      const replacement = world.row('SELECT replacement_sale_id AS id FROM returns WHERE id=?', swapped.id).id
      isRefused('a second discount on the old price', await exchange(replacement, SERUM, 6), 'quote')
      const again = isSaved('the replacement for another one at that price', await exchange(replacement, SERUM, 6.25))

      const row = world.row('SELECT status,return_type,updated_at FROM returns WHERE id=?', again.id)
      const cancel = (as) => shop.call('POST', '/api/returns/bulk', { client_request_id: shop.key('cancel'), field: 'status', source: 'completed', target: 'cancelled',
        items: [{ id: again.id, expected_status: row.status || 'completed', expected_method: row.return_type || 'restock', expected_updated_at: row.updated_at ?? null, replacement: { return_ids: [] } }] }, { as })
      const refused = await cancel('clerk')
      assert.deepEqual([refused.status, refused.json.code], REFUSED, `cancelling the return alone would leave two pieces at one approved price: ${JSON.stringify(refused.json)}`)
      const byAdmin = await cancel('admin')
      assert.notEqual(byAdmin.json.code, REFUSED[1], JSON.stringify(byAdmin.json))
      pass('the price of the old sale counts for the same product, piece by piece, and is not discounted again')
    })
  }
  {
    // The request for sales in the old money format has no quote, and only such returns can be edited.
    const { shop, world, during, saved, sell, isRefused, isSaved } = await open('20')
    await during(async () => {
      const [plain, half] = [await sell(), await sell(6.25, { quantity: 2, as: 'admin' })]
      world.raw.exec('UPDATE sales SET money_precision_version=0,calculated_total_usd=NULL,rounding_adjustment_usd=0')
      const back = (sale, quantity) => { const sold = shop.saleItems(sale)[0]; return [{ sale_item_id: sold.id, product_id: sold.product_id, quantity, applied_price_usd: sold.applied_price_usd, applied_price_khr: sold.applied_price_khr, stock_action: 'restock', branch_id: SHOP }] }
      const old = async (sale, product, price, { quantity = 1, returned = 1, method = 'ABA', as = 'clerk' } = {}) => {
        const answer = await shop.call('POST', '/api/returns', { client_request_id: shop.key('old'), reason: 'Too small', return_type: 'restock', sale_id: sale, refund_method: method, items: back(sale, returned),
          replacement_items: [{ product_id: product, quantity, branch_id: SHOP, applied_price_usd: price, applied_price_khr: Math.round(price * shop.rate) }] }, { as })
        return { at: 'save', status: answer.status, body: answer.json }
      }
      const before = saved()
      const [over, below] = [await old(plain, BALM, OVER_LIMIT), await old(plain, BALM, BELOW_COST)]
      isRefused('old request, 22% off', over, 'save')
      isRefused('old request, below the cost', below, 'save')
      assert.deepEqual(below.body, over.body)
      isRefused('old request, two pieces for one', await old(half, SERUM, 6.25, { quantity: 2 }), 'save')
      const [noStockAbove, noStockBelow] = [await old(plain, BALM, ABOVE_COST, { quantity: 900 }), await old(plain, BALM, BELOW_COST, { quantity: 900 })]
      assert.deepEqual([noStockBelow.status, noStockBelow.body], [noStockAbove.status, noStockAbove.body], 'what else is wrong is named first')
      assert.notEqual(noStockBelow.status, 200)
      assert.deepEqual(saved(), before, 'nothing was saved')
      isSaved('old request, above the cost', await old(plain, BALM, ABOVE_COST))
      const both = isSaved('old request, two for two at the old price', await old(half, SERUM, 6.25, { quantity: 2, returned: 2 }))

      const edit = (as) => shop.call('PATCH', `/api/returns/${both.id}`, { client_request_id: shop.key('edit'), expected_updated_at: world.row('SELECT updated_at FROM returns WHERE id=?', both.id).updated_at, reason: 'Only one', items: back(half, 1) }, { as })
      const kept = await edit('clerk')
      assert.deepEqual([kept.status, kept.json.code], [403, 'return_edit_replacement_floor'], `one piece taken back, two sold at its price: ${JSON.stringify(kept.json)}`)
      const byAdmin = await edit('admin')
      assert.equal(byAdmin.status, 200, JSON.stringify(byAdmin.json))
      pass('the older request and the edit of a return follow the same rule')
    })
  }
  {
    const { world, during, sell, exchange, isRefused, isSaved } = await open('20')
    await during(async () => {
      world.raw.prepare("INSERT INTO promotion_rules(id,title,show_title,rule_type,min_quantity,percent_off,scope_type,product_ids,is_active) VALUES(1,'40% off',1,'percent_off',0,40,'products','[101]',1)").run()
      world.fresh()
      const sale = await sell(7.5, { quantity: 3 })
      isSaved('at the promotion price', await exchange(sale, SERUM, 7.5))
      isRefused('more than 20% under the promotion price', await exchange(await sell(), SERUM, 5.9, { quantity: 1, back: 1 }), 'quote')
      world.raw.prepare('UPDATE promotion_rules SET is_active=0 WHERE id=1').run()
      world.fresh()
      isSaved('the promotion has ended, the price of the sale stands', await exchange(sale, SERUM, 7.5))
      isRefused('but not for a piece more', await exchange(sale, SERUM, 7.5, { quantity: 2 }), 'quote')
      isRefused('nor for goods that were bought without it', await exchange(await sell(), SERUM, 7.5), 'quote')
      pass('a promotion counts while it runs, and afterwards for what was sold in it')
    })
  }
  {
    const { during, sell, exchange, isRefused, isSaved } = await open('20')
    await during(async () => {
      isSaved('an administrator, 50% off and below the cost', await exchange(await sell(), BALM, HALF, { as: 'admin' }))
      isRefused('somebody who may only do returns: as before', await exchange(await sell(), BALM, ABOVE_COST, { as: 'helper' }), 'quote')
    })
    for (const off of ['', '0']) {
      const free = await open(off)
      await free.during(async () => free.isSaved('a shop without a limit: as before', await free.exchange(await free.sell(), BALM, HALF)))
    }
    pass('administrators, returns-only accounts and shops without a limit are as before')
  }
  {
    const { shop, world, during, saved, sell, exchange, isRefused, isSaved } = await open('20')
    const plant = (event) => world.raw.exec(`CREATE TRIGGER planted BEFORE ${event} BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: planted'); END`)
    /** The write itself fails. Both prices get that answer, and nothing is written. */
    const same = async (name, event, [above, below]) => {
      plant(event)
      const before = saved(), answers = [await above(), await below()].map(({ status, body, json }) => ({ status, body: body ?? json }))
      world.raw.exec('DROP TRIGGER planted')
      assert.ok(answers[0].status >= 400 && !/price|floor/.test(answers[0].body.code), `${name}: ${JSON.stringify(answers[0])}`)
      assert.deepEqual(answers[1], answers[0], name)
      assert.deepEqual(saved(), before, name)
    }
    await during(async () => {
      const sale = await sell()
      await same('an exchange', 'DELETE ON return_create_guards', [ABOVE_COST, BELOW_COST].map((price) => () => exchange(sale, BALM, price)))

      const cancel = async (id) => {
        const row = world.row('SELECT status,return_type,updated_at FROM returns WHERE id=?', id)
        return shop.call('POST', '/api/returns/bulk', { client_request_id: shop.key('cancel'), field: 'status', source: 'completed', target: 'cancelled',
          items: [{ id, expected_status: row.status || 'completed', expected_method: row.return_type || 'restock', expected_updated_at: row.updated_at ?? null, replacement: { return_ids: [] } }] }, { as: 'clerk' })
      }
      const swapped = []
      for (const price of [ABOVE_COST, BELOW_COST]) swapped.push(isSaved('one for one at the price it was sold at', await exchange(await sell(price, { product: BALM, as: 'admin' }), BALM, price)).id)
      await same('a return cancelled, its replacement staying', 'DELETE ON return_bulk_guards', swapped.map((id) => () => cancel(id)))
      const kept = await cancel(swapped[1])
      assert.deepEqual([kept.status, kept.json.code], REFUSED, JSON.stringify(kept.json))

      const old = []
      for (const price of [ABOVE_COST, BELOW_COST]) old.push([await sell(price, { product: BALM, quantity: 2, as: 'admin' }), price])
      const plain = await sell()
      world.raw.exec('UPDATE sales SET money_precision_version=0,calculated_total_usd=NULL,rounding_adjustment_usd=0')
      const back = (id, quantity) => { const sold = shop.saleItems(id)[0]; return [{ sale_item_id: sold.id, product_id: sold.product_id, quantity, applied_price_usd: sold.applied_price_usd, applied_price_khr: sold.applied_price_khr, stock_action: 'restock', branch_id: SHOP }] }
      const older = (id, price, quantity) => shop.call('POST', '/api/returns', { client_request_id: shop.key('old'), reason: 'Too small', return_type: 'restock', sale_id: id, refund_method: 'ABA', items: back(id, quantity),
        replacement_items: [{ product_id: BALM, quantity, branch_id: SHOP, applied_price_usd: price, applied_price_khr: Math.round(price * shop.rate) }] }, { as: 'clerk' })
      await same('an older request', 'DELETE ON return_create_guards', [ABOVE_COST, BELOW_COST].map((price) => () => older(plain, price, 1)))

      const recorded = []
      for (const [id, price] of old) { const answer = await older(id, price, 2); assert.equal(answer.status, 200, JSON.stringify(answer.json)); recorded.push([answer.json.id, id]) }
      const edit = ([id, sold]) => shop.call('PATCH', `/api/returns/${id}`, { client_request_id: shop.key('edit'), expected_updated_at: world.row('SELECT updated_at FROM returns WHERE id=?', id).updated_at, reason: 'Only one', items: back(sold, 1) }, { as: 'clerk' })
      await same('the edit of a return', 'INSERT ON return_mutation_receipts', recorded.map((entry) => () => edit(entry)))
      const left = await edit(recorded[1])
      assert.deepEqual([left.status, left.json.code], [403, 'return_edit_replacement_floor'], JSON.stringify(left.json))
    })
    pass('the answer about a price comes after every other one, on every road')

    await during(async () => {
      const price = (selling, usd, khr) => {
        // The columns of a cost are only written with this permit (lib/stockTransaction.ts).
        world.raw.exec("INSERT INTO system_flags(key,value) SELECT 'stock_transaction_permit',value FROM system_flags WHERE key='stock_schema_epoch'")
        world.raw.prepare('UPDATE products SET selling_price_usd=?,selling_price_khr=?,cost_price_usd=?,cost_price_khr=? WHERE id=?').run(selling, selling * shop.rate, usd, khr, BALM)
        world.raw.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'")
        world.fresh()
      }
      const stale = [409, 'customer_return_quote_stale']
      price(0, 2.05, null)
      isRefused('a price for a product that has none, below its cost', await exchange(await sell(), BALM, BELOW_COST), 'save', stale)
      isSaved('at its cost', await exchange(await sell(), BALM, 2.05))
      isSaved('no price at all', await exchange(await sell(), BALM))
      price(2.2, 0, 2.05 * shop.rate)
      isRefused('below a cost that is known in riel only', await exchange(await sell(), BALM, BELOW_COST), 'save', stale)
      isSaved('above that cost', await exchange(await sell(), BALM, ABOVE_COST))
    })
    pass('0 is neither a price nor a cost')
  }
})().catch((error) => { console.error(error); process.exit(1) })
