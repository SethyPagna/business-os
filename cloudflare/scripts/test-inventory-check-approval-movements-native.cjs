'use strict'
// A count waiting for approval, and what moves the same stock before the approval. An approval applies what the count FOUND (counted minus seen) to the stock of
// now, so a shortage that was also corrected another way would be taken off twice. Ordinary business (sales and their reversals, returns, transfers, goods
// received) is kept by the approval; every other movement since the count refuses that product. Real routes and writers (harness/inventory-check-whole-worker.cjs).
//
// Run: node scripts/test-inventory-check-approval-movements-native.cjs   (ONLY=<text> runs the cases whose name contains it)
const assert = require('node:assert/strict')
const { createCountShop, SHOP, STORE, PRODUCT, LOT } = require('./harness/inventory-check-whole-worker.cjs')

const failures = []
let shop
async function check(name, run) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return
  try { await shop.run(run); console.log(`PASS ${name}`) }
  catch (error) { failures.push(name); console.log(`FAIL ${name}\n     ${String((error && error.message) || error).split('\n').slice(0, 6).join('\n     ')}`); for (const line of shop.logs.slice(0, 2)) console.log(`     log: ${line.slice(0, 300)}`) }
}

/** The approval is refused for the correction and writes nothing: the stock stays what the correction left. */
async function refused(sessionId, expected) {
  assert.equal(shop.stock(), expected, 'the figure the correction left')
  const before = shop.lastMovementId()
  const answer = await shop.approve(sessionId)
  assert.equal(shop.stock(), expected, `the shortage is taken off once (approval answered ${answer.status} ${answer.json.code || `applied ${answer.json.applied}`})`)
  assert.equal(answer.status, 409, answer.text.slice(0, 300))
  assert.equal(answer.json.code, 'inventory_check_stock_adjusted')
  assert.deepEqual(answer.json.productIds, [PRODUCT])
  assert.equal(shop.lastMovementId(), before, 'no movement was written')
}

/** The approval applies the count's variance on top of the ordinary business done since. */
async function applied(sessionId, expected) {
  const answer = await shop.approve(sessionId)
  assert.equal(answer.status, 200, answer.text.slice(0, 300))
  assert.equal(answer.json.done, true)
  assert.equal(shop.stock(), expected, 'counted, moved by the business since the count')
}

/** 12 on the shelf by the records, 9 counted: the count waits. */
const counted9 = async () => { assert.equal(shop.stock(), 12); const id = await shop.count(9); assert.equal(shop.stock(), 12, 'a waiting count moves no stock'); return id }

const corrections = [
  // The four ways of the finding.
  ['Remove kept as broken', () => shop.adjust({ type: 'remove', quantity: 3, conditionTag: 'broken' }), 9],
  ['inventory file Set 9', () => shop.inventoryFile('set', 9), 9],
  ['inventory file Remove 3', () => shop.inventoryFile('remove', 3), 9],
  ['products file replacing stock with 9', () => shop.productsFile(9), 9],
  ['dated count file, 9 today', () => shop.datedCount(9), 9],
  // The same fault through other doors.
  ['dated count file of five days ago', () => shop.datedCount(9, 5), 9],
  ['inventory file Remove dated last week', () => shop.inventoryFile('remove', 3, { date: new Date(Date.now() - 7 * 86400e3).toISOString().slice(0, 10) }), 9],
  ['units moved to another product row', () => shop.moveRow(3), 9],
  ['a stock sheet that reconciles to a total of 9', () => shop.stockSheet('reconcile', 9), 9],
]

