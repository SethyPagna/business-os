// lib/familyStockStats.ts familyStockOverviewWalkSql: the Dashboard's stock figures and low / out previews totalled in the order of idx_products_list_order (migration 0339), against
// familyStockOverviewSql, which sorts the whole catalogue.
//
//   1. Oracle: on random catalogues, for every low-stock setting and preview size, the rows are the same (counts, previews, their order and quantities; money to 1e-9).
//   2. Nothing is hidden: the product count and the total quantity are counted again in JavaScript from the plain rows.
//   3. Plan: the walk names its index and sorts no catalogue.
//   4. getFamilyStockOverview answers the same with the switch on, and still answers when the index is missing.
//   5. Controls: seven plausible wrong versions, each caught by 1.
//
// The catalogues hold Khmer names, names that differ only in case or outer spaces, blank names, products literally named 'id:<n>', group headers with and without members, children of an active, an
// inactive, a missing and a blank-named parent, inactive products with and without stock, fractional and negative quantities, missing costs and limits.
//
// Run: node scripts/test-stock-overview-walk-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const path = require('node:path')
const { build } = require('esbuild')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const ROOT = path.join(__dirname, '..')
let state = 1
const rnd = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648 }
const pick = (list) => list[Math.floor(rnd() * list.length)]
const NAMES = ['Rose Serum', 'rose serum', ' Rose Serum ', 'Aloe Gel', 'ក្រែមលាបមុខ', 'ក្រែមលាបមុខ ', 'សាប៊ូ', 'Éclat', 'éclat', 'Zinc', 'Balm', 'Mask']
const COLUMNS = ['id', 'name', 'category', 'unit', 'stock_quantity', 'low_stock_threshold', 'out_of_stock_threshold', 'cost_price_usd', 'cost_price_khr', 'is_active', 'is_group', 'parent_id']
const LOW = ['COALESCE(p.low_stock_threshold, 10)', '4', '-1']

