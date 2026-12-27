'use strict'
// Restock on a return of a line sold from damaged stock puts the units back into the held lot they came from, never onto the shelf. The return's cancel, its Undo
// and Redo, the exchange and the edit of an old return take the same road back. Whole Worker, full schema (harness/exact-world.cjs).
// Run: node scripts/test-damaged-sale-line-return-pure.cjs
const { createDamagedLineShop, CREAM, SERUM, TORN, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }

;(async () => {
  const shop = await createDamagedLineShop()
  const { world } = shop
  const cream = () => [shop.stock(CREAM, SHOP), shop.lot(1051, SHOP)]
  const tornLine = (sale = 1) => shop.saleItems(sale).find((row) => row.damaged_lot_id).id
  const giveBack = (quantity, action, extra, sale = 1) => shop.returnItems(sale, [{ item: tornLine(sale), quantity, action }], extra)
  const returnLine = (id) => ({ ...world.row('SELECT stock_action,return_to_stock,batch_id,(SELECT COUNT(*) FROM return_item_batch_allocations a WHERE a.return_item_id=return_items.id) AS lots FROM return_items WHERE return_id=?', id) })
  const sell3 = async () => { shop.tear(); shop.ok(await shop.saleOf([{ product: CREAM, quantity: 3, torn: true }, { product: SERUM, quantity: 1 }]), 'sell 3 torn') }

  for (const quantity of [1, 3]) await world.run(async () => {
    shop.tear()
    const start = shop.shelf()
    shop.ok(await shop.saleOf([{ product: CREAM, quantity: 3, torn: true }, { product: SERUM, quantity: 1 }]), 'sell 3 torn')
    const sold = shop.shelf()
    const mark = shop.movementMark()
    const answer = await giveBack(quantity)
    const id = shop.ok(answer, 'return').id
    assert.deepEqual([cream(), shop.torn()], [[12, 12], [5, 2 + quantity]], 'the units are in their held lot, the shelf is as it was')
    assert.equal(shop.damagedLots().length, 1, 'no new held lot')
    assert.deepEqual(returnLine(id), { stock_action: 'restock', return_to_stock: 0, batch_id: null, lots: 0 }, 'the line says: back, and not to the shelf')
    assert.deepEqual(shop.movementsSince(mark), [{ movement_type: 'damage_in', product_id: CREAM, branch_id: SHOP, batch_id: null, quantity, unit_cost_usd: 7.5, total_cost_usd: 7.5 * quantity, reference_id: id }])
    shop.checkFigures(`return ${quantity}`)
    const returned = shop.shelf()
    const once = shop.everything()
    const again = await shop.call('POST', '/api/returns', shop.last.body)
    assert.deepEqual([again.status, again.json], [answer.status, answer.json], 'the same request again: the same answer')
    shop.assertUntouched(once, 'the same request again')

    shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel the return')
    assert.deepEqual(shop.shelf(), sold, 'the return cancelled: exactly as after the sale')
    const action = shop.lastHistory().id
    shop.ok(await shop.step(action, 'undo'), 'undo'); assert.deepEqual(shop.shelf(), returned, 'undone')
    shop.ok(await shop.step(action, 'redo'), 'redo'); assert.deepEqual(shop.shelf(), sold, 'redone')
    shop.ok(await shop.returnStatus(id, 'cancelled', 'completed'), 'restore the return'); assert.deepEqual(shop.shelf(), returned, 'restored')
    shop.checkFigures('restored')
    shop.ok(await shop.cancel(1), 'cancel the sale'); assert.deepEqual(shop.shelf(), start, 'sale cancelled after the return: every figure as before the sale')
    shop.ok(await shop.bringBack(1), 'bring back'); assert.deepEqual(shop.shelf(), returned, 'brought back')
  })
  pass('Restock of 1 or of all 3 torn units refills their lot; cancel, Undo, Redo, restore and the sale cancel each give the exact figures back')

  // Another way to the same stock: sell 3 and take 1 back, or sell 2.
  const ends = []
  for (const quantity of [3, 2]) await world.run(async () => {
    shop.tear(); shop.ok(await shop.saleOf([{ product: CREAM, quantity, torn: true }]), 'sell')
    if (quantity === 3) shop.ok(await giveBack(1), 'return 1')
    ends.push(shop.shelf())
  })
  assert.deepEqual(ends[0], ends[1])
  pass('selling 3 and taking 1 back leaves the stock of selling 2')

  // The other two choices keep their meaning.
  await world.run(async () => {
    await sell3()
    const id = shop.ok(await giveBack(1, 'damaged'), 'damaged').id
    assert.deepEqual([cream(), shop.torn()], [[12, 12], [5, 2]])
    assert.deepEqual(shop.damagedLots().filter((lot) => lot.id !== TORN).map((lot) => [lot.return_id, lot.quantity, lot.quantity_remaining]), [[id, 1, 1]], 'Damaged opens its own held lot')
    const second = shop.ok(await giveBack(1, 'none'), 'no restock').id
    assert.deepEqual([cream(), shop.torn(), shop.damagedLots().length, returnLine(second)], [[12, 12], [5, 2], 2, { stock_action: 'none', return_to_stock: 0, batch_id: null, lots: 0 }], 'No restock moves nothing')
    shop.checkFigures('other choices')
    const all = shop.shelf()
    shop.ok(await shop.returnStatus(second, 'completed', 'cancelled'), 'cancel it'); assert.deepEqual(shop.shelf(), all)
  })
  pass('Damaged still opens a held lot of the return, No restock still moves nothing')

  // An older page names a received date for the line: the server decides, not the page.
  await world.run(async () => {
    await sell3()
    const item = { sale_item_id: tornLine(), product_id: CREAM, quantity: 1, stock_action: 'restock', branch_id: SHOP, batch_id: 1051 }
    shop.ok(await giveBack(1, 'restock', { items: [item] }), 'old page')
    assert.deepEqual([cream(), shop.torn()], [[12, 12], [5, 3]])
  })
  pass('a received date sent by an older page does not take the units to the shelf')

  // Beside a shelf line of the same product in one return: each goes to its own place.
  await world.run(async () => {
    shop.tear()
    shop.ok(await shop.saleOf([{ product: CREAM, quantity: 2, torn: true }, { product: CREAM, quantity: 2 }]), 'sell both kinds')
    const [first, second] = shop.saleItems(1)
    const sold = shop.shelf()
    const id = shop.ok(await shop.returnItems(1, [{ item: first.id, quantity: 1 }, { item: second.id, quantity: 1 }]), 'return one of each').id
    assert.deepEqual([cream(), shop.torn()], [[11, 11], [5, 4]])
    shop.checkFigures('one of each')
    shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel'); assert.deepEqual(shop.shelf(), sold)
  })
  pass('one return of a torn unit and a shelf unit of the same product sends each to its own place')

  // An exchange: the torn unit back into its lot, the replacement off the shelf.
  await world.run(async () => {
    await sell3()
    const sold = shop.shelf()
    const replacement = shop.stock(102, SHOP)
    const id = shop.ok(await giveBack(1, 'restock', { replacements: [{ product: 102, quantity: 1 }] }), 'exchange').id
    assert.deepEqual([cream(), shop.torn(), shop.stock(102, SHOP)], [[12, 12], [5, 3], replacement - 1])
    assert.deepEqual(returnLine(id), { stock_action: 'restock', return_to_stock: 0, batch_id: null, lots: 0 })
    shop.checkFigures('exchange')
    assert.notDeepEqual(shop.shelf(), sold)
  })
  await world.run(async () => {
    await sell3()
    // Exchanged for a good one of the same product: the torn unit is not on the shelf to be handed out again.
    shop.ok(await giveBack(1, 'restock', { replacements: [{ product: CREAM, quantity: 1 }] }), 'exchange for a good one')
    assert.deepEqual([cream(), shop.torn()], [[11, 11], [5, 3]])
    shop.checkFigures('exchange for a good one')
  })
  pass('an exchange refills the held lot and takes the replacement off the shelf')

  // The lot can no longer give or take: a sentence, and not one row changes.
  await world.run(async () => {
    await sell3()
    const id = shop.ok(await giveBack(3), 'return all').id
    shop.ok(await shop.saleOf([{ product: CREAM, quantity: 4, torn: true }]), 'the torn units are sold again')
    const before = shop.everything()
    shop.refused(await shop.returnStatus(id, 'completed', 'cancelled'), 'damaged_stock_short', 'cancel the return: the units are gone')
    shop.assertUntouched(before, 'refused return cancel')
  })
  await world.run(async () => {
    await sell3()
    const action = shop.ok(await giveBack(1), 'return 1').id
    shop.ok(await shop.returnStatus(action, 'completed', 'cancelled'), 'cancel it')
    world.stockWrite(() => world.exec(`UPDATE damaged_stock_lots SET quantity=2 WHERE id=${TORN}`))
    const before = shop.everything()
    shop.refused(await giveBack(1), 'damaged_stock_no_room', 'Restock')
    shop.refused(await giveBack(1, 'restock', { replacements: [{ product: 102, quantity: 1 }] }), 'damaged_stock_no_room', 'exchange')
    const undo = await shop.step(shop.lastHistory().id, 'undo')
    shop.refused(undo, 'damaged_stock_no_room', 'Undo of the return cancel')
    shop.assertUntouched(before, 'refused give-backs')
    shop.ok(await giveBack(1, 'damaged'), 'the way out the sentence names')
  })
  pass('a held lot that cannot give or take refuses with its sentence, changes nothing, and Damaged is the way out')

  // Two people take back the same 2 of 3 units at once.
  await world.run(async () => {
    await sell3()
    const both = await Promise.all([giveBack(2), giveBack(2)])
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409])
    assert.deepEqual([cream(), shop.torn()], [[12, 12], [5, 4]])
    shop.checkFigures('two at once')
    const id = world.row('SELECT id FROM returns').id
    const cancels = await Promise.all([1, 2].map(() => shop.returnStatus(id, 'completed', 'cancelled')))
    // The slower one is refused, or answers that it changed nothing.
    assert.equal(cancels.reduce((sum, r) => sum + (r.json.changedCount ?? 0), 0), 1)
    assert.deepEqual([cream(), shop.torn()], [[12, 12], [5, 2]])
  })
  pass('two people at once: the units come back once and the return is cancelled once')

  // A return recorded before this rule put its unit on the shelf (return_to_stock 1, a received date): its cancel takes it from there.
  const oldReturn = async () => {
    await sell3()
    const id = shop.ok(await giveBack(1), 'return 1').id
    world.stockWrite(() => {
      world.exec(`UPDATE damaged_stock_lots SET quantity_remaining=2 WHERE id=${TORN}`)
      world.exec(`UPDATE branch_stock SET quantity=quantity+1 WHERE product_id=${CREAM} AND branch_id=${SHOP}`)
      world.exec(`UPDATE branch_batch_stock SET quantity=quantity+1 WHERE batch_id=1051 AND branch_id=${SHOP}`)
      world.exec(`UPDATE products SET stock_quantity=stock_quantity+1 WHERE id=${CREAM}`)
      world.exec(`UPDATE return_items SET return_to_stock=1,batch_id=1051 WHERE return_id=${id}`)
      world.exec(`INSERT INTO return_item_batch_allocations(return_item_id,sale_item_id,batch_id,branch_id,quantity) SELECT id,sale_item_id,1051,${SHOP},1 FROM return_items WHERE return_id=${id}`)
    })
    assert.deepEqual([cream(), shop.torn()], [[13, 13], [5, 2]])
    return id
  }
  await world.run(async () => {
    const id = await oldReturn()
    shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel an old return')
    assert.deepEqual([cream(), shop.torn()], [[12, 12], [5, 2]])
    shop.checkFigures('old return cancelled')
  })
  pass('a return recorded before this rule is still taken back from the shelf its unit went to')

  // The edit of an old-money return (the only kind an edit accepts).
  await world.run(async () => {
    const id = await oldReturn()
    world.exec(`UPDATE sales SET money_precision_version=0,calculated_total_usd=NULL,rounding_adjustment_usd=0 WHERE id=1`)
    world.exec(`UPDATE returns SET money_precision_version=0,calculated_refund_usd=NULL,rounding_adjustment_usd=0 WHERE id=${id}`)
    const line = world.row('SELECT * FROM return_items WHERE return_id=?', id)
    const edit = (quantity, action) => shop.call('PATCH', `/api/returns/${id}`, { client_request_id: shop.key('edit'), expected_updated_at: world.row('SELECT updated_at FROM returns WHERE id=?', id).updated_at, reason: 'Exact walk',
      items: [{ sale_item_id: line.sale_item_id, product_id: CREAM, product_name: 'Night Cream', quantity, stock_action: action, branch_id: SHOP }] })
    shop.ok(await edit(2, 'restock'), 'edit to 2')
    assert.deepEqual([cream(), shop.torn(), returnLine(id)], [[12, 12], [5, 4], { stock_action: 'restock', return_to_stock: 0, batch_id: null, lots: 0 }], 'off the shelf, 2 into the lot')
    shop.checkFigures('edited to 2')
    shop.ok(await edit(1, 'restock'), 'edit to 1'); assert.deepEqual([cream(), shop.torn()], [[12, 12], [5, 3]])
    const mark = shop.movementMark()
    shop.ok(await edit(1, 'none'), 'edit to no restock'); assert.deepEqual([cream(), shop.torn()], [[12, 12], [5, 2]])
    assert.deepEqual(shop.movementsSince(mark).map((row) => [row.movement_type, row.quantity, row.reference_id]), [['damage_reversal', -1, id]])
    shop.ok(await edit(1, 'restock'), 'edit back')
    shop.ok(await shop.saleOf([{ product: CREAM, quantity: 3, torn: true }]), 'all torn units sold')
    const before = shop.everything()
    shop.refused(await edit(1, 'none'), 'damaged_stock_short', 'the unit is sold again')
    shop.assertUntouched(before, 'refused edit')
    shop.checkFigures('after the edits')
  })
  pass('an edited return moves its torn units between the held lot and nowhere, never the shelf')

  world.dispose()
  console.log(`\n${passed} checks passed`)
})().catch((error) => { console.error(error); process.exitCode = 1 })
