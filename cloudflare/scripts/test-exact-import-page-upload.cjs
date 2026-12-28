'use strict'
// From the file to the product, through the page: the import window's own planner and its own request builder
// (BulkImportModal.tsx buildCsvForServerReview) make the upload, and the real server reads and applies it.
// A file without a column changes nothing in it, in every mode; a price that cannot be read refuses the row by its line.
const fs = require('node:fs')
const path = require('node:path')
const { stripTypeScriptTypes } = require('node:module')
const { pathToFileURL } = require('node:url')
const { runImportCases, assert } = require('./harness/exact-import.cjs')

const FRONTEND = path.join(__dirname, '..', '..', 'frontend', 'src')
const page = (file) => import(pathToFileURL(path.join(FRONTEND, file)).href)

/** The body the window posts for this file: parse, plan, build, all with the page's own code. */
async function pageUpload(csv, importMode, chosenRules = {}) {
  const planner = await page('components/products/import/productImportPlanner.ts')
  const { parseCsvRows } = await page('utils/csvImport.ts')
  const source = fs.readFileSync(path.join(FRONTEND, 'components/products/import/BulkImportModal.tsx'), 'utf8')
  const start = source.indexOf('  const buildCsvForServerReview =')
  const end = source.indexOf('  const handleCancelCurrentJob', start)
  assert.ok(start > 0 && end > start, 'the window still builds its upload in buildCsvForServerReview')
  const body = stripTypeScriptTypes(source.slice(start, end).replace('const buildCsvForServerReview =', 'const build ='))
  const names = {
    importRows: planner.analyzeProductImportRows(parseCsvRows(csv), []).rows, getIncomingImageFilenames: () => [], findImageReferenceForRow: () => '', imageFiles: {}, fieldRules: chosenRules,
    csvEscape: (value) => (/[",\n]/.test(String(value ?? '')) ? `"${String(value).replaceAll('"', '""')}"` : String(value ?? '')),
    productImportServerRow: planner.productImportServerRow, productDetailRulesForUpload: planner.productDetailRulesForUpload, importMode,
  }
  return new Function(...Object.keys(names), `${body}; return build()`)(...Object.values(names))
}

const FIELDS = { wholesale: ['wholesale_price_usd', 'wholesale_price_khr'], 'low stock': ['low_stock_threshold'],
  discount: ['discount_enabled', 'discount_type', 'discount_percent', 'discount_amount_usd', 'discount_amount_khr', 'discount_label', 'discount_badge_color', 'discount_starts_at', 'discount_ends_at'] }
const STORED = { name: 'Night Cream', barcode: '8850000105', selling_price_usd: 21.99, wholesale_price_usd: 18, wholesale_price_khr: 73800, low_stock_threshold: 3, discount_enabled: 1, discount_type: 'percent',
  discount_percent: 20, discount_amount_usd: 1, discount_amount_khr: 4100, discount_label: 'New year', discount_badge_color: '#112233', discount_starts_at: '2026-12-20', discount_ends_at: '2027-01-05' }
const furnish = (w) => w.stockWrite(() => w.exec(`UPDATE products SET ${Object.entries(STORED).map(([key, value]) => `${key}=${typeof value === 'number' ? value : `'${value}'`}`).join(', ')}, unit='box', out_of_stock_threshold=2,
  expiry_alert_days=90, categories='Skin||Gift', brand='Luna', brands='Luna||Sol', supplier='Supplier One', description='Rich night cream', expiry_date='2028-05-01' WHERE id=105`))
// The price rounds, search copies and the time of the write are the only things a file that changes nothing could still touch.
const read = (w) => { const { updated_at: _at, name_normalized: _n, unit_normalized: _u, brand_compact: _b, purchase_price_usd: _p, purchase_price_khr: _k, ...rest } = { ...w.row('SELECT * FROM products WHERE id=105') }; return rest }
const changed = (before, after) => Object.fromEntries(Object.keys(before).filter((key) => before[key] !== after[key]).map((key) => [key, `${before[key]} -> ${after[key]}`]))

const COLUMNS = [...Object.values(FIELDS).flat(), 'selling_price_usd', 'selling_price_khr', 'cost_price_usd', 'cost_price_khr', 'category', 'brand', 'unit', 'supplier', 'description', 'expiry_date', 'expiry_alert_days', 'out_of_stock_threshold']
const MODES = [['add', { import_mode: 'merge' }, {}], ['add, use imported', { import_mode: 'merge' }, { __preset: 'use_imported' }], ['fill missing details', { import_mode: 'fill_blank' }, {}],
  ['replace columns', { import_mode: 'replace_columns', replace_columns: COLUMNS }, {}], ['replace the catalog', { import_mode: 'replace_all' }, {}], ['no mode', {}, {}]]
const send = async (s, csv, policy, rules) => s.imports.run({ type: 'products', policy: { source: 'products_modal', ...policy }, csv: await pageUpload(csv, policy.import_mode || 'merge', rules) })

const cases = {}
for (const [label, policy, rules] of MODES) {
  cases[`${label}: a file without wholesale, without low stock, without discount, each alone, and with empty cells, changes nothing`] = async (s, w) => {
    furnish(w)
    const before = read(w), stock = s.stockPicture()
    const all = Object.keys(STORED)
    const file = (columns, cell) => `${columns.join(',')}\n${columns.map(cell).join(',')}\n`
    for (const [without, fields] of [...Object.entries(FIELDS), ['all three', Object.values(FIELDS).flat()], ['everything but the name', all.slice(1)]]) {
      const kept = all.filter((column) => !fields.includes(column))
      await send(s, file(kept, (column) => STORED[column]), policy, rules)
      assert.deepEqual(changed(before, read(w)), {}, `${label}: no ${without} column`)
      await send(s, file(all, (column) => (fields.includes(column) ? '' : STORED[column])), policy, rules)
      assert.deepEqual(changed(before, read(w)), {}, `${label}: ${without} left empty`)
    }
    assert.equal(s.stockPicture(), stock, label)
  }
  cases[`${label}: a price, percent or limit that cannot be read refuses the row by its line and never becomes 0`] = async (s, w) => {
    furnish(w)
    const before = read(w)
    for (const [column, ...cells] of [['selling_price_usd', 'abc', '12,5,0', '#N/A'], ['selling_price_khr', 'abc', '1,2,3'], ['wholesale_price_usd', '12,5,0', 'ask'], ['discount_percent', 'ten'], ['discount_amount_usd', '1,5,0'], ['low_stock_threshold', 'few']]) {
      for (const cell of cells) {
        const { rows } = await send(s, `name,barcode,${column}\nLip Tint,8850000106,1\nNight Cream,8850000105,"${cell}"\nBrand New ${column} ${cell.length},,"${cell}"\n`, policy, rules)
        assert.deepEqual(rows.filter((row) => row.line > 2).map((row) => [row.line, row.action, row.code, row.params?.value]), [3, 4].map((at) => [at, 'error', 'import_number_unreadable', cell]), `${label}: ${column} "${cell}"`)
        assert.deepEqual(changed(before, read(w)), {}, `${label}: ${column} "${cell}"`)
      }
    }
    assert.equal(w.row("SELECT COUNT(*) AS n FROM products WHERE name LIKE 'Brand New%'").n, 0)
  }
}

runImportCases(cases).then(() => console.log('PASS exact import page upload'), (error) => { console.error(error); process.exitCode = 1 })
