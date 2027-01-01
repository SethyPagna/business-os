// How a refund is paid back: the page's check gives the Worker's answer (cloudflare/src/lib/refundParts.ts) for the same parts, the first line needs no tap,
// and what is sent, released and asked again is what the Worker expects.
// Mutants killed (each turns one assertion red):
//   the rate of the sale is replaced by 4,000                          -> "the page and the Worker agree"
//   a cash riel part is not checked for whole hundreds                 -> "the page and the Worker agree"
//   the first line is always in dollars                                -> "paid in riel, refunded in riel"
//   the refund credit of an exchange counts as a method                -> "the credit of an exchange is no method"
//   a refused refund keeps the saved request                           -> "a refund the Worker refused is released"
import assert from 'node:assert/strict'
import { buildSync } from 'esbuild'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { initialRefundRows, refundBalance, refundInRiel, refundIssueCode, refundPartsBody, refundPartsIssue, salePaidParts } from '../src/components/returns/helpers/refundParts.ts'
import { refundMethodNames, refundPartsText, refundsAsked, storedRefundParts } from '../src/components/returns/helpers/refundPartsText.ts'
import { releaseRefusedReturnRequest } from '../src/components/returns/helpers/returnCashShiftRefusal.ts'
import { returnRefusalText } from '../src/components/returns/helpers/returnRefusalError.ts'
import { rowsWithMethod, type SettlementRow } from '../src/components/sales/saleSettlement.ts'

const path = (file: string) => fileURLToPath(new URL(file, import.meta.url))
const bundled = buildSync({ entryPoints: [path('../../cloudflare/src/lib/refundParts.ts')], bundle: true, write: false, format: 'cjs', platform: 'neutral' }).outputFiles[0].text
const worker = { exports: {} as { checkRefundParts: (input: Record<string, unknown>) => unknown } }
new Function('module', 'exports', bundled)(worker, worker.exports)

const shop = { configured: ['Cash', 'ABA', 'Wing'], kinds: {} }
const row = (method: string, usd: number | string, khr: number | string = '', id = `settlement-${method}`): SettlementRow => ({ id, method, usd: String(usd), khr: String(khr) })
const workerCode = (rows: SettlementRow[], dueUsd: number, rate: number): string | null => {
  try {
    worker.exports.checkRefundParts({ dueUsd, rate, parts: refundPartsBody(rows, shop.configured), methods: shop.configured, kinds: {} })
    return null
  } catch (error) { return (error as { code: string }).code }
}

let agreed = 0, taken = 0
const compare = (rows: SettlementRow[], dueUsd: number, rate: number) => {
  const issue = refundPartsIssue(rows, { dueUsd, rate }, shop)
  const expected = workerCode(rows, dueUsd, rate)
  assert.equal(issue && refundIssueCode(issue), expected, `the page and the Worker agree: ${JSON.stringify({ rows, dueUsd, rate })}`)
  agreed += 1
  if (!expected) taken += 1
}
for (const rate of [4100, 4080, 4000, 4087.5]) for (const due of [0, 0.01, 0.02, 1, 3.68, 10, 12.5, 25, 99.995, 1234.56]) {
  const cents = Math.round(due * 100) / 100
  for (const step of [-1, -0.01, 0, 0.01, 1]) if (cents + step >= 0) {
    compare([row('ABA', (cents + step).toFixed(2))], due, rate)
    compare([row('Cash', (cents + step).toFixed(2))], due, rate)
  }
  for (const method of ['Cash', 'ABA']) for (const step of [-150, -100, -50, 0, 50, 100]) {
    const riel = Math.floor(due * rate / 100) * 100 + step
    if (riel >= 0) compare([row(method, '', riel)], due, rate)
    const half = Math.floor(due * 50) / 100
    const rest = Math.floor((due - half) * rate / 100) * 100 + step
    if (rest >= 0) compare([row('ABA', half.toFixed(2)), row(method, '', rest, 'settlement-2')], due, rate)
  }
}
compare([row('Card', 10)], 10, 4100)
compare([], 10, 4100)
assert.ok(agreed > 800 && taken > 100 && agreed - taken > 300, `both answers were met often: ${taken} of ${agreed}`)

