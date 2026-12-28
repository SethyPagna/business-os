// Stock losses per period on the Dashboard: broken, lost, not sorted and their sum, for the graph (owner, 27 Dec 2026).
//
//   1. Oracle: on random sales and removals, by day, week and month, one branch and all, the real /analytics and /reports/periods answers carry the figures of a
//      plain walk over every movement, and the periods add up to the window.
//   2. A day with a removal and no sale is there; a count, a removal that was taken back and an unpriced one are treated as the loss rule says.
//   3. Rights: without the cost right no answer holds a loss, not even its day; the gates of Reports and Sales drop every group by themselves.
//   4. Cost: the removal rows are read once per answer, as before.
//   5. Controls: five plausible wrong versions, each caught by 1 or 3.
//
// Run: node scripts/test-loss-periods-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { Hono } = require('hono')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const root = path.resolve(__dirname, '../src')
const db = openDb(loadAll())
globalThis.caches = { default: { match: async () => undefined, put: async () => {} } }
let user, statements = []
const ADMIN = { id: 1, username: 'admin', role_code: 'admin' }
const person = (permissions) => ({ id: 7, username: 'employee', role_code: 'manager', role_permissions: '{}', permissions: JSON.stringify({ dashboard: true, sales: true, reports: true, ...permissions }) })
const COST = person({ product_cost_view: true }), NO_COST = person({ product_cost_view: false })

function server(edit) {
  const modules = new Map()
  let edited = !edit
  const load = (file) => {
    if (modules.has(file)) return modules.get(file).exports
    const mod = { exports: {} }; modules.set(file, mod)
    let source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
    if (edit && file.replace(/\\/g, '/').endsWith(edit[0])) { assert.equal(source.split(edit[1]).length, 2, `the edit must match once: ${edit[1]}`); source = source.replace(edit[1], () => edit[2]); edited = true }
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
    new Function('require', 'module', 'exports', code)((name) => {
      if (name === '../lib/auth') return { requireAuth: async (c, next) => { c.set('user', user); return next() } }
      if (name === '../lib/db' || name === './db') return { ...load(path.join(root, 'lib/db.ts')), getDb: () => ({ ...db, prepare: (sql) => { statements.push(sql); return db.prepare(sql) } }) }
      if (name.startsWith('.')) return load(path.resolve(path.dirname(file), `${name}.ts`))
      return require(name)
    }, mod, mod.exports)
    return mod.exports
  }
  const app = new Hono()
  app.onError((error) => { throw error })
  app.route('/', load(path.join(root, 'routes/compat.ts')).default)
  const reports = load(path.join(root, 'routes/reports.ts'))
  app.route('/reports', reports.default)
  if (edit?.[0] === 'lib/telegram.ts') load(path.join(root, 'lib/telegram.ts'))
  assert.ok(edited, `the edit reached ${edit?.[0]}`)
  const env = { DB: {}, CACHE: { get: async () => null, put: async () => {} } }
  const get = async (endpoint, query, as) => {
    user = as; statements = []
    const waits = [], response = await app.request(`http://local.test${endpoint}?${new URLSearchParams(query)}`, {}, env, { waitUntil: (work) => waits.push(work), passThroughOnException() {} })
    await Promise.all(waits)
    assert.equal(response.status, 200, `${endpoint} ${JSON.stringify(query)}`)
    return response.json()
  }
  return { get, env, telegram: () => load(path.join(root, 'lib/telegram.ts')), gateTotals: reports.gateTotals, gateSales: () => load(path.join(root, 'routes/sales.ts')).gateSalesReportMoney }
}

let state = 11
const rnd = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648 }
const pick = (list) => list[Math.floor(rnd() * list.length)]
const at = (dayOffset) => new Date(Date.parse('2026-08-28T17:00:00Z') + dayOffset * 86400e3 + Math.floor(rnd() * 86400) * 1e3).toISOString().slice(0, 19).replace('T', ' ')
let movements = []

