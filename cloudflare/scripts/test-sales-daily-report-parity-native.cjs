'use strict'
// The stored day's product and group sums against the REAL report functions (getProductSalesReport, getSalesGroupedReport), not against a copy of their arithmetic.
// A sales-daily world is filled by the real recompute cron (kernel, payload builder and row store all real); foldStoredDays over the stored payloads, with labels resolved at
// read time through labelOf (no label is stored) and anonymity applied at read time, must deep-equal what the reports return for one day, 7 days and all time, all branches
// and each branch. The stored rows (five sales_day_* tables) are tied to the same fold by the rows oracle, so rows == payload fold == report.
// Fixture: a return, a refund in riel, a cancelled (void) sale, a Not Paid sale, a riel cash sale, legacy sales with 4-place fractions and a fractional quantity, an anonymous
// customer, a customer made anonymous AFTER the sale (and after the days were stored), two lines of one product in one sale, a sale with no line, a line with no cost, null
// product ids named in two spellings, a sale with both discounts, two branches.
// Mutants of the copied arithmetic (salesDailyPayload.ts, group and product sums) must each turn red the section meant for them.
// Run (from cloudflare/): node scripts/test-sales-daily-report-parity-native.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')
const { snapshotLabelOf, createRowsOracle } = require('./harness/sales-daily-rows-oracle.cjs')
const { createLoader, SRC } = require('./harness/sales-daily-load.cjs')

const ROOT = path.join(__dirname, '..')
const migrations = fs.readdirSync(path.join(ROOT, 'migrations')).filter((f) => f.endsWith('.sql')).sort().map((f) => fs.readFileSync(path.join(ROOT, 'migrations', f), 'utf8').replace(/\r\n/g, '\n'))
const NOW = Date.parse('2026-11-14T05:00:00Z')
const PAYLOAD_FILE = path.join(SRC, 'lib', 'salesDailyPayload.ts')
const plain = (value) => JSON.parse(JSON.stringify(value))

const raw = openDb(migrations)
const statementOf = (sql) => {
  const stmt = raw.prepare(sql)
  return { get: async (p) => stmt.get(p), all: async (p) => stmt.all(p) || [], run: async (p) => { const r = stmt.run(p); return { changes: r.meta?.changes ?? 0, lastInsertRowid: Number(r.meta?.last_row_id ?? 0) } } }
}
const loader = createLoader(new Map([[path.normalize(path.join(SRC, 'lib/db.ts')), { getDb: (env) => env.DB }]]))
const env = { DB: { prepare: statementOf, batch: (items) => raw.batch(items) }, Business_OS_Analytics: { points: [], writeDataPoint(p) { this.points.push(p) } } }
const T = loader.src('lib/salesDailyTotals.ts'), P = loader.src('lib/salesDailyPayload.ts'), A = loader.src('lib/salesAnalytics.ts'), R = loader.src('lib/salesDailyRows.ts')
const S = loader.src('lib/salesDailyRowStore.ts'), cron = loader.src('lib/salesDailyCron.ts')
const kernel = loader.src('lib/salesDailyKernel.ts').getSalesDailyKernel()
const oracle = createRowsOracle({ A, P, T, R, tables: S.SALES_DAY_ROW_TABLES })

