'use strict'
// A stock session topping up a received date that has no supplier asks for one, as /adjust and /api/batches do.
const assert = require('node:assert/strict')
const W = require('./harness/cutover_lr_world.cjs')

const world = W.makeWorld(null)
const inventory = world.load('routes/inventory.ts').default, batches = world.load('routes/batches.ts').default

let serial = 0
const session = (extra) => ({ client_request_id: `top-up-session-${++serial}`, mode: 'stock_in', items: [{ line_id: 'a', kind: 'receive', product_id: 10, branch_id: 1, quantity: 4, unit_cost_usd: 4, received_date: '2026-09-01', batch_id: 600, ...extra }] })

async function go(label, supplier, send, status, code) {
  const db = W.build('after')
  W.seed(db, () => db.prepare('UPDATE product_batches SET supplier_id=?, supplier_name=? WHERE id=600').run([supplier ? 5 : null, supplier]))
  const stock = () => db.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=600 AND branch_id=1').get().quantity
  const before = stock()
  const res = await send(db)
  assert.equal(res.status, status, `${label}: ${JSON.stringify(res.body)}`)
  if (code) assert.equal(res.body.code, code, label)
  assert.equal(stock(), status === 200 ? before + 4 : before, `${label}: stock`)
  console.log('PASS', label)
}

;(async () => {
  const post = (extra) => (db) => W.call(inventory, db, 'POST', '/sessions', session(extra))
  await go('a date with no supplier, none typed, is refused', null, post({ supplier_name: null }), 400, 'supplier_required')
  await go('a blank one too', null, post({ supplier_name: '   ' }), 400, 'supplier_required')
  await go('a typed supplier is taken', null, post({ supplier_name: 'Acme' }), 200)
  await go('a supplier id alone is taken', null, post({ supplier_id: 5 }), 200)
  await go("a date that names its supplier asks for none", 'Acme', post({ supplier_name: null }), 200)
  await go('/api/batches refuses the same', null, (db) => W.call(batches, db, 'POST', '/', { product_id: 10, branch_id: 1, quantity: 4, unit_cost_usd: 4, batch_id: 600, client_request_id: `top-up-batch-${++serial}` }), 400, 'supplier_required')
})().catch((error) => { console.error(error); process.exit(1) })
