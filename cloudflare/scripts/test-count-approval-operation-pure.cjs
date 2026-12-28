'use strict'
// A count that lowers stock can be approved: the approval sends its Operation with its line, and the stock movement stores it (A258: the approver sees what the counter said).
// GUARD FOR THE JOIN: the stock writers ask the Operation since migration 0343. As long as this test is red, a count approval is refused for the missing Operation, and
// 0343 may not go live. It turns green with the counts part (lib/inventoryCheckApprovals.ts stockLine sends removal_kind). Whole Worker, full schema.
// Run (from cloudflare/): node scripts/test-count-approval-operation-pure.cjs
const { createDamagedLineShop, SERUM, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

;(async () => {
  const shop = await createDamagedLineShop()
  const { world } = shop
  world.raw.prepare("INSERT OR REPLACE INTO system_flags(key,value) VALUES('read_switches',?)")
    .run(JSON.stringify({ epoch: 1, set_at: '2026-11-03T00:00:00.000Z', set_by: 1, switches: { ic_simple: 'on', ic_fix_stock: 'on' } }))
  await world.run(async () => {
    const seen = shop.stock(SERUM, SHOP), counted = seen - 2
    const line = { productId: SERUM, countedQuantity: counted, seenQuantity: seen, checked: false, note: 'Not on the shelf' }
    const submit = (more) => shop.call('POST', '/api/inventory-checks/submissions', { branchId: SHOP, requestId: shop.key('count'), lines: [{ ...line, ...more }] }, { as: 'clerk' })
    // A count form from before the Operation knows no such key and is refused for it; the approval must answer for that count as well.
    let made = await submit({ removal_kind: 'lost' })
    if (made.status === 400) made = await submit({})
    assert.equal(made.status, 201, JSON.stringify(made.json))
    const mark = shop.movementMark()
    const approved = await shop.call('POST', `/api/inventory-checks/sessions/${made.json.item.id}/approval`, { decision: 'approve', requestId: shop.key('approve') })
    assert.equal(approved.status, 200, `the approval is refused, so 0343 may not be joined yet: ${JSON.stringify(approved.json)}`)
    assert.equal(shop.stock(SERUM, SHOP), counted)
    const rows = world.rows('SELECT movement_type,quantity,removal_kind FROM inventory_movements WHERE id>?', mark)
    assert.equal(rows.reduce((sum, row) => sum + row.quantity, 0), 2)
    assert.ok(rows.every((row) => ['count', 'broken', 'lost'].includes(row.removal_kind)), `every lowered row says what happened: ${JSON.stringify(rows)}`)
    shop.checkFigures('approved')
  })
  console.log('PASS a count that lowers stock is approved with its Operation')
  world.dispose()
})().catch((error) => { console.error(error); process.exit(1) })
