'use strict'
// The choices of a dated stock count (exact shop, the requests of its window): a new product is made once, however many rows
// name it and however often the choices are sent; a price and a new product take the same rights as the product window.
const { runImportCases, assert, SHOP, STORE } = require('./harness/exact-import.cjs')

const HEAD = { date: '2026-12-20', branchName: 'Shop' }
const NEW = { ...HEAD, productName: 'Rose Mist', barcode: '8850000999' }
const resolve = async (s, rows, as = 'admin') => {
  const answer = await s.call('POST', '/api/inventory/dated-stock-count/resolve', { rows: rows.map((row, index) => ({ rowNumber: index + 2, ...row })) }, { as })
  assert.equal(answer.status, 200, JSON.stringify(answer.json))
  return { resolved: answer.json.resolved, unresolved: answer.json.unresolved }
}
const decide = (s, found, decisions, as = 'admin') => s.call('POST', '/api/inventory/dated-stock-count/resolve/apply-decisions', { ...found, decisions }, { as })
const made = (w, name = 'Rose Mist') => w.rows('SELECT id, barcode, selling_price_usd AS price FROM products WHERE name=? AND is_active=1 ORDER BY id', name)
const createAll = (...lines) => lines.map((rowNumber) => ({ rowNumber, action: 'create_new' }))
const price = (w, id) => w.row('SELECT selling_price_usd AS price FROM products WHERE id=?', id).price
const RIGHTS = { inventory: true, 'inventory:adjust': true, 'inventory:stock_count': true, products: true, branches: true }

