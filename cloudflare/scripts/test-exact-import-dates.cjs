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
const CREATED = ['created_date', 'created_at', 'created', 'join_date', 'date_joined']
const guests = (type, column, cells) => ({ type, policy: { source: 'contacts_modal', conflictMode: 'merge', fieldRules: {} }, csv: `name,phone,${column}\n${cells.map((cell, index) => `Guest ${index + 1},012 800 00${index + 1},${cell}`).join('\n')}\n` })
const delivery = (rows) => ({ type: 'products', policy: { import_mode: 'merge' }, csv: `name,barcode,stock_quantity,batch(dd/mm/yyyy),selling_price_usd,cost_price_usd,supplier,branch\n${rows.map((row) => `${row},9,2,Supplier One,Shop`).join('\n')}\n` })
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
  async 'products: new goods take their expiry from their own row, and only from a cell that is a date'(s, w) {
    const file = (rows) => ({ type: 'products', policy: { import_mode: 'merge' }, csv: `name,barcode,stock_quantity,expiry_date,selling_price_usd,cost_price_usd,supplier,branch,_field_rules\n${rows.map(([product, cell, rules = '']) => `${product},5,${cell},9,2,Supplier One,Shop,${rules}`).join('\n')}\n` })
    const CREAM = 'Night Cream,8850000105', keep = '"{""expiry_date"":""keep_existing""}"'
    for (const [stored, cell, lot, kept, rules] of [
      ['2029', '2029', null, '2029'], ['31/02/2029', '31/02/2029', null, '31/02/2029'], ['2029', '', null, '2029'],
      ['2027-01-31', '', null, '2027-01-31'], ['2029', '2028-06-30', '2028-06-30', '2028-06-30'], ['2029', '25/06/2028', '2028-06-25', '2029', keep],
    ]) {
      const label = `${stored} is stored, the file says "${cell}"${rules ? ', the stored value is kept' : ''}`
      w.exec('SAVEPOINT one')
      w.exec(`UPDATE products SET expiry_date='${stored}' WHERE id=105`)
      const before = s.stock(105, 1)
      const done = await s.imports.run(file([[CREAM, cell, rules]]))
      assert.deepEqual([refused(done.rows), s.stock(105, 1)], [[], before + 5], label)
      assert.deepEqual([w.row('SELECT expiry_date AS day FROM product_batches WHERE variant_product_id=105 ORDER BY id DESC LIMIT 1').day, w.row('SELECT expiry_date AS day FROM products WHERE id=105').day], [lot, kept], label)
      s.assertLedgers(label)
      w.exec('ROLLBACK TO one'); w.exec('RELEASE one')
    }
    await s.imports.run(file([['Rose Mist,8850000901', '30/11/2027'], ['Rose Oil,8850000904', '']]))
    assert.deepEqual(w.rows("SELECT b.expiry_date AS day FROM product_batches b JOIN products p ON p.id=b.variant_product_id WHERE p.barcode IN ('8850000901','8850000904') ORDER BY p.name").map((row) => row.day), ['2027-11-30', null])
  },
  async 'products: goods of the same day and cost lie under one received date, and its earlier expiry stays'(s, w) {
    const file = (rows) => ({ type: 'products', policy: { import_mode: 'merge' }, csv: `name,barcode,stock_quantity,expiry_date,cost_price_usd,supplier,branch\n${rows.map(([product, units, cell]) => `${product},${units},${cell},3.5,Supplier One,Shop`).join('\n')}\n` })
    const newest = w.row('SELECT MAX(id) AS id FROM product_batches').id
    const lots = (barcode) => w.rows('SELECT b.expiry_date AS day, b.received_quantity AS units FROM product_batches b JOIN products p ON p.id=b.variant_product_id WHERE p.barcode=? AND b.id>? ORDER BY b.id', barcode, newest).map((lot) => [lot.day, lot.units])
    for (const product of ['Night Cream,8850000105', 'Rose Mist,8850000901']) {
      for (const [first, second, day] of [
        ['31/05/2027', '31/08/2027', '2027-05-31'], ['31/08/2027', '31/05/2027', '2027-05-31'],
        ['', '31/08/2027', '2027-08-31'], ['31/08/2027', '', '2027-08-31'], ['31/08/2027', '31/02/2027', '2027-08-31'],
      ]) {
        for (const road of ['two files', 'two rows of one file']) {
          const label = `${product}, ${road}: "${first}", then "${second}"`
          const rows = [[product, 5, first], [product, 7, second]]
          const unreadable = second === '31/02/2027'
          w.exec('SAVEPOINT one')
          const done = []
          for (const part of road === 'two files' ? rows.map((row) => [row]) : [rows]) done.push(...refused((await s.imports.run(file(part))).rows).map((row) => row[1]))
          assert.deepEqual([done, lots(product.split(',')[1])], [unreadable ? ['import_date_unreadable'] : [], [[day, unreadable ? 5 : 12]]], label)
          s.assertLedgers(label)
          w.exec('ROLLBACK TO one'); w.exec('RELEASE one')
        }
      }
    }
  },
  async 'a time behind the date: refused when no clock shows it, read otherwise, in every file that takes one'(s, w) {
    const impossible = ['2026-11-05 25:00', '2026-11-05 12:75']
    const unread = impossible.map((value, index) => [index + 4, 'import_date_unreadable', { value }])
    const cells = ['2026-11-05 24:00', '2026-11-05 2:30 PM', ...impossible]
    const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
    const discounts = await s.imports.run(products(cells.map((cell, index) => made(`Rose ${index}|885000099${index}`, `,1,percent,10,,${cell.replace('2026-11-05', day)}`))))
    assert.deepEqual(refused(discounts.rows), unread.map(([line, code, { value }]) => [line, code, { value: value.replace('2026-11-05', day) }]))
    assert.deepEqual(['Rose 0', 'Rose 1'].map((name) => dates(w, name)[2]), [`${day} 24:00`, `${day} 2:30 PM`])
    for (const type of ['customers', 'suppliers', 'delivery_contacts']) {
      const done = await s.imports.run(guests(type, 'created_date', cells))
      assert.deepEqual(refused(done.rows), unread, type)
      assert.deepEqual(w.rows(`SELECT created_at AS at FROM ${type} WHERE name LIKE 'Guest %' ORDER BY name`).map((row) => row.at), ['2026-11-06T00:00:00.000Z', '2026-11-05T14:30:00.000Z'], type)
    }
    const stock = await s.imports.run({ type: 'inventory', policy: { inventory_action: 'add' }, csv: `sku,branch,quantity,unit_cost_usd,supplier,date\n${cells.map((cell, index) => `SKU-10${index + 2},Shop,1,2,Supplier One,${cell}`).join('\n')}\n` })
    assert.deepEqual(refused(stock.rows), unread)
    assert.deepEqual([102, 103].map((id) => w.row('SELECT datetime(created_at) AS at FROM inventory_movements WHERE product_id=? ORDER BY id DESC LIMIT 1', id).at), ['2026-11-05 17:00:00', '2026-11-05 07:30:00'], 'the clock of the shop')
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
  async 'contacts of every kind: the day a contact was added is read like every other date, in each of its columns'(s, w) {
    for (const [type, column] of [...CREATED.map((name) => ['customers', name]), ['suppliers', 'created_date'], ['delivery_contacts', 'created_date']]) {
      const label = `${type}, ${column}`
      const done = await s.imports.run(guests(type, column, ['25/12/2025', '03/04/2025', '2026-01-05 04:00:00', '2026-01-06T04:00:00.000Z', '26/12/2025 9:05', 'soon', '2026-01-05 25:00', '']))
      assert.deepEqual(refused(done.rows), [[7, 'import_date_unreadable', { value: 'soon' }], [8, 'import_date_unreadable', { value: '2026-01-05 25:00' }]], label)
      const added = w.rows(`SELECT name, created_at AS at FROM ${type} WHERE name LIKE 'Guest %' ORDER BY name`).map((row) => [row.name, row.at])
      assert.deepEqual(added.slice(0, 5), [['Guest 1', '2025-12-25T00:00:00.000Z'], ['Guest 2', '2025-04-03T00:00:00.000Z'], ['Guest 3', '2026-01-05T04:00:00.000Z'],
        ['Guest 4', '2026-01-06T04:00:00.000Z'], ['Guest 5', '2025-12-26T09:05:00.000Z']], label)
      assert.deepEqual(added.slice(5).map(([name]) => name), ['Guest 8'], `${label}: no date is now, a date that cannot be read is nobody`)
      w.exec(`DELETE FROM ${type} WHERE name LIKE 'Guest %'`)
      const unclear = await s.imports.run(guests(type, column, ['03/04/2026']))
      assert.deepEqual(refused(unclear.rows), [[2, 'import_date_unclear', { value: '03/04/2026', first: '2026-04-03', second: '2026-03-04' }]], label)
      assert.equal(w.row(`SELECT COUNT(*) AS n FROM ${type} WHERE name LIKE 'Guest %'`).n, 0, label)
    }
  },
  async 'contacts: the window names every refused row before anything is written, and a date that a saved contact does not take'(s, w) {
    await s.imports.run(guests('customers', 'created_date', ['2026-01-05 04:00:00', '2026-01-05 04:00:00']))
    const rows = [['Guest 1', '012 800 001', 'soon', 'one@example.test'], ['Guest 2', '012 800 002', '2026-01-05 04:00:00', 'two@example.test'], ['Guest 3', '012 800 003', 'last week', ''], ['', '012 800 004', '', '']]
    const id = await s.imports.prepare({ type: 'customers', policy: { source: 'contacts_modal', conflictMode: 'merge', fieldRules: {} }, csv: `name,phone,created_date,email\n${rows.map((row) => row.join(',')).join('\n')}\n` })
    const { json } = await s.call('GET', `/api/import-jobs/${id}/review?warningKind=name_match,membership_phone_conflict&page=1&pageSize=20`)
    assert.equal(json.total, 0, 'none of them is a name or phone conflict')
    assert.equal(json.refused?.count, 2)
    assert.deepEqual(json.refused.rows.map((row) => [row.rowNumber, row.code, row.params]), [[4, 'import_date_unreadable', { value: 'last week' }], [5, 'import_name_missing', null]])
    assert.deepEqual([json.unusedDates?.count, json.unusedDates?.rows.map((row) => [row.rowNumber, row.identifier, row.code, row.params])], [1, [[2, 'Guest 1', 'contact_date_not_used', { value: 'soon' }]]])
    const summary = JSON.parse(w.row('SELECT summary_json AS s FROM import_jobs WHERE id=?', id).s)
    assert.deepEqual([summary.errored, summary.unused_dates, summary.warned], [2, 1, 0], 'what the page opens the window for')
    assert.equal((await s.imports.approve(id)).status, 200)
    assert.deepEqual(w.rows("SELECT name, email, created_at AS at FROM customers WHERE name LIKE 'Guest %' ORDER BY name").map((row) => [row.name, row.email, row.at]),
      [['Guest 1', 'one@example.test', '2026-01-05T04:00:00.000Z'], ['Guest 2', 'two@example.test', '2026-01-05T04:00:00.000Z']])
  },
  async 'products: goods with a received date nobody can read are not taken in as today; without stock the value is named as not used'(s, w) {
    const days = (barcode) => w.rows('SELECT substr(pb.received_at,1,10) AS day, b.quantity FROM products p JOIN product_batches pb ON pb.variant_product_id=p.id JOIN branch_batch_stock b ON b.batch_id=pb.id WHERE p.barcode=? ORDER BY b.batch_id, b.branch_id', barcode).map((row) => [row.day, row.quantity])
    const before = days('8850000105')
    const id = await s.imports.prepare(delivery(['Night Cream,8850000105,2,soon', 'Rose Balm,8850000911,3,31/31/2026', 'Rose Wax,8850000912,,next week', 'Rose Tin,8850000913,4,25/12/2026', 'Rose Jar,8850000914,5,']))
    const plan = (await s.call('GET', `/api/import-jobs/${id}/stock-plan`)).json.plan
    assert.deepEqual(plan.refused.rows.map((row) => [row.rowNumber, row.code, row.params]), [[2, 'import_date_unreadable', { value: 'soon' }], [3, 'import_date_unreadable', { value: '31/31/2026' }], [4, 'import_date_unreadable', { value: 'next week' }]])
    assert.deepEqual(plan.receivedToday, { count: 1 }, 'only the row whose date is empty')
    await s.imports.approve(id)
    const today = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10)
    assert.deepEqual([days('8850000911'), days('8850000912'), days('8850000913'), days('8850000914')], [[], [], [['2026-12-25', 4]], [[today, 5]]])
    s.assertLedgers('received dates')
    assert.deepEqual(days('8850000105'), before, 'the known product got nothing')

    const details = await s.imports.prepare({ type: 'products', policy: { import_mode: 'fill_blank' }, csv: 'name,barcode,batch(dd/mm/yyyy)\nNight Cream,8850000105,soon\n' })
    const second = (await s.call('GET', `/api/import-jobs/${details}/stock-plan`)).json.plan
    assert.deepEqual([second.refused.count, second.receivedToday, second.unused.map((entry) => [entry.field, entry.count, entry.examples[0].to])], [0, undefined, [['received_date', 1, 'soon']]])
  },
  async 'the step says how many rows are received today: a known product and a delivery file as well'(s) {
    for (const [file, count] of [
      [delivery(['Night Cream,8850000105,2,', 'Rose Balm,8850000911,3,', 'Rose Wax,8850000912,0,', 'Rose Tin,8850000913,4,25/12/2026']), 2],
      [{ type: 'inventory', policy: { inventory_action: 'add' }, csv: 'sku,branch,quantity,unit_cost_usd,supplier,date\nSKU-102,Shop,1,2.05,Supplier One,\nSKU-103,Shop,1,1.4,Supplier One,2026-11-05\n' }, 1],
      [{ type: 'inventory', policy: { inventory_action: 'remove' }, csv: 'sku,branch,quantity\nSKU-102,Shop,1\n' }, undefined],
    ]) {
      const id = await s.imports.prepare(file)
      const { json } = await s.call('GET', `/api/import-jobs/${id}/stock-plan`)
      assert.deepEqual(json.plan.receivedToday, count && { count }, file.csv)
      assert.equal((await s.call('POST', `/api/import-jobs/${id}/cancel`, {})).status, 200)
    }
  },
}).then(() => console.log('PASS exact import, dates'), (error) => { console.error(error); process.exitCode = 1 })
