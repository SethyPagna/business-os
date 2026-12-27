'use strict'
// Editing a sale line that was sold from damaged stock moves its held lot, never the shelf; so do the cancel, the bring-back, the grouped status change and
// their Undo and Redo afterwards. Whole Worker, full schema (harness/exact-world.cjs).
// Run: node scripts/test-damaged-sale-line-edit-pure.cjs
const { createDamagedLineShop, CREAM, SERUM, TORN, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }
const tornLine = (shop, sale = 1) => shop.saleItems(sale).find((row) => row.damaged_lot_id)

const EDITS = {
  'lowered by 1': { edit: (shop) => shop.amend(1, { kind: 'line_quantity_decreased', sale_item_id: tornLine(shop).id, quantity: 1 }), left: 3, moved: 1 },
  'set to 1': { edit: (shop) => shop.amend(1, { kind: 'line_updated', sale_item_id: tornLine(shop).id, quantity: 1 }), left: 4, moved: 2 },
  removed: { edit: (shop) => shop.amend(1, { kind: 'line_removed', sale_item_id: tornLine(shop).id }), left: 5, moved: 3 },
  replaced: { edit: (shop) => shop.replaceLine(1, tornLine(shop).id, { product: 102, quantity: 2 }), left: 5, moved: 3 },
  'raised by 2': { edit: (shop) => shop.amend(1, { kind: 'line_quantity_increased', sale_item_id: tornLine(shop).id, quantity: 2 }), left: 0, moved: -2 },
  'set to 4': { edit: (shop) => shop.amend(1, { kind: 'line_updated', sale_item_id: tornLine(shop).id, quantity: 4 }), left: 1, moved: -1 },
}

