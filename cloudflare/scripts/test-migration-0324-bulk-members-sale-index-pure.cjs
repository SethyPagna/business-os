'use strict'
// Pins migration 0324 (idx_sale_bulk_members_sale, idx_return_bulk_members_sale) on the REAL migration chain:
//   - the file is LF-only, numbered 0324 once, keeps rowid, runs no ANALYZE, and is exactly two single-line CREATE INDEX IF NOT EXISTS statements;
//   - it adds exactly the two indexes, changes no row, and a second run is harmless;
//   - each index leads with sale_id (then operation_id) on the table the Worker reads by sale_id;
//   - the Worker's own text (lib/saleRecords.ts) names both indexes with INDEXED BY on the sale_id lookup, so the index text and the query text agree;
//   - PLAN: that lookup SEEKS the new index; before the migration the hint is refused ("no such index") and the unhinted lookup does not use it;
//   - EXACT: the lookup returns the same rows with the index, with NOT INDEXED, and on the chain before the migration.
//
// Mutation hook: MIGRATION_0324_SOURCE points at another copy of the file.
// Run (from cloudflare/): node scripts/test-migration-0324-bulk-members-sale-index-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

const directory = path.join(__dirname, '../migrations')
const migration = '0324_bulk_members_sale_index.sql'
const sql = fs.readFileSync(process.env.MIGRATION_0324_SOURCE || path.join(directory, migration), 'utf8')
const source = fs.readFileSync(path.join(__dirname, '../src/lib/saleRecords.ts'), 'utf8')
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

const SALE_INDEX = 'idx_sale_bulk_members_sale'
const RETURN_INDEX = 'idx_return_bulk_members_sale'
const code = sql.replace(/^--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean)

check('the file is LF-only, numbered 0324 once, keeps rowid, runs no ANALYZE, and carries PRE / POST style notes', () => {
  assert.equal(sql.includes('\r'), false)
  assert.equal(/WITHOUT\s+ROWID/i.test(code.join(';')), false)
  assert.equal(/\bANALYZE\b|PRAGMA\s+optimize/i.test(code.join(';')), false, 'no ANALYZE / PRAGMA optimize on production')
  assert.match(sql, /^-- Pre and post:/m)
  assert.match(sql, /^-- RECOVERY:/m)
  assert.deepEqual(fs.readdirSync(directory).filter((f) => f.startsWith('0324_')), [migration])
})

check('it is exactly two single-line CREATE INDEX IF NOT EXISTS statements and nothing else executable', () => {
  assert.deepEqual(code, [
    `CREATE INDEX IF NOT EXISTS ${SALE_INDEX} ON sale_bulk_members (sale_id, operation_id)`,
    `CREATE INDEX IF NOT EXISTS ${RETURN_INDEX} ON return_bulk_members (sale_id, operation_id)`,
  ])
})

