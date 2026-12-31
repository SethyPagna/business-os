'use strict'
// GET /api/inventory-checks/sessions?view=outside: the counts no task row stands for, for the Tasks page. The real routes and migrations in memory.
//   active = open counts, and counts waiting for approval (the waiting rule of ?approval=pending); waiting first, then open, newest updated first; capped at 100 with activeMore
//   done   = every other count outside a task, those made for a closed task included (no task row leads to them); paged, newest updated first
// Task rows, pickups and the counts of an open task are in neither. Without `view` the list answers as it always did.
//
// Run: node scripts/test-inventory-check-outside-view-native.cjs
const assert = require('node:assert/strict')
const { buildWorld, COUNTER } = require('./harness/count-tasks-world.cjs')
const { person } = require('./harness/inv-app.cjs')

const EXTRA = {
  approver: person(95, 'employee', { ...COUNTER, inventory_check_approve: true }),
  blindApprover: person(96, 'employee', { ...COUNTER, inventory_check_show_stock: false, inventory_check_approve: true }),
  blind: person(97, 'employee', { ...COUNTER, inventory_check_show_stock: false }),
}
let edits
function world(switches = {}) {
  const w = buildWorld(edits, EXTRA)
  for (const [name, value] of Object.entries(switches)) w.app.setSwitch(name, value)
  return w
}
const ic = (w, who, method, url, body) => w.call(who, method, `/api/inventory-checks${url}`, body)
const ok = (answer, status = 200) => { assert.equal(answer.status, status, JSON.stringify(answer.json)); return answer.json }
const stock = (w, product, branch = 1) => w.row('SELECT COALESCE(SUM(quantity),0) AS q FROM branch_stock WHERE product_id=? AND branch_id=?', product, branch).q
const line = (w, product, by = 0, branch = 1) => ({ productId: product, countedQuantity: stock(w, product, branch) + by, seenQuantity: stock(w, product, branch), ...(by ? { note: 'Shelf differs' } : {}) })
const submit = async (w, who, lines, extra = {}) => ok(await ic(w, who, 'POST', '/submissions', { branchId: 1, requestId: w.rid('sub'), lines, reasons: 1, ...extra }), 201).item.id
const openCount = async (w, who, product, branch = 1) => ok(await ic(w, who, 'POST', '/sessions', { branchId: branch, requestId: w.rid('new'), productIds: [product], scope: { membership: 'visible_page' } }), 201).item.id
const close = async (w, who, id, revision = 0) => ok(await ic(w, who, 'PATCH', `/sessions/${id}`, { action: 'close', expectedRevision: revision, requestId: w.rid('cls') }))
const approveCount = async (w, who, id) => ok(await ic(w, who, 'POST', `/sessions/${id}/approve`, { requestId: w.rid('apc') }))
const task = async (w, products) => ok(await ic(w, 'admin', 'POST', '/tasks', { branchId: 1, productIds: products, title: 'Task', requestId: w.rid('tsk') }), 201).item.id
const pickup = async (w, who, id) => ok(await ic(w, who, 'POST', `/tasks/${id}/pickup`, { requestId: w.rid('pck') }), 201).item.id
/** updated_at fixes the order: later step = newer. */
const stampOrder = (w, ids) => ids.forEach((id, index) => w.raw.prepare('UPDATE inventory_check_sessions SET updated_at=? WHERE id=?').run([`2026-12-01T00:00:${String(index + 10).padStart(2, '0')}.000Z`, id]))

