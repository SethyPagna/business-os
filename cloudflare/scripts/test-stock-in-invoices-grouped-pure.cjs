'use strict'
// GET /api/suppliers/reports/stock-in-invoices (F29 S4): the page, the group count and the totals now read ONE aggregated group set,
// and meta.suppliers is driven from suppliers and the lot indexes instead of walking every lot. Proven on the REAL migration chain:
//   - the OLD statements (frozen below, as shipped before this change, on the unchanged STOCK_IN_REPORT_SOURCE) and the statements extracted from
//     routes/contacts.ts return the same invoices (rows, order, page 2), totals, group count, invoices_without_branch and meta.suppliers
//     for: a lot matched to its supplier by name only, a supplier renamed after the lot, two suppliers with one display name, a lot one second
//     outside the window on each edge, credit lines, a reverted lot, an import placeholder, a supplier id no supplier row has, two branches on one day
//   - the window read seeks idx_product_batches_invoice_groups in group order and the supplier options never scan product_batches
//   - mutants (a dropped day recheck, a changed key rule, a dropped lot rule, a dropped dangling-id branch) are caught
// Run: node scripts/test-stock-in-invoices-grouped-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const ts = require('typescript')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const dir = path.join(__dirname, '../migrations')
const files = fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort()
const chain = () => { const db = new DatabaseSync(':memory:'); for (const f of files) db.exec(fs.readFileSync(path.join(dir, f), 'utf8')); return db }

const source = fs.readFileSync(path.join(__dirname, '../src/routes/contacts.ts'), 'utf8').replace(/\r\n/g, '\n')
const transpile = (text) => ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const { branchHistoryNameSql } = (() => {
  const module = { exports: {} }
  new Function('exports', 'module', 'require', transpile(fs.readFileSync(path.join(__dirname, '../src/lib/stockInSessionsQuery.ts'), 'utf8')))(module.exports, module, () => ({}))
  return module.exports
})()
const grab = (re, label) => { const m = source.match(re); assert.ok(m, `contacts.ts still defines ${label}`); return m[1] }
const REPORT_SOURCE = grab(/const STOCK_IN_REPORT_SOURCE = `\n([\s\S]*?)`/, 'STOCK_IN_REPORT_SOURCE')
const LOT_FILTER_SRC = grab(/const STOCK_IN_LOT_FILTER = `([\s\S]*?)`/, 'STOCK_IN_LOT_FILTER')
const OPTIONS_SRC = grab(/const STOCK_IN_SUPPLIER_OPTIONS_SQL = `([\s\S]*?)`\n/, 'STOCK_IN_SUPPLIER_OPTIONS_SQL')
const CTES_FN_SRC = source.match(/function stockInGroupCtes\([\s\S]*?\n}\n/)[0]
const REPORT_SRC = grab(/const reportRows = await db\.prepare\(`([\s\S]*?)`\)\.all<GroupRow>/, 'the report statement')
const NOBRANCH_SRC = grab(/const row = await db\.prepare\(`(\s*WITH \$\{baseCtes\}[\s\S]*?)`\)\.get<\{ total: number \}>\(baseParams\)/, 'the without-branch statement')

function build(mutate = (s) => s) {
  const lotFilter = mutate(LOT_FILTER_SRC, 'lot')
  const fnJs = transpile(CTES_FN_SRC.replace(/^function stockInGroupCtes/, 'function stockInGroupCtes'))
  const picks = { exports: {} }
  new Function('exports', 'module', transpile(fs.readFileSync(path.join(__dirname, '../src/lib/filterPicks.ts'), 'utf8')))(picks.exports, picks)
  const branchSql = transpile(source.match(/function stockInBranchSql\([\s\S]*?\n}\n/)[0])
  const { filterNames, filterIds, anyOfSql } = picks.exports
  const stockInBranchSql = new Function('filterIds', 'anyOfSql', `${branchSql}; return stockInBranchSql`)(filterIds, anyOfSql)
  const ctesFn = new Function('STOCK_IN_LOT_FILTER', 'stockInBranchSql', 'filterNames', 'anyOfSql', `${mutateText(fnJs, mutate)}; return stockInGroupCtes`)(lotFilter, stockInBranchSql, filterNames, anyOfSql)
  const fill = (template, vars) => new Function(...Object.keys(vars), 'branchHistoryNameSql', `return \`${mutate(template, 'stmt')}\``)(...Object.values(vars), branchHistoryNameSql)
  const options = new Function('STOCK_IN_LOT_FILTER', `return \`${mutate(OPTIONS_SRC, 'options')}\``)(lotFilter)
  return { ctesFn, fill, options }
}
const mutateText = (text, mutate) => mutate(text, 'fn')

