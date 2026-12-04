// GET /api/inventory-checks/sales-figures: the optional sales columns of the Inventory page list (owner asks A104 + A105).
// One seeded world (returns, a cancelled sale, an unpaid sale, a store and a membership discount, two branches, an unknown-cost line, a product with no sale, an inactive product,
// sales on both sides of the business-day edge and of the 30, 90 and 365 day lines) is read three ways and the answers must agree:
//   1. the new route, against the old list route with salesFigures=1 for the same branch and dates (id by id, key by key);
//   2. the new route, against a ledger figure worked out by hand for each product;
//   3. the new route, against the Sales report by product (same branch and dates): any difference is printed with the product and both numbers (the lead decides which side is right).
// Also pinned: the cost keys are absent without the cost grant, the permission and field refusals, every 400, duplicates / unknown ids / order, the period boundaries on the business-day edge,
// and the two D1 calls of the route. Mutants planted and killed are listed at the end.
//
// Run: node scripts/test-inventory-check-sales-figures-pure.cjs
const assert = require('node:assert/strict')
const path = require('node:path')
const root = process.env.F29_ROOT || path.join(__dirname, '..')
const { createInvApp, USERS, person } = require(path.join(root, 'scripts/harness/inv-app.cjs'))

const NOW = Date.UTC(2026, 11, 4, 20, 0, 0)
Date.now = () => NOW
const TODAY = '2026-12-05'

let checks = 0
function check(label, cond) { assert.ok(cond, `FAIL: ${label}`); checks++; console.log(`  ok  ${label}`) }

const pad = (n) => String(n).padStart(2, '0')
const utc = (day, hh, mm) => { const d = new Date(Date.parse(`${day}T00:00:00Z`) + (hh * 60 + mm - 420) * 60000); return `${d.toISOString().slice(0, 10)} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:00` }
const dayBack = (n) => new Date(Date.parse(`${TODAY}T00:00:00Z`) - n * 86400000).toISOString().slice(0, 10)

const FIGURE_KEYS = ['qty_sold', 'revenue_usd', 'revenue_khr']
const COST_KEYS = ['cogs_usd', 'cogs_khr', 'cogs_unknown_lines', 'profit_usd']

