'use strict'
// Pins migration 0325 (idx_product_batches_supplier_received, idx_product_batches_supplier_name_key) on the REAL migration chain:
//   - the file is LF-only, numbered 0325 once, keeps rowid, runs no ANALYZE, and is exactly two single-line CREATE INDEX IF NOT EXISTS statements;
//   - it adds exactly the two indexes, changes no row, and a second run is harmless;
//   - the name index is PARTIAL on the very conditions and expression the Worker's purchases read uses (the index text and the query text are compared, not assumed);
//   - the Worker names both indexes with INDEXED BY (routes/contacts.ts);
//   - PLAN: the id read SEEKS the supplier index by supplier_id; the name read SEEKS the partial expression index; before the migration both hints are refused;
//   - EXACT: the two indexed reads together return the same lots as the original OR read on the chain before the migration, for id lots, name-only lots
//     (any case or padding), a lot with an id and a different name, a lot with neither, and a blank name.
//
// Mutation hook: MIGRATION_0325_SOURCE points at another copy of the file.
// Run (from cloudflare/): node scripts/test-migration-0325-supplier-batch-indexes-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

const directory = path.join(__dirname, '../migrations')
const migration = '0325_supplier_batch_indexes.sql'
const sql = fs.readFileSync(process.env.MIGRATION_0325_SOURCE || path.join(directory, migration), 'utf8')
const source = fs.readFileSync(path.join(__dirname, '../src/routes/contacts.ts'), 'utf8')
const files = fs.readdirSync(directory).filter((f) => f.endsWith('.sql') && f < migration).sort()
const chain = (withMigration) => {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false })
  for (const f of files) db.exec(fs.readFileSync(path.join(directory, f), 'utf8'))
  if (withMigration) db.exec(sql)
  return db
}
const objects = (db) => db.prepare("SELECT type,name FROM sqlite_master WHERE name NOT LIKE 'sqlite_autoindex%' ORDER BY name").all().map((r) => `${r.type}:${r.name}`)
const plan = (db, statement, ...params) => db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(...params).map((r) => r.detail).join(' | ')
let passed = 0
const check = (name, run) => { run(); passed += 1; console.log(`PASS ${name}`) }

const RECEIVED = 'idx_product_batches_supplier_received'
const NAME_KEY = 'idx_product_batches_supplier_name_key'
const code = sql.replace(/^--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean)
const EXPRESSION = 'lower(trim(supplier_name))'
const CONDITIONS = 'supplier_id IS NULL AND supplier_name IS NOT NULL'

check('the file is LF-only, numbered 0325 once, keeps rowid, runs no ANALYZE, and carries PRE / POST / RECOVERY notes', () => {
  assert.equal(sql.includes('\r'), false)
  assert.equal(/WITHOUT\s+ROWID/i.test(code.join(';')), false)
  assert.equal(/\bANALYZE\b|PRAGMA\s+optimize/i.test(code.join(';')), false, 'no ANALYZE / PRAGMA optimize on production')
  assert.match(sql, /^-- PRE:/m); assert.match(sql, /^-- POST:/m); assert.match(sql, /^-- RECOVERY:/m)
  assert.deepEqual(fs.readdirSync(directory).filter((f) => f.startsWith('0325_')), [migration])
})

check('it is exactly two single-line CREATE INDEX IF NOT EXISTS statements and nothing else executable', () => {
  assert.deepEqual(code, [
    `CREATE INDEX IF NOT EXISTS ${RECEIVED} ON product_batches (supplier_id, received_at)`,
    `CREATE INDEX IF NOT EXISTS ${NAME_KEY} ON product_batches (${EXPRESSION}) WHERE ${CONDITIONS}`,
  ])
})

let seq = 0
const lot = (db, supplierId, supplierName, receivedAt = '2026-11-01') => {
  seq += 1
  db.prepare('INSERT INTO product_batches(variant_product_id,batch_key,received_at,is_active,supplier_id,supplier_name,received_quantity) VALUES(?,?,?,1,?,?,5)').run(900000 + seq, `k${seq}`, receivedAt, supplierId, supplierName)
}
const seed = (db) => {
  for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('product_batches','products')").all()) db.exec(`DROP TRIGGER "${t.name}"`)
  seq = 0
  lot(db, 7, 'Acme', '2026-11-03'); lot(db, 7, null, '2026-11-01'); lot(db, 7, 'Other name', '2026-11-02'); lot(db, 8, 'Acme', '2026-11-04')
  lot(db, null, 'Acme', '2026-11-05'); lot(db, null, '  ACME  ', '2026-11-06'); lot(db, null, 'acme', '2026-11-07'); lot(db, null, 'Acme Ltd', '2026-11-08')
  lot(db, null, null, '2026-11-09'); lot(db, null, '', '2026-11-10'); lot(db, null, '   ', '2026-11-11'); lot(db, 9, 'Acme', '2026-11-12')
  for (let i = 0; i < 40; i++) lot(db, 20 + (i % 10), `Name ${i % 6}`, `2026-10-${String(1 + (i % 28)).padStart(2, '0')}`)
}

check('it applies on the full chain, adds exactly the two indexes, changes no row, and re-applying is harmless', () => {
  const db = chain(false); seed(db)
  const before = objects(db), rows = JSON.stringify(db.prepare('SELECT * FROM product_batches ORDER BY id').all())
  db.exec(sql)
  assert.deepEqual(objects(db).filter((o) => !before.includes(o)), [`index:${NAME_KEY}`, `index:${RECEIVED}`])
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM product_batches ORDER BY id').all()), rows)
  db.exec(sql)
  assert.equal(objects(db).length, before.length + 2)
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
})

