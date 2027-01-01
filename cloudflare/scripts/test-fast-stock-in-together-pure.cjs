// Fast stock-in: on Turso, neighbouring lines that cannot touch each other run at the same time and their writes share trips
// (routes/stockInCommit.ts, lib/sql/coalesce.ts). This compares that with the one-after-the-other way of commit 842827b90 on the
// same made-up shop, over the real Worker (scripts/harness/db_backend_world.cjs), on the D1 double and on the Turso stand-in.
// Run: node scripts/test-fast-stock-in-together-pure.cjs   (MEASURE=1 also prints trips for 1, 3 and 24 lines)
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { createFakeHranaServer } = require('./harness/fake_hrana_server.cjs')
const { bootBackendWorld, ROOT } = require('./harness/db_backend_world.cjs')

const ROUTE = 'routes/stockInCommit.ts'
const OLD_COMMIT = '842827b90'
const atCommit = (rel) => execFileSync('git', ['-C', ROOT, 'show', `${OLD_COMMIT}:cloudflare/src/${rel}`], { encoding: 'utf8', maxBuffer: 1 << 24 })
function oldRoute() {
  try { return { [ROUTE]: atCommit(ROUTE) } }
  catch {
    // A shallow checkout has no old commit: the same route with no trips hook takes the same one-after-the-other path.
    console.log(`  (commit ${OLD_COMMIT} is not here: the old way is the new route with its hook turned off)`)
    const text = fs.readFileSync(path.join(ROOT, 'src', ROUTE), 'utf8').replace(/\r\n/g, '\n')
    assert.ok(text.includes("Symbol.for('business-os.write-trips.v1')"))
    return { [ROUTE]: text.replace("Symbol.for('business-os.write-trips.v1')", "Symbol.for('off')") }
  }
}
const sources = process.env.MUTANT ? JSON.parse(fs.readFileSync(process.env.MUTANT, 'utf8')) : {}

const URL_COMMIT = '/api/inventory/fast-stock-in/commit'
const adjust = (pid, id, over = {}) => ({ key: id, wire: 'adjust', body: { productId: pid, branchId: 1, quantity: 2, type: 'add', reason: 'Stock in', unitCostUsd: 2, supplierName: 'Supplier 3', client_request_id: `fsi-${id}-0000`, ...over } })
const receive = (pid, id, over = {}) => ({ key: id, wire: 'receive', body: { product_id: pid, branch_id: 1, quantity: 3, unit_cost_usd: 2.5, supplier_name: 'Supplier 4', client_request_id: `fsi-${id}-0000`, ...over } })

async function products(world, count, skip = 0) {
  return (await world.all('SELECT id FROM products WHERE is_active=1 AND id>=1000 ORDER BY id LIMIT ? OFFSET ?', count, 100 + skip)).map((row) => row.id)
}

/** Every kind of line, joinable and not, with refusals in the middle. */
async function mixedSession(world) {
  const p = await products(world, 20)
  const closed = (await world.all('SELECT id FROM products WHERE is_active=0 ORDER BY id LIMIT 1'))[0].id
  return [
    adjust(p[0], 'a'), receive(p[1], 'b'), adjust(p[2], 'c', { sellingPriceUsd: 44 }), receive(p[3], 'd', { free_quantity: 1 }),
    adjust(p[4], 'e', { supplierName: undefined }), receive(p[5], 'f', { branch_id: 2 }), adjust(closed, 'g'), receive(p[6], 'h', { expiry_date: '2030-01-01' }),
    adjust(p[0], 'i'), receive(p[7], 'j'),
    adjust(p[8], 'k', { type: 'remove', quantity: 1, stock_reason: 'Correction', reason: 'Counted again', unitCostUsd: undefined, supplierName: undefined }),
    adjust(p[9], 'l'), receive(p[10], 'm'),
    adjust(p[11], 'n', { type: 'set', quantity: 40, stock_reason: 'Correction', reason: 'Counted' }),
    receive(p[12], 'o'), adjust(p[13], 'q', { conditionTag: 'damaged' }), adjust(p[14], 'r'),
    receive(p[15], 's', { supplier_name: '' }), adjust(p[16], 't', { freeQuantity: 2 }), receive(p[17], 'u', { selling_price_usd: 33 }),
  ]
}

const TIME = /\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?/g
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
// Tokens the database itself draws with randomblob (the data epoch, the list stamps).
const RANDOM = /(?<![0-9a-f])(?:[0-9a-f]{32}|[0-9a-f]{16})(?![0-9a-f])/g
// Nobody reads or shows a receipt's own id (it is found by actor and request id), and each upsert spends one, so the numbers
// depend on which line's upsert ran first. The rows and their order are still compared.
const WITHOUT_ID = new Set(['stock_mutation_receipts'])
// Sign-in rows hold the last-seen clock; cache versions are made from the clock and a random number.
const NOT_COMPARED = new Set(['user_sessions', 'cache_versions'])

