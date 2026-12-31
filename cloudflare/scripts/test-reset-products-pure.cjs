// Regression test for reset-data's new mode='products' path (routes/
// system.ts), the user's Aug 21 2026 ask: delete products plus their own
// branch/batch stock, KEEP sales/returns/inventory-movement/contact/
// customer/supplier data untouched. Same approach as test-returns-batch-
// restock-pure.cjs: transpile the REAL route file and lib/coreDataInvariants.ts,
// run them against a real in-memory SQLite database with the current active
// migration chain, and call the actual Hono app.request()
// the same way the real Worker would. Auth/audit/broadcast/cache/R2 are
// stubbed to permissive fakes (there's no real R2/D1 in this sandbox);
// everything about which rows get deleted vs. kept is the real, shipped
// logic.
//
// Run (from cloudflare/): node scripts/test-reset-products-pure.cjs

const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const { loadRealPasswordHash } = require('./harness/password_hash_stub.cjs')
const assert = require('assert')
const Module = require('module')
const { openDb } = require('./harness/d1compat.cjs')

const { loadAll } = require('./harness/load_migrations.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
const stockTransaction = require('../src/lib/stockTransaction.ts')
const migrationsDir = path.join(__dirname, '..', 'migrations')
const migrationNames = fs.readdirSync(migrationsDir).filter(file => file.endsWith('.sql')).sort()
for (const prefix of ['0185_', '0186_', '0188_', '0190_', '0191_']) {
  assert.ok(!migrationNames.some(file => file.startsWith(prefix)), `${prefix} remains outside the active migration chain`)
}
const appliedMigrationSqls = loadAll()

const rawDbHandle = openDb(appliedMigrationSqls)
assert.throws(() => rawDbHandle.prepare("INSERT INTO products(name) VALUES('unadmitted guard control')").run(), /stock_transaction_required/)
const db = rawDbHandle
const fakeEnv = { DB: db, ASSETS: null, CACHE: { get: async () => null, put: async () => {} } }

function transpile(relPath) {
  const sourcePath = path.join(__dirname, '..', 'src', relPath)
  const source = fs.readFileSync(sourcePath, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: sourcePath,
  })
  return outputText
}

// What a REAL module needs beyond what its caller lists; a caller's own entry
// wins. lib/currentPasswordGuard.ts keys its limit on the session's sign-in
// (S-auth4: './auth' currentSessionLimitFamily). With no session here the
// family is unknown and the guard keeps its per-cookie fallback; its verdict,
// a real password check (lib/passwordHash.ts), is unchanged. Unused when no
// caller loads it real.
const REAL_LOAD_DEFAULTS = {
  'lib/currentPasswordGuard.ts': { './auth': { currentSessionLimitFamily: async () => null } },
  // lib/coreDataInvariants.ts hashes a seeded admin password through it.
  'lib/coreDataInvariants.ts': { './passwordHash': loadRealPasswordHash(), get './passwordPolicy'() { return loadReal('lib/passwordPolicy.ts') }, get './roleDefaults'() { return loadReal('lib/roleDefaults.ts') } },
}

function loadReal(relPath, requireOverrides = {}) {
  requireOverrides = { ...REAL_LOAD_DEFAULTS[relPath], ...requireOverrides }
  const outputText = transpile(relPath)
  const sourcePath = path.join(__dirname, '..', 'src', relPath)
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === './stockTransaction' || request === '../lib/stockTransaction') return stockTransaction
    if (['./productStockGuard','../lib/productStockGuard'].includes(request)) return require('./harness/product_stock_guard.cjs')
    if (request in requireOverrides) return requireOverrides[request]
    return originalLoad.call(this, request, parent, isMain)
  }
  // Overrides also answer requires made AFTER load: factory reset imports
  // lib/currentPasswordGuard lazily, at request time, once the patch is gone.
  const localRequire = (request) => request === './stockTransaction' || request === '../lib/stockTransaction' ? stockTransaction : (Object.prototype.hasOwnProperty.call(requireOverrides, request) ? requireOverrides[request] : require(request))
  const moduleObj = { exports: {} }
  new Function('exports', 'require', 'module', '__filename', '__dirname', outputText)(
    moduleObj.exports, localRequire, moduleObj, sourcePath, path.dirname(sourcePath),
  )
  Module._load = originalLoad
  return moduleObj.exports
}

// backup_restore, not just backup (Part 513): destructive resets now demand
// the restore/reset permission -- the export-grade 'backup' alone no longer
// clears the gate this test drives.
// A holder of the right who is not an administrator. The session carries what its account row and role hold, as the real lookup does.
const FAKE_USER = { id: 1, username: 'stock-lead', name: 'Test User', role_code: 'reset_holder', role_permissions: '{}', permissions: JSON.stringify({ backup: true, backup_restore: true }) }
// Factory reset demands more (FX-sec): administrator control (the admin role),
// the typed phrase, the caller's REAL current password, a configured seed
// admin password and a backup first. This owner satisfies every guard.
const OWNER_PASSWORD = 'owner-current-password'
const OWNER_PASSWORD_HASH = require('bcryptjs').hashSync(OWNER_PASSWORD, 4)
const OWNER_USER = { id: 900, username: 'admin', name: 'Owner', role_code: 'admin', role_permissions: '{"all":true}', permissions: '{}' }
let sessionUser = FAKE_USER

// Real table list under test -- if PRODUCTS_RESET_TABLES in the shipped
// source drifts (a table added/removed), this import picks up the change
// automatically instead of this test silently checking a stale copy.
const coreDataInvariants = loadReal('lib/coreDataInvariants.ts', {
  './customTableName': loadReal('lib/customTableName.ts', {}),
  './db': { getDb: () => db },
  // Real helper: coreDataInvariants routes its previous-identity IN-lists
  // through sqlBinding (the one place the 100-param rule lives).
  './sqlBinding': loadReal('lib/sqlBinding.ts', {}),
})
const { PRODUCTS_RESET_TABLES } = coreDataInvariants
assert.ok(Array.isArray(PRODUCTS_RESET_TABLES) && PRODUCTS_RESET_TABLES.length > 0, 'PRODUCTS_RESET_TABLES must be a real, non-empty exported list')

// This suite exercises the real reset route and its real table lists. Factory
// reset's post-delete default-data reseed has separate invariant coverage; a
// small stub keeps this test focused on deletion order without requiring its
// organization bootstrap fixtures.
const resetCoreDataInvariants = {
  ...coreDataInvariants,
  dropAllCustomTables: async () => [],
  ensureCoreDataInvariants: async () => ({ adminUserCreated: false, adminPassword: null }),
}

let deletedObjectKeys = []
const permissions = loadReal('lib/permissions.ts')
const media = loadReal('lib/media.ts')

// N13: the shared actor / branch kernels these routes now import.
const actorSnapshotKernel = loadReal('lib/actorSnapshot.ts')
// The REAL thumbnail-key helper: an includeImages reset must delete the variants of the originals it deletes.
const imageVariantStore = loadReal('lib/imageVariantStore.ts', {
  '../index': {},
  './uploadSecurity': {},
  './imageVariants': loadReal('lib/imageVariants.ts', { './quotaGuard': {}, './r2': {}, '../index': {} }),
})
const planTier = loadReal('lib/planTier.ts')

