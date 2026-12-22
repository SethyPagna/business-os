'use strict'
// A stored sales day (lib/salesDailyPayload.ts) is only right if the days ADD UP to the kernel's own answer for the window. This test builds randomised snapshots
// (5 business days, 2 branches, anonymous and named customers, Not Paid and riel sales, voided sales, returns booked on a later date, lines with and without a cost)
// and proves, against the kernel's own functions run on the SAME snapshot:
//   1. additivity: foldStoredDays(day payloads) equals the kernel's aggregation of the whole window, every section, as exact text; and every finished figure
//      (totals, trend rows, the dashboard cards, the product rankings) equals what the kernel's finishing gives the snapshot. A day's payload also equals the payload
//      built from that day's sales alone (a day is a function of its own sales).
//   2. the same with a one-branch filter (the kernel's own filter: sales, voided sales and their lines/returns of that branch).
//   3. a payload survives text and back (encode/decode), and a customer anonymous AFTER the day was stored folds at read time.
//   4. the business day: the JS day equals the trigger's COALESCE(date(created_at,'+7 hours'),'') for every created_at form, and NULL / unreadable never throws.
//   5. mutants, each run against the same checks and required to turn them red: a dropped section key, customers keyed by the folded id, a return booked on its
//      own date, a sale counted in two days.
// Run (from cloudflare/): node scripts/test-sales-daily-payload-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { DatabaseSync } = require('node:sqlite')
const { createLoader, SRC } = require('./harness/sales-daily-load.cjs')

const loader = createLoader(new Map([[path.normalize(path.join(SRC, 'lib/db.ts')), { getDb: () => { throw new Error('this test reads no database') } }]]))
const A = loader.src('lib/salesAnalytics.ts')
const T = loader.src('lib/salesDailyTotals.ts')
const P = loader.src('lib/salesDailyPayload.ts')

let passed = 0
const check = (name, run) => { run(); passed += 1; console.log(`PASS ${name}`) }

// ---- a seeded generator (the same snapshot every run) ---------------------------------------------------------------------------------------------------
function rng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296 } }
const money2 = (x) => Math.round(x * 100) / 100

const DAYS = ['2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14']
const BRANCHES = [{ id: 1, name: 'LC Store' }, { id: 2, name: 'LC Shop' }]
const PRODUCTS = [[1, 'Soap', 2.5], [2, 'Cream', 6], [3, 'Oil', 11.25], [4, 'Mask', 1.5], [5, 'Brush', 3], [null, 'Loose gift', 1], [null, 'loose Gift ', 1]]
const PAYMENTS = ['Cash', 'ABA', 'cash ', 'Card', '']
const CUSTOMERS = [[null, ''], [7, 'Sok'], [8, 'Dara'], [9, 'Anon nine'], [10, 'Mony']]

