'use strict'
// The brand, short-word and partial-word leaves of the search predicate (lib/searchMatch.ts) used to end in LIMIT 200 / 500 / 200 with no ORDER BY: each stopped at an arbitrary handful of products, so a
// storefront or staff search whose leaf matched more than the cap returned a truncated list with a wrong total and wrong letter-rail counts. This test proves, on real SQLite with every migration applied
// and the REAL routes/portal.ts, that the leaves are now EXACT: the answer equals the UNCAPPED predicate, not today's response.
//   ORACLE  the route with the brand leaf replaced by its old text minus the cap (`p.id IN (SELECT id FROM products p WHERE <visible> AND <brand_compact LIKE>)`, a scan of every product);
//           for the first page of every text also without a candidate list (PREDICATE: every term tested on every product, slow);
//           the short-word and partial-word leaves never had another meaning than their text, so their oracle is that text with the cap removed, which is the new source (checked leaf by leaf below
//           against hand-written SQL that does not use the builders).
//   TODAY   the route with the three caps put back (the form production runs now).
// For every query below the new body (items, order, total, totalPages, initials) must deep-equal the oracle's (0 differences); where today's body differs, today must have returned FEWER families.
// Mutants: a cap put back on each leaf, the brand leaf matching a secondary brand, the brand leaf matching case or space variants differently from the predicate: each must turn a comparison red.
// Run (from cloudflare/): node scripts/test-search-leaves-exact-pure.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { openPortalWorld } = require('./harness/portal-world.cjs')

const world = openPortalWorld()
const { raw } = world
const compact = (value) => world.searchMatch.compactSearchText(value)
const KHMER = String.fromCodePoint(0x179f, 0x17c1, 0x179a, 0x17c9, 0x17bc, 0x1798)

const LEAVES = ['brand', 'short', 'partial']
const BRAND_FAMILIES = 650
const SHORT_FAMILIES = 700
const PARTIAL_FAMILIES = 650

world.seedStockFixture(() => {
  raw.exec("INSERT INTO branches (id, name, is_active, is_default) VALUES (1, 'Main', 1, 1)")
  const insert = raw.prepare(`INSERT INTO products (id, name, sku, barcode, brand, brands, brand_compact, category, unit, stock_quantity, low_stock_threshold, out_of_stock_threshold, is_active, name_normalized,
    selling_price_usd, created_at)
    VALUES (@id, @name, @sku, @barcode, @brand, @brands, @brandCompact, @category, 'pcs', @stock, 5, 0, @active, @norm, @price, @created)`)
  const stockRow = raw.prepare('INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (?, 1, ?)')
  let nextId = 1000
  const add = (name, o = {}) => {
    const id = nextId++
    const brand = o.brand ?? 'Plainco'
    const stock = o.active === 0 ? 0 : o.stock ?? (id % 7 === 0 ? 0 : 20)
    insert.run({ id, name, sku: `SKU-${id}`, barcode: `88100${String(id).padStart(7, '0')}`, brand, brands: o.brands ?? null, brandCompact: o.brandCompact === undefined ? compact(brand) : o.brandCompact,
      category: o.category ?? (id % 2 ? 'Face' : 'Lip'), stock, active: o.active ?? 1, norm: world.searchMatch.normalizeSearchText(name), price: 5 + (id % 11), created: `2026-0${1 + (id % 9)}-1${id % 9} 03:00:00` })
    stockRow.run(id, stock)
    return id
  }
  for (let i = 0; i < BRAND_FAMILIES; i += 1) add(`Bright Item ${i}`, { brand: 'Bigbrand Co' })
  for (let i = 0; i < 12; i += 1) add(`Padded Item ${i}`, { brand: 'BIGBRAND CO ' })
  for (let i = 0; i < 12; i += 1) add(`Spaced Item ${i}`, { brand: ' bigbrand  co' })
  for (let i = 0; i < 3; i += 1) add(`Retired Item ${i}`, { brand: 'Bigbrand Co', active: 0 })
  for (let i = 0; i < 4; i += 1) add(`Legacy Upper Item ${i}`, { brand: 'Legacy Upper', brandCompact: 'BIGBRANDCO' })
  for (let i = 0; i < 4; i += 1) add(`Legacy Space Item ${i}`, { brand: 'Legacy Space', brandCompact: 'big brand co' })
  for (let i = 0; i < 5; i += 1) add(`Secondary Item ${i}`, { brand: 'Otherco', brands: 'Otherco||Bigbrand Co' })
  for (let i = 0; i < 10; i += 1) add(`Elf Item ${i}`, { brand: 'e.l.f.' })
  for (let i = 0; i < 40; i += 1) add(`Plain Item ${i}`, { brand: 'Smallbrand' })
  for (let i = 0; i < 6; i += 1) add(`${KHMER} Item ${i}`, { brand: `${KHMER} Brand` })
  for (let i = 0; i < SHORT_FAMILIES; i += 1) add(`Gel Mini ${i} 50ml`, { brand: 'Gelco' })
  for (let i = 0; i < PARTIAL_FAMILIES; i += 1) add(`Alpha Beta Gamma Pack ${i}`, { brand: 'Partco' })
  raw.exec("UPDATE products SET name_key = lower(trim(name)) WHERE COALESCE(name_key, '') = ''")
})

