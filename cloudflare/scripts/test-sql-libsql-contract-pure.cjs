// The SqlDriver contract suite (scripts/harness/sql_driver_contract.cjs) run through the libSQL driver against the fake Hrana
// server (scripts/harness/fake_hrana_server.cjs, node:sqlite). Nothing here has met a real libsql-server: the fake is a reading
// of the Hrana 3 spec, and its header lists every guessed wire behaviour for the slice that gets a real server.
//
// Checks, and the wrong implementation each rejects:
//  1. The contract passes (atomic rollback with the failing step named, per-statement outcomes, changes without trigger rows,
//     last row id, value round trips, duplicate columns, guard codes, foreign keys), every stream is closed afterwards, no
//     transaction is left open, and every request carried the bearer token.
//  2. Positive controls, each refused by the suite and for the right reason:
//       a fake server that ignores batch conditions (atomicity fails: steps before the failing one persist);
//       a driver that omits PRAGMA foreign_keys=ON (the violating insert goes through);
//       an atomic that is not atomic, an independent that is one atomic batch, lost guard codes, a wrong step index.
//  3. A dropped write is outcome_unknown and is sent exactly once, applied once; a driver that retries it is caught.
//  3b. One meaning of retryable (true only for busy and network, never for a write whose outcome is unknown) and the D1-only
//      legacyTextRetry (never set here) are pinned in the contract suite; a driver that sets legacyTextRetry, and one that marks
//      outcome_unknown retryable, are refused. A read-only atomic batch sends BEGIN DEFERRED and the default sends BEGIN
//      IMMEDIATE (a driver that ignores the option is refused). Every error text the driver writes itself is searched for the
//      words the app's text checks act on (a driver that puts the error name into the text is refused; positive control).
//  4. The fake itself behaves as the spec says where the suite leans on it: batch conditions and skipped steps, batons, a
//     per-stream foreign_keys default of OFF, per-statement results, meta fields, unpadded base64 blobs, auth and paths.
// Mutation hook: SQL_DRIVER_DIR points the loaders at another copy of src/lib/sql.
// Run: node scripts/test-sql-libsql-contract-pure.cjs
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { libsqlBackend, TOKEN, DB_URL } = require('./harness/sql_libsql_backend.cjs')
const { runContract } = require('./harness/sql_driver_contract.cjs')
const { createFakeHranaServer } = require('./harness/fake_hrana_server.cjs')
const { loadLibsql } = require('./harness/sql_libsql_load.cjs')

const { isSqlError, createLibsqlDriver } = loadLibsql()

const checkNames = []

/** The mutated run must stop in the named check: the one after the last check that passed. */
async function red(label, expectedCheck, { server, wrapFetch, mutate } = {}) {
  const backend = libsqlBackend({ server, wrapFetch })
  if (mutate) backend.driver = mutate(backend.driver, backend)
  let passedBefore = 0
  const failure = await runContract(backend, { log: () => { passedBefore += 1 } }).then(() => null, (error) => error)
  await backend.close()
  assert.ok(failure, `the contract suite accepted ${label}`)
  assert.equal(failure.name, 'AssertionError', `refused for the wrong reason: ${failure.stack}`)
  assert.match(checkNames[passedBefore], expectedCheck, `${label} stopped in the wrong check`)
  console.log(`PASS refused: ${label} (in: ${checkNames[passedBefore].slice(0, 70)})`)
}

