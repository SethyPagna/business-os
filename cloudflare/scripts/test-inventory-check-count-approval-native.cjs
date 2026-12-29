'use strict'
// Every submitted count waits for a person's approval (owner, 10 Dec 2026), over the real routes and migrations in an in-memory SQLite (harness/count-tasks-world.cjs).
// Pinned here: a submission is born waiting in both writers (plain, received-date, ticked, with and without a task, and the close of an old open count); a count with no task is approved by its own route
// (permission matrix, own count, replay, double approve, task open / hand-closed, no stock change, old counts); the task approval approves the task's own submissions in the same batch and nothing else; a submission
// that names a task holds only that task's products; the units of a count (still the newest count, differing lines, no stock field); the queue filter and chip; the alerts; the cost of the new writer.
//
// Run: node scripts/test-inventory-check-count-approval-native.cjs
const explained = require('./harness/explained-counts.cjs')
const assert = require('node:assert/strict')
const { buildWorld, COUNTER } = require('./harness/count-tasks-world.cjs')
const { person } = require('./harness/inv-app.cjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const failures = []
async function check(name, run) { try { await run(); console.log(`PASS ${name}`) } catch (error) { failures.push(name); console.log(`FAIL ${name}\n     ${String(error && error.stack || error).split('\n').slice(0, 7).join('\n     ')}`) } }

const BRANCH = 1
const EXTRA = {
  approver: person(95, 'employee', { ...COUNTER, inventory_check_approve: true }),
  approver2: person(96, 'employee', { ...COUNTER, inventory_check_approve: true }),
  approverBlind: person(97, 'employee', { inventory_checks: true, inventory_checks_check: true, inventory_check_approve: true }),
  blindCounter: person(98, 'employee', { inventory_checks: true, inventory_checks_check: true }),
}
const world = () => { const w = buildWorld({}, EXTRA); w.app.setSwitch('ic_fix_stock', 'off'); return w } // production: the per-count approval machine is OFF
const ic = (w, who, method, url, body) => w.call(who, method, `/api/inventory-checks${url}`, body)
const plain = (productId, counted, seen = 10, extra = {}) => ({ productId, countedQuantity: counted, seenQuantity: seen, ...extra })
const submit = (w, who, lines, extra = {}) => ic(w, who, 'POST', '/submissions', explained({ branchId: BRANCH, requestId: w.rid('sub'), lines, ...extra }))
const row = (w, id) => w.row('SELECT status,revision,approval_state,waiting_at,approved_by,approved_by_name,approved_at FROM inventory_check_sessions WHERE id=?', id)
const approveCount = (w, who, id, requestId = w.rid('apc')) => ic(w, who, 'POST', `/sessions/${id}/approve`, { requestId })
const approveTask = (w, who, id) => ic(w, who, 'POST', `/tasks/${id}/approve`, { requestId: w.rid('apt') })
const stockOf = (w) => ({ branch: w.rows('SELECT product_id,branch_id,quantity FROM branch_stock ORDER BY product_id,branch_id'), lots: w.rows('SELECT batch_id,branch_id,quantity FROM branch_batch_stock ORDER BY batch_id,branch_id') })
const issue = async (w, productIds) => { const made = await ic(w, 'admin', 'POST', '/tasks', { branchId: BRANCH, requestId: w.rid('iss'), productIds }); assert.equal(made.status, 201, JSON.stringify(made.json)); return made.json.item.id }
const pickup = async (w, who, task) => assert.equal((await ic(w, who, 'POST', `/tasks/${task}/pickup`, { requestId: w.rid('pick') })).status, 201)
const submissions = (w) => w.rows("SELECT id,approval_state FROM inventory_check_sessions WHERE json_extract(scope_json,'$.membership')='submission'")
const lotLine = (productId, batchId, counted, seen) => ({ productId, lots: [{ batchId, scope: 'lot', counted, seen }, { batchId: batchId + 1, scope: 'lot', counted: 7, seen: 7 }] })

async function bornWaiting() {
  const w = world()
  const stamp = async (res, why) => { assert.equal(res.status, 201, `${why}: ${JSON.stringify(res.json)}`); const r = row(w, res.json.item.id); assert.equal(r.approval_state, 'waiting', why); assert.ok(r.waiting_at, `${why}: waiting_at`); assert.equal(r.approved_by, null, why); assert.equal(r.status, 'closed') }
  await stamp(await submit(w, 'emp1', [plain(100, 10)]), 'a matching count')
  await stamp(await submit(w, 'emp1', [plain(101, 6)]), 'a differing count')
  await stamp(await submit(w, 'emp1', [plain(102, 10, 10, { checked: true })]), 'a Matches stock tick')
  await stamp(await submit(w, 'emp1', [{ productId: 130, lots: [{ batchId: 1301, scope: 'lot', counted: 3, seen: 3 }, { batchId: 1302, scope: 'lot', counted: 7, seen: 7 }] }]), 'a matching received-date count')
  await stamp(await submit(w, 'blindCounter', [{ productId: 103, countedQuantity: 4 }]), 'a count typed without seeing stock')
  const task = await issue(w, [104, 105]); await pickup(w, 'emp1', task)
  await stamp(await submit(w, 'emp1', [plain(104, 10)], { taskId: task }), 'a count that names a task')
  w.app.setSwitch('ic_wired', 'off')
  await stamp(await submit(w, 'emp1', [plain(106, 10)]), 'the older writer')
  w.app.setSwitch('ic_wired', 'on')
  w.app.setSwitch('ic_simple', 'off')
  const open = await ic(w, 'emp1', 'POST', '/sessions', { branchId: BRANCH, requestId: w.rid('s'), productIds: [107], scope: { membership: 'visible_page' } }); assert.equal(open.status, 201, JSON.stringify(open.json))
  const id = open.json.item.id
  assert.equal(row(w, id).approval_state, null, 'an open count has no approval yet')
  assert.equal((await ic(w, 'emp1', 'PATCH', `/sessions/${id}/items/107`, { expectedRevision: 0, expectedSessionRevision: 0, requestId: w.rid('o'), state: 'done', counted_quantity: 10 })).status, 200)
  const closed = await ic(w, 'emp1', 'PATCH', `/sessions/${id}`, { expectedRevision: 0, requestId: w.rid('c'), action: 'close' }); assert.equal(closed.status, 200, JSON.stringify(closed.json))
  assert.equal(row(w, id).approval_state, 'waiting', 'the close of an old open count makes its counts final and waiting')
  const resumed = await ic(w, 'emp1', 'PATCH', `/sessions/${id}`, { expectedRevision: 1, requestId: w.rid('r'), action: 'resume' }); assert.equal(resumed.status, 200)
  assert.equal(row(w, id).approval_state, null, 'a count taken back is no longer waiting')
  assert.equal((await ic(w, 'emp1', 'PATCH', `/sessions/${id}`, { expectedRevision: 2, requestId: w.rid('c'), action: 'close' })).status, 200)
  assert.equal((await approveCount(w, 'admin', id)).status, 200)
  const again = await ic(w, 'emp1', 'PATCH', `/sessions/${id}`, { expectedRevision: row(w, id).revision, requestId: w.rid('r'), action: 'resume' }); assert.equal(again.status, 409); assert.equal(again.json.code, 'inventory_check_session_final', 'an approved count is never taken back')
  w.app.setSwitch('ic_simple', 'on')
  assert.equal(submissions(w).filter((s) => s.approval_state !== 'waiting').length, 0, 'no submission is stored as anything but waiting')
  const first = submissions(w)[0]
  const resume = await ic(w, 'emp1', 'PATCH', `/sessions/${first.id}`, { expectedRevision: 0, requestId: w.rid('r'), action: 'resume' }); assert.equal(resume.status, 409); assert.equal(resume.json.code, 'inventory_check_session_final')
}

async function countApprove() {
  const w = world()
  const made = await submit(w, 'emp1', [plain(100, 6), plain(101, 10)]); assert.equal(made.status, 201)
  const id = made.json.item.id, before = stockOf(w)
  for (const who of ['emp1', 'emp2', 'blindCounter', 'manager']) { const r = await approveCount(w, who, id); assert.equal(r.status, 403, `${who}: ${JSON.stringify(r.json)}`); assert.equal(r.json.code, 'inventory_check_approve_required') }
  assert.equal((await approveCount(w, 'adminB', id)).status, 404, 'another organization finds nothing')
  assert.equal((await approveCount(w, 'admin', 'no-such-count')).status, 404)
  const bad = await ic(w, 'admin', 'POST', `/sessions/${id}/approve`, { requestId: 'x' }); assert.equal(bad.status, 400); assert.equal(bad.json.code, 'inventory_check_request_id_required')
  assert.equal(row(w, id).approval_state, 'waiting')
  const key = w.rid('apc'), done = await approveCount(w, 'approver', id, key)
  assert.equal(done.status, 200, JSON.stringify(done.json)); assert.equal(done.json.approved, true); assert.equal(done.json.item.id, id)
  const r = row(w, id); assert.equal(r.approval_state, 'approved'); assert.equal(r.approved_by, 95); assert.equal(r.approved_by_name, 'u95'); assert.ok(r.approved_at); assert.equal(r.status, 'closed')
  assert.deepEqual(stockOf(w), before, 'approving a count changes no stock')
  const events = () => w.rows("SELECT action,after_json FROM inventory_check_events WHERE session_id=? AND product_id IS NULL AND action='observe'", id)
  assert.equal(events().length, 1); assert.equal(JSON.parse(events()[0].after_json).approved, 1)
  const replay = await approveCount(w, 'approver', id, key); assert.equal(replay.status, 200); assert.equal(replay.json.replayed, true); assert.equal(events().length, 1)
  const twice = await approveCount(w, 'admin', id); assert.equal(twice.status, 409); assert.equal(twice.json.code, 'inventory_check_count_not_waiting')
  // an old count (stored before the rule) is never approvable, a task is not a count
  const old = await submit(w, 'emp1', [plain(102, 10)]); w.raw.prepare('UPDATE inventory_check_sessions SET approval_state=NULL,waiting_at=NULL WHERE id=?').run([old.json.item.id])
  const legacy = await approveCount(w, 'admin', old.json.item.id); assert.equal(legacy.status, 409); assert.equal(legacy.json.code, 'inventory_check_count_not_waiting')
  const task = await issue(w, [103]); const notCount = await approveCount(w, 'admin', task); assert.equal(notCount.status, 409)
  // an administrator approves a count of their own while other approvers exist (owner, 25 Dec 2026)
  const adminsOwn = (await submit(w, 'admin', [plain(104, 10)])).json.item.id, approved = await approveCount(w, 'admin', adminsOwn); assert.equal(approved.status, 200, JSON.stringify(approved.json)); assert.equal(row(w, adminsOwn).approved_by, 71)
  // own count of anyone else: barred while another approver exists, allowed for the only one
  const mine = (await submit(w, 'approver', [plain(104, 10)])).json.item.id
  const own = await approveCount(w, 'approver', mine); assert.equal(own.status, 403); assert.equal(own.json.code, 'inventory_check_self_approval')
  assert.equal((await approveCount(w, 'approver2', mine)).status, 200, 'another approver may')
  const mine2 = (await submit(w, 'approver', [plain(105, 10)])).json.item.id
  w.raw.prepare('UPDATE users SET is_active=0 WHERE id IN (71,96,97)').run()
  const sole = await approveCount(w, 'approver', mine2); assert.equal(sole.status, 200, JSON.stringify(sole.json)); assert.equal(row(w, mine2).approved_by, 95)
}

async function versionMoves() {
  const w = world()
  const stamp = () => JSON.stringify([...w.app.kv.entries()].filter(([key]) => /inventory_checks/.test(key)))
  const made = await submit(w, 'emp1', [plain(100, 6)]); assert.equal(made.status, 201)
  let seen = stamp()
  assert.equal((await approveCount(w, 'approver', made.json.item.id)).status, 200)
  assert.notEqual(stamp(), seen, 'the count approve route moves the inventory_checks version (the list chips and the overlay read again)')
  const task = await issue(w, [101]); await pickup(w, 'emp1', task)
  assert.equal((await submit(w, 'emp1', [plain(101, 10)], { taskId: task })).status, 201)
  seen = stamp()
  assert.equal((await approveTask(w, 'approver', task)).status, 200)
  assert.notEqual(stamp(), seen, 'the task approve batch moves the inventory_checks version')
  seen = stamp()
  assert.equal((await approveCount(w, 'approver', 'no-such-count')).status, 404)
  assert.equal(stamp(), seen, 'a refused approval moves nothing')
}

async function taskSubmissions() {
  const w = world()
  // a submission that names a task is approved by the task; while the task is open the count route refuses it
  const open = await issue(w, [100, 101]); await pickup(w, 'emp1', open)
  const part = (await submit(w, 'emp1', [plain(100, 10)], { taskId: open })).json.item.id
  const refused = await approveCount(w, 'admin', part); assert.equal(refused.status, 409); assert.equal(refused.json.code, 'inventory_check_task_open')
  assert.equal(row(w, part).approval_state, 'waiting')
  // closed by hand before it was complete: its submissions stay waiting and are approved one by one
  const taskRev = w.row('SELECT revision FROM inventory_check_sessions WHERE id=?', open).revision
  assert.equal((await ic(w, 'admin', 'PATCH', `/sessions/${open}`, { expectedRevision: taskRev, requestId: w.rid('cl'), action: 'close' })).status, 200)
  assert.equal(row(w, part).approval_state, 'waiting', 'a hand close approves nothing')
  assert.equal((await approveCount(w, 'admin', part)).status, 200, 'after the hand close it is an ordinary count')
  // a completed task: the task approval approves its own submissions, in the same batch, with the same approver and time; an outside count that ticked it stays waiting
  const task = await issue(w, [102, 103, 104]); await pickup(w, 'emp1', task); await sleep(3)
  const a = (await submit(w, 'emp1', [plain(102, 10), plain(103, 7)], { taskId: task })).json.item.id
  const b = await submit(w, 'emp1', [plain(104, 10)], { taskId: task }); assert.equal(b.json.task.waiting, true)
  const outside = (await submit(w, 'emp2', [plain(102, 10)])).json.item.id
  assert.deepEqual([a, b.json.item.id, outside].map((id) => row(w, id).approval_state), ['waiting', 'waiting', 'waiting'])
  const done = await approveTask(w, 'admin', task); assert.equal(done.status, 200, JSON.stringify(done.json))
  const t = row(w, task)
  for (const id of [a, b.json.item.id]) { const r = row(w, id); assert.equal(r.approval_state, 'approved'); assert.equal(r.approved_by, 71); assert.equal(r.approved_at, t.approved_at, 'the same moment as the task') }
  assert.equal(row(w, outside).approval_state, 'waiting', 'a count made outside the task keeps waiting')
  const via = await approveCount(w, 'admin', a); assert.equal(via.status, 409); assert.equal(via.json.code, 'inventory_check_count_not_waiting')
  // a submission after the task is approved (a closed task is fine to count for) is an ordinary waiting count
  const late = await submit(w, 'emp1', [plain(102, 10)], { taskId: task }); assert.equal(late.status, 201); assert.equal(row(w, late.json.item.id).approval_state, 'waiting')
  assert.equal((await approveCount(w, 'admin', late.json.item.id)).status, 200)
}

// R7: approve what the approver saw. The task dialog sends the newest count instant of its figures; a count of the task that arrived after it is refused, in either order of the two requests.
async function approveWhatYouSaw() {
  const w = world()
  const task = await issue(w, [100, 101]); await pickup(w, 'emp1', task); await sleep(3)
  await submit(w, 'emp1', [plain(100, 10)], { taskId: task })
  const last = await submit(w, 'emp1', [plain(101, 9)], { taskId: task }); assert.equal(last.json.task.waiting, true)
  const seenOf = async () => (await ic(w, 'approverBlind', 'GET', `/tasks/${task}`)).json.counted_figures.map((f) => f.counted_at).sort().at(-1)
  const seen = await seenOf(); assert.ok(typeof seen === 'string' && seen.length >= 20, 'the figures carry their count instant (also without the stock field)')
  const seenStock = (await ic(w, 'admin', 'GET', `/tasks/${task}`)).json.counted_units.map((u) => u.counted_at).sort().at(-1); assert.equal(seenStock, seen)
  // order 1: the recount arrives after the dialog was read and before the approve is sent
  await sleep(4)
  const recount = await submit(w, 'emp2', [plain(101, 8)], { taskId: task }); assert.equal(recount.status, 201, JSON.stringify(recount.json))
  const stale = await ic(w, 'admin', 'POST', `/tasks/${task}/approve`, { requestId: w.rid('apt'), seenAt: seen })
  assert.equal(stale.status, 409); assert.equal(stale.json.code, 'inventory_check_task_counts_changed')
  assert.equal(row(w, task).approval_state, 'waiting', 'nothing was approved'); assert.equal(row(w, recount.json.item.id).approval_state, 'waiting')
  // read again: the approve with the new figure goes through and approves the recount too
  const again = (await ic(w, 'admin', 'GET', `/tasks/${task}`)).json.counted_units.map((u) => u.counted_at).sort().at(-1)
  assert.notEqual(again, seen)
  assert.equal((await ic(w, 'admin', 'POST', `/tasks/${task}/approve`, { requestId: w.rid('apt'), seenAt: again })).status, 200)
  assert.equal(row(w, recount.json.item.id).approval_state, 'approved')
  // order 2: the approve is committed first; a recount after it is an ordinary waiting count and the approve is untouched
  const second = await issue(w, [102]); await pickup(w, 'emp1', second); await sleep(3)
  await submit(w, 'emp1', [plain(102, 10)], { taskId: second })
  const seen2 = (await ic(w, 'admin', 'GET', `/tasks/${second}`)).json.counted_units.map((u) => u.counted_at).sort().at(-1)
  assert.equal((await ic(w, 'admin', 'POST', `/tasks/${second}/approve`, { requestId: w.rid('apt'), seenAt: seen2 })).status, 200)
  await sleep(4)
  const late = await submit(w, 'emp2', [plain(102, 7)], { taskId: second }); assert.equal(row(w, late.json.item.id).approval_state, 'waiting')
  assert.equal(row(w, second).approval_state, 'approved')
  // an older client sends no figure and is not refused; a malformed one is a 400
  const third = await issue(w, [103]); await pickup(w, 'emp1', third); await submit(w, 'emp1', [plain(103, 10)], { taskId: third })
  assert.equal((await ic(w, 'admin', 'POST', `/tasks/${third}/approve`, { requestId: w.rid('apt'), seenAt: 12 })).status, 400)
  assert.equal((await ic(w, 'admin', 'POST', `/tasks/${third}/approve`, { requestId: w.rid('apt') })).status, 200)
}

/** The dialog opened on revision N; the count was taken back, changed and closed again: approving N is refused and writes nothing, approving the new revision goes through once. */
async function approveWhatYouSawCount() {
  const calls = [], hook = Symbol.for('business-os.review-alert.v1'), had = globalThis[hook]
  globalThis[hook] = { announce: async (_env, event) => { calls.push(event.kind) } }
  try {
    const w = world()
    const open = await ic(w, 'emp1', 'POST', '/sessions', { branchId: BRANCH, requestId: w.rid('s'), productIds: [107], scope: { membership: 'visible_page' } }); assert.equal(open.status, 201, JSON.stringify(open.json))
    const id = open.json.item.id
    assert.equal((await ic(w, 'emp1', 'PATCH', `/sessions/${id}/items/107`, { expectedRevision: 0, expectedSessionRevision: 0, requestId: w.rid('o'), state: 'done', counted_quantity: 10 })).status, 200)
    assert.equal((await ic(w, 'emp1', 'PATCH', `/sessions/${id}`, { expectedRevision: 0, requestId: w.rid('c'), action: 'close' })).status, 200)
    const opened = (await ic(w, 'admin', 'GET', `/sessions/${id}`)).json.item.revision
    assert.equal(opened, row(w, id).revision, 'the detail read carries the revision the dialog opens with')
    assert.equal((await ic(w, 'emp1', 'PATCH', `/sessions/${id}`, { expectedRevision: opened, requestId: w.rid('r'), action: 'resume' })).status, 200)
    const item = w.row('SELECT revision FROM inventory_check_items WHERE session_id=? AND product_id=107', id)
    assert.equal((await ic(w, 'emp1', 'PATCH', `/sessions/${id}/items/107`, { expectedRevision: item.revision, expectedSessionRevision: row(w, id).revision, requestId: w.rid('o'), state: 'issue', counted_quantity: 8, reason: 'Short' })).status, 200)
    assert.equal((await ic(w, 'emp1', 'PATCH', `/sessions/${id}`, { expectedRevision: row(w, id).revision, requestId: w.rid('c'), action: 'close' })).status, 200)
    const now = row(w, id).revision; assert.ok(now > opened)
    const events = () => w.row('SELECT COUNT(*) AS n FROM inventory_check_events WHERE session_id=?', id).n
    const before = events(); calls.length = 0
    const stale = await ic(w, 'admin', 'POST', `/sessions/${id}/approve`, { requestId: w.rid('apc'), expectedRevision: opened })
    assert.deepEqual([stale.status, stale.json.code], [409, 'inventory_check_count_changed'])
    assert.equal(row(w, id).approval_state, 'waiting'); assert.equal(events(), before, 'no audit row'); assert.deepEqual(calls, [], 'no alert')
    const bad = await ic(w, 'admin', 'POST', `/sessions/${id}/approve`, { requestId: w.rid('apc'), expectedRevision: 'x' }); assert.equal(bad.status, 400)
    const fresh = await ic(w, 'admin', 'POST', `/sessions/${id}/approve`, { requestId: w.rid('apc'), expectedRevision: now }); assert.equal(fresh.status, 200, JSON.stringify(fresh.json))
    assert.equal(row(w, id).approval_state, 'approved'); assert.equal(events(), before + 1); assert.deepEqual(calls, ['approved'])
    const afterApproved = events(); calls.length = 0
    const second = await ic(w, 'admin', 'POST', `/sessions/${id}/approve`, { requestId: w.rid('apc'), expectedRevision: now })
    assert.deepEqual([second.status, second.json.code], [409, 'inventory_check_count_not_waiting'], 'a count another approver just approved is not waiting, whatever revision the second carries')
    assert.equal(events(), afterApproved, 'no audit row'); assert.deepEqual(calls, [], 'no alert')
  } finally { if (had) globalThis[hook] = had; else delete globalThis[hook] }
}

async function mixedRefused() {
  const w = world()
  const task = await issue(w, [100, 101]); await pickup(w, 'emp1', task)
  const count = () => w.row('SELECT COUNT(*) AS n FROM inventory_check_sessions').n, events = () => w.row('SELECT COUNT(*) AS n FROM inventory_check_events').n
  const before = [count(), events()]
  const mixed = await submit(w, 'emp1', [plain(100, 10), plain(110, 10)], { taskId: task }); assert.equal(mixed.status, 400); assert.equal(mixed.json.code, 'inventory_check_task_products_only')
  const lots = await submit(w, 'emp1', [plain(100, 10), lotLine(130, 1301, 3, 3)], { taskId: task }); assert.equal(lots.status, 400); assert.equal(lots.json.code, 'inventory_check_task_products_only')
  w.app.setSwitch('ic_wired', 'off')
  const older = await submit(w, 'emp1', [plain(100, 10), plain(110, 10)], { taskId: task }); assert.equal(older.status, 400); assert.equal(older.json.code, 'inventory_check_task_products_only')
  w.app.setSwitch('ic_wired', 'on')
  assert.deepEqual([count(), events()], before, 'a refused submission writes nothing')
  const ok = await submit(w, 'emp1', [plain(101, 10)], { taskId: task }); assert.equal(ok.status, 201, 'a subset of the task is fine')
  const unknown = await submit(w, 'emp1', [plain(100, 10)], { taskId: 'no-such-task' }); assert.equal(unknown.status, 404); assert.equal(unknown.json.code, 'inventory_check_task_not_found')
  const outside = await submit(w, 'emp1', [plain(100, 10), plain(110, 10)]); assert.equal(outside.status, 201, 'with no task any products may be counted')
}

async function units() {
  const w = world()
  const first = await submit(w, 'emp1', [plain(100, 6), plain(101, 10), { productId: 130, lots: [{ batchId: 1301, scope: 'lot', counted: 2, seen: 3 }, { batchId: 1302, scope: 'lot', counted: 7, seen: 7 }] }])
  const id = first.json.item.id
  const strip = (u) => ({ ...u, counted_at: typeof u.counted_at })
  const read = (who, session = id) => ic(w, who, 'GET', `/sessions/${session}/units`)
  const got = (await read('admin')).json.units
  assert.deepEqual(got.map(strip), [
    { stock_reason: 'Correction', note: 'Count differs from stock', product_id: 100, name: 'Item 100', scope: 'branch', batch_id: null, received_at: null, counted: 6, stock_now: 10, seen: 10, counted_at: 'string', moved_since_count: false, differs: true },
    { stock_reason: 'Correction', note: 'Count differs from stock', product_id: 130, name: 'Lotted 130', scope: 'lot', batch_id: 1301, received_at: '2026-09-02', counted: 2, stock_now: 3, branch_now: 10, seen: 3, counted_at: 'string', moved_since_count: false, differs: true },
  ], 'only the lines that differ from stock now')
  const every = (await ic(w, 'admin', 'GET', `/sessions/${id}/units?all=1`)).json.units
  assert.deepEqual(every.map((u) => [u.product_id, u.counted, u.stock_now, u.differs, u.moved_since_count]), [[100, 6, 10, true, false], [101, 10, 10, false, false], [130, 2, 3, true, false], [130, 7, 7, false, false]], 'all=1 lists the matching lines too, against the stock now')
  assert.equal((await ic(w, 'approverBlind', 'GET', `/sessions/${id}/units?all=1`)).json.units, null, 'all=1 gives a viewer without the stock field nothing')
  assert.equal((await read('approverBlind')).json.units, null, 'no stock field, no figures')
  assert.equal((await read('adminB')).status, 404)
  const detail = (await ic(w, 'admin', 'GET', `/sessions/${id}`)).json
  assert.equal(detail.review.state, 'waiting'); assert.equal(detail.review.can_approve, true); assert.deepEqual(detail.items.map((i) => i.superseded), [false, false, false])
  assert.equal((await ic(w, 'emp1', 'GET', `/sessions/${id}`)).json.review.can_approve, false, 'the counter holds no approve permission')
  assert.equal((await ic(w, 'emp1', 'GET', `/sessions/${id}`)).json.review.state, 'waiting')
  await sleep(4)
  w.app.setSwitch('ic_simple', 'off')
  const draft = await ic(w, 'emp2', 'POST', '/sessions', { branchId: BRANCH, requestId: w.rid('s'), productIds: [100], scope: { membership: 'visible_page' } }); assert.equal(draft.status, 201, JSON.stringify(draft.json))
  assert.equal((await ic(w, 'emp2', 'PATCH', `/sessions/${draft.json.item.id}/items/100`, { expectedRevision: 0, expectedSessionRevision: 0, requestId: w.rid('o'), state: 'done', counted_quantity: 10 })).status, 200)
  w.app.setSwitch('ic_simple', 'on')
  assert.deepEqual((await ic(w, 'admin', 'GET', `/sessions/${id}`)).json.items.map((i) => i.superseded), [false, false, false], 'a draft in an open session is no newer count')
  assert.deepEqual((await ic(w, 'admin', 'GET', `/sessions/${id}/units?all=1`)).json.units.map((u) => u.product_id), [100, 101, 130, 130], 'the line stays in the units: a Set is still offered after the approval')
  w.app.setSwitch('ic_simple', 'off')
  assert.equal((await ic(w, 'emp2', 'PATCH', `/sessions/${draft.json.item.id}`, { expectedRevision: 0, requestId: w.rid('c'), action: 'close' })).status, 200, 'the draft is submitted')
  w.app.setSwitch('ic_simple', 'on')
  assert.deepEqual((await ic(w, 'admin', 'GET', `/sessions/${id}`)).json.items.map((i) => i.superseded), [true, false, false], 'once submitted it is a newer count')
  await sleep(4)
  const newer = await submit(w, 'emp2', [plain(100, 8)]); assert.equal(newer.status, 201)
  assert.deepEqual((await read('admin')).json.units.map((u) => u.product_id), [130], 'a line a newer count replaced offers no Set')
  assert.deepEqual((await ic(w, 'admin', 'GET', `/sessions/${id}`)).json.items.map((i) => i.superseded), [true, false, false])
  assert.deepEqual((await read('admin', newer.json.item.id)).json.units.map((u) => [u.product_id, u.counted, u.stock_now]), [[100, 8, 10]], 'the newer count is the one that offers it')
  // a task's details: every counted product, and the set units unchanged
  const task = await issue(w, [102, 103]); await pickup(w, 'emp1', task); await sleep(4)
  await submit(w, 'emp1', [plain(102, 10), plain(103, 4)], { taskId: task })
  const d = (await ic(w, 'admin', 'GET', `/tasks/${task}`)).json
  assert.deepEqual(d.counted_units.map((u) => [u.product_id, u.counted, u.stock_now, u.differs]), [[102, 10, 10, false], [103, 4, 10, true]], 'the approve dialog can list the matching line too')
  assert.deepEqual(d.stock_differences.map((u) => [u.product_id, 'differs' in u]), [[103, false]], 'the Set units are the differing ones, in the shape they always had')
  const blind = (await ic(w, 'approverBlind', 'GET', `/tasks/${task}`)).json
  assert.equal(blind.counted_units, null); assert.equal(blind.stock_differences, null)
  assert.ok(blind.counted_figures.every((f) => typeof f.counted_at === 'string'), 'each figure carries the instant it was counted (what the approve dialog saw)')
  blind.counted_figures.forEach((f) => { delete f.counted_at })
  assert.deepEqual(blind.counted_figures, [{ product_id: 102, name: blind.counted_figures[0].name, scope: 'branch', received_at: blind.counted_figures[0].received_at, counted: 10 }, { product_id: 103, name: blind.counted_figures[1].name, scope: 'branch', received_at: blind.counted_figures[1].received_at, counted: 4 }], 'a viewer without the stock field gets the counted figure of every counted product, nothing else')
  assert.ok(!/stock_now|differs|seen|moved/.test(JSON.stringify(blind.counted_figures)), 'no stock, no difference mark')
  assert.equal(d.counted_figures, null, 'a stock viewer reads counted_units instead')
}

async function queue() {
  const w = world()
  const a = (await submit(w, 'emp1', [plain(100, 10)])).json.item.id
  const b = (await submit(w, 'emp1', [plain(101, 5)])).json.item.id
  const old = (await submit(w, 'emp1', [plain(102, 10)])).json.item.id; w.raw.prepare('UPDATE inventory_check_sessions SET approval_state=NULL,waiting_at=NULL WHERE id=?').run([old])
  const task = await issue(w, [103, 104]); await pickup(w, 'emp1', task)
  const inTask = (await submit(w, 'emp1', [plain(103, 10)], { taskId: task })).json.item.id
  const list = async (who, query = '') => ic(w, who, 'GET', `/sessions?branchId=${BRANCH}&pageSize=50${query}`)
  const all = (await list('admin')).json
  assert.equal(all.count_approval, true); assert.equal(all.approvals, undefined)
  const byId = Object.fromEntries(all.items.map((i) => [i.id, i]))
  assert.deepEqual([byId[a].review?.state, byId[b].review?.state, byId[old].review, byId[inTask].review?.task_open], ['waiting', 'waiting', undefined, true], 'the old count has no chip; a task count shows the task, not a second chip')
  assert.equal(byId[a].review.can_approve, true); assert.equal(byId[inTask].review.can_approve, false)
  const queue = (await list('admin', '&approval=pending')).json
  assert.deepEqual(queue.items.map((i) => i.id).sort(), [a, b].sort(), 'waiting counts only: no old count, no count of an open task'); assert.equal(queue.total, 2)
  const refused = await list('emp1', '&approval=pending'); assert.equal(refused.status, 400); assert.equal(refused.json.code, 'inventory_check_invalid_filter')
  assert.equal((await list('emp1')).json.count_approval, undefined); assert.equal((await list('emp1')).json.items.find((i) => i.id === a).review.can_approve, false)
  assert.equal((await approveCount(w, 'admin', a)).status, 200)
  const after = (await list('admin', '&approval=pending')).json; assert.deepEqual(after.items.map((i) => i.id), [b])
  const approved = (await list('admin')).json.items.find((i) => i.id === a).review; assert.equal(approved.state, 'approved'); assert.equal(approved.approved_by_name, 'u71'); assert.equal(approved.can_approve, false)
  // the own-count rule shows in the queue too
  const mine = (await submit(w, 'approver', [plain(105, 10)])).json.item.id
  assert.equal((await list('approver')).json.items.find((i) => i.id === mine).review.can_approve, false); assert.equal((await list('approver2')).json.items.find((i) => i.id === mine).review.can_approve, true)
  const adminsOwn = (await submit(w, 'admin', [plain(105, 10)])).json.item.id
  assert.equal((await list('admin')).json.items.find((i) => i.id === adminsOwn).review.can_approve, true, 'an administrator is offered their own count'); assert.equal((await ic(w, 'admin', 'GET', `/sessions/${adminsOwn}`)).json.review.can_approve, true)
  assert.equal((await approveCount(w, 'admin', adminsOwn)).status, 200)
  // finishing the task by approval moves its submission out of the task and into approved
  assert.equal((await submit(w, 'emp1', [plain(104, 10)], { taskId: task })).json.task.waiting, true)
  assert.equal((await approveTask(w, 'admin', task)).status, 200)
  assert.equal((await list('admin')).json.items.find((i) => i.id === inTask).review.state, 'approved')
}

async function alerts() {
  const calls = [], hook = Symbol.for('business-os.review-alert.v1'), had = globalThis[hook]
  globalThis[hook] = { announce: async (_env, event) => { calls.push([event.kind, event.row.entity_type, event.row.entity_id]) } }
  try {
    const w = world()
    const key = w.rid('sub')
    const one = await ic(w, 'emp1', 'POST', '/submissions', explained({ branchId: BRANCH, requestId: key, lines: [plain(100, 10)] })); const id = one.json.item.id
    assert.deepEqual(calls, [['created', 'count', id]], 'one request per ordinary submission')
    await ic(w, 'emp1', 'POST', '/submissions', explained({ branchId: BRANCH, requestId: key, lines: [plain(100, 10)] }))
    assert.equal(calls.length, 1, 'a replay is told once')
    const task = await issue(w, [101]); await pickup(w, 'emp1', task); calls.length = 0
    const named = await submit(w, 'emp1', [plain(101, 10)], { taskId: task }); assert.equal(named.status, 201)
    assert.deepEqual(calls, [['created', 'task', task]], 'a task submission sends none of its own: the task announces when it completes')
    calls.length = 0
    const closing = await issue(w, [103, 104]); await pickup(w, 'emp1', closing)
    const revision = (await ic(w, 'admin', 'GET', `/tasks/${closing}`)).json.task.revision
    const closed = await ic(w, 'admin', 'PATCH', `/sessions/${closing}`, { action: 'close', expectedRevision: revision, requestId: w.rid('cls') }); assert.equal(closed.status, 200, JSON.stringify(closed.json))
    calls.length = 0
    const late = await submit(w, 'emp1', [plain(103, 10)], { taskId: closing }); assert.equal(late.status, 201, JSON.stringify(late.json))
    assert.deepEqual(calls, [['created', 'count', late.json.item.id]], 'N3: a count that names a task already closed is an ordinary count and is announced as one')
    const open = await issue(w, [105, 106]); await pickup(w, 'emp1', open); calls.length = 0
    assert.equal((await submit(w, 'emp1', [plain(105, 10)], { taskId: open })).status, 201)
    assert.deepEqual(calls, [], 'a partial submission of a task that is still open sends nothing')
    calls.length = 0
    assert.equal((await approveCount(w, 'admin', id)).status, 200); assert.deepEqual(calls, [['approved', 'count', id]])
    const key2 = w.rid('apc'); const two = (await submit(w, 'emp1', [plain(102, 10)])).json.item.id; calls.length = 0
    await approveCount(w, 'admin', two, key2); await approveCount(w, 'admin', two, key2); assert.equal(calls.length, 1, 'a replayed approval is told once')
    assert.equal((await approveCount(w, 'admin', two)).status, 409); assert.equal(calls.length, 1, 'a refusal tells nothing')
  } finally { if (had) globalThis[hook] = had; else delete globalThis[hook] }
}

async function cost() {
  const w = world()
  let calls = 0
  for (const name of ['prepare', 'batch', 'batchOnce']) { const original = w.app.env.DB[name]; w.app.env.DB[name] = (...args) => { calls++; return original.apply(w.app.env.DB, args) } }
  const changes = () => Number(w.app.raw.db.prepare('SELECT total_changes() AS n').get().n)
  const measure = async (run) => { await w.call('admin', 'GET', '/api/inventory-checks/sessions?branchId=1'); const c = calls, r = changes(), answer = await run(); return { calls: calls - c, rows: changes() - r, answer } }
  const lines = Array.from({ length: 10 }, (_, i) => plain(100 + i, 10))
  const sub = await measure(() => submit(w, 'emp1', lines)); assert.equal(sub.answer.status, 201)
  const task = await issue(w, [110, 111, 112]); await pickup(w, 'emp1', task)
  const named = await measure(() => submit(w, 'emp1', [plain(110, 9)], { taskId: task })); assert.equal(named.answer.status, 201)
  const second = await measure(() => submit(w, 'emp1', lines.map((l) => ({ ...l, countedQuantity: 9 })))); assert.equal(second.answer.status, 201)
  console.log('     calls:', sub.calls, named.calls, second.calls)
  assert.equal(named.calls, second.calls, 'naming a task adds no call (the products guard rides the existing task guard); both counts are lower, so both read the saved reasons')
  const id = sub.answer.json.item.id
  const count = await measure(() => approveCount(w, 'admin', id)); assert.equal(count.answer.status, 200)
  assert.ok(count.calls <= 6, `approve a count: ${count.calls} calls`); assert.equal(count.rows, 2, 'approve a count writes the session and one event')
  await submit(w, 'emp1', [plain(111, 10), plain(112, 10)], { taskId: task })
  const t = await measure(() => approveTask(w, 'admin', task)); assert.equal(t.answer.status, 200)
  assert.ok(count.calls <= t.calls, `a count approve (${count.calls}) costs no more calls than a task approve (${t.calls})`)
  assert.equal(t.rows, 4 + 2, 'the task approve writes its four rows and approves its two submissions in the same batch')
  console.log('     cost:', JSON.stringify({ submit: sub.calls, namedSubmit: named.calls, approveCount: { calls: count.calls, rows: count.rows }, approveTask: { calls: t.calls, rows: t.rows } }))
}

// The real review alert (lib/reviewAlert.ts) with Telegram on: the alert reads the settings and the branch name, so submit and approve each cost two calls more than with no alert.
async function costWithAlert() {
  const w = world()
  const hook = Symbol.for('business-os.review-alert.v1'), had = globalThis[hook], realFetch = globalThis.fetch
  const sent = []
  globalThis.fetch = async (url, init) => { sent.push([String(url), String(init && init.body || '')]); return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }) }
  try {
    for (const [key, value] of [['telegram_automation_enabled', '1'], ['telegram_chat_id', '-100123'], ['telegram_reviews_enabled', '1']]) w.app.raw.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run([key, value])
    w.app.env.TELEGRAM_BOT_TOKEN = '123:test'
    let calls = 0
    for (const name of ['prepare', 'batch', 'batchOnce']) { const original = w.app.env.DB[name]; w.app.env.DB[name] = (...args) => { calls++; return original.apply(w.app.env.DB, args) } }
    const measure = async (run) => { await w.call('admin', 'GET', '/api/inventory-checks/sessions?branchId=1'); const before = calls, answer = await run(); return { calls: calls - before, answer } }
    globalThis[hook] = { announce: async () => {} }
    const warm = await submit(w, 'emp1', [plain(104, 10)]); assert.equal(warm.status, 201); assert.equal((await approveCount(w, 'admin', warm.json.item.id)).status, 200)
    const bare = await measure(() => submit(w, 'emp1', [plain(100, 10), plain(101, 10)])); assert.equal(bare.answer.status, 201)
    const bareApprove = await measure(() => approveCount(w, 'admin', bare.answer.json.item.id)); assert.equal(bareApprove.answer.status, 200)
    globalThis[hook] = { announce: w.app.load('lib/reviewAlert.ts').announceReviewEvent }
    const alerted = await measure(() => submit(w, 'emp1', [plain(102, 10), plain(103, 10)])); assert.equal(alerted.answer.status, 201)
    const alertedApprove = await measure(() => approveCount(w, 'admin', alerted.answer.json.item.id)); assert.equal(alertedApprove.answer.status, 200)
    assert.equal(sent.length, 2, 'both alerts reached the (stubbed) Telegram send: ' + JSON.stringify(sent.map((entry) => entry[1].slice(0, 80))))
    console.log('     cost with the alert:', JSON.stringify({ submit: [bare.calls, alerted.calls], approve: [bareApprove.calls, alertedApprove.calls] }))
    assert.equal(alerted.calls - bare.calls, 2, 'the alert costs settings + branch name on a submit'); assert.equal(alertedApprove.calls - bareApprove.calls, 2, 'and on an approve')
    assert.ok(alerted.calls <= 40 && alertedApprove.calls <= 40, 'both stay well under the 50-call ceiling with the alert in place')
  } finally { globalThis.fetch = realFetch; if (had) globalThis[hook] = had; else delete globalThis[hook] }
}

