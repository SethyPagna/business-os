const productStockGuard = require('./harness/product_stock_guard.cjs')
// Regression test for POST /api/products/wire-images and its preview.
//
// The bug this file exists for: the strict library matcher deliberately
// returns up to MAX_IMAGES_PER_PRODUCT images for ONE product -- that is
// what the `_1` / `_2` / `_3` filename suffixes are for -- but the apply
// endpoint treated each match as its own change and ran
//   UPDATE products SET image_path = ?
// once per image. Three UPDATEs to one column: the last one silently won,
// the other two photos were dropped, and `product_images` (the table the
// Products page, the edit form and the public portal all actually read a
// gallery from) was never written at all. So wiring a 3-photo product
// stored one photo, in whatever order the library happened to return, and
// the other two vanished with no error anywhere.
//
// Everything below runs the REAL route file against real SQLite with every
// migration applied, so a future edit that reverts to per-image updates
// fails here rather than in someone's catalog.
//
// Run: node scripts/test-wire-images-gallery-pure.cjs
const fs = require('fs')
const path = require('path')
const ts = require('typescript')
// Load the actual dependency before any permissive per-module shim is active.
const moneyPrecision = require('../src/lib/moneyPrecision.ts')
const assert = require('assert')
const Database = require('better-sqlite3')
const Module = require('module')

const db = new Database(':memory:')
db.pragma('foreign_keys = OFF')
const migrationsDir = path.join(__dirname, '..', 'migrations')
for (const file of fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
  db.exec(fs.readFileSync(path.join(migrationsDir, file), 'utf8'))
}

// D1Compat-shaped shim: @name params, async, plus the batch() the write
// path uses. Same approach as test-group-search-siblings-repro.cjs.
const dbShim = {
  prepare(sql) {
    return {
      async get(params) { return db.prepare(sql).get(params || {}) },
      async all(params) { return db.prepare(sql).all(params || {}) },
      async run(params) {
        const result = db.prepare(sql).run(params || {})
        return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) }
      },
    }
  },
  async batch(statements) {
    if (statements.every(({ sql }) => /^\s*(?:SELECT|WITH|PRAGMA)\b/i.test(sql))) {
      return statements.map(({ sql, params }) => ({
        success: true,
        results: db.prepare(sql).all(params || {}),
      }))
    }
    const run = db.transaction(() => {
      for (const statement of statements) db.prepare(statement.sql).run(statement.params || {})
    })
    run()
    return statements.map(() => ({}))
  },
}

function transpile(relPath) {
  const sourcePath = path.join(__dirname, '..', 'src', relPath)
  const { outputText } = ts.transpileModule(fs.readFileSync(sourcePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.None },
    fileName: sourcePath,
  })
  return { sourcePath, outputText }
}

function loadReal(relPath, requireOverrides = {}) {
  const { sourcePath, outputText } = transpile(relPath)
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (['./productStockGuard', '../lib/productStockGuard'].includes(request)) return productStockGuard
    if (['./moneyPrecision', '../lib/moneyPrecision', './moneyPrecision.ts', '../lib/moneyPrecision.ts'].includes(request)) return moneyPrecision
    if (request in requireOverrides) return requireOverrides[request]
    if (request.startsWith('.')) {
      const dependencyPath = path.resolve(path.dirname(sourcePath), request.endsWith('.ts') ? request : `${request}.ts`)
      if (fs.existsSync(dependencyPath)) return loadReal(path.relative(path.join(__dirname, '..', 'src'), dependencyPath), requireOverrides)
    }
    return originalLoad.call(this, request, parent, isMain)
  }
  const moduleObj = { exports: {} }
  try {
    new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(
      moduleObj.exports, require, moduleObj, sourcePath, path.dirname(sourcePath),
    )
  } finally {
    Module._load = originalLoad
  }
  return moduleObj.exports
}

