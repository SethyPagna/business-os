// A discount the cashier may not give alone, on the page: when the till asks, what it sends, whose answer it shows and who gets the pop-up. The server's side is
// cloudflare/scripts/test-sale-discount-admin-pure.cjs; that both sides count the same is pinned there.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { onRequestNews, type DiscountRequest, type RequestNews } from '../src/api/discountRequestTransport.ts'
import { saleSubmitRefusalText } from '../src/api/saleSubmitErrors.ts'
import { saleRefusalReleaseKind } from '../src/components/pos/cashShiftRefusalRelease.ts'
import { cartAtPrice, cartDiscountLines, discountAskBody, discountAskRefusalText, discountState, discountStateText, discountTitle, typedPriceFields, type DiscountCartLine } from '../src/components/pos/discountRequest.ts'
import { getCartLineId, quoteSaleCartLines } from '../src/components/pos/posCore.ts'
import { answersDiscounts } from '../src/utils/discountApprover.ts'
import { discountAsked, discountNeed, type DiscountedLine } from '../src/utils/discountLimit.ts'
import { discountEntryText, discountLines, discountOutcomeText, discountTitleText, linkedAnswer, type DiscountFacts } from '../src/utils/discountRequestText.ts'
import { FOREGROUND_RESUME_REASON } from '../src/utils/permissionRefreshAccumulator.ts'
import { settingsBucketForKey } from '../src/utils/portalPermissions.ts'
import { getSettingsRefreshChannels } from '../src/utils/settingsRefresh.ts'

const read = (path: string) => fs.readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
const packs = Object.fromEntries(['en', 'km'].map((lang) => [lang, JSON.parse(read(`../src/lang/${lang}.json`)) as Record<string, string>]))
const line = (key: string, total: number, off: number, quantity = 1): DiscountedLine => ({ key, product_id: 7, quantity, total_usd: total, off_by_hand_usd: off })
const asked = (lines: DiscountedLine[], status: DiscountRequest['status'], limit = 20, saleDiscount = 0): DiscountRequest => {
  const need = discountNeed(lines, saleDiscount, limit)!
  return { id: 3, status, by: 'Dara', why: null, percent: need.percent, asked: discountAsked(lines, saleDiscount), customer_id: null }
}

