'use strict'
// Pins migration 0334 (the public catalogue ranking store: five tables, eight indexes, five count triggers and two key-immutability guards) on the REAL migration chain:
//   - the file is LF-only (trigger bodies included), numbered 0334 once, keeps rowid on every table, runs no ANALYZE, changes no data, carries PRE / POST / RECOVERY notes;
//   - it adds exactly the named objects and touches nothing else; running it twice changes nothing (IF NOT EXISTS);
//   - the columns are exactly the ranking columns: no private field (cost, supplier, notes, barcode, contact data) can be in the store;
//   - the indexes lead with the columns the readers and the recompute seek by, the claim index is the plan of the claim statement;
//   - the count triggers keep catalog_card_groups and catalog_card_rail equal to a GROUP BY of the rows through insert, move, delete (down to zero rows); the key columns of a stored row cannot be updated, and no statement of src replaces a row;
//   - the unique keys and the integer CHECKs refuse what the writer must never write;
//   - the tables are derived data: none is in BACKUP_TABLES.
// Mutation hook: MIGRATION_0334_SOURCE points at another copy of the file.
// Run (from cloudflare/): node scripts/test-migration-0334-catalog-card-store-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

const directory = path.join(__dirname, '..', 'migrations')
const migration = '0334_catalog_card_store.sql'
const sql = fs.readFileSync(process.env.MIGRATION_0334_SOURCE || path.join(directory, migration), 'utf8')
const files = fs.readdirSync(directory).filter((f) => f.endsWith('.sql') && f < migration).sort()
const chain = (withMigration) => {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false })
  for (const f of files) db.exec(fs.readFileSync(path.join(directory, f), 'utf8'))
  if (withMigration) db.exec(sql)
  return db
}
const TABLES = { catalog_card_families: ['id', 'family_key', 'family_name', 'brand_sort', 'category_sort', 'price_max', 'promo_candidate', 'segments'],
  catalog_card_segments: ['id', 'family_key', 'brand_norm', 'category_norm', 'name_key', 'initial', 'family_name', 'price_max', 'rows_n', 'promo'],
  catalog_card_groups: ['id', 'view', 'group_sort', 'families'], catalog_card_rail: ['id', 'initial', 'keys'], catalog_card_dirty: ['id', 'family_key', 'claim'] }
const INDEXES = { idx_ccf_brand: ['catalog_card_families', 0, ['brand_sort', 'family_name', 'family_key']], idx_ccf_category: ['catalog_card_families', 0, ['category_sort', 'family_name', 'family_key']],
  idx_ccf_name: ['catalog_card_families', 0, ['family_name', 'family_key']], idx_ccf_promo: ['catalog_card_families', 0, ['brand_sort', 'family_name', 'family_key']],
  idx_ccs_brand: ['catalog_card_segments', 0, ['brand_norm', 'family_key']], idx_ccs_category: ['catalog_card_segments', 0, ['category_norm', 'family_key']],
  idx_ccs_initial: ['catalog_card_segments', 0, ['initial', 'name_key']], idx_ccd_claim: ['catalog_card_dirty', 0, ['claim', 'family_key']] }
const TRIGGERS = ['catalog_card_groups_family_insert', 'catalog_card_groups_family_delete', 'catalog_card_groups_family_move', 'catalog_card_rail_segment_insert', 'catalog_card_rail_segment_delete', 'catalog_card_segments_key_immutable', 'catalog_card_families_key_immutable']
const objects = (db) => db.prepare("SELECT type,name FROM sqlite_master ORDER BY type, name").all().map((r) => `${r.type}:${r.name}`)
let passed = 0
const check = (name, run) => { run(); passed += 1; console.log(`PASS ${name}`) }
const code = sql.replace(/^--.*$/gm, '').trim().split(/;[ \t]*\n(?=CREATE )/).map((s) => s.trim().replace(/;$/, '')).filter(Boolean)

