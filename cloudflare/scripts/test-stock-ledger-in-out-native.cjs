'use strict'
// Stock Changes In / Out pages by page number (lib/stockLedgerQuery.ts rowsSql / rowsSqlFromEnd, F29 b3e): an In or Out page costs 2 reads for every entry its walk
// passes, so a deep page is counted from the nearer end (the oldest row) instead of from the newest. This test freezes the page statement as it was at 6.0.3228
// (always counted from the newest) and compares it, on real SQLite and real migrations, with the new statements over the whole matrix: view (all, in, out) x branch
// (none, 1) x product (none, a busy one, one with a single movement) x dates (none, a range) x search (none, a name, a Khmer name), every page of 7 and of 25 rows from
// the first to two pages past the end, three ways: as built (the forward statement), the route's choice (the statement counted from the end when the page is nearer
// it), and the from-end statement forced on every page inside the history. The outer SELECT is the new statement's own (the change does not touch it); the page statement
// is frozen below. A plain ORDER BY instant DESC, id DESC over the joined rows guards the frozen one.
// The page order is a total order: instant (the kernel expression over created_at) DESC, then movement id DESC. The raw walk is created_at DESC, id DESC (from the end:
// created_at ASC, id ASC, NULL created_at first), the exact mirror, so the rows of a page counted from either end are the same rows.
// Mutants of the new statement (the predicate inverted, the tie-break dropped, the branch clause applied after the cut, the page fetch joined before the cut, the count off
// by one) must each be caught by this same comparison or by the shape check, or the test fails.
// Run (from cloudflare/): node scripts/test-stock-ledger-in-out-native.cjs
const assert = require('node:assert/strict')
const path = require('node:path')
const { buildSync } = require('esbuild')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const root = path.join(__dirname, '..')
const bundled = buildSync({
  stdin: {
    contents: "export * from './stockLedgerQuery'",
    resolveDir: path.join(root, 'src', 'lib'),
    loader: 'ts',
  },
  bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'silent',
})
const loaded = { exports: {} }
new Function('module', 'exports', 'require', bundled.outputFiles[0].text)(loaded, loaded.exports, require)
const kernel = loaded.exports

let passed = 0
let compared = 0
const check = (name, fn) => { fn(); passed += 1; console.log('PASS', name) }

const db = openDb(loadAll())
db.exec('BEGIN IMMEDIATE')
db.exec("INSERT INTO system_flags(key,value) SELECT 'stock_transaction_permit',value FROM system_flags WHERE key='stock_schema_epoch'")
const PRODUCTS = [[9301, 'Window Serum', '8803000000011'], [9302, 'Window Cream', '8803000000028'], [9303, 'ក្រែមលាបមុខ', '8803000000035'], [9304, 'Lonely Balm', '8803000000042']]
for (const [id, name, barcode] of PRODUCTS) db.prepare('INSERT INTO products (id, name, barcode, unit, stock_quantity, is_active) VALUES (@id, @name, @barcode, @unit, 0, 1)').bind({ id, name, barcode, unit: 'pcs' }).run()
db.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'")
db.exec('COMMIT')

let seed = 20261203
const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 10) % n }
const OUT_TYPES = ['sale', 'remove', 'transfer_out', 'damage_out']
const IN_TYPES = ['add', 'return', 'transfer_in', 'stock_in']
const pad = (n) => String(n).padStart(2, '0')
const space = (day, h, m, s) => `2026-10-${pad(day)} ${pad(h)}:${pad(m)}:${pad(s)}`
const iso = (day, h, m, s) => `2026-10-${pad(day)}T${pad(h)}:${pad(m)}:${pad(s)}.000Z`
let nextId = 1
const insert = (createdAt, forced) => {
  const type = forced ? forced.type : rnd(8) < 4 ? OUT_TYPES[rnd(4)] : IN_TYPES[rnd(4)]
  const [pid, pname] = forced ? PRODUCTS.find((p) => p[0] === forced.pid) : PRODUCTS[rnd(3)]
  db.prepare(`INSERT INTO inventory_movements (id, product_id, product_name, branch_id, branch_name, movement_type, quantity, reason, user_name, created_at)
    VALUES (@id, @pid, @pname, @branch, 'Branch', @type, @qty, 'fixture', 'tester', @createdAt)`)
    .bind({ id: nextId++, pid, pname, branch: forced ? forced.branch : 1 + rnd(2), type, qty: 1 + rnd(5), createdAt }).run()
}
for (let day = 1; day <= 9; day += 1) {
  for (let k = 0; k < 17; k += 1) {
    const h = rnd(24), m = rnd(60), s = rnd(60)
    insert(rnd(2) ? space(day, h, m, s) : iso(day, h, m, s))
  }
  // runs at one instant (both stored forms), mixed types and branches: a page edge falls inside them for some page sizes
  const th = 2 + day
  for (let k = 0; k < 7; k += 1) insert(k % 2 ? space(day, th, 15, day) : iso(day, th, 15, day))
}
insert(space(5, 11, 11, 11), { pid: 9304, type: 'add', branch: 2 })
for (let k = 0; k < 4; k += 1) insert(null)

