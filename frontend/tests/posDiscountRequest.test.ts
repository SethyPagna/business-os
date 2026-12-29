// A discount the cashier may not give alone, on the page: when the till asks, what it sends, whose answer it shows and who gets the pop-up. The server's side is
// cloudflare/scripts/test-sale-discount-admin-pure.cjs; that both sides count the same is pinned there.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { onRequestNews, type DiscountRequest, type RequestNews } from '../src/api/discountRequestTransport.ts'
import { saleSubmitRefusalText } from '../src/api/saleSubmitErrors.ts'
import { saleRefusalReleaseKind } from '../src/components/pos/cashShiftRefusalRelease.ts'
import { cartDiscountLines, discountAskBody, discountAskRefusalText, discountState, discountTitle, typedPriceFields, type DiscountCartLine } from '../src/components/pos/discountRequest.ts'
import { getCartLineId, quoteSaleCartLines } from '../src/components/pos/posCore.ts'
import { answersDiscounts } from '../src/utils/discountApprover.ts'
import { discountAsked, discountNeed, type DiscountedLine } from '../src/utils/discountLimit.ts'
import { FOREGROUND_RESUME_REASON } from '../src/utils/permissionRefreshAccumulator.ts'
import { settingsBucketForKey } from '../src/utils/portalPermissions.ts'
import { getSettingsRefreshChannels } from '../src/utils/settingsRefresh.ts'

const read = (path: string) => fs.readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
const packs = Object.fromEntries(['en', 'km'].map((lang) => [lang, JSON.parse(read(`../src/lang/${lang}.json`)) as Record<string, string>]))
const line = (key: string, total: number, off: number, quantity = 1): DiscountedLine => ({ key, product_id: 7, quantity, total_usd: total, off_by_hand_usd: off })
const asked = (lines: DiscountedLine[], status: DiscountRequest['status'], limit = 20, saleDiscount = 0): DiscountRequest => {
  const need = discountNeed(lines, saleDiscount, limit)!
  return { id: 3, status, by: 'Dara', why: null, percent: need.percent, asked: discountAsked(lines, saleDiscount) }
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
  assert.equal(discountState([...over, line('c', 5, 0)], 0, '20', asked(over, 'approved')).kind, 'approved', 'another product at its full price changes nothing')
  assert.deepEqual(discountState([line('a', 7, 3), line('b', 90, 0)], 0, '20', asked(over, 'approved')), { kind: 'needed', percent: 30, stale: true }, 'another price needs another yes')
  assert.deepEqual(discountState([line('a', 15, 5, 2), line('b', 90, 0)], 0, '20', asked(over, 'approved')), { kind: 'needed', percent: 25, stale: true }, 'and so does another quantity')
  assert.deepEqual(discountState([line('b', 90, 0)], 0, '20', asked(over, 'open')), { kind: 'none', percent: null, stale: true }, 'the product was taken off: nobody has to answer')
  assert.deepEqual(discountState([over[0], line('b', 45, 45)], 0, '20', asked(over, 'approved')), { kind: 'needed', percent: 50, stale: false }, 'a yes for one product is no yes for the next')
  const whole = [line('a', 10, 0), line('b', 10, 0)]
  assert.deepEqual(discountState(whole, 6, '20', asked(whole, 'approved', 20, 6)).kind, 'approved')
  assert.deepEqual(discountState([...whole, line('c', 1, 0)], 6, '20', asked(whole, 'approved', 20, 6)).stale, true, 'a yes for the whole sale is about every line')
  const belowCost: DiscountRequest = { id: 4, status: 'open', by: null, why: null, percent: null, asked: { lines: [{ key: 'a', product_id: 7, quantity: 1, total_usd: 9.5, asked: true }], sale: false, discount_usd: 0 } }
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
console.log('PASS the till knows when to ask, and which answer still counts')

{
  const cart: DiscountCartLine[] = [{ id: 7, name: 'Serum', quantity: 2, branch_id: 1, manual_discount_type: 'percent', manual_discount_value: 25, cost_price_usd: 4 }, { id: 8, name: 'Soap', quantity: 1, branch_id: 1, selling_price_input_usd: 3, display_price_mode: 'wholesale', batch_id: 5 }]
  const quotes = new Map(cart.map((item, index) => [String(item.id), { client_line_key: `k${index}`, pricing_source: 'line', pricing_quote: { index }, total_usd: 10, off_by_hand_usd: index }]))
  const keyOf = (item: DiscountCartLine) => String(item.id)
  assert.deepEqual(cartDiscountLines(cart, quotes, keyOf), [{ key: 'k0', product_id: 7, quantity: 2, total_usd: 10, off_by_hand_usd: 0 }, { key: 'k1', product_id: 8, quantity: 1, total_usd: 10, off_by_hand_usd: 1 }])
  assert.equal(cartDiscountLines(cart, null, keyOf), null)
  assert.equal(cartDiscountLines(cart, new Map([...quotes].slice(1)), keyOf), null, 'half the prices are no prices')
  const body = discountAskBody({ cart, branchId: 1, saleDiscountUsd: 2, exchangeRate: 4100, saleNumber: 'sale_1' }, quotes, keyOf)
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
  assert.equal(settingsBucketForKey('pos_discount_admin_percent'), 'sales_policy')
  assert.ok(getSettingsRefreshChannels({ pos_discount_admin_percent: '30' }).includes('pos'), 'an open till hears of a new limit')
}
console.log('PASS the till asks before the order is frozen, and sends the request with the sale')
