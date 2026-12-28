const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
const stockTransaction = require('../src/lib/stockTransaction.ts')
const { withProductStockGuard } = require('./harness/product_stock_guard.cjs')
// D5a: supplier-on-batch through the MANUAL add/receive surfaces. Both
// receive wires (POST /inventory/adjust camelCase supplierId/supplierName,
// POST /api/batches snake_case supplier_id/supplier_name) must flow into
// lib/productBatches.ts's receiveBatchStock, whose first-attribution-sticks
// rule is the contract: a NEW lot records the choice, a top-up only FILLS
// a still-NULL supplier (COALESCE) and never rewrites one. Free text is a
// deliberate name-only attribution (supplier_id NULL) -- the same
// first-class state the import engine writes -- and nothing here may
// auto-create a suppliers row (the import engine's match-only rule).
//
// Same harness as test-adjust-received-date-pure.cjs: transpile the REAL
// route files + kernel, run against real migrations in in-memory SQLite,
// call the actual Hono app.request(). Auth/audit/broadcast/cache/search
// are stubbed inert; the attribution writes under test are real.
//
// Run (from cloudflare/): node scripts/test-supplier-attribution-pure.cjs

const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const assert = require('assert')
const Module = require('module')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const rawDb = openDb(loadAll())
assert.throws(() => rawDb.prepare("INSERT INTO products(name) VALUES('unadmitted guard control')").run(), /stock_transaction_required/)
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
  batchOnce(items) { return this.batch(items) },
  async batch(items) {
    const results = []
    for (const item of items) {
      const stmt = rawDb.prepare(item.sql)
      const r = stmt.run(item.params || {})
      results.push({ changes: r.meta?.changes ?? 0, lastInsertRowid: Number(r.meta?.last_row_id ?? 0) })
    }
    return results
  },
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
const stockMutationReceipt = loadReal('lib/stockMutationReceipt.ts', { './schemaObjectProbe': require('./harness/schema_object_probe.cjs') })
const sqlBinding = loadReal('lib/sqlBinding.ts')
const moneyPrecision = loadReal('lib/moneyPrecision.ts')
const reportMoneyPrecision = loadReal('lib/reportMoneyPrecision.ts', { './moneyPrecision': moneyPrecision })
const windowRules = loadReal('lib/businessDateWindow.ts')
const promotionRules = loadReal('lib/promotionRules.ts', { './moneyPrecision': moneyPrecision, './businessDateWindow': windowRules })
const saleItemPricing = loadReal('lib/saleItemPricing.ts', { './moneyPrecision': moneyPrecision, './promotionRules': promotionRules, './businessDateWindow': windowRules })
const saleMoneyPrecision = loadReal('lib/saleMoneyPrecision.ts', { './moneyPrecision': moneyPrecision })
const refundMoneyPrecision = loadReal('lib/refundMoneyPrecision.ts', { './moneyPrecision': moneyPrecision, './saleMoneyPrecision': saleMoneyPrecision })
const customerReturnEntitlement = loadReal('lib/customerReturnEntitlement.ts', {
  './moneyPrecision': moneyPrecision, './refundMoneyPrecision': refundMoneyPrecision,
  './saleItemPricing': saleItemPricing, './saleMoneyPrecision': saleMoneyPrecision,
})
const analyticsPrecision = { './saleMoneyPrecision': saleMoneyPrecision, './reportMoneyPrecision': reportMoneyPrecision, './customerReturnEntitlement': customerReturnEntitlement, './refundMoneyPrecision': refundMoneyPrecision }
const productBatches = loadReal('lib/productBatches.ts', { './receivingBranch': loadReal('lib/receivingBranch.ts'), './db': { getDb: () => db }, './batchCode': batchCode, './businessDateWindow': loadReal('lib/businessDateWindow.ts'), './sqlBinding': sqlBinding, './moneyPrecision': moneyPrecision })
const permissions = loadReal('lib/permissions.ts')
const acquisitionCostAccess = loadReal('lib/acquisitionCostAccess.ts', { './permissions': permissions })
const branchRoles = loadReal('lib/branchRoles.ts')
const canonicalBranchIdentity = loadReal('lib/canonicalBranchIdentity.ts', {
  './db': loadReal('lib/db.ts', { './importMaintenanceFence': {
    getImportFencedDb: async () => { throw new Error('getImportFencedDb should not be called by this pure test') },
    withImportMaintenanceWriteFence: async () => { throw new Error('withImportMaintenanceWriteFence should not be called by this pure test') },
    isImportMaintenanceFenceError: () => false,
    ImportMaintenanceFenceError: class ImportMaintenanceFenceError extends Error {},
  } }),
  './branchRoles': branchRoles,
})
const businessDateWindow = loadReal('lib/businessDateWindow.ts')
const schemaProbeReal = loadReal('lib/schemaProbe.ts')
const salesAnalytics = loadReal('lib/salesAnalytics.ts', { './saleStatusResolution': require('./harness/sale_status_resolution.cjs'), './schemaProbe': schemaProbeReal,
  './db': { getDb: () => db },
  './removalLosses': loadReal('lib/removalLosses.ts'), './businessDateWindow': businessDateWindow,
  ...analyticsPrecision,
})
// routes/inventory.ts's per-product revenue/COGS SQL moved into this shared
// ledger (audit sibling:F14); the REAL module, so the route builds real SQL.
const productSalesLedger = loadReal('lib/productSalesLedger.ts', { './salesAnalytics': salesAnalytics })
// routes/batches.ts imports the shared optimistic-locking helpers; without
// this override the transpiled module's './conflictControl' require resolves
// against scripts/ and the whole test file dies at load time.
const conflictControl = loadReal('lib/conflictControl.ts')

