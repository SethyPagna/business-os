'use strict'
// GET /api/inventory-checks/tasks takes the Tasks page's filters: startDate and endDate (the task's issue day in Cambodia) and mine=1 (issued by me, or picked up by me). Real routes and migrations in memory.
//   open and closed tasks are narrowed alike; the closed page and `more` follow the narrowed set; without a filter the board answers as before
//
// Run: node scripts/test-inventory-check-task-filters-native.cjs
const assert = require('node:assert/strict')
const { buildWorld } = require('./harness/count-tasks-world.cjs')

const ic = (w, who, method, url, body) => w.call(who, method, `/api/inventory-checks${url}`, body)
const ok = (answer, status = 200) => { assert.equal(answer.status, status, JSON.stringify(answer.json)); return answer.json }
const board = async (w, query, who = 'admin') => ok(await ic(w, who, 'GET', `/tasks?${query}`))
const names = (s, answer) => answer.items.map((item) => Object.keys(s).find((key) => s[key] === item.id) ?? item.id).sort()

// One world: everything is issued, picked up, closed and dated before the first board is read.
let shared, edits
async function seeded() {
  if (shared) return shared
  const w = buildWorld(edits), s = {}
  // The issue day and the issuer are set by hand; the real table keeps both unchanged for ever. The trigger is put back at once, or the app finds its schema incomplete.
  const byHand = (sql, params) => {
    const trigger = w.row("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='inventory_check_sessions_identity'").sql
    w.raw.prepare('DROP TRIGGER inventory_check_sessions_identity').run()
    w.raw.prepare(sql).run(params)
    w.raw.prepare(trigger).run()
  }
  const issue =async (name, branchId, day, { by, close } = {}) => {
    s[name] = ok(await ic(w, 'admin', 'POST', '/tasks', { branchId, productIds: [100 + Object.keys(s).length], title: name, requestId: w.rid('tsk') }), 201).item.id
    const at = day.includes('T') ? day : `${day}T03:00:00.000Z`
    byHand('UPDATE inventory_check_sessions SET started_at=? WHERE id=?', [at, s[name]])
    if (!close) w.raw.prepare('UPDATE inventory_check_sessions SET updated_at=? WHERE id=?').run([at, s[name]])
    if (by) byHand('UPDATE inventory_check_sessions SET created_by=? WHERE id=?', [w.USERS[by].id, s[name]])
  }
  const pickup = async (name, who) => ok(await ic(w, who, 'POST', `/tasks/${s[name]}/pickup`, { requestId: w.rid('pck') }), 201)
  const release = async (name, who) => ok(await ic(w, who, 'POST', `/tasks/${s[name]}/release`, { requestId: w.rid('rel') }))
  const close = async (name, closedAt) => {
    ok(await ic(w, 'admin', 'PATCH', `/sessions/${s[name]}`, { action: 'close', expectedRevision: w.row('SELECT revision FROM inventory_check_sessions WHERE id=?', s[name]).revision, requestId: w.rid('cls') }))
    w.raw.prepare('UPDATE inventory_check_sessions SET closed_at=? WHERE id=?').run([closedAt, s[name]])
  }
  // Open tasks: one picked up by emp1, one by emp2, one emp1 picked up and released, one of the manager, one at the second branch.
  await issue('mineOpen', 1, '2026-09-05'); await pickup('mineOpen', 'emp1')
  await issue('theirsOpen', 1, '2026-09-10'); await pickup('theirsOpen', 'emp2')
  await issue('released', 1, '2026-09-01T17:30:00.000Z'); await pickup('released', 'emp1'); await release('released', 'emp1')
  await issue('managers', 1, '2026-09-20', { by: 'manager' })
  await issue('second', 2, '2026-09-10')
  // Closed tasks, newest closed last: seven of the admin's (one that emp1 had picked up) and two of the manager's between them.
  for (let n = 1; n <= 9; n++) {
    const name = `closed${n}`
    await issue(name, 1, `2026-09-${10 + n}`, { by: n === 3 || n === 6 ? 'manager' : undefined, close: true })
    if (n === 2) await pickup(name, 'emp1')
    await close(name, `2026-10-0${n}T03:00:00.000Z`)
  }
  return (shared = { w, s })
}

async function withoutFiltersAsBefore() {
  const { w } = await seeded()
  const plain = await board(w, 'branchId=1')
  assert.deepEqual(await board(w, 'branchId=1&mine=0&startDate=&endDate='), plain)
  assert.deepEqual(Object.keys(plain), ['branchId', 'version', 'items', 'closed', 'capabilities'])
}

