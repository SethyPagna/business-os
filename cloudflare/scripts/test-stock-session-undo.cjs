const assert = require('node:assert/strict')
const { seedStockFixture } = require('./harness/seed-stock-fixture.cjs')
const fs = require('node:fs')
const path = require('node:path')
const { fixture, loadStockSession, user, staff, withoutCost, receiveRequest, zeroCreateRequest, seedDistinctProducts } = require('./test-stock-session-atomic.cjs')

function payload(f, receipt) {
  return JSON.parse(f.sql.prepare('SELECT undo_payload FROM action_history WHERE id=?').get(receipt.actionHistoryId).undo_payload)
}
function state(f) {
  return ['products', 'product_batches', 'branch_stock', 'branch_batch_stock', 'product_images', 'inventory_movements',
    'stock_session_operations', 'stock_session_members', 'stock_session_revisions', 'action_history', 'undo_snapshots', 'audit_logs']
    .map(t => [t, f.sql.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()])
}
function createRequest() {
  const request = receiveRequest('mixed-session-001', 3.5)
  // N14-D: the parser no longer borrows cost_price_usd for a cost the operator
  // never typed, so the receipt cost is stated here, explicitly.
  request.items.push({ line_id: 'new-line', kind: 'create_receive', quantity: 2.5, unit_cost_usd: 1.25,
    product: { name: 'New cream', barcode: 'CREAM', cost_price_usd: 1.25 } })
  return request
}

