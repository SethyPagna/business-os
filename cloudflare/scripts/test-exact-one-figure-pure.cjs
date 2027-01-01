'use strict'
// One made-up shop, one diary, and every page's figures against books that were kept from the diary alone (harness/exact-books.cjs: the acts, the owner's rules beside each figure,
// and what the rules leave open). Synthetic data only.
//
//   node scripts/test-exact-one-figure-pure.cjs                 everything
//   node scripts/test-exact-one-figure-pure.cjs --part=pages    one part: acts, pages, receipts, messages, later, controls, back
//   node scripts/test-exact-one-figure-pure.cjs --all           also prints the figures that are counted another way
//
//   acts      after every act: units per product, branch and received date, and every price, discount, total and refund the shop stored for a sale
//   pages     at the end: each day, two days across midnight, the months, all time, each shift, each cashier (the table PLACES: add a line to add a place)
//   receipts  the totals the page prints for each sale
//   messages  what the shop's Telegram bot answers for each day and each shift
//   later     a paid sale that is raised, lowered or paid too much afterwards: what is owed, what the shop holds too much, and what came into the drawer and the bank
//   controls  a wrong total, a sale counted in two days and a missing refund are each reported
//   back      an act and its opposite leave every figure of every page as it was
//
// A difference is printed with the address, the field, the shop's figure, the books' figure and the acts it is made of, and and fails the test. A figure that follows another way of
// counting (READINGS) or the other answer to a question that is still open (OPEN) is accepted: take the reading out when the shop no longer counts so.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { createExactShop, SHOP } = require('./harness/exact-shop.cjs')
const { ACTS, OPEN, READINGS, beginBooks, perform, openBooks, PLACE } = require('./harness/exact-books.cjs')

const given = Object.fromEntries(process.argv.slice(2).map((arg) => arg.replace(/^--/, '').split('=')).map(([name, value]) => [name, value ?? true]))
const END = '2027-01-02 23:00'

// ---------------------------------------------------------------- books by other readings, to name a difference
const OTHERS = [...OPEN.flatMap((q) => q.choices.filter((c) => c !== q.taken).map((c) => ({ id: q.id, set: { [q.id]: c }, open: true }))), ...READINGS.map(({ id }) => ({ id, set: { [id]: true } }))]
/** The books of these acts by any reading; `right`: the plain books, where they are at hand. Each set is kept, and so are its figures. */
function library(acts, right = null) {
  const kept = new Map(right ? [['', right]] : [])
  const get = (list) => {
    const key = list.map((o) => o.id).join('+')
    if (!kept.has(key)) {
      const own = openBooks(Object.assign({}, ...list.map((o) => o.set))), { figures } = own, seen = new Map()
      for (const a of acts) own.write(a)
      own.figures = (w = {}) => { const k = JSON.stringify(w); if (!seen.has(k)) seen.set(k, figures(w)); return seen.get(k) }
      kept.set(key, own)
    }
    return kept.get(key)
  }
  return { right: get([]), get }
}
/** The fewest other readings that together give the shop's figure. `figure(list)`: our figure when the books follow these readings. */
function causesOf(theirs, figure) {
  const plain = figure([]), lead = OTHERS.filter((o) => figure([o]) !== plain)
  for (const o of lead) if (figure([o]) === theirs) return [o]
  for (const a of lead) for (const b of OTHERS) if (b !== a && figure([a, b]) === theirs) return [a, b] // b may show only once a is taken
  return lead.length > 2 && figure(lead) === theirs ? lead : null
}
const difference = (where, field, how, theirs, ours, made, cause) => ({ where, field, theirs: how.show(theirs), ours: how.show(ours), made, cause: cause?.map((c) => c.id) ?? null })

// ---------------------------------------------------------------- how a figure is compared
const cent = (u4) => Math.floor((u4 + 50) / 100) // the nearest cent, half up
const KIND = {
  cents: { theirs: (v) => Math.round(Number(v ?? 0) * 100), ours: cent, show: (v) => (v / 100).toFixed(2) },
  exact: { theirs: (v) => Math.round(Number(v ?? 0) * 1e4), ours: (v) => Math.round(v), show: (v) => (v / 1e4).toFixed(4) },
  count: { theirs: (v) => Number(v ?? 0), ours: (v) => v, show: String },
  riel: { theirs: (v) => Math.round(Number(v ?? 0) * 100) / 100, ours: (v) => Math.round(v * 100) / 100, show: (v) => `${v} riel` },
  points: { theirs: (v) => Math.round(Number(v ?? 0) * 100), ours: (v) => Math.round(v * 100), show: (v) => (v / 100).toFixed(2) },
}

// ---------------------------------------------------------------- the places: where a figure stands, and which of ours it is
const range = (w) => `startDate=${w.from}&endDate=${w.to}${w.branch ? `&branchId=${PLACE[w.branch]}` : ''}${w.id ? `&userId=${w.id}` : ''}`
/** The totals every report carries, by the name the answers use: [field, kind, our figure]. */
const TOTALS = [
  ['tx_count', 'count', (f) => f.sales], ['pending_tx_count', 'count', (f) => f.notPaidSales], ['cancelled_tx_count', 'count', (f) => f.cancelled], ['delivery_sale_count', 'count', (f) => f.deliveries],
  ['gross_sales_usd', 'money', (f) => f.goods], ['store_discount_usd', 'money', (f) => f.saleDiscounts], ['membership_discount_usd', 'money', (f) => f.pointsDiscounts], ['discount_usd', 'money', (f) => f.saleDiscounts + f.pointsDiscounts],
  ['item_discount_usd', 'money', (f) => f.itemDiscounts], ['total_discount_usd', 'money', (f) => f.discounts], ['net_sales_usd', 'money', (f) => f.netSales], ['tax_usd', 'money', (f) => f.tax],
  ['delivery_usd', 'money', (f) => f.delivery], ['store_delivery_usd', 'money', (f) => f.shopPaidDelivery], ['delivery_actual_cost_usd', 'money', (f) => f.courier], ['delivery_net_usd', 'money', (f) => f.delivery - f.courier],
  ['refund_usd', 'money', (f) => f.refunds], ['refund_charged_usd', 'money', (f) => f.refundsWithTax], ['revenue_usd', 'money', (f) => f.revenue], ['pending_revenue_usd', 'money', (f) => f.notPaidRevenue], ['revenue_without_not_paid_usd', 'money', (f) => f.revenue - f.notPaidRevenue],
  ['not_paid_owed_usd', 'money', (f) => f.owed], ['collected_total_usd', 'money', (f) => f.collected], ['cost_usd', 'money', (f) => f.cost], ['returned_cost_usd', 'money', (f) => f.returnedCost], ['profit_usd', 'money', (f) => f.profit], ['profit_without_not_paid_usd', 'money', (f) => f.profit - f.notPaidProfit],
  ['pending_gross_sales_usd', 'money', (f) => f.notPaidGoods], ['pending_item_discount_usd', 'money', (f) => f.notPaidItemDiscounts], ['pending_cost_usd', 'money', (f) => f.notPaidCost], ['pending_profit_usd', 'money', (f) => f.notPaidProfit], ['pending_delivery_usd', 'money', (f) => f.notPaidDelivery],
]
const LOSSES = [['removal_loss_usd', 'money', (f) => f.losses], ['removal_loss_qty', 'count', (f) => f.lossUnits], ['removal_loss_broken_usd', 'money', (f) => f.broken], ['removal_loss_lost_usd', 'money', (f) => f.lost],
  ['revenue_after_losses_usd', 'money', (f) => f.revenueAfterLosses], ['profit_after_losses_usd', 'money', (f) => f.profitAfterLosses]]
/** On a page in cents the figures that stand beside each other add up as they are shown (20 Oct 2026): the difference is taken from the shown figures, and of two parts the larger takes the cent that is left. */
const shown = (u4) => cent(u4) * 100
const parts = (whole, one, other) => (one >= other ? shown(whole) - shown(other) : shown(one))
const IN_CENTS = {
  pending_profit_usd: (f) => f.notPaidProfitInCents, revenue_after_losses_usd: (f) => shown(f.revenue) - shown(f.losses), profit_after_losses_usd: (f) => shown(f.profit) - shown(f.losses),
  removal_loss_broken_usd: (f) => parts(f.losses, f.broken, f.lost), removal_loss_lost_usd: (f) => parts(f.losses, f.lost, f.broken),
}
const at = (root, money, rows) => rows.map(([field, kind, ours]) => [[...root, field], kind === 'money' ? money : kind, (kind === 'money' && money === 'cents' && IN_CENTS[field]) || ours])
const RETURNS = [['count', 'count', (f) => f.returns.count], ['refund_usd', 'cents', (f) => f.returns.usd], ['owed_reduction_usd', 'cents', (f) => f.returns.lowered], ['cash_refund_usd', 'cents', (f) => f.returns.cashUsd], ['cash_refund_khr', 'riel', (f) => f.returns.cashKhr]]
const SPENT = [['count', 'count', (f) => f.expenses.count], ['amount_usd', 'cents', (f) => f.expenses.usd], ['amount_khr', 'riel', (f) => f.expenses.khr]]
const row = (list, name, value) => [...list, { name, value }] // the row of a list whose field has this value; '$from' is the first day of the window
const each = (values, fields) => values.flatMap((value) => fields(value))
const WAYS = ['Cash', 'ABA', 'Cash + ABA', 'ABA + Cash']
const wayRows = (list, name = 'payment_method') => each(WAYS, (way) => [[[...row(list, name, way), 'tx_count'], 'count', (f) => f.byWay[way]?.sales ?? 0], [[...row(list, name, way), 'collected_usd'], 'cents', (f) => f.byWay[way]?.collected ?? 0]])
/** The rows of a report by customer, payment method, branch or hour, by their key, and which sales each row is made of. */
const grouped = (rows) => each(rows, ([key, pick]) => at(row(['rows'], 'key', key), 'exact', TOTALS.map(([name, kind, ours]) => [name, kind, (f, own, w) => ours(own.figures({ ...w, ...pick }))])))
const SOLD = [101, 102, 103, 104, 105, 106]

