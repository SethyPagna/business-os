'use strict'
// Query plans of the ic_simple check summary, page facts and checkState filter (lane ic-summary-reads). Production keeps no ANALYZE statistics, and the old summary
// (`product_id IN (SELECT id FROM cohort)` over a plain JOIN) planned as: every session of the organization, then one probe of the items per cohort product = sessions x products rows
// (537K rows for 3,020 check items). The pinned text reads each product's items through inventory_check_items_product_latest and the session by key: a few rows per ITEM.
// This test requires that plan with no statistics and after ANALYZE (scratch in-memory database only), for every statement that carries the rule, and plants plan mutants.
//
// Run: node scripts/test-inventory-check-summary-plans-pure.cjs
const assert = require('node:assert/strict')
const { bundle, bundleMutated, buildWorld } = require('./harness/ic-grouped-world.cjs')

const lowStock = { enabled: true, mode: 'product', threshold: 10 }
const admin = { id: 1, role_code: 'admin', role_permissions: { all: true } }
let passed = 0
const check = async (name, run) => { await run(); passed++; console.log(`PASS ${name}`) }

const plan = (db, sql, params) => {
  const statement = db.prepare(`EXPLAIN QUERY PLAN ${sql}`); statement.setAllowUnknownNamedParameters(true)
  return statement.all(params || {}).map(row => row.detail)
}
async function record(api, db, query) {
  const seen = []
  const adapter = { async batch(statements) {
    seen.push(...statements)
    return statements.map(({ sql, params = {} }) => { const prepared = db.prepare(sql); prepared.setAllowUnknownNamedParameters(true); return { success: true, results: prepared.all(params) } })
  } }
  await api.readInventoryCheckProductsSimple(adapter, admin, query, { lowStock, check: { organizationId: 1, viewerId: 1, canSeeStaffIdentity: () => true } })
  return seen
}
// Every plan line that touches the two IC tables, or an index of them.
// Aliases i and s also name the stock tables in the stock ledger, so only a line naming an IC table or index, or a bare scan of i/s, counts.
const icLines = lines => lines.filter(line => /inventory_check_(items|sessions)/.test(line) || (/^SCAN (i|s)( |$)/.test(line) && !/idx_(branch|damaged)/.test(line)))
// Three rules. The page rows' check facts read a product's items by the 0285 index (with the branch as an index term when scoped) and the session by its key.
// The open list (__open) walks the open non-task sessions by the 0319 index and each one's items by the session index (bounded by the open lines).
// The newest finished item of a cohort row is ONE seek of the covering partial index of migration 0332 (done_pb with the branch, done_p without), and its session test is a list of the organization's sessions read once
// per seek text (never a session probe per row); nothing scans the items table or walks the items by product through another index.
// Returns { page: the per-product page-fact lookups, open: the open-list walks, seek: the per-row seeks }.
function explainsPinned(lines, scoped, label) {
  const ic = icLines(lines)
  const items = ic.filter(line => /^SEARCH i USING/.test(line))
  const byProduct = items.filter(line => line.includes('inventory_check_items_product_latest')), bySession = items.filter(line => /inventory_check_items_state \(session_id=\? AND state=\?\)/.test(line))
  const seeks = items.filter(line => /inventory_check_items_done_p/.test(line))
  assert.ok(items.length > 0, `${label}: no items search\n${lines.join('\n')}`)
  assert.equal(byProduct.length + bySession.length + seeks.length, items.length, `${label}: every items search is by the 0285 index, the session index or the 0332 seek\n${lines.join('\n')}`)
  for (const line of byProduct) {
    assert.ok(line.includes(scoped ? 'inventory_check_items_product_latest (product_id=? AND branch_id=?)' : 'inventory_check_items_product_latest (product_id=?)'), `${label}: items must be searched by the 0285 index${scoped ? ' with the branch' : ''}: ${line}\n${lines.join('\n')}`)
  }
  for (const line of seeks) {
    assert.ok(line.includes(scoped ? 'SEARCH i USING COVERING INDEX inventory_check_items_done_pb (product_id=? AND branch_id=?)' : 'SEARCH i USING COVERING INDEX inventory_check_items_done_p (product_id=?)'), `${label}: the newest finished item is one covering seek${scoped ? ' with the branch' : ''}: ${line}\n${lines.join('\n')}`)
  }
  const byKey = ic.filter(line => /^SEARCH s USING (INTEGER PRIMARY KEY|INDEX sqlite_autoindex_inventory_check_sessions_1) \((rowid|id)=\?\)/.test(line))
  assert.equal(byKey.length, byProduct.length, `${label}: one session lookup by key per items lookup by product\n${lines.join('\n')}`)
  const walks = ic.filter(line => /^SCAN s( |$)/.test(line) || /^SEARCH s USING INDEX inventory_check_sessions_open_task \(organization_id=\?\)/.test(line))
  assert.equal(walks.length, bySession.length, `${label}: the open sessions are walked once per read of the open list\n${lines.join('\n')}`)
  const lists = ic.filter(line => /^SEARCH inventory_check_sessions USING (COVERING )?INDEX \w+ \(organization_id=\?\)/.test(line))
  assert.equal(lists.length, seeks.length, `${label}: each seek text builds its session list once, from the organization's sessions\n${lines.join('\n')}`)
  assert.deepEqual(ic.filter(line => /^SCAN i\b/.test(line) || /sqlite_autoindex_inventory_check_items/.test(line)), [], `${label}: no items scan and no primary-key items index\n${lines.join('\n')}`)
  return { page: byProduct.length, open: bySession.length, seek: seeks.length }
}

