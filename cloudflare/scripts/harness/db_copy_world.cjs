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

/**
 * A small shop with rows behind every shop figure (src/lib/dbFigures.ts), as SQL so that node:sqlite and real D1 take the
 * same. Sales of January to March 2026; two of them not fully paid. Its own ids, apart from every other seed.
 */
const SHOP_SEED = [
  "INSERT INTO branches(id, name, is_active) VALUES (990001, 'Copy shop floor', 1), (990002, 'Copy store room', 1)",
  "INSERT INTO customers(id, name, phone) VALUES (990001, 'អតិថិជន Copy', '012990001'), (990002, 'Dara Copy', '012990002')",
  "INSERT INTO suppliers(id, name) VALUES (990001, 'Copy supplier A'), (990002, 'Copy supplier B')",
  "INSERT INTO roles(id, name, code) VALUES (990001, 'Copy role', 'copy_role')",
  "INSERT INTO users(id, username, name, password, role_id, is_active) VALUES (990101, 'copy_clerk', 'Copy Clerk', 'stored-hash', 990001, 1)",
  `INSERT INTO products(id, name, name_key, name_normalized, is_active) VALUES ${[1, 2, 3].map((n) => `(99100${n}, 'Shop item ${n}', 'shop item ${n}', 'shop item ${n}', 1)`).join(', ')}`,
  `INSERT INTO sales(id, receipt_number, branch_id, customer_id, sale_status, total_usd, total_khr, amount_paid_usd, amount_paid_khr, membership_points_redeemed, created_at, notes) VALUES
    (990001, 'C-0001', 990001, 990001, 'completed', 12.5, 50000, 12.5, 50000, 0, '2026-01-05 03:00:00', 'first'),
    (990002, 'C-0002', 990001, 990002, 'awaiting_payment', 30, 120000, 0, 0, 0, '2026-01-20 03:00:00', NULL),
    (990003, 'C-0003', 990002, NULL, 'cancelled', 8, 32000, 8, 32000, 0, '2026-01-25 03:00:00', NULL),
    (990004, 'C-0004', 990001, 990001, 'completed', 41.25, 165000, 41.25, 165000, 2, '2026-02-02 03:00:00', NULL),
    (990005, 'C-0005', 990001, NULL, 'completed', 7.75, 31000, 7.75, 31000, 0, '2026-02-14 03:00:00', NULL),
    (990006, 'C-0006', 990002, 990002, 'completed', 19, 76000, 19, 76000, 0, '2026-03-01 03:00:00', 'March'),
    (990007, 'C-0007', 990001, 990001, 'awaiting_payment', 20, 80000, 5, 20000, 0, '2026-03-11 03:00:00', NULL)`,
  `INSERT INTO sale_items(id, sale_id, product_id, quantity, total_usd, total_khr, branch_id) VALUES
    (990001, 990001, 991001, 2, 12.5, 50000, 990001), (990002, 990002, 991002, 3, 30, 120000, 990001), (990003, 990004, 991001, 1, 20.25, 81000, 990001),
    (990004, 990004, 991003, 1.5, 21, 84000, 990001), (990005, 990005, 991002, 1, 7.75, 31000, 990001)`,
  "INSERT INTO returns(id, return_number, sale_id, branch_id, return_scope, total_refund_usd, total_refund_khr, created_at) VALUES (990001, 'R-0001', 990001, 990001, 'customer', 2.5, 10000, '2026-01-06 03:00:00'), (990002, 'R-0002', NULL, 990002, 'supplier', 4, 16000, '2026-02-06 03:00:00')",
  "INSERT INTO return_items(id, return_id, sale_item_id, product_id, quantity, total_usd, total_khr) VALUES (990001, 990001, 990001, 991001, 1, 2.5, 10000), (990002, 990002, NULL, 991002, 2, 4, 16000)",
  "INSERT INTO fees(id, fee_type, label, amount_usd, amount_khr, fee_date) VALUES (990001, 'expense', 'Copy rent', 100, 400000, '2026-01-01'), (990002, 'delivery', 'Copy run', 1.5, 6000, '2026-02-01')",
  `INSERT INTO sale_payment_events(id, event_id, sale_id, direction, origin, payment_method, payment_details, amount_paid_usd, amount_paid_khr, exchange_rate, received_at) VALUES
    (990001, 'copy-pay-1', 990001, 'in', 'checkout', 'cash', '[]', 12.5, 50000, 4000, '2026-01-05 03:00:00'), (990002, 'copy-pay-2', 990007, 'in', 'collect', 'cash', '[]', 5, 20000, 4000, '2026-03-11 03:00:00')`,
  "INSERT INTO customer_receivables(id, legacy_id, customer_id, customer_name, invoice_date, total_amount_usd, amount_paid_usd, outstanding_balance_usd, taxable_amount_usd, vat_amount_usd, status, source_file, source_row) VALUES (990001, 1, 990001, 'Copy', '2025-12-01', 50, 10, 40, 50, 0, 'open', 'copy', 1), (990002, 2, 990002, 'Copy', '2025-12-02', 9, 0, 9, 9, 0, 'open', 'copy', 2)",
  'INSERT INTO branch_stock(product_id, branch_id, quantity) VALUES (991001, 990001, 10), (991001, 990002, 4), (991002, 990001, 6), (991003, 990001, 2.5)',
  "INSERT INTO product_batches(id, variant_product_id, batch_key, is_active) VALUES (990001, 991001, 'copy-1', 1), (990002, 991002, 'copy-2', 1)",
  'INSERT INTO branch_batch_stock(batch_id, branch_id, quantity) VALUES (990001, 990001, 10), (990001, 990002, 4), (990002, 990001, 5)',
  "INSERT INTO inventory_movements(id, product_id, branch_id, movement_type, quantity) VALUES (990001, 991001, 990001, 'stock_in', 12), (990002, 991001, 990001, 'sale', -2), (990003, 991002, 990001, 'sale', -3)",
  "INSERT INTO supplier_invoices(id, source_branch, legacy_id, supplier_id, supplier_name, invoice_date, term_days, taxable_amount_usd, vat_amount_usd, total_amount_usd, amount_paid_usd, outstanding_balance_usd, status, source_file, source_row) VALUES (990001, 'copy', 1, 990001, 'Copy supplier A', '2025-12-01', 30, 200, 0, 200, 50, 150, 'open', 'copy', 1), (990002, 'copy', 2, 990002, 'Copy supplier B', '2025-12-03', 30, 80, 0, 80, 80, 0, 'paid', 'copy', 2)",
  "INSERT OR REPLACE INTO settings(key, value) VALUES ('loyalty_points_enabled', '1')",
  "INSERT INTO loyalty_point_adjustments(id, customer_id, points) VALUES (990001, 990001, 5), (990002, 990002, 3)",
  "INSERT INTO shift_sessions(id, shift_code, user_id, branch_id, business_date, opened_at, closed_at, opening_float_usd, closing_counted_usd, closing_counted_khr) VALUES (990001, 'S-20260105-0900', 990101, 990001, '2026-01-05', '2026-01-05T02:00:00.000Z', '2026-01-05T11:00:00.000Z', 20, 80.5, 120000)",
]
const seedShop = (db) => { permitted(db, () => { for (const sql of SHOP_SEED) db.exec(sql) }); return db }

/** `source` records every row a page read returned, per table, so reads can be counted. */
function world({ jobId = 'job-1', source, core = loadDbCopy() } = {}) {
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

module.exports = { world, migrated, seed, seedShop, SHOP_SEED, lock, permitted, drive, dump, objects, TOKEN, TURSO_URL, SEARCH_TERMS, KHMER }
