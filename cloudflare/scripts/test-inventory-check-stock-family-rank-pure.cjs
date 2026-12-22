'use strict'
// The Inventory Check stock sort ranks each family by the SUM of its rows' plain branch stock in one pass over the cohort (familyAggregateSql: one GROUP BY, ORDER BY + LIMIT, no window over every family),
// and a stock filter in name order ranks the families by first appearance. This test reads the lists on seeded worlds (twins, parents with children, blank names that tie) and compares every page with an
// order computed by a flat SQL over the tables (no cohort, no CTE): family stock desc/asc then family name then key; name order then key. It then plants defects and requires each to turn it red.
//
// Run: node scripts/test-inventory-check-stock-family-rank-pure.cjs
const assert = require('node:assert/strict')
const { bundle, bundleMutated, buildWorld, adapter } = require('./harness/ic-grouped-world.cjs')

const lowStock = { enabled: true, mode: 'product', threshold: 10 }
const admin = { id: 1, role_code: 'admin', role_permissions: { all: true } }
const PAGE = 2

function expectedFamilies(db, branch, filter, sortBy, direction) {
  const scoped = alias => (branch ? ` AND ${alias}.branch_id=${branch}` : '')
  const rows = db.prepare(`SELECT p.id,COALESCE(NULLIF(COALESCE(par.name_key,p.name_key),''),'id:'||COALESCE(par.id,p.id)) AS fk,lower(trim(COALESCE(par.name,p.name))) AS fname,
      COALESCE((SELECT SUM(s.quantity) FROM branch_stock s WHERE s.product_id=p.id${scoped('s')}),0)+COALESCE((SELECT SUM(d.quantity_remaining) FROM damaged_stock_lots d WHERE d.product_id=p.id${scoped('d')}),0) AS q,
      COALESCE(p.out_of_stock_threshold,0) AS out_t,COALESCE(p.low_stock_threshold,10) AS low_t
    FROM products p LEFT JOIN products par ON par.id=p.parent_id
    WHERE p.is_active=1 AND NOT EXISTS (SELECT 1 FROM products c WHERE c.parent_id=p.id AND c.id<>p.id)`).all()
  const keep = { none: () => true, in_stock: r => r.q > r.out_t, low_stock: r => r.q > r.out_t && r.q <= r.low_t, out_of_stock: r => r.q <= r.out_t }[filter]
  const families = new Map()
  for (const row of rows.filter(keep)) {
    const family = families.get(row.fk) || { fk: row.fk, name: row.fname, sum: 0, ids: [] }
    family.name = family.name < row.fname ? family.name : row.fname
    family.sum += row.q; family.ids.push(row.id); families.set(row.fk, family)
  }
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0), sign = direction === 'desc' ? -1 : 1
  const ordered = [...families.values()].sort((a, b) => (sortBy === 'stock' ? sign * cmp(a.sum, b.sum) || cmp(a.name, b.name) : sign * cmp(a.name, b.name)) || cmp(a.fk, b.fk))
  return ordered
}

async function listFamilies(api, db, base) {
  const pages = []
  for (let page = 1; page <= 40; page++) {
    const result = await api.readInventoryCheckProductsSimple(adapter(db), admin, { ...base, page: String(page), pageSize: String(PAGE), ...page > 1 ? { summary: '0' } : {} },
      { lowStock, check: { organizationId: 1, viewerId: 1, canSeeStaffIdentity: () => true } })
    const ids = result.items.filter(item => item.checkable).map(item => item.id)
    if (!ids.length) break
    pages.push({ ids, total: result.total, totalPages: result.totalPages })
  }
  return pages
}

const REQUESTS = [
  { sortBy: 'stock', sortDirection: 'desc' }, { sortBy: 'stock', sortDirection: 'asc' },
  { sortBy: 'stock', sortDirection: 'desc', stockState: 'in_stock' }, { sortBy: 'stock', sortDirection: 'asc', stockState: 'low_stock' },
  { stockState: 'low_stock', sortDirection: 'asc' }, { stockState: 'low_stock', sortDirection: 'desc' }, { stockState: 'out_of_stock', sortDirection: 'asc' }, { stockState: 'in_stock', sortDirection: 'desc' },
]