check('the file is LF-only, numbered 0334 once, keeps rowid, runs no ANALYZE, changes no data, and carries PRE / POST / RECOVERY notes', () => {
  assert.equal(sql.includes('\r'), false)
  assert.equal(/WITHOUT\s+ROWID/i.test(code.join(';')), false)
  assert.equal(/\bANALYZE\b|PRAGMA\s+optimize/i.test(code.join(';')), false, 'no ANALYZE / PRAGMA optimize on production')
  assert.equal(code.some((statement) => !/^CREATE (UNIQUE )?(TABLE|INDEX|TRIGGER) IF NOT EXISTS /.test(statement)), false, 'only CREATE TABLE / INDEX / TRIGGER IF NOT EXISTS: no INSERT, UPDATE, DELETE or DROP at top level')
  assert.equal(code.some((statement) => /^CREATE (TABLE|INDEX)/.test(statement) && /;/.test(statement)), false)
  assert.match(sql, /^-- PRE:/m); assert.match(sql, /^-- POST:/m); assert.match(sql, /^-- RECOVERY:/m)
  assert.deepEqual(fs.readdirSync(directory).filter((f) => f.startsWith('0334_')), [migration])
})

check('it adds exactly five tables, eight indexes and seven triggers (named) and nothing else; the chain before it holds none of them; running it twice changes nothing', () => {
  const before = chain(false), after = chain(true)
  const b = new Set(objects(before))
  const added = objects(after).filter((o) => !b.has(o) && !o.startsWith('index:sqlite_autoindex'))
  assert.deepEqual([...added].sort(), [...Object.keys(TABLES).map((t) => `table:${t}`), ...Object.keys(INDEXES).map((i) => `index:${i}`), ...TRIGGERS.map((t) => `trigger:${t}`)].sort())
  assert.equal(code.filter((s) => s.startsWith('CREATE TABLE')).length, 5)
  assert.equal(code.filter((s) => /^CREATE (UNIQUE )?INDEX /.test(s)).length, 8)
  assert.equal(code.filter((s) => s.startsWith('CREATE TRIGGER')).length, 7)
  const rows = (db) => db.prepare('SELECT COUNT(*) n FROM sqlite_master').get().n
  assert.equal(rows(after) - rows(before), 25, 'sqlite_master rows added (20 named objects and 5 unique-key autoindexes): the schema scan of the write shapes pays one row each')
  const snapshot = JSON.stringify(after.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all())
  after.exec(sql)
  assert.equal(JSON.stringify(after.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all()), snapshot)
  for (const f of ['catalog_cards', 'catalog_card']) assert.equal(before.prepare("SELECT 1 FROM sqlite_master WHERE name LIKE ?").get(`${f}%`), undefined)
})

check('every table has id INTEGER PRIMARY KEY (rowid) and exactly the ranking columns; no private field can be a column of the store', () => {
  const db = chain(true)
  const privateWords = /cost|supplier|note|barcode|sku|phone|email|address|description|image|wholesale|stock|quantity|password|token|secret|customer|contact/i
  for (const [table, columns] of Object.entries(TABLES)) {
    const info = db.prepare(`PRAGMA table_info(${table})`).all()
    assert.deepEqual(info.map((c) => c.name), columns, table)
    assert.equal(info[0].pk, 1)
    assert.equal(info[0].type, 'INTEGER')
    for (const c of info) assert.equal(privateWords.test(c.name), false, `${table}.${c.name} looks private`)
    assert.equal(db.prepare(`SELECT 1 FROM sqlite_master WHERE name = ? AND sql LIKE '%WITHOUT ROWID%'`).get(table), undefined)
  }
  const types = (table) => Object.fromEntries(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => [c.name, c.type]))
  assert.equal(types('catalog_card_families').family_name, '')
  assert.equal(types('catalog_card_families').price_max, '')
  assert.equal(types('catalog_card_segments').family_name, '')
  assert.equal(types('catalog_card_segments').price_max, '')
})

