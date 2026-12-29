'use strict'
// A shop that was used, with a row of every state that once could not be put back, goes the whole way through the whole Worker: backup, check, damage,
// restore, and every table of the backup is equal, row by row. The states come from the requests the app sends, not from rows written by hand; what only an
// older version could leave (a sale and a return from before the four-decimal money, that sale edited later) is written as that version left it.
//   - a sale paid later, a line added, a line replaced, a return, an exchange, stock corrected and moved, a note
//   - two merges of products: one whose cost still waits for a yes, one that needed none
//   - a branch that is closed and whose goods went to a branch with a higher number
// Control: without the rule of 0348 the check refuses this very set (the old sale that was edited), so the test sees that state.
// Run (from cloudflare/): node scripts/test-restore-used-shop-pure.cjs
const assert = require('node:assert/strict')
const { createExactShop, SHOP, STORE } = require('./harness/exact-shop.cjs')
const { ADMIN_PASSWORD } = require('./harness/exact-world.cjs')
const { makeFakeR2 } = require('./harness/fake_r2.cjs')
const { migrationNames } = require('./harness/restore_world.cjs')

/** Two products of one name: `known`: their stock was received at a recorded cost, so the merge needs no question. */
function twins(w, keep, name, known) {
  for (const [id, cost] of [[keep, 5], [keep + 1, 7]]) {
    w.raw.prepare("INSERT INTO products(id,name,barcode,unit,stock_quantity,selling_price_usd,cost_price_usd,cost_price_khr,is_active) VALUES(?,?,?,'pcs',4,9,?,?,1)").run(id, name, `77${id}`, cost, cost * 4100)
    w.raw.prepare('INSERT INTO product_batches(id,variant_product_id,batch_key,received_at,received_quantity,received_branch_id,unit_cost_usd,is_active,batch_number) VALUES(?,?,?,?,4,?,?,1,1)').run(id * 10, id, `lot-${id}`, '2026-09-01', SHOP, known ? cost : null)
    w.raw.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,?,4)').run(id * 10, SHOP)
    w.raw.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,?,4)').run(id, SHOP)
  }
}

