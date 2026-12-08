'use strict'
// The Sales screen's header strip (GET /api/sales/stats) read from the stored days: switch ON must return exactly what switch OFF returns, and must say HOW it answered.
// A sales-daily world is filled by the REAL recompute cron (kernel, payload builder, row store). The compared pair is today's reader (readSalesHeaderTotals) against
// readStoredSalesHeaderTotals(...) ?? readSalesHeaderTotals(...), which is what the route does; every case is one window (the screen's presets with its whole-day clock range and
// without it, plus custom ranges) in one state of the world. Each case also states the expected outcome (stored with N live days, or fallback with a reason) from the state alone, so a
// reader that always falls back cannot pass, and one that answers when it must not cannot pass either.
// States: all days clean; today has sales; today + 2 dirty past days; today stored but stale (readable row, new sale: today is never read from the store); Free plan with
// more dirty days than salesDailyLiveDirtyDaysMax (and exactly the maximum); a day the kernel refuses; the global gate closed three ways; an older epoch; an older kernel version.
// The world mixes both money precisions: legacy days (money_precision_version 0), September days of current-precision sales only (a partial return paid in riel, a return on a Not Paid
// sale, a full return, a void, a riel cash sale, both discounts, tax with a rounding adjustment), a day with both (25 October) and today with both; two states make a current-precision day
// and the both-day live. The reader's precision label never reaches the six figures (two equivalent mutants are asserted to stay equal); a canonical-only window losing a sum is red.
// The header's sale_count / cancelled_count are also tied to a plain SQL count of the sales of every window.
// Mutants (a scratch copy of the reader, never the tree): a remainder dropped; today read from the store; the readable rule removed; a fallback that still returns stored
// figures; the gate ignored; the live-days cap ignored; the switch ignored; the all-live rule dropped; the live days not read (a stored-only answer). Today / a dirty day read from the store
// AND computed live (counted twice) are the 'today read from the store' and 'readable rule removed' mutants. Each must be red.
// Run (from cloudflare/): node scripts/test-sales-daily-header-reader-native.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')
const { createLoader, SRC } = require('./harness/sales-daily-load.cjs')

const ROOT = path.join(__dirname, '..')
const migrations = fs.readdirSync(path.join(ROOT, 'migrations')).filter((f) => f.endsWith('.sql')).sort().map((f) => fs.readFileSync(path.join(ROOT, 'migrations', f), 'utf8').replace(/\r\n/g, '\n'))
const NOW = Date.parse('2026-11-14T05:00:00Z')
const TODAY = '2026-11-14'
const plain = (value) => JSON.parse(JSON.stringify(value))

const raw = openDb(migrations)
const stats = { statements: 0 }
let beforeRead = null
const statementOf = (sql) => {
  stats.statements += 1
  const stmt = raw.prepare(sql)
  return { get: async (p) => stmt.get(p), all: async (p) => { if (beforeRead) beforeRead(sql, p); return stmt.all(p) || [] }, run: async (p) => { const r = stmt.run(p); return { changes: r.meta?.changes ?? 0, lastInsertRowid: Number(r.meta?.last_row_id ?? 0) } } }
}
const loader = createLoader(new Map([[path.normalize(path.join(SRC, 'lib/db.ts')), { getDb: (env) => env.DB }]]))
const points = []
const env = { DB: { prepare: statementOf, batch: (items) => raw.batch(items) }, Business_OS_Analytics: { writeDataPoint(p) { points.push(p) } } }
const T = loader.src('lib/salesDailyTotals.ts'), A = loader.src('lib/salesAnalytics.ts'), cron = loader.src('lib/salesDailyCron.ts')
const kernel = loader.src('lib/salesDailyKernel.ts').getSalesDailyKernel()
const switches = loader.src('lib/readSwitches.ts'), tiers = loader.src('lib/planTier.ts')
const REAL = loader.src('lib/salesDailyHeaderReader.ts')

