// lib/familyPagination.ts paginateTextFamilies: a typed text's families ordered in the Worker from one read of the matching rows, instead of grouped, counted and sorted by the statement.
//
//   1. Oracle: on random catalogues every page of every text, order and page size has the same rows in the same order, the same total and the same number of pages as the statement
//      (paginateProductFamilies with the same options), without rules, with rules and with an extra filter.
//   2. Nothing is hidden: walking all pages lists every family of every matching active product exactly once, counted apart from both readers in JavaScript.
//   3. Refusals: an order it does not know, a grouped read, more matching rows than the limit, a value it cannot order: null, and the caller runs the statement.
//   4. The order alone, on plain random rows, against SQLite's own GROUP BY and ORDER BY.
//   5. Controls: nine plausible wrong versions, each caught by 1 or 4.
//
// The catalogues hold Khmer and Latin names, accents, an emoji, blank names, names that differ only in case or outer spaces, products literally named 'id:<n>', children of an active, an inactive, a
// missing and a blank-named parent, short barcodes, barcodes with spaces and leading zeros, one barcode on several products, inactive and deleted products, equal and missing creation times.
//
// Run: node scripts/test-typed-text-order-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { build } = require('esbuild')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const ROOT = path.join(__dirname, '..')
const ENTRY = `export { paginateProductFamilies, paginateTextFamilies, orderTextFamilies, textOrderKeys } from './src/lib/familyPagination'
export { buildProductSearchQuery, searchCandidateRead, buildFamilyRelevanceOrderSql } from './src/lib/productSearchQuery'
export { normalizeSearchText } from './src/lib/searchMatch'
export { productPromotedSql } from './src/lib/promotionRulesSql'
export { catalogProductSql } from './src/lib/productStockGuard'`

async function load(edits = []) {
  const applied = new Set()
  const plugin = { name: 'edits', setup(b) {
    b.onLoad({ filter: /familyPagination\.ts$/ }, (args) => {
      let text = fs.readFileSync(args.path, 'utf8').replace(/\r\n/g, '\n')
      for (const [from, to] of edits) {
        assert.equal(text.split(from).length, 2, `the edit must match once: ${from}`)
        text = text.replace(from, () => to)
        applied.add(from)
      }
      return { contents: text, loader: 'ts' }
    })
  } }
  const out = await build({ stdin: { contents: ENTRY, resolveDir: ROOT, loader: 'ts' }, bundle: true, write: false, format: 'cjs', platform: 'node', external: ['cloudflare:*'], plugins: [plugin], logLevel: 'error' })
  assert.equal(applied.size, edits.length, 'every edit was applied')
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require)
  return mod.exports
}

let state = 1
const rnd = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648 }
const pick = (list) => list[Math.floor(rnd() * list.length)]
const NAMES = ['Rose Serum', 'rose serum', ' Rose Serum ', 'Rose Serum Glow', 'Glow Rose', 'Serum', 'ក្រែមលាបមុខ', 'ក្រែមលាបមុខ ', 'ក្រែម Rose', 'សាប៊ូ Serum', 'Éclat Serum', 'éclat serum', 'Serum 10ml', '😀 Serum', '\u{1F338} Rose', '\uFF32ose Serum', 'Zinc']
const CREATED = ['2026-01-05 08:00:00', '2026-01-05 08:00:00', '2026-03-01 09:30:00', '2026-06-11T10:00:00.000Z', '2025-12-31 23:59:59', null]
const BARCODES = ['885', '0885', '88 50 12', '8850001234567', '08850001234567', 'SERUM-1', '', null, null]
const DISCOUNTS = [{ discount_enabled: 0 }, { discount_enabled: 0 }, { discount_enabled: 0 }, { discount_enabled: 1, discount_type: 'percent', discount_percent: 10 }, { discount_enabled: 1, discount_type: 'percent', discount_percent: 0 },
  { discount_enabled: 1, discount_type: 'percent', discount_percent: 5, discount_starts_at: '2020-01-01', discount_ends_at: '2020-02-01' }]
