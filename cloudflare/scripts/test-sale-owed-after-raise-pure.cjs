'use strict'
// A sale that was paid and then costs more owes the rest: Not Paid, part paid, with the exact amount; made smaller again until the money covers it, it is Completed.
// Whole Worker, full schema, real addresses (harness/exact-shop.cjs), a set clock; 4,080 riel for a sale, 4,000 for change.
// Part 1: every way a total moves, each worked out by hand. Part 2: random mixes checked against a book of their own (no code of the Worker): paid + owed = what the
// sale costs, the drawer = the cash that came in, "still owed" = the sum over the sales, and the nightly money query finds nothing.
// Run: node scripts/test-sale-owed-after-raise-pure.cjs [part of a name | seed:N]
const fs = require('node:fs')
const path = require('node:path')
const clock = require('./harness/set-clock.cjs')
const { createExactShop, SHOP, COURIER, assert } = require('./harness/exact-shop.cjs')
const { createImportShop } = require('./harness/exact-import.cjs')

const RATE = 4080, CHANGE_RATE = 4000
const SERUM = 101, BALM = 102, MASK = 103, SOAP = 104, CREAM = 105 // 12.50, 4.75, 3.68, 0.35, 21.99
const cash = (usd, khr = 0) => ({ method: 'Cash', amount_usd: usd, amount_khr: khr })
const aba = (usd, khr = 0) => ({ method: 'ABA', amount_usd: usd, amount_khr: khr })
const HEALTH = fs.readFileSync(path.join(__dirname, '..', '..', 'ops', 'queries', 'health-sale-money.sql'), 'utf8')
const HEALTH_ZERO = ['v1_subtotal_ne_lines', 'v1_calc_ne_components', 'v1_payable_equation', 'v1_khr_twin', 'completed_short', 'not_paid_but_covered', 'negative_totals', 'payment_events_mismatch']

/**
 * [name, what happens to a sale of two serums (25.00), status, total, owed, drawer in dollars and riel]
 * The drawer is the cash that came in, whatever the sale costs now.
 */
