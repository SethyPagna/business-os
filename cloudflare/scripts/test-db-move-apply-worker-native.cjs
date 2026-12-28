'use strict'
// The follower inside the real Worker on local D1: what an apply costs where no Node bridge is crossed per statement.
// The seeded database is opened twice, as the serving side and as its follower; sales go through the real route; each
// apply is one request. It holds the number of waits in a row for one sale (calls sent together are one wait), and shows
// what a sale takes when every call travels 25 ms. Beside it, once, the same sale applied from Node through the binding
// bridge. Ends by itself.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const esbuild = require('esbuild')
const { Miniflare, Log, LogLevel } = require('miniflare')
const { bootWorld, ORIGIN, ROOT } = require('./read-budget/world.cjs')
const { writeShapes } = require('./read-budget/writes.cjs')
const { ADMIN } = require('./read-budget/seed.cjs')
const { loadMove } = require('./harness/move_capture_load.cjs')

const SALES = 5
const SALE_BOUND_MS = 3000
const HARD_END_MS = 8 * 60_000
const SALE_WAITS = 6
const TRAVEL_MS = 25

const ENTRY = `
import app from './src/index'
export * from './src/index'
import { createD1Driver } from './src/lib/sql/d1Driver'
import { installCapture } from './src/lib/moveCapture'
import { setTriggerGates } from './src/lib/moveTriggers'
import { applyChanges } from './src/lib/moveApply'

const texts = new WeakMap<object, string>()
function nameOf(list: any[], side: string): string {
  const sql = list.map((one) => texts.get(one) || '').join(' ; ')
  if (sql.includes('apply_pass=1')) return 'write'
  if (sql.includes('pragma_table_info')) return 'schema'
  if (sql.includes('WITH n(')) return side === 'source' ? 'parents by key' : 'holders and parents'
  if (sql.includes('sqlite_sequence')) return side === 'source' ? 'the moment' : 'own rows and counters'
  if (sql.includes('_move_log')) return 'position check and log'
  if (sql.includes('_move_state')) return 'state'
  return 'rows'
}
/** Counts waits in a row: a call sent while another is still out costs no wait of its own. */
function driverOf(d1: any, side: string, trip: { calls: any[]; out: number; waits: number }, travel: number) {
  return createD1Driver({
    prepare: (sql: string) => ({ bind: (...args: any[]) => { const bound = d1.prepare(sql).bind(...args); texts.set(bound, sql); return bound } }),
    batch: async (list: any[]) => {
      if (trip.out++ === 0) trip.waits += 1
      const wait = trip.waits
      const at = Date.now()
      try {
        if (travel) await new Promise((resolve) => setTimeout(resolve, travel))
        return await d1.batch(list)
      } finally {
        trip.out -= 1
        trip.calls.push({ side, name: nameOf(list, side), statements: list.length, ms: Date.now() - at, wait })
      }
    },
  } as any)
}

export default {
  ...(app as any),
  async fetch(request: Request, env: any, ctx: any) {
    const url = new URL(request.url)
    if (!url.pathname.startsWith('/__move/')) return (app as any).fetch(request, env, ctx)
    const trip = { calls: [] as any[], out: 0, waits: 0 }
    const travel = Number(url.searchParams.get('travel') || 0)
    const source = driverOf(env.DB, 'source', trip, travel)
    const target = driverOf(env.DST, 'follower', trip, travel)
    const at = Date.now()
    if (url.pathname === '/__move/setup') {
      await installCapture(source, { phase: 'live', gen: 1 })
      await installCapture(target, { phase: 'follower', gen: 1 })
      await setTriggerGates(target, 'gated')
      return Response.json({ ms: Date.now() - at })
    }
    const result = await applyChanges(source, target, { untilMs: Date.now() + 120000, first: true })
    return Response.json({ ms: Date.now() - at, result, calls: trip.calls, waits: trip.waits })
  },
}
`

const lines = []
const opened = []
async function end(code) {
  setTimeout(() => process.exit(code), 30_000).unref()
  for (const close of opened.splice(0).reverse()) await close().catch(() => {})
  console.log(lines.join('\n'))
  // A cloud check keeps a green test's figures only in the run's summary.
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, ['```', ...lines, '```', ''].join('\n'))
  process.exit(code)
}
setTimeout(() => { lines.push('HARD END: not done in 8 minutes'); end(3) }, HARD_END_MS)

/** The real D1 driver over the bridge, with the time of preparing and of batch() apart. */
function bridged(core, db, meter) {
  return core.createD1Driver({
    prepare: (sql) => ({
      bind: (...args) => {
        const at = performance.now()
        const real = db.prepare(sql).bind(...args)
        meter.making += performance.now() - at
        return { real, all: () => real.all() }
      },
    }),
    batch: async (statements) => {
      const at = performance.now()
      const results = await db.batch(statements.map((one) => one.real))
      meter.batch += performance.now() - at
      meter.calls += 1
      meter.statements += statements.length
      return results
    },
  })
}