async function datesNarrowTheBoard() {
  const { w, s } = await seeded()
  const plain = await board(w, 'branchId=1')
  const range = await board(w, 'branchId=1&startDate=2026-09-05&endDate=2026-09-10')
  assert.deepEqual(names(s, range), ['mineOpen', 'theirsOpen'])
  assert.equal(range.version, plain.version, 'the filtered board is read again when the board is')
  // 17:30 UTC of the 1st is 00:30 of the 2nd in Cambodia.
  assert.deepEqual(names(s, await board(w, 'branchId=1&startDate=2026-09-02&endDate=2026-09-02')), ['released'])
  assert.deepEqual(names(s, await board(w, 'branchId=1&endDate=2026-09-01')), [])
  // Closed tasks too, newest closed first.
  const closed = await board(w, 'branchId=1&startDate=2026-09-12&endDate=2026-09-14')
  assert.deepEqual(closed.items.map((item) => item.id), [s.closed4, s.closed3, s.closed2])
  assert.equal(closed.closed.more, false)
}

async function mineIsIssuedOrPickedUp() {
  const { w, s } = await seeded()
  assert.deepEqual(names(s, await board(w, 'branchId=1&mine=1', 'emp1')), ['closed2', 'mineOpen'])
  assert.deepEqual(names(s, await board(w, 'branchId=1&mine=1', 'emp2')), ['theirsOpen'])
  const theirs = await board(w, 'branchId=1&mine=1', 'manager')
  assert.deepEqual([names(s, theirs), theirs.closed.more], [['closed3', 'closed6', 'managers'], false], 'nine closed tasks, two of them theirs: no further page')
  assert.deepEqual(names(s, await board(w, 'branchId=1&mine=1&startDate=2026-09-16', 'manager')), ['closed6', 'managers'])
}

async function closedPagesFollowTheFilter() {
  const { w, s } = await seeded()
  const open = ['mineOpen', 'released', 'theirsOpen']
  const first = await board(w, 'branchId=1&mine=1'), second = await board(w, 'branchId=1&mine=1&closedPage=2')
  assert.deepEqual(names(s, first), [...open, 'closed9', 'closed8', 'closed7', 'closed5', 'closed4'].sort())
  assert.deepEqual([first.closed.more, second.closed.more, second.closed.page], [true, false, 2])
  assert.deepEqual(names(s, second), [...open, 'closed2', 'closed1'].sort())
}

async function severalBranchesAreNarrowedAlike() {
  const { w, s } = await seeded()
  const both = await board(w, 'branchId=1,2&startDate=2026-09-10&endDate=2026-09-10')
  assert.deepEqual(names(s, both), ['second', 'theirsOpen'])
  assert.deepEqual(both.branchIds, [1, 2])
  assert.equal(both.version, (await board(w, 'branchId=1,2')).version)
}

async function badFiltersAreRefused() {
  const { w } = await seeded()
  for (const query of ['startDate=2026-13-01', 'endDate=yesterday', 'startDate=2026-09-10&endDate=2026-09-01', 'mine=2', 'mine=yes']) {
    for (const branch of ['1', '1,2']) {
      const answer = await ic(w, 'admin', 'GET', `/tasks?branchId=${branch}&${query}`)
      assert.equal(answer.status, 400, query); assert.equal(answer.json.code, 'inventory_check_invalid_filter', query)
    }
  }
}

async function main() {
  const failures = []
  const only = process.argv.slice(2)
  for (const run of [withoutFiltersAsBefore, datesNarrowTheBoard, mineIsIssuedOrPickedUp, closedPagesFollowTheFilter, severalBranchesAreNarrowedAlike, badFiltersAreRefused].filter((one) => !only.length || only.includes(one.name))) {
    try { await run(); console.log(`PASS ${run.name}`) } catch (error) { failures.push(run.name); console.log(`FAIL ${run.name}\n     ${String(error && error.stack || error).split('\n').slice(0, 8).join('\n     ')}`) }
  }
  // Each wrong rule planted must turn its scenario red.
  for (const [name, planted, run] of only.length ? [] : [
    ['the filters are ignored', { 'routes/inventoryChecks.ts': [['const filter = taskBoardFilter(c.req.query())', 'const filter = null']] }, datesNarrowTheBoard],
    ['closed tasks are not narrowed', { 'lib/inventoryCheckTasks.ts': [["AND s.status='closed'${closedNarrowSql('s', filter)}", "AND s.status='closed'"]] }, mineIsIssuedOrPickedUp],
    ['"more" counts the unfiltered closed tasks', { 'lib/inventoryCheckTasks.ts': [["AND m.status='closed'${closedNarrowSql('m', filter)}", "AND m.status='closed'"]] }, mineIsIssuedOrPickedUp],
  ]) {
    edits = planted; shared = undefined
    buildWorld(edits) // an anchor that no longer matches throws here: a broken mutant is an error, never a catch
    let red = false
    try { await run() } catch { red = true }
    if (red) console.log(`PASS mutant "${name}"`); else { failures.push(name); console.log(`FAIL mutant "${name}" survived`) }
  }
  if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1) }
  console.log('OK')
}
main().catch((error) => { console.error(error); process.exit(1) })
