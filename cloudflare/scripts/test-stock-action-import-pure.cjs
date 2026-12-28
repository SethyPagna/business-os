const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const assert = require('assert')
const Module = require('module')

function compile(file) {
  const sourcePath = path.join(__dirname, '..', 'src', 'lib', file)
  return {
    sourcePath,
    output: ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      fileName: sourcePath,
    }).outputText,
  }
}

function loadCompiled(file, stubs) {
  const compiled = compile(file)
  const original = Module._load
  Module._load = function(request, parent, isMain) {
    if (request === './moneyPrecision') return original.call(this, path.join(__dirname, '../src/lib/moneyPrecision.ts'), parent, isMain)
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request]
    return original.call(this, request, parent, isMain)
  }
  try {
    const moduleObj = { exports: {} }
    new Function('exports', 'require', 'module', '__filename', '__dirname', compiled.output)(moduleObj.exports, require, moduleObj, compiled.sourcePath, path.dirname(compiled.sourcePath))
    return moduleObj.exports
  } finally {
    Module._load = original
  }
}

// productDetailRule carries THE fold (identityBarcodeKey). It is loaded for
// real, not stubbed: a stub would let matchProduct 'pass' over a comparison
// that never folds the leading zero.
const productDetailRule = loadCompiled('productDetailRule.ts', {})
const batchCode = loadCompiled('batchCode.ts', {})
const importNumbers = loadCompiled('importNumbers.ts', {})
const resolver = loadCompiled('stockActionResolver.ts', {})
const branchRoles = loadCompiled('branchRoles.ts', {})
// CUTOVER-LR: the authority answers a retired branch through the branch-effect kernel.
const branchEffect = loadCompiled('branchEffect.ts', { './branchRoles': branchRoles, './sqlBinding': loadCompiled('sqlBinding.ts', {}) })
const importBranchAuthority = loadCompiled('importBranchAuthority.ts', { './branchRoles': branchRoles, './branchEffect': branchEffect })
const formerProducts = loadCompiled('formerProducts.ts', { './productDetailRule': productDetailRule, './searchMatch': loadCompiled('searchMatch.ts', {}) })
const subject = loadCompiled('stockActionImport.ts', {
  './formerProducts': formerProducts,
  './importBranchAuthority': importBranchAuthority,
  './searchMatch': loadCompiled('searchMatch.ts', {}), // the barcode fold (lane 6.0.938)
  './batchCode': batchCode,
  './importNumbers': importNumbers,
  './importQuantities': loadCompiled('importQuantities.ts', {}),
  './datedStockCountImport': loadCompiled('datedStockCountImport.ts', {}),
  './stockActionResolver': resolver,
  './productDetailRule': productDetailRule,
})

assert.deepStrictEqual(subject.UNIFIED_STOCK_COLUMNS, [
  'name', 'barcode', 'shop', 'warehouse', 'store', 'date', 'action',
  'selling_price', 'wholesale_price', 'cost_price', 'batch',
  // supplier is OPTIONAL (migration 0062): blank/absent keeps the original
  // ten-column contract importable, present attributes the batch.
  'supplier',
  // free_goods is OPTIONAL (N14-D): the operator's explicit "these goods
  // were free" declaration for a $0.00 cost_price row.
  'free_goods',
])
assert.strictEqual(subject.getUnifiedStockMode('{"stock_action_mode":"reconcile"}'), 'reconcile')
assert.strictEqual(subject.getUnifiedStockMode('{"stock_action_mode":"wrong"}'), 'direct')

const products = [{ id: 10, name: 'Serum', barcode: 'ABC', selling_price_usd: 12, wholesale_price_usd: 10, cost_price_usd: 5 }]
const branches = [{ id: 1, name: 'Shop' }, { id: 2, name: 'Warehouse' }]
const current = [{ productId: 10, branchId: 1, quantity: 8 }, { productId: 10, branchId: 2, quantity: 4 }]
const precisionRows = subject.resolveUnifiedStockImportRows([
  { name: 'Serum', barcode: 'ABC', shop: '1', date: '2026-08-27', action: 'add', selling_price: '1.23004', wholesale_price: '1.23004', cost_price: '1.23004' },
], 'direct', products, branches, current)
assert.strictEqual(precisionRows[0].sellingPriceUsd, 1.24, 'ceil original selling input, not its nearest4 truncation')
assert.strictEqual(precisionRows[0].wholesalePriceUsd, 1.24)
assert.strictEqual(precisionRows[0].costPriceUsd, 1.23)

