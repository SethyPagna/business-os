'use strict'
// The change an exchange window shows is the change the Worker records: whole and odd amounts, at the rates 4,000, 4,080 and 4,100.
const assert = require('node:assert/strict')
const path = require('node:path')
const { buildSync } = require('esbuild')

const load = (file) => {
  const mod = { exports: {} }
  const code = buildSync({ entryPoints: [path.join(__dirname, '..', '..', file)], bundle: true, write: false, format: 'cjs', platform: 'node', logLevel: 'error' }).outputFiles[0].text
  new Function('exports', 'module', 'require', code)(mod.exports, mod, require)
  return mod.exports
}
const server = load('cloudflare/src/lib/returnExchange.ts')
const screen = load('frontend/src/components/returns/helpers/returnExchange.ts')
const { roundMoney2 } = load('frontend/src/utils/moneyPrecision.ts')

const quote = (rate, change, total, refund) => server.buildExchangeQuoteV1({
  saleId: 1, exchangeRate: rate, changeRateSetting: String(change), refundUsd: refund, owedReductionUsd: 0, notPaid: false,
  pricing: { lines: [], subtotal_usd: total, calculated_total_usd: total, rounding_adjustment_usd: 0, total_usd: total, total_khr: 0 },
})

function compare(q, rows, change, currency) {
  const overpaid = screen.exchangeOverpaymentUsd(rows, q)
  const settled = server.settleExchange({
    totalUsd: q.total_usd, creditUsd: q.credit_usd, cashMethod: 'Cash', payment: screen.exchangePaymentBody(rows, q, ['Cash'], currency),
    exchangeRate: q.exchange_rate, changeRateSetting: String(change), notPaid: false,
  }).change
  const at = JSON.stringify({ rate: q.exchange_rate, change, total: q.total_usd, refund: q.refund_usd, rows, currency })
  if (currency === 'KHR') assert.equal(screen.changeRielRoundedDown(overpaid, q.change_exchange_rate), settled.changeKhr, at)
  else assert.equal(roundMoney2(overpaid), settled.changeUsd, at) // as the window shows dollars
}

// The case as reported: $1.00 due, 5,000 riel paid at 4,100 is 900 riel back.
const reported = quote(4100, 4100, 6, 5)
const paid = [{ id: 'a', method: 'Cash', usd: '', khr: '5000' }]
assert.equal(screen.changeRielRoundedDown(screen.exchangeOverpaymentUsd(paid, reported), 4100), 900)
compare(reported, paid, 4100, 'KHR')

let seed = 20261229
const random = (below) => { seed = (seed * 48271) % 2147483647; return seed % below }
const RATES = [4000, 4080, 4100]
let cases = 0
for (let i = 0; i < 12000; i += 1) {
  const rate = RATES[random(3)], change = RATES[random(3)]
  const refund = (random(2) ? random(60) * 100 : random(6000)) / 100
  const give = i % 4 === 0
  const net = (random(2) ? (1 + random(40)) * 100 : 1 + random(4000)) / 100
  const total = give ? random(Math.round(refund * 100) + 1) / 100 : Math.round((refund + net) * 100) / 100
  const q = quote(rate, change, total, give && i % 8 === 0 ? Math.round((refund + random(100) / 10000) * 10000) / 10000 : refund)
  const rows = []
  if (q.net_usd > 0) {
    const inRiel = Math.ceil(q.net_usd * rate / 100) * 100 + random(80) * 100
    const inUsd = Math.ceil(q.net_usd) + random(20)
    if (i % 3 === 0) rows.push({ id: 'a', method: 'Cash', usd: String(inUsd), khr: '' })
    else if (i % 3 === 1) rows.push({ id: 'a', method: 'Cash', usd: '', khr: String(inRiel) })
    else rows.push({ id: 'a', method: 'Cash', usd: String(random(10)), khr: String(inRiel) })
  }
  for (const currency of ['KHR', 'USD']) { compare(q, rows, change, currency); cases += 1 }
}
assert.ok(cases >= 5000)
console.log(`PASS the window and the record give the same change in ${cases} cases`)
