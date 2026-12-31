'use strict'
// GET /api/portal/catalog/products/search ranks from the ids the typed text names (the candidate form: lib/productSearchQuery.ts ProductSearchCandidates, lib/familyPagination.ts seekPage) instead of testing
// the search predicate on every active product. This test proves, on real SQLite with every migration applied and the REAL routes/portal.ts, that this is the SAME public answer:
//   1. DIFFERENTIAL: for every query below, the whole JSON body (items, total, totalPages, initials, promotion rules, browse) of the candidate form deep-equals the body of the form this route ran before
//      (the same route with the candidate read switched off), on a catalogue with a brand spelled with mixed case and padding, an inactive product, a family of several children, a parent-linked
//      child, barcodes with leading zeros, a code-only hit, a trigram-only hit, Khmer names, out-of-stock rows and a promoted row;
//   2. POSITIVE CONTROL: the candidate form really ran for the typed queries (its statements carry page_candidates and the candidate alias) and did not run for the browse and hybrid queries;
//   3. MUTANTS: each deliberate breakage of the changed statements turns at least one comparison red.
//
// The whole proof takes 12-15 minutes on a laptop, so it runs as PARTS (scripts/test-portal-search-candidates-<part>-pure.cjs, each a few minutes; the gate runs each file once): one differential part
// per portal setting (every query, old form against candidate form, with its sanity and positive-control checks) and four mutant parts (the MUTANTS split in four slices, each compared with the old form).
// test-portal-search-candidates-parts-pure.cjs checks that the parts together hold every setting and every mutant exactly once. Each part's last line states its counts.
// Run one part (from cloudflare/): node scripts/test-portal-search-candidates-default-pure.cjs
const assert = require('node:assert/strict')
const { openPortalWorld } = require('./portal-world.cjs')

const world = openPortalWorld()
const { raw } = world
const khmer = (...codes) => String.fromCodePoint(...codes)
const KH_SERUM = khmer(0x179f, 0x17c1, 0x179a, 0x17c9, 0x17bc, 0x1798)