function makeSnapshot(seed, options = {}) {
  const next = rng(seed)
  const pick = (list) => list[Math.floor(next() * list.length)]
  const sales = [], voidSales = [], items = [], returns = [], returnItems = []
  let itemId = 0, returnId = 0, returnItemId = 0
  const count = options.sales ?? 70
  for (let id = 1; id <= count; id += 1) {
    const day = options.days ? pick(options.days) : pick(DAYS)
    const hour = Math.floor(next() * 24)
    const created = `${day}T${String(hour).padStart(2, '0')}:${String(Math.floor(next() * 60)).padStart(2, '0')}:${String(Math.floor(next() * 60)).padStart(2, '0')}.000Z`
    const branch = next() < 0.04 ? null : pick(BRANCHES)
    const [customerId, customerName] = pick(CUSTOMERS)
    const base = {
      id, created_at: created, branch_id: branch ? branch.id : null, branch_name: branch ? branch.name : '', cashier_id: 1 + Math.floor(next() * 2), cashier_name: 'Cashier',
      customer_id: customerId, customer_name: customerName, customer_phone: '', payment_method: pick(PAYMENTS),
      customer_is_anonymous: customerId === 9 && !options.noAnonymous ? 1 : 0,
    }
    if (next() < 0.1) { voidSales.push({ ...base, sale_status: 'cancelled' }); continue }
    const lines = []
    for (let n = 1 + Math.floor(next() * 3); n > 0; n -= 1) {
      const [productId, name, price] = pick(PRODUCTS)
      const quantity = pick([1, 1, 2, 3, 0.5])
      lines.push({ id: (itemId += 1), sale_id: id, product_id: productId, product_name: next() < 0.05 ? '' : name, quantity, total_usd: money2(quantity * price),
        cost_price_usd: next() < 0.2 ? null : money2(price * 0.6), product_discount_usd: 0, manual_discount_usd: next() < 0.1 ? 0.25 : 0 })
    }
    items.push(...lines)
    const subtotal = money2(lines.reduce((acc, line) => acc + line.total_usd, 0))
    const discount = next() < 0.2 ? 0.5 : 0
    const membership = next() < 0.1 ? 0.25 : 0
    const delivery = next() < 0.15 ? 1.5 : 0
    const total = money2(subtotal - discount - membership + delivery)
    const awaiting = next() < 0.15
    const riel = next() < 0.1
    const v1 = !options.noV1 && next() < 0.25
    sales.push({
      ...base, sale_status: awaiting ? 'awaiting_payment' : 'completed', status_before_return: null, subtotal_usd: subtotal, discount_usd: discount, membership_discount_usd: membership,
      tax_usd: next() < 0.3 ? 0.1 : 0, total_usd: total, delivery_fee_usd: delivery, delivery_fee_paid_by: next() < 0.3 ? 'store' : 'customer',
      delivery_actual_cost_usd: delivery ? 1 : null, is_delivery: delivery ? 1 : 0, source_return_id: null,
      amount_paid_usd: awaiting ? money2(total * 0.2) : total, amount_paid_khr: awaiting && riel ? 4100 : 0, exchange_rate: riel ? 4100 : null,
      money_precision_version: v1 ? 1 : 0, calculated_total_usd: v1 ? total : null, rounding_adjustment_usd: 0, delivery_has_linked_fee: 0,
    })
    if (next() < 0.25) {
      const sourceLine = lines[0]
      returnId += 1
      const refund = money2(Math.min(total, sourceLine.total_usd * 0.5))
      const returnDay = pick(DAYS)
      returns.push({ id: returnId, sale_id: id, total_refund_usd: refund, status: 'completed', return_scope: 'customer', owed_reduction_usd: awaiting ? refund : 0,
        refund_currency: awaiting ? (next() < 0.5 ? null : 'USD') : 'USD', money_precision_version: 0, created_at: `${returnDay}T09:00:00.000Z`, branch_id: branch ? branch.id : null })
      returnItems.push({ id: (returnItemId += 1), return_id: returnId, cost_price_usd: next() < 0.3 ? null : 1.5, quantity: 1, stock_action: 'restock', return_to_stock: 1,
        sale_item_id: sourceLine.id, total_usd: refund })
    }
  }
  return finish({ sales, voidSales, items, returns, returnItems, deliveryFees: [] })
}
function finish(parts) {
  const legacy = parts.sales.some((s) => Number(s.money_precision_version) === 0) || parts.returns.some((r) => Number(r.money_precision_version) === 0)
  return { ...parts, precision_mode: legacy ? 'exact_recorded' : 'canonical_v1', row_count: Object.values(parts).reduce((acc, rows) => acc + rows.length, 0) }
}
const onlyBranch = (snapshot, branchId) => {
  const sales = snapshot.sales.filter((s) => s.branch_id === branchId), voidSales = snapshot.voidSales.filter((s) => s.branch_id === branchId)
  const ids = new Set(sales.map((s) => s.id))
  const returns = snapshot.returns.filter((r) => ids.has(r.sale_id))
  const returnIds = new Set(returns.map((r) => r.id))
  return finish({ sales, voidSales, items: snapshot.items.filter((i) => ids.has(i.sale_id)), returns, returnItems: snapshot.returnItems.filter((r) => returnIds.has(r.return_id)), deliveryFees: [] })
}
const subset = (snapshot, keep) => {
  const sales = snapshot.sales.filter(keep), voidSales = snapshot.voidSales.filter(keep)
  const ids = new Set(sales.map((s) => s.id))
  const returns = snapshot.returns.filter((r) => ids.has(r.sale_id))
  const returnIds = new Set(returns.map((r) => r.id))
  return finish({ sales, voidSales, items: snapshot.items.filter((i) => ids.has(i.sale_id)), returns, returnItems: snapshot.returnItems.filter((r) => returnIds.has(r.return_id)), deliveryFees: [] })
}
const onlyDay = (snapshot, day) => subset(snapshot, (s) => P.salesDailyBusinessDay(s.created_at) === day)
const anonymousIds = (snapshot) => [...new Set([...snapshot.sales, ...snapshot.voidSales].filter((s) => Number(s.customer_is_anonymous) !== 0).map((s) => s.customer_id))]
const clearAnonymous = (snapshot) => ({ ...snapshot, sales: snapshot.sales.map((s) => ({ ...s, customer_is_anonymous: 0 })), voidSales: snapshot.voidSales.map((s) => ({ ...s, customer_is_anonymous: 0 })) })
const setAnonymous = (snapshot, ids) => {
  const set = new Set(ids)
  const flag = (s) => ({ ...s, customer_is_anonymous: set.has(s.customer_id) ? 1 : 0 })
  return { ...snapshot, sales: snapshot.sales.map(flag), voidSales: snapshot.voidSales.map(flag) }
}

