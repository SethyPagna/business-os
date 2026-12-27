'use strict'
// A count that has a stock approval (pending or rejected) is decided there: the count check neither offers Approve on it nor writes it, also for an approver who is shown no approvals. Real routes and migrations in memory.
//
// Run: node scripts/test-inventory-check-count-beside-stock-approval-native.cjs
const assert = require('node:assert/strict')
const { buildWorld, COUNTER } = require('./harness/count-tasks-world.cjs')
const { person } = require('./harness/inv-app.cjs')

const EXTRA = { blindApprover: person(96, 'employee', { ...COUNTER, inventory_check_show_stock: false, inventory_check_approve: true }) }
const APPROVERS = ['blindApprover', 'admin']
const ic = (w, who, method, url, body) => w.call(who, method, `/api/inventory-checks${url}`, body)
const ok = (answer, status = 200) => { assert.equal(answer.status, status, JSON.stringify(answer.json)); return answer.json }
const stock = (w, product) => w.row('SELECT COALESCE(SUM(quantity),0) AS q FROM branch_stock WHERE product_id=? AND branch_id=1', product).q
const submit = async (w, product, by = 0) => ok(await ic(w, 'emp1', 'POST', '/submissions', { branchId: 1, requestId: w.rid('sub'), reasons: 1,
  lines: [{ productId: product, countedQuantity: stock(w, product) + by, seenQuantity: stock(w, product), ...(by ? { note: 'Shelf differs' } : {}) }] }), 201).item.id
const approve = (w, who, id) => ic(w, who, 'POST', `/sessions/${id}/approve`, { requestId: w.rid('apc') })
const state = (w, id) => [w.row('SELECT approval_state FROM inventory_check_sessions WHERE id=?', id).approval_state, w.row('SELECT status FROM inventory_check_approvals WHERE session_id=?', id)?.status ?? null]

let edits
async function counted() {
  const w = buildWorld(edits, EXTRA)
  return { w, differs: await submit(w, 105, 2), matches: await submit(w, 106) }
}

/** What each approver is offered, on every read that draws a count. */
async function offered(w, ids, expected) {
  for (const who of APPROVERS) {
    for (const url of ['/sessions?pageSize=100', '/sessions?view=outside']) {
      const answer = ok(await ic(w, who, 'GET', url)), rows = [...answer.items, ...answer.active ?? []]
      for (const [index, id] of ids.entries()) {
        const item = rows.find((row) => row.id === id)
        assert.equal(item.review.can_approve, expected[index], `${who} ${url} ${index}`)
        if (who === 'blindApprover') assert.equal('approval' in item, false, 'told nothing of the approval itself')
      }
    }
    for (const [index, id] of ids.entries()) assert.equal(ok(await ic(w, who, 'GET', `/sessions/${id}`)).review.can_approve, expected[index], `${who} detail ${index}`)
  }
}

async function aPendingStockApprovalIsNotPassedBy() {
  const { w, differs, matches } = await counted()
  assert.deepEqual(state(w, differs), ['waiting', 'pending']); assert.deepEqual(state(w, matches), ['waiting', null])
  await offered(w, [differs, matches], [false, true])
  for (const who of APPROVERS) {
    const answer = await approve(w, who, differs)
    assert.deepEqual([answer.status, answer.json.code], [409, 'inventory_check_count_not_waiting'], who)
  }
  assert.deepEqual(state(w, differs), ['waiting', 'pending'])
  // A count with no stock approval is approved as before.
  ok(await approve(w, 'blindApprover', matches))
  assert.deepEqual(state(w, matches), ['approved', null])
}

async function aRejectedStockApprovalIsNotPassedBy() {
  const { w, differs } = await counted()
  ok(await ic(w, 'admin', 'POST', `/sessions/${differs}/approval`, { requestId: w.rid('dec'), decision: 'reject', note: 'Count again' }))
  const before = state(w, differs)
  assert.equal(before[1], 'rejected')
  for (const who of APPROVERS) assert.equal((await approve(w, who, differs)).status, 409, who)
  assert.deepEqual(state(w, differs), before)
  for (const who of APPROVERS) {
    const item = ok(await ic(w, who, 'GET', '/sessions?pageSize=100')).items.find((row) => row.id === differs)
    assert.notEqual(item.review?.can_approve, true, who)
  }
}

async function main() {
  const failures = []
  const only = process.argv.slice(2)
  for (const run of [aPendingStockApprovalIsNotPassedBy, aRejectedStockApprovalIsNotPassedBy].filter((one) => !only.length || only.includes(one.name))) {
    try { await run(); console.log(`PASS ${run.name}`) } catch (error) { failures.push(run.name); console.log(`FAIL ${run.name}\n     ${String(error && error.stack || error).split('\n').slice(0, 8).join('\n     ')}`) }
  }
  // Each wrong rule planted must turn its scenario red.
  for (const [name, from, to] of only.length ? [] : [
    ['the writer approves beside a stock approval', "' AND NOT EXISTS(SELECT 1 FROM inventory_check_approvals a WHERE a.session_id=@id AND a.organization_id IS @org)'", "''"],
    ['the list offers Approve beside a stock approval', 'for (const item of offered) if (held.has(item.id)) item.review =', 'for (const item of offered) if (false) item.review ='],
  ]) {
    edits = { 'lib/inventoryCheckSessions.ts': [[from, to]] }
    buildWorld(edits, EXTRA) // an anchor that no longer matches throws here: a broken mutant is an error, never a catch
    let red = false
    try { await aPendingStockApprovalIsNotPassedBy() } catch { red = true }
    if (red) console.log(`PASS mutant "${name}"`); else { failures.push(name); console.log(`FAIL mutant "${name}" survived`) }
  }
  if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1) }
  console.log('OK')
}
main().catch((error) => { console.error(error); process.exit(1) })
