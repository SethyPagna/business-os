'use strict'
// The Tasks page looks at several branches at once: GET /tasks?branchId=1,2 and GET /sessions?view=outside&branchId=1,2. Real routes and migrations in memory.
//   one branch answers as before; several answer each branch's board and counts together; a task is still issued to exactly one branch
//   an approved count moves its branch's board version, so another device's Tasks page reads again
//
// Run: node scripts/test-inventory-check-several-boards-native.cjs
const assert = require('node:assert/strict')
const { buildWorld, LOTTED } = require('./harness/count-tasks-world.cjs')

const ic = (w, who, method, url, body) => w.call(who, method, `/api/inventory-checks${url}`, body)
const ok = (answer, status = 200) => { assert.equal(answer.status, status, JSON.stringify(answer.json)); return answer.json }
const board = async (w, query, who = 'admin') => ok(await ic(w, who, 'GET', `/tasks?${query}`))
const view = async (w, query = '', who = 'admin') => ok(await ic(w, who, 'GET', `/sessions?view=outside${query}`))
const stock = (w, product, branch) => w.row('SELECT COALESCE(SUM(quantity),0) AS q FROM branch_stock WHERE product_id=? AND branch_id=?', product, branch).q
const task = async (w, branchId, products) => ok(await ic(w, 'admin', 'POST', '/tasks', { branchId, productIds: products, title: 'Task', requestId: w.rid('tsk') }), 201).item.id
const submit = async (w, who, branchId, product, by = 0, extra = {}) => ok(await ic(w, who, 'POST', '/submissions', { branchId, requestId: w.rid('sub'), reasons: 1, ...extra,
  lines: [{ productId: product, countedQuantity: stock(w, product, branchId) + by, seenQuantity: stock(w, product, branchId), ...(by ? { note: 'Shelf differs' } : {}) }] }), 201).item.id
const openCount = async (w, who, branchId, product) => ok(await ic(w, who, 'POST', '/sessions', { branchId, requestId: w.rid('new'), productIds: [product], scope: { membership: 'visible_page' } }), 201).item.id

// Building a world is the slow part: one for every scenario; those that change it run last.
let shared, edits
async function seeded() {
  if (shared) return shared
  const w = buildWorld(edits), s = {}
  s.one = await task(w, 1, [100]); s.two = await task(w, 2, [101]); s.done = await task(w, 2, [102])
  await submit(w, 'emp1', 2, 102, 0, { taskId: s.done })
  ok(await ic(w, 'admin', 'POST', `/tasks/${s.done}/approve`, { requestId: w.rid('apt') }))
  s.open1 = await openCount(w, 'emp2', 1, 107); s.differs2 = await submit(w, 'emp1', 2, 105, 2); s.match1 = await submit(w, 'emp1', 1, 106)
  s.match2 = await submit(w, 'emp2', 2, 108); s.open2 = await openCount(w, 'emp1', 2, 109)
  return (shared = { w, s })
}

async function severalBoards() {
  const { w, s } = await seeded()
  const one = await board(w, 'branchId=1'), two = await board(w, 'branchId=2'), both = await board(w, 'branchId=1,2')
  assert.deepEqual(Object.keys(one), ['branchId', 'version', 'items', 'closed', 'capabilities'], 'one branch answers as before')
  assert.deepEqual(await board(w, 'branchId=1,1'), one, 'one branch named twice is one branch')
  assert.deepEqual(one.items.map((item) => item.id), [s.one]); assert.deepEqual(two.items.map((item) => item.id).sort(), [s.two, s.done].sort())
  assert.deepEqual([both.branchId, both.branchIds], [1, [1, 2]])
  assert.equal(both.version, `${one.version}|${two.version}`)
  assert.deepEqual(both.items, [...one.items, ...two.items])
  assert.deepEqual(both.closed, { page: 1, pageSize: one.closed.pageSize, more: false })
  assert.equal(one.capabilities.issue, true)
  assert.deepEqual(both.capabilities, { ...one.capabilities, issue: false }, 'a task is issued to exactly one branch')
  assert.deepEqual(await board(w, 'branchId=2,1'), both, 'the order of the choices changes nothing')
  const second = await board(w, 'branchId=1,2&closedPage=2')
  assert.deepEqual(second.items, [...(await board(w, 'branchId=1&closedPage=2')).items, ...(await board(w, 'branchId=2&closedPage=2')).items])
  assert.equal(second.closed.page, 2)
  const counter = await board(w, 'branchId=1,2', 'emp1')
  assert.deepEqual(counter.items, [...(await board(w, 'branchId=1', 'emp1')).items, ...(await board(w, 'branchId=2', 'emp1')).items])
}

