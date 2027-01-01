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
import { saleRefundDue, refundTotalUsd } from '../src/components/returns/helpers/saleRefundDue.ts'
import { MAX_REFUND_ROWS, initialRefundRows, refundBalance, refundInRiel, refundIssueCode, refundPartsBody, refundPartsIssue, salePaidParts } from '../src/components/returns/helpers/refundParts.ts'
import { refundMethodNames, refundPartsText, refundsAsked, storedRefundParts } from '../src/components/returns/helpers/refundPartsText.ts'
import { releaseRefusedReturnRequest } from '../src/components/returns/helpers/returnCashShiftRefusal.ts'
import { returnRefusalText } from '../src/components/returns/helpers/returnRefusalError.ts'
import { rowsWithMethod, type SettlementRow } from '../src/components/sales/saleSettlement.ts'

const path = (file: string) => fileURLToPath(new URL(file, import.meta.url))
const load = <T>(file: string): T => {
  const text = buildSync({ entryPoints: [path(`../../cloudflare/src/lib/${file}`)], bundle: true, write: false, format: 'cjs', platform: 'neutral' }).outputFiles[0].text
  const module = { exports: {} }
  new Function('module', 'exports', text)(module, module.exports)
  return module.exports as T
}
const worker = { exports: load<{ checkRefundParts: (input: Record<string, unknown>) => unknown }>('refundParts.ts') }
const intent = load<{ refundPaymentsKey: (body: Record<string, unknown>) => { refund_payments?: unknown }; RETURN_EXCHANGE_MAX_TENDER_ROWS: number }>('returnExchangeIntent.ts')