// Real, pure modules -- the matcher and the naming rule ARE what is being
// tested, so stubbing either would test the stub.
const importImageMatch = loadReal('lib/importImageMatch.ts')
const acquisitionCostAccess = loadReal('lib/acquisitionCostAccess.ts', { './permissions': loadReal('lib/permissions.ts') })
const media = loadReal('lib/media.ts')
const sqlBinding = loadReal('lib/sqlBinding.ts')
const productImagePermission = loadReal('lib/productImagePermission.ts', {
  './media': media,
  './sqlBinding': sqlBinding,
})
const promotionRules = loadReal('lib/promotionRules.ts')
const batchCode = loadReal('lib/batchCode.ts')
const searchMatch = loadReal('lib/searchMatch.ts')
const productDetailRule = loadReal('lib/productDetailRule.ts')
const productMerge = loadReal('lib/productMerge.ts')
const productIdentity = loadReal('lib/productIdentity.ts', {
  './db': { getDb: () => dbShim },
  './sqlBinding': sqlBinding,
  './productDetailRule': productDetailRule,
})
const productConflictMergeBatch = loadReal('lib/productConflictMergeBatch.ts', {
  './productIdentity': productIdentity,
  './productDetailRule': productDetailRule,
  './productMerge': productMerge,
})
const productConflictActionGroups = loadReal('lib/productConflictActionGroups.ts', {
  './productIdentity': productIdentity,
  './productDetailRule': productDetailRule,
  './productMerge': productMerge,
  './productConflictMergeBatch': productConflictMergeBatch,
})
const productMergeSnapshot = loadReal('lib/productMergeSnapshot.ts', { './db': { getDb: () => dbShim } })
const schemaProbeReal = loadReal('lib/schemaProbe.ts')
const productWrites = loadReal('lib/productWrites.ts', { './schemaProbe': schemaProbeReal,
  './receivingBranch': loadReal('lib/receivingBranch.ts'),
  './branchRedirectWrite': require('./harness/branch_redirect_write.cjs'), // CUTOVER-LR
  './businessMaintenanceGuard': loadReal('lib/businessMaintenanceGuard.ts'),
  './pendingActions': loadReal('lib/pendingActions.ts', { './db': { getDb: () => dbShim } }),
  './audit': loadReal('lib/audit.ts', { './db': { getDb: () => dbShim } }),
  './catalogCostRecompute': loadReal('lib/catalogCostRecompute.ts'),
  './db': { getDb: () => dbShim },
  // Only a create-fold that carries its request receipt writes one (lib/createFold.ts); this test never folds a create.
  './stockMutationReceipt': { completedStockMutationReceiptStatement: () => { throw new Error('this test passes no stock-mutation receipt') } },
  './media': media,
  './importImageMatch': importImageMatch,
  './productDiscountGate': loadReal('lib/productDiscountGate.ts'),
  './batchCode': batchCode,
  './searchMatch': searchMatch,
})

const FAKE_USER = { id: 1, username: 'tester', name: 'Test User', permissions: JSON.stringify({ products: true }) }

// Sep 6 2026: the owner's low-stock alert setting reaches this module through
// lib/lowStockSettings.ts. The SQL builder is the REAL one -- the clauses
// asserted below are the ones it composes -- while the settings READ answers
// the shipped default, there being no settings row in this harness. The rule
// itself is proven in scripts/test-low-stock-settings-pure.cjs.
const lowStockRule = loadReal('lib/lowStockSettings.ts', { './db': { getDb: () => { throw new Error('no DB in this test') } } })
const lowStockStub = { ...lowStockRule, loadLowStockConfig: async () => lowStockRule.DEFAULT_LOW_STOCK_CONFIG }