const RULES = [[], [{ id: 1, scope_type: 'brand', brand: 'Beta', category: '', product_ids: [] }, { id: 2, scope_type: 'products', brand: '', category: '', product_ids: [3, 8, 21, 34] }]]
const TEXTS = ['serum', 'rose', 'ក្រែមលាបមុខ', 'ក្រែម', '885', '8850001234567', 'éclat', 'serum rose', 'zzzz', '10ml', 'ros', 'id:7']
const TAILS = { name: 'family_name ASC', 'name Z to A': 'family_name DESC', newest: 'latest_created_at DESC, family_name ASC', oldest: 'latest_created_at ASC, family_name ASC' }
const INTRA = 'lower(trim(name)) ASC, barcode ASC, id ASC'
const LIMIT = 5000

const world = openDb(loadAll())
// The guard that asks for a stock transaction would refuse the bulk deletes between two catalogues.
world.db.exec("INSERT OR REPLACE INTO system_flags (key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')")
const COLUMNS = ['id', 'name', 'name_normalized', 'sku', 'barcode', 'brand', 'category', 'is_active', 'parent_id', 'created_at', 'discount_enabled', 'discount_type', 'discount_percent', 'discount_starts_at', 'discount_ends_at']
const insert = world.db.prepare(`INSERT INTO products (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`)

function fill(lib, size) {
  world.db.exec('DELETE FROM products')
  for (let id = 1; id <= size; id += 1) {
    const roll = rnd()
    const name = roll < 0.05 ? pick(['', '  ']) : roll < 0.1 ? `id:${1 + Math.floor(rnd() * size)}` : roll < 0.6 ? pick(NAMES) : `${pick(NAMES)} ${Math.floor(rnd() * size)}`
    const parent = rnd() < 0.15 ? pick([1 + Math.floor(rnd() * size), 1 + Math.floor(rnd() * size), 0, 999999]) : null
    const row = { id, name, name_normalized: lib.normalizeSearchText(name), sku: pick([`S-${id}`, 'serum-x', null]), barcode: pick(BARCODES), brand: pick(['Alpha', 'Beta', ' beta ', null]), category: pick(['Face', 'មុខ', null]),
      is_active: rnd() < 0.85 ? 1 : 0, parent_id: parent, created_at: pick(CREATED), ...pick(DISCOUNTS) }
    // A product without a name and one literally named like its key are one family with two names.
    if (id === 6) Object.assign(row, { name: '', name_normalized: '', barcode: '885', is_active: 1, parent_id: null })
    if (id === 5) Object.assign(row, { name: 'id:6', name_normalized: 'id 6', barcode: '885', is_active: 1, parent_id: null })
    insert.run(...COLUMNS.map((c) => row[c] ?? null))
  }
  world.db.prepare('DELETE FROM products WHERE id % 17 = 3').run()
}

function request(lib, { text, tail, rules, page, pageSize, filter }) {
  const params = {}
  const f = lib.buildProductSearchQuery(text, params, { catalogOnly: true })
  const where = [lib.catalogProductSql(), ...(filter ? [filter] : []), f.whereClause]
  const candidates = lib.searchCandidateRead({ candidates: f.candidates, searchWhereClause: f.whereClause, matchRankSql: f.matchRankSql }, where)
  if (!candidates) return null
  return {
    db: world, params, selectColumns: 'p.id, p.name, p.barcode, p.parent_id', joinSql: '', whereSql: `WHERE ${candidates.where.join(' AND ')}`, page, pageSize, intraFamilyOrderSql: INTRA,
    familyOrderSql: lib.buildFamilyRelevanceOrderSql(TAILS[tail], { hasTier: Boolean(f.matchTierSql), hasRank: Boolean(f.matchRankSql), promotedFirst: true }), matchRankSql: candidates.matchRankSql, candidateSql: candidates.idsSql,
    matchTierSql: f.matchTierSql, promotedRankSql: `CASE WHEN ${lib.productPromotedSql(rules, params, new Date('2026-12-27T08:00:00Z'))} THEN 1 ELSE 0 END`, familyMemberBaseWhereSql: f.familyMemberWhereSql || lib.catalogProductSql(), seekPage: true,
  }
}

const CATALOGUES = [0, 1, 3, 8, 20, 45, 90, 180]