const QUERIES = [
  // [query, branch scoped, expected per-product item lookups in the page statement, expected per-row seeks (grouping by checked reads its family date from the same packed item: one more seek text, for the page rows)]
  [{ summary: '1' }, false, 2, 2], [{ branchId: '1' }, true, 2, 2], [{ branchId: '2', groupBy: 'checked' }, true, 2, 3], [{ query: 'a', stockState: 'low_stock' }, false, 2, 2],
]
const FILTERS = ['in_check', 'ok', 'issue', 'not_checked']
const FILTER_SEEKS = 2

async function verify(api, label, { throwOnFirst = true } = {}) {
  for (const stats of [false, true]) {
    const { db } = buildWorld(4)
    if (stats) db.exec('ANALYZE') // scratch in-memory database only
    const mode = stats ? 'after ANALYZE' : 'with no statistics'
    for (const [query, scoped, pageLookups, seeks] of QUERIES) {
      const statements = await record(api, db, query)
      const summary = statements.find(statement => statement.sql.includes('AS total_variants'))
      assert.ok(summary, 'the summary statement is sent on page 1')
      const page = statements.find(statement => statement.sql.includes('LIMIT 501') && statement.sql.includes('__page AS MATERIALIZED'))
      assert.equal(page, summary, 'the page statement carries the summary (f29b4)')
      const found = explainsPinned(plan(db, page.sql, page.params), scoped, `${label} page+summary ${JSON.stringify(query)} ${mode}`)
      assert.deepEqual(found, { page: pageLookups, open: 1, seek: seeks }, 'the summary: one open list, one seek per cohort row and one per open product, and the page rows lookups (latest, open_check)')
    }
    for (const state of FILTERS) for (const branchId of [undefined, '1']) {
      const query = { checkState: state, summary: '0', ...(branchId ? { branchId } : {}) }
      for (const statement of await record(api, db, query)) {
        const lines = plan(db, statement.sql, statement.params)
        if (!icLines(lines).length) continue
        // The filter reads the open list once and (ok, issue, not_checked) seeks the newest finished item of each cohort row once; on the page statement the two page CTEs add their per-product lookups.
        const found = explainsPinned(lines, !!branchId, `${label} checkState=${state} ${branchId ? 'one branch' : 'all branches'} ${mode}`)
        assert.equal(found.open, 1, `${label} checkState=${state}: the open list is read once`)
        assert.equal(found.seek, state === 'in_check' ? 0 : FILTER_SEEKS, `${label} checkState=${state}: the seek runs ${state === 'in_check' ? 'never (the open list drives)' : 'once for the cohort and once for the page rows'}`)
      }
    }
  }
}

