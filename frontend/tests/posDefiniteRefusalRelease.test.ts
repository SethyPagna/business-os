// POS reliability (posrel) defect 2: a frozen checkout whose server refusal repeats forever (for example delivery_contact_missing) had no release.
// The cashier could neither edit nor close the order. A DEFINITIVE refusal (4xx with a known business code, after the receipt check proves nothing
// was committed) now releases the order exactly like the R40 cash-shift refusal; a network loss, a 5xx, a timeout or an unknown code stays frozen.
// This drives the real extracted handleCheckout and releaseCashShiftRefusal over one fake scope.
// Mutants killed (each turns one assertion red):
//   the status check is dropped (a 5xx with a known code releases)       -> "a 5xx never releases"
//   the code check is dropped (any 4xx releases)                         -> "an unknown 4xx code stays frozen"
//   the receipt proof is skipped for a definitive refusal                -> "a committed receipt is shown, never released"
//   a definitive refusal also re-reads the shift                         -> "only the shift refusal re-reads the shift"
//   the retry catch does not release                                     -> "a repeated delivery_contact_missing releases the order"
//   the first-press catch does not release                               -> "both refusal catches release a definitive refusal"
//   a timeout (loader_timeout) is treated as definitive                  -> "a timeout and a network loss stay frozen"
//   the code list gains a retryable code (sale_stock_changed)            -> "a retryable refusal is not in the definitive list"
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import ts from 'typescript'
import { saleSubmitRefusalText } from '../src/api/saleSubmitErrors.ts'
import { cashShiftRefusalOutcome, DEFINITIVE_SALE_REFUSAL_CODES, saleRefusalReleaseKind } from '../src/components/pos/cashShiftRefusalRelease.ts'
import { OFFLINE_OWNER_REVIEW_MESSAGE } from '../src/api/offlineQueueOwnership.ts'

