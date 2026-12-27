// Turso only: reads asked for together by one request travel in one trip (src/lib/sql/coalesce.ts), over the real facade and driver
// and the fake Hrana server, then in the real Worker (scripts/harness/db_backend_world.cjs). Nothing here has met a real Turso.
//
// Checks, and the wrong implementation each rejects:
//  1. Ten parallel reads make one trip; three chained reads make three; a read alone behaves as before.
//  2. One failing read rejects only its caller. A shared trip that is lost, too slow or too large is asked again one read at a
//     time, once, six at once, and no further when a whole group gets no answer; a write is never sent twice.
//  3. Two overlapping requests never share a trip (Workers forbids it); with no request scope nothing is grouped. Control: a mutant
//     with one global queue fails.
//  4. A write or a batch is never grouped, and a read asked for before it is sent before it. A trip holds at most 50 reads.
//  5. The Worker: the same answers with fewer trips than without the request scope.
//  6. With no DB_BACKEND the grouping code never runs. Control: the same broken module stops the Turso Worker.
// Run: node scripts/test-db-backend-trips-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { createFakeHranaServer } = require('./harness/fake_hrana_server.cjs')
const { bootBackendWorld, ROOT } = require('./harness/db_backend_world.cjs')

const SRC = path.join(ROOT, 'src')
const source = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\r\n/g, '\n')
const mutate = (rel, from, to) => {
  const text = source(rel)
  assert.equal(text.split(from).length, 2, `mutant anchor in ${rel}: ${from}`)
  return { [rel]: text.replace(from, () => to) }
}

function modules(sources = {}) {
  const loaded = new Map()
  return function load(rel) {
    if (loaded.has(rel)) return loaded.get(rel).exports
    const mod = { exports: {} }
    loaded.set(rel, mod)
    const js = ts.transpileModule(sources[rel] ?? source(rel), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
    new Function('require', 'module', 'exports', js)((id) => (id.startsWith('.') ? load(path.posix.join(path.posix.dirname(rel), `${id}.ts`)) : require(id)), mod, mod.exports)
    return mod.exports
  }
}

function rig(sources, { transport, timeoutMs } = {}) {
  const load = modules(sources)
  const { createLibsqlDriver } = load('lib/sql/libsqlDriver.ts')
  const { createD1Facade } = load('lib/sql/d1Facade.ts')
  const trips = load('lib/sql/coalesce.ts')
  const server = createFakeHranaServer({ token: 't' })
  server.db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
  for (let i = 1; i <= 120; i += 1) server.db.prepare('INSERT INTO t(id, v) VALUES (?, ?)').run(i, `v${i}`)
  const send = (url, init) => server.fetch(url, init)
  const db = createD1Facade(trips.coalesceReads(createLibsqlDriver({ url: 'libsql://a-b.turso.io', authToken: 't', ...(timeoutMs ? { timeoutMs } : {}), fetch: transport ? (url, init) => transport(send, url, init) : send }), timeoutMs))
  const read = (id) => db.prepare('SELECT v FROM t WHERE id = ?').bind(id).first('v')
  const sqlOf = (body) => body.requests.flatMap((request) => (request.batch ? request.batch.steps.map((step) => step.stmt) : [])).filter((stmt) => !/^(?:PRAGMA|BEGIN|COMMIT|ROLLBACK)/i.test(stmt.sql))
  return { server, db, read, run: trips.withReadTrips, trips: () => server.stats.bodies.map(sqlOf) }
}

const ids = (n, from = 1) => Array.from({ length: n }, (_, i) => from + i)

async function together(sources) {
  const { server, read, run, trips } = rig(sources)
  const values = await run(() => Promise.all(ids(10).map(read)))
  assert.deepEqual(values, ids(10).map((i) => `v${i}`), 'every caller has its own answer')
  assert.equal(server.stats.pipelines, 1, 'ten reads asked together make one trip')

  await run(async () => { for (const id of ids(3)) await read(id) })
  assert.equal(server.stats.pipelines, 4, 'three chained reads make three')

  await run(() => Promise.all([read(1), (async () => { await null; await null; return read(2) })()]))
  assert.equal(server.stats.pipelines, 5, 'a read asked a few steps later in the same turn still joins')
  assert.equal(trips()[4].length, 2)
}

async function failing(sources) {
  const { server, db, read, run } = rig(sources)
  const settled = await run(() => Promise.allSettled([read(1), db.prepare('SELECT * FROM missing').all(), read(3)]))
  assert.equal(server.stats.pipelines, 1)
  assert.deepEqual(settled.map((s) => s.status), ['fulfilled', 'rejected', 'fulfilled'], 'only its caller is rejected')
  assert.deepEqual([settled[0].value, settled[2].value], ['v1', 'v3'])
  assert.match(String(settled[1].reason.message), /missing/)

  server.next({ drop: 'after' })
  const trips = server.stats.pipelines
  const lost = await run(() => Promise.allSettled([read(1), read(2)]))
  assert.deepEqual(lost.map((s) => [s.status, s.value]), [['fulfilled', 'v1'], ['fulfilled', 'v2']], 'a lost shared trip is asked again, one read at a time')
  assert.equal(server.stats.pipelines - trips, 3)
}

/** The request bodies a transport saw, as the numbers each statement read or wrote. */
const statementsOf = (body) => JSON.parse(body).requests.flatMap((request) => (request.batch ? request.batch.steps.map((step) => step.stmt) : [])).filter((stmt) => !/^(?:PRAGMA|BEGIN|COMMIT|ROLLBACK)/i.test(stmt.sql))

/** A server that needs `each` ms for every statement of a request and gives up when the caller does. */
const slow = (each, sent) => (send, url, init) => new Promise((resolve, reject) => {
  const statements = statementsOf(init.body)
  sent.push(statements.length)
  const timer = setTimeout(() => resolve(send(url, init)), each * statements.length)
  init.signal.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal.reason) })
})