function seed(raw, seedStockFixture) {
  seedStockFixture(raw.db, () => {
    const product = (id, name, stock, cost, active = 1) => {
      raw.prepare(`INSERT INTO products(id,name,sku,barcode,brand,category,stock_quantity,low_stock_threshold,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active,created_at,updated_at)
        VALUES(?,?,?,?,'Alpha','Face',?,3,10,40000,?,?,?,'2026-01-01 08:00:00','2026-01-01 08:00:00')`).run([id, name, `SKU${id}`, `99900${id}`, stock, cost, cost == null ? null : cost * 4000, active])
      if (stock > 0) raw.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,?,?)').run([id, 1 + (id % 2), stock])
    }
    for (let id = 1; id <= 9; id++) product(id, `Product ${id}`, 5, id === 4 ? null : 3)
    product(10, 'Retired', 0, 3, 0)
    product(11, 'Slow mover', 5, 3)
    product(12, 'Old sale, new return', 5, 3)
    let saleId = 0, lineId = 0
    const sale = (branch, status, at, subtotal, discount = 0, membership = 0) => {
      saleId++
      raw.prepare(`INSERT INTO sales(id,receipt_number,branch_id,sale_status,created_at,subtotal_usd,subtotal_khr,discount_usd,discount_khr,membership_discount_usd,membership_discount_khr)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run([saleId, `R${saleId}`, branch, status, at, subtotal, subtotal * 4000, discount, discount * 4000, membership, membership * 4000])
      return saleId
    }
    const line = (sid, productId, branch, qty, total, cost) => {
      lineId++
      raw.prepare(`INSERT INTO sale_items(id,sale_id,product_id,branch_id,quantity,total_usd,total_khr,cost_price_usd,cost_price_khr) VALUES(?,?,?,?,?,?,?,?,?)`)
        .run([lineId, sid, productId, branch, qty, total, total * 4000, cost, cost == null ? null : cost * 4000])
      return lineId
    }
    const one = (productId, branch, status, at, qty, total, cost, discount = 0, membership = 0) => line(sale(branch, status, at, total, discount, membership), productId, branch, qty, total, cost)
    one(1, 1, 'completed', utc(TODAY, 10, 0), 2, 20, 3)
    one(1, 1, 'completed', utc(dayBack(29), 0, 1), 1, 10, 3)
    one(1, 1, 'completed', utc(dayBack(30), 23, 59), 4, 40, 3)
    one(2, 1, 'completed', utc(dayBack(2), 12, 0), 1, 12, 4, 2)
    one(3, 2, 'completed', utc(dayBack(3), 12, 0), 1, 10, 3, 0, 1.5)
    one(4, 1, 'completed', utc(dayBack(1), 12, 0), 1, 7, null)
    const s5 = sale(1, 'partial_return', utc(dayBack(4), 12, 0), 40); line(s5, 5, 1, 4, 40, 3)
    raw.prepare("INSERT INTO returns(id,sale_id,branch_id,status,return_scope,created_at) VALUES(1,?,1,'completed','customer',?)").run([s5, utc(dayBack(3), 9, 0)])
    raw.prepare("INSERT INTO return_items(return_id,product_id,branch_id,quantity,total_usd,total_khr,cost_price_usd,cost_price_khr,return_to_stock,stock_action) VALUES(1,5,1,1,10,40000,3,12000,1,'restock')").run()
    one(7, 1, 'awaiting_payment', utc(dayBack(5), 12, 0), 1, 5, 3)
    one(8, 1, 'cancelled', utc(dayBack(5), 13, 0), 3, 30, 3)
    one(9, 1, 'completed', utc(dayBack(6), 12, 0), 2, 20, 3)
    one(9, 2, 'completed', utc(dayBack(6), 13, 0), 3, 30, 3)
    one(10, 1, 'completed', utc(dayBack(7), 12, 0), 1, 9, 3)
    one(11, 1, 'completed', utc(dayBack(40), 12, 0), 2, 22, 3)
    one(11, 1, 'completed', utc(dayBack(200), 12, 0), 3, 33, 3)
    one(11, 1, 'completed', utc(dayBack(400), 12, 0), 5, 55, 3)
    const s12 = sale(1, 'partial_return', utc(dayBack(40), 12, 0), 20); line(s12, 12, 1, 2, 20, 3)
    raw.prepare("INSERT INTO returns(id,sale_id,branch_id,status,return_scope,created_at) VALUES(2,?,1,'completed','customer',?)").run([s12, utc(dayBack(5), 9, 0)])
    raw.prepare("INSERT INTO return_items(return_id,product_id,branch_id,quantity,total_usd,total_khr,cost_price_usd,cost_price_khr,return_to_stock,stock_action) VALUES(2,12,1,1,10,40000,3,12000,1,'restock')").run()
  })
}

const WITH_COST = person(81, 'employee', { inventory: true, inventory_checks: true, inventory_check_show_sales: true, product_cost_view: true })
const NO_COST = person(82, 'employee', { inventory: true, inventory_checks: true, inventory_check_show_sales: true })
const NO_SALES = person(83, 'employee', { inventory_checks: true })
const users = { ...USERS, withCost: WITH_COST, noCost: NO_COST, noSales: NO_SALES }

const makeApp = (sourceEdits = {}, ic = true) => {
  const app = createInvApp({ mount: { '/api/inventory': 'routes/inventory.ts', '/api/inventory-checks': 'routes/inventoryChecks.ts', '/api/reports': 'routes/reports.ts' }, seed, users, sourceEdits })
  if (ic) app.setSwitch('ic_wired', 'on')
  return app
}
const ALL = '1,2,3,4,5,6,7,8,9,10,11'
const url = (branch, days, ids) => `/api/inventory-checks/sales-figures?branchId=${branch}&days=${days}&ids=${ids}`
const fetchFigures = async (app, branch, days, ids) => { app.clearCaches(); return app.get(url(branch, days, ids)) }
const windowOf = (days) => ({ startDate: dayBack(days - 1), endDate: TODAY })

async function oldList(app, branch, days) {
  app.clearCaches()
  const { startDate, endDate } = windowOf(days)
  const response = await app.get(`/api/inventory/products/search?salesFigures=1&branchId=${branch}&startDate=${startDate}&endDate=${endDate}&pageSize=50`)
  assert.equal(response.status, 200)
  return new Map(response.json.items.map((row) => [row.id, row]))
}
const pick = (row, keys) => Object.fromEntries(keys.map((key) => [key, row[key]]))

async function differential(app, user) {
  app.setUser(user)
  const bad = []
  for (const branch of [1, 2]) {
    for (const days of [30, 90, 365]) {
      const old = await oldList(app, branch, days)
      const fresh = await fetchFigures(app, branch, days, ALL)
      if (fresh.status !== 200) { bad.push(`b${branch} d${days} status ${fresh.status}`); continue }
      const keys = user === app.users.admin || user === WITH_COST ? [...FIGURE_KEYS, ...COST_KEYS] : FIGURE_KEYS
      for (const item of fresh.json.items) {
        const was = old.get(item.id)
        if (!was) { bad.push(`b${branch} d${days} id ${item.id} missing in old list`); continue }
        if (JSON.stringify(item) !== JSON.stringify({ id: item.id, ...pick(was, keys) })) bad.push(`b${branch} d${days} id ${item.id}`)
      }
    }
  }
  return bad
}

const HAND = {
  1: { qty_sold: 3, revenue_usd: 30, revenue_khr: 120000, cogs_usd: 9, cogs_khr: 36000, cogs_unknown_lines: 0, profit_usd: 21 },
  2: { qty_sold: 1, revenue_usd: 10, cogs_usd: 4, profit_usd: 6 },
  4: { qty_sold: 1, revenue_usd: 7, cogs_usd: 0, cogs_unknown_lines: 1, profit_usd: 7 },
  5: { qty_sold: 3 },
  6: { qty_sold: 0, revenue_usd: 0, revenue_khr: 0, cogs_usd: 0, cogs_khr: 0, cogs_unknown_lines: 0, profit_usd: 0 },
  7: { qty_sold: 1, revenue_usd: 5 },
  8: { qty_sold: 0, revenue_usd: 0 },
}

;(async () => {
  const app = makeApp()
  app.setUser(app.users.admin)

  const first = await fetchFigures(app, 1, 30, ALL)
  check('200 with the contract keys, from/to the business days of the period, today the last', first.status === 200
    && JSON.stringify(Object.keys(first.json)) === JSON.stringify(['branchId', 'days', 'from', 'to', 'items']) && first.json.branchId === 1 && first.json.days === 30
    && first.json.to === TODAY && first.json.from === dayBack(29))
  check('Cache-Control is private, no-store; an item carries id then the seven figure keys in the contract order', first.headers.get('cache-control') === 'private, no-store'
    && Object.keys(first.json.items[0]).join() === ['id', ...FIGURE_KEYS, ...COST_KEYS].join())
  const byId = new Map(first.json.items.map((item) => [item.id, item]))
  check('request order, the retired product (id 10) is left out and nobody is a zero row for it', first.json.items.map((item) => item.id).join() === '1,2,3,4,5,6,7,8,9,11')

  for (const [id, expected] of Object.entries(HAND)) {
    const got = byId.get(Number(id))
    check(`hand-worked product ${id} at branch 1, 30 days`, Object.entries(expected).every(([key, value]) => got[key] === value))
  }
  check('a product with no sale answers real zeros, not an absent row', byId.get(6).qty_sold === 0 && byId.has(6))
  check('the discount is taken off revenue (product 2: 12 - 2), the return off sold units (product 5: 4 - 1), the unpaid sale counts, the cancelled one does not',
    byId.get(2).revenue_usd === 10 && byId.get(5).qty_sold === 3 && byId.get(7).qty_sold === 1 && byId.get(8).qty_sold === 0)
  check('branch scope: product 9 sold 2 at branch 1 and 3 at branch 2', byId.get(9).qty_sold === 2 && (await fetchFigures(app, 2, 30, '9')).json.items[0].qty_sold === 3)
  check('branch scope: product 3 sold only at branch 2 reads 0 at branch 1 and 1 at branch 2', byId.get(3).qty_sold === 0 && (await fetchFigures(app, 2, 30, '3')).json.items[0].qty_sold === 1)

  const edge30 = (await fetchFigures(app, 1, 30, '1')).json.items[0]
  const edge90 = (await fetchFigures(app, 1, 90, '1')).json.items[0]
  check('the 30 day edge: a sale at 00:01 business time on the first day is in, one at 23:59 the day before is out (its UTC date is the same)', edge30.qty_sold === 3 && edge90.qty_sold === 7)
  const slow = async (days) => (await fetchFigures(app, 1, days, '11')).json.items[0].qty_sold
  check('periods: 40 days ago is in 90 and 365 not 30; 200 days ago only in 365; 400 days ago in none', await slow(30) === 0 && await slow(90) === 2 && await slow(365) === 5)
  check('from/to follow the period', (await fetchFigures(app, 1, 90, '1')).json.from === dayBack(89) && (await fetchFigures(app, 1, 365, '1')).json.from === dayBack(364))

  const dup = await fetchFigures(app, 1, 30, '9,1,9,1,6,999')
  check('duplicates fold, unknown ids are left out, request order is kept', dup.status === 200 && dup.json.items.map((item) => item.id).join() === '9,1,6')

  for (const [name, user] of [['admin', app.users.admin], ['cost grant', WITH_COST], ['no cost grant', NO_COST]]) {
    const bad = await differential(app, user)
    if (bad.length) console.log(bad.slice(0, 8))
    check(`${name}: the route equals the old list with salesFigures=1, id by id and key by key (2 branches x 3 periods)`, bad.length === 0)
  }

  app.setUser(NO_COST)
  const noCost = (await fetchFigures(app, 1, 30, ALL)).json.items
  check('no cost grant: cogs_usd, cogs_khr, cogs_unknown_lines and profit_usd are ABSENT (not null, not 0); the others stay', noCost.length === 10
    && noCost.every((item) => COST_KEYS.every((key) => !Object.hasOwn(item, key)) && FIGURE_KEYS.every((key) => typeof item[key] === 'number')))
  app.setUser(WITH_COST)
  check('cost grant: the four cost keys are present', (await fetchFigures(app, 1, 30, '1')).json.items[0].profit_usd === 21)
  app.setUser(app.users.admin)

  app.setUser(NO_SALES)
  const noSales = await fetchFigures(app, 1, 30, '1')
  check('a viewer without the sales field is refused 403 inventory_check_field_hidden', noSales.status === 403 && noSales.json.code === 'inventory_check_field_hidden')
  app.setUser(app.users.none)
  const nobody = await fetchFigures(app, 1, 30, '1')
  check('a viewer without Inventory Check is refused 403 inventory_check_view_required, exactly as /list is', nobody.status === 403 && nobody.json.code === 'inventory_check_view_required'
    && (await app.get('/api/inventory-checks/list?branchId=1')).status === 403)
  app.setUser(app.users.admin)

  const bads = [
    ['no branch', '?days=30&ids=1'], ['branch 0', '?branchId=0&days=30&ids=1'], ['branch word', '?branchId=a&days=30&ids=1'], ['branch negative', '?branchId=-1&days=30&ids=1'],
    ['no days', '?branchId=1&ids=1'], ['days 31', '?branchId=1&days=31&ids=1'], ['days 0', '?branchId=1&days=0&ids=1'], ['days word', '?branchId=1&days=x&ids=1'],
    ['no ids', '?branchId=1&days=30'], ['empty ids', '?branchId=1&days=30&ids='], ['ids with a letter', '?branchId=1&days=30&ids=1,a'], ['ids with a space', '?branchId=1&days=30&ids=1,%202'],
    ['ids with a trailing comma', '?branchId=1&days=30&ids=1,'], ['ids with 0', '?branchId=1&days=30&ids=0'], ['ids negative', '?branchId=1&days=30&ids=-1'], ['ids unsafe', '?branchId=1&days=30&ids=99999999999999999999'],
    ['101 ids', `?branchId=1&days=30&ids=${Array.from({ length: 101 }, (_, i) => i + 1).join(',')}`], ['an extra parameter', '?branchId=1&days=30&ids=1&salesFigures=1'],
    ['branchId twice', '?branchId=1&branchId=1&days=30&ids=1'],
  ]
  for (const [label, query] of bads) {
    const answer = await app.get(`/api/inventory-checks/sales-figures${query}`)
    check(`400 with a short code and no database text: ${label}`, answer.status === 400 && answer.json.code === 'inventory_check_invalid_query' && Object.keys(answer.json).sort().join() === 'code,error,parameter' && !/select|sqlite|json_each/i.test(answer.text))
  }
  const hundred = await app.get(url(1, 30, Array.from({ length: 100 }, (_, i) => i + 1).join(',')))
  check('100 ids are accepted', hundred.status === 200 && hundred.json.items.length === 11)

  app.clearCaches()
  const mark = app.mark()
  await app.get(url(1, 365, Array.from({ length: 100 }, (_, i) => i + 1).join(',')))
  const reads = app.since(mark).filter((sql) => !/system_flags|read_switches/.test(sql))
  check('two statements for 100 ids (visibility, then the one ledger read); no bound parameter per id', reads.length === 2 && reads.every((sql) => !/@id\d|IN \(\?/.test(sql)))
  app.setSwitch('ic_wired', 'off')
  check('ic_wired off: 404 like the rest of the wired page', (await app.get(url(1, 30, '1'))).status === 404)
  app.setSwitch('ic_wired', 'on')

  const report = async (branch, days) => {
    const { startDate, endDate } = windowOf(days)
    const answer = await app.get(`/api/reports/grouped?by=product&branchId=${branch}&startDate=${startDate}&endDate=${endDate}`)
    return answer
  }
  const deductions = (productId, branch, days) => {
    const { startDate, endDate } = windowOf(days)
    const lines = app.raw.prepare(`SELECT si.id, si.quantity, si.total_usd, si.cost_price_usd, s.id AS sale_id, s.subtotal_usd, s.discount_usd, s.membership_discount_usd FROM sale_items si JOIN sales s ON s.id = si.sale_id
      WHERE si.product_id = ? AND si.branch_id = ? AND s.sale_status <> 'cancelled' AND date(s.created_at, '+7 hours') BETWEEN ? AND ?`).all([productId, branch, startDate, endDate])
    const cut = { qty: 0, discount: 0, refund: 0, cost: 0 }
    for (const line of lines) {
      const sub = line.subtotal_usd, ratio = (sub - line.discount_usd - line.membership_discount_usd) / sub
      cut.discount += (line.discount_usd + line.membership_discount_usd) * line.total_usd / sub
      const back = app.raw.prepare(`SELECT ri.quantity, ri.total_usd, ri.cost_price_usd FROM return_items ri JOIN returns r ON r.id = ri.return_id WHERE r.sale_id = ? AND ri.product_id = ? AND ri.branch_id = ? AND r.status = 'completed'`).all([line.sale_id, productId, branch])
      for (const item of back) { cut.qty += item.quantity; cut.refund += item.total_usd * ratio; cut.cost += item.quantity * item.cost_price_usd }
    }
    return cut
  }
  const differences = []
  for (const branch of [1, 2]) {
    const answer = await report(branch, 30)
    if (answer.status !== 200) { console.log(`  note  Sales report by product answered ${answer.status} in this harness`); break }
    const rows = new Map(answer.json.rows.map((row) => [row.product_id, row]))
    const mine = (await fetchFigures(app, branch, 30, ALL)).json.items
    for (const item of mine) {
      const row = rows.get(item.id)
      const gross = row ? { qty: row.qty, usd: row.line_sales_usd, cost: row.cost_usd } : { qty: 0, usd: 0, cost: 0 }
      const cut = deductions(item.id, branch, 30)
      const expected = { qty: gross.qty - cut.qty, usd: gross.usd - cut.discount - cut.refund, cost: gross.cost - cut.cost }
      const near = (a, b) => Math.abs(a - b) < 1e-9
      if (!near(expected.qty, item.qty_sold) || !near(expected.usd, item.revenue_usd) || !near(expected.cost, item.cogs_usd)) differences.push(`product ${item.id} branch ${branch}: figures qty ${item.qty_sold} revenue ${item.revenue_usd} cogs ${item.cogs_usd}; report gross minus discount share and returns: qty ${expected.qty} revenue ${expected.usd} cost ${expected.cost}`)
    }
  }
  if (differences.length) console.log(`  DIFF  identity figures = report line sales - discount share - returns failed:\n    ${differences.join('\n    ')}`)
  check('identity per product, both branches, 30 days: figures = Sales report line sales / qty / cost minus the sale discounts (store + membership, by line share) and the returns of those sales (the report row carries only gross fields)', differences.length === 0)

  const old12 = async (days, branch = 1) => (await fetchFigures(app, branch, days, '12')).json.items[0]
  const rep12 = (await report(1, 30)).json.rows.find((row) => row.product_id === 12)
  const a30 = await old12(30), a90 = await old12(90)
  console.log(`  note  product 12 (sold 40 days ago, 1 of 2 returned and restocked 5 days ago): 30d qty ${a30.qty_sold} revenue ${a30.revenue_usd} cogs ${a30.cogs_usd} profit ${a30.profit_usd}; 90d qty ${a90.qty_sold} revenue ${a90.revenue_usd} cogs ${a90.cogs_usd} profit ${a90.profit_usd}; Sales report 30d row: ${rep12 ? JSON.stringify({ qty: rep12.qty, line_sales_usd: rep12.line_sales_usd, cost_usd: rep12.cost_usd }) : 'none'}`)
  check('a return is scoped by its SALE date: a sale outside the window and a return inside it answer real zeros at 30 days, never negative; at 90 days the sale and return net to 1 unit', [a30.qty_sold, a30.revenue_usd, a30.cogs_usd, a30.profit_usd].every((value) => value === 0) && !rep12 && a90.qty_sold === 1 && a90.revenue_usd === 10 && a90.cogs_usd === 3 && a90.profit_usd === 7)

  const MUTANTS = [
    ['the window ends a day early (UTC date instead of business date)', { 'lib/inventoryCheckSalesFigures.ts': [["const to = businessToday(nowMs)", "const to = new Date(nowMs).toISOString().slice(0, 10)"]] }],
    ['the period is one day short', { 'lib/inventoryCheckSalesFigures.ts': [['(days - 1) * 86_400_000', 'days * 86_400_000']] }],
    ['cost keys leak without the grant', { 'lib/inventoryCheckSalesFigures.ts': [['const keys = withCost ?', 'const keys = true ?']] }],
    ['an invisible product gets a zero row', { 'lib/inventoryCheckSalesFigures.ts': [['ids.filter((id) => visible.has(id))', 'ids']] }],
    ['the request order is lost', { 'lib/inventoryCheckSalesFigures.ts': [['ids.filter((id) => visible.has(id)).map', '[...ids].sort((a, b) => b - a).filter((id) => visible.has(id)).map']] }],
    ['the branch is ignored', { 'lib/inventoryCheckSalesFigures.ts': [['{ branchId: String(branchId), startDate', '{ startDate']] }],
    ['a viewer without the sales field is served', { 'routes/inventoryChecks.ts': [["  if (!access.fields.sales) throw new InventoryCheckQueryError(403, 'inventory_check_field_hidden', 'sales')\n", '']] }],
    ['101 ids are accepted', { 'lib/inventoryCheckSalesFigures.ts': [['words.length > maxIds', 'words.length > maxIds + 1']] }],
    ['a period other than 30, 90, 365 is accepted', { 'lib/inventoryCheckSalesFigures.ts': [['if (!SALES_FIGURE_PERIOD_DAYS.includes(days)) invalid(\'days\')', '']] }],
  ]
  for (const [label, edits] of MUTANTS) {
    const mutant = makeApp(edits)
    let killed = false
    try {
      mutant.setUser(mutant.users.admin)
      const answer = await fetchFigures(mutant, 1, 30, ALL)
      const edge = (await fetchFigures(mutant, 1, 30, '1')).json
      const dupAnswer = await fetchFigures(mutant, 1, 30, '9,1,6,999')
      mutant.setUser(NO_COST)
      const plain = await fetchFigures(mutant, 1, 30, '1')
      mutant.setUser(NO_SALES)
      const hidden = await fetchFigures(mutant, 1, 30, '1')
      mutant.setUser(mutant.users.admin)
      const days31 = await mutant.get('/api/inventory-checks/sales-figures?branchId=1&days=31&ids=1')
      const many = await mutant.get(url(1, 30, Array.from({ length: 101 }, (_, i) => i + 1).join(',')))
      const branch2 = (await fetchFigures(mutant, 2, 30, '3')).json
      killed = answer.json.items.map((item) => item.id).join() !== '1,2,3,4,5,6,7,8,9,11' || edge.items[0].qty_sold !== 3 || edge.from !== dayBack(29) || edge.to !== TODAY
        || dupAnswer.json.items.map((item) => item.id).join() !== '9,1,6' || COST_KEYS.some((key) => Object.hasOwn(plain.json.items[0], key)) || hidden.status !== 403
        || days31.status !== 400 || many.status !== 400 || branch2.items[0].qty_sold !== 1 || (await fetchFigures(mutant, 2, 30, '9')).json.items[0].qty_sold !== 3
    } catch { killed = true }
    check(`mutant killed: ${label}`, killed)
  }

  console.log(`\n${checks} checks passed`)
})().catch((e) => { console.error(e); process.exit(1) })
