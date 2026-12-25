'use strict'
// Count tasks, the Set after an approval (contract section 11): the details read answers SET UNITS, and a request built from a unit by the stated rule is accepted by the REAL POST /api/inventory/adjust handler.
// World: harness/count-tasks-world.cjs (real routes, real migrations, in-memory SQLite). Then every named mutant is planted and must be killed by the scenario that targets it.
//
// Run: node scripts/test-inventory-check-task-set-units-native.cjs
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
  ...(unit.scope === 'lot' ? { expectedLotQuantity: unit.stock_now } : { expectedBranchQuantity: unit.stock_now }), reason: 'Count approved', client_request_id: w.rid('inventory_set') })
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
  const counted = await ic(w, 'emp1', 'POST', '/submissions', { branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [
    { productId: 100, countedQuantity: 6, seenQuantity: 10 },
    { productId: 130, lots: [{ batchId: 1301, scope: 'lot', counted: 2, seen: 3 }, { batchId: 1302, scope: 'lot', counted: 9, seen: 7 }] },
    { productId: 131, countedQuantity: 8, seenQuantity: 10 },
    { productId: 132, countedQuantity: 7, seenQuantity: 10 },
    { productId: 133, countedQuantity: 12, seenQuantity: 10 }] })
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
  const strip = (u) => ({ ...u, counted_at: typeof u.counted_at })
  assert.deepEqual(units.map(strip), [
    { product_id: 100, name: 'Item 100', scope: 'branch', batch_id: null, received_at: null, counted: 6, stock_now: 10, seen: 10, counted_at: 'string', moved_since_count: false },
    { product_id: 130, name: 'Lotted 130', scope: 'lot', batch_id: 1301, received_at: '2026-09-02', counted: 2, stock_now: 3, seen: 3, counted_at: 'string', moved_since_count: false },
    { product_id: 130, name: 'Lotted 130', scope: 'lot', batch_id: 1302, received_at: '2026-09-09', counted: 9, stock_now: 7, seen: 7, counted_at: 'string', moved_since_count: false },
    { product_id: 131, name: 'Lotted 131', scope: 'branch', batch_id: units[3].batch_id, received_at: '2026-09-09', counted: 8, stock_now: 10, seen: 10, counted_at: 'string', moved_since_count: false },
    { product_id: 132, name: 'Lotted 132', scope: 'branch', batch_id: units[4].batch_id, received_at: units[4].received_at, counted: 7, stock_now: 11, seen: 10, counted_at: 'string', moved_since_count: true },
    { product_id: 133, name: 'Lotted 133', scope: 'branch', batch_id: units[5].batch_id, received_at: units[5].received_at, counted: 12, stock_now: 10, seen: 10, counted_at: 'string', moved_since_count: false },
  ], 'one unit per received-date line, one total unit per plain count, the lot of a total the approval plan chooses')
  assert.ok([1311, 1312].includes(units[3].batch_id), 'a branch total lands on a lot of the product')
  assert.equal(units[3].batch_id, 1312, 'the plan chooses the newest lot holding stock (the approval plan statement, shared)')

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
  assert.equal((await ic(w, 'emp1', 'POST', '/submissions', { branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [
    { productId: 100, countedQuantity: 10, seenQuantity: 10 }, { productId: 130, lots: [{ batchId: 1301, scope: 'lot', counted: 3, seen: 3 }, { batchId: 1302, scope: 'lot', counted: 6, seen: 7 }] }] })).status, 201)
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
  assert.equal((await ic(w, 'emp1', 'POST', '/submissions', { branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [{ productId: 100, countedQuantity: 10, seenQuantity: 10 }, { productId: 101, countedQuantity: 10, seenQuantity: 10 }] })).status, 201)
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
  assert.equal((await ic(w, 'emp1', 'POST', '/submissions', { branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [{ productId: 100, countedQuantity: 10, seenQuantity: 10 }] })).status, 201)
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
  assert.equal((await ic(w, counter, 'POST', '/submissions', { branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [{ productId: 100, countedQuantity: 10, seenQuantity: 10 }] })).status, 201)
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
  ['every unit is listed, differing or not', 'routes/inventoryChecks.ts', 'stock_differences: seeStock ? differences.filter((unit) => unit.differs).map(', 'stock_differences: seeStock ? differences.map(', ['plainShapes']],
]
/** A count stored by date before the refusal existed: the dates it shows are not the whole product, so no unit of it can be set; the control product still can. */
async function datesNotBranch(w) {
  const made = await ic(w, 'admin', 'POST', '/tasks', { branchId: BRANCH, requestId: w.rid('iss'), productIds: [130, 131] }); const task = made.json.item.id; await sleep(4)
  assert.equal((await ic(w, 'emp1', 'POST', `/tasks/${task}/pickup`, { requestId: w.rid('pick') })).status, 201)
  assert.equal((await ic(w, 'emp1', 'POST', '/submissions', { branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [
    { productId: 130, lots: [{ batchId: 1301, scope: 'lot', counted: 2, seen: 3 }, { batchId: 1302, scope: 'lot', counted: 7, seen: 7 }] },
    { productId: 131, lots: [{ batchId: 1311, scope: 'lot', counted: lotQty(w, 1311) - 1, seen: lotQty(w, 1311) }, { batchId: 1312, scope: 'lot', counted: lotQty(w, 1312), seen: lotQty(w, 1312) }] }] })).status, 201)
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
  const counted = await ic(w, 'emp1', 'POST', '/submissions', { branchId: BRANCH, requestId: w.rid('sub'), lines: [{ productId: 130, lots: [{ batchId: 1301, scope: 'lot', counted: 15, seen: 6 }] }] })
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
  const byDate = await ic(w, 'emp1', 'POST', '/submissions', { branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [{ productId: 130, lots: [{ batchId: 1301, scope: 'lot', counted: 15, seen: 3 }, { batchId: 1302, scope: 'lot', counted: 7, seen: 7 }] }] })
  assert.equal(byDate.status, 409, JSON.stringify(byDate.json)); assert.equal(byDate.json.code, 'inventory_check_total_only'); assert.deepEqual(byDate.json.productIds, [130])
  assert.equal((await ic(w, 'emp1', 'POST', '/submissions', { branchId: BRANCH, requestId: w.rid('sub'), taskId: task, lines: [{ productId: 130, countedQuantity: 15, seenQuantity: 16 }] })).status, 201)
  assert.equal((await approve(w, task)).status, 200)
  const [unit] = (await ic(w, 'admin', 'GET', `/tasks/${task}`)).json.stock_differences
  const answered = await post(w, bodyOf(w, unit, BRANCH)); assert.equal(answered.status, 200, JSON.stringify(answered.json))
  assert.equal(branchQty(w, 130), 15)
}

const SCENARIOS = { setUnits, plainShapes, datesNotBranch, singleCountPartOfProduct, countedTotalIsSet, approveRace, closeRace, closeRaceOwnCount, closeRaceOtherCounter }

async function main() {
  const fs = require('node:fs'), path = require('node:path')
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
