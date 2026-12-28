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

    // Two lines of one delivery lie under one received date, so five are left there after five were found broken.
    const later = await receive(s, w, { sessionId: 8 })
    const lot = w.row('SELECT batch_id FROM inventory_movements WHERE id=?', later).batch_id
    await receive(s, w, { sessionId: 8 })
    const found = await s.call('POST', '/api/inventory/adjust', { productId: CREAM, branchId: SHOP, type: 'remove', quantity: 5, batchId: lot, conditionTag: 'broken', reason: 'found broken', client_request_id: 'reason-edit-found' })
    assert.ok(found.status < 300, JSON.stringify(found.json))
    assert.equal(s.stock(CREAM, SHOP), 17)
    const answer = await revert(s, later)
    assert.deepEqual([answer.status, s.stock(CREAM, SHOP), heldBack(w)], [200, 12, 10], JSON.stringify(answer.json))
    s.assertLedgers('good receipts')
  },
  async 'two deliveries of one day: a Revert takes the units from its own, never from the other'(s, w) {
    const lotOf = (id) => w.row('SELECT batch_id AS lot FROM inventory_movements WHERE id=?', id).lot
    const inLot = (lot) => Number(w.row('SELECT SUM(quantity) AS n FROM branch_batch_stock WHERE batch_id=? AND branch_id=?', lot, SHOP).n || 0)
    const [first, second] = [await receive(s, w), await receive(s, w)]
    assert.notEqual(lotOf(first), lotOf(second))
    assert.equal((await revert(s, first)).status, 200)
    assert.deepEqual([s.stock(CREAM, SHOP), inLot(lotOf(first)), inLot(lotOf(second))], [17, 0, 5])
    const broken = await s.call('POST', '/api/inventory/adjust', { productId: CREAM, branchId: SHOP, type: 'remove', quantity: 5, batchId: lotOf(second), conditionTag: 'broken', reason: 'found broken', client_request_id: 'reason-edit-own' })
    assert.ok(broken.status < 300, JSON.stringify(broken.json))
    const refused = await revert(s, second)
    assert.deepEqual([refused.status, refused.json.code, s.stock(CREAM, SHOP)], [400, 'revert_insufficient_lot_stock', 12], JSON.stringify(refused.json))
    s.assertLedgers('two deliveries')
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
  async 'stock removed in a merge keeps its reason, so its Revert stays refused'(s, w) {
    const DOUBLE = 205 // a second row of Night Cream, 5 at the Shop
    w.stockWrite(() => {
      w.exec(`INSERT INTO products(id,name,sku,barcode,category,unit,stock_quantity,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active)
        SELECT ${DOUBLE},name,'SKU-205',barcode,category,unit,5,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,1 FROM products WHERE id=${CREAM}`)
      w.exec(`INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,received_quantity,received_cost_usd,received_branch_id,unit_cost_usd,is_active,batch_number)
        VALUES(2051,${DOUBLE},'lot-2051','LOT2051','2026-08-20',5,49,${SHOP},9.8,1,1)`)
      w.exec(`INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(2051,${SHOP},5)`)
      w.exec(`INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(${DOUBLE},${SHOP},5)`)
    })
    const merged = await s.call('POST', '/api/products/possible-duplicates/merge', { keepId: CREAM, mergeId: DOUBLE, stock: 'write_off' })
    assert.equal(merged.status, 200, JSON.stringify(merged.json))
    const line = w.row('SELECT id, movement_type AS type, reason FROM inventory_movements ORDER BY id DESC LIMIT 1')
    assert.equal(line.type, 'write_off', JSON.stringify(line))
    const edited = await edit(s, line.id, 'something else')
    assert.deepEqual([edited.status, edited.json.code], [409, 'movement_reason_locked'], JSON.stringify(edited.json))
    const reverted = await revert(s, line.id)
    assert.deepEqual([reverted.status, s.stock(CREAM, SHOP)], [400, 12], JSON.stringify(reverted.json))
  },
}).then(() => console.log('PASS exact stock, editing a reason'), (error) => { console.error(error); process.exitCode = 1 })
