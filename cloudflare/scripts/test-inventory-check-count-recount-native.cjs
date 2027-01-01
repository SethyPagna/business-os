'use strict'
// Owner, 1 Jan 2027: a count made without a task has Hand back too. It becomes an open task of the same products, held by the person who counted.
// Real routes, real auth, real SQLite.
//
// Run: node scripts/test-inventory-check-count-recount-native.cjs
const assert = require('node:assert/strict')
const { buildWorld, LOTTED, COUNTER, batchesOf } = require('./harness/count-tasks-world.cjs')
const { person } = require('./harness/inv-app.cjs')
const explained = require('./harness/explained-counts.cjs')

const REASON = 'Count the back shelf too'
const IC = '/api/inventory-checks'
const ONE = LOTTED[0]
const TWO = 101
const COST_CALLS = 10 // measured, on Free a request has 50
const announced = []
globalThis[Symbol.for('business-os.review-alert.v1')] = { announce: (_env, event) => { announced.push(event) } }

const EXTRA = {
  checker: person(95, 'employee', { ...COUNTER, inventory_check_approve: true }),
  checker2: person(96, 'employee', { ...COUNTER, inventory_check_approve: true }),
}

const ok = (answer, status, label) => { assert.equal(answer.status, status, `${label}: ${JSON.stringify(answer.json)}`); return answer.json }
const pause = () => new Promise((done) => setTimeout(done, 5))

async function world({ fixStock = true, users = EXTRA } = {}) {
  const w = buildWorld({}, users)
  if (!fixStock) w.app.setSwitch('ic_fix_stock', 'off')
  for (const user of Object.values(users)) {
    w.raw.prepare('INSERT OR IGNORE INTO users(id,username,name,password,permissions,organization_id,is_active) VALUES(?,?,?,?,?,1,1)')
      .run([user.id, user.username ?? `u${user.id}`, user.name ?? `U${user.id}`, 'unused', typeof user.permissions === 'string' ? user.permissions : JSON.stringify(user.permissions)])
  }
  const send = async (who = 'emp1', lines = [{ productId: ONE, countedQuantity: 7, seenQuantity: 10 }, { productId: TWO, countedQuantity: 8, seenQuantity: 10 }], taskId = null) =>
    ok(await w.call(who, 'POST', `${IC}/submissions`, explained({ branchId: 1, requestId: w.rid('sub'), ...(taskId ? { taskId } : {}), lines })), 201, 'send').item.id
  const back = (session, who = 'admin', body = {}) => w.call(who, 'POST', `${IC}/sessions/${session}/recount`, { requestId: w.rid('back'), reason: REASON, ...body })
  const refused = async (session, who, code, status = 409, body) => { const answer = await back(session, who, body); assert.deepEqual([answer.status, answer.json.code], [status, code], JSON.stringify(answer.json)) }
  const approve = (session, who = 'admin') => w.call(who, 'POST', `${IC}/sessions/${session}/approve`, { requestId: w.rid('approve') })
  const decide = (session, decision, who = 'admin') => w.call(who, 'POST', `${IC}/sessions/${session}/approval`, { decision, requestId: w.rid('dec'), ...(decision === 'reject' ? { note: 'no' } : {}) })
  const board = async (who = 'admin') => ok(await w.call(who, 'GET', `${IC}/tasks?branchId=1`), 200, 'board').items
  const listed = async (who = 'admin') => { const answer = ok(await w.call(who, 'GET', `${IC}/sessions?view=outside&branchId=1`), 200, 'list'); return [...(answer.active ?? []), ...answer.items] }
  const review = async (session, who) => ok(await w.call(who, 'GET', `${IC}/sessions/${session}`), 200, 'count').review
  const lines = (session) => w.rows('SELECT product_id,state,counted_quantity,reason,updated_by,updated_at FROM inventory_check_items WHERE session_id=? ORDER BY product_id', session)
    .map((row) => [row.product_id, row.state, row.counted_quantity, row.reason, row.updated_by, row.updated_at])
  const stock = () => w.rows('SELECT product_id,quantity FROM branch_stock WHERE branch_id=1 AND product_id IN (?,?) ORDER BY product_id', ONE, TWO).map((row) => [row.product_id, row.quantity])
  const tasks = () => w.rows("SELECT id FROM inventory_check_sessions WHERE json_extract(scope_json,'$.membership')='task'").length
  return { w, send, back, refused, approve, decide, board, listed, review, lines, stock, tasks }
}

