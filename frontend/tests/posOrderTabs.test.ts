// The till open in two tabs for one account: one order is sold once. Both tabs run the till's own storage code, cut from POS.tsx, over one localStorage.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { transformSync } from 'esbuild'
import { createEmptyOrder } from '../src/constants.ts'
import { newSaleRequestId, ordersFromOtherTab } from '../src/components/pos/posOrderTabs.ts'
import { pickReadablePosOrders, posOrdersWriteTargets, POS_ORDERS_SCHEMA } from '../src/utils/posOrdersSchema.ts'

const pos = fs.readFileSync(new URL('../src/components/pos/POS.tsx', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
const packs = Object.fromEntries(['en', 'km'].map((lang) => [lang, JSON.parse(fs.readFileSync(new URL(`../src/lang/${lang}.json`, import.meta.url), 'utf8'))]))
/** The text of POS.tsx from one mark up to the next. */
function cut(from: string, to: string, withEnd = true) {
  const start = pos.indexOf(from), end = pos.indexOf(to, start)
  assert.ok(start > 0 && end > start, `POS.tsx has "${from}"`)
  return pos.slice(start, withEnd ? end + to.length : end)
}
const code = transformSync([
  cut('function normalizeOrder(', '\n}\n'), cut('  const posDraftTargets = ', '\n  }\n'), cut('  const takeOrdersFromOtherTab = ', '\n  }\n'),
  `const persist = () => {${cut('    // Orders taken over are written back only', '  }, [orders, posOrdersStorageKey])', false)}}`,
  `const beforeSending = () => {${cut('    // Another tab may have finished or changed this order', "    const checkoutScope = captureActorReadScope('pos-checkout')", false)}\nreturn 'send' }`,
].join('\n'), { loader: 'tsx' }).code

type Order = Record<string, unknown> & { id: string; cart: { quantity: number }[]; checkoutRequestId: string }
const KEY = 'businessos_pos_orders_11'
const device = () => new Map<string, string>()
const order = (id: string, quantity: number, more: Partial<Order> = {}) => ({ ...createEmptyOrder(1), schema: POS_ORDERS_SCHEMA, selectedDelivery: null, id, cart: quantity ? [{ quantity }] : [], saleRequestId: `sale_${id}`, ...more }) as unknown as Order

/** One tab of the till on this device. `focus` tells whether a person is in it. */
function tab(storage: Map<string, string>, start: Order[]) {
  const session = new Map<string, string>()
  const state = { orders: start, open: start[0].id, focus: true, notices: [] as string[], writes: 0 }
  const store = (kind: string) => kind === 'local' ? storage : session
  const env: Record<string, unknown> = {
    createEmptyOrder, POS_ORDERS_SCHEMA, pickReadablePosOrders, posOrdersWriteTargets, ordersFromOtherTab, posOrdersStorageKey: KEY, posStorageScope: '11', loadedDraftScopeRef: { current: '11' }, draftScopeChanged: false,
    readPosStorage: (kind: string, key: string) => store(kind).get(key) ?? null, writePosStorage: (kind: string, key: string, value: string) => { if (kind === 'local') state.writes += 1; store(kind).set(key, value) },
    seenOrdersRef: { current: null }, ordersTakenRef: { current: false }, checkoutInFlightRef: { current: false }, ordersRef: { get current() { return state.orders }, set current(value) { state.orders = value } },
    setOrders: (next: Order[]) => { state.orders = next }, get orders() { return state.orders }, get resolvedActiveId() { return state.open }, active: null,
    notify: (text: string) => { state.notices.push(text) }, t: (key: string) => packs.en[key], document: { hasFocus: () => state.focus },
  }
  // The order on the screen when the handler was made, as in a render of the page: it does not follow what is taken over afterwards.
  const run = (body: string) => { env.active = state.orders.find((entry) => entry.id === state.open) ?? state.orders[0]; return new Function('env', `with(env) { ${code}\nreturn ${body} }`)(env) }
  const change = (orders: Order[]) => { state.orders = orders; run('persist()') }
  run('persist()')
  return { state, env, change, look: () => { const news = run('takeOrdersFromOtherTab()'); if (news) run('persist()'); return news }, complete: () => run('beforeSending()') }
}
const saved = (storage: Map<string, string>) => (JSON.parse(storage.get(KEY) || '[]') as Order[]).map((entry) => [entry.id, entry.cart.length, entry.checkoutRequestId])

{
  const storage = device(), a = tab(storage, [order('one', 3)]), b = tab(storage, [order('one', 3)])
  assert.equal(a.complete(), 'send', 'the first tab sends')
  a.change([order('new', 0)]) // sold: the till starts a fresh order
  assert.notEqual(b.complete(), 'send', 'the second tab still showed the sold order and sends nothing')
  assert.deepEqual([b.state.orders.map((entry) => [entry.id, entry.cart.length]), b.state.notices], [[['new', 0]], [packs.en.pos_order_finished_elsewhere]])
  assert.deepEqual(saved(storage), [['new', 0, '']], 'and does not bring the sold order back')
}
console.log('PASS an order sold in one tab is not sold again from another')
{
  const storage = device(), a = tab(storage, [order('one', 3)]), b = tab(storage, [order('one', 3)])
  a.change([order('one', 3, { checkoutRequestId: 'sale_one', checkoutPayload: { client_request_id: 'sale_one' } })])
  assert.equal(b.look(), true)
  assert.deepEqual([b.state.orders[0].checkoutRequestId, saved(storage)], ['sale_one', [['one', 1, 'sale_one']]], 'an order waiting for its answer waits in both tabs and keeps its request number')
  assert.equal(b.look(), false, 'nothing new is nothing to do')
}
console.log('PASS a sale waiting for its answer keeps its request number')
{
  const storage = device(), a = tab(storage, [order('one', 3)]), b = tab(storage, [order('one', 3)])
  b.change([order('one', 5)])
  assert.notEqual(a.complete(), 'send')
  assert.deepEqual([a.state.orders[0].cart, a.state.notices], [[{ quantity: 5 }], [packs.en.pos_order_changed_elsewhere]], 'the changed order is shown first')
  assert.equal(a.complete(), 'send', 'and goes out on the next press')
  b.change([order('one', 5), order('two', 1)])
  assert.equal(a.complete(), 'send', 'a change in another order does not stop this one')
  assert.deepEqual(a.state.orders.map((entry) => entry.id), ['one', 'two'])
}
console.log('PASS a changed order is shown before it is sent')
{
  const storage = device(), a = tab(storage, [order('one', 3)]), b = tab(storage, [order('one', 3)])
  const sent = order('one', 3, { checkoutRequestId: 'sale_one' })
  a.state.orders = [sent]; (a.env.checkoutInFlightRef as { current: boolean }).current = true
  b.change([order('one', 4), order('two', 1)])
  a.look()
  assert.deepEqual(a.state.orders.map((entry) => [entry.id, entry.cart[0].quantity, entry.checkoutRequestId]), [['one', 3, 'sale_one'], ['two', 1, '']], 'the order being sent stays as it was sent; the rest is taken over')
  assert.deepEqual(ordersFromOtherTab([sent], [order('two', 1)], true).map((entry) => entry.id), ['two', 'one'], 'also when the other tab no longer lists it')
}
console.log('PASS the order being sent stays as it was sent')
{
  // Each tab prices with what it has loaded. A tab nobody is in must not answer a change with a change of its own.
  const storage = device(), a = tab(storage, [order('one', 3)]), b = tab(storage, [order('one', 3)])
  b.state.focus = false
  a.change([order('one', 4)])
  b.look()
  const before = b.state.writes
  b.change([order('one', 4, { note: 'priced here' })])
  assert.equal(b.state.writes, before, 'the tab in the background keeps its price to itself')
  b.state.focus = true
  b.change([order('one', 6)])
  assert.deepEqual([b.state.writes, a.look(), a.state.orders[0].cart], [before + 1, true, [{ quantity: 6 }]], 'and writes again when a person works in it')
}
console.log('PASS two tabs do not rewrite each other')
{
  const storage = device(), a = tab(storage, [order('one', 3)])
  for (const [name, raw] of [['from a newer version', JSON.stringify([{ ...order('x', 1), schema: POS_ORDERS_SCHEMA + 1 }])], ['damaged', '{"half'], ['empty', '[]']]) {
    storage.set(KEY, raw)
    assert.equal(a.look(), false, name)
    assert.equal(a.state.orders[0].id, 'one', `${name}: the order on the screen stays`)
  }
}
console.log('PASS what cannot be read is not taken over')
{
  const rule = /saleRequestId: (\(active\.cart\.length > 0 && active\.saleRequestId\) \|\| newSaleRequestId\(\)) \}\)/.exec(pos)?.[1]
  assert.ok(rule, 'the first product gives the order its request number')
  const number = (active: object) => new Function('active', 'newSaleRequestId', `return ${rule}`)(active, newSaleRequestId) as string
  const first = number({ cart: [] })
  assert.match(first, /^sale_/)
  assert.equal(number({ cart: [1], saleRequestId: first }), first, 'more products keep it')
  assert.notEqual(number({ cart: [], saleRequestId: first }), first, 'a cleared order that starts again gets a new one')
  assert.match(pos, /const saleNumber = String\(active\.saleRequestId \|\| ''\)\.trim\(\) \|\| newSaleRequestId\(\)\n[\s\S]*clientRequestId = saleNumber\n/, 'and the sale is sent under it, so that the server answers a second tab with the first sale')
  assert.match(pos, /window\.addEventListener\('storage', look\)\n\s+window\.addEventListener\('focus', look\)\n\s+document\.addEventListener\('visibilitychange', look\)/)
  for (const lang of ['en', 'km']) for (const key of ['pos_order_changed_elsewhere', 'pos_order_finished_elsewhere']) assert.ok(packs[lang][key], `${key} ${lang}`)
}
console.log('PASS both tabs send one request number')
{
  // A refused order is open again and may be changed: the next sale of it is another request, or the server would hold it against the first one.
  const press = transformSync([cut('    const saleNumber = ', '\n'), cut("    let clientRequestId = String(active.checkoutRequestId || '')", '\n    }\n'), cut('      const durableOrders = ', '\n'), 'const sent = () => [clientRequestId, durableOrders]'].join('\n'), { loader: 'tsx' }).code
  const free = transformSync(`const free = () => {${cut('    setOrders(previous => previous.map(order => order.id === orderId && order.checkoutRequestId === requestId', '\n')}}`, { loader: 'tsx' }).code
  const complete = (orders: Order[]) => new Function('env', `with(env) { ${press}\nreturn sent() }`)({ active: orders[0], ordersRef: { current: orders }, resolvedActiveId: 'one', orderKey: 'one', checkoutRequestIdsRef: { current: new Map() }, frozen: {}, newSaleRequestId }) as [string, Order[]]
  const [first, waiting] = complete([order('one', 3)])
  assert.deepEqual([first, waiting[0].checkoutRequestId], ['sale_one', 'sale_one'], 'the first press sends the number the order got with its first product')
  let orders = waiting
  new Function('env', `with(env) { ${free}\nfree() }`)({ setOrders: (update: (previous: Order[]) => Order[]) => { orders = update(orders) }, orderId: 'one', requestId: 'sale_one' })
  assert.equal(orders[0].checkoutRequestId, '', 'refused and open again')
  const [second] = complete(orders)
  assert.match(second, /^sale_/)
  assert.notEqual(second, first, 'the next press is a new request')
}
console.log('PASS a refused order goes out under a new number')