const OLD_SELECT_MARK = '\n    SELECT\n      m.id, m.product_id'
// The page statement of 6.0.3228 for the lean offset form, apart from the clause list; the final SELECT is taken from the new statement.
function frozenRowsSql(clauses, newSql) {
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
  const windowWhere = (extra) => `WHERE ${[...clauses, extra].join(' AND ')}`
  const FROM = '\n    FROM inventory_movements m'
  const JOINED = '\n    FROM inventory_movements m\n    LEFT JOIN products p ON p.id = m.product_id\n    LEFT JOIN product_batches b ON b.id = m.batch_id'
  const head = `
    WITH raw_page AS (
      SELECT m.created_at, m.id${FROM}
      ${where}
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT @limit OFFSET @offset
    ),
    first_row AS (
      SELECT created_at, id FROM raw_page ORDER BY created_at DESC, id DESC LIMIT 1
    ),
    day_window AS (
      SELECT MIN(substr(created_at, 1, 10)) AS lo, MAX(substr(created_at, 1, 10)) AS hi,
             MAX(created_at IS NULL) AS has_null
      FROM raw_page
    ),
    page_rows AS (
      SELECT m.id, ${kernel.movementInstantSql('m')} AS instant${JOINED}
      ${windowWhere(`m.created_at >= (SELECT lo FROM day_window) AND m.created_at < (SELECT hi FROM day_window) || '~'`)}
      UNION ALL
      SELECT m.id, NULL AS instant${JOINED}
      ${windowWhere('m.created_at IS NULL AND (SELECT has_null FROM day_window) = 1')}
    ),
    page AS (
      SELECT id, instant FROM page_rows
      ORDER BY instant DESC, id DESC
      LIMIT @limit OFFSET CASE WHEN (SELECT created_at FROM first_row) IS NULL
      THEN MAX(0, @offset - (SELECT COUNT(*)${FROM}
        ${windowWhere("m.created_at >= ''")}))
      ELSE (SELECT COUNT(*)${FROM}
        ${windowWhere("m.created_at >= (SELECT created_at FROM first_row) AND m.created_at < (SELECT hi FROM day_window) || '~' AND (m.created_at, m.id) > ((SELECT created_at FROM first_row), (SELECT id FROM first_row))")}) END
    )`
  return head + newSql.slice(newSql.indexOf(OLD_SELECT_MARK))
}

const run = (sql, params) => db.prepare(sql).bind(params).all()
const naive = (q, limit, offset) => run(`SELECT m.id FROM inventory_movements m LEFT JOIN products p ON p.id = m.product_id LEFT JOIN product_batches b ON b.id = m.batch_id ${q.whereSql}
  ORDER BY ${kernel.movementInstantSql('m')} DESC, m.id DESC LIMIT @limit OFFSET @offset`, { ...q.params, limit, offset }).map((row) => row.id)

const MATRIX = []
for (const view of ['all', 'in', 'out']) for (const branchId of [0, 1]) for (const productId of [0, 9302, 9304]) for (const dates of [null, ['2026-10-03', '2026-10-06']]) for (const search of ['', 'Cream', 'ក្រែម']) {
  MATRIX.push({ view, ...(branchId ? { branchId } : {}), ...(productId ? { productId } : {}), ...(dates ? { startDate: dates[0], endDate: dates[1] } : {}), ...(search ? { search } : {}) })
}
const label = (f) => JSON.stringify(f)
const TOTAL = db.prepare('SELECT COUNT(*) AS n FROM inventory_movements').get().n
const clausesOf = (q) => (q.whereSql ? q.whereSql.replace(/^WHERE /, '').split(' AND ') : [])
const isLean = (q) => !/(?<![\w.])[pb]\.\w/.test(q.whereSql)
// the total the route binds: the lean summary's answer for the view
const routeTotal = (q, view) => kernel.ledgerLeanTotals(db.prepare(q.leanSummarySql).bind(q.params).get(), view).total

