'use strict'
// A person who lowers a stock figure chooses a saved reason and writes a Note; the server stores "Reason: note" and what the reason counts as (count, broken, lost, or nothing yet),
// and Undo and Redo keep them (A258, A274). These shops have no list of their own, so they have the first one (lib/stockReason.ts): Broken, Expired, Missing, Correction, ...
// The real routes and writers over every migration: POST /api/inventory/adjust (Remove, Set of the total, Set of one received date, Set of several), units set aside as damaged and
// their disposal, and POST /api/inventory/clear. The rule itself is tested in test-stock-kind-rule-pure.cjs, the loss figures in test-removal-losses-pure.cjs.
// Run (from cloudflare/): node scripts/test-stock-kind-writers-pure.cjs
const assert = require('node:assert/strict')
const { createLotSetWorld } = require('./harness/lot_set_world.cjs')

const w = createLotSetWorld()
const { replayStockLotSet } = w.lot
let failed = 0, sent = 0
async function check(name, run) {
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`, error) }
}

const adjust = (f, body, world = w) => world.call(f, 'POST', '/api/inventory/adjust', { productId: 1, branchId: 1, client_request_id: `kind-writers-${++sent}`, ...body })
const post = (f, url, body) => w.call(f, 'POST', url, { client_request_id: `kind-writers-${++sent}`, ...body })
const rows = (f, after = 0) => f.raw.prepare('SELECT movement_type t, quantity q, removal_kind kind, batch_id lot, reason FROM inventory_movements WHERE id>? ORDER BY id').all(after).map((row) => ({ ...row }))
const last = (f) => Number(f.raw.prepare('SELECT COALESCE(MAX(id),0) n FROM inventory_movements').get().n)
const short = (list) => list.map((row) => `${row.t} ${row.q} ${row.kind}`)
const stock = (f) => [1, 10, 11].map((id) => Number((id === 1 ? f.raw.prepare('SELECT quantity q FROM branch_stock WHERE product_id=1 AND branch_id=1') : f.raw.prepare(`SELECT quantity q FROM branch_batch_stock WHERE batch_id=${id} AND branch_id=1`)).get()?.q ?? 0))
const losses = (f) => {
  const { removalLossMovementWhere } = w.load('lib/removalLosses.ts')
  return f.raw.prepare(`SELECT COALESCE(SUM(m.quantity),0) q FROM inventory_movements m WHERE ${removalLossMovementWhere('m')}`).get().q
}
const history = (f) => f.raw.prepare('SELECT id, undo_payload FROM action_history ORDER BY id DESC LIMIT 1').get()
async function press(f, direction, user = w.actor) {
  const row = history(f), payload = JSON.parse(row.undo_payload)
  await replayStockLotSet(f.env, user, direction, row.id, payload.generation, payload)
}
/** A refusal that writes nothing, with its code. */
async function refused(f, answer, status, code) {
  const before = w.snapshot(f), got = await answer()
  assert.deepEqual([got.status, got.body.code], [status, code], JSON.stringify(got.body))
  assert.ok(typeof got.body.error === 'string' && got.body.error.length > 5)
  assert.equal(w.snapshot(f), before, 'a refused correction writes nothing')
}

async function main() {
  await check('Remove: asks the reason, then the Note, and stores both with what the reason counts as', async () => {
    const f = w.world()
    await refused(f, () => adjust(f, { type: 'remove', quantity: 1, batchId: 10, reason: 'dropped' }), 400, 'stock_reason_required')
    await refused(f, () => adjust(f, { type: 'remove', quantity: 1, batchId: 10, reason: 'dropped', stock_reason: 'Gone' }), 400, 'stock_reason_required')
    await refused(f, () => adjust(f, { type: 'remove', quantity: 1, batchId: 10, reason: 'dropped', removal_kind: 'lost' }), 400, 'stock_reason_required')
    await refused(f, () => adjust(f, { type: 'remove', quantity: 1, batchId: 10, stock_reason: 'Broken' }), 400, 'stock_note_required')
    for (const [label, kind] of [['Correction', 'count'], ['Broken', 'broken'], ['Missing', 'lost']]) {
      const from = last(f)
      // The group the page sends is not read.
      assert.equal((await adjust(f, { type: 'remove', quantity: 1, batchId: 10, reason: 'Dropped', stock_reason: label, removal_kind: 'count' })).status, 200)
      assert.deepEqual(rows(f, from), [{ t: 'remove', q: 1, kind, lot: 10, reason: `${label}: Dropped` }])
    }
    assert.equal(losses(f), 2, 'a correction is no loss')
    const audit = JSON.parse(f.raw.prepare("SELECT details FROM audit_logs WHERE action='stock_remove' ORDER BY id DESC LIMIT 1").get().details)
    assert.deepEqual([audit.removal_kind, audit.reason], ['lost', 'Missing: Dropped'])
  })

  await check('An older page sends its one text: a saved reason is taken, anything else is refused', async () => {
    const f = w.world()
    await refused(f, () => adjust(f, { type: 'remove', quantity: 1, batchId: 10, reason: 'broken cap' }), 400, 'stock_reason_required')
    assert.equal((await adjust(f, { type: 'remove', quantity: 1, batchId: 10, reason: 'Broken' })).status, 200)
    assert.deepEqual(rows(f).map((row) => [row.kind, row.reason]), [['broken', 'Broken']])
  })

  await check('A reason nobody has marked yet: the units are a loss, not sorted, also when some only moved to another date', async () => {
    const f = w.world()
    f.raw.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('inventory_saved_reasons',?)")
      .run(JSON.stringify([{ type: 'adjust', label: 'Expired', counts_as: 'broken' }, { type: 'adjust', label: 'Shelf 3' }]))
    await refused(f, () => adjust(f, { type: 'remove', quantity: 1, reason: 'x', stock_reason: 'Missing' }), 400, 'stock_reason_required')
    assert.equal((await adjust(f, { type: 'remove', quantity: 1, batchId: 10, reason: 'x', stock_reason: 'Shelf 3' })).status, 200)
    assert.deepEqual([short(rows(f)), losses(f)], [['remove 1 null'], 1])
    const from = last(f)
    // Date 10 goes 2 to 4, date 11 goes 7 to 3: 2 units moved, 2 are gone.
    const set = { type: 'set', setScope: 'lot', expectedBranchQuantity: 9, reason: 'By date', stock_reason: 'Shelf 3',
      lots: [{ batchId: 10, quantity: 4, expectedLotQuantity: 2 }, { batchId: 11, quantity: 3, expectedLotQuantity: 7 }] }
    assert.equal((await adjust(f, set)).status, 200)
    const wrote = ['adjustment 2 null', 'remove 2 count', 'remove 2 null']
    assert.deepEqual([short(rows(f, from)), losses(f)], [wrote, 3])
    await press(f, 'undo')
    const undone = last(f)
    await press(f, 'redo')
    assert.deepEqual([short(rows(f, undone)), losses(f)], [wrote, 3])
  })

  await check('Remove without a received date: every unit has the group', async () => {
    const f = w.world()
    assert.equal((await adjust(f, { type: 'remove', quantity: 5, reason: 'Water damage', stock_reason: 'Broken' })).status, 200)
    assert.deepEqual(short(rows(f)), ['remove 5 broken'])
  })

  await check('Set of the total: lower asks both, higher asks the Note and an existing date, the same figure asks nothing', async () => {
    const f = w.world()
    await refused(f, () => adjust(f, { type: 'set', quantity: 8, reason: 'counted' }), 400, 'stock_reason_required')
    await refused(f, () => adjust(f, { type: 'set', quantity: 8, stock_reason: 'Correction' }), 400, 'stock_note_required')
    assert.equal((await adjust(f, { type: 'set', quantity: 8, reason: 'Counted twice', stock_reason: 'Correction' })).status, 200)
    assert.deepEqual(rows(f).map(({ t, q, kind, reason }) => [t, q, kind, reason]), [['remove', 2, 'count', 'Correction: Counted twice (Set to 8)']])
    assert.equal((await adjust(f, { type: 'set', quantity: 8 })).status, 200)
    await refused(f, () => adjust(f, { type: 'set', quantity: 9, attribution: 'correction', reason: 'found one' }), 400, 'stock_date_required')
    await refused(f, () => adjust(f, { type: 'set', quantity: 9, attribution: 'correction', batchId: 11 }), 400, 'stock_note_required')
    const from = last(f)
    assert.equal((await adjust(f, { type: 'set', quantity: 9, attribution: 'correction', batchId: 11, reason: 'Found one' })).status, 200)
    assert.deepEqual(short(rows(f, from)), ['adjustment 1 null'])
  })

  await check('An Add marked as a correction names an existing date; it never makes a new one', async () => {
    const f = w.world()
    await refused(f, () => adjust(f, { type: 'add', quantity: 2, attribution: 'correction', reason: 'found' }), 400, 'stock_date_required')
    await refused(f, () => adjust(f, { type: 'add', quantity: 2, attribution: 'correction', reason: 'found', receivedDate: '2026-10-01' }), 400, 'stock_date_required')
    assert.equal((await adjust(f, { type: 'add', quantity: 2, attribution: 'correction', reason: 'Found', batchId: 11 })).status, 200)
    assert.equal(f.raw.prepare('SELECT COUNT(*) n FROM product_batches WHERE variant_product_id=1').get().n, 2)
  })

  await check('A new date in a Set of the total is only for a person who may add stock with cost', async () => {
    const plain = createLotSetWorld({ actor: { permissions: JSON.stringify({ inventory: true, products: true, product_cost_edit: false }) } })
    const f = plain.world(), before = plain.snapshot(f)
    const got = await adjust(f, { type: 'set', quantity: 12, reason: 'more than recorded', receivedDate: '2026-10-01' }, plain)
    assert.deepEqual([got.status, got.body.code], [403, 'stock_new_date_not_allowed'])
    assert.equal(plain.snapshot(f), before)
  })

  await check('Set of one received date: both asked, Undo and Redo keep them, and somebody\'s later sorting is what a Redo repeats', async () => {
    const f = w.world()
    const body = { type: 'set', setScope: 'lot', batchId: 11, quantity: 4 }
    await refused(f, () => adjust(f, { ...body, reason: 'counted' }), 400, 'stock_reason_required')
    await refused(f, () => adjust(f, { ...body, stock_reason: 'Missing' }), 400, 'stock_note_required')
    assert.equal((await adjust(f, { ...body, reason: 'Not on the shelf', stock_reason: 'Missing' })).status, 200)
    assert.deepEqual([short(rows(f)), losses(f), stock(f)], [['remove 3 lost'], 3, [7, 3, 4]])
    await press(f, 'undo')
    assert.deepEqual([short(rows(f)).at(-1), losses(f), stock(f)], ['adjustment 3 null', 0, [10, 3, 7]])
    await press(f, 'redo')
    assert.deepEqual([short(rows(f)).at(-1), losses(f), stock(f)], ['remove 3 lost', 3, [7, 3, 4]])
    assert.match(rows(f).at(-1).reason, /^Redo: Missing: Not on the shelf \(/)
    assert.deepEqual(JSON.parse(f.raw.prepare("SELECT details FROM audit_logs WHERE action='stock_set' ORDER BY id DESC LIMIT 1").get().details).reason, 'Missing: Not on the shelf')
    await press(f, 'undo')
    f.raw.exec("UPDATE inventory_movements SET removal_kind='broken' WHERE removal_kind='lost'")
    await press(f, 'redo')
    assert.equal(short(rows(f)).at(-1), 'remove 3 broken')
    const from = last(f)
    assert.equal((await adjust(f, { ...body, quantity: 6, reason: 'Two found' })).status, 200)
    assert.deepEqual(short(rows(f, from)), ['adjustment 2 null'], 'a raised date has a Note and no reason')
  })

  await check('A Set recorded before the reasons: its Redo keeps what the old row was sorted into, and its own text', async () => {
    const f = w.world()
    assert.equal((await adjust(f, { type: 'set', setScope: 'lot', batchId: 11, quantity: 4, reason: 'old', stock_reason: 'Missing' })).status, 200)
    f.raw.exec("UPDATE stock_lot_adjustment_operations SET request_json=json_remove(request_json,'$.stock_reason'),revision_json=json_remove(revision_json,'$.reason','$.removal_kind'); UPDATE inventory_movements SET removal_kind=NULL")
    await press(f, 'undo')
    await press(f, 'redo')
    assert.equal(short(rows(f)).at(-1), 'remove 3 null', 'not sorted stays not sorted: nothing is chosen for a person')
    assert.match(rows(f).at(-1).reason, /^Redo: old \(/)
  })

  const dates = (first, second) => ({ type: 'set', setScope: 'lot', expectedBranchQuantity: 10,
    lots: [{ batchId: 10, quantity: first, expectedLotQuantity: 3 }, { batchId: 11, quantity: second, expectedLotQuantity: 7 }] })
  await check('Set of several dates, total down: both asked; units that only moved to another date are a count, not a loss', async () => {
    const f = w.world()
    await refused(f, () => adjust(f, { ...dates(5, 3), reason: 'counted by date' }), 400, 'stock_reason_required')
    await refused(f, () => adjust(f, { ...dates(5, 3), stock_reason: 'Missing' }), 400, 'stock_note_required')
    // Date 10 goes 3 to 5, date 11 goes 7 to 3: 2 units moved, 2 units are gone.
    assert.equal((await adjust(f, { ...dates(5, 3), reason: 'By date', stock_reason: 'Missing' })).status, 200)
    const wrote = ['adjustment 2 null', 'remove 2 count', 'remove 2 lost']
    assert.deepEqual([short(rows(f)), losses(f), stock(f)], [wrote, 2, [8, 5, 3]])
    const line = JSON.parse(f.raw.prepare("SELECT details FROM audit_logs WHERE action='stock_set' ORDER BY id DESC LIMIT 1").get().details)
    assert.deepEqual([line.reason, line.removal_kind], ['Missing: By date', 'lost'], 'the History line names the reason too')
    let from = last(f)
    await press(f, 'undo')
    assert.deepEqual([short(rows(f, from)).sort(), losses(f), stock(f)], [['adjustment 2 null', 'adjustment 2 null', 'remove 2 null'], 0, [10, 3, 7]])
    const open = f.raw.prepare(`SELECT COUNT(*) n FROM inventory_movements s WHERE s.reference_id LIKE 'stock-set:%' AND NOT EXISTS(SELECT 1 FROM inventory_movements r WHERE r.reference_id='revert:' || s.id)`).get().n
    assert.equal(open, 0, 'every row of the undone Set is marked as taken back')
    from = last(f)
    await press(f, 'redo')
    assert.deepEqual([short(rows(f, from)), losses(f), stock(f)], [wrote, 2, [8, 5, 3]])
    await press(f, 'undo')
    assert.deepEqual([losses(f), stock(f)], [0, [10, 3, 7]])
  })

  await check('Set of several dates as a count: one row per date', async () => {
    const f = w.world()
    assert.equal((await adjust(f, { ...dates(5, 3), reason: 'By date', stock_reason: 'Correction' })).status, 200)
    assert.deepEqual([short(rows(f)), losses(f)], [['adjustment 2 null', 'remove 4 count'], 0])
  })

  await check('Set of several dates, the same total: a Note, no reason, saved as a count', async () => {
    const f = w.world()
    await refused(f, () => adjust(f, dates(4, 6)), 400, 'stock_note_required')
    assert.equal((await adjust(f, { ...dates(4, 6), reason: 'One was on the wrong date' })).status, 200)
    assert.deepEqual([short(rows(f)), losses(f)], [['adjustment 1 null', 'remove 1 count'], 0])
    await press(f, 'undo')
    await press(f, 'redo')
    assert.deepEqual([short(rows(f)).slice(-2), losses(f), stock(f)], [['adjustment 1 null', 'remove 1 count'], 0, [10, 4, 6]])
  })

  await check('Units set aside as damaged ask only the Note; disposed of they are broken', async () => {
    const f = w.world()
    const aside = { type: 'remove', quantity: 2, batchId: 11, conditionTag: 'broken' }
    await refused(f, () => adjust(f, aside), 400, 'stock_note_required')
    assert.equal((await adjust(f, { ...aside, reason: 'Cracked caps' })).status, 200)
    assert.deepEqual([short(rows(f)), losses(f)], [['damage_out 2 null'], 0])
    const held = { productId: 1, branchId: 1, quantity: 2, conditionTag: 'broken' }
    await refused(f, () => post(f, '/api/inventory/tagged-lots/dispose', held), 400, 'stock_note_required')
    await refused(f, () => post(f, '/api/inventory/tagged-lots/dispose', { ...held, reason: 'x'.repeat(600) }), 400, 'reason_too_long')
    assert.equal((await post(f, '/api/inventory/tagged-lots/dispose', { ...held, reason: 'Thrown away' })).status, 200)
    assert.deepEqual([short(rows(f)).at(-1), losses(f)], ['write_off 2 broken', 2])
  })

  await check('Set No Stock: one reason and one Note for all; Undo and Redo keep them', async () => {
    const { Hono } = require('hono')
    const { replayStockClear } = w.load('lib/stockClear.ts')
    const app = new Hono()
    app.route('/api/inventory/clear', w.load('routes/stockClear.ts').default)
    const f = w.world()
    const clear = async (extra) => {
      const pending = []
      const answer = await app.request('/api/inventory/clear', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_request_id: `kind-writers-${++sent}`, products: [{ productId: 1, shown: 10 }], ...extra }) }, f.env, { waitUntil: (work) => pending.push(work), passThroughOnException() {} })
      await Promise.allSettled(pending)
      return { status: answer.status, body: await answer.json() }
    }
    await refused(f, () => clear({ reason: 'gone' }), 400, 'stock_reason_required')
    await refused(f, () => clear({ stock_reason: 'Missing' }), 400, 'stock_note_required')
    const done = await clear({ reason: 'Stolen', stock_reason: 'Missing' })
    assert.deepEqual([done.status, done.body.units], [200, 10], JSON.stringify(done.body))
    assert.deepEqual([short(rows(f)), losses(f), stock(f)], [['remove 3 lost', 'remove 7 lost'], 10, [0, 0, 0]])
    const again = async (direction) => { const row = history(f), payload = JSON.parse(row.undo_payload); await replayStockClear(f.env, w.actor, direction, row.id, payload.generation, payload) }
    await again('undo')
    assert.deepEqual([losses(f), stock(f)], [0, [10, 3, 7]])
    await again('redo')
    assert.deepEqual([short(rows(f)).slice(-2), losses(f), stock(f)], [['remove 3 lost', 'remove 7 lost'], 10, [0, 0, 0]])
  })

  process.exitCode = failed ? 1 : 0
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