async function wholeTripFailure(sources) {
  // Too slow together, fast enough alone.
  const sent = []
  const late = rig(sources, { transport: slow(40, sent), timeoutMs: 200 })
  const values = await late.run(() => Promise.all(ids(8).map(late.read)))
  assert.deepEqual(values, ids(8).map((i) => `v${i}`), 'eight slow reads that fail together all succeed alone')
  assert.deepEqual(sent, [8, 1, 1, 1, 1, 1, 1, 1, 1])

  // Refused for its size as a whole.
  const sizes = []
  const large = rig(sources, { transport: (send, url, init) => {
    const count = statementsOf(init.body).length
    sizes.push(count)
    return count > 1 ? Promise.resolve(new Response('', { status: 413 })) : send(url, init)
  } })
  const results = await large.run(() => Promise.all(ids(5).map((id) => large.db.prepare('SELECT v FROM t WHERE id = ?').bind(id).all())))
  assert.deepEqual(results.map((result) => result.results[0].v), ids(5).map((i) => `v${i}`), 'a 413 on a trip of five gives five answers')
  assert.deepEqual(results.map((result) => result.meta.rows_read), [1, 1, 1, 1, 1], 'rows are counted once for each read that succeeded')
  assert.deepEqual(sizes, [5, 1, 1, 1, 1, 1])

  // One of them fails alone as well: only its caller, with its own error, and it is asked alone only once.
  const bodies = []
  const one = rig(sources, { transport: (send, url, init) => {
    const statements = statementsOf(init.body)
    bodies.push(statements.length)
    if (statements.length > 1) return Promise.resolve(new Response('', { status: 413 }))
    return Number(statements[0].args[0].value) === 2 ? Promise.resolve(new Response('', { status: 502 })) : send(url, init)
  } })
  const settled = await one.run(() => Promise.allSettled(ids(3).map(one.read)))
  assert.deepEqual(settled.map((s) => [s.status, s.value ?? s.reason.code]), [['fulfilled', 'v1'], ['rejected', 'network'], ['fulfilled', 'v3']])
  assert.match(settled[1].reason.message, /HTTP 502/)
  assert.deepEqual(bodies, [3, 1, 1, 1])

  // Writes mixed in: each is sent once, whatever happens to the reads around it.
  const seen = []
  const mixed = rig(sources, { transport: (send, url, init) => {
    const statements = statementsOf(init.body)
    seen.push(...statements.map((stmt) => stmt.sql))
    return send(url, init).then((response) => { throw new TypeError(`answer lost after ${response.status}`) })
  } })
  const lost = await mixed.run(() => Promise.allSettled([
    mixed.read(1), mixed.read(2),
    mixed.db.prepare("UPDATE t SET v = v || '!' WHERE id = 7").run(),
    mixed.read(3), mixed.read(4),
    mixed.db.batch([mixed.db.prepare("UPDATE t SET v = v || '?' WHERE id = 8")]),
  ]))
  assert.ok(lost.every((s) => s.status === 'rejected'), 'nothing gets an answer here')
  assert.equal(seen.filter((sql) => sql.startsWith('UPDATE')).length, 2, 'no write is sent twice')
  assert.equal(seen.filter((sql) => sql.startsWith('SELECT')).length, 8, 'each read is sent in its trip and once alone')
  assert.deepEqual(mixed.server.db.prepare('SELECT v FROM t WHERE id IN (7, 8) ORDER BY id').all().map((row) => row.v), ['v7!', 'v8?'], 'each write ran once')

  // A database that does not answer at all must not be waited for once per read.
  const waits = []
  const dead = rig(sources, { transport: slow(1000000, waits), timeoutMs: 40 })
  const all = await dead.run(() => Promise.allSettled(ids(50).map(dead.read)))
  assert.ok(all.every((s) => s.status === 'rejected' && s.reason.code === 'network'))
  assert.equal(waits.length, 1 + 6, 'one group of reads alone, then no more')

  // A refusal that is not about the size or the answer (blocked, busy) is not split.
  const refused = []
  const blocked = rig(sources, { transport: (send, url, init) => { refused.push(1); return Promise.resolve(new Response('quota exceeded', { status: 403 })) } })
  await blocked.run(() => Promise.allSettled(ids(3).map(blocked.read)))
  assert.equal(refused.length, 1)
}

