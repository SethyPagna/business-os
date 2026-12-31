const { withProductStockGuard } = require('./harness/product_stock_guard.cjs')
// Regression lock: an Add Stock at a NEW COST must never fork a second
// product row carrying the SAME BARCODE.
//
// THE identity rule (lib/productDetailRule.ts) changed on Sep 4 2026: the
// barcode became the only DETAIL, and a differing cost merges instead of
// splitting a child row. Every consumer of productDetailSignature inherited
// that for free. routes/inventory.ts's resolveAddStockTarget did not -- it
// re-implemented the rule inline, kept comparing cost, and then asked
// findIdentityMatch (which excludes the source row, id != @id) to place the
// leftover. With one row on the barcode there was nothing to find, so the add
// fell through to the INSERT and forked a twin.
//
// The live consequence, production Sep 3 2026: "Olay Serum Body Lotion 547ml"
// barcode 075609215322, 28 units received at 17.50 against a row costed 17.00.
// The units and their lot landed on the forked row 47155; the POS resolves the
// barcode to row 4758 and showed Out of Stock over 31 zero lots. Freshly
// received stock became unsellable.
//
// So the assertions below cover BOTH layers, because fixing only the first
// would still leave the till showing zero:
//   * no second row is created, and the quantity lands on the source row;
//   * the BATCH ledger the POS reads agrees with branch_stock afterwards.
//
// Same approach as test-adjust-received-date-pure.cjs: transpile the REAL
// route and lib modules, run them against a real in-memory SQLite with the
// real migrations, and drive the actual Hono app. Notably lib/productIdentity
// is loaded REAL here rather than stubbed to an always-null findIdentityMatch,
// because the sibling-vs-source decision is exactly what is under test -- a
// stub would test the stub.
//
// Run (from cloudflare/): node scripts/test-add-stock-barcode-identity-pure.cjs

const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const assert = require('assert')
const Module = require('module')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const rawDb = openDb(loadAll())
assert.throws(()=>rawDb.prepare("INSERT INTO products(name) VALUES('unadmitted guard control')").run(),/stock_transaction_required/)
const db = {
  prepare(sql) {
    const stmt = rawDb.prepare(sql)
    return {
      get: (params) => stmt.get(params),
      all: (params) => stmt.all(params) ?? [],
      run: (params) => {
        const r = stmt.run(params)
        return { changes: r.meta?.changes ?? 0, lastInsertRowid: Number(r.meta?.last_row_id ?? 0) }
      },
    }
  },
  async batch(items) { return rawDb.batch(items) },
  batchOnce(items) { return this.batch(items) },
  async transaction(fn) { return fn(this) },
}
const fakeEnv = { DB: db }

function transpile(relPath) {
  const sourcePath = path.join(__dirname, '..', 'src', relPath)
  const source = fs.readFileSync(sourcePath, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: sourcePath,
  })
  return { sourcePath, outputText }
}

function loadReal(relPath, requireOverrides = {}) {
  const { sourcePath, outputText } = transpile(relPath)
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === './stockTransaction' || request === '../lib/stockTransaction') return stockTransaction
    if (request in requireOverrides) return requireOverrides[request]
    if (request === '../lib/planTier') return loadReal('lib/planTier.ts')
    return originalLoad.call(this, request, parent, isMain)
  }
  const moduleObj = { exports: {} }
  new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(
    moduleObj.exports, withProductStockGuard(require), moduleObj, sourcePath, path.dirname(sourcePath),
  )
  Module._load = originalLoad
  return moduleObj.exports
}

