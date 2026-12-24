// The shape of every refusal: the HTTP status, error code and message the server really sends, where in the answer they
// arrive, and the class the driver gives them, beside D1's class. Over v3 and v2, each statement alone, inside an
// independent batch, and at the first and a later step of an atomic batch. None of these refusals changes anything.
// Last, it records what the server does with two INSERTs in one string (at most 3 rows written, under 10 read for the checks).
// A class outside `want` fails the run, on the stand-in too: it words its refusals as the real server does
// (harness/sql_real_server_shapes.cjs).
// Run: node scripts/test-sql-parity-errors.cjs
const fs = require('node:fs')
const path = require('node:path')
const { runSuite, safe } = require('./harness/sql_parity_run.cjs')
const { shimBackend, miniflareBackend } = require('./harness/sql_driver_backends.cjs')
const { loadLibsql } = require('./harness/sql_libsql_load.cjs')
const { sqlDriverDir } = require('./harness/sql_driver_load.cjs')

const q = (sql, ...args) => ({ sql, args })
const HARMLESS = q('SELECT 1')
const MANY = 40_000

/** Where libsqlDriver.ts decides a class, found in the source so the line numbers follow it. */
function decidedAt(...patterns) {
  const lines = fs.readFileSync(path.join(sqlDriverDir(), 'libsqlDriver.ts'), 'utf8').split(/\r?\n/)
  return patterns.map((pattern) => `cloudflare/src/lib/sql/libsqlDriver.ts:${lines.findIndex((line) => pattern.test(line)) + 1}`)
}

function cases(p) {
  const t = `${p}e`
  const marks = Array(MANY).fill('?').join(',')
  const many = Array(MANY).fill(1)
  const raises = [
    ['raise-text', 'some text'],
    ['raise-ends-double-quote', 'refused "b"'],
    ['raise-ends-single-quote', "it is 'closed'"],
    ['raise-starts-quote', '"a" refused'],
    ['raise-ends-backtick', 'use `x`'],
  ]
  const setup = [
    `CREATE TABLE ${t}(id INTEGER PRIMARY KEY, u TEXT UNIQUE, nn TEXT NOT NULL, c INTEGER CHECK (c > 0), g INTEGER GENERATED ALWAYS AS (c * 2) VIRTUAL)`,
    `INSERT INTO ${t}(id, u, nn, c) VALUES (1, 'a', 'x', 1)`,
    `CREATE TABLE ${t}_kid(pid INTEGER REFERENCES ${t}(id))`,
    `CREATE TABLE ${t}_r(n INTEGER)`,
    ...raises.map(([, text], i) => `CREATE TRIGGER ${t}_r${i} BEFORE INSERT ON ${t}_r WHEN NEW.n = ${i} BEGIN SELECT RAISE(ABORT, '${text.replace(/'/g, "''")}'); END`),
  ]
  const insert = (columns, values) => q(`INSERT INTO ${t}(${columns}) VALUES (${values})`)
  const syntax = ['syntax_schema']
  const constraint = ['constraint']
  const refusedForGood = ['syntax_schema', 'unknown']
  const list = [
    ['syntax-error', q('SELEC 1'), syntax],
    ['syntax-error-read', q('SELECT FROM'), syntax],
    ['syntax-error-write', q(`INSERT INTO ${t} VALUES (`), syntax],
    ['no-such-table-read', q(`SELECT * FROM ${t}_missing`), syntax],
    ['no-such-table-write', q(`INSERT INTO ${t}_missing VALUES (1)`), syntax],
    ['no-such-column-read', q(`SELECT missing FROM ${t}`), syntax],
    ['no-such-column-write', q(`UPDATE ${t} SET missing = 1`), syntax],
    ['table-already-exists', q(`CREATE TABLE ${t}(x)`), refusedForGood],
    ['unique', insert('u, nn', "'a', 'y'"), constraint],
    ['primary-key', insert('id, nn', "1, 'y'"), constraint],
    ['not-null', insert('u, nn', "'n', NULL"), constraint],
    ['check', insert('nn, c', "'y', -1"), constraint],
    ['foreign-key', q(`INSERT INTO ${t}_kid VALUES (999)`), constraint],
    ['datatype-mismatch', insert('id, nn', "'abc', 'y'"), ['type']],
    ['generated-column-write', q(`UPDATE ${t} SET g = 1`), refusedForGood],
    ['too-many-values-read', q(`SELECT 1 WHERE 1 IN (${marks})`, ...many), ['too_large']],
    ['too-many-values-write', q(`DELETE FROM ${t}_kid WHERE pid IN (${marks})`, ...many), ['too_large']],
    ...raises.map(([name, text], i) => [name, q(`INSERT INTO ${t}_r VALUES (${i})`), ['guard'], text]),
    ['attach', q(`ATTACH DATABASE ':memory:' AS ${t}_other`), [...refusedForGood, 'accepted']],
    ['pragma-journal-mode', q('PRAGMA journal_mode = WAL'), [...refusedForGood, 'accepted']],
    ['pragma-user-version', q('PRAGMA user_version = 0'), [...refusedForGood, 'accepted']],
    ['vacuum', q('VACUUM'), [...refusedForGood, 'accepted']],
    ['missing-function-read', q('SELECT no_such_function(1)'), syntax],
    ['missing-function-write', q(`INSERT INTO ${t}_kid VALUES (no_such_function(1))`), syntax],
  ]
  return { setup, list: list.map(([name, statement, want, raised]) => ({ name, statement, want, raised })) }
}

