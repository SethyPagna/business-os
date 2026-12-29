'use strict'
// The speed Worker inside real workerd (Miniflare), once on D1 and once on the fake Turso, filled with the same made-up shop
// and asked by the same measuring script with small counts. It proves the Worker's gate, the sales, receipts and checks, and
// that the script's requests are accepted; it says nothing about speed.
// Run: node scripts/test-turso-speed-native.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { Miniflare, Log, LogLevel, Response: MiniflareResponse } = require('miniflare')
const { unstable_splitSqlQuery: split } = require('wrangler')
const { createFakeHranaServer } = require('./harness/fake_hrana_server.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { shopStatements } = require('./speed/shop.cjs')
const { measure, answerOf } = require('./speed/measure.cjs')

const ROOT = path.resolve(__dirname, '..')
const PASSWORD = 'made-up-speed-password'
const KEY = 'made-up-speed-key'
const TURSO = { url: 'libsql://fake-database-fake-org.turso.io', token: 'fake-hrana-token' }
const COUNTS = { ping: 3, sale: 3, stockIn: 1, tillSeconds: 4, salesPerTill: 2, search: 4, stockSession: 1, shiftClose: 2, dashboard: 1, report: 1 }
const BACKENDS = (process.env.SPEED_BACKENDS || 'd1,turso').split(',')

async function bundle() {
  const { build } = require('esbuild')
  const out = await build({ entryPoints: [path.join(ROOT, 'scripts/speed/entry.ts')], bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'], external: ['node:*', 'cloudflare:*'], logLevel: 'error',
    define: { __WORKER_BUILD_REVISION__: '"speed"', __WORKER_BUILD_HASH__: '"speed"', __WORKER_BUILT_AT__: '"2026-11-02T00:00:00Z"' } })
  return out.outputFiles[0].text
}

async function fillD1(db) {
  for (const file of fs.readdirSync(path.join(ROOT, 'migrations')).filter((name) => name.endsWith('.sql')).sort()) {
    const sqls = split(fs.readFileSync(path.join(ROOT, 'migrations', file), 'utf8')).filter((sql) => sql.trim())
    try { await db.batch(sqls.map((sql) => db.prepare(sql))) } catch {
      for (const sql of sqls) await db.prepare(sql).run().catch((error) => { throw new Error(`Migration ${file}: ${error.message}`) })
    }
  }
  await db.batch(shopStatements(PASSWORD).map((sql) => db.prepare(sql)))
}

async function main() {
  const script = await bundle()
  const results = {}
  for (const backend of BACKENDS) {
    const server = backend === 'turso' ? createFakeHranaServer({ token: TURSO.token }) : null
    if (server) {
      for (const sql of loadAll()) server.db.exec(sql)
      for (const sql of shopStatements(PASSWORD)) server.db.exec(sql)
    }
    const mf = new Miniflare({ modules: true, script, compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat'],
      d1Databases: { DB: `speed-${backend}`, IMPORT_DB: `speed-import-${backend}` }, kvNamespaces: ['CACHE'], r2Buckets: ['ASSETS'],
      durableObjects: { SYNC_UPLOADS: { className: 'SyncUploadSession', useSQLite: true }, BROADCAST_HUB: { className: 'BroadcastHub', useSQLite: true } },
      bindings: { PLAN_TIER: 'paid', SPEED_KEY: KEY, BUSINESS_OS_ORGANIZATION_SLUG: 'business-os', BUSINESS_OS_ORGANIZATION_NAME: 'Business OS',
        ...(server ? { DB_BACKEND: 'libsql', TURSO_DB_URL: TURSO.url, TURSO_AUTH_TOKEN: TURSO.token } : {}) },
      log: new Log(LogLevel.ERROR),
      outboundService: async (request) => {
        if (!server || !request.url.startsWith('https://fake-database-fake-org.turso.io/')) return new MiniflareResponse('External network refused', { status: 503 })
        const answer = await server.fetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers), body: await request.text() })
        return new MiniflareResponse(await answer.text(), { status: answer.status, headers: { 'content-type': 'application/json' } })
      } })
    try {
      if (!server) await fillD1(await mf.getD1Database('DB'))
      const host = 'speed.example.workers.dev'
      const origin = `https://admin.${host}`
      const send = async (method, url, { body, cookie, key = KEY } = {}) => answerOf(await mf.dispatchFetch(`https://${host}${url}`, {
        method, headers: { 'x-speed-key': key, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin, ...(cookie ? { cookie } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))

      for (const key of ['', 'wrong', `${KEY}x`]) assert.equal((await send('GET', '/api/organizations/bootstrap', { key })).status, 404, 'without the key there is nothing')
      assert.equal((await send('GET', '/__speed/totals', { key: 'wrong' })).status, 404)
      console.log(`PASS ${backend}: without the key every path answers 404`)

      const result = await measure({ send, origin, password: PASSWORD, backend, counts: COUNTS })
      results[backend] = result
      // A stock session saved while tills sell the same products may be refused as stale and has to be sent again: the
      // script lists it. Nothing else may be refused.
      for (const one of result.requests) {
        const { '409 stale_state': stale, ...others } = one.refused
        assert.deepEqual(one.label === 'stock session beside the tills' ? others : one.refused, {}, `${backend} ${one.label}`)
      }
      assert.equal(result.devices.known, 4)
      assert.equal(result.devices.unknownWaits, true, 'an unknown device waits')
      assert.equal(result.check.saved, 3 + result.tills.sold)
      assert.ok(result.tills.sold >= 4, 'each till sold')
      assert.deepEqual([result.check.lost, result.check.doubled, result.check.notAnswered, result.check.stockOff, result.check.productsApart], [0, 0, 0, [0, 0, 0], 0])
      if (server) {
        const trips = result.requests.find((one) => one.label === 'SELECT 1 (one trip)').trips.median
        assert.equal(trips, 1, 'SELECT 1 is one trip')
        assert.ok(result.requests.find((one) => one.label === 'sale, 3 lines').trips.median > 1)
      }
      console.log(`PASS ${backend}: every request answered, ${result.check.saved} sales there once, stock fits`)
    } finally {
      await mf.dispose()
      server?.close()
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