const batchCode = loadReal('lib/batchCode.ts')
// N14-D: routes/inventory.ts now enforces the shared receipt gate, so the
// real module has to be in the stub map like every other real dependency.
const stockReceiptGate = loadReal('lib/stockReceiptGate.ts')
const stockTransaction = loadReal('lib/stockTransaction.ts')
const stockMutationReceipt = loadReal('lib/stockMutationReceipt.ts', { './schemaObjectProbe': require('./harness/schema_object_probe.cjs'),'./stockTransaction':stockTransaction})
const sqlBinding = loadReal('lib/sqlBinding.ts')
const moneyPrecision = loadReal('lib/moneyPrecision.ts')
const productDetailRule = loadReal('lib/productDetailRule.ts', { './moneyPrecision': moneyPrecision })
// REAL, not stubbed -- see the header. This is the module that decides
// whether a barcode already belongs to another child row.
const productIdentity = loadReal('lib/productIdentity.ts', {
  './sqlBinding': sqlBinding,
  './productDetailRule': productDetailRule,
})
const receivingBranch = loadReal('lib/receivingBranch.ts')
const productBatches = loadReal('lib/productBatches.ts', {
  './receivingBranch': receivingBranch,
  './db': { getDb: () => db },
  './batchCode': batchCode,
  './businessDateWindow': loadReal('lib/businessDateWindow.ts'),
  './sqlBinding': sqlBinding,
  './moneyPrecision': moneyPrecision,
})
const permissions = loadReal('lib/permissions.ts')
const acquisitionCostAccess = loadReal('lib/acquisitionCostAccess.ts', { './permissions': permissions })
const branchRoles = loadReal('lib/branchRoles.ts')
const canonicalBranchIdentity = loadReal('lib/canonicalBranchIdentity.ts', {
  // lib/db.ts re-exports the import maintenance fence; these pure tests never
  // reach it, so the re-export is satisfied with a throwing stand-in, the same
  // way the bulk-delete and import-authority harnesses do.
  './db': loadReal('lib/db.ts', { './importMaintenanceFence': {
    getImportFencedDb: async () => { throw new Error('getImportFencedDb should not be called by this pure test') },
    withImportMaintenanceWriteFence: async () => { throw new Error('withImportMaintenanceWriteFence should not be called by this pure test') },
    isImportMaintenanceFenceError: () => false,
    ImportMaintenanceFenceError: class ImportMaintenanceFenceError extends Error {},
  } }),
  './branchRoles': branchRoles,
})
const businessDateWindow = loadReal('lib/businessDateWindow.ts')
const reportMoneyPrecision = loadReal('lib/reportMoneyPrecision.ts', { './moneyPrecision': moneyPrecision })
const saleMoneyPrecision = loadReal('lib/saleMoneyPrecision.ts', { './moneyPrecision': moneyPrecision })
const promotionRules = loadReal('lib/promotionRules.ts', { './moneyPrecision': moneyPrecision, './businessDateWindow': businessDateWindow })
const saleItemPricing = loadReal('lib/saleItemPricing.ts', { './moneyPrecision': moneyPrecision, './promotionRules': promotionRules, './businessDateWindow': businessDateWindow })
const refundMoneyPrecision = loadReal('lib/refundMoneyPrecision.ts', { './moneyPrecision': moneyPrecision, './saleMoneyPrecision': saleMoneyPrecision })
const customerReturnEntitlement = loadReal('lib/customerReturnEntitlement.ts', {
  './moneyPrecision': moneyPrecision, './refundMoneyPrecision': refundMoneyPrecision,
  './saleItemPricing': saleItemPricing, './saleMoneyPrecision': saleMoneyPrecision,
})
const schemaProbeReal = loadReal('lib/schemaProbe.ts')
const salesAnalytics = loadReal('lib/salesAnalytics.ts', { './saleStatusResolution': require('./harness/sale_status_resolution.cjs'), './schemaProbe': schemaProbeReal,
  './db': { getDb: () => db },
  './removalLosses': loadReal('lib/removalLosses.ts'), './businessDateWindow': businessDateWindow,
  './reportMoneyPrecision': reportMoneyPrecision,
  './customerReturnEntitlement': customerReturnEntitlement,
  './refundMoneyPrecision': refundMoneyPrecision, './saleMoneyPrecision': saleMoneyPrecision,
})
// routes/inventory.ts's per-product revenue/COGS SQL moved into this shared
// ledger (audit sibling:F14); the REAL module, so the route builds real SQL.
const productSalesLedger = loadReal('lib/productSalesLedger.ts', { './salesAnalytics': salesAnalytics })

const FAKE_USER = { id: 1, username: 'tester', role_code: 'admin', name: 'Test User', permissions: JSON.stringify({ inventory: true, product_cost_edit: true, product_cost_view: true }) }