async function approverFigures() {
  const w = world()
  const first = await submit(w, 'emp1', [plain(100, 6), plain(101, 10), { productId: 130, lots: [{ batchId: 1301, scope: 'lot', counted: 2, seen: 3 }, { batchId: 1302, scope: 'lot', counted: 7, seen: 7 }] }])
  const id = first.json.item.id
  const seen = (await ic(w, 'approverBlind', 'GET', `/sessions/${id}?lotLines=1`)).json
  assert.deepEqual(seen.items.filter((item) => item.product_id !== 130).map((item) => [item.product_id, item.counted_quantity]), [[100, 6], [101, 10]], 'an approver without the stock field reads the counted figure of the lines')
  const text = JSON.stringify(seen.items)
  assert.ok(!/baseline|current_quantity|current_stock|stock_changed|seen/.test(text), 'and no stock figure: ' + text.slice(0, 300))
  assert.equal(seen.review.can_approve, true)
  const lots = seen.items.find((item) => item.product_id === 130).lot_lines
  assert.deepEqual(lots.map((line) => [line.batch_id, line.counted, 'seen' in line]), [[1301, 2, false], [1302, 7, false]], 'the counted figure of each received date, never the stock')
  const stranger = (await ic(w, 'blindCounter', 'GET', `/sessions/${id}`)).json
  assert.ok(stranger.items.every((item) => !('counted_quantity' in item)), 'a person who neither made the count nor may approve still reads no counted figure')
  const task = await issue(w, [102]); await pickup(w, 'emp1', task); await sleep(4)
  const named = await submit(w, 'emp1', [plain(102, 9)], { taskId: task })
  const ofTask = (await ic(w, 'approverBlind', 'GET', `/sessions/${named.json.item.id}`)).json
  assert.deepEqual(ofTask.items.map((item) => [item.product_id, item.counted_quantity]), [[102, 9]], 'a count that names a task reads the same')
}

