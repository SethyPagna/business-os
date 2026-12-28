'use strict'
// Owner, 27 Dec 2026: two deliveries of one product on one day are one lot only when supplier, payment, due date AND time
// (the stock-in session) are the same. A receipt that is no purchase keeps the old rule (date and cost).
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')

const h = createProductsRouteHarness({ user: { id: 1, username: 'owner', name: 'Owner', permissions: '{"all":true}' } })
const batches = h.load('lib/productBatches.ts')
const lots = h.load('lib/productMergeLots.ts')

const buy = { time: 'session-1', supplierId: 4, supplierName: 'Acme', paymentStatus: 'credit', creditDueDate: '2027-01-10' }
const target = (held, purchase) => batches.resolveReceiptLotTarget(held, '2026-12-28', 2, 0, null, purchase)
const lot = (id, key, extra = {}) => ({ id, batch_key: key, received_at: '2026-12-28', unit_cost_usd: 2, ...extra })

const first = target([], buy)
const held = [lot(1, first.batchKey)]
assert.equal(target(held, buy).existingBatchId, 1, 'the same purchase, or its retry, tops up its own lot')
for (const other of [{ ...buy, time: 'session-2' }, { ...buy, supplierId: 5 }, { ...buy, paymentStatus: 'paid' }, { ...buy, creditDueDate: '2027-02-10' }]) {
  const next = target(held, other)
  assert.equal(next.existingBatchId, null, JSON.stringify(other))
  assert.notEqual(next.batchKey, first.batchKey)
}
assert.equal(target([lot(1, ' receipt:2026-12-28:cost:2:after:0')], buy).existingBatchId, null, 'a lot received before this rule is left as it is')
assert.equal(target(held, null).existingBatchId, 1, 'a receipt that is no purchase keeps the old rule')
assert.equal(target(held).existingBatchId, 1)
// A key already used by a lot whose cost was corrected since stays that lot's.
const taken = target([lot(1, first.batchKey, { unit_cost_usd: 9 })], buy)
assert.notEqual(taken.batchKey, first.batchKey)
assert.equal(target([lot(1, first.batchKey, { unit_cost_usd: 9 }), lot(2, taken.batchKey)], buy).existingBatchId, 2)

// Merging products: the same day is not enough.
const row = (id, key, supplier, extra = {}) => ({ id, batch_key: key, received_at: '2026-12-28', supplier_id: supplier, payment_status: 'paid', credit_due_date: null, is_active: 1, ...extra })
const match = (keeper, moved) => [...lots.matchDuplicateLots(keeper, moved)]
assert.deepEqual(match([row(1, 'a', 4)], [row(2, 'b', 4)]), [[2, 1]], 'old lots of one supplier and terms still join')
assert.deepEqual(match([row(1, 'a', 4)], [row(2, 'b', 5)]), [])
assert.deepEqual(match([row(1, 'a', 4)], [row(2, 'b', 4, { payment_status: 'credit', credit_due_date: '2027-01-10' })]), [])
assert.deepEqual(match([row(1, first.batchKey, 4)], [row(2, target([], { ...buy, time: 'session-2' }).batchKey, 4)]), [], 'another session')
assert.deepEqual(match([row(1, first.batchKey, 4)], [row(2, `${first.batchKey}`, 4)]), [[2, 1]], 'the same session')
assert.deepEqual(match([row(1, 'a', 4)], [row(2, 'b', 5), row(3, 'c', 5)]), [[3, 2]], 'two moved lots of one purchase become one')

// Through the receive road: two sessions make two lots, one session's second line tops up its own.
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
const raw = h.raw
const run = (sql) => seedStockFixture(raw, () => raw.prepare(sql).run({}))
const DB = { prepare: (sql) => raw.prepare(sql), batch: (items) => raw.batch(items.map((item) => ({ sql: item.sql, params: item._params ?? item.params }))) }
const app = h.load('routes/batches.ts').default
let line = 0
const receive = async (sessionId, quantity) => {
  const res = await app.request('http://local/', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ product_id: 1, branch_id: 91, quantity, received_date: '2026-12-27', unit_cost_usd: 2, supplier_name: 'Acme', payment_status: 'paid', session_id: sessionId, client_request_id: `receive-line-${++line}-0000` }) },
  { DB }, { waitUntil: () => {}, passThroughOnException: () => {} })
  const json = await res.json()
  assert.equal(res.status, 200, JSON.stringify(json))
  return json.batchId
}
;(async () => {
  run(`INSERT INTO branches(id,name,is_active) VALUES(91,'Shop A',1)`)
  run(`INSERT INTO products(id,name,name_key,unit,stock_quantity,selling_price_usd,is_active) VALUES(1,'Tea','tea','pcs',0,5,1)`)
  const one = await receive(1, 5)
  assert.equal(await receive(1, 2), one, 'the same session tops up its lot')
  const two = await receive(2, 3)
  assert.notEqual(two, one, 'another session is another lot')
  assert.deepEqual(raw.prepare('SELECT batch_id, quantity FROM branch_batch_stock ORDER BY batch_id').all({}).map((r) => [r.batch_id, r.quantity]), [[one, 7], [two, 3]])
  console.log('PASS two purchases of one day stay two lots')
})().catch((error) => { console.error(error); process.exit(1) })
