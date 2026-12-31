'use strict'
// "Discount on items" in every report is what the lines' own discounts took off all their units, as on the receipt. The stored discount is for one unit and rounded,
// so the amount comes from the price before it. Rows of older imports keep what they say: some hold the discount of the whole line, some have no price before it.
//   node scripts/test-report-line-discount-pure.cjs
const assert = require('node:assert/strict')
const { createExactShop } = require('./harness/exact-shop.cjs')

const DAY = '2027-01-02'
// units, price paid for one, price before the hand discount, promotion and hand discount as stored, total of the line, what the report must say
const LINES = {
  'three, each 0.25 off': [3, 12.25, 12.5, 0, 0.25, 36.75, 0.75],
  'a promotion of 2 dollars off three': [3, 11.8333, 11.8333, 0.6667, 0, 35.5, 2],
  'a promotion of 1 dollar off seven': [7, 5.0571, 5.0571, 0.1429, 0, 35.4, 1],
  'an old line, stored for one unit': [3, 10, 10, 0, 1, 27, 3],
  'an old line, stored for the whole line': [3, 10, 10, 0, 3, 27, 3],
  'an import without the price before it': [3, 10, null, 0, 3, 27, 3],
  'an import that holds only the lower price': [3, 9, null, 0, 1, 27, 3],
  'an amount off a large line, both parts rounded up': [200, 0.34, 0.34, 0.0101, 0, 67.99, 2.01],
  'a file with the shelf price as base price': [3, 9, 10, 1, 0, 27, 3],
  'a file with the paid price as base price, small discount': [40, 0.9, 0.9, 0, 0.1, 36, 4],
  'the same without any base price': [100, 9.5, null, 0, 0.5, 950, 50],
  'the same, the paid price rounded up': [3, 1.6667, 1.6667, 0, 0.01, 5, 0.03],
  'an old line without a total': [3, 9, 10, 0, 1, null, 3],
  'a promotion and a discount by hand together': [3, 9, 9.5, 0.5, 0.5, 27, 3],
  'at the wholesale price, with a discount by hand': [4, 0.85, 0.95, 0, 0.1, 3.4, 0.4],
  'a weighed amount': [1.25, 8, 9, 0, 1, 10, 1.25],
  'half a unit with a promotion of a third': [0.5, 6.6667, 6.6667, 3.3333, 0, 3.3333, 1.67],
  'one unit': [1, 9, 10, 0, 1, 9, 1],
  'a price put up by hand': [3, 14, 14, 0, 0, 42, 0],
  'a price put down by hand, no discount stored': [3, 9, 10, 0, 0, 27, 0],
  'a price before it with more than four decimals': [3, 9.9, 10.123456, 0, 0.2235, 29.7, 0.67],
}

async function main() {
  const shop = await createExactShop({ wholeClock: true }), { world } = shop, wrong = []
  const said = async (url) => { const answer = await shop.call('GET', url); assert.equal(answer.status, 200, `${url}: ${answer.text.slice(0, 200)}`); return answer.json }
  for (const [name, [units, applied, base, promotion, manual, total, right]] of Object.entries(LINES)) for (const version of [0, 1]) await world.run(async () => {
    shop.at(`${DAY} 10:00`)
    const sold = await shop.sell({ items: [{ product: 101, quantity: 3 }], payment: [{ method: 'Cash', amount_usd: 37.5, amount_khr: 0 }] })
    assert.ok(sold.status < 300, sold.text)
    for (const table of ['sales', 'sale_items']) for (const { name: trigger } of world.rows("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=?", table)) world.exec(`DROP TRIGGER "${trigger}"`)
    world.raw.prepare('UPDATE sale_items SET quantity=?,applied_price_usd=?,base_price_usd=?,product_discount_usd=?,manual_discount_usd=?,total_usd=?').run(units, applied, base, promotion, manual, total)
    if (!version) world.exec('UPDATE sales SET money_precision_version=0,calculated_total_usd=NULL,rounding_adjustment_usd=0')
    world.fresh()
    const range = `startDate=${DAY}&endDate=${DAY}`, overview = (await said(`/api/reports/overview?${range}`)).sales.totals, stats = (await said(`/api/sales/stats-strip?${range}`)).totals
    for (const [page, figures] of [['reports', overview], ['sales page', stats]]) {
      if (figures.item_discount_usd !== right) wrong.push(`${name}, money version ${version}, ${page}: ${figures.item_discount_usd} instead of ${right}`)
      if (figures.revenue_usd !== overview.revenue_usd) wrong.push(`${name}: revenue differs between the pages`)
    }
  })
  world.dispose()
  assert.deepEqual(wrong, [])
  console.log(`PASS the discount on items counts every unit of a line: ${Object.keys(LINES).length} kinds of line, both money versions, two pages`)
}
main().catch((error) => { console.error(error.message || error); process.exit(1) })