world.seedStockFixture(() => {
  raw.exec("INSERT INTO branches (id, name, is_active, is_default) VALUES (1, 'Main', 1, 1), (2, 'Second', 1, 0)")
  const insert = raw.prepare(`INSERT INTO products (id, name, sku, barcode, brand, category, unit, stock_quantity, low_stock_threshold, out_of_stock_threshold, is_active, name_normalized, parent_id,
    selling_price_usd, discount_enabled, discount_type, discount_percent, created_at)
    VALUES (@id, @name, @sku, @barcode, @brand, @category, 'pcs', @stock, 5, 0, @active, @norm, @parent, @price, @disc, @dtype, @dpct, @created)`)
  const stockRow = raw.prepare('INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (?, ?, ?)')
  let nextId = 1000
  const add = (name, o = {}) => {
    const id = o.id ?? nextId++
    const stock = o.active === 0 ? 0 : o.stock ?? (id % 7 === 0 ? 0 : 20)
    insert.run({ id, name, sku: o.sku ?? `SKU-${id}`, barcode: o.barcode === undefined ? `88000000${String(id).padStart(5, '0')}` : o.barcode, brand: o.brand ?? ['GlowCo', 'GlowCo ', 'Other'][id % 3],
      category: o.category ?? (id % 2 ? 'Face' : 'Lip'), stock, active: o.active ?? 1, norm: world.searchMatch.normalizeSearchText(name), parent: o.parent ?? null,
      price: 5 + (id % 11), disc: o.disc ?? (id % 13 === 0 ? 1 : 0), dtype: o.disc || id % 13 === 0 ? 'percent' : null, dpct: o.disc || id % 13 === 0 ? 15 : null, created: `2026-0${1 + (id % 9)}-1${id % 9} 03:00:00` })
    stockRow.run(id, 1, stock)
    stockRow.run(id, 2, o.active === 0 || id % 3 === 0 ? 0 : 4)
    return id
  }
  const words = ['Glow', 'Rose', 'Matte', 'Serum', 'Cream', 'Robust']
  for (let i = 0; i < 90; i += 1) add(`${words[i % words.length]} ${words[(i * 5 + 3) % words.length]} Item ${Math.floor(i / 2)}`)
  add('Glow Serum Retired', { active: 0 })
  add('Glow Serum Retired Twin', { active: 0, barcode: '0123456789012' })
  add('Superglowx Balm')
  add('Mega Serum', { barcode: '8850005000001' }); add('Mega Serum', { barcode: '8850005000002' }); add('Mega Serum', { barcode: '8850005000003' }); add('Mega Serum', { barcode: '8850005000004', stock: 0 })
  const parent = add('Lumi Serum Parent'); add('Lumi Variant Different Name', { parent })
  add('Zero Bar One', { barcode: '00123456789012' }); add('Zero Bar Two', { barcode: '123456789012' })
  add('Plain Cleanser', { sku: 'XQ-ZEBRA-77', barcode: '4006381333931' })
  add(`${KH_SERUM} Calm`, { brand: 'Khmer Brand' }); add(`${KH_SERUM} Calm`, { brand: 'Khmer Brand', barcode: '8850005100002' }); add(`Khmer ${KH_SERUM} Mist`)
  add('Serum Exact', { brand: 'Zed Brand ' }); add('Serum', { brand: 'zed brand' }); add('Serum Prefix Lotion', { brand: 'ZED BRAND' })
  add('Glow Alpha Beta Gamma Delta Epsilon Theta Serum'); add('Glow Zeta Serum Short')
  add('Promoted Serum Booster', { disc: 1 })
  add('Upc Lipstick Serum', { barcode: '012345000065' })
  add('Glow Rose Serum Duo'); add('Glow Rose Serum Duo', { brand: 'Zed Brand' }); add('Cream Serum Pair', { brand: 'GlowCo' })
  for (let i = 0; i < 260; i += 1) add(`Bulk Pack ${i}${i % 3 === 0 ? ' Gleam' : ''}`, { brand: 'Brandx Co' })
  raw.exec("UPDATE products SET name_key = lower(trim(name)) WHERE COALESCE(name_key, '') = ''")
  raw.exec("UPDATE products SET brand_compact = lower(replace(trim(brand), ' ', '')) WHERE brand_compact IS NULL")
})
const ACTIVE = raw.prepare('SELECT COUNT(*) AS n FROM products WHERE is_active = 1').get().n
assert.ok(ACTIVE > 100, `fixture has ${ACTIVE} active products`)

