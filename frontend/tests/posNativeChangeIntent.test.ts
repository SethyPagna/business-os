// What the till sends as "change given": only text typed by hand, and only while its boxes are on the screen, is stated as the money handed back.
// A box that was touched and left empty used to be sent as "0 handed back", which the Worker refuses and which locked the order.
// Runs the real code of POS.tsx (the change part, the box's leave step, the Complete step and the sent fields).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'
import { changeWasTyped, typedChangeAmounts, typedChangeProblem } from '../src/components/pos/posActualChange.ts'
import { nativeChangeAmounts } from '../src/utils/moneyPrecision.ts'
import { cashierChangeKhr } from '../src/utils/rielRounding.ts'
import { paymentCoversSaleTotal } from '../src/utils/saleStatusResolution.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(path.resolve(here, '../src/components/pos/POS.tsx'), 'utf8').replace(/\r\n/g, '\n')
const packs = Object.fromEntries(['en', 'km'].map((language) => [language, JSON.parse(fs.readFileSync(path.resolve(here, `../src/lang/${language}.json`), 'utf8')) as Record<string, string>]))

assert.match(source, /changeIsActual\?: boolean/, 'persisted orders default to no manual-change intent')
assert.match(source, /changeGivenUsd: e\.target\.value, changeIsActual: true/, 'editing USD change records explicit cashier intent, including typed zero')
assert.match(source, /changeGivenKhr: e\.target\.value, changeIsActual: true/, 'editing KHR change records explicit cashier intent, including typed zero')
assert.match(source, /changeGivenUsd: changeUsd > 0[\s\S]*?changeIsActual: false/, 'the computed-fill shortcut remains canonical fallback rather than manual intent')
assert.equal(source.match(/onBlur=\{leaveChangeBox\}/g)?.length, 2, 'both boxes run the leave step')
assert.equal(source.match(/aria-invalid=\{changeProblemShown \|\| undefined\}/g)?.length, 2, 'both boxes are marked')

function slice(from: string, to: string, end = 0): string {
  const start = source.indexOf(from), stop = source.indexOf(to, start)
  assert.ok(start > 0 && stop > start, from)
  return source.slice(start, stop + end)
}
const changeCode = transformSync(slice('  const changeTyped = ', '\n  const handleDiscountUsd'), { loader: 'tsx' }).code
const openCode = transformSync(slice('  const openStatusPicker = ', '\n  }\n', 4), { loader: 'tsx' }).code
const sentCode = slice('      change_usd: actualChange', '      exchange_rate:')

type Box = { changeGivenUsd: string; changeGivenKhr: string; changeIsActual?: boolean }
/** One order of $7.50 paid with `paid` dollars at 4,100, as the till sees it. */
function till(boxes: Box, options: { paid?: number; language?: string; frozen?: boolean } = {}) {
  const active: Record<string, unknown> = { id: 'order-1', cart: [{}], ...boxes, ...(options.frozen ? { checkoutRequestId: 'sent-1' } : {}) }
  const paid = options.paid ?? 10
  const due = nativeChangeAmounts({ paidUsd: paid, paidKhr: 0, payableUsd: 7.5, exchangeRate: 4100, changeExchangeRate: 4100 })
  const notes: string[] = [], focused: string[] = [], checkouts: unknown[][] = []
  let checked = '', picker = false
  const env: Record<string, unknown> = {
    active, changeWasTyped, typedChangeAmounts, typedChangeProblem, cashierChangeKhr, loading: false, savingBlocked: false, checkoutInFlightRef: { current: false },
    posTenderCovers: paymentCoversSaleTotal({ paidUsd: paid, paidKhr: 0, totalUsd: 7.5, exchangeRate: 4100, moneyPrecisionVersion: 1 }),
    paidUsdNum: paid, paidKhrNum: 0, totalUsd: 7.5, exchangeRate: 4100, changeExchangeRate: 4100, changeUsd: due.changeUsd, changeKhr: due.changeKhr, cashChangeKhr: cashierChangeKhr(due.changeKhr),
    t: (key: string) => packs[options.language ?? 'en'][key], fmtUSD: (value: number) => `$${value.toFixed(2)}`, fmtKHR: (value: number) => `${value.toLocaleString('en-US')}\u17DB`,
    patchActive: (patch: object) => Object.assign(active, patch), notify: (text: string) => notes.push(text),
    setChangeCheckedText: (text: string) => { checked = text }, quantityRefusedRef: { current: '' }, resolvedActiveId: 'order-1', setStatusPickerFor: (id: string | null) => { picker = id === 'order-1' }, handleCheckout: (...args: unknown[]) => { checkouts.push(args) },
    document: { getElementById: (id: string) => ({ focus: () => focused.push(id) }), querySelector: () => null },
  }
  const run = (body: string): any => { env.changeCheckedText = checked; return new Function('env', `with(env) { ${changeCode}\n${openCode}\n${body} }`)(env) }
  return {
    active, notes, focused, checkouts, document: env.document as { activeElement?: { tagName: string; blur: () => void } }, get picker() { return picker },
    leave: () => run('leaveChangeBox()'), complete: () => run('openStatusPicker()'), marked: (): boolean => run('return changeProblemShown'),
    sent: () => run(`const actualChange = changeTyped ? typedChangeAmounts(active) : null; return ({${sentCode}})`),
  }
}

