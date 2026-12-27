'use strict'
// The step before an import is applied (exact shop, the real requests): stock from and to, the products a count sets to 0 and the
// yes the server asks for exactly those, each product field from and to, and what the product's own Records say afterwards.
// A file this app exported that comes back unchanged changes nothing and asks nothing.
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { runImportCases, assert, SHOP, STORE } = require('./harness/exact-import.cjs')

const page = (file) => import(pathToFileURL(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'products', file)).href)
const quoted = (value) => { const text = String(value ?? ''); return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text }
const csvOf = (rows) => { const headers = Object.keys(rows[0]); return `${[headers, ...rows.map((row) => headers.map((header) => row[header]))].map((line) => line.map(quoted).join(',')).join('\n')}\n` }
const plan = async (s, id) => { const answer = await s.call('GET', `/api/import-jobs/${id}/stock-plan`); assert.equal(answer.status, 200, JSON.stringify(answer.json)); return answer.json.plan }
const today = () => new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10)
const line = (from, to, branch = 'Shop') => ({ from, to, branch })
const seen = (lines) => Object.fromEntries(lines.map(({ name, from, to, branch }) => [name, { from, to, branch }]))

/** Everything an import could touch, whole rows. */
const differences = (before, after) => after.flatMap(([table, rows], index) => {
  const old = before[index][1]
  if (rows.length !== old.length) return [`${table}: ${old.length} rows, now ${rows.length}`]
  return rows.flatMap((row, at) => Object.keys(row).filter((key) => row[key] !== old[at][key]).map((key) => `${table} ${row.id ?? at} ${key}: ${old[at][key]} -> ${row[key]}`))
})
const picture = (w) => (['products', 'branch_stock', 'product_batches', 'branch_batch_stock', 'inventory_movements', 'product_cost_entries'].map((table) => [table, w.rows(`SELECT * FROM ${table} ORDER BY 1,2,3`)])
  .concat([['history', w.rows("SELECT * FROM audit_logs WHERE entity='product' ORDER BY id")]]))

const furnish = (w) => w.stockWrite(() => w.exec(`UPDATE products SET categories='Skin||Gift', brand='Luna', brands='Luna||Sol', supplier='Supplier One', description='Introduction: Rich cream' || char(10) || 'Caution: keep dry',
  selling_price_usd=2.161, wholesale_price_usd=1.111, cost_price_usd=4.1667, discount_enabled=1, discount_type='percent', discount_percent=12.5, discount_label='New year', discount_starts_at='2026-12-20',
  discount_ends_at='2027-01-05', expiry_date='2028-05-01', low_stock_threshold=3 WHERE id=105;
  UPDATE products SET name_normalized=lower(name), unit_normalized=lower(unit), brand_compact=lower(COALESCE(brand,'')), purchase_price_usd=COALESCE(cost_price_usd,0), purchase_price_khr=COALESCE(cost_price_khr,0)`))
async function exportOf(w, options) {
  const { buildProductExportRows } = await page('helpers/productExport.ts')
  const stock = w.rows('SELECT bs.product_id, bs.branch_id, b.name AS branch_name, bs.quantity FROM branch_stock bs JOIN branches b ON b.id=bs.branch_id ORDER BY bs.branch_id')
  return buildProductExportRows(w.rows('SELECT * FROM products ORDER BY id').map((row) => ({ ...row, branch_stock: stock.filter((entry) => entry.product_id === row.id) })), options)
}
/** The upload the import window makes of a file's rows. */
async function uploadOf(rows, importMode) {
  const { analyzeProductImportRows, productImportServerRow, productDetailRulesForUpload } = await page('import/productImportPlanner.ts')
  const { parseCsvRows } = await import(pathToFileURL(path.join(__dirname, '..', '..', 'frontend', 'src', 'utils', 'csvImport.ts')).href)
  return csvOf(analyzeProductImportRows(parseCsvRows(csvOf(rows)), []).rows.map((row) => ({ ...productImportServerRow(row), _field_rules: JSON.stringify(productDetailRulesForUpload(importMode, {})), _action: '' })))
}

