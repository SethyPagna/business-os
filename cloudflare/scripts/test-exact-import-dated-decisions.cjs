'use strict'
// The choices of a dated stock count (exact shop, the requests of its window): a price and a new product take the same rights
// as the product window.
const { runImportCases, assert } = require('./harness/exact-import.cjs')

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