function dump(data) {
  const out = {}
  for (const { name } of data.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    if (NOT_COMPARED.has(name)) continue
    let rows
    try { rows = data.prepare(`SELECT rowid AS "#", * FROM "${name}" ORDER BY rowid`).all() } catch { rows = data.prepare(`SELECT * FROM "${name}"`).all() }
    if (WITHOUT_ID.has(name)) rows = rows.map(({ '#': rowid, id, ...row }) => row)
    out[name] = rows.map((row) => JSON.stringify(row).replace(TIME, 'T').replace(UUID, 'U').replace(RANDOM, 'R'))
  }
  return out
}

const changes = (data) => Number(data.prepare('SELECT total_changes() AS n').get().n)
const beginsIn = (bodies) => bodies.flatMap((body) => body.requests).flatMap((request) => (request.batch ? request.batch.steps : [])).filter((step) => /^BEGIN/.test(step.stmt.sql)).length

async function boot(backend, extra = {}, env = {}) {
  const world = await bootBackendWorld({ backend, sources: { ...sources, ...extra }, env })
  await world.send('GET', '/api/inventory/reasons')
  return world
}

async function session(backend, extra, linesOf, env) {
  const world = await boot(backend, extra, env)
  try {
    const lines = await linesOf(world)
    const before = { pipelines: world.server.stats.pipelines, bodies: world.server.stats.bodies.length, log: world.log.length, changes: changes(world.data) }
    const answer = await world.send('POST', URL_COMMIT, { lines })
    assert.equal(answer.status, 200, answer.text.slice(0, 300))
    return {
      results: answer.json.results,
      errors: world.errors,
      trips: world.server.stats.pipelines - before.pipelines,
      transactions: beginsIn(world.server.stats.bodies.slice(before.bodies)),
      calls: world.log.length - before.log,
      sql: world.log.slice(before.log).map((entry) => (entry.sql ?? entry.statements.map((s) => s.sql).join(';'))),
      written: changes(world.data) - before.changes,
      tables: dump(world.data),
    }
  } finally {
    world.close()
  }
}

async function sameAsBefore(backend, linesOf, env) {
  const old = await session(backend, oldRoute(), linesOf, env)
  const now = await session(backend, {}, linesOf, env)
  assert.deepEqual(now.results, old.results, `${backend}: every line's answer, in the order of the lines`)
  assert.deepEqual(Object.keys(now.tables), Object.keys(old.tables))
  for (const table of Object.keys(old.tables)) assert.deepEqual(now.tables[table], old.tables[table], `${backend}: table ${table}`)
  assert.equal(now.written, old.written, `${backend}: rows written`)
  assert.deepEqual(now.errors, old.errors)
  return { old, now }
}

async function comparison() {
  for (const backend of ['d1', 'turso']) {
    const { old, now } = await sameAsBefore(backend, mixedSession)
    const saved = old.results.filter((r) => r.ok).length
    assert.ok(saved >= 14 && old.results.length - saved >= 3, `the session saves and refuses: ${saved} of ${old.results.length} ${JSON.stringify(old.results.filter((r) => !r.ok))}`)
    if (backend === 'd1') assert.deepEqual(now.sql, old.sql, 'D1 is asked the same, in the same order')
    else assert.ok(now.trips < old.trips / 2, `trips ${old.trips} -> ${now.trips}`)
    console.log(`  ${backend}: ${saved}/${old.results.length} saved, trips ${old.trips} -> ${now.trips}, rows written ${now.written}`)
  }
}

/** The work a line leaves after its answer (waitUntil) ends before the next line or group starts. The route alone, kernels stubbed. */
async function settledBetweenGroups() {
  const events = []
  const kernel = async (c, body) => {
    const id = body.product_id ?? body.productId
    events.push(`start ${id}`)
    c.executionCtx.waitUntil(new Promise((resolve) => setTimeout(() => { events.push(`done ${id}`); resolve() }, 20)))
    return new Response('{"success":true}')
  }
  class Hono { use() {} post() {} }
  const stubs = {
    hono: { Hono }, './inventory': { runAdjustAction: kernel }, './batches': { runReceiveBatchAction: kernel },
    '../lib/permissions': { hasPermission: () => true, isActionBlocked: () => false },
    '../lib/planTier': { getPlanLimits: () => ({ stockInLinesPerRequest: 24, stockInLinesPerRequestByCalls: 24 }) },
    '../lib/cache': { oneBump: (env, run) => run() },
    '../durable-objects/broadcastHub': { broadcast: async () => {} },
  }
  const mod = { exports: {} }
  const text = sources[ROUTE] ?? fs.readFileSync(path.join(ROOT, 'src', ROUTE), 'utf8')
  const js = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  new Function('require', 'module', 'exports', js)((id) => stubs[id] ?? {}, mod, mod.exports)
  const hook = Symbol.for('business-os.write-trips.v1')
  const real = globalThis[hook]
  globalThis[hook] = (tasks) => Promise.all(tasks.map((task) => task()))
  try {
    const c = { env: { DB_BACKEND: 'libsql' }, executionCtx: { waitUntil() {} }, get: () => undefined }
    const line = (id) => ({ wire: 'receive', body: { product_id: id } })
    await mod.exports.runStockInCommit(c, [line(1), line(2), { wire: 'adjust', body: { productId: 3, type: 'remove' } }, line(4), line(5), line(6)])
    // The last group is not waited for, as the last line was not before.
    assert.deepEqual(events, ['start 1', 'start 2', 'done 1', 'done 2', 'start 3', 'done 3', 'start 4', 'start 5', 'start 6'])
  } finally {
    globalThis[hook] = real
  }
}