const OLD = [
  { file: 'routes/portal.ts', from: 'const candidateRead = searchCandidateRead(filters, where)', to: 'const candidateRead = undefined' },
  { file: 'routes/portal.ts', from: 'const initialsCandidates = searchCandidateRead(initialsFilters, initialsWhere)', to: 'const initialsCandidates = undefined' },
  { file: 'routes/portal.ts', from: 'pastEndTotal: true,', to: '' },
]
const MUTANTS = {
  'a family keeps its non-matching rows (member rule = the search-free WHERE)': [{ file: 'routes/portal.ts', from: "familyMemberBaseWhereSql: candidateRead.memberWhere.join(' AND ')", to: "familyMemberBaseWhereSql: candidateRead.where.join(' AND ')" }],
  'the shared list joins its words by OR (union) instead of AND': [{ file: 'lib/searchMatch.ts', from: "wordExprs.join(' AND ')})` : wordExprs[0]\n  })\n  const joiner = mode === 'OR' ? ' OR ' : ' AND '\n  const sql = ", to: "wordExprs.join(' OR ')})` : wordExprs[0]\n  })\n  const joiner = mode === 'OR' ? ' OR ' : ' AND '\n  const sql = " }],
  'the shared list is every product (page and rail not restricted to the candidates)': [{ file: 'lib/productSearchQuery.ts', from: 'idsSql: `SELECT id, r FROM ${PRODUCT_SEARCH_SHARED_CANDIDATES}`', to: 'idsSql: `SELECT id, NULL AS r FROM products`' }],
  'the page rows admit a family member the list does not name (member term = 1 = 1)': [{ file: 'lib/productSearchQuery.ts', from: 'memberWhereSql: `p.id IN (SELECT id FROM ${PRODUCT_SEARCH_SHARED_CANDIDATES})`', to: 'memberWhereSql: `1 = 1`' }],
  'a cap is put back on the brand leaf (LIMIT 150): the leaf must not truncate its matches': [{ file: 'lib/searchMatch.ts', from: 'ON p.brand_compact = brand_hit.v WHERE ${productVisibilitySql}`', to: 'ON p.brand_compact = brand_hit.v WHERE ${productVisibilitySql} LIMIT 150`' }],
  'a cap is put back on the brand leaf, reordered (ORDER BY id DESC LIMIT 200)': [{ file: 'lib/searchMatch.ts', from: 'ON p.brand_compact = brand_hit.v WHERE ${productVisibilitySql}`', to: 'ON p.brand_compact = brand_hit.v WHERE ${productVisibilitySql} ORDER BY p.id DESC LIMIT 200`' }],
  'the rail inside the page statement counts one per letter': [{ file: 'lib/familyPagination.ts', from: "json_object('value', value, 'count', count)", to: "json_object('value', value, 'count', 1)" }],
  'an empty page is taken to carry an empty rail even under a letter filter': [{ file: 'routes/portal.ts', from: "&& !postFilterClauses.length && where.join(' AND ') === initialsWhere.join(' AND ')", to: '' }],
  'the rail in the page statement reads a list of its own (every product)': [{ file: 'routes/portal.ts', from: "FROM ${initialsCandidates ? `(${initialsCandidates.idsSql}) ${PRODUCT_SEARCH_CANDIDATE_ALIAS} CROSS JOIN", to: "FROM ${initialsCandidates ? `(SELECT id, NULL AS r FROM products) ${PRODUCT_SEARCH_CANDIDATE_ALIAS} CROSS JOIN" }],
  'the bm25 rank taken from a different full-text query': [{ file: 'lib/productSearchQuery.ts', from: '} AS r FROM products_fts WHERE products_fts MATCH @${prefix}ftsQuery', to: "} + 100.0 * (rowid % 2) AS r FROM products_fts WHERE products_fts MATCH @${prefix}ftsQuery" }],
  'the ranking loses the bm25 rank': [{ file: 'routes/portal.ts', from: 'matchRankSql: candidateRead ? candidateRead.matchRankSql : filters.matchRankSql', to: 'matchRankSql: candidateRead ? "0" : filters.matchRankSql' }],
  'the candidate ranking drops the stock and brand filters': [{ file: 'routes/portal.ts', from: "whereSql: candidateRead ? `WHERE ${candidateRead.where.join(' AND ')}` : whereSql", to: "whereSql: candidateRead ? 'WHERE p.is_active = 1' : whereSql" }],
  'the past-end flag ignored (the first family leaks as a page row)': [{ file: 'lib/familyPagination.ts', from: 'if (answeredPastEnd) rows = []', to: '' }],
  'the family total taken from the page instead of the ranking': [{ file: 'lib/familyPagination.ts', from: 'let total = Number(rows[0]?.__family_total) || 0', to: 'let total = rows.length' }],
  'the facet rail drops the stock, brand and active filters': [{ file: 'routes/portal.ts', from: "(initialsCandidates ? initialsCandidates.where : initialsWhere).join(' AND ')", to: "(initialsCandidates ? ['1 = 1'] : initialsWhere).join(' AND ')" }],
  'the facet rail forgets the search (every active product counted)': [{ file: 'routes/portal.ts', from: "(initialsCandidates ? initialsCandidates.where : initialsWhere).join(' AND ')", to: "(initialsCandidates ? initialsWhere.filter((term) => term.includes('is_active')) : initialsWhere).join(' AND ')" }],
}

