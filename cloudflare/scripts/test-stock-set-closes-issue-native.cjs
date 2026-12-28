'use strict'
// INV S6 (VERIFY-INV-B N2, audit G14): a direct Set closes the Issue it fixes, server side, in the same atomic batch as the Set; issue_closed in the answer says whether it did.
// Real routes (POST /api/inventory/adjust, PATCH /api/batches/:id/branches/:branchId), the real stock writer and its Undo/Redo, over every migration.
//   - two differing dates, Set one: the Issue stays (issue_closed false), no count rows;
//   - the Set that makes every line match closes it: true, one new count, written by the same batch as the Set (a stale figure writes neither);
//   - a count waiting for approval: false and the approval untouched;
//   - double apply: the same request answers the same, one count; Undo reopens the Issue (a copy of the closed count), once; Redo closes it again; a newer count is never disturbed by an Undo.
// Run: node scripts/test-stock-set-closes-issue-native.cjs
const assert = require('node:assert/strict')
const { createLotSetWorld } = require('./harness/lot_set_world.cjs')

const { bundle } = require('./harness/ic-grouped-world.cjs')

const overlayRead = bundle('inventoryCheckOverlay.ts')
const w = createLotSetWorld()
const ON = { ic_lot_counts: 'on' }
const adjust = (f, body = {}) => w.call(f, 'POST', '/api/inventory/adjust', { type: 'set', setScope: 'lot', productId: 1, branchId: 1, batchId: 11, quantity: 5, expectedLotQuantity: 7, reason: 'Physical count', stock_reason: 'Correction', client_request_id: 'inventory_set_x1234567', ...body })
const patch = (f, body = {}) => w.call(f, 'PATCH', '/api/batches/11/branches/1', { quantity: 5, expectedLotQuantity: 7, reason: 'Physical count', stock_reason: 'Correction', client_request_id: 'batches_set_x1234567', ...body })
const failures = []
async function check(name, run) { try { await run(); console.log('PASS ' + name) } catch (error) { failures.push(name); console.error('FAIL ' + name, error) } }
const T0 = '2026-11-09T01:00:00.000Z'
// An old count of product 1 at branch 1 that is an Issue, decided or not: lines = [[batchId, counted, seen]] (per received date), or none (an older product-level count).
function issue(f, { session = 'issue-session-1', lines = null, counted = 8, seen = 10, at = T0, productId = 1 } = {}) {
  f.raw.exec('PRAGMA foreign_keys=OFF')
  const total = lines ? lines.reduce((sum, line) => sum + line[1], 0) : counted, base = lines ? lines.reduce((sum, line) => sum + line[2], 0) : seen
  f.raw.prepare(`INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at,closed_at) VALUES(?,NULL,1,8,'','closed',0,'{}',?,?,?)`).run(session, at, at, at)
  f.raw.prepare(`INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json,state,counted_quantity,reason,revision,updated_by,updated_at)
    VALUES(?,?,1,'{}',?,'{}','issue',?,'Count differs from stock',1,8,?)`).run(session, productId, base, total, at)
  for (const [batchId, lineCounted, lineSeen] of lines || []) {
    f.raw.prepare(`INSERT INTO inventory_check_lot_lines(session_id,product_id,branch_id,batch_id,scope,seen_quantity,counted_quantity,seen_source,created_at) VALUES(?,?,1,?,?,?,?,'screen',?)`)
      .run(session, productId, batchId, batchId === 0 ? 'branch' : 'lot', lineSeen, lineCounted, at)
  }
  f.raw.exec('PRAGMA foreign_keys=ON')
}
const sessions = f => f.raw.prepare('SELECT id,title,status,scope_json FROM inventory_check_sessions ORDER BY started_at,rowid').all()
const added = f => sessions(f).filter(row => JSON.parse(row.scope_json).membership === 'stock_set' || JSON.parse(row.scope_json).membership === 'stock_set_undo')
const latest = f => f.raw.prepare(`SELECT i.session_id,i.state,i.counted_quantity FROM inventory_check_sessions s JOIN inventory_check_items i ON i.session_id=s.id AND i.branch_id=s.branch_id
  WHERE s.branch_id=1 AND i.product_id=1 AND i.state IN ('done','issue') ORDER BY i.updated_at DESC, i.session_id DESC LIMIT 1`).get()
