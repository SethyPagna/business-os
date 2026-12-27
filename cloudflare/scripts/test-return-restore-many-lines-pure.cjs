'use strict'
// A cancelled return comes back however many of its lines were sold from more than one received date: 26 lines, two returns of 13, and more lines than one statement
// can name. Each date gets back exactly what it gave. Whole Worker, full schema (harness/exact-world.cjs). Run: node scripts/test-return-restore-many-lines-pure.cjs
const { createDamagedLineShop, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

const FIRST = 2001

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }

;(async () => {
  const shop = await createDamagedLineShop()
  const { world } = shop
  const status = (id) => world.row('SELECT status FROM returns WHERE id=?', id).status
  const movements = () => Number(world.row('SELECT COUNT(*) AS n FROM inventory_movements').n)
  const recorded = () => world.rows('SELECT return_item_id AS line,batch_id AS batch,quantity AS q FROM return_item_batch_allocations ORDER BY id').map((row) => `${row.line}/${row.batch}/${row.q}`).join(' ')
  /** `count` products with 1 unit of July and 5 of August each, all sold on one receipt, 2 of each: every line takes from both dates. */
  const sellTwoDates = async (count) => {
    const products = Array.from({ length: count }, (_, index) => FIRST + index)
    world.stockWrite(() => products.forEach((id) => {
      world.exec(`INSERT INTO products(id,name,sku,barcode,category,unit,stock_quantity,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active) VALUES(${id},'Item ${id}','SKU-${id}','885000${id}','Skin','pcs',6,1,4100,0.4,1640,1)`)
      ;[[1, '2026-07-01', 1], [2, '2026-08-15', 5]].forEach(([ordinal, received, units]) => {
        world.exec(`INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,received_quantity,received_cost_usd,received_branch_id,unit_cost_usd,is_active,batch_number)
          VALUES(${id}${ordinal},${id},'lot-${id}${ordinal}','LOT${id}${ordinal}','${received}',${units},${units * 0.4},${SHOP},0.4,1,${ordinal})`)
        world.exec(`INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(${id}${ordinal},${SHOP},${units})`)
      })
      world.exec(`INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(${id},${SHOP},6)`)
    }))
    const sale = shop.ok(await shop.sell({ items: products.map((product) => ({ product, quantity: 2 })), payment: [{ method: 'ABA', amount_usd: 2 * count }] }), `sell ${count} lines`).id
    const lines = shop.saleItems(sale).map((row) => row.id)
    assert.equal(world.row('SELECT COUNT(*) AS n FROM (SELECT sale_item_id FROM sale_item_batch_allocations GROUP BY sale_item_id HAVING COUNT(*)=2)').n, count, 'every line was sold from two dates')
    return { sale, lines }
  }
  const back = async (sale, lines, quantity = 2) => shop.ok(await shop.returnItems(sale, lines.map((item) => ({ item, quantity }))), `return ${lines.length} lines`).id
  /** Cancel, restore and the restore's own Undo: each ends where it began. */
  const everyStep = async (returns, at) => {
    const returned = shop.shelf(), dates = recorded()
    shop.ok(await shop.returnStatus(returns, 'completed', 'cancelled'), `${at}: cancel`)
    const cancelled = shop.shelf()
    assert.notDeepEqual(cancelled, returned, `${at}: the units left the shelf again`)
    shop.ok(await shop.returnStatus(returns, 'cancelled', 'completed'), `${at}: restore`)
    assert.deepEqual(shop.shelf(), returned, `${at}: restored, every date as before the cancel`)
    assert.equal(recorded(), dates, `${at}: the recorded dates are the same`)
    returns.forEach((id) => assert.equal(status(id), 'completed', at))
    shop.ok(await shop.step(shop.lastHistory().id, 'undo'), `${at}: undo of the restore`); assert.deepEqual(shop.shelf(), cancelled, `${at}: restore undone`)
    shop.checkFigures(at)
  }

  for (const count of [25, 26]) await world.run(async () => {
    const { sale, lines } = await sellTwoDates(count)
    await everyStep([await back(sale, lines)], `one return of ${count} lines`)
  })
  pass('a return of 26 lines of two dates each is cancelled and restored like one of 25')

  await world.run(async () => {
    const { sale, lines } = await sellTwoDates(26)
    const returns = [await back(sale, lines.slice(0, 13)), await back(sale, lines.slice(13))]
    await everyStep(returns, 'two returns of 13 lines')
    const cancelled = shop.shelf()
    shop.ok(await shop.step(shop.lastHistory().id, 'redo'), 'redo of the restore')
    returns.forEach((id) => assert.equal(status(id), 'completed'))
    shop.ok(await shop.step(shop.lastHistory().id, 'undo'), 'undo again')
    assert.deepEqual(shop.shelf(), cancelled)
  })
  pass('two returns of 13 lines each are cancelled and restored together')

  // More lines than one statement can name: the lines after the first hundred must find their dates as well.
  await world.run(async () => {
    const { sale, lines } = await sellTwoDates(102)
    const inThree = async () => { const ids = []; for (const from of [0, 34, 68]) ids.push(await back(sale, lines.slice(from, from + 34), 1)); return ids }
    const first = await inThree()
    const once = shop.shelf()
    shop.ok(await shop.returnStatus(first, 'completed', 'cancelled'), '102 lines: cancel')
    const second = await inThree()
    assert.deepEqual(shop.shelf(), once, 'the later returns took the dates the first ones had')
    shop.ok(await shop.returnStatus(first, 'cancelled', 'completed'), '102 lines: restore')
    for (let id = FIRST; id < FIRST + 102; id += 1) assert.deepEqual([shop.lot(Number(`${id}1`), SHOP), shop.lot(Number(`${id}2`), SHOP)], [1, 5], `product ${id}: each date has what it had before the sale`)
    for (const id of [...first, ...second]) assert.equal(status(id), 'completed')
    shop.checkFigures('102 lines')
  })
  pass('102 lines in three returns: what other returns have given back since is asked for every line, not only for the first hundred')

  await world.run(async () => {
    const { sale, lines } = await sellTwoDates(26)
    const id = await back(sale, lines)
    const returned = shop.shelf()
    shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel')
    const key = shop.key('again')
    shop.ok(await shop.returnStatus(id, 'cancelled', 'completed', key), 'restore')
    const request = shop.last.body, count = movements()
    shop.ok(await shop.call('POST', '/api/returns/bulk', request), 'the same request again')
    assert.deepEqual([shop.shelf(), movements()], [returned, count], 'the same request twice moves the units once')
  })
  await world.run(async () => {
    const { sale, lines } = await sellTwoDates(26)
    const id = await back(sale, lines)
    const returned = shop.shelf()
    shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel')
    const answers = await Promise.all([shop.returnStatus(id, 'cancelled', 'completed'), shop.returnStatus(id, 'cancelled', 'completed')])
    assert.equal(answers.filter((answer) => answer.status === 200 && answer.json.changedCount === 1).length, 1, `one of the two brings it back: ${JSON.stringify(answers.map((answer) => answer.json)).slice(0, 400)}`)
    assert.ok(answers.every((answer) => answer.status === 409 || answer.status === 200), 'the other is told that nothing is left to do, or to look again')
    assert.deepEqual(shop.shelf(), returned, 'two people at once: the units come back once')
    shop.checkFigures('two at once')
  })
  pass('the same restore sent twice, and by two people at once, moves the units once')

  world.dispose()
  console.log(`\n${passed} passed (branch ${SHOP})`)
})().catch((error) => { console.error(error); process.exit(1) })