// The usual case needs no tap: one line, the whole amount, by the method the sale was paid with.
const ten = { dueUsd: 10, rate: 4100 }
const paid = (details: unknown, method = '') => salePaidParts({ payment_details: details, payment_method: method })
assert.deepEqual(initialRefundRows(ten, paid('[{"method":"aba","amount_usd":25,"amount_khr":0}]'), shop), [{ id: 'settlement-new', method: 'ABA', usd: '10.00', khr: '' }], 'the name the shop uses now')
assert.deepEqual(initialRefundRows(ten, paid([{ method: 'Cash', amount_usd: 0, amount_khr: 102500 }]), shop)[0], { id: 'settlement-new', method: 'Cash', usd: '', khr: '41000' }, 'paid in riel, refunded in riel')
assert.equal(initialRefundRows({ dueUsd: 3.68, rate: 4100 }, paid([{ method: 'Cash', amount_khr: 15100 }]), shop)[0].khr, '15000', 'whole 100 riel notes')
assert.equal(initialRefundRows(ten, paid([{ method: 'Cash', amount_usd: 3 }, { method: 'ABA', amount_usd: 0, amount_khr: 41000 }]), shop)[0].method, 'ABA', 'the larger part')
assert.equal(initialRefundRows(ten, paid([{ method: 'Cash', amount_usd: 50, refund_credit: true }, { method: 'Wing', amount_usd: 1 }]), shop)[0].method, 'Wing', 'the credit of an exchange is no method')
assert.equal(initialRefundRows(ten, paid(null, 'Wing + Cash'), shop)[0].method, 'Wing', 'an old sale has only the summary')
assert.equal(initialRefundRows(ten, paid('[{"method":"Card","amount_usd":25}]'), shop)[0].method, 'Cash', 'a method the shop no longer uses')
for (const details of ['[{"method":"ABA","amount_usd":25}]', '[{"method":"Cash","amount_khr":102500}]']) for (const dueUsd of [0.01, 0.5, 3.68, 10, 12.34]) {
  const due = { dueUsd, rate: 4100 }
  assert.equal(refundPartsIssue(initialRefundRows(due, paid(details), shop), due, shop), null, `the first line can be saved as it stands: ${details} ${dueUsd}`)
}
assert.deepEqual([initialRefundRows({ dueUsd: 0, rate: 4100 }, paid(null, 'Cash'), shop), refundPartsBody([], shop.configured), refundPartsIssue([], { dueUsd: 0, rate: 4100 }, shop)], [[], [], null], 'only the debt is lowered: an empty list')

// Another method is one tap, riel is one tap.
const first = initialRefundRows(ten, paid(null, 'Cash'), shop)
assert.deepEqual(rowsWithMethod(first, 'ABA', { totalUsd: 10, exchangeRate: 4100, moneyPrecisionVersion: 1 }, 'settlement-2').map(({ method, usd }) => [method, usd]), [['ABA', '10.00']])
assert.deepEqual(refundInRiel(first, ten, {})?.rows.map(({ usd, khr }) => [usd, khr]), [['', '41000']], 'all of it in riel')
const five = refundInRiel([row('Cash', '5')], ten, {})
assert.deepEqual([five?.khr, five?.rows.map(({ usd, khr }) => [usd, khr])], [20500, [['5', '20500']]], '$5 and the rest in riel')
assert.equal(refundPartsIssue(five!.rows, ten, shop), null)
assert.deepEqual(refundInRiel([row('ABA', '5'), row('Cash', '', '')], ten, {})?.rows.map(({ usd, khr }) => [usd, khr]), [['5', ''], ['', '20500']], 'into the empty line')
assert.equal(refundInRiel([row('Cash', '11')], ten, {}), null)
assert.deepEqual([refundBalance([row('Cash', '4')], ten), refundBalance([row('Cash', '12')], ten).leftUsd], [{ leftUsd: 6, matches: false }, -2])