const all = async (db, sql) => (await db.prepare(sql).all()).results

async function main() {
  const core = await loadMove()
  const built = await esbuild.build({
    stdin: { contents: ENTRY, resolveDir: ROOT, loader: 'ts' }, bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'], external: ['node:*', 'cloudflare:*'], nodePaths: [path.join(ROOT, 'node_modules')], logLevel: 'error',
    define: { __WORKER_BUILD_REVISION__: '"readbudget"', __WORKER_BUILD_HASH__: '"readbudgethash"', __WORKER_BUILT_AT__: '"2026-11-02T00:00:00Z"' },
  })

  // The seeded database of the read-budget world, twice.
  const world = await bootWorld({ tier: 'paid', seedTier: 'free' })
  await world.mf.dispose()
  const persist = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'move-worker-'))
  fs.cpSync(world.persist, persist, { recursive: true })
  fs.rmSync(world.persist, { recursive: true, force: true })
  const dir = path.join(persist, 'd1', 'miniflare-D1DatabaseObject')
  const files = () => fs.readdirSync(dir).filter((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite')
  const size = (name) => fs.statSync(path.join(dir, name)).size
  const seeded = files().sort((a, b) => size(b) - size(a))[0]
  const before = new Set(files())
  const make = () => new Miniflare({
    workers: [{ name: 'w0', modules: true, script: built.outputFiles[0].text, compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat'],
      d1Databases: { DB: 'db-main', IMPORT_DB: 'db-import', DST: 'db-dst' }, r2Buckets: { ASSETS: 'r2-assets' }, kvNamespaces: { CACHE: 'kv-cache' },
      durableObjects: { BROADCAST_HUB: 'BroadcastHub', SYNC_UPLOADS: 'SyncUploadSession' }, serviceBindings: { STATIC_ASSETS: () => new Response('') },
      bindings: { PLAN_TIER: 'paid', BUSINESS_OS_LOCAL_DEV: '1', BUSINESS_OS_PUBLIC_URL: ORIGIN, BUSINESS_OS_ADMIN_URL: ORIGIN, BUSINESS_OS_ORGANIZATION_SLUG: 'budgetorg', BUSINESS_OS_ORGANIZATION_NAME: 'Budget Org' } }],
    log: new Log(LogLevel.ERROR),
    d1Persist: path.join(persist, 'd1'), kvPersist: path.join(persist, 'kv'), r2Persist: path.join(persist, 'r2'), cachePersist: path.join(persist, 'cache'), durableObjectsPersist: path.join(persist, 'do'),
  })
  let mf = make()
  opened.push(async () => { await mf.dispose(); fs.rmSync(persist, { recursive: true, force: true }) })
  await (await mf.getD1Database('DST')).prepare('SELECT 1').all()
  await mf.dispose()
  const follower = files().find((name) => !before.has(name))
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(path.join(dir, follower + suffix), { force: true })
    if (fs.existsSync(path.join(dir, seeded + suffix))) fs.copyFileSync(path.join(dir, seeded + suffix), path.join(dir, follower + suffix))
  }
  mf = make()
  const db = await mf.getD1Database('DB')
  const dst = await mf.getD1Database('DST')

  const ask = async (pathname) => {
    const response = await mf.dispatchFetch(ORIGIN + pathname)
    const text = await response.text()
    assert.equal(response.status, 200, `${pathname}: ${text.slice(0, 300)}`)
    return JSON.parse(text)
  }
  const applyInside = async (label, query = '') => {
    const done = await ask(`/__move/apply${query}`)
    assert.equal(done.result.stopped, undefined, `${label}: ${JSON.stringify(done.result.stopped)}`)
    assert.equal(done.result.whole, true, `${label}: ${JSON.stringify(done.result)}`)
    return done
  }
  const row = (label, done) => {
    const slowest = done.calls.reduce((worst, one) => (one.ms > worst.ms ? one : worst), done.calls[0])
    lines.push(`${label} | rows ${done.result.rows} | waits ${done.waits} | calls ${done.calls.length} | statements ${done.calls.reduce((n, one) => n + one.statements, 0)} | ${done.ms} ms inside the Worker | slowest ${slowest.ms} ms: ${slowest.side}, ${slowest.name}, ${slowest.statements} statements`)
  }

  const setup = await ask('/__move/setup')
  lines.push(`capture installed on both and the follower gated inside the Worker: ${setup.ms} ms`)
  await applyInside('first')

  const { orgId } = JSON.parse(fs.readFileSync(path.join(persist, 'org.json'), 'utf8'))
  let cookie = null
  const send = async (method, url, body) => {
    const response = await mf.dispatchFetch(ORIGIN + url, { method, headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin: ORIGIN, ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await response.text()
    let json = null
    try { json = JSON.parse(text) } catch { /* not JSON */ }
    return { status: response.status, text, json, setCookie: response.headers.get('set-cookie') }
  }
  const login = await send('POST', '/api/auth/login', { username: ADMIN.username, password: ADMIN.password, organizationId: orgId })
  assert.equal(login.status, 200, login.text.slice(0, 200))
  cookie = login.setCookie.split(';')[0]
  await applyInside('sign-in')

  const fake = { orgId, ctx: world.ctx, db, send, all: async (sql, ...values) => (await db.prepare(sql).bind(...values).all()).results }
  const shape = writeShapes().find((one) => one.id === 'w-sale-3-lines' && one.variant === 'base')
  const sell = async () => {
    const sale = await send('POST', '/api/sales', await shape.prepare(fake))
    assert.ok(sale.status < 300, `sale: ${sale.status} ${sale.text.slice(0, 200)}`)
  }
  const sales = []
  const waits = []
  for (let run = 1; run <= SALES; run += 1) {
    await sell()
    const done = await applyInside(`sale ${run}`)
    sales.push(done.ms)
    row(`sale of 3 lines, ${run}`, done)
    waits.push(done.waits)
  }
  const middle = [...sales].sort((a, b) => a - b)[Math.floor(SALES / 2)]
  lines.push(`sale of 3 lines inside the Worker: middle ${middle} ms, worst ${Math.max(...sales)} ms`)

  await sell()
  const far = await applyInside('a sale, calls travelling', `?travel=${TRAVEL_MS}`)
  waits.push(far.waits)
  const inOrder = [...far.calls].sort((a, b) => a.wait - b.wait).map((one) => `${one.wait} ${one.side}: ${one.name} (${one.statements})`)
  lines.push(`a sale with ${TRAVEL_MS} ms on every call: ${far.ms} ms, ${far.waits} waits, ${far.calls.length} calls: ${inOrder.join(' | ')}`)

  await sell()
  const meter = { calls: 0, statements: 0, batch: 0, making: 0 }
  const started = performance.now()
  const through = await core.applyChanges(bridged(core, db, meter), bridged(core, dst, meter), { untilMs: Date.now() + 120_000, first: true })
  const total = performance.now() - started
  assert.equal(through.stopped, undefined, JSON.stringify(through.stopped))
  lines.push(`the same sale through the bridge | rows ${through.rows} | calls ${meter.calls} | statements ${meter.statements} | ${total.toFixed(0)} ms = batch() ${meter.batch.toFixed(0)} + prepare and bind ${meter.making.toFixed(0)} + rest ${(total - meter.batch - meter.making).toFixed(0)}`)

  const permit = db.prepare("INSERT OR REPLACE INTO system_flags(key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')")
  await db.batch([permit, db.prepare('UPDATE products SET low_stock_threshold = 7 WHERE id = (SELECT min(id) FROM products)'), db.prepare("DELETE FROM system_flags WHERE key = 'stock_transaction_permit'")])
  row('one product', await applyInside('one product'))
  for (const count of [50, 500]) {
    await db.prepare(`INSERT INTO categories(name) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count}) SELECT 'worker-${count}-' || i FROM n`).run()
    row(`${count} rows`, await applyInside(`${count} rows`))
  }

  // Both sides hold the same rows.
  const master = await all(db, 'SELECT type, name, tbl_name, sql FROM sqlite_master')
  const tables = core.planSchema(master).tables.filter((table) => !table.virtual && table.name !== 'quota_usage' && !table.name.startsWith('_')).map((table) => table.name)
  for (const table of tables) {
    const where = core.NOT_COPIED_ROWS[table] ? ` AND (${core.NOT_COPIED_ROWS[table]})` : ''
    const read = async (from) => {
      const hash = createHash('sha1')
      for (let after = -Number.MAX_SAFE_INTEGER; ;) {
        const page = await all(from, `SELECT rowid AS _rid, * FROM "${table}" WHERE rowid > ${after}${where} ORDER BY rowid LIMIT 2000`)
        for (const one of page) hash.update(JSON.stringify(one))
        if (page.length < 2000) return hash.digest('hex')
        after = page.at(-1)._rid
      }
    }
    assert.equal(await read(dst), await read(db), `${table} differs between the sides`)
  }
  lines.push(`PASS both sides equal over ${tables.length} tables`)
  assert.ok(middle < SALE_BOUND_MS, `a sale takes ${middle} ms inside the Worker`)
  assert.ok(Math.max(...waits) <= SALE_WAITS, `waits in a row for a sale: ${waits.join(', ')}`)
  assert.fail('a run for the figures')
}

main().then(() => end(0), (error) => { lines.push(String(error && error.message).split('\n')[0]); return end(1) })