async function verify(api, label) {
  let compared = 0
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const { db } = buildWorld(seed)
    // The three blank-named leaves tie on name; give them the same stock so that only the family key can order them.
    db.exec("INSERT INTO system_flags(key,value) SELECT 'stock_transaction_permit',value FROM system_flags WHERE key='stock_schema_epoch'")
    db.exec('UPDATE branch_stock SET quantity=5 WHERE product_id IN (998,999,1000)')
    db.exec("DELETE FROM system_flags WHERE key='stock_transaction_permit'")
    for (const branch of [1, 2, undefined]) for (const request of REQUESTS) {
      const base = { ...request, ...branch ? { branchId: String(branch) } : {} }
      const sortBy = request.sortBy || 'name', direction = request.sortDirection || 'asc'
      const families = expectedFamilies(db, branch, request.stockState || 'none', sortBy, direction)
      const pages = await listFamilies(api, db, base)
      const where = `${label} seed ${seed} ${JSON.stringify(base)}`
      const byId = new Map(families.flatMap(family => family.ids.map(id => [id, family.fk])))
      const seen = []
      for (const page of pages) {
        assert.equal(page.total, families.length, `${where}: the family total`)
        const keys = [...new Set(page.ids.map(id => byId.get(id)))]
        assert.equal(keys.length, Math.min(PAGE, families.length - seen.length), `${where}: a full page of families`)
        const members = families.filter(family => keys.includes(family.fk)).flatMap(family => family.ids).sort((a, b) => a - b)
        assert.deepEqual([...page.ids].sort((a, b) => a - b), members, `${where}: the rows of the page's families, and only the rows that pass the filter`)
        seen.push(...keys)
      }
      assert.deepEqual(seen, families.map(family => family.fk), `${where}: the family order`)
      compared += families.length
    }
  }
  return compared
}

const MUTANTS = [
  ['rank by the largest row, not the sum', 'inventoryCheckProducts.ts', [['THEN SUM(p.__quantity) END AS family_num_sort', 'THEN MAX(p.__quantity) END AS family_num_sort']]],
  ['ties by the family key reversed', 'familyPagination.ts', [['ORDER BY ${familyOrderSql}, family_root_id ASC\n      LIMIT @__familyPageSize OFFSET @__familyOffset`', 'ORDER BY ${familyOrderSql}, family_root_id DESC\n      LIMIT @__familyPageSize OFFSET @__familyOffset`']]],
  ['family total of the summary page', 'inventoryCheckProducts.ts', [["familyTotalSql: wantFacets ? '(SELECT families FROM __agg)' : undefined", "familyTotalSql: wantFacets ? '(SELECT families FROM __agg) + 1' : undefined"]]],
  ['family total of a page step', 'familyPagination.ts', [["opts.familyTotalSql ?? '(SELECT COUNT(*) FROM families)'", "opts.familyTotalSql ?? '(SELECT COUNT(*) + 1 FROM families)'"]]],
  ['name order of a stock filter reversed', 'inventoryCheckProducts.ts', [["rankByFirstAppearance: byStock || grouped ? undefined : direction === 'DESC' ? 'DESC' : 'ASC'", "rankByFirstAppearance: byStock || grouped ? undefined : direction === 'DESC' ? 'ASC' : 'DESC'"]]],
  ['a family ranks by its rows that are not the first', 'inventoryCheckProducts.ts', [['FROM cohort p GROUP BY p.family_key', 'FROM cohort p WHERE p.id=(SELECT MIN(q.id) FROM cohort q WHERE q.family_key=p.family_key) GROUP BY p.family_key']]],
]

async function main() {
  const compared = await verify(bundle('inventoryCheckProducts.ts'), 'real')
  assert.ok(compared > 200, `the comparison is not vacuous (${compared} families compared)`)
  console.log(`PASS the stock sort and the stock filters list the families in the order of a flat SQL on 6 worlds x 3 scopes x 8 requests (${compared} families)`)
  for (const [name, file, edits] of MUTANTS) {
    const mutated = await bundleMutated('inventoryCheckProducts.ts', { [file]: edits })
    let red = false
    try { await verify(mutated, name) } catch (error) { if (error.code !== 'ERR_ASSERTION') throw error; red = true }
    assert.ok(red, `MUTANT survived: ${name}`)
    console.log(`PASS MUTANT is caught: ${name}`)
  }
}
main().catch(error => { console.error(error); process.exit(1) })
