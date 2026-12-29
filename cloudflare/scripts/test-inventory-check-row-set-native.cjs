'use strict'
// The one Set of a count window: GET /lots?total= says which dates a typed total goes on, the page's own builders make the request, the REAL POST /api/inventory/adjust writes it, and the
// count submitted afterwards (the draft as the page leaves it) is taken by the REAL submissions handler. World: harness/count-tasks-world.cjs.
//
// Run: node scripts/test-inventory-check-row-set-native.cjs
const assert = require('node:assert/strict')
const { buildWorld } = require('./harness/count-tasks-world.cjs')

const BRANCH = 1, PRODUCT = 130
let page, lotsRules
const world = () => { const w = buildWorld(); w.app.setSwitch('ic_fix_stock', 'off'); return w }
const ic = (w, who, method, url, body) => w.call(who, method, `/api/inventory-checks${url}`, body)
const branchQty = (w) => w.row('SELECT quantity FROM branch_stock WHERE product_id=? AND branch_id=?', PRODUCT, BRANCH).quantity
const dates = (w) => w.rows('SELECT b.id AS batchId, s.quantity AS quantity FROM product_batches b JOIN branch_batch_stock s ON s.batch_id=b.id AND s.branch_id=? WHERE b.variant_product_id=? ORDER BY b.id', BRANCH, PRODUCT).map((r) => ({ ...r, receivedAt: null }))
const productOf = (w) => ({ id: PRODUCT, name: 'Lotted 130', quantity: branchQty(w), lot_rows: dates(w).filter((d) => d.quantity > 0), empty_lot_rows: dates(w).filter((d) => d.quantity <= 0) })
const askSet = (w, who, total) => ic(w, who, 'GET', `/lots?productId=${PRODUCT}&branchId=${BRANCH}&total=${total}`)
// Below stock the page sends the reason the person chose.
const reasonOf = (units) => units.reduce((sum, unit) => sum + unit.counted - unit.stock_now, 0) < 0 ? 'Correction' : undefined
const post = (w, units) => w.call('admin', 'POST', '/api/inventory/adjust', page.rowSetBody(units, BRANCH, 'Inventory check', w.rid('inventory_set'), reasonOf(units)))
const submitAfter = async (w, draft, taskId) => {
  const lots = lotsRules.lotLines(draft.lots)
  const answer = await ic(w, 'emp1', 'POST', '/submissions', { branchId: BRANCH, requestId: w.rid('sub'), ...(taskId ? { taskId } : {}), lines: [{ productId: PRODUCT, countedQuantity: Number(draft.count), seenQuantity: draft.seen, checked: false, ...(draft.note ? { note: draft.note, ...(Number(draft.count) < draft.seen ? { stock_reason: 'Correction' } : {}) } : {}), ...(lots.length ? { lots } : {}) }] })
  assert.equal(answer.status, 201, JSON.stringify(answer.json))
}
const afterSet = (w, draft) => page.draftAfterSet(draft, branchQty(w), new Map(dates(w).map((d) => [d.batchId, d.quantity])))

/** A total alone: the server's lines, one request, and the next count of this product is taken as a match, inside a task too. */
async function totalAlone(w, total) {
  const made = await ic(w, 'admin', 'POST', '/tasks', { branchId: BRANCH, requestId: w.rid('iss'), productIds: [PRODUCT] }); const task = made.json.item.id
  assert.equal((await ic(w, 'emp1', 'POST', `/tasks/${task}/pickup`, { requestId: w.rid('pick') })).status, 201)
  const draft = { count: String(total), seen: branchQty(w) }
  const asked = await askSet(w, 'admin', total)
  assert.equal(asked.status, 200, JSON.stringify(asked.json))
  assert.equal(asked.json.set.stock_now, draft.seen)
  const answered = await post(w, [page.rowSetTotalUnit(productOf(w), draft, asked.json.set)])
  assert.equal(answered.status, 200, JSON.stringify(answered.json))
  assert.equal(branchQty(w), total)
  assert.equal(dates(w).reduce((sum, d) => sum + d.quantity, 0), total, 'the dates hold the total')
  // Control: the draft as it was before the Set is refused, so the rebase is what lets the next Submit through.
  // (This harness's statements are synchronous, so the refusal's own re-read throws here and answers 503; the Worker answers 409 inventory_check_stock_changed.)
  if (draft.seen !== branchQty(w)) await assert.rejects(submitAfter(w, { ...draft, note: 'Counted again' }, task), /stock_changed|inventory_check_unavailable/)
  await submitAfter(w, afterSet(w, draft), task)
  assert.equal(branchQty(w), total)
}

const SCENARIOS = {
  totalFewer: (w) => totalAlone(w, 4),
  totalMore: (w) => totalAlone(w, 25),
  totalZero: (w) => totalAlone(w, 0),
  async typedDates(w) {
    const [first, second] = dates(w)
    const draft = { count: String(second.quantity + 2), seen: branchQty(w), lots: { [first.batchId]: { count: '0', seen: first.quantity }, [second.batchId]: { count: String(second.quantity + 2), seen: second.quantity } } }
    const answered = await post(w, page.rowSetDatedUnits(productOf(w), draft))
    assert.equal(answered.status, 200, JSON.stringify(answered.json))
    assert.deepEqual(dates(w).map((d) => d.quantity), [0, second.quantity + 2])
    assert.equal(branchQty(w), second.quantity + 2)
    const after = afterSet(w, draft)
    assert.deepEqual(Object.keys(after.lots), [String(second.batchId)], 'the emptied date leaves the draft')
    await submitAfter(w, after)
  },
  async nothingForOthers(w) {
    for (const who of ['emp1', 'manager']) {
      const asked = await askSet(w, who, 4)
      if (who === 'emp1') { assert.equal(asked.status, 200); assert.equal(asked.json.set, null, 'no Full right: no figure'); assert.deepEqual(asked.json.lots, []) }
    }
    assert.equal((await askSet(w, 'admin', '-1')).status, 400)
    assert.equal((await askSet(w, 'admin', 'x')).status, 400)
  },
}

async function main() {
  page = await import('../../frontend/src/components/inventory/inventoryCheckRowSet.ts')
  lotsRules = await import('../../frontend/src/components/inventory/inventoryCheckLots.ts')
  const failures = []
  for (const [name, run] of Object.entries(SCENARIOS)) {
    try { await run(world()); console.log(`PASS ${name}`) } catch (error) { failures.push(name); console.log(`FAIL ${name}\n     ${String(error && error.stack || error).split('\n').slice(0, 5).join('\n     ')}`) }
  }
  if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1) }
  console.log('OK')
}
main().catch((error) => { console.error(error); process.exit(1) })
