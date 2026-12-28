// What is typed in a contact form is never dropped without a question, the Contact Options included; an option that is still blank is
// nothing to lose. Mounts the three real tabs, opens the form, types, presses the X.
//
// Run: node tests/contactFormUnsaved.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, afterEach, test } from 'node:test'
import { createHarness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const pack = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const t = (key: string) => pack[key] ?? key
const OWNER = { id: 7, organization_id: 1, name: 'Owner', role_code: 'admin', role_permissions: { all: true } }
const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(OWNER) } })
const app = {
  t, notify: () => {}, user: OWNER, authReady: true, page: 'contacts', settings: {}, language: 'en', can: () => true, hasPermission: () => true,
  getPermissionTier: () => 'full', fmtUSD: (v: unknown) => `$${v}`, fmtKHR: (v: unknown) => `${v}`, usdSymbol: '$', khrSymbol: 'R', exchangeRate: 4100,
  canWriteToServer: true, navigateTo: () => {},
}
const open: MountedSurface[] = []
afterEach(async () => { for (const surface of open.splice(0)) await surface.unmount() })
after(async () => { await harness.close() })

const byId = (id: string) => (node: MemoryNode) => node.getAttribute('id') === id
async function form(tab: string, add: string): Promise<MountedSurface> {
  const empty = async () => ({ items: [], total: 0, page: 1, pageSize: 25 })
  const surface = await harness.mount({
    component: `components/contacts/${tab}.tsx`, exportName: tab, props: { t, notify: () => {}, active: true }, app,
    doubles: { 'api/contactReadTransport.ts': { getCustomers: empty, getSuppliers: empty, getDeliveryContacts: empty } },
  })
  open.push(surface)
  await surface.settle()
  await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.textContent.includes(add), `${add} button`))
  await surface.settle({ until: () => surface.findAll((n) => n.getAttribute('aria-label') === pack.close).length > 0, waitingFor: 'the form window' })
  return surface
}
const pressX = async (surface: MountedSurface) => {
  await surface.click(surface.find((n) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === pack.close, 'the X'))
  await surface.settle()
}
const asks = (surface: MountedSurface) => surface.text().includes(pack.unsaved_changes_title)

for (const [tab, add, name, field, value] of [
  ['CustomersTab', pack.add_customer, 'customer-form-name', 'customer-option-0-address', 'Street 271'],
  ['SuppliersTab', pack.add_supplier, 'supplier-form-name', 'supplier-form-phone', '012345678'],
  ['DeliveryTab', pack.add_delivery_contact, 'delivery-form-name', 'delivery-option-0-phone', '012345678'],
] as const) {
  test(`${tab}: a contact option typed alone is asked about, and the form is still there`, async () => {
    const surface = await form(tab, add)
    await surface.type(surface.find(byId(field), field), value)
    await pressX(surface)
    assert.ok(asks(surface), 'the X asks')
    assert.ok(surface.findAll(byId(name)).length, 'the form is still open')
  })
  test(`${tab}: typed and taken out again closes at once`, async () => {
    const surface = await form(tab, add)
    await surface.type(surface.find(byId(field), field), value)
    await surface.type(surface.find(byId(field), field), '')
    await pressX(surface)
    assert.ok(!asks(surface))
    assert.equal(surface.findAll(byId(name)).length, 0, 'the form is gone')
  })
}
