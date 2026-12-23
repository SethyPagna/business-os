'use strict'
// An in-process Hrana v3 pipeline endpoint over node:sqlite: `server.fetch(url, init)` stands in for fetch, no socket.
// It is a reading of the Hrana 3 spec (sqld docs/HRANA_3_SPEC.md) and has never met a real libsql-server. Where the spec is
// silent, or where this file guesses what Turso really sends, the line says GUESS: the list a later slice that has a real
// libsql-server must check:
//   GUESS error wording: message = 'SQLite error: <engine text>', code = the extended SQLite name (SQLITE_CONSTRAINT_UNIQUE).
//   GUESS a quota stop is HTTP 403 with a body that says Blocked, or a pipeline error with code BLOCKED.
//   GUESS affected_row_count is 0 for a read and excludes trigger rows; last_insert_rowid is null unless rows were written.
//   GUESS rows_read is the row count returned, rows_written the connection's total_changes delta (trigger rows included).
//   GUESS query_duration_ms is a float of milliseconds; blobs are sent as base64 without padding.
//   GUESS an unknown or closed baton is HTTP 400; a stream left open (no close request) is kept until its baton is used.
//   GUESS a failed execute inside a pipeline does not stop the later requests (spec: each request answers on its own).
//   GUESS `PRAGMA foreign_keys` is OFF at the start of every stream, as Turso keeps it off per connection.
// Faithful on purpose: batch conditions (ok, error, not, and, or, is_autocommit) and per-step results, null for a skipped step,
// BEGIN-IMMEDIATE transactions that survive a failed statement until a ROLLBACK, a closed stream rolling back what it left open.
const { DatabaseSync } = require('node:sqlite')

const PRIMARY = { 1: 'SQLITE_ERROR', 5: 'SQLITE_BUSY', 6: 'SQLITE_LOCKED', 19: 'SQLITE_CONSTRAINT', 20: 'SQLITE_MISMATCH', 18: 'SQLITE_TOOBIG', 25: 'SQLITE_RANGE' }
const EXTENDED = { 1811: 'SQLITE_CONSTRAINT_TRIGGER', 2067: 'SQLITE_CONSTRAINT_UNIQUE', 787: 'SQLITE_CONSTRAINT_FOREIGNKEY', 275: 'SQLITE_CONSTRAINT_CHECK', 1299: 'SQLITE_CONSTRAINT_NOTNULL', 1555: 'SQLITE_CONSTRAINT_PRIMARYKEY' }

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function toBinding(value) {
  switch (value && value.type) {
    case 'null': return null
    case 'integer': return BigInt(value.value)
    case 'float': return Number(value.value)
    case 'text': return String(value.value)
    case 'blob': return new Uint8Array(Buffer.from(value.base64, 'base64'))
    default: throw new Error(`unknown value type ${value && value.type}`)
  }
}

function toHranaValue(value) {
  if (value === null || value === undefined) return { type: 'null' }
  if (typeof value === 'bigint') return { type: 'integer', value: value.toString() }
  if (typeof value === 'number') return { type: 'float', value }
  if (typeof value === 'string') return { type: 'text', value }
  return { type: 'blob', base64: Buffer.from(value).toString('base64').replace(/=+$/, '') }
}

function hranaError(error) {
  if (error && typeof error.errcode === 'number') {
    return { message: `SQLite error: ${error.message}`, code: EXTENDED[error.errcode] || PRIMARY[error.errcode & 0xff] || 'SQLITE_ERROR' }
  }
  return { message: String(error && error.message ? error.message : error), code: null }
}

/** options: token, ignoreConditions (the positive control: every step runs whatever its condition says), failPragma (the server
 * refuses PRAGMA foreign_keys with an error answer), skipCommit (a broken server answers a COMMIT step as skipped without running it),
 * versions (the pipeline protocols this server answers; any other path is 404). Hrana 2 has no `is_autocommit` condition. */
