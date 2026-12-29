'use strict'
// The rehearsal of the database copy against a Turso TEST database (test-db-copy-native.cjs): the only place that holds its
// address and key, meters every request against the run's row caps, and empties the database when it is ours.
//   COPY_TARGET=real      TURSO_TEST_DB_URL + TURSO_TEST_AUTH_TOKEN (the turso-rehearsal workflow).
//   COPY_TARGET=rehearse  the same code against the fake Hrana server, kept in REHEARSAL_STANDIN. It says nothing about Turso.
// Callers only ever see a made-up address and key; `transport` swaps both. Only counts, times and fixed codes are printed.
const fs = require('node:fs')
const path = require('node:path')

const MADE_UP_URL = 'libsql://fake-database-fake-org.turso.io'
const MADE_UP_ACCESS = 'fake-hrana-token'
const MADE_UP_HOST = 'https://fake-database-fake-org.turso.io/'
const SECRET_NAMES = ['TURSO_TEST_DB_URL', 'TURSO_TEST_AUTH_TOKEN']
const MARK = '_litestream_rehearsal_mark'
// A request without row numbers may still have been billed: it counts as the largest the copy makes.
const WORST_CASE = { read: 10_000, written: 5_000 }
const REQUEST_TIMEOUT_MS = 300_000
/** A statement that takes Turso at least this long is named in the report. */
const SLOW_MS = 300

class Stop extends Error {
  constructor(code) {
    super(`stopped: ${code}`)
    this.code = code
  }
}

const isCount = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0

/** On the real database both caps must be given; a missing or unreadable one never means "no cap". */
function capsFor(real, env) {
  const cap = (name) => {
    const value = Number(env[name])
    if (Number.isFinite(value) && value > 0) return value
    if (real || env[name]) throw new Stop('caps_missing')
    return Infinity
  }
  return { read: cap('REHEARSAL_MAX_ROWS_READ'), written: cap('REHEARSAL_MAX_ROWS_WRITTEN') }
}

