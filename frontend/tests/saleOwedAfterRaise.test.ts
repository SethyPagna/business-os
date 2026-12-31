// What the Sales pages say about a sale that costs more than was paid: the tag "Part paid", the amount still owed, the choice "Paid now" / "Owes" before
// saving, the rest (never the whole total) filled in for the payment, and the sentence about change.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { transformSync } from 'esbuild'
import { raiseHiddenByChange, saleOwed } from '../src/utils/saleOwed.ts'
import { receiptTotalsFigures } from '../src/utils/receiptTotals.ts'
import * as settlement from '../src/components/sales/saleSettlement.ts'

const require = createRequire(import.meta.url)
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server') as typeof import('react-dom/server')
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const packs = Object.fromEntries(['en', 'km'].map((lang) => [lang, JSON.parse(read(`../src/lang/${lang}.json`)) as Record<string, string>]))

const sale = (over: Record<string, unknown> = {}) => ({
  id: 1, sale_status: 'awaiting_payment', total_usd: 205, calculated_total_usd: 205, rounding_adjustment_usd: 0, total_khr: 205 * 4080, money_precision_version: 1, exchange_rate: 4080,
  amount_paid_usd: 185, amount_paid_khr: 0, payment_method: 'ABA', payment_details: JSON.stringify([{ method: 'ABA', amount_usd: 185, amount_khr: 0 }]), ...over,
})

// ---- the figure and the tag, and the receipt says the same amount
const CASES: Array<[string, Record<string, unknown>, number, boolean]> = [
  ['raised after payment', {}, 20, true],
  ['never paid', { amount_paid_usd: 0, payment_details: null }, 205, false],
  ['paid in riel', { amount_paid_usd: 0, amount_paid_khr: 754800 }, 20, true],
  ['Completed and covered', { sale_status: 'completed', amount_paid_usd: 205 }, 0, false],
  ['an old Completed sale that is short', { sale_status: 'completed' }, 20, true],
  ['a return took the debt off', { return_owed_reduction_usd: 20, refund_usd: 30 }, 0, false],
  ['a return took a part of the debt off', { return_owed_reduction_usd: 5, refund_usd: 5 }, 15, true],
  ['riel short by less than one note', { amount_paid_usd: 0, amount_paid_khr: 205 * 4080 - 99 }, 0, false],
  ['half a cent short', { amount_paid_usd: 204.995 }, 0, false],
]
for (const [name, over, owedUsd, partPaid] of CASES) {
  const row = sale(over)
  assert.deepEqual(saleOwed(row), { owedUsd, partPaid }, name)
  assert.equal(receiptTotalsFigures(row).outstandingUsd, owedUsd, `${name}: the receipt says the same`)
}
assert.deepEqual(saleOwed(sale({ sale_status: 'cancelled' })), { owedUsd: 0, partPaid: false }, 'cancelled')
assert.deepEqual(saleOwed(sale({ sale_status: 'completed', legacy_receipt_number: 'OLD-1' })), { owedUsd: 0, partPaid: false }, 'history from the old system carries its own money')
assert.deepEqual(saleOwed(sale({ exchange_rate: 0 })), { owedUsd: 0, partPaid: false }, 'money that cannot be read says nothing')