function clean(rows) { return JSON.parse(JSON.stringify(rows)) }
function bindAll(db, sql, params) { const s = db.prepare(sql); s.setAllowUnknownNamedParameters(true); return clean(s.all(params)) }

const OLD_FILTERS = (query) => {
  const conditions = []
  const params = {}
  const branchId = Number(query.branch_id)
  if (Number.isFinite(branchId) && branchId > 0) { conditions.push('t.received_branch_id = @branchId'); params.branchId = branchId }
  const supplierKey = String(query.supplier || '').trim()
  if (supplierKey && supplierKey !== 'all') { conditions.push('t.supplier_key = @supplierKey'); params.supplierKey = supplierKey }
  const from = String(query.from || '').slice(0, 10)
  const to = String(query.to || '').slice(0, 10)
  if (from) { conditions.push("t.received_day <> '' AND t.received_day >= @from"); params.from = from }
  if (to) { conditions.push("t.received_day <> '' AND t.received_day <= @to"); params.to = to }
  return { where: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '', params }
}

function oldReport(db, query, page, pageSize) {
  const { where, params } = OLD_FILTERS(query)
  const invoices = bindAll(db, `
    SELECT t.supplier_key, MAX(t.supplier_display) AS supplier_name, t.received_day,
           COUNT(*) AS line_count,
           SUM(CASE WHEN t.received_quantity IS NOT NULL THEN t.received_quantity ELSE 0 END) AS units_received,
           SUM(CASE WHEN t.received_quantity IS NULL THEN 1 ELSE 0 END) AS lines_without_qty,
           SUM(COALESCE(t.received_cost_usd, 0)) AS cost_usd,
           SUM(CASE WHEN t.received_cost_usd IS NULL THEN 1 ELSE 0 END) AS lines_without_cost,
           SUM(CASE WHEN t.payment_status = 'credit' THEN 1 ELSE 0 END) AS credit_lines,
           GROUP_CONCAT(DISTINCT t.received_branch_id) AS branch_ids,
           json_group_array(DISTINCT CASE WHEN t.received_branch_id IS NOT NULL THEN json_array(t.received_branch_id,
             ${branchHistoryNameSql('t.received_branch_name', '(SELECT name FROM branches WHERE id = t.received_branch_id)')}) END) AS branch_labels
    FROM (${REPORT_SOURCE}) t
    ${where}
    GROUP BY t.supplier_key, t.received_day
    ORDER BY t.received_day DESC, supplier_name COLLATE NOCASE ASC
    LIMIT @limit OFFSET @offset`, { ...params, limit: pageSize, offset: (page - 1) * pageSize })
  const count = bindAll(db, `SELECT COUNT(*) AS total FROM (SELECT 1 FROM (${REPORT_SOURCE}) t ${where} GROUP BY t.supplier_key, t.received_day)`, params)[0]
  const totals = bindAll(db, `
    SELECT COUNT(*) AS line_count,
           SUM(CASE WHEN t.received_quantity IS NOT NULL THEN t.received_quantity ELSE 0 END) AS units_received,
           SUM(COALESCE(t.received_cost_usd, 0)) AS cost_usd,
           SUM(CASE WHEN t.received_cost_usd IS NULL THEN 1 ELSE 0 END) AS lines_without_cost,
           SUM(CASE WHEN t.payment_status = 'credit' THEN 1 ELSE 0 END) AS credit_lines
    FROM (${REPORT_SOURCE}) t ${where}`, params)[0]
  let withoutBranch = null
  if (params.branchId != null) {
    const { where: baseWhere, params: baseParams } = OLD_FILTERS({ ...query, branch_id: undefined })
    withoutBranch = bindAll(db, `SELECT COUNT(*) AS total FROM (SELECT 1 FROM (${REPORT_SOURCE}) t ${baseWhere ? `${baseWhere} AND` : 'WHERE'} t.received_branch_id IS NULL GROUP BY t.supplier_key, t.received_day)`, baseParams)[0].total
  }
  const suppliers = bindAll(db, `SELECT t.supplier_key AS key, MAX(t.supplier_display) AS name FROM (${REPORT_SOURCE}) t WHERE t.supplier_key <> 'none' GROUP BY t.supplier_key ORDER BY name COLLATE NOCASE ASC`, {})
  return { invoices, count: count.total, totals, withoutBranch, suppliers }
}