function createFakeHranaServer({ token = 'fake-hrana-token', ignoreConditions = false, failPragma = false, skipCommit = false, versions = ['v3', 'v2'] } = {}) {
  const db = new DatabaseSync(':memory:')
  let writeLocks = 0
  let protocol = 'v3'
  const streams = new Map()
  const faults = []
  const stats = { pipelines: 0, bodies: [], authorizations: [], applied: 0 }
  let batonCounter = 0

  const lastRowIdStatement = db.prepare('SELECT last_insert_rowid() AS id')
  lastRowIdStatement.setReadBigInts(true)
  const total = () => Number(db.prepare('SELECT total_changes() AS n').get().n)

  function startStream() {
    if (db.isTransaction) db.exec('ROLLBACK')
    db.exec('PRAGMA foreign_keys = OFF')
  }

  function endStream() {
    if (db.isTransaction) db.exec('ROLLBACK')
  }

  function execute(stmt) {
    const started = performance.now()
    if (failPragma && /^\s*PRAGMA\s+foreign_keys/i.test(stmt.sql)) throw Object.assign(new Error('not authorized'), { errcode: 23 })
    // MODEL of another connection holding SQLite's write lock: taking it (BEGIN IMMEDIATE, or a write) answers busy, reading does not.
    if (writeLocks > 0 && /^\s*(?:BEGIN\s+(?:IMMEDIATE|EXCLUSIVE)|insert|update|delete|replace)\b/i.test(stmt.sql)) throw Object.assign(new Error('database is locked'), { errcode: 5 })
    const statement = db.prepare(stmt.sql)
    const args = (stmt.args || []).map(toBinding)
    statement.setReadBigInts(true)
    statement.setReturnArrays(true)
    const cols = statement.columns().map((col) => ({ name: col.name, decltype: col.type ?? null }))
    const before = total()
    let rows = []
    if (cols.length > 0) rows = statement.all(...args)
    else statement.run(...args)
    const delta = total() - before
    const direct = delta === 0 ? 0 : Number(db.prepare('SELECT changes() AS n').get().n)
    const lastRowId = delta === 0 ? null : String(lastRowIdStatement.get().id)
    stats.applied += delta > 0 ? 1 : 0
    return {
      cols,
      rows: stmt.want_rows === false ? [] : rows.map((row) => row.map(toHranaValue)),
      affected_row_count: direct,
      last_insert_rowid: lastRowId,
      replication_index: null,
      rows_read: rows.length,
      rows_written: delta,
      query_duration_ms: performance.now() - started,
    }
  }

  function holds(condition, results, errors, upTo) {
    if (!condition) return true
    const stepOf = (c) => {
      if (!Number.isInteger(c.step) || c.step < 0 || c.step >= upTo) throw new Error('condition refers to a step that has not run')
      return c.step
    }
    switch (condition.type) {
      case 'ok': { const s = stepOf(condition); return results[s] !== null && errors[s] === null }
      case 'error': { const s = stepOf(condition); return errors[s] !== null }
      case 'not': return !holds(condition.cond, results, errors, upTo)
      case 'and': return condition.conds.every((c) => holds(c, results, errors, upTo))
      case 'or': return condition.conds.some((c) => holds(c, results, errors, upTo))
      case 'is_autocommit':
        if (protocol === 'v2') throw new Error('unknown condition is_autocommit (Hrana 3 only)')
        return !db.isTransaction
      default: throw new Error(`unknown condition ${condition.type}`)
    }
  }

  function batch(steps) {
    const results = []
    const errors = []
    steps.forEach((step, index) => {
      if (!ignoreConditions && !holds(step.condition, results, errors, index)) {
        results.push(null)
        errors.push(null)
        return
      }
      if (skipCommit && step.stmt.sql === 'COMMIT') {
        results.push(null)
        errors.push(null)
        return
      }
      try {
        results.push(execute(step.stmt))
        errors.push(null)
      } catch (error) {
        results.push(null)
        errors.push(hranaError(error))
      }
    })
    return { step_results: results, step_errors: errors }
  }

  function handle(body) {
    let baton = body.baton
    if (baton === null || baton === undefined) {
      startStream()
      batonCounter += 1
      baton = `baton-${batonCounter}`
      streams.set(baton, true)
    } else if (!streams.has(baton)) {
      return json(400, { error: 'the stream has expired or never existed' })
    }
    let closed = false
    const results = body.requests.map((request) => {
      if (closed) return { type: 'error', error: { message: 'the stream is closed', code: null } }
      try {
        if (request.type === 'execute') return { type: 'ok', response: { type: 'execute', result: execute(request.stmt) } }
        if (request.type === 'batch') return { type: 'ok', response: { type: 'batch', result: batch(request.batch.steps) } }
        // Runs the statements in order and stops at the first that fails, as sqlite3_exec does.
        if (request.type === 'sequence') {
          db.exec(request.sql)
          return { type: 'ok', response: { type: 'sequence' } }
        }
        if (request.type === 'close') {
          closed = true
          return { type: 'ok', response: { type: 'close' } }
        }
        return { type: 'error', error: { message: `unknown request type ${request.type}`, code: null } }
      } catch (error) {
        return { type: 'error', error: hranaError(error) }
      }
    })
    if (closed) {
      endStream()
      streams.delete(baton)
    }
    return json(200, { baton: closed ? null : baton, base_url: null, results })
  }

  return {
    db,
    stats,
    /** The next request meets this fault once: { drop: 'before' | 'after' } | { status, body } | { malformed: true } | { echo: text } (an error answer whose message is that text). */
    next(fault) { faults.push(fault) },
    openStreams: () => streams.size,
    /** Holds the write lock as a second connection would; returns the release. */
    holdWriteLock() {
      writeLocks += 1
      return () => { writeLocks -= 1 }
    },
    async fetch(url, init = {}) {
      const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([key, value]) => [key.toLowerCase(), value]))
      stats.pipelines += 1
      stats.authorizations.push(headers.authorization)
      const version = /\/(v\d+)\/pipeline$/.exec(String(url))?.[1]
      if (!version || !versions.includes(version)) return json(404, { error: 'not found' })
      protocol = version
      if (init.method !== 'POST') return json(405, { error: 'method not allowed' })
      if (headers.authorization !== `Bearer ${token}`) return json(401, { error: 'unauthorized' })
      const fault = faults.shift()
      if (fault && fault.drop === 'before') throw new TypeError('fetch failed')
      if (fault && fault.status) return new Response(fault.body ?? '', { status: fault.status })
      let body
      try {
        body = JSON.parse(init.body)
      } catch {
        return json(400, { error: 'the body is not JSON' })
      }
      stats.bodies.push(body)
      if (!Array.isArray(body.requests)) return json(400, { error: 'requests missing' })
      if (fault && fault.echo !== undefined) return json(200, { baton: null, base_url: null, results: body.requests.map(() => ({ type: 'error', error: { message: fault.echo, code: fault.code ?? null } })) })
      const answer = handle(body)
      if (fault && fault.drop === 'after') throw new TypeError('fetch failed')
      if (fault && fault.malformed) return new Response('<html>bad gateway</html>', { status: 200 })
      return answer
    },
    close() { db.close() },
  }
}

module.exports = { createFakeHranaServer }