const TABLE = [
  ['paid, nothing changed', async (t) => t.sell([cash(25)]), 'completed', 25, 0, [25, 0]],
  ['a product added', async (t) => { await t.sell([cash(25)]); await t.add(BALM) }, 'awaiting_payment', 29.75, 4.75, [25, 0]],
  ['more pieces', async (t) => { await t.sell([cash(25)]); await t.edit({ quantity: 3 }) }, 'awaiting_payment', 37.5, 12.5, [25, 0]],
  ['a higher price', async (t) => { await t.sell([cash(25)]); await t.edit({ selling_price_input_usd: 15 }) }, 'awaiting_payment', 30, 5, [25, 0]],
  ['a delivery added', async (t) => { await t.sell([cash(25)]); await t.delivery(1.5) }, 'awaiting_payment', 26.5, 1.5, [25, 0]],
  ['a delivery free of charge added', async (t) => { await t.sell([cash(25)]); await t.delivery(0) }, 'completed', 25, 0, [25, 0]],
  ['a higher delivery fee', async (t) => { await t.sell([cash(25)]); await t.delivery(0); await t.fee(2.5) }, 'awaiting_payment', 27.5, 2.5, [25, 0]],
  ['a line replaced by a dearer product', async (t) => { await t.sell([cash(25)]); await t.replace(CREAM, 2) }, 'awaiting_payment', 43.98, 18.98, [25, 0]],
  ['a line replaced by a cheaper product', async (t) => { await t.sell([cash(25)]); await t.replace(BALM, 2) }, 'completed', 9.5, 0, [25, 0]],
  ['raised twice', async (t) => { await t.sell([cash(25)]); await t.add(BALM); await t.add(MASK) }, 'awaiting_payment', 33.43, 8.43, [25, 0]],
  ['added, then taken off again', async (t) => { await t.sell([cash(25)]); await t.add(BALM); await t.remove() }, 'completed', 25, 0, [25, 0]],
  ['raised, then lowered, still short', async (t) => { await t.sell([cash(25)]); await t.edit({ quantity: 4 }); await t.edit({ quantity: 3 }) }, 'awaiting_payment', 37.5, 12.5, [25, 0]],
  ['added, Undo', async (t) => { await t.sell([cash(25)]); await t.add(BALM); await t.undo() }, 'completed', 25, 0, [25, 0]],
  ['added, Undo, Redo', async (t) => { await t.sell([cash(25)]); await t.add(BALM); await t.undo(); await t.redo() }, 'awaiting_payment', 29.75, 4.75, [25, 0]],
  ['paid by bank, a product added', async (t) => { await t.sell([aba(25)]); await t.add(BALM) }, 'awaiting_payment', 29.75, 4.75, [0, 0]],
  ['paid in riel, a product added', async (t) => { await t.sell([cash(0, 102000)]); await t.add(BALM) }, 'awaiting_payment', 29.75, 4.75, [0, 102000]],
  ['paid in both currencies, a product added', async (t) => { await t.sell([cash(15, 40800)]); await t.add(BALM) }, 'awaiting_payment', 29.75, 4.75, [15, 40800]],
  ['paid in riel, raised by less than one 100-riel note', async (t) => { await t.sell([cash(0, 102000)]); await t.edit({ selling_price_input_usd: 12.51 }) }, 'completed', 25.02, 0, [0, 102000]],
  ['paid in dollars, raised by the same two cents', async (t) => { await t.sell([cash(25)]); await t.edit({ selling_price_input_usd: 12.51 }) }, 'awaiting_payment', 25.02, 0.02, [25, 0]],
  ['the shop rate changed in between', async (t) => { await t.sell([cash(0, 102000)]); await t.shopRate(4500); await t.add(BALM) }, 'awaiting_payment', 29.75, 4.75, [0, 102000]],
  ['a part paid at the till, raised', async (t) => { await t.sell([cash(10)], { status: 'awaiting_payment' }); await t.add(BALM) }, 'awaiting_payment', 29.75, 19.75, [10, 0]],
  ['a part paid at the till, lowered until covered', async (t) => { await t.sell([cash(20)], { status: 'awaiting_payment' }); await t.edit({ quantity: 1 }) }, 'completed', 12.5, 0, [20, 0]],
  ['never paid, raised', async (t) => { await t.sell([], { status: 'awaiting_payment' }); await t.add(BALM) }, 'awaiting_payment', 29.75, 29.75, [0, 0]],
  ['the rest paid in cash', async (t) => { await t.sell([cash(25)]); await t.add(BALM); await t.payRest([cash(4.75)]) }, 'completed', 29.75, 0, [29.75, 0]],
  ['the rest paid in riel', async (t) => { await t.sell([cash(25)]); await t.add(BALM); await t.payRest([cash(0, 19400)]) }, 'completed', 29.75, 0, [25, 19400]],
  ['the rest paid by bank', async (t) => { await t.sell([cash(25)]); await t.add(BALM); await t.payRest([aba(4.75)]) }, 'completed', 29.75, 0, [25, 0]],
  ['the rest paid, that payment undone', async (t) => { await t.sell([cash(25)]); await t.add(BALM); await t.payRest([cash(4.75)]); await t.undo() }, 'awaiting_payment', 29.75, 4.75, [25, 0]],
  ['the rest paid, undone, done again', async (t) => { await t.sell([cash(25)]); await t.add(BALM); await t.payRest([cash(4.75)]); await t.undo(); await t.redo() }, 'completed', 29.75, 0, [29.75, 0]],
  ['the rest paid, raised again', async (t) => { await t.sell([cash(25)]); await t.add(BALM); await t.payRest([cash(4.75)]); await t.add(SOAP) }, 'awaiting_payment', 30.1, 0.35, [29.75, 0]],
  ['raised, cancelled, brought back', async (t) => { await t.sell([cash(25)]); await t.add(BALM); await t.cancel(); await t.bringBack() }, 'awaiting_payment', 29.75, 4.75, [25, 0]],
  ['the method corrected on a raised sale', async (t) => { await t.sell([aba(25)]); await t.add(BALM); await t.method('ABA', 'Cash') }, 'awaiting_payment', 29.75, 4.75, [25, 0]],
  ['raised, one piece returned: the debt first', async (t) => { await t.sell([cash(25)]); await t.add(BALM); await t.giveBack(1, [cash(7.75)]) }, 'awaiting_payment', 29.75, 0, [17.25, 0]],
  // OPEN, written down as it is today: 30.00 was handed over and 5.00 went back, so 4.75 is really owed, but "paid" counts the 30.00. The sale window says so in
  // words (frontend raiseHiddenByChange). Whoever counts money line by line turns these three into 'awaiting_payment', 4.75.
  ['OPEN 30.00 handed over, change not typed, a product added', async (t) => { await t.sell([cash(30)]); await t.add(BALM) }, 'completed', 29.75, 0, [30, 0]],
  ['OPEN 5.00 change typed, a product added', async (t) => { await t.sell([cash(30)], { change: [5, 0] }); await t.add(BALM) }, 'completed', 29.75, 0, [25, 0]],
  ['OPEN 20,000 riel change typed, a product added', async (t) => { await t.sell([cash(30)], { change: [0, 20000] }); await t.add(BALM) }, 'completed', 29.75, 0, [30, -20000]],
  // Raised above the money handed over. Typed change is known to have gone back, so it stays when the rest is paid: the drawer is what came in minus what went out.
  // "Owed" is the shop's one figure (7.50); the window asks for the 12.50 that is really missing (frontend saleOwedAfterRaise.test.ts).
  ['5.00 change typed, raised above 30.00', async (t) => { await t.sell([cash(30)], { change: [5, 0] }); await t.add(SERUM) }, 'awaiting_payment', 37.5, 7.5, [25, 0]],
  ['5.00 change typed, raised, 12.50 paid', async (t) => { await t.sell([cash(30)], { change: [5, 0] }); await t.add(SERUM); await t.payRest([cash(12.5)]) }, 'completed', 37.5, 0, [37.5, 0]],
  ['5.00 change typed, raised, only 7.50 paid (an older page)', async (t) => { await t.sell([cash(30)], { change: [5, 0] }); await t.add(SERUM); await t.payRest([cash(7.5)]) }, 'completed', 37.5, 0, [32.5, 0]],
  ['5.00 change typed, raised, 20.00 handed over for 12.50', async (t) => { await t.sell([cash(30)], { change: [5, 0] }); await t.add(SERUM); await t.payRest([cash(20)]) }, 'completed', 37.5, 0, [37.5, 0]],
  ['20,000 riel change typed, raised, 12.50 paid', async (t) => { await t.sell([cash(30)], { change: [0, 20000] }); await t.add(SERUM); await t.payRest([cash(12.5)]) }, 'completed', 37.5, 0, [42.5, -20000]],
  ['20,000 riel change typed, raised, 60,000 riel for 51,000', async (t) => { await t.sell([cash(30)], { change: [0, 20000] }); await t.add(SERUM); await t.payRest([cash(0, 60000)]) }, 'completed', 37.5, 0, [30, 31200]],
  ['5.00 change typed, raised, 12.50 paid by bank', async (t) => { await t.sell([cash(30)], { change: [5, 0] }); await t.add(SERUM); await t.payRest([aba(12.5)]) }, 'completed', 37.5, 0, [25, 0]],
  // Too much by bank counts as cash given back, so the window asks before it sends this (bankChangeQuestion).
  ['5.00 change typed, raised, too much by bank: 37.50 for 12.50', async (t) => { await t.sell([cash(30)], { change: [5, 0] }); await t.add(SERUM); await t.payRest([aba(37.5)]) }, 'completed', 37.5, 0, [0, 0]],
  ['5.00 change typed, raised, too much by bank: 20.00 for 12.50', async (t) => { await t.sell([cash(30)], { change: [5, 0] }); await t.add(SERUM); await t.payRest([aba(20)]) }, 'completed', 37.5, 0, [17.5, 0]],
  ['5.00 change typed, raised, 12.50 paid, Undo', async (t) => { await t.sell([cash(30)], { change: [5, 0] }); await t.add(SERUM); await t.payRest([cash(12.5)]); await t.undo() }, 'awaiting_payment', 37.5, 7.5, [25, 0]],
  ['5.00 change typed, raised, 12.50 paid, Undo, Redo', async (t) => { await t.sell([cash(30)], { change: [5, 0] }); await t.add(SERUM); await t.payRest([cash(12.5)]); await t.undo(); await t.redo() }, 'completed', 37.5, 0, [37.5, 0]],
  ['5.00 change typed, raised, paid, the payment corrected to 37.50', async (t) => { await t.sell([cash(30)], { change: [5, 0] }); await t.add(SERUM); await t.payRest([cash(12.5)]); await t.correct([cash(37.5)]) }, 'completed', 37.5, 0, [37.5, 0]],
  ['5.00 change typed, raised, paid, corrected, the correction undone', async (t) => { await t.sell([cash(30)], { change: [5, 0] }); await t.add(SERUM); await t.payRest([cash(12.5)]); await t.reopen(); const before = t.money(); await t.correct([aba(37.5)], { open: true }); await t.undo(); assert.deepEqual(t.money(), before, 'exactly the state before the correction') }, 'awaiting_payment', 37.5, 0, [37.5, 0]],
  ['5.00 change typed, raised, Undo', async (t) => { await t.sell([cash(30)], { change: [5, 0] }); await t.add(BALM); await t.undo() }, 'completed', 25, 0, [25, 0]],
]

