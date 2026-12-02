'use strict'
// GET /api/suppliers/:id/purchases (F29 S4): the totals and the page now seek one supplier's lots through migration 0325's indexes instead of
// walking every lot. Proven on the REAL migration chain, with the SQL taken from routes/contacts.ts:
//   - OLD statements (frozen below, as shipped before 0325) and NEW statements return the same totals and the same page rows in the same order
//     for a supplier matched by id, one matched only by name, a renamed supplier, a lot one day outside the window, credit lines, a reverted lot, page 2
//   - the plan seeks both indexes (MULTI-INDEX OR) and never scans product_batches, with and without ANALYZE
//   - mutants (a dropped condition, a different name expression) are caught by the comparison or the plan check
// Run: node scripts/test-supplier-purchases-indexed-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const ts = require('typescript')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const dir = path.join(__dirname, '../migrations')
const MIGRATION = '0325_supplier_batch_indexes.sql'
const migrationSql = fs.readFileSync(path.join(dir, MIGRATION), 'utf8')
assert.equal(migrationSql.includes('\r'), false, 'the migration is LF-only')
assert.equal(/WITHOUT ROWID|ANALYZE/i.test(migrationSql.replace(/^--.*$/gm, '')), false)
const files = fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()
const chain = () => { const db = new DatabaseSync(':memory:'); for (const f of files) db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); return db }

