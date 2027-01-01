'use strict'
// A refund names how it was paid back (owner, 27 Dec 2026; migration 0345, lib/refundParts.ts): the parts equal what is due, riel counts at the rate of the sale,
// and a request that names no methods is stored as it always was. Whole Worker, full schema (harness/exact-world.cjs). Run: node scripts/test-refund-parts-pure.cjs
const { createDamagedLineShop, SERUM, SHOP, assert } = require('./harness/damaged-line-shop.cjs')

const MASK = 103 // 3.68 each: 15,088 riel at 4,100
const RATE = 4100
const COLUMNS = ['refund_payments', 'refund_rate', 'refund_cash_usd', 'refund_cash_khr']

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }

;(async () => {
  // The change rate differs from the rate of the sale: a refund must not take it.
  const shop = await createDamagedLineShop({ rate: RATE, changeRate: 4000 })
  const { world } = shop
  const row = (id) => ({ ...world.row('SELECT * FROM returns WHERE id=?', id) })
  const parts = (id) => JSON.parse(row(id).refund_payments)
  const sell = async (product, quantity, extra = {}) => shop.ok(await shop.sell({ items: [{ product, quantity }], payment: [{ method: 'ABA', amount_usd: 500 }], ...extra }), 'sell').id
  const giveBack = (sale, quantity, refund, extra = {}) => shop.returnItems(sale, [{ item: shop.saleItems(sale)[0].id, quantity }], { ...(refund === undefined ? {} : { refund_payments: refund }), ...extra })
  const cash = (usd, khr = 0) => ({ method: 'Cash', amount_usd: usd, amount_khr: khr })
  const aba = (usd, khr = 0) => ({ method: 'ABA', amount_usd: usd, amount_khr: khr })
  const says = (answer, code, at) => {
    assert.deepEqual([answer.status, answer.json?.code], [400, code], `${at}: ${JSON.stringify(answer.json ?? answer.text).slice(0, 300)}`)
    assert.ok(answer.json.error, at)
    return answer.json.params
  }

  await world.run(async () => {
    const sale = await sell(SERUM, 4) // 12.50 each
    const plain = row(shop.ok(await giveBack(sale, 1), 'no methods').id)
    assert.deepEqual(COLUMNS.map((name) => plain[name]), [null, null, null, null], 'a page from before: stored as it always was')
    const id = shop.ok(await giveBack(sale, 2, [aba(10), cash(0, 61500)]), 'two methods').id
    assert.deepEqual(parts(id), [{ method: 'ABA', amount_usd: 10, amount_khr: 0, cash: 0 }, { method: 'Cash', amount_usd: 0, amount_khr: 61500, cash: 1 }])
    assert.deepEqual(COLUMNS.slice(1).map((name) => row(id)[name]), [RATE, 0, 61500], 'the rate of the sale, and only the cash as cash')
    assert.deepEqual([row(id).total_refund_usd, row(id).owed_reduction_usd, row(id).exchange_rate], [25, 0, RATE], 'the value of the return is what it was')
    shop.checkFigures('two methods')
    const seen = shop.ok(await shop.call('GET', `/api/returns/${id}`), 'read it')
    assert.equal(JSON.stringify(seen).includes('refund_payments'), true, 'whoever opens the return gets the parts')
  })
  pass('two methods, dollars and riel, are stored with the return; a request without methods is stored as before')

  const ends = []
  for (const refund of [undefined, [cash(12.5)], [aba(12.5)], [cash(0, 51200)]]) await world.run(async () => {
    const sale = await sell(SERUM, 2)
    const id = shop.ok(await giveBack(sale, 1, refund), 'return').id
    const stored = row(id)
    for (const name of [...COLUMNS, 'refund_currency', 'created_at', 'updated_at', 'return_number', 'search_normalized', 'client_request_id', 'receipt_number']) delete stored[name]
    const { updated_at: _u, created_at: _c, receipt_number: _r, search_normalized: _s, creation_snapshot_json: _j, client_request_id: _k, items: _i, ...money } = shop.saleRow(sale)
    ends.push(JSON.stringify([stored, money, shop.shelf()]))
  })
  for (const end of ends) assert.equal(end, ends[0], 'the method moves no stock, no debt and no revenue')
  pass('whatever the method, the stock, the sale and the value of the return end the same')

  await world.run(async () => {
    const sale = await sell(SERUM, 8)
    const id = shop.ok(await giveBack(sale, 2, [cash(0, 102500)]), 'all in riel').id
    assert.deepEqual([row(id).refund_cash_khr, row(id).refund_currency], [102500, 'KHR'], '25.00 at 4,100')
    const before = shop.everything()
    assert.deepEqual(says(await giveBack(sale, 2, [cash(0, 100000)]), 'return_refund_parts_total', 'at the change rate'), { due_usd: 25, paid_usd: 0, paid_khr: 100000, exchange_rate: RATE })
    shop.assertUntouched(before, 'at the change rate')
  })
  pass('riel counts at the rate of the sale, never at the change rate of the shop')

  await world.run(async () => {
    const sale = await sell(MASK, 10)
    for (const [refund, at] of [[[cash(0, 15000)], '88 riel fall to the step of 100'], [[aba(0, 15088)], 'a bank pays the exact riel'], [[cash(3, 2700)], 'both currencies, 88 riel in the step'], [[cash(3.68)], 'dollars to the cent']]) {
      shop.ok(await giveBack(sale, 1, refund), at)
    }
    const before = shop.everything()
    for (const [refund, code, at] of [
      [[cash(0, 14900)], 'return_refund_parts_total', 'one note too few'], [[cash(0, 15100)], 'return_refund_parts_total', 'one note too many'],
      [[cash(3.67)], 'return_refund_parts_total', 'one cent too little'], [[cash(3.69)], 'return_refund_parts_total', 'one cent too much'],
      [[cash(3.68), aba(3.68)], 'return_refund_parts_total', 'paid twice'], [[], 'return_refund_parts_total', 'nothing named'],
      [[cash(0, 15088)], 'riel_cash_not_hundreds', 'no notes for 88 riel'], [[{ method: 'Wing', amount_usd: 3.68 }], 'return_refund_method', 'not a method of the shop'],
      [[{ method: '', amount_usd: 3.68 }], 'return_refund_parts_invalid', 'no method'], [[{ method: 'Cash + ABA', amount_usd: 3.68 }], 'return_refund_parts_invalid', 'two methods in one part'],
      [[cash(5), aba(-1.32)], 'return_refund_parts_invalid', 'less than nothing'], [[cash(3.68), aba(0)], 'return_refund_parts_invalid', 'an empty part'],
      ['Cash', 'return_refund_parts_invalid', 'not a list'], [null, 'return_refund_parts_invalid', 'not a list either'],
    ]) says(await giveBack(sale, 1, refund), code, at)
    shop.assertUntouched(before, 'refused')
  })
  pass('the parts equal what is due, riel in steps of 100; anything else is refused by name and nothing is written')

  await world.run(async () => {
    // 50.00 Not Paid, 30.00 paid so far: 20.00 owed.
    const sale = await sell(SERUM, 4, { status: 'awaiting_payment', payment: [cash(30)] })
    const first = shop.ok(await giveBack(sale, 1, []), 'only the debt goes down').id
    assert.deepEqual([row(first).owed_reduction_usd, row(first).refund_payments, row(first).refund_cash_usd], [12.5, '[]', 0], 'nothing was paid back, and the return says so')
    const before = shop.everything()
    assert.equal(says(await giveBack(sale, 1, [cash(12.5)]), 'return_refund_parts_total', 'the whole value although 7.50 is still owed').due_usd, 5)
    shop.assertUntouched(before, 'more than is due')
    const second = shop.ok(await giveBack(sale, 1, [aba(5)]), 'the rest above the debt').id
    assert.deepEqual([row(second).owed_reduction_usd, row(second).refund_cash_usd, parts(second)[0].amount_usd], [7.5, 0, 5], 'debt lowered + parts = the value of the return')
  })
  pass('on a Not Paid sale the debt goes down first, and only the rest is paid back')

  await world.run(async () => {
    const sale = await sell(SERUM, 4)
    shop.as = 'clerk'
    try {
      const before = shop.everything()
      for (const refund of [undefined, [cash(12.5)], [aba(6.25), cash(6.25)], [cash(0, 51200)]]) {
        const answer = await giveBack(sale, 1, refund)
        assert.deepEqual([answer.status, answer.json.direction], [409, 'out'], `cash without an open shift: ${JSON.stringify([refund, answer.json]).slice(0, 300)}`)
      }
      shop.assertUntouched(before, 'no open shift')
      shop.ok(await giveBack(sale, 1, [aba(12.5)]), 'a refund by bank needs no drawer')
      shop.ok(await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 100, opening_float_khr: 0 }), 'open a shift')
      shop.ok(await giveBack(sale, 1, [cash(0, 51200)]), 'and cash goes through once it is open')
    } finally { shop.as = 'admin' }
  })
  pass('only a part in cash needs an open shift')

  await world.run(async () => {
    const sale = await sell(SERUM, 4)
    const key = shop.key('twice')
    const first = shop.ok(await giveBack(sale, 1, [aba(12.5)], { key }), 'first')
    const request = shop.last.body
    const saved = [JSON.stringify(row(first.id)), shop.shelf()]
    assert.deepEqual(shop.ok(await shop.call('POST', '/api/returns', request), 'the same request again'), first)
    assert.deepEqual([JSON.stringify(row(first.id)), shop.shelf()], saved, 'the same request twice pays back once')
    const other = await shop.call('POST', '/api/returns', { ...request, refund_payments: [cash(12.5)] })
    assert.deepEqual([other.status, other.json.code], [409, 'idempotency_conflict'], 'the same request with another method is another request')
    const last = shop.saleItems(sale)[0].id
    const answers = await Promise.all([shop.returnItems(sale, [{ item: last, quantity: 3 }], { refund_payments: [cash(37.5)] }), shop.returnItems(sale, [{ item: last, quantity: 3 }], { refund_payments: [aba(37.5)] })])
    assert.equal(answers.filter((answer) => answer.status === 200 || answer.status === 201).length, 1, 'two people at once: one refund')
    assert.equal(world.row("SELECT COUNT(*) AS n FROM returns WHERE sale_id=?", sale).n, 2)
    shop.checkFigures('two at once')
  })
  pass('the same request twice, and two people at once, pay back once')

  await world.run(async () => {
    const sale = await sell(SERUM, 2)
    const before = shop.everything()
    says(await giveBack(sale, 1, [cash(12.5)], { replacements: [{ product: MASK, quantity: 1 }] }), 'return_refund_parts_exchange', 'exchange')
    shop.assertUntouched(before, 'exchange')
    const exchange = shop.ok(await giveBack(sale, 1, undefined, { replacements: [{ product: SERUM, quantity: 1 }] }), 'exchange')
    const taken = row(exchange.id).replacement_sale_id
    const then = shop.everything()
    says(await giveBack(taken, 1, [cash(12.5)], { key: `rtb-${exchange.id}_one` }), 'return_refund_parts_exchange', 'taking the exchange back')
    shop.assertUntouched(then, 'taking the exchange back')
    // The cancel of an exchange stops half-way: its new item is back, the exchange still stands. The return says so in the list and by itself, until the cancel is finished.
    const unfinished = async () => {
      const listed = shop.ok(await shop.call('GET', '/api/returns?limit=50'), 'list')
      const alone = shop.ok(await shop.call('GET', `/api/returns/${exchange.id}`), 'detail')
      assert.equal(Number(alone.cancel_unfinished), Number(listed.find((r) => r.id === exchange.id).cancel_unfinished))
      return listed.filter((r) => Number(r.cancel_unfinished)).map((r) => r.id)
    }
    assert.deepEqual(await unfinished(), [], 'an exchange nobody cancels')
    const ordinary = shop.ok(await giveBack(await sell(SERUM, 1), 1), 'an ordinary return').id
    shop.ok(await giveBack(taken, 1, undefined, { key: `rtb-${exchange.id}_one` }), 'without methods it goes on as before')
    assert.deepEqual(await unfinished(), [exchange.id], 'the exchange alone, not its take-back nor another return')
    shop.ok(await shop.call('POST', '/api/returns/bulk', { client_request_id: shop.key('finish'), field: 'status', source: 'completed', target: 'cancelled',
      items: [{ id: exchange.id, expected_status: 'completed', expected_method: row(exchange.id).return_type, expected_updated_at: row(exchange.id).updated_at }] }), 'finish')
    assert.deepEqual([row(exchange.id).status, row(ordinary).status], ['cancelled', 'completed']); assert.deepEqual(await unfinished(), [], 'finished')
    shop.ok(await shop.step(shop.lastHistory().id, 'undo'), 'undo')
    assert.equal(row(exchange.id).status, 'completed'); assert.deepEqual(await unfinished(), [], 'an undone cancel is no half cancel: the take-back went with it')
    shop.ok(await shop.step(shop.lastHistory().id, 'redo'), 'redo'); assert.deepEqual([row(exchange.id).status, await unfinished()], ['cancelled', []])
    const back = await shop.call('POST', '/api/returns/bulk', { client_request_id: shop.key('back'), field: 'status', source: 'cancelled', target: 'completed',
      items: [{ id: exchange.id, expected_status: 'cancelled', expected_method: row(exchange.id).return_type, expected_updated_at: row(exchange.id).updated_at }] })
    assert.deepEqual([back.status, back.json.code, await unfinished()], [409, 'return_restore_exchange_credit', []], 'a cancelled exchange comes back by Undo alone, so never beside its take-back')
  })
  pass('an exchange hands its difference back as change: methods sent with it, or with its take-back, are refused, never dropped')

  // ---- a cancelled return comes back
  const same = (id) => { const { updated_at: _u, ...stored } = row(id); return JSON.stringify(stored) }
  const step = async (direction) => shop.ok(await shop.step(shop.lastHistory().id, direction), direction)
  const restore = (ids, refunds = {}, { key = shop.key('back'), ...extra } = {}) => shop.call('POST', '/api/returns/bulk', { client_request_id: key, field: 'status', source: 'cancelled', target: 'completed',
    items: [].concat(ids).map((id) => ({ id, expected_status: 'cancelled', expected_method: row(id).return_type, expected_updated_at: row(id).updated_at, ...(refunds[id] ? { refund_payments: refunds[id] } : {}) })), ...extra })

  await world.run(async () => {
    const sale = await sell(SERUM, 4)
    const id = shop.ok(await giveBack(sale, 1, [aba(5), cash(0, 30700)]), 'return').id
    const returned = same(id), shelf = shop.shelf()
    shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel')
    assert.equal(JSON.stringify(parts(id)).includes('30700'), true, 'the cancelled return still says how it was paid')
    await step('undo'); assert.deepEqual([same(id), shop.shelf()], [returned, shelf], 'cancel undone')
    await step('redo'); await step('undo'); assert.equal(same(id), returned)
    shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel again')
    const cancelled = same(id)
    shop.ok(await restore(id), 'nothing changed since: nothing is asked')
    assert.deepEqual([same(id), shop.shelf()], [returned, shelf], 'the same methods and amounts are back')
    await step('undo'); assert.equal(same(id), cancelled); await step('redo'); assert.equal(same(id), returned)
  })
  pass('cancel, restore, Undo and Redo keep the methods exactly')

  // A return that names no methods comes back without a question, whatever became of the debt: no page sends methods for it, so nobody could answer.
  const undoAndRedo = async (id, cancelled, at) => {
    const back = same(id)
    assert.deepEqual([row(id).status, ...COLUMNS.map((name) => row(id)[name])], ['completed', null, null, null, null], `${at}: it still names none`)
    shop.checkFigures(at)
    await step('undo'); assert.equal(same(id), cancelled, `${at}: Undo gives every column back`)
    await step('redo'); assert.equal(same(id), back, `${at}: Redo`)
  }
  await world.run(async () => {
    const sale = await sell(SERUM, 4, { status: 'awaiting_payment', payment: [cash(30)] })
    const id = shop.ok(await giveBack(sale, 1), 'return').id
    shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel')
    shop.ok(await shop.settle(sale, [cash(30), aba(20)]), 'the customer pays the rest')
    const cancelled = same(id)
    shop.ok(await restore(id, {}, { dry_run: true }), 'the look before')
    shop.ok(await restore(id), 'the debt is paid: all of it is paid back now')
    assert.equal(row(id).owed_reduction_usd, 0)
    await undoAndRedo(id, cancelled, 'the debt was paid since')
  })
  await world.run(async () => {
    const sale = await sell(SERUM, 4, { status: 'awaiting_payment', payment: [cash(30)] })
    const id = shop.ok(await giveBack(sale, 1), 'return').id
    world.exec(`UPDATE returns SET refund_currency=NULL,owed_reduction_usd=0 WHERE id=${id}`) // how a return from before 0260 stands
    shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel')
    const cancelled = same(id)
    shop.ok(await restore(id), 'nothing else happened')
    assert.equal(row(id).owed_reduction_usd, 12.5)
    await undoAndRedo(id, cancelled, 'a return from before 0260')
  })
  await world.run(async () => {
    const sale = await sell(SERUM, 4, { status: 'awaiting_payment', payment: [cash(32)] }) // 18.00 owed
    const first = shop.ok(await giveBack(sale, 1), 'the first').id, second = shop.ok(await giveBack(sale, 1), 'the second').id
    assert.equal(row(second).owed_reduction_usd, 5.5, 'the second paid 7.00 back')
    for (const id of [first, second]) shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel')
    const cancelled = same(second)
    shop.ok(await restore(second), 'the second alone')
    assert.equal(row(second).owed_reduction_usd, 12.5, 'now all of it lowers the debt')
    await undoAndRedo(second, cancelled, 'two returns, the second comes back alone')
  })
  pass('a return that names no methods comes back as it always did: debt paid since, from before 0260, the second of two')

  await world.run(async () => {
    const at = 'a return that names its methods'
    // 50.00, 30.00 paid: the return of 12.50 only lowers the debt. It is cancelled, and the customer pays the 20.00 that are left.
    const sale = await sell(SERUM, 4, { status: 'awaiting_payment', payment: [cash(30)] })
    const id = shop.ok(await giveBack(sale, 1, []), 'return').id
    shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel')
    shop.ok(await shop.settle(sale, [cash(30), aba(20)]), 'the customer pays the rest')
    const cancelled = same(id), before = shop.everything()
    const expected = [{ id, return_number: row(id).return_number, due_usd: 12.5, was_usd: 0, exchange_rate: RATE }]
    for (const extra of [{}, { dry_run: true }]) {
      const answer = await restore(id, {}, extra)
      shop.refused(answer, 'return_refund_amount_changed', at)
      assert.deepEqual(answer.json.refunds, expected, `${at}: the amount is said before anything is saved`)
      assert.ok(answer.json.error.includes('$12.50') && answer.json.params.returns.includes('$12.50'), at)
    }
    for (const [refund, code] of [[[], 'return_refund_parts_total'], [[cash(12.4)], 'return_refund_parts_total'], [[cash(0, 51250)], 'riel_cash_not_hundreds'], [[{ method: 'Wing', amount_usd: 12.5 }], 'return_refund_method'], ['ABA', 'return_refund_parts_invalid']]) {
      says(await restore(id, { [id]: refund }), code, `${at}: ${JSON.stringify(refund)}`)
    }
    shop.assertUntouched(before, at)
    shop.ok(await restore(id, { [id]: [aba(2.5), cash(0, 41000)] }), `${at}: brought back with its methods`)
    const back = same(id)
    assert.deepEqual([row(id).status, row(id).owed_reduction_usd, row(id).refund_cash_khr, row(id).refund_rate, parts(id).length], ['completed', 0, 41000, RATE, 2], at)
    shop.checkFigures(at)
    await step('undo'); assert.equal(same(id), cancelled, `${at}: Undo gives every column back`)
    await step('redo'); assert.equal(same(id), back, `${at}: Redo pays it back the same way`)
  })
  pass('a return that would now pay back another amount says the amount first, and comes back only with the methods for it')

  await world.run(async () => {
    const sale = await sell(SERUM, 6, { status: 'awaiting_payment', payment: [cash(50)] }) // 75.00, 25.00 owed
    const ids = []
    for (let n = 0; n < 2; n += 1) ids.push(shop.ok(await giveBack(sale, 1, []), `return ${n}`).id)
    shop.ok(await shop.returnStatus(ids, 'completed', 'cancelled'), 'cancel both')
    shop.ok(await shop.settle(sale, [cash(50), aba(25)]), 'the customer pays the rest')
    const asked = await restore(ids, { [ids[0]]: [cash(12.5)] })
    shop.refused(asked, 'return_refund_amount_changed', 'one of the two is not answered')
    assert.deepEqual(asked.json.refunds.map((refund) => refund.id), [ids[1]])
    const answers = await Promise.all([restore(ids, { [ids[0]]: [cash(12.5)], [ids[1]]: [aba(12.5)] }), restore(ids, { [ids[0]]: [aba(12.5)], [ids[1]]: [aba(12.5)] })])
    const [won, ...more] = answers.filter((answer) => answer.status === 200 && answer.json.changedCount === 2)
    assert.ok(won && !more.length, `two people at once: ${JSON.stringify(answers.map((answer) => answer.json)).slice(0, 300)}`)
    const saved = ids.map(same).join()
    for (const direction of ['undo', 'redo']) shop.ok(await shop.step(won.json.actionHistoryId, direction), direction)
    assert.equal(ids.map(same).join(), saved, 'Undo and Redo of the group')
  })
  await world.run(async () => {
    const sale = await sell(SERUM, 4)
    const id = shop.ok(await giveBack(sale, 1, [cash(12.5)]), 'return').id
    const before = shop.everything()
    const answer = await shop.call('POST', '/api/returns/bulk', { client_request_id: shop.key('no'), field: 'status', source: 'completed', target: 'cancelled', items: [{ id, expected_status: 'completed', expected_method: row(id).return_type, expected_updated_at: row(id).updated_at, refund_payments: [cash(12.5)] }] })
    says(answer, 'return_refund_parts_invalid', 'a cancel names no refund')
    shop.assertUntouched(before, 'a cancel names no refund')
  })
  pass('a group says it for each return; two people at once bring it back once')

  // ---- an edit (only returns in the old money format can be edited)
  await world.run(async () => {
    const sale = await sell(SERUM, 4)
    const line = shop.saleItems(sale)[0].id
    const named = shop.ok(await giveBack(sale, 1, [aba(12.5)]), 'with methods').id
    const plain = shop.ok(await giveBack(sale, 1), 'without').id
    world.exec('UPDATE sales SET money_precision_version=0,calculated_total_usd=NULL,rounding_adjustment_usd=0')
    world.exec('UPDATE returns SET money_precision_version=0,calculated_refund_usd=NULL,rounding_adjustment_usd=0')
    const edit = (id, quantity, extra = {}, key = shop.key('edit')) => shop.call('PATCH', `/api/returns/${id}`, { client_request_id: key, expected_updated_at: row(id).updated_at, reason: 'Exact walk',
      items: [{ sale_item_id: line, product_id: SERUM, quantity, applied_price_usd: 12.5, applied_price_khr: 51250, stock_action: 'restock', branch_id: SHOP }], ...extra })
    const columns = (id) => [...COLUMNS, 'refund_currency', 'total_refund_usd'].map((name) => row(id)[name])

    const start = columns(named)
    shop.ok(await edit(named, 1, { notes: 'a word' }), 'the amount stays')
    assert.deepEqual([columns(named), row(named).notes], [start, 'a word'], 'the methods stay as they are')
    const before = shop.everything()
    const asked = await edit(named, 2)
    shop.refused(asked, 'return_refund_amount_changed', 'twice as much')
    assert.deepEqual(asked.json.refunds.map(({ id, due_usd: due, was_usd: was, exchange_rate: rate }) => [id, due, was, rate]), [[named, 25, 12.5, RATE]])
    says(await edit(named, 2, { refund_payments: [aba(12.5)] }), 'return_refund_parts_total', 'half of it')
    says(await edit(named, 2, { refund_payments: 'ABA' }), 'return_refund_parts_invalid', 'not a list')
    shop.assertUntouched(before, 'refused edits')
    shop.ok(await edit(named, 2, { refund_payments: [aba(12.5), cash(0, 51200)] }), 'and how the rest was paid')
    assert.deepEqual([row(named).total_refund_usd, row(named).refund_cash_khr, parts(named).length], [25, 51200, 2])
    shop.ok(await edit(named, 1, { refund_payments: [aba(12.5)] }), 'back again')
    assert.deepEqual(columns(named), start, 'the edit back gives the exact start')
    shop.checkFigures('edited')

    shop.ok(await edit(plain, 1, { notes: 'x' }), 'a return that names none')
    assert.deepEqual(columns(plain).slice(0, 4), [null, null, null, null], 'stays as it was')
    shop.ok(await edit(plain, 1, { refund_payments: [cash(12.5)] }), 'and can name them later')
    assert.deepEqual(columns(plain).slice(1, 4), [RATE, 12.5, 0])
  })
  pass('an edit that changes what is paid back says how it is paid; every other edit leaves the methods alone')

  // A return from before keeps the rate of its own day. The customer paid at the rate of the sale: 12.50 are 51,250 riel, not the 50,000 of that return.
  for (const [saleRate, ownRate, right, wrong, at] of [[RATE, 4000, 51200, 50000, 'the rate of the sale'], [null, 4000, 50000, 51200, 'a sale without a rate: the rate of the return'],
    [null, null, 51200, 50000, 'neither has a rate: 4,100'], [0, 0, 51200, 50000, 'both rates 0: 4,100']]) {
    const used = saleRate || ownRate || 4100
    await world.run(async () => {
      const sale = await sell(SERUM, 4)
      const id = shop.ok(await giveBack(sale, 1), 'return').id
      world.exec(`UPDATE returns SET exchange_rate=${ownRate} WHERE id=${id}; UPDATE sales SET exchange_rate=${saleRate} WHERE id=${sale}`)
      shop.ok(await shop.returnStatus(id, 'completed', 'cancelled'), 'cancel')
      assert.equal(says(await restore(id, { [id]: [cash(0, wrong)] }), 'return_refund_parts_total', `brought back, ${at}`).exchange_rate, used, at)
      shop.ok(await restore(id, { [id]: [cash(0, right)] }), `brought back, ${at}`)
      assert.deepEqual([row(id).refund_rate, row(id).refund_cash_khr, row(id).exchange_rate], [used, right, ownRate], `brought back, ${at}`)
    })
    await world.run(async () => {
      const sale = await sell(SERUM, 4)
      const line = shop.saleItems(sale)[0].id
      const id = shop.ok(await giveBack(sale, 1), 'return').id
      world.exec(`UPDATE sales SET money_precision_version=0,calculated_total_usd=NULL,rounding_adjustment_usd=0,exchange_rate=${saleRate} WHERE id=${sale};
        UPDATE returns SET money_precision_version=0,calculated_refund_usd=NULL,rounding_adjustment_usd=0,exchange_rate=${ownRate} WHERE id=${id}`)
      const edit = (refund) => shop.call('PATCH', `/api/returns/${id}`, { client_request_id: shop.key('edit'), expected_updated_at: row(id).updated_at, reason: 'Exact walk', refund_payments: refund,
        items: [{ sale_item_id: line, product_id: SERUM, quantity: 1, applied_price_usd: 12.5, applied_price_khr: 51250, stock_action: 'restock', branch_id: SHOP }] })
      says(await edit([cash(0, wrong)]), 'return_refund_parts_total', `edited, ${at}`)
      shop.ok(await edit([cash(0, right)]), `edited, ${at}`)
      assert.deepEqual([row(id).refund_rate, row(id).refund_cash_khr], [used, right], `edited, ${at}`)
    })
  }
  pass('bringing back and editing an old return count riel at the rate of the sale, not at the rate that return was written with')

  // Methods are kept with a customer's return of a sale. Where nothing would be stored the request is refused, whatever the sum: never a 200 that dropped them.
  await world.run(async () => {
    const sale = await sell(SERUM, 4)
    const id = shop.ok(await giveBack(sale, 1), 'return').id
    const withSale = shop.ok(await giveBack(sale, 1), 'one that has its sale').id
    world.exec(`UPDATE returns SET money_precision_version=0,calculated_refund_usd=NULL,rounding_adjustment_usd=0,sale_id=NULL WHERE id=${id}; UPDATE return_items SET sale_item_id=NULL WHERE return_id=${id}`)
    const supplier = { client_request_id: shop.key('supplier'), branch_id: SHOP, supplier_name: 'Supplier One', reason: 'Broken', settlement: 'refund', items: [{ product_id: SERUM, product_name: 'Item', quantity: 1, cost_price_usd: 5, cost_price_khr: 20500 }] }
    const start = shop.everything()
    for (const refund of [[cash(5)], [], 'ABA']) says(await shop.call('POST', '/api/returns/supplier', { ...supplier, refund_payments: refund }), 'return_refund_parts_invalid', `to a supplier: ${JSON.stringify(refund)}`)
    shop.assertUntouched(start, 'to a supplier')
    const sent = shop.ok(await shop.call('POST', '/api/returns/supplier', supplier), 'without methods it is saved').id
    // A return to a supplier is named by its settlement.
    const turn = (one, source, target, refund) => shop.call('POST', '/api/returns/bulk', { client_request_id: shop.key('turn'), field: 'status', source, target,
      items: [{ id: one, expected_status: source, expected_method: one === sent ? 'refund' : row(one).return_type, expected_updated_at: row(one).updated_at, ...(refund ? { refund_payments: refund } : {}) }] })
    for (const [one, at] of [[id, 'without a sale'], [sent, 'to a supplier']]) {
      shop.ok(await turn(one, 'completed', 'cancelled'), `cancel, ${at}`)
      const before = shop.everything()
      for (const refund of [[aba(1)], [aba(12.5)], []]) says(await turn(one, 'cancelled', 'completed', refund), 'return_refund_parts_invalid', `brought back, ${at}: ${JSON.stringify(refund)}`)
      shop.assertUntouched(before, at)
    }
    shop.ok(await shop.returnStatus(withSale, 'completed', 'cancelled'), 'cancel the third')
    const before = shop.everything()
    says(await restore([withSale, id], { [withSale]: [aba(12.5)], [id]: [aba(12.5)] }), 'return_refund_parts_invalid', 'one of the group has no sale')
    shop.assertUntouched(before, 'one of the group has no sale')
    shop.ok(await restore([withSale, id], { [withSale]: [aba(12.5)] }), 'methods only for the one with a sale')
    assert.deepEqual([row(id).refund_payments, parts(withSale).length], [null, 1])
    shop.ok(await turn(sent, 'cancelled', 'completed'), 'and the supplier, without methods')
  })
  pass('methods for a return without a sale, or to a supplier, are refused instead of dropped')

  // The columns themselves (migrations/0345_return_refund_payments.sql): all four or none, a list, a rate above 0, no cash below 0.
  await world.run(async () => {
    const id = shop.ok(await giveBack(await sell(SERUM, 2), 1), 'return').id
    const start = same(id)
    const set = (payments, rate, usd, khr) => world.exec(`UPDATE returns SET refund_payments=${payments},refund_rate=${rate},refund_cash_usd=${usd},refund_cash_khr=${khr} WHERE id=${id}`)
    for (const wrong of [["'[]'", 'NULL', 'NULL', 'NULL'], ['NULL', RATE, 0, 0], ["'[]'", RATE, 0, 'NULL'], ["'{}'", RATE, 0, 0], ["'x'", RATE, 0, 0], ["'[]'", 0, 0, 0], ["'[]'", RATE, -1, 0], ["'[]'", RATE, 0, -100]]) {
      assert.throws(() => set(...wrong), /CHECK constraint failed|malformed JSON/, wrong.join())
    }
    assert.equal(same(id), start, 'a refused row is unchanged')
    set("'[]'", RATE, 0, 0)
    set('NULL', 'NULL', 'NULL', 'NULL')
    assert.equal(same(id), start, 'a return from before names none')
  })
  pass('the table keeps all four columns or none')

  world.dispose()
  console.log(`\n${passed} passed (branch ${SHOP})`)
})().catch((error) => { console.error(error); process.exit(1) })