const shop = { configured: ['Cash', 'ABA', 'Wing'], kinds: {} }
const row = (method: string, usd: number | string, khr: number | string = '', id = `settlement-${method}`): SettlementRow => ({ id, method, usd: String(usd), khr: String(khr) })
const workerCode = (rows: SettlementRow[], dueUsd: number, rate: number): string | null => {
  try {
    const { refund_payments: parts } = intent.refundPaymentsKey({ refund_payments: refundPartsBody(rows, shop.configured) })
    worker.exports.checkRefundParts({ dueUsd, rate, parts, methods: shop.configured, kinds: {} })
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
const ones = (count: number, last = '1') => Array.from({ length: count }, (_, index) => row('Cash', index === count - 1 ? last : '1', '', `settlement-${index}`))
compare(ones(11, '2.5'), 12.5, 4100)
compare(ones(12, '1.5'), 12.5, 4100)
assert.deepEqual([MAX_REFUND_ROWS, refundPartsIssue(ones(11, '2.5'), { dueUsd: 12.5, rate: 4100 }, shop), refundPartsIssue(ones(12, '1.5'), { dueUsd: 12.5, rate: 4100 }, shop)], [intent.RETURN_EXCHANGE_MAX_TENDER_ROWS, null, 'amount'], 'no more parts than the Worker takes')
assert.ok(agreed > 800 && taken > 100 && agreed - taken > 300, `both answers were met often: ${taken} of ${agreed}`)

// An old sale has prices with four decimals: what is due is rounded as the Worker rounds it, so the line the page fills in is never refused.
const paidSale = { total_usd: 1000, amount_paid_usd: 1000, sale_status: 'completed', payment_method: 'Cash' }
assert.deepEqual(saleRefundDue({ ...paidSale, exchange_rate: 4000 }, refundTotalUsd([{ unitUsd: 0.1333, quantity: 3 }])), { dueUsd: 0.4, rate: 4000 })
let amounts = 0
for (const rate of [4000, 4080, 4100]) for (let unit = 1; unit <= 200000; unit += 37) for (const quantity of [1, 3]) {
  const unitUsd = unit / 10000, atWorker = Number((unitUsd * quantity).toFixed(2))
  const due = saleRefundDue({ ...paidSale, exchange_rate: rate }, refundTotalUsd([{ unitUsd, quantity }]))
  amounts += 1
  for (const currency of [{ amount_usd: 1, amount_khr: 0 }, { amount_usd: 0, amount_khr: 1 }]) {
    const lines = initialRefundRows(due, [{ method: 'Cash', ...currency }], shop)
    assert.deepEqual([refundPartsIssue(lines, due, shop), workerCode(lines, atWorker, rate)], [null, null], `the filled-in line is taken: ${JSON.stringify({ unitUsd, quantity, rate, lines })}`)
  }
}
assert.equal(amounts, 32436)
// A Not Paid sale pays back what is above its debt; once it is paid, all of it.
const debt = { total_usd: 25, amount_paid_usd: 0, sale_status: 'awaiting_payment', exchange_rate: 4100 }
assert.deepEqual([saleRefundDue(debt, 12.5).dueUsd, saleRefundDue({ ...debt, amount_paid_usd: 20 }, 12.5).dueUsd, saleRefundDue({ ...debt, amount_paid_usd: 25, sale_status: 'completed' }, 12.5).dueUsd], [0, 7.5, 12.5])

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
/** The value the window gives a name, worked out by its own line of code. */
const valueOf = (file: string, name: string, bindings: Record<string, unknown>) => {
  const line = source(file).split('\n').find((text) => text.trim().startsWith(`const ${name} = `))
  assert.ok(line, `${file}: ${name}`)
  return new Function(...Object.keys(bindings), `return ${line.trim().slice(`const ${name} = `.length)}`)(...Object.values(bindings))
}
const halfPaid = [row('Cash', '4')], allPaid = [row('Cash', '4'), row('ABA', '6')]
const editIssue = (rows: SettlementRow[] | null) => valueOf('EditReturnModal.tsx', 'refundIssue', { refundAsked: rows && { due: ten, rows }, refundPartsIssue, refundMethods: shop })
assert.deepEqual([editIssue(halfPaid), editIssue(allPaid), editIssue(null)], ['total', null, null])
assert.match(source('EditReturnModal.tsx'), /onClick=\{handleSubmit\}\s+disabled=\{[^}]*\|\| !!refundIssue\}/, 'Save in the edit window waits for parts that add up')
const bulkReady = (...lists: SettlementRow[][]) => valueOf('ReturnsBulkActionModal.tsx', 'refundsReady', { asked: lists.map((rows) => ({ due_usd: 10, exchange_rate: 4100, rows })), refundPartsIssue, refundMethods: shop,
  refundDue: (item: { due_usd: number; exchange_rate: number }) => ({ dueUsd: item.due_usd, rate: item.exchange_rate }) })
const canApply = (refundsReady: boolean) => valueOf('ReturnsBulkActionModal.tsx', 'canApply', { saving: false, matches: 2, source: 'cancelled', target: 'completed', rows: [1, 2], RETURN_BULK_LIMIT: 100, lookup: 'done', answersReady: true, refundsReady })
assert.deepEqual([canApply(bulkReady(allPaid, halfPaid)), canApply(bulkReady(allPaid, allPaid)), canApply(bulkReady())], [false, true, true])
assert.match(source('ReturnsBulkActionModal.tsx'), /disabled: !canApply, onConfirm/, 'Apply in the group window waits for every return')
assert.doesNotMatch(source('EditReturnModal.tsx'), /useEffect\(\(\) => [^{\n]*scrollIntoView/, 'scrollIntoView answers with a promise in newer browsers: returned from an effect it closes the page')
assert.match(source('ReturnsBulkActionModal.tsx'), /refund_payments: named\.get\(item\.id\)/)
assert.match(fs.readFileSync(path('../src/api/http.ts'), 'utf8'), /error\.refunds = /, 'the returns a refusal names reach the page')
assert.match(source('RefundParts.tsx'), /<SaleSettlementEditor/, 'one payment editor')
assert.match(source('RefundParts.tsx'), /maxRows: MAX_REFUND_ROWS/)
assert.match(windowSource, /totalRefund\s+= isV1Sale \? \(quote\?\.total_refund_usd \?\? 0\) : refundTotalUsd\(/)
assert.match(windowSource, /const refundDue = foundSale \? saleRefundDue\(foundSale as ReceiptTotalsSale, totalRefund\)/)
console.log(`PASS refund methods: the page and the Worker agree on ${agreed} refunds (${taken} right)`)
