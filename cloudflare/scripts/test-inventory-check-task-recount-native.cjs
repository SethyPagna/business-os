'use strict'
// Owner, 29 Dec 2026 (A283): a count that was sent and waits can be handed back for a recount. Today's gap: a sent count is final, Reject ends only the
// stock approval and Hand back only drops the picker, so the task keeps waiting with the same numbers. Real routes, real auth, real SQLite.
//
// Run: node scripts/test-inventory-check-task-recount-native.cjs
const assert = require('node:assert/strict')
const { buildWorld, LOTTED } = require('./harness/count-tasks-world.cjs')
const explained = require('./harness/explained-counts.cjs')

const REASON = 'Stock changed since the count'
const IC = '/api/inventory-checks'
// The review alert as index.ts installs it: the route sends through this global hook.
const announced = []
globalThis[Symbol.for('business-os.review-alert.v1')] = { announce: (_env, event) => { announced.push(event) } }

async function sentTask({ fixStock = true, first = 100 } = {}) {
  const w = buildWorld()
  if (!fixStock) w.app.setSwitch('ic_fix_stock', 'off')
  const ok = (answer, status, label) => { assert.equal(answer.status, status, `${label}: ${JSON.stringify(answer.json)}`); return answer.json }
  const issued = ok(await w.call('admin', 'POST', `${IC}/tasks`, { branchId: 1, requestId: w.rid('issue'), productIds: [first, 101] }), 201, 'issue')
  const id = issued.item?.id ?? issued.task?.id ?? issued.id
  ok(await w.call('emp1', 'POST', `${IC}/tasks/${id}/pickup`, { requestId: w.rid('pick') }), 201, 'pick up')
  const send = async (counted, who = 'emp1') => ok(await w.call(who, 'POST', `${IC}/submissions`, explained({ branchId: 1, requestId: w.rid('sub'), taskId: id,
    lines: [{ productId: first, countedQuantity: counted, seenQuantity: 10 }, { productId: 101, countedQuantity: 10, seenQuantity: 10 }] })), 201, 'send').item.id
  const view = async (who = 'admin') => ok(await w.call(who, 'GET', `${IC}/tasks?branchId=1`), 200, 'board').items.find((item) => item.id === id)
  const recount = (who = 'admin', body = {}) => w.call(who, 'POST', `${IC}/tasks/${id}/recount`, { requestId: w.rid('recount'), reason: REASON, ...body })
  const approveTask = (who = 'admin') => w.call(who, 'POST', `${IC}/tasks/${id}/approve`, { requestId: w.rid('approve') })
  const approvals = () => w.rows('SELECT session_id,status,decision_note FROM inventory_check_approvals ORDER BY submitted_at,session_id')
  const stock = () => w.rows('SELECT product_id,quantity FROM branch_stock WHERE branch_id=1 AND product_id IN (100,101) ORDER BY product_id').map((row) => [row.product_id, row.quantity])
  return { w, id, ok, send, view, recount, approveTask, approvals, stock }
}

async function handsBack(fixStock) {
  const t = await sentTask({ fixStock })
  const sent = await t.send(7)
  const before = await t.view()
  assert.deepEqual([before.approval_state, before.done, before.can_recount], ['waiting', 2, true])
  assert.equal((await t.view('emp1')).can_recount, false, 'the counter cannot hand a sent count back')
  const stockBefore = t.stock()

  const request = { requestId: t.w.rid('recount') }
  announced.length = 0
  const answer = t.ok(await t.recount('admin', request), 200, 'recount')
  assert.equal(answer.item.approval_state, null)
  assert.deepEqual(announced.map((event) => [event.kind, event.reason, event.row.entity_id]), [['rejected', REASON, sent]], 'one notice, with the reason, for the count that was sent')

  const after = await t.view()
  assert.deepEqual([after.status, after.approval_state, after.done, after.total, after.can_recount], ['open', null, 0, 2, false], 'every product of the sent count is counted again')
  assert.equal(after.picked_up_by, before.picked_up_by, 'the same person keeps the task')
  assert.deepEqual([after.reopened?.reason, after.reopened?.note], ['recount', REASON])
  assert.deepEqual(t.w.rows('SELECT product_id,counted_quantity FROM inventory_check_items WHERE session_id=? ORDER BY product_id', sent).map((row) => [row.product_id, row.counted_quantity]),
    [[100, 7], [101, 10]], 'the old numbers stay')
  assert.deepEqual(t.approvals().map((row) => [row.status, row.decision_note]), fixStock ? [['rejected', REASON]] : [])
  assert.deepEqual(t.stock(), stockBefore, 'stock never changes')
  assert.equal(t.ok(await t.recount('admin', request), 200, 'repeat').receipt.replayed, true, 'a repeat of the same request answers, it does not write again')
  assert.equal(announced.length, 1, 'and tells nobody again')

  t.ok(await t.recount('admin'), 409, 'twice')
  assert.equal((await t.approveTask()).status, 409, 'the other person who approves meanwhile is refused')

  await t.send(9)
  const again = await t.view()
  assert.deepEqual([again.approval_state, again.done], ['waiting', 2], 'the recount completes the task again')
  t.ok(await t.approveTask(), 200, 'approve the recount')
  assert.equal((await t.view()).status, 'closed')
}

async function refusals() {
  const t = await sentTask()
  assert.equal((await t.recount()).json.code, 'inventory_check_task_not_waiting', 'nothing sent yet')
  await t.send(7)
  const forbidden = await t.recount('emp1')
  assert.deepEqual([forbidden.status, forbidden.json.code], [403, 'inventory_check_recount_forbidden'])
  assert.equal((await t.recount('admin', { reason: '   ' })).status, 400, 'a reason is asked')
  assert.equal((await t.view()).approval_state, 'waiting')
}

async function approvedFirst() {
  const t = await sentTask()
  await t.send(7)
  t.ok(await t.approveTask(), 200, 'approve')
  const late = await t.recount()
  assert.deepEqual([late.status, late.json.code], [409, 'inventory_check_task_not_waiting'], 'one wins, the other is told')
  assert.equal((await t.view()).status, 'closed')
}

async function stockAlreadySet() {
  // A product with received dates, so the approval can lower it.
  const t = await sentTask({ first: LOTTED[0] })
  const sent = await t.send(7)
  t.ok(await t.w.call('admin', 'POST', `${IC}/sessions/${sent}/approval`, { decision: 'approve', requestId: t.w.rid('dec') }), 200, 'set stock')
  const stock = t.stock()
  const answer = await t.recount()
  assert.deepEqual([answer.status, answer.json.code], [409, 'inventory_check_recount_nothing'], 'numbers already used for stock are not taken back')
  assert.equal((await t.view()).approval_state, 'waiting')
  assert.deepEqual(t.stock(), stock)
}

;(async () => {
  await handsBack(true)
  await handsBack(false)
  await refusals()
  await approvedFirst()
  await stockAlreadySet()
  console.log('PASS a sent count can be handed back for a recount')
})().catch((error) => { console.error(error); process.exitCode = 1 })
