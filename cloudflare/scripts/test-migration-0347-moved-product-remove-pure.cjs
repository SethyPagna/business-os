'use strict'
// 0347: a product a transfer record names may be removed. Nothing stored changes; its id and row stay fixed.
const assert = require('node:assert/strict')
const { openDb } = require('./harness/d1compat.cjs')
const { loadAll } = require('./harness/load_migrations.cjs')

const world = openDb(loadAll({ through: 346 }))
const db = world.db
db.exec('PRAGMA foreign_keys=OFF')
// Only the transfer triggers are under test; the stock-writer ones ask for an admitted transaction.
for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name NOT LIKE 'transfer_%'").all()) db.exec(`DROP TRIGGER "${name}"`)
db.exec("INSERT INTO products(id,name,is_active,stock_quantity) VALUES(9001,'Moved',1,0),(9002,'Other',1,0)")
db.exec("INSERT INTO transfer_operation_members(receipt_id,ordinal,source_product_id,destination_product_id,source_branch_id,destination_branch_id,quantity,untracked_quantity,source_snapshot,destination_snapshot,allocations_json) VALUES(1,0,9001,9001,1,2,1,1,'{}','{}','[]')")
const figures = () => JSON.stringify([db.prepare('SELECT COUNT(*) n, SUM(is_active=1) a FROM products').get(), db.prepare('SELECT * FROM transfer_operation_members').all()])
const off = () => db.exec('UPDATE products SET is_active=0 WHERE id=9001')

assert.throws(off, /immutable transfer provenance/, 'before 0347 the removal is refused')
const before = figures()
const all = loadAll({ through: 347 })
db.exec(all[all.length - 1])
assert.equal(figures(), before, '0347 changes no row')
assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name='transfer_product_identity_update'").get().sql, /UPDATE OF id ON products/)
off()
db.exec('UPDATE products SET is_active=1 WHERE id=9001')
assert.throws(() => db.exec('UPDATE products SET id=9100 WHERE id=9001'), /immutable transfer provenance/)
assert.throws(() => db.exec('DELETE FROM products WHERE id=9001'), /immutable transfer provenance/)
console.log('PASS test-migration-0347-moved-product-remove-pure')
