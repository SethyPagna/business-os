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
const qty = (w, product) => w.row('SELECT COALESCE(SUM(quantity),0) AS q FROM branch_stock WHERE product_id=? AND branch_id=?', product, BRANCH).q
const written = (w) => ({ sessions: w.row('SELECT COUNT(*) AS n FROM inventory_check_sessions').n, items: w.row('SELECT COUNT(*) AS n FROM inventory_check_items').n })
const send = (w, who, lines) => w.call(who, 'POST', '/api/inventory-checks/submissions', { branchId: BRANCH, requestId: w.rid('sub'), lines, reasons: 1 })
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

/** For one release a page without the mark (it has no Reason field) is recorded as before, with the server's sentence. */
async function unmarked(w) {
  const answered = await w.call('emp1', 'POST', '/api/inventory-checks/submissions', { branchId: BRANCH, requestId: w.rid('sub'), lines: [plain(w, 100, 0), plain(w, 101, 2)] })
  assert.equal(answered.status, 201, JSON.stringify(answered.json))
  assert.deepEqual(reasonsOf(w), [[100, 'done', null], [101, 'issue', 'Count differs from stock']])
}

async function main() {

  const failures = []
  const run = async (name, fn) => { try { await fn(); console.log(`PASS ${name}`) } catch (error) { failures.push(name); console.log(`FAIL ${name}\n     ${String(error && error.stack || error).split('\n').slice(0, 5).join('\n     ')}`) } }
  await run('old page, plain writer', () => unmarked(world(undefined, 'off')))
  await run('old page, lot writer', () => unmarked(world()))
  await run('plain writer', () => rule(world(undefined, 'off')))
  await run('lot writer, one total', () => rule(world()))
  await run('lot writer, by received date', () => dated(world()))
  await run('blind, plain writer', () => blind(world(undefined, 'off')))
  await run('blind, lot writer', () => blind(world()))
  const file = 'lib/inventoryCheckSessions.ts'
  for (const [label, from, target] of [
    ['plain writer rule', "if (unexplained.length) fail(400, 'inventory_check_reason_required', { productIds: unexplained.map(item => item.line.productId) })\n  const now", () => rule(world(planted, 'off'))],
    ['lot writer rule', "  if (unexplained.length) fail(400, 'inventory_check_reason_required', { productIds: unexplained })\n", () => rule(world(planted))],
  ]) {
    var planted = { [file]: [[from, label === 'plain writer rule' ? 'const now' : '']] }
    let killed = false
    try { await target() } catch { killed = true }
    console.log(`${killed ? 'KILLED' : 'SURVIVED'} ${label}`); if (!killed) failures.push(`mutant: ${label}`)
  }
  let leniencyKilled = false
  try { await unmarked(world({ [file]: [['body.reasons === 1', 'true']] })) } catch { leniencyKilled = true }
  console.log((leniencyKilled ? 'KILLED' : 'SURVIVED') + ' leniency for a page without the mark'); if (!leniencyKilled) failures.push('mutant: leniency')
  if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1) }
  console.log('OK')
}
main().catch((error) => { console.error(error); process.exit(1) })
