'use strict'
// GET /api/portal/bootstrap (and GET /api/portal/catalog/meta, which shares its brand and category lists) now read the first page with one ranking pass and a keyed fetch of its rows
// (lib/familyPagination.ts seekPage, no COUNT and no second walk), and its brand list, category list and brand letters from the indexes of migration 0329 (INDEXED BY).
// This test proves, on real SQLite with every migration applied and the REAL routes/portal.ts, that the public answer is the SAME:
//   1. DIFFERENTIAL: the whole JSON body of each route deep-equals the body of the form this route ran before (the same route without the seek page and without the index hints), in both stock modes
//      of the storefront (out-of-stock products shown / hidden), on a catalogue with a brand spelled three ways, blank and NULL brands, an inactive product, name groups of several rows, a parent-linked
//      child, products that tie on every order key, promoted rows, out-of-stock rows and Khmer names, with more families than one page holds;
//   2. POSITIVE CONTROL: the new form really ran (the page statement carries page_candidates, the three facet statements name their indexes), the old form did not;
//   3. MUTANTS: each deliberate breakage of a changed statement turns at least one comparison red.
// Run (from cloudflare/): node scripts/test-portal-bootstrap-facets-pure.cjs
const assert = require('node:assert/strict')
const { openPortalWorld } = require('./harness/portal-world.cjs')

const world = openPortalWorld()
const { raw } = world
const KHMER = String.fromCodePoint(0x1780, 0x17d2, 0x179a, 0x17c2, 0x1798)

world.seedStockFixture(() => {
  raw.exec("INSERT INTO branches (id, name, is_active, is_default) VALUES (1, 'Main', 1, 1), (2, 'Second', 1, 0)")
  const insert = raw.prepare(`INSERT INTO products (id, name, sku, barcode, brand, category, unit, stock_quantity, low_stock_threshold, out_of_stock_threshold, is_active, name_normalized, parent_id,
    selling_price_usd, discount_enabled, discount_type, discount_percent, created_at)
    VALUES (@id, @name, @sku, @barcode, @brand, @category, 'pcs', @stock, 5, 0, @active, @norm, @parent, @price, @disc, @dtype, @dpct, @created)`)
  const stockRow = raw.prepare('INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (?, ?, ?)')
  const brands = ['GlowCo', 'glowco ', ' GLOWCO', 'Other', 'Zed Brand', 'zed brand ', '', null, KHMER, 'Éclair', 'éclair']
  const categories = ['Face', 'face ', 'Lip', 'Eye', '', null, KHMER]
  let nextId = 1000
  const add = (name, o = {}) => {
    const id = o.id ?? nextId++
    const active = o.active ?? 1
    const stock = active === 0 ? 0 : o.stock ?? (id % 7 === 0 ? 0 : 20)
    insert.run({ id, name, sku: `SKU-${id}`, barcode: `88000000${String(id).padStart(5, '0')}`, brand: o.brand === undefined ? brands[id % brands.length] : o.brand,
      category: o.category === undefined ? categories[id % categories.length] : o.category, stock, active, norm: world.searchMatch.normalizeSearchText(name), parent: o.parent ?? null,
      price: 5 + (id % 11), disc: o.disc ?? (id % 13 === 0 ? 1 : 0), dtype: o.disc || id % 13 === 0 ? 'percent' : null, dpct: o.disc || id % 13 === 0 ? 15 : null, created: `2026-0${1 + (id % 9)}-1${id % 9} 03:00:00` })
    stockRow.run(id, 1, stock)
    stockRow.run(id, 2, active === 0 || id % 3 === 0 ? 0 : 4)
    return id
  }
  for (let i = 0; i < 150; i += 1) add(`Product ${String(i % 120).padStart(3, '0')}`)
  for (let i = 0; i < 6; i += 1) add('Tied Name', { brand: 'Tie Brand', category: 'Tie Cat', disc: 0 })
  add('Retired One', { active: 0, brand: 'Retired Brand', category: 'Retired Cat' })
  add('Retired Two', { active: 0 })
  const parent = add('Parent Item'); add('Child With Another Name', { parent })
  add(`${KHMER} Mist`, { brand: KHMER, category: KHMER }); add(`${KHMER} Mist`, { brand: KHMER, category: KHMER })
  add('Promoted One', { disc: 1, brand: 'Zed Brand' })
  add('', { brand: 'Blank Name Brand' }); add('', { brand: 'Blank Name Brand' })
  raw.exec("UPDATE products SET name_key = lower(trim(name)) WHERE COALESCE(name_key, '') = ''")
})
const ACTIVE = raw.prepare('SELECT COUNT(*) AS n FROM products WHERE is_active = 1').get().n
assert.ok(ACTIVE > 150, `fixture has ${ACTIVE} active products`)