{
  const over = [line('a', 7.5, 2.5), line('b', 90, 0)]
  assert.equal(discountState(over, 0, '', null).kind, 'none', 'a shop that never filled in the box has no limit')
  assert.equal(discountState(over, 0, '0', null).kind, 'none')
  assert.equal(discountState([line('a', 8, 2)], 0, '20', null).kind, 'none', 'up to the limit nobody is asked')
  assert.deepEqual(discountState(over, 0, '20', null), { kind: 'needed', percent: 25, stale: false })
  assert.deepEqual(discountState(null, 0, '20', null), { kind: 'none', percent: null, stale: false }, 'a till without prices claims nothing')
  for (const status of ['open', 'approved', 'rejected'] as const) assert.deepEqual(discountState(over, 0, '20', asked(over, status)), { kind: status, percent: 25, stale: false })
  assert.equal(discountState(over, 0, '20', asked(over, 'ended')).kind, 'needed', 'an ended request asks again')
  for (const status of ['open', 'approved', 'rejected'] as const) {
    const forSeven = { ...asked(over, status), customer_id: 7 }
    assert.equal(discountState(over, 0, '20', forSeven, 7).kind, status)
    for (const other of [8, null]) assert.deepEqual(discountState(over, 0, '20', forSeven, other), { kind: 'needed', percent: 25, stale: true }, 'a yes for one customer is for no other')
    assert.equal(discountState(over, 0, '20', asked(over, status), 7).kind, status, 'asked for nobody in particular: a customer may still be added')
  }
  assert.equal(discountState([...over, line('c', 5, 0)], 0, '20', asked(over, 'approved')).kind, 'approved', 'another product at its full price changes nothing')
  assert.deepEqual(discountState([line('a', 7, 3), line('b', 90, 0)], 0, '20', asked(over, 'approved')), { kind: 'needed', percent: 30, stale: true }, 'another price needs another yes')
  assert.deepEqual(discountState([line('a', 15, 5, 2), line('b', 90, 0)], 0, '20', asked(over, 'approved')), { kind: 'needed', percent: 25, stale: true }, 'and so does another quantity')
  assert.deepEqual(discountState([line('b', 90, 0)], 0, '20', asked(over, 'open')), { kind: 'none', percent: null, stale: true }, 'the product was taken off: nobody has to answer')
  assert.deepEqual(discountState([over[0], line('b', 45, 45)], 0, '20', asked(over, 'approved')), { kind: 'needed', percent: 50, stale: false }, 'a yes for one product is no yes for the next')
  const whole = [line('a', 10, 0), line('b', 10, 0)]
  assert.deepEqual(discountState(whole, 6, '20', asked(whole, 'approved', 20, 6)).kind, 'approved')
  assert.deepEqual(discountState([...whole, line('c', 1, 0)], 6, '20', asked(whole, 'approved', 20, 6)).stale, true, 'a yes for the whole sale is about every line')
  const belowCost: DiscountRequest = { id: 4, status: 'open', by: null, why: null, percent: null, customer_id: null, asked: { lines: [{ key: 'a', product_id: 7, quantity: 1, total_usd: 9.5, asked: true }], sale: false, discount_usd: 0 } }
  assert.equal(discountState([line('a', 9.5, 0.5)], 0, '20', belowCost).kind, 'open', 'a price the till sees no need for stays asked: only the server knows the cost')
  assert.equal(discountState([line('a', 10, 0)], 0, '20', belowCost).stale, true)
}
{
  // The prices as the till works them out: a typed price counts from the wholesale price on a line marked wholesale, and a wholesale price of 0 is none.
  const state = (product: Record<string, unknown>, typed: number, extra = {}) => {
    const priced = { id: 9, name: 'Comb', selling_price_usd: 10, selling_price_khr: 41000, ...product }
    const item = { ...priced, pricing_product: priced, quantity: 1, branch_id: 1, price_mode: 'selling', selling_price_input_usd: typed, applied_price_usd: typed, ...extra }
    return discountState(cartDiscountLines([item], quoteSaleCartLines([item], [], 4100), getCartLineId), 0, '20', null)
  }
  const marked = { display_price_mode: 'wholesale' }
  assert.equal(state({ wholesale_price_usd: 7 }, 7, marked).kind, 'none', 'at the wholesale price nobody is asked')
  assert.equal(state({ wholesale_price_usd: 7 }, 7).percent, 30, 'without the mark it is a discount')
  for (const none of [0, null, undefined]) assert.deepEqual([state({ wholesale_price_usd: none }, 0.5, marked).percent, state({ wholesale_price_usd: none }, 8, marked).kind], [95, 'none'], `a wholesale price of ${none}`)
}
{
  // Answered with another price: the till offers it, and it counts only once the line stands at it.
  const cart = (total: number, off: number, quantity = 2) => [line('a', total, off, quantity), line('b', 90, 0)]
  const request: DiscountRequest = { ...asked(cart(10, 10), 'approved'), answer: { price_usd: 6, percent: 40, note: 'Only today', asked: discountAsked(cart(12, 8), 0) } }
  assert.deepEqual(discountState(cart(10, 10), 0, '20', request), { kind: 'changed', percent: 50, stale: false }, 'nothing changes in the cart by itself')
  assert.deepEqual(discountState(cart(12, 8), 0, '20', request), { kind: 'approved', percent: 50, stale: false }, 'the approved price is in the cart')
  assert.deepEqual(discountState([...cart(10, 10), line('c', 5, 0)], 0, '20', request).kind, 'changed', 'another product at its full price changes nothing')
  assert.deepEqual(discountState(cart(18, 12, 3), 0, '20', request), { kind: 'needed', percent: 40, stale: true }, 'the order changed meanwhile')
  assert.deepEqual(discountState(cart(11, 9), 0, '20', request), { kind: 'needed', percent: 45, stale: true }, 'no price in between')
  const whole = [line('a', 10, 0), line('b', 10, 0)], sale: DiscountRequest = { ...asked(whole, 'approved', 20, 6), answer: { price_usd: 17, percent: 15, note: null, asked: discountAsked(whole, 3) } }
  assert.deepEqual([discountState(whole, 6, '20', sale).kind, discountState(whole, 3, '20', sale).kind, discountState(whole, 0, '20', sale).stale], ['changed', 'approved', true])

  const priced = { id: 9, name: 'Comb', selling_price_usd: 10, selling_price_khr: 41000, wholesale_price_usd: 7 }
  const item = (fields: Record<string, unknown>, product: Record<string, unknown> = priced) => ({ ...product, id: 9, cart_line_id: 'line-9', pricing_product: product, quantity: 2, branch_id: 1, price_mode: 'selling', ...fields })
  const other = { ...item({}), cart_line_id: 'line-10' }
  /** The line at a price, as the till then prices it: total, taken off by hand, source and mark. */
  const at = (cartLine: Record<string, unknown>, usd: number | null) => {
    const cart = cartAtPrice([cartLine as DiscountCartLine, other], 'line-9', usd, [], 4100), { total_usd: total, off_by_hand_usd: off, pricing_source: source, display_price_mode: mark } = quoteSaleCartLines(cart, [], 4100).get('line-9')!
    assert.equal(cart[1], other, 'no other line is touched')
    return [total, off, source, mark]
  }
  for (const [name, fields] of [['a discount in percent', { manual_discount_type: 'percent', manual_discount_value: 50 }], ['a typed price', { selling_price_input_usd: 5 }], ['a typed price with a discount', { selling_price_input_usd: 8, manual_discount_type: 'fixed', manual_discount_value: 1 }]] as const) {
    assert.deepEqual(at(item(fields), 6), [12, 8, 'manual', undefined], `${name}: at the approved price`)
    assert.deepEqual(at(item(fields), null), [20, 0, 'selling', undefined], `${name}: at the normal price`)
  }
  const wholesale = { selling_price_input_usd: 5, display_price_mode: 'wholesale' }
  assert.deepEqual(at(item(wholesale), null), [14, 0, 'wholesale', 'wholesale'], 'on a line marked wholesale that is the wholesale price')
  assert.deepEqual(at(item(wholesale), 6), [12, 2, 'manual', 'wholesale'], 'the mark stays')
  assert.deepEqual(at(item(wholesale, { ...priced, wholesale_price_usd: 0 }), null), [20, 0, 'selling', 'wholesale'], 'a wholesale price of 0 is none')
  const promoted = { ...priced, discount_enabled: 1, discount_type: 'percent', discount_percent: 30 }
  assert.deepEqual(at(item({ selling_price_input_usd: 5 }, promoted), null), [14, 0, 'promotion', undefined], 'with a promotion the normal price is the promotion price')
}
console.log('PASS the till knows when to ask, and which answer still counts')

