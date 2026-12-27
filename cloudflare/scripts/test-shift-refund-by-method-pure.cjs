'use strict'
// A refund leaves the drawer only with the part that was paid in cash (returns.refund_payments, migration 0345): a part by bank never does. And when the sale is
// cancelled later, its money goes back the way it came in: what a bank refund had paid back above the sale's own bank money comes off the cash handed back.
// Whole Worker, full schema (harness/exact-shop.cjs): real sales, returns and cancels, then the shift's own report. Every figure below was worked out by hand first.
// Run: node scripts/test-shift-refund-by-method-pure.cjs
const { createExactShop, SHOP, assert } = require('./harness/exact-shop.cjs')

let passed = 0
const pass = (name) => { passed += 1; console.log(`PASS ${name}`) }
const SERUM = 101 // 12.50 each: every sale here is two of them, 25.00
const DAY = '2026-12-10'
const cash = (usd, khr = 0) => ({ method: 'Cash', amount_usd: usd, amount_khr: khr })
const aba = (usd, khr = 0) => ({ method: 'ABA', amount_usd: usd, amount_khr: khr })

// [how the sale was paid, units back, how the refund was paid, the drawer while the sale stands, the drawer after its cancel], dollars and riel, opening left out.
const ROWS = [
  [[cash(25)], 1, undefined, [12.5, 0], [0, 0]], // a page from before: all of it in cash
  [[cash(25)], 1, [cash(12.5)], [12.5, 0], [0, 0]],
  [[cash(25)], 1, [aba(12.5)], [25, 0], [12.5, 0]], // the cancel hands back the other 12.50
  [[cash(25)], 1, [aba(10), cash(0, 10200)], [25, -10200], [12.5, -10200]], // 2.50 = 10,250 riel, paid as 10,200
  [[cash(25)], 1, [cash(0, 51200)], [25, -51200], [12.5, -51200]],
  [[cash(25)], 2, [aba(25)], [25, 0], [25, 0]], // nothing left to hand back
  [[aba(25)], 1, [aba(12.5)], [0, 0], [0, 0]],
  [[aba(25)], 1, [cash(12.5)], [-12.5, 0], [-12.5, 0]],
  [[aba(0, 102500)], 1, [aba(0, 51250)], [0, 0], [0, 0]],
  [[cash(10), aba(15)], 1, [aba(10), cash(2.5)], [7.5, 0], [0, 0]], // 7.50 cash and 5.00 by bank go back
  [[cash(10), aba(15)], 2, [aba(25)], [10, 0], [10, 0]],
  [[cash(10), aba(15)], 2, [aba(20), cash(5)], [5, 0], [5, 0]],
  [[cash(0, 41000), aba(15)], 1, [aba(12.5)], [0, 41000], [0, 0]], // the bank paid less than it had received
]
// The same at the shop's own two rates, 4,080 and 4,000 for change, with the change given in riel as a sixth field: 20,000 riel are 5.00.
const ROWS_WITH_CHANGE = [
  [[cash(30)], 1, undefined, [17.5, -20000], [5, -20000], [0, 20000]],
  [[cash(30)], 2, undefined, [5, -20000], [5, -20000], [0, 20000]],
  [[cash(30)], 1, [aba(12.5)], [30, -20000], [17.5, -20000], [0, 20000]],
  [[cash(100)], 1, [cash(12.5)], [87.5, -300000], [75, -300000], [0, 300000]],
  [[cash(0, 120000)], 1, [cash(0, 51000)], [0, 51400], [0, 400], [0, 17600]], // 29.41 less 4.40 is 25.01: the cancel hands back 51,000 riel
  [[cash(25)], 1, [aba(10), cash(0, 10200)], [25, -10200], [12.5, -10200]], // 2.50 = 10,200 riel
  [[cash(30)], 0, undefined, [30, -20000], [5, -20000], [0, 20000]], // no return: the cancel hands back 25.00, the change stays given
  [[cash(30)], 0, undefined, [25, 0], [0, 0], [5, 0]],
]