// N13: the shared actor / branch kernels these routes now import.
const actorSnapshotKernel = loadReal('lib/actorSnapshot.ts')
const productDelete = loadReal('lib/productDelete.ts', {
  './actorSnapshot': actorSnapshotKernel,
  './db': { getDb: () => dbShim },
})
const requestBodyGuard = loadReal('lib/requestBodyGuard.ts')
const productsRoute = loadReal('routes/products.ts', {
  // N1 added the plan budget gate to products.ts. This pure module must be
  // loaded from src, not resolved relative to this scripts/ harness.
  '../lib/planTier': loadReal('lib/planTier.ts'),
  '../lib/branchRedirectWrite': require('./harness/branch_redirect_write.cjs'), // CUTOVER-LR
  '../lib/acquisitionCostAccess': acquisitionCostAccess,
  '../lib/promotionRules': promotionRules,
  '../lib/actorSnapshot': actorSnapshotKernel,
  '../lib/db': { getDb: () => dbShim },
  // 6.0.132: the create route folds through lib/createFold.ts; this test never folds a create.
  '../lib/createFold': new Proxy({}, { get: (_t, key) => () => { throw new Error('createFold.' + String(key) + ' is not part of this test') } }),
  '../lib/importMaintenanceFence': { getImportFencedDb: async () => dbShim, isImportMaintenanceFenceError: () => false },
  '../lib/lowStockSettings': lowStockStub,
  // routes/products.ts buckets the sales drill-down in UTC+7 through the pure
  // businessDateWindow helpers; provide the real module so its date SQL resolves.
  '../lib/businessDateWindow': loadReal('lib/businessDateWindow.ts'),
  // Real, not a stub: it builds SQL that routes/products.ts interpolates,
  // so a stub would have the test asserting against its own placeholder.
  '../lib/lotRemaining': loadReal('lib/lotRemaining.ts'),
  '../lib/mergeRouteLog': loadReal('lib/mergeRouteLog.ts'),
  '../lib/productDetailRule': productDetailRule,
  '../lib/auth': { requireAuth: async (c, next) => { c.set('user', FAKE_USER); return next() } },
  '../lib/permissions': {
    hasPermission: () => true,
    getPermissionTier: () => 'full',
    getActionTier: () => 'full',
    getMergedPermissions: () => ({}),
    isAdminControlUser: () => true,
  },
  '../lib/audit': { audit: async () => {} },
  // Filling missing brands and merging spellings (lib/productFillDetails.ts) has its own tests; its sibling imports are a chain this loader cannot follow.
  '../lib/productFillDetails': {},
  // lib/productDataGaps.ts (Conflicts decisions) builds its audit row with the sibling './audit'; this test never makes a decision.
  './audit': { buildAuditStatement: () => { throw new Error('this test makes no Conflicts decision') } },
  // Product edit / merge alerts (owner, 5 Oct 2026): the Telegram transport is a no-op here, the formatter is real.
  '../lib/telegram': { sendTelegramEvent: async () => false },
  '../lib/productEditAlert': loadReal('lib/productEditAlert.ts'),
  // K3 Part 417: products.ts enqueues on-upload image normalization;
  // this test asserts gallery wiring, so a no-op stub is honest.
  '../lib/imageAudit': { enqueueImageNormalization: async () => {} },
  '../lib/imageVariantStore': { persistClientImageVariants: async () => ({}), deleteImageVariants: async () => {}, variantKeysForUploadKeys: () => [] },
  // D1 Part 415 (a7's unit): products.ts gained the stock-ledger read;
  // this test asserts gallery wiring and never hits that route, so inert
  // stubs are honest. (Added by 6e while landing the Part-registry fix --
  // the D1 train missed this loader.)
  '../lib/stockLedgerQuery': { attachBeforeQty: (rows) => rows, buildStockLedgerQuery: () => ({ sql: 'SELECT 1', params: {} }) },
  // Stock-in Sessions has its own real-SQL suite; this gallery-only route
  // harness needs the newly imported query kernel to stay inert.
  '../lib/stockInSessionsQuery': { buildStockInSessionListQuery: () => ({ groupedSql: 'SELECT 1', params: {} }), stockInSessionLinesSql: 'SELECT 1' },
  // REVERT-SET: the session lines' later-Set lookup -- inert here; its real-SQL
  // checks live in test-stock-lot-adjustment-pure.cjs.
  '../lib/stockRevertEffect': { laterOpenSets: async () => new Map() },
  // D3 (Part 422, a7): detail-report's sales breakdown -- inert here; the
  // kernel has its own real-SQL coverage via test-sales-day-report-pure.
  '../lib/productSalesLedger': { getProductSalesBreakdown: async () => ({ by_day: [], by_month: [] }), productLedgerGroups: async () => [] },
  // G1: rules load stubbed empty + promoted-SQL collapsed to a constant --
  // this test asserts pre-existing behavior (sort/wiring), not promotion
  // ranking; test-promotion-rules-pure.cjs covers the real SQL against the
  // real kernel.
  '../lib/promotionRulesSql': { loadActivePromotionRules: async () => [], productPromotedSql: () => '0', productDiscountActiveSql: () => '0', anyRuleAppliesSql: () => '0', singleRuleAppliesSql: () => '0' },
  // D6 rename engine stubbed inert -- this test asserts image wiring;
  // test-rename-cascade-pure.cjs covers the real engine on real sqlite.
  '../lib/renameCascade': { computeRenameImpact: async () => ({}), applyRenameCarry: async () => ({ products: 0, batches: 0 }) },
  // Part 578 (2b): products.ts registers a merge-fold + records duplicate-merge
  // undo snapshots; this test asserts image wiring and never hits the merge
  // routes. registerMergeFold runs at module load, so it must be a callable
  // no-op. (Added by 7651025a -- the loader wasn't updated for the new import.)
  // Merge budgeting reads this list at module load; no merge route runs here.
  '../lib/undoAppliers': { MERGE_REPARENT_TABLES: [], registerMergeFold: () => {}, registerProductMergeGroupRedo: () => {}, recordMergeUndoSnapshot: async () => null, recordBulkMergeUndoSnapshot: async () => null, recordSupplierBackfillSnapshot: async () => null },
  // P10-10: routes/products.ts now records/recomputes a manual cost-price
  // entry on PUT /:id; this test asserts gallery wiring, never a cost edit,
  // so inert stubs are honest.
  '../lib/catalogCostRecompute': { recordManualCostEntry: async () => null, recomputeCatalogCost: async () => null },

  '../lib/cache': { cachedJsonResponse: async (_r, _c, _v, _t, producer) => producer(), getVersion: async () => '0', bumpVersion: async () => {}, cacheIdentity: () => undefined, isUnsafeVersion: () => false, deploymentId: () => 'dev' },
  // INV-A S4a/S7: products.ts reads two switches and the ranked scope (lib/rankedScope.ts -> cacheKey -> cache is an import cycle the unstubbed recursive loader cannot take). All three are
  // off in this test: no switch is on, so the ranked path is never reached.
  '../lib/readSwitches': { readDataEpoch: async () => 'a'.repeat(32), readSwitch: async () => false },
  '../lib/cacheKey': { unsafeVersionToken: () => 'unsafe' },
  '../lib/rankedScope': { nextPromotionEdge: async () => null, readPromotionEdge: async (_scope, produce) => produce(), readRankedScope: async (_scope, produce) => produce() },
  '../lib/rateLimit': { checkRateLimit: async () => ({ allowed: true }), getClientIp: () => '127.0.0.1' },
  '../lib/uploadSecurity': { validateUploadedBuffer: () => ({ ok: true }) },
  '../lib/reviewGate': { maybeQueueForReview: async () => null },
  '../durable-objects/broadcastHub': { broadcast: async () => {} },
  '../lib/bulkDeleteEngine': { createBulkDeleteJob: async () => ({}), getBulkDeleteJob: async () => null, reapStalledBulkDeleteJobs: async () => {} },
  '../lib/importImageMatch': importImageMatch,
  '../lib/productDiscountGate': loadReal('lib/productDiscountGate.ts'),
  '../lib/media': media,
  '../lib/sqlBinding': sqlBinding,
  '../lib/productImagePermission': productImagePermission,
  '../lib/productWrites': productWrites,
  // Product merge economics has dedicated route/kernel tests. Gallery wiring
  // never invokes it, but the identity lane imports it from products.ts.
  '../lib/productMerge': productMerge,
  '../lib/productMergeSnapshot': productMergeSnapshot,
  // Only the merge route reads these; nothing here merges, so an inert stand-in is enough.
  '../lib/productResolveChoices': { resolveChoicesTypeValues: () => false, ProductResolveChoiceError: class extends Error {} },
  '../lib/productConflictMergeBatch': productConflictMergeBatch,
  '../lib/productConflictActionGroups': productConflictActionGroups,
  '../lib/productDelete': productDelete,
  '../lib/requestBodyGuard': requestBodyGuard,
  '../lib/productIdentity': productIdentity,
  '../lib/productBatches': { attachBatchCounts: async () => {} },
  '../lib/searchMatch': searchMatch,
  // The shared search-tail/ranking module products.ts now builds its search
  // from -- loaded for real (it is pure SQL-string assembly over searchMatch,
  // which is itself loaded for real here).
  '../lib/productSearchQuery': loadReal('lib/productSearchQuery.ts', { './searchMatch': searchMatch }),
  '../lib/familyPagination': loadReal('lib/familyPagination.ts'),
  '../lib/fileAssets': { getMediaType: () => 'image', buildUniqueStoredName: (n) => n, sanitizeOriginalFileName: (n) => n },
  '../lib/catalogText': { normalizeCatalogText: (v) => v, hasSuspiciousCatalogText: () => false },
  // routes/products.ts imports the shared optimistic-locking helpers. They
  // are pure (no deps of their own), so load the real module rather than a
  // stub -- without this entry the transpiled require resolves against
  // scripts/ and the whole test file dies before a single check runs.
  '../lib/conflictControl': loadReal('lib/conflictControl.ts'),
})

