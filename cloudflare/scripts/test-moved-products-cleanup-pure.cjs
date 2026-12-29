'use strict'
// The zero-stock clean-up over 215 products that all carry a transfer record (the live shop's figure), with this Worker and
// with the release before it on the migrated database.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const W = require('./harness/cutover_lr_world.cjs')

const IDS = Array.from({ length: 215 }, (_, i) => 5000 + i)
function shop() {
  const db = W.build('after')
  W.seed(db, () => {
    db.exec('PRAGMA foreign_keys=OFF')
    for (const id of IDS) {
      db.prepare("INSERT INTO products(id,name,is_active,stock_quantity) VALUES(?,?,1,0)").run([id, `Moved ${id}`])
      db.prepare("INSERT INTO transfer_operation_members(receipt_id,ordinal,source_product_id,destination_product_id,source_branch_id,destination_branch_id,quantity,untracked_quantity,source_snapshot,destination_snapshot,allocations_json) VALUES(1,?,?,?,1,2,1,1,'{}','{}','[]')").run([id, id, id])
    }
    db.exec('PRAGMA foreign_keys=ON')
  })
  return db
}

const RELEASE_BEFORE = '0667e970b'
const has = () => { try { execFileSync('git', ['cat-file', '-e', `${RELEASE_BEFORE}^{commit}`], { cwd: __dirname, stdio: 'ignore' }); return true } catch { return false } }

;(async () => {
  for (const [name, ref] of [['this Worker', null], ['the release before', RELEASE_BEFORE]]) {
    if (ref && !has()) { console.log(`SKIP ${name}: its commit is not in this checkout`); continue }
    const products = W.makeWorld(ref).load('routes/products.ts').default
    const db = shop()
    const swept = await W.call(products, db, 'POST', '/zero-quantity-delete', { ids: IDS })
    assert.equal(swept.status, 200, `${name}: ${JSON.stringify(swept.body).slice(0, 300)}`)
    assert.equal(swept.body.deletedCount, 215, name)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM products WHERE id>=5000 AND is_active=1').get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transfer_operation_members').get().n, 215)
    console.log(`PASS ${name}: 215 moved products leave the catalog, their records stay`)
  }
})().catch((error) => { console.error(error); process.exit(1) })