// Sep 6 2026: the owner's low-stock alert setting reaches this module through
// lib/lowStockSettings.ts. The SQL builder is the REAL one -- the clauses
// asserted below are the ones it composes -- while the settings READ answers
// the shipped default, there being no settings row in this harness. The rule
// itself is proven in scripts/test-low-stock-settings-pure.cjs.
const lowStockRule = loadReal('lib/lowStockSettings.ts', { './db': { getDb: () => { throw new Error('no DB in this test') } } })
const lowStockStub = { ...lowStockRule, loadLowStockConfig: async () => lowStockRule.DEFAULT_LOW_STOCK_CONFIG }

// N13: the shared actor / branch kernels these routes now import.
const actorSnapshotKernel = loadReal('lib/actorSnapshot.ts')
// N13: the shared actor / branch kernels these routes now import.
const movementBranchNameKernel = loadReal('lib/movementBranchName.ts')
const movementActorNameKernel = loadReal('lib/movementActorName.ts')
const movementReferenceKernel = loadReal('lib/movementReference.ts')
const movementSearchKernel = loadReal('lib/movementSearch.ts', {
  './movementActorName': movementActorNameKernel,
  './movementBranchName': movementBranchNameKernel,
})
// P3-L6: routes/inventory.ts imports the tagged-stock kernel, so this
// loader has to resolve it too (the paths under test never tag anything;
// they just have to import).
const stockCondition = loadReal('lib/stockCondition.ts')
const damagedLotActions = loadReal('lib/damagedLotActions.ts', {
  './productBatches': productBatches,
  './stockCondition': stockCondition,
  './movementCostSnapshot': loadReal('lib/movementCostSnapshot.ts', { './moneyPrecision': moneyPrecision }),
  './returnsStock': loadReal('lib/returnsStock.ts', { './productBatches': productBatches, './stockCondition': stockCondition }),
  // readTaggedLotGroups now chunks its IN(...) list through this helper
  // (D1's 100-bound-parameter fix); without the override the transpiled
  // require resolves against scripts/ and the whole loader dies.
  './sqlBinding': sqlBinding,
})
const inventoryRoute = loadReal('routes/inventory.ts', { '../lib/schemaObjectProbe': require('./harness/schema_object_probe.cjs'),
  '../lib/continuousReadWindow': loadReal('lib/continuousReadWindow.ts'),
  '../lib/acquisitionCostAccess': acquisitionCostAccess,
  '../lib/inventoryCheckAccess': loadReal('lib/inventoryCheckAccess.ts', { './permissions': permissions, './acquisitionCostAccess': acquisitionCostAccess }),
  '../lib/stockCondition': stockCondition,
  '../lib/damagedLotActions': damagedLotActions,
  '../lib/moneyPrecision': moneyPrecision,
  '../lib/movementCostSnapshot': loadReal('lib/movementCostSnapshot.ts', { './moneyPrecision': moneyPrecision }),
  // inventory.ts imports this TypeScript-only helper; load it through the
  // harness rather than asking Node to resolve a non-existent .js sibling.
  '../lib/transferOperationReceipt': loadReal('lib/transferOperationReceipt.ts'),
  // Transfer planning is covered by its dedicated route/operation suites; this
  // harness drives only /adjust and must still pin the centralized import.
  '../lib/transferOperation': { planTransferOperation: async () => { throw new Error('unrelated transfer path invoked') } },
  // REAL, not stubbed: POST /inventory/transfer now refuses a shop -> warehouse
  // move through this guard, so the fixtures here run through the rejection
  // instead of opting out of it.
  '../lib/branchRoleGuards': loadReal('lib/branchRoleGuards.ts', { './branchRoles': loadReal('lib/branchRoles.ts') }),
  '../lib/canonicalBranchIdentity': canonicalBranchIdentity,
  '../lib/actorSnapshot': actorSnapshotKernel,
  '../lib/movementBranchName': movementBranchNameKernel,
  '../lib/movementActorName': movementActorNameKernel,
  '../lib/movementReference': movementReferenceKernel,
  '../lib/movementSearch': movementSearchKernel,
  '../lib/db': { getDb: () => db },
  // The ordinary maintenance guard is REAL: its statement rides in the same
  // batch as the write and must be the actual SQL, not a stand-in.
  '../lib/businessMaintenanceGuard': loadReal('lib/businessMaintenanceGuard.ts'),
  '../lib/businessDateWindow': businessDateWindow,
  '../lib/salesAnalytics': salesAnalytics,
  '../lib/productSalesLedger': productSalesLedger,
  '../lib/productBatches': productBatches,
  '../lib/receivingBranch': receivingBranch,
  '../lib/branchRedirectWrite': require('./harness/branch_redirect_write.cjs'),
  '../lib/batchCode': batchCode,
  '../lib/stockReceiptGate': stockReceiptGate,
  '../lib/stockSessionMath': loadReal('lib/stockSessionMath.ts', { './moneyPrecision': moneyPrecision }),
  '../lib/schemaProbe': loadReal('lib/schemaProbe.ts'),
  // Migration 0192: runAdjustAction wraps its kernel in the per-line receipt
  // guard, so the real module joins the stub map like every other real
  // dependency. These bodies carry no client_request_id, so the guard hands
  // straight through to the kernel and touches no table.
  '../lib/stockMutationReceipt': stockMutationReceipt,
  // The one shared reason-length cap (lib/stockReason.ts). REAL, not a
  // stub: the point of the module is that every wire measures the same way.
  '../lib/stockReason': loadReal('lib/stockReason.ts'),
  '../lib/stockKindRule': require('./harness/stock-kind-rule.cjs'),
  '../lib/sqlBinding': sqlBinding,
  '../lib/productIdentity': productIdentity,
  // P10-4: the receipt wire re-derives products.cost_price_* from the
  // DISTINCT non-zero active-lot costs after every add -- REAL, not stubbed,
  // since this module writes to products via the same db the fixtures read.
  '../lib/catalogCostRecompute': loadReal('lib/catalogCostRecompute.ts', {
    './db': { getDb: () => db },
    './moneyPrecision': moneyPrecision,
    './productDetailRule': productDetailRule,
  }),
  '../lib/familyPagination': { paginateProductFamilies: async () => ({ items: [], total: 0, page: 1, pageCount: 0 }) },
  '../lib/familyStockStats': { getFamilyStockStats: async () => ({}) },
  '../lib/lowStockSettings': lowStockStub,
  '../lib/auth': { requireAuth: async (c, next) => { c.set('user', FAKE_USER); return next() } },
  '../lib/audit': { audit: async () => {} },
  // Both halves stubbed: the route calls formatStockChangeTelegramLines to
  // build the message before handing it to sendTelegramEvent, and a missing
  // formatter throws inside the waitUntil, which the route swallows and logs
  // -- harmless to the assertions, but it buries the PASS lines in noise.
  '../lib/telegram': { sendTelegramEvent: async () => false, formatStockChangeTelegramLines: () => [] },
  '../lib/permissions': permissions,
  '../lib/reviewGate': { maybeQueueForReview: async () => null },
  '../durable-objects/broadcastHub': { broadcast: async () => {} },
  '../lib/cache': { bumpVersion: async () => {} },
  '../lib/inventoryCheckTasks': { icTasksNamespace: (branchId) => `ic_tasks:${Number(branchId)}` },
  '../lib/productSearchQuery': {
    buildProductSearchQuery: () => ({ hasSearchTerm: false, titleOnly: false }),
    buildFamilyRelevanceOrderSql: (tail) => tail,
  },
  '../lib/searchMatch': {
    // routes/inventory.ts folds Khmer-layout scanner digits in an edited barcode (lane 6.0.938): the REAL fold, not a stand-in.
    foldNativeDigits: loadReal('lib/searchMatch.ts').foldNativeDigits,
    buildFtsMatchExpression: () => "''",
    buildHybridMatchClause: () => '1=1',
    buildIssueStateClauses: () => [],
    buildPartialWordMatchClause: () => '1=1',
    buildShortWordFallbackClause: () => '1=1',
    buildTrigramMatchExpression: () => "''",
    expandAliasCandidates: (value) => [value],
    normalizedHaystackSql: () => "''",
    PRODUCT_SEARCH_COLUMNS: 'id, name',
    PRODUCTS_FTS_BM25_SQL: '0',
    runFuzzyFallbackMatch: async () => [],
    tokenizeSearchTermGroups: () => [],
    tokenizeSearchWords: () => [],
  },
  '../lib/datedStockCountRoute': { parseDatedStockCountEntries: () => ({ error: 'stubbed' }), buildDatedStockCountPlan: () => ({}) },
  '../lib/datedStockCountApply': { applyDatedStockCountPlan: async () => ({}) },
  '../lib/datedStockCountResolve': { parseRawDatedCountRows: () => [], resolveDatedStockCountRows: async () => [] },
  '../lib/datedStockCountDecisions': { applyDatedStockCountDecisions: async () => ({}) },
  '../lib/stockRevert': { applyMovementRevert: async () => ({}) },
})