const world = openDb(loadAll())
// Inactive products with stock cannot be made through the app; the figures must still show one that exists, so the catalogue is written without the guards.
for (const { name } of world.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'products' AND name NOT LIKE '%name_key%'").all()) world.db.exec(`DROP TRIGGER "${name}"`)
const insert = world.db.prepare(`INSERT INTO products (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`)

function fill(size) {
  world.db.exec('DELETE FROM products')
  for (let id = 1; id <= size; id += 1) {
    const roll = rnd()
    const name = roll < 0.06 ? pick(['', '  ']) : roll < 0.11 ? `id:${1 + Math.floor(rnd() * size)}` : roll < 0.5 ? pick(NAMES) : `${pick(NAMES)} ${Math.floor(rnd() * size)}`
    const row = { id, name, category: pick(['A', null]), unit: 'pcs', stock_quantity: pick([null, -2, 0, 0, 0, 0.1, 0.2, 1, 2.5, 3, 3, 5, 9, 10, 11, 25]), low_stock_threshold: pick([null, null, 3, 5, 12]), out_of_stock_threshold: pick([null, 0, 0, 1, 2]),
      cost_price_usd: pick([null, 0, 1.25, 3.3333, 7.1]), cost_price_khr: pick([null, 0, 4100, 12345.6789]), is_active: rnd() < 0.8 ? 1 : pick([0, 0, null]), is_group: rnd() < 0.12 ? 1 : 0,
      parent_id: rnd() < 0.2 ? pick([1 + Math.floor(rnd() * size), 1 + Math.floor(rnd() * size), 0, 0, 999999]) : null }
    insert.run(...COLUMNS.map((c) => row[c] ?? null))
  }
}

async function load(edit) {
  const out = await build({ stdin: { contents: "export { familyStockOverviewSql, familyStockOverviewWalkSql, getFamilyStockOverview } from './src/lib/familyStockStats'; export { REMOVED_WITH_STOCK_SQL } from './src/lib/removedStock'", resolveDir: ROOT, loader: 'ts' }, bundle: true, write: false, format: 'cjs', platform: 'node', external: ['cloudflare:*'], logLevel: 'error' })
  let text = out.outputFiles[0].text
  if (edit) { assert.equal(text.split(edit[0]).length, 2, `the edit must match once: ${edit[0]}`); text = text.replace(edit[0], () => edit[1]) }
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', text)(mod, mod.exports, require)
  return mod.exports
}

const MONEY = ['stock_value_usd', 'stock_value_khr', 'total_stock_quantity', 'stock_value_unknown_quantity']
function same(a, b) {
  if (a.length !== b.length) return false
  const order = (rows) => [...rows].sort((x, y) => x.row_kind.localeCompare(y.row_kind) || String(x.alert_state).localeCompare(String(y.alert_state)) || x.family_rank - y.family_rank)
  const [left, right] = [order(a), order(b)]
  return left.every((row, i) => Object.keys(row).every((key) => (MONEY.includes(key) && row[key] !== null ? Math.abs(row[key] - right[i][key]) < 1e-9 * Math.max(1, Math.abs(row[key])) : row[key] === right[i][key])))
}

const SIZES = [0, 1, 2, 4, 8, 15, 30, 30, 60, 60, 100, 150, 220]
function differences(lib, { independent = false, sizes = SIZES } = {}) {
  let differing = 0, compared = 0, previews = 0, inactiveShown = 0
  state = 20261227
  for (const size of sizes) {
    fill(size)
    for (const low of LOW) for (const previewSize of [1, 5, 1000]) {
      const old = world.prepare(lib.familyStockOverviewSql(low)).all({ previewSize }), walk = world.prepare(lib.familyStockOverviewWalkSql(low)).all({ previewSize })
      // The same with the list of removed products that hold stock (lib/removedStock.ts).
      const removed = JSON.stringify(world.prepare(lib.REMOVED_WITH_STOCK_SQL).all().map((row) => row.id))
      const named = world.prepare(lib.familyStockOverviewWalkSql(low, true)).all({ previewSize, removed })
      compared += 2
      for (const one of [walk, named]) if (!same(old, one)) differing += 1
      previews += walk.length - 1
      if (!independent || previewSize !== 1000) continue
      const rows = world.db.prepare('SELECT * FROM products').all(), byId = new Map(rows.map((row) => [row.id, row]))
      const shown = rows.filter((row) => row.is_active === 1 || (row.stock_quantity ?? 0) !== 0)
      inactiveShown += shown.filter((row) => row.is_active !== 1).length
      const keyOf = (row) => { const parent = row.parent_id === null ? undefined : byId.get(row.parent_id); return (parent ? parent.name_key : row.name_key) || `id:${parent ? parent.id : row.id}` }
      const families = Map.groupBy(shown, keyOf), header = (row) => row.is_group === 1 && (row.parent_id ?? 0) === 0
      const members = [...families.values()].flatMap((list) => (list.some((row) => !header(row)) ? list.filter((row) => !header(row)) : list))
      const stats = walk.find((row) => row.row_kind === 'stats')
      assert.equal(stats.total_products, families.size, 'every family with a visible product is counted once')
      assert.ok(Math.abs(stats.total_stock_quantity - members.reduce((sum, row) => sum + (row.stock_quantity ?? 0), 0)) < 1e-9, 'every quantity is counted once')
      assert.equal(walk.length - 1, stats.low_stock + stats.out_of_stock, 'every low and every out family is previewed when the preview is large enough')
    }
  }
  return { differing, compared, previews, inactiveShown }
}

async function main() {
  const lib = await load()
  const result = differences(lib, { independent: true })
  assert.equal(result.differing, 0, `${result.differing} of ${result.compared} overviews differ`)
  assert.ok(result.previews > 500 && result.inactiveShown > 20, `previews ${result.previews}, inactive products with stock ${result.inactiveShown}`)
  console.log(`ok  ${result.compared} overviews: same counts, previews, order and money; every family and quantity counted once`)

  const plan = world.prepare('EXPLAIN QUERY PLAN ' + lib.familyStockOverviewWalkSql(LOW[0])).all({ previewSize: 5 }).map((row) => row.detail)
  assert.ok(plan.filter((line) => /idx_products_list_order/.test(line)).length >= 4, 'the walk names its index')
  assert.ok(plan.filter((line) => /^SCAN p$/.test(line)).length <= 1, `only the rows read apart are scanned: ${plan.join(' | ')}`)
  assert.ok(!plan.includes('MATERIALIZE agg'), 'the families are totalled as they are read, not stored')
  console.log('ok  the plan walks idx_products_list_order, stores no family and reads no whole table')

  for (const [label, edit] of Object.entries({
    'a family counted in the walk and apart': ['AND p.name_key NOT IN (SELECT k FROM apart)', ''],
    'the walk rows of such a family forgotten': ['ON p.name_key = keys.k WHERE p.is_active = 1', 'ON p.name_key = keys.k WHERE p.id < 0 AND p.is_active = 1'],
    'products with a parent forgotten': ['WHERE p.parent_id IS NOT NULL AND', 'WHERE p.parent_id IS NOT NULL AND 1 = 0 AND'],
    'products without a name forgotten': ["AND p.name_key = ''", "AND p.name_key = 'x'"],
    'inactive products with stock forgotten': ['p.is_active < 1 OR p.is_active > 1 OR p.is_active IS NULL', 'p.is_active > 1'],
    'quantities cut to 15 digits': ["format('%!.17g',", "format('%!.15g',"],
    'the previews not ordered by quantity': ['ORDER BY minimum_qty ASC, family_name ASC, family_root_id ASC LIMIT', 'ORDER BY family_name ASC, family_root_id ASC LIMIT'],
  })) {
    const wrong = differences(await load(edit), { sizes: [30, 60, 100, 150] })
    assert.ok(wrong.differing > 0, `control not caught: ${label}`)
    console.log(`ok  control caught: ${label} (${wrong.differing} of ${wrong.compared} overviews differ)`)
  }
  fill(120)
  const db = { prepare: (sql) => { const statement = world.prepare(sql); return { all: async (params) => statement.all(params) } } }
  const ask = (listWalk) => lib.getFamilyStockOverview({ db, lowStock: { enabled: true, mode: 'product', threshold: 10 }, previewSize: 10, listWalk })
  const off = await ask(false)
  assert.ok(off.low.items.length && off.out.items.length)
  const rounded = (value) => JSON.stringify(value, (key, v) => (typeof v === 'number' ? Math.round(v * 1e9) / 1e9 : v))
  assert.equal(rounded(await ask(true)), rounded(off), 'the switch changes no figure')
  world.db.exec('DROP INDEX idx_products_list_order')
  const logged = []
  const error = console.error
  console.error = (...args) => logged.push(args.join(' '))
  try { assert.deepEqual(await ask(true), off, 'without the index the default statement answers') } finally { console.error = error }
  assert.equal(logged.length, 1, 'and says so once')
  console.log('ok  the switch changes no figure; a missing index falls back to the default statement')
  console.log('PASS test-stock-overview-walk-pure')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
