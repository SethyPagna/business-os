'use strict'
// Stock Changes by page number (lib/stockLedgerQuery.ts rowsSql): a clause set that reads neither products nor batches pages over the movements alone, and its
// skip count comes from the page's first row (the rows before the page on that row's own day) instead of a count of every movement dated after the page.
// Every page of every filter set must equal BOTH references: the statement as it was (forced back to the joined form by a clause that is always true and names
// p.) and a plain ORDER BY instant DESC, id DESC LIMIT/OFFSET over the movements. The fixture holds what a wrong skip would change: created_at in both stored
// forms on the same days (raw order differs from instant order), runs at one instant with consecutive ids straddling page edges, pages that start mid-day,
// rows with no created_at (they sort last), a page past the end, and a page made only of NULL rows.
// Run (from cloudflare/): node scripts/test-stock-ledger-deferred-page-pure.cjs
const assert = require('node:assert/strict')
const path = require('node:path')
const { buildSync } = require('esbuild')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const root = path.join(__dirname, '..')
const result = buildSync({ entryPoints: [path.join(root, 'src', 'lib', 'stockLedgerQuery.ts')], bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'silent' })
const loaded = { exports: {} }
new Function('module', 'exports', 'require', result.outputFiles[0].text)(loaded, loaded.exports, require)
const kernel = loaded.exports

let passed = 0
const check = (name, fn) => { fn(); passed += 1; console.log('PASS', name) }

const db = openDb(loadAll())
db.exec('BEGIN IMMEDIATE')
db.exec("INSERT INTO system_flags(key,value) SELECT 'stock_transaction_permit',value FROM system_flags WHERE key='stock_schema_epoch'")
const PRODUCTS = [[9201, 'Deferred Serum', '8802000000011'], [9202, 'Deferred Cream', '8802000000028'], [9203, 'Deferred Balm', '8802000000035']]
for (const [id, name, barcode] of PRODUCTS) db.prepare('INSERT INTO products (id, name, barcode, unit, stock_quantity, is_active) VALUES (@id, @name, @barcode, @unit, 0, 1)').bind({ id, name, barcode, unit: 'pcs' }).run()
db.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'")
db.exec('COMMIT')

let seed = 20261202
const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 10) % n }
const OUT_TYPES = ['sale', 'remove', 'transfer_out', 'damage_out']
const IN_TYPES = ['add', 'return', 'transfer_in', 'stock_in']
const pad = (n) => String(n).padStart(2, '0')
const space = (day, h, m, s) => `2026-10-${pad(day)} ${pad(h)}:${pad(m)}:${pad(s)}`
const iso = (day, h, m, s) => `2026-10-${pad(day)}T${pad(h)}:${pad(m)}:${pad(s)}.000Z`
let nextId = 1
const insert = (createdAt) => {
  const type = rnd(8) < 4 ? OUT_TYPES[rnd(4)] : IN_TYPES[rnd(4)]
  const [pid, pname] = PRODUCTS[rnd(3)]
  db.prepare(`INSERT INTO inventory_movements (id, product_id, product_name, branch_id, branch_name, movement_type, quantity, reason, user_name, created_at)
    VALUES (@id, @pid, @pname, @branch, 'Branch', @type, @qty, 'fixture', 'tester', @createdAt)`)
    .bind({ id: nextId++, pid, pname, branch: 1 + rnd(2), type, qty: 1 + rnd(5), createdAt }).run()
}
for (let day = 1; day <= 9; day += 1) {
  for (let k = 0; k < 17; k += 1) {
    const h = rnd(24), m = rnd(60), s = rnd(60)
    insert(rnd(2) ? space(day, h, m, s) : iso(day, h, m, s))
  }
  const th = 2 + day
  insert(space(day, th, 15, day)); insert(iso(day, th, 15, day)); insert(space(day, th, 15, day)); insert(iso(day, th, 15, day)); insert(space(day, th, 15, day))
}
for (let k = 0; k < 6; k += 1) insert(null)

