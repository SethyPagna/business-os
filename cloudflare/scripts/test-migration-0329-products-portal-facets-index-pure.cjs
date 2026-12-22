'use strict'
// Pins migration 0329 (idx_products_portal_brands / _categories / _letters) on the REAL migration chain:
//   - the file is LF-only, numbered 0329 once, keeps rowid, runs no ANALYZE, carries PRE / POST / RECOVERY notes and is exactly three single-line CREATE INDEX IF NOT EXISTS statements;
//   - it adds exactly those indexes, changes no row, and a second run is harmless;
//   - the Worker names each index once, in the statement that groups by its expression, with the same partial WHERE text;
//   - PLAN: each of the three statements of routes/portal.ts (brand list, category list, brand letters) reads its index and needs no temporary B-tree for the grouping; before the migration the hint is refused;
//   - EXACT: each statement returns the same rows with the index, with NOT INDEXED and on the chain before the migration, on a catalogue with a brand spelled three ways, a blank and a NULL brand,
//     an inactive product, a name group of several rows, a blank name key, Khmer text, and both stock modes of the visible filter;
//   - MUTANTS: each deliberate breakage of the migration (a dropped trim, a dropped partial WHERE term, a changed expression, a lost column) turns a check above red.
// Run (from cloudflare/): node scripts/test-migration-0329-products-portal-facets-index-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

const directory = path.join(__dirname, '../migrations')
const migration = '0329_products_portal_facets_index.sql'
const realSql = fs.readFileSync(path.join(directory, migration), 'utf8')
const source = fs.readFileSync(path.join(__dirname, '../src/routes/portal.ts'), 'utf8').replace(/\r\n/g, '\n')
const files = fs.readdirSync(directory).filter((f) => f.endsWith('.sql') && f < migration).sort()
const chain = (sql) => {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false })
  for (const f of files) db.exec(fs.readFileSync(path.join(directory, f), 'utf8'))
  if (sql) db.exec(sql)
  return db
}
const objects = (db) => db.prepare("SELECT type,name FROM sqlite_master WHERE name NOT LIKE 'sqlite_autoindex%' ORDER BY name").all().map((r) => `${r.type}:${r.name}`)
const plan = (db, statement) => db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all().map((r) => r.detail).join(' | ')
const rows = (db, statement) => JSON.stringify(db.prepare(statement).all().map((r) => ({ ...r })))

const INDEXES = ['idx_products_portal_brands', 'idx_products_portal_categories', 'idx_products_portal_letters']
const EXPECTED_STATEMENTS = [
  "CREATE INDEX IF NOT EXISTS idx_products_portal_brands ON products (lower(trim(brand)), trim(brand)) WHERE is_active = 1 AND trim(COALESCE(brand, '')) <> ''",
  "CREATE INDEX IF NOT EXISTS idx_products_portal_categories ON products (lower(trim(category)), trim(category)) WHERE is_active = 1 AND trim(COALESCE(category, '')) <> ''",
  "CREATE INDEX IF NOT EXISTS idx_products_portal_letters ON products (upper(substr(trim(brand), 1, 1)), COALESCE(NULLIF(name_key, ''), CAST(id AS TEXT))) WHERE is_active = 1 AND trim(COALESCE(brand, '')) <> ''",
]
const statementsOf = (sql) => sql.replace(/^--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean)

// The three statements as routes/portal.ts spells them (the visible filter filled in), read from the source so the test follows the code.
function portalStatement(selectPattern, indexName) {
  const found = new RegExp(`${selectPattern}\\s+FROM products p INDEXED BY ${indexName}\\s+WHERE \\$\\{visibleFilter\\}[^\`]*`).exec(source)
  assert.ok(found, `routes/portal.ts names ${indexName} in its statement`)
  assert.equal(source.split(`INDEXED BY ${indexName}`).length - 1, 1, `${indexName} is named exactly once`)
  return found[0]
}
const STATEMENTS = {
  brands: portalStatement('SELECT MIN\\(trim\\(p\\.brand\\)\\) AS name', 'idx_products_portal_brands'),
  categories: portalStatement('SELECT MIN\\(trim\\(p\\.category\\)\\) AS name', 'idx_products_portal_categories'),
  letters: portalStatement("SELECT upper\\(substr\\(trim\\(p\\.brand\\), 1, 1\\)\\) AS value,\\s+COUNT\\(DISTINCT COALESCE\\(NULLIF\\(p\\.name_key, ''\\), CAST\\(p\\.id AS TEXT\\)\\)\\) AS count", 'idx_products_portal_letters'),
}
const VISIBLE = { show: 'p.is_active = 1', hide: 'p.is_active = 1 AND COALESCE(p.stock_quantity, 0) > 0' }
const spelled = (key, mode, hint = true) => {
  const text = STATEMENTS[key].replace('${visibleFilter}', VISIBLE[mode])
  return hint ? text : text.replace(/ INDEXED BY \w+/, ' NOT INDEXED')
}
const withoutHint = (key, mode) => STATEMENTS[key].replace('${visibleFilter}', VISIBLE[mode]).replace(/ INDEXED BY \w+/, '')
const KEY_OF = { brands: INDEXES[0], categories: INDEXES[1], letters: INDEXES[2] }

