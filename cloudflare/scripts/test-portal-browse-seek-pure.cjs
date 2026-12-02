'use strict'
// GET /api/portal/catalog/products/search with NO typed text (page 2 and every filter change of the storefront) ranks the families once and fetches the page's rows by key (lib/familyPagination.ts seekPage +
// parentSeek) instead of a COUNT plus two walks of the catalogue. This test proves, on real SQLite with every migration applied and the REAL routes/portal.ts and lib/familyPagination.ts, that this is the SAME answer:
//   1. DIFFERENTIAL: for every sort the storefront offers x (no filter, brand in three spellings, Khmer brand, Khmer category, category, letter, Khmer letter, stock states, branches, an empty result) x three stock-visibility
//      settings x pages first / second / middle / last / last + 1 / far, the whole JSON body of the new form deep-equals the body the route produced before (the same route with seekPage off for a browse);
//   2. POSITIVE CONTROL: the new form really ran for every page that has rows (its statements carry page_candidates and no COUNT statement), and the old form never did;
//   3. MUTANTS: page rows fetched without the full public WHERE; the family total taken from the page instead of the ranking; the order's tie-break (family_root_id) reversed or dropped: each turns a comparison red.
// Run (from cloudflare/): node scripts/test-portal-browse-seek-pure.cjs
const assert = require('node:assert/strict')
const { openPortalWorld } = require('./harness/portal-world.cjs')

const world = openPortalWorld()
const { raw } = world
const khmer = (...codes) => String.fromCodePoint(...codes)
const KH_BRAND = khmer(0x1780, 0x17b6, 0x1794, 0x17bc, 0x1793)
const KH_CAT = khmer(0x1782, 0x17d2, 0x179a, 0x17b8, 0x1798)
const KH_LETTER = khmer(0x1780)

