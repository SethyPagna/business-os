'use strict'
// What a person typed in a products file (exact shop, the real requests): a cell that says nothing is never a value, a cell that
// cannot be read refuses its row, a second row about the same product keeps what the first one said, and a value that the
// chosen way does not write is counted and shown, never dropped without a word.
const { runImportCases, assert, SHOP, STORE } = require('./harness/exact-import.cjs')

const NIGHT = 'Night Cream,8850000105'
const PRESETS = ['sku', 'category', 'brand', 'unit', 'supplier', 'description', 'low_stock_threshold', 'out_of_stock_threshold', 'expiry_date', 'expiry_alert_days', 'discount']
const rules = (preset) => `"${JSON.stringify(Object.fromEntries(PRESETS.map((field) => [field, preset]))).replaceAll('"', '""')}"`
const furnish = (w) => w.stockWrite(() => w.exec(`UPDATE products SET category='Skin', categories='Skin||Gift', brand='Luna', brands='Luna||Sol', supplier='Supplier One', description='Rich night cream', wholesale_price_usd=18,
  wholesale_price_khr=73800, low_stock_threshold=3, out_of_stock_threshold=2, expiry_alert_days=90, expiry_date='2028-05-01', discount_enabled=1, discount_type='percent', discount_percent=20, discount_amount_usd=1,
  discount_amount_khr=4100, discount_label='New year', discount_starts_at='2026-12-20', discount_ends_at='2027-01-05' WHERE id=105`))
const stored = (w, id = 105) => { const { updated_at: _at, name_normalized: _n, unit_normalized: _u, brand_compact: _b, purchase_price_usd: _p, purchase_price_khr: _k, ...row } = { ...w.row('SELECT * FROM products WHERE id=?', id) }; return row }
const changed = (before, after) => Object.fromEntries(Object.keys(before).filter((key) => before[key] !== after[key]).map((key) => [key, after[key]]))
const file = (csv, policy = { import_mode: 'merge' }) => ({ type: 'products', policy, csv })
const planOf = async (s, id) => (await s.call('GET', `/api/import-jobs/${id}/stock-plan`)).json.plan
const MODES = [['add, use imported', { import_mode: 'merge' }, rules('use_imported')], ['add', { import_mode: 'merge' }, '{}'], ['fill missing details', { import_mode: 'fill_blank' }, '{}'], ['replace columns', { import_mode: 'replace_columns', replace_columns: ['low_stock_threshold', 'discount_percent', 'discount_amount_usd', 'discount_enabled', 'selling_price_usd', 'cost_price_usd', 'category', 'supplier', 'unit'] }, '{}']]

