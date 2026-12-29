'use strict'
// harness/d1compat.cjs gives a test's second and later databases as copies of the first build. A copy must be the database that applying every
// migration makes: the same tables, indexes, triggers in the same order, rows and connection settings, and nothing one check writes may reach another.
// Run: node scripts/test-harness-database-copy-pure.cjs
const assert = require('node:assert/strict')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const all = (db, sql) => db.db.prepare(sql).all()
// Some migrations note the moment they ran, some draw a random stamp.
const fixed = (rows) => JSON.stringify(rows, null, 1).replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?Z?/g, 'when it ran').replace(/\b[0-9a-f]{16}(?:[0-9a-f]{16})?\b/g, "drawn")
const built = openDb(loadAll()), copy = openDb(loadAll()), other = openDb(loadAll())

const objects = "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name"
assert.ok(all(built, objects).length > 100, 'every migration was applied')
for (const [what, sql] of [
  ['tables', objects],
  ['indexes and views', "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('index', 'view') ORDER BY name"],
  // Triggers of one table fire in the order they were made.
  ['triggers and their order', "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY tbl_name, rowid"],
]) assert.deepEqual(all(copy, sql), all(built, sql), what)

let rows = 0
for (const { name, sql } of all(built, objects)) {
  const read = `SELECT ${/WITHOUT\s+ROWID\s*$/i.test(sql || '') ? '' : 'rowid AS "the rowid", '}* FROM "${name}"`
  const before = all(built, read)
  rows += before.length
  assert.equal(fixed(all(copy, read)), fixed(before), `rows of ${name}`)
}
assert.ok(rows > 0, 'the migrations sow some rows')

for (const setting of ['foreign_keys', 'recursive_triggers', 'legacy_alter_table', 'defer_foreign_keys', 'case_sensitive_like', 'encoding', 'page_size', 'user_version', 'auto_vacuum']) {
  assert.deepEqual(all(copy, `PRAGMA ${setting}`), all(built, `PRAGMA ${setting}`), setting)
}
assert.equal(copy.db.limits.exprDepth, built.db.limits.exprDepth)

const count = (db) => all(db, "SELECT COUNT(*) AS n FROM settings WHERE key = 'written_by_one_check'")[0].n
copy.exec("INSERT INTO settings(key, value) VALUES('written_by_one_check', '1')")
assert.deepEqual([copy, other, built, openDb(loadAll())].map(count), [1, 0, 0, 0], 'a write stays in its own database, and later copies are clean')

const short = openDb(loadAll({ through: 10 }))
assert.ok(all(short, objects).length < all(built, objects).length, 'another list of migrations is another database')

console.log(`database copies: the same ${all(built, objects).length} tables and ${rows} rows, apart from each other`)
