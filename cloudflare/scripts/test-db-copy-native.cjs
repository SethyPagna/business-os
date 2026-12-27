'use strict'
// The database copy inside real workerd (Miniflare, in memory): D1 to the fake Turso, a day's work there, then back into a
// fresh D1. The bundled copy tool runs in the Worker with real D1 bindings; its Turso requests leave through the outbound
// service to the fake Hrana server in this process. What only workerd and real D1 can show: node:crypto and the libSQL
// driver in the Worker, the PRAGMAs the verifier reads, `defer_foreign_keys` inside a batch, writing sqlite_sequence,
// rebuilding search indexes, int64 and NUL values through the binding, the figure statements on D1, and the rows D1 bills.
// The way back must carry everything written after the move, with the same figures, and leave the first D1 as it was.
// COPY_SEED=read-budget seeds the read-budget catalogue padded to the shop's real size (for measuring), and also times the
// figure comparison alone. One run would be too long there, so COPY_PART takes a part: `figures` compares two databases
// seeded alike without copying, `out` stops after the copy to Turso, `back` runs the way back alone from a stand-in seeded
// directly. COPY_KEEP=<folder> keeps the first D1 between runs, so it is seeded once. With `back` it keeps both databases
// of the way back: the run stops after COPY_MINUTES of steps, says "not finished", and the next one goes on with the job.
// Run: node scripts/test-db-copy-native.cjs
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { Miniflare, Log, LogLevel, Response: MiniflareResponse } = require('miniflare')
const { unstable_splitSqlQuery: split } = require('wrangler')

const LARGE = process.env.COPY_SEED === 'read-budget'
const PART = process.env.COPY_PART
const KEEP = process.env.COPY_KEEP && path.resolve(process.env.COPY_KEEP)
/** The way back taken over several runs: the stand-in Turso must outlive one, so its database is a file. */
const IN_PARTS = PART === 'back' && Boolean(KEEP)

const sqlite = require('node:sqlite')
const InMemory = sqlite.DatabaseSync
if (IN_PARTS) {
  fs.mkdirSync(KEEP, { recursive: true })
  sqlite.DatabaseSync = class extends InMemory { constructor(file, options) { super(file === ':memory:' ? path.join(KEEP, 'turso.sqlite') : file, options) } }
}
// Takes the class as it is now: only the stand-in's database is the file.
const { createFakeHranaServer } = require('./harness/fake_hrana_server.cjs')
sqlite.DatabaseSync = InMemory
const { d1Over } = require('./harness/db_backend_world.cjs')
const { ROOT, loadDbCopy } = require('./harness/db_copy_load.cjs')
const { TOKEN, TURSO_URL, SEARCH_TERMS, KHMER, SHOP_SEED } = require('./harness/db_copy_world.cjs')
const { sizeSeed } = require('./harness/db_copy_size.cjs')

const SHOP_SQL = new Set(loadDbCopy().SHOP_FIGURES.map((figure) => figure.sql))

