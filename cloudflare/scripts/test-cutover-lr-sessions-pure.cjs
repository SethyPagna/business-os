// CUTOVER-LR: POST /api/inventory/sessions (stock-in sessions) with lines addressed to a disabled branch. Same
// contract and fixtures as test-cutover-lr-adjust-pure.cjs (scripts/harness/cutover_lr_world.cjs). A line at an
// active branch in the same session is never relabelled.
//
// Run (from cloudflare/): node scripts/test-cutover-lr-sessions-pure.cjs
const assert = require('node:assert/strict')
function withoutProductAdmission(value) {
  const normalize = sql => sql.replace(/@[A-Za-z_]+|\?[0-9]*/g, '?').replace(/\s+/g, ' ').trim()
  const allowed = normalize(require('./harness/product_stock_guard.cjs').productStockGuardStatement([1], 'active').sql)
  const walk = entry => {
    if (Array.isArray(entry)) return entry.map(walk).filter(v => v !== undefined)
    let statement = entry
    if (typeof entry === 'string') { try { statement = JSON.parse(entry) } catch {} }
    if (statement && typeof statement.sql === 'string' && statement.sql.includes('$[product_has_stock]')) {
      const single = normalize("SELECT CASE WHEN EXISTS(SELECT 1 FROM products WHERE id=@productId AND is_active IS NOT 1) THEN json_extract('[]','$[product_has_stock]') ELSE 1 END")
      const batch = normalize("SELECT CASE WHEN EXISTS(SELECT 1 FROM product_batches pb JOIN products p ON p.id=pb.variant_product_id WHERE pb.id=@batchId AND p.is_active IS NOT 1) THEN json_extract('[]','$[product_has_stock]') ELSE 1 END")
      assert.ok([allowed, single, batch].includes(normalize(statement.sql)), 'only exact active-product admission guards may differ from historical SQL: '+statement.sql)
      const bound = Array.isArray(statement.params) ? statement.params[0] : statement.params.productIds
      const ids = bound === undefined ? [Number(statement.params.productId ?? statement.params.batchId)] : (typeof bound === 'number' ? [bound] : JSON.parse(bound))
      assert.ok(ids.length && ids.every(id => Number.isSafeInteger(id) && id > 0), 'guard names real product identities')
      return undefined
    }
    return entry
  }
  return walk(value)
}


{
  const guard = require('./harness/product_stock_guard.cjs').productStockGuardStatement([1], 'active')
  assert.throws(()=>withoutProductAdmission([[{...guard, sql:guard.sql+'; DELETE FROM products'}]]), /only exact/, 'the comparison never ignores arbitrary business SQL')
  assert.deepEqual(withoutProductAdmission([[guard, {sql:'UPDATE products SET name=@name WHERE id=@id',params:{id:1,name:'Control'}}]]), [[{sql:'UPDATE products SET name=@name WHERE id=@id',params:{id:1,name:'Control'}}]])
  const db = new (require('better-sqlite3'))(':memory:')
  db.exec('CREATE TABLE products(id INTEGER,is_active INTEGER); INSERT INTO products VALUES(1,0)')
  assert.throws(()=>db.prepare(guard.sql).get(guard.params), /product_has_stock/, 'the admitted extra SQL really refuses removed products')
  db.exec('UPDATE products SET is_active=1')
  assert.doesNotThrow(()=>db.prepare(guard.sql).get(guard.params), 'present products remain admitted')
  db.close()
}

const W = require('./harness/cutover_lr_world.cjs')

const fresh = W.makeWorld(null)
const oracle = W.makeWorld(W.ORACLE)
const archivedAfter = W.makeWorld(W.AFTER)
const inventory = (world) => world.load('routes/inventory.ts').default

const line = (id, productId, branchId, extra = {}) => ({ line_id: id, kind: 'receive', product_id: productId, branch_id: branchId, quantity: 4, unit_cost_usd: 4, supplier_id: 5, supplier_name: 'Acme', received_date: '2026-10-03', ...extra })
const session = (key, items) => ({ client_request_id: key, mode: 'stock_in', items })