for (const [lang, title, whole, own, product, customer] of [['en', 'Discount 40% · $10.00 to $6.00 each', 'Discount 40% on the whole sale · $100.00 to $60.00', 'This price needs an OK · $1.00', 'Serum × 2 · Customer: Vuthy', 'Customer: General'],
  ['km', 'បញ្ចុះតម្លៃ 40% · $10.00 ទៅ $6.00 ក្នុងមួយ', null, null, null, null]] as const) {
  const words = { t: (key: string) => packs[lang][key], fmtUSD: (amount: number) => `$${amount.toFixed(2)}` }
  const facts: DiscountFacts = { product: 'Serum', quantity: 2, item_count: 1, price_before_usd: 10, price_after_usd: 6, percent: 40, customer_name: 'Vuthy', reason: 'Regular customer' }
  const several: DiscountFacts = { ...facts, product: 'Serum × 2, Soap × 8', quantity: 10, item_count: 2, whole_sale: true, price_before_usd: 100, price_after_usd: 60, customer_name: null }
  assert.equal(discountTitleText(facts, words), title)
  if (whole !== null) assert.equal(discountTitleText(several, words), whole)
  if (own !== null) assert.equal(discountTitleText({ ...facts, quantity: 1, price_before_usd: null, price_after_usd: 1, percent: null }, words), own)
  if (product !== null) assert.deepEqual(discountLines(facts, words), [product, 'Reason: Regular customer'])
  if (customer !== null) assert.deepEqual([discountLines(several, words)[0], discountLines({ ...facts, customer_name: undefined }, words)[0]], [`Serum × 2, Soap × 8 · ${customer}`, 'Serum × 2'], 'nobody is the general customer; a reader who may not see the customer reads none')
  for (const outcome of ['approved', 'used', 'not_used', 'withdrawn', 'asked_again', 'expired'] as const) assert.ok(discountOutcomeText(outcome, 'R-1', words), `${lang}: ${outcome}`)
  assert.equal(discountOutcomeText('used', 'R-1', words), packs[lang].approval_outcome_used.replace('{receipt}', 'R-1'), `${lang}: the receipt number stands without braces`)
  assert.doesNotMatch([discountTitleText(facts, words), discountTitleText(several, words), ...discountLines(facts, words), discountEntryText({ action: 'discount_changed', entity: 'discount_request', details: JSON.stringify({ ...facts, price_answered_usd: 7 }) }, words)].join(' '), /[{}]/, `${lang}: no place for a value is left in a text`)
  const entry = (action: string, details: unknown, entity = 'discount_request') => discountEntryText({ action, entity, details: JSON.stringify(details) }, words)
  assert.ok(entry('discount_changed', { ...facts, price_answered_usd: 7, percent_answered: 30, note: 'Not lower' })?.includes('$7.00'))
  assert.match(entry('discount_confirmed', { ...facts, receipt_number: 'R-1' }, 'sale')!, /Serum × 2.*Vuthy.*R-1$/)
  assert.deepEqual([entry('update', facts, 'sale'), entry('discount_asked', { count: 1 }), discountEntryText({ action: 'discount_asked', entity: 'discount_request', details: 'not json' }, words)], [null, null, null])
  assert.doesNotMatch(JSON.stringify([entry('discount_asked', { ...facts, below_cost: true }), discountLines(facts, words)]), /cost/i)
}
assert.deepEqual([linkedAnswer({ price: '6' }, 10), linkedAnswer({ price: '6,5' }, 10), linkedAnswer({ percent: '40' }, 10), linkedAnswer({ percent: '33.33' }, 10), linkedAnswer({ price: '3' }, null)],
  [{ price: 6, percent: 40 }, { price: 6.5, percent: 35 }, { price: 6, percent: 40 }, { price: 6.67, percent: 33.33 }, { price: 3, percent: null }], 'the price and the percentage follow each other')