/** Which lines are handed to run together, and that every saved line has its audit row when the next group starts. */
async function grouping() {
  const world = await boot('turso')
  const hook = Symbol.for('business-os.write-trips.v1')
  const real = globalThis[hook]
  const groups = []
  const count = (sql) => Number(world.data.prepare(sql).get().n)
  globalThis[hook] = (tasks) => {
    groups.push(tasks.length)
    assert.equal(count("SELECT COUNT(*) AS n FROM audit_logs WHERE action IN ('stock_add','stock_remove','stock_set','batch_receive')"),
      count('SELECT COUNT(*) AS n FROM stock_mutation_receipts WHERE response_status=200'), 'every saved line has its audit row when the next group starts')
    return real(tasks)
  }
  try {
    const p = await products(world, 20, 160)
    const receiptOnly = { unitCostUsd: undefined, supplierName: undefined }
    const lines = [
      receive(p[0], 'g0'), adjust(p[1], 'g1'),
      adjust(p[2], 'g2', { type: 'remove', quantity: 1, stock_reason: 'Correction', reason: 'Counted', ...receiptOnly }),
      adjust(p[3], 'g3'), adjust(p[4], 'g4'),
      adjust(p[5], 'g5', { type: 'set', quantity: 40, stock_reason: 'Correction', reason: 'Counted' }),
      adjust(p[6], 'g6'), adjust(p[7], 'g7'),
      adjust(p[8], 'g8', { attribution: 'correction', ...receiptOnly }),
      adjust(p[9], 'g9'), adjust(p[10], 'g10'),
      adjust(p[11], 'g11', { unlockPricing: true, pricing: {} }),
      adjust(p[12], 'g12'), adjust(p[13], 'g13'),
      adjust(p[14], 'g14', { conditionTag: 'damaged' }),
      adjust(p[15], 'g15'), receive(p[16], 'g16'),
      // The same product again, then the same request id again: each starts a group of its own.
      adjust(p[15], 'g17'), adjust(p[17], 'g18'),
      adjust(p[18], 'g18'),
    ]
    const answer = await world.send('POST', URL_COMMIT, { lines })
    assert.equal(answer.status, 200, answer.text.slice(0, 300))
    assert.deepEqual(groups, [2, 2, 2, 2, 2, 2, 2], JSON.stringify(answer.json.results.filter((r) => !r.ok)))
  } finally {
    globalThis[hook] = real
    world.close()
  }
}

const many = (n, mix = 'adjust') => async (world) => (await products(world, n, 30)).map((pid, i) => ((mix === 'receive' || (mix === 'both' && i % 2)) ? receive(pid, `m${i}`) : adjust(pid, `m${i}`)))

async function trips() {
  for (const mix of ['adjust', 'receive', 'both']) {
    for (const n of mix === 'both' ? [24] : [1, 3, 24]) {
      const { old, now } = await sameAsBefore('turso', many(n, mix))
      assert.ok(now.results.every((r) => r.ok), JSON.stringify(now.results.filter((r) => !r.ok)))
      if (n === 1) assert.equal(now.trips, old.trips, 'one line is as before')
      if (n === 24) assert.ok(now.trips <= 20 && now.transactions <= 10, `${mix}: 24 lines took ${now.trips} trips and ${now.transactions} transactions`)
      console.log(`  ${mix} ${n} lines: trips ${old.trips} -> ${now.trips}, transactions ${old.transactions} -> ${now.transactions}`)
    }
  }
}

