// Owner, 19-20 Oct 2026: the supplier of a product is changed only with products:supplier. The first lane
// (868/862/876) gated PUT /products/:id, the backfill route and review approval; the independent review found two more
// writers on the PRODUCTS side still open to a role holding only Edit / Manage lookups:
//
//   POST /api/products/lookups/replace type=supplier   rewrites products.supplier on every matching product
//   undo/redo of supplier.backfill                      replayed with products:edit alone
//
// The real products route over the migrated schema (harness of test-product-resolve-choices-native.cjs), as a custom
// role that holds Products Full but has the supplier switch OFF, and as the same role with it left on.
// A generic product edit has no server applier: its Undo/Redo is the client re-sending PUT /products/:id, which the
// existing gate refuses -- the last check pins that.
//
// Run (from cloudflare/scripts): node test-supplier-writers-products-native.cjs
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
// That harness drops the audit rows; here they are part of the write, so the real module is put in its place.
const AUDIT_STANDIN = "'../lib/audit': noAudit,"
const shared = fs.readFileSync(path.join(__dirname, 'test-product-resolve-choices-native.cjs'), 'utf8').split('async function main() {')[0]
if (shared.split(AUDIT_STANDIN).length !== 2) throw new Error('the products route of the shared harness no longer takes its audit module as expected')
const harnessBase = shared.replace(AUDIT_STANDIN, () => "'../lib/audit': load('lib/audit.ts', { './db': { getDb: () => adapter } }),")
const checks = `
const { seedStockFixture } = require("./harness/seed-stock-fixture.cjs")
async function main() {
  const asUser = (id, own) => ({ id, username: 'u' + id, name: 'u' + id, role_code: 'manager', permissions: JSON.stringify(own) })
  // Every role here sees suppliers: what is measured is the right to change one.
  const NO_SUPPLIER = asUser(31, { products: true, product_supplier_view: true, 'products:supplier': false })
  const WITH_SUPPLIER = asUser(32, { products: true, product_supplier_view: true })
  const LOOKUPS_NO_SUPPLIER = asUser(33, { products: true, product_supplier_view: true, 'products:manage_lookups': true, 'products:supplier': false })
  const SUPPLIER_CODE = 'product_supplier_edit_required'
  const seedSuppliers = () => {
    state.native.db.exec("UPDATE products SET supplier = 'Acme Trading' WHERE id IN (" + KEEP + ", " + M1 + ")")
    state.native.db.exec("UPDATE products SET brand = 'Glowy' WHERE id = " + M2)
  }
  const supplierOf = (id) => one('SELECT supplier FROM products WHERE id = ?', id).supplier

  await check('lookups/replace type=supplier needs products:supplier: refused with the stable code and no side effect without it, applied with it', async () => {
    fresh()
    seedSuppliers()
    for (const body of [
      { type: 'supplier', from: ['Acme Trading'], to: 'Acme Co' },
      { type: 'supplier', from: ['Acme Trading'], to: null },
    ]) {
      state.user = LOOKUPS_NO_SUPPLIER
      const before = dump()
      const refused = await request('POST', '/api/products/lookups/replace', body)
      assert.equal(refused.status, 403, JSON.stringify(body) + ' ' + JSON.stringify(refused.body))
      assert.equal(refused.body.code, SUPPLIER_CODE)
      assert.equal(dump(), before, 'a refused supplier lookup change writes nothing')
      assert.equal(supplierOf(KEEP), 'Acme Trading')
    }
    state.user = WITH_SUPPLIER
    const done = await request('POST', '/api/products/lookups/replace', { type: 'supplier', from: ['Acme Trading'], to: 'Acme Co' })
    assert.equal(done.status, 200, JSON.stringify(done.body))
    assert.equal(supplierOf(KEEP), 'Acme Co')
    assert.equal(supplierOf(M1), 'Acme Co')
  })

  await check('the other lookup kinds are NOT held to the supplier switch (control: the gate is scoped to type=supplier)', async () => {
    fresh()
    seedSuppliers()
    state.user = LOOKUPS_NO_SUPPLIER
    const done = await request('POST', '/api/products/lookups/replace', { type: 'brand', from: ['Glowy'], to: 'Glow Co' })
    assert.equal(done.status, 200, JSON.stringify(done.body))
    assert.equal(one('SELECT brand FROM products WHERE id = ?', M2).brand, 'Glow Co')
    assert.equal(supplierOf(KEEP), 'Acme Trading', 'a brand change leaves suppliers alone')
  })

  await check('undo/redo of supplier.backfill needs products:supplier on top of products:edit, at the one tier function the three history gates share', async () => {
    const applier = undoAppliers.resolveUndoApplier({ applier: 'supplier.backfill', snapshot_id: 1 })
    assert.ok(applier, 'the applier is registered')
    assert.equal(undoAppliers.applierPermissionTier(WITH_SUPPLIER, applier), 'full')
    assert.equal(undoAppliers.applierPermissionTier(NO_SUPPLIER, applier), 'none', 'Edit alone no longer replays a supplier attribution')
    assert.equal(undoAppliers.applierAlsoActionDenied(NO_SUPPLIER, applier), true)
    assert.equal(undoAppliers.applierAlsoActionDenied(WITH_SUPPLIER, applier), false)
    // Control: an applier with no extra action is unchanged by the supplier switch.
    const mergeApplier = undoAppliers.resolveUndoApplier({ applier: 'product.merge', snapshot_id: 1 })
    assert.equal(undoAppliers.applierAlsoActionDenied(NO_SUPPLIER, mergeApplier), false)
    assert.equal(undoAppliers.applierPermissionTier(NO_SUPPLIER, mergeApplier), undoAppliers.applierPermissionTier(WITH_SUPPLIER, mergeApplier))
  })

  await check('the backfill route itself stays gated server-side (lane 868): refused without products:supplier, reaches the writer with it', async () => {
    fresh()
    state.native.db.exec("INSERT INTO suppliers (id, name) VALUES (5, 'Acme Trading')")
    state.user = NO_SUPPLIER
    const before = dump()
    const refused = await request('POST', '/api/products/' + KEEP + '/suppliers/backfill', { supplierId: 5 })
    assert.equal(refused.status, 403, JSON.stringify(refused.body))
    assert.equal(refused.body.code, SUPPLIER_CODE)
    assert.equal(dump(), before)
    state.user = WITH_SUPPLIER
    const allowed = await request('POST', '/api/products/' + KEEP + '/suppliers/backfill', { supplierId: 5 })
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body))
  })

  await check('a received date that counts for another supplier by its name is not given away, ticked one by one or all together', async () => {
    fresh()
    state.native.db.exec("INSERT INTO suppliers (id, name) VALUES (5, 'Acme Trading'), (6, 'Beta')")
    seedStockFixture(state.native.db, () => { state.native.db.exec("INSERT INTO product_batches (id, variant_product_id, batch_key, received_at, supplier_name, is_active) VALUES "
      + "(9101, " + KEEP + ", 'n-1', '2026-10-01', ' bETA ', 1), (9102, " + KEEP + ", 'n-2', '2026-10-02', 'Unknown Co', 1)") })
    state.user = WITH_SUPPLIER
    const before = dump()
    for (const body of [{ supplierId: 5, batchIds: [9101] }, { supplierId: 5, batchIds: [9101, 9102] }, { supplierId: 5 }]) {
      const refused = await request('POST', '/api/products/' + KEEP + '/suppliers/backfill', body)
      assert.equal(refused.status, 409, JSON.stringify([body, refused.body]))
      assert.equal(refused.body.code, 'supplier_already_set')
      assert.match(refused.body.error, /bETA/)
      assert.equal(dump(), before, 'nothing was written')
    }
    const free = await request('POST', '/api/products/' + KEEP + '/suppliers/backfill', { supplierId: 5, batchIds: [9102] })
    assert.deepEqual([free.status, free.body.updated], [200, 1], JSON.stringify(free.body))
    const own = await request('POST', '/api/products/' + KEEP + '/suppliers/backfill', { supplierId: 6, batchIds: [9101] })
    assert.deepEqual([own.status, own.body.updated], [200, 1], JSON.stringify(own.body))
    assert.deepEqual(state.native.db.prepare('SELECT id, supplier_id FROM product_batches WHERE id IN (9101, 9102) ORDER BY id').all().map((row) => [row.id, row.supplier_id]), [[9101, 6], [9102, 5]])
  })

  const twoDates = () => {
    fresh()
    state.native.db.exec("INSERT INTO suppliers (id, name) VALUES (5, 'Acme Trading'), (6, 'Beta')")
    seedStockFixture(state.native.db, () => { state.native.db.exec("INSERT INTO product_batches (id, variant_product_id, batch_key, received_at, is_active) VALUES (9101, " + KEEP + ", 'n-1', '2026-10-01', 1), (9102, " + KEEP + ", 'n-2', '2026-10-02', 1)") })
    state.user = WITH_SUPPLIER
  }
  const save = (body) => request('POST', '/api/products/' + KEEP + '/suppliers/backfill', { supplierId: 5, batchIds: [9101, 9102], ...body })
  // The schema lets only a permitted stock write put a date out of use or move it to another product.
  const elsewhere = (sql) => seedStockFixture(state.native.db, () => { state.native.db.exec(sql) })
  const suppliersNow = () => state.native.db.prepare('SELECT id, supplier_id FROM product_batches WHERE id IN (9101, 9102) ORDER BY id').all().map((row) => [row.id, row.supplier_id])
  const written = () => ["undo_snapshots WHERE kind = 'supplier.backfill'", "action_history WHERE label LIKE 'Attributed%'", "audit_logs WHERE action = 'supplier_backfill'"].map((from) => one('SELECT COUNT(*) AS n FROM ' + from).n)

  await check('the write, its Undo and the audit row are there together, in the history of the Products page', async () => {
    twoDates()
    const done = await save()
    assert.deepEqual([done.status, done.body.updated], [200, 2], JSON.stringify(done.body))
    assert.deepEqual([suppliersNow(), written()], [[[9101, 5], [9102, 5]], [1, 1, 1]])
    const line = one("SELECT * FROM action_history WHERE id = " + Number(done.body.actionHistoryId))
    assert.deepEqual([line.scope, line.entity, line.entity_id, line.status], ['products', 'product', String(KEEP), 'undoable'])
    const kept = JSON.parse(one('SELECT payload_json AS p FROM undo_snapshots WHERE id = ' + JSON.parse(line.undo_payload).snapshot_id).p)
    assert.deepEqual([kept.productId, kept.supplierId, kept.lots], [KEEP, 5, [{ id: 9101, prevSupplierId: null, prevSupplierName: null }, { id: 9102, prevSupplierId: null, prevSupplierName: null }]])
  })

  await check('no audit row, no supplier: when one part of the write fails, nothing of it stays', async () => {
    twoDates()
    state.native.db.exec("CREATE TRIGGER no_audit BEFORE INSERT ON audit_logs WHEN NEW.action = 'supplier_backfill' BEGIN SELECT RAISE(ABORT, 'no audit'); END")
    const failedSave = await save().catch((error) => ({ status: 500, body: String(error) }))
    state.native.db.exec('DROP TRIGGER no_audit')
    assert.equal(failedSave.status, 500, JSON.stringify(failedSave.body))
    assert.deepEqual([suppliersNow(), written()], [[[9101, null], [9102, null]], [0, 0, 0]])
    assert.equal((await save()).status, 200, 'the same save goes through afterwards')
  })

  await check('a list with something that is no id is refused, not shortened', async () => {
    twoDates()
    for (const batchIds of [[9101, 'x'], ['x'], [9101, 0], [9101, 1.5], [9101, null]]) {
      assert.equal((await save({ batchIds })).status, 400, JSON.stringify(batchIds))
    }
    assert.deepEqual([suppliersNow(), written()], [[[9101, null], [9102, null]], [0, 0, 0]])
  })

  await check('a date that gets a supplier between the read and the write stops the whole write', async () => {
    twoDates()
    const batch = state.native.batch
    let raced = 0
    state.native.batch = function (statements) { raced += 1; state.native.db.exec("UPDATE product_batches SET supplier_id = 6, supplier_name = 'Beta' WHERE id = 9102"); return batch.call(this, statements) }
    const refused = await save()
    state.native.batch = batch
    assert.equal(raced, 1)
    assert.deepEqual([refused.status, refused.body.code], [409, 'supplier_already_set'], JSON.stringify(refused.body))
    assert.deepEqual([suppliersNow(), written()], [[[9101, null], [9102, 6]], [0, 0, 0]], 'no Undo line for a write that did not happen')
  })

  await check('a date that a product merge moves between the read and the write stops the whole write', async () => {
    twoDates()
    const batch = state.native.batch
    state.native.batch = function (statements) { elsewhere('UPDATE product_batches SET variant_product_id = ' + M1 + ' WHERE id = 9102'); return batch.call(this, statements) }
    const refused = await save()
    state.native.batch = batch
    assert.equal(refused.status, 409, JSON.stringify(refused.body))
    assert.deepEqual([suppliersNow(), written()], [[[9101, null], [9102, null]], [0, 0, 0]])
  })

  await check('the answer of the write is lost and the database helper repeats it: saved once, and the answer says saved', async () => {
    twoDates()
    const batch = state.native.batch
    state.native.batch = async function (statements) { await batch.call(this, statements); return batch.call(this, statements) }
    const done = await save()
    state.native.batch = batch
    assert.deepEqual([done.status, done.body.success, done.body.updated], [200, true, 2], JSON.stringify(done.body))
    assert.deepEqual([suppliersNow(), written()], [[[9101, 5], [9102, 5]], [1, 1, 1]])
    const again = await save()
    assert.deepEqual([again.status, again.body.already, written()], [200, true, [1, 1, 1]], 'the page sends it again: nothing more is written')
    twoDates()
    state.native.batch = async function (statements) { await batch.call(this, statements); elsewhere('UPDATE product_batches SET is_active = 0 WHERE id = 9102'); return batch.call(this, statements) }
    const thenPutAway = await save()
    state.native.batch = batch
    assert.deepEqual([thenPutAway.status, suppliersNow(), written()], [200, [[9101, 5], [9102, 5]], [1, 1, 1]], 'saved is saved, also when a date is put out of use right after')
  })

  await check('ticked dates are written together or not at all: one is taken or gone before the save', async () => {
    twoDates()
    state.native.db.exec("UPDATE product_batches SET supplier_id = 6, supplier_name = 'Beta' WHERE id = 9102")
    const taken = await save()
    assert.deepEqual([taken.status, taken.body.code, suppliersNow(), written()], [409, 'supplier_already_set', [[9101, null], [9102, 6]], [0, 0, 0]], JSON.stringify(taken.body))
    twoDates()
    elsewhere('UPDATE product_batches SET is_active = 0 WHERE id = 9102')
    for (const batchIds of [[9101, 9102], [9101, 999999]]) {
      const gone = await save({ batchIds })
      assert.deepEqual([gone.status, gone.body.code, suppliersNow(), written()], [409, 'received_date_gone', [[9101, null], [9102, null]], [0, 0, 0]], JSON.stringify(gone.body))
    }
    const all = await save({ batchIds: undefined })
    assert.deepEqual([all.status, all.body.updated, suppliersNow()], [200, 1, [[9101, 5], [9102, null]]], 'a page opened before the update sends no list: every date in use without a supplier')
  })

  await check('a generic product edit is replayed by the client as PUT /products/:id, so its Undo/Redo meets the same supplier gate', async () => {
    fresh()
    seedSuppliers()
    state.user = NO_SUPPLIER
    const stored = one('SELECT updated_at FROM products WHERE id = ?', KEEP)
    const before = dump()
    const refused = await request('PUT', '/api/products/' + KEEP, { supplier: 'Restored Supplier', expected_updated_at: stored.updated_at })
    assert.equal(refused.status, 403, JSON.stringify(refused.body))
    assert.equal(refused.body.code, SUPPLIER_CODE)
    assert.equal(dump(), before)
    assert.equal(undoAppliers.resolveUndoApplier({ entity: 'product', scope: 'product' }), null, 'no server applier replays a generic product edit')
  })

  console.log(failed ? '\\n' + failed + ' check(s) failed' : '\\nall checks passed')
  process.exitCode = failed ? 1 : 0
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
`
const runner = new Module(__filename, module)
runner.filename = __filename
runner.paths = module.paths
runner._compile(harnessBase + checks, __filename)