const posSource = readFileSync(new URL('../src/components/pos/POS.tsx', import.meta.url), 'utf8').replace(/\r\n?/g, '\n')
function extract(source: string, name: string): string {
  const ast = ts.createSourceFile('owned.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let result = ''
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) result = node.getText(ast)
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name && node.initializer) result = `const ${name} = ${node.initializer.getText(ast)}`
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.ok(result, name)
  return result
}
function evaluate(source: string, names: string[], context: Record<string, unknown>): any {
  const code = ts.transpileModule(source + `\nreturn {${names.join(',')}}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  return new Function(...Object.keys(context), code)(...Object.values(context))
}

/** The catch of handleCheckout's fresh send (the first press): the real code, the one that holds `submittedRequestId`. */
function firstPressCatchBlock(): string {
  const ast = ts.createSourceFile('owned.tsx', posSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let block = ''
  const visit = (node: ts.Node) => { if (ts.isCatchClause(node) && node.block.getText(ast).includes('const releaseKind = submittedRequestId ?')) block = node.block.getText(ast); ts.forEachChild(node, visit) }
  visit(ast)
  assert.ok(block, 'the first-press catch is in handleCheckout')
  return block
}

type Order = { id: string; checkoutRequestId: string; checkoutPayload?: Record<string, unknown>; checkoutReviewRequestId?: string }
type Refusal = Error & { status?: number; code?: string }

async function scenario(refusal: Refusal, options: { receipt?: boolean; lookupFails?: boolean } = {}) {
  let orders: Order[] = [{ id: 'order-1', checkoutRequestId: 'frozen-1', checkoutPayload: { client_request_id: 'frozen-1' } }]
  const activeOrder: Record<string, unknown> = { ...orders[0] }
  const ref = { current: new Map([['order-1', 'frozen-1']]) }
  const events: string[] = []
  const notes: string[] = []
  let dispatched = 0
  let recorded: unknown = null
  const shared = {
    captureActorReadScope: () => ({}), isActorReadScopeCurrent: () => true, assertActorSessionDispatchAllowed: () => {},
    cashShiftRefusalOutcome, saleRefusalReleaseKind, SHIFT_STATE_CHANGED_EVENT: 'shift-state-changed', window: { dispatchEvent: (event: { type: string }) => { events.push(event.type) } },
    Event: class { type: string; constructor(type: string) { this.type = type } },
    CustomEvent: class { type: string; constructor(type: string) { this.type = type } },
    checkoutInFlightRef: { current: false }, checkoutRequestIdsRef: ref, resolvedActiveId: 'order-1',
    getSaleWriteTransport: async () => ({ recoverSaleCreateReceipt: async () => {
      if (options.lookupFails) throw new Error('network')
      return options.receipt ? { committed: true, response: { id: 7 } } : { committed: false }
    } }),
    setOrders: (update: (previous: Order[]) => Order[]) => { orders = update(orders); for (const key of Object.keys(activeOrder)) delete (activeOrder as Record<string, unknown>)[key]; Object.assign(activeOrder, orders[0]) },
    setLoading: () => {}, notify: (message: string) => notes.push(message), t: (key: string) => key,
    getErrorMessage: (error: Error) => error.message, saleSubmitRefusalText: () => null, localizeBranchRuleError: (value: string) => value,
    withLoaderTimeout: (fn: () => unknown) => fn(), POS_CHECKOUT_TIMEOUT_MS: 45000,
    createPosSale: async () => { dispatched++; throw refusal },
    frozenSaleCheckoutBody: (id: string, payload: unknown) => ({ ...(payload as object), client_request_id: id }),
    canonicalSaleReceipt: (value: unknown) => value, isSaleRecorded: () => false, SaleCheckoutRecoveryRequiredError: class extends Error {},
    assertPosCheckoutOwner: (payload: Record<string, unknown> | undefined) => { if (!payload || !payload.client_request_id) throw new Error(OFFLINE_OWNER_REVIEW_MESSAGE) },
    loading: false, savingBlocked: false, savingBlockedText: '', user: { id: 1 }, moneyVersion: 0,
    setReceiptQueue: (update: (previous: unknown[]) => unknown[]) => { recorded = update([]) }, closeOrder: () => {}, loadCatalogData: () => {}, POS_CHECKOUT_SYNC_SOURCE: 'pos',
    active: activeOrder,
  }
  const source = `${extract(posSource, 'releaseCashShiftRefusal')}\n${extract(posSource, 'handleCheckout')}`
  const { handleCheckout } = evaluate(source, ['handleCheckout'], shared)
  const firstPressSource = `${extract(posSource, 'releaseCashShiftRefusal')}\nasync function firstPress(e, submittedRequestId) ${firstPressCatchBlock()}`
  const { firstPress } = evaluate(firstPressSource, ['firstPress'], { ...shared, checkoutScope: {}, finishRecorded: (result: unknown) => { recorded = [result] }, posCopy: (en: string) => en })
  return { handleCheckout, firstPress, firstPressError: refusal, ref, notes, events, get orders() { return orders }, get dispatched() { return dispatched }, get recorded() { return recorded } }
}
const refusal = (status: number | undefined, code: string | undefined, message = 'refused'): Refusal => Object.assign(new Error(message), { status, code })
const released = (run: Awaited<ReturnType<typeof scenario>>) => run.orders[0].checkoutRequestId === '' && run.orders[0].checkoutPayload === undefined && !run.ref.current.has('order-1')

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

console.log('--- a stock shortage on a frozen order releases it (F24)')
{
  const run = await scenario(refusal(409, 'insufficient_stock_for_item', 'Insufficient stock for Powder: requested 5, available 2'))
  await run.handleCheckout()
  assert.equal(run.dispatched, 1, 'the frozen retry was sent once and refused')
  assert.equal(released(run), true, 'insufficient_stock_for_item releases the order')
  const first = await scenario(refusal(409, 'insufficient_stock_for_item'))
  await first.firstPress(first.firstPressError, 'frozen-1')
  assert.equal(released(first), true, 'and on the first press')
  const retryable = await scenario(refusal(409, 'stock_conflict'))
  await retryable.handleCheckout()
  assert.equal(released(retryable), false, 'stock_conflict (another sale took the last units) stays frozen')
  assert.equal(saleRefusalReleaseKind(refusal(409, 'insufficient_stock_for_item')), 'definitive')
  assert.equal(saleRefusalReleaseKind(refusal(500, 'insufficient_stock_for_item')), 'none')
  console.log('PASS insufficient_stock_for_item releases a frozen order; stock_conflict does not')
}

console.log('--- every listed code releases, nothing else does')
for (const code of DEFINITIVE_SALE_REFUSAL_CODES) {
  const run = await scenario(refusal(code === 'delivery_contact_missing' || code === 'customer_state_conflict' || code === 'insufficient_stock_for_item' ? 409 : 400, code))
  await run.handleCheckout()
  assert.equal(released(run), true, `${code} releases`)
}
console.log(`PASS ${DEFINITIVE_SALE_REFUSAL_CODES.length} definitive codes release`)
for (const [status, code] of [[500, 'delivery_contact_missing'], [503, 'sale_payment_rows_mismatch'], [502, undefined]] as const) {
  const run = await scenario(refusal(status, code))
  await run.handleCheckout()
  assert.equal(released(run), false, `a 5xx never releases: ${status} ${code}`)
  assert.equal(run.orders[0].checkoutRequestId, 'frozen-1')
}
for (const [status, code] of [[409, 'something_unknown'], [400, undefined], [409, 'sale_stock_changed'], [409, 'receipt_number_conflict'], [409, 'idempotency_conflict'], [409, 'sale_pricing_quote_conflict'], [409, 'sale_created_at_too_old']] as const) {
  const run = await scenario(refusal(status, code))
  await run.handleCheckout()
  assert.equal(released(run), false, `an unknown 4xx code stays frozen: ${status} ${code}`)
}
for (const error of [refusal(undefined, undefined, 'Failed to fetch'), refusal(undefined, 'loader_timeout'), refusal(408, 'delivery_contact_missing'), refusal(429, 'delivery_contact_missing'), refusal(undefined, 'delivery_contact_missing')]) {
  const run = await scenario(error)
  await run.handleCheckout()
  assert.equal(released(run), false, `a timeout and a network loss stay frozen: ${error.status} ${error.code}`)
}
console.log('PASS unknown outcomes and unknown codes stay frozen')

console.log('--- the FIRST press (the order was frozen a moment ago and the send is refused) releases too')
{
  const run = await scenario(refusal(409, 'delivery_contact_missing'))
  await run.firstPress(run.firstPressError, 'frozen-1')
  assert.equal(released(run), true, 'a definitive refusal on the first press releases the order')
  assert.deepEqual(run.notes, ['refused'], 'and the cashier is told why')
  assert.deepEqual(run.events, [], 'without re-reading the shift')
  const server = await scenario(refusal(503, 'delivery_contact_missing'))
  await server.firstPress(server.firstPressError, 'frozen-1')
  assert.equal(released(server), false, 'a 5xx on the first press stays frozen')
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
  const lost = await scenario(refusal(409, 'delivery_contact_missing'), { lookupFails: true })
  await lost.handleCheckout()
  assert.equal(released(lost), false, 'a receipt lookup that fails keeps the frozen order')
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

console.log('--- the list and the source')
{
  assert.deepEqual([...DEFINITIVE_SALE_REFUSAL_CODES].sort(), [
    'customer_state_conflict', 'delivery_contact_missing', 'insufficient_payment_for_status', 'insufficient_stock_for_item',
    'membership_discount_above_points_value', 'membership_discount_without_points', 'membership_points_not_whole_units', 'riel_cash_not_hundreds',
    'sale_discount_exceeds_price', 'sale_discount_exceeds_subtotal', 'sale_payment_rows_mismatch',
  ], 'a retryable refusal is not in the definitive list')
  assert.equal(saleRefusalReleaseKind(refusal(409, 'shift_required_for_cash')), 'shift')
  assert.equal(saleRefusalReleaseKind(refusal(409, 'delivery_contact_missing')), 'definitive')
  assert.equal(saleRefusalReleaseKind(refusal(500, 'delivery_contact_missing')), 'none')
  assert.equal(saleRefusalReleaseKind(null), 'none')
  assert.equal(saleRefusalReleaseKind('delivery_contact_missing'), 'none')
  const uses = posSource.match(/saleRefusalReleaseKind\(/g) ?? []
  assert.equal(uses.length, 2, 'both refusal catches release a definitive refusal')
  assert.equal(posSource.includes("=== 'shift_required_for_cash') { if (await releaseCashShiftRefusal"), false, 'neither catch keeps the shift-only condition')
  assert.ok(posSource.includes("if (submittedRequestId && releaseKind !== 'none') { if (await releaseCashShiftRefusal(submittedRequestId, checkoutScope, finishRecorded, releaseKind === 'shift')) return }"), 'both refusal catches release a definitive refusal: the first press')
  assert.ok(posSource.includes("if (releaseKind !== 'none') { if (await releaseCashShiftRefusal(pendingId, checkoutScope, finishRecorded, releaseKind === 'shift')) return }"), 'both refusal catches release a definitive refusal: the retry')
  console.log('PASS the list is exact and both catches use it')
}
console.log('--- every code sale create can answer is either released or deliberately kept')
{
  const worker = new URL('../../cloudflare/src/', import.meta.url)
  const read = (path: string) => readFileSync(new URL(path, worker), 'utf8').replace(/\r\n?/g, '\n')
  const sales = read('routes/sales.ts')
  const from = sales.indexOf("app.post('/', async")
  const handler = sales.slice(from, sales.indexOf('\n})\n', from))
  assert.ok(from > 0 && handler.length > 10_000, 'the sale create handler was found')
  const everything = [sales, ...readdirSync(new URL('lib/', worker)).filter((name) => name.endsWith('.ts')).map((name) => read(`lib/${name}`))].join('\n')
  const constant = (name: string): string => {
    const value = everything.match(new RegExp(`const ${name}(?:: [\\w]+)? = '([a-z0-9_]+)'`))?.[1]
    assert.ok(value, `the code constant ${name} is readable`)
    return value
  }
  const derived = new Set<string>()
  for (const source of [handler, read('lib/pointsRedemptionRule.ts')]) {
    for (const match of source.matchAll(/\bcode: ?(?:'([a-z0-9_]+)'|([A-Z][A-Z0-9_]+))/g)) derived.add(match[1] ?? constant(match[2]))
  }
  for (const [, body] of handler.matchAll(/c\.json\(([A-Z][A-Z0-9_]+_BODY)\b/g)) {
    derived.add(constant(sales.match(new RegExp(`const ${body} = \\{[^}]*code: ([A-Z][A-Z0-9_]+)`))![1]))
  }
  // Kept frozen: a plain resend can succeed, the code has its own recovery, or the outcome is for the owner. The last group
  // is refused before any write and is not released today; moving one to the release list is its own change.
  const KEPT = new Set([
    'sale_stock_changed', 'receipt_number_conflict', 'stock_conflict', 'sale_pricing_quote_conflict', 'sale_incomplete',
    'money_precision_review_needed', 'money_precision_schema_not_ready', 'sale_created_at_too_old', 'sale_identity_conflict',
    'invalid_client_request_id', 'branch_not_sellable', 'sale_branch_mismatch', 'unrecorded_stock_line_invalid', 'loyalty_redemption_conflict',
    'sale_item_pricing_limit', 'sale_item_pricing_invalid',
    // Coded in 6.0.3727; the till kept the order for these before they had a code, and still does.
    'sale_items_required', 'sale_points_customer_required', 'sale_points_off',
  ])
  for (const code of ['membership_discount_without_points', 'membership_points_not_whole_units', 'membership_discount_above_points_value', 'delivery_contact_missing', 'sale_stock_changed', 'branch_not_sellable']) {
    assert.ok(derived.has(code), `the derivation reads ${code} from the server source`)
  }
  assert.deepEqual([...derived].filter((code) => !DEFINITIVE_SALE_REFUSAL_CODES.includes(code) && !KEPT.has(code)), [], 'a sale create code the till neither releases nor keeps on purpose')
  assert.deepEqual([...KEPT].filter((code) => !derived.has(code) || DEFINITIVE_SALE_REFUSAL_CODES.includes(code)), [], 'a kept code that is stale or also released')
  const packs = ['en', 'km'].map((language) => JSON.parse(readFileSync(new URL(`../src/lang/${language}.json`, import.meta.url), 'utf8')) as Record<string, string>)
  for (const code of [...derived].filter((value) => value.startsWith('membership_'))) {
    assert.ok(DEFINITIVE_SALE_REFUSAL_CODES.includes(code), `${code} releases the order`)
    const [english, khmer] = packs.map((pack) => saleSubmitRefusalText({ code }, (key) => pack[key]))
    assert.ok(english && khmer && /[\u1780-\u17FF]/.test(khmer), `${code} has an English and a Khmer sentence`)
  }
  console.log(`PASS ${derived.size} sale create codes are all accounted for`)
}
console.log('posDefiniteRefusalRelease: all passed')
