// lib/lowStockList.ts: the bell's out-of-stock and low-stock products read by one plain count and two short index walks, against the statement with window totals it replaces.
//
//   1. Oracle: on random catalogues, for every low-stock setting and list length, the same products in the same order with the same two totals.
//   2. Nothing is hidden: both totals are counted again in JavaScript, and with a long enough list every such product is on it.
//      Both again with the list of removed products that hold stock (lib/removedStock.ts), which names them or none.
//   3. Plan: only the count reads the whole catalogue, and nothing sorts it.
//   4. Controls: seven plausible wrong versions, each caught by 1.
//
// The catalogues hold Khmer names, equal names and quantities, missing, negative and fractional quantities, missing limits, a low limit under the out limit, inactive products with and without stock.
//
// Run: node scripts/test-low-stock-list-pure.cjs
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
const COLUMNS = ['id', 'name', 'stock_quantity', 'low_stock_threshold', 'out_of_stock_threshold', 'is_active']
const LOW = ['COALESCE(p.low_stock_threshold, 10)', '4', '-1']

const world = openDb(loadAll())
// Inactive products with stock cannot be made through the app; the bell must still show one that exists, so the catalogue is written without the guards.
for (const { name } of world.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'products'").all()) world.db.exec(`DROP TRIGGER "${name}"`)
const insert = world.db.prepare(`INSERT INTO products (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`)
function fill(size, outShare) {
  world.db.exec('DELETE FROM products')
  for (let id = 1; id <= size; id += 1) {
    const quantity = rnd() < outShare ? pick([null, -2, 0, 0, 0, 0.5]) : pick([1, 2, 2.5, 3, 3, 5, 9, 10, 11, 25, 80])
    insert.run(id, pick(['Rose', 'rose', 'ក្រែម', 'សាប៊ូ', 'Zinc', `Item ${id % 7}`]), quantity, pick([null, null, 0, 3, 12]), pick([null, 0, 0, 1, 5]), rnd() < 0.8 ? 1 : pick([0, 0, null]))
  }
}

// The statement of the bell before lib/lowStockList.ts, kept here as the oracle.
const windowTotals = (visible, low) => `
  SELECT id, name, stock_quantity,
    CASE WHEN COALESCE(stock_quantity, 0) <= COALESCE(out_of_stock_threshold, 0) THEN 1 ELSE 0 END AS is_out,
    SUM(CASE WHEN COALESCE(stock_quantity, 0) <= COALESCE(out_of_stock_threshold, 0) THEN 1 ELSE 0 END) OVER () AS out_total,
    COUNT(*) OVER () AS flagged_total
  FROM products p
  WHERE ${visible} AND (COALESCE(stock_quantity, 0) <= ${low} OR COALESCE(stock_quantity, 0) <= COALESCE(out_of_stock_threshold, 0))
  ORDER BY is_out DESC, stock_quantity ASC, name ASC, id ASC
  LIMIT @itemLimit`

async function load(edit) {
  const out = await build({ stdin: { contents: "export { lowStockListSql, readLowStockList } from './src/lib/lowStockList'; export { stockVisibleProductSql } from './src/lib/productStockGuard'; export { REMOVED_WITH_STOCK_SQL } from './src/lib/removedStock'", resolveDir: ROOT, loader: 'ts' }, bundle: true, write: false, format: 'cjs', platform: 'node', external: ['cloudflare:*'], logLevel: 'error' })
  let text = out.outputFiles[0].text
  if (edit) { assert.equal(text.split(edit[0]).length, 2, `the edit must match once: ${edit[0]}`); text = text.replace(edit[0], () => edit[1]) }
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', text)(mod, mod.exports, require)
  return mod.exports
}
const db = { prepare: (sql) => { const statement = world.prepare(sql); return { all: async (params) => statement.all(params) } } }

const CATALOGUES = [[0, 0.5], [1, 1], [3, 0.5], [12, 0.2], [40, 0.05], [40, 0.9], [90, 0.4], [150, 0.1], [150, 0.6], [150, 0]]
async function differences(lib, { independent = false } = {}) {
  let differing = 0, compared = 0, inactiveListed = 0
  state = 20261227
  for (const [size, outShare] of CATALOGUES) {
    fill(size, outShare)
    for (const low of LOW) for (const itemLimit of [1, 7, 50, 5000]) {
      const old = world.prepare(windowTotals(lib.stockVisibleProductSql(), low)).all({ itemLimit })
      const list = await lib.readLowStockList(db, low, itemLimit)
      const expected = { rows: old.map((row) => ({ id: row.id, name: row.name, stock_quantity: row.stock_quantity, is_out: row.is_out })), outCount: old[0]?.out_total ?? 0, lowCount: old.length ? old[0].flagged_total - old[0].out_total : 0 }
      const removed = JSON.stringify(world.prepare(lib.REMOVED_WITH_STOCK_SQL).all().map((row) => row.id))
      const named = await lib.readLowStockList(db, low, itemLimit, removed)
      compared += 2
      for (const one of [list, named]) if (JSON.stringify(one) !== JSON.stringify(expected)) differing += 1
      if (!independent || itemLimit !== 5000) continue
      const limitOf = (row) => (low === LOW[0] ? row.low_stock_threshold ?? 10 : Number(low))
      const flagged = world.db.prepare('SELECT * FROM products').all().filter((row) => row.is_active === 1 || (row.stock_quantity ?? 0) !== 0)
        .map((row) => ({ id: row.id, inactive: row.is_active !== 1, out: (row.stock_quantity ?? 0) <= (row.out_of_stock_threshold ?? 0), low: (row.stock_quantity ?? 0) <= limitOf(row) })).filter((row) => row.out || row.low)
      assert.equal(list.outCount, flagged.filter((row) => row.out).length)
      assert.equal(list.lowCount, flagged.filter((row) => !row.out).length)
      assert.deepEqual(list.rows.map((row) => row.id).sort((a, b) => a - b), flagged.map((row) => row.id).sort((a, b) => a - b), 'every out and every low product is on a long enough list')
      inactiveListed += flagged.filter((row) => row.inactive).length
    }
  }
  return { differing, compared, inactiveListed }
}

async function main() {
  const lib = await load()
  const result = await differences(lib, { independent: true })
  assert.equal(result.differing, 0, `${result.differing} of ${result.compared} lists differ`)
  assert.ok(result.inactiveListed > 10)
  console.log(`ok  ${result.compared} lists: same products, order and totals; every out and low product counted and listed`)

  fill(150, 0.4)
  const plan = world.prepare('EXPLAIN QUERY PLAN ' + lib.lowStockListSql(LOW[0])).all({ itemLimit: 50 }).map((row) => row.detail)
  assert.equal(plan.filter((line) => /^SCAN p\b/.test(line)).length, 1, `one read of the whole catalogue: ${plan.join(' | ')}`)
  assert.equal(plan.filter((line) => /idx_products_active_stock_name_pg \(is_active=\?/.test(line)).length >= 2, true, plan.join(' | '))
  const walks = plan.flatMap((line, i) => (/idx_products_active_stock_name_pg/.test(line) ? [plan[i + 1]] : []))
  assert.ok(walks.every((next) => /^SCAN \(subquery/.test(next)), `a walk gives its rows in order, only the short list is sorted: ${walks.join(' | ')}`)
  console.log('ok  the plan reads the catalogue once and walks the index for the first products')

  for (const [label, edit] of Object.entries({
    'inactive products with stock forgotten': ['p.is_active < 1 OR p.is_active > 1 OR p.is_active IS NULL', 'p.is_active > 1'],
    'a product with no quantity forgotten': ['+p.is_active = 1', '+p.is_active = 1 AND p.stock_quantity IS NOT NULL'],
    'out-of-stock products take the whole list from the low ones': ["'MAX(0, MIN(@itemLimit - outs, lows))'", "'MIN(@itemLimit, 0)'"].map((s) => s.replaceAll("'", '"')),
    'a product under both limits counted twice': ['(${qty} > ${out} AND ${qty} <= ${lowThresholdSql})', '(${qty} <= ${lowThresholdSql})'],
    'low before out': ['ORDER BY is_out DESC', 'ORDER BY is_out ASC'],
    'equal quantities not in name order': ['stock_quantity ASC, name ASC, id ASC\n', 'stock_quantity ASC, id ASC\n'],
    'the totals without the inactive ones': ['+ (SELECT COUNT(*) FROM apart WHERE is_out = 1)', '+ 0'],
  })) {
    const wrong = await differences(await load(edit))
    assert.ok(wrong.differing > 0, `control not caught: ${label}`)
    console.log(`ok  control caught: ${label} (${wrong.differing} of ${wrong.compared} lists differ)`)
  }
  console.log('PASS test-low-stock-list-pure')
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
