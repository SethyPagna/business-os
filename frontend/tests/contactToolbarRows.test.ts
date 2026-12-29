// Contacts spends few rows before its lists: one shared toolbar for the three directories, the page buttons in the tab row from 1024 px,
// one level of supplier sections, and no count line on Conflicts. Mounts the real page and tabs.
//
// Run: node tests/contactToolbarRows.test.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHarness, type MemoryNode, type MountedSurface } from './mountedComponentHarness.ts'

const pack = JSON.parse(readFileSync(new URL('../src/lang/en.json', import.meta.url), 'utf8')) as Record<string, string>
const t = (key: string) => pack[key] ?? key
const USER = { id: 7, organization_id: 1, name: 'Owner', role_code: 'admin' }
const harness = await createHarness({ localStorage: { businessos_user: JSON.stringify(USER) }, observe: ['components/contacts/contactDuplicates.ts'] })
const app = {
  t, notify: () => {}, user: { ...USER, role_permissions: { all: true } }, authReady: true, page: 'contacts', settings: {}, language: 'en', can: () => true,
  hasPermission: () => true, getPermissionTier: () => 'full', fmtUSD: (v: unknown) => `$${Number(v || 0).toFixed(2)}`, fmtKHR: (v: unknown) => `${v}`,
  usdSymbol: '$', khrSymbol: 'R', exchangeRate: 4100, canWriteToServer: true, navigateTo: () => {},
}
type Query = Record<string, unknown>
let failed = 0
const mounted: MountedSurface[] = []
const added: MemoryNode[] = []
function viewport(width: number) {
  Object.assign(window as unknown as Record<string, unknown>, {
    innerWidth: width,
    matchMedia: (query: string) => {
      const min = /min-width:\s*(\d+)px/.exec(query)
      const max = /max-width:\s*(\d+)px/.exec(query)
      return { matches: (!min || width >= Number(min[1])) && (!max || width <= Number(max[1])) && Boolean(min || max), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }
    },
  })
}
async function check(name: string, run: () => Promise<void>): Promise<void> {
  viewport(1100)
  try { await run(); console.log(`PASS ${name}`) } catch (error) { failed += 1; console.error(`FAIL ${name}`); console.error(error) }
  finally {
    for (const surface of mounted.splice(0)) await surface.unmount()
    for (const node of added.splice(0)) node.remove()
  }
}
// The harness searches the whole page, so one surface is up at a time.
async function drop(surface: MountedSurface) {
  await surface.unmount()
  mounted.splice(mounted.indexOf(surface), 1)
}
async function mount(component: string, exportName: string | undefined, props: Record<string, unknown>, doubles: Record<string, Record<string, (...args: never[]) => unknown>>, appOver: Record<string, unknown> = {}) {
  const surface = await harness.mount({ component, exportName, props, app: { ...app, ...appOver }, doubles })
  mounted.push(surface)
  await surface.settle()
  return surface
}
const named = (label: string) => (n: MemoryNode) => n.tagName === 'BUTTON' && n.getAttribute('aria-label') === label
const buttonsIn = (node: MemoryNode, label: string) => node.querySelectorAll('button').filter(named(label))
const marked = (surface: MountedSurface, attribute: string) => surface.find((n) => n.getAttribute(attribute) !== null, attribute)
function newHost(): MemoryNode {
  const host = (document as unknown as { createElement(name: string): MemoryNode; body: MemoryNode }).createElement('div')
  ;(document as unknown as { body: MemoryNode }).body.appendChild(host)
  added.push(host)
  return host
}

const people = [{ id: 1, name: 'Dara', phone: '012000001', created_at: '2026-12-20 03:00:00' }, { id: 2, name: 'Sokha', phone: '012000002', created_at: '2026-12-20 03:00:00' }]
const listDouble = (read: string, total = 120) => ({ 'api/contactReadTransport.ts': { [read]: async (query: Query) => ({ items: people, total, page: query.page, pageSize: query.pageSize }) } })

const directories = [
  { tab: 'CustomersTab', read: 'getCustomers', add: 'add_customer', search: 'customer-search' },
  { tab: 'SuppliersTab', read: 'getSuppliers', add: 'add_supplier', search: 'supplier-search' },
  { tab: 'DeliveryTab', read: 'getDeliveryContacts', add: 'add_delivery_contact', search: 'delivery-search' },
]

