'use strict'
// An expiry typed day-first is stored as year-month-day: on a product edit and on a received date.
const assert = require('node:assert/strict')
const W = require('./harness/cutover_lr_world.cjs')

const world = W.makeWorld(null)
const products = world.load('routes/products.ts').default
const batches = world.load('routes/batches.ts').default

;(async () => {
  const db = W.build('after')
  W.seed(db, () => {})
  const edit = await W.call(products, db, 'PUT', '/10', { expiry_date: '31/12/2026' })
  assert.equal(edit.status, 200, JSON.stringify(edit.body))
  assert.equal(db.prepare('SELECT expiry_date FROM products WHERE id=10').get().expiry_date, '2026-12-31')
  const patch = await W.call(batches, db, 'PATCH', '/500', { expiry_date: '30/11/2027' })
  assert.equal(patch.status, 200, JSON.stringify(patch.body))
  assert.equal(db.prepare('SELECT expiry_date FROM product_batches WHERE id=500').get().expiry_date, '2027-11-30')
  console.log('PASS a typed expiry is stored year-month-day')
})().catch((error) => { console.error(error); process.exit(1) })