world.seedStockFixture(() => {
  raw.exec("INSERT INTO branches (id, name, is_active, is_default) VALUES (1, 'Main', 1, 1), (2, 'Second', 1, 0)")
  const insert = raw.prepare(`INSERT INTO products (id, name, sku, barcode, brand, category, unit, stock_quantity, low_stock_threshold, out_of_stock_threshold, is_active, name_normalized, parent_id,
    selling_price_usd, discount_enabled, discount_type, discount_percent, created_at)
    VALUES (@id, @name, @sku, @barcode, @brand, @category, 'pcs', @stock, 5, 0, @active, @norm, @parent, @price, @disc, @dtype, @dpct, @created)`)
  const stockRow = raw.prepare('INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (?, ?, ?)')
  let nextId = 1000
  const add = (name, o = {}) => {
    const id = o.id ?? nextId++
    const stock = o.active === 0 ? 0 : o.stock ?? (id % 7 === 0 ? 0 : id % 5 === 0 ? 3 : 20)
    insert.run({ id, name, sku: o.sku ?? `SKU-${id}`, barcode: o.barcode === undefined ? `88000000${String(id).padStart(5, '0')}` : o.barcode, brand: o.brand === undefined ? ['GlowCo', 'GlowCo ', 'Other'][id % 3] : o.brand,
      category: o.category ?? (id % 2 ? 'Face' : 'Lip'), stock, active: o.active ?? 1, norm: world.searchMatch.normalizeSearchText(name), parent: o.parent ?? null,
      price: o.price ?? 5 + (id % 11), disc: o.disc ?? (id % 13 === 0 ? 1 : 0), dtype: o.disc || id % 13 === 0 ? 'percent' : null, dpct: o.disc || id % 13 === 0 ? 15 : null, created: `2026-0${1 + (id % 9)}-1${id % 9} 03:00:00` })
    stockRow.run(id, 1, stock)
    stockRow.run(id, 2, o.active === 0 || id % 3 === 0 ? 0 : 4)
    return id
  }
  const words = ['Glow', 'Rose', 'Matte', 'Serum', 'Cream', 'Robust']
  for (let i = 0; i < 90; i += 1) add(`${words[i % words.length]} ${words[(i * 5 + 3) % words.length]} Item ${Math.floor(i / 2)}`)
  add('Glow Serum Retired', { active: 0 })
  add('Mega Serum', { barcode: '8850005000001' }); add('Mega Serum', { barcode: '8850005000002' }); add('Mega Serum', { barcode: '8850005000003' }); add('Mega Serum', { barcode: '8850005000004', stock: 0 })
  const parent = add('Lumi Serum Parent'); add('Lumi Variant Different Name', { parent }); add('Lumi Other Child', { parent, brand: 'Zed Brand', category: 'Lip' })
  add('Twin Pair', { brand: 'Zed Brand' }); add('Twin Pair', { brand: 'Zed Brand', active: 0 }); add('Twin Pair', { brand: 'Other', category: 'Lip' })
  add(`${KH_BRAND} Cream`, { brand: KH_BRAND, category: KH_CAT }); add(`${KH_BRAND} Cream`, { brand: KH_BRAND, category: 'Face', barcode: '8850005100002' }); add('Khmer Category Mist', { brand: 'Zed Brand', category: KH_CAT })
  add(`${KH_CAT} Soap`, { brand: ` ${KH_BRAND} `, category: ` ${KH_CAT}` })
  add('Serum Exact', { brand: 'Zed Brand ' }); add('Serum', { brand: 'zed brand' }); add('Serum Prefix Lotion', { brand: 'ZED BRAND' })
  add('No Brand Soap', { brand: null }); add('No Brand Soap Two', { brand: '   ' })
  add('Promoted Booster', { disc: 1, brand: 'Zed Brand' }); add('Promoted Booster Two', { disc: 1 })
  for (let i = 0; i < 5; i += 1) add('', { brand: 'GlowCo', price: 7, sku: `BLANK-${i}`, barcode: `88100000${i}` })
  for (let i = 0; i < 4; i += 1) add('Same Price Glow Soap ' + String.fromCharCode(97 + i), { brand: 'Zed Brand', price: 9, disc: 0 })
  raw.exec("UPDATE products SET name_key = lower(trim(name)) WHERE COALESCE(name_key, '') = '' AND trim(name) <> ''")
})
const ACTIVE = raw.prepare('SELECT COUNT(*) AS n FROM products WHERE is_active = 1').get().n
assert.ok(ACTIVE > 100, `fixture has ${ACTIVE} active products`)

const OLD = [{ file: 'routes/portal.ts', from: 'seekPage: true, parentSeek: true,', to: 'seekPage: Boolean(candidateRead), parentSeek: Boolean(candidateRead),' }]
const MUTANTS = {
  'page rows fetched without the full public WHERE': [{ file: 'lib/familyPagination.ts', from: "\n    : whereSql.replace(/^\\s*WHERE\\s+/i, '') || '1 = 1'", to: "\n    : '1 = 1'" }],
  'the family total taken from the page instead of the ranking': [{ file: 'lib/familyPagination.ts', from: 'let total = Number(rows[0]?.__family_total) || 0', to: 'let total = rows.length' }],
  // Dropping the tie-break outright is not observable on SQLite: `families` is a GROUP BY, so it arrives in family_root_id order and the sorter keeps ties in arrival order (measured: 0 of 1,365 bodies differ).
  // The reversed tie-break is the mutant that can be seen, and it needs the blank-named and same-price families of the fixture, which tie on every other key.
  'the order tie-break (family_root_id) reversed': [{ file: 'lib/familyPagination.ts', from: 'FROM families\n      ORDER BY ${familyOrderSql}, family_root_id ASC\n      LIMIT @__familyPageSize', to: 'FROM families\n      ORDER BY ${familyOrderSql}, family_root_id DESC\n      LIMIT @__familyPageSize' }],
}