const seed = (db) => {
  for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='products'").all()) db.exec(`DROP TRIGGER "${t.name}"`)
  const add = db.prepare('INSERT INTO products (id,name,brand,category,name_key,is_active,stock_quantity) VALUES (?,?,?,?,?,?,?)')
  const khmer = String.fromCodePoint(0x1780, 0x17d2, 0x179a, 0x17c2, 0x1798)
  add.run(1, 'Serum A', 'GlowCo', 'Face', 'serum a', 1, 5)
  add.run(2, 'Serum A', 'glowco ', 'Face', 'serum a', 1, 0)
  add.run(3, 'Serum A', ' GLOWCO', 'face', 'serum a', 1, 7)
  add.run(4, 'Serum B', 'Glowco', 'Lip', 'serum b', 1, 3)
  add.run(5, 'Cream', 'Other', 'Face', 'cream', 1, 4)
  add.run(6, 'Cream', 'Other', 'Face', 'cream', 0, 4)
  add.run(7, 'Retired', 'Retired Brand', 'Retired Cat', 'retired', 0, 0)
  add.run(8, 'No Brand', '', 'Face', 'no brand', 1, 2)
  add.run(9, 'Null Brand', null, null, 'null brand', 1, 2)
  add.run(10, 'Blank Key', 'Zed', '  ', '', 1, 1)
  add.run(11, 'Blank Key', 'Zed', 'Lip', '', 1, 1)
  add.run(12, `${khmer} Mist`, khmer, khmer, `${khmer} mist`.toLowerCase(), 1, 6)
  add.run(13, 'Space Brand', '   ', 'Face', 'space brand', 1, 1)
  add.run(14, 'Accent', 'Éclair', 'Face', 'accent', 1, 2)
  add.run(15, 'Accent', 'éclair', 'Face', 'accent', 1, 2)
}

