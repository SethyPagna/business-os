'use strict'
// The same task done in two ways ends in the same figures. Each way runs on the same shop (harness/exact-shop.cjs: the real routes), its picture is taken, and the two
// pictures are compared to the cent and to the unit: stock per branch and per received date, damaged shelf, product totals, the live sales (total, paid, change), debt,
// revenue on the Sales page, in Reports and in the day report, points, and the drawer of the open shift. Synthetic data only.
//
//   node scripts/test-exact-roads-pure.cjs          every road and the control
//   node scripts/test-exact-roads-pure.cjs 6 8      only roads 6 and 8
//
// What may differ by design and is therefore never compared: receipt numbers, row ids, times, history and movement rows, and cancelled sales kept on record.
//
// Roads held elsewhere: branch figure against its received dates (16) and a kept answer against a fresh one (19) are checked in the random walks
// (test-exact-walks-pure.cjs); the page's rule against the server's (14) in the frontend/tests/*Parity.test.ts files; Khmer against English (21) in the
// language pack check and the test-telegram-* files; phone against PC (22) by the browser tests. Points are not a road here: they are off in the shops.
const assert = require('node:assert/strict')
const { createExactShop, SHOP, STORE, COURIER } = require('./harness/exact-shop.cjs')
const { SWITCHES } = require('./harness/exact-walk.cjs')
const { importQueue, addFiles } = require('./harness/exact-files.cjs')
const queue = importQueue()

const today = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10)
const money = (value) => Math.round(Number(value || 0) * 1e4) / 1e4
const PAGE_FIGURES = ['gross_sales_usd', 'discount_usd', 'item_discount_usd', 'delivery_usd', 'refund_usd', 'revenue_usd', 'pending_revenue_usd', 'not_paid_owed_usd', 'cost_usd', 'profit_usd']
const pick = (row, names) => Object.fromEntries(names.filter((name) => name in row).map((name) => [name, money(row[name])]))
const keyed = (rows) => Object.fromEntries(rows.map((row) => [row.k, money(row.n)]))

let shop
function ok(step, answer) {
  assert.ok(answer.status >= 200 && answer.status < 300, `${step}: ${answer.status} ${JSON.stringify(answer.json ?? answer.text).slice(0, 400)}`)
  return answer
}
async function get(url) { return ok(url, await shop.call('GET', url, undefined, { as: 'admin' })).json }

// ---------------------------------------------------------------- the picture
async function picture() {
  const { world } = shop
  const day = today(), range = `startDate=${day}&endDate=${day}`
  const out = {
    'stock per branch': keyed(world.rows("SELECT product_id||' at branch '||branch_id AS k,quantity AS n FROM branch_stock WHERE quantity<>0 ORDER BY 1")),
    'stock per received date': keyed(world.rows(`SELECT pb.variant_product_id||' at branch '||b.branch_id||', received '||substr(pb.received_at,1,10)||' at '||ROUND(pb.unit_cost_usd,4) AS k,SUM(b.quantity) AS n
      FROM branch_batch_stock b JOIN product_batches pb ON pb.id=b.batch_id GROUP BY k HAVING n<>0 ORDER BY 1`)),
    'damaged shelf': keyed(world.rows("SELECT product_id||' at branch '||branch_id AS k,SUM(quantity_remaining) AS n FROM damaged_stock_lots GROUP BY k HAVING n<>0 ORDER BY 1")),
    'product total': keyed(world.rows('SELECT id AS k,stock_quantity AS n FROM products WHERE is_active=1 ORDER BY id')),
  }
  const sales = world.rows("SELECT * FROM sales WHERE sale_status<>'cancelled' ORDER BY id")
  out['live sales'] = Object.fromEntries(sales.map((s, i) => [`#${i + 1}`, `total ${money(s.total_usd)} / ${money(s.total_khr)} riel, ${s.sale_status}`]))
  out.paid = Object.fromEntries(sales.map((s, i) => [`#${i + 1}`, `paid ${money(s.amount_paid_usd)} + ${money(s.amount_paid_khr)} riel, change ${money(s.change_usd)} + ${money(s.change_khr)} riel`]))
  const returns = world.row("SELECT COALESCE(SUM(total_refund_usd),0) AS usd,COALESCE(SUM(total_refund_khr),0) AS khr,COALESCE(SUM(owed_reduction_usd),0) AS owed FROM returns WHERE COALESCE(status,'completed')<>'cancelled'")
  out.refunds = pick(returns, ['usd', 'khr', 'owed'])

  const stats = await get('/api/sales/stats')
  out['Sales page'] = pick(stats, ['revenue_usd', 'pending_revenue_usd', 'not_paid_owed_usd'])
  const reportTotals = (await get(`/api/reports/overview?${range}`)).sales.totals
  const dayTotals = (await get(`/api/sales/day-report?date=${day}`)).totals
  out.Reports = pick(reportTotals, PAGE_FIGURES)
  out['Day report'] = pick(dayTotals, PAGE_FIGURES)
  out['money collected'] = { Reports: money(reportTotals.collected_total_usd), 'Day report': money(dayTotals.collected_total_usd) }
  out.points = Object.fromEntries((await get('/api/customers?limit=20')).map((c) => [c.name, `${money(c.points_balance)} (earned ${money(c.points_earned)}, redeemed ${money(c.points_redeemed)})`]))
  world.clockMs = 5000 // an open shift counts up to the last whole second
  const history = await get(`/api/shifts/${shop.shiftId}/history`)
  world.clockMs = 0
  out.drawer = pick(history.shift.reconciliation.expected, ['usd', 'khr'])
  return out
}

/** A fresh shop with a shift opened by the clerk; `task` is one way of doing the job. Everything is taken back afterwards. */
async function way(task, conditions = {}) {
  queue.waiting.length = 0
  return shop.world.run(async () => {
    shop.configure(conditions)
    shop.resetKeys()
    shop.as = 'admin'
    const opened = ok('open the shift', await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 100, opening_float_khr: 400000 }, { as: 'clerk' }))
    shop.shiftId = opened.json.shift.id
    await task()
    return picture()
  }, { bindings: { IMPORT_QUEUE: queue.binding } })
}