async function differences(lib, { independent = false, sizes = CATALOGUES, firstOnly = false } = {}) {
  let differing = 0, compared = 0, rowsSeen = 0
  const answered = new Set(), statementOnly = new Set()
  state = 20261227
  for (const size of sizes) {
    fill(lib, size)
    for (const text of TEXTS) for (const tail of Object.keys(TAILS)) {
      const rules = pick(RULES), filter = pick([undefined, undefined, "p.brand = 'Beta'"]), pageSize = pick([1, 3, 7, 20])
      const listed = []
      let pages = 1
      for (let page = 1; page <= pages + 1; page += 1) {
        const opts = request(lib, { text, tail, rules, page, pageSize, filter })
        if (!opts) { statementOnly.add(text); break }
        answered.add(text)
        const [old, lean] = [await lib.paginateProductFamilies(opts), await lib.paginateTextFamilies(opts, LIMIT)]
        compared += 1
        if (!lean || JSON.stringify(lean) !== JSON.stringify(old)) differing += 1
        if (firstOnly && differing) return { differing, compared }
        pages = independent ? old.totalPages : Math.min(old.totalPages, 2)
        listed.push(...old.items)
        rowsSeen += old.items.length
        if (!independent || page !== 1) continue
        const { rows, matched } = { rows: world.db.prepare('SELECT id, name_key, parent_id, is_active, brand FROM products').all(), matched: new Set(world.prepare(`SELECT id FROM (${opts.candidateSql})`).all(opts.params).map((row) => row.id)) }
        const byId = new Map(rows.map((row) => [row.id, row]))
        const familyOf = (row) => { const parent = row.parent_id === null ? undefined : byId.get(row.parent_id); return (parent ? parent.name_key : row.name_key) || `id:${parent ? parent.id : row.id}` }
        const expected = new Set(rows.filter((row) => row.is_active === 1 && matched.has(row.id) && (!filter || row.brand === 'Beta')).map(familyOf))
        assert.equal(lean.total, expected.size, `every matching family is counted ("${text}", ${size} products)`)
        const shown = []
        for (let at = 1; at <= lean.totalPages; at += 1) shown.push(...(await lib.paginateTextFamilies({ ...opts, page: at }, LIMIT)).items)
        assert.equal(new Set(shown.map((row) => row.id)).size, shown.length, 'a product is listed once over all pages')
        const families = shown.map((row) => familyOf(byId.get(row.id)))
        assert.equal(families.filter((key, i) => key !== families[i - 1]).length, expected.size, 'a family is on one page, in one place')
        assert.deepEqual([...new Set(families)].sort(), [...expected].sort(), `every matching family is on a page ("${text}", ${size} products)`)
      }
    }
  }
  return { differing, compared, rowsSeen, answered, statementOnly }
}

// The same grouping and order as SQLite, on plain rows: families of a few rows with equal ranks, tiers, times and names, so every key of the order decides somewhere.
const RELEVANCE = ['', 'match_tier ASC, family_promoted DESC, match_rank ASC, ', 'family_promoted DESC, ']
function orderDifferences(lib, sets) {
  world.db.exec('CREATE TEMP TABLE IF NOT EXISTS text_rows (k TEXT, fn TEXT, c TEXT, r REAL, t INTEGER, pr INTEGER)')
  const add = world.db.prepare('INSERT INTO text_rows VALUES (?, ?, ?, ?, ?, ?)')
  let differing = 0
  state = 99
  for (let set = 0; set < sets; set += 1) {
    world.db.exec('DELETE FROM text_rows')
    const rows = Array.from({ length: Math.floor(rnd() * 40) }, () => ({ k: pick(NAMES).trim() + pick(['', '', ' 2']), fn: pick([...NAMES, '']), c: pick(CREATED), r: pick([-2.5037358441722986, -2.503735844172298, -1, 0]), t: pick([0, 3, 3]), pr: pick([0, 0, 1]) }))
    for (const row of rows) add.run(row.k, row.fn, row.c, row.r, row.t, row.pr)
    for (const relevance of RELEVANCE) for (const tail of Object.values(TAILS)) {
      const sql = `SELECT k FROM (SELECT k, k AS family_root_id, MIN(fn) AS family_name, MAX(c) AS latest_created_at, MIN(r) AS match_rank, MIN(t) AS match_tier, MAX(pr) AS family_promoted FROM text_rows GROUP BY k)
        ORDER BY ${relevance}${tail}, family_root_id ASC`
      if (JSON.stringify(lib.orderTextFamilies(rows, relevance + tail)) !== JSON.stringify(world.db.prepare(sql).all().map((row) => row.k))) differing += 1
    }
  }
  return differing
}