async function main() {
  await check('the summary, page facts and checkState filters read items by the 0285 index and sessions by key (no statistics, then ANALYZE)', async () => {
    await verify(bundle('inventoryCheckProducts.ts'), 'real')
  })

  const MUTANTS = {
    // The open list read from the items table first: a walk of every item instead of the open sessions' items.
    P1: ["FROM inventory_check_sessions s INDEXED BY inventory_check_sessions_open_task CROSS JOIN inventory_check_items i INDEXED BY inventory_check_items_state ON i.session_id=s.id", "FROM inventory_check_items i INDEXED BY inventory_check_items_state CROSS JOIN inventory_check_sessions s ON s.id=i.session_id"],
    // The scoped seek on the unscoped index (the branch is then only a filter on a longer walk).
    P5: ["'INDEXED BY inventory_check_items_done_pb', ' AND i.branch_id=@branchId'", "'INDEXED BY inventory_check_items_done_p', ' AND i.branch_id=@branchId'"],
    // The session test as one probe of the sessions table per walked item instead of one list per statement.
    P6: ["(i.session_id,i.branch_id) IN (SELECT id,branch_id FROM inventory_check_sessions WHERE status='closed' AND organization_id IS @checkOrg AND ${setRecordVisibleSql('inventory_check_sessions')})", "EXISTS (SELECT 1 FROM inventory_check_sessions z WHERE z.id=i.session_id AND z.branch_id=i.branch_id AND z.status='closed' AND z.organization_id IS @checkOrg AND ${setRecordVisibleSql('z')})"],
    // The __lk filter without the LIMIT -1 wrapper: SQLite copies the seek into the WHERE and runs it twice per row.
    P8: ["`SELECT * FROM (${select} LIMIT -1) p WHERE", "`SELECT * FROM (${select}) p WHERE"],
    // The seek without its state predicate: the partial index cannot serve it.
    P7: ["AND i.state IN ('done','issue') AND (i.session_id", "AND (i.session_id"],
    // The pin dropped: the planner is free again (ANALYZE flips it to the session-keyed index).
    P2: ["const CHECK_ITEMS_SQL = 'inventory_check_items i INDEXED BY inventory_check_items_product_latest CROSS JOIN", "const CHECK_ITEMS_SQL = 'inventory_check_items i JOIN"],
    // The page rows: the old IN form.
    P3: ["FROM (SELECT DISTINCT id FROM __page) pg CROSS JOIN ${CHECK_ITEMS_SQL} LEFT JOIN users u ON u.id=i.updated_by\n    WHERE i.product_id=pg.id AND i.state IN ('done','issue')", "FROM inventory_check_items i JOIN inventory_check_sessions s ON s.id=i.session_id LEFT JOIN users u ON u.id=i.updated_by\n    WHERE i.product_id IN (SELECT id FROM __page) AND i.state IN ('done','issue')"],
    // The branch text dropped from the index terms (the branch is then only a filter).
    P4: ["=> `s.organization_id IS @checkOrg AND i.branch_id=s.branch_id${branchScoped ? ' AND i.branch_id=@branchId' : ''}`", "=> `s.organization_id IS @checkOrg AND i.branch_id=s.branch_id${branchScoped ? ' AND (@branchId IS NULL OR i.branch_id=@branchId)' : ''}`"],
  }
  await check('plan mutants P1-P8 are each caught', async () => {
    const survived = []
    for (const [id, pair] of Object.entries(MUTANTS)) {
      const api = await bundleMutated('inventoryCheckProducts.ts', { 'inventoryCheckProducts.ts': [pair] })
      let caught = false
      try { await verify(api, id) } catch { caught = true }
      if (!caught) survived.push(id)
    }
    assert.deepEqual(survived, [], `plan mutants that survived: ${survived.join(', ')}`)
  })
  console.log(`${passed} passed`)
}
main().catch(error => { console.error(error); process.exit(1) })
