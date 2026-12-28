'use strict'
// Two roads that lower stock and used to write their own text: the quantity of one received date (PATCH /api/batches/:id/branches/:branchId) and a merge that writes the other
// product's stock off. Both ask a saved reason and the Note (lib/stockKindRule.ts); a merge refuses a reason that is no loss, and its units count as that loss at the cost of their
// received dates. A page from before the choice gets a sentence that says to reload, nothing is written, and the same request goes through once it carries both. Whole Worker, full schema.
// Run (from cloudflare/): node scripts/test-stock-kind-dates-and-merges-pure.cjs
const { createDamagedLineShop, SERUM, CREAM, SHOP, STORE, assert } = require('./harness/damaged-line-shop.cjs')

const TWIN = 201
let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }

;(async () => {
  const shop = await createDamagedLineShop()
  const { world } = shop
  // The twin of Rose Serum: 4 of one date at the shop (5.5 each), 2 of a date without a cost at the store, and 1 more at the shop on no date.
  const seedTwin = () => world.stockWrite(() => world.exec(`INSERT INTO products(id,name,sku,barcode,category,unit,stock_quantity,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active)
      SELECT ${TWIN},name,'SKU-${TWIN}',barcode,category,unit,7,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,1 FROM products WHERE id=${SERUM};
    INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,unit_cost_usd,is_active,batch_number) VALUES(2011,${TWIN},'twin-a','TA','2026-08-03',5.5,1,1),(2012,${TWIN},'twin-b','TB','2026-08-09',NULL,1,2);
    INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(2011,${SHOP},4),(2012,${STORE},2);
    INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(${TWIN},${SHOP},5),(${TWIN},${STORE},2)`))
  const setDate = (body, key) => shop.call('PATCH', `/api/batches/1011/branches/${SHOP}`, { client_request_id: key ?? shop.key('date'), ...body })
  const merge = (body = {}) => shop.call('POST', '/api/products/possible-duplicates/merge', { keepId: SERUM, mergeId: TWIN, stock: 'write_off', ...body })
  const losses = async () => {
    const day = world.row("SELECT date('now','+7 hours') AS day").day
    const { totals } = shop.ok(await shop.call('GET', `/api/reports/overview?startDate=${day}&endDate=${day}`), 'report').sales
    return Object.fromEntries(['usd', 'qty', 'unvalued_rows', 'broken_usd', 'broken_qty', 'lost_usd', 'lost_qty', 'unsorted_qty'].map((name) => [name, totals[`removal_loss_${name}`]]))
  }
  const NONE = { usd: 0, qty: 0, unvalued_rows: 0, broken_usd: 0, broken_qty: 0, lost_usd: 0, lost_qty: 0, unsorted_qty: 0 }
  const since = (mark) => world.rows('SELECT movement_type t,product_id p,branch_id b,batch_id lot,quantity q,unit_cost_usd cost,total_cost_usd total,removal_kind kind,reason FROM inventory_movements WHERE id>? ORDER BY id', mark).map((row) => ({ ...row }))
  const refused = async (send, status, code, words) => {
    const before = shop.everything(), answer = await send()
    assert.deepEqual([answer.status, answer.json?.code], [status, code], JSON.stringify(answer.json))
    for (const word of words) assert.ok(answer.json.error.includes(word), `${word} in: ${answer.json.error}`)
    shop.assertUntouched(before, code)
  }
  const RELOAD = ['reload', 'បើកទំព័រឡើងវិញ']

  await world.run(async () => {
    await refused(() => setDate({ quantity: 28 }, 'old-page-0001'), 400, 'stock_reason_required', ['Choose a reason from the list', ...RELOAD])
    await refused(() => setDate({ quantity: 28, reason: 'counted' }), 400, 'stock_reason_required', RELOAD)
    await refused(() => setDate({ quantity: 28, removal_kind: 'lost', reason: 'counted' }), 400, 'stock_reason_required', RELOAD)
    await refused(() => setDate({ quantity: 28, stock_reason: 'Missing', reason: '  ' }), 400, 'stock_note_required', ['Write a note', ...RELOAD])
    await refused(() => setDate({ quantity: 31 }), 400, 'stock_note_required', RELOAD)
    const mark = shop.movementMark()
    shop.ok(await setDate({ quantity: 28, stock_reason: 'Missing', reason: 'Not on the shelf' }, 'old-page-0001'), 'the refused request goes through once it says why')
    const [row, ...more] = since(mark)
    assert.deepEqual([more.length, row.t, row.q, row.lot, row.kind, row.cost], [0, 'remove', 2, 1011, 'lost', 5.1])
    assert.match(row.reason, /^Missing: Not on the shelf \(/, 'the reason and the person\'s own words')
    assert.deepEqual(await losses(), { ...NONE, usd: 10.2, qty: 2, lost_usd: 10.2, lost_qty: 2 })
    shop.ok(await setDate({ quantity: 27, stock_reason: 'Correction', reason: 'Counted twice' }), 'correction')
    assert.equal((await losses()).qty, 2, 'a correction is no loss')
    shop.ok(await setDate({ quantity: 29, reason: 'Two were behind the box' }), 'higher')
    assert.deepEqual(since(mark).map((line) => [line.t, line.q, line.kind]), [['remove', 2, 'lost'], ['remove', 1, 'count'], ['adjustment', 2, null]])
    shop.ok(await setDate({ quantity: 29 }), 'the same figure asks nothing')
    shop.checkFigures('dates')
  })
  pass('the quantity of a received date asks reason and Note, and an old page is told to reload')

  // A twin with movements of its own has them moved to the kept product; one without any must be written off and undone the same way.
  for (const history of [false, true]) await world.run(async () => {
    seedTwin()
    if (history) world.exec(`INSERT INTO inventory_movements(product_id,product_name,branch_id,movement_type,quantity,reason,batch_id) VALUES(${TWIN},'Rose Serum',${SHOP},'add',4,'received',2011)`)
    await refused(() => merge(), 400, 'stock_reason_required', ['Choose a reason from the list', ...RELOAD])
    await refused(() => merge({ stock_reason: 'Correction', reason: 'counted' }), 400, 'stock_line_not_a_loss', ['broken or lost goods'])
    await refused(() => merge({ stock_reason: 'Broken' }), 400, 'stock_note_required', ['Write a note'])
    const mark = shop.movementMark(), start = { shelf: shop.shelf(), rows: world.row('SELECT COUNT(*) n FROM inventory_movements').n }
    shop.ok(await merge({ stock_reason: 'Broken', reason: 'Leaked in the box' }), 'merge')
    const shown = () => world.rows("SELECT product_id p,branch_id b,batch_id lot,quantity q,unit_cost_usd cost,total_cost_usd total,removal_kind kind FROM inventory_movements WHERE movement_type='write_off' ORDER BY b,lot IS NULL,lot").map((row) => ({ ...row }))
    const LOSS = [
      { p: SERUM, b: SHOP, lot: 2011, q: 4, cost: 5.5, total: 22, kind: 'broken' },
      { p: SERUM, b: SHOP, lot: null, q: 1, cost: null, total: null, kind: 'broken' },
      { p: SERUM, b: STORE, lot: 2012, q: 2, cost: null, total: null, kind: 'broken' },
    ]
    assert.deepEqual(shown(), LOSS, 'one row per received date at its own cost; units on no date have none')
    const written = since(mark)
    assert.equal(written.length, 3, 'and no second row for the same units')
    assert.ok(written.every((row) => row.reason.startsWith('Broken: Leaked in the box -- Duplicate product "Rose Serum"')), written[0].reason)
    const LOSSES = { ...NONE, usd: 22, qty: 7, unvalued_rows: 2, broken_usd: 22, broken_qty: 7 }
    assert.deepEqual(await losses(), LOSSES)
    const audit = JSON.parse(world.row("SELECT details FROM audit_logs WHERE action='merge_duplicate' ORDER BY id DESC LIMIT 1").details)
    assert.deepEqual([audit.stockDisposition, audit.removal_kind, audit.reason, audit.quantityWrittenOff], ['write_off', 'broken', 'Broken: Leaked in the box', 7])
    const merged = shop.shelf()
    const action = shop.lastHistory().id
    for (const round of [1, 2]) {
      shop.ok(await shop.step(action, 'undo'), `undo ${round}`)
      assert.deepEqual([shop.shelf(), world.row('SELECT COUNT(*) n FROM inventory_movements').n, await losses()], [start.shelf, start.rows, NONE], `undone ${round}: stock, movements and losses as before the merge`)
      shop.ok(await shop.step(action, 'redo'), `redo ${round}`)
      assert.deepEqual([shop.shelf(), shown(), await losses()], [merged, LOSS, LOSSES], `redone ${round}: the same loss, by the same words`)
      assert.ok(world.row("SELECT reason FROM inventory_movements WHERE movement_type='write_off' LIMIT 1").reason.startsWith('Broken: Leaked in the box -- '))
    }
  })
  pass('a merge that writes stock off asks a reason that is a loss and a Note, counts once at cost, and Undo and Redo move between two exact states')

  // A reason nobody has marked yet: the units are gone all the same, so they are a loss, not sorted; Undo and Redo keep that.
  await world.run(async () => {
    seedTwin()
    world.raw.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('inventory_saved_reasons',?)").run(JSON.stringify([{ type: 'adjust', label: 'Expired', counts_as: 'broken' }, { type: 'adjust', label: 'Shelf 3' }]))
    const mark = shop.movementMark()
    shop.ok(await merge({ stock_reason: 'Shelf 3', reason: 'Old box' }), 'merge')
    const wrote = since(mark).map((row) => [row.t, row.q, row.kind])
    assert.deepEqual([wrote.length, wrote.every(([type, , kind]) => type === 'write_off' && kind === null)], [3, true], JSON.stringify(wrote))
    const UNSORTED = { ...NONE, usd: 22, qty: 7, unvalued_rows: 2, unsorted_qty: 7 }
    assert.deepEqual(await losses(), UNSORTED)
    const action = shop.lastHistory().id
    shop.ok(await shop.step(action, 'undo'), 'undo')
    assert.deepEqual(await losses(), NONE)
    shop.ok(await shop.step(action, 'redo'), 'redo')
    assert.deepEqual(await losses(), UNSORTED)
  })
  pass('a merge with a reason nobody has marked yet is a loss that is not sorted, also after Undo and Redo')

  await world.run(async () => {
    seedTwin()
    shop.ok(await merge({ stock_reason: 'Missing', reason: 'x' }), 'merge')
    const action = shop.lastHistory().id
    shop.ok(await shop.step(action, 'undo'), 'undo')
    world.exec("UPDATE undo_snapshots SET payload_json=json_remove(payload_json,'$.removal') WHERE kind='product.merge'")
    const mark = shop.movementMark()
    shop.ok(await shop.step(action, 'redo'), 'redo of a merge from before the choice')
    assert.deepEqual(since(mark).map((row) => [row.t, row.b, row.q, row.kind]).sort(), [['adjustment', SHOP, -5, null], ['adjustment', STORE, -2, null]].sort(), 'written as that merge wrote it')
    assert.deepEqual(await losses(), NONE, 'nothing is chosen for the person, so the past figure does not move')
    shop.ok(await shop.step(action, 'undo'), 'undo again')
  })
  pass('a merge from before the choice is undone and redone as it was')

  await world.run(async () => {
    seedTwin()
    shop.ok(await merge({ stock: 'merge' }), 'moving the stock asks nothing')
    assert.deepEqual(await losses(), NONE)
    world.stockWrite(() => world.exec(`INSERT INTO products(id,name,sku,barcode,category,unit,stock_quantity,selling_price_usd,is_active) SELECT 202,name,'SKU-202',barcode,category,unit,0,selling_price_usd,1 FROM products WHERE id=${CREAM}`))
    shop.ok(await shop.call('POST', '/api/products/possible-duplicates/merge', { keepId: CREAM, mergeId: 202, stock: 'write_off' }), 'a product without stock has nothing to say')
    assert.deepEqual(await losses(), NONE)
  })
  pass('a merge that moves the stock, or has none, asks nothing')

  // The stock window and Set Out of Stock of a page from before the choice: the same body the page kept is sent again, or goes through once it says why.
  await world.run(async () => {
    const key = 'old-session-0001', lines = (more = {}) => [
      { key: 'up', wire: 'adjust', body: { productId: CREAM, branchId: SHOP, type: 'set', setScope: 'lot', batchId: 1051, quantity: 14, expectedLotQuantity: 12, reason: 'Stock out 28/12', client_request_id: `${key}-up` } },
      { key: 'out', wire: 'adjust', body: { productId: SERUM, branchId: SHOP, type: 'remove', quantity: 2, batchId: 1011, reason: 'Stock out 28/12', client_request_id: `${key}-out`, ...more } },
    ]
    const commit = async (more) => (await shop.call('POST', '/api/inventory/fast-stock-in/commit', { lines: lines(more) })).json.results
    const first = await commit()
    assert.deepEqual(first.map((line) => Boolean(line.ok)), [true, false], JSON.stringify(first))
    assert.equal(first[1].code, 'stock_reason_required')
    for (const word of RELOAD) assert.ok(first[1].error.includes(word), first[1].error)
    const mark = shop.movementMark(), stock = shop.stock(CREAM, SHOP)
    const second = await commit({ stock_reason: 'Broken', reason: 'Cap cracked' })
    assert.deepEqual(second.map((line) => [Boolean(line.ok), Boolean(line.replayed)]), [[true, true], [true, false]], JSON.stringify(second))
    assert.deepEqual([since(mark).map((row) => [row.t, row.q, row.kind, row.reason]), shop.stock(CREAM, SHOP)], [[['remove', 2, 'broken', 'Broken: Cap cracked']], stock], 'the saved line is not saved twice, the refused one keeps its request id')

    const clear = (more) => shop.call('POST', '/api/inventory/clear', { client_request_id: 'old-clear-0001', products: [{ productId: 103, shown: shop.stock(103, SHOP) }], ...more })
    await refused(() => clear({ reason: 'Bulk set out of stock' }), 400, 'stock_reason_required', RELOAD)
    const cleared = shop.stock(103, SHOP)
    shop.ok(await clear({ reason: 'Gone', stock_reason: 'Missing' }), 'clear')
    // The answer got lost: the page sends its first body again. It is told about its saved request before it is asked anything.
    const again = await shop.call('POST', '/api/inventory/clear', { client_request_id: 'old-clear-0001', products: [{ productId: 103, shown: cleared }], reason: 'Gone', stock_reason: 'Missing' })
    assert.deepEqual([again.status, again.json.replayed], [200, true])
    const other = await shop.call('POST', '/api/inventory/clear', { client_request_id: 'old-clear-0001', products: [{ productId: 103, shown: cleared }], reason: 'Gone' })
    assert.notEqual(other.json.code, 'stock_reason_required', 'the saved request is looked up first')
    shop.checkFigures('old page')
  })
  pass('an old page is told to reload, a line that was saved is never saved twice, and the refused line goes through with the same request id')

  world.dispose()
  console.log(`\n${passed} passed`)
})().catch((error) => { console.error(error); process.exit(1) })
