const { withProductStockGuard } = require('./harness/product_stock_guard.cjs')
// Regression test for step (2) of the "Permissions UI redesign" item
// (progress.md): lib/reviewGate.ts's maybeQueueForReview actually queueing
// a write instead of applying it when the acting user's tier for a
// REVIEW_TIER_KEYS section is 'review', and lib/reviewApply.ts +
// routes/reviewQueue.ts's POST /:id/approve actually replaying that write
// once approved -- exercised end-to-end through the real
// routes/fees.ts DELETE /:id (the one write route currently wired) and
// routes/reviewQueue.ts, against a real in-memory SQLite database with
// the real migrations applied. Same transpile-the-real-source-and-run-it
// approach as test-returns-batch-restock-pure.cjs; only auth/audit/
// broadcast/conflict-control are stubbed to permissive no-ops.
//
// Run (from cloudflare/): node scripts/test-review-gate-pure.cjs

const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const assert = require('assert')
const Module = require('module')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const rawDb = openDb(loadAll())

// lib/productWrites.ts (part 152) calls `env.DB.prepare(sql).all()`
// directly, bypassing getDb() -- correct against the real Cloudflare
// D1Database, whose raw PreparedStatement.all() returns
// `{ results, success, meta }`. This harness's own d1compat.cjs `.all()`
// deliberately returns a plain array instead (every other module in this
// codebase reaches it through getDb()'s own D1CompatStatement, which does
// that unwrapping itself) -- so `fakeEnv.DB` needs a thin adapter that
// re-wraps `.all()`'s return into the real shape for this one direct
// caller, without changing the shared rawDb any other stub in this file
// still uses unwrapped (the top-of-file `db` object below intentionally
// calls `rawDb.prepare(sql).all(params)` and expects a plain array).
function wrapAsRawD1(underlying) {
  return {
    prepare(sql) {
      const stmt = underlying.prepare(sql)
      const wrapper = {
        sql,
        // Real D1's .bind(...values) is a rest-args call; d1compat.cjs's
        // own Stmt.bind(params) takes ONE argument but already knows how
        // to treat an array as positional params (see its own _args()) --
        // so pass the whole args array through as that one argument,
        // don't spread it (spreading would silently drop every value
        // after the first).
        bind(...args) { stmt.bind(args); wrapper.params = args; return wrapper },
        async all(...args) { return { results: stmt.all(...args) } },
        async get(...args) { return stmt.get(...args) },
        async run(...args) { return stmt.run(...args) },
      }
      return wrapper
    },
    batch: (items) => underlying.batch(items),
    exec: (sql) => underlying.exec(sql),
  }
}
const fakeEnv = { DB: wrapAsRawD1(rawDb) }

// d1compat.cjs's `run()` mimics the RAW D1Database result shape (`{success,
// meta: {last_row_id, changes}}`) -- correct for a module handed a raw
// D1Database directly, but every module this test loads (pendingActions.ts,
// reviewApply.ts, routes/fees.ts, routes/reviewQueue.ts) imports `getDb`
// from `./db`/`../lib/db` (lib/db.ts), whose real D1Compat.run() already
// flattens that into `{changes, lastInsertRowid}` at the top level. Handing
// those modules the raw harness db directly (as an earlier version of this
// file did) skips that flattening, so e.g. pendingActions.ts's
// `result.changes > 0` silently reads `undefined` and always evaluates
// false -- caught by this file's own "approving a queued delete actually
// deletes the fee" check (markPendingActionApproved kept returning false
// even though the underlying UPDATE really did match and change the row).
// Same fix, same reasoning as test-pending-actions-pure.cjs's own
// `dbForPendingActions` wrapper -- applied here as the shared `db` every
// stub below points at, since this file (unlike that one) loads several
// modules that all need the identical flattening.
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
    return rawDb.batch(items)
  },
  async batchOnce(items) { return this.batch(items) },
  exec(sql) {
    rawDb.exec(sql)
  },
}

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
    if (request in requireOverrides) return requireOverrides[request]
    if (request === '../lib/contactDeleteGuard') return loadReal('lib/contactDeleteGuard.ts')
    if (request === './productCostReview' || request === '../lib/productCostReview') return loadReal('lib/productCostReview.ts', { './catalogCostRecompute': loadReal('lib/catalogCostRecompute.ts', { './moneyPrecision': loadReal('lib/moneyPrecision.ts') }) })
    return originalLoad.call(this, request, parent, isMain)
  }
  const moduleObj = { exports: {} }
  new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(
    moduleObj.exports, withProductStockGuard(require), moduleObj, sourcePath, path.dirname(sourcePath),
  )
  Module._load = originalLoad
  return moduleObj.exports
}

// toDbBool is real, tiny, and pure (no DB access) -- transpiled and loaded
// directly here rather than re-typed by hand a third time, so this stub
// can't silently drift from lib/db.ts's real implementation the way the
// old routes/branches.ts-local copy drifted from lib/reviewApply.ts's own
// naive `value ? 1 : 0` before this session's fix.
const { toDbBool } = loadReal('lib/db.ts', { './importMaintenanceFence': {
    getImportFencedDb: async () => { throw new Error('getImportFencedDb should not be called by this pure test') },
    withImportMaintenanceWriteFence: async () => { throw new Error('withImportMaintenanceWriteFence should not be called by this pure test') },
    isImportMaintenanceFenceError: () => false,
    ImportMaintenanceFenceError: class ImportMaintenanceFenceError extends Error {},
  } })
