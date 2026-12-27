'use strict'
// Dates in a file (exact shop, the real requests): the file proves which number is the day, or the row is refused in words;
// a date is never read one way in silence, and never stored as a text the till cannot read.
const { runImportCases, assert } = require('./harness/exact-import.cjs')

const SALES = 'receipt_number,sale_date,branch,name,barcode,quantity,unit_price_usd,sale_status,payment_method'
const sales = (...dates) => ({ type: 'sales', policy: { source: 'sales_modal' }, csv: `${SALES}\n${dates.map((date, index) => `OLD-${index + 1},${date},Shop,Night Cream,8850000105,1,21.99,completed,Cash`).join('\n')}\n` })
const products = (rows, policy = { import_mode: 'merge' }) => ({ type: 'products', policy, csv: `name,barcode,selling_price_usd,expiry_date,discount_enabled,discount_type,discount_percent,discount_starts_at,discount_ends_at\n${rows.join('\n')}\n` })
const made = (name, dates) => `${name.split('|')[0]},${name.split('|')[1]},5,${dates}`
const soldAt = (w) => w.rows("SELECT legacy_receipt_number AS nr, datetime(created_at,'+7 hours') AS at FROM sales WHERE legacy_receipt_number LIKE 'OLD-%' ORDER BY 1").map((row) => [row.nr, row.at])
const dates = (w, name) => { const row = w.row('SELECT expiry_date AS expiry, discount_starts_at AS starts, discount_ends_at AS ends FROM products WHERE name=?', name); return row && [row.expiry, row.starts, row.ends] }
const refused = (rows) => rows.filter((row) => row.action === 'error').map((row) => [row.line, row.code, row.params])

