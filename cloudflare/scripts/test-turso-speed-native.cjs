'use strict'
// The three speed Workers inside real workerd (Miniflare): one on the fake Turso, filled with the made-up shop, one on an empty
// local D1 that gets the shop by the app's own way back, and one on the fake Turso with the app's Free settings. The measuring
// script asks them with small counts. It proves the Workers' gate, the way to D1, the sales, receipts and checks of every side,
// what is kept of each trip and the two probes; it says nothing about speed, and workerd here holds nobody to the Free limits.
// Run: node scripts/test-turso-speed-native.cjs
const assert = require('node:assert/strict')
const path = require('node:path')
const { Miniflare, Log, LogLevel, Response: MiniflareResponse, WebSocketPair } = require('miniflare')
const { createFakeHranaServer } = require('./harness/fake_hrana_server.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { shopStatements, products } = require('./speed/shop.cjs')
const { measure, copyToD1, copyResult, started, answerOf } = require('./speed/measure.cjs')

const ROOT = path.resolve(__dirname, '..')
const PASSWORD = 'made-up-speed-password'
const KEY = 'made-up-speed-key'
const TURSO = { url: 'libsql://fake-database-fake-org.turso.io', token: 'fake-token' }
const COUNTS = { ping: 2, chain: 1, sale: 4, rounds: 2, search: 4, stockIn: 1, afterStockIn: 1, rests: 2, freeSale: 2, freeSearch: 2, freeStockIn: 1, freePage: 1, probe: 4 }

/** Turso's protocol over WebSocket, as far as the probe speaks it. */
function socketAnswer() {
  const { 0: client, 1: server } = new WebSocketPair()
  server.accept()
  server.addEventListener('message', (event) => {
    const asked = JSON.parse(event.data)
    if (asked.type === 'hello') return server.send(JSON.stringify({ type: asked.jwt === TURSO.token ? 'hello_ok' : 'hello_error' }))
    server.send(JSON.stringify({ type: 'response_ok', request_id: asked.request_id, response: { type: asked.request.type } }))
  })
  return new MiniflareResponse(null, { status: 101, webSocket: client })
}

async function bundle() {
  const { build } = require('esbuild')
  const out = await build({ entryPoints: [path.join(ROOT, 'scripts/speed/entry.ts')], bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022',
    conditions: ['workerd', 'worker', 'browser'], external: ['node:*', 'cloudflare:*'], logLevel: 'error',
    define: { __WORKER_BUILD_REVISION__: '"speed"', __WORKER_BUILD_HASH__: '"speed"', __WORKER_BUILT_AT__: '"2026-11-02T00:00:00Z"' } })
  return out.outputFiles[0].text
}

async function main() {
  const server = createFakeHranaServer({ token: TURSO.token })
  let toTurso = 0
  let fromD1Side = 0
  const outbound = (count) => async (request) => {
    if (!request.url.startsWith('https://fake-database-fake-org.turso.io/')) return request.url.endsWith('/cdn-cgi/trace') ? new MiniflareResponse('fl=1\ncolo=SIN\n') : new MiniflareResponse('External network refused', { status: 503 })
    count()
    if (request.headers.get('upgrade') === 'websocket') return socketAnswer()
    const answer = await server.fetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers), body: await request.text() })
    return new MiniflareResponse(await answer.text(), { status: answer.status, headers: { 'content-type': 'application/json' } })
  }
  const script = await bundle()
  const common = { modules: true, script, compatibilityDate: '2026-07-01', compatibilityFlags: ['nodejs_compat'], kvNamespaces: ['CACHE'], r2Buckets: ['ASSETS'],
    durableObjects: { SYNC_UPLOADS: { className: 'SyncUploadSession', useSQLite: true }, BROADCAST_HUB: { className: 'BroadcastHub', useSQLite: true } } }
  const bindings = { PLAN_TIER: 'paid', SPEED_KEY: KEY, BUSINESS_OS_ORGANIZATION_SLUG: 'business-os', BUSINESS_OS_ORGANIZATION_NAME: 'Business OS' }
  // As scripts/speed/deploy.cjs publishes them: the D1 is the target of the first one's copy and the database of the second.
  // `refused` is not published: its own D1 gets a shop that a D1 does not take.
  const mf = new Miniflare({ log: new Log(LogLevel.ERROR), workers: [
    { name: 'refused', routes: ['refused.example.workers.dev/*'], ...common, d1Databases: { DB_COPY_TARGET: 'refused-d1' }, bindings: { ...bindings, DB_BACKEND: 'libsql', TURSO_DB_URL: TURSO.url, TURSO_AUTH_TOKEN: TURSO.token }, outboundService: outbound(() => { toTurso += 1 }) },
    { name: 'turso', routes: ['turso.example.workers.dev/*'], ...common, d1Databases: { DB_COPY_TARGET: 'speed-d1' }, bindings: { ...bindings, DB_BACKEND: 'libsql', TURSO_DB_URL: TURSO.url, TURSO_AUTH_TOKEN: TURSO.token }, outboundService: outbound(() => { toTurso += 1 }) },
    { name: 'd1', routes: ['d1.example.workers.dev/*'], ...common, d1Databases: { DB: 'speed-d1' }, bindings, outboundService: outbound(() => { fromD1Side += 1 }) },
    { name: 'free', routes: ['free.example.workers.dev/*'], ...common, bindings: { ...bindings, PLAN_TIER: 'free', DB_BACKEND: 'libsql', TURSO_DB_URL: TURSO.url, TURSO_AUTH_TOKEN: TURSO.token }, outboundService: outbound(() => { toTurso += 1 }) },
  ] })
  try {
    const side = (name, worker) => {
      const host = `${worker}.example.workers.dev`
      const origin = `https://admin.${host}`
      const send = async (method, url, { body, cookie, key = KEY } = {}) => answerOf(await mf.dispatchFetch(`https://${host}${url}`, {
        method, headers: { 'x-speed-key': key, 'x-speed-trips': 'yes', 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin, ...(cookie ? { cookie } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
      return { name, origin, send }
    }
    const sides = [side('Turso', 'turso'), side('D1', 'd1')]
    const free = side('Turso, Free limits', 'free')
    // In the workflow's order: both Workers reach their empty databases first, then the shop is filled in.
    for (const { send } of [...sides, free]) {
      await started((key) => send('GET', '/__speed/ping', { key }), KEY, { tries: 1 })
      for (const key of ['', 'wrong', `${KEY}x`]) assert.equal((await send('GET', '/api/organizations/bootstrap', { key })).status, 404, 'without the key there is nothing')
      for (const url of ['/__speed/totals', '/__speed/copy/create']) assert.equal((await send('POST', url, { key: 'wrong' })).status, 404)
    }
    console.log('PASS on the empty databases: each Worker reaches its own, and without the key every path answers 404')
    for (const sql of loadAll()) server.db.exec(sql)
    for (const sql of shopStatements(PASSWORD)) server.db.exec(sql)

    assert.notEqual((await sides[1].send('POST', '/__speed/copy/create')).status, 200, 'the Worker on D1 knows no Turso and copies nothing')
    await assert.rejects(copyToD1(sides[0].send, { readCap: 0 }), /its row cap is reached/)
    // A D1 takes at most five SELECTs in one; the app has no code of its own for that refusal.
    server.db.exec(`CREATE VIEW six_in_one AS ${Array.from({ length: 6 }, (_, i) => `SELECT ${i} AS n`).join(' UNION ALL ')}`)
    const { failed, read } = await copyResult(side('Turso', 'refused').send)
    assert.match(failed, /^the copy to D1 ended as failed: unknown, phase \w+, table [\w ]+, page \d+\. D1 said: .*too many terms in compound SELECT.*; at: /)
    assert.ok(read > 0, 'the rows of a copy that failed count too')
    assert.equal(server.db.prepare("SELECT count(*) AS n FROM system_flags WHERE key = 'maintenance'").get().n, 0, 'the shop on Turso sells again')
    server.db.exec('DROP VIEW six_in_one')
    console.log('PASS a copy that fails says what the database said and leaves the shop open')

    const job = await copyToD1(sides[0].send)
    assert.ok(job.figures.length > 100 && job.figures.every((figure) => figure.same))
    assert.equal(job.tables.find((table) => table.name === 'products').rows, products().length)
    assert.ok(job.rows.read > 0, 'the rows of the copy count against the cap')
    console.log('PASS the shop is on the D1 by the way back, every figure equal')

    const beforeTurso = toTurso
    const result = await measure({ sides, free, password: PASSWORD, counts: COUNTS, restMs: 0 })
    assert.equal(fromD1Side, 0, 'the Worker on D1 never asks Turso')
    for (const name of ['Turso', 'D1']) {
      const mine = result.records.filter((one) => one.side === name)
      const of = (label) => mine.filter((one) => one.label === label)
      assert.deepEqual(mine.filter((one) => !one.ok).map((one) => `${one.label} ${one.code}`), [], `${name}: nothing is refused`)
      for (const [label, n] of [['one trip', 2], ['sale, 3 lines', 4], ['sale, four tills at once', 8], ['till search', 4], ['Fast Stock In, 24 lines', 1], ['sale right after a Fast Stock In', 1], ['sale, first request after a rest', 1], ['first trip after a rest', 1]]) assert.equal(of(label).length, n, `${name}: ${label}`)
      const check = result.checks[name]
      assert.equal(check.saved, 4 + 8 + 1 + 2)
      assert.deepEqual([check.lost, check.doubled, check.notAnswered, check.stockOff, check.productsApart, check.refusals], [0, 0, 0, [0, 0, 0], 0, {}], name)
      assert.ok(of('one trip').every((one) => one.trips === 1 && one.trace.length === 1 && one.trace[0][3] === 1 && one.trace[0][4] === 'SELECT 1 AS one'), `${name}: SELECT 1 is one trip of one statement`)
      assert.equal(of('ten trips in one request')[0].trace.length, 10)
      for (const one of mine.filter((record) => record.label !== 'setup')) {
        assert.equal(one.trace.length, one.trips, `${name}: every trip of ${one.label} is kept`)
        assert.ok(one.copy.id && one.copy.request >= 1)
        assert.ok(one.trace.every((trip) => trip.length === 7 && trip[4].length <= 110))
      }
      const saving = of('sale, 3 lines')[0].trace.filter((trip) => trip[6] > 20)
      assert.equal(saving.length, 1, `${name}: a sale is saved in one trip`)
      assert.ok(mine.some((one) => one.place === 'SIN'), `${name}: the place of the Worker is known`)
    }
    const onFree = result.records.filter((one) => one.side === free.name)
    assert.deepEqual(onFree.filter((one) => !one.ok).map((one) => `${one.label} ${one.code}`), [], 'nothing is refused by the app itself on its Free settings')
    for (const label of ['sign-in', 'sale, 3 lines', 'till search', 'dashboard, today', 'dashboard, 365 days', 'sales list, 30 days', 'report by product, 365 days', 'bell', 'shift close']) assert.ok(onFree.some((one) => one.label === label), label)
    const freeCheck = result.checks[free.name]
    assert.deepEqual([freeCheck.saved, freeCheck.lost, freeCheck.doubled, freeCheck.notAnswered, freeCheck.stockOff, freeCheck.productsApart, freeCheck.refusals], [2, 0, 0, 0, [0, 0, 0], 0, {}])
    assert.equal(result.checks.Turso.stockIns[0].requests, 1)
    assert.ok(freeCheck.stockIns[0].requests >= 12 && freeCheck.stockIns[0].left === 0, 'the Free settings save 24 lines in many requests, all of them')
    for (const way of ['http', 'socket']) assert.deepEqual([result.probes[way].asked, result.probes[way].ms.length, result.probes[way].stopped], [4, 4, null], way)
    console.log(`PASS with the app's Free settings: 24 lines in ${freeCheck.stockIns[0].requests} requests, most trips of a request ${Math.max(...onFree.map((one) => one.trips))}`)
    const turso = result.records.filter((one) => one.side === 'Turso')
    assert.equal(turso.find((one) => one.label === 'three questions in one trip').trace[0][3], 3)
    assert.ok(turso.reduce((sum, one) => sum + one.trips, 0) <= toTurso - beforeTurso, 'no trip is counted that was not made')
    console.log(`PASS both sides sold ${result.checks.D1.saved} times, every sale is there once, stock fits`)
  } finally {
    await mf.dispose()
    server.close()
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
