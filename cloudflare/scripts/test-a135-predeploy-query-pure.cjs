'use strict'
// Companion for ops/queries/a135-predeploy.sql: the one row the operator compares before and after the release with the
// client-neutral migrations. It runs the guard's canonical text on made-up tables and asserts the whole row.
// organizations.id is deliberately not a primary key here, so only the query's own ORDER BY can put the lists in id order.
// Run (from cloudflare/): node scripts/test-a135-predeploy-query-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { DatabaseSync } = require('node:sqlite')

const root = path.resolve(__dirname, '../..')
const COLUMNS = [
  'organizations_total', 'organizations_active', 'organizations_owning_users', 'public_ids', 'slugs', 'users_total',
  'users_org_null', 'old_system_fees', 'old_system_usd', 'old_system_khr', 'migrations_applied', 'last_migration',
]

let checks = 0
function check(name, run) {
  run()
  checks += 1
  console.log('PASS ' + name)
}

function world() {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE organizations (id INTEGER, public_id TEXT, slug TEXT, is_active INTEGER);
    CREATE TABLE users (id INTEGER PRIMARY KEY, organization_id INTEGER, is_active INTEGER, deleted_at TEXT);
    CREATE TABLE fees (id INTEGER PRIMARY KEY, amount_usd REAL, amount_khr REAL, created_by_name TEXT);
    CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT)`)
  return db
}

async function main() {
  process.exitCode = 1
  const guard = await import(pathToFileURL(path.join(root, 'ops/scripts/ops-sql-guard.mjs')).href)
  const query = guard.loadQuery('a135-predeploy')
  const run = (db) => db.prepare(query.sql).all().map((row) => ({ ...row }))

  check('the file states exactly one row and a read budget', () => {
    assert.equal(query.rules.minRows, 1)
    assert.equal(query.rules.maxRows, 1)
    assert.ok(query.maxRowsRead > 0)
  })

  check('the file holds no client identifier, comments included', () => {
    const file = fs.readFileSync(path.join(root, 'ops/queries/a135-predeploy.sql'), 'utf8')
    assert.doesNotMatch(file, /leang|bmshop|bm shop|khshop|\borg_[a-z]/i)
  })

  check('the columns and their order', () => {
    assert.deepEqual(world().prepare(query.sql).columns().map((c) => c.name), COLUMNS)
  })

  check('four empty tables give one row of zeros and empty texts', () => {
    assert.deepEqual(run(world()), [{
      organizations_total: 0, organizations_active: 0, organizations_owning_users: 0, public_ids: '', slugs: '',
      users_total: 0, users_org_null: 0, old_system_fees: 0, old_system_usd: 0, old_system_khr: 0,
      migrations_applied: 0, last_migration: '',
    }])
  })

  check("one organization: only fees marked exactly 'Old system' are counted and summed", () => {
    const db = world()
    db.exec(`INSERT INTO organizations VALUES (1, 'org_a', 'shop-a', 1);
      INSERT INTO users (organization_id, is_active) VALUES (1, 1), (1, 1);
      INSERT INTO fees (amount_usd, amount_khr, created_by_name) VALUES
        (12.25, 4100, 'Old system'), (0.5, 1700, 'Old system'), (3.125, 0, 'Old system'),
        (100, 400000, 'Staff A'), (200, 800000, NULL), (300, 900000, 'old system');
      INSERT INTO d1_migrations (name) VALUES ('0001_first.sql')`)
    assert.deepEqual(run(db), [{
      organizations_total: 1, organizations_active: 1, organizations_owning_users: 1, public_ids: 'org_a', slugs: 'shop-a',
      users_total: 2, users_org_null: 0, old_system_fees: 3, old_system_usd: 15.875, old_system_khr: 5800,
      migrations_applied: 1, last_migration: '0001_first.sql',
    }])
  })

  check('three organizations: lists follow id, a NULL keeps its place, every user row counts', () => {
    const db = world()
    db.exec(`INSERT INTO organizations VALUES (3, 'org_c', 'shop-c', 1);
      INSERT INTO organizations VALUES (1, 'org_a', 'shop-a', NULL);
      INSERT INTO organizations VALUES (2, NULL, 'shop-b', 1);
      INSERT INTO users (organization_id, is_active, deleted_at) VALUES
        (3, 1, NULL), (3, 0, NULL), (2, 0, '2026-01-01'), (NULL, 1, NULL), (NULL, 0, '2026-01-01'), (99, 1, NULL);
      INSERT INTO d1_migrations (name) VALUES ('0002_second.sql'), ('0010_tenth.sql'), ('0001_first.sql')`)
    assert.deepEqual(run(db), [{
      organizations_total: 3, organizations_active: 2, organizations_owning_users: 2, public_ids: 'org_a,,org_c',
      slugs: 'shop-a,shop-b,shop-c', users_total: 6, users_org_null: 2, old_system_fees: 0, old_system_usd: 0,
      old_system_khr: 0, migrations_applied: 3, last_migration: '0010_tenth.sql',
    }])
  })

  console.log(`PASS test-a135-predeploy-query-pure (${checks} checks)`)
  process.exitCode = 0
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
