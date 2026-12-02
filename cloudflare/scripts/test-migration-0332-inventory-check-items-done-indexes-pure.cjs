'use strict'
// Pins migration 0332 (two partial indexes on the finished check items) on the REAL migration chain: schema only, no row changes, the PRE/POST assertions fire,
// the indexes hold only done/issue lines, and the newest-done/issue seek of a request with a branch (and one with none) uses them instead of scanning the items table.
//
// Run: node scripts/test-migration-0332-inventory-check-items-done-indexes-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

const directory = path.join(__dirname, '../migrations')
const migration = '0332_inventory_check_items_done_indexes.sql'
const sql = fs.readFileSync(process.env.MIGRATION_0332_SOURCE || path.join(directory, migration), 'utf8')
assert.equal(sql.includes('\r'), false, 'migration SQL is LF-only')
assert.equal((sql.match(/^CREATE INDEX IF NOT EXISTS /gm) || []).length, 2, 'exactly two plain CREATE INDEX IF NOT EXISTS statements')
assert.equal(/WITHOUT ROWID|ANALYZE|\b(?:INSERT|UPDATE|DELETE|DROP|ALTER)\b\s+(?!INDEX IF EXISTS)/i.test(sql.split('\n').filter(line => !line.startsWith('--')).join('\n')), false, 'no data change, no ANALYZE, no WITHOUT ROWID')
const files = fs.readdirSync(directory).filter(file => file.endsWith('.sql') && file < migration).sort()
const chain = () => { const db = new DatabaseSync(':memory:'); for (const file of files) db.exec(fs.readFileSync(path.join(directory, file), 'utf8')); return db }
const plan = (db, statement, params) => { const prepared = db.prepare(`EXPLAIN QUERY PLAN ${statement}`); prepared.setAllowUnknownNamedParameters(true); return prepared.all(params).map(row => row.detail).join(' | ') }

let passed = 0
const check = (name, run) => { run(); passed++; console.log(`PASS ${name}`) }
const PB = 'inventory_check_items_done_pb'
const P = 'inventory_check_items_done_p'
const WHERE = "WHERE state IN ('done','issue')"
const columns = (db, name) => db.prepare(`SELECT name FROM pragma_index_xinfo('${name}') WHERE key = 1 ORDER BY seqno`).all().map(row => row.name)

