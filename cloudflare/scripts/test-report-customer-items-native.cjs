// F29 S1: the customer report reads a customer's lines from the customer's own sales.
//
// readReportSaleItems used to build the id band from the date window alone and walk every line in it,
// filtering the customer after the join. With the customer scope (getCustomerSalesTotals) it now drives
// from idx_sales_customer_created, then idx_sale_items_sale_id_pg. Against every migration applied
// verbatim, this proves, for the same filters:
//   1. the items are row-for-row, in order, what the old walk returned (two customers whose lines
//      interleave by id, a cancelled sale, a line added later to an old sale, sales one second either
//      side of the UTC+7 window edge, a branch filter, a one-sided and an absent window);
//   2. the new statements are the ones that ran (customer index, no whole-table scan of sale_items),
//      and the old statement's plan does scan sale_items (so the test can tell the two apart);
//   3. a scope that is not the customer predicate keeps the old statements.
//
// Run: node scripts/test-report-customer-items-native.cjs

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { transformSync } = require('esbuild')
const Database = require('better-sqlite3')
const { loadAll } = require('./harness/load_migrations.cjs')

const root = path.join(__dirname, '..')
const cache = new Map()
function load(relative, overrides = {}) {
  const file = path.resolve(root, relative)
  if (cache.has(file)) return cache.get(file).exports
  const mod = { exports: {} }; cache.set(file, mod)
  const source = transformSync(fs.readFileSync(file, 'utf8'), { loader: 'ts', format: 'cjs', target: 'es2022' }).code
  new Function('require', 'module', 'exports', source)((id) => {
    if (id in overrides) return overrides[id]
    if (id.startsWith('.')) return load(path.relative(root, path.resolve(path.dirname(file), id)) + '.ts', overrides)
    return require(id)
  }, mod, mod.exports)
  return mod.exports
}

const sql = new Database(':memory:')
sql.pragma('foreign_keys = OFF')
for (const migration of loadAll()) sql.exec(migration)

const insertSale = sql.prepare(`INSERT INTO sales (id, receipt_number, created_at, sale_status, branch_id, customer_id, subtotal_usd, total_usd, cashier_id, cashier_name, payment_method)
  VALUES (?, ?, ?, ?, ?, ?, 10, 10, 1, 'Cashier', 'Cash')`)
const insertItem = sql.prepare(`INSERT INTO sale_items (sale_id, product_id, product_name, quantity, total_usd, cost_price_usd)
  VALUES (?, ?, ?, ?, ?, 0.5)`)
// 90 sales over July: customers 1 and 2 alternate so their line ids interleave; some walk-ins.
for (let i = 1; i <= 90; i += 1) {
  const day = String(1 + ((i - 1) % 28)).padStart(2, '0')
  const customer = i % 5 === 0 ? null : (i % 2 === 0 ? 1 : 2)
  insertSale.run(i, `R${i}`, `2026-07-${day} 0${i % 9}:15:00`, i % 11 === 0 ? 'cancelled' : 'completed', 1 + (Math.floor(i / 2) % 2), customer)
  for (let k = 0; k <= i % 3; k += 1) insertItem.run(i, 100 + k, `P${k}`, 1 + k, 1 + k)
}
// Window edge, business day 2026-07-10 = UTC 2026-07-09 17:00:00 .. 2026-07-10 16:59:59.
insertSale.run(91, 'EDGE-IN-LO', '2026-07-09 17:00:00', 'completed', 1, 1)
insertSale.run(92, 'EDGE-OUT-LO', '2026-07-09 16:59:59', 'completed', 1, 1)
insertSale.run(93, 'EDGE-IN-HI', '2026-07-10 16:59:59', 'completed', 1, 1)
insertSale.run(94, 'EDGE-OUT-HI', '2026-07-10 17:00:00', 'completed', 1, 1)
insertSale.run(95, 'EDGE2-IN', '2026-07-09 17:00:00', 'completed', 2, 2)
insertSale.run(96, 'EDGE2-OUT', '2026-07-10 17:00:00', 'completed', 2, 2)
insertSale.run(97, 'LATE2', '2026-07-02 03:00:00', 'completed', 2, 2)
for (const id of [91, 92, 93, 94, 95, 96, 97]) insertItem.run(id, 300, `Edge${id}`, 1, 1)
// A line added later to an early sale of customer 1: the highest id in the table.
insertItem.run(2, 999, 'Late amendment', 1, 3)