const QUERIES = {
  serum: '?q=serum&page=1&pageSize=24',
  serum_p2_5: '?q=serum&page=2&pageSize=5',
  serum_p3_5: '?q=serum&page=3&pageSize=5',
  serum_last: '?q=serum&page=8&pageSize=5',
  serum_past_end: '?q=serum&page=99&pageSize=5',
  serum_last_plus_one: '?q=serum&page=9&pageSize=5',
  serum_far_page: '?q=serum&page=9999&pageSize=5',
  serum_max_page: '?q=serum&page=10000&pageSize=100',
  serum_past_end_name_desc: '?q=serum&page=99&pageSize=5&sort=name_desc',
  serum_past_end_brand: '?q=serum&brand=zed%20brand&page=9&pageSize=1',
  serum_past_end_stock_out: '?q=serum&stockState=out_of_stock&page=50&pageSize=5',
  khmer_past_end: `?q=${encodeURIComponent(KH_SERUM)}&page=99&pageSize=5`,
  glow_past_end: '?q=glow&page=500&pageSize=7',
  nothing_page_3: '?q=zzzqqqq&page=3&pageSize=20',
  serum_name_desc: '?q=serum&page=1&pageSize=10&sort=name_desc',
  serum_price_asc: '?q=serum&page=1&pageSize=10&sort=price_asc',
  serum_view_brand: '?q=serum&page=1&pageSize=10&view=brand&sort=featured',
  mega_family: '?q=mega&page=1&pageSize=20',
  mega_serum_two_words: '?q=mega%20serum&page=1&pageSize=20',
  mega_barcode_one_child: '?q=8850005000002&page=1&pageSize=20',
  lumi_parent_family: '?q=parent&page=1&pageSize=20',
  bar_bare: '?q=123456789012&page=1&pageSize=20',
  bar_zeros: '?q=0000123456789012&page=1&pageSize=20',
  bar_retired_twin: '?q=0123456789012&page=1&pageSize=20',
  code_only: '?q=333931&page=1&pageSize=20',
  trigram_only: '?q=lowx&page=1&pageSize=20',
  glow_prefix_and_trigram: '?q=glow&page=1&pageSize=12',
  glow_serum_two_words: '?q=glow%20serum&page=1&pageSize=20',
  khmer: `?q=${encodeURIComponent(KH_SERUM)}&page=1&pageSize=20`,
  khmer_brand: `?q=${encodeURIComponent(KH_SERUM)}&page=1&pageSize=20&brand=khmer%20brand`,
  brand_mixed_case: '?q=serum&brand=zed%20brand&page=1&pageSize=20',
  brand_list: '?q=serum&brand=glowco,other&page=1&pageSize=20',
  category: '?q=serum&category=face&page=1&pageSize=20',
  branch_one: '?q=serum&branchId=1&page=1&pageSize=20',
  branch_two_in_stock: '?q=serum&branchId=2&stockState=in_stock&page=1&pageSize=20',
  branches_both: '?q=serum&branchId=1,2&page=1&pageSize=20',
  stock_out: '?q=serum&stockState=out_of_stock&page=1&pageSize=20',
  stock_low: '?q=serum&stockState=low_stock&page=1&pageSize=20',
  initial_z: '?q=serum&initial=Z&page=1&pageSize=20',
  promo: '?q=serum&promo=promoted&page=1&pageSize=20',
  product_id: '?q=serum&productId=1003&page=1&pageSize=20',
  nothing: '?q=zzzqqqq&page=1&pageSize=20',
  typo_fuzzy: '?q=serim&page=1&pageSize=20',
  hybrid_word_and_code: '?q=lumi%2012&page=1&pageSize=20',
  short_word: '?q=gl&page=1&pageSize=20',
  browse: '?page=1&pageSize=20',
  browse_brand: '?brand=glowco&page=1&pageSize=20',
  comma_groups: '?q=serum,glow&page=1&pageSize=20',
  comma_groups_three: '?q=serum,glow,rose&page=1&pageSize=20',
  comma_group_and_brand: '?q=serum,cream&brand=glowco&page=1&pageSize=20',
  comma_group_one_empty_hit: '?q=serum,zzzqqqq&page=1&pageSize=20',
  view_category: '?q=serum&view=category&page=1&pageSize=10',
  view_category_price_desc: '?q=glow&view=category&sort=price_desc&page=1&pageSize=10',
  view_all_name_asc: '?q=serum&view=all&sort=name_asc&page=1&pageSize=10',
  sort_price_desc: '?q=serum&sort=price_desc&page=1&pageSize=10',
  sort_price_desc_p2: '?q=serum&sort=price_desc&page=2&pageSize=7',
  sort_name_asc_explicit: '?q=serum&sort=name_asc&page=2&pageSize=7',
  page_size_100: '?q=glow&page=1&pageSize=100',
  page_size_100_p2: '?q=glow&page=2&pageSize=100',
  page_size_1: '?q=serum&page=3&pageSize=1',
  upc_e_eight_digits: '?q=01234565&page=1&pageSize=20',
}
const MIN_PAST_END_PER_SETTING = 8 // the one run of three settings asked for 24 past-end pages of a non-empty search
const NO_CANDIDATE_FORM =new Set(['browse', 'browse_brand'])

