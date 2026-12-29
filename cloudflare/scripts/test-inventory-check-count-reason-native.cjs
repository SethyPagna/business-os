'use strict'
// A count that differs from stock needs a reason (owner, 24 Dec), for an account that may see stock. Both submission writers, the real route, a real database.
// Each rule is also planted out (a mutant) and the scenario that guards it must then fail.
//
// Run: node scripts/test-inventory-check-count-reason-native.cjs
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { buildWorld, USERS, COUNTER } = require('./harness/count-tasks-world.cjs')
const { person } = require('./harness/inv-app.cjs')

const BRANCH = 1
const BLIND = person(95, 'employee', { ...COUNTER, inventory_check_show_stock: false })
// The harness seeds its users when it builds the world: one more, seeded the same way.
function addBlind(w) {
  w.raw.prepare('INSERT INTO roles(id,name,code,permissions) VALUES(?,?,?,?)').run([95, 'R95', BLIND.role_code, BLIND.role_permissions])
  w.raw.prepare('INSERT INTO users(id,username,name,password,role_id,permissions,organization_id,is_active) VALUES(?,?,?,?,?,?,?,1)').run([95, BLIND.username, BLIND.name, 'unused', 95, BLIND.permissions, BLIND.organization_id])
  w.raw.prepare("INSERT INTO user_sessions(user_id,token_hash,expires_at,last_seen_at) VALUES(?,?,'2099-01-01T00:00:00.000Z',CURRENT_TIMESTAMP)").run([95, createHash('sha256').update('token-95').digest('hex')])
  w.app.users.blind = BLIND
}
const world = (edits, lotCounts = 'on') => { const w = buildWorld(edits); w.app.setSwitch('ic_fix_stock', 'off'); w.app.setSwitch('ic_lot_counts', lotCounts); if (lotCounts === 'off') w.app.setSwitch('ic_wired', 'off'); addBlind(w); return w }
const withFixStock = (w) => { w.app.setSwitch('ic_fix_stock', 'on'); return w }
const qty = (w, product) =>w.row('SELECT COALESCE(SUM(quantity),0) AS q FROM branch_stock WHERE product_id=? AND branch_id=?', product, BRANCH).q
const written = (w) => ({ sessions: w.row('SELECT COUNT(*) AS n FROM inventory_check_sessions').n, items: w.row('SELECT COUNT(*) AS n FROM inventory_check_items').n })
const send = (w, who, lines, extra = { reasons: 1 }) => w.call(who, 'POST', '/api/inventory-checks/submissions', { branchId: BRANCH, requestId: w.rid('sub'), lines, ...extra })
const reasonsOf = (w) => w.rows('SELECT product_id,state,reason FROM inventory_check_items ORDER BY product_id').map((r) => [r.product_id, r.state, r.reason])
const plain = (w, product, by, note) => ({ productId: product, countedQuantity: qty(w, product) + by, seenQuantity: qty(w, product), ...(note ? { note } : {}) })

async function rule(w) {
  const before = written(w)
  const refused = await send(w, 'emp1', [plain(w, 100, 0), plain(w, 101, 2)])
  assert.equal(refused.status, 400, JSON.stringify(refused.json))
  assert.equal(refused.json.code, 'inventory_check_reason_required')
  assert.deepEqual(refused.json.productIds, [101])
  assert.deepEqual(written(w), before, 'the whole submission is refused: nothing is written, the matching line neither')
  assert.equal((await send(w, 'emp1', [plain(w, 100, 0), plain(w, 101, 2, 'Two found')])).status, 201)
  assert.deepEqual(reasonsOf(w), [[100, 'done', null], [101, 'issue', 'Two found']])
  assert.equal((await send(w, 'emp1', [{ ...plain(w, 100, 1), note: '   ' }])).status, 400, 'white space is no reason')
}
/** A count by received date: the total matches and a typed date does not, so it differs. */
async function dated(w) {
  const dates = w.rows('SELECT b.id AS id, s.quantity AS q FROM product_batches b JOIN branch_batch_stock s ON s.batch_id=b.id AND s.branch_id=1 WHERE b.variant_product_id=130 AND s.quantity>0 ORDER BY b.id')
  const lines = (note) => [{ productId: 130, countedQuantity: qty(w, 130), seenQuantity: qty(w, 130), lots: dates.map((d, i) => ({ batchId: d.id, scope: 'lot', counted: d.q + (i ? 1 : -1), seen: d.q })), ...(note ? { note } : {}) }]
  const before = written(w)
  const refused = await send(w, 'emp1', lines())
  assert.equal(refused.status, 400, JSON.stringify(refused.json)); assert.equal(refused.json.code, 'inventory_check_reason_required'); assert.deepEqual(written(w), before)
  assert.equal((await send(w, 'emp1', lines('Mixed shelf'))).status, 201)
}
/** An account that may not see stock is never asked (that would tell it): empty is taken, and its Done line holds no reason. */
async function blind(w) {
  assert.equal((await send(w, 'blind', [{ productId: 100, countedQuantity: 1 }])).status, 201)
  assert.equal((await send(w, 'blind', [{ productId: 101, countedQuantity: 1, note: 'Shelf was low' }])).status, 201)
  assert.deepEqual(reasonsOf(w), [[100, 'done', null], [101, 'done', null]])
}