function compare(road, first, second, leaveOut = []) {
  const found = []
  for (const part of Object.keys(first)) {
    if (leaveOut.includes(part)) continue
    for (const key of new Set([...Object.keys(first[part]), ...Object.keys(second[part])])) {
      const a = first[part][key] ?? 0, b = second[part][key] ?? 0
      if (a !== b) found.push(`${part}, ${key}: first way ${a}, second way ${b}`)
    }
  }
  assert.equal(found.length, 0, `${road}\n  ${found.slice(0, 12).join('\n  ')}`)
}

async function same(label, first, second, { leaveOut = [], conditions = {} } = {}) {
  const a = await way(first, conditions), b = await way(second, conditions)
  compare(label, a, b, leaveOut)
}

// ---------------------------------------------------------------- what the roads share
const sale = () => shop.world.rows('SELECT * FROM sales ORDER BY id').at(-1)
const lineOf = (saleId, product) => shop.saleItems(saleId).find((row) => row.product_id === product)

/** What the server says this basket costs, from its own refusal of an unquoted sale (nothing is saved by asking). */
async function price(items, extra = {}) {
  const probe = await shop.world.send('POST', '/api/sales', shop.saleRequest({ items, extra, key: 'price-check' }), { as: 'admin' })
  const quotes = probe.json?.pricing_quotes
  assert.ok(quotes, `price check: ${probe.status} ${probe.text.slice(0, 300)}`)
  const sum = quotes.reduce((n, q) => n + money(q.total_usd), 0) - (extra.discount_usd || 0) + (extra.is_delivery && extra.delivery_fee_paid_by !== 'store' ? extra.delivery_fee_usd || 0 : 0)
  return Math.floor(money(sum) * 100 + 0.5) / 100
}
const riel = (usd) => Math.ceil((usd * shop.rate) / 100 - 1e-9) * 100
const TENDERS = {
  'dollars, exact': (total) => ({ payment: [{ method: 'Cash', amount_usd: total }], change: {} }),
  'a 200 dollar note, change in dollars': (total) => ({ payment: [{ method: 'Cash', amount_usd: 200 }], change: { change_is_actual: true, change_usd: money(200 - total), change_khr: 0 } }),
  'a 200 dollar note, change in dollars and riel': (total) => { const back = money(200 - total); return { payment: [{ method: 'Cash', amount_usd: 200 }], change: { change_is_actual: true, change_usd: Math.floor(back), change_khr: Math.round((back - Math.floor(back)) * shop.rate / 100) * 100 } } },
  riel: (total) => ({ payment: [{ method: 'Cash', amount_khr: riel(total) }], change: {} }),
  'dollars and riel': (total) => ({ payment: [{ method: 'Cash', amount_usd: Math.floor(total), amount_khr: riel(money(total - Math.floor(total))) }], change: {} }),
  'bank and cash': (total) => ({ payment: [{ method: 'ABA', amount_usd: 10 }, { method: 'Cash', amount_usd: money(total - 10) }], change: {} }),
}
async function sellPaid(items, { extra = {}, customer, tender = 'dollars, exact' } = {}) {
  const t = TENDERS[tender](await price(items, extra))
  ok('sell', await shop.sell({ items, customer, payment: t.payment, extra: { ...extra, ...t.change } }))
  return sale().id
}
async function sellNotPaid(items, { extra = {}, customer } = {}) {
  ok('sell, not paid', await shop.sell({ items, customer, status: 'awaiting_payment', extra }))
  return sale().id
}

const DELIVERY = { is_delivery: true, delivery_contact_id: COURIER.id, delivery_fee_usd: 1.5, delivery_fee_paid_by: 'customer', delivery_actual_cost_usd: 1.25 }
// Several products: one line runs over three received dates, one price does not divide, one line carries a discount.
const BASKET = [{ product: 101, quantity: 3 }, { product: 103, quantity: 8 }, { product: 105, quantity: 2, price: 3.333 }, { product: 104, quantity: 7, discount: { type: 'percent', value: 12.5 } }]
const SALES = {
  'member, sale discount, cash with change': { run: () => sellPaid(BASKET, { customer: 701, extra: { discount_usd: 0.1 }, tender: 'a 200 dollar note, change in dollars and riel' }) },
  'paid in riel': { run: () => sellPaid(BASKET, { tender: 'riel' }) },
  'delivery, fee paid by the customer, part by bank': { run: () => sellPaid(BASKET, { customer: 702, extra: DELIVERY, tender: 'bank and cash' }) },
  'Not Paid with delivery': { run: () => sellNotPaid(BASKET, { customer: 701, extra: { ...DELIVERY, delivery_fee_paid_by: 'store' } }) },
  'dollars and riel together': { run: () => sellPaid(BASKET, { tender: 'dollars and riel' }) },
  'from the damaged shelf, at wholesale price': { run: () => sellPaid([{ product: 105, quantity: 2, damaged: 501 }, { product: 106, quantity: 11, wholesale: true }], { customer: 701 }), conditions: { torn: true } },
}

