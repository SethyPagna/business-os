// Locks the Part-77 CRITICAL fix (x3 audits) on lib/backup.ts, slices A+B:
//
//  A. BACKUP_TABLES covers the data a restore must bring back -- the lot
//     ledger above all (product_batches / branch_batch_stock /
//     *_batch_allocations), plus the money/loyalty/config tables b9's
//     follow-up sweep found equally absent (fees, loyalty_point_adjustments,
//     damaged_stock_lots, return_replacement_items, promotion_rules, ...) --
//     and keeps FK dependency order (parents before children), which the
//     restore relies on for its reverse-order deletes.
//  B. Backups stamp the schema (summary.schemaMigration) and the restore
//     refuses a backup taken on a NEWER schema BEFORE deleting anything --
//     the column-intersection insert would silently drop the newer columns'
//     data -- and reports (not hides) old backups that lack tables this
//     deployment backs up.
//
// Run: node scripts/test-backup-coverage-pure.cjs

const fs = require('fs')
const path = require('path')
const ts = require('typescript')
const assert = require('assert')

function transpile(relPath) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', relPath), 'utf8')
  return ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: path.basename(relPath),
  }).outputText
}

function loadModule(relPath, requireShim) {
  const module = { exports: {} }
  new Function('exports', 'require', 'module', transpile(relPath))(module.exports, requireShim, module)
  return module.exports
}

// backup.ts pulls in the R2 stream writer and restore stream; only the
// exported constants/helpers are exercised here, so stub the heavy imports.
const stockTransaction = loadModule('lib/stockTransaction.ts', require)
const maintenance = loadModule('lib/maintenance.ts', (id) => id === './stockTransaction' ? stockTransaction : require(id))
const backup = loadModule('lib/backup.ts', (id) => {
  if (id === './stockTransaction') return stockTransaction
  if (id === './maintenance') return maintenance
  if (id === './customTableName') return loadModule('lib/customTableName.ts', require)
  if (id === './planTier') return loadModule('lib/planTier.ts', require)
  if (id === './productPlan') return { planHasFeature: () => true }
  if (id === './backupSchedule') return loadModule('lib/backupSchedule.ts', require)
  if (id === './uploadSecurity') return loadModule('lib/uploadSecurity.ts', require)
  if (id === './backupRestoreStream') return { streamBackupEvents: async function* () {} }
  if (id === './r2') return {}
  if (id === './db') return {}
  return require(id)
})
const { BACKUP_TABLES, migrationNumber } = backup

let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log(`PASS ${name}`)
}

check('the lot ledger is in BACKUP_TABLES -- every table of it', () => {
  for (const table of ['product_batches', 'branch_batch_stock', 'sale_item_batch_allocations', 'return_item_batch_allocations', 'damaged_stock_lots']) {
    assert.ok(BACKUP_TABLES.includes(table), `${table} must be backed up`)
  }
})

check('the other silently-dropped business tables are covered too', () => {
  for (const table of [
    'fees', 'loyalty_point_adjustments', 'return_replacement_items', 'promotion_rules',
    'user_notes', 'pending_actions', 'customer_share_submissions',
    'product_duplicate_dismissals', 'product_conflict_marks', 'contact_duplicate_dismissals',
    'dated_stock_count_batch_actions', 'rfid_tags', 'ai_provider_configs',
    'import_auto_merges', 'import_sales_commits', 'import_stock_action_commits',
    'import_stock_action_groups', 'import_stock_action_guards',
  ]) {
    assert.ok(BACKUP_TABLES.includes(table), `${table} must be backed up`)
  }
})

check('shift sessions and their immutable amendment ledger are restored together', () => {
  assert.ok(BACKUP_TABLES.includes('shift_sessions'))
  assert.ok(BACKUP_TABLES.includes('shift_session_amendments'))
  assert.ok(BACKUP_TABLES.indexOf('shift_session_amendments') > BACKUP_TABLES.indexOf('shift_sessions'))
  const migration = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0119_shift_restore_guard.sql'), 'utf8')
  assert.match(migration, /key = 'maintenance'/)
  assert.match(migration, /json_extract\(value, '\$\.mode'\) = 'restore'/)
})

check('the figures each shift closed on (0237) are restored after their shift, behind the same restore guard', () => {
  assert.ok(BACKUP_TABLES.includes('shift_close_figures'))
  assert.ok(BACKUP_TABLES.indexOf('shift_close_figures') > BACKUP_TABLES.indexOf('shift_sessions'))
  const migration = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0237_shift_close_figures.sql'), 'utf8')
  assert.match(migration, /key = 'maintenance'/)
  assert.match(migration, /json_extract\(value, '\$\.mode'\) = 'restore'/)
})

check('selected-conflict run receipts survive in parent-first dependency order', () => {
  assert.ok(BACKUP_TABLES.includes('product_conflict_merge_runs'))
  assert.ok(BACKUP_TABLES.includes('product_conflict_merge_run_cases'))
  assert.ok(BACKUP_TABLES.indexOf('product_conflict_merge_runs') > BACKUP_TABLES.indexOf('products'))
  assert.ok(BACKUP_TABLES.indexOf('product_conflict_merge_run_cases') > BACKUP_TABLES.indexOf('product_conflict_merge_runs'))
  assert.ok(BACKUP_TABLES.indexOf('product_conflict_merge_run_cases') > BACKUP_TABLES.indexOf('action_history'))
})