try {
  for (const { tab, read, add, search } of directories) {
    const component = `components/contacts/${tab}.tsx`
    await check(`${tab}: Manage and Add go to the host the page hands over, once; without a host they stand in the toolbar`, async () => {
      const host = newHost()
      const surface = await mount(component, tab, { t, notify: () => {}, active: true, actionHost: host }, listDouble(read))
      assert.equal(buttonsIn(host, pack.manage).length, 1, 'Manage is in the host')
      assert.equal(buttonsIn(host, pack[add]).length, 1, 'Add is in the host')
      assert.equal(surface.findAll(named(pack.manage)).length, 1, 'and not in the tab as well')
      assert.equal(surface.findAll(named(pack[add])).length, 1)
      await drop(surface)
      const alone = await mount(component, tab, { t, notify: () => {}, active: true }, listDouble(read))
      assert.equal(alone.findAll(named(pack.manage)).length, 1)
      assert.equal(alone.findAll(named(pack[add])).length, 1)
    })

    await check(`${tab}: a missing right leaves no button and no empty box`, async () => {
      const host = newHost()
      await mount(component, tab, { t, notify: () => {}, active: true, actionHost: host }, listDouble(read), { can: (_key: string, action: string) => action === 'view', user: { ...app.user, role_code: 'staff', role_permissions: {} } })
      assert.equal(host.childNodes.length, 0)
    })

    await check(`${tab}: the pager stands in the toolbar and once more below the list`, async () => {
      const surface = await mount(component, tab, { t, notify: () => {}, active: true }, listDouble(read))
      assert.equal(buttonsIn(marked(surface, 'data-contact-pager'), pack.next).length, 1)
      assert.equal(surface.findAll(named(pack.next)).length, 2)
    })

    await check(`${tab}: the search box stays while the list is loading and when it is empty`, async () => {
      const loading = await mount(component, tab, { t, notify: () => {}, active: true }, { 'api/contactReadTransport.ts': { [read]: () => new Promise(() => {}) } })
      const box = (surface: MountedSurface) => surface.findAll((n) => n.tagName === 'INPUT' && n.getAttribute('id') === search).length
      assert.equal(box(loading), 1)
      await drop(loading)
      const empty = await mount(component, tab, { t, notify: () => {}, active: true }, { 'api/contactReadTransport.ts': { [read]: async () => ({ items: [], total: 0, page: 1, pageSize: 20 }) } })
      assert.equal(box(empty), 1)
    })
  }

  await check('Contacts page: from 1024 px the page buttons stand in the row of tabs, below it in the tab', async () => {
    viewport(1100)
    const wide = await mount('components/contacts/Contacts.tsx', undefined, {}, listDouble('getCustomers'))
    await wide.settle()
    assert.equal(buttonsIn(marked(wide, 'data-hub-actions'), pack.add_customer).length, 1)
    assert.equal(wide.findAll(named(pack.add_customer)).length, 1, 'never both places')
    await drop(wide)
    viewport(900)
    const narrow = await mount('components/contacts/Contacts.tsx', undefined, {}, listDouble('getCustomers'))
    await narrow.settle()
    assert.equal(narrow.findAll((n) => n.getAttribute('data-hub-actions') !== null).length, 0)
    assert.equal(narrow.findAll(named(pack.add_customer)).length, 1)
  })

  await check('Suppliers: Directory, Stock-in invoices and Supplier bills are three tabs on one level', async () => {
    let bills = 0
    const surface = await mount('components/contacts/SuppliersTab.tsx', 'SuppliersTab', { t, notify: () => {}, active: true }, {
      'api/contactReadTransport.ts': {
        getSuppliers: async () => ({ items: people, total: 2, page: 1, pageSize: 20 }),
        getSupplierApInvoices: async () => { bills += 1; return { ledger_ready: true, total_invoices: 0, invoices: [], totals: {}, meta: {} } },
        getStockInInvoiceReport: async () => ({ invoices: [], total_invoices: 0, totals: {}, meta: {} }),
      },
      'api/branchTransport.ts': { getBranches: async () => [] },
    })
    const tabs = () => surface.findAll((n) => n.tagName === 'BUTTON' && (n.getAttribute('class') || '').includes('chip-rail-item')).map((n) => n.textContent.trim())
    const sections = [pack.supplier_directory, pack.stock_in_invoices, pack.supplier_bills]
    assert.deepEqual(tabs().slice(0, 3), sections)
    await surface.click(surface.button(pack.supplier_bills), { until: () => bills > 0, waitingFor: 'the supplier bills' })
    assert.deepEqual(tabs().filter((label) => sections.includes(label)), sections, 'the same three tabs, not a second row of them')
    assert.equal(surface.findAll(named(pack.filters)).length, 1)
  })

  await check('Conflicts: no count line; Select all and the pager are in the toolbar', async () => {
    const contacts = (name: string) => [{ id: 1, name, phone: '012', membershipNumber: null }, { id: 2, name, phone: '012', membershipNumber: null }]
    const surface = await mount('components/contacts/DuplicatesTab.tsx', undefined, { t, notify: () => {}, active: true, includeSuppliers: true }, {
      'components/contacts/contactDuplicates.ts': { getContactDuplicateClusters: async () => [{ severity: 'phone_conflict', value: '012', contacts: contacts('A') }] },
    })
    const toolbar = marked(surface, 'data-conflict-toolbar')
    assert.doesNotMatch(surface.text(), new RegExp(`${pack.duplicate_severity_phone_conflict || 'Phone conflict'} · 1`, 'i'))
    assert.ok(toolbar.querySelectorAll('button').some((n) => n.textContent.trim() === pack.select_all), 'Select all is in the toolbar')
    assert.equal(buttonsIn(toolbar, pack.next).length, 1)
    // On a phone the row wraps, so the pager is not pushed off the screen; from `sm` up it is one row.
    const classes = (toolbar.getAttribute('class') || '').split(/\s+/)
    assert.equal(classes.includes('flex-wrap'), true, classes.join(' '))
    assert.equal(classes.includes('sm:flex-nowrap'), true)
    assert.equal(classes.includes('flex-nowrap'), false)
    assert.equal(classes.includes('overflow-x-auto'), false)
  })

  await check('Supplier bills are called by the tab\'s name, never "AP"', async () => {
    const khmer = JSON.parse(readFileSync(new URL('../src/lang/km.json', import.meta.url), 'utf8')) as Record<string, string>
    for (const words of [pack, khmer]) {
      for (const key of ['supplier_invoices_hint', 'ap_invoices', 'ap_invoice_no_lines_note']) assert.equal(/\bAP\b/.test(words[key]), false, `${key}: ${words[key]}`)
      assert.equal(words.supplier_invoices_hint.includes(words.supplier_bills), true)
    }
  })
} finally {
  await harness.close()
}
if (failed) { console.error(`${failed} check(s) failed`); process.exit(1) }
console.log('contactToolbarRows: all checks passed')
