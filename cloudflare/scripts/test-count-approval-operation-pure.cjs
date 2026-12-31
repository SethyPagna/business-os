'use strict'
// A count that lowers stock can be approved: the approval sends the counter's saved reason with its line, and the stock movement stores what that reason counts as (A258, A274).
// GUARD FOR THE JOIN: the stock writers ask a reason since migration 0343. As long as this test is red, a count approval is refused for the missing reason, and
// 0343 may not go live. It turns green with the counts part (lib/inventoryCheckApprovals.ts stockLine sends stock_reason). Whole Worker, full schema.
// Run (from cloudflare/): node scripts/test-count-approval-operation-pure.cjs
const { createDamagedLineShop, SERUM, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

;(async () => {
  // The counter sees stock, so the form asks and sends the reason; a blind count's reason is the approver's to choose.
  const shop = await createDamagedLineShop({ accounts: { clerk: { permissions: { inventory: true, inventory_checks: true, inventory_check_show_stock: true } } } })
  const { world } = shop
  world.raw.prepare("INSERT OR REPLACE INTO system_flags(key,value) VALUES('read_switches',?)")
    .run(JSON.stringify({ epoch: 1, set_at: '2026-11-03T00:00:00.000Z', set_by: 1, switches: { ic_simple: 'on', ic_fix_stock: 'on' } }))
  await world.run(async () => {
    const seen = shop.stock(SERUM, SHOP), counted = seen - 2
    const line = { productId: SERUM, countedQuantity: counted, seenQuantity: seen, checked: false, note: 'Not on the shelf' }
    const submit = (more) => shop.call('POST', '/api/inventory-checks/submissions', { branchId: SHOP, requestId: shop.key('count'), lines: [{ ...line, ...more }] }, { as: 'clerk' })
    const made = await submit({ stock_reason: 'Missing' })
    assert.equal(made.status, 201, JSON.stringify(made.json))
    const mark = shop.movementMark()
    const approved = await shop.call('POST', `/api/inventory-checks/sessions/${made.json.item.id}/approval`, { decision: 'approve', requestId: shop.key('approve') })
    assert.equal(approved.status, 200, `the approval is refused, so 0343 may not be joined yet: ${JSON.stringify(approved.json)}`)
    assert.equal(shop.stock(SERUM, SHOP), counted)
    const rows = world.rows('SELECT movement_type,quantity,removal_kind FROM inventory_movements WHERE id>?', mark)
    assert.equal(rows.reduce((sum, row) => sum + row.quantity, 0), 2)
    assert.ok(rows.every((row) => row.removal_kind === 'lost'), `every lowered row stores what the reason counts as: ${JSON.stringify(rows)}`)
    shop.checkFigures('approved')
  })
  console.log('PASS a count that lowers stock is approved with its reason')
  world.dispose()
})().catch((error) => { console.error(error); process.exit(1) })