function fill() {
  movements = []
  seedStockFixture(db, () => {
    db.exec("DELETE FROM return_items; DELETE FROM sale_items; DELETE FROM sales; DELETE FROM inventory_movements; DELETE FROM product_batches; INSERT OR IGNORE INTO branches (id, name) VALUES (1, 'Main'), (2, 'Second'); INSERT OR IGNORE INTO products (id, name, unit, is_active) VALUES (1, 'Item', 'pcs', 1)")
    db.exec("INSERT INTO product_batches (id, variant_product_id, batch_key, received_at, unit_cost_usd) VALUES (1, 1, 'a', '2026-08-01', 3.3333)")
    for (let id = 1; id <= 14; id += 1) {
      const branch = pick([1, 2]), total = pick([10, 7.35, 0.99])
      db.prepare("INSERT INTO sales (id, receipt_number, created_at, sale_status, branch_id, branch_name, subtotal_usd, total_usd, payment_method) VALUES (?,?,?,'completed',?,'B',?,?,'Cash')").run([id, `T-${id}`, at(pick([1, 2, 3, 9, 20, 40])), branch, total, total])
      db.prepare("INSERT INTO sale_items (sale_id, product_id, product_name, quantity, applied_price_usd, total_usd, cost_price_usd) VALUES (?,1,'Item',1,?,?,0.4)").run([id, total, total])
    }
    // One day has a cancelled sale and nothing else.
    db.prepare("INSERT INTO sales (id, receipt_number, created_at, sale_status, branch_id, branch_name, subtotal_usd, total_usd, payment_method) VALUES (15,'T-15',?,'cancelled',1,'B',5,5,'Cash')").run(['2026-09-16 05:00:00'])
    // Two sales profit has no cost of: one of $0, and one whose line has no recorded cost.
    for (const [id, total, cost] of [[16, 0, 0.4], [17, 10, null]]) {
      db.prepare("INSERT INTO sales (id, receipt_number, created_at, sale_status, branch_id, branch_name, subtotal_usd, total_usd, payment_method) VALUES (?,?,'2026-08-30 05:00:00','completed',1,'B',?,?,'Cash')").run([id, `T-${id}`, total, total])
      db.prepare("INSERT INTO sale_items (sale_id, product_id, product_name, quantity, applied_price_usd, total_usd, cost_price_usd) VALUES (?,1,'Item',1,?,?,?)").run([id, total, total, cost])
    }
    db.exec("INSERT INTO sale_items (sale_id, product_id, product_name, quantity, applied_price_usd, total_usd, cost_price_usd) VALUES (15,1,'Item',1,5,5,0.4)")
    // Returns 101 and 102 belong to sales that count, 103 to the cancelled sale, 104 has no sale, 105 is cancelled itself, 106 and 107 belong to the two sales above.
    for (const [id, sale, status] of [[101, 1, 'completed'], [102, 2, 'completed'], [103, 15, 'completed'], [104, null, 'completed'], [105, 3, 'cancelled'], [106, 16, 'completed'], [107, 17, 'completed']]) {
      db.prepare("INSERT OR REPLACE INTO returns (id, sale_id, status, return_scope) VALUES (?, ?, ?, 'customer')").run([id, sale, status])
      db.prepare("INSERT INTO return_items (return_id, sale_item_id, product_id, product_name, quantity, applied_price_usd, total_usd, cost_price_usd, stock_action, return_to_stock, branch_id) VALUES (?, (SELECT MIN(id) FROM sale_items WHERE sale_id = ?), 1, 'Item', 1, 0, 0, 0.4, 'damaged', 0, 1)").run([id, sale])
    }
    for (let id = 1; id <= 46; id += 1) {
      const row = { id, branch_id: pick([1, 1, 2]), movement_type: pick(['remove', 'remove', 'remove', 'write_off', 'sale', 'transfer_out']), quantity: pick([1, 2, 5, 0.5]), unit_cost_usd: pick([null, 0, 1.2345, 8]), batch_id: pick([null, null, 1]),
        removal_kind: pick(['broken', 'broken', 'lost', 'lost', 'count', null]), created_at: at(pick([0, 1, 2, 2, 5, 6, 9, 21, 40, 41])), reference_id: null }
      // Goods a customer brought back broken and that were thrown away with the return.
      if (id > 40) Object.assign(row, { movement_type: pick(['write_off', 'write_off', 'remove']), reference_id: String(pick([101, 101, 101, 102, 102, 103, 104, 105, 106, 107])), removal_kind: 'broken' })
      else if (id > 30 && rnd() < 0.6) Object.assign(row, { movement_type: 'add', reference_id: `revert:${id - 30}`, removal_kind: null })
      movements.push(row)
      db.prepare('INSERT INTO inventory_movements (id, product_id, branch_id, movement_type, quantity, unit_cost_usd, total_cost_usd, batch_id, removal_kind, created_at, reference_id) VALUES (?,1,?,?,?,?,NULL,?,?,?,?)')
        .run([row.id, row.branch_id, row.movement_type, row.quantity, row.unit_cost_usd, row.batch_id, row.removal_kind, row.created_at, row.reference_id])
    }
  })
}