function newReport(db, sql, query, page, pageSize) {
  const { ctes, where, params } = sql.ctesFn(query)
  const rows = bindAll(db, sql.fill(REPORT_SRC, { ctes, where }), { ...params, limit: pageSize, offset: (page - 1) * pageSize })
  const invoices = rows.filter(r => r.kind === 'p').map(({ kind, ...row }) => row)
  const totalsRow = rows.find(r => r.kind === 't')
  const totals = { line_count: totalsRow.line_count, units_received: totalsRow.units_received, cost_usd: totalsRow.cost_usd, lines_without_cost: totalsRow.lines_without_cost, credit_lines: totalsRow.credit_lines }
  let withoutBranch = null
  if (params.branchId != null) {
    const base = sql.ctesFn(query, { withoutBranchOnly: true })
    withoutBranch = bindAll(db, sql.fill(NOBRANCH_SRC, { baseCtes: base.ctes, baseWhere: base.where }), base.params)[0].total
  }
  return { invoices, count: rows.find(r => r.kind === 'c').line_count, totals, withoutBranch, suppliers: bindAll(db, sql.options, {}) }
}

const normalize = (report) => {
  const sorted = (value) => String(value || '').split(',').filter(Boolean).sort().join(',')
  const labels = (value) => JSON.stringify(JSON.parse(value).map(JSON.stringify).sort())
  return { ...report, invoices: report.invoices.map(r => ({ ...r, branch_ids: sorted(r.branch_ids), branch_labels: labels(r.branch_labels) })) }
}

