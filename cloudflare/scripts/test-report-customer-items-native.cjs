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
// edit: a source rewrite for a mutant; an edited module is built fresh and never cached.
function load(relative, overrides = {}, edit = null) {
  const file = path.resolve(root, relative)
  if (!edit && cache.has(file)) return cache.get(file).exports
  const mod = { exports: {} }; if (!edit) cache.set(file, mod)
  const text = fs.readFileSync(file, 'utf8')
  const source = transformSync(edit ? edit(text) : text, { loader: 'ts', format: 'cjs', target: 'es2022' }).code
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
const capturedParams = []
let active = sql
const db = { prepare(query) { const stmt = active.prepare(query); return {
  all(params = {}) { captured.push(query); capturedParams.push(params); return stmt.all(params) },
  get(params = {}) { captured.push(query); capturedParams.push(params); return stmt.get(params) },
} } }
const makeLib = (edit = null) => load('src/lib/salesAnalytics.ts', {
  './db': { getDb: () => db },
  './removalLosses': load('src/lib/removalLosses.ts'),
  './businessDateWindow': load('src/lib/businessDateWindow.ts'),
  './reportMoneyPrecision': load('src/lib/reportMoneyPrecision.ts', { './moneyPrecision': load('src/lib/moneyPrecision.ts') }),
}, edit)
const lib = makeLib()

const customerScope = (customerId) => (alias) => ({
  sql: `${alias}.customer_id = @reportScope_customerId`, params: { reportScope_customerId: customerId },
})

// The old statement, verbatim shape: every line in the window walked from sale_items, customer filtered after the join.
function oldItems(f, customerId) {
  const primary = lib.whereActiveSales('s', f)
  return active.prepare(`SELECT si.id,si.sale_id,si.product_id,si.product_name,si.quantity,si.total_usd,si.cost_price_usd,NULLIF(si.product_discount_usd,0) AS product_discount_usd,NULLIF(si.manual_discount_usd,0) AS manual_discount_usd,NULL AS before_usd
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
    assert.ok(walks.some((q) => /report_cursor_at/.test(q) && /ORDER BY s\.created_at DESC,s\.id,si\.id LIMIT/.test(q)), 'the walk must read from the customer sales in index order')
    assert.ok(!walks.some((q) => /MIN\(si\.id\)/.test(q)), 'no whole-customer bounds read any more')
    assert.ok(!captured.some((q) => /sale_items si NOT INDEXED/.test(q) && /reportItemIdMax/.test(q)), 'the old walk must not run for a customer scope')
    const primary = lib.whereActiveSales('s', f)
    const params = { ...primary.params, reportScope_customerId: 1, reportAfterId: 0, reportItemIdMax: 9999, reportPageSize: 2000 }
    const pageIndex = captured.findIndex((q) => /report_cursor_at/.test(q))
    const newPlan = sql.prepare(`EXPLAIN QUERY PLAN ${captured[pageIndex]}`).all(capturedParams[pageIndex]).map((r) => r.detail).join(' | ')
    assert.match(newPlan, /SEARCH s USING INDEX idx_sales_customer_created/)
    assert.doesNotMatch(newPlan, /SCAN si|TEMP B-TREE/)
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

  // ---- A busy shop: a customer with several pages of lines, interleaved by line id with three others. ----
  const CUSTOMERS = { A: 11, B: 12, C: 13, D: 14 }
  function bigFixtureSql() {
    const tokens = [...Array(1500).fill('A'), ...Array(1000).fill('D'), ...Array(700).fill('B'), ...Array(400).fill('C'), ...Array(200).fill('W')]
    let seed = 12345
    for (let n = tokens.length - 1; n > 0; n -= 1) {
      seed = (seed * 1103515245 + 12345) % 2147483648
      const m = seed % (n + 1); [tokens[n], tokens[m]] = [tokens[m], tokens[n]]
    }
    const sales = [], items = [], count = { A: 0, B: 0, C: 0, D: 0, W: 0 }
    let lineId = 0
    const addSale = (id, token, createdAt, status, lines) => {
      sales.push(`(${id},'BR${id}',${createdAt ? `'${createdAt}'` : 'NULL'},'${status}',1,${CUSTOMERS[token] ?? 'NULL'},10,10,1,'Cashier','Cash')`)
      for (let k = 0; k < lines; k += 1) { lineId += 1; items.push(`(${lineId},${id},${100 + k},'P${k}',${1 + k},${1 + k},0.5)`) }
    }
    tokens.forEach((token, index) => {
      const id = index + 1
      count[token] += 1
      const k = count[token]
      const lines = token === 'A' ? (k % 3 === 0 ? 4 : 3) : token === 'D' ? (k % 2 ? 3 : 4) : token === 'W' ? 2 : 3
      const status = (token === 'A' && k % 50 === 0) || (token === 'B' && k % 11 === 0) ? 'cancelled' : 'completed'
      // 56 distinct times for 3,800 sales: long runs of sales share one created_at, so a page edge falls inside a tie.
      addSale(id, token, `2026-07-${String(1 + ((id * 7) % 28)).padStart(2, '0')} 0${(id * 5) % 2}:00:00`, status, lines)
    })
    for (let n = 1; n <= 3; n += 1) addSale(3800 + n, 'A', null, 'completed', 3)
    for (let k = 1; k <= 20; k += 1) { lineId += 1; items.push(`(${lineId},${k * 7},999,'Late ${k}',1,1,0.5)`) }
    const chunks = (table, columns, rows) => {
      const out = []
      for (let n = 0; n < rows.length; n += 50) out.push(`INSERT INTO ${table} (${columns}) VALUES ${rows.slice(n, n + 50).join(',')}`)
      return out
    }
    return [
      ...chunks('sales', 'id,receipt_number,created_at,sale_status,branch_id,customer_id,subtotal_usd,total_usd,cashier_id,cashier_name,payment_method', sales),
      ...chunks('sale_items', 'id,sale_id,product_id,product_name,quantity,total_usd,cost_price_usd', items),
    ]
  }
  const bigSql = bigFixtureSql()
  const big = new Database(':memory:')
  big.pragma('foreign_keys = OFF')
  for (const migration of loadAll()) big.exec(migration)
  for (const statement of bigSql) big.exec(statement)

  // The statements of 6.0.3175, frozen: one bounds read over every line of the customer, then 2,000-row pages re-reading all of the customer's sales.
  function headWalk(f, customerId) {
    const from = 'FROM sales s INDEXED BY idx_sales_customer_created CROSS JOIN sale_items si INDEXED BY idx_sale_items_sale_id_pg ON si.sale_id=s.id'
    const where = lib.whereActiveSales('s', f)
    const log = []
    const run = (query, params) => { log.push({ sql: query, params }); return big.prepare(query).all(params) }
    const band = run(`SELECT MIN(si.id) AS lo, MAX(si.id) AS hi ${from} WHERE s.customer_id = @reportScope_customerId AND ${where.sql}`, { ...where.params, reportScope_customerId: customerId })[0]
    const rows = []
    if (band.lo != null) {
      let after = band.lo - 1
      for (;;) {
        const page = run(`SELECT si.id,si.sale_id,si.product_id,si.product_name,si.quantity,si.total_usd,si.cost_price_usd,NULLIF(si.product_discount_usd,0) AS product_discount_usd,NULLIF(si.manual_discount_usd,0) AS manual_discount_usd,NULL AS before_usd
          ${from} WHERE (${where.sql}) AND (s.customer_id = @reportScope_customerId) AND si.id <= @reportItemIdMax AND si.id > @reportAfterId ORDER BY si.id LIMIT @reportPageSize`,
        { ...where.params, reportScope_customerId: customerId, reportItemIdMax: band.hi, reportAfterId: after, reportPageSize: 2000 })
        rows.push(...page)
        if (page.length < 2000) break
        after = page[page.length - 1].id
      }
    }
    return { rows, log }
  }

  const bigCases = [
    ['A all time', 'A', {}], ['B all time', 'B', {}], ['C all time', 'C', {}], ['D all time', 'D', {}],
    ['A one-sided window', 'A', { startDate: '2026-07-05' }], ['A cancelled', 'A', { status: 'cancelled' }],
    ['A 30 days', 'A', { startDate: '2026-07-01', endDate: '2026-07-30' }],
  ]
  async function readBig(library, token, f) {
    active = big
    captured.length = 0; capturedParams.length = 0
    try { return (await library.readSalesReportSnapshot({}, f, false, customerScope(CUSTOMERS[token]))).items } finally { active = sql }
  }
  async function mismatches(library) {
    const bad = []
    for (const [label, token, f] of bigCases) {
      const got = await readBig(library, token, f)
      active = big
      const want = oldItems(f, CUSTOMERS[token])
      active = sql
      if (JSON.stringify(got) !== JSON.stringify(want)) bad.push(label)
    }
    return bad
  }

  await check('a customer of several pages: same rows, same order as the old walk, for every case', async () => {
    assert.deepEqual(await mismatches(lib), [])
    active = big
    assert.ok(oldItems({}, CUSTOMERS.A).length > 4000, 'customer A must span at least three 2,000-row pages')
    assert.ok(oldItems({}, CUSTOMERS.D).length > 2000 && oldItems({}, CUSTOMERS.D).length < 4000, 'customer D must span exactly two pages')
    assert.ok(oldItems({}, CUSTOMERS.C).length < 2000, 'customer C must fit one page')
    const times = big.prepare('SELECT COUNT(DISTINCT created_at) AS d, COUNT(*) AS n FROM sales WHERE customer_id = ? AND created_at IS NOT NULL').get(CUSTOMERS.A)
    assert.ok(times.d < times.n / 10, 'customer A sales must share created_at values')
    assert.ok(big.prepare('SELECT COUNT(*) AS n FROM sales WHERE customer_id = ? AND created_at IS NULL').get(CUSTOMERS.A).n === 3, 'NULL created_at sales are part of the fixture')
    active = sql
    await readBig(lib, 'A', {})
    assert.equal(captured.filter((q) => /report_cursor_at/.test(q)).length, 8, 'A: per read, three pages of lines in the dated pass then the NULL pass; two reads (group and legacy)')
  })

  await check('later pages seek the customer index past the cursor and never sort', async () => {
    await readBig(lib, 'A', { startDate: '2026-07-01', endDate: '2026-07-30' }) // a window: its own upper bound must not win over the cursor
    const pages = captured.map((q, n) => [q, capturedParams[n]]).filter(([q]) => /report_cursor_at/.test(q))
    const later = pages.find(([q]) => /@reportCursorAt/.test(q))
    assert.ok(later, 'a second page must have run')
    const plan = big.prepare(`EXPLAIN QUERY PLAN ${later[0]}`).all(later[1]).map((r) => r.detail).join(' | ')
    assert.match(plan, /SEARCH s USING INDEX idx_sales_customer_created \(customer_id=\? AND created_at[<>]/)
    assert.doesNotMatch(plan, /TEMP B-TREE|SCAN/)
  })

  // Rows read as D1 counts them: every statement the walk ran is replayed on a local D1 holding the same rows.
  const { openWorld } = require('./harness/read-cost-world.cjs')
  const literal = (value) => (value === null || value === undefined ? 'NULL' : typeof value === 'number' ? String(value) : `'${String(value).replace(/'/g, "''")}'`)
  const inline = (query, params) => query.replace(/@(\w+)/g, (_, name) => literal(params[name]))
  let world = null
  async function rowsRead(entries) {
    let total = 0
    for (const entry of entries) {
      const { rows } = await world.probeSql(inline(entry.sql, entry.params))
      total += rows
    }
    return total
  }
  const itemStatements = () => captured.map((q, n) => ({ sql: q, params: capturedParams[n] })).filter((e) => /idx_sales_customer_created/.test(e.sql))
  const cost = {}
  const salesOf = (token) => big.prepare('SELECT COUNT(*) AS n FROM sales WHERE customer_id = ?').get(CUSTOMERS[token]).n
  async function measureAll(mode) {
    for (const [label, token, f] of bigCases) {
      await readBig(lib, token, f)
      const fresh = itemStatements()
      const head = headWalk(f, CUSTOMERS[token])
      const lines = head.rows.length
      cost[`${mode} ${label}`] = { token, lines, sales: salesOf(token), pages: Math.max(1, Math.ceil(lines / 2000)), fresh: await rowsRead(fresh), head: await rowsRead(head.log) }
    }
  }
  let measureError = null
  try {
    world = await openWorld(bigSql)
    await measureAll('plain')
    await world.db.prepare('ANALYZE').run()
    await measureAll('analyze')
  } catch (error) { measureError = error }
  if (world) await world.dispose()
  console.log(JSON.stringify(cost))

  // Linear in the customer's lines: about 2 rows a line, 4 a sale and a re-seek at each page edge (the fixture's long created_at ties make that edge dear).
  const LINEAR = (c) => 2 * c.lines + 4 * c.sales + 800 * (c.pages + 1)
  for (const mode of ['plain', 'analyze']) {
    await check(`rows read grow in a straight line with the customer's lines (${mode}), and the 6.0.3175 walk does not`, async () => {
      assert.ok(!measureError, measureError && measureError.stack)
      for (const [label] of bigCases) {
        const c = cost[`${mode} ${label}`]
        assert.ok(c.fresh <= LINEAR(c), `${label}: ${c.fresh} rows for ${c.lines} lines in ${c.sales} sales, limit ${LINEAR(c)}`)
        if (c.pages === 1) assert.ok(c.fresh <= c.head, `${label}: one page must not cost more than before (${c.fresh} against ${c.head})`)
        else assert.ok(c.fresh < c.head, `${label}: ${c.pages} pages must cost less than before (${c.fresh} against ${c.head})`)
      }
      const three = cost[`${mode} A all time`], one = cost[`${mode} C all time`]
      assert.ok(three.head > LINEAR(three), `control: the old walk (${three.head}) must exceed the linear limit (${LINEAR(three)}) or the limit proves nothing`)
      assert.ok(three.fresh / three.lines <= 1.15 * (one.fresh / one.lines), 'rows per line must not grow with the number of pages')
    })
  }

  const edits = [
    ['a row doubled at a page edge (line id >= cursor)', "AND si.id > @reportCursorItem))' : ' AND s.created_at IS NOT NULL", "AND si.id >= @reportCursorItem))' : ' AND s.created_at IS NOT NULL"],
    ['a sale repeated at a page edge (sale id >= cursor)', "OR s.id > @reportCursorSale OR (s.id = @reportCursorSale AND si.id > @reportCursorItem))' : ' AND s.created_at IS NOT NULL", "OR s.id >= @reportCursorSale OR (s.id = @reportCursorSale AND si.id > @reportCursorItem))' : ' AND s.created_at IS NOT NULL"],
    ['rows lost inside a created_at tie at a page edge', 's.created_at <= @reportCursorAt AND (s.created_at < @reportCursorAt', 's.created_at < @reportCursorAt AND (s.created_at < @reportCursorAt'],
    ['rows repeated across a created_at tie (< becomes <=)', 'OR s.id > @reportCursorSale OR (s.id = @reportCursorSale AND si.id > @reportCursorItem))\' : \' AND s.created_at IS NOT NULL', 'OR s.created_at <= @reportCursorAt OR s.id > @reportCursorSale OR (s.id = @reportCursorSale AND si.id > @reportCursorItem))\' : \' AND s.created_at IS NOT NULL'],
    ['the final sort by line id dropped', 'return output.sort((left, right) => Number(left.id) - Number(right.id))', 'return output'],
    ['the NULL created_at pass dropped', 'reportFilterHasDateWindow(f) ? [true] : [true, false]', '[true]'],
  ]
  for (const [name, from, to] of edits) {
    await check(`mutant: ${name} turns the comparison red`, async () => {
      const mutated = makeLib((text) => { assert.equal(text.split(from).length, 2, 'the mutant anchor must occur exactly once'); return text.replace(from, () => to) })
      assert.notDeepEqual(await mismatches(mutated), [])
    })
  }

  console.log(`${passed} passed, ${failures.length} failed`)
  process.exit(failures.length ? 1 : 0)
})().catch((error) => { console.error(error); process.exit(1) })
