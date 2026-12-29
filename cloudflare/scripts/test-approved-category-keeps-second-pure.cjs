'use strict'
// An edit that waited for review and changes the first category keeps the list of categories in step with it.
const assert = require('node:assert/strict')
const W = require('./harness/cutover_lr_world.cjs')

const world = W.makeWorld(null)
const queue = world.load('routes/reviewQueue.ts').default

;(async () => {
  const db = W.build('after')
  W.seed(db, () => {
    db.exec("UPDATE products SET category='Skin', categories='Skin||Gift' WHERE id=10")
    db.exec("INSERT INTO pending_actions(id,section,action_type,entity_type,entity_id,payload_json,summary,status,requested_by,requested_by_name) VALUES(7,'products','update','product',10,'{\"category\":\"Face\"}','x','open',2,'B')")
  })
  const res = await W.call(queue, db, 'POST', '/7/approve', {})
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.deepEqual(W.plain(db.prepare('SELECT category, categories FROM products WHERE id=10').get()), { category: 'Face', categories: 'Face||Gift' })
  console.log('PASS an approved category change keeps the second categories')
})().catch((error) => { console.error(error); process.exit(1) })
