'use strict'
// Pins migration 0333 (the five sales_day_* tables) on the REAL migration chain:
//   - the file is LF-only, numbered 0333 once, keeps rowid on every table, runs no ANALYZE, changes no data, and carries PRE / POST / RECOVERY notes;
//   - it adds exactly five tables and five indexes and touches nothing else (schema before and after, apart from them, is identical);
//   - every integer column refuses a text or a fraction by a CHECK of the database itself (not STRICT tables); the reconcile's compound read stays within D1's 5 terms;
//   - every table's columns are exactly lib/salesDailyRows.ts SALES_DAILY_ROW_COLUMNS in order (plus id), so the commit's insert shape fits; types as the rows carry them;
//   - the unique keys refuse a duplicate day row, and the production insert shape (one JSON parameter, json_extract) writes a built day into the real tables;
//   - the tables are derived data: none is in BACKUP_TABLES.
// Mutation hook: MIGRATION_0333_SOURCE points at another copy of the file.
// Run (from cloudflare/): node scripts/test-migration-0333-sales-day-rows-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { createLoader, SRC } = require('./harness/sales-daily-load.cjs')

const directory = path.join(__dirname, '..', 'migrations')
const migration = '0333_sales_day_rows.sql'
const sql = fs.readFileSync(process.env.MIGRATION_0333_SOURCE || path.join(directory, migration), 'utf8')
const files = fs.readdirSync(directory).filter((f) => f.endsWith('.sql') && f < migration).sort()
const chain = (withMigration) => {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false })
  for (const f of files) db.exec(fs.readFileSync(path.join(directory, f), 'utf8'))
  if (withMigration) db.exec(sql)
  return db
}
const loader = createLoader(new Map([[path.normalize(path.join(SRC, 'lib/db.ts')), { getDb: () => { throw new Error('no database') } }]]))
const R = loader.src('lib/salesDailyRows.ts')
const P = loader.src('lib/salesDailyPayload.ts')

const TABLES = { money: 'sales_day_money', group: 'sales_day_group', product: 'sales_day_product', rem: 'sales_day_remainder', dayrow: 'sales_day_row' }
const INDEXES = { sd_money_day: ['sales_day_money', 1, ['business_date', 'branch_key']], sd_group_day: ['sales_day_group', 1, ['dim', 'business_date', 'branch_key', 'gkey']], sd_product_day: ['sales_day_product', 1, ['business_date', 'branch_key', 'pkey']], sd_rem_day: ['sales_day_remainder', 0, ['business_date']], sd_dayrow_day: ['sales_day_row', 1, ['business_date', 'branch_key']] }
const objects = (db) => db.prepare("SELECT type,name FROM sqlite_master WHERE name NOT LIKE 'sqlite_autoindex%' ORDER BY name").all().map((r) => `${r.type}:${r.name}`)
let passed = 0
const check = (name, run) => { run(); passed += 1; console.log(`PASS ${name}`) }
const code = sql.replace(/^--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean)

check('the file is LF-only, numbered 0333 once, keeps rowid, runs no ANALYZE, changes no data, and carries PRE / POST / RECOVERY notes', () => {
  assert.equal(sql.includes('\r'), false)
  assert.equal(/WITHOUT\s+ROWID/i.test(code.join(';')), false)
  assert.equal(/\bANALYZE\b|PRAGMA\s+optimize/i.test(code.join(';')), false, 'no ANALYZE / PRAGMA optimize on production')
  assert.equal(code.some((statement) => !/^CREATE (UNIQUE )?(TABLE|INDEX) /.test(statement)), false, 'only CREATE TABLE / CREATE INDEX: no INSERT, UPDATE, DELETE, DROP or trigger')
  assert.match(sql, /^-- PRE:/m); assert.match(sql, /^-- POST:/m); assert.match(sql, /^-- RECOVERY:/m)
  assert.deepEqual(fs.readdirSync(directory).filter((f) => f.startsWith('0333_')), [migration])
})

check('it adds exactly the five tables and the five named indexes and nothing else; the chain before it holds none of them', () => {
  const before = chain(false), after = chain(true)
  const b = new Set(objects(before))
  const added = objects(after).filter((o) => !b.has(o))
  assert.deepEqual([...added].sort(), [...Object.values(TABLES).map((t) => `table:${t}`), ...Object.keys(INDEXES).map((i) => `index:${i}`)].sort())
  assert.equal(code.filter((s) => s.startsWith('CREATE TABLE')).length, 5)
  assert.equal(code.filter((s) => /^CREATE (UNIQUE )?INDEX /.test(s)).length, 5)
})

check('every table has id INTEGER PRIMARY KEY (rowid) and exactly the columns the row builder emits, in order, with the types the rows carry', () => {
  const db = chain(true)
  for (const [kind, table] of Object.entries(TABLES)) {
    const info = db.prepare(`PRAGMA table_info(${table})`).all()
    assert.deepEqual(info.map((c) => c.name), ['id', ...R.SALES_DAILY_ROW_COLUMNS[kind]], table)
    assert.equal(info[0].pk, 1)
    assert.equal(info[0].type, 'INTEGER')
    const text = ['business_date', 'gkey', 'pkey', 'skey', 'field', 'rx', 'n0k', 'nlk']
    for (const c of info.slice(1)) {
      const want = text.includes(c.name) ? 'TEXT' : kind === 'dayrow' && !['branch_key', 'cost_complete'].includes(c.name) ? 'REAL' : 'INTEGER'
      assert.equal(c.type, want, `${table}.${c.name}`)
    }
    assert.equal(db.prepare(`SELECT 1 FROM sqlite_master WHERE name = ? AND sql LIKE '%WITHOUT ROWID%'`).get(table), undefined)
  }
})