const app = inventoryRoute.default
const fakeExecutionCtx = { waitUntil: (p) => { p?.catch?.(() => {}) }, passThroughOnException: () => {} }

// N13: POST /adjust requires a client_request_id; unless a case sets its own (to test a retry), give each call a fresh one.
let adjustProbeSeq = 0
const withAdjustId = (body) => (body && !('client_request_id' in body) && !('clientRequestId' in body) ? { client_request_id: 'fixture_probe_' + (++adjustProbeSeq) + '_abcdefgh', ...body } : body)
async function req(body) {
  const res = await app.request('/adjust', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(withAdjustId(body)),
  }, fakeEnv, fakeExecutionCtx)
  return { status: res.status, json: await res.json().catch(() => null) }
}

// The real product row from the production incident, reduced to what the
// identity decision reads. name_key is written explicitly because
// findIdentityMatch keys on it.
const NAME = 'Olay Serum Body Lotion 547ml'
const BARCODE = '075609215322'
const nameKeyOf = (value) => String(value).trim().replace(/\s+/g, ' ').toLowerCase()

function seed() {
  seedStockFixture(rawDb,()=>rawDb.exec('DELETE FROM branch_batch_stock; DELETE FROM product_batches; DELETE FROM branch_stock; DELETE FROM damaged_stock_lots; UPDATE products SET stock_quantity=0; DELETE FROM products; DELETE FROM branches; DELETE FROM inventory_movements;'))
  seedStockFixture(rawDb,()=>rawDb.prepare("INSERT INTO branches (id, name, is_active, is_default) VALUES (2, 'Shop', 1, 1)").run())
  seedStockFixture(rawDb,()=>rawDb.prepare('INSERT INTO products (id, name, name_key, barcode, is_active, is_group, stock_quantity, cost_price_usd, purchase_price_usd, selling_price_usd) VALUES (4758, @name, @nameKey, @barcode, 1, 0, 0, 17.0, 17.0, 22.0)')
    .run({ name: NAME, nameKey: nameKeyOf(NAME), barcode: BARCODE }))
}

