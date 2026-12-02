'use strict'
// Pins migration 0327 (idx_product_batches_invoice_groups) on the REAL migration chain:
//   - the file is LF-only, numbered 0327 once, keeps rowid, runs no ANALYZE, and is exactly one single-line CREATE INDEX IF NOT EXISTS statement;
//   - it adds exactly the one index, changes no row, and a second run is harmless;
//   - the index columns are the report's grouping columns in the report's GROUP BY order (compared with the Worker's own text in routes/contacts.ts);
//   - PLAN: the lot grouping (the g step, built from the Worker's own lot filter) reads the index and has no temporary B-tree for its GROUP BY, for no window,
//     a start day and a start-and-end window; before the migration the hint is refused and the unhinted grouping sorts in a temporary B-tree (the control);
//   - EXACT: the grouping returns the same groups and totals with the index, with NOT INDEXED, and on the chain before the migration, on lots that differ in
//     one grouping column each, NULL columns, a second branch on the same day, lots outside the window and lots the filter removes.
//
// Mutation hook: MIGRATION_0327_SOURCE points at another copy of the file.
// Run (from cloudflare/): node scripts/test-migration-0327-stock-in-invoice-group-index-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

const directory = path.join(__dirname, '../migrations')
const migration = '0327_stock_in_invoice_group_index.sql'
const sql = fs.readFileSync(process.env.MIGRATION_0327_SOURCE || path.join(directory, migration), 'utf8')
const source = fs.readFileSync(path.join(__dirname, '../src/routes/contacts.ts'), 'utf8')
const files = fs.readdirSync(directory).filter((f) => f.endsWith('.sql') && f < migration).sort()
const chain = (withMigration) => {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false })
  for (const f of files) db.exec(fs.readFileSync(path.join(directory, f), 'utf8'))
  if (withMigration) db.exec(sql)
  return db
}
const objects = (db) => db.prepare("SELECT type,name FROM sqlite_master WHERE name NOT LIKE 'sqlite_autoindex%' ORDER BY name").all().map((r) => `${r.type}:${r.name}`)
const plan = (db, statement, params) => db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all(params).map((r) => r.detail).join(' | ')
let passed = 0
const check = (name, run) => { run(); passed += 1; console.log(`PASS ${name}`) }

