const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
function seedFixture(raw, seed) {
  const value = seedStockFixture(raw, seed)
  assert.throws(() => raw.exec("INSERT INTO products(name) VALUES('unadmitted fixture probe')"), /stock_transaction_required/)
  return value
}
const assert = require('node:assert/strict')
const { loadRoute, seed, post } = require('./test-product-conflict-action-groups-sqlite.cjs')
const user = { id: 900, username: 'reviewer' }
const pause = () => new Promise((resolve) => setTimeout(resolve, 1100))

async function setup(single = false) {
  const { d1, groups } = seed(1)
  for (const id of [10002, 10003]) {
    seedFixture(d1.db, () => d1.db.prepare(`INSERT INTO products(id,name,name_key,barcode,category,brand,unit,is_active,is_group,stock_quantity,
      cost_price_usd,selling_price_usd,wholesale_price_usd,updated_at)
      VALUES(?, 'Third', 'third','700000','A','One','pcs',1,0,1,4,8,7,'2026-09-08 01:00:00')`).run(id))
    seedFixture(d1.db, () => d1.db.prepare('INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(?,1,1)').run(id))
  }
  groups[0].member_ids = [10000, 10001, 10002, 10003]
  if (single) groups[0].member_ids = [10000, 10001]
  seedFixture(d1.db, () => d1.db.prepare(`INSERT INTO products(id,name,is_active,parent_id,updated_at)
    VALUES(10004,'Unmerged child',1,10001,'2026-09-01 00:00:00')`).run())
  d1.db.prepare(`INSERT INTO promotion_rules(title,product_ids,updated_at)
    VALUES('Shared member offer','[10001,10002,10003]','2026-09-01 00:00:00')`).run()
  // Lots join when they are one purchase: the same received date, supplier, payment and due date (27 Dec 2026). So 99002 joins the
  // keeper's lot 99001 (the key is kept too, as before) and its sale and return allocations move with it: the races below need that.
  d1.db.exec(`UPDATE product_batches SET batch_key='receipt-a', received_at='2026-09-01', supplier_id=41, supplier_name='Supplier A',
      payment_status='paid', credit_due_date=NULL WHERE id=99002;
    INSERT INTO sales(id,branch_id) VALUES(17000,1);
    INSERT INTO sale_items(id,sale_id,product_id,quantity,branch_id) VALUES(17001,17000,10001,1,1);
    INSERT INTO sale_item_batch_allocations(id,sale_item_id,batch_id,branch_id,quantity) VALUES(17002,17001,99002,1,1);
    INSERT INTO returns(id,sale_id,branch_id) VALUES(17003,17000,1);
    INSERT INTO return_items(id,return_id,sale_item_id,product_id,quantity,branch_id) VALUES(17004,17003,17001,10001,1,1);
    INSERT INTO return_item_batch_allocations(id,return_item_id,sale_item_id,batch_id,branch_id,quantity)
      VALUES(17005,17004,17001,99002,1,1);`)
  const f = { d1, ...loadRoute(d1, true) }
  const preview = await post(f.app, { manifest_version: 1, resolution_version: 2,
    client_request_id: 'delayed_group_undo', merge_groups: groups, remove_rows: [] })
  assert.equal(preview.status, 200)
  const review = preview.body
  const final = await f.app.posts.get('/possible-duplicates/merge-batch/reviews/:reviewId/finalize')({
    env: {}, get: () => user, req: { param: () => review.review_id, json: async () => ({
      manifest_version: 1, resolution_version: 2, review_id: review.review_id, draft_digest: review.draft_digest,
      resolutions: [{ group_key: groups[0].group_key, keeper_id: 10000, barcode: { mode: 'canonical' },
        category_source_id: 10000, brand_source_id: 10000, unit_source_id: 10000 }],
    }) }, json: (body, status = 200) => ({ body, status }),
  })
  assert.equal(final.status, 200)
  const applied = await f.app.posts.get('/possible-duplicates/merge-batch')({ env: {}, get: () => user,
    executionCtx: { waitUntil() {} }, req: { json: async () => ({ review_id: review.review_id,
      manifest_digest: final.body.manifest_digest, client_request_id: review.review_id }) },
    json: (body, status = 200) => ({ body, status }),
  })
  assert.equal(applied.status, 200)
  assert.equal(applied.body.status, 'completed', JSON.stringify(applied.body))
  f.history = d1.db.prepare("SELECT id,undo_payload FROM action_history WHERE json_extract(undo_payload,'$.applier')='product.merge.group'").get()
  f.run = async (direction, generation) => {
    const pointer = JSON.parse(d1.db.prepare('SELECT undo_payload FROM action_history WHERE id=?').get(f.history.id).undo_payload)
    return f.undo.resolveUndoApplier(pointer).run(pointer, { env: {}, user, direction, historyId: f.history.id, generation })
  }
  f.state = () => JSON.stringify({ products: d1.db.prepare('SELECT * FROM products ORDER BY id').all(),
    stock: d1.db.prepare('SELECT * FROM branch_stock ORDER BY id').all(),
    snapshots: d1.db.prepare('SELECT * FROM undo_snapshots ORDER BY id').all(),
    history: d1.db.prepare('SELECT * FROM action_history ORDER BY id').all(),
    audits: d1.db.prepare('SELECT * FROM audit_logs ORDER BY id').all(),
    promotions: d1.db.prepare('SELECT * FROM promotion_rules ORDER BY id').all(),
    batches: d1.db.prepare('SELECT * FROM product_batches ORDER BY id').all(),
    batchStock: d1.db.prepare('SELECT * FROM branch_batch_stock ORDER BY id').all(),
    sales: d1.db.prepare('SELECT * FROM sale_items ORDER BY id').all(),
    returns: d1.db.prepare('SELECT * FROM return_items ORDER BY id').all(),
    allocations: d1.db.prepare('SELECT * FROM sale_item_batch_allocations ORDER BY id').all(),
    returnAllocations: d1.db.prepare('SELECT * FROM return_item_batch_allocations ORDER BY id').all(),
    movements: d1.db.prepare('SELECT * FROM inventory_movements ORDER BY id').all() })
  return f
}