/** What every reader of counts says of the two products. */
async function readers(t) {
  const get = async (path) => ok(await t.w.call('admin', 'GET', `${IC}${path}`), 200, path)
  const mine = (rows) => (rows ?? []).filter((row) => [ONE, TWO].includes(Number(row.id ?? row.product_id))).sort((a, b) => Number(a.id ?? a.product_id) - Number(b.id ?? b.product_id))
  const list = await get('/list?branchId=1&pageSize=100')
  const states = {}
  for (const state of ['ok', 'issue', 'not_checked']) states[state] = mine((await get(`/list?branchId=1&checkState=${state}&pageSize=100`)).items).map((row) => Number(row.id))
  const overlay = await get(`/overlay?branchId=1&ids=${ONE},${TWO}`)
  const products = await get('/products?branchId=1&query=&pageSize=100')
  return JSON.parse(JSON.stringify({ list: mine(list.items), states, overlay, products: mine(products.items ?? products.products) },
    (key, part) => ['version', 'productsVersion', 'as_of', 'asOf', 'generatedAt', 'generated_at'].includes(key) ? undefined : part))
}

async function handsBack(fixStock) {
  const t = await world({ fixStock })
  const unsent = await readers(t)
  const sent = await t.send()
  const counted = await readers(t)
  for (const reader of ['states', 'overlay', 'products']) assert.notDeepEqual(counted[reader], unsent[reader], `${reader} shows the sent count`)
  assert.equal((await t.listed()).find((row) => row.id === sent).review.can_recount, true)
  assert.equal((await t.review(sent, 'admin')).can_recount, true)
  assert.equal((await t.review(sent, 'emp1')).can_recount, undefined, 'the counter cannot hand their own count back')
  const stockBefore = t.stock(), oldLines = t.lines(sent)

  const request = { requestId: t.w.rid('back') }
  announced.length = 0
  let calls = 0
  const DB = t.w.app.env.DB, own = Object.fromEntries(['prepare', 'batch', 'batchOnce'].map((name) => [name, DB[name]]))
  for (const [name, run] of Object.entries(own)) DB[name] = (...args) => { calls++; return run.apply(DB, args) }
  const answer = ok(await t.back(sent, 'admin', request), 200, 'hand back')
  Object.assign(DB, own)
  console.log('     cost of a hand back:', calls, 'D1 calls')
  assert.ok(calls <= COST_CALLS, `a hand back: ${calls} D1 calls`)
  assert.deepEqual(announced.map((event) => [event.kind, event.reason, event.row.entity_id]), [['rejected', REASON, sent]], 'one notice, with the reason')

  const task = (await t.board('emp1')).find((row) => row.id === answer.item.id)
  assert.deepEqual([task.status, task.approval_state, task.done, task.total, task.mine, task.picked_up_by !== null], ['open', null, 0, 2, true, true], 'an open task, held by the counter')
  assert.deepEqual([task.reopened?.reason, task.reopened?.note], ['recount', REASON])
  assert.deepEqual(t.lines(sent).map((row) => row.slice(1)), [['unstarted', null, null, null, null], ['unstarted', null, null, null, null]], 'no number is kept')
  assert.deepEqual(t.w.rows('SELECT status,decision_note FROM inventory_check_approvals WHERE session_id=?', sent).map((row) => [row.status, row.decision_note]), fixStock ? [['rejected', REASON]] : [])
  assert.deepEqual(t.stock(), stockBefore, 'stock never changes')
  assert.deepEqual(await readers(t), unsent, 'every reader answers as before the count was sent')
  assert.equal((await t.listed()).some((row) => row.id === sent), false, 'the task stands for the count on the list')

  const history = ok(await t.w.call('emp1', 'GET', `${IC}/sessions/${sent}/history?pageSize=100`), 200, 'history').items.filter((event) => event.after?.cause === 'recount')
  assert.deepEqual(history.map((event) => [event.product_id, event.before.counted_quantity]).sort((a, b) => a[0] - b[0]), oldLines.map((line) => [line[0], line[2]]), 'the old figures are kept')
  const sheet = ok(await t.w.call('emp1', 'GET', `${IC}/tasks/${answer.item.id}`), 200, 'sheet')
  assert.deepEqual(sheet.events.find((event) => event.reason === 'recount')?.counts, [sent], 'and the task names the count that holds them')

  const repeat = ok(await t.back(sent, 'admin', request), 200, 'repeat')
  assert.deepEqual([repeat.receipt.replayed, repeat.item.id], [true, answer.item.id])
  assert.deepEqual([t.tasks(), announced.length], [1, 1], 'a repeat writes nothing and tells nobody')
  await t.refused(sent, 'admin', 'inventory_check_count_not_waiting')
  assert.equal((await t.approve(sent)).status, 409, 'nobody approves a handed back count')

  await pause()
  await t.send('emp1', [{ productId: ONE, countedQuantity: 9, seenQuantity: 10 }, { productId: TWO, countedQuantity: 10, seenQuantity: 10 }], answer.item.id)
  assert.equal((await t.board()).find((row) => row.id === answer.item.id).approval_state, 'waiting', 'the recount completes the task')
  ok(await t.w.call('admin', 'POST', `${IC}/tasks/${answer.item.id}/approve`, { requestId: t.w.rid('approve') }), 200, 'approve the recount')
  assert.equal((await t.listed()).some((row) => row.id === sent), false, 'the emptied count does not come back when the task closes')
}