// ---------------------------------------------------------------- the roads
// ---------------------------------------------------------------- road 3: every kind of change that offers Undo (the applier names of src/lib/undoAppliers.ts)
const items = (ids) => ids.map((id) => ({ id, expected_updated_at: shop.saleRow(id).updated_at }))
const bulkUpdate = (ids, action) => shop.call('POST', '/api/sales/bulk-update', { client_request_id: shop.key('bulkupd'), items: items(ids), action })
const twoSales = async () => { await sellPaid(BASKET, { customer: 701 }); await sellPaid([{ product: 101, quantity: 2 }, { product: 102, quantity: 5 }], { customer: 701 }) }
const delivered = async () => sellPaid(BASKET, { customer: 701, extra: DELIVERY })
const UNDOABLE = {
  'stock.clear': [null, () => shop.clear([101, 105])],
  'stock.quantity_set': [null, () => shop.setLot(103, SHOP, 1031, 9)],
  'stock.transfer, one product': [null, () => shop.transfer({ product: 101, from: SHOP, to: STORE, quantity: 35 })],
  'stock.transfer, several products': [null, () => shop.transferBulk({ from: SHOP, to: STORE, items: [{ product: 101, quantity: 35 }, { product: 106, quantity: 80 }] })],
  'stock session, products held at one branch': [null, () => shop.stockIn([{ product: 103, branch: SHOP, quantity: 6, date: '2026-12-05', cost: 1.5555 }, { product: 106, branch: SHOP, quantity: 4, date: '2026-06-01', cost: 0.4 }])],
  'stock.session_line_edit': [
    async () => ok('stock in', await shop.stockIn([{ product: 103, branch: SHOP, quantity: 6, date: '2026-12-05', cost: 1.5555 }])),
    () => {
      const line = shop.world.row('SELECT id,batch_id FROM inventory_movements WHERE product_id=103 ORDER BY id DESC LIMIT 1')
      const revision = shop.world.row("SELECT revision FROM stock_session_revisions WHERE entity_type='batch' AND entity_key=?", String(line.batch_id))?.revision ?? 0
      return shop.call('POST', `/api/inventory/stock-in-lines/${line.id}/edit`, { client_request_id: shop.key('line'), quantity: 4, reason: 'Shelf count', expected_quantity: 6, expected_batch_id: line.batch_id, expected_batch_revision: revision })
    },
  ],
  'sale.add_items': [async () => sellNotPaid(BASKET, { customer: 701 }), () => shop.addItems(1, [{ product: 102, quantity: 3 }])],
  'sale.status.bulk, cancel two': [twoSales, () => shop.bulkStatus([1, 2], 'cancelled')],
  'sale payment of a Not Paid sale': [async () => sellNotPaid(BASKET, { customer: 701, extra: DELIVERY }), () => shop.settle(1, [{ method: 'Cash', amount_usd: Number(shop.saleRow(1).total_usd) }])],
  'sales payment method, bulk': [twoSales, () => bulkUpdate([1, 2], { kind: 'payment_method', source: 'Cash', target: 'ABA' })],
  'sales customer, bulk': [twoSales, () => bulkUpdate([1, 2], { kind: 'customer', source_id: 701, target_id: 702 })],
  'sale customer, one': [twoSales, () => bulkUpdate([2], { kind: 'customer', source_id: 701, target_id: 702 })],
  'sale delivery person, one': [async () => { ok('second courier', await shop.call('POST', '/api/delivery-contacts', { name: 'Courier Two', phone: '012000444' })); await delivered() },
    () => bulkUpdate([1], { kind: 'delivery_contact', source_id: COURIER.id, target_id: shop.world.row("SELECT id FROM delivery_contacts WHERE name='Courier Two'").id })],
  'returns cancelled together': [
    async () => { const id = await sellPaid(BASKET, { customer: 701 }); for (const product of [101, 105]) ok('return', await shop.returnItems(id, [{ item: lineOf(id, product).id, quantity: 1 }])) },
    () => shop.returnStatus([1, 2], 'completed', 'cancelled'),
  ],
  'product.merge': [() => makeDoubles(),() => shop.call('POST', '/api/products/possible-duplicates/merge', { keepId: 101, mergeId: 102, stock: 'merge' })],
  'supplier.backfill': [async () => ok('supplier', await shop.call('POST', '/api/suppliers', { name: 'Supplier One' })),
    () => shop.call('POST', '/api/products/101/suppliers/backfill', { supplierId: shop.world.row('SELECT id FROM suppliers').id })],
  'product.fill_details': [null, () => shop.call('POST', '/api/products/data-gaps/fill', { items: [101, 102].map((id) => ({ id, brand: 'Plain Brand', updated_at: shop.world.row('SELECT updated_at FROM products WHERE id=?', id).updated_at })) })],
}
/** Makes the second product a double of the first (same name and barcode), which is what a merge takes. */
const makeDoubles = async () => shop.world.exec("UPDATE products SET name='Rose Serum',barcode='8850000101' WHERE id=102")
/** The records an Undo has to give back, without the stamps and counters that only say when they were written. */
const RECORDS = ['products', 'branches', 'product_batches', 'sales', 'sale_items', 'returns', 'customers', 'delivery_contacts']
const STAMPS = /(_at|_revision|revision|version|_normalized|^id|receipt_number|return_number|snapshot_json|client_request_id)$/
function records() {
  return Object.fromEntries(RECORDS.map((table) => {
    const rows = shop.world.rows(`SELECT * FROM ${table} ORDER BY id`).filter((row) => table !== 'product_batches' || row.is_active === 1)
    return [table, Object.fromEntries(rows.flatMap((row, i) => Object.entries(row).filter(([name]) => !STAMPS.test(name)).map(([name, value]) => [`row ${table === 'sale_items' || table === 'product_batches' ? i + 1 : row.id} ${name}`, value])))]
  }))
}
async function state() { return { ...(await picture()), ...records() } }

async function undoAndRedo(name, setup, change) {
  await way(async () => {
    if (setup) await setup()
    const before = await state(), last = shop.lastHistory()?.id ?? 0
    ok(name, await change())
    const history = shop.lastHistory()
    assert.ok(history && history.id > last && history.reversible && history.status === 'undoable', `${name}: no Undo was offered`)
    const after = await state()
    ok(`${name}, undo`, await shop.step(history.id, 'undo'))
    compare(`road 3, ${name}: before the change (first) against after Undo (second)`, before, await state())
    ok(`${name}, redo`, await shop.step(history.id, 'redo'))
    compare(`road 3, ${name}: the change (first) against Redo (second)`, after, await state())
    assert.notDeepEqual(after, before, `${name}: the change changed nothing`)
  })
}

