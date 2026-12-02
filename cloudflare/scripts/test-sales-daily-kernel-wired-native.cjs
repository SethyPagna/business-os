'use strict'
// The wired stored-daily-totals kernel on a migrated chain (node:sqlite, the Worker's db seam replaced by the world's database, the REAL salesAnalytics, salesDailyKernel,
// salesDailyPayload and salesDailyCron). The proof that a stored day is right: after recompute visits have stored every past day, foldStoredDays(stored payloads) finished by the
// pure glue deep-equals what the EXISTING report functions return for the same window (one day, 7 days, all time; all branches and one), then again after a sale of a stored
// day is edited, a write lands between claim and commit, and the reconcile runs; a hand-corrupted stored payload makes the reconcile quarantine and alert.
// Fixture: a sale edited after its day, a sale cancelled later, a return on a later day (one on a Not Paid sale lowering the debt, one refunded in riel), a later payment, a riel
// cash sale with its own rate, a date move across days, a deleted sale, two branches, an anonymous customer, a product renamed after the sale, a sale with NULL created_at.
// Run (from cloudflare/): node scripts/test-sales-daily-kernel-wired-native.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { openDb } = require('./harness/d1compat.cjs')
const { snapshotLabelOf } = require('./harness/sales-daily-rows-oracle.cjs')
const { createLoader, SRC } = require('./harness/sales-daily-load.cjs')

const ROOT = path.join(__dirname, '..')
const migrations = fs.readdirSync(path.join(ROOT, 'migrations')).filter((f) => f.endsWith('.sql')).sort().map((f) => fs.readFileSync(path.join(ROOT, 'migrations', f), 'utf8').replace(/\r\n/g, '\n'))
const NOW = Date.parse('2026-11-14T05:00:00Z') // business date 2026-11-14

function makeWorld() {
  const raw = openDb(migrations)
  const counter = { calls: 0 }
  const statementOf = (sql) => {
    const stmt = raw.prepare(sql)
    return { get: async (p) => stmt.get(p), all: async (p) => stmt.all(p) || [], run: async (p) => { const r = stmt.run(p); return { changes: r.meta?.changes ?? 0, lastInsertRowid: Number(r.meta?.last_row_id ?? 0) } } }
  }
  const dbShim = { prepare: statementOf, batch: (items) => raw.batch(items) }
  const loader = createLoader(new Map([[path.normalize(path.join(SRC, 'lib/db.ts')), { getDb: (env) => env.DB }]]))
  const env = { DB: dbShim, Business_OS_Analytics: { points: [], writeDataPoint(p) { this.points.push(p) } } }
  return {
    raw, env, counter, T: loader.src('lib/salesDailyTotals.ts'), P: loader.src('lib/salesDailyPayload.ts'), A: loader.src('lib/salesAnalytics.ts'), cron: loader.src('lib/salesDailyCron.ts'),
    seam: loader.src('lib/salesDailyKernel.ts'), switches: loader.src('lib/readSwitches.ts'), tiers: loader.src('lib/planTier.ts'),
  }
}
const w = makeWorld()
const { raw, env, T, P, A } = w
const kernel = w.seam.getSalesDailyKernel()

