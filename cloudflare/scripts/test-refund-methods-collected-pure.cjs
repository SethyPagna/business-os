// "Collected by payment method" and refunds that name their methods (owner, 27 Dec 2026; returns.refund_payments, migration 0345).
//
//   1. Oracle: on random sales and returns the two breakdowns (Sales, day report and shift; Reports by payment method) equal a plain walk: a sale adds to its own
//      method, a refund leaves the methods it was paid with, a refund without a list leaves the method of the sale as before.
//   2. The methods always add up to the collected total, which is the same with and without the lists; so are revenue, refunds and the number of sales per method.
//   3. Both ways to read (report_atomic_long off and on) give the same rows, and a database without the columns is read as before.
//   4. Controls: seven plausible wrong versions, each caught by 1 or 2.
//
// Run: node scripts/test-refund-methods-collected-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const { makeKernelWorld } = require('./harness/kernel_sqlite_world.cjs')

let state = 5
const rnd = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648 }
const pick = (list) => list[Math.floor(rnd() * list.length)]
const round = (value, places) => Math.round((value + Number.EPSILON) * 10 ** places) / 10 ** places
const FILTERS = { startDate: '2026-12-01', endDate: '2026-12-31', branchId: null }
const SCHEMA = `ALTER TABLE returns ADD COLUMN owed_reduction_usd REAL NOT NULL DEFAULT 0; ALTER TABLE returns ADD COLUMN refund_currency TEXT; ALTER TABLE sales ADD COLUMN amount_paid_khr REAL DEFAULT 0; ALTER TABLE sales ADD COLUMN exchange_rate REAL;`
// The switch report_atomic_long as if it were on: the harness has no switch module.
const IN_ONE_BATCH = { file: 'src/lib/salesAnalytics.ts', from: "  try { router = await import('./reportAtomicSwitch') } catch { return legacy() }\n", to: '  if (atomic) return atomic()\n  router = null as never\n' }
const COLUMNS = 'ALTER TABLE returns ADD COLUMN refund_payments TEXT; ALTER TABLE returns ADD COLUMN refund_rate REAL;'

function world(options = {}) {
  const made = makeKernelWorld({ patches: [...(options.patches ?? []), ...(options.atomic ? [IN_ONE_BATCH] : [])] })
  made.sqlite.exec(SCHEMA + (options.old ? '' : COLUMNS))
  return made
}

/** Sales with returns; each return names no methods (an old one), one or several, in dollars, riel or both. */
function shop() {
  const sales = [], returns = []
  for (let id = 1; id <= 25; id += 1) {
    const total = pick([5, 12.5, 20, 99.99]), status = pick(['completed', 'completed', 'completed', 'awaiting_payment', 'cancelled'])
    sales.push({ id, total, status, method: pick(['Cash', 'Cash', 'ABA', 'aba', 'Cash + ABA', ' Wing ', '', null]), paid: status === 'awaiting_payment' ? pick([0, round(total / 2, 2)]) : total })
    if (rnd() < 0.5) continue
    const value = round(total * pick([0.25, 0.5, 1]), 2), owed = status === 'awaiting_payment' ? Math.min(value, round(total - sales.at(-1).paid, 2)) : 0
    const rate = pick([4000, 4080, 4100]), due = round(value - owed, 2), first = round(due * pick([0, 0.3, 0.5]), 2), riel = Math.floor(((due - first) * rate) / 100) * 100
    const parts = pick(['old', 'one', 'riel', 'two'])
    returns.push({ id: returns.length + 1, sale: id, value, owed, rate, cancelled: rnd() < 0.15,
      list: parts === 'old' ? null : due === 0 ? [] : parts === 'one' ? [{ method: pick(['Cash', 'ABA', 'Pi Pay']), amount_usd: due, amount_khr: 0, cash: 1 }]
        : parts === 'riel' ? [{ method: 'Cash', amount_usd: first, amount_khr: riel, cash: 1 }]
          : [{ method: 'aba', amount_usd: first, amount_khr: 0, cash: 0 }, { method: 'Cash', amount_usd: 0, amount_khr: riel, cash: 1 }] })
  }
  return { sales, returns }
}
function fill({ sqlite }, { sales, returns }, old) {
  sqlite.exec('DELETE FROM sales; DELETE FROM returns')
  for (const sale of sales) sqlite.prepare("INSERT INTO sales (id, created_at, sale_status, branch_id, branch_name, payment_method, receipt_number, subtotal_usd, total_usd, amount_paid_usd) VALUES (?, '2026-12-10 05:00:00', ?, 1, 'Main', ?, ?, ?, ?, ?)").run(sale.id, sale.status, sale.method, `R${sale.id}`, sale.total, sale.total, sale.paid)
  for (const row of returns) {
    sqlite.prepare("INSERT INTO returns (id, sale_id, status, total_refund_usd, owed_reduction_usd, refund_currency) VALUES (?, ?, ?, ?, ?, 'USD')").run(row.id, row.sale, row.cancelled ? 'cancelled' : 'completed', row.value, row.owed)
    if (!old && row.list) sqlite.prepare('UPDATE returns SET refund_payments = ?, refund_rate = ? WHERE id = ?').run(JSON.stringify(row.list), row.rate, row.id)
  }
}

