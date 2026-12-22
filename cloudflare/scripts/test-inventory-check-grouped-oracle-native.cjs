'use strict'
// Grouped Inventory Check list (ic_simple, groupBy=checked|category) against an independent JS oracle on random worlds (node:sqlite, every migration replayed).
//   G1 same rows as the name-ordered read (nothing missing, nothing doubled)     G2 group totals add up to total (families) and summary.total (products)
//   G3 totals do not depend on page or pageSize                                  G4 every row's group_key equals the key computed here from raw items
//   G6 the read writes nothing
// The oracle rebuilds the cohort from the name-ordered reader's rows, then applies the rules from the raw tables: a family's date is the MAX over its rows of the
// newest done/issue item (organization, session branch and chosen branch honoured), the day is UTC+7, "never" and "no category" last, ties by lowercased name then family key.
// Mutants M1-M12 are planted in the library source and must each be caught.
//
// Three files share this body so that none runs longer than the release runner's per-file limit (one file took about 440 s): ORACLE_PART picks the part.
//   this file (default part `real`): the real-code oracle matrix and the refusals     test-inventory-check-grouped-oracle-mutants-a-native.cjs: M1-M11, M13, M14     ...-mutants-b-native.cjs: M12
// Run: node scripts/test-inventory-check-grouped-oracle-native.cjs
const assert = require('node:assert/strict')
const { bundle, bundleMutated, buildWorld: buildFreshWorld, adapter } = require('./harness/ic-grouped-world.cjs')
const { expectedRead } = require('./harness/ic-grouped-oracle.cjs')
// Replaying every migration takes seconds, and every read here is read-only (G6), so a seed's world is built once and shared by the real code and each mutant.
const worlds = new Map()
const buildWorld = seed => { if (!worlds.has(seed)) worlds.set(seed, buildFreshWorld(seed)); return worlds.get(seed) }

const lowStock = { enabled: true, mode: 'product', threshold: 10 }
const FIELDS = { inventory_check_show_stock: true, inventory_check_show_barcode: true, inventory_check_show_brand: true, inventory_check_show_category: true, inventory_check_show_received: true }
const admin = { id: 1, role_code: 'admin', role_permissions: { all: true } }
const noCategory = { id: 3, role_code: 'staff', role_permissions: JSON.stringify({ inventory_checks: true, inventory_check_show_stock: true, inventory_check_show_brand: true }) }
const counter = { id: 2, role_code: 'staff', role_permissions: JSON.stringify({ inventory_checks: true, ...FIELDS }) }