assert.deepEqual([linkedAnswer({ price: '' }, 10), linkedAnswer({ price: '-1' }, 10), linkedAnswer({ price: 'x' }, 10), linkedAnswer({ percent: '101' }, 10), linkedAnswer({ percent: '10' }, null)], [null, null, null, null, null])
console.log('PASS a request reads the same everywhere, in both languages')

{
  const cart: DiscountCartLine[] = [{ id: 7, name: 'Serum', quantity: 2, branch_id: 1, manual_discount_type: 'percent', manual_discount_value: 25, cost_price_usd: 4 }, { id: 8, name: 'Soap', quantity: 1, branch_id: 1, selling_price_input_usd: 3, display_price_mode: 'wholesale', batch_id: 5 }]
  const quotes = new Map(cart.map((item, index) => [String(item.id), { client_line_key: `k${index}`, pricing_source: 'line', pricing_quote: { index }, total_usd: 10, off_by_hand_usd: index }]))
  const keyOf = (item: DiscountCartLine) => String(item.id)
  assert.deepEqual(cartDiscountLines(cart, quotes, keyOf), [{ key: 'k0', product_id: 7, quantity: 2, total_usd: 10, off_by_hand_usd: 0 }, { key: 'k1', product_id: 8, quantity: 1, total_usd: 10, off_by_hand_usd: 1 }])
  assert.equal(cartDiscountLines(cart, null, keyOf), null)
  assert.equal(cartDiscountLines(cart, new Map([...quotes].slice(1)), keyOf), null, 'half the prices are no prices')
  const order = { cart, branchId: 1, customerId: 12, saleDiscountUsd: 2, exchangeRate: 4100, saleNumber: 'sale_1' }, body = discountAskBody(order, quotes, keyOf)
  assert.deepEqual([body.customer_id, discountAskBody({ ...order, customerId: null }, quotes, keyOf).customer_id], [12, null])
  assert.doesNotMatch(JSON.stringify(body), /customer_name/, 'the server reads the name itself')
  assert.deepEqual([body.client_request_id, body.discount_usd, body.items[0].manual_discount_value, body.items[0].pricing_quote], ['sale_1', 2, 25, { index: 0 }])
  assert.deepEqual([body.items[1].selling_price_input_usd, body.items[1].display_price_mode, body.items[1].batch_id], [3, 'wholesale', 5])
  assert.doesNotMatch(JSON.stringify(body), /cost/, 'the request says nothing about costs')
  assert.deepEqual([typedPriceFields({ display_price_mode: 'wholesale' }), typedPriceFields({ selling_price_input_usd: 3 })], [{}, { selling_price_input_usd: 3 }], 'only a typed price goes with what it is compared to')
}
console.log('PASS the till sends the order the way a sale of it would go')