// ---- fixture (the report-parity native's world, plus statuses and a sale today) -----------------------------------------------------------------------------------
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
S_.voidedNoLine = sale({ created_at: day('2026-11-12', '07:00:00'), sale_status: 'cancelled', total_usd: 3, subtotal_usd: 3, amount_paid_usd: 0 }, [])
S_.chan3 = sale({ created_at: day('2026-11-12', '06:00:00'), customer_id: chan, customer_name: 'Chan' }, [line(null, ' LOOSE GIFT ', 2, 1.5)])
S_.partial = sale({ created_at: day('2026-11-12', '08:00:00'), sale_status: 'partial_return', customer_id: dara, customer_name: 'Dara' }, [line(oil, 'Oil', 1, 11.25)])
S_.returned = sale({ created_at: day('2026-11-12', '09:00:00'), sale_status: 'returned', customer_id: dara, customer_name: 'Dara' }, [line(oil, 'Oil', 1, 11.25)])
S_.fine = sale({ created_at: day('2026-11-10', '07:00:00'), discount_usd: 0.33335, tax_usd: 0.12345, subtotal_usd: 5, total_usd: 4.8, amount_paid_usd: 4.8 }, [line(soap, 'Soap', 2, 2.5)])
// two legacy sales whose halves of 1/10000 meet on one day: only the summed remainders carry the figure over a rounding edge (0.0049 stored + 0.0001 of remainders = 0.005)
S_.halfA = sale({ created_at: day('2026-11-04'), subtotal_usd: 0.00495, total_usd: 0.00495, amount_paid_usd: 0.00495 }, [{ product: soap, name: 'Soap', qty: 1, total: 0.00495, cost: 0 }])
S_.halfB = sale({ created_at: day('2026-11-05'), subtotal_usd: 0.00005, total_usd: 0.00005, amount_paid_usd: 0.00005 }, [{ product: soap, name: 'Soap', qty: 1, total: 0.00005, cost: 0 }])
S_.stable = sale({ created_at: day('2026-11-13'), customer_id: dara, customer_name: 'Dara' }, [line(cream, 'Cream', 3, 6)])
const returnOf = (saleId, values, productId, qty) => {
  const id = insert('returns', { sale_id: saleId, status: 'completed', return_scope: 'customer', branch_id: 1, ...values })
  const item = raw.prepare('SELECT id FROM sale_items WHERE sale_id = ? ORDER BY id LIMIT 1').get([saleId])
  insert('return_items', { return_id: id, sale_item_id: item.id, product_id: productId, quantity: qty, cost_price_usd: 1, stock_action: 'restock', return_to_stock: 1, total_usd: values.total_refund_usd })
}
returnOf(S_.returnedRiel, { total_refund_usd: 5, refund_currency: 'KHR', owed_reduction_usd: 0, created_at: day('2026-11-13', '09:00:00') }, soap, 2)
returnOf(S_.refundedUsd, { total_refund_usd: 11.25, refund_currency: 'USD', owed_reduction_usd: 0, created_at: day('2026-11-12', '10:00:00') }, oil, 1)
returnOf(S_.notPaid, { total_refund_usd: 6, refund_currency: 'USD', owed_reduction_usd: 6, created_at: day('2026-11-10', '10:00:00') }, cream, 1)
returnOf(S_.returned, { total_refund_usd: 11.25, refund_currency: 'USD', owed_reduction_usd: 0, created_at: day('2026-11-12', '12:00:00') }, oil, 1)
// ---- current-precision sales (money_precision_version 1, what the shop writes today): September holds only these, 25 October holds one of each precision ------------------
const ENT = loader.src('lib/customerReturnEntitlement.ts')
const round2 = (n) => Math.round(n * 100) / 100
const v1 = (calc, extra = {}) => { const total = round2(calc); return { money_precision_version: 1, calculated_total_usd: calc, rounding_adjustment_usd: Number((total - calc).toFixed(4)), total_usd: total, amount_paid_usd: total, ...extra } }
function v1Return(saleId, { qty, before, sold, net, currency, owed = 0, at }, productId) {
  const after = before + qty
  const calculated = Number((ENT.prorateCustomerReturnMoney4(net, after, sold) - ENT.prorateCustomerReturnMoney4(net, before, sold)).toFixed(4))
  const total = round2(calculated)
  const item = raw.prepare('SELECT id FROM sale_items WHERE sale_id = ? ORDER BY id LIMIT 1').get([saleId])
  const id = insert('returns', { sale_id: saleId, status: 'completed', return_scope: 'customer', branch_id: 1, money_precision_version: 1, calculated_refund_usd: calculated, rounding_adjustment_usd: Number((total - calculated).toFixed(4)), total_refund_usd: total, refund_currency: currency, owed_reduction_usd: owed, created_at: at })
  const snapshot = { version: 1, sale_id: saleId, sale_item_id: item.id, line_key: `line-${item.id}`, pool_key: `pool-${item.id}`, source_sale_revision: 1, source_pricing_snapshot_digest: 'a'.repeat(64),
    sold_quantity: sold, return_quantity: qty, returned_quantity_before: before, returned_quantity_after: after,
    receipt_allocation: { discount_usd: 0, membership_discount_usd: 0, tax_usd: 0, net_entitlement_usd: net }, net_entitlement_usd: net,
    calculated_refund_before_usd: ENT.prorateCustomerReturnMoney4(net, before, sold), calculated_refund_after_usd: ENT.prorateCustomerReturnMoney4(net, after, sold),
    calculated_refund_usd: calculated, calculated_refund_khr: Number((calculated * 4000).toFixed(4)), exchange_rate: 4000, sale_product_entitlement_usd: net, sale_product_payout_cap_usd: round2(net) }
  insert('return_items', { return_id: id, sale_item_id: item.id, product_id: productId, quantity: qty, cost_price_usd: 1, stock_action: 'restock', return_to_stock: 1, total_usd: calculated, refund_snapshot_json: JSON.stringify(snapshot) })
}
S_.v1Adj = sale(v1(8.6234, { created_at: day('2026-09-10'), customer_id: sok, customer_name: 'Sok', sale_status: 'partial_return', subtotal_usd: 10, discount_usd: 1, membership_discount_usd: 0.5, tax_usd: 0.1234 }), [line(soap, 'Soap', 4, 2.5)])
S_.v1NotPaid = sale(v1(12, { created_at: day('2026-09-10', '04:00:00'), customer_id: sok, customer_name: 'Sok', sale_status: 'awaiting_payment', amount_paid_usd: 2 }), [line(cream, 'Cream', 2, 6)])
S_.v1Riel = sale(v1(10, { created_at: day('2026-09-11', '02:00:00'), branch_id: 2, branch_name: 'LC Shop', payment_method: 'Cash KHR', amount_paid_usd: 0, amount_paid_khr: 41000, exchange_rate: 4100 }), [line(oil, 'Oil', 1, 10)])
S_.v1Void = sale(v1(6, { created_at: day('2026-09-11', '05:00:00'), sale_status: 'cancelled', amount_paid_usd: 0 }), [line(cream, 'Cream', 1, 6)])
S_.v1Full = sale(v1(22.5, { created_at: day('2026-09-11', '06:00:00'), customer_id: dara, customer_name: 'Dara', sale_status: 'returned', payment_method: 'Card' }), [line(oil, 'Oil', 2, 11.25)])
S_.bothLegacy = sale({ created_at: day('2026-10-25'), customer_id: chan, customer_name: 'Chan', subtotal_usd: 10.8333, total_usd: 10.8333, amount_paid_usd: 10.8333 }, [line(soap, 'Soap', 3, 2.5), { product: soap, name: 'Soap', qty: 0.3333, total: 3.3333, cost: 1.1111 }])
S_.bothV1 = sale(v1(6, { created_at: day('2026-10-25', '08:00:00'), customer_id: sok, customer_name: 'Sok' }), [line(cream, 'Cream', 1, 6)])
v1Return(S_.v1Adj, { qty: 2, before: 0, sold: 4, net: 8.6234, currency: 'KHR', at: day('2026-09-12', '03:00:00') }, soap)
v1Return(S_.v1NotPaid, { qty: 1, before: 0, sold: 2, net: 12, currency: 'USD', owed: 6, at: day('2026-09-12', '04:00:00') }, cream)
v1Return(S_.v1Full, { qty: 2, before: 0, sold: 2, net: 22.5, currency: 'USD', at: day('2026-09-11', '09:00:00') }, oil)
exec('UPDATE sales_daily_totals SET state = 1')
exec(`UPDATE system_flags SET value = json_set(value, '$.kernel', ${T.SALES_DAILY_KERNEL_VERSION}) WHERE key = 'sales_daily_coverage'`)