const INERT = '(p.id IS NULL OR p.id IS NOT NULL)'
const run = (sql, params) => db.prepare(sql).bind(params).all()
const idsOf = (sql, params, limit, offset) => run(sql, { ...params, limit, offset }).map((row) => row.id)
const naiveIds = (q, limit, offset) => {
  const where = q.whereSql
  return run(`SELECT m.id ${'FROM inventory_movements m LEFT JOIN products p ON p.id = m.product_id LEFT JOIN product_batches b ON b.id = m.batch_id'} ${where}
    ORDER BY ${kernel.movementInstantSql('m')} DESC, m.id DESC LIMIT @limit OFFSET @offset`, { ...q.params, limit, offset }).map((row) => row.id)
}
const FILTERS = {
  everything: {},
  'view in': { view: 'in' },
  'view out': { view: 'out' },
  'branch 1': { branchId: 1 },
  'product 9202, view in': { productId: 9202, view: 'in' },
  'one day': { startDate: '2026-10-04', endDate: '2026-10-04' },
  'days 3 to 6': { startDate: '2026-10-03', endDate: '2026-10-06' },
}
const TOTAL = db.prepare('SELECT COUNT(*) AS n FROM inventory_movements').get().n

check('the lean offset page reads the movements alone and the joined form is kept when a clause names p.', () => {
  const q = kernel.buildStockLedgerQuery({})
  assert.match(q.rowsSql, /first_row AS/)
  assert.doesNotMatch(q.rowsSql, /raw_page AS \(\s+SELECT m\.created_at(, m\.id)?\s+FROM inventory_movements m\s+LEFT JOIN/)
  const joined = q.rowsSqlWith(INERT, 'offset', false)
  assert.doesNotMatch(joined, /first_row/)
  const searching = kernel.buildStockLedgerQuery({ search: 'Cream' })
  assert.doesNotMatch(searching.rowsSql, /first_row/)
  assert.doesNotMatch(q.rowsSqlWith('', 'keyset', true), /first_row/)
})

for (const [label, filters] of Object.entries(FILTERS)) {
  for (const pageSize of [1, 7, 25]) {
    check(`${label}, ${pageSize} per page: every page equals the joined statement and the plain instant order`, () => {
      const q = kernel.buildStockLedgerQuery(filters)
      const oldSql = q.rowsSqlWith(INERT, 'offset', false)
      const total = db.prepare(q.countSql).bind(q.params).get().total
      assert.ok(total > 0)
      const walked = []
      for (let page = 1; (page - 1) * pageSize < total + 2 * pageSize; page += 1) {
        const offset = (page - 1) * pageSize
        const now = idsOf(q.rowsSql, q.params, pageSize, offset)
        assert.deepEqual(now, idsOf(oldSql, q.params, pageSize, offset), `${label} page ${page}: the joined statement`)
        assert.deepEqual(now, naiveIds(q, pageSize, offset), `${label} page ${page}: the plain instant order`)
        walked.push(...now)
      }
      assert.equal(walked.length, total, 'the walk reaches every row once')
      assert.equal(new Set(walked).size, total)
    })
  }
}

check('pages that start inside a day, inside a tie and on the NULL tail are exact (offset sweep of the whole history, 5 per page)', () => {
  const q = kernel.buildStockLedgerQuery({})
  for (let offset = 0; offset <= TOTAL + 3; offset += 1) {
    assert.deepEqual(idsOf(q.rowsSql, q.params, 5, offset), naiveIds(q, 5, offset), `offset ${offset}`)
  }
})

check('a page of NULL rows only is exact, and a page past the end is empty', () => {
  const q = kernel.buildStockLedgerQuery({})
  assert.deepEqual(idsOf(q.rowsSql, q.params, 3, TOTAL - 3), naiveIds(q, 3, TOTAL - 3))
  assert.ok(naiveIds(q, 3, TOTAL - 3).every((id) => db.prepare('SELECT created_at FROM inventory_movements WHERE id = @id').bind({ id }).get().created_at === null))
  assert.deepEqual(idsOf(q.rowsSql, q.params, 25, TOTAL + 50), [])
})

console.log(`\n${passed} stock ledger deferred page checks passed (${TOTAL} movements)`)