function sourceText(file) { return fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8').replace(/\r\n/g, '\n') }
const brandLeafReturn = sourceText('lib/searchMatch.ts').match(/  return `WITH RECURSIVE brand_walk[\s\S]*?productVisibilitySql\}`\n/)[0]
const FILE = 'lib/searchMatch.ts'
const BRAND_AS_PREDICATE = [
  { file: FILE, from: "compactHaystackSql('v', true)", to: "compactHaystackSql('p.brand_compact', true)" },
  { file: FILE, from: brandLeafReturn, to: '  return `SELECT id FROM products p WHERE ${productVisibilitySql} AND (${match})__CAP__`\n' },
]
const withBrandCap = (cap) => BRAND_AS_PREDICATE.map((patch, index) => (index === 1 ? { ...patch, to: patch.to.replace('__CAP__', cap) } : patch))
// The bare row test of the catalogue pass has no cap to put back: a capped leaf goes in as the whole term.
const QUERY_FILE = 'lib/productSearchQuery.ts'
const CAPPED_TERM = (name) => ({ file: QUERY_FILE, from: `${name}(null)`, to: `${name}(visibleProducts)` })
const ORACLE = withBrandCap('')
const PREDICATE = [...ORACLE, { file: QUERY_FILE, from: 'candidates: titleOnly ? undefined', to: 'candidates: true ? undefined' }]
const SHORT_CAP = { file: FILE, from: 'AND (${combined}))`', to: 'AND (${combined}) LIMIT 500)`' }
const PARTIAL_CAP = { file: FILE, from: 'WHERE ${productVisibilitySql} AND ${test})`', to: 'WHERE ${productVisibilitySql} AND ${test} LIMIT 200)`' }
const TODAY_BY_LEAF = { brand: withBrandCap(' LIMIT 200'), short: [SHORT_CAP, CAPPED_TERM('shortWordTest')], partial: [PARTIAL_CAP, CAPPED_TERM('partialWordTest')] }
const TODAY = LEAVES.flatMap((leaf) => TODAY_BY_LEAF[leaf])

const ALL_MUTANTS = {
  'a cap is put back on the brand leaf (LIMIT 200)': [{ file: FILE, from: 'ON p.brand_compact = brand_hit.v WHERE ${productVisibilitySql}`', to: 'ON p.brand_compact = brand_hit.v WHERE ${productVisibilitySql} LIMIT 200`' }],
  'a cap is put back on the short-word leaf (LIMIT 500)': TODAY_BY_LEAF.short,
  'a cap is put back on the partial-word leaf (LIMIT 200)': TODAY_BY_LEAF.partial,
  'the brand leaf also matches a secondary brand (the brands column)': [
    { file: FILE, from: 'ON p.brand_compact = brand_hit.v WHERE ${productVisibilitySql}`', to: "ON p.brand_compact = brand_hit.v WHERE ${productVisibilitySql} UNION SELECT p.id FROM products p WHERE ${match.replace(/\\bv\\b/g, 'p.brands')}`" },
  ],
  'the brand leaf misses a brand_compact stored in upper case (case variant read differently)': [{ file: FILE, from: 'WHERE v IS NOT NULL AND (${match}))', to: 'WHERE v IS NOT NULL AND v = lower(v) AND (${match}))' }],
  'the brand leaf strips spaces from a stored brand_compact (space variant read differently)': [{ file: FILE, from: "compactHaystackSql('v', true)", to: "\"REPLACE(lower(COALESCE(v, '')), ' ', '')\"" }],
}

const MUTANTS = Object.fromEntries(Object.entries(ALL_MUTANTS).filter(([label]) => LEAVES.includes(label.includes('short-word') ? 'short' : label.includes('partial-word') ? 'partial' : 'brand')))

const ALL_BASES = {
  brand_two: 'bigbrand item', brand_two_flipped: 'item bigbrand', brand_spaced_words: 'big brand item', brand_three: 'bigbrand bright item', brand_mixed_digits: 'bigbrand 12',
  brand_none: 'bigbrand zzzqqqq', brand_group_pair: 'bigbrand item,smallbrand item', brand_dotted: 'elf item', brand_khmer: `${KHMER} item`, brand_punctuation: 'bigbrand. item!', brand_wildcards: 'bigbrand 100% item_',
  brand_secondary_only: 'otherco bigbrand',
  short_one: 'ml', short_two: 'gel ml', short_group: 'ml,pack', short_letters: 'gl ml', short_none: 'qz',
  partial_four: 'alpha beta gamma zzzq', partial_five: 'alpha beta gamma delta epsilon', partial_group: 'alpha beta gamma zzzq,gel ml',
}
const LEAF_OF_BASE = (name) => (name.startsWith('brand_') ? 'brand' : name.startsWith('short_') ? 'short' : name.startsWith('partial_') ? 'partial' : '')
const BASES = Object.fromEntries(Object.entries(ALL_BASES).filter(([name]) => LEAVES.includes(LEAF_OF_BASE(name))))
const SUFFIXES = {
  p1: '&page=1&pageSize=24', p2: '&page=2&pageSize=100', mid: '&page=5&pageSize=24', last: '&page=7&pageSize=100', past: '&page=99&pageSize=100', name_desc: '&page=1&pageSize=50&sort=name_desc',
  price_asc: '&page=1&pageSize=50&sort=price_asc', view_brand: '&view=brand&sort=featured&page=1&pageSize=50', initial_b: '&initial=B&page=1&pageSize=50', stock_out: '&stockState=out_of_stock&page=1&pageSize=50',
  brand_filter: '&brand=bigbrand%20co&page=1&pageSize=50', category: '&category=face&page=1&pageSize=50',
}
const QUERIES = {}
for (const [base, text] of Object.entries(BASES)) for (const [suffix, qs] of Object.entries(SUFFIXES)) QUERIES[`${base}_${suffix}`] = `?q=${encodeURIComponent(text)}${qs}`
async function runAll(patches, queries) {
  const out = {}
  const route = world.loadPortal({ patches })
  for (const [name, qs] of Object.entries(queries)) {
    const res = await world.get(route, `/catalog/products/search${qs}`)
    out[name] = { status: res.status, body: res.body }
  }
  return out
}
function differences(base, other) {
  return Object.keys(other).filter((key) => {
    try { assert.deepStrictEqual(other[key].body, base[key].body); assert.equal(other[key].status, base[key].status); return false } catch { return true }
  })
}

// Leaf by leaf, against hand-written SQL that does not use the builders: the new leaves select exactly the products the uncapped predicate selects, and each is well over its old cap.
function leafChecks() {
  const ids = (sql, params = {}) => raw.prepare(sql).all(params).map((row) => row.id).sort((a, b) => a - b)
  const visible = 'p.is_active = 1'
  const brandParams = {}
  const brandLeaf = world.searchMatch.buildCompactBrandMatchClause([['bigbrand']], 'AND', brandParams, 'bl', visible)
  const brandNew = ids(`SELECT p.id FROM products p WHERE ${brandLeaf}`, brandParams)
  const brandTruth = ids("SELECT p.id FROM products p WHERE p.is_active = 1 AND lower(COALESCE(p.brand_compact, '')) LIKE '%bigbrand%'")
  assert.deepEqual(brandNew, brandTruth)
  assert.ok(brandTruth.length > 600, `the brand leaf matches ${brandTruth.length} products, over its old cap of 200`)
  assert.equal(brandNew.includes(Number(raw.prepare("SELECT id FROM products WHERE name = 'Secondary Item 0'").get().id)), false, 'a secondary brand (the brands column) is not matched: the leaf reads the main brand only')
  assert.ok(brandNew.includes(Number(raw.prepare("SELECT id FROM products WHERE name = 'Legacy Upper Item 0'").get().id)), 'a brand_compact stored in upper case is matched like the predicate matches it (lower())')
  assert.equal(brandNew.includes(Number(raw.prepare("SELECT id FROM products WHERE name = 'Legacy Space Item 0'").get().id)), false, 'a brand_compact stored with spaces is not matched (the predicate has no space strip)')
  const noBrand = {}
  const noBrandLeaf = world.searchMatch.buildCompactBrandMatchClause([['zzzqqqq']], 'AND', noBrand, 'nb', visible)
  assert.deepEqual(ids(`SELECT p.id FROM products p WHERE ${noBrandLeaf}`, noBrand), [], 'a word no brand holds selects nothing')

  const counts = { brand: brandTruth.length }
  if (LEAVES.includes('short')) {
    const shortParams = {}
    const shortLeaf = world.searchMatch.buildShortWordFallbackClause([['ml']], 'AND', ['p.name_normalized'], shortParams, 'sw', true, visible)
    const shortNew = ids(`SELECT p.id FROM products p WHERE ${shortLeaf}`, shortParams)
    const shortTruth = ids("SELECT p.id FROM products p WHERE p.is_active = 1 AND p.name_normalized LIKE '%ml%'")
    assert.deepEqual(shortNew, shortTruth)
    assert.ok(shortTruth.length > 600, `the short-word leaf matches ${shortTruth.length} products, over its old cap of 500`)
    counts.short = shortTruth.length
  }
  if (LEAVES.includes('partial')) {
    const partialParams = {}
    const partialLeaf = world.searchMatch.buildPartialWordMatchClause([['alpha', 'beta', 'gamma', 'zzzq']], 'AND', ['p.name_normalized'], partialParams, 'pw', 4, true, visible)
    const partialNew = ids(`SELECT p.id FROM products p WHERE ${partialLeaf}`, partialParams)
    const hit = (word) => `(CASE WHEN p.name_normalized LIKE '%${word}%' THEN 1 ELSE 0 END)`
    const partialTruth = ids(`SELECT p.id FROM products p WHERE p.is_active = 1 AND (${['alpha', 'beta', 'gamma', 'zzzq'].map(hit).join(' + ')}) >= 3`)
    assert.deepEqual(partialNew, partialTruth)
    assert.ok(partialTruth.length > 600, `the partial-word leaf matches ${partialTruth.length} products, over its old cap of 200`)
    counts.partial = partialTruth.length
  }
  return counts
}

// Every parameter stays a bound value: no typed word appears in any leaf's text.
function securityChecks() {
  const hostile = "x'); DROP TABLE products; --"
  const params = {}
  const leaves = [
    world.searchMatch.buildCompactBrandMatchClause([[hostile, 'bigbrand']], 'AND', params, 'sec', 'p.is_active = 1'),
    world.searchMatch.buildShortWordFallbackClause([[hostile.slice(0, 2)]], 'AND', ['p.name_normalized'], params, 'sec_s', true, 'p.is_active = 1'),
    world.searchMatch.buildPartialWordMatchClause([[hostile, 'a1', 'b2', 'c3']], 'AND', ['p.name_normalized'], params, 'sec_p', 4, true, 'p.is_active = 1'),
  ]
  for (const sql of leaves) assert.ok(!sql.includes('DROP') && !sql.includes('bigbrand') && !sql.includes(hostile), 'no typed word is part of the SQL text')
  assert.ok(Object.keys(params).length >= 6 && leaves.every((sql) => /@sec/.test(sql)), 'every word is a named parameter')
  return Object.keys(params).length
}

async function main() {
  const started = Date.now()
  const counts = leafChecks()
  const bound = securityChecks()
  console.log('leaf matches (old caps 200 / 500 / 200):', JSON.stringify(counts), '| bound parameters in the security sample:', bound)

  const oracle = await runAll(ORACLE, QUERIES)
  const fresh = await runAll([], QUERIES)
  const today = await runAll(TODAY, QUERIES)
  assert.ok(Object.values(oracle).every((r) => r.status === 200), 'every query answers 200')
  assert.equal(Object.values(oracle).filter((r) => r.body.total > 0).length > 100, true, 'the fixture finds something for most queries')

  const wrong = differences(oracle, fresh)
  assert.deepEqual(wrong, [], `the new leaves answer differently from the uncapped predicate for: ${wrong.join(', ')}`)

  const firstPages = Object.fromEntries(Object.entries(QUERIES).filter(([name]) => name.endsWith('_p1')))
  assert.deepEqual(differences(await runAll(PREDICATE, firstPages), Object.fromEntries(Object.keys(firstPages).map((name) => [name, fresh[name]]))), [], 'the candidate list answers differently from the predicate')

  // The short-word and partial-word leaves have no other meaning than their text, so the body oracle above is the new source itself: pin their totals to hand-written SQL too.
  const families = (where) => raw.prepare(`SELECT COUNT(DISTINCT name_key) AS n FROM products WHERE is_active = 1 AND ${where}`).get().n
  if (LEAVES.includes('short')) assert.equal(fresh.short_one_p1.body.total, families("name_normalized LIKE '%ml%'"), 'a short word reports every family that holds it')
  if (LEAVES.includes('partial')) assert.equal(fresh.partial_four_p1.body.total, families("((name_normalized LIKE '%alpha%') + (name_normalized LIKE '%beta%') + (name_normalized LIKE '%gamma%') + (name_normalized LIKE '%zzzq%')) >= 3"), 'a partial-word query reports every family that matches 3 of its 4 words')

  const changed = Object.keys(fresh).filter((key) => differences({ [key]: today[key] }, { [key]: fresh[key] }).length)
  const unchanged = Object.keys(fresh).length - changed.length
  const railSum = (body) => (body.initials || []).reduce((sum, row) => sum + Number(row.count), 0)
  const returnedFewer = (older, newer) => newer.total >= older.total && railSum(newer) >= railSum(older) && (newer.total > older.total || railSum(newer) > railSum(older))
  for (const key of changed) assert.ok(returnedFewer(today[key].body, fresh[key].body), `${key}: a changed answer is one where today returned fewer families or a smaller rail (${today[key].body.total}/${railSum(today[key].body)} -> ${fresh[key].body.total}/${railSum(fresh[key].body)})`)
  for (const leaf of LEAVES) {
    const own = Object.keys(QUERIES).filter((key) => LEAF_OF_BASE(key) === leaf && key.endsWith('_p1'))
    const capped = await runAll(TODAY_BY_LEAF[leaf], Object.fromEntries(own.map((key) => [key, QUERIES[key]])))
    const moved = own.filter((key) => differences({ [key]: capped[key] }, { [key]: fresh[key] }).length)
    assert.ok(moved.length > 0, `the ${leaf} cap really truncated some query (positive control)`)
    for (const key of moved) assert.ok(returnedFewer(capped[key].body, fresh[key].body), `${key}: today returned fewer`)
    console.log(`${leaf} leaf: ${moved.length} of ${own.length} first-page queries returned fewer families under the old cap`)
  }
  console.log(`queries: ${Object.keys(fresh).length}; equal to the uncapped oracle: ${Object.keys(fresh).length - wrong.length}; differ from today's body: ${changed.length} (every one: today returned fewer); same as today: ${unchanged}`)

  const sums = Object.keys(fresh).filter((key) => key.endsWith('_p2') || key.endsWith('_p1'))
  for (const key of sums) {
    const { body } = fresh[key]
    if (body.total > 0 && Array.isArray(body.initials) && !/_initial_|_stock_out|_category|_brand_filter/.test(key)) assert.ok(body.initials.reduce((sum, row) => sum + Number(row.count), 0) >= body.total, `${key}: the letter rail counts every family of the total`)
  }

  const mutantQueries = Object.fromEntries(Object.entries(QUERIES).filter(([name]) => /_(p1|p2|last|name_desc|initial_b)$/.test(name)))
  const survivors = []
  for (const [label, patches] of Object.entries(MUTANTS)) {
    let red = false, note = ''
    try {
      const mutated = await runAll(patches, mutantQueries)
      const diff = differences(oracle, mutated)
      red = diff.length > 0
      note = `${diff.length} bodies differ from the oracle`
    } catch (error) { red = true; note = `throws: ${String(error && error.message).slice(0, 80)}` }
    if (!red) survivors.push(label)
    console.log(`${red ? 'RED  ' : 'GREEN'} mutant: ${label} (${note})`)
  }
  assert.deepEqual(survivors, [], `mutants that no comparison caught: ${survivors.join('; ')}`)
  console.log(`search leaves exact: ${Object.keys(fresh).length} queries equal the uncapped oracle, ${Object.keys(MUTANTS).length} mutants caught (${Math.round((Date.now() - started) / 1000)} s)`)
}

main().catch((error) => { console.error(error && error.stack || error); process.exit(1) })