// ---- the kernel's own answers for a snapshot (the reference) --------------------------------------------------------------------------------------------
const text = (value) => T.exactToText(value)
function reference(snapshot) {
  const whole = A.aggregateReportSnapshot(snapshot, () => '').get('') || A.reportBucket()
  const money = Object.fromEntries(A.REPORT_EXACT_KEYS.map((key) => [key, text(whole.money[key])]))
  const counts = Object.fromEntries(['tx', 'pendingTx', 'deliveryActualCount', 'deliverySaleCount', 'cancelledTx', 'unvaluedTx', 'missingCostLines', 'knownCostLines'].map((key) => [key, whole[key]]))
  const group = (by) => {
    const identity = (row) => A.reportGroupIdentity(row, by)
    const meta = new Map([...snapshot.sales, ...snapshot.voidSales].map((row) => [identity(row).key, identity(row)]))
    return [...A.aggregateReportSnapshot(snapshot, (sale) => identity(sale).key)].map(([key, bucket]) => ({
      key, label: meta.get(key).label, entity_id: meta.get(key).entity_id, t: bucket.tx, r: text(bucket.money.recognizedNet.subtract(bucket.money.refund)),
      g: text(bucket.money.gross), sd: text(bucket.money.storeDiscount), md: text(bucket.money.membershipDiscount), rf: text(bucket.money.refund),
    })).sort((a, b) => a.key.localeCompare(b.key))
  }
  const byProduct = new Map()
  const saleById = new Map(snapshot.sales.map((s) => [s.id, s]))
  for (const item of snapshot.items) {
    const sale = saleById.get(item.sale_id)
    const id = item.product_id == null ? null : Number(item.product_id), name = String(item.product_name || '')
    const key = id == null ? `name:${name.trim().toLowerCase()}` : `id:${id}`
    const g = byProduct.get(key) || { key, id, first_line_id: item.id, first_name: name, ls: A.reportBucket().money.gross, c: A.reportBucket().money.gross, m: 0, sales: new Set() }
    const version = Number(sale.money_precision_version)
    g.ls = g.ls.add(A.reportMoney(item, 'total_usd', version))
    if (item.cost_price_usd == null) g.m += 1
    else g.c = g.c.add(A.reportMoney(item, 'cost_price_usd', version, false).multiply(loader.src('lib/reportMoneyPrecision.ts').ReportExactDecimal.quantity(item.quantity)))
    g.sales.add(sale.id)
    byProduct.set(key, g)
  }
  const ranked = new Map(A.productRevenueGroups(snapshot).groups.map((g) => [g.key, g]))
  const products = [...byProduct.values()].map((g) => ({ key: g.key, id: g.id, first_line_id: g.first_line_id, first_name: g.first_name, name: ranked.get(g.key).name, q: text(ranked.get(g.key).qty),
    u: ranked.get(g.key).units, ls: text(g.ls), c: text(g.c), m: g.m, sc: g.sales.size })).sort((a, b) => a.first_line_id - b.first_line_id)
  return { money, counts, rows: snapshot.row_count, pay: group('payment_method'), br: group('branch'), hr: group('hour'), cu: group('customer'), products,
    psc: new Set(snapshot.items.map((i) => i.sale_id)).size, precision_mode: snapshot.precision_mode }
}
const sortGroups = (groups) => [...groups].sort((a, b) => a.key.localeCompare(b.key))
const plain = (value) => JSON.parse(JSON.stringify(value))

const GROUP_BY = { pay: 'payment_method', br: 'branch', hr: 'hour', cu: 'customer' }
/** The label of a stored group is resolved from its rank sale through the kernel's own reportGroupIdentity: no label is stored. */
function withResolvedLabels(snapshot, dimension, groups) {
  const sales = new Map(snapshot.sales.map((s) => [Number(s.id), s])), voided = new Map(snapshot.voidSales.map((s) => [Number(s.id), s]))
  return groups.map((group) => {
    const row = group.rank ? (group.rank.voided ? voided : sales).get(group.rank.saleId) : null
    return { ...group, label: row ? A.reportGroupIdentity(dimension === 'cu' ? { ...row, customer_is_anonymous: 0 } : row, GROUP_BY[dimension]).label : '' }
  })
}

