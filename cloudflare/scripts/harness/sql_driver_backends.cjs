'use strict'
// Backends the SQL driver contract suite runs through. A backend is
//   { name, driver, setup(sqls), raw(sql, args), facts, close() }
// `driver` is a SqlDriver; `raw` reads through the underlying database directly (no driver) so a test can check what a
// write left behind; `facts` are the per-backend answers the contract suite pins (what D1 reports, not what we wish).
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { loadSqlDriver, sqlDriverDir } = require('./sql_driver_load.cjs')

/** What workerd's D1 reports, measured by the Miniflare run of the contract suite; the shim must agree with it. */
const D1_FACTS = {
  reportsStepIndex: false,
  changesCountTriggers: true,
  triggerInsertChanges: 2,
  blobShape: 'array',
  aboveSafeIntegerReadsAs: 9007199254740992,
  duplicateColumns: { lastWins: true, description: 'the last column of that name wins' },
  // What lib/db.ts isRetryableD1Error answers for the error text, per failure kind. The RAISE guard is TRUE: its text has no "constraint failed" and carries D1_ERROR (review F8).
  legacyTextRetry: { unique: false, syntax: false, guard: true, jsonGuard: false, drop: true },
}

const EXTENDED = { 1811: 'SQLITE_CONSTRAINT_TRIGGER', 2067: 'SQLITE_CONSTRAINT_UNIQUE', 787: 'SQLITE_CONSTRAINT_FOREIGNKEY', 275: 'SQLITE_CONSTRAINT_CHECK', 1299: 'SQLITE_CONSTRAINT_NOTNULL', 1555: 'SQLITE_CONSTRAINT_PRIMARYKEY' }

/** The wording workerd's D1 gives an engine failure: `D1_ERROR: <text>: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)`. */
function d1Failure(error) {
  if ((error.errcode & 0xff) === 19 && EXTENDED[error.errcode]) return new Error(`D1_ERROR: ${error.message}: SQLITE_CONSTRAINT (extended: ${EXTENDED[error.errcode]})`)
  return new Error(`D1_ERROR: ${error.message}: SQLITE_ERROR`)
}

function toD1Value(value) {
  if (typeof value === 'bigint') return Number(value)
  if (value instanceof Uint8Array) return Array.from(value)
  return value
}

/** D1 stores an integral number as INTEGER and anything else as REAL; node:sqlite would bind every number as REAL. */
function asSqliteValue(value) {
  return typeof value === 'number' && Number.isInteger(value) && Math.abs(value) <= 2 ** 63 - 1024 ? BigInt(value) : value
}

/** A D1Database double over node:sqlite: D1's meta shape, trigger-inclusive `changes`, array blobs, numbers for integers, one transaction per batch. */
function d1Double({ foreignKeys = true } = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec(`PRAGMA foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`)
  db.limits.exprDepth = 100
  const total = () => Number(db.prepare('SELECT total_changes() AS n').get().n)
  let fault = null
  function execute(sql, args) {
    if (fault !== null) {
      const message = fault
      fault = null
      throw new Error(message)
    }
    let statement
    try {
      statement = db.prepare(sql)
      statement.setReadBigInts(true)
      const before = total()
      const isRead = statement.columns().length > 0
      const rows = isRead ? statement.all(...args).map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, toD1Value(value)]))) : []
      if (!isRead) statement.run(...args)
      const meta = db.prepare('SELECT total_changes() AS n, last_insert_rowid() AS id').get()
      return { results: rows, success: true, meta: { duration: 0, changes: Number(meta.n) - before, last_row_id: Number(meta.id), rows_read: 0, rows_written: 0, served_by_region: 'shim' } }
    } catch (error) {
      throw d1Failure(error)
    }
  }
  const prepare = (sql, args = []) => ({
    sql,
    args,
    bind: (...next) => prepare(sql, next.map(asSqliteValue)),
    all: async () => execute(sql, args),
    run: async () => execute(sql, args),
  })
  return {
    raw: db,
    /** The next statement fails once with this text, as D1 words a lost connection. */
    failNext(message) { fault = message },
    prepare,
    async batch(items) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const out = items.map((item) => execute(item.sql, item.args))
        db.exec('COMMIT')
        return out
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
}

function shimBackend({ foreignKeys = true } = {}) {
  const { createD1Driver } = loadSqlDriver()
  const d1 = d1Double({ foreignKeys })
  return {
    name: foreignKeys ? 'node:sqlite shim (foreign keys on)' : 'node:sqlite shim (foreign keys off)',
    kind: 'shim',
    foreignKeys,
    driver: createD1Driver(d1),
    dropNext() { d1.failNext('D1_ERROR: Network connection lost') },
    async setup(sqls) { for (const sql of sqls) d1.raw.exec(sql) },
    async raw(sql, args = []) { return (await d1.prepare(sql, args).all()).results },
    facts: { ...D1_FACTS, canSendUndefined: true },
    async close() { d1.raw.close() },
  }
}

