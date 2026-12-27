// What the shared migration chain leaves in a database that started EMPTY.
//
// This is the known-bad baseline. Replaying every migration (258 files through 0337) on an empty SQLite
// does not give a clean database: it gives a default organization, the first client's
// loyalty shutdown and a few other rows. That is why a new
// client is provisioned from cloudflare/baseline/schema-0269.sql + the ledger
// stamp (ops/scripts/client/provision-database.mjs) and never from the chain.
//
// Part 1 asserts, exactly, every row the chain leaves and which migration put it
// there. Part 2 asserts the baseline route leaves none of the business ones.
// If a new migration (0270+) starts leaving rows, part 1 goes red: the answer is
// to remove the rows from the migration, not to add them to the list.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const base = require('./harness/client_baseline.cjs')
const { MIGRATIONS_DIR } = require('./harness/migration_sql.cjs')

let passed = 0
function check(name, fn) { fn(); passed += 1; console.log(`PASS ${name}`) }

// Every table that holds a row after the full chain, with its count and its source.
// FTS shadow tables and sqlite_sequence are excluded by rowCensus.
const CHAIN_LEAVES = {
  organizations: { rows: 1, from: '0030', note: 'a neutral Business OS row; the runtime renames it to the configured organization (PREVIOUS_IDENTITIES)' },
  organization_groups: { rows: 1, from: '0030', note: 'Main group of that org' },
  settings: { rows: 3, from: '0118 + 0179 + 0251', note: 'shift_scope_mode, shift_admin_exempt (generic), loyalty_points_enabled = false (the first client\'s loyalty shutdown)' },
  system_flags: { rows: 11, from: '0243 + 0250 + 0251 + 0273 + 0288 + 0308 + 0310 + 0323 + 0340', note: 'the stamp of the product list order (0340), stock_schema_epoch, stock_schema_receipt_boundary, multilot_revert_watermark, cost_zero_watermark, data_epoch, sales_daily_coverage and the two 0310 and one 0323 count flags (generic, written by 0270+ on every client), loyalty_points_reset (the first client\'s)' },
  inventory_population_token: { rows: 1, from: '0317', note: 'the singleton count-population stamp, one random row on every client' },
  audit_logs: { rows: 1, from: '0251', note: 'reset_data / loyalty checkpoint audit row' },
  loyalty_points_reset_log: { rows: 2, from: '0117 + 0179', note: 'two loyalty reset log rows, zero counts' },
  imported_sale_stock_skip_guard_0235: { rows: 2, from: '0235', note: 'the migration\'s own assertion rows' },
}

const BUSINESS_TABLES_THAT_MUST_BE_EMPTY = ['fees', 'organizations', 'organization_groups', 'user_aliases', 'customers', 'products', 'sales', 'sale_items', 'suppliers', 'branches', 'users', 'product_batches', 'inventory_movements', 'loyalty_point_adjustments', 'customer_receivables', 'supplier_invoices']

check('part 1 (known-bad): the full chain on an empty database leaves exactly these rows', () => {
  const db = base.replayChain()
  try {
    const census = base.rowCensus(db)
    const want = Object.fromEntries(Object.entries(CHAIN_LEAVES).map(([t, v]) => [t, v.rows]))
    assert.deepEqual(census, want, 'the chain leaves different rows than documented; if a migration 0270+ now writes rows, fix the migration')
    // 0064 imported the first client's 4,240 expense rows until 22 Oct 2026; it now writes nothing.
    assert.equal(db.prepare('SELECT COUNT(*) n FROM fees').get().n, 0)
    // The organization row is exactly the literal row migration 0030 selects.
    const seed = /SELECT '([^']+)', '([^']+)', '([^']+)', 1, 0\s+WHERE NOT EXISTS/.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '0030_default_organization_seed.sql'), 'utf8'))
    assert.ok(seed, '0030 no longer seeds an organization in the expected shape')
    assert.deepEqual({ ...db.prepare('SELECT name, slug, public_id FROM organizations').get() }, { name: seed[1], slug: seed[2], public_id: seed[3] })
    assert.deepEqual({ ...db.prepare('SELECT name, slug, public_id FROM organizations').get() }, { name: 'Business OS', slug: 'business-os', public_id: 'org_business_os' }, '0030 seeds the neutral organization, never a client name')
    const leang = []
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name").all()) {
      for (const row of db.prepare(`SELECT * FROM "${name}"`).all()) for (const [column, value] of Object.entries(row)) if (typeof value === 'string' && /leang/i.test(value)) leang.push(`${name}.${column}`)
    }
    assert.deepEqual(leang, [], 'no text cell of a database built from the chain names the first client')
    assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'loyalty_points_enabled'").get().value, 'false')
    assert.deepEqual(db.prepare('SELECT key FROM settings ORDER BY key').all().map((r) => r.key), ['loyalty_points_enabled', 'shift_admin_exempt', 'shift_scope_mode'])
    assert.deepEqual(db.prepare('SELECT key FROM system_flags ORDER BY key').all().map((r) => r.key), ['cost_zero_watermark', 'dashboard_staff_roles_0310_changed', 'dashboard_staff_roles_0310_users_with_own_keys', 'data_epoch', 'loyalty_points_reset', 'multilot_revert_watermark', 'product_list_stamp', 'sales_daily_coverage', 'shift_close_forgotten_0323_changed', 'stock_schema_epoch', 'stock_schema_receipt_boundary'])
    for (const t of ['user_aliases', 'customers', 'products', 'sales']) assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n, 0, `${t} is empty after the chain (0103 seeds aliases only for users that already exist)`)
  } finally { db.close() }
})

check('part 2: provisioning from the baseline leaves none of those rows, only the seed constants and the ledger stamp', () => {
  const built = base.buildBaseline()
  const db = new (require('better-sqlite3'))(':memory:')
  try {
    base.provision(db, { baselineSql: built.text, stampNames: built.stampNames, expectedFingerprint: built.fingerprint })
    const census = base.rowCensus(db)
    assert.deepEqual(census, { d1_migrations: built.stampNames.length, system_flags: base.SEED_ROWS.length })
    for (const t of [...BUSINESS_TABLES_THAT_MUST_BE_EMPTY, 'settings', 'audit_logs', 'loyalty_points_reset_log']) assert.equal(census[t] || 0, 0, `${t} must be empty on a provisioned client`)
    assert.deepEqual(db.prepare('SELECT key, value FROM system_flags ORDER BY key').all().map((r) => [r.key, r.value]), [
      ['multilot_revert_watermark', '0'], ['stock_schema_epoch', 'legacy-separate-pool-v1'], ['stock_schema_receipt_boundary', '0'],
    ])
    assert.equal(db.prepare("SELECT COUNT(*) n FROM settings WHERE key LIKE 'loyalty%'").get().n, 0, 'no loyalty setting is written: absent reads as off in the triggers and in loyaltyPointsEnabled()')
  } finally { db.close() }
})

check('part 2: the seed constants are the ones the chain itself installs on an empty database', () => {
  const db = base.replayChain()
  try {
    const chain = Object.fromEntries(db.prepare('SELECT key, value FROM system_flags').all().map((r) => [r.key, r.value]))
    for (const row of base.SEED_ROWS) assert.equal(chain[row.key], row.value, `${row.key}: baseline seed differs from what ${row.from} installs`)
  } finally { db.close() }
})

console.log(`\n${passed} checks passed`)