const productCount = () => rawDb.prepare('SELECT COUNT(*) AS n FROM products').get({}).n
const rowsOnBarcode = () => rawDb.prepare('SELECT id FROM products WHERE TRIM(barcode) = @b ORDER BY id').all({ b: BARCODE }) ?? []
const branchStockOf = (id) => rawDb.prepare('SELECT COALESCE(SUM(quantity),0) AS q FROM branch_stock WHERE product_id = @id').get({ id }).q
const batchStockOf = (id) => rawDb.prepare('SELECT COALESCE(SUM(bbs.quantity),0) AS q FROM product_batches pb LEFT JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id WHERE pb.variant_product_id = @id').get({ id }).q

const addAtCost = (costUsd, barcode = BARCODE, quantity = 28) => req({
  productId: 4758,
  type: 'add',
  quantity,
  reason: 'Stock received',
  // N14-D: an add is a receipt, so it must name its supplier and the cost the
  // operator paid. Nothing is fabricated here -- the cost IS the cost this add
  // is testing, which is exactly what the identity rule keys on.
  supplierName: 'Bong Long',
  unitCostUsd: costUsd,
  branchId: 2,
  unlockPricing: true,
  pricing: { cost_usd: costUsd, barcode, selling_price_usd: 22.0 },
})

let passed = 0
async function check(name, fn) {
  try {
    await fn()
    console.log('PASS ' + name)
    passed++
  } catch (e) {
    console.log('FAIL ' + name + ' - ' + e.message)
    process.exitCode = 1
  }
}