const dayOf = (text) => new Date(Date.parse(`${text.replace(' ', 'T')}Z`) + 7 * 3600e3).toISOString().slice(0, 10)
function periodOf(day, granularity) {
  if (granularity === 'month') return day.slice(0, 7)
  if (granularity === 'day') return day
  const date = new Date(`${day}T00:00:00Z`)
  return new Date(date.getTime() - ((date.getUTCDay() + 6) % 7) * 86400e3).toISOString().slice(0, 10)
}
function walk({ startDate, endDate, branchId, granularity }) {
  const periods = new Map()
  for (const row of movements) {
    const day = dayOf(row.created_at)
    if (!['remove', 'write_off'].includes(row.movement_type) || row.removal_kind === 'count' || day < startDate || day > endDate || (branchId && row.branch_id !== Number(branchId))) continue
    if (movements.some((other) => other.reference_id === `revert:${row.id}`)) continue
    const sum = periods.get(periodOf(day, granularity)) ?? { usd: 0, broken: 0, lost: 0, unsorted: 0, qty: 0, unvalued: 0, returned: 0, returnedQty: 0 }
    periods.set(periodOf(day, granularity), sum)
    const unit = row.unit_cost_usd ?? (row.batch_id ? 3.3333 : null)
    // Profit already carries the cost of what came back broken, as long as the sale and the return count and that sale brought its cost into profit.
    if (row.movement_type === 'write_off' && ['101', '102'].includes(row.reference_id)) { sum.returned += (unit ?? 0) * row.quantity; sum.returnedQty += row.quantity; continue }
    sum.qty += row.quantity
    if (unit === null) { sum.unvalued += 1; continue }
    sum.usd += unit * row.quantity; sum[row.removal_kind ?? 'unsorted'] += unit * row.quantity
  }
  return [...periods].sort(([a], [b]) => (a < b ? -1 : 1)).map(([period, sum]) => ({ period, ...sum }))
}
const near = (a, b, places = 4) => Math.abs((a ?? NaN) - b) <= 1.01 * 10 ** -places
// The rounded groups add up to the rounded sum, so one of them may carry a unit of the last place more.
const part = (a, b, places = 4) => Math.abs((a ?? NaN) - b) <= 1.51 * 10 ** -places
const agrees = (row, right, places) => row && near(row.removal_loss_usd, right.usd, places) && part(row.removal_loss_broken_usd, right.broken, places) && part(row.removal_loss_lost_usd, right.lost, places)
  && part(row.removal_loss_unsorted_usd, right.unsorted, places) && near(row.removal_loss_qty, right.qty, 2) && near(row.removal_loss_returned_usd, right.returned, places) && near(row.removal_loss_returned_qty, right.returnedQty, 2) && row.removal_loss_unvalued_rows === right.unvalued

async function rounds(app, count, seed) {
  state = seed
  const found = { compared: 0, different: 0, leaked: 0, alone: 0, returned: 0, reads: new Set() }
  for (let round = 0; round < count; round += 1) {
    fill()
    const query = { startDate: '2026-08-29', endDate: pick(['2026-08-31', '2026-09-20', '2026-10-31']), granularity: pick(['day', 'week', 'month']), ...(rnd() < 0.4 ? { branchId: pick(['1', '2']) } : {}) }
    const right = walk(query), sum = right.reduce((all, row) => ({ usd: all.usd + row.usd, broken: all.broken + row.broken, lost: all.lost + row.lost, unsorted: all.unsorted + row.unsorted, qty: all.qty + row.qty, unvalued: all.unvalued + row.unvalued, returned: all.returned + row.returned, returnedQty: all.returnedQty + row.returnedQty }), { usd: 0, broken: 0, lost: 0, unsorted: 0, qty: 0, unvalued: 0, returned: 0, returnedQty: 0 })
    for (const as of [ADMIN, COST]) {
      const board = await app.get('/analytics', query, as)
      found.reads.add(statements.filter((sql) => /FROM inventory_movements m\b/.test(sql)).length)
      const report = await app.get('/reports/periods', query, as)
      found.compared += 1
      if (sum.returned > 0) found.returned += 1
      const sold = new Set(board.periodData.map((row) => row.period)), rows = board.lossPeriods ?? []
      found.alone += right.filter((row) => !sold.has(row.period)).length
      const same = rows.length === right.length && right.every((row, index) => rows[index].period === row.period && agrees(rows[index], row))
        && agrees(board.totals, sum, 2) && near(board.totals.profit_after_losses_usd, board.totals.profit_usd - board.totals.removal_loss_usd, 2)
        && right.every((row) => agrees(report.rows.find((other) => other.period === row.period), row))
        && report.rows.every((row) => right.some((other) => other.period === row.period) || row.removal_loss_usd === 0)
      if (!same) found.different += 1
    }
    const every = (await app.get('/reports/periods', query, ADMIN)).rows.filter((row) => row.tx_count || row.cancelled_tx_count).map((row) => row.period)
    for (const endpoint of ['/analytics', '/reports/periods']) {
      const answer = await app.get(endpoint, query, NO_COST)
      const text = JSON.stringify(answer), days = (answer.periodData ?? answer.rows).filter((row) => (row.tx_count ?? row.count) === 0 && !row.void_count && !row.cancelled_tx_count && !row.gross_sales_usd)
      if (answer.rows && String(answer.rows.map((row) => row.period)) !== String(every)) found.different += 1
      if (/removal_loss|after_losses|lossPeriods/.test(text) || days.length) found.leaked += 1
    }
  }
  return found
}

