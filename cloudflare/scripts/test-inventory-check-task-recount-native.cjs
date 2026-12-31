'use strict'
// Owner, 29 Dec 2026 (A283): a count that was sent and waits can be handed back for a recount. Today's gap: a sent count is final, Reject ends only the
// stock approval and Hand back only drops the picker, so the task keeps waiting with the same numbers. Real routes, real auth, real SQLite.
//
// The recount puts the lines of the sent count back to not counted, so every reader of counts must answer as it did before the count was sent.
//
// Run: node scripts/test-inventory-check-task-recount-native.cjs
const assert = require('node:assert/strict')
const { buildWorld, LOTTED, COUNTER, batchesOf } = require('./harness/count-tasks-world.cjs')
const { person } = require('./harness/inv-app.cjs')
const explained = require('./harness/explained-counts.cjs')

const REASON = 'Stock changed since the count'
const COST_CALLS = 8 // measured, on Free a request has 50
const IC = '/api/inventory-checks'
const ONLY = LOTTED[0] // counted by the handed back count alone
const OLDER = 101 // has an older count behind the handed back one
// The review alert as index.ts installs it: the route sends through this global hook.
const announced = []
globalThis[Symbol.for('business-os.review-alert.v1')] = { announce: (_env, event) => { announced.push(event) } }

const EXTRA = {
  checker: person(95, 'employee', { ...COUNTER, inventory_check_approve: true }),
  plain: person(96, 'employee', { ...COUNTER, inventory_check_show_stock: false }),
}

/** An older count of OLDER, then a task over ONLY and OLDER that emp1 (or `picker`) holds. */
async function taskWorld({ fixStock = true, picker = 'emp1' } = {}) {
  const w = buildWorld({}, EXTRA)
  if (!fixStock) w.app.setSwitch('ic_fix_stock', 'off')
  for (const user of Object.values(EXTRA)) {
    w.raw.prepare('INSERT OR IGNORE INTO users(id,username,name,password,permissions,organization_id,is_active) VALUES(?,?,?,?,?,1,1)')
      .run([user.id, user.username ?? `u${user.id}`, user.name ?? `U${user.id}`, 'unused', typeof user.permissions === 'string' ? user.permissions : JSON.stringify(user.permissions)])
  }
  const ok = (answer, status, label) => { assert.equal(answer.status, status, `${label}: ${JSON.stringify(answer.json)}`); return answer.json }
  const older = ok(await w.call('admin', 'POST', `${IC}/submissions`, explained({ branchId: 1, requestId: w.rid('older'), lines: [{ productId: OLDER, countedQuantity: 10, seenQuantity: 10 }] })), 201, 'older count').item.id
  await new Promise((done) => setTimeout(done, 5))
  const issued = ok(await w.call('admin', 'POST', `${IC}/tasks`, { branchId: 1, requestId: w.rid('issue'), productIds: [ONLY, OLDER] }), 201, 'issue')
  const id = issued.item?.id ?? issued.task?.id ?? issued.id
  ok(await w.call(picker, 'POST', `${IC}/tasks/${id}/pickup`, { requestId: w.rid('pick') }), 201, 'pick up')
  const send = async (lines = [{ productId: ONLY, countedQuantity: 7, seenQuantity: 10 }, { productId: OLDER, countedQuantity: 8, seenQuantity: 10 }], who = picker, taskId = id) =>
    ok(await w.call(who, 'POST', `${IC}/submissions`, explained({ branchId: 1, requestId: w.rid('sub'), ...(taskId ? { taskId } : {}), lines })), 201, 'send').item.id
  const view = async (who = 'admin') => ok(await w.call(who, 'GET', `${IC}/tasks?branchId=1`), 200, 'board').items.find((item) => item.id === id)
  const recount = (who = 'admin', body = {}) => w.call(who, 'POST', `${IC}/tasks/${id}/recount`, { requestId: w.rid('recount'), reason: REASON, ...body })
  const refused = async (who, code, status = 409, body) => { const answer = await recount(who, body); assert.deepEqual([answer.status, answer.json.code], [status, code], JSON.stringify(answer.json)) }
  const approveTask = (who = 'admin') => w.call(who, 'POST', `${IC}/tasks/${id}/approve`, { requestId: w.rid('approve') })
  const decide = (session, decision, who = 'admin') => w.call(who, 'POST', `${IC}/sessions/${session}/approval`, { decision, requestId: w.rid('dec'), ...(decision === 'reject' ? { note: 'no' } : {}) })
  const setStock = async (quantity) => ok(await w.call('admin', 'POST', '/api/inventory/adjust', { type: 'set', setScope: 'lot', productId: ONLY, branchId: 1, batchId: batchesOf(ONLY)[1],
    quantity, expectedLotQuantity: 7, reason: 'Physical count', stock_reason: 'Correction', client_request_id: w.rid('set').padEnd(16, 'x') }), 200, 'Set stock')
  const lines = (session) => w.rows('SELECT product_id,state,counted_quantity,reason,updated_by,updated_at FROM inventory_check_items WHERE session_id=? ORDER BY product_id', session)
    .map((row) => [row.product_id, row.state, row.counted_quantity, row.reason, row.updated_by, row.updated_at])
  const stock = () => w.rows('SELECT product_id,quantity FROM branch_stock WHERE branch_id=1 AND product_id IN (?,?) ORDER BY product_id', ONLY, OLDER).map((row) => [row.product_id, row.quantity])
  return { w, id, older, ok, send, view, recount, refused, approveTask, decide, setStock, lines, stock }
}

