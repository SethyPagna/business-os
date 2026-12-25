'use strict'
// The ic_simple list's check summary and page facts, rewritten so their cost grows with the number of check ITEMS, not sessions x products (lane ic-summary-reads), against the text they replaced.
// REFERENCE is the shipped-before library: the real source with the old SQL put back (obs over `product_id IN (SELECT id FROM cohort)`, the plain-JOIN checkState filter and page CTEs with
// `@branchId IS NULL OR ...`). Both builds read the same random worlds (node:sqlite, every migration replayed; organizations 1, 2 and NULL, branches 1 and 2, open and closed sessions,
// items whose branch differs from their session's, ties, one unstarted line with a NULL time) and the WHOLE response must be deep-equal: summary counts, facets, page rows, check_status/at/note/count, totals, grouping.
// Matrix: every checkState, stockState, search, category and brand filter, all branches and each branch, both groupings, page 1 (summary) and a later page, three users.
// Mutants N1-N10 are planted in the NEW source; each must make the comparison fail.
//
// One run took longer than the gate's ten minutes for one file, so it is three files that call run() with their part; together they cover every world, filter and mutant once.
// Run: node scripts/test-inventory-check-summary-differential-native.cjs (and -b-native, -c-native)
const assert = require('node:assert/strict')
const { bundle, bundleMutated, buildWorld, adapter } = require('./ic-grouped-world.cjs')

const BT = '`'
const t = text => text.split('@BT').join(BT)
const lowStock = { enabled: true, mode: 'product', threshold: 10 }
const FIELDS = { inventory_check_show_stock: true, inventory_check_show_barcode: true, inventory_check_show_brand: true, inventory_check_show_category: true, inventory_check_show_received: true }
const admin = { id: 1, role_code: 'admin', role_permissions: { all: true } }
const counter = { id: 2, role_code: 'staff', role_permissions: JSON.stringify({ inventory_checks: true, ...FIELDS }) }
const noStock = { id: 3, role_code: 'staff', role_permissions: JSON.stringify({ inventory_checks: true, inventory_check_show_brand: true }) }

// NEW text -> OLD text, one pair per edit; each NEW text must occur exactly once in the current source.
const revert = [
  [t("const CHECK_ITEMS_SQL = 'inventory_check_items i INDEXED BY inventory_check_items_product_latest CROSS JOIN inventory_check_sessions s ON s.id=i.session_id'"),
    t("const CHECK_ITEMS_SQL = 'inventory_check_items i JOIN inventory_check_sessions s ON s.id=i.session_id'")],
  [t("const checkScopeSql = (branchScoped: boolean) => @BTs.organization_id IS @checkOrg AND i.branch_id=s.branch_id${branchScoped ? ' AND i.branch_id=@branchId' : ''}@BT"),
    t("const checkScopeSql = (_branchScoped: boolean) => @BTs.organization_id IS @checkOrg AND i.branch_id=s.branch_id AND (@branchId IS NULL OR i.branch_id=@branchId)@BT")],
  // The two per-page subqueries read the product through the SET form in the old text (the summary reads the items side once, chk; the one-statement oracle pins it against the reader it replaced).
  [t("    FROM (SELECT DISTINCT id FROM __page) pg CROSS JOIN ${CHECK_ITEMS_SQL} LEFT JOIN users u ON u.id=i.updated_by\n    WHERE i.product_id=pg.id AND i.state IN ('done','issue') AND s.status='closed' AND ${setRecordVisibleSql('s')} AND ${checkScopeSql(branchScoped)}) WHERE rn=1),"),
    t("    FROM ${CHECK_ITEMS_SQL} LEFT JOIN users u ON u.id=i.updated_by\n    WHERE i.state IN ('done','issue') AND s.status='closed' AND i.product_id IN (SELECT id FROM __page) AND ${checkScopeSql(false)}) WHERE rn=1),")],
  [t("  open_check AS (SELECT DISTINCT i.product_id FROM (SELECT DISTINCT id FROM __page) pg CROSS JOIN ${CHECK_ITEMS_SQL}\n    WHERE i.product_id=pg.id AND i.state='unstarted' AND +s.status='open' AND ${NOT_A_TASK_SQL('s')} AND ${checkScopeSql(branchScoped)})"),
    t("  open_check AS (SELECT DISTINCT i.product_id FROM ${CHECK_ITEMS_SQL}\n    WHERE i.state='unstarted' AND s.status='open' AND ${NOT_A_TASK_SQL('s')} AND i.product_id IN (SELECT id FROM __page) AND ${checkScopeSql(false)})")],
]

