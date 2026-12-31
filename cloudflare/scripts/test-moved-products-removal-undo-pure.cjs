'use strict'
// The clean-up and a replace-all import over products that carry a transfer record: nothing removed while one of them holds
// stock, a preview that counts, one History record whose Undo brings every one back, and the clean-up's request count.
const assert = require('node:assert/strict')
const W = require('./harness/cutover_lr_world.cjs')

const world = W.makeWorld(null)
const products = world.load('routes/products.ts').default
const history = world.load('routes/actionHistory.ts').default
const engine = world.load('lib/importEngine.ts')
const { getDb } = world.load('lib/db.ts')
// The world keeps no audit line of the History route: its details are read here.
const told = []
world.load('lib/audit.ts').audit = async (_env, _user, _name, action, _entity, _id, details) => { told.push([action, details]) }

const IDS = Array.from({ length: 215 }, (_, i) => 5000 + i)
function shop() {
  const db = W.build('after')
  W.seed(db, () => {
    db.exec('PRAGMA foreign_keys=OFF')
    for (const id of IDS) {
      db.prepare("INSERT INTO products(id,name,is_active,stock_quantity,updated_at) VALUES(?,?,1,0,'2026-01-01 00:00:00')").run([id, `Moved ${id}`])
      db.prepare("INSERT INTO transfer_operation_members(receipt_id,ordinal,source_product_id,destination_product_id,source_branch_id,destination_branch_id,quantity,untracked_quantity,source_snapshot,destination_snapshot,allocations_json) VALUES(1,?,?,?,1,2,1,1,'{}','{}','[]')").run([id, id, id])
    }
    db.exec('PRAGMA foreign_keys=ON')
  })
  return db
}
const onSale = (db) => db.prepare('SELECT COUNT(*) AS n FROM products WHERE is_active=1').get().n
const records = (db) => db.prepare("SELECT id,label FROM action_history WHERE undo_label='Bring the removed products back'").all()
const step = (db, id, direction) => W.call(history, db, 'POST', `/${id}/${direction}`, {})

/** The same binding the routes get, counting the requests a Worker makes to D1: a batch is one. */
function counted(db) {
  const seen = { requests: 0 }
  const real = W.binding(db)
  const binding = { batch: (list) => { seen.requests += 1; return real.batch(list) },
    prepare: (text) => { const statement = real.prepare(text); return { ...statement, bind: (...params) => { const bound = statement.bind(...params)
      return { ...bound, first: () => { seen.requests += 1; return bound.first() }, all: () => { seen.requests += 1; return bound.all() }, run: () => { seen.requests += 1; return bound.run() } } } } } }
  return { binding, seen }
}

