'use strict'
// A migrated and seeded "old database" (node:sqlite behind a D1 double) and an empty fake Turso, for the copy tool's tests.
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { createFakeHranaServer } = require('./fake_hrana_server.cjs')
const { d1Over } = require('./db_backend_world.cjs')
const { loadDbCopy, ROOT } = require('./db_copy_load.cjs')
const { loadAll } = require('./load_migrations.cjs')

const TOKEN = 'fake-hrana-token'
const TURSO_URL = 'libsql://fake-database-fake-org.turso.io'
const KHMER = 'ក្រែម'
// English word, Khmer word, three-letter partial: what the seed below holds.
const SEARCH_TERMS = ['Cream', KHMER, 'owd']

function migrated({ foreignKeys = true } = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec(`PRAGMA foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`)
  for (const sql of loadAll()) db.exec(sql)
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)')
  for (const name of fs.readdirSync(path.join(ROOT, 'migrations')).filter((n) => n.endsWith('.sql')).sort()) db.prepare('INSERT INTO d1_migrations(name) VALUES(?)').run(name)
  return db
}

/** Rows the tests look for again on the other side. */
function seed(db) {
  db.exec("INSERT OR REPLACE INTO system_flags(key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')")
  db.exec(`
    INSERT OR IGNORE INTO organizations(id, name, slug, public_id) VALUES (1, 'Org', 'org', 'org-public');
    INSERT INTO users(id, username, name, password, permissions, is_active, organization_id) VALUES (901, 'copy_admin', 'Copy Admin', 'pbkdf2$stored$hash', '{"all":true}', 1, 1);
    INSERT INTO user_sessions(user_id, token_hash, device_name, device_tz, expires_at, last_seen_at) VALUES (901, 'session-hash', 'Device', 'Asia/Phnom_Penh', '2099-01-01', '2026-01-01');
    INSERT INTO login_lockouts(username, failed_count) VALUES ('someone', 3);
    INSERT INTO settings(key, value) VALUES ('copy_int64', 9223372036854775807), ('copy_real', 0.30000000000000004), ('copy_blob', x'00ff10'), ('copy_nul', 'a' || char(0) || 'b'), ('copy_khmer', 'ខ្មែរ');
  `)
  const product = db.prepare('INSERT INTO products(id, name, name_key, name_normalized, barcode, sku, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)')
  const kinds = ['Cream', 'Powder', 'Serum', `${KHMER} ${KHMER}`]
  for (let id = 1; id <= 40; id += 1) {
    const name = `Product ${id} ${kinds[id % 4]}`
    product.run(id, name, name.toLowerCase(), name.toLowerCase(), `88500000${String(id).padStart(4, '0')}`, `SKU-${id}`)
  }
  const customer = db.prepare('INSERT INTO customers(id, name, phone, phone_normalized) VALUES (?, ?, ?, ?)')
  for (let id = 1; id <= 15; id += 1) customer.run(id, `Customer ${id} Cream`, `012 34${String(id).padStart(4, '0')}`, `01234${String(id).padStart(4, '0')}`)
  db.exec("INSERT INTO categories(name) VALUES ('gone'), ('kept'); DELETE FROM categories WHERE name = 'gone'")
  db.exec("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'")
  return db
}

/** Writes under the stock permit, as the app must (migration 0243). */
function permitted(db, work) {
  db.exec("INSERT OR REPLACE INTO system_flags(key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')")
  work()
  db.exec("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'")
}
const lock = (db, jobId) => permitted(db, () => db.prepare("INSERT INTO system_flags(key, value) VALUES ('maintenance', ?)").run(JSON.stringify({ mode: 'database-move', jobId, token: 'lock-token' })))

/** `source` records every row a page read returned, per table, so reads can be counted. */
function world({ jobId = 'job-1', source } = {}) {
  const core = loadDbCopy()
  const data = source ?? seed(migrated())
  lock(data, jobId)
  const reads = new Map()
  const d1 = d1Over(data)
  const counted = {
    ...d1,
    prepare: (sql) => {
      const statement = d1.prepare(sql)
      const table = /^SELECT CAST\((?:rowid|_rowid_|oid) AS TEXT\) AS r, .* FROM "(\w+)"/s.exec(sql)?.[1]
      if (!table) return statement
      const all = async () => { const result = await statement.all(); reads.set(table, (reads.get(table) ?? 0) + result.results.length); return result }
      const bound = { ...statement, all, run: all, bind: () => bound }
      return bound
    },
  }
  const server = createFakeHranaServer({ token: TOKEN })
  const env = { DB: counted, TURSO_DB_URL: TURSO_URL, TURSO_AUTH_TOKEN: TOKEN }
  const ends = () => core.copyEnds(env, 'to-turso', server.fetch)
  return { core, data, env, server, reads, jobId, ends, target: server.db }
}

/** Runs steps until the job stops; a transient failure is retried as a queue would. */
async function drive(core, ends, jobId, { budget = 100000, each, maxSteps = 40000 } = {}) {
  let thrown = 0
  for (let step = 0; step < maxSteps; step += 1) {
    if (each) await each(step)
    let outcome
    try { outcome = await core.runCopyStep(ends(), jobId, budget) } catch (error) {
      if (!['busy', 'network', 'outcome_unknown'].includes(error.code)) throw error
      thrown += 1
      continue
    }
    if (outcome !== 'more') return { outcome, steps: step + 1, thrown }
  }
  throw new Error('the job never finished')
}

/** Every row of a table with its rowid and each value's type and bytes. */
function dump(db, table) {
  const columns = db.prepare(`PRAGMA table_info("${table}")`).all().map((column) => column.name)
  const select = columns.map((column) => `typeof("${column}"), hex("${column}"), quote("${column}")`).join(', ')
  return db.prepare(`SELECT CAST(rowid AS TEXT), ${select} FROM "${table}" ORDER BY rowid`).all().map((row) => Object.values(row))
}

const objects = (db) => db.prepare("SELECT type || ' ' || name AS one FROM sqlite_master WHERE tbl_name <> '_copy_job' ORDER BY 1").all().map((row) => row.one)

module.exports = { world, migrated, seed, lock, permitted, drive, dump, objects, TOKEN, TURSO_URL, SEARCH_TERMS, KHMER }