const { withStepUp } = require('./harness/step_up_lib.cjs')
// 6.0.1048 (R2): every data-reset route rotates the data epoch once the wipe has committed. The REAL rotation runs over this database.
const dataEpoch = loadReal('lib/dataEpoch.ts', {
  './db': { getDb: () => db },
  './dataEpochSql': loadReal('lib/dataEpochSql.ts'),
  './readSwitches': { DATA_EPOCH_KEY: 'data_epoch', resetReadSwitchMemo: () => {} },
})
const systemRoute = withStepUp(loadReal, 'routes/system.ts', {
  '../lib/dataEpoch': dataEpoch,
  '../lib/contactDeleteGuard': loadReal('lib/contactDeleteGuard.ts'),
  // planTier.ts is pure (only `import type`) and holds the free-vs-paid
  // image-delete cap the reset path now reads -- real, not an inert stub,
  // which would make that cap undefined and slice(0, undefined) empty.
  '../lib/planTier': planTier,
  '../lib/actorSnapshot': actorSnapshotKernel,
  '../lib/imageVariantStore': imageVariantStore,
  '../lib/productProposals': { removeProposals: async () => {} },
  '../lib/uploadReferences': loadReal('lib/uploadReferences.ts'),
  '../lib/db': { getDb: () => db },
  '../lib/auth': { closeLiveConnections: async () => {}, requireAuth: async (c, next) => { c.set('user', sessionUser); return next() } },
  // The REAL current-password guard and the real lib/passwordHash.ts (a
  // legacy bcrypt row below, so a real bcrypt compare); only its
  // rate-limit store is stubbed, like '../lib/rateLimit' below.
  '../lib/currentPasswordGuard': loadReal('lib/currentPasswordGuard.ts', {
    './passwordHash': loadRealPasswordHash(),
    './rateLimit': { checkRateLimit: async () => ({ allowed: true, retryAfterSeconds: 0, slot: 'test' }), releaseRateLimitSlot: async () => {} },
  }),
  '../lib/audit': { audit: async () => {}, auditRefusalOnce: async () => {} },
  '../lib/permissions': permissions,
  '../lib/dataIntegrity': { runDataIntegrityCheck: async () => ({}) },
  // Error reporting is fire-and-forget and irrelevant to reset logic --
  // stubbed so this test never reaches the network.
  '../lib/errorReporting': { reportError: async () => false },
  '../lib/rateLimit': { checkRateLimit: async () => ({ allowed: true, retryAfterSeconds: 0 }), getClientIp: () => '127.0.0.1' },
  '../lib/r2': {
    listObjects: async () => [],
    deleteObject: async (_bucket, key) => { deletedObjectKeys.push(key) },
    // K4: the prefix-wide sweeps now delete through the chunked bulk
    // helper -- same recording, same "R2 is empty here" stance.
    deleteObjectsBulk: async (_bucket, keys) => { deletedObjectKeys.push(...keys); return { deleted: keys.length, errors: [] } },
  },
  // K4: the orphan-staging endpoint's engine lives in its own lib with its
  // own pure test -- stubbed here, this test is about the reset contract.
  '../lib/importRetention': { cleanOrphanImportStaging: async () => ({ applied: false, tables: {}, r2Keys: 0 }) },
  '../lib/coreDataInvariants': resetCoreDataInvariants,
  '../lib/backup': {
    // Real prerequisite under test: every mode must call one of these
    // BEFORE touching any data, and abort cleanly if it throws. Tracked
    // via module-level flags so tests can assert call order, failure
    // handling, and -- for the products mode -- WHICH tables the backup
    // was scoped to.
    BACKUP_TABLES: ['sales', 'products', 'customers'], WRITTEN_BY_THE_APP: [], readBackBackup: async () => null,
    createBackupForReset: async () => { backupCallLog.push('called'); if (backupShouldFail) throw new Error('simulated backup failure'); return backupNotReady || { ready: true, copied: 0, total: 0 } },
    // mode='products' uses the scoped backup instead: the full one walks
    // every backup table and lists the whole R2 bucket, which is what
    // produced the reported `Exceeded CPU Limit` before the reset could
    // run at all.
    createSectionBackup: async (_env, tables) => {
      backupCallLog.push('called')
      sectionBackupTables = [...tables]
      if (backupShouldFail) throw new Error('simulated backup failure')
      if (sectionBackupHook) await sectionBackupHook()
      return { name: 'fake-section-backup' }
    },
  },
  '../lib/media': media,
  '../durable-objects/broadcastHub': { broadcast: async () => {} },
  '../lib/cache': { bumpVersion: async () => {} },
})

// Every table any products-mode toggle can clear. Written out here rather
// than imported so this test fails if the route quietly starts clearing
// something new without it being noticed.
const ALL_RESET_CANDIDATE_TABLES = [
  'product_conflict_action_group_members', 'product_remove_operations',
  'product_conflict_action_groups', 'product_conflict_action_reviews',
  'product_conflict_merge_run_cases', 'product_conflict_merge_runs', 'product_conflict_marks',
  'product_images', 'rfid_tags', 'branch_batch_stock', 'product_batches', 'branch_stock', 'products',
  'inventory_movements', 'stock_row_moves', 'stock_transfers',
  'sale_record_events', 'return_mutation_receipts', 'return_create_receipts', 'return_create_guards', 'return_item_batch_allocations', 'sale_item_batch_allocations', 'return_items', 'returns', 'sale_items', 'sales',
  'action_history',
]

const ALL_IMPORT_RESET_TABLES = [
  'import_auto_merges', 'import_sales_commits', 'import_stock_action_guards',
  'import_stock_action_commits', 'import_stock_action_groups',
  'import_job_image_renames', 'import_job_image_matches',
  'import_job_row_signatures', 'import_job_source_rows', 'import_job_errors',
  'import_job_batches', 'import_job_rows', 'import_job_files', 'import_jobs',
]

let backupCallLog = []
let backupShouldFail = false
let backupNotReady = null
let sectionBackupTables = null
let sectionBackupHook = null

const app = systemRoute.default
const fakeExecutionCtx = { waitUntil: (p) => { p?.catch?.(() => {}) }, passThroughOnException: () => {} }

async function req(method, url, body, env = fakeEnv) {
  if(url === '/reset-data') body={confirm:body.mode==='all'?'DELETE ALL DATA':body.mode==='products'?'RESET PRODUCTS':'RESET SALES',acknowledged:true,currentPassword:OWNER_PASSWORD,...body}
  if(url === '/reset-section') body={confirm:'RESET '+String(body.section).toUpperCase().replace(/_/g,' '),acknowledged:true,currentPassword:OWNER_PASSWORD,...body}
  const res = await app.request(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body != null ? JSON.stringify(body) : undefined,
  }, env, fakeExecutionCtx)
  const json = await res.json().catch(() => null)
  return { status: res.status, json }
}

function exec(sql) { rawDbHandle.exec(sql) }
function row(sql) { return rawDbHandle.prepare(sql).get() }
function count(table) { return row(`SELECT COUNT(*) AS n FROM "${table}"`).n }
function tableExists(table) { return Boolean(row(`SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='${table}'`)) }
// What only points at action_history has its rows in test-resets-in-a-used-shop-pure.cjs, which fills every table before each reset.
const FILLED_THERE = coreDataInvariants.RESET_ACTION_RECORDS.filter((table) => !table.startsWith('stock_')).concat('product_duplicate_dismissals', 'product_cost_entries', 'stock_crossing_alerts')
const presentProductsResetTables = () => PRODUCTS_RESET_TABLES.filter((table) => tableExists(table) && !FILLED_THERE.includes(table))