/** A Free shop with call_counting on: two lines a request, and the screen sends what was deferred until nothing is left. */
async function freeSession(extra, count) {
  const world = await boot('turso', extra, { PLAN_TIER: 'free' })
  try {
    await world.addSwitches(['call_counting'])
    await world.restart()
    const lines = await many(count, 'both')(world)
    const requests = []
    const results = new Map()
    for (let left = lines; left.length;) {
      const before = world.server.stats.pipelines
      const answer = await world.send('POST', URL_COMMIT, { lines: left })
      assert.equal(answer.status, 200, answer.text.slice(0, 300))
      requests.push(world.server.stats.pipelines - before)
      for (const result of answer.json.results) if (result.code !== 'deferred') results.set(result.key, result)
      const next = left.filter((line) => !results.has(line.key))
      assert.ok(next.length < left.length, `a request saved nothing: ${JSON.stringify(answer.json.results)}`)
      left = next
    }
    return { requests, results: lines.map((line) => results.get(line.key)), errors: world.errors, tables: dump(world.data) }
  } finally {
    world.close()
  }
}

async function freePlan() {
  for (const count of [2, 24]) {
    const old = await freeSession(oldRoute(), count)
    const now = await freeSession({}, count)
    assert.ok(now.results.every((r) => r.ok), JSON.stringify(now.results.filter((r) => !r.ok)))
    assert.deepEqual(now.results, old.results)
    for (const table of Object.keys(old.tables)) if (table !== 'quota_usage') assert.deepEqual(now.tables[table], old.tables[table], `free: table ${table}`)
    // A group of two raises the products version once: one KV write is counted where there were two.
    const kvWrites = (rows) => rows.map((row) => JSON.parse(row)).filter((row) => row.resource === 'kv_write').reduce((sum, row) => sum + row.used, 0)
    const rest = (rows) => rows.filter((row) => JSON.parse(row).resource !== 'kv_write')
    assert.deepEqual(rest(now.tables.quota_usage), rest(old.tables.quota_usage))
    assert.deepEqual([kvWrites(old.tables.quota_usage), kvWrites(now.tables.quota_usage)], [count, count / 2], 'KV writes counted')
    assert.equal(now.requests.length, old.requests.length, 'as many requests as before')
    assert.equal(now.requests.length, count / 2, 'two lines a request')
    assert.ok(Math.max(...now.requests) <= 50, `a Free request made ${Math.max(...now.requests)} trips`)
    assert.ok(Math.max(...now.requests) < Math.max(...old.requests), 'the two lines shared trips')
    console.log(`  free, ${count} lines in ${now.requests.length} requests: most trips of one request ${Math.max(...old.requests)} -> ${Math.max(...now.requests)}`)
  }
}

/** The movements of one request id's line, and what its receipt says. */
const savedState = async (world, lines) => Promise.all(lines.map(async (line) => {
  const pid = line.body.productId ?? line.body.product_id
  const movements = (await world.all("SELECT COUNT(*) AS n FROM inventory_movements WHERE product_id=? AND reason LIKE 'Stock%' AND user_id=901", pid))[0].n
  const receipt = (await world.all('SELECT written, response_status FROM stock_mutation_receipts WHERE request_id=?', line.body.client_request_id))[0]
  return { movements: Number(movements), receipt }
}))

const age = (world) => world.db.prepare("UPDATE stock_mutation_receipts SET created_at=datetime('now','-10 minutes') WHERE completed_at IS NULL").run()

async function lostAnswer() {
  let interrupted = 0
  let trips = 0
  // One shop for every fault; each takes products and request ids of its own. The fault is one request to the database,
  // counted from the start of the session, and never carries over to the repeat.
  const world = await boot('turso')
  let fault = null
  const answerDatabase = world.server.fetch
  world.server.fetch = async (url, init) => {
    if (!fault || fault.left-- !== 0) return answerDatabase(url, init)
    if (fault.drop === 'after') await answerDatabase(url, init)
    throw new TypeError('fetch failed')
  }
  try {
    // A warm-up session, then a clean one that is counted.
    for (const name of ['warm', 'count']) {
      const lines = (await products(world, 5, name === 'warm' ? 90 : 95)).map((pid, i) => (i % 2 ? receive : adjust)(pid, `${name}-${i}`))
      const before = world.server.stats.pipelines
      assert.ok((await world.send('POST', URL_COMMIT, { lines })).json.results.every((r) => r.ok))
      trips = world.server.stats.pipelines - before
    }
    for (let at = 0; at < trips; at += 1) {
      for (const [turn, drop] of ['after', 'before'].entries()) {
        const lines = (await products(world, 5, 100 + (at * 2 + turn) * 5)).map((pid, i) => (i % 2 ? receive : adjust)(pid, `l${at}-${turn}-${i}`))
        fault = { left: at, drop }
        const first = await world.send('POST', URL_COMMIT, { lines })
        fault = null
        if (first.status !== 200 || first.json.results.some((r) => !r.ok)) interrupted += 1
        for (let again = 0; again < 2; again += 1) {
          const repeat = await world.send('POST', URL_COMMIT, { lines })
          assert.equal(repeat.status, 200, repeat.text.slice(0, 200))
          const state = await savedState(world, lines)
          repeat.json.results.forEach((result, i) => {
            const { movements, receipt } = state[i]
            const where = `trip ${at} drop ${drop} repeat ${again} line ${i}: ${JSON.stringify(result)} ${JSON.stringify(state[i])}`
            assert.ok(movements <= 1, `saved twice, ${where}`)
            if (result.ok) assert.equal(movements, 1, `answered saved, ${where}`)
            else if (result.code === 'stock_request_partially_applied') assert.equal(Number(receipt.written), 1, where)
            else assert.equal(result.code, 'stock_request_in_flight', where)
          })
          // The server's own wait before a claim that wrote nothing may be taken over.
          await age(world)
        }
        const settled = await savedState(world, lines)
        assert.ok(settled.every((s) => s.movements === 1), `trip ${at} drop ${drop}: after the retries every line is saved once ${JSON.stringify(settled)}`)
      }
    }
  } finally {
    world.close()
  }
  assert.ok(interrupted >= trips / 2, `the faults did interrupt sessions: ${interrupted}`)
  console.log(`  lost answer: ${trips} trips x before/after, ${interrupted} sessions interrupted`)
}