/** A database that never answers a request holding a chosen read, and answers any other at once. */
const hopelessFor = (chosen, sent) => (send, url, init) => new Promise((resolve, reject) => {
  const statements = statementsOf(init.body)
  sent.push(statements.length)
  if (!statements.some((stmt) => chosen(Number(stmt.args[0].value)))) return resolve(send(url, init))
  // The timer keeps Node waiting: the driver's own cut-off does not.
  const open = setTimeout(() => {}, 60_000)
  init.signal.addEventListener('abort', () => { clearTimeout(open); reject(init.signal.reason) })
})

/** Counts the requests that are open at once, and how often each read was sent. */
const watched = (transport, seen) => (send, url, init) => {
  seen.open += 1
  seen.most = Math.max(seen.most, seen.open)
  seen.calls += 1
  for (const stmt of statementsOf(init.body)) seen.sent.set(Number(stmt.args[0].value), (seen.sent.get(Number(stmt.args[0].value)) || 0) + 1)
  return transport(send, url, init).finally(() => { seen.open -= 1 })
}
const nothingSeen = () => ({ open: 0, most: 0, calls: 0, sent: new Map() })

async function fifty(transport, limit, sources) {
  const seen = nothingSeen()
  const world = rig(sources, { transport: watched(transport, seen), timeoutMs: limit })
  const started = performance.now()
  const settled = await world.run(() => Promise.allSettled(ids(50).map(world.read)))
  const took = (performance.now() - started) / limit
  assert.ok(seen.most <= 6, `${seen.most} requests open at once`)
  assert.ok(Math.max(...seen.sent.values()) <= 2, 'no read is asked alone twice')
  const lost = settled.filter((s) => s.status === 'rejected')
  assert.ok(lost.every((s) => s.reason.code === 'network' && s.reason.waited === true), 'what is not answered fails as unavailable and is not repeated')
  return { seen, took, answered: settled.length - lost.length }
}

async function oneDeadline(sources) {
  const limit = 500
  // One hopeless read holds one place, not its five neighbours' places.
  for (const hopeless of [[1], [1, 2]]) {
    const run = await fifty(hopelessFor((id) => hopeless.includes(id), []), limit, sources)
    assert.equal(run.answered, 50 - hopeless.length, `${hopeless.length} hopeless: ${run.answered} of 50 answered`)
    assert.ok(run.took < 2.6, `the trip and one limit: ${run.took.toFixed(1)} limits`)
  }

  // A silent database: the trip and six reads, then nothing more.
  const silentRun = await fifty(hopelessFor(() => true, []), limit, sources)
  assert.equal(silentRun.answered, 0)
  assert.equal(silentRun.seen.calls, 1 + 6)
  assert.ok(silentRun.took < 2.6, `${silentRun.took.toFixed(1)} limits`)

  // Six reads lost at once with none answered is silence too, however early they are lost.
  const dropped = await fifty((send, url, init) => Promise.reject(new TypeError('fetch failed')), limit, sources)
  assert.equal(dropped.seen.calls, 1 + 6)

  // The limit runs out in the middle: every caller gets an answer of some kind, and none hangs.
  const cut = await fifty(slow(limit / 5, []), limit, sources)
  assert.ok(cut.answered > 6 && cut.answered < 50, `${cut.answered} answered before the limit`)
  assert.ok(cut.took < 2.6, `${cut.took.toFixed(1)} limits`)

  // The same through lib/db.ts, which repeats a failed read unless the wait is already spent.
  const calls = []
  const silent = rig(sources, { transport: hopelessFor(() => true, calls), timeoutMs: 40 })
  const db = modules(sources)('lib/db.ts').getDb({ DB: silent.db })
  const lost = await silent.run(() => Promise.allSettled(ids(50).map((id) => db.prepare('SELECT v FROM t WHERE id = @id').get({ id }))))
  assert.ok(lost.every((s) => s.status === 'rejected' && s.reason.code === 'network'))
  assert.equal(calls.length, 1 + 6, 'a silent database is asked once together and one group alone, and not again')
}