async function countsAcrossBranches() {
  const { w, s } = await seeded()
  const one = await view(w, '&branchId=1'), two = await view(w, '&branchId=2'), both = await view(w, '&branchId=1,2'), every = await view(w)
  // Several branches are named back; one branch and none answer without the name.
  assert.deepEqual([both.branchIds, 'branchIds' in one, 'branchIds' in every], [[1, 2], false, false])
  assert.deepEqual(await view(w, '&branchId=2,1'), both, 'the order of the choices changes nothing')
  const { branchIds: _named, ...answer } = both
  assert.deepEqual(answer, every, 'both branches are all the branches that have counts')
  assert.deepEqual(both.items.map((item) => item.updated_at), both.items.map((item) => item.updated_at).sort().reverse(), 'newest first across the branches')
  assert.deepEqual(both.active.map((item) => item.id).sort(), [...one.active, ...two.active].map((item) => item.id).sort())
  assert.ok(both.active.some((item) => item.id === s.open1) && both.active.some((item) => item.id === s.open2))
  assert.equal(both.total, one.total + two.total)
  assert.deepEqual([...new Set(one.active.concat(one.items).map((item) => item.branch_id))], [1])
  const paged = []
  for (let page = 1; page <= both.total; page++) paged.push(...(await view(w, `&branchId=1,2&pageSize=1&page=${page}`)).items.map((item) => item.id))
  assert.deepEqual(paged, both.items.map((item) => item.id))
  const none = await view(w, '&branchId=3,4')
  assert.deepEqual([none.active.length, none.items.length, none.total], [0, 0, 0])
  for (const who of ['emp1', 'emp2']) {
    const mine = await view(w, '&branchId=1,2&mine=1', who)
    assert.deepEqual(mine.active.concat(mine.items).map((item) => item.id).sort(), [...(await view(w, '&branchId=1&mine=1', who)).active, ...(await view(w, '&branchId=2&mine=1', who)).active,
      ...(await view(w, '&branchId=1&mine=1', who)).items, ...(await view(w, '&branchId=2&mine=1', who)).items].map((item) => item.id).sort(), who)
  }
}

async function refusals() {
  const { w } = await seeded()
  const eleven = Array.from({ length: 11 }, (_, i) => i + 1).join(',')
  for (const query of ['branchId=1,x', 'branchId=1,0', 'branchId=,', 'branchId=all', `branchId=${eleven}`, 'branchId=1&branchId=2']) {
    const answer = await ic(w, 'admin', 'GET', `/tasks?${query}`)
    assert.equal(answer.status, 400, query); assert.equal(answer.json.parameter, 'branchId', query)
  }
  const ten = Array.from({ length: 10 }, (_, i) => i + 1).join(',')
  for (const url of [`/tasks?branchId=${ten}`, `/sessions?view=outside&branchId=${ten}`]) assert.equal((await ic(w, 'admin', 'GET', url)).status, 200, url)
  const tooMany = await ic(w, 'admin', 'GET', `/sessions?view=outside&branchId=${eleven}`)
  assert.deepEqual([tooMany.status, tooMany.json.parameter], [400, 'branchId'], 'eleven branches of counts')
  assert.equal((await ic(w, 'admin', 'GET', '/sessions?branchId=1,2')).status, 400, 'the list without a view still takes one branch')
  assert.equal((await ic(w, 'admin', 'GET', '/sessions?view=outside&branchId=1,x')).status, 400)
  for (const branchId of ['1,2', [1, 2]]) assert.equal((await ic(w, 'admin', 'POST', '/tasks', { branchId, productIds: [103], requestId: w.rid('tsk') })).status, 400, JSON.stringify(branchId))
}