async function main() {
  const api = loadStockSession()
  const replay = (f, receipt, direction, generation, actor = user) =>
    api.replayStockSession(f.env, actor, direction, receipt.actionHistoryId, generation, payload(f, receipt))
  {
    const noAdjust = { ...staff, permissions: JSON.stringify({ inventory: true, 'inventory:adjust': false, products: true, product_cost_edit: true, product_cost_view: true }) }
    const noProductAdd = { ...staff, permissions: JSON.stringify({ inventory: true, products: 'review' }) }
    const noProductImage = { ...staff, permissions: JSON.stringify({ inventory: true, products: true, 'products:image': false }) }
    assert.equal(api.canReplayStockSessionPayload(noAdjust, { requires_product_add: 1, requires_product_image: 0, requires_inventory_adjust: 0 }), true)
    assert.equal(api.canReplayStockSessionPayload(noAdjust, { requires_product_add: 1 }), false, 'legacy payloads fail closed to inventory adjust')
    assert.equal(api.canReplayStockSessionPayload(noProductAdd, { requires_product_add: 1, requires_product_image: 0, requires_inventory_adjust: 0 }), false)
    assert.equal(api.canReplayStockSessionPayload(noProductImage, { requires_product_add: 1, requires_product_image: 1, requires_inventory_adjust: 0 }), false)
    assert.equal(api.canReplayStockSessionPayload(noProductImage, { requires_product_add: 1, requires_product_image: 0, requires_inventory_adjust: 0 }), true)

    const f = fixture()
    const r = await api.commitStockSession(f.env, noAdjust, withoutCost(zeroCreateRequest('zero-replay-permissions')))
    assert.deepEqual([r.items[0].batchId, r.items[0].movementId], [null, null])
    const original = f.sql.prepare('SELECT * FROM products WHERE id=?').get(r.items[0].productId)
    const beforeDenied = state(f)
    await assert.rejects(replay(f, r, 'undo', 0, noProductAdd), e => e.statusCode === 403)
    assert.deepEqual(state(f), beforeDenied)
    f.loseNextCommitAcknowledgement()
    await replay(f, r, 'undo', 0, noAdjust)
    assert.deepEqual(f.sql.prepare('SELECT stock_quantity,is_active FROM products WHERE id=?').get(r.items[0].productId), { stock_quantity: 0, is_active: 0 })
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n, 0)
    const undone = state(f)
    await replay(f, r, 'undo', 0, noAdjust)
    assert.deepEqual(state(f), undone, 'lost-ack retry must not reapply zero undo')
    f.loseNextCommitAcknowledgement()
    await loadStockSession().replayStockSession(f.env, noAdjust, 'redo', r.actionHistoryId, 1, payload(f, r))
    assert.deepEqual(f.sql.prepare('SELECT * FROM products WHERE id=?').get(r.items[0].productId), original)
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n, 0)
    assert.equal(f.sql.prepare('SELECT generation FROM stock_session_operations').get().generation, 2)
    console.log('PASS cost-authorized zero catalog reload undo/redo needs no inventory-adjust, is lost-ack idempotent and writes no movements')
  }
  {
    // Round 4: a product cost saved over 4 places is restored at 4 places by undo (not verbatim), and redo of that undo is not refused.
    const f = fixture()
    seedStockFixture(f.sql, () => f.sql.exec('UPDATE products SET cost_price_usd=2.123456, purchase_price_usd=2.123456, cost_price_khr=4123.456789, purchase_price_khr=4123.456789 WHERE id=1'))
    const r = await api.commitStockSession(f.env, user, receiveRequest('long-cost-undo-001', 3))
    assert.equal(f.sql.prepare('SELECT cost_price_usd c FROM products WHERE id=1').get().c, 2, 'the receipt re-derives the catalog cost')
    await replay(f, r, 'undo', 0)
    const undone = f.sql.prepare('SELECT cost_price_usd c, purchase_price_usd p, cost_price_khr k, purchase_price_khr pk FROM products WHERE id=1').get()
    assert.deepEqual({ ...undone }, { c: 2.1235, p: 2.1235, k: 4123.456789, pk: 4123.456789 }, 'undo restores the saved long cost at 4 places, not verbatim; a column the session never changed is not touched (0313 rounds it)')
    await replay(f, r, 'redo', 1)
    assert.equal(f.sql.prepare('SELECT cost_price_usd c FROM products WHERE id=1').get().c, 2, 'redo of the rounded undo is not refused')
    console.log('PASS stock-session undo restores product cost columns at 4 places')
  }
  {
    // Round 5 (mutant SS2, the replay pin made exact again): a session whose CREATED lot holds a cost over 4 places, 0313 rounding that lot between commit and
    // undo. The saved images say 1.123456, the live lot says 1.1235: the replay pin must accept the rounded figure (and only it) or undo is refused forever.
    const text0313 = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0313_cost_4dp_repair.sql'), 'utf8')
    const lotOf = (f) => f.sql.prepare('SELECT b.id, b.unit_cost_usd u, b.is_active a FROM product_batches b JOIN products p ON p.id = b.variant_product_id WHERE p.barcode = ?').get('CREAM')
    const longLotSession = async (liveBeforeUndo, run0313, savedCost = 1.123456, rounded0313 = 1.1235) => {
      const f = fixture()
      const r = await api.commitStockSession(f.env, user, createRequest())
      const lot = lotOf(f)
      assert.equal(lot.u, 1.25, 'the session created the lot at 1.25')
      // a pre-rule session: the lot and every saved image of it hold 1.123456 instead of 1.25
      seedStockFixture(f.sql, () => f.sql.prepare('UPDATE product_batches SET unit_cost_usd = ? WHERE id = ?').run(savedCost, lot.id))
      const snapshotId = f.sql.prepare('SELECT o.snapshot_id s FROM stock_session_operations o').get().s
      const snap = f.sql.prepare('SELECT payload_json p FROM undo_snapshots WHERE id = ?').get(snapshotId).p
      const parsed = JSON.parse(snap); const paths = []
      for (const side of ['before', 'after', 'expected']) ((parsed[side] || {}).batches || []).forEach((b, i) => { if (b.id === lot.id && b.unit_cost_usd === 1.25) paths.push(`$.${side}.batches[${i}].unit_cost_usd`) })
      assert.ok(paths.length >= 2, 'the saved images of the created lot are patched')
      const patched = f.sql.prepare(`SELECT json_set(?, ${paths.map(() => '?, ' + savedCost).join(', ')}) AS j`).get(snap, ...paths).j
      f.sql.prepare('UPDATE undo_snapshots SET payload_json = ? WHERE id = ?').run(patched, snapshotId)
      if (run0313) { f.sql.exec(text0313); assert.equal(lotOf(f).u, rounded0313, '0313 rounded the lot') }
      if (liveBeforeUndo !== undefined) seedStockFixture(f.sql, () => f.sql.prepare('UPDATE product_batches SET unit_cost_usd = ? WHERE id = ?').run(liveBeforeUndo, lot.id))
      return { f, r, lot }
    }
    {
      const { f, r, lot } = await longLotSession(undefined, true)
      await replay(f, r, 'undo', 0)
      assert.deepEqual({ ...lotOf(f) }, { id: lot.id, u: null, a: 0 }, 'undo after 0313 is accepted: the rounded lot is the session lot, so the created lot goes back to inactive')
      await replay(f, r, 'redo', 1)
      assert.deepEqual({ ...lotOf(f) }, { id: lot.id, u: 1.1235, a: 1 }, 'redo restores the created lot at 4 places')
    }
    for (const [label, live] of [['a real change to 1.1234', 1.1234], ['a real change to NULL', null]]) {
      const { f, r, lot } = await longLotSession(live, true)
      const saved = state(f)
      await assert.rejects(replay(f, r, 'undo', 0), e => e.statusCode === 409, `${label} after 0313 is still refused`)
      assert.deepEqual(state(f), saved, `${label}: nothing was written`)
      assert.equal(lotOf(f).u, live, `${label}: the lot is untouched (${lot.id})`)
    }
    {
      const { f, r } = await longLotSession(undefined, false)
      await replay(f, r, 'undo', 0)
      assert.equal(lotOf(f).u, null, 'control: a still-long lot (no 0313) undoes')
    }
    {
      // Round 7: a near-tie created-lot cost, where roundMoney4 (21.3982) and 0313's HALF_UP_4DP (21.3983) differ. The pin accepts either form and nothing else.
      const NEAR_TIE = 21.398249999999997
      const { f, r, lot } = await longLotSession(undefined, true, NEAR_TIE, 21.3983)
      await replay(f, r, 'undo', 0)
      assert.deepEqual({ ...lotOf(f) }, { id: lot.id, u: null, a: 0 }, 'undo after 0313 accepts the HALF_UP_4DP form of a near-tie cost')
      const { f: g, r: gr } = await longLotSession(21.3982, true, NEAR_TIE, 21.3983)
      await replay(g, gr, 'undo', 0)
      assert.equal(lotOf(g).u, null, 'the roundMoney4 form is accepted as well')
      for (const live of [21.3981, 21.3984, null]) {
        const { f: h, r: hr } = await longLotSession(live, true, NEAR_TIE, 21.3983)
        const saved = state(h)
        await assert.rejects(replay(h, hr, 'undo', 0), e => e.statusCode === 409, `a live lot cost of ${live} is still refused`)
        assert.deepEqual(state(h), saved, `${live}: nothing was written`)
      }
    }
    console.log('PASS stock-session undo after 0313 accepts the rounded created lot and refuses a real change (mutant SS2)')
  }
  {
    const noProductImage = { ...staff, permissions: JSON.stringify({ inventory: true, products: true, 'products:image': false }) }
    const f = fixture()
    f.sql.prepare("INSERT INTO file_assets(original_name,stored_name,public_path,mime_type,media_type,byte_size) VALUES(?,?,?,?, 'image', 10)")
      .run('replay-image.png', 'replay-image.png', '/uploads/replay-image.png', 'image/png')
    const request = zeroCreateRequest('zero-image-replay', 'Replay image cream')
    request.items[0].product.image_path = '/uploads/replay-image.png'
    request.items[0].product.image_gallery = ['/uploads/replay-image.png']
    const r = await api.commitStockSession(f.env, user, request)
    const legacyPayload = payload(f, r)
    delete legacyPayload.requires_product_image
    const beforeDenied = state(f)
    await assert.rejects(
      api.replayStockSession(f.env, noProductImage, 'undo', r.actionHistoryId, 0, legacyPayload),
      error => error.statusCode === 403,
    )
    assert.deepEqual(state(f), beforeDenied, 'authoritative replay must derive image mutation from the snapshot')
    console.log('PASS legacy image-session replay rechecks current product-image authority')
  }
  {
    const f = fixture()
    const r = await api.commitStockSession(f.env, user, zeroCreateRequest('zero-replay-revision'))
    f.sql.prepare("UPDATE products SET name='Concurrent catalog rename' WHERE id=?").run(r.items[0].productId)
    const saved = state(f)
    await assert.rejects(replay(f, r, 'undo', 0), e => e.statusCode === 409)
    assert.deepEqual(state(f), saved)
    console.log('PASS zero catalog replay rejects a newer product revision without history/audit writes')
  }
  for (const direction of ['undo', 'redo']) {
    const f = fixture()
    const r = await api.commitStockSession(f.env, user, zeroCreateRequest(`zero-${direction}-atomic`))
    if (direction === 'redo') await replay(f, r, 'undo', 0)
    const probe = fixture()
    const pr = await api.commitStockSession(probe.env, user, zeroCreateRequest(`zero-${direction}-probe`))
    if (direction === 'redo') await replay(probe, pr, 'undo', 0)
    await replay(probe, pr, direction, direction === 'undo' ? 0 : 1)
    const phases = probe.lastBatchLength()
    for (let i = 0; i < phases; i++) {
      const saved = state(f)
      f.failBatchStatement(i)
      await assert.rejects(replay(f, r, direction, direction === 'undo' ? 0 : 1), /injected replay phase/)
      assert.deepEqual(state(f), saved, `zero ${direction} phase ${i} must be all-or-none`)
    }
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n, 0)
    console.log(`PASS zero catalog ${direction} rollback at every one of ${phases} statement boundaries`)
  }
  for (const payment of ['paid', 'credit']) {
    const f = fixture()
    f.sql.exec("INSERT INTO suppliers(id,name) VALUES(1,'Supplier A'),(2,'Supplier B'); INSERT INTO branches(id,name,is_active) VALUES(2,'Warehouse',1)")
    // Execute the actual supplier-history AP aggregation, not a test-only
    // balance formula. Inactive lots are intentionally not filtered there.
    const contacts = fs.readFileSync(path.join(__dirname, '../src/routes/contacts.ts'), 'utf8')
    const supplierWhere = contacts.match(/const supplierWhere = `([\s\S]*?)`/)[1]
    // P3-10 gave the purchases route an optional received_at range, so its
    // statements now interpolate `purchasesWhere`. With no from/to sent that
    // composes to exactly supplierWhere -- the unbounded supplier history this
    // check wants. The composition is pinned rather than assumed, so a change
    // that silently widened or narrowed it fails here instead of quietly
    // changing what this AP balance is measured over.
    const purchasesWhereExpr = contacts.match(/const purchasesWhere = (.+)/)[1].trim()
    assert.equal(purchasesWhereExpr, "[supplierWhere, ...rangeConditions].join(' AND ')")
    const apSql = contacts.match(/const totalsRow = await db\.prepare\(`\s*(SELECT COUNT\(\*\) AS batches,[\s\S]*?WHERE \$\{purchasesWhere\})\s*`\)/)[1].replace('${purchasesWhere}', supplierWhere)
    const ap = id => f.sql.prepare(apSql).get({ id, name: id === 1 ? 'supplier a' : 'supplier b' })
    const aRequest = receiveRequest('supplier-a-credit', 5)
    Object.assign(aRequest.items[0], { supplier_id: 1, supplier_name: 'Supplier A', unit_cost_usd: 2, payment_status: 'credit', credit_due_date: '2026-09-30', expiry_date: '2027-01-01', notes: 'A purchase' })
    const a = await api.commitStockSession(f.env, user, aRequest)
    const aPostimage = f.sql.prepare('SELECT * FROM product_batches WHERE id=?').get(a.items[0].batchId)
    assert.equal(ap(1).credit_open_usd, 10)
    await replay(f, a, 'undo', 0)
    await replay(f, a, 'redo', 1)
    assert.deepEqual(f.sql.prepare('SELECT * FROM product_batches WHERE id=?').get(a.items[0].batchId), aPostimage, 'redo restores A exactly before reuse')
    await replay(f, a, 'undo', 2)
    const aSaved = f.sql.prepare('SELECT * FROM undo_snapshots WHERE id=?').get(a.snapshotId)
    const bRequest = receiveRequest(`supplier-b-${payment}`, 5)
    Object.assign(bRequest.items[0], { branch_id: 2, supplier_id: 2, supplier_name: 'Supplier B', unit_cost_usd: 3, payment_status: payment,
      credit_due_date: payment === 'credit' ? '2026-10-15' : null })
    const b = await api.commitStockSession(f.env, user, bRequest)
    assert.notEqual(b.items[0].batchId, a.items[0].batchId, 'a new price gets a new durable lot; the historical lot retains its identity')
    assert.equal(ap(1).credit_open_usd, 0, 'A must not own the new B receipt payable')
    assert.equal(ap(1).cost_usd, 0)
    assert.equal(ap(2).cost_usd, 15)
    assert.equal(ap(2).credit_open_usd, payment === 'credit' ? 15 : 0)
    const bPostimage = f.sql.prepare('SELECT * FROM product_batches WHERE id=?').get(b.items[0].batchId)
    assert.deepEqual([bPostimage.supplier_id, bPostimage.supplier_name, bPostimage.unit_cost_usd, bPostimage.payment_status, bPostimage.credit_due_date, bPostimage.received_branch_id, bPostimage.expiry_date, bPostimage.notes],
      [2, 'Supplier B', 3, payment, payment === 'credit' ? '2026-10-15' : null, 2, null, null])
    const bSnapshot = JSON.parse(f.sql.prepare('SELECT payload_json FROM undo_snapshots WHERE id=?').get(b.snapshotId).payload_json)
    assert.deepEqual(bSnapshot.before.batches, [], 'new-priced receipt has no previous lot to overwrite')
    assert.equal(bSnapshot.after.batches[0].supplier_id, 2)
    assert.equal(bSnapshot.after.batches[0].received_cost_usd, 15)
    assert.deepEqual(f.sql.prepare('SELECT * FROM undo_snapshots WHERE id=?').get(a.snapshotId), aSaved, 'new receipt must not rewrite prior saved replay')
    const beforeReplay = state(f)
    const aRetry = await api.commitStockSession(f.env, user, aRequest)
    assert.deepEqual(aRetry, { ...a, replayed: true })
    assert.deepEqual(state(f), beforeReplay, 'original immutable receipt replay never reapplies stock')
    // REVERT-SET (owner, 6 Oct 2026): A's Redo is A's own recorded change on
    // A's own lot. B (a new lot at a new price) took nothing A needs, so A
    // comes back exactly and B stays -- the old exact-state rule refused it.
    // A lot that B REUSED is the real ABA case: test-stock-session-delta-replay.cjs.
    const attribution = (row) => ['supplier_id', 'supplier_name', 'unit_cost_usd', 'payment_status', 'credit_due_date', 'received_branch_id', 'expiry_date', 'notes', 'received_quantity', 'received_cost_usd', 'is_active'].map((c) => row[c])
    await replay(f, a, 'redo', 3)
    assert.deepEqual(attribution(f.sql.prepare('SELECT * FROM product_batches WHERE id=?').get(a.items[0].batchId)), attribution(aPostimage), 'A restored exactly')
    assert.equal(ap(1).credit_open_usd, 10)
    assert.equal(ap(2).cost_usd, 15, 'B untouched')
    await replay(f, a, 'undo', 4)
    assert.equal(ap(1).credit_open_usd, 0)
    assert.equal(ap(2).cost_usd, 15)
    await replay(f, b, 'undo', 0)
    assert.equal(ap(2).credit_open_usd, 0)
    await replay(f, b, 'redo', 1)
    assert.deepEqual(f.sql.prepare('SELECT * FROM product_batches WHERE id=?').get(b.items[0].batchId), bPostimage)
    assert.equal(ap(2).credit_open_usd, payment === 'credit' ? 15 : 0)
    assert.equal(f.sql.pragma('foreign_key_check').length, 0)
    console.log(`PASS receive after new-lot undo attributes B ${payment} correctly, AP and snapshots exact, prior redo stale through ABA`)
  }
  {
    const f = fixture()
    const r = await api.commitStockSession(f.env, user, createRequest())
    const app = loadStockSession('routes/actionHistory.ts').default
    const http = (path, method = 'GET', body, actor = user) => {
      const route = actor === user ? app : loadStockSession('routes/actionHistory.ts', actor).default
      return route.request(`http://local/${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }, f.env, { waitUntil(promise) { promise.catch(() => {}) } })
    }
    const detail = await http(`${r.actionHistoryId}/details`)
    assert.equal(detail.status, 200)
    const noCreate = { ...staff, permissions: JSON.stringify({ inventory: true, products: false }) }
    const listed = await (await http('', 'GET', null, noCreate)).json()
    assert.equal(listed.items[0].server_replayable, false)
    const saved = state(f)
    assert.equal((await http(`${r.actionHistoryId}/undo`, 'POST', { expected_generation: 0, require_applied: true }, noCreate)).status, 403)
    assert.deepEqual(state(f), saved)
    assert.equal((await http('', 'POST', { entity: 'stock_session', reversible: true, undo_payload: payload(f, r), redo_payload: payload(f, r) })).status, 403)
    assert.equal((await http(`${r.actionHistoryId}`, 'PATCH', { status: 'redoable' })).status, 403)
    assert.equal((await http(`${r.actionHistoryId}/undo`, 'POST', { expected_generation: true, require_applied: true })).status, 400)
    assert.deepEqual(state(f), saved)
    assert.equal((await http(`${r.actionHistoryId}/undo`, 'POST', { expected_generation: 0, require_applied: true })).status, 200)
    const undone = state(f)
    assert.equal((await http(`${r.actionHistoryId}/undo`, 'POST', { expected_generation: 0, require_applied: true })).status, 200)
    assert.deepEqual(state(f), undone)
    assert.equal((await http(`${r.actionHistoryId}/redo`, 'POST', { expected_generation: 1, require_applied: true })).status, 200)
    assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action IN ('action_undo','action_redo')").get().n, 0, 'generic route must not double-write audit')
    console.log('PASS actual HTTP details/permission union/forgery/status protection/strict generation and idempotent replay')
  }
  {
    const f = fixture()
    const r = await api.commitStockSession(f.env, user, createRequest())
    const initial = f.sql.prepare('SELECT * FROM products ORDER BY id').all()
    const batchAfter = f.sql.prepare('SELECT * FROM product_batches ORDER BY id').all()
    await replay(f, r, 'undo', 0)
    assert.deepEqual(f.sql.prepare('SELECT stock_quantity,is_active FROM products ORDER BY id').all(), [
      { stock_quantity: 0, is_active: 1 }, { stock_quantity: 0, is_active: 0 },
    ])
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM action_history').get().n, 1)
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n, 4)
    const undone = state(f)
    await replay(f, r, 'undo', 0)
    assert.deepEqual(state(f), undone, 'same-generation duplicate is an immutable replay')
    // A fresh module simulates browser/isolate reload; there is no local closure.
    await loadStockSession().replayStockSession(f.env, user, 'redo', r.actionHistoryId, 1, payload(f, r))
    assert.deepEqual(f.sql.prepare('SELECT * FROM products ORDER BY id').all(), initial)
    assert.deepEqual(f.sql.prepare('SELECT * FROM product_batches ORDER BY id').all(), batchAfter)
    assert.equal(f.sql.prepare('SELECT generation FROM stock_session_operations').get().generation, 2)
    assert.equal(f.sql.prepare('SELECT SUM(quantity) n FROM inventory_movements').get().n, 6)
    assert.equal(f.sql.pragma('foreign_key_check').length, 0)
    await replay(f, r, 'undo', 2)
    await replay(f, r, 'redo', 3)
    assert.deepEqual(f.sql.prepare('SELECT * FROM products ORDER BY id').all(), initial)
    console.log('PASS mixed fractional create/receive reload undo/redo, stable IDs, movement costs and repeated cycles')
  }
  {
    const f = fixture()
    f.sql.exec("INSERT INTO suppliers(id,name) VALUES(1,'Baseline supplier')")
    const baselineRequest = receiveRequest('baseline-receipt', 4)
    Object.assign(baselineRequest.items[0], { supplier_id: 1, supplier_name: 'Baseline supplier', payment_status: 'credit', credit_due_date: '2026-09-30', notes: 'Pre-existing attribution' })
    await api.commitStockSession(f.env, user, baselineRequest)
    const baseline = f.sql.prepare('SELECT * FROM product_batches').all()
    // The next delivery goes onto the baseline's received date because it is picked (owner, 27 Dec 2026: a new session is another time).
    const second = receiveRequest('next-receipt-01', 2)
    second.items[0].batch_id = baseline[0].id
    const r = await api.commitStockSession(f.env, user, second)
    await replay(f, r, 'undo', 0)
    assert.deepEqual(f.sql.prepare('SELECT * FROM product_batches').all(), baseline)
    assert.equal(f.sql.prepare('SELECT stock_quantity FROM products').get().stock_quantity, 4)
    console.log('PASS existing receipt metadata restored exactly without losing baseline stock')
  }
  // REVERT-SET (owner, 6 Oct 2026): a session Undo takes back exactly what the
  // session recorded. What the session did not write (a rename of a product it
  // only received into), a net-zero stock change, a metadata change undone
  // again, and a later sale that left the units the Undo needs no longer
  // refuse it; its own receipt rows changing still does.
  for (const [name, mutation] of [
    ['rename', "UPDATE products SET name='Changed' WHERE id=1"],
    ['stock ABA', 'UPDATE branch_stock SET quantity=quantity+1 WHERE product_id=1; UPDATE branch_stock SET quantity=quantity-1 WHERE product_id=1'],
    ['lot metadata ABA', "UPDATE product_batches SET notes='later'; UPDATE product_batches SET notes=NULL"],
  ]) {
    const f = fixture()
    const r = await api.commitStockSession(f.env, user, createRequest())
    const received = f.sql.prepare("SELECT SUM(quantity) q FROM stock_session_members WHERE product_id=1").get().q
    if (name === 'stock ABA') seedStockFixture(f.sql, () => f.sql.exec(mutation))
    else f.sql.exec(mutation)
    const branchBefore = f.sql.prepare('SELECT SUM(quantity) q FROM branch_stock WHERE product_id=1').get().q
    await replay(f, r, 'undo', 0)
    assert.equal(f.sql.prepare('SELECT SUM(quantity) q FROM branch_stock WHERE product_id=1').get().q, branchBefore - received, `${name}: exactly the session's units come back off`)
    assert.equal(f.sql.prepare('SELECT status FROM action_history').get().status, 'redoable')
    console.log(`PASS ${name} no longer refuses the session Undo; it takes back exactly its own units`)
  }
  {
    const f = fixture()
    const r = await api.commitStockSession(f.env, user, createRequest())
    f.sql.exec('UPDATE inventory_movements SET quantity=quantity+1 WHERE id=1')
    const before = state(f)
    await assert.rejects(replay(f, r, 'undo', 0), e => e.statusCode === 409)
    assert.deepEqual(state(f), before)
    console.log('PASS original movement edited refuses whole mixed session without history/audit writes')
  }
  {
    // The product held nothing before the session: a later sale of 1 took
    // units the Undo needs (2.5 left, 3.5 to take back) -- refused, coded.
    const f = fixture()
    const r = await api.commitStockSession(f.env, user, createRequest())
    seedStockFixture(f.sql, () => f.sql.exec('UPDATE products SET stock_quantity=stock_quantity-1 WHERE id=1; UPDATE branch_stock SET quantity=quantity-1 WHERE product_id=1'))
    const before = state(f)
    await assert.rejects(replay(f, r, 'undo', 0), e => e.statusCode === 409 && e.code === 'revert_insufficient_branch_stock'
      && JSON.stringify(e.params) === JSON.stringify({ available: 2.5, needed: 3.5, branch: 'Shop' }))
    assert.deepEqual(state(f), before)
    console.log('PASS later sale-like stock consumption of the units the Undo needs refuses it, coded with the numbers')
  }
  {
    const f = fixture()
    const r = await api.commitStockSession(f.env, user, receiveRequest())
    // Races in after the replay's reads: a sale that takes every unit the Undo needs.
    f.beforeCommit(sql => seedStockFixture(sql, () => sql.exec('UPDATE branch_batch_stock SET quantity=0; UPDATE branch_stock SET quantity=0; UPDATE products SET stock_quantity=0')))
    await assert.rejects(replay(f, r, 'undo', 0), e => e.statusCode === 409)
    for (const [table, column] of [['branch_batch_stock', 'quantity'], ['branch_stock', 'quantity'], ['products', 'stock_quantity']]) {
      assert.equal(f.sql.prepare(`SELECT COALESCE(SUM(${column}),0) n FROM ${table}`).get().n, 0)
    }
    assert.equal(f.sql.prepare("SELECT COUNT(*) n FROM system_flags WHERE key='stock_transaction_permit'").get().n, 0)
    assert.equal(f.sql.prepare('SELECT status FROM action_history').get().status, 'undoable')
    console.log('PASS race after replay reads (the units taken) fails the commit guard')
  }
  {
    const f = fixture()
    const r = await api.commitStockSession(f.env, user, createRequest())
    const before = state(f)
    for (const permissions of [{ inventory: 'review', products: true }, { inventory: true, products: false }]) {
      await assert.rejects(replay(f, r, 'undo', 0, { ...staff, permissions: JSON.stringify(permissions) }), e => e.statusCode === 403)
      assert.deepEqual(state(f), before)
    }
    for (const generation of [true, '0', -1, 0.5, null, undefined]) await assert.rejects(replay(f, r, 'undo', generation), e => e.statusCode === 400)
    f.loseNextCommitAcknowledgement()
    await replay(f, r, 'undo', 0)
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n, 4)
    f.loseNextCommitAcknowledgement()
    await replay(f, r, 'redo', 1)
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n, 6)
    console.log('PASS permission union, strict generation and undo/redo lost-ack exactly once')
  }
  for (const direction of ['undo', 'redo']) {
    const f = fixture()
    const r = await api.commitStockSession(f.env, user, createRequest())
    if (direction === 'redo') await replay(f, r, 'undo', 0)
    // Determine the plan size on a successful independent fixture, then fail
    // every statement boundary in the real batch. All prior writes roll back.
    const probe = fixture()
    const pr = await api.commitStockSession(probe.env, user, createRequest())
    if (direction === 'redo') await replay(probe, pr, 'undo', 0)
    await replay(probe, pr, direction, direction === 'undo' ? 0 : 1)
    const phases = probe.lastBatchLength()
    for (let i = 0; i < phases; i++) {
      const saved = state(f)
      f.failBatchStatement(i)
      await assert.rejects(replay(f, r, direction, direction === 'undo' ? 0 : 1), /injected replay phase/)
      assert.deepEqual(state(f), saved, `${direction} phase ${i} must be all-or-none`)
    }
    console.log(`PASS ${direction} rollback at every one of ${phases} statement boundaries`)
  }
  {
    const f = fixture()
    seedDistinctProducts(f, 25)
    const request = receiveRequest('largest-session-1')
    request.items = Array.from({ length: 25 }, (_, i) => ({ line_id: `line-${i}`, kind: 'receive', product_id: i + 1, quantity: 1, unit_cost_usd: 2 }))
    const r = await api.commitStockSession(f.env, user, request)
    await Promise.all([replay(f, r, 'undo', 0), replay(f, r, 'undo', 0)])
    assert.equal(f.sql.prepare('SELECT SUM(stock_quantity) quantity FROM products').get().quantity, 0)
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM inventory_movements').get().n, 50)
    await replay(f, r, 'redo', 1)
    assert.equal(f.sql.prepare('SELECT SUM(stock_quantity) quantity FROM products').get().quantity, 25)
    console.log('PASS 25 distinct members undo/redo aggregate exactly; concurrent same-generation applies once')
  }
  {
    const f = fixture()
    const r = await api.commitStockSession(f.env, user, createRequest())
    await replay(f, r, 'undo', 0)
    seedStockFixture(f.sql, () => f.sql.exec("INSERT INTO products(name,barcode,cost_price_usd,cost_price_khr,is_active) VALUES('New cream','CREAM',1.25,0,1)"))
    const saved = state(f)
    await assert.rejects(replay(f, r, 'redo', 1), e => e.statusCode === 409)
    assert.deepEqual(state(f), saved)
    console.log('PASS redo cannot reactivate a new product over a later duplicate identity')
  }
  {
    const f = fixture()
    seedStockFixture(f.sql, () => f.sql.exec("DELETE FROM branch_stock; INSERT INTO branches(id,name,is_active) VALUES(2,'Warehouse',1)"))
    const r = await api.commitStockSession(f.env, user, createRequest())
    const stocks = f.sql.prepare('SELECT * FROM branch_stock ORDER BY id').all()
    await replay(f, r, 'undo', 0)
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM branch_stock').get().n, 0)
    await replay(f, r, 'redo', 1)
    assert.deepEqual(f.sql.prepare('SELECT * FROM branch_stock ORDER BY id').all(), stocks)
    console.log('PASS absent stock rows and all-branch create seeds restore exact stable IDs')
  }
  {
    // A product with stock at two branches, stock-in at one of them. Undo and redo move the branch the session named and nothing else: the other
    // branch keeps its quantity, its row ids and its received dates, also when both branches hold the very date the session received.
    const places = (f) => ({
      products: f.sql.prepare('SELECT id, stock_quantity q FROM products ORDER BY id').all().map(row => ({ ...row })),
      branches: f.sql.prepare('SELECT id, product_id p, branch_id b, quantity q FROM branch_stock ORDER BY id').all().map(row => ({ ...row })),
      dates: f.sql.prepare('SELECT id, batch_id l, branch_id b, quantity q FROM branch_batch_stock ORDER BY id').all().map(row => ({ ...row })),
    })
    const whole = (f) => {
      assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM products p WHERE ABS(p.stock_quantity-(SELECT COALESCE(SUM(quantity),0) FROM branch_stock WHERE product_id=p.id))>0.000001').get().n, 0, 'product total = its branches')
      assert.equal(f.sql.prepare(`SELECT COUNT(*) n FROM branch_stock s WHERE ABS(s.quantity-(SELECT COALESCE(SUM(bs.quantity),0) FROM branch_batch_stock bs JOIN product_batches pb ON pb.id=bs.batch_id
        WHERE pb.variant_product_id=s.product_id AND bs.branch_id=s.branch_id))>0.000001`).get().n, 0, 'every branch = its received dates')
    }
    for (const sharedDate of [true, false]) for (const extraLine of [false, true]) {
      const f = fixture()
      seedStockFixture(f.sql, () => f.sql.exec("INSERT INTO branches(id,name,is_active) VALUES(2,'Warehouse',1)"))
      const at = (id, branch, quantity, date) => { const request = receiveRequest(id, quantity); request.defaults = { ...request.defaults, branch_id: branch, received_date: date }; return request }
      await api.commitStockSession(f.env, user, at('two-branches-shop', 1, 55, '2026-09-05'))
      await api.commitStockSession(f.env, user, at('two-branches-ware', 2, 20, '2026-09-05'))
      const start = places(f)
      const request = at('two-branches-more', 1, 5, sharedDate ? '2026-09-05' : '2026-09-06')
      if (extraLine) request.items.push({ line_id: 'line-002', kind: 'create_receive', quantity: 2, unit_cost_usd: 1, product: { name: 'New cream', barcode: 'CREAM', cost_price_usd: 1 } })
      const receipt = await api.commitStockSession(f.env, user, request)
      const received = places(f); whole(f)
      await replay(f, receipt, 'undo', 0)
      const undone = places(f); whole(f)
      const old = (state) => ({ products: state.products.filter(row => row.id === 1), branches: state.branches.filter(row => row.p === 1), dates: state.dates.filter(row => start.dates.some(date => date.id === row.id)) })
      assert.deepEqual(old(undone), start, `undo gives the exact start back (${sharedDate ? 'same' : 'new'} date)`)
      await replay(f, receipt, 'redo', 1)
      assert.deepEqual(places(f), received, 'redo gives the received state back'); whole(f)
      await replay(f, receipt, 'undo', 2)
      assert.deepEqual(places(f), undone, 'a second undo is the first one again'); whole(f)
    }
    console.log('PASS undo and redo of a stock-in leave the other branches of the product alone')
  }
}

module.exports = { payload, state, createRequest }
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1 })