const direct = subject.resolveUnifiedStockImportRows([
  { _rowNumber: 2, name: 'Serum', barcode: 'ABC', shop: '2', warehouse: '0', date: '08/27/2026', action: 'add' },
  { _rowNumber: 3, name: 'Serum', barcode: 'ABC', shop: '2', warehouse: '0', date: '08/27/2026', action: 'sale1' },
  { _rowNumber: 4, name: 'Serum', barcode: 'ABC', shop: '0', warehouse: '2', date: '08/27/2026', action: 'sale1' },
], 'direct', products, branches, current)
// The Warehouse does not sell: said with the row, before anything is written.
assert.deepStrictEqual([direct[2].plan, direct[2].errors, direct[2].refusedAlone],
  [null, ['Warehouse does not sell, so a drop there cannot be written as a sale. To lower its stock use Inventory, Import, Set exact count.'], true])
assert.strictEqual(direct[0].plan.kind, 'add')
assert.deepStrictEqual(direct[0].plan.branchActions, [{ branchId: 1, direction: 'add', quantity: 2 }, { branchId: 2, direction: 'none', quantity: 0 }])
assert.strictEqual(direct[1].plan.kind, 'sale')
assert.strictEqual(direct[1].plan.saleGroupKey, '2026-08-27#1')
assert.strictEqual(direct[1].sellingPriceUsd, 12, 'blank optional prices inherit from the exact product match')
assert.strictEqual(direct[0].freeGoods, false, 'no free_goods cell reads as not declared free')

// The N14-D declaration column, read with the same truthy-string rule the
// frontend mirror (unifiedStockImport.ts's parseFreeGoodsFlag) uses.
const freeGoodsRows = subject.resolveUnifiedStockImportRows([
  { _rowNumber: 2, name: 'Serum', barcode: 'ABC', shop: '1', date: '08/27/2026', action: 'add', free_goods: 'yes' },
  { _rowNumber: 3, name: 'Serum', barcode: 'ABC', shop: '1', date: '08/27/2026', action: 'add', free_goods: '' },
  { _rowNumber: 4, name: 'Serum', barcode: 'ABC', shop: '1', date: '08/27/2026', action: 'add', free_goods: 'no' },
], 'direct', products, branches, current)
assert.strictEqual(freeGoodsRows[0].freeGoods, true)
assert.strictEqual(freeGoodsRows[1].freeGoods, false)
assert.strictEqual(freeGoodsRows[2].freeGoods, false)

const reconcile = subject.resolveUnifiedStockImportRows([
  { name: 'Serum', barcode: 'ABC', shop: '10', warehouse: '1', date: '2026-08-27', action: '' },
  { name: 'Serum', barcode: 'ABC', shop: '12', warehouse: '0', date: '2026-08-28', action: 'sale' },
], 'reconcile', products, branches, current)
// Up at one branch, down at the other: a delivery and a correction, written together (owner, 27 Dec 2026: a count is no sale).
assert.deepStrictEqual([reconcile[0].plan.kind, reconcile[0].plan.saleGroupKey, reconcile[0].plan.branchActions.map((step) => [step.direction, step.quantity]), reconcile[0].errors],
  ['add', null, [['add', 2], ['lower', 3]], []])
// With the word sale the two need two writers, so the row is refused whole. It is judged after the row before it (10 and 1).
assert.deepStrictEqual([reconcile[1].plan, reconcile[1].errors, reconcile[1].refusedAlone],
  [null, ['One branch goes up and the other goes down. Put each branch on its own row.'], true])

const created = subject.resolveUnifiedStockImportRows([
  { name: 'New Product', barcode: 'NEW', shop: '3', date: '08/27/2026', action: '' },
], 'direct', products, [{ id: 2, name: 'Warehouse' }], current)[0]
// The Shop column names no active branch here: no product is made without its stock.
assert.deepStrictEqual([created.plan, created.errors], [null, ['Branch "Shop" must uniquely match an existing active Shop or Warehouse.']])
assert.deepStrictEqual(created.branchRefs, [{ slot: 'shop', branchId: -1, branchName: 'Shop', pending: true, value: 3 }])

