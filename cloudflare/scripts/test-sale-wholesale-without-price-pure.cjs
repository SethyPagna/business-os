'use strict'
// A wholesale price of 0 is no price. A new line that asks for it, on a sale, added to one or put in place of another, is sent back for a review of the prices and
// nothing is kept; at a wholesale price above 0 it is taken.
//   node scripts/test-sale-wholesale-without-price-pure.cjs
const assert = require('node:assert/strict')
const { createExactShop } = require('./harness/exact-shop.cjs')

const cash = (usd) => [{ method: 'Cash', amount_usd: usd, amount_khr: 0 }]
async function main() {
  const shop = await createExactShop(), { world } = shop, price = (usd) => world.stockWrite(() => world.raw.prepare('UPDATE products SET wholesale_price_usd=? WHERE id=106').run(usd))
  const roads = {
    'a new sale': () => shop.sell({ items: [{ product: 106, quantity: 2, wholesale: true }, { product: 101, quantity: 1 }], payment: cash(20) }),
    'an added line': async (sale) => shop.addItems(sale, [{ product: 106, quantity: 2, wholesale: true }]),
    'a replaced line': async (sale) => shop.replaceLine(sale, shop.saleItems(sale)[0].id, { product: 106, quantity: 2, wholesale: true }),
  }
  const lines = () => world.row('SELECT COUNT(*) AS n, ROUND(SUM(total_usd),4) AS usd FROM sale_items')
  for (const [name, road] of Object.entries(roads)) for (const [wholesale, taken] of [[0.95, true], [0, false], [null, false]]) await world.run(async () => {
    const first = await shop.sell({ items: [{ product: 103, quantity: 1 }], payment: cash(20) })
    assert.ok(first.status < 300, first.text)
    const sale = world.row('SELECT MAX(id) AS id FROM sales').id
    price(wholesale); world.fresh()
    const before = lines(), answer = await road(sale)
    if (taken) return assert.ok(answer.status < 300, `${name} at ${wholesale}: ${answer.status} ${answer.text.slice(0, 200)}`)
    assert.ok(answer.status >= 400 && ['sale_pricing_quote_conflict', 'sale_item_pricing_invalid'].includes(answer.json?.code), `${name} at ${wholesale}: ${answer.status} ${answer.text.slice(0, 200)}`)
    assert.deepEqual(lines(), before, `${name} at ${wholesale}: nothing is kept`)
  })
  world.dispose()
  console.log('PASS no new line is sold at a wholesale price of 0, on three roads')
}
main().catch((error) => { console.error(error.message || error); process.exit(1) })