async function twoPeople() {
  const world = await boot('turso')
  try {
    const p = await products(world, 5, 60)
    const stock = async () => new Map((await world.all(`SELECT product_id AS id, quantity FROM branch_stock WHERE branch_id=1 AND product_id IN (${p.join(',')})`)).map((r) => [r.id, Number(r.quantity)]))
    const one = [adjust(p[0], 'x0'), adjust(p[1], 'x1'), adjust(p[2], 'x2')]
    const two = [receive(p[0], 'y0'), receive(p[3], 'y1'), receive(p[2], 'y2'), receive(p[4], 'y3')]
    const before = await stock()
    const answers = await Promise.all([one, two].map((lines) => world.send('POST', URL_COMMIT, { lines })))
    const expected = new Map(before)
    let saved = 0
    ;[one, two].forEach((lines, who) => answers[who].json.results.forEach((result, i) => {
      if (!result.ok) return
      saved += 1
      const pid = lines[i].body.productId ?? lines[i].body.product_id
      expected.set(pid, (expected.get(pid) || 0) + lines[i].body.quantity)
    }))
    assert.deepEqual(await stock(), expected, 'stock is exactly what was answered as saved')
    assert.ok(saved >= 5, JSON.stringify(answers.map((a) => a.json.results)))
    console.log(`  two people at once: ${saved}/7 saved, stock exact`)
  } finally {
    world.close()
  }
}