/** Everything that must agree between a fold and the kernel's answer for the same snapshot; throws (assert) on the first difference. */
function assertFoldMatches(P_, fold, snapshot, label) {
  const ref = reference(snapshot)
  assert.deepEqual(fold.money, ref.money, `${label}: money`)
  assert.deepEqual(fold.counts, ref.counts, `${label}: counts`)
  assert.equal(fold.rows, ref.rows, `${label}: rows`)
  assert.equal(fold.psc, ref.psc, `${label}: sales with lines`)
  assert.equal(fold.precision_mode, ref.precision_mode, `${label}: precision mode`)
  const own = (dimension, groups) => groups.map(({ rank, ...kept }) => kept).map(({ g, sd, md, rf, ...rest }) => (dimension === 'cu' ? { ...rest, g, sd, md, rf } : rest))
  const labelled = { ...fold, ...Object.fromEntries(['pay', 'br', 'hr', 'cu'].map((dimension) => [dimension, withResolvedLabels(snapshot, dimension, fold[dimension])])) }
  for (const dimension of ['pay', 'br', 'hr', 'cu']) assert.deepEqual(own(dimension, sortGroups(labelled[dimension])), own(dimension, ref[dimension]), `${label}: ${dimension}`)
  assert.deepEqual(plain(fold.products), plain(ref.products), `${label}: products`)
  assert.deepEqual(plain(P_.storedTotals(fold)), plain(A.salesTotalsFromSnapshot(snapshot)), `${label}: finished totals`)
  assert.deepEqual(A.reportMoneyDiagnostic(P_.storedTotals(fold)), A.reportMoneyDiagnostic(A.salesTotalsFromSnapshot(snapshot)), `${label}: totals diagnostic`)
  for (const granularity of ['day', 'week', 'month']) assert.deepEqual(plain(P_.storedPeriodRows(fold, granularity)), plain(A.salesPeriodRowsFromSnapshot(snapshot, granularity)), `${label}: ${granularity} rows`)
  const cards = P_.storedDashboardGroups(labelled, 20)
  const splits = A.dashboardSplitsFromSnapshot(snapshot), rankings = A.dashboardRankingsFromSnapshot(snapshot, 20)
  assert.deepEqual(plain(cards), plain({ ...splits, ...rankings }), `${label}: dashboard cards`)
}

/** The additivity checks for one snapshot and one set of anonymous customers, with the payload builder P_ (the real one, or a mutant). */
function assertAdditive(P_, snapshot, label, options = {}) {
  const payloads = P_.dayPayloadsFromSnapshot(snapshot)
  let rows = 0
  for (const [day, payload] of payloads) {
    assert.equal(T.salesDailyPayloadProblem(payload), null, `${label}: ${day} is storable`)
    for (const branch of Object.values(payload.branches)) rows += branch.rows
  }
  assert.equal(rows, snapshot.row_count, `${label}: every snapshot row is in exactly one day`)
  const anonymous = anonymousIds(snapshot)
  assertFoldMatches(P_, P_.foldStoredDays(payloads, { anonymousCustomerIds: anonymous }), snapshot, `${label} all branches`)
  for (const branch of BRANCHES) assertFoldMatches(P_, P_.foldStoredDays(payloads, { branchId: branch.id, anonymousCustomerIds: anonymous }), onlyBranch(snapshot, branch.id), `${label} branch ${branch.id}`)
  if (options.slices !== false) {
    for (const day of payloads.keys()) assert.equal(T.canonicalJson(payloads.get(day)), T.canonicalJson(P_.dayPayloadsFromSnapshot(onlyDay(snapshot, day)).get(day)), `${label}: ${day} equals the payload of that day's own sales`)
  }
}

const SEEDS = [11, 23, 37, 41, 59, 73]
const SNAPSHOTS = SEEDS.map((seed) => makeSnapshot(seed))

check('fixture control: the snapshots hold what the checks claim to cover (5 days, 2 branches and none, anonymous, Not Paid, riel, voided, returns, name-keyed and costless lines)', () => {
  const all = SNAPSHOTS.flatMap((s) => [...s.sales, ...s.voidSales])
  assert.deepEqual([...new Set(all.map((s) => P.salesDailyBusinessDay(s.created_at)))].sort(), ['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15'].filter((d) => all.some((s) => P.salesDailyBusinessDay(s.created_at) === d)))
  assert.ok(new Set(all.map((s) => P.salesDailyBusinessDay(s.created_at))).size >= 5)
  assert.ok(all.some((s) => s.branch_id === null) && all.some((s) => s.branch_id === 1) && all.some((s) => s.branch_id === 2))
  assert.ok(all.some((s) => Number(s.customer_is_anonymous) === 1))
  assert.ok(SNAPSHOTS.some((s) => s.sales.some((x) => x.sale_status === 'awaiting_payment' && Number(x.amount_paid_khr) > 0)))
  assert.ok(SNAPSHOTS.every((s) => s.voidSales.length > 0 && s.returns.length > 0))
  assert.ok(SNAPSHOTS.some((s) => s.items.some((i) => i.product_id == null)) && SNAPSHOTS.some((s) => s.items.some((i) => i.cost_price_usd == null)))
  assert.ok(SNAPSHOTS.some((s) => s.sales.some((x) => x.money_precision_version === 1)))
  assert.ok(SNAPSHOTS.some((s) => s.returns.some((r) => P.salesDailyBusinessDay(r.created_at) !== P.salesDailyBusinessDay(s.sales.find((x) => x.id === r.sale_id).created_at))), 'a return is booked on a day other than its sale')
})

