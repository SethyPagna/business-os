'use strict'
// A dated stock count (exact shop, the real requests): the figure is what lay there at the end of that day. What was sold,
// received or moved after it stays; the same file twice changes nothing; a later count keeps its figure.
const { runImportCases, assert, SHOP } = require('./harness/exact-import.cjs')

const WAREHOUSE = 2, CREAM = 105 // 12 at the Shop, 12 at the Warehouse
const day = (ago) => new Date(Date.now() + 7 * 3600_000 - ago * 86_400_000).toISOString().slice(0, 10)
const held = (w, branch = SHOP) => w.row('SELECT quantity FROM branch_stock WHERE product_id=? AND branch_id=?', CREAM, branch).quantity
const sell = async (s, quantity) => { const sold = await s.sell({ items: [{ product: CREAM, quantity }], payment: [{ method: 'Cash', amount_usd: 21.99 * quantity }] }); assert.ok(sold.status < 300, JSON.stringify(sold.json)); return sold }
const entry = (ago, count, branchId = SHOP) => ({ date: day(ago), productId: CREAM, branchId, count })
const ask = (s, road, entries, more = {}) => s.call('POST', `/api/inventory/dated-stock-count/${road}`, { entries, ...more })
/** The step says what will be there, and that is what is there. */
const count = async (s, w, entries) => {
  const seen = await ask(s, 'preview', entries)
  assert.equal(seen.status, 200, JSON.stringify(seen.json))
  const done = await ask(s, 'apply', entries, { confirm_zero_key: seen.json.stock.zero.key })
  assert.equal(done.status, 200, JSON.stringify(done.json))
  for (const line of seen.json.stock.lines) assert.equal(held(w, line.branchId), line.to, 'as the step said')
  s.assertLedgers('dated count')
  return done.json
}
/** Moves everything recorded so far to a day in the past, as if it had happened then. */
const happened = (w, ago) => w.exec(`UPDATE inventory_movements SET created_at='${day(ago)} 03:00:00' WHERE product_id=${CREAM} AND date(created_at,'+7 hours')='${day(0)}'`)