async function main() {
  const shop = await createExactShop(), w = shop.world, cash = (usd) => [{ method: 'Cash', amount_usd: usd }]
  w.exec('PRAGMA foreign_keys = ON')
  // A backup says which updates its database had; without them it counts as an old one.
  w.exec('CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TEXT DEFAULT CURRENT_TIMESTAMP)')
  for (const name of migrationNames()) w.raw.prepare('INSERT OR IGNORE INTO d1_migrations(name) VALUES(?)').run(name)
  w.live().env.ASSETS = makeFakeR2()
  const did = (answer) => { assert.ok(answer.status < 300, JSON.stringify(shop.last).slice(0, 900)); return answer }
  const last = () => Number(w.row('SELECT MAX(id) AS id FROM sales').id)
  const sale = async () => did(await shop.sell({ items: [{ product: 101, quantity: 2 }], payment: cash(25), customer: 701 }))

  // As an older version left them.
  w.stockWrite(() => {
    w.exec(`INSERT INTO sales(id,receipt_number,branch_id,total_usd,subtotal_usd,amount_paid_usd,sale_status,created_at,updated_at) VALUES(1,'R-1',${SHOP},12,12,12,'completed','2026-03-01 02:00:00','2026-03-01 02:00:00');
      INSERT INTO sale_items(id,sale_id,product_id,product_name,quantity,applied_price_usd,total_usd,branch_id) VALUES(1,1,102,'Mint Balm',2,6,12,${SHOP});
      INSERT INTO returns(id,return_number,sale_id,branch_id,total_refund_usd,created_at,updated_at) VALUES(1,'RT-1',1,${SHOP},6,'2026-03-02 02:00:00','2026-03-02 02:00:00')`)
    twins(w, 301, 'Hand Cream', false)
    twins(w, 311, 'Foot Cream', true)
  })
  w.exec('UPDATE sales SET total_usd=12.34, calculated_total_usd=12.336, rounding_adjustment_usd=0.004 WHERE id=1')

  // A few days of work.
  did(await shop.sell({ items: [{ product: 102, quantity: 1 }], status: 'awaiting_payment', customer: 702 }))
  did(await shop.settle(last(), cash(4.75)))
  await sale(); did(await shop.addItems(last(), [{ product: 104, quantity: 1 }]))
  await sale(); did(await shop.replaceLine(last(), shop.saleItems(last())[0].id, { product: 102, quantity: 1 }))
  await sale(); did(await shop.returnItems(last(), [{ item: shop.saleItems(last())[0].id, quantity: 1 }]))
  await sale(); did(await shop.returnItems(last(), [{ item: shop.saleItems(last())[0].id, quantity: 1 }], { replacements: [{ product: 106, quantity: 1 }] }))
  did(await shop.setLot(103, SHOP, 1033, 29))
  did(await shop.transfer({ product: 101, from: SHOP, to: STORE, quantity: 1 }))
  did(await shop.call('POST', '/api/notes', { body: 'call the supplier' }))
  for (const keep of [301, 311]) did(await shop.call('POST', '/api/products/possible-duplicates/merge', { keepId: keep, mergeId: keep + 1, keep: true, stock: 'merge' }))
  w.exec("INSERT INTO branches(id,name,is_active,is_default) VALUES(21,'Old shop',0,0),(22,'New shop',1,0); UPDATE branches SET successor_branch_id=22 WHERE id=21")

  // The states are really there.
  const n = (sql) => Number(w.row(sql).n)
  const reviews = "FROM audit_logs WHERE action='cost_override' AND json_extract(details,'$.cost_review.kind')='merge'"
  assert.deepEqual({
    editedOldSale: n('SELECT COUNT(*) AS n FROM sales WHERE money_precision_version=0 AND calculated_total_usd IS NOT NULL'), oldReturn: n('SELECT COUNT(*) AS n FROM returns WHERE money_precision_version=0'),
    openCosts: n('SELECT COUNT(*) AS n FROM products WHERE cost_review_key IS NOT NULL'), successor: n('SELECT COUNT(*) AS n FROM branches WHERE successor_branch_id > id'),
  }, { editedOldSale: 1, oldReturn: 1, openCosts: 1, successor: 1 })
  assert.ok(n(`SELECT COUNT(*) AS n ${reviews}`) >= 1, 'the merge left its question in the history')

  const ask = (body) => shop.call('POST', '/api/backups', { currentPassword: ADMIN_PASSWORD, ...body })
  const set = did(await ask({ type: 'export-cloudflare' })).json.item.result.backupKey
  const tables = Object.keys(JSON.parse(w.live().env.ASSETS._text(set)).tables)
  const all = () => Object.fromEntries(tables.map((table) => [table, w.rows(`SELECT * FROM "${table}" ORDER BY rowid`).map((row) => ({ ...row }))]))
  const before = all(), dry = async () => did(await ask({ type: 'import-folder', sourceDir: set, dryRun: true })).json.item.result.validation
  assert.deepEqual([(await dry()).restorable, (await dry()).restoreError], [true, undefined])

  w.stockWrite(() => w.exec("DELETE FROM sale_items WHERE id%2=0; UPDATE customers SET name='damaged'; UPDATE products SET name='damaged' WHERE id=302"))
  const back = await ask({ type: 'import-folder', sourceDir: set })
  assert.equal(back.status, 200, back.text.slice(0, 900))
  w.exec("DELETE FROM audit_logs WHERE action='restore'")
  const after = all()
  for (const table of tables) {
    // The row of the backup itself was written after its set was closed.
    const wanted = table === 'audit_logs' ? before[table].filter((row) => !(row.action === 'create' && row.entity === 'backup')) : before[table]
    assert.deepEqual(after[table], wanted, table)
  }
  assert.equal(w.raw.prepare('PRAGMA foreign_key_check').all().length, 0)
  assert.equal(n("SELECT COUNT(*) AS n FROM system_flags WHERE key='maintenance'"), 0)
  assert.equal(n('SELECT COUNT(*) AS n FROM products WHERE cost_review_key IS NOT NULL'), 1, 'the cost still waits for its yes')
  // The shop goes on working on what came back.
  await sale(); did(await shop.returnItems(last(), [{ item: shop.saleItems(last())[0].id, quantity: 1 }]))

  const guard = w.row("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='sales_money_precision_insert'").sql
  const strict = guard.replace(/AND NOT EXISTS\s*\([^()]*(?:\([^()]*(?:\([^()]*\)[^()]*)*\)[^()]*)*'restore'[^()]*\)/, '')
  assert.notEqual(strict, guard, 'the rule was made strict')
  w.exec('DROP TRIGGER sales_money_precision_insert')
  w.exec(strict)
  assert.equal((await dry()).restoreErrorCode, 'restore_rows_refused', 'control: the old sale is really in this set')
  console.log(`PASS a used shop comes back whole: ${tables.length} tables, ${Object.values(before).reduce((sum, rows) => sum + rows.length, 0)} rows equal; ${shop.requests} requests`)
}
main().catch((error) => { console.error(String(error?.stack || error).slice(0, 4000)); process.exitCode = 1 })