const app = productsRoute.default || productsRoute

async function post(pathname, body) {
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM system_flags WHERE key='stock_transaction_permit'").get().n, 0)
  assert.throws(() => db.prepare('UPDATE products SET stock_quantity=stock_quantity+1 WHERE id=1').run(), /stock_transaction_required/)
  const response = await app.request(`http://local${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  }, { ASSETS: {}, DB: {} }, { waitUntil: () => {}, passThroughOnException: () => {} })
  return { status: response.status, json: await response.json().catch(() => null) }
}

const seed = db.transaction(() => {
  db.exec("INSERT INTO system_flags(key,value) SELECT 'stock_transaction_permit',value FROM system_flags WHERE key='stock_schema_epoch'")
  db.exec('DELETE FROM product_images; DELETE FROM products; DELETE FROM file_assets;')
  db.prepare("INSERT INTO products (id, name, is_active, stock_quantity) VALUES (1, 'Rose Serum', 1, 0)").run()
  db.prepare("INSERT INTO products (id, name, is_active, stock_quantity) VALUES (2, 'Chanel No 5', 1, 0)").run()
  db.prepare("INSERT INTO products (id, name, is_active, stock_quantity) VALUES (3, 'Lip Balm', 1, 0)").run()
  const insertAsset = db.prepare(
    "INSERT INTO file_assets (id, original_name, stored_name, public_path, media_type) VALUES (@id, @name, @name, @path, 'image')",
  )
  // Deliberately inserted out of order (_3 before _1) so a test that passes
  // only because the library happened to return them sorted would fail.
  insertAsset.run({ id: 10, name: 'Rose Serum_3.jpg', path: '/uploads/rose-3.jpg' })
  insertAsset.run({ id: 11, name: 'Rose Serum_1.jpg', path: '/uploads/rose-1.jpg' })
  insertAsset.run({ id: 12, name: 'Rose Serum_2.jpg', path: '/uploads/rose-2.jpg' })
  insertAsset.run({ id: 13, name: 'Chanel No 5.jpg', path: '/uploads/chanel-5.jpg' })
  insertAsset.run({ id: 14, name: 'Nothing Matches This.jpg', path: '/uploads/orphan.jpg' })
  db.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'")
})

function gallery(productId) {
  return db.prepare('SELECT image_path FROM product_images WHERE product_id = ? ORDER BY sort_order ASC, id ASC')
    .all(productId).map((row) => row.image_path)
}

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    console.log('PASS', name)
    passed++
  } catch (err) {
    console.log('FAIL', name, '--', err.message)
    failed++
  }
}

async function main() {
  await check('preview groups a product\'s three photos into ONE change, ordered by the _1/_2/_3 suffix', async () => {
    seed()
    const { status, json } = await post('/wire-images/preview', {})
    assert.strictEqual(status, 200, JSON.stringify(json))
    const rose = json.changes.find((change) => change.productId === 1)
    assert.ok(rose, `Rose Serum must have a pending change, got ${JSON.stringify(json.changes)}`)
    assert.deepStrictEqual(
      rose.imagePaths,
      ['/uploads/rose-1.jpg', '/uploads/rose-2.jpg', '/uploads/rose-3.jpg'],
      'all three photos, in suffix order -- not library-id order, and not just one of them',
    )
    assert.strictEqual(json.changes.filter((change) => change.productId === 1).length, 1, 'one change per PRODUCT, not one per image')
  })

  await check('"Chanel No 5" keeps its 5 -- a trailing number above the image cap is part of the name, not an index', async () => {
    seed()
    const { json } = await post('/wire-images/preview', {})
    const chanel = json.changes.find((change) => change.productId === 2)
    assert.ok(chanel, 'Chanel No 5 must match its own photo')
    assert.deepStrictEqual(chanel.imagePaths, ['/uploads/chanel-5.jpg'])
  })

  await check('a file matching no product is reported as unmatched rather than attached to something', async () => {
    seed()
    const { json } = await post('/wire-images/preview', {})
    assert.ok(json.unmatched.includes('Nothing Matches This.jpg'), `expected the orphan in unmatched, got ${JSON.stringify(json.unmatched)}`)
    assert.ok(!json.changes.some((change) => change.imagePaths.includes('/uploads/orphan.jpg')), 'an unmatched file must never be wired')
    assert.ok(!json.changes.some((change) => change.productId === 3), 'Lip Balm has no photo and must not appear as a change')
  })

  await check('applying stores every photo -- cover column AND the gallery table', async () => {
    seed()
    const preview = await post('/wire-images/preview', {})
    const { status, json } = await post('/wire-images', { changes: preview.json.changes })
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(json.updated, 2, 'two products had photos to wire')

    const rose = db.prepare('SELECT image_path FROM products WHERE id = 1').get()
    assert.strictEqual(rose.image_path, '/uploads/rose-1.jpg', 'the cover must be the photo named _1')
    assert.deepStrictEqual(
      gallery(1),
      ['/uploads/rose-1.jpg', '/uploads/rose-2.jpg', '/uploads/rose-3.jpg'],
      'all three photos must reach product_images -- this is the exact bug: only one used to survive, and the gallery was never written',
    )
  })

  await check('re-running finds nothing left to do -- already-wired products are not re-listed', async () => {
    seed()
    const first = await post('/wire-images/preview', {})
    await post('/wire-images', { changes: first.json.changes })
    const second = await post('/wire-images/preview', {})
    assert.strictEqual(second.json.counts.wouldChange, 0, `expected nothing pending on a second run, got ${JSON.stringify(second.json.changes)}`)
  })

  await check('a product whose COVER is already right but whose gallery is incomplete still shows as pending', async () => {
    seed()
    db.prepare("UPDATE products SET image_path = '/uploads/rose-1.jpg' WHERE id = 1").run()
    const { json } = await post('/wire-images/preview', {})
    const rose = json.changes.find((change) => change.productId === 1)
    assert.ok(rose, 'a matching cover is not proof the other two photos are attached')
    assert.strictEqual(rose.imagePaths.length, 3)
  })

  await check('unwire detaches the selected products only, and deletes no files', async () => {
    seed()
    const preview = await post('/wire-images/preview', {})
    await post('/wire-images', { changes: preview.json.changes })

    const { status, json } = await post('/unwire-images', { productIds: [1] })
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(db.prepare('SELECT image_path FROM products WHERE id = 1').get().image_path, null)
    assert.deepStrictEqual(gallery(1), [], 'the gallery rows must go too, not just the cover column')
    assert.strictEqual(
      db.prepare('SELECT image_path FROM products WHERE id = 2').get().image_path,
      '/uploads/chanel-5.jpg',
      'unwiring one product must not touch another',
    )
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM file_assets').get().n, 5, 'unwire detaches; it must never delete the library files')
  })

  await check('unwire refuses an empty selection instead of reading it as "everything"', async () => {
    seed()
    const preview = await post('/wire-images/preview', {})
    await post('/wire-images', { changes: preview.json.changes })

    const { status, json } = await post('/unwire-images', { productIds: [] })
    assert.strictEqual(status, 400, JSON.stringify(json))
    assert.strictEqual(
      db.prepare('SELECT image_path FROM products WHERE id = 1').get().image_path,
      '/uploads/rose-1.jpg',
      'a dropped id array must not clear the whole catalog',
    )
  })

  await check('unwire with all: true clears every product, and re-wiring restores them from the untouched library', async () => {
    seed()
    const preview = await post('/wire-images/preview', {})
    await post('/wire-images', { changes: preview.json.changes })

    await post('/unwire-images', { all: true })
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM products WHERE image_path IS NOT NULL').get().n, 0)
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM product_images').get().n, 0)

    // The whole point of detach-not-delete: this is recoverable.
    const again = await post('/wire-images/preview', {})
    await post('/wire-images', { changes: again.json.changes })
    assert.deepStrictEqual(gallery(1), ['/uploads/rose-1.jpg', '/uploads/rose-2.jpg', '/uploads/rose-3.jpg'])
  })

  console.log(failed ? `\n${failed} check(s) FAILED, ${passed} passed.` : `\nAll ${passed} wire-image checks passed.`)
  process.exit(failed ? 1 : 0)
}

main()