// D1 is metered inside the Worker, where its row counts arrive: rows read and written and the time D1 says each call took,
// for the figure comparison apart from the rest.
const WORKER = `
import { copyEnds, createCopyJob, runCopyStep, readCopyJob } from './src/lib/dbCopy'
import { SHOP_FIGURES, compareShopFigure, compareTablePart } from './src/lib/dbFigures'

const SHOP = new Set(SHOP_FIGURES.map((figure) => figure.sql))
const isFigure = (sql) => SHOP.has(sql) || sql.startsWith('SELECT count(*) AS n, CAST(min(k)') || sql.startsWith('PRAGMA table_info(')

function metered(db, meter) {
  // A write after a figure statement and before any other is the job recording that figure.
  let figures = false
  const add = (part, metas) => {
    const into = meter[part]
    into.calls += 1
    for (const meta of metas) { into.rowsRead += meta.rows_read ?? 0; into.rowsWritten += meta.rows_written ?? 0; into.ms += meta.duration ?? 0 }
  }
  const wrap = (statement, sql) => ({
    raw: statement,
    bind: (...values) => wrap(statement.bind(...values), sql),
    all: async () => {
      if (isFigure(sql)) figures = true
      else if (!sql.startsWith('SELECT seq, data FROM _copy_job')) figures = false
      const result = await statement.all()
      add(isFigure(sql) ? 'figures' : 'rest', [result.meta])
      return result
    },
  })
  return { prepare: (sql) => wrap(db.prepare(sql), sql), batch: async (statements) => { const results = await db.batch(statements.map((one) => one.raw)); add(figures ? 'figures' : 'rest', results.map((one) => one.meta)); return results } }
}

export default {
  async fetch(request, env) {
    const { action, direction, jobId, searchTerms, pageRows, budget, items } = await request.json()
    const zero = () => ({ calls: 0, rowsRead: 0, rowsWritten: 0, ms: 0 })
    const meter = { figures: zero(), rest: zero() }
    const ends = copyEnds(direction === 'to-turso' ? { ...env, DB: metered(env.DB, meter) } : { ...env, DB_BACKEND: 'libsql', DB_COPY_TARGET: metered(env.FRESH, meter) }, direction)
    try {
      if (action === 'create') return Response.json({ job: await createCopyJob(ends, { jobId, searchTerms, pageRows }) })
      if (action === 'job') return Response.json({ job: (await readCopyJob(ends.target, jobId)).job })
      if (action === 'figures') {
        const differ = []
        for (const item of items) {
          if (item.table) {
            let after = null
            do { const part = await compareTablePart(ends.source, ends.target, item.table, after); if (!part.same) differ.push(item.table); after = part.next } while (after !== null)
          } else if (!await compareShopFigure(ends.source, ends.target, SHOP_FIGURES.find((figure) => figure.name === item.shop))) differ.push(item.shop)
        }
        return Response.json({ differ, names: SHOP_FIGURES.map((figure) => figure.name), meter })
      }
      return Response.json({ outcome: await runCopyStep(ends, jobId, budget), meter })
    } catch (error) {
      return Response.json({ error: String(error && (error.code || error.message)) }, { status: 500 })
    }
  },
}
`