const OLD = [
  { file: 'routes/portal.ts', from: '    seekPage: true,\n    parentSeek: true,\n  })\n  const items = snapshot.items', to: '  })\n  const items = snapshot.items' },
  { file: 'routes/portal.ts', from: ' INDEXED BY idx_products_portal_categories', to: '' },
  { file: 'routes/portal.ts', from: ' INDEXED BY idx_products_portal_brands', to: '' },
  { file: 'routes/portal.ts', from: ' INDEXED BY idx_products_portal_letters', to: '' },
]
const MUTANTS = {
  'the brand list is no longer ordered': [{ file: 'routes/portal.ts', from: 'ORDER BY lower(trim(p.brand)) ASC', to: 'ORDER BY p.id DESC' }],
  'the category list is no longer ordered': [{ file: 'routes/portal.ts', from: 'ORDER BY lower(trim(p.category)) ASC', to: 'ORDER BY p.id DESC' }],
  'the brand list takes the largest spelling, not the smallest': [{ file: 'routes/portal.ts', from: 'SELECT MIN(trim(p.brand)) AS name', to: 'SELECT MAX(trim(p.brand)) AS name' }],
  'the category list is hinted to the brand index': [{ file: 'routes/portal.ts', from: 'INDEXED BY idx_products_portal_categories', to: 'INDEXED BY idx_products_portal_brands' }],
  'the letters count rows, not name groups': [{ file: 'routes/portal.ts', from: "COUNT(DISTINCT COALESCE(NULLIF(p.name_key, ''), CAST(p.id AS TEXT))) AS count\n      FROM products p INDEXED BY", to: 'COUNT(*) AS count\n      FROM products p INDEXED BY' }],
  'the first page loses the brand-first order': [{ file: 'routes/portal.ts', from: "    familySortValueSql: PORTAL_BRAND_SORT_KEY_SQL,\n    // One ranking pass", to: "    familySortValueSql: undefined,\n    // One ranking pass" }],
  'the first page is cut at the wrong size': [{ file: 'routes/portal.ts', from: '    page,\n    pageSize,\n    familyOrderSql: \'family_promoted DESC, family_sort_value ASC, family_name ASC\',', to: '    page,\n    pageSize: pageSize - 1,\n    familyOrderSql: \'family_promoted DESC, family_sort_value ASC, family_name ASC\',' }],
}

const SETTINGS = { show_out_of_stock: [], hide_out_of_stock: [['customer_portal_show_out_of_stock_products', '0']] }
const URLS = ['/bootstrap', '/catalog/meta']

async function runAll(patches) {
  const out = {}
  for (const [settingName, rows] of Object.entries(SETTINGS)) {
    raw.exec("DELETE FROM settings WHERE key LIKE 'customer_portal_%'")
    for (const [key, value] of rows) raw.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, value)
    for (const url of URLS) {
      const log = []
      const route = world.loadPortal({ patches, log })
      const res = await world.get(route, url)
      out[`${settingName}${url}`] = {
        status: res.status, body: res.body,
        seek: log.some((sql) => sql.includes('page_candidates')),
        hinted: ['idx_products_portal_brands', 'idx_products_portal_categories', 'idx_products_portal_letters'].filter((name) => log.some((sql) => sql.includes(name))),
      }
    }
  }
  raw.exec("DELETE FROM settings WHERE key LIKE 'customer_portal_%'")
  return out
}