const variants = [
  { ...products[0], id: 20, cost_price_usd: 5, batch_keys: ['08272026'] },
  { ...products[0], id: 21, cost_price_usd: 6, batch_keys: ['OTHER'] },
]
// id 20 and id 21 differ ONLY by cost, so since the owner's Sep-4 2026 ruling
// they are ONE identity the catalog happens to hold TWICE -- a duplicate pair,
// which is what N15's merge tool exists to clean up. Cost used to pick between
// them (and a third cost minted a third row), so this import path was itself a
// source of the duplicates. It now refuses to guess and says what to do.
const exactCost = subject.resolveUnifiedStockImportRows([
  { name: 'Serum', barcode: 'ABC', cost_price: '6', shop: '1', date: '08/28/2026', action: 'add', batch: 'NEW' },
], 'direct', variants, branches, [])[0]
assert.strictEqual(exactCost.productId, null, 'a duplicate pair is reviewable, never actionable -- cost no longer picks a row')
assert.ok(exactCost.conflicts.some((message) => /merge the exact duplicates/.test(message)))
assert.strictEqual(exactCost.plan, null, 'and it never falls through to an apply')
const differentCost = subject.resolveUnifiedStockImportRows([
  { name: 'Serum', barcode: 'ABC', cost_price: '7', shop: '1', date: '08/28/2026', action: 'add', batch: 'NEW' },
], 'direct', variants, branches, [])[0]
assert.strictEqual(differentCost.productId, null, 'a third cost does not mint a third product either')
// 'ABC' is a word, not a real (all-digit, >=6-digit) barcode, so the Sep 15
// 2026 wildcard rule folds it to '' in the identity key (identityBarcodeClassKey)
// -- it carries neither a cost component (already true) nor a broken-barcode
// component any more.
assert.strictEqual(differentCost.identityKey, 'new:serum|', 'the identity carries no cost component, and a broken barcode folds to empty')
assert.ok(differentCost.conflicts.some((message) => /merge the exact duplicates/.test(message)))
const sameBatch = subject.resolveUnifiedStockImportRows([
  { name: 'Serum', barcode: 'ABC', cost_price: '7', shop: '1', date: '08/27/2026', action: 'add' },
], 'direct', variants, branches, [])[0]
assert.strictEqual(sameBatch.productId, 20, 'same barcode + existing date-derived batch shares the product option despite receipt cost')
const sameNewBatch = subject.resolveUnifiedStockImportRows([
  { _rowNumber: 30, name: 'Brand New', barcode: 'BN1', cost_price: '5', shop: '1', date: '08/29/2026', action: 'add', batch: 'SHIP-A' },
  { _rowNumber: 31, name: 'Brand New', barcode: 'BN1', cost_price: '6', shop: '1', date: '08/29/2026', action: 'add', batch: 'SHIP-A' },
], 'direct', variants, branches, [])
assert.strictEqual(sameNewBatch[1].identityKey, sameNewBatch[0].identityKey, 'two new receipts for the same barcode+batch create one option')
assert.strictEqual(sameNewBatch[0].costPriceUsd, 5)
assert.strictEqual(sameNewBatch[1].costPriceUsd, 6, 'each shared-option receipt keeps its own cost payload')

const invalid = subject.resolveUnifiedStockImportRows([{ name: '', barcode: '', shop: '-2', date: 'bad' }], 'direct', products, branches, current)[0]
assert.strictEqual(invalid.plan, null)
assert.ok(invalid.errors.length >= 3)

const ambiguous = subject.resolveUnifiedStockImportRows([
  { name: '', barcode: 'DUP', shop: '1', date: '08/27/2026', action: 'add' },
], 'direct', [...products, { id: 11, name: 'A', barcode: 'DUP' }, { id: 12, name: 'B', barcode: 'DUP' }], branches, current)[0]
// No name on the row, so the ONLY question left is the barcode -- and it is
// shared by two different products. Cost used to appear in this message as a
// second thing to supply; it cannot disambiguate anything any more.
assert.ok(ambiguous.conflicts.some((message) => /matches 2 products/.test(message)))
assert.ok(ambiguous.conflicts.every((message) => !/cost/i.test(message)))
assert.strictEqual(ambiguous.plan, null, 'an ambiguous identity must never fall through to create')

// An all-zero barcode ('000000') is a WILDCARD, not a distinct identity:
// isRealBarcode explicitly rejects /^0+$/ strings, so matchProduct's
// barcodeIdentityMatches must fold it the same way a blank/word barcode
// folds -- matching the ONE existing same-name real-barcode product rather
// than being treated as its own separate (and, before the Sep 15 2026
// ruling, plain-string-unequal) identity.
const zeroPlaceholder = subject.resolveUnifiedStockImportRows([
  { name: 'Serum', barcode: '000000', shop: '1', date: '08/27/2026', action: 'add' },
], 'direct', products, branches, current)[0]
assert.strictEqual(zeroPlaceholder.productId, 10, 'an all-zero placeholder barcode resolves onto the existing same-name product, not a new/ambiguous row')
assert.strictEqual(zeroPlaceholder.identityKey, 'product:10')
assert.deepStrictEqual(zeroPlaceholder.conflicts, [])