const ROADS = {
  async 3() {
    const failures = []
    for (const [name, [setup, change]] of Object.entries(UNDOABLE)) await undoAndRedo(name, setup, change).catch((error) => failures.push(error.message))
    assert.equal(failures.length, 0, failures.join('\n'))
    return `Undo gives the start and Redo the change for ${Object.keys(UNDOABLE).length} kinds`
  },

  async 1() {
    for (const [name, { run, conditions }] of Object.entries(SALES)) {
      // Change given in the other currency was given and stays given (owner's rule, lib/shiftReconciliation.ts): the drawer then holds the same money in other notes.
      const other = /change/.test(name) ? { leaveOut: ['drawer'] } : {}
      const a = await way(async () => {}, conditions), b = await way(async () => { ok('cancel', await shop.cancel(await run())) }, conditions)
      compare(`road 1, ${name}: no sale against sale then cancel`, a, b, other.leaveOut)
      if (other.leaveOut) assert.ok(Math.abs((Number(b.drawer.usd) - Number(a.drawer.usd)) * shop.rate + Number(b.drawer.khr) - Number(a.drawer.khr)) < 100, `road 1, ${name}: the drawer keeps its worth: ${JSON.stringify([a.drawer, b.drawer])}`)
    }
    return 'sale then cancel leaves stock, received dates, drawer, debt, revenue and points as before'
  },

  async 2() {
    for (const [name, { run, conditions }] of Object.entries(SALES)) {
      await same(`road 2, ${name}: sale against sale, cancel, bring back`, run, async () => {
        const id = await run()
        ok('cancel', await shop.cancel(id))
        ok('bring back', await shop.bringBack(id))
      }, { conditions })
    }
    return 'cancel and bring back ends as the first sale did'
  },

  async 4() {
    // The ways of paying compared here hand no change back.
    const tenders = ['dollars, exact', 'riel', 'dollars and riel', 'bank and cash']
    for (const tender of tenders) {
      const extra = tender === 'riel' ? DELIVERY : { discount_usd: 0.1 }
      await same(`road 4, ${tender}: paid at once against not paid, then paid`, () => sellPaid(BASKET, { customer: 701, extra, tender }), async () => {
        const id = await sellNotPaid(BASKET, { customer: 701, extra })
        const t = TENDERS[tender](Number(shop.saleRow(id).total_usd))
        ok('pay later', await shop.settle(id, t.payment, t.change))
      })
    }
    return `paid at once and paid later agree, debt zero (${tenders.length} ways of paying)`
  },

  async 5() {
    const without = (product) => BASKET.filter((item) => item.product !== product)
    const changed = (product, more) => BASKET.map((item) => (item.product === product ? { ...item, ...more } : item))
    const EDITS = {
      'raise a quantity': [{ items: changed(103, { quantity: 12 }) }, (id) => shop.amend(id, { kind: 'line_quantity_increased', sale_item_id: lineOf(id, 103).id, quantity: 4 })],
      'lower a quantity': [{ items: changed(103, { quantity: 4 }) }, (id) => shop.amend(id, { kind: 'line_quantity_decreased', sale_item_id: lineOf(id, 103).id, quantity: 4 })],
      'remove a line': [{ items: without(103) }, (id) => shop.amend(id, { kind: 'line_removed', sale_item_id: lineOf(id, 103).id })],
      'replace a line': [{ items: [...without(101), { product: 102, quantity: 5 }] }, (id) => shop.replaceLine(id, lineOf(id, 101).id, { product: 102, quantity: 5 })],
      'change a price': [{ items: changed(101, { price: 11.11 }) }, (id) => shop.amend(id, { kind: 'line_updated', sale_item_id: lineOf(id, 101).id, selling_price_input_usd: 11.11 })],
      'give a line discount': [{ items: changed(101, { discount: { type: 'fixed', value: 0.33 } }) }, (id) => shop.amend(id, { kind: 'line_updated', sale_item_id: lineOf(id, 101).id, manual_discount_type: 'fixed', manual_discount_value: 0.33 })],
      'add a product': [{ items: [...BASKET, { product: 106, quantity: 3 }] }, (id) => shop.addItems(id, [{ product: 106, quantity: 3 }])],
      'add a delivery': [{ items: BASKET, extra: DELIVERY }, (id) => shop.amend(id, { kind: 'delivery_added', delivery_contact_id: COURIER.id, delivery_fee_usd: 1.5, delivery_actual_cost_usd: 1.25 })],
    }
    // For a Completed sale the goods, totals, revenue and points are compared; the money taken in and the box are not.
    const paidLeaveOut = ['paid', 'drawer', 'money collected']
    for (const [name, [right, edit]] of Object.entries(EDITS)) {
      await same(`road 5, Not Paid, ${name}: edit against cancel and enter again`, () => sellNotPaidAgain(right), async () => { const id = await sellNotPaid(BASKET, { customer: 701 }); ok(name, await edit(id)) })
      await same(`road 5, Completed, ${name}: edit against cancel and enter again`, async () => {
        ok('cancel', await shop.cancel(await sellPaid(BASKET, { customer: 701 })))
        await sellPaid(right.items, { customer: 701, extra: right.extra })
      }, async () => {
        const id = await sellPaid(BASKET, { customer: 701 }), before = Number(shop.saleRow(id).total_usd)
        ok(name, await edit(id))
        const { total_usd: total, sale_status: status } = shop.saleRow(id), raised = Number(total) > before
        assert.equal(status, raised ? 'awaiting_payment' : 'completed', `${name}: a paid sale that is raised is not paid for the rest`)
        if (raised) ok('pay the rest', await shop.settle(id, [before, money(total - before)].map((usd) => ({ method: 'Cash', amount_usd: usd }))))
      }, { leaveOut: paidLeaveOut })
    }
    async function sellNotPaidAgain(right) {
      ok('cancel', await shop.cancel(await sellNotPaid(BASKET, { customer: 701 })))
      await sellNotPaid(right.items, { customer: 701, extra: right.extra })
    }
    return `editing equals cancel and enter again for ${Object.keys(EDITS).length} kinds of change (Not Paid: everything; Completed: stock, totals, revenue, points)`
  },

  async 6() {
    const items = [{ product: 101, quantity: 3, price: 3.333 }, { product: 105, quantity: 3 }, { product: 106, quantity: 5 }]
    const PARTS = [[3], [1, 1, 1], [2, 1], [1, 2]]
    const SHOPS = {
      'paid in dollars, sale discount': [() => sellPaid(items, { customer: 701, extra: { discount_usd: 0.1 } }), {}],
      'delivery, paid in riel, refunded in dollars': [() => sellPaid(items, { customer: 701, extra: { ...DELIVERY, discount_usd: 1 }, tender: 'riel' }), {}],
      'Not Paid': [() => sellNotPaid(items, { customer: 701, extra: { discount_usd: 0.1 } }), {}],
    }
    for (const [name, [sell, options]] of Object.entries(SHOPS)) {
      for (const action of ['restock', 'damaged']) {
        const inParts = (parts) => async () => {
          const id = await sell()
          for (const quantity of parts) ok(`return ${quantity}`, await shop.returnItems(id, [{ item: lineOf(id, 101).id, quantity, action }, { item: lineOf(id, 105).id, quantity, action }], options))
        }
        const whole = await way(inParts(PARTS[0]))
        for (const parts of PARTS.slice(1)) compare(`road 6, ${name}, ${action}: return 3 at once against ${parts.join(' then ')}`, whole, await way(inParts(parts)))
      }
    }
    return 'a return in one or in many parts gives the same refund to the cent and the same stock'
  },

  async 7() {
    const items = [{ product: 101, quantity: 2 }, { product: 102, quantity: 1 }]
    for (const [name, next] of [['a dearer product', { product: 105, quantity: 1 }], ['a cheaper product', { product: 104, quantity: 3 }], ['the same product', { product: 101, quantity: 1 }]]) {
      const back = async (extra) => {
        const id = await sellPaid(items, { customer: 701 })
        ok('return', await shop.returnItems(id, [{ item: lineOf(id, 101).id, quantity: 1 }], extra))
      }
      // The exchange pays only the difference; return and sell pays the refund out and takes the full price in. The box ends the same, the payment rows do not.
      await same(`road 7, ${name}: return and sell against replace`, async () => { await back(); await sellPaid([next], { customer: 701 }) }, () => back({ replacements: [next] }), { leaveOut: ['paid'] })
    }
    return 'an exchange ends as a return followed by a sale: same stock, only the price difference moves'
  },

  async 8() {
    const moves = {
      'inventory page, oldest dates first': async (from, to) => { for (const [product, quantity] of [[101, 35], [103, 12]]) ok('transfer', await shop.transfer({ product, from, to, quantity })) },
      'branches page, one received date': async (from, to) => { ok('transfer', await shop.transfer({ product: 102, from, to, quantity: 9, batch: 1021, road: 'branches' })) },
      'several products at once': async (from, to) => { ok('bulk transfer', await shop.transferBulk({ from, to, items: [{ product: 101, quantity: 35 }, { product: 104, quantity: 17 }, { product: 106, quantity: 80 }] })) },
    }
    for (const [name, move] of Object.entries(moves)) await same(`road 8, ${name}: nothing against there and back`, async () => {}, async () => { await move(SHOP, STORE); await move(STORE, SHOP) })
    return 'moving there and back leaves both branches and every received date as before'
  },

  async 9() {
    const add = (quantity) => shop.adjust({ productId: 103, branchId: SHOP, type: 'add', quantity, receivedDate: '2026-07-01', unitCostUsd: 1.4, supplierName: 'Supplier One', paymentStatus: 'paid' })
    const set = (quantity) => async () => ok('set', await shop.setLot(103, SHOP, 1031, quantity))
    await same('road 9: set a received date to 8 against add 3 to its 5', set(8), async () => ok('add', await add(3)))
    await same('road 9: set a received date to 2 against remove 3 from its 5', set(2), async () => ok('remove', await shop.adjust({ productId: 103, branchId: SHOP, type: 'remove', quantity: 3, batchId: 1031 })))
    for (const counted of [8, 2]) {
      await same(`road 9: set to ${counted} against count ${counted} and approve`, set(counted), async () => {
        const lots = [[1031, counted, 5], [1032, 5, 5], [1033, 30, 30]].map(([batchId, now, seen]) => ({ batchId, scope: 'lot', counted: now, seen }))
        const sent = ok('count', await shop.count(SHOP, [{ productId: 103, countedQuantity: 35 + counted, seenQuantity: 40, lots, note: 'Shelf count' }]))
        ok('approve', await shop.approveCount(sent.json.item.id, [103]))
      }, { conditions: { switches: ['ic_simple', 'ic_fix_stock', 'ic_wired', 'ic_lot_counts'] } })
    }
    return 'set, add, remove and an approved count give the same stock on the same received date'
  },
}

