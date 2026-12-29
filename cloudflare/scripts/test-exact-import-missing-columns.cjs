'use strict'
// Products, stock files and stock sheets on the exact shop: a column that is not in the file, and an empty cell, leave the saved
// value of a known product as it is, in every way a file can be applied. Contacts have their own test
// (test-exact-import-contacts-columns.cjs).
const { createImportShop, runImportCases, assert } = require('./harness/exact-import.cjs')

const FILLED = {
  category: 'Skin', categories: '["Skin","Gift"]', unit: 'box', description: 'Kept words', brand: 'Aster', brands: '["Aster","Birch"]', supplier: 'Supplier Kept',
  selling_price_usd: 21.99, selling_price_khr: 90000, wholesale_price_usd: 18.5, wholesale_price_khr: 76000, cost_price_usd: 9.8755, cost_price_khr: 40490,
  low_stock_threshold: 7, out_of_stock_threshold: 2, discount_enabled: 1, discount_type: 'percent', discount_percent: 12, discount_amount_usd: 1.5, discount_amount_khr: 6000,
  discount_label: 'Kept label', discount_badge_color: '#112233', discount_starts_at: '2026-01-01', discount_ends_at: '2099-01-01', expiry_date: '2030-05-06', expiry_alert_days: 45,
  image_path: '/uploads/kept.webp',
}
const COLUMNS = Object.keys(FILLED)
// The cost is the shop's own (exact-shop.cjs): a cost is written by the stock writers alone.
const fill = (w) => w.exec(`UPDATE products SET ${COLUMNS.filter((column) => !column.startsWith('cost_')).map((column) => `${column}=${typeof FILLED[column] === 'number' ? FILLED[column] : `'${FILLED[column]}'`}`).join(', ')} WHERE id=105`)
const seen = (w) => ({ ...w.row(`SELECT name, sku, barcode, is_active, stock_quantity, ${COLUMNS.join(', ')} FROM products WHERE id=105`) })
const EVERY = COLUMNS.filter((column) => column !== 'image_path')
const MODES = {
  'Add': { import_mode: 'merge' },
  'Fill blanks': { import_mode: 'fill_blank' },
  'Replace selected columns, all of them': { import_mode: 'replace_columns', replace_columns: ['name', 'sku', 'barcode', ...EVERY] },
}
const ROWS = {
  'as it comes': {}, 'Merge stock': { _action: 'merge_stock' }, 'Update and add': { _action: 'override_add' }, 'Replace details': { _action: 'override_replace' },
  'Replace details, use the file': { _action: 'override_replace', _field_rules: JSON.stringify(Object.fromEntries(['category', 'brand', 'supplier', 'unit', 'description', 'discount'].map((key) => [key, 'use_imported']))) },
}
const quote = (value) => `"${String(value).replace(/"/g, '""')}"`
const csv = (row) => `${Object.keys(row).join(',')}\n${Object.values(row).map(quote).join(',')}\n`
const ID = { name: 'Night Cream', barcode: '8850000105' }

