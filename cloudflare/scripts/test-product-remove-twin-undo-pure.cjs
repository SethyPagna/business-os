'use strict'
// C-7: the Undo (and Redo) of a removal works for a product that shares its name with another one. The computed
// is_grouped_cached column is the trigger's, so a removal record neither compares nor restores it.
const assert = require('node:assert/strict')
const W = require('./harness/cutover_lr_world.cjs')

const world = W.makeWorld(null)
const products = world.load('routes/products.ts').default, history = world.load('routes/actionHistory.ts').default

function shop() {
  const db = W.build('after')
  W.seed(db, () => db.exec(`UPDATE branch_batch_stock SET quantity=0 WHERE batch_id IN (500,600); UPDATE branch_stock SET quantity=0 WHERE product_id=10; UPDATE products SET stock_quantity=0 WHERE id=10;
    INSERT INTO products(id,name,sku,barcode,stock_quantity,selling_price_usd,cost_price_usd,is_active) VALUES(30,'Powder','POWDER-2','8850002',0,9.5,4,1)`))
  return db
}
const row = (db, id) => W.plain(db.prepare('SELECT is_active, is_grouped_cached FROM products WHERE id=?').get([id]))
const replay = (db, id, direction, generation) => W.call(history, db, 'POST', `/${id}/${direction}`, { require_applied: true, expected_generation: generation })
const ok = (res, label) => assert.equal(res.status, 200, `${label}: ${JSON.stringify(res.body)}`)

;(async () => {
  for (const twinGoes of [false, true]) {
    const db = shop()
    assert.equal(row(db, 10).is_grouped_cached, 1, 'the two Powders are one group')
    const removed = await W.call(products, db, 'DELETE', '/10', { reason: 'discontinued' })
    ok(removed, 'remove')
    ok(await replay(db, removed.body.action_history_id, 'undo', 0), 'undo')
    assert.deepEqual(row(db, 10), { is_active: 1, is_grouped_cached: 1 })
    if (twinGoes) W.seed(db, () => db.exec('UPDATE products SET is_active=0 WHERE id=30'))
    ok(await replay(db, removed.body.action_history_id, 'redo', 1), `redo${twinGoes ? ' after the twin went' : ''}`)
    ok(await replay(db, removed.body.action_history_id, 'undo', 2), 'undo again')
    assert.deepEqual(row(db, 10), { is_active: 1, is_grouped_cached: twinGoes ? 0 : 1 })
    console.log(`PASS a product with a name twin: removal, undo, redo, undo${twinGoes ? ' (the twin removed meanwhile)' : ''}`)
  }
})().catch((error) => { console.error(error); process.exit(1) })
