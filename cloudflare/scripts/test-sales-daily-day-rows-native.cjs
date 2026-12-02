'use strict'
// The stored day as rows (migration 0333, lib/salesDailyRowStore.ts) on a migrated chain with the REAL kernel, cron and report code (fixture as test-sales-daily-kernel-wired-native.cjs,
// plus one day at production density: 19 sales, 46 lines). Proves, for the real row store and for three mutants of it (each must turn the same scenarios red):
//   A  after recompute visits SQL sums over the rows equal the fold of the stored payloads and the existing report functions: one day, 7 days, all time, all branches and each branch;
//   B  an edit of a stored day: its rows are replaced and equal again;   C a write between claim and commit: no row changes;
//   D/E a hand-corrupted, hand-deleted or extra row: the reconcile quarantines and alerts;
//   F  a rotated epoch: no stale row is readable, a commit under the old epoch writes none, recover leaves nothing readable;
//   G  a kernel refusal, a value past 2^53 and a payload over the size: the day's rows are deleted and none written;
//   H  the rebuild route, the clear-range verify state and a failed day mark days dirty and leave no readable stale row;
//   K  every statement binds one JSON parameter (at most 100 values), reads/deletes by an index, and every index is read by some statement;
//   A also measures the rows a commit writes as D1 bills them (table rows x (1 + indexes)) at production density, and pins a ceiling.
//   R  the one reader rule (salesDayRowsReadable, salesDailyRowReadsOpen): for each untrusted state (dirty, claimed, refused, failed with backoff, older kernel, older epoch, no totals row,
//      quarantine, pending verify, maintenance) the helper's statement returns no row of that day from any of the five tables; an epoch rotated between two statements of one request
//      cannot make an old row readable.
// Mutants (each must turn the scenario meant for it red, not just any): M1 rows written outside the guard (C), M2 rows inserted without deleting the day's old rows (B),
// M3 the reconcile skipping the row comparison (D, E1, E2), M4 a delete that cannot use its index (K), M5-M8 the reader rule missing one clause (Rdirty/Rclaimed/Rfailed, Rrefused,
// Rkernel, Repoch/Rrotate), M9 the global gate always open (Rgate), M10 the commit-level refusal never re-derived (Qoverflow, Qtoolarge).
//   Q  a day stored with sales_daily_q_overflow or sales_daily_payload_too_large is the SAME again for the reconcile (no quarantine, no alert, six visits); a refusal that no longer applies is a mismatch.
//   V  the D1 calls of the real kernel (measured maximum per day) and of Free recompute and reconcile visits, counted with a db.batch as one call.
// Run (from cloudflare/): node scripts/test-sales-daily-day-rows-native.cjs      (native: through Records/Recovery/tools/native-lock.sh)
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { openDb } = require('./harness/d1compat.cjs')
const { createLoader, SRC } = require('./harness/sales-daily-load.cjs')
const { createRowsOracle } = require('./harness/sales-daily-rows-oracle.cjs')

const ROOT = path.join(__dirname, '..')
const migrations = fs.readdirSync(path.join(ROOT, 'migrations')).filter((f) => f.endsWith('.sql')).sort().map((f) => fs.readFileSync(path.join(ROOT, 'migrations', f), 'utf8').replace(/\r\n/g, '\n'))
const STORE_FILE = path.join(SRC, 'lib/salesDailyRowStore.ts')
const NOW = Date.parse('2026-11-14T05:00:00Z')
const plain = (value) => JSON.parse(JSON.stringify(value))
const day = (d, time = '03:00:00') => `${d}T${time}.000Z`

function makeWorld(mutate) {
  const raw = openDb(migrations)
  const calls = { d1: 0, statements: 0 }
  const statementOf = (sql) => {
    const stmt = raw.prepare(sql)
    return { get: async (p) => { calls.d1 += 1; calls.statements += 1; return stmt.get(p) }, all: async (p) => { calls.d1 += 1; calls.statements += 1; return stmt.all(p) || [] }, run: async (p) => { calls.d1 += 1; calls.statements += 1; const r = stmt.run(p); return { changes: r.meta?.changes ?? 0, lastInsertRowid: Number(r.meta?.last_row_id ?? 0) } } }
  }
  const dbShim = { prepare: statementOf, batch: (items) => { calls.d1 += 1; calls.statements += items.length; return raw.batch(items) } }
  const overrides = new Map([[path.normalize(path.join(SRC, 'lib/db.ts')), { getDb: (env) => env.DB }]])
  const loader = createLoader(overrides)
  const env = { DB: dbShim, Business_OS_Analytics: { points: [], writeDataPoint(p) { this.points.push(p) } } }
  const T = loader.src('lib/salesDailyTotals.ts'), P = loader.src('lib/salesDailyPayload.ts'), A = loader.src('lib/salesAnalytics.ts'), R = loader.src('lib/salesDailyRows.ts')
  if (mutate) {
    const before = fs.readFileSync(STORE_FILE, 'utf8').replace(/\r\n/g, '\n')
    const after = mutate(before)
    assert.notEqual(after, before, `the mutation must change the source (a CRLF checkout reads as LF here); it did not apply: ${String(mutate).replace(/\s+/g, ' ').slice(0, 200)}`)
    const { outputText } = ts.transpileModule(after, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: STORE_FILE })
    const mod = { exports: {} }
    const map = { './salesDailyPayload': P, './salesDailyRows': R, './salesDailyTotals': T }
    new Function('exports', 'require', 'module', outputText)(mod.exports, (id) => map[id], mod)
    overrides.set(path.normalize(STORE_FILE), mod.exports)
  }
  const S = loader.src('lib/salesDailyRowStore.ts')
  const cron = loader.src('lib/salesDailyCron.ts'), seam = loader.src('lib/salesDailyKernel.ts')
  return { raw, env, calls, T, P, A, R, S, cron, kernel: seam.getSalesDailyKernel(), tiers: loader.src('lib/planTier.ts') }
}