function blobEncode(key, value) {
  if (typeof value === 'bigint') return { $bigint: String(value) }
  return value instanceof Uint8Array ? { $blob: Buffer.from(value).toString('base64') } : value
}

function workerScript(driverDir) {
  return `
    import { createD1Driver } from ${JSON.stringify(path.join(driverDir, 'd1Driver.ts').replace(/\\/g, '/'))}
    const decode = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? ('$blob' in v ? Uint8Array.from(atob(v.$blob), (c) => c.charCodeAt(0)) : '$bigint' in v ? BigInt(v.$bigint) : v) : v)
    const encode = (key, value) => (value instanceof Uint8Array ? { $blob: btoa(String.fromCharCode(...value)) } : value)
    const wire = (outcome) => (outcome instanceof Error
      ? { error: { name: outcome.name, code: outcome.code, retryable: outcome.retryable, legacyTextRetry: outcome.legacyTextRetry, raw: outcome.raw ?? outcome.message, guardCode: outcome.guardCode, stepIndex: outcome.stepIndex } }
      : outcome)
    export default { async fetch(request, env) {
      const body = await request.json()
      const driver = createD1Driver(env.DB)
      const stmts = (body.stmts || []).map((s) => ({ sql: s.sql, args: s.args.map(decode) }))
      try {
        if (body.op === 'setup') {
          for (const sql of body.sqls) await env.DB.prepare(sql).run()
          return Response.json({ ok: true })
        }
        if (body.op === 'raw') {
          const r = await env.DB.prepare(body.sql).bind(...body.args.map(decode)).all()
          return new Response(JSON.stringify({ results: r.results, meta: r.meta }, encode), { headers: { 'content-type': 'application/json' } })
        }
        if (body.op === 'independent') return new Response(JSON.stringify((await driver.independent(stmts)).map(wire), encode), { headers: { 'content-type': 'application/json' } })
        if (body.op === 'atomic') return new Response(JSON.stringify({ ok: await driver.atomic(stmts) }, encode), { headers: { 'content-type': 'application/json' } })
      } catch (error) {
        return Response.json({ thrown: wire(error) })
      }
      return Response.json({ error: 'unknown op' })
    } }
  `
}

async function miniflareBackend() {
  const { build } = require('esbuild')
  const { Miniflare, Log, LogLevel } = require('miniflare')
  const { unstable_splitSqlQuery: split } = require('wrangler')
  const mod = loadSqlDriver()
  const bundle = await build({
    stdin: { resolveDir: sqlDriverDir(), loader: 'ts', contents: workerScript(sqlDriverDir()) },
    bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', external: ['node:*', 'cloudflare:*'], logLevel: 'silent',
  })
  const mf = new Miniflare({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-08-01', compatibilityFlags: ['nodejs_compat'], port: 0, d1Databases: ['DB'], log: new Log(LogLevel.ERROR) })
  const call = async (body) => (await mf.dispatchFetch('http://sql.local/', { method: 'POST', body: JSON.stringify(body, blobEncode) })).json()
  const revive = (value) => (value && typeof value === 'object' && !Array.isArray(value) && '$blob' in value ? new Uint8Array(Buffer.from(value.$blob, 'base64')) : value)
  const reviveResult = (result) => ({ ...result, rows: result.rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, revive(value)]))) })
  const sqlError = (wire) => new mod.SqlError({ code: wire.code, retryable: wire.retryable, raw: wire.raw, guardCode: wire.guardCode, stepIndex: wire.stepIndex, legacyTextRetry: wire.legacyTextRetry })
  const driver = {
    kind: 'd1',
    async independent(stmts) {
      const out = await call({ op: 'independent', stmts })
      return out.map((one) => (one.error ? sqlError(one.error) : reviveResult(one)))
    },
    async atomic(stmts) {
      const out = await call({ op: 'atomic', stmts })
      if (out.thrown) throw sqlError(out.thrown.error ?? out.thrown)
      return out.ok.map(reviveResult)
    },
  }
  return {
    name: 'Miniflare D1 (workerd)',
    kind: 'miniflare',
    foreignKeys: true,
    driver,
    async setup(sqls) {
      const statements = sqls.flatMap((sql) => split(sql))
      const out = await call({ op: 'setup', sqls: statements })
      if (!out.ok) throw new Error(`setup failed: ${JSON.stringify(out)}`)
    },
    async raw(sql, args = []) {
      const out = await call({ op: 'raw', sql, args })
      if (out.thrown) throw new Error(out.thrown.raw)
      return out.results.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, revive(value)])))
    },
    facts: { ...D1_FACTS, canSendUndefined: false },
    async close() { await mf.dispose() },
  }
}

module.exports = { d1Double, shimBackend, miniflareBackend }
