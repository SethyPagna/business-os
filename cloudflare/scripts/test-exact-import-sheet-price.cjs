'use strict'
// The prices of a stock sheet (exact shop, the real requests): a sheet may raise the price of a product it adds to. That takes
// the same right as the product window, and what is written is what the file says, never a figure read earlier.
const { runImportCases, assert, SHOP } = require('./harness/exact-import.cjs')

const HEAD = 'date,name,barcode,action,shop,selling_price,wholesale_price,cost_price,supplier'
const sheet = (rows, more = {}) => ({ type: 'stock_actions', policy: { source: 'stock_action_modal', stock_action_mode: 'direct' }, csv: `${HEAD}\n${rows.join('\n')}\n`, ...more })
const add = (product, prices, units = 1) => `12/20/2026,${product},add,${units},${prices},2,Supplier One`
const CREAM = 'Night Cream,8850000105', TINT = 'Lip Tint,8850000106', MINT = 'Mint Balm,8850000102'
const price = (w, id) => { const row = w.row('SELECT selling_price_usd AS selling, wholesale_price_usd AS wholesale FROM products WHERE id=?', id); return [row.selling, row.wholesale] }
const confirm = { confirm_stock_actions: true }
const RIGHTS = { products: true, inventory: true, sales: true, branches: true, 'inventory:adjust': true, 'products:add': true, product_cost_view: true, product_cost_edit: true }

runImportCases({
  async 'a higher price without the price right: the import is refused, the rows are named, nothing is written'(s, w) {
    const before = s.stockPicture()
    const id = await s.imports.prepare(sheet([add(CREAM, '99,'), add(MINT, '4.75,'), add(TINT, '1.05,0.99')], { as: 'stocker' }))
    const answer = await s.imports.approve(id, confirm, 'stocker')
    assert.deepEqual([answer.status, answer.json.code, answer.json.params], [403, 'product_price_edit_required', { row_numbers: '2, 4' }], JSON.stringify(answer.json))
    assert.deepEqual([price(w, 105), price(w, 106)[1], s.stockPicture()], [[21.99, price(w, 105)[1]], 0.95, before])
    assert.equal(s.imports.jobRow(id).status, 'awaiting_review', 'somebody with the right can still confirm it')
    assert.equal((await s.imports.approve(id, confirm)).status, 200)
    assert.deepEqual([price(w, 105)[0], price(w, 106)[1], s.stock(105, SHOP)], [99, 0.99, 13])
  },
  async 'the right taken away after the approval: nothing is written, also not by the retry'(s, w) {
    const id = await s.imports.prepare(sheet([add(CREAM, '99,')], { as: 'pricer' }))
    const answer = await s.call('POST', `/api/import-jobs/${id}/approve`, confirm, { as: 'pricer' })
    assert.equal(answer.status, 200, JSON.stringify(answer.json))
    w.exec("UPDATE roles SET permissions=json_set(permissions,'$.\"products:price\"',json('false')) WHERE code='r_pricer'")
    await s.imports.drain()
    assert.deepEqual([price(w, 105)[0], s.stock(105, SHOP), s.imports.jobRow(id).status], [21.99, 12, 'failed'])
    // A retry reads the file again and waits for a yes, or is refused at once; either way the price needs the right.
    const retried = await s.call('POST', `/api/import-jobs/${id}/retry`, {}, { as: 'stocker' })
    await s.imports.drain()
    const answer2 = retried.status === 403 ? retried : await s.imports.approve(id, confirm, 'stocker')
    assert.deepEqual([answer2.status, answer2.json.code], [403, 'product_price_edit_required'], JSON.stringify(answer2.json))
    assert.deepEqual([price(w, 105)[0], s.stock(105, SHOP)], [21.99, 12])
  },
  async 'no price, the same price, a lower price or a new product: no price right is needed'(s, w) {
    const before = [price(w, 105), price(w, 102), price(w, 106)]
    const done = await s.imports.run(sheet([add(CREAM, ','), add(MINT, '4.75,'), add(TINT, '0.5,0.5'), add('Rose Mist,8850000999', '7.5,6')], { as: 'stocker' }), confirm)
    assert.equal(done.job.status, 'completed', JSON.stringify(done.applied.map((row) => row.message)))
    assert.deepEqual([price(w, 105), price(w, 102), price(w, 106)], before)
    const made = w.row("SELECT id FROM products WHERE barcode='8850000999'").id
    assert.deepEqual([price(w, made), s.stock(made, SHOP), s.stock(105, SHOP)], [[7.5, 6], 1, 13])
    s.assertLedgers('no price right')
  },
  async 'a price lowered between looking and writing stays lowered when the file gives none'(s, w) {
    const id = await s.imports.prepare(sheet([add(CREAM, ','), add(TINT, '1.5,')]))
    w.exec('UPDATE products SET selling_price_usd=18 WHERE id=105')
    assert.equal((await s.imports.approve(id, confirm)).status, 200)
    assert.deepEqual([price(w, 105)[0], price(w, 106)[0], s.stock(105, SHOP)], [18, 1.5, 13])
  },
}, { accounts: { stocker: { permissions: { ...RIGHTS, 'products:price': false } }, pricer: { permissions: { ...RIGHTS, 'products:price': true } } } })
  .then(() => console.log('PASS exact import, the prices of a stock sheet'), (error) => { console.error(error); process.exitCode = 1 })
