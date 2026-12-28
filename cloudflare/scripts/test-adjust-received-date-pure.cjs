const { withProductStockGuard } = require('./harness/product_stock_guard.cjs')
// D4 (11.28) regression test: manual historical batches through the ONE
// shared stock-add path. POST /inventory/adjust now accepts an optional
// `receivedDate`, and it must flow into lib/productBatches.ts's
// receiveBatchStock -- the same kernel (and the same date->code matching)
// the Receive Batch modal's own route already uses, so "same date = same
// lot" stays one rule across every entry point (Products' StockAdjustModal,
// Inventory's Adjust modal, ReceiveBatchModal).
//
// Same approach as test-returns-batch-restock-pure.cjs: transpile the REAL
// route file and lib/productBatches.ts, run them against a real in-memory
// SQLite database with the real migrations applied, and call the actual
// Hono app.request() the way the real Worker would. Everything with no
// bearing on this behavior (auth/audit/broadcast/cache/search/dated-count
// import) is stubbed to a permissive no-op; the date normalization, batch
// creation/matching and aggregate writes under test are real.
//
// Run (from cloudflare/): node scripts/test-adjust-received-date-pure.cjs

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
let afterDbBatchHook = null
let beforeDbBatchHook = null
// Flatten node:sqlite's run() result the same way lib/db.ts's real
// D1Compat.run() does -- productBatches.ts and inventory.ts rely on
// `result.lastInsertRowid`/`result.changes` at the top level.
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
  async batch(items) {
    if (beforeDbBatchHook) await beforeDbBatchHook(items)
    // Exercise D1's actual atomic batch contract. A later assertion/trigger
    // failure must roll back every earlier statement in the same receipt.
    // Pass results through unmapped, like the real D1Compat.batch() (db.ts)
    // -- flattening to {changes,lastInsertRowid} dropped .meta and made a
    // batched insert's row id read back as 0. Found 2026-09-22.
    const results = await rawDb.batch(items)
    if (afterDbBatchHook) await afterDbBatchHook(items)
    return results
  },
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

// F1 (19 Nov): the route imports the plain Set count statements at call time (outside loadReal's own hook); this harness has no count tables, so that module is a no-op stand-in for the whole file
const F1_STUB = { plainSetCloseStatements: () => ({ statements: [], trailing: [], answer: () => ({}) }), plainSetCountOf: () => 'NULL' }
const loadBeforeF1 = Module._load
Module._load = function (request, parent, isMain) { return request === '../lib/stockSetClosesIssue' ? F1_STUB : loadBeforeF1.apply(this, arguments) }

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
  try {
    new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(
      moduleObj.exports, withProductStockGuard(require), moduleObj, sourcePath, path.dirname(sourcePath),
    )
  } catch (error) {
    error.message = `${error.message} (while loading ${relPath})`
    throw error
  }
  Module._load = originalLoad
  return moduleObj.exports
}

// The REAL date->code module: the route's own validation (normalizeToIsoDate)
// and the assertions below (dateToBatchCode) must be the same code the
// kernel derives lot codes with -- a stub would test the stub.
const batchCode = loadReal('lib/batchCode.ts')
// N14-D: routes/inventory.ts now enforces the shared receipt gate, so the
// real module has to be in the stub map like every other real dependency.
const stockReceiptGate = loadReal('lib/stockReceiptGate.ts')
const stockTransaction = loadReal('lib/stockTransaction.ts')
const stockMutationReceipt = loadReal('lib/stockMutationReceipt.ts', { './schemaObjectProbe': require('./harness/schema_object_probe.cjs'),'./stockTransaction':stockTransaction})
const sqlBinding = loadReal('lib/sqlBinding.ts')
const moneyPrecision = loadReal('lib/moneyPrecision.ts')
const receivingBranch = loadReal('lib/receivingBranch.ts')
const productBatches = loadReal('lib/productBatches.ts', { './db': { getDb: () => db }, './batchCode': batchCode, './businessDateWindow': loadReal('lib/businessDateWindow.ts'), './moneyPrecision': moneyPrecision, './sqlBinding': sqlBinding, './receivingBranch': receivingBranch })
const productDetailRule = loadReal('lib/productDetailRule.ts', { './moneyPrecision': moneyPrecision })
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
// routes/batches.ts imports the shared optimistic-locking helpers; without
// this override the transpiled module's './conflictControl' require resolves
// against scripts/ and the whole test file dies at load time.
const conflictControl = loadReal('lib/conflictControl.ts')
const movementCostSnapshot = loadReal('lib/movementCostSnapshot.ts', { './moneyPrecision': moneyPrecision })
let capturedRevertMovement = null

const FAKE_USER = { id: 1, username: 'tester', role_code: 'admin', name: 'Test User', permissions: JSON.stringify({ inventory: true, products: true, product_cost_edit: true, product_cost_view: true }) }
// products: true -- an unlocked-pricing block that changes a price needs Edit product and the price action (coordinator, 6 Oct 2026);
// these cases test the receipt arithmetic, not that gate (see test-stock-session-selling-price-pure.cjs).

// Only the /adjust path is driven here -- the list/search/dated-count
// endpoints' dependencies are stubbed inert (never called by these checks).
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
// N13: and the actor / receipt kernels the movement readers now import.
const movementActorNameKernel = loadReal('lib/movementActorName.ts')
const movementReferenceKernel = loadReal('lib/movementReference.ts')
// N13 (round 2): the /movements search haystack is built from those same two
// expressions, so the route imports the haystack kernel too.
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
  // inventory.ts imports this TypeScript-only helper; load it through the
  // harness rather than asking Node to resolve a non-existent .js sibling.
  '../lib/transferOperationReceipt': loadReal('lib/transferOperationReceipt.ts'),
  // This contract exercises receive/adjust; fail loudly on accidental transfer.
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
  // routes/inventory.ts buckets movement dates in UTC+7 through the pure
  // businessDateWindow helpers; provide the real module so its date SQL resolves.
  '../lib/businessDateWindow': businessDateWindow,
  '../lib/salesAnalytics': salesAnalytics,
  '../lib/productSalesLedger': productSalesLedger,
  '../lib/productBatches': productBatches,
  '../lib/receivingBranch': receivingBranch,
  '../lib/branchRedirectWrite': require('./harness/branch_redirect_write.cjs'),
  '../lib/batchCode': batchCode,
  '../lib/businessDateWindow': businessDateWindow,
  '../lib/stockReceiptGate': stockReceiptGate,
  '../lib/stockSessionMath': loadReal('lib/stockSessionMath.ts', { './moneyPrecision': moneyPrecision }),
  '../lib/schemaProbe': loadReal('lib/schemaProbe.ts'),
  // Migration 0192: runAdjustAction wraps its kernel in the per-line receipt
  // guard, so the real module joins the stub map like every other real
  // dependency. These bodies carry no client_request_id, so the guard hands
  // straight through to the kernel and touches no table.
  '../lib/stockMutationReceipt': stockMutationReceipt,
  // F1 (19 Nov): the plain Set's count statements are imported when ic_lot_counts is on; this harness has no count tables, so the module is a no-op stand-in
  '../lib/stockSetClosesIssue': { plainSetCloseStatements: () => ({ statements: [], trailing: [], answer: () => ({}) }), plainSetCountOf: () => 'NULL' },
  '../lib/inventoryCheckTasks': { icTasksNamespace: (branchId) => `ic_tasks:${Number(branchId)}` },
  // The one shared reason-length cap (lib/stockReason.ts). REAL, not a
  // stub: the point of the module is that every wire measures the same way.
  '../lib/stockReason': loadReal('lib/stockReason.ts'),
  '../lib/stockKindRule': require('./harness/stock-kind-rule.cjs'),
  '../lib/moneyPrecision': moneyPrecision,
  '../lib/sqlBinding': sqlBinding,
  '../lib/familyPagination': { paginateProductFamilies: async () => ({ items: [], total: 0, page: 1, pageCount: 0 }) },
  '../lib/familyStockStats': { getFamilyStockStats: async () => ({}) },
  '../lib/lowStockSettings': lowStockStub,
  '../lib/auth': { requireAuth: async (c, next) => { c.set('user', FAKE_USER); return next() } },
  '../lib/audit': { audit: async () => {} },
  '../lib/telegram': { sendTelegramEvent: async () => false },
  '../lib/permissions': permissions,
  '../lib/reviewGate': { maybeQueueForReview: async () => null },
  '../durable-objects/broadcastHub': { broadcast: async () => {} },
  '../lib/cache': { bumpVersion: async () => {} },
  // identityBarcodeKey is the REAL fold, not a stub: the add-stock 'same
  // barcode means the SOURCE row' rule is exactly what this file exercises,
  // and stubbing the comparison would make the test agree with itself.
  '../lib/productIdentity': {
    findIdentityMatch: async () => null,
    identityBarcodeKey: productDetailRule.identityBarcodeKey,
  },
  // P10-4: REAL, not stubbed -- the receipt wire re-derives products.cost_price_*
  // from the DISTINCT non-zero active-lot costs after every add, over this
  // same db, so a stub here would hide any regression in that recompute.
  '../lib/catalogCostRecompute': loadReal('lib/catalogCostRecompute.ts', {
    './db': { getDb: () => db },
    './moneyPrecision': moneyPrecision,
    './productDetailRule': productDetailRule,
  }),
  // routes/products.ts + inventory.ts now build their search tail from the
  // one shared implementation (lib/productSearchQuery.ts). These tests
  // exercise write paths, not search, so an inert builder keeps the WHERE
  // unfiltered exactly as the searchMatch stubs above already did.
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
  // Part 553 added the movement-revert path to inventory.ts; these tests
  // exercise receive/adjust, not revert, so an empty stub is honest (the type
  // import is compile-erased, only applyMovementRevert needs a runtime stub).
  '../lib/stockRevert': { applyMovementRevert: async (_db, movement) => {
    capturedRevertMovement = movement
    return { ok: true, revertType: 'remove', quantity: Number(movement.quantity), usedBatchId: null, movementId: Number(movement.id) }
  } },
  '../lib/movementCostSnapshot': movementCostSnapshot,
  '../lib/moneyPrecision': moneyPrecision,
})