// ---------------------------------------------------------------- road 10: one by one or in bulk
const stateOnly = async (task) => way(async () => { await task(); shop.after = records() })
/** `same`, and the records themselves (rows without their stamps) as well as the figures. */
async function compareRecords(label, first, second) {
  const a = await stateOnly(first), recordsA = shop.after
  const b = await stateOnly(second), recordsB = shop.after
  compare(label, { ...a, ...recordsA }, { ...b, ...recordsB })
}
const threeSales = async () => {
  await sellPaid(BASKET, { customer: 701, extra: DELIVERY })
  await sellPaid([{ product: 101, quantity: 2 }, { product: 102, quantity: 5 }], { tender: 'riel' })
  await sellPaid([{ product: 103, quantity: 4 }, { product: 106, quantity: 9 }], { customer: 702, extra: { discount_usd: 0.1 } })
}
const threeReturns = async () => {
  await threeSales()
  for (const [id, product] of [[1, 101], [2, 102], [3, 103]]) ok('return', await shop.returnItems(id, [{ item: lineOf(id, product).id, quantity: 1 }]))
}
const bulkDeleteCustomers = async (ids) => {
  ok('bulk delete', await shop.call('POST', '/api/customers/bulk-delete-jobs', { ids, reason: 'Entered twice' }))
  await shop.drain()
  for (const id of ids) assert.ok(!shop.world.row('SELECT 1 AS x FROM customers WHERE id=?', id), `bulk delete left customer ${id}`)
}