const cases = {}
const COLUMNS = ['category', 'categories', 'brand', 'brands', 'supplier', 'description', 'selling_price_usd', 'selling_price_khr', 'wholesale_price_usd', 'cost_price_usd', 'cost_price_khr', 'low_stock_threshold',
  'discount_enabled', 'discount_type', 'discount_percent', 'discount_label', 'discount_starts_at', 'discount_ends_at', 'unit', 'sku']
for (const [label, policy] of [['add', { import_mode: 'merge' }], ['no mode', {}], ['fill missing details', { import_mode: 'fill_blank' }], ['replace columns', { import_mode: 'replace_columns', replace_columns: COLUMNS }], ['replace the catalog', { import_mode: 'replace_all' }]]) {
  cases[`the app's own export comes back unchanged (${label}): nothing changes and nothing is asked`] = async (s, w) => {
    furnish(w)
    const before = picture(w)
    for (const [road, options, upload] of [['as the window sends it', {}, uploadOf], ['the plain file', {}, async (rows) => csvOf(rows)], ['one branch', { branchId: STORE }, uploadOf], ['without costs', { canViewCosts: false }, uploadOf]]) {
      const id = await s.imports.prepare({ type: 'products', policy, csv: await upload(await exportOf(w, options), policy.import_mode || 'merge') })
      const step = await plan(s, id)
      assert.deepEqual([step.lineCount, step.zero.count, step.refused.count, step.created, step.fields], [0, 0, 0, 0, []], `${label}, ${road}: ${JSON.stringify(step).slice(0, 900)}`)
      const answer = await s.imports.approve(id)
      assert.equal(answer.status, 200, `${label}, ${road}: ${JSON.stringify(answer.json)}`)
      assert.equal(s.imports.jobRow(id).status, 'completed')
      assert.deepEqual(differences(before, picture(w)), [], `${label}, ${road}`)
    }
    s.assertLedgers(label)
  }
}
cases['the export without its column of branches replaces the catalog with the same figures'] = async (s, w) => {
  furnish(w)
  const before = picture(w)
  for (const options of [{}, { branchId: SHOP }, { branchId: STORE }]) {
    const rows = (await exportOf(w, options)).map(({ Branch_Stock_JSON: _list, ...row }) => row)
    // The total of two branches never stands beside the name of one, and a cost is the stored one.
    if (!options.branchId) assert.deepEqual(rows.map((row) => [row.Stock_Quantity, row.Branch]), [[75, ''], [70, ''], [40, 'Shop'], [120, ''], [24, ''], [80, 'Shop']])
    assert.equal(rows.find((row) => row.Name === 'Night Cream').Cost_Price_USD, '4.1667')
    const id = await s.imports.prepare({ type: 'products', policy: { import_mode: 'replace_all' }, csv: await uploadOf(rows, 'replace_all') })
    const step = await plan(s, id)
    assert.deepEqual([step.lineCount, step.zero.count, step.refused.count, step.fields], [0, 0, 0, []], JSON.stringify(step).slice(0, 900))
    assert.equal((await s.imports.approve(id)).status, 200)
    assert.equal(s.imports.jobRow(id).status, 'completed', String(s.imports.jobRow(id).last_error))
    assert.deepEqual(differences(before, picture(w)).filter((entry) => !entry.includes(' updated_at: ')), [], JSON.stringify(options))
  }
  s.assertLedgers('without the column of branches')
}
cases['the export keeps what was sold after it was made; a changed figure is refused by its line'] = async (s, w) => {
  const rows = await exportOf(w)
  assert.equal((await s.setLot(105, SHOP, 1051, 7)).status, 200)
  const stock = s.stockPicture()
  await s.imports.run({ type: 'products', policy: { import_mode: 'merge' }, csv: await uploadOf(rows, 'merge') })
  assert.equal(s.stockPicture(), stock, 'the exported 12 is not written over the 7 of now')
  rows.find((row) => row.Name === 'Night Cream').Stock_Quantity = 30
  for (const import_mode of ['merge', 'replace_all']) {
    const id = await s.imports.prepare({ type: 'products', policy: { import_mode }, csv: await uploadOf(rows, import_mode) })
    const step = await plan(s, id)
    assert.deepEqual(step.refused.rows.map((row) => [row.identifier, row.code, row.params]), [['SKU-105', 'import_exported_stock_edited', { value: '30' }]], import_mode)
    assert.equal((await s.imports.approve(id)).status, 200)
    assert.equal(s.stockPicture(), stock, import_mode)
  }
  // One branch holds it: replacing the catalog can only mean that branch.
  rows.find((row) => row.Name === 'Night Cream').Stock_Quantity = 24
  rows.find((row) => row.Name === 'Lip Tint').Stock_Quantity = 90
  const id = await s.imports.prepare({ type: 'products', policy: { import_mode: 'replace_all' }, csv: await uploadOf(rows, 'replace_all') })
  assert.deepEqual(seen((await plan(s, id)).lines), { 'Lip Tint': line(80, 90) })
  assert.equal((await s.imports.approve(id)).status, 200)
  assert.equal(w.row('SELECT quantity FROM branch_stock WHERE product_id=106 AND branch_id=?', SHOP).quantity, 90)
  s.assertLedgers('after the export came back')
}
cases['a count that empties products names them and waits for a yes for exactly those'] = async (s, w) => {
  const csv = 'sku,branch,quantity\nSKU-105,Shop,0\nSKU-106,Shop,0\nSKU-104,Shop,70\n'
  const id = await s.imports.prepare({ type: 'inventory', policy: { inventory_action: 'set' }, csv })
  const step = await plan(s, id)
  assert.deepEqual(seen(step.lines), { 'Night Cream': line(12, 0), 'Lip Tint': line(80, 0), 'Oat Soap': line(60, 70) })
  assert.deepEqual([step.totals, step.zero.count, Object.keys(seen(step.zero.lines))], [{ from: 152, to: 70 }, 2, ['Night Cream', 'Lip Tint']])
  const stock = s.stockPicture()
  for (const body of [{}, { confirm_zero_key: 'yes' }, { confirm_zero_key: '1-0000000000000000' }]) {
    const answer = await s.imports.approve(id, body)
    assert.deepEqual([answer.status, answer.json.code, answer.json.zero.count, answer.json.confirm], [409, 'import_stock_to_zero', 2, { confirm_zero_key: step.zero.key }], JSON.stringify(body))
    assert.equal(s.stockPicture(), stock, 'nothing is written before the yes')
  }
  // Lip Tint is sold out meanwhile: the earlier yes was for two products, so it is asked again for the one that is left.
  assert.equal((await s.setLot(106, SHOP, 1061, 0)).status, 200)
  const again = await s.imports.approve(id, { confirm_zero_key: step.zero.key })
  assert.deepEqual([again.status, again.json.zero.lines.map((entry) => entry.name)], [409, ['Night Cream']])
  const done = await s.imports.approve(id, again.json.confirm)
  assert.equal(done.status, 200, JSON.stringify(done.json))
  assert.deepEqual(w.rows('SELECT product_id, quantity FROM branch_stock WHERE branch_id=? AND product_id IN (104,105,106) ORDER BY 1', SHOP).map((row) => row.quantity), [70, 0, 0])
  const confirmed = JSON.parse(s.imports.jobRow(id).policy_json).zero_stock_confirmed
  assert.deepEqual([confirmed.key, typeof confirmed.by], [again.json.confirm.confirm_zero_key, 'number'])
  s.assertLedgers('zero count')
}
cases['a long file, read in parts: a count with a fraction is named, a point that can be thousands is refused by its line'] = async (s, w) => {
  const rows = Array.from({ length: 700 }, (_, index) => `Missing ${index},Shop,1`)
  const id = await s.imports.prepare({ type: 'inventory', policy: { inventory_action: 'set' }, csv: `sku,branch,quantity\nSKU-105,Shop,1.125\n${rows.join('\n')}\nSKU-104,Shop,1.200\nSKU-106,Shop,75\n` })
  const step = await plan(s, id)
  assert.deepEqual(seen(step.fraction.lines), { 'Night Cream': line(12, 1.125) })
  assert.deepEqual(seen(step.lines), { 'Night Cream': line(12, 1.125), 'Lip Tint': line(80, 75) })
  assert.equal(step.refused.count, 701, 'the 700 unknown products and the unclear figure; no header row comes back as a product')
  assert.deepEqual(s.imports.rowsOf(id, 'analyze').filter((row) => row.code === 'import_quantity_unreadable').map((row) => [row.line, row.params.value]), [[703, '1.200']])
  assert.equal(w.row('SELECT quantity FROM branch_stock WHERE product_id=104 AND branch_id=?', SHOP).quantity, 60)
}
cases['stock that came between the check and the yes is not emptied unseen'] = async (s) => {
  assert.equal((await s.setLot(106, SHOP, 1061, 0)).status, 200)
  const id = await s.imports.prepare({ type: 'inventory', policy: { inventory_action: 'set' }, csv: 'sku,branch,quantity\nSKU-106,Shop,0\n' })
  assert.equal((await plan(s, id)).zero.count, 0, 'it is at 0 already')
  assert.equal((await s.setLot(106, SHOP, 1061, 5)).status, 200)
  const answer = await s.imports.approve(id)
  assert.deepEqual([answer.status, answer.json.zero?.count], [409, 1])
}
cases['a file read before the update is read once more instead of being applied from its old rows'] = async (s, w) => {
  const stock = s.stockPicture()
  const id = await s.imports.prepare({ type: 'inventory', policy: { inventory_action: 'set' }, csv: 'sku,branch,quantity\nSKU-105,Shop,\nSKU-106,Shop,0\n' })
  // What the older version left: a summary without the mark, and the empty cell judged as 12 to take away.
  w.exec(`UPDATE import_jobs SET summary_json=json_remove(summary_json,'$.analysis_rules') WHERE id='${id}'`)
  w.exec(`UPDATE import_job_rows SET action='update', result_json=json_set(json_remove(result_json,'$.stockTarget'),'$.data.signedQuantity',-12) WHERE job_id='${id}' AND row_number=2`)
  assert.equal(await plan(s, id), null)
  const first = await s.imports.approve(id)
  assert.deepEqual([first.status, first.json.code], [409, 'import_read_again'])
  assert.match(first.json.error, /read again/)
  assert.deepEqual([s.imports.jobRow(id).status, s.stockPicture()], ['awaiting_review', stock], 'it waits again, read by the rules of now')
  const second = await s.imports.approve(id)
  assert.deepEqual([second.status, second.json.code, second.json.zero.lines.map((entry) => entry.name)], [409, 'import_stock_to_zero', ['Lip Tint']], 'no endless loop, and only the typed 0')
  assert.equal((await s.imports.approve(id, second.json.confirm)).status, 200)
  assert.deepEqual(w.rows('SELECT quantity FROM branch_stock WHERE branch_id=? AND product_id IN (105,106) ORDER BY product_id', SHOP).map((row) => row.quantity), [12, 0])
  s.assertLedgers('read again')
}
cases['every road asks: replacing the catalog, a counted stock sheet, a dated count; taking the last pieces away does not'] = async (s) => {
  const stock = s.stockPicture()
  for (const [label, file] of [
    ['replace the catalog', { type: 'products', policy: { import_mode: 'replace_all' }, csv: 'name,barcode,branch,stock_quantity\nNight Cream,8850000105,Shop,0\n' }],
    ['stock sheet, counted', { type: 'stock_actions', policy: { stock_action_mode: 'reconcile' }, csv: `name,barcode,shop,date,action\nNight Cream,8850000105,0,${today()},\n` }],
  ]) {
    const answer = await s.imports.approve(await s.imports.prepare(file), { confirm_stock_actions: true })
    assert.deepEqual([answer.status, answer.json.code, answer.json.zero?.lines.map((entry) => [entry.name, entry.from, entry.to])], [409, 'import_stock_to_zero', [['Night Cream', 12, 0]]], `${label}: ${JSON.stringify(answer.json)}`)
  }
  const entries = [{ date: today(), productId: 105, branchId: SHOP, count: 0 }]
  const preview = await s.call('POST', '/api/inventory/dated-stock-count/preview', { entries })
  assert.deepEqual(seen(preview.json.stock.zero.lines), { 'Night Cream': line(12, 0) })
  const refused = await s.call('POST', '/api/inventory/dated-stock-count/apply', { entries })
  assert.deepEqual([refused.status, refused.json.code], [409, 'import_stock_to_zero'])
  assert.equal(s.stockPicture(), stock)
  const applied = await s.call('POST', '/api/inventory/dated-stock-count/apply', { entries, ...refused.json.confirm })
  assert.equal(applied.status, 200, JSON.stringify(applied.json))
  const sold = await s.imports.prepare({ type: 'inventory', policy: { inventory_action: 'remove' }, csv: 'sku,branch,quantity\nSKU-106,Shop,80\n' })
  assert.deepEqual(seen((await plan(s, sold)).lines), { 'Lip Tint': line(80, 0) })
  assert.equal((await s.imports.approve(sold)).status, 200, 'the file says what left, so 0 is no surprise')
  s.assertLedgers('every road')
}
cases['the step shows each field from and to with its count, and the Records of the product say it afterwards'] = async (s, w) => {
  const file = { type: 'products', policy: { import_mode: 'merge' }, csv: 'name,barcode,selling_price_usd,category,brand\nNight Cream,8850000105,25,Hair,Luna\nLip Tint,8850000106,1.5,Skin,Luna\nBrand New,8850000999,3,Skin,\nOat Soap,8850000104,0.35,Skin,\n' }
  const id = await s.imports.prepare(file)
  const step = await plan(s, id)
  assert.deepEqual([step.created, step.lineCount, step.zero.count], [1, 0, 0])
  assert.deepEqual(Object.fromEntries(step.fields.map((entry) => [entry.field, [entry.count, entry.examples.map((example) => [example.name, example.from, example.to])]])), {
    selling_price_usd: [2, [['Night Cream', 21.99, 25], ['Lip Tint', 1.05, 1.5]]], brand: [2, [['Night Cream', null, 'Luna'], ['Lip Tint', null, 'Luna']]],
    brands: [2, [['Night Cream', null, 'Luna'], ['Lip Tint', null, 'Luna']]], category: [1, [['Night Cream', 'Skin', 'Hair']]], categories: [1, [['Night Cream', null, 'Hair']]],
  })
  assert.equal((await s.imports.approve(id)).status, 200)
  const records = () => w.rows("SELECT entity_id, action, details, old_value, new_value, user_name FROM audit_logs WHERE entity='product' ORDER BY id").map((row) => ({ ...row, details: JSON.parse(row.details), old_value: JSON.parse(row.old_value), new_value: JSON.parse(row.new_value) }))
  const cream = records().find((row) => row.entity_id === '105')
  assert.deepEqual([cream.action, cream.details, cream.old_value.selling_price_usd, cream.new_value.selling_price_usd, cream.old_value.category, cream.new_value.category], ['update', { source: 'import', importJobId: id, row: 2 }, 21.99, 25, 'Skin', 'Hair'])
  assert.ok(cream.user_name, 'who approved it')
  const count = records().length
  await s.imports.run(file)
  assert.equal(records().length, count, 'the same file again changes no product, so it adds no record')
}

runImportCases(cases).then(() => console.log('PASS exact import stock plan'), (error) => { console.error(error); process.exitCode = 1 })