const app = inventoryRoute.default

// D4b: the Receive Batch route grows the same explicit-lot pick every
// adjust surface has -- loaded with the same real kernel + real batchCode.
const batchesRoute = loadReal('routes/batches.ts', {
  '../lib/productSupplierGate': loadReal('lib/productSupplierGate.ts'),
  '../lib/acquisitionCostAccess': acquisitionCostAccess,
  '../lib/actorSnapshot': actorSnapshotKernel,
  '../lib/db': { getDb: () => db },
  // The ordinary maintenance guard is REAL: its statement rides in the same
  // batch as the write and must be the actual SQL, not a stand-in.
  '../lib/businessMaintenanceGuard': loadReal('lib/businessMaintenanceGuard.ts'),
  '../lib/auth': { requireAuth: async (c, next) => { c.set('user', FAKE_USER); return next() } },
  '../lib/audit': { audit: async () => {} },
  '../lib/permissions': permissions,
  '../durable-objects/broadcastHub': { broadcast: async () => {} },
  '../lib/cache': { bumpVersion: async () => {} },
  '../lib/productBatches': productBatches,
  '../lib/receivingBranch': receivingBranch,
  '../lib/branchRedirectWrite': require('./harness/branch_redirect_write.cjs'),
  '../lib/batchCode': batchCode,
  '../lib/businessDateWindow': businessDateWindow,
  '../lib/stockReceiptGate': stockReceiptGate,
  '../lib/stockSessionMath': loadReal('lib/stockSessionMath.ts', { './moneyPrecision': moneyPrecision }),
  '../lib/schemaProbe': loadReal('lib/schemaProbe.ts'),
  // Migration 0192: runAdjustAction wraps its kernel in the per-line receipt
  // guard, so the real module joins the stub map like every other real
  // dependency. These bodies carry no client_request_id, so the guard hands
  // straight through to the kernel and touches no table.
  '../lib/stockMutationReceipt': stockMutationReceipt,
  // F1 (19 Nov): the plain Set's count statements are imported when ic_lot_counts is on; this harness has no count tables, so the module is a no-op stand-in
  '../lib/stockSetClosesIssue': { plainSetCloseStatements: () => ({ statements: [], trailing: [], answer: () => ({}) }), plainSetCountOf: () => 'NULL' },
  '../lib/inventoryCheckTasks': { icTasksNamespace: (branchId) => `ic_tasks:${Number(branchId)}` },
  // The one shared reason-length cap (lib/stockReason.ts). REAL, not a
  // stub: the point of the module is that every wire measures the same way.
  '../lib/stockReason': loadReal('lib/stockReason.ts'),
  '../lib/stockKindRule': require('./harness/stock-kind-rule.cjs'),
  '../lib/moneyPrecision': moneyPrecision,
  // K2 Part 416: routes/batches.ts gained the damaged-lots POS lookup;
  // these tests exercise receive/adjust, so an empty stub is honest.
  '../lib/returnsStock': { listOpenDamagedLots: async () => [] },
  '../lib/conflictControl': conflictControl,
  // P10-4: REAL, not stubbed -- see routes/inventory.ts's own override above.
  '../lib/catalogCostRecompute': loadReal('lib/catalogCostRecompute.ts', {
    './db': { getDb: () => db },
    './moneyPrecision': moneyPrecision,
    './productDetailRule': productDetailRule,
  }),
})
const batchesApp = batchesRoute.default

let passed = 0
async function check(name, fn) {
  await fn()
  passed += 1
  console.log(`PASS ${name}`)
}

function seed() {
  seedStockFixture(rawDb,()=>rawDb.exec('DELETE FROM branch_batch_stock; DELETE FROM product_batches; DELETE FROM branch_stock; DELETE FROM damaged_stock_lots; UPDATE products SET stock_quantity=0; DELETE FROM products; DELETE FROM branches; DELETE FROM inventory_movements;'))
  seedStockFixture(rawDb,()=>rawDb.prepare("INSERT INTO branches (id, name, is_active, is_default) VALUES (1, 'Main', 1, 1)").run())
  seedStockFixture(rawDb,()=>rawDb.prepare("INSERT INTO products (id, name, barcode, is_active, stock_quantity, cost_price_usd, cost_price_khr) VALUES (1, 'Widget', 'B123', 1, 0, 10, 40000)").run())
}

const fakeExecutionCtx = { waitUntil: (p) => { p?.catch?.(() => {}) }, passThroughOnException: () => {} }

// N13: POST /adjust requires a client_request_id; unless a case sets its own (to test a retry), give each call a fresh one.
let adjustProbeSeq = 0
const withAdjustId = (body) => (body && !('client_request_id' in body) && !('clientRequestId' in body) ? { client_request_id: 'fixture_probe_' + (++adjustProbeSeq) + '_abcdefgh', ...body } : body)
async function req(method, url, body, targetApp = app) {
  if (url === '/adjust' || url === '/move-row') body = withAdjustId(body)
  const res = await targetApp.request(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body != null ? JSON.stringify(body) : undefined,
  }, fakeEnv, fakeExecutionCtx)
  const json = await res.json().catch(() => null)
  return { status: res.status, json }
}

function batchRows() {
  return rawDb.prepare('SELECT id, batch_key, lot_code, received_at, received_quantity, received_branch_id FROM product_batches ORDER BY id').all() ?? []
}

