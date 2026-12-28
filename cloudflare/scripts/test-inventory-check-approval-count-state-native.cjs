'use strict'
// A count with a stock approval is decided there only (the count check refuses it), so the decision must also end the count's own "waiting": a viewer who is shown
// no approvals reads nothing but that state. Approved -> the count is approved by the decider; rejected -> it no longer waits; partly applied -> it still waits.
// Real routes and writers (harness/inventory-check-whole-worker.cjs).
//
// Run: node scripts/test-inventory-check-approval-count-state-native.cjs   (ONLY=<text> runs the cases whose name contains it)
const assert = require('node:assert/strict')
const { createCountShop, PRODUCT } = require('./harness/inventory-check-whole-worker.cjs')

const failures = []
let shop
async function check(name, run) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return
  try { await shop.run(run); console.log(`PASS ${name}`) }
  catch (error) { failures.push(name); console.log(`FAIL ${name}\n     ${String((error && error.message) || error).split('\n').slice(0, 6).join('\n     ')}`); for (const line of shop.logs.slice(0, 2)) console.log(`     log: ${line.slice(0, 300)}`) }
}

const stored = (id) => shop.row('SELECT approval_state,approved_by,approved_at,waiting_at FROM inventory_check_sessions WHERE id=?', id)
const approvalStatus = (id) => shop.row('SELECT status FROM inventory_check_approvals WHERE session_id=?', id).status

/** What the viewer with no stock view is told, on the list and on the count itself. */
async function told(id) {
  const list = shop.ok(await shop.send('GET', '/api/inventory-checks/sessions?pageSize=100', undefined, { as: 'blind' }), 'list').json
  const one = shop.ok(await shop.send('GET', `/api/inventory-checks/sessions/${id}`, undefined, { as: 'blind' }), 'count').json
  const row = list.items.find((item) => item.id === id)
  assert.equal('approval' in row, false, 'this viewer is shown no approval')
  return [row.review?.state ?? null, one.review?.state ?? null]
}

async function waits(id, status = 'pending') {
  assert.equal(approvalStatus(id), status)
  assert.equal(stored(id).approval_state, 'waiting')
  assert.deepEqual(await told(id), ['waiting', 'waiting'])
}
async function approvedBy(id, user) {
  assert.equal(approvalStatus(id), 'approved')
  const row = stored(id)
  assert.equal(row.approval_state, 'approved', 'the count no longer waits')
  assert.equal(row.approved_by, shop.users[user]); assert.ok(row.approved_at)
  assert.deepEqual(await told(id), ['approved', 'approved'])
}
async function over(id) {
  assert.equal(approvalStatus(id), 'rejected')
  const row = stored(id)
  assert.equal(row.approval_state, null, 'the count no longer waits')
  assert.equal(row.waiting_at, null); assert.equal(row.approved_by, null)
  assert.deepEqual(await told(id), [null, null])
}

async function main() {
  shop = await createCountShop()
  try {
    await check('approved: the count is approved by the approver', async () => {
      const id = await shop.count(9)
      await waits(id)
      shop.ok(await shop.approve(id, { as: 'second' }), 'approve')
      await approvedBy(id, 'second')
    })
    await check('rejected: the count no longer waits', async () => {
      const id = await shop.count(9)
      await shop.reject(id)
      await over(id)
    })
    await check('closed with nothing applied: the count no longer waits', async () => {
      const id = await shop.count(9)
      await shop.close(id)
      await over(id)
    })
    await check('partly applied: the count still waits, and the rest of the approval ends it', async () => {
      const id = await shop.countBoth(9, 4)
      shop.ok(await shop.approve(id), 'approve one product')
      assert.equal(shop.stock(), 9)
      await waits(id)
      shop.ok(await shop.approve(id, { productIds: [106], as: 'admin' }), 'approve the other')
      await approvedBy(id, 'admin')
    })
    await check('partly applied, then closed: the count is approved', async () => {
      const id = await shop.countBoth(9, 4)
      shop.ok(await shop.approve(id), 'approve one product')
      await shop.close(id)
      await approvedBy(id, 'admin')
    })
    await check('every line rejected one by one: the count waits until the last, then no longer', async () => {
      const id = await shop.countBoth(9, 4)
      await shop.rejectLine(id, PRODUCT)
      await waits(id)
      await shop.rejectLine(id, 106)
      await over(id)
    })
    await check('one line applied and the last one rejected: the count is approved', async () => {
      const id = await shop.countBoth(9, 4)
      shop.ok(await shop.approve(id), 'approve one product')
      await shop.rejectLine(id, 106)
      await approvedBy(id, 'admin')
    })
    await check('replaced by a newer count of the product: the older count no longer waits, the newer does', async () => {
      const first = await shop.count(9)
      const second = await shop.count(10)
      await over(first)
      await waits(second)
    })
    await check('a newer count of one of two products leaves the older count waiting', async () => {
      const first = await shop.countBoth(9, 4)
      await shop.count(10)
      await waits(first)
    })
    /** A task of both products: 105 counted 9 (a stock approval), 106 as it stands (none); then the task is approved. */
    const approvedTask = async () => {
      const task = await shop.issueTask()
      const differs = await shop.count(9, { taskId: task }), matches = await shop.countDayAsIs(task)
      await shop.approveTask(task)
      assert.equal(stored(task).approval_state, 'approved', 'the task closes as before')
      assert.equal(stored(matches).approval_state, 'approved', 'a count with no stock approval is approved with its task')
      return differs
    }
    await check('approving the task leaves a count with a stock approval waiting, until its stock is approved', async () => {
      const id = await approvedTask()
      await waits(id)
      shop.ok(await shop.approve(id, { as: 'second' }), 'approve stock')
      await approvedBy(id, 'second')
    })
    await check('approving the task leaves a count with a stock approval waiting, and a rejection then ends the wait', async () => {
      const id = await approvedTask()
      await waits(id)
      await shop.reject(id)
      await over(id)
    })
    await check('a refused approval leaves the count waiting', async () => {
      const id = await shop.count(9)
      await shop.adjust({ type: 'remove', quantity: 3 })
      assert.equal((await shop.approve(id)).status, 409)
      await waits(id)
    })
  } finally { shop.dispose() }
  if (failures.length) { console.log(`FAILED ${failures.length}: ${failures.join(' | ')}`); process.exit(1) }
  console.log('PASS test-inventory-check-approval-count-state-native')
}
main().catch((error) => { console.error(error); process.exit(1) })
