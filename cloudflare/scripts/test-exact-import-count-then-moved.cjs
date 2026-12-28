'use strict'
// A count of yesterday that agrees with what lay on the shelf yesterday changes nothing, whatever happened since. Every kind of
// movement is made with its real request; held (broken) goods have a stock of their own and their lines do not touch the shelf.
const { runImportCases, assert, SHOP, STORE } = require('./harness/exact-import.cjs')

const CREAM = 105 // 12 at the Shop
const DOUBLE = 205 // a second row of Night Cream, 5 at the Shop
const day = (ago) => new Date(Date.now() + 7 * 3600_000 - ago * 86_400_000).toISOString().slice(0, 10)
const ok = (answer, what) => { assert.ok(answer.status >= 200 && answer.status < 300, `${what}: ${answer.status} ${JSON.stringify(answer.json ?? answer.text).slice(0, 500)}`); return answer.json }

const sell = async (s, quantity, heldLot) => {
  const key = s.key('sale')
  const quote = { gross_usd: 0, product_discount_usd: 0, manual_discount_usd: 0, total_usd: 0, total_khr: 0 }
  return ok(await s.sell({ items: [], key, payment: [{ method: 'Cash', amount_usd: 200 }], extra: { items: [{
    product_id: CREAM, quantity, branch_id: SHOP, ...(heldLot ? { damaged_lot_id: heldLot } : {}), client_line_key: `${key}-l1`, pricing_source: 'selling', pricing_quote: quote }] } }), 'sell').id
}
const giveBack = async (s, w, sale, quantity, choice) => {
  const item = s.saleItems(sale)[0].id
  const { customer_return_create_version: _c, customer_return_edit_version: _e, exchange: _x, ...expected } = ok(await s.quote(sale, [{ item, quantity }]), 'quote')
  ok(await s.call('POST', '/api/returns', { client_request_id: s.key('ret'), money_precision_version: 1, sale_id: sale, reason: 'given back', return_type: 'restock', expected_quote: expected,
    items: [{ sale_item_id: item, quantity, branch_id: SHOP, ...choice }] }), 'return')
  return w.row('SELECT MAX(id) AS id FROM returns').id
}
const BROKEN = { stock_action: 'damaged', condition_tag: 'broken' }
const RETURNS = { 'to the shelf': { stock_action: 'restock' }, 'kept as broken': { ...BROKEN, damaged_disposition: 'keep' }, 'thrown away at once': { ...BROKEN, damaged_disposition: 'remove' }, 'without the goods': { stock_action: 'none' } }
const remove = (s, more = {}) => s.adjust({ productId: CREAM, branchId: SHOP, type: 'remove', quantity: 3, batchId: 1051, removal_kind: 'broken', ...more })
/** Three units put aside as broken: they leave the shelf and wait in a held lot. */
const putAside = async (s, w) => { ok(await remove(s, { conditionTag: 'broken' }), 'put aside'); return w.row('SELECT MAX(id) AS id FROM damaged_stock_lots').id }
const heldGoods = (s, action) => s.call('POST', `/api/inventory/tagged-lots/${action}`, { productId: CREAM, branchId: SHOP, conditionTag: 'broken', quantity: 2, reason: action, client_request_id: s.key('held') })
const double = (w) => w.stockWrite(() => {
  w.exec(`INSERT INTO products(id,name,sku,barcode,category,unit,stock_quantity,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active) SELECT ${DOUBLE},name,'SKU-205',barcode,category,unit,5,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,1 FROM products WHERE id=${CREAM}`)
  w.exec(`INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,received_quantity,received_cost_usd,received_branch_id,unit_cost_usd,is_active,batch_number) VALUES(2051,${DOUBLE},'lot-2051','LOT2051','2026-08-20',5,49,${SHOP},9.8,1,1)`)
  w.exec(`INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(2051,${SHOP},5)`)
  w.exec(`INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(${DOUBLE},${SHOP},5)`)
})
const merge = (stock) => async (s) => ok(await s.call('POST', '/api/products/possible-duplicates/merge', { keepId: CREAM, mergeId: DOUBLE, stock }), 'merge')