async function separate(sources) {
  const { server, read, run, trips } = rig(sources)
  await Promise.all([run(() => Promise.all([read(1), read(2)])), run(() => Promise.all([read(3), read(4)]))])
  assert.equal(server.stats.pipelines, 2, 'two overlapping requests never share a trip')
  assert.deepEqual(trips().map((trip) => trip.map((stmt) => Number(stmt.args[0].value))), [[1, 2], [3, 4]])

  await Promise.all(ids(3).map(read))
  assert.equal(server.stats.pipelines, 5, 'outside a request nothing is grouped')
}

async function writes(sources) {
  const { server, db, read, run, trips } = rig(sources)
  await run(() => Promise.all([
    read(1),
    db.prepare("UPDATE t SET v = 'w' WHERE id = 2").run(),
    read(3),
    db.batch([db.prepare('SELECT v FROM t WHERE id = 4')]),
    read(5),
  ]))
  const kinds = trips().map((trip) => trip.map((stmt) => `${stmt.sql.split(' ')[0]} ${/id = (\d)/.exec(stmt.sql)?.[1] ?? stmt.args?.[0]?.value}`))
  assert.deepEqual(kinds, [['SELECT 1'], ['UPDATE 2'], ['SELECT 3'], ['SELECT 4'], ['SELECT 5']], 'sent in the order asked, a write and a batch alone')

  const before = server.stats.pipelines
  const values = await run(() => Promise.all(ids(120).map(read)))
  assert.deepEqual(values.slice(-1), ['v120'])
  assert.deepEqual(trips().slice(before).map((trip) => trip.length), [50, 50, 20])
}

async function worker() {
  const measure = async (sources) => {
    const world = await bootBackendWorld({ backend: 'turso', sources })
    try {
      const answers = []
      const before = world.server.stats.pipelines
      for (const url of ['/api/settings', '/api/dashboard/startup', '/api/products/search?page=1&pageSize=20', '/api/sales?page=1&pageSize=20']) {
        const answer = await world.send('GET', url)
        assert.equal(answer.status, 200, `${url}: ${answer.text.slice(0, 200)}`)
        answers.push([url, Object.keys(answer.json ?? {}).sort()])
      }
      return { answers, trips: world.server.stats.pipelines - before }
    } finally {
      world.close()
    }
  }
  const grouped = await measure({})
  const alone = await measure(mutate('lib/sql/lostAnswers.ts', 'withReadTrips(() => scope.run(request, run))', 'scope.run(request, run)'))
  assert.deepEqual(grouped.answers, alone.answers)
  assert.ok(grouped.trips < alone.trips, `${grouped.trips} trips against ${alone.trips}`)
  return [alone.trips, grouped.trips]
}

async function d1NeverGroups() {
  const broken = { 'lib/sql/coalesce.ts': "const no = () => { throw new Error('grouping ran') }\nexport const coalesceReads = no\nexport const withReadTrips = no\n" }
  const d1 = await bootBackendWorld({ backend: 'd1', sources: broken })
  try {
    assert.equal((await d1.send('GET', '/api/settings')).status, 200)
  } finally {
    d1.close()
  }
  const real = { error: console.error, warn: console.warn }
  Object.assign(console, { error: () => {}, warn: () => {} })
  try {
    await assert.rejects(bootBackendWorld({ backend: 'turso', sources: broken }), /first request failed/, 'control: on Turso the module is used')
  } finally {
    Object.assign(console, real)
  }
}

const GLOBAL_QUEUE = () => mutate('lib/sql/coalesce.ts', 'const queues = scope.getStore()\n', 'const queues = ((globalThis as any).everyone ??= new WeakMap())\n')

async function main() {
  await together()
  console.log('PASS ten reads asked together make one trip; three chained reads make three')
  await wholeTripFailure()
  console.log('PASS a shared trip that fails as a whole is asked one read at a time; no write is sent twice')
  await failing()
  console.log('PASS a failing read rejects only its caller; a lost trip is asked again')
  await oneDeadline()
  console.log('PASS reads asked alone share one deadline, and a silent database is not asked a second time')
  await separate()
  console.log('PASS two requests never share a trip and nothing is grouped outside one')
  await assert.rejects(separate(GLOBAL_QUEUE()), (error) => error.name === 'AssertionError')
  console.log('PASS control: one global queue is caught')
  await writes()
  console.log('PASS a write or batch goes alone, after the reads asked before it; a trip holds at most 50')
  const [alone, grouped] = await worker()
  console.log(`PASS the Worker answers the same in ${grouped} trips instead of ${alone}`)
  await d1NeverGroups()
  console.log('PASS with no DB_BACKEND the grouping code never runs')
  console.log('\nall checks passed')
}

// A run that stops waiting on a promise ends with no error, so it passes only when main reaches its end.
process.exitCode = 1
main().then(() => { process.exitCode = 0 }, (error) => { console.error(error) })
