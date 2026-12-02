// The SqlDriver contract suite (scripts/harness/sql_driver_contract.cjs) run on the node:sqlite D1 double.
// Why: atomicity, per-statement outcomes, `changes`, last row id, value round trips, guard codes and foreign keys are the
// behaviours the Worker relies on and a second driver must reproduce. The same suite runs on Miniflare D1 in
// test-sql-driver-contract-native.cjs.
//
// Checks, and the wrong implementation each rejects:
//  1. The contract passes on the shim with foreign keys on (production D1 enforces them) and, for its own foreign-key case, off.
//  2. Positive controls, each a driver the suite must refuse: an `atomic` that runs the statements one by one without a
//     transaction; an `independent` that is really one atomic batch; one that loses guard codes; one that reports changes
//     minus the trigger rows; one that drops the last row id; one that reports a wrong step index.
//  3. With foreign keys off the orphan row IS accepted (its own case in the suite), so the foreign-key check can fail.
// Mutation hook: SQL_DRIVER_DIR points the loader at another copy of src/lib/sql.
// Run: node scripts/test-sql-driver-contract-pure.cjs
const assert = require('node:assert/strict')
const { shimBackend } = require('./harness/sql_driver_backends.cjs')
const { runContract } = require('./harness/sql_driver_contract.cjs')
const { loadSqlDriver } = require('./harness/sql_driver_load.cjs')

const { isSqlError } = loadSqlDriver()
const quiet = () => {}

async function red(label, mutate) {
  const backend = shimBackend()
  const real = backend.driver
  backend.driver = mutate(real, backend)
  const failure = await runContract(backend, { log: quiet }).then(() => null, (error) => error)
  await backend.close()
  assert.ok(failure, `the contract suite accepted a driver with ${label}`)
  assert.ok(failure.name === 'AssertionError', `refused for the wrong reason: ${failure.stack}`)
  console.log(`PASS refused: ${label} (${String(failure.message).split('\n')[0].slice(0, 90)})`)
}

async function main() {
  const on = shimBackend({ foreignKeys: true })
  const { passed } = await runContract(on)
  await on.close()
  const off = shimBackend({ foreignKeys: false })
  const offRun = await runContract(off)
  await off.close()
  assert.ok(passed >= 20 && offRun.passed >= 20, `${passed} and ${offRun.passed} checks ran`)

  await red('an atomic that is not atomic', (real) => ({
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
  }))
  await red('an independent that is one atomic batch', (real) => ({
    ...real,
    async independent(stmts) {
      try { return await real.atomic(stmts) } catch (error) { return stmts.map(() => error) }
    },
  }))
  await red('guard codes lost', (real) => ({
    ...real,
    async independent(stmts) {
      return (await real.independent(stmts)).map((out) => (isSqlError(out) ? new out.constructor({ code: 'unknown', retryable: out.retryable, raw: out.raw }) : out))
    },
  }))
  await red('changes minus the trigger rows', (real) => ({
    ...real,
    async independent(stmts) {
      return (await real.independent(stmts)).map((out) => (isSqlError(out) ? out : { ...out, meta: { ...out.meta, changes: Math.min(out.meta.changes, 1) } }))
    },
  }))
  await red('no last row id', (real) => ({
    ...real,
    async independent(stmts) {
      return (await real.independent(stmts)).map((out) => (isSqlError(out) ? out : { ...out, meta: { ...out.meta, lastRowId: 0 } }))
    },
  }))
  await red('a wrong step index', (real, backend) => {
    backend.facts = { ...backend.facts, reportsStepIndex: true }
    return {
      ...real,
      async atomic(stmts) {
        try { return await real.atomic(stmts) } catch (error) { throw error.atStep(0) }
      },
    }
  })

  const rebuilt = (error, change) => new error.constructor({ code: error.code, retryable: error.retryable, raw: error.raw, guardCode: error.guardCode, stepIndex: error.stepIndex, legacyTextRetry: error.legacyTextRetry, ...change })
  const changing = (change) => (real) => ({
    ...real,
    async independent(stmts) { return (await real.independent(stmts)).map((out) => (isSqlError(out) ? change(out) : out)) },
    async atomic(stmts, options) { try { return await real.atomic(stmts, options) } catch (error) { throw change(error) } },
  })
  await red('a lost write marked retryable (outcome_unknown retryable)', changing((error) => (error.code === 'outcome_unknown' ? rebuilt(error, { retryable: true }) : error)))
  await red('a lost read that is not retryable', changing((error) => (error.code === 'network' ? rebuilt(error, { retryable: false }) : error)))
  await red('a lost write reported as network (the caller would repeat it)', changing((error) => (error.code === 'outcome_unknown' ? rebuilt(error, { code: 'network', retryable: true }) : error)))
  await red('legacyTextRetry lost (the old text retry no longer preserved)', changing((error) => rebuilt(error, { legacyTextRetry: false })))
  await red('a deterministic failure marked retryable', changing((error) => (error.code === 'constraint' ? rebuilt(error, { retryable: true }) : error)))

  console.log(`\n${passed} checks passed with foreign keys on, ${offRun.passed} off`)
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