const rowOf = (d) => raw.prepare('SELECT * FROM sales_daily_totals WHERE business_date = ?').get([d])
const pastDirty = () => raw.prepare("SELECT business_date FROM sales_daily_totals WHERE state <> 0 AND business_date <> '' AND business_date < ? ORDER BY business_date").all([TODAY]).map((r) => r.business_date)
const rowDays = () => raw.prepare("SELECT business_date FROM sales_daily_totals WHERE business_date <> '' AND business_date < ? ORDER BY business_date").all([TODAY]).map((r) => r.business_date)
const dep = (nowMs = NOW) => ({ mode: 'on', nowMs, kernel, alert: async () => true })
async function cronUntilClean(nowMs = NOW) {
  for (let i = 0; i < 60 && pastDirty().length; i += 1) await cron.runSalesDailyRecompute(env, dep(nowMs))
  assert.deepEqual(pastDirty(), [], 'no past day is left dirty')
}

// ---- readers: the real one and the mutants (scratch copies of its source, compiled in place of the file) --------------------------------------------------------------
const READER_FILE = path.join(SRC, 'lib', 'salesDailyHeaderReader.ts')
const readerSource = fs.readFileSync(READER_FILE, 'utf8').replace(/\r\n/g, '\n')
function mutant(name, edits) {
  let text = readerSource
  for (const [from, to] of edits) {
    assert.ok(text.includes(from), `${name}: the mutant anchor exists: ${from.slice(0, 60)}`)
    text = text.split(from).join(to)
  }
  const { outputText } = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: READER_FILE })
  const mod = { exports: {} }
  new Function('exports', 'require', 'module', outputText)(mod.exports, (id) => (id.startsWith('.') ? loader.src(`lib/${path.basename(id)}.ts`) : require(id)), mod)
  return mod.exports
}
const READABLE = "AND ${salesDayRowsReadable('business_date')}"
const readers = {
  real: REAL,
  'remainder dropped': mutant('remainder dropped', [["if (row.k !== 'r') continue", 'continue']]),
  'today read from the store': mutant('today from store', [['business_date < @today', 'business_date <= @today']]),
  'readable rule removed': mutant('readable rule removed', [[READABLE, '']]),
  'fallback returns stored figures': mutant('fallback returns figures', [['const fallback = (reason: string, liveDays = 0): null => { note(env, \'fallback\', reason, liveDays); return null }', "const fallback = (reason: string, liveDays = 0): null => { note(env, 'fallback', reason, liveDays); return { revenue_usd: 0, pending_revenue_usd: 0, revenue_without_not_paid_usd: 0, not_paid_owed_usd: 0, sale_count: 0, cancelled_count: 0 } as never }"]]),
  'gate ignored': mutant('gate ignored', [["if (!(await salesDailyRowReadsOpen(db))) return fallback('gate')", '']]),
  'all-live rule dropped': mutant('all-live dropped', [["if (from === today && to === today) return fallback('all-live', 1)", ''], ["if (days.length === dayCount(from, to)) return fallback('all-live', days.length)", '']]),
  'live days not read': mutant('live days not read', [['for (const run of runs) buckets.push(', 'for (const run of []) buckets.push(']]),
  'live-days cap ignored': mutant('cap ignored', [["if (liveDays.size > limits.salesDailyLiveDirtyDaysMax) return fallback('live-days', liveDays.size)", '']]),
  'current-precision window loses its recognized sum': mutant('v1 window loses recognized', [["const money = Object.fromEntries(REPORT_EXACT_KEYS.map((key, index) => [key, sums[index].text()]))", "const onlyCurrent = count(total[`a${(MONEY_COLUMNS as readonly string[]).indexOf('legacy_n')}`]) === 0\n  const money = Object.fromEntries(REPORT_EXACT_KEYS.map((key, index) => [key, onlyCurrent && key === 'recognizedNet' ? '0' : sums[index].text()]))"]]),
  'precision mode never canonical': mutant('mode never canonical', [["stored.legacy === 0 ? 'canonical_v1' : 'exact_recorded'", "'exact_recorded'"]]),
  'switch ignored': mutant('switch ignored', [['if (!(await readSwitch(env, SALES_DAILY_SWITCH))) return null', '']]),
}