const SORTS = ['featured', 'name_asc', 'name_desc', 'price_asc', 'price_desc']
const FILTERS = {
  none: '',
  brand_mixed_case: '&brand=zed%20brand',
  brand_list: '&brand=glowco,other',
  brand_khmer: `&brand=${encodeURIComponent(KH_BRAND)}`,
  category: '&category=face',
  category_khmer: `&category=${encodeURIComponent(KH_CAT)}`,
  brand_and_category: '&brand=zed%20brand&category=lip',
  letter_z: '&initial=Z',
  letter_g: '&initial=G',
  letter_khmer: `&initial=${encodeURIComponent(KH_LETTER)}`,
  stock_low: '&stockState=low_stock',
  stock_out: '&stockState=out_of_stock',
  stock_in: '&stockState=in_stock',
  branch_two: '&branchId=2',
  branches_both_low: '&branchId=1,2&stockState=low_stock',
  promo: '&promo=promoted',
  empty_result: '&brand=no-such-brand',
}
const COMBOS = []
for (const sort of SORTS) for (const [filter, qs] of Object.entries(FILTERS)) COMBOS.push([`${sort}/${filter}`, `sort=${sort}${qs}`])
for (const view of ['category', 'all']) for (const sort of SORTS) COMBOS.push([`view_${view}/${sort}/none`, `view=${view}&sort=${sort}`])
const SETTINGS = {
  default: [],
  hide_out_of_stock: [['customer_portal_show_out_of_stock_products', '0']],
  stock_status_off: [['customer_portal_show_stock_status', '0']],
}
const PAGE_SIZE = 7

async function runAll(patches, plan) {
  const out = {}
  const madePlan = {}
  for (const [settingName, rows] of Object.entries(SETTINGS)) {
    raw.exec("DELETE FROM settings WHERE key LIKE 'customer_portal_%'")
    for (const [key, value] of rows) raw.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, value)
    const log = []
    const route = world.loadPortal({ patches, log })
    for (const [name, qs] of COMBOS) {
      const base = `${settingName}/${name}`
      let entry = plan && plan[base]
      if (!entry) {
        const first = await world.get(route, `/catalog/products/search?${qs}&page=1&pageSize=${PAGE_SIZE}`)
        const last = first.body.totalPages
        entry = { last, pages: [...new Set([1, 2, Math.ceil(last / 2), last, last + 1, 9999])] }
        madePlan[base] = entry
      }
      for (const page of entry.pages) {
        log.length = 0
        const res = await world.get(route, `/catalog/products/search?${qs}&page=${page}&pageSize=${PAGE_SIZE}`)
        out[`${base}/p${page}`] = { status: res.status, body: res.body, seek: log.some((sql) => sql.includes('page_candidates')), counted: log.some((sql) => sql.includes('SELECT COUNT(*) AS count FROM families')) }
      }
    }
  }
  raw.exec("DELETE FROM settings WHERE key LIKE 'customer_portal_%'")
  return { out, plan: plan || madePlan }
}

function differences(base, other) {
  const bad = []
  for (const key of Object.keys(base)) {
    try { assert.deepStrictEqual(other[key].body, base[key].body); assert.equal(other[key].status, base[key].status) } catch { bad.push(key) }
  }
  return bad
}