const seen = { nonEmpty: 0, empty: 0, fromEndPages: 0, forwardPages: 0 }
const WAYS = {
  'as built (forward)': () => ({ useEnd: false }),
  'the route choice (from the nearer end)': (q, total, offset, pageSize) => ({ useEnd: q.rowsSqlFromEnd !== null && kernel.ledgerPageFromEnd(total, offset, pageSize) }),
  'from the end on every page inside the history': (q, total, offset) => ({ useEnd: q.rowsSqlFromEnd !== null && offset < total }),
}
function compareAll(way, pageSizes) {
  let differences = 0
  for (const filters of MATRIX) {
    const q = kernel.buildStockLedgerQuery(filters)
    const total = db.prepare(q.countSql).bind(q.params).get().total
    assert.equal(routeTotal(q, filters.view), total, `the route's total is the count: ${label(filters)}`)
    if (way === WAYS['as built (forward)']) seen[total ? 'nonEmpty' : 'empty'] += 1
    for (const pageSize of pageSizes) {
      for (let offset = 0; offset < total + 2 * pageSize; offset += pageSize) {
        const { useEnd } = way(q, total, offset, pageSize)
        const params = { ...q.params, limit: pageSize, offset, ...(useEnd ? { total } : {}) }
        const was = run(isLean(q) ? frozenRowsSql(clausesOf(q), q.rowsSql) : q.rowsSql, { ...q.params, limit: pageSize, offset })
        const now = run(useEnd ? q.rowsSqlFromEnd : q.rowsSql, params)
        compared += 1
        seen[useEnd ? 'fromEndPages' : 'forwardPages'] += 1
        if (JSON.stringify(was) !== JSON.stringify(now)) differences += 1
      }
    }
  }
  return differences
}

check('the fixture has what a wrong cut changes: two branches, a one-movement product, runs at one created_at with mixed types, NULL created_at', () => {
  assert.ok(TOTAL > 150)
  assert.equal(db.prepare('SELECT COUNT(DISTINCT branch_id) AS n FROM inventory_movements').get().n, 2)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM inventory_movements WHERE product_id = 9304').get().n, 1)
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM (SELECT created_at FROM inventory_movements GROUP BY created_at HAVING COUNT(DISTINCT movement_type) > 1)').get().n >= 9)
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM inventory_movements WHERE created_at IS NULL').get().n >= 4)
})

for (const [name, way] of Object.entries(WAYS)) {
  check(`every page of every combination returns the rows the 6.0.3228 statement returned, in the same order: ${name}`, () => {
    assert.equal(compareAll(way, [7, 25]), 0)
  })
}

check('the sweep is not vacuous: non-empty and empty combinations, pages counted from both ends, pages past the end', () => {
  assert.ok(seen.nonEmpty >= 60 && seen.empty >= 8, `${seen.nonEmpty} non-empty and ${seen.empty} empty combinations`)
  const khmer = kernel.buildStockLedgerQuery({ view: 'in', search: 'ក្រែម' })
  assert.ok(db.prepare(khmer.countSql).bind(khmer.params).get().total > 0, 'the Khmer search finds rows')
  assert.ok(seen.fromEndPages > 150 && seen.forwardPages > 400, `${seen.fromEndPages} from the end, ${seen.forwardPages} forward`)
  assert.ok(compared > 2500, `${compared} pages compared`)
  const inView = kernel.buildStockLedgerQuery({ view: 'in' })
  assert.notEqual(inView.rowsSqlFromEnd, null)
  assert.equal(kernel.buildStockLedgerQuery({}).rowsSqlFromEnd, null)
  assert.equal(kernel.buildStockLedgerQuery({ view: 'in', search: 'Cream' }).rowsSqlFromEnd, null)
  assert.equal(kernel.ledgerPageFromEnd(100, 90, 25), true)
  assert.equal(kernel.ledgerPageFromEnd(100, 10, 25), false)
  assert.equal(kernel.ledgerPageFromEnd(100, 100, 25), false)
})