async function main() {
  await W.check('historical BEFORE/AFTER: a session preserves oracle business rows, receipts, history and undo snapshots across statement packing', async () => {
    for (const body of [session('cutover-lr-session-before', [line('a', 10, 2), line('c', 20, 1)]), session('cutover-lr-session-before-2', [line('b', 10, 2, { batch_id: 500, supplier_name: null, supplier_id: null })])]) {
    const dbNew = archivedAfter.build('before'); const dbOld = oracle.build('before')
    const capNew = []; const capOld = []
    const a = await W.call(inventory(archivedAfter), dbNew, 'POST', '/sessions', body, { capture: capNew, redirect: 1 })
    const b = await W.call(inventory(oracle), dbOld, 'POST', '/sessions', body, { capture: capOld })
    assert.equal(a.status, 200, JSON.stringify(a.body))
    assert.equal(W.normalised(a), W.normalised(b))
    withoutProductAdmission(capNew)
    withoutProductAdmission(capOld)
    const persisted = db => ['undo_snapshots','audit_logs'].map(table => [table, W.plain(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())])
    assert.equal(W.normalised(persisted(dbNew)), W.normalised(persisted(dbOld)))
    assert.equal(W.normalised(W.ledger(dbNew)), W.normalised(W.ledger(dbOld)))
    }
  })

  await W.check('after: a session with an Old Shop line asks, refuses invalid targets, writes nothing', async () => {
    const db = W.build('after')
    await W.assertRefusals(db, (redirect) => W.call(inventory(fresh), db, 'POST', '/sessions', session('cutover-lr-session-ask', [line('a', 10, 2), line('c', 20, 1)]), { redirect }), 'session')
  })

  await W.check('after: confirmed, the Old Shop lines land at LC Store (the folded lot on its survivor); the LC Store line is not relabelled', async () => {
    const db = W.build('after')
    const body = session('cutover-lr-session-ok', [line('b', 10, 2, { batch_id: 500, supplier_name: null, supplier_id: null, quantity: 1 }), line('c', 20, 1, { quantity: 2 })])
    const ok = await W.call(inventory(fresh), db, 'POST', '/sessions', body, { redirect: 1 })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    assert.deepEqual(W.movements(db).map((m) => [m.product_id, m.branch_id, m.addressed_branch_name, m.quantity, m.product_id === 10 ? m.batch_id : null]),
      [[10, 1, 'Old Shop', 1, 600], [20, 1, null, 2, null]])
    assert.equal(W.qty(db, 'branch_batch_stock', 'batch_id', 600, 1), 16, 'the top-up of folded lot 500 landed on survivor 600')
    assert.equal(W.qty(db, 'branch_stock', 'product_id', 10, 1), 16)
    const fresh2 = await W.call(inventory(fresh), db, 'POST', '/sessions', session('cutover-lr-session-new-lot', [line('a', 20, 2)]), { redirect: 1 })
    assert.equal(fresh2.status, 200, JSON.stringify(fresh2.body))
    const [newLot] = W.movements(db).slice(-1)
    assert.deepEqual([newLot.branch_id, newLot.addressed_branch_name, newLot.quantity], [1, 'Old Shop', 4])
    // A later stock-in is another purchase (owner, 27 Dec 2026): it opens its own lot, at LC Store.
    assert.equal(W.qty(db, 'branch_batch_stock', 'batch_id', newLot.batch_id, 1), 4, 'the Old Shop line lands at LC Store')
    assert.deepEqual(W.plain(db.prepare('SELECT DISTINCT branch_id FROM stock_session_members').all()), [{ branch_id: 1 }], 'the members (and the session undo) are at LC Store')
    assert.deepEqual(W.oldShop(db), [{ t: 'branch_batch_stock', k: 500, quantity: 0 }, { t: 'branch_stock', k: 10, quantity: 0 }])
    const replay = await W.call(inventory(fresh), db, 'POST', '/sessions', body)
    assert.equal(replay.body.replayed, true, 'the same request id replays the stored receipt')
  })

  await W.check('race: the target disabled between plan and commit aborts the session, nothing written', async () => {
    const db = W.build('after')
    W.seed(db, () => db.prepare("INSERT INTO branches(id,name,role,is_default,is_active) VALUES(3,'Annex','shop',0,1)").run())
    const before = W.ledger(db)
    const res = await W.callWith(inventory(fresh), W.raceBinding(db, () => W.seed(db, () => db.exec('UPDATE branches SET is_active=0 WHERE id=1'))), 'POST', '/sessions', session('cutover-lr-session-race', [line('a', 10, 2)]), 1)
    W.seed(db, () => db.exec('UPDATE branches SET is_active=1 WHERE id=1'))
    assert.equal(res.status, 409, JSON.stringify(res.body))
    assert.equal(res.body.code, 'branch_redirect_target_invalid', JSON.stringify(res.body))
    assert.equal(W.ledger(db), before)
  })

  W.done()
}

main().catch((error) => { console.error(error); process.exit(1) })