const MODES = {
  alone: { call: (driver, s) => driver.independent([s]), pick: (out) => out[0] },
  'independent-batch': { call: (driver, s) => driver.independent([HARMLESS, s, HARMLESS]), pick: (out) => out[1] },
  'atomic-step-0': { call: (driver, s) => driver.atomic([s, HARMLESS]), pick: () => null },
  'atomic-later': { call: (driver, s) => driver.atomic([HARMLESS, HARMLESS, s]), pick: () => null },
}

/** Every error in one HTTP answer, as received: the request it answers and, in a batch, the step. */
function errorsIn(text) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return [{ body: text.slice(0, 300) }]
  }
  if (!Array.isArray(body.results)) return [{ body: text.slice(0, 300) }]
  const found = []
  body.results.forEach((one, request) => {
    if (one.type === 'error') found.push({ request, step: null, code: one.error?.code ?? null, message: one.error?.message })
    const steps = one.response?.result?.step_errors || []
    steps.forEach((error, step) => {
      if (error) found.push({ request, step, code: error.code ?? null, message: error.message })
    })
  })
  return found
}

runSuite('sql-parity-errors', async ({ target, report, prefix: p }) => {
  const { isSqlError } = loadLibsql()
  const d1 = process.env.PARITY_D1 === 'miniflare' ? await miniflareBackend() : shimBackend()
  report.measured('d1-side', d1.name)
  try {
    const { setup, list } = cases(p)
    for (const sql of setup) {
      for (const driver of [d1.driver, target.driver()]) {
        const [out] = await driver.independent([q(sql)])
        if (isSqlError(out)) throw new Error(`setup refused "${sql.slice(0, 80)}": ${out.raw}`)
      }
    }

    async function classOf(driver, mode, statement) {
      let error = null
      try {
        const out = await mode.call(driver, statement)
        const own = mode.pick(out)
        if (own && isSqlError(own)) error = own
      } catch (thrown) {
        if (!isSqlError(thrown)) throw thrown
        error = thrown
      }
      if (!error) return { code: 'accepted' }
      return { code: error.code, guardCode: error.guardCode ?? null, stepIndex: error.stepIndex ?? null, raw: safe(error.raw).slice(0, 300) }
    }

    const table = []
    for (const protocol of ['v3', 'v2']) {
      for (const one of list) {
        await report.item(`${one.name} (${protocol})`, async () => {
          const modes = {}
          const wrong = []
          for (const [modeName, mode] of Object.entries(MODES)) {
            const answers = []
            const listening = async (input, init) => {
              const response = await target.fetch(input, init)
              const text = await response.text()
              answers.push({ status: response.status, errors: errorsIn(text).map((found) => JSON.parse(safe(JSON.stringify(found)))) })
              return new Response(text, { status: response.status, headers: { 'content-type': 'application/json' } })
            }
            const libsql = await classOf(target.driver({ protocol, fetch: listening }), mode, one.statement)
            const onD1 = await classOf(d1.driver, mode, one.statement)
            modes[modeName] = { http: answers.map((answer) => answer.status), server: answers.flatMap((answer) => answer.errors), driver: libsql, d1: onD1 }
            const textKept = one.raised === undefined || libsql.guardCode === one.raised
            if (!one.want.includes(libsql.code) || !textKept) wrong.push(modeName)
          }
          const first = modes.alone.server[0] || modes['atomic-later'].server[0]
          const classes = (side) => [...new Set(Object.values(modes).map((mode) => mode[side].code))].join('/')
          const row = {
            kind: one.name,
            protocol,
            http: modes.alone.http[0],
            serverCode: first ? first.code ?? null : null,
            serverMessage: first ? (first.message ?? first.body) : null,
            driverClass: Object.fromEntries(Object.entries(modes).map(([name, mode]) => [name, mode.driver.code])),
            guardCode: one.raised === undefined ? undefined : modes.alone.driver.guardCode,
            raised: one.raised,
            want: one.want,
            d1Class: classes('d1'),
            wrongIn: wrong,
          }
          if (wrong.length) row.decidedAt = decidedAt(...(one.raised === undefined ? [/^const REJECTED_CODE/, /const answered = /, /^function codeOf/] : [/^function raisedText/, /^function guardOf/]))
          table.push(row)
          const line = `server ${row.serverCode} "${String(row.serverMessage).slice(0, 110)}" | driver ${classes('driver')} | want ${one.want.join(' or ')} | D1 ${row.d1Class}${one.raised === undefined ? '' : ` | guard text ${JSON.stringify(row.guardCode)}`}`
          const detail = { statements: [one.statement.sql.slice(0, 200)], row, modes }
          if (!wrong.length) report.measured(`${one.name} (${protocol})`, line, detail)
          else report.difference(`${one.name} (${protocol})`, { ...detail, note: `wrong in ${wrong.join(', ')}: ${line}`, d1: row.d1Class, turso: row.driverClass })
        })
      }
    }
    report.measured('table', `${table.length} rows, ${table.filter((row) => row.wrongIn.length).length} with a wrong class or changed text`, { table })

    // Recorded, not judged: what the server does with two statements in one step. Sent without the driver, and the only
    // statements in this file that may change anything: at most 3 rows.
    const two = `${p}two`
    await target.raw(`CREATE TABLE ${two}(n INTEGER)`)
    if (target.server) target.server.expectTwoStatements = true
    for (const [name, sql] of [
      ['two-statements-both-valid', `INSERT INTO ${two} VALUES (1); INSERT INTO ${two} VALUES (2)`],
      ['two-statements-second-broken', `INSERT INTO ${two} VALUES (3); INSERT INTO ${two} VALUES (`],
    ]) {
      await report.item(name, async () => {
        const step = { stmt: { sql, args: [], want_rows: true } }
        const init = { method: 'POST', headers: { authorization: `Bearer ${target.authToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ baton: null, requests: [{ type: 'batch', batch: { steps: [step] } }, { type: 'close' }] }), signal: AbortSignal.timeout(60_000), redirect: 'manual' }
        // A refusal carries no row numbers: it is charged as these few rows, not as the worst case.
        const response = await target.sized({ read: 10, written: 10 }, () => target.fetch(`${target.base}/v3/pipeline`, init))
        const server = errorsIn(await response.text()).map((found) => JSON.parse(safe(JSON.stringify(found))))
        const rows = (await target.raw(`SELECT n FROM ${two} ORDER BY n`)).map((row) => row.n)
        const answered = server.length ? `${server[0].code} "${String(server[0].message ?? server[0].body).slice(0, 160)}"` : 'no error'
        report.measured(name, `HTTP ${response.status}, ${answered} | rows in the table now: [${rows.join(', ')}]`, { statements: [sql], http: response.status, server, rows })
      })
    }
  } finally {
    await d1.close()
  }
})
