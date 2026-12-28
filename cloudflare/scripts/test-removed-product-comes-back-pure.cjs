'use strict'
// Goods of a product that was removed from the catalog come back: a return, a damaged return, a cancelled sale, alone or in a group. The same write brings the
// product back as it was, the answer and the history name it, and taking the goods away again removes it again unless something else has happened to it.
// Whole Worker, full schema (harness/exact-world.cjs). Run: node scripts/test-removed-product-comes-back-pure.cjs
const { createDamagedLineShop, SERUM, SHOP, STORE, assert } = require('./harness/damaged-line-shop.cjs')

const MASK = 103 // at the shop: 5 of 1 July, 5 of 15 August, 30 of 20 September
const NAME = 'Clay Mask'

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }

;(async () => {
  // The till: everything about sales and returns, nothing about products.
  const shop = await createDamagedLineShop({ accounts: { till: { permissions: { pos: true, sales: true, returns: true } } } })
  const { world } = shop
  shop.ok(await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 500, opening_float_khr: 0 }, { as: 'till' }), 'open a shift')
  const active =(id = MASK) => world.row('SELECT is_active FROM products WHERE id=?', id).is_active
  const lineOf = (sale, product = MASK) => shop.saleItems(sale).find((row) => row.product_id === product).id
  /** Every row that is the product: its own, its received dates and where they stand. */
  const product = (id = MASK) => JSON.stringify([
    world.rows('SELECT * FROM products WHERE id=?', id), world.rows('SELECT * FROM product_batches WHERE variant_product_id=? ORDER BY id', id),
    world.rows('SELECT s.* FROM branch_batch_stock s JOIN product_batches b ON b.id=s.batch_id WHERE b.variant_product_id=? ORDER BY s.id', id),
  ])
  const datesOn = () => world.rows('SELECT id,is_active FROM product_batches WHERE variant_product_id=? ORDER BY id', MASK).map((row) => [row.id, row.is_active])
  const withoutTimes =(rows) => rows.replace(/"updated_at":"[^"]*"/g, '')
  const audits = (action) => world.rows("SELECT user_name,entity_id,details FROM audit_logs WHERE entity='product' AND action=? ORDER BY id", action).map((row) => ({ ...row, details: JSON.parse(row.details) }))
  const flags = () => world.rows("SELECT key FROM system_flags WHERE key LIKE 'bring_back%'").length
  const sellAll = async (quantity = 40, extra = []) => shop.ok(await shop.sell({ items: [{ product: MASK, quantity }, ...extra], payment: [{ method: 'ABA', amount_usd: 500 }] }), 'sell').id
  const remove = {
    'clean-up': async () => shop.ok(await shop.call('POST', '/api/products/zero-quantity-delete', { ids: [MASK] }, { as: 'admin' }), 'clean-up'),
    'one by one': async () => shop.ok(await shop.call('DELETE', `/api/products/${MASK}`, { client_request_id: shop.key('rm'), reason: 'not sold any more' }, { as: 'admin' }), 'remove'),
  }
  const removeIt = async (way) => { await remove[way](); assert.equal(active(), 0, `${way}: the product is removed`); return product() }
  const giveBack = async (sale, lines, choice, key = shop.key('ret')) => {
    const quote = shop.ok(await shop.quote(sale, lines), 'quote')
    const { customer_return_create_version: _c, customer_return_edit_version: _e, exchange: _x, ...expected } = quote
    return shop.call('POST', '/api/returns', { client_request_id: key, money_precision_version: 1, sale_id: sale, reason: 'Exact walk', return_type: 'restock', expected_quote: expected,
      items: lines.map(({ item, quantity }) => ({ sale_item_id: item, quantity, branch_id: SHOP, ...choice })) })
  }
  const KEEP = { stock_action: 'damaged', condition_tag: 'broken', damaged_disposition: 'keep' }
  const THROWN = { ...KEEP, damaged_disposition: 'remove' }
  const saysBack = (answer, at) => { assert.deepEqual(answer.products_back, [NAME], `${at}: the answer names it`); assert.equal(active(), 1, at); assert.equal(flags(), 0, `${at}: no marker stays`); shop.checkFigures(at) }
  const saysGone = (answer, at) => { assert.deepEqual(answer.products_removed_again, [NAME], `${at}: the answer names it`); assert.equal(active(), 0, at); assert.equal(flags(), 0, `${at}: no marker stays`); shop.checkFigures(at) }
  const saysBackId = (answer) => { saysBack(answer, 'return of one'); return answer.id }
  const silent = (answer, at) => assert.deepEqual([answer.products_back, answer.products_removed_again, answer.products_kept], [undefined, undefined, undefined], `${at}: nothing to say`)

  // Each road there, and its own way back and there again.
  const roads = {
    'return to stock': { there: (sale) => shop.returnItems(sale, [{ item: lineOf(sale), quantity: 3 }]), back: (id) => shop.returnStatus(id, 'completed', 'cancelled'), again: (id) => shop.returnStatus(id, 'cancelled', 'completed') },
    'return as damaged': { there: (sale) => giveBack(sale, [{ item: lineOf(sale), quantity: 3 }], KEEP), back: (id) => shop.returnStatus(id, 'completed', 'cancelled'), again: (id) => shop.returnStatus(id, 'cancelled', 'completed') },
    'group cancel': { there: (sale) => shop.groupStatus(sale, 'cancelled'), back: () => shop.step(shop.lastHistory().id, 'undo'), again: () => shop.step(shop.lastHistory().id, 'redo') },
    'group of returns, by Undo': {
      there: async (sale) => { const answer = await shop.returnItems(sale, [{ item: lineOf(sale), quantity: 3 }]); return answer },
      back: (id) => shop.returnStatus(id, 'completed', 'cancelled'), again: () => shop.step(shop.lastHistory().id, 'undo'), last: () => shop.step(shop.lastHistory().id, 'redo'),
    },
  }
  for (const way of Object.keys(remove)) for (const [road, step] of Object.entries(roads)) await world.run(async () => {
    const at = `${way}, ${road}`
    shop.as = 'till'
    const sold = product()
    const sale = await sellAll()
    const before = datesOn()
    const removed = await removeIt(way)
    const there = shop.ok(await step.there(sale), at)
    saysBack(there, at)
    assert.deepEqual(datesOn(), before, `${at}: the received dates are on as before the removal`)
    if (/cancel/.test(road)) assert.equal(withoutTimes(product()), withoutTimes(sold), `${at}: the product and its dates are as before the sale, but for the time`)
    const [line] = audits('product_removal_undo')
    assert.deepEqual([line.user_name, Number(line.entity_id), line.details.productName, line.details.reason], ['till', MASK, NAME, 'Its goods came back'], `${at}: the history says who and why`)
    assert.ok(line.details.receipt.length === 1 && String(line.details.receipt[0]).includes(shop.saleRow(sale).receipt_number), `${at}: the history names the receipt: ${JSON.stringify(line.details.receipt)}`)
    const after = shop.shelf()

    saysGone(shop.ok(await step.back(there.id, sale), `${at}: and back`), `${at}: and back`)
    assert.equal(product(), removed, `${at}: every row of the product is as the removal left it, times too`)
    assert.equal(audits('product_removal_redo').length, 1)

    saysBack(shop.ok(await step.again(there.id, sale), `${at}: again`), `${at}: again`)
    assert.deepEqual({ ...shop.shelf(), damaged: null }, { ...after, damaged: null }, `${at}: again the same stock`)
    if (step.last) { saysGone(shop.ok(await step.last(), `${at}: redo`), `${at}: redo`); assert.equal(product(), removed, `${at}: redone, exactly as removed`) }
  })
  pass('return, damaged return and group cancel bring a removed product back as it was, by a person without any product right; the way back removes it again, exactly')

  await world.run(async () => {
    shop.as = 'till'
    const sale = await sellAll()
    const removed = await removeIt('clean-up')
    for (const [name, choice] of [['no restock', { stock_action: 'none' }], ['thrown away', THROWN]]) {
      const answer = shop.ok(await giveBack(sale, [{ item: lineOf(sale), quantity: 1 }], choice), name)
      silent(answer, name)
      assert.equal(product(), removed, `${name}: the product stays removed, untouched`)
      silent(shop.ok(await shop.returnStatus(answer.id, 'completed', 'cancelled'), `${name}: cancel`), `${name}: cancel`)
      assert.equal(product(), removed)
    }
    assert.equal(audits('product_removal_undo').length, 0)
  })
  pass('a return without restock, or with the units thrown away, leaves the product removed')

  // Something else happened to the product since: it stays, and the answer says so.
  const since = {
    'units received': () => shop.call('POST', '/api/inventory/adjust', { productId: MASK, branchId: STORE, type: 'add', quantity: 2, unitCostUsd: 1.4, supplierName: 'Supplier One', reason: 'Exact walk', client_request_id: shop.key('adj') }, { as: 'admin' }),
    'another sale': () => shop.sell({ items: [{ product: MASK, quantity: 1 }], payment: [{ method: 'ABA', amount_usd: 3.68 }], as: 'admin' }),
  }
  for (const [what, happens] of Object.entries(since)) await world.run(async () => {
    shop.as = 'till'
    const sale = await sellAll()
    await removeIt('clean-up')
    const id = shop.ok(await shop.returnItems(sale, [{ item: lineOf(sale), quantity: 3 }]), 'return').id
    shop.ok(await happens(), what)
    const answer = await shop.returnStatus(id, 'completed', 'cancelled')
    if (what === 'another sale') { assert.equal(answer.status, 409, 'one of the units is sold again'); assert.equal(active(), 1); return }
    assert.deepEqual([shop.ok(answer, `${what}: cancel the return`).products_kept, answer.json.products_removed_again], [[NAME], undefined], `${what}: it stays, and the answer says so`)
    assert.equal(active(), 1)
    assert.equal(flags(), 0)
    shop.checkFigures(what)
  })
  await world.run(async () => {
    shop.as = 'till'
    const sale = await sellAll()
    await removeIt('clean-up')
    const id = shop.ok(await shop.returnItems(sale, [{ item: lineOf(sale), quantity: 3 }]), 'return').id
    world.exec(`UPDATE products SET selling_price_usd=4,updated_at='2027-01-01T00:00:00.000Z' WHERE id=${MASK}`)
    assert.deepEqual(shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel the return').products_kept, [NAME], 'a changed price is somebody\'s work')
    assert.equal(active(), 1)
  })
  pass('it stays when units came in or somebody changed it since, and the answer names it')

  // Two sales of it cancelled together, and one after the other.
  await world.run(async () => {
    shop.as = 'till'
    const one = await sellAll(10), two = await sellAll(30)
    const removed = await removeIt('one by one')
    saysBack(shop.ok(await shop.groupStatus([one, two], 'cancelled'), 'both'), 'both')
    assert.equal(audits('product_removal_undo').length, 1, 'one line for the one product')
    assert.equal(audits('product_removal_undo')[0].details.receipt.length, 2, 'with both receipts')
    saysGone(shop.ok(await shop.step(shop.lastHistory().id, 'undo'), 'undo both'), 'undo both')
    assert.equal(product(), removed)
    const id = saysBackId(shop.ok(await shop.returnItems(one, [{ item: lineOf(one), quantity: 10 }]), 'return of one'))
    silent(shop.ok(await shop.returnItems(two, [{ item: lineOf(two), quantity: 30 }]), 'return of the other'), 'the other finds it back already')
    assert.deepEqual(shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'the first return is cancelled').products_kept, [NAME], 'the units of the other sale are still there')
    assert.equal(active(), 1)
    shop.checkFigures('two sales')
  })
  pass('two sales together bring it back once and remove it once; one after the other it stays while units are left')

  // The edit of a return: from "no restock" to "restock" and back.
  await world.run(async () => {
    shop.as = 'till'
    const sale = await sellAll()
    const removed = await removeIt('clean-up')
    const id = shop.ok(await giveBack(sale, [{ item: lineOf(sale), quantity: 2 }], { stock_action: 'none' }), 'return without restock').id
    // Only a return with the old money can be edited.
    world.exec('UPDATE sales SET money_precision_version=0,calculated_total_usd=NULL,rounding_adjustment_usd=0')
    world.exec('UPDATE returns SET money_precision_version=0,calculated_refund_usd=NULL,rounding_adjustment_usd=0')
    const change = (stock_action) => shop.call('PATCH', `/api/returns/${id}`, { client_request_id: shop.key('edit'), expected_updated_at: world.row('SELECT updated_at FROM returns WHERE id=?', id).updated_at, reason: 'Exact walk',
      items: world.rows('SELECT * FROM return_items WHERE return_id=?', id).map((item) => ({ sale_item_id: item.sale_item_id, product_id: item.product_id, product_name: item.product_name, quantity: item.quantity, branch_id: SHOP, applied_price_usd: item.applied_price_usd, applied_price_khr: item.applied_price_khr, stock_action })) })
    saysBack(shop.ok(await change('restock'), 'edit to restock'), 'edit to restock')
    saysGone(shop.ok(await change('none'), 'edit back'), 'edit back')
    assert.equal(product(), removed, 'edited back, exactly as removed')
  })
  pass('the edit of a return brings it back and removes it again')

  await world.run(async () => {
    shop.as = 'till'
    const sale = await sellAll()
    const removed = await removeIt('one by one')
    const answer = shop.ok(await shop.returnItems(sale, [{ item: lineOf(sale), quantity: 2 }], { replacements: [{ product: SERUM, quantity: 1 }] }), 'exchange')
    saysBack(answer, 'exchange')
    assert.ok(audits('product_removal_undo')[0].details.sources[0].startsWith('return:'))
    assert.notEqual(product(), removed)
  })
  pass('an exchange brings it back')

  // Two that cannot come back: the sentence names them, nothing is written.
  await world.run(async () => {
    shop.as = 'till'
    const sale = await sellAll()
    await removeIt('clean-up')
    world.stockWrite(() => world.exec(`INSERT INTO products(id,name,sku,barcode,category,unit,stock_quantity,selling_price_usd,selling_price_khr,is_active) VALUES(203,'${NAME}','SKU-203','8850000103','Skin','pcs',0,3.68,15088,1)`))
    const words = `${NAME} was removed, and another product now has the same name and barcode. Return it without restocking, then add the stock to that product.`
    for (const [road, step] of Object.entries(roads)) {
      const before = shop.everything()
      const answer = await step.there(sale)
      shop.refused(answer, 'removed_product_twin', road)
      assert.deepEqual([answer.json.error, answer.json.params], [words, { names: NAME }], road)
      shop.assertUntouched(before, road)
    }
    shop.ok(await giveBack(sale, [{ item: lineOf(sale), quantity: 1 }], { stock_action: 'none' }), 'the way out in the sentence works')
    assert.equal(active(), 0)
  })
  await world.run(async () => {
    world.stockWrite(() => {
      world.exec(`INSERT INTO products(id,name,sku,barcode,category,unit,stock_quantity,selling_price_usd,selling_price_khr,cost_price_usd,cost_price_khr,is_active) VALUES(201,'Rose Serum','SKU-201','8850000101','Skin','pcs',10,12.5,51250,5,20500,1)`)
      world.exec(`INSERT INTO product_batches(id,variant_product_id,batch_key,lot_code,received_at,received_quantity,received_cost_usd,received_branch_id,unit_cost_usd,is_active,batch_number) VALUES(2011,201,'lot-2011','LOT2011','2026-08-20',10,50,${SHOP},5,1,1)`)
      world.exec(`INSERT INTO branch_batch_stock(batch_id,branch_id,quantity) VALUES(2011,${SHOP},10)`)
      world.exec(`INSERT INTO branch_stock(product_id,branch_id,quantity) VALUES(201,${SHOP},10)`)
    })
    shop.as = 'admin'
    const sale = shop.ok(await shop.sell({ items: [{ product: 201, quantity: 4 }], payment: [{ method: 'ABA', amount_usd: 50 }] }), 'sell').id
    shop.ok(await shop.call('POST', '/api/products/possible-duplicates/merge', { keepId: SERUM, mergeId: 201, stock: 'write_off', stock_reason: 'Missing', reason: 'Not on the shelf' }), 'merge')
    assert.equal(active(201), 0)
    shop.as = 'till'
    const line = shop.saleItems(sale)[0].id
    for (const [road, act] of Object.entries({
      'return to stock': () => shop.returnItems(sale, [{ item: line, quantity: 1 }]), 'group cancel': () => shop.groupStatus(sale, 'cancelled'),
      'exchange': () => shop.returnItems(sale, [{ item: line, quantity: 1 }], { replacements: [{ product: MASK, quantity: 1 }] }),
    })) {
      const before = shop.everything()
      const answer = await act()
      shop.refused(answer, 'removed_product_merged', `merged, ${road}`)
      assert.deepEqual(answer.json.params, { names: 'Rose Serum' })
      assert.equal(answer.json.error, 'Rose Serum was merged into another product. Return it without restocking, then add the stock to the product you sell now.')
      shop.assertUntouched(before, `merged, ${road}`)
    }
    assert.equal(active(201), 0)
  })
  pass('a merged product, and one that another product has replaced, is refused by name with the way out, and nothing is written')

  // Two people at once, and the same request twice.
  await world.run(async () => {
    shop.as = 'till'
    const sale = await sellAll(20), other = await sellAll(20)
    await removeIt('clean-up')
    const answers = await Promise.all([shop.returnItems(sale, [{ item: lineOf(sale), quantity: 2 }]), shop.groupStatus(other, 'cancelled')])
    answers.forEach((answer) => shop.ok(answer, 'two at once'))
    assert.equal(answers.filter((answer) => answer.json.products_back).length, 1, 'one of the two brought it back')
    assert.equal(audits('product_removal_undo').length, 1)
    assert.equal(shop.stock(MASK, SHOP), 22)
    assert.equal(flags(), 0)
    shop.checkFigures('two at once')
  })
  await world.run(async () => {
    shop.as = 'till'
    const sale = await sellAll()
    await removeIt('one by one')
    const quoteKey = shop.key('same')
    const first = shop.ok(await shop.returnItems(sale, [{ item: lineOf(sale), quantity: 2 }], { key: quoteKey }), 'first')
    const request = shop.last.body, after = shop.shelf()
    const second = shop.ok(await shop.call('POST', '/api/returns', request), 'the same request again')
    assert.equal(second.id, first.id)
    assert.deepEqual(shop.shelf(), after)
    assert.equal(audits('product_removal_undo').length, 1, 'brought back once')
  })
  pass('two people at once and the same request twice bring it back once')

  // "Is the same product on sale already?" reads the few products of that name, not every product on sale once for each one brought back.
  await world.run(async () => {
    shop.as = 'till'
    const texts = new Set(), { db } = world.live(), originals = { prepare: db.prepare, statement: db.statement }
    for (const name of Object.keys(originals)) if (originals[name]) db[name] = function (sql, ...rest) { if (/t\.name_key=/.test(sql)) texts.add(sql); return originals[name].call(this, sql, ...rest) }
    try {
      const sale = await sellAll()
      await removeIt('clean-up')
      shop.ok(await shop.returnItems(sale, [{ item: lineOf(sale), quantity: 1 }]), 'brought back')
      const again = await sellAll(1)
      await removeIt('clean-up')
      world.stockWrite(() => world.exec(`INSERT INTO products(name,barcode,selling_price_usd,is_active) SELECT name,barcode,selling_price_usd,1 FROM products WHERE id=${MASK}`))
      shop.refused(await shop.returnItems(again, [{ item: lineOf(again), quantity: 1 }]), 'removed_product_twin', 'another product has replaced it')
    } finally { for (const [name, original] of Object.entries(originals)) if (original) db[name] = original }
    assert.ok(texts.size >= 2, `the write and the refusal ask it (${texts.size})`)
    for (const sql of texts) {
      const steps = world.rows(`EXPLAIN QUERY PLAN ${sql}`, ...Array(new Set(sql.match(/\?\d+|\?|@\w+/g) || []).size).fill('[]')).map((row) => row.detail).filter((step) => /\bt\b/.test(step))
      assert.ok(steps.length && steps.every((step) => /idx_products_name_key_pg/.test(step)), steps.join(' | '))
    }
  })
  pass('the question about a twin finds it by the name')

  // The product lists are kept until the 'products' version moves. Whoever looks right after a road was taken sees the product, or no longer sees it.
  const listed = async () => {
    const page = shop.ok(await shop.call('GET', `/api/products/search?page=1&pageSize=20&sort=name_asc&query=${encodeURIComponent(NAME)}`, undefined, { as: 'admin' }), 'the kept list')
    return page.items.some((item) => Number(item.id) === MASK)
  }
  const kept = async () => { const { caches } = world.live(), held = JSON.stringify([...caches.store.keys()]); await listed(); return JSON.stringify([...caches.store.keys()]) === held }
  for (const [road, step] of Object.entries({
    ...roads,
    'single cancel': { there: (sale) => shop.cancel(sale), back: (_id, sale) => shop.bringBack(sale), again: (_id, sale) => shop.cancel(sale) },
    exchange: { ...roads['return to stock'], there: (sale) => shop.returnItems(sale, [{ item: lineOf(sale), quantity: 3 }], { replacements: [{ product: SERUM, quantity: 1 }] }), back: null },
  })) await world.run(async () => {
    shop.as = 'till'
    const sale = await sellAll()
    await removeIt('clean-up')
    assert.equal(await listed(), false, `${road}: removed`)
    assert.ok(await kept(), 'control: the second look comes from the kept list')
    const there = shop.ok(await step.there(sale), road)
    assert.equal(await listed(), true, `${road}: the list shows it at once`)
    if (!step.back) return
    shop.ok(await step.back(there.id, sale), `${road}: and back`)
    assert.equal(await listed(), false, `${road}, and back: the list no longer shows it`)
    shop.ok(await step.again(there.id, sale), `${road}: again`)
    assert.equal(await listed(), true, `${road}, again`)
    if (step.last) { shop.ok(await step.last(), `${road}: redo`); assert.equal(await listed(), false, `${road}, redone`) }
  })
  await world.run(async () => {
    shop.as = 'till'
    const sale = await sellAll(20)
    assert.equal(await listed(), true)
    for (const step of ['cancel', 'bringBack']) { shop.ok(await shop[step](sale), step); assert.ok(await kept(), `one sale, ${step}: the lists stay`) }
    shop.ok(await shop.groupStatus(sale, 'cancelled'), 'an ordinary cancel')
    const { id } = shop.lastHistory()
    assert.ok(await kept(), 'a cancel that brings no product back leaves the lists')
    for (const direction of ['undo', 'redo']) { shop.ok(await shop.step(id, direction), direction); assert.ok(await kept(), `${direction}: and so does it`) }
  })
  pass('the product lists follow at once, on every road and its way back; an ordinary cancel of a sale leaves them alone')

  // Saved, but the database's answer never arrived: with it goes the word that a product came back. The lists go all the same.
  for (const [road, there] of Object.entries({ 'group cancel': roads['group cancel'].there, 'single cancel': (sale) => shop.cancel(sale), 'return to stock': roads['return to stock'].there,
    exchange: (sale) => shop.returnItems(sale, [{ item: lineOf(sale), quantity: 3 }], { replacements: [{ product: SERUM, quantity: 1 }] }) })) await world.run(async () => {
    shop.as = 'till'
    const sale = await sellAll()
    await removeIt('clean-up')
    assert.equal(await listed(), false)
    const { db } = world.live(), batch = db.batch
    let lost = 0
    db.batch = async function (statements) {
      const answer = await batch.call(this, statements)
      if (active() && !lost) { lost += 1; throw new Error('D1_ERROR: Network connection lost.') }
      return answer
    }
    let answer
    try { answer = await there(sale) } finally { db.batch = batch }
    assert.equal(lost, 1, `${road}: control: the answer was lost after the write`)
    shop.ok(answer, `${road}, answer lost`)
    assert.equal(await listed(), true, `${road}, answer lost: the list shows it at once`)
    shop.checkFigures(`${road}, answer lost`)
  })
  pass('a lost answer of the database does not leave a kept list behind')

  // The last of the product's own lines says how it went: merged once, brought back, sold out and cleaned up is a clean-up. Its line must be found by the id.
  await world.run(async () => {
    shop.as = 'till'
    const sale = await sellAll()
    world.exec(`INSERT INTO audit_logs(user_name,action,entity,entity_id,details) VALUES('admin','merge_duplicate','product','${MASK}','{}')`)
    await removeIt('clean-up')
    assert.deepEqual(audits('zero_quantity_delete').map((row) => row.entity_id), [String(MASK)], 'the id as every other line writes it')
    saysBack(shop.ok(await shop.returnItems(sale, [{ item: lineOf(sale), quantity: 2 }]), 'return'), 'cleaned up after an old merge')
  })
  pass('the clean-up writes the product id like every other line, so an older merge does not stand in the way')

  world.dispose()
  console.log(`\n${passed} passed (branch ${SHOP})`)
})().catch((error) => { console.error(error); process.exit(1) })