// Everything the migration claims, run against one candidate text. Throws on the first claim that fails.
function verify(sql) {
  const code = statementsOf(sql)
  assert.equal(sql.includes('\r'), false)
  assert.equal(/WITHOUT\s+ROWID/i.test(code.join(';')), false)
  assert.equal(/\bANALYZE\b|PRAGMA\s+optimize/i.test(code.join(';')), false, 'no ANALYZE / PRAGMA optimize on production')
  assert.match(sql, /^-- PRE:/m); assert.match(sql, /^-- POST:/m); assert.match(sql, /^-- RECOVERY:/m)
  assert.match(sql, /^-- Deploy order: apply this migration BEFORE the Worker ships/m, 'the header states the deploy order')
  assert.match(sql, /^-- RECOVERY:.*Roll the Worker back FIRST/m, 'the recovery note rolls the Worker back before dropping')
  assert.equal(/Rollback-safe|runs without them/.test(sql), false, 'the header does not claim the new Worker runs without the indexes')
  assert.deepEqual(code, EXPECTED_STATEMENTS, 'exactly the three indexes, spelled as the statements of routes/portal.ts need them (the second column of the first two is what makes them covering)')
  for (const [i, name] of INDEXES.entries()) assert.match(code[i], new RegExp(`^CREATE INDEX IF NOT EXISTS ${name} ON products \\(`), `statement ${i + 1} creates ${name}`)

  const control = chain(null), after = chain(sql)
  seed(control); seed(after)
  const before = objects(control)
  assert.deepEqual(objects(after).filter((o) => !before.includes(o)), INDEXES.map((n) => `index:${n}`))
  const data = rows(after, 'SELECT * FROM products ORDER BY id')
  after.exec(sql)
  assert.equal(rows(after, 'SELECT * FROM products ORDER BY id'), data)
  assert.equal(objects(after).length, before.length + 3)
  assert.equal(after.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')

  for (const key of Object.keys(STATEMENTS)) {
    const index = KEY_OF[key]
    const entry = after.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(index)
    assert.ok(/\bWHERE\s+is_active = 1 AND trim\(COALESCE\((brand|category), ''\)\) <> ''\s*$/i.test(entry.sql), `${index} is partial on active products with the field filled`)
    for (const mode of ['show', 'hide']) {
      const hinted = spelled(key, mode)
      const reference = rows(control, withoutHint(key, mode))
      assert.ok(JSON.parse(reference).length > 0, `${key}/${mode}: the fixture answers something`)
      assert.equal(rows(after, hinted), reference, `${key}/${mode}: the index gives the old answer`)
      assert.equal(rows(after, spelled(key, mode, false)), reference, `${key}/${mode}: NOT INDEXED gives the old answer`)
      assert.equal(rows(control, spelled(key, mode, false)), reference)
      assert.throws(() => plan(control, hinted), /no such index/, `${key}/${mode}: before the migration the hint is refused`)
    }
    const shown = plan(after, spelled(key, 'show'))
    assert.match(shown, new RegExp(`(SCAN|SEARCH) p USING (COVERING )?INDEX ${index}`), `${key}: reads ${index}`)
    assert.equal(/TEMP B-TREE FOR (GROUP BY|count\(DISTINCT\))/.test(shown), false, `${key}: grouped in index order, no temporary B-tree: ${shown}`)
  }
  assert.ok(JSON.parse(rows(after, spelled('brands', 'show'))).length >= 4, 'brand spellings fold to one name, blanks and NULLs stay out')
  return true
}

let passed = 0
const check = (name, run) => { run(); passed += 1; console.log(`PASS ${name}`) }

check('the real migration: shape, adds exactly three indexes, no row change, plans and answers match, hint refused before it', () => {
  assert.deepEqual(fs.readdirSync(directory).filter((f) => f.startsWith('0329_')), [migration])
  verify(realSql)
})

check('the brand list folds spellings and the letters count name groups, on the fixture (not vacuous)', () => {
  const db = chain(realSql); seed(db)
  const brands = JSON.parse(rows(db, spelled('brands', 'show'))).map((r) => r.name)
  assert.ok(brands.some((n) => n.toLowerCase() === 'glowco') && brands.filter((n) => n.toLowerCase() === 'glowco').length === 1)
  const letters = JSON.parse(rows(db, spelled('letters', 'show')))
  const g = letters.find((r) => r.value === 'G')
  assert.equal(g.count, 2, 'serum a and serum b: three spellings of one brand, three rows of one name group')
  assert.equal(letters.find((r) => r.value === 'Z').count, 2, 'two blank-key rows are two groups (keyed by id)')
})

const MUTANTS = {
  'brands: trim dropped from the first key': (s) => s.replace('(lower(trim(brand)), trim(brand))', '(lower(brand), trim(brand))'),
  'brands: second column dropped': (s) => s.replace('(lower(trim(brand)), trim(brand))', '(lower(trim(brand)))'),
  'categories: partial term dropped': (s) => s.replace("WHERE is_active = 1 AND trim(COALESCE(category, '')) <> ''", 'WHERE is_active = 1'),
  'categories: all rows, not only active': (s) => s.replace("WHERE is_active = 1 AND trim(COALESCE(category, '')) <> ''", "WHERE trim(COALESCE(category, '')) <> ''"),
  'letters: fallback key dropped': (s) => s.replace("COALESCE(NULLIF(name_key, ''), CAST(id AS TEXT))", 'name_key'),
  'letters: upper became lower': (s) => s.replace('upper(substr(trim(brand), 1, 1))', 'lower(substr(trim(brand), 1, 1))'),
  'letters: order of the two columns swapped': (s) => s.replace("(upper(substr(trim(brand), 1, 1)), COALESCE(NULLIF(name_key, ''), CAST(id AS TEXT)))", "(COALESCE(NULLIF(name_key, ''), CAST(id AS TEXT)), upper(substr(trim(brand), 1, 1)))"),
  'one index missing': (s) => s.split('\n').filter((line) => !line.includes('idx_products_portal_categories ON')).join('\n'),
  'an ANALYZE appended': (s) => `${s}\nANALYZE;\n`,
  'CRLF line ends': (s) => s.replace(/\n/g, '\r\n'),
}
const survivors = []
for (const [label, mutate] of Object.entries(MUTANTS)) {
  const mutated = mutate(realSql)
  assert.notEqual(mutated, realSql, `mutant anchor missing: ${label}`)
  let red = false
  try { verify(mutated) } catch { red = true }
  console.log(`${red ? 'RED  ' : 'GREEN'} mutant: ${label}`)
  if (!red) survivors.push(label)
}
check('every mutant of the migration is caught', () => assert.deepEqual(survivors, []))

console.log(`${passed} migration 0329 checks passed`)
