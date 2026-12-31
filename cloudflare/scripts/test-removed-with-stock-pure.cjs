// lib/removedStock.ts: the removed products that still hold stock are looked up once an hour and handed to the bell and the Dashboard, instead of asking every removed product on each answer.
//
//   1. Why an hour is safe: the database refuses every write that would make a removed product hold stock. Thirteen such writes on the real chain of migrations, each refused by its trigger; with the
//      trigger taken away the same write goes through and the lookup finds the product (so the test would see a gap).
//   2. The lookup finds each kind of leftover stock: the product's own figure, a branch, a received date, a damaged lot.
//   3. It runs once an hour for one data epoch, again for the next epoch (a restore), never trusts an unreadable list, and answers null (ask every product) without an epoch or past 500 products.
//   4. A listed product is judged as it is now: put back on sale or sold out, it is not counted twice and not counted at all.
//
// Run: node scripts/test-removed-with-stock-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const path = require('node:path')
const { build } = require('esbuild')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const ROOT = path.join(__dirname, '..')
const world = openDb(loadAll())
const base = world.db
let epoch = 'e1'
async function load() {
  const plugin = { name: 'stubs', setup(b) {
    b.onResolve({ filter: /^\.\/(db|readSwitches)$/ }, (args) => ({ path: args.path, namespace: 'stub' }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({ contents: args.path === './db' ? 'export const getDb = (env) => env.db' : 'export const readDataEpoch = async (env) => env.epoch()' }))
  } }
  const out = await build({ stdin: { contents: "export * from './src/lib/removedStock'; export { lowStockListSql, readLowStockList } from './src/lib/lowStockList'", resolveDir: ROOT, loader: 'ts' }, bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'error', plugins: [plugin] })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require)
  return mod.exports
}

