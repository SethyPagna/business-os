'use strict'
// Pins migration 0330 (idx_branch_batch_stock_nonzero) on the REAL migration chain:
//   - the file is LF-only, numbered 0330 once, keeps rowid, runs no ANALYZE, and is exactly one single-line CREATE INDEX IF NOT EXISTS statement;
//   - it adds exactly the one index, changes no row, and a second run is harmless;
//   - the index is partial (WHERE quantity <> 0) on batch_id, and the Worker names it once, with the same WHERE text on its lot question;
//   - PLAN: the lot question reads the index (not the whole table); before the migration the hint is refused;
//   - EXACT: the products the lot question names are the same with the index, with NOT INDEXED, and on the chain before the migration,
//     and equal the products the old per-product join named (a zero lot, a non-zero lot, lots in two branches, a product with several lots).
//
// Mutation hook: MIGRATION_0330_SOURCE points at another copy of the file.
// Run (from cloudflare/): node scripts/test-migration-0330-branch-batch-stock-nonzero-index-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

const directory = path.join(__dirname, '../migrations')
const migration = '0330_branch_batch_stock_nonzero_index.sql'
const sql = fs.readFileSync(process.env.MIGRATION_0330_SOURCE || path.join(directory, migration), 'utf8')
const source = fs.readFileSync(path.join(__dirname, '../src/routes/products.ts'), 'utf8')
const files = fs.readdirSync(directory).filter((f) => f.endsWith('.sql') && f < migration).sort()
const chain = (withMigration) => {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false })
  for (const f of files) db.exec(fs.readFileSync(path.join(directory, f), 'utf8'))
  if (withMigration) db.exec(sql)
  return db
}
const objects = (db) => db.prepare("SELECT type,name FROM sqlite_master WHERE name NOT LIKE 'sqlite_autoindex%' ORDER BY name").all().map((r) => `${r.type}:${r.name}`)
const plan = (db, statement) => db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all().map((r) => r.detail).join(' | ')
let passed = 0
const check = (name, run) => { run(); passed += 1; console.log(`PASS ${name}`) }

const INDEX = 'idx_branch_batch_stock_nonzero'
const code = sql.replace(/^--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean)

check('the file is LF-only, numbered 0330 once, keeps rowid, runs no ANALYZE, and carries PRE / POST / RECOVERY notes', () => {
  assert.equal(sql.includes('\r'), false)
  assert.equal(/WITHOUT\s+ROWID/i.test(code.join(';')), false)
  assert.equal(/\bANALYZE\b|PRAGMA\s+optimize/i.test(code.join(';')), false, 'no ANALYZE / PRAGMA optimize on production')
  assert.match(sql, /^-- PRE:/m); assert.match(sql, /^-- POST:/m); assert.match(sql, /^-- RECOVERY:/m)
  assert.deepEqual(fs.readdirSync(directory).filter((f) => f.startsWith('0330_')), [migration])
})

check('it is exactly one single-line CREATE INDEX IF NOT EXISTS statement and nothing else executable', () => {
  assert.deepEqual(code, [`CREATE INDEX IF NOT EXISTS ${INDEX} ON branch_batch_stock (batch_id) WHERE quantity <> 0`])
})

const seed = (db) => {
  for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('branch_batch_stock','product_batches','products')").all()) db.exec(`DROP TRIGGER "${t.name}"`)
  let id = 0
  const lot = (product, branch, quantity) => {
    id += 1
    db.prepare('INSERT INTO product_batches (id,variant_product_id,batch_key,received_at,is_active) VALUES (?,?,?,?,1)').run(id, product, `k${id}`, '2026-09-01')
    db.prepare('INSERT INTO branch_batch_stock (batch_id,branch_id,quantity) VALUES (?,?,?)').run(id, branch, quantity)
  }
  for (let p = 1; p <= 12; p += 1) db.prepare('INSERT INTO products (id,name,is_active) VALUES (?,?,1)').run(p, `P${p}`)
  lot(1, 1, 5); lot(2, 1, 0); lot(3, 2, 4); lot(4, 1, 0); lot(4, 2, 0); lot(5, 1, 0); lot(5, 2, 6); lot(6, 1, 0.5)
  for (let p = 7; p <= 12; p += 1) lot(p, 1 + (p % 2), 0)
  for (let n = 0; n < 30; n += 1) lot(1 + (n % 12), 1 + (n % 2), n % 3 === 0 ? 0 : n)
}
const LOT_QUESTION = (hint) => `SELECT DISTINCT pb.variant_product_id AS id FROM product_batches pb WHERE pb.id IN (SELECT bbs.batch_id FROM branch_batch_stock bbs ${hint} WHERE bbs.quantity <> 0) ORDER BY 1`
const OLD_QUESTION = 'SELECT DISTINCT pb.variant_product_id AS id FROM product_batches pb JOIN branch_batch_stock bbs ON bbs.batch_id = pb.id WHERE bbs.quantity <> 0 ORDER BY 1'
const rows = (db, statement) => JSON.stringify(db.prepare(statement).all().map((r) => ({ ...r })))

check('it applies on the full chain, adds exactly the one index, changes no row, and re-applying is harmless', () => {
  const db = chain(false); seed(db)
  const before = objects(db), data = rows(db, 'SELECT * FROM branch_batch_stock ORDER BY batch_id, branch_id')
  db.exec(sql)
  assert.deepEqual(objects(db).filter((o) => !before.includes(o)), [`index:${INDEX}`])
  assert.equal(rows(db, 'SELECT * FROM branch_batch_stock ORDER BY batch_id, branch_id'), data)
  db.exec(sql)
  assert.equal(objects(db).length, before.length + 1)
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
})

check('the index is partial on non-zero quantity, holds batch_id, and the Worker names it once with the same WHERE text', () => {
  const db = chain(true)
  const entry = db.prepare('SELECT tbl_name, sql FROM sqlite_master WHERE name=?').get(INDEX)
  assert.equal(entry.tbl_name, 'branch_batch_stock')
  const where = /\bWHERE\s+(.*)$/is.exec(entry.sql)[1].trim()
  assert.equal(where, 'quantity <> 0')
  assert.deepEqual(db.prepare(`SELECT name FROM pragma_index_xinfo('${INDEX}') WHERE key=1 ORDER BY seqno`).all().map((c) => c.name), ['batch_id'])
  assert.equal(source.split(`INDEXED BY ${INDEX} WHERE bbs.${where}`).length - 1, 1)
})

check('PLAN: the lot question reads the index; before the migration the hint is refused', () => {
  const after = chain(true), control = chain(false)
  assert.match(plan(after, LOT_QUESTION(`INDEXED BY ${INDEX}`)), new RegExp(`SCAN bbs USING (COVERING )?INDEX ${INDEX}`))
  assert.throws(() => plan(control, LOT_QUESTION(`INDEXED BY ${INDEX}`)), /no such index/)
})

check('EXACT: the lot question names the same products with the index, NOT INDEXED, before the migration, and as the old per-product join did', () => {
  const after = chain(true), control = chain(false)
  seed(after); seed(control)
  const expected = rows(control, OLD_QUESTION)
  assert.ok(JSON.parse(expected).length >= 4 && JSON.parse(expected).length < 12, 'some products hold a non-zero lot and some do not')
  assert.equal(rows(after, LOT_QUESTION(`INDEXED BY ${INDEX}`)), expected)
  assert.equal(rows(after, LOT_QUESTION('NOT INDEXED')), expected)
  assert.equal(rows(control, LOT_QUESTION('NOT INDEXED')), expected)
})

console.log(`${passed} migration 0330 checks passed`)
