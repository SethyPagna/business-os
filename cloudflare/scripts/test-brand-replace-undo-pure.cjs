'use strict'
// C-11: merging or deleting a brand in Manage brands records both brand columns, so Undo gives second brands back.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const W = require('./harness/cutover_lr_world.cjs')

const world = W.makeWorld(null)
const products = world.load('routes/products.ts').default, history = world.load('routes/actionHistory.ts').default

function shop() {
  const db = W.build('after')
  W.seed(db, () => db.exec(`UPDATE products SET brand='Dior', brands='Dior||Chanel' WHERE id=10;
    INSERT INTO products(id,name,brand,brands,is_active) VALUES(32,'Second','Chanel','Chanel||Dior',1)`))
  return db
}
const brands = (db) => W.plain(db.prepare('SELECT id, brand, brands FROM products WHERE id IN (10,32) ORDER BY id').all())
const replay = (db, id, direction) => W.call(history, db, 'POST', `/${id}/${direction}`, { require_applied: true })

;(async () => {
  for (const [label, to, after] of [
    ['merge', 'Dior Beauty', [{ id: 10, brand: 'Dior Beauty', brands: 'Dior Beauty||Chanel' }, { id: 32, brand: 'Chanel', brands: 'Chanel||Dior Beauty' }]],
    ['delete', '', [{ id: 10, brand: null, brands: 'Chanel' }, { id: 32, brand: 'Chanel', brands: 'Chanel' }]],
  ]) {
    const db = shop(), before = brands(db)
    const res = await W.call(products, db, 'POST', '/lookups/replace', { type: 'brand', from: ['Dior'], to })
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.deepEqual(brands(db), after, `${label}: written`)
    assert.ok(res.body.action_history_id > 0, `${label}: recorded`)
    for (const [direction, expected] of [['undo', before], ['redo', after], ['undo', before]]) {
      const replayed = await replay(db, res.body.action_history_id, direction)
      assert.equal(replayed.status, 200, `${label} ${direction}: ${JSON.stringify(replayed.body)}`)
      assert.deepEqual(brands(db), expected, `${label}: ${direction}`)
    }
    console.log(`PASS brand ${label}: Undo and Redo keep second brands`)
  }
  const page = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'products', 'lookups', 'ManageBrandsModal.tsx'), 'utf8')
  assert.equal((page.match(/undoActionHistory\(historyId, \{ require_applied: true \}\)/g) || []).length, 2, 'both Undo entries replay the record')
  assert.equal((page.match(/redoActionHistory\(historyId, \{ require_applied: true \}\)/g) || []).length, 2, 'and both Redo entries')
  console.log('PASS the window undoes through the record')
})().catch((error) => { console.error(error); process.exit(1) })
