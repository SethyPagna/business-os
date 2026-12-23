// Turso only: reads asked for together by one request travel in one trip (src/lib/sql/coalesce.ts), over the real facade and driver
// and the fake Hrana server, then in the real Worker (scripts/harness/db_backend_world.cjs). Nothing here has met a real Turso.
//
// Checks, and the wrong implementation each rejects:
//  1. Ten parallel reads make one trip; three chained reads make three; a read alone behaves as before.
//  2. One failing read rejects only its caller; a lost trip fails every read in it as a retryable read, never as a write.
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

function rig(sources) {
  const load = modules(sources)
  const { createLibsqlDriver } = load('lib/sql/libsqlDriver.ts')
  const { createD1Facade } = load('lib/sql/d1Facade.ts')
  const trips = load('lib/sql/coalesce.ts')
  const server = createFakeHranaServer({ token: 't' })
  server.db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')
  for (let i = 1; i <= 120; i += 1) server.db.prepare('INSERT INTO t(id, v) VALUES (?, ?)').run(i, `v${i}`)
  const db = createD1Facade(trips.coalesceReads(createLibsqlDriver({ url: 'libsql://a-b.turso.io', authToken: 't', fetch: (url, init) => server.fetch(url, init) })))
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
  const lost = await run(() => Promise.allSettled([read(1), read(2)]))
  assert.deepEqual(lost.map((s) => [s.status, s.reason?.code, s.reason?.retryable]), [['rejected', 'network', true], ['rejected', 'network', true]])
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
  await failing()
  console.log('PASS a failing read rejects only its caller; a lost trip is a retryable read for each')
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

main().catch((error) => { console.error(error); process.exitCode = 1 })
