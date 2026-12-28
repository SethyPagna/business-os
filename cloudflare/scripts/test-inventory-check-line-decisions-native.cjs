'use strict'
// Per-line decisions on a waiting count (migration 0316), on the REAL routes with the REAL stock writer over every migration:
//   POST /api/inventory-checks/sessions/:id/approval/lines   reject | modify | reopen one line, no stock moves
//   POST /api/inventory-checks/sessions/:id/approval         approve gains productIds (accept some lines); remaining leaves out rejected lines; close keeps its meaning
// Oracle: reject one line of three and approve the rest (the final status is approved, the rejected line's stock never moves, the counter's own figures are never changed); a modified line is applied
// as the variance (modified - seen) on the stock of the moment, floored at 0, never as an absolute Set; every refusal is a coded 4xx; a repeat is safe; the end of the approval is told ONCE.
// Mutants: every behaviour below is also replayed against a planted source edit of the engine (the MUTANTS table at the end; each edit must match once, and the scenarios it names must go red), so a
// reviewer can see for themselves that each assertion can fail.
// Run: node scripts/test-inventory-check-line-decisions-native.cjs
const explained = require('./harness/explained-counts.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createLotSetWorld } = require('./harness/lot_set_world.cjs')

// The world is rebuilt per run (sourceEdits plants a mutant in the modules it loads).
let w, planTier, mutated = false
const build = (sourceEdits) => { mutated = !!sourceEdits; w = createLotSetWorld({ admin: true, ...(sourceEdits ? { sourceEdits } : {}) }); planTier = w.load('lib/planTier.ts') }
const ON = { ic_simple: 'on', ic_fix_stock: 'on', ic_lot_counts: 'on', ic_wired: 'on' }
const alerts = []
globalThis[Symbol.for('business-os.review-alert.v1')] = { announce: async (_env, event) => { alerts.push(event) }, nameBeforeChange: async () => null }
const lot = (f, batch) => f.raw.prepare('SELECT quantity FROM branch_batch_stock WHERE batch_id=? AND branch_id=1').get(batch)?.quantity
const SCENARIOS = []
const scenario = (name, run) => SCENARIOS.push([name, run])
let counter = 0
const rid = () => `line-request-${String(++counter).padStart(5, '0')}`
const decide = (f, id, { __env, ...body }) => { planTier.__resetPlanTierCacheForTests(); return w.call(f, 'POST', `/api/inventory-checks/sessions/${id}/approval`, { requestId: rid(), ...body }, __env || {}) }
const line = (f, id, body, env = {}) => { planTier.__resetPlanTierCacheForTests(); return w.call(f, 'POST', `/api/inventory-checks/sessions/${id}/approval/lines`, { requestId: rid(), ...(body.action === 'modify' ? { note: 'Checked again' } : {}), ...body }, env) }
const decisionsOf = f => JSON.parse(f.raw.prepare('SELECT line_decisions_json AS j FROM inventory_check_approvals').get().j)
const approvalRow = f => f.raw.prepare('SELECT status,decided_by,closed_json,applying_request_id,applied_json FROM inventory_check_approvals').get()
const itemCounted = (f, productId) => ({ ...f.raw.prepare('SELECT counted_quantity AS c,baseline_quantity AS b FROM inventory_check_items WHERE product_id=?').get(productId) })
const movements = f => f.raw.prepare('SELECT COUNT(*) AS n FROM inventory_movements').get().n

/** Three products on one count by the REAL submission: product 1 on two dates (A=5 counted 3, B=4 counted 4), product 2 (5, counted 3), product 3 as one plain total (5, counted 2). The only other administrator is switched off. */
async function three() {
  const f = w.world({ switches: ON })
  w.seed(f, `INSERT INTO products(id,name,barcode,cost_price_usd,cost_price_khr,stock_quantity,is_active) VALUES(2,'Toner','TON',2,0,5,1),(3,'Cream','CRE',2,0,5,1);
    INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(2,1,5),(3,1,5);
    INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,batch_number,unit_cost_usd,is_active) VALUES(20,2,'T','T','2026-09-02',1,3,1),(30,3,'C','C','2026-09-02',1,3,1);
    INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(20,1,5),(30,1,5);
    UPDATE branch_batch_stock SET quantity=5 WHERE batch_id=10; UPDATE branch_batch_stock SET quantity=4 WHERE batch_id=11; UPDATE branch_stock SET quantity=9 WHERE product_id=1; UPDATE products SET stock_quantity=9 WHERE id=1`)
  f.raw.exec('UPDATE users SET is_active=0 WHERE id=8')
  const made = await w.call(f, 'POST', '/api/inventory-checks/submissions', explained({ branchId: 1, requestId: rid(), lines: [
    { productId: 1, lots: [{ batchId: 10, scope: 'lot', counted: 3, seen: 5 }, { batchId: 11, scope: 'lot', counted: 4, seen: 4 }] },
    { productId: 2, lots: [{ batchId: 20, scope: 'lot', counted: 3, seen: 5 }] },
    { productId: 3, countedQuantity: 2, seenQuantity: 5 }] }))
  assert.equal(made.status, 201, JSON.stringify(made.body))
  const id = f.raw.prepare('SELECT session_id FROM inventory_check_approvals').get().session_id
  assert.equal(f.raw.prepare('SELECT lines FROM inventory_check_approvals').get().lines, 3)
  alerts.length = 0
  return { f, id }
}
const sell = (f, batch, product, units) => w.seed(f, `UPDATE branch_batch_stock SET quantity=quantity-${units} WHERE batch_id=${batch}; UPDATE branch_stock SET quantity=quantity-${units} WHERE product_id=${product}; UPDATE products SET stock_quantity=stock_quantity-${units} WHERE id=${product}`)

const STATES_FILE = path.join(__dirname, 'fixtures/inventory-check-approval-states.json')
/** One real answer of the Worker with what differs between runs fixed (times, the session id, the claim key), so it can be recorded and compared. */
const normalised = (body, id) => JSON.parse(JSON.stringify(body).split(id).join('session-1').replace(/\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(\.\d+)?Z?/g, '2026-11-18T00:00:00.000Z').replace(/"applying_request_id":"[^"]*"/g, '"applying_request_id":"claim-key"').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'uuid'))
const detail = async (f, id) => { const r = await w.call(f, 'GET', `/api/inventory-checks/sessions/${id}`); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body }

function define() {
  scenario('reject one line of three, approve the rest: the final status is approved, the rejected line never moves, the counter\'s figures are never changed, the end is told once', async () => {
    const { f, id } = await three()
    const before = { p2: itemCounted(f, 2), movements: movements(f) }
    const rejected = await line(f, id, { productId: 2, action: 'reject', note: 'Recount tomorrow' })
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body)); assert.equal(rejected.body.done, false); assert.equal(rejected.body.remaining, 2); assert.deepEqual(rejected.body.line, { productId: 2, action: 'reject' })
    assert.equal(rejected.body.approval.status, 'pending'); assert.deepEqual(Object.keys(rejected.body.approval.line_decisions), ['2']); assert.equal(rejected.body.approval.line_decisions[2].decision, 'reject'); assert.equal(rejected.body.approval.line_decisions[2].note, 'Recount tomorrow')
    assert.deepEqual(itemCounted(f, 2), before.p2, 'the counter\'s own figures are never changed'); assert.equal(movements(f), before.movements, 'no stock moved'); assert.equal(lot(f, 20), 5)
    assert.equal(alerts.length, 0, 'no alert per line')
    const done = await decide(f, id, { decision: 'approve' })
    assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(done.body.done, true); assert.equal(done.body.approval.status, 'approved')
    assert.deepEqual({ A: lot(f, 10), B: lot(f, 11), toner: lot(f, 20), cream: lot(f, 30) }, { A: 3, B: 4, toner: 5, cream: 2 }, 'products 1 and 3 applied, the rejected product 2 untouched')
    assert.deepEqual(Object.keys(done.body.approval.applied_lines).sort(), ['1', '3'])
    assert.equal(alerts.length, 1, 'one alert when the approval ends'); assert.equal(alerts[0].kind, 'approved'); assert.deepEqual(alerts[0].summary, { applied: 2, rejected: 1 })
    const events = f.raw.prepare("SELECT action,product_id FROM inventory_check_events WHERE request_id LIKE 'line-request-%' AND action='observe' ORDER BY id").all()
    assert.ok(events.some(event => event.product_id === 2), 'the decision is an audit event on the product')
  })

  scenario('modify 3 -> 4 with a sale between the count and the approval: the result is now + 4 - seen, never the absolute 4', async () => {
    const { f, id } = await three()
    // A figure the counter gave no reason for is never changed without saying why, whatever the page sends.
    for (const mark of [{ reasons: 1 }, {}]) assert.equal((await line(f, id, { productId: 2, action: 'modify', ...mark, note: null, lots: [{ batchId: 20, counted: 4 }] })).body.code, 'inventory_check_reason_required')
    const modified = await line(f, id, { productId: 2, action: 'modify', lots: [{ batchId: 20, counted: 4 }] })
    assert.equal(modified.status, 200, JSON.stringify(modified.body)); assert.deepEqual(modified.body.approval.line_decisions[2].lots, [{ batchId: 20, counted: 4 }]); assert.equal(modified.body.remaining, 3)
    assert.deepEqual(itemCounted(f, 2), { c: 3, b: 5 }, 'the counter\'s figure stays 3')
    sell(f, 20, 2, 1) // live 4
    const done = await decide(f, id, { decision: 'approve' })
    assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(done.body.done, true)
    assert.equal(lot(f, 20), 3, 'live 4 + (4 - 5) = 3; an absolute Set would write 4, the counter\'s 3 would write 2')
    const movement = f.raw.prepare("SELECT reason FROM inventory_movements WHERE product_id=2").get()
    assert.equal(movement.reason.split(' (Set')[0], 'Inventory check approved: modified to 4 (counted 3)', 'the movement says modified, with the approver\'s figure and the counter\'s')
    const landed = JSON.parse(f.raw.prepare("SELECT after_json AS j FROM inventory_check_events WHERE product_id=2 AND json_extract(after_json,'$.approval')='applied'").get().j)
    assert.deepEqual({ counted: landed.counted_quantity, modified: landed.modified, to: landed.modified_counted_quantity, lot: landed.lots[0].counted, was: landed.lots[0].was }, { counted: 3, modified: true, to: 4, lot: 4, was: 3 }, 'the applied event agrees with the movement: the counter\'s 3, modified to 4')
    const plain = JSON.parse(f.raw.prepare("SELECT after_json AS j FROM inventory_check_events WHERE product_id=1 AND json_extract(after_json,'$.approval')='applied'").get().j)
    assert.deepEqual({ modified: plain.modified, to: plain.modified_counted_quantity, counted: plain.counted_quantity }, { modified: undefined, to: undefined, counted: 7 }, 'an unmodified line keeps the plain records (its counter total: A 3 + B 4)')
  })

  scenario('a modified line is floored at 0 on live stock, and a dated line is modified by its own dates only', async () => {
    const { f, id } = await three()
    assert.equal((await line(f, id, { productId: 2, action: 'modify', lots: [{ batchId: 20, counted: 0 }] })).status, 200)
    sell(f, 20, 2, 4) // live 1; wanted 1 + 0 - 5 = -4
    assert.equal((await line(f, id, { productId: 3, action: 'reject' })).status, 200)
    const dated = await line(f, id, { productId: 1, action: 'modify', lots: [{ batchId: 10, counted: 4 }] })
    assert.equal(dated.status, 200, JSON.stringify(dated.body)); assert.deepEqual(dated.body.approval.line_decisions[1].lots, [{ batchId: 10, counted: 4 }])
    const done = await decide(f, id, { decision: 'approve' })
    assert.equal(done.status, 200, JSON.stringify(done.body)); assert.equal(done.body.done, true)
    assert.equal(lot(f, 20), 0, 'floored at 0')
    assert.equal(f.raw.prepare("SELECT reason FROM inventory_movements WHERE product_id=2").get().reason.split(' (Set')[0], 'Inventory check approved: modified to 0 (counted 3)', 'a line modified to 0 says modified to 0, not counted 0')
    const landed = JSON.parse(f.raw.prepare("SELECT after_json AS j FROM inventory_check_events WHERE product_id=2 AND json_extract(after_json,'$.approval')='applied'").get().j)
    assert.deepEqual({ counted: landed.counted_quantity, to: landed.modified_counted_quantity, clamped: landed.clamped }, { counted: 3, to: 0, clamped: true })
    const plainMovement = f.raw.prepare("SELECT reason FROM inventory_movements WHERE product_id=1 AND reason LIKE 'Inventory check approved:%'").get()
    assert.match(plainMovement.reason, /^Inventory check approved: modified to 4 \(counted 3\)/, 'a dated line modified on one date says so for that date')
    assert.deepEqual({ A: lot(f, 10), B: lot(f, 11), cream: lot(f, 30) }, { A: 4, B: 4, cream: 5 }, 'date A from its modified 4 (5 + 4 - 5), B untouched, the rejected product 3 untouched')
  })

  scenario('accept some lines with productIds: only those are applied, the approval stays open, a later accept of the rest ends it; a rejected or unknown id is refused', async () => {
    const { f, id } = await three()
    assert.equal((await line(f, id, { productId: 3, action: 'reject' })).status, 200)
    const refusedRejected = await decide(f, id, { decision: 'approve', productIds: [3] })
    assert.equal(refusedRejected.status, 409); assert.equal(refusedRejected.body.code, 'inventory_check_line_rejected')
    const unknown = await decide(f, id, { decision: 'approve', productIds: [99] })
    assert.equal(unknown.status, 404); assert.equal(unknown.body.code, 'inventory_check_line_not_found')
    for (const bad of [[], [0], [1.5], ['1'], [1, 1], 'x']) { const refused = await decide(f, id, { decision: 'approve', productIds: bad }); assert.equal(refused.status, 400, JSON.stringify(bad)); assert.match(refused.body.code, /^inventory_check_(product_ids_required|invalid_id)$/) }
    assert.equal((await decide(f, id, { decision: 'reject', productIds: [1] })).status, 400, 'only an approve names lines')
    const accepted = await decide(f, id, { decision: 'approve', productIds: [2] })
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body)); assert.equal(accepted.body.done, true, 'what this request asked for is applied'); assert.equal(accepted.body.approval.status, 'pending', 'but product 1 is still open')
    assert.deepEqual({ toner: lot(f, 20), A: lot(f, 10) }, { toner: 3, A: 5 }); assert.equal(alerts.length, 0)
    const again = await decide(f, id, { decision: 'approve', productIds: [2] })
    assert.equal(again.status, 200); assert.equal(again.body.applied, 0, 'a repeat of an accept whose line is applied writes nothing'); assert.equal(lot(f, 20), 3)
    const rest = await decide(f, id, { decision: 'approve' })
    assert.equal(rest.status, 200, JSON.stringify(rest.body)); assert.equal(rest.body.approval.status, 'approved'); assert.equal(lot(f, 10), 3)
    assert.equal(alerts.length, 1); assert.deepEqual(alerts[0].summary, { applied: 2, rejected: 1 })
  })

  scenario('reopen puts a rejected or modified line back; rejecting every line ends the approval as rejected by the approver (told once); the last reject after an apply ends it approved', async () => {
    const { f, id } = await three()
    assert.equal((await line(f, id, { productId: 2, action: 'reject' })).status, 200)
    const reopened = await line(f, id, { productId: 2, action: 'reopen' })
    assert.equal(reopened.status, 200, JSON.stringify(reopened.body)); assert.deepEqual(decisionsOf(f), {}); assert.equal(reopened.body.remaining, 3)
    const notDecided = await line(f, id, { productId: 2, action: 'reopen' })
    assert.equal(notDecided.status, 409); assert.equal(notDecided.body.code, 'inventory_check_line_not_decided')
    const twice = await line(f, id, { productId: 2, action: 'reject' }); assert.equal(twice.status, 200)
    assert.equal((await line(f, id, { productId: 2, action: 'reject' })).body.code, 'inventory_check_line_already_rejected')
    assert.equal((await line(f, id, { productId: 1, action: 'reject' })).status, 200)
    const last = await line(f, id, { productId: 3, action: 'reject', note: 'All wrong' })
    assert.equal(last.status, 200, JSON.stringify(last.body)); assert.equal(last.body.done, true); assert.equal(last.body.approval.status, 'rejected'); assert.equal(approvalRow(f).decided_by, 7, 'a person, not "replaced"')
    assert.equal(last.body.approval.replaced, undefined)
    assert.equal(alerts.length, 1); assert.equal(alerts[0].kind, 'rejected'); assert.equal(alerts[0].reason, 'All wrong'); assert.deepEqual(alerts[0].summary, { applied: 0, rejected: 3 })
    assert.equal((await line(f, id, { productId: 3, action: 'reopen' })).body.code, 'inventory_check_approval_decided', 'a decided approval never changes')
    assert.deepEqual({ A: lot(f, 10), toner: lot(f, 20), cream: lot(f, 30) }, { A: 5, toner: 5, cream: 5 })
    // after an apply: accept product 1, reject the other two: the last reject ends it approved
    const { f: g, id: gid } = await three()
    assert.equal((await decide(g, gid, { decision: 'approve', productIds: [1] })).body.approval.status, 'pending')
    assert.equal((await line(g, gid, { productId: 2, action: 'reject' })).status, 200)
    const end = await line(g, gid, { productId: 3, action: 'reject' })
    assert.equal(end.status, 200, JSON.stringify(end.body)); assert.equal(end.body.approval.status, 'approved'); assert.equal(end.body.done, true)
    assert.equal(alerts.length, 1); assert.equal(alerts[0].kind, 'approved'); assert.deepEqual(alerts[0].summary, { applied: 1, rejected: 2 })
  })

  scenario('a line already applied, or being applied, can never be decided; a close keeps its meaning and leaves rejected lines out of what it did not apply', async () => {
    const { f, id } = await three()
    const first = await decide(f, id, { decision: 'approve', productIds: [1] })
    assert.equal(first.status, 200, JSON.stringify(first.body))
    const applied = await line(f, id, { productId: 1, action: 'reject' })
    assert.equal(applied.status, 409); assert.equal(applied.body.code, 'inventory_check_line_applied')
    assert.equal((await line(f, id, { productId: 2, action: 'reject' })).status, 200)
    f.raw.prepare("UPDATE inventory_check_approvals SET plan_json=?").run(JSON.stringify({ 3: { lot: 30, scope: 'lot', counted: 2, seen: 5 } }))
    const planned = await line(f, id, { productId: 3, action: 'modify', counted: 1 })
    assert.equal(planned.status, 409); assert.equal(planned.body.code, 'inventory_check_line_in_progress')
    f.raw.prepare("UPDATE inventory_check_approvals SET plan_json='{}'").run()
    const closed = await decide(f, id, { decision: 'close' })
    assert.equal(closed.status, 200, JSON.stringify(closed.body)); assert.equal(closed.body.approval.status, 'approved')
    assert.deepEqual(closed.body.approval.closed, { lines: { 3: 'inventory_check_not_applied' } }, 'the rejected line 2 is a decision, not a line left unapplied')
    assert.equal(alerts.length, 1); assert.equal(alerts[0].kind, 'approved')
  })

  scenario('a rejected line no longer waits for approval (the Waiting filter, the row tag, the Fix stock hold); a modified line still waits; reopening makes it wait again', async () => {
    const { f, id } = await three()
    const sessions = w.load('lib/inventoryCheckSessions.ts')
    const waits = productId => sessions.lineWaitsForApproval(f.db, id, productId)
    assert.deepEqual([await waits(1), await waits(2), await waits(3)], [true, true, true])
    assert.equal((await line(f, id, { productId: 2, action: 'reject' })).status, 200)
    assert.deepEqual([await waits(1), await waits(2), await waits(3)], [true, false, true])
    assert.equal(await sessions.productWaitsForApproval(f.db, 2, 1), false); assert.equal(await sessions.productWaitsForApproval(f.db, 1, 1), true)
    assert.equal((await line(f, id, { productId: 3, action: 'modify', counted: 1 })).status, 200)
    assert.equal(await waits(3), true, 'a modified line is still waiting to be applied')
    assert.equal((await line(f, id, { productId: 2, action: 'reopen' })).status, 200)
    assert.equal(await waits(2), true)
  })

  scenario('every refusal is a coded 4xx: shape, figures, note, dates, permissions, state, a repeat with other input', async () => {
    const { f, id } = await three()
    const bad = async (body, status, code) => { const r = await line(f, id, body); assert.equal(r.status, status, JSON.stringify([body, r.body])); assert.equal(r.body.code, code, JSON.stringify(body)) }
    await bad({ productId: 2, action: 'bogus' }, 400, 'inventory_check_invalid_action')
    await bad({ productId: 0, action: 'reject' }, 400, 'inventory_check_invalid_id')
    await bad({ productId: 2, action: 'reject', note: 'x'.repeat(501) }, 400, 'inventory_check_invalid_note')
    await bad({ productId: 2, action: 'reject', counted: 1 }, 400, 'inventory_check_invalid_request')
    await bad({ productId: 2, action: 'modify' }, 400, 'inventory_check_quantity_required')
    await bad({ productId: 2, action: 'modify', counted: -1 }, 400, 'inventory_check_invalid_quantity')
    await bad({ productId: 2, action: 'modify', counted: 2.5 }, 400, 'inventory_check_target_not_whole')
    await bad({ productId: 2, action: 'modify', counted: '4' }, 400, 'inventory_check_invalid_quantity')
    await bad({ productId: 3, action: 'modify', lots: [{ batchId: 30, counted: 4 }] }, 400, 'inventory_check_lots_not_allowed')
    await bad({ productId: 2, action: 'modify', counted: 4 }, 400, 'inventory_check_lots_required')
    await bad({ productId: 1, action: 'modify', counted: 4 }, 400, 'inventory_check_lots_required')
    await bad({ productId: 1, action: 'modify', lots: [{ batchId: 99, counted: 4 }] }, 400, 'inventory_check_line_date_not_counted')
    await bad({ productId: 3, action: 'modify', counted: 5 }, 409, 'inventory_check_modify_matches_seen')
    await bad({ productId: 2, action: 'modify', lots: [{ batchId: 20, counted: 5 }] }, 409, 'inventory_check_modify_matches_seen')
    await bad({ productId: 77, action: 'reject' }, 404, 'inventory_check_line_not_found')
    await bad({ action: 'reject' }, 400, 'inventory_check_invalid_id')
    const noId = await w.call(f, 'POST', `/api/inventory-checks/sessions/${id}/approval/lines`, { productId: 2, action: 'reject' }); assert.equal(noId.status, 400); assert.equal(noId.body.code, 'inventory_check_request_id_required')
    const missing = await w.call(f, 'POST', '/api/inventory-checks/sessions/nope/approval/lines', { requestId: rid(), productId: 2, action: 'reject' }); assert.equal(missing.status, 404)
    assert.equal(f.raw.prepare("SELECT COUNT(*) AS n FROM inventory_check_events WHERE action='observe' AND request_id LIKE 'line-request-%'").get().n, 3, 'only the three submission events; no refusal wrote anything')
    assert.deepEqual(decisionsOf(f), {})
    // a repeat is safe, the same id with other input is refused
    const key = rid()
    const one = await w.call(f, 'POST', `/api/inventory-checks/sessions/${id}/approval/lines`, { requestId: key, productId: 2, action: 'reject' })
    assert.equal(one.status, 200)
    const eventsAfter = f.raw.prepare('SELECT COUNT(*) AS n FROM inventory_check_events').get().n
    const replay = await w.call(f, 'POST', `/api/inventory-checks/sessions/${id}/approval/lines`, { requestId: key, productId: 2, action: 'reject' })
    assert.equal(replay.status, 200); assert.equal(replay.body.replayed, true); assert.equal(f.raw.prepare('SELECT COUNT(*) AS n FROM inventory_check_events').get().n, eventsAfter, 'a replay writes nothing')
    const reused = await w.call(f, 'POST', `/api/inventory-checks/sessions/${id}/approval/lines`, { requestId: key, productId: 3, action: 'reject' })
    assert.equal(reused.status, 409); assert.equal(reused.body.code, 'inventory_check_request_reused')
  })

  scenario('permissions: reject needs approve-counts; modify also needs Inventory adjust at Full and not one\'s own count while another approver exists', async () => {
    const lacking = await three()
    lacking.f.raw.exec("UPDATE roles SET code='employee',permissions='{\"inventory_checks\":true,\"inventory_check_show_stock\":true}' WHERE id=1")
    for (const body of [{ productId: 2, action: 'reject' }, { productId: 2, action: 'modify', lots: [{ batchId: 20, counted: 4 }] }, { productId: 2, action: 'reopen' }]) {
      const refused = await line(lacking.f, lacking.id, body)
      assert.ok([403].includes(refused.status), JSON.stringify([body, refused])); assert.ok(['inventory_check_approve_required', 'inventory_check_authority_changed'].includes(refused.body.code), refused.body.code)
    }
    const noAdjust = await three()
    noAdjust.f.raw.exec("UPDATE roles SET code='employee',permissions='{\"inventory_checks\":true,\"inventory_check_show_stock\":true,\"inventory_check_approve\":true,\"inventory\":\"view\"}' WHERE id=1")
    const modify = await line(noAdjust.f, noAdjust.id, { productId: 2, action: 'modify', lots: [{ batchId: 20, counted: 4 }] })
    assert.equal(modify.status, 403, JSON.stringify(modify.body)); assert.ok(['inventory_check_adjust_required', 'inventory_check_authority_changed'].includes(modify.body.code), modify.body.code)
    const own = await three()
    own.f.raw.exec('UPDATE users SET is_active=1 WHERE id=8')
    const self = await line(own.f, own.id, { productId: 2, action: 'modify', lots: [{ batchId: 20, counted: 4 }] })
    assert.equal(self.status, 403, JSON.stringify(self.body)); assert.equal(self.body.code, 'inventory_check_self_approval')
    assert.equal((await line(own.f, own.id, { productId: 2, action: 'reject' })).status, 200, 'rejecting one\'s own count is not an approval')
    assert.deepEqual(decisionsOf(lacking.f), {}); assert.deepEqual(decisionsOf(noAdjust.f), {})
  })

  scenario('a decision that lands between an approve\'s read and its claim is never ignored: the claim is refused (409) and the repeat applies the new figure', async () => {
    const { f, id } = await three()
    f.control.beforeMatch = statements => statements.some(statement => /UPDATE inventory_check_approvals SET applying_request_id/.test(statement.sql))
    f.control.before = raw => { raw.prepare("UPDATE inventory_check_approvals SET line_decisions_json=?").run(JSON.stringify({ 2: { decision: 'modify', lots: [{ batchId: 20, counted: 4 }], by: 7, at: 'x' } })) }
    const raced = await decide(f, id, { decision: 'approve' })
    assert.equal(raced.status, 409, JSON.stringify(raced.body)); assert.equal(raced.body.code, 'inventory_check_conflict')
    assert.deepEqual({ toner: lot(f, 20), A: lot(f, 10) }, { toner: 5, A: 5 }, 'nothing was applied from the figures the stale read held')
    const repeat = await decide(f, id, { decision: 'approve' })
    assert.equal(repeat.status, 200, JSON.stringify(repeat.body)); assert.equal(lot(f, 20), 4, 'the modified figure 4 (5 + 4 - 5)')
  })


  // Low 1: an approval whose last open line a newer count replaced, after the approver rejected another line, ends as that approver's rejection.
  scenario('a newer count replaces the last open line after a person rejected another: the end is that person\'s rejection (never "replaced"), told once with the rejected line; with no rejected line it is still the system\'s', async () => {
    const { f, id } = await three()
    assert.equal((await line(f, id, { productId: 2, action: 'reject', note: 'Recount' })).status, 200)
    alerts.length = 0
    const newer = await w.call(f, 'POST', '/api/inventory-checks/submissions', explained({ branchId: 1, requestId: rid(), lines: [
      { productId: 1, lots: [{ batchId: 10, scope: 'lot', counted: 5, seen: 5 }, { batchId: 11, scope: 'lot', counted: 4, seen: 4 }] }, { productId: 3, countedQuantity: 5, seenQuantity: 5 }] }))
    assert.equal(newer.status, 201, JSON.stringify(newer.body))
    const row = f.raw.prepare('SELECT status,decided_by,decided_by_name,decision_note,closed_json,superseded_json FROM inventory_check_approvals WHERE session_id=?').get(id)
    assert.deepEqual({ status: row.status, by: row.decided_by, note: row.decision_note }, { status: 'rejected', by: 7, note: null }, 'rejected by the approver who rejected the line, with no "replaced" note')
    assert.equal(row.decided_by_name, decisionsOf(f)[2].by_name); assert.deepEqual(Object.keys(JSON.parse(row.superseded_json)).sort(), ['1', '3'])
    assert.equal(alerts.length, 1, 'told once'); assert.equal(alerts[0].kind, 'rejected'); assert.equal(alerts[0].by, row.decided_by_name, 'named: the approver who rejected, not the submitter'); assert.equal(alerts[0].reason, null, 'no "Replaced by a newer count" reason'); assert.deepEqual(alerts[0].summary, { applied: 0, rejected: 1 })
    const detail = await w.call(f, 'GET', `/api/inventory-checks/sessions/${id}`)
    assert.equal(detail.body.approval.replaced, undefined, 'the page does not read it as replaced')
    // control: nobody rejected anything, every line replaced: the system ends it
    const control = await three()
    await w.call(control.f, 'POST', '/api/inventory-checks/submissions', explained({ branchId: 1, requestId: rid(), lines: [
      { productId: 1, lots: [{ batchId: 10, scope: 'lot', counted: 5, seen: 5 }, { batchId: 11, scope: 'lot', counted: 4, seen: 4 }] }, { productId: 2, lots: [{ batchId: 20, scope: 'lot', counted: 5, seen: 5 }] }, { productId: 3, countedQuantity: 5, seenQuantity: 5 }] }))
    const system = control.f.raw.prepare('SELECT status,decided_by,decision_note FROM inventory_check_approvals WHERE session_id=?').get(control.id)
    assert.deepEqual({ ...system }, { status: 'rejected', decided_by: null, decision_note: 'Replaced by a newer count' })
    assert.deepEqual({ by: alerts.at(-1).by, reason: alerts.at(-1).reason, kind: alerts.at(-1).kind }, { by: undefined, reason: 'Replaced by a newer count', kind: 'rejected' }, 'the end of the system names nobody')
  })

  // Finding 2 of the C2 review: the claim stays after a partial accept, and the projection says which lines it is applying. The frontend tests read the states recorded below.
  scenario('planned_lines names the lines a claim has planned or part-written, nothing else, and the Worker accepts a decision on exactly the others; the answers are recorded for the page tests', async () => {
    const { f, id } = await three()
    const states = { pending: normalised(await detail(f, id), id) }
    const first = await decide(f, id, { decision: 'approve', productIds: [1] })
    assert.equal(first.status, 200, JSON.stringify(first.body)); assert.equal(first.body.approval.applying, true, 'the claim stays after a partial accept'); assert.ok(first.body.approval.applying_request_id)
    assert.deepEqual(first.body.approval.planned_lines, [], 'nothing is planned once the accepted line has landed')
    const afterAccept = await detail(f, id)
    assert.deepEqual(normalised(afterAccept.approval, id), normalised(first.body.approval, id), 'the answer and a read of the session carry the same approval')
    states.accepted_one = { ...normalised(afterAccept, id), answer: { applied: first.body.applied, remaining: first.body.remaining, done: first.body.done } }
    assert.equal((await line(f, id, { productId: 2, action: 'reject' })).status, 200, 'a line other than the accepted one still takes a decision')
    assert.equal((await line(f, id, { productId: 3, action: 'modify', counted: 4 })).status, 200)
    // a plan key of a plain line: planned, and refused as in progress
    f.raw.prepare('UPDATE inventory_check_approvals SET plan_json=?').run(JSON.stringify({ 3: { lot: 30, scope: 'lot', counted: 4, seen: 5 } }))
    const planned = await detail(f, id)
    assert.deepEqual(planned.approval.planned_lines, [3]); assert.equal(planned.approval.line_decisions[3].decision, 'modify')
    assert.equal((await line(f, id, { productId: 3, action: 'reject' })).body.code, 'inventory_check_line_in_progress')
    assert.equal((await line(f, id, { productId: 2, action: 'reopen' })).status, 200, 'an unplanned line can be reopened under the claim')
    // a plan key of a dated line ("<product>:<batch>") and a received date already written: the product is held either way
    f.raw.prepare('UPDATE inventory_check_approvals SET plan_json=?').run(JSON.stringify({ '2:20': { lot: 20, scope: 'lot', counted: 3, seen: 5 } }))
    assert.deepEqual((await detail(f, id)).approval.planned_lines, [2]); assert.equal((await line(f, id, { productId: 2, action: 'reject' })).body.code, 'inventory_check_line_in_progress')
    f.raw.prepare('UPDATE inventory_check_approvals SET plan_json=?,applied_json=?').run('{}', JSON.stringify({ ...JSON.parse(approvalRow(f).applied_json), units: { '2:20': { before: 5, after: 3, at: new Date().toISOString() } } }))
    assert.deepEqual((await detail(f, id)).approval.planned_lines, [2], 'a part-written product is held although the plan is empty')
    assert.equal((await line(f, id, { productId: 2, action: 'reject' })).body.code, 'inventory_check_line_in_progress')
    // another approver's claim: the viewer sees the lines it planned and holds no key
    const { f: g, id: gid } = await three()
    assert.equal((await line(g, gid, { productId: 2, action: 'reject' })).status, 200)
    assert.equal((await line(g, gid, { productId: 1, action: 'modify', lots: [{ batchId: 10, counted: 4 }] })).status, 200)
    assert.equal((await line(g, gid, { productId: 3, action: 'modify', counted: 4 })).status, 200)
    states.decided_dated = normalised(await detail(g, gid), gid)
    g.raw.prepare("UPDATE inventory_check_approvals SET applying_request_id='other-claim-04',applying_by=8,applying_at=?,plan_json=?").run(new Date().toISOString(), JSON.stringify({ 3: { lot: 30, scope: 'lot', counted: 2, seen: 5 } }))
    const other = await detail(g, gid)
    assert.deepEqual([other.approval.applying, other.approval.applying_request_id, other.approval.planned_lines], [true, undefined, [3]])
    states.claimed_by_other = normalised(other, gid)
    // a plan entry that is not a whole plan holds nothing, for the projection and for the decision check alike
    g.raw.prepare('UPDATE inventory_check_approvals SET plan_json=?').run(JSON.stringify({ 3: { lot: 30 }, 2: 'x' }))
    assert.deepEqual((await detail(g, gid)).approval.planned_lines, [], 'malformed plan entries are skipped')
    assert.equal((await line(g, gid, { productId: 3, action: 'reopen' })).status, 200, 'and the Worker takes a decision on a line whose plan entry is malformed')
    // the other states the panel meets, from the real routes; each is recorded and compared with the file
    const answers = { accept: normalised(first.body, id) }
    {
      // the claim holder's own part-written line: a Free-plan request writes one date and stops
      const { f: h, id: hid } = await three()
      assert.equal((await line(h, hid, { productId: 1, action: 'modify', lots: [{ batchId: 10, counted: 3 }, { batchId: 11, counted: 2 }] })).status, 200)
      const partial = await decide(h, hid, { decision: 'approve', productIds: [1], __env: { PLAN_TIER: 'free' } })
      assert.equal(partial.status, 200, JSON.stringify(partial.body)); assert.equal(partial.body.done, false)
      const held = await detail(h, hid)
      assert.deepEqual(held.approval.planned_lines, [1]); assert.ok(held.approval.applying_request_id, 'the claim holder sees the key')
      assert.equal((await line(h, hid, { productId: 1, action: 'reject' })).body.code, 'inventory_check_line_in_progress')
      states.part_written = normalised(held, hid)
      const resumed = await decide(h, hid, { decision: 'approve', productIds: [1] })
      assert.equal(resumed.status, 200, JSON.stringify(resumed.body)); assert.equal(resumed.body.done, true, 'Accept again with the same productIds finishes the line')
      answers.accept_resumed = normalised(resumed.body, hid)
    }
    {
      // a claim whose holder is gone: Accept on another line takes it over
      const { f: t, id: tid } = await three()
      t.raw.prepare("UPDATE inventory_check_approvals SET applying_request_id='gone-claim-0001',applying_by=8,applying_at=?,plan_json=?").run(new Date().toISOString(), JSON.stringify({ 3: { lot: 30, scope: 'lot', counted: 2, seen: 5 } }))
      states.before_takeover = normalised(await detail(t, tid), tid)
      assert.deepEqual(states.before_takeover.approval.planned_lines, [3]); assert.equal(states.before_takeover.approval.applying_request_id, undefined, 'the holder is another approver')
      const takeKey = rid()
      const took = await decide(t, tid, { decision: 'approve', productIds: [2], requestId: takeKey })
      assert.equal(took.status, 200, JSON.stringify(took.body)); assert.equal(took.body.takeover, true)
      states.taken_over = { ...normalised(await detail(t, tid), tid), answer: { applied: took.body.applied, remaining: took.body.remaining, done: took.body.done, takeover: took.body.takeover } }
      answers.takeover = normalised(took.body, tid)
      // the page repeats the same accept of line 2 under the same request id: the repeat writes line 2, and is not a takeover
      const repeated = await decide(t, tid, { decision: 'approve', productIds: [2], requestId: takeKey })
      assert.equal(repeated.status, 200, JSON.stringify(repeated.body)); assert.equal(repeated.body.takeover, undefined); assert.equal(repeated.body.done, true)
      assert.deepEqual(Object.keys(repeated.body.approval.applied_lines), ['2'], 'only the accepted line 2 is applied; line 3 was never written')
      answers.takeover_repeat = normalised(repeated.body, tid)
    }
    {
      // closed after one accepted line: the applied line stays, the rest are recorded as not applied
      const { f: c, id: cid } = await three()
      assert.equal((await decide(c, cid, { decision: 'approve', productIds: [1] })).status, 200)
      const closed = await decide(c, cid, { decision: 'close' })
      assert.equal(closed.status, 200, JSON.stringify(closed.body))
      states.closed = normalised(await detail(c, cid), cid)
      answers.close = normalised(closed.body, cid)
    }
    {
      // a line rejected, the rest approved: approved
      const { f: r, id: rejectedId } = await three()
      assert.equal((await line(r, rejectedId, { productId: 2, action: 'reject' })).status, 200)
      assert.equal((await decide(r, rejectedId, { decision: 'approve' })).status, 200)
      states.approved_with_rejected = normalised(await detail(r, rejectedId), rejectedId)
    }
    {
      // every line applied
      const { f: a, id: aid } = await three()
      const all = await decide(a, aid, { decision: 'approve' })
      assert.equal(all.status, 200, JSON.stringify(all.body)); assert.equal(all.body.done, true)
      states.fully_applied = normalised(await detail(a, aid), aid)
      answers.approve_all = normalised(all.body, aid)
    }
    {
      // a newer count of an open product replaces its line
      const { f: s, id: sid } = await three()
      assert.equal((await decide(s, sid, { decision: 'approve', productIds: [1] })).status, 200)
      const newer = await w.call(s, 'POST', '/api/inventory-checks/submissions', explained({ branchId: 1, requestId: rid(), lines: [{ productId: 3, countedQuantity: 4, seenQuantity: 5 }] }))
      assert.equal(newer.status, 201, JSON.stringify(newer.body))
      const replaced = await detail(s, sid)
      assert.ok(replaced.approval.superseded && replaced.approval.superseded['3'], 'line 3 is replaced')
      states.replaced_line = normalised(replaced, sid)
    }
    {
      // the answer of each line decision, with its `line` field
      const { f: l, id: lid } = await three()
      const modified = await line(l, lid, { productId: 3, action: 'modify', counted: 4 }); assert.deepEqual(modified.body.line, { productId: 3, action: 'modify' })
      const rejected = await line(l, lid, { productId: 2, action: 'reject' }); assert.deepEqual(rejected.body.line, { productId: 2, action: 'reject' })
      const reopened = await line(l, lid, { productId: 2, action: 'reopen' }); assert.deepEqual(reopened.body.line, { productId: 2, action: 'reopen' })
      answers.modify = normalised(modified.body, lid); answers.reject = normalised(rejected.body, lid); answers.reopen = normalised(reopened.body, lid)
    }
    // an approval nobody claimed has no planned_lines at all
    assert.equal(states.pending.approval.applying, undefined); assert.equal(states.pending.approval.planned_lines, undefined)
    const text = JSON.stringify({ version: 2, note: 'Generated by scripts/test-inventory-check-line-decisions-native.cjs from the real answers of the Worker (GET /sessions/:id, and the answers of the decisions). The page tests mount the approval panel from these.', states, answers }, null, 2) + String.fromCharCode(10)
    if (process.env.UPDATE_FIXTURE === '1' && !mutated) { fs.mkdirSync(path.dirname(STATES_FILE), { recursive: true }); fs.writeFileSync(STATES_FILE, text) }
    assert.deepEqual(JSON.parse(fs.readFileSync(STATES_FILE, 'utf8')), JSON.parse(text), 'the recorded states are what the Worker answers (UPDATE_FIXTURE=1 regenerates them after a deliberate change)')
  })

  // Low 6: the last reject ends an approval whose claim planned nothing and applied nothing.
  scenario('the last reject ends an approval another approver claimed without planning anything (rejected by the approver, a close with nothing not applied); a claim that planned a line, or one that moves under the request, is never ended', async () => {
    const { f, id } = await three()
    assert.equal((await line(f, id, { productId: 2, action: 'reject' })).status, 200)
    assert.equal((await line(f, id, { productId: 3, action: 'reject' })).status, 200)
    f.raw.prepare("UPDATE inventory_check_approvals SET applying_request_id='other-claim-01',applying_by=8,applying_at=?").run(new Date().toISOString())
    alerts.length = 0
    const last = await line(f, id, { productId: 1, action: 'reject', note: 'All wrong' })
    assert.equal(last.status, 200, JSON.stringify(last.body)); assert.equal(last.body.done, true); assert.equal(last.body.approval.status, 'rejected')
    const row = approvalRow(f)
    assert.deepEqual({ status: row.status, by: row.decided_by, closed: row.closed_json }, { status: 'rejected', by: 7, closed: '{"lines":{}}' })
    assert.equal(alerts.length, 1); assert.equal(alerts[0].kind, 'rejected'); assert.deepEqual(alerts[0].summary, { applied: 0, rejected: 3 })
    // a claimed approval with a planned line is being applied: the last reject of ANOTHER line still leaves it to the claimer
    const planned = await three()
    assert.equal((await line(planned.f, planned.id, { productId: 2, action: 'reject' })).status, 200)
    planned.f.raw.prepare("UPDATE inventory_check_approvals SET applying_request_id='other-claim-02',applying_by=8,applying_at=?,plan_json=?").run(new Date().toISOString(), JSON.stringify({ 1: { lot: 10, scope: 'lot', counted: 3, seen: 5 } }))
    const inFlight = await line(planned.f, planned.id, { productId: 3, action: 'reject' })
    assert.equal(inFlight.status, 200, JSON.stringify(inFlight.body)); assert.equal(inFlight.body.approval.status, 'pending', 'product 1 is planned: the claimer finishes or closes it')
    // the claimer plans a line between the read and the batch: the batch loses (409) and nothing ends
    const raced = await three()
    assert.equal((await line(raced.f, raced.id, { productId: 2, action: 'reject' })).status, 200)
    assert.equal((await line(raced.f, raced.id, { productId: 3, action: 'reject' })).status, 200)
    raced.f.raw.prepare("UPDATE inventory_check_approvals SET applying_request_id='other-claim-03',applying_by=8,applying_at=?").run(new Date().toISOString())
    raced.f.control.beforeMatch = statements => statements.some(statement => /UPDATE inventory_check_approvals SET line_decisions_json/.test(statement.sql))
    raced.f.control.before = raw => { raw.prepare('UPDATE inventory_check_approvals SET plan_json=?').run(JSON.stringify({ 1: { lot: 10, scope: 'lot', counted: 3, seen: 5 } })) }
    const lost = await line(raced.f, raced.id, { productId: 1, action: 'reject' })
    assert.equal(lost.status, 409, JSON.stringify(lost.body)); assert.equal(lost.body.code, 'inventory_check_conflict'); assert.equal(approvalRow(raced.f).status, 'pending')
  })
}
define()

