'use strict'
// An empty or unreadable quantity in an import file is never a count (exact shop, the real requests of the import windows).
// Products, stock files, stock sheets, sales and dated counts: empty = the stock stays, no number = the row is refused by its
// line before anything is written, a typed 0 = 0. Night Cream (105) starts with 12 in the shop, Clay Mask (103) with 40.
const { runImportCases, SHOP, STORE, assert } = require('./harness/exact-import.cjs')

const today = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10)
const inventory = (action, csv) => ({ type: 'inventory', policy: { source: 'inventory_modal', inventory_action: action }, csv })
const products = (csv, policy = {}) => ({ type: 'products', policy: { source: 'products_modal', import_mode: 'merge', ...policy }, csv })
const code = (rows, line) => rows.find((row) => row.line === line)?.code ?? null
const product = (w, id) => ({ ...w.row('SELECT selling_price_usd, wholesale_price_usd, cost_price_usd, low_stock_threshold, out_of_stock_threshold, expiry_alert_days, discount_enabled, discount_percent FROM products WHERE id=?', id) })

runImportCases({
  async 'products: no stock column, and an empty stock cell, leave the stock alone'(s, w) {
    const before = s.stockPicture()
    const noColumn = await s.imports.run(products('name,barcode,selling_price_usd,branch\nNight Cream,8850000105,23,Shop\n'))
    assert.equal(noColumn.job.status, 'completed')
    assert.equal(s.stockPicture(), before, 'a price file moves no stock')
    await s.imports.run(products('name,barcode,selling_price_usd,stock_quantity,branch\nNight Cream,8850000105,24,,Shop\n'))
    assert.equal(s.stockPicture(), before, 'an empty stock cell moves no stock')
    assert.equal(product(w, 105).selling_price_usd, 24, 'the price of the row is still taken')
    assert.equal(w.row('SELECT COUNT(*) n FROM inventory_movements').n, 0)
    s.assertLedgers('price file')
  },
  async 'products: text, a negative and an unproven comma refuse the row by its line; the others are saved'(s, w) {
    const before = s.stockPicture()
    const done = await s.imports.run(products(['name,barcode,selling_price_usd,stock_quantity,branch', 'Night Cream,8850000105,30,abc,Shop', 'Clay Mask,8850000103,30,-4,Shop',
      'Oat Soap,8850000104,30,"1,200",Shop', 'Lip Tint,8850000106,2,,Shop', 'Brand New,8850000999,3,twelve,Shop'].join('\n')))
    assert.deepEqual([2, 3, 4, 5, 6].map((line) => code(done.rows, line)), ['import_quantity_unreadable', 'import_quantity_negative', 'import_quantity_unreadable', null, 'import_quantity_unreadable'])
    assert.equal(done.rows[0].message, 'Quantity "abc" is not a clear number. Type digits only, for example 1200.')
    assert.equal(done.job.status, 'completed_with_errors')
    assert.equal(s.stockPicture(), before, 'no refused row wrote stock')
    assert.equal(product(w, 105).selling_price_usd, 21.99, 'a refused row writes nothing at all')
    assert.equal(w.row("SELECT COUNT(*) n FROM products WHERE name='Brand New'").n, 0, 'nor does it make a product with 0')
    s.assertLedgers('refused rows')
  },
  async 'products: a column that proves its thousands comma is read'(s) {
    const id = await s.imports.prepare(products(['name,barcode,selling_price_usd,stock_quantity,branch', 'New One,8850000901,3,"1,200",Shop', 'New Two,8850000902,3,"1,234,567",Shop'].join('\n')))
    assert.deepEqual(s.imports.rowsOf(id, 'analyze').map((row) => [row.action, row.data.stock_quantity]), [['create', 1200], ['create', 1234567]])
  },
  async 'products: an empty price, limit or discount cell keeps what the product has'(s, w) {
    w.exec("UPDATE products SET low_stock_threshold=3, out_of_stock_threshold=1, expiry_alert_days=60, wholesale_price_usd=18, discount_enabled=1, discount_type='percent', discount_percent=15 WHERE id=105")
    const before = product(w, 105)
    for (const policy of [{}, { import_mode: 'replace_all' }]) {
      await s.imports.run(products('name,barcode,selling_price_usd,wholesale_price_usd,cost_price_usd,low_stock_threshold,discount_percent,description\nNight Cream,8850000105,,,,,,Soft\n', policy))
      assert.deepEqual(product(w, 105), before, `${policy.import_mode || 'add'}: nothing became 0 or a default`)
    }
    const bad = await s.imports.run(products('name,barcode,selling_price_usd,low_stock_threshold\nNight Cream,8850000105,ask Dara,5\nClay Mask,8850000103,4,few\n'))
    assert.deepEqual(bad.rows.map((row) => [row.code, row.params]), [['import_number_unreadable', { column: 'selling_price_usd', value: 'ask Dara' }], ['import_number_unreadable', { column: 'low_stock_threshold', value: 'few' }]])
    assert.equal(product(w, 105).selling_price_usd, 21.99)
  },
  async 'stock file, set exact count: empty cell, no column and text never set 0'(s, w) {
    const start = s.stock(105, SHOP)
    const blank = await s.imports.run(inventory('set', 'sku,name,quantity,branch_name\nSKU-105,Night Cream,,Shop\nSKU-103,Clay Mask,39,Shop\n'))
    assert.deepEqual(blank.rows.map((row) => [row.action, row.code]), [['skip', 'import_quantity_blank'], ['create', null]])
    assert.equal(s.stock(105, SHOP), start)
    assert.equal(s.stock(103, SHOP), 39)
    const header = await s.imports.run(inventory('set', 'sku,name,qty,branch_name\nSKU-105,Night Cream,11,Shop\n'))
    assert.deepEqual(header.rows.map((row) => row.code), ['import_quantity_blank'], 'a file with no quantity column counts nothing')
    const text = await s.imports.run(inventory('set', 'sku,name,quantity,branch_name\nSKU-105,Night Cream,12 pcs,Shop\nSKU-103,Clay Mask,"1,200",Shop\nSKU-104,Oat Soap,-1,Shop\n'))
    assert.deepEqual(text.rows.map((row) => row.code), ['import_quantity_unreadable', 'import_quantity_unreadable', 'import_quantity_negative'])
    assert.equal(s.stock(105, SHOP), start)
    for (const action of ['add', 'remove']) {
      const row = (await s.imports.run(inventory(action, 'sku,name,quantity,branch_name\nSKU-105,Night Cream,,Shop\n'))).rows[0]
      assert.equal(row.code, 'import_quantity_blank', action)
    }
    s.assertLedgers('set exact count')
    void w
  },
  async 'stock file: a typed 0 is 0, by hand and by file alike'(s) {
    await s.imports.run(inventory('set', 'sku,name,quantity,branch_name\nSKU-105,Night Cream,0,Shop\n'))
    assert.equal(s.stock(105, SHOP), 0)
    assert.equal(s.stock(105, STORE), 12, 'the other branch keeps its stock')
    const byFile = s.stockPicture()
    s.assertLedgers('typed 0')
    s.zeroByFile = byFile
  },
  async 'stock file: the same 0 set by hand'(s) {
    const answer = await s.setLot(105, SHOP, 1051, 0)
    assert.equal(answer.status, 200, JSON.stringify(answer.json))
    if (s.zeroByFile) assert.equal(s.stockPicture(), s.zeroByFile, 'by hand and by file end in the same stock')
  },
  async 'stock sheet: a cell that is no number refuses the row'(s) {
    const before = s.stockPicture()
    const id = await s.imports.prepare({ type: 'stock_actions', policy: { source: 'stock_action_modal', stock_action_mode: 'reconcile', auto_approve: true },
      csv: `date,name,barcode,action,shop,warehouse,store\n${today},Night Cream,8850000105,,12 or 13,,\n${today},Clay Mask,8850000103,,,"1,20",\n${today},Oat Soap,8850000104,,,,\n` })
    const rows = s.imports.rowsOf(id, 'analyze')
    assert.deepEqual(rows.map((row) => row.action), ['error', 'error', 'error'])
    assert.match(rows[0].message, /^Quantity "12 or 13" is not a clear number\./)
    assert.match(rows[1].message, /^Quantity "1,20" is not a clear number\./)
    assert.equal(s.stockPicture(), before)
  },
  async 'dated count: an empty cell is no count, text is refused, on every road'(s) {
    const before = s.stockPicture()
    const row = (rowNumber, sku, count, extra = {}) => ({ rowNumber, date: today, branchName: 'Shop', sku, count, ...extra })
    const seen = await s.call('POST', '/api/inventory/dated-stock-count/resolve', { rows: [row(2, 'SKU-105', ''), row(3, 'SKU-103', '1,200'), row(4, 'SKU-104', 'some'), row(5, 'SKU-106', '-2'), row(6, 'SKU-101', '55', { sellingPriceUsd: 'ask' }), row(7, 'SKU-102', '0')] })
    assert.equal(seen.status, 200, JSON.stringify(seen.json))
    assert.deepEqual(seen.json.unresolved.map((entry) => [entry.rowNumber, entry.reason]), [[2, 'blank_count'], [3, 'invalid_count'], [4, 'invalid_count'], [5, 'invalid_count'], [6, 'invalid_price']])
    assert.deepEqual(seen.json.resolved.map((entry) => [entry.rowNumber, entry.count]), [[7, 0]], 'a typed 0 is a count of 0')
    const decided = await s.call('POST', '/api/inventory/dated-stock-count/resolve/apply-decisions', { resolved: [], unresolved: seen.json.unresolved, decisions: [] })
    assert.deepEqual(decided.json.skipped, [{ rowNumber: 2 }], 'an empty cell asks for nothing')
    assert.deepEqual(decided.json.errors.map((entry) => entry.rowNumber), [3, 4, 5, 6])
    for (const count of ['', null, undefined, ' ', 'abc', '1,200', -1]) for (const road of ['preview', 'apply']) {
      const answer = await s.call('POST', `/api/inventory/dated-stock-count/${road}`, { entries: [{ date: today, productId: 105, branchId: SHOP, count }] })
      assert.equal(answer.status, 400, `${road} ${JSON.stringify(count)}: ${JSON.stringify(answer.json)}`)
    }
    assert.equal(s.stockPicture(), before)
  },
  async 'sales file: riel in millions is read, and an amount that cannot be read refuses its receipt instead of counting as 0'(s, w) {
    const columns = ['unit_price_usd', 'unit_price_khr', 'exchange_rate', 'discount_usd', 'discount_khr', 'tax_usd', 'membership_discount_usd', 'membership_discount_khr', 'membership_points_redeemed', 'amount_paid_usd', 'amount_paid_khr',
      'delivery_fee_usd', 'delivery_fee_khr', 'base_price_usd', 'base_price_khr', 'cost_price_usd', 'cost_price_khr', 'product_discount_usd', 'product_discount_khr', 'manual_discount_value', 'manual_discount_usd', 'manual_discount_khr']
    const quote = (value) => (/,/.test(value) ? `"${value}"` : value)
    const file = (rows) => `receipt_number,sale_date,branch,name,barcode,quantity,sale_status,payment_method,is_delivery,${columns.join(',')}\n${rows.map((cells, index) => `OLD-${index},2026-10-01,Shop,Night Cream,8850000105,1,completed,Cash,yes,${columns.map((column) => quote(cells[column] ?? '')).join(',')}`).join('\n')}\n`
    const big = { unit_price_usd: '312.5', unit_price_khr: '1,250,000', exchange_rate: '4,000', amount_paid_usd: '0', amount_paid_khr: '1,250,000 ៛', discount_usd: '', delivery_fee_khr: '1,000,000' }
    const wrong = columns.flatMap((column) => ['none', '-5'].map((value) => ({ column, value })))
    const id = await s.imports.prepare({ type: 'sales', policy: { source: 'sales_modal' }, csv: file([big, ...wrong.map(({ column, value }) => ({ unit_price_usd: '20', [column]: value }))]) })
    const rows = s.imports.rowsOf(id, 'analyze')
    assert.deepEqual(rows.slice(1).map((row) => row.message), wrong.map(({ column, value }, index) => `Row ${index + 3}: ${column}: "${value}" is not a clear number from 0 up. Correct it or leave the cell empty.`))
    assert.equal(rows[0].action, 'create', rows[0].message)
    await s.imports.approve(id, { confirm_errors: true })
    const sales = w.rows('SELECT exchange_rate, amount_paid_usd, amount_paid_khr, delivery_fee_khr FROM sales')
    assert.deepEqual(sales.map((row) => ({ ...row })), [{ exchange_rate: 4000, amount_paid_usd: 0, amount_paid_khr: 1250000, delivery_fee_khr: 1000000 }])
    assert.equal(w.row('SELECT applied_price_khr AS khr FROM sale_items').khr, 1250000)
  },
  async 'sales file: an empty quantity is not one sold piece, and an unreadable price is not 0'(s, w) {
    const head = 'receipt_number,sale_date,branch,name,barcode,quantity,unit_price_usd,sale_status,payment_method\n'
    const id = await s.imports.prepare({ type: 'sales', policy: { source: 'sales_modal' }, csv: `${head}OLD-1,2026-10-01,Shop,Night Cream,8850000105,,21.99,completed,Cash\nOLD-2,2026-10-01,Shop,Night Cream,8850000105,2,free,completed,Cash\nOLD-3,2026-10-01,Shop,Night Cream,8850000105,2,20,completed,Cash\n` })
    const rows = s.imports.rowsOf(id, 'analyze')
    assert.deepEqual(rows.map((row) => row.action), ['error', 'error', 'create'], JSON.stringify(rows.map((row) => row.message)))
    assert.equal(rows[0].message, 'Row 2: the quantity is empty. Type how many were sold.')
    assert.match(rows[1].message, /^Row 3: unit_price_usd: "free" is not a clear number from 0 up\./)
    void w
  },
}).then(() => console.log('PASS exact import quantities'), (error) => { console.error(error); process.exitCode = 1 })