check('1. additivity (all branches) and 2. (one branch): the fold of the day payloads equals the kernel on the same snapshot, every section and every finished figure', () => {
  SNAPSHOTS.forEach((snapshot, i) => assertAdditive(P, snapshot, `seed ${SEEDS[i]}`))
})

check('1b. days fold in any order and a window of some days equals the kernel on the sales of those days', () => {
  const snapshot = SNAPSHOTS[0]
  const payloads = [...P.dayPayloadsFromSnapshot(snapshot)]
  const shuffled = [...payloads].reverse()
  assert.deepEqual(plain(P.foldStoredDays(shuffled, { anonymousCustomerIds: anonymousIds(snapshot) })), plain(P.foldStoredDays(payloads, { anonymousCustomerIds: anonymousIds(snapshot) })))
  const chosen = payloads.map(([day]) => day).slice(1, 3)
  const slice = subset(snapshot, (x) => chosen.includes(P.salesDailyBusinessDay(x.created_at)))
  assertFoldMatches(P, P.foldStoredDays(payloads.filter(([day]) => chosen.includes(day)), { anonymousCustomerIds: anonymousIds(snapshot) }), slice, 'two days')
})

check('3a. a payload survives text and back, and the fold of the decoded days is the fold of the originals', () => {
  for (const snapshot of SNAPSHOTS) {
    const payloads = P.dayPayloadsFromSnapshot(snapshot)
    const decoded = new Map([...payloads].map(([day, payload]) => {
      const stored = T.encodeSalesDailyPayload(payload)
      const back = T.decodeSalesDailyPayload(stored)
      assert.ok(back, `${day} decodes`)
      assert.equal(T.encodeSalesDailyPayload(back), stored, `${day} re-encodes to the same text`)
      assert.deepEqual(back, JSON.parse(stored))
      return [day, back]
    }))
    const options = { anonymousCustomerIds: anonymousIds(snapshot) }
    assert.deepEqual(plain(P.foldStoredDays(decoded, options)), plain(P.foldStoredDays(payloads, options)))
    assertFoldMatches(P, P.foldStoredDays(decoded, options), snapshot, 'decoded')
  }
})

check('3b. a customer made anonymous after the day was stored folds into general at read time (and one made named again leaves it)', () => {
  const snapshot = SNAPSHOTS[1]
  assert.ok(snapshot.sales.some((s) => s.customer_id === 8) && snapshot.sales.some((s) => s.customer_id === 9))
  const stored = P.dayPayloadsFromSnapshot(setAnonymous(snapshot, [9]))
  assertFoldMatches(P, P.foldStoredDays(stored, { anonymousCustomerIds: [8] }), setAnonymous(snapshot, [8]), 'customer 8 became anonymous')
  assertFoldMatches(P, P.foldStoredDays(stored, { anonymousCustomerIds: [] }), setAnonymous(snapshot, []), 'customer 9 became named')
  assertFoldMatches(P, P.foldStoredDays(stored, { anonymousCustomerIds: ['8', 9] }), setAnonymous(snapshot, [8, 9]), 'ids may be text')
})

check('3c. a window with no stored day folds to the kernel\'s empty answer', () => {
  const empty = finish({ sales: [], voidSales: [], items: [], returns: [], returnItems: [], deliveryFees: [] })
  const fold = P.foldStoredDays([], {})
  assert.deepEqual(plain(P.storedTotals(fold)), plain(A.salesTotalsFromSnapshot(empty)))
  assert.deepEqual(P.storedPeriodRows(fold, 'day'), [])
  assert.deepEqual(plain(P.storedProductSalesReport(fold, 200, new Map())), { rows: [], total_groups: 0, totals: { sale_count: 0, qty: 0, line_sales_usd: 0, cost_usd: 0, profit_usd: 0, cost_missing_snapshot_lines: 0 } })
})