check('the plain instant order agrees with the frozen statement on pages of each lean combination (the reference is not a copy of itself)', () => {
  for (const filters of MATRIX.filter((f) => !f.search)) {
    const q = kernel.buildStockLedgerQuery(filters)
    for (const offset of [0, 14, 50]) {
      assert.deepEqual(run(frozenRowsSql(clausesOf(q), q.rowsSql), { ...q.params, limit: 7, offset }).map((r) => r.id), naive(q, 7, offset), `${label(filters)} offset ${offset}`)
    }
  }
})

const rawPageOf = (sql) => sql.slice(sql.indexOf('raw_page AS ('), sql.indexOf('first_row AS'))
const readsMovementsAlone = (sql) => !/JOIN/.test(rawPageOf(sql)) && /raw_page AS \(\s+SELECT m\.created_at, m\.id\s+FROM inventory_movements m\s+WHERE/.test(rawPageOf(sql))

check('the from-end page cut reads the movements alone (no join before the cut) and walks created_at, id in the mirror order', () => {
  for (const filters of [{ view: 'in' }, { view: 'out' }, { view: 'in', branchId: 1 }, { view: 'out', productId: 9302, startDate: '2026-10-03', endDate: '2026-10-06' }]) {
    const q = kernel.buildStockLedgerQuery(filters)
    assert.equal(readsMovementsAlone(q.rowsSqlFromEnd), true, label(filters))
    assert.match(rawPageOf(q.rowsSqlFromEnd), /ORDER BY m\.created_at ASC, m\.id ASC\s+LIMIT MIN\(@limit, MAX\(0, @total - @offset\)\) OFFSET MAX\(0, @total - @offset - @limit\)/)
  }
})

const mutants = {
  'the predicate inverted': { view: 'in', make: (q) => q.rowsSqlFromEnd.split('NOT (m.movement_type IN (').join('(m.movement_type IN (') },
  'the tie-break dropped from the page order': { view: 'in', make: (q) => q.rowsSqlFromEnd.replace('ORDER BY instant DESC, id DESC\n      LIMIT @limit', 'ORDER BY instant DESC\n      LIMIT @limit') },
  'the tie-break of the raw walk reversed': { view: 'in', make: (q) => q.rowsSqlFromEnd.replace('ORDER BY m.created_at ASC, m.id ASC', 'ORDER BY m.created_at ASC, m.id DESC') },
  'the branch filter applied after the cut': { view: 'in', branchId: 1, make: (q) => q.rowsSqlFromEnd.replace('WHERE m.branch_id = @branchId AND ', 'WHERE ') },
  'the count off by one': { view: 'out', make: (q) => q.rowsSqlFromEnd.split('@total').join('(@total + 1)') },
}
for (const [name, mutant] of Object.entries(mutants)) {
  check(`mutant, ${name}: the comparison goes red`, () => {
    const { make, ...scope } = mutant
    assert.notEqual(make(kernel.buildStockLedgerQuery(scope)), kernel.buildStockLedgerQuery(scope).rowsSqlFromEnd, 'the mutation applied')
    let differences = 0
    for (const filters of MATRIX.filter((f) => f.view === scope.view && !f.search && (!scope.branchId || f.branchId === scope.branchId))) {
      const q = kernel.buildStockLedgerQuery(filters)
      const total = db.prepare(q.countSql).bind(q.params).get().total
      for (let offset = 0; offset < total; offset += 7) {
        const was = JSON.stringify(run(frozenRowsSql(clausesOf(q), q.rowsSql), { ...q.params, limit: 7, offset }))
        if (was !== JSON.stringify(run(make(q), { ...q.params, limit: 7, offset, total }))) differences += 1
      }
    }
    assert.ok(differences > 0, `${name}: no page differs (the test cannot see it)`)
  })
}

check('mutant, the page fetch joined before the cut: the shape check goes red', () => {
  const q = kernel.buildStockLedgerQuery({ view: 'in' })
  const joined = q.rowsSqlFromEnd.replace('SELECT m.created_at, m.id\n    FROM inventory_movements m', 'SELECT m.created_at, m.id\n    FROM inventory_movements m LEFT JOIN products p ON p.id = m.product_id LEFT JOIN product_batches b ON b.id = m.batch_id')
  assert.notEqual(joined, q.rowsSqlFromEnd)
  assert.equal(readsMovementsAlone(joined), false)
  assert.equal(readsMovementsAlone(q.rowsSqlFromEnd), true)
})

console.log(`\n${passed} stock ledger In/Out page checks passed (${TOTAL} movements, ${compared} pages compared, 0 differences)`)