/** What every reader of counts says of the two products. */
async function readers(t) {
  const get = async (path) => t.ok(await t.w.call('admin', 'GET', `${IC}${path}`), 200, path)
  const mine = (rows, key = 'id') => (rows ?? []).filter((row) => [ONLY, OLDER].includes(Number(row[key] ?? row.productId ?? row.product_id))).sort((a, b) => Number(a[key] ?? a.productId) - Number(b[key] ?? b.productId))
  const list = await get('/list?branchId=1&pageSize=100')
  const states = {}
  for (const state of ['ok', 'issue', 'not_checked', 'waiting', 'pending', 'in_check']) {
    const answer = await t.w.call('admin', 'GET', `${IC}/list?branchId=1&checkState=${state}&pageSize=100`)
    states[state] = answer.status === 200 ? mine(answer.json.items ?? answer.json.products).map((row) => Number(row.id ?? row.productId)) : answer.status
  }
  const overlay = await get(`/overlay?branchId=1&ids=${ONLY},${OLDER}`)
  const products = await get(`/products?branchId=1&query=&pageSize=100`)
  const grouped = await get(`/products?branchId=1&groupBy=checked&pageSize=100`)
  const details = await get(`/tasks/${t.id}`)
  const board = await t.view()
  const bare = (value) => JSON.parse(JSON.stringify(value, (key, part) => ['version', 'productsVersion', 'as_of', 'asOf', 'generatedAt', 'generated_at'].includes(key) ? undefined : part))
  return bare({
    list: mine(list.items ?? list.products), states, overlay, products: mine(products.items ?? products.products), grouped: grouped.groups ?? grouped.sections ?? grouped,
    task: [board.done, board.total], differences: details.stock_differences ?? [], figures: details.counted_figures ?? [],
  })
}