async function whoMay() {
  const t = await world()
  const sent = await t.send('checker')
  await t.refused(sent, 'emp1', 'inventory_check_recount_forbidden', 403)
  await t.refused(sent, 'checker', 'inventory_check_recount_forbidden', 403) // counted it while another approver exists
  assert.equal((await t.review(sent, 'checker')).can_recount, undefined)
  assert.equal((await t.review(sent, 'checker2')).can_recount, true)
  assert.equal((await t.review(sent, 'manager')).can_recount, true, 'whoever may issue tasks')
  await t.refused(sent, 'admin', 'inventory_check_invalid_note', 400, { reason: '   ' })
  await t.refused(sent, 'adminB', 'inventory_check_session_not_found', 404)
  ok(await t.back(sent, 'checker2'), 200, 'an approver who did not count it')
  const second = await t.send('emp1', [{ productId: 102, countedQuantity: 7, seenQuantity: 10 }])
  ok(await t.back(second, 'manager'), 200, 'the issuer')
  const own = await t.send('admin', [{ productId: 103, countedQuantity: 7, seenQuantity: 10 }])
  ok(await t.back(own, 'admin'), 200, 'an administrator hands their own back')

  t.w.app.setSwitch('ic_wired', 'off')
  const third = await t.send('emp1', [{ productId: 104, countedQuantity: 7, seenQuantity: 10 }])
  assert.equal((await t.back(third)).status, 404, 'no tasks, no route')
}

async function counterWithoutTasks() {
  const users = { noTasks: person(97, 'employee', { ...COUNTER, 'inventory_checks:tasks': false }) }
  const t = await world({ users })
  const sent = await t.send('noTasks')
  const answer = ok(await t.back(sent), 200, 'hand back')
  const task = (await t.board()).find((row) => row.id === answer.item.id)
  assert.deepEqual([task.picked_up_by, task.can_release], [null, false], 'a counter who may not work tasks is not given one: it waits for somebody who may')
}

async function meanwhile() {
  const approved = await world({ fixStock: false })
  const sent = await approved.send()
  ok(await approved.approve(sent), 200, 'approve')
  await approved.refused(sent, 'admin', 'inventory_check_count_not_waiting')
  assert.equal(approved.tasks(), 0)

  const both = await world()
  const count = await both.send()
  const two = await Promise.all([both.back(count, 'admin'), both.back(count, 'manager')])
  assert.deepEqual(two.map((answer) => answer.status).sort(), [200, 409], JSON.stringify(two.map((answer) => answer.json)))
  assert.equal(both.tasks(), 1, 'two people at once make one task')

  const twin = await world()
  const mine = await twin.send()
  announced.length = 0
  const request = { requestId: twin.w.rid('back') }
  const twins = await Promise.all([twin.back(mine, 'admin', request), twin.back(mine, 'admin', request)])
  assert.deepEqual(twins.map((answer) => answer.status), [200, 200], JSON.stringify(twins.map((answer) => answer.json)))
  assert.equal(twins[0].json.item.id, twins[1].json.item.id)
  assert.deepEqual([twin.tasks(), announced.length], [1, 1], 'one request sent twice at once is answered once')

  const race = await world({ fixStock: false })
  const raced = await race.send()
  const ends = await Promise.all([race.approve(raced, 'admin'), race.back(raced, 'manager')])
  assert.deepEqual(ends.map((answer) => answer.status).sort(), [200, 409], 'an approval and a hand back: one of them')
}