// ---- CUTOVER-LC G-G: columns name an identity (shop / warehouse / store), not a display name -----
// After the consolidation LC Store (role shop, canonical_key warehouse) is the only active branch and Old Shop
// (retired, successor LC Store) is where "shop" now points. Old sheets keep working: shop + warehouse both land
// on LC Store, an Add adds them up, and a Set (reconcile) is the SUM of the given columns as the branch total.
const lcAfter = [
  { id: 1, name: 'LC Store', role: 'shop', canonical_key: 'warehouse', is_active: 1, is_default: 1, successor_branch_id: null },
  { id: 2, name: 'Old Shop', role: 'shop', canonical_key: 'shop', is_active: 0, is_default: 0, successor_branch_id: 1 },
]
const lcStock = [{ productId: 10, branchId: 1, quantity: 12 }]
const afterAdd = subject.resolveUnifiedStockImportRows([
  { _rowNumber: 2, name: 'Serum', barcode: 'ABC', shop: '2', warehouse: '3', date: '08/27/2026', action: 'add' },
], 'direct', products, lcAfter, lcStock)[0]
assert.deepStrictEqual(afterAdd.errors, [])
assert.deepStrictEqual(afterAdd.plan.branchActions, [{ branchId: 1, direction: 'add', quantity: 5 }], 'shop 2 + warehouse 3 are ONE Add of 5 to LC Store')
assert.deepStrictEqual(afterAdd.branchRefs.map((ref) => [ref.slot, ref.branchId, ref.branchName, ref.addressedName || null, ref.pending]),
  [['shop', 1, 'LC Store', 'Shop', false], ['warehouse', 1, 'LC Store', null, false]], 'the shop column keeps its provenance label; nothing is pending')
assert.deepStrictEqual(afterAdd.branchNotes, ['Shop 2 + Warehouse 3 -> LC Store 5'], 'the preview says what the columns became')
// CUTOVER-LR: that shop column is a PREVIEW until the operator confirms its landing (the apply refuses a pending
// column); confirmed, the same plan stands and the column carries the retired branch it addressed.
assert.deepStrictEqual(afterAdd.branchRefs.map((ref) => [ref.slot, ref.addressedBranchId ?? null, ref.redirectPending ?? false]),
  [['shop', 2, true], ['warehouse', null, false]], 'no confirmed target: the shop column is pending, addressed to Old Shop')
const afterConfirmed = subject.resolveUnifiedStockImportRows([
  { _rowNumber: 2, name: 'Serum', barcode: 'ABC', shop: '2', warehouse: '3', date: '08/27/2026', action: 'add' },
], 'direct', products, lcAfter, lcStock, { redirectTarget: 1 })[0]
assert.deepStrictEqual(afterConfirmed.plan.branchActions, [{ branchId: 1, direction: 'add', quantity: 5 }], 'the confirmed landing keeps the same plan')
assert.deepStrictEqual(afterConfirmed.branchRefs.map((ref) => [ref.slot, ref.branchId, ref.addressedName || null, ref.addressedBranchId ?? null, ref.redirectPending ?? false]),
  [['shop', 1, 'Shop', 2, false], ['warehouse', 1, null, null, false]], 'confirmed: addressed to Shop, nothing pending')
