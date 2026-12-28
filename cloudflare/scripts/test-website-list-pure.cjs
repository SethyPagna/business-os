// The website's lists without a typed text (lib/websiteList.ts): cards, letters and menus read once from an index.
//
//   1. Oracle: on random catalogues (Khmer, capital letters, blank names, doubles, parents, switched off products, several brands in one family, discounts, promotion rules, stock per branch) every view,
//      sort and filter of the website gives the same cards in the same order with the same total and the same letters as the statements in routes/portal.ts, whose own filters and orders are used here.
//   2. Nothing hidden: every product the filter admits, counted on its own in this file, has its card, once.
//   3. The menus: the same names in the same order as the grouped statement, with a few seeks per name.
//   4. An order, a value or an answer the module does not know is no answer. Plans: nothing is sorted by the database. Ten mistakes put in are each caught.
//
// Run: node scripts/test-website-list-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { build } = require('esbuild')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const ROOT = path.join(__dirname, '..')
const ENTRY = `export { readWebsiteList, readWebsiteLetters, websiteListStatements, websiteMenuSql, websiteOrder } from './src/lib/websiteList'
export { rankProductFamilies } from './src/lib/familyPagination'
export { productPromotedSql } from './src/lib/promotionRulesSql'
export { normalizePromotionRule } from './src/lib/promotionRules'
export { buildFamilyRelevanceOrderSql } from './src/lib/productSearchQuery'
export { buildPortalBrowseOrder, buildPortalProductFilters, parsePortalBrowse } from './src/routes/portal'`