// The old brand and category lists were ordered by ORDER BY lower(name), where SQLite reads "name" as the PRODUCT's name column, not the alias: the order followed an arbitrary product row of each group
// (and moves with the scan order). The new statements order by the brand / category itself, as the old ones meant to. The lists are compared as sets here, and the new order is asserted separately.
const lists = (body) => (body && body.meta) || body
const normalized = (body) => {
  const copy = JSON.parse(JSON.stringify(body))
  const target = lists(copy)
  for (const key of ['brands', 'categories']) if (target && Array.isArray(target[key])) target[key].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return copy
}
function unsortedLists(set) {
  const bad = []
  for (const key of Object.keys(set)) for (const list of ['brands', 'categories']) {
    const names = lists(set[key].body)[list].map((r) => r.name.toLowerCase())
    if (JSON.stringify(names) !== JSON.stringify([...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))) bad.push(`${key}/${list}`)
  }
  return bad
}
function differences(base, other) {
  const bad = []
  for (const key of Object.keys(base)) {
    try { assert.deepStrictEqual(normalized(other[key].body), normalized(base[key].body)); assert.equal(other[key].status, base[key].status) } catch { bad.push(key) }
  }
  return bad
}

async function main() {
  const before = await runAll(OLD)
  const after = await runAll([])

  for (const [key, r] of Object.entries(before)) {
    assert.equal(r.status, 200, `${key} answers 200 (got ${r.status}: ${JSON.stringify(r.body).slice(0, 200)})`)
    assert.ok(!r.seek && r.hinted.length === 0, `${key}: the old form runs neither the seek page nor the hints`)
  }
  const boot = (set, mode) => set[`${mode}/bootstrap`].body
  assert.ok(boot(before, 'show_out_of_stock').catalog.total > 60, 'more families than one page of 50')
  assert.equal(boot(before, 'show_out_of_stock').catalog.items.length > 50, true, 'the first page carries the rows of 50 families')
  assert.ok(boot(before, 'hide_out_of_stock').catalog.total < boot(before, 'show_out_of_stock').catalog.total, 'the stock setting changes the catalogue')
  const meta = boot(before, 'show_out_of_stock').meta
  assert.ok(meta.brands.length >= 6 && meta.categories.length >= 4, 'brand and category lists have several names')
  assert.ok(boot(before, 'show_out_of_stock').catalog.initials.length >= 4, 'the rail has several letters')
  assert.equal(meta.brands.filter((b) => b.name.toLowerCase().trim() === 'glowco').length, 1, 'three spellings of one brand are listed once')

  for (const set of [before, after]) for (const key of Object.keys(set)) assert.ok(Object.keys(lists(set[key].body)).length > 0)
  assert.deepEqual(unsortedLists(after), [], 'the new brand and category lists are ordered by name')
  const bad = differences(before, after)
  assert.deepEqual(bad, [], `the new form answers differently for: ${bad.join(', ')}`)

  for (const mode of Object.keys(SETTINGS)) {
    assert.ok(after[`${mode}/bootstrap`].seek && after[`${mode}/bootstrap`].hinted.length === 3, `${mode}/bootstrap runs the seek page and names all three indexes`)
    assert.ok(!after[`${mode}/catalog/meta`].seek && after[`${mode}/catalog/meta`].hinted.length === 2, `${mode}/catalog/meta names the brand and category indexes`)
  }

  const survivors = []
  for (const [label, patches] of Object.entries(MUTANTS)) {
    let red = false, note = ''
    try {
      const mutated = await runAll(patches)
      const diff = [...differences(before, mutated), ...unsortedLists(mutated)]
      red = diff.length > 0
      note = `${diff.length} differences`
    } catch (error) { red = true; note = `throws: ${String(error && error.message).slice(0, 70)}` }
    if (!red) survivors.push(label)
    console.log(`${red ? 'RED  ' : 'GREEN'} mutant: ${label} (${note})`)
  }
  assert.deepEqual(survivors, [], `mutants that no comparison caught: ${survivors.join('; ')}`)
  console.log(`portal bootstrap facets: ${Object.keys(before).length} bodies equal, ${Object.keys(MUTANTS).length} mutants caught`)
}
main().catch((error) => { console.error(error && error.stack || error); process.exit(1) })