const source = fs.readFileSync(path.join(__dirname, '../src/routes/contacts.ts'), 'utf8').replace(/\r\n/g, '\n')
const lotRemaining = (() => {
  const module = { exports: {} }
  new Function('exports', 'module', ts.transpileModule(fs.readFileSync(path.join(__dirname, '../src/lib/lotRemaining.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(module.exports, module)
  return module.exports
})()
const supplierWhere = source.match(/const supplierWhere = `(\([\s\S]*?\))`/)[1]
const totalsTemplate = source.match(/const totalsRow = await db\.prepare\(`([\s\S]*?)`\)\.get/)[1]
const pageTemplate = source.match(/const batches = await db\.prepare\(`([\s\S]*?)`\)\.all/)[1]
const fill = (template, where) => new Function('lotRemainingSql', 'purchasesWhere', `return \`${template}\``)(lotRemaining.lotRemainingSql, where)

const OLD_TOTALS = `SELECT COUNT(*) AS batches, COUNT(DISTINCT pb.variant_product_id) AS products,
  COALESCE(SUM(CASE WHEN pb.received_quantity IS NOT NULL THEN pb.received_quantity ELSE 0 END), 0) AS units_received,
  COALESCE(SUM(CASE WHEN pb.received_cost_usd IS NOT NULL THEN pb.received_cost_usd ELSE 0 END), 0) AS cost_usd,
  COALESCE(SUM(CASE WHEN pb.payment_status = 'credit' AND pb.received_cost_usd IS NOT NULL THEN pb.received_cost_usd ELSE 0 END), 0) AS credit_open_usd,
  SUM(CASE WHEN pb.payment_status = 'credit' THEN 1 ELSE 0 END) AS credit_batches,
  SUM(CASE WHEN pb.received_cost_usd IS NULL THEN 1 ELSE 0 END) AS batches_without_cost
  FROM product_batches pb WHERE WHERE_`
const OLD_PAGE = `SELECT pb.id, pb.batch_number, pb.lot_code, pb.received_at, pb.received_quantity,
  pb.unit_cost_usd, pb.received_cost_usd, pb.payment_status, pb.credit_due_date, pb.is_active,
  p.id AS product_id, p.name AS product_name, LOT_ AS remaining_quantity
  FROM product_batches pb JOIN products p ON p.id = pb.variant_product_id
  LEFT JOIN (SELECT batch_id, SUM(quantity) AS remaining_quantity FROM branch_batch_stock GROUP BY batch_id) bbs ON bbs.batch_id = pb.id
  WHERE WHERE_ ORDER BY pb.received_at DESC, pb.id DESC LIMIT @limit OFFSET @offset`
const rangeFor = (from, to) => {
  const day = "substr(COALESCE(pb.received_at, ''), 1, 10)"
  const parts = []
  if (from) parts.push(`${day} <> '' AND ${day} >= @from`)
  if (to) parts.push(`${day} <> '' AND ${day} <= @to`)
  return [supplierWhere, ...parts].join(' AND ')
}
const oldSql = where => ({ totals: OLD_TOTALS.replace('WHERE_', where), page: OLD_PAGE.replace('WHERE_', where).replace('LOT_', lotRemaining.lotRemainingSql('pb', 'bbs.remaining_quantity')) })
const newSql = where => ({ totals: fill(totalsTemplate, where), page: fill(pageTemplate, where) })

function run(db, sql, params) {
  const bind = statement => { const s = db.prepare(statement); s.setAllowUnknownNamedParameters(true); return s }
  const clean = row => JSON.parse(JSON.stringify(row))
  return { totals: clean(bind(sql.totals).get(params)), page: bind(sql.page).all(params).map(clean) }
}
function plan(db, statement, params) {
  const s = db.prepare(`EXPLAIN QUERY PLAN ${statement}`); s.setAllowUnknownNamedParameters(true)
  return s.all(params).map(row => row.detail)
}

function fixture(db, extraLots) { return seedStockFixture(db, () => fixtureRows(db, extraLots)) }
function fixtureRows(db, extraLots) {
  db.exec(`INSERT INTO suppliers(id, name) VALUES (1,'Acme Supply'),(2,'Beta Trading'),(3,'Renamed Now'),(4,''),(5,'Gamma')`)
  for (let i = 1; i <= 6; i += 1) db.exec(`INSERT INTO products(id, name, name_key, name_normalized, barcode, sku, stock_quantity, selling_price_usd, selling_price_khr, is_active) VALUES (${i}, 'P${i}', 'p${i}', 'p${i}', 'b${i}', 's${i}', 0, 1, 4000, 1)`)
  let id = 0
  const lot = (product, supplierId, supplierName, receivedAt, quantity, cost, status, branchQty) => {
    id += 1
    db.prepare(`INSERT INTO product_batches(id, variant_product_id, batch_key, lot_code, received_at, is_active, batch_number, supplier_id, supplier_name, received_quantity, received_cost_usd, unit_cost_usd, payment_status, credit_due_date)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, product, `k${id}`, `L${id}`, receivedAt, id, supplierId, supplierName, quantity, cost, cost == null ? null : 1, status, status === 'credit' ? '2026-12-31' : null)
    if (branchQty != null) db.prepare('INSERT INTO branch_batch_stock(batch_id, branch_id, quantity) VALUES (?, 1, ?)').run(id, branchQty)
  }
  lot(1, 1, 'Acme Supply', '2026-11-02', 10, 20, 'paid', 4)
  lot(2, 1, 'Acme Supply', '2026-11-03', 5, 10, 'credit', 0)
  lot(3, null, '  ACME supply ', '2026-11-02', 7, 14, 'credit', 7)
  lot(4, null, 'acme supply', '2026-10-31', 3, null, null, null)
  lot(5, null, 'Beta Trading', '2026-11-01', 8, 8, 'paid', 8)
  lot(1, 2, 'Beta Trading', '2026-11-04', 2, 4, 'paid', 2)
  lot(2, 3, 'Old Name', '2026-11-05', 6, 12, 'credit', 6)
  lot(3, null, 'old name', '2026-11-06', 1, 1, 'paid', 1)
  lot(4, null, 'Renamed Now', '2026-11-07', 9, 9, 'paid', 9)
  lot(5, 1, 'Acme Supply', '2026-11-04', 0, 0, 'paid', 0)
  lot(6, 1, 'Acme Supply', '2026-11-05', 0, 5, 'credit', 0)
  lot(6, 1, 'Acme Supply', null, 4, 8, 'paid', 4)
  lot(1, 1, 'Acme Supply', '2026-11-03', null, null, null, null)
  lot(2, null, null, '2026-11-02', 4, 4, 'paid', 4)
  lot(3, null, '', '2026-11-02', 4, 4, 'paid', 4)
  lot(4, 4, '', '2026-11-08', 4, 4, 'paid', 4)
  lot(5, 99, 'Acme Supply', '2026-11-09', 4, 4, 'paid', 4)
  for (let i = 0; i < extraLots; i += 1) lot(1 + (i % 6), 1 + (i % 40), `Supplier ${1 + (i % 40)}`, `2026-0${1 + (i % 9)}-1${i % 9}`, 5, 5, 'paid', 1)
}

const PARAMS = [
  { name: 'unbounded' },
  { from: '2026-11-02', name: 'from edge day' },
  { to: '2026-11-02', name: 'to edge day' },
  { from: '2026-11-03', to: '2026-11-05', name: 'window' },
  { from: '2026-11-08', to: '2026-11-08', name: 'single day' },
]

function compareAll(db, build) {
  let compared = 0
  for (const supplierId of [1, 2, 3, 4, 5, 6]) {
    const row = db.prepare('SELECT name FROM suppliers WHERE id = ?').get(supplierId)
    const name = String((row && row.name) || '').trim().toLowerCase()
    for (const range of PARAMS) {
      for (const [limit, offset] of [[50, 0], [2, 0], [2, 2], [1, 3]]) {
        const params = { id: supplierId, name, limit, offset }
        if (range.from) params.from = range.from
        if (range.to) params.to = range.to
        const where = rangeFor(range.from, range.to)
        assert.deepEqual(run(db, build(where), params), run(db, oldSql(where), params), `supplier ${supplierId} ${range.name} limit ${limit} offset ${offset}`)
        compared += 1
      }
    }
  }
  return compared
}

let passed = 0
const check = (name, fn) => { fn(); passed += 1; console.log(`PASS ${name}`) }

check('the migration adds exactly two indexes and changes no row', () => {
  const db = new DatabaseSync(':memory:')
  for (const f of files.filter(x => x < MIGRATION)) db.exec(fs.readFileSync(path.join(dir, f), 'utf8'))
  fixture(db, 0)
  const rows = () => JSON.stringify(db.prepare('SELECT * FROM product_batches ORDER BY id').all())
  const before = rows()
  const objects = () => db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all().map(r => r.name)
  const known = new Set(objects())
  db.exec(migrationSql)
  assert.equal(rows(), before)
  assert.deepEqual(objects().filter(n => !known.has(n)).sort(), ['idx_product_batches_supplier_name_key', 'idx_product_batches_supplier_received'])
  db.exec(migrationSql)
})

check('totals and page equal the shipped statements: id match, name-only match, renamed supplier, edge days, credit, reverted lot, page 2', () => {
  const db = chain()
  fixture(db, 0)
  const compared = compareAll(db, newSql)
  assert.equal(compared, 6 * PARAMS.length * 4)
  const acme = run(db, newSql(rangeFor()), { id: 1, name: 'acme supply', limit: 50, offset: 0 })
  assert.equal(acme.totals.batches, 7, 'id-matched and name-only lots both counted, the reverted lot excluded')
  assert.ok(acme.page.some(r => r.id === 3) && acme.page.some(r => r.id === 4), 'name-only lots appear')
  assert.ok(!acme.page.some(r => r.id === 17), 'a lot with an unknown supplier id and the same text is not this supplier')
  const renamed = run(db, newSql(rangeFor()), { id: 3, name: 'renamed now', limit: 50, offset: 0 })
  assert.deepEqual(renamed.page.map(r => r.id).sort((a, b) => a - b), [7, 9], 'a renamed supplier keeps its id lot and gains the name-only lot of its new name, not the old one')
})

// One supplier owns 90% of the lots: with statistics the planner prefers walking idx_product_batches_received_at in page order
// over seeking the small suppliers' lots, unless the page order cannot use an index.
function skewedFixture(db) {
  seedStockFixture(db, () => {
    fixtureRows(db, 0)
    const insert = db.prepare(`INSERT INTO product_batches(variant_product_id, batch_key, lot_code, received_at, is_active, batch_number, supplier_id, supplier_name, received_quantity, received_cost_usd, unit_cost_usd, payment_status)
      VALUES (?, ?, ?, ?, 1, ?, ?, ?, 5, 5, 1, 'paid')`)
    for (let i = 0; i < 6000; i += 1) {
      const big = i % 10 !== 0
      insert.run(1 + (i % 6), `s${i}`, `S${i}`, `2026-0${1 + (i % 9)}-1${i % 9}`, 1000 + i, big ? 1 : 2, big ? 'Acme Supply' : 'Beta Trading')
    }
  })
}
const PLAN_SHAPES = [
  { id: 1, name: 'acme supply', from: '2026-01-01', to: '2026-12-31' },
  { id: 1, name: 'acme supply' },
  { id: 4, name: '' },
  { id: 2, name: 'beta trading', to: '2026-12-31' },
  { id: 99, name: 'acme supply', to: '2026-12-31' },
  { id: 7, name: 'supplier 7', from: '2026-03-01' },
]

check('the plan seeks the supplier indexes and never scans product_batches, with and without ANALYZE, on an even and on a skewed fixture', () => {
  for (const [shape, build] of [['even', db => fixture(db, 3000)], ['skewed', skewedFixture]]) {
    const db = chain()
    build(db)
    for (const stage of ['no ANALYZE', 'ANALYZE']) {
      if (stage === 'ANALYZE') db.exec('ANALYZE')
      for (const p of PLAN_SHAPES) {
        const sql = newSql(rangeFor(p.from, p.to))
        for (const [label, statement] of [['totals', sql.totals], ['page', sql.page]]) {
          const lines = plan(db, statement, { ...p, limit: 50, offset: 0 })
          const text = lines.join('\n')
          const where = `${shape} ${stage} ${label} ${JSON.stringify(p)}`
          assert.match(text, /idx_product_batches_supplier_received \(supplier_id=\?\)/, `${where}: id seek`)
          assert.match(text, /idx_product_batches_supplier_name_key/, `${where}: name seek`)
          assert.equal(lines.some(l => /SCAN pb|SCAN product_batches/.test(l)), false, `${where}: no scan of product_batches`)
          assert.equal(/AUTOMATIC/.test(text), false, `${where}: no automatic index`)
        }
      }
    }
  }
})

check('the plan check can see the problem: the page order on the bare column scans the received_at index on the skewed, analyzed fixture', () => {
  const db = chain()
  skewedFixture(db)
  db.exec('ANALYZE')
  const bare = newSql(rangeFor()).page.replace(/ORDER BY \+pb\.received_at/, 'ORDER BY pb.received_at')
  assert.notEqual(bare, newSql(rangeFor()).page, 'the page statement orders on +pb.received_at')
  const lines = plan(db, bare, { id: 1, name: 'acme supply', limit: 50, offset: 0 })
  assert.ok(lines.some(l => /SCAN pb USING INDEX idx_product_batches_received_at/.test(l)), `expected the received_at index scan, got ${lines.join(' | ')}`)
})

check('totals and page equal the shipped statements on the skewed fixture, with and without ANALYZE', () => {
  const db = chain()
  skewedFixture(db)
  for (const stage of ['no ANALYZE', 'ANALYZE']) {
    if (stage === 'ANALYZE') db.exec('ANALYZE')
    for (const p of PLAN_SHAPES) {
      for (const [limit, offset] of [[50, 0], [50, 100], [7, 5990]]) {
        const where = rangeFor(p.from, p.to)
        assert.deepEqual(run(db, newSql(where), { ...p, limit, offset }), run(db, oldSql(where), { ...p, limit, offset }), `${stage} ${JSON.stringify(p)} ${limit}/${offset}`)
      }
    }
  }
})

check('mutants are caught: a dropped name condition, a different name expression, a dropped quantity rule', () => {
  const db = chain()
  fixture(db, 0)
  const caught = (mutate, how) => {
    const bad = where => newSql(mutate(where))
    let detected = false
    try { compareAll(db, bad) } catch { detected = true }
    if (!detected) {
      const lines = plan(db, bad(rangeFor()).totals, { id: 1, name: 'x' }).join('\n')
      detected = !/idx_product_batches_supplier_name_key/.test(lines) || /SCAN pb/.test(lines)
    }
    assert.ok(detected, `mutant not caught: ${how}`)
  }
  caught(w => w.replace('AND pb.supplier_name IS NOT NULL', ''), 'name condition dropped')
  caught(w => w.replace('lower(trim(pb.supplier_name))', 'lower(pb.supplier_name)'), 'expression differs from the index')
  caught(w => w.replace('pb.supplier_id IS NULL AND', ''), 'supplier_id IS NULL dropped')
  caught(w => w.replace('pb.received_quantity > 0 OR', ''), 'quantity rule changed')
})

console.log(`${passed} checks passed`)