/** Method (without case) to money collected, sales and revenue. */
function walk({ sales, returns }, lists = true) {
  const methods = new Map()
  const of = (method) => { const key = (String(method ?? '').trim() || 'Unknown').toLowerCase(), found = methods.get(key) ?? { collected: 0, sales: 0, revenue: 0 }; methods.set(key, found); return found }
  for (const sale of sales) {
    if (sale.status === 'cancelled') continue
    const own = of(sale.method), back = returns.filter((row) => row.sale === sale.id && !row.cancelled)
    own.sales += 1
    own.revenue += sale.total - back.reduce((sum, row) => sum + row.value, 0)
    own.collected += sale.paid
    for (const row of back) {
      const due = row.value - row.owed
      if (!row.list?.length || !lists) { own.collected -= due; continue }
      const worth = row.list.map((part) => part.amount_usd + part.amount_khr / row.rate), left = due - worth.reduce((sum, usd) => sum + usd, 0)
      row.list.forEach((part, index) => { of(part.method).collected -= worth[index] + (worth[index] === Math.max(...worth) ? left : 0) })
    }
  }
  return methods
}
const near = (a, b) => Math.abs(a - b) <= 0.0006
async function answers(made) {
  const rows = await made.analytics.getPaymentMethodBreakdown(made.env, FILTERS), report = await made.analytics.getSalesGroupedReport(made.env, FILTERS, 'payment_method')
  const merged = new Map()
  for (const row of rows) { const key = row.payment_method.toLowerCase(), found = merged.get(key) ?? { collected: 0, sales: 0 }; found.collected += row.collected_usd; found.sales += row.tx_count; merged.set(key, found) }
  return { rows, merged, report, grouped: new Map(report.rows.map((row) => [(row.label || 'Unknown').toLowerCase(), row])), total: report.totals.collected_total_usd }
}

async function rounds(options, count, seed) {
  state = seed
  const made = world(options), found = { compared: 0, different: 0, moved: 0, onlyRefunds: 0 }
  for (let round = 0; round < count; round += 1) {
    const data = shop(), right = walk(data, !options.old)
    fill(made, data, options.old)
    let same = false
    try {
      const now = await answers(made), keys = [...right.keys()], live = (map, sold) => [...map].filter(([, row]) => sold(row) || Math.abs(row.collected ?? row.collected_total_usd) > 0.0006).map(([key]) => key).sort()
      const expected = live(right, (row) => row.sales)
      same = String(live(now.merged, (row) => row.sales)) === String(expected) && String(live(now.grouped, (row) => row.tx_count)) === String(expected)
        && keys.every((key) => near(now.merged.get(key)?.collected ?? 0, right.get(key).collected) && near(now.grouped.get(key)?.collected_total_usd ?? 0, right.get(key).collected)
          && (now.merged.get(key)?.sales ?? 0) === right.get(key).sales && (now.grouped.get(key)?.tx_count ?? 0) === right.get(key).sales && near(now.grouped.get(key)?.revenue_usd ?? 0, right.get(key).revenue))
        && [...now.merged.values()].reduce((sum, row) => sum + row.collected, 0).toFixed(4) === now.total.toFixed(4)
        && now.report.rows.reduce((sum, row) => sum + row.collected_total_usd, 0).toFixed(4) === now.total.toFixed(4)
        && now.report.rows.every((row) => row.label !== undefined && Number.isFinite(row.collected_total_usd))
      const before = walk(data, false)
      found.moved += keys.filter((key) => !near(right.get(key).collected, before.get(key)?.collected ?? 0)).length
      found.onlyRefunds += keys.filter((key) => !right.get(key).sales && right.get(key).collected < 0).length
    } catch (error) { if (!options.patches) throw error }
    found.compared += 1
    if (!same) found.different += 1
  }
  return found
}

