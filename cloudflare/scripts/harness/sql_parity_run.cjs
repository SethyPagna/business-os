'use strict'
// Shared by the test-sql-parity-*.cjs files: which database is tested, what may be printed, the tables one run owns, and the results.
//   PARITY_TARGET=real  a Turso test database: TURSO_TEST_DB_URL + TURSO_TEST_AUTH_TOKEN (the libsql-parity workflow).
//   otherwise           the fake Hrana server, so the files run anywhere. It proves the files work, nothing about Turso.
//   PARITY_D1=miniflare the D1 side of a comparison is workerd's D1; otherwise the node:sqlite double.
//   PARITY_RESULTS_DIR  where the results JSON is written (nothing is written without it).
// No address and no key may reach a line or a file: everything printed goes through safe().
const fs = require('node:fs')
const path = require('node:path')
const { createFakeHranaServer } = require('./fake_hrana_server.cjs')
const { loadLibsql } = require('./sql_libsql_load.cjs')

const REAL = process.env.PARITY_TARGET === 'real'
const SECRET_NAMES = ['TURSO_TEST_DB_URL', 'TURSO_TEST_AUTH_TOKEN']
const STAND_IN_URL = 'libsql://fake-database-fake-org.turso.io'
const STAND_IN_TOKEN = 'fake-hrana-token'
const LIMIT_ROWS_READ = 200_000
const LIMIT_ROWS_WRITTEN = 20_000

/** Differences from D1 the design already expects. A difference reported under any other key fails the job. */
const EXPECTED = {
  'changes-count-triggers': 'design 10.4 G32: D1 counts the rows triggers wrote, libSQL counts the statement only; nothing depends on it',
  'order-without-order-by': 'design 10.4 G30: the driver does not hide row order without ORDER BY',
  'last-row-id-nothing-inserted': 'a statement that inserted nothing has no defined last id; callers check changes first',
  'foreign-keys-off-for-loader': 'D1 cannot switch foreign keys off; only the copy loader does it on libSQL',
  'sqlite-version': 'the two engines are built from different SQLite releases',
  'lost-answer-not-repeated': 'design 3.3 R5 and 10.4 G26: libSQL never sends a write again; D1 code repeats it',
  'transaction-time-limit': 'design 10.4 G23: Turso ends a transaction after 5 s (documented); D1 allows a 30 s batch',
  'second-writer-busy': 'design 10.4 G25: Turso answers busy to a second writer where D1 queues it; the facade waits and tries again',
}

// The Turso account is billed by the row, so a run on the real database stops at a cap. The count is kept across the files
// of one run (run-totals.json in PARITY_RESULTS_DIR). The stand-in has no cap unless a test sets one.
const DEFAULT_CAPS = { read: 20_000, written: 4_000 }
const CAP_LINE = 'stopped: this run reached its row cap'

function capsFor(real, env) {
  const cap = (name, normal) => (Number.isFinite(Number(env[name])) && Number(env[name]) > 0 ? Number(env[name]) : real ? normal : Infinity)
  return { read: cap('PARITY_MAX_ROWS_READ', DEFAULT_CAPS.read), written: cap('PARITY_MAX_ROWS_WRITTEN', DEFAULT_CAPS.written) }
}

// A request that was cut off, or answered without row numbers, may still have been billed. It counts toward the cap as the
// largest single request the recorded runs show (23 Dec 2026): 10,001 rows read (the limits file's generated-row probe) and
// 5,000 rows written (its grow-rows-written ladder). A caller that knows its request is small says so with target.sized().
const WORST_CASE = { read: 10_000, written: 5_000 }
const NO_ROWS = { rowsRead: 0, rowsWritten: 0, chargedRequests: 0, chargedRead: 0, chargedWritten: 0 }

const totalsFile = () => (process.env.PARITY_RESULTS_DIR ? path.join(process.env.PARITY_RESULTS_DIR, 'run-totals.json') : null)

const isCount = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0
const BAD_TOTALS = 'stopped: run-totals.json does not hold the rows this run used, so the row cap cannot be applied'