check('the indexes are the named ones, unique where the day row identity is unique, in the order the readers lead with', () => {
  const db = chain(true)
  for (const [name, [table, unique, columns]] of Object.entries(INDEXES)) {
    const list = db.prepare(`PRAGMA index_list(${table})`).all().find((i) => i.name === name)
    assert.ok(list, name)
    assert.equal(list.unique, unique, name)
    assert.deepEqual(db.prepare(`PRAGMA index_info(${name})`).all().map((c) => c.name), columns, name)
  }
})

const A = loader.src('lib/salesAnalytics.ts')
const money = Object.fromEntries(A.REPORT_EXACT_KEYS.map((key) => [key, key === 'gross' ? '5/3' : '0']))
const counts = Object.fromEntries(P.COUNT_KEYS.map((key) => [key, 0]))
const full = { t: 1, r: '5/3', g: '0', sd: '0', md: '0', rf: '0' }
const day = { v: 1, branches: { 1: { bucket: { money, counts: { ...counts, tx: 2 } }, rows: 2, legacy: 0, psc: 1, pay: { Cash: { ...full, s: [9, null] } }, br: {}, hr: {}, cu: {}, pr: { 'id:7': { id: 7, n0: [3, 'Soap'], nl: [9, 'Soap'], u: 2, m: 0, sc: 1, q: '2', ls: '5/3', c: '1' } } } } }

check('the production insert shape writes a built day into the real tables, and the unique keys refuse a second copy of a day row', () => {
  const db = chain(true)
  const rows = R.salesDailyRowsFromPayload('2026-11-01', day)
  for (const kind of Object.keys(TABLES)) {
    const columns = R.SALES_DAILY_ROW_COLUMNS[kind]
    if (!rows[kind].length) continue
    db.prepare(`INSERT INTO ${TABLES[kind]} (${columns.join(', ')}) SELECT ${columns.map((_, i) => `json_extract(value, '$[${i}]')`).join(', ')} FROM json_each(?)`).run(JSON.stringify(rows[kind]))
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${TABLES[kind]}`).get().n, rows[kind].length, kind)
  }
  assert.ok(rows.money.length === 1 && rows.group.length === 1 && rows.product.length === 1 && rows.rem.length > 0 && rows.dayrow.length === 2)
  const money = rows.money[0]
  assert.throws(() => db.prepare(`INSERT INTO sales_day_money (${R.SALES_DAILY_ROW_COLUMNS.money.join(', ')}) SELECT ${R.SALES_DAILY_ROW_COLUMNS.money.map((_, i) => `json_extract(value, '$[${i}]')`).join(', ')} FROM json_each(?)`).run(JSON.stringify([money])), /UNIQUE/)
  assert.ok(P.STORED_DIMENSIONS.length === 4)
})

check('the tables are derived data: none is a BACKUP_TABLES entry (a restore rotates the epoch and the cron rebuilds them)', () => {
  const backup = fs.readFileSync(path.join(SRC, 'lib/backup.ts'), 'utf8')
  const list = backup.slice(backup.indexOf('export const BACKUP_TABLES'))
  for (const table of Object.values(TABLES)) assert.equal(list.includes(`'${table}'`), false, table)
})

check('every integer column refuses a text and a fraction by its own CHECK, and the valid row of every kind is accepted', () => {
  const rows = R.salesDailyRowsFromPayload('2026-11-01', day)
  let refused = 0
  const db = chain(true)
  for (const [kind, table] of Object.entries(TABLES)) {
    const columns = R.SALES_DAILY_ROW_COLUMNS[kind]
    const types = Object.fromEntries(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => [c.name, c.type]))
    const insert = (values) => db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...values)
    insert(rows[kind][0])
    db.exec(`DELETE FROM ${table}`)
    columns.forEach((name, index) => {
      if (types[name] !== 'INTEGER') return
      for (const bad of ['abc', 1.5]) {
        const values = rows[kind][0].slice(); values[index] = bad
        assert.throws(() => insert(values), new RegExp(`CHECK constraint failed: .*\\b${name}\\b`), `${table}.${name} must refuse ${bad}`)
        refused += 1
      }
    })
  }
  assert.equal(refused, 2 * (44 + 11 + 9 + 4 + 2), 'every integer column was probed with a text and a fraction')
})

check('the reconcile compound read has at most 5 terms (D1 refuses more) and a sixth term would be caught', () => {
  const store = loader.src('lib/salesDailyRowStore.ts')
  const terms = (statement) => statement.split(' UNION ALL ').length
  assert.equal(terms(store.salesDailyStoredRowsStatement('2026-11-01').sql), Object.keys(store.SALES_DAY_ROW_TABLES).length)
  assert.ok(terms(store.salesDailyStoredRowsStatement('2026-11-01').sql) <= 5)
  assert.equal(terms(['a', 'b', 'c', 'd', 'e', 'f'].join(' UNION ALL ')) <= 5, false, 'positive control: six terms exceed the cap')
})

console.log(`${passed} migration 0333 checks passed`)