const FAKE_USER = { id: 1, username: 'tester', name: 'Test User', permissions: JSON.stringify({ inventory: true, product_cost_edit: true, product_cost_view: true, product_supplier_view: true }) }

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
  '../lib/receivingBranch': loadReal('lib/receivingBranch.ts'),
  '../lib/branchRedirectWrite': require('./harness/branch_redirect_write.cjs'), // CUTOVER-LR
  '../lib/continuousReadWindow': loadReal('lib/continuousReadWindow.ts'),
  '../lib/stockCondition': stockCondition,
  '../lib/damagedLotActions': damagedLotActions,
  '../lib/moneyPrecision': moneyPrecision,
  '../lib/movementCostSnapshot': loadReal('lib/movementCostSnapshot.ts', { './moneyPrecision': moneyPrecision }),
  // inventory.ts imports this TypeScript-only helper; load it through the
  // harness rather than asking Node to resolve a non-existent .js sibling.
  '../lib/transferOperationReceipt': loadReal('lib/transferOperationReceipt.ts'),
  // Supplier attribution uses receive/adjust only; transfer has its own suite.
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
  '../lib/batchCode': batchCode,
  '../lib/stockReceiptGate': stockReceiptGate,
  '../lib/stockSessionMath': loadReal('lib/stockSessionMath.ts', { './moneyPrecision': moneyPrecision }),
  '../lib/schemaProbe': loadReal('lib/schemaProbe.ts'),
  // Migration 0192: runAdjustAction/runReceiveBatchAction wrap their kernel in
  // the per-line receipt guard. REAL, not a stub: a body without a
  // client_request_id must hand straight through to the kernel.
  '../lib/stockMutationReceipt': stockMutationReceipt,
  // The one shared reason-length cap (lib/stockReason.ts). REAL, not a
  // stub: the point of the module is that every wire measures the same way.
  '../lib/stockReason': loadReal('lib/stockReason.ts'),
  '../lib/stockKindRule': require('./harness/stock-kind-rule.cjs'),
  '../lib/sqlBinding': sqlBinding,
  '../lib/familyPagination': { paginateProductFamilies: async () => ({ items: [], total: 0, page: 1, pageCount: 0 }) },
  '../lib/familyStockStats': { getFamilyStockStats: async () => ({}) },
  '../lib/lowStockSettings': lowStockStub,
  '../lib/auth': { requireAuth: async (c, next) => { c.set('user', FAKE_USER); return next() } },
  '../lib/audit': { audit: async () => {} },
  '../lib/telegram': { sendTelegramEvent: async () => false },
  '../lib/permissions': permissions,
  '../lib/acquisitionCostAccess': acquisitionCostAccess,
  '../lib/inventoryCheckAccess': loadReal('lib/inventoryCheckAccess.ts', { './permissions': permissions, './acquisitionCostAccess': acquisitionCostAccess }),
  '../lib/reviewGate': { maybeQueueForReview: async () => null },
  '../durable-objects/broadcastHub': { broadcast: async () => {} },
  '../lib/cache': { bumpVersion: async () => {} },
  '../lib/inventoryCheckTasks': { icTasksNamespace: (branchId) => `ic_tasks:${Number(branchId)}` },
  '../lib/productIdentity': { findIdentityMatch: async () => null },
  // P10-4: REAL, not stubbed -- see routes/inventory.ts's own comment above
  // recomputeCatalogCost's call site.
  '../lib/catalogCostRecompute': loadReal('lib/catalogCostRecompute.ts', {
    './db': { getDb: () => db },
    './moneyPrecision': moneyPrecision,
    './productDetailRule': loadReal('lib/productDetailRule.ts', { './moneyPrecision': moneyPrecision }),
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
  // Part 553 added the movement-revert path to inventory.ts; these tests do not
  // exercise revert, so an empty stub is honest (type import is compile-erased).
  '../lib/stockRevert': { applyMovementRevert: async () => ({}) },
})
const app = inventoryRoute.default

