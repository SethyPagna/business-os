'use strict'
// C-14: "rename the brand everywhere" is part of the save, not a request sent before "Save?".
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const W = require('./harness/cutover_lr_world.cjs')

const world = W.makeWorld(null)
const products = world.load('routes/products.ts').default

;(async () => {
  const db = W.build('after')
  W.seed(db, () => db.exec(`UPDATE products SET brand='Dior', brands='Dior' WHERE id=10;
    INSERT INTO products(id,name,brand,brands,is_active) VALUES(34,'Other','Dior','Dior||Chanel',1)`))
  const updatedAt = db.prepare('SELECT updated_at FROM products WHERE id=10').get().updated_at
  const res = await W.call(products, db, 'PUT', '/10', { brand: 'Dior Beauty', brands: 'Dior Beauty', __brand_scope: 'all', expectedUpdatedAt: updatedAt })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.deepEqual(W.plain(db.prepare('SELECT id, brand, brands FROM products WHERE id IN (10,34) ORDER BY id').all()),
    [{ id: 10, brand: 'Dior Beauty', brands: 'Dior Beauty' }, { id: 34, brand: 'Dior Beauty', brands: 'Dior Beauty||Chanel' }])
  const form = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'products', 'forms', 'ProductForm.tsx'), 'utf8')
  assert.doesNotMatch(form, /renameBrandEverywhere/, 'the form sends no rename of its own')
  assert.match(form, /__brand_scope: 'all', __brand_from: oldBrand/)
  // P-7: History undoes the whole brand change; the page offers no Undo of the edited product alone.
  const page = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'products', 'Products.tsx'), 'utf8')
  assert.match(page, /const brandCarried = \(payload as ProductRecord\)\.__brand_scope === 'all' && !renamedAlone/)
  assert.match(page, /if \(others && !brandCarried\) actionHistory\.pushAction/)
  console.log('PASS the brand rename travels with the save')
})().catch((error) => { console.error(error); process.exit(1) })