assert.throws(() => subject.resolveUnifiedStockImportRows([
  { _rowNumber: 2, name: 'Serum', barcode: 'ABC', shop: '2', date: '08/27/2026', action: 'add' },
], 'direct', products, lcAfter, lcStock, { redirectTarget: 2 }), (error) => error.code === 'branch_redirect_target_invalid', 'the disabled branch is not a landing')
const afterSet = subject.resolveUnifiedStockImportRows([
  { _rowNumber: 2, name: 'Serum', barcode: 'ABC', shop: '10', warehouse: '5', date: '2026-08-27', action: '' },
], 'reconcile', products, lcAfter, lcStock)[0]
assert.deepStrictEqual(afterSet.plan.branchActions, [{ branchId: 1, direction: 'add', quantity: 3 }], 'Set = shop 10 + warehouse 5 = 15 against 12 on hand: add 3 (last-column-wins would remove 7, first-wins remove 2)')
assert.ok(!afterSet.conflicts.some((message) => /both adds and sells/.test(message)), 'one branch cannot both add and sell')
const afterStore = subject.resolveUnifiedStockImportRows([
  { _rowNumber: 2, name: 'Serum', barcode: 'ABC', store: '4', date: '08/27/2026', action: 'add' },
], 'direct', products, lcAfter, lcStock)[0]
assert.deepStrictEqual(afterStore.plan.branchActions, [{ branchId: 1, direction: 'add', quantity: 4 }])
assert.strictEqual(afterStore.branchRefs[0].addressedName, undefined, 'the store column reaches the branch directly')
const beforeStore = subject.resolveUnifiedStockImportRows([
  { _rowNumber: 2, name: 'Serum', barcode: 'ABC', store: '4', date: '08/27/2026', action: 'add' },
], 'direct', products, branches, current)[0]
assert.deepStrictEqual(beforeStore.plan.branchActions, [{ branchId: 1, direction: 'add', quantity: 4 }], 'before the cutover store = the one selling branch (Shop)')
const noQuantity = subject.resolveUnifiedStockImportRows([{ name: 'Serum', barcode: 'ABC', date: '08/27/2026', action: 'add' }], 'direct', products, lcAfter, lcStock)[0]
assert.ok(noQuantity.errors.some((message) => /shop, warehouse or store quantity/.test(message)))
// Wrong implementation: the name-literal slot lookup the module used before. Over the post-cutover rows it finds
// nothing for either column, so every row would be a pending "create branch" with a negative id.
const byNameSlot = (slot) => new Map(lcAfter.map((branch) => [branch.name.trim().toLowerCase(), branch])).get(slot) || null
assert.strictEqual(byNameSlot('shop'), null, 'control: by name, neither column finds LC Store')
assert.strictEqual(byNameSlot('warehouse'), null)

console.log('PASS unified stock import parses, matches, resolves branches/current stock, preserves every row, and flags ambiguity')

const sqlBinding = loadCompiled('sqlBinding.ts', {})
const searchMatch = loadCompiled('searchMatch.ts', {})
// productIdentity for real too: it holds identityBarcodeKeySql, the ONE SQL
// spelling of the fold this bridge narrows the catalog with.
const productIdentity = loadCompiled('productIdentity.ts', { './db': {}, './sqlBinding': sqlBinding, './productDetailRule': productDetailRule })
const catalog = loadCompiled('stockActionCatalog.ts', {
  './formerProducts': { ...formerProducts, readFormerProducts: async () => [] }, // no product of this test was merged (test-exact-import-product-renamed.cjs)
  './db': {},
  './sqlBinding': sqlBinding,
  './importBranchAuthority': importBranchAuthority,
  './searchMatch': searchMatch,
  './productIdentity': productIdentity,
  './stockActionImport': subject,
  './batchCode': batchCode,
  './businessDateWindow': loadCompiled('businessDateWindow.ts', {}),
  // Asked only for a counted sheet of a past day; test-exact-import-sheet-past-day.cjs runs it for real.
  './stockMovedLater': { readMovedLater: async () => [] },
  './importRowsWritten': {},
  './stockSheetWritten': { sheetRowContents: () => [] }, // no row of this test was written before
})

const seenSql = []
const fakeDb = {
  prepare(sql) {
    seenSql.push(sql)
    return {
      async all() {
        if (/FROM products/.test(sql)) return products
        if (/FROM product_batches/.test(sql)) return []
        if (/FROM branches/.test(sql)) return branches
        if (/FROM branch_stock/.test(sql)) return current
        throw new Error(`Unexpected query: ${sql}`)
      },
    }
  },
}

;(async () => {
  const classified = await catalog.classifyUnifiedStockActions(fakeDb, [
    { _rowNumber: 2, name: 'Serum', barcode: 'ABC', shop: '10', warehouse: '4', date: '08/27/2026' },
    { _rowNumber: 3, name: 'Missing', barcode: '', shop: '-1', date: 'bad' },
  ], '{"stock_action_mode":"reconcile"}')
  assert.strictEqual(classified[0].action, 'update')
  assert.strictEqual(classified[0].data.plan.kind, 'add')
  assert.strictEqual(classified[1].action, 'error')
  assert.ok(seenSql.some((sql) => /FROM branch_stock/.test(sql)))
  assert.ok(seenSql.every((sql) => !/SELECT \*/.test(sql)), 'catalog reads stay narrow')
  console.log('PASS unified stock catalog classification uses bounded narrow reads and blocks invalid rows')
})().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