async function anApprovedCountMovesItsBoard() {
  const { w, s } = await seeded()
  const before = (await board(w, 'branchId=1')).version, other = (await board(w, 'branchId=2')).version
  ok(await ic(w, 'admin', 'POST', `/sessions/${s.match1}/approve`, { requestId: w.rid('apc') }))
  assert.notEqual((await board(w, 'branchId=1')).version, before)
  assert.equal((await board(w, 'branchId=2')).version, other)
}

/** A new open count and a decision on a waiting stock approval change what another person's Tasks page lists, so they move that branch's board too. */
async function aNewCountOrAStockDecisionMovesItsBoard() {
  const { w } = await seeded()
  const version = async (branch) => (await board(w, `branchId=${branch}`)).version
  const other = await version(2)
  let before = await version(1)
  await openCount(w, 'emp1', 1, 110)
  assert.notEqual(await version(1), before, 'a new open count')
  const rejected = await submit(w, 'emp1', 1, 111, 2)
  before = await version(1)
  ok(await ic(w, 'admin', 'POST', `/sessions/${rejected}/approval`, { requestId: w.rid('dec'), decision: 'reject', note: 'Count again' }))
  assert.notEqual(await version(1), before, 'a rejected approval')
  // Applying writes to a received date, so this one is a product that has them.
  const approved = await submit(w, 'emp1', 1, LOTTED[0], 2)
  before = await version(1)
  assert.equal(ok(await ic(w, 'admin', 'POST', `/sessions/${approved}/approval`, { requestId: w.rid('dec'), decision: 'approve', choices: [{ productId: LOTTED[0], found_batch_id: LOTTED[0] * 10 + 2 }] })).done, true)
  assert.notEqual(await version(1), before, 'an applied approval')
  const byLine = await submit(w, 'emp1', 1, 113, 2)
  before = await version(1)
  assert.equal(ok(await ic(w, 'admin', 'POST', `/sessions/${byLine}/approval/lines`, { requestId: w.rid('dec'), productId: 113, action: 'reject', note: 'Count again' })).done, true)
  assert.notEqual(await version(1), before, 'the last line rejected')
  assert.equal(await version(2), other, 'the other branch is not moved')
}

async function main() {
  const failures = []
  const only = process.argv.slice(2)
  for (const run of [severalBoards, countsAcrossBranches, refusals, anApprovedCountMovesItsBoard, aNewCountOrAStockDecisionMovesItsBoard].filter((one) => !only.length || only.includes(one.name))) {
    const started = Date.now()
    try { await run(); console.log(`PASS ${run.name} (${Math.round((Date.now() - started) / 1000)} s)`) } catch (error) { failures.push(run.name); console.log(`FAIL ${run.name}\n     ${String(error && error.stack || error).split('\n').slice(0, 8).join('\n     ')}`) }
  }
  // Each wrong rule planted must turn its scenario red.
  const route = (from, to) => ({ 'routes/inventoryChecks.ts': [[from, to]] })
  for (const [name, planted, run] of only.length ? [] : [
    ['a new open count does not move the board', route('const result = boardBranch(c, await createInventoryCheckSession(getDb(c.env), await principal(c), await c.req.json()', 'const result = ((same) => same)(await createInventoryCheckSession(getDb(c.env), await principal(c), await c.req.json()'), aNewCountOrAStockDecisionMovesItsBoard],
    ['a decided approval does not move the board', route("if (result.done) { boardWrites(c); boardBranch(c, await approvalBranch(c, c.req.param('id'), written)) }", ''), aNewCountOrAStockDecisionMovesItsBoard],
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