check('the indexes are the named ones in the order the readers lead with; idx_ccf_promo is partial on promo_candidate = 1; the claim index is the plan of the claim statement', () => {
  const db = chain(true)
  for (const [name, [table, unique, columns]] of Object.entries(INDEXES)) {
    const list = db.prepare(`PRAGMA index_list(${table})`).all().find((i) => i.name === name)
    assert.ok(list, name)
    assert.equal(list.unique, unique, name)
    assert.deepEqual(db.prepare(`PRAGMA index_info(${name})`).all().map((c) => c.name), columns, name)
    assert.equal(list.partial, name === 'idx_ccf_promo' ? 1 : 0, name)
  }
  assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_ccf_promo'").get().sql, /WHERE promo_candidate = 1$/)
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT family_key FROM catalog_card_dirty WHERE claim = 5').all().map((r) => r.detail).join(' | ')
  assert.match(plan, /USING COVERING INDEX idx_ccd_claim \(claim=\?\)/)
  const next = db.prepare('EXPLAIN QUERY PLAN UPDATE catalog_card_dirty SET claim = 5 WHERE id IN (SELECT id FROM catalog_card_dirty WHERE claim = 0 ORDER BY id LIMIT 3)').all().map((r) => r.detail).join(' | ')
  assert.match(next, /idx_ccd_claim/)
  for (const unique of [['catalog_card_families', 1], ['catalog_card_segments', 1], ['catalog_card_groups', 1], ['catalog_card_rail', 1], ['catalog_card_dirty', 1]]) {
    assert.ok(db.prepare(`PRAGMA index_list(${unique[0]})`).all().some((i) => i.unique === unique[1] && i.origin !== 'pk'), `${unique[0]} keeps its unique key`)
  }
})

const family = (db, key, name, brandSort, categorySort) => db.prepare('INSERT INTO catalog_card_families (family_key, family_name, brand_sort, category_sort, price_max, segments) VALUES (?, ?, ?, ?, 1, 1)').run(key, name, brandSort, categorySort)
const segment = (db, key, brand, name, category = 'c') => db.prepare('INSERT INTO catalog_card_segments (family_key, brand_norm, category_norm, name_key, initial, family_name, price_max, rows_n) VALUES (?, ?, ?, ?, upper(substr(?, 1, 1)), ?, 1, 1)').run(key, brand, category, name, brand, name)
const groups = (db) => db.prepare('SELECT view, group_sort, families FROM catalog_card_groups ORDER BY view, group_sort').all().map((r) => `${r.view}/${r.group_sort}=${r.families}`)
const rail = (db) => db.prepare('SELECT initial, keys FROM catalog_card_rail ORDER BY initial').all().map((r) => `${r.initial}=${r.keys}`)

check('the group counts follow insert, move and delete of a family row, and a group at zero is deleted (never left at 0 or below)', () => {
  const db = chain(true)
  family(db, 'a', 'a', '0b', '0x'); family(db, 'b', 'b', '0b', '0y'); family(db, 'c', 'c', '1', '0x')
  assert.deepEqual(groups(db), ['brand/0b=2', 'brand/1=1', 'category/0x=2', 'category/0y=1'])
  db.prepare("UPDATE catalog_card_families SET brand_sort = '0z' WHERE family_key = 'a'").run()
  assert.deepEqual(groups(db), ['brand/0b=1', 'brand/0z=1', 'brand/1=1', 'category/0x=2', 'category/0y=1'])
  db.prepare("UPDATE catalog_card_families SET price_max = 9 WHERE family_key = 'a'").run()
  assert.deepEqual(groups(db), ['brand/0b=1', 'brand/0z=1', 'brand/1=1', 'category/0x=2', 'category/0y=1'], 'a change that moves no group touches no count')
  db.prepare("UPDATE catalog_card_families SET category_sort = '0y' WHERE family_key = 'a'").run()
  assert.deepEqual(groups(db), ['brand/0b=1', 'brand/0z=1', 'brand/1=1', 'category/0x=1', 'category/0y=2'])
  db.prepare("DELETE FROM catalog_card_families WHERE family_key IN ('a', 'b')").run()
  assert.deepEqual(groups(db), ['brand/1=1', 'category/0x=1'])
  db.prepare('DELETE FROM catalog_card_families').run()
  assert.deepEqual(groups(db), [], 'deleting the last family of a group deletes the zero row')
  family(db, 'a', 'a', '0q', '0q'); db.prepare("UPDATE catalog_card_families SET brand_sort = '0q', category_sort = '0r' WHERE family_key = 'a'").run()
  assert.deepEqual(groups(db), ['brand/0q=1', 'category/0r=1'])
})

