'use strict'
// Pins migration 0331 (idx_inventory_movements_receipt_key) on the REAL migration chain:
//   - the file is LF-only, numbered 0331 once, keeps rowid, runs no ANALYZE, and is exactly one single-line CREATE INDEX IF NOT EXISTS statement;
//   - it adds exactly the one index, changes no row, and a second run is harmless;
//   - the index is partial on the receipt types, and holds the columns the session key read takes from a movement; the Worker's receipt type test is the index's WHERE text;
//   - PLAN: the Worker's session key read (lib/stockInSessionsQuery.ts) reads the index; before the migration the hint is refused;
//   - EXACT: that read returns the same page and total with the index, with NOT INDEXED, and on the chain before the migration, on receipts of both types,
//     sales, a Revert, an edit delta, a legacy receipt, a receipt whose lot is gone and zero-quantity session lines.
//
// Mutation hook: MIGRATION_0331_SOURCE points at another copy of the file.
// Run (from cloudflare/): node scripts/test-migration-0331-stock-in-receipt-key-index-pure.cjs
const assert = require('node:assert/strict')
const { execSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

const root = path.join(__dirname, '..')
const directory = path.join(root, 'migrations')
const migration = '0331_stock_in_receipt_key_index.sql'
const sql = fs.readFileSync(process.env.MIGRATION_0331_SOURCE || path.join(directory, migration), 'utf8')
const files = fs.readdirSync(directory).filter((f) => f.endsWith('.sql') && f < migration).sort()
const chain = (withMigration) => {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false })
  for (const f of files) db.exec(fs.readFileSync(path.join(directory, f), 'utf8'))
  if (withMigration) db.exec(sql)
  return db
}
const objects = (db) => db.prepare("SELECT type,name FROM sqlite_master WHERE name NOT LIKE 'sqlite_autoindex%' ORDER BY name").all().map((r) => `${r.type}:${r.name}`)
const plan = (db, statement, params = {}) => db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(params).map((r) => r.detail).join(' | ')
let passed = 0
const check = (name, run) => { run(); passed += 1; console.log(`PASS ${name}`) }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-key-index-'))
for (const f of ['stockInSessionsQuery.ts', 'movementActorName.ts']) fs.copyFileSync(path.join(root, 'src', 'lib', f), path.join(tmp, f))
const version = execSync('npx tsc --version', { cwd: root, encoding: 'utf8' }).trim()
const ignore = /^Version\s+(?:[6-9]|\d{2,})\./.test(version) ? ' --ignoreConfig' : ''
execSync(`npx tsc "${path.join(tmp, 'stockInSessionsQuery.ts')}" "${path.join(tmp, 'movementActorName.ts')}" --outDir "${tmp}" --module commonjs --target es2022 --strict --skipLibCheck${ignore}`, { cwd: root })
const kernel = require(path.join(tmp, 'stockInSessionsQuery.js'))

const INDEX = 'idx_inventory_movements_receipt_key'
const COLUMNS = ['reference_id', 'created_at', 'user_id', 'branch_id', 'batch_id']
const code = sql.replace(/^--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean)

check('the file is LF-only, numbered 0331 once, keeps rowid, runs no ANALYZE, and carries PRE / POST / RECOVERY notes', () => {
  assert.equal(sql.includes('\r'), false)
  assert.equal(/WITHOUT\s+ROWID/i.test(code.join(';')), false)
  assert.equal(/\bANALYZE\b|PRAGMA\s+optimize/i.test(code.join(';')), false, 'no ANALYZE / PRAGMA optimize on production')
  assert.match(sql, /^-- PRE:/m); assert.match(sql, /^-- POST:/m); assert.match(sql, /^-- RECOVERY:/m)
  assert.deepEqual(fs.readdirSync(directory).filter((f) => f.startsWith('0331_')), [migration])
})

check('it is exactly one single-line CREATE INDEX IF NOT EXISTS statement and nothing else executable', () => {
  assert.deepEqual(code, [`CREATE INDEX IF NOT EXISTS ${INDEX} ON inventory_movements (${COLUMNS.join(', ')}) WHERE movement_type IN ('add', 'stock_in')`])
})