// Searches of two or more words (and a short word): no id source reproduces their predicate, so the route computes the matching ids once per statement (__search_cand) and the page ranking, the
// page rows and the facet rail read that list. Each base is sent across the sorts, views, stock settings, filters and pages below (the last and the one past it are added from the old form's total).
const MULTI_BASES = {
  two: 'glow serum', three: 'glow rose item', three_exact: 'glow rose serum', four: 'glow rose item 1', four_exact: 'glow rose serum duo', comma: 'glow serum,rose duo', comma_words: 'serum,glow rose', khmer: `${KH_SERUM} calm`,
  digits: 'item 12', barcode_among: 'serum 8850005000002', nothing: 'serum zzzqqqq', repeated: 'serum serum', brand_over_200: 'brandx gleam', brand_over_200_flipped: 'gleam brandx', short: 'gl ro',
  brand_two_words: 'brandx pack', code_and_word: 'plain zebra',
}
const MULTI_SUFFIXES = {
  p1: '&page=1&pageSize=24', p2: '&page=2&pageSize=5', p3: '&page=3&pageSize=5', past: '&page=99&pageSize=5', far: '&page=9999&pageSize=5',
  name_desc: '&page=1&pageSize=10&sort=name_desc', price_asc: '&page=1&pageSize=10&sort=price_asc', price_desc: '&page=1&pageSize=10&sort=price_desc',
  view_brand: '&view=brand&sort=featured&page=1&pageSize=10', view_category: '&view=category&page=1&pageSize=10', view_all: '&view=all&sort=name_asc&page=1&pageSize=10',
  stock_out: '&stockState=out_of_stock&page=1&pageSize=10', branch_two: '&branchId=2&stockState=in_stock&page=1&pageSize=10', initial_z: '&initial=Z&page=1&pageSize=10', initial_q: '&initial=Q&page=1&pageSize=10', promo: '&promo=promoted&page=1&pageSize=10', brand_filter: '&brand=glowco&page=1&pageSize=10',
}
for (const [base, text] of Object.entries(MULTI_BASES)) {
  for (const [suffix, qs] of Object.entries(MULTI_SUFFIXES)) QUERIES[`multi_${base}_${suffix}`] = `?q=${encodeURIComponent(text)}${qs}`
  QUERIES[`multi_${base}_size5`] = `?q=${encodeURIComponent(text)}&page=1&pageSize=5`
}
const lastPageQueries = (probe) => {
  const out = {}
  for (const base of Object.keys(MULTI_BASES)) {
    const pages = probe[`default/multi_${base}_size5`].body.totalPages || 1
    const text = encodeURIComponent(MULTI_BASES[base])
    out[`multi_${base}_last`] = `?q=${text}&page=${pages}&pageSize=5`
    out[`multi_${base}_last_plus_one`] = `?q=${text}&page=${pages + 1}&pageSize=5`
  }
  return out
}

const SETTINGS = {
  default: [],
  hide_out_of_stock: [['customer_portal_show_out_of_stock_products', '0']],
  stock_status_off: [['customer_portal_show_stock_status', '0']],
}