// Each line: the address, the windows it is asked for, and its fields: [path in the answer, how it is compared, our figure]. A page that shows cents is held to the cent, a page that shows
// four decimals (owner-answers-12-oct item 8) to the ten-thousandth. Our figure gets (figures of the window, the whole books, the window).
const PLACES = [
  { url: () => '/api/sales/stats', windows: ['ever'], fields: [[['total_count'], 'count', (f) => f.sales + f.cancelled], [['revenue_count'], 'count', (f) => f.sales], [['revenue_usd'], 'cents', (f) => f.revenue], [['pending_revenue_usd'], 'cents', (f) => f.notPaidRevenue], [['revenue_without_not_paid_usd'], 'cents', (f) => f.revenue - f.notPaidRevenue], [['not_paid_owed_usd'], 'cents', (f) => f.owed]] },
  { url: (w) => `/api/sales/stats?${range(w)}`, windows: ['days', 'spans', 'corners', 'people'], fields: [[['revenue_count'], 'count', (f) => f.sales], [['revenue_usd'], 'cents', (f) => f.revenue], [['pending_revenue_usd'], 'cents', (f) => f.notPaidRevenue], [['not_paid_owed_usd'], 'cents', (f) => f.owed]] },
  { url: (w) => `/api/reports/overview?${range(w)}`, windows: ['days', 'spans', 'corners'], fields: [...at(['sales', 'totals'], 'cents', [...TOTALS, ...LOSSES]), ...at(['returns', 'totals'], 'cents', RETURNS), ...at(['expenses', 'totals'], 'cents', SPENT), ...wayRows(['sales', 'payment_methods'])] },
  { url: (w) => `/api/sales/day-report?date=${w.from}`, windows: ['days'], fields: [...at(['totals'], 'cents', [...TOTALS, ...LOSSES]), ...wayRows(['payment_methods'])] },
  { url: (w) => `/api/sales/daily-report?${range(w)}`, windows: ['days'], fields: at(row(['days'], 'date', '$from'), 'exact', TOTALS.filter(([name]) => ['tx_count', 'cancelled_tx_count', 'gross_sales_usd', 'discount_usd', 'item_discount_usd', 'total_discount_usd', 'tax_usd', 'delivery_usd', 'refund_usd', 'revenue_usd', 'cost_usd', 'profit_usd'].includes(name))) },
  { url: (w) => `/api/dashboard/startup?${range(w)}`, windows: ['days', 'spans', 'corners'], fields: [...at(['analytics', 'totals'], 'cents', [...TOTALS, ...LOSSES]), [['summary', 'today_count'], 'count', (f) => f.sales], [['summary', 'today_total'], 'cents', (f) => f.charged],
    [['analytics', 'periodReturns', 'return_count'], 'count', (f) => f.returns.count], [['analytics', 'periodReturns', 'refund_usd'], 'cents', (f) => f.returns.usd], [['analytics', 'periodReturns', 'items_returned'], 'count', (f) => f.returns.units], [['summary', 'stock_value_usd'], 'exact', (f, own) => own.stockValue().cost]] },
  { url: (w) => `/api/sales/stats-strip?${range(w)}`, windows: ['days', 'spans', 'corners'], fields: [...at(['totals'], 'cents', [...TOTALS, ...LOSSES]), ...wayRows(['by_payment']), [['returns', 'count'], 'count', (f) => f.returns.count], [['returns', 'refund_usd'], 'cents', (f) => f.returns.usd]] },
  { url: (w) => `/api/reports/periods?${range(w)}`, windows: ['days'], fields: at(row(['rows'], 'period', '$from'), 'exact', [...TOTALS, ...LOSSES]) },
  { url: (w) => `/api/reports/grouped?by=cashier&${range(w)}`, windows: ['days', 'spans'], fields: each(['clerk', 'admin'], (who) => at(row(['rows'], 'label', who), 'exact', TOTALS.map(([name, kind, ours]) => [name, kind, (f, own, w) => ours(own.figures({ ...w, cashier: who }))]))) },
  { url: (w) => `/api/reports/grouped?by=customer&${range(w)}`, windows: ['whole'], fields: grouped([['id:701', { member: 701 }], ['id:702', { member: 702 }], ['general', { member: null }]]) },
  { url: (w) => `/api/reports/grouped?by=payment_method&${range(w)}`, windows: ['whole'], fields: grouped([['cash', { way: 'Cash' }], ['aba', { way: 'ABA' }], ['cash + aba', { way: 'Cash + ABA' }], ['aba + cash', { way: 'ABA + Cash' }], ['unknown', { way: 'unknown' }]]) },
  { url: (w) => `/api/reports/grouped?by=branch&${range(w)}`, windows: ['whole'], fields: grouped([[String(SHOP), { branch: 'Shop' }]]) },
  { url: (w) => `/api/reports/grouped?by=hour&${range(w)}`, windows: ['whole'], fields: grouped(['00', '06', '09', '23'].map((hour) => [hour, { hour }])) },
  { url: (w) => `/api/reports/grouped?by=product&${range(w)}`, windows: ['spans'], fields: each(SOLD, (id) => [['sale_count', 'count', (p) => p.sales], ['qty', 'count', (p) => p.sold], ['line_sales_usd', 'exact', (p) => p.goods], ['cost_usd', 'exact', (p) => p.cost], ['profit_usd', 'exact', (p) => p.goods - p.cost]]
    .map(([name, kind, ours]) => [[...row(['rows'], 'product_id', id), name], kind, (f) => (f.byProduct[id] ? ours(f.byProduct[id]) : 0)])) },
  { url: (w) => `/api/sales/export?${range(w)}`, windows: ['days', 'spans', 'corners'], fields: [...at(['summary'], 'cents', [['total_transactions', 'count', (f) => f.sales + f.cancelled], ['completed_transactions', 'count', (f) => f.sales - f.notPaidSales],
    ['revenue_usd', 'money', (f) => f.netSales], ['cogs_usd', 'money', (f) => f.cost], ['gross_profit_usd', 'money', (f) => f.profit], ['total_discounts_usd', 'money', (f) => f.saleDiscounts + f.pointsDiscounts], ['total_tax_usd', 'money', (f) => f.tax],
    ['total_delivery_usd', 'money', (f) => f.delivery], ['total_refunds_usd', 'money', (f) => f.refunds], ['net_revenue_usd', 'money', (f) => f.revenue], ['net_revenue_without_not_paid_usd', 'money', (f) => f.revenue - f.notPaidRevenue],
    ['not_paid_owed_usd', 'money', (f) => f.owed], ['avg_order_usd', 'money', (f) => (f.sales ? f.revenue / f.sales : 0)]]),
    [[...row(['by_status'], 'status', 'completed'), 'revenue'], 'exact', (f) => f.revenue - f.notPaidRevenue], [[...row(['by_status'], 'status', 'awaiting_payment'), 'revenue'], 'exact', (f) => f.notPaidRevenue]] },
  { url: (w) => `/api/reports/business-summary/sales?intent=export&${range(w)}`, windows: ['days', 'spans', 'corners'], fields: at(['totals'], 'exact', TOTALS.filter(([name]) => name !== 'cancelled_tx_count')) },
  ...[701, 702].map((member) => ({ url: (w) => `/api/sales/customer-report?customerId=${member}&${range(w)}`, windows: ['days', 'whole'], fields: at(['totals'], 'cents',
    [['tx_count', 'count', (f) => f.sales], ['collected_usd', 'money', (f) => f.collected], ['discount_usd', 'money', (f) => f.saleDiscounts], ['membership_discount_usd', 'money', (f) => f.pointsDiscounts]]).map(([path, kind, ours]) => [path, kind, (f, own, w) => ours(own.figures({ ...w, member }))]) })),
  { url: () => '/api/customers?page=1&pageSize=20&includePoints=1', windows: ['ever'], fields: each([701, 702], (id) => [[(member) => member.points_earned - member.points_deducted, 'earned'], ['points_redeemed', 'used'], ['points_balance', 'balance']].map(([name, ours]) => [[...row(['items'], 'id', id), name], 'points', (f, own) => own.points(id)[ours]])) },
  { url: () => '/api/branches/summary', windows: ['ever'], fields: [[['stock_value_usd'], 'exact', (f, own) => own.stockValue().cost]] },
  { url: (w) => `/api/fees/report?${range(w)}`, windows: ['days', 'spans', 'corners'], fields: at(['totals'], 'cents', SPENT) },
  { url: (w) => `/api/returns/report?${range(w)}`, windows: ['days', 'spans', 'corners'], fields: at(['totals'], 'cents', RETURNS) },
  { url: () => '/api/customers/points-summary', windows: ['ever'], fields: each([701, 702], (id) => [[(member) => member.points_earned - member.points_deducted, 'earned'], ['points_redeemed', 'used'], ['points_balance', 'balance']].map(([name, ours]) => [[...row([], 'id', id), name], 'points', (f, own) => own.points(id)[ours]])) },
  { url: () => '/api/inventory/stats', windows: ['ever'], fields: [[['item', 'stock_quantity'], 'count', (f, own) => own.stockValue().units], [['item', 'stock_value_usd'], 'exact', (f, own) => own.stockValue().cost]] },
  { url: (w) => `/api/shifts/${w.id}/history`, windows: ['shifts'], fields: [
    ...each(['usd', 'khr'], (money) => [['opening', 'opening'], ['additional_cash', 'added'], ['cash_sales', 'cashIn'], ['refunds', 'refunds'], ['expenses', 'expenses'], ['courier', 'courier'], ['expected', 'expected'], ['counted', 'counted'], ['difference', 'difference']]
      .map(([name, ours]) => [['shift', 'reconciliation', name, money], money === 'usd' ? 'cents' : 'riel', (f, own, w) => own.drawer(w.shift)[ours]?.[money] ?? 0])),
    ...[['sales_usd', (f) => f.revenue], ['cogs_usd', (f) => f.cost], ['profit_usd', (f) => f.profit], ['sales_without_not_paid_usd', (f) => f.revenue - f.notPaidRevenue], ['delivery_fee_usd', (f) => f.delivery], ['credit_usd', (f) => f.owed], ['refunds_usd', (f) => f.refunds], ['removal_loss_usd', (f) => f.losses], ['profit_after_losses_usd', (f) => f.profitAfterLosses]]
      .map(([name, ours]) => [['shift', 'figures', name], 'cents', IN_CENTS[name] || ours]),
    [['shift', 'figures', 'other_expenses', 'usd'], 'cents', (f) => f.expenses.usd], [['shift', 'figures', 'other_expenses', 'khr'], 'riel', (f) => f.expenses.khr]] },
]
/** The figures of a Telegram message, read from its text: 'Closing cash' of 'Cash count' in dollars. A line the message leaves out counts as nothing. */
const NUMBER = { usd: /([−-]?)\$([−-]?[\d,.]+)/, khr: /([−-]?)([\d,]+)៛/, first: /^()([\d,]+)/, cancelled: /Cancelled: ()([\d,]+)/ }
const LINES_SEEN = new Set()
function told(section, label, what, instead) {
  const step = (message) => {
    const line = message[section]?.[label] ?? message[section]?.[instead]
    if (message[section]?.[label]) LINES_SEEN.add(`${section}: ${label}`)
    const [, minus, digits] = NUMBER[what].exec(line ?? '') ?? []
    return digits === undefined ? undefined : Number(digits.replace(/,/g, '')) * (minus ? -1 : 1)
  }
  step.line = `${section}: ${label}`; step.toString = () => `=> ${section}: ${label} (${what})`
  return step
}
/** What came in on the days it changed hands: notes less change (money given back has its own line), and what came by bank as it was written down. */
const CASH = ['Cash', 'change'], BANK = ['ABA'], came = (f, money, rows) => rows.reduce((n, row) => n + (f.received[row]?.[money] ?? 0), 0)
const SAME_IN_BOTH = [
  [[told('Invoices', 'Total', 'cancelled')], 'count', (f) => f.cancelled], [[told('Sales', 'Revenue', 'usd')], 'cents', (f) => f.revenue], [[told('Sales', 'Revenue (paid only)', 'usd', 'Revenue')], 'cents', (f) => f.revenue - f.notPaidRevenue],
  [[told('Sales', 'Profit', 'usd')], 'cents', (f) => f.profit], [[told('Sales', 'Profit (paid only)', 'usd', 'Profit')], 'cents', (f) => f.profit - f.notPaidProfit], [[told('Sales', 'Delivery fee', 'usd')], 'cents', (f) => f.delivery],
  [[told('Sales', 'Refunds', 'usd')], 'cents', (f) => f.refunds], [[told('Sales', 'Loss', 'usd')], 'cents', (f) => f.losses],
  [[told('Sales', 'Revenue incl. losses', 'usd', 'Revenue')], 'cents', IN_CENTS.revenue_after_losses_usd], [[told('Sales', 'Profit incl. losses', 'usd', 'Profit')], 'cents', IN_CENTS.profit_after_losses_usd],
  [[told('Expenses', 'Total', 'usd')], 'cents', (f, own, w) => f.expenses.usd + (w.shift ? own.drawer(w.shift).courier.usd : f.courier)], [[told('Expenses', 'Total', 'khr')], 'riel', (f) => f.expenses.khr],
]
const dayBefore = (day) => new Date(Date.parse(day) - 864e5).toISOString().slice(0, 10)
/** The bot's answers to a manager's commands. */
const MESSAGES = [
  { url: (w) => `/summary ${w.from}`, windows: ['days'], fields: [...SAME_IN_BOTH, [[told('Invoices', 'Total', 'first')], 'count', (f) => f.sales],
    [[told('Sales', 'Total discount', 'usd')], 'cents', (f) => f.discounts], [[told('Sales', 'Still owed', 'usd')], 'cents', (f) => f.owed],
    [[told('Returns', 'Total', 'first')], 'count', (f) => f.returns.count], [[told('Returns', 'Total', 'usd')], 'cents', (f) => f.returns.usd], [[told('Returns', 'Items returned', 'first')], 'count', (f) => f.returns.units],
    ...each(['clerk', 'admin'], (cashier) => [[[told('Cashiers', cashier, 'first')], 'count', (f, own, w) => own.figures({ ...w, cashier }).sales], [[told('Cashiers', cashier, 'usd')], 'exact', (f, own, w) => own.figures({ ...w, cashier }).revenue]]),
    [[told('Received', 'Dollars', 'usd')], 'cents', (f) => came(f, 'usd', CASH)], [[told('Received', 'Riel', 'khr')], 'riel', (f) => came(f, 'khr', CASH)], [[told('Received', 'Bank', 'usd')], 'cents', (f) => came(f, 'usd', BANK)],
    [[told('Branches', 'Shop', 'usd')], 'exact', (f, own, w) => own.figures({ ...w, branch: 'Shop' }).revenue], [[told('Compare', 'Yesterday', 'usd')], 'cents', (f, own, w) => own.figures({ from: dayBefore(w.from), to: dayBefore(w.from) }).revenue]] },
  { url: (w) => `/shift ${ACTS.find((a) => a.act === 'openShift' && a.name === w.shift).at.slice(0, 10)}`, windows: ['shifts'], fields: [...SAME_IN_BOTH, [[told('Invoices', 'Total', 'first')], 'count', (f) => f.shiftSales],
    [[told('Sales', 'Gross sales', 'usd')], 'cents', (f) => (f.discounts ? f.beforeDiscounts : 0)],
    [[told('Sales', 'Discount on items', 'usd')], 'cents', (f) => f.itemDiscounts], [[told('Sales', 'Discount on invoices', 'usd')], 'cents', (f) => f.saleDiscounts + f.pointsDiscounts],
    ...each([['Opening cash', 'opening'], ['Added cash', 'added'], ['Closing cash', 'counted'], ['Expected cash', 'expected'], ['Difference', 'difference']], ([label, ours]) => ['usd', 'khr'].map((money) => [[told('Cash count', label, money)], money === 'usd' ? 'cents' : 'riel', (f, own, w) => own.drawer(w.shift)[ours]?.[money] ?? 0]))] },
]
const BOT = { token: '1:NOT-A-REAL-TOKEN', chat: '-100200300' }
/** Asks the shop's bot as a manager does, through the address Telegram calls, and reads the text it sends back. */
async function askBot(shop, text) {
  const { world } = shop, sent = []
  world.answerOutside = (url, init) => { if (url.endsWith('/sendMessage')) sent.push(JSON.parse(init.body).text); return new Response(JSON.stringify({ ok: true, result: { message_id: 1, username: 'shop_bot' } }), { headers: { 'content-type': 'application/json' } }) }
  const secret = createHash('sha256').update(BOT.token).digest('hex')
  const answer = await shop.call('POST', '/api/telegram/webhook', { update_id: 1, message: { text, chat: { id: BOT.chat }, from: { id: 5 } } }, { as: null, headers: { 'x-telegram-bot-api-secret-token': secret } })
  world.answerOutside = null
  if (!sent.length) return { status: answer.status === 200 ? 500 : answer.status, text: `no message: ${answer.text}`, json: null }
  const message = {}; let section = ''
  for (const line of sent.join('\n').split('\n')) {
    const head = /^=+(.+?)=+$/.exec(line), [, label, rest] = /^\s*·?\s*([^:]+): (.*)$/.exec(line) ?? []
    if (head) section = head[1]; else if (label) (message[section] ??= {})[label] ??= rest
  }
  return { status: 200, text: sent.join('\n'), json: message }
}
const withBot = (world) => { for (const [key, value] of [['telegram_chat_id', BOT.chat], ['telegram_language', 'en'], ...['sales', 'cashiers', 'products', 'returns', 'expenses', 'compare'].map((part) => [`telegram_summary_${part}_enabled`, 'true'])]) world.raw.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value) }