// ---- the requests ------------------------------------------------------------------------------------------------------------------------------------------------
const WINDOWS = [
  ['all time', '', ''], ['today', TODAY, TODAY], ['yesterday', '2026-11-13', '2026-11-13'], ['last 7 days', '2026-11-08', TODAY], ['last 30 days', '2026-10-16', TODAY],
  ['last 90 days', '2026-08-17', TODAY], ['last 365 days', '2025-11-15', TODAY], ['this week', '2026-11-09', TODAY], ['this month', '2026-11-01', TODAY], ['last month', '2026-10-01', '2026-10-31'],
  ['this quarter', '2026-10-01', TODAY], ['last quarter', '2026-07-01', '2026-09-30'], ['last 6 months', '2026-05-15', TODAY], ['this year', '2026-01-01', TODAY],
  ['this half-year', '2026-07-01', TODAY], ['last half-year', '2026-01-01', '2026-06-30'], ['last year', '2025-01-01', '2025-12-31'],
  ['custom mid-month', '2026-11-09', '2026-11-11'], ['custom across months', '2026-10-20', '2026-11-10'], ['custom into the future', '2026-11-12', '2026-11-30'], ['custom rounding edge', '2026-11-04', '2026-11-05'],
  ['custom current precision only', '2026-09-09', '2026-09-12'], ['custom one current-precision day', '2026-09-10', '2026-09-10'], ['custom one day of both precisions', '2026-10-25', '2026-10-25'],
  ['custom current-precision days and the both day', '2026-09-09', '2026-10-26'],
].map(([name, from, to]) => ({ name, from, to }))
const request = (win, withClock) => ({ startDate: win.from || null, endDate: win.to || null, startTime: withClock && win.from ? '00:00' : null, endTime: withClock && win.from ? '23:59' : null })
const prime = (mode) => switches.primeReadSwitches(env, switches.parseReadSwitches(JSON.stringify({ epoch: 1, switches: { sales_daily: mode } })))
const analyticsOf = (since) => points.slice(since).filter((p) => p.indexes[0] === 'sales_daily_header_read').map((p) => `${p.blobs[0]}/${p.blobs[1]}/${p.doubles[0]}`)

async function answer(f, reader, mode) {
  prime(mode)
  const since = points.length
  try {
    const stored = await reader.readStoredSalesHeaderTotals(env, f, false, NOW)
    return { value: plain(stored ?? await A.readSalesHeaderTotals(env, f)), how: analyticsOf(since).join(',') || 'none' }
  } catch (error) { return { error: String(error?.message ?? error), how: analyticsOf(since).join(',') || 'none' } }
}
async function today(f) {
  try { return { value: plain(await A.readSalesHeaderTotals(env, f)) } } catch (error) { return { error: String(error?.message ?? error) } }
}

/** What the reader must say for this window in a state: { how } alone, from the state's own facts. */
function expected(win, st) {
  if (!win.from) return 'none'
  if (!st.open) return 'fallback/gate/0'
  const inside = (d) => d >= win.from && d <= win.to
  const live = new Set(st.unreadable.filter(inside))
  if (inside(TODAY)) live.add(TODAY)
  if (live.size > st.limit) return `fallback/live-days/${live.size}`
  if (win.from === TODAY && win.to === TODAY) return 'fallback/all-live/1'
  const span = Math.round((Date.parse(`${win.to}T00:00:00Z`) - Date.parse(`${win.from}T00:00:00Z`)) / 86_400_000) + 1
  if (live.size === span) return `fallback/all-live/${live.size}`
  if (st.refused.some(inside)) return 'fallback/error/0'
  return `stored/ok/${live.size}`
}

