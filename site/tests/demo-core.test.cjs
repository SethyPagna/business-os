'use strict'
const path = require('node:path')

const corePath = path.resolve(process.argv[2] || path.join(__dirname, '..', 'demo-core.js'))
const core = require(corePath)
const products = [{ id: 'a', price: 202.4 }, { id: 'b', price: 3.68 }]

let failed = 0
const check = (name, ok, detail) => {
  if (ok) console.log('ok   ' + name)
  else { failed += 1; console.log('FAIL ' + name + (detail ? ': ' + detail : '')) }
}
const safe = (fn) => { try { return fn() } catch (e) { return 'threw ' + e.message } }

const line = (pid, qty, ld) => ({ pid, qty, ld })

check('line discount over the limit applies nothing',
  safe(() => core.lineOffCents(line('a', 1, { type: 'usd', value: '250' }), products)) === 0)
check('line discount within the limit applies in full',
  safe(() => core.lineOffCents(line('a', 1, { type: 'usd', value: '150' }), products)) === 15000)
check('switching a line discount from $ to % re-validates: 150% applies nothing',
  safe(() => core.lineOffCents(line('a', 1, { type: 'pct', value: '150' }), products)) === 0)
check('a fixed line discount is per unit, so a quantity drop never makes it exceed the price',
  safe(() => core.lineOffCents(line('b', 2, { type: 'usd', value: '3' }), products)) === 600
  && safe(() => core.lineOffCents(line('b', 1, { type: 'usd', value: '3' }), products)) === 300)
check('over-limit line discount is flagged for the red state',
  safe(() => core.lineDiscBad(368, { type: 'usd', value: '10' })) === true
  && safe(() => core.lineDiscBad(368, { type: 'usd', value: '3' })) === false
  && safe(() => core.lineDiscBad(368, { type: 'pct', value: '150' })) === true)
check('over-limit line discount leaves the cart total at list price',
  safe(() => core.cartTotals([line('b', 2, { type: 'usd', value: '10' })], { type: 'usd', value: '' }, products).total) === 736)

check('riel discount converts without rewriting what was typed: 100 and 4000 riel',
  safe(() => core.khrToUsd('100')) === '0.0250' && safe(() => core.khrToUsd('4000')) === '1.0000'
  && safe(() => core.khrToUsd('')) === '')

const ymd = { y: 2026, m: 12, d: 22 }
const sale = (ago, lines, total) => ({ ago, ymd: core.addDays(ymd, -ago), time: '10:00:00', lines, gross: total, off: 0, total, status: 'completed', method: 'cash' })
const rep = safe(() => core.report([sale(0, [['b', 2, 200]], 536), sale(1, [['b', 1, 0]], 368)], 'today', ymd, null))
check('report item discounts count line discounts, and total sales is the value before them',
  rep && rep.itemDisc === 200 && rep.totalSales === 736 && rep.net === 536, JSON.stringify(rep && [rep.itemDisc, rep.totalSales, rep.net]))

const year = safe(() => core.report([sale(0, [['b', 1, 0]], 368), sale(100, [['b', 1, 0]], 368), sale(300, [['b', 1, 0]], 368)], 'thisyear', ymd, null))
check('This Year is bucketed by month, not by day',
  year && Array.isArray(year.series) && year.series.length === 12 && year.series.reduce((t, s) => t + s.cents, 0) === 1104,
  year && year.series ? year.series.length + ' buckets' : String(year))

