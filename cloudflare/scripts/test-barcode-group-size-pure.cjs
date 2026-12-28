'use strict'
// Typing a stored product again finds it however many other products share its barcode text.
const { createDamagedLineShop, assert } = require('./harness/damaged-line-shop.cjs')

;(async () => {
  const shop = await createDamagedLineShop()
  const { world } = shop
  await world.run(async () => {
    world.stockWrite(() => world.row("INSERT INTO products(name,name_key,barcode,unit,selling_price_usd,cost_price_usd,is_active) VALUES(?,lower(?),'885009','pcs',5,2,1) RETURNING id", 'Night\u00a0Cream', 'Night\u00a0Cream'))
    const before = world.row('SELECT COUNT(*) AS n FROM products').n
    shop.ok(await shop.call('POST', '/api/products', { client_request_id: shop.key('n'), name: 'Night Cream', barcode: '885009' }, { as: 'admin' }), 'hard space')
    assert.equal(world.row('SELECT COUNT(*) AS n FROM products').n, before, 'a stored hard space is the same name')
  })
  console.log('PASS a name stored with a hard space')
  for (const size of [188, 200, 201, 5000]) {
    await world.run(async () => {
      const add = (name) => world.stockWrite(() => world.row("INSERT INTO products(name,name_key,barcode,unit,selling_price_usd,cost_price_usd,is_active) VALUES(?,lower(?),'0','pcs',5,2,1) RETURNING id", name, name))
      for (let i = 1; i < size; i += 1) add(`Filler ${i}`)
      add('Lanc\u00f4me Balm')
      const count = () => world.row('SELECT COUNT(*) AS n FROM products').n
      for (const typed of ['Lanc\u00f4me Balm', 'LANC\u00d4ME BALM']) {
        const before = count()
        shop.ok(await shop.call('POST', '/api/products', { client_request_id: shop.key('n'), name: typed, barcode: '0' }, { as: 'admin' }), typed)
        assert.equal(count(), before, `${typed} among ${size} of one barcode text is not a second product`)
      }
    })
    console.log(`PASS a barcode text shared by ${size}`)
  }
})().catch((error) => { console.error(error); process.exit(1) })