async function main() {
  const real = bundle('inventoryCheckProducts.ts')
  let passed = 0
  const check = async (name, run) => { await run(); passed++; console.log(`PASS ${name}`) }

  const readAll = async (api, db, user, query, org) => {
    const items = [], first = await api.readInventoryCheckProductsSimple(adapter(db), user, { ...query }, { lowStock, check: { organizationId: org, viewerId: user.id, canSeeStaffIdentity: () => true } })
    return { first, items }
  }

  // The matrix. Every shape is run on every world; a mutant needs only one of them to diverge.
  const SHAPES = [
    { user: admin, org: 1, branch: null, query: {} }, { user: admin, org: 1, branch: 1, query: {} }, { user: admin, org: 1, branch: 2, query: {} },
    { user: counter, org: 1, branch: 1, query: { query: 'serum' } }, { user: admin, org: 1, branch: null, query: { category: 'Skin' } },
    { user: admin, org: 1, branch: 1, query: { stockState: 'in_stock' } }, { user: admin, org: 1, branch: null, query: { checkState: 'issue' } },
    { user: admin, org: 1, branch: 2, query: { checkState: 'not_checked' } }, { user: counter, org: 2, branch: null, query: {} }, { user: admin, org: null, branch: 1, query: {} },
  ]
  async function runWorld(api, seed, { stopAtFirstDiff = false } = {}) {
    const { db } = buildWorld(seed)
    let compared = 0
    for (const shape of SHAPES) {
      const base = { ...shape.query, ...(shape.branch === null ? {} : { branchId: String(shape.branch) }) }
      // The name-ordered read (the pre-existing path, never mutated) is the cohort.
      const nameRows = []
      for (let page = 1; ; page++) {
        const r = await real.readInventoryCheckProductsSimple(adapter(db), shape.user, { ...base, pageSize: '100', page: String(page), summary: '0' }, { lowStock, check: { organizationId: shape.org, viewerId: shape.user.id, canSeeStaffIdentity: () => true } })
        nameRows.push(...r.items); if (page >= r.totalPages) break
      }
      for (const by of ['checked', 'category']) for (const pageSize of shape === SHAPES[0] ? [1, 4, 100] : [4, 100]) { // one family per page makes every tie decide which family is on which page
        const probe = expectedRead(db, nameRows, by, shape.org, shape.branch, 1, pageSize)
        const pages = Math.max(1, Math.ceil(probe.total / pageSize)) + 1 // one past the end
        const everyItem = []
        for (let page = 1; page <= pages; page++) {
          const before = db.prepare('SELECT total_changes() AS n').get().n
          const got = await api.readInventoryCheckProductsSimple(adapter(db), shape.user, { ...base, groupBy: by, pageSize: String(pageSize), page: String(page), summary: page === 1 ? '1' : '0' },
            { lowStock, check: { organizationId: shape.org, viewerId: shape.user.id, canSeeStaffIdentity: () => true } })
          assert.equal(db.prepare('SELECT total_changes() AS n').get().n, before, 'G6 the read writes nothing')
          const want = expectedRead(db, nameRows, by, shape.org, shape.branch, page, pageSize)
          const ctx = `seed ${seed} ${JSON.stringify({ ...base, by, pageSize, page })} org ${shape.org}`
          assert.deepEqual(got.items.map(item => ({ id: item.id, group_key: item.group_key })), want.items, `rows, group_key and order (G4) ${ctx}`)
          assert.equal(got.total, want.total, `total ${ctx}`)
          assert.deepEqual(got.grouping, { by, unit: 'family', groups: want.groups }, `groups ${ctx}`)
          if (page === 1) assert.equal(got.summary?.total ?? want.products, want.products, `summary.total ${ctx}`)
          everyItem.push(...got.items.filter(item => item.checkable).map(item => item.id))
          compared += got.items.length
        }
        assert.deepEqual([...everyItem].sort((a, b) => a - b), nameRows.filter(r => r.checkable).map(r => r.id).sort((a, b) => a - b), `G1 same rows as the name order, seed ${seed} ${by}`)
        // G2 over the whole scope, G3 the totals are the same at both page sizes (checked above against the same oracle totals).
        assert.equal([...probe.totals.values()].reduce((n, g) => n + g.families, 0), probe.total); assert.equal([...probe.totals.values()].reduce((n, g) => n + g.products, 0), probe.products)
      }
    }
    return compared
  }

  const part = process.env.ORACLE_PART || 'real'
  const PART_MUTANTS = { 'mutants-a': ['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8', 'M9', 'M10', 'M11', 'M13', 'M14'], 'mutants-b': ['M12'] } // M12 (the 403 rule) is only caught after the five worlds of the matrix, about 150 s on its own; the others stop at their first diverging world
  assert.ok(part === 'real' || PART_MUTANTS[part], `ORACLE_PART must be real, mutants-a or mutants-b, not ${part}`)
  const only = process.env.ONLY_MUTANTS ? process.env.ONLY_MUTANTS.split(',') : null
  const partMutants = only || PART_MUTANTS[part] || []
  if (!only && part === 'real') await check('real code: grouped pages equal the oracle on every world, scope and pager (G1-G4, G6)', async () => {
    let compared = 0
    for (let seed = 1; seed <= 5; seed++) { const t0 = Date.now(); const n = await runWorld(real, seed); compared += n; console.log(`  seed ${seed}: ${n} rows compared in ${Math.round((Date.now() - t0) / 1000)} s`) }
    assert.ok(compared > 1500, `${compared} rows compared`)
  })

  if (!only && part === 'real') await check('refusals: sort beside groupBy, a session, a bad value, and category without the grant', async () => {
    const { db } = buildWorld(3)
    const run = (user, query, check = {}) => real.readInventoryCheckProductsSimple(adapter(db), user, query, { lowStock, check: { organizationId: 1, viewerId: user.id, canSeeStaffIdentity: () => true, ...check } })
    const refused = async (promise, status, code, parameter) => assert.rejects(promise, e => { assert.equal(e.status, status); assert.equal(e.code, code); assert.equal(e.parameter, parameter); return true })
    await refused(run(admin, { groupBy: 'checked', sortBy: 'name' }), 400, 'inventory_check_invalid_query', 'sortBy')
    await refused(run(admin, { groupBy: 'checked', sortDirection: 'desc' }), 400, 'inventory_check_invalid_query', 'sortDirection')
    await refused(run(admin, { groupBy: 'brand' }), 400, 'inventory_check_invalid_query', 'groupBy')
    await refused(run(admin, { groupBy: 'checked' }, { sessionId: 's00' }), 400, 'inventory_check_invalid_query', 'groupBy')
    await refused(run(noCategory, { groupBy: 'category' }), 403, 'inventory_check_field_hidden', 'groupBy')
    assert.ok((await run(noCategory, { groupBy: 'checked' })).grouping, 'the checked grouping needs no category grant')
  })

  const MUTANTS = {
    // The list reads each product's newest finished item once, in its cohort (latestSeekSql); the oracle's date is the newest of those.
    M1: ['inventoryCheckProducts.ts', ['ORDER BY i.updated_at DESC,i.session_id DESC LIMIT 1)`\nconst LATEST_PACKED_SQL', 'ORDER BY i.updated_at ASC,i.session_id ASC LIMIT 1)`\nconst LATEST_PACKED_SQL']],
    M2: ['inventoryCheckProducts.ts', ["FROM inventory_check_sessions WHERE status='closed' AND organization_id IS @checkOrg AND ${setRecordVisibleSql('inventory_check_sessions')})\n      ORDER BY i.updated_at DESC", "FROM inventory_check_sessions WHERE status='closed' AND ${setRecordVisibleSql('inventory_check_sessions')})\n      ORDER BY i.updated_at DESC"]],
    M3: ['inventoryCheckProducts.ts', ['AND (i.session_id,i.branch_id) IN (SELECT id,branch_id FROM inventory_check_sessions', 'AND (i.session_id) IN (SELECT id FROM inventory_check_sessions']],
    M4: ['inventoryCheckProducts.ts', ["AND i.state IN ('done','issue') AND (i.session_id", "AND i.state IN ('done','issue','unstarted') AND (i.session_id"]],
    M5: ['inventoryCheckGrouping.ts', ["export const BUSINESS_DAY_SHIFT = '+7 hours'", "export const BUSINESS_DAY_SHIFT = '+0 hours'"]],
    M6: ['inventoryCheckGrouping.ts', ["rankingOrder: '(family_num_sort IS NULL) ASC,family_num_sort DESC", "rankingOrder: '(family_num_sort IS NULL) DESC,family_num_sort DESC"]],
    // The list reads its page on the seek path (f29b4): the grouped page cut loses its offset, so every page repeats page 1.
    M7: ['familyPagination.ts', ['LIMIT @__familyPageSize OFFSET @__familyOffset) f', 'LIMIT @__familyPageSize) f']],
    M8: ['inventoryCheckProducts.ts', ['checkable: true, matches_filters: true, ...by ? { group_key: row.group_key } : {} })', "checkable: true, matches_filters: true, ...by ? { group_key: row.check_at ? 'd:' + dayOfRow(row.check_at) : 'never' } : {} })"]],
    M9: ['familyPagination.ts', ['ORDER BY ${familyOrderSql}, family_root_id ASC LIMIT @__familyPageSize OFFSET @__familyOffset) f', 'ORDER BY ${familyOrderSql} LIMIT @__familyPageSize OFFSET @__familyOffset) f']],
    M10: ['inventoryCheckGrouping.ts', ["rankingOrder: '(family_num_sort IS NULL) ASC,family_num_sort DESC,family_name ASC'", "rankingOrder: 'family_name ASC,(family_num_sort IS NULL) ASC,family_num_sort DESC'"]],
    M11: ['inventoryCheckGrouping.ts', ["`NULLIF(lower(trim(COALESCE(${alias}.category,''))),'')`", "`NULLIF(COALESCE(${alias}.category,''),'')`"]],
    // The group-row form: a group's first rank is its last minus its families (off by one), and the groups run in key order instead of the family ranking.
    M13: ['familyPagination.ts', ['g.__group_last - g.__group_families + 1 AS __group_first', 'g.__group_last - g.__group_families AS __group_first']],
    M14: ['familyPagination.ts', ['(ORDER BY ${groupRows.groupOrderSql}, __group_key ROWS UNBOUNDED PRECEDING)', '(ORDER BY __group_key ROWS UNBOUNDED PRECEDING)']],
    M12: ['inventoryCheckAccess.ts', ["    if (result.groupBy === 'category') requireField('category', 'groupBy')\n", '']],
  }
  const files = { 'inventoryCheckGrouping.ts': 'inventoryCheckProducts.ts', 'familyPagination.ts': 'inventoryCheckProducts.ts', 'inventoryCheckProducts.ts': 'inventoryCheckProducts.ts', 'inventoryCheckAccess.ts': 'inventoryCheckProducts.ts' }
  if (partMutants.length) await check(`mutants ${partMutants.join(', ')} are each caught by the oracle`, async () => {
    const caught = {}
    for (const [id, [file, pair]] of Object.entries(MUTANTS)) {
      if (!partMutants.includes(id)) continue
      const startedAt = Date.now()
      const edits = { [file]: [pair] }
      // M9 drops the family-key tie-break from the ranking AND from the page order (the ranking alone is hidden by GROUP BY's own key order).
      if (id === 'M9') edits['inventoryCheckProducts.ts'] = [["'family_num_sort')},__page.__family_root_id ASC,${IC_PAGE_INTRA_ORDER_SQL}`,", "'family_num_sort')},${IC_PAGE_INTRA_ORDER_SQL}`,"]]
      if (id === 'M8') edits[file] = [[...pair], ["const invalid = (parameter: string)", "const dayOfRow = (at: unknown) => String(at).slice(0, 10)\nconst invalid = (parameter: string)"]]
      const api = await bundleMutated(files[file], edits)
      let failure = null
      try {
        for (let seed = 1; seed <= 5 && !failure; seed++) await runWorld(api, seed)
        // M12 is the 403 rule: the read must refuse category without the grant.
        if (id === 'M12') await api.readInventoryCheckProductsSimple(adapter(buildWorld(3).db), noCategory, { groupBy: 'category' }, { lowStock, check: { organizationId: 1, viewerId: 3, canSeeStaffIdentity: () => true } }).then(() => assert.fail('category read without the grant'), e => assert.equal(e.status, 403, `M12 answered ${e.status} ${e.code}`))
      } catch (error) { failure = error }
      caught[id] = !!failure
      console.log(`  ${id} ${failure ? 'caught' : 'SURVIVED'} in ${Math.round((Date.now() - startedAt) / 1000)} s`)
    }
    assert.deepEqual(Object.keys(caught).sort(), [...partMutants].sort(), 'every mutant of this part must have run')
    const survived = Object.entries(caught).filter(([, hit]) => !hit).map(([id]) => id)
    assert.deepEqual(survived, [], `mutants that survived: ${survived.join(', ')}`)
  })
  console.log(`${passed} passed`)
}
main().catch(error => { console.error(error); process.exit(1) })