const send = (server, body, token = TOKEN) => server.fetch('https://x.test/v3/pipeline', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
const exec = (sql, args = []) => ({ type: 'execute', stmt: { sql, args, want_rows: true } })
const closeRequest = { type: 'close' }
const text = (value) => ({ type: 'text', value })

async function droppedWriteCheck(driver, backend) {
  const stmt = { sql: 'INSERT INTO c_plain(v) VALUES (?)', args: ['dropped-once'] }
  backend.server.next({ drop: 'after' })
  const before = backend.server.stats.pipelines
  const [out] = await driver.independent([stmt])
  assert.ok(isSqlError(out) && out.code === 'outcome_unknown' && out.retryable === false, 'a write whose answer was lost is outcome_unknown')
  assert.equal(backend.server.stats.pipelines - before, 1, 'the write was sent once')
  assert.deepEqual(await backend.raw("SELECT v FROM c_plain WHERE v = 'dropped-once'"), [{ v: 'dropped-once' }], 'it was applied exactly once')
}

const plainInsert = (v) => ({ sql: 'INSERT INTO c_plain(v) VALUES (?)', args: [v] })
const plainSchema = ['CREATE TABLE c_plain(id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)']

/** F1: while the server refuses the foreign-key pragma nothing may be written, by atomic or by independent, and the caller must be told so truthfully. */
async function preludeFailureCheck(backend) {
  const out = await backend.driver.independent([plainInsert('prelude-i1'), plainInsert('prelude-i2')])
  for (const one of out) assert.ok(isSqlError(one) && one.code !== 'outcome_unknown' && one.retryable === false, 'a definite failure, not retryable')
  await assert.rejects(backend.driver.atomic([plainInsert('prelude-a1'), plainInsert('prelude-a2')]), (error) => isSqlError(error) && error.code !== 'outcome_unknown' && error.retryable === false && error.stepIndex === undefined)
  assert.deepEqual(await backend.raw("SELECT v FROM c_plain WHERE v LIKE 'prelude-%'"), [], 'nothing was written')
}

/** F5: a server that answers the COMMIT step as skipped did not commit; the caller must not be told it did. */
async function skippedCommitCheck(backend) {
  await assert.rejects(backend.driver.atomic([plainInsert('skipped-commit')]), (error) => isSqlError(error) && error.code === 'unknown' && error.retryable === false)
  assert.deepEqual(await backend.raw("SELECT v FROM c_plain WHERE v = 'skipped-commit'"), [], 'the batch was rolled back')
}

/** The wrong implementation F1 describes: the batch steps no longer wait for the pragma. */
const ungated = (fetch) => (url, init) => {
  const body = JSON.parse(init.body)
  for (const request of body.requests) if (request.type === 'batch') for (const batchStep of request.batch.steps) if (batchStep.condition && batchStep.condition.type === 'ok' && batchStep.condition.step === 0) delete batchStep.condition
  return fetch(url, { ...init, body: JSON.stringify(body) })
}

/** The words lib/db.ts, branchCutoverParent.ts, importEngine.ts, stockTransaction.ts and bulkDeleteEngine.ts act on in an error text, plus the error names a thrown fetch carries. */
const APP_TEXT_WORDS = /network|timeout|timed out|internal error|too many requests|busy|reset|ECONNRESET|fetch failed|D1_ERROR|CPU time limit|code: 7429|D1 DB is overloaded|Requests queued for too long|network connection lost|stock_schema_unavailable|bulk_delete_progress_changed|TimeoutError|TypeError/i

const okStmt = { cols: [], rows: [], affected_row_count: 0 }
const batchAnswer = (stepResults, stepErrors) => Response.json({ baton: null, base_url: null, results: [{ type: 'ok', response: { type: 'batch', result: { step_results: stepResults, step_errors: stepErrors } } }, { type: 'ok', response: { type: 'close' } }] })
const crafted = (make) => (url, init) => Promise.resolve(make(JSON.parse(init.body).requests[0].batch.steps.length))
const hang = (url, init) => new Promise((resolve, reject) => {
  const keepAlive = setInterval(() => {}, 1000)
  init.signal.addEventListener('abort', () => { clearInterval(keepAlive); reject(init.signal.reason) })
})

/** Every error text the driver can write itself, one write and one read through independent, atomic and readOnly atomic, against each fault. */
async function authoredTexts(fetchImpl, options = {}) {
  const driver = createLibsqlDriver({ url: DB_URL, authToken: TOKEN, fetch: fetchImpl, location: 'fake', ...options })
  const read = { sql: 'SELECT 1 AS n', args: [] }
  const outcomes = await driver.independent([plainInsert('neutral'), read])
  outcomes.push(await driver.atomic([plainInsert('neutral')]).then(() => null, (error) => error))
  outcomes.push(await driver.atomic([read], { readOnly: true }).then(() => null, (error) => error))
  return outcomes.filter(isSqlError)
}

async function neutralTextCheck() {
  const errors = []
  const viaFake = async (fault, serverOptions = {}) => {
    const server = createFakeHranaServer({ token: TOKEN, ...serverOptions })
    server.db.exec(plainSchema[0])
    for (let i = 0; i < 3; i += 1) server.next(fault)
    errors.push(...await authoredTexts(server.fetch))
    server.close()
  }
  for (const fault of [{ drop: 'before' }, { drop: 'after' }, { status: 500 }, { status: 503 }, { status: 429 }, { status: 413 }, { status: 404 }, { status: 400 }, { status: 403, body: 'blocked' }, { malformed: true }]) await viaFake(fault)
  await viaFake(undefined, { skipCommit: true })
  await viaFake(undefined, { failPragma: true })
  errors.push(...await authoredTexts(crafted(() => Response.json({ nope: true }))))
  errors.push(...await authoredTexts(crafted(() => batchAnswer([okStmt], [null]))))
  errors.push(...await authoredTexts(crafted((steps) => batchAnswer(new Array(steps).fill(null), new Array(steps).fill(null)))))
  errors.push(...await authoredTexts(crafted((steps) => batchAnswer(Array.from({ length: steps }, (_, i) => (i >= steps - 2 ? null : okStmt)), new Array(steps).fill(null)))))
  errors.push(...await authoredTexts(crafted(() => Response.json({ baton: null, base_url: null, results: [{ type: 'ok', response: { type: 'close' } }, { type: 'ok', response: { type: 'close' } }] }))))
  errors.push(...await authoredTexts(hang, { timeoutMs: 15 }))
  errors.push(...await authoredTexts(() => Promise.reject('ECONNRESET timeout')))
  errors.push(...await authoredTexts(() => Promise.reject(Object.assign(new Error('network timed out'), { name: 'TimeoutError' }))))
  errors.push(...await authoredTexts(() => Promise.reject(new TypeError('fetch failed'))))
  const refusing = createLibsqlDriver({ url: DB_URL, authToken: TOKEN, fetch: createFakeHranaServer({ token: TOKEN }).fetch })
  for (const value of [undefined, Number.NaN, 2n ** 70n, Symbol('x'), {}]) errors.push(...(await refusing.independent([{ sql: 'SELECT ?', args: [value] }])).filter(isSqlError))
  const texts = new Set(errors.map((error) => error.raw))
  assert.ok(texts.size >= 14, `${texts.size} distinct driver texts were collected`)
  for (const error of errors) {
    assert.equal(error.legacyTextRetry, false, 'the libSQL driver never sets legacyTextRetry')
    assert.equal(error.retryable, error.code === 'busy' || error.code === 'network', `retryable follows the kind: ${error.code}`)
    assert.ok(!(error.code === 'quota_blocked' && error.retryable))
    if (error.code === 'quota_blocked') continue
    assert.ok(!APP_TEXT_WORDS.test(error.raw), `the driver wrote a word the app acts on: ${error.raw}`)
  }
  assert.ok(errors.some((error) => error.code === 'outcome_unknown') && errors.some((error) => error.code === 'network') && errors.some((error) => error.code === 'busy'))
  assert.ok(APP_TEXT_WORDS.test('libsql: TimeoutError') && APP_TEXT_WORDS.test('libsql: too many requests (HTTP 429)') && APP_TEXT_WORDS.test('fetch failed'), 'positive control: the pattern list finds planted words')
  return texts.size
}

/** The caller says a batch is read-only: BEGIN DEFERRED on the wire (no write lock); otherwise BEGIN IMMEDIATE. */
async function readOnlyWireCheck(backend) {
  const reads = [{ sql: 'SELECT 1 AS n', args: [] }]
  await backend.driver.atomic(reads, { readOnly: true })
  await backend.driver.atomic(reads)
  await backend.driver.atomic(reads, { readOnly: false })
  const begins = backend.server.stats.bodies.slice(-3).map((body) => body.requests[0].batch.steps[1].stmt.sql)
  assert.deepEqual(begins, ['BEGIN DEFERRED', 'BEGIN IMMEDIATE', 'BEGIN IMMEDIATE'], 'readOnly picks the deferred BEGIN, the default stays IMMEDIATE')
}

/** The whole contract through one protocol version, against a server that answers only that version. */
async function protocolCheck(protocol, server = { versions: [protocol] }) {
  const backend = libsqlBackend({ server, driverOptions: { protocol } })
  const lines = []
  const { passed } = await runContract(backend, { log: (line) => lines.push(line) })
  assert.ok(passed >= 20, `${passed} checks ran on ${protocol}`)
  assert.ok(backend.server.stats.pipelines > 20 && backend.server.stats.bodies.length > 20)
  await backend.close()
  return passed
}

/** A batch the caller marked read-only must answer while another connection holds the write lock; a default batch must not. */
async function readOnlyTakesNoLockCheck(backend) {
  const reads = [{ sql: 'SELECT 1 AS n', args: [] }]
  const release = backend.server.holdWriteLock()
  try {
    const held = await backend.driver.atomic(reads, { readOnly: true }).then((out) => out[0].rows, (error) => `refused: ${error.code}`)
    assert.deepEqual(held, [{ n: 1 }], 'a read-only batch takes no write lock')
    await assert.rejects(backend.driver.atomic(reads), (error) => isSqlError(error) && error.code === 'busy' && error.retryable === true)
  } finally {
    release()
  }
}

/** The loader sends no foreign_keys=ON, so a child row may arrive before its parent; the app driver refuses the same row. */
async function loaderCheck() {
  const schema = 'CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE ch(id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p(id))'
  const orphan = (pid) => ({ sql: 'INSERT INTO ch(pid) VALUES (?)', args: [pid] })
  const server = createFakeHranaServer({ token: TOKEN })
  server.db.exec(schema)
  const config = { url: DB_URL, authToken: TOKEN, fetch: server.fetch }
  const loader = loadLibsql().createLibsqlLoader(config)
  await loader.atomic([orphan(1)])
  const [single] = await loader.independent([orphan(2)])
  assert.ok(!isSqlError(single), 'the loader writes a child before its parent')
  assert.ok(server.stats.bodies.length === 2 && server.stats.bodies.every((body) => !JSON.stringify(body).includes('foreign_keys=ON') && body.requests[0].batch.steps[0].stmt.sql === 'PRAGMA foreign_keys=OFF'), 'the loader never sends foreign_keys=ON')
  const [refusedRow] = await createLibsqlDriver(config).independent([orphan(3)])
  assert.ok(isSqlError(refusedRow) && refusedRow.code === 'constraint', 'the app driver still refuses an orphan')
  server.close()
  const refusing = createFakeHranaServer({ token: TOKEN, failPragma: true })
  refusing.db.exec(schema)
  await assert.rejects(loadLibsql().createLibsqlLoader({ ...config, fetch: refusing.fetch }).atomic([orphan(4)]), isSqlError)
  assert.equal(Number(refusing.db.prepare('SELECT count(*) AS n FROM ch').get().n), 0, 'a refused pragma runs nothing')
  refusing.close()
}

const LOADER_NAMES = /\b(?:createLibsqlLoader|independentBatchRequest|atomicBatchRequest)\b/
const LOADER_ALLOWED = new Set(['lib/sql/libsqlDriver.ts', 'lib/sql/hrana.ts', 'lib/dbCopy.ts'])
const loaderOffenders = (files) => files.filter(([name, text]) => !LOADER_ALLOWED.has(name) && LOADER_NAMES.test(text)).map(([name]) => name)

function sourceFiles(root, prefix = '') {
  return fs.readdirSync(path.join(root, prefix), { withFileTypes: true }).flatMap((entry) => {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name
    return entry.isDirectory() ? sourceFiles(root, name) : /\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name) ? [[name, fs.readFileSync(path.join(root, name), 'utf8')]] : []
  })
}

