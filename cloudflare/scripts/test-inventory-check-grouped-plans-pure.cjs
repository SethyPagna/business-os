'use strict'
// Query plans of the grouped Inventory Check list. Production keeps no ANALYZE statistics, so the "last checked" lookup is pinned (CROSS JOIN + INDEXED BY); this test proves
// the pins hold with no statistics and after ANALYZE (run on a scratch in-memory database only): the lookup SEARCHes inventory_check_items through
// inventory_check_items_product_latest and the session by its key, and no statement of a grouped read SCANs either IC table.
//
// Run: node scripts/test-inventory-check-grouped-plans-pure.cjs
const assert = require('node:assert/strict')
const { bundle, buildWorld } = require('./harness/ic-grouped-world.cjs')

const products = bundle('inventoryCheckProducts.ts')
const grouping = bundle('inventoryCheckGrouping.ts')
const lowStock = { enabled: true, mode: 'product', threshold: 10 }
const admin = { id: 1, role_code: 'admin', role_permissions: { all: true } }
const NL = String.fromCharCode(10)
let passed = 0
const check = async (name, run) => { await run(); passed++; console.log(`PASS ${name}`) }

const plan = (db, sql, params) => {
  const statement = db.prepare(`EXPLAIN QUERY PLAN ${sql}`); statement.setAllowUnknownNamedParameters(true)
  return statement.all(params || {}).map(row => row.detail)
}
// Aliases i and s also name the stock tables in the stock ledger, so a scan through one of their own indexes is not an IC scan.
const icScans = lines => lines.filter(line => /^SCAN (i|s|inventory_check_items|inventory_check_sessions)/.test(line) && !/idx_(branch|damaged)/.test(line))
// One grouped read, recording every statement with its parameters.
async function record(db, query, org = 1) {
  const seen = []
  const adapter = { async batch(statements) {
    seen.push(...statements)
    return statements.map(({ sql, params = {} }) => { const prepared = db.prepare(sql); prepared.setAllowUnknownNamedParameters(true); return { success: true, results: prepared.all(params) } })
  } }
  await products.readInventoryCheckProductsSimple(adapter, admin, query, { lowStock, check: { organizationId: org, viewerId: 1, canSeeStaffIdentity: () => true } })
  return seen
}

async function main() {
  for (const stats of [false, true]) {
    const { db } = buildWorld(4)
    if (stats) db.exec('ANALYZE') // scratch in-memory database only
    const label = stats ? 'after ANALYZE' : 'with no statistics'

    await check(`the last-checked lookup is two index searches (${label})`, async () => {
      for (const branchScoped of [true, false]) {
        const sql = `SELECT p.id, ${grouping.lastCheckedSql('p.id', branchScoped)} AS k FROM products p`
        const lines = plan(db, sql, { checkOrg: 1, branchId: 1 })
        assert.ok(lines.some(line => /SEARCH i USING INDEX inventory_check_items_product_latest \(product_id=\?/.test(line)), `items by the 0285 index:\n${lines.join('\n')}`)
        assert.ok(lines.some(line => /SEARCH s USING (INTEGER PRIMARY KEY|INDEX sqlite_autoindex_inventory_check_sessions_1|PRIMARY KEY)/.test(line) || /SEARCH s USING .*\(id=\?\)/.test(line)), `session by key:\n${lines.join('\n')}`)
        assert.deepEqual(icScans(lines), [], `no scan of an IC table:\n${lines.join('\n')}`)
        if (branchScoped) assert.ok(lines.some(line => /branch_id=\?/.test(line)), 'the branch is an index term')
      }
    })

    await check(`every statement of a grouped read prepares and scans no IC table (${label})`, async () => {
      for (const query of [{ groupBy: 'checked' }, { groupBy: 'checked', branchId: '1' }, { groupBy: 'checked', checkState: 'ok', summary: '1' }, { groupBy: 'checked', query: 'a' },
        { groupBy: 'checked', stockState: 'low_stock', page: '2', pageSize: '4' }]) {
        const statements = await record(db, query)
        const count = statements.filter(statement => statement.sql.includes('COUNT(*) AS count') && statement.sql.includes('FROM families') && !statement.sql.includes('LIMIT 501'))
        const pages = statements.filter(statement => statement.sql.includes('INDEXED BY') && statement.sql.includes('LIMIT 501'))
        assert.equal(pages.length, 1, 'one page statement carries the generator'); assert.equal(count.length, 0, 'no count statement: the page statement carries the family total (f29b4)')
        // A checkState filter reads the same index in the cohort itself (an older copy of the rule), so the lookup counts below are asserted for queries without one.
        const pagePlan = plan(db, pages[0].sql, pages[0].params)
        const lookups = pagePlan.filter(line => /SEARCH i USING INDEX inventory_check_items_product_latest/.test(line))
        // The family date is read from the cohort row's packed newest finished item (__lk, a seek of the partial index done_pb with a branch, done_p without; with no branch a second seek, __lcs, for the sole active branch). The seek text appears
        // three times in the statement (the cohort, the summary's open products, the page rows); the page rows' two CTEs (latest, open_check) are the only product_latest lookups, and a CTE read twice would add another.
        const done = pagePlan.filter(line => /SEARCH i USING COVERING INDEX inventory_check_items_done_p(b)? /.test(line))
        assert.equal(done.length, query.branchId ? 3 : 6, `the date is one seek of a partial index per cohort row (two with no branch): ${pagePlan.join(NL)}`)
        assert.equal(lookups.length, 2,`each page CTE once, no product_latest lookup per cohort row: ${pagePlan.join(NL)}`)
        for (const { sql, params } of statements) assert.deepEqual(icScans(plan(db, sql, params)), [], `no IC table is scanned: ${JSON.stringify(query)}`)
      }
    })
  }
  console.log(`${passed} passed`)
}
main().catch(error => { console.error(error); process.exit(1) })