async function bundle() {
  const { build } = require('esbuild')
  const out = await build({ stdin: { contents: WORKER, resolveDir: ROOT, loader: 'ts' }, bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', external: ['node:*'], logLevel: 'error' })
  return out.outputFiles[0].text
}

async function migrate(db) {
  for (const file of fs.readdirSync(path.join(ROOT, 'migrations')).filter((n) => n.endsWith('.sql')).sort()) {
    const sqls = split(fs.readFileSync(path.join(ROOT, 'migrations', file), 'utf8')).filter((sql) => sql.trim())
      .filter((sql) => !(file === '0098_user_aliases.sql' && /^INSERT OR IGNORE INTO user_aliases/i.test(sql.trim())))
    try { await db.batch(sqls.map((sql) => db.prepare(sql))) } catch {
      for (const sql of sqls) await db.prepare(sql).run().catch((error) => { throw new Error(`Migration ${file}: ${error.message}`) })
    }
  }
  await db.prepare('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)').run()
}

const permitted = (db, statements) => db.batch([
  db.prepare("INSERT OR REPLACE INTO system_flags(key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')"),
  ...statements,
  db.prepare("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'"),
])

/** How big the seeded database is: rows of every copied table, and the MB D1 reports for it. */
async function measured(db, label) {
  const core = loadDbCopy()
  const tables = core.planSchema((await db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master').all()).results.filter((row) => !row.name.startsWith('_cf_'))).tables.filter((table) => table.cls === 'copy')
  let rows = 0
  for (const table of tables) rows += (await db.prepare(`SELECT count(*) AS n FROM "${table.name}"`).all()).results[0].n
  const bytes = (await db.prepare('SELECT 1 AS one').all()).meta.size_after
  console.log(`  ${label}: ${rows} rows in copied tables${bytes ? `, ${(bytes / 1e6).toFixed(0)} MB` : ''}`)
}

async function seed(db) {
  if (LARGE) {
    const { seedSql } = require('./read-budget/seed.cjs')
    await db.prepare("INSERT OR IGNORE INTO organizations(id, name, slug, public_id) VALUES (1, 'Budget Org', 'budgetorg', 'budget-public')").run()
    for (const sql of seedSql({ variant: 'base' })) await db.prepare(sql).run().catch((error) => { throw new Error(`seed: ${sql.slice(0, 120)}: ${error.message}`) })
    await measured(db, 'read-budget seed')
    for (const sql of sizeSeed()) await permitted(db, [db.prepare(sql)])
    await measured(db, 'padded to the real size')
  }
  const product = db.prepare('INSERT INTO products(id, name, name_key, name_normalized, barcode, sku, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)')
  const kinds = ['Cream', 'Powder', 'Serum', `${KHMER} ${KHMER}`]
  await permitted(db, [
    db.prepare("INSERT OR IGNORE INTO organizations(id, name, slug, public_id) VALUES (1, 'Org', 'org', 'org-public')"),
    db.prepare("INSERT INTO users(id, username, name, password, permissions, is_active, organization_id) VALUES (990001, 'copy_admin', 'Copy Admin', 'stored-hash', '{}', 1, 1)"),
    db.prepare("INSERT INTO user_notes(user_id, content) VALUES (990001, 'child of a user')"),
    db.prepare("INSERT INTO settings(key, value) VALUES ('copy_int64', 9223372036854775807), ('copy_real', 0.30000000000000004), ('copy_blob', x'00ff10'), ('copy_nul', 'a' || char(0) || 'b'), ('copy_khmer', 'ខ្មែរ')"),
    ...Array.from({ length: 40 }, (_, i) => {
      const id = 990001 + i
      const name = `Product ${id} ${kinds[i % 4]}`
      return product.bind(id, name, name.toLowerCase(), name.toLowerCase(), `990${id}`, `SKU-${id}`)
    }),
    ...SHOP_SEED.map((sql) => db.prepare(sql)),
  ])
}

// Khmer for "test customer".
const CUSTOMER = 'អតិថិជន សាកល្បង'

/**
 * What a day brings on the new database: a new customer, a sale of three lines with its stock, a payment, a cancelled sale, a
 * changed price, a riel return, a shift, a later payment on an unpaid sale, a stock session, an undone action, deleted rows.
 */
const A_DAY = [
  `INSERT INTO customers(id, name, phone) VALUES (990777, '${CUSTOMER}', '012990777')`,
  "INSERT INTO sales(id, receipt_number, branch_id, customer_id, sale_status, total_usd, total_khr, amount_paid_usd, amount_paid_khr, created_at) VALUES (990800, 'C-0800', 990001, 990777, 'completed', 33.3, 133200, 33.3, 133200, '2026-03-20 03:00:00')",
  'INSERT INTO sale_items(id, sale_id, product_id, quantity, total_usd, total_khr, branch_id) VALUES (990801, 990800, 991001, 1, 10.1, 40400, 990001), (990802, 990800, 991002, 2, 20.2, 80800, 990001), (990803, 990800, 991003, 0.5, 3, 12000, 990001)',
  "INSERT INTO inventory_movements(id, product_id, branch_id, movement_type, quantity, reference_id) VALUES (990801, 991001, 990001, 'sale', -1, 990800), (990802, 991002, 990001, 'sale', -2, 990800), (990803, 991003, 990001, 'sale', -0.5, 990800)",
  'UPDATE branch_stock SET quantity = quantity - CASE product_id WHEN 991001 THEN 1 WHEN 991002 THEN 2 ELSE 0.5 END WHERE branch_id = 990001 AND product_id IN (991001, 991002, 991003)',
  'UPDATE branch_batch_stock SET quantity = quantity - CASE batch_id WHEN 990001 THEN 1 ELSE 2 END WHERE branch_id = 990001 AND batch_id IN (990001, 990002)',
  "INSERT INTO sale_payment_events(id, event_id, sale_id, direction, origin, payment_method, payment_details, amount_paid_usd, amount_paid_khr, exchange_rate, received_at) VALUES (990801, 'copy-pay-day', 990800, 'in', 'checkout', 'cash', '[]', 33.3, 133200, 4000, '2026-03-20 03:00:00')",
  "UPDATE sales SET sale_status = 'cancelled', status_before_cancel = 'completed', cancel_reason = 'made up', cancelled_at = '2026-03-20 04:00:00' WHERE id = 990004",
  'UPDATE products SET selling_price_usd = 9.75 WHERE id = 991001',
  "INSERT INTO returns(id, return_number, sale_id, branch_id, return_scope, total_refund_usd, total_refund_khr, refund_currency, created_at) VALUES (990900, 'R-0900', 990800, 990001, 'customer', 10.1, 40400, 'KHR', '2026-03-20 05:00:00')",
  'INSERT INTO return_items(id, return_id, sale_item_id, product_id, quantity, total_usd, total_khr) VALUES (990900, 990900, 990801, 991001, 1, 10.1, 40400)',
  "INSERT INTO shift_sessions(id, shift_code, user_id, branch_id, business_date, opened_at, opening_float_usd, opening_float_khr) VALUES (990900, 'S-20260320-0900', 990101, 990001, '2026-03-20', '2026-03-20T02:00:00.000Z', 20, 40000)",
  "UPDATE shift_sessions SET closed_at = '2026-03-20T11:00:00.000Z', closing_counted_usd = 53.3, closing_counted_khr = 173200 WHERE id = 990900",
  "INSERT INTO sale_payment_events(id, event_id, sale_id, direction, origin, payment_method, payment_details, amount_paid_usd, amount_paid_khr, exchange_rate, received_at) VALUES (990900, 'copy-pay-late', 990002, 'in', 'collect', 'cash', '[]', 0, 40000, 4000, '2026-03-20 06:00:00')",
  'UPDATE sales SET amount_paid_khr = 40000 WHERE id = 990002',
  "INSERT INTO inventory_movements(id, product_id, branch_id, movement_type, quantity) VALUES (990900, 991001, 990001, 'stock_in', 6)",
  'UPDATE branch_stock SET quantity = quantity + 6 WHERE branch_id = 990001 AND product_id = 991001',
  'UPDATE branch_batch_stock SET quantity = quantity + 6 WHERE branch_id = 990001 AND batch_id = 990001',
  "INSERT INTO stock_session_operations(id, actor_id, request_id, mode, request_json) VALUES ('day-session', 990101, 'day-request', 'stock_in', '{}')",
  "INSERT INTO stock_session_members(operation_id, line_id, command_kind, product_id, branch_id, batch_id, movement_id, quantity, unit_cost_usd) VALUES ('day-session', '1', 'receive', 991001, 990001, 990001, 990900, 6, 1.25)",
  "INSERT INTO action_history(id, entity, label, status) VALUES (990900, 'product', 'made up, then undone', 'undone')",
  "INSERT INTO customers(id, name, phone) VALUES (990999, 'gone again', '012990999')",
  'DELETE FROM customers WHERE id = 990999',
  'DELETE FROM fees WHERE id = 990002',
]
const WRITTEN = ['customers', 'sales', 'sale_items', 'inventory_movements', 'branch_stock', 'branch_batch_stock', 'sale_payment_events', 'products',
  'returns', 'return_items', 'shift_sessions', 'stock_session_operations', 'stock_session_members', 'action_history', 'fees']

/** A fingerprint of every row of every copied table, by a statement of the test's own: whole numbers as text, texts and blobs as bytes. */
async function contents(db, tables) {
  const hashes = {}
  for (const table of tables) {
    const columns = (await db.prepare(`PRAGMA table_info("${table}")`).all()).results.map((column) => `"${column.name}"`)
    const select = columns.map((column, i) => `CASE typeof(${column}) WHEN 'integer' THEN 'i' || ${column} WHEN 'real' THEN ${column} ELSE typeof(${column}) || hex(${column}) END AS c${i}`)
    const page = db.prepare(`SELECT rowid AS rid, ${select.join(', ')} FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT 2000`)
    const hash = crypto.createHash('sha256')
    let after = Number.MIN_SAFE_INTEGER
    for (;;) {
      const rows = (await page.bind(after).all()).results
      if (!rows.length) break
      for (const row of rows) hash.update(JSON.stringify([row.rid, ...columns.map((_, i) => row[`c${i}`])]))
      after = rows[rows.length - 1].rid
    }
    hashes[table] = hash.digest('hex')
  }
  return hashes
}
const differing = (a, b) => Object.keys(a).filter((table) => a[table] !== b[table])

const lock = (db, jobId) => permitted(db, [db.prepare("INSERT INTO system_flags(key, value) VALUES ('maintenance', ?)").bind(JSON.stringify({ mode: 'database-move', jobId, token: 't' }))])

async function deferredForeignKeys(db) {
  await db.batch([db.prepare('CREATE TABLE fk_parent(id INTEGER PRIMARY KEY)'), db.prepare('CREATE TABLE fk_child(p INTEGER REFERENCES fk_parent(id))')])
  const childFirst = () => [db.prepare('INSERT INTO fk_child VALUES (1)'), db.prepare('INSERT INTO fk_parent VALUES (1)')]
  await assert.rejects(db.batch(childFirst()), /FOREIGN KEY/, 'control: D1 refuses a child before its parent')
  await db.batch([db.prepare('PRAGMA defer_foreign_keys = ON'), ...childFirst()])
  await db.batch([db.prepare('DROP TABLE fk_child'), db.prepare('DROP TABLE fk_parent')])
  console.log('PASS workerd D1 takes defer_foreign_keys inside a batch')
}

// What the fake Turso was asked and how long it took to answer: its database time plus the JSON.
const turso = { requests: 0, statements: 0, returned: 0, written: 0, ms: 0, figureRequests: 0, figureMs: 0 }
const askedFigure = (body) => (JSON.parse(body).requests ?? []).some((one) => (one.stmt ? [one.stmt] : (one.batch?.steps ?? []).map((step) => step.stmt))
  .some(({ sql }) => SHOP_SQL.has(sql) || sql.startsWith('SELECT count(*) AS n, CAST(min(k)') || sql.startsWith('PRAGMA table_info(')))
const sumInto = (into, from) => { for (const key of Object.keys(from)) into[key] = (into[key] ?? 0) + from[key] }
const seconds = (ms) => (ms / 1000).toFixed(1)
const took = (since) => ({ ...Object.fromEntries(Object.entries(turso).map(([key, value]) => [key, value - since[key]])) })

async function ask(mf, direction, jobId, body) {
  const response = await mf.dispatchFetch('http://copy.test/', { method: 'POST', body: JSON.stringify({ direction, jobId, ...body }) })
  const answer = await response.json()
  assert.equal(response.status, 200, `${direction} ${body.action}: ${answer.error}`)
  return answer
}

/** What a job has cost so far; a job taken over several runs carries it from one to the next. */
const nothingYet = () => ({ total: { figures: {}, rest: {} }, steps: 0, wall: 0, figureWall: 0, turso: {}, runs: 0 })

/** Runs the job to "verified", or until `until` comes first: then it answers null and `spent` holds the cost so far. */
async function run(mf, direction, jobId, { spent = nothingYet(), until = Infinity } = {}) {
  // The largest page when measuring, so that one direction fits in one run.
  await ask(mf, direction, jobId, { action: 'create', searchTerms: SEARCH_TERMS, pageRows: LARGE ? 500 : undefined })
  const started = Date.now()
  const before = { ...turso }
  let outcome = 'more'
  while (outcome === 'more' && Date.now() < until) {
    const at = Date.now()
    // Small shares when measuring, so that few steps hold both row checks and figures.
    const answer = await ask(mf, direction, jobId, { action: 'step', budget: LARGE ? 100 : 500 })
    outcome = answer.outcome
    for (const part of ['figures', 'rest']) sumInto(spent.total[part], answer.meter[part])
    if (answer.meter.figures.calls) spent.figureWall += Date.now() - at
    spent.steps += 1
    assert.ok(spent.steps < 40000, 'the job never finished')
  }
  spent.wall += Date.now() - started
  spent.runs += 1
  sumInto(spent.turso, took(before))
  const { job } = await ask(mf, direction, jobId, { action: 'job' })
  const rows = Object.values(job.tables).filter((t) => t.cls === 'copy').reduce((sum, t) => sum + t.rows, 0)
  if (outcome === 'more') {
    console.log(`not finished: ${direction} is in phase ${job.phase} after run ${spent.runs}, ${spent.steps} steps, ${seconds(spent.wall)} s; ${rows} rows copied`)
    return null
  }
  assert.equal(outcome, 'verified', `${direction}: ${JSON.stringify(job.failure)}`)
  console.log(`PASS ${direction}: verified in ${spent.steps} steps over ${spent.runs} runs, ${seconds(spent.wall)} s; ${job.figures.length} figures equal; page ${job.pageRows} rows; warnings ${JSON.stringify(job.warnings)}`)
  console.log(`  rows copied ${rows}`)
  for (const [label, part] of [['copy and row check', spent.total.rest], ['figures', spent.total.figures]]) console.log(`  D1, ${label}: ${part.calls} calls, ${part.rowsRead} rows read, ${part.rowsWritten} rows written, ${seconds(part.ms)} s in the database`)
  const fake = spent.turso
  console.log(`  Turso stand-in, whole job: ${fake.requests} requests, ${fake.statements} statements, ${fake.returned} rows returned, ${fake.written} rows written, ${seconds(fake.ms)} s answering`)
  console.log(`  of which figures: ${fake.figureRequests} Turso requests, ${seconds(fake.figureMs)} s answering; ${seconds(spent.figureWall)} s of the job's ${seconds(spent.wall)} s in steps that held figures`)
  return job
}

/** The way back over several runs: the same job in the same two database files, until it says verified. */
async function backInParts(mf, fresh, onTurso, prepare) {
  const began = Date.now() - process.uptime() * 1000
  const minutes = Number(process.env.COPY_MINUTES) || 8
  const kept = path.join(KEEP, 'spent.json')
  const has = async (db, name) => (await db.prepare('SELECT count(*) AS n FROM sqlite_master WHERE name = ?').bind(name).all()).results[0].n > 0
  await prepare(onTurso, 'Turso stand-in')
  if (!(await onTurso.prepare("SELECT count(*) AS n FROM system_flags WHERE key = 'maintenance'").all()).results[0].n) await lock(onTurso, 'native-job-2')
  if (!await has(fresh, '_copy_job')) await deferredForeignKeys(fresh)
  const spent = fs.existsSync(kept) ? JSON.parse(fs.readFileSync(kept, 'utf8')) : nothingYet()
  // The steps get their minutes, and the whole run stays within one more, so that the lock is not held long.
  const job = await run(mf, 'to-d1', 'native-job-2', { spent, until: Math.min(Date.now() + minutes * 60_000, began + (minutes + 1) * 60_000) })
  fs.writeFileSync(kept, JSON.stringify(spent))
  return job
}

/** The second comparison alone: every copied table and shop figure on both sides, nothing written. */
async function figuresAlone(mf, direction, jobId, job) {
  const tables = job.order.filter((name) => job.tables[name].cls === 'copy').map((table) => ({ table }))
  const { names } = await ask(mf, direction, jobId, { action: 'figures', items: [] })
  const items = [...tables, ...names.map((shop) => ({ shop }))]
  const meter = {}
  const differ = []
  const before = { ...turso }
  const started = Date.now()
  for (let at = 0; at < items.length; at += 20) {
    const answer = await ask(mf, direction, jobId, { action: 'figures', items: items.slice(at, at + 20) })
    differ.push(...answer.differ)
    sumInto(meter, answer.meter.figures)
  }
  const wall = Date.now() - started
  const fake = took(before)
  const waiting = meter.ms + fake.ms
  // Two databases seeded apart can differ in what a clock or a random id wrote; a copy must not differ at all.
  if (PART !== 'figures') assert.deepEqual(differ, [], `${direction}: figures alone`)
  console.log(`FIGURES ALONE ${direction}: ${tables.length} tables and ${names.length} shop figures in ${seconds(wall)} s; differing ${JSON.stringify(differ)}`)
  console.log(`  D1 side: ${meter.calls} calls, ${meter.rowsRead} rows read, ${seconds(meter.ms)} s in the database`)
  console.log(`  Turso side: ${fake.requests} requests, ${seconds(fake.ms)} s answering (its row count is not Turso's)`)
  console.log(`  waiting for the two databases ${seconds(waiting)} s, the rest (Worker, transport) ${seconds(wall - waiting)} s`)
}

async function main() {
  const server = createFakeHranaServer({ token: TOKEN })
  const mf = new Miniflare({ modules: true, script: await bundle(), compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: { DB: 'copy-old', FRESH: 'copy-fresh' }, bindings: { TURSO_DB_URL: TURSO_URL, TURSO_AUTH_TOKEN: TOKEN }, log: new Log(LogLevel.ERROR),
    ...(KEEP ? { d1Persist: KEEP } : {}),
    outboundService: async (request) => {
      if (!request.url.startsWith('https://fake-database-fake-org.turso.io/')) return new MiniflareResponse('External network refused', { status: 503 })
      const body = await request.text()
      const at = performance.now()
      const answer = await server.fetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers), body })
      const text = await answer.text()
      const spent = performance.now() - at
      turso.ms += spent
      turso.requests += 1
      if (askedFigure(body)) { turso.figureRequests += 1; turso.figureMs += spent }
      const results = (JSON.parse(text).results ?? []).flatMap((one) => one.response?.result?.step_results ?? (one.response?.result ? [one.response.result] : []))
      for (const one of results) if (one) { turso.statements += 1; turso.returned += one.rows_read ?? 0; turso.written += one.rows_written ?? 0 }
      return new MiniflareResponse(text, { status: answer.status, headers: { 'content-type': 'application/json' } })
    } })
  try {
    const old = await mf.getD1Database('DB')
    const fresh = await mf.getD1Database('FRESH')
    if (!IN_PARTS) await deferredForeignKeys(fresh)
    if (IN_PARTS) server.db.exec('PRAGMA synchronous = OFF')
    const onTurso = d1Over(server.db)
    const prepare = async (db, label) => {
      const setup = Date.now()
      if ((await db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'products'").all()).results[0].n) {
        if (LARGE) await measured(db, 'kept from an earlier run')
      } else {
        await migrate(db)
        await seed(db)
      }
      console.log(`  ${label} ready in ${Math.round((Date.now() - setup) / 1000)} s`)
    }
    if (IN_PARTS) return void await backInParts(mf, fresh, onTurso, prepare)
    const first = PART === 'back' ? onTurso : old
    await prepare(first, PART === 'back' ? 'Turso stand-in' : 'old database')
    if (PART === 'figures') {
      await prepare(onTurso, 'Turso stand-in')
      const core = loadDbCopy()
      const planned = core.planSchema(server.db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master').all()).tables
      await figuresAlone(mf, 'to-turso', 'native-job-1', { order: planned.map((table) => table.name), tables: Object.fromEntries(planned.map((table) => [table.name, table])) })
      return
    }
    await lock(first, PART === 'back' ? 'native-job-2' : 'native-job-1')
    if (PART === 'back') {
      const back = await run(mf, 'to-d1', 'native-job-2')
      if (LARGE) await figuresAlone(mf, 'to-d1', 'native-job-2', back)
      return
    }

    const forward = await run(mf, 'to-turso', 'native-job-1')
    const copiedTables = forward.order.filter((name) => forward.tables[name].cls === 'copy')
    const read = Object.entries(forward.tables).filter(([, t]) => t.cls === 'copy' && t.rows > 0).sort((a, b) => b[1].rows - a[1].rows)
    console.log('table: rows / rows read by the copy and the row check')
    for (const [name, t] of read.slice(0, LARGE ? 40 : 8)) console.log(`  ${name}: ${t.rows} / ${t.rowsRead}`)
    // The copy reads a row twice (its size, which bounds the answer, then its values); the check reads its values once.
    // A table's first look asks a whole page of sizes, more than long rows let a page take: one page over at most, while its
    // rows are about as long as each other.
    for (const [name, t] of read) assert.ok(t.rowsRead <= 3 * t.rows + (LARGE ? 500 : 0), `${name}: ${t.rowsRead} rows read for ${t.rows} rows`)
    assert.equal(server.db.prepare("SELECT CAST(value AS TEXT) AS v FROM settings WHERE key='copy_int64'").get().v, '9223372036854775807')
    assert.equal(server.db.prepare("SELECT hex(value) AS h FROM settings WHERE key='copy_nul'").get().h, '610062')
    if (PART === 'out') return
    if (LARGE) await figuresAlone(mf, 'to-turso', 'native-job-1', forward)

    // The new database is opened and used for a day. The first one is not written again.
    const asLeft = await contents(old, copiedTables)
    const flags = (sql) => server.db.exec(`INSERT OR REPLACE INTO system_flags(key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1'); ${sql}; DELETE FROM system_flags WHERE key = 'stock_transaction_permit'`)
    flags("DELETE FROM system_flags WHERE key = 'maintenance'")
    await permitted(onTurso, A_DAY.map((sql) => onTurso.prepare(sql)))
    flags(`INSERT INTO system_flags(key, value) VALUES ('maintenance', '${JSON.stringify({ mode: 'database-move', jobId: 'native-job-2', token: 't' })}')`)

    // The way back, into the real D1 that enforces foreign keys.
    const back = await run(mf, 'to-d1', 'native-job-2')
    if (LARGE) await figuresAlone(mf, 'to-d1', 'native-job-2', back)
    const [now, returned] = [await contents(onTurso, copiedTables), await contents(fresh, copiedTables)]
    assert.deepEqual(differing(now, returned), [], 'the fresh D1 holds every row the new database holds')
    for (const table of WRITTEN) assert.ok(differing(asLeft, returned).includes(table), `control: the day changed ${table}`)
    const one = async (sql) => (await fresh.prepare(sql).all()).results[0]
    assert.equal((await one('SELECT name FROM customers WHERE id = 990777')).name, CUSTOMER)
    assert.deepEqual(await one('SELECT count(*) AS lines, sum(total_usd) AS total FROM sale_items WHERE sale_id = 990800'), { lines: 3, total: 33.3 })
    assert.equal((await one('SELECT count(*) AS n FROM inventory_movements WHERE reference_id = 990800')).n, 3)
    assert.equal((await one("SELECT amount_paid_usd AS paid FROM sale_payment_events WHERE event_id = 'copy-pay-day'")).paid, 33.3)
    assert.equal((await one('SELECT sale_status AS s FROM sales WHERE id = 990004')).s, 'cancelled')
    assert.equal((await one('SELECT selling_price_usd AS p FROM products WHERE id = 991001')).p, 9.75)
    assert.equal((await one('SELECT total_refund_khr AS r FROM returns WHERE id = 990900')).r, 40400)
    assert.equal((await one('SELECT closing_counted_khr AS k FROM shift_sessions WHERE id = 990900')).k, 173200)
    assert.equal((await one("SELECT quantity AS q FROM stock_session_members WHERE operation_id = 'day-session'")).q, 6)
    assert.equal((await one('SELECT (SELECT count(*) FROM customers WHERE id = 990999) + (SELECT count(*) FROM fees WHERE id = 990002) AS n')).n, 0, 'the deleted rows stay deleted')
    assert.deepEqual(await one("SELECT hex(value) AS h, (SELECT CAST(value AS TEXT) FROM settings WHERE key='copy_int64') AS big FROM settings WHERE key='copy_nul'"), { h: '610062', big: '9223372036854775807' })
    assert.deepEqual(differing(asLeft, await contents(old, copiedTables)), [], 'the first D1 is as it was left')
    // A start is refused over a table the plan would leave behind: neither D1's own tables nor a copied database's are one.
    for (const db of [old, onTurso]) assert.deepEqual(loadDbCopy().tablesNotPlanned((await db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master').all()).results), [])
    console.log('PASS the way back carries the day: a customer, sales, payments, a cancellation, a price, a return, a shift, a stock session, an undo, deleted rows; the first D1 is unchanged')
  } finally {
    await mf.dispose()
    server.close()
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