async function handsBack(fixStock) {
  const t = await taskWorld({ fixStock })
  const unsent = await readers(t)
  const sent = await t.send()
  const counted = await readers(t)
  for (const reader of ['states', 'overlay', 'products', 'grouped', 'task', 'differences']) assert.notDeepEqual(counted[reader], unsent[reader], `${reader} shows the sent count`)
  const before = await t.view()
  assert.deepEqual([before.approval_state, before.done, before.can_recount], ['waiting', 2, true])
  assert.equal((await t.view('emp1')).can_recount, false, 'the counter cannot hand their own sent count back')
  const stockBefore = t.stock(), oldLines = t.lines(sent), olderLines = t.lines(t.older)

  const request = { requestId: t.w.rid('recount') }
  announced.length = 0
  let calls = 0
  const DB = t.w.app.env.DB, own = Object.fromEntries(['prepare', 'batch', 'batchOnce'].map((name) => [name, DB[name]]))
  for (const [name, run] of Object.entries(own)) DB[name] = (...args) => { calls++; return run.apply(DB, args) }
  const answer = t.ok(await t.recount('admin', request), 200, 'recount')
  Object.assign(DB, own)
  console.log('     cost of a recount:', calls, 'D1 calls')
  assert.ok(calls <= COST_CALLS, `a recount: ${calls} D1 calls`)
  assert.equal(answer.item.approval_state, null)
  assert.deepEqual(announced.map((event) => [event.kind, event.reason, event.row.entity_id]), [['rejected', REASON, sent]], 'one notice, with the reason')

  const after = await t.view()
  assert.deepEqual([after.status, after.approval_state, after.done, after.total, after.can_recount], ['open', null, 0, 2, false], 'every product of the sent count is counted again')
  assert.equal(after.picked_up_by, before.picked_up_by, 'the same person keeps the task')
  assert.deepEqual([after.reopened?.reason, after.reopened?.note], ['recount', REASON])
  assert.deepEqual(t.lines(sent), [[OLDER, 'unstarted', null, null, null, null], [ONLY, 'unstarted', null, null, null, null]], 'the lines went back')
  assert.deepEqual(t.lines(t.older), olderLines, 'the older count is as it was')
  assert.deepEqual(t.w.rows('SELECT approval_state,waiting_at FROM inventory_check_sessions WHERE id=?', sent).map((row) => [row.approval_state, row.waiting_at]), [[null, null]])
  assert.deepEqual(t.w.rows('SELECT status,decision_note FROM inventory_check_approvals WHERE session_id=?', sent).map((row) => [row.status, row.decision_note]), fixStock ? [['rejected', REASON]] : [])
  assert.deepEqual(t.stock(), stockBefore, 'stock never changes')
  assert.deepEqual(await readers(t), unsent, 'every reader answers as before the count was sent')

  // The old numbers stand in the history of the count, and the task names that count.
  const history = async (who) => t.ok(await t.w.call(who, 'GET', `${IC}/sessions/${sent}/history?pageSize=100`), 200, 'history').items.filter((event) => event.after?.cause === 'recount')
  const told = await history('admin')
  assert.deepEqual(told.map((event) => [event.product_id, event.before.counted_quantity, event.before.state, event.after.state]).sort((a, b) => a[0] - b[0]),
    oldLines.map((line) => [line[0], line[2], line[1], 'unstarted']))
  assert.deepEqual((await history('emp1')).map((event) => event.before.counted_quantity).sort(), [7, 8], 'the counter sees their own figures')
  assert.ok((await history('plain')).every((event) => !('counted_quantity' in event.before)), 'a blind viewer of another count sees no figure')
  assert.ok((await history('plain')).every((event) => !JSON.stringify(event).includes('seen') && !JSON.stringify(event).includes('baseline')), 'nor any stock figure')
  const sheet = t.ok(await t.w.call('admin', 'GET', `${IC}/tasks/${t.id}`), 200, 'sheet')
  assert.deepEqual((sheet.events ?? []).find((event) => event.reason === 'recount')?.counts, [sent])

  assert.equal(t.ok(await t.recount('admin', request), 200, 'repeat').receipt.replayed, true, 'a repeat of the same request answers, it does not write again')
  assert.equal(announced.length, 1, 'and tells nobody again')
  await t.refused('admin', 'inventory_check_task_not_waiting')
  assert.equal((await t.approveTask()).status, 409, 'the other person who approves meanwhile is refused')

  await t.send([{ productId: ONLY, countedQuantity: 9, seenQuantity: 10 }, { productId: OLDER, countedQuantity: 10, seenQuantity: 10 }])
  const again = await t.view()
  assert.deepEqual([again.approval_state, again.done], ['waiting', 2], 'the recount completes the task again')
  t.ok(await t.approveTask(), 200, 'approve the recount')
  assert.equal((await t.view()).status, 'closed')
}

async function whoMay() {
  const t = await taskWorld({ picker: 'checker' })
  await t.refused('admin', 'inventory_check_task_not_waiting')
  await t.send()
  await t.refused('emp1', 'inventory_check_recount_forbidden', 403)
  await t.refused('checker', 'inventory_check_recount_forbidden', 403) // approves tasks, but counted this one while another approver exists
  assert.equal((await t.view('checker')).can_recount, false)
  await t.refused('admin', 'inventory_check_invalid_note', 400, { reason: '   ' })
  assert.equal((await t.view('manager')).can_recount, true, 'whoever may issue tasks may hand it back')
  t.ok(await t.recount('manager'), 200, 'recount by the issuer')
}

