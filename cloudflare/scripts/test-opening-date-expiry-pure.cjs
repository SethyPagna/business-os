// The expiry typed on a new product, or brought by an import, belongs on its opening received date too.
//   1. The four statements: each INSERT of an opening received date names expiry_date and does not store NULL.
//   2. The story: a product with an expiry in 5 days is sold out, a delivery with an expiry in 400 days arrives. Nothing expires soon, so the bell is quiet.
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { build } = require('esbuild')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const ROOT = path.join(__dirname, '..')
const day = (offset) => new Date(Date.now() + 7 * 3600e3 + offset * 86400e3).toISOString().slice(0, 10)

async function story(openingExpiry) {
  const out = await build({ stdin: { contents: "export * from './src/lib/expiryAlerts'", resolveDir: ROOT, loader: 'ts' }, bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'error' })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require)
  const world = openDb(loadAll())
  for (const { name } of world.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('products','product_batches','branch_batch_stock','branch_stock')").all()) world.db.exec(`DROP TRIGGER "${name}"`)
  world.db.exec('DELETE FROM branch_batch_stock; DELETE FROM product_batches; DELETE FROM products')
  world.db.prepare("INSERT INTO products (id, name, unit, is_active, stock_quantity, expiry_date) VALUES (1, 'Cream', 'pcs', 1, 5, ?)").run(day(5))
  const lot = world.db.prepare("INSERT INTO product_batches (id, variant_product_id, batch_key, received_at, expiry_date, is_active) VALUES (?, 1, ?, '2026-10-01', ?, 1)")
  lot.run(1, 'initial:1', openingExpiry)
  world.db.exec('INSERT INTO branch_batch_stock (batch_id, branch_id, quantity) VALUES (1, 1, 5)')
  const db = { prepare: (sql) => { const statement = world.prepare(sql); return { all: async (params) => statement.all(params) } } }
  const listed = async () => (await mod.exports.readExpiringProducts(db, { days: 30 }, 10)).rows.map((row) => [row.name, row.days_until_expiry])
  const opening = await listed()
  world.db.exec('UPDATE branch_batch_stock SET quantity = 0 WHERE batch_id = 1')
  lot.run(2, 'k2', day(400))
  world.db.exec('INSERT INTO branch_batch_stock (batch_id, branch_id, quantity) VALUES (2, 1, 5)')
  return { opening, later: await listed() }
}

async function main() {
  assert.deepEqual(await story(day(5)), { opening: [['Cream', 5]], later: [] }, 'with the expiry on the opening received date the bell is right both times')
  assert.deepEqual(await story(null), { opening: [['Cream', 5]], later: [['Cream', null]] }, 'control: without it the product is listed as a date to be checked, for no reason')
  console.log('ok  the story, and what goes wrong today')

  // Each place inserts an opening received date. `NULL` in the place of the expiry, or no such column at all, is the fault.
  const missing = []
  for (const [file, mark] of [['src/lib/productWrites.ts', "'initial:'||id"], ['src/lib/productWrites.ts', 'VALUES (@productId, @batchKey, @lotCode'], ['src/lib/importEngine.ts', 'VALUES (@batchId, @productId, @batchKey, @lotCode, NULL']]) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n')
    for (let at = text.indexOf(mark); at !== -1; at = text.indexOf(mark, at + 1)) {
      const insert = text.slice(text.lastIndexOf('INSERT INTO product_batches', at), text.indexOf('`', at))
      if (!/\bexpiry_date\b/.test(insert) || /@lotCode, NULL/.test(insert)) missing.push(`${file}:${text.slice(0, at).split('\n').length}`)
    }
  }
  assert.deepEqual(missing, [], 'these opening received dates are stored without an expiry')
  console.log('PASS test-opening-date-expiry-pure')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