// ---------------------------------------------------------------- the roads that are left
async function road10() {
  const failures = []
  const sameRecords = (...args) => compareRecords(...args).catch((error) => failures.push(error.message))
  await sameRecords('road 10, cancel: one by one against all at once', async () => { await threeSales(); for (const id of [1, 2, 3]) ok('cancel', await shop.cancel(id)) },
    async () => { await threeSales(); ok('bulk cancel', await shop.bulkStatus([1, 2, 3], 'cancelled')) })
  await sameRecords('road 10, bring back: one by one against all at once', async () => { await threeSales(); ok('cancel', await shop.bulkStatus([1, 2, 3], 'cancelled')); for (const id of [1, 2, 3]) ok('bring back', await shop.bringBack(id)) },
    async () => { await threeSales(); ok('cancel', await shop.bulkStatus([1, 2, 3], 'cancelled')); ok('bulk bring back', await shop.bulkStatus([1, 2, 3], 'completed')) })
  const moving = [{ product: 101, quantity: 35 }, { product: 103, quantity: 12 }, { product: 106, quantity: 80 }]
  await sameRecords('road 10, transfer: one by one against all at once', async () => { for (const m of moving) ok('transfer', await shop.transfer({ ...m, from: SHOP, to: STORE })) },
    async () => ok('bulk transfer', await shop.transferBulk({ from: SHOP, to: STORE, items: moving })))
  await sameRecords('road 10, cancel returns: one by one against together', async () => { await threeReturns(); for (const id of [1, 2, 3]) ok('cancel return', await shop.returnStatus(id, 'completed', 'cancelled')) },
    async () => { await threeReturns(); ok('cancel returns', await shop.returnStatus([1, 2, 3], 'completed', 'cancelled')) })
  const fourSales = async () => { await threeSales(); await sellPaid([{ product: 102, quantity: 2 }], { customer: 701 }) }
  const toSecond = { kind: 'customer', source_id: 701, target_id: 702 }, toBank = { kind: 'payment_method', source: 'Cash', target: 'ABA' }
  await sameRecords('road 10, sale customer: one by one against together', async () => { await fourSales(); for (const id of [1, 4]) ok('customer', await bulkUpdate([id], toSecond)) },
    async () => { await fourSales(); ok('customer, bulk', await bulkUpdate([1, 4], toSecond)) })
  await sameRecords('road 10, payment method: one by one against together', async () => { await threeSales(); for (const id of [1, 2, 3]) ok('method', await bulkUpdate([id], toBank)) },
    async () => { await threeSales(); ok('method, bulk', await bulkUpdate([1, 2, 3], toBank)) })
  await sameRecords('road 10, customers: deleted one by one against in bulk', async () => { for (const id of [701, 702]) ok('delete', await shop.call('DELETE', `/api/customers/${id}`)) },
    async () => bulkDeleteCustomers([701, 702]))
  assert.equal(failures.length, 0, failures.join('\n'))
  return 'cancel, bring back, transfer, return status, sale customer, payment method and customer delete agree'
}

async function road13() {
  const history = async () => {
    await makeDoubles()
    await sellPaid([{ product: 101, quantity: 4 }, { product: 102, quantity: 20 }], { customer: 701 })
    ok('return', await shop.returnItems(1, [{ item: lineOf(1, 102).id, quantity: 3 }]))
  }
  const before = await way(async () => { await history(); shop.after = records() }), recordsBefore = shop.after
  const after = await way(async () => {
    await history()
    ok('merge', await shop.call('POST', '/api/products/possible-duplicates/merge', { keepId: 101, mergeId: 102, stock: 'merge' }))
    ok('undo the merge', await shop.step(shop.lastHistory().id, 'undo'))
    shop.after = records()
  })
  compare('road 13: two products with sales and a return, never merged against merged and taken back', { ...before, ...recordsBefore }, { ...after, ...shop.after })
  return 'merge then Undo leaves both products, their stock and their history as before'
}

// The same three sales as each page tells them.
async function road15() {
  return shop.world.run(async () => {
    shop.configure({})
    shop.resetKeys()
    shop.shiftId = ok('open the shift', await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 100, opening_float_khr: 400000 }, { as: 'clerk' })).json.shift.id
    await threeSales()
    await sellNotPaid([{ product: 105, quantity: 2, price: 3.333 }], { customer: 701, extra: DELIVERY })
    ok('return', await shop.returnItems(1, [{ item: lineOf(1, 101).id, quantity: 1 }]))
    const day = today(), range = `startDate=${day}&endDate=${day}`
    const stored = shop.world.rows('SELECT * FROM sales ORDER BY id')
    const list = await get('/api/sales?limit=20')
    const exported = (await get(`/api/sales/export?${range}`))
    const dayReport = await get(`/api/sales/day-report?date=${day}`)
    const customer = await get(`/api/sales/customer-report?customerId=701&${range}`)
    for (const sale of stored) {
      const receipt = sale.receipt_number, at = (what) => `road 15, sale ${receipt}, ${what}`
      const shown = [['sale list', list.find((row) => row.id === sale.id)], ['sale detail', (await get(`/api/sales?id=${sale.id}&limit=2`))[0]],
        ['receipt', (await get(`/api/sales/create-receipt?client_request_id=${sale.client_request_id}`)).response.sale], ...(sale.customer_id === 701 ? [['customer page', customer.sales.find((row) => row.receipt_number === receipt)]] : [])]
      for (const [where, row] of shown) {
        assert.ok(row, at(`is missing from the ${where}`))
        assert.equal(money(row.total_usd), money(sale.total_usd), at(`total in the ${where}`))
      }
      const reported = dayReport.sales.find((row) => row.receipt_number === receipt)
      assert.ok(reported, at('is missing from the day report'))
      if (!sale.is_delivery && !shop.world.row('SELECT 1 AS x FROM returns WHERE sale_id=?', sale.id) && sale.sale_status === 'completed') assert.equal(money(reported.revenue_usd), money(sale.total_usd), at('revenue in the day report'))
      const lines = exported.sales.slice(exported.sales.findIndex((row) => row.receipt_number === receipt))
      const head = lines[0]
      for (const field of ['discount_usd', 'delivery_fee_usd', 'amount_paid_usd', 'amount_paid_khr']) assert.equal(money(head[field]), money(sale[field]), at(`${field} in the export file`))
      const end = lines.findIndex((row, i) => i > 0 && row.receipt_number)
      const own = end < 0 ? lines : lines.slice(0, end)
      // The file carries unit prices, so their sum is held to the cent.
      assert.equal(Math.round(own.reduce((sum, row) => sum + row.unit_price_usd * row.quantity, 0) * 100), Math.round(sale.subtotal_usd * 100), at('goods in the export file'))
    }
    const revenue = money((await get('/api/sales/stats')).revenue_usd)
    assert.equal(money(dayReport.sales.reduce((sum, row) => sum + row.revenue_usd, 0)), revenue, 'road 15: the sales listed in the day report against the Sales page')
    assert.equal(money(exported.summary.net_revenue_usd), revenue, 'road 15: revenue in the export file against the Sales page')
    assert.equal(money(dayReport.totals.revenue_usd), revenue, 'road 15: revenue in the day report against the Sales page')
    return `${stored.length} sales show the same total in the list, detail, receipt, day report and customer page, and the same figures in the export file`
  })
}