const dbStub = { './db': { getDb: () => db, toDbBool }, '../lib/db': { getDb: () => db, toDbBool } }
const realAudit = loadReal('lib/audit.ts', dbStub)
const auditStub = { './audit': { changedFields: () => null, auditChangeColumns: () => ({ old_value: null, new_value: null }), isSecretShapedAuditKey: () => false, audit: async () => {} }, '../lib/audit': { changedFields: () => null, auditChangeColumns: () => ({ old_value: null, new_value: null }), isSecretShapedAuditKey: () => false, audit: async () => {} } }
for (const stub of Object.values(auditStub)) stub.buildAuditStatement = realAudit.buildAuditStatement
const broadcastStub = {
  './broadcastHub': { broadcast: async () => {} },
  '../durable-objects/broadcastHub': { broadcast: async () => {} },
}

// Real, pure -- loaded first since everything else depends on it.
const permissions = loadReal('lib/permissions.ts')
const acquisitionCostAccess = loadReal('lib/acquisitionCostAccess.ts', { './permissions': permissions })
const media = loadReal('lib/media.ts')
const sqlBinding = loadReal('lib/sqlBinding.ts')
const productImagePermission = loadReal('lib/productImagePermission.ts', {
  './media': media,
  './sqlBinding': sqlBinding,
})
const pendingActions = loadReal('lib/pendingActions.ts', { ...dbStub, '../index': {} })
// N13: the shared actor / branch kernels these routes now import.
const actorSnapshotKernel = loadReal('lib/actorSnapshot.ts')
const feeOperationReceiptKernel = loadReal('lib/feeOperationReceipt.ts')
const reviewGate = loadReal('lib/reviewGate.ts', {
  './actorSnapshot': actorSnapshotKernel,
  './permissions': permissions,
  './pendingActions': pendingActions,
  '../index': {},
})
// F65 adds reviewed product removal to the shared approval path. Fee approval
// is the behavior under test here, so removal remains an inert load-time stub.
class ProductRemoveError extends Error {
  constructor(code, message, status = 409) { super(message); this.code = code; this.status = status }
}
const productDeleteStub = {
  ProductRemoveError,
  parseProductRemovePendingPointer: () => null,
  parseProductRemovePlan: () => { throw new Error('unrelated product removal') },
  productRemoveApprovalStatements: () => [],
  productRemovePlanDigest: async () => '',
}
// batchCode.ts is pure (no D1/Env dependency) -- productWrites.ts's
// seedInitialBatchForNewProduct now derives lot_code through it
// (dateToBatchCode), so it needs to be the real transpiled module, not
// left to fall through to node's own require() (which can't resolve a
// bare .ts file).
const batchCode = loadReal('lib/batchCode.ts')
// businessDateWindow.ts is pure (no D1/Env dependency) -- routes/fees.ts now
// derives its default fee_date through it (businessToday), so it needs to be
// the real transpiled module, same treatment as batchCode.ts/searchMatch.ts
// below, not left to fall through to node's own require() (which resolves
// relative imports against this script's own directory, not the real
// src/routes/ location, and can't resolve a bare .ts file either way).
const businessDateWindow = loadReal('lib/businessDateWindow.ts')
// searchMatch.ts is pure (no D1/Env dependency) -- productWrites.ts's
// insertRow/updateRow now derive name_normalized/unit_normalized/
// brand_compact through it (migrations/0037_product_search_compact_
// columns.sql), so it needs to be the real transpiled module, same
// treatment as batchCode.ts above, not left to fall through to node's
// own require() (which can't resolve a bare .ts file).
const searchMatch = loadReal('lib/searchMatch.ts')
const branchRoles = loadReal('lib/branchRoles.ts')
const canonicalBranchIdentity = loadReal('lib/canonicalBranchIdentity.ts', {
  './db': { toDbBool },
  './branchRoles': branchRoles,
})
const branchWrites = loadReal('lib/branchWrites.ts', {
  './db': { toDbBool },
  './canonicalBranchIdentity': canonicalBranchIdentity,
})
const branchRoleGuards = loadReal('lib/branchRoleGuards.ts', { './branchRoles': branchRoles })
const schemaProbeReal = loadReal('lib/schemaProbe.ts')
const productWrites = loadReal('lib/productWrites.ts', { './schemaProbe': schemaProbeReal,
  './conflictControl': loadReal('lib/conflictControl.ts'),
  './stockMutationReceipt': loadReal('lib/stockMutationReceipt.ts', { './schemaObjectProbe': require('./harness/schema_object_probe.cjs') }),
  './receivingBranch': loadReal('lib/receivingBranch.ts'),
  './branchRedirectWrite': require('./harness/branch_redirect_write.cjs'), // CUTOVER-LR
  './businessMaintenanceGuard': loadReal('lib/businessMaintenanceGuard.ts'),
  './pendingActions': pendingActions,
  './audit': realAudit,
  './catalogCostRecompute': loadReal('lib/catalogCostRecompute.ts', { './moneyPrecision': loadReal('lib/moneyPrecision.ts') }),
  './moneyPrecision': loadReal('lib/moneyPrecision.ts'),
  ...dbStub,
  './media': { sanitizeMediaList: (list) => (Array.isArray(list) ? list : []) },
  './batchCode': batchCode,
  './businessDateWindow': businessDateWindow,
  './searchMatch': searchMatch,
  // importImageMatch.ts is pure (no D1/Env dependency) -- productWrites.ts's
  // syncProductImageGallery now derives its slice cap through it
  // (MAX_IMAGES_PER_PRODUCT), same treatment as batchCode.ts/searchMatch.ts
  // above, not left to fall through to node's own require() (which can't
  // resolve a bare .ts file).
  './importImageMatch': { MAX_IMAGES_PER_PRODUCT: 3 },
  './productDiscountGate': loadReal('lib/productDiscountGate.ts'),
  '../index': {},
})
const reviewApply = loadReal('lib/reviewApply.ts', {
  './stockReason': loadReal('lib/stockReason.ts'),
  // Real module: an approved plan-less cost edit records its typed-cost entry (U-cost).
  './catalogCostRecompute': loadReal('lib/catalogCostRecompute.ts', { './moneyPrecision': loadReal('lib/moneyPrecision.ts') }),
  ...dbStub,
  ...auditStub,
  ...broadcastStub,
  './pendingActions': pendingActions,
  './productWrites': productWrites,
  './productDiscountGate': loadReal('lib/productDiscountGate.ts'),
  // The approved create-fold (owner ruling 16) is exercised by test-create-fold-stock-in-native.cjs; no case here queues a twin.
  './createFold': { foldCreateIntoExisting: async () => { throw new Error('createFold is not part of this test') }, foldCreateWithStockInWrite: async () => { throw new Error('createFold is not part of this test') } },
  './branchWrites': branchWrites,
  './canonicalBranchIdentity': canonicalBranchIdentity,
  './conflictControl': loadReal('lib/conflictControl.ts'),
  './businessMaintenanceGuard': loadReal('lib/businessMaintenanceGuard.ts'),
  './branchRoleGuards': branchRoleGuards,
  './permissions': permissions,
  './productImagePermission': productImagePermission,
  // Real module: approval judges a queued create/edit by the route's own identity lookup (finding I).
  './productIdentity': loadReal('lib/productIdentity.ts', { './sqlBinding': sqlBinding,
    './productDetailRule': loadReal('lib/productDetailRule.ts', { './moneyPrecision': loadReal('lib/moneyPrecision.ts') }) }),
  './cache': { bumpVersion: async () => {} },
  './productDelete': productDeleteStub,
  '../index': {},
})

