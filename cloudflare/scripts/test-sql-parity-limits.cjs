// What Turso documents thinly or not at all, measured (design 2026-12-24, slice 3, 10.4 G23 and G25, section 11):
// a second writer, the transaction and idle limits, how large one transaction may be, commit and read times.
// Times are taken from the machine that runs this, so they include its distance to the database, not the Worker's.
// On the stand-in there are no limits to find: those items answer "not-measured" and the ladders stay short.
// Run: node scripts/test-sql-parity-limits.cjs
const { runSuite, safe } = require('./harness/sql_parity_run.cjs')
const { loadLibsql } = require('./harness/sql_libsql_load.cjs')
const { loadFacade } = require('./harness/sql_parity_facade.cjs')

const COMMITS = 200
const READS = 100
const HOLD_SECONDS = [1, 3, 4.5, 6, 9]
const IDLE_SECONDS = [8, 12]
const COUNTED_PROBE_ROWS = 10_000
const DDL_ROUNDS = 5

const q = (sql, ...args) => ({ sql, args })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const counter = (rows) => `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${rows})`

function spread(times) {
  const sorted = [...times].sort((a, b) => a - b)
  const at = (part) => Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * part) - 1)] * 10) / 10
  return { count: sorted.length, medianMs: at(0.5), p95Ms: at(0.95), maxMs: at(1) }
}