/** Every kind of session once, in one organization. The names are what each one stands for. */
async function seed(w) {
  const s = {}
  s.openTask = await task(w, [100, 101]); s.pickup = await pickup(w, 'emp1', s.openTask)
  s.inOpenTask = await submit(w, 'emp1', [line(w, 100, 1)], { taskId: s.openTask })
  s.approvedTask = await task(w, [102]); s.inApprovedTask = await submit(w, 'emp1', [line(w, 102)], { taskId: s.approvedTask })
  ok(await ic(w, 'admin', 'POST', `/tasks/${s.approvedTask}/approve`, { requestId: w.rid('apt') }))
  s.handClosedTask = await task(w, [103, 104]); s.inHandClosedTask = await submit(w, 'emp1', [line(w, 103, 1)], { taskId: s.handClosedTask })
  await close(w, 'admin', s.handClosedTask, w.row('SELECT revision FROM inventory_check_sessions WHERE id=?', s.handClosedTask).revision)
  s.differs = await submit(w, 'emp1', [line(w, 105, 2)])
  s.matches = await submit(w, 'emp2', [line(w, 106)])
  s.open = await openCount(w, 'emp2', 107)
  s.handClosed = await openCount(w, 'emp1', 108); await close(w, 'emp1', s.handClosed)
  s.approved = await submit(w, 'emp2', [line(w, 109)]); await approveCount(w, 'admin', s.approved)
  stampOrder(w, [s.openTask, s.pickup, s.inOpenTask, s.approvedTask, s.inApprovedTask, s.handClosedTask, s.inHandClosedTask, s.differs, s.matches, s.open, s.handClosed, s.approved])
  return s
}
const named = (s, list) => list.map((item) => Object.keys(s).find((key) => s[key] === item.id) ?? item.id)
const view = async (w, who, query = '') => ok(await ic(w, who, 'GET', `/sessions?view=outside${query}`))
// Seeding is the slow part, so the scenarios share one seeded world per setting; the ones that write more run after the ones that only read (the order in main).
const worlds = new Map()
async function seeded(switches = {}) {
  const key = JSON.stringify(switches)
  if (!worlds.has(key)) { const w = world(switches); worlds.set(key, { w, s: await seed(w) }) }
  return worlds.get(key)
}

async function fixStockGroups() {
  const { w, s } = await seeded()
  const answer = await view(w, 'admin')
  assert.equal(answer.view, 'outside')
  assert.equal(answer.approvals, true, 'the same flags as the normal list')
  // With ic_fix_stock on, waiting is a pending stock approval (only a count that differs has one): the same rule as ?approval=pending.
  assert.deepEqual(named(s, answer.active), ['differs', 'inHandClosedTask', 'open'])
  assert.equal(answer.activeMore, false)
  assert.deepEqual(named(s, answer.items), ['approved', 'handClosed', 'matches', 'inApprovedTask'])
  assert.equal(answer.total, 4)
  const pending = ok(await ic(w, 'admin', 'GET', '/sessions?approval=pending&pageSize=100')).items.map((item) => item.id)
  assert.deepEqual(answer.active.filter((item) => item.status === 'closed').map((item) => item.id), pending.filter((id) => id !== s.inOpenTask), 'waiting here = ?approval=pending without the counts of an open task')
}

async function personApprovalGroups() {
  const { w, s } = await seeded({ ic_fix_stock: 'off' })
  const answer = await view(w, 'approver')
  assert.equal(answer.count_approval, true)
  assert.equal('approvals' in answer, false)
  assert.deepEqual(named(s, answer.active), ['handClosed', 'matches', 'differs', 'inHandClosedTask', 'open'], 'waiting newest first, then open')
  assert.deepEqual(named(s, answer.items), ['approved', 'inApprovedTask'])
  assert.equal(answer.total, 2)
  const pending = ok(await ic(w, 'approver', 'GET', '/sessions?approval=pending&pageSize=100')).items.map((item) => item.id)
  assert.deepEqual(answer.active.filter((item) => item.status === 'closed').map((item) => item.id), pending)
  // A count approved later moves to done, one made for a closed task too.
  await approveCount(w, 'admin', s.inHandClosedTask); await approveCount(w, 'admin', s.differs)
  const after = await view(w, 'approver')
  assert.deepEqual(named(s, after.active), ['handClosed', 'matches', 'open'])
  assert.deepEqual(named(s, after.items).sort(), ['approved', 'differs', 'inApprovedTask', 'inHandClosedTask'])
}

/** A viewer without the stock field is shown no approval: waiting is the count's own state, the same chip the row carries. A viewer with stock and no approve right still gets the stock rule. */
async function viewersWithoutApprovals() {
  const { w, s } = await seeded()
  for (const who of ['blind', 'blindApprover']) {
    const answer = await view(w, who)
    assert.equal(answer.count_approval, who === 'blindApprover' ? true : undefined, who)
    assert.equal('approvals' in answer, false, who)
    assert.deepEqual(named(s, answer.active), ['handClosed', 'matches', 'differs', 'inHandClosedTask', 'open'], who)
    assert.deepEqual(named(s, answer.items), ['approved', 'inApprovedTask'], who)
    for (const item of answer.active.filter((entry) => entry.status === 'closed')) assert.equal(item.review.state, 'waiting', who)
    assert.equal(answer.active.some((item) => 'approval' in item), false, who)
  }
  const counter = await view(w, 'emp1')
  assert.equal(counter.approvals, true)
  assert.deepEqual(named(s, counter.active), ['differs', 'inHandClosedTask', 'open'])
}