// What stood before the count [..., what happens after it, units on the shelf at the count when the record was wrong].
const cases = {
  'sold': [null, (s) => sell(s, 4)],
  'a sale cancelled': [(s) => sell(s, 4), async (s, w, sale) => ok(await s.cancel(sale), 'cancel')],
  'a cancelled sale brought back': [async (s) => { const sale = await sell(s, 4); ok(await s.cancel(sale), 'cancel'); return sale }, async (s, w, sale) => ok(await s.bringBack(sale), 'bring back')],
  'put aside as broken': [null, putAside],
  'broken goods thrown away': [putAside, async (s) => ok(await heldGoods(s, 'dispose'), 'dispose')],
  'broken goods back on the shelf': [putAside, async (s) => ok(await heldGoods(s, 'restore'), 'restore')],
  'received as broken': [null, async (s) => ok(await s.adjust({ productId: CREAM, branchId: SHOP, type: 'add', quantity: 5, unitCostUsd: 9, supplierName: 'Supplier One', conditionTag: 'broken' }), 'receive')],
  'sold from the broken goods': [putAside, (s, w, lot) => sell(s, 2, lot)],
  'a sale of broken goods cancelled': [async (s, w) => sell(s, 2, await putAside(s, w)), async (s, w, sale) => ok(await s.cancel(sale), 'cancel')],
  'a cancelled sale of broken goods brought back': [async (s, w) => { const sale = await sell(s, 2, await putAside(s, w)); ok(await s.cancel(sale), 'cancel'); return sale }, async (s, w, sale) => ok(await s.bringBack(sale), 'bring back')],
  'a unit of the broken goods given back': [async (s, w) => sell(s, 2, await putAside(s, w)), (s, w, sale) => giveBack(s, w, sale, 1, { stock_action: 'restock' })],
  'moved to the Warehouse': [null, async (s) => ok(await s.transfer({ product: CREAM, from: SHOP, to: STORE, quantity: 3, batch: 1051 }), 'transfer')],
  'removed by hand': [null, async (s) => ok(await remove(s), 'remove')],
  'removed by hand and reverted': [null, async (s, w) => { ok(await remove(s), 'remove'); ok(await s.revertMovement(w.row('SELECT MAX(id) AS id FROM inventory_movements').id), 'revert') }],
  'set by hand': [null, async (s) => ok(await s.setLot(CREAM, SHOP, 1051, 7), 'set')],
  'merged with its double, stock moved': [(s, w) => double(w), merge('merge'), 17],
  'merged with its double, stock removed': [(s, w) => double(w), merge('write_off')],
}
for (const [name, choice] of Object.entries(RETURNS)) {
  const back = (s, w, sale) => giveBack(s, w, sale, 2, choice)
  const returned = async (s, w) => back(s, w, await sell(s, 4))
  const to = (from, next) => async (s, w, id) => { ok(await s.returnStatus(id, from, next), next); return id }
  cases[`given back, ${name}`] = [(s) => sell(s, 4), back]
  cases[`given back, ${name}, and the return cancelled`] = [returned, to('completed', 'cancelled')]
  cases[`given back, ${name}, cancelled and brought back`] = [async (s, w) => to('completed', 'cancelled')(s, w, await returned(s, w)), to('cancelled', 'completed')]
}

const named = {}
for (const [name, [before, act, shelf]] of Object.entries(cases)) {
  named[name] = async (s, w) => {
    s.as = 'admin'
    const made = before ? await before(s, w) : undefined
    w.exec(`UPDATE inventory_movements SET created_at='${day(2)} 03:00:00' WHERE date(created_at,'+7 hours')='${day(0)}'`)
    const yesterday = shelf ?? s.stock(CREAM, SHOP)
    await act(s, w, made)
    const now = s.stock(CREAM, SHOP)
    const entries = [{ date: day(1), productId: CREAM, branchId: SHOP, count: yesterday }]
    const seen = ok(await s.call('POST', '/api/inventory/dated-stock-count/preview', { entries }), 'preview')
    ok(await s.call('POST', '/api/inventory/dated-stock-count/apply', { entries, confirm_zero_key: seen.stock.zero.key }), 'apply')
    assert.equal(s.stock(CREAM, SHOP), now, `${yesterday} lay there yesterday and were counted`)
    s.assertLedgers(name)
  }
}
runImportCases(named).then(() => console.log('PASS exact import, a count of yesterday and what moved since'), (error) => { console.error(error); process.exitCode = 1 })