async function stockSet() {
  const approved = await world()
  const sent = await approved.send('emp1', [{ productId: ONE, countedQuantity: 7, seenQuantity: 10 }])
  ok(await approved.decide(sent, 'approve'), 200, 'approve the count')
  const stock = approved.stock()
  await approved.refused(sent, 'admin', 'inventory_check_count_not_waiting')
  assert.deepEqual(approved.stock(), stock)

  const partly = await world()
  const waiting = await partly.send()
  partly.w.raw.prepare('UPDATE inventory_check_approvals SET applied_json=? WHERE session_id=?').run([JSON.stringify({ units: { [ONE]: { at: 'now' } } }), waiting])
  const held = partly.lines(waiting)
  await partly.refused(waiting, 'admin', 'inventory_check_count_recount_set')
  assert.deepEqual(partly.lines(waiting), held, 'nothing is taken back')

  const byHand = await world({ fixStock: false })
  const counted = await byHand.send()
  assert.equal(ok(await byHand.w.call('admin', 'POST', '/api/inventory/adjust', { type: 'set', setScope: 'lot', productId: ONE, branchId: 1, batchId: batchesOf(ONE)[1],
    quantity: 4, expectedLotQuantity: 7, reason: 'Physical count', stock_reason: 'Correction', client_request_id: 'set-by-hand-000001' }), 200, 'Set stock').issue_closed, true)
  await byHand.refused(counted, 'admin', 'inventory_check_count_recount_set')
}

async function openTaskCovered() {
  const t = await world()
  const issued = ok(await t.w.call('admin', 'POST', `${IC}/tasks`, { branchId: 1, requestId: t.w.rid('issue'), productIds: [ONE, TWO] }), 201, 'issue')
  const covered = issued.item?.id ?? issued.task?.id ?? issued.id
  await pause()
  const named = await t.send('emp1', undefined, covered)
  await t.refused(named, 'admin', 'inventory_check_task_open')
  ok(await t.w.call('admin', 'POST', `${IC}/tasks/${covered}/recount`, { requestId: t.w.rid('back'), reason: REASON }), 200, 'the task has its own Hand back')

  await pause()
  const free = await t.send('emp2')
  assert.equal((await t.board()).find((row) => row.id === covered).approval_state, 'waiting', 'a count without a task completed the task')
  const answer = ok(await t.back(free), 200, 'hand back')
  const after = (await t.board()).find((row) => row.id === covered)
  assert.deepEqual([after.status, after.approval_state, after.done], ['open', null, 0], 'the covered task is open again')
  assert.deepEqual(t.w.rows('SELECT approval_state FROM inventory_check_sessions WHERE id=?', covered).map((row) => row.approval_state), [null])
  assert.equal(answer.item.id, covered, 'the standing task is used again, never a second one')
  assert.equal(t.tasks(), 1)

  await t.refused(covered, 'admin', 'inventory_check_count_not_waiting')
}

async function countedAgain() {
  const t = await world()
  const older = await t.send()
  await pause()
  await t.send('emp2', [{ productId: ONE, countedQuantity: 9, seenQuantity: 10 }])
  const answer = ok(await t.back(older), 200, 'hand back the older count')
  const task = (await t.board()).find((row) => row.id === answer.item.id)
  assert.deepEqual([task.total, task.done], [1, 0], 'only the product nobody counted since is asked for again')

}