const cases = {}
for (const [mode, policy] of Object.entries(MODES)) {
  for (const [way, extra] of Object.entries(ROWS)) {
    cases[`products, ${mode}, ${way}: only name and barcode, or every other cell empty, change nothing`] = async (s, w) => {
      fill(w)
      const before = seen(w)
      const picture = s.stockPicture()
      for (const cells of [{}, Object.fromEntries([...EVERY, 'sku', 'stock_quantity', 'branch'].map((column) => [column, '']))]) {
        await s.imports.run({ type: 'products', policy, csv: csv({ ...ID, ...cells, ...extra }) })
        assert.deepEqual(seen(w), before, Object.keys(cells).length ? 'empty cells' : 'no columns')
      }
      assert.equal(s.stockPicture(), picture)
    }
  }
}
cases['products, Replace the whole catalog: only name and barcode of every product change nothing'] = async (s, w) => {
  fill(w)
  const before = [seen(w), s.stockPicture()]
  const all = w.rows('SELECT name, barcode FROM products WHERE is_active=1 ORDER BY id')
  for (const columns of ['name,barcode', `name,barcode,${EVERY.join(',')},stock_quantity`]) {
    const rest = ','.repeat(columns.split(',').length - 2)
    await s.imports.run({ type: 'products', policy: { import_mode: 'replace_all' }, csv: `${columns}\n${all.map((row) => `${row.name},${row.barcode}${rest}`).join('\n')}\n` })
    assert.deepEqual([seen(w), s.stockPicture()], before, columns.slice(0, 40))
  }
}
cases['products, one new value: everything the file does not name stays'] = async (s, w) => {
  for (const [column, value] of [['description', 'New words'], ['brand', 'Cedar'], ['supplier', 'Supplier New'], ['selling_price_usd', '25'], ['low_stock_threshold', '9'], ['expiry_date', '2031-01-02']]) {
    w.exec('SAVEPOINT one')
    fill(w)
    const before = seen(w)
    await s.imports.run({ type: 'products', policy: MODES['Replace selected columns, all of them'], csv: csv({ ...ID, [column]: value }) })
    const after = seen(w)
    const moved = Object.keys(before).filter((key) => before[key] !== after[key])
    assert.ok(moved.includes(column), `${column} is written`)
    assert.deepEqual(moved.filter((key) => ![column, `${column}s`, 'selling_price_khr'].includes(key)), [], column)
    w.exec('ROLLBACK TO one'); w.exec('RELEASE one')
  }
}
const receipts = (w) => w.rows(`SELECT id, supplier_name, unit_cost_usd, received_at, payment_status, credit_due_date, expiry_date FROM product_batches WHERE variant_product_id=105 ORDER BY id`).map((row) => ({ ...row }))
for (const [what, file] of Object.entries({
  'a stock file, Add': { type: 'inventory', policy: { inventory_action: 'add' }, csv: 'sku,branch,quantity\nSKU-105,Shop,0\n' },
  'a stock file, Set': { type: 'inventory', policy: { inventory_action: 'set' }, csv: 'sku,branch,quantity,unit_cost_usd,supplier\nSKU-105,Shop,12,,\n' },
  'a stock sheet, counted': { type: 'stock_actions', policy: { stock_action_mode: 'reconcile' }, csv: 'date,name,barcode,action,shop\n12/20/2026,Night Cream,8850000105,,12\n' },
  'a stock sheet, sold': { type: 'stock_actions', policy: { stock_action_mode: 'direct' }, csv: 'date,name,barcode,action,shop,selling_price,cost_price,supplier\n12/20/2026,Night Cream,8850000105,sale,1,,,\n' },
})) {
  cases[`${what}: without cost, price or supplier the product and its received dates keep theirs`] = async (s, w) => {
    fill(w)
    w.exec("UPDATE product_batches SET supplier_name='Supplier Kept', expiry_date='2030-05-06' WHERE variant_product_id=105")
    const [before, dates] = [seen(w), receipts(w)]
    const id = await s.imports.prepare(file)
    let answer = await s.imports.approve(id, { confirm_stock_actions: true })
    for (let ask = 0; ask < 2 && answer.status === 409 && answer.json.confirm; ask += 1) answer = await s.imports.approve(id, { confirm_stock_actions: true, ...answer.json.confirm })
    assert.ok(answer.status === 200 || s.imports.rowsOf(id, 'analyze').every((row) => row.action === 'error'), JSON.stringify(answer.json))
    // The product's cost is the average of what is on the shelf: it follows a sale.
    const kept = ({ stock_quantity: _stock, cost_price_usd, cost_price_khr, ...rest }) => (what.endsWith('sold') ? rest : { ...rest, cost_price_usd, cost_price_khr })
    assert.deepEqual([kept(seen(w)), receipts(w)], [kept(before), dates])
    s.assertLedgers(what)
  }
}

/** Without the guard for empty cells the same file does empty saved values: the cases above can fail. */
async function control() {
  const shop = await createImportShop({ sourceEdits: { bundle: [['function keepStoredFieldsOnBlankCells(', 'function keepStoredFieldsOnBlankCells() {}\nfunction withoutTheGuard(']] } })
  try {
    fill(shop.world)
    const before = seen(shop.world)
    await shop.imports.run({ type: 'products', policy: MODES['Replace selected columns, all of them'], csv: csv(ID) })
    const after = seen(shop.world)
    const lost = Object.keys(before).filter((key) => before[key] !== after[key])
    for (const field of ['description', 'brand', 'supplier', 'low_stock_threshold']) assert.ok(lost.includes(field), `the control empties ${field}: ${lost}`)
  } finally { shop.world.dispose() }
}

runImportCases(cases).then(control).then(() => console.log('PASS exact import, missing columns and empty cells'), (error) => { console.error(error); process.exitCode = 1 })