// ---- 4. the business day --------------------------------------------------------------------------------------------------------------------------------
const sqlite = new DatabaseSync(':memory:')
const triggerDay = (value) => sqlite.prepare("SELECT COALESCE(date(?, '+7 hours'), '') AS day").get(value).day
const FORMS = [
  '2026-11-14 10:00:00', '2026-11-14 16:59:59', '2026-11-14 17:00:00', '2026-11-14 00:00:00', '2026-11-14 23:59:59',
  '2026-11-14T10:00:00Z', '2026-11-14T16:59:59Z', '2026-11-14T17:00:00Z', '2026-11-14T16:59:59.999Z', '2026-11-14T17:00:00.000Z',
  '2026-11-14T10:00:00+07:00', '2026-11-14T03:00:00+00:00', '2026-11-14T23:30:00+07:00', '2026-11-14T01:00:00-05:00', '2026-11-14 23:30:00+07:00',
  '2026-11-14', '2026-12-31 17:00:00', '2027-01-01T16:59:59Z', '2026-02-28T17:30:00Z', '2028-02-28T17:30:00Z',
]
check('4a. the JS business day equals the trigger\'s date(created_at,\'+7 hours\') for every stored created_at form, 16:59:59 and 17:00:00 UTC included', () => {
  for (const form of FORMS) assert.equal(P.salesDailyBusinessDay(form), triggerDay(form), `created_at ${form}`)
  assert.equal(P.salesDailyBusinessDay('2026-11-14 16:59:59'), '2026-11-14')
  assert.equal(P.salesDailyBusinessDay('2026-11-14 17:00:00'), '2026-11-15')
  assert.equal(P.salesDailyBusinessDay('2026-11-14T17:00:00Z'), '2026-11-15')
})
check('4b. a NULL or unreadable created_at goes to the \'\' day (as the trigger\'s COALESCE does) and never throws', () => {
  for (const value of [null, undefined, '', '   ', 'not a date', '2026-13-45 99:99:99', 12345, {}, '2026-11-14T25:00:00Z']) {
    let day
    assert.doesNotThrow(() => { day = P.salesDailyBusinessDay(value) }, `created_at ${String(value)}`)
    assert.equal(day, typeof value === 'string' || value == null ? triggerDay(typeof value === 'string' ? value : null) : '', `created_at ${String(value)}`)
  }
  const base = makeSnapshot(5, { sales: 4 })
  const snapshot = finish({ ...base, sales: base.sales.map((s, i) => (i === 0 ? { ...s, created_at: null } : i === 1 ? { ...s, created_at: 'garbage' } : s)), voidSales: base.voidSales.map((s) => ({ ...s, created_at: null })) })
  let payloads
  assert.doesNotThrow(() => { payloads = P.dayPayloadsFromSnapshot(snapshot) })
  assert.ok(payloads.has(''), 'the \'\' day exists')
  assert.equal(T.salesDailyPayloadProblem(payloads.get('')), null)
  const unreadable = snapshot.sales.filter((s) => P.salesDailyBusinessDay(s.created_at) === '').length
  const counted = Object.values(payloads.get('').branches).reduce((acc, b) => acc + b.bucket.counts.tx, 0)
  assert.equal(counted, unreadable)
  const forced = P.dayPayloadsFromSnapshot(snapshot, () => '')
  assert.deepEqual([...forced.keys()], [''], 'a read scoped to the \'\' day files every sale there')
})
check('4c. the days of the trigger and of the kernel agree across a whole month of hourly created_at in both stored shapes', () => {
  let n = 0
  for (let hour = 0; hour < 24 * 31; hour += 1) {
    const at = new Date(Date.UTC(2026, 10, 1) + hour * 3_600_000 + (hour % 7) * 59_000)
    const iso = at.toISOString(), spaced = iso.slice(0, 19).replace('T', ' ')
    assert.equal(P.salesDailyBusinessDay(iso), triggerDay(iso)); assert.equal(P.salesDailyBusinessDay(spaced), triggerDay(spaced))
    n += 2
  }
  assert.equal(n, 24 * 31 * 2)
})

