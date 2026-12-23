'use strict'
// The backend the SQL driver contract suite runs the libSQL driver through: the driver, an injected fetch, and the fake Hrana
// server over node:sqlite (fake_hrana_server.cjs; its header lists what is guessed).
//   libsqlBackend({ server, wrapFetch }): server = options of createFakeHranaServer; wrapFetch(fetch) = a fetch that rewrites
//   or counts requests (positive controls). `facts` pin what this provider reports and where it differs from D1.
const { createFakeHranaServer } = require('./fake_hrana_server.cjs')
const { loadLibsql } = require('./sql_libsql_load.cjs')

const TOKEN = 'fake-hrana-token'
const DB_URL = 'libsql://fake-database-fake-org.turso.io'

/** Declared differences from D1 (D1_FACTS in sql_driver_backends.cjs): a failed batch names its step; `changes` excludes trigger rows; blobs are Uint8Array. */
const LIBSQL_FACTS = {
  reportsStepIndex: true,
  changesCountTriggers: false,
  triggerInsertChanges: 1,
  blobShape: 'bytes',
  aboveSafeIntegerReadsAs: 9007199254740992,
  duplicateColumns: { lastWins: true, description: 'the last column of that name wins (the same rule as D1)' },
  canSendUndefined: true,
  // The libSQL driver never sets the D1-only text-retry field.
  legacyTextRetry: { unique: false, syntax: false, guard: false, jsonGuard: false, drop: false },
}

function libsqlBackend({ server: serverOptions = {}, wrapFetch = (fetch) => fetch, driverOptions = {} } = {}) {
  const { createLibsqlDriver } = loadLibsql()
  const server = createFakeHranaServer({ token: TOKEN, ...serverOptions })
  const driver = createLibsqlDriver({ url: DB_URL, authToken: TOKEN, fetch: wrapFetch(server.fetch), location: 'fake', ...driverOptions })
  const toNumber = (value) => (typeof value === 'bigint' ? Number(value) : value)
  return {
    name: 'libSQL driver on the fake Hrana server',
    kind: 'fake-hrana',
    foreignKeys: true,
    driver,
    server,
    dropNext() { server.next({ drop: 'after' }) },
    async setup(sqls) { for (const sql of sqls) server.db.exec(sql) },
    async raw(sql, args = []) {
      const statement = server.db.prepare(sql)
      statement.setReadBigInts(true)
      return statement.all(...args).map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, toNumber(value)])))
    },
    facts: { ...LIBSQL_FACTS },
    async close() { server.close() },
  }
}

// A real server (or anything that answers like one) as a contract backend. `target` is openTarget() of sql_parity_run.cjs.
// The suite names its tables c_...; here each gets the run's prefix on the way out and loses it on the way back, so the run
// touches only its own tables and the suite stays as it is. Foreign keys are on per batch, as the driver sets them.
const CONTRACT_NAMES = /\bc_(?=(?:items|log|plain|values|guarded|items_ai|guard_bi|parent|child|norowid|dup_a|dup_b|no_such_table|missing)\b)/g

function libsqlRealBackend({ target, prefix, protocol = 'v3' }) {
  let dropAfter = false
  const prefixed = (sql) => sql.replace(CONTRACT_NAMES, `${prefix}c_`)
  const renaming = async (input, init) => {
    const body = JSON.parse(init.body)
    for (const request of body.requests) {
      for (const one of request.batch ? request.batch.steps : [request]) {
        if (one.stmt) one.stmt.sql = prefixed(one.stmt.sql)
      }
    }
    const response = await target.fetch(input, { ...init, body: JSON.stringify(body) })
    const text = (await response.text()).split(prefix).join('')
    if (dropAfter) {
      dropAfter = false
      throw new TypeError('fetch failed')
    }
    return new Response(text, { status: response.status, headers: { 'content-type': 'application/json' } })
  }
  return {
    name: `libSQL driver over ${protocol}`,
    kind: 'libsql-server',
    foreignKeys: true,
    driver: target.driver({ protocol, fetch: renaming }),
    /** The server gets the next request and answers it; the driver never sees the answer. */
    dropNext() { dropAfter = true },
    async setup(sqls) { for (const sql of sqls) await target.raw(prefixed(sql)) },
    async raw(sql, args = []) { return target.raw(prefixed(sql), args) },
    facts: { ...LIBSQL_FACTS },
    async close() {},
  }
}

module.exports = { libsqlBackend, libsqlRealBackend, LIBSQL_FACTS, TOKEN, DB_URL }