const cases = {}
for (const [label, policy, rule] of MODES) {
  cases[`${label}: a cell nobody sees anything in, or the word null, changes nothing`] = async (s, w) => {
    furnish(w)
    const before = stored(w)
    for (const column of ['low_stock_threshold', 'discount_percent', 'discount_amount_usd', 'discount_enabled', 'selling_price_usd', 'cost_price_usd', 'category', 'supplier', 'unit']) {
      const rows = ['\u200b', '\u2060', '\u00a0', 'null'].map((cell) => `${NIGHT},${cell},${rule}\n`).join('')
      const done = await s.imports.run(file(`name,barcode,${column},_field_rules\n${rows}`, policy))
      assert.deepEqual(done.rows.map((row) => row.action), ['update', 'update', 'update', 'update'], `${label}, ${column}: ${JSON.stringify(done.rows.map((row) => row.message))}`)
      assert.deepEqual(changed(before, stored(w)), {}, `${label}, ${column}`)
    }
  }
  cases[`${label}: "%" alone, a flag that is not yes or no: the row is refused by its line`] = async (s, w) => {
    furnish(w)
    const before = stored(w)
    for (const [column, cell, code] of [['discount_percent', '%', 'import_number_unreadable'], ['low_stock_threshold', '%', 'import_number_unreadable'], ['discount_percent', '-5', 'import_number_unreadable'], ['discount_enabled', 'n/a', 'import_yes_no_unreadable'], ['on_promotion', 'maybe', 'import_yes_no_unreadable']]) {
      const { rows } = await s.imports.run(file(`name,barcode,${column},_field_rules\n${NIGHT},${cell},${rule}\n`, policy))
      assert.deepEqual(rows.map((row) => [row.line, row.action, row.code, row.params]), [[2, 'error', code, { column, value: cell }]], `${label}, ${column} "${cell}"`)
      assert.deepEqual(changed(before, stored(w)), {}, `${label}, ${column} "${cell}"`)
    }
  }
}
cases['a percent sign after a figure, on and off, and Khmer digits are read'] = async (s, w) => {
  furnish(w)
  for (const [column, cell, want] of [['discount_percent', '15%', { discount_percent: 15 }], ['discount_percent', '១២ %', { discount_percent: 12 }], ['discount_enabled', 'off', { discount_enabled: 0 }], ['discount_enabled', 'On', { discount_enabled: 1 }], ['on_promotion', 'No', { discount_enabled: 0 }]]) {
    const before = stored(w)
    await s.imports.run(file(`name,barcode,${column},_field_rules\n${NIGHT},${cell},${rules('use_imported')}\n`))
    assert.deepEqual(changed(before, stored(w)), want, `${column} "${cell}"`)
  }
}
cases['replace selected columns: a cell of a column nobody chose does not refuse the row, a chosen one does'] = async (s, w) => {
  furnish(w)
  const before = stored(w)
  const policy = { import_mode: 'replace_columns', replace_columns: ['category', 'supplier'] }
  const head = 'name,barcode,category,supplier,selling_price_usd,cost_price_usd,discount_enabled,low_stock_threshold,stock_quantity,branch'
  const done = await s.imports.run(file(`${head}\n${NIGHT},Hair,Supplier Two,abc,ask,n/a,few,many,Shop\n`, policy))
  assert.deepEqual(done.rows.map((row) => [row.action, row.code]), [['update', null]])
  assert.deepEqual(changed(before, stored(w)), { category: 'Hair', supplier: 'Supplier Two' })
  for (const [chosen, code] of [['selling_price_usd', 'import_number_unreadable'], ['cost_price_usd', 'invalid_cost'], ['discount_enabled', 'import_yes_no_unreadable'], ['low_stock_threshold', 'import_number_unreadable']]) {
    const { rows } = await s.imports.run(file(`${head}\n${NIGHT},Skin,Supplier One,abc,ask,n/a,few,many,Shop\n`, { ...policy, replace_columns: [chosen] }))
    assert.deepEqual(rows.map((row) => [row.action, row.code]), [['error', code]], chosen)
  }
  // A row that creates a product writes every column, so every cell of it is read.
  const { rows } = await s.imports.run(file(`${head}\nBrand New,8850000999,Hair,Supplier Two,abc,,,,,Shop\n`, policy))
  assert.deepEqual(rows.map((row) => [row.action, row.code]), [['error', 'import_number_unreadable']])
}
cases['a second row about a known product keeps what the first one wrote'] = async (s, w) => {
  furnish(w)
  const head = 'name,barcode,category,brand,supplier,low_stock_threshold,selling_price_usd,wholesale_price_usd,discount_percent,branch,_field_rules'
  const stock = s.stockPicture()
  for (const [road, far] of [['in the same part of the file', 0], ['in another part of the file', 700]]) {
    const price = far ? 40 : 30
    const between = Array.from({ length: far }, (_, at) => `Filler ${at},66${String(at).padStart(6, '0')},,,,,1,,,Shop,\n`).join('')
    await s.imports.run(file(`${head}\n${NIGHT},Hair,Nova,Supplier Two,7,${price},25,15,Shop,${rules('use_imported')}\n${between}${NIGHT},,,,,,,,Warehouse,${rules('use_imported')}\n`))
    const now = stored(w)
    assert.deepEqual([now.category, now.categories, now.brand, now.supplier, now.low_stock_threshold, now.selling_price_usd, now.wholesale_price_usd, now.discount_percent], ['Hair', 'Hair', 'Nova', 'Supplier Two', 7, price, 25, 15], road)
    furnish(w)
  }
  const records = w.rows("SELECT new_value FROM audit_logs WHERE entity='product' AND entity_id='105' ORDER BY id").length
  assert.equal(records, 2, 'one record for each file, none for the empty rows')
  assert.equal(JSON.stringify(JSON.parse(s.stockPicture()).branches.filter((row) => row.product_id <= 106)), JSON.stringify(JSON.parse(stock).branches))
}
cases['a second row about a new product adds to what the first one said'] = async (s, w) => {
  const head = 'name,barcode,category,brand,unit,supplier,description,sku,low_stock_threshold,selling_price_usd,cost_price_usd,discount_enabled,discount_percent,stock_quantity,branch'
  let made = 0
  for (const import_mode of ['merge', 'fill_blank']) {
    for (const [road, first, second] of [
      ['the second row is empty', 'Hair,Nova,box,Supplier Two,Light,NB-1,7,30,2,Yes,15,5,Shop', ',,,,,,,,,,,3,Warehouse'],
      ['the first row is empty', ',,,,,,,,,,,5,Shop', 'Hair,Nova,box,Supplier Two,Light,NB-1,7,30,2,Yes,15,3,Warehouse'],
      ['each row says a half', 'Hair,,box,,Light,,7,,2,Yes,,5,Shop', ',Nova,,Supplier Two,,NB-1,,30,,,15,3,Warehouse'],
    ]) {
      made += 1
      const name = `Fresh ${import_mode} ${road}`
      const barcode = `77${String(made).padStart(6, '0')}`
      const sku = `NB-${made}`
      const csv = `${head}\n${[first, second].map((row) => `${name},${barcode},${row.replace('NB-1', sku)}\n`).join('')}`
      const done = await s.imports.run(file(csv, { import_mode }))
      const { id } = w.row('SELECT id FROM products WHERE name=?', name)
      const now = stored(w, id)
      assert.deepEqual([now.category, now.brand, now.unit, now.supplier, now.description, now.sku, now.low_stock_threshold, now.selling_price_usd, now.cost_price_usd, now.discount_enabled, now.discount_percent],
        ['Hair', 'Nova', 'box', 'Supplier Two', 'Light', sku, 7, 30, 2, 1, 15], `${name}: ${JSON.stringify(done.applied.map((row) => row.message))}`)
      assert.deepEqual([s.stock(id, SHOP), s.stock(id, STORE)], [5, 3], name)
      s.assertLedgers(name)
    }
  }
}
cases['typed values that the chosen way does not write are counted and shown'] = async (s, w) => {
  furnish(w)
  const before = stored(w)
  const csv = `name,barcode,sku,category,brand,unit,supplier,low_stock_threshold,out_of_stock_threshold,expiry_date,expiry_alert_days,selling_price_usd,stock_quantity,_field_rules\n${NIGHT},NC-9,Hair,Nova,tube,Supplier Two,25,4,2029-01-31,45,20,9,{}\nLip Tint,8850000106,SKU-106,Lips,,pcs,,,,,,1.05,,{}\n`
  const id = await s.imports.prepare(file(csv))
  const step = await planOf(s, id)
  const told = Object.fromEntries(step.unused.map((entry) => [entry.field, [entry.count, entry.examples[0].from, entry.examples[0].to]]))
  assert.deepEqual(told, {
    category: [2, 'Skin', 'Hair'], sku: [1, 'SKU-105', 'NC-9'], brand: [1, 'Luna', 'Nova'], unit: [1, 'pcs', 'tube'], supplier: [1, 'Supplier One', 'Supplier Two'], low_stock_threshold: [1, 3, 25],
    out_of_stock_threshold: [1, 2, 4], expiry_date: [1, '2028-05-01', '2029-01-31'], expiry_alert_days: [1, 90, 45], selling_price_usd: [1, 21.99, 20], stock_quantity: [1, null, 9],
  })
  assert.equal((await s.imports.approve(id)).status, 200)
  assert.deepEqual(changed(before, stored(w)), {}, 'and the step is right: nothing of it was written')
  // The same file with "Use imported" writes them; only the lower price, which Add never takes, is still named.
  const taken = await s.imports.prepare(file(csv.replace(',20,9,{}\n', `,20,,${rules('use_imported')}\n`).replace(',1.05,,{}\n', `,1.05,,${rules('use_imported')}\n`)))
  assert.deepEqual((await planOf(s, taken)).unused.map((entry) => entry.field), ['selling_price_usd'])
  // A row the reviewer leaves out is not counted.
  const skipped = await s.imports.prepare(file(csv))
  assert.equal((await s.call('PATCH', `/api/import-jobs/${skipped}/decisions`, { decisions: { 2: { action: 'skip' } } })).status, 200)
  assert.deepEqual((await planOf(s, skipped)).unused.map((entry) => [entry.field, entry.count]), [['category', 1]])
}

runImportCases(cases).then(() => console.log('PASS exact import typed values'), (error) => { console.error(error); process.exitCode = 1 })