const captured = []
const db = { prepare(query) { const stmt = sql.prepare(query); return {
  all(params = {}) { captured.push(query); return stmt.all(params) },
  get(params = {}) { captured.push(query); return stmt.get(params) },
} } }
const lib = load('src/lib/salesAnalytics.ts', {
  './db': { getDb: () => db },
  './removalLosses': load('src/lib/removalLosses.ts'),
  './businessDateWindow': load('src/lib/businessDateWindow.ts'),
  './reportMoneyPrecision': load('src/lib/reportMoneyPrecision.ts', { './moneyPrecision': load('src/lib/moneyPrecision.ts') }),
})

const customerScope = (customerId) => (alias) => ({
  sql: `${alias}.customer_id = @reportScope_customerId`, params: { reportScope_customerId: customerId },
})

// The old statement, verbatim shape: every line in the window walked from sale_items, customer filtered after the join.
function oldItems(f, customerId) {
  const primary = lib.whereActiveSales('s', f)
  return sql.prepare(`SELECT si.id,si.sale_id,si.product_id,si.product_name,si.quantity,si.total_usd,si.cost_price_usd,si.product_discount_usd,si.manual_discount_usd
    FROM sale_items si NOT INDEXED CROSS JOIN sales s ON s.id=si.sale_id WHERE (${primary.sql}) AND (s.customer_id = @reportScope_customerId) ORDER BY si.id`)
    .all({ ...primary.params, reportScope_customerId: customerId })
}

let passed = 0
const failures = []
async function check(name, fn) {
  try { await fn(); passed += 1; console.log(`PASS ${name}`) } catch (error) { failures.push(name); console.log(`FAIL ${name}\n      ${error && error.message}`) }
}