runImportCases({
  async 'one new product on a row for each branch: one product, also when the choices are sent again'(s, w) {
    const found = await resolve(s, [{ ...NEW, count: 6, sellingPriceUsd: 7.5 }, { ...NEW, branchName: 'Warehouse', count: 4 }])
    const first = await decide(s, found, createAll(2, 3))
    assert.equal(first.status, 200, JSON.stringify(first.json))
    assert.deepEqual([made(w).length, first.json.productsCreated.length, new Set(first.json.resolved.map((row) => row.productId)).size], [1, 1, 1])
    const again = await decide(s, found, createAll(2, 3))
    assert.deepEqual([made(w).length, again.json.productsCreated.length, again.json.resolved], [1, 0, first.json.resolved])
    const entries = again.json.resolved.map(({ date, productId, branchId, count }) => ({ date, productId, branchId, count }))
    const applied = await s.call('POST', '/api/inventory/dated-stock-count/apply', { entries })
    assert.equal(applied.status, 200, JSON.stringify(applied.json))
    const id = made(w)[0].id
    assert.deepEqual([s.stock(id, SHOP), s.stock(id, STORE), made(w)[0].price], [6, 4, 7.5])
    s.assertLedgers('created once')
  },
  async 'two people send the same new product at once: one product'(s, w) {
    const found = await resolve(s, [{ ...NEW, count: 6 }])
    const answers = await Promise.all([decide(s, found, createAll(2)), decide(s, found, createAll(2))])
    assert.deepEqual(answers.map((answer) => answer.status), [200, 200])
    assert.deepEqual([made(w).length, new Set(answers.map((answer) => answer.json.resolved[0].productId)).size], [1, 1])
  },
  async 'the same name with another barcode is another product; without a barcode the SKU tells them apart'(s, w) {
    const found = await resolve(s, [{ ...NEW, count: 1 }, { ...NEW, barcode: '8850000998', count: 2 },
      { ...HEAD, productName: 'Plain Tin', sku: 'TIN-S', count: 3 }, { ...HEAD, productName: 'Plain Tin', sku: 'TIN-L', count: 4 }])
    const answer = await decide(s, found, createAll(2, 3, 4, 5))
    assert.deepEqual([made(w).length, made(w, 'Plain Tin').length, answer.json.errors], [2, 2, []])
  },
  async 'two counts of one product at one branch on one day: the first stands, the second row is named'(s) {
    const found = await resolve(s, [{ ...NEW, count: 6 }, { ...NEW, count: 9 }, { ...HEAD, productName: 'Oat Soap', barcode: '8850000104', count: 50 }, { ...HEAD, productName: 'Oat Soap', barcode: '8850000104', count: 50 }])
    const answer = await decide(s, found, createAll(2, 3))
    assert.deepEqual(answer.json.resolved.map((row) => [row.rowNumber, row.count]).sort(), [[2, 6], [4, 50]])
    assert.deepEqual(answer.json.errors, [{ rowNumber: 3, error: 'Row 2 already counts this product at Shop. Keep one count per product and branch.' }])
  },
  async 'a price or a new product without the right: refused with the rows, nothing is written'(s, w) {
    const found = await resolve(s, [{ ...NEW, count: 6 }, { ...HEAD, productName: 'Night Cream', barcode: '8850000105', count: 10, sellingPriceUsd: 1 }], 'counter')
    const before = w.row('SELECT COUNT(*) AS n FROM products').n
    const raise = [{ rowNumber: 3, action: 'skip', priceResolution: 'apply_new' }]
    const priced = await decide(s, found, raise, 'counter')
    assert.deepEqual([priced.status, priced.json.code, priced.json.params], [403, 'product_price_edit_required', { row_numbers: '3' }], JSON.stringify(priced.json))
    const added = await decide(s, found, createAll(2), 'counter')
    assert.deepEqual([added.status, added.json.code, added.json.params], [403, 'import_product_add_required', { row_numbers: '2' }], JSON.stringify(added.json))
    // A request may not carry the choice as the server's own suggestion.
    const forged = { ...found, resolved: found.resolved.map((row) => ({ ...row, priceConflict: { ...row.priceConflict, suggestedResolution: 'apply_new' } })) }
    assert.equal((await decide(s, forged, [{ rowNumber: 2, action: 'skip' }], 'counter')).status, 200)
    assert.deepEqual([price(w, 105), w.row('SELECT COUNT(*) AS n FROM products').n], [21.99, before])
  },
  async 'with the right: the price is changed and the history says from what to what; a price below zero is refused'(s, w) {
    const found = await resolve(s, [{ ...HEAD, productName: 'Night Cream', barcode: '8850000105', count: 10, sellingPriceUsd: 19.5 }])
    const raise = [{ rowNumber: 2, action: 'skip', priceResolution: 'apply_new' }]
    assert.equal((await decide(s, found, raise)).status, 200)
    assert.equal(price(w, 105), 19.5)
    const line = w.row("SELECT old_value, new_value FROM audit_logs WHERE action='update' AND entity='product' AND entity_id=105 ORDER BY id DESC LIMIT 1")
    assert.ok(line && /21\.99/.test(line.old_value) && /19\.5/.test(line.new_value), JSON.stringify(line ?? w.rows('SELECT action, entity, entity_id, table_name, old_value FROM audit_logs ORDER BY id DESC LIMIT 5')))
    const below = structuredClone(found)
    below.resolved[0].priceConflict.importedUsd = -5
    const refused = await decide(s, below, raise)
    assert.deepEqual([refused.json.resolved, refused.json.errors.map((row) => row.rowNumber), price(w, 105)], [[], [2], 19.5])
    const created = await resolve(s, [{ ...NEW, count: 6 }])
    created.unresolved[0].raw.sellingPriceUsd = -5
    const none = await decide(s, created, createAll(2))
    assert.deepEqual([made(w).length, none.json.errors.map((row) => row.rowNumber)], [0, [2]])
  },
}, { accounts: { counter: { permissions: { ...RIGHTS, 'products:price': false, 'products:add': false, 'products:edit': false } } } })
  .then(() => console.log('PASS exact import, the choices of a dated count'), (error) => { console.error(error); process.exitCode = 1 })