async function road18() {
  const closed = async (hoursLater) => shop.world.run(async () => {
    shop.configure({})
    shop.resetKeys()
    shop.shiftId = ok('open the shift', await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 100, opening_float_khr: 400000 }, { as: 'clerk' })).json.shift.id
    await threeSales()
    ok('return', await shop.returnItems(1, [{ item: lineOf(1, 101).id, quantity: 1 }]))
    ok('expense', await shop.expense({ amount_usd: 2.5 }))
    const seen = new Date(Date.now() + 5000).toISOString()
    shop.world.clockMs = 5000 + hoursLater * 3600e3
    ok('close the shift', await shop.call('POST', `/api/shifts/${shop.shiftId}/close`, { expected_revision: 0, closing_counted_usd: 150, closing_counted_khr: 500000, ...(hoursLater ? { closed_at: seen, reason: 'Closed the next morning' } : {}) }))
    const { shift } = await get(`/api/shifts/${shop.shiftId}/history`)
    return { 'drawer expected': pick(shift.reconciliation.expected, ['usd', 'khr']), 'counted against expected': pick(shift.reconciliation.difference || {}, ['usd', 'khr']), day: { business_date: shift.business_date } }
  })
  const early = await closed(0)
  assert.ok(Object.keys(early['drawer expected']).length, 'road 18: the closed shift shows its drawer')
  compare('road 18: closed the same evening against closed the next morning', early, await closed(14))
  return 'a shift closed late has the same day and the same cash as one closed at once'
}

// The pages of the random walks (harness/exact-walk.cjs), read with every read switch off and then on. An empty next_cursor is the faster list read saying there is no
// further page, so it is left out of the comparison.
const PAGES = ['/api/sales?limit=20', '/api/sales/stats', '/api/dashboard', '/api/dashboard/startup', '/api/reports/overview', '/api/products/search?page=1&pageSize=20', '/api/inventory/products/search?page=1&pageSize=20', '/api/inventory/stats',
  '/api/returns', '/api/branches/summary', '/api/branches/1/stock', '/api/products/stock-ledger?page=1&pageSize=20', '/api/shifts/1/history', '/api/batches?productId=103&branchId=1', '/api/customers?limit=20', '/api/sales/export']
async function road20() {
  return shop.world.run(async () => {
    shop.configure({})
    shop.resetKeys()
    shop.shiftId = ok('open the shift', await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 100, opening_float_khr: 400000 }, { as: 'clerk' })).json.shift.id
    await threeReturns()
    ok('transfer', await shop.transfer({ product: 101, from: SHOP, to: STORE, quantity: 35 }))
    ok('expense', await shop.expense({ amount_khr: 12500 }))
    shop.world.clockMs = 5000
    const read = async (switches) => {
      shop.world.setSwitches(switches)
      shop.world.fresh()
      const seen = {}
      for (const url of PAGES) seen[url] = JSON.stringify((await get(url)), (key, value) => (key === 'next_cursor' && value === null ? undefined : /^(generated_?at|cached_?at|as_?of|stock_as_of|server_time|now|evaluated_at)$/i.test(key) ? 0 : value))
      return seen
    }
    const off = await read([]), on = await read(SWITCHES)
    for (const url of PAGES) {
      let i = 0
      while (off[url][i] === on[url][i] && i < off[url].length) i += 1
      assert.equal(on[url], off[url], `road 20, ${url}: switches off ...${off[url].slice(Math.max(0, i - 80), i + 80)} against on ...${on[url].slice(Math.max(0, i - 80), i + 80)}`)
    }
    return `${PAGES.length} pages give the same answer with all ${SWITCHES.length} read switches off and on`
  })
}
// ---------------------------------------------------------------- roads 11 and 12: files
/** A file sent the way its window sends it (harness/exact-files.cjs), and imported to the end. */
async function loaded(label, answer) {
  const done = ok(label, await answer)
  assert.ok(String(done.json.job.status).startsWith('completed'), `${label}: the import ends ${done.json.job.status}: ${done.json.job.last_error || ''}`)
}
const contactFile = (rows) => loaded('customer file', shop.file({ type: 'customers', policy: {}, csv: rows }))
const csv = (header, ...rows) => [header, ...rows].map((row) => row.join(',')).join('\n')
/** A membership number is drawn at random for a new customer, so only its presence is compared. Contact options are not compared here. */
function withoutDrawnNumbers(all) {
  return { ...all, customers: Object.fromEntries(Object.entries(all.customers).filter(([key]) => !key.endsWith(' address')).map(([key, value]) => [key, key.endsWith('membership_number') && value ? 'given' : value])) }
}
const fileAgainstHand = async (label, byHand, byFile, leaveOut = []) => {
  const a = await stateOnly(byHand), recordsA = withoutDrawnNumbers(shop.after)
  const b = await stateOnly(byFile), recordsB = withoutDrawnNumbers(shop.after)
  compare(label, { ...a, ...recordsA }, { ...b, ...recordsB }, leaveOut)
}
const PERSON = { name: 'Dara Sok', phone: '098765432', email: 'dara@example.test', gender: 'female', address: 'Street 12', notes: 'Likes mint' }
const PRODUCT = { name: 'Aloe Gel', sku: 'AL-1', barcode: '8859999000017', category: 'Skin', brand: 'Plain', unit: 'pcs', description: 'Cool gel', selling_price_usd: 6.5, selling_price_khr: 26650, wholesale_price_usd: 5.75, wholesale_price_khr: 23575, cost_price_usd: 2.3456, cost_price_khr: 9617, stock_quantity: 14, low_stock_threshold: 3, supplier: 'Supplier One' }