const mixed = (() => {
  const sp = core.saleTotals({ lines: [['b', 2, 100]], disc: { type: 'usd', value: '0.50', mem: 100 }, fee: 200 }, products)
  return Object.assign({ ago: 0, ymd: core.addDays(ymd, 0), time: '10:00:00', status: 'completed', method: 'cash', methods: ['cash', 'card'], pay: { usd: sp.total, khr: 0 }, lines: [['b', 2, 100]], disc: { type: 'usd', value: '0.50', mem: 100 } }, sp, { fee: 200 })
})()
const part = (() => {
  const sp = core.saleTotals({ lines: [['b', 1, 0]], disc: null, fee: 0 }, products)
  return Object.assign({ ago: 0, ymd: core.addDays(ymd, 0), time: '11:00:00', status: 'notpaid', method: 'cash', methods: ['cash'], pay: { usd: 150, khr: 0 }, lines: [['b', 1, 0]], disc: null }, sp)
})()
const rec = safe(() => core.report([mixed, part], 'today', ymd, null))
check('a sale with a line discount, cart discount, membership, delivery fee and two payments reconciles',
  rec && rec.totalSales === 1104 && rec.itemDisc === 100 && rec.storeDisc === 50 && rec.memberDisc === 100
  && rec.net === 486 + 368 && rec.revenue === 486 + 368, JSON.stringify(rec && [rec.totalSales, rec.itemDisc, rec.storeDisc, rec.memberDisc, rec.net, rec.revenue]))
check('collected counts the delivery fee on a paid sale and only the deposit on a Not Paid sale',
  rec && rec.collected === 686 + 150 && rec.unpaid === 368, JSON.stringify(rec && [rec.collected, rec.unpaid]))
check('the amount still owed is the total less the deposit on a Not Paid sale, not the whole sale (Sales.tsx:2027 not_paid_owed)',
  rec && rec.owed === 368 - 150 && rec.unpaid === 368, JSON.stringify(rec && [rec.owed, rec.unpaid]))
check('every payment method row adds up to revenue and to collected, and a split payment is one row',
  rec && Array.isArray(rec.methods) && rec.methods.reduce((t, m) => t + m.cents, 0) === rec.revenue
  && rec.methods.reduce((t, m) => t + m.collected, 0) === rec.collected
  && rec.methods.some((m) => m.key === 'cash+card' && m.cents === 486 && m.collected === 686)
  && rec.methods.some((m) => m.key === 'cash' && m.cents === 368 && m.collected === 150), JSON.stringify(rec && rec.methods))
check('the chart adds up to revenue, which leaves the delivery fee out',
  rec && rec.series.reduce((t, s) => t + s.cents, 0) === rec.revenue)
check('the delivery fee the customer paid is a profit term, not revenue', rec && rec.deliv === 200 && rec.profit === rec.revenue + 200, JSON.stringify(rec && [rec.deliv, rec.profit]))
const over = core.saleTotals({ lines: [['b', 1, 0]], disc: { type: 'usd', value: '', mem: 500 }, fee: 0 }, products)
const overRep = safe(() => core.report([Object.assign({ ago: 0, ymd, time: '09:00:00', status: 'completed', method: 'cash', lines: [['b', 1, 0]], disc: null }, over)], 'today', ymd, null))
check('a membership discount larger than the receipt is floored at zero and the floor is shown, so net sales still add up',
  over.total === 0 && overRep && overRep.net === 0 && overRep.floor === 132 && overRep.totalSales - overRep.itemDisc - overRep.storeDisc - overRep.memberDisc + overRep.floor === overRep.net,
  JSON.stringify(overRep && [overRep.net, overRep.floor]))

const pay = (method, usd, khr) => ({ method, usd, khr: khr || '' })
const t1 = safe(() => core.tenderOf([pay('cash', '4.00'), pay('card', '3.00')], 686))
check('split payment: two methods add up and the change is the excess', t1.paid === 700 && t1.covers === true && t1.chg === 14, JSON.stringify(t1))
const t2 = safe(() => core.tenderOf([pay('cash', '2.00')], 686))
check('a payment below the total does not cover it and reports what is short', t2.covers === false && t2.short === 486, JSON.stringify(t2))
const t3 = safe(() => core.tenderOf([pay('cash', '6.00', '4000')], 686))
check('dollars plus riel are summed at the rate and the change comes back in whole 100 riel for cash', t3.paid === 700 && t3.chg === 14 && t3.chgKhr === 560 && t3.cashChgKhr === 500, JSON.stringify(t3))
const t4 = safe(() => core.tenderOf([pay('cash', '', '150')], 686))
check('cash riel must be a multiple of 100', t4.bad === true && t4.covers === false, JSON.stringify(t4))

