'use strict'
// Count tasks, the board's "who may approve" answer (approvableTasks) is cached on the board's own versions plus the viewer: a board read on an unchanged version costs no D1 for it, the answer goes stale the moment
// the version moves (a count, a take-back, an approval, a close), and one viewer's answer is never served to another. Over the real routes and migrations in an in-memory SQLite (harness/count-tasks-world.cjs).
//   A1  a hit costs 0 D1 calls and 0 extra KV reads for the answer; the first read pays for it once.
//   A2  a count taken back and counted again changes the answer on the next read.
//   A3  two viewers do not share an answer.
// Mutants: the viewer is dropped from the key (A3 red); the board version is dropped from the key (A2 red).
// Run: node scripts/test-inventory-check-approvable-cache-native.cjs
const assert = require('node:assert/strict')
const { buildWorld, COUNTER } = require('./harness/count-tasks-world.cjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const failures = []
async function check(name, run) { try { await run(); console.log(`PASS ${name}`) } catch (error) { failures.push(name); console.log(`FAIL ${name}\n     ${String(error && error.stack || error).split('\n').slice(0, 6).join('\n     ')}`) } }
const ic = (w, who, method, url, body) => w.call(who, method, `/api/inventory-checks${url}`, body)
const BRANCH = 1
const world = (edits) => { const w = buildWorld(edits); w.app.setSwitch('ic_fix_stock', 'off'); return w }
/** The statements that exist only for the answer: the own-count read and the other-approver read. */
const answerStatements = (list) => list.filter((sql) => /inventory_check_sessions_kind_task/.test(sql) || /u\.must_change_password/.test(sql)).length

/** Two approvers (admin and emp2) and a task that waits on the count emp2 made. */
async function waitingTask(w) {
  const grant = { ...COUNTER, inventory_check_approve: true }, u = w.app.users.emp2
  u.permissions = JSON.stringify(grant); u.role_permissions = JSON.stringify(grant)
  w.raw.prepare('UPDATE roles SET permissions=? WHERE id=?').run([JSON.stringify(grant), u.id]); w.raw.prepare('UPDATE users SET permissions=? WHERE id=?').run([JSON.stringify(grant), u.id])
  const made = await ic(w, 'admin', 'POST', '/tasks', { branchId: BRANCH, requestId: w.rid('iss'), productIds: [100, 101] }); const task = made.json.item.id; await sleep(4)
  // A count session made outside the task: it ticks both products, so the task waits; resuming it takes the counts back.
  const count = async (who) => {
    await sleep(4)
    const made = await ic(w, who, 'POST', '/sessions', { branchId: BRANCH, requestId: w.rid('s'), productIds: [100, 101], scope: { membership: 'visible_page' } }); assert.equal(made.status, 201, JSON.stringify(made.json))
    const id = made.json.item.id
    for (const p of [100, 101]) assert.equal((await ic(w, who, 'PATCH', `/sessions/${id}/items/${p}`, { expectedRevision: 0, expectedSessionRevision: 0, requestId: w.rid('o'), state: 'done', counted_quantity: 10 })).status, 200)
    const closed = await ic(w, who, 'PATCH', `/sessions/${id}`, { expectedRevision: 0, requestId: w.rid('c'), action: 'close' }); assert.equal(closed.status, 200, JSON.stringify(closed.json))
    return id
  }
  const mine = await count('emp2')
  assert.equal(w.row('SELECT approval_state FROM inventory_check_sessions WHERE id=?', task).approval_state, 'waiting')
  return { task, mine, count }
}
const board = async (w, who) => (await ic(w, who, 'GET', `/tasks?branchId=${BRANCH}`)).json.items
const canApprove = async (w, who, task) => (await board(w, who)).find((item) => item.id === task).can_approve

async function hitCostsNothing(w) {
  const { task } = await waitingTask(w)
  await board(w, 'emp1') // the board itself is warm (a viewer who may not approve): what is measured is the answer alone
  let kvReads = 0; const get = w.app.env.CACHE.get; w.app.env.CACHE.get = async (...args) => { kvReads++; return get.apply(w.app.env.CACHE, args) }
  const m0 = w.app.mark(); assert.equal(await canApprove(w, 'emp2', task), false, 'emp2 counted it and admin can approve it'); const first = w.app.since(m0), firstKv = kvReads
  kvReads = 0; const m1 = w.app.mark(); assert.equal(await canApprove(w, 'emp2', task), false); const second = w.app.since(m1), secondKv = kvReads
  assert.ok(answerStatements(first) >= 2, `the first read pays for the answer (${answerStatements(first)} statements)`)
  assert.equal(answerStatements(second), 0, 'a read on an unchanged version reads nothing for the answer')
  assert.equal(second.length, 0, 'and the whole read costs no D1 call')
  console.log(`     emp2 board read: D1 calls ${first.length} -> ${second.length}, KV reads ${firstKv} -> ${secondKv}`)
}

async function takenBackChangesTheAnswer(w) {
  const { task, mine, count } = await waitingTask(w)
  assert.equal(await canApprove(w, 'emp2', task), false); assert.equal(await canApprove(w, 'emp2', task), false, 'warm')
  await sleep(4); const back = await ic(w, 'emp2', 'PATCH', `/sessions/${mine}`, { expectedRevision: 1, requestId: w.rid('back'), action: 'resume' })
  assert.equal(back.status, 200, JSON.stringify(back.json))
  assert.equal(await canApprove(w, 'emp2', task), false, 'the task is open again: nothing waits')
  await count('emp1')
  assert.equal(await canApprove(w, 'emp2', task), true, 'emp1 counts both products now, so emp2 may approve it')
}

async function viewersDoNotShare(w) {
  const { task } = await waitingTask(w)
  assert.equal(await canApprove(w, 'admin', task), true, 'admin did not count it')
  assert.equal(await canApprove(w, 'emp2', task), false, 'emp2 counted it: the answer of admin is not theirs')
  assert.equal(await canApprove(w, 'admin', task), true)
}

const KEY = 'routes/inventoryChecks.ts'
const MUTANTS = [
  ['the viewer is dropped from the key', KEY, '&user=${user.id}', '', ['viewersDoNotShare']],
  ['the board version is dropped from the key', KEY, '`ictap:${board.version}:${board.productsVersion}:${closedPage}`', '`ictap:${board.productsVersion}:${closedPage}`', ['takenBackChangesTheAnswer']],
]
const SCENARIOS = { hitCostsNothing, takenBackChangesTheAnswer, viewersDoNotShare }

async function main() {
  const fs = require('node:fs'), path = require('node:path')
  for (const [name, run] of Object.entries(SCENARIOS)) await check(name, async () => run(world()))
  if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1) }
  for (const [label, file, from, to, targets] of MUTANTS) {
    const text = fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8').replace(/\r\n/g, '\n')
    if (text.split(from).length !== 2) throw new Error(`mutant anchor missing: ${label}`)
    let killed = false
    for (const target of targets) { try { await SCENARIOS[target](world({ [file]: [[from, to]] })) } catch { killed = true } }
    console.log(`${killed ? 'KILLED' : 'SURVIVED'} ${label}`); if (!killed) failures.push(`mutant: ${label}`)
  }
  if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1) }
  console.log('OK')
}
main().catch((error) => { console.error(error); process.exit(1) })