function loaderSweep() {
  const files = sourceFiles(path.join(__dirname, '../src'))
  assert.ok(files.length > 200 && files.some(([name]) => name === 'lib/sql/libsqlDriver.ts'), 'the sweep reads the whole of src')
  assert.deepEqual(loaderOffenders(files), [], 'only the copy tool may use the loader')
  assert.deepEqual(loaderOffenders([['routes/sales.ts', 'const d = createLibsqlLoader(config)'], ['lib/db.ts', "atomicBatchRequest(s, false, false)"], ['lib/dbCopy.ts', 'createLibsqlLoader(c)']]), ['routes/sales.ts', 'lib/db.ts'], 'positive control: a planted app call is found')
}

/** lib/db.ts alone (its one import is a re-export no check here uses), for D1Compat over the facade. */
function loadDb() {
  const ts = require('typescript')
  const source = fs.readFileSync(path.join(__dirname, '../src/lib/db.ts'), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', js)(() => ({}), mod, mod.exports)
  return mod.exports
}

function loadFacade() {
  const ts = require('typescript')
  const source = fs.readFileSync(path.join(__dirname, '../src/lib/sql/d1Facade.ts'), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const mod = { exports: {} }
  const base = loadLibsql()
  new Function('require', 'module', 'exports', js)(() => base, mod, mod.exports)
  return mod.exports
}

/** A COMMIT that failed is definite only if the ROLLBACK after it succeeded: otherwise the transaction ended some other way and may have committed. */
async function failedCommitCheck() {
  const { D1Compat } = loadDb()
  const { createD1Facade } = loadFacade()
  const commitFails = (commitError, rollbackError) => (steps) => {
    const results = Array.from({ length: steps }, () => okStmt)
    const errors = new Array(steps).fill(null)
    results[steps - 2] = null
    errors[steps - 2] = commitError
    if (rollbackError) {
      results[steps - 1] = null
      errors[steps - 1] = rollbackError
    }
    return batchAnswer(results, errors)
  }
  const gone = { message: 'SQLite error: cannot rollback - no transaction is active', code: 'SQLITE_ERROR' }
  const busy = { message: 'SQLite error: database is locked', code: 'SQLITE_BUSY' }
  const send = async (make) => {
    let sends = 0
    const driver = createLibsqlDriver({ url: DB_URL, authToken: TOKEN, fetch: (url, init) => { sends += 1; return crafted(make)(url, init) } })
    const error = await new D1Compat(createD1Facade(driver)).batch([{ sql: 'INSERT INTO c_plain(v) VALUES (?)', params: ['x'] }]).then(() => null, (failure) => failure)
    return { sends, error }
  }
  for (const [label, commitError] of [['busy', busy], ['unnamed', { message: 'commit failed', code: null }]]) {
    const { sends, error } = await send(commitFails(commitError, gone))
    assert.equal(error.code, 'outcome_unknown', `F1 ${label}: a failed COMMIT with no transaction left is not a definite failure`)
    assert.equal(sends, 1, `F1 ${label}: the write is sent once`)
  }
  const rolledBack = await send(commitFails(busy, null))
  assert.ok(rolledBack.error.code === 'busy' && rolledBack.sends > 1, 'a rolled-back busy COMMIT is still definite and sent again')
  const violated = await send(commitFails({ message: 'SQLite error: FOREIGN KEY constraint failed', code: 'SQLITE_CONSTRAINT_FOREIGNKEY' }, null))
  assert.equal(violated.error.code, 'constraint')
}

/** An error that does not prove the write did not run is outcome_unknown. */
async function unprovenFailureCheck() {
  const server = createFakeHranaServer({ token: TOKEN })
  server.db.exec(plainSchema[0])
  const driver = createLibsqlDriver({ url: DB_URL, authToken: TOKEN, fetch: server.fetch })
  const outcomes = async (fault, sql) => {
    const stmt = { sql, args: [] }
    server.next(fault)
    const [one] = await driver.independent([stmt])
    server.next(fault)
    const all = await driver.atomic([stmt]).then(() => null, (error) => error)
    return [one, all]
  }
  const write = "INSERT INTO c_plain(v) VALUES ('never')"
  const unproven = [
    { echo: 'stream expired', code: 'STREAM_EXPIRED' }, { echo: 'response too large', code: 'RESPONSE_TOO_LARGE' }, { echo: 'the request was blocked' },
    { echo: 'internal', code: 'INTERNAL' }, { status: 408 }, { status: 499 }, { status: 500 }, { status: 502, body: '<p>blocked by the proxy</p>' }, { status: 503, body: 'quota' },
  ]
  for (const fault of unproven) {
    for (const error of await outcomes(fault, write)) assert.equal(error.code, 'outcome_unknown', `F2 ${JSON.stringify(fault)} gave ${error.code}`)
    for (const error of await outcomes(fault, 'SELECT 1 AS n')) assert.ok(error.code !== 'outcome_unknown', `a read is never outcome_unknown: ${JSON.stringify(fault)}`)
  }
  for (const [fault, code] of [[{ echo: 'x', code: 'BLOCKED' }, 'quota_blocked'], [{ status: 403, body: 'blocked' }, 'quota_blocked'], [{ echo: 'SQLite error: database is locked', code: 'SQLITE_BUSY' }, 'outcome_unknown'], [{ echo: 'SQLite error: near "x": syntax error', code: 'SQLITE_ERROR' }, 'syntax_schema'], [{ status: 429 }, 'busy'], [{ status: 401 }, 'unknown']]) {
    for (const error of await outcomes(fault, write)) assert.equal(error.code, code, `a definite answer stays definite: ${JSON.stringify(fault)}`)
  }
  const stepFails = createLibsqlDriver({ url: DB_URL, authToken: TOKEN, fetch: crafted((steps) => batchAnswer([okStmt, null].slice(0, steps), [null, { message: 'upstream gave up', code: null }])) })
  const [step] = await stepFails.independent([{ sql: write, args: [] }])
  assert.equal(step.code, 'outcome_unknown', 'an unnamed failure of a single write proves nothing')
  assert.equal(Number(server.db.prepare('SELECT count(*) AS n FROM c_plain').get().n), 0)
  server.close()
}

/**
 * P2-3: the server applies a single write, then answers that its commit failed (it was waiting for storage, or storage failed).
 * Nothing proves the write did not land, so it is unknown and sent once.
 */
const commitFailsAfterLanding = (server, failure) => {
  let sends = 0
  const fetch = async (url, init) => {
    sends += 1
    const response = await server.fetch(url, init)
    const answer = await response.json()
    const steps = JSON.parse(init.body).requests[0].batch.steps
    const { step_results: results, step_errors: errors } = answer.results[0].response.result
    if (/^BEGIN/.test(steps[1].stmt.sql)) {
      results[steps.length - 2] = null
      errors[steps.length - 2] = failure
      results[steps.length - 1] = null
      errors[steps.length - 1] = { message: 'SQLite error: cannot rollback - no transaction is active', code: 'SQLITE_ERROR' }
    } else {
      results[1] = null
      errors[1] = failure
    }
    return Response.json(answer)
  }
  return { fetch, sends: () => sends }
}

async function singleWriteCheck() {
  const { createD1Facade } = loadFacade()
  const wrong = []
  for (const code of ['SQLITE_BUSY', 'SQLITE_IOERR_WRITE', 'SQLITE_FULL', 'SQLITE_INTERNAL']) {
    const server = createFakeHranaServer({ token: TOKEN })
    server.db.exec(plainSchema[0])
    const landed = commitFailsAfterLanding(server, { message: `SQLite error: ${code}`, code })
    const facade = createD1Facade(createLibsqlDriver({ url: DB_URL, authToken: TOKEN, fetch: landed.fetch }))
    const error = await facade.prepare('INSERT INTO c_plain(v) VALUES (?)').bind(code).run().then(() => null, (failure) => failure)
    const rows = Number(server.db.prepare('SELECT count(*) AS n FROM c_plain').get().n)
    if (error?.code !== 'outcome_unknown' || landed.sends() !== 1 || rows !== 1) wrong.push(`${code}: ${error?.code}, sent ${landed.sends()}, rows ${rows}`)
    server.close()
  }
  assert.deepEqual(wrong, [], 'P2-3: a single write that may have landed is unknown and not sent again')

  const locked = createFakeHranaServer({ token: TOKEN })
  locked.db.exec(plainSchema[0])
  const release = locked.holdWriteLock()
  setTimeout(release, 120)
  const facade = createD1Facade(createLibsqlDriver({ url: DB_URL, authToken: TOKEN, fetch: locked.fetch }))
  await facade.prepare('INSERT INTO c_plain(v) VALUES (?)').bind('waited').run()
  assert.deepEqual(locked.db.prepare('SELECT v FROM c_plain').all().map((row) => row.v), ['waited'], 'a write the lock refused before it began still waits its turn')
  locked.close()
}

/** P2-5: one call that keeps finding the database busy ends within one time limit and a few requests, with no second round. */
async function busyLimitCheck() {
  const { D1Compat } = loadDb()
  const { createD1Facade } = loadFacade()
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const attempt = async (make) => {
    const server = createFakeHranaServer({ token: TOKEN })
    server.db.exec(plainSchema[0])
    const release = server.holdWriteLock()
    let sends = 0
    const driver = createLibsqlDriver({ url: DB_URL, authToken: TOKEN, fetch: (url, init) => make(server, (sends += 1), url, init) })
    const started = performance.now()
    const error = await new D1Compat(createD1Facade(driver)).prepare('INSERT INTO c_plain(v) VALUES (?)').run(['x']).then(() => null, (failure) => failure)
    const ms = performance.now() - started
    release()
    server.close()
    return { code: error?.code, sends, ms }
  }
  const quick = await attempt((server, n, url, init) => server.fetch(url, init))
  assert.ok(quick.code === 'busy' && quick.sends <= 6, `P2-5: a busy call sends at most 6 requests, sent ${quick.sends} (${quick.code})`)
  const slow = await attempt(async (server, n, url, init) => { await pause(2000); return server.fetch(url, init) })
  assert.ok(slow.code === 'busy' && slow.ms < 8000 && slow.sends <= 4, `P2-5: a slow busy call gives up, took ${Math.round(slow.ms)} ms in ${slow.sends} requests (${slow.code})`)
  const hung = await attempt(async (server, n, url, init) => {
    if (n > 1) return hang(url, init)
    await pause(2000)
    return server.fetch(url, init)
  })
  assert.ok(hung.code === 'outcome_unknown' && hung.ms < 10_500, `P2-5: a try that hangs ends at the call's limit, took ${Math.round(hung.ms)} ms (${hung.code})`)
}

/** F17: the request body carries shop data, so it is never followed to a host that was not checked; the answer proves nothing. */
async function redirectCheck() {
  const inits = []
  const driver = createLibsqlDriver({ url: DB_URL, authToken: TOKEN, fetch: async (url, init) => { inits.push(init); return new Response('', { status: 307, headers: { location: 'https://elsewhere.example.com/v3/pipeline' } }) } })
  const [write, read] = await driver.independent([plainInsert('redirected'), { sql: 'SELECT 1 AS n', args: [] }])
  assert.equal(write.code, 'outcome_unknown', 'F17: a redirected write is unknown')
  assert.equal(read.code, 'network')
  assert.ok(inits.length === 1 && inits[0].redirect === 'manual', 'redirects are not followed')
}

async function main() {
  await redirectCheck()
  console.log('PASS a redirect is not followed and leaves a write unknown')
  await failedCommitCheck()
  console.log('PASS a failed COMMIT is definite only when the ROLLBACK after it succeeded, and is not sent again otherwise')
  await singleWriteCheck()
  console.log('PASS a single write follows the batch rule: unknown unless nothing can have been written; a refused lock still waits')
  await unprovenFailureCheck()
  console.log('PASS an error that does not prove nothing happened is outcome_unknown for a write')
  await busyLimitCheck()
  console.log('PASS a busy call has one time limit and no second round')

  for (const protocol of ['v3', 'v2']) console.log(`PASS the contract passed ${await protocolCheck(protocol)} checks on a server that answers only ${protocol}`)
  await assert.rejects(protocolCheck('v2', { versions: ['v3'] }))
  assert.throws(() => createLibsqlDriver({ url: DB_URL, authToken: TOKEN, fetch: () => {}, protocol: 'v1' }), /protocol must be v2 or v3/)
  console.log('PASS a v2 driver against a v3-only server is refused, and an unknown protocol is refused at construction')

  const locked = libsqlBackend()
  await readOnlyTakesNoLockCheck(locked)
  const real = locked.driver
  locked.driver = { ...real, atomic: (stmts) => real.atomic(stmts) }
  await assert.rejects(readOnlyTakesNoLockCheck(locked), (error) => error.name === 'AssertionError' && /takes no write lock/.test(error.message))
  await locked.close()
  console.log('PASS a read-only batch answers while the write lock is held; a driver that ignores the option is refused')

  await loaderCheck()
  loaderSweep()
  console.log('PASS the loader sends no foreign_keys=ON and nothing in src but the copy tool may call it')

  const backend = libsqlBackend()
  const { passed } = await runContract(backend, { log: (line) => checkNames.push(line.replace(/^PASS [^:]*: /, '')) })
  assert.ok(passed >= 20, `${passed} checks ran`)
  assert.equal(backend.server.openStreams(), 0, 'every stream was closed')
  assert.equal(backend.server.db.isTransaction, false, 'no transaction is left open')
  assert.ok(backend.server.stats.authorizations.length > 20 && backend.server.stats.authorizations.every((value) => value === `Bearer ${TOKEN}`))
  assert.ok(backend.server.stats.bodies.every((body) => body.baton === null && body.requests.length === 2 && body.requests[0].type === 'batch' && body.requests[0].batch.steps[0].stmt.sql === 'PRAGMA foreign_keys=ON' && body.requests[0].batch.steps[0].condition === undefined && body.requests.at(-1).type === 'close'))
  console.log(`PASS the contract passed ${passed} checks; streams closed, no open transaction, token sent on every request`)

  await red('a fake that ignores batch conditions', /atomic: statement 0 failing/, { server: { ignoreConditions: true } })
  await red('a driver that omits PRAGMA foreign_keys=ON', /foreign key/, {
    wrapFetch: (fetch) => (url, init) => {
      const body = JSON.parse(init.body)
      for (const request of body.requests) if (request.type === 'batch') request.batch.steps[0].stmt.sql = 'SELECT 1'
      return fetch(url, { ...init, body: JSON.stringify(body) })
    },
  })
  await red('an atomic that is not atomic', /atomic: statement 1 failing/, {
    mutate: (real) => ({
      ...real,
      async atomic(stmts) {
        const results = []
        for (const [index, one] of stmts.entries()) {
          const [out] = await real.independent([one])
          if (isSqlError(out)) throw out.atStep(index)
          results.push(out)
        }
        return results
      },
    }),
  })
  await red('an independent that is one atomic batch', /independent: one failing statement/, {
    mutate: (real) => ({ ...real, async independent(stmts) { try { return await real.atomic(stmts) } catch (error) { return stmts.map(() => error) } } }),
  })
  await red('guard codes lost', /guard: RAISE/, {
    mutate: (real) => ({
      ...real,
      async independent(stmts) {
        return (await real.independent(stmts)).map((out) => (isSqlError(out) && out.code === 'guard' ? new out.constructor({ code: 'unknown', retryable: out.retryable, raw: out.raw }) : out))
      },
    }),
  })
  await red('a wrong step index', /atomic: statement 1 failing/, { mutate: (real) => ({ ...real, async atomic(stmts) { try { return await real.atomic(stmts) } catch (error) { throw error.atStep(0) } } }) })

  const dropped = libsqlBackend()
  await dropped.setup(['CREATE TABLE c_plain(id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)'])
  await droppedWriteCheck(dropped.driver, dropped)
  dropped.server.next({ drop: 'before' })
  const [notSent] = await dropped.driver.independent([{ sql: 'INSERT INTO c_plain(v) VALUES (?)', args: ['never-arrived'] }])
  assert.ok(isSqlError(notSent) && notSent.code === 'outcome_unknown', 'the driver cannot tell a request that never arrived from one that did')
  assert.deepEqual(await dropped.raw("SELECT v FROM c_plain WHERE v = 'never-arrived'"), [])
  dropped.server.next({ drop: 'after' })
  const [read] = await dropped.driver.independent([{ sql: 'SELECT count(*) AS n FROM c_plain', args: [] }])
  assert.ok(isSqlError(read) && read.code === 'network' && read.retryable === true, 'a dropped read is retryable by the caller')
  const retrying = {
    ...dropped.driver,
    async independent(stmts) {
      const out = await dropped.driver.independent(stmts)
      return out.some((one) => isSqlError(one) && one.code === 'outcome_unknown') ? dropped.driver.independent(stmts) : out
    },
  }
  await assert.rejects(droppedWriteCheck(retrying, dropped), (error) => error.name === 'AssertionError')
  await dropped.close()
  console.log('PASS a dropped write is outcome_unknown, sent once and applied once; a driver that retries it is refused')

  const refusedPragma = libsqlBackend({ server: { failPragma: true } })
  await refusedPragma.setup(plainSchema)
  await preludeFailureCheck(refusedPragma)
  await refusedPragma.close()
  const ignoresPragma = libsqlBackend({ server: { failPragma: true }, wrapFetch: ungated })
  await ignoresPragma.setup(plainSchema)
  await assert.rejects(preludeFailureCheck(ignoresPragma), (error) => error.name === 'AssertionError' && /nothing was written/.test(error.message))
  await ignoresPragma.close()
  console.log('PASS a refused foreign-key pragma writes nothing in atomic and independent and fails truthfully; a driver whose steps do not wait for it is refused')

  const skipped = libsqlBackend({ server: { skipCommit: true } })
  await skipped.setup(plainSchema)
  await skippedCommitCheck(skipped)
  await skipped.close()
  console.log('PASS a skipped COMMIT step is a failure with nothing saved, not a success')

  const neutral = await neutralTextCheck()
  console.log(`PASS ${neutral} distinct driver-written error texts contain no word the app's text checks act on; retryable follows the kind; legacyTextRetry is never set`)

  const wire = libsqlBackend()
  await readOnlyWireCheck(wire)
  await wire.close()
  const ignoring = libsqlBackend()
  const realDriver = ignoring.driver
  ignoring.driver = { ...realDriver, atomic: (stmts) => realDriver.atomic(stmts) }
  await assert.rejects(readOnlyWireCheck(ignoring), (error) => error.name === 'AssertionError' && /readOnly picks the deferred BEGIN/.test(error.message))
  await ignoring.close()
  console.log('PASS readOnly sends BEGIN DEFERRED and the default BEGIN IMMEDIATE; a driver that ignores the option is refused')

  const withFlag = (patch) => (real) => ({
    ...real,
    async independent(stmts) { return (await real.independent(stmts)).map((out) => (isSqlError(out) ? patch(out) : out)) },
    async atomic(stmts, options) { try { return await real.atomic(stmts, options) } catch (error) { throw patch(error) } },
  })
  const rebuild = (error, change) => new error.constructor({ code: error.code, retryable: error.retryable, raw: error.raw, guardCode: error.guardCode, stepIndex: error.stepIndex, legacyTextRetry: error.legacyTextRetry, ...change })
  await red('a driver that sets legacyTextRetry', /retryable: false for every deterministic/, { mutate: withFlag((error) => rebuild(error, { legacyTextRetry: true })) })
  await red('a driver that marks outcome_unknown retryable', /a lost answer/, { mutate: withFlag((error) => (error.code === 'outcome_unknown' ? rebuild(error, { retryable: true }) : error)) })

  const server = createFakeHranaServer()
  server.db.exec("CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE ch(id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p(id)); CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE lg(note TEXT); CREATE TRIGGER t_ai AFTER INSERT ON t BEGIN INSERT INTO lg VALUES (new.v); END")
  const answer = async (response) => response.json()

  assert.equal((await send(server, { baton: null, requests: [closeRequest] }, 'wrong')).status, 401)
  assert.equal((await server.fetch('https://x.test/v1/pipeline', { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: '{}' })).status, 404)
  assert.equal((await server.fetch('https://x.test/v3/pipeline', { method: 'GET', headers: { Authorization: `Bearer ${TOKEN}` } })).status, 405)

  const conditions = await answer(await send(server, { baton: null, requests: [{ type: 'batch', batch: { steps: [
    { stmt: { sql: 'SELECT 1', args: [], want_rows: true } },
    { stmt: { sql: 'SELECT * FROM missing', args: [], want_rows: true }, condition: { type: 'ok', step: 0 } },
    { stmt: { sql: 'SELECT 3', args: [], want_rows: true }, condition: { type: 'ok', step: 1 } },
    { stmt: { sql: 'SELECT 4', args: [], want_rows: true }, condition: { type: 'error', step: 1 } },
    { stmt: { sql: 'SELECT 5', args: [], want_rows: true }, condition: { type: 'not', cond: { type: 'ok', step: 1 } } },
    { stmt: { sql: 'SELECT 6', args: [], want_rows: true }, condition: { type: 'and', conds: [{ type: 'ok', step: 0 }, { type: 'error', step: 1 }] } },
    { stmt: { sql: 'SELECT 7', args: [], want_rows: true }, condition: { type: 'or', conds: [{ type: 'ok', step: 1 }, { type: 'ok', step: 2 }] } },
    { stmt: { sql: 'SELECT 8', args: [], want_rows: true }, condition: { type: 'is_autocommit' } },
  ] } }, closeRequest] }))
  const { step_results: stepResults, step_errors: stepErrors } = conditions.results[0].response.result
  assert.deepEqual(stepResults.map((one) => one !== null), [true, false, false, true, true, true, false, true], 'ok / error / not / and / or / is_autocommit')
  assert.deepEqual(stepErrors.map((one) => one !== null), [false, true, false, false, false, false, false, false], 'only the failing step has an error; a skipped step has neither')
  assert.equal(stepErrors[1].code, 'SQLITE_UNKNOWN')
  assert.match(stepErrors[1].message, /no such table/)
  const forward = await answer(await send(server, { baton: null, requests: [{ type: 'batch', batch: { steps: [{ stmt: { sql: 'SELECT 1', args: [], want_rows: true }, condition: { type: 'ok', step: 0 } }] } }, closeRequest] }))
  assert.equal(forward.results[0].type, 'error', 'a condition may only look at an earlier step')
  console.log('PASS fake server: batch conditions, skipped steps, per-step errors')

  const first = await answer(await send(server, { baton: null, requests: [exec('BEGIN IMMEDIATE'), exec('INSERT INTO t(v) VALUES (?)', [text('open-txn')])] }))
  assert.ok(typeof first.baton === 'string', 'a pipeline without close keeps its stream and returns a baton')
  assert.equal(server.openStreams(), 1)
  const second = await answer(await send(server, { baton: first.baton, requests: [exec('SELECT count(*) AS n FROM t WHERE v = ?', [text('open-txn')]), closeRequest] }))
  assert.equal(second.results[0].response.result.rows[0][0].value, '1', 'the same baton sees the same transaction')
  assert.equal(second.baton, null)
  assert.equal(server.openStreams(), 0)
  assert.equal(server.db.isTransaction, false, 'closing the stream rolled the open transaction back')
  assert.equal(Number(server.db.prepare("SELECT count(*) AS n FROM t WHERE v = 'open-txn'").get().n), 0)
  assert.equal((await send(server, { baton: first.baton, requests: [closeRequest] })).status, 400, 'a closed baton is refused')
  assert.equal((await send(server, { baton: 'nothing', requests: [closeRequest] })).status, 400)
  console.log('PASS fake server: batons, a stream closed with an open transaction rolls it back')

  const orphan = (suffix) => exec('INSERT INTO ch(pid) VALUES (?)', [{ type: 'integer', value: suffix }])
  const off = await answer(await send(server, { baton: null, requests: [orphan('404'), closeRequest] }))
  assert.equal(off.results[0].type, 'ok', 'foreign keys start OFF on every stream')
  const on = await answer(await send(server, { baton: null, requests: [exec('PRAGMA foreign_keys=ON'), orphan('405'), closeRequest] }))
  assert.equal(on.results[1].type, 'error')
  assert.equal(on.results[1].error.code, 'SQLITE_CONSTRAINT')
  const again = await answer(await send(server, { baton: null, requests: [orphan('406'), closeRequest] }))
  assert.equal(again.results[0].type, 'ok', 'the next stream is OFF again')
  const inTxn = await answer(await send(server, { baton: null, requests: [exec('BEGIN IMMEDIATE'), exec('PRAGMA foreign_keys=ON'), orphan('407'), exec('ROLLBACK'), closeRequest] }))
  assert.equal(inTxn.results[2].type, 'ok', 'PRAGMA foreign_keys inside a transaction is a no-op, which is why the driver sends it first')
  console.log('PASS fake server: foreign_keys defaults to OFF per stream and is a no-op inside a transaction')

  const stmt = await answer(await send(server, { baton: null, requests: [
    exec('INSERT INTO t(id, v) VALUES (?, ?)', [{ type: 'integer', value: '9007199254740993' }, text('ខ្មែរ')]),
    exec('SELECT id, v, 1.5 AS f, NULL AS n, x\'00ff\' AS b, 2 AS v FROM t WHERE id = ?', [{ type: 'integer', value: '9007199254740993' }]),
    exec('UPDATE t SET v = v WHERE id = -1'),
    closeRequest,
  ] }))
  const [write, readBack, noop] = stmt.results.slice(0, 3).map((one) => one.response.result)
  assert.equal(write.affected_row_count, 1, 'affected_row_count counts the statement, not its trigger')
  assert.equal(write.rows_written, 2, 'rows_written counts trigger rows too')
  assert.equal(write.last_insert_rowid, '9007199254740993', 'last_insert_rowid is a string and the trigger does not replace it')
  assert.equal(typeof write.query_duration_ms, 'number')
  assert.deepEqual(readBack.cols.map((col) => col.name), ['id', 'v', 'f', 'n', 'b', 'v'], 'duplicate column names are kept in cols')
  assert.deepEqual(readBack.rows[0], [{ type: 'integer', value: '9007199254740993' }, { type: 'text', value: 'ខ្មែរ' }, { type: 'float', value: 1.5 }, { type: 'null' }, { type: 'blob', base64: 'AP8' }, { type: 'integer', value: '2' }], 'integers are strings, blobs are base64 without padding')
  assert.equal(readBack.affected_row_count, 0)
  assert.equal(readBack.last_insert_rowid, null)
  assert.equal(readBack.rows_read, 1)
  assert.deepEqual([noop.affected_row_count, noop.rows_written, noop.last_insert_rowid], [0, 0, null])
  console.log('PASS fake server: per-statement results and meta fields')

  // In a child process, because the refusal marks the whole process as failed.
  const standIn = (sql, setup = '') => {
    const code = `const { createFakeHranaServer } = require(${JSON.stringify(path.join(__dirname, 'harness', 'fake_hrana_server.cjs'))})
const server = createFakeHranaServer()
server.db.exec('CREATE TABLE two(n)')
${setup}
server.fetch('https://x.test/v3/pipeline', { method: 'POST', headers: { authorization: 'Bearer fake-hrana-token' }, body: JSON.stringify({ baton: null, requests: [{ type: 'execute', stmt: { sql: ${JSON.stringify(sql)}, args: [], want_rows: true } }, { type: 'close' }] }) })
  .then((response) => response.json())
  .then((body) => console.log(JSON.stringify({ type: body.results[0].type, rows: server.db.prepare('SELECT count(*) AS n FROM two').get().n })))`
    const one = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' })
    return { status: one.status, err: one.stderr, ...JSON.parse(one.stdout) }
  }
  for (const sql of ['INSERT INTO two VALUES (1); INSERT INTO two VALUES (2)', 'INSERT INTO two VALUES (1); INSERT INTO two VALUES (', 'INSERT INTO two VALUES (1);\n-- note\nSELECT 1']) {
    const one = standIn(sql)
    assert.deepEqual([one.status, one.type, one.rows], [1, 'error', 0], sql)
    assert.match(one.err, /the stand-in does not model two statements in one string/, sql)
  }
  for (const sql of ['INSERT INTO two VALUES (1)', 'INSERT INTO two VALUES (1);  ;\n-- note\n/* more */', "INSERT INTO two VALUES ('a; b')"]) {
    const one = standIn(sql)
    assert.deepEqual([one.status, one.type, one.rows], [0, 'ok', 1], sql)
  }
  const expected = standIn('INSERT INTO two VALUES (1); INSERT INTO two VALUES (2)', 'server.expectTwoStatements = true')
  assert.deepEqual([expected.status, expected.type, expected.rows, expected.err], [0, 'error', 0, ''], 'a caller that expects the refusal gets it quietly')
  console.log('PASS fake server: two statements in one string are refused loudly and nothing runs')
  server.close()

  console.log('\nall checks passed')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