async function main() {
  const lib = await load()
  const result = await differences(lib, { independent: true })
  assert.equal(result.differing, 0, `${result.differing} of ${result.compared} pages differ`)
  assert.ok(result.rowsSeen > 1500, `the pages carry rows (${result.rowsSeen})`)
  assert.ok(result.answered.size >= 8, `texts answered: ${[...result.answered].join(', ')}`)
  console.log(`ok  ${result.compared} pages of ${result.answered.size} texts: same rows, order, total and pages; every matching family is listed once (kept by the statement: ${[...result.statementOnly].join(', ') || 'none'})`)

  assert.equal(orderDifferences(lib, 120), 0)
  console.log('ok  1440 orders of random row sets are the same as SQLite gives')

  state = 7
  fill(lib, 120)
  const base = request(lib, { text: 'serum', tail: 'name', rules: [], page: 1, pageSize: 20 })
  const all = await lib.paginateTextFamilies(base, LIMIT)
  assert.ok(all && all.total > 20)
  assert.equal(await lib.paginateTextFamilies(base, 10), null, 'more matching rows than the limit')
  assert.equal(await lib.paginateTextFamilies({ ...base, familyOrderSql: 'family_stock DESC' }, LIMIT), null, 'an order it does not know')
  assert.equal(await lib.paginateTextFamilies({ ...base, familyGroupSql: { keySql: '1' } }, LIMIT), null, 'a grouped read')
  assert.equal(await lib.paginateTextFamilies({ ...base, familyNumericSortSql: 'p.stock_quantity' }, LIMIT), null, 'a numeric sort')
  assert.equal(lib.orderTextFamilies([{ k: 'a', fn: 'a', c: 5 }], 'family_name ASC'), null, 'a creation time that is not text')
  assert.equal(lib.orderTextFamilies([{ k: null, fn: 'a', c: null }], 'family_name ASC'), null, 'a row without a family key')
  assert.equal(lib.textOrderKeys('family_name ASC NULLS LAST'), null)
  console.log('ok  an unknown order, a grouped or numeric read, too many rows and a strange value go back to the statement')

  const MUTANTS = {
    'the smallest name not kept': ['f.fn = smaller(row.fn, f.fn)', 'f.fn = f.fn'],
    'the newest row not kept': ['f.c = larger(row.c, f.c)', 'f.c = f.c'],
    'the best rank not kept': ['larger(row.c, f.c); if (r < f.r) f.r = r;', 'larger(row.c, f.c);'],
    'the best tier not kept': ['larger(row.c, f.c); if (r < f.r) f.r = r; if (t < f.t) f.t = t;', 'larger(row.c, f.c); if (r < f.r) f.r = r;'],
    'one discounted product does not lift its family': ['f.pr = pr }\n  }\n  return [...families.values()].sort((a, b) => {\n    for (const key of order)', '; }\n  }\n  return [...families.values()].sort((a, b) => {\n    for (const key of order)'],
    'text compared as JavaScript does': ['return byteOrder(left) - byteOrder(right)', 'return left - right'],
    'a missing time sorts last': ['if (a === null) return -1\n  if (b === null) return 1', 'if (a === null) return 1\n  if (b === null) return -1'],
    'ties not broken by the family key': ['${orderSql}, family_root_id ASC`.split', '${orderSql}`.split'],
    'a product without a creation time left out': ['${columns} FROM matched LIMIT', '${columns} FROM matched WHERE __created_at IS NOT NULL LIMIT'],
  }
  const ON_PAGES = ['the best rank not kept', 'one discounted product does not lift its family', 'a product without a creation time left out']
  for (const [label, edit] of Object.entries(MUTANTS)) {
    const wrong = await load([edit])
    const orders = orderDifferences(wrong, 40)
    const onPage = ON_PAGES.includes(label) ? (await differences(wrong, { sizes: [90, 180, 45], firstOnly: true })).differing : 0
    assert.ok(ON_PAGES.includes(label) ? onPage : orders, `control not caught: ${label}`)
    console.log(`ok  control caught: ${label} (${orders} of 480 orders differ${onPage ? ', and a page' : ''})`)
  }
  console.log('PASS test-typed-text-order-pure')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