const DAYS = ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']
const WINDOWS = {
  ever: [{ name: 'all time' }],
  days: DAYS.map((day) => ({ name: day, from: day, to: day })),
  spans: [['December', '2026-12-01', '2026-12-31'], ['January', '2027-01-01', '2027-01-31'], ['30 and 31 December', '2026-12-30', '2026-12-31'], ['31 December and 1 January', '2026-12-31', '2027-01-01'], ['both months', '2026-12-01', '2027-01-31']].map(([name, from, to]) => ({ name, from, to })),
  whole: [{ name: 'both months', from: '2026-12-01', to: '2027-01-31' }],
  corners: ['Shop', 'Warehouse'].flatMap((branch) => [['31 December', '2026-12-31', '2026-12-31'], ['both months', '2026-12-01', '2027-01-31']].map(([name, from, to]) => ({ name: `${branch}, ${name}`, from, to, branch }))),
  people: ['clerk', 'admin'].map((cashier) => ({ name: `${cashier}, both months`, from: '2026-12-01', to: '2027-01-31', cashier })),
  shifts: [1, 2, 3, 4, 5, 6].map((n) => ({ name: `shift ${n}`, shift: `shift ${n}` })),
}
const asked = (shop, w) => (w.shift ? { ...w, id: shop.diary.shift.get(w.shift) } : w.cashier ? { ...w, id: shop.world.users[w.cashier] } : w)
const period = (w) => (w.shift ? { shift: w.shift } : w.from ? { from: w.from, to: w.to, ...(w.branch ? { branch: w.branch } : {}), ...(w.cashier ? { cashier: w.cashier } : {}) } : {})
function read(answer, path, w) {
  let value = answer
  for (const step of path) value = typeof step === 'function' ? step(value) : typeof step === 'object' ? value?.find?.((r) => r[step.name] === (step.value === '$from' ? w.from : step.value)) : value?.[step]
  return value
}
const words = (path, w) => path.map((step) => (typeof step === 'function' ? String(step).replace(/.*=> /, '') : typeof step === 'object' ? `[${step.name} ${step.value === '$from' ? w.from : step.value}]` : step)).join('.').replace(/\.\[/g, '[')

/** Asks every place and compares every field with the books. */
async function comparePages(shop, acts, { only, places = PLACES } = {}) {
  const { right, get } = library(acts), found = [], count = { places: 0, figures: 0 }
  for (const place of places) for (const plain of place.windows.flatMap((name) => WINDOWS[name])) {
    const w = asked(shop, plain), url = place.url(w)
    if (only && !only(plain, url)) continue
    const answer = await (places === MESSAGES ? askBot(shop, url) : shop.call('GET', url, undefined, { as: 'admin' }))
    if (answer.status !== 200) { found.push({ where: url, field: 'the answer', theirs: `${answer.status} ${answer.text.slice(0, 200)}`, ours: '200', made: [], cause: null }); continue }
    count.places += 1
    for (const [path, kind, ours] of place.fields) {
      const how = KIND[kind], figure = (list) => figureOf(get(list), w, ours, how)
      const theirs = how.theirs(read(answer.json, path, w)), mine = figure([])
      count.figures += 1
      if (theirs === mine) continue
      found.push(difference(url, words(path, w), how, theirs, mine, madeOf(right, w, ours, how), causesOf(theirs, figure)))
    }
  }
  return { found, ...count }
}
const figureOf = (own, w, ours, how) => how.ours(ours(own.figures(period(w)), own, period(w)))
/** The acts a figure is made of: each sale, return, loss and expense that puts something into it. */
function madeOf(own, w, ours, how) {
  if (w.shift) { const rows = own.drawerRows(w.shift); if (rows.length) return rows.map((r) => `${r.act} ${r.kind} ${r.usd / 1e4}${r.khr ? ` ${r.khr} riel` : ''}`) }
  const names = [...own.sales.keys(), ...own.backs.keys(), ...new Set(own.losses.map((l) => l.name)), ...ACTS.filter((a) => a.act === 'expense').map((a) => a.name)]
  const parts = [...new Set(names)].map((name) => [name, how.ours(ours(own.figures({ ...period(w), only: name }), own, { ...period(w), only: name }))]).filter(([, v]) => v)
  return parts.length === new Set(names).size ? [] : parts.map(([name, v]) => `${name} ${how.show(v)}`) // a figure of the whole shop has no parts
}

// ---------------------------------------------------------------- after every act: the stock, and what was stored for the sales
/** Prices of a product and whether it is still sold, in ten-thousandths; no wholesale price is 0. */
const productOf = (own, id) => { const p = own.products.get(id); return { selling_price_usd: p.price, wholesale_price_usd: p.wholesale, is_active: Number(p.live) } }
const productRow = (r) => ({ selling_price_usd: Math.round(r.selling_price_usd * 1e4), wholesale_price_usd: Math.round(r.wholesale_price_usd * 1e4), is_active: r.is_active })
function compareProducts(shop, acts, where, costs = false) {
  const { get } = library(acts), found = []
  for (const r of shop.world.rows('SELECT * FROM products')) {
    const theirs = productRow(r)
    for (const field of Object.keys(theirs)) { const figure = (list) => productOf(get(list), r.id)[field]; if (theirs[field] !== figure([])) found.push(difference(where, `products.${field}, product ${r.id}`, WORD, theirs[field], figure([]), [], causesOf(theirs[field], figure))) }
    const figure = (list) => get(list).costNow(r.id), cost = Math.round(r.cost_price_usd * 1e4)
    if (costs && r.is_active && r.id !== 202 && cost !== figure([])) found.push(difference(where, `products.cost_price_usd, product ${r.id}`, KIND.exact, cost, figure([]), [], causesOf(cost, figure)))
  }
  return found
}
const compareStock = (shop, own, act) => {
  const { world } = shop, found = []
  const say = (what, theirs, ours) => { if (theirs !== ours) found.push({ where: `after ${act.at ?? ''} ${act.act} ${act.name ?? act.of ?? act.sale ?? ''}`, field: what, theirs: String(theirs), ours: String(ours), made: [], cause: null }) }
  const dated = new Map(world.rows(`SELECT pb.variant_product_id||' '||b.branch_id||' '||substr(pb.received_at,1,10) AS k,SUM(b.quantity) AS n FROM branch_batch_stock b JOIN product_batches pb ON pb.id=b.batch_id GROUP BY k HAVING n<>0`).map((r) => [r.k, r.n]))
  const branch = new Map(world.rows('SELECT product_id||\' \'||branch_id AS k,quantity AS n FROM branch_stock WHERE quantity<>0').map((r) => [r.k, r.n]))
  const total = new Map(world.rows('SELECT id,stock_quantity AS n FROM products').map((r) => [r.id, r.n]))
  const broken = new Map(world.rows('SELECT product_id AS id,SUM(quantity_remaining) AS n FROM damaged_stock_lots GROUP BY 1').map((r) => [r.id, r.n]))
  for (const id of own.products.keys()) {
    let all = 0
    for (const [name, number] of Object.entries(PLACE)) {
      const dates = own.stock({ product: id, branch: name }), units = Object.values(dates).reduce((a, b) => a + b, 0)
      all += units
      say(`branch_stock, product ${id}, ${name}`, branch.get(`${id} ${number}`) ?? 0, units)
      for (const date of new Set([...Object.keys(dates), ...[...dated.keys()].filter((k) => k.startsWith(`${id} ${number} `)).map((k) => k.split(' ')[2])])) say(`branch_batch_stock, product ${id}, ${name}, received ${date}`, dated.get(`${id} ${number} ${date}`) ?? 0, dates[date] ?? 0)
    }
    say(`products.stock_quantity, product ${id}`, total.get(id) ?? 0, all)
    say(`damaged_stock_lots, product ${id}`, broken.get(id) ?? 0, own.shelf.get(id) ?? 0)
  }
  return found
}
const STATUS = (sale) => (sale.cancelled ? 'cancelled' : sale.notPaid ? 'awaiting_payment' : 'completed')
/** Every stored figure of a sale and its returns: [field, kind, stored, ours(books)]. */
function storedOf(shop, name, own) {
  const kept = shop.diary.sale.get(name), s = shop.saleRow(kept.id), items = new Map(shop.saleItems(kept.id).map((r) => [r.id, r])), sale = (b) => b.sales.get(name), all = (b) => b.totals(name)
  const paid = (b, i) => sale(b).paid.reduce((n, p) => n + p[i], 0)
  const fields = [
    ['sale_status', 'word', s.sale_status, (b) => STATUS(sale(b))], ['customer_id', 'count', s.customer_id ?? 0, (b) => sale(b).member ?? 0], ['exchange_rate', 'count', s.exchange_rate, (b) => sale(b).rate],
    ['subtotal_usd', 'exact', s.subtotal_usd, (b) => all(b).goods], ['discount_usd', 'exact', s.discount_usd, (b) => sale(b).discount], ['membership_discount_usd', 'exact', s.membership_discount_usd, (b) => sale(b).pointsOff], ['tax_usd', 'exact', s.tax_usd, (b) => sale(b).tax],
    ['delivery_fee_usd', 'exact', s.delivery_fee_usd, (b) => sale(b).delivery?.fee ?? 0], ['delivery_actual_cost_usd', 'exact', s.delivery_actual_cost_usd, (b) => sale(b).delivery?.courier ?? 0],
    ['total_usd', 'exact', s.total_usd, (b) => all(b).payable], ['total_khr', 'riel', s.total_khr, (b) => (all(b).payable * sale(b).rate) / 1e4], ['amount_paid_usd', 'cents', s.amount_paid_usd, (b) => paid(b, 1) * 1e4], ['amount_paid_khr', 'riel', s.amount_paid_khr, (b) => paid(b, 2)],
    ...(sale(own).change ? [['change_usd', 'cents', s.change_usd, (b) => handedOut(b, sale(b))[0]], ['change_khr', 'riel', s.change_khr, (b) => handedOut(b, sale(b))[1]]] : []),
  ]
  if (sale(own).exchangeOf) fields.splice(fields.findIndex(([f]) => f === 'amount_paid_usd'), 1) // the shop writes the credit of the goods that came back as a payment and gives the rest as change
  for (const [i, id] of kept.lines.entries()) {
    const item = items.get(id), line = (b) => sale(b).lines[i], at = `line ${i + 1}`
    if (!item || !line(own)) { if (Boolean(item) !== Boolean(line(own))) fields.push([`${at}`, 'word', item ? 'there' : 'gone', () => (line(own) ? 'there' : 'gone')]); continue }
    fields.push([`${at} quantity`, 'count', item.quantity, (b) => line(b).units], [`${at} total_usd`, 'exact', item.total_usd, (b) => line(b).total], [`${at} cost_price_usd`, 'exact', item.cost_price_usd, (b) => line(b).cost])
  }
  for (const [back, { sale: of }] of own.backs) if (of.name === name) {
    const r = shop.world.row('SELECT * FROM returns WHERE id=?', shop.diary.back.get(back)), b0 = (b) => b.backs.get(back)
    fields.push([`${back} total_refund_usd`, 'exact', r.total_refund_usd, (b) => b0(b).usd], [`${back} total_refund_khr`, 'riel', r.total_refund_khr, (b) => (b0(b).usd * sale(b).rate) / 1e4], [`${back} owed_reduction_usd`, 'exact', r.owed_reduction_usd, (b) => b0(b).lowered],
      [`${back} refund_currency`, 'word', r.refund_currency, (b) => b0(b).currency], [`${back} status`, 'word', r.status, (b) => (b0(b).cancelled ? 'cancelled' : 'completed')])
  }
  return fields
}
/** Change as the cashier gave it; read as 'laterChange' it is what was paid too much, once in dollars and once more in riel. */
function handedOut(own, sale) {
  if (sale.change) return [sale.change[0] * 1e4, sale.change[1]]
  const over = sale.paid.reduce((n, [, usd, khr]) => n + usd * 1e4 + (khr * 1e4) / sale.rate, 0) - own.totals(sale.name).payable
  return [over, (over * sale.rate) / 1e4]
}
const WORD = { theirs: String, ours: String, show: String }
function compareSales(shop, acts, names, label, own) {
  const { right, get } = library(acts, own), found = []
  let figures = 0
  for (const name of names) for (const [field, kind, stored, ours] of storedOf(shop, name, right)) {
    const how = KIND[kind] ?? WORD, theirs = how.theirs(stored), figure = (list) => how.ours(ours(get(list)))
    figures += 1
    if (theirs !== figure([])) found.push(difference(`${label}sale ${name}, as stored`, field, how, theirs, figure([]), [], causesOf(theirs, figure)))
  }
  return { found, figures }
}

// ---------------------------------------------------------------- the receipt: the page works its totals out itself (frontend/src/utils/receiptTotals.ts)
const RECEIPT = [
  ['subtotalUsd', 'exact', (f) => f.goods], ['itemDiscountUsd', 'exact', (f) => f.itemDiscounts], ['discountUsd', 'exact', (f) => f.saleDiscounts], ['membershipDiscountUsd', 'exact', (f) => f.pointsDiscounts], ['totalDiscountUsd', 'exact', (f) => f.discounts],
  ['taxUsd', 'exact', (f, sale) => sale.tax], ['totalUsd', 'cents', (f) => f.charged], ['refundUsd', 'cents', (f) => f.refundsWithTax], ['netTotalUsd', 'cents', (f) => f.charged - f.refundsWithTax], ['outstandingUsd', 'cents', (f) => f.owed],
]
async function compareReceipts(shop, acts) {
  const { receiptTotalsFigures, receiptTotalsFootingErrorUsd } = await import('../../frontend/src/utils/receiptTotals.ts')
  const { right, get } = library(acts), found = [], live = [...right.sales].filter(([, sale]) => !sale.cancelled)
  const answer = await shop.call('GET', '/api/sales?page=1&pageSize=100', undefined, { as: 'admin' }) // the page prints from the rows of its list
  assert.equal(answer.status, 200, answer.text.slice(0, 200))
  const rows = new Map((answer.json.items ?? answer.json.sales ?? answer.json).map((row) => [row.id, row]))
  for (const [name] of live) {
    const paper = receiptTotalsFigures(rows.get(shop.diary.sale.get(name).id))
    for (const [field, kind, ours] of [...RECEIPT, ['rows add up to the total', 'exact', () => 0]]) {
      const how = KIND[kind], figure = (list) => { const own = get(list); return how.ours(ours(own.figures({ only: name }), own.sales.get(name))) }
      const theirs = how.theirs(field in paper ? paper[field] : receiptTotalsFootingErrorUsd(paper))
      if (theirs !== figure([])) found.push(difference(`receipt of ${name}`, field, how, theirs, figure([]), [], causesOf(theirs, figure)))
    }
  }
  return { found, figures: live.length * (RECEIPT.length + 1), receipts: live.length }
}

// ---------------------------------------------------------------- the parts
async function doTheDiary(shop, { compare = true } = {}) {
  beginBooks(shop)
  const own = openBooks(), found = [], seen = new Set()
  let figures = 0
  for (const [i, act] of ACTS.entries()) {
    await perform(shop, act)
    own.write(act)
    if (!compare) continue
    // The dashboard without a period is the day of now: asked just before and just after midnight, and before 7 in the morning, when it is still yesterday in UTC.
    if (/ (23:5|0[0-6]:)/.test(act.at) && act.act === 'sell') {
      const { summary } = (await shop.call('GET', '/api/dashboard/startup', undefined, { as: 'admin' })).json, day = act.at.slice(0, 10), f = own.figures({ from: day, to: day })
      for (const [field, kind, ours] of [['today_count', 'count', f.sales], ['today_total', 'cents', f.charged], ['today_return_usd', 'cents', f.returns.usd]]) { const how = KIND[kind]; figures += 1; if (how.theirs(summary[field]) !== how.ours(ours)) found.push(difference(`/api/dashboard/startup at ${act.at}`, `summary.${field}`, how, how.theirs(summary[field]), how.ours(ours), [], null)) }
    }
    // A difference that was there before this act is not told again.
    for (const d of compareStock(shop, own, act)) { figures += 1; const key = `${d.field} ${d.theirs} ${d.ours}`; if (!seen.has(key)) { seen.add(key); found.push(d) } }
    const touched = [...new Set([act.sale, ...(act.sales ?? []), own.sales.has(act.name) ? act.name : null, own.backs.get(act.back)?.sale.name].filter(Boolean))]
    if (act.act === 'merge') found.push(...compareProducts(shop, ACTS.slice(0, i + 1), `after ${act.at} ${act.act}`))
    if (touched.length) { const said = compareSales(shop, ACTS.slice(0, i + 1), touched, '', own); figures += said.figures; for (const d of said.found) { const key = `${d.where} ${d.field} ${d.theirs}`; if (!seen.has(key)) { seen.add(key); found.push({ ...d, where: `after ${act.at} ${act.act}: ${d.where}` }) } } }
  }
  shop.at(END)
  return { found, figures, own }
}
/** What `fn` does to the database is taken back; the Worker forgets what it kept of it, unless `sameWorker`. */
async function aside(shop, fn, sameWorker = false) {
  const { world, diary } = shop
  const kept = Object.fromEntries(Object.entries(diary).map(([name, map]) => [name, new Map([...map].map(([k, v]) => [k, v?.lines ? { ...v } : v]))]))
  world.exec('SAVEPOINT aside'); if (!sameWorker) world.fresh()
  try { return await fn() } finally { world.exec('ROLLBACK TO aside'); world.exec('RELEASE aside'); if (!sameWorker) world.fresh(); shop.diary = kept; shop.at(END) }
}

// Three faults put into the finished shop: the comparison has to tell each of them, at a page, with both figures.
const noGuards = (world, table) => { for (const { name } of world.rows("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=?", table)) world.exec(`DROP TRIGGER "${name}"`) } // the database itself refuses such rows
const copyOf = (world, table, change, where) => {
  noGuards(world, table)
  const names = world.rows(`PRAGMA table_info(${table})`).map((c) => c.name).filter((name) => name !== 'id')
  world.exec(`INSERT INTO ${table}(${names}) SELECT ${names.map((name) => change[name] ?? name)} FROM ${table} WHERE ${where}`)
}
const PLANTS = [
  ['a wrong total on a sale', '2026-12-28', null, 'S5', (world, id) => { noGuards(world, 'sales'); world.exec(`UPDATE sales SET total_usd=total_usd+1 WHERE id=${id('S5')}`) }], // null: only the stored row has to tell it
  ['a wrong discount on a sale', '2026-12-28', 'revenue_usd', 'S5', (world, id) => { noGuards(world, 'sales'); world.exec(`UPDATE sales SET discount_usd=discount_usd+1 WHERE id=${id('S5')}`) }],
  ['a sale counted in two days', '2026-12-31', 'tx_count', 'S18', (world, id) => {
    copyOf(world, 'sales', { created_at: "datetime(created_at,'-1 day')", receipt_number: "receipt_number||'-2'", client_request_id: 'NULL' }, `id=${id('S18')}`)
    copyOf(world, 'sale_items', { sale_id: '(SELECT MAX(id) FROM sales)' }, `sale_id=${id('S18')}`)
  }, '2026-12-30'],
  ['a missing refund', '2026-12-28', 'refund_usd', 'S1', (world, id, back) => { noGuards(world, 'returns'); world.exec(`UPDATE returns SET sale_id=NULL,status='cancelled' WHERE id=${back('R1')}`) }],
]
async function controls(shop) {
  for (const [name, day, field, sale, plant, other = day] of PLANTS) await aside(shop, async () => {
    plant(shop.world, (s) => shop.diary.sale.get(s).id, (b) => shop.diary.back.get(b))
    const { found } = await comparePages(shop, ACTS, { only: (w) => w.from === other && w.to === other })
    const told = found.filter((d) => d.cause === null && (field === null || d.field.endsWith(field))), stored = compareSales(shop, ACTS, [sale], '').found.filter((d) => d.cause === null)
    if (/wrong/.test(name)) assert.ok(stored.length, `control: ${name} (${sale}) was not reported in the stored rows`)
    if (field) assert.ok(told.length, `control: ${name} (${sale}) was not reported`)
    const example = told[0] ?? stored[0]
    console.log(`ok  control, ${name}: ${told.length} places on the pages tell it and ${stored.length} stored figures, for example ${example.where} ${example.field}: shop ${example.theirs}, books ${example.ours}`)
  })
}

// ---------------------------------------------------------------- there and back
// Each pair starts from the finished shop, on Saturday 2 January 2027 with shift 6 open. `first` prepares; then come the act and its opposite.
const FROM_NINE = [{ product: 101, units: 2 }, { product: 104, units: 3 }]
const Z = { by: 'clerk', act: 'sell', name: 'Z', lines: FROM_NINE, paid: [['Cash', 27.05, 0]] }
const DEAL = { act: 'promotion', name: 'deal', product: 101, from: '2027-01-02', to: '2027-01-02' }
const dealt = (words, rule, units, paid) => ({ name: `${words}, sold and cancelled`, first: [{ ...DEAL, ...rule }], there: [{ act: 'sell', name: 'ZP', lines: [{ product: 101, units, promotion: true }, { product: 103, units: 2 }], paid: [['Cash', paid, 0]] }], back: [{ act: 'cancel', sale: 'ZP' }] })
const PAIRS = [
  dealt('7% off', { percent: 7 }, 3, 60), dealt('1.15 off each', { kind: 'fixed_off', usd: 1.15 }, 3, 60), dealt('3 or more, 2 off', { kind: 'quantity_save', units: 3, usd: 2 }, 3, 60),
  dealt('2 of 3 needed, nothing off', { kind: 'quantity_save', units: 3, usd: 2 }, 2, 60), dealt('3 or more, 15% off', { kind: 'quantity_percent', units: 3, percent: 15 }, 7, 100),
  dealt('for 30 or more, 1 off', { kind: 'spend_save', spend: 30, usd: 1 }, 7, 100), dealt('buy 2, the next one free', { kind: 'next_item', units: 2, percent: 100 }, 7, 100),
  { name: 'a sale, cancelled', there: [Z], back: [{ act: 'cancel', sale: 'Z' }] },
  { name: 'a sale by a member with a discount, points and delivery, paid by bank, cancelled', there: [{ ...Z, member: 701, discount: 0.4, points: 10, delivery: { fee: 1.5, paidBy: 'customer', courier: 1.25 }, paid: [['ABA', 27.15, 0]] }], back: [{ act: 'cancel', sale: 'Z' }] },
  { name: 'a sale with change in riel, cancelled', there: [{ ...Z, paid: [['Cash', 30, 0]], change: [2, 3800] }], back: [{ act: 'cancel', sale: 'Z' }] },
  { name: 'an old sale cancelled, brought back', there: [{ act: 'cancel', sale: 'S11' }], back: [{ act: 'bringBackSale', sale: 'S11' }] },
  { name: 'a sale of today cancelled, brought back', there: [{ act: 'cancel', sale: 'S24' }], back: [{ act: 'bringBackSale', sale: 'S24' }] },
  { name: 'two sales cancelled together, Undo', there: [{ act: 'cancelTogether', name: 'z2', sales: ['S22', 'S7'] }], back: [{ act: 'undo', of: 'z2' }] },
  { name: 'an unpaid sale paid, Undo', there: [{ act: 'pay', name: 'zp', sale: 'S10', paid: [['Cash', 35.66, 0]] }], back: [{ act: 'undo', of: 'zp' }] },
  { name: 'more units, fewer units', there: [{ act: 'correct', sale: 'S10', line: 1, more: 3 }], back: [{ act: 'correct', sale: 'S10', line: 1, fewer: 3 }] },
  { name: 'another price, the old price', there: [{ act: 'correct', sale: 'S10', line: 1, price: 1.05 }], back: [{ act: 'correct', sale: 'S10', line: 1, price: 0.99 }] },
  { name: 'a line added, taken out', there: [{ act: 'addLines', name: 'za', sale: 'S10', lines: [{ product: 104, units: 5 }] }], back: [{ act: 'removeLine', sale: 'S10', line: 4 }] },
  { name: 'a line added, Undo', there: [{ act: 'addLines', name: 'za', sale: 'S10', lines: [{ product: 104, units: 5 }] }], back: [{ act: 'undo', of: 'za' }] },
  { name: 'a line replaced, replaced back', there: [{ act: 'replaceLine', sale: 'S10', line: 1, with: { product: 104, units: 4 } }], back: [{ act: 'replaceLine', sale: 'S10', line: 1, with: { product: 106, units: 8, price: 0.99 } }] },
  { name: 'another delivery fee, the old fee', there: [{ act: 'deliveryFee', sale: 'S10', fee: 3 }], back: [{ act: 'deliveryFee', sale: 'S10', fee: 1 }] },
  { name: 'another courier cost, the old cost', there: [{ act: 'courierCost', sale: 'S10', courier: 2 }], back: [{ act: 'courierCost', sale: 'S10', courier: 1.5 }] },
  { name: 'another customer, Undo', there: [{ act: 'changeMember', name: 'zc', sale: 'S15', from: 701, to: 702 }], back: [{ act: 'undo', of: 'zc' }] },
  { name: 'another payment method, Undo', there: [{ act: 'changeMethod', name: 'zm', sale: 'S23', from: 'Cash', to: 'ABA' }], back: [{ act: 'undo', of: 'zm' }] },
  { name: 'goods back to the shelf, return cancelled', there: [{ act: 'bringBackGoods', name: 'zr', sale: 'S23', lines: [{ line: 1, units: 5, to: 'shelf' }, { line: 3, units: 1, to: 'shelf' }], refund: 'USD' }], back: [{ act: 'cancelReturn', back: 'zr' }] },
  { name: 'broken goods back, refund in riel, return cancelled', there: [{ act: 'bringBackGoods', name: 'zr', sale: 'S23', lines: [{ line: 3, units: 2, to: 'broken' }], refund: 'KHR' }], back: [{ act: 'cancelReturn', back: 'zr' }] },
  { name: 'goods that do not come back, return cancelled', there: [{ act: 'bringBackGoods', name: 'zr', sale: 'S2', lines: [{ line: 2, units: 1, to: 'nothing' }], refund: 'USD' }], back: [{ act: 'cancelReturn', back: 'zr' }] },
  { name: 'goods back on an unpaid sale, return cancelled', there: [{ act: 'bringBackGoods', name: 'zr', sale: 'S10', lines: [{ line: 1, units: 2, to: 'shelf' }], refund: 'USD' }], back: [{ act: 'cancelReturn', back: 'zr' }] },
  { name: 'an exchange, its goods brought back and the return cancelled', there: [{ act: 'exchange', name: 'zx', sale: 'S23', lines: [{ line: 1, units: 1, to: 'shelf' }], takes: [{ product: 102, units: 1 }], paid: [['Cash', 3.8, 0]] }],
    back: [{ act: 'bringBackGoods', name: 'zxb', sale: 'zx', lines: [{ line: 1, units: 1, to: 'shelf' }], refund: 'USD' }, { act: 'cancelReturn', back: 'zx', takenBack: 'zxb' }] },
  { name: 'goods received, Undo', there: [{ act: 'stockIn', name: 'zi', lines: [{ product: 103, place: 'Shop', units: 6, date: '2027-01-02', cost: 1.7 }, { product: 106, place: 'Shop', units: 4, date: '2026-06-01', cost: 0.4 }] }], back: [{ act: 'undo', of: 'zi' }] },
  { name: 'a delivery corrected, Undo', there: [{ act: 'correctDelivery', name: 'zy', of: 'delivery 2', line: 1, units: 90, cost: 0.2, date: '2026-12-30' }], back: [{ act: 'undo', of: 'zy' }] },
  { name: 'goods added at another cost, taken back', there: [{ act: 'add', name: 'zd', product: 105, place: 'Shop', units: 5, date: '2027-01-02', cost: 12.3456 }], back: [{ act: 'takeBack', of: 'zd' }] },
  { name: 'lost goods, taken back', there: [{ act: 'remove', name: 'zl', product: 105, place: 'Warehouse', units: 2, why: 'Lost' }], back: [{ act: 'takeBack', of: 'zl' }] },
  { name: 'a count that was wrong, taken back', there: [{ act: 'remove', name: 'zl', product: 104, place: 'Shop', units: 9, why: 'Count' }], back: [{ act: 'takeBack', of: 'zl' }] },
  { name: 'a received date set lower (broken), Undo', there: [{ act: 'set', name: 'zs', product: 105, place: 'Shop', date: '2026-09-05', to: 1, why: 'Broken' }], back: [{ act: 'undo', of: 'zs' }] },
  { name: 'a received date set higher, Undo', there: [{ act: 'set', name: 'zs', product: 105, place: 'Shop', date: '2026-09-05', to: 9, why: 'Count' }], back: [{ act: 'undo', of: 'zs' }] },
  { name: 'moved, moved back', there: [{ act: 'move', product: 103, from: 'Shop', to: 'Warehouse', units: 30 }], back: [{ act: 'move', product: 103, from: 'Warehouse', to: 'Shop', units: 30 }] },
  { name: 'moved from three lots, two of them of one date, moved back', there: [{ act: 'move', product: 101, from: 'Shop', to: 'Warehouse', units: 40 }],
    back: [[25, '2026-08-01', 5.3728], [10, '2026-08-01', 5.6], [5, '2026-09-15', 5.5]].map(([units, date, cost]) => ({ act: 'move', product: 101, from: 'Warehouse', to: 'Shop', units, date, cost })) },
  { name: 'moved, Undo', there: [{ act: 'move', name: 'zv', product: 101, from: 'Shop', to: 'Warehouse', units: 40 }], back: [{ act: 'undo', of: 'zv' }] },
  { name: 'moved together, Undo', there: [{ act: 'moveTogether', name: 'zv', from: 'Shop', to: 'Warehouse', lines: [{ product: 101, units: 40 }, { product: 105, units: 3 }] }], back: [{ act: 'undo', of: 'zv' }] },
  { name: 'a count approved, Undo', first: [{ by: 'clerk', act: 'count', name: 'zk', place: 'Shop', lines: [{ product: 105, dates: { '2026-09-05': [4, 2] } }, { product: 106, dates: { '2026-06-01': [48, 50] } }] }],
    there: [{ act: 'approveCount', name: 'zka', count: 'zk', why: { 105: 'Lost', 106: 'Count' } }], back: [{ act: 'undo', of: 'zka' }] },
  { name: 'two products made one, Undo', there: [{ act: 'merge', name: 'zg', keep: 103, gone: 202 }], back: [{ act: 'undo', of: 'zg' }] },
  { name: 'all goods of two products taken off, Undo', there: [{ act: 'clear', name: 'zz', products: [103, 105], why: 'Lost' }], back: [{ act: 'undo', of: 'zz' }] },
  { name: 'an expense, deleted', there: [{ act: 'expense', name: 'ze', usd: 1.75, day: '2027-01-02' }], back: [{ act: 'deleteExpense', of: 'ze' }] },
  { name: 'another rate, the old rate', there: [{ act: 'rate', main: 4100, change: 4050 }], back: [{ act: 'rate', main: 4000, change: 4000 }] },
]
/** The part of the pages that is read before and after a pair: all time, today, the oldest day, the oldest and the open shift. */
const LOOK = (w, url) => !/\/(periods|daily-report)/.test(url) && (['all time', 'both months', 'shift 1', 'shift 6'].includes(w.name) || (w.name === '2027-01-02' && /overview|day-report|sales\/stats|startup/.test(url)) || (w.name === '2026-12-28' && /overview/.test(url)))
async function readAll(shop) {
  const values = new Map(), { world } = shop
  for (const place of PLACES) for (const plain of place.windows.flatMap((name) => WINDOWS[name])) {
    const w = asked(shop, plain), url = place.url(w)
    if (!LOOK(plain, url)) continue
    const answer = await shop.call('GET', url, undefined, { as: 'admin' })
    assert.equal(answer.status, 200, `${url}: ${answer.text.slice(0, 200)}`)
    for (const [path, kind, ours] of place.fields) values.set(`${url} ${words(path, w)}`, { url, field: words(path, w), how: KIND[kind], ours, w, value: KIND[kind].theirs(read(answer.json, path, w)) })
  }
  const products = new Map(world.rows('SELECT * FROM products').map((r) => [r.id, { ...productRow(r), cost_price_usd: Math.round(r.cost_price_usd * 1e4) }]))
  return { values, products }
}
const minutes = (acts, from) => acts.map((a, i) => ({ by: 'admin', ...a, at: `2027-01-02 12:${String(from + i).padStart(2, '0')}` }))
async function thereAndBack(shop, only) {
  const found = []
  let figures = 0
  for (const pair of PAIRS.filter((p) => !only || p.name.includes(only))) await aside(shop, async () => {
    const say = (where, field, theirs, ours, cause = null) => found.push({ where: `there and back, ${pair.name}: ${where}`, field, theirs, ours, made: [], cause })
    const first = minutes(pair.first ?? [], 0), both = [...minutes(pair.there, 20), ...minutes(pair.back, 40)]
    for (const a of first) await perform(shop, a)
    shop.at(END)
    const before = await readAll(shop), then = library([...ACTS, ...first])
    // Read before, between and after on one running shop: an answer that was kept and should have been made new shows as the figure of before.
    const act = async (acts) => { try { for (const a of acts) await perform(shop, a); shop.at(END); return await readAll(shop) } catch (error) { say('refused', 'the act', error.message.slice(0, 400), 'taken'); return null } }
    const between = await act(both.slice(0, pair.there.length)); if (!between) return
    const half = library([...ACTS, ...first, ...both.slice(0, pair.there.length)])
    for (const [url, field, how, ours, w, theirs] of [...between.values.values()].map((v) => [v.url, v.field, v.how, v.ours, v.w, v.value])) {
      const figure = (list) => figureOf(half.get(list), w, ours, how)
      figures += 1
      if (theirs !== figure([])) say(`in between, ${url}`, field, how.show(theirs), how.show(figure([])), causesOf(theirs, figure)?.map((c) => c.id) ?? null)
    }
    const after = await act(both.slice(pair.there.length)); if (!after) return
    const now = library([...ACTS, ...first, ...both])
    for (const [key, { url, field, how, ours, w, value }] of before.values) {
      const change = after.values.get(key).value - value, figure = (list) => figureOf(now.get(list), w, ours, how) - figureOf(then.get(list), w, ours, how)
      figures += 1
      if (change !== figure([])) say(url, field, `${how.show(value)} became ${how.show(value + change)}`, `a change of ${how.show(figure([]))}`, causesOf(change, figure)?.map((c) => c.id) ?? null)
    }
    for (const [id, was] of before.products) for (const name of Object.keys(was)) {
      const is = after.products.get(id)[name], figure = (list) => (name === 'cost_price_usd' ? was[name] : productOf(now.get(list), id)[name])
      figures += 1
      if (is !== was[name]) say(`product ${id}`, name, `${was[name]} became ${is}`, 'as before', causesOf(is, figure)?.map((c) => c.id) ?? null)
    }
    for (const d of compareStock(shop, now.right, { act: 'stock' })) say('stock', d.field, d.theirs, d.ours)
  })
  return { found, figures, pairs: PAIRS.length }
}

// ---------------------------------------------------------------- a sale that was paid, and what is changed afterwards
// Each starts from the finished shop, on Saturday 2 January 2027 with shift 6 open. The sale is Z: 2 at 13.00 and 3 at 0.35, together 27.05; `owed` and `tooMuch` are worked out by hand here, a check of the books themselves.
const LATER = [
  { name: 'not paid, one brought back, the rest paid', acts: [{ ...Z, paid: [], notPaid: true }, { act: 'bringBackGoods', name: 'zr', sale: 'Z', lines: [{ line: 1, units: 1, to: 'shelf' }], refund: 'USD' }, { act: 'pay', name: 'zp', sale: 'Z', paid: [['Cash', 14.05, 0]] }], owed: 0, tooMuch: 0 },
  { name: 'paid with change in riel', acts: [{ ...Z, paid: [['Cash', 40, 0]], change: [0, 51800] }], owed: 0, tooMuch: 0 },
  { name: 'paid, then raised', acts: [Z, { act: 'correct', sale: 'Z', line: 2, price: 5 }], owed: 13.95, tooMuch: 0 },
  { name: 'paid with change, then raised by less than the change', acts: [{ ...Z, paid: [['Cash', 40, 0]], change: [12.95, 0] }, { act: 'correct', sale: 'Z', line: 2, price: 4 }], owed: 10.95, tooMuch: 0 },
  { name: 'paid, raised and lowered again', acts: [Z, { act: 'correct', sale: 'Z', line: 2, price: 5 }, { act: 'correct', sale: 'Z', line: 2, price: 0.35 }], owed: 0, tooMuch: 0 },
  { name: 'paid, then lowered', acts: [Z, { act: 'correct', sale: 'Z', line: 1, fewer: 1 }], owed: 0, tooMuch: 13 },
  { name: 'ten times the total by bank', acts: [{ ...Z, paid: [['ABA', 270.5, 0]] }], owed: 0, tooMuch: 243.45 },
  { name: 'more by bank, the rest given back in cash', acts: [{ ...Z, paid: [['ABA', 30, 0]], change: [2.95, 0] }], owed: 0, tooMuch: 0 },
]
async function changedLater(shop) {
  const found = [], here = (w) => w.name === '2027-01-02' || w.name === 'shift 6'
  let figures = 0
  for (const { name, acts, ...hand } of LATER) await aside(shop, async () => {
    const more = minutes(acts, 0), all = [...ACTS, ...more], own = library(all).right
    for (const act of more) await perform(shop, act)
    shop.at(END); withBot(shop.world)
    for (const [what, usd] of Object.entries(hand)) assert.ok(Math.abs(own[what]('Z') - usd * 1e4) <= 1, `${name}: the books say ${own[what]('Z') / 1e4} ${what}, by hand it is ${usd}`)
    const stored = compareSales(shop, all, ['Z'], ''), pages = await comparePages(shop, all, { only: here }), messages = await comparePages(shop, all, { only: here, places: MESSAGES })
    figures += stored.figures + pages.figures + messages.figures
    for (const d of [...stored.found, ...pages.found, ...messages.found]) found.push({ ...d, where: `${name}: ${d.where}` })
  })
  return { found, figures, cases: LATER.length }
}

// ---------------------------------------------------------------- the report
function report(found, all) {
  const loud = found.filter((d) => !d.cause), by = new Map()
  for (const d of found) if (d.cause) for (const id of d.cause) { if (!by.has(id)) by.set(id, []); by.get(id).push(d) }
  const line = (d) => `${d.where} | ${d.field} | shop ${d.theirs} | books ${d.ours}${d.made.length ? ` | made of ${d.made.slice(0, 12).join('; ')}` : ''}`
  for (const d of loud) console.log(`DIFFERENCE  ${line(d)}`)
  const against = READINGS.filter(({ id, fault }) => fault && by.has(id)).map(({ id }) => `${id} (${by.get(id).length} figures)`)
  if (against.length) console.log(`Accepted until it is mended, against the rule in the books: ${against.join(', ')}`)
  if (all) for (const [id, list] of by) {
    const question = OPEN.find((q) => q.id === id), shown = list.find((d) => d.cause.length === 1) ?? list[0]
    console.log(`\n${question ? 'OPEN QUESTION' : 'ANOTHER WAY OF COUNTING'} ${id}, ${list.length} figures: ${question ? question.question : READINGS.find((x) => x.id === id).words}\n    ${line(shown)}`)
    for (const d of list.filter((x) => x !== shown)) console.log(`    ${line(d)}`)
  }
  return { loud, seen: new Set(by.keys()) }
}
async function main(shop, { part, all, only } = {}) {
  const started = Date.now(), wants = (name) => !part || part === name, found = [], said = []
  const time = () => `${Math.round((Date.now() - started) / 1000)} s`
  await shop.world.run(async () => {
    const diary = await doTheDiary(shop, { compare: wants('acts') })
    if (wants('acts')) { found.push(...diary.found); const sold = compareSales(shop, ACTS, [...diary.own.sales.keys()], ''); found.push(...sold.found, ...compareProducts(shop, ACTS, 'at the end', true)); said.push(`${ACTS.length} acts, ${diary.figures + sold.figures} stored figures`) }
    if (wants('pages')) { const pages = await comparePages(shop, ACTS); found.push(...pages.found); said.push(`${pages.places} pages, ${pages.figures} figures`) }
    if (wants('receipts')) { const paper = await compareReceipts(shop, ACTS); found.push(...paper.found); said.push(`${paper.receipts} receipts, ${paper.figures} figures`) }
    if (wants('messages')) {
      const messages = await aside(shop, async () => { withBot(shop.world); return comparePages(shop, ACTS, { places: MESSAGES }) })
      found.push(...messages.found); said.push(`${messages.places} messages, ${messages.figures} figures`)
      for (const { fields } of MESSAGES) for (const [[step]] of fields) assert.ok(LINES_SEEN.has(step.line), `no message says ${step.line}`)
    }
    if (wants('later')) { const later = await changedLater(shop); found.push(...later.found); said.push(`${later.cases} changes after payment, ${later.figures} figures`) }
    if (wants('controls')) { await controls(shop); said.push(`${PLANTS.length} controls`) }
    if (wants('back')) { const back = await thereAndBack(shop, only); found.push(...back.found); said.push(`${back.pairs} pairs there and back, ${back.figures} figures`) }
  })
  const { loud, seen } = report(found, all)
  if (!part && !only) for (const { id } of READINGS) if (!seen.has(id)) console.log(`The shop no longer counts as ${id} says: take it out of READINGS`)
  const failed = loud.length > 0
  console.log(`\n${failed ? 'FAIL' : 'PASS'} one figure everywhere: ${said.join(', ')}; ${loud.length} differences, ${found.length - loud.length} figures counted another way, ${time()}`)
  return !failed
}

/** The control for answers that are kept: in a shop where no save makes them new, a sale and its cancellation must show as differences. */
async function keptTooLong() {
  const shop = await createExactShop({ wholeClock: true, sourceEdits: { bundle: [[/async function bumpVersions\(\w+, \w+\) \{/, (line) => `${line} return;`]] } })
  await shop.world.run(async () => {
    await doTheDiary(shop, {})
    assert.ok((await thereAndBack(shop, 'a sale, cancelled')).found.some((d) => !d.cause), 'the comparison does not see an answer that is kept too long')
  })
  shop.world.dispose()
}

module.exports = { main, PLACES, WINDOWS, comparePages, compareSales, compareStock, doTheDiary, thereAndBack, library, aside, minutes, PAIRS, END }
if (require.main === module) {
  (async () => {
    const shop = await createExactShop({ wholeClock: true, bindings: { TELEGRAM_BOT_TOKEN: BOT.token } })
    const well = await main(shop, given)
    shop.world.dispose()
    if (!given.part || given.part === 'controls') { await keptTooLong(); console.log('PASS an answer that is kept too long is seen') }
    if (!well) process.exitCode = 1
  })().catch((error) => { console.error(error); process.exitCode = 1 })
}