const SHAPES = []
for (const [user, org] of [[admin, 1], [counter, 2], [admin, null], [noStock, 1]]) {
  for (const branch of [null, 1, 2]) {
    const base = branch === null ? {} : { branchId: String(branch) }
    const queries = [{}, { checkState: 'in_check' }, { checkState: 'ok' }, { checkState: 'issue' }, { checkState: 'not_checked' }, { query: 'serum' }, { category: 'Skin' }, { brand: 'B' },
      { groupBy: 'checked' }, { groupBy: 'category' }, { groupBy: 'checked', checkState: 'issue' }, { pageSize: '4', page: '2' }, { pageSize: '4', page: '2', summary: '0' }, { summary: '0' }]
    if (user !== noStock) queries.push({ stockState: 'in_stock' }, { stockState: 'low_stock' }, { stockState: 'out_of_stock' }, { stockState: 'in_stock', checkState: 'ok' }, { query: 'serum', checkState: 'not_checked' })
    for (const query of queries) SHAPES.push({ user, org, query: { ...base, ...query } })
  }
}
const SEEDS = [1, 2, 3, 4, 5, 6, 7]
const worlds = new Map()
const world = seed => { if (!worlds.has(seed)) worlds.set(seed, buildWorld(seed)); return worlds.get(seed) }
const read = (api, db, shape) => api.readInventoryCheckProductsSimple(adapter(db), shape.user, { ...shape.query },
  { lowStock, check: { organizationId: shape.org, viewerId: shape.user.id, canSeeStaffIdentity: () => true } })
const settle = promise => promise.then(value => ({ value }), error => ({ error: { status: error.status, code: error.code, message: String(error.message) } }))

const wanted = new Map()
const referenceAnswer = (reference, seed, index) => { const key = `${seed}:${index}`; if (!wanted.has(key)) wanted.set(key, settle(read(reference, world(seed).db, SHAPES[index]))); return wanted.get(key) }

async function firstDifference(api, reference, seeds) {
  let compared = 0
  for (const seed of seeds) {
    const { db } = world(seed)
    for (const [index, shape] of SHAPES.entries()) {
      const [want, got] = [await referenceAnswer(reference, seed, index), await settle(read(api, db, shape))]
      try { assert.deepEqual(got, want) } catch (error) { return `seed ${seed} ${JSON.stringify({ org: shape.org, user: shape.user.id, ...shape.query })}\n${String(error.message).split('\n').slice(0, 12).join('\n')}` }
      compared++
    }
  }
  return compared
}