/** What the earlier files of this run used. No file means no earlier file; any other bad content stops the run. */
function usedBefore() {
  const file = totalsFile()
  if (!file || !fs.existsSync(file)) return { ...NO_ROWS }
  let used = null
  try {
    used = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    failNow(BAD_TOTALS)
  }
  if (!Object.keys(NO_ROWS).every((key) => isCount(used?.[key]))) failNow(BAD_TOTALS)
  return used
}

const secrets = []
/** Removes the address, its host, the key and anything shaped like either from a text. */
function safe(text) {
  let clean = String(text)
  for (const secret of secrets) clean = clean.split(secret).join('[hidden]')
  return clean
    .replace(/(?:libsql|https?|wss?):\/\/[^\s"'\\]+/gi, '[address]')
    .replace(/[A-Za-z0-9.-]+\.turso\.(?:io|tech)\b/gi, '[host]')
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[key]')
    .replace(/Bearer\s+[^\s"'\\]+/gi, 'Bearer [key]')
}

const say = (line) => console.log(safe(line))

function failNow(line) {
  console.log(safe(line))
  process.exit(1)
}

/** Set by runSuite: drop the run's tables and write the results before leaving. */
let abandon = null

for (const event of ['uncaughtException', 'unhandledRejection']) {
  process.on(event, (error) => {
    const line = `${event}: ${error && error.message ? error.message : error}`
    if (!abandon) failNow(line)
    const leave = abandon
    abandon = null
    say(line)
    leave(line).finally(() => process.exit(1))
  })
}

function readTarget() {
  if (!REAL) return { url: STAND_IN_URL, authToken: STAND_IN_TOKEN }
  const missing = SECRET_NAMES.filter((name) => !String(process.env[name] || '').trim())
  if (missing.length) failNow(`Missing secret: ${missing.join(', ')}`)
  const url = process.env.TURSO_TEST_DB_URL.trim()
  let host = ''
  try {
    host = new URL(url.replace(/^libsql:/i, 'https:')).hostname
  } catch {
    host = ''
  }
  if (!/^(?:libsql|https):\/\//i.test(url) || !host.endsWith('.turso.io')) failNow('TURSO_TEST_DB_URL is not a Turso database address')
  return { url, authToken: process.env.TURSO_TEST_AUTH_TOKEN.trim() }
}

const encodeArg = (value) => {
  if (value === null) return { type: 'null' }
  if (typeof value === 'string') return { type: 'text', value }
  return Number.isInteger(value) ? { type: 'integer', value: String(value) } : { type: 'float', value }
}

const decodeCell = (cell) => {
  if (cell.type === 'null') return null
  if (cell.type === 'integer') return Number(cell.value)
  if (cell.type === 'blob') return new Uint8Array(Buffer.from(cell.base64, 'base64'))
  return cell.value
}

/** False only for a request that carries no statement (closing a stream). */
function holdsStatement(body) {
  try {
    return JSON.parse(body).requests.some((one) => one.type !== 'close')
  } catch {
    return true
  }
}

/** Adds the rows an answer reports to `meter`. False when the answer does not give numbers for everything that ran. */
function countRows(meter, body) {
  let numbered = 0
  let unnumbered = 0
  for (const one of Array.isArray(body?.results) ? body.results : []) {
    const result = one.response?.result
    for (const step of result?.step_results || [result]) {
      if (!step) continue
      if (isCount(step.rows_read) && isCount(step.rows_written)) numbered += 1
      else unnumbered += 1
      if (isCount(step.rows_read)) meter.rowsRead += step.rows_read
      if (isCount(step.rows_written)) meter.rowsWritten += step.rows_written
    }
  }
  return numbered > 0 && unnumbered === 0
}

class ServerError extends Error {
  constructor(message, code, status) {
    super(safe(message))
    this.code = code || null
    this.status = status || null
  }
}

/** One database under test. `raw` and `stream` talk to the server without the driver, so a check can look at what a write left. */
function openTarget() {
  const { url, authToken } = readTarget()
  const base = url.replace(/^libsql:/i, 'https:').replace(/\/+$/, '')
  secrets.push(authToken, url, base, base.replace(/^https:\/\//i, ''), base.replace(/^https:\/\//i, '').split('.')[0])
  const server = REAL ? null : createFakeHranaServer({ token: authToken })
  const transport = REAL ? (input, init) => fetch(input, init) : server.fetch
  const meter = { requests: 0, ...NO_ROWS }
  const before = usedBefore()
  const caps = capsFor(REAL, process.env)
  const capState = { onCap: null, stopping: false }
  let size = WORST_CASE
  const charge = () => {
    meter.chargedRequests += 1
    meter.chargedRead += size.read
    meter.chargedWritten += size.written
  }
  const spentRead = () => before.rowsRead + before.chargedRead + meter.rowsRead + meter.chargedRead
  const spentWritten = () => before.rowsWritten + before.chargedWritten + meter.rowsWritten + meter.chargedWritten

  const metered = async (input, init) => {
    // Before the request, not as a thrown error after it: the driver would read an error as a lost answer and go on.
    if (!capState.stopping && (spentRead() >= caps.read || spentWritten() >= caps.written)) {
      capState.stopping = true
      if (!capState.onCap) failNow(CAP_LINE)
      await capState.onCap()
    }
    meter.requests += 1
    const runs = holdsStatement(init?.body)
    let response
    try {
      response = await transport(input, init)
    } catch (error) {
      if (runs) charge()
      throw error
    }
    const counted = response.ok && countRows(meter, await response.clone().json().catch(() => null))
    // 401 and 404 turn the request away before any statement.
    if (!counted && runs && response.status !== 401 && response.status !== 404) charge()
    return response
  }

  const post = async (where, protocol, body, timeoutMs = 60_000) => {
    const response = await metered(`${where}/${protocol}/pipeline`, {
      method: 'POST',
      headers: { authorization: `Bearer ${authToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    })
    const text = await response.text()
    if (!response.ok) throw new ServerError(`HTTP ${response.status} ${text.slice(0, 200)}`, null, response.status)
    return JSON.parse(text)
  }

  const answerOf = (one) => {
    if (!one || one.type !== 'ok') throw new ServerError(one?.error?.message || 'no answer', one?.error?.code)
    const result = one.response.result
    const names = result.cols.map((col) => col.name)
    return { rows: result.rows.map((row) => Object.fromEntries(row.map((cell, i) => [names[i], decodeCell(cell)]))), changes: result.affected_row_count }
  }

  const execute = (sql, args) => ({ type: 'execute', stmt: { sql, args: args.map(encodeArg), want_rows: true } })

  /** A stream that stays open between requests: what an interactive transaction is on the server. */
  function stream(protocol = 'v2') {
    let baton = null
    let where = base
    return {
      async exec(sql, args = []) {
        const body = await post(where, protocol, { baton, requests: [execute(sql, args)] })
        baton = body.baton
        if (body.base_url) {
          const next = new URL(body.base_url)
          if (next.protocol === 'https:' && next.hostname.endsWith('.turso.io')) where = body.base_url.replace(/\/+$/, '')
        }
        return answerOf(body.results[0])
      },
      async close() {
        if (baton === null) return
        await post(where, protocol, { baton, requests: [{ type: 'close' }] }).catch(() => undefined)
        baton = null
      },
    }
  }

  return {
    real: REAL,
    server,
    url,
    authToken,
    base,
    fetch: metered,
    meter,
    before,
    capState,
    stream,
    /** While `fn` runs, an uncounted request is charged this much instead of the worst case. */
    async sized(rows, fn) {
      size = rows
      try {
        return await fn()
      } finally {
        size = WORST_CASE
      }
    },
    async raw(sql, args = []) {
      const body = await post(base, 'v2', { baton: null, requests: [execute(sql, args), { type: 'close' }] })
      return answerOf(body.results[0]).rows
    },
    async get(route) {
      const response = await transport(`${base}${route}`, { method: 'GET', headers: { authorization: `Bearer ${authToken}` }, signal: AbortSignal.timeout(20_000), redirect: 'manual' })
      return { status: response.status, text: safe((await response.text()).slice(0, 120)) }
    },
    driver(options = {}) {
      return loadLibsql().createLibsqlDriver({ url, authToken, fetch: metered, timeoutMs: 60_000, ...options })
    },
    loader(options = {}) {
      return loadLibsql().createLibsqlLoader({ url, authToken, fetch: metered, timeoutMs: 60_000, ...options })
    },
    close() {
      server?.close()
    },
  }
}

const OWN_OBJECTS = "SELECT type, name, sql FROM sqlite_master WHERE name LIKE '\\_parity\\_%' ESCAPE '\\'"
const FOREIGN_OBJECTS = "SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE '\\_parity\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE 'libsql\\_%' ESCAPE '\\'"

/** Stops the run on a database that holds anything but these tests' own objects: the secret must name the empty test database. */
async function refuseUsedDatabase(target) {
  const [{ n }] = await target.raw(FOREIGN_OBJECTS)
  if (n > 0) failNow(`The database holds ${n} objects that are not _parity_ ones. It is not the empty test database: nothing was changed.`)
}

/** Drops every _parity_ object, this run's and any left by an earlier one. Returns what is still there. */
async function dropParityObjects(target) {
  const rank = (one) => (one.type === 'trigger' ? 0 : one.type === 'view' ? 1 : /^\s*create\s+virtual/i.test(one.sql || '') ? 2 : 3)
  let left = []
  for (let pass = 0; pass < 4; pass += 1) {
    left = (await target.raw(OWN_OBJECTS)).filter((one) => one.type !== 'index')
    if (!left.length) return []
    // A table takes its triggers with it, and every DROP reads the schema: triggers are dropped only if they outlive the tables.
    if (left.some((one) => one.type !== 'trigger')) left = left.filter((one) => one.type !== 'trigger')
    const connection = target.stream()
    try {
      await connection.exec('PRAGMA foreign_keys=OFF')
      for (const one of left.sort((a, b) => rank(a) - rank(b))) {
        await connection.exec(`DROP ${one.type.toUpperCase()} IF EXISTS "${one.name.replace(/"/g, '""')}"`).catch(() => undefined)
      }
    } finally {
      await connection.close()
    }
  }
  return (await target.raw(OWN_OBJECTS)).map((one) => one.name)
}

const newPrefix = (tag) => `_parity_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}_${tag}_`

const asJson = (value) => JSON.stringify(value, (key, one) => (typeof one === 'bigint' ? String(one) : one instanceof Uint8Array ? Array.from(one) : one))

function createReport(suite, target) {
  const entries = []
  const counted = { rowsRead: 0, rowsWritten: 0 }
  /** What the server counted since the last answer: the cost of the check that gives this one. */
  const cost = () => {
    const spent = { rowsRead: target.meter.rowsRead - counted.rowsRead, rowsWritten: target.meter.rowsWritten - counted.rowsWritten }
    Object.assign(counted, { rowsRead: target.meter.rowsRead, rowsWritten: target.meter.rowsWritten })
    return spent
  }
  const add = (id, status, detail) => {
    const entry = { id, status, ...detail, ...cost() }
    entries.push(entry)
    say(`${status.padEnd(19)} ${id}${detail.note ? ` | ${detail.note}` : ''}`)
    if (status === 'DIFFERENCE' || status === 'ERROR') say(`    ${asJson(detail).slice(0, 1500)}`)
  }
  return {
    entries,
    same: (id, detail = {}) => add(id, 'same', detail),
    measured: (id, note, detail = {}) => add(id, 'measured', { note, ...detail }),
    notMeasured: (id, note) => add(id, 'not-measured', { note }),
    /** `expected` must name an EXPECTED key, otherwise the difference fails the job. */
    difference(id, detail, expected) {
      if (expected && !EXPECTED[expected]) throw new Error(`unknown expected difference ${expected}`)
      add(id, expected ? 'expected-difference' : 'DIFFERENCE', expected ? { ...detail, expected, note: EXPECTED[expected] } : detail)
    },
    /** One item. A thrown error is that item's finding; the items after it still run. */
    async item(id, fn) {
      try {
        await fn()
      } catch (error) {
        add(id, 'ERROR', { note: safe(error?.message || error).slice(0, 600), code: error?.code ?? null })
      }
    },
    stopped(id, note) {
      add(id, 'ERROR', { note })
    },
    finish() {
      const { requests, rowsRead, rowsWritten, chargedRequests, chargedRead, chargedWritten } = target.meter
      say(`${suite}: ${requests} requests, server reported ${rowsRead} rows read and ${rowsWritten} rows written`)
      if (chargedRequests) say(`${suite}: ${chargedRequests} requests with no row numbers, charged as ${chargedRead} rows read and ${chargedWritten} written (not in the counts above)`)
      if (rowsRead > LIMIT_ROWS_READ || rowsWritten > LIMIT_ROWS_WRITTEN) add('budget', 'ERROR', { note: `over the run budget of ${LIMIT_ROWS_READ} read / ${LIMIT_ROWS_WRITTEN} written` })
      const count = (status) => entries.filter((one) => one.status === status).length
      const failed = count('DIFFERENCE') + count('ERROR')
      say(`${suite} on ${target.real ? 'the REAL test database' : 'the STAND-IN (fake server; says nothing about Turso)'}: ${entries.length} answers, ${count('same')} same, ${count('measured')} measured, ${count('expected-difference')} expected differences, ${count('not-measured')} not measured, ${failed} failing`)
      if (process.env.PARITY_RESULTS_DIR) {
        const body = safe(asJson({ suite, target: target.real ? 'real' : 'stand-in', node: process.version, totals: { requests, rowsRead, rowsWritten, chargedRequests, chargedRead, chargedWritten }, entries }))
        fs.mkdirSync(process.env.PARITY_RESULTS_DIR, { recursive: true })
        fs.writeFileSync(path.join(process.env.PARITY_RESULTS_DIR, `${suite}.json`), body)
      }
      const used = Object.fromEntries(Object.keys(NO_ROWS).map((key) => [key, target.before[key] + target.meter[key]]))
      const line = `${suite}: rows read ${rowsRead}, rows written ${rowsWritten}${chargedRequests ? `, ${chargedRequests} requests charged without row numbers` : ''}`
      say(line)
      say(`this run so far: rows read ${used.rowsRead}, rows written ${used.rowsWritten}, requests charged without row numbers ${used.chargedRequests}`)
      if (totalsFile()) {
        fs.writeFileSync(totalsFile(), JSON.stringify(used))
        if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${safe(line)}\n\n`)
      }
      if (failed) process.exitCode = 1
    },
  }
}

/** Opens the target, clears leftovers, runs `body`, and drops this run's tables even when it fails. */
async function runSuite(suite, body) {
  const target = openTarget()
  const report = createReport(suite, target)
  /** Also after a failure or a row cap: the tables of a run never stay behind. The cap does not apply to it. */
  const end = async () => {
    target.capState.stopping = true
    await report.item('cleanup', async () => {
      const left = await dropParityObjects(target)
      if (left.length) throw new Error(`not dropped: ${left.join(', ')}`)
      report.measured('cleanup', 'no _parity_ object is left')
    })
    report.finish()
    target.close()
  }
  target.capState.onCap = async () => {
    say(CAP_LINE)
    abandon = null
    report.stopped('row-cap', CAP_LINE)
    // Whatever fails here, leave: an error would reach the driver as a lost answer and the run would go on with the cap off.
    try {
      await end()
    } catch (error) {
      say(`ERROR at the row cap: ${error?.message || error}`)
    } finally {
      process.exit(1)
    }
  }
  abandon = (line) => {
    report.stopped('suite', safe(line))
    return end()
  }
  try {
    await refuseUsedDatabase(target)
    const stale = await dropParityObjects(target)
    if (stale.length) report.measured('leftovers', `${stale.length} old _parity_ objects could not be dropped`)
    await body({ target, report, prefix: newPrefix(suite.replace(/[^a-z]/g, '')) })
  } catch (error) {
    report.entries.push({ id: 'suite', status: 'ERROR', note: safe(error?.message || error) })
    say(`ERROR suite stopped: ${error?.message || error}`)
  } finally {
    abandon = null
    await end()
  }
}

module.exports = { capsFor, REAL, EXPECTED, SECRET_NAMES, LIMIT_ROWS_READ, LIMIT_ROWS_WRITTEN, STAND_IN_TOKEN, STAND_IN_URL, safe, say, openTarget, runSuite, createReport, dropParityObjects, newPrefix, asJson }
