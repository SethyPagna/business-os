'use strict'
// Editing, renaming or sorting the reason of a stock change (exact shop, the real requests) never changes what its Revert or the Undo of a merge does: a receipt
// that arrived broken stays with its held stock, and the lines the app finds again by their reason keep it.
const { runImportCases, assert, SHOP } = require('./harness/exact-import.cjs')

const CREAM = 105
const DOUBLE = 205 // a second row of Night Cream, 13 at the Shop on two received dates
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

const addDouble = (w) => w.stockWrite(() => {
  w.exec(`INSERT INTO products(id,name,sku,barcode,category,unit,stock_quantity,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active)
    SELECT ${DOUBLE},name,'SKU-205',barcode,category,unit,13,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,1 FROM products WHERE id=${CREAM}`)
  w.exec(`INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,received_quantity,received_cost_usd,received_branch_id,unit_cost_usd,is_active,batch_number)
    VALUES(2051,${DOUBLE},'lot-2051','LOT2051','2026-08-20',5,49,${SHOP},9.8,1,1),(2052,${DOUBLE},'lot-2052','LOT2052','2026-08-25',8,80,${SHOP},10,1,2)`)
  w.exec(`INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(2051,${SHOP},5),(2052,${SHOP},8)`)
  w.exec(`INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(${DOUBLE},${SHOP},13)`)
})
const merge = async (s, body) => {
  const merged = await s.call('POST', '/api/products/possible-duplicates/merge', { keepId: CREAM, mergeId: DOUBLE, ...body })
  assert.equal(merged.status, 200, JSON.stringify(merged.json))
  return s.lastHistory().id
}
const removedLines = (w) => w.rows("SELECT id, quantity, reason, removal_kind AS kind FROM inventory_movements WHERE product_id=? AND movement_type='write_off' ORDER BY id", CREAM).map((row) => ({ ...row }))
const undoMerge = async (s, w, id) => {
  const answer = await s.step(id, 'undo')
  assert.equal(answer.status, 200, JSON.stringify(answer.json))
  assert.deepEqual([s.stock(CREAM, SHOP), s.stock(DOUBLE, SHOP), removedLines(w)], [12, 13, []], 'the merge is taken back')
  s.assertLedgers('undone merge')
}
const rename = (s, from, to) => s.call('POST', '/api/inventory/reasons/replace', { type: 'adjust', from, to, scope: 'linked' })
const sortLoss = async (s, text) => {
  const answer = await s.call('POST', '/api/inventory/unsorted-losses', { text, removal_kind: 'lost' })
  assert.equal(answer.status, 200, JSON.stringify(answer.json))
  return answer.json.rows
}

runImportCases({
  async 'five units arrived broken: the Revert stays refused after the reason is edited or renamed for all lines'(s, w) {
    const id = await receive(s, w, { conditionTag: 'broken' })
    await refusedAsHeld(s, w, id, 'before')
    assert.equal((await edit(s, id, 'delivery of Monday')).status, 200)
    await refusedAsHeld(s, w, id, 'edited')
    const renamed = await rename(s, 'delivery of Monday', 'Monday')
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
    await rename(s, 'Dated stock count import', 'Count')
    assert.equal(w.row('SELECT reason FROM inventory_movements WHERE id=?', count).reason, 'Dated stock count import')
    assert.equal((await edit(s, await receive(s, w), 'something else')).status, 200)
  },
  async 'stock removed in a merge keeps its reason, so its Revert stays refused'(s, w) {
    addDouble(w)
    await merge(s, { stock: 'write_off', stock_reason: 'Missing', reason: 'Not on the shelf' })
    const line = w.row('SELECT id, movement_type AS type, reason FROM inventory_movements ORDER BY id DESC LIMIT 1')
    assert.equal(line.type, 'write_off', JSON.stringify(line))
    const edited = await edit(s, line.id, 'something else')
    assert.deepEqual([edited.status, edited.json.code], [409, 'movement_reason_locked'], JSON.stringify(edited.json))
    const reverted = await revert(s, line.id)
    assert.deepEqual([reverted.status, s.stock(CREAM, SHOP)], [400, 12], JSON.stringify(reverted.json))
  },
  async 'a reason renamed for all lines leaves the lines of a merge as they are, and the merge can be undone'(s, w) {
    addDouble(w)
    const removed = await s.adjust({ productId: CREAM, branchId: SHOP, type: 'remove', quantity: 2 })
    assert.ok(removed.status < 300, JSON.stringify(removed.json))
    const own = newest(w, 'remove')
    const back = await revert(s, own)
    assert.equal(back.status, 200, JSON.stringify(back.json))
    const id = await merge(s, { stock: 'write_off', stock_reason: 'Missing', reason: 'Not on the shelf' })
    const lines = removedLines(w)
    assert.equal(lines.reduce((sum, row) => sum + Math.abs(row.quantity), 0), 13)
    assert.ok(lines.every((row) => row.reason.startsWith('Missing: ')), JSON.stringify(lines))

    const linked = w.row("SELECT COUNT(*) AS n FROM inventory_movements WHERE lower(reason)='missing' OR lower(reason) LIKE 'missing:%'").n
    const impact = await s.call('GET', '/api/inventory/reasons/impact?type=adjust&from=Missing&to=Gone')
    assert.equal(impact.json.linked_records, linked - lines.length, 'the count before the rename leaves the lines of the merge out')
    const renamed = await rename(s, 'Missing', 'Gone')
    assert.equal(renamed.json.changed, linked - lines.length, JSON.stringify(renamed.json))
    assert.match(w.row('SELECT reason FROM inventory_movements WHERE id=?', own).reason, /^Gone/)
    assert.deepEqual(removedLines(w), lines)
    await undoMerge(s, w, id)
  },
  async 'a loss sorted after a merge does not stand in the way of its undo: the stock it removed, and an old loss it moved'(s, w) {
    const saved = (await s.call('GET', '/api/inventory/reasons')).json.items
    assert.equal((await s.call('PUT', '/api/inventory/reasons', { items: [...saved, { type: 'adjust', label: 'Tester' }] })).status, 200)
    addDouble(w)
    w.exec(`INSERT INTO inventory_movements(id,product_id,product_name,branch_id,branch_name,movement_type,quantity,unit_cost_usd,total_cost_usd,reason,created_at)
      VALUES(990001,${DOUBLE},'Night Cream',${SHOP},'Shop','remove',1,2,2,'Behind the shelf','2026-08-21 03:00:00')`)
    const old = () => ({ ...w.row('SELECT product_id AS product, removal_kind AS kind FROM inventory_movements WHERE id=990001') })
    const id = await merge(s, { stock: 'write_off', stock_reason: 'Tester', reason: 'Opened for customers' })
    const lines = removedLines(w)
    assert.deepEqual([old(), [...new Set(lines.map((row) => row.kind))]], [{ product: CREAM, kind: null }, [null]])
    assert.equal(await sortLoss(s, 'Tester'), lines.length)
    assert.equal(await sortLoss(s, 'Behind the shelf'), 1)
    assert.deepEqual([old().kind, [...new Set(removedLines(w).map((row) => row.kind))]], ['lost', ['lost']])
    await undoMerge(s, w, id)
    assert.deepEqual(old(), { product: DOUBLE, kind: 'lost' }, 'the old loss is back at its product and stays sorted')
  },
}).then(() => console.log('PASS exact stock, editing a reason'), (error) => { console.error(error); process.exitCode = 1 })
