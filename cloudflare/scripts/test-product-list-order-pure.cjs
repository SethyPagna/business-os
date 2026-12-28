// lib/productListOrder.ts: the unfiltered product list ordered by an index walk (migration 0339) instead of the sorted statement (lib/familyPagination.ts rankProductFamilies).
//
//   1. Oracle: on random catalogues the walk gives the same families in the same order with the same total as the sorted statement, for the name and the newest-first order, with no promotion rule,
//      with rules, and with discounts that are live, over, not begun, empty or fixed.
//   2. Nothing is hidden: an independent count in JavaScript, from the plain rows, finds every active product in exactly one listed family, and every listed family has an active product.
//   3. The reads the walk does not answer (a filter, a join, another order, a grouping) are refused.
//   4. The plans name the two indexes, and no statement sorts the catalogue.
//   5. Controls: seven plausible wrong versions, each caught by 1.
//
// The catalogues hold Khmer and Latin names, accents, an emoji, blank names, names that differ only in case or outer spaces, products literally named 'id:<n>', children of an active, an inactive, a
// missing and a blank-named parent, inactive and deleted products, equal and missing creation times.
//
// Run: node scripts/test-product-list-order-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { build } = require('esbuild')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const ROOT = path.join(__dirname, '..')
const ENTRY = `export { rankProductFamilies } from './src/lib/familyPagination'
export { listOrderIsStamped, readListProof, readStoredListOrder, storedListOrder, listOrderStatements } from './src/lib/productListOrder'
export { productPromotedSql, promotedRankReadsDiscountOnly } from './src/lib/promotionRulesSql'
export { catalogProductSql } from './src/lib/productStockGuard'`