let id = 0
const move = (db, over) => {
  const m = { type: 'add', ref: null, qty: 2, user: 7, branch: 1, at: '2026-09-01 03:00:00', batch: 1, ...over }
  id += 1
  db.prepare(`INSERT INTO inventory_movements (id,product_id,product_name,branch_id,branch_name,movement_type,quantity,unit_cost_usd,total_cost_usd,reference_id,user_id,user_name,created_at,batch_id)
    VALUES (?,1,'Lip Oil A',?,'Shop',?,?,9,18,?,?,'Za',?,?)`).run(id, m.branch, m.type, m.qty, m.ref, m.user, m.at, m.batch)
  return id
}
const seed = (db) => {
  for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('inventory_movements','product_batches','products','stock_session_members','stock_session_operations')").all()) db.exec(`DROP TRIGGER "${t.name}"`)
  id = 0
  db.exec(`
    INSERT INTO users (id,username,name,password) VALUES (7,'james','Ung Sethy','x'), (8,'dara','Dara','x');
    INSERT INTO products (id,name,barcode,unit,is_active) VALUES (1,'Lip Oil A','1001','pcs',1);
    INSERT INTO product_batches (id,variant_product_id,batch_key,lot_code,received_at,is_active,supplier_id,supplier_name,unit_cost_usd,received_cost_usd) VALUES
      (1,1,'A','A','2026-09-01',1,NULL,'Bong Long',9,45), (2,1,'B','B','2026-09-01',1,NULL,'Acme',8,24), (3,1,'C','C','2026-09-01',1,NULL,'Other',4,12);`)
  for (let n = 1; n <= 20; n += 1) {
    const at = `2026-09-${String(n).padStart(2, '0')} 0${n % 9}:00:00`
    move(db, { ref: n * 10, at, type: n % 4 === 0 ? 'stock_in' : 'add' }); move(db, { ref: n * 10, at, batch: 2 })
  }
  for (let n = 0; n < 40; n += 1) move(db, { type: 'sale', qty: -1, ref: 5000 + n, at: `2026-10-${String(1 + (n % 28)).padStart(2, '0')} 09:00:00` })
  const reverted = move(db, { ref: 900, at: '2026-09-21 05:00:00' })
  move(db, { type: 'remove', ref: `revert:${reverted}`, qty: -2, at: '2026-09-21 05:05:00' })
  move(db, { at: '2026-09-22 06:00:00', batch: 2 }); move(db, { at: '2026-09-22 06:00:00', batch: 3 }); move(db, { at: '2026-09-22 06:00:00', batch: 1, user: 8 })
  move(db, { at: null, batch: 2 }); move(db, { at: '', batch: 3 })
  const root0 = move(db, { ref: 910, at: '2026-09-23 05:00:00' })
  move(db, { ref: `stock-in-edit:${root0}:op1:1`, qty: 3, at: '2026-09-23 06:00:00', batch: 3 })
  move(db, { ref: 911, at: '2026-09-24 05:00:00', batch: 9999 })
  db.exec(`INSERT INTO stock_session_operations (id,actor_id,request_id,mode,request_json,created_at) VALUES ('op-zero',8,'rz','stock_in','{"items":[]}','2026-09-25 08:00:00')`)
  db.exec(`INSERT INTO stock_session_members (operation_id,line_id,command_kind,product_id,product_created,branch_id,batch_id,movement_id,quantity,unit_cost_usd) VALUES ('op-zero','z1','create_receive',1,1,1,NULL,NULL,0,4)`)
}

check('it applies on the full chain, adds exactly the one index, changes no row, and re-applying is harmless', () => {
  const db = chain(false); seed(db)
  const before = objects(db), rows = JSON.stringify(db.prepare('SELECT * FROM inventory_movements ORDER BY id').all())
  db.exec(sql)
  assert.deepEqual(objects(db).filter((o) => !before.includes(o)), [`index:${INDEX}`])
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM inventory_movements ORDER BY id').all()), rows)
  db.exec(sql)
  assert.equal(objects(db).length, before.length + 1)
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
})