// ---- 5. mutants -----------------------------------------------------------------------------------------------------------------------------------------
const FILE = path.join(SRC, 'lib', 'salesDailyPayload.ts')
function loadMutant(patch) {
  const original = fs.readFileSync(FILE, 'utf8').replace(/\r\n/g, '\n')
  assert.equal(original.split(patch.from).length - 1, 1, `the mutant anchor occurs once: ${patch.from.slice(0, 60)}`)
  const mutated = original.replace(patch.from, () => patch.to)
  const { outputText } = ts.transpileModule(mutated, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: FILE })
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', outputText)(mod.exports, (id) => loader.src(`lib/${path.basename(id)}.ts`), mod)
  return mod.exports
}
/** True when some check turns red (an assertion or an error) on the mutant. */
function isCaught(mutant, snapshots, options) {
  try { snapshots.forEach((snapshot, i) => assertAdditive(mutant, snapshot, `mutant seed ${i}`, options)) } catch (e) { if (process.env.SHOW_RED) console.log('   red: ' + String(e.message).split(String.fromCharCode(10))[0]); return true }
  return false
}
check('5. the control: the real builder passes the very checks the mutants must fail', () => {
  assert.equal(isCaught(P, SNAPSHOTS), false)
})
check('5a. mutant: a dropped section key (the customers\' refund sum, the product units) turns the additivity red', () => {
  assert.equal(isCaught(loadMutant({ from: "['r', 'g', 'sd', 'md', 'rf'] as const) { const text = textOf", to: "['r', 'g', 'sd', 'md'] as const) { const text = textOf" }), SNAPSHOTS), true, 'no rf')
  assert.equal(isCaught(loadMutant({ from: 'nl: p.nl, q: p.q.text(), u: p.u, ls', to: 'nl: p.nl, q: p.q.text(), ls' }), SNAPSHOTS), true, 'no u')
  assert.equal(isCaught(loadMutant({ from: 'rows: cell.rows, legacy: cell.legacy, psc: cell.psc,', to: 'rows: cell.rows, legacy: cell.legacy,' }), SNAPSHOTS), true, 'no psc')
})
check('5b. mutant: customers keyed by the folded (live) id instead of the raw id turns the read-time fold red when the flag changes after the day was stored', () => {
  const mutant = loadMutant({ from: 'const isRawCustomer = (sale: ReportScalarRow): ReportScalarRow => ({ ...sale, customer_is_anonymous: 0 })', to: 'const isRawCustomer = (sale: ReportScalarRow): ReportScalarRow => sale' })
  const snapshot = SNAPSHOTS[1]
  const flip = () => {
    const stored = mutant.dayPayloadsFromSnapshot(setAnonymous(snapshot, [9]))
    assertFoldMatches(mutant, mutant.foldStoredDays(stored, { anonymousCustomerIds: [] }), setAnonymous(snapshot, []), 'flip')
  }
  assert.throws(flip, (e) => { if (process.env.SHOW_RED) console.log('   red: ' + String(e.message).split(String.fromCharCode(10))[0]); return true }, 'the mutant must fail once customer 9 is named again')
  const real = () => { const stored = P.dayPayloadsFromSnapshot(setAnonymous(snapshot, [9])); assertFoldMatches(P, P.foldStoredDays(stored, { anonymousCustomerIds: [] }), setAnonymous(snapshot, []), 'flip') }
  assert.doesNotThrow(real)
})
check('5c. mutant: a return booked on its own date instead of its sale\'s turns the day check red', () => {
  const mutant = loadMutant({ from: 'const cell = saleCell.get(Number(returned.sale_id))\n    if (!cell) continue', to: 'const cell = cellFor(returned)' })
  assert.equal(isCaught(mutant, SNAPSHOTS), true)
})
check('5d. mutant: a sale counted in two days turns the additivity red', () => {
  const mutant = loadMutant({ from: 'for (const sale of snapshot.voidSales) cellFor(sale).rows += 1', to: "for (const sale of snapshot.voidSales) { cellFor(sale).rows += 1; cellFor({ ...sale, created_at: '2000-01-01T00:00:00Z' }).rows += 1 }" })
  assert.equal(isCaught(mutant, SNAPSHOTS), true)
  const live = loadMutant({ from: 'for (const sale of snapshot.sales) { const cell = cellFor(sale); cell.rows += 1;', to: "for (const sale of snapshot.sales) { const cell = cellFor(sale); cell.rows += 1; cellFor({ ...sale, created_at: '2000-01-01T00:00:00Z' }).rows += 1;" })
  assert.equal(isCaught(live, SNAPSHOTS), true)
})
check('5e. mutant: the label of a group taken from the highest LIVE sale even when a voided one exists turns the fold red', () => {
  const mutant = loadMutant({ from: 'fold.v ?? fold.s ??', to: 'fold.s ?? fold.v ??' })
  assert.equal(isCaught(mutant, SNAPSHOTS), true)
})