const events = f => f.raw.prepare("SELECT action,session_id,request_id FROM inventory_check_events WHERE request_id LIKE 'stock-set-%' ORDER BY id").all()
const historyOf = f => f.raw.prepare("SELECT id,undo_payload FROM action_history WHERE entity='stock_quantity_set' ORDER BY id DESC LIMIT 1").get()
const replay = (f, direction, generation) => { const row = historyOf(f); return w.lot.replayStockLotSet(f.env, w.actor, direction, row.id, generation, JSON.parse(row.undo_payload)) }
const lotQuantity = (f, batch) => f.raw.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=? AND branch_id=1').get(batch).quantity

async function main() {
  await check('two differing dates, Set one: the Issue stays, issue_closed is false and no count row is written', async () => {
    const f = w.world({ switches: ON }); issue(f, { lines: [[10, 2, 3], [11, 5, 7]] })
    const done = await adjust(f, { batchId: 10, quantity: 2, expectedLotQuantity: 3 })
    assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(done.body.issue_closed, false)
    assert.equal(sessions(f).length, 1, 'no count row'); assert.equal(events(f).length, 0); assert.equal(latest(f).state, 'issue')
    assert.equal(lotQuantity(f, 10), 2, 'the Set itself stands')
  })

  await check('the Set that makes every line match closes it (true), writing one count with the existing create and close events', async () => {
    const f = w.world({ switches: ON }); issue(f, { lines: [[10, 2, 3], [11, 5, 7]] })
    await adjust(f, { batchId: 10, quantity: 2, expectedLotQuantity: 3, client_request_id: 'inventory_set_first01' })
    const done = await adjust(f, { quantity: 5, expectedLotQuantity: 7 })
    assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(done.body.issue_closed, true)
    const made = added(f); assert.equal(made.length, 1); assert.equal(made[0].status, 'closed'); assert.equal(made[0].title, 'Set from Inventory')
    assert.equal(JSON.parse(made[0].scope_json).closes, 'issue-session-1'); assert.equal(JSON.parse(made[0].scope_json).operation, done.body.operation_id)
    const now = latest(f); assert.equal(now.session_id, made[0].id); assert.equal(now.state, 'done'); assert.equal(now.counted_quantity, 7, 'counted = the branch total after the Set (2 + 5)')
    assert.deepEqual(events(f).map(row => row.action), ['create', 'close'])
    assert.equal(f.raw.prepare('SELECT quantity FROM branch_stock WHERE product_id=1 AND branch_id=1').get().quantity, 7)
    assert.equal(JSON.parse(f.raw.prepare('SELECT response_json FROM stock_lot_adjustment_operations WHERE id=?').get(done.body.operation_id).response_json).issue_closed, true, 'the stored answer says so')
  })

  await check('the close is atomic with the Set: a stale figure refuses the Set and writes no count', async () => {
    const f = w.world({ switches: ON }); issue(f, { lines: [[10, 3, 3], [11, 5, 7]] })
    f.control.before = raw => { raw.exec('PRAGMA foreign_keys=OFF'); w.seed(f, 'UPDATE branch_batch_stock SET quantity=8 WHERE batch_id=11 AND branch_id=1') }
    const refused = await adjust(f)
    assert.equal(refused.status, 409, JSON.stringify(refused.body)); assert.equal(sessions(f).length, 1); assert.equal(events(f).length, 0)
    assert.equal(lotQuantity(f, 11), 8, 'and the Set did not land either')
  })

  await check('PATCH /api/batches (Manage received dates) closes the Issue the same way', async () => {
    const f = w.world({ switches: ON }); issue(f, { lines: [[10, 3, 3], [11, 5, 7]] })
    const done = await patch(f)
    assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(done.body.issue_closed, true); assert.equal(added(f).length, 1)
  })

  await check('a count waiting for approval: false, and the approval is untouched', async () => {
    const f = w.world({ switches: ON }); w.dateCount(f, { lines: [[10, 3, 3], [11, 5, 7]] })
    const approvalBefore = JSON.stringify(f.raw.prepare('SELECT * FROM inventory_check_approvals').all())
    const done = await adjust(f)
    assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(done.body.issue_closed, false)
    assert.equal(sessions(f).length, 1); assert.equal(JSON.stringify(f.raw.prepare('SELECT * FROM inventory_check_approvals').all()), approvalBefore)
    assert.equal(f.raw.prepare('SELECT status FROM inventory_check_approvals').get().status, 'pending')
  })

  await check('an older product-level count (no lines) closes when the branch total equals its counted figure, and not otherwise', async () => {
    const f = w.world({ switches: ON }); issue(f, { counted: 8, seen: 10 })
    const miss = await adjust(f, { quantity: 6, expectedLotQuantity: 7 }) // branch 9, counted 8
    assert.equal(miss.body.issue_closed, false); assert.equal(added(f).length, 0)
    const hit = await adjust(f, { quantity: 5, expectedLotQuantity: 6, client_request_id: 'inventory_set_second1' }) // branch 8
    assert.equal(hit.body.issue_closed, true); assert.equal(latest(f).counted_quantity, 8)
  })

  await check('a branch-total line is judged against the branch quantity', async () => {
    const f = w.world({ switches: ON }); issue(f, { lines: [[0, 8, 10]] })
    const done = await adjust(f, { setScope: 'branch', batchId: 11, quantity: 8, expectedLotQuantity: undefined, expectedBranchQuantity: 10 })
    assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(done.body.issue_closed, true)
  })

  await check('a product whose latest count is OK, or that was never counted, closes nothing; the switch OFF closes nothing', async () => {
    const f = w.world({ switches: ON })
    assert.equal((await adjust(f)).body.issue_closed, false, 'never counted'); assert.equal(sessions(f).length, 0)
    const g = w.world({ switches: {} }); issue(g, { lines: [[10, 3, 3], [11, 5, 7]] })
    assert.equal((await adjust(g)).body.issue_closed, false, 'switch OFF'); assert.equal(sessions(g).length, 1)
    const h = w.world({ switches: ON }); issue(h, { lines: [[10, 3, 3], [11, 5, 7]] })
    h.raw.exec("UPDATE inventory_check_items SET state='done',reason=NULL")
    assert.equal((await adjust(h)).body.issue_closed, false, 'latest is OK'); assert.equal(sessions(h).length, 1)
  })

  await check('double apply: the same request answers the same and writes one count', async () => {
    const f = w.world({ switches: ON }); issue(f, { lines: [[10, 3, 3], [11, 5, 7]] })
    const first = await adjust(f), again = await adjust(f)
    assert.equal(first.body.issue_closed, true); assert.equal(again.status, 200); assert.equal(again.body.replayed, true); assert.equal(again.body.issue_closed, true)
    assert.equal(added(f).length, 1); assert.equal(events(f).length, 2); assert.equal(lotQuantity(f, 11), 5)
  })

  await check('a Set to the figure stock already has (a sale got there first) still closes the Issue when every line now matches; and does nothing when one does not', async () => {
    const f = w.world({ switches: ON }); issue(f, { lines: [[10, 3, 3], [11, 5, 7]] })
    w.seed(f, 'UPDATE branch_batch_stock SET quantity=5 WHERE batch_id=11 AND branch_id=1; UPDATE branch_stock SET quantity=8 WHERE product_id=1 AND branch_id=1; UPDATE products SET stock_quantity=8 WHERE id=1')
    const movements = f.raw.prepare('SELECT COUNT(*) AS n FROM inventory_movements').get().n
    const done = await adjust(f, { quantity: 5, expectedLotQuantity: 5 })
    assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(done.body.quantity, 0, 'nothing moved'); assert.equal(done.body.issue_closed, true)
    assert.equal(added(f).length, 1); assert.equal(latest(f).state, 'done'); assert.equal(latest(f).counted_quantity, 8)
    assert.equal(f.raw.prepare('SELECT COUNT(*) AS n FROM inventory_movements').get().n, movements, 'no movement, no history row: nothing to undo')
    const again = await adjust(f, { quantity: 5, expectedLotQuantity: 5, client_request_id: 'inventory_set_again001' })
    assert.equal(again.body.issue_closed, false, 'the Issue is already closed'); assert.equal(added(f).length, 1)
    const g = w.world({ switches: ON }); issue(g, { lines: [[10, 3, 3], [11, 4, 7]] })
    w.seed(g, 'UPDATE branch_batch_stock SET quantity=5 WHERE batch_id=11 AND branch_id=1; UPDATE branch_stock SET quantity=8 WHERE product_id=1 AND branch_id=1; UPDATE products SET stock_quantity=8 WHERE id=1')
    const kept = await adjust(g, { quantity: 5, expectedLotQuantity: 5 })
    assert.equal(kept.body.issue_closed, false); assert.equal(sessions(g).length, 1)
  })

  await check('Undo reopens the Issue (a copy of the closed count and its lines), once; Redo closes it again', async () => {
    const f = w.world({ switches: ON }); issue(f, { lines: [[10, 3, 3], [11, 5, 7]] })
    await adjust(f)
    await replay(f, 'undo', 0)
    assert.equal(lotQuantity(f, 11), 7, 'stock is back')
    let now = latest(f); assert.equal(now.state, 'issue', 'the Issue is open again'); assert.notEqual(now.session_id, 'issue-session-1'); assert.equal(now.counted_quantity, 8)
    assert.deepEqual(f.raw.prepare('SELECT batch_id,counted_quantity,seen_quantity FROM inventory_check_lot_lines WHERE session_id=? ORDER BY batch_id').all(now.session_id).map(row => ({ ...row })),
      [{ batch_id: 10, counted_quantity: 3, seen_quantity: 3 }, { batch_id: 11, counted_quantity: 5, seen_quantity: 7 }])
    const afterUndo = sessions(f).length
    await replay(f, 'undo', 0) // already undone: a no-op
    assert.equal(sessions(f).length, afterUndo, 'undoing twice reopens once')
    await replay(f, 'redo', 1)
    assert.equal(lotQuantity(f, 11), 5); now = latest(f); assert.equal(now.state, 'done'); assert.equal(now.counted_quantity, 8)
    const closesOf = id => JSON.parse(f.raw.prepare('SELECT scope_json FROM inventory_check_sessions WHERE id=?').get(id).scope_json).closes
    assert.equal(closesOf(now.session_id), 'issue-session-1', 'the Redo names the count the first Set closed, not the Undo copy (a waiting mark is looked up through that name)')
    // What the row reads: the approval of the count the record names, through the real overlay statement, after every step.
    f.raw.prepare("UPDATE inventory_check_sessions SET approval_state='waiting' WHERE id='issue-session-1'").run()
    const rowApproval = () => f.raw.prepare(overlayRead.COUNT_ENTRIES_SQL).all({ ids: JSON.stringify([1]), branchId: 1, organization: null }).map(r => r.approval_state)
    assert.deepEqual(rowApproval(), ['waiting'], 'after the Set and the Redo the row reads the waiting mark of the count the Set closed')
    await replay(f, 'undo', 2)
    assert.equal(latest(f).state, 'issue', 'a second Undo reopens it again')
    assert.deepEqual(rowApproval(), ['waiting'], 'after the second Undo the row reads it through the copy')
    await replay(f, 'redo', 3)
    assert.equal(closesOf(latest(f).session_id), 'issue-session-1', 'the second Redo still names the first count')
    assert.deepEqual(rowApproval(), ['waiting'], 'after the second Redo the row reads it through the record')
    await replay(f, 'undo', 4)
    assert.deepEqual(rowApproval(), ['waiting'], 'after the third Undo as well')
  })

  await check('an Undo never disturbs a newer count: if the product was counted since, the Issue is not reopened', async () => {
    const f = w.world({ switches: ON }); issue(f, { lines: [[10, 3, 3], [11, 5, 7]] })
    await adjust(f)
    f.raw.exec('PRAGMA foreign_keys=OFF')
    f.raw.exec(`INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at,closed_at) VALUES('newer-count',NULL,1,8,'','closed',0,'{}','2099-01-01T00:00:00.000Z','2099-01-01T00:00:00.000Z','2099-01-01T00:00:00.000Z');
      INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json,state,counted_quantity,reason,revision,updated_by,updated_at) VALUES('newer-count',1,1,'{}',8,'{}','done',8,NULL,1,8,'2099-01-01T00:00:00.000Z')`)
    f.raw.exec('PRAGMA foreign_keys=ON')
    const count = sessions(f).length
    await replay(f, 'undo', 0)
    assert.equal(sessions(f).length, count, 'nothing added'); assert.equal(latest(f).session_id, 'newer-count'); assert.equal(lotQuantity(f, 11), 7, 'the Set itself is undone')
  })

  // ---- count tasks: the Done count a Set records closes the tasks it completes (the auto-close of lib/inventoryCheckTasks.ts, in the Set's own batch) ----------------------------------------------------
  // The tasks are written straight into the tables (the issue route is another native's); a task is an open session {membership:'task'} whose items are unstarted.
  const taskRow = (f, { id, branch = 1, org = null, products = [1], at = '2026-11-10T00:00:00.000Z' }) => {
    f.raw.exec('PRAGMA foreign_keys=OFF')
    f.raw.prepare("INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at) VALUES(?,?,?,8,'','open',0,?,?,?)")
      .run(id, org, branch, JSON.stringify({ membership: 'task', products: products.length, selection: { kind: 'ids' } }), at, at)
    for (const p of products) f.raw.prepare("INSERT INTO inventory_check_items(session_id,product_id,branch_id,product_snapshot_json,baseline_quantity,baseline_json) VALUES(?,?,?,'{}',NULL,'{}')").run(id, p, branch)
    f.raw.exec('PRAGMA foreign_keys=ON')
  }
  const pickupRow = (f, id, task) => {
    f.raw.exec('PRAGMA foreign_keys=OFF')
    f.raw.prepare("INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at) VALUES(?,NULL,1,8,'','open',0,?,'2026-11-10T00:00:00.000Z','2026-11-10T00:00:00.000Z')")
      .run(id, JSON.stringify({ membership: 'pickup', task }))
    f.raw.exec('PRAGMA foreign_keys=ON')
  }
  const taskStatus = (f, id) => f.raw.prepare('SELECT status,closed_at,revision,approval_state,waiting_at FROM inventory_check_sessions WHERE id=?').get(id)
  const closeEventsOf = (f, id) => f.raw.prepare("SELECT request_id,after_json FROM inventory_check_events WHERE session_id=? AND action='close' ORDER BY id").all(id)
    const waitEventsOf = (f, id) => f.raw.prepare("SELECT request_id,after_json FROM inventory_check_events WHERE session_id=? AND request_id LIKE '%-task-waiting-%' ORDER BY id").all(id)
  const taskWorld = world => {
    const f = world.world({ switches: ON }); issue(f, { lines: [[10, 3, 3], [11, 5, 7]] })
    world.seed(f, "INSERT INTO products(id,name,barcode,cost_price_usd,cost_price_khr,stock_quantity,is_active) VALUES(2,'Other','OTH',2,0,10,1)")
    taskRow(f, { id: 'task-a' }); pickupRow(f, 'pick-a', 'task-a'); taskRow(f, { id: 'task-d', products: [1, 2] }); taskRow(f, { id: 'task-b', branch: 2 }); taskRow(f, { id: 'task-c', org: 2 })
    return f
  }
  async function setClosesTasks(world) {
    const set = (f, body = {}) => world.call(f, 'POST', '/api/inventory/adjust', { type: 'set', setScope: 'lot', productId: 1, branchId: 1, batchId: 11, quantity: 5, expectedLotQuantity: 7, reason: 'Physical count', stock_reason: 'Correction', client_request_id: 'inventory_set_x1234567', ...body })
    const f = taskWorld(world)
    const done = await set(f)
    assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(done.body.issue_closed, true)
    assert.deepEqual(done.body.closed_tasks, ['task-a'], 'the answer names the task the Set closed')
    const made = added(f)[0], closed = taskStatus(f, 'task-a')
    assert.equal(closed.status, 'open'); assert.equal(closed.approval_state, 'waiting', 'the Set that closes the difference completes the task: it waits for approval'); assert.equal(closed.revision, 1); assert.equal(taskStatus(f, 'pick-a').status, 'open', 'its pickup stays open')
    const sessionRow = f.raw.prepare('SELECT started_at FROM inventory_check_sessions WHERE id=?').get(made.id)
    assert.equal(closed.waiting_at, sessionRow.started_at, 'waiting from the batch that recorded the count'); assert.equal(closed.closed_at, null)
    assert.equal(waitEventsOf(f, 'task-a').length, 1); assert.equal(JSON.parse(waitEventsOf(f, 'task-a')[0].after_json).waiting, 1); assert.equal(closeEventsOf(f, 'task-a').length + closeEventsOf(f, 'pick-a').length, 0, 'nothing closes')
    assert.equal(taskStatus(f, 'task-d').status, 'open', 'a task with another product not counted stays open'); assert.equal(taskStatus(f, 'task-b').status, 'open', "another branch's task is untouched"); assert.equal(taskStatus(f, 'task-c').status, 'open', "another organization's task is untouched")
    assert.equal(closeEventsOf(f, 'task-b').length + closeEventsOf(f, 'task-c').length + closeEventsOf(f, 'task-d').length, 0)
    assert.deepEqual(JSON.parse(f.raw.prepare('SELECT response_json FROM stock_lot_adjustment_operations WHERE id=?').get(done.body.operation_id).response_json).closed_tasks, ['task-a'], 'the stored answer carries it')
    const again = await set(f)
    assert.equal(again.body.replayed, true); assert.deepEqual(again.body.closed_tasks, ['task-a'], 'a replay answers the same'); assert.equal(waitEventsOf(f, 'task-a').length, 1, 'and makes it wait no second time')
    // An Undo reopens the difference as a copy of the OLD count, made now: it restores a record made earlier and is NOT a count (owner ruling, 19 Nov), so a task issued since is neither ticked nor closed by it
    await new Promise(resolve => setTimeout(resolve, 5))
    taskRow(f, { id: 'task-e', at: new Date().toISOString() })
    await new Promise(resolve => setTimeout(resolve, 5))
    const row = historyOf(f)
    await world.lot.replayStockLotSet(f.env, world.actor, 'undo', row.id, 0, JSON.parse(row.undo_payload)) // through THIS world's modules, so a planted mutant is the code that runs
    assert.equal(taskStatus(f, 'task-e').status + (taskStatus(f, 'task-e').approval_state ?? ''), 'open', 'an Undo is not a count: the task it would have completed stays open'); assert.equal(closeEventsOf(f, 'task-e').length, 0)
    // and the done rule itself skips the Undo's session: the auto-close, evaluated against it as if it were the write, closes nothing either
    const evaluate = async (src) => {
      const tasks = world.load('lib/inventoryCheckTasks.ts'), { D1Compat } = world.load('lib/db.ts')
      const params = tasks.autoCloseParams({ src, task: null, organization: null, branchId: 1, actorId: 8, actorName: 'evaluator', key: 'evaluate-' + src, hash: 'evaluate', now: new Date().toISOString() })
      await new D1Compat(f.env.DB).batch(tasks.autoCloseTaskStatements().statements.map(({ sql }) => ({ sql, params })))
    }
    const undoSession = f.raw.prepare("SELECT id FROM inventory_check_sessions WHERE json_extract(scope_json,'$.membership')='stock_set_undo'").get()
    assert.ok(undoSession, 'the Undo recorded its copy of the difference')
    await evaluate(undoSession.id)
    assert.equal(taskStatus(f, 'task-e').status + (taskStatus(f, 'task-e').approval_state ?? ''), 'open', "the Undo's copy is not a count the done rule takes")
    assert.equal(taskStatus(f, 'task-d').status, 'open')
    // a Redo closes the difference again from the record the Set made: not a count either
    await new Promise(resolve => setTimeout(resolve, 5))
    taskRow(f, { id: 'task-f', at: new Date().toISOString() })
    await new Promise(resolve => setTimeout(resolve, 5))
    const rowAgain = historyOf(f)
    await world.lot.replayStockLotSet(f.env, world.actor, 'redo', rowAgain.id, 1, JSON.parse(rowAgain.undo_payload)) // through THIS world's modules, so a planted mutant is the code that runs
    assert.equal(taskStatus(f, 'task-f').status + (taskStatus(f, 'task-f').approval_state ?? ''), 'open', 'a Redo is not a count: the task it would have completed stays open'); assert.equal(closeEventsOf(f, 'task-f').length, 0)
    const redoSession = f.raw.prepare("SELECT id FROM inventory_check_sessions WHERE json_extract(scope_json,'$.restore')=1").get()
    assert.ok(redoSession, 'the Redo recorded its closing session, flagged as a restore')
    await evaluate(redoSession.id)
    assert.equal(taskStatus(f, 'task-f').status + (taskStatus(f, 'task-f').approval_state ?? ''), 'open', "the Redo's session is not a count the done rule takes")
    // a Set to the figure stock already has (nothing moves) that still closes the difference closes the task too, and says so in its one read
    const g = taskWorld(world)
    world.seed(g, 'UPDATE branch_batch_stock SET quantity=5 WHERE batch_id=11 AND branch_id=1; UPDATE branch_stock SET quantity=8 WHERE product_id=1 AND branch_id=1; UPDATE products SET stock_quantity=8 WHERE id=1')
    const same = await set(g, { quantity: 5, expectedLotQuantity: 5 })
    assert.equal(same.status, 200, JSON.stringify(same.body)); assert.equal(same.body.quantity, 0); assert.equal(same.body.issue_closed, true); assert.deepEqual(same.body.closed_tasks, ['task-a'])
    assert.equal(taskStatus(g, 'task-a').approval_state, 'waiting')
    // a Set that closes no difference counts nothing and closes nothing
    const h = world.world({ switches: ON }); taskRow(h, { id: 'task-a' })
    const plain = await set(h)
    assert.equal(plain.body.issue_closed, false); assert.equal('closed_tasks' in plain.body, false); assert.equal(taskStatus(h, 'task-a').status, 'open', 'no count was recorded')
  }
  await check('a Set that closes a difference records a count that closes the count tasks it completes (a Set that moves nothing does too; an Undo and a Redo are not counts and close none)', () => setClosesTasks(w))
  for (const [name, edits] of [
    ['the Set that closes a difference does not run the auto-close', { 'lib/stockSetClosesIssue.ts': [['    ...(restore ? [] : tasks.statements),\n', '']] }],
    ['an Undo ticks a task (the done rule counts the Undo session)', { 'lib/inventoryCheckTasks.ts': [["AND ${kindOf(xs)} IS NOT 'stock_set_undo' AND json_extract", 'AND json_extract']] }],
    ['a Redo ticks a task (the done rule ignores the restore flag)', { 'lib/inventoryCheckTasks.ts': [["AND json_extract(${xs}.scope_json,'$.restore') IS NOT 1`", '`']] }],
    ['a Redo is run as a count (the restore option is dropped)', { 'lib/stockLotAdjustment.ts': [['closeIssueStatements(closing, now, { restore: true })', 'closeIssueStatements(closing, now)']] }],
  ]) {
    await check(`mutant killed: ${name}`, async () => {
      let caught = false
      try { await setClosesTasks(createLotSetWorld({ sourceEdits: edits })) } catch (error) { if (/must match once/.test(String(error && error.message))) throw error; caught = true }
      assert.equal(caught, true, 'the planted mutant was not caught')
    })
  }

  if (failures.length) { console.error(`FAILED ${failures.length}: ${failures.join('; ')}`); process.exit(1) }
  console.log('PASS test-stock-set-closes-issue-native')
}
main().catch(error => { console.error(error); process.exit(1) })
