// Migration 0339_product_list_order_indexes.sql on the real chain: four indexes and nothing else.
//
//   1. PRE: none of the four exists before it. POST: exactly these four are added; no table, trigger or stored row changes; running it twice changes nothing.
//   2. It goes on over rows that would break a stricter index: expiry texts 'now', '', '2026-13-45', a number, Khmer, NULL. The same texts can still be saved afterwards.
//   3. Each index is used by the question it was made for, without statistics.
//   4. The file holds four plain statements, no ANALYZE, and its written recovery takes all four away again.
//
// Run: node scripts/test-migration-0339-list-order-indexes-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Database = require('better-sqlite3')
const { loadAll } = require('./harness/load_migrations.cjs')

const file = path.join(__dirname, '..', 'migrations', '0339_product_list_order_indexes.sql')
const sql = fs.readFileSync(file, 'utf8')
const NAMES = ['idx_product_batches_expiry_day', 'idx_products_discount_enabled', 'idx_products_list_order', 'idx_products_long_expiry_alert']

const db = new Database(':memory:')
for (const migration of loadAll({ through: 338 })) db.exec(migration)
db.exec("INSERT OR REPLACE INTO system_flags (key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')")
const EXPIRIES = ['2026-12-31', '2027-01-05T00:00:00Z', 'now', '', '2026-13-45', 20271231, 'ថ្ងៃ', null, 'NOW ', '2029']
const product = db.prepare('INSERT INTO products (id, name, is_active, parent_id, discount_enabled, expiry_alert_days) VALUES (?, ?, ?, ?, ?, ?)')
const lot = db.prepare('INSERT INTO product_batches (id, variant_product_id, batch_key, expiry_date) VALUES (?, ?, ?, ?)')
for (let id = 1; id <= 60; id += 1) {
  product.run(id, `Product ${id % 40}`, id % 7 ? 1 : 0, id % 11 ? null : id - 1, id % 13 ? 0 : 1, id % 9 ? null : 45)
  lot.run(id, id, `B${id}`, EXPIRIES[id % EXPIRIES.length])
}
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all().map((row) => row.name)
const rows = () => Object.fromEntries(tables.map((name) => [name, JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())]))
const schema = () => new Map(db.prepare("SELECT type || ' ' || name AS key, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all().map((row) => [row.key, row.sql]))

// 1 and 2
const [rowsBefore, schemaBefore] = [rows(), schema()]
for (const name of NAMES) assert.ok(!schemaBefore.has(`index ${name}`), `${name} is new`)
db.exec(sql)
const after = schema()
assert.deepEqual([...after.keys()].filter((key) => !schemaBefore.has(key)).sort(), NAMES.map((name) => `index ${name}`))
for (const [key, text] of schemaBefore) assert.equal(after.get(key), text, `${key} is unchanged`)
assert.deepEqual(rows(), rowsBefore, 'no stored row changes')
db.exec(sql)
assert.deepEqual([...schema()], [...after], 'a second run changes nothing')
for (const [index, text] of EXPIRIES.entries()) lot.run(100 + index, 1, `C${index}`, text)
assert.equal(db.pragma('integrity_check', { simple: true }), 'ok')
console.log(`ok  four indexes are added over ${tables.length} tables, no row changes, and every expiry text can still be saved`)

// 3
const plan = (statement) => db.prepare(`EXPLAIN QUERY PLAN ${statement}`).all().map((row) => row.detail).join(' | ')
for (const [name, statement] of Object.entries({
  idx_products_list_order: "SELECT name_key FROM products INDEXED BY idx_products_list_order WHERE is_active = 1 AND parent_id IS NULL AND name_key > '' ORDER BY name_key",
  idx_products_discount_enabled: 'SELECT MIN(discount_starts_at) FROM products WHERE discount_enabled = 1',
  idx_product_batches_expiry_day: "SELECT id FROM product_batches WHERE expiry_date GLOB '[12][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]*' AND substr(expiry_date, 1, 10) <= '2026-12-31'",
  idx_products_long_expiry_alert: 'SELECT id FROM products WHERE expiry_alert_days > 30',
})) {
  const text = plan(statement)
  assert.ok(text.includes(name) && !/USE TEMP B-TREE|SCAN \w+(?! USING)/.test(text), `${name}: ${text}`)
}
console.log('ok  each question is answered from its index')

// 4
const body = sql.replace(/^--.*$/gm, '')
assert.deepEqual(body.split(';').map((part) => part.trim()).filter(Boolean).map((part) => /^CREATE INDEX IF NOT EXISTS (\w+) ON (products|product_batches) \(/.exec(part)?.[1]).sort(), NAMES)
assert.doesNotMatch(body, /ANALYZE|PRAGMA|INSERT|UPDATE|DELETE/i)
const recovery = [...sql.matchAll(/DROP INDEX IF EXISTS \w+;/g)].map((match) => match[0])
assert.equal(recovery.length, 4)
db.exec(recovery.join('\n'))
assert.deepEqual([...schema()], [...schemaBefore], 'the written recovery gives the old schema back')
console.log('ok  four plain statements, and the recovery takes them away')
console.log('PASS test-migration-0339-list-order-indexes-pure')
