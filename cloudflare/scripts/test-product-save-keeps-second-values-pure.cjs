'use strict'
// C-10: a product save that names only the first category or brand keeps the others.
const assert = require('node:assert/strict')
const W = require('./harness/cutover_lr_world.cjs')

const world = W.makeWorld(null)
const products = world.load('routes/products.ts').default

;(async () => {
  const db = W.build('after')
  W.seed(db, () => db.exec(`UPDATE products SET category='Skin', categories='Skin||Gift', brand='Dior', brands='Dior||Chanel' WHERE id=10`))
  const row = () => W.plain(db.prepare('SELECT category, categories, brand, brands FROM products WHERE id=10').get())
  const save = async (body) => {
    const updatedAt = db.prepare('SELECT updated_at FROM products WHERE id=10').get().updated_at
    const res = await W.call(products, db, 'PUT', '/10', { ...body, expectedUpdatedAt: updatedAt })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    return row()
  }
  assert.deepEqual(await save({ category: 'Skin', brand: 'Dior', selling_price_usd: 7 }), { category: 'Skin', categories: 'Skin||Gift', brand: 'Dior', brands: 'Dior||Chanel' })
  assert.deepEqual(await save({ category: 'Body', brand: 'Dior Beauty' }), { category: 'Body', categories: 'Body||Gift', brand: 'Dior Beauty', brands: 'Dior Beauty||Chanel' })
  console.log('PASS a save keeps second categories and brands')
})().catch((error) => { console.error(error); process.exit(1) })