const put = (db) => {
  for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('sale_bulk_members','return_bulk_members','sale_bulk_operations','return_bulk_operations')").all()) db.exec(`DROP TRIGGER "${t.name}"`)
  const sale = db.prepare('INSERT INTO sale_bulk_members(operation_id,sale_id,revision,movement_fingerprint) VALUES(?,?,1,?)')
  const ret = db.prepare('INSERT INTO return_bulk_members(operation_id,return_id,revision,sale_id,sale_revision,stock_fingerprint) VALUES(?,?,1,?,1,?)')
  for (let i = 1; i <= 60; i++) {
    sale.run(`op-${i % 7}`, i, `f${i}`)
    ret.run(`rop-${i % 5}`, i, i % 4 === 0 ? null : (i % 11) + 1, `f${i}`)
  }
  sale.run('op-extra', 5, 'again')
  ret.run('rop-extra', 500, 5, 'again')
}
const rowsOf = (db, table) => JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY operation_id, 2`).all())

check('it applies on the full chain, adds exactly the two indexes, changes no row, and re-applying is harmless', () => {
  const db = chain(false); put(db)
  const before = objects(db), s = rowsOf(db, 'sale_bulk_members'), r = rowsOf(db, 'return_bulk_members')
  db.exec(sql)
  assert.deepEqual(objects(db).filter((o) => !before.includes(o)), [`index:${RETURN_INDEX}`, `index:${SALE_INDEX}`])
  assert.equal(rowsOf(db, 'sale_bulk_members'), s)
  assert.equal(rowsOf(db, 'return_bulk_members'), r)
  db.exec(sql)
  assert.equal(objects(db).length, before.length + 2)
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  const fresh = chain(false); assert.equal(fresh.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN (?,?)").get(SALE_INDEX, RETURN_INDEX).n, 0, 'neither exists before')
})

check('each index is plain (not partial), leads with sale_id and then operation_id, on the table read by sale_id', () => {
  const db = chain(true)
  for (const [name, table] of [[SALE_INDEX, 'sale_bulk_members'], [RETURN_INDEX, 'return_bulk_members']]) {
    const entry = db.prepare('SELECT tbl_name, sql FROM sqlite_master WHERE name=?').get(name)
    assert.equal(entry.tbl_name, table)
    assert.doesNotMatch(entry.sql, /\bWHERE\b/i)
    assert.deepEqual(db.prepare(`SELECT name FROM pragma_index_xinfo('${name}') WHERE key=1 ORDER BY seqno`).all().map((c) => c.name), ['sale_id', 'operation_id'])
  }
})

check('the Worker names both indexes with INDEXED BY on a sale_id lookup of exactly these tables', () => {
  assert.match(source, new RegExp(`FROM sale_bulk_members sbm INDEXED BY ${SALE_INDEX}\\s+CROSS JOIN sale_bulk_operations sbo ON sbo\\.id=sbm\\.operation_id\\s+WHERE sbm\\.sale_id = s\\.id`))
  assert.match(source, new RegExp(`FROM return_bulk_members m INDEXED BY ${RETURN_INDEX}\\s+CROSS JOIN return_bulk_operations ro ON ro\\.id = m\\.operation_id[\\s\\S]{0,200}WHERE m\\.sale_id = s\\.id`))
  for (const name of [SALE_INDEX, RETURN_INDEX]) assert.equal(source.split(`INDEXED BY ${name}`).length - 1, 1, `${name} is named once`)
})

const SALE_LOOKUP = (hint) => `SELECT sbm.operation_id, sbm.sale_id FROM sale_bulk_members sbm ${hint} CROSS JOIN sale_bulk_operations sbo ON sbo.id=sbm.operation_id WHERE sbm.sale_id = 5`
const RETURN_LOOKUP = (hint) => `SELECT m.operation_id, m.return_id FROM return_bulk_members m ${hint} CROSS JOIN return_bulk_operations ro ON ro.id = m.operation_id WHERE m.sale_id = 5`
const SALE_MEMBERS = (hint) => `SELECT operation_id, sale_id FROM sale_bulk_members ${hint} WHERE sale_id = 5 ORDER BY operation_id`
const RETURN_MEMBERS = (hint) => `SELECT operation_id, return_id FROM return_bulk_members ${hint} WHERE sale_id = 5 ORDER BY operation_id, return_id`

check('PLAN: with the indexes the lookups SEEK them by sale_id; before the migration the hint is refused and the unhinted lookup does not use them', () => {
  const after = chain(true), control = chain(false)
  assert.match(plan(after, SALE_LOOKUP(`INDEXED BY ${SALE_INDEX}`)), new RegExp(`SEARCH sbm USING (COVERING )?INDEX ${SALE_INDEX} \\(sale_id=\\?\\)`))
  assert.match(plan(after, RETURN_LOOKUP(`INDEXED BY ${RETURN_INDEX}`)), new RegExp(`SEARCH m USING (COVERING )?INDEX ${RETURN_INDEX} \\(sale_id=\\?\\)`))
  assert.throws(() => plan(control, SALE_LOOKUP(`INDEXED BY ${SALE_INDEX}`)), /no such index/)
  assert.throws(() => plan(control, RETURN_LOOKUP(`INDEXED BY ${RETURN_INDEX}`)), /no such index/)
  assert.doesNotMatch(plan(control, SALE_LOOKUP('')), new RegExp(SALE_INDEX))
  assert.doesNotMatch(plan(control, RETURN_LOOKUP('')), new RegExp(RETURN_INDEX))
})

check('EXACT: the lookups return the same rows with the index, NOT INDEXED, and on the chain before the migration', () => {
  const after = chain(true), control = chain(false)
  put(after); put(control)
  const read = (db, q, hint) => JSON.stringify(db.prepare(q(hint)).all())
  const sale = read(after, SALE_MEMBERS, `INDEXED BY ${SALE_INDEX}`)
  assert.equal(JSON.parse(sale).length, 2, 'a sale with two bulk operations returns both')
  assert.equal(read(after, SALE_MEMBERS, 'NOT INDEXED'), sale)
  assert.equal(read(control, SALE_MEMBERS, ''), sale)
  const ret = read(after, RETURN_MEMBERS, `INDEXED BY ${RETURN_INDEX}`)
  assert.ok(JSON.parse(ret).length >= 2, 'returns of the sale are found, including a null-sale return left out')
  assert.equal(read(after, RETURN_MEMBERS, 'NOT INDEXED'), ret)
  assert.equal(read(control, RETURN_MEMBERS, ''), ret)
})

console.log(`${passed} migration 0324 checks passed`)
