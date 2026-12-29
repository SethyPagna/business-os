'use strict'
// The speed Worker inside real workerd (Miniflare) on the fake Turso, filled with the made-up shop and asked by the
// measuring script with small counts. It proves the Worker's gate, the sales, receipts and checks, and
// that the script's requests are accepted; it says nothing about speed.
// Run: node scripts/test-turso-speed-native.cjs
const assert = require('node:assert/strict')
const path = require('node:path')
const { Miniflare, Log, LogLevel, Response: MiniflareResponse } = require('miniflare')
const { createFakeHranaServer } = require('./harness/fake_hrana_server.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { shopStatements } = require('./speed/shop.cjs')
const { measure, started, answerOf } = require('./speed/measure.cjs')

const ROOT = path.resolve(__dirname, '..')
const PASSWORD = 'made-up-speed-password'
const KEY = 'made-up-speed-key'
const TURSO = { url: 'libsql://fake-database-fake-org.turso.io', token: 'fake-token' }
const COUNTS = { ping: 3, sale: 3, stockIn: 1, tillSeconds: 4, salesPerTill: 2, search: 4, stockSession: 1, shiftClose: 2, dashboard: 1, report: 1 }

async function bundle() {
  const { build } = require('esbuild')
  const out = await build({ entryPoints: [path.join(ROOT, 'scripts/speed/entry.ts')], bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'], external: ['node:*', 'cloudflare:*'], logLevel: 'error',
    define: { __WORKER_BUILD_REVISION__: '"speed"', __WORKER_BUILD_HASH__: '"speed"', __WORKER_BUILT_AT__: '"2026-11-02T00:00:00Z"' } })
  return out.outputFiles[0].text
}

async function main() {
  const server = createFakeHranaServer({ token: TURSO.token })
  // As scripts/speed/wrangler.speed.toml has it: no D1.
  const mf = new Miniflare({ modules: true, script: await bundle(), compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat'],
    kvNamespaces: ['CACHE'], r2Buckets: ['ASSETS'],
    durableObjects: { SYNC_UPLOADS: { className: 'SyncUploadSession', useSQLite: true }, BROADCAST_HUB: { className: 'BroadcastHub', useSQLite: true } },
    bindings: { PLAN_TIER: 'paid', SPEED_KEY: KEY, BUSINESS_OS_ORGANIZATION_SLUG: 'business-os', BUSINESS_OS_ORGANIZATION_NAME: 'Business OS',
      DB_BACKEND: 'libsql', TURSO_DB_URL: TURSO.url, TURSO_AUTH_TOKEN: TURSO.token },
    log: new Log(LogLevel.ERROR),
    outboundService: async (request) => {
      if (!request.url.startsWith('https://fake-database-fake-org.turso.io/')) return new MiniflareResponse('External network refused', { status: 503 })
      const answer = await server.fetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers), body: await request.text() })
      return new MiniflareResponse(await answer.text(), { status: answer.status, headers: { 'content-type': 'application/json' } })
    } })
  try {
    const host = 'speed.example.workers.dev'
    const origin = `https://admin.${host}`
    const send = async (method, url, { body, cookie, key = KEY } = {}) => answerOf(await mf.dispatchFetch(`https://${host}${url}`, {
      method, headers: { 'x-speed-key': key, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin, ...(cookie ? { cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
    // In the workflow's order: the Worker reaches the empty database first, then the shop is filled in.
    await started((key) => send('GET', '/__speed/ping', { key }), KEY, { tries: 1 })
    for (const key of ['', 'wrong', `${KEY}x`]) assert.equal((await send('GET', '/api/organizations/bootstrap', { key })).status, 404, 'without the key there is nothing')
    assert.equal((await send('GET', '/__speed/totals', { key: 'wrong' })).status, 404)
    console.log('PASS on the empty database: the Worker reaches it, and without the key every path answers 404')
    for (const sql of loadAll()) server.db.exec(sql)
    for (const sql of shopStatements(PASSWORD)) server.db.exec(sql)

    const result = await measure({ send, origin, password: PASSWORD, counts: COUNTS })
    // A stock session saved while tills sell the same products may be refused as stale and has to be sent again: the
    // script lists it. Nothing else may be refused.
    for (const one of result.requests) {
      const { '409 stale_state': stale, ...others } = one.refused
      assert.deepEqual(one.label === 'stock session beside the tills' ? others : one.refused, {}, one.label)
    }
    assert.equal(result.devices.known, 4)
    assert.equal(result.devices.unknownWaits, true, 'an unknown device waits')
    assert.equal(result.check.saved, 3 + result.tills.sold)
    assert.ok(result.tills.sold >= 4, 'each till sold')
    assert.deepEqual([result.check.lost, result.check.doubled, result.check.notAnswered, result.check.stockOff, result.check.productsApart], [0, 0, 0, [0, 0, 0], 0])
    const tripsOf = (label) => result.requests.find((one) => one.label === label).trips.median
    assert.equal(tripsOf('SELECT 1 (one trip)'), 1, 'SELECT 1 is one trip')
    assert.ok(tripsOf('sale, 3 lines') > 1)
    console.log(`PASS every request answered, ${result.check.saved} sales there once, stock fits`)
  } finally {
    await mf.dispose()
    server.close()
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