async function runAll(patches, queries = QUERIES, settings = SETTINGS) {
  const out = {}
  for (const [settingName, rows] of Object.entries(settings)) {
    raw.exec("DELETE FROM settings WHERE key LIKE 'customer_portal_%'")
    for (const [key, value] of rows) raw.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, value)
    const log = []
    const route = world.loadPortal({ patches, log })
    for (const [name, qs] of Object.entries(queries)) {
      log.length = 0
      const res = await world.get(route, `/catalog/products/search${qs}`)
      out[`${settingName}/${name}`] = { status: res.status, body: res.body, candidateForm: log.some((sql) => sql.includes('page_candidates') && sql.includes('__cand')), railOnCandidates: log.some((sql) => sql.includes('GROUP BY value') && sql.includes('__cand')), counted: log.some((sql) => sql.includes('SELECT COUNT(*) AS count FROM families')), sentinel: log.some((sql) => sql.includes('__past_end')), sharedPage: log.some((sql) => sql.includes('page_candidates') && sql.includes('__search_cand')), sharedRail: log.some((sql) => sql.includes('GROUP BY value') && sql.includes('__search_cand') && !sql.includes('page_candidates')), railInPage: log.some((sql) => sql.includes('page_rail')) }
    }
  }
  raw.exec("DELETE FROM settings WHERE key LIKE 'customer_portal_%'")
  return out
}

function pastEndViolations(set) {
  return Object.keys(set).filter((key) => set[key].body.items.length === 0 && set[key].body.total > 0 && (set[key].counted || !set[key].sentinel))
}

function differences(base, other) {
  const bad = []
  for (const key of Object.keys(other)) {
    try { assert.deepStrictEqual(other[key].body, base[key].body); assert.equal(other[key].status, base[key].status) } catch { bad.push(key) }
  }
  return bad
}

async function addLastPageQueries() {
  const probeQueries = Object.fromEntries(Object.keys(MULTI_BASES).map((base) => [`multi_${base}_size5`, QUERIES[`multi_${base}_size5`]]))
  Object.assign(QUERIES, lastPageQueries(await runAll(OLD, probeQueries, { default: [] })))
}

// One portal setting: every query answered by the old form and by the candidate form, deep-equal, with the checks that the fixture and the candidate form do what the names say.
async function differentialPart(settingName) {
  await addLastPageQueries()
  const settings = { [settingName]: SETTINGS[settingName] }
  const before = await runAll(OLD, QUERIES, settings)
  const after = await runAll([], QUERIES, settings)
  const body = (set, key) => set[key].body

  // sanity: the fixture exercises what the names say
  assert.ok(Object.values(before).every((r) => r.status === 200), 'every query answers 200')
  assert.ok(Object.values(before).every((r) => !r.candidateForm && !r.railOnCandidates), 'the old form never runs the candidate statements')
  if (settingName === 'default') defaultSanity(before)
  else {
    const unfiltered = await runAll(OLD, { serum: QUERIES.serum, stock_out: QUERIES.stock_out }, { default: [] })
    if (settingName === 'hide_out_of_stock') assert.ok(body(before, 'hide_out_of_stock/serum').total < body(unfiltered, 'default/serum').total, 'the out-of-stock setting changes the result (the filters are exercised)')
    if (settingName === 'stock_status_off') assert.ok(body(before, 'stock_status_off/stock_out').total !== body(unfiltered, 'default/stock_out').total, 'the stock-status switch changes what stockState does (the setting is exercised)')
  }
  checkDifferential(before, after, settingName)
  return Object.keys(before).length
}