const feesRoute = loadReal('routes/fees.ts', { '../lib/schemaObjectProbe': require('./harness/schema_object_probe.cjs'),
  '../lib/filterPicks': loadReal('lib/filterPicks.ts'),
  // CUTOVER-LR: fees.ts resolves a disabled-branch redirect through the real branchEffect module.
  '../lib/branchEffect': loadReal('lib/branchEffect.ts', { './branchRoles': branchRoles, './sqlBinding': loadReal('lib/sqlBinding.ts') }),
  '../lib/moneyPrecision': loadReal('lib/moneyPrecision.ts'),
  // The expense's riel cash rule (whole 100-riel notes, owner 27 Oct 2026): the real module, not a copy.
  '../lib/saleStatusResolution': require('./harness/sale_status_resolution.cjs'),
  ...dbStub,
  ...auditStub,
  ...broadcastStub,
  '../lib/auth': { requireAuth: async (c, next) => { c.set('user', CURRENT_USER); return next() } },
  '../lib/permissions': permissions,
  '../lib/actorSnapshot': actorSnapshotKernel,
  '../lib/feeOperationReceipt': feeOperationReceiptKernel,
  '../lib/reviewGate': reviewGate,
  '../lib/cache': { bumpVersion: async () => {}, bumpVersions: async () => {} },
  '../lib/branchRoles': branchRoles,
  '../lib/branchEffect': loadReal('lib/branchEffect.ts', { './branchRoles': branchRoles, './sqlBinding': loadReal('lib/sqlBinding.ts') }),
  // fee_date is a TYPED date now, read day-first through the shared kernel,
  // so routes/fees.ts imports batchCode.ts too -- the same real transpiled
  // module loaded above, not a stub, so the order under test is the real one.
  '../lib/batchCode': batchCode,
  '../lib/businessDateWindow': businessDateWindow,
  '../lib/telegram': { sendTelegramEvent: async () => false },
  // Real and pure: the expense DELETE now admits a stated version (expected_updated_at) through the same
  // helpers as the edit, so a partial stub here would only test the stub.
  '../lib/conflictControl': loadReal('lib/conflictControl.ts'),
  // E1-F: the report and the list consult the read switch `expense_reads` (off here: the old statements), and read their caps from the plan table.
  '../lib/expenseReads': loadReal('lib/expenseReads.ts', { './readSwitches': { readSwitch: async () => false } }),
  '../lib/planTier': loadReal('lib/planTier.ts'),
})

const reviewQueueRoute = loadReal('routes/reviewQueue.ts', {
  '../lib/reviewApprovalPermission': loadReal('lib/reviewApprovalPermission.ts', {
    ...dbStub, './permissions': permissions, './acquisitionCostAccess': acquisitionCostAccess,
    './productWrites': productWrites, './productImagePermission': productImagePermission,
    // The create branch asks whether a same-identity product exists (owner ruling 16: a stock-in needs inventory:adjust).
    './productIdentity': loadReal('lib/productIdentity.ts', { './sqlBinding': sqlBinding,
      './productDetailRule': loadReal('lib/productDetailRule.ts', { './moneyPrecision': loadReal('lib/moneyPrecision.ts') }) }),
    './moneyPrecision': loadReal('lib/moneyPrecision.ts'), './productDiscountGate': loadReal('lib/productDiscountGate.ts'),
    './productSupplierGate': loadReal('lib/productSupplierGate.ts'),
  }),
  '../lib/branchRedirectWrite': require('./harness/branch_redirect_write.cjs'), // CUTOVER-LR
  ...dbStub,
  '../lib/acquisitionCostAccess': acquisitionCostAccess,
  '../lib/productDiscountGate': loadReal('lib/productDiscountGate.ts'),
  '../lib/productWrites': productWrites,
  '../lib/actorSnapshot': actorSnapshotKernel,
  '../lib/auth': { requireAuth: async (c, next) => { c.set('user', CURRENT_USER); return next() } },
  '../lib/permissions': permissions,
  ...auditStub,
  ...broadcastStub,
  '../lib/pendingActions': pendingActions,
  '../lib/reviewApply': reviewApply,
  '../lib/branchWrites': branchWrites,
  '../lib/productImagePermission': productImagePermission,
  '../lib/productDelete': productDeleteStub,
})