runSuite('sql-parity-limits', async ({ target, report, prefix: p }) => {
  const { isSqlError } = loadLibsql()
  let protocol = 'v3'
  const [probe] = await target.driver({ protocol }).independent([q('SELECT 1')])
  if (isSqlError(probe)) protocol = 'v2'
  report.measured('protocol', `this file uses ${protocol}`)
  const driver = target.driver({ protocol })
  const seconds = (n) => (target.real ? n * 1000 : n * 5)
  const marks = `${p}marks`
  await target.raw(`CREATE TABLE ${marks}(id INTEGER PRIMARY KEY, tag TEXT)`)
  const mark = (tag) => q(`INSERT INTO ${marks}(tag) VALUES (?)`, tag)
  const saved = async (tag) => (await target.raw(`SELECT count(*) AS n FROM ${marks} WHERE tag = ?`, [tag]))[0].n

  await report.item('server', async () => {
    const version = await target.get('/version')
    const health = await target.get('/health')
    const [row] = await target.raw('SELECT sqlite_version() AS v')
    report.measured('server', `SQLite ${row.v}; GET /version ${version.status} ${version.text}; GET /health ${health.status}`)
  })

  await report.item('one-row-read-time', async () => {
    await target.raw(`INSERT INTO ${marks}(id, tag) VALUES (1, 'read')`)
    const times = []
    for (let i = 0; i < READS; i += 1) {
      const started = performance.now()
      const [out] = await driver.independent([q(`SELECT tag FROM ${marks} WHERE id = 1`)])
      if (isSqlError(out)) throw out
      times.push(performance.now() - started)
    }
    const found = spread(times)
    report.measured('one-row-read-time', `round trip of a one-row read: median ${found.medianMs} ms, p95 ${found.p95Ms} ms`, found)
  })

  await report.item('commit-time', async () => {
    const times = []
    for (let i = 0; i < COMMITS; i += 1) {
      const started = performance.now()
      await driver.atomic([mark('commit')])
      times.push(performance.now() - started)
    }
    const found = spread(times)
    const n = await saved('commit')
    if (n !== COMMITS) throw new Error(`${n} rows saved by ${COMMITS} commits`)
    report.measured('commit-time', `${COMMITS} commits: median ${found.medianMs} ms, p95 ${found.p95Ms} ms, max ${found.maxMs} ms`, found)
  })

  /** Holds the database's write lock as a second Worker would: an open transaction. The stand-in can only model it. */
  async function holdWriter(tag) {
    if (!target.real) {
      const release = target.server.holdWriteLock()
      return { commit: async () => release(), close: async () => {} }
    }
    const connection = target.stream()
    await connection.exec('BEGIN IMMEDIATE')
    await connection.exec(`INSERT INTO ${marks}(tag) VALUES (?)`, [tag])
    return { commit: () => connection.exec('COMMIT'), close: () => connection.close() }
  }

  await report.item('G25-second-writer', async () => {
    for (const mode of ['independent', 'atomic']) {
      const holder = await holdWriter(`holder-${mode}`)
      const statement = mark(`second-${mode}`)
      const started = performance.now()
      let error = null
      try {
        const out = await driver[mode]([statement])
        if (isSqlError(out[0])) error = out[0]
      } catch (thrown) {
        if (!isSqlError(thrown)) throw thrown
        error = thrown
      }
      const ms = Math.round(performance.now() - started)
      const [reader] = await driver.independent([q(`SELECT count(*) AS n FROM ${marks} WHERE tag = ?`, `holder-${mode}`)])
      // Whether the first writer could still commit says if the server ended its transaction to let the second one in.
      const holderCommit = await holder.commit().then(() => 'accepted', (thrown) => safe(thrown.message))
      await holder.close()
      const turso = { code: error?.code ?? 'accepted', retryable: error?.retryable ?? null, raw: error ? safe(error.raw) : null, ms, readWhileHeld: isSqlError(reader) ? reader.code : reader.rows[0].n, holderCommit, holderRowsSaved: await saved(`holder-${mode}`) }
      const detail = { statements: [statement.sql], d1: 'a second writer waits its turn and saves', turso }
      if (error?.code === 'busy' && error.retryable && (await saved(`second-${mode}`)) === 0) report.difference(`G25-second-writer-${mode}`, detail, 'second-writer-busy')
      else if (!error) report.measured(`G25-second-writer-${mode}`, `the server let the second writer wait ${ms} ms and saved it`, detail)
      else report.difference(`G25-second-writer-${mode}`, detail)
    }
  })

  await report.item('G25-facade-waits', async () => {
    const { createD1Facade } = loadFacade()
    const facade = createD1Facade(driver)
    const holder = await holdWriter('holder-facade')
    const release = sleep(target.real ? 800 : 300).then(() => holder.commit())
    const statement = mark('facade')
    const started = performance.now()
    const failure = await facade.prepare(statement.sql).bind(...statement.args).run().then(() => null, (error) => error)
    const ms = Math.round(performance.now() - started)
    await release.catch(() => undefined)
    await holder.close()
    const turso = { code: failure?.code ?? 'saved', raw: failure ? safe(failure.message) : null, ms, savedRows: await saved('facade') }
    if (!failure && turso.savedRows === 1) report.same('G25-facade-waits', { statements: [statement.sql], answer: turso, note: `saved once after waiting ${ms} ms for the other writer` })
    else report.difference('G25-facade-waits', { statements: [statement.sql], d1: 'saved once', turso })
  })

  await report.item('G23-transaction-time', async () => {
    const outcomes = []
    for (const held of HOLD_SECONDS) {
      const connection = target.stream()
      const tag = `held-${held}`
      let error = null
      try {
        await connection.exec('BEGIN IMMEDIATE')
        await connection.exec(`INSERT INTO ${marks}(tag) VALUES (?)`, [tag])
        await sleep(seconds(held))
        await connection.exec('COMMIT')
      } catch (thrown) {
        error = safe(thrown.message)
      }
      await connection.close()
      const rows = await saved(tag)
      outcomes.push({ heldSeconds: held, error, savedRows: rows })
      if ((error === null) !== (rows === 1)) {
        report.difference('G23-transaction-time-truth', { statements: ['BEGIN IMMEDIATE; INSERT; wait; COMMIT'], d1: 'an error means nothing was saved', turso: outcomes.at(-1) })
        return
      }
      if (error !== null) break
    }
    if (!target.real) return report.notMeasured('G23-transaction-time', 'the stand-in has no time limit')
    const refused = outcomes.find((one) => one.error !== null)
    const accepted = outcomes.filter((one) => one.error === null).map((one) => one.heldSeconds)
    if (refused) report.difference('G23-transaction-time', { statements: ['BEGIN IMMEDIATE; INSERT; wait; COMMIT'], d1: 'a batch may run 30 s', turso: { longestAcceptedSeconds: Math.max(0, ...accepted), firstRefused: refused } }, 'transaction-time-limit')
    else report.measured('G23-transaction-time', `no refusal up to ${HOLD_SECONDS.at(-1)} s held open`, { outcomes })
  })

  await report.item('idle-stream', async () => {
    const connection = target.stream()
    const outcomes = []
    await connection.exec('SELECT 1')
    for (const idle of IDLE_SECONDS) {
      await sleep(seconds(idle))
      const error = await connection.exec('SELECT 1').then(() => null, (thrown) => safe(thrown.message))
      outcomes.push({ idleSeconds: idle, error })
      if (error) break
    }
    await connection.close()
    if (!target.real) return report.notMeasured('idle-stream', 'the stand-in keeps a stream for ever')
    report.measured('idle-stream', outcomes.map((one) => `idle ${one.idleSeconds} s: ${one.error ? `refused (${one.error})` : 'still open'}`).join('; '), { outcomes })
  })

  /** Grows one transaction until it is refused. Each batch starts with a marker row, which must be gone after a refusal. */
  async function ladder(id, sizes, statementsFor) {
    const steps = []
    const large = target.driver({ protocol, timeoutMs: 90_000 })
    for (const size of sizes) {
      const tag = `${id}-${size}`
      const statements = [mark(tag), ...statementsFor(size)]
      const started = performance.now()
      let error = null
      try {
        await large.atomic(statements)
      } catch (thrown) {
        if (!isSqlError(thrown)) throw thrown
        error = { code: thrown.code, raw: safe(thrown.raw).slice(0, 300) }
      }
      const ms = Math.round(performance.now() - started)
      const rows = await saved(tag)
      steps.push({ size, ms, error, markerSaved: rows })
      if (!error && rows !== 1) throw new Error(`accepted at ${size} but the marker row is not there`)
      if (error && rows !== 0 && error.code !== 'outcome_unknown') {
        report.difference(`${id}-rollback`, { statements: statements.slice(0, 2).map((one) => one.sql), d1: 'a refused batch saves nothing', turso: steps.at(-1) })
        return
      }
      if (error) break
    }
    const refused = steps.find((one) => one.error)
    const largest = steps.filter((one) => !one.error).at(-1)
    report.measured(id, `largest accepted: ${largest ? `${largest.size} (${largest.ms} ms)` : 'none'}${refused ? `; refused at ${refused.size}: ${refused.error.code} ${refused.error.raw}` : '; no refusal in the range tried'}`, { steps })
  }

  const short = (sizes, standIn) => (target.real ? sizes : standIn)

  await report.item('grow-statements', () => ladder('grow-statements', short([100, 1000, 5000, 20000], [100, 1000]), (n) => Array.from({ length: n }, () => q('SELECT 1'))))

  // The filler rows go to their own table: `saved` scans the marker table, and every scanned row is a row read.
  await target.raw(`CREATE TABLE ${p}bulk(x INTEGER)`)

  await report.item('grow-write-statements', () => ladder('grow-write-statements', short([100, 500, 1500], [100]), (n) => Array.from({ length: n }, () => q(`INSERT INTO ${p}bulk VALUES (1)`))))

  await report.item('grow-rows-written', async () => {
    await ladder('grow-rows-written', short([1000, 5000], [100]), (n) => [q(`INSERT INTO ${p}bulk ${counter(n)} SELECT x FROM c`)])
  })

  await report.item('grow-request-megabytes', () => ladder('grow-request-megabytes', short([1, 4, 16, 32], [1]), (n) => [q('SELECT length(?) AS n', 'x'.repeat(n * 1024 * 1024))]))

  await report.item('grow-run-time', async () => {
    const read = target.meter.rowsRead
    await driver.atomic([q(`${counter(COUNTED_PROBE_ROWS)} SELECT count(*) AS n FROM c`)])
    const counted = target.meter.rowsRead - read
    if (counted >= COUNTED_PROBE_ROWS) return report.notMeasured('grow-run-time', `the server counts generated rows as rows read (${counted} for ${COUNTED_PROBE_ROWS}), so this ladder would break the run budget`)
    await ladder('grow-run-time', short([1_000_000, 4_000_000, 16_000_000, 64_000_000], [10_000]), (n) => [q(`${counter(n)} SELECT count(*) AS n FROM c`)])
  })

  // Here and not in the behaviour file: every trigger statement reads the schema, so the rounds are dear in rows read.
  await report.item('trigger-ddl-time', async () => {
    const tables = Array.from({ length: 15 }, (_, i) => `${p}busy${i}`)
    const events = ['INSERT', 'UPDATE', 'DELETE']
    const names = tables.flatMap((table) => events.map((event) => ({ name: `${table}_${event[0]}`, sql: `CREATE TRIGGER ${table}_${event[0]} AFTER ${event} ON ${table} BEGIN SELECT 1; END` })))
    for (const table of tables) await target.raw(`CREATE TABLE ${table}(v INTEGER)`)
    for (const one of names) await target.raw(one.sql)
    const statements = [...names.map((one) => q(`DROP TRIGGER ${one.name}`)), ...names.map((one) => q(one.sql))]
    const times = []
    for (let round = 0; round < (target.real ? DDL_ROUNDS : 2); round += 1) {
      const started = performance.now()
      await driver.atomic(statements)
      times.push(Math.round(performance.now() - started))
    }
    times.sort((a, b) => a - b)
    report.measured('trigger-ddl-time', `drop and create ${names.length} triggers in one transaction, ${times.length} times: median ${times[Math.floor(times.length / 2)]} ms, max ${times.at(-1)} ms (design 11.5: no-go over 1000 ms)`, { milliseconds: times })
  })

  await report.item('cut-off-call', async () => {
    const times = []
    for (let i = 0; i < 5; i += 1) {
      const started = performance.now()
      await driver.independent([q('SELECT 1')])
      times.push(performance.now() - started)
    }
    const outcomes = []
    for (const part of [0.5, 0.75, 0.95]) {
      const limit = Math.max(1, Math.round(spread(times).medianMs * part))
      const tag = `cut-${part}`
      // Cut off on purpose, and known to be one row: not charged as the worst case.
      const [out] = await target.sized({ read: 10, written: 10 }, () => driver.independent([mark(tag)], { timeoutMs: limit }))
      await sleep(seconds(2))
      outcomes.push({ limitMs: limit, code: isSqlError(out) ? out.code : 'accepted', savedRows: await saved(tag) })
    }
    const wrong = outcomes.filter((one) => one.code !== 'outcome_unknown' && one.code !== 'accepted')
    if (wrong.length) report.difference('cut-off-call', { statements: [mark('cut').sql], d1: 'a cut-off write is reported as unknown', turso: outcomes })
    else report.measured('cut-off-call', outcomes.map((one) => `cut at ${one.limitMs} ms: ${one.code}, rows saved ${one.savedRows}`).join('; '), { outcomes })
  })

  report.notMeasured('key-invalidation-time', 'needs an account key, which this job must not have: a step for the owner rehearsal (design 11.12)')
})