check('the rail counts distinct (initial, name key) of segments with a brand: a second segment of a key adds nothing, a brandless segment adds nothing, the last delete removes the row', () => {
  const db = chain(true)
  segment(db, 'k1', 'alpha', 'n1')
  assert.deepEqual(rail(db), ['A=1'])
  segment(db, 'k1', 'axe', 'n1')
  assert.deepEqual(rail(db), ['A=1'], 'a second brand under the same initial and key is the same rail key')
  segment(db, 'k2', 'alpha', 'n2'); segment(db, 'k4', '', 'n4')
  assert.deepEqual(rail(db), ['A=2'], 'a brandless segment is not on the rail')
  db.prepare("DELETE FROM catalog_card_segments WHERE brand_norm = 'axe'").run()
  assert.deepEqual(rail(db), ['A=2'], 'one of two segments of a key goes: the key stays')
  db.prepare("DELETE FROM catalog_card_segments WHERE name_key = 'n1'").run()
  assert.deepEqual(rail(db), ['A=1'])
  db.prepare("DELETE FROM catalog_card_segments WHERE name_key = 'n4'").run()
  assert.deepEqual(rail(db), ['A=1'], 'deleting a segment that was never counted decrements nothing')
  db.prepare('DELETE FROM catalog_card_segments').run()
  assert.deepEqual(rail(db), [], 'the last key of an initial deletes its row')
  segment(db, 'k5', 'alpha', 'n5'); segment(db, 'k5', 'axe', 'n5')
  db.prepare("DELETE FROM catalog_card_segments WHERE family_key = 'k5'").run()
  assert.deepEqual(rail(db), [], 'one statement deleting both segments of a key leaves no row behind')
})

check('the unique keys refuse a duplicate and the integer CHECKs refuse a text and a fraction; the segment key has no sold-out flag', () => {
  const db = chain(true)
  family(db, 'a', 'a', '0b', '0x')
  assert.throws(() => family(db, 'a', 'a', '0b', '0x'), /UNIQUE/)
  segment(db, 'k', 'alpha', 'n')
  assert.throws(() => segment(db, 'k', 'alpha', 'n'), /UNIQUE/)
  segment(db, 'k', 'alpha', 'n', 'other')
  assert.throws(() => db.prepare('INSERT INTO catalog_card_segments (family_key, brand_norm, category_norm, name_key, sellable, initial, family_name, rows_n) VALUES (?, ?, ?, ?, 1, ?, ?, 1)').run('k', 'alpha', 'c', 'n', 'A', 'n'), /no column named sellable/)
  assert.throws(() => db.prepare("UPDATE catalog_card_families SET segments = 'x'").run(), /CHECK/)
  assert.throws(() => db.prepare('UPDATE catalog_card_families SET segments = 1.5').run(), /CHECK/)
  assert.throws(() => db.prepare("INSERT INTO catalog_card_dirty (family_key, claim) VALUES ('d', 'x')").run(), /CHECK/)
  assert.throws(() => db.prepare("UPDATE catalog_card_segments SET rows_n = 'one'").run(), /CHECK/)
  db.prepare("INSERT INTO catalog_card_dirty (family_key) VALUES ('d')").run()
  assert.throws(() => db.prepare("INSERT INTO catalog_card_dirty (family_key) VALUES ('d')").run(), /UNIQUE/)
  assert.equal(db.prepare("SELECT claim FROM catalog_card_dirty WHERE family_key = 'd'").get().claim, 0)
  db.prepare("UPDATE catalog_card_families SET family_name = NULL, price_max = 12.5 WHERE family_key = 'a'").run()
  const row = db.prepare("SELECT family_name, typeof(price_max) t, price_max FROM catalog_card_families WHERE family_key = 'a'").get()
  assert.deepEqual([row.family_name, row.t, row.price_max], [null, 'real', 12.5], 'no affinity: NULL stays NULL and a real stays a real')
})