/** part.seeds: the worlds compared here; part.shape: also the two checks of the reference and the matrix; part.mutants: [from, to) of the mutant list. */
async function run(part) {
  let passed = 0
  const check = async (name, run) => { await run(); passed++; console.log(`PASS ${name}`) }
  const real = bundle('inventoryCheckProducts.ts')
  const reference = await bundleMutated('inventoryCheckProducts.ts', { 'inventoryCheckProducts.ts': revert })

  if (part.shape) await check('the shipped-before text really is the old shape (the reference is not the new code)', async () => {
    const { db } = world(1)
    const sqlOf = async api => { const seen = []; const a = adapter(db); const batch = a.batch.bind(a); a.batch = statements => { seen.push(...statements.map(s => s.sql)); return batch(statements) }
      await api.readInventoryCheckProductsSimple(a, admin, { branchId: '1' }, { lowStock, check: { organizationId: 1, viewerId: 1, canSeeStaffIdentity: () => true } }); return seen.join('\n') }
    const [oldSql, newSql] = [await sqlOf(reference), await sqlOf(real)]
    assert.ok(oldSql.includes('i.product_id IN (SELECT id FROM __page)') && !oldSql.includes('INDEXED BY inventory_check_items_product_latest'), 'reference keeps the set form without the pin')
    assert.ok(newSql.includes('INDEXED BY inventory_check_items_product_latest') && newSql.includes('CROSS JOIN') && !newSql.includes('@branchId IS NULL OR i.branch_id'), 'new text is pinned with one branch text')
    assert.ok(oldSql.includes('(?1 IS NULL OR i.branch_id=?1)') || oldSql.includes('@branchId IS NULL OR i.branch_id=@branchId'), 'reference keeps the OR text')
  })

  if (part.seeds.length) await check('the new summary, page facts and checkState filters equal the old on every filter, worlds ' + part.seeds.join(', '), async () => {
    const result = await firstDifference(real, reference, part.seeds)
    assert.equal(typeof result, 'number', `first difference: ${result}`)
    assert.ok(SHAPES.length > 200, `${SHAPES.length} filters`)
    assert.equal(result, SHAPES.length * part.seeds.length)
    console.log(`  ${result} full responses compared`)
  })

  if (part.shape) await check('the matrix sees real data: counts differ across shapes and every status is present', async () => {
    const seen = { in_check: 0, ok: 0, issue: 0, not_checked: 0 }, statuses = new Set()
    for (const seed of SEEDS) for (const [org, branch] of [[1, null], [1, 1], [2, 2], [null, 1]]) {
      const r = await read(real, world(seed).db, { user: admin, org, query: { ...(branch ? { branchId: String(branch) } : {}), pageSize: '100' } })
      for (const k of Object.keys(seen)) seen[k] += r.summary[k]
      for (const item of r.items) if (item.checkable) statuses.add(item.check_status)
    }
    for (const [k, n] of Object.entries(seen)) assert.ok(n > 0, `${k} is never counted`)
    assert.deepEqual([...statuses].sort(), ['in_check', 'issue', 'not_checked', 'ok'])
  })

  const MUTANTS = {
    N1: ["`s.organization_id IS @checkOrg AND i.branch_id=s.branch_id${branchScoped", '`i.branch_id=s.branch_id${branchScoped'],
    N2: ["@checkOrg AND i.branch_id=s.branch_id${branchScoped ? ' AND i.branch_id=@branchId' : ''}`", "@checkOrg${branchScoped ? ' AND i.branch_id=@branchId' : ''}`"],
    N3: ["${branchScoped ? ' AND i.branch_id=@branchId' : ''}`", "${''}`"],
    N12: ["${NOT_A_TASK_SQL('s')} AND s.organization_id IS @checkOrg AND i.branch_id=s.branch_id${branchScoped", "${NOT_A_TASK_SQL('s')} AND i.branch_id=s.branch_id${branchScoped"],
    N13: ["@checkOrg AND i.branch_id=s.branch_id${branchScoped ? ' AND i.branch_id=@branchId' : ''}), `", "@checkOrg${branchScoped ? ' AND i.branch_id=@branchId' : ''}), `"],
    N14: ["${branchScoped ? ' AND i.branch_id=@branchId' : ''}), `", "${''}), `"],
    N4: ["? latestSeekSql(alias, 'INDEXED BY inventory_check_items_done_pb', ' AND i.branch_id=@branchId')", "? latestSeekSql(alias, 'INDEXED BY inventory_check_items_done_p', '')"],
    N5: ["ORDER BY i.updated_at DESC,i.session_id DESC LIMIT 1)", "ORDER BY i.updated_at ASC,i.session_id DESC LIMIT 1)"],
    N6: ["WHERE s.status='open' AND ${NOT_A_TASK_SQL('s')} AND s.organization_id IS @checkOrg AND i.branch_id=s.branch_id${branchScoped", "WHERE ${NOT_A_TASK_SQL('s')} AND s.organization_id IS @checkOrg AND i.branch_id=s.branch_id${branchScoped"],
    N7: ["WHERE i.product_id=pg.id AND i.state='unstarted' AND +s.status='open'","WHERE i.product_id=pg.id AND i.state='unstarted'"],
    N8: ["WHERE i.product_id=pg.id AND i.state IN ('done','issue')", "WHERE i.product_id=pg.id AND i.state IN ('done','issue','unstarted')"],
    N9: ['OPEN_CHECK_CTE_SQL(branchId !== undefined)', 'OPEN_CHECK_CTE_SQL(false)'],
    N10: ['ORDER BY i.updated_at DESC,i.session_id DESC LIMIT 1)', 'ORDER BY i.updated_at DESC,i.session_id ASC LIMIT 1)'],
    N11: ["SUM(substr(__lk,1,1)='d') AS lkd", "SUM(substr(__lk,1,1)='d' AND substr(__lk,2,1)<>'2') AS lkd"],
  }
  const mutants = Object.entries(MUTANTS).slice(...part.mutants)
  if (mutants.length) await check(`mutants ${mutants.map(([id]) => id).join(', ')} are each caught`, async () => {
    const survived = []
    for (const [id, pair] of mutants) {
      const api = await bundleMutated('inventoryCheckProducts.ts', { 'inventoryCheckProducts.ts': [pair] })
      const result = await firstDifference(api, reference, SEEDS)
      if (typeof result === 'number') survived.push(id)
    }
    assert.deepEqual(survived, [], `mutants that survived: ${survived.join(', ')}`)
  })
  console.log(`${passed} passed`)
}

// The parts, in one place: every seed once, every mutant once.
const PARTS = { a: { shape: true, seeds: [1, 2, 3, 4], mutants: [0, 0] }, b: { seeds: [5, 6, 7], mutants: [0, 4] }, c: { seeds: [], mutants: [4] } }
assert.deepEqual(Object.values(PARTS).flatMap(part => part.seeds), SEEDS)
assert.ok(PARTS.b.mutants[1] === PARTS.c.mutants[0] && PARTS.b.mutants[0] === 0 && PARTS.c.mutants.length === 1)
module.exports = name => run(PARTS[name]).catch(error => { console.error(error); process.exit(1) })