async function main() {
  shop = await createCountShop()
  try {
    await check('control: nothing since the count, the approval applies it', async () => { const id = await counted9(); await applied(id, 9) })

    for (const [name, correct, left] of corrections) {
      await check(`correction after the count refuses the approval: ${name}`, async () => { const id = await counted9(); await correct(); await refused(id, left) })
    }

    await check('correction after the count refuses the approval: inventory file Set above (found units entered by file)', async () => {
      const id = await shop.count(14)
      await shop.inventoryFile('set', 14)
      await refused(id, 14)
    })
    await check('correction after the count refuses the approval: broken units put back on sale', async () => {
      await shop.adjust({ type: 'remove', quantity: 3, conditionTag: 'broken' })
      assert.equal(shop.stock(), 9)
      shop.stamp(shop.lastMovementId(), 'earlier')
      const id = await shop.count(12)
      await shop.restore(3)
      await refused(id, 12)
    })
    await check('correction after the count refuses the approval: a removal made before the count is reverted', async () => {
      await shop.adjust({ type: 'remove', quantity: 3 })
      const removal = shop.lastMovementId()
      shop.stamp(removal, 'earlier')
      const id = await shop.count(12)
      await shop.revert(removal)
      await refused(id, 12)
    })

    // ---------------------------------------------------------------- ordinary business
    const business = [
      ['a till sale', () => shop.sell(2), 7],
      ['a sale that is then cancelled', async () => shop.cancelSale(await shop.sell(2)), 9],
      ['goods received in a stock-in session', () => shop.stockIn(5), 14],
      ['Add in Stock', () => shop.adjust({ type: 'add', quantity: 5, unitCostUsd: 10, supplierName: 'Supplier One' }), 14],
      ['goods received broken', () => shop.adjust({ type: 'add', quantity: 5, unitCostUsd: 10, supplierName: 'Supplier One', conditionTag: 'broken' }), 9],
      ['inventory file Add', () => shop.inventoryFile('add', 5, { unit_cost_usd: 10 }), 14],
      ['inventory file Add of free goods', () => shop.inventoryFile('add', 5, { unit_cost_usd: 0, free_goods: 'yes' }), 14],
      ['a transfer out', () => shop.transfer(SHOP, STORE, 2), 7],
      ['a stock sheet sale', () => shop.stockSheet('direct', 2, 'sale'), 7],
    ]
    for (const [name, act, left] of business) {
      await check(`ordinary business after the count is kept: ${name}`, async () => { const id = await counted9(); await act(); await applied(id, left) })
    }
    await check('ordinary business after the count is kept: a transfer in', async () => {
      await shop.transfer(SHOP, STORE, 3)
      const id = await shop.count(6)
      await shop.transfer(STORE, SHOP, 2)
      assert.equal(shop.stock(), 11)
      await applied(id, 8)
    })
    await check('ordinary business after the count is kept: a return of an earlier sale, back to stock and as broken', async () => {
      const first = await shop.sell(1), second = await shop.sell(1)
      assert.equal(shop.stock(), 10)
      const id = await shop.count(7)
      await shop.returnSale(first, 1)
      await shop.returnSale(second, 1, 'damaged')
      assert.equal(shop.stock(), 11)
      await applied(id, 8)
    })
    await check('ordinary business after the count is kept: a sale of a unit held as broken (ordinary stock untouched)', async () => {
      await shop.adjust({ type: 'remove', quantity: 3, conditionTag: 'broken' })
      const id = await shop.count(7)
      const held = shop.row('SELECT id FROM damaged_stock_lots WHERE product_id=? ORDER BY id DESC', PRODUCT).id
      await shop.sell(1, { damaged_lot_id: held, batch_id: undefined })
      assert.equal(shop.held(), 2); assert.equal(shop.stock(), 9)
      await applied(id, 7)
    })
    await check('a correction made before the count, even in the same second, does not refuse it', async () => {
      await shop.adjust({ type: 'remove', quantity: 3 })
      const removal = shop.lastMovementId()
      const id = await shop.count(8)
      shop.stamp(removal, 'same second')
      await applied(id, 8)
    })
    await check('a count stored without its movement mark (waiting since before this change) is still guarded by time', async () => {
      const id = await counted9()
      // The row is immutable in the shipped schema; the run is rolled back, the trigger with it.
      shop.raw.exec('DROP TRIGGER inventory_check_approvals_identity')
      shop.raw.prepare("UPDATE inventory_check_approvals SET baselines_json=json_remove(baselines_json,'$.since') WHERE session_id=?").run(id)
      await shop.adjust({ type: 'remove', quantity: 3 })
      await refused(id, 9)
    })

    // ---------------------------------------------------------------- twice, and after an Undo
    await check('two approvers at once apply the shortage once', async () => {
      const id = await counted9()
      const before = shop.lastMovementId()
      const [a, b] = await Promise.all([shop.approve(id), shop.approve(id, { as: 'second' })])
      assert.equal(shop.stock(), 9, `${a.status} ${a.json.code || a.json.applied} / ${b.status} ${b.json.code || b.json.applied}`)
      assert.equal(shop.lot(), 9)
      assert.equal(shop.rows('SELECT id FROM inventory_movements WHERE id>?', before).length, 1, 'one movement')
      assert.ok([a, b].some(answer => answer.status === 200), 'one of them succeeded')
      const again = await shop.approve(id, { as: 'second' })
      assert.equal(again.status, 409, again.text.slice(0, 200)); assert.equal(shop.stock(), 9)
    })
    await check('approve, Undo, approve again never doubles; a count entered before the Undo is refused', async () => {
      const first = await counted9()
      const requestId = shop.key('same-approval')
      assert.equal((await shop.approve(first, { requestId })).status, 200)
      assert.equal(shop.stock(), 9)
      const second = await shop.count(8)
      await shop.undoApproval(first)
      assert.equal(shop.stock(), 12)
      const replay = await shop.approve(first, { requestId })
      assert.equal(replay.status, 200, replay.text.slice(0, 200)); assert.equal(replay.json.replayed, true)
      const fresh = await shop.approve(first)
      assert.equal(fresh.status, 409); assert.equal(fresh.json.code, 'inventory_check_approval_decided')
      assert.equal(shop.stock(), 12, 'the undone approval is not applied again')
      await refused(second, 12)
      const third = await counted9()
      await applied(third, 9)
      assert.equal(shop.lot(), 9); assert.equal(shop.lot(LOT, STORE), 0)
    })
  } finally { shop.dispose() }
  // Each wrong rule planted must let its shortage be taken off twice.
  for (const [name, from, to, correct] of process.env.ONLY ? [] : [
    ['a stock sheet that states a total counts as ordinary business', ' OR ${COUNT_SHEET_MOVEMENT_SQL}', '', () => shop.stockSheet('reconcile', 9)],
    ['since the count is told by the movement time again', 'movement: movementMarkOf(row.baselines_json)', 'movement: null', () => shop.datedCount(9, 5)],
  ]) {
    shop = await createCountShop({ 'lib/inventoryCheckApprovals.ts': [[from, to]] })
    try {
      await shop.run(async () => {
        const id = await counted9()
        await correct()
        assert.equal(shop.stock(), 9)
        await shop.approve(id)
        if (shop.stock() === 6) console.log(`PASS mutant "${name}": the shortage is taken off twice`)
        else { failures.push(name); console.log(`FAIL mutant "${name}" survived: stock ${shop.stock()}`) }
      })
    } finally { shop.dispose() }
  }
  if (failures.length) { console.log(`FAILED ${failures.length}: ${failures.join(' | ')}`); process.exit(1) }
  console.log('PASS test-inventory-check-approval-movements-native')
}
main().catch((error) => { console.error(error); process.exit(1) })