async function sameShapeAsTheNormalList() {
  for (const switches of [{}, { ic_fix_stock: 'off' }]) {
    const { w, s } = await seeded(switches)
    for (const who of ['admin', 'approver', 'emp1', 'blindApprover']) {
      const normal = new Map(ok(await ic(w, who, 'GET', '/sessions?pageSize=100')).items.map((item) => [item.id, item]))
      const answer = await view(w, who)
      for (const item of [...answer.active, ...answer.items]) assert.deepEqual(item, normal.get(item.id), `${who}: ${named(s, [item])[0]}`)
      assert.ok(answer.active.length + answer.items.length >= 6, `${who} compares every outside row`)
    }
    // Creator names follow the history rule: a counter sees their own name only.
    const mine = await view(w, 'emp1')
    for (const item of [...mine.active, ...mine.items]) assert.equal('creator_name' in item, item.created_by === w.USERS.emp1.id)
    const inTask = (await view(w, 'admin')).active.find((item) => item.id === s.inHandClosedTask)
    assert.equal(inTask.task.id, s.handClosedTask); assert.ok(inTask.task.task_no > 0)
  }
}

async function filtersAndPaging() {
  const { w, s } = await seeded()
  const far = await openCount(w, 'emp2', 110, 2)
  w.raw.prepare("UPDATE inventory_check_sessions SET updated_at='2026-12-01T00:01:00.000Z' WHERE id=?").run([far])
  s.far = far
  assert.deepEqual(named(s, (await view(w, 'admin')).active), ['differs', 'inHandClosedTask', 'far', 'open'])
  assert.deepEqual(named(s, (await view(w, 'admin', '&branchId=1')).active), ['differs', 'inHandClosedTask', 'open'])
  assert.deepEqual(named(s, (await view(w, 'admin', '&branchId=2')).active), ['far'])
  assert.equal((await view(w, 'admin', '&branchId=2')).total, 0)
  const mine = await view(w, 'emp2', '&mine=1')
  assert.deepEqual(named(s, mine.active), ['far', 'open']); assert.deepEqual(named(s, mine.items), ['approved', 'matches']); assert.equal(mine.total, 2)
  const first = await view(w, 'admin', '&pageSize=2&page=1'), second = await view(w, 'admin', '&pageSize=2&page=2')
  assert.deepEqual(named(s, first.items), ['approved', 'handClosed']); assert.deepEqual(named(s, second.items), ['matches', 'inApprovedTask'])
  // The history is read in steps: the total is counted as far as the page shown and one row more, which says there is another page.
  assert.deepEqual([first.total, first.page, first.pageSize, second.page, second.total], [3, 1, 2, 2, 4])
  assert.equal(first.active.length, 4, 'the active group is not paged')
  assert.deepEqual(named(s, second.active), named(s, first.active))
  // Business days are on started_at, as in the normal list.
  assert.deepEqual([(await view(w, 'admin', '&startDate=2099-01-01')).active.length, (await view(w, 'admin', '&startDate=2099-01-01')).total], [0, 0])
  assert.equal((await view(w, 'admin', '&endDate=2099-01-01')).total, 4)
}

/** A finished count made for a task stays under the task while it is open, and is listed once the task is closed, also when it was sent after the close. */
async function countsOfClosedTasks() {
  const w = world()
  const s = {}
  s.task = await task(w, [100, 101])
  s.first = await submit(w, 'emp1', [line(w, 100)], { taskId: s.task })
  assert.deepEqual([(await view(w, 'admin')).total, (await view(w, 'admin')).active.length], [0, 0], 'an open task holds its counts')
  await close(w, 'admin', s.task, w.row('SELECT revision FROM inventory_check_sessions WHERE id=?', s.task).revision)
  s.late = await submit(w, 'emp1', [line(w, 101)], { taskId: s.task })
  stampOrder(w, [s.task, s.first, s.late])
  const answer = await view(w, 'admin')
  assert.deepEqual([named(s, answer.items), answer.total], [['late', 'first'], 2])
  const second = await view(w, 'admin', '&pageSize=1&page=2')
  assert.deepEqual([named(s, second.items), second.total], [['first'], 2])
}