check('the index is partial on the receipt types and holds the five key columns in order; the Worker names it and its receipt type test is the same text', () => {
  const db = chain(true)
  const entry = db.prepare('SELECT tbl_name, sql FROM sqlite_master WHERE name=?').get(INDEX)
  assert.equal(entry.tbl_name, 'inventory_movements')
  const where = /\bWHERE\s+(.*)$/is.exec(entry.sql)[1].trim()
  assert.equal(where, "movement_type IN ('add', 'stock_in')")
  assert.equal(kernel.STOCK_RECEIPT_TYPE_SQL, `m.${where}`, 'the Worker tests the same type list as the index WHERE')
  assert.deepEqual(db.prepare(`SELECT name FROM pragma_index_xinfo('${INDEX}') WHERE key=1 ORDER BY seqno`).all().map((c) => c.name), COLUMNS)
  assert.equal(kernel.STOCK_IN_RECEIPT_KEY_INDEX, INDEX)
  const keyRead = kernel.stockInSessionKeyPageSql()
  assert.equal(keyRead.split(`INDEXED BY ${INDEX}`).length - 1, 1, 'named once')
})

const PAGE = { limit: 7, offset: 0 }
const read = (db, statement, paging) => { const p = db.prepare(statement); p.setAllowUnknownNamedParameters(true); return JSON.stringify(p.all(paging).map((r) => ({ ...r }))) }
const withHint = (hint) => kernel.stockInSessionKeyPageSql().replace(`INDEXED BY ${INDEX}`, hint)
const count = (hint) => kernel.stockInSessionKeyCountSql().replace(`INDEXED BY ${INDEX}`, hint)

check('PLAN: with the index the key read walks it; before the migration the hint is refused', () => {
  const after = chain(true), control = chain(false)
  const p = plan(after, kernel.stockInSessionKeyPageSql(), PAGE)
  assert.match(p, new RegExp(`SCAN m USING (COVERING )?INDEX ${INDEX}`), p)
  assert.throws(() => plan(control, kernel.stockInSessionKeyPageSql(), PAGE), /no such index/)
  assert.match(plan(control, withHint('NOT INDEXED'), PAGE), /SCAN m/)
})

check('EXACT: the key read returns the same page and total with the index, with NOT INDEXED, and on the chain before the migration, on every page', () => {
  const after = chain(true), control = chain(false)
  seed(after); seed(control)
  const all = JSON.parse(read(control, withHint('NOT INDEXED'), { limit: 1000, offset: 0 }))
  assert.ok(all.length > 25, 'the fixture forms many sessions')
  const keys = all.map((r) => r.session_key)
  assert.ok(keys.includes('session:900') && keys.includes('session:911') === false, 'a reverted session is listed; a receipt whose lot is gone is not')
  assert.ok(keys.some((k) => k.startsWith('legacy::')), 'NULL and blank dates form legacy keys')
  assert.ok(keys.some((k) => k.startsWith('session:') && k.endsWith(':') === false) && keys.includes('session:910'), 'an edited line keeps its root session')
  for (let offset = 0; offset <= all.length; offset += PAGE.limit) {
    const expected = read(control, withHint('NOT INDEXED'), { limit: PAGE.limit, offset })
    assert.equal(read(after, kernel.stockInSessionKeyPageSql(), { limit: PAGE.limit, offset }), expected, `offset ${offset} with the index`)
    assert.equal(read(after, withHint('NOT INDEXED'), { limit: PAGE.limit, offset }), expected, `offset ${offset} NOT INDEXED`)
  }
  const total = read(control, count('NOT INDEXED'), {})
  assert.equal(read(after, kernel.stockInSessionKeyCountSql(), {}), total)
  assert.equal(JSON.parse(total)[0].total, all.length)
})

console.log(`${passed} migration 0331 checks passed`)
