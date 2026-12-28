// The customer on a till order: another name typed over a chosen customer is another buyer, and a customer leaves the order only when the server says it is gone.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'
import { EMPTY_CUSTOMER } from '../src/constants.ts'
import { withLoaderTimeout } from '../src/utils/loaders.ts'
import { resolveSelectableCustomerById } from '../src/utils/customerIdentity.ts'
import { customerIsGone, customerSetAside, typedCustomerPatch, withoutGoneCustomer } from '../src/components/pos/posOrderCustomer.ts'

const pos = fs.readFileSync(new URL('../src/components/pos/POS.tsx', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
const js = (source: string) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
type Order = Record<string, unknown> & { id: string; customer: Record<string, unknown>; customerSearch: string; checkoutRequestId?: string }
const sokha = () => ({ id: 5, name: 'Sokha', phone: '012345678', address: 'Street 271', email: 's@shop.test', membership_number: 'M-5' })
const order = (more: Partial<Order> = {}): Order => ({ id: 'one', customer: sokha(), customerSearch: 'Sokha', membershipRedeemUnits: '2', membershipDiscountUsd: '1', membershipDiscountKhr: '4100', ...more })

// --- another name typed over a chosen customer ---
const typing = /const changeCustomerSearch = \(value: string\): void => (\{[\s\S]*?\n {2}\})/.exec(pos)?.[1]
assert.ok(typing, 'POS.tsx has changeCustomerSearch')
/** Types into the till's own handler, one text after the other, and answers the order. */
function type(start: Order, texts: string[], customerAsideRef: { current: unknown } = { current: null }) {
  let active = start
  const picker = { open: true, options: 2 }
  const run = new Function('value', 'active', 'patchActive', 'typedCustomerPatch', 'setShowOptionPicker', 'setCustomerOptionsList', 'invalidateTrackedRequest', 'customerRequestRef', 'setCustomerResultsQuery', 'setCustomerSuggestions', 'setShowCustomerDrop', 'customerAsideRef', 'customerSetAside', js(typing as string))
  const nothing = () => {}
  for (const text of texts) run(text, active, (patch: Partial<Order>) => { active = { ...active, ...patch } }, typedCustomerPatch, (open: boolean) => { picker.open = open }, (list: unknown[]) => { picker.options = list.length }, nothing, {}, nothing, nothing, nothing, customerAsideRef, customerSetAside)
  return { order: active, picker }
}
{
  const { order: after, picker } = type(order(), ['Sokh', 'B', 'Bo', 'Bopha'])
  assert.deepEqual(after.customer, { ...EMPTY_CUSTOMER, name: 'Bopha' }, 'Bopha does not get the id, phone, address or membership of Sokha')
  assert.equal(after.customerSearch, 'Bopha')
  assert.deepEqual([after.membershipRedeemUnits, after.membershipDiscountUsd, after.membershipDiscountKhr], ['', '', ''], 'nor her points')
  assert.deepEqual(picker, { open: false, options: 0 }, 'the first customer\'s addresses are no longer offered')
}
{
  assert.deepEqual(type(order(), ['Sokha ', 'Sokha']).order.customer, sokha(), 'a space behind the name is the same customer')
  const typed = type(order({ customer: { ...EMPTY_CUSTOMER, name: 'Bo', phone: '099' }, customerSearch: 'Bo' }), ['Bopha']).order.customer
  assert.deepEqual(typed, { ...EMPTY_CUSTOMER, name: 'Bopha', phone: '099' }, 'a phone typed for a buyer without an account stays')
}
console.log('PASS another name typed over a chosen customer')
{
  assert.deepEqual(type(order(), ['Sokhax', 'Sokha']).order, order(), 'a letter typed behind the name and deleted again keeps the account, its points and its discount')
  assert.deepEqual(type(order(), ['Sokh', 'Sok', 'Sokh', 'Sokha ']).order, order({ customerSearch: 'Sokha ' }), 'also over several letters, and with a space behind the name')
  const stranger = { ...EMPTY_CUSTOMER, name: 'Sokha' }
  assert.deepEqual(type(order(), ['', 'S', 'Sokha']).order.customer, stranger, 'an emptied box starts another buyer, who may have the same name')
  const ref = { current: null }
  type(order(), ['Sokhax'], ref)
  assert.deepEqual(type(order({ id: 'two', customer: { ...EMPTY_CUSTOMER, name: 'Sokh' }, customerSearch: 'Sokh' }), ['Sokha'], ref).order.customer, stranger, 'nor does she turn up in another order')
  type(order(), ['Sokhax'], ref)
  assert.deepEqual(type(order({ customer: { ...EMPTY_CUSTOMER }, customerSearch: '' }), ['S', 'Sokha'], ref).order.customer, stranger, 'nor after Clear')
  const bopha = order({ customer: { id: 6, name: 'Bopha' }, customerSearch: 'Bopha', membershipRedeemUnits: '', membershipDiscountUsd: '', membershipDiscountKhr: '' })
  assert.deepEqual(type(bopha, ['Bophax', 'Bopha'], ref).order, bopha, 'a customer chosen later is the one that comes back')
}
{
  // Her points are read again when she is back. Until they are, the limit of the discount is not known and must not take it off.
  const limit = /useEffect\(\(\) => (\{\n(?: {4}\/\/[^\n]*\n)* {4}if \([^\n]*membershipRedeemUnits > maxMembershipUnits\) \{[\s\S]*?\n {2}\}), \[([^\]]*)\]\)/.exec(pos)
  assert.ok(limit, 'POS.tsx holds the member discount to its limit')
  const held = (membershipInfo: object | null, maxMembershipUnits: number) => { const set: string[] = []; new Function('membershipInfo', 'membershipRedeemUnits', 'maxMembershipUnits', 'handleMembershipUnits', js(limit[1]))(membershipInfo, 2, maxMembershipUnits, (units: string) => { set.push(units) }); return set }
  assert.deepEqual([held(null, 0), held({ points: {} }, 0), held({ points: {} }, 1), held({ points: {} }, 2)], [[], ['0'], ['1'], []])
  assert.match(limit[2], /membershipInfo/, 'and the limit is applied when the points arrive')
}
console.log('PASS a letter typed and deleted again keeps the customer')

// --- the customer is read again after a change anywhere ---
const refresh = /if \(channel === 'customers'\) \{[\s\S]*?void \(async \(\) => \{\n([\s\S]*?)\n +const openSearch/.exec(pos)?.[1]
assert.ok(refresh, 'POS.tsx reads the chosen customer again')
const sayCustomerGone = /\n( {2}const sayCustomerGone = [\s\S]*?\n {2}\}\n)/.exec(pos)?.[1]
assert.ok(sayCustomerGone, 'POS.tsx says that the customer is gone')
async function refreshed(answer: () => Promise<unknown>, start = order(), meanwhile: (orders: Order[]) => Order[] = (orders) => orders) {
  let orders = [start, order({ id: 'two' })]
  const ordersRef = { get current() { return orders } }
  const said: string[] = []
  const read = async () => { const result = await answer(); orders = meanwhile(orders); return result }
  const names = { ordersRef, resolvedActiveId: 'one', withLoaderTimeout, POS_CONTACT_OPTIONS_TIMEOUT_MS: 40, invalidatePosCustomerReads: async () => {}, EMPTY_CUSTOMER, resolveSelectableCustomerById, customerIsGone, withoutGoneCustomer,
    readPosCustomersByIds: (ids: string[], options: unknown) => { assert.deepEqual([ids, options], [['5'], { requireFresh: true }], 'a list kept on the device is not an answer'); return read() }, loadPosCustomersByIds: async () => ((await read()) as { items: unknown[] }).items,
    setOrders: (next: (previous: Order[]) => Order[]) => { orders = next(orders) }, notify: (text: string) => { said.push(text) }, t: (key: string) => `${key} {name}`,
    setShowCustomer: (open: boolean) => { assert.equal(open, true, 'the customer box opens') }, cartViewMode: 'products', setPersistedCartViewMode: (mode: string) => { assert.equal(mode, 'all', 'and is in sight') } }
  await new Function(...Object.keys(names), js(`${sayCustomerGone}\nreturn (async () => {\n${refresh}\n})()`))(...Object.values(names))
  return { orders, said }
}
const kept = { orders: [order(), order({ id: 'two' })], said: [] as string[] }
const answers: Record<string, () => Promise<unknown>> = {
  'a read that fails': async () => { throw new TypeError('Failed to fetch') },
  'a read refused by the daily limit': async () => { throw Object.assign(new Error('Database limit reached.'), { status: 503 }) },
  'a read that takes too long': () => new Promise((done) => setTimeout(() => done({ items: [] }), 120)),
  'an answer that is no list': async () => '<html>sign in to the wifi</html>',
  'an answer that has the customer': async () => ({ items: [{ id: 5, name: 'Sokha' }] }),
}
for (const [name, answer] of Object.entries(answers)) assert.deepEqual(await refreshed(answer), kept, `${name} keeps the customer and says nothing`)
console.log('PASS a failed or slow read keeps the customer')
{
  const gone = await refreshed(async () => ({ items: [] }))
  assert.deepEqual([gone.orders[0].customer, gone.orders[0].customerSearch, gone.orders[0].membershipRedeemUnits, gone.orders[0].goneCustomer], [EMPTY_CUSTOMER, '', '', 'Sokha'])
  assert.deepEqual(gone.said, ['pos_customer_gone Sokha'], 'the till says who was taken off')
  assert.deepEqual(gone.orders[1], order({ id: 'two' }), 'another order is not touched')
}
{
  const waiting = order({ checkoutRequestId: 'sale_1' })
  assert.deepEqual((await refreshed(async () => ({ items: [] }), waiting)), { orders: [waiting, order({ id: 'two' })], said: [] }, 'an order waiting for its answer stays as it was sent')
  const other = (orders: Order[]) => orders.map((entry) => entry.id === 'one' ? { ...entry, customer: { id: 6, name: 'Dara' }, customerSearch: 'Dara' } : entry)
  const changed = await refreshed(async () => ({ items: [] }), order(), other)
  assert.deepEqual([changed.orders[0].customer, changed.said], [{ id: 6, name: 'Dara' }, []], 'a customer chosen while the read was under way stays')
}
assert.match(pos, /getSalesCustomerPicker\(\{ ids: ids\.join\(','\) \}, options\)/, 'the wish for the server\'s own answer reaches the read')
for (const lang of ['en', 'km']) assert.match(JSON.parse(fs.readFileSync(new URL(`../src/lang/${lang}.json`, import.meta.url), 'utf8')).pos_customer_gone, /\{name\}/)
console.log('PASS only a real answer takes the customer off, and the till says so')
