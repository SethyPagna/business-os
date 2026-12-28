'use strict'
// C-12: a rename carried to the whole name group answers every renamed product with the name it had, for the page's Undo.
const assert = require('node:assert/strict')
const W = require('./harness/cutover_lr_world.cjs')

const world = W.makeWorld(null)
const products = world.load('routes/products.ts').default

;(async () => {
  const db = W.build('after')
  W.seed(db, () => db.exec(`INSERT INTO products(id,name,barcode,is_active) VALUES(33,'POWDER','4719',1)`))
  const updatedAt = db.prepare('SELECT updated_at FROM products WHERE id=10').get().updated_at
  const res = await W.call(products, db, 'PUT', '/10', { name: 'Loose Powder', __rename_scope: 'group', expectedUpdatedAt: updatedAt })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.deepEqual(res.body.renamed_rows.sort((a, b) => a.id - b.id), [{ id: 10, name: 'Powder' }, { id: 33, name: 'POWDER' }])
  console.log('PASS a group rename answers the renamed rows')
})().catch((error) => { console.error(error); process.exit(1) })