async function load(edits = []) {
  const applied = new Set()
  const plugin = { name: 'edits', setup(b) {
    b.onLoad({ filter: /websiteList\.ts$/ }, (args) => {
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

const world = openDb(loadAll())
let state = 1
const rnd = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648 }
const pick = (list) => list[Math.floor(rnd() * list.length)]
const NAMES = ['Rose Serum', 'rose serum', ' Rose Serum ', 'Aloe Gel', 'ក្រែមលាបមុខ', 'ក្រែមលាបមុខ ', 'សាប៊ូ', 'Éclat Crème', 'éclat crème', '\u{1F338} Bloom', '\uFF21 Wide', '', '  ', 'Zinc', 'Aaa']
const BRANDS = ['Beta', 'beta ', ' BETA', 'Alpha', 'Éclat', 'ក្លិន', '', null, ' ', 'Zed', '3CE']
const CATEGORIES = ['Face', 'face', ' Lip', 'មុខ', '', null, 'Hair']

function fill(size) {
  world.db.exec('DELETE FROM promotion_rules')
  seedStockFixture(world.db, () => { world.db.exec('UPDATE branch_stock SET quantity = 0; UPDATE products SET stock_quantity = 0; DELETE FROM branch_stock; DELETE FROM products') })
  seedStockFixture(world.db, () => {
    const add = world.db.prepare(`INSERT INTO products (id, name, brand, category, parent_id, is_active, selling_price_usd, stock_quantity, low_stock_threshold, out_of_stock_threshold, discount_enabled, discount_type, discount_percent)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'percent', ?)`)
    for (let id = 1; id <= size; id += 1) {
      const name = rnd() < 0.5 ? pick(NAMES) : `${pick(NAMES)} ${Math.floor(rnd() * size)}`
      const discount = rnd() < 0.08
      const quantity = pick([0, 0, 1, 3, 12])
      add.run(id, name, pick(BRANDS), pick(CATEGORIES), id > 3 && rnd() < 0.12 ? 1 + Math.floor(rnd() * (id - 1)) : null, pick([0, 1, 1.5, 9.99, 9.99, null]), quantity, pick([null, 2, 5]), pick([0, 1, null]), discount ? 1 : 0, discount ? 10 : 0)
      if (quantity) world.db.prepare('INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (?, ?, ?)').run(id, pick([1, 1, 2]), quantity)
    }
  })
  seedStockFixture(world.db, () => { for (let id = 1; id <= size; id += 1) if (id % 7 === 0) { world.db.prepare('UPDATE branch_stock SET quantity = 0 WHERE product_id = ?').run(id); world.db.prepare('UPDATE products SET stock_quantity = 0 WHERE id = ?').run(id); world.db.prepare('UPDATE products SET is_active = 0 WHERE id = ?').run(id) } })
}

const RULES = [[], [{ id: 1, title: 'B', rule_type: 'percent_off', percent_off: 5, is_active: 1, scope_type: 'brand', brand: 'Beta', product_ids: '[]' }, { id: 2, title: 'P', rule_type: 'percent_off', percent_off: 5, is_active: 1, scope_type: 'products', product_ids: '[3,8,21,34]' }]]
const FILTERS = [{}, { brand: 'beta' }, { brand: 'Beta,Alpha' }, { category: 'Face' }, { category: 'មុខ,lip' }, { branchId: '1' }, { branchId: '1,2' }, { branchId: '2', stockState: 'low_stock' }, { stockState: 'out_of_stock' }, { stockState: 'in_stock', brand: 'zed' }, { brand: 'nobody' }]
const VIEWS = ['brand', 'category', 'all'], SORTS = ['featured', 'name_asc', 'name_desc', 'price_asc', 'price_desc']

// One list as routes/portal.ts runPortalProductSearch asks for it, and its letters.
function request(lib, query, rules, { showEmpty = true, letter = null } = {}) {
  const filters = lib.buildPortalProductFilters(query, true, showEmpty)
  const { view, sort } = lib.parsePortalBrowse(query)
  const browse = lib.buildPortalBrowseOrder(view, sort)
  const params = { ...filters.params, ...(letter ? { initial: letter } : {}) }
  const active = rules.map((rule) => lib.normalizePromotionRule(rule))
  const promotedRankSql = `CASE WHEN ${lib.productPromotedSql(active, params)} THEN 1 ELSE 0 END`
  const where = [...filters.where, ...(letter ? ["upper(substr(trim(COALESCE(p.brand, '')), 1, 1)) = @initial"] : [])]
  return { db: world, params, where, joinSql: filters.joins.join('\n'), promotedRankSql, groupSortSql: browse.groupSortSql, numericSortSql: browse.numericSortSql, lettersWhere: filters.where, lettersParams: filters.params,
    familyOrderSql: lib.buildFamilyRelevanceOrderSql(browse.tail, { hasTier: false, hasRank: false, promotedFirst: browse.relevanceLeads }) }
}
const sorted = (lib, read) => lib.rankProductFamilies({ db: read.db, selectColumns: 'p.id', joinSql: read.joinSql, whereSql: `WHERE ${read.where.join(' AND ')}`, params: read.params, page: 1, pageSize: 24, familyOrderSql: read.familyOrderSql,
  intraFamilyOrderSql: 'lower(name) ASC, id ASC', promotedRankSql: read.promotedRankSql, familySortValueSql: read.groupSortSql ?? undefined, familyNumericSortSql: read.numericSortSql ?? undefined, seekPage: true, parentSeek: true })
const lettersOf = (read) => world.prepare(`SELECT upper(substr(trim(p.brand), 1, 1)) AS value, COUNT(DISTINCT COALESCE(NULLIF(p.name_key, ''), CAST(p.id AS TEXT))) AS count
  FROM products p ${read.joinSql} WHERE ${read.lettersWhere.join(' AND ')} AND trim(COALESCE(p.brand, '')) <> '' GROUP BY value ORDER BY value ASC`).all(read.lettersParams)

async function differences(lib, { independent = false, sizes = [0, 1, 3, 8, 20, 45, 90, 160, 300] } = {}) {
  const count = { lists: 0, wrongLists: 0, wrongLetters: 0, families: 0, promotedFirst: 0 }
  state = 20261227
  for (const size of sizes) {
    fill(size)
    for (const filter of FILTERS) for (const view of VIEWS) for (const sort of SORTS) {
      const rules = RULES[(view.length + sort.length + size) % 2], showEmpty = sort !== 'name_asc', letter = sort === 'price_asc' ? pick(['B', 'A', 'ក']) : null
      const read = request(lib, { ...filter, view, sort }, rules, { showEmpty, letter })
      const right = await sorted(lib, read), now = await lib.readWebsiteList(read)
      count.lists += 1
      if (!now || JSON.stringify(now.keys) !== JSON.stringify(right.keys)) count.wrongLists += 1
      const truth = JSON.stringify(await lettersOf(read))
      if (JSON.stringify(await lib.readWebsiteLetters(world, read.lettersWhere, read.joinSql, read.lettersParams)) !== truth || (!letter && now && JSON.stringify(now.letters) !== truth)) count.wrongLetters += 1
      if (!independent) continue
      count.families += right.total
      if (sort === 'featured' && right.keys.join('|') !== (await sorted(lib, { ...read, promotedRankSql: 'CASE WHEN 0 THEN 1 ELSE 0 END' })).keys.join('|')) count.promotedFirst += 1
      const rows = await world.prepare(`SELECT p.id, p.name_key, p.parent_id FROM products p ${read.joinSql} WHERE ${read.where.join(' AND ')}`).all(read.params)
      const key = new Map((await world.prepare('SELECT id, name_key FROM products').all()).map((row) => [row.id, row.name_key]))
      const cards = new Set(rows.map((row) => (row.parent_id !== null && key.has(row.parent_id) ? key.get(row.parent_id) || `id:${row.parent_id}` : row.name_key || `id:${row.id}`)))
      assert.equal(new Set(now.keys).size, now.keys.length, 'a card is listed once')
      assert.deepEqual([...now.keys].sort(), [...cards].sort(), `every product of the filter has its card (${size}, ${JSON.stringify(filter)}, ${view}, ${sort})`)
    }
  }
  return count
}

const menuBefore = (column) => world.prepare(`SELECT MIN(trim(p.${column})) AS name FROM products p WHERE p.is_active = 1 AND trim(COALESCE(p.${column}, '')) <> '' GROUP BY lower(trim(p.${column})) ORDER BY lower(trim(p.${column})) ASC`).all()

async function main() {
  const lib = await load()
  const right = await differences(lib, { independent: true })
  assert.equal(right.wrongLists, 0, `${right.wrongLists} of ${right.lists} lists differ`)
  assert.equal(right.wrongLetters, 0, `${right.wrongLetters} of ${right.lists} letter rows differ`)
  assert.ok(right.families > 15000 && right.promotedFirst > 20, JSON.stringify(right))
  console.log(`ok  ${right.lists} random lists: same cards, order, total and letters as the sorted statements; every product has its card`)

  for (const size of [0, 1, 40, 300]) {
    fill(size)
    for (const column of ['brand', 'category']) assert.deepEqual(await world.prepare(lib.websiteMenuSql(column)).all(), await menuBefore(column), `${column} menu, ${size} products`)
  }
  console.log('ok  the brand and category menus are the same')

  const read = request(lib, {}, [])
  for (const order of ['family_name ASC, family_root_id ASC', 'match_tier ASC, family_name ASC', 'family_promoted ASC, family_name ASC', 'latest_created_at DESC, family_name ASC']) assert.equal(await lib.readWebsiteList({ ...read, familyOrderSql: order }), null, order)
  assert.equal(await lib.readWebsiteList({ ...read, groupSortSql: null }), null)
  for (const missing of [0, 1]) {
    const batch = async (statements) => (await world.batch(statements)).map((answer, index) => (index === missing ? { ...answer, results: undefined } : answer))
    assert.equal(await lib.readWebsiteList({ ...read, db: { batch } }), null)
    assert.equal(await lib.readWebsiteList({ ...read, db: { batch: async (statements) => (await world.batch(statements)).slice(0, missing) } }), null)
    assert.equal(await lib.readWebsiteList({ ...read, db: { batch: async (statements) => (await world.batch(statements)).map((answer) => ({ ...answer, results: answer.results.map((row) => ({ ...row, k: 7 })) })) } }), null, 'a value of another kind')
  }
  console.log('ok  another order, a broken or a missing answer: the statements answer instead')

  const plan = async (sql, params = {}) => (await world.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(params)).map((row) => row.detail).join(' | ')
  for (const query of [{}, { view: 'category', sort: 'price_desc' }, { branchId: '1', stockState: 'low_stock' }]) {
    const one = request(lib, query, RULES[1]), [walk, apart] = lib.websiteListStatements(one, lib.websiteOrder(one.familyOrderSql))
    assert.match(await plan(walk, one.params), /p USING INDEX idx_products_list_order \(name_key>\?\)/)
    assert.doesNotMatch(await plan(walk, one.params) + await plan(apart, one.params), /TEMP B-TREE|SCAN p\b/, 'nothing is sorted and no product is read twice')
  }
  // A chosen brand, category or letter reads its own products only, and puts those in name order.
  for (const [query, index, letter] of [[{ brand: 'Beta' }, 'brands'], [{ brand: 'Beta,Alpha', category: 'Face' }, 'brands'], [{ category: 'Face' }, 'categories'], [{ category: 'Face,Lip' }, 'categories'], [{}, 'letters', 'B']]) {
    const one = request(lib, query, RULES[1], { letter }), [walk] = lib.websiteListStatements(one, lib.websiteOrder(one.familyOrderSql))
    assert.match(await plan(walk, one.params), new RegExp(`p USING INDEX idx_products_portal_${index} \\(<expr>=\\?\\)`), JSON.stringify(query))
  }
  assert.deepEqual(await lib.readWebsiteList({ ...request(lib, {}, []), where: ['p.is_active = 1', '0'], db: null }), { keys: [], letters: [] }, 'a promotion that is not running')
  for (const column of ['brand', 'category']) {
    // The first name is the first entry of the index (LIMIT 1); every other step is a seek.
    const steps = await world.prepare(`EXPLAIN QUERY PLAN ${lib.websiteMenuSql(column)}`).all(), text = steps.map((row) => row.detail).join(' | ')
    assert.equal(steps.filter((row) => /SCAN products/.test(row.detail)).length, 1, text)
    assert.ok(steps.every((row) => !/TEMP B-TREE/.test(row.detail) || row.parent === 0), `only the finished names are put in order: ${text}`)
  }
  console.log('ok  plans: the lists come in name order, a chosen brand, category or letter reads its own products, the menus are seeks')

  const MUTANTS = {
    'products with a parent forgotten': ['AND p.parent_id IS NOT NULL\n', 'AND p.parent_id IS NOT NULL AND 1 = 0\n'],
    'blank names forgotten': [`UNION ALL \${alone("= ''")}`, `UNION ALL \${alone("= 'x'")}`],
    'the best price of a family not kept': ['if (more.n > into.n) into.n = more.n', 'if (more.n < into.n) into.n = more.n'],
    'the first brand of a family not kept': ['if (compareStored(more.g, into.g) < 0) into.g = more.g', 'into.g = more.g'],
    'a promoted product does not lift its family': ['if (more.pr > into.pr) into.pr = more.pr', 'void more.pr'],
    'a card counted under a letter per product': ['if (had) had.add(card)', 'if (had) had.add(`${card}|${Math.random()}`)'],
    'a chosen brand found in one spelling only': ['lower(trim(p.${column})) ${test}`', 'trim(p.${column}) ${test}`'],
    'boxes in the order they appear': ['[...boxes.keys()].sort(byText)', '[...boxes.keys()]'],
    'blank names turned round with the rest': ['list = [...list.slice(blank.length).reverse(), ...blank]', 'list = [...list].reverse()'],
    'a family both in the walk and apart listed twice': ['if (more) join(more, family)\n      else kept.push(family)', 'if (more) join(more, family)\n      kept.push(family)'],
  }
  for (const [label, edit] of Object.entries(MUTANTS)) {
    const wrong = await differences(await load([edit]), { sizes: [45, 160] })
    assert.ok(wrong.wrongLists + wrong.wrongLetters > 0, `control not caught: ${label}`)
    console.log(`ok  control caught: ${label} (${wrong.wrongLists} lists and ${wrong.wrongLetters} letter rows of ${wrong.lists})`)
  }
  console.log('PASS test-website-list-pure')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