function fixture(db, extra) { return seedStockFixture(db, () => fixtureRows(db, extra)) }
function fixtureRows(db, extra) {
  db.exec(`INSERT INTO suppliers(id, name) VALUES (1,'Acme Supply'),(2,'Beta Trading'),(3,'Renamed Now'),(4,''),(5,'Gamma'),(6,'Twin'),(7,' TWIN ')`)
  db.exec("INSERT OR IGNORE INTO branches(id, name, is_active) VALUES (1,'Main Shop',1),(2,'Second Store',1)")
  for (let i = 1; i <= 6; i += 1) db.exec(`INSERT INTO products(id, name, name_key, name_normalized, barcode, sku, stock_quantity, selling_price_usd, selling_price_khr, is_active) VALUES (${i}, 'P${i}', 'p${i}', 'p${i}', 'b${i}', 's${i}', 0, 1, 4000, 1)`)
  let id = 0
  const lot = (supplierId, supplierName, receivedAt, quantity, cost, status, branchId, branchName, key) => {
    id += 1
    db.prepare(`INSERT INTO product_batches(id, variant_product_id, batch_key, lot_code, received_at, is_active, batch_number, supplier_id, supplier_name, received_quantity, received_cost_usd, unit_cost_usd, payment_status, credit_due_date, received_branch_id, received_branch_name)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, 1 + (id % 6), key || `k${id}`, `L${id}`, receivedAt, id, supplierId, supplierName, quantity, cost, cost == null ? null : 1, status, status === 'credit' ? '2026-12-31' : null, branchId, branchName)
  }
  lot(1, 'Acme Supply', '2026-11-02', 10, 20, 'paid', 1, 'Main Shop')
  lot(1, 'Acme Supply', '2026-11-02', 5, 10, 'credit', 2, 'Second Store')
  lot(null, '  ACME supply ', '2026-11-02', 7, 14, 'credit', 1, 'Main Shop')
  lot(null, 'acme supply', '2026-10-31', 3, null, null, null, null)
  lot(null, 'Beta Trading', '2026-11-01', 8, 8, 'paid', 1, 'Main Shop')
  lot(2, 'Beta Trading', '2026-11-04', 2, 4, 'paid', 1, '')
  lot(3, 'Old Name', '2026-11-05', 6, 12, 'credit', 1, 'Main Shop')
  lot(null, 'old name', '2026-11-06', 1, 1, 'paid', 1, 'Main Shop')
  lot(null, 'Renamed Now', '2026-11-07', 9, 9, 'paid', 2, 'Retired Store')
  lot(1, 'Acme Supply', '2026-11-04', 0, 0, 'paid', 1, 'Main Shop')
  lot(1, 'Acme Supply', '2026-11-05', 0, 5, 'credit', 1, 'Main Shop')
  lot(1, 'Acme Supply', null, 4, 8, 'paid', 1, 'Main Shop')
  lot(1, 'Acme Supply', '2026-11-03', null, null, null, 1, 'Main Shop')
  lot(null, null, '2026-11-02', 4, 4, 'paid', 1, 'Main Shop')
  lot(null, '', '2026-11-02', 4, 4, 'paid', null, null)
  lot(4, '', '2026-11-08', 4, 4, 'paid', 1, 'Main Shop')
  lot(99, 'Acme Supply', '2026-11-09', 4, 4, 'paid', 1, 'Main Shop')
  lot(98, 'Ghost Co', '2026-11-09', 3, 3, 'paid', 1, 'Main Shop')
  lot(null, 'ghost co', '2026-11-10', 2, 2, 'paid', 2, 'Second Store')
  lot(null, 'twin', '2026-11-03', 5, 5, 'paid', 1, 'Main Shop')
  lot(7, ' TWIN ', '2026-11-03', 5, 5, 'paid', 1, 'Main Shop')
  lot(6, 'Twin', '2026-11-03', 5, 5, 'paid', 2, 'Second Store')
  lot(null, 'Only By Name', '2026-11-03', 5, 5, 'paid', 1, 'Main Shop')
  lot(null, 'only by name', '2026-11-12', 6, 6, 'paid', 1, 'Main Shop')
  lot(null, 'Only By NAME', '2026-11-12', 6, 6, 'paid', 1, 'Main Shop')
  lot(null, null, '2026-11-02', null, null, null, null, null, 'import:7')
  lot(5, 'Gamma', '2026-11-01 23:59:59', 3, 3, 'paid', 1, 'Main Shop')
  lot(5, 'Gamma', '2026-11-02 00:00:00', 3, 3, 'paid', 1, 'Main Shop')
  lot(5, 'Gamma', '2026-11-12 23:59:59', 3, 3, 'credit', 1, 'Main Shop')
  lot(5, 'Gamma', '2026-11-13 00:00:00', 3, 3, 'paid', 1, 'Main Shop')
  lot(2, 'Beta Trading', '', 3, 3, 'paid', 1, 'Main Shop')
  lot(null, 'Beta Trading', '', 2, 2, 'paid', 2, 'Second Store')
  lot(2, 'Beta Trading', ' ', 3, 3, 'paid', 1, 'Main Shop')
  lot(2, 'Beta Trading', '   ', 1, 1, 'credit', 1, 'Main Shop')
  lot(2, 'Beta Trading', '2026-11-20', 1, 0.1, 'paid', 1, 'Main Shop')
  lot(2, 'Beta Trading', '2026-11-20', 1, 0.2, 'paid', 1, 'Main Shop')
  lot(2, 'Beta Trading', '2026-11-20', 1, 15.21, 'paid', 1, 'Main Shop')
  for (let i = 0; i < extra; i += 1) lot(1 + (i % 40), `Supplier ${1 + (i % 40)}`, `2026-0${1 + (i % 9)}-1${i % 9}`, 5, 5, 'paid', 1 + (i % 2), i % 2 ? 'Second Store' : 'Main Shop')
}

const QUERIES = [
  { name: 'no filter', query: {} },
  { name: 'from edge day', query: { from: '2026-11-02' } },
  { name: 'to edge day', query: { to: '2026-11-02' } },
  { name: 'window', query: { from: '2026-11-02', to: '2026-11-12' } },
  { name: 'single day', query: { from: '2026-11-03', to: '2026-11-03' } },
  { name: 'empty window', query: { from: '2030-01-01', to: '2030-01-02' } },
  { name: 'short month bounds', query: { from: '2026-1', to: '2026-11' } },
  { name: 'short to only', query: { to: '2026-11' } },
  { name: 'to only past every lot', query: { to: '2099-12-31' } },
  { name: 'to only, one supplier', query: { supplier: 'id:2', to: '2026-11-30' } },
  { name: 'from only', query: { from: '2000-01-01' } },
  { name: 'from only, one supplier', query: { supplier: 'id:5', from: '2000-01-01' } },
  { name: 'to only, branch 2', query: { branch_id: '2', to: '2026-11-30' } },
  { name: 'branch 1', query: { branch_id: '1' } },
  { name: 'branch 2 window', query: { branch_id: '2', from: '2026-11-01', to: '2026-11-30' } },
  { name: 'supplier acme', query: { supplier: 'id:1' } },
  { name: 'supplier twin by name', query: { supplier: 'id:6', from: '2026-11-01' } },
  { name: 'supplier name key', query: { supplier: 'name:ghost co' } },
  { name: 'supplier none', query: { supplier: 'none' } },
]
const PAGES = [[1, 50], [1, 3], [2, 3], [3, 3], [9, 3]]

function compareAll(db, sql) {
  let compared = 0
  for (const { name, query } of QUERIES) {
    for (const [page, pageSize] of PAGES) {
      assert.deepEqual(normalize(newReport(db, sql, query, page, pageSize)), normalize(oldReport(db, query, page, pageSize)), `${name} page ${page} size ${pageSize}`)
      compared += 1
    }
  }
  return compared
}

let passed = 0
const check = (name, fn) => { fn(); passed += 1; console.log(`PASS ${name}`) }

check('page, count, totals, invoices_without_branch and meta.suppliers equal the shipped statements on the real chain', () => {
  const db = chain()
  fixture(db, 0)
  const sql = build()
  assert.equal(compareAll(db, sql), QUERIES.length * PAGES.length)
  const full = newReport(db, sql, {}, 1, 50)
  const keys = full.suppliers.map(s => s.key)
  assert.ok(keys.includes('id:1') && keys.includes('id:6') && keys.includes('name:ghost co') && keys.includes('name:only by name'), 'id, name-only and unknown-id keys are listed')
  assert.ok(keys.includes('id:7') && !keys.includes('none'), 'both same-name suppliers are listed and "none" is never an option')
  assert.ok(full.invoices.some(r => r.supplier_key === 'id:6' && r.line_count === 2), 'a name-only lot and an id lot of the lowest-id twin share one group')
  assert.ok(full.invoices.some(r => r.supplier_key === 'id:7' && r.line_count === 1), 'the second supplier of that name keeps its own id lot')
  const gamma = full.invoices.filter(r => r.supplier_key === 'id:5').map(r => r.received_day).sort()
  assert.deepEqual(gamma, ['2026-11-01', '2026-11-02', '2026-11-12', '2026-11-13'])
  const edge = newReport(db, sql, { supplier: 'id:5', from: '2026-11-02', to: '2026-11-12' }, 1, 50)
  assert.deepEqual(edge.invoices.map(r => r.received_day).sort(), ['2026-11-02', '2026-11-12'], 'one second outside the window on each edge is excluded')
})

check('a lot with an empty or blank received_at is in the no-date group only when no bound is set, as before', () => {
  const db = chain()
  fixture(db, 0)
  const sql = build()
  const days = (query) => newReport(db, sql, query, 1, 100).invoices.map(r => r.received_day)
  assert.ok(days({}).includes(''), 'no bound: the no-date group is listed')
  assert.ok(days({}).includes(' '), 'no bound: a blank-padded day is its own group')
  assert.equal(days({ to: '2026-11-30' }).includes(''), false, 'to only: an empty day is out of the window')
  assert.equal(days({ from: '2000-01-01' }).includes(''), false, 'from only: an empty day is out of the window')
  assert.ok(days({ to: '2026-11-30' }).includes(' '), 'to only: a blank-padded day still sorts into the window, as the old statement did')
  assert.equal(newReport(db, sql, { to: '2026-11-30' }, 1, 100).totals.line_count, oldReport(db, { to: '2026-11-30' }, 1, 100).totals.line_count)
})

check('a cost sum with a float tail leaves the route rounded to cents', () => {
  const db = chain()
  fixture(db, 0)
  const sql = build()
  const row = newReport(db, sql, { supplier: 'id:2', from: '2026-11-20', to: '2026-11-20' }, 1, 10).invoices[0]
  assert.equal(row.line_count, 3)
  assert.notEqual(row.cost_usd, 15.51, 'the raw group sum carries a float tail (0.1 + 0.2 + 15.21)')
  assert.equal(Math.round(row.cost_usd * 100) / 100, 15.51)
  const roundings = source.slice(source.indexOf("app.get('/suppliers/reports/stock-in-invoices'"), source.indexOf("app.get('/suppliers/reports/stock-in-invoice-lines'"))
  assert.ok(/cost_usd: round2\(row\.cost_usd\)/.test(roundings) && /cost_usd: round2\(totalsRow\?\.cost_usd\)/.test(roundings), 'both cost figures leaving the route pass through round2')
})

check('the same on a larger fixture with ANALYZE', () => {
  const db = chain()
  fixture(db, 1500)
  db.exec('ANALYZE')
  assert.equal(compareAll(db, build()), QUERIES.length * PAGES.length)
})

check('the window read seeks the group index in order and supplier options never scan product_batches, with and without ANALYZE', () => {
  const db = chain()
  fixture(db, 3000)
  const sql = build()
  for (const stage of ['no ANALYZE', 'ANALYZE']) {
    if (stage === 'ANALYZE') db.exec('ANALYZE')
    const { ctes, where, params } = sql.ctesFn({ from: '2026-01-01', to: '2026-12-31' })
    const report = sql.fill(REPORT_SRC, { ctes, where })
    const planRows = db.prepare(`EXPLAIN QUERY PLAN ${report}`).all({ ...params, limit: 20, offset: 0 })
    const lines = planRows.map(r => r.detail)
    assert.ok(lines.some(l => /SEARCH pb USING INDEX idx_product_batches_invoice_groups \(received_at>\? AND received_at<\?\)/.test(l)), `${stage}: window seeks the group index`)
    assert.equal(lines.filter(l => /SCAN pb/.test(l)).length, 0, `${stage}: no scan of product_batches`)
    const materializeG = planRows.find(r => r.detail === 'MATERIALIZE g')
    assert.equal(planRows.some(r => r.parent === materializeG.id && /TEMP B-TREE/.test(r.detail)), false, `${stage}: the lots are grouped in index order, without a sort`)
    const allRows = db.prepare(`EXPLAIN QUERY PLAN ${sql.fill(REPORT_SRC, sql.ctesFn({}))}`).all({ limit: 20, offset: 0 })
    assert.ok(allRows.some(r => /SCAN pb USING INDEX idx_product_batches_invoice_groups/.test(r.detail)), `${stage}: all history reads the group index in order`)
    const optionLines = db.prepare(`EXPLAIN QUERY PLAN ${sql.options}`).all().map(r => r.detail)
    assert.equal(optionLines.filter(l => /SCAN pb(?! USING INDEX idx_product_batches_supplier_name_key)|SCAN product_batches(?! USING COVERING INDEX)/.test(l)).length, 0, `${stage}: supplier options read product_batches only through the supplier indexes`)
    assert.ok(optionLines.some(l => /idx_product_batches_supplier_received/.test(l)) && optionLines.some(l => /idx_product_batches_supplier_name_key/.test(l)), `${stage}: both supplier indexes are used`)
  }
})

check('mutants are caught: dropped day recheck, changed key rule, dropped lot rule, dropped dangling-id branch, wrong raw bound', () => {
  const db = chain()
  fixture(db, 0)
  const caught = (replace, how) => {
    let hit = 0
    const mutant = build((text) => { if (text.includes(replace[0])) hit += 1; return text.split(replace[0]).join(replace[1]) })
    let detected = false
    try { compareAll(db, mutant) } catch { detected = true }
    assert.ok(hit > 0, `mutant anchor present: ${how}`)
    assert.ok(detected, `mutant not caught: ${how}`)
  }
  caught(["AND substr(pb.received_at, 1, 10) <= @to", ''], 'day recheck on the end day dropped')
  caught(["pb.received_at <> '' AND pb.received_at <= @to", 'pb.received_at <= @to'], 'empty-day guard on the end day dropped')
  caught(['ORDER BY kind ASC, received_day DESC', 'ORDER BY kind ASC, received_day ASC'], 'outer page order changed')
  caught(["'name:' || lower(trim(g.supplier_name))", "'name:' || trim(g.supplier_name)"], 'key rule changed')
  caught(['pb.received_quantity > 0 OR COALESCE(pb.received_cost_usd, 0) > 0', 'pb.received_quantity > 0'], 'lot rule changed')
  caught(["WHERE ids.x NOT IN (SELECT id FROM suppliers) AND", 'WHERE 0 AND'], 'dangling supplier ids dropped')
  caught(['pb.received_at <= @to || char(1114111)', 'pb.received_at < @to'], 'raw upper bound too tight')
  caught(['COALESCE(g.supplier_id, nm.supplier_id)', 'COALESCE(nm.supplier_id, g.supplier_id)'], 'name lookup wins over a lot supplier id')
})

console.log(`${passed} checks passed`)
