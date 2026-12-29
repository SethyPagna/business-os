'use strict'
// History's Undo of "brand everywhere" puts the edited product back too, and a resent save records nothing twice.
const assert = require('node:assert/strict')
const W = require('./harness/cutover_lr_world.cjs')

const world = W.makeWorld(null)
const products = world.load('routes/products.ts').default

;(async () => {
  const db = W.build('after')
  W.seed(db, () => db.exec(`UPDATE products SET brand='Dior', brands='Dior' WHERE id=10;
    INSERT INTO products(id,name,brand,brands,is_active) VALUES(34,'Other','Dior','Dior||Chanel',1)`))
  const save = () => W.call(products, db, 'PUT', '/10', { brand: 'Chanel', brands: 'Chanel', __brand_scope: 'all', __brand_from: 'Dior' })
  const brands = () => W.plain(db.prepare('SELECT brand, brands FROM products WHERE id IN (10,34) ORDER BY id').all())
  const records = () => db.prepare("SELECT undo_payload FROM action_history WHERE undo_label LIKE 'Undo the brand%'").all()
  const first = await save()
  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.equal(records().length, 1)
  const again = await save()
  assert.equal(again.status, 200, JSON.stringify(again.body))
  assert.equal(again.body.renamed_alone, undefined, JSON.stringify(again.body))
  assert.equal(records().length, 1, 'a resent save writes no second record')
  const history = world.load('routes/actionHistory.ts').default
  const id = db.prepare("SELECT id FROM action_history WHERE undo_label LIKE 'Undo the brand%'").get().id
  const undone = await W.call(history, db, 'POST', `/${id}/undo`, {})
  assert.equal(undone.status, 200, JSON.stringify(undone.body))
  assert.deepEqual(brands(), [{ brand: 'Dior', brands: 'Dior' }, { brand: 'Dior', brands: 'Dior||Chanel' }])
  console.log('PASS brand everywhere is undone whole and recorded once')
})().catch((error) => { console.error(error); process.exit(1) })
