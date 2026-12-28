// Migration 0340_product_list_stamp.sql on the real chain: the database raises the version of the product list's order itself.
//
//   1. One system_flags row, three triggers and two indexes, nothing else; a second run changes nothing (the stamp stays); the written recovery gives the old schema back.
//   2. Complete: every column that the order reads (lib/productListOrder.ts, lib/promotionRulesSql.ts) is a column of the trigger, read from their own statements, so a new one cannot be forgotten.
//   3. Each such change, a new product and a deleted one raise the stamp; a save that repeats the same values, a price, a stock figure, a cost, a photo, a barcode do not.
//   4. A restore (maintenance mode 'restore') writes no stamp.
//   5. The writes it adds are counted: none for an unchanged save, at most two rows for a change.
//   6. The two indexes hold the expiry dates that cannot be read, and only those.
//
// Run: node scripts/test-migration-0340-product-list-stamp-pure.cjs
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Database = require('better-sqlite3')
const { build } = require('esbuild')
const { loadAll } = require('./harness/load_migrations.cjs')

const ROOT = path.join(__dirname, '..')
const sql = fs.readFileSync(path.join(ROOT, 'migrations', '0340_product_list_stamp.sql'), 'utf8')
const INDEXES = ['idx_product_batches_expiry_unreadable', 'idx_products_expiry_unreadable']
const NAMES = ['product_list_stamp_delete', 'product_list_stamp_insert', 'product_list_stamp_update']

async function orderSql() {
  const out = await build({ stdin: { contents: "export { listOrderStatements } from './src/lib/productListOrder'; export { productPromotedSql } from './src/lib/promotionRulesSql'; export { normalizePromotionRule } from './src/lib/promotionRules'", resolveDir: ROOT, loader: 'ts' }, bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'error' })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require)
  const rule = (extra) => mod.exports.normalizePromotionRule({ id: 1, title: 'R', rule_type: 'percent_off', percent_off: 5, is_active: 1, product_ids: '[]', ...extra })
  const promoted = mod.exports.productPromotedSql([rule({ scope_type: 'products', product_ids: '[7]' }), rule({ id: 2, scope_type: 'category', category: 'Lip' }), rule({ id: 3, scope_type: 'brand', brand: 'Beta' })], {})
  return ['name', 'newest'].flatMap((order) => [true, false].flatMap((discountOnly) => mod.exports.listOrderStatements(order, `CASE WHEN ${promoted} THEN 1 ELSE 0 END`, discountOnly))).join('\n')
}

