// The SqlDriver contract suite on a real Turso database, over Hrana v3 and v2 (design 2026-12-24, slice 3).
// Stand-in by default; see scripts/harness/sql_parity_run.cjs. The suite stops at its first failing check, so a failure
// names the last check that passed and the checks after it have no answer on that protocol.
// Run: node scripts/test-sql-parity-contract.cjs
const { runSuite, safe } = require('./harness/sql_parity_run.cjs')
const { libsqlRealBackend } = require('./harness/sql_libsql_backend.cjs')
const { runContract } = require('./harness/sql_driver_contract.cjs')
const { loadLibsql } = require('./harness/sql_libsql_load.cjs')

const MINIMUM_CHECKS = 20

runSuite('sql-parity-contract', async ({ target, report, prefix }) => {
  const { isSqlError } = loadLibsql()

  for (const protocol of ['v3', 'v2']) {
    await report.item(`protocol-${protocol}`, async () => {
      const probe = await target.get(`/${protocol}`)
      const [out] = await target.driver({ protocol }).independent([{ sql: 'SELECT 1 AS n', args: [] }])
      if (isSqlError(out)) {
        report.difference(`protocol-${protocol}`, { statements: ['SELECT 1 AS n'], turso: { code: out.code, raw: out.raw }, note: `POST /${protocol}/pipeline is not usable (GET answered ${probe.status})` })
        return
      }
      report.measured(`protocol-${protocol}`, `POST /${protocol}/pipeline accepted, GET /${protocol} answered ${probe.status}`)
    })

    await report.item(`contract-${protocol}`, async () => {
      const backend = libsqlRealBackend({ target, prefix: `${prefix}${protocol}_`, protocol })
      const passed = []
      try {
        await runContract(backend, { log: (line) => passed.push(line.replace(/^PASS [^:]*: /, '')) })
      } catch (error) {
        report.difference(`contract-${protocol}`, { note: safe(`stopped after ${passed.length} checks; last passed: "${passed.at(-1) || 'none'}"; then: ${error.message}`).slice(0, 700), passed })
        return
      }
      if (passed.length < MINIMUM_CHECKS) throw new Error(`only ${passed.length} contract checks ran`)
      report.same(`contract-${protocol}`, { note: `${passed.length} contract checks passed`, passed })
    })
  }
})