const INDEX = 'idx_product_batches_invoice_groups'
const COLUMNS = ['received_at', 'supplier_id', 'supplier_name', 'received_branch_id', 'received_branch_name']
const code = sql.replace(/^--.*$/gm, '').split(';').map((s) => s.trim()).filter(Boolean)
const filterMatch = /const STOCK_IN_LOT_FILTER = `([^`]*)`/.exec(source)
assert.ok(filterMatch, 'the Worker defines STOCK_IN_LOT_FILTER as one plain template')
const LOT_FILTER = filterMatch[1]

check('the file is LF-only, numbered 0327 once, keeps rowid, runs no ANALYZE, and carries PRE / POST / RECOVERY notes', () => {
  assert.equal(sql.includes('\r'), false)
  assert.equal(/WITHOUT\s+ROWID/i.test(code.join(';')), false)
  assert.equal(/\bANALYZE\b|PRAGMA\s+optimize/i.test(code.join(';')), false, 'no ANALYZE / PRAGMA optimize on production')
  assert.match(sql, /^-- PRE:/m); assert.match(sql, /^-- POST:/m); assert.match(sql, /^-- RECOVERY:/m)
  assert.deepEqual(fs.readdirSync(directory).filter((f) => f.startsWith('0327_')), [migration])
})

check('it is exactly one single-line CREATE INDEX IF NOT EXISTS statement and nothing else executable', () => {
  assert.deepEqual(code, [`CREATE INDEX IF NOT EXISTS ${INDEX} ON product_batches (${COLUMNS.join(', ')})`])
})

let seq = 0
const lot = (db, receivedAt, supplierId, supplierName, branchId, branchName, extra = {}) => {
  seq += 1
  const row = { batch_key: `k${seq}`, received_quantity: 3, received_cost_usd: 6, unit_cost_usd: 2, payment_status: null, ...extra }
  db.prepare('INSERT INTO product_batches(variant_product_id,batch_key,received_at,is_active,supplier_id,supplier_name,received_branch_id,received_branch_name,received_quantity,received_cost_usd,unit_cost_usd,payment_status) VALUES(?,?,?,1,?,?,?,?,?,?,?,?)')
    .run(910000 + seq, row.batch_key, receivedAt, supplierId, supplierName, branchId, branchName, row.received_quantity, row.received_cost_usd, row.unit_cost_usd, row.payment_status)
}
const seed = (db) => {
  for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('product_batches','products')").all()) db.exec(`DROP TRIGGER "${t.name}"`)
  seq = 0
  lot(db, '2026-11-03', 7, 'Acme', 1, 'Shop'); lot(db, '2026-11-03', 7, 'Acme', 1, 'Shop'); lot(db, '2026-11-03', 7, 'Acme', 2, 'Warehouse')
  lot(db, '2026-11-03', 7, 'Acme Co', 1, 'Shop'); lot(db, '2026-11-03', 8, 'Acme', 1, 'Shop'); lot(db, '2026-11-04', 7, 'Acme', 1, 'Shop')
  lot(db, '2026-11-03', null, 'Acme', 1, 'Shop'); lot(db, '2026-11-03', null, null, 1, 'Shop'); lot(db, '2026-11-03', 7, 'Acme', null, null)
  lot(db, '2026-11-03', 7, 'Acme', 1, 'Shop Renamed', { payment_status: 'credit' })
  lot(db, '2026-10-01', 7, 'Acme', 1, 'Shop'); lot(db, '2026-12-05', 7, 'Acme', 1, 'Shop'); lot(db, '', 7, 'Acme', 1, 'Shop')
  lot(db, '2026-11-03', 7, 'Acme', 1, 'Shop', { received_quantity: null, received_cost_usd: null })
  lot(db, '2026-11-03', 7, 'Acme', 1, 'Shop', { received_quantity: 0, received_cost_usd: 0 })
  lot(db, '2026-11-03', null, '', null, null, { batch_key: 'import:x', received_quantity: null, received_cost_usd: null, unit_cost_usd: null })
  for (let i = 0; i < 60; i++) lot(db, `2026-11-${String(1 + (i % 27)).padStart(2, '0')}`, 30 + (i % 5), `S${i % 3}`, 1 + (i % 2), `B${i % 2}`)
}

check('it applies on the full chain, adds exactly the one index, changes no row, and re-applying is harmless', () => {
  const db = chain(false); seed(db)
  const before = objects(db), rows = JSON.stringify(db.prepare('SELECT * FROM product_batches ORDER BY id').all())
  db.exec(sql)
  assert.deepEqual(objects(db).filter((o) => !before.includes(o)), [`index:${INDEX}`])
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM product_batches ORDER BY id').all()), rows)
  db.exec(sql)
  assert.equal(objects(db).length, before.length + 1)
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
})

check('the index is plain, holds the five grouping columns in order, and the Worker groups by exactly that order with the index named', () => {
  const db = chain(true)
  assert.doesNotMatch(db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(INDEX).sql, /\bWHERE\b/i)
  assert.deepEqual(db.prepare(`SELECT name FROM pragma_index_xinfo('${INDEX}') WHERE key=1 ORDER BY seqno`).all().map((c) => c.name), COLUMNS)
  assert.ok(source.includes(`FROM product_batches pb INDEXED BY ${INDEX}`))
  assert.equal(source.split(`INDEXED BY ${INDEX}`).length - 1, 1, 'named once')
  assert.ok(source.includes(`GROUP BY ${COLUMNS.map((c) => `pb.${c}`).join(', ')}`), 'the GROUP BY lists the same columns in the same order')
})

const grouping = (hint, window) => `SELECT pb.received_at AS received_at, pb.supplier_id AS supplier_id, pb.supplier_name AS supplier_name,
    pb.received_branch_id AS received_branch_id, pb.received_branch_name AS received_branch_name,
    COUNT(*) AS line_count, SUM(CASE WHEN pb.received_quantity IS NOT NULL THEN pb.received_quantity ELSE 0 END) AS units_received,
    SUM(CASE WHEN pb.received_quantity IS NULL THEN 1 ELSE 0 END) AS lines_without_qty, SUM(COALESCE(pb.received_cost_usd, 0)) AS cost_usd,
    SUM(CASE WHEN pb.received_cost_usd IS NULL THEN 1 ELSE 0 END) AS lines_without_cost, SUM(CASE WHEN pb.payment_status = 'credit' THEN 1 ELSE 0 END) AS credit_lines
  FROM product_batches pb ${hint}
  WHERE ${[LOT_FILTER, ...window.conditions].join(' AND ')}
  GROUP BY pb.received_at, pb.supplier_id, pb.supplier_name, pb.received_branch_id, pb.received_branch_name`
const WINDOWS = {
  'no window': { conditions: [], params: {} },
  'a start day': { conditions: ['pb.received_at >= @from'], params: { from: '2026-11-03' } },
  'a start and an end day': { conditions: ['pb.received_at >= @from', "pb.received_at <> '' AND pb.received_at <= @to || char(1114111) AND substr(pb.received_at, 1, 10) <= @to"], params: { from: '2026-11-03', to: '2026-11-04' } },
}
const run = (db, statement, params) => { const prepared = db.prepare(statement); prepared.setAllowUnknownNamedParameters(true); return prepared.all(params).map((r) => ({ ...r })) }
const ordered = (rows) => JSON.stringify([...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))

check('PLAN: with the index the grouping reads it with no temporary B-tree in every window; before the migration the hint is refused and the grouping sorts (control)', () => {
  const after = chain(true), control = chain(false)
  for (const [name, window] of Object.entries(WINDOWS)) {
    const p = plan(after, grouping(`INDEXED BY ${INDEX}`, window), window.params)
    assert.match(p, new RegExp(`(SCAN|SEARCH) pb USING (COVERING )?INDEX ${INDEX}`), `${name}: ${p}`)
    assert.doesNotMatch(p, /TEMP B-TREE/, `${name}: no temporary B-tree: ${p}`)
    assert.throws(() => plan(control, grouping(`INDEXED BY ${INDEX}`, window), window.params), /no such index/)
    assert.match(plan(control, grouping('', window), window.params), /USE TEMP B-TREE FOR GROUP BY/, `${name}: the control sorts`)
  }
})

check('EXACT: the grouping returns the same groups and totals with the index, with NOT INDEXED, and on the chain before the migration, in every window', () => {
  const after = chain(true), control = chain(false)
  seed(after); seed(control)
  for (const [name, window] of Object.entries(WINDOWS)) {
    const original = run(control, grouping('', window), window.params)
    assert.ok(original.length >= 5, `${name}: the fixture forms several groups`)
    assert.equal(ordered(run(after, grouping(`INDEXED BY ${INDEX}`, window), window.params)), ordered(original), `${name}: with the index`)
    assert.equal(ordered(run(after, grouping('NOT INDEXED', window), window.params)), ordered(original), `${name}: NOT INDEXED`)
  }
  const all = run(after, grouping(`INDEXED BY ${INDEX}`, WINDOWS['no window']), {})
  const shop = all.filter((g) => g.received_at === '2026-11-03' && g.supplier_id === 7 && g.supplier_name === 'Acme' && g.received_branch_id === 1 && g.received_branch_name === 'Shop')
  assert.equal(shop.length, 1, 'one group for Shop, 2026-11-03, supplier 7')
  assert.equal(shop[0].line_count, 3, 'two plain lots and the lot without quantity; the zero-quantity lot is filtered out')
  assert.equal(shop[0].lines_without_qty, 1)
  assert.equal(all.some((g) => g.received_at === '2026-11-03' && g.supplier_name === '' && g.received_branch_id === null), false, 'the untouched import lot the filter removes forms no group')
  assert.ok(all.some((g) => g.received_branch_name === 'Shop Renamed' && g.credit_lines === 1), 'a renamed branch is its own group and keeps its credit count')
})

console.log(`${passed} migration 0327 checks passed`)
