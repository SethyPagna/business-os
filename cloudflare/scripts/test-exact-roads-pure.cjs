'use strict'
// The same task done in two ways ends in the same figures. Each way runs on the same shop (harness/exact-shop.cjs: the real routes), its picture is taken, and the two
// pictures are compared to the cent and to the unit: stock per branch and per received date, damaged shelf, product totals, the live sales (total, paid, change), debt,
// revenue on the Sales page, in Reports and in the day report, points, and the drawer of the open shift. Synthetic data only.
//
//   node scripts/test-exact-roads-pure.cjs          every road and the control
//   node scripts/test-exact-roads-pure.cjs 6 8      only roads 6 and 8
//
// What may differ by design and is therefore never compared: receipt numbers, row ids, times, history and movement rows, and cancelled sales kept on record.
// Branch figure against the sum of its received dates is held for every step of the random walks (`recount` in harness/exact-walk.cjs, test-exact-walks-pure.cjs).
const assert = require('node:assert/strict')
const { createExactShop, SHOP, STORE, COURIER } = require('./harness/exact-shop.cjs')

const today = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10)
const money = (value) => Math.round(Number(value || 0) * 1e4) / 1e4
const PAGE_FIGURES = ['gross_sales_usd', 'discount_usd', 'item_discount_usd', 'delivery_usd', 'refund_usd', 'revenue_usd', 'pending_revenue_usd', 'not_paid_owed_usd', 'collected_total_usd', 'cost_usd', 'profit_usd']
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
  out.Reports = pick((await get(`/api/reports/overview?${range}`)).sales.totals, PAGE_FIGURES)
  out['Day report'] = pick((await get(`/api/sales/day-report?date=${day}`)).totals, PAGE_FIGURES)
  out.points = Object.fromEntries((await get('/api/customers?limit=20')).map((c) => [c.name, `${money(c.points_balance)} (earned ${money(c.points_earned)}, redeemed ${money(c.points_redeemed)})`]))
  world.clockMs = 5000 // an open shift counts up to the last whole second
  const history = await get(`/api/shifts/${shop.shiftId}/history`)
  world.clockMs = 0
  out.drawer = pick(history.shift.reconciliation.expected, ['usd', 'khr'])
  return out
}

/** A fresh shop with a shift opened by the clerk; `task` is one way of doing the job. Everything is taken back afterwards. */
async function way(task, conditions = {}) {
  return shop.world.run(async () => {
    shop.configure(conditions)
    shop.resetKeys()
    shop.as = 'admin'
    const opened = ok('open the shift', await shop.call('POST', '/api/shifts/open', { branch_id: SHOP, opening_float_usd: 100, opening_float_khr: 400000 }, { as: 'clerk' }))
    shop.shiftId = opened.json.shift.id
    await task()
    return picture()
  })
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
const ROADS = {
  async 1() {
    for (const [name, { run, conditions }] of Object.entries(SALES)) {
      await same(`road 1, ${name}: no sale against sale then cancel`, async () => {}, async () => { ok('cancel', await shop.cancel(await run())) }, { conditions })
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
    // Payments that leave no change to hand back: the pay-later window takes payment rows only.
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
    // A paid sale keeps the money first taken, so for a Completed sale the goods are compared and not the payment or the box.
    const PAYMENT = ['paid', 'drawer']
    const paidLeaveOut = [...PAYMENT, 'Sales page', 'Reports', 'Day report']
    for (const [name, [right, edit]] of Object.entries(EDITS)) {
      await same(`road 5, Not Paid, ${name}: edit against cancel and enter again`, () => sellNotPaidAgain(right), async () => { const id = await sellNotPaid(BASKET, { customer: 701 }); ok(name, await edit(id)) })
      await same(`road 5, Completed, ${name}: edit against cancel and enter again`, async () => {
        ok('cancel', await shop.cancel(await sellPaid(BASKET, { customer: 701 })))
        await sellPaid(right.items, { customer: 701, extra: right.extra })
      }, async () => { const id = await sellPaid(BASKET, { customer: 701 }); ok(name, await edit(id)) }, { leaveOut: paidLeaveOut })
    }
    async function sellNotPaidAgain(right) {
      ok('cancel', await shop.cancel(await sellNotPaid(BASKET, { customer: 701 })))
      await sellNotPaid(right.items, { customer: 701, extra: right.extra })
    }
    return `editing equals cancel and enter again for ${Object.keys(EDITS).length} kinds of change (Not Paid: everything; Completed: stock, totals, points)`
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