function seed() {
  return seedStockFixture(rawDbHandle, () => {
  exec(`INSERT OR IGNORE INTO roles(id,name,code,is_system,permissions) VALUES(901,'Default admin','admin',1,'{"all":true}'); INSERT OR IGNORE INTO roles(id,name,code,is_system,permissions) VALUES(902,'Reset holder','reset_holder',0,'{}'); DELETE FROM users WHERE id=900; INSERT OR REPLACE INTO users(id,username,name,password,role_id,is_active,permissions) VALUES(1,'stock-lead','Admin','${OWNER_PASSWORD_HASH}',902,1,'${FAKE_USER.permissions}')`)
  // Wipe every table this test touches so each check() starts clean,
  // regardless of run order.
  exec(`INSERT INTO system_flags(key,value) VALUES('sale_record_events_reset_guard','{"mode":"reset","token":"test-seed"}')
        ON CONFLICT(key) DO UPDATE SET value=excluded.value;
        DELETE FROM sale_record_events;
        DELETE FROM return_mutation_receipts;
        DELETE FROM return_create_receipts;
        DELETE FROM return_create_guards;
        DELETE FROM transfer_operation_members;
        DELETE FROM transfer_operation_receipts;
        DELETE FROM system_flags WHERE key='sale_record_events_reset_guard';`)
  const wipe = [
    'product_conflict_action_group_members', 'product_remove_operations',
    'product_conflict_action_groups', 'product_conflict_action_reviews',
    'product_conflict_merge_run_cases', 'product_conflict_merge_runs', 'product_conflict_marks',
    'stock_lot_adjustment_operations', 'stock_session_members', 'stock_session_operations', 'stock_session_guards',
    'return_item_batch_allocations', 'sale_item_batch_allocations', 'return_items', 'returns',
    'sale_items', 'sales', 'inventory_movements', 'stock_transfers', 'stock_row_moves',
    'rfid_tags', 'product_images', 'damaged_stock_lots', 'branch_batch_stock', 'product_batches', 'branch_stock',
    'products', 'branches', 'customers', 'suppliers', 'delivery_contacts', 'action_history',
    'file_assets',
  ]
  exec('UPDATE products SET stock_quantity=0')
  exec(wipe.map((t) => `DELETE FROM "${t}";`).join(' '))

  rawDbHandle.prepare("INSERT INTO branches (id, name, is_active, is_default) VALUES (1, 'Main', 1, 1)").run()
  rawDbHandle.prepare("INSERT INTO products (id, name, is_active, stock_quantity, image_path) VALUES (1, 'Eye Shadow Palette', 1, 10, '/uploads/product-1-main.jpg')").run()
  rawDbHandle.prepare("INSERT INTO products (id, name, is_active, stock_quantity) VALUES (2, 'Duplicate Eye Shadow Palette', 1, 0)").run()
  rawDbHandle.prepare("INSERT INTO product_images (id, product_id, image_path) VALUES (1, 1, '/uploads/product-1-gallery-a.jpg')").run()
  rawDbHandle.prepare("INSERT INTO product_images (id, product_id, image_path) VALUES (2, 1, 'uploads/product-1-gallery-b.jpg')").run()
  rawDbHandle.prepare('INSERT INTO branch_stock (id, product_id, branch_id, quantity) VALUES (1, 1, 1, 10)').run()
  const batch = rawDbHandle.prepare("INSERT INTO product_batches (id, variant_product_id, batch_key, lot_code) VALUES (1, 1, 'BK-1', 'LOT-A')").run()
  rawDbHandle.prepare('INSERT INTO branch_batch_stock (id, batch_id, branch_id, quantity) VALUES (1, 1, 1, 10)').run()
  rawDbHandle.prepare("INSERT INTO damaged_stock_lots(product_id,product_name,branch_id,quantity,quantity_remaining,reason,condition_tag,source) VALUES(1,'Eye Shadow Palette',1,3,3,'test','damaged','return')").run()
  rawDbHandle.prepare("INSERT INTO rfid_tags (id, epc_id, product_id, branch_id, status) VALUES (1, 'EPC-1', 1, 1, 'active')").run()
  // Conflicts decisions (0273) name products by id: a reset must clear them (no orphan marks for a reused id); cost_zero_watermark stays durable.
  rawDbHandle.prepare("INSERT INTO product_conflict_marks(product_id,mark) VALUES(1,'no_barcode')").run()
  rawDbHandle.prepare(`INSERT INTO product_conflict_merge_runs(
    id,actor_id,request_id,request_digest,manifest_version,manifest_digest,request_json,status
  ) VALUES('reset-conflict-run',1,'reset-conflict-request','request-digest',1,'manifest-digest','{}','interrupted')`).run()
  rawDbHandle.prepare(`INSERT INTO product_conflict_merge_run_cases(
    run_id,ordinal,case_key,keeper_product_id,merged_product_id,expected_state_digest,operation_id,status
  ) VALUES('reset-conflict-run',0,'leadingzero:reset',1,2,'case-digest','reset-conflict-operation','planned')`).run()
  rawDbHandle.prepare(`INSERT INTO product_conflict_action_reviews(
    id,actor_id,request_id,request_digest,manifest_version,resolution_version,draft_digest,
    status,requested_action_count,requested_group_count,requested_removal_count,
    actionable_group_count,blocked_group_count,total_member_count,expires_at
  ) VALUES('reset-action-review',1,'reset-action-request','request-digest',1,2,'draft-digest',
    'draft',2,1,1,1,0,1,'2099-01-01T00:00:00.000Z')`).run()
  rawDbHandle.prepare(`INSERT INTO product_conflict_action_groups(
    review_id,ordinal,group_key,source_group_keys_json,member_ids_json,eligibility_basis,
    eligibility_value,status,state_digest,detail_json
  ) VALUES('reset-action-review',0,'name:reset','["name:reset"]','[1]','name',
    'reset','actionable','group-state','{}')`).run()
  rawDbHandle.prepare(`INSERT INTO product_conflict_action_group_members(
    review_id,group_ordinal,member_ordinal,product_id,status,state_digest,snapshot_json
  ) VALUES('reset-action-review',0,0,1,'reviewed','member-state','{}')`).run()
  rawDbHandle.prepare(`INSERT INTO product_remove_operations(
    operation_id,actor_id,requester_id,source,request_id,review_id,action_ordinal,
    product_id,reason,state_digest,plan_digest,plan_json,status
  ) VALUES('reset-remove-operation',1,1,'conflict_review','reset-remove-request',
    'reset-action-review',1,2,'obsolete duplicate','remove-state','remove-plan','{}','reviewed')`).run()

  // Sales/returns/movements -- denormalized, must survive with a dangling
  // product_id, per this session's spec.
  rawDbHandle.prepare('INSERT INTO sales (id, branch_id) VALUES (1, 1)').run()
  rawDbHandle.prepare(`INSERT INTO sale_record_events(
    id,sale_id,source_kind,source_id,generation,kind,via,occurred_at,changes_json
  ) VALUES('00000000-0000-4000-8000-000000000002',1,'sale_status','actor:1:request:reset-fixture',0,'status_changed','apply','2026-09-08T00:00:00.000Z',?)`)
    .run([JSON.stringify([{ field: 'sale_status', before: { state: 'known_value', value: 'completed' }, after: { state: 'known_value', value: 'returned' } }])])
  rawDbHandle.prepare("INSERT INTO sale_items (id, sale_id, product_id, product_name, quantity, applied_price_usd, batch_id) VALUES (1, 1, 1, 'Eye Shadow Palette', 2, 12.5, 1)").run()
  rawDbHandle.prepare("INSERT INTO returns (id, sale_id, branch_id) VALUES (1, 1, 1)").run()
  rawDbHandle.prepare(`INSERT INTO return_mutation_receipts(
    id,actor_id,return_id,sale_id,mutation_kind,request_id,request_digest,request_json,response_json,occurred_at
  ) VALUES('00000000-0000-4000-8000-000000000003',1,1,1,'edit','reset-receipt',?,'{}',?,'2026-09-08T00:00:00.000Z')`)
    .run(['d'.repeat(64), JSON.stringify({ id: 1, updated_at: '2026-09-08T00:00:00.000Z' })])
  rawDbHandle.prepare(`INSERT INTO return_create_receipts(
    id,actor_id,return_id,sale_id,request_id,request_digest,request_json,response_json,occurred_at
  ) VALUES('00000000-0000-4000-8000-000000000004',1,1,1,'reset-create',?,'{"sale_id":1}',?,'2026-09-08T00:00:00.000Z')`)
    .run(['e'.repeat(64), JSON.stringify({ id: 1, returnNumber: 'RET-1', replacementSaleId: null, replacementReceiptNumber: null })])
  rawDbHandle.prepare("INSERT INTO return_items (id, return_id, sale_item_id, product_id, product_name, quantity) VALUES (1, 1, 1, 1, 'Eye Shadow Palette', 1)").run()
  rawDbHandle.prepare("INSERT INTO sale_item_batch_allocations (id, sale_item_id, batch_id, branch_id, quantity, lot_code) VALUES (1, 1, 1, 1, 2, 'LOT-A')").run()
  rawDbHandle.prepare("INSERT INTO inventory_movements (id, product_id, product_name, branch_id, movement_type, quantity) VALUES (1, 1, 'Eye Shadow Palette', 1, 'sale', -2)").run()
  rawDbHandle.prepare("INSERT INTO stock_session_operations (id, actor_id, request_id, mode, request_json) VALUES ('reset-fixture', 1, 'reset-fixture', 'stock_in', '{}')").run()
  rawDbHandle.prepare("INSERT INTO stock_session_members (operation_id, line_id, command_kind, product_id, product_created, branch_id, batch_id, movement_id, quantity, unit_cost_usd) VALUES ('reset-fixture', 'line-1', 'receive', 1, 0, 1, 1, 1, 10, 2)").run()
  rawDbHandle.prepare('INSERT INTO stock_session_guards (id, guard_value) VALUES (1, 1)').run()
  rawDbHandle.prepare(`INSERT INTO stock_lot_adjustment_operations(
    id,actor_id,request_id,request_json,request_digest,response_json,before_json,after_json,revision_json
  ) VALUES('reset-lot-adjustment',1,'reset-lot-adjustment','{}','reset-digest','{}','{}','{}','{}')`).run()
  rawDbHandle.prepare("INSERT INTO transfer_operation_receipts(id,actor_id,request_id,request_digest,request_json,status,operation_id,provenance_version) VALUES(1,1,'reset-transfer','digest','{}','planning','reset-transfer-operation',1)").run()
  rawDbHandle.prepare("INSERT INTO transfer_operation_members(receipt_id,ordinal,source_product_id,destination_product_id,source_branch_id,destination_branch_id,quantity,untracked_quantity,source_snapshot,destination_snapshot,allocations_json) VALUES(1,0,1,1,1,2,1,1,'{}','{}','[]')").run()

  // Untouched-by-products-reset control rows, to prove the "keep
  // everything else" half of the spec, not just the "delete products"
  // half.
  rawDbHandle.prepare("INSERT INTO customers (id, name) VALUES (1, 'Repeat Customer')").run()
  rawDbHandle.prepare("INSERT INTO suppliers (id, name) VALUES (1, 'Acme Supplier')").run()

  // Library asset row, unrelated to any product -- exists to prove
  // mode='all' clears file_assets (Part 248 fix) since it also blanket-
  // wipes the 'uploads/' R2 prefix those rows point at.
  rawDbHandle.prepare("INSERT INTO file_assets (id, original_name, stored_name, public_path) VALUES (1, 'logo.png', 'logo-abc123.png', '/uploads/logo-abc123.png')").run()

  deletedObjectKeys = []
  backupCallLog = []
  backupShouldFail = false
  sectionBackupTables = null

  })
}