async function road11() {
  const header = Object.keys(PERSON)
  const { createContactOption, serializeContactOptions } = await import('../../frontend/src/components/contacts/contactOptionUtils.ts')
  const typed = { ...PERSON, address: serializeContactOptions([createContactOption({ address: PERSON.address })]) } // as the customer form sends it
  await fileAgainstHand('road 11, customer: typed against imported', async () => ok('typed', await shop.call('POST', '/api/customers', typed)), () => contactFile(csv(header, header.map((name) => PERSON[name]))))
  const columns = [...Object.keys(PRODUCT), 'branch']
  await fileAgainstHand('road 11, product with opening stock: typed against imported', async () => ok('typed', await shop.call('POST', '/api/products', { ...PRODUCT, branch_id: SHOP, client_request_id: shop.key('newproduct') })),
    () => loaded('product file', shop.productFile(columns, [{ ...PRODUCT, branch: 'Shop' }])),
    ['stock per received date', 'product_batches']) // the received-date record itself is not compared here
  // The same refusal: a record without a name is saved neither way.
  for (const [type, path, row] of [['customers', '/api/customers', { name: '', phone: '070111222' }], ['products', '/api/products', { name: '', selling_price_usd: 4 }]]) {
    await way(async () => {
      const count = () => shop.world.row(`SELECT COUNT(*) AS n FROM ${type}`).n, start = count()
      assert.equal((await shop.call('POST', path, row)).status, 400, `road 11: typing a nameless record into ${type} is refused`)
      await (type === 'products' ? shop.productFile(Object.keys(row), [row]) : shop.file({ type, policy: {}, csv: csv(Object.keys(row), Object.values(row)) }))
      assert.equal(count(), start, `road 11: the file saved a nameless record into ${type}`)
    })
  }
  return 'a typed customer and product and the same ones from a complete file give the same records and stock; a nameless record is refused both ways'
}

async function road12() {
  const frontend = '../../frontend/src/'
  const { buildCSV } = await import(`${frontend}utils/csv.ts`)
  const { parseStoredContactOptions } = await import(`${frontend}components/contacts/contactOptionUtils.ts`)
  // Customers that came in by file, so their record is in the form an import writes.
  const setup = () => contactFile(csv(['name', 'phone', 'email', 'gender', 'address', 'notes'],
    [PERSON.name, PERSON.phone, PERSON.email, PERSON.gender, PERSON.address, PERSON.notes], ['"Vanna, the second"', '011222333', '', '', 'Road 7', '"Said ""call first"""']))
  // The columns of the Customers page export (CustomersTab.tsx).
  const exportRows = async () => (await get('/api/customers?limit=50')).filter((c) => [PERSON.phone, '011222333'].includes(String(c.phone).replace(/\s/g, ''))).map((c) => ({
    Name: c.name || '', Membership_Number: c.membership_number || '', Phone: c.phone || '', Email: c.email || '', Gender: c.gender || '',
    Options: parseStoredContactOptions(c.address, { legacyField: 'address' }).map((o) => `[${o.label || 'Option'}] ${[o.name, o.phone, o.email, o.address].filter(Boolean).join(' | ')}`).join(' || '),
    Notes: c.notes || '', Created: c.created_at || '',
  }))
  await way(async () => { await setup(); assert.equal((await exportRows()).length, 2, 'road 12: the export holds the two customers') })
  await compareRecords('road 12, customers: left alone against exported and imported unchanged', setup, async () => { await setup(); await contactFile(buildCSV(await exportRows())) })
  return 'the customer export imported unchanged changes nothing'
}

Object.assign(ROADS, { 11: road11, 12: road12, 10: road10, 13: road13, 15: road15, 18: road18, 20: road20 })

// The comparison can fail: one cent or one unit planted behind the second way is reported.
async function control() {
  const plants = [
    ['stock per branch', "CREATE TRIGGER exact_control AFTER INSERT ON inventory_movements WHEN NEW.movement_type='sale' BEGIN UPDATE branch_stock SET quantity=quantity-1 WHERE product_id=NEW.product_id AND branch_id=NEW.branch_id; END"],
    ['drawer', "CREATE TRIGGER exact_control AFTER INSERT ON inventory_movements WHEN NEW.movement_type='sale' BEGIN UPDATE shift_sessions SET opening_float_usd=opening_float_usd+0.01; END"],
  ]
  const sell = () => sellPaid(BASKET, { customer: 701 })
  for (const [part, plant] of plants) {
    const clean = await way(sell), spoiled = await way(async () => { shop.world.exec(plant); await sell() })
    assert.throws(() => compare('control', clean, spoiled), new RegExp(`${part}, .*first way .*second way`), `the planted difference in ${part} must be reported`)
    compare('control without the plant', clean, await way(sell))
  }
  return `${plants.length} planted differences, each reported with both figures`
}

async function main() {
  const wanted = process.argv.slice(2)
  shop = await createExactShop({})
  addFiles(shop, queue)
  let failed = 0
  for (const [road, run] of [...Object.entries(ROADS), ['control', control]]) {
    if (wanted.length && !wanted.includes(road)) continue
    const name = road === 'control' ? 'control' : `road ${road}`
    try { console.log(`PASS ${name}: ${await run()}`) } catch (error) { failed += 1; console.log(`FAIL ${name}: ${error.message}`) }
  }
  shop.world.dispose()
  if (failed) process.exitCode = 1
}
main().catch((error) => { console.error(error); process.exitCode = 1 })
