'use strict'
// A reset takes its own backup first, in the same run. When that backup used up most of the calls one run may make, the reset used to be cut off
// after its delete: a factory reset without its new admin account (nobody can sign in), the others without their history row and with old
// caches. Now the rows are counted first and such a reset is refused before it does anything.
//
// Drives the REAL routes/system.ts over every migration with a database that refuses the call past the limit (harness/restore_world.cjs).
// Control: on the code before the guard (RESTORE_WORLD_ROOT) the large shop loses its rows and the rest of the reset is missing.
//
// Run: node scripts/test-reset-run-limit-pure.cjs
const assert = require('node:assert/strict')
const { bundleRoutes, openWorld, PASSWORD } = require('./harness/restore_world.cjs')

const LIMIT = 1000
let failed = 0
async function check(name, run) {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
}

const shop = [
  "INSERT OR IGNORE INTO suppliers(id,name) VALUES(701,'Supplier A')",
  "INSERT OR IGNORE INTO customers(id,name) VALUES(801,'Customer A')",
  "INSERT OR IGNORE INTO products(id,name,stock_quantity) VALUES(501,'Soap',0),(502,'Cream',0)",
]
const WATCHED = ['products', 'customers', 'suppliers', 'users', 'settings', 'audit_logs']
// One table of the backup holds so many pages of rows that the delete is the last call the run may make. A products reset backs up only the tables of the sales bundle.
const TRANSFERS = ['stock_transfers', (id) => `INSERT INTO stock_transfers(id,product_id,from_branch_id,to_branch_id,quantity) SELECT ${id},501,MIN(id),MAX(id),1 FROM branches`]
const DISMISSALS = ['contact_duplicate_dismissals', (id) => `INSERT INTO contact_duplicate_dismissals(id,contact_table,cluster_type,cluster_value) VALUES(${id},'customers','phone','1')`]
const RESETS = [
  ['sales', '/reset-data', { mode: 'sales', confirm: 'RESET SALES' }, 883, DISMISSALS],
  ['products', '/reset-data', { mode: 'products', confirm: 'RESET PRODUCTS', includeSales: true, includeMovements: true }, 935, TRANSFERS],
  ['all data', '/reset-data', { mode: 'all', confirm: 'DELETE ALL DATA' }, 883, DISMISSALS],
  ['factory', '/factory-reset', { confirm: 'FACTORY RESET' }, 880, DISMISSALS],
]

async function main() {
  const routes = await bundleRoutes()
  const world = openWorld()
  const reset = (url, body) => world.request(routes.system, 'POST', url, { ...body, acknowledged: true, currentPassword: PASSWORD }, { limit: LIMIT })
  for (const [name, url, body, pages, [table, insert]] of RESETS) {
    await check(`${name} reset of a shop whose backup nearly fills the run: refused, every row still there, no backup made`, async () => {
      world.exec(...shop)
      world.kv.clear() // the attempts counted so far
      world.pretendRows(table, insert, pages * 500)
      try {
        const before = world.fingerprint(WATCHED)
        const sets = world.env.ASSETS._store.size
        const answer = await reset(url, body)
        assert.deepEqual(world.fingerprint(WATCHED), before, `nothing was deleted (${answer.status} after ${answer.calls} calls; left: ${world.count('users')} accounts, ${world.count('audit_logs')} history rows; ${String(answer.body?.error).slice(0, 120)})`)
        assert.equal(answer.status, 409, answer.text)
        assert.equal(answer.body.code, 'reset_too_large')
        assert.equal(answer.body.error, routes.backupLib.RESET_TOO_LARGE_TEXT)
        assert.equal(world.env.ASSETS._store.size, sets, 'and no backup was made')
      } finally { world.stopPretending() }
    })
    await check(`${name} reset is refused when the backup it takes could not be restored here`, async () => {
      world.exec(...shop)
      world.kv.clear()
      world.pretendRows(table, insert, 30_000)
      try {
        const before = world.fingerprint(WATCHED)
        const answer = await reset(url, body)
        assert.deepEqual(world.fingerprint(WATCHED), before, `nothing was deleted (${answer.status})`)
        assert.equal(answer.body.code, 'reset_too_large', answer.text)
      } finally { world.stopPretending() }
    })
    await check(`${name} reset of an ordinary shop still works, and needs less than what is kept free for it`, async () => {
      world.exec(...shop)
      world.kv.clear() // the attempts counted so far
      world.meter.log = []
      const answer = await reset(url, body)
      const log = world.meter.log
      world.meter.log = null
      assert.equal(answer.status, 200, answer.text)
      assert.equal(world.count('products'), name === 'sales' ? 2 : 0)
      const ofBackup = log.filter((sql) => /AS "__bos_rowid"|^PRAGMA table_info/.test(sql)).length
      assert.ok(ofBackup > 20 && log.length - ofBackup < 60, `${log.length - ofBackup} calls besides the backup's tables (100 are kept free)`)
    })
  }
  await check('one page (customers) is refused by the same question', async () => {
    const customers = openWorld()
    customers.exec(...shop)
    customers.pretendRows('customers', (id) => `INSERT INTO customers(id,name) VALUES(${id},'Last')`, 40_000)
    const before = customers.fingerprint(WATCHED)
    const answer = await customers.request(routes.system, 'POST', '/reset-section', { section: 'customers', confirm: 'RESET CUSTOMERS', acknowledged: true, currentPassword: PASSWORD })
    assert.equal(answer.body.code, 'reset_too_large', answer.text)
    assert.deepEqual(customers.fingerprint(WATCHED), before)
  })
  await check('a reset that is let through can be undone here: the set it took is restored, everything as before', async () => {
    const large = openWorld()
    large.exec(...shop, "WITH RECURSIVE n(i) AS (SELECT 1000 UNION ALL SELECT i+1 FROM n WHERE i<14999) INSERT INTO customers(id,name,phone) SELECT i,'Customer '||i,'0'||(10000000+i) FROM n")
    const watched = WATCHED.filter((table) => table !== 'audit_logs')
    const before = large.fingerprint(watched)
    const cleared = await large.request(routes.system, 'POST', '/reset-data', { mode: 'all', confirm: 'DELETE ALL DATA', acknowledged: true, currentPassword: PASSWORD }, { limit: LIMIT })
    assert.equal(cleared.status, 200, cleared.text)
    assert.equal(large.count('customers'), 0)
    const sets = [...large.env.ASSETS._store.keys()].filter((key) => /^backups\/cloudflare\/[^/]+\.json$/.test(key))
    assert.equal(sets.length, 1)
    const back = await large.request(routes.backups, 'POST', '/', { type: 'import-folder', sourceDir: sets[0], currentPassword: PASSWORD }, { limit: LIMIT })
    assert.equal(back.status, 200, back.text)
    assert.deepEqual(large.fingerprint(watched), before)
  })
  if (failed) process.exitCode = 1
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