async function main() {
  for (const single of [false, true]) {
    for (const [label, sql] of [
      ['cost/timestamp', "UPDATE products SET cost_price_usd=777,updated_at='2099-01-01' WHERE id=10000"],
      ['name', "UPDATE products SET name='Concurrent' WHERE id=10000"],
      ['barcode', "UPDATE products SET barcode='NEW-CODE' WHERE id=10000"],
      ['parent', 'UPDATE products SET parent_id=10003 WHERE id=10000'],
      ['branch quantity', 'UPDATE branch_stock SET quantity=777 WHERE product_id=10000'],
      ['added branch row', 'INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(10000,2,1)'],
      ['lot quantity', 'UPDATE branch_batch_stock SET quantity=777 WHERE batch_id=99001'],
      ['lot date', "UPDATE product_batches SET received_at='2099-01-01' WHERE id=99001"],
      ['lot cost', 'UPDATE product_batches SET unit_cost_usd=777 WHERE id=99001'],
      ['lot key', "UPDATE product_batches SET batch_key='new-key' WHERE id=99001"],
      ['removed lot row', 'DELETE FROM branch_batch_stock WHERE batch_id=99001'],
      ['sale allocation', 'UPDATE sale_item_batch_allocations SET quantity=0.5 WHERE id=17002'],
      ['return allocation', 'UPDATE return_item_batch_allocations SET quantity=0.5 WHERE id=17005'],
      ['promotion', "UPDATE promotion_rules SET title='Concurrent offer'"],
      ['empty images scope', "INSERT INTO product_images(product_id,image_path) VALUES(10000,'concurrent.png')"],
      ['child parent', 'UPDATE products SET parent_id=10003 WHERE id=10004'],
    ]) {
      const f = await setup(single)
      if (!single) { await f.run('undo', 0); await f.run('undo', 0) }
      let expected
      f.controls.beforeNextWriteBatch = () => {
        if (['cost/timestamp', 'branch quantity', 'added branch row', 'lot quantity', 'lot cost', 'removed lot row'].includes(label)) {
          seedFixture(f.d1.db, () => f.d1.db.exec(sql))
        } else f.d1.db.exec(sql)
        expected = f.state()
      }
      await assert.rejects(() => f.run('undo', 0), /changed concurrently/, `${single ? 'single' : 'final'} ${label}`)
      assert.equal(f.state(), expected, `${label}: entire undo graph, history and audit remain untouched`)
    }
    const retry = await setup(single)
    if (!single) { await retry.run('undo', 0); await retry.run('undo', 0) }
    const before = retry.state()
    retry.controls.beforeNextWriteBatch = () => { retry.controls.failNextBatch = true }
    await assert.rejects(() => retry.run('undo', 0), /missing_atomic_guard/)
    assert.equal(retry.state(), before)
    assert.equal((await retry.run('undo', 0)).complete, true)
    assert.equal((await retry.run('undo', 0)).processed_children, 0)
    console.log(`PASS ${single ? 'single' : 'final'} child: 16 transaction races and rollback/retry`)
  }
  for (const delayed of [true, false]) {
    const f = await setup()
    const fingerprints = f.d1.db.prepare("SELECT id,json_extract(payload_json,'$.mergedStateFingerprint') fp FROM undo_snapshots WHERE kind='product.merge.group.child' ORDER BY id").all()
    if (delayed) await pause()
    for (let i = 0; i < 3; i++) {
      const result = await f.run('undo', 0)
      assert.equal(result.complete, i === 2)
      assert.equal(result.pending_children, 2 - i)
      assert.equal(f.d1.db.prepare('SELECT is_active FROM products WHERE id=?').get(10003 - i).is_active, 1)
      if (i < 2) {
        const prior = JSON.parse(f.d1.db.prepare("SELECT payload_json FROM undo_snapshots WHERE kind='product.merge.group.child' AND status='applied' ORDER BY id DESC LIMIT 1").get().payload_json)
        assert.equal(await f.undo.mergeStateFingerprint(f.db, [prior]), prior.mergedStateFingerprint,
          'restored predecessor matches the complete original fingerprint including timestamps')
      }
      if (delayed) await pause()
    }
    assert.deepEqual(f.d1.db.prepare("SELECT id,json_extract(payload_json,'$.mergedStateFingerprint') fp FROM undo_snapshots WHERE kind='product.merge.group.child' ORDER BY id").all(), fingerprints,
      'undo never rewrites or excludes fields from a saved fingerprint')
    assert.equal((await f.run('undo', 0)).processed_children, 0, 'lost terminal response retry is harmless')
    for (let i = 0; i < 3; i++) {
      assert.equal((await f.run('redo', 1)).complete, i === 2)
      if (delayed) await pause()
    }
    if (delayed) await pause()
    for (let i = 0; i < 3; i++) assert.equal((await f.run('undo', 2)).complete, i === 2)
    assert.equal(f.d1.db.prepare('SELECT SUM(quantity) q FROM branch_stock').get().q, 7)
    assert.equal(f.d1.db.prepare('SELECT parent_id FROM products WHERE id=10004').get().parent_id, 10001)
    assert.equal(f.d1.db.prepare('SELECT product_ids FROM promotion_rules').get().product_ids, '[10001,10002,10003]')
    console.log(`PASS ${delayed ? 'delayed >1s' : 'immediate'} three-child undo/redo/undo ordering and retry`)
  }
  for (const mutation of ["name='External edit'", "updated_at='2099-01-01 00:00:00'"]) {
    const f = await setup()
    await f.run('undo', 0)
    f.d1.db.prepare(`UPDATE products SET ${mutation} WHERE id=10000`).run()
    const before = f.state()
    await assert.rejects(() => f.run('undo', 0), /later stock or received-date activity/)
    assert.equal(f.state(), before)
  }
  {
    const f = await setup()
    const before = f.state()
    f.controls.beforeNextWriteBatch = () => { f.controls.failNextBatch = true }
    await assert.rejects(() => f.run('undo', 0), /missing_atomic_guard/)
    assert.equal(f.state(), before, 'failed transaction rolls back timestamps, graph, receipts and audit')
    await pause()
    for (let i = 0; i < 3; i++) assert.equal((await f.run('undo', 0)).complete, i === 2)
  }
  for (const mutation of ["name='Concurrent edit'", "updated_at='2099-01-01 00:00:00'"]) {
    const f = await setup()
    let expected
    f.controls.beforeNextWriteBatch = () => {
      f.d1.db.prepare(`UPDATE products SET ${mutation} WHERE id=10000`).run()
      expected = f.state()
    }
    await assert.rejects(() => f.run('undo', 0), /changed concurrently/)
    assert.equal(f.state(), expected, 'atomic timestamp restoration cannot overwrite a racing real edit')
  }
  {
    const f = await setup()
    const child = f.d1.db.prepare("SELECT id,payload_json FROM undo_snapshots WHERE kind='product.merge.group.child' ORDER BY id DESC LIMIT 1").get()
    const reversal = JSON.parse(child.payload_json)
    // U-cost (0195): the USD cost columns are re-derived from the restored lots
    // after the snapshot is applied, so a wrong USD snapshot is corrected, not
    // rejected. Tamper a column the derivation does not own.
    reversal.keeperPricingBefore.cost_price_khr = 999
    f.d1.db.prepare('UPDATE undo_snapshots SET payload_json=? WHERE id=?').run(JSON.stringify(reversal), child.id)
    const before = f.state()
    await assert.rejects(() => f.run('undo', 0), /changed concurrently/)
    assert.equal(f.state(), before, 'post-undo exact non-time guard rejects incorrect restoration and rolls back')
  }
  console.log('PASS external field/timestamp conflict, atomic rollback and delayed retry')
}
main().catch((error) => { console.error(error); process.exit(1) })