async function load(edits = []) {
  const applied = new Set()
  const plugin = { name: 'edits', setup(b) {
    b.onLoad({ filter: /productListOrder\.ts$|familyPagination\.ts$/ }, (args) => {
      let text = fs.readFileSync(args.path, 'utf8').replace(/\r\n/g, '\n')
      for (const [file, from, to] of edits) {
        if (!args.path.endsWith(file)) continue
        assert.equal(text.split(from).length, 2, `the edit must match once in ${file}: ${from}`)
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

let state = 20261227
const rnd = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648 }
const pick = (list) => list[Math.floor(rnd() * list.length)]
const NAMES = ['Rose Serum', 'rose serum', ' Rose Serum ', 'Aloe Gel', 'ក្រែមលាបមុខ', 'ក្រែមលាបមុខ ', 'សាប៊ូ', 'Éclat Crème', 'éclat crème', 'Zinc', '10 ml Oil', '2 in 1 Balm', '\u{1F338} Bloom', '\uFF21 Wide', '\uE000 Mark', 'Lip-Tint', "Women's Mist", '_under', '~tail']
const CREATED = ['2026-01-05 08:00:00', '2026-01-05 08:00:00', '2026-03-01 09:30:00', '2026-06-11T10:00:00.000Z', '2025-12-31 23:59:59', null]
const DISCOUNTS = [
  { discount_enabled: 0 }, { discount_enabled: 0 }, { discount_enabled: 0 }, { discount_enabled: 0 },
  { discount_enabled: 1, discount_type: 'percent', discount_percent: 10 },
  { discount_enabled: 1, discount_type: 'percent', discount_percent: 0 },
  { discount_enabled: 1, discount_type: 'fixed', discount_amount_usd: 2 },
  { discount_enabled: 1, discount_type: 'percent', discount_percent: 5, discount_starts_at: '2020-01-01', discount_ends_at: '2020-02-01' },
  { discount_enabled: 1, discount_type: 'percent', discount_percent: 5, discount_starts_at: '2099-01-01', discount_ends_at: '' },
  { discount_enabled: 1, discount_type: 'percent', discount_percent: 5, discount_starts_at: '2020-01-01', discount_ends_at: '2099-01-01' },
]
const RULES = [
  [],
  [{ id: 1, scope_type: 'brand', brand: 'Beta', category: '', product_ids: [] }, { id: 2, scope_type: 'products', brand: '', category: '', product_ids: [3, 8, 21, 34] }],
  [{ id: 3, scope_type: 'category', brand: '', category: 'មុខ', product_ids: [] }],
]
const ORDERS = { name: 'family_promoted DESC, family_name ASC', newest: 'family_promoted DESC, latest_created_at DESC, family_name ASC' }

const world = openDb(loadAll())
// The guard that asks for a stock transaction would refuse the bulk deletes between two catalogues.
world.db.exec("INSERT OR REPLACE INTO system_flags (key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')")
const COLUMNS = ['id', 'name', 'brand', 'category', 'is_active', 'parent_id', 'created_at', 'discount_enabled', 'discount_type', 'discount_percent', 'discount_amount_usd', 'discount_starts_at', 'discount_ends_at']
const insert = world.db.prepare(`INSERT INTO products (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`)

function fill(size) {
  world.db.exec('DELETE FROM products')
  for (let id = 1; id <= size; id += 1) {
    const roll = rnd()
    const name = roll < 0.07 ? pick(['', '  ']) : roll < 0.12 ? `id:${1 + Math.floor(rnd() * size)}` : roll < 0.5 ? pick(NAMES) : `${pick(NAMES)} ${Math.floor(rnd() * size)}`
    const parent = rnd() < 0.12 ? pick([1 + Math.floor(rnd() * size), 1 + Math.floor(rnd() * size), 0, 999999]) : null
    const row = { id, name, brand: pick(['Alpha', 'Beta', ' beta ', null]), category: pick(['Face', 'មុខ', null]), is_active: rnd() < 0.85 ? 1 : 0, parent_id: parent, created_at: pick(CREATED), ...pick(DISCOUNTS) }
    insert.run(...COLUMNS.map((c) => row[c] ?? null))
  }
  world.db.prepare('DELETE FROM products WHERE id % 17 = 3').run()
}

function request(lib, order, rules) {
  const params = { branchId: 1 }
  return {
    db: world, params, selectColumns: 'p.id', joinSql: '', whereSql: `WHERE ${lib.catalogProductSql()}`, page: 1, pageSize: 20, intraFamilyOrderSql: 'id ASC',
    familyOrderSql: ORDERS[order], promotedRankSql: `CASE WHEN ${lib.productPromotedSql(rules, params, new Date('2026-12-27T08:00:00Z'))} THEN 1 ELSE 0 END`, other: false,
  }
}

const CATALOGUES = [0, 1, 2, 5, 9, 14, 20, 30, 40, 60, 60, 80, 80, 120, 120, 200, 200, 300, 300, 500]

// How many of the comparisons differ, over every catalogue, order and rule set. `independent` also proves nothing is hidden.
async function differences(lib, { independent = false } = {}) {
  let differing = 0, compared = 0, promotedLists = 0
  state = 20261227
  for (const size of CATALOGUES) {
    fill(size)
    for (const order of Object.keys(ORDERS)) {
      for (const rules of RULES) {
        const opts = request(lib, order, rules)
        const sorted = await lib.rankProductFamilies(opts)
        const walked = await lib.readStoredListOrder(opts, true)
        compared += 1
        if (!walked || walked.total !== sorted.total || JSON.stringify(walked.keys) !== JSON.stringify(sorted.keys)) differing += 1
        if (!independent) continue
        const rows = world.db.prepare('SELECT id, name, parent_id, is_active, name_key FROM products').all()
        const byId = new Map(rows.map((row) => [row.id, row]))
        const familyOf = (row) => { const parent = row.parent_id === null ? undefined : byId.get(row.parent_id); return (parent ? parent.name_key : row.name_key) || `id:${parent ? parent.id : row.id}` }
        const expected = new Set(rows.filter((row) => row.is_active === 1).map(familyOf))
        assert.equal(new Set(walked.keys).size, walked.keys.length, 'a family is listed once')
        assert.deepEqual([...walked.keys].sort(), [...expected].sort(), `every active product has its family in the list (${size} products, ${order})`)
        if (walked.keys.join('|') !== (await lib.rankProductFamilies({ ...opts, promotedRankSql: 'CASE WHEN 0 THEN 1 ELSE 0 END' })).keys.join('|')) promotedLists += 1
      }
    }
  }
  return { differing, compared, promotedLists }
}

async function main() {
  const lib = await load()
  const result = await differences(lib, { independent: true })
  assert.equal(result.differing, 0, `${result.differing} of ${result.compared} lists differ`)
  assert.ok(result.promotedLists > 20, 'the promoted families move in many of the lists')
  assert.equal(world.db.prepare('SELECT COUNT(*) AS n FROM products WHERE name_key IS NOT lower(trim(name))').get().n, 0, 'name_key is lower(trim(name)) on every row')
  console.log(`ok  ${result.compared} random lists: same families, order and total; every active product is in one listed family`)

  // Every way the app writes a name keeps the key the walk relies on.
  world.db.prepare("INSERT INTO products (id, name, name_key) VALUES (9001, ' New NAME ', 'something else')").run()
  world.db.prepare("UPDATE products SET name = 'Renamed ក្រែម ' WHERE id = 9001").run()
  world.db.prepare("INSERT OR REPLACE INTO products (id, name, name_key) VALUES (9002, 'Replaced', 'wrong')").run()
  assert.equal(world.db.prepare('SELECT COUNT(*) AS n FROM products WHERE name_key IS NOT lower(trim(name))').get().n, 0, 'an insert, a rename and a replace keep name_key right')
  console.log('ok  name_key follows an insert, a rename and a replace')

  const base = request(lib, 'name', [])
  assert.equal(lib.storedListOrder(base), 'name')
  for (const [label, change] of Object.entries({
    'a filter': { whereSql: `${base.whereSql} AND p.brand = 'x'` }, 'no active test': { whereSql: 'WHERE 1 = 1' }, 'a join': { joinSql: 'LEFT JOIN branch_stock selected_bs ON selected_bs.product_id = p.id' },
    'name Z to A': { familyOrderSql: 'family_promoted DESC, family_name DESC' }, 'a list without promotions': { promotedRankSql: undefined }, 'a grouping': { other: true },
  })) {
    assert.equal(lib.storedListOrder({ ...base, ...change }), null, `${label} is not answered by the walk`)
    assert.equal(await lib.readStoredListOrder({ ...base, ...change }, true), null)
  }
  // An answer that is not whole is no answer: never a list with products missing.
  for (const missing of [0, 1, 2, 3]) {
    const batch = async (statements) => (await base.db.batch(statements)).map((answer, index) => (index === missing ? { ...answer, results: undefined } : answer))
    assert.equal(await lib.readStoredListOrder({ ...base, db: { ...base.db, batch } }, true), null)
    assert.equal(await lib.readStoredListOrder({ ...base, db: { ...base.db, batch: async (statements) => (await base.db.batch(statements)).slice(0, missing) } }, true), null)
  }
  console.log('ok  a filter, a join, another order and a grouping keep the sorted statement')

  // What a kept order is compared with: the database's stamp, or without its row the newest product.
  const setStamp = (value) => { world.db.prepare("DELETE FROM system_flags WHERE key = 'product_list_stamp'").run(); if (value !== null) world.db.prepare("INSERT INTO system_flags (key, value) VALUES ('product_list_stamp', ?)").run(value) }
  setStamp('abc')
  assert.equal((await lib.readStoredListOrder(base, true)).proof, 'abc')
  assert.equal(await lib.readListProof(base.db, true), 'abc')
  assert.equal(lib.listOrderIsStamped(), true)
  assert.equal((await lib.readStoredListOrder(base, false)).proof, world.db.prepare('SELECT MAX(id) AS id FROM products').get().id)
  for (const nothing of [null, '']) {
    const fresh = await load()
    setStamp(nothing)
    assert.equal((await fresh.readStoredListOrder(base, true)).proof, null, 'no stamp proves nothing')
    assert.equal(fresh.listOrderIsStamped(), false)
    assert.equal(fresh.listOrderIsStamped(Date.now() + 61_000), true, 'asked again after a minute')
  }
  setStamp('abc')
  console.log('ok  the proof of a kept order: the stamp, or without one the newest product')

  fill(300)
  assert.equal(lib.promotedRankReadsDiscountOnly(base.promotedRankSql), true)
  assert.equal(lib.promotedRankReadsDiscountOnly(request(lib, 'name', RULES[1]).promotedRankSql), false)
  const plan = (sql, params) => world.prepare('EXPLAIN QUERY PLAN ' + sql).all(params).map((row) => row.detail).join(' | ')
  const [walk, apart, lead] = lib.listOrderStatements('newest', base.promotedRankSql, true)
  assert.match(plan(walk, {}), /idx_products_list_order/)
  assert.doesNotMatch(plan(walk, {}), /TEMP B-TREE/, 'the walk sorts nothing')
  assert.match(plan(apart, {}), /idx_products_parent_pg \(parent_id>\?\)/)
  assert.match(plan(lead, base.params), /idx_products_discount_enabled/)
  assert.doesNotMatch(plan(apart, {}) + plan(lead, base.params), /SCAN p\b(?! USING)/, 'no statement reads the whole catalogue')
  assert.match(plan("SELECT MIN(discount_starts_at) FROM products WHERE discount_enabled = 1", {}), /idx_products_discount_enabled/, 'the next discount boundary is read from the index')
  console.log('ok  plans: the walk sorts nothing, the other two reads are seeks')

  const LIB = 'productListOrder.ts'
  const MUTANTS = {
    'products with a parent forgotten': [LIB, 'WHERE p.parent_id IS NOT NULL AND +p.is_active = 1', 'WHERE p.parent_id IS NOT NULL AND 1 = 0'],
    'blank names forgotten': [LIB, "${WALK} AND name_key = ''", "${WALK} AND name_key = 'x'"],
    'discounted families do not lead': [LIB, 'if (!promoted.size) return', 'if (promoted.size >= 0) return'],
    'an inactive discounted product leads': [LIB, 'p.discount_enabled = 1 AND +p.is_active = 1', 'p.discount_enabled = 1'],
    'rules ignored': [LIB, 'discountOnly ?', 'true ?'],
    'text compared as JavaScript does': ['familyPagination.ts', 'return byteOrder(left) - byteOrder(right)', 'return left - right'],
    'the newest row of a family not kept': [LIB, 'MAX(created_at) AS c', 'MIN(created_at) AS c'],
  }
  for (const [label, edit] of Object.entries(MUTANTS)) {
    const wrong = await differences(await load([edit]))
    assert.ok(wrong.differing > 0, `control not caught: ${label}`)
    console.log(`ok  control caught: ${label} (${wrong.differing} of ${wrong.compared} lists differ)`)
  }
  console.log('PASS test-product-list-order-pure')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