function defaultSanity(before) {
  const body = (set, key) => set[key].body
  for (const key of ['serum', 'mega_family', 'mega_serum_two_words', 'lumi_parent_family', 'bar_bare', 'bar_zeros', 'code_only', 'trigram_only', 'glow_prefix_and_trigram', 'khmer', 'brand_mixed_case', 'branch_one',
    'comma_groups', 'comma_groups_three', 'comma_group_and_brand', 'view_category', 'view_category_price_desc', 'view_all_name_asc', 'sort_price_desc', 'sort_price_desc_p2', 'sort_name_asc_explicit', 'page_size_100', 'page_size_1', 'upc_e_eight_digits']) {
    assert.ok(body(before, `default/${key}`).total > 0, `${key}: the fixture finds something (else the comparison proves nothing)`)
  }
  assert.ok(body(before, 'default/serum_p2_5').items.length > 0 && body(before, 'default/serum_last').items.length > 0 && body(before, 'default/serum_past_end').items.length === 0, 'paging reaches a middle page, a last page and past the end')
  assert.ok(body(before, 'default/serum').initials.length > 2, 'the rail has several letters')
  assert.equal(body(before, 'default/lumi_parent_family').items.some((r) => r.name === 'Lumi Variant Different Name'), false, 'the old form leaves a family\'s non-matching child out')
  assert.equal(body(before, 'default/mega_barcode_one_child').items.length, 1, 'a barcode scan returns the one row that carries it, not the family')
  assert.ok(body(before, 'default/brand_mixed_case').total > 0 && body(before, 'default/brand_mixed_case').total < body(before, 'default/serum').total, 'a brand spelled three ways filters as one')
  assert.ok(body(before, 'default/comma_group_one_empty_hit').total === 0 && body(before, 'default/comma_groups').total > body(before, 'default/comma_groups_three').total, 'comma groups AND together: an empty group empties the answer, a third group narrows it')
  assert.ok(body(before, 'default/page_size_100').items.length > 24 && body(before, 'default/page_size_100').items.length <= 100, 'a 100-row page returns more than the default page')
  assert.notDeepEqual(body(before, 'default/sort_price_desc').items.map((r) => r.id), body(before, 'default/serum').items.slice(0, 10).map((r) => r.id), 'price_desc orders differently from the default sort')
  assert.deepEqual(body(before, 'default/upc_e_eight_digits').items.map((r) => r.name), ['Upc Lipstick Serum'], 'a UPC-E scan returns the one row stored as its UPC-A')
  assert.ok(body(before, 'default/typo_fuzzy').total > 0&& body(before, 'default/nothing').total === 0, 'the fuzzy fallback finds the typo; nothing finds nothing')
}

function checkDifferential(before, after, settingName) {
  const body = (set, key) => set[key].body

  // 1. the differential
  const bad = differences(before, after)
  assert.deepEqual(bad, [], `the candidate form answers differently for: ${bad.join(', ')}`)

  // 2. positive control: the candidate form ran where it should and nowhere else
  for (const name of Object.keys(QUERIES)) {
    const r = after[`${settingName}/${name}`]
    const typed = !NO_CANDIDATE_FORM.has(name) && name !== 'nothing' && name !== 'typo_fuzzy'
    if (typed) assert.ok(r.candidateForm && r.railOnCandidates, `${settingName}/${name} runs the candidate form (page and rail)`)
    if (NO_CANDIDATE_FORM.has(name)) assert.ok(!r.candidateForm && !r.railOnCandidates, `${settingName}/${name} keeps the form it always ran`)
  }

  const multiTotals = Object.fromEntries(Object.keys(MULTI_BASES).map((base) => [base, body(before, `${settingName}/multi_${base}_size5`).total]))
  console.log('multi-word totals (families):', JSON.stringify(multiTotals))
  const multiKeys = Object.keys(after).filter((key) => key.includes('/multi_'))
  assert.ok(multiKeys.every((key) => after[key].sharedPage && !before[key].sharedPage), 'every multi-word request ran the shared list on the page and the old form never did')
  assert.ok(multiKeys.every((key) => after[key].railInPage && !before[key].railInPage), 'the rail rode inside the page statement for every multi-word request')
  const railOwnStatement = multiKeys.filter((key) => after[key].sharedRail)
  assert.ok(railOwnStatement.length > 0 && railOwnStatement.every((key) => after[key].body.items.length === 0 && /_initial_|_promo/.test(key)), `the rail only runs on its own for an empty page under a letter or promo filter: ${railOwnStatement.join(', ')}`)
  assert.ok(multiKeys.filter((key) => !/_initial_|_promo/.test(key)).every((key) => !after[key].sharedRail), 'no multi-word request without a letter or promo filter ran a separate rail statement')
  assert.ok(multiKeys.some((key) => /_initial_q/.test(key) && after[key].body.items.length === 0 && after[key].body.initials.length > 0), 'the fixture has an empty page under a letter whose rail is not empty (the rail must still be read)')
  console.log('multi-word keys on the shared form:', multiKeys.filter((key) => after[key].sharedPage).length, 'of', multiKeys.length)

  const pastEndKeys = Object.keys(after).filter((key) => after[key].body.items.length === 0 && after[key].body.total > 0)
  assert.ok(pastEndKeys.length >= MIN_PAST_END_PER_SETTING, `the control saw ${pastEndKeys.length} past-end pages of a non-empty search`)
  assert.deepEqual(pastEndViolations(after), [], 'every past-end page was answered by the ranking statement alone (no COUNT)')
  assert.ok(pastEndKeys.every((key) => before[key].counted), 'the old form ran the COUNT walk on every past-end page')
  if (settingName === 'default') assert.ok(body(after, 'default/serum_max_page').items.length === 0 && body(after, 'default/serum_max_page').total === body(after, 'default/serum').total, 'the largest page number the route accepts answers like any past-end page')
}