/** A page without the mark is asked like every request: the leniency was for one release, which is past. */
async function unmarked(w) {
  const before = written(w)
  const refused = await send(w, 'emp1', [plain(w, 100, 0), plain(w, 101, 2)], {})
  assert.equal(refused.status, 400, JSON.stringify(refused.json))
  assert.equal(refused.json.code, 'inventory_check_reason_required')
  assert.deepEqual(refused.json.productIds, [101])
  assert.deepEqual(written(w), before)
  assert.equal((await send(w, 'emp1', [plain(w, 100, 0), plain(w, 101, 2, 'Two found')], {})).status, 201)
  assert.deepEqual(reasonsOf(w), [[100, 'done', null], [101, 'issue', 'Two found']])
}
/** Changing a figure asks no words: the page's Modify has no field for them. Approving asks the reason and the Note of a lower figure. */
async function changedByApprover(w) {
  const counted = qty(w, 101) - 2
  assert.equal((await send(w, 'blind', [{ productId: 101, countedQuantity: counted }], {})).status, 201)
  const id = w.row('SELECT session_id AS id FROM inventory_check_approvals').id
  assert.equal((await w.call('admin', 'POST', `/api/inventory-checks/sessions/${id}/approval/lines`, { productId: 101, action: 'modify', counted: counted + 1, requestId: w.rid('line') })).status, 200)
  const approve = (body) => w.call('admin', 'POST', `/api/inventory-checks/sessions/${id}/approval`, { decision: 'approve', requestId: w.rid('dec'), ...body })
  const unsaid = await approve({})
  assert.equal(unsaid.json.code, 'stock_reason_required', JSON.stringify(unsaid.json))
  const said = await approve({ choices: [{ productId: 101, stock_reason: 'Missing', note: 'Counted again' }] })
  assert.equal(said.status, 200, JSON.stringify(said.json))
  assert.equal(qty(w, 101), counted + 1)
}

async function main() {

  const failures = []
  const run = async (name, fn) => { try { await fn(); console.log(`PASS ${name}`) } catch (error) { failures.push(name); console.log(`FAIL ${name}\n     ${String(error && error.stack || error).split('\n').slice(0, 5).join('\n     ')}`) } }
  await run('old page, plain writer', () => unmarked(world(undefined, 'off')))
  await run('old page, lot writer', () => unmarked(world()))
  await run('an approver changes a figure with no words and approves it with a reason', () => changedByApprover(withFixStock(world())))
  await run('plain writer', () => rule(world(undefined, 'off')))
  await run('lot writer, one total', () => rule(world()))
  await run('lot writer, by received date', () => dated(world()))
  await run('blind, plain writer', () => blind(world(undefined, 'off')))
  await run('blind, lot writer', () => blind(world()))
  const file = 'lib/inventoryCheckSessions.ts'
  for (const [label, from, target] of [
    ['plain writer rule', "if (missing.length) fail(400, 'inventory_check_reason_required', { productIds: missing.map(item => item.line.productId) })", () => rule(world(planted, 'off'))],
    ['lot writer rule', "  if (unexplained.length) fail(400, 'inventory_check_reason_required', { productIds: unexplained })\n", () => rule(world(planted))],
  ]) {
    var planted = { [file]: [[from, '']] }
    let killed = false
    try { await target() } catch { killed = true }
    console.log(`${killed ? 'KILLED' : 'SURVIVED'} ${label}`); if (!killed) failures.push(`mutant: ${label}`)
  }
  for (const [label, edits, target] of [
    ['leniency in the plain writer', { [file]: [["baseline, matched, state, reason: state === 'issue' ? line.note : null", "baseline, matched, state, reason: state === 'issue' ? line.note ?? (body.reasons === 1 ? null : DEFAULT_COUNT_NOTE) : null"]] }, (edits) => unmarked(world(edits, 'off'))],
    ['leniency in the lot writer', { [file]: [["seen, matched, state, reason: state === 'issue' ? line.note : null", "seen, matched, state, reason: state === 'issue' ? line.note ?? (body.reasons === 1 ? null : DEFAULT_COUNT_NOTE) : null"]] }, (edits) => unmarked(world(edits))],
    ['leniency in the approver\'s change', { 'lib/inventoryCheckApprovals.ts': [['if (!parsed.note && (!line.reason', 'if (false && (!line.reason']] }, (edits) => changedByApprover(withFixStock(world(edits)))],
  ]) {
    let dead = false
    try { await target(edits) } catch (error) { if (/source edit must match once/.test(String(error && error.message))) throw error; dead = true }
    console.log(`${dead ? 'KILLED' : 'SURVIVED'} ${label}`); if (!dead) failures.push(`mutant: ${label}`)
  }
  if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1) }
  console.log('OK')
}
main().catch((error) => { console.error(error); process.exit(1) })