;(async () => {
  {
    const db = shop()
    const total = onSale(db)
    const { seen, binding } = counted(db)
    const swept = await W.callWith(products, binding, 'POST', '/zero-quantity-delete', { ids: IDS })
    assert.equal(swept.body.deletedCount, 215, JSON.stringify(swept.body).slice(0, 300))
    console.log(`clean-up of 215: ${seen.requests} D1 requests`)
    assert.ok(seen.requests > 0 && seen.requests <= 50, `within the free plan: ${seen.requests}`)
    const [record] = records(db)
    assert.equal(record.label, 'Removed products with no stock (215)')
    const back = await step(db, record.id, 'undo')
    assert.equal(back.status, 200, JSON.stringify(back.body))
    assert.equal(onSale(db), total, 'every one is back')
    // Another product took the name of one of them: Undo is refused with 409 and its code, and nothing comes back.
    assert.equal((await step(db, record.id, 'redo')).status, 200)
    W.seed(db, () => db.prepare("INSERT INTO products(id,name,is_active,stock_quantity) VALUES(9999,'Moved 5000',1,0)").run([]))
    const refused = await step(db, record.id, 'undo')
    assert.deepEqual([refused.status, refused.body.code], [409, 'removal_undo_twin'], JSON.stringify(refused.body))
    assert.equal(onSale(db), total - 215 + 1)
    W.seed(db, () => db.exec('UPDATE products SET is_active=0 WHERE id=9999'))
    assert.equal((await step(db, record.id, 'undo')).status, 200)
    const again = await step(db, record.id, 'redo')
    assert.equal(again.status, 200, JSON.stringify(again.body))
    assert.equal(onSale(db), total - 215)
    console.log('PASS clean-up: one record, Undo and Redo')
  }
  for (const road of ['clean-up', 'replace all']) {
    const db = shop()
    const total = onSale(db)
    if (road === 'clean-up') assert.equal((await W.call(products, db, 'POST', '/zero-quantity-delete', { ids: IDS })).body.deletedCount, 215)
    else {
      const keep = db.prepare('SELECT id FROM products WHERE is_active=1 AND id<5000').all().map((row) => row.id)
      assert.equal(await engine.finalizeProductReplacement(getDb({ DB: W.binding(db) }), '2026-06-01 00:00:00', { keepProductIds: keep, actor: { id: 1, name: 'A' } }), 215)
    }
    const [record] = records(db)
    const off = (id) => db.prepare('SELECT is_active AS a FROM products WHERE id=?').get([id]).a === 0
    const told = (id, action) => db.prepare("INSERT INTO audit_logs(user_name,action,entity,entity_id,details) VALUES('B',?,'product',?,'{}')").run([action, String(id)])
    // Each came back by itself (goods of an old sale returned), and then went for a reason of its own: one deleted by a person, one merged into another product, which now has its name.
    for (const id of [5001, 5002, 5003]) W.seed(db, () => { db.prepare('UPDATE products SET is_active=1 WHERE id=?').run([id]); told(id, 'product_removal_undo') })
    const gone = await W.call(products, db, 'DELETE', '/5001', { reason: 'No longer sold' })
    assert.equal(gone.status, 200, JSON.stringify(gone.body)); assert.ok(off(5001))
    W.seed(db, () => {
      db.prepare('UPDATE products SET is_active=0 WHERE id=5002').run([]); told(5002, 'merge_duplicate')
      db.prepare("INSERT INTO products(id,name,is_active,stock_quantity) VALUES(9998,'Moved 5002',1,0)").run([])
    })
    const back = await step(db, record.id, 'undo')
    assert.equal(back.status, 200, `${road}: ${JSON.stringify(back.body)}`)
    assert.deepEqual([off(5001), off(5002)], [true, true], `${road}: the deleted and the merged one stay away`); assert.equal(onSale(db), total - 2 + 1)
    assert.deepEqual(back.body.kept, ['Moved 5001', 'Moved 5002'], `${road}: the answer names what it left alone`)
    // Redo removes only what the Undo brought back: the merge of 5002 was undone meanwhile, so it is on sale by that act.
    W.seed(db, () => db.exec('UPDATE products SET is_active=0 WHERE id=9998; UPDATE products SET is_active=1 WHERE id=5002'))
    const again = await step(db, record.id, 'redo')
    assert.equal(again.status, 200, JSON.stringify(again.body))
    assert.deepEqual(again.body.kept, ['Moved 5002', 'Moved 5003'], '5003 came back by itself, not by this Undo'); assert.ok(!off(5002) && off(5001)); assert.equal(onSale(db), total - 215 + 2)
    const last = await step(db, record.id, 'undo')
    assert.equal(last.status, 200, JSON.stringify(last.body)); assert.deepEqual(last.body.kept, ['Moved 5001']); assert.equal(onSale(db), total - 1)
    console.log(`PASS ${road}: Undo leaves what was removed or merged by itself, and says so; Redo removes only what it brought back`)
  }
  {
    // No clock decides whose removal it is: cleaned, undone and cleaned again at once, both clean-ups come back.
    const db = shop()
    const total = onSale(db)
    const sweep = (ids) => W.call(products, db, 'POST', '/zero-quantity-delete', { ids })
    const says = (answer, kept, sale, at) => { assert.equal(answer.status, 200, `${at}: ${JSON.stringify(answer.body)}`); assert.deepEqual([answer.body.kept ?? [], onSale(db)], [kept, sale], at) }
    await sweep(IDS)
    says(await step(db, records(db)[0].id, 'undo'), [], total, 'the first')
    await sweep(IDS.slice(0, 20))
    const [first, second] = records(db)
    says(await step(db, second.id, 'undo'), [], total, 'the second, within the minute')
    says(await step(db, second.id, 'redo'), [], total - 20, 'and again')
    says(await step(db, second.id, 'undo'), [], total, 'and back')
    // The first one's Redo finds products another clean-up brought back: they are not its own.
    const partly = (await step(db, first.id, 'redo')).body.kept
    assert.equal(partly.length, 20); assert.equal(onSale(db), total - 215 + 20)
    assert.deepEqual([told.at(-1)[0], told.at(-1)[1].kept], ['action_redo', partly], 'its line in Activity names all of them')
    says(await step(db, first.id, 'undo'), [], total, 'its own come back')
    // A single removal, taken back, just before a clean-up.
    assert.equal((await W.call(products, db, 'DELETE', '/5001', { reason: 'mistake' })).status, 200)
    W.seed(db, () => db.exec('UPDATE products SET is_active=1 WHERE id=5001'))
    await sweep(IDS)
    says(await step(db, records(db).at(-1).id, 'undo'), [], total, 'after a removal that was undone')
    // Goods of one came back and were taken away again meanwhile: it is off as this clean-up left it.
    await sweep(IDS)
    for (const action of ['product_removal_undo', 'product_removal_redo']) db.prepare("INSERT INTO audit_logs(action,entity,entity_id,details) VALUES(?,'product','5002',json_object('reason','Its goods'))").run([action])
    says(await step(db, records(db).at(-1).id, 'undo'), [], total, 'after goods that came and went')
    console.log('PASS two clean-ups in one minute: each Undo brings its own back')
  }
  {
    // Two people press it at once: one of them removes, one record names them, and its Undo brings all back.
    const db = shop()
    const total = onSale(db)
    await Promise.all([1, 2].map(() => W.call(products, db, 'POST', '/zero-quantity-delete', { ids: IDS })))
    assert.equal(onSale(db), total - 215)
    assert.deepEqual(records(db).map((record) => record.label), ['Removed products with no stock (215)'])
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action='zero_quantity_delete'").get().n, 215, 'each removal is told once')
    const back = await step(db, records(db)[0].id, 'undo')
    assert.deepEqual([back.status, back.body.kept ?? [], onSale(db)], [200, [], total], JSON.stringify(back.body))
    console.log('PASS two people at once: one record, and its Undo brings all back')
  }
  for (const [action, details, comesBack] of [['zero_quantity_delete', '{}', true], ['delete', '{"source":"product_delete"}', false]]) {
    // A record from before the lines were numbered: a clean-up's own kind of line is its own, anything else is another act.
    const db = shop()
    const total = onSale(db)
    await W.call(products, db, 'POST', '/zero-quantity-delete', { ids: [5001, 5002] })
    db.exec("UPDATE action_history SET undo_payload=json_remove(undo_payload,'$.after'),redo_payload=json_remove(redo_payload,'$.after')")
    db.prepare("INSERT INTO audit_logs(action,entity,entity_id,details) VALUES(?,'product','5001',?)").run([action, details])
    const back = await step(db, records(db)[0].id, 'undo')
    assert.deepEqual([back.status, back.body.kept ?? [], onSale(db)], [200, comesBack ? [] : ['Moved 5001'], comesBack ? total : total - 1], action)
    console.log(`PASS a record from before, ${action}`)
  }
  {
    const db = shop()
    const total = onSale(db)
    const d1 = getDb({ DB: W.binding(db) })
    const keep = db.prepare('SELECT id FROM products WHERE is_active=1 AND id<5000').all().map((row) => row.id)
    const cutoff = '2026-06-01 00:00:00'
    db.exec('PRAGMA foreign_keys=OFF')
    W.seed(db, () => keep.forEach((id, row) => db.prepare("INSERT INTO import_job_rows(job_id,phase,row_number,action,result_json) VALUES('j','analyze',?,'update',?)").run([row + 1, JSON.stringify({ existingId: id })])))
    const job = { id: 'j', type: 'products', policy_json: JSON.stringify({ import_mode: 'replace_all' }) }
    assert.deepEqual(await engine.previewProductReplacement(d1, job), { remove: 215, with_stock: 0 })
    assert.equal(await engine.previewProductReplacement(d1, { ...job, policy_json: '{}' }), null)
    W.seed(db, () => db.exec('UPDATE products SET stock_quantity=1 WHERE id=5000'))
    assert.deepEqual(await engine.previewProductReplacement(d1, job), { remove: 215, with_stock: 1 })
    await assert.rejects(engine.finalizeProductReplacement(d1, cutoff, { keepProductIds: keep }), (error) => error.code === 'product_has_stock')
    assert.equal(onSale(db), total, 'one with stock: nothing removed')
    assert.equal(records(db).length, 0)
    W.seed(db, () => db.exec('UPDATE products SET stock_quantity=0 WHERE id=5000'))
    assert.equal(await engine.finalizeProductReplacement(d1, cutoff, { keepProductIds: keep, actor: { id: 1, name: 'A' } }), 215)
    const [record] = records(db)
    assert.equal(record.label, 'Removed by a replace-all import (215)')
    assert.equal((await step(db, record.id, 'undo')).status, 200)
    assert.equal(onSale(db), total, 'Undo brings every one back')
    console.log('PASS replace all: refused whole, then recorded and undone')
  }
})().catch((error) => { console.error(error); process.exit(1) })