// ---- fixture ---------------------------------------------------------------------------------------------------------------------------------------------
const exec = (sql, ...params) => raw.prepare(sql).run(params)
const insert = (table, values) => { const names = Object.keys(values); return Number(raw.prepare(`INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(Object.values(values)).meta.last_row_id) }
exec("INSERT INTO branches(name) VALUES('LC Store')"); exec("INSERT INTO branches(name) VALUES('LC Shop')")
const customer = (name, anonymous = 0) => insert('customers', { name, is_anonymous: anonymous })
const sok = customer('Sok'), walkin = customer('Walk-in', 1), dara = customer('Dara'), chan = customer('Chan')
exec("INSERT INTO system_flags(key, value) SELECT 'stock_transaction_permit', value FROM system_flags WHERE key = 'stock_schema_epoch'")
const product = (name) => insert('products', { name })
const soap = product('Soap'), cream = product('Cream'), oil = product('Oil')
exec("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'")
let receipt = 0
function sale(values, lines = []) {
  receipt += 1
  const subtotal = lines.reduce((acc, l) => acc + l.total, 0)
  const id = insert('sales', { receipt_number: `R${receipt}`, client_request_id: `req-${receipt}`, loyalty_accrual: 0, branch_id: 1, branch_name: 'LC Store', payment_method: 'Cash', sale_status: 'completed', subtotal_usd: subtotal, total_usd: subtotal, amount_paid_usd: subtotal, ...values })
  for (const l of lines) insert('sale_items', { sale_id: id, product_id: l.product, product_name: l.name, quantity: l.qty, total_usd: l.total, cost_price_usd: l.cost === undefined ? l.total / l.qty / 2 : l.cost })
  return id
}
const line = (productId, name, qty, unit, cost) => ({ product: productId, name, qty, total: qty * unit, cost })
const day = (d, time = '03:00:00') => `${d}T${time}.000Z`
const S_ = {}
S_.edited = sale({ created_at: day('2026-11-08'), customer_id: sok, customer_name: 'Sok' }, [line(soap, 'Soap', 2, 2.5), line(cream, 'Cream', 1, 6)])
S_.boundary = sale({ created_at: day('2026-11-08', '18:00:00'), branch_id: 2, branch_name: 'LC Shop', customer_id: walkin, customer_name: 'Walk-in', payment_method: 'ABA' }, [line(oil, 'Oil', 1, 11.25)])
S_.chan1 = sale({ created_at: day('2026-11-08', '09:30:00'), customer_id: chan, customer_name: 'Chan', payment_method: 'Card' }, [line(cream, 'Cream', 2, 6.5)])
S_.notPaid = sale({ created_at: day('2026-11-09', '04:00:00'), customer_id: sok, customer_name: 'Sok', sale_status: 'awaiting_payment', amount_paid_usd: 2 }, [line(cream, 'Cream', 2, 6)])
S_.riel = sale({ created_at: day('2026-11-10'), branch_id: 2, branch_name: 'LC Shop', payment_method: 'Cash KHR', amount_paid_usd: 0, amount_paid_khr: 41000, exchange_rate: 4100 }, [line(oil, 'Oil', 1, 10)])
S_.returnedRiel = sale({ created_at: day('2026-11-10', '05:00:00'), customer_id: dara, customer_name: 'Dara' }, [line(soap, 'Soap', 4, 2.5)])
S_.chan2 = sale({ created_at: day('2026-11-10', '11:15:00'), branch_id: 2, branch_name: 'LC Shop', customer_id: chan, customer_name: 'Chan', payment_method: 'ABA' }, [line(soap, 'Soap', 3, 2.5), line(soap, 'Soap', 1, 2.5)])
S_.refundedUsd = sale({ created_at: day('2026-11-11'), customer_id: dara, customer_name: 'Dara', payment_method: 'Card' }, [line(oil, 'Oil', 2, 11.25)])
S_.discounted = sale({ created_at: day('2026-11-11', '04:00:00'), customer_id: sok, customer_name: 'Sok', discount_usd: 1, membership_discount_usd: 0.5, subtotal_usd: 12, total_usd: 10.5, amount_paid_usd: 10.5 }, [line(cream, 'Cream', 2, 6)])
S_.fraction = sale({ created_at: day('2026-11-11', '08:00:00'), branch_id: 2, branch_name: 'LC Shop', customer_id: chan, customer_name: 'Chan' }, [{ product: soap, name: 'Soap', qty: 0.3333, total: 3.3333, cost: 1.1111 }, line(null, 'Loose gift', 1, 1, null), line(null, ' LOOSE GIFT ', 1, 1.5)])
S_.noLine = sale({ created_at: day('2026-11-11', '12:00:00'), total_usd: 5, subtotal_usd: 5, amount_paid_usd: 5 }, [])
S_.voided = sale({ created_at: day('2026-11-12'), customer_id: sok, customer_name: 'Sok', sale_status: 'cancelled' }, [line(cream, 'Cream', 1, 6)])
S_.chan3 = sale({ created_at: day('2026-11-12', '06:00:00'), customer_id: chan, customer_name: 'Chan' }, [line(null, ' LOOSE GIFT ', 2, 1.5)])
S_.stable = sale({ created_at: day('2026-11-13'), customer_id: dara, customer_name: 'Dara' }, [line(cream, 'Cream', 3, 6)])
const returnOf = (saleId, values, productId, qty) => {
  const id = insert('returns', { sale_id: saleId, status: 'completed', return_scope: 'customer', branch_id: 1, ...values })
  const item = raw.prepare('SELECT id FROM sale_items WHERE sale_id = ? ORDER BY id LIMIT 1').get([saleId])
  insert('return_items', { return_id: id, sale_item_id: item.id, product_id: productId, quantity: qty, cost_price_usd: 1, stock_action: 'restock', return_to_stock: 1, total_usd: values.total_refund_usd })
}
returnOf(S_.returnedRiel, { total_refund_usd: 5, refund_currency: 'KHR', owed_reduction_usd: 0, created_at: day('2026-11-13', '09:00:00') }, soap, 2)
returnOf(S_.refundedUsd, { total_refund_usd: 11.25, refund_currency: 'USD', owed_reduction_usd: 0, created_at: day('2026-11-12', '10:00:00') }, oil, 1)
returnOf(S_.notPaid, { total_refund_usd: 6, refund_currency: 'USD', owed_reduction_usd: 6, created_at: day('2026-11-10', '10:00:00') }, cream, 1)
exec('UPDATE sales_daily_totals SET state = 1')
exec(`UPDATE system_flags SET value = json_set(value, '$.kernel', ${T.SALES_DAILY_KERNEL_VERSION}) WHERE key = 'sales_daily_coverage'`)

const pastDirty = () => raw.prepare("SELECT business_date FROM sales_daily_totals WHERE state <> 0 AND business_date < '2026-11-14' ORDER BY business_date").all().map((r) => r.business_date)
const dep = () => ({ mode: 'on', nowMs: NOW, kernel, alert: async () => true })
const anonymousIds = () => raw.prepare('SELECT id FROM customers WHERE is_anonymous <> 0').all().map((r) => r.id)
const storedAll = () => raw.prepare('SELECT business_date, payload FROM sales_daily_totals WHERE business_date <> \'\' AND state = 0 ORDER BY business_date').all().map((r) => [r.business_date, T.decodeSalesDailyPayload(r.payload)])

// ---- the reports, read once per window and branch ----------------------------------------------------------------------------------------------------------
const WINDOWS = [
  { name: 'one day', from: '2026-11-10', to: '2026-11-10', f: { startDate: '2026-11-10', endDate: '2026-11-10' } },
  { name: '7 days', from: '2026-11-07', to: '2026-11-13', f: { startDate: '2026-11-07', endDate: '2026-11-13' } },
  { name: 'all time', from: '2000-01-01', to: '9999-12-31', f: {} },
]
const BY = { pay: 'payment_method', br: 'branch', hr: 'hour', cu: 'customer' }
const LIMITS = [200, 2]
let cache = new Map()
async function reportsFor(win, branchId) {
  const key = `${win.name}/${branchId ?? 'all'}`
  if (cache.has(key)) return cache.get(key)
  const f = branchId ? { ...win.f, branchId } : { ...win.f }
  const snapshot = await A.readSalesReportSnapshot(env, f)
  const groups = {}
  for (const [dim, by] of Object.entries(BY)) groups[dim] = await A.getSalesGroupedReport(env, f, by, 2000)
  const products = {}
  for (const limit of LIMITS) products[limit] = await A.getProductSalesReport(env, f, limit)
  const entry = { f, snapshot, labelOf: snapshotLabelOf(A, snapshot), groups, products }
  cache.set(key, entry)
  return entry
}
const metadataOf = (ids, branchId) => new Map(raw.prepare(`SELECT p.id,p.name,p.barcode,p.category,cat.id AS category_id,${branchId ? 'COALESCE((SELECT SUM(bs.quantity) FROM branch_stock bs WHERE bs.product_id=p.id AND bs.branch_id=@branchId),0)' : 'COALESCE(p.stock_quantity,0)'} AS on_hand_qty FROM products p LEFT JOIN categories cat ON lower(trim(cat.name))=lower(trim(COALESCE(p.category,''))) AND COALESCE(p.category,'')<>'' WHERE p.id IN (SELECT value FROM json_each(@ids))`).all({ ids: JSON.stringify(ids), ...(branchId ? { branchId } : {}) }).map((r) => [Number(r.id), r]))
const places = (text) => T.textToExact(text).toNumber(A.BUCKET_MONEY_PLACES)
const CU_ONLY = ['gross_sales_usd', 'store_discount_usd', 'membership_discount_usd', 'refund_usd']
const keyed = (rows) => [...rows].sort((a, b) => a.key.localeCompare(b.key))
const fromFold = (dim, g) => ({ key: g.key, label: g.label, entity_id: g.entity_id, tx_count: g.t, revenue_usd: places(g.r), ...(dim === 'cu' ? { gross_sales_usd: places(g.g), store_discount_usd: places(g.sd), membership_discount_usd: places(g.md), refund_usd: places(g.rf) } : {}) })
const fromReport = (dim, r) => ({ key: r.key, label: r.label, entity_id: r.entity_id, tx_count: r.tx_count, revenue_usd: r.revenue_usd, ...(dim === 'cu' ? Object.fromEntries(CU_ONLY.map((k) => [k, r[k]])) : {}) })

/** Throws an assertion whose message starts with the section that differs: [products ...] or [groups <dim> ...]. */
async function compareAll(Pm, daysMap, tag, { withAnonymous = true } = {}) {
  for (const win of WINDOWS) for (const branchId of [undefined, 1, 2]) {
    const name = `${tag}: ${win.name}${branchId ? ` branch ${branchId}` : ''}`
    const reports = await reportsFor(win, branchId)
    const days = [...daysMap].filter(([d]) => d >= win.from && d <= win.to)
    const fold = Pm.foldStoredDays(days, { branchId, anonymousCustomerIds: withAnonymous ? anonymousIds() : [], labelOf: reports.labelOf })
    for (const limit of LIMITS) {
      const ids = Pm.storedProductPageIds(fold, limit)
      assert.deepEqual(plain(Pm.storedProductSalesReport(fold, limit, metadataOf(ids, branchId))), plain(reports.products[limit]), `[products limit ${limit}] ${name}`)
    }
    for (const dim of Object.keys(BY)) {
      assert.deepEqual(keyed(fold[dim].map((g) => fromFold(dim, g))), keyed(reports.groups[dim].rows.map((r) => fromReport(dim, r))), `[groups ${dim}] ${name}`)
      assert.equal(fold[dim].length, reports.groups[dim].total_groups, `[groups ${dim} total_groups] ${name}`)
    }
  }
}

function loadMutant(patch) {
  const original = fs.readFileSync(PAYLOAD_FILE, 'utf8').replace(/\r\n/g, '\n')
  assert.equal(original.split(patch.from).length - 1, 1, `the mutant anchor occurs once: ${patch.from.slice(0, 70)}`)
  const { outputText } = ts.transpileModule(original.replace(patch.from, () => patch.to), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: PAYLOAD_FILE })
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', outputText)(mod.exports, (id) => loader.src(`lib/${path.basename(id)}.ts`), mod)
  return mod.exports
}

let passed = 0
const check = async (name, run) => { await run(); passed += 1; console.log(`PASS ${name}`) }
const snapshotsOf = () => raw.prepare('SELECT business_date, payload FROM sales_daily_totals ORDER BY business_date').all()

;(async () => {
  await check('the fixture is what the checks claim', async () => {
    assert.equal(raw.prepare('SELECT COUNT(DISTINCT branch_id) n FROM sales').get().n, 2)
    assert.equal(raw.prepare("SELECT COUNT(*) n FROM sales WHERE sale_status = 'cancelled'").get().n, 1)
    assert.equal(raw.prepare("SELECT COUNT(*) n FROM sales WHERE sale_status = 'awaiting_payment'").get().n, 1)
    assert.equal(raw.prepare('SELECT COUNT(*) n FROM returns').get().n, 3)
    assert.equal(raw.prepare('SELECT COUNT(*) n FROM sales WHERE money_precision_version = 0').get().n > 0, true, 'legacy sales')
    assert.deepEqual(anonymousIds(), [walkin])
    assert.equal(raw.prepare('SELECT COUNT(*) n FROM sale_items WHERE product_id IS NULL').get().n, 3)
  })

  await check('every past day is stored by the real cron, rows included', async () => {
    for (let i = 0; i < 40 && pastDirty().length; i += 1) await cron.runSalesDailyRecompute(env, dep())
    assert.deepEqual(pastDirty(), [])
    for (const table of Object.values(S.SALES_DAY_ROW_TABLES)) assert.ok(raw.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n > 0, `${table} holds rows`)
    const built = A.readSalesReportSnapshot(env, {}).then((snapshot) => P.dayPayloadsFromSnapshot(snapshot))
    for (const [d, payload] of await built) if (d !== '') assert.deepEqual(plain(storedAll().find(([sd]) => sd === d)[1]), plain(payload), `${d}: the stored payload is the builder's`)
  })

  await check('products and every stored group dimension deep-equal getProductSalesReport and getSalesGroupedReport (3 windows x all branches and each)', async () => {
    await compareAll(P, storedAll(), 'stored')
  })

  await check('rows == payload fold: the five tables agree with the fold of the stored payloads, which equals the reports above', async () => {
    for (const win of WINDOWS) for (const branchId of [null, 1, 2]) {
      const reports = await reportsFor(win, branchId ?? undefined)
      const o = createRowsOracle({ A, P, T, R, tables: S.SALES_DAY_ROW_TABLES, labelOf: reports.labelOf })
      const days = storedAll().filter(([d]) => d >= win.from && d <= win.to)
      const found = o.problemsOf(raw.db, days, branchId, { from: win.from, to: win.to })
      assert.deepEqual(found, [], `${win.name} branch ${branchId ?? 'all'}`)
    }
  })

  await check('a customer made anonymous AFTER the sale: stored days unchanged, the fold with the live anonymous ids equals the report, the fold without them differs (a reader requirement)', async () => {
    const before = JSON.stringify(snapshotsOf())
    exec('UPDATE customers SET is_anonymous = 1 WHERE id = ?', chan)
    assert.equal(JSON.stringify(snapshotsOf()), before, 'making a customer anonymous leaves every stored payload as it was')
    assert.deepEqual(pastDirty(), [], 'and dirties no day')
    cache = new Map()
    await compareAll(P, storedAll(), 'after chan became anonymous')
    const all = await reportsFor(WINDOWS[2], undefined)
    const reportCu = all.groups.cu.rows
    assert.equal(reportCu.some((r) => r.key === `id:${chan}`), false, 'the real report has no group for the now anonymous customer')
    const general = reportCu.find((r) => r.key === 'general')
    assert.deepEqual([general.label, general.entity_id], ['', null])
    const days = storedAll()
    const withIds = P.foldStoredDays(days, { anonymousCustomerIds: anonymousIds(), labelOf: all.labelOf })
    const without = P.foldStoredDays(days, { anonymousCustomerIds: [walkin], labelOf: all.labelOf })
    assert.equal(withIds.cu.some((g) => g.key === `id:${chan}`), false)
    const leak = without.cu.find((g) => g.key === `id:${chan}`)
    assert.ok(leak && leak.label === 'Chan', 'without the live anonymous ids the fold names the customer: the reader MUST pass them')
    const generalWith = withIds.cu.find((g) => g.key === 'general'), generalWithout = without.cu.find((g) => g.key === 'general')
    assert.equal(generalWith.t, generalWithout.t + leak.t, 'the anonymous customer\'s sales fold into general only when the ids are passed')
    console.log(`   report: general t=${general.tx_count} label='' entity=null, no id:${chan}; fold with ids: same; fold without ids: id:${chan} label '${leak.label}' t=${leak.t}`)
    await assert.rejects(() => compareAll(P, storedAll(), 'no anonymous ids', { withAnonymous: false }), /\[groups cu/, 'forgetting the ids turns the customer comparison red')
    exec('UPDATE customers SET is_anonymous = 0 WHERE id = ?', chan)
    cache = new Map()
    await compareAll(P, storedAll(), 'chan named again')
  })

  const MUTANTS = [
    ['group revenue without the refund', 'const recognizedNet = fact.net.add(fact.adjustment).subtract(fact.refund)', 'const recognizedNet = fact.net.add(fact.adjustment)', /\[groups /],
    ['group sale count doubled', 'group.t += 1', 'group.t += 2', /\[groups /],
    ['customer gross from the net', 'group.g = sumOf(group.g, fact.subtotal)', 'group.g = sumOf(group.g, fact.net)', /\[groups cu/],
    ['customer store and membership discount swapped', 'group.sd = sumOf(group.sd, fact.storeDiscount); group.md = sumOf(group.md, fact.membershipDiscount)', 'group.sd = sumOf(group.sd, fact.membershipDiscount); group.md = sumOf(group.md, fact.storeDiscount)', /\[groups cu/],
    ['customer refund from the adjustment', 'group.rf = sumOf(group.rf, fact.refund)', 'group.rf = sumOf(group.rf, fact.adjustment)', /\[groups cu/],
    ['product quantity doubled', 'product.q.add(quantity)', 'product.q.add(quantity.add(quantity))', /\[products/],
    ['product line sales doubled', "product.ls.add(reportMoney(item, 'total_usd', fact.version))", "product.ls.add(reportMoney(item, 'total_usd', fact.version).add(reportMoney(item, 'total_usd', fact.version)))", /\[products/],
    ['product cost without the quantity', 'product.c.add(unit.multiply(quantity))', 'product.c.add(unit)', /\[products/],
    ['lines without a cost not counted', 'if (item.cost_price_usd == null) product.m += 1', 'if (item.cost_price_usd == null) product.m += 0', /\[products/],
    ['sales of a product counted per line', 'if (!seen.has(key)) { seen.add(key); product.sc += 1 }', '{ seen.add(key); product.sc += 1 }', /\[products/],
    ['sales with a line counted for every sale', 'if (saleItems.length) cell.psc += 1', 'cell.psc += 1', /\[products/],
    ['null-id product keyed by the raw name', '`name:${name.trim().toLowerCase()}`', '`name:${name}`', /\[products/],
    ['product name from the last line instead of the first', 'if (Number(item.id) < product.n0[0]) product.n0 = [Number(item.id), name]', 'if (Number(item.id) > product.n0[0]) product.n0 = [Number(item.id), name]', /\[products/],
  ]
  const allSnapshot = await A.readSalesReportSnapshot(env, {})
  await check('the control: the real builder passes the very comparison the mutants must fail', async () => {
    await compareAll(P, new Map([...P.dayPayloadsFromSnapshot(allSnapshot)].filter(([d]) => d !== '')), 'real builder')
  })
  for (const [name, from, to, section] of MUTANTS) {
    await check(`mutant: ${name} turns the intended section red`, async () => {
      const mutant = loadMutant({ from, to })
      const days = new Map([...mutant.dayPayloadsFromSnapshot(allSnapshot)].filter(([d]) => d !== ''))
      let message = null
      try { await compareAll(mutant, days, name) } catch (error) { message = String(error.message) }
      assert.ok(message !== null, 'the mutant must be caught')
      assert.match(message, section, `caught by the wrong section: ${message.slice(0, 120)}`)
    })
  }
  console.log(`${passed} checks passed`)
})().catch((error) => { console.error(error); process.exit(1) })