const feesApp = feesRoute.default
const reviewApp = reviewQueueRoute.default

// Same reasoning as test-returns-batch-restock-pure.cjs's own comment:
// routes/fees.ts and routes/reviewQueue.ts both fire c.executionCtx-free
// side effects here (stubbed audit/broadcast take no real ExecutionContext),
// but Hono's own Context still requires SOMETHING to answer
// c.executionCtx if any code path reads it -- neither route does here, so
// no fake is strictly required, but passing one costs nothing and guards
// against a future edit that adds a waitUntil call the way returns.ts has.
const fakeExecutionCtx = { waitUntil: (p) => { p?.catch?.(() => {}) }, passThroughOnException: () => {} }

let CURRENT_USER = null
const FULL_USER = { id: 1, username: 'full', name: 'Full Access', permissions: JSON.stringify({ fees: true, review: true }) }
const REVIEW_TIER_USER = { id: 2, username: 'reviewtier', name: 'Review Tier', permissions: JSON.stringify({ fees: 'review' }) }
const REVIEWER_USER = { id: 3, username: 'reviewer', name: 'Reviewer', permissions: JSON.stringify({ review: true, fees: true, products: true, inventory: true, branches: true, product_cost_edit: true }) }

async function req(app, user, method, url, body) {
  CURRENT_USER = user
  const res = await app.request(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body != null ? JSON.stringify(body) : undefined,
  }, fakeEnv, fakeExecutionCtx)
  const json = await res.json().catch(() => null)
  return { status: res.status, json }
}

function seedFee() {
  db.exec('DELETE FROM fees; DELETE FROM pending_actions;')
  const result = db.prepare(`
    INSERT INTO fees (fee_type, label, amount_usd, amount_khr, fee_date)
    VALUES ('other', 'Test fee', 5, 20000, '2026-08-18')
  `).run()
  return result.lastInsertRowid
}

let passed = 0
async function check(name, fn) {
  await fn()
  passed += 1
  console.log(`PASS ${name}`)
}