function readSecrets(env) {
  const missing = SECRET_NAMES.filter((name) => !String(env[name] || '').trim())
  if (missing.length) throw new Stop(`missing_secret ${missing.join(' ')}`)
  const url = env.TURSO_TEST_DB_URL.trim()
  let host = ''
  try { host = new URL(url.replace(/^libsql:/i, 'https:')).hostname } catch { host = '' }
  if (!/^(?:libsql|https):\/\//i.test(url) || !host.endsWith('.turso.io')) throw new Stop('not_a_turso_address')
  return { url, host, base: `https://${host}`, token: env.TURSO_TEST_AUTH_TOKEN.trim() }
}

function statementsOf(body) {
  return (body?.requests ?? []).flatMap((one) => (one.stmt ? [one.stmt.sql] : one.batch ? one.batch.steps.map((step) => step.stmt.sql) : one.sql ? [one.sql] : []))
}

/** The statement one step of an answer belongs to: answers come in the order of the requests, a batch's in the order of its steps. */
function sqlAt(body, { request, step }) {
  const one = body?.requests?.[request]
  return String((one?.batch ? one.batch.steps[step]?.stmt?.sql : one?.stmt?.sql ?? one?.sql) ?? '')
}

function kindOf(sqls) {
  if (sqls.some((sql) => /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX/i.test(sql) || /VALUES\('rebuild'\)/.test(sql))) return 'index build'
  return sqls.some((sql) => /^\s*BEGIN IMMEDIATE/i.test(sql) || /^\s*(?:insert|update|delete|replace|create|drop|alter)\b/i.test(sql)) ? 'commit' : 'read'
}

/** Rows and database time an answer reports. `numbered` is false when anything that ran came without numbers. */
function countAnswer(body) {
  const sum = { read: 0, written: 0, ms: 0, numbered: false, steps: [] }
  let numbered = 0
  let unnumbered = 0
  for (const [request, one] of (Array.isArray(body?.results) ? body.results : []).entries()) {
    if (one.response?.type === 'sequence') unnumbered += 1
    const result = one.response?.result
    for (const [step_, step] of (result?.step_results || [result]).entries()) {
      sum.steps.push({ request, step: step_, ms: isCount(step?.query_duration_ms) ? step.query_duration_ms : 0, read: isCount(step?.rows_read) ? step.rows_read : 0 })
      if (!step) continue
      if (isCount(step.rows_read) && isCount(step.rows_written)) numbered += 1
      else unnumbered += 1
      if (isCount(step.rows_read)) sum.read += step.rows_read
      if (isCount(step.rows_written)) sum.written += step.rows_written
      if (isCount(step.query_duration_ms)) sum.ms += step.query_duration_ms
    }
  }
  sum.numbered = numbered > 0 && unnumbered === 0
  return sum
}

const emptyTotals = () => ({ requests: 0, rowsRead: 0, rowsWritten: 0, chargedRequests: 0, chargedRead: 0, chargedWritten: 0, cells: {} })

/** The object names a database made by this rehearsal may hold. */
function ourObjects() {
  const { migrated } = require('./db_copy_world.cjs')
  const names = new Set(migrated().prepare('SELECT name FROM sqlite_master').all().map((row) => row.name))
  for (const name of [MARK, '_copy_job', 'zz_r0_0', 'zz_r0_1', 'zz_r0_3', 'zz_r0_1_a', 'zz_r0_3_a', 'zz_r0_3_b', 'zz_r0_3_c', 'zz_r3_old', 'zz_r3', 'zz_r3_name', 'zz_r3_n', 'zz_r3_touch', 'zz_r3_bad']) names.add(name)
  return names
}

/**
 * options.env: the settings; options.standIn: the fake server used when COPY_TARGET is rehearse; options.fetch: replaces the
 * network (tests); options.previous: totals carried from an earlier part of the same run.
 */
function openRehearsal({ env = process.env, standIn, fetch: network = fetch, previous } = {}) {
  const real = env.COPY_TARGET === 'real'
  const caps = capsFor(real, env)
  const secrets = real ? readSecrets(env) : null
  const token = real ? secrets.token : MADE_UP_ACCESS
  const hidden = real ? [secrets.token, secrets.url, secrets.base, secrets.host] : []
  const totals = previous ? structuredClone(previous) : emptyTotals()
  const state = { capped: false, phase: 'setup', label: '' }
  const slow = []

  /** Removes the address, its host, the key and anything shaped like either from a printed text. */
  const safe = (text) => {
    let clean = String(text)
    for (const secret of [...hidden, ...(secrets ? [secrets.host.split('.')[0]] : [])]) clean = clean.split(secret).join('[hidden]')
    return clean
      .replace(/(?:libsql|https?|wss?):\/\/[^\s"'\\]+/gi, '[address]')
      .replace(/[A-Za-z0-9.-]+\.turso\.(?:io|tech)\b/gi, '[host]')
      .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[key]')
      .replace(/Bearer\s+[^\s"'\\]+/gi, 'Bearer [key]')
  }
  const say = (line) => console.log(safe(line))

  const spent = () => ({ read: totals.rowsRead + totals.chargedRead, written: totals.rowsWritten + totals.chargedWritten })

  const note = (phase, kind, answer, waited) => {
    const cell = totals.cells[`${phase}|${kind}`] ??= { phase, kind, n: 0, read: 0, written: 0, wait: 0, ms: [] }
    cell.n += 1
    cell.read += answer.read
    cell.written += answer.written
    cell.wait += waited
    cell.ms.push(Math.round(answer.ms * 100) / 100)
  }

  const refuse = (status, text) => new Response(text, { status, headers: { 'content-type': 'text/plain' } })

  /** Stands for fetch towards the made-up address. The cap is looked at before every request. */
  async function transport(input, init = {}) {
    const url = String(input)
    if (!url.startsWith(MADE_UP_HOST)) return refuse(503, 'External network refused')
    const used = spent()
    if (used.read >= caps.read || used.written >= caps.written) {
      state.capped = true
      // 403 with "Blocked" is a definite refusal to the driver: nothing is retried.
      return refuse(403, 'Blocked: the row cap of this run is reached')
    }
    const given = Object.fromEntries(Object.entries(init.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]))
    const phase = given['x-copy-phase'] || state.phase
    // Nothing else of the caller's request travels.
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    let body = null
    try { body = JSON.parse(init.body) } catch { body = null }
    const sqls = statementsOf(body)
    const kind = kindOf(sqls)
    const runs = Boolean(body?.requests?.some((one) => one.type !== 'close'))
    totals.requests += 1
    const charge = () => {
      totals.chargedRequests += 1
      totals.chargedRead += WORST_CASE.read
      totals.chargedWritten += WORST_CASE.written
    }
    const started = performance.now()
    let response
    let text
    try {
      response = real
        ? await network(url.replace(MADE_UP_HOST, `${secrets.base}/`), { method: init.method, headers, body: init.body, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
        : await standIn.fetch(url, { method: init.method, headers, body: init.body })
      text = await response.text()
    } catch {
      // The reason can carry the address, so it is dropped.
      if (runs) charge()
      note(phase, kind, { read: 0, written: 0, ms: 0 }, performance.now() - started)
      return refuse(503, 'no answer came')
    }
    let parsed = null
    try { parsed = JSON.parse(text) } catch { parsed = null }
    const answer = countAnswer(parsed)
    for (const step of answer.steps) {
      if (step.ms >= SLOW_MS) slow.push({ label: state.label || phase, ms: Math.round(step.ms), read: step.read, sql: safe(sqlAt(body, step).replace(/\s+/g, ' ').trim()).slice(0, 420) })
    }
    totals.rowsRead += answer.read
    totals.rowsWritten += answer.written
    if (runs && !(response.ok && answer.numbered) && response.status !== 401 && response.status !== 404) charge()
    note(phase, kind, answer, performance.now() - started)
    // The server may name its own host: nothing of it goes on to the Worker.
    for (const secret of hidden) text = text.split(secret).join('[hidden]')
    text = text.replace(/"base_url"\s*:\s*"[^"]*"/g, '"base_url":null')
    return new Response(text, { status: response.status, headers: { 'content-type': response.headers.get('content-type') ?? 'application/json' } })
  }

  const driverConfig = { url: MADE_UP_URL, authToken: MADE_UP_ACCESS, protocol: 'v3', fetch: transport, timeoutMs: REQUEST_TIMEOUT_MS }
  const drivers = () => {
    const { createLibsqlDriver, createLibsqlLoader } = require('./db_copy_load.cjs').loadDbCopy()
    return { driver: createLibsqlDriver(driverConfig), loader: createLibsqlLoader(driverConfig) }
  }

  const one = async (driver, sql, args = []) => {
    const [result] = await driver.independent([{ sql, args }])
    if (result instanceof Error) throw result
    return result
  }

  /** The shape of a D1 binding over the Turso database, for the test's own statements. */
  function d1() {
    const { driver } = drivers()
    const statement = (sql, args) => {
      const all = async () => { const result = await one(driver, sql, args); return { results: result.rows, meta: result.meta } }
      return { sql, args, bind: (...bound) => statement(sql, bound), all, run: all }
    }
    return {
      prepare: (sql) => statement(sql, []),
      batch: async (statements) => (await driver.atomic(statements.map(({ sql, args }) => ({ sql, args })))).map((result) => ({ results: result.rows, meta: result.meta })),
    }
  }

  const listObjects = async () => (await one(drivers().driver, 'SELECT type, name, sql FROM sqlite_master')).rows
    // The engines' own tables are no one's: a database holding only them is empty.
    .filter((row) => !/^(?:sqlite_|libsql_|_cf_)|^_litestream_(?:seq|lock)$/i.test(row.name))

  const mark = async () => {
    await drivers().loader.atomic([
      { sql: `CREATE TABLE IF NOT EXISTS ${MARK}(id TEXT PRIMARY KEY, value TEXT)`, args: [] },
      { sql: `INSERT OR IGNORE INTO ${MARK}(id, value) VALUES ('generation', ?)`, args: [Math.random().toString(36).slice(2, 12)] },
    ])
  }

  /** The mark's value, or null on a database this rehearsal has not marked. */
  const generation = async () => {
    if (!(await listObjects()).some((row) => row.name === MARK)) return null
    return (await one(drivers().driver, `SELECT value FROM ${MARK} WHERE id = 'generation'`)).rows[0]?.value ?? null
  }

  /** Refuses a database that holds anything this rehearsal did not make. An empty one is ours to use. */
  async function requireOurs() {
    const objects = await listObjects()
    if (!objects.length) return objects
    const allowed = ourObjects()
    if (!objects.some((row) => row.name === MARK) || objects.some((row) => !allowed.has(row.name))) throw new Stop('database_not_ours')
    return objects
  }

  /** Drops everything, one table a request (a transaction on Turso is short). Returns what that cost. */
  async function empty() {
    const before = state.phase
    state.phase = 'empty'
    const cost = () => ({ read: totals.rowsRead, written: totals.rowsWritten })
    const start = cost()
    let dropped = 0
    try {
      let objects = await requireOurs()
      // The mark goes last: an emptying that stops half way still knows the database as ours.
      for (let pass = 0; pass < 4 && objects.some((row) => row.type !== 'index'); pass += 1) {
        const { loader } = drivers()
        const rank = (row) => (row.name === MARK ? 4 : row.type === 'trigger' ? 0 : row.type === 'view' ? 1 : /^\s*CREATE\s+VIRTUAL/i.test(row.sql ?? '') ? 2 : 3)
        const drops = objects.filter((row) => row.type !== 'index').sort((a, b) => rank(a) - rank(b))
        const sql = (row) => ({ sql: `DROP ${row.type.toUpperCase()} IF EXISTS "${row.name.replace(/"/g, '""')}"`, args: [] })
        const triggers = drops.filter((row) => row.type === 'trigger')
        for (let at = 0; at < triggers.length; at += 40) { await loader.atomic(triggers.slice(at, at + 40).map(sql)); dropped += Math.min(40, triggers.length - at) }
        for (const row of drops.filter((row) => row.type !== 'trigger')) {
          // A search table takes its own shadow tables with it.
          try { await loader.atomic([sql(row)]); dropped += 1 } catch (error) { if (state.capped || pass === 3) throw error }
        }
        objects = await listObjects()
      }
      if (objects.length) throw new Stop('database_not_emptied')
    } finally {
      state.phase = before
    }
    return { dropped, rowsRead: totals.rowsRead - start.read, rowsWritten: totals.rowsWritten - start.written }
  }

  /** Rows written and read by one statement on tables with no, one and three indexes. The tables are dropped again. */
  async function probe() {
    const before = state.phase
    state.phase = 'probe'
    const { loader } = drivers()
    const results = []
    const measure = async (indexes, name, sql) => {
      const [result] = await loader.atomic([{ sql, args: [] }])
      results.push({ indexes, statement: name, rowsWritten: result.meta.rowsWritten, rowsRead: result.meta.rowsRead })
    }
    const hundred = 'WITH RECURSIVE n(j) AS (SELECT 2 UNION ALL SELECT j + 1 FROM n WHERE j < 101)'
    try {
      for (const [indexes, columns] of [[0, []], [1, ['a']], [3, ['a', 'b', 'c']]]) {
        const table = `zz_r0_${indexes}`
        await measure(indexes, 'create table', `CREATE TABLE ${table}(id INTEGER PRIMARY KEY, a TEXT, b TEXT, c TEXT, d TEXT)`)
        for (const column of columns) await measure(indexes, `create index on an empty table`, `CREATE INDEX ${table}_${column} ON ${table}(${column})`)
        await measure(indexes, 'insert 1 row', `INSERT INTO ${table} VALUES (1, 'a', 'b', 'c', 'd')`)
        await measure(indexes, 'insert 100 rows', `${hundred} INSERT INTO ${table} SELECT j, 'a' || j, 'b' || j, 'c' || j, 'd' FROM n`)
        await measure(indexes, 'update an indexed column, 100 rows', `UPDATE ${table} SET a = a || 'x' WHERE id > 1`)
        await measure(indexes, 'update a column with no index, 100 rows', `UPDATE ${table} SET d = 'e' WHERE id > 1`)
        await measure(indexes, 'delete 50 rows', `DELETE FROM ${table} WHERE id > 51`)
        if (!indexes) {
          await measure(indexes, 'create index on 51 rows', 'CREATE INDEX zz_r0_1_a ON zz_r0_0(a)')
          await measure(indexes, 'drop index of 51 rows', 'DROP INDEX zz_r0_1_a')
        }
        await measure(indexes, 'drop table with 51 rows', `DROP TABLE ${table}`)
      }
    } finally {
      state.phase = before
    }
    const written = (indexes) => results.find((one) => one.indexes === indexes && one.statement === 'insert 100 rows').rowsWritten
    const [none, three] = [written(0), written(3)]
    return { results, indexEntriesCharged: three > none, insert100: { noIndex: none, oneIndex: written(1), threeIndexes: three } }
  }

  const PHASES = ['setup', 'schema', 'rows', 'finish', 'row check', 'figures', 'probe', 'check', 'update', 'pages', 'empty']

  /** Numbers only: per phase and kind of request, and what the waiting would be next to Turso. */
  function report() {
    const at = (sorted, share) => (sorted.length ? sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)] : 0)
    const cells = Object.values(totals.cells).sort((a, b) => PHASES.indexOf(a.phase) - PHASES.indexOf(b.phase) || a.kind.localeCompare(b.kind))
    const lines = cells.map((cell) => {
      const sorted = [...cell.ms].sort((a, b) => a - b)
      return {
        phase: cell.phase, kind: cell.kind, requests: cell.n, rowsRead: cell.read, rowsWritten: cell.written,
        msMedian: at(sorted, 0.5), ms95: at(sorted, 0.95), msMax: at(sorted, 1), msTotal: Math.round(sorted.reduce((sum, ms) => sum + ms, 0)), waitSeconds: Math.round(cell.wait / 100) / 10,
      }
    })
    const databaseMs = lines.reduce((sum, line) => sum + line.msTotal, 0)
    const singaporeMinutes = Math.round(((totals.requests * 5 + databaseMs) / 60_000) * 10) / 10
    const { cells: omitted, ...counts } = totals
    const text = [
      'phase       kind         requests  rows read  rows written  ms median / 95 / max  waited s',
      ...lines.map((one) => `${one.phase.padEnd(11)} ${one.kind.padEnd(12)} ${String(one.requests).padStart(8)} ${String(one.rowsRead).padStart(10)} ${String(one.rowsWritten).padStart(13)}  ${one.msMedian} / ${one.ms95} / ${one.msMax}  ${one.waitSeconds}`),
      `all: ${counts.requests} requests, ${counts.rowsRead} rows read, ${counts.rowsWritten} rows written${counts.chargedRequests ? `; ${counts.chargedRequests} requests without row numbers charged as ${counts.chargedRead} read and ${counts.chargedWritten} written` : ''}`,
      `in Singapore at 5 ms a trip: ${singaporeMinutes} minutes (trips plus Turso's own time)`,
    ]
    return { totals: counts, lines, singaporeMinutes, text: text.map(safe).join('\n') }
  }

  return {
    real, caps, safe, say, transport, d1, empty, probe, requireOurs, mark, generation, listObjects, report,
    totals: () => structuredClone(totals),
    spent,
    get capped() { return state.capped },
    set phase(name) { state.phase = name },
    set label(name) { state.label = name },
    /** The slowest statements, the slowest first: the words of the statement are this repository's, over made-up rows. */
    slow: () => [...slow].sort((a, b) => b.ms - a.ms).slice(0, 60),
    /** What applyMigrations of the release kit is given: the made-up address and keys, and the metered transport. */
    kit: () => ({
      env: { TURSO_DB_URL: MADE_UP_URL, TURSO_MIGRATE_TOKEN: MADE_UP_ACCESS, TURSO_CHECK_TOKEN: `x.${Buffer.from('{"a":"ro"}').toString('base64url')}.x` },
      fetchImpl: transport,
    }),
  }
}

/** Keeps the made-up rows of one run of `run` in `folder`. */
function readState(folder) {
  const file = path.join(folder, 'rehearsal-state.json')
  if (!fs.existsSync(file)) return null
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { throw new Stop('kept_state_unreadable') }
}
const writeState = (folder, state) => fs.writeFileSync(path.join(folder, 'rehearsal-state.json'), JSON.stringify(state))

module.exports = { openRehearsal, capsFor, readState, writeState, Stop, MADE_UP_URL, MADE_UP_ACCESS, MARK, WORST_CASE }
