'use strict'
// A line sold from several received dates: whatever comes back, in how many returns and in what order, each date gets back exactly what it gave. Returns, their
// cancel, Undo, Redo and restore, the edit of an old return, exchanges, damaged returns and the cancel of the sale all ask the same question (saleTransitions.ts
// stillOutPerDate). Whole Worker, full schema (harness/exact-world.cjs). Run: node scripts/test-return-received-dates-pure.cjs
const { createDamagedLineShop, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

const MASK = 103 // at the shop: 5 of 1 July (1031), 5 of 15 August (1032), 30 of 20 September (1033)
const DATES = [1031, 1032, 1033]
const START = [5, 5, 30]

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }

;(async () => {
  const shop = await createDamagedLineShop()
  const { world } = shop
  const shelf = () => DATES.map((batch) => shop.lot(batch, SHOP))
  const held = () => DATES.map((batch) => Number(world.row('SELECT COALESCE(SUM(quantity_remaining),0) AS q FROM damaged_stock_lots WHERE batch_id=?', batch).q))
  const line = (sale = 1) => shop.saleItems(sale)[0].id
  const back = (quantity, action, extra, sale = 1) => shop.returnItems(sale, [{ item: line(sale), quantity, action }], extra)
  const recorded = (id) => world.rows('SELECT a.batch_id AS batch,a.quantity AS q FROM return_item_batch_allocations a JOIN return_items ri ON ri.id=a.return_item_id WHERE ri.return_id=? ORDER BY a.id', id).map((row) => [row.batch, row.q])
  /** 12 sold: all 5 of July, all 5 of August, 2 of September. */
  const sell12 = async () => {
    shop.ok(await shop.sell({ items: [{ product: MASK, quantity: 12 }], payment: [{ method: 'ABA', amount_usd: 100 }] }), 'sell 12')
    assert.deepEqual(shelf(), [0, 0, 28])
  }
  /** No date holds more than it gave, and nothing is lost: what is not on the shelf or held as damaged is with the customer or was not restocked. */
  const exact = (at, away) => {
    shop.checkFigures(at)
    const now = shelf().map((units, index) => units + held()[index])
    now.forEach((units, index) => assert.ok(units <= START[index], `${at}: date ${DATES[index]} has ${units}, it had ${START[index]} before the sale`))
    if (away !== undefined) assert.equal(now.reduce((sum, units) => sum + units, 0), 40 - away, `${at}: ${away} units are away`)
    assert.equal(world.row('SELECT COUNT(*) AS n FROM damaged_stock_lots WHERE batch_id IS NULL').n, 0, `${at}: every damaged unit has its received date`)
  }

  // k returned at once, for every k: what one by one has to give too.
  const atOnce = new Map()
  for (let k = 1; k <= 12; k += 1) await world.run(async () => { await sell12(); shop.ok(await back(k), `return ${k}`); exact(`${k} at once`, 12 - k); atOnce.set(k, shop.shelf()) })
  await world.run(async () => {
    const start = shop.shelf()
    await sell12()
    for (let k = 1; k <= 12; k += 1) {
      shop.ok(await back(1), `return ${k} of 12`)
      exact(`one by one, ${k}`, 12 - k)
      assert.deepEqual(shop.shelf(), atOnce.get(k), `${k} times 1 is the same as ${k} at once`)
    }
    assert.deepEqual(shop.shelf(), start, 'all back: every figure as before the sale')
  })
  pass('12 units returned one by one stand after every step as when returned at once, and at the end as before the sale')

  // The sale is cancelled after a return, alone and in a group, and brought back; Undo and Redo.
  for (const road of ['alone', 'group']) await world.run(async () => {
    const start = shop.shelf()
    await sell12()
    shop.ok(await back(3), 'return 3'); shop.ok(await back(4), 'return 4')
    const returned = shop.shelf()
    exact('7 back', 5)
    shop.ok(road === 'alone' ? await shop.cancel(1) : await shop.groupStatus(1, 'cancelled'), 'cancel the sale')
    assert.deepEqual(shop.shelf(), start, `${road}: cancelled after two returns, every date as before the sale`)
    const action = shop.lastHistory()
    shop.ok(road === 'alone' ? await shop.bringBack(1) : await shop.groupStatus(1, 'completed'), 'bring back')
    assert.deepEqual(shop.shelf(), returned, `${road}: brought back`)
    exact('brought back', 5)
    if (road === 'group') {
      const again = shop.lastHistory().id
      assert.notEqual(again, action.id)
      shop.ok(await shop.step(again, 'undo'), 'undo'); assert.deepEqual(shop.shelf(), start, 'undone')
      shop.ok(await shop.step(again, 'redo'), 'redo'); assert.deepEqual(shop.shelf(), returned, 'redone')
    }
    shop.ok(await back(5), 'the rest'); assert.deepEqual(shop.shelf(), start)
  })
  pass('a sale cancelled after two returns, alone or in a group, brought back, undone and redone gives each date its own units')

  // A return is cancelled, another takes its date, the first comes back.
  await world.run(async () => {
    await sell12()
    const first = shop.ok(await back(2), 'first').id
    assert.deepEqual(recorded(first), [[1033, 2]])
    const one = shop.shelf()
    shop.ok(await shop.returnStatus(first, 'completed', 'cancelled'), 'cancel the first')
    const cancel = shop.lastHistory().id
    shop.ok(await shop.step(cancel, 'undo'), 'undo the cancel'); assert.deepEqual(shop.shelf(), one)
    shop.ok(await shop.step(cancel, 'redo'), 'redo it'); assert.deepEqual(shelf(), [0, 0, 28])
    shop.ok(await shop.returnStatus(first, 'cancelled', 'completed'), 'restore it'); assert.deepEqual([shop.shelf(), recorded(first)], [one, [[1033, 2]]], 'its own date is still free: exactly as before')
    shop.ok(await shop.returnStatus(first, 'completed', 'cancelled'), 'cancel it again')
    const second = shop.ok(await back(3), 'second').id
    assert.deepEqual([shelf(), recorded(second)], [[0, 1, 30], [[1033, 2], [1032, 1]]], 'a cancelled return holds no date')
    const before = shop.shelf()
    const rows = recorded(first)
    shop.ok(await shop.returnStatus(first, 'cancelled', 'completed'), 'the first comes back')
    assert.deepEqual([shelf(), recorded(first)], [[0, 3, 30], [[1032, 2]]], 'September is full again: its units go to August, and the return says so')
    assert.equal(world.row('SELECT batch_id FROM return_items WHERE return_id=?', first).batch_id, 1032)
    exact('restored beside another', 7)
    const after = shop.shelf()
    const action = shop.lastHistory().id
    shop.ok(await shop.step(action, 'undo'), 'undo'); assert.deepEqual([shop.shelf(), recorded(first)], [before, rows], 'Undo: the exact start, the recorded date too')
    shop.ok(await shop.step(action, 'redo'), 'redo'); assert.deepEqual([shop.shelf(), recorded(first)], [after, [[1032, 2]]])
    shop.ok(await shop.returnStatus(first, 'completed', 'cancelled'), 'cancelled again: off the date it went to'); assert.deepEqual(shop.shelf(), before)
  })
  await world.run(async () => {
    await sell12()
    const ids = []
    for (const quantity of [2, 2, 3]) { const id = shop.ok(await back(quantity), 'return').id; ids.push(id); shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel') }
    assert.deepEqual(ids.map(recorded), [[[1033, 2]], [[1033, 2]], [[1033, 2], [1032, 1]]], 'three cancelled returns, all of the same date')
    shop.ok(await shop.returnStatus(ids, 'cancelled', 'completed'), 'all three come back in one group')
    assert.deepEqual(shelf(), [0 + 0, 5, 30], 'September once, the other five to August')
    exact('three together', 5)
    shop.ok(await shop.step(shop.lastHistory().id, 'undo'), 'undo'); assert.deepEqual(shelf(), [0, 0, 28])
  })
  pass('a cancelled return holds no date; when its date is taken since, a restore uses one that still has units out; Undo is exact')

  // Damaged and not restocked units count as back, and damaged ones keep their dates.
  const restore = (quantity) => shop.call('POST', '/api/inventory/tagged-lots/restore', { productId: MASK, branchId: SHOP, quantity, conditionTag: 'damaged', reason: 'cleaned', client_request_id: shop.key('sellable') })
  await world.run(async () => {
    const start = shop.shelf()
    await sell12()
    const sold = shop.shelf()
    const mark = shop.movementMark()
    const id = shop.ok(await back(4, 'damaged'), '4 damaged').id
    assert.deepEqual([shelf(), held()], [[0, 0, 28], [0, 2, 2]], 'one held lot per date')
    assert.deepEqual(shop.movementsSince(mark).map((row) => [row.movement_type, row.batch_id, row.quantity]), [['damage_in', 1033, 2], ['damage_in', 1032, 2]])
    exact('4 damaged', 8)
    const damaged = shop.shelf()
    shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel it')
    assert.deepEqual([held(), { ...shop.shelf(), damaged: [] }], [[0, 0, 0], sold], 'the damaged units are out again')
    shop.ok(await shop.step(shop.lastHistory().id, 'undo'), 'undo'); assert.deepEqual(shop.shelf(), damaged)
    shop.ok(await back(3), '3 to the shelf'); assert.deepEqual(shelf(), [0, 3, 28], 'not to September, which has all its units back')
    exact('3 more', 5)
    shop.ok(await restore(4), 'the damaged ones are sellable again'); assert.deepEqual([shelf(), held()], [[0, 5, 30], [0, 0, 0]], 'back on their own dates')
    exact('sellable again', 5)
    shop.ok(await shop.cancel(1), 'cancel the sale')
    assert.deepEqual({ ...shop.shelf(), damaged: [] }, start, 'and every shelf figure is as before the sale')
  })
  await world.run(async () => {
    await sell12()
    shop.ok(await back(2, 'none'), '2 not restocked'); assert.deepEqual(shelf(), [0, 0, 28])
    shop.ok(await back(3), '3 to the shelf'); assert.deepEqual(shelf(), [0, 3, 28], 'the 2 that stay away count for the last date')
    shop.ok(await shop.cancel(1), 'cancel the sale'); exact('2 away for good', 2)
    assert.deepEqual(shelf(), [5, 5, 28])
  })
  pass('damaged units are held under the dates they came from and go back on sale there; units not restocked fill no date')

  // A damaged return whose date is taken: refused with its sentence, nothing changed; the way out works.
  await world.run(async () => {
    await sell12()
    const id = shop.ok(await back(2, 'damaged'), '2 damaged').id
    shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel it')
    shop.ok(await back(1), 'one goes to September')
    const before = shop.everything()
    shop.refused(await shop.returnStatus(id, 'cancelled', 'completed'), 'damaged_stock_no_room', 'restore the damaged return')
    shop.assertUntouched(before, 'refused restore')
    shop.ok(await back(2, 'damaged'), 'the way out the sentence names')
    assert.deepEqual([shelf(), held()], [[0, 0, 29], [0, 1, 1]])
    exact('way out', 9)
  })
  pass('a damaged return that would overfill its date is refused with its sentence and changes nothing')

  // Two exchanges, one after the other, and a return beside them.
  await world.run(async () => {
    await sell12()
    for (let k = 1; k <= 3; k += 1) shop.ok(await back(1, 'restock', { replacements: [{ product: 102, quantity: 1 }] }), `exchange ${k}`)
    assert.deepEqual(shelf(), [0, 1, 30])
    shop.ok(await back(3, 'damaged', { replacements: [{ product: 102, quantity: 1 }] }), 'exchange of 3 damaged')
    assert.deepEqual([shelf(), held()], [[0, 1, 30], [0, 3, 0]])
    exact('exchanges', 6)
    shop.ok(await back(6), 'the rest'); assert.deepEqual([shelf(), held()], [[5, 2, 30], [0, 3, 0]])
    exact('all back', 0)
  })
  pass('exchanges read the same figures: three of 1 and one of 3 damaged give every date its own units')

  // The edit of an old-money return (the only kind an edit accepts) takes its own units back first.
  await world.run(async () => {
    await sell12()
    shop.ok(await back(1), 'a return beside it')
    const id = shop.ok(await back(1), 'the edited return').id
    world.exec('UPDATE sales SET money_precision_version=0,calculated_total_usd=NULL,rounding_adjustment_usd=0 WHERE id=1')
    world.exec('UPDATE returns SET money_precision_version=0,calculated_refund_usd=NULL,rounding_adjustment_usd=0')
    const edit = (items) => shop.call('PATCH', `/api/returns/${id}`, { client_request_id: shop.key('edit'), expected_updated_at: world.row('SELECT updated_at FROM returns WHERE id=?', id).updated_at, reason: 'Exact walk',
      items: items.map(([quantity, action]) => ({ sale_item_id: line(), product_id: MASK, product_name: 'Clay Mask', quantity, stock_action: action, branch_id: SHOP })) })
    const one = shop.shelf()
    shop.ok(await edit([[4, 'restock']]), 'edit to 4'); assert.deepEqual([shelf(), recorded(id)], [[0, 3, 30], [[1033, 1], [1032, 3]]]); exact('edited to 4', 7)
    shop.ok(await edit([[4, 'damaged']]), 'edit to damaged'); assert.deepEqual([shelf(), held()], [[0, 0, 29], [0, 3, 1]]); exact('edited to damaged', 7)
    shop.ok(await edit([[2, 'damaged'], [2, 'restock']]), 'two lines of the same item')
    assert.deepEqual([shelf(), held()], [[0, 2, 29], [0, 1, 1]], 'the second line starts where the first ended'); exact('two lines', 7)
    shop.ok(await edit([[1, 'restock']]), 'edit back to 1'); assert.deepEqual(shop.shelf(), one, 'as before the edits')
    shop.ok(await shop.cancel(1), 'cancel the sale'); assert.deepEqual(shelf(), START)
  })
  pass('an edited return leaves the other returns their dates, in every choice and with the same item on two lines')

  // A return from before dates were recorded names its one date on the line only.
  await world.run(async () => {
    await sell12()
    const id = shop.ok(await back(2), 'an old return').id
    world.exec(`DELETE FROM return_item_batch_allocations WHERE return_item_id IN (SELECT id FROM return_items WHERE return_id=${id})`)
    shop.ok(await back(3), 'a new one'); assert.deepEqual(shelf(), [0, 3, 30]); exact('beside an old return', 7)
  })
  // What the old code already put on the wrong date stays there, and no more is added to it.
  await world.run(async () => {
    await sell12()
    shop.ok(await back(2), 'right'); const wrong = shop.ok(await back(2), 'wrong').id
    world.stockWrite(() => {
      world.exec(`UPDATE branch_batch_stock SET quantity=quantity-2 WHERE batch_id=1032 AND branch_id=${SHOP}`)
      world.exec(`UPDATE branch_batch_stock SET quantity=quantity+2 WHERE batch_id=1033 AND branch_id=${SHOP}`)
      world.exec(`UPDATE return_item_batch_allocations SET batch_id=1033 WHERE return_item_id IN (SELECT id FROM return_items WHERE return_id=${wrong})`)
    })
    assert.deepEqual(shelf(), [0, 0, 32])
    shop.ok(await back(3), 'three more'); assert.deepEqual(shelf(), [0, 3, 32])
    shop.ok(await shop.cancel(1), 'cancel the sale'); assert.deepEqual(shelf(), [5, 3, 32], 'the past mistake is 2 units, before and after')
    shop.checkFigures('after a past mistake')
  })
  pass('a return without recorded dates is counted by its line; a past mistake is neither corrected nor made larger')

  // Two people at once, and the same request twice.
  await world.run(async () => {
    await sell12()
    const both = await Promise.all([back(3), back(3)])
    const saved = both.filter((answer) => answer.status === 200).length
    assert.ok(saved >= 1 && both.every((answer) => [200, 409].includes(answer.status)), JSON.stringify(both.map((answer) => answer.status)))
    exact('two at once', 12 - 3 * saved)
    assert.deepEqual(shop.shelf(), atOnce.get(3 * saved))
    const mixed = await Promise.all([back(2), shop.cancel(1)])
    assert.ok(mixed.some((answer) => answer.status === 200))
    const cancelled = shop.saleRow(1).sale_status === 'cancelled'
    if (cancelled) assert.deepEqual(shelf(), START, 'a return beside the cancel of its sale: each date has its units once')
    exact('a return and a cancel at once')
  })
  await world.run(async () => {
    await sell12()
    shop.ok(await back(1), 'one'); const answer = await back(4)
    const once = shop.everything()
    const again = await shop.call('POST', '/api/returns', shop.last.body)
    assert.deepEqual([again.status, again.json], [answer.status, answer.json]); shop.assertUntouched(once, 'the same return again')
  })
  pass('two people at once and the same request twice leave every date exact')

  // 220 steps of whatever a day may bring, checked after every one.
  for (const seed of [7, 41]) await world.run(async () => {
    let state = seed
    const pick = (n) => { state = (state * 48271) % 2147483647; return state % n }
    await sell12()
    const returnsOf = (status) => world.rows("SELECT id FROM returns WHERE COALESCE(status,'completed')=? ORDER BY id", status).map((row) => row.id)
    const out = () => 12 - Number(world.row("SELECT COALESCE(SUM(ri.quantity),0) AS q FROM return_items ri JOIN returns r ON r.id=ri.return_id WHERE COALESCE(r.status,'completed')<>'cancelled'").q)
    const notRestocked = () => Number(world.row("SELECT COALESCE(SUM(ri.quantity),0) AS q FROM return_items ri JOIN returns r ON r.id=ri.return_id WHERE COALESCE(r.status,'completed')<>'cancelled' AND ri.stock_action='none'").q)
    let refusals = 0
    for (let step = 1; step <= 110; step += 1) {
      const what = pick(10)
      const cancelled = shop.saleRow(1).sale_status === 'cancelled'
      let answer = null
      if (cancelled) answer = await shop.bringBack(1)
      else if (what < 5 && out() > 0) answer = await back(1 + pick(Math.min(3, out())), ['restock', 'restock', 'damaged', 'none'][pick(4)])
      else if (what < 7 && returnsOf('completed').length) { const ids = returnsOf('completed'); answer = await shop.returnStatus(ids[pick(ids.length)], 'completed', 'cancelled') }
      else if (what < 9 && returnsOf('cancelled').length) { const ids = returnsOf('cancelled'); answer = await shop.returnStatus(ids[pick(ids.length)], 'cancelled', 'completed') }
      else if (what === 9) answer = pick(2) ? await shop.cancel(1) : await shop.groupStatus(1, 'cancelled')
      if (answer && answer.status !== 200) { assert.equal(answer.status, 409, `step ${step}: ${JSON.stringify(answer.json)}`); refusals += 1 }
      exact(`seed ${seed}, step ${step}`, (shop.saleRow(1).sale_status === 'cancelled' ? 0 : out()) + notRestocked())
    }
    assert.ok(refusals < 40, `${refusals} refusals`)
  })
  pass('220 random steps (return in every choice, cancel, restore, cancel and bring back the sale): every date exact after each')

  world.dispose()
  console.log(`\n${passed} checks passed`)
})().catch((error) => { console.error(error); process.exitCode = 1 })
