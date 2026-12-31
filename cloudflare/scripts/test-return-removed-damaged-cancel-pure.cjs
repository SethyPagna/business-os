'use strict'
// A return saved as "Damaged, Remove entirely" can be cancelled: its refund, its loss and its place on the sale are taken back, and Undo, Redo and restore move
// between exactly two states. A damaged return whose kept units were used up later is still refused. Whole Worker, full schema (harness/exact-world.cjs).
// Run: node scripts/test-return-removed-damaged-cancel-pure.cjs
const { createDamagedLineShop, SERUM, CREAM, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }

;(async () => {
  const shop = await createDamagedLineShop()
  const { world } = shop
  const REMOVE = { stock_action: 'damaged', condition_tag: 'broken', damaged_disposition: 'remove' }
  const KEEP = { ...REMOVE, damaged_disposition: 'keep' }
  const lineOf = (sale, product) => shop.saleItems(sale).find((row) => row.product_id === product).id
  /** Return with the damaged choice, as the return window sends it. */
  const giveBack = async (sale, lines) => {
    const quote = shop.ok(await shop.quote(sale, lines.map(({ item, quantity }) => ({ item, quantity }))), 'quote')
    const { customer_return_create_version: _c, customer_return_edit_version: _e, exchange: _x, ...expected } = quote
    return shop.call('POST', '/api/returns', {
      client_request_id: shop.key('ret'), money_precision_version: 1, sale_id: sale, reason: 'Exact walk', return_type: 'restock', expected_quote: expected,
      items: lines.map(({ item, quantity, choice }) => ({ sale_item_id: item, quantity, branch_id: SHOP, ...choice })),
    })
  }
  const open = async () => shop.ok(await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 100, opening_float_khr: 0 }, { as: 'clerk' }), 'open a shift')
  const lots = () => world.rows('SELECT product_id,return_id,quantity,quantity_remaining FROM damaged_stock_lots ORDER BY id').map((row) => ({ ...row }))
  /** What the shop sees: the stock, the sale, the day's figures with its losses, and the drawer. */
  const seen = async (sale) => {
    const day = world.row("SELECT date('now','+7 hours') AS day").day
    const { stock: _s, ...figures } = shop.shelf()
    return {
      stock: { branch: figures.branch, dates: figures.dates, totals: figures.totals, held: lots().reduce((sum, lot) => sum + lot.quantity_remaining, 0) },
      sale: world.row('SELECT sale_status,return_state,total_usd,amount_paid_usd FROM sales WHERE id=?', sale),
      report: shop.ok(await shop.call('GET', `/api/reports/overview?startDate=${day}&endDate=${day}`, undefined, { as: 'admin' }), 'report'),
      drawer: await drawer(),
    }
  }
  // The open shift counts what happened before this second, so its figure is read a second later.
  const drawer = async () => {
    if (!world.row('SELECT id FROM shift_sessions LIMIT 1')) return null
    await new Promise((resolve) => setTimeout(resolve, 1100))
    return shop.ok(await shop.call('GET', '/api/shifts/1/history', undefined, { as: 'admin' }), 'shift').shift.reconciliation.expected
  }
  // The cost of the thrown units is already in the sale's cost of goods, so it stands beside the losses and never in them.
  const lossIn = (state) => {
    assert.equal(state.report.sales.totals.removal_loss_usd, 0, 'profit counts the cost once')
    return state.report.sales.totals.removal_loss_returned_usd
  }
  const operations = () => world.rows("SELECT movement_type,removal_kind FROM inventory_movements WHERE movement_type IN ('damage_in','write_off','damage_reversal') ORDER BY id").map((row) => `${row.movement_type}:${row.removal_kind}`)
  const same = (now, then, at) => {
    const plain = (value) => JSON.parse(JSON.stringify(value, (key, entry) => /server_time|generated_at|now|as_of|elapsed|updated_at/.test(key) ? undefined : entry))
    assert.deepEqual(plain(now), plain(then), at)
  }

  for (const quantity of [1, 2]) await world.run(async () => {
    shop.as = 'clerk'
    await open()
    const sale = shop.ok(await shop.sell({ items: [{ product: SERUM, quantity: 2 }], payment: [{ method: 'Cash', amount_usd: 25 }] }), 'sell').id
    const start = await seen(sale)
    const mark = shop.movementMark()
    const id = shop.ok(await giveBack(sale, [{ item: lineOf(sale, SERUM), quantity, choice: REMOVE }]), 'return, remove entirely').id
    const returned = await seen(sale)
    const cost = shop.saleItems(sale)[0].cost_price_usd
    assert.deepEqual([lossIn(start), lossIn(returned)], [0, Math.round(cost * quantity * 100) / 100], 'the loss is counted at the cost of the sale')
    assert.notDeepEqual(returned.sale, start.sale)
    assert.notDeepEqual(returned.drawer, start.drawer, 'the refund left the drawer')

    const answer = await shop.returnStatus(id, 'completed', 'cancelled')
    shop.ok(answer, 'cancel the return')
    same(await seen(sale), start, 'cancelled: the stock, the sale, the report and the drawer are as before the return')
    assert.deepEqual(lots(), [{ product_id: SERUM, return_id: id, quantity, quantity_remaining: 0 }])
    const rows = shop.movementsSince(mark)
    assert.deepEqual(rows.map((row) => [row.movement_type, row.quantity]), [['damage_in', quantity], ['write_off', quantity], ['damage_in', quantity], ['damage_reversal', -quantity]], 'both steps are taken back, each in its own row')
    assert.ok(rows.every((row) => row.unit_cost_usd === cost && row.batch_id === rows[0].batch_id && row.branch_id === SHOP), 'at the same cost, received date and branch')
    shop.checkFigures('cancelled')

    const action = shop.lastHistory().id
    for (const round of [1, 2]) {
      shop.ok(await shop.step(action, 'undo'), `undo ${round}`); same(await seen(sale), returned, `undone ${round}: as after the return, with its loss`)
      shop.ok(await shop.step(action, 'redo'), `redo ${round}`); same(await seen(sale), start, `redone ${round}`)
    }
    shop.ok(await shop.returnStatus(id, 'cancelled', 'completed'), 'restore'); same(await seen(sale), returned, 'restored')
    assert.deepEqual([...new Set(operations())].sort(), ['damage_in:null', 'damage_reversal:null', 'write_off:broken'], 'every write-off says Broken, the first one and the ones booked again')
    shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel again'); same(await seen(sale), start, 'cancelled again')

    // The same units can be returned again, this time as they should have been.
    shop.ok(await shop.returnItems(sale, [{ item: lineOf(sale, SERUM), quantity }]), 'the right return')
    assert.equal(lossIn(await seen(sale)), 0, 'without a loss')
    shop.checkFigures('returned again')
  })
  shop.as = 'admin'
  pass('cancel, Undo, Redo and restore of a removed damaged return move stock, sale, report, loss and drawer between exactly two states')

  // Kept and removed side by side, two removed lines of one product, and a line back on the shelf.
  await world.run(async () => {
    const sale = shop.ok(await shop.sell({ items: [{ product: SERUM, quantity: 2 }, { product: CREAM, quantity: 3 }, { product: SERUM, quantity: 4, price: 10 }], payment: [{ method: 'ABA', amount_usd: 130.97 }] }), 'sell').id
    const start = await seen(sale)
    const [first, cream, second] = shop.saleItems(sale).map((row) => row.id)
    const id = shop.ok(await giveBack(sale, [{ item: first, quantity: 1, choice: REMOVE }, { item: second, quantity: 1, choice: REMOVE }, { item: cream, quantity: 2, choice: KEEP }]), 'return').id
    const returned = await seen(sale)
    assert.equal(returned.stock.held, 2)
    shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel'); same(await seen(sale), start, 'cancelled')
    const action = shop.lastHistory().id
    shop.ok(await shop.step(action, 'undo'), 'undo'); same(await seen(sale), returned, 'undone')
    shop.ok(await shop.step(action, 'redo'), 'redo'); same(await seen(sale), start, 'redone')
  })
  pass('removed and kept lines of one return, two of them of the same item and number, are taken back together')

  await world.run(async () => {
    const sales = []
    for (let n = 0; n < 2; n += 1) sales.push(shop.ok(await shop.sell({ items: [{ product: SERUM, quantity: 2 }], payment: [{ method: 'Cash', amount_usd: 25 }] }), 'sell').id)
    const before = await seen(sales[0])
    const ids = []
    for (const sale of sales) ids.push(shop.ok(await giveBack(sale, [{ item: lineOf(sale, SERUM), quantity: 2, choice: REMOVE }]), 'return').id)
    const key = shop.key('twice')
    const [one, two] = [await shop.returnStatus(ids, 'completed', 'cancelled', key), await shop.returnStatus(ids, 'completed', 'cancelled')]
    shop.ok(one, 'both at once')
    assert.equal(two.json?.changedCount ?? 0, 0, 'a second person finds nothing left to cancel')
    same(await seen(sales[0]), before, 'both taken back once')
    assert.equal(world.row("SELECT COUNT(*) AS n FROM inventory_movements WHERE movement_type='damage_reversal'").n, 2)
  })
  pass('a group is taken back at once; a second person cancelling the same returns changes nothing')

  // Kept as damaged and then thrown away: that loss came later and is not the return's.
  await world.run(async () => {
    const sale = shop.ok(await shop.sell({ items: [{ product: SERUM, quantity: 2 }], payment: [{ method: 'Cash', amount_usd: 25 }] }), 'sell').id
    const id = shop.ok(await giveBack(sale, [{ item: lineOf(sale, SERUM), quantity: 2, choice: KEEP }]), 'return, keep').id
    const lot = world.row('SELECT id FROM damaged_stock_lots WHERE return_id=?', id).id
    world.stockWrite(() => world.exec(`UPDATE damaged_stock_lots SET quantity_remaining=0 WHERE id=${lot};
      INSERT INTO inventory_movements(product_id,product_name,branch_id,movement_type,quantity,unit_cost_usd,total_cost_usd,reason,reference_id) VALUES(${SERUM},'Rose Serum',${SHOP},'write_off',2,5.1,10.2,'thrown away','damaged_lot:${lot}')`))
    const before = shop.everything()
    const answer = await shop.returnStatus(id, 'completed', 'cancelled')
    assert.equal(answer.status, 409, JSON.stringify(answer.json))
    shop.assertUntouched(before, 'refused')
  })
  pass('units kept as damaged and thrown away later still refuse the cancel, and nothing is written')

  // The branch was closed after the return: held units move to the branch that took its place, an emptied lot stays where it was.
  await world.run(async () => {
    const sale = shop.ok(await shop.sell({ items: [{ product: SERUM, quantity: 2 }], payment: [{ method: 'Cash', amount_usd: 25 }] }), 'sell').id
    const id = shop.ok(await giveBack(sale, [{ item: lineOf(sale, SERUM), quantity: 1, choice: REMOVE }]), 'return').id
    world.exec(`INSERT INTO branches(id,name,role,is_active,is_default) VALUES(9,'New Shop','shop',1,0); UPDATE branches SET is_active=0,is_default=0,successor_branch_id=9 WHERE id=${SHOP}`)
    world.fresh()
    const before = shop.shelf()
    const row = world.row('SELECT return_type,updated_at FROM returns WHERE id=?', id)
    const cancel = (headers) => shop.call('POST', '/api/returns/bulk', { client_request_id: shop.key('closed'), field: 'status', source: 'completed', target: 'cancelled',
      items: [{ id, expected_status: 'completed', expected_method: row.return_type, expected_updated_at: row.updated_at }] }, { headers })
    shop.ok(await cancel({ 'X-Branch-Redirect': '9' }), 'cancel')
    assert.deepEqual(shop.shelf(), before, 'nothing moves for goods that were destroyed')
    assert.equal(world.row("SELECT branch_id FROM inventory_movements WHERE movement_type='damage_reversal'").branch_id, SHOP, 'taken back where it was written off')
  })
  pass('after the branch was closed such a return is still taken back, and no stock moves')

  world.dispose()
  console.log(`\n${passed} passed`)
})().catch((error) => { console.error(error); process.exit(1) })
