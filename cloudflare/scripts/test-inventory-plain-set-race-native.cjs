'use strict'
// "Set to N" without a received date (POST /api/inventory/adjust, type set, no setScope) reads the stock, then writes the difference. A sale landing between the two must never leave a figure other than N:
// either the branch holds N and the record says N, or nothing is written and the answer is "stock changed".
// World: harness/count-tasks-world.cjs (real routes, real migrations, in-memory SQLite). Product 100 has no received date; product 130 has two.
//
// Run: node scripts/test-inventory-plain-set-race-native.cjs
const assert = require('node:assert/strict')
const { buildWorld } = require('./harness/count-tasks-world.cjs')

const failures = []
async function check(name, run) { try { await run(); console.log(`PASS ${name}`) } catch (error) { failures.push(name); console.log(`FAIL ${name}\n     ${String(error && error.stack || error).split('\n').slice(0, 6).join('\n     ')}`) } }

const BRANCH = 1
const world = (edits) => { const w = buildWorld(edits); w.app.setSwitch('ic_fix_stock', 'off'); return w }
const branchQty = (w, product) => w.row('SELECT quantity FROM branch_stock WHERE product_id=? AND branch_id=?', product, BRANCH).quantity
const lotSum = (w, product) => w.row('SELECT COALESCE(SUM(s.quantity),0) AS n FROM branch_batch_stock s JOIN product_batches b ON b.id=s.batch_id WHERE b.variant_product_id=? AND s.branch_id=?', product, BRANCH).n
const movements = (w, product) => w.rows('SELECT movement_type,quantity,reason FROM inventory_movements WHERE product_id=? ORDER BY id', product).map((row) => ({ ...row }))
/** The branch holds `quantity` of product 100 (no received date) or 130 (all on its second date). */
const holds = (w, product, quantity) => w.stockWrite(() => {
  w.raw.prepare('UPDATE products SET stock_quantity=stock_quantity+?-(SELECT quantity FROM branch_stock WHERE product_id=? AND branch_id=?) WHERE id=?').run([quantity, product, BRANCH, product])
  w.raw.prepare('UPDATE branch_stock SET quantity=? WHERE product_id=? AND branch_id=?').run([quantity, product, BRANCH])
  if (product === 130) w.raw.prepare('UPDATE branch_batch_stock SET quantity=CASE batch_id WHEN 1302 THEN ? ELSE 0 END WHERE batch_id IN (1301,1302) AND branch_id=?').run([quantity, BRANCH])
})
const sell = (w, product, by) => w.stockWrite(() => {
  w.raw.prepare('UPDATE branch_stock SET quantity=quantity-? WHERE product_id=? AND branch_id=?').run([by, product, BRANCH])
  w.raw.prepare('UPDATE products SET stock_quantity=stock_quantity-? WHERE id=?').run([by, product])
  if (product === 130) w.raw.prepare('UPDATE branch_batch_stock SET quantity=quantity-? WHERE batch_id=1302 AND branch_id=?').run([by, BRANCH])
})
const body = (w, product, quantity, extra = {}) => ({ type: 'set', productId: product, branchId: BRANCH, quantity, reason: 'Shelf check', stock_reason: 'Correction', receivedDate: '2026-12-01', supplierName: 'Supplier', unitCostUsd: 2, client_request_id: w.rid('plainset'), ...extra })
const post = (w, request) => w.call('admin', 'POST', '/api/inventory/adjust', request)
/** Runs `interleave` just before each of the next `times` atomic batches that write stock: after the route's own reads, before its write. */
const saleBeforeWrite = (w, interleave, times = 1) => {
  const db = w.app.env.DB, original = { batch: db.batch, batchOnce: db.batchOnce }
  let left = times
  for (const name of ['batch', 'batchOnce']) db[name] = async function (list) { if (left > 0 && list.some((s) => /inventory_movements|branch_stock/.test(s.sql))) { left--; interleave() } return original[name].call(db, list) }
}

/** One Set with a sale of 2 landing between its read and its write. It must end at the target (read again, written once more). */
async function raced(product, from, target, edits) {
  const w = world(edits); holds(w, product, from)
  saleBeforeWrite(w, () => sell(w, product, 2))
  const request = body(w, product, target)
  const answered = await post(w, request)
  const now = branchQty(w, product)
  if (answered.status === 200) assert.equal(now, target, `answered "set to ${target}" but the branch holds ${now}`)
  else { assert.equal(answered.json.code, 'stock_conflict', JSON.stringify(answered.json)); assert.equal(now, from - 2) }
  assert.equal(answered.status, 200, 'the second read succeeds: nothing else moves')
  const rows = movements(w, product)
  assert.equal(rows.length, 1, 'one movement')
  assert.equal(rows[0].quantity, Math.abs(target - (from - 2)), 'the difference from the figure really there')
  assert.match(rows[0].reason, new RegExp(`Set to ${target}`))
  if (product === 130) assert.equal(lotSum(w, product), target)
  // the same request again answers the first result and writes nothing
  const again = await post(w, request); assert.equal(again.status, 200); assert.equal(branchQty(w, product), target); assert.equal(movements(w, product).length, 1)
}
/** Stock that keeps moving: refused after the second try, nothing written, and the same request goes through once it is still. */
async function keepsMoving(product, from, target, edits) {
  const w = world(edits); holds(w, product, from)
  saleBeforeWrite(w, () => sell(w, product, 1), 2)
  const request = body(w, product, target)
  const refused = await post(w, request)
  assert.equal(refused.status, 409, JSON.stringify(refused.json)); assert.equal(refused.json.code, 'stock_conflict')
  assert.equal(branchQty(w, product), from - 2); assert.equal(movements(w, product).length, 0)
  const retried = await post(w, request); assert.equal(retried.status, 200, JSON.stringify(retried.json)); assert.equal(branchQty(w, product), target)
}
/** A sale that reaches the target itself: the second read finds nothing to do. */
async function saleReachesTarget(edits) {
  const w = world(edits); holds(w, 130, 25)
  saleBeforeWrite(w, () => sell(w, 130, 5))
  const answered = await post(w, body(w, 130, 20)); assert.equal(answered.status, 200, JSON.stringify(answered.json))
  assert.equal(branchQty(w, 130), 20); assert.equal(movements(w, 130).length, 0)
}