for (const lang of ['en', 'km']) {
  const t = (key: string) => packs[lang][key]
  assert.equal(discountTitle(25, t), packs[lang].approval_needed_discount.replace('{percent}', '25'))
  for (const [code, params] of [['discount_ok_required', { limit: 20, percent: null }], ['discount_ok_waiting', undefined]] as const) {
    const error = Object.assign(new Error('This price needs an OK.'), { status: 409, code, params })
    assert.equal(saleSubmitRefusalText(error, t), packs[lang][code])
    assert.equal(saleRefusalReleaseKind(error), 'definitive', 'a refused order can be changed again')
  }
  const said = (error: unknown) => discountAskRefusalText(error, t)
  assert.equal(said(new TypeError('Failed to fetch')), packs[lang].discount_ask_failed)
  assert.equal(said(Object.assign(new Error('x'), { code: 'request_timeout' })), packs[lang].discount_ask_failed)
  assert.equal(said(Object.assign(new Error('x'), { code: 'admin_confirmation_refused' })), packs[lang].admin_confirmation_refused)
  assert.equal(said(Object.assign(new Error('x'), { code: 'discount_ask_prices_updated' })), packs[lang].discount_ask_prices_updated, 'prices that were read again are said as that')
}
for (const lang of ['en', 'km']) {
  const words = { t: (key: string) => packs[lang][key], fmtUSD: (amount: number) => `$${amount.toFixed(2)}` }
  const cart: DiscountCartLine[] = [{ id: 7, cart_line_id: 'a', name: 'Serum', quantity: 2 }, { id: 8, cart_line_id: 'b', name: 'Soap', quantity: 1 }]
  const over = [line('a', 10, 10, 2)], request: DiscountRequest = { ...asked(over, 'approved'), why: null, answer: { price_usd: 6, percent: 40, note: 'Only today', asked: discountAsked([line('a', 12, 8, 2)], 0) } }
  const said = (kind: 'needed' | 'open' | 'approved' | 'changed' | 'rejected', of: Partial<DiscountRequest> = {}, lines = cart, stale = false) => discountStateText({ kind, percent: 50, stale }, { ...request, ...of }, lines, words)
  const price = packs[lang].approval_given_at.replace('{price}', '$6.00')
  assert.deepEqual([said('changed'), said('changed', {}, cart.slice(0, 1))], [{ text: `Serum · ${price}`, note: 'Only today' }, { text: price, note: 'Only today' }], 'which product, where there are several')
  assert.equal(said('changed', { answer: { ...request.answer!, asked: { ...request.answer!.asked, sale: true } } }).text, `${packs[lang].pos_discount_whole_sale} · ${price}`)
  assert.deepEqual(said('approved'), { text: packs[lang].approval_given.replace('{name}', 'Dara'), note: 'Only today' })
  assert.deepEqual([said('rejected', { why: 'Too much' }).text, said('rejected').text], [packs[lang].approval_rejected_why.replace('{reason}', 'Too much'), packs[lang].rejected])
  assert.deepEqual([said('needed').text, said('needed', {}, cart, true).text], [packs[lang].approval_needed_discount.replace('{percent}', '50'), packs[lang].approval_order_changed])
  for (const key of ['approval_use_price', 'approval_normal_price', 'approval_choose_price', 'approval_change', 'approval_price_up_to', 'approval_enter_price']) assert.ok(packs[lang][key], `${lang}: ${key}`)
}
assert.equal(discountTitle(null, (key) => packs.en[key]), 'This price needs an OK')
for (const text of ['approval_needed_price', 'discount_ok_required', 'discount_ok_waiting', 'discount_ask_failed'].map((key) => packs.en[key])) assert.doesNotMatch(text, /cost/i, 'the cashier is not told why')
console.log('PASS every answer has a sentence in both languages, and none of them says the cost')

