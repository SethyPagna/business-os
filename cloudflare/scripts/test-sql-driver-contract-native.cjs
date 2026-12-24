// The SqlDriver contract suite on real workerd D1 (Miniflare, in memory, random port).
// Why: the node:sqlite double only claims to behave like D1. Here the D1 driver is bundled into a Worker and every check
// runs against D1 itself, so the facts the shim copies (error wording, trigger-inclusive `changes`, array blobs, the
// duplicate-column rule, no step index on a failed batch) are measured, not assumed.
//
// Checks: scripts/harness/sql_driver_contract.cjs, one case per behaviour; see test-sql-driver-contract-pure.cjs for the
// controls that prove the suite can fail.
// Mutation hook: SQL_DRIVER_DIR points the Worker bundle and the loader at another copy of src/lib/sql.
// Run: node scripts/test-sql-driver-contract-native.cjs
const assert = require('node:assert/strict')
const { miniflareBackend } = require('./harness/sql_driver_backends.cjs')
const { runContract } = require('./harness/sql_driver_contract.cjs')

async function main() {
  const backend = await miniflareBackend()
  try {
    const { passed } = await runContract(backend)
    assert.ok(passed >= 20, `${passed} checks ran`)
    console.log(`\n${passed} checks passed on ${backend.name}`)
  } finally {
    await backend.close()
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