;(async () => {
  const windows = [
    ['one business day, edge sales one second in and out', { startDate: '2026-07-10', endDate: '2026-07-10' }],
    ['30 days', { startDate: '2026-07-01', endDate: '2026-07-30' }],
    ['window holding the late-amended sale only', { startDate: '2026-07-02', endDate: '2026-07-02' }],
    ['start date only', { startDate: '2026-07-20' }],
    ['end date only', { endDate: '2026-07-05' }],
    ['all time (no window)', {}],
    ['branch filter + window', { startDate: '2026-07-01', endDate: '2026-07-30', branchId: 2 }],
    ['cancelled status + window', { startDate: '2026-07-01', endDate: '2026-07-30', status: 'cancelled' }],
    ['empty window', { startDate: '2020-01-01', endDate: '2020-01-02' }],
  ]
  for (const customerId of [1, 2]) {
    for (const [label, f] of windows) {
      await check(`customer ${customerId}, identical items to the old walk: ${label}`, async () => {
        const snapshot = await lib.readSalesReportSnapshot({}, f, false, customerScope(customerId))
        const expected = oldItems(f, customerId)
        assert.equal(JSON.stringify(snapshot.items), JSON.stringify(expected))
        if (label !== 'empty window') assert.ok(expected.length > 0, 'window must hold items or it proves nothing')
      })
    }
  }

  await check('the two customers interleave by id and the window edge is exact', async () => {
    const one = await lib.readSalesReportSnapshot({}, { startDate: '2026-07-10', endDate: '2026-07-10' }, false, customerScope(1))
    const sales = new Set(one.items.map((row) => row.sale_id))
    assert.ok(sales.has(91) && sales.has(93), 'edge sales inside the business day must be read')
    assert.ok(!sales.has(92) && !sales.has(94), 'edge sales one second outside must not be read')
    const mine = new Set(oldItems({}, 1).map((row) => row.id))
    const merged = [...oldItems({}, 1), ...oldItems({}, 2)].map((row) => row.id).sort((a, b) => a - b)
    let switches = 0
    for (let n = 1; n < merged.length; n += 1) if (mine.has(merged[n]) !== mine.has(merged[n - 1])) switches += 1
    assert.ok(switches >= 10, 'fixture lines of the two customers must interleave by id')
  })

  await check('the late-amended line of the customer is read in its sale window', async () => {
    const snapshot = await lib.readSalesReportSnapshot({}, { startDate: '2026-07-02', endDate: '2026-07-02' }, false, customerScope(1))
    assert.ok(snapshot.items.some((row) => row.product_name === 'Late amendment'))
  })

  await check('the customer path drives from the customer index and never scans sale_items; the old statement does', async () => {
    captured.length = 0
    const f = { startDate: '2026-07-01', endDate: '2026-07-30' }
    await lib.readSalesReportSnapshot({}, f, false, customerScope(1))
    const walks = captured.filter((q) => /FROM sales s INDEXED BY idx_sales_customer_created CROSS JOIN sale_items si INDEXED BY idx_sale_items_sale_id_pg/.test(q))
    assert.ok(walks.some((q) => /MIN\(si\.id\)/.test(q)), 'the band must read from the customer sales')
    assert.ok(walks.some((q) => /si\.id <= @reportItemIdMax/.test(q)), 'the walk must read from the customer sales')
    assert.ok(!captured.some((q) => /sale_items si NOT INDEXED/.test(q) && /reportItemIdMax/.test(q)), 'the old walk must not run for a customer scope')
    const primary = lib.whereActiveSales('s', f)
    const params = { ...primary.params, reportScope_customerId: 1, reportAfterId: 0, reportItemIdMax: 9999, reportPageSize: 2000 }
    const newPlan = sql.prepare(`EXPLAIN QUERY PLAN SELECT si.id FROM sales s INDEXED BY idx_sales_customer_created CROSS JOIN sale_items si INDEXED BY idx_sale_items_sale_id_pg ON si.sale_id=s.id
      WHERE (${primary.sql}) AND (s.customer_id = @reportScope_customerId) AND si.id <= @reportItemIdMax AND si.id > @reportAfterId ORDER BY si.id LIMIT @reportPageSize`).all(params).map((r) => r.detail).join(' | ')
    assert.match(newPlan, /SEARCH s USING INDEX idx_sales_customer_created/)
    assert.doesNotMatch(newPlan, /SCAN si/)
    const oldPlan = sql.prepare(`EXPLAIN QUERY PLAN SELECT si.id FROM sale_items si NOT INDEXED CROSS JOIN sales s ON s.id=si.sale_id
      WHERE (${primary.sql}) AND (s.customer_id = @reportScope_customerId) AND si.id <= @reportItemIdMax AND si.id > @reportAfterId ORDER BY si.id LIMIT @reportPageSize`).all(params).map((r) => r.detail).join(' | ')
    assert.match(oldPlan, /SCAN si|SEARCH si USING INTEGER PRIMARY KEY/)
    assert.doesNotMatch(oldPlan, /idx_sales_customer_created/)
  })

  await check('a scope that is not the customer predicate keeps the old statements', async () => {
    captured.length = 0
    const scope = lib.salesListFilterReportScope(['1=1', 's.branch_id = @branchId'], { branchId: 1 })
    const f = { startDate: '2026-07-01', endDate: '2026-07-20' }
    await lib.readSalesReportSnapshot({}, f, false, scope)
    await lib.readSalesReportSnapshot({}, f)
    assert.ok(captured.some((q) => /sale_items si NOT INDEXED/.test(q)), 'the plain walk must run')
    assert.ok(!captured.some((q) => /idx_sales_customer_created/.test(q)), 'the customer path must not run')
  })

  console.log(`${passed} passed, ${failures.length} failed`)
  process.exit(failures.length ? 1 : 0)
})().catch((error) => { console.error(error); process.exit(1) })