// ---- fixture -----------------------------------------------------------------------------------------------------------------------------------------------
const exec = (sql, ...params) => raw.prepare(sql).run(params)
const insert = (table, values) => {
  const names = Object.keys(values)
  return Number(raw.prepare(`INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(Object.values(values)).meta.last_row_id)
}
exec("INSERT INTO branches(name) VALUES('LC Store')"); exec("INSERT INTO branches(name) VALUES('LC Shop')")
const customer = (name, anonymous = 0) => insert('customers', { name, is_anonymous: anonymous })
const sok = customer('Sok'), anon = customer('Walk-in', 1), dara = customer('Dara')
const product = (name) => insert('products', { name })
exec("INSERT INTO system_flags(key, value) SELECT 'stock_transaction_permit', value FROM system_flags WHERE key = 'stock_schema_epoch'")
const soap = product('Soap'), cream = product('Cream'), oil = product('Oil')
exec("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'")
let receipt = 0
function sale(values, lines = []) {
  receipt += 1
  const subtotal = lines.reduce((acc, l) => acc + l.total, 0)
  const id = insert('sales', {
    receipt_number: `R${receipt}`, client_request_id: `req-${receipt}`, loyalty_accrual: 0, branch_id: 1, branch_name: 'LC Store', payment_method: 'Cash', sale_status: 'completed',
    subtotal_usd: subtotal, total_usd: subtotal, amount_paid_usd: subtotal, ...values,
  })
  for (const l of lines) insert('sale_items', { sale_id: id, product_id: l.product, product_name: l.name, quantity: l.qty, total_usd: l.total, cost_price_usd: l.cost === undefined ? l.total / l.qty / 2 : l.cost })
  return id
}
const line = (productId, name, qty, unit, cost) => ({ product: productId, name, qty, total: qty * unit, cost })
const day = (d, time = '03:00:00') => `${d}T${time}.000Z`
const S = {}
S.edited = sale({ created_at: day('2026-11-08'), customer_id: sok, customer_name: 'Sok' }, [line(soap, 'Soap', 2, 2.5), line(cream, 'Cream', 1, 6)])
S.boundary = sale({ created_at: day('2026-11-08', '18:00:00'), branch_id: 2, branch_name: 'LC Shop', customer_id: anon, customer_name: 'Walk-in', payment_method: 'ABA' }, [line(oil, 'Oil', 1, 11.25)])
S.notPaid = sale({ created_at: day('2026-11-09', '04:00:00'), customer_id: sok, customer_name: 'Sok', sale_status: 'awaiting_payment', amount_paid_usd: 2 }, [line(cream, 'Cream', 2, 6)])
S.riel = sale({ created_at: day('2026-11-10'), branch_id: 2, branch_name: 'LC Shop', payment_method: 'Cash KHR', amount_paid_usd: 0, amount_paid_khr: 41000, exchange_rate: 4100 }, [line(oil, 'Oil', 1, 10)])
S.returnedRiel = sale({ created_at: day('2026-11-10', '05:00:00'), customer_id: dara, customer_name: 'Dara' }, [line(soap, 'Soap', 4, 2.5)])
S.returnedNotPaid = sale({ created_at: day('2026-11-11'), customer_id: dara, customer_name: 'Dara', sale_status: 'awaiting_payment', amount_paid_usd: 0 }, [line(oil, 'Oil', 2, 11.25)])
S.editedLater = sale({ created_at: day('2026-11-11', '06:00:00'), branch_id: 2, branch_name: 'LC Shop' }, [line(soap, 'Soap', 1, 2.5), line(null, 'Loose gift', 1, 1)])
S.cancelledLater = sale({ created_at: day('2026-11-12') }, [line(cream, 'Cream', 1, 6)])
S.moved = sale({ created_at: day('2026-11-12', '07:00:00'), branch_id: 2, branch_name: 'LC Shop' }, [line(soap, 'Soap', 3, 2.5, null)])
S.deleted = sale({ created_at: day('2026-11-12', '08:00:00') }, [line(oil, 'Oil', 1, 11.25)])
S.unreadable = sale({ created_at: null }, [line(soap, 'Soap', 1, 2.5)])
S.stable = sale({ created_at: day('2026-11-13') }, [line(cream, 'Cream', 3, 6)])
const returnOf = (saleId, values, lineId, qty) => {
  const id = insert('returns', { sale_id: saleId, status: 'completed', return_scope: 'customer', branch_id: 1, ...values })
  const item = raw.prepare('SELECT id FROM sale_items WHERE sale_id = ? ORDER BY id LIMIT 1').get([saleId])
  insert('return_items', { return_id: id, sale_item_id: item.id, product_id: lineId, quantity: qty, cost_price_usd: 1, stock_action: 'restock', return_to_stock: 1, total_usd: values.total_refund_usd })
  return id
}
returnOf(S.returnedRiel, { total_refund_usd: 5, refund_currency: 'KHR', owed_reduction_usd: 0, created_at: day('2026-11-13', '09:00:00') }, soap, 2)
returnOf(S.returnedNotPaid, { total_refund_usd: 6, refund_currency: 'USD', owed_reduction_usd: 6, created_at: day('2026-11-13', '10:00:00') }, oil, 1)
const closeDays = () => raw.exec('SELECT 1')
// the edits that make a stored day stale: all of them happen BEFORE the first recompute here and again after it (see the steps below)
exec("UPDATE sales_daily_totals SET state = 1")

const pastDirty = () => raw.prepare("SELECT business_date FROM sales_daily_totals WHERE state <> 0 AND business_date < '2026-11-14' ORDER BY business_date").all().map((r) => r.business_date)
const rowOf = (d) => raw.prepare('SELECT * FROM sales_daily_totals WHERE business_date = ?').get([d])
const dep = (over = {}) => ({ mode: 'on', nowMs: NOW, kernel, alert: async () => true, ...over })
let passed = 0
const check = async (name, run) => { await run(); passed += 1; console.log(`PASS ${name}`) }
const plain = (value) => JSON.parse(JSON.stringify(value))

// the sales-daily world starts at the current kernel version, as a deployed shop does after the cron's first run
exec(`UPDATE system_flags SET value = json_set(value, '$.kernel', ${T.SALES_DAILY_KERNEL_VERSION}) WHERE key = 'sales_daily_coverage'`)

async function recomputeUntilClean() {
  const visits = []
  for (let i = 0; i < 40 && pastDirty().length; i += 1) visits.push(await w.cron.runSalesDailyRecompute(env, dep()))
  assert.deepEqual(pastDirty(), [], 'no past day is left dirty')
  return visits
}

// ---- parity against the existing report functions ------------------------------------------------------------------------------------------------------
const anonymousIds = () => raw.prepare('SELECT id FROM customers WHERE is_anonymous <> 0').all().map((r) => r.id)
function stored(from, to) {
  const flags = T.salesDailyFlagsFromRows(raw.prepare(T.SALES_DAILY_FLAGS_SQL).all())
  const rows = raw.prepare('SELECT business_date, state, claim_gen, kernel_version, data_epoch, refusal, payload FROM sales_daily_totals WHERE business_date >= ? AND business_date <= ? ORDER BY business_date').all([from, to])
  return rows.map((row) => {
    assert.equal(T.classifyStoredDay(row, flags), 'serve', `${row.business_date} is served`)
    return [row.business_date, T.decodeSalesDailyPayload(row.payload)]
  })
}
const WINDOWS = [
  { name: 'one day', from: '2026-11-10', to: '2026-11-10', f: { startDate: '2026-11-10', endDate: '2026-11-10' } },
  { name: '7 days', from: '2026-11-07', to: '2026-11-13', f: { startDate: '2026-11-07', endDate: '2026-11-13' } },
  { name: 'all time', from: '', to: '9999-12-31', f: {} },
]
async function assertParity(label) {
  for (const win of WINDOWS) for (const branchId of [undefined, 1, 2]) {
    const f = branchId ? { ...win.f, branchId } : { ...win.f }
    const days = stored(win.from, win.to)
    const snapshot = await A.readSalesReportSnapshot(env, f)
    const labelOf = snapshotLabelOf(A, snapshot)
    const fold = P.foldStoredDays(days, { branchId, anonymousCustomerIds: anonymousIds(), labelOf })
    const name = `${label}: ${win.name}${branchId ? ` branch ${branchId}` : ''}`
    assert.deepEqual(plain(P.storedTotals(fold)), plain(A.salesTotalsFromSnapshot(snapshot)), `${name}: totals`)
    assert.deepEqual(plain(P.storedTotals(fold)), plain(await A.getSalesTotalsWithoutLosses(env, f)), `${name}: totals (getSalesTotalsWithoutLosses)`)
    const cards = P.storedDashboardGroups(fold, 20)
    assert.deepEqual(plain(cards), plain({ ...A.dashboardSplitsFromSnapshot(snapshot), ...A.dashboardRankingsFromSnapshot(snapshot, 20) }), `${name}: dashboard cards`)
    const hasUnreadable = days.some(([d]) => d === '')
    const seriesFilter = hasUnreadable ? { ...f, startDate: '2000-01-01', endDate: '2099-12-31' } : f
    const seriesFold = hasUnreadable ? P.foldStoredDays(days.filter(([d]) => d !== ''), { branchId, anonymousCustomerIds: anonymousIds(), labelOf }) : fold
    for (const granularity of ['day', 'week', 'month']) {
      const existing = await A.getSalesTotalsAndPeriodSeries(env, seriesFilter, granularity, 20)
      assert.deepEqual(plain(P.storedPeriodRows(seriesFold, granularity)), plain(existing.periodSeries), `${name}: ${granularity} series`)
      assert.deepEqual(plain(A.withRemovalLosses(P.storedTotals(seriesFold), await A.removalLossesFor(env, seriesFilter))), plain(existing.totals), `${name}: totals with losses`)
      const live = P.storedDashboardGroups(seriesFold, 20)
      for (const key of ['byPayment', 'byBranch', 'topCustomers', 'hourlyDist', 'topProducts', 'topProductsQty']) assert.deepEqual(plain(live[key]), plain(existing[key]), `${name}: ${key}`)
    }
    for (const limit of [200, 2]) {
      const existing = await A.getProductSalesReport(env, f, limit)
      const ids = P.storedProductPageIds(fold, limit)
      const metadata = new Map(raw.prepare(`SELECT p.id,p.name,p.barcode,p.category,cat.id AS category_id,${branchId ? 'COALESCE((SELECT SUM(bs.quantity) FROM branch_stock bs WHERE bs.product_id=p.id AND bs.branch_id=@branchId),0)' : 'COALESCE(p.stock_quantity,0)'} AS on_hand_qty FROM products p LEFT JOIN categories cat ON lower(trim(cat.name))=lower(trim(COALESCE(p.category,''))) AND COALESCE(p.category,'')<>'' WHERE p.id IN (SELECT value FROM json_each(@ids))`).all({ ids: JSON.stringify(ids), ...(branchId ? { branchId } : {}) }).map((r) => [Number(r.id), r]))
      assert.deepEqual(plain(P.storedProductSalesReport(fold, limit, metadata)), plain(existing), `${name}: grouped by product (limit ${limit})`)
      assert.deepEqual(A.reportMoneyDiagnostic(P.storedProductSalesReport(fold, limit, metadata).rows[0] || {}), A.reportMoneyDiagnostic(existing.rows[0] || {}), `${name}: row diagnostic`)
    }
  }
}

(async () => {
  await check('the fixture is what the checks claim: every dirty past day, two branches, an anonymous customer, a NULL created_at sale', async () => {
    assert.deepEqual(pastDirty(), ['', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13'])
    assert.equal(anonymousIds().length, 1)
    assert.equal(raw.prepare('SELECT COUNT(DISTINCT branch_id) n FROM sales').get().n, 2)
  })

  await check('(off) with the switch unset or off NOTHING changes: both steps answer skipped, no row moves, the kernel is never called', async () => {
    const before = JSON.stringify(raw.prepare('SELECT * FROM sales_daily_totals ORDER BY business_date').all())
    let called = 0
    const spy = { version: kernel.version, computeDays: async (...args) => { called += 1; return kernel.computeDays(...args) } }
    assert.deepEqual(await w.cron.runSalesDailyRecompute(env, { nowMs: NOW, kernel: spy }), { skipped: 'switch-off' })
    assert.deepEqual(await w.cron.runSalesDailyReconcile(env, { nowMs: NOW, kernel: spy }), { skipped: 'switch-off' })
    assert.deepEqual(await w.cron.runSalesDailyRecompute(env, dep({ mode: 'off', kernel: spy })), { skipped: 'switch-off' })
    w.switches.primeReadSwitches(env, w.switches.parseReadSwitches(JSON.stringify({ epoch: 1, switches: { sales_daily: 'off' } })))
    assert.deepEqual(await w.cron.runSalesDailyRecompute(env, { nowMs: NOW, kernel: spy }), { skipped: 'switch-off' })
    assert.equal(called, 0)
    assert.equal(JSON.stringify(raw.prepare('SELECT * FROM sales_daily_totals ORDER BY business_date').all()), before)
    w.switches.primeReadSwitches(env, w.switches.parseReadSwitches(JSON.stringify({ epoch: 1, switches: { sales_daily: 'on' } })))
    const live = await w.cron.runSalesDailyRecompute(env, { nowMs: NOW })
    assert.ok(live.claimed > 0 && live.committed > 0, `the unset kernel argument runs the seam: ${JSON.stringify(live)}`)
  })

  await check('(i) recompute visits store every past day; today is never stored; the \'\' day is stored through its scope', async () => {
    const visits = await recomputeUntilClean()
    assert.ok(visits.every((v) => v.refused === 0 || v.refused === undefined), JSON.stringify(visits))
    for (const d of ['', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13']) {
      const row = rowOf(d)
      assert.equal(row.state, 0, d)
      assert.equal(row.kernel_version, T.SALES_DAILY_KERNEL_VERSION, d)
      assert.equal(row.refusal, null, `${d}: ${row.refusal}`)
      assert.ok(row.source_rows > 0, `${d} read rows`)
    }
    assert.equal(T.decodeSalesDailyPayload(rowOf('').payload).branches[1].bucket.counts.tx, 1)
    assert.deepEqual(Object.keys(T.decodeSalesDailyPayload(rowOf('2026-11-08').payload).branches).sort(), ['1'], '03:00Z sale is 2026-11-08, the 18:00Z one is 2026-11-09')
    assert.deepEqual(Object.keys(T.decodeSalesDailyPayload(rowOf('2026-11-09').payload).branches).sort(), ['1', '2'])
  })

  await check('(ii) the stored days, folded and finished, deep-equal the existing report functions: totals, series, by payment / branch / hour, customers, products, grouped by product', async () => {
    await assertParity('after the first fill')
  })

  await check('(ii-b) edits after the day was stored mark the day dirty and the next visit stores it again: an edited sale, a later payment, a cancellation, a date move, a delete, a rename', async () => {
    exec('UPDATE sales SET discount_usd = 1, total_usd = total_usd - 1 WHERE id = ?', S.editedLater)
    exec('UPDATE sales SET amount_paid_usd = 5 WHERE id = ?', S.notPaid)
    exec("UPDATE sales SET sale_status = 'cancelled' WHERE id = ?", S.cancelledLater)
    exec("UPDATE sales SET created_at = ? WHERE id = ?", day('2026-11-10', '09:00:00'), S.moved)
    exec('DELETE FROM sale_items WHERE sale_id = ?', S.deleted)
    exec('DELETE FROM sales WHERE id = ?', S.deleted)
    exec("UPDATE products SET name = 'Soap v2' WHERE id = ?", soap)
    assert.deepEqual(pastDirty(), ['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12'], 'exactly the touched days (the moved sale dirtied both of its days, the rename none)')
    await recomputeUntilClean()
    await assertParity('after edits')
  })

  await check('(iii) editing one sale of a stored day dirties the day, the next visit stores it again, and the figures follow', async () => {
    const before = P.storedTotals(P.foldStoredDays(stored('2026-11-13', '2026-11-13'), {}))
    exec('UPDATE sale_items SET quantity = 4, total_usd = 24 WHERE sale_id = ? AND id = (SELECT MIN(id) FROM sale_items WHERE sale_id = ?)', S.stable, S.stable)
    exec('UPDATE sales SET subtotal_usd = 24, total_usd = 24, amount_paid_usd = 24 WHERE id = ?', S.stable)
    assert.equal(rowOf('2026-11-13').state, 1)
    const visit = await w.cron.runSalesDailyRecompute(env, dep())
    assert.equal(visit.committed, 1)
    assert.equal(rowOf('2026-11-13').state, 0)
    const after = P.storedTotals(P.foldStoredDays(stored('2026-11-13', '2026-11-13'), {}))
    assert.notDeepEqual(plain(after), plain(before), 'the new figure is stored')
    await assertParity('after the edit')
  })

  await check('(iv) a write between claim and commit: the commit matches nothing, the day stays dirty and the next visit stores the new state', async () => {
    const racing = { version: kernel.version, computeDays: async (e, days) => { const result = await kernel.computeDays(e, days); exec('UPDATE sales SET discount_usd = 0.5, total_usd = total_usd - 0.5 WHERE id = ?', S.stable); return result } }
    exec('UPDATE sales SET payment_method = ? WHERE id = ?', 'Card', S.stable)
    const visit = await w.cron.runSalesDailyRecompute(env, dep({ kernel: racing }))
    assert.equal(visit.claimed, 1); assert.equal(visit.committed, 0); assert.equal(visit.refused, 1)
    assert.equal(rowOf('2026-11-13').state, 1, 'the write put the day back to dirty')
    assert.equal(rowOf('2026-11-13').computed_at !== null, true)
    await recomputeUntilClean()
    await assertParity('after the race')
  })

  await check('today is never computed: a sale today leaves its row dirty through every visit', async () => {
    sale({ created_at: day('2026-11-14', '01:00:00') }, [line(oil, 'Oil', 1, 11.25)])
    const visit = await w.cron.runSalesDailyRecompute(env, dep())
    assert.equal(visit.pending, 0)
    assert.equal(rowOf('2026-11-14').state, 1)
    assert.equal(rowOf('2026-11-14').payload, '{}')
    exec("DELETE FROM sale_items WHERE sale_id IN (SELECT id FROM sales WHERE created_at LIKE '2026-11-14%')"); exec("DELETE FROM sales WHERE created_at LIKE '2026-11-14%'")
  })

  await check('(v) a reconcile visit re-derives the stored days through the same kernel and finds no mismatch', async () => {
    exec("UPDATE sales_daily_totals SET state = state WHERE 0")
    const result = await w.cron.runSalesDailyReconcile(env, dep())
    assert.deepEqual(result.mismatched, [])
    assert.ok(result.matched >= 5, JSON.stringify(result))
    assert.equal(raw.prepare("SELECT COUNT(*) n FROM system_flags WHERE key = 'sales_daily_quarantine'").get().n, 0)
  })

  await check('(vi) a hand-corrupted stored payload: the reconcile quarantines, marks the day dirty and raises one alert (the real kernel, not a stand-in)', async () => {
    const d = '2026-11-10'
    const payload = JSON.parse(rowOf(d).payload)
    payload.branches[Object.keys(payload.branches)[0]].bucket.counts.tx += 7
    exec('UPDATE sales_daily_totals SET payload = ? WHERE business_date = ?', T.encodeSalesDailyPayload(payload), d)
    const alerts = []
    const result = await w.cron.runSalesDailyReconcile(env, dep({ alert: async (e, days, kind) => { alerts.push([kind, [...days]]); return true } }))
    assert.deepEqual(result.mismatched, [d])
    assert.equal(rowOf(d).state, 1)
    assert.equal(raw.prepare("SELECT COUNT(*) n FROM system_flags WHERE key = 'sales_daily_quarantine'").get().n, 1)
    assert.deepEqual(alerts, [['mismatch', [d]]])
    const again = await w.cron.runSalesDailyReconcile(env, dep({ alert: async () => { throw new Error('a second alert') } }))
    assert.equal(again.skipped, 'quarantined')
    assert.equal(alerts.length, 1)
  })

  await check('the seam counts every D1 call of a day honestly and hands back the kernel\'s own refusal for a day it cannot compute', async () => {
    let calls = 0
    const counting = { ...env, DB: { prepare: (sql) => { const s = env.DB.prepare(sql); return { get: (p) => { calls += 1; return s.get(p) }, all: (p) => { calls += 1; return s.all(p) }, run: (p) => { calls += 1; return s.run(p) } } }, batch: (items) => { calls += 1; return env.DB.batch(items) } } }
    const out = await kernel.computeDays(counting, ['2026-11-11', '2026-11-12'])
    const spent = [...out.values()].reduce((acc, v) => acc + v.queries, 0)
    assert.ok(calls > 0 && spent === calls, `the seam charged ${spent} calls, the database below it saw ${calls}`)
    const wrapped = out
    assert.deepEqual([...wrapped.keys()], ['2026-11-11', '2026-11-12'])
    exec('DROP TRIGGER sales_money_precision_update_0161')
    exec("UPDATE sales SET money_precision_version = 7 WHERE id = ?", S.stable)
    const refused = await kernel.computeDays(env, ['2026-11-13'])
    assert.equal(refused.get('2026-11-13').payload.branches && Object.keys(refused.get('2026-11-13').payload.branches).length, 0)
    assert.match(String(refused.get('2026-11-13').refusal), /^[a-z_]+$/, 'a refusal code')
  })

  console.log(`${passed} checks passed`)
})().catch((error) => { console.error(error); process.exit(1) })
