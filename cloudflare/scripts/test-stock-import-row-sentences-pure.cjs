// The unified stock import's row sentences (cloudflare/src/lib/stockActionImport.ts) are restated in Khmer by the review
// screen (frontend/src/components/imports/importRowText.ts), which finds each one in the joined row message. The English the
// resolver really produces is the English of a pack key, word for word, so the restatement keeps finding it.
//
// This runs the REAL resolver (not a source-text grep): a reworded Worker sentence, or a pack edit that is not mirrored, fails here.
//
// Run: node scripts/test-stock-import-row-sentences-pure.cjs
const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const assert = require('assert')
const Module = require('module')

function loadCompiled(file, stubs) {
  const sourcePath = path.join(__dirname, '..', 'src', 'lib', file)
  const output = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: sourcePath,
  }).outputText
  const original = Module._load
  Module._load = function(request, parent, isMain) {
    if (request === './moneyPrecision') return original.call(this, path.join(__dirname, '../src/lib/moneyPrecision.ts'), parent, isMain)
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request]
    return original.call(this, request, parent, isMain)
  }
  try {
    const moduleObj = { exports: {} }
    new Function('exports', 'require', 'module', '__filename', '__dirname', output)(moduleObj.exports, require, moduleObj, sourcePath, path.dirname(sourcePath))
    return moduleObj.exports
  } finally {
    Module._load = original
  }
}

const productDetailRule = loadCompiled('productDetailRule.ts', {})
const batchCode = loadCompiled('batchCode.ts', {})
const importNumbers = loadCompiled('importNumbers.ts', {})
const resolver = loadCompiled('stockActionResolver.ts', {})
const branchRoles = loadCompiled('branchRoles.ts', {})
const branchEffect = loadCompiled('branchEffect.ts', { './branchRoles': branchRoles, './sqlBinding': loadCompiled('sqlBinding.ts', {}) })
const importBranchAuthority = loadCompiled('importBranchAuthority.ts', { './branchRoles': branchRoles, './branchEffect': branchEffect })
const subject = loadCompiled('stockActionImport.ts', {
  './formerProducts': loadCompiled('formerProducts.ts', { './productDetailRule': productDetailRule, './searchMatch': loadCompiled('searchMatch.ts', {}) }),
  './importBranchAuthority': importBranchAuthority,
  './searchMatch': loadCompiled('searchMatch.ts', {}), // the barcode fold (lane 6.0.938)
  './batchCode': batchCode,
  './importNumbers': importNumbers,
  './importQuantities': loadCompiled('importQuantities.ts', {}),
  './datedStockCountImport': loadCompiled('datedStockCountImport.ts', {}),
  './stockActionResolver': resolver,
  './productDetailRule': productDetailRule,
})

const root = path.join(__dirname, '..', '..')
const en = JSON.parse(fs.readFileSync(path.join(root, 'frontend', 'src', 'lang', 'en.json'), 'utf8'))
const km = JSON.parse(fs.readFileSync(path.join(root, 'frontend', 'src', 'lang', 'km.json'), 'utf8'))
const fill = (text, values) => text.replace(/\{(\w+)\}/g, (token, name) => Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : token)

const branches = [{ id: 1, name: 'Shop' }, { id: 2, name: 'Warehouse' }]
const serum = { id: 10, name: 'Serum', barcode: 'ABC', selling_price_usd: 12, wholesale_price_usd: 10, cost_price_usd: 5 }
const resolve = (rows, catalog) => subject.resolveUnifiedStockImportRows(rows, 'direct', catalog, branches, [])

// 1. The three static row errors.
const bad = resolve([{ name: '', barcode: '', shop: '', date: 'bad' }], [serum])[0]
assert.ok(bad.errors.includes(en.stock_import_name_or_barcode_required), 'name/barcode sentence is en.stock_import_name_or_barcode_required: ' + JSON.stringify(bad.errors))
assert.ok(bad.errors.includes(en.stock_import_date_invalid), 'date sentence is en.stock_import_date_invalid: ' + JSON.stringify(bad.errors))
assert.ok(bad.errors.includes(en.stock_import_quantity_required), 'quantity sentence is en.stock_import_quantity_required: ' + JSON.stringify(bad.errors))

// 2. A received date two matching product rows share.
const twin = (id, extra) => ({ ...serum, id, ...extra })
const sharedBatch = resolve([{ name: 'Serum', barcode: 'ABC', shop: '1', date: '08/28/2026', action: 'add', batch: 'SHIP-1' }],
  [twin(20, { batch_keys: ['SHIP-1'] }), twin(21, { batch_keys: ['SHIP-1'] })])[0]
assert.deepStrictEqual(sharedBatch.conflicts, [fill(en.stock_import_batch_ambiguous, { batch: 'SHIP-1', count: 2 })], 'batch sentence is en.stock_import_batch_ambiguous')

// 3. A name + barcode the catalog holds on several rows.
const duplicated = resolve([{ name: 'Serum', barcode: 'ABC', shop: '1', date: '08/28/2026', action: 'add', batch: 'NEW' }],
  [twin(20, { batch_keys: ['A'] }), twin(21, { batch_keys: ['B'] }), twin(22, { batch_keys: ['C'] })])[0]
assert.deepStrictEqual(duplicated.conflicts, [fill(en.stock_import_match_several_rows, { count: 3 })], 'duplicate-rows sentence is en.stock_import_match_several_rows')

// 4. A nameless row whose barcode is shared by different products.
const sharedBarcode = resolve([{ name: '', barcode: 'DUP', shop: '1', date: '08/27/2026', action: 'add' }],
  [serum, { id: 11, name: 'A', barcode: 'DUP' }, { id: 12, name: 'B', barcode: 'DUP' }])[0]