async function capAndActiveMore() {
  const w = world()
  const at = (n) => `2026-12-02T00:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000Z`
  const add = (n) => w.raw.prepare(`INSERT INTO inventory_check_sessions(id,organization_id,branch_id,created_by,title,status,revision,scope_json,started_at,updated_at)
    VALUES(?,NULL,1,?,'','open',0,'{}',?,?)`).run([`cap-${String(n).padStart(3, '0')}`, w.USERS.emp1.id, at(n), at(n)])
  for (let n = 0; n < 100; n++) add(n)
  let answer = await view(w, 'admin', '&pageSize=1')
  assert.deepEqual([answer.active.length, answer.activeMore], [100, false])
  add(100)
  answer = await view(w, 'admin', '&pageSize=1')
  assert.deepEqual([answer.active.length, answer.activeMore], [100, true])
  assert.equal(answer.active[0].id, 'cap-100'); assert.equal(answer.active[99].id, 'cap-001')
}

async function organizations() {
  const { w, s } = await seeded()
  const theirs = await view(w, 'adminB')
  assert.deepEqual([theirs.active.length, theirs.items.length, theirs.total], [0, 0, 0])
  const other = ok(await ic(w, 'adminB', 'POST', '/sessions', { branchId: 1, requestId: w.rid('new'), productIds: [111], scope: {} }), 201).item.id
  assert.deepEqual((await view(w, 'adminB')).active.map((item) => item.id), [other])
  assert.equal(named(s, (await view(w, 'admin')).active).includes(other), false)
}

async function parameters() {
  const { w } = await seeded()
  for (const query of ['view=all', 'view=OUTSIDE', 'view=1', 'view=outside&status=open', 'view=outside&approval=pending', 'view=outside&mine=2', 'view=outside&startDate=2026-13-01']) {
    const answer = await ic(w, 'admin', 'GET', `/sessions?${query}`)
    assert.equal(answer.status, 400, query); assert.equal(answer.json.code, 'inventory_check_invalid_filter', query)
  }
  assert.equal((await ic(w, 'admin', 'GET', '/sessions?view=outside&page=0')).json.code, 'inventory_check_invalid_page')
  const plain = ok(await ic(w, 'admin', 'GET', '/sessions?pageSize=100'))
  assert.deepEqual(Object.keys(plain), ['items', 'page', 'pageSize', 'total', 'approvals'])
  assert.deepEqual(ok(await ic(w, 'admin', 'GET', '/sessions?pageSize=100&view=')), plain)
  assert.equal(plain.total, 9, 'the normal list keeps pickups and the counts of open tasks')
}

/** The same statements whatever the number of rows: nothing is read per row. */
async function noReadPerRow() {
  const w = world()
  await openCount(w, 'emp1', 100); await submit(w, 'emp1', [line(w, 101, 1)]); await submit(w, 'emp1', [line(w, 102)])
  const cost = async () => { const mark = w.app.mark(); await view(w, 'admin'); return w.app.since(mark).length }
  await view(w, 'admin')
  const few = await cost()
  for (let product = 103; product < 111; product++) { await openCount(w, 'emp1', product); await submit(w, 'emp1', [line(w, product, 1)]) }
  assert.equal(await cost(), few)
  assert.ok(few <= 12, `statements: ${few}`)
}

async function main() {
  const failures = []
  const only = process.argv.slice(2)
  for (const run of [fixStockGroups, sameShapeAsTheNormalList, personApprovalGroups, viewersWithoutApprovals, parameters, organizations, filtersAndPaging, capAndActiveMore, noReadPerRow, countsOfClosedTasks].filter((one) => !only.length || only.includes(one.name))) {
    const started = Date.now()
    try { await run(); console.log(`PASS ${run.name} (${Math.round((Date.now() - started) / 1000)} s)`) } catch (error) { failures.push(run.name); console.log(`FAIL ${run.name}\n     ${String(error && error.stack || error).split('\n').slice(0, 8).join('\n     ')}`) }
  }
  // Each wrong rule planted must turn its scenario red.
  for (const [name, planted, run] of only.length ? [] : [
    ['finished counts of closed tasks are hidden', { 'lib/inventoryCheckSessions.ts': [["AND s.status='closed' AND NOT (${waiting})`", "AND s.status='closed' AND NOT (${waiting}) AND json_extract(s.scope_json,'$.task') IS NULL`"]] }, countsOfClosedTasks],
  ]) {
    edits = planted; world() // an anchor that no longer matches throws here: a broken mutant is an error, never a catch
    let red = false
    try { await run() } catch { red = true }
    if (red) console.log(`PASS mutant "${name}"`); else { failures.push(name); console.log(`FAIL mutant "${name}" survived`) }
  }
  if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1) }
  console.log('OK')
}
main().catch((error) => { console.error(error); process.exit(1) })
