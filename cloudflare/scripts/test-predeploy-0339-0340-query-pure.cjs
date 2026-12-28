// ops/queries/predeploy-0339-0340-product-list.sql on the real migration chain: before 0339, after it and after 0340 it answers exactly what its header says, on a shop with products, received dates and
// movements, and the figures that must not move do not. The ops guard accepts it.
//
// Run: node scripts/test-predeploy-0339-0340-query-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const Database = require('better-sqlite3')
const { loadAll } = require('./harness/load_migrations.cjs')

const ROOT = path.join(__dirname, '..', '..')
const migration = (name) => fs.readFileSync(path.join(ROOT, 'cloudflare', 'migrations', name), 'utf8')

async function main() {
  const { loadQuery } = await import(pathToFileURL(path.join(ROOT, 'ops', 'scripts', 'ops-sql-guard.mjs')).href)
  const query = loadQuery('predeploy-0339-0340-product-list')
  const text = typeof query === 'string' ? query : query.sql ?? query.text
  const db = new Database(':memory:')
  for (const file of loadAll({ through: 338 })) db.exec(file)
  db.exec("INSERT OR REPLACE INTO system_flags (key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')")
  db.exec("INSERT INTO products (id, name, is_active, stock_quantity, expiry_date) VALUES (1, 'Cream', 1, 5, '31/12/2026'), (2, 'Serum', 1, 2.5, NULL), (3, 'Old', 0, 0, NULL)")
  db.exec("INSERT INTO product_batches (variant_product_id, batch_key, received_at, expiry_date, is_active) VALUES (1, 'a', '2026-10-01', '2027-01-02', 1), (2, 'b', '2026-10-01', NULL, 1)")
  db.exec("INSERT INTO inventory_movements (product_id, movement_type, quantity) VALUES (1, 'add', 5), (2, 'add', 2.5)")
  const read = () => db.prepare(text).get(), before = read()
  const still = { other_flags: before.other_flags, products: 3, active_products: 2, product_units: 7.5, received_dates: 2, movements: 2, movement_units: 7.5 }
  const expected = (i9, i10, triggers, rows, length) => ({ indexes_0339: i9, indexes_0340: i10, triggers_0340: triggers, stamp_rows: rows, stamp_length: length, ...still })
  assert.deepEqual(before, expected(0, 0, 0, 0, 0))
  db.exec(migration('0339_product_list_order_indexes.sql'))
  assert.deepEqual(read(), expected(4, 0, 0, 0, 0))
  db.exec(migration('0340_product_list_stamp.sql'))
  assert.deepEqual(read(), expected(4, 2, 3, 1, 16))
  // The header says the same as the answers above.
  const said = Object.fromEntries([...fs.readFileSync(path.join(ROOT, 'ops', 'queries', 'predeploy-0339-0340-product-list.sql'), 'utf8').matchAll(/(\w+) (\d+)\|(\d+)\|(\d+)/g)].map(([, name, ...values]) => [name, values.map(Number)]))
  assert.deepEqual(said, { indexes_0339: [0, 4, 4], indexes_0340: [0, 0, 2], triggers_0340: [0, 0, 3], stamp_rows: [0, 0, 1], stamp_length: [0, 0, 16] })
  console.log('PASS test-predeploy-0339-0340-query-pure')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