// What is stored, in words; an old return says nothing.
const usd = (value: number) => `$${value.toFixed(2)}`, khr = (value: number) => `${value}៛`
const stored = '[{"method":"ABA","amount_usd":5,"amount_khr":0,"cash":0},{"method":"Cash","amount_usd":0,"amount_khr":20500,"cash":1}]'
assert.equal(refundPartsText(storedRefundParts(stored), usd, khr), '$5.00 (ABA) + 20500៛ (Cash)')
assert.deepEqual([storedRefundParts(null), storedRefundParts(undefined), storedRefundParts('[]'), storedRefundParts('not a list')], [null, null, [], null])
assert.equal(refundPartsText(null, usd, khr), '')
assert.deepEqual([refundMethodNames(storedRefundParts(stored)), refundMethodNames(null), refundMethodNames([{ method: 'ABA', amount_usd: 1, amount_khr: 0 }, { method: 'ABA', amount_usd: 2, amount_khr: 0 }])], ['ABA + Cash', '', 'ABA'])

// A refusal: the saved request is released, the cashier reads a sentence, and a changed amount asks for the methods.
for (const code of ['return_refund_parts_total', 'return_refund_method', 'return_refund_parts_invalid', 'riel_cash_not_hundreds']) {
  let cleared = 0
  assert.equal(await releaseRefusedReturnRequest({ code }, { pending: {} as never, recovery: undefined }, async () => { cleared += 1 }), true, `a refund the Worker refused is released: ${code}`)
  assert.equal(cleared, 1)
}
for (const code of ['return_refund_parts_total', 'return_refund_method', 'return_refund_parts_invalid', 'return_refund_parts_exchange', 'return_refund_amount_changed', 'riel_cash_not_hundreds']) {
  for (const pack of ['en', 'km']) {
    const words = JSON.parse(fs.readFileSync(path(`../src/lang/${pack}.json`), 'utf8')) as Record<string, string>
    assert.equal(returnRefusalText({ code }, (key) => words[key] ?? ''), words[code], `${pack} ${code}`)
    assert.ok(words[code], `${pack} ${code}`)
  }
}
const asked = { code: 'return_refund_amount_changed', refunds: [{ id: 7, return_number: 'RET-7', due_usd: 5, was_usd: 10, exchange_rate: 4100 }] }
assert.deepEqual(refundsAsked(asked), asked.refunds)
assert.deepEqual([refundsAsked({ ...asked, code: 'other' }), refundsAsked({ code: asked.code }), refundsAsked(null)], [null, null, null])

// The windows send the parts and none is saved with parts that do not add up.
const source = (file: string) => fs.readFileSync(path(`../src/components/returns/${file}`), 'utf8')
const windowSource = source('NewReturnModal.tsx')
assert.equal(windowSource.match(/\.\.\.refundBody,/g)?.length, 2, 'both ways a return is saved name the methods')
assert.match(windowSource, /asksRefundMethods = !!foundSale && replacements\.length === 0/, 'an exchange names none')
assert.match(windowSource, /disabled=\{[^}]*!!refundIssue/)
assert.match(source('EditReturnModal.tsx'), /refundsAsked\(error\)/)
assert.doesNotMatch(source('EditReturnModal.tsx'), /useEffect\(\(\) => [^{\n]*scrollIntoView/, 'scrollIntoView answers with a promise in newer browsers: returned from an effect it closes the page')
assert.match(source('ReturnsBulkActionModal.tsx'), /refund_payments: named\.get\(item\.id\)/)
assert.match(fs.readFileSync(path('../src/api/http.ts'), 'utf8'), /error\.refunds = /, 'the returns a refusal names reach the page')
assert.match(source('RefundParts.tsx'), /<SaleSettlementEditor/, 'one payment editor')
console.log(`PASS refund methods: the page and the Worker agree on ${agreed} refunds (${taken} right)`)