/** The real facade, grouping and driver over the stand-in, with the given source texts in place of the files. */
function rig(replaced = {}, transport) {
  const loaded = new Map()
  const load = (rel) => {
    if (loaded.has(rel)) return loaded.get(rel).exports
    const mod = { exports: {} }
    loaded.set(rel, mod)
    const text = replaced[rel] ?? sources[rel] ?? fs.readFileSync(path.join(ROOT, 'src', rel), 'utf8')
    const js = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
    new Function('require', 'module', 'exports', js)((id) => (id.startsWith('.') ? load(path.posix.join(path.posix.dirname(rel), `${id}.ts`)) : require(id)), mod, mod.exports)
    return mod.exports
  }
  const { createLibsqlDriver } = load('lib/sql/libsqlDriver.ts')
  const { createD1Facade } = load('lib/sql/d1Facade.ts')
  const trips = load('lib/sql/coalesce.ts')
  const server = createFakeHranaServer({ token: 'rig-token' })
  server.db.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT UNIQUE CHECK (v <> 'bad-check'));
    CREATE TABLE child (parent INTEGER REFERENCES t(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER t_refuses BEFORE INSERT ON t WHEN NEW.v = 'bad-trigger' BEGIN SELECT RAISE(ABORT, 'refused_by_trigger'); END;
    CREATE TRIGGER t_undoes BEFORE INSERT ON t WHEN NEW.v = 'boom' BEGIN SELECT RAISE(ROLLBACK, 'whole_transaction'); END;`)
  const send = (url, init) => server.fetch(url, init)
  const db = createD1Facade(trips.coalesceReads(createLibsqlDriver({ url: 'libsql://a-b.turso.io', authToken: 'rig-token', fetch: transport ? (url, init) => transport(send, url, init) : send })))
  const insert = (v) => db.prepare('INSERT INTO t(v) VALUES (?)').bind(v)
  const rows = () => server.db.prepare('SELECT v FROM t ORDER BY id').all().map((r) => r.v)
  const sent = () => server.stats.bodies.map((body) => body.requests.filter((r) => r.batch).map((r) => r.batch.steps.map((s) => s.stmt.sql.split(' ')[0] + (s.stmt.args.length ? ':' + s.stmt.args.map((a) => a.value).join(',') : ''))))
  return { server, db, insert, rows, sent, run: trips.withReadTrips, together: trips.runWithWriteTrips }
}

async function outsideTheScope() {
  let old
  try { old = Object.fromEntries(['lib/sql/coalesce.ts', 'lib/sql/libsqlDriver.ts', 'lib/sql/hrana.ts'].map((rel) => [rel, atCommit(rel)])) }
  catch { return console.log('  (no old commit here: the bodies are not compared)') }
  const bodies = []
  for (const replaced of [old, {}]) {
    const { server, db, insert, run } = rig(replaced)
    await run(async () => {
      await Promise.all([insert('a').run(), insert('b').run(), db.prepare('SELECT v FROM t').all(), db.prepare('SELECT id FROM t').all()])
      await db.batch([insert('c'), insert('d')])
      await db.batch([db.prepare('SELECT v FROM t')])
      await insert('a').run().catch(() => {})
    })
    bodies.push(server.stats.bodies.map((body) => JSON.stringify(body)))
  }
  assert.deepEqual(bodies[1], bodies[0], 'without the scope the driver sends what it sent before')
}

/** Each request's transactions, as the first words of their statements. */
const transactions = (sent) => sent.map((trip) => trip.flatMap((batch) => batch.filter((word) => ['BEGIN', 'COMMIT', 'SAVEPOINT'].includes(word.split(' ')[0]))))
const outcomesOf = (tasks) => tasks.map((task) => () => task().then(() => 'ok', (error) => error))

async function insideTheScope() {
  const { server, db, insert, rows, sent, run, together } = rig()
  const later = async (n) => { for (let i = 0; i < n; i += 1) await db.prepare('SELECT v FROM t WHERE id = ?').bind(i).all() }
  // The first task reaches its writes last; the second is refused.
  const settled = await run(() => together(outcomesOf([
    async () => { await later(3); await insert('one').run(); await db.batch([insert('one-a'), insert('one-b')]) },
    async () => { await insert('two').run(); await db.batch([insert('two-a'), insert('one')]) },
    async () => { await insert('three').run(); await db.batch([insert('three-a'), insert('three-b')]) },
  ])))
  assert.deepEqual([settled[0], settled[2]], ['ok', 'ok'])
  assert.match(String(settled[1].message), /UNIQUE/)
  assert.deepEqual(rows(), ['one', 'two', 'three', 'one-a', 'one-b', 'three-a', 'three-b'], 'writes are made in the order of the tasks, a refused one whole')
  const writes = transactions(sent()).filter((trip) => trip.length)
  assert.deepEqual(writes, [['BEGIN', 'SAVEPOINT', 'SAVEPOINT', 'SAVEPOINT', 'COMMIT'], ['BEGIN', 'SAVEPOINT', 'SAVEPOINT', 'SAVEPOINT', 'COMMIT']], 'two trips, one transaction each')
  assert.equal(server.db.isTransaction, false)

  // A task with one more single write than the others: the stock batches still leave together.
  const uneven = rig()
  await uneven.run(() => uneven.together([
    async () => { await uneven.insert('x1').run(); await uneven.insert('x2').run(); await uneven.db.batch([uneven.insert('x3'), uneven.insert('x4')]) },
    async () => { await uneven.insert('y1').run(); await uneven.db.batch([uneven.insert('y3'), uneven.insert('y4')]) },
  ]))
  assert.deepEqual(uneven.rows(), ['x1', 'y1', 'x2', 'x3', 'x4', 'y3', 'y4'])

  // A task that waits on what another task's held write delivers.
  const waiting = rig()
  let deliver
  const delivered = new Promise((resolve) => { deliver = resolve })
  await waiting.run(() => waiting.together([async () => { await waiting.insert('first').run(); deliver() }, async () => { await delivered; await waiting.insert('second').run() }]))
  assert.deepEqual(waiting.rows(), ['first', 'second'])
}

/** A CHECK, a trigger and a guard each refuse one write in the middle: it alone is undone, with the error it has alone. */
async function refusedInTheMiddle() {
  const { db, insert, rows, sent, run, together } = rig()
  const outcomes = await run(() => together(outcomesOf([
    () => db.batch([insert('a1'), insert('a2')]),
    () => db.batch([insert('b1'), insert('bad-check')]),
    () => db.batch([insert('c1'), insert('bad-trigger')]),
    () => db.batch([insert('d1'), db.prepare("SELECT json_extract('[1]','$[planted_guard]')"), insert('d2')]),
    () => db.batch([insert('e1'), insert('e2')]),
  ])))
  assert.deepEqual([outcomes[0], outcomes[4]], ['ok', 'ok'])
  assert.deepEqual(outcomes.slice(1, 4).map((e) => [e.code, e.guardCode ?? null, e.stepIndex]), [['constraint', null, 1], ['guard', 'refused_by_trigger', 1], ['guard', 'planted_guard', 1]])
  assert.deepEqual(rows(), ['a1', 'a2', 'e1', 'e2'])
  assert.deepEqual(transactions(sent()), [['BEGIN', ...Array(5).fill('SAVEPOINT'), 'COMMIT']])
}

/** An error that undoes the whole transaction: nothing after it is saved on its own, and every write says so. */
async function theWholeTransactionUndone() {
  const { server, db, insert, rows, run, together } = rig()
  const outcomes = await run(() => together(outcomesOf([
    () => db.batch([insert('a1'), insert('a2')]),
    () => db.batch([insert('b1'), insert('boom')]),
    () => db.batch([insert('c1'), insert('c2')]),
    () => db.batch([insert('d1'), insert('d2')]),
  ])))
  assert.deepEqual(rows(), [], 'nothing is saved')
  assert.equal(server.db.isTransaction, false)
  assert.equal(outcomes[1].guardCode, 'whole_transaction')
  for (const i of [0, 2, 3]) assert.match(String(outcomes[i].message), /nothing was saved/, `write ${i}: ${outcomes[i]}`)
  assert.equal(server.stats.pipelines, 1, 'nothing is sent again')
}

/** Changes the server's answer to a shared transaction's COMMIT: a failure, with the transaction still there to roll back or not. */
const failingCommit = (leftToRollBack) => async (send, url, init) => {
  const answer = await (await send(url, init)).json()
  const batch = answer.results[0].response.result
  const commit = batch.step_results.length - 2
  batch.step_results[commit] = null
  batch.step_errors[commit] = { message: 'SQLite error: disk I/O error', code: 'SQLITE_IOERR' }
  batch.step_results[commit + 1] = leftToRollBack ? { cols: [], rows: [], affected_row_count: 0 } : null
  batch.step_errors[commit + 1] = leftToRollBack ? null : { message: 'SQLite error: cannot rollback - no transaction is active', code: 'SQLITE_ERROR' }
  return new Response(JSON.stringify(answer), { status: 200 })
}

async function commitFails() {
  // A real COMMIT refusal (a deferred foreign key), rolled back by the server.
  const real = rig()
  const deferred = await real.run(() => real.together(outcomesOf([
    () => real.db.batch([real.insert('a1'), real.insert('a2')]),
    () => real.db.batch([real.db.prepare('INSERT INTO child(parent) VALUES (999)'), real.insert('b1')]),
  ])))
  for (const outcome of deferred) assert.match(String(outcome.message), /nothing was saved/)
  assert.deepEqual(real.rows(), [])

  for (const [leftToRollBack, expected] of [[true, /nothing was saved/], [false, /may or may not have happened/]]) {
    const { db, insert, run, together } = rig({}, failingCommit(leftToRollBack))
    const outcomes = await run(() => together(outcomesOf([() => db.batch([insert('a'), insert('b')]), () => db.batch([insert('c'), insert('d')])])))
    for (const outcome of outcomes) {
      assert.match(String(outcome.message), expected, `left to roll back ${leftToRollBack}`)
      assert.equal(outcome.code, leftToRollBack ? 'unknown' : 'outcome_unknown')
    }
  }
}

async function lostWrites() {
  for (const drop of ['before', 'after']) {
    const { server, insert, db, rows, run, together } = rig()
    server.next({ drop })
    const outcomes = await run(() => together(outcomesOf([
      () => db.batch([insert('a'), insert('a2')]), () => db.batch([insert('b'), insert('b2')]), () => insert('c').run(),
    ])))
    // The single statement goes first, in a transaction of its own, and its request is the lost one.
    assert.equal(outcomes[2].code, 'outcome_unknown', `drop ${drop}`)
    assert.deepEqual([outcomes[0], outcomes[1]], ['ok', 'ok'])
    assert.equal(server.stats.pipelines, 2, 'nothing is sent again')
    assert.deepEqual(rows(), drop === 'after' ? ['c', 'a', 'a2', 'b', 'b2'] : ['a', 'a2', 'b', 'b2'])
  }
  for (const drop of ['before', 'after']) {
    const { server, insert, db, rows, run, together } = rig()
    server.next({ drop })
    const outcomes = await run(() => together(outcomesOf([
      () => db.batch([insert('a'), insert('a2')]), () => db.batch([insert('b'), insert('b2')]), () => db.batch([insert('c'), insert('d')]),
    ])))
    assert.deepEqual(outcomes.map((e) => e.code), ['outcome_unknown', 'outcome_unknown', 'outcome_unknown'], `drop ${drop}`)
    assert.equal(server.stats.pipelines, 1, 'nothing is sent again')
    assert.deepEqual(rows(), drop === 'after' ? ['a', 'a2', 'b', 'b2', 'c', 'd'] : [])
  }
}

/** A group takes the write lock at its start, and a busy one waits its turn as a single write does. */
async function busyGroup() {
  const { server, db, insert, rows, run, together } = rig()
  const release = server.holdWriteLock()
  setTimeout(release, 120)
  const outcomes = await run(() => together(outcomesOf([
    () => db.batch([insert('a'), insert('a2')]), () => db.batch([insert('b'), insert('b2')]), () => db.batch([insert('c'), insert('c2')]),
  ])))
  assert.deepEqual(outcomes.map((o) => (o === 'ok' ? o : o.message)), ['ok', 'ok', 'ok'])
  assert.deepEqual(rows(), ['a', 'a2', 'b', 'b2', 'c', 'c2'], 'all is saved once')
  const begins = server.stats.bodies.flatMap((body) => body.requests.flatMap((r) => (r.batch ? r.batch.steps : [])).map((s) => s.stmt.sql).filter((sql) => /^BEGIN/.test(sql)))
  assert.ok(begins.length > 1, 'the group was sent again while the database was busy')
  assert.deepEqual([...new Set(begins)], ['BEGIN IMMEDIATE'])
}

/** A transaction holds at most 150 statements; a write larger than that goes alone; the rest follow in the order of the tasks. */
async function sizeLimit() {
  for (const [sizes, expected] of [[[70, 70, 80], [2, 1]], [[200, 2, 2], [1, 2]], [[2, 200, 2], [1, 1, 1]]]) {
    const { insert, db, rows, sent, run, together } = rig()
    const values = sizes.map((size, task) => Array.from({ length: size }, (_, i) => `${task}-${i}`))
    await run(() => together(values.map((list) => () => db.batch(list.map(insert)))))
    assert.deepEqual(rows(), values.flat())
    assert.deepEqual(transactions(sent()).map((trip) => trip.filter((word) => word === 'SAVEPOINT').length || 1), expected, `sizes ${sizes}`)
    assert.ok(transactions(sent()).every((trip) => trip[0] === 'BEGIN' && trip.at(-1) === 'COMMIT'))
  }
}

/** A server that answers every SAVEPOINT step with an error. */
function refuseSavepoints(world) {
  const answer = world.server.fetch
  const prepare = world.server.db.prepare.bind(world.server.db)
  world.server.db.prepare = (sql) => {
    if (/^SAVEPOINT /.test(sql)) throw new Error('SQL input error: unsupported statement')
    return prepare(sql)
  }
  world.server.fetch = async (url, init) => {
    const body = await (await answer(url, init)).json()
    for (const result of body.results) {
      for (const error of result.response?.result?.step_errors ?? []) if (error && /unsupported statement/.test(error.message)) error.code = 'SQL_INPUT_ERROR'
    }
    return new Response(JSON.stringify(body), { status: 200 })
  }
}

/** A server without SAVEPOINT: every line of a shared trip is refused, the claims of the lines included, so nothing is saved. */
async function savepointRefused() {
  for (const count of [3, 24]) {
    const world = await boot('turso')
    try {
      const lines = await many(count, 'both')(world)
      refuseSavepoints(world)
      const before = dump(world.data)
      // At once, and again when a claim would be old enough to be taken over: nothing is left behind, so both answer the same.
      for (const turn of ['first', 'at once', 'later']) {
        if (turn === 'later') await age(world)
        const from = world.server.stats.bodies.length
        const answer = await world.send('POST', URL_COMMIT, { lines })
        assert.equal(answer.status, 200, answer.text.slice(0, 300))
        assert.deepEqual(answer.json.results, lines.map((line) => ({
          ok: false, key: line.key, error: 'Stock recording is temporarily unavailable. Keep this form open and try again.', code: 'stock_receipt_unavailable',
        })), `${count} lines, ${turn}`)
        const after = dump(world.data)
        for (const table of Object.keys(before)) assert.deepEqual(after[table], before[table], `${count} lines, ${turn}: table ${table}`)
        const groups = world.server.stats.bodies.slice(from).filter((body) => JSON.stringify(body).includes('SAVEPOINT w0'))
        assert.equal(groups.length, 1, `${count} lines, ${turn}: the refused group is not sent again`)
      }
    } finally {
      world.close()
    }
  }
}

async function main() {
  // A check that waits for ever leaves Node with nothing to do, which would end as success.
  let finished = false
  process.on('exit', () => { if (!finished) { console.error('a check never ended'); process.exitCode = 1 } })
  for (const [name, check] of Object.entries({ outsideTheScope, insideTheScope, refusedInTheMiddle, theWholeTransactionUndone, commitFails, lostWrites, sizeLimit, busyGroup, settledBetweenGroups, grouping, comparison, trips, freePlan, lostAnswer, twoPeople, savepointRefused })) {
    if (process.env.ONLY && !process.env.ONLY.split(',').includes(name)) continue
    await check()
    console.log(`ok ${name}`)
  }
  finished = true
  console.log('PASS fast stock-in together')
}

main().catch((error) => { console.error(error); process.exit(1) })
