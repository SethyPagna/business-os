'use strict'
// Products "Change Branch": the server's own History entry puts back the same received dates, once. The page's former
// Undo (a transfer back naming no date) is shown beside it. Real Worker, every migration.
// Run (from cloudflare/): node scripts/test-stock-change-branch-native.cjs
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')

function harness() {
  const file = path.join(__dirname, 'test-al-stock-b-native.cjs')
  let text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  text = text.slice(0, text.indexOf('// FINDING B --'))
  const loaded = new Module(file, module)
  loaded.filename = file
  loaded.paths = Module._nodeModulePaths(__dirname)
  loaded._compile(text + '\nmodule.exports = { world, check, finish, executeRawStockTransaction }\n', file)
  return loaded.exports
}
const { world, check, finish, executeRawStockTransaction } = harness()

let seq = 0
/** Six units at LC Store on 9 Sep; four older ones (2 Sep) already at the other branch. */
async function seed(H) {
  const p = 900 + ++seq, older = p * 10 + 1, moved = p * 10 + 2
  await executeRawStockTransaction(H.db, [
    H.db.prepare('INSERT INTO products(id,name,barcode,stock_quantity,is_active) VALUES(?,?,?,10,1)').bind(p, 'Move ' + p, '55' + p),
    H.db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,1,6),(?,2,4)').bind(p, p),
    ...[[older, 2, '2026-09-02', 4], [moved, 1, '2026-09-09', 6]].flatMap(([id, branch, day, quantity], i) => [
      H.db.prepare('INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,batch_number,is_active) VALUES(?,?,?,?,?,?,1)').bind(id, p, 'K' + id, 'K' + id, day, i + 1),
      H.db.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,?,?)').bind(id, branch, quantity),
    ]),
  ])
  return { p, older, moved }
}
const dates = async (H, s) => (await H.q('SELECT s.batch_id l, s.branch_id b, s.quantity q FROM branch_batch_stock s JOIN product_batches d ON d.id=s.batch_id WHERE d.variant_product_id=? AND s.quantity<>0 ORDER BY 1,2', s.p)).map(r => [r.l === s.older ? '2 Sep' : '9 Sep', r.b, r.q])
const transfer = (H, from, to, s) => H.api('POST', '/api/branches/transfer', { fromBranchId: from, toBranchId: to, productId: s.p, quantity: 6, note: 'Bulk branch change', client_request_id: 'move_test_' + ++seq, transfer_provenance_version: 1 })
const START = [['2 Sep', 2, 4], ['9 Sep', 1, 6]]

async function main() {
  const H = await world()
  await H.db.prepare("UPDATE branches SET is_active=1, successor_branch_id=NULL, name='Shop' WHERE id=2").run()

  await check('M1', 'the former page Undo sends the older date back instead', 'F4', async t => {
    const s = await seed(H)
    t.eq('move', (await transfer(H, 1, 2, s)).status, 200)
    t.eq('page undo', (await transfer(H, 2, 1, s)).status, 200)
    t.note('after the former Undo: ' + JSON.stringify(await dates(H, s)))
    t.ok('the older date travelled', JSON.stringify(await dates(H, s)) !== JSON.stringify(START))
  })

  await check('M2', 'one bulk request; the server entry brings back the same dates, once', 'F4', async t => {
    const set = [await seed(H), await seed(H), await seed(H)]
    const request = { fromBranchId: 1, toBranchId: 2, reason: 'Bulk branch change', items: set.map(s => ({ productId: s.p, quantity: 6 })), client_request_id: 'move_bulk_' + ++seq, transfer_provenance_version: 1 }
    const done = await H.api('POST', '/api/branches/transfer-bulk', request)
    t.eq('moved', done.status, 200)
    t.note(`3 products: ${done.d1} statements`)
    t.eq('same id again moves nothing more', (await H.api('POST', '/api/branches/transfer-bulk', request)).body.replayed, true)
    const id = (await H.q1("SELECT MAX(id) id FROM action_history WHERE entity='stock_transfer'")).id
    const undo = () => H.api('POST', `/api/action-history/${id}/undo`, { require_applied: true, expected_generation: 0 })
    t.eq('undo', (await undo()).status, 200)
    for (const s of set) t.eq('same dates', await dates(H, s), START)
    await undo()
    for (const s of set) t.eq('a second Undo changes nothing', await dates(H, s), START)
    t.eq('generation', (await H.q1("SELECT json_extract(undo_payload,'$.generation') g FROM action_history WHERE id=?", id)).g, 1)
  })

  await check('M3', 'the zero-quantity add the page sent for a product with no stock is refused', 'F4', async t => {
    const s = await seed(H)
    const answer = await H.api('POST', '/api/inventory/adjust', { productId: s.p, type: 'add', quantity: 0, branchId: 2, reason: 'Bulk branch change', client_request_id: 'move_zero_' + ++seq })
    t.note('server answers ' + answer.status + ' ' + JSON.stringify(answer.body))
    t.ok('refused', answer.status >= 400, answer.status)
  })

  await H.dispose()
  finish('change-branch')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