const tally = { cases: 0, stored: 0, fallback: 0, none: 0, allLive: 0 }
async function matrix(label, st) {
  const failures = Object.fromEntries(Object.keys(readers).map((name) => [name, []]))
  for (const win of WINDOWS) for (const withClock of [true, false]) {
    const f = request(win, withClock)
    const oracle = await today(f)
    const want = expected(win, st)
    for (const [name, reader] of Object.entries(readers)) {
      const got = await answer(f, reader, 'on')
      const where = `${label} / ${win.name} / ${withClock ? 'whole-day clock' : 'no clock'}`
      if (JSON.stringify([got.value, got.error]) !== JSON.stringify([oracle.value, oracle.error])) failures[name].push(`${where}: figures differ ${JSON.stringify(got)} vs ${JSON.stringify(oracle)}`)
      else if (got.how !== want) failures[name].push(`${where}: answered ${got.how}, expected ${want}`)
      if (name === 'real') {
        tally.cases += 1
        if (got.how.startsWith('stored')) tally.stored += 1; else if (got.how === 'none') tally.none += 1; else if (got.how.startsWith('fallback/all-live')) tally.allLive += 1; else tally.fallback += 1
      }
    }
  }
  return failures
}
const allFailures = Object.fromEntries(Object.keys(readers).map((name) => [name, []]))
let passed = 0
async function state(label, st) {
  const failures = await matrix(label, { open: true, limit: tiers.getPlanLimits(env).salesDailyLiveDirtyDaysMax, unreadable: [], refused: [], ...st })
  for (const [name, list] of Object.entries(failures)) allFailures[name].push(...list)
  assert.deepEqual(failures.real, [], `${label}: the real reader differs from today's path or answers the wrong way`)
  passed += 1
  console.log(`PASS ${label} (${WINDOWS.length * 2} requests, all equal)`)
}
const futureCount = (sql, params) => raw.prepare(sql).get(params).n

