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
//  4. The fake itself behaves as the spec says where the suite leans on it: batch conditions and skipped steps, batons, a
//     per-stream foreign_keys default of OFF, per-statement results, meta fields, unpadded base64 blobs, auth and paths.
// Mutation hook: SQL_DRIVER_DIR points the loaders at another copy of src/lib/sql.
// Run: node scripts/test-sql-libsql-contract-pure.cjs
const assert = require('node:assert/strict')
const { libsqlBackend, TOKEN } = require('./harness/sql_libsql_backend.cjs')
const { runContract } = require('./harness/sql_driver_contract.cjs')
const { createFakeHranaServer } = require('./harness/fake_hrana_server.cjs')
const { loadLibsql } = require('./harness/sql_libsql_load.cjs')

const { isSqlError } = loadLibsql()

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

async function main() {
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

  const server = createFakeHranaServer()
  server.db.exec("CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE ch(id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p(id)); CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); CREATE TABLE lg(note TEXT); CREATE TRIGGER t_ai AFTER INSERT ON t BEGIN INSERT INTO lg VALUES (new.v); END")
  const answer = async (response) => response.json()

  assert.equal((await send(server, { baton: null, requests: [closeRequest] }, 'wrong')).status, 401)
  assert.equal((await server.fetch('https://x.test/v2/pipeline', { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: '{}' })).status, 404)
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
  assert.equal(stepErrors[1].code, 'SQLITE_ERROR')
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
  assert.equal(on.results[1].error.code, 'SQLITE_CONSTRAINT_FOREIGNKEY')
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
  server.close()

  console.log('\nall checks passed')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