async function main() {
  const db = new Database(':memory:')
  for (const migration of loadAll({ through: 339 })) db.exec(migration)
  db.exec("INSERT OR REPLACE INTO system_flags (key, value) VALUES ('stock_transaction_permit', 'legacy-separate-pool-v1')")
  const schema = () => new Map(db.prepare("SELECT type || ' ' || name AS key, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all().map((row) => [row.key, row.sql]))
  const flags = () => db.prepare("SELECT key, value FROM system_flags WHERE key <> 'product_list_stamp' ORDER BY key").all()
  const stamp = () => db.prepare("SELECT value FROM system_flags WHERE key = 'product_list_stamp'").get()?.value

  // 1
  const before = schema(), flagsBefore = flags()
  assert.equal(stamp(), undefined)
  db.exec(sql)
  const after = schema(), first = stamp()
  assert.match(first, /^[0-9a-f]{16}$/)
  assert.deepEqual([...after.keys()].filter((key) => !before.has(key)).sort(), [...INDEXES.map((name) => `index ${name}`), ...NAMES.map((name) => `trigger ${name}`)])
  for (const [key, text] of before) assert.equal(after.get(key), text, key)
  assert.deepEqual(flags(), flagsBefore)
  db.exec(sql)
  assert.deepEqual([[...schema()], stamp()], [[...after], first], 'a second run changes nothing')
  console.log('ok  one row, three triggers and two indexes')

  // 2
  const columns = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all('products').map((row) => row.name))
  const read = new Set([...(await orderSql()).matchAll(/\b([a-z_]+)\b/g)].map((match) => match[1]).filter((name) => columns.has(name)))
  const watched = new Set(/AFTER UPDATE OF ([\s\S]*?) ON products/.exec(after.get('trigger product_list_stamp_update'))[1].split(',').map((name) => name.trim()))
  const compared = new Set([...after.get('trigger product_list_stamp_update').matchAll(/OLD\.(\w+) IS NOT NEW\.\1/g)].map((match) => match[1]))
  assert.ok(read.size >= 14 && read.has('discount_ends_at') && read.has('parent_id') && read.has('brands'), [...read].join(' '))
  assert.deepEqual([...read].filter((name) => !watched.has(name)), [], 'the order reads a column that does not raise the stamp')
  assert.deepEqual([...watched].sort(), [...compared].sort(), 'each watched column is compared')
  console.log(`ok  the ${read.size} columns the order reads all raise the stamp`)

  // 3 and 5
  db.exec("INSERT INTO products (id, name, is_active, brand, category) VALUES (1, 'Rose', 1, 'Alpha', 'Face'), (2, 'Parent', 1, NULL, NULL)")
  const moves = (write) => { const old = stamp(), rows = db.prepare('SELECT total_changes() AS n').get().n; db.exec(write); return [stamp() !== old, db.prepare('SELECT total_changes() AS n').get().n - rows] }
  const CHANGES = {
    id: '3', name: "'Rosé'", is_active: '0', parent_id: '2', created_at: "'2026-01-01 00:00:00'", discount_enabled: '1', discount_type: "'fixed'", discount_percent: '5', discount_amount_usd: '1.5', discount_amount_khr: '5000',
    discount_starts_at: "'2027-01-01'", discount_ends_at: "'2027-02-01'", category: "'Lip'", categories: "'Lip||Face'", brand: "'Beta'", brands: "'Beta||Alpha'",
  }
  assert.deepEqual([...watched].filter((name) => name !== 'name_key' && !(name in CHANGES)), [])
  let id = 1
  for (const [column, value] of Object.entries(CHANGES)) {
    db.exec('BEGIN')
    assert.ok(moves(`UPDATE products SET ${column} = ${value} WHERE id = ${id}`)[0], column)
    if (column === 'id') id = 3
    assert.ok(!moves(`UPDATE products SET ${column} = ${column === 'id' ? id : value} WHERE id = ${id}`)[0], `${column} saved again as it is`)
    db.exec('ROLLBACK'); id = 1
  }
  assert.ok(moves("INSERT INTO products (id, name, is_active) VALUES (4, 'New', 1)")[0], 'a new product')
  assert.ok(moves('DELETE FROM products WHERE id = 4')[0], 'a deleted one')
  // A row put back whole, its name_key with it: no other trigger touches it, so the insert trigger alone raises the stamp.
  const whole = "INSERT INTO products (id, name, name_key, is_active) VALUES (4, 'Whole', 'whole', 1)"
  const once = (setUp) => { db.exec('BEGIN'); db.exec(setUp); const [raised] = moves(whole); db.exec('ROLLBACK'); return raised }
  assert.deepEqual([once(''), once('DROP TRIGGER product_list_stamp_insert')], [true, false], 'a product put back whole')
  for (const same of ['selling_price_usd = 9.5', 'selling_price_khr = 40000', 'stock_quantity = 3', 'stock_quantity = 0', "image_path = 'a.webp'", "barcode = '885'", "description = 'x'", "updated_at = '2026-12-27 00:00:00'", "name = 'Rose', category = 'Face', brand = 'Alpha', is_active = 1, selling_price_usd = 11"]) {
    assert.ok(!moves(`UPDATE products SET ${same} WHERE id = 1`)[0], `keeps the stamp: ${same}`)
  }
  // The rows a save writes with and without the triggers.
  const cost = (write) => { db.exec('BEGIN'); const n = moves(write)[1]; db.exec('ROLLBACK'); return n }
  const WRITES = ["UPDATE products SET name = 'Rose' WHERE id = 1", "UPDATE products SET name = 'Rose 2' WHERE id = 1", 'UPDATE products SET discount_enabled = 1 WHERE id = 1', 'UPDATE products SET is_active = 0 WHERE id = 1', "INSERT INTO products (name, is_active) VALUES ('X', 1)"]
  const withStamp = WRITES.map(cost)
  db.exec('SAVEPOINT bare')
  for (const name of NAMES) db.exec(`DROP TRIGGER ${name}`)
  const bare = WRITES.map((write) => { db.exec("SAVEPOINT one"); const n = moves(write)[1]; db.exec("ROLLBACK TO one; RELEASE one"); return n })
  db.exec('ROLLBACK TO bare; RELEASE bare')
  const more = withStamp.map((n, index) => n - bare[index])
  assert.equal(more[0], 0, 'an unchanged name writes nothing more')
  assert.ok(more.slice(1).every((n) => n >= 1 && n <= 2), `one or two rows more: ${more}`)
  console.log(`ok  each change raises it, nothing else does; rows written more: ${more.join(', ')}`)

  // 6. every text of the list is judged as SQLite's own date() judges its first ten signs
  const DATES = ['2026-12-31', '2026-02-30', '2026-01-15T09:00:00', '2026-01-15 09:00', '1999-01-01', '31/12/2026', '2026-19-39', '2026-00-10', '2026-10-00', '2026-10-32', '2026-1-5', '2029', '46387', 'soon', 'now', '3026-01-01', ' ', '', null]
  db.exec("INSERT INTO products (id, name, is_active) VALUES (50, 'Dated', 1)")
  const lot = db.prepare("INSERT INTO product_batches (variant_product_id, batch_key, received_at, expiry_date) VALUES (50, ?, '2026-01-01', ?)")
  DATES.forEach((text, index) => { lot.run(`b${index}`, text); if (text !== 'now') /* refused by the index of 0228 */ db.prepare("INSERT INTO products (id, name, is_active, expiry_date) VALUES (?, ?, 1, ?)").run(60 + index, `P ${index}`, text) })
  const unreadable = DATES.filter((text) => text?.trim() && !(/^[12]\d{3}-\d{2}-\d{2}/.test(text) && db.prepare('SELECT date(?) AS day').get(text.slice(0, 10)).day !== null))
  assert.equal(unreadable.length, 11)
  for (const [name, table] of [[INDEXES[0], 'product_batches'], [INDEXES[1], 'products']]) {
    const condition = /WHERE ([\s\S]*)$/.exec(after.get(`index ${name}`))[1], query = `SELECT expiry_date FROM ${table} INDEXED BY ${name} WHERE ${condition}`
    assert.deepEqual(db.prepare(query).all().map((row) => row.expiry_date).sort(), unreadable.filter((text) => table !== 'products' || text !== 'now').sort(), name)
  }
  db.exec('DELETE FROM product_batches; DELETE FROM products WHERE id >= 50')
  console.log(`ok  the indexes hold the ${unreadable.length} dates that cannot be read of ${DATES.length} texts`)

  // 4
  db.exec("INSERT OR REPLACE INTO system_flags (key, value) VALUES ('maintenance', '{\"mode\":\"restore\"}')")
  for (const write of ["INSERT INTO products (id, name, is_active) VALUES (5, 'Restored', 1)", "UPDATE products SET name = 'Restored 2' WHERE id = 5", 'DELETE FROM products WHERE id = 5']) assert.ok(!moves(write)[0], `in a restore: ${write}`)
  db.exec("DELETE FROM system_flags WHERE key = 'maintenance'")
  const recovery = [...sql.matchAll(/^-- .*$/gm)].map((match) => match[0].replace(/^--\s*(RECOVERY:)?/, '')).join(' ').match(/DROP (TRIGGER|INDEX) IF EXISTS \w+;|DELETE FROM system_flags WHERE key = 'product_list_stamp';/g)
  assert.equal(recovery.length, 6)
  db.exec(recovery.join('\n'))
  assert.deepEqual([[...schema()], stamp()], [[...before], undefined])
  console.log('ok  a restore writes no stamp, and the recovery takes it all away')
  console.log('PASS test-migration-0340-product-list-stamp-pure')
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