runImportCases({
  async 'counted yesterday, sold today: the sales stay sold, also when the same file comes again'(s, w) {
    await sell(s, 4)
    assert.equal(held(w), 8)
    const first = await count(s, w, [entry(1, 12)])
    assert.deepEqual([held(w), first.movementsApplied], [8, 0], 'the count agrees, nothing moves')
    await sell(s, 4)
    await count(s, w, [entry(1, 12)])
    assert.equal(held(w), 4)
  },
  async 'counted yesterday with two missing, sold today: the difference is taken off once'(s, w) {
    await sell(s, 4)
    await count(s, w, [entry(1, 10)])
    assert.equal(held(w), 6)
    await sell(s, 1)
    for (let again = 0; again < 2; again += 1) await count(s, w, [entry(1, 10)])
    assert.equal(held(w), 5)
    assert.deepEqual(w.rows("SELECT quantity, substr(created_at,1,10) AS day FROM inventory_movements WHERE reason='Dated stock count import'").map((row) => [row.quantity, row.day]), [[2, day(1)]])
  },
  async 'received, returned and moved after the count: all of it stays, at both branches'(s, w) {
    const sold = await sell(s, 4)
    const moved = await s.call('POST', '/api/branches/transfer', { transfer_provenance_version: 1, productId: CREAM, fromBranchId: WAREHOUSE, toBranchId: SHOP, quantity: 3, reason: 'more at the Shop', client_request_id: 'dated-count-move' })
    assert.equal(moved.status, 200, JSON.stringify(moved.json))
    assert.deepEqual([held(w), held(w, WAREHOUSE)], [11, 9])
    await count(s, w, [entry(1, 11), entry(1, 13, WAREHOUSE)])
    assert.deepEqual([held(w), held(w, WAREHOUSE)], [10, 10], '11 - 4 sold + 3 moved in; 13 - 3 moved out')
    void sold
  },
  async 'a day with little and a later day with more, sold since: the received dates follow the stock'(s, w) {
    await sell(s, 4)
    await count(s, w, [entry(3, 2), entry(1, 14)])
    assert.equal(held(w), 10)
  },
  async 'two counts with a sale between them: each day ends at its figure and what came after stays'(s, w) {
    await sell(s, 4)
    happened(w, 2)
    await sell(s, 1)
    assert.equal(held(w), 7)
    // Three days ago 15 lay there, 4 were sold the next day, yesterday 9 were counted, 1 was sold today.
    await count(s, w, [entry(1, 9), entry(3, 15)])
    assert.equal(held(w), 8)
    assert.deepEqual(w.rows("SELECT movement_type AS type, quantity, substr(created_at,1,10) AS day FROM inventory_movements WHERE reason='Dated stock count import' ORDER BY created_at").map((row) => [row.type, row.quantity, row.day]), [['add', 3, day(3)], ['remove', 2, day(1)]])
    await count(s, w, [entry(1, 9), entry(3, 15)])
    assert.equal(held(w), 8)
  },
  async 'a forgotten count of an earlier day: the later count keeps its figure'(s, w) {
    await count(s, w, [entry(1, 10)])
    await sell(s, 2)
    await count(s, w, [entry(3, 15)])
    assert.equal(held(w), 8, 'yesterday 10 were counted and 2 were sold since')
    await count(s, w, [entry(1, 11)])
    assert.equal(held(w), 9, 'the later count corrected')
  },
  async 'a change of before the count that is reverted after it: the count already saw those units'(s, w) {
    const removed = await s.call('POST', '/api/inventory/adjust', { productId: CREAM, branchId: SHOP, type: 'remove', quantity: 3, reason: 'typed by mistake', client_request_id: 'dated-count-remove' })
    assert.ok(removed.status < 300, JSON.stringify(removed.json))
    happened(w, 2)
    const id = w.row('SELECT MAX(id) AS id FROM inventory_movements WHERE product_id=?', CREAM).id
    const revert = async (movement) => { const back = await s.call('POST', `/api/inventory/movements/${movement}/revert`, {}); assert.equal(back.status, 200, JSON.stringify(back.json)); return w.row('SELECT MAX(id) AS id FROM inventory_movements WHERE product_id=?', CREAM).id }
    const counter = await revert(id)
    assert.equal(held(w), 12)
    await count(s, w, [entry(1, 12)])
    assert.equal(held(w), 12, 'nothing was ever removed')
    // The Revert itself reverted: the units were removed two days ago after all, and 12 were counted yesterday.
    await revert(counter)
    assert.equal(held(w), 9)
    await count(s, w, [entry(1, 12)])
    assert.equal(held(w), 12)
  },
  async 'more went out since than was counted: refused by name, nothing is written'(s, w) {
    await sell(s, 5)
    const before = s.stockPicture()
    for (const road of ['preview', 'apply']) {
      const answer = await ask(s, road, [entry(1, 3)])
      assert.deepEqual([answer.status, answer.json.code, answer.json.params], [409, 'dated_count_sold_since', { product: 'Night Cream', branch: 'Shop', date: day(1), count: 3, out: 5 }], JSON.stringify(answer.json))
      assert.equal(answer.json.error, `Night Cream at Shop: 3 were counted on ${day(1)}, but 5 more went out than came in since. Count it again and use the date of today.`)
    }
    assert.equal(s.stockPicture(), before)
  },
  async 'a count of today is the stock of now, and a count that was reverted can be written again'(s, w) {
    await sell(s, 4)
    await count(s, w, [entry(0, 5)])
    assert.equal(held(w), 5)
    const movement = w.row("SELECT id FROM inventory_movements WHERE reason='Dated stock count import'").id
    const back = await s.call('POST', `/api/inventory/movements/${movement}/revert`, {})
    assert.equal(back.status, 200, JSON.stringify(back.json))
    assert.equal(held(w), 8)
    await count(s, w, [entry(0, 5)])
    assert.equal(held(w), 5)
  },
}).then(() => console.log('PASS exact import, a dated count'), (error) => { console.error(error); process.exitCode = 1 })
