import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'

// A till page opened before migration 0336 froze its sales with owner organisation null. After the refresh the stored account has the organisation.
// One rule decides every such comparison (api/offlineQueueOwnership.ts organizationAssignedSince): stored none and live set is the same account;
// set to none and one organisation for another are refused. Covers the helpers, the till's owner guard and the kept checkouts.
const memory = () => {
  const rows = new Map<string, string>()
  return { rows, get length() { return rows.size }, key: (index: number) => [...rows.keys()][index] ?? null, getItem: (key: string) => rows.get(key) ?? null, setItem: (key: string, value: string) => { rows.set(key, String(value)) }, removeItem: (key: string) => { rows.delete(key) } }
}
const local = memory(), session = memory()
Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: local, sessionStorage: session, location: { origin: 'https://shop.test', hostname: 'shop.test' }, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true } })
const ownership = await import('../src/api/offlineQueueOwnership.ts')
const { setSyncServerUrl } = await import('../src/api/httpState.ts')
const { restoreUnresolvedPosCheckouts } = await import('../src/utils/posUnresolvedCheckout.ts')
setSyncServerUrl('https://shop.test')

let passed = 0
const check = async (name: string, run: () => void | Promise<void>) => { await run(); passed++; console.log(`PASS ${name}`) }
const owner = (organization: number | null) => ({ version: 1, actor_id: 7, organization_id: organization, authority: 'https://shop.test', runtime: 'cloudflare-workers' })
const signIn = (organization: number | null) => local.setItem('businessos_user', JSON.stringify({ id: 7, ...(organization === null ? {} : { organization_id: organization }) }))

await check('the one rule: equal, or none stored and one set now; never set to none, never another organisation, never a loose value', () => {
  const rule = ownership.organizationAssignedSince
  assert.deepEqual([rule(null, null), rule(3, 3), rule(null, 3)], [true, true, true])
  assert.deepEqual([rule(3, null), rule(3, 4), rule(null, 0), rule(null, '3'), rule(null, undefined), rule(null, -1), rule(null, 1.5)], [false, false, false, false, false, false, false])
})

await check('a frozen sale owner is current when the account has gained the organisation, and only then', () => {
  const same = ownership.frozenSaleOwnerStillCurrent
  assert.equal(same(owner(null), owner(3)), true)
  assert.equal(same(owner(3), owner(null)), false)
  assert.equal(same(owner(3), owner(4)), false)
  assert.equal(same(owner(null), { ...owner(3), actor_id: 8 }), false, 'another account')
  assert.equal(same(owner(null), { ...owner(3), authority: 'https://other.test' }), false, 'another server')
  assert.equal(same(owner(null), { ...owner(3), runtime: 'node' }), false)
  assert.equal(same(null, owner(3)), false)
  assert.equal(ownership.offlineSaleOwnersMatch(owner(null), owner(3)), false, 'the offline queue keeps its strict match')
})