// Telegram, from the stored rows to the text: a day whose only loss has no recorded cost still says so, in units. Three units left in one row.
async function telegramLosses(app) {
  seedStockFixture(db, () => {
    db.exec('DELETE FROM return_items; DELETE FROM returns; DELETE FROM sale_items; DELETE FROM sales; DELETE FROM inventory_movements')
    db.exec("INSERT INTO inventory_movements (id, product_id, branch_id, movement_type, quantity, unit_cost_usd, total_cost_usd, removal_kind, created_at) VALUES (1, 1, 1, 'remove', 3, NULL, NULL, 'broken', '2026-09-05 03:00:00')")
  })
  const telegram = app.telegram(), lossLines = (text) => text.split('\n').filter((line) => /loss/i.test(line))
  const shift = { id: 1, revision: 1, shift_code: 'S-1', scope_mode: 'shop_wide', user_id: 7, user_name: 'Cashier', branch_id: 1, branch_name: 'Main', business_date: '2026-09-05', opened_at: '2026-09-05 01:00:00', closed_at: '2026-09-05 13:00:00',
    opening_float_usd: 0, opening_float_khr: 0, additional_cash_usd: 0, additional_cash_khr: 0, closing_counted_usd: 0, closing_counted_khr: 0, status: 'closed' }
  const day = await telegram.telegramCommandReply(app.env, '/report 2026-09-05', Date.parse('2026-09-06T03:00:00Z'))
  const overview = telegram.formatShiftOverview('Shop', shift, await telegram.shiftOverviewFigures(app.env, shift))
  return [lossLines(day), lossLines(overview)]
}

