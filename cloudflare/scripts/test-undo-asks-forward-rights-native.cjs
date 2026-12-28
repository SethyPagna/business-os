'use strict'
// An undo and a redo ask for the same rights as the action itself, today, of the person who presses the button; and a record replays only
// the details that were saved with it. Real routes over a real migrated SQLite; all names are invented.
const assert = require('node:assert/strict')
const { createProductsRouteHarness } = require('./harness/load_products_route.cjs')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')

const admin = { id: 7, username: 'admin', name: 'Admin', role_code: 'admin', permissions: JSON.stringify({ all: true }) }
const role = (grants, id = 31) => ({ id, username: `staff${id}`, name: 'Staff', role_code: 'staff', role_permissions: JSON.stringify(grants), permissions: '{}' })

const h = createProductsRouteHarness({ user: admin })
const permissions = h.load('lib/permissions.ts')
h.setActionTier((...args) => permissions.getActionTier(...args))
const history = h.load('routes/actionHistory.ts').default
const db = h.raw.db
const context = { waitUntil: (promise) => { promise?.catch?.(() => {}) }, passThroughOnException: () => {} }

const ask = async (method, route, user, body) => {
  h.setUser(user)
  const res = await history.request(`http://local${route}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }, { DB: h.raw }, context)
  return { status: res.status, json: await res.json().catch(() => null) }
}
const replay = (id, direction, user) => ask('POST', `/${id}/${direction}`, user, { require_applied: true })
const offered = async (id, user) => (await ask('GET', '/?scope=products&limit=20', user)).json.items.find((item) => item.id === id)?.server_replayable
const forward = async (route, body, user) => { h.setUser(user); return h.request('POST', route, body) }
const lots = () => db.prepare('SELECT id, supplier_id, supplier_name FROM product_batches ORDER BY id').all()
const status = (id) => db.prepare('SELECT status FROM action_history WHERE id = ?').get(id).status

seedStockFixture(db, () => {
  const product = db.prepare("INSERT INTO products(id,name,cost_price_usd,is_active,is_group,parent_id,stock_quantity,selling_price_usd,updated_at) VALUES(?,?,?,1,0,null,0,1,'2026-12-01')")
  product.run(1, 'Toner', 1); product.run(2, 'Free sample', 0)
  // The flag marks the products whose $0 cost nobody has confirmed yet.
  assert.equal(db.prepare("UPDATE system_flags SET value = '2' WHERE key = 'cost_zero_watermark'").run().changes, 1)
  db.prepare("INSERT INTO suppliers(id,name) VALUES(5,'Sample Trading')").run()
  const lot = db.prepare("INSERT INTO product_batches(id,variant_product_id,batch_key,is_active,received_at) VALUES(?,1,?,1,'2026-12-01')")
  lot.run(11, 'a'); lot.run(12, 'b')
})

let failed = 0
async function check(name, fn) {
  try { await fn(); console.log('PASS ' + name) } catch (error) { failed++; console.error('FAIL ' + name, error.stack || error.message) }
}

;(async () => {
  await check('naming the supplier of a received date: undo and redo need the same rights as doing it', async () => {
    const full = role({ products: true, product_supplier_view: true })
    const before = lots()
    const made = await forward('/1/suppliers/backfill', { supplierId: 5 }, full)
    assert.equal(made.json.updated, 2, JSON.stringify(made.json))
    const id = made.json.actionHistoryId
    const after = lots()
    // The refusal names the right that is missing, the same one the forward route names.
    const without = { 'cannot see suppliers': [role({ products: true }), 'product_supplier_view_required', 'You do not have permission to view suppliers of products'],
      'cannot set suppliers': [role({ products: true, product_supplier_view: true, 'products:supplier': false }), 'product_supplier_edit_required', 'You do not have permission to change the product supplier'],
      'cannot edit products': [role({ products: true, product_supplier_view: true, 'products:edit': false }), undefined, 'You do not have permission to perform this action'] }
    for (const [direction, from, to] of [['undo', after, before], ['redo', before, after]]) {
      const was = status(id)
      for (const [name, [user, code, sentence]] of Object.entries(without)) {
        const byHand = await forward('/1/suppliers/backfill', { supplierId: 5 }, user)
        assert.deepEqual([byHand.status, byHand.json.code], [403, code], `by hand, ${name}`)
        const refused = await replay(id, direction, user)
        assert.deepEqual([refused.status, refused.json.code, refused.json.error], [403, code, sentence], `${direction}, ${name}`)
        assert.equal(await offered(id, user), false, `no ${direction} button, ${name}`)
        assert.deepEqual(lots(), from)
        assert.equal(status(id), was)
      }
      assert.equal(await offered(id, full), true)
      const done = await replay(id, direction, full)
      assert.equal(done.status, 200, JSON.stringify(done.json))
      assert.deepEqual(lots(), to, direction)
    }
  })

  await check('confirming a $0 cost: undo and redo need the same rights as doing it', async () => {
    const full = role({ products: true, product_cost_view: true, product_cost_edit: true })
    const marks = () => db.prepare('SELECT product_id, mark FROM product_conflict_marks').all()
    const body = { product_id: 2, mark: 'zero_cost_confirmed', set: true }
    const made = await forward('/data-gaps/marks', body, full)
    assert.equal(made.status, 200, JSON.stringify(made.json))
    const id = db.prepare("SELECT id FROM action_history WHERE undo_payload LIKE '%product.conflict_mark%' ORDER BY id DESC LIMIT 1").get().id
    const partial = [role({ products: true, product_cost_edit: true }), role({ products: true, product_cost_view: true }), role({ products: true })]
    for (const [direction, count] of [['undo', 0], ['redo', 1]]) {
      const before = marks()
      for (const user of partial) {
        assert.equal((await forward('/data-gaps/marks', body, user)).status, 403)
        const refused = await replay(id, direction, user)
        assert.deepEqual([refused.status, refused.json.code], [409, 'zero_cost_rights_required'], `${direction}: ${JSON.stringify(refused.json)}`)
        assert.match(refused.json.error, /needs View product costs and Edit product costs/)
        assert.deepEqual(marks(), before)
      }
      const noConflicts = await replay(id, direction, role({ products: true, product_cost_view: true, product_cost_edit: true, 'products:merge_duplicates': false }))
      assert.deepEqual([noConflicts.status, noConflicts.json.code], [403, 'product_conflicts_access_required'], `${direction}: ${JSON.stringify(noConflicts.json)}`)
      assert.deepEqual(marks(), before)
      assert.equal((await replay(id, direction, full)).status, 200)
      assert.equal(marks().length, count)
    }
  })

  await check('a record replays only the details saved with it, whoever presses the button', async () => {
    const maker = role({ products: true, sales: true, product_supplier_view: true }, 41)
    const other = role({ products: true, sales: true, product_supplier_view: true }, 42)
    db.prepare('UPDATE product_batches SET supplier_id = NULL, supplier_name = NULL').run()
    const made = await forward('/1/suppliers/backfill', { supplierId: 5 }, maker)
    const id = made.json.actionHistoryId
    const snapshot = JSON.parse(db.prepare('SELECT undo_payload FROM action_history WHERE id = ?').get(id).undo_payload).snapshot_id
    const saved = lots()
    assert.equal((await replay(id, 'undo', other)).status, 404, "another person's record")

    const save = db.prepare("INSERT INTO undo_snapshots(kind,status,payload_json,created_by_id,created_by_name) VALUES(?,'applied',?,41,'staff41')")
    const record = db.prepare(`INSERT INTO action_history(scope,entity,label,reversible,status,undo_payload,redo_payload,created_by_id,created_by_name)
      VALUES('products','product','Old record',1,'undoable',@payload,@payload,42,'staff42')`)
    const kinds = [['supplier.backfill', snapshot], ['product.merge', save.run('product.merge', '{"keeperId":1,"dupId":2}').lastInsertRowid],
      ['product.merge.bulk', save.run('product.merge.bulk', '{"reversals":[{"keeperId":1,"dupId":2}]}').lastInsertRowid],
      ['sale.add_items', save.run('sale.add_items', '{"saleId":1,"lines":[]}').lastInsertRowid]]
    for (const [kind, snapshotId] of kinds) {
      const row = Number(record.run({ payload: JSON.stringify({ applier: kind, snapshot_id: Number(snapshotId) }) }).lastInsertRowid)
      for (const user of [other, admin]) {
        const refused = await replay(row, 'undo', user)
        assert.deepEqual([refused.status, refused.json.code], [409, 'undo_history_unusable'], `${kind}: ${JSON.stringify(refused.json)}`)
        assert.match(refused.json.error, /do not belong to this history entry/, kind)
        assert.equal(status(row), 'undoable')
        assert.equal(db.prepare('SELECT status FROM undo_snapshots WHERE id = ?').get(snapshotId).status, 'applied')
      }
    }
    assert.deepEqual(lots(), saved)
    const done = await replay(id, 'undo', admin)
    assert.equal(done.status, 200, `an administrator undoes the record of another person: ${JSON.stringify(done.json)}`)
    assert.equal(lots()[0].supplier_id, null)
    assert.equal((await replay(id, 'redo', maker)).status, 200, 'and its maker redoes it')
    assert.deepEqual(lots(), saved)
  })

  process.exit(failed ? 1 : 0)
})()