assert.deepStrictEqual(sharedBarcode.conflicts, [fill(en.stock_import_barcode_matches_several, { barcode: 'DUP', count: 2 })], 'shared-barcode sentence is en.stock_import_barcode_matches_several')

// 4b. The barcode of another product, and a count under the name of a product that was merged into this one.
const cream = { ...serum, id: 30, name: 'Cream', barcode: '8850000105', was: [{ id: 9, name: 'Balm', barcode: '8850000999', now: 30 }] }
const [newOne] = resolve([{ name: 'Travel Cream', barcode: '8850000105', shop: '1', date: '08/27/2026', action: 'add' }], [cream])
assert.deepStrictEqual([newOne.productId, newOne.plan && newOne.plan.kind, newOne.conflicts], [null, 'create', [fill(en.stock_import_barcode_of_other, { barcode: '8850000105', product: 'Cream', name: 'Travel Cream' })]], 'en.stock_import_barcode_of_other')
const balm = (mode) => subject.resolveUnifiedStockImportRows([{ name: 'Balm', barcode: '8850000999', shop: '4', date: '08/27/2026', action: mode === 'direct' ? 'add' : '' }], mode, [cream], branches, [{ productId: 30, branchId: 1, quantity: 8 }])[0]
assert.deepStrictEqual([balm('reconcile').plan, balm('reconcile').errors], [null, [fill(en.stock_import_count_of_merged, { name: 'Balm (8850000999)', kept: 'Cream (8850000105)' })]], 'en.stock_import_count_of_merged')
assert.deepStrictEqual([balm('direct').productId, balm('direct').errors, balm('direct').conflicts], [30, [], []], 'what is added goes to the product that was kept')
assert.strictEqual(resolve([{ name: 'Balm', barcode: '8850000777', shop: '1', date: '08/27/2026', action: 'add' }], [cream])[0].productId, null, 'another real barcode is another article')

// 5. A row with the word sale that is up at one branch and down at the other; two counts of one day; a word nobody knows.
const counted = (rows, mode = 'reconcile') => subject.resolveUnifiedStockImportRows(rows.map((row) => ({ name: 'Serum', barcode: 'ABC', date: '08/27/2026', ...row })),
  mode, [serum], branches, [{ productId: 10, branchId: 1, quantity: 8 }, { productId: 10, branchId: 2, quantity: 4 }])
const [twoWays] = counted([{ shop: '10', warehouse: '1', action: 'sale' }])
assert.deepStrictEqual([twoWays.plan, twoWays.errors], [null, [en.stock_import_up_and_down]], 'refused whole, in the words of en.stock_import_up_and_down')
const [, secondCount] = counted([{ shop: '5' }, { shop: '6' }])
assert.deepStrictEqual([secondCount.plan, secondCount.errors], [null, [fill(en.import_duplicate_count_row, { row: 2, branch: 'Shop' })]], 'en.import_duplicate_count_row')
const [unknownWord] = counted([{ shop: '5', action: 'broken' }], 'direct')
assert.deepStrictEqual([unknownWord.plan, unknownWord.errors], [null, [fill(en.stock_import_action_unknown, { action: 'broken' })]], 'en.stock_import_action_unknown')
const [soldSince] = subject.resolveUnifiedStockImportRows([{ name: 'Serum', barcode: 'ABC', date: '08/27/2026', shop: '3' }], 'reconcile', [serum], branches,
  [{ productId: 10, branchId: 1, quantity: 2 }], {}, new Set(), { today: '2026-08-29', rows: [{ productId: 10, branchId: 1, day: '2026-08-28', quantity: -5 }] })
assert.deepStrictEqual([soldSince.plan, soldSince.errors], [null, [fill(en.dated_count_sold_since, { product: 'Serum', branch: 'Shop', count: 3, date: '2026-08-27', out: 5 })]], 'en.dated_count_sold_since')

// 6. A drop at a branch that does not sell, and a column that names no active branch.
const noSale = resolve([{ name: 'Serum', barcode: 'ABC', warehouse: '1', date: '08/27/2026', action: 'sale' }], [serum])[0]
assert.deepStrictEqual([noSale.plan, noSale.errors], [null, [fill(en.stock_import_drop_not_selling, { branch: 'Warehouse' })]], 'en.stock_import_drop_not_selling')
const unknownBranch = subject.resolveUnifiedStockImportRows([{ name: 'Serum', barcode: 'ABC', shop: '1', date: '08/27/2026', action: 'add' }], 'direct', [serum], [branches[1]], [])[0]
assert.deepStrictEqual([unknownBranch.plan, unknownBranch.errors], [null, [fill(en.inventory_import_branch_unmatched, { branch: 'Shop' })]], 'en.inventory_import_branch_unmatched')

// 7. The packs say the same thing in Khmer, with the same placeholders.
const holders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort().join(',')
for (const key of ['stock_import_up_and_down', 'stock_import_drop_not_selling', 'stock_import_action_unknown', 'import_duplicate_count_row', 'inventory_import_branch_unmatched', 'stock_import_name_or_barcode_required', 'stock_import_date_invalid', 'stock_import_batch_ambiguous', 'stock_import_match_several_rows', 'stock_import_barcode_matches_several']) {
  assert.ok(/[ក-៿]/.test(km[key]) && km[key] !== en[key], `km.${key} is Khmer`)
  assert.strictEqual(holders(km[key]), holders(en[key]), `${key}: Khmer and English name the same placeholders`)
}
console.log('PASS the unified stock import row sentences are the pack English of the keys the review screen restates them from')
