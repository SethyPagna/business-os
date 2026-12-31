// A refused sale never locks an order for good. The till freezes an order with a request id before it sends it; a refusal used to free it only for a
// listed code, so one the list did not know (wrong change, a received date sold out on another till) froze the order until the browser storage was
// cleared by hand, and six such orders stopped the till. The rule is turned round: every answered 4xx frees the order once the receipt check says
// "not recorded", except the short KEPT_SALE_REFUSALS list, each with what ends the wait. No answer, a timeout, 408, 429 and 5xx stay frozen.
// This drives the real extracted handleCheckout and releaseCashShiftRefusal over one fake scope, and reads every answer of the real server handler.
// Mutants killed (each turns one assertion red):
//   the status check is dropped (a 5xx frees)                            -> "a 5xx never releases"
//   only listed codes free again                                         -> "a refusal without a code releases the order"
//   the receipt proof is skipped                                         -> "a committed receipt is shown, never released"
//   a definitive refusal also re-reads the shift                         -> "only the shift refusal re-reads the shift"
//   the retry catch does not release                                     -> "a repeated delivery_contact_missing releases the order"
//   the first-press catch does not release                               -> "both refusal catches release a definitive refusal"
//   a timeout (loader_timeout) is treated as definitive                  -> "a timeout and a network loss stay frozen"
//   another account's refusal frees the order                            -> "the keep list is exact"
//   the server gains a refusal the test cannot read                      -> "every answer of the sale create handler is readable"
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import ts from 'typescript'
import { saleSubmitRefusalText } from '../src/api/saleSubmitErrors.ts'
import { cashShiftRefusalOutcome, KEPT_SALE_REFUSALS, saleRefusalReleaseKind } from '../src/components/pos/cashShiftRefusalRelease.ts'
import { newSaleRequestId, savedSaleIsSent, savedSalePaidOtherwise } from '../src/components/pos/posOrderTabs.ts'
import { withoutGoneCustomer } from '../src/components/pos/posOrderCustomer.ts'
import { saleStatusDisplay } from '../src/utils/saleStatusDisplay.ts'
import { OFFLINE_OWNER_REVIEW_MESSAGE } from '../src/api/offlineQueueOwnership.ts'

