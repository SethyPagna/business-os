'use strict'
// Count tasks, the Set after an approval (contract section 11): the details read answers SET UNITS, and a request built from a unit by the stated rule is accepted by the REAL POST /api/inventory/adjust handler.
// World: harness/count-tasks-world.cjs (real routes, real migrations, in-memory SQLite). Then every named mutant is planted and must be killed by the scenario that targets it.
//
// Run: node scripts/test-inventory-check-task-set-units-native.cjs
const explained = require('./harness/explained-counts.cjs')
const assert = require('node:assert/strict')
const { buildWorld, COUNTER } = require('./harness/count-tasks-world.cjs')
const { person } = require('./harness/inv-app.cjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const failures = []
async function check(name, run) { try { await run(); console.log(`PASS ${name}`) } catch (error) { failures.push(name); console.log(`FAIL ${name}\n     ${String(error && error.stack || error).split('\n').slice(0, 6).join('\n     ')}`) } }

const ic = (w, who, method, url, body) => w.call(who, method, `/api/inventory-checks${url}`, body)
const BRANCH = 1
/** The request body the screen builds from one unit (section 11): the rule, written once. */
const bodyOf = (w, unit, branchId) => ({ type: 'set', setScope: unit.scope, productId: unit.product_id, branchId, batchId: unit.batch_id, quantity: unit.counted,
  ...(unit.scope === 'lot' ? { expectedLotQuantity: unit.stock_now } : { expectedBranchQuantity: unit.stock_now }), reason: 'Count approved', stock_reason: 'Correction', client_request_id: w.rid('inventory_set') })
const stockOf = (w) => ({ branch: w.rows('SELECT product_id,branch_id,quantity FROM branch_stock ORDER BY product_id,branch_id'), lots: w.rows('SELECT batch_id,branch_id,quantity FROM branch_batch_stock ORDER BY batch_id,branch_id') })
const lotQty = (w, batch) => w.row('SELECT quantity FROM branch_batch_stock WHERE batch_id=? AND branch_id=?', batch, BRANCH).quantity
const branchQty = (w, product) => w.row('SELECT quantity FROM branch_stock WHERE product_id=? AND branch_id=?', product, BRANCH).quantity
const movedStock = (w, product, batch, by) => w.stockWrite(() => {
  w.raw.prepare('UPDATE branch_batch_stock SET quantity=quantity+? WHERE batch_id=? AND branch_id=?').run([by, batch, BRANCH])
  w.raw.prepare('UPDATE branch_stock SET quantity=quantity+? WHERE product_id=? AND branch_id=?').run([by, product, BRANCH])
})

/** A task over a dated count (130, two received dates), a plain total on a product with lots (131), a product with no lot (100), and two products whose stock moves (132 before the read, 133 after it), approved. */
async function approvedTask(w) {
  const products = [100, 130, 131, 132, 133]
  const made = await ic(w, 'admin', 'POST', '/tasks', { branchId: BRANCH, requestId: w.rid('iss'), productIds: products }); assert.equal(made.status, 201, JSON.stringify(made.json))
  const task = made.json.item.id; await sleep(4)
  assert.equal((await ic(w, 'emp1', 'POST', `/tasks/${task}/pickup`, { requestId: w.rid('pick') })).status, 201)
  const counted = await ic(w, 'emp1', 'POST', '/submissions', explained({ branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [
    { productId: 100, countedQuantity: 6, seenQuantity: 10 },
    { productId: 130, lots: [{ batchId: 1301, scope: 'lot', counted: 2, seen: 3 }, { batchId: 1302, scope: 'lot', counted: 9, seen: 7 }] },
    { productId: 131, countedQuantity: 8, seenQuantity: 10 },
    { productId: 132, countedQuantity: 7, seenQuantity: 10 },
    { productId: 133, countedQuantity: 12, seenQuantity: 10 }] }))
  assert.equal(counted.status, 201, JSON.stringify(counted.json)); assert.equal(counted.json.task.waiting, true)
  return task
}
const world = (edits) => { const w = buildWorld(edits); w.app.setSwitch('ic_fix_stock', 'off'); return w }
const approve = (w, task, who = 'admin') => ic(w, who, 'POST', `/tasks/${task}/approve`, { requestId: w.rid('apr') })
const post = (w, body) => w.call('admin', 'POST', '/api/inventory/adjust', body)

async function setUnits(w) {
  const task = await approvedTask(w)
  const before = stockOf(w)
  assert.equal((await approve(w, task)).status, 200)
  assert.deepEqual(stockOf(w), before, 'approving a task changes no stock')
  await sleep(4)
  movedStock(w, 132, 1322, 1)
  const read = (await ic(w, 'admin', 'GET', `/tasks/${task}`)).json
  assert.equal(read.task.branch_id, BRANCH)
  const units = read.stock_differences
  // What the counter said goes with the line: a reason and a note below stock, a note alone above it (harness/explained-counts.cjs).
  const above = { note: 'Counted twice' }, below = { stock_reason: 'Correction', note: 'Count differs from stock' }
  const strip = ({ spread: _spread, ...u }) => ({ ...u, counted_at: typeof u.counted_at })
  assert.deepEqual(units.map(strip), [
    { ...below, product_id: 100, name: 'Item 100', scope: 'branch', batch_id: null, received_at: null, counted: 6, stock_now: 10, seen: 10, counted_at: 'string', moved_since_count: false },
    { ...above, product_id: 130, name: 'Lotted 130', scope: 'lot', batch_id: 1301, received_at: '2026-09-02', counted: 2, stock_now: 3, branch_now: 10, seen: 3, counted_at: 'string', moved_since_count: false },
    { ...above, product_id: 130, name: 'Lotted 130', scope: 'lot', batch_id: 1302, received_at: '2026-09-09', counted: 9, stock_now: 7, branch_now: 10, seen: 7, counted_at: 'string', moved_since_count: false },
    { ...below, product_id: 131, name: 'Lotted 131', scope: 'branch', batch_id: units[3].batch_id, received_at: '2026-09-02', counted: 8, stock_now: 10, seen: 10, counted_at: 'string', moved_since_count: false },
    { ...below, product_id: 132, name: 'Lotted 132', scope: 'branch', batch_id: units[4].batch_id, received_at: units[4].received_at, counted: 7, stock_now: 11, seen: 10, counted_at: 'string', moved_since_count: true },
    { ...above, product_id: 133, name: 'Lotted 133', scope: 'branch', batch_id: units[5].batch_id, received_at: units[5].received_at, counted: 12, stock_now: 10, seen: 10, counted_at: 'string', moved_since_count: false },
  ], 'one unit per received-date line, one total unit per plain count, the lot of a total the approval plan chooses')
  assert.ok([1311, 1312].includes(units[3].batch_id), 'a branch total lands on a lot of the product')
  assert.equal(units[3].batch_id, 1311, 'a total lands on the oldest lot holding stock first, as the till takes (owner A203)')

  // (a) a count typed per received date: each unit sets its own lot to the counted figure
  for (const unit of units.filter((u) => u.product_id === 130)) {
    const answered = await post(w, bodyOf(w, unit, read.task.branch_id)); assert.equal(answered.status, 200, JSON.stringify(answered.json))
    assert.equal(lotQty(w, unit.batch_id), unit.counted, `lot ${unit.batch_id} equals the counted figure`)
  }
  assert.equal(branchQty(w, 130), 11); assert.equal(w.rows("SELECT * FROM inventory_movements WHERE product_id=130 AND branch_id=1 AND movement_type LIKE '%set%' OR (product_id=130 AND branch_id=1 AND created_at>=?)", '2000-01-01').length >= 2, true, 'a movement row per Set')
  // (b) a plain branch-total count: the branch total becomes the counted figure, landing on the chosen lot
  const total = units.find((u) => u.product_id === 131), lotBefore = lotQty(w, total.batch_id)
  const answered = await post(w, bodyOf(w, total, read.task.branch_id)); assert.equal(answered.status, 200, JSON.stringify(answered.json))
  assert.equal(branchQty(w, 131), 8); assert.equal(lotQty(w, total.batch_id), lotBefore - 2, 'the difference landed on the chosen lot')
  assert.equal(w.rows('SELECT * FROM inventory_movements WHERE product_id=131 AND branch_id=1').length >= 1, true, 'a movement row for the total Set')
  // (c) no lot: not settable, and the writer refuses a body without a batch
  const bare = units.find((u) => u.product_id === 100); assert.equal(bare.batch_id, null)
  const refused = await post(w, bodyOf(w, bare, read.task.branch_id)); assert.equal(refused.status, 400); assert.equal(refused.json.code, 'batch_required'); assert.equal(branchQty(w, 100), 10)
  // (d) moved before the read: the unit says so (the screen sends nothing). Moved AFTER the read: the body built from it is refused by the writer, nothing written.
  assert.equal(units.find((u) => u.product_id === 132).moved_since_count, true)
  const late = units.find((u) => u.product_id === 133); const body = bodyOf(w, late, read.task.branch_id)
  movedStock(w, 133, late.batch_id, -1)
  const stale = await post(w, body); assert.equal(stale.status, 409); assert.equal(stale.json.code, 'stock_conflict'); assert.equal(branchQty(w, 133), 9, 'a stale figure writes nothing')
}

async function plainShapes(w) {
  const made = await ic(w, 'admin', 'POST', '/tasks', { branchId: BRANCH, requestId: w.rid('iss'), productIds: [100, 130] }); const task = made.json.item.id; await sleep(4)
  assert.equal((await ic(w, 'emp1', 'POST', `/tasks/${task}/pickup`, { requestId: w.rid('pick') })).status, 201)
  assert.equal((await ic(w, 'emp1', 'POST', '/submissions', explained({ branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [
    { productId: 100, countedQuantity: 10, seenQuantity: 10 }, { productId: 130, lots: [{ batchId: 1301, scope: 'lot', counted: 3, seen: 3 }, { batchId: 1302, scope: 'lot', counted: 6, seen: 7 }] }] }))).status, 201)
  const units = (await ic(w, 'admin', 'GET', `/tasks/${task}`)).json.stock_differences
  assert.deepEqual(units.map((u) => [u.product_id, u.batch_id, u.counted, u.stock_now]), [[130, 1302, 6, 7]], 'a unit is listed only when counted differs from stock now (a lot that matches, and a product that matches, are not)')
  const blind = w.app.users.blind = person(73, 'employee', { inventory_checks: true, inventory_checks_check: true })
  assert.ok(blind); assert.equal((await ic(w, 'blind', 'GET', `/tasks/${task}`)).json.stock_differences, null, 'a viewer without stock sight gets no units')
}

/** Runs `interleave` once, just before the next atomic batch of the request in flight (after the route's own reads, before its write): a race, made on the real routes. */
const raceBeforeNextBatch = (w, interleave) => {
  const db = w.app.env.DB, original = db.batchOnce
  db.batchOnce = async function (...args) { db.batchOnce = original; await interleave(); return original.apply(db, args) }
}
const waitingOf = (w, task) => w.row('SELECT approval_state,status FROM inventory_check_sessions WHERE id=?', task)
const eventCodes = (w, task) => w.rows('SELECT action FROM inventory_check_events WHERE session_id=? ORDER BY id', task).map((r) => r.action)

/** M1: the completeness guard INSIDE the approve write answers 409 inventory_check_task_incomplete (not 503), writes nothing, and (unlike the pre-read) does not return the task to open. */
async function approveRace(w) {
  const made = await ic(w, 'admin', 'POST', '/tasks', { branchId: BRANCH, requestId: w.rid('iss'), productIds: [100, 101] }); const task = made.json.item.id; await sleep(4)
  assert.equal((await ic(w, 'emp1', 'POST', `/tasks/${task}/pickup`, { requestId: w.rid('pick') })).status, 201)
  assert.equal((await ic(w, 'emp1', 'POST', '/submissions', explained({ branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [{ productId: 100, countedQuantity: 10, seenQuantity: 10 }, { productId: 101, countedQuantity: 10, seenQuantity: 10 }] }))).status, 201)
  assert.equal(waitingOf(w, task).approval_state, 'waiting')
  const events = eventCodes(w, task)
  raceBeforeNextBatch(w, async () => { w.raw.prepare("UPDATE inventory_check_items SET updated_at='2000-01-01 00:00:00' WHERE product_id=101 AND state='done'").run([]) })
  const raced = await approve(w, task)
  assert.equal(raced.status, 409, JSON.stringify(raced.json)); assert.equal(raced.json.code, 'inventory_check_task_incomplete')
  assert.equal(waitingOf(w, task).approval_state, 'waiting'); assert.equal(waitingOf(w, task).status, 'open', 'the in-write refusal writes nothing')
  assert.deepEqual(eventCodes(w, task), events, 'and records no event')
}

/** M2: a hand close by someone who may not approve, racing the count that completes the task, is refused inside the write. */
async function closeRace(w) {
  const grant = { ...COUNTER, inventory_check_issue: true }, u = w.app.users.emp2 // an issuer who may not approve: the user object (what the route reads) and the rows (what the writers re-read)
  u.permissions = JSON.stringify(grant); u.role_permissions = JSON.stringify(grant)
  w.raw.prepare('UPDATE roles SET permissions=? WHERE id=?').run([JSON.stringify(grant), u.id]); w.raw.prepare('UPDATE users SET permissions=? WHERE id=?').run([JSON.stringify(grant), u.id])
  const made = await ic(w, 'emp2', 'POST', '/tasks', { branchId: BRANCH, requestId: w.rid('iss'), productIds: [100, 101] }); const task = made.json.item.id; await sleep(4)
  assert.equal((await ic(w, 'emp1', 'POST', `/tasks/${task}/pickup`, { requestId: w.rid('pick') })).status, 201)
  assert.equal((await ic(w, 'emp1', 'POST', '/submissions', explained({ branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [{ productId: 100, countedQuantity: 10, seenQuantity: 10 }] }))).status, 201)
  assert.equal(waitingOf(w, task).approval_state, null)
  const revision = w.row('SELECT revision FROM inventory_check_sessions WHERE id=?', task).revision
  // The last product left to count is deactivated at that moment: the task becomes complete (waiting, derived) without any write to the task row, so the revision guard cannot see it.
  raceBeforeNextBatch(w, async () => { w.stockWrite(() => { w.raw.prepare('UPDATE branch_stock SET quantity=0 WHERE product_id=101').run([]); w.raw.prepare('UPDATE products SET stock_quantity=0 WHERE id=101').run([]); w.raw.prepare('UPDATE products SET is_active=0 WHERE id=101').run([]) }) })
  const closed = await ic(w, 'emp2', 'PATCH', `/sessions/${task}`, { expectedRevision: revision, requestId: w.rid('close'), action: 'close' })
  assert.equal(closed.status, 409, JSON.stringify(closed.json)); assert.equal(closed.json.code, 'inventory_check_task_waiting')
  assert.equal(waitingOf(w, task).status, 'open', 'the task was not closed by hand')
}

/** N3: an approver who counted the task (barred by the own-count rule while another approver exists) racing the last count is refused inside the write too; an approver who did not count it is not. */
async function closeRaceOwnCount(w, counted = true) {
  const grant = { ...COUNTER, inventory_check_issue: true, inventory_check_approve: true }, u = w.app.users.emp2
  u.permissions = JSON.stringify(grant); u.role_permissions = JSON.stringify(grant)
  w.raw.prepare('UPDATE roles SET permissions=? WHERE id=?').run([JSON.stringify(grant), u.id]); w.raw.prepare('UPDATE users SET permissions=? WHERE id=?').run([JSON.stringify(grant), u.id])
  const made = await ic(w, 'emp2', 'POST', '/tasks', { branchId: BRANCH, requestId: w.rid('iss'), productIds: [100, 101] }); const task = made.json.item.id; await sleep(4)
  const counter = counted ? 'emp2' : 'emp1'
  assert.equal((await ic(w, counter, 'POST', `/tasks/${task}/pickup`, { requestId: w.rid('pick') })).status, 201)
  assert.equal((await ic(w, counter, 'POST', '/submissions', explained({ branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [{ productId: 100, countedQuantity: 10, seenQuantity: 10 }] }))).status, 201)
  assert.equal(waitingOf(w, task).approval_state, null)
  const revision = w.row('SELECT revision FROM inventory_check_sessions WHERE id=?', task).revision
  raceBeforeNextBatch(w, async () => { w.stockWrite(() => { w.raw.prepare('UPDATE branch_stock SET quantity=0 WHERE product_id=101').run([]); w.raw.prepare('UPDATE products SET stock_quantity=0 WHERE id=101').run([]); w.raw.prepare('UPDATE products SET is_active=0 WHERE id=101').run([]) }) })
  const closed = await ic(w, 'emp2', 'PATCH', `/sessions/${task}`, { expectedRevision: revision, requestId: w.rid('close'), action: 'close' })
  if (counted) {
    assert.equal(closed.status, 409, JSON.stringify(closed.json)); assert.equal(closed.json.code, 'inventory_check_task_waiting')
    assert.equal(waitingOf(w, task).status, 'open', 'the task was not closed by hand')
  } else {
    assert.equal(closed.status, 200, JSON.stringify(closed.json)); assert.equal(waitingOf(w, task).status, 'closed', 'an approver who did not count it closes it as before')
  }
}
const closeRaceOtherCounter = (w) => closeRaceOwnCount(w, false)

const MUTANTS = [
  ['the own-count condition is dropped from the in-write hand-close guard', 'lib/inventoryCheckSessions.ts', 'OR NOT EXISTS(SELECT 1 FROM inventory_check_sessions t WHERE t.id=@id AND ${taskCountedByActorSql(\'t\')})', 'OR 1', ['closeRaceOwnCount']],
  ['the own-count condition refuses every approver', 'lib/inventoryCheckSessions.ts', 'OR NOT EXISTS(SELECT 1 FROM inventory_check_sessions t WHERE t.id=@id AND ${taskCountedByActorSql(\'t\')})', 'OR 0', ['closeRaceOtherCounter']],
  ['the in-write completeness code is not mapped', 'lib/inventoryCheckSessions.ts', "if (text.includes('inventory_check_task_incomplete')) fail(409, 'inventory_check_task_incomplete')", '', ['approveRace']],
  ['the in-write hand-close guard is missing', 'lib/inventoryCheckSessions.ts', 'const notWaiting = taskClose && !waitingClose', 'const notWaiting = false', ['closeRace']],
  ['a lot unit carries no batch', 'lib/inventoryCheckTasks.ts', "unit('lot', Number(line.batch_id),", "unit('lot', null,", ['setUnits']],
  ['a lot unit compares the branch total', 'lib/inventoryCheckTasks.ts', 'Number(line.counted), Number(line.lot_quantity)', 'Number(line.counted), Number(row.stock_now)', ['setUnits']],
  ['a total unit ignores the shared lot choice', 'lib/inventoryCheckTasks.ts', "landing.get(own.product_id)?.batch_id ?? null, landing.get(own.product_id)?.received_at ?? null", 'null, null', ['setUnits']],
  ['a count of part of a product is settable', 'lib/inventoryCheckTasks.ts', 'units.push(...(partOnly ?', 'units.push(...(false ?', ['datesNotBranch', 'singleCountPartOfProduct']],
  ['the dates are not guarded inside the batch', 'lib/stockLotAdjustment.ts', "abs(s.quantity-json_extract(j.value,'$.lot'))<=0.000000001)=@count`, guardParams)", "1)=@count`, guardParams)", ['datesSwapped']],
  ['the branch is not guarded inside the batch', 'lib/stockLotAdjustment.ts', "-@branchQty)<=0.000000001\n      AND EXISTS(SELECT 1 FROM branch_stock WHERE product_id=@product AND branch_id=@branch)=@branchExists`, guardParams)", ">=0 OR @branchQty<0`, guardParams)", ['datesBranchMoved']],
  ['the branch figure shown is not compared', 'lib/stockLotAdjustment.ts', 'if (moved(request.expectedBranchQuantity, branchQuantity) || request.lots', 'if (request.lots', ['datesBranchMoved']],
  ['a date with nothing at the branch is accepted', 'lib/stockLotAdjustment.ts', 'if (request.lots.some(line => !read.has(line.batchId)))', 'if (false)', ['datesRefusedShapes']],
  ['an Undo restores only one of the dates', 'lib/stockLotAdjustment.ts', "ORDER BY rowid').all<OperationRow>", "ORDER BY rowid LIMIT 1').all<OperationRow>", ['datesSet']],
  ['one moved date leaves the other dates settable', 'lib/inventoryCheckTasks.ts', 'made.some((line) => line.moved_since_count) || ', '', ['datesOneMoved']],
  ['every unit is listed, differing or not', 'routes/inventoryChecks.ts', 'stock_differences: seeStock ? differences.filter((unit) => unit.differs).map(', 'stock_differences: seeStock ? differences.map(', ['plainShapes']],
]
/** A count stored by date before the refusal existed: the dates it shows are not the whole product, so no unit of it can be set; the control product still can. */
async function datesNotBranch(w) {
  const made = await ic(w, 'admin', 'POST', '/tasks', { branchId: BRANCH, requestId: w.rid('iss'), productIds: [130, 131] }); const task = made.json.item.id; await sleep(4)
  assert.equal((await ic(w, 'emp1', 'POST', `/tasks/${task}/pickup`, { requestId: w.rid('pick') })).status, 201)
  assert.equal((await ic(w, 'emp1', 'POST', '/submissions', explained({ branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [
    { productId: 130, lots: [{ batchId: 1301, scope: 'lot', counted: 2, seen: 3 }, { batchId: 1302, scope: 'lot', counted: 7, seen: 7 }] },
    { productId: 131, lots: [{ batchId: 1311, scope: 'lot', counted: lotQty(w, 1311) - 1, seen: lotQty(w, 1311) }, { batchId: 1312, scope: 'lot', counted: lotQty(w, 1312), seen: lotQty(w, 1312) }] }] }))).status, 201)
  w.stockWrite(() => { w.raw.prepare('UPDATE branch_stock SET quantity=quantity+10 WHERE product_id=130 AND branch_id=?').run([BRANCH]) }) // 10 units on no date, no movement
  assert.equal((await approve(w, task)).status, 200)
  const units = (await ic(w, 'admin', 'GET', `/tasks/${task}`)).json.stock_differences
  assert.deepEqual(units.map((u) => [u.product_id, u.batch_id, u.moved_since_count]), [[130, 1301, true], [131, 1311, false]], 'the dates of 130 are 10 of 20 units, those of 131 are the whole of it')
}

/** A single count (no task), 15 typed on a date holding 6 while the branch then holds 16: no unit of it can be set, so the branch cannot become 25. */
async function singleCountPartOfProduct(w) {
  w.stockWrite(() => {
    w.raw.prepare('UPDATE branch_batch_stock SET quantity=CASE batch_id WHEN 1301 THEN 6 ELSE 0 END WHERE batch_id IN (1301,1302) AND branch_id=?').run([BRANCH])
    w.raw.prepare('UPDATE branch_stock SET quantity=6 WHERE product_id=130 AND branch_id=?').run([BRANCH])
  })
  const counted = await ic(w, 'emp1', 'POST', '/submissions', explained({ branchId: BRANCH, requestId: w.rid('sub'), lines: [{ productId: 130, lots: [{ batchId: 1301, scope: 'lot', counted: 15, seen: 6 }] }] }))
  assert.equal(counted.status, 201, JSON.stringify(counted.json))
  w.stockWrite(() => { w.raw.prepare('UPDATE branch_stock SET quantity=16 WHERE product_id=130 AND branch_id=?').run([BRANCH]) })
  const id = counted.json.item.id
  assert.equal((await ic(w, 'admin', 'POST', `/sessions/${id}/approve`, { requestId: w.rid('apr') })).status, 200)
  const { units } = (await ic(w, 'admin', 'GET', `/sessions/${id}/units`)).json
  assert.deepEqual(units.map((u) => [u.batch_id, u.counted, u.stock_now, u.moved_since_count]), [[1301, 15, 6, true]])
}

/** 16 in the branch with 10 on dates: the count is taken as one total, and setting it leaves the branch at what was counted. */
async function countedTotalIsSet(w) {
  w.stockWrite(() => { w.raw.prepare('UPDATE branch_stock SET quantity=16 WHERE product_id=130 AND branch_id=?').run([BRANCH]) })
  const made = await ic(w, 'admin', 'POST', '/tasks', { branchId: BRANCH, requestId: w.rid('iss'), productIds: [130] }); const task = made.json.item.id; await sleep(4)
  assert.equal((await ic(w, 'emp1', 'POST', `/tasks/${task}/pickup`, { requestId: w.rid('pick') })).status, 201)
  const byDate = await ic(w, 'emp1', 'POST', '/submissions', explained({ branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [{ productId: 130, lots: [{ batchId: 1301, scope: 'lot', counted: 15, seen: 3 }, { batchId: 1302, scope: 'lot', counted: 7, seen: 7 }] }] }))
  assert.equal(byDate.status, 409, JSON.stringify(byDate.json)); assert.equal(byDate.json.code, 'inventory_check_total_only'); assert.deepEqual(byDate.json.productIds, [130])
  assert.equal((await ic(w, 'emp1', 'POST', '/submissions', explained({ branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [{ productId: 130, countedQuantity: 15, seenQuantity: 16 }] }))).status, 201)
  assert.equal((await approve(w, task)).status, 200)
  const [unit] = (await ic(w, 'admin', 'GET', `/tasks/${task}`)).json.stock_differences
  const answered = await post(w, bodyOf(w, unit, BRANCH)); assert.equal(answered.status, 200, JSON.stringify(answered.json))
  assert.equal(branchQty(w, 130), 15)
}

// ALL DATES OF ONE PRODUCT IN ONE WRITE. Product 130: date A = 1301, date B = 1302; A holds 6, B 10, the branch 16.
const holdsOnDates = (w, a, b, branch) => w.stockWrite(() => {
  for (const [batch, quantity] of [[1301, a], [1302, b]]) w.raw.prepare('UPDATE branch_batch_stock SET quantity=? WHERE batch_id=? AND branch_id=?').run([quantity, batch, BRANCH])
  w.raw.prepare('UPDATE products SET stock_quantity=stock_quantity+?-(SELECT quantity FROM branch_stock WHERE product_id=130 AND branch_id=?) WHERE id=130').run([branch, BRANCH])
  w.raw.prepare('UPDATE branch_stock SET quantity=? WHERE product_id=130 AND branch_id=?').run([branch, BRANCH])
})
const addDate = (w, batch, product, branch, quantity) => w.stockWrite(() => {
  w.raw.prepare("INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,batch_number,unit_cost_usd,is_active) VALUES(?,?,?,?,'2026-09-20',?,3,1)").run([batch, product, `K${batch}`, `K${batch}`, batch])
  w.raw.prepare('INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(?,?,?)').run([batch, branch, quantity])
})
/** Counted `a` on date A and `b` on date B (shown 6 and 10), approved, read: the body the screen sends for the product. */
async function countedTwoDates(w, { a = 15, b = 0, branch = 16 } = {}) {
  holdsOnDates(w, 6, 10, branch)
  const made = await ic(w, 'admin', 'POST', '/tasks', { branchId: BRANCH, requestId: w.rid('iss'), productIds: [130] }); const task = made.json.item.id; await sleep(4)
  assert.equal((await ic(w, 'emp1', 'POST', `/tasks/${task}/pickup`, { requestId: w.rid('pick') })).status, 201)
  const counted = await ic(w, 'emp1', 'POST', '/submissions', explained({ branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [{ productId: 130, lots: [{ batchId: 1301, scope: 'lot', counted: a, seen: 6 }, { batchId: 1302, scope: 'lot', counted: b, seen: 10 }] }] }))
  assert.equal(counted.status, 201, JSON.stringify(counted.json))
  assert.equal((await approve(w, task)).status, 200)
  await sleep(4)
  const units = (await ic(w, 'admin', 'GET', `/tasks/${task}`)).json.stock_differences
  return { task, units, body: { type: 'set', setScope: 'lot', productId: 130, branchId: BRANCH, lots: units.map((u) => ({ batchId: u.batch_id, quantity: u.counted, expectedLotQuantity: u.stock_now })),
    expectedBranchQuantity: units[0].branch_now, reason: 'Count approved', stock_reason: 'Correction', client_request_id: w.rid('inventory_set') } }
}
const written = (w) => ({ ...stockOf(w), product: w.row('SELECT stock_quantity FROM products WHERE id=130').stock_quantity, movements: w.row('SELECT COUNT(*) AS n FROM inventory_movements WHERE product_id=130').n,
  operations: w.row('SELECT COUNT(*) AS n FROM stock_lot_adjustment_operations').n, history: w.row("SELECT COUNT(*) AS n FROM action_history WHERE entity='stock_quantity_set'").n })
const held = (w) => [lotQty(w, 1301), lotQty(w, 1302), branchQty(w, 130)]
const history = (w, id, direction) => w.call('admin', 'POST', `/api/action-history/${id}/${direction}`, {})

/** A sale from one date after the figures were read: nothing at all is written and the answer is "stock changed", naming the product. */
async function datesStale(w) {
  const { body } = await countedTwoDates(w)
  movedStock(w, 130, 1302, -1)
  const before = written(w)
  const refused = await post(w, body)
  assert.equal(refused.status, 409, JSON.stringify(refused.json)); assert.equal(refused.json.code, 'stock_conflict'); assert.equal(refused.json.productName, 'Lotted 130')
  assert.deepEqual(held(w), [6, 9, 15]); assert.deepEqual(written(w), before, 'no stock, movement, operation or history row')
}
/** The same sale landing between the writer's read and its batch: the guards inside the batch refuse the whole write. */
async function datesRaced(w) {
  const { body } = await countedTwoDates(w)
  raceBeforeNextBatch(w, async () => movedStock(w, 130, 1302, -1))
  const refused = await post(w, body)
  assert.equal(refused.status, 409, JSON.stringify(refused.json)); assert.equal(refused.json.code, 'stock_conflict'); assert.equal(refused.json.productName, 'Lotted 130')
  assert.deepEqual(held(w), [6, 9, 15]); assert.equal(written(w).movements, 0); assert.equal(written(w).operations, 0)
}
/** A unit moved from one date to the other between the read and the batch: the branch is unchanged, so only the dates' own guard can see it. */
async function datesSwapped(w) {
  const { body } = await countedTwoDates(w)
  raceBeforeNextBatch(w, async () => w.stockWrite(() => { for (const [batch, by] of [[1301, 1], [1302, -1]]) w.raw.prepare('UPDATE branch_batch_stock SET quantity=quantity+? WHERE batch_id=? AND branch_id=?').run([by, batch, BRANCH]) }))
  const refused = await post(w, body)
  assert.equal(refused.status, 409, JSON.stringify(refused.json)); assert.deepEqual(held(w), [7, 9, 16]); assert.equal(written(w).operations, 0)
}
/** The dates are as shown but the branch is not (stock arrived on no date): refused; and the same when that lands between the read and the batch. */
async function datesBranchMoved(w) {
  const branchOnly = () => w.stockWrite(() => { w.raw.prepare('UPDATE branch_stock SET quantity=quantity+1 WHERE product_id=130 AND branch_id=?').run([BRANCH]) })
  const { body } = await countedTwoDates(w)
  raceBeforeNextBatch(w, async () => branchOnly())
  const raced = await post(w, body)
  assert.equal(raced.status, 409, JSON.stringify(raced.json)); assert.equal(raced.json.code, 'stock_conflict'); assert.deepEqual(held(w), [6, 10, 17])
  const stale = await post(w, { ...body, client_request_id: w.rid('inventory_set') })
  assert.equal(stale.status, 409); assert.equal(stale.json.code, 'stock_conflict'); assert.deepEqual(held(w), [6, 10, 17]); assert.equal(written(w).operations, 0)
}
/** A unit moved from date B to a third date after the count: date A did not move itself, but no date of the product can be Set from this count. */
async function datesOneMoved(w) {
  holdsOnDates(w, 6, 10, 21); addDate(w, 1303, 130, BRANCH, 5)
  const made = await ic(w, 'admin', 'POST', '/tasks', { branchId: BRANCH, requestId: w.rid('iss'), productIds: [130] }); const task = made.json.item.id; await sleep(4)
  assert.equal((await ic(w, 'emp1', 'POST', `/tasks/${task}/pickup`, { requestId: w.rid('pick') })).status, 201)
  const counted = await ic(w, 'emp1', 'POST', '/submissions', explained({ branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [{ productId: 130, lots: [{ batchId: 1301, scope: 'lot', counted: 15, seen: 6 }, { batchId: 1302, scope: 'lot', counted: 0, seen: 10 }, { batchId: 1303, scope: 'lot', counted: 5, seen: 5 }] }] }))
  assert.equal(counted.status, 201, JSON.stringify(counted.json))
  assert.equal((await approve(w, task)).status, 200)
  w.stockWrite(() => { for (const [batch, by] of [[1302, -1], [1303, 1]]) w.raw.prepare('UPDATE branch_batch_stock SET quantity=quantity+? WHERE batch_id=? AND branch_id=?').run([by, batch, BRANCH]) })
  const units = (await ic(w, 'admin', 'GET', `/tasks/${task}`)).json.stock_differences
  assert.deepEqual(units.map((u) => [u.batch_id, u.moved_since_count]), [[1301, true], [1302, true], [1303, true]])
}
/** Every guard passes: both dates and the branch are written at once, one movement each; one Undo restores all, one Redo sets all. */
async function datesSet(w) {
  const { body, units } = await countedTwoDates(w)
  assert.deepEqual(units.map((u) => u.branch_now), [16, 16])
  const answered = await post(w, body); assert.equal(answered.status, 200, JSON.stringify(answered.json))
  assert.deepEqual(held(w), [15, 0, 15]); assert.equal(written(w).product, 25)
  assert.deepEqual(w.rows('SELECT batch_id,movement_type,quantity FROM inventory_movements WHERE product_id=130 ORDER BY batch_id').map((r) => ({ ...r })), [{ batch_id: 1301, movement_type: 'adjustment', quantity: 9 }, { batch_id: 1302, movement_type: 'remove', quantity: 10 }])
  assert.equal(written(w).history, 1, 'one Undo for the product')
  assert.equal(answered.json.issue_closed, true, 'the difference it fixes is closed in the same write')
  const id = answered.json.action_history_id
  const movement = w.row('SELECT id FROM inventory_movements WHERE product_id=130 AND batch_id=1302').id
  const preview = (await w.call('admin', 'GET', `/api/action-history/movements/${movement}/revert-preview`)).json
  assert.equal(preview.revert.lineCount, 2, JSON.stringify(preview)); assert.equal(preview.effect, null, 'no one-date effect is shown for a write of two dates')
  await sleep(4)
  const undone = await history(w, id, 'undo'); assert.equal(undone.status, 200, JSON.stringify(undone.json))
  assert.deepEqual(held(w), [6, 10, 16]); assert.equal(written(w).product, 26); assert.equal(written(w).movements, 4)
  await sleep(4)
  const redone = await history(w, id, 'redo'); assert.equal(redone.status, 200, JSON.stringify(redone.json))
  assert.deepEqual(held(w), [15, 0, 15]); assert.equal(written(w).movements, 6)
  await sleep(4)
  assert.equal((await history(w, id, 'undo')).status, 200); assert.deepEqual(held(w), [6, 10, 16]); assert.equal(written(w).movements, 8)
}
/** One date can no longer give back what the Set added: the Undo is refused whole, the other date stays as it is. Also when the sale lands between the Undo's read and its write. */
async function undoRefusedWhole(w) {
  const { body } = await countedTwoDates(w)
  const id = (await post(w, body)).json.action_history_id
  await sleep(4)
  const db = w.app.env.DB, batch = db.batch // an Undo writes through db.batch
  db.batch = async function (list) { if (list.some((s) => /stock_lot_adjustment_operations/.test(s.sql))) { db.batch = batch; movedStock(w, 130, 1301, -7) } return batch.call(db, list) }
  const raced = await history(w, id, 'undo'); assert.equal(raced.status, 409, JSON.stringify(raced.json))
  assert.deepEqual(held(w), [8, 0, 8]); assert.equal(written(w).movements, 2)
  const refused = await history(w, id, 'undo'); assert.equal(refused.status, 409, JSON.stringify(refused.json))
  assert.deepEqual(held(w), [8, 0, 8]); assert.equal(written(w).movements, 2)
}
/** Stock on a date the request does not name stays: the branch is the counted dates plus it. */
async function datesKeepTheRest(w) {
  holdsOnDates(w, 6, 10, 21); addDate(w, 1303, 130, BRANCH, 5)
  const answered = await post(w, { type: 'set', setScope: 'lot', productId: 130, branchId: BRANCH, lots: [{ batchId: 1301, quantity: 15, expectedLotQuantity: 6 }, { batchId: 1302, quantity: 0, expectedLotQuantity: 10 }],
    expectedBranchQuantity: 21, reason: 'Count approved', stock_reason: 'Correction', client_request_id: w.rid('inventory_set') })
  assert.equal(answered.status, 200, JSON.stringify(answered.json))
  assert.deepEqual(held(w), [15, 0, 20]); assert.equal(branchQty(w, 130), 15 + 0 + lotQty(w, 1303))
}
/** 0.1 + 0.2 on two dates: the branch is left at what was typed, with no refusal over binary dust. */
async function datesDecimals(w) {
  holdsOnDates(w, 0.3, 0.3, 0.6)
  const answered = await post(w, { type: 'set', setScope: 'lot', productId: 130, branchId: BRANCH, lots: [{ batchId: 1301, quantity: 0.1, expectedLotQuantity: 0.3 }, { batchId: 1302, quantity: 0.2, expectedLotQuantity: 0.3 }],
    expectedBranchQuantity: 0.6, reason: 'Count approved', stock_reason: 'Correction', client_request_id: w.rid('inventory_set') })
  assert.equal(answered.status, 200, JSON.stringify(answered.json))
  assert.deepEqual(held(w), [0.1, 0.2, 0.3])
}
/** The same request twice, and five at once: written once. Same id with other figures: refused. */
async function datesOnce(w) {
  const { body } = await countedTwoDates(w)
  const five = await Promise.all([0, 1, 2, 3, 4].map(() => post(w, body)))
  assert.equal(five.filter((r) => r.status === 200).length >= 1, true, JSON.stringify(five.map((r) => r.json)))
  assert.ok(five.every((r) => r.status === 200 || r.json.code === 'stock_request_in_flight'), JSON.stringify(five.map((r) => r.json)))
  assert.deepEqual(held(w), [15, 0, 15]); assert.equal(written(w).movements, 2); assert.equal(written(w).operations, 2); assert.equal(written(w).history, 1)
  const again = await post(w, body); assert.equal(again.status, 200); assert.equal(again.json.replayed, true); assert.deepEqual(held(w), [15, 0, 15]); assert.equal(written(w).movements, 2)
  const other = await post(w, { ...body, lots: [body.lots[0], { ...body.lots[1], quantity: 1 }] })
  assert.equal(other.status, 409); assert.equal(other.json.code, 'idempotency_conflict'); assert.deepEqual(held(w), [15, 0, 15])
}
/** More dates than the plan allows, a date of another product, and a date with nothing recorded at this branch: refused, nothing written. */
async function datesRefusedShapes(w) {
  const { body } = await countedTwoDates(w)
  addDate(w, 1304, 130, 2, 3)
  const before = written(w)
  const refuse = async (lots, status, code, extra = {}) => {
    const answered = await post(w, { ...body, lots, ...extra, client_request_id: w.rid('inventory_set') })
    assert.equal(answered.status, status, JSON.stringify(answered.json)); assert.equal(answered.json.code, code); assert.deepEqual(written(w), before, code)
  }
  const many = (n) => Array.from({ length: n }, (_, i) => ({ batchId: 5000 + i, quantity: 1, expectedLotQuantity: 0 }))
  await refuse(many(101), 400, 'stock_set_too_many_dates')
  w.app.env.PLAN_TIER = 'free'; await refuse(many(51), 400, 'stock_set_too_many_dates'); w.app.env.PLAN_TIER = undefined
  await refuse([body.lots[0], { batchId: 1311, quantity: 0, expectedLotQuantity: 3 }], 409, 'batch_mismatch')
  await refuse([body.lots[0], { batchId: 1304, quantity: 1, expectedLotQuantity: 0 }], 409, 'batch_mismatch')
  await refuse([body.lots[0], body.lots[0]], 400, 'invalid_stock_set')
  await refuse(body.lots, 400, 'invalid_stock_set', { batchId: 1301 })
  await refuse(body.lots, 400, 'invalid_stock_set', { expectedBranchQuantity: undefined })
  await refuse(body.lots, 400, 'invalid_stock_set', { setScope: 'branch' })
}
/** The statements of one write do not grow with the dates, and fit the Free plan's 50 with the receipt's reserve of 16 even where statements are counted. */
async function datesStatements(w) {
  const sizes = []
  for (const extra of [0, 48]) {
    const fresh = world()
    holdsOnDates(fresh, 6, 10, 16 + extra)
    const lots = [{ batchId: 1301, quantity: 15, expectedLotQuantity: 6 }, { batchId: 1302, quantity: 0, expectedLotQuantity: 10 }]
    for (let i = 0; i < extra; i++) { addDate(fresh, 2000 + i, 130, BRANCH, 1); lots.push({ batchId: 2000 + i, quantity: 2, expectedLotQuantity: 1 }) }
    const db = fresh.app.env.DB, original = db.batchOnce
    db.batchOnce = async function (list) { sizes.push(list.length); return original.apply(db, [list]) }
    const answered = await post(fresh, { type: 'set', setScope: 'lot', productId: 130, branchId: BRANCH, lots, expectedBranchQuantity: 16 + extra, reason: 'Count approved', stock_reason: 'Correction', client_request_id: fresh.rid('inventory_set') })
    assert.equal(answered.status, 200, JSON.stringify(answered.json)); assert.equal(branchQty(fresh, 130), 15 + extra * 2)
  }
  console.log(`     statements in the one batch: ${sizes[0]} for 2 dates, ${sizes[1]} for 50 dates`)
  assert.equal(sizes[0], sizes[1]); assert.ok(sizes[0] + 16 < 50, String(sizes[0]))
}

/** The next batch of the grouped writer fails as a lost database answer does: after it committed, or (commit=false) with no way to tell from the error that it did not. */
const loseAnswer = (w, commit = true) => {
  const db = w.app.env.DB, once = db.batchOnce
  db.batchOnce = async function (list) {
    if (!list.some((s) => /stock_lot_adjustment_operations/.test(s.sql))) return once.call(db, list)
    db.batchOnce = once
    if (commit) await once.call(db, list)
    throw new Error('D1_ERROR: Network connection lost.')
  }
}
/** The batch committed and the answer was lost: the writer finds its own operation and answers the true result, never "nothing changed". */
async function datesAnswerLost(w) {
  const { body } = await countedTwoDates(w)
  loseAnswer(w)
  const answered = await post(w, body)
  assert.equal(answered.status, 200, JSON.stringify(answered.json)); assert.equal(answered.json.lines.length, 2); assert.equal(answered.json.issue_closed, true)
  assert.deepEqual(held(w), [15, 0, 15]); assert.equal(written(w).movements, 2)
  const again = await post(w, body); assert.equal(again.status, 200, JSON.stringify(again.json)); assert.deepEqual(again.json.lines, answered.json.lines); assert.equal(written(w).movements, 2)
}
/** No answer and nothing to find: the result is unknown, not "stock changed"; the same request then goes through once. */
async function datesAnswerNever(w) {
  const { body } = await countedTwoDates(w)
  loseAnswer(w, false)
  const unknown = await post(w, body)
  assert.equal(unknown.status, 503, JSON.stringify(unknown.json)); assert.equal(unknown.json.code, 'stock_request_outcome_unknown'); assert.equal(written(w).movements, 0)
  const again = await post(w, body); assert.equal(again.status, 200, JSON.stringify(again.json)); assert.deepEqual(held(w), [15, 0, 15]); assert.equal(written(w).movements, 2)
}
/** Committed, the answer lost, and the look for the own operation fails too: unknown. */
async function datesAnswerUnread(w) {
  const { body } = await countedTwoDates(w)
  loseAnswer(w)
  const db = w.app.env.DB, prepare = db.prepare
  db.prepare = function (sql) { if (/SELECT response_json FROM stock_lot_adjustment_operations WHERE actor_id/.test(sql)) return { get: async () => { throw new Error('D1_ERROR: Network connection lost.') } }; return prepare.call(db, sql) }
  const unknown = await post(w, body)
  assert.equal(unknown.status, 503, JSON.stringify(unknown.json)); assert.equal(unknown.json.code, 'stock_request_outcome_unknown'); assert.equal(written(w).movements, 2)
}
/** A stored 0.1+0.2 is read back through JSON as 0.3: the figure the page shows must still be settable. */
async function datesDust(w) {
  const dust = 0.1 + 0.2
  holdsOnDates(w, dust, 1, dust + 1)
  const answered = await post(w, { type: 'set', setScope: 'lot', productId: 130, branchId: BRANCH, lots: [{ batchId: 1301, quantity: 0, expectedLotQuantity: lotQty(w, 1301) }, { batchId: 1302, quantity: 2, expectedLotQuantity: 1 }],
    expectedBranchQuantity: branchQty(w, 130), reason: 'Count approved', stock_reason: 'Correction', client_request_id: w.rid('inventory_set') })
  assert.equal(answered.status, 200, JSON.stringify(answered.json)); assert.deepEqual(held(w), [0, 2, 2])
}
/** A date that no longer belongs to the product: the Undo says the stock changed, not that a negative number is needed. */
async function undoDateGone(w) {
  const { body } = await countedTwoDates(w)
  const id = (await post(w, body)).json.action_history_id
  await sleep(4)
  w.stockWrite(() => w.raw.prepare('UPDATE product_batches SET variant_product_id=100 WHERE id=1302').run())
  const refused = await history(w, id, 'undo')
  assert.equal(refused.status, 409, JSON.stringify(refused.json)); assert.doesNotMatch(String(refused.json.error), /-\d/); assert.equal(refused.json.code, 'stock_changed'); assert.equal(written(w).movements, 2)
}
/** Undo, Redo and the Revert preview reach the operation rows by id: no statement reads the whole table. */
async function undoSeeks(w) {
  const { body } = await countedTwoDates(w)
  const id = (await post(w, body)).json.action_history_id
  const movement = w.row('SELECT id FROM inventory_movements WHERE product_id=130 AND batch_id=1302').id
  const db = w.app.env.DB, original = { prepare: db.prepare, batch: db.batch }, seen = []
  db.prepare = function (sql) { seen.push(String(sql)); return original.prepare.call(db, sql) }
  db.batch = async function (list) { seen.push(...list.map((s) => s.sql)); return original.batch.call(db, list) }
  await w.call('admin', 'GET', `/api/action-history/movements/${movement}/revert-preview`)
  for (const direction of ['undo', 'redo']) { await sleep(4); const done = await history(w, id, direction); assert.equal(done.status, 200, JSON.stringify(done.json)) }
  db.prepare = original.prepare; db.batch = original.batch
  const touching = seen.filter((sql) => /stock_lot_adjustment_operations/.test(sql) && !/^\s*INSERT|LIMIT 0/.test(sql))
  assert.ok(touching.length >= 5, String(touching.length))
  const scans = touching.filter((sql) => w.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().some((row) => /SCAN (o |stock_lot_adjustment_operations)/.test(row.detail)))
  assert.deepEqual(scans, [])
}

// ONE TOTAL PER PRODUCT (owner A203): the units say which dates the total goes on, and the Set writes exactly that or nothing.
// Product 130 here: A = 1301 (2 units, $2), B = 1302 (6, $2.50), C = 1303 (8, $3, received last); the branch holds 16.
const C_DATE = 1303
function shelf(w, a = 2, b = 6, c = 8) {
  holdsOnDates(w, a, b, a + b + c); addDate(w, C_DATE, 130, BRANCH, c)
  w.stockWrite(() => { for (const [batch, cost] of [[1301, 2], [1302, 2.5]]) w.raw.prepare('UPDATE product_batches SET unit_cost_usd=? WHERE id=?').run([cost, batch]) })
}
async function countedTotal(w, total, seen = 16) {
  const made = await ic(w, 'admin', 'POST', '/tasks', { branchId: BRANCH, requestId: w.rid('iss'), productIds: [130] }); const task = made.json.item.id; await sleep(4)
  assert.equal((await ic(w, 'emp1', 'POST', `/tasks/${task}/pickup`, { requestId: w.rid('pick') })).status, 201)
  const counted = await ic(w, 'emp1', 'POST', '/submissions', explained({ branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [{ productId: 130, countedQuantity: total, seenQuantity: seen }] }))
  assert.equal(counted.status, 201, JSON.stringify(counted.json))
  assert.equal((await approve(w, task)).status, 200)
  await sleep(4)
  const [unit] = (await ic(w, 'admin', 'GET', `/tasks/${task}`)).json.stock_differences
  return unit
}
// Parity: the body is the one the page's own builder makes from the unit, posted to the real handler.
let pageApproval
// Below stock the page sends the reason the person chose.
const spreadBody = (w, unit) => pageApproval.stockSetBody(unit, BRANCH, 'Count approved', w.rid('inventory_set'), unit.counted < unit.stock_now ? 'Correction' : '')
const onShelf = (w) => [lotQty(w, 1301), lotQty(w, 1302), lotQty(w, C_DATE), branchQty(w, 130)]
const moves = (w) => w.rows('SELECT batch_id,movement_type,quantity,total_cost_usd FROM inventory_movements WHERE product_id=130 ORDER BY batch_id').map((r) => [r.batch_id, r.movement_type, r.quantity, r.total_cost_usd])
async function setTotal(w, total) {
  shelf(w)
  const unit = await countedTotal(w, total)
  const answered = await post(w, spreadBody(w, unit)); assert.equal(answered.status, 200, JSON.stringify(answered.json))
  return { unit, answered }
}

async function totalFewer(w) {
  shelf(w)
  const unit = await countedTotal(w, 12)
  assert.equal(unit.scope, 'branch'); assert.equal(unit.batch_id, C_DATE, 'one date cannot hold it: a page that sends one line keeps the newest')
  assert.deepEqual(unit.spread, [{ batch_id: 1301, received_at: '2026-09-02', expiry_date: null, from: 2, to: 0 }, { batch_id: 1302, received_at: '2026-09-09', expiry_date: null, from: 6, to: 4 }])
  const product = w.row('SELECT stock_quantity FROM products WHERE id=130').stock_quantity
  const answered = await post(w, spreadBody(w, unit)); assert.equal(answered.status, 200, JSON.stringify(answered.json))
  assert.deepEqual(onShelf(w), [0, 4, 8, 12]); assert.equal(w.row('SELECT stock_quantity FROM products WHERE id=130').stock_quantity, product - 4)
  assert.deepEqual(moves(w), [[1301, 'remove', 2, 4], [1302, 'remove', 2, 5]])
  assert.equal(answered.json.issue_closed, true)
  await sleep(4)
  assert.equal((await history(w, answered.json.action_history_id, 'undo')).status, 200)
  assert.deepEqual(onShelf(w), [2, 6, 8, 16]); assert.equal(w.row('SELECT stock_quantity FROM products WHERE id=130').stock_quantity, product)
}
async function totalOneDate(w) {
  const { answered } = await setTotal(w, 15)
  assert.deepEqual(onShelf(w), [1, 6, 8, 15]); assert.deepEqual(moves(w), [[1301, 'remove', 1, 2]])
  const label = w.row('SELECT label FROM action_history WHERE id=?', answered.json.action_history_id).label
  assert.equal(label, 'Set Lotted 130 on 1 received date')
}
/** The page of release 38 sends one line on batch_id. It is never refused where it was accepted before. */
async function totalOlderPage(w) {
  shelf(w)
  let answered = await post(w, bodyOf(w, await countedTotal(w, 12), BRANCH)); assert.equal(answered.status, 200, JSON.stringify(answered.json))
  assert.deepEqual(onShelf(w), [2, 6, 4, 12])
  await sleep(4)
  answered = await post(w, bodyOf(w, await countedTotal(w, 11, 12), BRANCH)); assert.equal(answered.status, 200, JSON.stringify(answered.json))
  assert.deepEqual(onShelf(w), [1, 6, 4, 11], 'one date holds it: the oldest')
}
async function totalMore(w) {
  await setTotal(w, 19)
  assert.deepEqual(onShelf(w), [5, 6, 8, 19]); assert.deepEqual(moves(w).map((move) => move.slice(0, 3)), [[1301, 'adjustment', 3]])
}
async function totalNone(w) { await setTotal(w, 0); assert.deepEqual(onShelf(w), [0, 0, 0, 0]); assert.equal(moves(w).length, 3) }
async function totalBeyondNewest(w) { await setTotal(w, 7); assert.deepEqual(onShelf(w), [0, 0, 7, 7]) }
async function totalSold(w) {
  shelf(w)
  const body = spreadBody(w, await countedTotal(w, 12))
  movedStock(w, 130, C_DATE, -1)
  const before = written(w)
  const refused = await post(w, body)
  assert.equal(refused.status, 409, JSON.stringify(refused.json)); assert.equal(refused.json.code, 'stock_conflict')
  assert.deepEqual(onShelf(w), [2, 6, 7, 15]); assert.deepEqual(written(w), before)
}
/** The same sale between the server's read and its write. */
async function totalRaced(w) {
  shelf(w)
  const body = spreadBody(w, await countedTotal(w, 12))
  raceBeforeNextBatch(w, async () => movedStock(w, 130, C_DATE, -1))
  const refused = await post(w, body)
  assert.equal(refused.status, 409, JSON.stringify(refused.json)); assert.deepEqual(onShelf(w), [2, 6, 7, 15]); assert.equal(written(w).operations, 0); assert.equal(written(w).movements, 0)
}
async function totalByHand(w) {
  shelf(w)
  const body = spreadBody(w, await countedTotal(w, 12))
  const before = written(w)
  const refuse = async (extra, status, code) => {
    const answered = await post(w, { ...body, ...extra, client_request_id: w.rid('inventory_set') })
    assert.equal(answered.status, status, JSON.stringify(answered.json)); assert.equal(answered.json.code, code); assert.deepEqual(written(w), before)
  }
  await refuse({ lots: [body.lots[0], { ...body.lots[1], quantity: 2 }] }, 409, 'stock_conflict')
  await refuse({ lots: [body.lots[0]] }, 409, 'stock_conflict')
  await refuse({ lots: [body.lots[0], { batchId: C_DATE, quantity: 6, expectedLotQuantity: 8 }] }, 409, 'stock_conflict')
  await refuse({ lots: [...body.lots, { batchId: C_DATE, quantity: 7, expectedLotQuantity: 8 }] }, 409, 'stock_conflict')
  await refuse({ lots: [...body.lots, { batchId: C_DATE, quantity: 8, expectedLotQuantity: 8 }] }, 409, 'stock_conflict')
  await refuse({ total: 13 }, 409, 'stock_conflict')
  await refuse({ total: -1 }, 400, 'invalid_stock_set')
  await refuse({ total: '12' }, 400, 'invalid_stock_set')
  await refuse({ lots: undefined, setScope: 'branch', batchId: 1301, quantity: 12 }, 400, 'invalid_stock_set')
}
async function totalOnce(w) {
  shelf(w)
  const body = spreadBody(w, await countedTotal(w, 12))
  const five = await Promise.all([0, 1, 2, 3, 4].map(() => post(w, body)))
  assert.ok(five.some((r) => r.status === 200) && five.every((r) => r.status === 200 || r.json.code === 'stock_request_in_flight'), JSON.stringify(five.map((r) => r.json)))
  assert.deepEqual(onShelf(w), [0, 4, 8, 12]); assert.equal(written(w).movements, 2); assert.equal(written(w).history, 1)
  const other = await post(w, { ...body, total: 11 })
  assert.equal(other.status, 409); assert.equal(other.json.code, 'idempotency_conflict'); assert.deepEqual(onShelf(w), [0, 4, 8, 12])
}
/** Books 0 on every date and 3 found: no oldest stocked date, so the newest date as before and no spread. */
async function totalFromNothing(w) {
  shelf(w, 0, 0, 0)
  const unit = await countedTotal(w, 3, 0)
  assert.equal(unit.spread, undefined); assert.equal(unit.batch_id, C_DATE)
  const answered = await post(w, bodyOf(w, unit, BRANCH)); assert.equal(answered.status, 200, JSON.stringify(answered.json))
  assert.deepEqual(onShelf(w), [0, 0, 3, 3])
}
/** Dates that cannot hold the shortage: no spread is offered. */
async function totalUncovered(w) {
  shelf(w)
  w.stockWrite(() => { w.raw.prepare('UPDATE branch_stock SET quantity=40 WHERE product_id=130 AND branch_id=?').run([BRANCH]) })
  const unit = await countedTotal(w, 5, 40)
  assert.equal(unit.spread, undefined)
}
async function totalOtherBranch(w) {
  const other = () => w.rows('SELECT batch_id,quantity FROM branch_batch_stock WHERE branch_id=2 ORDER BY batch_id')
  shelf(w)
  const before = other()
  const unit = await countedTotal(w, 12)
  assert.equal((await post(w, spreadBody(w, unit))).status, 200)
  assert.deepEqual(other(), before)
}
const TOTALS = { totalFewer, totalOneDate, totalOlderPage, totalMore, totalNone, totalBeyondNewest, totalSold, totalRaced, totalByHand, totalOnce, totalFromNothing, totalUncovered, totalOtherBranch }

const SCENARIOS = { ...TOTALS, datesAnswerLost, datesAnswerNever, datesAnswerUnread, datesDust, undoDateGone, undoSeeks, setUnits, plainShapes, datesNotBranch, singleCountPartOfProduct, countedTotalIsSet, approveRace, closeRace, closeRaceOwnCount, closeRaceOtherCounter,
  datesStale, datesRaced, datesSwapped, datesBranchMoved, datesOneMoved, datesSet, undoRefusedWhole, datesKeepTheRest, datesDecimals, datesOnce, datesRefusedShapes, datesStatements }

async function main() {
  const fs = require('node:fs'), path = require('node:path')
  pageApproval = await import('../../frontend/src/components/inventory/inventoryCheckTaskApproval.ts')
  for (const [name, run] of Object.entries(SCENARIOS)) await check(name, async () => run(world()))
  if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1) }
  if (process.argv.includes('--no-mutants')) { console.log('mutants skipped'); return }
  for (const [label, file, from, to, targets] of MUTANTS) {
    const text = fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8').replace(/\r\n/g, '\n')
    if (text.split(from).length !== 2) throw new Error(`mutant anchor missing: ${label}`)
    let killed = false
    for (const target of targets) {
      try { await SCENARIOS[target](world({ [file]: [[from, to]] })) } catch { killed = true }
    }
    console.log(`${killed ? 'KILLED' : 'SURVIVED'} ${label}`); if (!killed) failures.push(`mutant: ${label}`)
  }
  if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1) }
  console.log('OK')
}
main().catch((error) => { console.error(error); process.exit(1) })