function buildFixture(w) {
  const { raw } = w
  const exec = (sql, ...params) => raw.prepare(sql).run(params)
  const insert = (table, values) => { const names = Object.keys(values); return Number(raw.prepare(`INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(Object.values(values)).meta.last_row_id) }
  exec("INSERT INTO branches(name) VALUES('LC Store')"); exec("INSERT INTO branches(name) VALUES('LC Shop')")
  const customer = (name, anonymous = 0) => insert('customers', { name, is_anonymous: anonymous })
  const sok = customer('Sok'), anon = customer('Walk-in', 1), dara = customer('Dara')
  exec("INSERT INTO system_flags(key, value) SELECT 'stock_transaction_permit', value FROM system_flags WHERE key = 'stock_schema_epoch'")
  const names = ['Soap', 'Cream', 'Oil', 'Mask', 'Toner', 'Serum', 'Balm', 'Gel', 'Wash', 'Mist']
  const ids = names.map((n) => insert('products', { name: n }))
  exec("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'")
  let receipt = 0
  const line = (i, qty, unit, cost) => ({ product: ids[i], name: names[i], qty, total: qty * unit, cost })
  function sale(values, lines = []) {
    receipt += 1
    const subtotal = lines.reduce((acc, l) => acc + l.total, 0)
    const id = insert('sales', { receipt_number: `R${receipt}`, client_request_id: `req-${receipt}`, loyalty_accrual: 0, branch_id: 1, branch_name: 'LC Store', payment_method: 'Cash', sale_status: 'completed', subtotal_usd: subtotal, total_usd: subtotal, amount_paid_usd: subtotal, ...values })
    for (const l of lines) insert('sale_items', { sale_id: id, product_id: l.product, product_name: l.name, quantity: l.qty, total_usd: l.total, cost_price_usd: l.cost === undefined ? l.total / l.qty / 2 : l.cost })
    return id
  }
  const S = {}
  S.edited = sale({ created_at: day('2026-11-08'), customer_id: sok, customer_name: 'Sok' }, [line(0, 2, 2.5), line(1, 1, 6)])
  S.boundary = sale({ created_at: day('2026-11-08', '18:00:00'), branch_id: 2, branch_name: 'LC Shop', customer_id: anon, customer_name: 'Walk-in', payment_method: 'ABA' }, [line(2, 1, 11.25)])
  S.notPaid = sale({ created_at: day('2026-11-09', '04:00:00'), customer_id: sok, customer_name: 'Sok', sale_status: 'awaiting_payment', amount_paid_usd: 2 }, [line(1, 2, 6)])
  S.riel = sale({ created_at: day('2026-11-10'), branch_id: 2, branch_name: 'LC Shop', payment_method: 'Cash KHR', amount_paid_usd: 0, amount_paid_khr: 41000, exchange_rate: 4100 }, [line(2, 1, 10)])
  S.returnedRiel = sale({ created_at: day('2026-11-10', '05:00:00'), customer_id: dara, customer_name: 'Dara' }, [line(0, 4, 2.5)])
  S.editedLater = sale({ created_at: day('2026-11-11', '06:00:00'), branch_id: 2, branch_name: 'LC Shop' }, [line(0, 1, 2.5), { product: null, name: 'Loose gift', qty: 1, total: 1 }])
  S.cancelledLater = sale({ created_at: day('2026-11-12') }, [line(1, 1, 6)])
  S.unreadable = sale({ created_at: null }, [line(0, 1, 2.5)])
  S.stable = sale({ created_at: day('2026-11-13') }, [line(1, 3, 6)])
  const rid = insert('returns', { sale_id: S.returnedRiel, status: 'completed', return_scope: 'customer', branch_id: 1, total_refund_usd: 5, refund_currency: 'KHR', owed_reduction_usd: 0, created_at: day('2026-11-13', '09:00:00') })
  insert('return_items', { return_id: rid, sale_item_id: raw.prepare('SELECT id FROM sale_items WHERE sale_id = ? ORDER BY id LIMIT 1').get([S.returnedRiel]).id, product_id: ids[0], quantity: 2, cost_price_usd: 1, stock_action: 'restock', return_to_stock: 1, total_usd: 5 })
  // the production density: 19 sales and 46 lines on one day (11 of two lines, 8 of three), two branches, three payments, four customers
  for (let n = 0; n < 19; n += 1) {
    const three = n < 8
    const lines = [line(n % 10, 1 + (n % 3), 1.25 + n * 0.37), line((n + 3) % 10, 1, 4.1 + n), ...(three ? [line((n + 6) % 10, 2, 0.9 + n * 0.11)] : [])]
    sale({ created_at: day('2026-11-06', `${String(1 + (n % 14)).padStart(2, '0')}:${String(10 + n).padStart(2, '0')}:00`), branch_id: 1 + (n % 2), branch_name: n % 2 ? 'LC Shop' : 'LC Store', payment_method: ['Cash', 'ABA', 'Card'][n % 3], customer_id: [sok, anon, dara, null][n % 4] }, lines)
  }
  exec('UPDATE sales_daily_totals SET state = 1')
  exec(`UPDATE system_flags SET value = json_set(value, '$.kernel', ${w.T.SALES_DAILY_KERNEL_VERSION}) WHERE key = 'sales_daily_coverage'`)
  return { exec, insert, S, anonymousIds: () => raw.prepare('SELECT id FROM customers WHERE is_anonymous <> 0').all().map((r) => r.id) }
}

const KINDS = ['money', 'group', 'product', 'rem', 'dayrow']
const BILLED_CEILING = { firstWrite: 180, recompute: 360 } // measured 166 and 332 at 19 sales, 46 lines (the reviewer estimated 169 and 338 with the second day-row index)
async function scenarios(w, report) {
  const problems = []
  let current = ''
  const note = (message) => problems.push(`[${current}] ${message}`)
  const ok = (condition, message) => { if (!condition) note(message) }
  const { raw, env, T, P, A, R, S, cron, kernel } = w
  const f = buildFixture(w)
  const TABLES = S.SALES_DAY_ROW_TABLES
  const oracle = createRowsOracle({ A, P, T, R, tables: TABLES })
  const dep = (over = {}) => ({ mode: 'on', nowMs: NOW, kernel, alert: async () => true, ...over })
  const rowOf = (d) => raw.prepare('SELECT * FROM sales_daily_totals WHERE business_date = ?').get([d])
  const pastDirty = () => raw.prepare("SELECT business_date FROM sales_daily_totals WHERE state <> 0 AND business_date < '2026-11-14' ORDER BY business_date").all().map((r) => r.business_date)
  const snapshot = () => JSON.stringify(Object.values(TABLES).map((t) => raw.prepare(`SELECT * FROM ${t} ORDER BY id`).all()))
  const dayCounts = (d) => Object.fromEntries(Object.entries(TABLES).map(([k, t]) => [k, raw.prepare(`SELECT COUNT(*) n FROM ${t} WHERE business_date = ?`).get([d]).n]))
  const total = (d) => Object.values(dayCounts(d)).reduce((a, b) => a + b, 0)
  const epoch = () => raw.prepare("SELECT value FROM system_flags WHERE key = 'data_epoch'").get().value
  const readable = () => raw.prepare(`SELECT business_date FROM sales_daily_totals WHERE ${S.salesDayRowsReadableAnyDay('business_date')} ORDER BY business_date`).all({}).map((r) => r.business_date)
  const rowDays = () => [...new Set(Object.values(TABLES).flatMap((t) => raw.prepare(`SELECT DISTINCT business_date d FROM ${t}`).all().map((r) => r.d)))].sort()
  const recomputeUntilClean = async (hooks = {}) => { for (let i = 0; i < 40 && pastDirty().length; i += 1) await cron.runSalesDailyRecompute(env, dep(hooks)) }
  const storedDays = (from, to) => raw.prepare("SELECT business_date, payload FROM sales_daily_totals WHERE state = 0 AND (refusal IS NULL OR refusal = '') AND business_date >= ? AND business_date <= ? ORDER BY business_date").all([from, to]).map((r) => [r.business_date, T.decodeSalesDailyPayload(r.payload)])
  const resetQuarantine = () => raw.exec("DELETE FROM system_flags WHERE key IN ('sales_daily_quarantine', 'sales_daily_alert_mismatch', 'sales_daily_verify')")
  const catching = async (name, run) => { current = name; try { await run() } catch (error) { note(`threw ${String(error.message).slice(0, 160)}`) } }
  const WINDOWS = [['one day', '2026-11-10', '2026-11-10'], ['7 days', '2026-11-07', '2026-11-13'], ['all time', '', '9999-12-31']]
  async function parity(label) {
    for (const [name, from, to] of WINDOWS) for (const branch of [null, 1, 2]) {
      const days = storedDays(from, to)
      const found = oracle.problemsOf(raw.db, days, branch, { from, to })
      if (found.length) note(`${label} ${name} branch ${branch ?? 'all'}: ${found.length} SQL-vs-fold differences, e.g. ${found[0].slice(0, 140)}`)
      const filter = from === '' ? {} : { startDate: from, endDate: to }
      const fold = P.foldStoredDays(days, { branchId: branch ?? undefined, anonymousCustomerIds: f.anonymousIds() })
      const existing = await A.getSalesTotalsWithoutLosses(env, branch ? { ...filter, branchId: branch } : filter)
      if (JSON.stringify(plain(P.storedTotals(fold))) !== JSON.stringify(plain(existing))) note(`${label} ${name} branch ${branch ?? 'all'}: the fold differs from the existing report`)
    }
  }
  const sameRowsAsPayload = () => {
    for (const [d, payload] of storedDays('', '9999-12-31')) {
      const rows = R.salesDailyRowsFromPayload(d, payload)
      const stored = raw.prepare(S.salesDailyStoredRowsStatement(d).sql).all({ day: d })
      const differ = S.salesDailyStoredRowsDiffer(stored, d, payload)
      if (differ.length) note(`${d}: stored rows differ from the payload's rows in ${differ.join(',')}`)
      if (KINDS.some((k) => rows[k].length !== dayCounts(d)[k])) note(`${d}: row counts differ`)
    }
  }

  // D1 bills meta.rows_written as the rows a statement wrote PLUS one per index entry; node:sqlite reports table rows only, so the bill is the table rows x (1 + the table's indexes).
  const indexesOf = (table) => raw.db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_autoindex%'").get(table).n
  async function billedCommit(d) {
    raw.prepare('UPDATE sales_daily_totals SET state = 1 WHERE business_date = ?').run([d])
    const claim = T.claimStatement([d]); const taken = raw.prepare(claim.sql).all(claim.params)
    const computed = (await kernel.computeDays(env, [d])).get(d)
    const statements = S.salesDailyCommitStatements({ day: d, claimGen: taken[0].claim_gen, computed, epoch: epoch(), kernel: T.SALES_DAILY_KERNEL_VERSION, nowIso: new Date(NOW).toISOString() }, 1_000_000)
    const results = await raw.batch(statements.map((s) => ({ sql: s.sql, params: s.params })))
    const perTable = {}
    statements.forEach((s, i) => { const table = /^(?:INSERT INTO|DELETE FROM|UPDATE)\s+(\w+)/.exec(s.sql)[1]; perTable[table] = (perTable[table] ?? 0) + results[i].meta.changes * (table.startsWith('sales_day_') ? 1 + indexesOf(table) : 1) })
    const rowStore = Object.entries(perTable).filter(([t]) => t.startsWith('sales_day_')).reduce((a, [, n]) => a + n, 0)
    return { rowStore, totals: perTable.sales_daily_totals ?? 0, perTable }
  }

  await catching('A', async () => {
    ok(f.anonymousIds().length === 1, 'fixture: an anonymous customer')
    if (report) {
      report.billedFirstWrite = await billedCommit('2026-11-06')
      report.billedRecompute = await billedCommit('2026-11-06')
      ok(report.billedFirstWrite.rowStore >= 100 && report.billedFirstWrite.rowStore <= BILLED_CEILING.firstWrite, `A: billed rows of a first write ${report.billedFirstWrite.rowStore} within ${BILLED_CEILING.firstWrite}`)
      ok(report.billedRecompute.rowStore > report.billedFirstWrite.rowStore && report.billedRecompute.rowStore <= BILLED_CEILING.recompute, `A: billed rows of a recompute ${report.billedRecompute.rowStore} within ${BILLED_CEILING.recompute}`)
    }
    await recomputeUntilClean()
    ok(rowDays().join() === ['', '2026-11-06', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13'].join(), `rows exist for every stored day: ${rowDays()}`)
    ok(readable().length === 8 && !readable().includes('2026-11-14'), 'every stored day is readable, today is not')
    sameRowsAsPayload()
    await parity('after the first fill')
    if (report) {
      const counts = dayCounts('2026-11-06')
      const salesOn = raw.prepare("SELECT COUNT(*) n, (SELECT COUNT(*) FROM sale_items WHERE sale_id IN (SELECT id FROM sales WHERE created_at LIKE '2026-11-06%')) l FROM sales WHERE created_at LIKE '2026-11-06%'").get()
      report.density = { sales: salesOn.n, lines: salesOn.l, rows: counts, total: total('2026-11-06') }
      report.fixtureRows = Object.fromEntries(rowDays().map((d) => [d || "''", total(d)]))
      const computed = await kernel.computeDays(env, ['2026-11-06'])
      const statements = S.salesDailyCommitStatements({ day: '2026-11-06', claimGen: 1, computed: computed.get('2026-11-06'), epoch: epoch(), kernel: T.SALES_DAILY_KERNEL_VERSION, nowIso: new Date(NOW).toISOString() }, 1_000_000)
      report.statements = statements.length
      report.largestParam = Math.max(...statements.map((s) => (s.params.rows ? Buffer.byteLength(s.params.rows) : 0)))
      report.payloadBytes = Buffer.byteLength(rowOf('2026-11-06').payload)
      const bound = statements.map((s) => new Set([...s.sql.matchAll(/@(\w+)/g)].map((m) => m[1])).size)
      report.maxBound = Math.max(...bound)
    }
  })

  await catching('B', async () => {
    const before = snapshot()
    f.exec('UPDATE sale_items SET quantity = 4, total_usd = 24 WHERE sale_id = ? AND id = (SELECT MIN(id) FROM sale_items WHERE sale_id = ?)', f.S.stable, f.S.stable)
    f.exec('UPDATE sales SET subtotal_usd = 24, total_usd = 24, amount_paid_usd = 24 WHERE id = ?', f.S.stable)
    ok(snapshot() === before, 'B: a sale edit alone writes no row (only a recompute does)')
    ok(!readable().includes('2026-11-13'), 'B: a dirty day is not readable')
    await recomputeUntilClean()
    ok(snapshot() !== before, 'B: the recompute replaced the day rows')
    ok(rowOf('2026-11-13').state === 0 && readable().includes('2026-11-13'), 'B: the day is clean and readable again')
    sameRowsAsPayload(); await parity('after an edit')
    if (report) {
      const log = []
      const counting = { ...env, DB: { prepare: (sql) => env.DB.prepare(sql), batch: (items) => { log.push(items.length); return env.DB.batch(items) } } }
      f.exec('UPDATE sales SET discount_usd = 0.5, total_usd = total_usd - 0.5 WHERE id = ?', f.S.stable)
      w.calls.d1 = 0; w.calls.statements = 0
      const visit = await cron.runSalesDailyRecompute(counting, dep())
      report.visit = { committed: visit.committed, d1Calls: w.calls.d1, statementsCounted: w.calls.statements, commitBatch: log }
    }
  })

  await catching('C', async () => {
    const racing = { version: kernel.version, computeDays: async (e, days) => { const result = await kernel.computeDays(e, days); f.exec('UPDATE sales SET discount_usd = 0.25, total_usd = total_usd - 0.25 WHERE id = ?', f.S.stable); return result } }
    f.exec('UPDATE sales SET payment_method = ? WHERE id = ?', 'Card', f.S.stable)
    const before = snapshot()
    const visit = await cron.runSalesDailyRecompute(env, dep({ kernel: racing }))
    ok(visit.claimed === 1 && visit.committed === 0, `C: the racing commit matched nothing ${JSON.stringify(visit)}`)
    ok(snapshot() === before, 'C: a write between claim and commit changed a row')
    await recomputeUntilClean(); sameRowsAsPayload()
  })

  const reconcile = async () => { const alerts = []; const result = await cron.runSalesDailyReconcile(env, dep({ alert: async (e, days, kind) => { alerts.push([kind, [...days]]); return true } })); return { result, alerts } }
  const caught = async (name, d, damage) => {
    const clean = await reconcile()
    ok(clean.result.mismatched.length === 0 && clean.result.matched >= 5, `${name}: a clean reconcile matches ${JSON.stringify(clean.result)}`)
    raw.exec("DELETE FROM system_flags WHERE key = 'sales_daily_reconcile_cursor'")
    damage()
    const { result, alerts } = await reconcile()
    ok(result.mismatched.includes(d), `${name}: the reconcile names ${d}: ${JSON.stringify(result)}`)
    ok(rowOf(d).state === 1 && raw.prepare("SELECT COUNT(*) n FROM system_flags WHERE key = 'sales_daily_quarantine'").get().n === 1, `${name}: quarantine and the day dirty`)
    ok(alerts.length === 1 && alerts[0][0] === 'mismatch', `${name}: one owner alert ${JSON.stringify(alerts)}`)
    resetQuarantine(); raw.exec("DELETE FROM system_flags WHERE key = 'sales_daily_reconcile_cursor'")
    await recomputeUntilClean(); sameRowsAsPayload()
  }
  await catching('D', () => caught('D corrupted row', '2026-11-10', () => raw.prepare('UPDATE sales_day_money SET m0 = m0 + 1 WHERE id = (SELECT MIN(id) FROM sales_day_money WHERE business_date = ?)').run(['2026-11-10'])))
  await catching('E1', () => caught('E1 deleted row', '2026-11-09', () => raw.prepare('DELETE FROM sales_day_group WHERE id = (SELECT MIN(id) FROM sales_day_group WHERE business_date = ?)').run(['2026-11-09'])))
  await catching('E2', () => caught('E2 extra row', '2026-11-11', () => raw.prepare('INSERT INTO sales_day_remainder (business_date, branch_key, sect, skey, field, rd, rn, rx) VALUES (?, 1, 0, ?, ?, 3, 1, NULL)').run(['2026-11-11', '0', 'm'])))

  await catching('F', async () => {
    const racing = { version: kernel.version, computeDays: async (e, days) => { const result = await kernel.computeDays(e, days); raw.prepare("UPDATE system_flags SET value = ? WHERE key = 'data_epoch'").run(['ab'.repeat(16)]); return result } }
    f.exec('UPDATE sales SET payment_method = ? WHERE id = ?', 'ABA', f.S.stable)
    const before = snapshot()
    const visit = await cron.runSalesDailyRecompute(env, dep({ kernel: racing }))
    ok(visit.committed === 0, `F: a commit under the old epoch is refused ${JSON.stringify(visit)}`)
    ok(snapshot() === before, 'F: a refused epoch commit changed a row')
    ok(readable().length === 0, `F: rotated epoch: nothing readable beside the old payloads (${readable().length} days)`)
    const recovered = await cron.runSalesDailyRecompute(env, dep())
    ok(recovered.recovered === true, 'F: the next visit recovers')
    ok(snapshot() === before && readable().length === 0, 'F: recover marks days and leaves the rows, none readable')
    await recomputeUntilClean(); sameRowsAsPayload(); ok(readable().length === 8, 'F: after the recompute every day is readable')
    await parity('after an epoch rotation')
  })

  const refuseDay = async (name, d, pick) => {
    raw.prepare('UPDATE sales_daily_totals SET state = 1 WHERE business_date = ?').run([d])
    const hook = { version: kernel.version, computeDays: async (e, days) => { const out = await kernel.computeDays(e, days); const r = out.get(d); out.set(d, pick(r)); return out } }
    const untouched = dayCounts('2026-11-06')
    await cron.runSalesDailyRecompute(env, dep({ kernel: hook }))
    ok(total(d) === 0, `${name}: the refused day has no rows (${total(d)})`)
    ok(rowOf(d).state === 0 && !readable().includes(d), `${name}: stored clean with a refusal, rows not readable`)
    ok(JSON.stringify(dayCounts('2026-11-06')) === JSON.stringify(untouched), `${name}: other days keep their rows`)
    return rowOf(d)
  }
  await catching('G1', async () => {
    const row = await refuseDay('G1 kernel refusal', '2026-11-10', () => ({ payload: { v: 1, branches: {} }, sourceRows: 0, refusal: 'too_many_rows' }))
    ok(row.refusal === 'too_many_rows', 'G1: the kernel refusal is stored')
    raw.prepare('UPDATE sales_daily_totals SET state = 1 WHERE business_date = ?').run(['2026-11-10']); await recomputeUntilClean(); sameRowsAsPayload()
  })
  await catching('G2', async () => {
    const row = await refuseDay('G2 value past 2^53', '2026-11-12', (r) => { const payload = JSON.parse(JSON.stringify(r.payload)); payload.branches[Object.keys(payload.branches)[0]].bucket.money.gross = '1000000000000'; return { ...r, payload } })
    ok(row.refusal === 'sales_daily_q_overflow', `G2: refused as overflow (${row.refusal})`)
    raw.prepare('UPDATE sales_daily_totals SET state = 1 WHERE business_date = ?').run(['2026-11-12']); await recomputeUntilClean(); sameRowsAsPayload()
  })
  await catching('G3', async () => {
    const d = '2026-11-09'
    raw.prepare('UPDATE sales_daily_totals SET state = 1 WHERE business_date = ?').run([d])
    const claim = T.claimStatement([d]); const taken = raw.prepare(claim.sql).all(claim.params)
    const computed = (await kernel.computeDays(env, [d])).get(d)
    const statements = S.salesDailyCommitStatements({ day: d, claimGen: taken[0].claim_gen, computed, epoch: epoch(), kernel: T.SALES_DAILY_KERNEL_VERSION, nowIso: new Date(NOW).toISOString() }, 10)
    await env.DB.batch(statements.map((s) => ({ sql: s.sql, params: s.params })))
    ok(rowOf(d).refusal === T.SALES_DAILY_PAYLOAD_TOO_LARGE && total(d) === 0, `G3: a payload over the size is refused and has no rows (${rowOf(d).refusal}, ${total(d)})`)
    raw.prepare('UPDATE sales_daily_totals SET state = 1 WHERE business_date = ?').run([d]); await recomputeUntilClean(); sameRowsAsPayload()
  })

  await catching('H', async () => {
    const before = snapshot()
    await env.DB.batch(T.rebuildRangeStatements('2026-11-08', '2026-11-13').map((s) => ({ sql: s.sql, params: s.params })))
    ok(snapshot() === before, 'H: the rebuild route marks days and writes no row')
    ok(!readable().some((d) => d >= '2026-11-08' && d <= '2026-11-13'), 'H: rebuilt days are not readable')
    await env.DB.batch([T.verifyStartStatement(['2026-11-10'], new Date(NOW).toISOString()), { sql: "DELETE FROM system_flags WHERE key = 'sales_daily_quarantine'", params: {} }].map((s) => ({ sql: s.sql, params: s.params ?? {} })))
    ok(snapshot() === before && !readable().includes('2026-11-10'), 'H: the clear-range verify state leaves rows unread')
    const poison = { version: kernel.version, computeDays: async (e, days) => { const out = await kernel.computeDays(e, days); const r = out.get('2026-11-13'); if (r) out.set('2026-11-13', { ...r, payload: { v: 1, branches: { 1: { bucket: { money: { revenue: '2/4' }, counts: {} } } } } }); return out } }
    const visit = await cron.runSalesDailyRecompute(env, dep({ kernel: poison }))
    ok(Array.isArray(visit.failed) && visit.failed.includes('2026-11-13') && rowOf('2026-11-13').state === 1, `H: a failed day goes dirty ${JSON.stringify(visit)}`)
    ok(!readable().includes('2026-11-13'), 'H: a failed day is not readable')
    raw.exec("DELETE FROM system_flags WHERE key = 'sales_daily_verify'")
    raw.exec('UPDATE sales_daily_totals SET retry_after = NULL')
    await recomputeUntilClean(); sameRowsAsPayload(); await parity('after rebuild and failed day')
  })

  await catching('K', async () => {
    const computed = (await kernel.computeDays(env, ['2026-11-06'])).get('2026-11-06')
    const statements = S.salesDailyCommitStatements({ day: '2026-11-06', claimGen: 1, computed, epoch: epoch(), kernel: T.SALES_DAILY_KERNEL_VERSION, nowIso: new Date(NOW).toISOString() }, 1_000_000)
    ok(statements.length === S.SALES_DAY_COMMIT_STATEMENTS_MAX, `K: one commit, five deletes, five inserts (${statements.length})`)
    for (const s of statements) {
      const names = new Set([...s.sql.matchAll(/@(\w+)/g)].map((m) => m[1]))
      ok(names.size <= 100 && names.size <= 12, `K: ${names.size} bound values`)
      ok(Object.keys(s.params).filter((k) => typeof s.params[k] === 'string' && s.params[k].startsWith('[')).length <= 1, 'K: at most one JSON array parameter per statement')
    }
    const plans = [...statements.slice(1, 6), S.salesDailyStoredRowsStatement('2026-11-06')]
    const used = new Map()
    plans.forEach((s, i) => {
      const detail = raw.prepare(`EXPLAIN QUERY PLAN ${s.sql}`).all(s.params).map((r) => r.detail).join(' | ')
      ok(!/SCAN sales_day_/.test(detail), `K: no table scan: ${detail.slice(0, 200)}`)
      for (const m of detail.matchAll(/USING (?:COVERING )?INDEX (\w+)/g)) used.set(m[1], [...(used.get(m[1]) ?? []), i < 5 ? `delete ${i}` : 'reconcile read'])
    })
    const indexes = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name LIKE 'sales_day_%' AND name NOT LIKE 'sqlite_autoindex%' ORDER BY name").all().map((r) => r.name)
    for (const name of indexes) ok(used.has(name), `K: index ${name} is read by no statement of the store`)
    ok(indexes.length === 5 && indexes.join() === 'sd_dayrow_day,sd_group_day,sd_money_day,sd_product_day,sd_rem_day', `K: the five indexes ${indexes}`)
    if (report) report.indexReads = Object.fromEntries([...used].map(([k, v]) => [k, [...new Set(v)]]))
  })

  // R: the one reader rule. For each untrusted state of ONE day, the helper's statement returns no row of that day from any of the five tables, and still returns every other day.
  const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const daysOf = () => Object.fromEntries(Object.entries(TABLES).map(([k, t]) => [k, raw.prepare(`SELECT DISTINCT business_date d FROM ${t} ORDER BY d`).all().map((r) => r.d)]))
  const readableRows = () => Object.fromEntries(Object.entries(TABLES).map(([k, t]) => [k, raw.prepare(`SELECT DISTINCT business_date d FROM ${t} WHERE ${S.salesDayRowsReadableAnyDay('business_date')} ORDER BY d`).all({}).map((r) => r.d)]))
  const savedRow = (d) => ({ ...rowOf(d) })
  const restoreRow = (row) => {
    raw.prepare('DELETE FROM sales_daily_totals WHERE business_date = ?').run([row.business_date])
    const names = Object.keys(row)
    raw.prepare(`INSERT INTO sales_daily_totals (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(Object.values(row))
  }
  const RD = '2026-11-10'
  const untrusted = (name, damage) => catching(name, async () => {
    const row = savedRow(RD)
    ok(sameJson(readableRows(), daysOf()) && readableRows().money.includes(RD), `baseline: every stored day's rows are readable (${JSON.stringify(readableRows().money)})`)
    await damage(row)
    const now = readableRows(), all = daysOf()
    for (const k of KINDS) ok(sameJson(now[k], all[k].filter((d) => d !== RD)), `${k} rows of ${RD} are readable beside this totals row, or another day lost its rows (${JSON.stringify(now[k])})`)
    restoreRow(row)
    ok(sameJson(readableRows(), daysOf()), 'restored: every day readable again')
  })
  const setRow = (set) => () => raw.prepare(`UPDATE sales_daily_totals SET ${set} WHERE business_date = ?`).run([RD])
  await untrusted('Rdirty', setRow('state = 1'))
  await untrusted('Rclaimed', setRow('state = 2'))
  await untrusted('Rrefused', setRow("refusal = 'too_many_rows'"))
  await untrusted('Rkernel', setRow('kernel_version = kernel_version - 1'))
  await untrusted('Repoch', setRow(`data_epoch = '${'cd'.repeat(16)}'`))
  await untrusted('Rnototals', () => raw.prepare('DELETE FROM sales_daily_totals WHERE business_date = ?').run([RD]))
  await untrusted('Rfailed', async () => {
    setRow('state = 1')()
    const poison = { version: kernel.version, computeDays: async (e, days) => { const out = await kernel.computeDays(e, days); const r = out.get(RD); if (r) out.set(RD, { ...r, payload: { v: 1, branches: { 1: { bucket: { money: { revenue: '2/4' }, counts: {} } } } } }); return out } }
    const visit = await cron.runSalesDailyRecompute(env, dep({ kernel: poison }))
    ok(Array.isArray(visit.failed) && visit.failed.includes(RD) && rowOf(RD).state === 1 && rowOf(RD).retry_after, `a failed day is dirty with a backoff ${JSON.stringify(visit)}`)
    resetQuarantine()
  })
  await catching('Rrotate', async () => {
    const before = readableRows(), original = epoch()
    ok(sameJson(before, daysOf()) && before.money.length > 0, 'first statement of the request: every day readable')
    raw.prepare("UPDATE system_flags SET value = ? WHERE key = 'data_epoch'").run(['ef'.repeat(16)])
    const after = readableRows()
    ok(KINDS.every((k) => after[k].length === 0), `an epoch rotated between two statements: the second statement reads no old row (${JSON.stringify(after.money)})`)
    raw.prepare("UPDATE system_flags SET value = ? WHERE key = 'data_epoch'").run([original])
    ok(sameJson(readableRows(), daysOf()), 'the epoch put back: readable again')
  })
  await catching('Rgate', async () => {
    const open = () => S.salesDailyRowReadsOpen(env.DB)
    ok(await open() === true, 'the gate is open with no flag')
    raw.exec("INSERT INTO system_flags(key, value) SELECT 'stock_transaction_permit', value FROM system_flags WHERE key = 'stock_schema_epoch'")
    for (const [name, key, value] of [['quarantine', 'sales_daily_quarantine', '{"days":["2026-11-10"]}'], ['pending verify', 'sales_daily_verify', '{"days":["2026-11-10"]}'], ['maintenance', 'maintenance', '{}']]) {
      raw.prepare('INSERT INTO system_flags (key, value) VALUES (?, ?)').run([key, value])
      ok(await open() === false, `${name}: the gate is closed`)
      ok(readableRows().money.length > 0, `${name}: the row statement alone would still serve (the gate is what stops it)`)
      raw.prepare('DELETE FROM system_flags WHERE key = ?').run([key])
      ok(await open() === true, `${name}: the gate reopens when the flag goes`)
    }
    raw.exec("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'")
  })

  // Q: a day stored with a commit-level refusal is judged by the same decision on the recomputed day: the reconcile finds it the SAME again (no quarantine, no alert, however many
  // visits); a refusal that no longer applies to the recomputed day is a mismatch.
  const hookKernel = (d, change, seen) => ({ version: kernel.version, computeDays: async (e, days) => { const out = await kernel.computeDays(e, days); if (days.includes(d)) seen.push(d); const r = out.get(d); if (r) out.set(d, change(r)); return out } })
  const firstBranch = (payload) => payload.branches[Object.keys(payload.branches)[0]]
  const overflow = (r) => { const payload = plain(r.payload); firstBranch(payload).bucket.money.gross = '1000000000000'; return { ...r, payload } }
  const oversize = (r) => { const payload = plain(r.payload); const branch = firstBranch(payload); for (let i = 0; i < 600; i += 1) branch.pr[`id:${900000 + i}`] = { id: 900000 + i, n0: [1, 'x'.repeat(2000)], nl: [2, 'y'.repeat(2000)], u: 1, m: 0, sc: 1, q: '1', ls: '1', c: '0' }; return { ...r, payload } }
  const refusedAgain = (name, d, change, expected) => catching(name, async () => {
    raw.prepare('UPDATE sales_daily_totals SET state = 1 WHERE business_date = ?').run([d])
    const seen = [], alerts = []
    const hooked = hookKernel(d, change, seen)
    await cron.runSalesDailyRecompute(env, dep({ kernel: hooked }))
    ok(rowOf(d).refusal === expected && total(d) === 0, `the day is stored with ${expected} and no rows (${rowOf(d).refusal})`)
    seen.length = 0
    raw.exec("DELETE FROM system_flags WHERE key = 'sales_daily_reconcile_cursor'")
    for (let visit = 0; visit < 6; visit += 1) {
      const result = await cron.runSalesDailyReconcile(env, dep({ kernel: hooked, alert: async (_e, days, kind) => { alerts.push([kind, [...days]]); return true } }))
      ok(result.mismatched.length === 0, `visit ${visit}: the same refusal again is not a mismatch ${JSON.stringify(result)}`)
    }
    ok(seen.length >= 1, 'the refused day was judged')
    ok(alerts.length === 0 && raw.prepare("SELECT COUNT(*) n FROM system_flags WHERE key = 'sales_daily_quarantine'").get().n === 0, `no quarantine and no alert ${JSON.stringify(alerts)}`)
    raw.exec("DELETE FROM system_flags WHERE key = 'sales_daily_reconcile_cursor'")
    const fixed = await cron.runSalesDailyReconcile(env, dep({ alert: async (_e, days, kind) => { alerts.push([kind, [...days]]); return true } }))
    ok(fixed.mismatched.includes(d) && alerts.length === 1, `the refusal no longer applies to the recomputed day: a mismatch and one alert ${JSON.stringify(fixed)}`)
    resetQuarantine(); raw.exec("DELETE FROM system_flags WHERE key = 'sales_daily_reconcile_cursor'")
    await recomputeUntilClean(); sameRowsAsPayload()
  })
  await refusedAgain('Qoverflow', '2026-11-12', overflow, 'sales_daily_q_overflow')
  await refusedAgain('Qtoolarge', '2026-11-13', oversize, T.SALES_DAILY_PAYLOAD_TOO_LARGE)

  // V: the D1 calls of the real kernel and of Free visits, counted as Cloudflare counts them (a db.batch is one call).
  const setTier = (tier) => { if (tier) env.PLAN_TIER = tier; else delete env.PLAN_TIER; w.tiers.__resetPlanTierCacheForTests() }
  await catching('V', async () => {
    const pastDays = rowDays().filter((d) => d && d < '2026-11-14')
    const kernelCalls = {}
    for (const d of pastDays) { w.calls.d1 = 0; const out = await kernel.computeDays(env, [d]); kernelCalls[d] = { calls: w.calls.d1, reported: out.get(d)?.queries } }
    const measured = Math.max(...Object.values(kernelCalls).map((c) => c.calls))
    const FREE = w.tiers.PLAN_LIMITS_BY_TIER.free, PAID = w.tiers.PLAN_LIMITS_BY_TIER.paid
    ok(Object.values(kernelCalls).every((c) => c.reported === c.calls), `the kernel reports the calls it makes ${JSON.stringify(kernelCalls)}`)
    ok(measured <= FREE.salesDailyKernelQueriesPerDay && measured <= PAID.salesDailyKernelQueriesPerDay, `salesDailyKernelQueriesPerDay (${FREE.salesDailyKernelQueriesPerDay}, ${PAID.salesDailyKernelQueriesPerDay}) covers the measured maximum ${measured}`)
    const visits = { kernelCallsPerDayMax: measured, kernelCalls, recompute: {}, reconcile: [] }
    const FREE_CAP = FREE.d1QueriesPerInvocation
    setTier('free')
    for (const n of [1, 2, 3]) {
      const dirty = pastDays.slice(-n)
      raw.prepare(`UPDATE sales_daily_totals SET state = 1 WHERE business_date IN (${dirty.map(() => '?').join(',')})`).run(dirty)
      w.calls.d1 = 0
      const visit = await cron.runSalesDailyRecompute(env, dep())
      visits.recompute[n] = { pending: visit.pending, claimed: visit.claimed, committed: visit.committed, stopped: visit.stopped ?? null, d1Calls: w.calls.d1 }
      ok(w.calls.d1 < FREE_CAP, `a Free recompute visit with ${n} dirty day(s) makes ${w.calls.d1} D1 calls, under the invocation's ${FREE_CAP} (one more is the switch read)`)
      ok(visit.committed === visit.claimed && visit.claimed === Math.min(n, FREE.salesDailyRecomputeDaysPerRun), `a Free visit with ${n} dirty day(s) commits ${Math.min(n, FREE.salesDailyRecomputeDaysPerRun)} (${JSON.stringify(visit)})`)
      setTier(null); await recomputeUntilClean(); setTier('free')
    }
    raw.exec("DELETE FROM system_flags WHERE key = 'sales_daily_reconcile_cursor'")
    for (let i = 0; i < 3; i += 1) {
      w.calls.d1 = 0
      const result = await cron.runSalesDailyReconcile(env, dep())
      visits.reconcile.push({ compared: result.compared, matched: result.matched, stopped: result.stopped ?? null, incomplete: Boolean(result.incomplete), d1Calls: w.calls.d1 })
      ok(w.calls.d1 < FREE_CAP, `a Free reconcile visit makes ${w.calls.d1} D1 calls, under ${FREE_CAP}`)
      ok(result.mismatched.length === 0, `Free reconcile visit ${i}: no mismatch ${JSON.stringify(result)}`)
    }
    setTier(null)
    if (report) report.visits = visits
  })
  return problems
}

(async () => {
  const report = {}
  const real = await scenarios(makeWorld(), report)
  assert.deepEqual(real, [], `the real row store has no problem:\n${real.join('\n')}`)
  console.log('PASS the real row store: every scenario (A-K) is green')
  console.log(`MEASURE ${JSON.stringify(report)}`)
  const MUTANTS = [
    ['M1 rows written outside the guard', (t) => t.replace("const GUARD = 'EXISTS", "const GUARD = '1 OR EXISTS"), ['C']],
    ['M2 rows inserted without deleting the day old rows', (t) => t.replace('...deleteStatements(claim), ', ''), ['B']],
    ['M3 the reconcile skips the row comparison', (t) => t.replace('  return differing\n', '  return []\n'), ['D', 'E1', 'E2']],
    ['M4 a delete that cannot use its index', (t) => t.replace('DELETE FROM sales_day_row WHERE business_date', 'DELETE FROM sales_day_row WHERE +business_date'), ['K']],
    ['M5 the reader rule without its state clause', (t) => t.replace("  'state = 0',\n", "  '1 = 1',\n"), ['Rdirty', 'Rclaimed', 'Rfailed']],
    ['M6 the reader rule without its refusal clause', (t) => t.replace('  "(refusal IS NULL OR refusal = \'\')",\n', "  '1 = 1',\n"), ['Rrefused']],
    ['M7 the reader rule without its kernel clause', (t) => t.replace('  `kernel_version = ${SALES_DAILY_KERNEL_VERSION}`,\n', "  '1 = 1',\n"), ['Rkernel']],
    ['M8 the reader rule without its in-statement epoch', (t) => t.replace('  "data_epoch = (SELECT value FROM system_flags WHERE key = \'data_epoch\')",\n', "  '1 = 1',\n"), ['Repoch', 'Rrotate']],
    ['M9 the global gate always open', (t) => t.replace('return salesDailyStoredReadAllowed(', 'return true || salesDailyStoredReadAllowed('), ['Rgate']],
    ['M10 the commit-level refusal is never re-derived', (t) => t.replace("return typeof refusal === 'string' && refusal !== '' ? refusal : null", 'return null'), ['Qoverflow', 'Qtoolarge']],
  ]
  const redScenarios = (found) => [...new Set(found.map((p) => /^\[(\w+)\]/.exec(p)[1]))]
  for (const [name, edit, meant] of MUTANTS) {
    const found = await scenarios(makeWorld(edit), null)
    const red = redScenarios(found)
    for (const id of meant) assert.ok(red.includes(id), `${name} must turn scenario ${id} red; red: ${red.join(',') || 'none'}`)
    console.log(`PASS ${name}: meant ${meant.join('+')} red; red scenarios ${red.join(',')}; e.g. ${found[0].slice(0, 100)}`)
  }
  console.log('4 groups passed')
})().catch((error) => { console.error(error); process.exit(1) })
