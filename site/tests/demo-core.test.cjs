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

if (failed) { console.log(failed + ' demo core check(s) failed'); process.exit(1) }
console.log('demo core checks passed')