async function emptiedStaysClosed() {
  const t = await world()
  const open = ok(await t.w.call('emp1', 'POST', `${IC}/sessions`, { branchId: 1, requestId: t.w.rid('s'), productIds: [ONE], scope: { membership: 'visible_page' } }), 201, 'open').item.id
  ok(await t.w.call('emp1', 'PATCH', `${IC}/sessions/${open}/items/${ONE}`, { expectedRevision: 0, expectedSessionRevision: 0, requestId: t.w.rid('i'), state: 'done', counted_quantity: 10 }), 200, 'count')
  const revision = () => t.w.rows('SELECT revision FROM inventory_check_sessions WHERE id=?', open)[0].revision
  ok(await t.w.call('emp1', 'PATCH', `${IC}/sessions/${open}`, { expectedRevision: revision(), requestId: t.w.rid('c'), action: 'close' }), 200, 'close')
  ok(await t.back(open), 200, 'hand back')
  const resumed = await t.w.call('emp1', 'PATCH', `${IC}/sessions/${open}`, { expectedRevision: revision(), requestId: t.w.rid('r'), action: 'resume' })
  assert.deepEqual([resumed.status, resumed.json.code], [409, 'inventory_check_session_final'], JSON.stringify(resumed.json))
}
async function fourRounds(fixStock) {
  const t = await world({ fixStock })
  const line = (countedQuantity) => [{ productId: ONE, countedQuantity, seenQuantity: 10 }]
  const counts = [await t.send('emp1', line(7))]
  const task = ok(await t.back(counts[0]), 200, 'first hand back').item.id
  for (const figure of [6, 5, 4]) {
    await pause()
    counts.push(await t.send('emp1', line(figure)))
    assert.equal(ok(await t.back(counts.at(-1)), 200, 'next hand back').item.id, task, 'the same task')
    await pause()
    const open = (await t.board()).filter((row) => row.status === 'open')
    assert.deepEqual(open.map((row) => [row.id, row.approval_state, row.done, row.total]), [[task, null, 0, 1]], 'one open task, to be counted')
  }
  await pause()
  const last = await t.send('emp1', line(3))
  const board = (await t.board()).filter((row) => row.status === 'open')
  assert.deepEqual(board.map((row) => [row.id, row.approval_state]), [[task, 'waiting']])
  assert.deepEqual((await t.listed()).filter((row) => row.review?.can_approve).map((row) => row.id), fixStock ? [] : [last])
  assert.equal((await t.listed()).some((row) => counts.includes(row.id)), false)
  for (const [index, id] of counts.entries()) {
    const history = ok(await t.w.call('admin', 'GET', `${IC}/sessions/${id}/history?pageSize=100`), 200, 'history').items
    assert.deepEqual(history.filter((event) => event.after?.cause === 'recount' && event.before?.counted_quantity != null).map((event) => event.before.counted_quantity), [[7, 6, 5, 4][index]], 'every earlier figure is kept')
  }
}

async function approvedTaskKeepsItsCounts() {
  const t = await world()
  const task = ok(await t.w.call('admin', 'POST', `${IC}/tasks`, { branchId: 1, requestId: t.w.rid('issue'), productIds: [ONE, TWO] }), 201, 'issue')
  const id = task.item?.id ?? task.task?.id ?? task.id
  await pause()
  const first = await t.send('emp1', [{ productId: ONE, countedQuantity: 7, seenQuantity: 10 }])
  await pause()
  await t.send('emp2', [{ productId: TWO, countedQuantity: 9, seenQuantity: 10 }])
  ok(await t.w.call('admin', 'POST', `${IC}/tasks/${id}/approve`, { requestId: t.w.rid('approve') }), 200, 'approve the task')
  assert.equal((await t.listed()).find((row) => row.id === first).review.can_recount, undefined, 'the list offers no hand back')
  assert.equal((await t.review(first, 'admin')).can_recount, undefined, 'nor does the opened count')
  const held = t.lines(first)
  await t.refused(first, 'admin', 'inventory_check_count_task_approved')
  assert.deepEqual(t.lines(first), held, 'nothing is taken back')
  await pause()
  const again = await t.send('emp1', [{ productId: ONE, countedQuantity: 8, seenQuantity: 10 }])
  assert.equal((await t.review(again, 'admin')).can_recount, true, 'a count made after the approval can be handed back')
}
async function freeTaskStaysFree() {
  const t = await world()
  const issued = ok(await t.w.call('admin', 'POST', `${IC}/tasks`, { branchId: 1, requestId: t.w.rid('issue'), productIds: [ONE, TWO] }), 201, 'issue')
  const task = issued.item?.id ?? issued.task?.id ?? issued.id
  await pause()
  const counted = await t.send('emp1', [{ productId: ONE, countedQuantity: 7, seenQuantity: 10 }])
  assert.equal(ok(await t.back(counted), 200, 'hand back').item.id, task)
  const row = (await t.board()).find((each) => each.id === task)
  assert.deepEqual([row.picked_up_by, t.tasks()], [null, 1], 'a task nobody picked up stays free for everybody')
}
;(async () => {
  for (const [name, scene] of Object.entries({ 'hand back, ic_fix_stock on': () => handsBack(true), 'hand back, ic_fix_stock off': () => handsBack(false), whoMay, counterWithoutTasks, meanwhile, stockSet, openTaskCovered, countedAgain, emptiedStaysClosed, 'four rounds, ic_fix_stock on': () => fourRounds(true), 'four rounds, ic_fix_stock off': () => fourRounds(false), approvedTaskKeepsItsCounts, freeTaskStaysFree })) {
    await scene()
    console.log(`ok ${name}`)
  }
  console.log('PASS a count without a task can be handed back for a recount')
})().catch((error) => { console.error(error); process.exitCode = 1 })
