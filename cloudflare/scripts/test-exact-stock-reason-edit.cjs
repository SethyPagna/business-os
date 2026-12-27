'use strict'
// Editing the reason of a stock change (exact shop, the real requests) never changes what its Revert does: a receipt that
// arrived broken stays with its held stock, and the lines the app finds again by their reason keep it.
const { runImportCases, assert, SHOP } = require('./harness/exact-import.cjs')

const CREAM = 105
const newest = (w, type) => w.row('SELECT id FROM inventory_movements WHERE product_id=? AND movement_type=? ORDER BY id DESC LIMIT 1', CREAM, type).id
const heldBack = (w) => Number(w.row('SELECT SUM(quantity_remaining) AS n FROM damaged_stock_lots WHERE product_id=?', CREAM).n || 0)
let nr = 0
const receive = async (s, w, more = {}) => {
  const answer = await s.call('POST', '/api/inventory/adjust', { productId: CREAM, branchId: SHOP, type: 'add', quantity: 5, unitCostUsd: 9, supplierName: 'Supplier One', reason: 'new delivery', client_request_id: `reason-edit-${nr += 1}`, ...more })
  assert.ok(answer.status < 300, JSON.stringify(answer.json))
  return newest(w, 'add')
}
const revert = (s, id) => s.call('POST', `/api/inventory/movements/${id}/revert`, {})
const edit = (s, id, reason) => s.call('PATCH', `/api/inventory/movements/${id}/reason`, { reason })
const refusedAsHeld = async (s, w, id, label) => {
  const answer = await revert(s, id)
  assert.deepEqual([answer.status, answer.json.code], [400, 'revert_tagged_row'], `${label}: ${JSON.stringify(answer.json)}`)
  assert.deepEqual([s.stock(CREAM, SHOP), heldBack(w)], [12, 5], label)
}

runImportCases({
  async 'five units arrived broken: the Revert stays refused after the reason is edited or renamed for all lines'(s, w) {
    const id = await receive(s, w, { conditionTag: 'broken' })
    await refusedAsHeld(s, w, id, 'before')
    assert.equal((await edit(s, id, 'delivery of Monday')).status, 200)
    await refusedAsHeld(s, w, id, 'edited')
    const renamed = await s.call('POST', '/api/inventory/reasons/replace', { type: 'adjust', from: 'delivery of Monday', to: 'Monday', scope: 'linked' })
    assert.equal(renamed.json.changed, 1, JSON.stringify(renamed.json))
    await refusedAsHeld(s, w, id, 'renamed')
  },
  async 'a good receipt still reverts: beside a broken one of the same size, and when its units were found broken later'(s, w) {
    const good = await receive(s, w, { sessionId: 7 })
    const broken = await receive(s, w, { sessionId: 7, conditionTag: 'broken' })
    assert.deepEqual([(await revert(s, good)).status, s.stock(CREAM, SHOP), heldBack(w)], [200, 12, 5])
    await refusedAsHeld(s, w, broken, 'the broken one')

    const later = await receive(s, w)
    const lot = w.row('SELECT batch_id FROM inventory_movements WHERE id=?', later).batch_id
    await receive(s, w)
    const found = await s.call('POST', '/api/inventory/adjust', { productId: CREAM, branchId: SHOP, type: 'remove', quantity: 5, batchId: lot, conditionTag: 'broken', reason: 'found broken', client_request_id: 'reason-edit-found' })
    assert.ok(found.status < 300, JSON.stringify(found.json))
    assert.equal(s.stock(CREAM, SHOP), 17)
    const answer = await revert(s, later)
    assert.deepEqual([answer.status, s.stock(CREAM, SHOP), heldBack(w)], [200, 12, 10], JSON.stringify(answer.json))
    s.assertLedgers('good receipts')
  },
  async 'a dated count and a merged product keep their reason, other lines take a new one'(s, w) {
    const counted = await s.call('POST', '/api/inventory/dated-stock-count/apply', { entries: [{ date: '2026-12-20', productId: CREAM, branchId: SHOP, count: 10 }] })
    assert.equal(counted.status, 200, JSON.stringify(counted.json))
    const count = w.row("SELECT id FROM inventory_movements WHERE reason='Dated stock count import'").id
    w.exec(`INSERT INTO inventory_movements(product_id,product_name,branch_id,branch_name,movement_type,quantity,reason) VALUES(${CREAM},'Night Cream',${SHOP},'Shop','adjustment',4,'Merged duplicate product "Cream" (#99) into this product -- by hand')`)
    const merged = newest(w, 'adjustment')
    for (const id of [count, merged]) {
      const answer = await edit(s, id, 'something else')
      assert.deepEqual([answer.status, answer.json.code], [409, 'movement_reason_locked'], JSON.stringify(answer.json))
    }
    await s.call('POST', '/api/inventory/reasons/replace', { type: 'adjust', from: 'Dated stock count import', to: 'Count', scope: 'linked' })
    assert.equal(w.row('SELECT reason FROM inventory_movements WHERE id=?', count).reason, 'Dated stock count import')
    assert.equal((await edit(s, await receive(s, w), 'something else')).status, 200)
  },
}).then(() => console.log('PASS exact stock, editing a reason'), (error) => { console.error(error); process.exitCode = 1 })
