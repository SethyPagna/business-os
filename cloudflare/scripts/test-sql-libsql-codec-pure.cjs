// The Hrana v3 codec and the libSQL driver's own decisions, with a scripted fetch (no server, no network).
// Why: the driver must send what the spec says, read back what D1 would have returned, and never let the auth token reach any
// error text, log line or thrown object. The contract run against a fake server is test-sql-libsql-contract-pure.cjs.
//
// Checks, and the wrong implementation each rejects:
//  1. Encoding property test: integers (including 2^53, 2^60, int64 edges), floats, NULL, Khmer text, blobs (past the base64
//     chunk size) round-trip; a number at or above 2^63 goes as a float, not as an invalid integer string; booleans bind as 0/1,
//     a bigint beyond 2^53 and `undefined` are refused before any request is sent.
//  2. Request shape: every pipeline is [PRAGMA foreign_keys=ON, ..., close] with a null baton; `atomic` is one batch whose steps
//     are BEGIN IMMEDIATE, each statement conditioned on the step before, COMMIT on the last, ROLLBACK on not(COMMIT ok).
//  3. Decoding: duplicate column names (last wins), integers above 2^53 read back rounded as on D1, blobs as Uint8Array, meta.
//  4. Error mapping: BLOCKED and quota answers are quota_blocked and never retried; a request sent and then dropped is
//     outcome_unknown for a write and a retryable network error for a read, with exactly one request sent; a guard RAISE and a
//     json_extract guard carry guardCode (a RAISE text that merely mentions a quota stays a guard); step indexes from a batch.
//  5. The token (and the database URL) never appear in any surfaced string, in any scenario below; a leaky control proves the
//     search can find a planted marker.
// Mutation hook: SQL_DRIVER_DIR points the loader at another copy of src/lib/sql.
// Run: node scripts/test-sql-libsql-codec-pure.cjs
const assert = require('node:assert/strict')
const { loadLibsql } = require('./harness/sql_libsql_load.cjs')

const lib = loadLibsql()
const { createLibsqlDriver, encodeValue, decodeValue, bytesToBase64, base64ToBytes, isSqlError, toSqlValue } = lib

const MARKER_TOKEN = 'MARKER-TOKEN-7f3a9c41d2'
const MARKER_URL = 'libsql://marker-db-marker-org.turso.io'
const MARKER_HOST = 'marker-db-marker-org.turso.io'

let checks = 0
const check = async (name, fn) => {
  await fn()
  checks += 1
  console.log(`PASS ${name}`)
}

function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const json = (status, body) => new Response(JSON.stringify(body), { status })
const statementResult = (rows = [], names = ['n'], extra = {}) => ({ cols: names.map((name) => ({ name })), rows, affected_row_count: 0, last_insert_rowid: null, rows_read: 1, rows_written: 0, query_duration_ms: 0.25, ...extra })
const okExecute = (result = statementResult()) => ({ type: 'ok', response: { type: 'execute', result } })
const errorResult = (message, code = null) => ({ type: 'error', error: { message, code } })
const okClose = { type: 'ok', response: { type: 'close' } }
const pipeline = (...results) => json(200, { baton: null, base_url: null, results: [okExecute(), ...results, okClose] })
const everyRequest = (body, result) => json(200, { baton: null, base_url: null, results: body.requests.map((request) => (request.type === 'close' ? okClose : result)) })
const batchAnswer = (stepResults, stepErrors) => ({ type: 'ok', response: { type: 'batch', result: { step_results: stepResults, step_errors: stepErrors } } })
/** Every request is [batch, close]: the whole answer is the batch's step lists. */
const batchPipeline = (stepResults, stepErrors) => json(200, { baton: null, base_url: null, results: [batchAnswer(stepResults, stepErrors), okClose] })
const allOk = (steps, result = statementResult()) => batchPipeline(Array.from({ length: steps }, () => result), Array(steps).fill(null))
/** Step 0 (the pragma) answers ok; each later step answers the given error. */
const failing = (errors) => batchPipeline([statementResult(), ...errors.map(() => null)], [null, ...errors])

/** A fetch that records each request and answers with handler(body, call). */
function scripted(handler) {
  const calls = []
  const fetchImpl = async (url, init) => {
    const call = { url, init, body: JSON.parse(init.body) }
    calls.push(call)
    return handler(call.body, call)
  }
  return { fetch: fetchImpl, calls }
}

const driverOn = (fetchImpl, extra = {}) => createLibsqlDriver({ url: MARKER_URL, authToken: MARKER_TOKEN, fetch: fetchImpl, location: 'test', ...extra })
const select = (sql = 'SELECT 1 AS n', args = []) => ({ sql, args })
const insert = (args = ['x']) => ({ sql: 'INSERT INTO t(v) VALUES (?)', args })