async function main() {
  for (const [name, options] of [['read in passes', {}], ['read in one batch', { atomic: true }], ['a database without the columns', { old: true }]]) {
    const found = await rounds(options, 60, 5)
    assert.equal(found.different, 0, `${name}: ${JSON.stringify(found)}`)
    if (!options.old) assert.ok(found.moved > 100 && found.onlyRefunds > 5, JSON.stringify(found))
    console.log(`ok  ${name}: ${found.compared} shops equal the plain walk (${found.moved} methods moved, ${found.onlyRefunds} with refunds alone)`)
  }

  // By hand: 12.50 + 28.00 paid in cash. $12.50 back as $5 cash, 20,500 riel (= $5 at 4100) cash and $2.50 ABA; $3 back on the other, no list.
  // Cash keeps 40.50 - 10 - 3 = 27.50, ABA -2.50, together 25.00 = 40.50 - 15.50. "Refunds" stays with the method of the sale.
  const hand = world()
  fill(hand, { sales: [{ id: 1, total: 12.5, status: 'completed', method: 'Cash', paid: 12.5 }, { id: 2, total: 28, status: 'completed', method: 'Cash', paid: 28 }],
    returns: [{ id: 1, sale: 1, value: 12.5, owed: 0, rate: 4100, list: [{ method: 'Cash', amount_usd: 5, amount_khr: 20500 }, { method: 'ABA', amount_usd: 2.5, amount_khr: 0 }] },
      { id: 2, sale: 2, value: 3, owed: 0, rate: 4100, list: null }] })
  const shown = await answers(hand)
  assert.deepEqual(['cash', 'aba'].map((key) => [shown.grouped.get(key).refund_usd, shown.grouped.get(key).collected_total_usd]), [[15.5, 27.5], [0, -2.5]])
  assert.equal(shown.total, 25)
  console.log('ok  by hand: cash kept 27.50, ABA -2.50, together 25.00')

  const file = 'src/lib/salesAnalytics.ts'
  const CONTROLS = {
    'the refund stays on the method of the sale': ['usd: ReportExactDecimal.zero().subtract(part.usd) }))]', 'usd: ReportExactDecimal.zero() }))]'],
    'riel counts at another rate': ['/ (num(row.refund_rate) || 1))', '/ 4000)'],
    'the few riel left are lost': ['largest.usd = largest.usd.add(paid.subtract(', 'largest.usd.add(paid.subtract('],
    'the debt that was lowered is paid out too': [".subtract(reportQ4(row.owed_reduction_usd))\n    const largest", '\n    const largest'],
    'a method without a sale is left out of Reports': ["  if (groupBy === 'payment_method') for (", "  if (groupBy === 'payment_method') for (const { method, usd } of []) void method, usd\n  if (groupBy === ('never' as string)) for ("],
    'ABA and aba are two methods': ['[...methods.keys()].find((known) => known.toLowerCase() === move.method.toLowerCase()) ?? move.method', 'move.method'],
  }
  for (const [name, [from, to]] of Object.entries(CONTROLS)) {
    if (name.startsWith('ABA')) continue
    const wrong = await rounds({ patches: [{ file, from, to }] }, 25, 5)
    assert.ok(wrong.different > 0, `control not caught: ${name}`)
    console.log(`ok  control caught: ${name} (${wrong.different} of ${wrong.compared})`)
  }
  const lost = { patches: [{ file, from: "groups.push({ kind: 'returns', sql: `SELECT r.id,r.sale_id,r.total_refund_usd,r.status,r.return_scope${returnDebt}${returnMethods}", to: "groups.push({ kind: 'returns', sql: `SELECT r.id,r.sale_id,r.total_refund_usd,r.status,r.return_scope${returnDebt}" }] }
  assert.deepEqual([(await rounds(lost, 10, 5)).different, (await rounds({ ...lost, atomic: true }, 10, 5)).different], [0, 10], 'the batch is the way that was read, and it needs the columns')
  console.log('ok  control caught: the batch forgets the methods')
  // The label of the shop's own method wins, so a refund by "aba" stands in the row "ABA".
  const labels = async (patches) => {
    const made = world({ patches })
    fill(made, { sales: [{ id: 1, total: 10, status: 'completed', method: 'ABA', paid: 10 }], returns: [{ id: 1, sale: 1, value: 4, owed: 0, rate: 4000, list: [{ method: 'aba', amount_usd: 4, amount_khr: 0 }] }] })
    return (await answers(made)).rows.map((row) => [row.payment_method, row.collected_usd])
  }
  const [from, to] = CONTROLS['ABA and aba are two methods']
  assert.deepEqual(await labels([]), [['ABA', 6]])
  assert.equal((await labels([{ file, from, to }])).length, 2)
  console.log('ok  control caught: ABA and aba are two methods')
  // A stored list that is not a list of payments is refused with the report's own error. It never becomes a wrong figure.
  for (const list of [[null], ['ABA'], {}]) {
    const made = world({})
    fill(made, { sales: [{ id: 1, total: 10, status: 'completed', method: 'ABA', paid: 10 }], returns: [{ id: 1, sale: 1, value: 4, owed: 0, rate: 4000, list }] })
    await assert.rejects(answers(made), (error) => error.name === 'ReportMoneyPrecisionError' || error.constructor.name === 'ReportMoneyPrecisionError', JSON.stringify(list))
  }
  console.log('ok  a stored list that is not one is refused by name')
  console.log('PASS test-refund-methods-collected-pure')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
