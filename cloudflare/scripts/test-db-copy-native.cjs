'use strict'
// The database copy inside real workerd (Miniflare, in memory): D1 to the fake Turso, then back into a fresh D1.
// The bundled copy tool runs in the Worker with real D1 bindings; its Turso requests leave through the outbound service to the
// fake Hrana server in this process. What only workerd and real D1 can show: node:crypto and the libSQL driver in the
// Worker, the PRAGMAs the verifier reads, `defer_foreign_keys` inside a batch, writing sqlite_sequence, rebuilding search
// indexes, int64 and NUL values through the binding, and the rows D1 bills for the copy.
// COPY_SEED=read-budget seeds the production-scale read-budget catalogue instead of the small one (minutes; for measuring).
// Run: node scripts/test-db-copy-native.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { Miniflare, Log, LogLevel, Response: MiniflareResponse } = require('miniflare')
const { unstable_splitSqlQuery: split } = require('wrangler')
const { createFakeHranaServer } = require('./harness/fake_hrana_server.cjs')
const { ROOT } = require('./harness/db_copy_load.cjs')
const { TOKEN, TURSO_URL, SEARCH_TERMS, KHMER } = require('./harness/db_copy_world.cjs')

const LARGE = process.env.COPY_SEED === 'read-budget'