async function main() {
  const lib = await load()
  const triggers = new Map(base.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%_0242'").all().map((row) => [row.name, row.sql]))
  base.exec("INSERT OR REPLACE INTO system_flags (key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')")
  const found = () => base.prepare(lib.REMOVED_WITH_STOCK_SQL).all().map((row) => row.id)

  // 1 and 2. Product 1 is on sale with stock everywhere, 2 is removed and empty, 3 is on sale and empty.
  base.exec(`INSERT INTO products (id, name, is_active, stock_quantity) VALUES (1, 'On sale', 1, 5), (2, 'Removed', 0, 0), (3, 'Empty', 1, 0);
    INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (1, 1, 5), (2, 1, 0);
    INSERT INTO product_batches (id, variant_product_id, batch_key) VALUES (11, 1, 'a'), (12, 2, 'b'), (13, 2, 'c');
    INSERT INTO branch_batch_stock (batch_id, branch_id, quantity) VALUES (11, 1, 5), (12, 1, 0);
    INSERT INTO damaged_stock_lots (id, product_id, quantity, quantity_remaining) VALUES (21, 2, 1, 0);`)
  assert.deepEqual(found(), [])
  const WRITES = [
    ['product_deactivate_stock_0242', 'UPDATE products SET is_active = 0 WHERE id = 1', 1],
    ['product_deactivate_stock_0242', 'UPDATE products SET is_active = NULL WHERE id = 1', 1],
    ['product_insert_stock_0242', "INSERT INTO products (id, name, is_active, stock_quantity) VALUES (4, 'New', 0, 2)", 4],
    ['product_cache_stock_0242', 'UPDATE products SET stock_quantity = 3 WHERE id = 2', 2],
    ['branch_stock_insert_active_0242', 'INSERT INTO branch_stock (product_id, branch_id, quantity) VALUES (2, 2, 1)', 2],
    ['branch_stock_update_active_0242', 'UPDATE branch_stock SET quantity = 4 WHERE product_id = 2', 2],
    ['branch_stock_update_active_0242', 'UPDATE branch_stock SET product_id = 2, branch_id = 2 WHERE product_id = 1', 2],
    ['batch_stock_insert_active_0242', 'INSERT INTO branch_batch_stock (batch_id, branch_id, quantity) VALUES (13, 1, 1)', 2],
    ['batch_stock_update_active_0242', 'UPDATE branch_batch_stock SET quantity = 2 WHERE batch_id = 12', 2],
    ['batch_product_active_0242', 'UPDATE product_batches SET variant_product_id = 2 WHERE id = 11', 2],
    ['damaged_stock_insert_active_0242', 'INSERT INTO damaged_stock_lots (id, product_id, quantity, quantity_remaining) VALUES (22, 2, 1, 1)', 2],
    ['damaged_stock_update_active_0242', 'UPDATE damaged_stock_lots SET quantity_remaining = 1 WHERE id = 21', 2],
  ]
  const others = base.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name NOT LIKE '%_0242'").all()
  for (const [name, write, id] of WRITES) {
    assert.throws(() => base.exec(write), /product_has_stock|stock_|transfer|lot|batch/, `${name}: ${write}`)
    assert.deepEqual(found(), [], name)
    // Without this guard, and without the other stock guards that would refuse first, the write goes through and the lookup sees it.
    base.exec('BEGIN')
    for (const guard of others) base.exec(`DROP TRIGGER "${guard.name}"`)
    assert.throws(() => base.exec(write), /product_has_stock/, `${name} alone refuses: ${write}`)
    base.exec(`DROP TRIGGER "${name}"`)
    base.exec(write)
    assert.deepEqual(found(), [id], `found without ${name}: ${write}`)
    base.exec('ROLLBACK')
  }
  // The two that keep a row from coming back under the feet of its stock: a batch row for a removed product that already has stock under its number, and the deletion of a product with stock.
  const covered = new Set(WRITES.map(([name]) => name))
  assert.deepEqual([...triggers.keys()].filter((name) => !covered.has(name)).sort(), ['batch_product_insert_active_0242', 'product_delete_stock_0242'])
  assert.throws(() => base.exec('DELETE FROM products WHERE id = 1'), /product_has_stock/)
  console.log(`ok  ${WRITES.length} writes that would leave stock on a removed product: each refused by its own trigger, and found by the lookup when that trigger is gone`)

  // 3. the kept list
  for (const name of [...triggers.keys(), ...others.map((guard) => guard.name)]) base.exec(`DROP TRIGGER "${name}"`)
  base.exec('UPDATE branch_stock SET quantity = 4 WHERE product_id = 2; UPDATE products SET stock_quantity = 4 WHERE id = 2')
  let asked = 0, clock = 0
  const kept = new Map(), puts = []
  const env = {
    epoch: () => epoch,
    db: { prepare: (sql) => ({ all: async (params) => { asked += 1; return world.prepare(sql).all(params) } }) },
    CACHE: {
      get: async (key) => { const entry = kept.get(key); return entry && entry.until > clock ? entry.text : null },
      put: async (key, text, { expirationTtl }) => { puts.push(key); kept.set(key, { text, until: clock + expirationTtl }) },
    },
  }
  const ask = async () => { const before = asked; const list = await lib.removedProductsWithStock(env); return [list, asked - before] }
  assert.deepEqual(await ask(), ['[2]', 1])
  assert.deepEqual(await ask(), ['[2]', 0])
  clock = 86_399; assert.deepEqual(await ask(), ['[2]', 0], 'one lookup a day: 28,573 rows each')
  clock = 86_400; assert.deepEqual(await ask(), ['[2]', 1], 'looked up again after a day')
  epoch = 'e2'; assert.deepEqual(await ask(), ['[2]', 1], 'a restore starts a new list')
  for (const text of ['{"a":1}', '[1,"x"]', '[1', '', 'null']) { kept.set('removed-with-stock:v1:e2', { text, until: 1e9 }); assert.deepEqual(await ask(), ['[2]', 1], `an unreadable list is not used: ${text}`) }
  epoch = null; assert.deepEqual(await ask(), [null, 0], 'no epoch: every removed product is asked')
  epoch = 'e3'
  const { get, put } = env.CACHE
  env.CACHE.get = async () => { throw new Error('KV') }; env.CACHE.put = async () => { throw new Error('KV') }
  const warn = console.warn; console.warn = () => {}
  assert.deepEqual(await ask(), ['[2]', 1], 'without KV it is looked up each time')
  delete env.CACHE
  assert.deepEqual(await ask(), [null, 0], 'without a KV binding every removed product is asked, and the bell answers')
  env.CACHE = { get, put }
  const { db: working } = env
  epoch = 'e5'; env.db = { prepare: () => ({ all: async () => { throw new Error('D1') } }) }
  assert.deepEqual(await ask(), [null, 0], 'a list that cannot be read: every removed product is asked')
  env.db = working; epoch = 'e3'
  console.warn = warn
  const many = base.prepare('INSERT INTO products (id, name, is_active, stock_quantity) VALUES (?, ?, 0, 1)')
  base.exec('BEGIN'); for (let id = 1000; id < 1499; id += 1) many.run(id, `Old ${id}`)
  assert.equal(JSON.parse((await ask())[0]).length, 500)
  many.run(2000, 'One more'); epoch = 'e4'
  assert.deepEqual(await ask(), [null, 1], 'too long to hand over: every removed product is asked')
  base.exec('ROLLBACK')
  console.log('ok  looked up once an hour, again after a restore, never from an unreadable list')

  // 4. judged as it is now
  const LOW = 'COALESCE(p.low_stock_threshold, 10)'
  const db = { prepare: (sql) => ({ all: async (params) => world.prepare(sql).all(params) }) }
  const shown = async (removed) => { const list = await lib.readLowStockList(db, LOW, 50, removed); return [list.rows.map((row) => row.id).sort(), list.outCount, list.lowCount] }
  assert.deepEqual(await shown('[2]'), [[1, 2, 3], 1, 2])
  assert.deepEqual(await shown('[2]'), await shown(null))
  base.exec('UPDATE products SET is_active = 1 WHERE id = 2')
  assert.deepEqual(await shown('[2]'), [[1, 2, 3], 1, 2], 'put back on sale: once')
  base.exec('UPDATE products SET is_active = 0, stock_quantity = 0 WHERE id = 2; UPDATE branch_stock SET quantity = 0 WHERE product_id = 2')
  assert.deepEqual(await shown('[2]'), [[1, 3], 1, 1], 'sold out: not listed')
  console.log('ok  a listed product is judged as it is now')
  console.log('PASS test-removed-with-stock-pure')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