// Touching a box and leaving it changes nothing, and the order goes on with the computed change.
for (const touched of [{ changeGivenUsd: '', changeGivenKhr: '' }, { changeGivenUsd: '', changeGivenKhr: '', changeIsActual: true }]) {
  const order = till(touched)
  order.leave()
  assert.deepEqual([order.active.changeGivenKhr, order.active.changeIsActual], ['', (touched as Box).changeIsActual], 'leaving an empty box writes nothing')
  assert.deepEqual(order.sent(), { change_usd: 2.5, change_khr: 10250 }, 'an empty box is not "0 handed back"')
  order.complete()
  assert.deepEqual([order.picker, order.notes, order.marked()], [true, [], false])
}

// The typed figure is stated as it is: cents, and riel in whole 100 riel notes once the box is left.
const typed = till({ changeGivenUsd: '', changeGivenKhr: '10250', changeIsActual: true })
typed.leave()
assert.equal(typed.active.changeGivenKhr, '10200', 'the box shows what can be handed back in notes')
typed.complete()
assert.equal(typed.picker, true)
assert.deepEqual(typed.sent(), { change_usd: 0, change_khr: 10200, change_is_actual: true })
assert.deepEqual(till({ changeGivenUsd: '2.5', changeGivenKhr: '', changeIsActual: true }).sent(), { change_usd: 2.5, change_khr: 0, change_is_actual: true })
assert.deepEqual(till({ changeGivenUsd: '2.50', changeGivenKhr: '', changeIsActual: false }).sent(), { change_usd: 2.5, change_khr: 10250 }, 'the computed fill keeps the canonical pair')

// A wrong change stops at the till, with both amounts, in the shop's language; nothing is frozen, because the next step does not open.
for (const [usd, khr, box, said, saidKm] of [
  ['3', '', 'usd', 'Change should be $2.50 (10,200\u17DB), not $3.00.', 'ប្រាក់អាប់ត្រូវជា $2.50 (10,200៛) មិនមែន $3.00 ទេ។'],
  ['0', '', 'usd', 'Change should be $2.50 (10,200\u17DB), not $0.00.', 'ប្រាក់អាប់ត្រូវជា $2.50 (10,200៛) មិនមែន $0.00 ទេ។'],
  ['', '2000', 'khr', 'Change should be $2.50 (10,200\u17DB), not 2,000\u17DB.', 'ប្រាក់អាប់ត្រូវជា $2.50 (10,200៛) មិនមែន 2,000៛ ទេ។'],
  ['1', '9000', 'usd', 'Change should be $2.50 (10,200\u17DB), not $1.00 + 9,000\u17DB.', 'ប្រាក់អាប់ត្រូវជា $2.50 (10,200៛) មិនមែន $1.00 + 9,000៛ ទេ។'],
  ['abc', '', 'usd', 'Change should be $2.50 (10,200\u17DB), not abc.', 'ប្រាក់អាប់ត្រូវជា $2.50 (10,200៛) មិនមែន abc ទេ។'],
] as const) {
  for (const [language, sentence] of [['en', said], ['km', saidKm]] as const) {
    const order = till({ changeGivenUsd: usd, changeGivenKhr: khr, changeIsActual: true }, { language })
    assert.equal(order.marked(), false, 'not marked while the cashier types')
    order.complete()
    assert.deepEqual([order.picker, order.notes, order.focused, order.marked()], [false, [sentence], [`pos-change-given-${box}`], true], `${usd} and ${khr} riel, ${language}`)
    order.active.changeGivenUsd = usd === '' ? '' : '2.5'
    order.active.changeGivenKhr = usd === '' ? '10200' : ''
    assert.equal(order.marked(), false, 'the mark goes when the text changes')
    order.complete()
    assert.equal(order.picker, true, 'the right change goes on')
  }
}
const left = till({ changeGivenUsd: '3', changeGivenKhr: '', changeIsActual: true })
left.leave()
assert.deepEqual([left.marked(), left.notes], [true, []], 'leaving the box marks it without a notice')

// Boxes that are not on the screen say nothing: a change typed before the payment was made smaller is not sent.
assert.deepEqual(till({ changeGivenUsd: '2.50', changeGivenKhr: '', changeIsActual: true }, { paid: 5 }).sent(), { change_usd: 0, change_khr: 0 })
// An order that was already sent is not judged here: its request goes out as it is.
const sentBefore = till({ changeGivenUsd: '3', changeGivenKhr: '', changeIsActual: true }, { frozen: true })
sentBefore.complete()
assert.deepEqual([sentBefore.picker, sentBefore.notes, sentBefore.checkouts], [false, [], [[]]], 'and has no status to choose: Complete asks the server about it')

// A number still being typed counts before the status is asked: its box is finished first, also on a device that does not leave the box when a button is touched.
for (const [tag, finished] of [['INPUT', 1], ['BUTTON', 0]] as const) {
  const typing = till({ changeGivenUsd: '', changeGivenKhr: '' })
  let left = 0
  typing.document.activeElement = { tagName: tag, blur: () => { left += 1; assert.equal(typing.picker, false, 'before the status window opens') } }
  typing.complete()
  assert.deepEqual([left, typing.picker], [finished, true], tag)
}

// The same check stands in front of the freeze itself, not only in front of the status window.
const checkout = slice('  const handleCheckout = async', '\n  }\n')
const guard = checkout.indexOf('if (changeProblem) return refuseTypedChange()')
assert.ok(guard > 0 && guard < checkout.indexOf('checkoutInFlightRef.current = true\n    setLoading(true)\n\n    let submittedRequestId') && guard < checkout.indexOf('frozenSaleCheckoutBody(clientRequestId'), 'handleCheckout refuses a wrong change before it freezes the order')

console.log('PASS POS native change intent contract')