let passed = 0
async function check(name, fn) {
  await fn()
  passed += 1
  console.log(`PASS ${name}`)
}

async function main() {
  await check('reset-section audit_log is removed: 410, no backup taken, every audit row and product kept (audit P2-d)', async () => {
    seed()
    rawDbHandle.prepare("INSERT INTO audit_logs(action,entity,details) VALUES('cost_override','product',?)")
      .run([JSON.stringify({ cost_review: { version: 1, kind: 'merge_undo' } })])
    const before = rawDbHandle.prepare('SELECT * FROM audit_logs ORDER BY id').all()
    backupCallLog = []
    const { status, json } = await req('POST', '/reset-section', { section: 'audit_log', confirm: 'RESET AUDIT LOG', acknowledged: true, currentPassword: 'x' })
    assert.strictEqual(status, 410, JSON.stringify(json))
    assert.strictEqual(json.code, 'audit_log_reset_removed')
    assert.deepStrictEqual(backupCallLog, [])
    assert.deepStrictEqual(rawDbHandle.prepare('SELECT * FROM audit_logs ORDER BY id').all(), before)
    assert.strictEqual(count('products'), 2)
    exec("DELETE FROM audit_logs WHERE action='cost_override' AND entity='product'")
  })
  await check('reset-data (every mode) and reset-section refuse a missing or wrong current password before any backup or delete', async () => {
    seed()
    backupCallLog = []
    const before = { sales: count('sales'), products: count('products'), customers: count('customers') }
    for (const [url, body] of [['/reset-data', { mode: 'sales' }], ['/reset-data', { mode: 'products' }], ['/reset-data', { mode: 'all' }], ['/reset-section', { section: 'customers' }]]) {
      const missing = await req('POST', url, { ...body, currentPassword: undefined })
      assert.strictEqual(missing.status, 403, `${url} ${JSON.stringify(body)}: ${JSON.stringify(missing.json)}`)
      assert.strictEqual(missing.json.code, 'current_password_required')
      const wrong = await req('POST', url, { ...body, currentPassword: 'not-the-password' })
      assert.strictEqual(wrong.status, 403, `${url} ${JSON.stringify(body)}: ${JSON.stringify(wrong.json)}`)
      assert.strictEqual(wrong.json.code, 'incorrect_password')
    }
    assert.deepStrictEqual(backupCallLog, [], 'a refused step-up must not even take a backup')
    assert.deepStrictEqual({ sales: count('sales'), products: count('products'), customers: count('customers') }, before, 'nothing was deleted')
  })

  await check('N4 (review of 6.0.1048, rule R2): each data-reset route gives the database a new data epoch once the wipe has committed; a refused reset leaves it alone', async () => {
    const epoch = () => rawDbHandle.prepare("SELECT value FROM system_flags WHERE key = 'data_epoch'").get()?.value
    for (const [url, body] of [['/reset-data', { mode: 'products' }], ['/reset-data', { mode: 'sales' }], ['/reset-data', { mode: 'all' }], ['/reset-section', { section: 'customers' }]]) {
      const label = url + ' ' + JSON.stringify(body)
      seed()
      const before = epoch()
      assert.match(before, /^[0-9a-f]{32}$/, label + ': there is an epoch to rotate')
      const refused = await req('POST', url, { ...body, currentPassword: 'wrong-password' })
      assert.ok(refused.status >= 400, label + ': the wrong password is refused')
      assert.strictEqual(epoch(), before, label + ': a refused reset keeps the epoch')
      const done = await req('POST', url, body)
      assert.strictEqual(done.status, 200, label + ': ' + JSON.stringify(done.json))
      assert.match(epoch(), /^[0-9a-f]{32}$/, label + ': the new epoch is well formed')
      assert.notStrictEqual(epoch(), before, label + ': the reset gave the database a new epoch')
    }
  })

  await check('mode=products deletes every table in PRODUCTS_RESET_TABLES', async () => {
    seed()
    for (const table of presentProductsResetTables()) assert.ok(count(table) > 0, `sanity: ${table} should be seeded before the reset`)

    const { status, json } = await req('POST', '/reset-data', { mode: 'products' })
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(json.success, true, JSON.stringify(json))

    for (const table of presentProductsResetTables()) assert.strictEqual(count(table), 0, `${table} should be empty after mode='products'`)
    assert.ok(count('stock_session_revisions') > 0, 'reset retains ABA revision tombstones')
  })

  await check('mode=products keeps sales, returns, movements, and batch allocations (dangling ids are fine, rows are not)', async () => {
    seed()
    await req('POST', '/reset-data', { mode: 'products' })

    assert.strictEqual(count('sales'), 1, 'sales must survive a products reset')
    assert.strictEqual(count('sale_items'), 1, 'sale_items must survive a products reset')
    assert.strictEqual(count('returns'), 1, 'returns must survive a products reset')
    assert.strictEqual(count('return_mutation_receipts'), 1, 'immutable return receipts must survive a products reset')
    assert.strictEqual(count('return_create_receipts'), 1, 'immutable return-create receipts must survive a products reset')
    assert.strictEqual(count('return_items'), 1, 'return_items must survive a products reset')
    assert.strictEqual(count('sale_item_batch_allocations'), 1, 'batch allocations must survive a products reset')
    assert.strictEqual(count('inventory_movements'), 1, 'inventory_movements must survive a products reset')

    const saleItem = row('SELECT * FROM sale_items WHERE id = 1')
    assert.strictEqual(saleItem.product_name, 'Eye Shadow Palette', 'sale_items keeps its own product_name snapshot even once the product row is gone')
    assert.strictEqual(saleItem.applied_price_usd, 12.5, 'sale_items keeps its own price snapshot')
  })

  await check('mode=products keeps customers, suppliers, and branches entirely untouched', async () => {
    seed()
    await req('POST', '/reset-data', { mode: 'products' })

    assert.strictEqual(count('customers'), 1, 'customers must be untouched by a products reset')
    assert.strictEqual(count('suppliers'), 1, 'suppliers must be untouched by a products reset')
    assert.strictEqual(count('branches'), 1, 'branches must be untouched by a products reset')
  })

  await check('mode=sales preserves every selected-conflict product receipt', async () => {
    seed()
    await req('POST', '/reset-data', { mode: 'sales' })
    assert.strictEqual(count('product_conflict_merge_runs'), 1)
    assert.strictEqual(count('product_conflict_merge_run_cases'), 1)
    assert.strictEqual(count('product_conflict_action_reviews'), 1)
    assert.strictEqual(count('product_conflict_action_groups'), 1)
    assert.strictEqual(count('product_conflict_action_group_members'), 1)
    assert.strictEqual(count('product_remove_operations'), 1)
  })

  await check('mode=products forces a backup BEFORE deleting anything, and aborts with zero rows changed if the backup fails', async () => {
    seed()
    backupShouldFail = true
    const beforeProducts = count('products')
    assert.strictEqual(beforeProducts, 2, 'sanity')

    const { status, json } = await req('POST', '/reset-data', { mode: 'products' })
    assert.strictEqual(status, 500, JSON.stringify(json))
    assert.strictEqual(json.success, false, JSON.stringify(json))
    assert.ok(/backup/i.test(json.error || ''), `error message should mention the backup failure, got: ${json.error}`)
    assert.strictEqual(backupCallLog.length, 1, 'backup must have been attempted')
    assert.strictEqual(count('products'), 2, 'products must be UNCHANGED when the pre-reset backup fails -- this is the whole point of the prerequisite')
  })

  // The failure a scoped backup can introduce, guarded directly: a backup
  // that misses a table the reset then clears is a backup that cannot undo
  // the reset it was taken for. The route derives both lists from one
  // array precisely so these two can never drift.
  await check('mode=products backs up every table it clears, plus any required restore dependencies', async () => {
    for (const toggles of [{}, { includeMovements: true }, { includeSales: true }, { includeMovements: true, includeSales: true }]) {
      seed()
      const before = new Map()
      for (const table of ALL_RESET_CANDIDATE_TABLES) before.set(table, count(table))

      await req('POST', '/reset-data', { mode: 'products', ...toggles })

      assert.ok(Array.isArray(sectionBackupTables), `the scoped backup must have been called for toggles ${JSON.stringify(toggles)}`)
      const backedUp = new Set(sectionBackupTables)
      for (const table of ALL_RESET_CANDIDATE_TABLES) {
        const wasCleared = before.get(table) > 0 && count(table) === 0
        if (wasCleared) {
          assert.ok(backedUp.has(table), `${table} was cleared by toggles ${JSON.stringify(toggles)} but was NOT in the scoped backup -- the backup could not undo this reset`)
        }
      }
    }
  })

  await check('the scoped backup for mode=products does not quietly widen into a full-database dump', async () => {
    seed()
    await req('POST', '/reset-data', { mode: 'products' })
    // The point of scoping: the expensive tables a full backup walks
    // (and the reason the request exceeded the CPU limit) must not be in
    // a default products backup, because a default products reset does
    // not touch them.
    for (const table of ['sales', 'sale_items', 'inventory_movements', 'customers', 'audit_logs']) {
      assert.ok(!sectionBackupTables.includes(table), `${table} must not be in a default products-reset backup -- that reset does not delete it`)
    }
  })

  await check('mode=products keeps stored image files by default', async () => {
    seed()
    await req('POST', '/reset-data', { mode: 'products' })

    assert.strictEqual(deletedObjectKeys.length, 0, `image files should be retained unless explicitly selected, got: ${JSON.stringify(deletedObjectKeys)}`)
  })

  await check('mode=products with includeImages=true only deletes the specific selected product image keys, not a blanket prefix wipe', async () => {
    seed()
    await req('POST', '/reset-data', { mode: 'products', includeImages: true })

    // 3 real image paths were seeded: products.image_path + 2 product_images
    // rows, one already-slashed and one bare (both sanitizeMediaPath forms).
    // ...and their thumbnails (variants/w160|w320|w640/<name>.webp), nothing else:
    // never a blanket prefix, only the keys these rows pointed to.
    const originals = deletedObjectKeys.filter((key) => key.startsWith('uploads/'))
    const variants = deletedObjectKeys.filter((key) => key.startsWith('variants/'))
    assert.strictEqual(originals.length, 3, `expected exactly the 3 seeded image keys, got: ${JSON.stringify(deletedObjectKeys)}`)
    assert.strictEqual(deletedObjectKeys.length, 3 + 9, `3 originals + 3 widths each, got: ${JSON.stringify(deletedObjectKeys)}`)
    assert.ok(deletedObjectKeys.includes('uploads/product-1-main.jpg'), JSON.stringify(deletedObjectKeys))
    assert.ok(deletedObjectKeys.includes('uploads/product-1-gallery-a.jpg'), JSON.stringify(deletedObjectKeys))
    assert.ok(deletedObjectKeys.includes('uploads/product-1-gallery-b.jpg'), JSON.stringify(deletedObjectKeys))
    for (const name of ['product-1-main.jpg', 'product-1-gallery-a.jpg', 'product-1-gallery-b.jpg']) {
      for (const width of [160, 320, 640]) assert.ok(variants.includes(`variants/w${width}/${name}.webp`), `missing w${width} variant of ${name}`)
    }
  })

  await check('mode=products with includeImages=true is REFUSED on the free plan instead of deleting part of the files', async () => {
    // Each image delete is one external subrequest and Free allows 50 per
    // invocation. Deleting the first 40 of 900 and returning 200 would tell
    // the person the job was done while leaving the rest orphaned in R2 with
    // no second pass coming -- the request that knew about them just ended.
    seed()
    planTier.__resetPlanTierCacheForTests()
    const res = await app.request('/reset-data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'products', includeImages: true,confirm:'RESET PRODUCTS',acknowledged:true,currentPassword:OWNER_PASSWORD }),
    }, { ...fakeEnv, PLAN_TIER: 'free' }, fakeExecutionCtx)
    const json = await res.json().catch(() => null)
    planTier.__resetPlanTierCacheForTests()

    assert.strictEqual(res.status, 400, JSON.stringify(json))
    assert.strictEqual(json.code, 'reset_images_unavailable_free')
    assert.strictEqual(deletedObjectKeys.length, 0, 'the refusal must land before anything is deleted')
    // ...and nothing else was reset either: a gate that still wipes the
    // products and only refuses the images would be worse than no gate.
    assert.ok(count('products') > 0, 'the whole reset must be refused, not just its image half')
    // POSITIVE CONTROL: the identical request on paid still deletes the 3
    // seeded keys (the check directly above), so this is a tier gate, not a
    // permanently-closed door.
  })

  await check('mode=products, includeMovements=true also deletes movement/audit tables but keeps sales/returns/contacts', async () => {
    seed()
    const { status, json } = await req('POST', '/reset-data', { mode: 'products', includeMovements: true })
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(json.success, true, JSON.stringify(json))

    assert.strictEqual(count('inventory_movements'), 0, 'inventory_movements should be cleared when includeMovements=true')
    assert.strictEqual(count('stock_transfers'), 0, 'stock_transfers should be cleared when includeMovements=true')
    assert.strictEqual(count('stock_row_moves'), 0, 'stock_row_moves should be cleared when includeMovements=true')

    // Sales/returns/contacts are a SEPARATE toggle -- includeMovements
    // alone must not also clear these.
    assert.strictEqual(count('sales'), 1, 'sales must survive includeMovements=true alone')
    assert.strictEqual(count('returns'), 1, 'returns must survive includeMovements=true alone')
    assert.strictEqual(count('customers'), 1, 'customers must always survive mode=products regardless of toggles')
  })

  await check('mode=products, includeSales=true also deletes sales/returns/allocations but keeps movements/contacts', async () => {
    seed()
    const { status, json } = await req('POST', '/reset-data', { mode: 'products', includeSales: true })
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(json.success, true, JSON.stringify(json))

    assert.strictEqual(count('sales'), 0, 'sales should be cleared when includeSales=true')
    assert.strictEqual(count('sale_items'), 0, 'sale_items should be cleared when includeSales=true')
    assert.strictEqual(count('returns'), 0, 'returns should be cleared when includeSales=true')
    assert.strictEqual(count('return_items'), 0, 'return_items should be cleared when includeSales=true')
    assert.strictEqual(count('return_mutation_receipts'), 0, 'return mutation receipts should clear before their return parent')
    assert.strictEqual(count('return_create_receipts'), 0, 'return create receipts should clear before their return parent')
    assert.strictEqual(count('sale_item_batch_allocations'), 0, 'sale_item_batch_allocations should be cleared when includeSales=true')

    // Movements/contacts are a SEPARATE toggle/always-kept set --
    // includeSales alone must not also clear these.
    assert.strictEqual(count('inventory_movements'), 1, 'inventory_movements must survive includeSales=true alone')
    assert.strictEqual(count('customers'), 1, 'customers must always survive mode=products regardless of toggles')
    assert.strictEqual(count('sale_record_events'), 0, 'Sales Records must clear atomically with their sale')
  })

  await check('mode=products, both toggles true clears products, movements, AND sales/returns in one atomic call, but never contacts', async () => {
    seed()
    const { status, json } = await req('POST', '/reset-data', { mode: 'products', includeMovements: true, includeSales: true })
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(json.success, true, JSON.stringify(json))

    for (const table of presentProductsResetTables()) assert.strictEqual(count(table), 0, `${table} should be empty`)
    assert.strictEqual(count('inventory_movements'), 0)
    assert.strictEqual(count('sales'), 0)
    assert.strictEqual(count('returns'), 0)
    assert.strictEqual(count('sale_record_events'), 0)
    assert.strictEqual(count('return_mutation_receipts'), 0)
    assert.strictEqual(count('return_create_receipts'), 0)
    assert.strictEqual(count('customers'), 1, 'customers must never be touched by mode=products, even with both toggles on')
    assert.strictEqual(count('suppliers'), 1, 'suppliers must never be touched by mode=products, even with both toggles on')
  })

  await check('includeMovements/includeSales are ignored outside mode=products (mode=sales/all keep their own existing behavior)', async () => {
    seed()
    // mode='sales' already deletes movements/sales itself by its own
    // existing logic -- this just confirms passing the products-only
    // toggle fields alongside a different mode doesn't error or change
    // anything about that mode's own contract.
    const { status, json } = await req('POST', '/reset-data', { mode: 'sales', includeMovements: true, includeSales: true })
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(json.success, true, JSON.stringify(json))
    assert.strictEqual(count('products'), 2, 'mode=sales must never delete products, regardless of stray products-only fields')
    assert.strictEqual(count('customers'), 1, 'mode=sales must never touch customers')
    assert.strictEqual(count('sale_record_events'), 0, 'mode=sales clears immutable Sales Records under the reset guard')
    assert.strictEqual(count('return_mutation_receipts'), 0, 'mode=sales clears immutable return receipts under the reset guard')
    assert.strictEqual(count('return_create_receipts'), 0, 'mode=sales clears immutable return-create receipts under the reset guard')
  })

  await check('mode=sales now also forces a backup first (Part 248 fix -- previously only mode=products had this gate) and aborts with zero rows changed if it fails', async () => {
    seed()
    backupShouldFail = true
    const { status, json } = await req('POST', '/reset-data', { mode: 'sales' })
    assert.strictEqual(status, 500, JSON.stringify(json))
    assert.strictEqual(json.success, false, JSON.stringify(json))
    assert.ok(/backup/i.test(json.error || ''), `error message should mention the backup failure, got: ${json.error}`)
    assert.strictEqual(count('sales'), 1, 'sales must be UNCHANGED when the pre-reset backup fails')
    assert.strictEqual(count('inventory_movements'), 1, 'inventory_movements must be UNCHANGED when the pre-reset backup fails')
  })

  await check('mode=all now also forces a backup first (Part 248 fix) and aborts with zero rows changed if it fails', async () => {
    seed()
    backupShouldFail = true
    const { status, json } = await req('POST', '/reset-data', { mode: 'all' })
    assert.strictEqual(status, 500, JSON.stringify(json))
    assert.strictEqual(json.success, false, JSON.stringify(json))
    assert.strictEqual(count('products'), 2, 'products must be UNCHANGED when the pre-reset backup fails')
    assert.strictEqual(count('customers'), 1, 'customers must be UNCHANGED when the pre-reset backup fails')
  })

  await check('modes sales and all wait for a finished backup: 409 with the picture count, nothing changed', async () => {
    for (const mode of ['sales', 'all']) {
      seed()
      backupNotReady = { ready: false, copied: 3, total: 9 }
      const before = { sales: count('sales'), products: count('products'), customers: count('customers') }
      const { status, json } = await req('POST', '/reset-data', { mode })
      backupNotReady = null
      assert.strictEqual(status, 409, JSON.stringify(json))
      assert.strictEqual(json.code, 'reset_backup_not_ready')
      assert.deepStrictEqual([json.copied, json.total], [3, 9])
      assert.deepStrictEqual({ sales: count('sales'), products: count('products'), customers: count('customers') }, before)
    }
  })

  await check('mode=all deletes file_assets rows too (Part 248 fix -- previously left dangling rows pointing at R2 objects the uploads/ wipe below had already deleted)', async () => {
    seed()
    assert.strictEqual(count('file_assets'), 1, 'sanity: file_assets should be seeded before the reset')

    const { status, json } = await req('POST', '/reset-data', { mode: 'all' })
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(json.success, true, JSON.stringify(json))
    assert.strictEqual(count('file_assets'), 0, 'file_assets should be empty after mode=all, matching the R2 uploads/ wipe it runs alongside')
  })

  await check('mode=all clears all selected-conflict receipts child-first', async () => {
    seed()
    const { status, json } = await req('POST', '/reset-data', { mode: 'all' })
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(count('product_conflict_merge_run_cases'), 0)
    assert.strictEqual(count('product_conflict_merge_runs'), 0)
    assert.strictEqual(count('product_conflict_marks'), 0)
    assert.strictEqual(count('product_conflict_action_group_members'), 0)
    assert.strictEqual(count('product_remove_operations'), 0)
    assert.strictEqual(count('product_conflict_action_groups'), 0)
    assert.strictEqual(count('product_conflict_action_reviews'), 0)
    const at = (table) => coreDataInvariants.FULL_RESET_EXTRA_TABLES.indexOf(table)
    const [casesAt, runsAt, productsAt] = [at('product_conflict_merge_run_cases'), at('product_conflict_merge_runs'), at('product_batches')]
    assert.ok(casesAt > -1 && casesAt < runsAt && runsAt < productsAt, 'mode=all is ordered case children, parent run, then product data')
    const actionMembersAt = at('product_conflict_action_group_members')
    const removalsAt = at('product_remove_operations')
    const actionGroupsAt = at('product_conflict_action_groups')
    const actionReviewsAt = at('product_conflict_action_reviews')
    assert.ok(
      actionMembersAt > -1
      && actionMembersAt < actionGroupsAt
      && removalsAt < actionReviewsAt
      && actionGroupsAt < actionReviewsAt
      && actionReviewsAt < productsAt,
      'mode=all clears reviewed action children, then groups/reviews, before product data',
    )
  })

  await check('mode=all clears every current import job ledger so a migration rerun starts clean', async () => {
    seed()
    rawDbHandle.prepare("INSERT INTO import_jobs (id, type) VALUES ('reset-job', 'products')").run()
    rawDbHandle.prepare("INSERT INTO import_job_batches (job_id, batch_index) VALUES ('reset-job', 0)").run()
    rawDbHandle.prepare("INSERT INTO import_job_errors (job_id, message) VALUES ('reset-job', 'old error')").run()
    rawDbHandle.prepare("INSERT INTO import_job_files (job_id, kind, stored_path) VALUES ('reset-job', 'csv', 'imports/old.csv')").run()
    rawDbHandle.prepare("INSERT INTO import_job_rows (job_id, phase, row_number, action, result_json) VALUES ('reset-job', 'analyze', 2, 'create', '{}')").run()
    rawDbHandle.prepare("INSERT INTO import_job_source_rows (job_id, sequence, row_number, data_json) VALUES ('reset-job', 0, 2, '{}')").run()
    rawDbHandle.prepare("INSERT INTO import_job_row_signatures (job_id, signature, row_number) VALUES ('reset-job', 'sig', 2)").run()
    rawDbHandle.prepare("INSERT INTO import_job_image_matches (job_id, row_number, image_path) VALUES ('reset-job', 2, '/uploads/old.jpg')").run()
    rawDbHandle.prepare("INSERT INTO import_job_image_renames (job_id, file_id, new_name) VALUES ('reset-job', 'file-1', 'old.jpg')").run()
    rawDbHandle.prepare("INSERT INTO import_stock_action_commits (job_id, action_key, action_kind) VALUES ('reset-job', 'action-1', 'add')").run()
    rawDbHandle.prepare("INSERT INTO import_stock_action_guards (job_id, action_key, guard_key, guard_value) VALUES ('reset-job', 'action-1', 'guard-1', 1)").run()
    rawDbHandle.prepare("INSERT INTO import_stock_action_groups (job_id, group_key, group_index) VALUES ('reset-job', 'group-1', 0)").run()
    rawDbHandle.prepare("INSERT INTO import_sales_commits (job_id, group_key, row_number) VALUES ('reset-job', 'sale-1', 2)").run()
    rawDbHandle.prepare("INSERT INTO import_auto_merges (product_id, row_number, losing_json) VALUES (1, 2, '{}')").run()
    for (const table of ALL_IMPORT_RESET_TABLES) assert.ok(count(table) > 0, `sanity: ${table} should be seeded before the reset`)

    const { status, json } = await req('POST', '/reset-data', { mode: 'all' })
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(json.success, true, JSON.stringify(json))
    for (const table of ALL_IMPORT_RESET_TABLES) assert.strictEqual(count(table), 0, `${table} should be empty after mode=all`)
  })

  await check('factory reset clears immutable Sales Records and global conflict receipts before reseeding core data', async () => {
    seed()
    assert.strictEqual(count('sale_record_events'), 1, 'sanity: immutable event fixture exists')
    assert.strictEqual(count('return_mutation_receipts'), 1, 'sanity: immutable return receipt fixture exists')
    assert.strictEqual(count('return_create_receipts'), 1, 'sanity: immutable return-create receipt fixture exists')
    const confirmed = { acknowledged:true,confirm: 'FACTORY RESET', currentPassword: OWNER_PASSWORD }
    const ownerEnv = { ...fakeEnv, BUSINESS_OS_ADMIN_PASSWORD: 'seed-admin-password' }
    const durableFlagsBefore = rawDbHandle.prepare('SELECT key,value FROM system_flags ORDER BY key').all()
    assert.deepStrictEqual(durableFlagsBefore.map(flag => flag.key), [
      // cost_zero_watermark (0273, Conflicts): a durable boundary like the others; a reset must not move it.
      // data_epoch (0288): the row survives a reset, and a reset moves it (the check after the reset).
      // dashboard_staff_roles_0310_* (0310): informational census flags recorded by the Dashboard role migration.
      // sales_daily_coverage (0308): the stored daily totals' coverage row names the data epoch it covers; it survives a reset, and the new epoch makes the cron re-seed and re-cover.
      'cost_zero_watermark', 'dashboard_staff_roles_0310_changed', 'dashboard_staff_roles_0310_users_with_own_keys', 'data_epoch', 'loyalty_points_reset', 'multilot_revert_watermark', 'product_list_stamp', 'sales_daily_coverage', 'shift_close_forgotten_0323_changed', 'stock_schema_epoch', 'stock_schema_receipt_boundary',
    ])
    assert.strictEqual(durableFlagsBefore.find(flag => flag.key === 'stock_schema_epoch').value, 'legacy-separate-pool-v1')

    // The guards stay real: a restore-only account and a wrong password are
    // both refused before anything is touched.
    sessionUser = {...FAKE_USER,id:2}
    const notAdmin = await req('POST', '/factory-reset', confirmed, ownerEnv)
    sessionUser = FAKE_USER
    assert.strictEqual(notAdmin.status, 403, JSON.stringify(notAdmin.json))
    rawDbHandle.prepare('INSERT OR REPLACE INTO users (id, username, name, password) VALUES (?, ?, ?, ?)')
      .run([OWNER_USER.id, 'factory-admin', OWNER_USER.name, require('bcryptjs').hashSync(OWNER_PASSWORD, 4)])
    exec("UPDATE users SET username='normal-admin' WHERE id=1; UPDATE users SET username='admin', role_id=901,is_active=1 WHERE id=900")
    backupCallLog = []
    sessionUser = OWNER_USER
    let status, json, wrong, untouched
    try {
      wrong = await req('POST', '/factory-reset', { ...confirmed, currentPassword: 'not-the-password' }, ownerEnv)
      untouched = count('sale_record_events') + count('return_mutation_receipts') + count('return_create_receipts')
      ;({ status, json } = await req('POST', '/factory-reset', confirmed, ownerEnv))
    } finally {
      sessionUser = FAKE_USER
    }
    assert.strictEqual(wrong.status, 400, JSON.stringify(wrong.json))
    assert.strictEqual(wrong.json.code, 'incorrect_password')
    assert.strictEqual(untouched, 3, 'the refused attempts touched nothing')
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(json.success, true, JSON.stringify(json))
    assert.deepStrictEqual(backupCallLog, ['called'], 'one full backup ran first, and only for the accepted reset')
    assert.strictEqual(count('sale_record_events'), 0)
    for (const table of [
      'product_conflict_action_group_members',
      'product_remove_operations',
      'product_conflict_action_groups',
      'product_conflict_action_reviews', 'product_conflict_marks',
    ]) assert.strictEqual(count(table), 0, `${table} should be empty after factory reset`)
    assert.strictEqual(count('return_mutation_receipts'), 0)
    assert.strictEqual(count('return_create_receipts'), 0)
    assert.strictEqual(row(`SELECT COUNT(*) AS n FROM system_flags WHERE key IN (
      'sale_record_events_reset_guard','sale_incident_recovery_reset_guard',
      'sale_not_paid_stock_recovery_reset_guard','stock_transaction_permit'
    )`).n, 0, 'short-lived reset authority and stock permit cannot survive the atomic batch')
    const flagsAfter = rawDbHandle.prepare('SELECT key,value FROM system_flags ORDER BY key').all()
    const withoutEpoch = flags => flags.filter(flag => flag.key !== 'data_epoch' && flag.key !== 'product_list_stamp')
    assert.deepStrictEqual(withoutEpoch(flagsAfter), withoutEpoch(durableFlagsBefore),
      'all five durable boundaries, including the exact stock epoch, survive factory reset unchanged')
    // product_list_stamp (0340): the products are gone, so every kept product list is old.
    const stampOf = flags => flags.find(flag => flag.key === 'product_list_stamp')?.value
    assert.match(stampOf(flagsAfter), /^[0-9a-f]{16}$/)
    assert.notStrictEqual(stampOf(flagsAfter), stampOf(durableFlagsBefore), 'a factory reset ends every kept product list')
    const epochOf = flags => flags.find(flag => flag.key === 'data_epoch')?.value
    assert.match(epochOf(flagsAfter), /^[0-9a-f]{32}$/, 'the data epoch row survives a factory reset')
    assert.notStrictEqual(epochOf(flagsAfter), epochOf(durableFlagsBefore), 'R2: a factory reset gives the database a new data epoch')
  })

  await check('mode=products clears current scoped Set operations and supports the optional-table-absent schema', async () => {
    assert.ok(PRODUCTS_RESET_TABLES.includes('stock_lot_adjustment_operations'))
    assert.ok(tableExists('stock_lot_adjustment_operations'), 'the current active chain includes 0193')
    seed()
    exec(`INSERT INTO stock_lot_adjustment_operations(id,actor_id,request_id,request_json,request_digest,response_json,before_json,after_json,revision_json)
      VALUES('reset-set-op',1,'reset-set-request','{}','digest','{}','{}','{}','{}')`)
    const { status, json } = await req('POST', '/reset-data', { mode: 'products' })
    assert.strictEqual(status, 200, JSON.stringify(json))
    assert.strictEqual(count('stock_lot_adjustment_operations'), 0)

    seed()
    const schema = rawDbHandle.prepare(`SELECT type,name,sql FROM sqlite_master
      WHERE tbl_name='stock_lot_adjustment_operations' AND sql IS NOT NULL
      ORDER BY CASE WHEN type='table' THEN 0 ELSE 1 END,name`).all()
    exec('DROP TABLE stock_lot_adjustment_operations')
    try {
      assert.ok(!tableExists('stock_lot_adjustment_operations'))
      assert.strictEqual(row("SELECT COUNT(*) AS n FROM system_flags WHERE key='stock_transaction_permit'").n, 0)
      const missing = await req('POST', '/reset-data', { mode: 'products' })
      assert.strictEqual(missing.status, 200, JSON.stringify(missing.json))
      assert.strictEqual(count('products'), 0)
    } finally {
      for (const object of schema) exec(object.sql)
    }
    assert.deepStrictEqual(rawDbHandle.prepare(`SELECT type,name,sql FROM sqlite_master
      WHERE tbl_name='stock_lot_adjustment_operations' AND sql IS NOT NULL
      ORDER BY CASE WHEN type='table' THEN 0 ELSE 1 END,name`).all(), schema)
    assert.throws(() => rawDbHandle.prepare("INSERT INTO products(name) VALUES('unadmitted after optional schema control')").run(), /stock_transaction_required/)
  })

  console.log(`\n${passed} PASS, 0 FAIL`)
}

main().catch((err) => {
  console.error('FAIL', err)
  process.exit(1)
})
