'use strict'
// In a shop with a tax rate, Undo of items added to a sale gives back the tax they added, and Redo adds it again: every figure of the sale is the exact start,
// so the sale can be edited afterwards. Whole Worker, full schema (harness/exact-world.cjs). Run: node scripts/test-sale-add-items-undo-tax-pure.cjs
const { createDamagedLineShop, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

const BALM = 102 // 4.75
const TINT = 106 // 1.05

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }

;(async () => {
  const shop = await createDamagedLineShop({ tax: true })
  const { world } = shop
  /** The sale and its lines as stored, without the two marks of time. */
  const saved = (id = 1) => {
    const { updated_at: _at, ...sale } = shop.saleRow(id)
    return { sale: { ...sale }, lines: shop.saleItems(id).map((row) => ({ ...row })) }
  }
  const money = (id = 1) => { const row = shop.saleRow(id); return [row.subtotal_usd, row.tax_usd, row.total_usd, row.calculated_total_usd] }
  const sell = async (items = [{ product: BALM, quantity: 2 }], tax = 0.95) => shop.ok(await shop.sell({ items, payment: [{ method: 'ABA', amount_usd: 50 }], extra: { tax_usd: tax } }), 'sell')
  const add = async (quantity = 3) => { shop.ok(await shop.addItems(1, [{ product: TINT, quantity }]), 'add'); return shop.lastHistory().id }

  await world.run(async () => {
    await sell()
    const start = saved(), stock = shop.shelf()
    assert.deepEqual(money(), [9.5, 0.95, 10.45, 10.45])
    const action = await add()
    const added = saved(), addedStock = shop.shelf()
    assert.deepEqual(money(), [12.65, 1.265, 13.92, 13.915], 'the added items carry their tax')
    shop.ok(await shop.step(action, 'undo'), 'undo')
    assert.deepEqual([saved(), shop.shelf()], [start, stock], 'Undo: the exact start, the tax too')
    shop.ok(await shop.step(action, 'redo'), 'redo')
    assert.deepEqual(money(), [12.65, 1.265, 13.92, 13.915])
    assert.deepEqual(saved().sale, added.sale, 'Redo: as after the addition')
    assert.deepEqual(shop.shelf(), addedStock)
    shop.ok(await shop.step(action, 'undo'), 'undo again')
    assert.deepEqual([saved(), shop.shelf()], [start, stock])
    shop.checkFigures('undone twice')
  })
  pass('Undo of added items gives back their tax to the last figure, Redo adds it again, and Undo again ends at the same start')

  // The next normal edit after the Undo: a wrong tax made every one of them answer 409.
  for (const [name, edit] of [
    ['add another item', () => shop.addItems(1, [{ product: TINT, quantity: 1 }])],
    ['raise the first line', () => shop.amend(1, { kind: 'line_quantity_increased', sale_item_id: shop.saleItems(1)[0].id, quantity: 1 })],
    ['lower the first line', () => shop.amend(1, { kind: 'line_quantity_decreased', sale_item_id: shop.saleItems(1)[0].id, quantity: 1 })],
  ]) {
    const ends = []
    for (const undone of [true, false]) await world.run(async () => {
      await sell()
      if (undone) shop.ok(await shop.step(await add(), 'undo'), 'undo')
      shop.ok(await edit(), `${name}${undone ? ' after an Undo' : ''}`)
      ends.push([money(), shop.saleItems(1).map((row) => [row.product_id, row.quantity, row.total_usd]), shop.shelf()])
    })
    assert.deepEqual(ends[0], ends[1], `${name}: as if nothing had been added and undone`)
  }
  pass('after the Undo the sale is edited like one that was never touched, with the same figures')

  // The same basket another way: sold at once.
  const ways = []
  await world.run(async () => { await sell(); await add(); ways.push(money()) })
  await world.run(async () => { await sell([{ product: BALM, quantity: 2 }, { product: TINT, quantity: 3 }], 1.265); ways.push(money()) })
  assert.deepEqual(ways[0], ways[1])
  pass('items added later cost the same tax as items sold at once')

  // Two people press Undo at once, and one presses it twice.
  await world.run(async () => {
    await sell()
    const start = saved()
    const action = await add()
    const both = await Promise.all([shop.step(action, 'undo'), shop.step(action, 'undo')])
    assert.ok(both.filter((answer) => answer.status === 200).length >= 1, JSON.stringify(both.map((answer) => answer.status)))
    assert.deepEqual(saved(), start)
    const again = await shop.step(action, 'undo')
    assert.notEqual(again.status, 500, JSON.stringify(again.json))
    assert.deepEqual(saved(), start, 'a second Undo takes nothing more')
  })
  pass('two people at once and the same Undo twice take the tax off once')

  // What was saved before this rule has no tax in it: its Undo still works and leaves the tax as it always did.
  await world.run(async () => {
    await sell()
    const action = await add()
    world.exec("UPDATE undo_snapshots SET payload_json=json_remove(payload_json,'$.moneyBefore.tax_usd','$.moneyAfter.tax_usd') WHERE kind='sale.add_items'")
    shop.ok(await shop.step(action, 'undo'), 'undo of an older addition')
    assert.deepEqual(money(), [9.5, 1.265, 10.45, 10.45])
    shop.checkFigures('older addition')
  })
  pass('an addition saved by an older version is still undone')
  world.dispose()

  // Without a tax rate nothing is different.
  const plain = await createDamagedLineShop()
  await plain.world.run(async () => {
    plain.ok(await plain.sell({ items: [{ product: BALM, quantity: 2 }], payment: [{ method: 'ABA', amount_usd: 50 }] }), 'sell')
    const before = { ...plain.saleRow(1), updated_at: null }
    plain.ok(await plain.addItems(1, [{ product: TINT, quantity: 3 }]), 'add')
    plain.ok(await plain.step(plain.lastHistory().id, 'undo'), 'undo')
    assert.deepEqual({ ...plain.saleRow(1), updated_at: null }, before)
    assert.equal(plain.stock(TINT, SHOP), 80)
  })
  plain.world.dispose()
  pass('a shop without a tax rate sees no change')

  console.log(`\n${passed} checks passed`)
})().catch((error) => { console.error(error); process.exitCode = 1 })
