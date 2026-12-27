'use strict'
// Goods sent back to a supplier leave the received dates that supplier delivered, oldest first, at what those dates cost; only what they cannot cover comes from
// the other dates. Whole Worker, full schema (harness/exact-world.cjs).
// Run: node scripts/test-supplier-return-own-dates-pure.cjs
const { createDamagedLineShop, SERUM, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }
const MASK = 103
const TINT = 106
// Rose Serum at the shop: 30 of 1 August at 5.1 and 25 of 1 October at 5.25. The product's own cost, which the window sends, is 5.19.
const AUGUST = 1011
const OCTOBER = 1012

;(async () => {
  const shop = await createDamagedLineShop()
  const { world } = shop
  world.exec(`INSERT INTO suppliers(id,name) VALUES(801,'Supplier One'),(802,'Supplier Two'),(803,'Supplier Three');
    UPDATE product_batches SET supplier_id=801,supplier_name='Supplier One'; UPDATE product_batches SET supplier_id=802,supplier_name='Supplier Two' WHERE id=${OCTOBER}`)
  world.fresh()
  const start = shop.shelf()
  const send = (supplier, lines, { key = shop.key('supplier'), name = `Supplier ${{ 801: 'One', 802: 'Two', 803: 'Three' }[supplier]}`, ...extra } = {}) => shop.call('POST', '/api/returns/supplier', {
    client_request_id: key, branch_id: SHOP, supplier_id: supplier, supplier_name: name, reason: 'Broken on arrival', settlement: 'refund', ...extra,
    items: lines.map(([product, quantity, cost = 5.19]) => ({ product_id: product, product_name: 'Item', quantity, cost_price_usd: cost, cost_price_khr: 20910 })),
  })
  const setStatus = (id, source, target) => shop.call('POST', '/api/returns/bulk', { client_request_id: shop.key('status'), field: 'status', source, target,
    items: [{ id, expected_status: source, expected_method: 'refund', expected_updated_at: world.row('SELECT updated_at FROM returns WHERE id=?', id).updated_at }] })
  const head = (id) => ({ ...world.row('SELECT status,supplier_compensation_usd AS paid,supplier_loss_usd AS loss FROM returns WHERE id=?', id) })
  const lines = (id) => world.rows('SELECT quantity,cost_price_usd AS cost,total_usd AS total FROM return_items WHERE return_id=? ORDER BY id', id).map((row) => Object.values(row))
  const dates = (id) => world.rows('SELECT a.batch_id,a.quantity FROM return_item_batch_allocations a JOIN return_items ri ON ri.id=a.return_item_id WHERE ri.return_id=? ORDER BY ri.id,a.id', id).map((row) => Object.values(row))
  const held = () => [shop.lot(AUGUST, SHOP), shop.lot(OCTOBER, SHOP), shop.stock(SERUM, SHOP)]

  await world.run(async () => {
    const mark = shop.movementMark()
    const id = shop.ok(await send(802, [[SERUM, 3]], { supplier_compensation_usd: 15.57 }), 'send 3 back').id
    assert.deepEqual([held(), dates(id), lines(id), head(id)], [[30, 22, 52], [[OCTOBER, 3]], [[3, 5.25, 15.75]], { status: 'completed', paid: 15.57, loss: 0 }], 'the October delivery is short 3, at its own cost; the refund is what was entered')
    assert.deepEqual(shop.movementsSince(mark).map((row) => [row.movement_type, row.batch_id, row.quantity, row.unit_cost_usd, row.total_cost_usd]), [['supplier_return', OCTOBER, -3, 5.25, 15.75]])
    shop.checkFigures('sent back')
    const after = shop.shelf()
    shop.ok(await setStatus(id, 'completed', 'cancelled'), 'cancel'); assert.deepEqual(shop.shelf(), start, 'cancelled: the exact start')
    const action = shop.lastHistory().id
    shop.ok(await shop.step(action, 'undo'), 'undo'); assert.deepEqual(shop.shelf(), after)
    shop.ok(await shop.step(action, 'redo'), 'redo'); assert.deepEqual(shop.shelf(), start)
    shop.ok(await setStatus(id, 'cancelled', 'completed'), 'restore'); assert.deepEqual(shop.shelf(), after)
    shop.checkFigures('restored')
  })
  pass('a return to a supplier takes the date that supplier delivered, at its cost; cancel, Undo, Redo and restore are exact')

  await world.run(async () => {
    const id = shop.ok(await send(802, [[SERUM, 20], [SERUM, 8]]), 'send 28 back in two lines').id
    assert.deepEqual([held(), dates(id)], [[27, 0, 27], [[OCTOBER, 20], [OCTOBER, 5], [AUGUST, 3]]], 'what October cannot cover comes from August')
    assert.deepEqual(lines(id), [[20, 5.25, 105], [8, 5.1938, 41.55]], '5 at 5.25 and 3 at 5.1')
    assert.deepEqual(head(id), { status: 'completed', paid: 146.5504, loss: 0 }, 'a full refund by default leaves no loss')
    shop.checkFigures('sent 28 back')
  })
  pass('more than the supplier delivered: the rest comes from the other dates, each at its cost')

  // The window works out cost and loss from the product's own cost (5.19). The refund is the supplier's money: saved exactly as sent. A loss it showed as 0.00 is
  // saved as 0.00.
  const money = (id) => Object.values(world.row('SELECT supplier_compensation_usd,supplier_loss_usd,supplier_compensation_khr,supplier_loss_khr FROM returns WHERE id=?', id))
  for (const [name, extra, expected] of [
    ['the whole cost as a refund', { supplier_compensation_usd: 15.57, supplier_compensation_khr: 62730 }, [15.57, 0, 62730, 0]],
    ['the whole cost as credit', { settlement: 'credit', supplier_compensation_usd: 15.57, supplier_compensation_khr: 62730 }, [15.57, 0, 62730, 0]],
    ['the whole cost for a replacement', { settlement: 'replacement', supplier_compensation_usd: 15.57, supplier_compensation_khr: 62730 }, [15.57, 0, 62730, 0]],
    ['a little more than the cost', { supplier_compensation_usd: 15.6, supplier_compensation_khr: 62730 }, [15.6, 0, 62730, 0]],
    ['no refund sent', {}, [15.75, 0, 62730, 0]],
    ['a part of the cost', { supplier_compensation_usd: 10, supplier_compensation_khr: 40000 }, [10, 5.75, 40000, 22730]],
    ['a cent less than the cost', { supplier_compensation_usd: 15.56, supplier_compensation_khr: 62730 }, [15.56, 0.19, 62730, 0]],
    ['more than the cost', { supplier_compensation_usd: 20, supplier_compensation_khr: 62730 }, [20, 0, 62730, 0]],
    ['no compensation', { settlement: 'writeoff', supplier_compensation_usd: 0, supplier_compensation_khr: 0 }, [0, 15.75, 0, 62730]],
  ]) await world.run(async () => {
    assert.deepEqual(money(shop.ok(await send(802, [[SERUM, 3]], extra), name).id), expected, name)
  })
  await world.run(async () => {
    const cheaper = shop.ok(await send(801, [[SERUM, 20, 5.6]], { supplier_compensation_usd: 112 }), 'the date cost less than the product says').id
    assert.deepEqual([lines(cheaper), money(cheaper).slice(0, 2)], [[[20, 5.1, 102]], [112, 0]], '112.00 came, though 20 of August cost 5.10')
  })
  for (const settlement of ['refund', 'credit', 'replacement', 'writeoff']) await world.run(async () => {
    const free = shop.ok(await send(801, [[SERUM, 10, 0]], { settlement, supplier_compensation_usd: 0, supplier_compensation_khr: 0 }), `cost 0.00, ${settlement}`).id
    assert.deepEqual([lines(free), money(free).slice(0, 2)], [[[10, 5.1, 51]], [0, 0]], `${settlement}: a product at cost 0.00 sent back for nothing: no 51.00 that never came, loss 0.00 as shown`)
  })
  await world.run(async () => {
    const riel = shop.ok(await send(801, [[SERUM, 10, 0]], { supplier_compensation_usd: 0, supplier_compensation_khr: 209100 }), 'cost and refund in riel').id
    assert.deepEqual(money(riel), [0, 0, 209100, 0], 'paid in riel: no dollars beside it')
    const two = shop.ok(await send(801, [[SERUM, 10, 5], [TINT, 10, 0.4]], { supplier_compensation_usd: 54 }), 'two products, one from a dearer date').id
    assert.deepEqual([lines(two), money(two).slice(0, 2)], [[[10, 5.1, 51], [10, 0.4, 4]], [54, 0]], '54.00 came, not 55.00')
    shop.checkFigures('refunds as sent')
  })
  await world.run(async () => {
    const key = shop.key('full'), body = { key, supplier_compensation_usd: 5.19 }
    const first = shop.ok(await send(802, [[SERUM, 1]], body), 'once'), again = shop.ok(await send(802, [[SERUM, 1]], body), 'twice')
    assert.deepEqual([again.id, money(first.id).slice(0, 2)], [first.id, [5.19, 0]], 'the same request twice')
  })
  pass('the refund is saved exactly as sent; a loss the window showed as 0.00 is saved as 0.00, any other follows the cost of the dates')

  await world.run(async () => {
    world.exec(`UPDATE product_batches SET supplier_id=NULL,supplier_name=' supplier TWO ' WHERE id=${OCTOBER}`)
    assert.deepEqual(dates(shop.ok(await send(802, [[SERUM, 1]]), 'by name').id), [[OCTOBER, 1]], 'a date with the name alone')
    assert.deepEqual(dates(shop.ok(await send(803, [[SERUM, 1]]), 'another supplier').id), [[AUGUST, 1]], 'no date of this supplier: the oldest, as before')
    assert.deepEqual(dates(shop.ok(await send(801, [[MASK, 7]]), 'two dates of one supplier').id), [[1031, 5], [1032, 2]], 'oldest first')
    world.exec(`UPDATE product_batches SET supplier_id=803 WHERE id=${OCTOBER}`)
    assert.deepEqual(dates(shop.ok(await send(802, [[SERUM, 1]]), 'the id decides').id), [[AUGUST, 1]], 'the id decides over the name')
    shop.checkFigures('four returns')
  })
  pass('the supplier is known by id, or by name where a date carries no id')

  await world.run(async () => {
    world.stockWrite(() => world.exec(`UPDATE product_batches SET unit_cost_usd=NULL WHERE id=${OCTOBER}`))
    const posted = shop.ok(await send(802, [[SERUM, 2]]), 'date without a cost').id
    assert.deepEqual([lines(posted), head(posted).loss], [[[2, 5.19, 10.38]], 0], 'a date without a cost: the cost sent')
    const unknown = shop.ok(await send(802, [[SERUM, 2, null]]), 'no cost anywhere').id
    assert.deepEqual([lines(unknown), head(unknown).loss], [[[2, null, null]], null], 'never a loss of 0 for an unknown cost')
    const known = shop.ok(await send(801, [[SERUM, 2, null]]), 'the date knows').id
    assert.deepEqual(lines(known), [[2, 5.1, 10.2]])
  })
  pass('a cost nobody recorded stays unknown')

  await world.run(async () => {
    const key = shop.key('twice')
    const first = shop.ok(await send(802, [[SERUM, 3]], { key }), 'first')
    const again = shop.ok(await send(802, [[SERUM, 3]], { key }), 'again')
    assert.deepEqual([again.id, held()], [first.id, [30, 22, 52]], 'the same request twice is one return')
    const both = await Promise.all([send(802, [[SERUM, 30]]), send(801, [[SERUM, 30]])])
    assert.deepEqual(both.map((answer) => answer.status === 200).sort(), [false, true], JSON.stringify(both.map((answer) => [answer.status, answer.json])))
    assert.equal(shop.stock(SERUM, SHOP), 22)
    shop.checkFigures('two people at once')
    const before = shop.everything()
    assert.equal((await send(802, [[SERUM, 23]])).status, 409)
    shop.assertUntouched(before, 'more than the shelf holds')
  })
  pass('the same request twice, two people at once and too many units')

  world.dispose()
  console.log(`\n${passed} passed`)
})().catch((error) => { console.error(error); process.exit(1) })