check('global conflict action receipts survive in parent-first dependency order', () => {
  const ordered = [
    'product_conflict_action_reviews',
    'product_conflict_action_groups',
    'product_conflict_action_group_members',
    'product_remove_operations',
  ]
  for (const table of ordered) assert.ok(BACKUP_TABLES.includes(table), `${table} must be backed up`)
  assert.ok(BACKUP_TABLES.indexOf('product_conflict_action_reviews') > BACKUP_TABLES.indexOf('undo_snapshots'))
  assert.ok(BACKUP_TABLES.indexOf('product_conflict_action_groups') > BACKUP_TABLES.indexOf('product_conflict_action_reviews'))
  assert.ok(BACKUP_TABLES.indexOf('product_conflict_action_group_members') > BACKUP_TABLES.indexOf('product_conflict_action_groups'))
  assert.ok(BACKUP_TABLES.indexOf('product_remove_operations') > BACKUP_TABLES.indexOf('product_conflict_action_reviews'))
  assert.ok(BACKUP_TABLES.indexOf('product_remove_operations') > BACKUP_TABLES.indexOf('pending_actions'))
})

check('FK dependency order holds: every child sits after every parent it references', () => {
  const at = (t) => BACKUP_TABLES.indexOf(t)
  const before = (parent, child) => assert.ok(
    at(parent) > -1 && at(child) > at(parent),
    `${child} must come after ${parent} (restore deletes in reverse)`,
  )
  before('products', 'product_batches')
  before('product_batches', 'branch_batch_stock')
  before('branches', 'branch_batch_stock')
  before('product_batches', 'sale_item_batch_allocations')
  before('sale_items', 'sale_item_batch_allocations')
  before('product_batches', 'return_item_batch_allocations')
  before('return_items', 'return_item_batch_allocations')
  before('return_items', 'return_replacement_items')
  before('sales', 'sale_items')
  before('sales', 'return_mutation_receipts')
  before('returns', 'return_mutation_receipts')
  before('sales', 'return_create_receipts')
  before('returns', 'return_create_receipts')
  assert(!BACKUP_TABLES.includes('return_create_guards'), 'transient return-create guards are never backed up')
  before('returns', 'return_items')
  before('products', 'product_images')
  before('promotions', 'promotion_rules')
  // promotion_product_links / portal_faqs / portal_business_profile were
  // removed from BACKUP_TABLES: no migration ever created them, so their
  // entries backed up nothing (7a sweep, Aug 31).
  before('users', 'user_notes')
  before('customers', 'customer_share_submissions')
})

check('auth/session ephemera stay deliberately excluded (a restore must not resurrect sessions)', () => {
  for (const table of ['user_sessions', 'trusted_devices', 'verification_codes', 'login_lockouts', 'rate_limit_events', 'cache_versions']) {
    assert.ok(!BACKUP_TABLES.includes(table), `${table} must NOT be backed up`)
  }
})

check('migrationNumber orders migration names by their leading number', () => {
  assert.strictEqual(migrationNumber('0085_import_retention.sql'), 85)
  assert.strictEqual(migrationNumber('0084_movements_batch_id'), 84)
  assert.strictEqual(migrationNumber('no-number'), null)
  assert.strictEqual(migrationNumber(null), null)
  assert.strictEqual(migrationNumber(''), null)
})

check('source lock: backups stamp summary.schemaMigration', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'backup.ts'), 'utf8')
  // Pins the behaviour, not the call shape: since d1-probes (6.0.1641) the writer passes the table set it already scanned, so the stamp costs no second
  // sqlite_master read. What must hold is that the summary is stamped, and that the set it passes was scanned WITH d1_migrations (else the stamp is silently null).
  assert.ok(/schemaMigration: await latestAppliedMigration\(env(, existing)?\)/.test(src), 'the writer must stamp the schema into the summary')
  assert.ok(/const existing = await presentTableNames\(env, \[\.\.\.tables, 'd1_migrations'\]\)/.test(src), 'the scan whose result the stamp reuses must include d1_migrations')
})

check('source lock: the restore refuses a newer-schema backup BEFORE any delete, and reports absent tables', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'backup.ts'), 'utf8')
  const restoreAt = src.indexOf('export async function restoreCloudflareBackup')
  assert.ok(restoreAt > -1)
  const body = src.slice(restoreAt)
  // What it refuses: test-restore-across-migrations-pure.cjs and test-restore-refusals-agree-pure.cjs.
  assert.ok(/isNewerSet\(reader\.contents\.columns/.test(src.slice(src.indexOf('async function examineSet('), restoreAt)), 'the one reader asks for a newer set')
  const refusalAt = body.indexOf('if (refusal) throw refusal')
  const deleteAt = body.indexOf('DELETE FROM ${qid(table)}')
  assert.ok(refusalAt > -1, 'the newer-schema refusal must exist')
  assert.ok(deleteAt > -1, 'expected the table delete loop')
  assert.ok(refusalAt < deleteAt, 'the refusal must run before the first delete')
  assert.ok(/tablesNotInBackup/.test(body), 'the restore result must report tables the document lacks')
  assert.ok(/schemaMismatch/.test(body), 'the restore result must report a live/backup schema difference')
})

console.log(`\n${passed} check(s) passed.`)