const posSource = readFileSync(new URL('../src/components/pos/POS.tsx', import.meta.url), 'utf8').replace(/\r\n?/g, '\n')
const posAst = ts.createSourceFile('owned.tsx', posSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
function extract(name: string): string {
  let result = ''
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) result = node.getText(posAst)
    if (ts.isVariableDeclaration(node) && node.name.getText(posAst) === name && node.initializer) result = `const ${name} = ${node.initializer.getText(posAst)}`
    ts.forEachChild(node, visit)
  }
  visit(posAst)
  assert.ok(result, name)
  return result
}
const compile = (source: string, name: string): string => ts.transpileModule(`${source}\nreturn {${name}}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
const evaluate = (code: string, context: Record<string, unknown>): any => new Function(...Object.keys(context), code)(...Object.values(context))

/** The catch of handleCheckout's fresh send (the first press): the real code, the one that holds `submittedRequestId`. */
function firstPressCatchBlock(): string {
  let block = ''
  const visit = (node: ts.Node) => { if (ts.isCatchClause(node) && node.block.getText(posAst).includes('const releaseKind = submittedRequestId ?')) block = node.block.getText(posAst); ts.forEachChild(node, visit) }
  visit(posAst)
  assert.ok(block, 'the first-press catch is in handleCheckout')
  return block
}
const RETRY_CODE = compile(`${extract('sayCustomerGone')}\n${extract('releaseCashShiftRefusal')}\n${extract('keepChangedOrder')}\n${extract('notedReceipt')}\n${extract('handleCheckout')}`, 'handleCheckout')
const FIRST_PRESS_CODE = compile(`${extract('sayCustomerGone')}\n${extract('releaseCashShiftRefusal')}\nasync function firstPress(e, submittedRequestId) ${firstPressCatchBlock()}`, 'firstPress')

type Order = { id: string; checkoutRequestId: string; checkoutPayload?: Record<string, unknown>; checkoutReviewRequestId?: string; saleRequestId?: string; earlierReceipt?: string }
type Refusal = Error & { status?: number; code?: string }

/** `stored`: the order exactly as an older version left it in the browser storage. `recordedOnPress`: the press (counted from 1) the server records.
 *  `savedSale`: the sale the server has under this number, found by the receipt check with this number (counted from 1). */
async function scenario(refusal: Refusal, options: { receipt?: boolean; lookupFails?: boolean; stored?: string; recordedOnPress?: number; savedSale?: Record<string, unknown>; savedFrom?: number; pack?: Record<string, string> } = {}) {
  let looked = 0
  let orders: Order[] = JSON.parse(options.stored ?? JSON.stringify([{ id: 'order-1', checkoutRequestId: 'frozen-1', checkoutPayload: { client_request_id: 'frozen-1' } }]))
  const activeOrder: Record<string, unknown> = { ...orders[0] }
  const ref = { current: new Map([['order-1', 'frozen-1']]) }
  const events: string[] = []
  const notes: string[] = []
  const sent: Array<Record<string, unknown>> = []
  const closed: unknown[] = []
  let recorded: unknown = null
  const shared = {
    captureActorReadScope: () => ({}), isActorReadScopeCurrent: () => true, assertActorSessionDispatchAllowed: () => {},
    cashShiftRefusalOutcome, saleRefusalReleaseKind, newSaleRequestId, takeOrdersFromOtherTab: () => false, discountApproval: { stopsSale: () => false, refused: () => false }, SHIFT_STATE_CHANGED_EVENT: 'shift-state-changed', window: { dispatchEvent: (event: { type: string }) => { events.push(event.type) } },
    Event: class { type: string; constructor(type: string) { this.type = type } },
    CustomEvent: class { type: string; constructor(type: string) { this.type = type } },
    checkoutInFlightRef: { current: false }, checkoutRequestIdsRef: ref, resolvedActiveId: 'order-1',
    getSaleWriteTransport: async () => ({ recoverSaleCreateReceipt: async () => {
      if (options.lookupFails) throw new Error('network')
      looked += 1
      if (options.savedSale && looked >= (options.savedFrom ?? 1)) return { committed: true, response: { id: options.savedSale.id, duplicate: true, sale: options.savedSale } }
      return options.receipt ? { committed: true, response: { id: 7 } } : { committed: false }
    } }),
    setOrders: (update: (previous: Order[]) => Order[]) => { orders = update(orders); for (const key of Object.keys(activeOrder)) delete (activeOrder as Record<string, unknown>)[key]; Object.assign(activeOrder, orders[0]) },
    setLoading: () => {}, notify: (message: string) => notes.push(message), t: (key: string) => options.pack?.[key] ?? key,
    withoutGoneCustomer, setShowCustomer: () => {}, cartViewMode: 'all', setPersistedCartViewMode: () => {},
    saleStatusDisplay, getStatusBadgeLabel: (status: string, t: (key: string) => string) => t(`status_${status}`).replace(/^[⏳🚚\s]+/u, ''), fmtUSD: (value: number) => `$${value.toFixed(2)}`, fmtKHR: (value: number) => `${value}r`,
    getErrorMessage: (error: Error) => error.message, saleSubmitRefusalText: () => null, localizeBranchRuleError: (value: string) => value,
    withLoaderTimeout: (fn: () => unknown) => fn(), POS_CHECKOUT_TIMEOUT_MS: 45000,
    createPosSale: async (body: Record<string, unknown>) => { sent.push(body); if (sent.length === options.recordedOnPress) return { id: 7 }; throw refusal },
    frozenSaleCheckoutBody: (id: string, payload: unknown) => ({ ...(payload as object), client_request_id: id }),
    canonicalSaleReceipt: (value: { sale?: unknown }) => value.sale ?? value, savedSaleIsSent, savedSalePaidOtherwise, isSaleRecorded: (value: { id?: unknown } | null) => !!value?.id, SaleCheckoutRecoveryRequiredError: class extends Error {},
    assertPosCheckoutOwner: (payload: Record<string, unknown> | undefined) => { if (!payload || !payload.client_request_id) throw new Error(OFFLINE_OWNER_REVIEW_MESSAGE) },
    loading: false, savingBlocked: false, savingBlockedText: '', user: { id: 1 }, moneyVersion: 0,
    setReceiptQueue: (update: (previous: unknown[]) => unknown[]) => { recorded = update([]) }, closeOrder: (...args: unknown[]) => { closed.push(args) }, loadCatalogData: () => {}, POS_CHECKOUT_SYNC_SOURCE: 'pos',
    active: activeOrder, ordersRef: { current: [activeOrder] },
  }
  const { handleCheckout } = evaluate(RETRY_CODE, shared)
  const { firstPress } = evaluate(FIRST_PRESS_CODE, { ...shared, checkoutScope: {}, finishRecorded: (result: unknown) => { recorded = [result] }, posCopy: (en: string) => en })
  return { handleCheckout, firstPress, firstPressError: refusal, ref, notes, events, sent, closed, get orders() { return orders }, get dispatched() { return sent.length }, get recorded() { return recorded } }
}
const refusal = (status: number | undefined, code: string | undefined, message = 'refused'): Refusal => Object.assign(new Error(message), { status, code })
const released = (run: Awaited<ReturnType<typeof scenario>>) => run.orders[0].checkoutRequestId === '' && run.orders[0].checkoutPayload === undefined && !run.ref.current.has('order-1')
/** The same refusal on the first press and on a repeated press of the frozen order. */
async function freedOnBothPresses(error: () => Refusal): Promise<[boolean, boolean]> {
  const first = await scenario(error())
  await first.firstPress(first.firstPressError, 'frozen-1')
  const repeated = await scenario(error())
  await repeated.handleCheckout()
  assert.equal(repeated.dispatched, 1, 'the frozen retry was sent once and refused')
  return [released(first), released(repeated)]
}

console.log('--- a repeated definitive refusal releases the order')
{
  const run = await scenario(refusal(409, 'delivery_contact_missing'))
  await run.handleCheckout()
  assert.equal(run.dispatched, 1, 'the frozen retry was sent once and refused')
  assert.equal(released(run), true, 'a repeated delivery_contact_missing releases the order')
  assert.deepEqual(run.notes, ['refused'], 'the cashier is still told why')
  assert.deepEqual(run.events, [], 'only the shift refusal re-reads the shift')
  run.notes.length = 0
  await run.handleCheckout()
  assert.deepEqual(run.notes, ['money_precision_unavailable'], 'the next press is a fresh checkout, not the frozen retry')
  assert.equal(run.dispatched, 1, 'nothing is resent from the old frozen body')
  console.log('PASS delivery_contact_missing releases once and the next press is fresh')
}

console.log('--- an earlier press landed after the order was opened again and changed')
{
  const early = { id: 7, receipt_number: '20261228-101500', customer_id: null, customer_name: 'Buyer A', total_usd: 10, items: [{ product_id: 1, quantity: 2 }] }
  const body = (more: object) => ({ client_request_id: 'frozen-1', customer_id: null, customer_name: 'Buyer A', total_usd: 10, items: [{ id: 1, quantity: 2 }], ...more })
  const stored = (payload: object) => JSON.stringify([{ id: 'order-1', saleRequestId: 'frozen-1', checkoutRequestId: 'frozen-1', checkoutReviewRequestId: 'frozen-1', checkoutPayload: payload }])
  const changed = body({ customer_name: 'Buyer B', total_usd: 15, items: [{ id: 3, quantity: 3 }] })
  // The receipt check before the resend finds the early sale; or it lands between that check and the one after the refusal.
  for (const savedFrom of [1, 2]) {
    const run = await scenario(refusal(409, 'insufficient_stock_for_item'), { stored: stored(changed), savedSale: early, savedFrom })
    await run.handleCheckout()
    const [order] = run.orders
    assert.deepEqual([run.closed, order.checkoutRequestId, order.checkoutPayload, order.checkoutReviewRequestId, order.earlierReceipt], [[], '', undefined, undefined, '20261228-101500'], `check ${savedFrom}: the changed order stays open`)
    assert.ok(/^sale_/.test(String(order.saleRequestId)) && !run.ref.current.has('order-1'), 'under a number of its own')
    assert.deepEqual([run.notes, run.recorded], [['pos_earlier_press_saved'], [early]], 'the page says so and shows the receipt that was saved')
    const same = await scenario(refusal(409, 'insufficient_stock_for_item'), { stored: stored(body({})), savedSale: early, savedFrom })
    await same.handleCheckout()
    assert.deepEqual([same.closed, same.notes, same.recorded], [[['order-1', true]], [], [early]], `check ${savedFrom}: an order that was not changed is that sale, and closes`)
  }
  for (const language of ['en', 'km']) assert.match(JSON.parse(readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')).pos_earlier_press_saved, /\{number\}/, language)
  const review = extract('reviewCheckoutPrices')
  assert.match(review, /if \(!keepChangedOrder\(orderId, proof\.response, receipt, order\.checkoutPayload\)\) closeOrder\(orderId, true\)/, 'the price review closes only the order that was saved')
  assert.equal(posSource.match(/closeOrder\([^()]*, true\)/g)?.length, 2, 'and nothing else closes an order as sold')
  console.log('PASS a changed order is not closed by the sale of an earlier press')
}

console.log('--- the customer was removed or changed before the sale was saved')
{
  const customer = { id: 9, name: 'Sokha', phone: '012345678', address: 'Street 1', membership_number: 'M-9' }
  const whole = {
    id: 'order-1', saleRequestId: 'frozen-1', checkoutRequestId: 'frozen-1', checkoutPayload: { client_request_id: 'frozen-1', customer_id: 9 },
    cart: [{ id: 1, quantity: 2, applied_price_usd: 7.5, batch_id: 12 }], discountUsd: '1', isDelivery: true, deliveryFeeUsd: '1.5', selectedDelivery: { id: 4 }, note: 'Call first',
    paymentDetails: [{ id: 'p', method: 'ABA Bank', usd: '10', khr: '' }], customer, customerSearch: 'Sokha', membershipDiscountUsd: '2', membershipDiscountKhr: '', membershipRedeemUnits: '4',
  }
  const pack = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
  for (const press of ['the first press', 'a press again']) {
    // The answer of POST /api/sales, word for word.
    const run = await scenario(refusal(409, 'customer_state_conflict', 'The selected customer changed before the sale was saved. Review the customer and try again.'), { stored: JSON.stringify([whole]), pack })
    if (press === 'the first press') await run.firstPress(run.firstPressError, 'frozen-1')
    else await run.handleCheckout()
    const { customer: left, customerSearch, goneCustomer, membershipDiscountUsd, membershipDiscountKhr, membershipRedeemUnits, checkoutRequestId, checkoutPayload, checkoutReviewRequestId, ...rest } = run.orders[0] as unknown as Record<string, unknown>
    const { customer: _c, customerSearch: _s, membershipDiscountUsd: _u, membershipDiscountKhr: _k, membershipRedeemUnits: _r, checkoutRequestId: _i, checkoutPayload: _p, ...kept } = whole
    assert.deepEqual(rest, kept, `${press}: products, prices, payment, discount, delivery and note stay, under the same number`)
    assert.deepEqual([checkoutRequestId, checkoutPayload, checkoutReviewRequestId], ['', undefined, undefined], `${press}: the order can be changed and sold again`)
    assert.deepEqual([(left as { id?: unknown }).id ?? null, (left as { name: unknown }).name, customerSearch, goneCustomer], [null, '', '', 'Sokha'], `${press}: the customer who is gone is off it, or the next press would be refused the same way`)
    assert.deepEqual([membershipDiscountUsd, membershipDiscountKhr, membershipRedeemUnits], ['', '', ''], `${press}: their member discount goes with them`)
    assert.deepEqual([run.notes, run.closed], [['Sokha is no longer in Customers: choose the customer again or sell without one.'], []], `${press}: one sentence, and the order stays open`)
  }
  // An unreadable receipt check: the sale may be recorded, so nothing is taken off the frozen order.
  const unknown = await scenario(refusal(409, 'customer_state_conflict'), { stored: JSON.stringify([whole]), lookupFails: true, pack })
  await unknown.firstPress(unknown.firstPressError, 'frozen-1')
  assert.deepEqual(unknown.orders[0], whole)
  assert.match(posSource, /<div ref=\{customerSectionRef\}[\s\S]*?customerGoneHere \? <p role="status"[^\n]*pos_customer_gone[\s\S]*?id="pos-customer-search"/, 'the line stays at the customer box after the notice is gone')
  assert.match(posSource, /useEffect\(\(\) => \{\n\s+if \(customerGoneHere\) customerSectionRef\.current\?\.scrollIntoView\(\{ block: 'nearest' \}\)\n\s+\}, \[customerGoneHere\]\)/, 'and the box is brought into view once the line is drawn: Complete is pressed with it scrolled away')
  console.log('PASS a customer who is gone comes off the order, everything else stays, and one sentence says what to do')
}

console.log('--- the same order, paid another way the second time')
{
  const pack = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
  const paid = (method: string, usd = 10, khr = 0) => [{ method, amount_usd: usd, amount_khr: khr }]
  const goods = { customer_id: null, customer_name: 'Buyer A', total_usd: 10 }
  const saved = (more: object = {}) => ({ id: 7, receipt_number: '20261228-101500', ...goods, items: [{ product_id: 1, quantity: 2 }], sale_status: 'completed', delivery_pending: 0, payment_details: JSON.stringify(paid('Cash')), change_is_actual: 0, change_usd: 0, change_khr: 0, ...more })
  const sent = (more: object = {}) => ({ client_request_id: 'frozen-1', ...goods, items: [{ id: 1, quantity: 2 }], sale_status: 'completed', payment_details: paid('Cash'), change_usd: 0, change_khr: 0, ...more })
  const cases: [string, object, object, string][] = [
    ['another method', saved(), sent({ payment_details: paid('ABA Bank') }), 'Already saved as Cash. Should it be ABA Bank? Change it on this sale.'],
    ['paid, then not paid', saved(), sent({ sale_status: 'awaiting_payment', payment_details: [] }), 'Already saved as Completed, Cash. Should it be Not Paid? Change it on this sale.'],
    ['not paid, then paid', saved({ sale_status: 'awaiting_payment', payment_details: '[]' }), sent(), 'Already saved as Not Paid. Should it be Completed, Cash? Change it on this sale.'],
    ['another currency', saved(), sent({ payment_details: paid('Cash', 0, 41000) }), 'Already saved as Cash $10.00. Should it be Cash 41000r? Change it on this sale.'],
    ['one payment, then two', saved(), sent({ payment_details: [...paid('Cash', 4), ...paid('ABA Bank', 6)] }), 'Already saved as Cash. Should it be Cash + ABA Bank? Change it on this sale.'],
    ['other shares', saved({ payment_details: JSON.stringify([...paid('Cash', 5), ...paid('ABA Bank', 5)]) }), sent({ payment_details: [...paid('ABA Bank', 6), ...paid('Cash', 4)] }), 'Already saved as Cash $5.00 + ABA Bank $5.00. Should it be ABA Bank $6.00 + Cash $4.00? Change it on this sale.'],
    ['a deposit, then none', saved({ sale_status: 'awaiting_payment', payment_details: JSON.stringify(paid('Cash', 5)) }), sent({ sale_status: 'awaiting_payment', payment_details: [] }), 'Already saved as Cash $5.00. Should it be Not Paid? Change it on this sale.'],
    ['other change', saved({ payment_details: JSON.stringify(paid('Cash', 15)), change_is_actual: 1, change_usd: 5 }), sent({ payment_details: paid('Cash', 15), change_is_actual: true, change_usd: 4, change_khr: 4100 }), 'Already saved as Change $5.00. Should it be Change $4.00 + 4100r? Change it on this sale.'],
    ['to be delivered, then not', saved({ delivery_pending: 1 }), sent(), 'Already saved as Awaiting Delivery. Should it be Completed? Change it on this sale.'],
    ['cancelled since', saved({ sale_status: 'cancelled' }), sent(), 'Already saved as Cancelled. Should it be Completed? Change it on this sale.'],
    // Another total is the same sale at another price: left open, it could be sold twice.
    ['another total', saved({ total_usd: 9.33, payment_details: JSON.stringify(paid('Cash', 9.33)) }), sent({ total_usd: 10.05, payment_details: paid('Cash', 10.05) }), 'Already saved as $9.33. Should it be $10.05? Change it on this sale.'],
    ['another total, not paid', saved({ total_usd: 9.33, sale_status: 'awaiting_payment', payment_details: '[]' }), sent({ total_usd: 10.05, sale_status: 'awaiting_payment', payment_details: [] }), 'Already saved as $9.33. Should it be $10.05? Change it on this sale.'],
    ['another total and method', saved({ total_usd: 9.33, payment_details: JSON.stringify(paid('Cash', 9.33)) }), sent({ total_usd: 10.05, payment_details: paid('ABA Bank', 10.05) }), 'Already saved as $9.33, Cash. Should it be $10.05, ABA Bank? Change it on this sale.'],
    ['another total, in other shares', saved({ total_usd: 9, payment_details: JSON.stringify([...paid('Cash', 4), ...paid('ABA Bank', 5)]) }), sent({ payment_details: [...paid('Cash', 6), ...paid('ABA Bank', 4)] }), 'Already saved as $9.00, Cash $4.00 + ABA Bank $5.00. Should it be $10.00, Cash $6.00 + ABA Bank $4.00? Change it on this sale.'],
    // A delivery the shop pays leaves the total as it was.
    ['a delivery the shop pays, added', saved({ is_delivery: 0 }), sent({ is_delivery: 1, delivery_fee_usd: 1.5, delivery_fee_paid_by: 'store' }), 'Already saved as No delivery. Should it be Delivery $1.50 (Store pays)? Change it on this sale.'],
    ['a delivery, taken off', saved({ is_delivery: 1, delivery_fee_usd: 0 }), sent({ is_delivery: 0 }), 'Already saved as Delivery. Should it be No delivery? Change it on this sale.'],
    ['another fee', saved({ is_delivery: 1, delivery_fee_usd: 1, delivery_fee_paid_by: 'store' }), sent({ is_delivery: 1, delivery_fee_usd: 1.5, delivery_fee_paid_by: 'store' }), 'Already saved as Delivery $1.00 (Store pays). Should it be Delivery $1.50 (Store pays)? Change it on this sale.'],
    ['another payer of the fee', saved({ is_delivery: 1, delivery_fee_usd: 1.5, delivery_fee_paid_by: 'customer', total_usd: 11.5, payment_details: JSON.stringify(paid('Cash', 11.5)) }), sent({ is_delivery: 1, delivery_fee_usd: 1.5, delivery_fee_paid_by: 'store' }), 'Already saved as $11.50, Delivery $1.50. Should it be $10.00, Delivery $1.50 (Store pays)? Change it on this sale.'],
    ['another driver', saved({ is_delivery: 1, delivery_contact_id: 4, delivery_contact_name: 'Dara' }), sent({ is_delivery: 1, delivery_contact_id: 5, delivery_contact_name: 'Vuthy' }), 'Already saved as Delivery Dara. Should it be Delivery Vuthy? Change it on this sale.'],
  ]
  for (const [name, sale, payload, text] of cases) for (const savedFrom of [1, 2]) {
    const run = await scenario(refusal(409, 'insufficient_stock_for_item'), { stored: JSON.stringify([{ id: 'order-1', saleRequestId: 'frozen-1', checkoutRequestId: 'frozen-1', checkoutPayload: payload }]), savedSale: sale as Record<string, unknown>, savedFrom, pack })
    await run.handleCheckout()
    assert.deepEqual([run.closed, run.notes], [[['order-1', true]], [text]], `${name}, check ${savedFrom}: it is the same sale, so the order closes, and the page says what was saved`)
    assert.deepEqual((run.recorded as { till_note?: string }[]).map((receipt) => receipt.till_note), [text], `${name}: and so does its receipt`)
  }
  for (const [name, sale, payload] of [
    ['nothing changed', saved(), sent()],
    ['rows in another order, and an empty one', saved({ payment_details: JSON.stringify([...paid('Cash', 4), ...paid('ABA Bank', 6)]) }), sent({ payment_details: [...paid('ABA Bank', 6), ...paid('Cash', 0), ...paid('Cash', 4)] })],
    ['change the page worked out itself', saved({ payment_details: JSON.stringify(paid('Cash', 15)), change_usd: 5, change_khr: 20500 }), sent({ payment_details: paid('Cash', 15), change_usd: 5, change_khr: 20000 })],
    ['paid and to be delivered', saved({ delivery_pending: 1 }), sent({ sale_status: 'awaiting_delivery' })],
    ['a total less than half a cent away', saved({ total_usd: 10.0049 }), sent()],
    ['a request of an older page, without a total', saved(), sent({ total_usd: undefined })],
    ['the same delivery, by a driver with a new name', saved({ is_delivery: 1, delivery_fee_usd: 1.5, delivery_fee_paid_by: 'store', delivery_contact_id: 4, delivery_contact_name: 'Dara' }), sent({ is_delivery: true, delivery_fee_usd: '1.5', delivery_fee_paid_by: 'store', delivery_contact_id: '4', delivery_contact_name: 'Dara 2' })],
    ['a fee left over from a delivery that was switched off', saved({ is_delivery: 0, delivery_fee_usd: 0 }), sent({ is_delivery: 0, delivery_fee_usd: 1.5, delivery_fee_paid_by: 'store' })],
  ] as [string, object, object][]) {
    const run = await scenario(refusal(409, 'insufficient_stock_for_item'), { stored: JSON.stringify([{ id: 'order-1', checkoutRequestId: 'frozen-1', checkoutPayload: payload }]), savedSale: sale as Record<string, unknown>, pack })
    await run.handleCheckout()
    assert.deepEqual([run.closed, run.notes, (run.recorded as { till_note?: string }[])[0].till_note], [[['order-1', true]], [], undefined], `${name}: nothing to say`)
  }
  assert.match(JSON.parse(readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')).pos_saved_otherwise, /\{saved\}[\s\S]*\{sent\}/, 'km')
  assert.match(posSource, /receiptQueue\[0\]\.till_note \?[\s\S]{0,300}?<Sentences text=\{String\(receiptQueue\[0\]\.till_note\)\} \/>/, 'the receipt window shows it')
  console.log('PASS the page names what was saved when the same order was paid another way')
}

console.log('--- the refusals that locked an order for good')
{
  assert.deepEqual(await freedOnBothPresses(() => refusal(400, 'invalid_actual_change_total')), [true, true], 'wrong change releases the order')
  assert.deepEqual(await freedOnBothPresses(() => refusal(409, undefined, 'Received stock #7 is not active')), [true, true], 'a refusal without a code releases the order')
  assert.deepEqual(await freedOnBothPresses(() => refusal(409, 'insufficient_stock_for_item')), [true, true], 'insufficient_stock_for_item releases the order')
  // Two lines of one product that together pass the shelf: each line fits, the write fails, and a resend fails the same way every time.
  assert.deepEqual(await freedOnBothPresses(() => refusal(409, 'stock_conflict')), [true, true], 'stock_conflict releases the order')
  console.log('PASS wrong change, a sold out received date, a shortage and a stock conflict all release')
}

console.log('--- an order an older version left stuck on the till is freed by the next press')
{
  const stored = JSON.stringify([
    { id: 'order-1', label: 'Order 1', cart: [{ id: 5, quantity: 1 }], changeGivenUsd: '3', changeIsActual: true, checkoutRequestId: 'frozen-1', checkoutPayload: { client_request_id: 'frozen-1', change_usd: 3 } },
    { id: 'order-2', label: 'Order 2', cart: [], checkoutRequestId: '' },
  ])
  const run = await scenario(refusal(400, 'invalid_actual_change_total'), { stored })
  await run.handleCheckout()
  assert.equal(released(run), true, 'the stuck order opens again')
  assert.deepEqual([run.orders.length, (run.orders[0] as unknown as { cart: unknown[]; changeGivenUsd: string }).cart, (run.orders[0] as unknown as { changeGivenUsd: string }).changeGivenUsd], [2, [{ id: 5, quantity: 1 }], '3'], 'with its products and what was typed')
  assert.equal(run.sent[0].change_usd, 3, 'after the server refused exactly the stored request')
  const sold = await scenario(refusal(400, 'invalid_actual_change_total'), { stored, receipt: true })
  await sold.handleCheckout()
  assert.deepEqual([sold.dispatched, sold.closed], [0, [['order-1', true]]], 'a stuck order that was recorded after all shows its receipt and is not sent')
  console.log('PASS a stored stuck order is freed, or shown as sold')
}

console.log('--- unknown outcomes stay frozen')
for (const [status, code] of [[500, 'delivery_contact_missing'], [503, 'sale_payment_rows_mismatch'], [502, undefined]] as const) {
  assert.deepEqual(await freedOnBothPresses(() => refusal(status, code)), [false, false], `a 5xx never releases: ${status} ${code}`)
}
for (const error of [refusal(undefined, undefined, 'Failed to fetch'), refusal(undefined, 'loader_timeout'), refusal(undefined, 'sale_confirmation_required'), refusal(408, 'delivery_contact_missing'), refusal(429, 'delivery_contact_missing'), refusal(undefined, 'delivery_contact_missing')]) {
  assert.deepEqual(await freedOnBothPresses(() => error), [false, false], `a timeout and a network loss stay frozen: ${error.status} ${error.code}`)
}
console.log('PASS unknown outcomes stay frozen')

console.log('--- the FIRST press (the order was frozen a moment ago and the send is refused) releases too')
{
  const run = await scenario(refusal(409, 'delivery_contact_missing'))
  await run.firstPress(run.firstPressError, 'frozen-1')
  assert.equal(released(run), true, 'a definitive refusal on the first press releases the order')
  assert.deepEqual(run.notes, ['refused'], 'and the cashier is told why')
  assert.deepEqual(run.events, [], 'without re-reading the shift')
  const noSend = await scenario(refusal(409, 'delivery_contact_missing'))
  await noSend.firstPress(noSend.firstPressError, null)
  assert.equal(released(noSend), false, 'a failure before anything was frozen has nothing to release')
  const committed = await scenario(refusal(409, 'delivery_contact_missing'), { receipt: true })
  await committed.firstPress(committed.firstPressError, 'frozen-1')
  assert.deepEqual(committed.recorded, [{ id: 7 }], 'a receipt found on the first press is shown, never released')
  console.log('PASS the first-press catch releases a definitive refusal through the real handler code')
}

console.log('--- the receipt proof comes first')
{
  const run = await scenario(refusal(409, 'delivery_contact_missing'), { receipt: true })
  await run.handleCheckout()
  assert.deepEqual(run.recorded, [{ id: 7 }], 'a committed receipt is shown, never released')
  const lost = await scenario(refusal(400, 'invalid_actual_change_total'), { lookupFails: true })
  await lost.handleCheckout()
  assert.equal(released(lost), false, 'a receipt lookup that fails keeps the frozen order')
  const lostFirst = await scenario(refusal(400, 'invalid_actual_change_total'), { lookupFails: true })
  await lostFirst.firstPress(lostFirst.firstPressError, 'frozen-1')
  assert.equal(released(lostFirst), false, 'also on the first press')
  assert.deepEqual(await cashShiftRefusalOutcome(async () => ({}), 'x'), { kind: 'keep' }, 'an unclear receipt answer keeps it')
  console.log('PASS the receipt proof gates the release')
}

console.log('--- the shift refusal still re-reads the shift')
{
  const run = await scenario(refusal(409, 'shift_required_for_cash'))
  await run.handleCheckout()
  assert.equal(released(run), true)
  assert.deepEqual(run.events, ['shift-state-changed'], 'the shift gate is told to re-read')
  console.log('PASS shift_required_for_cash behaves as before')
}

console.log('--- the keep list: each code has something that ends the wait')
{
  assert.deepEqual(KEPT_SALE_REFUSALS, {
    sale_stock_changed: 'press_again', receipt_number_conflict: 'press_again',
    sale_pricing_quote_conflict: 'price_review',
    offline_owner_mismatch: 'original_account', offline_owner_required: 'original_account',
    sale_incomplete: 'administrator', idempotency_conflict: 'administrator', money_precision_review_needed: 'administrator', sale_created_at_too_old: 'administrator',
  }, 'the keep list is exact')
  for (const [code, end] of Object.entries(KEPT_SALE_REFUSALS)) {
    assert.deepEqual(await freedOnBothPresses(() => refusal(409, code)), [false, false], `${code} keeps the order`)
    if (end === 'press_again') {
      const run = await scenario(refusal(409, code), { recordedOnPress: 2 })
      await run.handleCheckout()
      await run.handleCheckout()
      assert.deepEqual(run.sent.map((body) => body.client_request_id), ['frozen-1', 'frozen-1'], `${code}: the next press sends the same request`)
      assert.deepEqual(run.closed, [['order-1', true]], `${code}: and the sale is recorded once`)
    }
    if (end === 'price_review') {
      const run = await scenario(refusal(409, code))
      await run.handleCheckout()
      assert.equal(run.orders[0].checkoutReviewRequestId, 'frozen-1', `${code}: the order offers its review step`)
      assert.match(posSource, /active\.checkoutReviewRequestId === active\.checkoutRequestId \? <button [^>]*onClick=\{reviewCheckoutPrices\}/, 'the review button is on the screen')
    }
  }
  assert.equal(saleRefusalReleaseKind(refusal(409, 'shift_required_for_cash')), 'shift')
  assert.equal(saleRefusalReleaseKind(null), 'none')
  assert.equal(saleRefusalReleaseKind('delivery_contact_missing'), 'none')
  const uses = posSource.match(/saleRefusalReleaseKind\(/g) ?? []
  assert.equal(uses.length, 2, 'both refusal catches release a definitive refusal')
  assert.ok(posSource.includes("if (submittedRequestId && releaseKind !== 'none') { if (await releaseCashShiftRefusal(submittedRequestId, checkoutScope, finishRecorded, releaseKind)) return }"), 'both refusal catches release a definitive refusal: the first press')
  assert.ok(posSource.includes("if (releaseKind !== 'none') { if (await releaseCashShiftRefusal(pendingId, checkoutScope, finishRecorded, releaseKind)) return }"), 'both refusal catches release a definitive refusal: the retry')
  console.log('PASS the keep list is exact and every kept code has its way on')
}

console.log('--- every 4xx of POST /api/sales either frees the order or has its way on')
{
  const worker = new URL('../../cloudflare/src/', import.meta.url)
  const read = (path: string) => readFileSync(new URL(path, worker), 'utf8').replace(/\r\n?/g, '\n')
  const sales = read('routes/sales.ts')
  const ast = ts.createSourceFile('sales.ts', sales, ts.ScriptTarget.Latest, true)
  let handler: ts.Node | null = null
  const findHandler = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'recordSale') handler = node.initializer ?? null
    ts.forEachChild(node, findHandler)
  }
  findHandler(ast)
  assert.ok(handler, 'the sale create handler was found')
  assert.match(sales, /\napp\.post\('\/', recordSale\)\n/, 'and POST /api/sales runs it')
  const batchAt = sales.indexOf('executeStockTransaction(db, statements', (handler as ts.Node).pos)
  assert.ok(batchAt > 0, 'the write was found')

  const imported = [sales, ...readdirSync(new URL('lib/', worker)).filter((name) => name.endsWith('.ts')).map((name) => read(`lib/${name}`))].join('\n')
  const constant = (name: string): string => {
    const value = imported.match(new RegExp(`const ${name}(?:: [\\w]+)? = '([a-z0-9_]+)'`))?.[1]
    assert.ok(value, `the code constant ${name} is readable`)
    return value
  }
  const quotedCodes = (path: string, pattern: RegExp): string[] => {
    const codes = [...read(path).matchAll(pattern)].map((match) => match[1])
    assert.ok(codes.length, `${path} names its codes`)
    return codes
  }
  // Answers whose code is not written at the answer itself: where the code comes from.
  const elsewhere: Record<string, string[]> = {
    ownerError: quotedCodes('lib/offlineSaleOwnership.ts', /code: '([a-z0-9_]+)'/g),
    'offlineSaleOwnerMismatch()': ['offline_owner_mismatch'],
    'stockGuard.code': quotedCodes('lib/productStockGuard.ts', /(?:CODE|code) = '([a-z0-9_]+)'/g),
    pointsDiscountRefusal: quotedCodes('lib/pointsRedemptionRule.ts', /code: '([a-z0-9_]+)'/g),
    'discountCheck.refusal': quotedCodes('lib/discountApproval.ts', /code: '([a-z0-9_]+)'/g),
    'ask.refusal': ['discount_reason_required', 'discount_approver_unknown'],
    cashShiftRefused: ['shift_required_for_cash'],
    'error.code': [
      ...quotedCodes('lib/nativeSaleChange.ts', /\| '([a-z0-9_]+)'/g), ...quotedCodes('lib/phoneWriteGuard.ts', /CODE = '([a-z0-9_]+)'/g),
      ...quotedCodes('lib/saleItemPricing.ts', /(?:CODE = |code: string ?= ?|code ?= ?)'([a-z0-9_]+)'/g), 'money_precision_pricing_intent_required', 'money_precision_invalid_snapshot', 'invalid_decimal',
    ],
  }
  type Answer = { line: number; status: number; code: string | undefined; beforeWrite: boolean }
  const answers: Answer[] = []
  const unread: string[] = []
  const codesOf = (body: ts.Expression): Array<string | undefined> | null => {
    const text = body.getText(ast)
    if (elsewhere[text]) return elsewhere[text]
    if (ts.isIdentifier(body) && /_BODY$/.test(body.text)) return [constant(sales.match(new RegExp(`const ${body.text} = \\{[^}]*code: ([A-Z][A-Z0-9_]+)`))![1])]
    if (!ts.isObjectLiteralExpression(body)) return null
    const property = body.properties.find((entry) => entry.name?.getText(ast) === 'code')
    if (!property) return [undefined]
    if (!ts.isPropertyAssignment(property)) return null
    if (ts.isStringLiteral(property.initializer)) return [property.initializer.text]
    const source = property.initializer.getText(ast)
    return elsewhere[source] ?? (/^[A-Z][A-Z0-9_]+$/.test(source) ? [constant(source)] : null)
  }
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'c.json' && node.arguments.length > 1) {
      const line = ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1
      const statusText = node.arguments[1].getText(ast)
      const statuses = /^\d+$/.test(statusText) ? [Number(statusText)] : statusText === 'error.statusCode' ? [400, 409] : null
      const codes = codesOf(node.arguments[0])
      if (!statuses || !codes && statuses[0] < 500) unread.push(`line ${line}: ${node.getText(ast).slice(0, 120)}`)
      else for (const status of statuses) if (status >= 400 && status < 500) for (const code of codes!) answers.push({ line, status, code, beforeWrite: node.getStart(ast) < batchAt })
    }
    ts.forEachChild(node, visit)
  }
  visit(handler!)
  assert.deepEqual(unread, [], 'every answer of the sale create handler is readable')
  const before = answers.filter((answer) => answer.beforeWrite)
  assert.ok(before.length > 40 && answers.length > before.length, `the list is the whole handler: ${before.length} before the write, ${answers.length} in all`)
  for (const code of ['invalid_actual_change_total', 'insufficient_stock_for_item', 'branch_not_sellable', 'delivery_contact_missing', 'offline_owner_mismatch', 'sale_pricing_quote_conflict', undefined]) {
    assert.ok(before.some((answer) => answer.code === code), `the list reads ${code ?? 'an answer without a code'} from the server source`)
  }

  const stuck: string[] = []
  const checked = new Map<string, [boolean, boolean]>()
  for (const { line, status, code } of answers) {
    const key = `${status} ${code}`
    if (!checked.has(key)) checked.set(key, await freedOnBothPresses(() => refusal(status, code)))
    const [first, repeated] = checked.get(key)!
    if (first && repeated) continue
    if (code && KEPT_SALE_REFUSALS[code] && !first && !repeated) continue
    stuck.push(`line ${line}: ${key}`)
  }
  assert.deepEqual(stuck, [], 'a sale create refusal that neither frees the order nor has a way on')
  const packs = ['en', 'km'].map((language) => JSON.parse(readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')) as Record<string, string>)
  for (const code of [...elsewhere.pointsDiscountRefusal, 'invalid_actual_change_total', 'stock_conflict']) {
    const [english, khmer] = packs.map((pack) => saleSubmitRefusalText({ code }, (key) => pack[key]))
    assert.ok(english && khmer && /[\u1780-\u17FF]/.test(khmer), `${code} has an English and a Khmer sentence`)
  }
  console.log(`PASS ${answers.length} answers (${before.length} before the write, ${checked.size} different) all free the order or have a way on`)
}
console.log('posDefiniteRefusalRelease: all passed')