/** Every string a surfaced error offers: own properties, message, stack and the cause chain. */
function surfaced(error, seen = new Set()) {
  if (error === null || typeof error !== 'object' || seen.has(error)) return typeof error === 'string' ? [error] : []
  seen.add(error)
  const out = [String(error.stack ?? ''), String(error.message ?? '')]
  for (const key of Object.getOwnPropertyNames(error)) {
    const value = error[key]
    out.push(key, typeof value === 'object' ? JSON.stringify(value, Object.getOwnPropertyNames(value ?? {})) ?? '' : String(value))
    if (key === 'cause') out.push(...surfaced(value, seen))
  }
  return out
}
const leaks = (error) => surfaced(error).some((text) => text.includes(MARKER_TOKEN) || text.includes(MARKER_HOST))

async function main() {
  await check('encoding: integers, int64 edges, floats, NULL, Khmer text and blobs round-trip through the wire shape', async () => {
    const edges = [0, 1, -1, 2 ** 31, -(2 ** 31), 2 ** 53 - 1, 2 ** 53, -(2 ** 53), 2 ** 60, 2 ** 63 - 1024, -(2 ** 63)]
    for (const value of edges) {
      const wire = encodeValue(value)
      assert.equal(wire.type, 'integer', `${value} is an integer`)
      assert.equal(wire.value, BigInt(value).toString(), 'the decimal string is exact')
      assert.equal(decodeValue(JSON.parse(JSON.stringify(wire))), value)
    }
    assert.deepEqual(encodeValue(2 ** 63), { type: 'float', value: 2 ** 63 }, '2^63 does not fit int64: float')
    assert.deepEqual(encodeValue(1e21), { type: 'float', value: 1e21 })
    assert.deepEqual(encodeValue(-0), { type: 'integer', value: '0' })
    for (const value of [0.1, -2.5, 1e300, 5e-324, Number.MAX_VALUE, 1.5e-7]) {
      const wire = encodeValue(value)
      assert.equal(wire.type, 'float')
      assert.equal(decodeValue(JSON.parse(JSON.stringify(wire))), value)
    }
    const next = rng(20261202)
    for (let i = 0; i < 4000; i += 1) {
      const magnitude = 2 ** Math.floor(next() * 70)
      const value = (next() < 0.5 ? -1 : 1) * Math.floor(next() * magnitude)
      const fractional = (next() < 0.4 ? value + next() : value) + 0
      const wire = encodeValue(fractional)
      assert.equal(wire.type, Number.isInteger(fractional) && Math.abs(fractional) < 2 ** 63 ? 'integer' : 'float', String(fractional))
      assert.equal(decodeValue(JSON.parse(JSON.stringify(wire))), fractional, String(fractional))
    }
    assert.deepEqual(encodeValue(null), { type: 'null' })
    assert.equal(decodeValue({ type: 'null' }), null)
    for (const text of ['សួស្តី ពិភពលោក', '', "it's \"quoted\"", 'line\nbreak', '🙂 mixed ខ្មែរ English', '\u0000nul']) {
      assert.equal(decodeValue(JSON.parse(JSON.stringify(encodeValue(text)))), text)
    }
    const bytes = rng(7)
    for (const length of [0, 1, 2, 3, 255, 0x6000 - 1, 0x6000, 0x6000 + 1, 70000]) {
      const blob = Uint8Array.from({ length }, () => Math.floor(bytes() * 256))
      const wire = encodeValue(blob)
      assert.equal(wire.type, 'blob')
      assert.deepEqual([...decodeValue(JSON.parse(JSON.stringify(wire)))], [...blob])
      assert.deepEqual([...base64ToBytes(bytesToBase64(blob).replace(/=+$/, ''))], [...blob], 'unpadded base64 (what the spec sends) decodes too')
    }
    assert.throws(() => encodeValue(Number.NaN), /SQL_TYPE_ERROR/)
    assert.throws(() => encodeValue(undefined), /SQL_TYPE_ERROR/)
  })

  await check('edge rules: booleans bind as 0/1, a safe bigint as an integer; an unsafe bigint, undefined and NaN are refused before any request', async () => {
    const { fetch, calls } = scripted(() => allOk(3))
    const driver = driverOn(fetch)
    await driver.independent([{ sql: 'INSERT INTO t VALUES (?, ?, ?)', args: [true, false, 123n] }, select('SELECT ?', [Number.MAX_SAFE_INTEGER])])
    const args = calls[0].body.requests[0].batch.steps[1].stmt.args
    assert.deepEqual(args, [{ type: 'integer', value: '1' }, { type: 'integer', value: '0' }, { type: 'integer', value: '123' }])
    const before = calls.length
    const refused = await driver.independent([{ sql: 'SELECT ?', args: [undefined] }, { sql: 'SELECT ?', args: [2n ** 60n] }, { sql: 'SELECT ?', args: [Number.NaN] }, { sql: 'SELECT ?', args: [{}] }])
    assert.equal(calls.length, before, 'nothing refused reaches the wire')
    assert.ok(refused.every((one) => isSqlError(one) && one.code === 'type' && one.retryable === false))
    await assert.rejects(driver.atomic([select(), { sql: 'SELECT ?', args: [undefined] }]), (error) => isSqlError(error) && error.code === 'type' && error.stepIndex === 1)
    assert.equal(calls.length, before, 'a refused atomic sends nothing')
    assert.throws(() => toSqlValue(undefined), (error) => isSqlError(error) && error.code === 'type')
  })

  await check('request shape: one batch whose step 0 is PRAGMA foreign_keys=ON and gates the rest, close last, null baton, bearer token; empty input sends nothing', async () => {
    const { fetch, calls } = scripted(() => allOk(3))
    const driver = driverOn(fetch)
    assert.deepEqual(await driver.independent([]), [])
    assert.deepEqual(await driver.atomic([]), [])
    assert.equal(calls.length, 0)
    await driver.independent([select('SELECT 1'), select('SELECT 2')])
    const [call] = calls
    assert.equal(call.url, 'https://marker-db-marker-org.turso.io/v3/pipeline', 'libsql:// becomes https://, path /v3/pipeline')
    assert.equal(call.init.method, 'POST')
    assert.equal(call.init.headers.authorization, `Bearer ${MARKER_TOKEN}`)
    assert.equal(call.body.baton, null)
    assert.deepEqual(call.body.requests.map((request) => request.type), ['batch', 'close'])
    const steps = call.body.requests[0].batch.steps
    assert.deepEqual(steps.map((step) => step.stmt.sql), ['PRAGMA foreign_keys=ON', 'SELECT 1', 'SELECT 2'])
    assert.deepEqual(steps.map((step) => step.condition), [undefined, { type: 'ok', step: 0 }, { type: 'ok', step: 0 }], 'each statement waits only for the pragma, never for a sibling')
    assert.ok(steps.every((step) => step.stmt.want_rows === true))
  })

  await check('atomic is one batch: pragma, BEGIN IMMEDIATE, each step conditioned on the one before, COMMIT on the last, ROLLBACK when BEGIN ran and COMMIT did not', async () => {
    const { fetch, calls } = scripted(() => allOk(6))
    const driver = driverOn(fetch)
    const out = await driver.atomic([insert(['a']), insert(['b'])])
    assert.equal(out.length, 2)
    assert.equal(calls.length, 1, 'one round trip')
    assert.deepEqual(calls[0].body.requests.map((request) => request.type), ['batch', 'close'])
    const steps = calls[0].body.requests[0].batch.steps
    assert.deepEqual(steps.map((step) => step.stmt.sql), ['PRAGMA foreign_keys=ON', 'BEGIN IMMEDIATE', 'INSERT INTO t(v) VALUES (?)', 'INSERT INTO t(v) VALUES (?)', 'COMMIT', 'ROLLBACK'])
    assert.deepEqual(steps.map((step) => step.condition), [undefined, { type: 'ok', step: 0 }, { type: 'ok', step: 1 }, { type: 'ok', step: 2 }, { type: 'ok', step: 3 }, { type: 'and', conds: [{ type: 'ok', step: 1 }, { type: 'not', cond: { type: 'ok', step: 4 } }] }])
    assert.deepEqual(steps[2].stmt.args, [{ type: 'text', value: 'a' }])
  })

  await check('a refused pragma: atomic and independent fail with the server text, no step index, and nothing else was asked to run', async () => {
    const refused = { message: 'SQLite error: not authorized', code: 'SQLITE_ERROR' }
    const answer = (steps) => batchPipeline([null, ...Array(steps - 1).fill(null)], [refused, ...Array(steps - 1).fill(null)])
    const driver = driverOn(scripted((body) => answer(body.requests[0].batch.steps.length)).fetch)
    const out = await driver.independent([insert(), select()])
    assert.ok(out.every((one) => isSqlError(one) && one.raw === `libsql: ${refused.message}` && one.retryable === false))
    await assert.rejects(driver.atomic([insert(), insert()]), (error) => isSqlError(error) && error.raw === `libsql: ${refused.message}` &&error.stepIndex === undefined && error.retryable === false)
    const skippedPragma = driverOn(scripted((body) => batchPipeline(Array(body.requests[0].batch.steps.length).fill(null), Array(body.requests[0].batch.steps.length).fill(null))).fetch)
    await assert.rejects(skippedPragma.atomic([insert()]), (error) => isSqlError(error) && error.code === 'unknown' && !/may or may not/.test(error.raw))
  })

  await check('decoding: duplicate columns (last wins), integers above 2^53 rounded as D1 does, blobs as Uint8Array, meta fields', async () => {
    const result = {
      cols: [{ name: 'x' }, { name: 'x' }, { name: 'big' }, { name: 'raw' }, { name: 'f' }, { name: 'nothing' }, { name: 't' }],
      rows: [[{ type: 'integer', value: '1' }, { type: 'integer', value: '3' }, { type: 'integer', value: '9007199254740993' }, { type: 'blob', base64: 'AAH/' }, { type: 'float', value: 1.5 }, { type: 'null' }, { type: 'text', value: 'ខ្មែរ' }]],
      affected_row_count: 4,
      last_insert_rowid: '9000',
      rows_read: 11,
      rows_written: 3,
      query_duration_ms: 1.5,
    }
    const { fetch } = scripted(() => batchPipeline([statementResult(), result], [null, null]))
    const [one] = await driverOn(fetch, { location: 'sin' }).independent([select()])
    assert.deepEqual(Object.keys(one.rows[0]), ['x', 'big', 'raw', 'f', 'nothing', 't'])
    assert.equal(one.rows[0].x, 3)
    assert.equal(one.rows[0].big, 9007199254740992, 'D1 reads 9007199254740993 back as 9007199254740992 too')
    assert.ok(one.rows[0].raw instanceof Uint8Array)
    assert.deepEqual([...one.rows[0].raw], [0, 1, 255])
    assert.deepEqual([one.rows[0].f, one.rows[0].nothing, one.rows[0].t], [1.5, null, 'ខ្មែរ'])
    assert.deepEqual(one.meta, { rowsRead: 11, rowsWritten: 3, durationMs: 1.5, changes: 4, changesCountTriggers: false, lastRowId: 9000, servedBy: 'libsql:sin' })
    const bare = { cols: [], rows: [], affected_row_count: 0 }
    const [empty] = await driverOn(scripted(() => batchPipeline([statementResult(), bare], [null, null])).fetch).independent([select()])
    assert.deepEqual(empty.meta, { rowsRead: null, rowsWritten: null, durationMs: null, changes: 0, changesCountTriggers: false, lastRowId: null, servedBy: 'libsql:test' })
  })

  await check('quota: BLOCKED answers (pipeline error or HTTP 403) are quota_blocked and never retried', async () => {
    for (const handler of [
      (body) => everyRequest(body, errorResult('Blocked: the database exceeded its monthly row reads quota', 'BLOCKED')),
      (body) => everyRequest(body, errorResult('the database cannot be used right now', 'BLOCKED')),
      () => json(403, { error: 'Blocked: monthly reads quota exceeded' }),
    ]) {
      const { fetch, calls } = scripted(handler)
      const driver = driverOn(fetch)
      const [read, write] = await driver.independent([select(), insert()])
      for (const one of [read, write]) {
        assert.ok(isSqlError(one))
        assert.equal(one.code, 'quota_blocked')
        assert.equal(one.retryable, false)
      }
      await assert.rejects(driver.atomic([insert()]), (error) => isSqlError(error) && error.code === 'quota_blocked' && error.retryable === false)
      assert.equal(calls.length, 2, 'one request per call, no retry')
    }
  })

  await check('dropped request: a write is outcome_unknown, a read is a retryable network error, and the driver sends exactly one request', async () => {
    const drops = {
      'fetch rejects': () => { throw new TypeError('fetch failed') },
      'HTTP 502': () => new Response('Bad Gateway', { status: 502 }),
      'HTTP 504': () => new Response('', { status: 504 }),
      'not JSON': () => new Response('<html>', { status: 200 }),
      'wrong shape': () => json(200, { nothing: true }),
    }
    for (const [name, handler] of Object.entries(drops)) {
      const { fetch, calls } = scripted(handler)
      const driver = driverOn(fetch)
      const [read, write] = await driver.independent([select(), insert()])
      assert.ok(isSqlError(read) && read.code === 'network' && read.retryable === true, `${name}: read`)
      assert.ok(isSqlError(write) && write.code === 'outcome_unknown' && write.retryable === false, `${name}: write`)
      await assert.rejects(driver.atomic([select(), insert()]), (error) => isSqlError(error) && error.code === 'outcome_unknown' && error.retryable === false, `${name}: atomic write`)
      await assert.rejects(driver.atomic([select()]), (error) => isSqlError(error) && error.code === 'network' && error.retryable === true, `${name}: atomic read`)
      assert.equal(calls.length, 3, `${name}: three calls, three requests, no retry`)
    }
    const { fetch } = scripted(() => new Response('', { status: 429 }))
    const [busy] = await driverOn(fetch).independent([insert()])
    assert.ok(isSqlError(busy) && busy.code === 'busy' && busy.retryable === true, '429 was refused before it ran: retryable even for a write')
  })

  // The public server can answer 400 after steps have run, and no recorded refusal came as HTTP 400, so no 400 body proves anything.
  await check('HTTP 400: a request that held a write is outcome_unknown whatever the body says; a read keeps its class', async () => {
    const bodies = [
      ['{"error":"the stream has expired or never existed"}', 'unknown'],
      ['{"error":"SQLite error: no such table: t"}', 'unknown'],
      ['{"error":"database blocked"}', 'quota_blocked'],
      ['', 'unknown'],
    ]
    for (const [body, readCode] of bodies) {
      const { fetch, calls } = scripted(() => new Response(body, { status: 400 }))
      const driver = driverOn(fetch)
      const [read, write] = await driver.independent([select(), insert()])
      assert.equal(read.code, readCode, `${body}: read`)
      assert.ok(write.code === 'outcome_unknown' && write.retryable === false, `${body}: write ${write.code}`)
      const [alone] = await driver.independent([insert()])
      assert.equal(alone.code, 'outcome_unknown', `${body}: lone write`)
      await assert.rejects(driver.atomic([select(), insert()]), (error) => error.code === 'outcome_unknown', `${body}: atomic write`)
      await assert.rejects(driver.atomic([select()]), (error) => error.code === readCode, `${body}: atomic read`)
      assert.equal(calls.length, 4, `${body}: never sent again`)
    }
    for (const [status, code] of [[401, 'unknown'], [403, 'unknown'], [404, 'unknown'], [413, 'too_large'], [429, 'busy']]) {
      const [write] = await driverOn(scripted(() => new Response('', { status })).fetch).independent([insert()])
      assert.equal(write.code, code, `HTTP ${status} on a write`)
    }
  })

  await check('fetch is called as a plain function (workerd throws "Illegal invocation" when it is called as a method of another object)', async () => {
    const seen = []
    const strictFetch = function plainOnly(url, init) {
      if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation')
      seen.push(init.method)
      return Promise.resolve(allOk(3))
    }
    const driver = driverOn(strictFetch)
    const [one, two] = await driver.independent([select(), select()])
    assert.ok(!isSqlError(one) && !isSqlError(two))
    await driver.atomic([select()]).then(() => assert.fail('the 3-step answer cannot satisfy a 5-step atomic batch'), () => {})
    assert.deepEqual(seen, ['POST', 'POST'], 'both modes reached the injected fetch')
    const method = { fetch: strictFetch }
    await assert.rejects(Promise.resolve().then(() => method.fetch('x', { method: 'POST' })), /Illegal invocation/, 'control: the fetch used here does throw when called as a method')
  })

  await check('timeout: every request carries a signal (default 10 s, overridable); a request that ran out of time is outcome_unknown for a write and retryable for a read; a bad value is refused', async () => {
    assert.equal(lib.LIBSQL_DEFAULT_TIMEOUT_MS, 10000)
    const signals = []
    const quick = scripted((body, call) => { signals.push(call.init.signal); return allOk(2) })
    await driverOn(quick.fetch).independent([select()])
    assert.ok(signals[0] instanceof AbortSignal && !signals[0].aborted, 'the default timeout is armed')
    const hang = (url, init) => new Promise((resolve, reject) => {
      const keepAlive = setInterval(() => {}, 50)
      init.signal.addEventListener('abort', () => { clearInterval(keepAlive); reject(init.signal.reason) })
    })
    const slow = driverOn(hang, { timeoutMs: 15 })
    const [read, write] = await slow.independent([select(), insert()])
    assert.ok(isSqlError(read) && read.code === 'network' && read.retryable === true)
    assert.ok(isSqlError(write) && write.code === 'outcome_unknown' && write.retryable === false)
    await assert.rejects(slow.atomic([insert()]), (error) => isSqlError(error) && error.code === 'outcome_unknown')
    await assert.rejects(slow.atomic([select()]), (error) => isSqlError(error) && error.code === 'network' && error.retryable === true)
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) assert.throws(() => driverOn(hang, { timeoutMs: bad }), /timeoutMs/)
  })

  await check('which statements count as writes: WITH ... INSERT, PRAGMA and unknown text are writes; SELECT, EXPLAIN and a read-only WITH are reads', async () => {
    const cases = [
      ['SELECT 1', 'read'], ['  select * from t', 'read'], ['EXPLAIN QUERY PLAN SELECT 1', 'read'], ['WITH a AS (SELECT 1) SELECT * FROM a', 'read'],
      ['INSERT INTO t VALUES (1)', 'write'], ['WITH a AS (SELECT 1) INSERT INTO t SELECT * FROM a', 'write'], ['PRAGMA foreign_keys=OFF', 'write'],
      ['UPDATE t SET v = 1', 'write'], ['DELETE FROM t', 'write'], ['-- note\nINSERT INTO t VALUES (1)', 'write'], ['VACUUM', 'write'],
    ]
    const { fetch } = scripted(() => { throw new TypeError('fetch failed') })
    const driver = driverOn(fetch)
    for (const [sql, kind] of cases) {
      const [one] = await driver.independent([select(sql)])
      assert.equal(one.code, kind === 'read' ? 'network' : 'outcome_unknown', sql)
    }
  })

  await check('guards: a RAISE text and a json_extract path guard carry guardCode; a RAISE that mentions a quota is still a guard; ordinary failures are not', async () => {
    const failures = [
      ['SQLite error: contract_guard_code', 'SQLITE_CONSTRAINT_TRIGGER'],
      ["SQLite error: bad JSON path: '$[contract_json_guard]'", 'SQLITE_ERROR'],
      ['SQLite error: stock_quota_exceeded', 'SQLITE_CONSTRAINT_TRIGGER'],
      ['SQLite error: UNIQUE constraint failed: c_items.code', 'SQLITE_CONSTRAINT_UNIQUE'],
      ['SQLite error: FOREIGN KEY constraint failed', 'SQLITE_CONSTRAINT_FOREIGNKEY'],
      ['SQLite error: not_a_trigger_code', 'SQLITE_CONSTRAINT'],
      ['SQLite error: near "SELEC": syntax error', 'SQLITE_ERROR'],
      ['SQLite error: no such table: c_missing', 'SQLITE_ERROR'],
      ['SQLite error: database is locked', 'SQLITE_BUSY'],
      ['SQLite error: too many SQL variables', 'SQLITE_ERROR'],
    ].map(([message, code]) => ({ message, code }))
    const { fetch } = scripted(() => failing(failures))
    const out = await driverOn(fetch).independent(Array.from({ length: 10 }, () => select()))
    assert.deepEqual(out.map((one) => one.code), ['guard', 'guard', 'guard', 'constraint', 'constraint', 'guard', 'syntax_schema', 'syntax_schema', 'busy', 'too_large'])
    assert.deepEqual(out.map((one) => one.guardCode), ['contract_guard_code', 'contract_json_guard', 'stock_quota_exceeded', undefined, undefined, 'not_a_trigger_code', undefined, undefined, undefined, undefined])
    assert.deepEqual(out.map((one) => one.retryable), [false, false, false, false, false, false, false, false, true, false])
    assert.match(out[0].raw, /contract_guard_code/)
  })

  // Codes and wording as the real server sent them (libsql parity run, 23 Dec 2026).
  await check('a write the server refused before it could run keeps its class; any other SQLITE_UNKNOWN stays outcome_unknown', async () => {
    const definite = [
      ['SQL_PARSE_ERROR', 'SQL string could not be parsed: near ID, "Some(\\"SELEC\\")": syntax error at (1, 6)', 'syntax_schema'],
      ['SQL_PARSE_ERROR', 'SQL not allowed statement: PRAGMA user_version = 0', 'unknown'],
      ['SQL_INPUT_ERROR', 'SQLite input error: table t already exists (at offset 13)', 'unknown'],
      ['SQL_INPUT_ERROR', 'SQLite input error: no such function: no_such_function (at offset 62)', 'syntax_schema'],
      ['SQL_INPUT_ERROR', 'SQLite input error: too many SQL variables (at offset 65553)', 'too_large'],
      ['SQLITE_UNKNOWN', 'SQLite error: no such table: t_missing', 'syntax_schema'],
      ['SQLITE_UNKNOWN', 'SQLite error: no such column: missing', 'syntax_schema'],
      ['SQLITE_UNKNOWN', 'SQLite error: cannot UPDATE generated column "g"', 'unknown'],
      ['SQLITE_UNKNOWN', 'SQLite error: cannot INSERT into generated column "g"', 'unknown'],
    ]
    const uncertain = [
      ['SQLITE_UNKNOWN', 'SQLite error: integer overflow'],
      ['SQLITE_UNKNOWN', 'SQLite error: interrupted after no such table: t'],
      ['SQLITE_UNKNOWN', 'SQLite error: cannot commit: no such savepoint'],
      ['SQLITE_UNKNOWN', 'no such table: t'],
      ['SQLITE_BUSY', 'SQLite error: database is locked'],
      ['SQLITE_IOERR', 'SQLite error: no such table: t'],
      ['SQLITE_FULL', 'SQLite error: database or disk is full'],
      ['INTERNAL', 'SQLite error: no such table: t'],
      [null, 'SQLite error: no such table: t'],
    ]
    const answerTo = async (code, message) => {
      const { fetch } = scripted(() => failing([{ code, message }, { code, message }]))
      return driverOn(fetch).independent([insert(), insert()])
    }
    for (const [code, message, kind] of definite) {
      for (const one of await answerTo(code, message)) assert.equal(one.code, kind, `${code} ${message}`)
    }
    for (const [code, message] of uncertain) {
      for (const one of await answerTo(code, message)) assert.equal(one.code, 'outcome_unknown', `${code} ${message}`)
    }
  })

  await check('the listed SQLITE_UNKNOWN shapes are refusals SQLite gives while preparing, before anything runs', async () => {
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE t(c INTEGER, g INTEGER GENERATED ALWAYS AS (c * 2) VIRTUAL)')
    for (const [sql, pattern] of [
      ['INSERT INTO t_missing VALUES (1)', /^no such table: /],
      ['UPDATE t SET missing = 1', /^no such column: /],
      ['UPDATE t SET g = 1', /^cannot UPDATE generated column /],
      ['INSERT INTO t(g) VALUES (1)', /^cannot INSERT into generated column /],
    ]) assert.throws(() => db.prepare(sql), (error) => pattern.test(error.message), sql)
    db.close()
  })

  await check('class of a refusal as the real server words it: an unfinished statement is syntax_schema; a name in the text is never a quota block', async () => {
    const cases = [
      ['SQL_PARSE_ERROR', 'SQL string could not be parsed: unexpected end of input at (1, 59)', 'syntax_schema'],
      ['SQL_INPUT_ERROR', 'SQLite input error: no such column: blocked (at offset 7)', 'syntax_schema'],
      ['SQL_PARSE_ERROR', 'SQL string could not be parsed: near ID, "Some(\\"quota\\")": syntax error at (1, 8)', 'syntax_schema'],
      ['SQLITE_UNKNOWN', 'SQLite error: no such table: blocked', 'syntax_schema'],
    ]
    for (const [code, message, kind] of cases) {
      const { fetch } = scripted(() => failing([{ code, message }]))
      const [one] = await driverOn(fetch).independent([select()])
      assert.equal(one.code, kind, `${code} ${message}`)
    }
  })

  await check('a trigger RAISE text is passed on unchanged apart from the engine prefix, quote marks included, as D1 passes it', async () => {
    const texts = ['refused "b"', "it is 'closed'", '"a" refused', 'use `x`', '"wholly quoted"']
    const { fetch } = scripted(() => failing(texts.map((text) => ({ message: `SQLite error: ${text}`, code: 'SQLITE_CONSTRAINT' }))))
    const out = await driverOn(fetch).independent(texts.map(() => select()))
    assert.deepEqual(out.map((one) => one.guardCode), texts)
  })

  await check('atomic failures: the failing statement index is named; a failed BEGIN or COMMIT names none; trailing rollback errors are ignored', async () => {
    const ok = statementResult()
    const failAt = (step, message, code) => {
      const results = [ok, ok, ok, ok, ok, ok, ok]
      const errors = [null, null, null, null, null, null, null]
      for (let i = step; i < 6; i += 1) results[i] = null
      errors[step] = { message, code }
      return batchPipeline(results, errors)
    }
    const unique = ['SQLite error: UNIQUE constraint failed: c_items.code', 'SQLITE_CONSTRAINT_UNIQUE']
    for (const [step, expected] of [[2, 0], [3, 1], [4, 2], [5, undefined], [1, undefined], [0, undefined]]) {
      const driver = driverOn(scripted(() => failAt(step, ...unique)).fetch)
      await assert.rejects(driver.atomic([insert(), insert(), insert()]), (error) => {
        assert.ok(isSqlError(error))
        assert.equal(error.code, 'constraint')
        assert.equal(error.retryable, false)
        assert.equal(error.stepIndex, expected, `failing step ${step}`)
        return true
      })
    }
    const rolledBack = batchPipeline([ok, ok, null, null, null, null, null], [null, null, { message: 'SQLite error: bad', code: 'SQLITE_ERROR' }, null, null, null, { message: 'SQLite error: cannot rollback - no transaction is active', code: 'SQLITE_ERROR' }])
    await assert.rejects(driverOn(scripted(() => rolledBack).fetch).atomic([insert(), insert(), insert()]), (error) => error.stepIndex === 0 && error.raw === 'libsql: SQLite error: bad')
    const guard = driverOn(scripted(() => failAt(3, 'SQLite error: contract_guard_code', 'SQLITE_CONSTRAINT_TRIGGER')).fetch)
    await assert.rejects(guard.atomic([insert(), insert(), insert()]), (error) => error.code === 'guard' && error.guardCode === 'contract_guard_code' && error.stepIndex === 1)
    const short = batchPipeline([ok], [null])
    await assert.rejects(driverOn(scripted(() => short).fetch).atomic([insert()]), (error) => error.code === 'outcome_unknown')
    const noCommit = batchPipeline([ok, ok, ok, null, ok], [null, null, null, null, null])
    await assert.rejects(driverOn(scripted(() => noCommit).fetch).atomic([insert()]), (error) => error.code === 'unknown' && error.retryable === false && /rolled back/.test(error.raw))
    const noCommitNoRollback = batchPipeline([ok, ok, ok, null, null], [null, null, null, null, null])
    await assert.rejects(driverOn(scripted(() => noCommitNoRollback).fetch).atomic([insert()]), (error) => error.code === 'outcome_unknown')
    // A step failed and yet COMMIT answers success: a correct server cannot do this, so nothing can be said about the rows.
    const unique2 = { message: unique[0], code: unique[1] }
    const committedAnyway = batchPipeline([ok, ok, ok, null, ok, null], [null, null, null, unique2, null, null])
    await assert.rejects(driverOn(scripted(() => committedAnyway).fetch).atomic([insert(), insert()]), (error) => error.code === 'outcome_unknown' && error.retryable === false)
  })

  // A lone statement that fails is rolled back by the engine, so its refusal is definite. OR FAIL and RAISE(FAIL) are the
  // exception: they keep the rows written before the failure.
  await check('no statement in the source or the migrations uses OR FAIL or RAISE(FAIL)', async () => {
    const fs = require('node:fs')
    const path = require('node:path')
    const root = path.join(__dirname, '..')
    const keepsRows = /\bOR\s+FAIL\b|\bRAISE\s*\(\s*FAIL\b|\bON\s+CONFLICT\s+FAIL\b/i
    const files = ['src', 'migrations'].flatMap((folder) => fs.readdirSync(path.join(root, folder), { recursive: true }).map((name) => path.join(root, folder, String(name)))).filter((file) => /\.(?:ts|sql)$/.test(file))
    assert.ok(files.length > 200, 'the sweep sees the source and the migrations')
    // Comments may name them: only code and SQL text count.
    const found = files.filter((file) => keepsRows.test(fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*(?:\/\/|--).*$/gm, '')))
    assert.deepEqual(found, [])
    for (const planted of ['INSERT OR FAIL INTO t VALUES (1)', "SELECT RAISE(FAIL, 'x')", 'x UNIQUE ON CONFLICT FAIL']) assert.ok(keepsRows.test(planted), planted)
  })

  await check('the token and the database URL never appear in an error, a thrown object, a log line or the driver object', async () => {
    const echoes = `Bearer ${MARKER_TOKEN} was refused by ${MARKER_URL} (${MARKER_HOST})`
    const scenarios = {
      'fetch rejects echoing the request': () => { throw new Error(`failed to fetch ${MARKER_URL}/v3/pipeline with authorization: Bearer ${MARKER_TOKEN}`) },
      'HTTP 401 echoing the header': () => new Response(`invalid token ${MARKER_TOKEN} for ${MARKER_HOST}`, { status: 401 }),
      'HTTP 403 blocked echoing the header': () => new Response(`Blocked: ${echoes} quota`, { status: 403 }),
      'HTTP 500 echoing the header': () => new Response(echoes, { status: 500 }),
      'a pipeline error echoing the header': (body) => everyRequest(body, errorResult(echoes, 'SQLITE_ERROR')),
      'a guard text echoing the token': (body) => everyRequest(body, errorResult(`SQLite error: ${MARKER_TOKEN}`, 'SQLITE_CONSTRAINT_TRIGGER')),
      'a batch error echoing the header': (body) => {
        const steps = body.requests[0].batch.steps.length
        return batchPipeline([statementResult(), ...Array(steps - 1).fill(null)], [null, { message: echoes, code: 'SQLITE_ERROR' }, ...Array(steps - 2).fill(null)])
      },
      'a stream that is not JSON': () => new Response(echoes, { status: 200 }),
    }
    const logged = []
    const real = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug }
    for (const key of Object.keys(real)) console[key] = (...args) => logged.push(args.map(String).join(' '))
    const errors = []
    try {
      for (const handler of Object.values(scenarios)) {
        const driver = driverOn(scripted(handler).fetch)
        errors.push(...(await driver.independent([select(), insert()])).filter(isSqlError))
        for (const work of [() => driver.atomic([insert(), insert()]), () => driver.atomic([select()])]) errors.push(await work().then(() => null, (error) => error))
      }
    } finally {
      Object.assign(console, real)
    }
    assert.ok(errors.length >= 8 * 4)
    const found = errors.filter((error) => error === null || !isSqlError(error) || leaks(error))
    assert.deepEqual(found.map(String), [], 'no surfaced error carries the token or the host')
    assert.deepEqual(logged.filter((line) => line.includes(MARKER_TOKEN) || line.includes(MARKER_HOST)), [])
    assert.equal(logged.length, 0, 'the driver writes no log lines at all')
    const driver = driverOn(scripted(() => pipeline()).fetch)
    assert.ok(!JSON.stringify(driver).includes(MARKER_TOKEN))
    assert.ok(!Object.getOwnPropertyNames(driver).some((key) => String(driver[key]).includes(MARKER_TOKEN)))
    assert.ok(errors.some((error) => /\[redacted\]/.test(error.raw)), 'the echoes are replaced, not dropped silently')
    assert.throws(() => createLibsqlDriver({ url: `ftp://${MARKER_HOST}`, authToken: MARKER_TOKEN, fetch: async () => json(200, {}) }), (error) => !leaks(error) && /must start with/.test(error.message))
  })

  await check('control: the leak search finds a planted marker in a message, a property and a cause', async () => {
    assert.ok(leaks(new Error(`x ${MARKER_TOKEN}`)))
    assert.ok(leaks(Object.assign(new Error('x'), { raw: `y ${MARKER_HOST}` })))
    assert.ok(leaks(new Error('x', { cause: new Error(MARKER_TOKEN) })))
    assert.ok(!leaks(new Error('clean')))
  })

  console.log(`\n${checks} checks passed`)
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