/** A sale lands first, the SECOND try commits and its answer is lost: the result is unknown, never "nothing was changed". `repeat` is what the same request then answers. */
async function secondAnswerLost(target, repeat, edits) {
  const w = world(edits); holds(w, 130, 25)
  const db = w.app.env.DB, original = db.batchOnce
  let writes = 0
  db.batchOnce = async function (list) {
    if (!list.some((s) => /inventory_movements/.test(s.sql))) return original.call(db, list)
    writes++
    if (writes === 1) sell(w, 130, 2)
    const result = await original.call(db, list)
    if (writes === 2) throw new Error('D1_ERROR: Network connection lost.')
    return result
  }
  const request = body(w, 130, target)
  const unknown = await post(w, request)
  assert.equal(movements(w, 130).length, 1, 'the second try wrote'); assert.equal(branchQty(w, 130), target)
  assert.equal(unknown.status, 503, JSON.stringify(unknown.json)); assert.equal(unknown.json.code, 'stock_request_outcome_unknown')
  const again = await post(w, request)
  assert.equal(again.json.code ?? 'ok', repeat, JSON.stringify(again.json)); assert.equal(movements(w, 130).length, 1, 'a repeat writes nothing')
}

/** The other two write paths: a lowering Set of a picked date, and a raising one recorded as a count correction of a picked date. */
async function pickedDate(target, extra, edits) {
  const w = world(edits); holds(w, 130, 25)
  saleBeforeWrite(w, () => sell(w, 130, 2))
  const request = body(w, 130, target, { batchId: 1302, ...extra })
  if (extra.attribution === 'correction') { delete request.unitCostUsd; delete request.supplierName }
  const answered = await post(w, request)
  assert.equal(answered.status, 200, JSON.stringify(answered.json)); assert.equal(branchQty(w, 130), target); assert.equal(lotSum(w, 130), target)
  assert.equal(movements(w, 130).length, 1)
}

const SCENARIOS = {
  'lowers a picked date': (edits) => pickedDate(20, {}, edits),
  'raises a picked date as a correction': (edits) => pickedDate(30, { attribution: 'correction' }, edits),
  'raises, product with received dates': (edits) => raced(130, 25, 30, edits),
  'raises, product with no received date': (edits) => raced(100, 25, 30, edits),
  'lowers, product with received dates': (edits) => raced(130, 25, 20, edits),
  'lowers, product with no received date': (edits) => raced(100, 25, 20, edits),
  'keeps moving, raising': (edits) => keepsMoving(130, 25, 30, edits),
  'keeps moving, lowering': (edits) => keepsMoving(130, 25, 20, edits),
  'the sale reaches the target': saleReachesTarget,
  // A receipt is only marked inside its batch (the repeat asks a person to check); a removal completes there (the repeat is the true result).
  'second answer lost, raising': (edits) => secondAnswerLost(30, 'stock_request_partially_applied', edits),
  'second answer lost, lowering': (edits) => secondAnswerLost(20, 'ok', edits),
}

const MUTANTS = [
  ['the removal batch does not guard the figure read', "...(setFrom === undefined ? [] : [setGuard(setFrom)]),\n        // A tagged removal", '// A tagged removal', ['lowers, product with no received date']],
  ['the receipt batch does not guard the figure left', '...(setFrom === undefined ? [] : [setGuard(setTo)]),', '', ['raises, product with no received date']],
  ['the correction batch does not guard the figure read', "...(setFrom === undefined ? [] : [setGuard(setFrom)]),\n      productStockGuardStatement", 'productStockGuardStatement', ['raises a picked date as a correction']],
]

async function main() {
  const fs = require('node:fs'), path = require('node:path')
  for (const [name, run] of Object.entries(SCENARIOS)) await check(name, () => run())
  if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1) }
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'inventory.ts'), 'utf8').replace(/\r\n/g, '\n')
  for (const [label, from, to, targets] of MUTANTS) {
    if (source.split(from).length !== 2) throw new Error(`mutant anchor missing: ${label}`)
    let killed = false
    for (const target of targets) { try { await SCENARIOS[target]({ 'routes/inventory.ts': [[from, to]] }) } catch { killed = true } }
    console.log(`${killed ? 'KILLED' : 'SURVIVED'} ${label}`); if (!killed) failures.push(`mutant: ${label}`)
  }
  if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1) }
  console.log('OK')
}
main().catch((error) => { console.error(error); process.exit(1) })
