// Orders side by side in the till: a sale waiting for its answer shows the payment it was sent with, a sale confirmed in the background leaves the open order open,
// and an order with products is not removed or emptied without a question. The handlers are the till's own, cut from POS.tsx and run.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { transformSync } from 'esbuild'
import { sentPaymentRows } from '../src/components/pos/posCore.ts'

const pos = fs.readFileSync(new URL('../src/components/pos/POS.tsx', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
const packs = Object.fromEntries(['en', 'km'].map((lang) => [lang, JSON.parse(fs.readFileSync(new URL(`../src/lang/${lang}.json`, import.meta.url), 'utf8'))]))
/** One handler of the till, from its first line to the end that is given. */
function handler(name: string, end = '\n  }\n') {
  const start = pos.indexOf(`  const ${name} = `)
  assert.ok(start > 0, `POS.tsx has ${name}`)
  return transformSync(pos.slice(start, pos.indexOf(end, start) + end.length), { loader: 'tsx' }).code
}
type Order = Record<string, unknown> & { id: string; cart: unknown[]; checkoutRequestId?: string }
const products = (count: number) => Array.from({ length: count }, (_, index) => ({ id: index + 1 }))

/** Three orders. `pressedOn` is the order that was open when the handler was made, `open` the one open now. */
function till(options: { orders?: Order[]; pressedOn?: string; open?: string; answer?: boolean; language?: string } = {}) {
  const open = options.open ?? 'two'
  const state = { orders: options.orders ?? [{ id: 'one', cart: products(1) }, { id: 'two', cart: products(3) }, { id: 'three', cart: products(2) }] as Order[], open, notices: [] as string[], asked: [] as Record<string, unknown>[] }
  const env: Record<string, unknown> = {
    ordersRef: { get current() { return state.orders }, set current(value) { state.orders = value } },
    openOrderIdRef: { get current() { return state.open } }, resolvedActiveId: options.pressedOn ?? open,
    setOrders: (next: Order[] | ((previous: Order[]) => Order[])) => { state.orders = typeof next === 'function' ? next(state.orders) : next },
    setActiveId: (id: string) => { state.open = id }, setOrderCounter: () => {}, writePosDraft: () => {}, posOrdersStorageKey: 'o', posActiveStorageKey: 'a', posCounterStorageKey: 'c',
    normalizeOrder: (order: object, index: number) => ({ ...order, id: `new-${index}`, cart: [], checkoutRequestId: '' }), paymentMethodSummary: (details: { method: string }[]) => details.map((detail) => detail.method).join(', '),
    notify: (text: string) => { state.notices.push(text) }, t: (key: string) => packs[options.language ?? 'en'][key], useCallback: (run: unknown) => run,
    askToConfirm: async (request: Record<string, unknown>) => { state.asked.push(request); return options.answer ?? true },
  }
  const code = `${handler('closeOrder')}\n${handler('askToEmptyOrder')}\n${handler('updatePaymentDetails', '[resolvedActiveId])\n')}`
  const run = (body: string) => new Function('env', `with(env) { ${code}\nreturn ${body} }`)(env)
  return { state, run }
}
const ids = (orders: Order[]) => orders.map((order) => order.id)

// --- a waiting order shows the payment it was sent with ---
{
  const sent = { payment_details: [{ method: 'Cash', amount_usd: 20, amount_khr: 0 }, { method: 'ABA Bank', amount_usd: 0, amount_khr: 4100 }] }
  assert.deepEqual(sentPaymentRows(sent), [{ id: 'sent-0', method: 'Cash', usd: '20', khr: '' }, { id: 'sent-1', method: 'ABA Bank', usd: '', khr: '4100' }])
  assert.deepEqual(sentPaymentRows({ payment_details: [] }), [{ id: 'sent-0', method: '', usd: '', khr: '' }], 'sent as Not Paid without a payment: no method is made up')
  assert.equal(sentPaymentRows(undefined), null)
  assert.equal(sentPaymentRows({}), null)
  const rows = [{ id: 'p', method: 'Cash', usd: '20', khr: '' }]
  const change = "updatePaymentDetails((details) => details.map((detail) => ({ ...detail, method: 'ABA Bank' })))"
  const waiting = till({ orders: [{ id: 'two', cart: products(1), paymentDetails: rows, checkoutRequestId: 'sale_1' }] })
  waiting.run(change)
  assert.deepEqual(waiting.state.orders[0].paymentDetails, rows, 'the payment of a sale already sent cannot be typed over')
  const free = till({ orders: [{ id: 'two', cart: products(1), paymentDetails: rows }] })
  free.run(change)
  assert.equal((free.state.orders[0].paymentDetails as typeof rows)[0].method, 'ABA Bank', 'an order not sent yet takes the change')
  assert.match(pos, /const sentPayment = active\.checkoutRequestId \? sentPaymentRows\(active\.checkoutPayload\) : null\n {2}const activePaymentDetails = sentPayment \?\? /)
  assert.match(pos, /<fieldset disabled=\{Boolean\(active\.checkoutRequestId\)\}[^>]*data-pos-payment>/, 'and its boxes are closed')
}
console.log('PASS a waiting order shows the payment it was sent with')

// --- a sale confirmed in the background ---
{
  const { state, run } = till({ pressedOn: 'two', open: 'three' })
  run("closeOrder('two', true)")
  assert.deepEqual([ids(state.orders), state.open], [['one', 'three'], 'three'], 'the order being served stays open')
  const still = till({ pressedOn: 'two', open: 'two' })
  still.run("closeOrder('two', true)")
  assert.equal(still.state.open, 'one', 'the sold order was still open: its left neighbour opens')
}
console.log('PASS another order stays open when a sale ends in the background')

// --- the x and Clear ---
for (const language of ['en', 'km']) {
  const no = till({ answer: false, language })
  await no.run("askToEmptyOrder('two', 'close')")
  await no.run("askToEmptyOrder('two', 'clear')")
  assert.equal(no.state.orders[1].cart.length, 3, 'Cancel leaves the order as it is')
  const name = packs[language].pos_order_n.replace('{n}', '2')
  assert.deepEqual(no.state.asked.map((request) => [request.title, request.message, request.danger]), [
    [packs[language].pos_ask_remove_order.replace('{order}', name), packs[language].pos_item_lines.replace('{count}', '3'), true],
    [packs[language].pos_ask_clear_order.replace('{order}', name), packs[language].pos_item_lines.replace('{count}', '3'), true],
  ], 'one question each, with the order and how much is in it')
  for (const request of no.state.asked) assert.doesNotMatch(String(request.title), /[{}]|undefined/)
}
{
  const closed = till()
  await closed.run("askToEmptyOrder('two', 'close')")
  assert.deepEqual([ids(closed.state.orders), closed.state.asked.length], [['one', 'three'], 1])
  const cleared = till()
  await cleared.run("askToEmptyOrder('two', 'clear')")
  assert.deepEqual(cleared.state.orders.map((order) => order.cart.length), [1, 0, 2], 'only this order is emptied')
  const empty = till({ orders: [{ id: 'one', cart: products(1) }, { id: 'two', cart: [] }] })
  await empty.run("askToEmptyOrder('two', 'close')")
  assert.deepEqual([ids(empty.state.orders), empty.state.asked.length], [['one'], 0], 'an empty order closes without a question')
  const waiting = till({ orders: [{ id: 'one', cart: products(1) }, { id: 'two', cart: products(3), checkoutRequestId: 'sale_1' }] })
  await waiting.run("askToEmptyOrder('two', 'close')")
  await waiting.run("askToEmptyOrder('two', 'clear')")
  assert.deepEqual([waiting.state.orders[1].cart.length, waiting.state.asked.length, waiting.state.notices], [3, 0, [packs.en.money_checkout_recovery_required, packs.en.money_checkout_recovery_required]], 'a sale that waits is neither removed nor emptied, and the till says why')
  assert.match(pos, /onClick=\{e => \{ e\.stopPropagation\(\); void askToEmptyOrder\(order\.id, 'close'\) \}\}/, 'the x of an order asks')
  assert.match(pos, /onClick=\{\(\) => \{ void askToEmptyOrder\(active\.id, 'clear'\) \}\}[^>]*>\{t\('clear_cart'\)\}/, 'Clear asks')
  assert.match(pos, /\{confirmDialog\}/)
}
console.log('PASS an order with products is removed or emptied only after a question')