// 3. mutants (the default setting, and for the multi-word matrix the first, a middle, the last and the past-the-end pages, a sort, a view, a stock filter and the rail letter)
async function mutantPart(labels) {
  await addLastPageQueries()
  const KEEP =['_p1', '_p2', '_last', '_last_plus_one', '_past', '_name_desc', '_view_category', '_stock_out', '_initial_z', '_initial_q', '_promo']
  const mutantQueries = Object.fromEntries(Object.entries(QUERIES).filter(([name]) => !name.startsWith('multi_') || KEEP.some((suffix) => name.endsWith(suffix))))
  const before = await runAll(OLD, mutantQueries, { default: [] })
  const survivors = []
  for (const label of labels) {
    const patches = MUTANTS[label]
    let red = false, note = ''
    try {
      const mutated = await runAll(patches, mutantQueries, { default: [] })
      const diff = differences(before, mutated)
      red = diff.length > 0
      note = `${diff.length} bodies differ`
    } catch (error) { red = !/^mutant anchor/.test(String(error && error.message)); note = `throws: ${String(error && error.message).slice(0, 60)}` }
    if (!red) survivors.push(label)
    console.log(`${red ? 'RED  ' : 'GREEN'} mutant: ${label} (${note})`)
  }
  assert.deepEqual(survivors, [], `mutants that no comparison caught: ${survivors.join('; ')}`)
  return labels.length
}

const SETTING_PARTS = { default: 'default', 'hide-out-of-stock': 'hide_out_of_stock', 'stock-status-off': 'stock_status_off' }
const MUTANT_PART_COUNT = 4
const mutantSlice = (n) => Object.keys(MUTANTS).filter((_, index) => index % MUTANT_PART_COUNT === n - 1)
const PARTS = [...Object.keys(SETTING_PARTS), ...Array.from({ length: MUTANT_PART_COUNT }, (_, index) => `mutants-${index + 1}`)]

/** Runs one part and prints its counts as the last line: "portal search candidates part <name>: <bodies> bodies equal, <mutants> mutants caught". */
async function runPart(name) {
  assert.ok(PARTS.includes(name), `unknown part ${name}`)
  const started = Date.now()
  let bodies = 0, mutants = 0
  if (SETTING_PARTS[name]) bodies = await differentialPart(SETTING_PARTS[name])
  else mutants = await mutantPart(mutantSlice(Number(name.slice('mutants-'.length))))
  console.log(`portal search candidates part ${name}: ${bodies} bodies equal, ${mutants} mutants caught (${Math.round((Date.now() - started) / 1000)} s)`)
}

function main(name) {
  runPart(name).catch((error) => { console.error(error && error.stack || error); process.exit(1) })
}

module.exports = { main, PARTS, SETTING_PARTS, SETTINGS, MUTANTS, QUERIES, mutantSlice }