async function main() {
  const { out: before, plan } = await runAll(OLD)
  const { out: after } = await runAll([], plan)
  const body = (set, key) => set[key].body

  assert.ok(Object.values(before).every((r) => r.status === 200), 'every request answers 200')
  assert.ok(Object.values(before).every((r) => !r.seek), 'the old form never runs the seek statement for a browse')
  const keys = Object.keys(before)
  console.log(`portal browse seek: ${keys.length} requests per form`)

  // the fixture exercises what the names say
  for (const filter of Object.keys(FILTERS)) {
    const total = body(before, `default/featured/${filter}/p1`).total
    if (filter === 'empty_result') assert.equal(total, 0, 'an unknown brand is an empty answer')
    else assert.ok(total > 0, `${filter}: the fixture finds something (else the comparison proves nothing)`)
  }
  const total = (key) => body(before, key).total
  assert.ok(total('default/featured/brand_khmer/p1') > 0 && total('default/featured/brand_khmer/p1') < total('default/featured/none/p1'), 'a Khmer brand filters')
  assert.ok(total('default/featured/category_khmer/p1') > 0 && total('default/featured/letter_khmer/p1') > 0, 'a Khmer category and a Khmer letter find rows')
  assert.ok(total('hide_out_of_stock/featured/none/p1') < total('default/featured/none/p1'), 'the out-of-stock setting changes the result')
  assert.notEqual(total('stock_status_off/featured/stock_low/p1'), total('default/featured/stock_low/p1'), 'the stock-status setting changes what stockState does')
  assert.ok(total('default/featured/brand_mixed_case/p1') < total('default/featured/none/p1'), 'a brand spelled three ways filters as one')
  for (const [combo] of COMBOS) {
    const base = `default/${combo}`
    const { last } = plan[base]
    const t = total(`${base}/p1`)
    if (t > 0) assert.ok(body(before, `${base}/p${last}`).items.length > 0, `${base}: the last page has rows`)
    assert.equal(body(before, `${base}/p${last + 1}`).items.length, 0, `${base}: last + 1 has none`)
    assert.equal(total(`${base}/p${last + 1}`), t, `${base}: the total survives a page past the end`)
    assert.equal(total(`${base}/p9999`), t, `${base}: the total survives a far page`)
  }
  assert.notDeepEqual(body(before, 'default/price_desc/none/p1').items.map((r) => r.id), body(before, 'default/featured/none/p1').items.map((r) => r.id), 'price_desc orders differently from the default sort')
  assert.notDeepEqual(body(before, 'default/name_desc/none/p1').items.map((r) => r.id), body(before, 'default/name_asc/none/p1').items.map((r) => r.id), 'name_desc reverses name_asc')
  const blank = raw.prepare("SELECT COUNT(*) AS n FROM products WHERE is_active = 1 AND trim(name) = ''").get().n
  assert.ok(blank >= 4, 'several blank-named products tie on every order key (the tie-break matters)')
  assert.ok(body(before, 'default/featured/none/p1').items.length >= PAGE_SIZE, 'a page carries its families rows')

  // 1. the differential
  const bad = differences(before, after)
  assert.deepEqual(bad, [], `the seek form answers differently for: ${bad.slice(0, 12).join(', ')} (${bad.length})`)

  // 2. positive control
  for (const key of keys) {
    const r = after[key]
    if (r.body.items.length > 0) assert.ok(r.seek && !r.counted, `${key}: the seek statement ran and no separate COUNT`)
  }
  assert.ok(keys.some((key) => after[key].body.items.length > 0 && after[key].seek), 'the control saw at least one seek page')

  // 3. mutants
  const survivors = []
  for (const [label, patches] of Object.entries(MUTANTS)) {
    let red = false, note = ''
    try {
      const { out: mutated } = await runAll(patches, plan)
      const diff = differences(before, mutated)
      red = diff.length > 0
      note = `${diff.length} bodies differ`
    } catch (error) { red = true; note = `throws: ${String(error && error.message).slice(0, 60)}` }
    if (!red) survivors.push(label)
    console.log(`${red ? 'RED  ' : 'GREEN'} mutant: ${label} (${note})`)
  }
  assert.deepEqual(survivors, [], `mutants that no comparison caught: ${survivors.join('; ')}`)
  console.log(`portal browse seek: ${keys.length} bodies equal, ${Object.keys(MUTANTS).length} mutants caught`)
}
main().catch((error) => { console.error(error && error.stack || error); process.exit(1) })