async function main() {
  const shop = await createExactShop({ rate: RATE, changeRate: CHANGE_RATE, loyalty: false })
  const { world } = shop
  const only = process.argv[2] || ''
  const seedOnly = /^seed:(\d+)$/.exec(only)?.[1]
  // A read after a write asks a Worker with empty caches; the reads after it may use that one.
  let written = true
  const { send } = world
  world.send = (method, ...rest) => { if (method !== 'GET') written = true; return send(method, ...rest) }
  const reread = () => { if (written) world.fresh(); written = false }
  const ok = (answer, what) => { assert.ok(answer.status < 300, `${what}: ${answer.status} ${answer.text.slice(0, 400)}`); clock.tick(60); return answer.json }
  const last = (table) => world.row(`SELECT MAX(id) AS id FROM ${table}`).id
  const openShift = async (at = '10 08:00') => {
    clock.at(at)
    return ok(await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 100, opening_float_khr: 0 }, { as: 'clerk' }), 'open the shift').shift.id
  }
  const closeShift = async (id) => {
    const row = world.row('SELECT id,revision FROM shift_sessions WHERE id=?', id)
    return ok(await shop.call('POST', `/api/shifts/${row.id}/close`, { expected_revision: row.revision, closing_counted_usd: 100, closing_counted_khr: 0, closed_at: clock.iso(), reason: 'evening' }, { as: 'admin' }), 'close the shift').shift
  }
  const shiftOf = async (id) => { reread(); return ok(await shop.call('GET', `/api/shifts/${id}/history`, undefined, { as: 'admin' }), 'the shift').shift }
  /** The cash a shift expects without its opening money, as the shift page counts it now. */
  const drawer = async (id) => {
    const shift = await shiftOf(id)
    const { expected } = shift.close_drift?.current ?? shift.reconciliation
    return [Math.round((expected.usd - 100) * 100) / 100, expected.khr]
  }

  function acts() {
    const t = {
      id: null,
      sell: async (payment, { status, change, items = [{ product: SERUM, quantity: 2 }] } = {}) => {
        ok(await shop.sell({ items, payment, status: status ?? 'completed', extra: change ? { change_usd: change[0], change_khr: change[1], change_is_actual: true } : {} }), 'sell')
        t.id = last('sales')
      },
      add: async (product, quantity = 1) => ok(await shop.addItems(t.id, [{ product, quantity }]), 'add a product'),
      edit: async (change, item = shop.saleItems(t.id)[0].id) => ok(await shop.amend(t.id, { kind: 'line_updated', sale_item_id: item, ...change, pricing_quote: { gross_usd: 0, product_discount_usd: 0, manual_discount_usd: 0, total_usd: 0, total_khr: 0 } }), 'change the line'),
      remove: async () => ok(await shop.amend(t.id, { kind: 'line_removed', sale_item_id: shop.saleItems(t.id).at(-1).id }), 'take the line off'),
      replace: async (product, quantity) => ok(await shop.replaceLine(t.id, shop.saleItems(t.id)[0].id, { product, quantity }), 'replace the line'),
      delivery: async (fee) => ok(await shop.amend(t.id, { kind: 'delivery_added', delivery_contact_id: COURIER.id, delivery_fee_usd: fee }), 'add a delivery'),
      fee: async (fee) => ok(await shop.amend(t.id, { kind: 'delivery_fee_changed', delivery_fee_usd: fee }), 'change the fee'),
      undo: async () => ok(await shop.step(shop.lastHistory().id, 'undo'), 'Undo'),
      redo: async () => ok(await shop.step(shop.lastHistory().id, 'redo'), 'Redo'),
      // As the window sends it: the recorded rows as they are, and the new one.
      payRest: async (rows) => ok(await shop.settle(t.id, [...JSON.parse(shop.saleRow(t.id).payment_details || '[]'), ...rows]), 'pay the rest'),
      reopen: async () => ok(await shop.status(t.id, 'awaiting_payment'), 'reopen the payment'),
      correct: async (rows, { open } = {}) => { if (!open) await t.reopen(); return ok(await shop.settle(t.id, rows, { replace_existing_payment: true }), 'correct the payment') },
      money: () => { const s = shop.saleRow(t.id); return [s.sale_status, s.total_usd, s.payment_details, s.amount_paid_usd, s.amount_paid_khr, s.change_usd, s.change_khr, s.change_is_actual, s.change_exchange_rate] },
      cancel: async () => ok(await shop.cancel(t.id), 'cancel'),
      bringBack: async () => ok(await shop.bringBack(t.id), 'bring back'),
      method: async (source, target) => ok(await shop.call('POST', '/api/sales/bulk-update', { client_request_id: shop.key('bu'), items: [{ id: t.id, expected_updated_at: shop.saleRow(t.id).updated_at }], action: { kind: 'payment_method', source, target } }), 'correct the method'),
      giveBack: async (units, payments) => ok(await shop.returnItems(t.id, [{ item: shop.saleItems(t.id)[0].id, quantity: units }], { refund_payments: payments }), 'return'),
      shopRate: async (rate) => world.raw.prepare("UPDATE settings SET value=? WHERE key='exchange_rate'").run(String(rate)),
    }
    return t
  }

  /** What every screen reads: the list row, the header figures and the nightly query. */
  const listRow = async (id) => { reread(); const { json } = await shop.call('GET', `/api/sales?id=${id}`); return json[0] }
  const stats = async () => { reread(); return ok(await shop.call('GET', '/api/sales/stats'), 'the figures') }
  const health = () => { const row = world.row(HEALTH); return Object.fromEntries(HEALTH_ZERO.filter((key) => Number(row[key]) !== 0).map((key) => [key, row[key]])) }

  const wrong = []
  let rows = 0
  if (!seedOnly) for (const [name, act, status, total, owed, box] of TABLE) {
    if (only && !name.includes(only)) continue
    rows += 1
    await world.run(async () => {
      shop.as = 'clerk'
      const shift = await openShift()
      const t = acts()
      try { await act(t) } catch (error) { wrong.push(`${name}: ${error.message}`); return }
      const sale = shop.saleRow(t.id), figures = await stats(), found = health()
      const shown = { status: sale.sale_status, total: sale.total_usd, owed: figures.not_paid_owed_usd, drawer: await drawer(shift), row: (await listRow(t.id)).sale_status }
      const right = { status, total, owed, drawer: box, row: status }
      if (JSON.stringify(shown) !== JSON.stringify(right)) wrong.push(`${name}: ${JSON.stringify(shown)}, right ${JSON.stringify(right)}`)
      if (name.includes('returned')) delete found.not_paid_but_covered // a return that lowers the debt to nothing leaves the sale Not Paid (owner, 20 Oct)
      if (name.includes('correction undone')) delete found.not_paid_but_covered // opened to correct its payment
      if (Object.keys(found).length) wrong.push(`${name}: the nightly query finds ${JSON.stringify(found)}`)
    })
  }
  assert.deepEqual(wrong, [], 'status, total, owed, drawer')
  if (rows) console.log(`PASS ${rows} ways the total of a sale moves`)

  if (!only) await world.run(async () => {
    // 185.00 received, 20.00 added, 20.00 paid: 205.00 received once, also when the same request arrives twice.
    shop.as = 'clerk'
    await openShift()
    const t = acts()
    await t.sell([aba(185)], { items: [{ product: SERUM, quantity: 1, price: 185 }] })
    ok(await shop.addItems(t.id, [{ product: SOAP, quantity: 1, price: 20 }]), 'add 20.00')
    const money = () => { const s = shop.saleRow(t.id); return [s.sale_status, s.total_usd, s.amount_paid_usd, s.amount_paid_khr] }
    assert.deepEqual(money(), ['awaiting_payment', 205, 185, 0])
    const short = await shop.settle(t.id, [aba(185), cash(19.99)])
    assert.equal(short.status, 400, 'a part of the rest is refused by this road')
    const dropped = await shop.settle(t.id, [cash(205)])
    assert.ok(dropped.status >= 400, 'the 185.00 that was received cannot be replaced')
    assert.deepEqual(money(), ['awaiting_payment', 205, 185, 0])
    const version = shop.saleRow(t.id).updated_at
    const pay = () => shop.settle(t.id, [aba(185), cash(20)], { key: 'pay-once', expected_updated_at: version })
    ok(await pay(), 'pay the rest')
    assert.deepEqual(money(), ['completed', 205, 205, 0])
    const again = await pay()
    assert.ok(again.status < 300 || again.status === 409, `the same request again: ${again.status}`)
    assert.deepEqual(money(), ['completed', 205, 205, 0])
    const added = world.row("SELECT id FROM action_history WHERE label LIKE 'Added %' ORDER BY id DESC LIMIT 1").id
    assert.equal((await shop.step(added, 'undo')).status, 409, 'the addition cannot be undone under a payment that paid it')
    assert.deepEqual(money(), ['completed', 205, 205, 0])
    const records = ok(await shop.call('GET', `/api/sales/${t.id}/records`), 'the records')
    assert.match(JSON.stringify(records), /awaiting_payment/, 'the records tell that the addition made the sale Not Paid')
    console.log('PASS 185.00 + 20.00 = 205.00 received once; a repeated request and an Undo under it change nothing')

    // 141.00 with 100.00 received: the rest by bank ends at 141.00. OPEN, as it is today: 141.00 by bank on top is accepted, as if 100.00 went back as change.
    const rung = async () => { await t.sell([cash(100)], { status: 'awaiting_payment', items: [{ product: SERUM, quantity: 1, price: 141 }] }); return t.id }
    await rung()
    ok(await shop.settle(t.id, [cash(100), aba(41)]), 'pay 41.00 by bank')
    assert.deepEqual(money(), ['completed', 141, 141, 0])
    await rung()
    ok(await shop.settle(t.id, [cash(100), aba(141)]), 'OPEN: the server takes 141.00 more')
    assert.deepEqual([...money(), shop.saleRow(t.id).change_usd], ['completed', 141, 241, 0, 100])
    console.log('PASS 141.00 with 100.00 received ends at 141.00; a typed 141.00 on top is still accepted (open)')
  })

  if (!only) await world.run(async () => {
    // WHERE LATER MONEY COUNTS TODAY, as it is: in the shift and on the day of the SALE, also when that shift is closed. It belongs in the shift that took it.
    shop.as = 'clerk'
    const first = await openShift('10 08:00')
    const t = acts()
    await t.sell([cash(25)])
    await closeShift(first)
    const second = await openShift('11 08:00')
    await t.add(BALM)
    assert.deepEqual([await drawer(first), await drawer(second)], [[25, 0], [0, 0]], 'an addition that is owed moves no drawer')
    await t.payRest([cash(4.75)])
    assert.deepEqual([await drawer(first), await drawer(second)], [[29.75, 0], [0, 0]], 'the 4.75 taken today counts in the closed shift of yesterday')
    const old = await shiftOf(first)
    assert.equal(old.reconciliation.expected.usd, 125, 'the figures kept at its close stay')
    assert.ok(old.close_drift, 'and the shift says that something changed after it was closed')
    const day = async (date) => { world.fresh(); return ok(await shop.call('GET', `/api/sales/stats?startDate=${date}&endDate=${date}`), 'the day').revenue_usd }
    assert.deepEqual([await day('2026-12-10'), await day('2026-12-11')], [29.75, 0], 'revenue stays on the day of the sale')
    await closeShift(second)
    await t.add(SOAP).catch(() => null)
    if (shop.saleRow(t.id).sale_status === 'awaiting_payment') {
      const refused = await shop.settle(t.id, [...JSON.parse(shop.saleRow(t.id).payment_details), cash(0.35)])
      assert.ok(refused.status >= 400, 'cash without an open shift is refused')
      assert.equal(shop.saleRow(t.id).amount_paid_usd, 29.75)
    } else assert.fail('the second addition was not saved')
    console.log('PASS as it is today: money for an older sale counts in the shift and on the day of that sale')
  })

  // ---------------------------------------------------------------- random mixes against a book of their own
  // The book counts in ten-thousandths of a dollar times the rate, so riel and dollars add up exactly.
  const U = 10000n, R = BigInt(RATE)
  const units = (usd) => BigInt(Math.round(usd * 10000))
  const PRICE = { [SERUM]: 12.5, [BALM]: 4.75, [MASK]: 3.68, [SOAP]: 0.35, [CREAM]: 21.99 }
  const total = (b) => b.lines.reduce((sum, l) => sum + units(l.price) * BigInt(l.quantity), 0n) + units(b.fee)
  const shortBy = (b) => (total(b) - b.lowered) * R - b.usd * R - b.khr * U
  const covered = (b) => { const s = shortBy(b); return s <= 50n * R || (b.khr > 0n && s < 100n * U) }
  const owedUsd = (b) => (b.status === 'cancelled' || covered(b) ? 0 : Math.round(Number(shortBy(b)) / Number(R) + 1e-9) / 10000)
  const seeds = seedOnly ? [Number(seedOnly)] : only ? [] : Array.from({ length: 40 }, (_, i) => i + 1)
  const did = {}
  for (const seed of seeds) await world.run(async () => {
    let state = seed * 2654435761 % 4294967296
    const random = (n) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return Math.floor(state / 4294967296 * n) }
    shop.as = 'clerk'
    const shift = await openShift()
    const books = [], told = []
    const boxOf = (b) => b.box
    const take = (b, usd, khr, method) => { b.usd += units(usd); b.khr += BigInt(khr); if (method === 'Cash') { b.box[0] += units(usd); b.box[1] += BigInt(khr) } return { method, amount_usd: usd, amount_khr: khr } }
    /** Rows that pay `rest` dollars: dollars, riel in whole hundreds, or both. */
    const tender = (b, rest) => {
      const cents = Math.ceil(rest * 100 - 1e-6) / 100, way = random(3), method = random(2) ? 'Cash' : 'ABA'
      if (way === 0) return [take(b, cents, 0, method)]
      const part = way === 1 ? 0 : Math.floor(cents * 50) / 100
      const riel = Math.ceil((cents - part) * RATE / 100 - 1e-9) * 100
      return [...(part > 0 ? [take(b, part, 0, method)] : []), take(b, 0, riel, 'Cash')]
    }
    const copy = (b) => ({ ...b, lines: b.lines.map((l) => ({ ...l })), box: [...b.box] })
    const adopt = (b, from) => Object.assign(b, copy(from), { id: b.id })
    const sync = (b) => { const rows2 = shop.saleItems(b.id); b.lines.forEach((l, i) => { l.item = rows2[i].id }) }
    /** The status after the total moved: this is the rule under test, written again from the owner's words. */
    const moved = (b, before) => { const now = total(b); if (now > before && !covered(b)) b.status = 'awaiting_payment'; if (now < before && covered(b)) b.status = 'completed' }
    const t = acts()

    for (let i = 0; i < 3; i += 1) {
      const items = [SERUM, BALM, MASK].filter((_, index) => index === i || random(2)).map((product) => ({ product, quantity: 1 + random(3) }))
      const b = { status: 'completed', lines: items.map((l) => ({ ...l, price: PRICE[l.product] })), fee: 0, delivery: false, usd: 0n, khr: 0n, lowered: 0n, box: [0n, 0n], returned: false }
      const whole = Number(total(b)) / 10000, kind = random(4)
      const payment = kind === 0 ? [] : kind === 1 ? [take(b, Math.floor(whole * 40) / 100, 0, 'Cash')] : tender(b, whole)
      if (kind < 2) b.status = 'awaiting_payment'
      await t.sell(payment, { items, status: b.status })
      b.id = t.id; books.push(b); sync(b)
    }
    for (let step = 0; step < 10; step += 1) {
      const b = books[random(3)], before = total(b), act = random(9)
      t.id = b.id
      if (b.returned || b.status === 'cancelled') continue
      const line = b.lines[random(b.lines.length)]
      let name
      if (act <= 1) {
        const product = [BALM, SOAP, CREAM][random(3)], was = copy(b)
        await t.add(product); b.lines.push({ product, quantity: 1, price: PRICE[product] }); moved(b, before); sync(b); name = 'add'
        if (random(3) === 0) {
          const now = copy(b)
          await t.undo(); adopt(b, was); name = 'add+undo'
          if (random(2)) { await t.redo(); adopt(b, now); sync(b); name = 'add+undo+redo' }
        }
      } else if (act === 2) { line.quantity += 1; await t.edit({ quantity: line.quantity }, line.item); moved(b, before); name = 'more' } else if (act === 3) {
        if (line.quantity < 2) continue
        line.quantity -= 1; await t.edit({ quantity: line.quantity }, line.item); moved(b, before); name = 'fewer'
      } else if (act === 4) { line.price = Math.round((line.price + 0.5 + random(5)) * 100) / 100; await t.edit({ selling_price_input_usd: line.price }, line.item); moved(b, before); name = 'dearer' } else if (act === 5) {
        const fee = b.fee + 0.5 + random(3)
        if (b.delivery) await t.fee(fee); else await t.delivery(fee)
        b.fee = fee; b.delivery = true; moved(b, before); name = 'fee'
      } else if (act === 6) {
        if (b.lines.length < 2) continue
        await t.remove(); b.lines.pop(); moved(b, before); name = 'remove'
      } else if (act === 7) {
        if (b.status !== 'awaiting_payment' || covered(b)) continue
        const was = copy(b), rows2 = tender(b, owedUsd(b))
        await t.payRest(rows2); b.status = 'completed'; name = 'pay'
        if (random(3) === 0) { await t.undo(); adopt(b, was); name = 'pay+undo' }
      } else {
        // A return lowers the debt first; the rest goes back in cash.
        const value = units(line.price), debt = b.status === 'awaiting_payment' ? units(owedUsd(b)) : 0n
        const lowered = value < debt ? value : debt, back = Number(value - lowered) / 10000
        if (Math.round(back * 100) / 100 !== back) continue
        ok(await shop.returnItems(b.id, [{ item: line.item, quantity: 1 }], { refund_payments: back > 0 ? [cash(back)] : [] }), 'return')
        b.lowered += lowered; b.gone = value - lowered; b.box[0] -= units(back); b.returned = true; name = 'return'
      }
      did[name] = (did[name] || 0) + 1
      told.push(`${name}#${b.id}`)
      const figures = await stats(), what = `seed ${seed}, after ${told.join(' ')}`
      const cents = (value) => Math.round(value * 100) / 100
      for (const book of books) {
        const s = shop.saleRow(book.id), row = await listRow(book.id)
        assert.deepEqual([s.sale_status, s.total_usd, units(s.amount_paid_usd), BigInt(Math.round(s.amount_paid_khr))], [book.status, Number(total(book)) / 10000, book.usd, book.khr], what)
        assert.equal(row.sale_status, book.status, what)
        // Paid + owed = what the sale costs after its returns, to within the shop's own steps (half a cent, 100 riel).
        const paid = Number(book.usd) / 10000 + Number(book.khr) / RATE
        const gap = Number(total(book) - book.lowered) / 10000 - paid - owedUsd(book)
        assert.ok(owedUsd(book) > 0 ? Math.abs(gap) < 0.0002 : gap < 100 / RATE + 1e-9, `${what}: ${gap}`)
        if (book.status === 'completed') assert.equal(owedUsd(book), 0, `${what}: a Completed sale owes nothing`)
      }
      assert.equal(figures.not_paid_owed_usd, cents(books.reduce((sum, book) => sum + (book.status === 'awaiting_payment' ? owedUsd(book) : 0), 0)), `${what}: still owed`)
      const box = books.map(boxOf).reduce((sum, [usd, khr]) => [sum[0] + usd, sum[1] + khr], [0n, 0n])
      assert.deepEqual(await drawer(shift), [cents(Number(box[0]) / 10000), Number(box[1])], `${what}: the drawer`)
      const found = health()
      delete found.not_paid_but_covered
      assert.deepEqual(found, {}, `${what}: the nightly query`)
    }
  })
  world.dispose()

  // A Completed sale from an import file carries the old system's money: a correction of a line makes no debtor, whichever way the total goes.
  if (!only || 'imported'.includes(only)) {
    const old = await createImportShop({ rate: RATE, changeRate: CHANGE_RATE, loyalty: false })
    const HEAD = 'receipt_number,created_at,product_name,quantity,unit_price_usd,exchange_rate,branch_name,sale_status,amount_paid_usd,is_delivery,delivery_fee_usd'
    for (const [name, line, price, total] of [
      ['paid 0 in the file, dearer', 'OLD-1,2026-11-20,Mint Balm,4,4.5,4000,Shop,completed,0,,', 4.51, 18.04],
      ['paid 15.00 of 18.00 in the file, dearer', 'OLD-2,2026-11-20,Mint Balm,4,4.5,4000,Shop,completed,15,,', 4.51, 18.04],
      ['a delivery fee beside the total, cheaper', 'OLD-3,2026-11-20,Mint Balm,4,4.5,4000,Shop,completed,,1,2', 4.4, 19.6],
    ]) await old.world.run(async () => {
      await old.imports.run({ type: 'sales', csv: `${HEAD}\n${line}\n` })
      const id = old.world.row('SELECT MAX(id) AS id FROM sales').id
      const correct = (pricing_quote) => old.amend(id, { kind: 'line_updated', sale_item_id: old.saleItems(id)[0].id, selling_price_input_usd: price, pricing_quote })
      const answer = await correct((await correct({ gross_usd: 0, product_discount_usd: 0, manual_discount_usd: 0, total_usd: 0, total_khr: 0 })).json.pricing_quote)
      assert.ok(answer.status < 300, `${name}: ${answer.text.slice(0, 300)}`)
      const sale = old.saleRow(id)
      assert.deepEqual([sale.sale_status, sale.total_usd], ['completed', total], `imported, ${name}`)
      const found = old.world.row(HEALTH)
      assert.deepEqual([found.completed_short, found.not_paid_but_covered].map(Number), [0, 0], `imported, ${name}: the nightly query leaves the same sales out`)
    })
    old.world.dispose()
    console.log('PASS a corrected line on an imported sale leaves it Completed')
  }
  if (seeds.length) console.log(`PASS ${seeds.length} random mixes, ${Object.values(did).reduce((a, b) => a + b, 0)} acts: ${Object.entries(did).map(([k, n]) => `${k} ${n}`).join(', ')}`)
}
main().catch((error) => { console.error(error); process.exit(1) })