async function drawerFollows(rates, rows) {
  const shop = await createExactShop({ ...rates, loyalty: false })
  const { world } = shop
  const ok = (answer, what) => { assert.ok(answer.status < 300, `${what}: ${answer.status} ${answer.text.slice(0, 300)}`); return answer.json }
  const drawer = async (id) => {
    world.fresh()
    const { reconciliation } = ok(await shop.call('GET', `/api/shifts/${id}/history`), 'the shift').shift
    return [Math.round((reconciliation.expected.usd - 100) * 100) / 100, reconciliation.expected.khr]
  }
  const name = ([paid, units, refund, , , change], at) => {
    const say = (parts) => parts.map((part) => `${part.method} ${part.amount_khr ? `${part.amount_khr} riel` : part.amount_usd}`).join(' + ')
    return `paid ${say(paid)}${change ? `, change ${change[0]} and ${change[1]} riel` : ''}, ${units} back ${refund ? `by ${say(refund)}` : 'without a method'}, ${at}`
  }

  const wrong = []
  for (const row of rows) await world.run(async () => {
    const [paid, units, refund, standing, cancelled, change] = row
    world.raw.prepare(`INSERT INTO shift_sessions(shift_code,user_id,user_name,branch_id,branch_name,business_date,opened_at,closed_at,opening_float_usd,opening_float_khr,opening_float_usd_registered,opening_float_khr_registered,scope_mode)
      VALUES('S-1',?,'clerk',?,'Shop',?,?,?,100,0,1,1,'shop_wide')`).run(world.users.clerk, SHOP, DAY, `${DAY}T01:00:00.000Z`, `${DAY}T10:00:00.000Z`)
    const shift = world.row("SELECT id FROM shift_sessions WHERE shift_code='S-1'").id
    const extra = change ? { change_usd: change[0], change_khr: change[1], change_is_actual: true } : {}
    ok(await shop.sell({ items: [{ product: SERUM, quantity: 2 }], payment: paid, extra }), 'sell')
    if (units) ok(await shop.returnItems(1,[{ item: shop.saleItems(1)[0].id, quantity: units }], refund ? { refund_payments: refund } : {}), 'return')
    world.exec(`UPDATE sales SET created_at='${DAY} 02:00:00'; UPDATE returns SET created_at='${DAY} 03:00:00'`)
    const before = await drawer(shift)
    if (JSON.stringify(before) !== JSON.stringify(standing)) wrong.push(`${name(row, 'the sale stands')}: ${before}, right ${standing}`)
    const report = ok(await shop.call('GET', `/api/returns/report?startDate=${DAY}&endDate=${DAY}`), 'returns report').totals
    const inCash = refund ? [refund.reduce((sum, part) => sum + (part.method === 'Cash' ? part.amount_usd : 0), 0), refund.reduce((sum, part) => sum + (part.method === 'Cash' ? part.amount_khr : 0), 0)] : [units * 12.5, 0]
    const told = [report.refund_usd, report.cash_refund_usd, report.cash_refund_khr], right = [units * 12.5, ...inCash]
    if (JSON.stringify(told) !== JSON.stringify(right)) wrong.push(`${name(row, 'Returns report (value, cash dollars, cash riel)')}: ${told}, right ${right}`)
    ok(await shop.cancel(1), 'cancel')
    const after = await drawer(shift)
    if (JSON.stringify(after) !== JSON.stringify(cancelled)) wrong.push(`${name(row, 'then the sale is cancelled')}: ${after}, right ${cancelled}`)
    ok(await shop.bringBack(1), 'bring back')
    assert.deepEqual(await drawer(shift), before, `${name(row, 'brought back')}: as it was`)
  })
  world.dispose()
  assert.deepEqual(wrong, [], 'the expected drawer, dollars and riel')
  pass(`${rows.length} ways to pay and to pay back at ${rates.rate} and ${rates.changeRate}: the drawer follows the cash while the sale stands, after its cancel, and once it is brought back`)
}

;(async () => {
  await drawerFollows({ rate: 4100, changeRate: 4000 }, ROWS)
  await drawerFollows({ rate: 4080, changeRate: 4000 }, ROWS_WITH_CHANGE)
  console.log(`${passed} checks passed`)
})().catch((error) => { console.error(error); process.exit(1) })
