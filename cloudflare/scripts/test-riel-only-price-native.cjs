// A riel price with no dollar price would sell for $0: a create or a price change that would leave one is refused (real routes/products.ts).
'use strict'
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')

const ADMIN = { id: 7, username: 'admin', name: 'Admin', role_code: 'admin', permissions: JSON.stringify({ all: true }) }

async function main() {
  const h = createProductsRouteHarness({ user: ADMIN })
  seedStockFixture(h.raw.db, () => h.raw.db.exec(`
    INSERT INTO branches(id, name, is_default, is_active) VALUES(1, 'Shop', 1, 1);
    INSERT INTO products(id, name, selling_price_usd, selling_price_khr, stock_quantity, is_active) VALUES (1, 'Priced', 5, 20000, 0, 1), (2, 'Old riel only', 0, 20000, 0, 1);
  `))
  const price = (id) => h.raw.prepare('SELECT selling_price_usd AS usd, selling_price_khr AS khr FROM products WHERE id = ?').get([id])
  for (const [method, url, body] of [
    ['POST', '/', { name: 'Riel only', selling_price_khr: 20000 }],
    ['PUT', '/1', { name: 'Priced', selling_price_usd: 0, selling_price_khr: 20000 }],
    ['PUT', '/1', { name: 'Priced', wholesale_price_usd: 0, wholesale_price_khr: 12000 }],
  ]) {
    const refused = await h.request(method, url, body)
    assert.equal(refused.status, 400, JSON.stringify([body, refused.json]))
    assert.equal(refused.json.code, 'product_price_needs_usd')
  }
  assert.equal(price(1).usd, 5)
  // A product already stored that way can still be saved with its prices unchanged, and can be given a dollar price (the money check alone).
  const { prepareProductMoneyWrite } = h.load('lib/productWrites.ts')
  await prepareProductMoneyWrite({}, { name: 'Old riel only', selling_price_usd: 0, selling_price_khr: 20000, description: 'edited' }, 2)
  await prepareProductMoneyWrite({}, { name: 'Old riel only', selling_price_usd: 4.9, selling_price_khr: 20000 }, 2)
  await assert.rejects(prepareProductMoneyWrite({}, { name: 'Old riel only', selling_price_khr: 24000 }, 2), /Enter a dollar price too/)
  // Undo of that repair puts the old prices back.
  await prepareProductMoneyWrite({}, { name: 'Priced', selling_price_usd: 0, selling_price_khr: 20000, restore_prices: true }, 1)
  console.log('PASS a riel price with no dollar price is refused when it is set, and an old one stays editable')
}
main().catch((error) => { console.error(error); process.exit(1) })