async function main() {
  await check('the actual movement route refuses invalid continuous timestamps before received-date writes', async () => {
    const response = await app.request('/movements?createdFrom=2026-10-01T24%3A00%3A00Z&createdTo=2026-10-02T00%3A00%3A00Z', {}, fakeEnv, fakeExecutionCtx)
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error, 'createdFrom and createdTo must be valid timestamps')
  })
  await check('add with a historical receivedDate stores the REAL date and derives the lot code from it', async () => {
    seed()
    const { status, json } = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 2, quantity: 5, reason: 'Late stock-in', branchId: 1,
      batchId: 'new', receivedDate: '2025-03-15',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    const rows = batchRows()
    assert.strictEqual(rows.length, 1, 'exactly one lot created')
    assert.strictEqual(rows[0].received_at, '2025-03-15', 'the lot carries the real received date, not today')
    const expectedCode = batchCode.dateToBatchCode('2025-03-15')
    assert.strictEqual(rows[0].lot_code, expectedCode, 'lot code derived from the historical date')
    assert.match(String(expectedCode), /^\d{8}$/, 'batch codes stay numeric MMDDYYYY (Part 388 decision)')
    assert.strictEqual(rows[0].received_quantity, 5)
    assert.strictEqual(rows[0].received_branch_id, 1)
    const aggregate = rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get()
    assert.strictEqual(aggregate.quantity, 5, 'aggregate branch_stock moved with the batch')
    const total = rawDb.prepare('SELECT stock_quantity FROM products WHERE id = 1').get()
    assert.strictEqual(total.stock_quantity, 5, 'denormalized product total moved too')
  })

  await check('a second add with the SAME date (typed dd/mm/yyyy form) tops up that lot instead of creating a twin', async () => {
    const { status, json } = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 2, quantity: 3, reason: 'Late stock-in, same receipt', branchId: 1,
      batchId: 'new', receivedDate: '15/03/2025',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    const rows = batchRows()
    assert.strictEqual(rows.length, 1, 'same date = same lot, one row only (the Receive Batch modal rule)')
    assert.strictEqual(rows[0].received_quantity, 8, 'cumulative received total (0067) counts both receipts')
    const lotQty = rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @id AND branch_id = 1').get({ id: rows[0].id })
    assert.strictEqual(lotQty.quantity, 8)
  })

  await check('new receipt costs use nearest-four units and exact quantity totals, including cumulative lot top-ups', async () => {
    seed()
    const first = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 1.23455,
      quantity: 3, reason: 'precision receipt', branchId: 1, batchId: 'new', receivedDate: '2026-09-13',
    })
    assert.strictEqual(first.status, 200, JSON.stringify(first.json))
    assert.deepStrictEqual({ ...rawDb.prepare('SELECT unit_cost_usd,received_cost_usd FROM product_batches WHERE id=?').get([first.json.batchId]) }, {
      unit_cost_usd: 1.2346, received_cost_usd: 3.7038,
    })
    assert.deepStrictEqual({ ...rawDb.prepare('SELECT unit_cost_usd,total_cost_usd FROM inventory_movements ORDER BY id DESC LIMIT 1').get() }, {
      unit_cost_usd: 1.2346, total_cost_usd: 3.7038,
    })
    const second = await req('POST', '/adjust', {
      productId: 1, type: 'add', unitCostUsd: 0.1, quantity: 0.2,
      reason: 'fractional top-up', branchId: 1, batchId: first.json.batchId, receivedDate: '2026-09-13',
    })
    assert.strictEqual(second.status, 400, 'a different price cannot overwrite the selected existing lot')
    assert.match(second.json.error, /received-date price or override baseline changed/)
    assert.strictEqual(rawDb.prepare('SELECT received_cost_usd FROM product_batches WHERE id=?').get([first.json.batchId]).received_cost_usd, 3.7038)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n, 1, 'rejected repricing writes no movement')
    const pricedReceipt = {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 0.1, quantity: 0.2,
      reason: 'fractional receipt', branchId: 1, batchId: 'new', receivedDate: '2026-09-13',
    }
    const newPrice = await req('POST', '/adjust', pricedReceipt)
    assert.strictEqual(newPrice.status, 200, JSON.stringify(newPrice.json))
    assert.notStrictEqual(newPrice.json.batchId, first.json.batchId, 'new price receives into its own lot')
    const topUp = await req('POST', '/adjust', { ...pricedReceipt, batchId: newPrice.json.batchId })
    assert.strictEqual(topUp.status, 200, JSON.stringify(topUp.json))
    assert.strictEqual(rawDb.prepare('SELECT received_cost_usd FROM product_batches WHERE id=?').get([newPrice.json.batchId]).received_cost_usd, 0.04, 'same-price fractional top-ups accumulate exact cost')
    assert.strictEqual(rawDb.prepare('SELECT received_cost_usd FROM product_batches WHERE id=?').get([first.json.batchId]).received_cost_usd, 3.7038, 'original nearest-four cost remains unchanged')
    assert.strictEqual(rawDb.prepare('SELECT total_cost_usd FROM inventory_movements ORDER BY id DESC LIMIT 1').get().total_cost_usd, 0.02)
  })

  await check('rounded-zero, negative, nonfinite and overflowing receipt costs fail before stock writes', async () => {
    for (const cost of [0.00004, -0.00004, '-0.00004', 'not-a-number', 1e308]) {
      seed()
      const response = await req('POST', '/adjust', {
        productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: cost,
        quantity: 1, reason: 'invalid receipt cost', branchId: 1, batchId: 'new', receivedDate: '2026-09-13',
      })
      assert.strictEqual(response.status, 400, String(cost))
      assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM product_batches').get().n, 0, String(cost))
      assert.strictEqual(rawDb.prepare('SELECT stock_quantity FROM products WHERE id=1').get().stock_quantity, 0, String(cost))
      assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n, 0, String(cost))
    }
    seed()
    const free = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 0.00004, freeGoods: true,
      quantity: 1, reason: 'declared sample', branchId: 1, batchId: 'new', receivedDate: '2026-09-13',
    })
    assert.strictEqual(free.status, 200, JSON.stringify(free.json))
    assert.deepStrictEqual({ ...rawDb.prepare('SELECT unit_cost_usd,received_cost_usd FROM product_batches').get() }, { unit_cost_usd: 0, received_cost_usd: 0 })
    assert.deepStrictEqual({ ...rawDb.prepare('SELECT unit_cost_usd,total_cost_usd FROM inventory_movements').get() }, { unit_cost_usd: 0, total_cost_usd: 0 })
  })

  await check('movement-cost overflow is refused before unlocked pricing can create or update a product', async () => {
    const durableState = () => ({
      products: rawDb.prepare('SELECT id,name,barcode,selling_price_usd,cost_price_usd,cost_price_khr,stock_quantity FROM products ORDER BY id').all(),
      branchStock: rawDb.prepare('SELECT * FROM branch_stock ORDER BY product_id,branch_id').all(),
      batches: rawDb.prepare('SELECT * FROM product_batches ORDER BY id').all(),
      lotStock: rawDb.prepare('SELECT * FROM branch_batch_stock ORDER BY batch_id,branch_id').all(),
      movements: rawDb.prepare('SELECT * FROM inventory_movements ORDER BY id').all(),
    })
    const cases = [
      {
        label: 'explicit USD total', unitCostUsd: 1e9, quantity: 1e9,
        pricing: { selling_price_usd: 4, cost_usd: 1, cost_khr: 0, barcode: 'OVERFLOW-USD' },
      },
    ]
    for (const item of cases) {
      seed()
      const before = durableState()
      const response = await req('POST', '/adjust', {
        productId: 1, type: 'add', supplierName: 'Fixture Supplier', reason: item.label,
        branchId: 1, receivedDate: '2026-09-13', unlockPricing: true, ...item,
      })
      assert.strictEqual(response.status, 400, `${item.label}: ${JSON.stringify(response.json)}`)
      assert.deepStrictEqual(durableState(), before, `${item.label} must precede the sibling/pricing write`)
    }

    seed()
    const before = durableState()
    const locked = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 1e9,
      quantity: 1e9, reason: 'locked overflow', branchId: 1, receivedDate: '2026-09-13',
    })
    assert.strictEqual(locked.status, 400, JSON.stringify(locked.json))
    assert.deepStrictEqual(durableState(), before, 'locked pricing overflow is also a clean client error with no writes')

    seed()
    const initial = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 1e11,
      quantity: 1, reason: 'maximum lot cost', branchId: 1, receivedDate: '2026-09-13',
    })
    assert.strictEqual(initial.status, 200, JSON.stringify(initial.json))
    seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE products SET selling_price_usd=0 WHERE id=1').run())
    const beforeTopUp = durableState()
    const topUp = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 1e11, batchId: initial.json.batchId,
      quantity: 1, reason: 'overflowing cumulative top-up', branchId: 1, receivedDate: '2026-09-13',
      unlockPricing: true, pricing: { selling_price_usd: 99, cost_usd: 1e11, cost_khr: 0, barcode: 'B123' },
    })
    assert.strictEqual(topUp.status, 400, JSON.stringify(topUp.json))
    assert.deepStrictEqual(durableState(), beforeTopUp, 'cumulative overflow must precede the unlocked catalog-price update')
  })

  await check('a new sibling row catalog KHR cost never prices the receipt movement KHR (no catalog fallback, so no KHR overflow)', async () => {
    seed()
    const response = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', reason: 'sibling khr', unitCostUsd: 1, quantity: 1e9,
      branchId: 1, receivedDate: '2026-09-13', unlockPricing: true,
      pricing: { selling_price_usd: 4, cost_usd: 1, cost_khr: 1e9, barcode: 'SIBLING-KHR' },
    })
    assert.strictEqual(response.status, 200, JSON.stringify(response.json))
    assert.strictEqual(response.json.createdSibling, true)
    const movement = rawDb.prepare("SELECT unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr FROM inventory_movements WHERE movement_type='add'").get()
    assert.deepStrictEqual({ ...movement }, { unit_cost_usd: 1, unit_cost_khr: null, total_cost_usd: 1e9, total_cost_khr: null })
  })

  await check('unlocked existing-target receipt, pricing and movement roll back together and retry once', async () => {
    seed()
    const body = {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 1,
      quantity: 1, reason: 'atomic unlocked receipt', branchId: 1, receivedDate: '2026-09-13',
      unlockPricing: true, pricing: { selling_price_usd: 99, cost_usd: 1, cost_khr: 0, barcode: 'B123' },
    }
    const durableState = () => ({
      products: rawDb.prepare('SELECT id,barcode,selling_price_usd,stock_quantity FROM products ORDER BY id').all(),
      branchStock: rawDb.prepare('SELECT * FROM branch_stock ORDER BY product_id,branch_id').all(),
      batches: rawDb.prepare('SELECT id,received_quantity,received_cost_usd FROM product_batches ORDER BY id').all(),
      lotStock: rawDb.prepare('SELECT * FROM branch_batch_stock ORDER BY batch_id,branch_id').all(),
      movements: rawDb.prepare('SELECT * FROM inventory_movements ORDER BY id').all(),
    })
    const before = durableState()
    rawDb.exec(`CREATE TEMP TRIGGER fail_unlocked_price BEFORE UPDATE OF selling_price_usd ON products
      BEGIN SELECT RAISE(ABORT, 'injected unlocked price failure'); END;`)
    const failed = await req('POST', '/adjust', body)
    assert.ok(failed.status >= 400, JSON.stringify(failed.json))
    assert.deepStrictEqual(durableState(), before, 'catalog trigger failure rolls back stock, lot, price and movement together')
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM stock_session_guards').get().n, 0)

    rawDb.exec('DROP TRIGGER fail_unlocked_price')
    const retried = await req('POST', '/adjust', body)
    assert.strictEqual(retried.status, 200, JSON.stringify(retried.json))
    assert.strictEqual(rawDb.prepare('SELECT stock_quantity FROM products WHERE id=1').get().stock_quantity, 1)
    assert.strictEqual(rawDb.prepare('SELECT selling_price_usd FROM products WHERE id=1').get().selling_price_usd, 99)
    assert.strictEqual(rawDb.prepare('SELECT SUM(quantity) quantity FROM branch_batch_stock').get().quantity, 1)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n, 1)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM stock_session_guards').get().n, 0)
  })

  await check('priced lot top-up guards its captured cumulative cost before every stock write', async () => {
    seed()
    const first = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 1,
      quantity: 2, reason: 'first receipt', branchId: 1, batchId: 'new', receivedDate: '2026-09-13',
    })
    assert.strictEqual(first.status, 200, JSON.stringify(first.json))
    const before = {
      product: rawDb.prepare('SELECT stock_quantity FROM products WHERE id=1').get().stock_quantity,
      branch: rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id=1 AND branch_id=1').get().quantity,
      lot: rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=? AND branch_id=1').get([first.json.batchId]).quantity,
      received: rawDb.prepare('SELECT received_quantity FROM product_batches WHERE id=?').get([first.json.batchId]).received_quantity,
      movements: rawDb.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n,
    }
    beforeDbBatchHook = async () => {
      beforeDbBatchHook = null
      seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE product_batches SET received_cost_usd=99 WHERE id=?').run([first.json.batchId]))
    }
    const raced = await req('POST', '/adjust', {
      productId: 1, type: 'add', unitCostUsd: 1, quantity: 1,
      reason: 'stale top-up', branchId: 1, batchId: first.json.batchId, receivedDate: '2026-09-13',
    })
    assert.strictEqual(raced.status, 400, JSON.stringify(raced.json))
    assert.deepStrictEqual({
      product: rawDb.prepare('SELECT stock_quantity FROM products WHERE id=1').get().stock_quantity,
      branch: rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id=1 AND branch_id=1').get().quantity,
      lot: rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=? AND branch_id=1').get([first.json.batchId]).quantity,
      received: rawDb.prepare('SELECT received_quantity FROM product_batches WHERE id=?').get([first.json.batchId]).received_quantity,
      movements: rawDb.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n,
    }, before, 'only the injected competing cost edit survives; receipt stock and ledger writes do not')
    assert.strictEqual(rawDb.prepare('SELECT received_cost_usd FROM product_batches WHERE id=?').get([first.json.batchId]).received_cost_usd, 99)
  })

  await check("an explicit-batch top-up with a DIFFERENT date never rewrites the lot's own received_at (first attribution sticks)", async () => {
    seed()
    const initial = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 2, quantity: 8,
      reason: 'initial receipt', branchId: 1, batchId: 'new', receivedDate: '2025-03-15',
    })
    assert.strictEqual(initial.status, 200, JSON.stringify(initial.json))
    const before = batchRows()[0]
    const { status, json } = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 2, quantity: 2, reason: 'Top-up', branchId: 1,
      batchId: before.id, receivedDate: '2024-01-01',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    const rows = batchRows()
    assert.strictEqual(rows.length, 1, 'still one lot -- the date must not have spawned a twin')
    assert.strictEqual(rows[0].received_at, '2025-03-15', 'received_at unchanged by the later top-up')
    assert.strictEqual(rows[0].received_quantity, 10)
  })

  await check('an unreadable receivedDate is refused (400) and writes NOTHING -- never silently today', async () => {
    const rowsBefore = batchRows()
    const aggBefore = rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get().quantity
    const { status } = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 2, quantity: 4, reason: 'Bad date', branchId: 1,
      batchId: 'new', receivedDate: 'not-a-date',
    })
    assert.strictEqual(status, 400, 'refused, not defaulted')
    assert.deepStrictEqual(batchRows(), rowsBefore, 'no batch row appeared')
    const aggAfter = rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get().quantity
    assert.strictEqual(aggAfter, aggBefore, 'no stock moved')
  })

  // S4-33 / a2 datefmt (Sep 6 2026). The owner: "i asked to change already
  // dd/mm/yyyy. this is the rule moving forward." This endpoint is fed by
  // InventoryStockModals' DateEntryInput, which is day-first, but the route
  // used to re-read a slash date MONTH-first -- so the one date the screen
  // and the server disagree about was stored wrong with nothing to show it.
  //
  // 03/09/2026 is the discriminating input: both fields are <= 12, so BOTH
  // readings produce a real date and only the stored value tells them apart.
  // Day-first = 3 September. Month-first = 9 March.
  await check('a typed slash date is read the way the field that produced it writes: day first', async () => {
    seed()
    const { status, json } = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 2, quantity: 1, reason: 'Day-first receipt', branchId: 1,
      batchId: 'new', receivedDate: '03/09/2026',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    const rows = batchRows()
    assert.strictEqual(rows[0].received_at, '2026-09-03', '03/09/2026 is 3 September, not 9 March')
    assert.strictEqual(rows[0].lot_code, '09032026', 'the lot IDENTIFIER stays MMDDYYYY, cut from the day-first date')
  })

  // Positive control: without this, the assertion above would also pass on a
  // parser that accepted BOTH orders and happened to try day-first first.
  // One order is accepted and the other must fail loudly -- 15 cannot be a
  // month, so the old month-first form is now simply not a date here.
  await check('the month-first form this endpoint used to accept is now refused, not silently re-read', async () => {
    seed()
    const rowsBefore = batchRows()
    const { status } = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 2, quantity: 1, reason: 'Month-first receipt', branchId: 1,
      batchId: 'new', receivedDate: '03/15/2025',
    })
    assert.strictEqual(status, 400, 'exactly one order is accepted; the other fails loudly rather than guessing')
    assert.deepStrictEqual(batchRows(), rowsBefore, 'nothing was written')
  })
  await check('an add with NO receivedDate keeps the existing default: today (UTC day), pinned', async () => {
    seed()
    const { status, json } = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 2, quantity: 2, reason: 'Ordinary receipt', branchId: 1, batchId: 'new',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    const todayIso = businessDateWindow.businessToday()
    const rows = batchRows()
    assert.strictEqual(rows.length, 1)
    assert.strictEqual(rows[0].received_at, todayIso, 'absent date still means "received today", unchanged behavior')
    assert.strictEqual(rows[0].lot_code, batchCode.dateToBatchCode(todayIso))
  })

  await check('D4b: POST /api/batches with an explicit batch_id tops up that exact lot and keeps its received_at', async () => {
    seed()
    const first = await req('POST', '/', {
      client_request_id: 'dated-receive-new-0001',
      product_id: 1, branch_id: 1, quantity: 6, received_date: '2025-02-10',
      // POST /api/batches is a receipt wire, so it now states who the goods
      // came from and what they cost (lib/stockReceiptGate.ts).
      supplier_name: 'Fixture Supplier', unit_cost_usd: 2,
    }, batchesApp)
    assert.strictEqual(first.status, 200, JSON.stringify(first.json))
    const lot = batchRows()[0]
    assert.strictEqual(lot.received_at, '2025-02-10')
    const topUp = await req('POST', '/', {
      client_request_id: 'dated-receive-topup-0001',
      // The named lot already carries 'Fixture Supplier', so the supplier half
      // is answered by the lot; the cost half never is.
      product_id: 1, branch_id: 1, quantity: 4, batch_id: lot.id, received_date: '2026-08-01', unit_cost_usd: 2,
    }, batchesApp)
    assert.strictEqual(topUp.status, 200, JSON.stringify(topUp.json))
    const rows = batchRows()
    assert.strictEqual(rows.length, 1, 'the explicit pick must not have spawned a twin from the different date')
    assert.strictEqual(rows[0].received_at, '2025-02-10', "the lot's own received date stays (first attribution sticks)")
    assert.strictEqual(rows[0].received_quantity, 10, 'cumulative received total counts both receipts')
    const lotQty = rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @id AND branch_id = 1').get({ id: rows[0].id })
    assert.strictEqual(lotQty.quantity, 10)
  })

  await check("D4b: a batch_id belonging to a DIFFERENT product is refused (400), nothing written", async () => {
    seedStockFixture(rawDb,()=>rawDb.prepare("INSERT INTO products (id, name, is_active, stock_quantity) VALUES (2, 'Other', 1, 0)").run())
    const foreign = batchRows()[0]
    const aggBefore = rawDb.prepare('SELECT stock_quantity FROM products WHERE id = 2').get().stock_quantity
    const { status } = await req('POST', '/', {
      client_request_id: 'dated-receive-mismatch-0001',
      product_id: 2, branch_id: 1, quantity: 3, batch_id: foreign.id,
    }, batchesApp)
    assert.strictEqual(status, 400, 'a caller mistake answers 400, not an unhandled 500')
    const aggAfter = rawDb.prepare('SELECT stock_quantity FROM products WHERE id = 2').get().stock_quantity
    assert.strictEqual(aggAfter, aggBefore, 'no stock moved onto the wrong product')
    assert.strictEqual(batchRows().length, 1, 'no batch row appeared')
  })

  await check("D4's transfer rule source pin: branch transfers never set/change a product barcode", async () => {
    const branchesSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'branches.ts'), 'utf8')
    // The whole file must contain no UPDATE that assigns products.barcode --
    // transfers may SELECT barcode (identity matching reads it) but only
    // create/add/adjust flows are allowed to write one (11.28).
    assert.ok(!/UPDATE\s+products\s+SET[^;]*?\bbarcode\s*=/is.test(branchesSrc), 'no products UPDATE in branches.ts assigns barcode')
    const transferStart = branchesSrc.indexOf("app.post('/transfer'")
    assert.ok(transferStart > -1, 'transfer route present')
    const nextRoute = branchesSrc.indexOf('app.', transferStart + 1)
    const transferSrc = branchesSrc.slice(transferStart, nextRoute === -1 ? undefined : nextRoute)
    assert.ok(!/INSERT\s+INTO\s+products\b/i.test(transferSrc), 'a transfer never creates a product row (so it cannot mint a new barcode either)')
  })

  // REWRITTEN 2026-09-04 (was: "fast stock-in changed cost creates a same-name
  // variant..."). That assertion encoded the PRE-Sep-4 identity rule, under
  // which cost was a DETAIL and a changed cost forked a child row. The owner's
  // Sep-4 ruling reversed it -- "only diffeerent barcode creates new child
  // row... rest merge" -- and lib/productDetailRule.ts's productDetailSignature
  // has been barcode-only ever since. This assertion was never updated with it.
  //
  // Leaving it green would have meant locking in a live defect: in production
  // on Sep 3 this exact path forked "Olay Serum Body Lotion 547ml" onto a
  // second row sharing barcode 075609215322, stranding 28 received units where
  // the POS could not see them. Note too that the very next check below --
  // "same barcode + same batch shares the option" -- already asserted the
  // OPPOSITE outcome for the same barcode with a changed cost. The two only
  // disagreed because identity accidentally depended on whether a lot already
  // existed for that date; both now resolve to the same row.
  //
  // The receipt/session metadata coverage is kept intact, just pointed at the
  // row the stock actually lands on, and the sibling path this used to cover
  // is preserved in the check after it by changing the BARCODE instead, which
  // is what forks a row now.
  await check('fast stock-in at a changed cost stays on the SAME row and keeps receipt/session metadata', async () => {
    seed()
    seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE products SET cost_price_usd = 1, purchase_price_usd = 1, selling_price_usd = 4 WHERE id = 1').run())
    const { status, json } = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 2, quantity: 7, reason: 'Stock-in session', branchId: 1,
      unlockPricing: true, receivedDate: '2026-08-20', expiryDate: '2027-08-20',
      unitCostUsd: 2.5, paymentStatus: 'paid', sessionId: 98765,
      supplierName: 'Variant Supplier',
      pricing: { selling_price_usd: 4, cost_usd: 2.5, cost_khr: 0, barcode: 'B123' },
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(json.createdSibling, false, 'a cost change is not an identity change')
    assert.strictEqual(json.productId, 1)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) AS n FROM products').get().n, 1, 'no twin row on the same barcode')
    const row = rawDb.prepare('SELECT name, cost_price_usd, stock_quantity FROM products WHERE id = ?').get([json.productId])
    assert.strictEqual(row.name, 'Widget')
    // P10-4 (owner ruling 2026-09-16): products.cost_price_* is now
    // RE-DERIVED from the product's own active lots after every receipt --
    // this product's only active lot is the fresh one at 2.5, so the
    // catalog cost follows it rather than staying pinned at the old
    // manually-set 1. (Was: "the receipt cost belongs to the lot, not the
    // catalog row" -- that was the pre-P10-4 behaviour this fix replaces.)
    assert.strictEqual(row.cost_price_usd, 2.5, 'catalog cost re-derived from the single active lot')
    assert.strictEqual(row.stock_quantity, 7)
    const batch = rawDb.prepare('SELECT expiry_date, unit_cost_usd, supplier_name FROM product_batches WHERE variant_product_id = ?').get([json.productId])
    assert.strictEqual(batch.expiry_date, '2027-08-20')
    assert.strictEqual(batch.unit_cost_usd, 2.5, 'the receipt cost is recorded on the lot')
    assert.strictEqual(batch.supplier_name, 'Variant Supplier')
    const movement = rawDb.prepare('SELECT reference_id, product_id FROM inventory_movements ORDER BY id DESC LIMIT 1').get()
    assert.strictEqual(movement.reference_id, 98765)
    assert.strictEqual(movement.product_id, json.productId)
  })

  await check('fast stock-in at a changed BARCODE does create a same-name variant and carries the metadata onto it', async () => {
    seed()
    seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE products SET cost_price_usd = 1, purchase_price_usd = 1, selling_price_usd = 4 WHERE id = 1').run())
    const { status, json } = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 2, quantity: 7, reason: 'Stock-in session', branchId: 1,
      unlockPricing: true, receivedDate: '2026-08-20', expiryDate: '2027-08-20',
      unitCostUsd: 2.5, paymentStatus: 'paid', sessionId: 98765,
      supplierName: 'Variant Supplier',
      pricing: { selling_price_usd: 4, cost_usd: 2.5, cost_khr: 0, barcode: 'B999' },
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(json.createdSibling, true, 'a different barcode IS a different article')
    assert.notStrictEqual(json.productId, 1)
    const sibling = rawDb.prepare('SELECT name, barcode, cost_price_usd, stock_quantity FROM products WHERE id = ?').get([json.productId])
    assert.strictEqual(sibling.name, 'Widget', 'the variant stays in the same name group')
    assert.strictEqual(sibling.barcode, 'B999')
    assert.strictEqual(sibling.cost_price_usd, 2.5, 'a NEW row is created carrying the entered cost')
    assert.strictEqual(sibling.stock_quantity, 7)
    const batch = rawDb.prepare('SELECT expiry_date, unit_cost_usd, supplier_name FROM product_batches WHERE variant_product_id = ?').get([json.productId])
    assert.strictEqual(batch.expiry_date, '2027-08-20')
    assert.strictEqual(batch.unit_cost_usd, 2.5)
    assert.strictEqual(batch.supplier_name, 'Variant Supplier')
    const movement = rawDb.prepare('SELECT reference_id, product_id FROM inventory_movements ORDER BY id DESC LIMIT 1').get()
    assert.strictEqual(movement.reference_id, 98765)
    assert.strictEqual(movement.product_id, json.productId)
  })

  await check('unlock-pricing stores every new cost to 4 places: explicit ones, and the source row cost it inherits when none is named (cost-4dp)', async () => {
    seed()
    seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE products SET cost_price_usd=2.345678,cost_price_khr=123.456789,selling_price_usd=4 WHERE id=1').run())
    const explicit = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 1,
      quantity: 1, reason: 'explicit new costs', branchId: 1, unlockPricing: true, receivedDate: '2026-09-10',
      pricing: { selling_price_usd: 4, cost_usd: 1.23455, cost_khr: 0.00005, barcode: 'B-EXPLICIT' },
    })
    assert.strictEqual(explicit.status, 200, JSON.stringify(explicit.json))
    // U-cost (0195, 2026-09-25): the new row's USD catalog cost is the one its
    // lots on hand derive -- here its single $1.00 lot -- not the separately
    // typed 1.23455; KHR (no per-lot figure) still keeps the normalized entry.
    assert.deepStrictEqual({ ...rawDb.prepare('SELECT cost_price_usd,cost_price_khr FROM products WHERE id=?').get([explicit.json.productId]) }, {
      cost_price_usd: 1, cost_price_khr: 0.0001,
    })
    const omitted = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 1,
      quantity: 1, reason: 'inherit historical costs', branchId: 1, unlockPricing: true, receivedDate: '2026-09-11',
      pricing: { selling_price_usd: 4, barcode: 'B-INHERITED' },
    })
    assert.strictEqual(omitted.status, 200, JSON.stringify(omitted.json))
    assert.deepStrictEqual({ ...rawDb.prepare('SELECT cost_price_usd,cost_price_khr FROM products WHERE id=?').get([omitted.json.productId]) }, {
      cost_price_usd: 1, cost_price_khr: 123.4568, // USD: its $1.00 lot (0195); KHR: inherited from the source's 123.456789, stored to 4 places
    })
    const countBefore = rawDb.prepare('SELECT COUNT(*) n FROM products').get().n
    const denied = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 1,
      quantity: 1, reason: 'negative explicit cost', branchId: 1, unlockPricing: true, receivedDate: '2026-09-12',
      pricing: { selling_price_usd: 4, cost_usd: -0.00004, barcode: 'B-DENIED' },
    })
    assert.strictEqual(denied.status, 400)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) n FROM products').get().n, countBefore)
  })

  await check('same barcode + same day shares the product but distinct prices retain separate lots and mean catalog cost', async () => {
    seed()
    seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE products SET cost_price_usd = 1, purchase_price_usd = 1, selling_price_usd = 4 WHERE id = 1').run())
    const first = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 2, quantity: 2, reason: 'first receipt', branchId: 1,
      receivedDate: '2026-08-20', unitCostUsd: 1,
    })
    assert.strictEqual(first.status, 200, JSON.stringify(first.json))
    const second = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 2, quantity: 3, reason: 'second receipt', branchId: 1,
      unlockPricing: true, receivedDate: '2026-08-20', unitCostUsd: 2.5,
      pricing: { selling_price_usd: 3, cost_usd: 2.5, cost_khr: 0, barcode: 'B123' },
    })
    assert.strictEqual(second.status, 200, JSON.stringify(second.json))
    assert.strictEqual(second.json.productId, 1)
    assert.strictEqual(second.json.createdSibling, false)
    assert.strictEqual(rawDb.prepare('SELECT COUNT(*) AS n FROM products').get().n, 1)
    assert.strictEqual(rawDb.prepare('SELECT cost_price_usd FROM products WHERE id = 1').get().cost_price_usd, 1.9, 'catalog cost is the on-hand quantity-weighted mean (2 x 1 + 3 x 2.5) / 5, not last receipt and not the distinct mean 1.75 (owner, 2026-09-25)')
    assert.strictEqual(rawDb.prepare('SELECT selling_price_usd FROM products WHERE id = 1').get().selling_price_usd, 4, 'merge keeps the highest selling price')
    const lots = rawDb.prepare('SELECT received_quantity, received_cost_usd, unit_cost_usd FROM product_batches WHERE variant_product_id = 1 ORDER BY id').all()
    assert.deepStrictEqual(lots.map(lot => ({ ...lot })), [
      { received_quantity: 2, received_cost_usd: 2, unit_cost_usd: 1 },
      { received_quantity: 3, received_cost_usd: 7.5, unit_cost_usd: 2.5 },
    ])
    assert.deepStrictEqual(
      rawDb.prepare("SELECT unit_cost_usd, total_cost_usd FROM inventory_movements WHERE movement_type = 'add' ORDER BY id").all().map((row) => ({ ...row })),
      [{ unit_cost_usd: 1, total_cost_usd: 2 }, { unit_cost_usd: 2.5, total_cost_usd: 7.5 }],
      'each receipt movement retains its own historical cost',
    )
  })

  await check('adjustment cost snapshots preserve explicit zero; a blank correction cost is unknown, never the catalog cost', async () => {
    seed()
    const free = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 0, freeGoods: true,
      quantity: 1, reason: 'sample', branchId: 1, batchId: 'new', receivedDate: '2026-08-01',
    })
    assert.strictEqual(free.status, 200, JSON.stringify(free.json))
    seedStockFixture(rawDb,()=>rawDb.prepare(`INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,is_active,batch_number,unit_cost_usd)
      VALUES(501,1,'0501','0501','2026-05-01',1,9,NULL)`).run())
    const correction = await req('POST', '/adjust', {
      productId: 1, type: 'add', attribution: 'correction', quantity: 2, reason: 'count correction', branchId: 1, batchId: 501,
    })
    assert.strictEqual(correction.status, 200, JSON.stringify(correction.json))
    assert.deepStrictEqual(
      rawDb.prepare("SELECT unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr FROM inventory_movements WHERE movement_type IN ('add','adjustment') ORDER BY id").all().map((row) => ({ ...row })),
      [
        { unit_cost_usd: 0, unit_cost_khr: 0, total_cost_usd: 0, total_cost_khr: 0 },
        { unit_cost_usd: null, unit_cost_khr: null, total_cost_usd: null, total_cost_khr: null },
      ],
      'zero is an explicit action fact; a correction on a lot with no recorded cost is unknown, not the catalog 10 / 40000',
    )
  })

  await check('a correction never makes a new received date: nothing is written, whatever the catalog says', async () => {
    seed()
    seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE products SET cost_price_usd=2.345678 WHERE id=1').run())
    const correction = await req('POST', '/adjust', {
      productId: 1, type: 'add', attribution: 'correction', quantity: 2,
      reason: 'historical precision correction', branchId: 1, batchId: 'new', receivedDate: '2026-08-03',
    })
    assert.deepStrictEqual([correction.status, correction.json.code], [400, 'stock_date_required'], JSON.stringify(correction.json))
    assert.strictEqual(rawDb.prepare('SELECT (SELECT COUNT(*) FROM product_batches) + (SELECT COUNT(*) FROM inventory_movements) AS n').get().n, 0)
  })

  await check('remove snapshots the quantity-weighted FIFO lot cost; lots hold no KHR, so KHR stays unknown', async () => {
    seed()
    for (const receipt of [
      { quantity: 2, unitCostUsd: 4, receivedDate: '2026-07-01' },
      { quantity: 2, unitCostUsd: 10, receivedDate: '2026-07-02' },
    ]) {
      const added = await req('POST', '/adjust', {
        productId: 1, type: 'add', supplierName: 'Fixture Supplier', reason: 'receipt', branchId: 1, batchId: 'new', ...receipt,
      })
      assert.strictEqual(added.status, 200, JSON.stringify(added.json))
    }
    const removed = await req('POST', '/adjust', { productId: 1, type: 'remove', quantity: 3, reason: 'damaged', stock_reason: 'Broken', branchId: 1 })
    assert.strictEqual(removed.status, 200, JSON.stringify(removed.json))
    const movement = rawDb.prepare("SELECT unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr FROM inventory_movements WHERE movement_type='remove' ORDER BY id DESC LIMIT 1").get()
    assert.deepStrictEqual({ ...movement }, { unit_cost_usd: 6, unit_cost_khr: null, total_cost_usd: 18, total_cost_khr: null })
  })

  await check('remove cost is captured before the lot decrement and cannot race a later lot-cost edit', async () => {
    seed()
    const added = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 4,
      quantity: 3, reason: 'receipt', branchId: 1, batchId: 'new', receivedDate: '2026-07-03',
    })
    assert.strictEqual(added.status, 200, JSON.stringify(added.json))
    const batchId = added.json.batchId
    afterDbBatchHook = async (items) => {
      if (!items.some((item) => /UPDATE branch_batch_stock SET quantity/i.test(item.sql))) return
      afterDbBatchHook = null
      seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE product_batches SET unit_cost_usd=99 WHERE id=?').run([batchId]))
    }
    const removed = await req('POST', '/adjust', { productId: 1, type: 'remove', quantity: 2, reason: 'race fixture', stock_reason: 'Missing', branchId: 1, batchId })
    afterDbBatchHook = null
    assert.strictEqual(removed.status, 200, JSON.stringify(removed.json))
    assert.strictEqual(rawDb.prepare('SELECT unit_cost_usd FROM product_batches WHERE id=?').get([batchId]).unit_cost_usd, 99, 'fixture changed lot cost after decrement')
    const movement = rawDb.prepare("SELECT unit_cost_usd,total_cost_usd FROM inventory_movements WHERE movement_type='remove' ORDER BY id DESC LIMIT 1").get()
    assert.deepStrictEqual({ ...movement }, { unit_cost_usd: 4, total_cost_usd: 8 }, 'movement kept the pre-write lot cost')
  })

  await check('captured FIFO plan ignores a newly received earlier lot and keeps its original cost allocation', async () => {
    seed()
    const added = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 4,
      quantity: 3, reason: 'receipt', branchId: 1, batchId: 'new', receivedDate: '2026-07-03',
    })
    assert.strictEqual(added.status, 200, JSON.stringify(added.json))
    const originalBatchId = added.json.batchId
    beforeDbBatchHook = async (items) => {
      if (!items.some((item) => /captured_batch_allocation_conflict/.test(item.sql))) return
      beforeDbBatchHook = null
      seedStockFixture(rawDb,()=>rawDb.prepare(`INSERT INTO product_batches(variant_product_id,batch_key,lot_code,received_at,is_active,batch_number,unit_cost_usd)
        VALUES(1,'earlier','earlier','2026-01-01',1,99,99)`).run())
      const newId = rawDb.prepare('SELECT last_insert_rowid() AS id').get().id
      seedStockFixture(rawDb,()=>rawDb.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,1,1)').run([newId]))
      seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE branch_stock SET quantity=quantity+1 WHERE product_id=1 AND branch_id=1').run())
      seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE products SET stock_quantity=stock_quantity+1 WHERE id=1').run())
    }
    const removed = await req('POST', '/adjust', { productId: 1, type: 'remove', quantity: 2, reason: 'new lot race', stock_reason: 'Missing', branchId: 1 })
    beforeDbBatchHook = null
    assert.strictEqual(removed.status, 200, JSON.stringify(removed.json))
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=? AND branch_id=1').get([originalBatchId]).quantity, 1)
    assert.strictEqual(rawDb.prepare("SELECT bbs.quantity FROM branch_batch_stock bbs JOIN product_batches pb ON pb.id=bbs.batch_id WHERE pb.batch_key='earlier'").get().quantity, 1, 'new FIFO lot was not silently substituted into the captured plan')
    const movement = rawDb.prepare("SELECT unit_cost_usd,total_cost_usd FROM inventory_movements WHERE movement_type='remove' ORDER BY id DESC LIMIT 1").get()
    assert.deepStrictEqual({ ...movement }, { unit_cost_usd: 4, total_cost_usd: 8 })
  })

  await check('captured FIFO availability conflict aborts its whole decrement batch before movement publication', async () => {
    seed()
    const added = await req('POST', '/adjust', {
      productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 4,
      quantity: 3, reason: 'receipt', branchId: 1, batchId: 'new', receivedDate: '2026-07-04',
    })
    assert.strictEqual(added.status, 200, JSON.stringify(added.json))
    const batchId = added.json.batchId
    beforeDbBatchHook = async (items) => {
      if (!items.some((item) => /captured_batch_allocation_conflict/.test(item.sql))) return
      beforeDbBatchHook = null
      seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE branch_batch_stock SET quantity=1 WHERE batch_id=? AND branch_id=1').run([batchId]))
      seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE branch_stock SET quantity=1 WHERE product_id=1 AND branch_id=1').run())
      seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE products SET stock_quantity=1 WHERE id=1').run())
    }
    const beforeMovements = rawDb.prepare("SELECT COUNT(*) AS n FROM inventory_movements WHERE movement_type='remove'").get().n
    const removed = await req('POST', '/adjust', { productId: 1, type: 'remove', quantity: 2, reason: 'availability race', stock_reason: 'Missing', branchId: 1 })
    beforeDbBatchHook = null
    // SCAN1 STK-C: a refused in-batch guard is a CONFLICT (nothing was
    // written; refresh and retry), answered 409 with a code the frontend
    // translates -- it used to surface as a 400 carrying SQLite's raw
    // "malformed JSON" text. scripts/test-stock-remove-atomic-pure.cjs pins
    // the rest of that contract.
    assert.strictEqual(removed.status, 409, JSON.stringify(removed.json))
    assert.strictEqual(removed.json.code, 'stock_removal_conflict')
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=? AND branch_id=1').get([batchId]).quantity, 1, 'failed exact plan applied no partial decrement')
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) AS n FROM inventory_movements WHERE movement_type='remove'").get().n, beforeMovements, 'failed exact plan published no movement')
  })

  await check('set-down is priced at its lot cost; a set-up correction names an existing lot and is priced at that lot', async () => {
    seed()
    const seeded = await req('POST', '/adjust', { productId: 1, type: 'add', quantity: 5, supplierName: 'Fixture Supplier', unitCostUsd: 10, reason: 'seed count', branchId: 1 })
    assert.strictEqual(seeded.status, 200, JSON.stringify(seeded.json))
    seedStockFixture(rawDb,()=>rawDb.prepare('DELETE FROM inventory_movements').run())
    const down = await req('POST', '/adjust', { productId: 1, type: 'set', quantity: 2, reason: 'counted', stock_reason: 'Correction', branchId: 1 })
    assert.strictEqual(down.status, 200, JSON.stringify(down.json))
    const undated = await req('POST', '/adjust', { productId: 1, type: 'set', quantity: 7, attribution: 'correction', reason: 'recounted', branchId: 1 })
    assert.deepStrictEqual([undated.status, undated.json.code], [400, 'stock_date_required'])
    const up = await req('POST', '/adjust', { productId: 1, type: 'set', quantity: 7, attribution: 'correction', reason: 'recounted', branchId: 1, batchId: seeded.json.batchId })
    assert.strictEqual(up.status, 200, JSON.stringify(up.json))
    assert.deepStrictEqual(
      rawDb.prepare("SELECT movement_type, quantity, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr FROM inventory_movements ORDER BY id").all().map((row) => ({ ...row })),
      [
        { movement_type: 'remove', quantity: 3, unit_cost_usd: 10, unit_cost_khr: null, total_cost_usd: 30, total_cost_khr: null },
        { movement_type: 'adjustment', quantity: 5, unit_cost_usd: 10, unit_cost_khr: null, total_cost_usd: 50, total_cost_khr: null },
      ],
    )
  })

  await check('revert route loads the original cost snapshot and denies review-tier writes before any apply', async () => {
    seed()
    seedStockFixture(rawDb,()=>rawDb.prepare(`INSERT INTO inventory_movements(product_id,product_name,branch_id,branch_name,movement_type,quantity,unit_cost_usd,unit_cost_khr,total_cost_usd,total_cost_khr,reason)
      VALUES(1,'Widget',1,'Main','add',2,3.5,14000,7,28000,'receipt')`).run())
    const id = rawDb.prepare('SELECT id FROM inventory_movements ORDER BY id DESC LIMIT 1').get().id
    capturedRevertMovement = null
    const allowed = await req('POST', `/movements/${id}/revert`, {})
    assert.strictEqual(allowed.status, 200, JSON.stringify(allowed.json))
    assert.deepStrictEqual(
      {
        unit_cost_usd: capturedRevertMovement.unit_cost_usd,
        unit_cost_khr: capturedRevertMovement.unit_cost_khr,
        total_cost_usd: capturedRevertMovement.total_cost_usd,
        total_cost_khr: capturedRevertMovement.total_cost_khr,
      },
      { unit_cost_usd: 3.5, unit_cost_khr: 14000, total_cost_usd: 7, total_cost_khr: 28000 },
    )
    capturedRevertMovement = null
    FAKE_USER.role_code = 'manager' // admins bypass the Review tier, so the tier refusal needs a non-admin
    FAKE_USER.permissions = JSON.stringify({ inventory: 'review', product_cost_edit: true, product_cost_view: true })
    const denied = await req('POST', `/movements/${id}/revert`, {})
    FAKE_USER.permissions = JSON.stringify({ inventory: true, product_cost_edit: true, product_cost_view: true })
    FAKE_USER.role_code = 'admin'
    assert.strictEqual(denied.status, 403)
    assert.strictEqual(capturedRevertMovement, null, 'permission refusal happens before the revert kernel')
  })

  await check('move-row drains the source lots and receives a fresh lot on the destination (no ledger drift)', async () => {
    seed()
    seedStockFixture(rawDb,()=>rawDb.prepare("INSERT INTO products (id, name, is_active, stock_quantity) VALUES (2, 'Destination', 1, 0)").run())
    const add = await req('POST', '/adjust', { productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 2, quantity: 10, reason: 'stock in', branchId: 1, batchId: 'new' })
    assert.strictEqual(add.status, 200, JSON.stringify(add.json))
    const srcLot = batchRows()[0]
    const srcLotQty = () => rawDb.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id = @id AND branch_id = 1').get({ id: srcLot.id }).quantity
    assert.strictEqual(srcLotQty(), 10, 'sanity: source lot holds 10')

    const moved = await req('POST', '/move-row', { sourceProductId: 1, destinationProductId: 2, quantity: 4, branchId: 1, reason: 'relabel' })
    assert.strictEqual(moved.status, 200, JSON.stringify(moved.json))

    // Source: aggregate AND its lot both drop to 6 -- in step, not stranded at 10.
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 1 AND branch_id = 1').get().quantity, 6, 'source aggregate drops by 4')
    assert.strictEqual(srcLotQty(), 6, 'source lot drops in step -- the pre-fix drift left it at 10')

    // Destination: aggregate = 4 AND a fresh lot holds exactly the moved units.
    assert.strictEqual(rawDb.prepare('SELECT quantity FROM branch_stock WHERE product_id = 2 AND branch_id = 1').get().quantity, 4, 'destination aggregate is the moved 4')
    const destLotTotal = (rawDb.prepare('SELECT COALESCE(SUM(bbs.quantity), 0) AS q FROM product_batches pb JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id WHERE pb.variant_product_id = 2 AND bbs.branch_id = 1').get() || {}).q
    assert.strictEqual(Number(destLotTotal), 4, 'destination received a lot -- its ledger equals its aggregate (invariant held on both sides)')
  })

  // ---- S5: no catalog price stands in for an unknown stock cost (owner, 14 Oct 2026) -------------------------------
  // A lot with NO recorded cost is unknown (NULL); a recorded $0 stays 0. The catalog price (9 here) is a different
  // fact and must never be stamped on a movement, a held lot or a later disposal.
  const seedNullLotWithCatalog = (catalogUsd = 9) => {
    seed()
    seedStockFixture(rawDb,()=>rawDb.prepare(`INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,is_active,batch_number,unit_cost_usd)
      VALUES(501,1,'0501','0501','2026-05-01',1,1,NULL)`).run())
    seedStockFixture(rawDb,()=>rawDb.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(501,1,10)').run())
    seedStockFixture(rawDb,()=>rawDb.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(1,1,10)').run())
    seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE products SET stock_quantity=10, cost_price_usd=?, cost_price_khr=? WHERE id=1').run([catalogUsd, catalogUsd * 4000]))
  }
  const costCols = (row) => ({ u: row.unit_cost_usd, uk: row.unit_cost_khr, t: row.total_cost_usd, tk: row.total_cost_khr })
  const UNKNOWN = { u: null, uk: null, t: null, tk: null }

  await check('S5: removing from a lot with no cost records an UNKNOWN cost, not the catalog price of 9', async () => {
    seedNullLotWithCatalog()
    const removed = await req('POST', '/adjust', { productId: 1, type: 'remove', quantity: 3, reason: 'thrown away', stock_reason: 'Broken', branchId: 1, batchId: 501 })
    assert.strictEqual(removed.status, 200, JSON.stringify(removed.json))
    const movement = rawDb.prepare("SELECT * FROM inventory_movements WHERE movement_type='remove'").get()
    assert.deepStrictEqual(costCols(movement), UNKNOWN)
  })

  await check('S5: removing from a recorded $0 lot stays $0 beside a catalog price of 9 (control: the recorded zero is data)', async () => {
    seedNullLotWithCatalog()
    seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE product_batches SET unit_cost_usd=0 WHERE id=501').run())
    const removed = await req('POST', '/adjust', { productId: 1, type: 'remove', quantity: 3, reason: 'thrown away', stock_reason: 'Broken', branchId: 1, batchId: 501 })
    assert.strictEqual(removed.status, 200, JSON.stringify(removed.json))
    const movement = rawDb.prepare("SELECT * FROM inventory_movements WHERE movement_type='remove'").get()
    assert.deepStrictEqual({ u: movement.unit_cost_usd, t: movement.total_cost_usd }, { u: 0, t: 0 })
  })

  await check('S5: stock that predates lots (no lot holds it) is removed at an UNKNOWN cost, not the catalog price', async () => {
    seed()
    seedStockFixture(rawDb,()=>rawDb.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(1,1,5)').run())
    seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE products SET stock_quantity=5 WHERE id=1').run())
    const removed = await req('POST', '/adjust', { productId: 1, type: 'remove', quantity: 2, reason: 'legacy stock', stock_reason: 'Missing', branchId: 1 })
    assert.strictEqual(removed.status, 200, JSON.stringify(removed.json))
    assert.deepStrictEqual(costCols(rawDb.prepare("SELECT * FROM inventory_movements WHERE movement_type='remove'").get()), UNKNOWN)
  })

  await check('S5: a tagged removal from a lot with no cost holds it at NULL (lot row and damage_out movement), not the catalog price', async () => {
    seedNullLotWithCatalog()
    const held = await req('POST', '/adjust', { productId: 1, type: 'remove', quantity: 3, reason: 'dropped', branchId: 1, batchId: 501, conditionTag: 'damaged' })
    assert.strictEqual(held.status, 200, JSON.stringify(held.json))
    const lot = rawDb.prepare('SELECT unit_cost_usd, quantity_remaining FROM damaged_stock_lots').get()
    assert.deepStrictEqual({ ...lot }, { unit_cost_usd: null, quantity_remaining: 3 })
    assert.deepStrictEqual(costCols(rawDb.prepare("SELECT * FROM inventory_movements WHERE movement_type='damage_out'").get()), UNKNOWN)
  })

  await check('S5: a multi-lot removal over lots {none, 4} holds rows {NULL, 4} and records one UNKNOWN movement (no blend with the catalog 9)', async () => {
    seedNullLotWithCatalog()
    seedStockFixture(rawDb,()=>rawDb.prepare(`INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,is_active,batch_number,unit_cost_usd)
      VALUES(502,1,'0502','0502','2026-05-02',1,2,4)`).run())
    seedStockFixture(rawDb,()=>rawDb.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(502,1,2)').run())
    seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE branch_stock SET quantity=12 WHERE product_id=1').run())
    seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE products SET stock_quantity=12 WHERE id=1').run())
    // FIFO drains lot 501 (no cost, 10 units) first, then lot 502 ($4): removing 12 takes both whole.
    const held = await req('POST', '/adjust', { productId: 1, type: 'remove', quantity: 12, reason: 'flood', branchId: 1, conditionTag: 'damaged' })
    assert.strictEqual(held.status, 200, JSON.stringify(held.json))
    const rows = rawDb.prepare('SELECT batch_id, quantity, unit_cost_usd FROM damaged_stock_lots ORDER BY batch_id').all().map((row) => ({ ...row }))
    assert.deepStrictEqual(rows, [{ batch_id: 501, quantity: 10, unit_cost_usd: null }, { batch_id: 502, quantity: 2, unit_cost_usd: 4 }])
    assert.deepStrictEqual(costCols(rawDb.prepare("SELECT * FROM inventory_movements WHERE movement_type='damage_out'").get()), UNKNOWN)
  })

  await check('S5: disposing a held lot with NO cost books an UNKNOWN write_off, not the catalog price of the day it is disposed', async () => {
    seedNullLotWithCatalog(9)
    const held = await req('POST', '/adjust', { productId: 1, type: 'remove', quantity: 3, reason: 'dropped', branchId: 1, batchId: 501, conditionTag: 'damaged' })
    assert.strictEqual(held.status, 200, JSON.stringify(held.json))
    seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE products SET cost_price_usd=77, cost_price_khr=308000 WHERE id=1').run())
    const disposed = await req('POST', '/tagged-lots/dispose', withAdjustId({ productId: 1, branchId: 1, conditionTag: 'damaged', quantity: 3, reason: 'binned' }))
    assert.strictEqual(disposed.status, 200, JSON.stringify(disposed.json))
    assert.deepStrictEqual(costCols(rawDb.prepare("SELECT * FROM inventory_movements WHERE movement_type='write_off'").get()), UNKNOWN)
  })

  await check('S5: disposing and restoring a held lot with a recorded cost uses that cost (control: kept both before and after)', async () => {
    seedNullLotWithCatalog(9)
    seedStockFixture(rawDb,()=>rawDb.prepare('UPDATE product_batches SET unit_cost_usd=4 WHERE id=501').run())
    const held = await req('POST', '/adjust', { productId: 1, type: 'remove', quantity: 5, reason: 'dropped', branchId: 1, batchId: 501, conditionTag: 'damaged' })
    assert.strictEqual(held.status, 200, JSON.stringify(held.json))
    assert.strictEqual((await req('POST', '/tagged-lots/restore', withAdjustId({ productId: 1, branchId: 1, conditionTag: 'damaged', quantity: 2, reason: 'fine after all' }))).status, 200)
    assert.strictEqual((await req('POST', '/tagged-lots/dispose', withAdjustId({ productId: 1, branchId: 1, conditionTag: 'damaged', quantity: 3, reason: 'binned' }))).status, 200)
    const usdOnly = (type) => { const row = rawDb.prepare('SELECT * FROM inventory_movements WHERE movement_type=?').get([type]); return { u: row.unit_cost_usd, t: row.total_cost_usd } }
    assert.deepStrictEqual(usdOnly('in'), { u: 4, t: 8 })
    assert.deepStrictEqual(usdOnly('write_off'), { u: 4, t: 12 })
  })

  await check('S5: an Add with no entered cost is still refused by the receipt gate (control: unchanged)', async () => {
    seedNullLotWithCatalog(9)
    const refused = await req('POST', '/adjust', { productId: 1, type: 'add', quantity: 2, supplierName: 'Fixture Supplier', reason: 'no cost typed', branchId: 1 })
    assert.strictEqual(refused.status, 400, JSON.stringify(refused.json))
    assert.strictEqual(refused.json.code, 'cost_required')
    assert.strictEqual(rawDb.prepare("SELECT COUNT(*) n FROM inventory_movements WHERE movement_type='add'").get().n, 0)
  })

  await check('S5: move-row stamps both movements with the source lot cost (explicit columns, never the DEFAULT 0), unknown when a lot has none', async () => {
    seed()
    seedStockFixture(rawDb,()=>rawDb.prepare("INSERT INTO products (id, name, is_active, stock_quantity) VALUES (2, 'Destination', 1, 0)").run())
    assert.strictEqual((await req('POST', '/adjust', { productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 2, quantity: 10, reason: 'stock in', branchId: 1, batchId: 'new' })).status, 200)
    const moved = await req('POST', '/move-row', { sourceProductId: 1, destinationProductId: 2, quantity: 4, branchId: 1, reason: 'relabel' })
    assert.strictEqual(moved.status, 200, JSON.stringify(moved.json))
    const rows = rawDb.prepare("SELECT movement_type, unit_cost_usd, unit_cost_khr, total_cost_usd, total_cost_khr FROM inventory_movements WHERE movement_type IN ('move_out','move_in') ORDER BY id").all().map((row) => ({ ...row }))
    assert.deepStrictEqual(rows, [
      { movement_type: 'move_out', unit_cost_usd: 2, unit_cost_khr: null, total_cost_usd: 8, total_cost_khr: null },
      { movement_type: 'move_in', unit_cost_usd: 2, unit_cost_khr: null, total_cost_usd: 8, total_cost_khr: null },
    ])
    seedNullLotWithCatalog(9)
    seedStockFixture(rawDb,()=>rawDb.prepare("INSERT INTO products (id, name, is_active, stock_quantity) VALUES (2, 'Destination', 1, 0)").run())
    assert.strictEqual((await req('POST', '/move-row', { sourceProductId: 1, destinationProductId: 2, quantity: 4, branchId: 1, reason: 'relabel' })).status, 200)
    const unknownRows = rawDb.prepare("SELECT * FROM inventory_movements WHERE movement_type IN ('move_out','move_in')").all()
    assert.strictEqual(unknownRows.length, 2)
    for (const row of unknownRows) assert.deepStrictEqual(costCols(row), UNKNOWN)
  })

  await check('S5: stock value per product leaves an unknown cost out (NULL + a flag), values a recorded $0 as 0, and honours a purchase-price override', async () => {
    seed()
    const insert = rawDb.prepare('INSERT INTO products (id, name, is_active, stock_quantity, cost_price_usd, cost_price_khr, purchase_price_usd, purchase_price_khr) VALUES (?,?,1,5,?,?,?,?)')
    seedStockFixture(rawDb,()=>{
    insert.run([11, 'Unknown cost', null, null, 0, 0])
    insert.run([12, 'Recorded zero', 0, 0, 0, 0])
    insert.run([13, 'Costed two', 2, 8000, 0, 0])
    insert.run([14, 'Purchase override', 2, 8000, 3, 12000])
    })
    const summary = await req('GET', '/summary')
    assert.strictEqual(summary.status, 200, JSON.stringify(summary.json))
    const byId = new Map(summary.json.map((row) => [row.id, row]))
    const pick = (id) => ({ v: byId.get(id).stock_value_usd, k: byId.get(id).stock_value_khr, unknown: byId.get(id).stock_value_unknown })
    assert.deepStrictEqual(pick(11), { v: null, k: null, unknown: 1 }, 'cost unknown: not valued at 0, flagged')
    assert.deepStrictEqual(pick(12), { v: 0, k: 0, unknown: 0 }, 'a recorded $0 is a known 0')
    assert.deepStrictEqual(pick(13), { v: 10, k: 40000, unknown: 0 })
    assert.deepStrictEqual(pick(14), { v: 15, k: 60000, unknown: 0 }, 'a positive purchase price overrides the catalog cost')
    seedStockFixture(rawDb,()=>rawDb.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(11,1,3),(12,1,3),(13,1,3)').run())
    const scoped = await req('GET', '/summary?branchId=1')
    assert.strictEqual(scoped.status, 200, JSON.stringify(scoped.json))
    const scopedById = new Map(scoped.json.map((row) => [row.id, row]))
    assert.deepStrictEqual(
      [11, 12, 13, 14].map((id) => [scopedById.get(id).stock_value_usd, scopedById.get(id).stock_value_unknown]),
      [[null, 1], [0, 0], [6, 0], [0, 0]],
      'branch-scoped: only units held at the branch count, and no units is a known 0 whatever the cost',
    )
  })

  console.log(`\n${passed} check(s) passed.`)
}

main().catch((err) => { console.error(err); process.exit(1) })