const source = fs.readFileSync(new URL('../src/components/pos/POS.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const start = source.indexOf('function assertPosCheckoutOwner(')
const guardCode = ts.transpileModule(source.slice(start, source.indexOf('\n}\n', start) + 2), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
const assertPosCheckoutOwner = new Function('env', `with(env) { ${guardCode}; return assertPosCheckoutOwner }`)({
  normalizeOfflineSaleOwner: ownership.normalizeOfflineSaleOwner, frozenSaleOwnerStillCurrent: ownership.frozenSaleOwnerStillCurrent,
  organizationAssignedSince: ownership.organizationAssignedSince, captureOfflineSaleOwner: ownership.captureOfflineSaleOwner, OFFLINE_OWNER_REVIEW_MESSAGE: ownership.OFFLINE_OWNER_REVIEW_MESSAGE,
  authenticatedOrganizationId: ownership.authenticatedOrganizationId,
}) as (payload: Record<string, unknown>, user: { id: number; organization_id?: number | null; organizationId?: number | null } | null) => void

await check('a sale made right after signing in goes out: the sign-in answer spells it organizationId, the first server answer organization_id', () => {
  signIn(3)
  const stored = window.localStorage.getItem('businessos_user')
  window.localStorage.setItem('businessos_user', JSON.stringify({ id: 7, organizationId: 3 }))
  window.sessionStorage.removeItem('businessos_user')
  const sale = ownership.stampOfflineSaleOwner({ client_request_id: 'first' })
  assertPosCheckoutOwner(sale, { id: 7, organizationId: 3 })
  assertPosCheckoutOwner(sale, { id: 7, organization_id: 3 })
  assert.throws(() => assertPosCheckoutOwner({ offline_owner: owner(4) }, { id: 7, organizationId: 3 }), /Keep this pending sale/, 'another organisation')
  assert.throws(() => assertPosCheckoutOwner(sale, { id: 7, organizationId: null }), /Keep this pending sale/, 'an account without one')
  assert.throws(() => assertPosCheckoutOwner(sale, { id: 8, organizationId: 3 }), /Keep this pending sale/, 'another account')
  assert.throws(() => assertPosCheckoutOwner(sale, null), /Keep this pending sale/, 'nobody signed in')
  window.localStorage.setItem('businessos_user', String(stored))
})

await check('the till retries and reviews a sale frozen with no organisation once the account has one; the other directions keep the pending sale', () => {
  signIn(3)
  assertPosCheckoutOwner({ offline_owner: owner(null) }, { id: 7, organization_id: 3 })
  assertPosCheckoutOwner({ offline_owner: owner(3) }, { id: 7, organization_id: 3 })
  assert.throws(() => assertPosCheckoutOwner({ offline_owner: owner(4) }, { id: 7, organization_id: 3 }), /Keep this pending sale/)
  signIn(null)
  assert.throws(() => assertPosCheckoutOwner({ offline_owner: owner(3) }, { id: 7, organization_id: null }), /Keep this pending sale/)
  signIn(3)
  assert.throws(() => assertPosCheckoutOwner({ offline_owner: { ...owner(null), actor_id: 8 } }, { id: 7, organization_id: 3 }), /Keep this pending sale/)
})

await check('a checkout kept under no organisation comes back to the account that has one now; one kept under an organisation does not come back to an account without', () => {
  const pendingOrder = (frozen: ReturnType<typeof owner>) => ({ id: 'ord-sent', label: 'Order 1', checkoutRequestId: 'req-sale', checkoutPayload: { client_request_id: 'req-sale', offline_owner: frozen }, cart: [{ product_id: 2, quantity: 1 }] })
  const keptKey = (frozen: ReturnType<typeof owner>) => `businessos_pos_checkout_unresolved_v1:${encodeURIComponent(JSON.stringify([frozen.authority, frozen.organization_id, frozen.actor_id]))}`
  local.rows.clear(); session.rows.clear()
  local.setItem(keptKey(owner(null)), JSON.stringify([pendingOrder(owner(null))]))
  signIn(3)
  restoreUnresolvedPosCheckouts({ id: 7, organization_id: 3 }, 'till')
  const restored = JSON.parse(local.getItem('businessos_pos_orders_till') || '[]')
  assert.deepEqual(restored.map((order: { id: string }) => order.id), ['ord-sent'])
  assert.equal(local.getItem(keptKey(owner(null))), null, 'the kept copy is removed once the orders are written')
  local.rows.clear(); session.rows.clear()
  local.setItem(keptKey(owner(3)), JSON.stringify([pendingOrder(owner(3))]))
  signIn(null)
  restoreUnresolvedPosCheckouts({ id: 7, organization_id: null }, 'till')
  assert.equal(local.getItem('businessos_pos_orders_till'), null)
  assert.notEqual(local.getItem(keptKey(owner(3))), null, 'kept for the account that owns it')
})

console.log(`${passed} groups passed`)