// A Set (or its Undo or Redo) that closes an Issue of an unsubmitted draft leaves a record naming the draft: no reader shows the draft's figure through it until the draft is submitted.
const setOf = (w, quantity) => w.call('admin', 'POST', '/api/inventory/adjust', { type: 'set', productId: 104, branchId: BRANCH, quantity, reason: 'Physical count', stock_reason: 'Correction', client_request_id: w.rid('inventory_set') })
const revert = async (w, verb) => { await sleep(4); const r = await w.call('admin', 'POST', `/api/inventory/movements/${w.row('SELECT MAX(id) AS id FROM inventory_movements').id}/revert`, {}); assert.equal(r.status, 200, `${verb}: ${JSON.stringify(r.json)}`) }
async function readers(w, mine) {
  const o = (await w.call('admin', 'GET', `/api/inventory-checks/overlay?branchId=${BRANCH}&ids=104`)).json.items.find((e) => e.product_id === 104)
  const list = (await w.call('admin', 'GET', `/api/inventory-checks/list?branchId=${BRANCH}&checkState=waiting&pageSize=100`)).json
  const all = (await w.call('admin', 'GET', `/api/inventory-checks/list?branchId=${BRANCH}`)).json
  const detail = (await ic(w, 'admin', 'GET', `/sessions/${mine}`)).json
  const units = (await ic(w, 'admin', 'GET', `/sessions/${mine}/units?all=1`)).json.units
  return { approval: o.check?.approval, counted: o.check?.counted_quantity, state: o.check?.state, waiting: (list.items || []).map((i) => i.id ?? i.product_id), chip: all.summary?.waiting,
    superseded: detail.items.find((i) => i.product_id === 104).superseded, units104: units.some((u) => u.product_id === 104) }
}
async function setOfDraft() {
  for (const figure of [6, 7]) {
    const w = world(), tag = `draft counted ${figure}`
    const mine = (await submit(w, 'emp1', [plain(104, 6)])).json.item.id; await sleep(4)
    w.app.setSwitch('ic_simple', 'off')
    const draft = (await ic(w, 'emp2', 'POST', '/sessions', { branchId: BRANCH, requestId: w.rid('s'), productIds: [104], scope: { membership: 'visible_page' } })).json.item.id
    const marked = await ic(w, 'emp2', 'PATCH', `/sessions/${draft}/items/104`, { expectedRevision: 0, expectedSessionRevision: 0, requestId: w.rid('o'), state: 'issue', counted_quantity: figure, reason: 'Shortage' }); assert.equal(marked.status, 200, JSON.stringify(marked.json))
    w.app.setSwitch('ic_simple', 'on'); await sleep(4)
    const before = await readers(w, mine)
    assert.deepEqual([before.approval, before.counted, before.waiting.includes(104), before.superseded], ['waiting', 6, true, false], `${tag}: before the Set`)
    const set = await setOf(w, figure); assert.equal(set.status, 200, `${tag}: ${JSON.stringify(set.json)}`); assert.equal(set.json.issue_closed, true, tag)
    const record = (verb) => w.row("SELECT json_extract(scope_json,'$.closes') AS closes, json_extract(scope_json,'$.reopens') AS reopens FROM inventory_check_sessions WHERE json_extract(scope_json,'$.membership')=? ORDER BY rowid DESC LIMIT 1", verb)
    assert.equal(record('stock_set').closes, draft, `${tag}: the closer still names the draft`)
    const same = (seen, step) => { assert.deepEqual(seen, before, `${tag}, ${step}: nothing a person reads changed`); assert.equal(seen.counted, 6, `${tag}, ${step}: the figure is the submitted count's`) }
    same(await readers(w, mine), 'after the Set')
    await revert(w, 'undo'); assert.equal(record('stock_set_undo').reopens, draft, tag)
    same(await readers(w, mine), 'after the Undo')
    await revert(w, 'redo')
    same(await readers(w, mine), 'after the Redo')
    await revert(w, 'undo'); await revert(w, 'redo')
    same(await readers(w, mine), 'after a second Undo and Redo')
    w.app.setSwitch('ic_simple', 'off')
    assert.equal((await ic(w, 'emp2', 'PATCH', `/sessions/${draft}`, { expectedRevision: 0, requestId: w.rid('c'), action: 'close' })).status, 200, `${tag}: the draft is submitted`)
    w.app.setSwitch('ic_simple', 'on'); await sleep(4)
    const after = await readers(w, mine)
    console.log(`     ${tag}, draft submitted:`, JSON.stringify(after))
    assert.ok(after.waiting.includes(104) && after.approval === 'waiting', `${tag}: 104 keeps waiting once the draft is submitted`)
    assert.equal(after.counted, figure, `${tag}: the record of the submitted draft is the latest count`)
    assert.equal(after.superseded, true, `${tag}: and it is newer than the first count`)
  }
}

async function main() {
  for (const [name, run] of Object.entries({ bornWaiting, setOfDraft, countApprove, versionMoves, approverFigures, taskSubmissions, approveWhatYouSaw, approveWhatYouSawCount, mixedRefused, units, queue, alerts, cost, costWithAlert })) await check(name, run)
  if (failures.length) { console.log(`\n${failures.length} FAILED: ${failures.join(', ')}`); process.exit(1) }
  console.log('\nall scenarios passed')
}
main()