check('the supplier index is plain on (supplier_id, received_at); the name index is partial on the expression and holds only name-only lots', () => {
  const db = chain(true); seed(db)
  assert.deepEqual(db.prepare(`SELECT name FROM pragma_index_xinfo('${RECEIVED}') WHERE key=1 ORDER BY seqno`).all().map((c) => c.name), ['supplier_id', 'received_at'])
  assert.doesNotMatch(db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(RECEIVED).sql, /\bWHERE\b/i)
  const entry = db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(NAME_KEY).sql
  assert.ok(entry.endsWith(`WHERE ${CONDITIONS}`), entry)
  const holds = db.prepare(`SELECT COUNT(*) AS n FROM product_batches NOT INDEXED WHERE ${CONDITIONS}`).get().n
  const rows = db.prepare(`SELECT COUNT(*) AS n FROM product_batches INDEXED BY ${NAME_KEY} WHERE ${CONDITIONS}`).get().n
  assert.equal(rows, holds)
  assert.equal(rows, 6, 'six name-only lots with a non-null name (blank names included); lots with an id and null names are left out')
})

check('the Worker names both indexes with INDEXED BY, and its name read uses the same expression and conditions as the index', () => {
  for (const name of [RECEIVED, NAME_KEY]) assert.ok(source.includes(`INDEXED BY ${name}`), `${name} is named`)
  const bare = (text) => text.replace(/\bpb\./g, '')
  assert.ok(source.includes('pb.supplier_id IS NULL AND pb.supplier_name IS NOT NULL AND lower(trim(pb.supplier_name)) = @name'), 'the purchases read')
  assert.equal(bare('lower(trim(pb.supplier_name))'), EXPRESSION)
  assert.equal(bare('pb.supplier_id IS NULL AND pb.supplier_name IS NOT NULL'), CONDITIONS)
  assert.match(source, new RegExp(`FROM product_batches pb INDEXED BY ${NAME_KEY}\\s+WHERE pb\\.supplier_id IS NULL AND pb\\.supplier_name IS NOT NULL AND trim\\(pb\\.supplier_name\\) <> ''`))
})

const BY_ID = (hint) => `SELECT id FROM product_batches pb ${hint} WHERE pb.supplier_id = ? ORDER BY id`
const BY_NAME = (hint) => `SELECT id FROM product_batches pb ${hint} WHERE pb.supplier_id IS NULL AND pb.supplier_name IS NOT NULL AND lower(trim(pb.supplier_name)) = ? ORDER BY id`
const ORIGINAL = 'SELECT id FROM product_batches pb WHERE (pb.supplier_id = ? OR (pb.supplier_id IS NULL AND pb.supplier_name IS NOT NULL AND lower(trim(pb.supplier_name)) = ?)) ORDER BY id'

check('PLAN: the id read SEEKS the supplier index, the name read SEEKS the partial expression index; before the migration both hints are refused', () => {
  const after = chain(true), control = chain(false)
  assert.match(plan(after, BY_ID(`INDEXED BY ${RECEIVED}`), 7), new RegExp(`SEARCH pb USING (COVERING )?INDEX ${RECEIVED} \\(supplier_id=\\?\\)`))
  assert.match(plan(after, BY_NAME(`INDEXED BY ${NAME_KEY}`), 'acme'), new RegExp(`SEARCH pb USING INDEX ${NAME_KEY} \\(<expr>=\\?\\)`))
  assert.throws(() => plan(control, BY_ID(`INDEXED BY ${RECEIVED}`), 7), /no such index/)
  assert.throws(() => plan(control, BY_NAME(`INDEXED BY ${NAME_KEY}`), 'acme'), /no such index/)
  assert.doesNotMatch(plan(control, ORIGINAL, 7, 'acme'), /idx_product_batches_supplier/, 'the control read has no supplier index to use')
})

check('EXACT: the two indexed reads together return the original OR read, for id lots, name-only lots in any case or padding, and the edge lots', () => {
  const after = chain(true), control = chain(false)
  seed(after); seed(control)
  for (const [id, name] of [[7, 'acme'], [8, 'acme'], [9, 'acme'], [6, 'acme'], [7, ''], [20, 'name 1'], [null, 'acme']]) {
    const original = control.prepare(ORIGINAL).all(id, name).map((r) => r.id)
    const viaIndexes = [...new Set([...after.prepare(BY_ID(`INDEXED BY ${RECEIVED}`)).all(id).map((r) => r.id), ...after.prepare(BY_NAME(`INDEXED BY ${NAME_KEY}`)).all(name).map((r) => r.id)])].sort((a, b) => a - b)
    assert.deepEqual(viaIndexes, original, `supplier ${id} / ${name}`)
    assert.deepEqual(after.prepare(ORIGINAL).all(id, name).map((r) => r.id), original, 'the OR read itself is unchanged by the indexes')
  }
  assert.equal(after.prepare(BY_NAME(`INDEXED BY ${NAME_KEY}`)).all('acme').length, 3, 'Acme, padded ACME and acme name-only lots; Acme Ltd and lots with an id are not')
})

console.log(`${passed} migration 0325 checks passed`)