// ---- 6. ids only: no label is stored, and every stored group can still be labelled from its rank sale ---------------------------------------------------------
const R = loader.src('lib/salesDailyRows.ts')
const ROWS_FILE = path.join(SRC, 'lib/salesDailyRows.ts')
function loadRowsMutant(from, to) {
  const original = fs.readFileSync(ROWS_FILE, 'utf8').replace(/\r\n/g, '\n')
  assert.equal(original.split(from).length - 1, 1, `the rows mutant anchor occurs once: ${from.slice(0, 60)}`)
  const { outputText } = ts.transpileModule(original.replace(from, () => to), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: ROWS_FILE })
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', outputText)(mod.exports, (id) => loader.src(`lib/${path.basename(id)}.ts`), mod)
  return mod.exports
}
const identityOf = (dimension, row) => A.reportGroupIdentity(dimension === 'cu' ? { ...row, customer_is_anonymous: 0 } : row, GROUP_BY[dimension])
/** What the pre-13 payload stored per (day, branch, dimension, key): the label and entity of the highest voided sale, else of the highest live sale. */
function oldStoredLabels(snapshot) {
  const held = new Map()
  for (const [list, slot] of [[snapshot.sales, 's'], [snapshot.voidSales, 'v']]) {
    for (const sale of list) for (const dimension of Object.keys(GROUP_BY)) {
      const identity = identityOf(dimension, sale)
      const key = [P.salesDailyBusinessDay(sale.created_at), String(Number(sale.branch_id) || 0), dimension, identity.key].join('\t')
      const entry = held.get(key) || {}
      if (!entry[slot] || entry[slot].id < Number(sale.id)) entry[slot] = { id: Number(sale.id), label: identity.label, entity: identity.entity_id }
      held.set(key, entry)
    }
  }
  return new Map([...held].map(([key, entry]) => [key, entry.v ?? entry.s]))
}
/** Problems of resolving every stored group row's label and entity from its rank sale; empty = every one equals the old stored label. */
function resolutionProblems(Rows, snapshot) {
  const problems = []
  const old = oldStoredLabels(snapshot)
  const sales = new Map(snapshot.sales.map((s) => [Number(s.id), s])), voided = new Map(snapshot.voidSales.map((s) => [Number(s.id), s]))
  let groups = 0, voidedGroups = 0
  for (const [day, payload] of P.dayPayloadsFromSnapshot(snapshot)) {
    for (const row of Rows.salesDailyRowsFromPayload(day, payload).group) {
      const [dim, , branch, gkey, , , , , , , , rk, ent] = row
      const dimension = P.STORED_DIMENSIONS[dim]
      const isVoided = rk >= 2 ** 40
      groups += 1; if (isVoided) voidedGroups += 1
      const sale = (isVoided ? voided : sales).get(isVoided ? rk - 2 ** 40 : rk)
      const want = old.get([day, String(branch), dimension, gkey].join('\t'))
      if (!sale || !want) { problems.push(`${day} ${dimension} ${gkey}: rank ${rk} names no sale`); continue }
      const label = identityOf(dimension, sale).label
      if (label !== want.label || ent !== want.entity) problems.push(`${day} ${dimension} ${gkey}: resolved ${JSON.stringify([label, ent])} vs old ${JSON.stringify([want.label, want.entity])}`)
    }
  }
  if (Rows === R) assert.ok(groups > 20 && voidedGroups > 0, 'control: the fixture has group rows of live and of voided rank sales')
  return problems
}
check('6a. the label of every stored group row, resolved from its rank sale through reportGroupIdentity, equals the label the old payload stored (voided rule included)', () => {
  for (const snapshot of SNAPSHOTS) assert.deepEqual(resolutionProblems(R, snapshot), [])
})
check('6b. mutants: a rank without the voided offset, and a rank that ignores the voided sale, turn the resolution red', () => {
  const noOffset = loadRowsMutant('SALES_DAILY_VOID_RANK_OFFSET + group.v[0]', 'group.v[0]')
  const liveOnly = loadRowsMutant('group.v ? SALES_DAILY_VOID_RANK_OFFSET + group.v[0] : group.s ? group.s[0] : 0', 'group.s ? group.s[0] : 0')
  for (const [name, mutant] of [['noOffset', noOffset], ['liveOnly', liveOnly]]) assert.ok(SNAPSHOTS.some((snapshot) => resolutionProblems(mutant, snapshot).length > 0), `${name} must be caught`)
})

const MARKERS = { customer: 'ZZ-Customer-Marker', cashier: 'ZZ-Cashier-Marker', phone: '0990-ZZ-Phone-Marker', branch: 'ZZ-Branch-Marker' }
const planted = (snapshot) => {
  const set = (s) => ({ ...s, customer_name: s.customer_id == null ? s.customer_name : MARKERS.customer, customer_phone: MARKERS.phone, cashier_name: MARKERS.cashier, branch_name: s.branch_id == null ? '' : MARKERS.branch })
  return { ...snapshot, sales: snapshot.sales.map(set), voidSales: snapshot.voidSales.map(set) }
}
/** The markers found in the text of every stored payload and of every row of the five tables (case-insensitive). */
function markersIn(Payload, Rows, snapshot) {
  const found = new Set()
  for (const [day, payload] of Payload.dayPayloadsFromSnapshot(snapshot)) {
    const text = [JSON.stringify(payload), JSON.stringify(Rows.salesDailyRowsFromPayload(day, payload))].join('\n').toLowerCase()
    for (const [name, marker] of Object.entries(MARKERS)) if (text.includes(marker.toLowerCase())) found.add(name)
  }
  return [...found].sort()
}
check('6c. no customer name, cashier name, phone or branch name is stored in any payload or any row of the five tables (cashier is not a stored dimension, so no legacy name: key exists)', () => {
  assert.ok(!P.STORED_DIMENSIONS.includes('cashier'), 'cashier is not a stored dimension')
  for (const snapshot of SNAPSHOTS.slice(0, 3)) {
    const marked = planted(snapshot)
    for (const marker of Object.values(MARKERS)) assert.ok(JSON.stringify(marked).includes(marker), `control: ${marker} is in the fixture`)
    assert.deepEqual(markersIn(P, R, marked), [])
  }
})
check('6d. mutant: a label stored in the slot again is found by the same search (positive control)', () => {
  const mutant = loadMutant({ from: 'group[slot] = [Number(sale.id), identity.entity_id]', to: 'group[slot] = [Number(sale.id), identity.entity_id, identity.label]' })
  assert.ok(markersIn(mutant, R, planted(SNAPSHOTS[0])).includes('customer'))
})

console.log(`${passed} checks passed`)