{
  const person = (permissions: Record<string, unknown>) => ({ role_code: 'staff', permissions: JSON.stringify(permissions) })
  const full = { review: true, pos: true, product_cost_view: true }
  assert.equal(answersDiscounts({ role_code: 'admin' }, '20'), true)
  assert.equal(answersDiscounts({ role_code: 'admin' }, ''), false, 'without a limit nobody reads the list')
  assert.equal(answersDiscounts(person(full), '20'), true, 'who may approve on the Review page')
  for (const [key, value] of [['review', 'view'], ['pos', false], ['product_cost_view', false]] as const) assert.equal(answersDiscounts(person({ ...full, [key]: value }), '20'), false, `not with ${key} ${value}`)
}
console.log('PASS the pop-up is for the people who may answer')

{
  const listeners = new Map<string, Set<(event: Event) => void>>()
  const fakeWindow = {
    addEventListener: (type: string, listener: (event: Event) => void) => { listeners.set(type, (listeners.get(type) ?? new Set()).add(listener)) },
    removeEventListener: (type: string, listener: (event: Event) => void) => { listeners.get(type)?.delete(listener) },
  }
  const had = (globalThis as { window?: unknown }).window
  Object.assign(globalThis, { window: fakeWindow })
  const say = (type: string, detail: unknown) => { for (const listener of listeners.get(type) ?? []) listener(new CustomEvent(type, { detail })) }
  const heard: (RequestNews | null)[] = []
  const stop = onRequestNews((news) => { heard.push(news) })
  const after = (act: () => void) => { heard.length = 0; act(); return [...heard] }
  assert.deepEqual(after(() => say('sync:status', { connected: true })), [null], 'the first connection: something may have been asked before it stood')
  assert.deepEqual(after(() => say('sync:status', { connected: true })), [], 'said twice is asked once')
  assert.deepEqual(after(() => say('sync:update', { channel: 'pendingActions', payload: { id: 9, status: 'open', action: 'discount' } })), [{ id: 9, status: 'open', discount: true }])
  assert.deepEqual(after(() => say('sync:update', { channel: 'pendingActions', payload: { id: 9, status: 'open' } })), [{ id: 9, status: 'open', discount: false }], 'an edit that waits for a review is no discount')
  assert.deepEqual(after(() => say('sync:update', { channel: 'sales', payload: { id: 9 } })), [])
  assert.deepEqual(after(() => say('sync:update', { channel: 'pendingActions', reason: FOREGROUND_RESUME_REASON })), [], 'back on the page with the connection up: nothing was missed')
  assert.deepEqual(after(() => say('sync:update', { channel: 'pendingActions', reason: 'foreground-resume-gap' })), [null], 'back after the connection was down')
  assert.deepEqual(after(() => { say('sync:status', { connected: false }); say('sync:status', { connected: true }) }), [null], 'and after a drop')
  stop()
  assert.deepEqual(after(() => say('sync:status', { connected: true })), [])
  Object.assign(globalThis, { window: had })
}
console.log('PASS the lists are read when something happened, never on a clock')

