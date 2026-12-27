'use strict'
// A column the file does not have, or an empty cell, never changes what a product has: every field, every import mode
// (exact shop, the real requests). Night Cream (105) carries every detail and runs a discount; the file states a price.
const { runImportCases, assert } = require('./harness/exact-import.cjs')

const FIELDS = ['name', 'sku', 'barcode', 'category', 'categories', 'brand', 'brands', 'unit', 'supplier', 'description', 'selling_price_usd', 'selling_price_khr', 'wholesale_price_usd',
  'wholesale_price_khr', 'cost_price_usd', 'cost_price_khr', 'low_stock_threshold', 'out_of_stock_threshold', 'discount_enabled', 'discount_type', 'discount_percent', 'discount_amount_usd',
  'discount_amount_khr', 'discount_label', 'discount_badge_color', 'discount_starts_at', 'discount_ends_at', 'expiry_date', 'expiry_alert_days', 'image_path']
const read = (w) => ({ ...w.row(`SELECT ${FIELDS.join(', ')} FROM products WHERE id=105`) })
const furnish = (w) => w.exec(`UPDATE products SET category='Skin', categories='Skin||Gift', brand='Luna', brands='Luna||Sol', unit='box', supplier='Supplier One', description='Rich night cream',
  wholesale_price_usd=18, wholesale_price_khr=73800, low_stock_threshold=3, out_of_stock_threshold=2, discount_enabled=1, discount_type='percent', discount_percent=20, discount_amount_usd=1,
  discount_amount_khr=4100, discount_label='New year', discount_badge_color='#112233', discount_starts_at='2026-12-20', discount_ends_at='2027-01-05', expiry_date='2028-05-01', expiry_alert_days=90,
  image_path='/uploads/night.jpg' WHERE id=105`)
const ALL_COLUMNS = FIELDS.filter((field) => field !== 'name')
const changed = (before, after) => Object.fromEntries(FIELDS.filter((field) => before[field] !== after[field]).map((field) => [field, after[field]]))
const file = (csv, policy = {}) => ({ type: 'products', policy: { source: 'products_modal', import_mode: 'merge', ...policy }, csv })
// How the window asks: the shown choice untouched (an older page sends {}), or said outright.
const PRESET = (rule) => JSON.stringify(Object.fromEntries(['sku', 'category', 'brand', 'unit', 'supplier', 'description', 'low_stock_threshold', 'out_of_stock_threshold', 'expiry_date', 'expiry_alert_days', 'discount'].map((key) => [key, rule])))
const quoted = (text) => `"${text.replace(/"/g, '""')}"`

const cases = {}
for (const [label, policy, rules, action] of [
  ['add, an older page that sends {}', {}, '{}', ''], ['add, fill blanks only', {}, PRESET('merge_blank_only'), ''], ['add, keep existing', {}, PRESET('keep_existing'), ''], ['add, use imported', {}, PRESET('use_imported'), ''],
  ['add, no rule column', {}, null, ''], ['row choice: update details, keep stock', {}, PRESET('use_imported'), 'override_replace'], ['row choice: update and add stock', {}, PRESET('use_imported'), 'override_add'],
  ['fill missing details', { import_mode: 'fill_blank' }, '{}', ''], ['replace every column', { import_mode: 'replace_columns', replace_columns: ALL_COLUMNS }, '{}', ''], ['replace the catalog', { import_mode: 'replace_all' }, '{}', ''],
]) {
  cases[`${label}: missing columns and empty cells change nothing`] = async (s, w) => {
    furnish(w)
    const before = read(w), stock = s.stockPicture()
    const tail = rules === null ? ['', ''] : [',_field_rules,_action', `,${quoted(rules)},${action}`]
    await s.imports.run(file(`name,barcode,selling_price_usd${tail[0]}\nNight Cream,8850000105,25${tail[1]}\n`, policy))
    const price = policy.import_mode === 'fill_blank' ? {} : { selling_price_usd: 25 }
    assert.deepEqual(changed(before, read(w)), price, `${label}: a file with a price`)
    const headers = ['category', 'brand', 'unit', 'supplier', 'description', 'sku', 'low_stock_threshold', 'out_of_stock_threshold', 'discount_enabled', 'discount_type', 'discount_percent', 'discount_amount_usd',
      'discount_label', 'discount_starts_at', 'discount_ends_at', 'expiry_date', 'expiry_alert_days', 'wholesale_price_usd', 'cost_price_usd', 'stock_quantity', 'branch']
    await s.imports.run(file(`name,${headers.join(',')}${tail[0]}\nNight Cream${','.repeat(headers.length)}${tail[1]}\n`, policy))
    assert.deepEqual(changed(before, read(w)), price, `${label}: every other cell empty, and no barcode column`)
    assert.equal(s.stockPicture(), stock)
    s.assertLedgers(label)
  }
}
cases['fill blanks only fills what is empty and nothing else; use imported takes the file'] = async (s, w) => {
  furnish(w)
  w.exec("UPDATE products SET supplier=NULL, description='', expiry_date=NULL WHERE id=105")
  const before = read(w)
  const csv = (rule) => `name,barcode,category,supplier,description,sku,expiry_date,discount_enabled,discount_percent,_field_rules\nNight Cream,8850000105,Hair,Supplier Two,Light cream,NC-9,2029-01-31,1,5,${quoted(PRESET(rule))}\n`
  await s.imports.run(file(csv('merge_blank_only')))
  assert.deepEqual(changed(before, read(w)), { supplier: 'Supplier Two', description: 'Light cream', expiry_date: '2029-01-31' })
  await s.imports.run(file(csv('keep_existing')))
  assert.deepEqual(changed(before, read(w)), { supplier: 'Supplier Two', description: 'Light cream', expiry_date: '2029-01-31' })
  await s.imports.run(file(csv('use_imported')))
  const after = read(w)
  assert.deepEqual([after.category, after.sku, after.discount_percent, after.brand, after.unit], ['Hair', 'NC-9', 5, 'Luna', 'box'], 'typed cells land, the rest stays')
}
cases['a new product still starts with the usual values'] = async (s, w) => {
  await s.imports.run(file('name,barcode,selling_price_usd\nBrand New,8850000999,3\n'))
  assert.deepEqual({ ...w.row("SELECT unit, low_stock_threshold, out_of_stock_threshold, expiry_alert_days, discount_enabled, stock_quantity FROM products WHERE name='Brand New'") },
    { unit: 'pcs', low_stock_threshold: 10, out_of_stock_threshold: 0, expiry_alert_days: 30, discount_enabled: 0, stock_quantity: 0 })
}

runImportCases(cases).then(() => console.log('PASS exact import blank details'), (error) => { console.error(error); process.exitCode = 1 })