check('both indexes are new, schema only, idempotent, partial on done/issue, and no row changes', () => {
  const db = chain()
  db.exec("INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,scope_json,started_at,updated_at) VALUES('s',1,1,1,'t','{}','2026-10-19','2026-10-19')")
  db.exec("INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json,state,counted_quantity,updated_at) VALUES('s',5,1,'{}',1,'{}','done',1,'2026-10-19'),('s',6,1,'{}',1,'{}','unstarted',NULL,NULL)")
  for (const name of [PB, P]) assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sqlite_master WHERE name=?').get(name).n, 0, `${name} absent before`)
  const before = db.prepare('SELECT * FROM inventory_check_items ORDER BY product_id').all().map(row => ({ ...row }))
  const objects = db.prepare("SELECT type,name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()
  db.exec(sql)
  assert.deepEqual(db.prepare('SELECT * FROM inventory_check_items ORDER BY product_id').all().map(row => ({ ...row })), before, 'rows unchanged')
  const after = db.prepare("SELECT type,name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()
  assert.deepEqual(after.filter(row => !objects.some(old => old.name === row.name)).map(row => ({ ...row })), [{ type: 'index', name: P }, { type: 'index', name: PB }], 'exactly the two indexes are added')
  assert.deepEqual(columns(db, PB), ['product_id', 'branch_id', 'updated_at', 'session_id', 'state'])
  assert.deepEqual(columns(db, P), ['product_id', 'updated_at', 'session_id', 'branch_id', 'state'])
  for (const name of [PB, P]) assert.ok(db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(name).sql.endsWith(WHERE), `${name} is partial on done/issue`)
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM inventory_check_items INDEXED BY ${PB} WHERE state IN ('done','issue')`).get().n, 1, 'the partial index serves the one done line')
  assert.throws(() => db.prepare(`SELECT COUNT(*) AS n FROM inventory_check_items INDEXED BY ${PB} WHERE state='unstarted'`).get(), /no query solution/, 'it cannot serve an unstarted line: those never enter it')
  db.exec(sql)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN (?,?)').get(PB, P).n, 2, 'applying twice leaves two indexes')
})

check('the PRE assertion aborts when the table is missing a column; the POST assertion aborts when an index is wrong', () => {
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE inventory_check_items(session_id TEXT, product_id INTEGER)')
  assert.throws(() => db.exec(sql), /inventory_check_items_done_indexes_0332_pre_columns/)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sqlite_master WHERE type=? AND name IN (?,?)').get('index', PB, P).n, 0)
  const wrong = chain()
  wrong.exec(`CREATE INDEX ${PB} ON inventory_check_items(product_id, branch_id)`)
  assert.throws(() => wrong.exec(sql), /inventory_check_items_done_indexes_0332_post_indexes/)
})

check('the newest-done/issue seek uses the scoped index with a branch and the unscoped one without; before the migration it cannot', () => {
  const db = chain()
  const scoped = (index) => `SELECT substr(i.state,1,1)||COALESCE(i.updated_at,'') FROM inventory_check_items i INDEXED BY ${index} WHERE i.product_id=@product AND i.branch_id=@branch AND i.state IN ('done','issue') ORDER BY i.updated_at DESC,i.session_id DESC LIMIT 1`
  const unscoped = (index) => `SELECT substr(i.state,1,1)||COALESCE(i.updated_at,'') FROM inventory_check_items i INDEXED BY ${index} WHERE i.product_id=@product AND i.state IN ('done','issue') ORDER BY i.updated_at DESC,i.session_id DESC LIMIT 1`
  assert.throws(() => plan(db, scoped(PB), { product: 5, branch: 1 }), /no such index/)
  db.exec(sql)
  const withBranch = plan(db, scoped(PB), { product: 5, branch: 1 })
  assert.match(withBranch, new RegExp(`SEARCH i USING COVERING INDEX ${PB} \\(product_id=\\? AND branch_id=\\?\\)`), withBranch)
  assert.doesNotMatch(withBranch, /TEMP B-TREE/, 'the order comes from the index: no sorter')
  const noBranch = plan(db, unscoped(P), { product: 5 })
  assert.match(noBranch, new RegExp(`SEARCH i USING COVERING INDEX ${P} \\(product_id=\\?\\)`), noBranch)
  assert.doesNotMatch(noBranch, /TEMP B-TREE/, 'the order comes from the index: no sorter')
})

check('the seek answers the same as a scan of the table (newest finished line, higher session on a tie, NULL date kept)', () => {
  const db = chain()
  db.exec(sql)
  for (const id of ['a', 'b', 'c']) db.exec(`INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,scope_json,started_at,updated_at) VALUES('${id}',1,1,1,'t','{}','2026-10-19','2026-10-19')`)
  const add = (session, product, state, updated) => db.exec(`INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json,state,counted_quantity,reason,updated_at) VALUES('${session}',${product},1,'{}',1,'{}','${state}',${state === 'unstarted' ? 'NULL' : 1},${state === 'issue' ? "'short'" : 'NULL'},${updated})`)
  add('a', 7, 'done', "'2026-10-20'"); add('b', 7, 'issue', "'2026-10-20'"); add('c', 7, 'unstarted', 'NULL'); add('a', 8, 'done', 'NULL'); add('b', 9, 'unstarted', 'NULL')
  const seek = (product, hint) => db.prepare(`SELECT substr(i.state,1,1)||COALESCE(i.updated_at,'') AS x FROM inventory_check_items i ${hint} WHERE i.product_id=? AND i.branch_id=1 AND i.state IN ('done','issue') ORDER BY i.updated_at DESC,i.session_id DESC LIMIT 1`).get(product)?.x
  for (const product of [7, 8, 9, 10]) assert.equal(seek(product, `INDEXED BY ${PB}`), seek(product, 'NOT INDEXED'), `product ${product}`)
  assert.equal(seek(7, `INDEXED BY ${PB}`), 'i2026-10-20', 'the higher session id wins an equal timestamp')
  assert.equal(seek(8, `INDEXED BY ${PB}`), 'd', 'a done line with no date counts as done and gives no date')
  assert.equal(seek(9, `INDEXED BY ${PB}`), undefined, 'an unstarted line is not finished')
})

console.log(`${passed} groups passed`)