;(async () => {
  assert.equal(tiers.getPlanLimits(env).salesDailyLiveDirtyDaysMax, 92, 'the world runs the Paid table until a state says Free')
  await cronUntilClean()
  assert.ok(await loader.src('lib/salesDailyRowStore.ts').salesDailyRowReadsOpen(env.DB), 'the gate is open after the cron fill')

  const edge = await answer(request(WINDOWS.find((w) => w.name === 'custom rounding edge'), true), REAL, 'on')
  assert.equal(edge.how, 'stored/ok/0')
  assert.equal(edge.value.revenue_usd, 0.01, 'the rounding edge is real: 0.0049 in the stored sums and 0.0001 in two days\' remainders')
  // the current-precision days are real: the oracle answers (no refusal) with figures on windows that hold only them
  for (const name of ['custom current precision only', 'custom one current-precision day', 'last quarter']) {
    const got = await answer(request(WINDOWS.find((w) => w.name === name), true), REAL, 'on')
    assert.equal(got.error, undefined, `${name}: today's reader does not refuse the current-precision days`)
    assert.equal(got.how, 'stored/ok/0', name)
  }
  const v1only = await answer(request(WINDOWS.find((w) => w.name === 'custom current precision only'), true), REAL, 'on')
  assert.ok(v1only.value.revenue_usd > 0 && v1only.value.sale_count === 4 && v1only.value.cancelled_count === 1, 'the September days carry money, 4 counted sales and 1 void')
  // point b: the header's counts are the kernel's tx / cancelledTx and a plain count of the sales (every status, a sale with no line)
  const countsOf = (win) => raw.prepare(`SELECT SUM(CASE WHEN COALESCE(NULLIF(sale_status,''),'completed') <> 'cancelled' THEN 1 ELSE 0 END) sale_count, SUM(CASE WHEN COALESCE(NULLIF(sale_status,''),'completed') = 'cancelled' THEN 1 ELSE 0 END) cancelled_count FROM sales WHERE date(created_at, '+7 hours') BETWEEN ? AND ?`).get([win.from, win.to])
  for (const win of WINDOWS.filter((w) => w.from)) {
    const got = await answer(request(win, true), REAL, 'on')
    const sql = countsOf(win)
    assert.deepEqual([got.value.sale_count, got.value.cancelled_count], [sql.sale_count ?? 0, sql.cancelled_count ?? 0], `${win.name}: header counts equal the plain SQL count of sales and voids`)
  }
  passed += 1; console.log('PASS the header counts equal a plain SQL count of the sales for every window (completed, Not Paid, cancelled, partial_return, returned, no line)')

  // the switch off: no statement, no analytics point, null
  {
    prime('off')
    const before = [stats.statements, points.length]
    assert.equal(await REAL.readStoredSalesHeaderTotals(env, request(WINDOWS[3], true), false, NOW), null)
    assert.deepEqual([stats.statements, points.length], before, 'switch off: no D1 statement and no analytics point')
    const ignoresSwitch = await readers['switch ignored'].readStoredSalesHeaderTotals(env, request(WINDOWS[3], true), false, NOW)
    assert.notEqual(ignoresSwitch, null, 'positive control: the mutant answers with the switch off')
    allFailures['switch ignored'].push('switch off: the reader answered from the store')
    passed += 1; console.log('PASS switch off: the reader returns null and touches nothing')
  }
  // the screen's other shapes are refused before any statement
  {
    prime('on')
    const before = stats.statements
    const f = request(WINDOWS[3], true)
    for (const [why, args] of [['a list scope', [f, true]], ['a clock range', [{ ...f, startTime: '08:00', endTime: '18:00' }, false]], ['an end clock only', [{ ...f, startTime: null, endTime: '23:59' }, false]], ['an open start', [{ ...f, startDate: null }, false]], ['a reversed range', [{ ...f, startDate: TODAY, endDate: '2026-11-01' }, false]], ['a bad date', [{ ...f, endDate: '2026-02-30' }, false]]]) {
      assert.equal(await REAL.readStoredSalesHeaderTotals(env, args[0], args[1], NOW), null, why)
    }
    assert.equal(stats.statements, before, 'the refused shapes run no statement')
    passed += 1; console.log('PASS scoped, clock-range, open and malformed requests are never answered from the store')
  }

  await state('all days clean', {})

  const todays = [
    sale({ created_at: day(TODAY, '02:00:00'), customer_id: sok, customer_name: 'Sok' }, [line(soap, 'Soap', 2, 2.5), line(cream, 'Cream', 1, 6)]),
    sale({ created_at: day(TODAY, '03:00:00'), sale_status: 'awaiting_payment', amount_paid_usd: 1, customer_id: dara, customer_name: 'Dara' }, [line(cream, 'Cream', 2, 6)]),
    sale({ created_at: day(TODAY, '04:00:00'), sale_status: 'cancelled' }, [line(oil, 'Oil', 1, 11.25)]),
    sale({ created_at: day(TODAY, '05:00:00'), payment_method: 'Cash KHR', amount_paid_usd: 0, amount_paid_khr: 41000, exchange_rate: 4100 }, [line(oil, 'Oil', 1, 10)]),
    sale(v1(9.5, { created_at: day(TODAY, '07:00:00'), customer_id: sok, customer_name: 'Sok', subtotal_usd: 10, discount_usd: 0.5 }), [line(soap, 'Soap', 4, 2.5)]),
  ]
  returnOf(todays[0], { total_refund_usd: 2.5, refund_currency: 'KHR', owed_reduction_usd: 0, created_at: day(TODAY, '06:00:00') }, soap, 1)
  await state('today has sales', {})

  exec('UPDATE sale_items SET quantity = 4, total_usd = 24 WHERE sale_id = ? AND id = (SELECT MIN(id) FROM sale_items WHERE sale_id = ?)', S_.stable, S_.stable)
  exec('UPDATE sales SET subtotal_usd = 24, total_usd = 24, amount_paid_usd = 24 WHERE id = ?', S_.stable)
  exec('UPDATE sale_items SET total_usd = 5.5 WHERE sale_id = ? AND id = (SELECT MIN(id) FROM sale_items WHERE sale_id = ?)', S_.edited, S_.edited)
  exec('UPDATE sales SET subtotal_usd = 11, total_usd = 11, amount_paid_usd = 11 WHERE id = ?', S_.edited)
  assert.deepEqual(pastDirty(), ['2026-11-08', '2026-11-13'], 'two past days are dirty')
  await state('today + 2 dirty past days', { unreadable: ['2026-11-08', '2026-11-13'] })
  await cronUntilClean()
  await state('the 2 days stored again', {})

  exec('UPDATE sales SET amount_paid_usd = 3 WHERE id = ?', S_.v1NotPaid)
  assert.deepEqual(pastDirty(), ['2026-09-10'], 'a current-precision day is dirty')
  await state('a current-precision day is dirty (read live) while the rest is stored', { unreadable: ['2026-09-10'] })
  await cronUntilClean()
  exec('UPDATE sales SET amount_paid_usd = amount_paid_usd - 0.01 WHERE id = ?', S_.bothLegacy)
  assert.deepEqual(pastDirty(), ['2026-10-25'], 'the day of both precisions is dirty')
  await state('the day of both precisions is dirty: its legacy sale is read live beside stored current-precision days', { unreadable: ['2026-10-25'] })
  await cronUntilClean()

  for (let i = 0; i < 10; i += 1) await cron.runSalesDailyRecompute(env, dep(NOW + 86_400_000))
  assert.equal(rowOf(TODAY).state, 0, 'today was stored by a visit of the next day')
  sale({ created_at: day(TODAY, '08:00:00'), customer_id: chan, customer_name: 'Chan' }, [line(cream, 'Cream', 1, 6)])
  exec('UPDATE sales_daily_totals SET state = 0 WHERE business_date = ?', TODAY)
  assert.ok(futureCount('SELECT COUNT(*) n FROM sales_day_money WHERE business_date = ?', [TODAY]) > 0, 'a stale stored row of today exists')
  await state('today stored but stale and marked readable (never read from the store)', {})
  exec('UPDATE sales_daily_totals SET state = 1 WHERE business_date = ?', TODAY)

  exec('UPDATE customers SET is_anonymous = 1 WHERE id = ?', chan)
  const dirtyPast = ['2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13']
  exec(`UPDATE sales_daily_totals SET state = 1 WHERE business_date IN (${dirtyPast.map((d) => `'${d}'`).join(',')})`)
  env.PLAN_TIER = 'free'; tiers.__resetPlanTierCacheForTests()
  assert.equal(tiers.getPlanLimits(env).salesDailyLiveDirtyDaysMax, 6)
  await state('Free plan: 6 dirty past days + today is more than the maximum (fallback), the week holds exactly the maximum (stored)', { unreadable: dirtyPast })
  exec("UPDATE sales_daily_totals SET state = 0 WHERE business_date = '2026-11-08'")
  await state('Free plan: 5 dirty past days + today is exactly the maximum (stored)', { unreadable: dirtyPast.slice(1) })
  delete env.PLAN_TIER; tiers.__resetPlanTierCacheForTests()
  assert.equal(tiers.getPlanLimits(env).salesDailyLiveDirtyDaysMax, 92)
  await cronUntilClean()

  const bad = sale({ created_at: day('2026-11-03'), subtotal_usd: 'not-money', total_usd: 'not-money' }, [line(soap, 'Soap', 1, 2.5)])
  assert.equal(rowOf('2026-11-03').state, 1)
  await state('a day the kernel refuses is inside the window (the raw path refuses too: fallback, identical refusal)', { unreadable: ['2026-11-03'], refused: ['2026-11-03'] })
  exec('DELETE FROM sale_items WHERE sale_id = ?', bad); exec('DELETE FROM sales WHERE id = ?', bad)
  await cronUntilClean()

  for (const [name, key, value] of [['quarantine', T.SALES_DAILY_QUARANTINE_KEY, '{"days":[]}'], ['pending verify', T.SALES_DAILY_VERIFY_KEY, '{"days":[]}'], ['maintenance', 'maintenance', '{}']]) {
    exec("INSERT INTO system_flags(key, value) SELECT 'stock_transaction_permit', value FROM system_flags WHERE key = 'stock_schema_epoch'")
    try { exec('INSERT INTO system_flags(key, value) VALUES (?, ?)', key, value) } catch (error) { console.error(name, JSON.stringify(raw.prepare("SELECT key, value FROM system_flags WHERE key LIKE 'stock%' OR key = 'maintenance'").all())); throw error }
    exec("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'")
    await state(`gate closed: ${name}`, { open: false })
    exec("INSERT INTO system_flags(key, value) SELECT 'stock_transaction_permit', value FROM system_flags WHERE key = 'stock_schema_epoch'")
    exec('DELETE FROM system_flags WHERE key = ?', key)
    exec("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'")
  }
  await state('gate open again', {})

  const epoch = raw.prepare("SELECT value FROM system_flags WHERE key = 'data_epoch'").get().value
  const coverage = raw.prepare("SELECT value FROM system_flags WHERE key = 'sales_daily_coverage'").get().value
  const newer = 'f'.repeat(32)
  exec("UPDATE system_flags SET value = ? WHERE key = 'data_epoch'", newer)
  exec("UPDATE system_flags SET value = json_set(value, '$.epoch', ?) WHERE key = 'sales_daily_coverage'", newer)
  await state('an older epoch on every stored day (no stored row may be read)', { unreadable: rowDays() })
  exec("UPDATE system_flags SET value = ? WHERE key = 'data_epoch'", epoch)
  exec("UPDATE system_flags SET value = ? WHERE key = 'sales_daily_coverage'", coverage)

  exec("UPDATE sales_daily_totals SET kernel_version = kernel_version - 1 WHERE business_date <> ''")
  await state('an older kernel version on every stored day (no stored row may be read)', { unreadable: rowDays() })
  exec("UPDATE sales_daily_totals SET kernel_version = kernel_version + 1 WHERE business_date <> ''")
  await state('restored', {})

  // F7: two live runs (a dirty past day and today, not next to each other, both already marked dirty so no totals row can change) read one after the other: a sale moved from today to the dirty day
  // between the two reads is missed by both. The reader must notice (fall back to today's reader) or answer today's figures; the base reader (no look at the live days) answers a wrong figure.
  {
    const dirtyDay = '2026-11-11', win = { from: '2026-11-10', to: TODAY }
    exec('UPDATE sales SET amount_paid_usd = amount_paid_usd - 0.01 WHERE id = ?', S_.discounted)
    exec('UPDATE sales_daily_totals SET state = 1 WHERE business_date = ?', TODAY)
    assert.deepEqual([rowOf(dirtyDay).state, rowOf(TODAY).state], [1, 1], 'both live days are already dirty: a write between the reads changes no totals row')
    const mover = todays[3]
    const movedAt = day(dirtyDay, '04:00:00')
    const originalAt = raw.prepare('SELECT created_at FROM sales WHERE id = ?').get([mover]).created_at
    const fires = () => { let fired = 0; beforeRead = (sql, p) => { if (!fired && /FROM sales/.test(sql) && Object.entries(p || {}).some(([k, v]) => /start/i.test(k) && v === TODAY)) { fired += 1; exec('UPDATE sales SET created_at = ? WHERE id = ?', movedAt, mover) } }; return () => fired }
    const readMoving = async (reader) => {
      exec('UPDATE sales SET created_at = ? WHERE id = ?', originalAt, mover)
      const fired = fires(), seen = [], inner = beforeRead
      beforeRead = (sql, p) => { seen.push(`${sql.replace(/\s+/g, ' ').slice(0, 70)} | ${JSON.stringify(p ?? null).slice(0, 90)}`); inner(sql, p) }
      let got
      try { got = await answer(request(win, true), reader, 'on'); return { got, fired: fired() } } finally { beforeRead = null; assert.equal(fired(), 1, `the write landed between the two live reads (answered ${JSON.stringify(got)}; statements: ${seen.slice(-14).join(' // ')})`) }
    }
    const baseReader = mutant('live days not looked at again', [[' || liveRowsOf(second) !== liveRowsOf(liveBefore)', ''], ['const liveBefore = look ? await db.prepare(look.sql).all<Row>(look.params) : []', 'const liveBefore: Row[] = []']])
    const stale = await readMoving(baseReader)
    const oracleAfter = await today(request(win, true))
    assert.notDeepEqual(stale.got.value, oracleAfter.value, 'REPRODUCED: with no second look at the live days the move is missed and the figures are wrong')
    assert.equal(stale.got.how.startsWith('stored/ok'), true)
    const fixed = await readMoving(REAL)
    const oracleFixed = await today(request(win, true))
    assert.equal(fixed.got.how, 'fallback/moved/2', 'the reader sees the move between the live runs and falls back')
    assert.deepEqual(fixed.got.value, oracleFixed.value, 'the fallback answers today\'s reader\'s figures after the move')
    exec('UPDATE sales SET created_at = ? WHERE id = ?', originalAt, mover)
    const steady = await answer(request(win, true), REAL, 'on')
    assert.equal(steady.how, 'stored/ok/2', 'with no write between the reads the same window is answered from the stored days')
    assert.deepEqual(steady.value, (await today(request(win, true))).value, 'and the figures are today\'s reader\'s')
    exec('UPDATE sales SET amount_paid_usd = amount_paid_usd + 0.01 WHERE id = ?', S_.discounted)
    await cronUntilClean()
    passed += 1; console.log('PASS F7: a sale moved between two live runs is caught (fallback), the base reader answers a wrong figure, a quiet window is still stored/ok/2')
  }

  // precision_mode reaches only the report's diagnostic, never one of the header's six figures: these two mutants are equivalent here, and the test says so instead of pretending
  for (const name of ['precision mode never canonical']) {
    assert.deepEqual(allFailures[name], [], `${name}: the header's figures do not depend on the precision mode label`)
    console.log(`SAME mutant "${name}": 0 cases differ (the header does not carry the precision mode)`)
  }
  const alive = Object.entries(allFailures).filter(([name]) => name !== 'real' && !name.startsWith('precision mode'))
  for (const [name, list] of alive) {
    assert.ok(list.length > 0, `MUTANT NOT CAUGHT: ${name}`)
    console.log(`RED  mutant "${name}": ${list.length} cases red, first: ${list[0].slice(0, 150)}`)
  }
  assert.ok(tally.stored >= 200 && tally.fallback >= 20 && tally.none >= 20 && tally.allLive >= 10, `positive controls: stored ${tally.stored}, fallback ${tally.fallback}, all-live ${tally.allLive}, none ${tally.none}`)
  const precisionDays = raw.prepare("SELECT SUM(legacy > 0 AND current = 0) legacyOnly, SUM(current > 0 AND legacy = 0) currentOnly, SUM(legacy > 0 AND current > 0) both FROM (SELECT SUM(money_precision_version = 0) legacy, SUM(money_precision_version = 1) current FROM sales GROUP BY date(created_at, '+7 hours'))").get()
  assert.ok(precisionDays.legacyOnly > 0 && precisionDays.currentOnly > 0 && precisionDays.both > 0, 'the fixture holds days of each kind')
  console.log(`days by precision: ${precisionDays.legacyOnly} legacy only, ${precisionDays.currentOnly} current only, ${precisionDays.both} both`)
  console.log(`${passed} checks passed; ${tally.cases} request x state cases compared with 0 differences: ${tally.stored} answered from stored rows, ${tally.fallback} fell back, ${tally.allLive} fell back as all-live, ${tally.none} are shapes the reader never takes (no dates)`)
})().catch((error) => { console.error(error); process.exit(1) })