runImportCases({
  async 'sales: one date after the 12th proves the order for the whole file'(s, w) {
    await s.imports.run(sales('25/12/2026', '03/04/2026', '05/05/2026 14:30'))
    assert.deepEqual(soldAt(w), [['OLD-1', '2026-12-25 00:00:00'], ['OLD-2', '2026-04-03 00:00:00'], ['OLD-3', '2026-05-05 14:30:00']])
  },
  async 'sales: month first when the file proves that'(s, w) {
    const done = await s.imports.run(sales('12/25/2026 09:15', '03/04/2026'))
    assert.deepEqual([done.job.status, done.applied.map((row) => row.message).filter(Boolean)], ['completed', []])
    assert.deepEqual(soldAt(w), [['OLD-1', '2026-12-25 09:15:00'], ['OLD-2', '2026-03-04 00:00:00']])
  },
  async 'sales: nothing proves the order, or the file proves both: the unclear rows are refused with both dates, the clear ones go on'(s, w) {
    const both = { value: '03/04/2026', first: '2026-04-03', second: '2026-03-04' }
    for (const [file, lines, sold] of [
      [sales('03/04/2026', '2026-04-05', '06/06/2026'), [2], ['OLD-2', 'OLD-3']],
      [sales('25/12/2026', '03/04/2026', '12/25/2026'), [3], ['OLD-1', 'OLD-3']],
    ]) {
      const done = await s.imports.run(file)
      assert.deepEqual(refused(done.rows), lines.map((line) => [line, 'import_date_unclear', both]))
      assert.match(done.rows.find((row) => row.action === 'error').message, /"03\/04\/2026" can be 2026-04-03 or 2026-03-04\. Write it as year-month-day\./)
      assert.deepEqual(soldAt(w).map(([nr]) => nr), sold)
      w.exec("UPDATE sales SET legacy_receipt_number='DONE-'||id WHERE legacy_receipt_number LIKE 'OLD-%'")
    }
  },
  async 'products: expiry and discount days are stored as dates, and a cell that is no date refuses the row'(s, w) {
    const done = await s.imports.run(products([
      made('Rose Mist|8850000901', '31/12/2027,1,percent,10,01/12/2026,31/12/2026'),
      made('Rose Milk|8850000902', '2029,,,,,'),
      made('Rose Soap|8850000903', '2027-06-30,1,percent,10,2026-12-01T08:00,2026-12-31T23:59'),
      made('Rose Oil|8850000904', '31/02/2027,,,,,'),
      made('Rose Gel|8850000905', ',1,percent,10,soon,'),
    ]))
    assert.deepEqual(dates(w, 'Rose Mist'), ['2027-12-31', '2026-12-01', '2026-12-31'])
    assert.deepEqual(dates(w, 'Rose Soap'), ['2027-06-30', '2026-12-01T08:00', '2026-12-31T23:59'])
    assert.deepEqual(refused(done.rows), [[3, 'import_date_unreadable', { value: '2029' }], [5, 'import_date_unreadable', { value: '31/02/2027' }], [6, 'import_date_unreadable', { value: 'soon' }]])
    assert.deepEqual([dates(w, 'Rose Milk'), dates(w, 'Rose Oil'), dates(w, 'Rose Gel')], [undefined, undefined, undefined])
  },
  async 'products: an unclear date is refused; what a known product already holds is no question'(s, w) {
    w.exec("UPDATE products SET expiry_date='2029', discount_ends_at='31/12/2026' WHERE id=105")
    const back = await s.imports.run({ ...products([]), csv: 'name,barcode,expiry_date,discount_ends_at,description\nNight Cream,8850000105,2029,31/12/2026,new text\n', policy: { import_mode: 'override_replace' } })
    assert.deepEqual(refused(back.rows), [], 'the same text comes back from an export')
    const held = w.row('SELECT expiry_date AS expiry, discount_ends_at AS ends, description FROM products WHERE id=105')
    assert.deepEqual([held.expiry, held.ends, held.description], ['2029', '31/12/2026', 'new text'])
    const unclear = await s.imports.run(products([made('Rose Mist|8850000901', '05/01/2027,,,,,')]))
    assert.deepEqual(refused(unclear.rows), [[2, 'import_date_unclear', { value: '05/01/2027', first: '2027-01-05', second: '2027-05-01' }]])
  },
  async 'inventory file: the day and the clock of the shop; a date nobody can read is refused, never today'(s, w) {
    const head = 'sku,branch,quantity,unit_cost_usd,supplier,date'
    const done = await s.imports.run({ type: 'inventory', policy: { inventory_action: 'add' }, csv: `${head}\n${[
      'SKU-102,Shop,1,2.05,Supplier One,2026-11-05', 'SKU-103,Shop,1,1.4,Supplier One,2026-11-05 20:30', 'SKU-104,Shop,1,0.12,Supplier One,25/11/2026',
      'SKU-105,Shop,1,9,Supplier One,03/04/2026', 'SKU-106,Shop,1,0.4,Supplier One,last week', 'SKU-102,Warehouse,1,2.05,Supplier One,2026-11-05 25:00',
    ].join('\n')}\n` })
    const received = (id) => w.row("SELECT datetime(created_at,'+7 hours') AS at, (SELECT substr(received_at,1,10) FROM product_batches WHERE id=batch_id) AS day FROM inventory_movements WHERE product_id=? ORDER BY id DESC LIMIT 1", id)
    assert.deepEqual([102, 103, 104].map((id) => { const row = received(id); return [row.at, row.day] }), [['2026-11-05 07:00:00', '2026-11-05'], ['2026-11-05 20:30:00', '2026-11-05'], ['2026-11-25 07:00:00', '2026-11-25']])
    assert.equal(received(105).day, '2026-04-03', 'the 25th of November proves the order of the file')
    assert.deepEqual(refused(done.rows).map(([line, code]) => [line, code]), [[6, 'import_date_unreadable'], [7, 'import_date_unreadable']])
    const unclear = await s.imports.run({ type: 'inventory', policy: { inventory_action: 'add' }, csv: `${head}\nSKU-105,Shop,1,9,Supplier One,03/04/2026\n` })
    assert.deepEqual(refused(unclear.rows).map(([line, code]) => [line, code]), [[2, 'import_date_unclear']])
  },
}).then(() => console.log('PASS exact import, dates'), (error) => { console.error(error); process.exitCode = 1 })