async function main() {
  const app = server()
  const found = await rounds(app, 40, 11)
  assert.deepEqual([found.different, found.leaked], [0, 0], JSON.stringify(found))
  assert.ok(found.alone > 30, 'days with a loss and no sale were met')
  assert.ok(found.returned > 30, 'broken goods from returns were met')
  assert.deepEqual([...found.reads], [1], 'the removal rows are read once for the cards and the graph')
  console.log(`ok  ${found.compared} answers of the Dashboard and Reports equal the plain walk; ${found.alone} periods had a loss and no sale; one read of the removals each`)

  const groups = { removal_loss_usd: 3, removal_loss_qty: 3, removal_loss_unvalued_rows: 0, removal_loss_broken_usd: 1, removal_loss_lost_usd: 2, removal_loss_unsorted_usd: 0, removal_loss_broken_qty: 1, removal_loss_lost_qty: 2, removal_loss_unsorted_qty: 0, revenue_after_losses_usd: 7, profit_after_losses_usd: 2 }
  const row = { revenue_usd: 10, cost_usd: 5, profit_usd: 5, ...groups }
  assert.deepEqual([app.gateTotals(row, false, false, 2, false), app.gateSales()(row, false, false, false)], [{ revenue_usd: 10 }, { revenue_usd: 10 }])
  for (const [key, value] of Object.entries(groups)) assert.equal(app.gateTotals(row, false, true, 2, true)[key], value, key)
  console.log('ok  both gates drop every group without the cost right, and keep every group with it')

  const said = await telegramLosses(app)
  assert.deepEqual(said.map((lines) => lines.length === 1 && /: \$0\.00, 3 pcs without a cost/.test(lines[0])), [true, true], JSON.stringify(said))
  for (const [name, from, to] of [
    ['the text reads another name than the figures carry', '!(Number(figures?.removalLossUnvaluedUnits) > 0)) return returned', '!(Number((figures as any)?.removalLossUnvaluedRows) > 0)) return returned'],
  ]) {
    const wrong = await telegramLosses(server(['lib/telegram.ts', from, to]))
    assert.deepEqual(wrong, [[], []], `control not caught: ${name}`)
  }
  console.log('ok  the day report and the overview after a shift say "$0.00, 3 pcs without a cost" for three units without a recorded cost, and a lost name is caught')

  const CONTROLS = {
    'the graph shows the day of the server clock': ['lib/salesAnalytics.ts', "(row) => periodKeyFor({ id: 0, created_at: row.created_at }, granularity), BUCKET_MONEY_PLACES)]", '(row) => String(row.created_at).slice(0, 10), BUCKET_MONEY_PLACES)]'],
    'every range is drawn by day': ['lib/salesAnalytics.ts', "(row) => periodKeyFor({ id: 0, created_at: row.created_at }, granularity), BUCKET_MONEY_PLACES)]", "(row) => periodKeyFor({ id: 0, created_at: row.created_at }, 'day'), BUCKET_MONEY_PLACES)]"],
    'a return of a $0 sale is left out of the losses': ['lib/removalLosses.ts', 'AND ${SALE_IN_PROFIT} AND si.cost_price_usd IS NOT NULL', 'AND si.cost_price_usd IS NOT NULL'],
    'a return of a line without a cost is left out of the losses': ['lib/removalLosses.ts', 'AND ${SALE_IN_PROFIT} AND si.cost_price_usd IS NOT NULL', 'AND ${SALE_IN_PROFIT}'],
    'broken goods from returns are counted twice': ['lib/removalLosses.ts', 'if (Number(row.cost_in_profit) === 1) {', 'if (false) {'],
    'a count is a loss': ['lib/removalLosses.ts', "`${alias}.removal_kind IS NOT 'count'`", '`1 = 1`'],
    'only days with a sale show a loss': ['routes/compat.ts', '? { lossPeriods } : {})', '? { lossPeriods: lossPeriods.filter((row) => periodData.some((sold) => sold.period === row.period)) } : {})'],
    'Reports shows everyone the day of a loss': ['routes/reports.ts', 'filter((row) => costs || row.tx_count > 0', 'filter((row) => true || row.tx_count > 0'],
    'a day with only a cancelled sale is left out': ['routes/reports.ts', ' || row.cancelled_tx_count > 0', ''],
    'the losses reach everyone': ['routes/compat.ts', '...(canViewCosts && lossPeriods ?', '...(lossPeriods ?'],
  }
  for (const [name, edit] of Object.entries(CONTROLS)) {
    const wrong = await rounds(server(edit), name.includes('cancelled') ? 40 : 12, 11)
    assert.ok(wrong.different + wrong.leaked > 0, `control not caught: ${name}`)
    console.log(`ok  control caught: ${name} (${wrong.different} different, ${wrong.leaked} leaked)`)
  }

  // A database without migration 0343: no loss figure anywhere, and every other figure as it was. Never a made-up 0.
  state = 11; fill()
  const query = { startDate: '2026-08-29', endDate: '2026-10-31', granularity: 'day' }, sales = (answer) => JSON.stringify([answer.periodData, answer.totals.revenue_usd, answer.totals.profit_usd, answer.byPayment])
  const before = await app.get('/analytics', query, ADMIN)
  db.exec('DROP INDEX idx_inventory_movements_unsorted_loss; ALTER TABLE inventory_movements DROP COLUMN removal_kind')
  const old = await app.get('/analytics', query, ADMIN), report = await app.get('/reports/periods', query, ADMIN)
  assert.ok(before.lossPeriods.length > 0 && !/removal_loss|after_losses|lossPeriods/.test(JSON.stringify([old, report.rows])), 'no loss figure without the column')
  assert.equal(sales(old), sales(before))
  console.log('ok  without migration 0343 the pages answer as before, without losses')
  console.log('PASS test-loss-periods-pure')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