// The census predicate (stock-state-census cost_usd_over_4dp) as ids: every product, lot or manual cost entry holding a cost over 4 decimals.
const over4 = (c) => `(typeof(${c}) IN ('integer','real') AND ABS(${c} * 10000 - ROUND(${c} * 10000)) > 0.000001)`
const costCensus = () => ({
  products: rawDb.prepare(`SELECT id FROM products WHERE ${['cost_price_usd', 'cost_price_khr', 'purchase_price_usd', 'purchase_price_khr'].map(over4).join(' OR ')} ORDER BY id`).all().map(row => row.id),
  lots: rawDb.prepare(`SELECT id FROM product_batches WHERE ${['unit_cost_usd', 'received_cost_usd'].map(over4).join(' OR ')} ORDER BY id`).all().map(row => row.id),
  entries: rawDb.prepare(`SELECT id FROM product_cost_entries WHERE ${['cost_usd', 'cost_khr', 'previous_cost_usd'].map(over4).join(' OR ')} ORDER BY id`).all().map(row => row.id),
})
const isLongCost = (value) => Math.abs(value * 10000 - Math.round(value * 10000)) > 0.000001

async function main() {
  await check('the actual movement route validates continuous date bounds before any stock test', async () => {
    const response = await app.request('/movements?createdFrom=2026-10-01T17%3A00%3A00Z', {}, fakeEnv, fakeExecutionCtx)
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error, 'createdFrom and createdTo must be provided together')
    const window = loadReal('lib/continuousReadWindow.ts')
    const bounds = window.parseContinuousReadWindow({ createdFrom: '2026-10-01T00:00:00+07:00', createdTo: '2026-10-02T00:00:00+07:00' })
    assert.deepEqual(bounds, { createdFrom: '2026-09-30 17:00:00', createdTo: '2026-10-01 17:00:00' })
    const rows = rawDb.prepare(`WITH fixture(created_at) AS (VALUES ('2026-09-30 16:59:59'), ('2026-09-30T17:00:00Z'), ('2026-10-01 16:59:59'), ('2026-10-01T17:00:00Z')) SELECT created_at FROM fixture WHERE ${window.continuousReadWindowSql('created_at')} ORDER BY created_at`).all(bounds)
    assert.deepEqual(rows.map(row => row.created_at), ['2026-09-30T17:00:00Z', '2026-10-01 16:59:59'])
  })
  await check('an add at a DIFFERENT cost on the SAME barcode does not fork a second row', async () => {
    seed()
    const before = productCount()
    const { status, json } = await addAtCost(17.5)
    assert.equal(status, 200, 'adjust should succeed')
    assert.equal(productCount(), before, 'no new product row may be created for a cost difference')
    assert.equal(json.createdSibling, false, 'createdSibling must be false -- the barcode did not change')
    assert.equal(json.productId, 4758, 'the stock must land on the row the request named')
    assert.equal(rowsOnBarcode().length, 1, 'exactly one row may ever hold this barcode')
  })

  await check('the 28 units land on the source row, where the POS looks for them', async () => {
    assert.equal(branchStockOf(4758), 28, 'branch_stock must carry the received quantity')
  })

  await check('the BATCH ledger agrees with branch_stock -- the half the till reads', async () => {
    // This is the assertion that encodes the reported symptom. Before the fix
    // the units existed in branch_stock on one row and in the batch ledger on
    // another, so the product sheet said 28 and the POS said 0.
    assert.equal(batchStockOf(4758), 28, 'the lot ledger must hold the same 28 units')
    assert.equal(batchStockOf(4758), branchStockOf(4758), 'batch ledger and branch_stock must never disagree')
  })

  await check('repeated adds at further new costs still never fork a row', async () => {
    seed()
    await addAtCost(17.5)
    await addAtCost(19.25)
    await addAtCost(12.0)
    assert.equal(rowsOnBarcode().length, 1, 'three different costs must still be one row')
    assert.equal(branchStockOf(4758), 84, 'every unit must be on the one row')
    assert.equal(batchStockOf(4758), 84, 'and visible to the POS through the lot ledger')
  })

  await check('a genuinely DIFFERENT barcode still forks a child row -- the rule is not disabled', async () => {
    seed()
    const before = productCount()
    const { status, json } = await addAtCost(17.0, '999888777666')
    assert.equal(status, 200)
    assert.equal(productCount(), before + 1, 'a new barcode is a new article and must get its own row')
    assert.equal(json.createdSibling, true, 'createdSibling must be true for a real barcode change')
    assert.notEqual(json.productId, 4758, 'the stock belongs on the new row')
  })

  // cost-4dp: the sibling row copies the SOURCE row's cost when the request names none; a legacy cost over 4 places is stored rounded.
  await check('cost-4dp: the sibling row an add creates stores the copied source cost to 4 places', async () => {
    // The sibling's USD cost is its own lot's figure (0195); the KHR cost has no per-lot figure, so the copy is what is stored.
    for (const [sourceCost, want] of [[4100.12345, 4100.1235], [123.456789, 123.4568], [20500.5, 20500.5]]) {
      seed()
      seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE products SET cost_price_khr=@c, purchase_price_khr=@c WHERE id=4758').run({ c: sourceCost }))
      const { status, json } = await req({ productId: 4758, type: 'add', quantity: 3, reason: 'Stock received', supplierName: 'Bong Long', unitCostUsd: 3, branchId: 2,
        unlockPricing: true, pricing: { barcode: '999888777666', selling_price_usd: 22.0 } })
      assert.equal(status, 200, JSON.stringify(json))
      assert.equal(json.createdSibling, true)
      const sibling = rawDb.prepare('SELECT cost_price_khr c, purchase_price_khr p FROM products WHERE id = @id').get({ id: json.productId })
      assert.deepEqual({ ...sibling }, { c: want, p: want }, 'sibling KHR cost for source ' + sourceCost)
      // Census after the add: the source row keeps its legacy cost on purpose (the add does not rewrite it); the sibling adds no row over 4 decimals.
      assert.deepEqual(costCensus(), { products: isLongCost(sourceCost) ? [4758] : [], lots: [], entries: [] }, 'census after the sibling add, source ' + sourceCost)
      assert.equal(rawDb.prepare('SELECT cost_price_khr c FROM products WHERE id = 4758').get({}).c, sourceCost, 'the source row is not rewritten by the add')
    }
  })

  await check('cost-4dp: the sibling row stores the copied source USD cost to 4 places when no lot figure replaces it', async () => {
    // A $0 lot is not an eligible cost (a derived cost needs a positive lot), so the sibling keeps the cost copied from its source row.
    for (const [sourceCost, want] of [[4.123456, 4.1235], [17.00005, 17.0001], [9.5, 9.5]]) {
      seed()
      seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE products SET cost_price_usd=@c, purchase_price_usd=@c WHERE id=4758').run({ c: sourceCost }))
      const { status, json } = await req({ productId: 4758, type: 'add', quantity: 3, reason: 'Stock received', supplierName: 'Bong Long', unitCostUsd: 0, freeGoods: true, branchId: 2,
        unlockPricing: true, pricing: { barcode: '999888777666', selling_price_usd: 22.0 } })
      assert.equal(status, 200, JSON.stringify(json))
      assert.equal(json.createdSibling, true)
      const sibling = rawDb.prepare('SELECT cost_price_usd c, purchase_price_usd p FROM products WHERE id = @id').get({ id: json.productId })
      assert.deepEqual({ ...sibling }, { c: want, p: want }, 'sibling USD cost for source ' + sourceCost)
      assert.deepEqual(costCensus(), { products: isLongCost(sourceCost) ? [4758] : [], lots: [], entries: [] }, 'census after the sibling add, source ' + sourceCost)
    }
  })

  await check('a different barcode ALREADY held by a sibling routes there instead of making a third row', async () => {
    seed()
    seedStockFixture(rawDb,()=>rawDb.prepare("INSERT INTO products (id, name, name_key, barcode, is_active, is_group, stock_quantity, cost_price_usd, purchase_price_usd, selling_price_usd) VALUES (47155, @name, @nameKey, '999888777666', 1, 0, 0, 30.0, 30.0, 22.0)")
      .run({ name: NAME, nameKey: nameKeyOf(NAME) }))
    const before = productCount()
    const { json } = await addAtCost(17.0, '999888777666')
    assert.equal(productCount(), before, 'the sibling already exists -- no third row')
    assert.equal(json.productId, 47155, 'the stock must go to the row that owns that barcode')
    assert.equal(json.createdSibling, false)
  })

  console.log('\n' + passed + ' passed')
}

main().catch((e) => { console.error(e); process.exitCode = 1 })