{
  const pos = read('../src/components/pos/POS.tsx'), hook = read('../src/components/pos/useDiscountApproval.tsx'), popups = read('../src/components/shared/ApprovalPopups.tsx'), store = read('../src/components/shared/waitingApprovals.ts')
  const gate = pos.indexOf('if (discountApproval.stopsSale()) return'), frozen = pos.indexOf('checkoutInFlightRef.current = true\n', gate), sent = pos.indexOf('checkoutRequestIdsRef.current.set', gate)
  assert.ok(gate > 0 && gate < frozen && frozen < sent, 'asked before the order is frozen or sent')
  assert.equal(pos.split('if (discountApproval.refused(').length, 3, 'the first press and the press on a frozen order both open the window')
  assert.match(pos, /\n {6}discount_request_id: active\.discountRequest\?\.id,\n/)
  assert.match(hook, /code !== 'discount_ok_required'\) return false\n\s+rereadLimit\(\)/, 'a till with an older limit reads it again')
  for (const [name, text] of [['the till', hook], ['the pop-up', popups], ['the list', store]]) assert.doesNotMatch(text, /setInterval|autoFocus|\.focus\(/, `${name} has no clock and takes no focus`)
  assert.match(hook, /state\.kind === 'changed'\) \{ notify\(t\('approval_choose_price'\), 'error'\); return true \}/, 'the cashier chooses the price, the sale does not')
  assert.equal(hook.split('notify(').length, 2, 'an answer shows in the order only')
  assert.match(popups, /page === 'pos' \|\| busyPages\.includes\(page\)/, 'on the till the bell only counts')
  for (const name of ['sales/SaleDetailModal', 'returns/NewReturnModal', 'returns/EditReturnModal', 'returns/NewSupplierReturnModal']) assert.match(read(`../src/components/${name}.tsx`), /\n {2}useNoApprovalPopups\(\)\n/, `${name}: nothing lies over it`)
  assert.equal(settingsBucketForKey('pos_discount_admin_percent'), 'sales_policy')
  assert.ok(getSettingsRefreshChannels({ pos_discount_admin_percent: '30' }).includes('pos'), 'an open till hears of a new limit')
}
console.log('PASS the till asks before the order is frozen, and sends the request with the sale')

{
  // The cashier serves the next customer while the first order waits: its tab says that the answer is there, and which one.
  const { build } = await import('esbuild'), { createRequire } = await import('node:module'), { createElement } = await import('react'), { renderToStaticMarkup } = await import('react-dom/server')
  const entry = new URL('../src/components/pos/useDiscountApproval.tsx', import.meta.url)
  const bundle = await build({ entryPoints: [decodeURIComponent(entry.pathname).replace(/^\/(?=[A-Za-z]:)/, '')], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], define: { 'import.meta.env': '{}' }, logLevel: 'error' })
  const module = { exports: {} as { DiscountAnswerMark: (props: { request: DiscountRequest | undefined; t: (key: string) => string }) => null } }
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)
  const mark = (status?: DiscountRequest['status']) => renderToStaticMarkup(createElement(module.exports.DiscountAnswerMark, { request: status && { id: 7, status, by: null, why: null, percent: 30, asked: null, customer_id: null }, t: (key) => `<${key}>` }))
  assert.match(mark('approved'), /aria-label="&lt;approved&gt;"[^>]*>✓</)
  assert.match(mark('rejected'), /aria-label="&lt;rejected&gt;"[^>]*>!</)
  assert.deepEqual([mark(), mark('open'), mark('ended')], ['', '', ''], 'nothing to look at')
  assert.match(read('../src/components/pos/POS.tsx'), /resolvedActiveId === order\.id \? null : <DiscountAnswerMark request=\{order\.discountRequest\} t=\{t\} \/>/, 'the order on screen says it in words')
}
console.log('PASS the tab of another open order shows that its request was answered')