check('membership units are capped by the points balance only, not by the receipt',
  safe(() => core.redeemUnits(950, 5)) === 5 && safe(() => core.redeemUnits(950, 99)) === 9 && safe(() => core.redeemUnits(50, 3)) === 0 && safe(() => core.redeemUnits(950, -2)) === 0)
check('a redeemed unit spends 100 points and the sale earns one point per dollar, none when Not Paid',
  safe(() => core.pointsAfterSale(950, 3, 368, true)) === 653.68 && safe(() => core.pointsAfterSale(950, 3, 368, false)) === 650)
const memo = safe(() => core.cartTotals([line('b', 1)], { type: 'usd', value: '', mem: 500 }, products))
check('units worth more than the receipt discount the full amount and the payable total stops at zero', memo.off === 500 && memo.mem === 500 && memo.total === 0, JSON.stringify(memo))

const fee = safe(() => core.cartTotals([line('b', 1)], { type: 'usd', value: '', fee: 250 }, products))
check('a customer-paid delivery fee is added to the total and is not part of the discount base', fee.fee === 250 && fee.total === 618 && fee.gross === 368 && fee.off === 0, JSON.stringify(fee))
const fee2 = safe(() => core.saleTotals({ lines: [['b', 1, 0]], disc: { type: 'pct', value: '50' }, fee: 100 }, products))
check('a saved sale keeps the fee on top of its discounted total', fee2.total === 184 + 100 && fee2.fee === 100, JSON.stringify(fee2))

check('line price: a typed price replaces the list price, a saved price is read back, a missing one falls back',
  core.unitOf({ pid: 'b', price: 300 }, products) === 300 && core.unitOf({ pid: 'b' }, products) === 368
  && core.saleUnit(['b', 1, 0, 300], products) === 300 && core.saleUnit(['b', 1, 0], products) === 368)
check('a percent line discount is taken from the typed price',
  safe(() => core.lineOffCents({ pid: 'b', qty: 2, price: 300, ld: { type: 'pct', value: '10' } }, products)) === 60)
const pctCap = safe(() => core.cartTotals([line('b', 1)], { type: 'pct', value: '150' }, products))
check('a cart percent above 100 calculates as 100 and is not an error', pctCap.off === 368 && pctCap.total === 0 && core.discountTooBig(368, { type: 'pct', value: '150' }) === false, JSON.stringify(pctCap))

const hist = safe(() => {
  const hs = core.histNew()
  core.histPush(hs, { kind: 'delete', cid: 'a', name: 'Del' })
  core.histPush(hs, { kind: 'edit', cid: 'b', name: 'Edit' })
  const log = []
  log.push(core.histUndo(hs).kind, core.histUndo(hs).kind)
  log.push(core.histRedo(hs).kind)
  const afterRedo = core.histUndo(hs).kind
  core.histRedo(hs)
  core.histPush(hs, { kind: 'add', cid: 'c', name: 'New' })
  return { log, afterRedo, redoLeft: hs.redo.length, undoNow: hs.undo.map((e) => e.kind), none: core.histRedo(hs), ids: hs.undo.map((e) => e.id) }
})
check('history keeps a redo stack like the real one: undo takes the newest done action, redo re-applies the one undone last, and Undo after a redo takes the redone action',
  hist && hist.log && hist.log.join() === 'edit,delete,delete' && hist.afterRedo === 'delete', JSON.stringify(hist && hist.log))
check('a new action clears what could be redone, and every entry keeps its own id',
  hist && hist.undoNow && hist.redoLeft === 0 && hist.none === null && hist.undoNow.join() === 'delete,add' && new Set(hist.ids).size === 2, JSON.stringify(hist))
const inv = safe(() => ({ a: core.invoiceOf(mixed), b: core.invoiceOf(part) }))
check('the invoice list owes exactly what the report says is still owed (same rule for a Not Paid sale with a deposit)',
  inv && inv.b && inv.b.owed === rec.owed && inv.a.owed === 0 && inv.b.state === 'owed' && inv.a.state === 'paid', JSON.stringify(inv))

if (failed) { console.log(failed + ' demo core check(s) failed'); process.exit(1) }
console.log('demo core checks passed')