const batchesRoute = loadReal('routes/batches.ts', {
  '../lib/productSupplierGate': loadReal('lib/productSupplierGate.ts'),
  '../lib/receivingBranch': loadReal('lib/receivingBranch.ts'),
  '../lib/branchRedirectWrite': require('./harness/branch_redirect_write.cjs'), // CUTOVER-LR
  '../lib/acquisitionCostAccess': acquisitionCostAccess,
  '../lib/moneyPrecision': moneyPrecision,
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
  '../lib/inventoryCheckTasks': { icTasksNamespace: (branchId) => `ic_tasks:${Number(branchId)}` },
  '../lib/productBatches': productBatches,
  '../lib/batchCode': batchCode,
  '../lib/businessDateWindow': businessDateWindow,
  '../lib/stockReceiptGate': stockReceiptGate,
  '../lib/stockSessionMath': loadReal('lib/stockSessionMath.ts', { './moneyPrecision': moneyPrecision }),
  '../lib/schemaProbe': loadReal('lib/schemaProbe.ts'),
  // Migration 0192: runAdjustAction/runReceiveBatchAction wrap their kernel in
  // the per-line receipt guard. REAL, not a stub: a body without a
  // client_request_id must hand straight through to the kernel.
  '../lib/stockMutationReceipt': stockMutationReceipt,
  // The one shared reason-length cap (lib/stockReason.ts). REAL, not a
  // stub: the point of the module is that every wire measures the same way.
  '../lib/stockReason': loadReal('lib/stockReason.ts'),
  '../lib/stockKindRule': require('./harness/stock-kind-rule.cjs'),
  // K2 Part 416: routes/batches.ts gained the damaged-lots POS lookup;
  // these tests exercise receive/adjust, so an empty stub is honest.
  '../lib/returnsStock': { listOpenDamagedLots: async () => [] },
  '../lib/conflictControl': conflictControl,
  // P10-4: REAL, not stubbed -- see routes/inventory.ts's own comment above
  // recomputeCatalogCost's call site.
  '../lib/catalogCostRecompute': loadReal('lib/catalogCostRecompute.ts', {
    './db': { getDb: () => db },
    './moneyPrecision': moneyPrecision,
    './productDetailRule': loadReal('lib/productDetailRule.ts', { './moneyPrecision': moneyPrecision }),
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
  seedStockFixture(rawDb, () => rawDb.exec('DELETE FROM branch_batch_stock; DELETE FROM product_batches; DELETE FROM branch_stock; DELETE FROM damaged_stock_lots; UPDATE products SET stock_quantity=0; DELETE FROM products; DELETE FROM branches; DELETE FROM inventory_movements; DELETE FROM suppliers;'))
  rawDb.prepare("INSERT INTO branches (id, name, is_active, is_default) VALUES (1, 'Main', 1, 1)").run()
  seedStockFixture(rawDb, () => rawDb.prepare("INSERT INTO products (id, name, barcode, is_active, stock_quantity) VALUES (1, 'Widget', 'B123', 1, 0)").run())
  rawDb.prepare("INSERT INTO suppliers (id, name) VALUES (7, 'Acme Beauty Co')").run()
}

const fakeExecutionCtx = { waitUntil: (p) => { p?.catch?.(() => {}) }, passThroughOnException: () => {} }

// N13: POST /adjust requires a client_request_id; unless a case sets its own (to test a retry), give each call a fresh one.
let adjustProbeSeq = 0
const withAdjustId = (body) => (body && !('client_request_id' in body) && !('clientRequestId' in body) ? { client_request_id: 'fixture_probe_' + (++adjustProbeSeq) + '_abcdefgh', ...body } : body)
async function req(method, url, body, targetApp = app) {
  if (url === '/adjust') body = withAdjustId(body)
  const res = await targetApp.request(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body != null ? JSON.stringify(body) : undefined,
  }, fakeEnv, fakeExecutionCtx)
  const json = await res.json().catch(() => null)
  return { status: res.status, json }
}

function batchRows() {
  return rawDb.prepare('SELECT id, supplier_id, supplier_name, received_quantity FROM product_batches ORDER BY id').all() ?? []
}

function supplierCount() {
  return rawDb.prepare('SELECT COUNT(*) AS n FROM suppliers').get().n
}

async function main() {
  await check('adjust add (picked contact): the new lot records supplier_id AND supplier_name', async () => {
    seed()
    const { status, json } = await req('POST', '/adjust', {
      productId: 1, type: 'add', unitCostUsd: 2, quantity: 5, reason: 'Receive', branchId: 1,
      batchId: 'new', supplierId: 7, supplierName: 'Acme Beauty Co',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    const rows = batchRows()
    assert.strictEqual(rows.length, 1)
    assert.strictEqual(rows[0].supplier_id, 7, 'contact link stored')
    assert.strictEqual(rows[0].supplier_name, 'Acme Beauty Co', 'display name stored beside the id')
  })

  await check('adjust add (free text): name-only attribution -- supplier_id stays NULL, NO suppliers row auto-created', async () => {
    seed()
    const before = supplierCount()
    const { status, json } = await req('POST', '/adjust', {
      productId: 1, type: 'add', unitCostUsd: 2, quantity: 3, reason: 'Receive', branchId: 1,
      batchId: 'new', supplierName: 'Handwritten Vendor',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    const rows = batchRows()
    assert.strictEqual(rows[0].supplier_id, null, 'free text never invents a contact link')
    assert.strictEqual(rows[0].supplier_name, 'Handwritten Vendor')
    assert.strictEqual(supplierCount(), before, 'match-only rule: manual receive never auto-creates a supplier')
  })

  await check("top-up of an ATTRIBUTED lot with a different supplier changes NOTHING but quantity (first attribution sticks)", async () => {
    seed()
    await req('POST', '/adjust', { productId: 1, type: 'add', unitCostUsd: 2, quantity: 5, reason: 'r', branchId: 1, batchId: 'new', supplierId: 7, supplierName: 'Acme Beauty Co' })
    const lotId = batchRows()[0].id
    const { status, json } = await req('POST', '/adjust', {
      productId: 1, type: 'add', unitCostUsd: 2, quantity: 2, reason: 'top-up', branchId: 1,
      batchId: lotId, supplierName: 'Somebody Else',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    const rows = batchRows()
    assert.strictEqual(rows.length, 1, 'no twin lot')
    assert.strictEqual(rows[0].supplier_id, 7, 'original contact link intact')
    assert.strictEqual(rows[0].supplier_name, 'Acme Beauty Co', 'original name intact -- never rewritten')
    assert.strictEqual(rows[0].received_quantity, 7, 'quantity still accumulated')
  })

  await check('top-up of an UNATTRIBUTED lot FILLS the blank (COALESCE honors the choice the picker offered)', async () => {
    seed()
    // N14-D: the route can no longer MINT an unattributed lot -- a stock-in
    // must name its supplier. Unattributed lots still exist (legacy imports,
    // and every lot created before that rule), so the COALESCE fill below is
    // still the live path for them; the precondition is now built by blanking
    // the row, and the refusal itself is asserted first so this fixture cannot
    // quietly become the only way such a lot is made.
    const refused = await req('POST', '/adjust', { productId: 1, type: 'add', unitCostUsd: 2, quantity: 4, reason: 'r', branchId: 1, batchId: 'new' })
    assert.strictEqual(refused.status, 400, 'an add with no supplier must be refused outright')
    assert.strictEqual(refused.json?.code, 'supplier_required')
    await req('POST', '/adjust', { productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 2, quantity: 4, reason: 'r', branchId: 1, batchId: 'new' })
    const lotId = batchRows()[0].id
    seedStockFixture(rawDb, () => rawDb.prepare('UPDATE product_batches SET supplier_id = NULL, supplier_name = NULL WHERE id = @id').run({ id: lotId }))
    assert.strictEqual(batchRows()[0].supplier_name, null, 'precondition: lot starts unattributed')
    const { status, json } = await req('POST', '/adjust', {
      productId: 1, type: 'add', unitCostUsd: 2, quantity: 2, reason: 'top-up', branchId: 1,
      batchId: lotId, supplierId: 7, supplierName: 'Acme Beauty Co',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    const rows = batchRows()
    assert.strictEqual(rows[0].supplier_id, 7, 'id filled where still NULL')
    assert.strictEqual(rows[0].supplier_name, 'Acme Beauty Co', 'name filled where still NULL')
  })

  await check('auto-routed add (no batchId -- the BulkAddStockModal wire) attributes the lot it creates', async () => {
    seed()
    const { status, json } = await req('POST', '/adjust', {
      productId: 1, type: 'add', unitCostUsd: 2, quantity: 6, reason: 'bulk', branchId: 1,
      receivedDate: '2025-04-01', supplierId: 7, supplierName: 'Acme Beauty Co',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    const rows = batchRows()
    assert.strictEqual(rows.length, 1, 'auto-routing created the lot')
    assert.strictEqual(rows[0].supplier_id, 7)
    assert.strictEqual(rows[0].supplier_name, 'Acme Beauty Co')
  })

  await check("remove ignores supplier fields entirely -- a removal has no supplier semantics", async () => {
    seed()
    await req('POST', '/adjust', { productId: 1, type: 'add', supplierName: 'Fixture Supplier', unitCostUsd: 2, quantity: 5, reason: 'r', branchId: 1, batchId: 'new' })
    const lotId = batchRows()[0].id
    const { status, json } = await req('POST', '/adjust', {
      productId: 1, type: 'remove', quantity: 2, reason: 'damage', stock_reason: 'Broken', branchId: 1,
      batchId: lotId, supplierId: 7, supplierName: 'Acme Beauty Co',
    })
    assert.strictEqual(status, 200, JSON.stringify(json))
    // The lot was attributed to 'Fixture Supplier' when it was received (a
    // stock-in must name its supplier now); what matters here is that the
    // removal's own supplier fields changed nothing.
    assert.strictEqual(batchRows()[0].supplier_name, 'Fixture Supplier', 'the removal did not re-attribute the lot')
  })

  await check('POST /api/batches (snake_case wire) still records supplier_id + supplier_name on create -- two wires, one rule', async () => {
    seed()
    const { status, json } = await req('POST', '/', {
      client_request_id: 'supplier_receive_fixture_01',
      product_id: 1, branch_id: 1, quantity: 6, received_date: '2025-02-10', unit_cost_usd: 2,
      supplier_id: 7, supplier_name: 'Acme Beauty Co',
    }, batchesApp)
    assert.strictEqual(status, 200, JSON.stringify(json))
    const rows = batchRows()
    assert.strictEqual(rows[0].supplier_id, 7)
    assert.strictEqual(rows[0].supplier_name, 'Acme Beauty Co')
  })

  await check('GET /api/batches now carries each lot\'s supplier attribution (the pickers\' locked/fill rule reads it)', async () => {
    const { status, json } = await req('GET', '/?productId=1&branchId=1', null, batchesApp)
    assert.strictEqual(status, 200, JSON.stringify(json))
    const lots = json?.batches || []
    assert.strictEqual(lots.length, 1)
    assert.strictEqual(lots[0].supplier_id, 7, 'supplier_id in the list payload')
    assert.strictEqual(lots[0].supplier_name, 'Acme Beauty Co', 'supplier_name in the list payload (name-only rule: visible to lot viewers)')
  })

  console.log(`\n${passed} check(s) passed.`)
}

main().catch((err) => { console.error(err); process.exit(1) })