// D1 is metered inside the Worker, where its row counts arrive: every row D1 says it read for the copy.
const WORKER = `
import { copyEnds, createCopyJob, runCopyStep, readCopyJob } from './src/lib/dbCopy'
export default {
  async fetch(request, env) {
    const { action, direction, jobId, searchTerms, budget } = await request.json()
    const meter = { rowsRead: 0, calls: 0 }
    const wrap = (statement) => ({
      raw: statement,
      bind: (...values) => wrap(statement.bind(...values)),
      all: async () => { const result = await statement.all(); meter.rowsRead += result.meta.rows_read ?? 0; meter.calls += 1; return result },
    })
    const metered = { prepare: (sql) => wrap(env.DB.prepare(sql)), batch: (statements) => env.DB.batch(statements.map((one) => one.raw)) }
    const ends = copyEnds(direction === 'to-turso' ? { ...env, DB: metered } : { ...env, DB_BACKEND: 'libsql', DB_COPY_TARGET: env.FRESH }, direction)
    try {
      if (action === 'create') return Response.json({ job: await createCopyJob(ends, { jobId, searchTerms }) })
      if (action === 'job') return Response.json({ job: (await readCopyJob(ends.target, jobId)).job })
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

async function seed(db) {
  if (LARGE) {
    const { seedSql } = require('./read-budget/seed.cjs')
    await db.prepare("INSERT OR IGNORE INTO organizations(id, name, slug, public_id) VALUES (1, 'Budget Org', 'budgetorg', 'budget-public')").run()
    for (const sql of seedSql({ variant: 'base' })) await db.prepare(sql).run().catch((error) => { throw new Error(`seed: ${sql.slice(0, 120)}: ${error.message}`) })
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
  ])
}

const lock = (db, jobId) => permitted(db, [db.prepare("INSERT INTO system_flags(key, value) VALUES ('maintenance', ?)").bind(JSON.stringify({ mode: 'database-move', jobId, token: 't' }))])

async function deferredForeignKeys(db) {
  await db.batch([db.prepare('CREATE TABLE fk_parent(id INTEGER PRIMARY KEY)'), db.prepare('CREATE TABLE fk_child(p INTEGER REFERENCES fk_parent(id))')])
  const childFirst = () => [db.prepare('INSERT INTO fk_child VALUES (1)'), db.prepare('INSERT INTO fk_parent VALUES (1)')]
  await assert.rejects(db.batch(childFirst()), /FOREIGN KEY/, 'control: D1 refuses a child before its parent')
  await db.batch([db.prepare('PRAGMA defer_foreign_keys = ON'), ...childFirst()])
  await db.batch([db.prepare('DROP TABLE fk_child'), db.prepare('DROP TABLE fk_parent')])
  console.log('PASS workerd D1 takes defer_foreign_keys inside a batch')
}

async function run(mf, direction, jobId) {
  const ask = async (body) => {
    const response = await mf.dispatchFetch('http://copy.test/', { method: 'POST', body: JSON.stringify({ direction, jobId, ...body }) })
    const answer = await response.json()
    assert.equal(response.status, 200, `${direction} ${body.action}: ${answer.error}`)
    return answer
  }
  await ask({ action: 'create', searchTerms: SEARCH_TERMS })
  const started = Date.now()
  const total = { rowsRead: 0, calls: 0 }
  let outcome = 'more'
  let steps = 0
  while (outcome === 'more') {
    const answer = await ask({ action: 'step', budget: 500 })
    outcome = answer.outcome
    total.rowsRead += answer.meter.rowsRead
    total.calls += answer.meter.calls
    steps += 1
    assert.ok(steps < 2000, 'the job never finished')
  }
  const { job } = await ask({ action: 'job' })
  assert.equal(outcome, 'verified', `${direction}: ${JSON.stringify(job.failure)}`)
  console.log(`PASS ${direction}: verified in ${steps} steps, ${Math.round((Date.now() - started) / 1000)} s; warnings ${JSON.stringify(job.warnings)}`)
  return { job, total }
}

async function main() {
  const server = createFakeHranaServer({ token: TOKEN })
  const mf = new Miniflare({ modules: true, script: await bundle(), compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat'],
    d1Databases: { DB: 'copy-old', FRESH: 'copy-fresh' }, bindings: { TURSO_DB_URL: TURSO_URL, TURSO_AUTH_TOKEN: TOKEN }, log: new Log(LogLevel.ERROR),
    outboundService: async (request) => {
      if (!request.url.startsWith('https://fake-database-fake-org.turso.io/')) return new MiniflareResponse('External network refused', { status: 503 })
      const answer = await server.fetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers), body: await request.text() })
      return new MiniflareResponse(await answer.text(), { status: answer.status, headers: { 'content-type': 'application/json' } })
    } })
  try {
    const old = await mf.getD1Database('DB')
    const fresh = await mf.getD1Database('FRESH')
    await deferredForeignKeys(fresh)
    const setup = Date.now()
    await migrate(old)
    await seed(old)
    await lock(old, 'native-job-1')
    console.log(`  old database migrated and seeded in ${Math.round((Date.now() - setup) / 1000)} s`)

    const { job: forward, total } = await run(mf, 'to-turso', 'native-job-1')
    const read = Object.entries(forward.tables).filter(([, t]) => t.cls === 'copy' && t.rows > 0).sort((a, b) => b[1].rows - a[1].rows)
    const rows = read.reduce((sum, [, t]) => sum + t.rows, 0)
    const pageReads = read.reduce((sum, [, t]) => sum + t.rowsRead, 0)
    console.log(`rows copied ${rows}; rows D1 billed for the table pages ${pageReads}; for everything the job asked ${total.rowsRead} in ${total.calls} calls`)
    console.log('table: rows / rows read')
    for (const [name, t] of read.slice(0, LARGE ? 40 : 8)) console.log(`  ${name}: ${t.rows} / ${t.rowsRead}`)
    // The copy reads a row twice (its size, which bounds the answer, then its values); the check reads its values once.
    for (const [name, t] of read) assert.ok(t.rowsRead <= 3 * t.rows,`${name}: ${t.rowsRead} rows read for ${t.rows} rows`)
    assert.equal(server.db.prepare("SELECT CAST(value AS TEXT) AS v FROM settings WHERE key='copy_int64'").get().v, '9223372036854775807')
    assert.equal(server.db.prepare("SELECT hex(value) AS h FROM settings WHERE key='copy_nul'").get().h, '610062')

    // The way back, into the real D1 that enforces foreign keys.
    server.db.exec("INSERT OR REPLACE INTO system_flags(key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')")
    server.db.prepare("UPDATE system_flags SET value = ? WHERE key = 'maintenance'").run(JSON.stringify({ mode: 'database-move', jobId: 'native-job-2', token: 't' }))
    server.db.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'")
    const { job: back } = await run(mf, 'to-d1', 'native-job-2')
    const differs = forward.order.filter((name) => forward.tables[name].hash !== back.tables[name].hash)
    assert.deepEqual(differs, ['system_flags'], 'only the lock row differs between what left D1 and what came back')
    const nul = (await fresh.prepare("SELECT hex(value) AS h, (SELECT CAST(value AS TEXT) FROM settings WHERE key='copy_int64') AS big FROM settings WHERE key='copy_nul'").all()).results[0]
    assert.deepEqual(nul, { h: '610062', big: '9223372036854775807' })
    console.log('PASS the fresh D1 holds what the first one held')
  } finally {
    await mf.dispose()
    server.close()
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