async function main() {
  await check('atomic adapter rolls back failures and retains mixed SELECT results', async () => {
    rawDb.exec('CREATE TEMP TABLE fixture_atomic_probe (value INTEGER NOT NULL)')
    await assert.rejects(db.batchOnce([
      { sql: 'INSERT INTO fixture_atomic_probe VALUES (1)', params: {} },
      { sql: 'INSERT INTO fixture_atomic_probe VALUES (NULL)', params: {} },
    ]), /NOT NULL/)
    assert.equal(rawDb.prepare('SELECT COUNT(*) AS n FROM fixture_atomic_probe').get().n, 0)
    const results = await db.batchOnce([
      { sql: 'INSERT INTO fixture_atomic_probe VALUES (2)', params: {} },
      { sql: 'SELECT value FROM fixture_atomic_probe', params: {} },
    ])
    assert.equal(results[1].results[0].value, 2)
    rawDb.exec('DROP TABLE fixture_atomic_probe')
  })
  await check('a Full Access user deletes a fee directly, no pending row created', async () => {
    const feeId = seedFee()
    const { status, json } = await req(feesApp, FULL_USER, 'DELETE', `/${feeId}`)
    assert.strictEqual(status, 200, JSON.stringify(json))
    const stillExists = await db.prepare('SELECT id FROM fees WHERE id = @id').get({ id: feeId })
    assert.strictEqual(stillExists, undefined, 'fee should be gone -- Full Access deletes directly')
    const pendingCount = db.prepare('SELECT COUNT(*) AS n FROM pending_actions').get().n
    assert.strictEqual(pendingCount, 0, 'no pending row should exist for a Full Access delete')
  })

  await check('a Review Required user\'s delete is queued, NOT applied, and returns 202', async () => {
    const feeId = seedFee()
    const { status, json } = await req(feesApp, REVIEW_TIER_USER, 'DELETE', `/${feeId}`)
    assert.strictEqual(status, 202, JSON.stringify(json))
    assert.strictEqual(json.pending, true)
    assert.ok(Number.isFinite(json.pendingActionId), 'response should include the new pending_actions id')

    const stillExists = await db.prepare('SELECT id FROM fees WHERE id = @id').get({ id: feeId })
    assert.ok(stillExists, 'fee must NOT be deleted yet -- only queued')

    const pendingRow = await db.prepare('SELECT * FROM pending_actions WHERE id = @id').get({ id: json.pendingActionId })
    assert.strictEqual(pendingRow.section, 'fees')
    assert.strictEqual(pendingRow.action_type, 'delete')
    assert.strictEqual(pendingRow.entity_type, 'fee')
    assert.strictEqual(pendingRow.entity_id, feeId)
    assert.strictEqual(pendingRow.status, 'open')
    assert.strictEqual(pendingRow.requested_by, REVIEW_TIER_USER.id)
  })

  await check('approving a queued delete actually deletes the fee and marks the row approved', async () => {
    const feeId = seedFee()
    const queued = await req(feesApp, REVIEW_TIER_USER, 'DELETE', `/${feeId}`)
    const pendingId = queued.json.pendingActionId

    const { status, json } = await req(reviewApp, REVIEWER_USER, 'POST', `/${pendingId}/approve`)
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(json.data.status, 'approved')
    assert.strictEqual(json.data.reviewed_by, REVIEWER_USER.id)

    const feeGone = await db.prepare('SELECT id FROM fees WHERE id = @id').get({ id: feeId })
    assert.strictEqual(feeGone, undefined, 'approval should have actually deleted the fee, not just changed the queue row')
  })

  await check('rejecting a queued delete leaves the fee untouched', async () => {
    const feeId = seedFee()
    const queued = await req(feesApp, REVIEW_TIER_USER, 'DELETE', `/${feeId}`)
    const pendingId = queued.json.pendingActionId

    const { status, json } = await req(reviewApp, REVIEWER_USER, 'POST', `/${pendingId}/reject`, { reason: 'Not needed' })
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(json.data.status, 'rejected')
    assert.strictEqual(json.data.reject_reason, 'Not needed')

    const feeStillThere = await db.prepare('SELECT id FROM fees WHERE id = @id').get({ id: feeId })
    assert.ok(feeStillThere, 'a rejected pending delete must never have touched the real row')
  })

  await check('approving an already-approved row is rejected with 409, not double-applied', async () => {
    const feeId = seedFee()
    const queued = await req(feesApp, REVIEW_TIER_USER, 'DELETE', `/${feeId}`)
    const pendingId = queued.json.pendingActionId
    const first = await req(reviewApp, REVIEWER_USER, 'POST', `/${pendingId}/approve`)
    assert.strictEqual(first.status, 200)
    const second = await req(reviewApp, REVIEWER_USER, 'POST', `/${pendingId}/approve`)
    assert.strictEqual(second.status, 409, JSON.stringify(second.json))
  })

  await check('a section/action with no registered applier fails loudly (501), row stays open', async () => {
    // Simulate a genuinely not-yet-wired section (e.g. inventory, still
    // open per progress.md's gate+applier wiring item) reaching the queue
    // by inserting a pending row directly, bypassing lib/reviewGate.ts --
    // this is exactly the state the queue would be in if a route started
    // calling maybeQueueForReview before reviewApply.ts had a matching
    // entry. products/delete/product used to be this test's example but
    // now has a real registered applier (see the next check), so this
    // uses 'inventory' instead -- still unregistered as of part 152.
    const insertResult = db.prepare(`
      INSERT INTO pending_actions (section, action_type, entity_type, entity_id, payload_json, status)
      VALUES ('inventory', 'delete', 'inventory_item', 999, '{}', 'open')
    `).run()
    const pendingId = insertResult.lastInsertRowid

    const { status, json } = await req(reviewApp, REVIEWER_USER, 'POST', `/${pendingId}/approve`)
    assert.strictEqual(status, 501, JSON.stringify(json))
    assert.strictEqual(json.code, 'no_review_applier')

    const row = await db.prepare('SELECT status FROM pending_actions WHERE id = @id').get({ id: pendingId })
    assert.strictEqual(row.status, 'open', 'a failed apply must never mark the row approved')
  })

  await check('products/create/product applier: approving actually inserts the row, not just marks it approved', async () => {
    // part 152: products' create/update/delete appliers, exercised
    // directly against pending_actions (no routes/products.ts route in
    // this pure harness -- that route needs Hono/auth/rate-limiting this
    // file deliberately doesn't load, same reasoning productWrites.ts was
    // split out for) rather than through a real POST /api/products.
    db.exec(`
      CREATE TABLE IF NOT EXISTS products (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, is_active INTEGER,
        created_at TEXT, updated_at TEXT
      )
    `)
    const insertResult = db.prepare(`
      INSERT INTO pending_actions (section, action_type, entity_type, entity_id, payload_json, status)
      VALUES ('products', 'create', 'product', NULL, '{"name":"Test Lipstick"}', 'open')
    `).run()
    const pendingId = insertResult.lastInsertRowid

    const { status, json } = await req(reviewApp, REVIEWER_USER, 'POST', `/${pendingId}/approve`)
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(json.data.status, 'approved')

    const created = await db.prepare(`SELECT name, is_active FROM products WHERE name = 'Test Lipstick'`).get()
    assert.ok(created, 'approving a pending product create must actually insert the row')
    assert.strictEqual(created.is_active, 1)
  })

  await check('products/create/product applier: seeds branch_stock at every active branch (0 elsewhere, real qty at the chosen branch) and a default batch -- regression for the bug found this session (chat), where this applier hand-rolled a single-branch INSERT instead of reusing seedBranchStockForNewProduct/seedInitialBatchForNewProduct like routes/products.ts POST / does', async () => {
    // Two active branches, one inactive (should be skipped, same as the
    // direct-create path) -- reuses the real `branches` table from
    // migrations, not a stub, so this exercises seedBranchStockForNewProduct's
    // real `WHERE is_active = 1` query.
    const branchA = db.prepare(`INSERT INTO branches (name, is_active) VALUES ('Branch A', 1)`).run().lastInsertRowid
    const branchB = db.prepare(`INSERT INTO branches (name, is_active) VALUES ('Branch B', 1)`).run().lastInsertRowid
    db.prepare(`INSERT INTO branches (name, is_active) VALUES ('Closed Branch', 0)`).run()

    const insertResult = db.prepare(`
      INSERT INTO pending_actions (section, action_type, entity_type, entity_id, payload_json, status)
      VALUES ('products', 'create', 'product', NULL, @payload, 'open')
    `).run({ payload: JSON.stringify({ name: 'Test Blush', branch_id: branchA, stock_quantity: 12 }) })
    const pendingId = insertResult.lastInsertRowid

    const { status, json } = await req(reviewApp, REVIEWER_USER, 'POST', `/${pendingId}/approve`)
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(json.data.status, 'approved')

    const product = await db.prepare(`SELECT id FROM products WHERE name = 'Test Blush'`).get()
    assert.ok(product, 'approving a pending product create must actually insert the row')

    const chosenStock = await db.prepare(`SELECT quantity FROM branch_stock WHERE product_id = @id AND branch_id = @branchId`).get({ id: product.id, branchId: branchA })
    assert.ok(chosenStock, 'the chosen branch must get an explicit branch_stock row, not just be implied by products.stock_quantity')
    assert.strictEqual(chosenStock.quantity, 12)

    const otherBranchStock = await db.prepare(`SELECT quantity FROM branch_stock WHERE product_id = @id AND branch_id = @branchId`).get({ id: product.id, branchId: branchB })
    assert.ok(otherBranchStock, 'every OTHER active branch must also get an explicit tracked-at-0 row -- a missing row reads as "not tracked here" (see seedBranchStockForNewProduct\'s own comment), not as zero, which is exactly the "only showed up at the one branch it was created against" bug this fix closes')
    assert.strictEqual(otherBranchStock.quantity, 0)

    const defaultBatch = await db.prepare(`SELECT id FROM product_batches WHERE variant_product_id = @id AND batch_key = @batchKey`).get({ id: product.id, batchKey: `initial:${product.id}` })
    assert.ok(defaultBatch, 'a review-approved product must get the same "day added" default batch a directly-created product gets')
  })

  await check('inventory/update/inventory_reason applier: approving actually writes the settings row, not just marks it approved', async () => {
    // part 152: the first inventory write wired into the review queue --
    // see routes/inventory.ts's own comment for why adjust/transfer/
    // move-row are deliberately NOT wired yet (live batch/stock state at
    // apply time). Exercised directly against pending_actions, same
    // reasoning as the products check above.
    const insertResult = db.prepare(`
      INSERT INTO pending_actions (section, action_type, entity_type, entity_id, payload_json, status)
      VALUES ('inventory', 'update', 'inventory_reason', NULL, '{"items":[{"id":"r1","label":"Damaged"}]}', 'open')
    `).run()
    const pendingId = insertResult.lastInsertRowid

    const { status, json } = await req(reviewApp, REVIEWER_USER, 'POST', `/${pendingId}/approve`)
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(json.data.status, 'approved')

    const row = await db.prepare(`SELECT value FROM settings WHERE key = 'inventory_saved_reasons'`).get()
    assert.ok(row, 'approving a pending inventory_reason update must actually write the settings row')
    const items = JSON.parse(row.value)
    assert.strictEqual(items.length, 1)
    assert.strictEqual(items[0].label, 'Damaged')
  })

  await check('historical branch create/delete/identity actions stay open and cannot bypass the fixed pair', async () => {
    db.prepare(`INSERT INTO users(id,username,name,password,permissions,is_active) VALUES(71,'branch-requester','Branch requester','fixture','{"branches":"review"}',1)`).run()
    const shopId = db.prepare(`INSERT INTO branches (name, location, is_default, is_active) VALUES ('Shop', 'before', 1, 1)`).run().lastInsertRowid
    const attempts = [
      { action: 'create', entityId: null, payload: { name: 'Test Branch' } },
      { action: 'delete', entityId: shopId, payload: { id: shopId } },
      { action: 'update', entityId: shopId, payload: { name: 'Depot', location: 'forbidden' } },
      { action: 'update', entityId: shopId, payload: { name: 'Shop', is_active: 0, location: 'forbidden' } },
    ]
    for (const attempt of attempts) {
      const inserted = db.prepare(`
        INSERT INTO pending_actions (section, action_type, entity_type, entity_id, payload_json, status, requested_by, expected_entity_state_json)
        VALUES ('branches', @action, 'branch', @entityId, @payload, 'open',71,@baseline)
      `).run({ action: attempt.action, entityId: attempt.entityId, payload: JSON.stringify(attempt.payload),
        baseline: branchWrites.branchExpectedStateJson(db.prepare('SELECT * FROM branches WHERE id=@id').get({ id: shopId })) })
      const { status, json } = await req(reviewApp, REVIEWER_USER, 'POST', `/${inserted.lastInsertRowid}/approve`)
      assert.strictEqual(status, 500, JSON.stringify(json))
      assert.strictEqual(json.error, canonicalBranchIdentity.CANONICAL_BRANCH_IDENTITY_ERROR)
      assert.strictEqual(db.prepare('SELECT status FROM pending_actions WHERE id=@id').get({ id: inserted.lastInsertRowid }).status, 'open')
    }
    assert.strictEqual(db.prepare(`SELECT COUNT(*) AS count FROM branches WHERE name='Test Branch'`).get().count, 0)
    assert.deepStrictEqual({ ...db.prepare('SELECT name,location,is_active FROM branches WHERE id=@id').get({ id: shopId }) }, {
      name: 'Shop', location: 'before', is_active: 1,
    })
  })

  await check('a queued canonical metadata edit is still approvable', async () => {
    const shop = db.prepare(`SELECT id FROM branches WHERE lower(trim(name))='shop' ORDER BY id DESC LIMIT 1`).get()
    assert.ok(shop)
    const inserted = db.prepare(`
      INSERT INTO pending_actions (section, action_type, entity_type, entity_id, payload_json, status,requested_by,expected_entity_state_json)
      VALUES ('branches', 'update', 'branch', @entityId, @payload, 'open',71,@baseline)
    `).run({ entityId: shop.id, payload: JSON.stringify({ name: 'Shop', is_active: 1, location: 'approved metadata' }),
      baseline: branchWrites.branchExpectedStateJson(db.prepare('SELECT * FROM branches WHERE id=@id').get({ id: shop.id })) })
    const { status, json } = await req(reviewApp, REVIEWER_USER, 'POST', `/${inserted.lastInsertRowid}/approve`)
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(json.data.status, 'approved')
    assert.deepStrictEqual({ ...db.prepare('SELECT name,location,is_active FROM branches WHERE id=@id').get({ id: shop.id }) }, {
      name: 'Shop', location: 'approved metadata', is_active: 1,
    })
  })

  await check('legacy branch approval returns conflict and preserves pending history and metadata', async () => {
    const shop = db.prepare(`SELECT * FROM branches WHERE lower(trim(name))='shop' ORDER BY id DESC LIMIT 1`).get()
    const inserted = db.prepare(`INSERT INTO pending_actions(section,action_type,entity_type,entity_id,payload_json,status,requested_by)
      VALUES('branches','update','branch',@id,'{"notes":"must not apply"}','open',71)`).run({ id: shop.id })
    const pending = db.prepare('SELECT * FROM pending_actions WHERE id=@id').get({ id: inserted.lastInsertRowid })
    const { status, json } = await req(reviewApp, REVIEWER_USER, 'POST', `/${pending.id}/approve`)
    assert.strictEqual(status, 409, JSON.stringify(json))
    assert.strictEqual(json.code, 'branch_edit_conflict')
    assert.deepStrictEqual(db.prepare('SELECT * FROM pending_actions WHERE id=@id').get({ id: pending.id }), pending)
    assert.deepStrictEqual(db.prepare('SELECT * FROM branches WHERE id=@id').get({ id: shop.id }), shop)
  })

  // ---- N12: no self-approval; the reviewer needs Full in the approved section ----
  await check('N12: a requester who also holds review cannot approve their own queued request (403, row stays open, fee untouched)', async () => {
    const feeId = seedFee()
    const self = { id: 21, username: 'selfie', name: 'Self', permissions: JSON.stringify({ fees: 'review', review: true }) }
    const queued = await req(feesApp, self, 'DELETE', `/${feeId}`)
    assert.strictEqual(queued.status, 202, JSON.stringify(queued.json))
    // Even holding Full in the section, the requester is still the requester.
    const selfFull = { ...self, permissions: JSON.stringify({ fees: true, review: true }) }
    const refused = await req(reviewApp, selfFull, 'POST', `/${queued.json.pendingActionId}/approve`)
    assert.strictEqual(refused.status, 403, JSON.stringify(refused.json))
    assert.strictEqual(refused.json.code, 'review_self_approval')
    assert.ok(/own request/i.test(refused.json.error))
    assert.strictEqual(db.prepare('SELECT status FROM pending_actions WHERE id=@id').get({ id: queued.json.pendingActionId }).status, 'open')
    assert.ok(await db.prepare('SELECT id FROM fees WHERE id=@id').get({ id: feeId }), 'the write must not have been replayed')
    // A different reviewer still approves the same row.
    const approved = await req(reviewApp, REVIEWER_USER, 'POST', `/${queued.json.pendingActionId}/approve`)
    assert.strictEqual(approved.status, 200, JSON.stringify(approved.json))
    assert.strictEqual(await db.prepare('SELECT id FROM fees WHERE id=@id').get({ id: feeId }), undefined)
  })

  await check('N12: the requester can still reject (withdraw) their own request', async () => {
    const feeId = seedFee()
    const self = { id: 22, username: 'selfie2', name: 'Self2', permissions: JSON.stringify({ fees: 'review', review: true }) }
    const queued = await req(feesApp, self, 'DELETE', `/${feeId}`)
    const rejected = await req(reviewApp, self, 'POST', `/${queued.json.pendingActionId}/reject`, { reason: 'withdrawn' })
    assert.strictEqual(rejected.status, 200, JSON.stringify(rejected.json))
  })

  await check('N12: a reviewer without Full in the request\'s section is refused with a coded reason, nothing applied', async () => {
    const feeId = seedFee()
    const queued = await req(feesApp, REVIEW_TIER_USER, 'DELETE', `/${feeId}`)
    const pendingId = queued.json.pendingActionId
    for (const permissions of [
      { review: true },                       // no rights in Fees at all
      { review: true, fees: 'review' },       // Review Required is not Full
    ]) {
      const reviewer = { id: 23, username: 'thin', name: 'Thin', permissions: JSON.stringify(permissions) }
      const refused = await req(reviewApp, reviewer, 'POST', `/${pendingId}/approve`)
      assert.strictEqual(refused.status, 403, JSON.stringify(refused.json))
      assert.strictEqual(refused.json.code, 'review_section_full_required')
      assert.strictEqual(refused.json.section, 'fees')
      assert.strictEqual(db.prepare('SELECT status FROM pending_actions WHERE id=@id').get({ id: pendingId }).status, 'open')
      assert.ok(await db.prepare('SELECT id FROM fees WHERE id=@id').get({ id: feeId }), 'fee must still exist')
    }
    // Full in another section is not Full in this one.
    const wrongSection = { id: 24, username: 'wrong', name: 'Wrong', permissions: JSON.stringify({ review: true, products: true }) }
    assert.strictEqual((await req(reviewApp, wrongSection, 'POST', `/${pendingId}/approve`)).json.code, 'review_section_full_required')
    // And the allowed path: Full in Fees + review.
    const ok = await req(reviewApp, { id: 25, username: 'ok', name: 'Ok', permissions: JSON.stringify({ review: true, fees: true }) }, 'POST', `/${pendingId}/approve`)
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.json))
  })

  await check('N12: an admin (Full everywhere) approves another person\'s request', async () => {
    const feeId = seedFee()
    const queued = await req(feesApp, REVIEW_TIER_USER, 'DELETE', `/${feeId}`)
    const admin = { id: 26, username: 'boss', name: 'Boss', role_code: 'admin', permissions: '{}' }
    const ok = await req(reviewApp, admin, 'POST', `/${queued.json.pendingActionId}/approve`)
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.json))
  })

  await check('N12 UI parity: the Review page mirrors both refusals and ships EN + KM text for the codes', async () => {
    const ui = fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'components', 'review', 'ReviewQueue.tsx'), 'utf8')
    assert.match(ui, /review_self_approval/)
    assert.match(ui, /review_section_full_required/)
    assert.match(ui, /getPermissionTier\(row\.section\) !== 'full'/)
    for (const pack of ['en', 'km']) {
      const strings = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'frontend', 'src', 'lang', pack + '.json'), 'utf8'))
      assert.ok(strings.review_self_approval, pack + ' self-approval text')
      assert.ok(/\{section\}/.test(strings.review_section_full_required || ''), pack + ' section text keeps its {section} placeholder')
    }
  })

  // N12b: self-approval is matched on the ACCOUNT ID, never on a display or user name. Names change
  // (renames) and can repeat (two staff called the same), ids do not.
  await check('N12b: a requester who has since been renamed (same id) is still refused; a different account with the same name approves', async () => {
    const feeId = seedFee()
    const original = { id: 41, username: 'dara', name: 'Dara', permissions: JSON.stringify({ fees: 'review', review: true }) }
    const queued = await req(feesApp, original, 'DELETE', `/${feeId}`)
    assert.strictEqual(queued.status, 202, JSON.stringify(queued.json))
    const pendingId = queued.json.pendingActionId
    assert.strictEqual(db.prepare('SELECT requested_by FROM pending_actions WHERE id=@id').get({ id: pendingId }).requested_by, 41)

    // Same account (id 41), renamed to something unrelated, now Full in fees.
    const renamed = { id: 41, username: 'dara.renamed', name: 'Completely Different Name', permissions: JSON.stringify({ fees: true, review: true }) }
    const refused = await req(reviewApp, renamed, 'POST', `/${pendingId}/approve`)
    assert.strictEqual(refused.status, 403, JSON.stringify(refused.json))
    assert.strictEqual(refused.json.code, 'review_self_approval')
    assert.strictEqual(db.prepare('SELECT status FROM pending_actions WHERE id=@id').get({ id: pendingId }).status, 'open')

    // A different account (id 42) that happens to carry the requester's username and name.
    const namesake = { id: 42, username: 'dara', name: 'Dara', permissions: JSON.stringify({ fees: true, review: true }) }
    const allowed = await req(reviewApp, namesake, 'POST', `/${pendingId}/approve`)
    assert.strictEqual(allowed.status, 200, JSON.stringify(allowed.json))
    assert.strictEqual(allowed.json.data.reviewed_by, 42)
    assert.strictEqual(await db.prepare('SELECT id FROM fees WHERE id=@id').get({ id: feeId }), undefined)
  })

  await check('N12b: the id comparison is numeric, so a string id from a session row still matches', async () => {
    const feeId = seedFee()
    const queued = await req(feesApp, { id: 43, username: 'x', name: 'X', permissions: JSON.stringify({ fees: 'review', review: true }) }, 'DELETE', `/${feeId}`)
    const asString = { id: '43', username: 'other', name: 'Other', permissions: JSON.stringify({ fees: true, review: true }) }
    const refused = await req(reviewApp, asString, 'POST', `/${queued.json.pendingActionId}/approve`)
    assert.strictEqual(refused.status, 403)
    assert.strictEqual(refused.json.code, 'review_self_approval')
  })

  await check('a queued product edit or create whose discount ends before it starts is refused and stays open', async () => {
    const queue = (action, entityId, payload) => db.prepare(`INSERT INTO pending_actions (section, action_type, entity_type, entity_id, payload_json, status, requested_by)
      VALUES ('products', @action, 'product', @entityId, @payload, 'open', 71)`).run({ action, entityId, payload: JSON.stringify(payload) }).lastInsertRowid
    const stateOf = (id) => db.prepare('SELECT status FROM pending_actions WHERE id=@id').get({ id }).status
    const windowOf = () => ({ ...db.prepare(`SELECT discount_starts_at, discount_ends_at FROM products WHERE name='Test Lipstick'`).get() })
    const productId = db.prepare(`SELECT id FROM products WHERE name='Test Lipstick'`).get().id
    const store = (start, end) => db.prepare('UPDATE products SET discount_starts_at=@start, discount_ends_at=@end WHERE id=@id').run({ id: productId, start, end })
    store('2026-12-10', '2026-12-20')
    for (const payload of [{ discount_starts_at: '2026-12-10', discount_ends_at: '2026-12-01' }, { discount_ends_at: '2026-12-09' }, { discount_starts_at: '2026-12-21' }]) {
      const pendingId = queue('update', productId, payload)
      const { status, json } = await req(reviewApp, REVIEWER_USER, 'POST', `/${pendingId}/approve`)
      assert.strictEqual(status, 409, JSON.stringify([payload, json]))
      assert.strictEqual(json.code, 'date_window_reversed')
      assert.strictEqual(stateOf(pendingId), 'open', 'the request can still be repaired or rejected')
      assert.deepStrictEqual(windowOf(), { discount_starts_at: '2026-12-10', discount_ends_at: '2026-12-20' })
    }
    const createId = queue('create', null, { name: 'Test Backwards', discount_starts_at: '2026-12-10', discount_ends_at: '2026-12-01' })
    const created = await req(reviewApp, REVIEWER_USER, 'POST', `/${createId}/approve`)
    assert.strictEqual(created.json.code, 'date_window_reversed', JSON.stringify(created.json))
    assert.strictEqual(stateOf(createId), 'open')
    assert.strictEqual(db.prepare(`SELECT COUNT(*) AS n FROM products WHERE name='Test Backwards'`).get().n, 0)
    store('2026-12-10', '2026-12-01')
    const unchanged = queue('update', productId, { description: 'kept dates', discount_starts_at: '2026-12-10', discount_ends_at: '2026-12-01' })
    const kept = await req(reviewApp, REVIEWER_USER, 'POST', `/${unchanged}/approve`)
    assert.strictEqual(kept.status, 200, 'a reversed window sent back as stored is not a new write: ' + JSON.stringify(kept.json))
    const repaired = queue('update', productId, { discount_ends_at: '2026-12-31' })
    assert.strictEqual((await req(reviewApp, REVIEWER_USER, 'POST', `/${repaired}/approve`)).status, 200)
    assert.strictEqual(windowOf().discount_ends_at, '2026-12-31')
  })

  console.log(`\n${passed} check(s) passed.`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