// ---- the runner and the mutants ----------------------------------------------------------------------------------------------------------------------------------------------------------
const NAME = n => SCENARIOS.findIndex(([name]) => name.startsWith(n))
async function runScenario(index) { alerts.length = 0; await SCENARIOS[index][1]() }
const APPROVALS = 'lib/inventoryCheckApprovals.ts', SESSIONS = 'lib/inventoryCheckSessions.ts', PLAN = 'lib/inventoryCheckPlan.ts'
// Each mutant plants one wrong rule in the engine; the scenarios it names (by their first words) must go red. An edit that does not match the source exactly once is an error, never a catch.
const MUTANTS = [
  { name: 'a rejected line is still applied', edits: { [APPROVALS]: [["!applied[String(item.product_id)] && !superseded[String(item.product_id)] && !isRejected(item))", "!applied[String(item.product_id)] && !superseded[String(item.product_id)])"]] }, caught: ['reject one line of three'] },
  { name: 'the modified figure is ignored', edits: { [APPROVALS]: [["  if (decision?.decision !== 'modify') return lines\n", "  return lines\n"]] }, caught: ['modify 3 -> 4'] },
  { name: 'a modify that equals what the counter saw is accepted', edits: { [APPROVALS]: [["if (!effective.some(entry => Math.abs(entry.counted - (entry.seen as number)) > EPSILON)) fail(", "if (false) fail("]] }, caught: ['every refusal is a coded 4xx'] },
  { name: 'no guard on a decision that lands between a read and a claim', edits: { [APPROVALS]: [["AND superseded_json=@oldSuperseded AND line_decisions_json=@oldDecisions`", "AND superseded_json=@oldSuperseded`"]] }, caught: ['a decision that lands between'] },
  { name: 'a modified line records the approver\'s figure as counted', edits: { [APPROVALS]: [["plan.was !== undefined ? `Inventory check approved: modified to ${plan.counted} (counted ${plan.was})` : ", ""]] }, caught: ['modify 3 -> 4', 'a modified line is floored'] },
  { name: 'the applied event of a modified line says nothing of the modification', edits: { [APPROVALS]: [["...(changed ? { modified: true, modified_counted_quantity: changed.modified } : {}), ", ""]] }, caught: ['modify 3 -> 4'] },
  { name: 'an idle claim is never ended by the last reject', edits: { [APPROVALS]: [["(appliedCount > 0 || !row.applying_request_id || idleClaim)", "(appliedCount > 0 || !row.applying_request_id)"]] }, caught: ['the last reject ends an approval another approver claimed'] },
  { name: 'planned_lines ignores the lines of the plan', edits: { [PLAN]: [["[...Object.keys(plansOf(planJson ?? '{}')), ...Object.keys(appliedUnits(appliedJson))]", "[...Object.keys(appliedUnits(appliedJson))]"]] }, caught: ['planned_lines names the lines'] },
  { name: 'planned_lines ignores the dates already written', edits: { [PLAN]: [["[...Object.keys(plansOf(planJson ?? '{}')), ...Object.keys(appliedUnits(appliedJson))]", "[...Object.keys(plansOf(planJson ?? '{}'))]"]] }, caught: ['planned_lines names the lines'] },
  // One-line changes to what the panel reads in the states recorded in fixtures/inventory-check-approval-states.json: without a regenerated fixture the recorded states no longer match the Worker.
  { name: 'the takeover flag is not sent with a takeover answer', edits: { [APPROVALS]: [["...(extra.takeover ? { takeover: true } : {}), ", ""]] }, caught: ['planned_lines names the lines'] },
  { name: 'the lines a close left unapplied are not projected', edits: { [SESSIONS]: [["    ...(closed ? { closed } : {}),\n", ""]] }, caught: ['planned_lines names the lines'] },
  { name: 'the lines a newer count replaced are not projected', edits: { [SESSIONS]: [["      ...(Object.keys(supersededLines(row.superseded_json)).length ? { superseded: supersededLines(row.superseded_json) } : {}),\n", ""]] }, caught: ['planned_lines names the lines'] },
  { name: 'a line decision answer does not say which line it was about', edits: { [APPROVALS]: [["ends), line: { productId, action: parsed.action } }", "ends) }"]] }, caught: ['planned_lines names the lines'] },
  { name: 'a malformed plan entry holds its line', edits: { [PLAN]: [["Object.entries(parsed).filter(([, plan]) => validPlan(plan))", "Object.entries(parsed)"]] }, caught: ['planned_lines names the lines'] },
  { name: 'every line of a claimed approval is planned', edits: { [SESSIONS]: [["...(detail && row.plan_json !== undefined ? { planned_lines: productsInFlight(row.plan_json, row.applied_json) } : {})", "...(detail && row.plan_json !== undefined ? { planned_lines: [1, 2, 3] } : {})"]] }, caught: ['planned_lines names the lines'] },
  { name: 'an approval a person rejected a line of is ended as replaced', edits: { [SESSIONS]: [["decided_by=${REJECTER('by')},", "decided_by=NULL,"], ["decided_by_name=CASE WHEN ${REJECTER('by')} IS NULL THEN NULL ELSE ${REJECTER('by_name')} END,", "decided_by_name=NULL,"], ["decision_note=CASE WHEN ${REJECTER('by')} IS NULL THEN @replacedNote ELSE NULL END,", "decision_note=@replacedNote,"]] }, caught: ['a newer count replaces the last open line after a person rejected another'] },
]

async function main() {
  const failures = []
  build()
  for (let index = 0; index < SCENARIOS.length; index++) {
    try { await runScenario(index); console.log('PASS ' + SCENARIOS[index][0]) } catch (error) { failures.push(SCENARIOS[index][0]); console.error('FAIL ' + SCENARIOS[index][0], error) }
  }
  for (const mutant of MUTANTS) {
    build(mutant.edits) // an edit that no longer matches the source throws here: a broken mutant is an error, never a catch
    for (const prefix of mutant.caught) {
      const index = NAME(prefix)
      if (index < 0) { failures.push('no scenario starts with: ' + prefix); console.error('FAIL no scenario starts with: ' + prefix); continue }
      let red = false
      try { await runScenario(index) } catch { red = true }
      if (red) console.log(`PASS mutant "${mutant.name}" is caught by "${prefix}"`); else { failures.push(`mutant ${mutant.name} survived "${prefix}"`); console.error(`FAIL mutant "${mutant.name}" survived "${prefix}"`) }
    }
  }
  if (failures.length) { console.error(`FAILED ${failures.length}: ${failures.join(' | ')}`); process.exit(1) }
  console.log('PASS test-inventory-check-line-decisions-native')
}
main().catch(error => { console.error(error); process.exit(1) })