check('the key columns of a stored row are immutable (the count tables follow inserts and deletes only): an UPDATE naming one aborts, an UPDATE of a value column and the store\'s own statements pass', () => {
  const db = chain(true)
  family(db, 'a', 'a', '0b', '0x'); segment(db, 'k', 'alpha', 'n')
  for (const column of ['family_key', 'brand_norm', 'category_norm', 'name_key', 'initial']) {
    assert.throws(() => db.prepare(`UPDATE catalog_card_segments SET ${column} = ${column}`).run(), /immutable/, `segments.${column}`)
  }
  assert.throws(() => db.prepare("UPDATE catalog_card_families SET family_key = family_key").run(), /immutable/, 'families.family_key')
  db.prepare("UPDATE catalog_card_segments SET price_max = 2, rows_n = 2, promo = 1, family_name = 'x'").run()
  db.prepare("INSERT INTO catalog_card_segments (family_key, brand_norm, category_norm, name_key, initial, family_name, price_max, rows_n) VALUES ('k', 'alpha', 'c', 'n', 'A', 'y', 1, 1) ON CONFLICT (family_key, brand_norm, category_norm, name_key) DO UPDATE SET family_name = excluded.family_name, price_max = excluded.price_max, rows_n = excluded.rows_n, promo = excluded.promo").run()
  db.prepare("INSERT INTO catalog_card_families (family_key, family_name, brand_sort, category_sort, price_max, segments) VALUES ('a', 'a', '0c', '0x', 1, 1) ON CONFLICT (family_key) DO UPDATE SET brand_sort = excluded.brand_sort, category_sort = excluded.category_sort, segments = excluded.segments").run()
  assert.deepEqual(groups(db), ['brand/0c=1', 'category/0x=1'], 'the upsert the store uses moves the group count')
  assert.deepEqual(rail(db), ['A=1'])
})

check('INSERT OR REPLACE would corrupt the count tables (recursive triggers are off, so the replaced row\'s delete trigger never runs): no statement of src names a catalog_card table with it', () => {
  const db = chain(true)
  family(db, 'a', 'a', '0b', '0x')
  db.exec("INSERT OR REPLACE INTO catalog_card_families (family_key, family_name, brand_sort, category_sort, price_max, segments) VALUES ('a', 'a', '0c', '0x', 1, 1)")
  assert.deepEqual(groups(db), ['brand/0b=1', 'brand/0c=1', 'category/0x=2'], 'the hazard: the old brand group stays counted and the category group counts the family twice')
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []))
  const users = walk(path.join(__dirname, '..', 'src')).filter((file) => fs.readFileSync(file, 'utf8').includes('catalog_card_'))
  assert.ok(users.length >= 1, 'the sweep finds the store module')
  for (const file of users) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /(OR\s+REPLACE|REPLACE\s+INTO)\s+(INTO\s+)?catalog_card_/i, `${path.basename(file)} must not replace rows of a catalog_card table`)
})

check('the tables are derived data: none is a BACKUP_TABLES entry (a restore rotates the epoch and the fill rebuilds them)', () => {
  const backup = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'backup.ts'), 'utf8')
  const list = backup.slice(backup.indexOf('export const BACKUP_TABLES'))
  for (const table of Object.keys(TABLES)) assert.equal(list.includes(`'${table}'`), false, table)
})

console.log(`${passed} checks passed`)