// ---- the badge, in both languages
const load = (rel: string, stubs: Record<string, unknown> = {}): Record<string, unknown> => {
  const mod = { exports: {} as Record<string, unknown> }
  const code = transformSync(read(rel), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code
  new Function('require', 'module', 'exports', code)((id: string) => {
    const stub = Object.keys(stubs).find((key) => id.includes(key))
    if (stub) return stubs[stub]
    if (id.startsWith('../../utils/')) return require(`../src/utils/${id.slice('../../utils/'.length)}`)
    return require(id)
  }, mod, mod.exports)
  return mod.exports
}
const badge = load('../src/components/sales/StatusBadge.tsx')
const StatusBadge = badge.default as React.ComponentType<Record<string, unknown>>
const textOf = (row: object, lang: string) => renderToStaticMarkup(React.createElement(StatusBadge, { sale: row, t: (key: string) => packs[lang][key] ?? key })).replace(/<[^>]+>/g, '|')
assert.match(textOf(sale(), 'en'), /Not Paid\|.*\|Part paid/)
assert.match(textOf(sale(), 'km'), /ប្រាក់ជំពាក់\|.*\|បង់ខ្លះ/)
assert.match(textOf(sale({ sale_status: 'completed' }), 'en'), /Completed\|.*\|Part paid/, 'an old short sale is marked and stays Completed')
assert.doesNotMatch(textOf(sale({ sale_status: 'completed', amount_paid_usd: 205 }), 'en'), /Part paid/)

// ---- the payment offers the rest, and what was received stays as it is
const rows = settlement.initialSettlementRows({ paymentDetails: sale().payment_details, amountPaidUsd: 185, amountPaidKhr: 0, totalUsd: 205, exchangeRate: 4080, moneyPrecisionVersion: 1, configuredMethods: ['Cash', 'ABA'] })
assert.deepEqual(rows.map((row) => [row.id, row.method, row.usd]), [['recorded-0', 'ABA', '185'], ['settlement-new', 'Cash', '20.00']])
assert.deepEqual(settlement.buildSettlementPayload(rows, ['Cash', 'ABA'])?.payment_details, [{ method: 'ABA', amount_usd: 185, amount_khr: 0 }, { method: 'Cash', amount_usd: 20, amount_khr: 0 }])

// A sale of 141.00 with 100.00 in cash received, one tap on a bank method: 141.00 received, never 241.00.
const owes41 = { totalUsd: 141, exchangeRate: 4080, moneyPrecisionVersion: 1 as const }
const opened = settlement.initialSettlementRows({ ...owes41, paymentDetails: [{ method: 'Cash', amount_usd: 100, amount_khr: 0 }], amountPaidUsd: 100, configuredMethods: ['Cash', 'ABA'] })
const tapped = settlement.rowsWithMethod(opened, 'ABA', owes41, 'second')
assert.deepEqual(settlement.buildSettlementPayload(tapped, ['Cash', 'ABA'])?.payment_details, [{ method: 'Cash', amount_usd: 100, amount_khr: 0 }, { method: 'ABA', amount_usd: 41, amount_khr: 0 }])
assert.equal(settlement.settlementTotals(tapped, 4080).amountPaidUsd, 141)
assert.deepEqual(settlement.rowsWithMethod(tapped, 'Cash', owes41, 'x'), opened, 'and back')
// Paid in two ways: the amount typed in the first row stays, the second gets what is left; nothing left leaves it empty.
const split = settlement.rowsWithMethod(opened.map((row) => row.id === 'settlement-new' ? { ...row, usd: '20' } : row), 'ABA', owes41, 'second')
assert.deepEqual(split.map((row) => [row.id, row.method, row.usd]), [['recorded-0', 'Cash', '100'], ['settlement-new', 'Cash', '20'], ['second', 'ABA', '21.00']])
assert.equal(settlement.rowsWithMethod(split, 'Cash', owes41, 'third').at(-1)?.usd, '')
assert.match(read('../src/components/sales/SaleSettlementEditor.tsx'), /onChange\(rowsWithMethod\(rows, method, /)

// ---- change that a bank payment brings is asked about, never refused
const { bankChangeQuestion } = await import('../src/utils/paymentMethodKind.ts')
type Row = [string, number, number?]
const asked = (rows: Row[], totalUsd: number, changeGivenUsd = 0, words = packs.en, earlier: Row[] = []) =>
  bankChangeQuestion({ rows: [...earlier, ...rows].map(([method, usd, khr = 0], index) => ({ method, usd: String(usd), khr: String(khr), recorded: index < earlier.length })), totalUsd, changeGivenUsd, exchangeRate: 4080, kinds: {} }, (key) => words[key], (value) => `$${value.toFixed(2)}`)?.message ?? null
assert.equal(asked([['Cash', 100], ['ABA', 141]], 141), 'Paid $241.00 for $141.00: was $100.00 given back in cash?')
assert.equal(asked([['ABA', 11405]], 1140.5), 'Paid $11405.00 for $1140.50: was $10264.50 given back in cash?')
assert.match(String(asked([['ABA', 11405]], 1140.5, 0, packs.km)), /\$11405\.00[\s\S]*\$1140\.50[\s\S]*\$10264\.50/)
// Only the money of this payment is compared: cash taken earlier is not what is handed back now.
for (const [why, earlier, rows, total, given, paid, missing, back] of [
  ['5.00 change typed, the whole 37.50 by bank for the missing 12.50', [['Cash', 30]], [['ABA', 37.5]], 37.5, 5, '37.50', '12.50', '25.00'],
  ['5.00 change typed, 20.00 by bank', [['Cash', 30]], [['ABA', 20]], 37.5, 5, '20.00', '12.50', '7.50'],
  ['a deposit, the whole total by bank', [['Cash', 100]], [['ABA', 141]], 141, 0, '141.00', '41.00', '100.00'],
  ['a deposit, 100.00 by bank for 41.00', [['Cash', 100]], [['ABA', 100]], 141, 0, '100.00', '41.00', '59.00'],
  ['new cash smaller than the change', [['Cash', 100]], [['Cash', 1], ['ABA', 100]], 141, 0, '101.00', '41.00', '60.00'],
  ['more recorded than the sale costs', [['Cash', 150]], [['ABA', 20]], 141, 0, '20.00', '0.00', '20.00'],
] as [string, Row[], Row[], number, number, string, string, string][]) assert.equal(asked(rows, total, given, packs.en, earlier), `Paid $${paid} for $${missing}: was $${back} given back in cash?`, why)
for (const [why, earlier, rows, total, given] of [
  ['the missing 12.50 by bank after typed change', [['Cash', 30]], [['ABA', 12.5]], 37.5, 5], ['the rest of a deposit by bank', [['Cash', 100]], [['ABA', 41]], 141, 0],
  ['new cash on recorded bank money', [['ABA', 100]], [['Cash', 50]], 141, 0], ['new cash beside the bank gives the change', [['Cash', 100]], [['Cash', 20], ['ABA', 30]], 141, 0],
  ['the rest in riel by bank, over by less than one note', [['Cash', 100]], [['ABA', 0, 167350]], 141, 0],
] as [string, Row[], Row[], number, number][]) assert.equal(asked(rows, total, given, packs.en, earlier), null, why)
for (const [why, rows, total, given] of [
  ['plain cash with a large note', [['Cash', 100]], 12.5], ['cash beside the bank gives the change', [['Cash', 50], ['ABA', 100]], 141], ['the exact amount by bank', [['ABA', 141]], 141],
  ['riel by bank over by less than one note', [['ABA', 0, 575300]], 141], ['the rest by bank after typed change', [['Cash', 30], ['ABA', 12.5]], 37.5, 5], ['too little', [['ABA', 20]], 141],
] as [string, [string, number, number?][], number, number?][]) assert.equal(asked(rows, total, given), null, why)
const till = read('../src/components/pos/POS.tsx')
const tillSource = till.slice(till.indexOf('  const checkoutAfterQuestion = async'), till.indexOf('\n  const closeStatusPicker'))
assert.match(till, /\n {2}latestCheckoutRef\.current = handleCheckout\n/)
for (const [why, over, answer, expected] of [
  ['corrected: nothing is sent', {}, false, [1, 0]], ['given back: sent', {}, true, [1, 1]], ['change typed: no question', { changeTyped: true }, false, [0, 1]],
  ['a retry of a sent sale: no question', { active: { checkoutRequestId: 'r' } }, false, [0, 1]], ['the right amount: no question', { totalUsd: 241 }, false, [0, 1]],
] as [string, Record<string, unknown>, boolean, number[]][]) {
  const calls = [0, 0]
  const env = { bankChangeQuestion, changeTyped: false, active: { checkoutRequestId: '' }, activePaymentDetails: [{ method: 'Cash', usd: '100', khr: '' }, { method: 'ABA', usd: '141', khr: '' }], totalUsd: 141, exchangeRate: 4080, posMethodKinds: {},
    t: (key: string) => packs.en[key], fmtUSD: String, askToConfirm: async () => { calls[0] += 1; return answer }, latestCheckoutRef: { current: async () => { calls[1] += 1 } }, ...over }
  await new Function('env', `with (env) { ${transformSync(tillSource, { loader: 'tsx' }).code}; return checkoutAfterQuestion('completed', '1') }`)(env)
  assert.deepEqual(calls, expected, `the till, ${why}`)
}

// ---- typed change is out of the till: 30.00 in, 5.00 back, 37.50 to pay leaves 12.50, in the review and in the window
const { typedChangeUsd, isImportedSale } = await import('../src/utils/salePayments.ts')
assert.equal(typedChangeUsd({ change_usd: 5, change_khr: 0, change_is_actual: 1 }), 5)
assert.equal(typedChangeUsd({ change_usd: 0, change_khr: 20000, change_is_actual: 1, change_exchange_rate: 4000, exchange_rate: 4080 }), 5)
assert.equal(typedChangeUsd({ change_usd: 5, change_khr: 20400, change_is_actual: 0 }), 0, 'worked out by the app: not known to be handed over')
const afterChange = settlement.initialSettlementRows({ totalUsd: 42.5, exchangeRate: 4080, moneyPrecisionVersion: 1, paymentDetails: [{ method: 'Cash', amount_usd: 30, amount_khr: 0 }], amountPaidUsd: 30, configuredMethods: ['Cash'] })
assert.equal(afterChange.at(-1)?.usd, '12.50')
const HEALTH = read('../../ops/queries/health-sale-money.sql')
assert.ok(HEALTH.includes("COALESCE(x.legacy_receipt_number, '') <> '' OR (x.client_request_id >= 'sales-import:' AND x.client_request_id < 'sales-import;')"), 'the nightly query and isImportedSale leave out the same sales')
assert.deepEqual([{ legacy_receipt_number: 'OLD-1' }, { client_request_id: 'sales-import:4:1' }, { legacy_receipt_number: '', client_request_id: 'sale-1' }, {}].map(isImportedSale), [true, true, false, false])

// ---- the change that hides a raise
const changed = (over: Record<string, unknown>) => sale({ sale_status: 'completed', total_usd: 25, calculated_total_usd: 25, amount_paid_usd: 30, change_usd: 5, change_khr: 20400, ...over })
assert.deepEqual(raiseHiddenByChange(changed({}), 29.75, 0), { changeUsd: 5, hiddenUsd: 4.75 }, 'worked out by the app: one amount in both currencies')
assert.deepEqual(raiseHiddenByChange(changed({ change_is_actual: 1, change_khr: 0 }), 29.75, 0), { changeUsd: 5, hiddenUsd: 4.75 }, 'typed in dollars')
assert.deepEqual(raiseHiddenByChange(changed({ change_is_actual: 1, change_usd: 0, change_khr: 20000, change_exchange_rate: 4000 }), 29.75, 0), { changeUsd: 5, hiddenUsd: 4.75 }, 'typed in riel, at the rate it was given')
assert.deepEqual(raiseHiddenByChange(changed({}), 32, 2), { changeUsd: 5, hiddenUsd: 5 }, 'raised above the money handed over: the window asks 2.00, the change is the other 5.00')
assert.equal(raiseHiddenByChange(changed({}), 20, 0), null, 'made smaller')
assert.equal(raiseHiddenByChange(changed({ amount_paid_usd: 25, change_usd: 0, change_khr: 0 }), 29.75, 4.75), null, 'no change')
for (const lang of ['en', 'km']) for (const part of ['{change}', '{amount}']) assert.ok(packs[lang].raise_change_note.includes(part), `${lang} ${part}`)

// ---- two buttons, neither chosen
const Dialog = load('../src/components/shared/ConfirmDialog.tsx', {
  './Modal': { __esModule: true, default: ({ children }: { children?: unknown }) => React.createElement('div', null, children) },
  './Sentences': { __esModule: true, default: ({ text }: { text: unknown }) => text },
  'lucide-react': { __esModule: true, default: () => null },
}).default as React.ComponentType<Record<string, unknown>>
const dialog = (props: Record<string, unknown>) => renderToStaticMarkup(React.createElement(Dialog, { title: 'x', confirmLabel: 'Owes', onConfirm() {}, onClose() {}, ...props }))
const buttons = (html: string) => [...html.matchAll(/<button[^>]*class="([^"]*)"[^>]*>([^<]*)<\/button>/g)].map((m) => [m[2], m[1]])
const two = buttons(dialog({ otherConfirm: { label: 'Paid now', onConfirm() {} } }))
assert.deepEqual(two.map(([label]) => label), ['Paid now', 'Owes', 'Cancel'])
assert.equal(two[0][1], two[1][1], 'both look the same')
assert.doesNotMatch(dialog({ otherConfirm: { label: 'Paid now', onConfirm() {} } }), /autofocus/i)
assert.deepEqual(buttons(dialog({})).map(([label]) => label), ['Owes', 'Cancel'], 'every other review keeps its two buttons')

// ---- the window: both reviews ask, and "Paid now" opens the existing payment only after the change was saved
const modal = read('../src/components/sales/SaleDetailModal.tsx')
for (const name of ['addRaised', 'amendRaised']) for (const use of ['items', 'buttons', 'changeNote']) assert.ok(modal.includes(`${name}.${use}`), `${name}.${use}`)
// The window's own function: "Paid now" keeps the window and asks for the payment, "Owes" closes it, a refused change does neither.
const submitSource = modal.slice(modal.indexOf('const submitAddItems = async'), modal.indexOf('\n  const handleStatusUpdate'))
const submit = transformSync(submitSource, { loader: 'ts' }).code
for (const [payAfter, result, expected] of [[true, { committed: true }, ['pay false', 'pay true']], [false, { committed: true }, ['pay false', 'closed']], [true, { mutationError: 'refused' }, ['pay false']]] as const) {
  const log: string[] = []
  const env = {
    onAddItems: true, addReview: { draft: {}, body: {} }, lineDraftOwned: () => true, detailScope: 'd', detailScopeRef: { current: 'd' }, detailAliveRef: { current: true }, t: (key: string) => key,
    setAddSaving() {}, setAddLines() {}, setAddConfirmOpen() {}, setAddMutationError() {}, saleLineRefusalText: () => '', translateOr: () => '', moneyCapability: { assertReady() {} },
    executeLineMutation: async () => result, setPayRest: (value: boolean) => log.push(`pay ${value}`), onClose: () => log.push('closed'),
  }
  await new Function('env', `with (env) { ${submit}; return submitAddItems(${payAfter}) }`)(env)
  assert.deepEqual(log, expected, JSON.stringify([payAfter, result]))
}
assert.match(modal, /if \(!payRest \|\| paymentEntryOpen \|\| saleWriteBusy \|\| pendingStatus \|\| lineRefreshRequired \|\| !sale \|\| !saleReadsNotPaid\(sale\)\) return\n\s+setPayRest\(false\)\n\s+startRecordPayment\(\)/)
assert.equal(read('../src/components/sales/SalesListSurface.tsx').split('<StillOwed sale={sale}').length, 3, 'the table row and the phone card show the amount')
const customer = read('../src/components/contacts/CustomerPurchasesReportModal.tsx')
assert.deepEqual([customer.split('{badge(sale)}').length, customer.split('{owed(sale)}').length], [3, 3], "the customer's sales show the same in the table and on the phone")
console.log('PASS a sale that costs more than was paid: tag, amount, choice, rest and change')
