// The change typed at the till is compared with what is owed before the order is sent. The Worker refuses the same amounts after it, and that refusal
// used to lock the order (change 3 on 10 - 7.50; a riel box that was only touched was sent as "0 handed back").
// The page's rule must give the Worker's answer for every amount: a stricter page would stop a sale the Worker takes, a looser one sends a refusal.
// Mutants killed (each turns one assertion red):
//   the riel remainder is allowed up to and including 100              -> "the page and the Worker agree"
//   half a cent over is allowed for riel too                           -> "the page and the Worker agree"
//   the change rate is replaced by the sale rate                       -> "the page and the Worker agree"
//   an emptied box counts as typed                                     -> "boxes that were touched and left empty say nothing"
import assert from 'node:assert/strict'
import { buildSync } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { changeMatchesOverpay, changeWasTyped, typedChangeAmounts } from '../src/components/pos/posActualChange.ts'
import { nativeChangeAmounts } from '../src/utils/moneyPrecision.ts'

const bundled = buildSync({ entryPoints: [fileURLToPath(new URL('../../cloudflare/src/lib/nativeSaleChange.ts', import.meta.url))], bundle: true, write: false, format: 'cjs', platform: 'neutral' }).outputFiles[0].text
const worker = { exports: {} as { planNativeSaleChange: (input: Record<string, unknown>) => unknown; NativeSaleChangeValidationError: new () => Error } }
new Function('module', 'exports', bundled)(worker, worker.exports)

type Case = { usd: number; khr: number; paidUsd: number; paidKhr: number; totalUsd: number; exchangeRate: number; changeExchangeRate: number }
function workerAnswer(input: Case): boolean {
  try {
    worker.exports.planNativeSaleChange({ actualIntent: true, rawChangeUsd: input.usd, rawChangeKhr: input.khr, amountPaidUsd: input.paidUsd, amountPaidKhr: input.paidKhr,
      totalUsd: input.totalUsd, exchangeRate: input.exchangeRate, changeExchangeRate: input.changeExchangeRate, fallbackChangeUsd: 0, fallbackChangeKhr: 0 })
    return true
  } catch (error) {
    assert.equal((error as { code?: string }).code, 'invalid_actual_change_total', `${JSON.stringify(input)}: ${String(error)}`)
    return false
  }
}

let agreed = 0, taken = 0
function compare(input: Case): void {
  const expected = workerAnswer(input)
  assert.equal(changeMatchesOverpay(input), expected, `the page and the Worker agree: ${JSON.stringify(input)}`)
  agreed += 1
  if (expected) taken += 1
}

// The two orders that were locked, and the right change for them.
const sold = { paidUsd: 10, paidKhr: 0, totalUsd: 7.5, exchangeRate: 4100, changeExchangeRate: 4100 }
for (const [usd, khr, right] of [[3, 0, false], [0, 0, false], [0, 2000, false], [2.5, 0, true], [0, 10200, true], [0, 10300, false], [1, 6100, true], [2.51, 0, false]] as const) {
  compare({ ...sold, usd, khr })
  assert.equal(changeMatchesOverpay({ ...sold, usd, khr }), right, `$${usd} and ${khr} riel on 10 - 7.50`)
}
// Around every edge: exact, one step short, one step over, for a grid of totals, payments and rates (also a separate change rate and one with decimals).
for (const [exchangeRate, changeExchangeRate] of [[4100, 4100], [4100, 4000], [4000, 4100], [4087.5, 4087.5], [4020, 3999.99], [1, 1]]) {
  for (const totalUsd of [0, 0.01, 1.23, 4.75, 7.5, 9.99, 100, 12345.67]) {
    for (const [extraUsd, paidKhr] of [[0, 0], [0.01, 0], [0.5, 0], [2.5, 0], [5, 0], [0, 100], [0, 150], [0, 12300], [1.5, 20000]]) {
      const paidUsd = Math.round((totalUsd + extraUsd) * 100) / 100
      const due = nativeChangeAmounts({ paidUsd, paidKhr, payableUsd: totalUsd, exchangeRate, changeExchangeRate })
      const riel = Math.floor(due.changeKhr / 100) * 100
      for (const usd of [due.changeUsd, due.changeUsd - 0.01, due.changeUsd + 0.01, due.changeUsd - 0.02, due.changeUsd + 1, 0]) {
        for (const khr of [0, 100, riel, riel - 100, riel + 100]) {
          if (usd < 0 || khr < 0) continue
          compare({ usd: Math.round(usd * 100) / 100, khr, paidUsd, paidKhr, totalUsd, exchangeRate, changeExchangeRate })
        }
      }
      // A mix: part in dollars, the rest in riel.
      const half = Math.floor(due.changeUsd * 50) / 100
      for (const step of [-100, 0, 100]) compare({ usd: half, khr: Math.max(0, Math.floor((due.changeUsd - half) * changeExchangeRate / 100) * 100 + step), paidUsd, paidKhr, totalUsd, exchangeRate, changeExchangeRate })
    }
  }
}
// And amounts nobody chose.
let seed = 20261227
const random = (limit: number) => { seed = (seed * 48271) % 2147483647; return seed % limit }
for (let index = 0; index < 4000; index += 1) {
  const paidUsd = random(20000) / 100, paidKhr = random(3) ? 0 : random(2000) * 50, exchangeRate = 3900 + random(400) + random(4) / 4, changeExchangeRate = random(2) ? exchangeRate : 3900 + random(400)
  const totalUsd = random(3) ? Math.round((paidUsd + paidKhr / exchangeRate) * random(101)) / 100 : random(20000) / 100
  const owed = Math.max(0, paidUsd + paidKhr / exchangeRate - totalUsd)
  const usd = random(3) ? Math.max(0, Math.round(owed * 100) + random(5) - 2) / 100 : 0
  compare({ usd, khr: Math.max(0, Math.round((owed - usd) * changeExchangeRate / 100) + random(5) - 2) * 100, paidUsd, paidKhr, totalUsd, exchangeRate, changeExchangeRate })
}
assert.ok(agreed > 10_000 && taken > 1_000 && agreed - taken > 1_000, `both answers were met often: ${taken} taken, ${agreed - taken} refused`)
console.log(`PASS the page and the Worker agree on ${agreed} changes (${taken} right, ${agreed - taken} wrong)`)

assert.equal(changeWasTyped({ changeIsActual: true, changeGivenUsd: '', changeGivenKhr: '  ' }), false, 'boxes that were touched and left empty say nothing')
assert.equal(changeWasTyped({ changeIsActual: true, changeGivenUsd: '0', changeGivenKhr: '' }), true, 'a typed 0 is an answer')
assert.equal(changeWasTyped({ changeIsActual: false, changeGivenUsd: '2.50', changeGivenKhr: '' }), false, 'the computed fill is not typed')
assert.equal(changeWasTyped({ changeGivenUsd: '', changeGivenKhr: '' }), false)
assert.deepEqual(typedChangeAmounts({ changeGivenUsd: ' 10.075 ', changeGivenKhr: '' }), { usd: 10.08, khr: 0 })
assert.deepEqual(typedChangeAmounts({ changeGivenUsd: '1.2301', changeGivenKhr: '199' }), { usd: 1.23, khr: 100 })
for (const wrong of ['-0.0000001', 'abc', '1e999']) assert.throws(() => typedChangeAmounts({ changeGivenUsd: wrong, changeGivenKhr: '' }), wrong)
assert.throws(() => typedChangeAmounts({ changeGivenUsd: '', changeGivenKhr: '-1' }))
console.log('PASS only text in a box is a typed change')