async function approvedMeanwhile() {
  const t = await taskWorld({ fixStock: false })
  await t.send()
  t.ok(await t.approveTask(), 200, 'approve')
  await t.refused('admin', 'inventory_check_recount_closed')
}

async function stockSet() {
  // Set by the approval of the count.
  const approved = await taskWorld()
  const sent = await approved.send()
  approved.ok(await approved.decide(sent, 'approve'), 200, 'approve the count')
  const stock = approved.stock()
  await approved.refused('admin', 'inventory_check_recount_set')
  assert.deepEqual(approved.stock(), stock)
  assert.equal((await approved.view()).approval_state, 'waiting')

  // Set in part: one product landed and the approval is still pending.
  const partly = await taskWorld()
  const waiting = await partly.send()
  partly.w.raw.prepare('UPDATE inventory_check_approvals SET applied_json=? WHERE session_id=?').run([JSON.stringify({ units: { [ONLY]: { at: 'now' } } }), waiting])
  const held = partly.lines(waiting)
  await partly.refused('admin', 'inventory_check_recount_set')
  assert.deepEqual(partly.lines(waiting), held, 'nothing is taken back')

  // Set by hand from Inventory, which closed the difference the count had found.
  const byHand = await taskWorld()
  const rejected = await byHand.send()
  byHand.ok(await byHand.decide(rejected, 'reject'), 200, 'reject')
  assert.equal((await byHand.setStock(4)).issue_closed, true, 'the Set closes the difference of the count')
  await byHand.refused('admin', 'inventory_check_recount_set')
}

async function setAfterRecount() {
  const t = await taskWorld()
  const sent = await t.send()
  t.ok(await t.recount(), 200, 'recount')
  assert.equal((await t.setStock(4)).issue_closed, false, 'the handed back count closes no difference')
  assert.equal(t.w.rows("SELECT COUNT(*) AS n FROM inventory_check_sessions WHERE json_extract(scope_json,'$.closes')=?", sent)[0].n, 0)
}

async function otherCounts() {
  // Counts outside the task alone complete it: there is no sent count to hand back.
  const none = await taskWorld()
  await none.send(undefined, 'admin', null)
  assert.equal((await none.view()).approval_state, 'waiting')
  await none.refused('admin', 'inventory_check_recount_no_count')

  // Other counts cover every product the sent one counted: handing it back would leave nothing to count.
  const covered = await taskWorld()
  await covered.send()
  await covered.send(undefined, 'admin', null)
  const state = covered.lines(covered.older)
  await covered.refused('admin', 'inventory_check_recount_nothing')
  assert.deepEqual(covered.lines(covered.older), state)
}

async function datedLines() {
  const t = await taskWorld()
  const [first, second] = batchesOf(ONLY)
  const sent = await t.send([{ productId: ONLY, lots: [{ batchId: first, scope: 'lot', counted: 1, seen: 3 }, { batchId: second, scope: 'lot', counted: 3, seen: 7 }] }, { productId: OLDER, countedQuantity: 8, seenQuantity: 10 }])
  const sheet = async () => t.ok(await t.w.call('admin', 'GET', `${IC}/sessions/${sent}`), 200, 'count').items.find((item) => Number(item.productId ?? item.product_id) === ONLY)
  assert.equal((await sheet()).lot_lines?.length, 2)
  t.ok(await t.recount(), 200, 'recount')
  assert.equal((await sheet()).lot_lines, undefined, 'a line that went back shows no typed figures')
}

;(async () => {
  for (const [name, scene] of Object.entries({ 'hand back, stock approvals on': () => handsBack(true), 'hand back, stock approvals off': () => handsBack(false), whoMay, approvedMeanwhile, stockSet,
    setAfterRecount, otherCounts, datedLines })) {
    await scene()
    console.log(`ok ${name}`)
  }
  console.log('PASS a sent count can be handed back for a recount')
})().catch((error) => { console.error(error); process.exitCode = 1 })
