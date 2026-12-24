'use strict'
// The pure parts of the database copy tool (src/lib/dbCopyCore.ts), on node:sqlite.
// Checks, and what each rejects:
//  1. Every table of the migrated schema is in exactly one of copy / skip / rebuild (a new table nobody classified), and every
//     search index is classed by its shape: built from another table is rebuilt, one with its own rows is copied.
//  2. Values survive a page read and an insert exactly: int64 above 2^53, full-precision real, infinity, blob, Khmer,
//     quote marks, NUL inside text, an empty string and a byte-order mark (control: quote() alone loses the NUL part).
//  3. The fingerprint does not depend on how rows were paged, changes with any value, and reads two writings of one real alike.
//  4. Pages are cut by rows and by bytes; parents load before children; the copy reader does not redact (a password travels).
// Run: node scripts/test-db-copy-core-pure.cjs
const assert = require('node:assert/strict')
const { DatabaseSync } = require('node:sqlite')
const { loadDbCopy } = require('./harness/db_copy_load.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const core = loadDbCopy()

function migrated() {
  const db = new DatabaseSync(':memory:')
  for (const sql of loadAll()) db.exec(sql)
  return db
}

const masterRows = (db) => db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master').all().map((row) => ({ ...row }))

function classification() {
  const plan = core.planSchema(masterRows(migrated()))
  const lists = core.TABLE_CLASSES
  const all = [...lists.copy, ...lists.skip, ...lists.rebuild]
  assert.equal(new Set(all).size, all.length, 'no table is in two lists')
  const names = plan.tables.map((table) => table.name)
  assert.ok(names.length > 150 && names.includes('sales') && !names.includes('products_fts_data'), 'the schema was read, without shadow tables')
  assert.deepEqual(names.filter((name) => !all.includes(name)), [], 'tables nobody classified: add each to TABLE_CLASSES in src/lib/dbCopyCore.ts')
  assert.deepEqual(all.filter((name) => !names.includes(name) && name !== 'd1_migrations'), [], 'listed tables that do not exist')
  for (const table of plan.tables.filter((one) => one.virtual)) {
    const external = /\bcontent\s*=/i.test(table.sql)
    assert.equal(table.cls, external ? 'rebuild' : 'copy', `${table.name}: a search index with its own rows is copied, one over another table is rebuilt`)
  }
  const planted = migrated()
  planted.exec('CREATE TABLE a_table_added_later(id INTEGER PRIMARY KEY)')
  assert.deepEqual(core.planSchema(masterRows(planted)).tables.map((t) => t.name).filter((name) => !all.includes(name)), ['a_table_added_later'], 'positive control: the check finds an unclassified table')
  assert.equal(core.classOfTable('a_table_added_later'), 'copy', 'an unknown table is copied, never dropped')
  assert.equal(core.classOfTable('user_sessions'), 'skip')
  console.log(`PASS every table is classified (${lists.copy.length} copy, ${lists.skip.length} skip, ${lists.rebuild.length} rebuild)`)
}

const SCHEMA = 'CREATE TABLE v(id INTEGER PRIMARY KEY, i INTEGER, r REAL, b BLOB, t TEXT, extra)'

function seeded() {
  const db = new DatabaseSync(':memory:')
  db.exec(SCHEMA)
  db.exec(`INSERT INTO v VALUES
    (1, 9223372036854775807, 0.30000000000000004, x'00ff10', 'ខ្មែរ ''quoted''', 1.0),
    (2, -9223372036854775807, 1e999, x'', '', 1),
    (3, 9007199254740993, -1e999, NULL, char(65279) || 'mark', 1e-300),
    (4, NULL, NULL, NULL, 'a' || char(0) || 'b', 'text in an untyped column')`)
  return db
}

const read = (db, after = null, limit = 100) => {
  const columns = db.prepare('PRAGMA table_info("v")').all().map((c) => c.name)
  const rows = db.prepare(core.pageSql('v', columns, 'rowid', after, limit)).all().map((row) => ({ ...row }))
  return { columns, rows: core.pageRows(rows, columns.length, 'v') }
}

const exactly = (db) => db.prepare('SELECT id, typeof(i), CAST(i AS TEXT), typeof(r), r, hex(b), typeof(b), typeof(t), hex(t), typeof(extra), extra FROM v ORDER BY id').all().map((row) => Object.values(row))

const chain = (rows) => rows.reduce((hash, row) => core.chainHash(hash, row), core.EMPTY_HASH)

function values() {
  const source = seeded()
  const { columns, rows } = read(source)
  const target = new DatabaseSync(':memory:')
  target.exec(SCHEMA)
  for (const row of rows) {
    const one = core.insertStmt('v', 'rowid', columns, row)
    target.prepare(one.sql).run(...one.args)
  }
  assert.deepEqual(exactly(target), exactly(source), 'every value arrives with its type and bytes')
  assert.equal(chain(read(target).rows), chain(rows), 'and the fingerprints are equal')
  assert.equal(source.prepare('SELECT quote(t) AS q FROM v WHERE id = 4').get().q, "'a'", 'control: quote() alone stops at the NUL')
  assert.throws(() => core.insertStmt('v', 'rowid', ['t'], { rid: '1', values: ['1); DROP TABLE v; --'], bytes: 1 }), (error) => error.code === 'value_malformed', 'anything that is not a literal is refused')
  console.log('PASS values survive the page and the insert exactly, NUL and int64 included')
}

function fingerprint() {
  const source = seeded()
  const all = read(source).rows
  const paged = [...read(source, null, 1).rows, ...read(source, '1', 2).rows, ...read(source, '3', 5).rows]
  assert.equal(chain(paged), chain(all), 'paging does not change the fingerprint')
  source.exec("UPDATE v SET t = 'changed' WHERE id = 2")
  assert.notEqual(chain(read(source).rows), chain(all), 'one changed value changes it')
  assert.notEqual(chain(all.slice(1)), chain(all), 'a missing row changes it')
  assert.equal(core.chainHash('', { rid: '1', values: ['3.0e-01'] }), core.chainHash('', { rid: '1', values: ['0.3'] }), 'one real written two ways')
  assert.notEqual(core.chainHash('', { rid: '1', values: ['1'] }), core.chainHash('', { rid: '1', values: ['1.0'] }), 'an integer is not a real')
  console.log('PASS the fingerprint follows the values, not the paging')
}

function paging() {
  const row = (n, bytes) => ({ rid: String(n), values: [], bytes })
  assert.deepEqual(core.chunkRows([row(1, 10), row(2, 10), row(3, 10)], 2, 1000).map((c) => c.length), [2, 1], 'cut by rows')
  assert.deepEqual(core.chunkRows([row(1, 600), row(2, 600), row(3, 5000), row(4, 1)], 200, 1000).map((c) => c.length), [1, 1, 1, 1], 'cut by bytes, and one large row goes alone')
  assert.throws(() => core.pageSql('v', ['t'], 'rowid', '1 OR 1', 5), (e) => e.code === 'keyset_invalid')
  assert.throws(() => core.pageSql('v', ['t'], 'rowid', null, 501), (e) => e.code === 'page_limit_invalid')
  const table = (name, sql) => ({ name, sql, cls: 'copy', virtual: false })
  assert.deepEqual(core.loadOrder([
    table('a_child', 'CREATE TABLE a_child(p REFERENCES parent(id), self REFERENCES a_child(id)) -- REFERENCES z_other'),
    table('parent', 'CREATE TABLE parent(id, g REFERENCES "z_root")'),
    table('z_other', 'CREATE TABLE z_other(id)'),
    table('z_root', 'CREATE TABLE z_root(id)'),
  ]), ['z_root', 'parent', 'a_child', 'z_other'], 'parents first; a comment names no parent')
  const users = new DatabaseSync(':memory:')
  users.exec("CREATE TABLE users(id INTEGER PRIMARY KEY, password TEXT); INSERT INTO users VALUES(1, 'the-stored-hash')")
  const select = core.pageSql('users', ['id', 'password'], 'rowid', null, 10)
  assert.ok(users.prepare(select).all()[0].c1 === "'the-stored-hash'" && !/redacted/.test(select), 'the copy reads the real password hash')
  console.log('PASS pages, order and no redaction')
}

classification()
values()
fingerprint()
paging()
console.log('\nOK')