;(async () => {
  const shop = await createDamagedLineShop()
  const { world } = shop
  const cream = () => [shop.stock(CREAM, SHOP), shop.lot(1051, SHOP)]

  for (const [name, { edit, left, moved }] of Object.entries(EDITS)) {
    await world.run(async () => {
      shop.tear()
      const start = shop.shelf()
      shop.ok(await shop.saleOf([{ product: CREAM, quantity: 3, torn: true }, { product: SERUM, quantity: 1 }]), 'sell 3 torn')
      assert.deepEqual([cream(), shop.torn()], [[12, 12], [5, 2]], 'the sale takes the torn units only')
      const mark = shop.movementMark()
      const request = await edit(shop)
      shop.ok(request, name)
      assert.deepEqual([cream(), shop.torn()], [[12, 12], [5, left]], `${name}: the held lot moves, the shelf does not`)
      const moves = shop.movementsSince(mark).filter((row) => row.product_id === CREAM)
      assert.deepEqual(moves, [{ movement_type: moved > 0 ? 'damage_in' : 'damage_out', product_id: CREAM, branch_id: SHOP, batch_id: null, quantity: moved, unit_cost_usd: 7.5, total_cost_usd: 7.5 * Math.abs(moved), reference_id: 1 }],
        `${name}: one movement, on damaged stock, at the held lot's own cost`)
      shop.checkFigures(name)
      // The same request again: the same answer, nothing moves.
      const once = shop.everything()
      const again = await shop.call('POST', '/api/sales/1/amendments', shop.last.body)
      assert.deepEqual([again.status, again.json], [request.status, request.json], `${name}: repeated, same answer`)
      shop.assertUntouched(once, `${name}, repeated`)

      const edited = shop.shelf()
      shop.ok(await shop.cancel(1), `${name}, then cancelled`)
      assert.deepEqual(shop.shelf(), start, `${name}, then cancelled: every figure as before the sale`)
      shop.checkFigures(`${name}, cancelled`)
      shop.ok(await shop.bringBack(1), `${name}, brought back`)
      assert.deepEqual(shop.shelf(), edited, `${name}, brought back: as before the cancel`)
      shop.ok(await shop.groupStatus(1, 'cancelled'), `${name}, cancelled in a group`)
      assert.deepEqual(shop.shelf(), start, `${name}, cancelled in a group: every figure as before the sale`)
      const action = shop.lastHistory().id
      shop.ok(await shop.step(action, 'undo'), `${name}, group undone`)
      assert.deepEqual(shop.shelf(), edited, `${name}, group undone`)
      shop.ok(await shop.step(action, 'redo'), `${name}, group redone`)
      assert.deepEqual(shop.shelf(), start, `${name}, group redone`)
      shop.checkFigures(`${name}, at the end`)
    })
    pass(`a torn line ${name}: its lot moves with it, and cancel, bring back, group, Undo and Redo keep every figure`)
  }

  // Another way to the same end: sell 3 and lower to 2, or sell 2.
  const ends = []
  for (const way of ['lowered', 'sold']) await world.run(async () => {
    shop.tear()
    shop.ok(await shop.saleOf([{ product: CREAM, quantity: way === 'lowered' ? 3 : 2, torn: true }, { product: CREAM, quantity: 2 }]), way)
    if (way === 'lowered') shop.ok(await shop.amend(1, { kind: 'line_quantity_decreased', sale_item_id: tornLine(shop).id, quantity: 1 }), way)
    shop.checkFigures(way)
    const { subtotal_usd, total_usd, total_khr } = shop.saleRow(1)
    ends.push({ shelf: shop.shelf(), money: { subtotal_usd, total_usd, total_khr }, lines: shop.saleItems(1).map((row) => [row.product_id, row.quantity, row.damaged_lot_id, row.total_usd]) })
  })
  assert.deepEqual(ends[0], ends[1])
  assert.equal(ends[0].shelf.damaged[0].quantity_remaining, 3)
  pass('lowering a torn line to 2 ends in the same stock and money as selling 2, beside a shelf line of the same product')

  // More than the lot has left, and a lot that cannot take the units back: a sentence, and not one row changes.
  await world.run(async () => {
    shop.tear()
    shop.ok(await shop.saleOf([{ product: CREAM, quantity: 3, torn: true }]), 'sell 3 torn')
    const quoted = await shop.amend(1, { kind: 'line_quantity_increased', sale_item_id: tornLine(shop).id, quantity: 3 })
    shop.refused(quoted, 'damaged_stock_short', 'raised by 3 with 2 left')
    const before = shop.everything()
    shop.refused(await shop.call('POST', '/api/sales/1/amendments', shop.last.body), 'damaged_stock_short', 'the same again')
    shop.assertUntouched(before, 'refused raise')
    shop.ok(await shop.cancel(1), 'cancel')
    shop.ok(await shop.saleOf([{ product: CREAM, quantity: 4, torn: true }]), 'another sale takes 4 of the 5 torn units')
    const held = shop.everything()
    shop.refused(await shop.bringBack(1), 'damaged_stock_short', 'bringing the first sale back needs 3, 1 is left')
    shop.refused(await shop.groupStatus(1, 'completed'), 'damaged_stock_short', 'the same in a group')
    shop.assertUntouched(held, 'refused bring-back')
    world.stockWrite(() => world.exec(`UPDATE damaged_stock_lots SET quantity=4,quantity_remaining=2 WHERE id=${TORN}`))
    const shrunk = shop.everything()
    shop.refused(await shop.cancel(2), 'damaged_stock_no_room', 'a lot of 4 with 2 left cannot take 4 back')
    shop.refused(await shop.amend(2, { kind: 'line_quantity_decreased', sale_item_id: tornLine(shop, 2).id, quantity: 3 }), 'damaged_stock_no_room', 'nor 3 by an edit')
    shop.assertUntouched(shrunk, 'refused give-back')
  })
  pass('a held lot that cannot give or take the units refuses with a sentence and changes nothing')

  // Two people at once on the last 2 torn units.
  await world.run(async () => {
    shop.tear(4)
    for (let n = 0; n < 2; n += 1) shop.ok(await shop.saleOf([{ product: CREAM, quantity: 1, torn: true }]), `sale ${n + 1}`)
    const raise = (id) => shop.amend(id, { kind: 'line_quantity_increased', sale_item_id: tornLine(shop, id).id, quantity: 2 })
    const both = await Promise.all([raise(1), raise(2)])
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], 'one gets the last two')
    assert.equal(both.find((r) => r.status === 409).json.code, 'damaged_stock_short')
    assert.deepEqual([shop.torn(), cream()], [[4, 0], [12, 12]])
    shop.checkFigures('two at once')
    const lower = { kind: 'line_quantity_decreased', quantity: 1 }
    const id = shop.saleItems(1)[0].quantity === 3 ? 1 : 2
    const same = await Promise.all([1, 2].map(() => shop.amend(id, { ...lower, sale_item_id: tornLine(shop, id).id })))
    assert.deepEqual(same.map((r) => r.status).sort(), [200, 409], 'two people lower the same line: one of them')
    assert.deepEqual(shop.torn(), [4, 1])
    shop.checkFigures('two on one line')
  })
  pass('two people at once: the last torn units are given once, and one line is lowered once')

  // A line an older version raised from the shelf (it names a received date as well) cannot be told apart: refused, nothing moves.
  await world.run(async () => {
    shop.tear()
    shop.ok(await shop.saleOf([{ product: CREAM, quantity: 3, torn: true }]), 'sell 3 torn')
    world.exec(`INSERT INTO sale_item_batch_allocations(sale_item_id,batch_id,branch_id,quantity,released_quantity) VALUES(${tornLine(shop).id},1051,${SHOP},1,0)`)
    const before = shop.everything()
    shop.refused(await shop.amend(1, { kind: 'line_quantity_decreased', sale_item_id: tornLine(shop).id, quantity: 1 }), 'damaged_stock_no_room', 'mixed line')
    shop.assertUntouched(before, 'mixed line')
    // Its price can still be corrected: no unit moves.
    shop.ok(await shop.amend(1, { kind: 'line_updated', sale_item_id: tornLine(shop).id, selling_price_input_usd: 10 }), 'price only')
    assert.deepEqual([cream(), shop.torn()], [[12, 12], [5, 2]])
  })
  pass('a torn line that also names a received date refuses a quantity change and still takes a price')

  world.dispose()
  console.log(`\n${passed} checks passed`)
})().catch((error) => { console.error(error); process.exitCode = 1 })
